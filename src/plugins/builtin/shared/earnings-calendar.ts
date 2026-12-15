import type { DataProvider, EarningsEvent } from "../../../types/data-provider";
import type { CorporateActionsData, EarningsAction, EarningsDateStatus, EarningsEpsBasis, FilingEpsDetails } from "../../../types/financials";
import { canonicalExchange, canonicalTickerKey, parsePublicTickerKey } from "../../../utils/exchanges";
import { isCalendarDay } from "../../../utils/guards";
import { logFailure } from "../../../utils/log-failure";
import { zonedDateKey } from "../../../utils/zoned-date-time";
import { dateStatusFromEstimateFlag, displayEarningsEpsBasis, earningsActionForReport, earningsDateStatus, earningsEpsBasis } from "./earnings-report";
import { coherentEarningsValue, EARNINGS_ESTIMATE_FIELDS } from "./earnings-estimate-basis";
import { listingTimeZone } from "../../../market-data/market/trading-sessions";

/**
 * The one reading of a company's report dates that `earnings`, `events`, EE, ERN, OSA and the LEAPS
 * next-earnings column share: the per-ticker calendar's date resolved against the quarters the company has on record (corporate actions, ERN's history), so a symbol shows the same next date, timing and status everywhere.
 */

/** Two dates this close are one report under two sources: quarterly reports are some ninety days apart. */
const SAME_QUARTER_DAYS = 45;
/** An actual this close to an upcoming date is that report, out already. */
export const SAME_REPORT_DAYS = 3;
const DAY_MS = 86_400_000;

/** An estimate on another listing can lag a published result for the same quarter. */
export function isLaterReport(reported: string, candidate: string): boolean {
  return Date.parse(candidate) - Date.parse(reported) > SAME_QUARTER_DAYS * DAY_MS;
}

/** The trading calendar's day, which report dates are on. */
export function newYorkDay(now = Date.now()): string {
  return zonedDateKey(now, "America/New_York");
}

/**
 * The day on a listing's own venue, which its report date is on: SIE:XETRA's 12 Nov report has passed
 * at 02:00 UTC on the 13th, Berlin's Friday, while New York is still on Thursday.
 */
export function listingDay(exchange: string | null | undefined, now = Date.now()): string {
  const zone = exchange ? listingTimeZone(undefined, exchange) : null;
  return zone ? zonedDateKey(now, zone) : newYorkDay(now);
}

/** The day the calendar puts a report on, YYYY-MM-DD. */
function calendarDay(event: Pick<EarningsEvent, "earningsDate">): string {
  return event.earningsDate.toISOString().slice(0, 10);
}

/**
 * A calendar event's status on `today`: reported once the report is out
 * (Gloom Cloud says so, or has its figure) or its date has passed.
 */
function calendarStatus(
  event: Pick<EarningsEvent, "earningsDate" | "epsActual" | "isDateEstimate" | "dateStatus">,
  today: string,
): EarningsDateStatus | null {
  if (event.epsActual != null || earningsDateStatus(event.dateStatus) === "reported" || calendarDay(event) < today) return "reported";
  return earningsDateStatus(event.dateStatus) ?? dateStatusFromEstimateFlag(event.isDateEstimate);
}

/** Whether the calendar's date for a report replaces another source's: a confirmed date beats an estimated one, else the calendar's stands. */
function calendarDateWins(calendar: EarningsDateStatus | null, other: EarningsDateStatus | null): boolean {
  return calendar === "confirmed" || other !== "confirmed";
}

/** The calendar's report as a quarter on record takes it. */
export interface CalendarReport {
  date: string;
  timing: "bmo" | "amc" | null;
  dateStatus: EarningsDateStatus | null;
  dateBasis?: EarningsEvent["dateBasis"];
  /** Whether the calendar's consensus is for this report; see `consensusIsReports`. */
  ownConsensus: boolean;
  /** Null when the calendar's consensus cannot be tied to the report. */
  epsEstimate: number | null;
  epsAnalysts: number | null;
  epsActual: number | null;
  epsBasis: EarningsEpsBasis | null;
  revenueEstimate: number | null;
  /** The quarter the estimate is for, YYYY-MM, when the calendar names it. */
  fiscalPeriod: string | null;
  currency: string | null;
  /** The revenue estimate's currency, when the calendar names it. */
  revenueCurrency: string | null;
}

