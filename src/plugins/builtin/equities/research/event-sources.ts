import type { DataProvider } from "../../../../types/data-provider";
import type {
  AnalystResearchData,
  CorporateActionsData,
  TickerFinancials,
} from "../../../../types/financials";
import { formatEventMetric, isFundListing, type EventSummaryFigure } from "./event-model";
import { fundCorporateActions } from "../../../../market-data/fund-actions";
import type { HeadlessBundleSection, HeadlessPaneColumn } from "../../../../types/headless";
import type { EarningsQuarter } from "./event-charts";
import { loadAnalystResearch, loadCorporateActions } from "./client";
import { MISSING_VALUE, formatPercent, formatPercentRaw } from "../../../../utils/format";
import { NOT_MEANINGFUL_TEXT } from "../../../../utils/growth";
import { loadEarningsCalendar } from "../earnings/data/cache";
import { calendarEventOf, listingDay, withResolvedEarnings } from "../../shared/earnings-calendar";
import { parsePublicTickerKey } from "../../../../utils/exchanges";
import { logFailure } from "../../../../utils/log-failure";
import { GLOOMBERB_CLOUD_PROVIDER_ID } from "../../../../sources/gloomberb-cloud/normalizers";
import { loadEarningsHistory } from "../earnings/client";
import { historyRows } from "../earnings/history-model";
import type { EarningsEvent } from "../../../../types/data-provider";
import type { EarningsHistoryPayload } from "../../../../api-client/earnings";
import type { EventFinancials } from "./event-model";

const needsEstimateBasis = (row: CorporateActionsData["earnings"][number], today: string) =>
  row.date >= today && row.dateStatus !== "reported" && row.epsActual == null && row.epsBasis == null && row.epsEstimate != null;

export function needsEventHistory(actions: CorporateActionsData | null, financials: EventFinancials | null, today: string): boolean {
  if (actions?.providerId !== GLOOMBERB_CLOUD_PROVIDER_ID) return false;
  if (actions.earnings.some((row) => needsEstimateBasis(row, today))) return true;
  const latest = actions.earnings.find((row) => row.dateStatus === "reported" && row.dateType === "announcement" && row.fiscalPeriod);
  return !!latest && !latest.reportedRevenue && !financials?.quarterlyStatements?.some((statement) =>
    statement.date.slice(0, 7) === latest.fiscalPeriod && statement.totalRevenue != null);
}

export function supplementEventEarnings(
  actions: CorporateActionsData, payload: EarningsHistoryPayload, today: string, calendar: EarningsEvent | null,
): CorporateActionsData {
  const next = historyRows(payload, today, calendar).find((row) => row.epsActual == null && row.upcoming);
  return { ...actions, earnings: actions.earnings.map((row) => {
    if (needsEstimateBasis(row, today) && next?.epsBasis && row.date === next.date && row.epsEstimate === next.epsEstimate
      && (row.epsAnalysts ?? null) === next.epsAnalysts && (!row.currency || !next.currency || row.currency === next.currency)
      && (!row.fiscalPeriod || !next.fiscalPeriod || row.fiscalPeriod === next.fiscalPeriod)) {
      return { ...row, epsBasis: next.epsBasis };
    }
    if (row.reportedRevenue || row.dateStatus !== "reported" || row.dateType !== "announcement" || !row.fiscalPeriod) return row;
    const report = payload.reports.find((report) => report.date === row.date && report.fiscalPeriod === row.fiscalPeriod
      && report.dateStatus === "reported" && (report.periodKind == null || report.periodKind === "quarter"));
    return report?.reportedRevenue ? { ...row, reportedRevenue: { ...report.reportedRevenue, periodKind: "quarter", fiscalPeriod: row.fiscalPeriod } } : row;
  }) };
}

export async function fillEventEarningsFromHistory(
  actions: CorporateActionsData, symbol: string, today: string, calendar: EarningsEvent | null, force = false,
): Promise<CorporateActionsData> {
  try {
    const { payload } = await loadEarningsHistory(symbol, force, 3);
    return supplementEventEarnings(actions, payload, today, calendar);
  } catch (error) {
    return logFailure("research.events", "Could not supplement events from earnings history", actions)(error);
  }
}

