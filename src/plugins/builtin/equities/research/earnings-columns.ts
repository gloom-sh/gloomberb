import type { DataTableColumn } from "../../../../components";
import { fitChartTableColumns } from "../../../../components/chart-table/layout";
import { markHiddenTableColumns } from "../../../../components/ui/table-layout";
import { epsBasisWords } from "../../shared/earnings-report";
import type { EarningsQuarter } from "./event-charts";

type QuarterColumnId = "date" | "period" | "eps" | "basis" | "estimate" | "estimateBasis" | "surprise" | "revenue" | "detail";
export type QuarterColumn = DataTableColumn & { id: QuarterColumnId };

/**
 * The columns with something to say in these quarters: a surprise only where one is known, the estimate's basis only
 * where a reported quarter states it (the next one's is said over the chart). The basis gives way before the quarter's
 * name and its revenue. Show All Columns and the exports keep every column.
 */
export function quarterColumns(width: number, epsUnit: string | undefined, revenueUnit: string | undefined, quarters: readonly EarningsQuarter[]): QuarterColumn[] {
  const heading = (label: string, unit: string | undefined) => (unit ? `${label} ${unit}` : label);
  const eps = heading("EPS", epsUnit);
  const columns: QuarterColumn[] = [
    { id: "date", label: "DATE", width: 11, align: "left" },
    { id: "period", label: "QUARTER", width: 9, align: "left" },
    { id: "eps", label: eps, width: Math.max(7, eps.length), align: "right" },
    { id: "basis", label: "EPS BASIS", width: 12, align: "left", mayBeBlank: true, omitWhenEmpty: true },
    { id: "estimate", label: "EST", width: 7, align: "right" },
    { id: "estimateBasis", label: "EST BASIS", width: 12, align: "left", mayBeBlank: true, omitWhenEmpty: true },
    { id: "surprise", label: "SURPRISE", width: 9, align: "right", omitWhenEmpty: true },
    { id: "revenue", label: heading("REVENUE", revenueUnit), width: Math.max(9, heading("REVENUE", revenueUnit).length), align: "right" },
    { id: "detail", label: "DETAIL", width: 16, align: "left", flexGrow: 1 },
  ];
  const reported = quarters.filter((quarter) => !quarter.upcoming);
  const unsaid = new Set<QuarterColumnId>([
    ...(reported.some((quarter) => quarter.surprisePercent != null || quarter.surpriseNotMeaningful) ? [] : ["surprise" as const]),
    ...(reported.some((quarter) => epsBasisWords(quarter.estimateBasis)) ? [] : ["estimateBasis" as const]),
  ]);
  return markHiddenTableColumns(columns, fitChartTableColumns(columns.filter((column) => !unsaid.has(column.id)), width,
    ["detail", "estimateBasis", "basis", "revenue", "period", "surprise"]));
}
