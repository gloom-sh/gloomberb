import type { PricePoint, Quote } from "../types/financials";
import { pricePointIntegrity, pricePointOpenWithheld } from "../utils/price-history-integrity";
import { isQuoteStaleForCurrentSession } from "../market-data/quotes/freshness";
import { getRegularSessionBarClose } from "../market-data/market/status";
import { activeUsMarketSession, closingPriceTime, isAlwaysOpenExchange, isVenueTradingDay, latestRegularSessionClose, regularSessionCloseOn } from "../market-data/market/freshness";
import { quoteTradingDay } from "../market-data/quotes/day-range";
import { quoteFutureToleranceMs } from "../market-data/quotes/clock";
import { isRoundTheClockCoin } from "../utils/crypto-pair";
import { hasLikelyQuoteUnitMismatch } from "../utils/currency-units";
import { canonicalExchange, isUsListingExchange, resolveExchangeTimeZone } from "../utils/exchanges";
import { futuresListingVenue } from "../utils/futures-generic";
import { zonedDateKey } from "../utils/zoned-date-time";
import { classifyInstrumentType } from "../tickers/instrument-kind";
import {
  CHART_RESOLUTION_STEP_MS,
  type ManualChartResolution,
} from "./resolution";

const MAX_LIVE_QUOTE_TAIL_AGE_MS = 7 * 24 * 60 * 60_000;
const MAX_LIVE_QUOTE_CLOCK_SKEW_MS = 5 * 60_000;
const MAX_INTRADAY_BAR_INTERVAL_MS = 6 * 60 * 60_000;
export const MIN_LIVE_QUOTE_TAIL_GAP_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
// Closer daily points than this are intraday data, not calendar bars.
const MIN_CALENDAR_BAR_INTERVAL_MS = 20 * 60 * 60_000;
const PRE_MARKET_STATES = new Set(["PRE", "PREPRE"]);

/**
 * Explicit proof that the newest weekly or monthly bar's volume already sums
 * every expected trading session of `periodStart` through `coveredThrough`
 * (venue-local `YYYY-MM-DD`). Kept separate from `HistorySession.observedAt`,
 * which records fetch time rather than session coverage.
 */
export interface CalendarPeriodVolumeCoverage {
  /** Period start (`YYYY-MM-DD`) of the weekly or monthly bar this coverage verifies. */
  periodStart: string;
  /** Latest venue-local session (`YYYY-MM-DD`) whose volume is included in the bar. */
  coveredThrough: string;
  priorSessionsVolume: number;
  includedSessionVolume: number;
}

export type AppendLiveQuotePointOptions = { assetCategory?: string } & (
  | {
    now?: number;
    mode?: "scalar";
  }
  | {
    now?: number;
    mode: "ohlc";
    resolution: ManualChartResolution;
    exchange?: string;
    extendedHours?: boolean;
    /** Explicit daily coverage verified for the newest weekly/monthly bar, separate from fetch time. */
    volumeCoverage?: CalendarPeriodVolumeCoverage;
  });

/** PricePoint history has no declared bond price convention. A quote cannot
 * prove whether those separate observations are money or percent of par. */
export function hasUnknownBondHistoryBasis(quote?: Quote | null, ...assetCategories: Array<string | undefined>): boolean {
  return quote?.priceBasis === "percent-of-par"
    || quote?.instrumentType?.trim().toUpperCase() === "BOND"
    || assetCategories.some((category) => category?.trim().toUpperCase() === "BOND");
}

function coerceDate(value: Date | string | number): Date {
  return value instanceof Date ? value : new Date(value);
}

function getPointTime(point: Pick<PricePoint, "date">): number {
  return coerceDate(point.date as Date | string | number).getTime();
}

function getActiveQuotePrice(quote: Quote): number {
  if ((quote.marketState === "PRE" || quote.marketState === "PREPRE") && quote.preMarketPrice != null) {
    return quote.preMarketPrice;
  }
  if ((quote.marketState === "POST" || quote.marketState === "POSTPOST") && quote.postMarketPrice != null) {
    return quote.postMarketPrice;
  }
  return quote.price;
}

