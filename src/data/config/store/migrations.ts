import {
  cloneLayout,
  createDefaultConfig,
  CURRENT_CONFIG_VERSION,
  getPlacedPaneInstanceIds,
  type LayoutConfig,
} from "../../../types/config";
import {
  normalizeBuiltinDisabledPluginIds,
  normalizeBuiltinPaneStatePluginOwners,
  normalizeBuiltinPluginStateMap,
} from "../../../plugins/ownership";
import {
  extractLegacyChartIndicatorSelection,
  migrateLegacyChartSavedPaneState,
  stripLegacyChartPluginConfig,
  type LegacyChartMigrationContext,
} from "../chart-settings";
import { sanitizeLayout } from "../layout";
import { foldFixedIncomeSavedPanes, foldSavedCommoditiesPanes, foldSavedPanes } from "./fold-panes";
import { migratePortfolioAsOfColumn } from "./portfolio-as-of-column";
import { sanitizeSavedPaneState } from "./pane-state";
import { repairStarterMacro } from "./starter-macro";
import { isRecord } from "../../../utils/guards";

const CLOUD_DEFAULT_CONFIG_VERSION = 13;
const BUILTIN_OWNERSHIP_AND_CHART_CONFIG_VERSION = 20;
const ONBOARDING_BACKFILL_CONFIG_VERSION = 21;
const UNREACHABLE_PANE_CLEANUP_CONFIG_VERSION = 22;
const MARKET_OVERVIEW_ABSORBED_CONFIG_VERSION = 23;
const IPO_CALENDAR_ABSORBED_CONFIG_VERSION = 24;
const FOLDED_PANES_CONFIG_VERSION = 25;
const PORTFOLIO_AS_OF_COLUMN_CONFIG_VERSION = 26;
const FIXED_INCOME_WORKSPACE_CONFIG_VERSION = 27;
const COMMODITIES_ENERGY_WORKSPACE_CONFIG_VERSION = 28;
const STARTER_MACRO_CONFIG_VERSION = 29;

/** What a migration may ask of the machine the config is loaded on. */
export interface ConfigMigrationHost {
  /** Whether the plugins folder holds a separately installed copy of this plugin. */
  hasPluginCheckout?(pluginId: string): boolean;
}

interface ConfigMigration {
  name: string;
  toVersion: number;
  migrate(saved: Record<string, unknown>, dataDir: string, host: ConfigMigrationHost): Record<string, unknown>;
}

export interface ConfigMigrationResult {
  config: Record<string, unknown>;
  migrated: boolean;
  applied: string[];
}

const CONFIG_MIGRATIONS: readonly ConfigMigration[] = [
  {
    name: "enable-cloud-by-default",
    toVersion: CLOUD_DEFAULT_CONFIG_VERSION,
    migrate: migrateCloudDefault,
  },
  {
    name: "consolidate-builtins-and-chart-state",
    toVersion: BUILTIN_OWNERSHIP_AND_CHART_CONFIG_VERSION,
    migrate: migrateBuiltinOwnershipAndChartState,
  },
  {
    name: "backfill-onboarding-complete",
    toVersion: ONBOARDING_BACKFILL_CONFIG_VERSION,
    migrate: migrateOnboardingComplete,
  },
  {
    name: "prune-unreachable-pane-instances",
    toVersion: UNREACHABLE_PANE_CLEANUP_CONFIG_VERSION,
    migrate: migrateUnreachablePaneInstances,
  },
  {
    name: "keep-market-overview-modules-off",
    toVersion: MARKET_OVERVIEW_ABSORBED_CONFIG_VERSION,
    migrate: keepAbsorbedPluginsOff("market-overview", ["market-heatmap", "market-halts", "fear-greed"]),
  },
  {
    // Main builds already wrote version 23, so the IPO Calendar needs its own.
    name: "keep-ipo-calendar-off",
    toVersion: IPO_CALENDAR_ABSORBED_CONFIG_VERSION,
    migrate: keepAbsorbedPluginsOff("macro", ["ipo-calendar"]),
  },
  {
    name: "fold-short-volume-and-sovereign-cds",
    toVersion: FOLDED_PANES_CONFIG_VERSION,
    migrate: foldSavedPanes,
  },
  {
    name: "portfolio-as-of-column",
    toVersion: PORTFOLIO_AS_OF_COLUMN_CONFIG_VERSION,
    migrate: migratePortfolioAsOfColumn,
  },
  {
    name: "fold-fixed-income-panes",
    toVersion: FIXED_INCOME_WORKSPACE_CONFIG_VERSION,
    migrate: foldFixedIncomeSavedPanes,
  },
  {
    name: "fold-commodities-and-energy-panes",
    toVersion: COMMODITIES_ENERGY_WORKSPACE_CONFIG_VERSION,
    migrate: foldSavedCommoditiesPanes,
  },
  {
    name: "repair-starter-macro",
    toVersion: STARTER_MACRO_CONFIG_VERSION,
    migrate: repairStarterMacro,
  },
];

