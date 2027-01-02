import type {
  AppConfig,
  BrokerInstanceConfig,
  ChartPreferences,
  KeybindingsConfig,
  LayoutConfig,
  OnboardingProgress,
  LayoutOrigin,
  RecentCommand,
  SavedLayout,
  TelemetryConfig,
} from "../../../types/config";
import {
  cloneLayout,
  createDefaultConfig,
  CURRENT_CONFIG_VERSION,
  getPlacedPaneInstanceIds,
} from "../../../types/config";
import type { Portfolio, Watchlist } from "../../../types/ticker";
import { isLanguagePreference } from "../../../i18n/languages";
import { clampFontSize } from "../../../theme/font-scale";
import { isLayoutConfig, sanitizeLayout } from "../layout";
import { migrateSavedConfig, type ConfigMigrationHost } from "./migrations";
import { encodeBuiltinDisabledPluginIds, expandBuiltinPluginGroups } from "../../../plugins/ownership";
import { sanitizeSavedPaneState } from "./pane-state";
import { stripLegacyNewsSnapshots } from "../../news-pane-snapshots";
import { isRecord } from "../../../utils/guards";
import { normalizeWatchlistFormulas } from "../../../portfolio/watchlist-formulas";
import { normalizeWatchlistGroups } from "../../../portfolio/watchlist-groups";
import { normalizeWatchlistOrder } from "../../../portfolio/watchlist-order";
import { mergeDuplicateCollections } from "../../../portfolio/duplicate-collections";
import { readExcludedAccounts } from "../../../brokers/account-choice";
import { portfolioCashBalances, withPortfolioCashBalances } from "../../../portfolio/cash-balances";
import { normalizeStoredBaseCurrency } from "../../../utils/base-currency";
import { debugLog } from "../../../utils/debug-log";
import { DEFAULT_THEME, themes } from "../../../theme/themes";
import { storedInterfaceStyle } from "../../../theme/interface-style";
import { storedMarketDirectionColors } from "../../../theme/market-direction-colors";
import { sanitizeStarPrompt } from "../../../app/star-prompt/model";
import { sanitizeCommandBarOpens } from "../../../app/command-bar-intro";
import { sanitizeUpdatesConfig } from "../../../updater/channel";
import { sanitizeHeaderMarketChoice } from "../../../market-data/market/header-market";

const configLog = debugLog.createLogger("config");
const reportedUnknownThemes = new Set<string>();

/**
 * A theme id this build does not know is kept, not replaced: a newer build on another device may have
 * saved it, and writing the default back would undo that choice everywhere through sync.
 */
function sanitizeTheme(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  if (!themes[value] && !reportedUnknownThemes.has(value)) {
    reportedUnknownThemes.add(value);
    configLog.warn(`Unknown theme "${value}" in config; showing ${DEFAULT_THEME}. gloom config themes lists the ids.`);
  }
  return value;
}

/** Both looks or none: half a pair could not follow the system. */
function withSystemThemes(value: unknown): Pick<AppConfig, "systemThemes"> {
  if (!isRecord(value) || typeof value.dark !== "string" || typeof value.light !== "string") return {};
  return { systemThemes: { dark: sanitizeTheme(value.dark, DEFAULT_THEME), light: sanitizeTheme(value.light, DEFAULT_THEME) } };
}

/** Only a fresh profile starts Raised. Saved configs without a style, including a switch to Flat, stay Flat. */
export function createNewProfileConfig(dataDir: string): AppConfig {
  return { ...createDefaultConfig(dataDir), style: "raised" };
}

