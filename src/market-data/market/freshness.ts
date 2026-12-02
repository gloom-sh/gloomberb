import type { MarketState, Quote, QuoteIndexSession } from "../../types/financials";
import { canonicalExchange, EXCHANGE_TIME_ZONES, isUsListingExchange, isUsOtcVenue } from "../../utils/exchanges";
import { hasPublishedApacCalendar, isPublishedApacClosure, publishedApacEarlyClose } from "../published-apac-sessions";
import { hasPublishedCnCalendar, isPublishedCnClosure } from "../published-cn-sessions";
import { hasPublishedFuturesCalendar, isPublishedFuturesClosure, isPublishedFuturesVenue } from "../published-futures-sessions";
import { hasPublishedJpxCalendar, isPublishedJpxClosure } from "../published-jpx-sessions";
import { hasPublishedNseCalendar, isPublishedNseClosure, publishedNseSpecialSession } from "../published-nse-sessions";
import { getPublishedUsEquityCalendarDay, getPublishedUsEquityCalendarYears, getPublishedUsEquitySession, usEquityLateClose } from "../published-us-sessions";
import { quoteFutureToleranceMs } from "../quotes/clock";
import { zonedDateKey, zonedDateTimeParts, zonedWallClockToUtcMs } from "../../utils/zoned-date-time";
import { isPerpetualExchange, PERPETUAL_EXCHANGES } from "../../tickers/perpetual-listing";
import { futuresRootVenue } from "../../utils/futures-generic";

const ALWAYS_OPEN_EXCHANGES = new Set(["CCC", ...PERPETUAL_EXCHANGES]);

/** Spot crypto and perpetual futures venues have no equity open or close. */
export function isAlwaysOpenExchange(exchange: string | undefined): boolean {
  return ALWAYS_OPEN_EXCHANGES.has(canonicalExchange(exchange));
}
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const OVERNIGHT_CLOSE_MAX_AGE_MS = 20 * 60 * 60 * 1000;
const ALWAYS_OPEN_MAX_AGE_MS = 2 * 60 * 60 * 1000;
// Spring Festival can put the previous session twelve calendar days back
// (TWSE, February 2026).
const SESSION_LOOKBACK_DAYS = 14;
const REGULAR_OPEN_MINUTES: Record<string, number> = {
  NASDAQ: 9 * 60 + 30,
  NYSE: 9 * 60 + 30,
  ARCA: 9 * 60 + 30,
  AMEX: 9 * 60 + 30,
  BATS: 9 * 60 + 30,
  TSX: 9 * 60 + 30,
  TSXV: 9 * 60 + 30,
  CSE: 9 * 60 + 30,
  FWB2: 8 * 60,
  // Continuous trading opens at 09:00 Berlin time, after the opening auction; before it is pre-trading.
  XETRA: 9 * 60,
  LSE: 8 * 60,
  EPA: 9 * 60,
  AMS: 9 * 60,
  BRU: 9 * 60,
  LIS: 8 * 60,
  BIT: 9 * 60,
  SFB: 9 * 60,
  HEL: 10 * 60,
  CPH: 9 * 60,
  JPX: 9 * 60,
  HKEX: 9 * 60 + 30,
  TWSE: 9 * 60,
  NSE: 9 * 60 + 15,
  // Continuous trading opens, as each venue publishes them, for the venues
  // whose closes are listed below.
  FWB: 8 * 60,
  SWX: 9 * 60,
  VIE: 9 * 60,
  WBDM: 9 * 60,
  OSL: 9 * 60,
  ICEX: 9 * 60 + 30,
  WSE: 9 * 60,
  PSE: 9 * 60,
  TPEX: 9 * 60,
  BSE: 9 * 60 + 15,
  ASX: 10 * 60,
  SGX: 9 * 60,
  KRX: 9 * 60,
  KOSDAQ: 9 * 60,
  NZX: 10 * 60,
  SSE: 9 * 60 + 30,
  SZSE: 9 * 60 + 30,
  BMV: 8 * 60 + 30,
  B3: 10 * 60,
  BYMA: 11 * 60,
  JSE: 9 * 60,
  // The opening auction ends at 10:00 and the feed stamps its first bar 09:59.
  TASE: 9 * 60 + 59,
  TADAWUL: 10 * 60,
  QE: 9 * 60 + 30,
  BHB: 9 * 60 + 30,
  DFM: 10 * 60,
  MSX: 10 * 60,
  KUWAIT: 9 * 60,
  EGX: 10 * 60,
  // Borsa Istanbul's continuous trading opens at 10:00, after the opening auction.
  BIST: 10 * 60,
  // The Nigerian Exchange's continuous trading opens at 10:00 Lagos time, after the 09:30 pre-open.
  NGX: 10 * 60,
};
// Local regular close with the closing auction, rounded up. A close taken too
// early would let a copy fetched during the auction pass as final.
const REGULAR_CLOSE_MINUTES: Record<string, number> = {
  NASDAQ: 16 * 60, NYSE: 16 * 60, ARCA: 16 * 60, AMEX: 16 * 60, BATS: 16 * 60,
  TSX: 16 * 60, TSXV: 16 * 60, CSE: 16 * 60,
  FWB: 22 * 60, FWB2: 22 * 60, XETRA: 17 * 60 + 40, SWX: 17 * 60 + 40, VIE: 17 * 60 + 40,
  LSE: 16 * 60 + 40, EPA: 17 * 60 + 40, AMS: 17 * 60 + 40, BRU: 17 * 60 + 40, LIS: 17 * 60 + 40,
  BIT: 17 * 60 + 45, SFB: 17 * 60 + 40, HEL: 18 * 60 + 40, CPH: 17 * 60 + 10, OSL: 16 * 60 + 30,
  ICEX: 15 * 60 + 40, WSE: 17 * 60 + 10, PSE: 16 * 60 + 30,
  JPX: 15 * 60 + 30, HKEX: 16 * 60 + 10, TWSE: 14 * 60 + 30, TPEX: 14 * 60 + 30,
  NSE: 16 * 60, BSE: 16 * 60, ASX: 16 * 60 + 15, SGX: 17 * 60 + 20, KRX: 16 * 60, KOSDAQ: 16 * 60,
  NZX: 17 * 60, SSE: 15 * 60 + 30, SZSE: 15 * 60 + 30,
  // The Vienna MTF's ETPs and notes trade in continuous auctions to 17:30, with no closing auction.
  WBDM: 17 * 60 + 30,
  BMV: 15 * 60 + 10, B3: 18 * 60 + 30, BYMA: 17 * 60 + 10, JSE: 17 * 60 + 15,
  // Monday to Thursday: trading at last ends 17:30, after the closing auction.
  // Not later: a complete 5-minute copy ends with its 17:09 bar, which must
  // reach the close less the half hour a history copy may lag.
  TASE: 17 * 60 + 30,
  // Continuous trading to 15:00, the closing auction to 15:10 and trading at
  // last to 15:20. A complete 5-minute copy ends with its 14:55 bar.
  TADAWUL: 15 * 60 + 20,
  // Continuous trading to 13:00, the closing auction to 13:10 and trading at
  // last to 13:15. A complete 5-minute copy ends with its 13:05 or 13:10 bar.
  QE: 13 * 60 + 15,
  // Bahrain Bourse trades continuously to 13:00, with no closing auction.
  BHB: 13 * 60,
  // Continuous trading to 14:45, the closing auction to 14:55 and trading at
  // the close to 15:00. A complete 5-minute copy ends with its 14:55 bar.
  DFM: 15 * 60,
  // The Muscat Stock Exchange since 1 Jun 2026: continuous trading to 14:45,
  // the closing auction to 14:55 and trade at last to 15:00. A complete
  // 5-minute copy ends with its 14:55 bar.
  MSX: 15 * 60,
  // Boursa Kuwait: continuous trading to 13:00, the closing auction to 13:10
  // and trade at last to 13:15. Not later than the auction's end: a complete
  // 5-minute copy ends with its 12:40 bar (the source still closes its
  // period at 12:45), which must reach the close less the half hour a
  // history copy may lag.
  KUWAIT: 13 * 60 + 10,
  // The Egyptian Exchange: continuous trading to 14:15, the closing auction
  // to 14:25 and trading at the close to 14:30.
  EGX: 14 * 60 + 25,
  // Borsa Istanbul: continuous trading to 18:00, then the closing auction and trading at the close to 18:10.
  BIST: 18 * 60 + 10,
  // The Nigerian Exchange: continuous trading to 14:30, its close set from the session's trades.
  NGX: 14 * 60 + 30,
};
// How long before its calendar's close (REGULAR_CLOSE_MINUTES, rounded up and
// running through any trading at the close, or the after-hours session the
// calendar keeps) a venue's closing price is set: the end of its closing
// auction, or of regular trading where the calendar runs on (TWSE's close is
// 13:30, its calendar 14:30 for after-hours fixed-price trading). A venue not
// listed sets its close at the calendar's. Rounded early, never late: a print
// is only called the close from this time on (closingPriceTime).
const CLOSING_PRICE_LEAD_MINUTES: Record<string, number> = {
  // The closing auctions: Xetra, Vienna, Euronext and London to 17:35 (16:35), SIX and Milan to 17:30 and 17:35,
  // Nasdaq Stockholm and Helsinki to 17:30 and 18:30, Copenhagen to 17:00, Oslo to 16:25, Iceland to 15:35, Warsaw to 17:00.
  XETRA: 5, VIE: 5, EPA: 5, AMS: 5, BRU: 5, LIS: 5, LSE: 5, SWX: 10, BIT: 10,
  SFB: 10, HEL: 10, CPH: 10, OSL: 5, ICEX: 5, WSE: 10, PSE: 5,
  // Hong Kong's auction ends at random from 16:08, Sydney's from 16:10, Singapore's at 17:06, Wellington's by 16:50.
  HKEX: 2, ASX: 5, SGX: 15, NZX: 10,
  // Regular trading ends 13:30 in Taipei, 15:30 in Mumbai and Seoul and 15:00 in Shanghai and Shenzhen;
  // the calendars run on through after-hours or closing-price sessions.
  TWSE: 60, TPEX: 60, NSE: 30, BSE: 30, KRX: 30, KOSDAQ: 30, SSE: 30, SZSE: 30,
  // Mexico, Buenos Aires and Johannesburg close at 15:00, 17:00 and 17:00; B3's close is 17:00 or 18:00 with New
  // York's clocks, and the earlier is taken.
  BMV: 10, BYMA: 10, JSE: 15, B3: 90,
  // The Gulf and Tel Aviv: the closing auction's end, before trading at last.
  TASE: 6, TADAWUL: 10, QE: 5, DFM: 5, MSX: 5, BIST: 5,
};

