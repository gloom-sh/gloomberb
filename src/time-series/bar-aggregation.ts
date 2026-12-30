import type { PricePoint, Quote } from "../types/financials";
import { isAlwaysOpenExchange, isVenueTradingDay } from "../market-data/market/freshness";
import { futuresSessionOpenMinute, latestSessionStart, listingTimeZone, tradingWindow } from "../market-data/market/trading-sessions";
import { isRoundTheClockCoin } from "../utils/crypto-pair";
import { hasLikelyQuoteUnitMismatch } from "../utils/currency-units";
import { canonicalExchange } from "../utils/exchanges";
import { futuresListingVenue } from "../utils/futures-generic";
import { mergePriceHistoryIntegrity, pricePointIntegrity, pricePointOpenWithheld, type PriceHistoryIntegrity } from "../utils/price-history-integrity";
import { getPricePointTimestamp } from "../utils/price-history";
import { zonedDateTimeParts } from "../utils/zoned-date-time";
import { isFiniteNumber } from "../utils/guards";
import {
  calendarBarStart,
  hasQuoteSessionVolume,
  isChartCalendarTradingDay,
  formingPeriodObservation,
  quoteSessionRange,
  withoutBarVolume,
  type CalendarPeriodVolumeCoverage,
} from "./chart-data";
import { chartBarSizeParts, chartBarSizeStepMs, isCustomChartResolution, type ChartBarSize, type ManualChartResolution } from "./resolution";
import type { CustomChartResolution } from "./range";
import type { ResolvedSeries } from "./types";

const DAY_MS = 86_400_000;
/** Sessions open at least 23 hours apart, so an open stays the latest one for this long after it. */
const SESSION_REUSE_MS = 22 * 3_600_000;

/** Which listing the source bars are of, which says when its sessions open and which days it trades. */
export interface BarAggregationListing {
  symbol?: string;
  exchange?: string;
  /**
   * The chart draws pre-market and after-hours trading: US sessions then start at 04:00 New York, the
   * regular session's bars too, so a series built from the regular session alone falls on the same bars as the chart's.
   */
  extendedHours?: boolean;
  /**
   * The bar size the source bars are in (`1m` for 5m bars), when the caller knows it: a thinly traded
   * listing's bars are that long even where no two of them are adjacent.
   */
  resolution?: ManualChartResolution;
}

/**
 * Only the bar on screen can be forming. A delayed print can still belong to a long
 * bar, but never advance its timestamp to today's bucket or extend it by the lag.
 */
export function formingBarWindow(
  start: number, size: ChartBarSize, listing: BarAggregationListing, now: number,
) {
  const unit = chartBarSizeParts(size)?.unit;
  if (unit !== "m" && unit !== "h") return null;
  const step = chartBarSizeStepMs(size);
  const end = start + step;
  if (!(start <= now && now < end)) return null;
  const { symbol = "", exchange = "", extendedHours = false } = listing;
  const built = isCustomChartResolution(size);
  // A built bar can start inside a pause. Check its bucket against the same
  // open aggregation uses, then read the session of the trades it contains.
  if (built) {
    const open = latestSessionStart(symbol, exchange, now, { extendedHours }) ?? Math.floor(now / DAY_MS) * DAY_MS;
    if (open + Math.floor((now - open) / step) * step !== start) return null;
  }
  const session = tradingWindow(symbol, exchange, built ? now : start, extendedHours);
  if (!session) return null;
  const { pause } = session;
  let closesAt = Math.min(end, session.close);
  if (pause && start < pause.start && closesAt > pause.start) {
    // Only a bucket that takes trades on both sides of lunch survives it.
    if (built && closesAt > pause.end) return { closesAt, pause };
    closesAt = pause.start;
  }
  return now < closesAt ? { closesAt } : null;
}

/** A built bar carries source diagnostics so a contradictory range is not treated as a valid aggregate. */
export type AggregatedPricePoint = PricePoint & { integrity?: PriceHistoryIntegrity };

