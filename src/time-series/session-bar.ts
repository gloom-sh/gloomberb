import { formatTemplate } from "../i18n";
import type { PricePoint, Quote } from "../types/financials";
import { classifyInstrumentType, kindFromListingSyntax } from "../tickers/instrument-kind";
import {
  closingPriceTime, hasPublishedSessionCalendar, isAlwaysOpenExchange, isRegularSessionTime, latestRegularSessionClose, latestRegularSessionOpen,
  previousPublishedSession, quoteFeedDelayMinutes, regularSessionCloseOn, sessionCalendarTimeZone,
} from "../market-data/market/freshness";
import { calendarVenue } from "../market-data/market/change-basis";
import { DAILY_BAR_CLOSE_VENUES } from "../market-data/market/dated-previous-close";
import { quoteTradingDay } from "../market-data/quotes/day-range";
import { quoteMetadataFromQuote, quoteMetadataMatchesTarget } from "../market-data/quotes/metadata";
import { listingSuffixConflictsWithExchange } from "../sources/listing-symbols";
import { canonicalExchange, parsePublicTickerKey } from "../utils/exchanges";
import { isPositiveNumber as positive } from "../utils/guards";
import { hasLikelyQuoteUnitMismatch } from "../utils/currency-units";
import { pricePointIntegrity, pricePointOpenWithheld } from "../utils/price-history-integrity";
import { zonedDateKey } from "../utils/zoned-date-time";
import { barSizeFromGap, medianBarGap, requestedBarSize } from "./bar-spacing";
import { calendarBarStart, intradayQuoteMembership, isUsCashListing, liveQuoteObservation } from "./chart-data";

const DAY_MS = 24 * 60 * 60_000;
/** Bars spaced closer than this are intraday, whatever else their dates look like. */
const DAILY_BAR_MIN_GAP_MS = 20 * 60 * 60_000;

/** What the newest daily bar is while its session trades: the day so far. */
export const DAY_SO_FAR_TEXT = "today so far";

export interface SessionBarOptions {
  now: number;
  /** The listing's venue, when the caller knows it; otherwise the quote's. */
  venue?: string;
  assetCategory?: string;
  /** The bar size the history was asked for or served in, when the caller knows it. */
  barSize?: "1d" | "1wk" | "1mo";
}

/** The `barSize` option for a history asked for in `resolution` bars: daily or longer ones only. */
export function dailyOrLongerBarSize(resolution: string | null | undefined): Pick<SessionBarOptions, "barSize"> {
  return resolution === "1d" || resolution === "1wk" || resolution === "1mo" ? { barSize: resolution } : {};
}

/**
 * The bar size withSessionBar is told for bars asked as `requested`: the request, unless the source
 * stated another (`stated`) or the bars' spacing shows them finer, or coarser and starting their periods (requestedBarSize).
 */
export function requestedSessionBarSize(
  points: readonly Pick<PricePoint, "date">[],
  requested: string | null | undefined,
  stated?: string | null,
): Pick<SessionBarOptions, "barSize"> {
  const asked = dailyOrLongerBarSize(requested).barSize;
  return asked ? { barSize: requestedBarSize(points.map((point) => new Date(point.date).getTime()), asked, stated) } : {};
}

/**
 * How long after its session closes a day's bar is final: a delayed quote
 * runs up to twenty minutes behind, and a closing auction prints at the bell.
 */
const SESSION_SETTLE_MS = 30 * 60_000;

function barTime(point: { date: Date | string }): number {
  const date = point.date as Date | string | number;
  return (date instanceof Date ? date : new Date(date)).getTime();
}

interface DailyHistoryCheck {
  symbol: string;
  exchange?: string;
  now: number;
  resolution?: string | null;
  window?: { from: string; to: string } | null;
  sourceKey?: string;
}

