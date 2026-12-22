import { workspaceHost } from "../data/config/store";
import { saveConfigImmediately } from "../state/config-save-scheduler";
import { persistTickerCleanup } from "../state/ticker-cleanup";
import { hasPendingTickerWrites } from "../data/ticker-writes";
import { debugLog } from "../utils/debug-log";
import type { AppConfig } from "../types/config";
import type { Portfolio } from "../types/ticker";
import { isRecord } from "../utils/guards";
import type { SyncAttempt, SyncContributor } from "./types";
import { reportTelemetryConfig } from "../telemetry/live-config";
import { localOnlyScope, publicConfig } from "./local-only";
import { removedBrokerHoldings, withoutRemovedBrokerHoldings } from "./broker-instances";
import { collectCoreConfigPayload, mergeConfigPayload, valuesEqual } from "./config-merge";
import {
  collectLayoutPayload,
  commitLayoutMemo,
  identifyLocalTabs,
  layoutIntent,
  type LayoutMergeContext,
  noteLayoutEdit,
  rememberCloudLayout,
  rememberOutgoingLayout,
  withLayoutProvenance,
} from "./layout-merge";

export const log = debugLog.createLogger("sync");

export const CORE_CONFIG_CONTRIBUTOR_ID = "core.config";

/** Keeps broker portfolios detached into stable manual portfolios when the user chose to keep their manual lots. */
function withDetachedPortfolios(config: AppConfig, detached: ReadonlyMap<string, Portfolio>): AppConfig {
  if (detached.size === 0) return config;
  const seen = new Set<string>();
  const portfolios = config.portfolios.map((portfolio) => {
    const replacement = detached.get(portfolio.id);
    if (!replacement) return portfolio;
    seen.add(portfolio.id);
    return replacement;
  });
  for (const [id, portfolio] of detached) {
    if (!seen.has(id)) portfolios.push(portfolio);
  }
  return { ...config, portfolios };
}

// A partial sync carries the cloud's tabs through unchanged and leaves the
// layout baseline at its last successful save. Other fields sync as usual.
function withWorkspaceFrom(payload: Record<string, unknown>, source: unknown) {
  const next = { ...payload };
  for (const key of ["layout", "layouts", "activeLayoutIndex", "layoutEditedAt", "layoutEditTimes", "layoutDeletions"]) {
    if (isRecord(source) && key in source) next[key] = source[key];
    else delete next[key];
  }
  return next;
}

async function saveForSync(config: AppConfig, attempt?: SyncAttempt): Promise<boolean> {
  try {
    await saveConfigImmediately(config, { requirePersistence: true });
    return true;
  } catch (error) {
    if (!attempt) throw error;
    attempt.retry = { message: "Config changes could not be saved. Sync will retry." };
    return false;
  }
}

