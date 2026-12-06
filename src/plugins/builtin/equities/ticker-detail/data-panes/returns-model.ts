import { formatDay } from "../../../../../utils/day-format";
import { subtractTimeRange } from "../../../../../time-series/date-window";
import type { TimeRange } from "../../../../../time-series/range";
import {
  CHART_RESOLUTION_STEP_MS,
  DEFAULT_CHART_RESOLUTION_SUPPORT,
  getSupportedChartResolutionsForViewport,
  isIntradayResolution,
  RANGE_HISTORY_RESOLUTION,
  type ChartResolutionSupport,
  type ManualChartResolution,
} from "../../../../../time-series/resolution";
import type { PricePoint } from "../../../../../types/financials";
import { priceWindowInterval, type PriceWindow } from "../../../../../utils/price-window";
import { isAlwaysOpenExchange, isRegularSessionTime, latestRegularSessionClose, sessionCalendarTimeZone } from "../../../../../market-data/market/freshness";
import { barLastSession } from "../../../../../market-data/market/bar-period";
import { futuresSessionOpenMinute, latestTradingSessionOpen } from "../../../../../market-data/market/trading-sessions";
import {
  barCloseDay, barSessionDay, isIntradayDailyBar, isReturnPeriod, periodBaseDay, periodBaseIndex, periodBaseText,
} from "../../../../../market-data/market/period-return";
import { isRoundTheClockCoin } from "../../../../../utils/crypto-pair";
import { currentFxClosureStart, isCurrencyPairListing } from "../../../../../utils/fx-market-hours";
import { pricePointValues } from "../../../../../utils/price-history-integrity";
import { formatReaderTime, readerClockZone, readerZoneLabel, timeZoneCity, zoneColumnLabel, zonedClock } from "../../../../../utils/utc-time";
import { zonedDateKey } from "../../../../../utils/zoned-date-time";
import { historyDateHeader } from "./history-bars";
import { historyRollNote } from "../../../../../cli/history-rows";

export type ReturnRange = "6H" | "1D" | "5D" | TimeRange;

export const RETURN_RANGES: readonly ReturnRange[] = ["6H", "1D", "5D", "1W", "1M", "3M", "6M", "1Y", "5Y", "ALL"];

/** The bar sizes RETURN takes, as `--interval` reads them. */
export const RETURN_INTERVAL_VALUES: Array<{ value: ManualChartResolution; aliases?: string[] }> = [
  { value: "1m", aliases: ["1min"] },
  { value: "5m", aliases: ["5min"] },
  { value: "15m", aliases: ["15min"] },
  { value: "30m", aliases: ["30min"] },
  { value: "45m", aliases: ["45min"] },
  { value: "1h", aliases: ["60m", "hour", "hourly"] },
  { value: "1d", aliases: ["day", "daily"] },
  { value: "1wk", aliases: ["1w", "week", "weekly"] },
  { value: "1mo", aliases: ["month", "monthly"] },
];

/**
 * The bar size RETURN takes when none is chosen, growing with the range so a year reads a row a day
 * rather than 1,700 hourly ones: hourly to a week, then the bars a price history of the range uses (daily to 1Y, weekly for 5Y, monthly for ALL), and a window's (priceWindowInterval) for `--from`.
 */
export function defaultReturnInterval(range: ReturnRange, window?: PriceWindow | null, continuous = false): ManualChartResolution {
  if (window) return priceWindowInterval(window);
  if (continuous && (range === "5D" || range === "1W")) return "1d";
  if (range === "6H" || range === "1D" || range === "5D" || range === "1W") return "1h";
  return RANGE_HISTORY_RESOLUTION[range];
}

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/** The chart range whose interval limits cover this window. */
export function returnSupportRange(range: ReturnRange): TimeRange {
  if (range === "6H" || range === "1D") return "1D";
  if (range === "5D") return "1W";
  return range;
}

/** Where a window of `range` ending at `end` starts, by the UTC calendar charts use. */
function returnWindowStart(range: ReturnRange, end: number): number {
  if (range === "6H") return end - 6 * HOUR_MS;
  if (range === "5D") return end - 5 * DAY_MS;
  return subtractTimeRange(new Date(end), range).getTime();
}