interface Bucket {
  key: string;
  time: number;
  bars: PricePoint[];
  gaps: PricePoint[];
}

/** A daily or longer bar's date: a label at UTC midnight names that date, others read in the venue's zone. */
function barDate(time: number, timeZone: string): { year: number; month: number; day: number } {
  if (time % DAY_MS === 0) {
    const date = new Date(time);
    return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
  }
  const { year, month, day } = zonedDateTimeParts(time, timeZone);
  return { year, month, day };
}

/** The venue whose calendar a listing trades on: a future's exchange, else its own. */
function calendarVenue(listing: BarAggregationListing): string {
  return futuresListingVenue(listing.symbol ?? "", listing.exchange)?.venue ?? canonicalExchange(listing.exchange ?? "");
}

/** Counts the trading days of each year before each of its days, from 1 January. */
function tradingDayCounter(listing: BarAggregationListing): (year: number, month: number, day: number) => number {
  const everyDay = isRoundTheClockCoin(listing.symbol, listing.exchange) || isAlwaysOpenExchange(listing.exchange);
  const venue = calendarVenue(listing);
  const years = new Map<number, Int16Array>();
  return (year, month, day) => {
    let before = years.get(year);
    if (!before) {
      const start = Date.UTC(year, 0, 1);
      const length = Math.round((Date.UTC(year + 1, 0, 1) - start) / DAY_MS);
      before = new Int16Array(length + 1);
      for (let index = 0; index < length; index += 1) {
        const date = new Date(start + index * DAY_MS).toISOString().slice(0, 10);
        before[index + 1] = before[index]! + (everyDay || isVenueTradingDay(venue, date) ? 1 : 0);
      }
      years.set(year, before);
    }
    return before[Math.round((Date.UTC(year, month - 1, day) - Date.UTC(year, 0, 1)) / DAY_MS)] ?? 0;
  };
}

/** The first Monday of a year: its first full week starts there. */
function firstMonday(year: number): number {
  const start = Date.UTC(year, 0, 1);
  return start + ((8 - new Date(start).getUTCDay()) % 7) * DAY_MS;
}

/** The period of `count` days, weeks or months a daily or longer bar falls in, counted from the start of its year. */
function calendarBucketKey(
  time: number,
  unit: "d" | "wk" | "mo",
  count: number,
  timeZone: string,
  tradingDaysBefore: ((year: number, month: number, day: number) => number) | null,
): string {
  const { year, month, day } = barDate(time, timeZone);
  if (unit === "mo") return `${year}:${Math.floor((month - 1) / count)}`;
  if (unit === "d") return `${year}:${Math.floor(tradingDaysBefore!(year, month, day) / count)}`;
  // A week is named by its Monday; the days before a year's first full week end the previous year's last bar.
  const date = Date.UTC(year, month - 1, day);
  const monday = date - ((new Date(date).getUTCDay() + 6) % 7) * DAY_MS;
  let weekYear = new Date(monday).getUTCFullYear();
  if (monday < firstMonday(weekYear)) weekYear -= 1;
  return `${weekYear}:${Math.floor((monday - firstMonday(weekYear)) / (7 * DAY_MS) / count)}`;
}

/** The shortest step between source bars, which says how long one of them is when nothing else does. */
function inferredStepMs(times: readonly number[]): number {
  let step = Number.POSITIVE_INFINITY;
  for (let index = 1; index < times.length; index += 1) {
    const gap = times[index]! - times[index - 1]!;
    if (gap > 0 && gap < step) step = gap;
  }
  return Number.isFinite(step) ? Math.max(step, 60_000) : 60_000;
}

