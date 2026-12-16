import { INDEX_POINTS_EXPORT_UNIT, INDEX_POINTS_LABEL, isIndexLevel, YIELD_INDEX_EXPORT_UNIT } from "../market-data/market/index-level";
import { isYieldIndexSymbol } from "../tickers/index-roots";
import type { PricePoint } from "../types/financials";
import { formatPriceObservation, listingTickDigits, marketPriceFractionDigitCeiling, resolveAssetDisplayKind, type AssetDisplayContext } from "../market-data/market/format";
import { TIME_RANGES, type TimeRange } from "../time-series/range";
import { subtractTimeRange } from "../time-series/date-window";
import {
  CHART_RESOLUTION_STEP_MS,
  isIntradayResolution,
  RANGE_HISTORY_RESOLUTION,
  type ManualChartResolution,
} from "../time-series/resolution";
import { classifyInstrumentType, kindFromListingSyntax } from "../tickers/instrument-kind";
import { isRoundTheClockCoin } from "../utils/crypto-pair";
import { currencyPairCode } from "../utils/currency-pair";
import { canonicalExchange, parsePublicTickerKey } from "../utils/exchanges";
import { currencyUnitLabel, resolveCurrencyUnit } from "../utils/currency-units";
import { dailyBarDate, getPricePointTimestamp } from "../utils/price-history";
import {
  CLOSE_COPIED_FLAG, CLOSE_REBUILT_FLAG, closeOnlyCount, isWickFlag, missingVolumeNotice, OPEN_WITHHELD_FLAG, priceOnlyPoint,
  pricePointIntegrityFlags, pricePointOpenWithheld, pricePointValues, pricePointWickFlags,
} from "../utils/price-history-integrity";
import { formatReaderTime } from "../utils/utc-time";
import { maxDrawdown, type DrawdownScale, type MaxDrawdown } from "../utils/max-drawdown";
import { historyCoverageNotice } from "../sources/history-coverage";
import { barLastSession, barPeriodToDate, type BarPeriodToDate } from "../market-data/market/bar-period";
import { barSizeFromGap, medianBarGap } from "../time-series/bar-spacing";
import { hasPublishedSessionCalendar, isAlwaysOpenExchange, isRegularSessionTime, isTradingWeekday, isVenueTradingDay, sessionCalendarTimeZone } from "../market-data/market/freshness";
import { zonedDateKey } from "../utils/zoned-date-time";
import { cleanFloat32Price, decimalPlaces } from "../utils/float32-price";
import { futuresBoardContract } from "../market-data/futures-board";
import { futuresPriceUnit, isFuturesInstrument } from "../market-data/futures-contract";
import { ADJUSTMENT_FLAG, DEMERGER_FLAG, SPIN_OFF_FLAG, SPLIT_FLAG } from "./history-demergers";

export { cleanFloat32Price };

const PRICE_KEYS = ["open", "high", "low", "close"] as const;
const DAY_MS = 24 * 60 * 60 * 1000;
const INTRADAY_MAX_GAP_MS = 20 * 60 * 60 * 1000;
const INTRADAY_RESOLUTIONS = ["1m", "5m", "15m", "30m", "45m", "1h"] as const;
const LATE_START_MIN_MS = 10 * DAY_MS;
const LATE_START_MIN_BARS = 3;
const BREAK_JUMP_RATIO = 100;
/** Series-break flags whose bar prices are preserved (contradiction flags blank them). */
const BREAK_FLAGS: ReadonlySet<string> = new Set(["gap", "jump", DEMERGER_FLAG]);
const FIRST_MONDAY_MS = Date.UTC(1970, 0, 5);

export const BAR_INTERVAL_LABELS: Record<ManualChartResolution, string> = {
  "1m": "1-minute",
  "5m": "5-minute",
  "15m": "15-minute",
  "30m": "30-minute",
  "45m": "45-minute",
  "1h": "hourly",
  "1d": "daily",
  "1wk": "weekly",
  "1mo": "monthly",
};

export interface HistoryRow {
  date: string;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  volume: number | null;
  currency: string | null;
  /** Price unit (`USD`, `index points`, `ZAR per USD`), or null if unknown. */
  unit: string | null;
  interval: ManualChartResolution | null;
  /** Comma-joined integrity/break flags (e.g. `high<open`, `gap`, `jump`), or null. */
  flag: string | null;
  partial?: true;
  /** Rebuilt from hourly bars where the source left a daily bar empty. */
  filled?: true;
  /** Closed futures session whose close is last trade pending settlement confirmation. */
  unsettled?: true;
  /** Index closing print appended as the final intraday bar. */
  sessionClose?: true;
  /** Final intraday bar ended before the closing print. */
  beforeClose?: true;
  volumeUnit?: string;
  volumeNote?: string;
  /** Single-venue volume (e.g. IEX) when total market volume is unavailable. */
  venueVolume?: number;
  /** `--currency` conversion FX close rate as of `fxDate`. */
  fxRate?: number | null;
  fxDate?: string | null;
  localClose?: number | null;
  volumeVenue?: string;
  volumeBasis?: string;
  /** Underlying contract code on a continuous future bar (e.g. `NGZ26`). */
  contract?: string;
  roll?: true;
  /** Volume below `THIN_VOLUME_SHARE` of neighboring bars' median. */
  thin?: true;
  /** Settlement-only continuous futures bar (close without OHL). */
  settleOnly?: true;
  /** Monthly bar whose OHL was rebuilt from daily bars after a source contradiction. */
  rebuilt?: "daily bars";
}

export interface HistoryVolume {
  unit: string;
}

const SUB_UNIT_TICK_DECIMALS = 4;
const SUB_UNIT_SHOWN_DECIMALS = 1;

/** Cleans float32 noise in the original sub-unit (e.g. GBX pence) before dividing into major units. */
export function cleanBarPrice(value: number, divisor = 1): number {
  if (!(divisor > 1) || !Number.isFinite(divisor) || !Number.isFinite(value) || value === 0) return cleanFloat32Price(value);
  const subUnit = cleanFloat32Price(value * divisor);
  const places = Math.min(SUB_UNIT_TICK_DECIMALS, decimalPlaces(subUnit));
  const unitPlaces = Math.round(Math.log10(divisor));
  return Number((Number(subUnit.toFixed(places)) / divisor).toFixed(places + unitPlaces));
}

/** Returns `providerPriceDivisor` when converted from a sub-unit to major currency, else 1. */
export function quotedPriceDivisor(quote: { currency?: string; providerPriceDivisor?: number } | null | undefined): number {
  const divisor = quote?.providerPriceDivisor;
  if (resolveCurrencyUnit(quote?.currency).divisor > 1) return 1;
  return divisor != null && Number.isFinite(divisor) && divisor > 1 ? divisor : 1;
}

function isUtcMidnight(time: number): boolean {
  return new Date(time).toISOString().endsWith("T00:00:00.000Z");
}

/** Without a declared cadence, bar spacing decides: daily bars may be stamped at the session open. */
function looksIntraday(times: readonly number[]): boolean {
  const finite = times.filter(Number.isFinite);
  if (finite.length < 2) return finite.some((time) => !isUtcMidnight(time));
  const gap = medianBarGap(finite);
  return gap != null && gap < INTRADAY_MAX_GAP_MS;
}

/** The bar size served: as the source declared it, otherwise read from the typical spacing of the bars. */
function historyInterval(times: readonly number[], resolution: ManualChartResolution | null): ManualChartResolution | null {
  if (resolution) return resolution;
  const gap = medianBarGap(times);
  if (gap == null) return null;
  if (gap < INTRADAY_MAX_GAP_MS) {
    return INTRADAY_RESOLUTIONS.reduce((best, candidate) => (
      Math.abs(CHART_RESOLUTION_STEP_MS[candidate] - gap) < Math.abs(CHART_RESOLUTION_STEP_MS[best] - gap) ? candidate : best
    ));
  }
  return barSizeFromGap(gap);
}

