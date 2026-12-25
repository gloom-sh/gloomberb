import { ALERTS_PLUGIN_ID, CATALYST_POLL_STATUS_KEY } from "../plugins/builtin/app/alerts/constants";
import { parsePriceLevels, PRICE_LEVELS_KEY } from "../plugins/builtin/equities/chart-composer/price-levels";
import { normalizeBuiltinPluginStateMap } from "../plugins/ownership";
import type { AppConfig } from "../types/config";
import { isRecord, recordOrNull } from "../utils/guards";
import { stableStringify } from "../utils/hash";
import { mergeRuleList, RULE_LEDGER_KEY, ruleLedgerOf, ruleListEdits, writeRuleLedger } from "./alert-rules";
import { readsAsSecret, sanitizeUnknown, withLocalPluginSecrets } from "./sanitize";

type PluginConfig = AppConfig["pluginConfig"];

/**
 * Says the app that wrote a payload merges plugin settings key by key before it pushes, so a key missing
 * from it was removed. An app without the mark pushes its whole map, and may never have seen the key.
 */
export const PLUGIN_CONFIG_MERGED_BY_KEY = "pluginConfigMergedByKey";

const same = (a: unknown, b: unknown) => a === b || stableStringify(a) === stableStringify(b);

/** The plugin settings of a synced payload under the ids this version reads them by, or null when it carries none. */
function payloadPluginConfig(payload: unknown): PluginConfig | null {
  const value = isRecord(payload) ? payload.pluginConfig : null;
  return isRecord(value) && Object.values(value).every(isRecord)
    ? normalizeBuiltinPluginStateMap(value as PluginConfig)
    : null;
}

/** The chart's price levels are a setting of this plugin, by listing. */
const LEVELS_PLUGIN_ID = "ticker-research";
/** Where the levels of a listing whose key reads as a secret's name (PATH:NYSE) go out: an app from before it carries the setting along unread. */
const LISTED_LEVELS_KEY = "priceLevelsByListing";

const listedLevels = (value: unknown) => parsePriceLevels(Object.fromEntries((Array.isArray(value) ? value : []).flatMap((entry) => (
  isRecord(entry) && typeof entry.listing === "string" ? [[entry.listing, entry.levels] as const] : []
))));

/** Plugin settings with the levels of such listings in a list beside the others, where the listing is no field's name. */
export function withListedLevels(config: PluginConfig): PluginConfig {
  const { [PRICE_LEVELS_KEY]: levels, [LISTED_LEVELS_KEY]: listed, ...settings } = config[LEVELS_PLUGIN_ID] ?? {};
  const stored = Object.entries(recordOrNull(levels) ?? {});
  const named = parsePriceLevels(Object.fromEntries(stored.filter(([listing]) => readsAsSecret(listing))));
  const rows = Object.entries({ ...listedLevels(listed), ...named }).map(([listing, entries]) => ({ listing, levels: entries }))
    .sort((left, right) => (left.listing < right.listing ? -1 : 1));
  if (rows.length === 0) return config;
  const others = isRecord(levels) ? Object.fromEntries(stored.filter(([listing]) => !(listing in named))) : levels;
  return { ...config, [LEVELS_PLUGIN_ID]: { ...settings, ...(others === undefined ? {} : { [PRICE_LEVELS_KEY]: others }), [LISTED_LEVELS_KEY]: rows } };
}

/** Those levels back with the others, as the chart keeps them. */
function withLevelsInPlace(config: PluginConfig): PluginConfig {
  const { [LISTED_LEVELS_KEY]: listed, ...settings } = config[LEVELS_PLUGIN_ID] ?? {};
  return listed === undefined ? config : {
    ...config, [LEVELS_PLUGIN_ID]: { ...settings, [PRICE_LEVELS_KEY]: { ...recordOrNull(settings[PRICE_LEVELS_KEY]), ...listedLevels(listed) } },
  };
}

/** Plugin settings as they are synced: without this device's secrets. */
const onTheWire = (config: PluginConfig) => sanitizeUnknown(withListedLevels(normalizeBuiltinPluginStateMap(config))) as PluginConfig;

/** The union of both maps' keys, own ones first. */
const keysOf = (...maps: Array<object | undefined>) => new Set(maps.flatMap((map) => Object.keys(map ?? {})));

/**
 * A pulled copy's plugin settings merged into this device's, plugin by plugin and key by key against the copy
 * both last agreed on. A key changed on one side takes that side's value. One changed on both keeps this
 * device's, and this device's push carries it on: the last device to sync wins. A change beats a removal.
 * Alert rules merge rule by rule instead (`mergeRuleList`).
 */
