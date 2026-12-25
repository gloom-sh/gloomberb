import { normalizeStoredBaseCurrency } from "../utils/base-currency";
import { stableStringify } from "../utils/hash";
import type { AppConfig, BrokerInstanceConfig } from "../types/config";
import type { Portfolio, TickerRecord, Watchlist } from "../types/ticker";
import {
  addLegacyBuiltinDisabledPluginAliases,
  addLegacyBuiltinPluginOwnerAliases,
  decodeBuiltinDisabledPluginIds,
  encodeBuiltinDisabledPluginIds,
} from "../plugins/ownership";
import { isRecord } from "../utils/guards";
import {
  isLocalOnlyInstance,
  isLocalOnlyPortfolio,
  publicConfig,
  withLocalOnlyEntries,
  type LocalOnlyScope,
} from "./local-only";
import { mergeLocalBrokerPortfolioIdentity } from "./broker-identity";
import { mergeDuplicateCollections } from "../portfolio/duplicate-collections";
import { mergeCollections } from "./collection-merge";
import { idsOf, mergeBrokerInstances, withoutRemovedBrokerPortfolios } from "./broker-instances";
import {
  collectLayoutPayload,
  mergeLayouts,
  type LayoutMergeContext,
} from "./layout-merge";
import { mergePluginConfig, PLUGIN_CONFIG_MERGED_BY_KEY, withListedLevels } from "./plugin-config-merge";
import type { UnreadRows } from "./unread-rows";
import {
  collectWatchlistFormulas,
  collectWatchlistOrders,
  PORTFOLIOS_CARRY_OTHER_CASH,
  sanitizeBrokerInstance,
  sanitizePortfolio,
  sanitizeUnknown,
  sanitizeWatchlist,
  WATCHLIST_FORMULAS,
  WATCHLIST_ORDERS,
  WATCHLISTS_CARRY_GROUPS,
  withListParts,
  withLocalOtherCash,
  withLocalWatchlistFields,
  withSymbolWeights,
} from "./sanitize";

export function collectCoreConfigPayload(config: AppConfig) {
  return sanitizeUnknown({
    configVersion: config.configVersion,
    baseCurrency: config.baseCurrency,
    refreshIntervalMinutes: config.refreshIntervalMinutes,
    portfolios: config.portfolios.map(sanitizePortfolio),
    // The portfolios carry their cash in other currencies: one without it holds no more.
    [PORTFOLIOS_CARRY_OTHER_CASH]: true,
    watchlists: config.watchlists.map(sanitizeWatchlist),
    [WATCHLISTS_CARRY_GROUPS]: true,
    [WATCHLIST_ORDERS]: collectWatchlistOrders(config.watchlists),
    [WATCHLIST_FORMULAS]: collectWatchlistFormulas(config.watchlists),
    ...withSymbolWeights({}, config.portfolios),
    ...collectLayoutPayload(config),
    brokerInstances: config.brokerInstances.map(sanitizeBrokerInstance),
    // This build merges profiles one by one before it pushes, so a profile
    // missing from its list was removed, not one it never pulled.
    brokerInstancesMergedById: true,
    disabledPlugins: addLegacyBuiltinDisabledPluginAliases(encodeBuiltinDisabledPluginIds(config.disabledPlugins)),
    disabledSources: config.disabledSources,
    pluginConfig: addLegacyBuiltinPluginOwnerAliases(withListedLevels(config.pluginConfig)),
    [PLUGIN_CONFIG_MERGED_BY_KEY]: true,
    theme: config.theme,
    chartPreferences: config.chartPreferences,
    valueFlashingEnabled: config.valueFlashingEnabled,
    recentTickers: config.recentTickers,
    recentCommands: config.recentCommands,
    // Completion is monotonic in synced state. A device only advertises the
    // completed state, while resumable progress and incomplete state stay local.
    onboardingComplete: config.onboardingComplete === true ? true : undefined,
  });
}

export function valuesEqual(left: unknown, right: unknown): boolean {
  return stableStringify(left) === stableStringify(right);
}