function metricFormat(currencyKey: "epsCurrency" | "revenueCurrency", kind: "eps" | "revenue") {
  return (value: unknown, row: Record<string, unknown>) => {
    const currency = row[currencyKey];
    return formatEventMetric(value == null ? undefined : Number(value), typeof currency === "string" ? currency : undefined, kind);
  };
}

/** The columns of both event reports, corporate actions and earnings estimates. */
export const EVENT_COLUMNS = [
  { key: "date", header: "Date" },
  { key: "status", header: "Event" },
  { key: "period", header: "Period" },
  { key: "qEps", header: "Q EPS", align: "right" as const, format: metricFormat("epsCurrency", "eps") },
  { key: "epsBasis", header: "Actual EPS basis" },
  { key: "epsEstimate", header: "EPS est", align: "right" as const, format: metricFormat("epsCurrency", "eps") },
  { key: "epsEstimateBasis", header: "Est basis" },
  { key: "qRevenue", header: "Q revenue", align: "right" as const, format: metricFormat("revenueCurrency", "revenue") },
  { key: "annualEps", header: "Annual EPS", align: "right" as const, format: metricFormat("epsCurrency", "eps") },
  { key: "annualRevenue", header: "Annual revenue", align: "right" as const, format: metricFormat("revenueCurrency", "revenue") },
  { key: "value", header: "Value", align: "right" as const },
  { key: "detail", header: "Detail" },
];

/** The figures over the events views (buildNextUp, buildEarningsHeader), as the text reports print them under their rows. */
export function eventSummarySection(figures: readonly EventSummaryFigure[]): HeadlessBundleSection {
  return {
    title: "Next up",
    entries: figures.map((figure) => ({
      key: figure.id, label: figure.label, value: figure.value,
      formatted: figure.detail ? `${figure.value}  ${figure.detail}` : figure.value,
    })),
  };
}

export const QUARTER_TEXT_COLUMNS: HeadlessPaneColumn[] = [
  { key: "date", header: "Date" },
  { key: "period", header: "Quarter" },
  { key: "eps", header: "EPS", align: "right" },
  { key: "basis", header: "EPS basis" },
  { key: "estimate", header: "Est", align: "right" },
  { key: "estimateBasis", header: "Est basis" },
  { key: "surprise", header: "Surprise", align: "right" },
  { key: "revenue", header: "Revenue", align: "right" },
  { key: "detail", header: "Detail" },
];

export function quarterTextRows(quarters: readonly EarningsQuarter[]): Record<string, string>[] {
  return quarters.map((quarter) => ({
    date: quarter.date, period: quarter.period,
    eps: quarter.upcoming ? "" : formatEventMetric(quarter.eps, quarter.epsCurrency, "eps"),
    basis: quarter.basis ?? "",
    estimate: formatEventMetric(quarter.estimate, quarter.epsCurrency, "eps"),
    estimateBasis: quarter.estimateBasis ?? "",
    surprise: quarter.upcoming ? "" : quarter.surpriseNotMeaningful ? NOT_MEANINGFUL_TEXT
      : quarter.surprisePercent != null ? formatPercentRaw(quarter.surprisePercent) : MISSING_VALUE,
    revenue: quarter.upcoming ? "" : formatEventMetric(quarter.revenue, quarter.revenueCurrency, "revenue"),
    detail: quarter.detail,
  }));
}

/**
 * The columns of the earnings estimates report, as its pane heads them: what corporate actions
 * call Value is a reported quarter's EPS surprise or an estimate's growth over the year-ago
 * figure, each in a column of its own.
 */