/**
 * When a venue's closing price was set for the session its calendar closes at
 * `close` (latestRegularSessionClose's): the closing auction's end or the end
 * of regular trading, before any trading at the close or after-hours session
 * the calendar runs through (CLOSING_PRICE_LEAD_MINUTES).
 */
export function closingPriceTime(exchange: string | undefined, close: number): number {
  return close - (CLOSING_PRICE_LEAD_MINUTES[canonicalExchange(exchange)] ?? 0) * 60_000;
}
// Venues whose week is not Monday to Friday, as their days off (0 is Sunday).
// Tadawul, Qatar, Boursa Kuwait and the Egyptian Exchange trade Sunday to
// Thursday. Dubai's DFM has traded Monday to Friday since 2022, like the
// venues not listed here.
const WEEKEND_DAYS: Record<string, readonly number[]> = {
  TADAWUL: [5, 6],
  // Bahrain Bourse trades Sunday to Thursday.
  BHB: [5, 6],
  QE: [5, 6],
  // The Muscat Stock Exchange trades Sunday to Thursday.
  MSX: [5, 6],
  KUWAIT: [5, 6],
  EGX: [5, 6],
};
const DEFAULT_WEEKEND_DAYS: readonly number[] = [0, 6];
// History only: venues whose chart source files their bars on another week,
// as its days off. The chart source still files DFM Sunday to Thursday, the
// week Dubai traded until 2022, and has no Friday bars, so DFM history ends
// with Thursday's session from Friday until Monday's opens.
const HISTORY_SOURCE_WEEKEND_DAYS: Record<string, readonly number[]> = {
  DFM: [5, 6],
};

