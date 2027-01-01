import type { Quote, QuoteIndexSession } from "../../types/financials";
import { savedCopyAt } from "../../data/saved-copies";
import { canonicalExchange, isUsListingExchange, parsePublicTickerKey } from "../../utils/exchanges";
import { parseOptionTicker } from "../../utils/options";
import { zonedDateKey } from "../../utils/zoned-date-time";
import { formatReaderMoment, formatUtcDayTime } from "../../utils/utc-time";
import { getPublishedUsEquityCalendarYears, getPublishedUsEquitySession, isPublishedUsEquityEarlyClose } from "../published-us-sessions";
import { priceBookTime } from "./tick-listing";
import { quoteFutureToleranceMs } from "./clock";
import {
  activeMiddayBreak,
  activeUsExtendedHoursSession,
  closingPriceTime,
  delayedFeedLagMs,
  hasRegularCloseHour,
  isAlwaysOpenExchange,
  isRegularSessionTime,
  isTimestampStaleForExchangeSession,
  isUsPriorSessionPremarketQuote,
  isUsRegularCloseQuoteInPostSession,
  latestRegularSessionClose,
  latestRegularSessionOpen,
  middayBreakOn,
  nextRegularSessionOpen,
  preMarketOpenOn,
  readIndexSession,
  regularSessionCloseOn,
  usLateSessionCloseOn,
} from "../market/freshness";
import { indexSessionVenue } from "../market/index-session-venues";
import { calendarVenue } from "../market/change-basis";
import { isIndexLevel } from "../market/index-level";
import { classifyInstrumentType, kindFromListingSyntax } from "../../tickers/instrument-kind";
import { isYieldIndexSymbol } from "../../tickers/index-roots";

// Give the next regular session's NAV time to publish after its actual close.
const NAV_PUBLICATION_ALLOWANCE_MS = 12 * 60 * 60_000;

/** Receipt time cannot establish when the source observed a quoted price. */
export function hasValidQuoteObservationTime(quote: Pick<Quote, "lastUpdated">, now = Date.now()): boolean {
  const timestamp = quote.lastUpdated;
  return typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp > 0
    && Number.isFinite(now) && timestamp <= now + quoteFutureToleranceMs()
    && Number.isFinite(new Date(timestamp).getTime()) && Number.isFinite(new Date(now).getTime());
}

/** The size of the stamp window a chart bar, an as-of clock and a session edge all move on: a whole minute. */
const QUOTE_STAMP_BUCKET_MS = 60_000;

/** The whole minute a quote's stamp falls in; NaN for an unusable stamp. */
export function quoteStampBucket(quote: Pick<Quote, "lastUpdated">): number {
  return Number.isFinite(quote.lastUpdated) ? Math.floor(quote.lastUpdated / QUOTE_STAMP_BUCKET_MS) : Number.NaN;
}

/** The source date of a validated daily fund observation, including an old NAV. */
export function dailyNavDate(quote: Quote, now = Date.now()): string | null {
  if (quote.priceObservation !== "nav" || quote.instrumentType !== "MUTUALFUND"
    || (quote.priceBasis !== undefined && quote.priceBasis !== "per-unit")
    || !Number.isFinite(quote.price) || quote.price <= 0
    || !hasValidQuoteObservationTime(quote, now) || quote.lastUpdated > now) return null;
  const exchange = quote.listingExchangeName || quote.exchangeName;
  const date = quote.changeSessionDate;
  if (typeof exchange !== "string" || typeof date !== "string"
    || getPublishedUsEquitySession(exchange, date)?.kind !== "session"
    || zonedDateKey(quote.lastUpdated, "America/New_York") !== date) return null;
  return date;
}

