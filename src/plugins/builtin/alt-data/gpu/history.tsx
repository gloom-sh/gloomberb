import { AvailabilityStudy } from "./study";
import { studyAvailability } from "./availability";
import { useCallback, useMemo } from "react";
import type { GpuBasis, GpuBoardRow } from "../../../../api-client/gpu";
import { isAccessDenied } from "../../../../api-client/errors";
import {
  buildSectionedRows, ChartTableHeader, DataTableView, EMPTY_TABLE_CELL, isSectionedItemRow, PaneStatusBody, renderSectionedRowHeader,
  usePaneNoticeFooter, usePaneStatusFooter, type DataTableCell, type DataTableColumn, type SectionedRow, type StatItem,
} from "../../../../components";
import { useAsyncResource, useAutoRefresh, usePluginPaneState } from "../../../../public/react";
import { useCloudDisplayScope } from "../../../../api-client/plan-access";
import { priceColor } from "../../../../theme/colors";
import { useThemeColors } from "../../../../theme/theme-context";
import { Box, Text, TextAttributes } from "../../../../ui";
import { SeriesListDetail, useSeriesList } from "../../shared/series-list-detail";
import { getCachedGpuHistoryGroup, getCachedGpuReferences, loadGpuHistoryGroup, loadGpuReferences } from "./client";
import { gpuTermText } from "./terms";
import {
  GPU_MODELS, gpuBasisLabel, gpuBoardSections, gpuChange, gpuChangeColor, gpuHeadline, gpuHistoryChart, gpuHistoryViewport, gpuListIndex, gpuProvenanceLabel, gpuMatches, gpuPricePeriods, gpuPrice, gpuReferenceRows, gpuShortSource,
  gpuTime, gpuVariant, type GpuPricePeriod,
} from "./model";

const BASES = [{ value: "all", label: "All bases" }, { value: "list", label: "List price" }, { value: "spot", label: "Provider-declared spot" },
  { value: "ask", label: "Ask" }, { value: "reserved", label: "Reserved" }, { value: "reference", label: "Reference" }];
type ListRow = SectionedRow<GpuBoardRow>;
const listRowId = (row: ListRow) => row.key;
const listColumns = (width: number): DataTableColumn[] => [
  // Gutters and the scrollbar take four cells beside the two columns.
  { id: "series", label: "Series", width: Math.max(16, width - 9 - 5), flexGrow: 1, align: "left" },
  { id: "price", label: "$/GPU-hr", width: 9, align: "right" },
];
const PERIOD_COLUMNS: DataTableColumn[] = [
  { id: "from", label: "From (UTC)", clockLabel: "From", width: 14, align: "left" }, { id: "to", label: "To", width: 14, flexGrow: 1, align: "left" },
  { id: "price", label: "$/GPU-hr", width: 10, align: "right" }, { id: "change", label: "Change", width: 9, align: "right" },
  { id: "provenance", label: "Record", width: 10, align: "left" },
];
/** The selected series and the medians it is read against; never the whole board. */
const MAX_PLOTTED = 5;

/** Every reading of the opened series, and a day at a time for the ones it is read against. */
const historyReads = (ids: string) => ids.split("\n").map((id, index) => ({ id, daily: index > 0 }));

