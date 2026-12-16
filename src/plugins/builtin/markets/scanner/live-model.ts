import { formatTemplate, tc, tf } from "../../../../i18n";
import { MISSING_VALUE } from "../../../../utils/format";
import {
  LIVE_SCAN_INDEXES,
  LIVE_SCAN_WINDOWS,
  type LiveScanCondition,
  type LiveScanDirection,
  type LiveScanIndex,
  type LiveScanMatch,
  type LiveScanPayload,
  type LiveScanWindow,
  type LiveScanWireDefinition,
} from "../../../../api-client/live-scan";
import type { TickerRecord } from "../../../../types/ticker";
import { canonicalExchange, isUsListingExchange } from "../../../../utils/exchanges";

/** SCAN's own model: the scan a pane runs, as it keeps it in pane state, and the definition Gloom Cloud evaluates. */
export type LiveScanUniverse =
  | { kind: "all" }
  | { kind: "index"; index: LiveScanIndex }
  | { kind: "sector"; sector: string }
  | { kind: "watchlist"; id: string };

export interface LiveScan {
  universe: LiveScanUniverse;
  /** Every condition must hold. */
  conditions: LiveScanCondition[];
  minPrice: number | null;
  minMarketCap: number | null;
  /** The session's volume so far. */
  minVolume: number | null;
}

export interface SavedLiveScan {
  id: string;
  name: string;
  scan: LiveScan;
}

export const LIVE_SCAN_MAX_CONDITIONS = 8;
/** The most symbols a watchlist universe sends; the server refuses more. */
const LIVE_SCAN_MAX_SYMBOLS = 1_000;
export const LIVE_SCAN_MAX_SAVED = 50;

const INDEX_LABELS: Record<LiveScanIndex, string> = {
  sp500: "S&P 500",
  sp400: "S&P MidCap 400",
  sp600: "S&P SmallCap 600",
  russell1000: "Russell 1000",
  russell2000: "Russell 2000",
};

/** The sectors the stored screener files US stocks under. */
export const LIVE_SCAN_SECTORS = [
  "Basic Materials",
  "Communication Services",
  "Consumer Cyclical",
  "Consumer Defensive",
  "Energy",
  "Financial Services",
  "Healthcare",
  "Industrials",
  "Real Estate",
  "Technology",
  "Utilities",
] as const;

/** Moving on volume: what most intraday scans start from. */
export const DEFAULT_LIVE_SCAN: LiveScan = {
  universe: { kind: "all" },
  conditions: [
    { kind: "move", window: 5, direction: "either", percent: 1 },
    { kind: "volume_spike", window: 5, ratio: 2 },
  ],
  minPrice: 5,
  minMarketCap: 300e6,
  minVolume: null,
};

export const MIN_PRICE_OPTIONS = [
  { value: "off", label: "Any" },
  { value: "1", label: "$1" },
  { value: "5", label: "$5" },
  { value: "10", label: "$10" },
  { value: "20", label: "$20" },
] as const;
export const MIN_CAP_OPTIONS = [
  { value: "off", label: "Any" },
  { value: "300000000", label: "$300M" },
  { value: "2000000000", label: "$2B" },
  { value: "10000000000", label: "$10B" },
  { value: "200000000000", label: "$200B" },
] as const;
export const MIN_VOLUME_OPTIONS = [
  { value: "off", label: "Any" },
  { value: "100000", label: "100K" },
  { value: "500000", label: "500K" },
  { value: "1000000", label: "1M" },
  { value: "5000000", label: "5M" },
] as const;

export const floorValue = (value: number | null) => (value == null ? "off" : String(value));
export const parseFloorValue = (value: string) => (value === "off" ? null : Number(value));

/** A universe as one select value: `all`, `index:sp500`, `sector:Energy`, `watch:<id>`. */
export function universeValue(universe: LiveScanUniverse): string {
  switch (universe.kind) {
    case "all":
      return "all";
    case "index":
      return `index:${universe.index}`;
    case "sector":
      return `sector:${universe.sector}`;
    case "watchlist":
      return `watch:${universe.id}`;
  }
}

