import { workspaceHost } from "../data/config/store";
import { saveConfigImmediately } from "../state/config-save-scheduler";
import { persistTickerCleanup } from "../state/ticker-cleanup";
import { hasPendingTickerWrites } from "../data/ticker-writes";
import { debugLog } from "../utils/debug-log";
import type { AppConfig } from "../types/config";
import type { Portfolio } from "../types/ticker";
import { isRecord, recordOrNull } from "../utils/guards";
import type { SyncAttempt, SyncContributor, SyncSnapshot } from "./types";
import { reportTelemetryConfig } from "../telemetry/live-config";
import { withSyncTimesHeldBack } from "./broker-sync-times";
import { withValuesShown } from "./browser-baseline";
import { localOnlyScope, publicConfig } from "./local-only";
import { idsOf, removedBrokerHoldings, withoutRemovedBrokerHoldings } from "./broker-instances";
import { collectCoreConfigPayload, listsHoldingTickers, mergeConfigPayload, valuesEqual } from "./config-merge";
import {
  collectPortfolioSymbolWeights, collectWatchlistFormulas, collectWatchlistOrders, PORTFOLIO_SYMBOL_WEIGHTS, WATCHLIST_FORMULAS, WATCHLIST_ORDERS,
} from "./sanitize";
import { configPayloadEdits, holdsPluginEdits, withFieldsFrom, withPluginConfigFrom, withRuleLedger, withPulledPluginConfig } from "./plugin-config-merge";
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
const WORKSPACE_FIELDS = ["layout", "layouts", "activeLayoutIndex", "layoutEditedAt", "layoutEditTimes", "layoutDeletions"];
const withWorkspaceFrom = (payload: Record<string, unknown>, source: unknown) => withFieldsFrom(payload, source, WORKSPACE_FIELDS);

// Merged one by one: a pull of them is merged for good once it is on disk, like the plugin settings.
const LIST_PARTS = [WATCHLIST_ORDERS, WATCHLIST_FORMULAS, PORTFOLIO_SYMBOL_WEIGHTS];
const LISTS = ["watchlists", "portfolios", ...LIST_PARTS];
const listsOf = (payload: Record<string, unknown>) => withFieldsFrom({}, payload, LISTS.filter((key) => Array.isArray(payload[key])));
/**
 * The lists of a pull merged here ahead of a refused push, for the copy that `next` brings. One that pull was the first
 * to bring stays where the next copy lacks it: an older build pushes its lists whole, and may never have seen it. One
 * that pull removed stays removed: a device that had yet to hear of it may have sent it again.
 */
function listsToRetryWith(lists: Record<string, unknown>, started: unknown, next: unknown): Record<string, unknown> {
  const before = recordOrNull(started) ?? {};
  const rowsOf = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : []);
  return Object.fromEntries(Object.keys(lists).map((key) => {
    const owner = key === "portfolios" || key === PORTFOLIO_SYMBOL_WEIGHTS ? "portfolios" : "watchlists";
    const [merged, synced, pulled] = [lists, before, recordOrNull(next) ?? {}].map((copy) => idsOf(rowsOf(copy[owner])));
    return [key, [
      ...rowsOf(lists[key]).filter(({ id }) => synced!.has(id as string) || pulled!.has(id as string)),
      ...rowsOf(before[key]).filter(({ id }) => !merged!.has(id as string)),
    ]];
  }));
}
const bringsEntry = (pulled: unknown, synced: unknown) => (
  Array.isArray(pulled) && Array.isArray(synced) && [...idsOf(pulled)].some((id) => !idsOf(synced).has(id))
);

const collectedPayload = (config: AppConfig) => (
  collectCoreConfigPayload(publicConfig(config, localOnlyScope(config))) as Record<string, unknown>
);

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

/**
 * The lists' row orders again, on their own. A build before orders writes its settings without them, but carries a
 * contributor it does not know as it pulled it, so the last order or reset any device sent outlives that build's push.
 */
export const watchlistOrdersSyncContributor: SyncContributor = {
  id: "core.watchlist-orders",
  schemaVersion: 1,
  collect: async ({ state }) => ({ [WATCHLIST_ORDERS]: collectWatchlistOrders(state.config.watchlists) }),
};

