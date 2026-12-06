import { utcDay as utcDate } from "../../utils/day-format";
import { canonicalExchange } from "../../utils/exchanges";
import { fxTradingDayAt, isCurrencyPairListing } from "../../utils/fx-market-hours";
import { zonedDateKey, zonedWallClockToUtcMs } from "../../utils/zoned-date-time";
import { isPublishedFuturesClosure, isPublishedFuturesVenue } from "../published-futures-sessions";
import { futuresSessionCloseAt, futuresTradingDayAt, isFuturesWeekVenue } from "./futures-week";
import {
  isAlwaysOpenExchange,
  isRegularSessionTime,
  latestRegularSessionClose,
  nextRegularSessionOpen,
  sessionCalendarTimeZone,
} from "./freshness";
import { barCloseDay } from "./period-return";

/** The calendar period a weekly or monthly bar covers. */
export type BarPeriod = "week" | "month";

/** A bar whose period had not ended when it was served, and how far into it the bar runs. */
export interface BarPeriodToDate {
  period: BarPeriod;
  /**
   * The last day the bar covers so far, `YYYY-MM-DD` at its venue: the latest session that closed in the
   * period, or today while a session trades (every day for a coin; for a currency pair the FX trading day, which turns at 17:00 New York, or the Friday that closed the FX week).
   */
  through: string | null;
}

const DAY_MS = 24 * 60 * 60_000;

