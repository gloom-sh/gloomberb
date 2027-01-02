import { getLanguage, tf } from "../../../../i18n";
import { earningsBasisNote, earningsDate, earningsText } from "./display";
import type { EarningsHistoryPayload, EarningsPeriodKind, EarningsTiming } from "../../../../api-client/earnings";
import type { StatItem } from "../../../../components";
import { scalarPoint } from "../../../../components/chart/static/series";
import type { TimeSeriesPoint } from "../../../../time-series/types";
import { formatMonthYear } from "../../../../utils/datetime-format";
import type { EarningsEvent } from "../../../../types/data-provider";
import type { EarningsDateStatus, EarningsEpsBasis, FilingEpsDetails } from "../../../../types/financials";
import { reportDateLabel, displayEarningsEpsBasis, earningsDateStatus, earningsEpsBasis, hasPublishedEarnings, estimateEarningsEpsBasis, isProvisionalActual, reportedEpsComparison, streetEstimateForDisplay } from "../../shared/earnings-report";
import { resolveReportRows, type ReportRowAdapter } from "../../shared/earnings-calendar";
import { addDays, MIN_AVERAGE_REPORTS } from "./board-model";
import { fiscalQuarterOf, fiscalPeriodText, placedPeriod, type FiscalQuarter } from "./fiscal-quarter";
import { epsText, fiscalMonth, impliedText, moveSize, surprise, TIMING_LABEL, type Surprise } from "./format";
import { readerReportWhen } from "../../../../utils/report-timing";

export interface HistoryRow extends FilingEpsDetails {
  key: string;
  date: string;
  timing: EarningsTiming | null;
  expectedTiming: boolean;
  fiscalPeriod: string | null;
  /** The quarter as the company names it (Q3 FY2027), null when its calls do not say. */
  fiscalQuarter: FiscalQuarter | null;
  /** What the figures cover: a quarter, or a listing abroad's half, year or year to date. */
  periodKind: EarningsPeriodKind;
  periodMonths: number;
  /** A half's, year's or year to date's fiscal year (named by the calendar year it ends in) and a half's number; null for a quarter. */
  periodFiscalYear: number | null;
  fiscalHalf: number | null;
  /** ISO currency of every amount on the row, a listing abroad's; null for a US listing's dollars. */
  currency: string | null;
  /** The results announcement the figures were read from, a listing abroad's. */
  filingUrl: string | null;
  upcoming: boolean;
  /** Whether the date is out, announced or projected; null when the source does not say. */
  dateStatus: EarningsDateStatus | null;
  dateBasis?: EarningsEvent["dateBasis"];
  epsEstimate: number | null;
  /** Analysts behind `epsEstimate`. */
  epsAnalysts: number | null;
  epsActual: number | null;
  epsActualSource?: EarningsHistoryPayload["reports"][number]["epsActualSource"];
  /** The actual is the company's press release's, until the calendar's replaces it. */
  provisional: boolean;
  /** Null when the reported figure's basis cannot be determined. */
  epsBasis: EarningsEpsBasis | null;
  /** A listing abroad's filed EPS that is basic: not the statements' diluted figure, so it has no basis and says so. */
  epsDilution: "diluted" | "basic" | null;
  /** N/M against a loss or zero estimate. */
  epsSurprise: Surprise;
  revenueEstimate: number | null;
  /** ISO currency of `revenueEstimate` when a US listing's consensus revenue is in a foreign currency (e.g. EUR for SNY). */
  revenueEstimateCurrency: string | null;
  revenueActual: number | null;
  /**
   * ISO currency of `revenueActual` when a US listing reports its revenue in another currency (yuan for
   * a company reporting in China).
   */
  revenueCurrency: string | null;
  /** The revenue is the press release's, until the statements have the quarter. */
  revenueProvisional: boolean;
  revenueSurprise: Surprise;
  implied: number | null;
  impliedMethod: "quote-mid" | "trade-close" | null;
  impliedExpiry: string | null;
  /** Signed close-to-close move across the report. */
  move: number | null;
  /** The move's size over the implied move: above 1 moved more than priced. */
  moveRatio: number | null;
}