/** Monotonic period index: UTC month for `1mo`, UTC Mon-Sun week for weekly and finer (avoids holiday false breaks). */
function barPeriod(time: number, interval: ManualChartResolution): number {
  if (interval !== "1mo") return Math.floor((time - FIRST_MONDAY_MS) / (7 * DAY_MS));
  const date = new Date(time);
  return date.getUTCFullYear() * 12 + date.getUTCMonth();
}

/** Missing periods required to flag a series break: 1 month for `1mo`, 3 weeks for finer intervals. */
function breakGapPeriods(interval: ManualChartResolution): number {
  return interval === "1mo" ? 1 : 3;
}

interface HistoryHole {
  before: number;
  after: number;
  periods: number;
}

/** Finds missing period runs between consecutive bars (`times` oldest first). */
function historyHoles(times: readonly number[], interval: ManualChartResolution): HistoryHole[] {
  const least = interval === "1mo" || interval === "1wk" ? 1 : breakGapPeriods(interval);
  const finite = times.filter(Number.isFinite);
  return finite.slice(1).flatMap((after, index) => {
    const before = finite[index]!;
    const periods = barPeriod(after, interval) - barPeriod(before, interval) - 1;
    return periods >= least ? [{ before, after, periods }] : [];
  });
}

/** Flags per-bar `gap` (exceeding `breakGapPeriods`) and `jump` (>100x close ratio). */
function historyBreakFlags(
  times: readonly number[],
  closes: readonly (number | null)[],
  interval: ManualChartResolution | null,
): string[][] {
  let previousTime: number | null = null;
  let previousClose: number | null = null;
  return times.map((time, index) => {
    const flags: string[] = [];
    if (interval && Number.isFinite(time)) {
      if (previousTime != null && barPeriod(time, interval) - barPeriod(previousTime, interval) > breakGapPeriods(interval)) flags.push("gap");
      previousTime = time;
    }
    const close = closes[index];
    if (close != null && close > 0) {
      if (previousClose != null && Math.max(close / previousClose, previousClose / close) > BREAK_JUMP_RATIO) flags.push("jump");
      previousClose = close;
    }
    return flags;
  });
}

function flagCodes(row: Pick<HistoryRow, "flag">): string[] {
  return row.flag ? row.flag.split(",") : [];
}

/**
 * What a bar is flagged with, as `history` and HP flag it: each way its prices contradict each other, an open withheld
 * as outside the range the rest of the bar agrees on (`open withheld`), and a withheld wick.
 */
export function historyBarFlags(point: PricePoint): string[] {
  return [
    ...pricePointIntegrityFlags(point), ...pricePointOpenWithheld(point) ? [OPEN_WITHHELD_FLAG] : [],
    ...pricePointWickFlags(point), ...rescaleFlags(point),
    // A pair's close its source repeated from the open: rebuilt from the next session's open, or a copy nothing rebuilt.
    ...point.closeRebuilt ? [CLOSE_REBUILT_FLAG] : [], ...point.closeCopied ? [CLOSE_COPIED_FLAG] : [],
  ];
}

/** Whether a flag code marks a close its source repeated from the open (CLOSE_REBUILT_FLAG, CLOSE_COPIED_FLAG), whose prices stay. */
const isCopiedCloseFlag = (code: string) => code === CLOSE_REBUILT_FLAG || code === CLOSE_COPIED_FLAG;

const REBUILD_MAX_HOLE_DAYS = 7;
const REBUILD_SPAN_GAP_MONTHS = 3;
const REBUILD_SPAN_MONTHS = 12;

const monthIndex = (month: string) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;

/** Merges flagged `YYYY-MM` months within `REBUILD_SPAN_GAP_MONTHS` into <=12-month daily-bar fetch spans. */
export function dailyRebuildSpans(months: readonly string[]): Array<{ from: string; to: string }> {
  const spans: Array<{ from: string; to: string }> = [];
  for (const month of [...new Set(months)].filter((value) => /^\d{4}-\d{2}$/.test(value)).sort()) {
    const span = spans.at(-1);
    if (span && monthIndex(month) - monthIndex(span.to) <= REBUILD_SPAN_GAP_MONTHS
      && monthIndex(month) - monthIndex(span.from) < REBUILD_SPAN_MONTHS) span.to = month;
    else spans.push({ from: month, to: month });
  }
  return spans;
}

/**
 * Rebuilds OHL for contradictory monthly bars (whose close was kept) from clean daily bars
 * when daily coverage has no gap > `REBUILD_MAX_HOLE_DAYS` and its range contains `row.close`.
 */
export function withDailyRebuiltBars(rows: readonly HistoryRow[], daily: readonly PricePoint[], priceDivisor = 1, exchange = ""): HistoryRow[] {
  const byMonth = new Map<string, Array<{ day: number; open: number | null; high: number; low: number }>>();
  for (const point of daily) {
    const time = getPricePointTimestamp(point);
    const values = pricePointValues(point);
    if (!Number.isFinite(time) || values.high == null || values.low == null) continue;
    const date = dailyBarDate(time, exchange);
    const days = byMonth.get(date.slice(0, 7)) ?? [];
    days.push({ day: Date.parse(`${date}T00:00:00Z`) / DAY_MS, open: values.open, high: values.high, low: values.low });
    byMonth.set(date.slice(0, 7), days);
  }
  return rows.map((row) => {
    if (row.interval !== "1mo" || row.close == null || row.open != null || blankingCodes(row).length === 0) return row;
    const days = [...(byMonth.get(row.date.slice(0, 7)) ?? [])].sort((left, right) => left.day - right.day);
    const first = Date.parse(`${row.date.slice(0, 7)}-01T00:00:00Z`) / DAY_MS;
    const start = new Date(first * DAY_MS);
    const last = Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0) / DAY_MS;
    const stops = [first - 1, ...days.map((entry) => entry.day), last + 1];
    if (days.length === 0 || stops.slice(1).some((day, index) => day - stops[index]! > REBUILD_MAX_HOLE_DAYS)) return row;
    const open = days[0]!.open;
    const high = cleanBarPrice(Math.max(...days.map((entry) => entry.high)), priceDivisor);
    const low = cleanBarPrice(Math.min(...days.map((entry) => entry.low)), priceDivisor);
    if (open == null || row.close > high || row.close < low) return row;
    return { ...row, open: cleanBarPrice(open, priceDivisor), high, low, rebuilt: "daily bars" as const };
  });
}

/** The codes of a bar left blank for prices that contradict each other: not a break before it, nor a withheld wick or open. */
function blankingCodes(row: Pick<HistoryRow, "flag">): string[] {
  // A split or price adjustment day keeps its prices: it is the first bar the adjustment no longer touches, not a contradiction.
  return flagCodes(row).filter((code) => !BREAK_FLAGS.has(code) && !isWickFlag(code) && !isRescaleFlag(code) && code !== OPEN_WITHHELD_FLAG
    && code !== SPLIT_FLAG && code !== SPIN_OFF_FLAG && code !== ADJUSTMENT_FLAG
    && !isCopiedCloseFlag(code));
}

/**
 * A bar the source served in the wrong unit, scaled back to the bars around it: `rescaled*10` when its prices were a
 * tenth of themselves (and its volume ten times), `rescaled/10` when ten times. It keeps the prices as scaled.
 */
function rescaleFlags(point: Pick<PricePoint, "rescaled">): string[] {
  const factor = point.rescaled;
  if (factor == null || !Number.isFinite(factor) || factor <= 0 || factor === 1) return [];
  return [factor > 1 ? `rescaled*${Math.round(factor)}` : `rescaled/${Math.round(1 / factor)}`];
}

/** Whether a flag code marks a bar scaled back from the wrong unit (rescaleFlags), whose prices stay. */
export function isRescaleFlag(code: string): boolean {
  return code.startsWith("rescaled");
}