function isDailyNavStale(quote: Quote, now: number): boolean {
  const date = dailyNavDate(quote, now);
  if (!date) return true;
  const exchange = quote.listingExchangeName || quote.exchangeName;
  const today = zonedDateKey(now, "America/New_York");
  if (!today || !getPublishedUsEquitySession(exchange!, today) || date > today) return true;
  const sourceDay = Date.parse(`${date}T00:00:00Z`);
  for (let ahead = 1; ahead <= 10; ahead++) {
    const nextDate = new Date(sourceDay + ahead * 24 * 60 * 60_000).toISOString().slice(0, 10);
    const next = getPublishedUsEquitySession(exchange!, nextDate);
    if (!next) return true;
    if (next.kind === "session") return now >= next.close + NAV_PUBLICATION_ALLOWANCE_MS;
  }
  return true;
}

export function isExtendedHoursExchange(quote: Quote): boolean {
  return isUsListingExchange(quote.listingExchangeName || quote.exchangeName);
}

function isQuoteMissingActiveSessionPrice(quote: Quote, printed: number, now: number): boolean {
  if (!isExtendedHoursExchange(quote)) return false;
  const exchange = quote.listingExchangeName || quote.exchangeName;
  const activeSession = activeUsExtendedHoursSession(now, exchange);
  if (!activeSession) return false;
  // No after-hours trade yet: today's regular close is the current price.
  if (activeSession === "POST" && quote.postMarketPrice == null && isUsRegularCloseQuoteInPostSession(
    printed, exchange, quote.marketState, now,
  )) return false;
  if (quote.marketState !== activeSession) return true;
  if (activeSession === "POST") return quote.postMarketPrice == null;
  // No pre-market trade yet: the previous session's close is the current price.
  return quote.preMarketPrice == null && !isUsPriorSessionPremarketQuote(
    printed, exchange, quote.marketState, now,
  );
}

export function isQuoteStaleForCurrentSession(quote: Quote | null | undefined, now = Date.now()): boolean {
  if (!quote) return false;
  const midpoint = quote.overnightPriceKind === "mark";
  const printed = midpoint ? priceBookTime(quote) : quote.lastUpdated;
  if (printed == null || !hasValidQuoteObservationTime({ lastUpdated: printed }, now)) return true;
  if (quote.priceObservation != null) return quote.stale === true || isDailyNavStale(quote, now);
  // An option reported on its underlying's venue needs no equity pre- or post-market price.
  if (isSavedOptionQuote(quote)) return true;
  if (isVerifiedClosedOptionQuote(quote, now)) return false;
  if (quote.stale === true || isQuoteMissingActiveSessionPrice(quote, printed, now)) return true;

  // A tolerated future stamp belongs to the session in progress, not the next one.
  const timestamp = Math.min(printed, now);
  if (midpoint && isExtendedHoursExchange(quote)) {
    // Unlike a regular close, a book cannot carry over into the next
    // overnight session. Its New York trading date rolls at 20:00.
    const offset = 4 * 60 * 60_000;
    if (zonedDateKey(timestamp + offset, "America/New_York") !== zonedDateKey(now + offset, "America/New_York")) return true;
  }
  return isTimestampStaleForExchangeSession(timestamp, quote.listingExchangeName || quote.exchangeName, now, quote.marketState);
}

/** How far before its index's close a print may be and still be that close: the last minute's bar can precede it. */
const INDEX_CLOSE_TOLERANCE_MS = 5 * 60_000;
/** The longest an index's own day runs past its venue's bell on a full session (^VIX: 15 minutes). */
const INDEX_CLOSE_MAX_LAG_MS = 60 * 60_000;

interface ClosedQuoteEvidence { fetchedAt: number; asOf: number }

function readClosedQuote(session: unknown): ClosedQuoteEvidence | null {
  const closed = (session as { closedQuote?: { fetchedAt?: unknown; asOf?: unknown } } | null | undefined)?.closedQuote;
  return closed && typeof closed.fetchedAt === "number" && Number.isFinite(closed.fetchedAt)
    && typeof closed.asOf === "number" && Number.isFinite(closed.asOf) ? { fetchedAt: closed.fetchedAt, asOf: closed.asOf } : null;
}