/** Whether the calendar's consensus is for its own report. */
function consensusIsReports(event: EarningsEvent, dateStatus: EarningsDateStatus | null, date: string): boolean {
  if (dateStatus !== "reported" || event.epsActual != null || event.dateStatus != null) return true;
  const periodEnd = event.estimateBasis?.epsEstimate?.periodEndDate ?? null;
  return periodEnd != null && periodEnd < date;
}

/**
 * A calendar event read as its report, as every surface reads it: reported
 * once out, and with a consensus only when it is that report's.
 */
export function calendarReport(event: EarningsEvent, today: string): CalendarReport {
  const date = calendarDay(event);
  const dateStatus = calendarStatus(event, today);
  const ownConsensus = consensusIsReports(event, dateStatus, date);
  const periodEnd = event.estimateBasis?.epsEstimate?.periodEndDate ?? null;
  const epsEstimate = ownConsensus ? coherentEarningsValue(event, "epsEstimate") : null;
  return {
    date,
    timing: event.timing === "BMO" ? "bmo" : event.timing === "AMC" ? "amc" : null,
    dateStatus,
    dateBasis: event.dateBasis,
    ownConsensus,
    epsEstimate,
    epsAnalysts: epsEstimate == null ? null : event.epsCurrency ? event.epsAnalysts ?? null : coherentEarningsValue(event, "epsAnalysts"),
    epsActual: event.epsActual ?? null,
    epsBasis: event.epsActual != null
      ? displayEarningsEpsBasis({ ...event, epsActualSource: "calendar" })
      : epsEstimate == null ? null : earningsEpsBasis(event.epsBasis),
    revenueEstimate: ownConsensus ? coherentEarningsValue(event, "revenueEstimate") : null,
    fiscalPeriod: ownConsensus && periodEnd ? periodEnd.slice(0, 7) : null,
    currency: epsEstimate == null ? null : event.estimateBasis?.epsEstimate?.currency ?? event.epsCurrency ?? null,
    revenueCurrency: event.estimateBasis?.revenueEstimate?.currency ?? null,
  };
}

/** What the resolver reads of a quarter on record. */
interface ReportSlot {
  date: string;
  dateStatus: EarningsDateStatus | null | undefined;
  epsActual: number | null | undefined;
}

/** How one source's rows are read and rebuilt: corporate actions for events and EE, history for ERN. */
export interface ReportRowAdapter<T> {
  slot(row: T): ReportSlot;
  /** The row labelled reported, with `epsActual` (the calendar's `report`'s, when it has one) when it has no figure of its own. */
  reported(row: T, epsActual: number | null, report?: CalendarReport): T;
  /** The calendar's report as a row: over `row` when it is the same report, else a new one. */
  fromCalendar(report: CalendarReport, row: T | null): T;
}

const isOut = (slot: ReportSlot, today: string) => slot.epsActual != null || slot.dateStatus === "reported" || slot.date < today;
const dayGap = (left: string, right: string) => Math.abs(Date.parse(`${left}T00:00:00Z`) - Date.parse(`${right}T00:00:00Z`)) / DAY_MS;

/**
 * The row the calendar's report is: for a report out, the nearest quarter on
 * record that is out, else an upcoming one days away; for an upcoming one,
 * the nearest upcoming quarter, else one out days away (out early).
 */
