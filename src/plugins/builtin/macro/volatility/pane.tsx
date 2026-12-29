import { useAppLanguage } from "../../../../i18n/react";
import { displayCell, localizeScopedColumns, scopedHint, scopedTemplate } from "../../../../i18n/scoped-display";
import { boardName, shownTermState, volatilityText } from "./display";
import { formatDay } from "../../../../components/ui/day-cell";
import { useCallback, useMemo, useRef, useState } from "react";
import { ChartTableHeader, CurveSurface, curveGhostColors, DataTableView, PaneStatusBody, useChartTableSelection,
  usePaneFooter, usePaneNoticeFooter, usePaneTabs, type DataTableColumn, type StatItem } from "../../../../components";
import { curveStrip, curveSurfaceMinRows } from "../../../../components/chart/curve";
import { savedCopyFooterInfo } from "../../../../components/layout/pane/footer";
import { footerStamp } from "../../../../components/layout/pane/footer/freshness";
import { staleFooterSegment } from "../../../../components/layout/pane/status-footer";
import { dropColumnsToFit } from "../../../../components/ui/table-layout";
import { useTableSort } from "../../../../components/data-table/table-pane";
import { usePaneResource, useSeededPaneState } from "../../shared/pane-resource";
import { usePluginPaneState } from "../../../../public/react";
import { shownPriceColor } from "../../../../theme/colors";
import { useThemeColors } from "../../../../theme/theme-context";
import type { PaneProps } from "../../../../types/plugin";
import { MISSING_VALUE, formatPercentileRank, formatSignificant } from "../../../../utils/format";
import { Box, Text, useUiCapabilities } from "../../../../ui";
import type { SortPreference } from "../../../../utils/sort-values";
import { getSharedMarketDataCoordinator } from "../../../../market-data/coordinator";
import { buildQuoteKey, resolveEntryData } from "../../../../market-data/selectors";
import { useLiveQuoteEntries } from "../../../../state/hooks/quote-streaming";
import type { QuoteSubscriptionTarget } from "../../../../types/data-provider";
import { useLiveStreamingSetting } from "../../../../state/hooks/live-streaming";
import { useIndexCloseSettled, useLiveSessionRefresh, useThrottledValue } from "../../shared/volatility/live-session";
import { DAY_SO_FAR_TEXT } from "../../../../time-series/session-bar";
import { getCachedVolatilityData, loadVolatilityData, type VolatilityLoadResult } from "./client";
import { VOLATILITY_CURVE_INDICES, VOLATILITY_INDICES } from "../../shared/volatility-indices";
import { boardOrder, buildVolatilityData, curvePointWarnings, IMPLIED_CORRELATION_ROWS, volatilityCurveLookbacks, volatilityPaneWarnings, withLiveVolatilityLevels, type VolatilityBoardRow, type VolatilityIndexId, type VolatilityLiveLevel } from "./model";
import { VolatilityHistoryChart, VolatilityIndexHistoryChart } from "./charts";
import { volatilityCurveRows, volatilityCurveSeries, type VolatilityCurveRow } from "./chart-model";
import { useVolatilityEvidence } from "./evidence";

/** Streamed index levels rebuild the board at most this often. */
const LIVE_LEVEL_THROTTLE_MS = 1_000;
const INDEX_LEVEL_REFRESH_MS = 15_000;
const TABS = [{ value: "curve", label: "Curve" }, { value: "history", label: "History" }, { value: "board", label: "Cross-asset" }];
const BOARD_COLUMNS: DataTableColumn[] = [
  { id: "id", label: "Index", width: 8, align: "left" },
  { id: "label", label: "Covers", width: 17, align: "left" },
  { id: "value", label: "Level", width: 9, align: "right" },
  { id: "change1d", label: "1D pts", width: 9, align: "right" },
  { id: "change1dPercent", label: "1D %", width: 9, align: "right" },
  { id: "percentile1y", label: "1Y pctl", width: 9, align: "right" },
  // The footer dates the selected index; indexes from different sessions bring the column back.
  { id: "date", label: "As of", width: 12, align: "left", omitWhenSame: true },
];
/**
 * What a narrow board gives up before its dates: what an index covers (the
 * selected row's is under the table), then the change in points beside the change in percent, then the percentile.
 */