/**
 * The bars of `size` built from shorter source bars, oldest first: the first
 * open, the highest high, the lowest low, the last close and the summed volume
 * of the source bars in each. Minute and hour bars start at the session's
 * open and every `size` after it, so a 4h bar on a US stock runs 09:30 to
 * 13:30 and the session's last one is shorter (04:00 to 08:00 with extended
 * hours, whose source bars start on the clock); a future's sessions open at its
 * venue's published time (17:00 Chicago on CME Globex), and a market without
 * known hours starts its days at midnight UTC. Day bars count the venue's
 * trading days from 1 January (every day for a coin), week bars the weeks from
 * the year's first Monday and month bars from January, starting again each
 * year, so a bar never moves when older history loads. A period without source
 * bars has no bar; one whose source bars are all reported gaps stays a gap.
 * Bars already in `size` or longer (`listing.resolution` says) are returned
 * as they are; without it, so are bars that each start a bar of `size` alone.
 * Every other bar starts on its bucket's start, however sparse the source.
 */
export function aggregatePriceBars(
  points: readonly PricePoint[],
  size: ChartBarSize,
  listing: BarAggregationListing = {},
): AggregatedPricePoint[] {
  const parts = chartBarSizeParts(size);
  const sorted = points
    .map((point) => ({ point, time: getPricePointTimestamp(point) }))
    .filter((entry) => Number.isFinite(entry.time))
    .sort((left, right) => left.time - right.time);
  const known = listing.resolution ? chartBarSizeStepMs(listing.resolution) : Number.NaN;
  if (!parts || sorted.length === 0 || known >= chartBarSizeStepMs(size)) return sorted.map((entry) => entry.point);
  const intraday = parts.unit === "m" || parts.unit === "h";
  const sizeMs = parts.count * (parts.unit === "h" ? 3_600_000 : 60_000);
  const times = sorted.map((entry) => entry.time);
  // Inferred, a source bar is never taken to be longer than the bars built
  // from it: no two of a sparse listing's minute bars may be adjacent.
  const step = !intraday ? 0 : Number.isFinite(known) ? known : Math.min(inferredStepMs(times), sizeMs);
  const timeZone = listingTimeZone(listing.symbol, listing.exchange) ?? "UTC";
  const tradingDaysBefore = parts.unit === "d" ? tradingDayCounter(listing) : null;

  // The open of the session a bar trades in, looked up once per session: the
  // latest open by the bar's last minute, so a bar that straddles an open
  // (clock-aligned source bars) starts that session.
  const lookupOpen = (time: number) => latestSessionStart(listing.symbol, listing.exchange, time, { extendedHours: listing.extendedHours === true });
  const hasHours = intraday && lookupOpen(times.at(-1)! + step - 1) !== null;
  let cachedOpen: number | null = null;
  const sessionOpen = (time: number): number => {
    if (!hasHours) return Math.floor(time / DAY_MS) * DAY_MS;
    if (cachedOpen !== null && time >= cachedOpen && time + step - 1 < cachedOpen + SESSION_REUSE_MS) return cachedOpen;
    cachedOpen = lookupOpen(time + step - 1) ?? Math.floor(time / DAY_MS) * DAY_MS;
    return cachedOpen;
  };

  const buckets: Bucket[] = [];
  let current: Bucket | undefined;
  // Bars of an unknown size that each start their own bucket may already be in `size`.
  let alreadyBuilt = intraday && !Number.isFinite(known);
  for (const { point, time } of sorted) {
    let key: string;
    let start = time;
    if (intraday) {
      const open = sessionOpen(time);
      start = open + Math.max(0, Math.floor((time - open) / sizeMs)) * sizeMs;
      key = String(start);
    } else {
      key = calendarBucketKey(time, parts.unit as "d" | "wk" | "mo", parts.count, timeZone, tradingDaysBefore);
    }
    if (!current || current.key !== key) {
      current = { key, time: start, bars: [], gaps: [] };
      buckets.push(current);
      alreadyBuilt &&= start === time;
    } else {
      alreadyBuilt = false;
    }
    (isFiniteNumber(point.close) ? current.bars : current.gaps).push(point);
  }
  if (alreadyBuilt) return sorted.map((entry) => entry.point);
  return buckets.map((bucket) => buildBar(bucket, intraday));
}