/** A row's period: the quarter as the company names it (Q3 FY27) or by its end month (Sep '26). */
export function periodText(
  row: Pick<HistoryRow, "periodKind" | "periodMonths" | "periodFiscalYear" | "fiscalHalf" | "fiscalQuarter" | "fiscalPeriod">,
  short = true,
): string {
  if (row.periodKind === "quarter") return fiscalPeriodText(row.fiscalPeriod, row.fiscalQuarter, short);
  const year = row.periodFiscalYear == null ? null : `FY${short ? String(row.periodFiscalYear).slice(-2) : row.periodFiscalYear}`;
  if (row.periodKind === "year" && year) return year;
  if (row.periodKind === "half" && year && row.fiscalHalf != null) return `H${row.fiscalHalf} ${year}`;
  return `${row.periodMonths}M ${row.periodKind === "ytd" && year ? year : fiscalMonth(row.fiscalPeriod)}`;
}

/** The period drawn in the pane: the shared company quarter first, with a zh-CN month-only fallback. */
export function displayPeriodText(
  row: Pick<HistoryRow, "periodKind" | "periodMonths" | "periodFiscalYear" | "fiscalHalf" | "fiscalQuarter" | "fiscalPeriod">,
  short = true,
): string {
  if (getLanguage() === "zh-CN" && row.periodKind === "quarter" && !row.fiscalQuarter && row.fiscalPeriod) {
    return formatMonthYear(row.fiscalPeriod);
  }
  return periodText(row, short);
}

/** Past quarters shown, beside the upcoming report. */
const HISTORY_QUARTERS = 12;
const AVERAGE_OVER = 8;

/**
 * A report today stays upcoming until its first close after the report
 * prices a move; a listing abroad's moves are not priced, so it is upcoming
 * until it is out.
 */
const isUpcoming = (row: { date: string; move: number | null; dateStatus?: EarningsDateStatus | null; epsActual?: number | null }, today: string, abroad: boolean) =>
  row.date >= today && row.move == null && (!abroad || (row.dateStatus !== "reported" && row.epsActual == null));

const PERIOD_KINDS: ReadonlySet<string> = new Set<EarningsPeriodKind>(["quarter", "half", "ytd", "year"]);
const PERIOD_MONTHS: Record<EarningsPeriodKind, number | null> = { quarter: 3, half: 6, year: 12, ytd: null };

/** A report's period as the server names it; absent is a quarter, anything unknown cannot be labelled and is null. */
function reportPeriod(report: { periodKind?: unknown; periodMonths?: unknown }): { kind: EarningsPeriodKind; months: number } | null {
  if (report.periodKind == null) return { kind: "quarter", months: 3 };
  if (typeof report.periodKind !== "string" || !PERIOD_KINDS.has(report.periodKind)) return null;
  const kind = report.periodKind as EarningsPeriodKind;
  const months = PERIOD_MONTHS[kind] ?? (typeof report.periodMonths === "number" && Number.isInteger(report.periodMonths) ? report.periodMonths : null);
  return months && months > 0 && months <= 12 ? { kind, months } : null;
}

const isoCurrency = (value: unknown) => (typeof value === "string" && /^[A-Z]{3}$/.test(value) ? value : null);

/**
 * A US listing's revenue: its dollar figure, else the one it reports in its
 * own currency, labelled with that currency. Never the second read as the first.
 */
function listedRevenue(report: { revenueActual: number | null; revenueActualSource?: unknown; reportedRevenue?: unknown }) {
  if (report.revenueActual != null) {
    return { amount: report.revenueActual, currency: null, provisional: report.revenueActualSource === "press-release" };
  }
  const reported = report.reportedRevenue;
  if (!reported || typeof reported !== "object") return null;
  const { amount, currency, source } = reported as { amount?: unknown; currency?: unknown; source?: unknown };
  const code = isoCurrency(currency);
  if (typeof amount !== "number" || !Number.isFinite(amount) || !code || code === "USD") return null;
  return { amount, currency: code, provisional: source === "press-release" };
}
const wholeOrNull = (value: unknown) => (typeof value === "number" && Number.isInteger(value) ? value : null);