function calendarRowIndex(slots: readonly ReportSlot[], report: CalendarReport, today: string): number {
  const nearest = (keep: (slot: ReportSlot) => boolean, days: number) => {
    let best = -1;
    for (const [index, slot] of slots.entries()) {
      const gap = dayGap(slot.date, report.date);
      if (gap <= days && keep(slot) && (best < 0 || gap < dayGap(slots[best]!.date, report.date))) best = index;
    }
    return best;
  };
  const out = (slot: ReportSlot) => isOut(slot, today);
  const upcoming = (slot: ReportSlot) => !isOut(slot, today);
  const [first, second] = report.dateStatus === "reported" ? [out, upcoming] : [upcoming, out];
  const index = nearest(first, SAME_QUARTER_DAYS);
  return index >= 0 ? index : nearest(second, SAME_REPORT_DAYS);
}

/**
 * Quarters on record resolved against the calendar's event, with the row
 * that is the calendar's report. Past quarters read reported; the calendar's
 * report updates its row, or is added when the record has none.
 */
function resolveReportRowsWithCalendar<T>(
  rows: readonly T[],
  event: EarningsEvent | null | undefined,
  today: string,
  adapter: ReportRowAdapter<T>,
): { rows: T[]; calendarRow: T | null } {
  const resolved = rows.map((row) => {
    const slot = adapter.slot(row);
    return isOut(slot, today) && slot.dateStatus !== "reported" ? adapter.reported(row, null) : row;
  });
  if (!event) return { rows: resolved, calendarRow: null };
  const report = calendarReport(event, today);
  const index = calendarRowIndex(resolved.map(adapter.slot), report, today);
  if (index < 0) {
    const added = adapter.fromCalendar(report, null);
    return { rows: [...resolved, added], calendarRow: added };
  }
  const row = resolved[index]!;
  const slot = adapter.slot(row);
  if (isOut(slot, today)) {
    if (slot.epsActual == null && report.epsActual != null) resolved[index] = adapter.reported(row, report.epsActual, report);
  } else if (report.dateStatus === "reported" || calendarDateWins(report.dateStatus, earningsDateStatus(slot.dateStatus))) {
    resolved[index] = adapter.fromCalendar(report, row);
  }
  return { rows: resolved, calendarRow: resolved[index]! };
}

export function resolveReportRows<T>(rows: readonly T[], event: EarningsEvent | null | undefined, today: string, adapter: ReportRowAdapter<T>): T[] {
  return resolveReportRowsWithCalendar(rows, event, today, adapter).rows;
}

const TIME_TEXT = { bmo: "Pre Market", amc: "After Hours" } as const;

function definedFields<T extends object>(row: T): T {
  return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined)) as T;
}

/** Corporate-actions earnings rows, as events, EE and the `earnings` resolution read them. */
const ACTION_ROWS: ReportRowAdapter<EarningsAction> = {
  slot: (row) => ({ date: row.date, dateStatus: earningsDateStatus(row.dateStatus), epsActual: row.epsActual }),
  reported(row, epsActual, report) {
    if (epsActual == null) return { ...row, dateStatus: "reported" };
    const { epsActualSource: _source, difference: _difference, surprisePercent: _surprise, ...inputs } = row;
    return { ...inputs, dateStatus: "reported", epsActual, epsBasis: report?.epsBasis ?? "street" };
  },
  fromCalendar(report, row) {
    // The calendar's consensus goes with its date; without one, the record's stays.
    const estimate = report.epsEstimate != null;
    const { reportedRevenue: _revenue, epsActualSource: _source, difference: _difference, surprisePercent: _surprise, ...inputs } = row ?? {};
    return definedFields<EarningsAction>({
      ...inputs,
      date: report.date,
      dateType: "announcement",
      time: report.timing ? TIME_TEXT[report.timing] : row?.time,
      currency: estimate ? report.currency ?? row?.currency : row?.currency,
      epsEstimate: estimate ? report.epsEstimate! : row?.epsEstimate,
      epsAnalysts: estimate ? report.epsAnalysts ?? undefined : row?.epsAnalysts,
      epsActual: report.epsActual ?? row?.epsActual,
      fiscalPeriod: row?.fiscalPeriod ?? report.fiscalPeriod ?? undefined,
      epsBasis: report.epsActual != null ? report.epsBasis : estimate
        ? report.epsBasis ?? (row?.epsActual == null && row?.epsEstimate === report.epsEstimate
          && row.epsAnalysts === report.epsAnalysts ? row.epsBasis : null) : row?.epsBasis,
      ...(report.dateStatus === "reported" && report.date === row?.date ? { reportedRevenue: row.reportedRevenue } : {}),
      dateStatus: report.dateStatus ?? undefined,
      dateBasis: report.dateBasis,
    });
  },
};