export const EARNINGS_ESTIMATE_COLUMNS = [
  ...EVENT_COLUMNS.filter((column) => column.key !== "value" && column.key !== "detail"),
  {
    // Against a loss or zero estimate the surprise is N/M, as EVTS and ERN print it: JSON has null and
    // `surpriseNotMeaningful`, CSV an empty cell with `n/m` in its status column.
    key: "surprisePercent", header: "EPS surp", align: "right" as const,
    format: (value: unknown, row: Record<string, unknown>) => typeof value !== "number" && row.surpriseNotMeaningful === true
      ? NOT_MEANINGFUL_TEXT.toLowerCase() : value == null ? MISSING_VALUE : formatPercentRaw(Number(value)),
    textFormat: (value: unknown, row: Record<string, unknown>) => typeof value !== "number" && row.surpriseNotMeaningful === true
      ? NOT_MEANINGFUL_TEXT : value == null ? MISSING_VALUE : formatPercentRaw(Number(value)),
  },
  {
    // Off a year-ago figure at or below zero the growth is N/M (`estimateGrowthNotMeaningful`), as the pane says.
    key: "estimateGrowth", header: "YoY growth", align: "right" as const,
    format: (value: unknown, row: Record<string, unknown>) => typeof value !== "number" && row.estimateGrowthNotMeaningful === true
      ? NOT_MEANINGFUL_TEXT.toLowerCase() : value == null ? MISSING_VALUE : formatPercent(Number(value)),
    // The text says which figure grew, as the pane does; exports keep the percent a number.
    textFormat: (value: unknown, row: Record<string, unknown>) => {
      const metric = row.estimateGrowthMetric === "revenue" ? "rev" : "EPS";
      if (typeof value !== "number" && row.estimateGrowthNotMeaningful === true) return `${NOT_MEANINGFUL_TEXT} ${metric}`;
      return value == null ? MISSING_VALUE : `${formatPercent(Number(value))} ${metric}`;
    },
  },
  { key: "detail", header: "Detail" },
];

export interface EventSources {
  actions: CorporateActionsData | null;
  estimates: AnalystResearchData | null;
  financials: TickerFinancials | null;
  currency: string;
  /** Why a source failed; null when it answered or the provider does not offer it. */
  actionsError: string | null;
  estimatesError: string | null;
  financialsError: string | null;
}

function settledError(result: PromiseSettledResult<unknown>): string | null {
  if (result.status === "fulfilled") return null;
  return result.reason instanceof Error ? result.reason.message : String(result.reason);
}

/**
 * Corporate actions, analyst research and financials together; one failing
 * leaves the others. The earnings rows are resolved against the earnings
 * calendar on the listing's own day (`listingDay`: SIE:XETRA's report has
 * passed once Berlin's day has), so the next report reads as `earnings` and
 * ERN give it.
 */
export async function loadEventSources(
  provider: DataProvider,
  symbol: string,
  today?: string,
): Promise<EventSources> {
  const listingRead = Promise.allSettled([
    provider.getCorporateActions ? loadCorporateActions(provider, symbol, "") : null,
    provider.getTickerFinancials(symbol, ""),
  ]).then(([actions, financials]) => {
    const recordedActions = actions.status === "fulfilled" ? actions.value : null;
    const financialsData = financials.status === "fulfilled" ? financials.value : null;
    return { actions, financials, recordedActions, financialsData, fund: isFundListing(financialsData, recordedActions) };
  });
  const [calendar, estimates] = await Promise.allSettled([
    loadEarningsCalendar(provider, [symbol]),
    listingRead.then(({ fund }) => !fund && provider.getAnalystResearch ? loadAnalystResearch(provider, symbol, "") : null),
  ]);
  const { actions, financials, recordedActions, financialsData, fund } = await listingRead;
  today ??= listingDay(parsePublicTickerKey(symbol).exchange || recordedActions?.exchange || financialsData?.quote?.listingExchangeName);
  const event = calendar.status === "fulfilled" ? calendarEventOf(calendar.value.events, symbol) : null;
  let actionsData = recordedActions ? (fund ? fundCorporateActions(recordedActions) : withResolvedEarnings(recordedActions, event, today)) : null;
  if (actionsData && !fund && needsEventHistory(actionsData, financialsData, today)) actionsData = await fillEventEarningsFromHistory(actionsData, symbol, today, event);
  const estimatesData = !fund && estimates.status === "fulfilled" ? estimates.value : null;
  return {
    actions: actionsData,
    estimates: estimatesData,
    financials: financialsData,
    currency: actionsData?.currency ?? estimatesData?.currency ?? financialsData?.quote?.currency ?? "",
    actionsError: settledError(actions),
    estimatesError: fund ? null : settledError(estimates),
    financialsError: settledError(financials),
  };
}