/**
 * For history only, the days off of the sessions a venue's chart source has
 * bars for, where its week differs from the venue's: the days both weeks
 * trade (DFM Monday to Thursday, since Dubai does not trade the source's
 * Sundays). Undefined for every other venue. Quotes and the calendar keep the
 * venue's own week.
 */
export function historySourceWeekendDays(exchange: string | undefined): readonly number[] | undefined {
  const canonical = canonicalExchange(exchange);
  const source = HISTORY_SOURCE_WEEKEND_DAYS[canonical];
  return source && [...new Set([...(WEEKEND_DAYS[canonical] ?? DEFAULT_WEEKEND_DAYS), ...source])];
}
// Venues whose regular session ends earlier on one weekday every week, as
// local minutes by weekday (0 is Sunday); the other days close as above. TASE
// has traded Monday to Friday since January 2026, and on Fridays trading at
// last ends 13:50 (closing auction 13:44 to 13:45). A complete 5-minute copy
// ends with its 13:29 bar. Holidays and the shortened days around Sukkot and
// Pesach are not weekly and are not listed.
const WEEKDAY_CLOSE_MINUTES: Record<string, Partial<Record<number, number>>> = {
  TASE: { 5: 13 * 60 + 50 },
};
// Venues that pause at midday, as local minutes [start, end), with a zone for
// those the session tables above do not cover. Jakarta pauses longer on Fridays.
const MIDDAY_BREAKS: Record<string, {
  timeZone?: string;
  weekdays: readonly [number, number];
  friday?: readonly [number, number];
}> = {
  HKEX: { weekdays: [12 * 60, 13 * 60] },
  SGX: { weekdays: [12 * 60, 13 * 60] },
  SSE: { weekdays: [11 * 60 + 30, 13 * 60] },
  SZSE: { weekdays: [11 * 60 + 30, 13 * 60] },
  JPX: { weekdays: [11 * 60 + 30, 12 * 60 + 30] },
  BURSAMY: { timeZone: "Asia/Kuala_Lumpur", weekdays: [12 * 60 + 30, 14 * 60 + 30] },
  JAKARTA: { timeZone: "Asia/Jakarta", weekdays: [12 * 60, 13 * 60 + 30], friday: [11 * 60 + 30, 14 * 60] },
};
// A morning print this close to the break is its last one, and afternoon
// prints are due this long after the feed's lag has passed the reopening.
const MIDDAY_BREAK_MARGIN_MS = 5 * 60_000;
// How far the delayed feed runs behind each venue's trades.
const DELAYED_FEED_LAG_MS = 15 * 60_000;
const SLOWER_DELAYED_FEED_LAG_MS = 20 * 60_000;
// ICE Futures U.S. (NYB) trades reach the delayed feed twenty minutes late, as Gloom Cloud holds them.
const SLOWER_DELAYED_FEEDS = new Set(["ASX", "KRX", "KOSDAQ", "TWSE", "TPEX", "SGX", "NZX", "NYB"]);
// CME Group's futures venues (CME, CBOT, NYMEX, COMEX) are held ten minutes, as Gloom Cloud holds them: their quotes
// read on 1 December 2026 were 10.0 to 11.3 minutes behind.
const FASTER_DELAYED_FEED_LAG_MS = 10 * 60_000;
const FASTER_DELAYED_FEEDS = new Set(["CME", "CBT", "NYM", "CMX"]);
const exchangeLocalTimeFormatters = new Map<string, Intl.DateTimeFormat>();

type UsSessionState = Exclude<MarketState, never>;

// Every streamed tick asks for local dates and session states, and each
// Intl.DateTimeFormat call costs microseconds. Their inputs only matter to the
// minute (sessions and dates change on whole minutes), so answers are reused
// per minute and zone; the caches stay small across a day of streaming.
const MINUTE_CACHE_LIMIT = 4096;
const localDateCache = new Map<string, string | null>();
const localMinuteCache = new Map<string, number | null>();
const usSessionCache = new Map<string, UsSessionState>();
const usLatestOpenCache = new Map<string, number | null>();

function perMinute<K, V>(cache: Map<K, V>, key: K, compute: () => V): V {
  const cached = cache.get(key);
  if (cached !== undefined || cache.has(key)) return cached as V;
  const value = compute();
  if (cache.size >= MINUTE_CACHE_LIMIT) cache.clear();
  cache.set(key, value);
  return value;
}

function getExchangeLocalTimeFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = exchangeLocalTimeFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    exchangeLocalTimeFormatters.set(timeZone, formatter);
  }
  return formatter;
}

function exchangeLocalDate(exchange: string, timestampMs: number): string | null {
  const timeZone = isUsOtcVenue(exchange) ? "America/New_York" : EXCHANGE_TIME_ZONES[canonicalExchange(exchange)];
  if (!timeZone) return null;
  const minute = Math.floor(timestampMs / 60_000);
  return perMinute(localDateCache, `${timeZone}:${minute}`, () => zonedDateKey(minute * 60_000, timeZone));
}

function exchangeLocalMinuteOfDay(exchange: string, timestampMs: number): number | null {
  const timeZone = EXCHANGE_TIME_ZONES[canonicalExchange(exchange)];
  if (!timeZone) return null;
  const minute = Math.floor(timestampMs / 60_000);
  return perMinute(localMinuteCache, `${timeZone}:${minute}`, () => formatExchangeLocalMinuteOfDay(timeZone, minute * 60_000));
}

function formatExchangeLocalMinuteOfDay(timeZone: string, timestampMs: number): number | null {
  const parts = getExchangeLocalTimeFormatter(timeZone).formatToParts(new Date(timestampMs));
  const hour = Number(parts.find((part) => part.type === "hour")?.value);
  const minute = Number(parts.find((part) => part.type === "minute")?.value);
  return Number.isFinite(hour) && Number.isFinite(minute) ? hour * 60 + minute : null;
}

function isBeforeKnownRegularOpen(exchange: string, timestampMs: number): boolean {
  const canonical = canonicalExchange(exchange);
  const date = exchangeLocalDate(canonical, timestampMs);
  const openMinute = (date ? publishedSpecialSession(canonical, date)?.open : undefined) ?? REGULAR_OPEN_MINUTES[canonical];
  const localMinute = exchangeLocalMinuteOfDay(canonical, timestampMs);
  return openMinute != null && localMinute != null && localMinute < openMinute;
}