/** The first day after the calendar period a bar dated `date` falls in: the next month's 1st, or the Monday after its week. */
function periodEnd(date: string, period: BarPeriod): string | null {
  const start = Date.parse(`${date.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(start)) return null;
  const day = new Date(start);
  if (period === "week") return utcDate(start + (7 - (day.getUTCDay() + 6) % 7) * DAY_MS);
  return utcDate(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 1));
}

/**
 * The day a bar's close is from, which a move between two closes (a
 * drawdown's peak and trough) is dated by: a daily bar's own day, a week's or
 * month's last session (barLastSession), not the 1st its bar is dated by, or
 * how far one still forming runs; the calendar end of its period where no
 * session in it can be named.
 */
export function barCloseSession(interval: string | null | undefined, date: string, venue: string | undefined, now: number): string {
  const day = date.slice(0, 10);
  const period: BarPeriod | null = interval === "1mo" ? "month" : interval === "1wk" ? "week" : null;
  if (!period) return day;
  return barLastSession(day, period, venue, now) ?? barCloseDay(day, interval, venue);
}

/**
 * The day a weekly or monthly bar dated `date` (its period's start, as
 * periodEnd reads it) ends on, `YYYY-MM-DD` at its venue: the last session
 * that closed in its period, so the week of Mon 12 Oct 2026 is dated Fri 16
 * Oct, the day its close is from, and September 2026 is Wed 30 Sep. While the
 * period runs on it is how far the bar runs (barPeriodToDate's `through`).
 * A venue whose sessions are unknown is read by the calendar: the period's
 * last weekday, or its last day for one that trades every day, never after
 * today. Null when no session in the period can be named.
 */
export function barLastSession(date: string, period: BarPeriod, venue: string | undefined, now: number): string | null {
  const start = date.slice(0, 10);
  const end = periodEnd(start, period);
  if (!end || !Number.isFinite(now)) return null;
  const forming = barPeriodToDate(start, period, venue, now);
  if (forming) return forming.through;
  const calendar = venue && !isAlwaysOpenExchange(venue) && latestRegularSessionClose(venue, now);
  if (calendar) {
    // The latest close before the next period starts, read a day past it so a venue that closes after midnight UTC counts.
    let time = Math.min(now, Date.parse(`${end}T00:00:00Z`) + DAY_MS);
    for (let step = 0; step < 16; step += 1) {
      const close = latestRegularSessionClose(venue, time);
      if (!close || close.date < start) return null;
      if (close.date < end) return close.date;
      time = close.close - 1;
    }
    return null;
  }
  const today = utcDate(now);
  let day = Date.parse(`${end}T00:00:00Z`) - DAY_MS;
  if (utcDate(day) > today) day = Date.parse(`${today}T00:00:00Z`);
  const everyDay = !!venue && isAlwaysOpenExchange(venue);
  while (!everyDay && [0, 6].includes(new Date(day).getUTCDay())) day -= DAY_MS;
  return utcDate(day) >= start ? utcDate(day) : null;
}

/** The last weekday (Mon-Fri) in `[start, end)`, or null when none falls in the period. */
function lastWeekdayInPeriod(start: string, end: string): string | null {
  let day = Date.parse(`${end}T00:00:00Z`) - DAY_MS;
  while ([0, 6].includes(new Date(day).getUTCDay())) day -= DAY_MS;
  const iso = utcDate(day);
  return iso >= start ? iso : null;
}

/** The last futures trading day in `[start, end)`, skipping weekends and published full futures holidays. */
function lastFuturesSessionInPeriod(start: string, end: string, venue: string): string | null {
  const canonical = canonicalExchange(venue);
  const hasCalendar = isPublishedFuturesVenue(canonical);
  let day = Date.parse(`${end}T00:00:00Z`) - DAY_MS;
  while (utcDate(day) >= start) {
    const weekday = new Date(day).getUTCDay();
    const iso = utcDate(day);
    if (weekday !== 0 && weekday !== 6 && (!hasCalendar || isPublishedFuturesClosure(canonical, iso) !== true)) {
      return iso;
    }
    day -= DAY_MS;
  }
  return null;
}

/** The 17:00 America/New_York close instant for a given FX trading day (`YYYY-MM-DD`). */
function fxSessionCloseAt(tradeDate: string): number | null {
  const [year, month, day] = tradeDate.slice(0, 10).split("-").map(Number);
  if (!year || !month || !day) return null;
  return zonedWallClockToUtcMs("America/New_York", year, month, day, 17, 0, 0);
}

/**
 * Whether the weekly or monthly bar dated `date` (in its period, periodEnd)
 * was still forming at `now`, and through which day: October's monthly bar
 * on Fri 16 Oct before the open runs through Thu 15 Oct. It forms while its
 * venue trades a regular session in the period or has one still to come in
 * it, so October's bar is complete once the last session of October closes,
 * though the month runs on. A coin trades every day, so its bar forms until
 * the period's last UTC day ends. FX (CCY), CME/ICE/CFE futures, and other
 * weekday venues without a regular-session calendar are complete once their
 * last trading session in the period closes (17:00 New York for FX, 16:00
 * Central for covered futures). Null for a complete bar.
 */
export function barPeriodToDate(date: string, period: BarPeriod, venue: string | undefined, now: number): BarPeriodToDate | null {
  const start = date.slice(0, 10);
  const end = periodEnd(start, period);
  if (!end || !Number.isFinite(now)) return null;
  const timeZone = venue && !isAlwaysOpenExchange(venue) && latestRegularSessionClose(venue, now) ? sessionCalendarTimeZone(venue) : null;
  if (!timeZone) {
    const today = utcDate(now);
    if (today >= end) return null;
    if (venue && isAlwaysOpenExchange(venue)) return { period, through: today >= start ? today : null };
    const lastWeekday = lastWeekdayInPeriod(start, end);
    if (venue && isCurrencyPairListing(undefined, venue)) {
      const lastCloseAt = lastWeekday ? fxSessionCloseAt(lastWeekday) : null;
      if (lastCloseAt != null && now >= lastCloseAt) return null;
      return { period, through: fxDayInPeriod(start, end, now) };
    }
    if (venue && isFuturesWeekVenue(venue)) {
      const lastSession = lastFuturesSessionInPeriod(start, end, venue) ?? lastWeekday;
      const lastCloseAt = lastSession ? futuresSessionCloseAt(venue, lastSession) : null;
      if (lastCloseAt != null && now >= lastCloseAt) return null;
      const tradeDay = futuresTradingDayAt(venue, now);
      const through = tradeDay == null || tradeDay < start ? null
        : tradeDay < end ? tradeDay : lastSession;
      return { period, through };
    }
    if (lastWeekday != null && today > lastWeekday) return null;
    return { period, through: null };
  }
  const today = zonedDateKey(now, timeZone);
  if (isRegularSessionTime(venue, now) && today >= start && today < end) return { period, through: today };
  const next = nextRegularSessionOpen(venue, now);
  if (!next || next.date >= end) return null;
  const close = latestRegularSessionClose(venue, now);
  return { period, through: close && close.date >= start && close.date < end ? close.date : null };
}

/**
 * How far a currency pair's bar for the period from `start` to `end` runs at
 * `now`: the FX trading day the market is on (the day in progress, or the
 * Friday that closed the FX week), never a day the clock or the period's end
 * names alone. On Sat 28 Nov 2026 November's bar runs through Fri 27 Nov, not
 * the 30th. A day past the period, from its last evening (Mon 30 Nov 22:00
 * UTC is Tue 1 Dec's), is its last weekday; one before it, none.
 */
function fxDayInPeriod(start: string, end: string, now: number): string | null {
  const day = fxTradingDayAt(now);
  if (!day || day < start) return null;
  if (day < end) return day;
  let last = Date.parse(`${end}T00:00:00Z`) - DAY_MS;
  while ([0, 6].includes(new Date(last).getUTCDay())) last -= DAY_MS;
  return utcDate(last) >= start ? utcDate(last) : null;
}
