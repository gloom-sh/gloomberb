import type { EarningsReport } from "../../../../api-client/earnings";
import type { EarningsEvent } from "../../../../types/data-provider";
import { isUsListingExchange, parsePublicTickerKey } from "../../../../utils/exchanges";
import { createListenerSet } from "../../../../utils/listeners";
import { logFailure } from "../../../../utils/log-failure";
import { zonedDateKey, zonedDayStart, zonedWallClockToUtcMs } from "../../../../utils/zoned-date-time";

/**
 * Reports this session has read as out, from the earnings data the app loads
 * anyway: the board, a company's history and the per-ticker calendar behind
 * ERN, EVT and the portfolio's ERN column. Nothing is asked for to fill it,
 * and it lives in memory only. A report counts as out only where its source
 * says so outright (a reported status, an actual figure, a results filing):
 * a date gone by does not, since a projected date can slip.
 */
export interface ReportedEarnings {
  /** The listing as the source named it: AAPL, 0700:HKEX, 0700.HK. */
  symbol: string;
  /** Other lines of the company the source named beside it (`EarningsReport.listings`). */
  listings?: readonly string[];
  /** The report's day, YYYY-MM-DD: New York's for a US listing, the source's own for one abroad. */
  date: string;
  /**
   * The earliest it can have come out, epoch ms (`reportEarliestAt`): the
   * earliest any read of it under this name and day has said, and -Infinity
   * once one said nothing bounds it.
   */
  earliestAt: number;
  /** When this session first read it as out, epoch ms. */
  readAt: number;
}

/** The reports read as out, and how far back the list is whole. */
export interface ReportedEarningsSnapshot {
  reports: readonly ReportedEarnings[];
  /**
   * The latest report day (YYYY-MM-DD) a read has been dropped for to keep
   * the list within its size, null while none has: a report of a day up to it
   * may be missing a read that said it came out earlier.
   */
  forgottenThrough: string | null;
}

/** What a source says outright of a report it has as out. */
interface ReportFacts {
  symbol: string;
  date: string;
  /** The release time the company announced itself. */
  announcedAt: number | null;
  /** The New York session of that time, as the company announced it: no other source's session counts. */
  timing: "bmo" | "dmh" | "amc" | null;
  /** A time it was out by, such as its results filing's (which can come days after the release): an upper bound only. */
  outBy: number | null;
}

/** Reports kept; past it the ones of the oldest days go first. */
const MAX_KEPT_REPORTS = 2000;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const NEW_YORK = "America/New_York";
/** A day starts first at UTC+14. */
const EARLIEST_DAY_START_MS = 14 * 60 * 60_000;

const kept = new Map<string, ReportedEarnings>();
let snapshot: ReportedEarningsSnapshot = { reports: [], forgottenThrough: null };
const listeners = createListenerSet();

function instant(value: string | null | undefined): number | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

/**
 * A listing abroad: a key on a venue that is not a US one (0700:HKEX), or
 * with any suffix (0700.HK, and one no venue table reads). A US class line
 * written with a dot (BRK.B) is taken as one too, which only moves its bound
 * earlier.
 */
function listedAbroad(symbol: string): boolean {
  const { exchange } = parsePublicTickerKey(symbol);
  return exchange ? !isUsListingExchange(exchange) : symbol.includes(".");
}

/**
 * The day before a report's, as a release can sit on it: the weekday before,
 * so Friday for a report listed, or filed, on Monday.
 */
function dayBefore(utcDay: number): number {
  let day = utcDay - DAY_MS;
  // Sunday is 0 and Saturday 6.
  while (new Date(day).getUTCDay() % 6 === 0) day -= DAY_MS;
  return day;
}

/**
 * The earliest a report can have come out, from what its source says
 * outright, strongest first: the release time the company announced; for a
 * US listing, its day in New York from the open where the company announced
 * it for the session and from the close where it announced it for after it;
 * else the start of the day before its own (`dayBefore`), in New York for a
 * US listing and wherever in the world for one abroad. Never its own day's
 * start: a source can list under the next day a report that came out the
 * evening before, and a results filing can follow its release by as long,
 * so a filing's time does not place the release on the filing's day. A bound
 * past the time it was out by is wrong, and the next one is taken; -Infinity
 * when even that day starts after it, since nothing then says how early it
 * came out. Null for a day that does not read.
 */
function reportEarliestAt(facts: ReportFacts): number | null {
  const [year, month, day] = facts.date.split("-").map(Number) as [number, number, number];
  const utcDay = Date.UTC(year, month - 1, day);
  if (!Number.isFinite(utcDay)) return null;
  const abroad = listedAbroad(facts.symbol);
  const session = abroad ? null
    : facts.timing === "dmh" ? zonedWallClockToUtcMs(NEW_YORK, year, month, day, 9, 30, 0)
    : facts.timing === "amc" ? zonedWallClockToUtcMs(NEW_YORK, year, month, day, 16, 0, 0)
    : null;
  const before = dayBefore(utcDay);
  const dayStart = abroad ? before - EARLIEST_DAY_START_MS : zonedDayStart(new Date(before).toISOString().slice(0, 10), NEW_YORK);
  const bounds = [facts.announcedAt, session, dayStart].filter((bound): bound is number => bound != null && Number.isFinite(bound));
  return bounds.find((bound) => facts.outBy == null || bound <= facts.outBy) ?? Number.NEGATIVE_INFINITY;
}