function isoLocalDateToUtcDay(date: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null;

  return Math.floor(Date.UTC(year, month - 1, day) / MS_PER_DAY);
}

function isPublishedClosure(exchange: string, date: string): boolean {
  if (exchange === "JPX") return isPublishedJpxClosure(date);
  if (exchange === "NSE" || exchange === "BSE") return isPublishedNseClosure(date);
  if (exchange === "SSE" || exchange === "SZSE") return isPublishedCnClosure(date);
  if (isPublishedApacClosure(exchange, date) || isPublishedFuturesClosure(exchange, date)) return true;
  return getPublishedUsEquityCalendarDay(exchange, date) === "closed";
}

/** A published special session on a day the venue is otherwise shut (NSE's and BSE's Sunday Muhurat session), with its local hours. */
function publishedSpecialSession(exchange: string, date: string): { open: number; close: number } | undefined {
  return exchange === "NSE" || exchange === "BSE" ? publishedNseSpecialSession(date) : undefined;
}

/** Whether `weekday` (0 is Sunday) is in the venue's trading week. */
export function isTradingWeekday(exchange: string, weekday: number, weekendDays?: readonly number[]): boolean {
  return !(weekendDays ?? WEEKEND_DAYS[exchange] ?? DEFAULT_WEEKEND_DAYS).includes(weekday);
}

/**
 * Whether the venue trades on its local `date` (YYYY-MM-DD): a day of its
 * trading week that is not a published closure. A venue without published
 * closures counts every day of its trading week; an unknown venue Monday to
 * Friday.
 */
export function isVenueTradingDay(exchange: string | undefined, date: string): boolean {
  return isLocalTradingDay(canonicalExchange(exchange), date);
}

/**
 * The venue's session a local `date` belongs to: the date itself when the
 * venue trades on it (isVenueTradingDay), otherwise the latest trading day
 * before it, as a print stamped on a Saturday or a holiday follows the last
 * session and opens none of its own. Null for round-the-clock venues and when
 * no trading day falls within the lookback.
 */
export function venueSessionOnOrBefore(exchange: string | undefined, date: string): string | null {
  const canonical = canonicalExchange(exchange);
  const day = isoLocalDateToUtcDay(date);
  if (day == null || ALWAYS_OPEN_EXCHANGES.has(canonical)) return null;
  for (let offset = 0; offset <= SESSION_LOOKBACK_DAYS; offset++) {
    const iso = new Date((day - offset) * MS_PER_DAY).toISOString().slice(0, 10);
    if (isLocalTradingDay(canonical, iso)) return iso;
  }
  return null;
}

/** `weekendDays` replaces the venue's days off (historySourceWeekendDays). */
function isLocalTradingDay(exchange: string, date: string, weekendDays?: readonly number[]): boolean {
  if (publishedSpecialSession(exchange, date)) return true;
  const weekday = localWeekday(date);
  return weekday != null && isTradingWeekday(exchange, weekday, weekendDays) && !isPublishedClosure(exchange, date);
}

/** A published equity closure, not a weekend, shortened session or futures trade-date holiday. */
export function isPublishedEquityHoliday(exchange: string | undefined, now: number, weekendDays?: readonly number[]): boolean {
  const venue = canonicalExchange(exchange);
  if (isPublishedFuturesVenue(venue)) return false;
  const date = exchangeLocalDate(venue, now);
  const weekday = date ? localWeekday(date) : null;
  return date != null && weekday != null && isTradingWeekday(venue, weekday, weekendDays)
    && isPublishedClosure(venue, date) && !publishedSpecialSession(venue, date);
}

/** Days of the venue's trading week in (earlier, later], less published closures for venues with a calendar. */
function localTradingDaysBetween(
  exchange: string,
  earlierDate: string,
  laterDate: string,
  weekendDays?: readonly number[],
): number {
  const earlierDay = isoLocalDateToUtcDay(earlierDate);
  const laterDay = isoLocalDateToUtcDay(laterDate);
  if (earlierDay == null || laterDay == null || laterDay <= earlierDay) return 0;

  let sessions = 0;
  for (let day = earlierDay + 1; day <= laterDay; day += 1) {
    if (isLocalTradingDay(exchange, new Date(day * MS_PER_DAY).toISOString().slice(0, 10), weekendDays)) sessions += 1;
  }
  return sessions;
}

function localWeekday(date: string): number | null {
  const day = isoLocalDateToUtcDay(date);
  return day == null ? null : new Date(day * MS_PER_DAY).getUTCDay();
}

/** The local close of the venue's regular session on `date`, in minutes of the day, a published half day's included. */
function regularCloseMinutes(exchange: string, date: string): number | undefined {
  const special = publishedSpecialSession(exchange, date);
  if (special) return special.close;
  const early = publishedApacEarlyClose(exchange, date);
  if (early !== undefined) return early;
  const weekday = localWeekday(date);
  return (weekday == null ? undefined : WEEKDAY_CLOSE_MINUTES[exchange]?.[weekday]) ?? REGULAR_CLOSE_MINUTES[exchange];
}

/** Whether the venue's regular close hour is known, so its sessions end on its own clock rather than at local midnight. */
export function hasRegularCloseHour(exchange: string | undefined): boolean {
  return REGULAR_CLOSE_MINUTES[canonicalExchange(exchange)] !== undefined;
}

/** The zone a venue's session dates are read in, or null when unknown. */
export function sessionCalendarTimeZone(exchange: string | undefined): string | null {
  const canonical = canonicalExchange(exchange);
  return EXCHANGE_TIME_ZONES[canonical]
    ?? (getPublishedUsEquityCalendarYears(canonical) ? "America/New_York" : null);
}