export function isCalendarResolution(resolution: ManualChartResolution): resolution is "1d" | "1wk" | "1mo" {
  return resolution === "1d" || resolution === "1wk" || resolution === "1mo";
}

/** The calendar period a timestamp falls in, as the UTC date of its first day. */
export function calendarBarStart(
  timestamp: number,
  resolution: "1d" | "1wk" | "1mo",
  exchange?: string,
  dateLabel = timestamp % DAY_MS === 0,
): string {
  const day = dateLabel ? new Date(timestamp).toISOString().slice(0, 10) :
    zonedDateKey(timestamp, resolveExchangeTimeZone(exchange) ?? "UTC");
  if (resolution === "1mo") return `${day.slice(0, 7)}-01`;
  if (resolution === "1wk") {
    const monday = new Date(`${day}T00:00:00Z`);
    monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
    return monday.toISOString().slice(0, 10);
  }
  return day;
}

/**
 * Whether two instants fall on the same trading day at the venue. Intraday
 * bars that end minutes before a quote of their own day are a source
 * publishing late (minute bars have come in six minutes behind the trades),
 * and the quote is still that day's price; bars of an earlier day are a
 * session the history has not reached yet.
 */
export function onSameVenueDay(latestTime: number, quoteTime: number, exchange?: string): boolean {
  return calendarBarStart(latestTime, "1d", exchange, false) === calendarBarStart(quoteTime, "1d", exchange, false);
}

export function quoteBelongsToLatestBar(
  latestTime: number,
  quoteTime: number,
  resolution: ManualChartResolution,
  exchange?: string,
): boolean {
  if (quoteTime < latestTime) return false;
  if (isCalendarResolution(resolution)) {
    return calendarBarStart(latestTime, resolution, exchange) === calendarBarStart(quoteTime, resolution, exchange, false);
  }
  return quoteTime - latestTime < CHART_RESOLUTION_STEP_MS[resolution];
}

