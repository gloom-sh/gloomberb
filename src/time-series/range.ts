export type TimeRange = "1D" | "1W" | "1M" | "3M" | "6M" | "1Y" | "5Y" | "ALL";
/** A bar size's unit: minutes, hours, days, weeks and months. */
export type ChartBarSizeUnit = "m" | "h" | "d" | "wk" | "mo";
/**
 * A bar size a chart builds from the bars a source serves: `10m` from 5-minute
 * bars, `4h` from hourly ones, `2d` from daily ones. Always in the form
 * `parseChartBarSize` returns; sources and brokers never see one.
 */
export type CustomChartResolution = `${number}${ChartBarSizeUnit}`;
export type ChartResolution = "auto" | "1m" | "5m" | "15m" | "30m" | "45m" | "1h" | "1d" | "1wk" | "1mo" | CustomChartResolution;

export interface ChartDateWindow {
  start: Date | null;
  end: Date | null;
}

export const TIME_RANGES: TimeRange[] = ["1D", "1W", "1M", "3M", "6M", "1Y", "5Y", "ALL"];

/**
 * A chart range shorter than a day: the newest hour (1H) or four hours (4H) of
 * the session 1D shows. Sources are never asked for one; the chart loads 1D's
 * bars and opens on the newest of them.
 */
export type ShortTimeRange = "1H" | "4H";
export const SHORT_TIME_RANGES: readonly ShortTimeRange[] = ["1H", "4H"];
export const SHORT_TIME_RANGE_MS: Readonly<Record<ShortTimeRange, number>> = { "1H": 3_600_000, "4H": 4 * 3_600_000 };

export function isShortTimeRange(value: unknown): value is ShortTimeRange {
  return value === "1H" || value === "4H";
}

/**
 * Throws for a range that is none of TIME_RANGES: a plugin asking for "20Y"
 * hears which ranges there are rather than getting another range's bars.
 */
export function assertTimeRange(range: unknown): asserts range is TimeRange {
  if (typeof range === "string" && (TIME_RANGES as string[]).includes(range)) return;
  const shown = typeof range === "string" ? `"${range}"` : String(range);
  throw new Error(`Unknown range ${shown}: use one of ${TIME_RANGES.join(", ")}, or a dated request (getDetailedPriceHistoryWithMetadata) for any other window.`);
}
export const CHART_RESOLUTIONS: ChartResolution[] = [
  "auto",
  "1m",
  "5m",
  "15m",
  "30m",
  "45m",
  "1h",
  "1d",
  "1wk",
  "1mo",
];