function findRegularSessionBoundary(
  exchange: string | undefined,
  time: number,
  options: { boundary: "open" | "close"; direction: -1 | 1; weekendDays?: readonly number[] },
): { date: string; timestamp: number; timeZone: string } | null {
  const canonical = canonicalExchange(exchange);
  const timeZone = sessionCalendarTimeZone(canonical);
  if (!timeZone || ALWAYS_OPEN_EXCHANGES.has(canonical) || !Number.isFinite(time)) return null;
  const openMinutes = options.boundary === "open" ? REGULAR_OPEN_MINUTES[canonical] : undefined;
  const { year, month, day } = zonedDateTimeParts(time, timeZone);
  const today = Date.UTC(year, month - 1, day) / MS_PER_DAY;
  for (let offset = 0; offset <= SESSION_LOOKBACK_DAYS; offset++) {
    const date = new Date((today + offset * options.direction) * MS_PER_DAY).toISOString().slice(0, 10);
    const published = getPublishedUsEquitySession(canonical, date);
    let timestamp: number | null = null;
    if (published) {
      if (published.kind === "session") timestamp = options.boundary === "open" ? published.open : published.close;
    } else if (options.boundary === "open" && openMinutes === undefined) {
      return null;
    } else if (isLocalTradingDay(canonical, date, options.weekendDays)) {
      const minutes = options.boundary === "open"
        ? (publishedSpecialSession(canonical, date)?.open ?? openMinutes!)
        : (regularCloseMinutes(canonical, date) ?? 24 * 60);
      timestamp = zonedWallClockToUtcMs(timeZone, Number(date.slice(0, 4)), Number(date.slice(5, 7)),
        Number(date.slice(8, 10)), Math.floor(minutes / 60), minutes % 60, 0);
    }
    if (timestamp != null && (options.direction < 0 ? timestamp <= time : timestamp > time)) {
      return { date, timestamp, timeZone };
    }
  }
  return null;
}

/**
 * The latest regular session that closed at or before `time`: the published
 * calendar for US venues, otherwise the days of the venue's trading week less
 * published closures. A venue without a known close hour is taken to close at
 * local midnight. Null for round-the-clock and unknown venues.
 */
export function latestRegularSessionClose(
  exchange: string | undefined,
  time: number,
  weekendDays?: readonly number[],
): { date: string; close: number; timeZone: string } | null {
  const found = findRegularSessionBoundary(exchange, time, { boundary: "close", direction: -1, weekendDays });
  return found ? { date: found.date, close: found.timestamp, timeZone: found.timeZone } : null;
}

/**
 * When the venue's regular session on `date` (its local `YYYY-MM-DD`) closed,
 * a published early close included. Null when the venue had no session that
 * day or its hours are unknown.
 */
export function regularSessionCloseOn(exchange: string | undefined, date: string): number | null {
  const timeZone = sessionCalendarTimeZone(exchange);
  if (!timeZone || isoLocalDateToUtcDay(date) == null) return null;
  const endOfDay = zonedWallClockToUtcMs(timeZone, Number(date.slice(0, 4)), Number(date.slice(5, 7)), Number(date.slice(8, 10)), 23, 59, 59);
  const close = latestRegularSessionClose(exchange, endOfDay);
  return close?.date === date ? close.close : null;
}

/** The US pre-market opens at 04:00 New York. */
const US_PRE_MARKET_OPEN_MINUTES = 4 * 60;

/**
 * When a US listing's late (after-hours) session on `date` (its New York
 * `YYYY-MM-DD`) ended: 17:00 after an early close where the listing's tape
 * documents it (usEquityLateClose), else 20:00 on a day the venue had a
 * regular session. Null for any other venue and on a day without a session.
 */
export function usLateSessionCloseOn(exchange: string | undefined, date: string): number | null {
  const venue = canonicalExchange(exchange);
  if (!isUsListingExchange(venue) || isoLocalDateToUtcDay(date) == null) return null;
  if (getPublishedUsEquitySession(venue, date)) return usEquityLateClose(venue, date);
  return regularSessionCloseOn(venue, date) == null ? null
    : zonedWallClockToUtcMs("America/New_York", Number(date.slice(0, 4)), Number(date.slice(5, 7)), Number(date.slice(8, 10)), 20, 0, 0);
}

/**
 * When a US listing's pre-market opened on `date` (its New York
 * `YYYY-MM-DD`): 04:00 there. Null for any other venue, whose pre-market
 * hours are not known, and for a date that does not parse.
 */
export function preMarketOpenOn(exchange: string | undefined, date: string): number | null {
  if (!isUsListingExchange(canonicalExchange(exchange)) || isoLocalDateToUtcDay(date) == null) return null;
  return zonedWallClockToUtcMs("America/New_York", Number(date.slice(0, 4)), Number(date.slice(5, 7)), Number(date.slice(8, 10)),
    Math.floor(US_PRE_MARKET_OPEN_MINUTES / 60), US_PRE_MARKET_OPEN_MINUTES % 60, 0);
}

/**
 * The UTC minute of the day the venue's regular session closed, for the latest
 * session at or before `time` (20:00 UTC is 1200 while New York is on daylight
 * time). Null for round-the-clock venues and for venues whose close hour is
 * not listed, which `latestRegularSessionClose` would take to close at local
 * midnight.
 */
export function regularSessionCloseUtcMinute(exchange: string | undefined, time: number): number | null {
  const canonical = canonicalExchange(exchange);
  if (REGULAR_CLOSE_MINUTES[canonical] === undefined) return null;
  const close = latestRegularSessionClose(canonical, time);
  return close ? Math.floor(close.close / 60_000) % 1440 : null;
}

/**
 * The open of the regular session `time` falls in, or of the latest one
 * before it: the published calendar for US venues, otherwise the venue's
 * local open on a day of its trading week that is not a published closure.
 * Null for round-the-clock venues and venues without a known open hour.
 */
export function latestRegularSessionOpen(
  exchange: string | undefined,
  time: number,
  weekendDays?: readonly number[],
): number | null {
  return findRegularSessionBoundary(exchange, time, { boundary: "open", direction: -1, weekendDays })?.timestamp ?? null;
}

/**
 * The open of the first regular session after `time`, with its local date and
 * the venue's zone: the published calendar for US venues, otherwise the
 * venue's local open on the next day of its trading week that is not a
 * published closure. Null for round-the-clock venues and venues without a
 * known open hour.
 */
export function nextRegularSessionOpen(
  exchange: string | undefined,
  time: number,
): { date: string; open: number; timeZone: string } | null {
  const found = findRegularSessionBoundary(exchange, time, { boundary: "open", direction: 1 });
  return found ? { date: found.date, open: found.timestamp, timeZone: found.timeZone } : null;
}

/**
 * Whether `time` is inside a regular session: at or after its open and
 * before its close. Null for venues without known hours.
 */
