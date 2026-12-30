import type { DataTableColumn } from "../../../../components";
import { getTableWidth, TABLE_COLUMN_GAP } from "../../../../components/ui/table-layout";
import { getLanguage } from "../../../../i18n";
import { displayWidth, formatCompact, MISSING_VALUE, pickUnit, signedFixed } from "../../../../utils/format";
import type {
  ReportedRevenueBreakdownPeriod,
  RevenueBreakdownPayload,
  RevenueBreakdownPeriod,
  RevenueBreakdownRow,
  RevenueBreakdownView,
} from "../../../../api-client/revenue-breakdown";

/** What the pane says for a company whose filings do not split revenue. */
export const NO_BREAKDOWN_STATE = {
  title: "No revenue breakdown.",
  hint: "This company's filings do not split revenue by product, segment or region.",
};

/** Trend scales each row's bars to its own range, so shape reads at a glance. */
export type RevenueMode = "trend" | "actual" | "text";
export const REVENUE_MODES: { value: RevenueMode; label: string }[] = [
  { value: "trend", label: "Trend" },
  { value: "actual", label: "Actual" },
  { value: "text", label: "Text" },
];

export const VIEW_NOUNS: Record<RevenueBreakdownView, { label: string; plural: string }> = {
  product: { label: "Product", plural: "product" },
  segment: { label: "Segment", plural: "segment" },
  region: { label: "Region", plural: "region" },
};

type RevenueSortColumn = "label" | "trend" | "mix" | "revenue" | "ttm" | "share" | "yoy" | `q${number}`;
export interface RevenueSort {
  column: RevenueSortColumn;
  direction: "asc" | "desc";
}

export function revenuePeriodLabeler(periods: readonly RevenueBreakdownPeriod[]) {
  const annual = periods.findLast((period) => "kind" in period && period.kind === "annual");
  const yearEndMonth = annual ? Number(annual.end.slice(5, 7)) : 12;
  return (period: RevenueBreakdownPeriod): string => {
    if (!("kind" in period)) return `Q${period.fiscalQuarter} FY${String(period.fiscalYear).slice(-2)}`;
    const year = period.end.slice(0, 4);
    if (period.kind === "quarter") return `3M ${period.end.slice(0, 7)}`;
    if (period.kind === "annual") return `FY ${year}`;
    // Without a full year beside it a half may be either one of the company's year: name its last month.
    if (!annual) return `6M ${period.end.slice(0, 7)}`;
    return `H1 ${Number(period.end.slice(5, 7)) > yearEndMonth ? Number(year) + 1 : year}`;
  };
}

export function reportedPeriods(payload: RevenueBreakdownPayload) {
  return payload.periods.flatMap((period) => "kind" in period ? [period] : []);
}

export function filingPageUrl(filing: ReportedRevenueBreakdownPeriod["filing"]): string {
  if (filing.page === null) return filing.url;
  const url = new URL(filing.url);
  url.hash = `page=${filing.page}`;
  return url.href;
}

/**
 * Drop leading quarters no row was reported for, so a young company, or rows
 * a company only started disclosing (NVIDIA's Hyperscale), start at their
 * first quarter instead of a run of empty slots.
 */
export function reportedSpan(payload: RevenueBreakdownPayload): RevenueBreakdownPayload {
  const first = payload.periods.findIndex((_, index) =>
    payload.rows.some((row) => row.values[index] !== null));
  if (first <= 0) return payload;
  return {
    ...payload,
    periods: payload.periods.slice(first),
    total: payload.total.slice(first),
    rows: payload.rows.map((row) => ({ ...row, values: row.values.slice(first) })),
  };
}

/** Bar heights in 0..1, null where the quarter was not reported. */
export function barLevels(values: (number | null)[], mode: RevenueMode, sharedMax: number): (number | null)[] {
  const reported = values.filter((value): value is number => value !== null && value > 0);
  if (mode === "actual") {
    return values.map((value) =>
      value === null ? null : sharedMax > 0 ? Math.max(value > 0 ? 0.06 : 0, value / sharedMax) : 0);
  }
  const low = Math.min(...reported);
  const high = Math.max(...reported);
  return values.map((value) => {
    if (value === null) return null;
    if (value <= 0) return 0;
    // The row's lowest quarter still draws a quarter-height bar, so a reported
    // quarter never reads as an empty slot, and a flat row reads as a line.
    return high > low ? 0.25 + 0.75 * ((value - low) / (high - low)) : 0.6;
  });
}