export function mergePluginConfig(
  local: PluginConfig,
  /** This device's settings when the pull began: on a first pull they tell an edit made meanwhile. */
  started: PluginConfig,
  payload: Record<string, unknown>,
  lastSyncedPayload: unknown,
): PluginConfig {
  const pulled = payloadPluginConfig(payload);
  if (!pulled) return local;
  const lastSynced = payloadPluginConfig(lastSyncedPayload);
  const synced = lastSynced !== null;
  const base = lastSynced ?? onTheWire(started);
  const removesKeys = payload[PLUGIN_CONFIG_MERGED_BY_KEY] === true;
  const raw = withListedLevels(normalizeBuiltinPluginStateMap(local));
  const mine = onTheWire(local);
  const theirLedger = ruleLedgerOf(pulled[ALERTS_PLUGIN_ID]);
  const baseLedger = ruleLedgerOf(synced ? base[ALERTS_PLUGIN_ID] : undefined);

  const mergeKey = (pluginId: string, key: string): unknown => {
    const [ours, theirs, before] = [mine[pluginId]?.[key], pulled[pluginId]?.[key], base[pluginId]?.[key]];
    const own = raw[pluginId]?.[key];
    if (same(ours, theirs)) return own;
    if (pluginId === ALERTS_PLUGIN_ID) {
      // What this device last did, not a setting.
      if (key === CATALYST_POLL_STATUS_KEY) return own ?? theirs;
      const rules = mergeRuleList({ mine: ours, theirs, base: before, synced, mergesRules: removesKeys, theirLedger, baseLedger });
      if (rules !== null) return rules;
    }
    if (theirs === undefined) return synced && removesKeys && same(ours, before) ? undefined : own;
    if (ours === undefined) return before === undefined || (synced && !same(theirs, before)) ? theirs : undefined;
    return same(ours, before) ? theirs : own;
  };

  const merged: PluginConfig = {};
  for (const pluginId of keysOf(raw, pulled)) {
    const state: Record<string, unknown> = {};
    for (const key of keysOf(raw[pluginId], pulled[pluginId])) {
      if (pluginId === ALERTS_PLUGIN_ID && key === RULE_LEDGER_KEY) continue;
      const value = mergeKey(pluginId, key);
      if (value !== undefined) state[key] = value;
    }
    if (Object.keys(state).length > 0 || pluginId in pulled || !(pluginId in base)) merged[pluginId] = state;
  }
  const next = withLevelsInPlace(withLocalPluginSecrets(merged, raw));
  return same(next, local) ? local : next;
}

/** `payload` with the ledger of every alert rule it and the copies it was merged from know of. */
export function withRuleLedger(payload: Record<string, unknown>, ...known: unknown[]): Record<string, unknown> {
  const pluginConfig = isRecord(payload.pluginConfig) ? payload.pluginConfig as PluginConfig : {};
  const alerts = pluginConfig[ALERTS_PLUGIN_ID];
  const ledger = writeRuleLedger(alerts, known.map((copy) => payloadPluginConfig(copy)?.[ALERTS_PLUGIN_ID]));
  return ledger
    ? { ...payload, pluginConfig: { ...pluginConfig, [ALERTS_PLUGIN_ID]: { ...alerts, [RULE_LEDGER_KEY]: ledger } } }
    : payload;
}

/**
 * `synced` with the plugin settings of a copy that has since been merged here: what the next pull is compared
 * with. The same object when that copy differs only in its checks.
 */
export function withPulledPluginConfig(synced: Record<string, unknown>, pulled: Record<string, unknown>): Record<string, unknown> {
  if (!payloadPluginConfig(pulled)) return synced;
  const next = { ...synced, pluginConfig: withRuleLedger(pulled, synced).pluginConfig };
  const known = (payload: Record<string, unknown>) => payloadPluginConfig(payload)?.[ALERTS_PLUGIN_ID]?.[RULE_LEDGER_KEY];
  return known(next) === known(synced) && same(pluginEdits(next), pluginEdits(synced)) ? synced : next;
}

/** `payload` with `keys` as `source` has them, or without those it has not. */
export function withFieldsFrom(payload: Record<string, unknown>, source: unknown, keys: readonly string[]): Record<string, unknown> {
  const next = { ...payload };
  for (const key of keys) {
    if (isRecord(source) && key in source) next[key] = source[key];
    else delete next[key];
  }
  return next;
}

/** `payload` with the plugin settings `source` has, or none, and what it says of how they were merged. */
export const withPluginConfigFrom = (payload: Record<string, unknown>, source: unknown) => (
  withFieldsFrom(payload, source, ["pluginConfig", PLUGIN_CONFIG_MERGED_BY_KEY])
);

/**
 * A synced config without what checking alerts writes into it. Two payloads equal without it hold the same
 * edits, and differ only in when and at what price their rules were last checked.
 */
export function configPayloadEdits(payload: unknown): unknown {
  if (!isRecord(payload)) return payload;
  const { [PLUGIN_CONFIG_MERGED_BY_KEY]: _mark, ...edits } = payload;
  const plugins = isRecord(payload.pluginConfig) ? payload.pluginConfig : null;
  const alerts = plugins?.[ALERTS_PLUGIN_ID];
  if (!isRecord(alerts)) return edits;
  const { [RULE_LEDGER_KEY]: _ledger, [CATALYST_POLL_STATUS_KEY]: _status, ...settings } = alerts;
  return {
    ...edits,
    pluginConfig: {
      ...plugins,
      [ALERTS_PLUGIN_ID]: Object.fromEntries(Object.entries(settings).map(([key, value]) => [key, ruleListEdits(value)])),
    },
  };
}

/** Whether a synced copy already holds this device's plugin settings, leaving aside what a check writes. */
export function holdsPluginEdits(payload: Record<string, unknown>, local: PluginConfig): boolean {
  return same(pluginEdits(payload), pluginEdits({ pluginConfig: onTheWire(local) }));
}

const pluginEdits = (payload: Record<string, unknown>) => configPayloadEdits({ pluginConfig: payloadPluginConfig(payload) });
