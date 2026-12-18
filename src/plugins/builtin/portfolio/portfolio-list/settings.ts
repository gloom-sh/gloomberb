import { collectionDisplayName } from "../../../../i18n/workspace-names";
import type { PaneSettingOption, PaneSettingsDef, PaneTemplateContext } from "../../../../types/plugin";
import { DEFAULT_COLUMNS, DEFAULT_PORTFOLIO_COLUMN_IDS, type AppConfig, type ColumnConfig } from "../../../../types/config";
import { PRICE_SPARKLINE_COLUMN_ID, PRICE_SPARKLINE_PERIOD_LABEL } from "../../../../components/price-sparkline/view";
import { t, tc } from "../../../../i18n";
import {
  applyPortfolioPaneSetting,
  isPortfolioNameDisplay,
  portfolioNameColumn,
  resolvePortfolioNameDisplay,
  type PortfolioNameDisplay,
} from "./name-column";
import type { SinceLastSeenAfter } from "./since-last-seen";

type CollectionScope = "all" | "portfolios" | "watchlists" | "custom";
export type PortfolioViewMode = "table" | "grid";

export interface PortfolioPaneSettings {
  columnIds: string[];
  /** Whether the Name column is automatic, always shown, or hidden. */
  nameDisplay: PortfolioNameDisplay;
  collectionScope: CollectionScope;
  visibleCollectionIds: string[];
  viewMode: PortfolioViewMode;
  hideHeader: boolean;
  hideCash: boolean;
  /** Value a portfolio at the regular close rather than the latest print (`fn PF --close`). */
  valueAtClose: boolean;
  /** P&L over a period instead of since cost (`fn PF --from`, `portfolio show --from`): from the close before this date. */
  pnlFrom: string;
  /** The period's last day (`--to`); empty for the latest close. */
  pnlTo: string;
  /** How long the pane is out of sight before coming back tints LAST by each row's move since then. */
  sinceLastSeen: SinceLastSeenAfter;
}

export interface CollectionEntry {
  displayName: string;
  id: string;
  name: string;
  kind: "portfolio" | "watchlist";
}

const PORTFOLIO_COLUMN_DEFS: ColumnConfig[] = [
  ...DEFAULT_COLUMNS,
  { id: PRICE_SPARKLINE_COLUMN_ID, label: PRICE_SPARKLINE_PERIOD_LABEL, width: 6, align: "left" },
  portfolioNameColumn(),
  { id: "asset_type", label: "TYPE", width: 5, align: "left" },
  { id: "exchange", label: "EXCH", width: 8, align: "left" },
  { id: "currency", label: "CCY", width: 4, align: "left" },
  { id: "sector", label: "SECTOR", width: 14, align: "left" },
  { id: "industry", label: "INDUSTRY", width: 16, align: "left" },
  { id: "tags", label: "TAGS", width: 14, align: "left" },
  { id: "volume", label: "VOL", width: 8, align: "right", format: "compact" },
  { id: "dollar_volume", label: "$VOL", width: 9, align: "right", format: "compact" },
  { id: "range_52w", label: "52W%", width: 7, align: "right", format: "percent" },
  { id: "bid", label: "BID", width: 10, align: "right", format: "currency" },
  { id: "ask", label: "ASK", width: 10, align: "right", format: "currency" },
  { id: "spread", label: "SPREAD", width: 10, align: "right", format: "currency" },
  { id: "spread_pct", label: "SPR%", width: 7, align: "right", format: "percent" },
  { id: "bid_ask_size", label: "B/A SZ", width: 9, align: "right", format: "compact" },
  // When the bid and ask were quoted, which is not when the last trade was: its day and clock (24 Nov 23:40). The table
  // widens it for a row's session and feed marks (◷AH 24 Nov 23:40), up to QUOTE_BOOK_CELL_MAX_WIDTH.
  { id: "book_time", label: "BOOK UTC", clockLabel: "BOOK", width: 12, align: "right" },
  { id: "change", label: "CHG", width: 9, align: "right", format: "currency" },
  { id: "ext_hours", label: "EXT%", width: 8, align: "right", format: "percent" },
  { id: "dividend_yield", label: "DIV%", width: 7, align: "right", format: "percent" },
  { id: "target", label: "TARGET", width: 10, align: "right", format: "currency" },
  { id: "target_pct", label: "TARGET%", width: 8, align: "right", format: "percent" },
  { id: "rating", label: "RATING", width: 7, align: "right", format: "number" },
  { id: "ex_div", label: "EX-DIV", width: 7, align: "right" },
  { id: "next_earn", label: "ERN", width: 7, align: "right" },
  // The stock's perpetual: its premium to the stock's last price and its funding per eight hours.
  { id: "perp_premium", label: "PERP%", width: 7, align: "right", format: "percent" },
  { id: "perp_funding", label: "FUND 8H", width: 8, align: "right", format: "percent" },
  { id: "side", label: "SIDE", width: 5, align: "left" },
  { id: "shares", label: "SHARES", width: 9, align: "right", format: "number" },
  { id: "avg_cost", label: "AVG COST", width: 10, align: "right", format: "currency" },
  { id: "cost_basis", label: "COST", width: 10, align: "right", format: "compact" },
  { id: "mkt_value", label: "MKT VAL", width: 10, align: "right", format: "compact" },
  { id: "weight", label: "WEIGHT", width: 8, align: "right", format: "percent" },
  // TARGET is the analyst price target; these are the portfolio's own target weights.
  { id: "target_weight", label: "TGT WT", width: 7, align: "right", format: "percent" },
  { id: "drift", label: "DRIFT", width: 8, align: "right", format: "percent" },
  { id: "trade", label: "TRADE", width: 9, align: "right", format: "number" },
  { id: "trade_value", label: "TRADE VAL", width: 10, align: "right", format: "compact" },
  { id: "day_pnl", label: "DAY", width: 10, align: "right", format: "compact" },
  { id: "pnl", label: "P&L", width: 10, align: "right", format: "compact" },
  { id: "pnl_pct", label: "P&L%", width: 8, align: "right", format: "percent" },
  { id: "mark_delta", label: "MARK%", width: 8, align: "right", format: "percent" },
  { id: "acq_date", label: "ACQ", width: 7, align: "right" },
  { id: "held", label: "HELD", width: 6, align: "right" },
  // When the price a row is valued at is from: its print, or the regular close.
  { id: "as_of", label: "AS OF UTC", clockLabel: "AS OF", width: 10, align: "right" },
];

