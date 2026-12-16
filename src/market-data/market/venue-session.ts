import type { Quote } from "../../types/financials";
import { canonicalExchange, isUsListingExchange } from "../../utils/exchanges";
import { zonedDateKey } from "../../utils/zoned-date-time";
import {
  hasPublishedSessionCalendar,
  isAlwaysOpenExchange,
  isRegularSessionTime,
  isTradingWeekday,
  isVenueTradingDay,
  latestRegularSessionClose,
  middayBreakOn,
  nextRegularSessionOpen,
  regularSessionCloseOn,
  sessionCalendarTimeZone,
  usLateSessionCloseOn,
} from "./freshness";

/**
 * Where a venue's trading day stands: in its regular session, paused for lunch, in pre-market or
 * after-hours trading, closed for the night or a weekend, or closed on a weekday for a published holiday.
 */
export type VenueSessionPhase = "open" | "lunch" | "pre-market" | "after-hours" | "closed" | "holiday";

export interface VenueSessionNow {
  phase: VenueSessionPhase;
  /** The venue's own zone, which its hours are read in. */
  timeZone: string;
  /** When the current session ends, if known. */
  closesAt?: number;
  /** Otherwise: when the regular session opens next, or the afternoon session after a lunch break. */
  opensAt?: number;
  /** The next opening is for fixed-price trading, not the regular session. */
  fixedPriceOpens?: true;
}

/** The US pre-market opens at 04:00 New York, five and a half hours before the regular open. */
const US_PRE_MARKET_MS = 5.5 * 60 * 60_000;

/** CNY equities and ETFs, not B shares, indexes, or an unidentified listing. */
export function hasCnFixedPriceTrading(quote: Pick<Quote, "currency" | "instrumentType"> | null | undefined, exchange: string | undefined): boolean {
  const venue = canonicalExchange(exchange);
  return (venue === "SSE" || venue === "SZSE") && quote?.currency === "CNY"
    && (quote.instrumentType === "EQUITY" || quote.instrumentType === "ETF");
}

/** The 2026 expanded SSE/SZSE session: 15:05–15:30 local, at the regular close's price. */
// https://www.sse.com.cn/lawandrules/sselawsrules2025/stocks/exchange/c/c_20260424_10816482.shtml
// https://www.szse.cn/marketServices/technicalservice/notice/t20260424_620199.html
export function cnFixedPriceSession(exchange: string, last: { date: string; close?: number } | null | undefined): { open: number; close: number } | null {
  if ((exchange !== "SSE" && exchange !== "SZSE") || last?.close == null || last.date < "2026-07-06"
    || !hasPublishedSessionCalendar(exchange, last.date)) return null;
  return { open: last.close + 5 * 60_000, close: last.close + 30 * 60_000 };
}

/** Outside mainland calendar coverage, only a current print can substantiate a reported open. */
export function mainlandFeedPhase(
  venue: string, now: number, state?: string, printedAt?: number, stale?: boolean,
): "closed" | "open" | null {
  if (isRegularSessionTime(venue, now) === false) return "closed";
  if (stale) return null;
  if (state === "CLOSED" || state === "PREPRE" || state === "POSTPOST") return "closed";
  if (state !== "REGULAR" || printedAt == null || !Number.isFinite(printedAt) || printedAt > now) return null;
  const zone = sessionCalendarTimeZone(venue);
  return zone && zonedDateKey(printedAt, zone) === zonedDateKey(now, zone) ? "open" : null;
}

/**
 * A venue's session at `now`, from its own hours and published calendar (`freshness`): its regular
 * open and close, its midday break and half days, and its weekend and holidays. Callers reporting
 * the market itself or an eligible listing opt in to the Shanghai/Shenzhen fixed-price session.
 */
export function venueSessionNow(exchange: string | undefined, now: number, cnFixedPriceTrading = false): VenueSessionNow | null {
  const venue = canonicalExchange(exchange);
  if (!venue || isAlwaysOpenExchange(venue) || !Number.isFinite(now)) return null;
  const next = nextRegularSessionOpen(venue, now);
  // The last covered day still has a close even when the next open is unknown.
  const timeZone = next?.timeZone ?? (venue === "SSE" || venue === "SZSE" ? sessionCalendarTimeZone(venue) : null);
  if (!timeZone) return null;
  const today = zonedDateKey(now, timeZone);
  if (!hasPublishedSessionCalendar(venue, today)) return null;
  if (isRegularSessionTime(venue, now)) {
    const pause = middayBreakOn(venue, now);
    if (pause && now >= pause.start && now < pause.end) return { phase: "lunch", timeZone, opensAt: pause.end };
    const closesAt = regularSessionCloseOn(venue, today);
    return { phase: "open", timeZone, ...(closesAt != null && closesAt > now ? { closesAt } : {}) };
  }
  // The walk to the next open never spans more than two years, so both ends published covers every day between.
  const opening = next && hasPublishedSessionCalendar(venue, next.date) ? { opensAt: next.open } : {};
  if (!isVenueTradingDay(venue, today)) {
    const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
    return { phase: isTradingWeekday(venue, weekday) ? "holiday" : "closed", timeZone, ...opening };
  }
  if (cnFixedPriceTrading && (venue === "SSE" || venue === "SZSE")) {
    const fixed = cnFixedPriceSession(venue, latestRegularSessionClose(venue, now));
    if (fixed && now < fixed.close) {
      if (now < fixed.open) return { phase: "closed", timeZone, opensAt: fixed.open, fixedPriceOpens: true };
      return { phase: "after-hours", timeZone, closesAt: fixed.close };
    }
  }
  if (isUsListingExchange(venue)) {
    if (next?.date === today && now >= next.open - US_PRE_MARKET_MS) return { phase: "pre-market", timeZone, ...opening };
    const closed = regularSessionCloseOn(venue, today);
    const late = usLateSessionCloseOn(venue, today);
    if (closed != null && late != null && now >= closed && now < late) return { phase: "after-hours", timeZone, ...opening };
  }
  return { phase: "closed", timeZone, ...opening };
}

/**
 * The trading day a list of one market's shares taken at `at` shows, while
 * that market is shut (`now` closed, a holiday or a US pre-market): the
 * latest regular session that had closed by then, by its local date. MOST's
 * Most Active list read on Saturday is Friday's session, not Saturday 14:53.
 * Null while the market trades (its regular session or after-hours), for a
 * list taken during a regular session (that session so far, however old),
 * and for a venue whose calendar the app does not know.
 */
export function shownSessionDay(exchange: string, at: number, now: number): string | null {
  const phase = venueSessionNow(exchange, now)?.phase;
  if (phase !== "closed" && phase !== "holiday" && phase !== "pre-market") return null;
  const venue = canonicalExchange(exchange);
  if (!Number.isFinite(at) || isRegularSessionTime(venue, at)) return null;
  return latestRegularSessionClose(venue, at)?.date ?? null;
}