/** A current closing print for the requested listing, after its auction and feed delay. */
function settledQuoteDay(quote: Quote, check: DailyHistoryCheck) {
  const venue = calendarVenue(quote);
  if (venue !== "SSE" && venue !== "SZSE" && venue !== "HKEX") return null;
  if (quote.marketState !== "CLOSED" || quote.stale || quote.nominalPrice || quote.dailyClose || quote.delisting
    || quote.sessionSplit || quote.previousCloseSource === "history" || quote.previousCloseUndated
    || quote.sessionConfidence !== "explicit" || !positive(quote.price) || !positive(quote.previousClose)
    || !Number.isFinite(quote.lastUpdated) || quote.lastUpdated > check.now) return null;
  const tolerance = Math.max(1e-7, quote.price * 1e-6);
  if ((positive(quote.high) && quote.price > quote.high + tolerance) || (positive(quote.low) && quote.price < quote.low - tolerance)
    || (quote.regularCloseSessionDate === quote.changeSessionDate && positive(quote.regularClose)
      && Math.abs(quote.regularClose - quote.price) > tolerance)) return null;
  const kind = classifyInstrumentType(quote.instrumentType);
  if (kind !== "index" && (kind !== "equity" || !positive(quote.volume))) return null;
  if (quote.currency !== (venue === "HKEX" ? "HKD" : "CNY")
    || (quote.priceBasis && quote.priceBasis !== (kind === "index" ? "points" : "per-unit"))
    || (quote.providerPriceDivisor != null && quote.providerPriceDivisor !== 1)) return null;
  if (check.sourceKey && check.sourceKey !== `provider:${quote.providerId}`) return null;

  // An index publisher can have a different code from its calendar (HKSE for HKEX).
  const publisher = canonicalExchange(quote.listingExchangeName || quote.exchangeName);
  const target = parsePublicTickerKey(check.symbol);
  const matches = (exchange: string) => [venue, publisher].includes(canonicalExchange(exchange));
  if ((check.exchange && !matches(check.exchange)) || (target.exchange && !matches(target.exchange))
    || listingSuffixConflictsWithExchange(target.symbol, venue)
    || !quoteMetadataMatchesTarget(quoteMetadataFromQuote(quote), check.symbol, venue)) return null;

  const session = latestRegularSessionClose(venue, check.now);
  if (!session) return null;
  const { date, close, timeZone } = session;
  const grace = Math.max(SESSION_SETTLE_MS, (quoteFeedDelayMinutes(quote) ?? 0) * 60_000);
  if (!hasPublishedSessionCalendar(venue, date) || !hasPublishedSessionCalendar(venue, zonedDateKey(check.now, timeZone))
    || check.now < close + grace || quote.lastUpdated < closingPriceTime(venue, close)
    || (latestRegularSessionOpen(venue, check.now) ?? Infinity) > close
    || quote.changeSessionDate !== date || zonedDateKey(quote.lastUpdated, timeZone) !== date
    || (check.window && (date < check.window.from || date > check.window.to))) return null;
  return { date, venue, previousClose: quote.previousClose };
}

/** Only diagnose the latest settled session. A quote cannot repair the source's OHLCV. */
export function dailyHistoryIssue(points: readonly PricePoint[], quote: Quote | null | undefined, check: DailyHistoryCheck) {
  const last = points.at(-1);
  if (check.resolution !== "1d" || !quote || !last || !Number.isFinite(check.now) || !Number.isFinite(barTime(last))) return null;
  const session = settledQuoteDay(quote, check);
  if (!session) return null;
  const { date, venue, previousClose } = session;
  const through = calendarBarStart(barTime(last), "1d", venue);
  if (through > date) return null;
  const previous = through === date ? points.at(-2) : last;
  // A matching adjacent close corroborates the price basis across both reads.
  const priorDay = previousPublishedSession(venue, date)?.date;
  if (!previous || !Number.isFinite(barTime(previous)) || !positive(previous.close)
    || [last, previous].some((bar) => bar.partial || bar.filled || bar.rescaled || bar.quoteDerived || bar.quoteOnly
      || bar.unsettled || bar.closeCopied || bar.closeRebuilt || pricePointIntegrity(bar))
    || calendarBarStart(barTime(previous), "1d", venue) !== priorDay
    || (quote.previousCloseDate && quote.previousCloseDate !== priorDay)
    || Math.abs(previous.close - previousClose) > Math.max(1e-7, previousClose * 1e-6)) return null;
  const params = { date, through };
  if (through < date) {
    const template = "Daily history ends on {through}. The {date} bar is missing despite a closing quote.";
    return { template, params, message: formatTemplate(template, params) };
  }
  if (!positive(last.high) || !positive(last.low) || !positive(last.close)
    || hasLikelyQuoteUnitMismatch(quote, { currency: quote.currency, price: last.close })) return null;
  const tolerance = Math.max(1e-7, quote.price * 1e-6);
  if (quote.price >= last.low - tolerance && quote.price <= last.high + tolerance) return null;
  const template = "The {date} closing quote is outside the daily range. The bar may be incomplete.";
  return { template, params, message: formatTemplate(template, params) };
}

