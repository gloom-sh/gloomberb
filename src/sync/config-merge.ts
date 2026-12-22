import { normalizeStoredBaseCurrency } from "../utils/base-currency";
import { fnv1aHex, stableStringify } from "../utils/hash";
import type { AppConfig, BrokerInstanceConfig } from "../types/config";
import type { Portfolio, Watchlist } from "../types/ticker";
import {
  addLegacyBuiltinDisabledPluginAliases,
  addLegacyBuiltinPluginOwnerAliases,
  decodeBuiltinDisabledPluginIds,
  encodeBuiltinDisabledPluginIds,
  normalizeBuiltinPluginStateMap,
} from "../plugins/ownership";
import { isRecord } from "../utils/guards";
import {
  isLocalOnlyInstance,
  isLocalOnlyPortfolio,
  localOnlyScope,
  publicConfig,
  withLocalOnlyEntries,
  type LocalOnlyScope,
} from "./local-only";
import { mergeLocalBrokerPortfolioIdentity } from "./broker-identity";
import { mergeDuplicateCollections } from "../portfolio/duplicate-collections";
import { idsOf, mergeBrokerInstances, withoutRemovedBrokerPortfolios } from "./broker-instances";
import {
  collectLayoutPayload,
  mergeLayouts,
  type LayoutMergeContext,
} from "./layout-merge";
import {
  PORTFOLIOS_CARRY_OTHER_CASH,
  sanitizeBrokerInstance,
  sanitizePortfolio,
  sanitizeUnknown,
  sanitizeWatchlist,
  WATCHLISTS_CARRY_GROUPS,
  withLocalOtherCash,
  withLocalPluginSecrets,
  withLocalWatchlistFields,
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
    ...collectLayoutPayload(config),
    brokerInstances: config.brokerInstances.map(sanitizeBrokerInstance),
    // This build merges profiles one by one before it pushes, so a profile
    // missing from its list was removed, not one it never pulled.
    brokerInstancesMergedById: true,
    disabledPlugins: addLegacyBuiltinDisabledPluginAliases(encodeBuiltinDisabledPluginIds(config.disabledPlugins)),
    disabledSources: config.disabledSources,
    pluginConfig: addLegacyBuiltinPluginOwnerAliases(config.pluginConfig),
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

function isPluginStateMap(value: unknown): value is Record<string, Record<string, unknown>> {
  return isRecord(value) && Object.values(value).every(isRecord);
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

// An ordinary user save can put a pulled or uploaded value on disk even
// when sync's own save fails. Recognize it on restart without advancing
// the baseline. A successful config commit clears these fingerprints.
function fingerprint(key: string, value: unknown) {
  return fnv1aHex(stableStringify([key, asLoaded(key, value)]));
}

// If an older value falls out, normal baseline comparison preserves it
// as a potential local edit. Never infer that an unknown value was synced.
const MAX_FIELD_FINGERPRINTS = 128;

export function syncedFieldFingerprints(
  payload: unknown, baseline: unknown, memo: unknown, pull?: { source: AppConfig; applied: AppConfig },
) {
  if (!isRecord(payload) || !isRecord(baseline)) return;
  const received = new Set<string>(isRecord(memo) && Array.isArray(memo.received) ? memo.received : []);
  for (const [key, value] of Object.entries(payload)) {
    if (key.startsWith("layout") || key === "activeLayoutIndex" || valuesEqual(value, baseline[key])) continue;
    const field = key as keyof AppConfig;
    if (pull && valuesEqual(pull.source[field], pull.applied[field])) continue;
    const hash = fingerprint(key, value);
    received.delete(hash);
    received.add(hash);
  }
  return received.size ? [...received].slice(-MAX_FIELD_FINGERPRINTS) : undefined;
}

// At launch only the reopened values that match history are known to be
// synced. After a pull only fields actually changed by apply advance here,
// even if an unrelated outgoing change is later rejected.
export function liveConfigBaseline(
  config: AppConfig, baseline: unknown,
  evidence: { received: string[] } | { before: AppConfig } | { previousLiveBaseline: Record<string, unknown> },
) {
  if (!isRecord(baseline)) return;
  const live = { ...baseline };
  const payload = collectCoreConfigPayload(publicConfig(config, localOnlyScope(config))) as Record<string, unknown>;
  for (const [key, value] of Object.entries(payload)) {
    if (key.startsWith("layout") || key === "activeLayoutIndex") continue;
    const field = key as keyof AppConfig;
    const synced = "before" in evidence
      ? !valuesEqual(evidence.before[field], config[field])
      : "received" in evidence ? evidence.received.includes(fingerprint(key, value))
      : valuesEqual(evidence.previousLiveBaseline[key], value);
    if (synced) live[key] = value;
  }
  return live;
}

export function mergeConfigPayload(
  config: AppConfig,
  payload: unknown,
  baselineConfig: AppConfig = config,
  lastSyncedPayload?: unknown,
  layoutContext: LayoutMergeContext = {},
  scope: LocalOnlyScope | null = null,
): AppConfig | null {
  if (!isRecord(payload)) return null;
  if (scope) {
    // Merged as if the local-only profiles and portfolios were not here, then put back as they were.
    const local = publicConfig(config, scope);
    const merged = mergeConfigPayload(local, publicConfigPayload(payload, scope), baselineConfig === config ? local : publicConfig(baselineConfig, scope),
      lastSyncedPayload, layoutContext);
    return merged && {
      ...merged,
      brokerInstances: withLocalOnlyEntries(merged.brokerInstances, config.brokerInstances, (instance) => isLocalOnlyInstance(instance, scope)),
      portfolios: withLocalOnlyEntries(merged.portfolios, config.portfolios, (portfolio) => isLocalOnlyPortfolio(portfolio, scope)),
    };
  }
  const next: AppConfig = { ...config };
  // Two guards, both needed. baselineConfig catches edits made while this pull was in flight.
  const lastSynced = isRecord(lastSyncedPayload) ? lastSyncedPayload : null;
  const localPayload = collectCoreConfigPayload(config) as Record<string, unknown>;
  const matchesLastSynced = (key: string) => (
    !lastSynced || valuesEqual(asLoaded(key, localPayload[key]), asLoaded(key, lastSynced[key]))
  );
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
  // An older build pushes its portfolios without their cash in other currencies: they keep what they hold here.
  if ("portfolios" in payload && canApply("portfolios")) {
    const syncedPortfolios = payload.portfolios;
    // One entry per id: an older build's copy may list a team's portfolio once per sync it went through.
    next.portfolios = Array.isArray(syncedPortfolios)
      ? mergeDuplicateCollections(mergeLocalBrokerPortfolioIdentity(
        config.portfolios,
        withLocalOtherCash(syncedPortfolios, config.portfolios, payload[PORTFOLIOS_CARRY_OTHER_CASH] === true),
        next.brokerInstances,
      ))
      : syncedPortfolios as AppConfig["portfolios"];
  }
  // An older build pushes its lists without their groups: they keep the groups they have here.
  if ("watchlists" in payload && canApply("watchlists")) {
    // One entry per id, a team's list with its team: an older build's copy may hold a team list once per sync it went through.
    next.watchlists = Array.isArray(payload.watchlists)
      ? withLocalWatchlistFields(mergeDuplicateCollections(payload.watchlists), config.watchlists, payload[WATCHLISTS_CARRY_GROUPS] === true)
      : payload.watchlists as Watchlist[];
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
  if (canApply("pluginConfig") && isPluginStateMap(payload.pluginConfig)) {
    next.pluginConfig = withLocalPluginSecrets(
      normalizeBuiltinPluginStateMap(payload.pluginConfig),
      config.pluginConfig,
    );
  }

  const workspace = mergeLayouts(config, localPayload, baselineConfig, lastSynced, payload, layoutContext);
  if (workspace) Object.assign(next, workspace);

  if (Array.isArray(payload.brokerInstances) && syncedIds) {
    next.portfolios = withoutRemovedBrokerPortfolios(config, next, syncedIds, payload.portfolios);
  }
  return next;
}