function HistoryDetail({ row, peers, width, height, refreshVersion, availability }: {
  availability: boolean;
  row: GpuBoardRow; peers: readonly GpuBoardRow[]; width: number; height: number; refreshVersion: number;
}) {
  const colors = useThemeColors();
  // The list indexes of the same form, since an SXM board and a PCIe card are priced apart.
  const plotted = useMemo(() => availability ? [row] : [row,
    ...peers.filter((peer) => peer.id !== row.id && peer.basis === "list" && gpuHeadline(peer) && (!row.formFactor || peer.formFactor === row.formFactor)),
    ...peers.filter((peer) => peer.id !== row.id && peer.basis === "reference"),
    ...peers.filter((peer) => peer.id !== row.id && peer.basis === row.basis && gpuHeadline(peer) && peer.basis !== "list"),
  ].slice(0, MAX_PLOTTED), [row, peers, availability]);
  const ids = plotted.map((entry) => entry.id).join("\n");
  const loader = useCallback((force: boolean) => loadGpuHistoryGroup(historyReads(ids), force || refreshVersion > 0), [ids, refreshVersion]);
  const scope = useCloudDisplayScope();
  const resource = useAsyncResource(scope ? loader : null, {
    initialData: () => getCachedGpuHistoryGroup(historyReads(ids)), clearOnError: isAccessDenied, keepPreviousData: scope,
  });
  useAutoRefresh(resource.updatedAt, resource.load);
  const points = useMemo(() => resource.data?.histories.flatMap((history) => history.payload.points) ?? [], [resource.data]);
  const chart = useMemo(() => gpuHistoryChart(plotted, points, { selected: colors.textBright, marker: colors.warning }), [plotted, points, colors]);
  const viewport = useMemo(() => gpuHistoryViewport(chart), [chart]);
  const own = useMemo(() => points.filter((point) => `${point.source}:${point.skuKey}` === row.id).sort((a, b) => a.observedAt.localeCompare(b.observedAt)), [points, row.id]);
  const study = useMemo(() => studyAvailability(availability ? own.filter(p => p.region === row.region && p.gpuCount === row.gpuCount && p.basis === row.basis) : []), [own, availability, row]);
  const periods = useMemo(() => gpuPricePeriods(own), [own]);
  const refreshErrors = resource.data?.histories.map((history) => history.refreshError) ?? [];
  usePaneStatusFooter({ registrationId: "gpu:history", loading: resource.loading, stale: resource.data?.histories.some((history) => history.stale),
    error: resource.error, info: own.length ? [{ id: "start", parts: [{ text: `history since ${gpuTime(own[0]!.observedAt, false, own[0]!.provenance)}`, tone: "muted" }] }] : [] });
  usePaneNoticeFooter({ registrationId: "gpu:history-notice", focused: true, notices: refreshErrors.filter((value): value is string => !!value) });
  if (availability) return <PaneStatusBody loading={resource.loading && !resource.data} error={!resource.data ? resource.error : null} subject="GPU availability">
    <AvailabilityStudy study={study} width={width} height={height} locked={!!resource.data?.histories.some(h => h.payload.access?.locked)} />
  </PaneStatusBody>;
  const first = own[0], last = own.at(-1);
  const longHistory = first && last && Date.parse(last.observedAt) - Date.parse(first.observedAt) >= 365 * 86_400_000;
  const historyDate = (value: string, provenance?: GpuPricePeriod["provenance"]) => longHistory ? value.slice(0, 10) : gpuTime(value, true, provenance);
  const stats = row.stats;
  const figures: StatItem[] = [
    { id: "latest", label: "$/GPU-hr", value: gpuPrice(row.pricePerGpuHr), detail: gpuTime(row.observedAt, true, row.provenance) },
    // A change needs the same three observations a line does; before that the history is still being collected.
    ...(first && last && own.length >= 3 ? [{ id: "change", label: "Change", value: gpuChange((last.pricePerGpuHr / first.pricePerGpuHr - 1) * 100),
      color: priceColor(last.pricePerGpuHr - first.pricePerGpuHr), detail: `since ${historyDate(first.observedAt, first.provenance)}` }] : []),
    ...(stats && stats.p25 !== undefined && stats.p75 !== undefined ? [{ id: "iqr", label: "Middle half", value: `${gpuPrice(stats.p25)}–${gpuPrice(stats.p75)}`, detail: `${stats.n} offers` }]
      : stats && stats.min !== stats.max ? [{ id: "range", label: "Range", value: `${gpuPrice(stats.min)}–${gpuPrice(stats.max)}`,
        detail: `${stats.n} ${row.providerClass === "aggregate" ? "providers" : "samples"}` }] : []),
  ];
  const renderCell = (period: GpuPricePeriod, column: DataTableColumn): DataTableCell => {
    if (column.id === "from") return { text: historyDate(period.from, period.provenance), value: period.from };
    if (column.id === "to") return { text: historyDate(period.to, period.provenance), value: period.to, color: colors.textDim };
    if (column.id === "provenance") return { text: gpuProvenanceLabel(period), color: period.provenance === "archive" ? colors.warning : colors.textDim };
    if (column.id === "price") return { text: gpuPrice(period.price), value: period.price, color: colors.textBright };
    return period.change == null ? { text: "", value: null } : { text: gpuChange(period.change), value: period.change, color: gpuChangeColor(period.change, colors) };
  };
  return <PaneStatusBody loading={resource.loading && !resource.data} error={!resource.data ? resource.error : null} subject="GPU price history">
    <DataTableView columns={PERIOD_COLUMNS} items={periods} rootWidth={width} rootHeight={height} focused={false}
      rootBefore={<ChartTableHeader width={width} height={height} tableRows={periods.length} tableColumns={PERIOD_COLUMNS} figures={figures}
        chart={resource.error && !resource.data ? null : { series: chart, viewport,
          ...(width >= 80 && plotted.some(entry => entry.basis === "reference") ? {
            legendAccessory: <Text fg={colors.textDim}>Reference index (third party), anonymised</Text>, legendAccessoryWidth: 41,
          } : {}), formatValue: (value) => `$${gpuPrice(value)}`, remoteKind: "gpu-rental-history",
          loading: resource.loading && !resource.data,
          empty: resource.data?.histories.some((history) => history.payload.access?.locked) ? "Full history is available with Pro." : chart.length ? undefined : first ? `Collecting history since ${gpuTime(first.observedAt, false, first.provenance)}` : "Collecting history" }} />}
      selection={{ kind: "none" }} getItemKey={(period) => period.from} sortColumnId={null} sortDirection="desc"
      renderCell={renderCell} emptyStateTitle="No observations for this series yet." />
  </PaneStatusBody>;
}