/** Builds normalized history rows with integrity/wick/break flags, contract rolls, and thin-bar markers. */
export function historyRows(
  points: readonly PricePoint[],
  resolution: ManualChartResolution | null,
  currency: string | null = null,
  unit: string | null = null,
  volume: HistoryVolume | null = null,
  priceDivisor = 1,
): HistoryRow[] {
  const times = points.map(getPricePointTimestamp);
  const intraday = resolution ? isIntradayResolution(resolution) : looksIntraday(times);
  const interval = historyInterval(times, resolution);
  // The latest trade some sources end intraday bars with, inside the bar before it or after the last one, has no
  // volume of its own: its 0 reads as none (priceOnlyPoint).
  const latestTrade = intraday ? priceOnlyPoint(points)?.index ?? -1 : -1;
  const rows = points.map((point, index) => {
    const time = times[index]!;
    const iso = Number.isFinite(time) ? new Date(time).toISOString() : "";
    const flags = historyBarFlags(point);
    const read = pricePointValues(point);
    const values = index === latestTrade && read.volume === 0 ? { ...read, volume: null } : read;
    const price = (value: number | null) => value == null ? null : cleanBarPrice(value, priceDivisor);
    return {
      date: intraday ? iso.replace(".000Z", "Z") : iso.slice(0, 10),
      open: price(values.open),
      high: price(values.high),
      low: price(values.low),
      close: price(values.close),
      volume: values.volume,
      currency,
      unit,
      interval,
      flag: flags.length > 0 ? flags.join(",") : null,
      ...(point.partial ? { partial: true as const } : {}),
      ...(point.filled ? { filled: true as const } : {}),
      ...(point.unsettled ? { unsettled: true as const } : {}),
      ...(point.sessionClose ? { sessionClose: true as const } : {}),
      ...(point.beforeClose ? { beforeClose: true as const } : {}),
      ...(volume ? { volumeUnit: volume.unit } : {}),
      ...(values.volume == null && point.venueVolume
        ? { venueVolume: point.venueVolume.volume, volumeVenue: point.venueVolume.venue }
        : {}),
      ...(values.volume != null && point.volumeBasis ? { volumeBasis: point.volumeBasis } : {}),
      // A coin trades every day, so a bar without volume says why.
      ...(volume && values.volume == null
        ? {
          volumeNote: index === latestTrade ? "latest trade" : point.partial ? "day in progress"
            : point.filled ? "rebuilt from hourly bars" : "not reported",
        }
        : {}),
    };
  });
  const breaks = historyBreakFlags(times, rows.map((row) => row.close), interval);
  const thin = thinVolumeBars(rows.map((row, index) => ({ ...row, contract: points[index]!.contract })));
  let contract: string | null = null;
  return rows.map((row, index) => {
    const flags = [...flagCodes(row), ...breaks[index]!];
    const own = points[index]!.contract;
    // A roll is a change between two known contracts; a bar naming none (before the source knew) is no roll.
    const rolled = !!own && contract != null && own !== contract;
    if (own) contract = own;
    // A contract's bar with a close and nothing else is its settlement; one still closing on its last trade says unsettled.
    const settleOnly = !!own && row.close != null && row.open == null && row.high == null && row.low == null
      && blankingCodes({ flag: flags.join(",") || null }).length === 0 && !row.unsettled && !row.partial;
    const marked = {
      ...row,
      ...(own ? { contract: own } : {}),
      ...(rolled ? { roll: true as const } : {}),
      ...(thin[index] ? { thin: true as const } : {}),
      ...(settleOnly ? { settleOnly: true as const } : {}),
    };
    return flags.length > 0 ? { ...marked, flag: flags.join(",") } : marked;
  });
}

const VOLUME_STEP_BARS = 20;
const VOLUME_STEP_MIN_BARS = 5;
const VOLUME_STEP_NEWEST = 2;

/**
 * Rounds the newest 1-2 daily+ text-table volumes to whole hundreds when preceding bars
 * are served in round lots (display only; JSON/CSV keep exact values).
 */
export function historyTextVolumes(rows: ReadonlyArray<{ date: string; volume: number | null }>, intraday: boolean): Map<string, number> {
  const shown = new Map<string, number>();
  if (intraday) return shown;
  const recent = rows.slice(-VOLUME_STEP_BARS);
  const older = recent.slice(0, -VOLUME_STEP_NEWEST).flatMap((row) => row.volume != null && row.volume > 0 ? [row.volume] : []);
  if (older.length < VOLUME_STEP_MIN_BARS || !older.every((volume) => volume % 100 === 0)) return shown;
  for (const row of rows.slice(-VOLUME_STEP_NEWEST)) {
    if (row.volume != null && row.volume % 100 !== 0) shown.set(row.date, Math.round(row.volume / 100) * 100);
  }
  return shown;
}

const THIN_NEIGHBOURS = 5;
const THIN_VOLUME_SHARE = 0.05;

/** Flags contract-attributed non-partial futures bars below `THIN_VOLUME_SHARE` of neighboring median volume. */
function thinVolumeBars(rows: readonly (Pick<HistoryRow, "volume" | "partial"> & { contract?: string })[]): boolean[] {
  const judged = (row: (typeof rows)[number]): row is (typeof rows)[number] & { volume: number } =>
    !!row.contract && !row.partial && row.volume != null && Number.isFinite(row.volume) && row.volume > 0;
  return rows.map((row, index) => {
    if (!judged(row)) return false;
    const around = [...rows.slice(Math.max(0, index - THIN_NEIGHBOURS), index), ...rows.slice(index + 1, index + 1 + THIN_NEIGHBOURS)]
      .filter(judged)
      .map((other) => other.volume)
      .sort((left, right) => left - right);
    if (around.length < 4) return false;
    const middle = around.length / 2;
    const median = around.length % 2 ? around[Math.floor(middle)]! : (around[middle - 1]! + around[middle]!) / 2;
    return median > 0 && row.volume < THIN_VOLUME_SHARE * median;
  });
}

/** A roll of a continuous future: the bar it rolled at, and the contracts either side. */
export interface HistoryRoll {
  date: string;
  from: string;
  to: string;
}

type HistoryRollRow = Pick<HistoryRow, "date" | "contract" | "roll"> & { rollFrom?: string };

/** Every roll in a history's bars (`roll`), oldest first. */
export function historyRolls(rows: readonly HistoryRollRow[]): HistoryRoll[] {
  let contract: string | null = null;
  const rolls: HistoryRoll[] = [];
  for (const row of rows) {
    const from = row.rollFrom ?? contract;
    if (row.roll && from && row.contract) rolls.push({ date: row.date, from, to: row.contract });
    if (row.contract) contract = row.contract;
  }
  return rolls;
}

/**
 * Split at rolls and attribution boundaries. An unattributed run is never
 * assigned to the next (or previous) known contract.
 */
function historyContractRuns<Row extends Pick<HistoryRow, "contract" | "roll">>(rows: readonly Row[]): Array<{ contract: string | null; rows: Row[] }> {
  const runs: Array<{ contract: string | null; rows: Row[] }> = [];
  for (const row of rows) {
    const current = runs.at(-1);
    const contract = row.contract ?? null;
    if (!current || row.roll || current.contract !== contract) runs.push({ contract, rows: [row] });
    else current.rows.push(row);
  }
  return runs;
}

/** Deepest drawdown measured within each contract run (never across a futures roll). */
export function historyContractDrawdown(
  rows: readonly Pick<HistoryRow, "date" | "close" | "contract" | "roll">[],
  scale: DrawdownScale = "return",
  attributedOnly = false,
): { drawdown: MaxDrawdown; contract: string | null } | null {
  const runs = historyContractRuns(rows);
  let deepest: { drawdown: MaxDrawdown; contract: string | null } | null = null;
  const depth = (drawdown: MaxDrawdown) => drawdown.bp ?? drawdown.drawdown;
  for (const run of runs) {
    if (attributedOnly && !run.contract) continue;
    const drawdown = maxDrawdown(run.rows, scale);
    if (drawdown && (!deepest || depth(drawdown) < depth(deepest.drawdown))) deepest = { drawdown, contract: runs.length > 1 || attributedOnly ? run.contract : null };
  }
  return deepest;
}

