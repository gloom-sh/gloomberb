import { useCallback, useMemo } from "react";
import { isAccessDenied } from "../../../../api-client/errors";
import { useCloudDisplayScope } from "../../../../api-client/plan-access";
import type { GpuBoardRow, GpuIndexPayload } from "../../../../api-client/gpu";
import { ChartTableHeader, DataTableView, QueryBar, usePaneNoticeFooter, usePaneStatusFooter, type DataTableCell, type DataTableColumn } from "../../../../components";
import { observationFooterSegment } from "../../../../components/layout/pane/footer/freshness";
import { PriceSparkline } from "../../../../components/price-sparkline/view";
import { useAsyncResource, useAutoRefresh, usePluginPaneState } from "../../../../public/react";
import { useThemeColors } from "../../../../theme/theme-context";
import { Box, Text, TextAttributes } from "../../../../ui";
import { displayWidth, MISSING_VALUE } from "../../../../utils/format";
import { sortRowsBy, type SortPreference } from "../../../../utils/sort-values";
import { usePersistedTableSort } from "../../shared/pane-resource";
import type { CloudResource } from "../../shared/cloud-resource";
import { getCachedGpuIndexHistory, loadGpuIndexHistory } from "./client";
import { gpuChange, gpuChangeColor, gpuPrice, gpuVariant } from "./model";
import {
  formatGpuIndexFigure, GPU_INDEX_RANGES, gpuIndexChart, gpuIndexFigure, gpuIndexRows, gpuIndexSortValue, gpuIndexTrail,
  type GpuIndexChangeKey, type GpuIndexRow,
} from "./price-index";

const rowKey = (row: GpuIndexRow) => row.id;
const UNSORTED: SortPreference<string> = { columnId: null, direction: "desc" };
const MIN_TREND_POINTS = 3;
/** What a narrow pane leaves out first; the price and its longer moves go last. */
const DROP_ORDER = ["range", "providers", "trend", "yearGap", "change1d", "spotGap", "spot", "change7d"];

function indexColumns(width: number, nameCells: number, hasYear: boolean): DataTableColumn[] {
  const wide = width >= 140;
  return [
    // A GPU is its name and variant: columns leave before either is cut.
    { id: "gpu", label: "GPU", width: Math.min(nameCells, wide ? 30 : 24), fitFloor: Math.min(nameCells, 24), flexGrow: 1, align: "left" },
    { id: "price", label: "On demand", title: "Average $/GPU-hr across the providers that quote it", width: 9, align: "right" },
    { id: "change1d", label: "1D", title: "Like for like: each provider against its own earlier prices", width: 7, align: "right" },
    { id: "change7d", label: "7D", width: 7, align: "right" },
    { id: "change30d", label: "30D", width: 7, align: "right" },
    { id: "change1y", label: "1Y", width: 7, align: "right" },
    { id: "trend", label: "30 days", width: wide ? 14 : 10, align: "left" },
    { id: "spot", label: "Spot", title: "Average spot $/GPU-hr", width: 7, align: "right" },
    { id: "spotGap", label: "Spot off", title: "Spot against on demand", width: 8, align: "right" },
    ...(hasYear ? [{ id: "yearGap", label: "1Y off", title: "Middle discount for committing a year", width: 7, align: "right" as const }] : []),
    { id: "range", label: "Range", title: "Cheapest to dearest on-demand provider", width: 11, align: "right" },
    { id: "providers", label: "Quotes", title: "Providers in the average", width: 6, align: "right" },
  ];
}