/** A company's corporate-actions earnings rows, newest first, resolved against its calendar event. */
function resolveEarningsActions(earnings: readonly EarningsAction[], event: EarningsEvent | null | undefined, today: string): EarningsAction[] {
  return resolveReportRows(earnings, event, today, ACTION_ROWS).sort((left, right) => right.date.localeCompare(left.date));
}

/** A company's corporate actions with their earnings rows resolved against its calendar event. */
export function withResolvedEarnings(actions: CorporateActionsData, event: EarningsEvent | null | undefined, today: string): CorporateActionsData {
  // Without a calendar event the rows still resolve: a date gone by reads reported, as ERN reads it.
  return { ...actions, earnings: resolveEarningsActions(actions.earnings, event, today) };
}

/** The calendar's event for a symbol, as it was asked for (SAN:EPA comes back as SAN:EPA). */
export function calendarEventOf(events: readonly EarningsEvent[] | null | undefined, symbol: string): EarningsEvent | null {
  const key = symbol.trim().toUpperCase();
  return events?.find((event) => event.symbol.trim().toUpperCase() === key) ?? null;
}

/**
 * Whether the calendar event is read against its quarters on record: once
 * its date has come or its report is out, for the actual and the next
 * report, and while its date is not confirmed, which a confirmed date on
 * record beats. A confirmed date to come stands alone.
 */
function needsRecordedQuarters(event: EarningsEvent, today: string): boolean {
  return event.epsActual == null && (calendarDay(event) <= today || calendarStatus(event, today) !== "confirmed");
}

export interface ResolvedEarningsEvent extends EarningsEvent, FilingEpsDetails {
  /** Out, announced or projected, after resolution; null when no source says. */
  dateStatus: EarningsDateStatus | null;
  epsActualSource?: EarningsAction["epsActualSource"] | "calendar";
  difference?: number;
  surpriseNotMeaningful?: true;
}

const TIMING_OF_TEXT: Record<string, EarningsEvent["timing"]> = { "Pre Market": "BMO", "After Hours": "AMC" };

/** The calendar's event without estimates from a different period or a displaced EPS forecast. */
function withoutConsensus(event: EarningsEvent, epsOnly = false): EarningsEvent {
  const stripped: EarningsEvent = { ...event, epsBasis: null };
  const basis = { ...event.estimateBasis };
  for (const field of EARNINGS_ESTIMATE_FIELDS) {
    if (epsOnly && !field.startsWith("eps")) continue;
    if (stripped[field] != null) stripped[field] = null;
    delete basis[field];
  }
  if (epsOnly && Object.keys(basis).length) stripped.estimateBasis = basis;
  else delete stripped.estimateBasis;
  return stripped;
}

const statusFlag = (status: EarningsDateStatus | null) => status === "projected" ? true : status === "confirmed" ? false : null;

/**
 * The resolved event for a row. The calendar's own report keeps its revenue
 * and same-report consensus. If the record supplies EPS instead, its EPS
 * figures replace the calendar's forecast and its metadata together.
 * Another report on record is that row alone.
 */