function readWindows(session: unknown): Array<{ start: number; end: number }> {
  const { current, regular } = (session ?? {}) as { current?: unknown; regular?: unknown };
  return [...Array.isArray(regular) ? regular : [], current].flatMap((value) => {
    const { start, end } = (value ?? {}) as { start?: unknown; end?: unknown };
    return typeof start === "number" && typeof end === "number" && Number.isFinite(start) && Number.isFinite(end) && end > start
      ? [{ start, end }] : [];
  });
}

/**
 * How long past its venue's bell an index's own day ends, read off the
 * sessions its quote carries on days the venue's published calendar has a
 * session: ^VIX's end at 15:15 Chicago, 15 minutes after Cboe's equity close.
 * A window on a day the calendar has none (Thanksgiving, which ^VIX's source
 * lists all the same) or one running an hour or more past the bell (the
 * source's nominal 15:15 on an early close) says nothing. Zero when no day says.
 */
function indexCloseLagMs(windows: ReadonlyArray<{ start: number; end: number }>, venue: string, timeZone: string): number {
  const lags = windows.flatMap((window) => {
    const close = regularSessionCloseOn(venue, zonedDateKey(window.start, timeZone));
    const lag = close == null ? Number.NaN : window.end - close;
    return lag >= 0 && lag < INDEX_CLOSE_MAX_LAG_MS ? [lag] : [];
  });
  return lags.length > 0 ? Math.min(...lags) : 0;
}

/**
 * Whether an index quote's print is the verified close of the latest session
 * its venue's calendar required by `now`, whatever the session times its
 * source gave. On Sat 28 Nov 2026 ^VIX's 23.81 at 18:15 UTC was Friday's
 * close, Cboe's 12:15 Chicago early close, while its source still gave
 * Friday's session the full day's 15:15 end, so the service could not place
 * the print at a close and served it stale. On Sat 5 Dec 2026 it served
 * ^IXIC's Friday close stale too, its CLOSED answer read hours before, and
 * HSTECH's 16:08 Hong Kong close, which it carries no sessions for. Verified
 * when all hold:
 * - the source answered CLOSED, explicitly, for this very print, after the
 *   index closed (the service's `closedQuote`): no session has run since, so
 *   the answer stands until the next one, even if delayed display projects it
 *   as POST on the equity clock. A quote that carries no sessions
 *   of the index at all, on a venue outside the US, has its own explicit
 *   CLOSED for that answer; a US index's must come from its sessions;
 * - the print is from the venue's latest session to close (Cboe's calendar
 *   for its indices, NYSE's for the S&P's, HKEX's own hours for the Hang
 *   Seng's), at or after the time its index closes then: the bell (18:00 UTC
 *   that Friday), plus how long its own day runs past the bell on a full
 *   session (`indexCloseLagMs`), less five minutes for the last minute's bar;
 * - no session runs now, by that calendar or by the sessions the quote carries.
 * A print before the close, a stalled feed, a source that has not said
 * CLOSED, a yield index (on the bond market's days) and any venue without
 * known hours are never verified; the move and its previous close are
 * untouched.
 */
function isVerifiedIndexSessionClose(quote: Quote, now = Date.now()): boolean {
  return verifiedIndexCloseTime(quote, now) != null;
}