/** Every GPU's average rent, its like-for-like moves and the selected one's history. */
export function GpuIndexView({ resource, board, model, open, width, height, focused }: {
  resource: { data: CloudResource<GpuIndexPayload> | null; loading: boolean; error: string | null };
  board: readonly GpuBoardRow[]; model: string;
  /** Opens a GPU's providers. */
  open: (gpuModel: string) => void;
  width: number; height: number; focused: boolean;
}) {
  const colors = useThemeColors();
  const index = resource.data?.payload;
  const locked = !!index?.access?.locked;
  const [range, setRange] = usePluginPaneState<string>("indexRange", "1Y");
  const [picked, setPicked] = usePluginPaneState<string | null>("indexSelected", null);
  const { sort, sortProps } = usePersistedTableSort<SortPreference<string>>("indexSort", UNSORTED, {
    firstDirection: (column) => column === "gpu" ? "asc" : "desc", resetTo: UNSORTED,
  });
  const rows = useMemo(() => index ? gpuIndexRows(index.latest, board) : [], [index, board]);
  // The composite keeps the top: the GPUs sort under it.
  const items = useMemo(() => {
    const columnId = sort.columnId;
    if (!columnId) return rows;
    return [...rows.filter((row) => row.gpuModel === null),
      ...sortRowsBy(rows.filter((row) => row.gpuModel !== null), sort.direction, (row) => gpuIndexSortValue(row, columnId))];
  }, [rows, sort]);
  const selected = rows.find((row) => row.id === picked) ?? rows.find((row) => row.gpuModel !== null && row.gpuModel === model)
    ?? rows.find((row) => row.gpuModel !== null) ?? rows[0] ?? null;

  const seriesIds = [selected?.onDemand, selected?.spot].flatMap((row) => row ? [row.seriesId] : []).join("\n");
  const loader = useCallback((force: boolean) => loadGpuIndexHistory(seriesIds.split("\n"), force), [seriesIds]);
  const scope = useCloudDisplayScope();
  const history = useAsyncResource(seriesIds && scope ? loader : null, {
    initialData: () => seriesIds ? getCachedGpuIndexHistory(seriesIds.split("\n")) : null, clearOnError: isAccessDenied, keepPreviousData: scope,
  });
  useAutoRefresh(history.updatedAt, history.load);
  const chart = useMemo(() => {
    const points = new Map((history.data?.histories ?? []).flatMap(({ payload }) =>
      payload.latest.map((row) => [row.seriesId, payload.points] as const)));
    const days = locked ? Infinity : GPU_INDEX_RANGES.find((option) => option.value === range)?.days ?? 365;
    return selected ? gpuIndexChart(selected, points, days) : [];
  }, [history.data, selected, locked, range]);

  usePaneStatusFooter({ registrationId: "gpu:index", loading: resource.loading || history.loading, error: resource.error ?? history.error,
    stale: resource.data?.stale, info: [observationFooterSegment(selected?.lead.date)].filter((segment) => segment !== null) });
  usePaneNoticeFooter({ registrationId: "gpu:index-notices", focused,
    notices: [resource.data?.refreshError, ...(history.data?.histories.map((entry) => entry.refreshError) ?? [])].filter((value): value is string => !!value) });

  const nameCells = Math.max(16, ...rows.map((row) => displayWidth([row.name, ...gpuVariant(row)].join(" ")) + 1));
  const columns = indexColumns(width, nameCells, rows.some((row) => row.yearGap !== null));
  const composite = selected?.gpuModel === null;

  const renderCell = (row: GpuIndexRow, column: DataTableColumn, _index: number, state: { selected: boolean }): DataTableCell => {
    const isComposite = row.gpuModel === null;
    const missing: DataTableCell = { text: MISSING_VALUE, value: null, color: colors.textMuted };
    switch (column.id) {
      case "gpu": {
        const variant = gpuVariant(row).join(" ");
        return { text: [row.name, variant].filter(Boolean).join(" "), content: <Box flexDirection="row" height={1} overflow="hidden">
          <Text fg={state.selected ? colors.selectedText : colors.textBright} attributes={TextAttributes.BOLD} wrapMode="none" flexShrink={0}>{row.name}</Text>
          {variant ? <Text fg={state.selected ? colors.selectedText : colors.textDim} wrapMode="none" truncate flexShrink={1} minWidth={0}>{` ${variant}`}</Text> : null}
        </Box> };
      }
      case "price": return row.onDemand
        ? { text: formatGpuIndexFigure(gpuIndexFigure(row.onDemand), isComposite), value: gpuIndexFigure(row.onDemand), color: colors.textBright, attributes: TextAttributes.BOLD }
        : missing;
      case "spot": return row.spot
        ? { text: formatGpuIndexFigure(gpuIndexFigure(row.spot), isComposite), value: gpuIndexFigure(row.spot), color: colors.text }
        : missing;
      case "spotGap": return row.spotGap === null ? { text: "", value: null } : { text: gpuChange(row.spotGap), value: row.spotGap, color: colors.textDim };
      case "yearGap": return row.yearGap === null ? { text: "", value: null } : { text: gpuChange(row.yearGap), value: row.yearGap, color: colors.textDim };
      case "range": return row.lead.low === null || row.lead.high === null ? { text: "" }
        : { text: `${gpuPrice(row.lead.low)}–${gpuPrice(row.lead.high)}`, color: colors.textDim };
      case "providers": return { text: isComposite ? "" : String(row.lead.providers), value: row.lead.providers, color: colors.textDim };
      case "trend": return row.lead.trail.length >= MIN_TREND_POINTS
        ? { text: "", content: <PriceSparkline priceHistory={gpuIndexTrail(row.lead)} width={column.width} period="all" /> } : { text: "" };
      case "change1d": case "change7d": case "change30d": case "change1y": {
        const value = row.lead[column.id as GpuIndexChangeKey];
        return value === null ? missing : { text: gpuChange(value), value, color: gpuChangeColor(value, colors) };
      }
      default: return { text: "" };
    }
  };

  return <DataTableView<GpuIndexRow> columns={columns} columnDropOrder={DROP_ORDER} items={items} rootWidth={width} rootHeight={height} focused={focused}
    status={index ? undefined : { loading: resource.loading, error: resource.error, subject: "GPU index" }}
    rootBefore={selected ? <ChartTableHeader width={width} height={height} tableRows={items.length} tableColumns={columns}
      query={locked ? undefined : <QueryBar width={width} view={{ value: range, label: "Range", chartRange: true, onChange: setRange,
        options: GPU_INDEX_RANGES.map(({ value, label }) => ({ value, label })) }} />}
      chart={{ series: chart, remoteKind: "gpu-index-history", loading: history.loading && !history.data,
        empty: history.error ?? "No history for this GPU yet.",
        formatValue: (value) => formatGpuIndexFigure(value, composite) }} /> : undefined}
    selection={{ kind: "id", selectedId: selected?.id ?? null, getId: rowKey, onChange: (id) => setPicked(String(id)) }}
    getItemKey={rowKey} onActivate={(row) => { if (row.gpuModel) open(row.gpuModel); }}
    sortable isColumnSortable={(column) => column.id !== "trend"} {...sortProps}
    selectedTextOverridesCellColor renderCell={renderCell} emptyStateTitle="The GPU index has no prices yet." />;
}