function eventOfRow(event: EarningsEvent, row: EarningsAction, report: CalendarReport | null): ResolvedEarningsEvent {
  const ownDate = row.date === calendarDay(event);
  const dateStatus = earningsDateStatus(row.dateStatus);
  const earningsDate = ownDate ? event.earningsDate : new Date(`${row.date}T00:00:00.000Z`);
  const rowTiming = TIMING_OF_TEXT[row.time ?? ""];
  const recordBasis = displayEarningsEpsBasis(row);
  const { difference, surprisePercent, surpriseNotMeaningful } = earningsActionForReport(row);
  const comparison = {
    surprise: surprisePercent ?? null,
    ...(difference == null ? {} : { difference }),
    ...(surpriseNotMeaningful ? { surpriseNotMeaningful } : {}),
  };
  if (report) {
    const filed = row.epsActual != null && (row.epsBasis === "company-adjusted" || row.epsActualSource === "filing");
    const recordFigures = row.epsActual != null && (event.epsActual == null || filed || (row.epsActual === event.epsActual && recordBasis === "gaap"));
    const base = !report.ownConsensus ? withoutConsensus(event) : recordFigures ? withoutConsensus(event, true) : event;
    const epsActual = recordFigures ? row.epsActual! : event.epsActual ?? null;
    const epsEstimate = recordFigures ? row.epsEstimate ?? null : base.epsEstimate ?? row.epsEstimate ?? null;
    return {
      ...base,
      dateBasis: row.dateBasis ?? (dateStatus === "reported" ? undefined : "events"),
      ...(filed ? { streetEps: row.streetEps, gaapEps: row.gaapEps } : {}),
      earningsDate,
      earningsCallDate: ownDate ? event.earningsCallDate ?? null : null,
      // The company's time is for its own date, never another the record places the report on.
      releaseAt: ownDate ? event.releaseAt ?? null : null,
      isDateEstimate: statusFlag(dateStatus) ?? (dateStatus === "reported" ? base.isDateEstimate ?? null : null),
      epsEstimate,
      epsAnalysts: recordFigures ? row.epsAnalysts ?? null : base.epsAnalysts ?? row.epsAnalysts ?? null,
      epsActual,
      epsActualSource: recordFigures ? row.epsActualSource : epsActual == null ? undefined : "calendar",
      epsBasis: recordFigures ? recordBasis : epsActual == null ? earningsEpsBasis(base.epsBasis) ?? recordBasis : report.epsBasis,
      ...(recordFigures ? comparison : { surprise: null }),
      timing: (ownDate && event.timing) || rowTiming || event.timing,
      dateStatus,
    };
  }
  return {
    symbol: event.symbol,
    name: event.name,
    dateBasis: row.dateBasis ?? "events",
    epsCurrency: row.currency,
    earningsDate,
    earningsCallDate: null,
    isDateEstimate: statusFlag(dateStatus),
    epsEstimate: row.epsEstimate ?? null,
    epsAnalysts: row.epsAnalysts ?? null,
    epsActual: row.epsActual ?? null,
    epsActualSource: row.epsActualSource,
    ...(row.streetEps ? { streetEps: row.streetEps, gaapEps: row.gaapEps } : {}),
    epsBasis: recordBasis,
    revenueEstimate: null,
    revenueActual: null,
    ...comparison,
    timing: rowTiming ?? "",
    dateStatus,
  };
}

/**
 * A company's next report: the calendar's, resolved against its quarters on
 * record when they were read. Once the calendar's date has passed, the next
 * upcoming quarter on record stands in, else the report that is out, with its
 * actual and the estimate it was measured against. Without the record, a past
 * date still reads reported.
 */
function resolveCalendarEvent(event: EarningsEvent, earnings: readonly EarningsAction[] | null | undefined, today: string): ResolvedEarningsEvent {
  const status = calendarStatus(event, today);
  if (!earnings && status !== "reported") return { ...event, dateStatus: status, surprise: null };
  const { rows, calendarRow } = resolveReportRowsWithCalendar(earnings?.filter((row) => row.dateType !== "fiscal-period-end") ?? [], event, today, ACTION_ROWS);
  const next = rows
    .filter((row) => !isOut(ACTION_ROWS.slot(row), today))
    .sort((left, right) => left.date.localeCompare(right.date))[0];
  const chosen = next ?? calendarRow!;
  return eventOfRow(event, chosen, chosen === calendarRow ? calendarReport(event, today) : null);
}