/** When the index's verified close (isVerifiedIndexSessionClose) was set: 18:15 UTC for ^VIX on Fri 27 Nov 2026. Null for any other print. */
export function verifiedIndexCloseTime(quote: Quote, now: number): number | null {
  if (!isIndexLevel(quote.instrumentType) || isYieldIndexSymbol(quote.symbol)) return null;
  if (!hasValidQuoteObservationTime(quote, now)) return null;
  const printed = quote.lastUpdated;
  const closed = readClosedQuote(quote.indexSession);
  const explicitClose = quote.marketState === "CLOSED" && quote.sessionConfidence === "explicit";
  const projectedPost = quote.marketState === "POST" && quote.sessionConfidence === "derived" && closed != null;
  if (!explicitClose && !projectedPost) return null;
  if (closed && (closed.asOf !== printed || closed.fetchedAt > now + quoteFutureToleranceMs())) return null;
  const venue = calendarVenue(quote);
  const usCalendar = !!getPublishedUsEquityCalendarYears(venue);
  // Sessions without a CLOSED answer confirm nothing; nor, for a US index, does a quote without sessions.
  if (!closed && (quote.indexSession != null || usCalendar)) return null;
  if (!usCalendar && (isUsListingExchange(venue) || !hasRegularCloseHour(venue))) return null;
  if (isRegularSessionTime(venue, now) !== false) return null;
  const latest = latestRegularSessionClose(venue, now);
  if (!latest || zonedDateKey(printed, latest.timeZone) !== latest.date || printed > now) return null;
  const windows = readWindows(quote.indexSession);
  if (windows.some((window) => window.start <= now && now < window.end)) return null;
  const lag = indexCloseLagMs(windows, venue, latest.timeZone);
  const closes = latest.close + lag;
  // A stale snapshot can carry the full day's bell even when the calendar closed early.
  // Reject that exact boundary (including the index's usual lag), preserving late publications.
  if (isPublishedUsEquityEarlyClose(venue, latest.date)) {
    const fullDay = latest.close + 3 * 60 * 60_000;
    if (printed === fullDay || printed === fullDay + lag) return null;
  }
  // An answer read before the index closed is a session's, not its close's.
  if (closed && closed.fetchedAt < closes) return null;
  return printed >= closes - INDEX_CLOSE_TOLERANCE_MS ? closes : null;
}

/**
 * An index quote's own sessions (readIndexSession), the day of a verified
 * close (isVerifiedIndexSessionClose) ending at that close, so a report reads
 * the print as the close: ^VIX's source ended Fri 27 Nov 2026 at the full
 * day's 15:15 Chicago, and its 12:15 close read as a feed that stopped early
 * (`last print`). The sessions as they are for any other quote.
 */
export function indexSessionToVerifiedClose(quote: Quote, now = Date.now()): QuoteIndexSession | null {
  const session = readIndexSession(quote.indexSession);
  const close = session ? verifiedIndexCloseTime(quote, now) : null;
  if (!session || close == null) return session;
  const printed = quote.lastUpdated;
  const toClose = (window: QuoteIndexSession["current"]) => (
    window.start <= printed && printed <= window.end && window.start < close && close < window.end ? { ...window, end: close } : window
  );
  return { ...session, current: toClose(session.current), regular: session.regular.map(toClose) };
}

/**
 * The quote without the service's stale flag when its print is a close the
 * service could not place: a verified index close (isVerifiedIndexSessionClose)
 * or a share's latest close on a venue the service states no session for
 * (isUnplacedVenueClose), which then reads CLOSED. Either is the session's own
 * close, which no later print can replace until the next session. Any other
 * quote as it is.
 */
export function withVerifiedIndexClose<Q extends Quote>(quote: Q, now = Date.now()): Q {
  if (quote.stale !== true) return quote;
  if (isVerifiedClosedOptionQuote(quote, now)) {
    const { stale: _stale, ...placed } = quote;
    return { ...placed, marketState: "CLOSED" } as Q;
  }
  if (isUnplacedVenueClose(quote, now)) {
    const { stale: _stale, ...placed } = quote;
    return { ...placed, marketState: "CLOSED" } as Q;
  }
  if (!isVerifiedIndexSessionClose(quote, now)) return quote;
  const { stale: _stale, ...verified } = quote;
  return verified as Q;
}

/**
 * Allowance past the 16:00 ET regular bell for delayed option closing prints
 * (such as broad index options trading until 16:15 ET or delayed closing quotes).
 */
const OPTION_CLOSE_GRACE_MS = 30 * 60_000;