function buildBar(bucket: Bucket, intraday: boolean): AggregatedPricePoint {
  const first = bucket.bars[0];
  // Day and longer bars keep the first source bar's own label: sources date a session at midnight or at its open.
  const date = new Date(intraday || !first ? bucket.time : getPricePointTimestamp(first));
  if (!first) {
    const gap = bucket.gaps[0]!;
    return { ...(intraday ? gap : withoutBarVolume(gap)), date };
  }
  const last = bucket.bars.at(-1)!;
  const lastSource = intraday ? bucket.bars.findLast((bar) => !bar.quoteOnly && !bar.quoteDerived) : undefined;
  let high = Number.NEGATIVE_INFINITY;
  let low = Number.POSITIVE_INFINITY;
  const hasGap = bucket.gaps.length > 0;
  let volume: number | undefined;
  let missingVolume = !intraday && hasGap;
  let venueVolume: PricePoint["venueVolume"] | null | undefined;
  let missingVenueVolume = !intraday && hasGap;
  // What the volume counts carries over while every bar counts the same way.
  let volumeBasis: string | null | undefined;
  let partial = false;
  let filled = false;
  const integrity: PriceHistoryIntegrity[] = [];
  for (const bar of bucket.bars) {
    const close = bar.close;
    high = Math.max(high, isFiniteNumber(bar.high) ? bar.high : close);
    low = Math.min(low, isFiniteNumber(bar.low) ? bar.low : close);
    if (isFiniteNumber(bar.volume) && bar.volume >= 0) {
      volume = (volume ?? 0) + bar.volume;
      volumeBasis = volumeBasis === undefined || volumeBasis === bar.volumeBasis ? bar.volumeBasis ?? null : null;
    } else {
      missingVolume = true;
    }
    // One venue's trades add up only while every bar counts the same venue.
    if (bar.venueVolume && isFiniteNumber(bar.venueVolume.volume) && bar.venueVolume.volume >= 0) {
      if (venueVolume !== null) {
        venueVolume = venueVolume === undefined || venueVolume.venue === bar.venueVolume.venue
          ? { venue: bar.venueVolume.venue, volume: (venueVolume?.volume ?? 0) + bar.venueVolume.volume } : null;
      }
    } else {
      missingVenueVolume = true;
    }
    partial ||= bar.partial === true;
    filled ||= bar.filled === true;
    const flagged = (bar as AggregatedPricePoint).integrity ?? pricePointIntegrity(bar);
    if (flagged) integrity.push(flagged);
  }
  // On calendar buckets (multi-day, weekly, monthly), gate consolidated and single-venue totals
  // separately so neither emits a partial subtotal when a constituent bar lacks that field.
  if (!intraday && missingVolume) {
    volume = undefined;
    volumeBasis = null;
  }
  if (!intraday && missingVenueVolume) {
    venueVolume = null;
  }
  return {
    date,
    // An open withheld as outside its bar's range (pricePointOpenWithheld) opens no longer bar either.
    open: isFiniteNumber(first.open) && !pricePointOpenWithheld(first) ? first.open : first.close,
    high,
    low,
    close: last.close,
    ...(lastSource?.priceVenue ? { priceVenue: lastSource.priceVenue, priceAsOf: lastSource.priceAsOf } : {}),
    ...(lastSource?.priceDelayMinutes ? { priceDelayMinutes: lastSource.priceDelayMinutes } : {}),
    ...(intraday && !lastSource ? { quoteDerived: true } : {}),
    ...(volume !== undefined ? { volume } : {}),
    ...(volume !== undefined && volumeBasis ? { volumeBasis } : {}),
    ...(volume === undefined && venueVolume ? { venueVolume } : {}),
    ...(partial ? { partial: true } : {}),
    ...(filled ? { filled: true } : {}),
    ...(last.unsettled ? { unsettled: true } : {}),
    ...(integrity.length ? { integrity: mergePriceHistoryIntegrity(...integrity) } : {}),
  };
}

function greatestCommonDivisor(left: number, right: number): number {
  return right === 0 ? left : greatestCommonDivisor(right, left % right);
}

function sessionVolume(bar: PricePoint | undefined): number | undefined {
  return isFiniteNumber(bar?.volume) && bar.volume >= 0 ? bar.volume : undefined;
}