/** The next report date, YYYY-MM-DD, of a resolved event; null once it is out. */
export function upcomingReportDate(event: ResolvedEarningsEvent | null | undefined): string | null {
  return event && event.dateStatus !== "reported" ? calendarDay(event) : null;
}

/** A listing: the calendar's key for it (SAN:EPA) and the symbol and venue corporate actions are read by. */
export interface EarningsListing {
  key: string;
  symbol: string;
  exchange: string;
  /** The day on the listing's venue (`listingDay`), when it is not the one every listing is read on. */
  today?: string;
}

/** A listing's latest report on record, for a listing the calendar has no next date for. */
export interface LastReport {
  /** The day it came out, YYYY-MM-DD; null when only the quarter it covered is on record. */
  date: string | null;
  /** The quarter it covered, as its period end names it: 2026-09-30, or 2026-09 when only the month is known. */
  periodEnd: string | null;
}

/** A report's statement is the quarter that ended at most this long before it came out. */
const REPORT_LAG_DAYS = 150;

/**
 * The listing's latest report on record: the newest announcement on or before
 * `today` with a reported figure (its corporate actions), and the quarter it
 * covered, from the action itself or else the newest quarterly statement that
 * ended before it. A listing whose statements are on record but no report
 * date is answered with the quarter alone. Null when neither is.
 */
export async function lastReportOnRecord(
  provider: Pick<DataProvider, "getCorporateActions" | "getTickerFinancials">,
  listing: Pick<EarningsListing, "symbol" | "exchange">,
  today: string,
): Promise<LastReport | null> {
  const actions = provider.getCorporateActions
    ? await provider.getCorporateActions(listing.symbol, listing.exchange)
      .catch(logFailure("earnings-calendar", "Read a listing's reported quarters failed", null))
    : null;
  const reported = (actions?.earnings ?? [])
    .filter((row) => row.dateType !== "fiscal-period-end" && row.epsActual != null && row.date.slice(0, 10) <= today)
    .sort((left, right) => left.date.localeCompare(right.date))
    .at(-1);
  const date = reported?.date.slice(0, 10) ?? null;
  if (reported?.fiscalPeriod) return { date, periodEnd: reported.fiscalPeriod };
  const financials = await provider.getTickerFinancials(listing.symbol, listing.exchange)
    .catch(logFailure("earnings-calendar", "Read a listing's quarterly statements failed", null));
  const until = date ?? today;
  const earliest = date ? new Date(Date.parse(`${date}T00:00:00Z`) - REPORT_LAG_DAYS * DAY_MS).toISOString().slice(0, 10) : "";
  const quarter = (financials?.quarterlyStatements ?? [])
    .map((statement) => statement.date.slice(0, 10))
    .filter((end) => end < until && end >= earliest)
    .sort()
    .at(-1) ?? null;
  return date || quarter ? { date, periodEnd: quarter } : null;
}

/**
 * What a listing the calendar has no next date for says, after its key: "no
 * next report date on record; last reported 2026-10-29 (quarter ended
 * 2026-09-30)", the quarter alone when no report date is on record.
 */
export function noNextReportText(last: LastReport | null): string {
  const lead = "no next report date on record";
  if (!last) return lead;
  const period = last.periodEnd ? `quarter ended ${last.periodEnd}` : null;
  if (last.date) return `${lead}; last reported ${last.date}${period ? ` (${period})` : ""}`;
  return period ? `${lead}; latest results on record: ${period}` : lead;
}