export function normalizeLoadedConfig(
  saved: Record<string, unknown>,
  dataDir: string,
  host?: ConfigMigrationHost,
): { config: AppConfig; needsSave: boolean } {
  const defaults = createDefaultConfig(dataDir);
  const migration = migrateSavedConfig(saved, dataDir, host);
  const candidate = migration.config;
  const directLayout = sanitizeLayout(candidate.layout, defaults.layout, {}, savedPaneIds(candidate.layouts));
  const layouts = sanitizeSavedLayouts(candidate.layouts, directLayout);
  const activeLayoutIndex = sanitizeActiveLayoutIndex(candidate.activeLayoutIndex, layouts.length);
  const layout = cloneLayout(layouts[activeLayoutIndex]?.layout ?? directLayout);
  const syncedLayouts = layouts.map((entry, index) => (
    index === activeLayoutIndex
      ? { ...entry, layout: cloneLayout(layout), paneState: sanitizeSavedPaneState(entry.paneState, layout) }
      : entry
  ));
  const cleanedLayouts = syncedLayouts.map((entry) => stripLegacyNewsSnapshots(entry, true));

  // After the migrations, which read retired group ids as they were saved.
  const disabledPlugins = expandBuiltinPluginGroups(
    sanitizeUniqueStringList(candidate.disabledPlugins ?? defaults.disabledPlugins),
  );
  const onboardingProgress = sanitizeOnboardingProgress(candidate.onboardingProgress);
  const onboardingComplete = onboardingProgress
    ? false
    : typeof candidate.onboardingComplete === "boolean"
      ? candidate.onboardingComplete
      : defaults.onboardingComplete;
  const marketDirectionColors = storedMarketDirectionColors(candidate.marketDirectionColors);
  const style = storedInterfaceStyle(candidate.style);

  // One entry per list: copies of a list (a team list synced back as personal, a name created twice) heal on load and are saved healed.
  const portfolioEntries = sanitizePortfolioEntries(candidate.portfolios, defaults.portfolios);
  const watchlistEntries = sanitizeWatchlistEntries(candidate.watchlists, defaults.watchlists);
  const portfolios = mergeDuplicateCollections(portfolioEntries);
  const watchlists = mergeDuplicateCollections(watchlistEntries);

  const config: AppConfig = {
    dataDir,
    configVersion: CURRENT_CONFIG_VERSION,
    // A name or sign an older version saved (Canadian dollar, CA$) reads as its code; nothing turns into USD unasked.
    baseCurrency: typeof candidate.baseCurrency === "string" && candidate.baseCurrency.trim()
      ? normalizeStoredBaseCurrency(candidate.baseCurrency) : defaults.baseCurrency,
    refreshIntervalMinutes: typeof candidate.refreshIntervalMinutes === "number" ? candidate.refreshIntervalMinutes : defaults.refreshIntervalMinutes,
    portfolios,
    watchlists,
    layout,
    layouts: cleanedLayouts,
    activeLayoutIndex,
    brokerInstances: sanitizeBrokerInstances(candidate.brokerInstances),
    disabledPlugins,
    seededPlugins: sanitizeUniqueStringList(candidate.seededPlugins),
    ...sanitizePluginSeedFailure(candidate.pluginSeedFailure),
    ...(candidate.portfolioCurrenciesAdopted === true ? { portfolioCurrenciesAdopted: true } : {}),
    ...(candidate.presentationMode === true ? { presentationMode: true } : {}),
    ...(candidate.sinceLastVisit === false ? { sinceLastVisit: false } : {}),
    ...withHeaderMarket(sanitizeHeaderMarketChoice(candidate.headerMarket)),
    ...(typeof candidate.timezone === "string" && candidate.timezone.trim() ? { timezone: candidate.timezone.trim() } : {}),
    ...(candidate.csvDecimal === "comma" ? { csvDecimal: "comma" as const } : {}),
    // Only the right is saved; the left is the default.
    ...(candidate.newestPeriod === "right" ? { newestPeriod: "right" as const } : {}),
    ...(candidate.rowHeight === "roomy" ? { rowHeight: "roomy" as const } : {}),
    disabledSources: sanitizeUniqueStringList(candidate.disabledSources ?? defaults.disabledSources),
    pluginConfig: sanitizePluginConfig(candidate.pluginConfig),
    theme: sanitizeTheme(candidate.theme, defaults.theme),
    ...(style ? { style } : {}),
    ...(marketDirectionColors ? { marketDirectionColors } : {}),
    ...withSystemThemes(candidate.systemThemes),
    chartPreferences: sanitizeChartPreferences(candidate.chartPreferences, defaults.chartPreferences),
    valueFlashingEnabled: typeof candidate.valueFlashingEnabled === "boolean" ? candidate.valueFlashingEnabled : defaults.valueFlashingEnabled,
    fontSize: sanitizeFontSize(candidate.fontSize, defaults.fontSize),
    recentTickers: sanitizeStringArray(candidate.recentTickers, defaults.recentTickers),
    recentCommands: sanitizeRecentCommands(candidate.recentCommands, defaults.recentCommands),
    commandBarOpens: sanitizeCommandBarOpens(candidate.commandBarOpens),
    language: isLanguagePreference(candidate.language) ? candidate.language : undefined,
    onboardingComplete,
    onboardingProgress,
    lastLaunchedVersion: typeof candidate.lastLaunchedVersion === "string" ? candidate.lastLaunchedVersion : undefined,
    ...withKeybindings(sanitizeKeybindings(candidate.keybindings)),
    ...withTelemetry(sanitizeTelemetry(candidate.telemetry)),
    ...withStarPrompt(sanitizeStarPrompt(candidate.starPrompt)),
    ...withUpdates(sanitizeUpdatesConfig(candidate.updates)),
  };

  const needsSave =
    migration.migrated
    || portfolios !== portfolioEntries
    || watchlists !== watchlistEntries
    || cleanedLayouts.some((entry, index) => entry !== syncedLayouts[index])
    || candidate.configVersion !== CURRENT_CONFIG_VERSION
    || !isLayoutConfig(candidate.layout)
    || !Array.isArray((candidate.layout as { instances?: unknown })?.instances)
    || !Array.isArray(candidate.layouts)
    || !Array.isArray(candidate.brokerInstances)
    || !Array.isArray(candidate.disabledSources)
    || !isPluginConfigMap(candidate.pluginConfig)
    || !isChartPreferences(candidate.chartPreferences)
    || (candidate.language !== undefined && !isLanguagePreference(candidate.language))
    || (candidate.onboardingProgress !== undefined && !sanitizeOnboardingProgress(candidate.onboardingProgress))
    || (isRecord(candidate.onboardingProgress) && candidate.onboardingProgress.stage === "open-security")
    || (!!onboardingProgress && candidate.onboardingComplete !== false)
    || typeof candidate.valueFlashingEnabled !== "boolean"
    || typeof candidate.activeLayoutIndex !== "number";

  return { config, needsSave };
}