const PORTFOLIO_COLUMNS_BY_ID = new Map(PORTFOLIO_COLUMN_DEFS.map((column) => [column.id, column]));
const PORTFOLIO_ONLY_COLUMN_IDS = new Set([
  "side",
  "shares",
  "avg_cost",
  "cost_basis",
  "mkt_value",
  "weight",
  "target_weight",
  "drift",
  "trade",
  "trade_value",
  "day_pnl",
  "pnl",
  "pnl_pct",
  "mark_delta",
  "acq_date",
  "held",
]);
const COLLECTION_SCOPE_OPTIONS: PaneSettingOption[] = [
  {
    value: "all",
    label: "All Collections",
    description: "Show portfolios and watchlists in this pane.",
  },
  {
    value: "portfolios",
    label: "Portfolios Only",
    description: "Limit the pane to portfolios.",
  },
  {
    value: "watchlists",
    label: "Watchlists Only",
    description: "Limit the pane to watchlists.",
  },
  {
    value: "custom",
    label: "Custom Selection",
    description: "Choose exactly which collections this pane should show.",
  },
];
const VIEW_MODE_OPTIONS: PaneSettingOption[] = [
  {
    value: "table",
    label: "Table",
    description: "Show positions in the portfolio table.",
  },
  {
    value: "grid",
    label: "Grid",
    description: "Show positions in the portfolio grid.",
  },
];

const SINCE_LAST_SEEN_OPTIONS: PaneSettingOption[] = [
  { value: "off", label: "Off" },
  { value: "30s", label: "After 30 Seconds" },
  { value: "2m", label: "After 2 Minutes" },
  { value: "10m", label: "After 10 Minutes" },
];

const NAME_DISPLAY_OPTIONS: PaneSettingOption[] = [
  {
    value: "auto",
    label: "Automatic",
    description: "Show a verified Chinese name in its own column when this pane holds a watchlist or manual portfolio in Chinese.",
  },
  {
    value: "always",
    label: "Always Show",
    description: "Keep a separate Name column in this pane’s table.",
  },
  {
    value: "hidden",
    label: "Hidden",
    description: "Hide the Name column and show only the listing code.",
  },
];