const isWeekdayIso = (date: string): boolean => {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return day !== 0 && day !== 6;
};

/** Pre-market/after-hours labels only make sense on trading weekdays, never Saturday/Sunday releases. */
const sessionTimingForDate = (date: string, timing: EarningsTiming | null): EarningsTiming | null =>
  timing && isWeekdayIso(date) ? timing : null;

/** ERN's rows as the shared calendar resolver reads and rebuilds them. */
const historyAdapter = (today: string, abroad: boolean): ReportRowAdapter<HistoryRow> => ({
  slot: (row) => ({ date: row.date, dateStatus: row.dateStatus, epsActual: row.epsActual }),
  reported: (row, epsActual, report) => {
    // A listing abroad's row takes the calendar's figure only as a quarter's, in the currency its own figures are in.
    const fits = !abroad || (row.periodKind === "quarter" && row.currency != null && report?.currency === row.currency);
    if (row.epsActual != null || epsActual == null || !fits) return { ...row, dateStatus: "reported" };
    return { ...row, dateStatus: "reported", epsActual, epsBasis: report?.epsBasis ?? "street", epsActualSource: undefined, epsDilution: null, provisional: false, epsSurprise: null };
  },
  fromCalendar(report, row) {
    // A listing abroad's consensus goes with its date only in the currency its figures are in: an unlabelled figure would read as dollars.
    // The calendar's figures are a quarter's: a half's or a year's row keeps its own.
    const currency = abroad ? row?.currency ?? report.currency : null;
    const quarter = !row || row.periodKind === "quarter";
    const inCurrency = !abroad || (report.currency != null && report.currency === currency);
    const estimate = report.epsEstimate != null && quarter && inCurrency;
    const epsEstimate = estimate ? report.epsEstimate : row?.epsEstimate ?? null;
    const estimateBasis = estimate ? report.epsBasis ?? (epsEstimate === row?.epsEstimate ? row?.epsBasis : null) : row?.epsBasis;
    const calendarActual = quarter && inCurrency ? report.epsActual : null;
    const epsActual = calendarActual ?? row?.epsActual ?? null;
    const move = row?.move ?? null;
    const dateStatus = report.dateStatus;
    const revenueEstimate = quarter && (!abroad || (report.revenueCurrency != null && report.revenueCurrency === currency)) ? report.revenueEstimate : null;
    const revenueEstimateCurrency = abroad
      ? null
      : (report.revenueCurrency && report.revenueCurrency !== "USD" ? report.revenueCurrency : row?.revenueEstimateCurrency ?? null);
    return {
      key: report.date,
      date: report.date,
      timing: sessionTimingForDate(report.date, report.timing ?? row?.timing ?? null),
      expectedTiming: report.timing == null && !!row?.expectedTiming,
      dateBasis: report.dateBasis,
      fiscalPeriod: row?.fiscalPeriod ?? report.fiscalPeriod,
      fiscalQuarter: row?.fiscalQuarter ?? null,
      periodKind: row?.periodKind ?? "quarter",
      periodMonths: row?.periodMonths ?? 3,
      periodFiscalYear: row?.periodFiscalYear ?? null,
      fiscalHalf: row?.fiscalHalf ?? null,
      currency,
      filingUrl: row?.filingUrl ?? null,
      upcoming: isUpcoming({ date: report.date, move, dateStatus, epsActual }, today, abroad),
      dateStatus,
      epsEstimate,
      epsAnalysts: estimate ? report.epsAnalysts : row?.epsAnalysts ?? null,
      epsActual,
      ...(calendarActual == null ? { epsActualSource: row?.epsActualSource, streetEps: row?.streetEps, gaapEps: row?.gaapEps } : {}),
      provisional: calendarActual == null && (row?.provisional ?? false),
      epsBasis: calendarActual != null ? report.epsBasis : epsActual == null ? estimateBasis ?? null : row?.epsBasis ?? null,
      epsDilution: calendarActual == null ? row?.epsDilution ?? null : null,
      epsSurprise: calendarActual == null && !estimate ? row?.epsSurprise ?? null : null,
      revenueEstimate: revenueEstimate ?? row?.revenueEstimate ?? null,
      revenueEstimateCurrency: revenueEstimate != null ? revenueEstimateCurrency : row?.revenueEstimateCurrency ?? null,
      revenueActual: row?.revenueActual ?? null,
      revenueCurrency: row?.revenueCurrency ?? null,
      revenueProvisional: row?.revenueProvisional ?? false,
      revenueSurprise: row?.revenueSurprise ?? null,
      implied: row?.implied ?? null,
      impliedMethod: row?.impliedMethod ?? null,
      impliedExpiry: row?.impliedExpiry ?? null,
      move,
      moveRatio: row?.moveRatio ?? null,
    };
  },
});