/** A pulled config without profiles and portfolios that are local-only here (an older build may have pushed them). */
function publicConfigPayload(payload: Record<string, unknown>, scope: LocalOnlyScope): Record<string, unknown> {
  const without = (entries: unknown, isLocal: (entry: Record<string, unknown>) => boolean) => (
    Array.isArray(entries) ? entries.filter((entry) => !isRecord(entry) || !isLocal(entry)) : entries
  );
  return {
    ...payload,
    ...("brokerInstances" in payload ? { brokerInstances: without(payload.brokerInstances, (entry) => isLocalOnlyInstance({ id: String(entry.id) }, scope)) } : {}),
    ...("portfolios" in payload ? { portfolios: without(payload.portfolios, (entry) => isLocalOnlyPortfolio(entry as unknown as Portfolio, scope)) } : {}),
  };
}

/**
 * A synced value as this build loads it. An older build's last push may hold a team's list without its
 * team, or once per sync it went through. This build heals both on load and pushes the team, so an
 * upgrade alone differs from that push without any edit made here. Comparing healed copies tells
 * that apart from a real local edit, which still differs once healed.
 */
function asLoaded(key: string, value: unknown): unknown {
  if ((key !== "watchlists" && key !== "portfolios") || !Array.isArray(value)) return value;
  return value.every((entry) => isRecord(entry) && typeof entry.id === "string")
    ? mergeDuplicateCollections(value as Array<{ id: string }>)
    : value;
}

/** The lists and portfolios tickers are filed in, which only a device that never synced asks. `unread` rows may be in any. */
export function listsHoldingTickers(tickers: Iterable<TickerRecord>, lastSyncedPayload: unknown, unread?: UnreadRows): Pick<ReadonlySet<string>, "has"> | undefined {
  if (isRecord(lastSyncedPayload)) return undefined;
  return unread?.size ? { has: () => true } : new Set([...tickers].flatMap(({ metadata }) => (
    [...metadata.watchlists, ...metadata.portfolios, ...metadata.positions.map(({ portfolio }) => portfolio)]
  )));
}