function isUsOptionQuote(quote: Quote): boolean {
  const venue = canonicalExchange(quote.listingExchangeName || quote.exchangeName);
  if (venue === "OPTIONS" || venue === "OPR" || venue === "OPRA") return true;
  const isOccSymbol = parseOptionTicker(parsePublicTickerKey(quote.symbol).symbol) !== null;
  return isOccSymbol && (!venue || isUsListingExchange(venue) || quote.instrumentType?.toUpperCase() === "OPTION");
}

/** A saved option price stays stale even if its timestamp passes the venue's session checks. */
export function isSavedOptionQuote(quote: Quote): boolean {
  return savedCopyAt(quote) != null && (quote.instrumentType?.toUpperCase() === "OPTION" || isUsOptionQuote(quote));
}

/** Options need not trade every minute. Any print from the latest completed session
 * can be the close until the next options session opens. */
export function isVerifiedClosedOptionQuote(quote: Quote, now: number): boolean {
  if (savedCopyAt(quote) != null || !isUsOptionQuote(quote)) return false;
  if (quote.marketState != null && quote.marketState !== "CLOSED" && quote.marketState !== "POST" && quote.marketState !== "POSTPOST") return false;
  if (!hasValidQuoteObservationTime(quote, now) || quote.lastUpdated > now) return false;
  if (isRegularSessionTime("OPTIONS", now) !== false) return false;
  const latest = latestRegularSessionClose("OPTIONS", now);
  const open = latest ? latestRegularSessionOpen("OPTIONS", latest.close) : null;
  return latest != null && open != null
    && quote.lastUpdated >= open
    && quote.lastUpdated <= latest.close + OPTION_CLOSE_GRACE_MS;
}

/**
 * Whether a share's print the service served stale with no market state is
 * its venue's latest close by the venue's own hours: stamped on the day of the
 * latest regular session, at or after its closing price was set, with no
 * session running now. The service states a session only for venues it keeps
 * hours for; at 02:00 Lagos on Wed 2 Dec 2026 it served DANGCEM:NGX's Tue 1 Dec
 * 14:30 close stale, with none. Such a print reads as the close (CLOSED), as
 * any venue's does. A print before the close (a feed that stopped in the
 * session), a session since, a venue without known open and close hours, a US
 * listing (its extended sessions follow the close), an index, a future, a coin
 * and FX stay as served.
 */
function isUnplacedVenueClose(quote: Quote, now: number): boolean {
  if (quote.marketState || (quote.instrumentType !== "EQUITY" && quote.instrumentType !== "ETF")) return false;
  if (!hasValidQuoteObservationTime(quote, now) || quote.lastUpdated > now) return false;
  const venue = canonicalExchange(quote.listingExchangeName || quote.exchangeName);
  if (!venue || isAlwaysOpenExchange(venue) || isUsListingExchange(venue) || !hasRegularCloseHour(venue)) return false;
  if (isRegularSessionTime(venue, now) !== false) return false;
  const latest = latestRegularSessionClose(venue, now);
  return !!latest && zonedDateKey(quote.lastUpdated, latest.timeZone) === latest.date
    && quote.lastUpdated >= closingPriceTime(venue, latest.close);
}

/** Spot FX: its week is in `fx-market-hours`, not a session calendar. */
const FX_VENUE = "CCY";
/** Every venue with sessions has had one within this long; Spring Festival can close TWSE for twelve days. */
const LONGEST_SESSION_GAP_MS = 14 * 24 * 60 * 60_000;

/**
 * Whether a quote's last print is older than its venue's latest completed
 * regular session: a whole session traded since, so the state its source
 * reports says where the market is, not where this price is (a delisted
 * line read as OPEN). Only a quote already stale for its session can be;
 * the last session's close before the open, an after-hours print after it,
 * and round-the-clock venues and FX keep their state. A venue without a
 * calendar counts a print older than any venue goes between sessions.
 */