/** Summarizes continuous-futures rolls (latest few by date, earlier counted) and unattributed spans. */
export function historyRollNote(
  symbol: string,
  rows: readonly HistoryRollRow[],
  { mostTraded = false, interval, continuous = false }: { mostTraded?: boolean | null; interval?: string | null; continuous?: boolean } = {},
): string | null {
  const rolls = historyRolls(rows);
  const unmarked = rows.some((row) => !row.contract) && (continuous || rolls.length > 0);
  const unattributed = unmarked ? "Unattributed bars are continuous history; rolls are not marked there." : null;
  if (rolls.length === 0) return unattributed;
  const shown = rolls.slice(-LISTED_GAPS);
  const earlier = rolls.length - shown.length;
  const calendarBars = interval === "1wk" || interval === "1mo";
  const listed = shown.map((roll) => calendarBars ? `from ${roll.from} to ${roll.to}, first shown in the bar dated ${historyDate(roll.date)}`
    : `from ${roll.from} to ${roll.to} on ${historyDate(roll.date)}`);
  const listing = mostTraded === null ? `${symbol}: ` : `${symbol} is the ${mostTraded ? "most traded" : "front"} month: `;
  return listing + `${earlier > 0 ? `${earlier} earlier ${earlier === 1 ? "roll" : "rolls"}, then ` : ""}`
    + `rolled ${listItems(listed)} (marked roll).${unattributed ? ` ${unattributed}` : ""}`;
}

export function historyThinNote(rows: readonly Pick<HistoryRow, "date" | "thin">[]): string | null {
  const thin = rows.filter((row) => row.thin).map((row) => historyDate(row.date));
  if (thin.length === 0) return null;
  const shown = thin.slice(-LISTED_GAPS);
  const earlier = thin.length - shown.length;
  const dates = listItems([...earlier > 0 ? [`${earlier} earlier ${earlier === 1 ? "bar" : "bars"}`] : [], ...shown]);
  return `${dates} traded thin: under ${THIN_VOLUME_SHARE * 100}% of the volume of the bars around ${thin.length === 1 ? "it" : "them"}`;
}

/** Marks the newest weekly/monthly bar `partial` when its calendar period is still in progress at `now`. */
export function formingPeriodBar(
  rows: readonly HistoryRow[],
  venue: string | undefined,
  now = Date.now(),
): { rows: HistoryRow[]; periodToDate: BarPeriodToDate } | null {
  const last = rows.at(-1);
  const period = last?.interval === "1mo" ? "month" : last?.interval === "1wk" ? "week" : null;
  const forming = last && period ? barPeriodToDate(last.date, period, venue, now) : null;
  if (!forming) return null;
  return { rows: [...rows.slice(0, -1), { ...last!, partial: true }], periodToDate: forming };
}

/** Returns the final session date of the newest completed weekly/monthly bar, or null if forming/finer. */
export function closedPeriodBarDay(
  rows: readonly HistoryRow[],
  venue: string | undefined,
  now = Date.now(),
): string | null {
  const last = rows.at(-1);
  const period = last?.interval === "1mo" ? "month" : last?.interval === "1wk" ? "week" : null;
  return last && period && !barPeriodToDate(last.date, period, venue, now) ? barLastSession(last.date, period, venue, now) : null;
}

/**
 * The volume of a coin's history: traded value in the quote currency the
 * prices are in. Null for anything else, whose volume stays unlabelled.
 */
export function historyVolume(
  unit: HistoryUnit,
  market: { listing: string; exchange?: string; instrumentType?: string },
): HistoryVolume | null {
  const coin = isRoundTheClockCoin(market.listing, market.exchange) || classifyInstrumentType(market.instrumentType) === "crypto";
  return coin && unit.kind === "currency" && unit.currency ? { unit: unit.currency } : null;
}

/**
 * `volume in USD per UTC day` for a coin's daily bars, `volume in USD` for others, with what it counts when every bar
 * with a volume says the same (`historyVolumeBasis`): `volume in USD per UTC day, aggregate across venues`, `volume in
 * USD summed over 3 spot venues`.
 */
function historyVolumeText(volume: HistoryVolume, interval: ManualChartResolution | null, basis: string | null = null): string {
  const text = interval === "1d" ? `volume in ${volume.unit} per UTC day` : `volume in ${volume.unit}`;
  if (!basis) return text;
  return basis === "aggregate" ? `${text}, aggregate across venues` : `${text} summed over ${basis}`;
}

/**
 * What the status line says of a history's volume: a coin's unit and basis
 * (historyVolumeText), or, for bars whose volume has no unit to state, what
 * it counts when the history says (`volume basis: daily total` on an index's
 * daily bars, `volume basis: intraday count` on its hourly ones, which sum
 * below the day's). Null when neither is known.
 */
export function historyVolumeNote(volume: HistoryVolume | null, interval: ManualChartResolution | null, basis: string | null): string | null {
  if (volume) return historyVolumeText(volume, interval, basis);
  return basis ? `volume basis: ${basis}` : null;
}

/** What the volume of every bar that has one counts, when they all say the same; null otherwise. */
export function historyVolumeBasis(rows: readonly Pick<HistoryRow, "volume" | "volumeBasis">[]): string | null {
  const bases = new Set(rows.filter((row) => row.volume != null).map((row) => row.volumeBasis ?? null));
  const [basis] = bases.size === 1 ? [...bases] : [null];
  return basis ?? null;
}

function listDates(dates: readonly string[]): string {
  const shown = dates.slice(-LISTED_GAPS);
  const earlier = dates.length - shown.length;
  const items = [...earlier > 0 ? [`${earlier} earlier`] : [], ...shown];
  return items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : items[0] ?? "";
}

/** The venue's day in session at `now`: null when it is not trading, undefined when its hours are not known. */
export function venueTradingDay(venue: string | undefined, now: number): string | null | undefined {
  const zone = venue ? sessionCalendarTimeZone(venue) : null;
  const trading = zone ? isRegularSessionTime(venue, now) : null;
  if (!zone || trading === null) return undefined;
  return trading ? zonedDateKey(now, zone) : null;
}

/** Formats status notes for partial, filled, unsettled, closing-print, and latest-trade bars. */
export function historyBarStatusNote(
  rows: readonly Pick<HistoryRow,
    "date" | "open" | "high" | "low" | "close" | "partial" | "filled" | "unsettled" | "sessionClose" | "beforeClose" | "volume" | "interval">[],
  options: { tradingDay?: string | null } = {},
): string | null {
  // A day's bar the data service still marks partial once its session has closed: its own daily bar is not in yet.
  const closed = (row: (typeof rows)[number]) =>
    options.tradingDay !== undefined && row.interval === "1d" && row.date.slice(0, 10) !== options.tradingDay;
  const partial = rows.filter((row) => row.partial && !closed(row));
  const settling = rows.filter((row) => row.partial && closed(row));
  const priceOnly = priceOnlyPoint(rows);
  const latest = priceOnly ? rows[priceOnly.index] : undefined;
  const filled = rows.filter((row) => row.filled);
  const unsettled = rows.filter((row) => row.unsettled);
  const closes = rows.filter((row) => row.sessionClose);
  const beforeClose = rows.filter((row) => row.beforeClose);
  const notes = [
    partial.length > 0
      ? `${listDates(partial.map((row) => row.date))} ${partial.length === 1 ? "is" : "are"} still forming (partial)`
        + (partial.every((row) => row.volume == null) ? ", with no volume until the day closes" : "")
      : null,
    settling.length > 0
      ? `${listDates(settling.map((row) => row.date))} ${settling.length === 1 ? "closes" : "close"} on the session's last price`
        + ` until the day's bar is final (partial)` + (settling.every((row) => row.volume == null) ? ", with no volume until then" : "")
      : null,
    filled.length > 0
      ? `${listDates(filled.map((row) => row.date))} ${filled.length === 1 ? "was" : "were"} rebuilt from hourly bars (filled)`
        + (filled.every((row) => row.volume == null) ? ", without volume" : "")
      : null,
    unsettled.length > 0
      ? `${listDates(unsettled.map((row) => row.date))} ${unsettled.length === 1 ? "closes" : "close"} on the last trade until the`
        + ` settlement is confirmed (unsettled)`
      : null,
    // The data service adds a past session's closing print to its intraday bars, as the source sends only the latest one.
    closes.length > 0
      ? `${listDates(closes.map((row) => row.date))} ${closes.length === 1 ? "is its session's" : "are their sessions'"} closing print,`
        + ` the day's close (close)`
      : null,
    beforeClose.length > 0
      ? `${listDates(beforeClose.map((row) => row.date))} ${beforeClose.length === 1 ? "ends" : "end"} before the closing auction:`
        + ` the day's close is on its daily bar (before close)`
      : null,
    // Its blank volume beside bars that have one, said once rather than counted as a bar without volume.
    latest && latest.volume == null && historyReportsVolume(rows)
      ? `${latest.date} is the latest trade, ${priceOnly?.insideBar ? "inside the bar before it" : "after the last bar"}, with no volume of its own`
      : null,
  ].filter((note): note is string => note != null);
  return notes.length > 0 ? notes.join("; ") : null;
}