/** Listings whose daily bar is one regular session of shares: not a coin, pair, future, index or bond. */
function tradesInSessions(quote: Quote, venue: string | undefined): boolean {
  const kind = classifyInstrumentType(quote.instrumentType) ?? kindFromListingSyntax(quote.symbol, venue);
  return kind === null || kind === "equity" || kind === "fund";
}

/** A quote's day extreme, or nothing when it is in other units than its price. */
function consistentWith(quote: Quote, price: number, extreme: number | undefined): number | undefined {
  return positive(extreme) && !hasLikelyQuoteUnitMismatch({ currency: quote.currency, price }, { currency: quote.currency, price: extreme })
    ? extreme : undefined;
}

/**
 * The bar of the session in progress, from the quote: its open, the day's high and low so far, the
 * last price as close, and the volume traded so far.
 */
function sessionBar(prior: PricePoint | undefined, date: Date, quote: Quote, price: number): PricePoint {
  // A later quote cannot establish which reported OHLC field was wrong.
  const base = prior && !pricePointIntegrity(prior) ? prior : undefined;
  // An open outside the range it opened is none: the bar's (pricePointOpenWithheld), or the quote's, which a source
  // can carry over from the session before (MTN on the JSE, 223.14 under a low of 228.33). It is left out, never a range.
  const priorOpen = base && !pricePointOpenWithheld(base) ? base.open : undefined;
  const high = consistentWith(quote, price, quote.high), low = consistentWith(quote, price, quote.low);
  const quoteOpen = consistentWith(quote, price, quote.open);
  const openOutside = quoteOpen != null && high != null && low != null && (quoteOpen > high || quoteOpen < low);
  const open = positive(priorOpen) ? priorOpen : openOutside ? undefined : quoteOpen ?? price;
  const highs = [base?.high, high, price, open].filter(positive);
  const lows = [base?.low, low, price, open].filter(positive);
  const volumes = [base?.volume, quote.volume].filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0);
  return {
    date,
    ...(open != null ? { open } : {}),
    high: Math.max(...highs),
    low: Math.min(...lows),
    close: price,
    ...(volumes.length > 0 ? { volume: Math.max(...volumes) } : {}),
    partial: true,
  };
}