export function isRegularSessionTime(
  exchange: string | undefined,
  time: number,
  weekendDays?: readonly number[],
): boolean | null {
  const open = latestRegularSessionOpen(exchange, time, weekendDays);
  if (open === null) return null;
  // Before this session's close, the latest close is still the one before it opened.
  const close = latestRegularSessionClose(exchange, time, weekendDays);
  return !close || close.close < open;
}

/**
 * True when the venue's full-day closures for the year of `date` are
 * published: US venues, JPX, NSE, BSE, SSE, SZSE, KRX, KOSDAQ, TWSE, TPEX,
 * HKEX, SGX, ASX and EGX. Elsewhere a local holiday reads as a trading day.
 * For the futures venues (CME, CBT, NYM, CMX, NYB) a closure is a weekday
 * with no trade date, and a day some of a venue's contracts settled and
 * others did not is unknown.
 */
export function hasPublishedSessionCalendar(exchange: string | undefined, date: string): boolean {
  const canonical = canonicalExchange(exchange);
  if (isPublishedFuturesVenue(canonical)) return hasPublishedFuturesCalendar(canonical, date);
  const year = Number(date.slice(0, 4));
  if (canonical === "JPX") return hasPublishedJpxCalendar(year);
  if (canonical === "NSE" || canonical === "BSE") return hasPublishedNseCalendar(year);
  if (canonical === "SSE" || canonical === "SZSE") return hasPublishedCnCalendar(year);
  if (hasPublishedApacCalendar(canonical, year)) return true;
  return !!getPublishedUsEquityCalendarYears(canonical)?.includes(year);
}

/**
 * The venue's regular session before the one a move is dated to (`date`, its
 * local `YYYY-MM-DD`), from its published calendar, with the days of its
 * trading week it was closed in between (the Chung Yeung holiday HKEX took on
 * Mon 19 Oct 2026 lies between Fri 16 and Tue 20 Oct). A `date` that is no
 * session (a quote dated by when it was read, on a Saturday or a holiday) is
 * the latest session on or before it: Friday's move, read on Saturday, is
 * from Thursday's close. With `closedDayRollsForward`, a `date` the venue had
 * no session on is instead the next session's: CME Globex trades most US
 * holidays and books those trades on the next trade date, so a future's move
 * dated Memorial Day is Tuesday's, from Friday's settlement. Null for
 * round-the-clock and unknown venues, and when a day the walk passes is in a
 * year whose closures the venue has not published: a holiday there would
 * read as a session.
 */
export function previousPublishedSession(
  exchange: string | undefined,
  date: string,
  { closedDayRollsForward = false }: { closedDayRollsForward?: boolean } = {},
): { date: string; closed: string[] } | null {
  const canonical = canonicalExchange(exchange);
  const day = isoLocalDateToUtcDay(date);
  if (day == null || ALWAYS_OPEN_EXCHANGES.has(canonical)) return null;
  let session: number | null = null;
  const closed: string[] = [];
  for (let offset = 0; offset <= SESSION_LOOKBACK_DAYS * 2; offset++) {
    const at = new Date((day - offset) * MS_PER_DAY);
    const iso = at.toISOString().slice(0, 10);
    const special = !!publishedSpecialSession(canonical, iso);
    if (!special && !isTradingWeekday(canonical, at.getUTCDay())) continue;
    if (!hasPublishedSessionCalendar(canonical, iso)) return null;
    const open = special || !isPublishedClosure(canonical, iso);
    // First the session the move is from's own day, then the one before it.
    if (session == null) {
      if (open) session = offset;
      else if (offset === 0 && closedDayRollsForward) {
        session = offset;
        closed.push(iso);
      }
      continue;
    }
    if (offset - session > SESSION_LOOKBACK_DAYS) return null;
    if (open) return { date: iso, closed: closed.reverse() };
    closed.push(iso);
  }
  return null;
}

/**
 * How far the delayed feed runs behind the venue's trades. Given the listing's
 * symbol, a future goes by its root's own venue where the quote names a CME
 * Group one: cotton (`CT=F`) trades on ICE Futures U.S. and is held twenty
 * minutes, though its quote says NYMEX.
 */
export function delayedFeedLagMs(exchange: string | undefined, symbol?: string): number {
  const venue = canonicalExchange(exchange);
  if (FASTER_DELAYED_FEEDS.has(venue)) {
    const own = symbol ? futuresRootVenue(symbol) : null;
    return !own || FASTER_DELAYED_FEEDS.has(own) ? FASTER_DELAYED_FEED_LAG_MS : delayedFeedLagMs(own);
  }
  return SLOWER_DELAYED_FEEDS.has(venue) ? SLOWER_DELAYED_FEED_LAG_MS : DELAYED_FEED_LAG_MS;
}

const CLOUD_PROVIDER_ID = "gloomberb-cloud";

/**
 * The minutes a quote's own feed runs behind its venue: a delayed Gloom Cloud
 * quote by its venue's lag (`delayedFeedLagMs`: 20 for SGX, 15 for New York, 10 for CME Group's futures).
 * Null for a quote that states no lag of its own: a live one, another
 * source's, or a perpetual's, whose venue is read about once a minute rather
 * than held back. The quote's footer and its delayed mark both say this.
 */
export function quoteFeedDelayMinutes(
  quote: Pick<Quote, "dataSource" | "providerId" | "listingExchangeName" | "exchangeName"> & Partial<Pick<Quote, "symbol">>,
): number | null {
  if (quote.dataSource !== "delayed" || quote.providerId !== CLOUD_PROVIDER_ID) return null;
  const exchange = quote.listingExchangeName || quote.exchangeName;
  if (isPerpetualExchange(exchange)) return null;
  return Math.round(delayedFeedLagMs(exchange, quote.symbol) / 60_000);
}

/**
 * Whether a print is still the current price because the venue is paused at
 * midday: `now` falls in the break, or within the feed's lag plus five
 * minutes after it, and the print is the morning's last, no earlier than five
 * minutes before the break started. An earlier morning print means the feed
 * stopped before the break.
 */
export function isMiddayBreakPrint(
  timestampMs: number,
  exchange: string | undefined,
  now: number,
  feedLagMs: number,
): boolean {
  if (!Number.isFinite(timestampMs) || timestampMs > now) return false;
  const pause = middayBreakOn(exchange, now);
  if (!pause) return false;
  return now >= pause.start && now <= pause.end + feedLagMs + MIDDAY_BREAK_MARGIN_MS
    && timestampMs >= pause.start - MIDDAY_BREAK_MARGIN_MS;
}