export function normalizeConfigForSave(config: AppConfig): AppConfig {
  const defaults = createDefaultConfig(config.dataDir);
  const directLayout = sanitizeLayout(config.layout, defaults.layout, {}, savedPaneIds(config.layouts));
  const sanitizedLayouts = sanitizeSavedLayouts(config.layouts, directLayout);
  const activeLayoutIndex = sanitizeActiveLayoutIndex(config.activeLayoutIndex, sanitizedLayouts.length || 1);
  const layout = cloneLayout(sanitizedLayouts[activeLayoutIndex]?.layout ?? directLayout);
  const layouts = sanitizedLayouts.map((entry, index) => (
    index === activeLayoutIndex
      ? { ...entry, layout: cloneLayout(layout), paneState: sanitizeSavedPaneState(entry.paneState, layout) }
      : entry
  )).map((entry) => stripLegacyNewsSnapshots(entry));

  const onboardingProgress = sanitizeOnboardingProgress(config.onboardingProgress);
  const persisted: AppConfig = {
    ...config,
    configVersion: CURRENT_CONFIG_VERSION,
    portfolios: sanitizePortfolios(config.portfolios, []),
    watchlists: sanitizeWatchlists(config.watchlists, []),
    layout,
    layouts,
    activeLayoutIndex,
    brokerInstances: sanitizeBrokerInstances(config.brokerInstances),
    // Older apps read the retired group ids, so a group that is all off is saved as one.
    disabledPlugins: encodeBuiltinDisabledPluginIds(sanitizeUniqueStringList(config.disabledPlugins)),
    seededPlugins: sanitizeUniqueStringList(config.seededPlugins),
    ...sanitizePluginSeedFailure(config.pluginSeedFailure),
    disabledSources: sanitizeUniqueStringList(config.disabledSources),
    pluginConfig: sanitizePluginConfig(config.pluginConfig),
    chartPreferences: sanitizeChartPreferences(config.chartPreferences, defaults.chartPreferences),
    valueFlashingEnabled: config.valueFlashingEnabled !== false,
    fontSize: sanitizeFontSize(config.fontSize, defaults.fontSize),
    recentTickers: sanitizeStringArray(config.recentTickers, []),
    recentCommands: sanitizeRecentCommands(config.recentCommands, []),
    commandBarOpens: sanitizeCommandBarOpens(config.commandBarOpens),
    onboardingComplete: onboardingProgress ? false : config.onboardingComplete,
    onboardingProgress,
  };
  delete persisted.keybindings;
  Object.assign(persisted, withKeybindings(sanitizeKeybindings(config.keybindings)));
  delete persisted.telemetry;
  Object.assign(persisted, withTelemetry(sanitizeTelemetry(config.telemetry)));
  delete persisted.starPrompt;
  Object.assign(persisted, withStarPrompt(sanitizeStarPrompt(config.starPrompt)));
  delete persisted.updates;
  Object.assign(persisted, withUpdates(sanitizeUpdatesConfig(config.updates)));
  const marketDirectionColors = storedMarketDirectionColors(config.marketDirectionColors);
  delete persisted.marketDirectionColors;
  if (marketDirectionColors) persisted.marketDirectionColors = marketDirectionColors;
  const style = storedInterfaceStyle(config.style);
  delete persisted.style;
  if (style) persisted.style = style;
  // Only off is saved; on is the default.
  delete persisted.sinceLastVisit;
  if (config.sinceLastVisit === false) persisted.sinceLastVisit = false;
  // Only the right is saved; the left is the default.
  delete persisted.newestPeriod;
  if (config.newestPeriod === "right") persisted.newestPeriod = "right";
  if (config.rowHeight !== "roomy") delete persisted.rowHeight;
  delete persisted.systemThemes;
  Object.assign(persisted, withSystemThemes(config.systemThemes));

  return persisted;
}