const BOARD_DROP_ORDER = ["label", "change1d", "percentile1y"];
export const fitBoardColumns = (width: number) => dropColumnsToFit(BOARD_COLUMNS, width - 1, BOARD_DROP_ORDER);
const TERM_HISTORY_TARGETS = VOLATILITY_INDICES.filter((definition) => definition.id === "vix" || definition.id === "vix3m");
const CURVE_COLUMNS: DataTableColumn[] = [
  { id: "tenor", label: "Tenor", width: 7, align: "left" },
  { id: "value", label: "IV", title: "Implied volatility", width: 8, align: "right" },
  { id: "change1w", label: "1W chg", width: 8, align: "right" },
  { id: "change1m", label: "1M chg", width: 8, align: "right" },
];
const CURVE_CAPTION = "Volatility points by tenor";
const curveRowKey = (row: VolatilityCurveRow) => row.id;
// Left and Right step along the tenors, the way the curve reads.
const curveRowPosition = (row: VolatilityCurveRow) => new Date(row.days * 86_400_000);
const formatIv = (value: number) => value.toFixed(2);
const number = (value: number | null | undefined, signed = false) => value == null || !Number.isFinite(value)
  ? MISSING_VALUE : `${signed && value > 0 ? "+" : ""}${value.toFixed(2)}`;
const percentile = (value: number | null | undefined) => value == null || !Number.isFinite(value) ? MISSING_VALUE : value.toFixed(0);

/**
 * The chosen row's place when the board last changed height, for the table to bring it back into view. Nothing once the
 * row moves without a resize: a live level that ranks it elsewhere leaves the board where the reader scrolled it.
 */
function useIndexAtResize(index: number, height: number): number | undefined {
  const asked = useRef<{ height: number; index?: number }>({ height, index });
  if (asked.current.height !== height) asked.current = { height, index };
  else if (asked.current.index !== index) asked.current.index = undefined;
  return asked.current.index;
}

/** Desktop and web: the hairline between the board and the chart of the row chosen in it. */
const RULE_ABOVE = { boxShadow: "inset 0 1px 0 var(--gloom-hairline)" };