export const coreConfigSyncContributor: SyncContributor = {
  id: CORE_CONFIG_CONTRIBUTOR_ID,
  schemaVersion: 1,
  // Only layouts wait for a successful config save. Other fields may
  // have reached a sibling's baseline without ever reaching this page.
  browserBaseline: (local, shared) => withWorkspaceFrom(isRecord(local) ? local : {}, shared),
  collect: async ({ state, baselinePayload, memo, dispatch, attempt }) => {
    let config = state.config;
    // A first upload or unchanged revision has no apply step. Migrate old
    // idless tabs here too, before saving and sending the same identities.
    if (dispatch && !attempt?.retry && config.layouts.some(tab => !tab.id)) {
      config = { ...config, layouts: identifyLocalTabs(config.layouts, baselinePayload) };
      dispatch({ type: "SET_CONFIG", config });
    }
    const { payload, needsSave } = withLayoutProvenance(
      collectCoreConfigPayload(publicConfig(config, localOnlyScope(config))) as Record<string, unknown>,
      baselinePayload,
      memo?.get(),
    );
    // No apply runs on an empty cloud or an unchanged revision. An outgoing edit
    // must reach disk before an accepted push makes it the next merge baseline.
    // In a browser leave unrelated edits on the normal save schedule. An
    // early write would make them pending edits on every other page too.
    if (memo && !attempt?.retry && attempt?.savedConfig !== config
      && (needsSave || (!workspaceHost().isWorkspaceCurrent && !valuesEqual(payload, baselinePayload)))) {
      const saved = await saveForSync(config, attempt);
      if (saved && needsSave) rememberOutgoingLayout(payload, config, memo);
    }
    if (attempt?.retry) {
      attempt.retry.baselinePayload = withWorkspaceFrom(payload, baselinePayload);
      return withWorkspaceFrom(payload, attempt.pulledPayload);
    }
    return payload;
  },
  commitBaseline: (_, { memo }) => commitLayoutMemo(memo),
  observe: ({ state, baselinePayload, memo, launch }) => {
    const edit = noteLayoutEdit(state.config, baselinePayload, memo.get(), launch);
    if (edit) memo.set(edit);
  },
  apply: async (payload, {
    attempt, snapshot, baselinePayload, baselineState, state, getState, isCurrent, commitApplied, invalidateLastPush, dispatch, tickerRepository, memo, manualLotPlan,
  }) => {
    const pushedAt = snapshot?.contributors[CORE_CONFIG_CONTRIBUTOR_ID]?.updatedAt;
    const layoutContext: LayoutMergeContext = { memo: memo?.get(), pushedAt };
    const detachedPortfolios = manualLotPlan?.detachedPortfolios;
    const merge = (config: AppConfig) => {
      const merged = mergeConfigPayload(config, payload, baselineState.config, baselinePayload, layoutContext, localOnlyScope(config));
      return merged && detachedPortfolios?.size ? withDetachedPortfolios(merged, detachedPortfolios) : merged;
    };
    let nextConfig = merge(state.config);
    if (!nextConfig) return;
    const detachedIds = detachedPortfolios?.size ? new Set(detachedPortfolios.keys()) : undefined;
    const removed = removedBrokerHoldings(state.config, nextConfig, {
      detachedPortfolioIds: detachedIds,
      extraRemovedPortfolioIds: manualLotPlan?.removedPortfolioIds,
    });
    const saveLayout = layoutContext.merged && (nextConfig.layouts !== state.config.layouts
      || layoutIntent(layoutContext.merged.wire) !== layoutIntent(baselinePayload));
    if (removed) {
      // Keep the profile until row and config writes succeed, so a failed
      // cleanup remains visible to the next attempt.
      const cleanTickers = () => persistTickerCleanup({
        tickerRepository,
        getTickers: () => getState().tickers,
        transform: (ticker) => withoutRemovedBrokerHoldings(ticker, removed),
        publish: (symbol, ticker) => {
          const tickers = new Map(getState().tickers);
          if (ticker) tickers.set(symbol, ticker);
          else tickers.delete(symbol);
          dispatch({ type: "SET_TICKERS", tickers });
        },
        isCurrent,
      });
      let savedRemoval = false;
      for (;;) {
        const cleaned = await cleanTickers().catch(async (error: unknown) => {
          // Restore the profile if a late row fails after config was saved,
          // so retry can also recover after restarting the app.
          if (savedRemoval) await saveConfigImmediately(getState().config);
          throw error;
        });
        if (!cleaned || !isCurrent()) return;
        if (hasPendingTickerWrites(tickerRepository) || getState().tickers !== cleaned) continue;
        const source = getState().config;
        const merged = merge(source);
        if (!merged) return;
        // Preserve unrelated edits while retaining the removal already applied
        // to rows, including pulls from builds that merged whole profile lists.
        nextConfig = {
          ...merged,
          brokerInstances: merged.brokerInstances.filter((instance) => !removed.instanceIds.has(instance.id)),
          portfolios: merged.portfolios.filter((portfolio) => !removed.portfolioIds.has(portfolio.id)),
        };
        if (detachedPortfolios?.size) nextConfig = withDetachedPortfolios(nextConfig, detachedPortfolios);
        // Defer a failed layout save only if no portfolio removal or detachment depends on it.
        const changesPortfolios = removed.portfolioIds.size > 0 || removed.detachedPortfolioIds.size > 0;
        if (saveLayout && !changesPortfolios) savedRemoval = await saveForSync(nextConfig, attempt);
        else {
          await saveConfigImmediately(nextConfig, { requirePersistence: changesPortfolios });
          savedRemoval = true;
        }
        // Re-enter cleanup through its guarded catch if an edit arrived during the config save.
        if (getState().config !== source || getState().tickers !== cleaned
          || hasPendingTickerWrites(tickerRepository)) continue;
        if (!isCurrent()) return;
        break;
      }
    } else if (saveLayout || !valuesEqual(nextConfig, state.config)) {
      // A pull can reach disk before a separate outgoing layout edit is
      // acknowledged. Only advance fields actually taken from this pull.
      if (commitApplied && isRecord(payload) && isRecord(baselinePayload)) {
        const applied = withWorkspaceFrom(payload, null);
        const updated = { ...baselinePayload };
        for (const [key, value] of Object.entries(applied)) {
          const field = key as keyof AppConfig;
          if (!valuesEqual(state.config[field], nextConfig[field]) && valuesEqual(nextConfig[field], value)) updated[key] = value;
        }
        if (!valuesEqual(updated, baselinePayload)) commitApplied(updated);
      }
      let source = state.config;
      for (;;) {
        // A restart between the config write and the memo can otherwise
        // mistake an incoming edit for a local one. This is only a candidate:
        // recovery requires an exact match against the reopened file.
        const previous = memo?.get();
        const pulled = layoutContext.merged?.pulled;
        if (pulled && memo) memo.set({
          ...(isRecord(previous) ? previous : {}),
          saving: {
            intent: layoutIntent(collectLayoutPayload(nextConfig)),
            pulled, deletions: layoutContext.merged?.pendingDeletions,
          },
        });
        const saved = await saveForSync(nextConfig, attempt);
        if (!isCurrent()) return;
        if (!saved && pulled) memo?.set(previous);
        const live = getState().config;
        if (!saved) {
          const merged = live === source ? nextConfig : merge(live);
          if (!merged) return;
          nextConfig = merged;
          break;
        }
        if (source === live || valuesEqual(source, live)) break;
        // An edit landed during the save. Merge it before publishing either copy.
        source = live;
        nextConfig = merge(source);
        if (!nextConfig) return;
      }
    }
    if (attempt?.retry) {
      // A pulled tab missing from disk would look deleted at launch.
      const { layouts, layout, activeLayoutIndex } = getState().config;
      nextConfig = { ...nextConfig, layouts, layout, activeLayoutIndex };
      layoutContext.merged = undefined;
    }
    if (!valuesEqual(nextConfig, getState().config)) {
      // Adopting another device's workspace rearranges the screen under the
      // user, so it is worth a line in the log when a report says "my panes
      // moved on their own".
      if (nextConfig.layout !== state.config.layout) {
        log.info("config.layout.adopted", {
          panes: nextConfig.layout.instances.length,
          activeLayoutIndex: nextConfig.activeLayoutIndex,
        });
      }
      if (nextConfig.telemetry !== getState().config.telemetry) reportTelemetryConfig(nextConfig.telemetry);
      dispatch({ type: "SET_CONFIG", config: nextConfig });
      if (attempt && !attempt.retry) attempt.savedConfig = nextConfig;
    }
    if (layoutContext.merged?.changed) invalidateLastPush?.();
    if (memo) rememberCloudLayout(layoutContext.merged, getState().config, memo);
  },
};