function withHeaderMarket(headerMarket: AppConfig["headerMarket"]): Pick<AppConfig, "headerMarket"> {
  return headerMarket ? { headerMarket } : {};
}

function withKeybindings(keybindings: KeybindingsConfig | undefined): Pick<AppConfig, "keybindings"> {
  return keybindings ? { keybindings } : {};
}

function withTelemetry(telemetry: TelemetryConfig | undefined): Pick<AppConfig, "telemetry"> {
  return telemetry ? { telemetry } : {};
}

function withStarPrompt(starPrompt: AppConfig["starPrompt"]): Pick<AppConfig, "starPrompt"> {
  return starPrompt ? { starPrompt } : {};
}

function withUpdates(updates: AppConfig["updates"]): Pick<AppConfig, "updates"> {
  return updates ? { updates } : {};
}

/** Only the switches that are set survive; an empty object is the same as none. */
function sanitizeTelemetry(value: unknown): TelemetryConfig | undefined {
  if (!isRecord(value)) return undefined;
  const telemetry: TelemetryConfig = {
    ...(typeof value.crashReports === "boolean" ? { crashReports: value.crashReports } : {}),
    ...(typeof value.usage === "boolean" ? { usage: value.usage } : {}),
  };
  return Object.keys(telemetry).length > 0 ? telemetry : undefined;
}