/** The lists' formula rows again, on their own, as their orders are: a ratio or a spread outlives the push of a build that knows none. */
export const watchlistFormulasSyncContributor: SyncContributor = {
  id: "core.watchlist-formulas",
  schemaVersion: 1,
  collect: async ({ state }) => ({ [WATCHLIST_FORMULAS]: collectWatchlistFormulas(state.config.watchlists) }),
};

/** The portfolios' weights of PATH and the like again, on their own, for the same reason: a build before them strips them from what it pushes. */
export const portfolioSymbolWeightsSyncContributor: SyncContributor = {
  id: "core.portfolio-symbol-weights",
  schemaVersion: 1,
  collect: async ({ state: { config } }) => ({ [PORTFOLIO_SYMBOL_WEIGHTS]: collectPortfolioSymbolWeights(publicConfig(config, localOnlyScope(config)).portfolios) }),
};

/** A pulled config with what an older build left out of it for its lists and portfolios, where the snapshot still carries it. */
function withCarriedParts(payload: unknown, snapshot: SyncSnapshot | undefined): unknown {
  const carried = (id: string, field: string) => withFieldsFrom({}, recordOrNull(snapshot?.contributors[id]?.payload) ?? {}, [field]);
  return isRecord(payload) ? {
    ...carried(watchlistOrdersSyncContributor.id, WATCHLIST_ORDERS),
    ...carried(watchlistFormulasSyncContributor.id, WATCHLIST_FORMULAS),
    ...carried(portfolioSymbolWeightsSyncContributor.id, PORTFOLIO_SYMBOL_WEIGHTS),
    ...payload,
  } : payload;
}