/**
 * Notes reports read as out. One read again (by another source, or the same
 * one later) keeps when it was first read and the earlier of the two bounds:
 * a read that says it may have come out sooner is never overruled by one
 * that says later.
 */
export function noteReportedEarnings(reports: Iterable<Omit<ReportedEarnings, "readAt">>, now = Date.now()): void {
  let changed = false;
  for (const report of reports) {
    const symbol = report.symbol.trim().toUpperCase();
    if (!symbol || !ISO_DAY.test(report.date) || Number.isNaN(report.earliestAt)) continue;
    const id = `${symbol}|${report.date}`;
    const current = kept.get(id);
    if (!current) kept.set(id, { ...report, symbol, readAt: now });
    else {
      const listings = current.listings ?? report.listings;
      if (!(report.earliestAt < current.earliestAt) && listings === current.listings) continue;
      kept.set(id, { ...current, ...(listings ? { listings } : {}), earliestAt: Math.min(current.earliestAt, report.earliestAt) });
    }
    changed = true;
  }
  if (!changed) return;
  let { forgottenThrough } = snapshot;
  if (kept.size > MAX_KEPT_REPORTS) {
    // The oldest days go, and are remembered as gone: what is left of them is no longer every read.
    const oldestFirst = [...kept].sort(([, left], [, right]) => left.date.localeCompare(right.date));
    for (const [id, report] of oldestFirst.slice(0, kept.size - MAX_KEPT_REPORTS)) {
      kept.delete(id);
      if (!forgottenThrough || report.date > forgottenThrough) forgottenThrough = report.date;
    }
  }
  snapshot = { reports: [...kept.values()], forgottenThrough };
  listeners.notify();
}

/**
 * Notes what a load read as out, for the loaders. Only the since-last-visit
 * strip reads it: a failure here is logged, and never the load's.
 */
export function noteReportsRead(read: () => Iterable<Omit<ReportedEarnings, "readAt">>): void {
  try {
    noteReportedEarnings(read());
  } catch (error) {
    logFailure("since-last-visit", "Noting the reports a load read as out failed")(error);
  }
}

/** Every report read as out this session; the same object until another is read. */
export function reportedEarningsSnapshot(): ReportedEarningsSnapshot {
  return snapshot;
}

export const subscribeReportedEarnings = listeners.subscribe;

/**
 * The per-ticker calendar's reports that are out. Its date is a day, sent as
 * midnight UTC, or a vendor's time for a listing with no stored report, read
 * for its day in New York only: the board's day, and one any listing's own
 * day is within a day of. Its session is left out: it does not say who
 * stated it. Its release time is the company's own; without one it is as
 * early as the day before.
 */
export function reportedFromCalendar(events: readonly EarningsEvent[]): Omit<ReportedEarnings, "readAt">[] {
  return events.flatMap((event) => {
    if (event.dateStatus !== "reported" && event.epsActual == null && event.revenueActual == null) return [];
    const time = event.earningsDate.getTime();
    if (!Number.isFinite(time)) return [];
    const date = time % DAY_MS === 0 ? event.earningsDate.toISOString().slice(0, 10) : zonedDateKey(time, NEW_YORK);
    const earliestAt = reportEarliestAt({ symbol: event.symbol, date, announcedAt: instant(event.releaseAt), timing: null, outBy: null });
    return earliestAt == null ? [] : [{ symbol: event.symbol, date, earliestAt }];
  });
}

/**
 * The board's and a history's reports that are out (`EarningsReport.date` is
 * New York's day). Its results filing's time says it is out, and by when;
 * never when it came out. Only the company's own announcement gives a
 * release time, and a session counts only with it: a session the calendar
 * lists can be wrong, one read from a results filing is the latest the
 * release can sit in (the filing can follow it by hours), one from the
 * company's past reports is expected, and one left on a row the company
 * only dated is one of those. A row without a company time is as early as
 * the day before, with its results filing's time or not.
 */
export function reportedFromBoard(reports: readonly EarningsReport[]): Omit<ReportedEarnings, "readAt">[] {
  return reports.flatMap((report) => {
    const outBy = instant(report.reportedAt);
    if (report.dateStatus !== "reported" && report.epsActual == null && outBy == null) return [];
    const announcedAt = report.timingSource === "company" ? instant(report.announcedAt) : null;
    const earliestAt = reportEarliestAt({
      symbol: report.symbol,
      date: report.date,
      announcedAt,
      timing: announcedAt == null ? null : report.timing,
      outBy,
    });
    if (earliestAt == null) return [];
    return [{ symbol: report.symbol, ...(report.listings?.length ? { listings: report.listings } : {}), date: report.date, earliestAt }];
  });
}