function finiteOrFallback(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** True when `quote` reports a positive regular-session volume count (not pre-market or missing). */
export function hasQuoteSessionVolume(quote: Pick<Quote, "marketState" | "volume">): boolean {
  return !PRE_MARKET_STATES.has((quote.marketState ?? "").toUpperCase())
    && typeof quote.volume === "number"
    && Number.isFinite(quote.volume)
    && quote.volume > 0;
}

export function withoutBarVolume(point: PricePoint): PricePoint {
  const { volume: _v, volumeBasis: _vb, venueVolume: _vv, ...rest } = point;
  return rest;
}

// Published TMX (TSX, TSXV) full-day closures (weekend dates omitted), scoped strictly
// to chart period volume coverage so quote freshness rules stay unchanged.
// Source: https://www.tsx.com/trading/calendars-and-trading-hours/calendar
const PUBLISHED_TMX_CLOSURES: Readonly<Record<number, readonly string[]>> = {
  2026: ["01-01", "02-16", "04-03", "05-18", "07-01", "08-03", "09-07", "10-12", "12-25", "12-28"],
  2027: ["01-01", "02-15", "03-26", "05-24", "07-01", "08-02", "09-06", "10-11", "12-27", "12-28"],
};

function isPublishedTmxClosure(venue: string, day: string): boolean {
  if (venue !== "TSX" && venue !== "TSXV") return false;
  return PUBLISHED_TMX_CLOSURES[Number(day.slice(0, 4))]?.includes(day.slice(5)) ?? false;
}

/** True when `day` (`YYYY-MM-DD`) is a scheduled trading session for chart period coverage. */
export function isChartCalendarTradingDay(
  venue: string | undefined,
  day: string,
  symbol?: string,
): boolean {
  if (isRoundTheClockCoin(symbol, venue) || isAlwaysOpenExchange(venue)) return true;
  const calVenue = futuresListingVenue(symbol ?? "", venue)?.venue ?? canonicalExchange(venue ?? "");
  return isVenueTradingDay(calVenue, day) && !isPublishedTmxClosure(calVenue, day);
}

/**
 * Whether updating a bar with `quote` at `quoteTime` may retain multi-session
 * volume. Daily and intraday bars always keep volume. Weekly and monthly bars
 * keep volume only when the session is a real trading day and either explicit
 * daily coverage verifies the bar's period through that session or it is the
 * first trading day of the period (so no earlier sessions exist to miss).
 */
export function keepsMultiSessionVolume(
  quote: Quote,
  quoteTime: number,
  resolution: ManualChartResolution,
  venue: string | undefined,
  volumeCoverage?: CalendarPeriodVolumeCoverage,
  anchorPeriodStart?: string,
  sessionDayOverride?: string,
): boolean {
  if (resolution !== "1wk" && resolution !== "1mo") return true;
  const observationDay = sessionDayOverride ?? calendarBarStart(quoteTime, "1d", venue, false);
  const declaredDay = sessionDayOverride ? null : quoteTradingDay(quote);
  if (declaredDay && declaredDay !== observationDay) return false;
  if (!isChartCalendarTradingDay(venue, observationDay, quote.symbol)) return false;
  const periodStart = calendarBarStart(Date.parse(`${observationDay}T00:00:00Z`), resolution, venue);
  if (anchorPeriodStart && anchorPeriodStart !== periodStart) return false;
  if (volumeCoverage && volumeCoverage.periodStart === periodStart && volumeCoverage.coveredThrough === observationDay) {
    return true;
  }
  return startsCalendarPeriod(observationDay, resolution, venue, quote.symbol);
}

function mergeQuoteIntoLatestBar(latest: PricePoint, quotePrice: number, range?: QuoteSessionRange | null): PricePoint {
  // An open alone outside the bar's range is withheld (pricePointOpenWithheld): it sets no range of the merged bar.
  const openWithheld = pricePointOpenWithheld(latest);
  if (pricePointIntegrity(latest) || (openWithheld && range?.open !== undefined)) {
    // A later quote cannot establish which reported OHLC field was wrong, unless it names the bar's whole session: its
    // open, range and price are the bar (GOGL's 2026-10-30 daily bar, served with a high under its open).
    return range?.open === undefined ? latest : { ...latest, open: range.open, high: range.high, low: range.low, close: quotePrice };
  }
  if (latest.partial && (latest.open == null || latest.high == null || latest.low == null)) {
    return { ...latest, close: quotePrice };
  }
  const open = finiteOrFallback(latest.open, latest.close);
  const body = openWithheld ? latest.close : open;
  const high = finiteOrFallback(latest.high, Math.max(body, latest.close));
  const low = finiteOrFallback(latest.low, Math.min(body, latest.close));
  // The bar keeps its own open: a weekly or monthly bar opened on an earlier day than the quote's session.
  return {
    ...latest,
    open,
    high: Math.max(high, body, latest.close, quotePrice, range?.high ?? quotePrice),
    low: Math.min(low, body, latest.close, quotePrice, range?.low ?? quotePrice),
    close: quotePrice,
  };
}

/**
 * The clock a quote is judged against. A quote stamped slightly after the
 * local clock is a clock difference, not a malformed observation: dropping it
 * froze the tail on machines running behind the server.
 */
function quoteObservationNow(quote: Pick<Quote, "lastUpdated">, now: number): number {
  const quoteTime = quote.lastUpdated;
  return Number.isFinite(quoteTime) && quoteTime > now && quoteTime - now <= quoteFutureToleranceMs()
    ? quoteTime
    : now;
}

interface LiveQuoteObservation {
  time: number;
  price: number;
}

/**
 * Which of a quote's prices a history takes: `latest` the live print,
 * pre-market and after hours included, as intraday bars do; `regular` the
 * regular session's (getRegularSessionBarClose), as daily and longer bars do,
 * so a closed market's last bar is its regular close.
 */
export type LiveQuoteBasis = "latest" | "regular";

export function isUsCashListing(exchange: string | undefined, instrumentType?: string): boolean {
  const kind = classifyInstrumentType(instrumentType);
  return isUsListingExchange(exchange) && (!instrumentType?.trim() || kind === "equity" || kind === "fund");
}

export function usAfterHoursSessionBell(time: number, exchange: string | undefined): number | undefined {
  if (activeUsMarketSession(time, exchange) === "POST") return latestRegularSessionClose(exchange, time)?.close;
}

export function intradayQuoteMembership(
  quote: Quote, exchange: string | undefined, extendedHours: boolean,
): { time: number; afterHoursStart?: number } | null {
  const time = quote.lastUpdated;
  // A future's settlement is set by the exchange, hours before its session's last trade: no intraday bar traded at it.
  if (quote.futuresPriceKind === "settlement") return null;
  if (!isUsCashListing(exchange, quote.instrumentType) || quote.symbol.startsWith("^")) {
    // A closed non-US cash equity/fund quote stamped at or after the venue's official closing price time
    // (such as a KRX quote at 15:30:26 KST after the 15:30 close) must not synthesize a post-close bar.
    const kind = classifyInstrumentType(quote.instrumentType);
    const nonUsCash =
      !quote.symbol.startsWith("^") &&
      !!exchange &&
      !isUsListingExchange(exchange) &&
      !isAlwaysOpenExchange(exchange) &&
      (!quote.instrumentType?.trim() || kind === "equity" || kind === "fund");
    if (nonUsCash && quote.marketState === "CLOSED") {
      const timeZone = resolveExchangeTimeZone(exchange);
      const localDate = timeZone ? zonedDateKey(time, timeZone) : null;
      const sessionClose = localDate ? regularSessionCloseOn(exchange, localDate) : null;
      if (sessionClose != null && time >= closingPriceTime(exchange, sessionClose)) {
        return null;
      }
    }
    return { time };
  }
  if (quote.marketState === "PREPRE" || quote.marketState === "POSTPOST" || quote.overnightPrice != null) return null;
  const session = activeUsMarketSession(time, exchange);
  if (session === "REGULAR") {
    return quote.extendedSessionPrint === true || (quote.marketState === "PRE" && quote.preMarketPrice != null)
      || (quote.marketState === "POST" && quote.postMarketPrice != null) ? null : { time };
  }
  if (session === "POST" && quote.marketState !== "PRE") {
    const bell = latestRegularSessionClose(exchange, time);
    if (bell?.close === time && quote.extendedSessionPrint !== true
      && (quote.marketState !== "POST" || quote.postMarketPrice == null)
      && (quote.marketState === "REGULAR" || (quote.regularCloseSessionDate === bell.date && quote.regularClose === quote.price))) {
      return { time: time - 1 };
    }
    if (bell && extendedHours && quote.extendedSessionPrint !== false && quote.marketState !== "REGULAR"
      && (quote.extendedSessionPrint === true || (quote.marketState === "POST" && quote.postMarketPrice != null))) {
      return { time, afterHoursStart: bell.close };
    }
  }
  return extendedHours && quote.extendedSessionPrint !== false && session === "PRE" ? { time } : null;
}

/**
 * The regular-session observation of a quote: its price while the session
 * trades, else the completed session's close. A close from before the quote's
 * own day (the pre-market's) is none: that session's bar is the history's, and
 * a day that has not traded has no bar yet.
 */
function regularSessionObservation(quote: Quote, quoteTime: number): LiveQuoteObservation | null {
  const bar = getRegularSessionBarClose(quote);
  if (!bar || !Number.isFinite(bar.price) || bar.price <= 0) return null;
  if (bar.sessionDate != null && bar.sessionDate !== quoteTradingDay(quote)) return null;
  return { time: quoteTime, price: bar.price };
}

/**
 * What a quote reports of the session a daily or longer bar takes it from:
 * the open when the bar opens with that session, and the session's high and
 * low, each taken with the observed price. The bar's own prints only widen it
 * from there.
 */
export interface QuoteSessionRange {
  open?: number;
  high: number;
  low: number;
}

function positiveWithin(quote: Quote, price: number, value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    && !hasLikelyQuoteUnitMismatch({ currency: quote.currency, price }, { currency: quote.currency, price: value })
    ? value : undefined;
}

/** True when `day` (venue-local date) is a trading session and the first of its week or month at the venue. */
export function startsCalendarPeriod(
  day: string,
  resolution: "1wk" | "1mo",
  venue: string | undefined,
  symbol?: string,
): boolean {
  if (!isChartCalendarTradingDay(venue, day, symbol)) return false;
  const time = Date.parse(`${day}T00:00:00Z`);
  const start = calendarBarStart(time, resolution, venue);
  for (let prior = time - DAY_MS; prior >= Date.parse(start); prior -= DAY_MS) {
    if (isChartCalendarTradingDay(venue, new Date(prior).toISOString().slice(0, 10), symbol)) return false;
  }
  return true;
}

/**
 * The session values of a quote for the daily, weekly or monthly bar that
 * `observation` (its regular-session price, from liveQuoteObservation) lands
 * in, or null when the quote has none that describe it: no open, high or low,
 * a session other than the one observed, or values in other units than its
 * price. A quote's own range is already held to its regular session
 * (reconcileQuoteDayRange), so after the close it is that session's. The
 * open is the bar's only when the bar starts with that session: always for a
 * daily bar, for a weekly or monthly one when the session is the first of its
 * period (otherwise the period opened on a day the quote cannot name).
 */
export function quoteSessionRange(
  quote: Quote,
  observation: { time: number; price: number },
  resolution: ManualChartResolution,
  exchange?: string,
): QuoteSessionRange | null {
  if (!isCalendarResolution(resolution)) return null;
  const venue = exchange || quote.listingExchangeName || quote.exchangeName;
  const zone = resolveExchangeTimeZone(venue);
  const day = quoteTradingDay(quote);
  // Its range is of the session it declares; the bar the quote lands in is dated by when it was observed.
  if (!zone || !day || zonedDateKey(observation.time, zone) !== day) return null;
  const { price } = observation;
  let high = positiveWithin(quote, price, quote.high);
  let low = positiveWithin(quote, price, quote.low);
  if (high !== undefined && low !== undefined && high < low) { high = undefined; low = undefined; }
  const reported = positiveWithin(quote, price, quote.open);
  const open = reported !== undefined && (resolution === "1d" || startsCalendarPeriod(day, resolution, venue, quote.symbol))
    ? reported : undefined;
  if (open === undefined && high === undefined && low === undefined) return null;
  return {
    ...(open === undefined ? {} : { open }),
    high: Math.max(price, open ?? price, high ?? price),
    low: Math.min(price, open ?? price, low ?? price),
  };
}

/** A current, well-formed quote price that may extend a price history, or null. */
export function liveQuoteObservation(
  quote: Quote | null | undefined,
  now: number,
  assetCategory?: string,
  basis: LiveQuoteBasis = "latest",
  intradayBarTime?: number,
): LiveQuoteObservation | null {
  if (!quote) return null;
  const freshnessQuote = intradayBarTime !== undefined && intradayBarTime < quote.lastUpdated
    ? { ...quote, lastUpdated: intradayBarTime, marketState: "CLOSED" as const, postMarketPrice: undefined } : quote;
  if (isQuoteStaleForCurrentSession(freshnessQuote, quoteObservationNow(quote, now))) return null;
  if (hasUnknownBondHistoryBasis(quote, assetCategory)) return null;
  // No history covers the overnight session: its prices form or move no bar.
  if (quote.overnightPrice != null) return null;
  const quoteTime = quote.lastUpdated;
  if (
    !Number.isFinite(quoteTime)
    || quoteTime > now + Math.max(MAX_LIVE_QUOTE_CLOCK_SKEW_MS, quoteFutureToleranceMs())
    || now - quoteTime > MAX_LIVE_QUOTE_TAIL_AGE_MS
  ) {
    return null;
  }
  if (basis === "regular") return regularSessionObservation(quote, quoteTime);
  const quotePrice = getActiveQuotePrice(quote);
  if (!Number.isFinite(quotePrice) || quotePrice <= 0) return null;
  return { time: quoteTime, price: quotePrice };
}

/**
 * A quote at its venue's nominal price (Quote.nominalPrice, an HKEX counter
 * nothing traded on): that session's close, at its bell, though its last trade
 * was days before. Null for any other quote, and before that bell.
 */
function nominalSessionClose(quote: Quote, venue: string | undefined, now: number): { time: number; session: string; sessionStart: number; price: number } | null {
  const session = quote.nominalPrice?.session;
  if (!session || !Number.isFinite(quote.price) || quote.price <= 0) return null;
  const time = regularSessionCloseOn(venue, session);
  return time != null && time <= now ? { time, session, sessionStart: Date.parse(`${session}T00:00:00Z`), price: quote.price } : null;
}

export function formingPeriodObservation(
  latest: PricePoint | undefined, quote: Quote, resolution: "1wk" | "1mo", venue: string | undefined,
  now: number, assetCategory?: string,
) {
  const nominal = nominalSessionClose(quote, venue, now);
  const observation = nominal ?? liveQuoteObservation(quote, now, assetCategory, "regular");
  if (!observation) return null;
  const day = nominal?.session ?? calendarBarStart(observation.time, "1d", venue, false);
  const declared = nominal?.session ?? quoteTradingDay(quote);
  if ((declared && declared !== day) || !isChartCalendarTradingDay(venue, day, quote.symbol)) return null;
  const periodStart = calendarBarStart(Date.parse(day), resolution, venue);
  if (latest) {
    const time = getPointTime(latest);
    if (!Number.isFinite(time) || (nominal && time >= nominal.sessionStart)
      || (observation.time < time && !(time > now && time - observation.time < DAY_MS))
      || hasLikelyQuoteUnitMismatch({ currency: quote.currency, price: latest.close }, { currency: quote.currency, price: observation.price })) return null;
    const latestPeriod = calendarBarStart(time, resolution, venue);
    if (periodStart < latestPeriod) return null;
    if (!latest.partial && latestPeriod === periodStart
      && !periodStillTrading(periodStart, resolution, venue, now, quote.symbol)) return null;
  }
  return { ...observation, nominal: !!nominal, day, periodStart };
}

function periodStillTrading(period: string, resolution: "1wk" | "1mo", venue: string | undefined, now: number, symbol?: string): boolean {
  const today = calendarBarStart(now, "1d", venue, false);
  for (let time = Date.parse(today); calendarBarStart(time, resolution, venue) === period; time += DAY_MS) {
    if (isChartCalendarTradingDay(venue, new Date(time).toISOString().slice(0, 10), symbol)) return true;
  }
  return false;
}

export function projectPeriod(
  history: PricePoint[], quote: Quote | null | undefined, resolution: "1wk" | "1mo", exchange: string | undefined,
  now: number, assetCategory?: string, coverage?: CalendarPeriodVolumeCoverage,
  observePrice?: (period: string, time: number, price: number, range: QuoteSessionRange | null) => QuoteSessionRange & { close: number },
): PricePoint[] {
  const latest = history.at(-1);
  if (!latest) return history;
  const venue = exchange || quote?.listingExchangeName || quote?.exchangeName;
  const observation = quote && formingPeriodObservation(latest, quote, resolution, venue, now, assetCategory);
  const latestTime = getPointTime(latest);
  const latestPeriod = Number.isFinite(latestTime) ? calendarBarStart(latestTime, resolution, venue) : undefined;
  let points = history;
  for (const [index, bar] of history.entries()) {
    if (!bar.partial || (bar.volume === undefined && !bar.venueVolume && !bar.volumeBasis)) continue;
    if (points === history) points = history.slice();
    points[index] = withoutBarVolume(bar);
  }
  if (!quote || !observation || !latestPeriod) {
    if (!latest.partial && latestPeriod && periodStillTrading(latestPeriod, resolution, venue, now, quote?.symbol)
      && (latest.volume !== undefined || latest.venueVolume)) {
      return [...points.slice(0, -1), withoutBarVolume(latest)];
    }
    return points;
  }
  const { day, periodStart, nominal } = observation;
  const same = latestPeriod === periodStart;
  if (same && !Number.isFinite(latest.close)) return points;
  const sessionRange = nominal ? null : quoteSessionRange(quote, observation, resolution, venue);
  const watched = nominal ? undefined : observePrice?.(periodStart, observation.time, observation.price, sessionRange);
  const range = watched ?? sessionRange;
  const price = watched?.close ?? observation.price;
  const bar: PricePoint = same ? mergeQuoteIntoLatestBar(latest, price, range && { ...range, open: sessionRange?.open })
    : nominal ? { date: new Date(observation.time), close: price, sessionClose: true }
    : { date: new Date(periodStart), open: range?.open ?? price, high: range?.high ?? price, low: range?.low ?? price, close: price, partial: true };
  const current = !nominal && hasQuoteSessionVolume(quote) ? quote.volume : undefined;
  const reported = same && latest.volume !== undefined && Number.isFinite(latest.volume) && latest.volume >= 0 ? latest.volume : undefined;
  let volume: number | undefined;
  const verified = same && coverage?.periodStart === periodStart && coverage.coveredThrough === day ? coverage : undefined;
  const covered = keepsMultiSessionVolume(quote, observation.time, resolution, venue, verified, periodStart, day);
  if (covered) {
    if (verified) {
      volume = verified.priorSessionsVolume + Math.max(verified.includedSessionVolume, current ?? 0);
    } else if (!verified && (reported !== undefined || current !== undefined)) {
      volume = Math.max(reported ?? 0, current ?? 0);
    }
  }
  const venueOnly = same && bar.venueVolume && volume === undefined && !verified && covered;
  const point = volume === undefined ? (venueOnly ? bar : withoutBarVolume(bar))
    : { ...(bar.venueVolume ? withoutBarVolume(bar) : bar), volume };
  return [...(same ? points.slice(0, -1) : points), { ...point, partial: true }];
}

export function appendLiveQuotePoint(
  points: PricePoint[],
  quote: Quote | null | undefined,
  options: AppendLiveQuotePointOptions = {},
): PricePoint[] {
  const now = options.now ?? Date.now();
  if (options.mode === "ohlc" && (options.resolution === "1wk" || options.resolution === "1mo")) {
    return projectPeriod(points, quote, options.resolution, options.exchange, now, options.assetCategory, options.volumeCoverage);
  }
  const latest = points.at(-1);
  if (!quote || !latest) return points;

  const latestTime = getPointTime(latest);
  if (!Number.isFinite(latestTime)) return points;
  const previous = points.at(-2);
  const latestInterval = previous ? latestTime - getPointTime(previous) : Number.NaN;
  // Daily and longer bars are regular-session bars; intraday ones follow the live print.
  const calendarBars = options.mode === "ohlc"
    ? CHART_RESOLUTION_STEP_MS[options.resolution] >= DAY_MS
    : latestInterval >= MIN_CALENDAR_BAR_INTERVAL_MS;
  const venue = (options.mode === "ohlc" ? options.exchange : undefined) || quote.listingExchangeName || quote.exchangeName;
  // A nominal price is its session's close: a daily or longer chart ends on it, as `quote` and history read the
  // session, unless a bar of that session or later already holds it. Its last trade is no live price.
  const nominal = calendarBars ? nominalSessionClose(quote, venue, now) : null;
  if (nominal) {
    if (latestTime >= nominal.sessionStart) return points;
    if (hasLikelyQuoteUnitMismatch({ currency: quote.currency, price: latest.close }, { currency: quote.currency, price: nominal.price })) return points;
    // A candle of the week or month the session is in closes on it; any other chart takes it as a point of its own.
    if (options.mode === "ohlc" && quoteBelongsToLatestBar(latestTime, nominal.time, options.resolution, venue)) {
      return [...points.slice(0, -1), mergeQuoteIntoLatestBar(latest, nominal.price)];
    }
    return [...points, { date: new Date(nominal.time), close: nominal.price, sessionClose: true }];
  }
  const membership = !calendarBars && (options.mode === "ohlc" || quote.futuresPriceKind === "settlement")
    ? intradayQuoteMembership(quote, venue, options.mode === "ohlc" && options.extendedHours === true) : { time: quote.lastUpdated };
  if (!membership) return points;
  const { time: quoteTime, afterHoursStart } = membership;
  const observation = liveQuoteObservation(quote, now, options.assetCategory, calendarBars ? "regular" : "latest", quoteTime);
  if (!observation) return points;
  const { price: quotePrice } = observation;
  const closingPrint = quoteTime !== observation.time;
  const range = calendarBars && options.mode === "ohlc"
    ? quoteSessionRange(quote, observation, options.resolution, options.exchange || quote.listingExchangeName || quote.exchangeName)
    : null;
  // A calendar bar labelled with its own zone's date at UTC midnight starts
  // after `now` while that zone is ahead of UTC: London FX opens its day at
  // 23:00 UTC in summer. A quote shortly before such a bar is its live price.
  const beforeDatedBar = quoteTime < latestTime;
  if (beforeDatedBar && !(latestTime > now && latestTime - quoteTime < DAY_MS)) return points;

  if (
    latestInterval > 0
    && latestInterval <= MAX_INTRADAY_BAR_INTERVAL_MS
    && quoteTime - latestTime > Math.max(MIN_LIVE_QUOTE_TAIL_GAP_MS, latestInterval * 3)
    // Bars missing before a regular-session quote of their own day leave a gap, not a stale last price.
    && !((closingPrint || quote.marketState === "REGULAR") && onSameVenueDay(latestTime, quoteTime, venue))
  ) {
    return points;
  }

  const latestClose = latest.close;
  if (hasLikelyQuoteUnitMismatch(
    { currency: quote.currency, price: latestClose },
    { currency: quote.currency, price: quotePrice },
  )) {
    return points;
  }

  if (beforeDatedBar) {
    if (!calendarBars) return points;
    const merged = options.mode === "ohlc" || latest.high != null || latest.low != null
      ? mergeQuoteIntoLatestBar(latest, quotePrice)
      : { ...latest, close: quotePrice };
    return [...points.slice(0, -1), merged];
  }

  if (options.mode === "ohlc") {
    if ((afterHoursStart === undefined || latestTime >= afterHoursStart)
      && quoteBelongsToLatestBar(latestTime, quoteTime, options.resolution, venue)) {
      const merged = mergeQuoteIntoLatestBar(latest, quotePrice, range);
      return [...points.slice(0, -1), merged];
    }
    if (closingPrint) return onSameVenueDay(latestTime, quoteTime, venue)
      ? [...points, { date: new Date(observation.time), close: quotePrice, sessionClose: true }] : points;
    return [
      ...points,
      {
        date: new Date(quoteTime),
        open: range?.open ?? quotePrice,
        high: range?.high ?? quotePrice,
        low: range?.low ?? quotePrice,
        close: quotePrice,
        ...(!calendarBars ? { quoteOnly: true } as const : {}),
      },
    ];
  }

  if (quoteTime === latestTime) return points;

  return [
    ...points,
    {
      date: new Date(quoteTime),
      close: quotePrice,
      ...(!calendarBars ? { quoteOnly: true } as const : {}),
    },
  ];
}