export const coreConfigSyncContributor: SyncContributor = {
  id: CORE_CONFIG_CONTRIBUTOR_ID,
  schemaVersion: 1,
  // Only layouts wait for a successful config save. Other fields may have reached a sibling's baseline without ever
  // reaching this page, so it takes those it shows.
  browserBaseline: (local, shared, config) => {
    const own = withWorkspaceFrom(isRecord(local) ? local : {}, shared);
    return config && isRecord(local) && isRecord(shared) ? withValuesShown(own, shared, collectedPayload(config), WORKSPACE_FIELDS) : own;
  },
  // A build before the list parts pushes without them each time: putting them back is no edit. One the user makes shows in
  // the contributor each part has to itself, which that build passes on as it came.
  edits: (payload) => (isRecord(payload)
    ? configPayloadEdits(Object.fromEntries(Object.entries(payload).filter(([key]) => !LIST_PARTS.includes(key)))) : payload),
  flush: (payload, { state, baselinePayload }) => isRecord(payload)
    ? withRuleLedger(withPluginConfigFrom(payload, collectedPayload(state.config)), baselinePayload, payload)
    : payload,
  collect: async ({ state, baselinePayload, memo, dispatch, attempt }) => {
    let config = state.config;
    // A first upload or unchanged revision has no apply step. Migrate old
    // idless tabs here too, before saving and sending the same identities.
    if (dispatch && !attempt?.retry && config.layouts.some(tab => !tab.id)) {
      config = { ...config, layouts: identifyLocalTabs(config.layouts, baselinePayload) };
      dispatch({ type: "SET_CONFIG", config });
    }
    const { payload, needsSave } = withLayoutProvenance(
      withRuleLedger(collectedPayload(config), baselinePayload, attempt?.pulledPayload),
      baselinePayload,
      memo?.get(),
    );
    // No apply runs on an empty cloud or an unchanged revision. An outgoing edit
    // must reach disk before an accepted push makes it the next merge baseline.
    // In a browser leave unrelated edits on the normal save schedule. An
    // early write would make them pending edits on every other page too.
    // When an alert was last checked is no edit: it is saved on its own schedule.
    if (memo && !attempt?.retry && attempt?.savedConfig !== config
      && (needsSave || (!workspaceHost().isWorkspaceCurrent && !valuesEqual(configPayloadEdits(payload), configPayloadEdits(baselinePayload))))) {
      const saved = await saveForSync(config, attempt);
      if (saved && needsSave) rememberOutgoingLayout(payload, config, memo);
    }
    if (attempt?.retry) {
      // Alert rules missing from disk would look deleted at launch, so they too wait for a save that succeeds.
      attempt.retry.baselinePayload = withPluginConfigFrom(withWorkspaceFrom(payload, baselinePayload), baselinePayload);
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
    attempt, snapshot, baselinePayload, retryBaseline, baselineState, state, getState, isCurrent, commitApplied, invalidateLastPush, dispatch, tickerRepository, memo, manualLotPlan,
  }) => {
    payload = withCarriedParts(payload, snapshot);
    const started = baselinePayload;
    baselinePayload = retryBaseline ?? baselinePayload;
    const pushedAt = snapshot?.contributors[CORE_CONFIG_CONTRIBUTOR_ID]?.updatedAt;
    const layoutContext: LayoutMergeContext = { memo: memo?.get(), pushedAt };
    const detachedPortfolios = manualLotPlan?.detachedPortfolios;
    const filedIn = listsHoldingTickers(state.tickers.values(), baselinePayload, attempt?.unread);
    const letGo = manualLotPlan?.removedPortfolioIds;
    const merge = (config: AppConfig) => {
      const merged = mergeConfigPayload(
        config, payload, baselineState.config, baselinePayload, layoutContext, localOnlyScope(config), filedIn,
      );
      if (!merged) return null;
      const kept = withSyncTimesHeldBack(detachedPortfolios?.size ? withDetachedPortfolios(merged, detachedPortfolios) : merged, config, snapshot);
      return letGo?.size ? { ...kept, portfolios: kept.portfolios.filter(({ id }) => !letGo.has(id)) } : kept;
    };
    let nextConfig = merge(state.config);
    if (!nextConfig) return;
    let syncedPayload = recordOrNull(baselinePayload);
    const removed = removedBrokerHoldings(state.config, nextConfig, {
      detachedPortfolioIds: detachedPortfolios?.size ? new Set(detachedPortfolios.keys()) : undefined,
      extraRemovedPortfolioIds: letGo,
    });
    const saveLayout = layoutContext.merged && (nextConfig.layouts !== state.config.layouts
      || layoutIntent(layoutContext.merged.wire) !== layoutIntent(baselinePayload));
    if (removed) {
      // Keep the profile until row and config writes succeed, so a failed
      // cleanup remains visible to the next attempt.
      const cleanTickers = () => persistTickerCleanup({
        tickerRepository,
        getTickers: () => getState().tickers,
        transform: (ticker) => (attempt?.unread?.has(ticker.metadata.ticker) ? ticker : withoutRemovedBrokerHoldings(ticker, removed)),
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
        const applied = withPluginConfigFrom(withWorkspaceFrom(payload, null), null);
        const updated = { ...baselinePayload };
        for (const [key, value] of Object.entries(applied)) {
          const field = key as keyof AppConfig;
          // A list missing from disk would look deleted at launch, so a pull that brings one counts once it is saved.
          if (LISTS.includes(key) && bringsEntry(value, baselinePayload[key])) continue;
          if (!valuesEqual(state.config[field], nextConfig[field]) && valuesEqual(nextConfig[field], value)) updated[key] = value;
        }
        if (!valuesEqual(updated, baselinePayload)) commitApplied(syncedPayload = updated);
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
    if (isRecord(payload)) {
      // What this pull brought is now on disk, so whatever still differs from it is this device's own edit. The
      // next pull is compared with it, even if nothing is pushed until then.
      if (syncedPayload && !attempt?.retry) {
        const lists = listsOf(payload);
        const merged = withPulledPluginConfig(syncedPayload, payload);
        if (merged !== syncedPayload || !valuesEqual(lists, withFieldsFrom({}, syncedPayload, Object.keys(lists)))) commitApplied?.({ ...merged, ...lists });
        // So is one that follows a refused push. Only layouts keep their own account of what went out.
        if (attempt) attempt.retryBaseline = (next) => withWorkspaceFrom({ ...merged, ...listsToRetryWith(lists, started, next) }, baselinePayload);
      }
      const sent = (copy: Record<string, unknown>) => ({ ...Object.fromEntries(LIST_PARTS.map((key) => [key, []])), ...listsOf(copy) });
      if (!holdsPluginEdits(payload, nextConfig.pluginConfig) || !valuesEqual(sent(payload), sent(collectedPayload(nextConfig)))) invalidateLastPush?.();
    }
    if (memo) rememberCloudLayout(layoutContext.merged, getState().config, memo);
  },
};
