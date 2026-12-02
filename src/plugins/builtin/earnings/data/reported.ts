import type { EarningsReport } from "../../../../api-client/earnings";
import type { EarningsEvent } from "../../../../types/data-provider";
import { createListenerSet } from "../../../../utils/listeners";
import { zonedDateKey } from "../../../../utils/zoned-date-time";

/**
 * Reports this session has read as out, from the earnings data the app loads
 * anyway: the board, a company's history and the per-ticker calendar behind
 * ERN, EVT and the portfolio's ERN column. Nothing is asked for to fill it,
 * and it lives in memory only. A report counts as out only where its source
 * says so outright (the calendar's reported status, an actual figure, a
 * release time): a date gone by does not, since a projected date can slip.
 */
export interface ReportedEarnings {
  /** The listing as the source named it: AAPL, 0700:HKEX, 0700.HK. */
  symbol: string;
  /** Other lines of the company the source named beside it (`EarningsReport.listings`). */
  listings?: readonly string[];
  /** The report's day, YYYY-MM-DD: New York's for a US listing, the source's own for one abroad. */
  date: string;
  /** When it came out, epoch ms, where the source says. */
  at: number | null;
  timing: "bmo" | "dmh" | "amc" | null;
  /** When this session first read it as out, epoch ms. */
  readAt: number;
}

/** Reports kept, newest read last; the oldest read go first past it. */
const MAX_KEPT_REPORTS = 2000;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

const kept = new Map<string, ReportedEarnings>();
let snapshot: readonly ReportedEarnings[] = [];
const listeners = createListenerSet();

function instant(value: string | null | undefined): number | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

/** Notes reports read as out; one already kept takes an exact release time it lacked. */
export function noteReportedEarnings(reports: Iterable<Omit<ReportedEarnings, "readAt">>, now = Date.now()): void {
  let changed = false;
  for (const report of reports) {
    const symbol = report.symbol.trim().toUpperCase();
    if (!symbol || !ISO_DAY.test(report.date)) continue;
    const id = `${symbol}|${report.date}`;
    const current = kept.get(id);
    if (current) {
      if (current.at != null || report.at == null) continue;
      kept.set(id, { ...current, at: report.at });
    } else {
      kept.set(id, { ...report, symbol, readAt: now });
      if (kept.size > MAX_KEPT_REPORTS) kept.delete(kept.keys().next().value!);
    }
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

const calendarTiming = (timing: EarningsEvent["timing"]): ReportedEarnings["timing"] => (
  timing === "BMO" ? "bmo" : timing === "AMC" ? "amc" : null
);

/**
 * The per-ticker calendar's reports that are out. Its date is a day, sent as
 * midnight UTC, or a vendor's time for a listing with no stored report, read
 * for its day in New York only: the board's day, and one any listing's own
 * day is within a day of.
 */
export function reportedFromCalendar(events: readonly EarningsEvent[]): Omit<ReportedEarnings, "readAt">[] {
  return events.flatMap((event) => {
    if (event.dateStatus !== "reported" && event.epsActual == null && event.revenueActual == null) return [];
    const time = event.earningsDate.getTime();
    if (!Number.isFinite(time)) return [];
    const date = time % DAY_MS === 0 ? event.earningsDate.toISOString().slice(0, 10) : zonedDateKey(time, "America/New_York");
    return [{ symbol: event.symbol, date, at: instant(event.releaseAt), timing: calendarTiming(event.timing) }];
  });
}

/** The board's and a history's reports that are out (`EarningsReport.date` is New York's day). */
export function reportedFromBoard(reports: readonly EarningsReport[]): Omit<ReportedEarnings, "readAt">[] {
  return reports.flatMap((report) => {
    const at = instant(report.reportedAt);
    if (report.dateStatus !== "reported" && report.epsActual == null && at == null) return [];
    return [{
      symbol: report.symbol,
      ...(report.listings?.length ? { listings: report.listings } : {}),
      date: report.date,
      at: at ?? instant(report.announcedAt),
      timing: report.timing,
    }];
  });
}