/**
 * The venue's midday break on the local day `now` falls in (HKEX pauses
 * 12:00 to 13:00), whatever the time of day: when it starts and when the
 * afternoon session opens. Null for a venue that trades through the day, on a
 * day outside its trading week, and on a half day that closes before the
 * afternoon session would open (HKEX's Christmas Eve).
 */
export function middayBreakOn(exchange: string | undefined, now: number): { start: number; end: number } | null {
  const canonical = canonicalExchange(exchange);
  const pause = MIDDAY_BREAKS[canonical];
  const timeZone = pause?.timeZone ?? EXCHANGE_TIME_ZONES[canonical];
  if (!pause || !timeZone || !Number.isFinite(now)) return null;
  const { year, month, day } = zonedDateTimeParts(now, timeZone);
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  if (!isTradingWeekday(canonical, weekday)) return null;
  const [start, end] = weekday === 5 && pause.friday ? pause.friday : pause.weekdays;
  const close = regularCloseMinutes(canonical, `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`);
  if (close !== undefined && close <= end) return null;
  const at = (minutes: number) => zonedWallClockToUtcMs(timeZone, year, month, day, Math.floor(minutes / 60), minutes % 60, 0);
  return { start: at(start), end: at(end) };
}

function usSessionState(timestampMs: number, exchange: string | undefined): UsSessionState {
  const venue = canonicalExchange(exchange);
  const minute = Math.floor(timestampMs / 60_000);
  return perMinute(usSessionCache, `${venue}:${minute}`, () => formatUsSessionState(minute * 60_000, venue));
}

function formatUsSessionState(timestampMs: number, venue: string): UsSessionState {
  const date = exchangeLocalDate("NYSE", timestampMs);
  const weekday = date ? localWeekday(date) : null;
  if (!date || weekday == null || !isTradingWeekday("NYSE", weekday)) return "CLOSED";
  const published = getPublishedUsEquitySession(venue, date);
  if (published?.kind === "closed") return "CLOSED";

  const totalMinutes = exchangeLocalMinuteOfDay("NYSE", timestampMs);
  if (totalMinutes == null) return "CLOSED";
  if (totalMinutes < US_PRE_MARKET_OPEN_MINUTES) return "PREPRE";
  if (published ? timestampMs < published.open : totalMinutes < 9 * 60 + 30) return "PRE";
  if (published ? timestampMs < published.close : totalMinutes < 16 * 60) return "REGULAR";
  // The documented late close (17:00 after some early closes, usEquityLateClose); otherwise 20:00.
  const lateClose = published ? usEquityLateClose(venue, date) : null;
  if (lateClose != null ? timestampMs < lateClose : totalMinutes < 20 * 60) return "POST";
  return "POSTPOST";
}

/** Provider session labels may outlive the active session they described. */
export function activeUsMarketSession(now: number, exchange: string | undefined): "PRE" | "REGULAR" | "POST" | null {
  if (!Number.isFinite(new Date(now).getTime())) return null;
  const session = usSessionState(now, exchange);
  return session === "PRE" || session === "REGULAR" || session === "POST" ? session : null;
}

export function activeUsExtendedHoursSession(now: number, exchange: string | undefined): "PRE" | "POST" | null {
  const session = activeUsMarketSession(now, exchange);
  return session === "PRE" || session === "POST" ? session : null;
}

function usSessionExchange(exchange: string | undefined, timestampMs: number, now: number): string | null {
  const canonical = canonicalExchange(exchange);
  if (!isUsListingExchange(canonical)) return null;
  if (!Number.isFinite(timestampMs) || !Number.isFinite(now) || timestampMs > now + quoteFutureToleranceMs()) return null;
  return Number.isFinite(new Date(now).getTime()) ? canonical : null;
}

/**
 * Before any pre-market trade, a US quote's last print is the previous
 * session's close, and that close is the current price (a source may also stamp a
 * pre-market quote with that regular-session time). The provider must have
 * observed this pre-market session and the print must be from the session
 * immediately before today, at or after its regular open. An earlier print that
 * day is that session's own pre-market, not a close.
 */
export function isUsPriorSessionPremarketQuote(
  timestampMs: number,
  exchange: string | undefined,
  marketState: MarketState | undefined,
  now = Date.now(),
): boolean {
  const canonical = marketState === "PRE" ? usSessionExchange(exchange, timestampMs, now) : null;
  if (!canonical || usSessionState(now, canonical) !== "PRE") return false;
  const timestampDate = exchangeLocalDate(canonical, timestampMs);
  const currentDate = exchangeLocalDate(canonical, now);
  if (!timestampDate || !currentDate || timestampDate >= currentDate) return false;
  if (!isLocalTradingDay(canonical, timestampDate)) return false;
  const printSession = usSessionState(timestampMs, canonical);
  if (printSession !== "REGULAR" && printSession !== "POST" && printSession !== "POSTPOST") return false;
  return localTradingDaysBetween(canonical, timestampDate, currentDate) === 1;
}

/**
 * After the regular close and before any after-hours trade, a US quote's last
 * print is today's regular session, and that close is the current price: a thin
 * listing may not trade again tonight, and for fifteen minutes after the close
 * the delayed feed still shows the session's last minutes. The source labels
 * the quote POST (or CLOSED) and has no after-hours price to show. The print
 * must be from today's New York trading day, from the regular open through the
 * regular close (the published early close included). An earlier day's print
 * or this morning's pre-market is not today's close.
 */
export function isUsRegularCloseQuoteInPostSession(
  timestampMs: number,
  exchange: string | undefined,
  marketState: MarketState | undefined,
  now = Date.now(),
): boolean {
  const canonical = marketState === "POST" || marketState === "CLOSED" ? usSessionExchange(exchange, timestampMs, now) : null;
  if (!canonical || usSessionState(now, canonical) !== "POST") return false;
  const currentDate = exchangeLocalDate(canonical, now);
  if (!currentDate || exchangeLocalDate(canonical, timestampMs) !== currentDate) return false;
  if (!isLocalTradingDay(canonical, currentDate)) return false;
  const published = getPublishedUsEquitySession(canonical, currentDate);
  if (published) return published.kind === "session" && timestampMs >= published.open && timestampMs <= published.close;
  return usSessionState(timestampMs, canonical) === "REGULAR";
}