export function parseUniverseValue(value: string): LiveScanUniverse {
  const [kind, ...rest] = value.split(":");
  const arg = rest.join(":");
  if (kind === "index" && (LIVE_SCAN_INDEXES as readonly string[]).includes(arg)) return { kind: "index", index: arg as LiveScanIndex };
  if (kind === "sector" && arg) return { kind: "sector", sector: arg };
  if (kind === "watch" && arg) return { kind: "watchlist", id: arg };
  return { kind: "all" };
}

export function scanText(text: string): string {
  return tc("scan:", text);
}

export function scanOption<T extends { label: string }>(option: T): T {
  return { ...option, label: scanText(option.label) };
}

export function universeOptions(watchlists: ReadonlyArray<{ id: string; name: string }>): Array<{ value: string; label: string }> {
  return [
    { value: "all", label: scanText("All US stocks") },
    ...LIVE_SCAN_INDEXES.map((index) => ({ value: `index:${index}`, label: scanText(INDEX_LABELS[index]) })),
    ...LIVE_SCAN_SECTORS.map((sector) => ({ value: `sector:${sector}`, label: scanText(sector) })),
    ...watchlists.map((list) => ({ value: `watch:${list.id}`, label: `${scanText("Watchlist")} · ${list.name}` })),
  ];
}

export function universeLabel(
  universe: LiveScanUniverse,
  watchlists: ReadonlyArray<{ id: string; name: string }>,
  label = scanText,
): string {
  switch (universe.kind) {
    case "all":
      return label("All US stocks");
    case "index":
      return label(INDEX_LABELS[universe.index]);
    case "sector":
      return label(universe.sector);
    case "watchlist":
      return `${label("Watchlist")} · ${watchlists.find((list) => list.id === universe.id)?.name ?? label("removed")}`;
  }
}

/** Reports and CSV use the original wording regardless of the current UI language. */
export function conditionText(condition: LiveScanCondition): string {
  return formatCondition(condition, formatTemplate);
}

export function conditionLabel(condition: LiveScanCondition): string {
  return formatCondition(condition, tf);
}

export function conditionList(conditions: readonly LiveScanCondition[]): string {
  return conditions.map(conditionLabel).join(scanText("; "));
}

function formatCondition(condition: LiveScanCondition, format: typeof tf): string {
  switch (condition.kind) {
    case "move": {
      const template = condition.direction === "up" ? "Up {percent}% or more in {minutes} min"
        : condition.direction === "down" ? "Down {percent}% or more in {minutes} min" : "Moved {percent}% or more in {minutes} min";
      return format(template, { percent: condition.percent, minutes: condition.window });
    }
    case "volume_spike":
      return condition.window === "day"
        ? format("Volume {ratio}x the average pace today", { ratio: condition.ratio })
        : format("Volume {ratio}x average in {minutes} min", { ratio: condition.ratio, minutes: condition.window });
    case "new_high":
      return format("New session high in the last {minutes} min", { minutes: condition.within });
    case "new_low":
      return format("New session low in the last {minutes} min", { minutes: condition.within });
    case "vwap_cross": {
      const template = condition.direction === "above" ? "Crossed above VWAP in the last {minutes} min"
        : condition.direction === "below" ? "Crossed below VWAP in the last {minutes} min" : "Crossed VWAP in the last {minutes} min";
      return format(template, { minutes: condition.within });
    }
    case "gap": {
      const template = condition.direction === "up" ? "Gapped up {percent}% or more"
        : condition.direction === "down" ? "Gapped down {percent}% or more" : "Gapped {percent}% or more";
      return format(template, { percent: condition.percent });
    }
  }
}