/**
 * Keeps the shape honest without judging the contents: a chord that does not parse stays in the file
 * and is reported when the table resolves, so a typo is something the user can see and fix rather than something that vanishes.
 */
function sanitizeKeybindings(value: unknown): KeybindingsConfig | undefined {
  if (!isRecord(value)) return undefined;
  const actions: Record<string, string | string[] | null> = {};
  if (isRecord(value.actions)) {
    for (const [actionId, binding] of Object.entries(value.actions)) {
      if (!actionId.trim()) continue;
      if (binding === null || typeof binding === "string") {
        actions[actionId] = binding;
      } else if (Array.isArray(binding)) {
        actions[actionId] = binding.filter((entry): entry is string => typeof entry === "string");
      }
    }
  }
  const commands: Record<string, string> = {};
  if (isRecord(value.commands)) {
    for (const [chord, query] of Object.entries(value.commands)) {
      if (chord.trim() && typeof query === "string" && query.trim()) commands[chord] = query;
    }
  }
  const hasActions = Object.keys(actions).length > 0;
  const hasCommands = Object.keys(commands).length > 0;
  if (!hasActions && !hasCommands) return undefined;
  return {
    ...(hasActions ? { actions } : {}),
    ...(hasCommands ? { commands } : {}),
  };
}

function sanitizeFontSize(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return clampFontSize(value);
}

const ONBOARDING_STAGES = new Set<OnboardingProgress["stage"]>([
  "welcome",
  "portfolio",
  "add-ticker",
  "desks",
  "tickers",
  "plugins",
  "research",
  "verify",
  "account",
  "upgrade",
  "ready",
]);

function sanitizeOnboardingProgress(value: unknown): OnboardingProgress | undefined {
  if (!isRecord(value) || value.version !== 1) {
    return undefined;
  }
  const stage = value.stage === "open-security" ? "account" : value.stage;
  if (!ONBOARDING_STAGES.has(stage as OnboardingProgress["stage"])) return undefined;

  const path = value.path === "manual" || value.path === "broker" ? value.path : undefined;
  const accountStatus = value.accountStatus === "signed-in" || value.accountStatus === "skipped"
    ? value.accountStatus
    : undefined;
  return {
    version: 1,
    stage: stage as OnboardingProgress["stage"],
    path,
    portfolioId: typeof value.portfolioId === "string" ? value.portfolioId : undefined,
    tickerSymbol: typeof value.tickerSymbol === "string" ? value.tickerSymbol : undefined,
    brokerName: typeof value.brokerName === "string" ? value.brokerName : undefined,
    positionsImported: typeof value.positionsImported === "number" && Number.isFinite(value.positionsImported)
      ? Math.max(0, Math.floor(value.positionsImported))
      : undefined,
    accountStatus,
    checkoutOpenedAt: typeof value.checkoutOpenedAt === "string" ? value.checkoutOpenedAt : undefined,
    desks: Array.isArray(value.desks) ? sanitizeUniqueStringList(value.desks) : undefined,
    rerun: value.rerun === true ? true : undefined,
    atLaunch: value.atLaunch === true ? true : undefined,
  };
}

function sanitizeStringArray(value: unknown, fallback: string[]): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : fallback;
}

function sanitizeRecentCommands(value: unknown, fallback: RecentCommand[]): RecentCommand[] {
  if (!Array.isArray(value)) return fallback;
  return value
    .filter((entry): entry is RecentCommand => (
      !!entry
      && typeof entry === "object"
      && typeof (entry as RecentCommand).id === "string"
      && (entry as RecentCommand).id.length > 0
      && typeof (entry as RecentCommand).label === "string"
    ))
    .map((entry) => {
      const arg = typeof entry.arg === "string" && entry.arg.length > 0 ? entry.arg : undefined;
      return {
        id: entry.id,
        label: entry.label,
        ...(arg ? { arg } : {}),
      };
    });
}