/**
 * Newest first, the upcoming report leading. The calendar's next report is
 * resolved against the history as every earnings surface resolves it
 * (shared/earnings-calendar). A confirmed date beats a projection and a
 * report beyond the stored calendar's horizon is added.
 */
export function historyRows(
  payload: EarningsHistoryPayload | null,
  today: string,
  upcoming: EarningsEvent | null,
  /** A listing abroad (Hong Kong's): every amount is labelled with its currency, and no move is priced. */
  options: { abroad?: boolean } = {},
): HistoryRow[] {
  const abroad = options.abroad === true;
  const recorded: HistoryRow[] = (payload?.reports ?? []).flatMap((report) => {
    const period = reportPeriod(report);
    // A listing abroad's amount with no currency could be any: it is not shown. A row with no amount (a report's
    // day and announcement, its next date from the exchange) needs none.
    const currency = abroad ? isoCurrency(report.currency) : null;
    const amounts = [report.epsEstimate, report.epsActual, report.revenueEstimate, report.revenueActual].some((value) => value != null);
    if (!period || (abroad && !currency && amounts)) return [];
    const move = report.realized?.move ?? null;
    const implied = report.implied?.move ?? null;
    const dateStatus = hasPublishedEarnings(report) ? "reported" : earningsDateStatus(report.dateStatus);
    const quarter = period.kind === "quarter";
    const { epsEstimate, epsAnalysts } = streetEstimateForDisplay(report) ?? report;
    // A listing abroad's amounts are all in the row's currency; a US listing's revenue may be in the company's own.
    const revenue = abroad
      ? { amount: report.revenueActual, currency: null, provisional: report.revenueActual != null && report.revenueActualSource === "press-release" }
      : listedRevenue(report);
    return [{
      // A listing abroad's half and quarter can share a day.
      key: quarter ? report.date : `${report.date}:${period.kind}`,
      date: report.date,
      timing: sessionTimingForDate(report.date, report.timing),
      expectedTiming: report.timingSource === "history",
      fiscalPeriod: report.fiscalPeriod,
      fiscalQuarter: quarter && report.fiscalYear != null && report.fiscalQuarter != null
        ? { fiscalYear: report.fiscalYear, fiscalQuarter: report.fiscalQuarter } : null,
      periodKind: period.kind,
      periodMonths: period.months,
      periodFiscalYear: quarter ? null : wholeOrNull(report.fiscalYear),
      fiscalHalf: period.kind === "half" ? wholeOrNull(report.fiscalHalf) : null,
      currency,
      filingUrl: abroad && typeof report.filing?.url === "string" ? report.filing.url : null,
      upcoming: isUpcoming({ date: report.date, move, dateStatus, epsActual: report.epsActual }, today, abroad),
      dateStatus,
      dateBasis: dateStatus === "confirmed" && abroad ? "exchange" : "history",
      epsEstimate,
      epsAnalysts,
      epsActual: report.epsActual,
      epsActualSource: report.epsActualSource,
      provisional: isProvisionalActual(report),
      epsBasis: displayEarningsEpsBasis(report),
      streetEps: report.streetEps,
      gaapEps: report.gaapEps,
      epsDilution: abroad && report.epsDilution === "basic" ? "basic" : null,
      epsSurprise: reportedEpsComparison(report)?.surprise ?? null,
      revenueEstimate: report.revenueEstimate,
      revenueEstimateCurrency: null,
      revenueActual: revenue?.amount ?? null,
      revenueCurrency: revenue?.currency ?? null,
      revenueProvisional: revenue?.provisional ?? false,
      // A dollar consensus measures no figure in another currency.
      revenueSurprise: revenue?.currency ? null : surprise(revenue?.amount ?? null, report.revenueEstimate),
      implied,
      impliedMethod: report.implied?.method ?? null,
      impliedExpiry: report.implied?.expiry ?? null,
      move,
      moveRatio: move != null && implied ? Math.abs(move) / implied : null,
    }];
  });
  const anchor = payload?.fiscalAnchor ?? null;
  const basis = earningsEpsBasis(payload?.consensusBasis);
  const rows = resolveReportRows(recorded, upcoming, today, historyAdapter(today, abroad))
    // The calendar's next report past the stored horizon is on the basis the company's reports were measured on.
    .map((row) => (basis && row.upcoming && row.epsActual == null && row.epsEstimate != null && row.epsBasis == null ? { ...row, epsBasis: basis } : row))
    .map((row) => withFiscalQuarter(row, anchor))
    .sort((left, right) => right.date.localeCompare(left.date));
  const upcomingRows = rows.filter((row) => row.upcoming).slice(-1);
  return [...upcomingRows, ...rows.filter((row) => !row.upcoming).slice(0, HISTORY_QUARTERS)];
}