const utcDay = (time: number) => new Date(time).toISOString().slice(0, 10);

/** The session date of `time` at a venue, on its clock; the UTC date where its sessions are unknown. */
function venueDay(time: number, venue: string | undefined): string {
  const zone = venue ? sessionCalendarTimeZone(venue) : null;
  return zone ? zonedDateKey(time, zone) : utcDay(time);
}

/**
 * The calendar date a 1W to 5Y window ending at `end` is measured from, the close on or before which
 * is the base of its returns (periodBaseDay), as CMP and every period return measure it: 1M ending Wed 21 Oct is from Mon 21 Sep's close.
 */
function returnBaseDay(range: ReturnRange, end: number, venue?: string): string | null {
  return isReturnPeriod(range) ? periodBaseDay(venueDay(end, venue), range) : null;
}

/**
 * Where the rows after a base day start, exclusive: past the base day's session close for intraday
 * bars, and before the first bar whose close is from after it for daily (stamped by their date at midnight UTC), weekly and monthly ones (stamped by their period's first day, barCloseDay).
 */
function afterBaseDay(baseDay: string, resolution: ManualChartResolution, venue: string | undefined): number {
  const nextDay = Date.parse(`${baseDay}T00:00:00Z`) + DAY_MS;
  if (isIntradayResolution(resolution)) {
    // Midnight UTC after the base day is past every venue's close of it and before its next one.
    const close = venue ? latestRegularSessionClose(venue, nextDay) : null;
    return close && close.date <= baseDay ? close.close - 1 : nextDay - 1;
  }
  for (let day = nextDay - 40 * DAY_MS; day <= nextDay; day += DAY_MS) {
    if (barCloseDay(utcDay(day), resolution, venue) > baseDay) return day - 1;
  }
  return nextDay - 1;
}

/**
 * Where the rows start, exclusive, before the bars are loaded: what the
 * request reaches back from. A 1W to 5Y window starts after its base day
 * (returnBaseDay), so the close on or before it is the bar before the rows
 * and the base of every return. Otherwise the window's start for intraday
 * bars; a daily or longer bar is stamped with its date at midnight UTC, so
 * the window takes every bar from its start date on.
 */
export function returnVisibleFrom(range: ReturnRange, resolution: ManualChartResolution, end: number, venue?: string): number {
  const baseDay = returnBaseDay(range, end, venue);
  if (baseDay) return afterBaseDay(baseDay, resolution, venue);
  const start = returnWindowStart(range, end);
  if (isIntradayResolution(resolution)) return start;
  const day = new Date(start);
  day.setUTCHours(0, 0, 0, 0);
  return day.getTime() - 1;
}

/**
 * Where the rows start among the loaded bars, exclusive. A 1W to 5Y window
 * of daily or longer bars starts after the bar on or before its base day,
 * each bar dated by its session day (barSessionDay; a week or month by the
 * day it closes), so that close is the bar before the rows however the feed
 * stamps it: a JPX bar at 00:00 JST is 15:00 UTC the day before. Without a
 * bar on or before the base day, every bar is a row. Otherwise
 * returnVisibleFrom.
 */
export function returnRowsFrom(
  points: readonly PricePoint[],
  range: ReturnRange,
  resolution: ManualChartResolution,
  end: number,
  venue?: string,
): number {
  const estimate = returnVisibleFrom(range, resolution, end, venue);
  const baseDay = returnBaseDay(range, end, venue);
  const bars = toBars(points);
  if (!baseDay || isIntradayResolution(resolution) || !bars.length) return estimate;
  const days = bars.map((bar) => barCloseDay(barSessionDay(bar.timestamp, venue), resolution, venue));
  const index = periodBaseIndex(days, baseDay, Number.POSITIVE_INFINITY);
  return index < 0 ? bars[0]!.timestamp - 1 : bars[index]!.timestamp;
}

/**
 * These windows are shorter than a closed market's gap, so they also end at
 * the latest bar when it is earlier: a venue whose sessions the app does not
 * know (an index, a future) still shows its last session on a weekend.
 */