/** Only announcements can supply a report date. A projected period end is not a release. */
function nextRecordedReport(actions: CorporateActionsData, today: string, key: string): ResolvedEarningsEvent | null {
  const row = actions.earnings
    .filter((entry) => entry.dateType !== "fiscal-period-end" && isCalendarDay(entry.date) && !isOut(ACTION_ROWS.slot(entry), today))
    .sort((a, b) => a.date.localeCompare(b.date))[0];
  if (!row) return null;
  const dateStatus = row.dateStatus === "confirmed" ? "confirmed" : "projected";
  return {
    symbol: key, name: actions.name || key, earningsDate: new Date(row.date), dateStatus,
    dateBasis: "events", isDateEstimate: dateStatus === "projected", timing: TIMING_OF_TEXT[row.time ?? ""] ?? "",
    epsEstimate: row.epsEstimate ?? null, epsCurrency: row.currency, epsAnalysts: row.epsAnalysts ?? null,
    epsBasis: row.epsBasis, epsActual: null, revenueEstimate: null, revenueActual: null, surprise: null,
  };
}

/** Calendar events need their quarters on record read at most this many at a time. */
const RECORD_CONCURRENCY = 4;

function matchingReportedFiling(actions: CorporateActionsData, listing: EarningsListing, event: EarningsEvent): EarningsAction | undefined {
  const requested = parsePublicTickerKey(canonicalTickerKey(listing.symbol, listing.exchange));
  const returned = parsePublicTickerKey(actions.symbol);
  if (returned.symbol !== requested.symbol) return;
  const venues = [requested.exchange, returned.exchange, canonicalExchange(actions.exchange), canonicalExchange(actions.micCode)].filter(Boolean);
  if (new Set(venues).size > 1) return;
  const date = calendarDay(event);
  const basis = event.estimateBasis?.epsEstimate;
  const period = basis?.periodEndDate?.slice(0, 7);
  return actions.earnings.find((row) => row.date === date && row.dateType !== "fiscal-period-end"
    && (!period || !row.fiscalPeriod || row.fiscalPeriod === period)
    && (!basis?.currency || row.currency === basis.currency)
    && (row.epsBasis === "gaap" || row.epsBasis === "company-adjusted") && Number.isFinite(row.epsActual)
    && (row.epsActual === event.epsActual || (row.epsActualSource === "filing" && row.streetEps != null)));
}

/**
 * Each listing's calendar event, resolved: the corporate actions of those
 * whose date has come are read for a missing actual and the next quarter on
 * record. The earnings command also checks populated actuals for a matching
 * filing without looking for another date. Absent or failed records leave
 * the calendar alone.
 */
export async function resolveListingEvents(
  provider: Pick<DataProvider, "getCorporateActions">,
  listings: readonly EarningsListing[],
  events: readonly EarningsEvent[],
  today: string,
  options: { includeReportedFiling?: boolean } = {},
): Promise<Map<string, ResolvedEarningsEvent>> {
  const resolved = new Map<string, ResolvedEarningsEvent>();
  const pending = listings.map((listing) => ({ listing, event: calendarEventOf(events, listing.key) }));
  for (let index = 0; index < pending.length; index += RECORD_CONCURRENCY) {
    await Promise.all(pending.slice(index, index + RECORD_CONCURRENCY).map(async ({ listing, event }) => {
      const day = listing.today ?? today;
      const filingOnly = options.includeReportedFiling && event?.epsActual != null;
      const actions = (!event || filingOnly || needsRecordedQuarters(event, day)) && provider.getCorporateActions
        ? await provider.getCorporateActions(listing.symbol, listing.exchange)
          .catch(logFailure("earnings-calendar", "Read earnings dates from corporate actions failed", null))
        : null;
      if (!event) {
        const next = actions && nextRecordedReport(actions, day, listing.key);
        if (next) resolved.set(listing.key.toUpperCase(), next);
        return;
      }
      const filing = filingOnly && actions ? matchingReportedFiling(actions, listing, event) : null;
      const earnings = filingOnly ? (filing ? [filing] : null) : actions?.earnings;
      resolved.set(listing.key.toUpperCase(), resolveCalendarEvent(event, earnings, day));
    }));
  }
  return resolved;
}