function isSinceLastSeenAfter(value: unknown): value is SinceLastSeenAfter {
  return SINCE_LAST_SEEN_OPTIONS.some((option) => option.value === value);
}

function isCollectionScope(value: unknown): value is CollectionScope {
  return value === "all" || value === "portfolios" || value === "watchlists" || value === "custom";
}

function isPortfolioViewMode(value: unknown): value is PortfolioViewMode {
  return value === "table" || value === "grid";
}

function filterCollectionEntries(entries: CollectionEntry[], settings: PortfolioPaneSettings): CollectionEntry[] {
  switch (settings.collectionScope) {
    case "portfolios":
      return entries.filter((entry) => entry.kind === "portfolio");
    case "watchlists":
      return entries.filter((entry) => entry.kind === "watchlist");
    case "custom": {
      const selectedIds = new Set(settings.visibleCollectionIds);
      return entries.filter((entry) => selectedIds.has(entry.id));
    }
    default:
      return entries;
  }
}

function resolveCollectionOptions(entries: CollectionEntry[]): PaneSettingOption[] {
  return entries.map((entry) => ({
    value: entry.id,
    label: entry.displayName,
    description: t(entry.kind === "portfolio" ? "Portfolio" : "Watchlist"),
  }));
}

/** Columns that read a portfolio's target weights. */
const TARGET_COLUMN_IDS = new Set(["target_weight", "drift", "trade", "trade_value"]);
/**
 * What a portfolio with targets shows when the pane's columns name none of them: TRADE in units and
 * TRADE VAL in money, where the cash line's trade shows and the trades add up to nothing.
 */
const REBALANCE_COLUMN_IDS = ["weight", "target_weight", "drift", "trade", "trade_value"];

/**
 * A portfolio with target weights shows WEIGHT, TGT WT, DRIFT, TRADE and TRADE VAL right after TICKER,
 * where a rebalance reads them first, unless the pane's columns already pick target columns.
 */
function withTargetColumns(columnIds: string[]): string[] {
  if (columnIds.some((id) => TARGET_COLUMN_IDS.has(id))) return columnIds;
  const missing = REBALANCE_COLUMN_IDS.filter((id) => !columnIds.includes(id));
  const anchor = columnIds.includes("weight") ? columnIds.indexOf("weight") : columnIds.indexOf("ticker");
  const at = anchor + 1;
  return [...columnIds.slice(0, at), ...missing, ...columnIds.slice(at)];
}

function describeColumnOption(column: ColumnConfig): string {
  if (column.id === PRICE_SPARKLINE_COLUMN_ID) return "One-month price sparkline.";
  if (TARGET_COLUMN_IDS.has(column.id)) return "Shown by default once the portfolio has target weights.";
  if (column.id === "perp_premium") return "Premium of the stock's perpetual to its last price.";
  if (column.id === "perp_funding") return "Funding of the stock's perpetual, per 8 hours.";
  if (column.id === "as_of") return "When each row's price is from: its last print, or the regular close.";
  if (column.id === "book_time") return "When each row's bid and ask were quoted, as day and clock, marked by session (PM, AH, lunch, closed) and feed (◷ delayed, snap), or not dated when the source gives no time.";
  if (column.id === "currency") return "The currency each row is priced in; shown by default once a row is in another currency than the totals.";
  return PORTFOLIO_ONLY_COLUMN_IDS.has(column.id)
    ? "Visible only when this pane is showing a portfolio."
    : "Visible for watchlists and portfolios.";
}

export function getPortfolioPaneSettings(settings: Record<string, unknown> | undefined): PortfolioPaneSettings {
  const columnIds = Array.isArray(settings?.columnIds)
    ? settings.columnIds.filter((value): value is string => typeof value === "string")
    : DEFAULT_PORTFOLIO_COLUMN_IDS;
  const visibleCollectionIds = Array.isArray(settings?.visibleCollectionIds)
    ? settings.visibleCollectionIds.filter((value): value is string => typeof value === "string")
    : [];

  return {
    columnIds: columnIds.length > 0 ? columnIds : DEFAULT_PORTFOLIO_COLUMN_IDS,
    nameDisplay: resolvePortfolioNameDisplay(settings, columnIds.length > 0 ? columnIds : DEFAULT_PORTFOLIO_COLUMN_IDS),
    collectionScope: isCollectionScope(settings?.collectionScope) ? settings.collectionScope : "all",
    visibleCollectionIds,
    viewMode: isPortfolioViewMode(settings?.viewMode) ? settings.viewMode : "table",
    hideHeader: settings?.hideHeader === true,
    hideCash: settings?.hideCash === true,
    valueAtClose: settings?.valueAtClose === true,
    pnlFrom: typeof settings?.pnlFrom === "string" ? settings.pnlFrom.trim() : "",
    pnlTo: typeof settings?.pnlTo === "string" ? settings.pnlTo.trim() : "",
    sinceLastSeen: isSinceLastSeenAfter(settings?.sinceLastSeen) ? settings.sinceLastSeen : "2m",
  };
}