/**
 * Whether a history reports volume at all. An index or a currency pair has none, so its blank column says nothing;
 * a history that does marks each bar without one (`MISSING_VOLUME_TEXT`).
 */
export function historyReportsVolume(rows: readonly Pick<HistoryRow, "volume">[]): boolean {
  return rows.some((row) => row.volume != null);
}

/**
 * "2 of 177 bars have no reported volume (\u2014)" for a history that reports volume, or null. A bar still forming,
 * rebuilt from hourly bars or left blank for contradictory prices, and the latest trade an intraday history ends with,
 * are said by their own notes and not counted.
 */
export function historyMissingVolumeNote(
  rows: readonly Pick<HistoryRow, "date" | "open" | "high" | "low" | "close" | "volume" | "venueVolume" | "partial" | "filled" | "flag" | "settleOnly">[],
): string | null {
  if (!historyReportsVolume(rows)) return null;
  const latestTrade = priceOnlyPoint(rows)?.index;
  const missing = rows.filter((row, index) => row.volume == null && row.venueVolume == null && !row.partial && !row.filled
    && blankingCodes(row).length === 0 && index !== latestTrade);
  // A bar with its close alone says so: its open, high and low are blank too. A contract's settlement has its own flag.
  return missingVolumeNotice(missing.length, rows.length, closeOnlyCount(missing.filter((row) => !row.settleOnly))) ?? null;
}

/**
 * "9 of 9 bars count IEX trades only, not the market's volume" when bars carry one venue's count in place of the
 * market's (`venueVolume`), or null.
 */
export function historyVenueVolumeNote(rows: readonly Pick<HistoryRow, "venueVolume" | "volumeVenue">[]): string | null {
  const counted = rows.filter((row) => row.venueVolume != null);
  if (!counted.length) return null;
  const venues = [...new Set(counted.map((row) => row.volumeVenue).filter(Boolean))].join(", ") || "one venue";
  const one = counted.length === 1;
  return `${counted.length} of ${rows.length} ${one && rows.length === 1 ? "bar" : "bars"} ${one ? "counts" : "count"} ${venues} trades only, `
    + "not the market's volume";
}

function neededDecimals(value: number, cap: number): number {
  for (let decimals = 0; decimals < cap; decimals++) {
    if (Number(value.toFixed(decimals)) === value) return decimals;
  }
  return cap;
}

/**
 * Picks one table-wide decimal count (90th percentile needed digits) bounded by asset/7-sig-digit rules,
 * preserving sub-unit tenths (`priceDivisor > 1`) and sub-cent listing tick tables (`listingTickTable`).
 */
export function historyPriceDecimals(
  rows: readonly Pick<HistoryRow, typeof PRICE_KEYS[number]>[],
  assetCategory?: string,
  priceDivisor = 1,
  listingTickTable?: AssetDisplayContext["listingTickTable"],
): number {
  const values = rows.flatMap((row) => PRICE_KEYS.flatMap((key) => {
    const value = row[key];
    return value != null && Number.isFinite(value) && value !== 0 ? [Math.abs(value)] : [];
  }));
  if (!values.length) return 2;
  const largest = values.reduce((max, value) => Math.max(max, value), 0);
  const magnitude = Math.floor(Math.log10(largest));
  const significantCap = largest >= 1 ? Math.max(2, 6 - magnitude) : 6 - magnitude;
  // A line priced in pence is a share or a fund on its exchange, whatever kind its row was saved as.
  const subUnit = priceDivisor > 1;
  const kind = subUnit && resolveAssetDisplayKind({ assetCategory }) === "other" ? "EQUITY" : assetCategory;
  const cap = resolveAssetDisplayKind({ assetCategory: kind }) === "other"
    ? significantCap
    : Math.min(significantCap, marketPriceFractionDigitCeiling(largest, { assetCategory: kind }) + (subUnit ? SUB_UNIT_SHOWN_DECIMALS : 0));
  const needed = values.map((value) => neededDecimals(value, cap)).sort((left, right) => left - right);
  const decimals = needed[Math.floor(0.9 * (needed.length - 1))]!;
  const tick = listingTickTable && !subUnit ? values.reduce((most, value) => {
    const ceiling = marketPriceFractionDigitCeiling(value, { assetCategory: kind, listingTickTable });
    const minimum = listingTickDigits(listingTickTable, value) ?? 0;
    return Math.max(most, minimum, value >= 1 ? neededDecimals(value, Math.min(significantCap, ceiling)) : 0);
  }, 0) : 0;
  return Math.max(largest >= 1 ? 2 : 0, decimals, tick);
}

interface BarPrices {
  open?: number | null;
  high?: number | null;
  low?: number | null;
  close?: number | null;
}

/** Computes table decimal precision after float32 cleaning (`history`, HP pane, `fn HP`). */
export function barPriceDecimals(
  bars: readonly BarPrices[],
  assetCategory?: string,
  priceDivisor = 1,
  listingTickTable?: AssetDisplayContext["listingTickTable"],
): number {
  const clean = (value: number | null | undefined) => value == null ? null : cleanBarPrice(value, priceDivisor);
  return historyPriceDecimals(bars.flatMap((bar) => bar.close == null ? [] : [{
    date: "", open: clean(bar.open), high: clean(bar.high), low: clean(bar.low), close: clean(bar.close)!, volume: null,
  }]), assetCategory, priceDivisor, listingTickTable);
}

/** A price at the table's decimal count (barPriceDecimals), within `maxWidth` when the pane gives one. */
export function formatBarPrice(value: number, decimals: number, maxWidth?: number): string {
  return formatPriceObservation(Number(value.toFixed(Math.min(20, decimals))), { minimumFractionDigits: decimals, maxWidth });
}

/** "1D 5-minute, 1W hourly, 1M to 1Y daily, 5Y weekly, ALL monthly", from the table history requests use. */
export function historyIntervalsByRange(): string {
  const groups: Array<{ ranges: TimeRange[]; resolution: ManualChartResolution }> = [];
  for (const range of TIME_RANGES) {
    const resolution = RANGE_HISTORY_RESOLUTION[range];
    const last = groups.at(-1);
    if (last?.resolution === resolution) last.ranges.push(range);
    else groups.push({ ranges: [range], resolution });
  }
  return groups.map(({ ranges, resolution }) => (
    `${ranges.length > 1 ? `${ranges[0]} to ${ranges.at(-1)}` : ranges[0]} ${BAR_INTERVAL_LABELS[resolution]}`
  )).join(", ");
}