/**
 * A row with the quarter the company names it, on the calendar its calls
 * give: the calendar's next report, past the stored horizon, has none of its
 * own, and one with no quarter-end month either is placed as Gloom Cloud
 * places its own (the last on the company's cycle 5 to 100 days before it).
 */
function withFiscalQuarter(row: HistoryRow, anchor: EarningsHistoryPayload["fiscalAnchor"]): HistoryRow {
  // A half's or year's end month is no quarter's: H1 is not Q2.
  if (row.fiscalQuarter || !anchor || row.periodKind !== "quarter") return row;
  const fiscalPeriod = row.fiscalPeriod ?? (row.upcoming ? placedPeriod(row.date, anchor) : null);
  const fiscalQuarter = fiscalQuarterOf(fiscalPeriod, anchor);
  return fiscalQuarter ? { ...row, fiscalPeriod, fiscalQuarter } : row;
}

function mean(values: readonly number[]): number | null {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function daysUntil(date: string, today: string): string {
  const days = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
  return days <= 0 ? earningsText("today") : days === 1 ? earningsText("tomorrow") : tf("in {days} days", { days });
}

/**
 * Most important first: the chart-table layout drops figures from the end.
 * The next report's time follows on the reader's clock where it is not New
 * York's (`about 05:05 SGT Thu 18 Feb` under `17 Feb AMC`), the company's own
 * time (`releaseAt`) when it announced one.
 */
export function historyFigures(rows: readonly HistoryRow[], today: string, selected?: HistoryRow | null, releaseAt?: string | null, abroad = false): StatItem[] {
  if (selected?.streetEps || selected?.gaapEps != null) {
    return [
      { id: "filed", label: earningsText("Company EPS"), value: epsText(selected.epsActual), detail: selected.epsBasis === "gaap" ? earningsText("GAAP diluted") : earningsText("non-GAAP diluted") },
      ...(selected.gaapEps == null ? [] : [{ id: "gaap", label: earningsText("GAAP diluted"), value: epsText(selected.gaapEps) }]),
      ...(selected.streetEps ? [
        { id: "street", label: earningsText("Street actual"), value: epsText(selected.streetEps.actual), detail: selected.streetEps.actualBasis === "including-stock-compensation" ? earningsText("includes stock comp") : undefined },
        { id: "street-estimate", label: earningsText("Street estimate"), value: epsText(selected.streetEps.estimate), detail: earningsText("basis unconfirmed") },
      ] : []),
    ];
  }
  const next = rows.find((row) => row.upcoming);
  const past = rows.filter((row) => !row.upcoming).slice(0, AVERAGE_OVER);
  const moves = past.flatMap((row) => (row.move == null ? [] : [Math.abs(row.move)]));
  const implied = past.flatMap((row) => (row.implied == null ? [] : [row.implied]));
  const beats = past.filter((row) => row.epsSurprise != null && row.epsActual != null && row.epsEstimate != null);
  const figures: StatItem[] = [];
  if (next) {
    const estimate = next.epsEstimate == null ? null : `${earningsText("EPS est")} ${epsText(next.epsEstimate)}${next.currency ? ` ${next.currency}` : ""}${earningsBasisNote(estimateEarningsEpsBasis(next))}`;
    const when = readerReportWhen(next.date, abroad ? null : next.timing, releaseAt);
    const variants = [[when, estimate].filter(Boolean).join(", "), ...(when && estimate ? [when] : [])].filter(Boolean);
    figures.push({
      id: "next",
      label: earningsText("Next report"),
      value: `${earningsDate(next.date)}${next.timing ? ` ${earningsText(TIMING_LABEL[next.timing])}` : ""}`,
      detail: [next.dateStatus === "reported" ? null : reportDateLabel(next, earningsText), when, estimate, daysUntil(next.date, today)].filter(Boolean).join(", "),
      ...(variants.length ? { detailVariants: variants } : {}),
    });
    if (next.implied != null) {
      figures.push({
        id: "implied",
        label: earningsText("Implied"),
        value: impliedText(next.implied),
        detail: next.impliedExpiry ? tf("{date} expiry", { date: earningsDate(next.impliedExpiry) }) : undefined,
      });
    }
  }
  if (moves.length >= MIN_AVERAGE_REPORTS) {
    figures.push({ id: "average", label: earningsText("Avg move"), value: moveSize(mean(moves)), detail: tf("last {count}", { count: moves.length }) });
  }
  if (implied.length >= MIN_AVERAGE_REPORTS) {
    figures.push({ id: "average-implied", label: earningsText("Avg implied"), value: impliedText(mean(implied)), detail: tf("last {count}", { count: implied.length }) });
  }
  if (beats.length >= MIN_AVERAGE_REPORTS) {
    figures.push({
      id: "beats",
      label: earningsText("EPS beats"),
      // A beat is an actual above the estimate, a loss narrower than expected too (its surprise N/M).
      value: tf("{beats} of {total}", { beats: beats.filter((row) => row.epsActual! > row.epsEstimate!).length, total: beats.length }),
    });
  }
  return figures;
}

/** Oldest first, the order the bars read. */
export function chartRows(rows: readonly HistoryRow[]): HistoryRow[] {
  return rows.filter((row) => row.implied != null || row.move != null).toReversed();
}

/**
 * One slot per report, with an empty slot at each end so the outer bars sit
 * inside the plot. The moves are sizes: the table carries their direction.
 */
export function chartPoints(bars: readonly HistoryRow[], value: (row: HistoryRow) => number | null): TimeSeriesPoint[] {
  if (!bars.length) return [];
  const pad = (date: string, days: number) => scalarPoint(new Date(`${addDays(date, days)}T00:00:00Z`), null);
  return [
    pad(bars[0]!.date, -1),
    ...bars.map((row) => {
      const point = value(row);
      return scalarPoint(new Date(`${row.date}T00:00:00Z`), point == null ? null : point * 100);
    }),
    pad(bars.at(-1)!.date, 1),
  ];
}

/**
 * Each report's month and year under its bar ("Aug '24"); reports fall in any
 * month, so calendar ticks would miss them. Built from the report's ISO date,
 * not cut from a formatted day: "29 Oct" cut for its month read "29 24". Where
 * the bars are too close for every label, the axis drops ticks rather than run
 * them together.
 */
export function chartAxis(bars: readonly HistoryRow[]) {
  const slots = bars.length + 1;
  return {
    ticks: bars.map((row, index) => ({ label: getLanguage() === "zh-CN" ? row.date.slice(0, 7) : formatMonthYear(row.date), ratio: (index + 1) / slots })),
    formatCursor: (ratio: number) => {
      const row = bars[Math.max(0, Math.min(bars.length - 1, Math.round(ratio * slots) - 1))];
      return row ? earningsDate(row.date, true) : "";
    },
  };
}