export function endsAtLatestBar(range: ReturnRange): boolean {
  return range === "6H" || range === "1D";
}

/** Where a return window ends, and why. */
export interface ReturnWindowEnd {
  end: number;
  /** The market is shut: the local date of its last session, whose close the window ends at. */
  lastSession?: string;
}

/**
 * Where a return window ends: now while the market trades, and always for a
 * coin, which trades around the clock. A market shut for the weekend, a
 * holiday or the night ends it at its last session's close, so 5D on a Sunday
 * is Monday to Friday rather than Wednesday to Friday and a gap. Spot FX
 * closes for the weekend at 17:00 New York on Friday. A venue whose hours the
 * app does not know ends now.
 */
export function returnWindowEnd(market: { symbol: string; exchange: string }, now: number): ReturnWindowEnd {
  if (isRoundTheClockCoin(market.symbol, market.exchange) || isAlwaysOpenExchange(market.exchange)) return { end: now };
  if (isCurrencyPairListing(market.symbol, market.exchange)) {
    const closure = currentFxClosureStart(now);
    return closure == null ? { end: now } : { end: closure, lastSession: zonedDateKey(closure - 1, "America/New_York") };
  }
  if (isRegularSessionTime(market.exchange, now) !== false) return { end: now };
  const last = latestRegularSessionClose(market.exchange, now);
  return last ? { end: last.close, lastSession: last.date } : { end: now };
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** `last session Fri 9 Oct`, as a footer says it beside the header's market state; the year only when it is not the current one. */
export function lastSessionText(lastSession: string, now: number): string | null {
  const day = new Date(`${lastSession}T00:00:00Z`);
  if (!Number.isFinite(day.getTime())) return null;
  const year = day.getUTCFullYear() === new Date(now).getUTCFullYear() ? "" : ` ${day.getUTCFullYear()}`;
  return `last session ${WEEKDAYS[day.getUTCDay()]} ${day.getUTCDate()} ${MONTHS[day.getUTCMonth()]}${year}`;
}

/** `market closed, last session Fri 9 Oct`; the year only when it is not the current one. */
export function closedMarketNote(lastSession: string, now: number): string {
  const session = lastSessionText(lastSession, now);
  return session ? `market closed, ${session}` : "market closed";
}

const WINDOW_DAYS: Record<ReturnRange, number> = {
  "6H": 0.25, "1D": 1, "5D": 5, "1W": 7, "1M": 31, "3M": 92, "6M": 183, "1Y": 366, "5Y": 1827, ALL: Number.POSITIVE_INFINITY,
};

/** Covers a weekend and a holiday, so the bar before the window is loaded. */
function lookbackDays(resolution: ManualChartResolution): number {
  if (isIntradayResolution(resolution)) return 4;
  if (resolution === "1d") return 5;
  if (resolution === "1wk") return 21;
  return 62;
}

/** How far before a dated window (`--from`) the request reaches for the bar before it: a weekend and a holiday. */
export function returnWindowLookbackMs(resolution: ManualChartResolution): number {
  return lookbackDays(resolution) * DAY_MS;
}

/**
 * How far before the window the request reaches. The bar just before the
 * window is the base of every return, so the request covers a weekend or
 * holiday before it, when that stays inside the history the source keeps at
 * this interval; otherwise it reaches back one interval.
 */
export function returnLookbackMs(
  range: ReturnRange,
  resolution: ManualChartResolution,
  support: readonly ChartResolutionSupport[],
): number {
  const maxRange = (support.length > 0 ? support : DEFAULT_CHART_RESOLUTION_SUPPORT)
    .find((entry) => entry.resolution === resolution)?.maxRange;
  const days = lookbackDays(resolution);
  if (maxRange && WINDOW_DAYS[range] + days < WINDOW_DAYS[maxRange]) return days * DAY_MS;
  return resolution === "1mo" ? 31 * DAY_MS : CHART_RESOLUTION_STEP_MS[resolution];
}

export function availableReturnResolutions(
  range: ReturnRange,
  support: readonly ChartResolutionSupport[],
): ManualChartResolution[] {
  return getSupportedChartResolutionsForViewport(
    returnSupportRange(range),
    support.length > 0 ? support : DEFAULT_CHART_RESOLUTION_SUPPORT,
  );
}

/** The chosen interval when the range allows it, else the nearest coarser one the source serves. */
export function effectiveReturnResolution(
  range: ReturnRange,
  resolution: ManualChartResolution,
  support: readonly ChartResolutionSupport[],
): ManualChartResolution {
  const available = availableReturnResolutions(range, support);
  if (available.includes(resolution)) return resolution;
  const step = CHART_RESOLUTION_STEP_MS[resolution];
  return available.find((candidate) => CHART_RESOLUTION_STEP_MS[candidate] >= step) ?? available.at(-1) ?? "1d";
}

export interface ReturnRow {
  key: string;
  timestamp: number;
  /** The reported close, independent of the bar's range. */
  price: number | null;
  intervalChange: number | null;
  intervalPercent: number | null;
  cumulativeChange: number | null;
  cumulativePercent: number | null;
  inconsistent: boolean;
  contract?: string;
  roll?: true;
  rollFrom?: string;
}

interface Bar {
  timestamp: number;
  close: number | null;
  inconsistent: boolean;
  contract?: string;
}

interface ContinuousReturnListing {
  symbol: string;
  venue: string | undefined;
  resolution: ManualChartResolution;
}

function hasSessionBasis({ symbol, venue, resolution }: ContinuousReturnListing): boolean {
  return isIntradayResolution(resolution) && futuresSessionOpenMinute(symbol, venue) !== null;
}

function pointTime(point: PricePoint): number | null {
  const value = point.date instanceof Date ? point.date.getTime() : new Date(point.date).getTime();
  return Number.isFinite(value) ? value : null;
}

/** Chronological bars, one per timestamp (a repeated timestamp keeps its last value). */
function toBars(points: readonly PricePoint[]): Bar[] {
  const byTime = new Map<number, Bar>();
  for (const point of points) {
    const timestamp = pointTime(point);
    if (timestamp === null) continue;
    const values = pricePointValues(point);
    byTime.set(timestamp, { timestamp, close: values.close, inconsistent: !!values.integrity, contract: point.contract });
  }
  return [...byTime.values()].sort((left, right) => left.timestamp - right.timestamp);
}

function change(price: number | null, base: number | null): { change: number | null; percent: number | null } {
  if (price === null || base === null) return { change: null, percent: null };
  const value = price - base;
  return { change: value, percent: base === 0 ? null : value / base };
}

function returnBaseBar(bars: readonly Bar[], first: number): Bar | undefined {
  const prior = bars[first - 1];
  return prior && prior.close !== null ? prior : bars.slice(first).find((bar) => bar.close !== null);
}

/**
 * Interval and cumulative price returns of the bars after `visibleFrom`
 * through `visibleTo`, newest first.
 *
 * The bar just before the window, when it was loaded, is the base: the first
 * row's interval runs from it and every cumulative return is measured against
 * it, so compounding the interval returns gives the cumulative one. Without
 * it (or when its prices are unusable), the first priced bar in the window is
 * the base and the window's first bar has no interval return. A continuous
 * future starts a new base at each contract boundary. Unattributed intraday
 * closes are comparable only within one trading session.
 */
export function buildReturnRows(
  points: readonly PricePoint[],
  visibleFrom = Number.NEGATIVE_INFINITY,
  visibleTo = Number.POSITIVE_INFINITY,
  listing?: ContinuousReturnListing,
): ReturnRow[] {
  const bars = toBars(points);
  const first = bars.findIndex((bar) => bar.timestamp > visibleFrom);
  if (first < 0) return [];
  const prior = bars[first - 1];
  const sessionBasis = !!listing && hasSessionBasis(listing);
  const session = (bar: Bar | undefined) => listing && sessionBasis && bar && !bar.contract
    ? latestTradingSessionOpen(listing.symbol, listing.venue, bar.timestamp) : null;
  let previousSession = session(prior);
  let base = listing ? prior?.close ?? null : returnBaseBar(bars, first)?.close ?? null;
  let lastContract = listing ? bars.slice(0, first).findLast((bar) => bar.contract)?.contract : undefined;
  const rows: ReturnRow[] = [];
  for (let index = first; index < bars.length; index += 1) {
    const bar = bars[index]!;
    if (bar.timestamp > visibleTo) break;
    const previous = bars[index - 1];
    const rollFrom = bar.contract && lastContract && bar.contract !== lastContract ? lastContract : undefined;
    const currentSession = session(bar);
    const comparable = !listing || (bar.contract ? bar.contract === previous?.contract
      : currentSession !== null && currentSession === previousSession);
    const interval = change(bar.close, comparable ? previous?.close ?? null : null);
    const cumulative = change(bar.close, comparable ? base : null);
    if (listing && (!comparable || base === null)) base = bar.close;
    rows.push({
      key: String(bar.timestamp),
      timestamp: bar.timestamp,
      price: bar.close,
      intervalChange: interval.change,
      intervalPercent: interval.percent,
      cumulativeChange: cumulative.change,
      cumulativePercent: cumulative.percent,
      inconsistent: bar.inconsistent,
      ...(bar.contract ? { contract: bar.contract } : {}),
      ...(rollFrom ? { roll: true, rollFrom } : {}),
    });
    if (listing && bar.contract) lastContract = bar.contract;
    previousSession = currentSession;
  }
  return rows.reverse();
}

export function returnRollNotice(listing: ContinuousReturnListing, rows: readonly ReturnRow[], mostTraded: boolean | null = null): string | null {
  const { symbol, resolution } = listing;
  const marks = [...rows].sort((left, right) => left.timestamp - right.timestamp)
    .map((row) => ({ ...row, date: new Date(row.timestamp).toISOString().slice(0, isIntradayResolution(resolution) ? undefined : 10) }));
  const note = historyRollNote(symbol, marks, { interval: resolution, continuous: true, mostTraded });
  if (!note) return null;
  const contracts = rows.some((row) => row.contract) ? "Returns stay within each identified contract; totals restart at a contract boundary." : null;
  const sessions = rows.some((row) => !row.contract) && hasSessionBasis(listing)
    ? "Without contract attribution, intraday returns stay within one trading session and totals restart each session." : null;
  return [note, contracts, sessions ?? (!contracts ? "Returns are unavailable without contract attribution." : null)].filter(Boolean).join(" ");
}

/**
 * The session day of the close every return of a window is measured from
 * (buildReturnRows' base): the bar before its rows, else its first priced
 * bar. A daily bar's date, a weekly or monthly bar's last session, an
 * intraday bar's session date at its venue. Null for a window without rows.
 */
export function returnBaseCloseDay(
  points: readonly PricePoint[],
  visibleFrom: number,
  resolution: ManualChartResolution,
  venue: string | undefined,
  now: number,
): string | null {
  const bars = toBars(points);
  const first = bars.findIndex((bar) => bar.timestamp > visibleFrom);
  if (first < 0) return null;
  const base = returnBaseBar(bars, first);
  if (!base) return null;
  if (isIntradayResolution(resolution)) return venueDay(base.timestamp, venue);
  const day = barSessionDay(base.timestamp, venue);
  const period = resolution === "1wk" ? "week" : resolution === "1mo" ? "month" : null;
  return period ? barLastSession(day, period, venue, now) ?? barCloseDay(day, resolution, venue) : day;
}

export function returnTotalsBasis(
  points: readonly PricePoint[], visibleFrom: number, resolution: ManualChartResolution,
  venue: string | undefined, now: number,
): string | null {
  if (!isIntradayResolution(resolution)) {
    const day = returnBaseCloseDay(points, visibleFrom, resolution, venue, now);
    return day ? periodBaseText(day, now) : null;
  }
  const bars = toBars(points);
  const first = bars.findIndex((bar) => bar.timestamp > visibleFrom);
  const base = first < 0 ? undefined : returnBaseBar(bars, first);
  return base ? `from the close of the ${formatReaderTime(base.timestamp)} bar` : null;
}

/**
 * The clock an intraday bar's time is shown on: its venue's own, where the app
 * knows its sessions, so the open reads 09:30 and not 13:30; else the reader's,
 * for a coin, a currency pair or a venue with no known zone, which no session dates.
 */
export function returnClockZone(venue: string | undefined): string {
  if (!venue || isAlwaysOpenExchange(venue)) return readerClockZone();
  return sessionCalendarTimeZone(venue) ?? readerClockZone();
}

/** An intraday return's time as the table writes it, its day first: `25 Nov 2026 11:30`, `25 Nov 11:30` short. */
export function returnTimeLabel(text: string, short = false): string {
  const [day, time] = text.split(" ");
  return time ? `${formatDay(day, short ? "no-year" : "full")} ${time}` : text;
}

/**
 * A bar as the table dates it: an intraday bar's open on its venue's clock
 * (`2026-10-23 09:30`), a daily or longer bar its session day.
 */
export function returnTimeText(timestamp: number, resolution: ManualChartResolution, venue: string | undefined): string {
  if (!isIntradayResolution(resolution)) return barSessionDay(timestamp, venue);
  const clock = zonedClock(timestamp, returnClockZone(venue));
  return `${clock.date} ${clock.time}`;
}

/**
 * What the time column is headed: the clock its times are on (`ET` for New York,
 * as TAS heads it, the venue's city for another zone, the reader's zone for one
 * the reader's clock dates), or what a daily or longer bar is dated by.
 */
export function returnTimeHeader(resolution: ManualChartResolution, venue: string | undefined, instants?: Iterable<number>): string {
  if (!isIntradayResolution(resolution)) return historyDateHeader(resolution)?.toUpperCase() ?? "DATE";
  const zone = returnClockZone(venue);
  if (zone === "America/New_York") return "TIME ET";
  if (zone === readerClockZone()) {
    const resolved = instants ? zoneColumnLabel(zone, instants) : { kind: "single" as const, label: readerZoneLabel() };
    return resolved.kind === "single" ? `TIME ${resolved.label}` : "TIME";
  }
  return `TIME ${timeZoneCity(zone).toUpperCase()}`;
}

/** The figures a window's rows add up to: its total, and the bars that moved most each way. */
export interface ReturnSummary {
  /** The newest row's total return, a fraction. Null when no bar has one. */
  total: number | null;
  best: ReturnRow | null;
  worst: ReturnRow | null;
}

/**
 * The window's total return (the newest priced row's, measured from the base
 * close) with its best and worst interval. A single bar has no interval worth
 * ranking, and a window whose every interval is the same move has no best or
 * worst, so neither is named then.
 */
export function summarizeReturns(rows: readonly ReturnRow[]): ReturnSummary {
  // Rows are newest first.
  const total = rows.find((row) => row.cumulativePercent !== null)?.cumulativePercent ?? null;
  const moves = rows.filter((row) => row.intervalPercent !== null);
  let best: ReturnRow | null = null;
  let worst: ReturnRow | null = null;
  for (const row of moves) {
    if (!best || row.intervalPercent! > best.intervalPercent!) best = row;
    if (!worst || row.intervalPercent! < worst.intervalPercent!) worst = row;
  }
  return best && worst && best.intervalPercent !== worst.intervalPercent ? { total, best, worst } : { total, best: null, worst: null };
}

/** Whether the newest daily row is the session still trading at its venue, which its table marks. */
export function isTodayReturnRow(row: Pick<ReturnRow, "timestamp"> | undefined, resolution: ManualChartResolution, venue: string | undefined, now: number): boolean {
  return !!row && resolution === "1d" && isIntradayDailyBar(barSessionDay(row.timestamp, venue), venue, now);
}

/** The latest bar time in a loaded history, or null when it has none. */
export function latestBarTime(points: readonly PricePoint[]): number | null {
  let latest: number | null = null;
  for (const point of points) {
    const timestamp = pointTime(point);
    if (timestamp !== null && (latest === null || timestamp > latest)) latest = timestamp;
  }
  return latest;
}
