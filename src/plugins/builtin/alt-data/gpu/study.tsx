import { ChartTableHeader, DataTableView, PaneStatusBody, type DataTableColumn } from "../../../../components";
import { MISSING_VALUE } from "../../../../utils/format";
import { useThemeColors } from "../../../../theme/theme-context";
import type { studyAvailability } from "./availability";

const fields: DataTableColumn[] = [
  { id: "hour", label: "UTC", width: 6, align: "left" },
  { id: "weekdays", label: "Mon–Fri", width: 8, align: "right" },
  { id: "weekends", label: "Sat–Sun", width: 8, align: "right" },
  { id: "checks", label: "Checks", width: 7, align: "right", flexGrow: 1 },
  { id: "meanAsk", label: "$/hr", width: 8, align: "right" },
  { id: "trials", label: "Tests", width: 6, align: "right" },
  { id: "brier", label: "Brier", width: 7, align: "right" },
  { id: "baseline", label: "Base", width: 7, align: "right" },
];

export function AvailabilityStudy({ study, width, height, locked }: {
  study: ReturnType<typeof studyAvailability>; width: number; height: number; locked: boolean;
}) {
  const colors = useThemeColors();
  const figures = [
    { id: "available", label: "Available", value: study.available == null ? MISSING_VALUE : study.available.toFixed(1) + "%", detail: study.checks + " checks" },
    { id: "score", label: "Brier score", value: study.brier?.toFixed(3) ?? MISSING_VALUE, detail: study.trials + " tests" },
    { id: "baseline", label: "Baseline", value: study.baseline?.toFixed(3) ?? MISSING_VALUE, detail: "Lower is better" },
  ];
  return <PaneStatusBody empty={locked || !study.rows.length}
    emptyTitle={locked ? "Full availability history is available with Pro." : "No hourly availability flags for this series."}>
    <DataTableView emptyStateTitle="No availability observations." rootWidth={width} rootHeight={height} focused={false} columns={fields} items={study.rows}
      rootBefore={<ChartTableHeader width={width} height={height} tableRows={study.rows.length} tableColumns={fields} figures={figures} />}
      getItemKey={row => row.hour} selection={{ kind: "none" }} sortColumnId={null} sortDirection="asc"
      renderCell={(row, col) => {
        if (col.id === "hour") return { text: row.hour, value: row.hour };
        const value = col.id === "checks" ? row.weekdayChecks + row.weekendChecks : row[col.id as keyof typeof row];
        if (typeof value !== "number") return { text: MISSING_VALUE, value: null, color: colors.textDim };
        const text = col.id.startsWith("week") ? value.toFixed(1) + "%" : col.id === "meanAsk" ? value.toFixed(2)
          : col.id === "brier" || col.id === "baseline" ? value.toFixed(3) : String(value);
        return { text, value, color: col.id === "brier" && row.baseline != null && value < row.baseline ? colors.textBright : colors.text };
      }} />
  </PaneStatusBody>;
}
