import { useMemo } from "react";
import type { GpuBoardRow } from "../../../../api-client/gpu";
import { ChartTableHeader, CurveSurface, DataTableView, type DataTableCell, type DataTableColumn } from "../../../../components";
import { curveStrip, curveSurfaceMinRows } from "../../../../components/chart/curve";
import { usePluginPaneState } from "../../../../public/react";
import { useThemeColors } from "../../../../theme/theme-context";
import { TextAttributes } from "../../../../ui";
import { displayWidth, MISSING_VALUE } from "../../../../utils/format";
import { GpuModelQuery, GpuVariantChips } from "./board";
import { gpuChange, gpuPrice, gpuVariant } from "./model";
import { gpuTermCurves, gpuTermLong, gpuTermSheet, gpuTermShort, type GpuTermKey, type GpuTermRow } from "./terms";

const TYPICAL_ID = "typical";
type SheetRow = GpuTermRow | { id: typeof TYPICAL_ID };
const isTypical = (row: SheetRow): row is { id: typeof TYPICAL_ID } => row.id === TYPICAL_ID;
const rowKey = (row: SheetRow) => row.id;
const CAPTION = "% of the provider's on-demand rate";
const share = (value: number) => `${value.toFixed(0)}%`;
const points = (value: number) => `${value < 0 ? "−" : "+"}${Math.abs(value).toFixed(0)} pts`;

/** What a commitment costs: each provider's rate by length, against its own on-demand rate. */
export function GpuTerms({ board, models, model, setModel, width, height, focused, pending = false }: {
  board: readonly GpuBoardRow[]; models: readonly string[]; model: string; setModel: (value: string) => void;
  width: number; height: number; focused: boolean; pending?: boolean;
}) {
  const colors = useThemeColors();
  const gpu = model || "H100";
  const [selected, setSelected] = usePluginPaneState<string | null>("termSelected", null);
  const sheet = useMemo(() => gpuTermSheet(board, gpu), [board, gpu]);
  const items = useMemo<SheetRow[]>(() => sheet.rows.length ? [...(Object.keys(sheet.typical).length ? [{ id: TYPICAL_ID } as const] : []), ...sheet.rows] : [], [sheet]);
  const current = items.find((row) => row.id === selected) ?? items[0] ?? null;
  const curves = useMemo(() => gpuTermCurves(sheet, current?.id ?? null, { picked: colors.textBright }), [sheet, current, colors]);
  const medium = width >= 100;
  const nameCells = Math.max(18, ...sheet.rows.map((row) => displayWidth(row.provider)));
  const columns = useMemo<DataTableColumn[]>(() => [
    { id: "provider", label: "Provider", width: Math.min(nameCells, 24), flexGrow: 1, align: "left" },
    { id: "variant", label: "Variant", width: medium ? 13 : 11, align: "left" },
    { id: "onDemand", label: "On demand", width: 9, align: "right" },
    ...sheet.terms.map((term) => ({ id: term, label: gpuTermShort(term), title: gpuTermLong(term), width: term === "open" ? 8 : 6, align: "right" as const })),
    { id: "deepest", label: "Deepest", title: "Largest commitment discount against on demand", width: 8, align: "right" },
  ], [nameCells, medium, sheet.terms]);

  const renderCell = (row: SheetRow, column: DataTableColumn, _index: number, state: { selected: boolean }): DataTableCell => {
    if (isTypical(row)) {
      if (column.id === "provider") return { text: "Middle discount", color: colors.textBright, attributes: TextAttributes.BOLD };
      const gap = sheet.typical[column.id as GpuTermKey];
      return gap === undefined ? { text: "", value: null } : { text: gpuChange(gap), value: gap, color: colors.textBright, attributes: TextAttributes.BOLD };
    }
    switch (column.id) {
      case "provider": return { text: row.provider, color: colors.text };
      case "variant": return { text: gpuVariant(row).join(" "), content: <GpuVariantChips row={row} width={column.width} selected={state.selected} plain={!medium} /> };
      case "onDemand": return { text: gpuPrice(row.onDemand), value: row.onDemand, color: row.onDemand === null ? colors.textMuted : colors.textDim };
      case "deepest": return row.deepest === null ? { text: MISSING_VALUE, value: null, color: colors.textMuted } : { text: gpuChange(row.deepest), value: row.deepest, color: colors.textDim };
      default: {
        const price = row.prices[column.id as GpuTermKey];
        return price === undefined ? { text: "", value: null } : { text: gpuPrice(price), value: price, color: colors.textBright };
      }
    }
  };

  const strip = curveStrip(curves, share, { caption: CAPTION });
  return <DataTableView<SheetRow> columns={columns} columnDropOrder={["deepest", "flex", "block", "3m", "2y", "5y"]} items={items} rootWidth={width} rootHeight={height} focused={focused}
    status={pending ? { loading: true, subject: "GPU rental prices" } : undefined}
    rootBefore={<ChartTableHeader width={width} height={height} tableRows={items.length} tableColumns={columns}
      query={<GpuModelQuery models={models} model={gpu} setModel={setModel} width={width} allowAll={false} />}
      chart={curves.length && strip ? {
        render: (size) => <CurveSurface series={curves} width={size.width} height={size.height} display="chart" caption={CAPTION} xScale="even"
          formatValue={share} formatAxisValue={share} formatChange={points} />,
        minRows: curveSurfaceMinRows({ series: curves, width, caption: CAPTION }), strip,
      } : null} />}
    selection={{ kind: "id", selectedId: current?.id ?? null, getId: rowKey, onChange: (id) => setSelected(String(id)) }}
    getItemKey={rowKey} onActivate={(row) => setSelected(row.id)} sortColumnId={null} sortDirection="asc"
    selectedTextOverridesCellColor renderCell={renderCell} emptyStateTitle={`No commitment rates for ${gpu} on the board.`} />;
}