/**
 * Whether a US print belongs to the extended-hours session the source labels,
 * or to the regular session it extends. POST, after today's regular close (a
 * published early close included) and before the late close: a print from today's
 * regular session or its after-hours. PRE, before today's open: a print from
 * the previous regular session or since, so its after-hours or this morning's
 * pre-market. An earlier print is not, and neither is any print on a day
 * without a session.
 */
export function isUsExtendedHoursSessionPrint(
  timestampMs: number,
  exchange: string | undefined,
  marketState: MarketState | undefined,
  now = Date.now(),
): boolean {
  const canonical = marketState === "PRE" || marketState === "POST" ? usSessionExchange(exchange, timestampMs, now) : null;
  if (!canonical) return false;
  const today = exchangeLocalDate(canonical, now);
  const close = latestRegularSessionClose(canonical, now);
  if (!today || !close || !isLocalTradingDay(canonical, today)) return false;
  const session = usSessionState(now, canonical);
  const closedToday = close.date === today;
  if (marketState === "POST" ? !closedToday || session !== "POST" : closedToday || session !== "PRE") {
    return false;
  }
  // The open of the session that closed last: today's after the close, the previous one before the open.
  const open = latestRegularSessionOpen(canonical, close.close);
  return open != null && timestampMs >= open;
}

export function isTimestampStaleForExchangeSession(
  timestampMs: number,
  exchange?: string,
  now = Date.now(),
  marketState?: MarketState,
  weekendDays?: readonly number[],
): boolean {
  try {
    return isTimestampStaleForExchangeSessionUnsafe(timestampMs, exchange, now, marketState, weekendDays);
  } catch { /* Intentional ignore: Invalid session dates are conservatively stale, never fresh. */ return true; }
}

/**
 * Once the late session of the latest US regular session has ended (POSTPOST
 * that day: 17:00 after an early close where the listing's tape documents it,
 * else 20:00; or any later day before the next session opens), a print from
 * that session's day before its regular open is its pre-market. The regular
 * and late sessions since are not in it, and no session has opened since to
 * carry it: an 08:00 print on Fri 27 Nov 2026 is no price for that day at 19:24,
 * at midnight or over the weekend. A print from that day's own regular or late
 * session is not one, nor is a print from the day before (the prior-session
 * rules below read those).
 */
function isUsPremarketPrintOfEndedSession(timestampMs: number, canonical: string, now: number): boolean {
  if (!isUsListingExchange(canonical)) return false;
  const minute = Math.floor(now / 60_000);
  const open = perMinute(usLatestOpenCache, `${canonical}:${minute}`, () => latestRegularSessionOpen(canonical, minute * 60_000));
  if (open == null || timestampMs >= open) return false;
  const sessionDate = exchangeLocalDate(canonical, open);
  const today = exchangeLocalDate(canonical, now);
  if (!sessionDate || !today || exchangeLocalDate(canonical, timestampMs) !== sessionDate) return false;
  return today > sessionDate || usSessionState(now, canonical) === "POSTPOST";
}

function isTimestampStaleForExchangeSessionUnsafe(
  timestampMs: number,
  exchange?: string,
  now = Date.now(),
  marketState?: MarketState,
  weekendDays?: readonly number[],
): boolean {
  const canonical = canonicalExchange(exchange);
  if (!canonical || !Number.isFinite(timestampMs) || !Number.isFinite(now)) return false;

  if (ALWAYS_OPEN_EXCHANGES.has(canonical)) {
    return now - timestampMs > ALWAYS_OPEN_MAX_AGE_MS;
  }

  const timestampDate = exchangeLocalDate(canonical, timestampMs);
  const currentDate = exchangeLocalDate(canonical, now);
  if (!timestampDate || !currentDate) return false;
  if (isUsPremarketPrintOfEndedSession(timestampMs, canonical, now)) return true;
  if (timestampDate === currentDate) return false;
  if (marketState === "REGULAR" && !isPublishedEquityHoliday(canonical, now, weekendDays)
    && !isBeforeKnownRegularOpen(canonical, now)) return true;

  if (isUsPriorSessionPremarketQuote(timestampMs, canonical, marketState, now)) return false;
  if (isUsListingExchange(canonical)) {
    const session = usSessionState(now, canonical);
    if (session === "PRE" || session === "REGULAR" || session === "POST" || session === "POSTPOST") {
      return true;
    }
  }

  const sessionsBehind = localTradingDaysBetween(canonical, timestampDate, currentDate, weekendDays);
  if (sessionsBehind > 1) return true;
  if (sessionsBehind === 1 && now - timestampMs > OVERNIGHT_CLOSE_MAX_AGE_MS) {
    // When today is the first session after a weekend or exchange holiday,
    // the last close stays current until the provider reports the new session.
    const calendarDaysBehind = isoLocalDateToUtcDay(currentDate)! - isoLocalDateToUtcDay(timestampDate)!;
    return !(isLocalTradingDay(canonical, currentDate, weekendDays) && (calendarDaysBehind > 1 || localWeekday(currentDate) === 1));
  }
  return false;
}

function readSessionWindow(value: unknown): { start: number; end: number } | null {
  const { start, end } = (value ?? {}) as { start?: unknown; end?: unknown };
  return typeof start === "number" && typeof end === "number" && Number.isFinite(start) && Number.isFinite(end) && end > start
    ? { start, end }
    : null;
}

/**
 * The regular sessions an index quote carries, read without trusting the
 * shape it arrived in: its zone, the session its day follows and the latest
 * ones. Null when the zone or the current session is missing.
 */
export function readIndexSession(value: unknown): QuoteIndexSession | null {
  const { timeZone, current, regular } = (value ?? {}) as { timeZone?: unknown; current?: unknown; regular?: unknown };
  const now = readSessionWindow(current);
  if (typeof timeZone !== "string" || !timeZone.includes("/") || !now) return null;
  return {
    timeZone,
    current: now,
    // The latest two: the one a print after the close belongs to, and the one before it.
    regular: Array.isArray(regular) ? regular.flatMap((window) => readSessionWindow(window) ?? []).slice(-2) : [],
  };
}