export function isQuoteBeforeLatestSession(quote: Quote | null | undefined, now = Date.now()): boolean {
  if (!quote || !isQuoteStaleForCurrentSession(quote, now)) return false;
  const venue = canonicalExchange(quote.listingExchangeName || quote.exchangeName);
  if (venue === FX_VENUE || isAlwaysOpenExchange(venue)) return false;
  const printed = quote.lastUpdated;
  if (!Number.isFinite(printed) || printed <= 0 || printed > now) return false;
  const latest = latestRegularSessionClose(venue, now);
  if (!latest) return now - printed > LONGEST_SESSION_GAP_MS;
  const open = latestRegularSessionOpen(venue, latest.close);
  return open != null ? printed < open : zonedDateKey(printed, latest.timeZone) < latest.date;
}

/**
 * How old a stale print is, as an order ticket and a quote with no prints
 * today say it: `45s old`, `12m old`, `10h 0m old`; `Age unknown` without a
 * time, or with one ahead of `now`.
 */
export function quoteAgeText(at: number | null | undefined, now = Date.now()): string {
  if (!at || !Number.isFinite(at) || at > now) return "Age unknown";
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  return seconds < 60 ? `${seconds}s old`
    : seconds < 3600 ? `${Math.floor(seconds / 60)}m old`
    : `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m old`;
}

const PRINT_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const PRINT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/**
 * When a stale quote last printed, while its venue's regular session is open
 * and nothing has printed in it. A stalled feed and a closure the calendar
 * does not know (TWSE's typhoon days) read alike, so a quote says only this.
 * Null for a quote that is current, a venue that is closed or without known
 * hours, and a print from today's session.
 */
/** The venue whose session hours and midday break `quote` follows (maps index publisher codes to their market). */
export function quoteCalendarVenue(quote: Quote): string {
  return indexSessionVenue(quote.symbol) ?? calendarVenue(quote);
}

function isFuturesQuote(quote: Quote): boolean {
  return classifyInstrumentType(quote.instrumentType) === "future"
    || kindFromListingSyntax(quote.symbol, quote.listingExchangeName || quote.exchangeName) === "future";
}

/** True when `quote`'s venue is currently inside its calendar midday break at `now`. */
export function isQuoteOnMiddayBreak(quote: Quote | null | undefined, now = Date.now()): boolean {
  if (!quote || isFuturesQuote(quote)) return false;
  const venue = quoteCalendarVenue(quote);
  if (!venue) return false;
  return activeMiddayBreak(venue, now) != null;
}

export function noPrintsTodaySince(quote: Quote | null | undefined, now = Date.now()): number | null {
  if (!quote || quote.delisting || !isQuoteStaleForDisplay(quote, now) || !hasValidQuoteObservationTime(quote, now)) return null;
  const venue = quoteCalendarVenue(quote);
  if (isRegularSessionTime(venue, now) !== true) return null;
  const open = latestRegularSessionOpen(venue, now);
  const printed = Math.min(quote.lastUpdated, now);
  return open != null && printed < open ? printed : null;
}

/** How long past a venue's open or afternoon reopen its delayed feed's first print may take, beyond the feed's own lag. */
const FIRST_DELAYED_PRINT_GRACE_MS = 5 * 60_000;

type DelayedSessionState =
  | { kind: "open" | "reopen"; open: number; expected: number; waiting: boolean }
  | { kind: "break"; waiting: true };