function sanitizeUniqueStringList(value: unknown): string[] {
  return [...new Set(sanitizeStringArray(value, []))];
}

/** The last failed plugin seed as saved, or nothing when it is absent or unreadable. */
function sanitizePluginSeedFailure(value: unknown): Pick<AppConfig, "pluginSeedFailure"> {
  if (!isRecord(value)) return {};
  const plugins = sanitizeUniqueStringList(value.plugins).sort();
  return plugins.length > 0 ? { pluginSeedFailure: { plugins, gitMissing: value.gitMissing === true } } : {};
}

function isPluginConfigMap(value: unknown): value is Record<string, Record<string, unknown>> {
  if (!isRecord(value)) return false;
  return Object.values(value).every((entry) => isRecord(entry));
}

function sanitizePluginConfig(value: unknown): Record<string, Record<string, unknown>> {
  if (!isPluginConfigMap(value)) return {};
  return Object.fromEntries(
    Object.entries(value).map(([pluginId, state]) => [pluginId, { ...state }]),
  );
}

function isChartPreferences(value: unknown): value is ChartPreferences {
  if (!value || typeof value !== "object") return false;
  const renderer = (value as ChartPreferences).renderer;
  return renderer === "auto" || renderer === "kitty" || renderer === "braille";
}

function sanitizeChartPreferences(value: unknown, fallback: ChartPreferences): ChartPreferences {
  if (!value || typeof value !== "object") return { ...fallback };

  const candidate = value as Partial<ChartPreferences>;
  const renderer = candidate.renderer === "auto"
    || candidate.renderer === "kitty"
    || candidate.renderer === "braille"
    ? candidate.renderer
    : fallback.renderer;

  return {
    renderer,
  };
}

function sanitizePortfolios(value: unknown, fallback: Portfolio[]): Portfolio[] {
  return mergeDuplicateCollections(sanitizePortfolioEntries(value, fallback));
}

function sanitizePortfolioEntries(value: unknown, fallback: Portfolio[]): Portfolio[] {
  if (!Array.isArray(value)) return fallback.map((portfolio) => ({ ...portfolio }));
  return value
    .filter((entry): entry is Portfolio =>
      !!entry
      && typeof entry === "object"
      && typeof (entry as Portfolio).id === "string"
      && typeof (entry as Portfolio).name === "string"
      && typeof (entry as Portfolio).currency === "string",
    )
    .map(sanitizePortfolioAllocation);
}

/** Cash, target weights, the import source and a fixed currency the portfolio commands write; a malformed one is dropped. */
function sanitizePortfolioAllocation(entry: Portfolio): Portfolio {
  const { cash, otherCash, targetWeights, importedFrom, fixedCurrency, ...portfolio } = entry;
  // Each currency's balance once, the first in `cash` as an older build reads it.
  const next: Portfolio = withPortfolioCashBalances(portfolio, portfolioCashBalances({ cash, otherCash }));
  if (fixedCurrency === true) next.fixedCurrency = true;
  if (isRecord(importedFrom) && importedFrom.kind === "13f"
    && [importedFrom.cik, importedFrom.name, importedFrom.period, importedFrom.filed].every((value) => typeof value === "string" && value)) {
    next.importedFrom = { kind: "13f", cik: importedFrom.cik, name: importedFrom.name, period: importedFrom.period, filed: importedFrom.filed };
    // All of the 13F weights or none: a subset would renormalise into other weights than the filing's.
    const weights = isRecord(importedFrom.weights) ? Object.entries(importedFrom.weights) : [];
    if (weights.length > 0 && weights.every(([symbol, weight]) =>
      !!symbol.trim() && typeof weight === "number" && Number.isFinite(weight) && weight > 0 && weight <= 1)) {
      next.importedFrom.weights = Object.fromEntries(weights) as Record<string, number>;
    }
  }
  if (isRecord(targetWeights)) {
    const weights = Object.entries(targetWeights).filter((weight): weight is [string, number] =>
      !!weight[0].trim() && typeof weight[1] === "number" && Number.isFinite(weight[1]) && weight[1] >= 0 && weight[1] <= 100);
    if (weights.length > 0) next.targetWeights = Object.fromEntries(weights);
  }
  return next;
}