/** The column a condition's figure reads in, named short enough for the header. */
export function conditionColumnLabel(condition: LiveScanCondition, format = formatTemplate): string {
  switch (condition.kind) {
    case "move":
      return format("{minutes}M CHG", { minutes: condition.window });
    case "volume_spike":
      return condition.window === "day" ? "RVOL" : format("VOL {minutes}M", { minutes: condition.window });
    case "new_high":
      return "NEW HIGH";
    case "new_low":
      return "NEW LOW";
    case "vwap_cross":
      return "VWAP CROSS";
    case "gap":
      return "GAP";
  }
}

/** What a condition's figure means: a percent, a multiple of average volume, or the time of an event. */
export function conditionUnit(condition: LiveScanCondition): "percent" | "multiple" | "time" {
  return condition.kind === "move" || condition.kind === "gap"
    ? "percent"
    : condition.kind === "volume_spike"
      ? "multiple"
      : "time";
}

export function formatMultiple(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return MISSING_VALUE;
  return value >= 10 ? `${Math.round(value)}x` : `${value.toFixed(1)}x`;
}

/**
 * The windows a running scan's conditions cannot measure yet (the scanner
 * started recently), as a list to read: `5 min, 15 min`. Empty when there are
 * none, or when the scanner is not running a session.
 */
export function warmingWindowsText(payload: LiveScanPayload | null, format = formatTemplate): string {
  const windows = payload?.status === "live" || payload?.status === "degraded" ? payload.warmingWindows : [];
  return (windows ?? []).map((minutes) => format("{minutes} min", { minutes })).join(", ");
}