export function cleanPortfolioPaneSettings(settings: Record<string, unknown>): Record<string, unknown> {
  const nextSettings = { ...settings };
  delete nextSettings.hideTabs;
  delete nextSettings.lockedCollectionId;
  delete nextSettings.showSparklines;
  if (nextSettings.nameDisplay !== undefined && !isPortfolioNameDisplay(nextSettings.nameDisplay)) {
    delete nextSettings.nameDisplay;
  }
  if (nextSettings.collectionScope !== "custom") {
    delete nextSettings.visibleCollectionIds;
  }
  return nextSettings;
}

export function getCollectionEntries(config: AppConfig): CollectionEntry[] {
  return [
    ...config.portfolios.map((portfolio) => ({
      id: portfolio.id,
      name: portfolio.name,
      displayName: collectionDisplayName(portfolio, config),
      kind: "portfolio" as const,
    })),
    ...config.watchlists.map((watchlist) => ({
      id: watchlist.id,
      name: watchlist.name,
      displayName: collectionDisplayName(watchlist, config),
      kind: "watchlist" as const,
    })),
  ];
}

export function resolveScopedCollectionEntries(entries: CollectionEntry[], settings: PortfolioPaneSettings): CollectionEntry[] {
  const filtered = filterCollectionEntries(entries, settings);
  if (settings.collectionScope === "custom" && filtered.length === 0 && entries[0]) {
    return [entries[0]];
  }
  return filtered;
}

export function resolveActiveCollectionId(
  currentCollectionId: string,
  visibleCollections: CollectionEntry[],
): string {
  if (visibleCollections.length === 0) return "";
  if (visibleCollections.some((entry) => entry.id === currentCollectionId)) {
    return currentCollectionId;
  }
  return visibleCollections[0]?.id ?? "";
}

export function resolvePortfolioPaneCollectionId(
  config: AppConfig,
  rawSettings: Record<string, unknown> | undefined,
  currentCollectionId: string,
): string {
  const settings = getPortfolioPaneSettings(rawSettings);
  const visibleCollections = resolveScopedCollectionEntries(getCollectionEntries(config), settings);
  return resolveActiveCollectionId(currentCollectionId, visibleCollections);
}

/**
 * A collection holding listings in another currency than its totals shows CCY after LAST, so RY's
 * 278.08 reads as Canadian dollars beside JNJ's US ones, unless the pane's columns already place CCY.
 */
function withCurrencyColumn(columnIds: string[]): string[] {
  if (columnIds.includes("currency")) return columnIds;
  const price = columnIds.indexOf("price");
  const at = price >= 0 ? price + 1 : Math.min(1, columnIds.length);
  return [...columnIds.slice(0, at), "currency", ...columnIds.slice(at)];
}

export function resolveVisibleColumns(
  columnIds: string[],
  isPortfolioTab: boolean,
  { targetWeights = false, otherCurrencies = false }: {
    targetWeights?: boolean;
    /** A row is in another currency than the totals (`holdsOtherCurrencies`): CCY shows. */
    otherCurrencies?: boolean;
  } = {},
): ColumnConfig[] {
  const withTargets = isPortfolioTab && targetWeights ? withTargetColumns(columnIds) : columnIds;
  const resolved = (otherCurrencies ? withCurrencyColumn(withTargets) : withTargets)
    .map((columnId) => PORTFOLIO_COLUMNS_BY_ID.get(columnId))
    .filter((column): column is ColumnConfig => column != null)
    .filter((column) => isPortfolioTab || !PORTFOLIO_ONLY_COLUMN_IDS.has(column.id));

  if (resolved.length > 0) {
    return resolved.map((column) => ({ ...column, label: t(column.label), ...!isPortfolioTab && column.id === "as_of" ? { width: 16 } : {} }));
  }

  return DEFAULT_PORTFOLIO_COLUMN_IDS
    .map((columnId) => PORTFOLIO_COLUMNS_BY_ID.get(columnId))
    .filter((column): column is ColumnConfig => column != null)
    .filter((column) => isPortfolioTab || !PORTFOLIO_ONLY_COLUMN_IDS.has(column.id))
    .map((column) => ({ ...column, label: t(column.label) }));
}