export function sharedMaximum(rows: RevenueBreakdownRow[]): number {
  let max = 0;
  for (const row of rows) for (const value of row.values) if (value !== null && value > max) max = value;
  return max;
}

/** Three significant figures: 54.3B, 246B, 7.88B, 380M. */
export function revenueAmount(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return MISSING_VALUE;
  const locale = getLanguage();
  if (locale === "zh-CN" || locale === "zh-TW") return formatCompact(value, { locale });
  const abs = Math.abs(value);
  const [divisor, suffix] = abs >= 1e12 ? [1e12, "T"] : abs >= 1e9 ? [1e9, "B"] : abs >= 1e6 ? [1e6, "M"] : abs >= 1e3 ? [1e3, "K"] : [1, ""];
  const scaled = abs / divisor;
  const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
  return `${value < 0 ? "-" : ""}${scaled.toFixed(digits)}${suffix}`;
}

const SCALE_WORDS: Record<string, string> = { K: "thousands", M: "millions", B: "billions", T: "trillions" };

/**
 * One scale for a report table's amounts, its largest one's, so a 0.0 never sits beside a 5.52M: `unit`
 * names it once ("USD millions") and `format` prints each amount in it, with one count of decimals down the
 * table (179.3 and 0.0, or 54.32 and 7.88). An amount too small for that many decimals keeps two significant
 * digits (0.030), so only a true zero reads 0.0. The pane keeps each amount's own suffix (`revenueAmount`).
 */
export function revenueScale(values: ReadonlyArray<number | null>, currency: string | null): { unit: string; format: (value: number | null) => string } {
  const amounts = values.filter((value): value is number => value !== null && Number.isFinite(value));
  const { suffix, divisor } = pickUnit(amounts);
  const digits = Math.max(0, ...amounts.map((value) => Math.abs(value) / divisor)) >= 100 ? 1 : 2;
  const format = (value: number | null) => {
    if (value === null || !Number.isFinite(value)) return revenueAmount(null);
    const scaled = value / divisor;
    if (scaled === 0 || Number(scaled.toFixed(digits)) !== 0) return scaled.toFixed(digits);
    // Two significant digits: as many decimals as the first one's place, and one more.
    return scaled.toFixed(Math.min(20, 1 - Math.floor(Math.log10(Math.abs(scaled)))));
  };
  return { unit: [currency?.trim(), SCALE_WORDS[suffix]].filter(Boolean).join(" "), format };
}

export const sharePercent = (value: number | null) =>
  value === null ? MISSING_VALUE : `${(value * 100).toFixed(1)}%`;

export const growthPercent = (value: number | null) =>
  value === null ? MISSING_VALUE : `${signedFixed(value * 100, 1)}%`;

function sortValue(row: RevenueBreakdownRow, column: RevenueSortColumn): number | string | null {
  if (column === "label") return row.label.toLowerCase();
  if (column === "trend") {
    // Growth across the quarters shown, first reported to last.
    const reported = row.values.filter((value): value is number => value !== null);
    const first = reported[0];
    return reported.length > 1 && first !== undefined && first > 0 ? reported.at(-1)! / first - 1 : null;
  }
  if (column === "revenue") return row.values.at(-1) ?? null;
  if (column === "ttm") return row.ttm;
  if (column === "share" || column === "mix") return row.share;
  if (column === "yoy") return row.yoy;
  return row.values[Number(column.slice(1))] ?? null;
}

/** Sorted rows; unreported values go last either way. */
export function sortRevenueRows(rows: RevenueBreakdownRow[], sort: RevenueSort): RevenueBreakdownRow[] {
  const sign = sort.direction === "asc" ? 1 : -1;
  return [...rows].sort((left, right) => {
    const a = sortValue(left, sort.column);
    const b = sortValue(right, sort.column);
    if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
    return (a < b ? -1 : a > b ? 1 : 0) * sign;
  });
}

export function nextRevenueSort(current: RevenueSort, column: string): RevenueSort {
  const id = column as RevenueSortColumn;
  if (current.column === id) return { column: id, direction: current.direction === "desc" ? "asc" : "desc" };
  return { column: id, direction: id === "label" ? "asc" : "desc" };
}

export const BAR_CELLS_PER_QUARTER = 2;
const NUMBER_WIDTH = 9;
/** Past this a longer share bar adds ink, not resolution (the debt wall's cap). */
export const MIX_BAR_MAX_WIDTH = 48;
/** Under this the share bars are too short to compare, and the names keep the room. */
const MIX_BAR_MIN_WIDTH = 10;
/** Cells the table's body keeps for its scrollbar. */
const SCROLLBAR_RESERVE = 2;