export function mergeConfigPayload(
  config: AppConfig,
  payload: unknown,
  baselineConfig: AppConfig = config,
  lastSyncedPayload?: unknown,
  layoutContext: LayoutMergeContext = {},
  scope: LocalOnlyScope | null = null,
  /** The lists and portfolios tickers are filed in here, for a device that never synced. */
  filedIn: Pick<ReadonlySet<string>, "has"> = new Set(),
): AppConfig | null {
  if (!isRecord(payload)) return null;
  if (scope) {
    // Merged as if the local-only profiles and portfolios were not here, then put back as they were.
    const local = publicConfig(config, scope);
    const merged = mergeConfigPayload(local, publicConfigPayload(payload, scope), baselineConfig === config ? local : publicConfig(baselineConfig, scope),
      lastSyncedPayload, layoutContext, null, filedIn);
    return merged && {
      ...merged,
      brokerInstances: withLocalOnlyEntries(merged.brokerInstances, config.brokerInstances, (instance) => isLocalOnlyInstance(instance, scope)),
      portfolios: withLocalOnlyEntries(merged.portfolios, config.portfolios, (portfolio) => isLocalOnlyPortfolio(portfolio, scope)),
    };
  }
  const next: AppConfig = { ...config };
  // Two guards, both needed. baselineConfig catches edits made while this pull was in flight.
  const lastSynced = isRecord(lastSyncedPayload) ? withListParts(lastSyncedPayload) : null;
  const wirePayload = (source: AppConfig) => withListParts(collectCoreConfigPayload(source) as Record<string, unknown>);
  const localPayload = wirePayload(config);
  const matchesLastSynced = (key: string) => {
    if (!lastSynced || !(key in lastSynced)) return true;
    const local = asLoaded(key, localPayload[key]);
    const prior = asLoaded(key, lastSynced[key]);
    return valuesEqual(local, prior);
  };
  const canApply = <K extends keyof AppConfig>(key: K) => (
    valuesEqual(config[key], baselineConfig[key]) && matchesLastSynced(key as string)
  );
  const assign = <K extends keyof AppConfig>(key: K) => {
    if (key in payload && canApply(key)) {
      next[key] = payload[key as string] as AppConfig[K];
    }
  };

  assign("baseCurrency");
  // A device on an older version may still send a name or sign (Canadian dollar, CA$): it applies as its code, as a saved one loads.
  if (typeof next.baseCurrency === "string" && next.baseCurrency.trim()) next.baseCurrency = normalizeStoredBaseCurrency(next.baseCurrency);
  assign("refreshIntervalMinutes");
  // Profiles before portfolios: the profiles that stay tell an account linked
  // on another device from what a removed profile left behind.
  const syncedIds = Array.isArray(lastSynced?.brokerInstances) ? idsOf(lastSynced.brokerInstances) : null;
  if (Array.isArray(payload.brokerInstances)) {
    next.brokerInstances = mergeBrokerInstances(
      config.brokerInstances,
      payload.brokerInstances as Array<Partial<BrokerInstanceConfig>>,
      canApply("brokerInstances"),
      Array.isArray(lastSynced?.brokerInstances) ? lastSynced.brokerInstances : null,
      payload.brokerInstancesMergedById === true,
    );
  }
  // Lists and portfolios merge one by one (`mergeCollections`), against the last synced copy as this build loads it.
  const mergeEntries = (key: "portfolios" | "watchlists", pulled: Array<Portfolio | Watchlist>) => {
    const own = localPayload[key] as Array<Portfolio | Watchlist>;
    const synced = lastSynced && key in lastSynced ? asLoaded(key, lastSynced[key]) : null;
    const started = synced || config === baselineConfig ? own : wirePayload(baselineConfig)[key] as typeof own;
    const merged = mergeCollections(own, pulled, synced, started, (id) => filedIn.has(id));
    if (!merged) return canApply(key) ? pulled : config[key];
    // One taken as it is here keeps what only this device knows of it.
    const entries = merged.map((entry) => { const at = own.indexOf(entry as Watchlist); return at < 0 ? entry : config[key][at]!; });
    return entries.length === own.length && entries.every((entry, at) => entry === config[key][at]) ? config[key] : entries;
  };
  // An older build pushes its lists and portfolios without what it does not know of them: they keep what they have here.
  // To a portfolio deleted here since the last sync goes what it had then, or it would seem edited there.
  const ownIds = idsOf(config.portfolios);
  const deleted = (Array.isArray(lastSynced?.portfolios) ? lastSynced.portfolios as Portfolio[] : []).filter(({ id }) => !ownIds.has(id));
  const { watchlists, portfolios: pulledPortfolios } = withListParts(payload, { watchlists: config.watchlists, portfolios: [...config.portfolios, ...deleted] });
  if (Array.isArray(pulledPortfolios)) {
    // One entry per id: its copy may also list a team's portfolio once per sync it went through.
    const portfolios = mergeEntries("portfolios", mergeDuplicateCollections(
      withLocalOtherCash(pulledPortfolios, config.portfolios, payload[PORTFOLIOS_CARRY_OTHER_CASH] === true),
    )) as Portfolio[];
    if (portfolios !== config.portfolios) {
      next.portfolios = mergeDuplicateCollections(mergeLocalBrokerPortfolioIdentity(config.portfolios, portfolios, next.brokerInstances));
    }
  }
  if (Array.isArray(watchlists)) {
    next.watchlists = mergeEntries("watchlists", withLocalWatchlistFields(
      mergeDuplicateCollections(watchlists), config.watchlists, payload[WATCHLISTS_CARRY_GROUPS] === true,
    )) as Watchlist[];
  }
  assign("disabledSources");
  assign("theme");
  assign("chartPreferences");
  assign("valueFlashingEnabled");
  assign("recentTickers");
  assign("recentCommands");
  // Sync can complete onboarding on another device, but never reopen it.
  // Resumable progress remains local until this installation completes it.
  if (
    !config.onboardingProgress
    && config.onboardingComplete !== true
    && payload.onboardingComplete === true
    && canApply("onboardingComplete")
  ) {
    next.onboardingComplete = true;
  }

  if (
    canApply("disabledPlugins")
    && Array.isArray(payload.disabledPlugins)
    && payload.disabledPlugins.every((pluginId) => typeof pluginId === "string")
  ) {
    next.disabledPlugins = decodeBuiltinDisabledPluginIds(payload.disabledPlugins);
  }
  next.pluginConfig = mergePluginConfig(config.pluginConfig, baselineConfig.pluginConfig, payload, lastSynced);

  const workspace = mergeLayouts(config, localPayload, baselineConfig, lastSynced, payload, layoutContext);
  if (workspace) Object.assign(next, workspace);

  if (Array.isArray(payload.brokerInstances) && syncedIds) {
    next.portfolios = withoutRemovedBrokerPortfolios(config, next, syncedIds, payload.portfolios);
  }
  return next;
}