/** A time of day the scanner saw something, to the second. */
export function formatScanTime(at: number | null | undefined): string {
  if (at == null || !Number.isFinite(at)) return MISSING_VALUE;
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** The plain symbol a watchlist row stands for as a US stock, or null when it is not one. */
function usStockSymbol(record: Pick<TickerRecord, "metadata">): string | null {
  const { ticker, exchange, assetCategory } = record.metadata;
  const category = assetCategory?.toUpperCase();
  if (category && !["STK", "STOCK", "EQUITY", "ETF", "FUND", "COMMON"].includes(category)) return null;
  const venue = canonicalExchange(exchange);
  if (venue && !isUsListingExchange(venue)) return null;
  const symbol = ticker.trim().toUpperCase();
  // A suffixed, quoted or index symbol (RIO.L, ^GSPC, BTC-USD, ES=F) is not a US stock.
  if (!/^[A-Z][A-Z0-9]{0,5}(?:[.-][A-Z])?$/.test(symbol)) return null;
  return symbol.replace(/-([A-Z])$/, ".$1");
}

export interface WireScan {
  definition: LiveScanWireDefinition;
  /** Watchlist rows that are not US stocks, left out of the scan. */
  skipped: string[];
  /** Set when the scan cannot run as it is, such as an empty or deleted watchlist. */
  problem: string | null;
}

/** The definition Gloom Cloud evaluates, with a watchlist read into its US symbols. */
export function toWireScan(scan: LiveScan, tickers: Iterable<TickerRecord>): WireScan {
  const floors = {
    ...(scan.minPrice != null ? { minPrice: scan.minPrice } : {}),
    ...(scan.minMarketCap != null ? { minMarketCap: scan.minMarketCap } : {}),
    ...(scan.minVolume != null ? { minVolume: scan.minVolume } : {}),
  };
  const base = { version: 1 as const, conditions: scan.conditions, ...floors };
  if (scan.universe.kind !== "watchlist") {
    return { definition: { ...base, universe: scan.universe }, skipped: [], problem: null };
  }
  const listId = scan.universe.id;
  const symbols: string[] = [];
  const skipped: string[] = [];
  for (const record of tickers) {
    if (!record.metadata.watchlists.includes(listId)) continue;
    const symbol = usStockSymbol(record);
    if (symbol) symbols.push(symbol);
    else skipped.push(record.metadata.ticker);
  }
  const unique = [...new Set(symbols)].sort();
  const problem = unique.length === 0
    ? skipped.length
      ? scanText("This watchlist has no US stocks to scan.")
      : scanText("This watchlist is empty.")
    : unique.length > LIVE_SCAN_MAX_SYMBOLS
      ? tf("Only the first {count} symbols of this watchlist are scanned.", { count: LIVE_SCAN_MAX_SYMBOLS.toLocaleString("en-US") })
      : null;
  return {
    definition: { ...base, universe: { kind: "symbols", symbols: unique.slice(0, LIVE_SCAN_MAX_SYMBOLS) } },
    skipped,
    problem,
  };
}

/** Same scan, same key: what the tracking of matches and alerts is kept against. */
export function liveScanKey(definition: LiveScanWireDefinition): string {
  return JSON.stringify(definition);
}

// Pane state is read back from disk and from other devices' layouts, so every
// field is checked; anything that does not read falls back rather than throws.

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const isWindow = (value: unknown): value is LiveScanWindow => (LIVE_SCAN_WINDOWS as readonly unknown[]).includes(value);
const isDirection = (value: unknown): value is LiveScanDirection => value === "up" || value === "down" || value === "either";
const isAmount = (value: unknown, max: number): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max;

function readUniverse(value: unknown): LiveScanUniverse {
  if (!isObject(value)) return { kind: "all" };
  if (value.kind === "index" && (LIVE_SCAN_INDEXES as readonly unknown[]).includes(value.index)) return { kind: "index", index: value.index as LiveScanIndex };
  if (value.kind === "sector" && typeof value.sector === "string" && value.sector.trim()) return { kind: "sector", sector: value.sector.trim() };
  if (value.kind === "watchlist" && typeof value.id === "string" && value.id) return { kind: "watchlist", id: value.id };
  return { kind: "all" };
}

export function readCondition(value: unknown): LiveScanCondition | null {
  if (!isObject(value)) return null;
  switch (value.kind) {
    case "move":
      return isWindow(value.window) && isDirection(value.direction) && isAmount(value.percent, 1_000)
        ? { kind: "move", window: value.window, direction: value.direction, percent: value.percent }
        : null;
    case "volume_spike":
      return (value.window === "day" || isWindow(value.window)) && isAmount(value.ratio, 1_000) && value.ratio >= 0.1
        ? { kind: "volume_spike", window: value.window, ratio: value.ratio }
        : null;
    case "new_high":
    case "new_low":
      return isWindow(value.within) ? { kind: value.kind, within: value.within } : null;
    case "vwap_cross":
      return isWindow(value.within) && (value.direction === "above" || value.direction === "below" || value.direction === "either")
        ? { kind: "vwap_cross", direction: value.direction, within: value.within }
        : null;
    case "gap":
      return isDirection(value.direction) && isAmount(value.percent, 1_000)
        ? { kind: "gap", direction: value.direction, percent: value.percent }
        : null;
    default:
      return null;
  }
}

const readFloor = (value: unknown, max: number) => (isAmount(value, max) && value > 0 ? value : null);

export function readLiveScan(value: unknown): LiveScan {
  if (!isObject(value)) return DEFAULT_LIVE_SCAN;
  return {
    universe: readUniverse(value.universe),
    conditions: Array.isArray(value.conditions)
      ? value.conditions.map(readCondition).filter((condition): condition is LiveScanCondition => !!condition).slice(0, LIVE_SCAN_MAX_CONDITIONS)
      : [],
    minPrice: readFloor(value.minPrice, 100_000),
    minMarketCap: readFloor(value.minMarketCap, 1e13),
    minVolume: readFloor(value.minVolume, 1e11),
  };
}

export function readSavedLiveScans(value: unknown): SavedLiveScan[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => (
    isObject(entry) && typeof entry.id === "string" && entry.id && typeof entry.name === "string" && entry.name.trim()
      ? [{ id: entry.id, name: entry.name.trim(), scan: readLiveScan(entry.scan) }]
      : []
  )).slice(0, LIVE_SCAN_MAX_SAVED);
}

/** A match's figure for one condition, as its column shows it. */
export function matchValue(match: LiveScanMatch, index: number): number | null {
  const value = match.values[index];
  return value == null || !Number.isFinite(value) ? null : value;
}