export interface HistoryUnit {
  /** `contract`: a future's price in its contract's unit, `US cents / bushel`, the spelling FUT and G use. */
  kind: "currency" | "pair" | "points" | "contract" | "unknown";
  /** Currency code of the prices; null for index points or when no source says. */
  currency: string | null;
  /** What one price is: "USD", "ILA (agorot, 1/100 ILS)", "ZAR per USD", "index points"; null when unknown. */
  unit: string | null;
}

/** Resolves price unit from FX pair syntax, yield/level index, futures contract terms, or quote currency. */
export function historyUnit(
  listing: string,
  quote: { currency?: string; instrumentType?: string } | null | undefined,
  priceUnit?: string | null,
): HistoryUnit {
  const pair = currencyPairCode(listing.trim().toUpperCase());
  if (pair) {
    const [base, counter] = [pair.slice(0, 3), pair.slice(3)];
    return { kind: "pair", currency: counter, unit: `${counter} per ${base}` };
  }
  // A Cboe yield index is a yield in percent, the unit `quote` exports it in, not index points.
  if (isYieldIndexSymbol(listing)) return { kind: "points", currency: null, unit: YIELD_INDEX_EXPORT_UNIT };
  const code = quote?.currency?.trim();
  if (isFuturesInstrument(listing, quote?.instrumentType)) {
    const unit = priceUnit ?? futuresPriceUnit(futuresBoardContract(parsePublicTickerKey(listing).symbol));
    return { kind: "contract", currency: code || null, unit };
  }
  if (isIndexLevel(quote?.instrumentType)) return { kind: "points", currency: null, unit: INDEX_POINTS_EXPORT_UNIT };
  return code
    ? { kind: "currency", currency: code, unit: currencyUnitLabel(code, { ofMajor: true }) }
    : { kind: "unknown", currency: null, unit: null };
}

/** The unit an export names for a history's prices: a pair's quote currency per base (`JPY per USD`), else its currency or unit. */
export function historyExportUnit(unit: HistoryUnit): string | null {
  return unit.kind === "pair" || unit.kind === "contract" ? unit.unit : unit.currency ?? unit.unit;
}

function historyDate(value: string): string {
  return value.length > 10 ? formatReaderTime(value) : value;
}

/** The first bar after the series' last gap or jump, which reads on without a break; null when it has none. */
export function historyUnbrokenFrom(rows: readonly Pick<HistoryRow, "date" | "flag">[]): string | null {
  const last = rows.findLastIndex((row) => flagCodes(row).some((code) => BREAK_FLAGS.has(code)));
  return last >= 0 ? rows[last]!.date : null;
}

/**
 * The facts line under a history heading: "Currency USD", "daily bars",
 * "2025-10-09 to 2026-10-08", "251 bars", and "unbroken from 1992-12-01"
 * after a gap or jump.
 */
export function historyFacts(unit: HistoryUnit, rows: readonly Pick<HistoryRow, "date" | "interval" | "flag">[]): string[] {
  const first = rows[0]?.date;
  const last = rows.at(-1)?.date;
  const interval = rows[0]?.interval;
  const unbroken = historyUnbrokenFrom(rows);
  return [
    unit.kind === "pair" ? unit.unit! : unit.kind === "points" ? unit.unit === YIELD_INDEX_EXPORT_UNIT ? "Yield, percent" : INDEX_POINTS_LABEL
      : unit.kind === "contract" ? `Unit ${unit.unit ?? "unknown"}` : `Currency ${unit.unit ?? "unknown"}`,
    interval ? `${BAR_INTERVAL_LABELS[interval]} bars` : "",
    first && last ? (first === last ? historyDate(first) : `${historyDate(first)} to ${historyDate(last)}`) : "",
    `${rows.length} ${rows.length === 1 ? "bar" : "bars"}`,
    unbroken ? `unbroken from ${historyDate(unbroken)}` : "",
  ].filter(Boolean);
}

/** Whether a first bar dated `firstDate` lies well after the start of `range`: more than a few bars, weekends and holidays aside. */
function startsLate(range: TimeRange, interval: ManualChartResolution | null, firstDate: string, now: number): boolean {
  const first = Date.parse(firstDate);
  const tolerance = Math.max(LATE_START_MIN_MS, LATE_START_MIN_BARS * CHART_RESOLUTION_STEP_MS[interval ?? RANGE_HISTORY_RESOLUTION[range]]);
  return Number.isFinite(first) && first - subtractTimeRange(new Date(now), range).getTime() > tolerance;
}

/** Returns the start month/date of an `ALL` history when it begins later than the full lookback window. */
export function historyAllStart(
  range: TimeRange,
  interval: ManualChartResolution | null,
  firstDate: string | undefined,
  now = Date.now(),
): string | null {
  if (range !== "ALL" || !firstDate || !startsLate(range, interval, firstDate, now)) return null;
  return interval === "1mo" ? firstDate.slice(0, 7) : firstDate.slice(0, 10);
}

export function historyAllStartNote(start: string): string {
  return `ALL starts ${start}; the source has no earlier bar`;
}

/** Notes coarser bar resolution, late listing start, or `ALL` source start (unless `coverageStated`). */
export function historyNotes(
  range: TimeRange,
  interval: ManualChartResolution | null,
  firstDate: string | undefined,
  now = Date.now(),
  coverageStated = false,
): string[] {
  if (!firstDate) return [];
  const notes: string[] = [];
  const expected = RANGE_HISTORY_RESOLUTION[range];
  if (interval && CHART_RESOLUTION_STEP_MS[interval] > CHART_RESOLUTION_STEP_MS[expected]) {
    const from = interval === "1mo" ? firstDate.slice(0, 7) : firstDate.slice(0, 10);
    notes.push(`Asked ${range}, got ${BAR_INTERVAL_LABELS[interval]} bars from ${from}`);
  }
  if (range !== "ALL" && startsLate(range, interval, firstDate, now)) {
    notes.push(`Asked ${range}, data starts ${firstDate.slice(0, 10)} (first available bar)`);
  }
  const allStart = coverageStated ? null : historyAllStart(range, interval, firstDate, now);
  if (allStart) notes.push(historyAllStartNote(allStart));
  return notes;
}

/**
 * "Price history starts 1992-12-01; old-shekel quotes before 1992 are not
 * served.": the source serves nothing before a date the range reaches back
 * past, and why when it says. Null for a range that starts after it.
 */
export function historyCoverageWarning(
  range: TimeRange,
  coverage: { coverageStart?: string; coverageNote?: string },
  now = Date.now(),
): string | null {
  return historyCoverageNotice(coverage.coverageStart, subtractTimeRange(new Date(now), range).getTime(), coverage.coverageNote);
}

/** Gaps listed by date before the rest are only counted. */
const LISTED_GAPS = 3;

function listItems(items: readonly string[]): string {
  return items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : items[0] ?? "";
}

function utcDay(time: number): string {
  return new Date(time).toISOString().slice(0, 10);
}

function monthKey(year: number, month: number): string {
  return utcDay(Date.UTC(year, month, 1)).slice(0, 7);
}

/** The first day of week `period` (`barPeriod`): its Monday. */
function weekStart(period: number): number {
  return FIRST_MONDAY_MS + period * 7 * DAY_MS;
}

/** Missing period boundaries shared by the history report and the localized HP table. */
function holeRange({ before, after, periods }: HistoryHole, interval: ManualChartResolution) {
  if (interval === "1mo") {
    const period = barPeriod(before, interval) + 1;
    const first = monthKey(Math.floor(period / 12), period % 12);
    const last = monthKey(Math.floor((period + periods - 1) / 12), (period + periods - 1) % 12);
    return { first, last };
  }
  if (interval === "1wk") {
    const week = barPeriod(before, interval) + 1;
    return { first: utcDay(weekStart(week)), last: utcDay(weekStart(week + periods) - DAY_MS) };
  }
  return { first: utcDay(before + DAY_MS), last: utcDay(after - DAY_MS) };
}

