import { saveConfigImmediately } from "../state/config-save-scheduler";
import { persistTickerCleanup } from "../state/ticker-cleanup";
import { hasPendingTickerWrites } from "../data/ticker-writes";
import { debugLog } from "../utils/debug-log";
import type { AppConfig } from "../types/config";
import { isRecord } from "../utils/guards";
import type { SyncAttempt, SyncContributor } from "./types";
import { reportTelemetryConfig } from "../telemetry/live-config";
import { localOnlyScope, publicConfig } from "./local-only";
import { removedBrokerHoldings, withoutRemovedBrokerHoldings } from "./broker-instances";
import {
  collectCoreConfigPayload, liveConfigBaseline, mergeConfigPayload, syncedFieldFingerprints, valuesEqual,
} from "./config-merge";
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

// A partial sync carries the cloud's tabs through unchanged and leaves the
// entire config baseline on disk at its last successful save.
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
    await saveConfigImmediately(config);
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
    if (memo && !attempt?.retry && attempt?.savedConfig !== config
      && (needsSave || !valuesEqual(payload, baselinePayload))) {
      const saved = await saveForSync(config, attempt);
      if (saved && needsSave) rememberOutgoingLayout(payload, config, memo);
    }
    if (attempt?.retry) {
      attempt.retry.liveBaseline = withWorkspaceFrom(payload, baselinePayload);
      // Only a push acknowledgement or a matching pull confirms these
      // values. A rejected upload must still count as a local edit.
      attempt.retry.memoOnCommit = previous => {
        const received = syncedFieldFingerprints(payload, baselinePayload, previous);
        if (received) return { ...(isRecord(previous) ? previous : {}), received };
      };
      return withWorkspaceFrom(payload, attempt.pulledPayload);
    }
    return payload;
  },
  commitBaseline: (_, { memo }) => commitLayoutMemo(memo),
  observe: ({ state, baselinePayload, memo, launch, previousLiveBaseline }) => {
    const previous = memo.get();
    if (launch && isRecord(previous) && Array.isArray(previous.received)) {
      memo.setLiveBaseline?.(liveConfigBaseline(state.config, baselinePayload, { received: previous.received }));
    }
    if (isRecord(previousLiveBaseline)) {
      memo.setLiveBaseline?.(liveConfigBaseline(state.config, baselinePayload, { previousLiveBaseline }));
    }
    const edit = noteLayoutEdit(state.config, baselinePayload, previous, launch);
    if (edit) {
      memo.set(isRecord(previous) && previous.received ? { ...edit, received: previous.received } : edit);
    }
  },
  apply: async (payload, {
    attempt, snapshot, baselinePayload, baselineState, state, getState, isCurrent, invalidateLastPush, dispatch, tickerRepository, memo,
  }) => {
    const pushedAt = snapshot?.contributors[CORE_CONFIG_CONTRIBUTOR_ID]?.updatedAt;
    const layoutContext: LayoutMergeContext = { memo: memo?.get(), pushedAt };
    const merge = (config: AppConfig) => mergeConfigPayload(
      config, payload, baselineState.config, baselinePayload, layoutContext, localOnlyScope(config),
    );
    let nextConfig = merge(state.config);
    if (!nextConfig) return;
    const removed = removedBrokerHoldings(state.config, nextConfig);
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
        await saveConfigImmediately(nextConfig);
        savedRemoval = true;
        if (!isCurrent()) return;
        if (getState().config !== source || getState().tickers !== cleaned
          || hasPendingTickerWrites(tickerRepository)) continue;
        break;
      }
    } else if (saveLayout || !valuesEqual(nextConfig, state.config)) {
      // A crash between recording the merge and saving the tabs would turn a
      // newly pulled tab into a deletion at launch. Defer only the tabs on failure.
      let source = state.config;
      for (;;) {
        // A restart between the config write and the memo can otherwise
        // mistake an incoming edit for a local one. This is only a candidate:
        // recovery requires an exact match against the reopened file.
        const previous = memo?.get();
        const pulled = layoutContext.merged?.pulled;
        const received = syncedFieldFingerprints(payload, baselinePayload, previous, { source, applied: nextConfig });
        if ((pulled || received) && memo) memo.set({
          ...(isRecord(previous) ? previous : {}),
          received,
          saving: {
            intent: layoutIntent(collectLayoutPayload(nextConfig)),
            pulled, deletions: layoutContext.merged?.pendingDeletions,
          },
        });
        const saved = await saveForSync(nextConfig, attempt);
        if (!isCurrent()) return;
        if (!saved && (pulled || received)) {
          // A later user save can persist the live non-layout fields even
          // while sync is blocked. Retain only conditional fingerprints.
          memo?.set(received ? { ...(isRecord(previous) ? previous : {}), received } : previous);
        }
        const live = getState().config;
        if (!saved) {
          const merged = live === source ? nextConfig : merge(live);
          if (!merged) return;
          const { layouts, layout, activeLayoutIndex } = live;
          nextConfig = { ...merged, layouts, layout, activeLayoutIndex };
          layoutContext.merged = undefined;
          break;
        }
        if (source === live || valuesEqual(source, live)) break;
        // An edit landed during the save. Merge it before publishing either copy.
        source = live;
        nextConfig = merge(source);
        if (!nextConfig) return;
      }
    }
    const before = getState().config;
    if (!valuesEqual(nextConfig, before)) {
      memo?.setLiveBaseline?.(liveConfigBaseline(nextConfig, baselinePayload, { before }));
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
