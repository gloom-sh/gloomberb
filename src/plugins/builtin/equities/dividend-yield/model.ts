import type { DataTableColumn } from "../../../../components";
import { getTableWidth, hasMeaningfulTableHorizontalOverflow } from "../../../../components/ui/table-layout";
import { compareSortValues, type SortDirection } from "../../../../utils/sort-values";
import { displayWidth } from "../../../../utils/format";
import { dividendAmountDigits, dividendRowStatus, formatDeclaredAmount, formatDividendRowAmount, formatTrailingCash, formatYearChange, recentAmountDigits, recentRows, type DividendAmountDigits, type DividendRow } from "./view";

export type DividendColumnId = "exDate" | "amount" | "yearChange" | "trailingCash" | "declared" | "currency" | "status" | "source";
export type DividendColumn = DataTableColumn & { id: DividendColumnId };

export interface DividendSortPreference {
  columnId: DividendColumnId | null;
  direction: SortDirection;
}

export const DEFAULT_SORT_PREFERENCE: DividendSortPreference = {
  columnId: "exDate",
  direction: "desc",
};

/**
 * The amount sits beside its ex-date, and in the room the pane has left what it says about the dividend:
 * its change on the year before, and the year's cash it brings the trailing total to.
 */
export function buildDividendColumns(rows: readonly Pick<DividendRow, "exDate" | "amount" | "currency" | "declared" | "source" | "cashEstimate" | "combined" | "special" | "pending" | "sourceScheduleUrl" | "yearChange" | "trailingCash">[] = [], converted = false, subUnit?: string, paneWidth?: number): DividendColumn[] {
  const mixed = new Set(rows.map((row) => row.currency)).size > 1;
  const digits = recentAmountDigits(rows, converted, subUnit);
  const declared = rows.flatMap((row) => row.declared ? [row.declared] : []);
  const declaredDigits = dividendAmountDigits(declared);
  const columns: DividendColumn[] = [
    { id: "exDate", label: "EX-DATE", width: 11, align: "left" },
    { id: "amount", label: "AMOUNT", width: Math.max(12, ...rows.map((row) => displayWidth(formatDividendRowAmount(row, converted, subUnit, digits)))), align: "right" },
    ...(declared.length ? [{ id: "declared" as const, label: "DECLARED", width: Math.max(10, ...declared.map((entry) => displayWidth(formatDeclaredAmount(entry, declaredDigits)))), align: "right" as const }] : []),
    ...(mixed ? [{ id: "currency" as const, label: "CCY", width: 6, align: "left" as const }] : []),
    ...(rows.some((row) => row.pending) ? [{ id: "status" as const, label: "STATUS", width: 10, align: "left" as const }] : []),
  ];
  // By the table's own count of an overflow, in the pane less the cell of its scrollbar.
  const fits = (list: DividendColumn[]) => paneWidth === undefined || !hasMeaningfulTableHorizontalOverflow(getTableWidth(list), paneWidth - 1);
  const trend = trendColumns(rows, digits, converted, subUnit);
  // The figures beside the amount go before the source does, the running total first.
  const withTrend = (list: DividendColumn[]) => {
    const [exDate, amount, ...rest] = list;
    return [trend, trend.slice(0, 1)].map((extra) => [exDate!, amount!, ...extra, ...rest]).find(fits) ?? list;
  };
  const widths = sourceColumnWidths(rows);
  if (!widths.length) return withTrend(columns);
  const source = (width: number): DividendColumn[] => [...columns, { id: "source", label: "SOURCE", width, align: "left" }];
  return withTrend(source(widths.find((width) => fits(source(width))) ?? widths.at(-1)!));
}

/** The year-on-year change, then the trailing cash; each only where a recent row has one. */
function trendColumns(rows: readonly Pick<DividendRow, "exDate" | "currency" | "yearChange" | "trailingCash">[], digits: DividendAmountDigits, converted: boolean, subUnit?: string): DividendColumn[] {
  const recent = recentRows(rows);
  const widest = (label: string, texts: string[]) => Math.max(displayWidth(label), ...texts.map(displayWidth));
  return [
    ...(recent.some((row) => row.yearChange != null) ? [{ id: "yearChange" as const, label: "YOY", title: "Change from the payment a year earlier",
      width: widest("YOY", rows.map(formatYearChange)), align: "right" as const }] : []),
    ...(recent.some((row) => row.trailingCash != null) ? [{ id: "trailingCash" as const, label: "TTM", title: "Paid in the 12 months to that ex-date",
      width: widest("TTM", rows.map((row) => formatTrailingCash(row, digits, converted, subUnit))), align: "right" as const }] : []),
  ];
}

/** The second link of a sourced row: the timetable its publisher issued apart from the cash notice. */
export const SCHEDULE_LINK_LABEL = "Schedule";
/** A publisher's room in the source column, as wide as the longest fund sponsor's name. */
const PUBLISHER_WIDTH = 12;

/** The cells a sourced row's links take: its publisher's, and with `schedule` the schedule's a cell after it. */
export function sourceLinksWidth(row: Pick<DividendRow, "source" | "sourceScheduleUrl">, schedule = !!row.sourceScheduleUrl): number {
  return displayWidth(row.source ?? "") + (schedule && row.sourceScheduleUrl ? 1 + displayWidth(SCHEDULE_LINK_LABEL) : 0);
}

/** The widths the source column can take, widest first, none without a sourced row. */
function sourceColumnWidths(rows: readonly Pick<DividendRow, "source" | "sourceScheduleUrl">[]): number[] {
  const sourced = rows.filter((row) => row.source);
  if (!sourced.length) return [];
  if (!sourced.some((row) => row.sourceScheduleUrl)) return [PUBLISHER_WIDTH];
  const links = Math.max(...sourced.map((row) => sourceLinksWidth(row)));
  return [
    Math.max(links, PUBLISHER_WIDTH + 1 + displayWidth(SCHEDULE_LINK_LABEL)),
    links,
    Math.max(...sourced.map((row) => sourceLinksWidth(row, false))),
  ];
}

function getSortValue(columnId: DividendColumnId, row: DividendRow): string | number | null {
  switch (columnId) {
    case "exDate": return row.exDate;
    case "amount": return row.amount;
    case "yearChange": return row.yearChange ?? null;
    case "trailingCash": return row.trailingCash ?? null;
    case "declared": return row.declared?.amount ?? null;
    case "currency": return row.currency;
    case "status": return dividendRowStatus(row);
    case "source": return row.source ?? null;
  }
}

export function sortRows(
  rows: DividendRow[],
  sortPreference: DividendSortPreference,
): DividendRow[] {
  if (!sortPreference.columnId) return rows;
  return [...rows].sort((left, right) => compareSortValues(
    getSortValue(sortPreference.columnId!, left),
    getSortValue(sortPreference.columnId!, right),
    sortPreference.direction,
  ));
}