function sanitizeWatchlists(value: unknown, fallback: Watchlist[]): Watchlist[] {
  return mergeDuplicateCollections(sanitizeWatchlistEntries(value, fallback));
}

function sanitizeWatchlistEntries(value: unknown, fallback: Watchlist[]): Watchlist[] {
  if (!Array.isArray(value)) return fallback.map((watchlist) => ({ ...watchlist }));
  return value
    .filter((entry): entry is Watchlist =>
      !!entry
      && typeof entry === "object"
      && typeof (entry as Watchlist).id === "string"
      && typeof (entry as Watchlist).name === "string",
    )
    .map(({ groups, order, formulas, ...entry }) => {
      // Malformed groups, places and formula rows are dropped, and a list left with none has no such field at all.
      const keptGroups = normalizeWatchlistGroups(groups);
      const keptOrder = normalizeWatchlistOrder(order);
      const keptFormulas = normalizeWatchlistFormulas(formulas);
      return {
        ...entry,
        ...(keptGroups ? { groups: keptGroups } : {}),
        ...(keptOrder ? { order: keptOrder } : {}),
        ...(keptFormulas ? { formulas: keptFormulas } : {}),
      };
    });
}

function sanitizeBrokerInstances(value: unknown): BrokerInstanceConfig[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is BrokerInstanceConfig =>
      !!entry
      && typeof entry === "object"
      && typeof (entry as BrokerInstanceConfig).id === "string"
      && typeof (entry as BrokerInstanceConfig).brokerType === "string"
      && typeof (entry as BrokerInstanceConfig).label === "string"
      && typeof (entry as BrokerInstanceConfig).config === "object"
      && (entry as BrokerInstanceConfig).config !== null,
    )
    .map((entry) => {
      const { excludedAccounts: storedExcluded, ...rest } = entry;
      const excludedAccounts = readExcludedAccounts(storedExcluded);
      return {
        ...rest,
        enabled: entry.enabled ?? true,
        config: { ...entry.config },
        ...(excludedAccounts ? { excludedAccounts } : {}),
      };
    });
}

function sanitizeLayoutOrigin(value: unknown): LayoutOrigin | undefined {
  if (!value || typeof value !== "object") return undefined;
  const origin = value as Partial<LayoutOrigin>;
  if (
    origin.kind !== "team"
    || typeof origin.teamId !== "string" || !origin.teamId
    || typeof origin.layoutId !== "string" || !origin.layoutId
    || typeof origin.revision !== "number" || !Number.isInteger(origin.revision) || origin.revision < 1
    || typeof origin.contentHash !== "string"
    || typeof origin.syncedAt !== "string"
  ) return undefined;
  return {
    kind: "team",
    teamId: origin.teamId,
    layoutId: origin.layoutId,
    revision: origin.revision,
    contentHash: origin.contentHash,
    syncedAt: origin.syncedAt,
  };
}

// Saved layouts are sanitized on every config write. A layout object that
// has not been replaced since the last write sanitizes to the same result.
const sanitizedLayouts = new WeakMap<object, LayoutConfig>();
const sanitizedPaneStates = new WeakMap<object, { layout: LayoutConfig; result: ReturnType<typeof sanitizeSavedPaneState> }>();

/** Every pane id on a saved tab: the panes a link on another tab may follow. */
function savedPaneIds(value: unknown): ReadonlySet<string> {
  const ids = new Set<string>();
  if (!Array.isArray(value)) return ids;
  for (const entry of value) {
    const instances = isRecord(entry) && isRecord(entry.layout) ? entry.layout.instances : null;
    if (!Array.isArray(instances)) continue;
    for (const instance of instances) {
      if (isRecord(instance) && typeof instance.instanceId === "string") ids.add(instance.instanceId);
    }
  }
  return ids;
}