/**
 * Bar lengths in 0..1 for the latest period's shares, measured against the
 * largest row so the eye compares lengths down the column; null where the
 * company gave no share, and nothing for a negative line (eliminations).
 */
export function mixLevels(rows: readonly RevenueBreakdownRow[]): Map<string, number | null> {
  const largest = Math.max(0, ...rows.map((row) => row.share ?? 0));
  return new Map(rows.map((row) => [
    row.key,
    row.share === null ? null : largest > 0 ? Math.max(0, row.share) / largest : 0,
  ]));
}

/**
 * The table's columns. A US filer's quarters draw as a run of bars after the
 * names. A company listed abroad (`reported`) mixes quarters, halves and
 * years, with no even run to draw, so in a pane `width` cells wide the same
 * place holds each row's share of the latest period as one bar (`Mix`). The
 * bar takes only the room the names leave: in a pane too narrow for both, for
 * a company with one line, or without a `width`, the table is names and
 * figures.
 */
export function revenueColumns(
  payload: RevenueBreakdownPayload,
  mode: RevenueMode,
  periodLabel = revenuePeriodLabeler(payload.periods),
  width?: number,
  /** Cells the names column keeps for a line the pane writes in it (the terminal's upgrade line). */
  labelFloor = 0,
): DataTableColumn[] {
  const latest = payload.periods.at(-1)!;
  const first = payload.periods[0]!;
  const reported = "kind" in latest;
  // Reported periods scroll past the names, so a wide pane gives a long name more room.
  const longestLabel = reported ? Math.max(34, Math.floor((width ?? 0) * 0.4)) : 34;
  const labelWidth = Math.max(labelFloor, Math.min(longestLabel, Math.max(12, ...payload.rows.map((row) => displayWidth(row.label) + 2))));
  const history: DataTableColumn[] = mode === "text" || reported
    ? payload.periods.slice(0, -1).map((period, index) => ({
      id: `q${index}`,
      label: periodLabel(period),
      width: NUMBER_WIDTH,
      align: "right" as const,
    }))
    : [{
      id: "trend",
      label: payload.periods.length > 1 ? `${periodLabel(first)} – ${periodLabel(latest)}` : periodLabel(latest),
      width: Math.max(18, payload.periods.length * BAR_CELLS_PER_QUARTER + 1),
      align: "left" as const,
      // Spare width goes to the bars, which sit right after the names.
      flexGrow: 1,
    }];
  const figures: DataTableColumn[] = [
    ...history,
    { id: "revenue", label: periodLabel(latest), width: NUMBER_WIDTH, align: "right" },
    ...(!reported ? [{ id: "ttm", label: "TTM", width: NUMBER_WIDTH - 1, align: "right" as const }] : []),
    { id: "share", label: "% Total", width: NUMBER_WIDTH, align: "right" },
    ...(!reported ? [{ id: "yoy", label: "YoY", width: NUMBER_WIDTH - 1, align: "right" as const }] : []),
  ];
  const label: DataTableColumn = { id: "label", label: VIEW_NOUNS[payload.view].label, width: labelWidth, align: "left" };
  // One line (a single operating segment) has no mix to compare. The Trend, Actual and Text switch is a US
  // filer's: a reported table has no run of quarters to turn into text.
  const compared = payload.rows.filter((row) => (row.share ?? 0) > 0).length > 1;
  if (reported && compared && width !== undefined) {
    // Beside the bars the names no longer grow, so they are set whole, however long the longest is.
    const whole = { ...label, width: Math.max(labelWidth, ...payload.rows.map((row) => displayWidth(row.label) + 1)) };
    const room = Math.floor(width) - SCROLLBAR_RESERVE - getTableWidth([whole, ...figures]) - TABLE_COLUMN_GAP;
    if (room >= MIX_BAR_MIN_WIDTH) {
      return [
        whole,
        // Spare width goes to the bars, which sit right after the names, where a US filer's quarters do.
        {
          id: "mix", label: "Mix", title: `Share of ${periodLabel(latest)} revenue, against the largest row`,
          width: Math.min(MIX_BAR_MAX_WIDTH, room), align: "left", flexGrow: 1,
        },
        ...figures,
      ];
    }
  }
  return [{ ...label, ...(mode === "text" || reported ? { flexGrow: 1 } : {}) }, ...figures];
}