function delayedSessionWithoutPrint(quote: Quote | null | undefined, now: number): DelayedSessionState | null {
  if (quote?.dataSource !== "delayed" || quote.delisting || quote.nominalPrice || quote.dailyClose
    || quote.priceObservation != null || savedCopyAt(quote) != null || !hasValidQuoteObservationTime(quote, now)) return null;
  const venue = quoteCalendarVenue(quote);
  if (!venue || isUsListingExchange(venue) || getPublishedUsEquityCalendarYears(venue) != null) return null;
  const open = latestRegularSessionOpen(venue, now);
  const pause = isFuturesQuote(quote) ? null : middayBreakOn(venue, now);

  if (open != null) {
    const previous = latestRegularSessionClose(venue, now);
    if (previous && previous.close >= open) return null;
    if (quote.lastUpdated < open) {
      const expected = open + delayedFeedLagMs(venue, quote.symbol);
      if (now > expected + FIRST_DELAYED_PRINT_GRACE_MS) return { kind: "open", open, expected, waiting: false };
      const previousOpen = previous && latestRegularSessionOpen(venue, previous.close);
      return { kind: "open", open, expected, waiting: previousOpen != null && quote.lastUpdated >= previousOpen };
    }
    if (!pause) return null;
    if (now >= pause.start && now < pause.end) return { kind: "break", waiting: true };
    if (now < pause.end || quote.lastUpdated >= pause.end) return null;
    const expected = pause.end + delayedFeedLagMs(venue, quote.symbol);
    return { kind: "reopen", open: pause.end, expected, waiting: now <= expected + FIRST_DELAYED_PRINT_GRACE_MS };
  }

  // Venues with a calendar midday break whose open and close hours are not listed (BURSAMY, JAKARTA).
  if (!pause || now < pause.start || quote.lastUpdated >= pause.end) return null;
  if (zonedDateKey(quote.lastUpdated, pause.timeZone) !== zonedDateKey(pause.start, pause.timeZone)) return null;
  if (now < pause.end) return { kind: "break", waiting: true };
  const expected = pause.end + delayedFeedLagMs(venue, quote.symbol);
  return now <= expected + FIRST_DELAYED_PRINT_GRACE_MS
    ? { kind: "reopen", open: pause.end, expected, waiting: true }
    : null;
}

/**
 * A delayed quote still at the previous session's or pre-break print after a
 * non-US venue opens or reopens from lunch, before the first delayed print is overdue.
 */
export function awaitingFirstDelayedPrint(
  quote: Quote | null | undefined,
  now = Date.now(),
): { open: number; expected: number; afterBreak?: true } | null {
  const session = delayedSessionWithoutPrint(quote, now);
  if (!session || session.kind === "break" || !session.waiting) return null;
  return session.kind === "reopen"
    ? { open: session.open, expected: session.expected, afterBreak: true }
    : { open: session.open, expected: session.expected };
}

/** For presentation only: a prior close or pre-lunch print is expected during the break or delayed open, even if flagged stale. */
export function isQuoteStaleForDisplay(quote: Quote | null | undefined, now = Date.now()): boolean {
  const session = delayedSessionWithoutPrint(quote, now);
  return session ? !session.waiting : isQuoteStaleForCurrentSession(quote, now);
}

/** `no prints today since Thu 22 Oct 13:30 SGT (20h 50m old)` on the reader's clock, or null as noPrintsTodaySince. */
export function noPrintsTodayText(quote: Quote | null | undefined, now = Date.now()): string | null {
  const since = noPrintsTodaySince(quote, now);
  if (since == null) return null;
  return `no prints today since ${formatReaderMoment(since, now)} (${quoteAgeText(since, now)})`;
}

function parseUtcSessionDay(day: string | null | undefined): Date | null {
  const parsed = day ? new Date(`${day}T00:00:00Z`) : null;
  return parsed && Number.isFinite(parsed.getTime()) ? parsed : null;
}

function formatUtcShortDay(date: Date): string {
  return `${PRINT_WEEKDAYS[date.getUTCDay()]} ${date.getUTCDate()} ${PRINT_MONTHS[date.getUTCMonth()]}`;
}

function formatSessionLabel(session: string | null | undefined, suffix: string): string | null {
  const day = parseUtcSessionDay(session);
  return day ? `${formatUtcDayTime({ time: day.getTime(), dateOnly: true })} ${suffix}` : null;
}

/**
 * What a quote nothing traded on says beside its price (Quote.nominalPrice):
 * "no trades since Thu 29 Oct, nominal price", or "no recent trades, nominal
 * price" when its bars reach back to no trade. In the regular session too,
 * until it trades. Null for any other quote.
 */
export function nominalPriceText(quote: Pick<Quote, "nominalPrice"> | null | undefined): string | null {
  const nominal = quote?.nominalPrice;
  if (!nominal) return null;
  const traded = parseUtcSessionDay(nominal.lastTraded);
  return traded ? `no trades since ${formatUtcShortDay(traded)}, nominal price` : "no recent trades, nominal price";
}