export function buildPortfolioPaneSettingsDef(
  config: AppConfig,
  settings: PortfolioPaneSettings,
  activeCollectionId?: string | null,
): PaneSettingsDef {
  const collectionEntries = getCollectionEntries(config);
  const allCollectionOptions = resolveCollectionOptions(collectionEntries);
  const activeCollectionIsPortfolio = !!activeCollectionId
    && config.portfolios.some((portfolio) => portfolio.id === activeCollectionId);

  const fields: PaneSettingsDef["fields"] = [
    {
      key: "columnIds",
      label: "Columns",
      type: "ordered-multi-select",
      options: PORTFOLIO_COLUMN_DEFS.map((column) => ({
        value: column.id,
        label: tc("table-header", column.label),
        description: describeColumnOption(column),
      })),
    },
    {
      key: "nameDisplay",
      label: "Name Column",
      description: "Keep codes visible while showing a verified Chinese short name beside them. The automatic column is added to the table only and is never saved into the column order.",
      type: "select",
      defaultValue: settings.nameDisplay,
      options: NAME_DISPLAY_OPTIONS,
    },
    {
      key: "collectionScope",
      label: "Collections",
      type: "select",
      options: COLLECTION_SCOPE_OPTIONS,
    },
  ];

  if (activeCollectionIsPortfolio) {
    fields.push({
      key: "viewMode",
      label: "View",
      type: "select",
      options: VIEW_MODE_OPTIONS,
    });
    fields.push({
      key: "valueAtClose",
      label: "Value at Regular Close",
      description: "Price holdings at the regular close instead of the latest print, which includes extended hours.",
      type: "toggle",
    });
    fields.push({
      key: "pnlFrom",
      label: "P&L From",
      description: "A date, such as 2026-10-26: P&L and each position's contribution then run from the close before it, as portfolio show --from reads them. Leave blank for P&L since cost.",
      type: "text",
      placeholder: "since cost",
    });
    if (settings.pnlFrom) {
      fields.push({
        key: "pnlTo",
        label: "P&L To",
        description: "The period's last day. Leave blank for the latest close.",
        type: "text",
        placeholder: "latest close",
      });
    }
  }

  if (settings.collectionScope === "custom") {
    fields.push({
      key: "visibleCollectionIds",
      label: "Visible Collections",
      type: "multi-select",
      options: allCollectionOptions,
    });
  }

  fields.push({
    key: "sinceLastSeen",
    label: "Moves Since Last Seen",
    description: "Back after this long out of sight, LAST is tinted green or red for a few seconds on rows that moved since you left.",
    type: "select",
    options: SINCE_LAST_SEEN_OPTIONS,
  });
  fields.push({
    key: "hideHeader",
    label: "Hide Header Bar",
    type: "toggle",
  });
  fields.push({
    key: "hideCash",
    label: "Hide Cash Positions",
    type: "toggle",
  });
  return {
    // Named for what the pane shows: a watchlist's settings are not a portfolio's.
    title: activeCollectionId && !activeCollectionIsPortfolio && config.watchlists.some((watchlist) => watchlist.id === activeCollectionId)
      ? "Watchlist Settings"
      : "Portfolio Settings",
    values: {
      ...settings,
      columnIds: [...settings.columnIds],
      visibleCollectionIds: [...settings.visibleCollectionIds],
      viewMode: settings.viewMode,
    },
    fields,
    applyValue: (rawSettings, field, value) => applyPortfolioPaneSetting(rawSettings, field.key, value),
  };
}

export function resolveCollectionPaneId(context: PaneTemplateContext): string | null {
  if (context.activeCollectionId) {
    const isPortfolio = context.config.portfolios.some((portfolio) => portfolio.id === context.activeCollectionId);
    const isWatchlist = context.config.watchlists.some((watchlist) => watchlist.id === context.activeCollectionId);
    if (isPortfolio || isWatchlist) {
      return context.activeCollectionId;
    }
  }

  return context.config.portfolios[0]?.id ?? context.config.watchlists[0]?.id ?? null;
}