export function GpuHistory({ availability = false, rows, models: boardModels, model, setModel, selectedId, onSelect, reloadBoard, width, height, focused, pending = false, previewError }: {
  availability?: boolean; rows: GpuBoardRow[]; models: readonly string[]; model: string; setModel: (value: string) => void; selectedId: string; onSelect: (id: string) => void;
  reloadBoard: () => void; width: number; height: number; focused: boolean;
  /** The picked GPU's free preview is still loading. */
  pending?: boolean;
  previewError: string | null;
}) {
  const colors = useThemeColors();
  const [basis, setBasis] = usePluginPaneState<string>(availability ? "availabilityBasis" : "historyBasis", "all");
  const [refreshVersion, setRefreshVersion] = usePluginPaneState<number>("historyRefresh", 0);
  const referenceLoader = useCallback((force: boolean) => loadGpuReferences(force || refreshVersion > 0), [refreshVersion]);
  const scope = useCloudDisplayScope();
  const references = useAsyncResource(scope && !availability ? referenceLoader : null, {
    initialData: getCachedGpuReferences, clearOnError: isAccessDenied, keepPreviousData: scope,
  });
  useAutoRefresh(references.updatedAt, references.load);
  usePaneNoticeFooter({ registrationId: "gpu:reference-notice", focused,
    notices: [references.error, references.data?.refreshError].filter((value): value is string => !!value) });
  const allRows = useMemo(() => availability ? rows.filter((row) => /^(un)?available$/.test(row.availability ?? "")) : [...rows, ...gpuReferenceRows(references.data?.payload.points ?? [])], [rows, references.data, availability]);
  // History always reads one model: the one picked on the board, else the selected series\' model.
  const models = useMemo(() => [...new Set([...boardModels, ...allRows.map((row) => row.gpuModel)])].sort(), [boardModels, allRows]);
  const activeModel = model || allRows.find((row) => row.id === selectedId)?.gpuModel || (models.includes("H100") ? "H100" : models[0] ?? GPU_MODELS[0]!);
  const sections = useMemo(() => gpuBoardSections(allRows, activeModel).filter((section) => basis === "all" || section.basis === basis), [allRows, activeModel, basis]);
  const modelBases = useMemo(() => new Set<string>(allRows.filter((row) => row.gpuModel === activeModel).map((row) => row.basis)), [allRows, activeModel]);
  const ordered = useMemo(() => sections.flatMap((section) => section.rows), [sections]);
  const modelRows = useMemo(() => allRows.filter((row) => row.gpuModel === activeModel), [allRows, activeModel]);
  const refresh = useCallback(() => { reloadBoard(); setRefreshVersion(refreshVersion + 1); }, [reloadBoard, refreshVersion, setRefreshVersion]);
  // Until one is picked, the GPU's list index: its history moves, where the first row by name may never have.
  const openingId = useMemo(() => (gpuListIndex(ordered, activeModel) ?? ordered[0])?.id ?? "", [ordered, activeModel]);
  const list = useSeriesList({ focused, items: ordered, getId: (row) => row.id, matchesQuery: gpuMatches,
    selectedId: ordered.some((row) => row.id === selectedId) ? selectedId : openingId, onSelect, reload: refresh, range: { value: basis, options: BASES.filter(({ value }) => value === "all" || value === basis || modelBases.has(value)), onChange: setBasis } });
  const visibleIds = useMemo(() => new Set(list.visible.map((row) => row.id)), [list.visible]);
  const listRows = useMemo(() => buildSectionedRows(sections.map((section) => ({ label: section.label, items: section.rows.filter((row) => visibleIds.has(row.id)) })),
    (row) => row.id), [sections, visibleIds]);
  const renderCell = (item: ListRow, column: DataTableColumn, _index: number, state: { selected: boolean }): DataTableCell => {
    if (!isSectionedItemRow(item)) return EMPTY_TABLE_CELL;
    const row = item.item;
    const headline = gpuHeadline(row);
    if (column.id === "price") return { text: gpuPrice(row.pricePerGpuHr), value: row.pricePerGpuHr, color: headline ? colors.textBright : colors.text };
    const name = gpuShortSource(row);
    const region = availability && !/^(global|unspecified|mixed)$/.test(row.region) ? row.region : "";
    const variant = row.basis === "reference" ? "" : [...gpuVariant(row), gpuTermText(row), region].filter(Boolean).join(" ");
    return { text: `${name} ${variant}`, content: <Box flexDirection="row" height={1} overflow="hidden">
      <Text fg={state.selected ? colors.selectedText : headline ? colors.textBright : colors.text} attributes={headline ? TextAttributes.BOLD : 0}>{name}</Text>
      <Text fg={state.selected ? colors.selectedText : colors.textDim}>{variant ? `  ${variant}` : ""}</Text>
    </Box> };
  };
  // A search can hide loaded series. Only a missing source can make the list an error.
  const error = previewError ?? (basis === "reference" || (basis === "all" && !modelRows.length) ? references.error : null);
  const status = !ordered.length && (pending || error) ? { loading: pending, error, subject: "GPU rental prices" } : undefined;
  return <SeriesListDetail list={list} width={width} height={height} focused={focused} listWidth={52}
    searchPlaceholder="Provider or variant" columns={listColumns} rows={listRows} getRowId={listRowId}
    filters={[{ id: "gpu", label: "GPU", value: activeModel, options: models.map((value) => ({ value, label: value })), onChange: setModel }]}
    isNavigable={isSectionedItemRow} renderSectionHeader={renderSectionedRowHeader}
    renderCell={renderCell} emptyStateTitle="No series match." status={status}
    renderDetail={(size) => list.selected ? <HistoryDetail availability={availability} key={list.selected.id} row={list.selected} peers={modelRows} refreshVersion={refreshVersion} {...size} />
      : status ? null : <PaneStatusBody empty emptyTitle={availability ? "No hourly availability series for this selection." : `No ${gpuBasisLabel(basis === "all" ? "list" : basis as GpuBasis)} series yet.`} />} />;
}

