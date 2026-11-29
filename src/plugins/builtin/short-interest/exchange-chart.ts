import type { BalanceVenue } from "../../../api-client/exchange-short-balances";
import { formatPercentAxis } from "../../../components/chart-table/axis";
import type { CompositeAxisValueFormatter } from "../../../components/chart/composite/format";
import type { CompositeAxisDomain } from "../../../components/chart/composite/types";
import { scalarPoint, staticSeries } from "../../../components/chart/static/series";
import type { ResolvedSeries } from "../../../time-series/types";
import { formatCompact } from "../../../utils/format";
import { sgxVolumeColumns } from "../short-volume/sgx";
import { balanceColumns } from "./exchange-balances";
import { formatSharesAxis } from "./model";
import { sfcColumns } from "./sfc";

export type ExchangeReportVenue = BalanceVenue | "HKEX" | "JPX" | "SGX";
/** One row of a venue's report, as its table lists it. */
export type ExchangeReportRow = { day: string; sourceUrl: string } & Record<string, number | string | null>;

/** Fewer points than this are no trend: the band is left to the table. */
const CHART_MIN_POINTS = 3;
/** JPX publishes a seller's position while it is at least this share of the shares outstanding. */
const JPX_PUBLISHED_FROM_PERCENT = 0.5;
/** Two balances share an axis unless one is under this share of the other, where it would draw as a flat line. */
const SHARED_AXIS_LEVEL_SHARE = 0.1;
const SHARES = "shares";
const PERCENT = "percent";

type ReportColumn = { key: string; header: string };

/**
 * What each venue's chart plots, by its table column: the outstanding short
 * position where the venue reports one, both of Taiwan's balances, and the
 * day's shares sold short on SGX, which reports sales and no balance. JPX
 * lists sellers, not a balance, so its chart adds them up (`jpxDisclosedTotals`).
 */
function venueMeasures(venue: Exclude<ExchangeReportVenue, "JPX">): { columns: readonly ReportColumn[]; keys: readonly string[]; style?: ResolvedSeries["style"] } {
  if (venue === "HKEX") return { columns: sfcColumns, keys: ["shares"] };
  if (venue === "SGX") return { columns: sgxVolumeColumns, keys: ["shortVolume"], style: "columns" };
  const columns = balanceColumns(venue);
  if (venue === "KRX" || venue === "KOSDAQ") return { columns, keys: ["netShort"] };
  return venue === "SSE" || venue === "SZSE" ? { columns, keys: ["outstanding"] } : { columns, keys: ["marginBalance", "sblBalance"] };
}

const dayDate = (day: unknown): Date | null => {
  if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const date = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? null : date;
};
const finite = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/**
 * Where a table row sits on its chart: the trading or reporting day, and for
 * a JPX disclosure the day the position was calculated, which is the day the
 * disclosed total changes.
 */
export function exchangeRowDate(venue: ExchangeReportVenue, row: ExchangeReportRow): Date | null {
  return dayDate(venue === "JPX" ? row.calculated : row.day);
}

/**
 * The published short positions in a JPX-listed stock by position date,
 * oldest first: each seller's latest disclosed share of the shares
 * outstanding, added up across sellers.
 *
 * A seller's row also states its report before (`priorDate`, `priorPercent`),
 * so a seller counts from the first position date on, before its first row
 * here. A position counts while it is at least 0.5%: JPX publishes one last
 * report when it falls below and nothing after, so a seller under the
 * threshold adds nothing rather than a figure that only gets older. A fund a
 * seller reports apart is a position of its own.
 */