export function migrateSavedConfig(
  saved: Record<string, unknown>,
  dataDir: string,
  host: ConfigMigrationHost = {},
): ConfigMigrationResult {
  let version = savedConfigVersion(saved.configVersion);
  let config = { ...saved };
  const applied: string[] = [];

  for (const migration of CONFIG_MIGRATIONS) {
    if (migration.toVersion > CURRENT_CONFIG_VERSION || version >= migration.toVersion) continue;
    config = {
      ...migration.migrate(config, dataDir, host),
      configVersion: migration.toVersion,
    };
    version = migration.toVersion;
    applied.push(migration.name);
  }

  return { config, migrated: applied.length > 0, applied };
}

function savedConfigVersion(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((entry): entry is string => typeof entry === "string"))]
    : [];
}

function pluginConfigMap(value: unknown): Record<string, Record<string, unknown>> {
  if (!isRecord(value) || !Object.values(value).every(isRecord)) return {};
  return Object.fromEntries(
    Object.entries(value).map(([pluginId, state]) => [
      pluginId,
      { ...(state as Record<string, unknown>) },
    ]),
  );
}

// Any config on disk predates this version, so the user already had a workspace and
// should never be sent back through the wizard, whatever half-finished state it holds.
function migrateOnboardingComplete(saved: Record<string, unknown>): Record<string, unknown> {
  return {
    ...saved,
    onboardingComplete: true,
    onboardingProgress: undefined,
  };
}

function migrateUnreachablePaneInstances(
  saved: Record<string, unknown>,
  dataDir: string,
): Record<string, unknown> {
  const defaults = createDefaultConfig(dataDir);
  const layout = sanitizeLayout(saved.layout, defaults.layout);
  const layouts = Array.isArray(saved.layouts)
    ? saved.layouts.map((entry) => {
      if (!isRecord(entry) || typeof entry.name !== "string") return entry;
      const entryLayout = sanitizeLayout(entry.layout, layout);
      const instanceIds = new Set(entryLayout.instances.map((instance) => instance.instanceId));
      const placedIds = new Set(getPlacedPaneInstanceIds(entryLayout));
      const paneState = isRecord(entry.paneState)
        ? Object.fromEntries(Object.entries(entry.paneState).filter(([instanceId]) => instanceIds.has(instanceId)))
        : entry.paneState;
      const focusedPaneId = typeof entry.focusedPaneId === "string" && !placedIds.has(entry.focusedPaneId)
        ? null
        : entry.focusedPaneId;
      return {
        ...entry,
        layout: entryLayout,
        paneState,
        focusedPaneId,
      };
    })
    : saved.layouts;

  return {
    ...saved,
    layout,
    layouts,
  };
}