function reconcileSession(earlier: PricePoint, later: PricePoint): PricePoint {
  const firstVolume = sessionVolume(earlier);
  const lastVolume = sessionVolume(later);
  return {
    ...earlier,
    open: earlier.open ?? later.open,
    high: Math.max(earlier.high ?? earlier.close, later.high ?? later.close, earlier.close, later.close),
    low: Math.min(earlier.low ?? earlier.close, later.low ?? later.close, earlier.close, later.close),
    close: later.close,
    volume: firstVolume === undefined ? lastVolume : Math.max(firstVolume, lastVolume ?? 0),
  };
}

function periodSessions(daily: readonly PricePoint[], start: string, today: string, listing: BarAggregationListing) {
  const sessions = new Map<string, PricePoint | undefined>();
  const end = Date.parse(today);
  const begin = Date.parse(start);
  if (end - begin >= 31 * DAY_MS) return sessions;
  for (let time = begin; time <= end; time += DAY_MS) {
    const day = new Date(time).toISOString().slice(0, 10);
    if (isChartCalendarTradingDay(listing.exchange, day, listing.symbol)) sessions.set(day, undefined);
  }
  const chronological = daily.map(bar => ({ bar, time: getPricePointTimestamp(bar) }))
    .filter(({ time }) => Number.isFinite(time)).sort((left, right) => left.time - right.time);
  for (const { bar, time } of chronological) {
    const day = calendarBarStart(time, "1d", listing.exchange);
    if (!sessions.has(day) || !isFiniteNumber(bar.close) || bar.close <= 0
      || (day !== today && (bar.partial || bar.unsettled || sessionVolume(bar) === undefined))) continue;
    const existing = sessions.get(day);
    sessions.set(day, existing ? reconcileSession(existing, bar) : { ...bar, date: new Date(day) });
  }
  return sessions;
}

export function hasFormingPeriodDailyCoverage(
  daily: readonly PricePoint[], periodStart: string, quoteDay: string, listing: BarAggregationListing,
  options?: { quoteHasVolume?: boolean },
): boolean {
  const sessions = periodSessions(daily, periodStart, quoteDay, listing);
  return sessions.has(quoteDay) && [...sessions].every(([day, bar]) =>
    (day === quoteDay && options?.quoteHasVolume !== false) || sessionVolume(bar) !== undefined);
}

export interface FormingCalendarPeriodResult {
  points: PricePoint[];
  /** Explicit coverage evidence when every expected session of the period through `quoteDay` has verified volume. */
  volumeCoverage?: CalendarPeriodVolumeCoverage;
}

/**
 * Builds or updates the forming weekly/monthly bar from the period's daily bars
 * plus the current regular-session quote, excluding rows dated on known
 * closures, deduplicating rows per trading day, rejecting unit-mismatched
 * quotes before synthesis, requiring settled prior sessions, and binding
 * coverage to the exact `quoteDay` volume included.
 */