export function VolatilityPane({ focused, width, height }: PaneProps) {
  const colors = useThemeColors();
  const language = useAppLanguage();
  const chinese = language === "zh-CN";
  const tabs = useMemo(() => chinese
    ? TABS.map((item) => ({ ...item, label: volatilityText(item.label), remoteLabel: item.label, translate: false }))
    : TABS, [chinese]);
  const { nativePaneChrome } = useUiCapabilities();
  // By the sign the two-decimal text shows, so a move that rounds to zero stays neutral.
  const signColor = (value: number) => shownPriceColor(value, 2, colors);
  const [tab, setTab] = useSeededPaneState("initialTab", "activeTabId", "curve");
  const [selectedId, setSelectedId] = usePluginPaneState<string | null>("selectedIndexId", null);
  const { sort, setSort, sortProps } = useTableSort<SortPreference<string>>({ columnId: null, direction: "asc" }, { resetTo: { columnId: null, direction: "asc" } });
  const [partial, setPartial] = useState<VolatilityLoadResult | null>(null);
  const request = useCallback(async (force: boolean, signal: AbortSignal) => (
    loadVolatilityData(force, undefined, { signal, onSnapshot: (snapshot) => {
      if (!signal.aborted) setPartial(snapshot);
    } })
  ), []);
  const resource = usePaneResource(request, { focused, initialData: getCachedVolatilityData, refreshKey: { skipWhileLoading: true } });
  const loaded = partial ?? resource.data;
  // Index levels stream through the shared quote layer for the tab on screen;
  // the history tab ends on the same VIX and VIX 3M levels as the curve.
  const liveTargets = useMemo<QuoteSubscriptionTarget[]>(() => (tab === "curve" ? VOLATILITY_CURVE_INDICES
    : tab === "board" ? VOLATILITY_INDICES.filter((definition) => !(definition.id in IMPLIED_CORRELATION_ROWS)) : TERM_HISTORY_TARGETS)
    .map((definition) => ({ symbol: definition.symbol, exchange: "", surface: "monitor", visible: true,
      selected: definition.id === selectedId, weight: 40 })), [tab, selectedId]);
  const liveStreaming = useLiveStreamingSetting();
  const { entries: liveEntries } = useLiveQuoteEntries(liveTargets, { liveStreaming });
  const liveEntriesRef = useRef(liveEntries);
  liveEntriesRef.current = liveEntries;
  // Where an index does not stream, its level is re-read every 15 seconds in
  // session while visible; a streamed level younger than that is left alone.
  const refreshIndexLevels = useCallback(async () => {
    const coordinator = getSharedMarketDataCoordinator();
    const now = Date.now();
    const quiet = liveTargets.filter((target) => {
      const quote = resolveEntryData(liveEntriesRef.current.get(buildQuoteKey({ symbol: target.symbol, exchange: "" })));
      return !quote || now - (quote.receivedAt ?? quote.lastUpdated) >= INDEX_LEVEL_REFRESH_MS;
    });
    if (!coordinator || quiet.length === 0) return;
    await coordinator.loadQuotesBatch(quiet.map((target) => ({ symbol: target.symbol, exchange: "" })), { forceRefresh: true });
  }, [liveTargets]);
  // With streaming off the quote layer already polls every minute.
  const levelRefresh = useLiveSessionRefresh(refreshIndexLevels, INDEX_LEVEL_REFRESH_MS, liveStreaming && liveTargets.length > 0, undefined, { instrumentType: "INDEX" });
  const liveLevels = useThrottledValue(useMemo(() => {
    const levels = new Map<VolatilityIndexId, VolatilityLiveLevel>();
    for (const definition of VOLATILITY_INDICES) {
      const quote = resolveEntryData(liveEntries.get(buildQuoteKey({ symbol: definition.symbol, exchange: "" })));
      if (quote && !quote.stale && quote.price > 0 && Number.isFinite(quote.price) && Number.isFinite(quote.lastUpdated)) {
        levels.set(definition.id, { value: quote.price, observedAt: quote.lastUpdated });
      }
    }
    return levels;
  }, [liveEntries]), LIVE_LEVEL_THROTTLE_MS);
  // Rebuilt at most once a second from the loaded daily inputs plus the levels.
  const result = useMemo(() => !loaded || liveLevels.size === 0 ? loaded
    : { ...loaded, data: buildVolatilityData(withLiveVolatilityLevels(loaded.inputs, liveLevels)) }, [loaded, liveLevels]);
  const data = result?.data;
  // Indices without a level are reported in the notices, not as empty rows;
  // rows still loading keep their place so the board does not jump.
  const loading = !!result && result.loaded < result.total;
  const rows = useMemo(() => {
    const ordered = boardOrder(data?.board ?? []).filter((row) => row.value != null || (loading && !row.error));
    if (!sort.columnId) return ordered;
    const key = sort.columnId as keyof VolatilityBoardRow;
    return ordered.sort((left, right) => {
      const a = left[key], b = right[key];
      if (a == null) return b == null ? 0 : 1;
      if (b == null) return -1;
      return (typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b)))
        * (sort.direction === "asc" ? 1 : -1);
    });
  }, [data?.board, sort, loading]);
  const selectedIndex = Math.max(0, rows.findIndex((row) => row.id === selectedId));
  const selected = rows[selectedIndex] ?? null;
  useVolatilityEvidence(result, tab, selected, resource.loading);
  // The footer's notes are the pane's; a board row's or a curve point's are that row's (rowNote).
  const notices = [resource.error, levelRefresh.error, ...(result?.errors ?? []), ...(data ? volatilityPaneWarnings(data) : [])]
    .filter((notice): notice is string => !!notice);
  usePaneNoticeFooter({ registrationId: "volatility-notices", notices, focused });
  // From the tab the press finds, so the footer's hint never holds an old one.
  const cycleTab = useCallback(() => setTab((current) =>
    TABS[(TABS.findIndex((entry) => entry.value === current) + 1) % TABS.length]!.value), [setTab]);
  const asOf = tab === "history" ? data?.term.termDate : tab === "board" ? selected?.date : data?.curve.date;
  // A day's level is its close once Cboe settles it (16:15 New York); before
  // that a streamed level is intraday with its time, and a daily bar of the
  // session still trading is the day so far.
  const settled = useIndexCloseSettled(asOf);
  const streamed = (id: VolatilityIndexId | undefined, date: string | null | undefined) => {
    const level = id ? liveLevels.get(id) : undefined;
    return level && date === new Date(level.observedAt).toISOString().slice(0, 10) ? level : null;
  };
  const latestLevel = tab === "board" ? streamed(selected?.id, selected?.date)
    : tab === "curve" && data?.curve.source === "market-history" ? streamed("vix", data.curve.date)
      : tab === "history" && data?.term.publisher === "Cboe" ? streamed("vix", data.term.termDate) : null;
  const intraday = latestLevel && !settled ? latestLevel : null;
  // An isolated print is no close; it keeps its source time.
  const sparse = tab === "board" && !latestLevel && selected?.sampleSize === 1;
  const observationTime = intraday ? new Date(intraday.observedAt).toISOString()
    : sparse ? selected.history.at(-1)?.observedAt : null;
  const observationBasis = intraday ? "intraday" : sparse ? "observation" : settled ? "close" : DAY_SO_FAR_TEXT;
  const stamp = asOf ? footerStamp(observationTime ?? asOf) : null;
  const sourceLabel = tab === "curve"
    ? (data?.curve.source === "fred" ? "FRED" : "Cboe")
    : tab === "history"
      ? (data?.term.publisher ?? "Cboe")
      : "Cboe, ICE Data Indices, Hang Seng Indexes and FRED";
  const shortSourceLabel = tab === "board" ? "Cboe, ICE, HSI, FRED" : sourceLabel;
  usePaneFooter("volatility", () => ({ info: [
    ...(resource.loading ? [{ id: "loading", progress: true, parts: [{ text: "loading volatility", tone: "muted" as const }] }] : []),
    // A saved copy answering a failed refresh says when it was saved; other stale closes say only that.
    ...savedCopyFooterInfo([result?.savedAt], resource.loading),
    ...(result?.stale && result.savedAt == null ? [staleFooterSegment()] : []),
    ...(data ? [{
      id: "source",
      parts: [{ text: sourceLabel, tone: "muted" as const }],
      variants: shortSourceLabel !== sourceLabel ? [[{ text: shortSourceLabel, tone: "muted" as const }]] : [],
    }] : []),
    // One fact, "close 25 Sep 2026": the basis and its date read as one segment, the date only when it is not today's.
    ...(data || stamp ? [{ id: "basis", parts: [
      ...(data ? [{ text: observationBasis, tone: "muted" as const }] : []),
      ...(stamp ? [{ text: stamp.full, tone: "muted" as const }] : []),
    ], variants: stamp && stamp.full !== stamp.day ? [[...(data ? [{ text: observationBasis, tone: "muted" as const }] : []), { text: stamp.day, tone: "muted" as const }]] : [] }] : []),
  ], hints: [{ id: "view", key: "v", label: scopedHint("volatility:", "View", "iew", language), onPress: cycleTab }] }), [language, resource.loading, result?.stale, result?.savedAt, data, sourceLabel, shortSourceLabel, stamp?.full, stamp?.day, observationBasis, cycleTab]);
  const { strip: tabStrip, rows: tabRows } = usePaneTabs({ tabs, activeValue: tab, onSelect: setTab, focused, dense: true });
  const contentHeight = Math.max(5, height - tabRows);
  const boardColumns = useMemo(() => {
    if (!chinese) return fitBoardColumns(width);
    const columns = localizeScopedColumns("volatility:", BOARD_COLUMNS, language).map((column) => {
      if (column.id === "label") return { ...column, width: 28 };
      if (column.id === "change1d") return { ...column, title: volatilityText("1-day change in points") };
      return column;
    });
    return dropColumnsToFit(columns, width - 1, BOARD_DROP_ORDER);
  }, [chinese, language, width]);
  const curveColumns = useMemo(() => chinese
    ? localizeScopedColumns("volatility:", CURVE_COLUMNS, language).map((column) =>
      column.title ? { ...column, title: volatilityText(column.title) } : column)
    : CURVE_COLUMNS, [chinese, language]);
  const caption = volatilityText(CURVE_CAPTION);
  // The board needs only its rows; the selected index history takes the rest.
  const boardHeight = Math.max(5, Math.min(rows.length + 2, Math.floor(contentHeight * 0.62)));
  const indexAtResize = useIndexAtResize(selectedIndex, boardHeight);
  const curve = data?.curve;
  // The week- and month-back curves come from the histories the board already loaded.
  const lookbacks = useMemo(() => data ? volatilityCurveLookbacks(data) : [], [data]);
  const curveRows = useMemo(() => curve ? volatilityCurveRows(curve, lookbacks) : [], [curve, lookbacks]);
  const curveSeries = useMemo(() => curve ? volatilityCurveSeries(curve, lookbacks, {
    current: curve.termState === "backwardation" ? colors.negative : colors.positive, ghosts: curveGhostColors(colors),
  }) : [], [colors, curve, lookbacks]);
  const curveSelectedId = curveRows.some((row) => row.id === selectedId) ? selectedId : curveRows[0]?.id ?? null;
  useChartTableSelection({ rows: curveRows, getId: curveRowKey, getDate: curveRowPosition, selectedId: curveSelectedId,
    onSelect: setSelectedId, focused, enabled: tab === "curve" });
  const curveHeight = Math.max(1, height - tabRows);
  // The strip's label shares its row with the curve's shape and the point. A
  // curve with fewer than two closes has neither, so the tenors take the band.
  const curveBandStrip = curveStrip(curveSeries, formatIv, { caption: "VIX", selectedPointId: curveSelectedId });
  const curveStats: StatItem[] = curve ? [
    { id: "structure", label: volatilityText("Structure"), value: shownTermState(curve.termState, language) ?? MISSING_VALUE,
      tone: curve.termState === "backwardation" ? "warning" : curve.termState === "contango" ? "positive" : "neutral" },
    { id: "ratio", label: "3M/30D", value: formatSignificant(curve.ratio ?? undefined),
      detail: curve.ratio == null ? undefined : chinese
        ? scopedTemplate("volatility:", "{rank} pctl 1Y", { rank: percentile(curve.ratioPercentile1y) }, language)
        : formatPercentileRank(curve.ratioPercentile1y, "1Y") },
    { id: "spread", label: volatilityText("Spread"), value: chinese && curve.slope == null
      ? MISSING_VALUE : scopedTemplate("volatility:", "{value} pts", { value: number(curve.slope, true) }, language) },
  ] : [];
  const ready = !!data && (data.board.some((row) => row.value != null) || data.fred.metrics.some((metric) => metric.value != null));
  return <Box width={width} height={height} flexDirection="column" overflow="hidden">
    {tabStrip}
    <PaneStatusBody subject="volatility" loading={resource.loading && !ready} error={!ready ? resource.error ?? result?.errors[0] ?? null : null} empty={!resource.loading && !ready}>
      {data && tab === "curve" && <DataTableView<VolatilityCurveRow> focused={focused} columns={curveColumns} items={curveRows}
        rootWidth={width} rootHeight={curveHeight}
        emptyStateTitle="VIX curve unavailable." getItemKey={curveRowKey}
        selection={{ kind: "id", selectedId: curveSelectedId, getId: curveRowKey, onChange: setSelectedId }}
        onActivate={(row) => { setSelectedId(row.id); setTab("board"); }}
        rowNote={(row) => {
          const notes = curvePointWarnings(data, row.label);
          return notes.length ? `${row.label}: ${notes.join("; ")}.` : null;
        }}
        sortColumnId={null} sortDirection="asc"
        getExportMetadata={() => [["as of", data.curve.date], ["source", data.curve.source === "fred" ? "FRED" : "Cboe"], ["units", "volatility points"], ["warnings", ...notices]]}
        renderCell={(row, column) => {
          if (column.id === "tenor") return { text: row.tenor, color: row.value == null ? colors.textMuted : colors.text };
          if (column.id === "value") return { text: number(row.value), color: row.value == null ? colors.textMuted : colors.textBright };
          const change = column.id === "change1w" ? row.change1w : row.change1m;
          // Up and down colors, as on every board; the board's 1Y percentile says whether vol is high.
          return { text: number(change, true), color: change == null ? colors.textMuted : signColor(change) };
        }}
        rootBefore={<ChartTableHeader width={width} height={curveHeight} tableRows={curveRows.length} figures={curveStats} chart={curveBandStrip ? {
          render: (size) => <CurveSurface series={curveSeries} width={size.width} height={size.height} display="chart"
            caption={caption} xScale="log" formatValue={formatIv} formatAxisValue={formatIv}
            selectedPointId={curveSelectedId} selectionPicked={curveSelectedId === selectedId}
            onSelectedPointChange={(id) => setSelectedId(id)} />,
          minRows: curveSurfaceMinRows({ series: curveSeries, width, caption }),
          strip: curveBandStrip,
        } : null} />} />}
      {data && tab === "history" && <VolatilityHistoryChart term={data.term} width={width} height={contentHeight} focused={focused} />}
      {data && tab === "board" && <>
        <DataTableView<VolatilityBoardRow> focused={focused} columns={boardColumns} items={rows} rootWidth={width} rootHeight={boardHeight}
          scrollToIndex={selected ? indexAtResize : undefined} scrollToIndexVersion={boardHeight}
          emptyStateTitle="Volatility indices unavailable." getItemKey={(row) => row.id} selection={{ kind: "id", selectedId: selected?.id ?? null, getId: (row) => row.id, onChange: setSelectedId }}
          onActivate={(row) => setSelectedId(row.id)} sortable
          rowNote={(row) => row.warnings.length ? `${row.label}: ${row.warnings.join("; ")}.` : null}
          {...sortProps}
          onSortChange={(columnId, direction) => setSort({ columnId, direction })}
          getExportMetadata={() => [["basis", "daily history; sparse observations retain their timestamp"], ["percentile", "one year, at least 200 observations and 300 calendar days"], ["warnings", ...notices]]}
          renderCell={(row, column) => column.id === "label"
            ? { ...displayCell(boardName(row, "en"), boardName(row, language)), color: row.value == null ? colors.textMuted : colors.text }
            : column.id === "id" && row.warnings.length
            // A row with a note under the table when selected says so on its symbol.
            ? { text: row.id.toUpperCase(), color: colors.warning }
            : ({ text: column.id === "id" ? row.id.toUpperCase()
            : column.id === "percentile1y" ? percentile(row.percentile1y)
            : ["value", "change1d", "change1dPercent"].includes(column.id)
              ? number(row[column.id as "value" | "change1d" | "change1dPercent"], column.id.startsWith("change"))
              : formatDay(row.date),
            ...(column.id === "date" && row.date ? { value: row.date } : {}),
            // Changes take the sign; vol high for its year is the warning a rise used to carry.
            color: column.id.startsWith("change") && row.change1d != null ? signColor(row.change1d)
              : column.id === "percentile1y" && row.percentile1y != null && Math.round(row.percentile1y) >= 80 ? colors.warning
              : row.value == null ? colors.textMuted : colors.text })} />
        {selected && <>
          <Box height={1} paddingX={1} style={nativePaneChrome ? RULE_ABOVE : undefined}><Text fg={colors.textDim}>{`${selected.id.toUpperCase()} · ${boardName(selected, language)}`}</Text></Box>
          <VolatilityIndexHistoryChart row={selected} width={width} height={Math.max(3, contentHeight - boardHeight - 1)} focused={focused} />
        </>}
      </>}
    </PaneStatusBody>
  </Box>;
}