export function historyGapDetails(times: readonly number[], interval: ManualChartResolution) {
  return historyHoles(times, interval).map((hole) => ({
    ...holeRange(hole, interval),
    periods: hole.periods,
    before: holeBarDate(hole.before, interval),
    after: holeBarDate(hole.after, interval),
  }));
}

function holeText(hole: HistoryHole, interval: ManualChartResolution): string {
  const { first, last } = holeRange(hole, interval);
  const { periods } = hole;
  if (interval === "1mo") return periods === 1 ? first : `${first} to ${last} (${periods} months)`;
  if (interval === "1wk" && periods === 1) return `the week of ${first}`;
  return `${first} to ${last} (${periods} week${periods === 1 ? "" : "s"})`;
}

/**
 * "No bar for 2026-02", "No bars for 2001-07, 2002-09 and 2026-02 to 2026-03
 * (2 months)": every run of periods without a bar (historyHoles), oldest
 * first, each named. `times` oldest first. Null when there is none.
 */
export function historyMissingPeriodsNote(times: readonly number[], interval: ManualChartResolution | null): string | null {
  const holes = interval ? historyHoles(times, interval) : [];
  if (!interval || holes.length === 0) return null;
  const one = holes.length === 1 && holes[0]!.periods === 1 && (interval === "1mo" || interval === "1wk");
  return `${one ? "No bar" : "No bars"} for ${listItems(holes.map((hole) => holeText(hole, interval)))}`;
}

/** A bar's date as a history table shows it: the month of a monthly bar, the day of a daily or weekly one, else the UTC time. */
function holeBarDate(time: number, interval: ManualChartResolution): string {
  const iso = new Date(time).toISOString();
  return interval === "1mo" ? iso.slice(0, 7) : isIntradayResolution(interval) ? formatReaderTime(iso) : iso.slice(0, 10);
}

/**
 * For each bar, oldest first, whether a run of periods without a bar
 * (historyHoles) lies between it and the bar before: its change from that
 * bar spans them. `times` oldest first.
 */
export function historyBarsAfterHole(times: readonly number[], interval: ManualChartResolution | null): boolean[] {
  const after = new Set(interval ? historyHoles(times, interval).map((hole) => hole.after) : []);
  return times.map((time) => after.has(time));
}

/**
 * "CHG marked * spans the missing bars: 2026-04 is from 2026-01": the bar
 * each change after a run of periods without a bar (historyBarsAfterHole) is
 * measured from. `times` oldest first. Null when there is none.
 */
export function historyChangeBaseNote(times: readonly number[], interval: ManualChartResolution | null): string | null {
  const holes = interval ? historyHoles(times, interval) : [];
  if (!interval || holes.length === 0) return null;
  const bases = holes.map(({ before, after }, index) =>
    `${holeBarDate(after, interval)}${index === 0 ? " is" : ""} from ${holeBarDate(before, interval)}`);
  return `CHG marked * spans the missing bars: ${listItems(bases)}`;
}

/**
 * "No bars for 1980-08 to 1992-11 (148 months)": every run of periods with
 * no bar between two bars (historyMissingPeriodsNote).
 */
function historyBreakGapNote(rows: readonly Pick<HistoryRow, "date" | "interval" | "flag">[]): string | null {
  return historyMissingPeriodsNote(rows.map((row) => Date.parse(row.date)), rows[0]?.interval ?? null);
}

const closeFormat = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 7, useGrouping: false });

/**
 * "Close rises 564x from 0.0049 on 1980-07-01 to 2.763 on 1992-12-01": each
 * bar flagged `jump`, against the last close before it. Neutral on the cause,
 * which can be a change of unit, a different series or a real collapse.
 */
export function historyJumpNote(rows: readonly Pick<HistoryRow, "date" | "close" | "flag">[]): string | null {
  const jumps: string[] = [];
  let previous: { date: string; close: number } | null = null;
  for (const row of rows) {
    if (row.close == null || !(row.close > 0)) continue;
    if (previous && flagCodes(row).includes("jump")) {
      const rises = row.close > previous.close;
      const ratio = Math.round(rises ? row.close / previous.close : previous.close / row.close).toLocaleString("en-US");
      jumps.push(`${rises ? "rises" : "falls"} ${ratio}x from ${closeFormat.format(previous.close)} on ${historyDate(previous.date)}`
        + ` to ${closeFormat.format(row.close)} on ${historyDate(row.date)}`);
    }
    previous = { date: row.date, close: row.close };
  }
  if (jumps.length === 0) return null;
  const shown = jumps.slice(-LISTED_GAPS);
  const earlier = jumps.length - shown.length;
  return `Close ${earlier > 0 ? `jumps over 100x at ${earlier} earlier ${earlier === 1 ? "bar" : "bars"}, then ` : ""}${listItems(shown)}`;
}

/** Instruments whose daily bars follow no venue's stock calendar: a future's trade dates, a pair's or coin's days. */
const OFF_CALENDAR_KINDS = new Set(["future", "crypto", "currency", "perpetual", "prediction"]);

/** Reports scheduled exchange sessions missing a daily bar (only for venues with published holiday calendars). */
function missingSessionsNote(
  rows: readonly Pick<HistoryRow, "date" | "interval">[],
  market: { listing: string; exchange?: string; instrumentType?: string },
): string | null {
  const venue = market.exchange;
  const kind = classifyInstrumentType(market.instrumentType) ?? kindFromListingSyntax(market.listing, venue);
  if (rows[0]?.interval !== "1d" || !venue || isAlwaysOpenExchange(venue) || (kind && OFF_CALENDAR_KINDS.has(kind))) return null;
  const days = new Set(rows.map((row) => row.date.slice(0, 10)));
  const sorted = [...days].sort();
  const first = Date.parse(`${sorted[0]}T00:00:00Z`);
  const last = Date.parse(`${sorted.at(-1)}T00:00:00Z`);
  if (!Number.isFinite(first) || !Number.isFinite(last)) return null;
  const canonical = canonicalExchange(venue);
  const missing: string[] = [];
  for (let time = first + DAY_MS; time < last; time += DAY_MS) {
    const day = utcDay(time);
    // Special weekend sessions (e.g. NSE Muhurat) usually have no daily bar at upstream sources.
    if (!days.has(day) && isTradingWeekday(canonical, new Date(time).getUTCDay()) && hasPublishedSessionCalendar(venue, day) && isVenueTradingDay(venue, day)) missing.push(day);
  }
  if (!missing.length) return null;
  const shown = missing.slice(-LISTED_GAPS);
  const earlier = missing.length - shown.length;
  const listed = [...earlier > 0 ? [`${earlier} earlier ${earlier === 1 ? "session" : "sessions"}`] : [], ...shown];
  return `${missing.length === 1 ? "No bar" : "No bars"} for ${listItems(listed)}, ${missing.length === 1 ? "a scheduled session" : "scheduled sessions"} of ${canonical}`;
}