/**
 * When a nominal price is from, as an Updated cell names it: "6 Nov close", the venue session whose nominal close it
 * is (Quote.nominalPrice), not the last print, which can be days older. Null for any other quote.
 */
export function nominalSessionLabel(quote: Pick<Quote, "nominalPrice"> | null | undefined): string | null {
  return formatSessionLabel(quote?.nominalPrice?.session, "close");
}

/**
 * What a quote with no live price says beside it (Quote.dailyClose): "no live
 * quote, daily close of Wed 11 Nov". Null for any other quote.
 */
export function dailyCloseText(quote: Pick<Quote, "dailyClose"> | null | undefined): string | null {
  const day = parseUtcSessionDay(quote?.dailyClose?.session);
  return day ? `no live quote, daily close of ${formatUtcShortDay(day)}` : null;
}

/** When a daily close is from, as an Updated cell names it: "11 Nov daily close" (Quote.dailyClose). Null for any other quote. */
export function dailyCloseSessionLabel(quote: Pick<Quote, "dailyClose"> | null | undefined): string | null {
  return formatSessionLabel(quote?.dailyClose?.session, "daily close");
}

/**
 * Whether a quote's market could have printed between `since` and `now`, so
 * a feed that stopped carrying it then has left it behind. The window is
 * read as the quote's feed shows it: a delayed quote's moves `delayedFeedLagMs`
 * late, so a session's last delayed prints come after its close and its first
 * after its open. A US listing trades from its 04:00 pre-market through after
 * hours on the published session days; an index follows its venue's
 * calendar, or the sessions it carries (`indexSession`) when its venue has
 * none; another venue its regular sessions. A venue without known hours goes
 * by the session its source last reported: the regular session, or none
 * reported, counts as trading. Round-the-clock venues always trade, and a
 * listing that no longer trades never does. False means the last price is
 * still the market's current one: US prices at 07:00 UTC on a weekday.
 */
export function couldQuoteHavePrintedSince(quote: Quote, since: number, now = Date.now()): boolean {
  if (quote.delisting) return false;
  if (!Number.isFinite(since) || !Number.isFinite(now)) return true;
  const venue = indexSessionVenue(quote.symbol) ?? canonicalExchange(quote.listingExchangeName || quote.exchangeName);
  if (isAlwaysOpenExchange(venue)) return true;
  const lag = quote.dataSource === "delayed" ? delayedFeedLagMs(venue, quote.symbol) : 0;
  const from = Math.min(since, now) - lag;
  const to = now - lag;

  if (isUsListingExchange(venue)) {
    const latest = latestRegularSessionClose(venue, to);
    // That session's after-hours, to its published late close (17:00 New York after an early close).
    const lateClose = latest ? usLateSessionCloseOn(venue, latest.date) : null;
    if (lateClose != null && lateClose > from) return true;
    // The next session's pre-market has opened.
    const next = nextRegularSessionOpen(venue, latest?.close ?? to);
    const preMarket = next ? preMarketOpenOn(venue, next.date) : null;
    return preMarket != null && preMarket <= to;
  }

  const inSession = isRegularSessionTime(venue, to);
  if (inSession !== null) {
    if (inSession) return true;
    const latest = latestRegularSessionClose(venue, to);
    return !!latest && latest.close > from;
  }

  const index = readIndexSession(quote.indexSession);
  if (index) return [...index.regular, index.current].some((session) => session.start <= to && session.end > from);

  return quote.marketState == null || quote.marketState === "REGULAR";
}

export function hasFreshQuoteForCurrentSession(
  quotes: Iterable<Quote | null | undefined>,
  now = Date.now(),
): boolean {
  for (const quote of quotes) {
    if (quote && !isQuoteStaleForCurrentSession(quote, now)) {
      return true;
    }
  }
  return false;
}