/** The panes a layout's links reach on other tabs. */
function crossTabSources(value: LayoutConfig, paneIds: ReadonlySet<string>): ReadonlySet<string> | undefined {
  if (!Array.isArray(value.instances)) return undefined;
  const own = new Set(value.instances.map((instance) => instance?.instanceId));
  const sources = new Set<string>();
  for (const instance of value.instances) {
    const binding = instance?.binding;
    if (binding?.kind !== "follow" || typeof binding.sourceInstanceId !== "string") continue;
    if (!own.has(binding.sourceInstanceId) && paneIds.has(binding.sourceInstanceId)) sources.add(binding.sourceInstanceId);
  }
  return sources.size > 0 ? sources : undefined;
}

function sanitizeSavedLayoutOnce(value: unknown, fallbackLayout: LayoutConfig, paneIds: ReadonlySet<string>): LayoutConfig {
  // An invalid value sanitizes to a copy of the fallback, which is not a
  // function of the value alone.
  if (!isLayoutConfig(value)) return sanitizeLayout(value, fallbackLayout);
  const external = crossTabSources(value, paneIds);
  // A link to another tab depends on the other tabs too: those are not cached.
  if (external) return sanitizeLayout(value, fallbackLayout, {}, external);
  const cached = sanitizedLayouts.get(value);
  if (cached) return cached;
  const layout = sanitizeLayout(value, fallbackLayout);
  sanitizedLayouts.set(value, layout);
  return layout;
}

function sanitizeSavedPaneStateOnce(value: unknown, layout: LayoutConfig): ReturnType<typeof sanitizeSavedPaneState> {
  if (!value || typeof value !== "object") return sanitizeSavedPaneState(value, layout);
  const cached = sanitizedPaneStates.get(value);
  if (cached && cached.layout === layout) return cached.result;
  const result = sanitizeSavedPaneState(value, layout);
  sanitizedPaneStates.set(value, { layout, result });
  return result;
}

function sanitizeSavedLayouts(
  value: unknown,
  fallbackLayout: LayoutConfig,
): SavedLayout[] {
  if (!Array.isArray(value) || value.length === 0) {
    return [{ name: "Default", layout: cloneLayout(fallbackLayout) }];
  }

  const paneIds = savedPaneIds(value);
  const layouts = value
    .filter((entry): entry is SavedLayout =>
      !!entry
      && typeof entry === "object"
      && typeof (entry as SavedLayout).name === "string",
    )
    .map((entry) => {
      const layout = sanitizeSavedLayoutOnce(entry.layout, fallbackLayout, paneIds);
      const placedPaneIds = new Set(getPlacedPaneInstanceIds(layout));
      const paneState = sanitizeSavedPaneStateOnce((entry as { paneState?: unknown }).paneState, layout);
      return {
        id: typeof entry.id === "string" ? entry.id : undefined,
        name: entry.name,
        ...(typeof entry.nameIsDefault === "boolean" ? { nameIsDefault: entry.nameIsDefault } : {}),
        layout,
        paneState,
        focusedPaneId: typeof entry.focusedPaneId === "string"
          ? placedPaneIds.has(entry.focusedPaneId) ? entry.focusedPaneId : null
          : entry.focusedPaneId === null ? null : undefined,
        ...(sanitizeLayoutOrigin(entry.origin) ? { origin: sanitizeLayoutOrigin(entry.origin) } : {}),
      };
    });

  return layouts.length > 0 ? layouts : [{ name: "Default", layout: cloneLayout(fallbackLayout) }];
}

function sanitizeActiveLayoutIndex(value: unknown, layoutCount: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value >= layoutCount) {
    return 0;
  }
  return value;
}