/** Reports missing daily bars for 24/7 crypto, or missing scheduled sessions + period gaps for other instruments. */
export function historyGapNote(
  rows: readonly Pick<HistoryRow, "date" | "interval" | "flag">[],
  market: { listing: string; exchange?: string; instrumentType?: string },
): string | null {
  const everyDay = isRoundTheClockCoin(market.listing, market.exchange)
    || classifyInstrumentType(market.instrumentType) === "crypto";
  if (!everyDay || rows[0]?.interval !== "1d") {
    const sessions = everyDay ? null : missingSessionsNote(rows, market);
    return [sessions, historyBreakGapNote(rows)].filter(Boolean).join("; ") || null;
  }
  const days = new Set(rows.map((row) => Date.parse(`${row.date.slice(0, 10)}T00:00:00Z`)).filter(Number.isFinite));
  const sorted = [...days].sort((left, right) => left - right);
  const gaps: Array<[number, number]> = [];
  for (const [index, day] of sorted.slice(1).entries()) {
    const previous = sorted[index]!;
    if (day - previous > DAY_MS) gaps.push([previous + DAY_MS, day - DAY_MS]);
  }
  if (!gaps.length) return null;
  const date = (time: number) => new Date(time).toISOString().slice(0, 10);
  const length = (gaps: Array<[number, number]>) => gaps.reduce((count, [from, to]) => count + (to - from) / DAY_MS + 1, 0);
  // The latest gaps by date, the rest as a count.
  const shown = gaps.slice(-LISTED_GAPS);
  const earlier = length(gaps) - length(shown);
  const listed = [
    ...earlier > 0 ? [`${earlier} earlier ${earlier === 1 ? "day" : "days"}`] : [],
    ...shown.map(([from, to]) => from === to ? date(from) : `${date(from)} to ${date(to)}`),
  ];
  return `${length(gaps) === 1 ? "No bar" : "No bars"} for ${listItems(listed)}`;
}

type FlaggedPriceRow = Pick<HistoryRow, "close" | "rebuilt"> & { flag?: string | null };

export function historyFlagSummary(rows: readonly FlaggedPriceRow[]) {
  const flagsOf = (row: typeof rows[number]) => blankingCodes({ flag: row.flag ?? null });
  const flagged = rows.filter((row) => flagsOf(row).length > 0);
  if (flagged.length === 0) return null;
  const codes = new Set(flagged.flatMap(flagsOf));
  const kinds = [
    codes.has("high<open") || codes.has("high<close") ? "high below open or close" : "",
    codes.has("low>open") || codes.has("low>close") ? "low above open or close" : "",
    codes.has("low>high") ? "low above high" : "",
  ].filter(Boolean);
  const kept = flagged.filter((row) => row.close != null);
  return { flagged, kept, kinds };
}

/** Summarizes OHLC contradiction bars (and whether OHL was rebuilt from daily bars). */
export function historyFlagNote(
  rows: readonly FlaggedPriceRow[],
  { dailyRebuild = false }: { dailyRebuild?: boolean } = {},
): string | null {
  const summary = historyFlagSummary(rows);
  if (!summary) return null;
  const { flagged, kept, kinds } = summary;
  const count = `${flagged.length} of ${rows.length} ${flagged.length === 1 && rows.length === 1 ? "bar" : "bars"}`;
  const said = `${count} ${flagged.length === 1 ? "has" : "have"} ${kinds.join(", or ")} in the source data`;
  if (kept.length === 0) return `${said}; open, high and low are blank, and no close was reported`;
  const rebuilt = kept.filter((row) => row.rebuilt).length;
  const blank = flagged.length - kept.length;
  const keep = blank > 0 ? `${kept.length} keep their close` : flagged.length === 1 ? "it keeps its close" : "they keep their close";
  const ohl = !dailyRebuild ? "; open, high and low are blank"
    : rebuilt === kept.length ? ", with open, high and low from the month's daily bars"
    : rebuilt > 0 ? `; open, high and low come from the month's daily bars for ${rebuilt} and are blank for ${kept.length - rebuilt}, whose daily bars do not cover the month without contradiction`
      : `; open, high and low are blank, the month's daily bars not covering ${kept.length === 1 ? "it" : "them"} without contradiction`;
  return `${said}; ${keep}${ohl}${blank > 0 ? `; ${blank} had no reported close` : ""}`;
}

/** Summarizes bars rescaled back from wrong-unit source data (`rescaled*N` / `rescaled/N`). */
export function historyRescaleNote(rows: readonly Pick<HistoryRow, "date" | "flag">[]): string | null {
  const byCode = new Map<string, string[]>();
  for (const row of rows) {
    for (const code of flagCodes(row).filter(isRescaleFlag)) byCode.set(code, [...byCode.get(code) ?? [], row.date]);
  }
  if (byCode.size === 0) return null;
  const parts = [...byCode].map(([code, dates]) => {
    const factor = code.slice("rescaled".length + 1);
    const up = code.startsWith("rescaled*");
    const listed = dates.length <= LISTED_GAPS ? listItems(dates) : `${dates.length} bars`;
    const their = dates.length === 1 ? "its" : "their";
    return `${listed} came from the source at ${up ? `1/${factor} of` : `${factor}x`} ${their} price and ${up ? `${factor}x` : `1/${factor} of`} ${their} volume`;
  });
  return `${parts.join("; ")}; shown scaled back (flag rescaled)`;
}

/** Summarizes bars whose open fell outside high/low and was withheld. */
export function historyOpenNote(rows: readonly Pick<HistoryRow, "date" | "flag">[]): string | null {
  const flagged = rows.filter((row) => flagCodes(row).includes(OPEN_WITHHELD_FLAG));
  if (flagged.length === 0) return null;
  const kept = `withheld, the rest of ${flagged.length === 1 ? "the bar" : "each bar"} kept (flag ${OPEN_WITHHELD_FLAG})`;
  if (flagged.length === 1) return `The open of ${flagged[0]!.date} is outside its high and low in the source data; ${kept}`;
  const dates = flagged.length <= LISTED_GAPS ? ` (${listItems(flagged.map((row) => row.date))})` : "";
  return `${flagged.length} of ${rows.length} bars have an open outside their high and low in the source data${dates}; ${kept}`;
}

/** Summarizes FX bars whose source copied open as close (`close rebuilt` or `close copied`). */
export function historyCopiedCloseNote(rows: readonly Pick<HistoryRow, "date" | "flag">[]): string | null {
  const dated = (code: string) => rows.filter((row) => flagCodes(row).includes(code)).map((row) => row.date);
  const listed = (dates: readonly string[]) => dates.length <= LISTED_GAPS ? listItems(dates) : `${dates.length} bars`;
  const rebuilt = dated(CLOSE_REBUILT_FLAG);
  const copied = dated(CLOSE_COPIED_FLAG);
  const notes = [
    rebuilt.length > 0 ? `The source repeated the open of ${listed(rebuilt)} as ${rebuilt.length === 1 ? "its" : "their"} close; `
      + `${rebuilt.length === 1 ? "it closes" : "they close"} at the next session's open (flag ${CLOSE_REBUILT_FLAG})` : null,
    copied.length > 0 ? `the source repeated the open of ${listed(copied)} as ${copied.length === 1 ? "its" : "their"} close, which `
      + `no next open in the week rebuilds (none, or one over 5% away): no day's close, `
      + `left out of returns (flag ${CLOSE_COPIED_FLAG})` : null,
  ].filter((note): note is string => note != null);
  const text = notes.join("; ");
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : null;
}

/** Summarizes bars with implausible wicks (<0.5x or >2x open/close) blanked out of ranges. */
export function historyWickNote(rows: readonly Pick<HistoryRow, "date" | "flag">[]): string | null {
  const flagged = rows.filter((row) => flagCodes(row).some(isWickFlag));
  if (flagged.length === 0) return null;
  const sides = new Set(flagged.flatMap((row) => flagCodes(row).filter(isWickFlag).map((code) => code.slice(0, code.indexOf(code.startsWith("low") ? "<" : ">")))));
  const reason = "too far to have traded; left blank and out of ranges";
  const only = flagged[0]!;
  if (flagged.length === 1 && sides.size === 1) {
    return sides.has("low") ? `The low of ${only.date} is under half its open and close, ${reason}`
      : `The high of ${only.date} is over twice its open and close, ${reason}`;
  }
  const kinds = [sides.has("low") ? "a low under half" : "", sides.has("high") ? "a high over twice" : ""].filter(Boolean).join(" or ");
  const dates = flagged.length <= LISTED_GAPS ? ` (${listItems(flagged.map((row) => row.date))})` : "";
  return `${flagged.length} of ${rows.length} bars have ${kinds} their open and close${dates}, ${reason}`;
}
