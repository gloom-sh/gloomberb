import type { CloudAltKpiPoint, CloudAltKpiSeries } from "../../../api-client/altdata";
import type { DataTableColumn } from "../../../components";
import { MISSING_VALUE } from "../../../utils/format";

export const ALT_KPI_COUNTRY_OPTIONS = [
  { value: "", label: "All markets" },
  { value: "JP", label: "Japan" },
  { value: "KR", label: "Korea" },
  { value: "CN", label: "China" },
  { value: "HK", label: "Hong Kong" },
  { value: "TW", label: "Taiwan" },
  { value: "IN", label: "India" },
  { value: "SG", label: "Singapore" },
  { value: "AU", label: "Australia" },
  { value: "TH", label: "Thailand" },
  { value: "MY", label: "Malaysia" },
  { value: "ID", label: "Indonesia" },
  { value: "VN", label: "Vietnam" },
  { value: "PH", label: "Philippines" },
] as const;

export const ALT_KPI_COLUMNS: DataTableColumn[] = [
  { id: "entityName", label: "Entity", width: 22, align: "left" },
  { id: "metricName", label: "KPI", width: 28, flexGrow: 1, align: "left" },
  { id: "geography", label: "Mkt", width: 6, align: "left" },
  { id: "frequency", label: "Freq", width: 9, align: "left" },
  { id: "latestValue", label: "Latest", width: 12, align: "right" },
  { id: "yoyPct", label: "YoY %", width: 10, align: "right" },
  { id: "latestDate", label: "As of", width: 11, align: "left" },
];

export const ALT_KPI_POINT_COLUMNS: DataTableColumn[] = [
  { id: "date", label: "Date", width: 12, align: "left" },
  { id: "value", label: "Value", width: 16, align: "right" },
  { id: "yoyPct", label: "YoY %", width: 12, align: "right" },
  { id: "momPct", label: "MoM %", width: 12, align: "right" },
];

export type AltKpiSort = {
  column: "entityName" | "metricName" | "geography" | "frequency" | "latestValue" | "yoyPct" | "latestDate";
  direction: "asc" | "desc";
};

export function formatKpiValue(value: number | null | undefined, unit?: string): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return MISSING_VALUE;
  const u = (unit ?? "").toLowerCase();
  if (u === "percent" || u === "%" || u === "pct") {
    return `${value >= 0 ? "+" : ""}${value.toFixed(1)}%`;
  }
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `${(value / 1_000).toFixed(1)}K`;
  return Number.isInteger(value) ? value.toLocaleString("en-US") : value.toFixed(2);
}

export function formatPctDelta(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return MISSING_VALUE;
  return `${value >= 0 ? "+" : ""}${value.toFixed(1)}%`;
}

export function sortAltKpis(rows: readonly CloudAltKpiSeries[], sort: AltKpiSort): CloudAltKpiSeries[] {
  const dir = sort.direction === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    switch (sort.column) {
      case "entityName": return dir * a.entityName.localeCompare(b.entityName);
      case "metricName": return dir * a.metricName.localeCompare(b.metricName);
      case "geography": return dir * (a.geography ?? "").localeCompare(b.geography ?? "");
      case "frequency": return dir * a.frequency.localeCompare(b.frequency);
      case "latestValue": return dir * ((a.latestValue ?? Number.NEGATIVE_INFINITY) - (b.latestValue ?? Number.NEGATIVE_INFINITY));
      case "yoyPct": return dir * ((a.yoyPct ?? Number.NEGATIVE_INFINITY) - (b.yoyPct ?? Number.NEGATIVE_INFINITY));
      default: return dir * (a.latestDate ?? "").localeCompare(b.latestDate ?? "");
    }
  });
}

export function kpiChartPoints(series: CloudAltKpiSeries | null): Array<{ date: Date; observedAt: Date; value: number }> {
  if (!series) return [];
  return [...series.points]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((pt) => {
      const date = new Date(`${pt.date}T00:00:00Z`);
      return { date, observedAt: date, value: pt.value };
    });
}

export function recentKpiPoints(series: CloudAltKpiSeries | null): CloudAltKpiPoint[] {
  if (!series) return [];
  return [...series.points].sort((a, b) => b.date.localeCompare(a.date));
}