export function withFormingCalendarPeriodBar(
  history: readonly PricePoint[],
  daily: readonly PricePoint[],
  quote: Quote | null | undefined,
  resolution: "1wk" | "1mo",
  options: { symbol?: string; exchange?: string; now: number; assetCategory?: string },
): FormingCalendarPeriodResult {
  const unchanged = { points: history as PricePoint[] };
  if (!quote) return unchanged;
  const venue = options.exchange || quote.listingExchangeName || quote.exchangeName;
  const latest = history.at(-1);
  const observation = formingPeriodObservation(latest, quote, resolution, venue, options.now, options.assetCategory);
  if (!observation || observation.nominal) return unchanged;
  const { periodStart, day: quoteDay, price } = observation;
  const listing: BarAggregationListing = { symbol: options.symbol ?? quote.symbol, exchange: venue, resolution: "1d" };
  const sessions = periodSessions(daily, periodStart, quoteDay, listing);
  if (!sessions.has(quoteDay)) return unchanged;
  let priorSessionsVolume = 0;
  for (const [day, bar] of sessions) {
    if (day !== quoteDay) {
      const count = sessionVolume(bar);
      if (count === undefined) return unchanged;
      priorSessionsVolume += count;
    }
    if (bar && hasLikelyQuoteUnitMismatch(
      { currency: quote.currency, price: bar.close }, { currency: quote.currency, price },
    )) return unchanged;
  }
  const quoteRange = quoteSessionRange(quote, observation, "1d", venue);
  const quoteBar = { date: new Date(quoteDay), ...quoteRange, close: price,
    volume: hasQuoteSessionVolume(quote) ? quote.volume : undefined };
  const dailyToday = sessions.get(quoteDay);
  const today = dailyToday ? reconcileSession(dailyToday, quoteBar) : quoteBar;
  const latestPeriod = latest && calendarBarStart(getPricePointTimestamp(latest), resolution, venue);
  const coarseVolume = sessions.size === 1 && latestPeriod === periodStart ? sessionVolume(latest) : undefined;
  if (coarseVolume !== undefined) today.volume = Math.max(coarseVolume, today.volume ?? 0);
  const quoteDayVolume = today.volume;
  if (quoteDayVolume === undefined) return unchanged;
  sessions.set(quoteDay, today);
  const bars = [...sessions.values()].filter((bar): bar is PricePoint => !!bar);
  const [aggregated] = aggregatePriceBars(bars, resolution, listing);
  if (!aggregated || sessionVolume(aggregated) === undefined) return unchanged;

  const formed: PricePoint = {
    ...aggregated,
    date: new Date(`${periodStart}T00:00:00Z`),
    partial: true,
  };
  const volumeCoverage: CalendarPeriodVolumeCoverage = {
    periodStart,
    coveredThrough: quoteDay,
    priorSessionsVolume,
    includedSessionVolume: quoteDayVolume,
  };
  if (!latestPeriod || latestPeriod < periodStart) {
    return { points: [...history, formed], volumeCoverage };
  }
  if (latestPeriod === periodStart) {
    const formedHigh = isFiniteNumber(formed.high) ? formed.high : formed.close;
    const formedLow = isFiniteNumber(formed.low) ? formed.low : formed.close;
    const validLatest = !pricePointIntegrity(latest!);
    const open = validLatest && isFiniteNumber(latest!.open) && !pricePointOpenWithheld(latest!) ? latest!.open : formed.open;
    const high = validLatest && isFiniteNumber(latest!.high) ? Math.max(latest!.high, formedHigh) : formedHigh;
    const low = validLatest && isFiniteNumber(latest!.low) ? Math.min(latest!.low, formedLow) : formedLow;
    // Always emit the verified daily sum so a different coarse total is never certified.
    const updated: PricePoint = {
      ...withoutBarVolume(latest!),
      ...formed,
      date: latest!.date,
      open,
      high,
      low,
      close: formed.close,
    };
    return { points: [...history.slice(0, -1), updated], volumeCoverage };
  }
  return { points: history as PricePoint[] };
}

/**
 * When the sessions of the futures among `listings` open, in minutes after
 * local midnight, which the source bars of a built bar size must divide
 * (`chartBarSizeSource`); null when none of them is a future.
 */
export function futuresOpenMinuteOf(listings: Iterable<{ symbol: string; exchange?: string }>): number | null {
  let shared: number | null = null;
  for (const listing of listings) {
    const minute = futuresSessionOpenMinute(listing.symbol, listing.exchange);
    if (minute !== null) shared = shared === null ? minute : greatestCommonDivisor(shared, minute);
  }
  return shared;
}

/** A market series whose points were built in `size`: it says so, and its bars are that far apart. */
export function withBuiltBarSize(series: ResolvedSeries, size: CustomChartResolution): ResolvedSeries {
  return {
    ...series,
    barSize: size,
    ...(series.timeBasis?.kind === "market" ? { timeBasis: { ...series.timeBasis, cadenceMs: chartBarSizeStepMs(size) } } : {}),
  };
}
