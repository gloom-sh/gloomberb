import { canonicalExchange } from "../../utils/exchanges";
import { zonedDateTimeParts, zonedWallClockToUtcMs } from "../../utils/zoned-date-time";

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const FRIDAY = 5;

/**
 * CME Group's Globex week runs from Sunday 17:00 Central to Friday 16:00 Central, 17:00 in New York,
 * which ICE Futures U.S. keeps too (cmegroup.com/trading-hours, ice.com).
 */
const WEEK_ZONE = "America/Chicago";
const WEEK_CLOSE_MINUTES = 16 * 60;
const WEEK_OPEN_MINUTES = 17 * 60;

/**
 * The futures venues the weekly gap covers, and whether the week's first open is theirs to name: every
 * Globex contract opens by Sunday 17:00 Central, but an ICE U.S. one opens when its own hours say, from Sunday evening (cotton) to Monday morning (coffee), so the venue has no one reopen to give.
 */
const WEEK_VENUES: Readonly<Record<string, { reopens: boolean }>> = {
  CME: { reopens: true },
  CBT: { reopens: true },
  NYM: { reopens: true },
  CMX: { reopens: true },
  NYB: { reopens: false },
  // Cboe Futures (VX) keeps Globex's week (trading-sessions.ts).
  CFE: { reopens: true },
};

export interface FuturesWeekendClosure {
  /** The Friday close that began it. */
  closedAt: number;
  /** The Sunday open that ends it, when the venue's contracts all open then or later. */
  reopensAt?: number;
  /** The zone that open is kept in, beside it. */
  timeZone?: string;
  /** That open's local date, `YYYY-MM-DD` (always a Sunday). */
  reopensOn?: string;
}

/** Whether `exchange` is a futures venue covered by the Globex / ICE US / CFE session week. */
export function isFuturesWeekVenue(exchange: string | undefined): boolean {
  return WEEK_VENUES[canonicalExchange(exchange)] != null;
}

/**
 * The UTC instant when `tradeDate` (`YYYY-MM-DD`) closes at 16:00 Central
 * (17:00 New York) on a covered futures venue, or null for any other venue.
 */
export function futuresSessionCloseAt(exchange: string | undefined, tradeDate: string): number | null {
  if (!isFuturesWeekVenue(exchange)) return null;
  const [year, month, day] = tradeDate.slice(0, 10).split("-").map(Number);
  if (!year || !month || !day) return null;
  return zonedWallClockToUtcMs(WEEK_ZONE, year, month, day, Math.floor(WEEK_CLOSE_MINUTES / 60), WEEK_CLOSE_MINUTES % 60, 0);
}

/**
 * The futures trading date (`YYYY-MM-DD`) active at `time` on a covered futures venue:
 * - during the Friday 16:00 CT -> Sunday 17:00 CT weekend closure, the Friday that closed;
 * - on Sun-Thu at or after 17:00 CT, the next calendar day (whose Globex session has opened);
 * - on Mon-Fri before 17:00 CT (including the 16:00-17:00 CT daily break), that local day.
 */
export function futuresTradingDayAt(exchange: string | undefined, time: number): string | null {
  if (!isFuturesWeekVenue(exchange) || !Number.isFinite(time)) return null;
  const weekend = futuresWeekendClosure(exchange, time);
  if (weekend) {
    const closed = zonedDateTimeParts(weekend.closedAt, WEEK_ZONE);
    return `${closed.year}-${String(closed.month).padStart(2, "0")}-${String(closed.day).padStart(2, "0")}`;
  }
  const { year, month, day, hour, minute } = zonedDateTimeParts(time, WEEK_ZONE);
  const localDay = Date.UTC(year, month - 1, day);
  const minutes = hour * 60 + minute;
  const shifted = minutes >= WEEK_OPEN_MINUTES ? localDay + MS_PER_DAY : localDay;
  return new Date(shifted).toISOString().slice(0, 10);
}

/** The weekend gap of a futures venue's week that `time` falls in, from the Friday close to the Sunday open. */
export function futuresWeekendClosure(exchange: string | undefined, time: number): FuturesWeekendClosure | null {
  const venue = WEEK_VENUES[canonicalExchange(exchange)];
  if (!venue || !Number.isFinite(time)) return null;
  const { year, month, day } = zonedDateTimeParts(time, WEEK_ZONE);
  const today = Date.UTC(year, month - 1, day) / MS_PER_DAY;
  const weekday = new Date(today * MS_PER_DAY).getUTCDay();
  // The latest Friday on or before the local date: a Monday to Thursday reads last week's, whose gap has ended.
  const friday = today - ((weekday - FRIDAY + 7) % 7);
  const at = (days: number, minutes: number) => {
    const date = new Date(days * MS_PER_DAY);
    return zonedWallClockToUtcMs(WEEK_ZONE, date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(),
      Math.floor(minutes / 60), minutes % 60, 0);
  };
  const closedAt = at(friday, WEEK_CLOSE_MINUTES);
  const reopensAt = at(friday + 2, WEEK_OPEN_MINUTES);
  if (time < closedAt || time >= reopensAt) return null;
  return {
    closedAt,
    ...(venue.reopens ? { reopensAt, timeZone: WEEK_ZONE, reopensOn: new Date((friday + 2) * MS_PER_DAY).toISOString().slice(0, 10) } : {}),
  };
}