export function jpxDisclosedTotals(rows: readonly ExchangeReportRow[]): { day: string; percent: number }[] {
  const bySeller = new Map<string, Map<string, number>>();
  const stepsOf = (row: ExchangeReportRow) => {
    const key = [row.seller, row.contractor, row.fund].map((part) => part ?? "").join("\u001f");
    let steps = bySeller.get(key);
    if (!steps) bySeller.set(key, steps = new Map());
    return steps;
  };
  const dated = rows.filter((row) => dayDate(row.calculated) && finite(row.percent) !== null);
  for (const row of dated) {
    const prior = finite(row.priorPercent);
    const steps = stepsOf(row);
    if (dayDate(row.priorDate) && prior !== null && !steps.has(row.priorDate as string)) steps.set(row.priorDate as string, prior);
  }
  // A later disclosure of the same position date corrects the earlier one.
  const disclosed = dated.toSorted((left, right) => left.day.localeCompare(right.day) || Number(left.line ?? 0) - Number(right.line ?? 0));
  for (const row of disclosed) stepsOf(row).set(row.calculated as string, row.percent as number);

  const sellers = [...bySeller.values()].map((steps) => [...steps].sort(([left], [right]) => left.localeCompare(right)));
  const days = [...new Set(dated.map((row) => row.calculated as string))].sort();
  return days.map((day) => {
    let total = 0;
    for (const steps of sellers) {
      const held = steps.findLast(([at]) => at <= day)?.[1] ?? 0;
      if (held >= JPX_PUBLISHED_FROM_PERCENT) total += held;
    }
    return { day, percent: Number(total.toFixed(4)) };
  });
}

function median(values: readonly number[]): number {
  const sorted = values.toSorted((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/**
 * The chart over a venue's report, oldest first, each series named as its
 * table column is. Fewer than three points draw nothing.
 */
export function exchangeChartSeries(
  venue: ExchangeReportVenue,
  rows: readonly ExchangeReportRow[],
  palette: { warning: string; text: string },
): ResolvedSeries[] {
  if (venue === "JPX") {
    const totals = jpxDisclosedTotals(rows);
    if (totals.length < CHART_MIN_POINTS) return [];
    return [{
      ...staticSeries(totals.map((total) => scalarPoint(dayDate(total.day)!, total.percent)),
        { id: "disclosed-percent", label: "Disclosed % outstanding", color: palette.warning, calendarSpaced: true }),
      unit: "%", unitGroup: PERCENT,
    }];
  }
  const { columns, keys, style } = venueMeasures(venue);
  const oldest = rows
    .flatMap((row) => { const date = exchangeRowDate(venue, row); return date ? [{ row, date }] : []; })
    .sort((left, right) => left.date.getTime() - right.date.getTime());
  const colors = [palette.warning, palette.text];
  const series = keys.flatMap((key, index): ResolvedSeries[] => {
    const points = oldest.map(({ row, date }) => scalarPoint(date, finite(row[key])));
    if (points.filter((point) => point.value != null).length < CHART_MIN_POINTS) return [];
    return [{
      ...staticSeries(points, { id: key, label: columns.find((column) => column.key === key)?.header ?? key, color: colors[index]!, style, calendarSpaced: true }),
      unit: SHARES, unitGroup: SHARES,
    }];
  });
  if (series.length !== 2) return series;
  // Taiwan's margin balance is often a sliver of the lending one. An order
  // apart, each reads on an axis of its own, in the order the legend names them.
  const [first, second] = series.map((entry) => median(entry.points.flatMap((point) => point.value ?? [])));
  if (Math.min(first!, second!) >= Math.max(first!, second!) * SHARED_AXIS_LEVEL_SHARE) return series;
  return series.map((entry, index) => ({ ...entry, axis: index === 0 ? "left" : "right" }));
}

/** A legend value in its table column's unit: `112.12M` shares, `13.14%` of the shares outstanding. */
export function exchangeChartValue(value: number, series?: Pick<ResolvedSeries, "unitGroup">): string {
  return series?.unitGroup === PERCENT ? `${value.toFixed(2)}%` : formatCompact(value);
}

/** Share counts as the US settlements chart reads them (`110M` on the ticks, `112.12M` on the cursor's tag); JPX's total in percent. */
export const exchangeAxisValue: CompositeAxisValueFormatter = Object.assign(
  (value: number, domain: CompositeAxisDomain) => (domain.unitGroup === PERCENT ? formatPercentAxis : formatSharesAxis)(value, domain),
  { tag: (value: number, domain: CompositeAxisDomain) => (domain.unitGroup === PERCENT ? formatPercentAxis : formatSharesAxis).tag!(value, domain) },
);