/** Daily history that reaches into the session now trading, with the quote as the truth about that session. */
export function withSessionBar(
  points: PricePoint[],
  quote: Quote | null | undefined,
  options: SessionBarOptions,
): PricePoint[] {
  let last = points.at(-1);
  if (!last || (points.length < 2 && !options.barSize)) return points;
  const times = points.map(barTime);
  const lastTime = times.at(-1)!;
  const gap = medianBarGap(times);
  if (!Number.isFinite(lastTime) || (!options.barSize && (gap === null || gap < DAILY_BAR_MIN_GAP_MS))) return points;
  // The size asked for, not the spacing: a listing that trades once a fortnight still has daily bars.
  const size = options.barSize ?? barSizeFromGap(gap!);
  const venue = options.venue || quote?.listingExchangeName || quote?.exchangeName || undefined;
  if (venue && isAlwaysOpenExchange(venue)) return points;
  if (quote && !tradesInSessions(quote, venue)) return points;
  const usCash = size === "1d" && !!quote && isUsCashListing(venue, quote.instrumentType || options.assetCategory)
    && !quote.symbol.startsWith("^");
  const settled = quote && !usCash ? settledSessionBar(points, last, lastTime, size, quote, venue, options.now) : null;
  if (settled) return settled;
  if (usCash) {
    points = reconcileUsDailyClose(points, quote, { ...options, venue });
    last = points.at(-1)!;
  }

  // A quote that does not say its session is read by the venue's calendar.
  const trading = quote?.marketState === "REGULAR" || (quote?.marketState == null && isRegularSessionTime(venue, options.now) === true);
  const observation = quote && trading && (!usCash || (isRegularSessionTime(venue, options.now) === true
    && intradayQuoteMembership(quote, venue, false)))
    ? liveQuoteObservation(quote, options.now, options.assetCategory, "regular") : null;
  const sessionDay = quote && observation ? quoteTradingDay(quote) : null;
  if (quote && observation && sessionDay) {
    const dayTime = Date.parse(`${sessionDay}T00:00:00Z`);
    if (!Number.isFinite(dayTime)) return points;
    if (hasLikelyQuoteUnitMismatch({ currency: quote.currency, price: last.close }, { currency: quote.currency, price: observation.price })) return points;
    if (size === "1d") {
      const lastDay = calendarBarStart(lastTime, "1d", venue);
      if (lastDay === sessionDay) return [...points.slice(0, -1), sessionBar(last, last.date, quote, observation.price)];
      // A history labelled by the days it covers (UTC midnight) gains the day; any other labelling is not ours to extend.
      if (lastDay < sessionDay && lastTime % DAY_MS === 0) return [...points, sessionBar(undefined, new Date(dayTime), quote, observation.price)];
      return points;
    }
    if (calendarBarStart(lastTime, size, venue) !== calendarBarStart(dayTime, size, venue) || pricePointIntegrity(last)) return points;
    // A withheld open (pricePointOpenWithheld) sets no range of the bar the quote extends.
    const open = positive(last.open) && !pricePointOpenWithheld(last) ? last.open : last.close;
    const highs = [last.high, consistentWith(quote, observation.price, quote.high), open, last.close, observation.price].filter(positive);
    const lows = [last.low, consistentWith(quote, observation.price, quote.low), open, last.close, observation.price].filter(positive);
    return [...points.slice(0, -1), { ...last, open, high: Math.max(...highs), low: Math.min(...lows), close: observation.price }];
  }

  if (size !== "1d") return points;
  // No current quote, but the venue's session is trading and the newest bar is its day: a snapshot nothing can confirm.
  const zone = venue ? sessionCalendarTimeZone(venue) : null;
  if (zone && isRegularSessionTime(venue, options.now) === true
    && calendarBarStart(lastTime, "1d", venue) === zonedDateKey(options.now, zone)) {
    return points.slice(0, -1);
  }
  return points;
}

/**
 * The close of the day `last` is dated, when the quote verifies it for a US
 * cash listing: the quote was read at or after that session's bell and carries
 * its regular close for that day, or its last print is the bell's. Its bell is
 * the time. Null for anything else.
 */
export function verifiedUsDailyClose(
  last: { date: Date | string; close: number } | undefined, quote: Quote | null | undefined, options: SessionBarOptions,
): { close: number; time: number } | null {
  const venue = options.venue || quote?.listingExchangeName || quote?.exchangeName;
  if (!last || !quote || !isUsCashListing(venue, quote.instrumentType || options.assetCategory) || quote.symbol.startsWith("^")) return null;
  const time = barTime(last);
  if (!Number.isFinite(time) || !Number.isFinite(quote.lastUpdated) || quote.lastUpdated > options.now) return null;
  const day = calendarBarStart(time, "1d", venue);
  const bell = regularSessionCloseOn(venue, day);
  if (bell === null || quote.lastUpdated < bell) return null;
  const close = quote.regularCloseSessionDate === day && positive(quote.regularClose) ? quote.regularClose
    : quote.lastUpdated === bell && intradayQuoteMembership(quote, venue, false)?.time === bell - 1 ? quote.price : undefined;
  return positive(close) && !hasLikelyQuoteUnitMismatch({ currency: quote.currency, price: last.close }, { currency: quote.currency, price: close })
    ? { close, time: bell } : null;
}