// Market Heatmap, Market Halts and Fear & Greed were Market Overview modules,
// and the IPO Calendar a Macro one, so switching the owner off switched them
// off, and the seeder kept them off when they moved out by not installing
// them. Built in again under their own ids, they would come back on. A copy
// installed since means the user wants it. Removing a restored copy is not
// taken as switching it off: that config looks the same as a fresh install
// that never had one, which should get the built-in. The web bundled them
// whatever their owner said and has no plugins folder, so it decides nothing
// itself, but disabledPlugins syncs, so a signed-in web session follows what
// was kept off here.
//
// An older build saving this config writes its own configVersion back, which
// would run this again after the user switched one on. So each plugin is
// decided once, recorded as `absorbed:<id>` in seededPlugins: older builds
// keep that list as they found it, and it stays on this machine. A plugin
// absorbed later needs a migration of its own, since a config already past
// this one's version never runs it again.
function keepAbsorbedPluginsOff(ownerId: string, pluginIds: readonly string[]): ConfigMigration["migrate"] {
  return (saved, _dataDir, host) => {
    const hasCheckout = host.hasPluginCheckout;
    if (!hasCheckout) return saved;
    const seededPlugins = stringList(saved.seededPlugins);
    const undecided = pluginIds.filter((pluginId) => !seededPlugins.includes(`absorbed:${pluginId}`));
    if (undecided.length === 0) return saved;
    const disabledPlugins = stringList(saved.disabledPlugins);
    const keptOff = disabledPlugins.includes(ownerId)
      ? undecided.filter((pluginId) => !hasCheckout(pluginId))
      : [];
    return {
      ...saved,
      ...(keptOff.length > 0 ? { disabledPlugins: [...new Set([...disabledPlugins, ...keptOff])] } : {}),
      seededPlugins: [...seededPlugins, ...undecided.map((pluginId) => `absorbed:${pluginId}`)],
    };
  };
}

// v0.5 shipped with Gloom Cloud in disabledPlugins by default, so without this
// those installs would upgrade onto the delayed fallback with Cloud switched off.
function migrateCloudDefault(saved: Record<string, unknown>): Record<string, unknown> {
  return {
    ...saved,
    disabledPlugins: stringList(saved.disabledPlugins)
      .filter((pluginId) => pluginId !== "gloomberb-cloud"),
  };
}

function legacyRenderMode(value: unknown): LegacyChartMigrationContext["defaultRenderMode"] {
  return value === "area"
    || value === "line"
    || value === "candles"
    || value === "ohlc"
    || value === "hlc"
    ? value
    : "area";
}

function migrateSavedLayouts(
  value: unknown,
  fallbackLayout: LayoutConfig,
  chartMigration: LegacyChartMigrationContext,
): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((entry) => {
    if (!isRecord(entry) || typeof entry.name !== "string") return entry;
    const layout = sanitizeLayout(entry.layout, fallbackLayout, chartMigration);
    const sanitized = sanitizeSavedPaneState(entry.paneState, layout);
    const paneState = sanitized && normalizeBuiltinPaneStatePluginOwners(sanitized);
    const migrated = migrateLegacyChartSavedPaneState(layout, paneState, entry.layout);
    return {
      ...entry,
      layout: migrated.layout,
      paneState: migrated.paneState,
    };
  });
}

function migrateBuiltinOwnershipAndChartState(
  saved: Record<string, unknown>,
  dataDir: string,
): Record<string, unknown> {
  const defaults = createDefaultConfig(dataDir);
  const normalizedPluginConfig = normalizeBuiltinPluginStateMap(pluginConfigMap(saved.pluginConfig));
  const chartPreferences = isRecord(saved.chartPreferences) ? saved.chartPreferences : {};
  const chartMigration: LegacyChartMigrationContext = {
    migrateLegacy: true,
    defaultRenderMode: legacyRenderMode(chartPreferences.defaultRenderMode),
    indicatorSelection: extractLegacyChartIndicatorSelection(normalizedPluginConfig, true),
  };
  const layout = sanitizeLayout(saved.layout, defaults.layout, chartMigration);

  return {
    ...saved,
    layout: cloneLayout(layout),
    layouts: migrateSavedLayouts(saved.layouts, layout, chartMigration),
    disabledPlugins: normalizeBuiltinDisabledPluginIds(stringList(saved.disabledPlugins)),
    pluginConfig: stripLegacyChartPluginConfig(normalizedPluginConfig),
  };
}
