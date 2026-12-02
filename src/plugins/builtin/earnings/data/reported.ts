import type { EarningsReport } from "../../../../api-client/earnings";
import type { EarningsEvent } from "../../../../types/data-provider";
import { isUsListingExchange, parsePublicTickerKey } from "../../../../utils/exchanges";
import { createListenerSet } from "../../../../utils/listeners";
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
  /** The earliest it can have come out, epoch ms (`reportEarliestAt`). */
  earliestAt: number;
  /** When this session first read it with that bound, epoch ms. */
  readAt: number;
}

/** What a source says outright of a report it has as out. */
interface ReportFacts {
  symbol: string;
  date: string;
  /** The release time the company announced itself. */
  announcedAt: number | null;
  /** The New York session it came out in, as the source states it: never one inferred from past reports. */
  timing: "bmo" | "dmh" | "amc" | null;
  /** A time it was out by, such as its results filing's (which can come a day after the release): an upper bound only. */
  outBy: number | null;
}

/** Reports kept, newest read last; the oldest read go first past it. */
const MAX_KEPT_REPORTS = 2000;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const NEW_YORK = "America/New_York";
/** A day starts first at UTC+14. */
const EARLIEST_DAY_START_MS = 14 * 60 * 60_000;

const kept = new Map<string, ReportedEarnings>();
let snapshot: readonly ReportedEarnings[] = [];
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
 * The earliest a report can have come out, from what its source says
 * outright, strongest first: the release time the company announced; for a
 * US listing, its day in New York from the open for a report its source says
 * came during the session and from the close for one after it; else the
 * start of its day, in New York for a US listing and wherever in the world
 * for one abroad. A bound past the time it was already out by is wrong, and
 * the next one is taken; null when even its day starts after that.
 */
function reportEarliestAt(facts: ReportFacts): number | null {
  const [year, month, day] = facts.date.split("-").map(Number) as [number, number, number];
  if (!Number.isFinite(Date.UTC(year, month - 1, day))) return null;
  const abroad = listedAbroad(facts.symbol);
  const session = abroad ? null
    : facts.timing === "dmh" ? zonedWallClockToUtcMs(NEW_YORK, year, month, day, 9, 30, 0)
    : facts.timing === "amc" ? zonedWallClockToUtcMs(NEW_YORK, year, month, day, 16, 0, 0)
    : null;
  const dayStart = abroad ? Date.UTC(year, month - 1, day) - EARLIEST_DAY_START_MS : zonedDayStart(facts.date, NEW_YORK);
  const bounds = [facts.announcedAt, session, dayStart].filter((bound): bound is number => bound != null && Number.isFinite(bound));
  return bounds.find((bound) => facts.outBy == null || bound <= facts.outBy) ?? null;
}

/**
 * Notes reports read as out. The same report read again with another bound
 * (from another source) is kept beside it, with when that one was read.
 */
export function noteReportedEarnings(reports: Iterable<Omit<ReportedEarnings, "readAt">>, now = Date.now()): void {
  let changed = false;
  for (const report of reports) {
    const symbol = report.symbol.trim().toUpperCase();
    if (!symbol || !ISO_DAY.test(report.date)) continue;
    const id = `${symbol}|${report.date}|${report.earliestAt}`;
    if (kept.has(id)) continue;
    kept.set(id, { ...report, symbol, readAt: now });
    if (kept.size > MAX_KEPT_REPORTS) kept.delete(kept.keys().next().value!);
    changed = true;
  }
  if (!changed) return;
  snapshot = [...kept.values()];
  listeners.notify();
}

/** Every report read as out this session; the same array until another is read. */
export function reportedEarningsSnapshot(): readonly ReportedEarnings[] {
  return snapshot;
}

export const subscribeReportedEarnings = listeners.subscribe;

/**
 * The per-ticker calendar's reports that are out. Its date is a day, sent as
 * midnight UTC, or a vendor's time for a listing with no stored report, read
 * for its day in New York only: the board's day, and one any listing's own
 * day is within a day of. Its session is left out: it does not say whether
 * it was announced or inferred from past reports. Its release time is the
 * company's own.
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
 * never when it came out. Only a company's own announcement gives a release
 * time, and a session counts only where its source is named and is not the
 * company's past reports (`history`).
 */
export function reportedFromBoard(reports: readonly EarningsReport[]): Omit<ReportedEarnings, "readAt">[] {
  return reports.flatMap((report) => {
    const outBy = instant(report.reportedAt);
    if (report.dateStatus !== "reported" && report.epsActual == null && outBy == null) return [];
    const earliestAt = reportEarliestAt({
      symbol: report.symbol,
      date: report.date,
      announcedAt: report.timingSource === "company" ? instant(report.announcedAt) : null,
      timing: report.timingSource && report.timingSource !== "history" ? report.timing : null,
      outBy,
    });
    if (earliestAt == null) return [];
    return [{ symbol: report.symbol, ...(report.listings?.length ? { listings: report.listings } : {}), date: report.date, earliestAt }];
  });
}