/**
 * Reconcile a US daily cash row with its verified regular close.
 * Only a bar carrying positive server provenance that it is a final regular-session
 * OHLCV row (`regularSessionFinal: true`, not partial/unsettled/synthetic), whose
 * close matches the verified close within tolerance and whose reconciled OHLC values
 * pass integrity checks after substituting the verified close, keeps its full OHLCV
 * fields. Any unverified, partial, mismatched, or inconsistent row keeps only the
 * verified close.
 */
export function reconcileUsDailyClose(points: PricePoint[], quote: Quote | null | undefined, options: SessionBarOptions): PricePoint[] {
  const last = points.at(-1);
  const observation = verifiedUsDailyClose(last, quote, options);
  if (!last || !observation) return points;
  const { close } = observation;
  if (!last.partial && last.close === close && last.open == null && last.high == null && last.low == null
    && last.volume == null && last.venueVolume == null && last.volumeBasis == null) return points;
  const positiveRegularSession = last.regularSessionFinal === true
    && !last.partial && !last.unsettled && !last.filled && !last.quoteOnly && !last.quoteDerived;
  const closeTolerance = Math.max(1e-7, Math.abs(close) * 1e-6);
  if (positiveRegularSession && Math.abs(last.close - close) <= closeTolerance) {
    const reconciled = last.close === close ? last : { ...last, close };
    if (!pricePointIntegrity(reconciled)) {
      return reconciled === last ? points : [...points.slice(0, -1), reconciled];
    }
  }
  return [...points.slice(0, -1), { date: last.date, close }];
}

/**
 * A day's bar the source still marks partial once its session has closed:
 * the session's quote, read after the close, is that day's last price, so
 * the bar takes it (with the day's extremes and volume, which only grow) and
 * is final. A thin listing's Friday bar is no longer partial on Sunday.
 * Null when the bar is not such a bar, or the quote is not from its session,
 * and on a venue whose closed quote can end on a print after its closing call
 * (B3): its official close is the source's bar, which is waited for.
 */
function settledSessionBar(
  points: PricePoint[],
  last: PricePoint,
  lastTime: number,
  size: "1d" | "1wk" | "1mo",
  quote: Quote,
  venue: string | undefined,
  now: number,
): PricePoint[] | null {
  if (size !== "1d" || !last.partial || quote.marketState === "REGULAR" || !positive(quote.price)) return null;
  if (venue && DAILY_BAR_CLOSE_VENUES.has(canonicalExchange(venue))) return null;
  const day = calendarBarStart(lastTime, "1d", venue);
  const closed = latestRegularSessionClose(venue, now - SESSION_SETTLE_MS);
  if (!closed || closed.date < day || quoteTradingDay(quote) !== day) return null;
  if (hasLikelyQuoteUnitMismatch({ currency: quote.currency, price: last.close }, { currency: quote.currency, price: quote.price })) return null;
  const { partial: _partial, ...bar } = sessionBar(last, last.date, quote, quote.price);
  return [...points.slice(0, -1), bar];
}

/**
 * The daily bars `history` shows as final, which alerts on a daily close read
 * too: the bars as served, less the bar of a session still trading
 * (withSessionBar, which `history` rebuilds from the quote and marks partial)
 * and any bar still partial. A bar the source marks partial after its session
 * has settled takes a verified US cash close or the existing settlement
 * convention for other session listings; otherwise it stays partial.
 * A close `history` prints without `partial` is final here, and one it prints
 * with it is not.
 */
export function finalDailyBars(points: PricePoint[], options: SessionBarOptions, quote?: Quote | null): PricePoint[] {
  return withSessionBar(points, quote ?? null, options).filter((point) => !point.partial);
}
