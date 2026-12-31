import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
} from "react";
import { useCompositeChartKeyboard } from "./use-composite-chart-keyboard";
import { CaptureChartRowsContext } from "../../layout/pane/capture-status";
import { useCompositeViewport } from "./use-composite-viewport";
import { CompositePanelSurface } from "./panel-surface";
import { MINIMUM_AXIS_LABEL_WIDTH, compositeAxisLabelWidth } from "./panel-labels";
import { AXIS_DOUBLE_PRESS_MS, isVerticalWheelDirection } from "./panel-gestures";
import { type ChartToolSpan, isDrawingTool, type ChartDrawing } from "./tools";
import { ChartDrawingStore, NO_DRAWINGS } from "./drawing-store";
import { CompositeLegend } from "./legend";
import { compositeRangeStatisticsLevels } from "./range-statistics";
import { ChartToolbar, CHART_TOOLBAR_WIDTH } from "./toolbar";
import { AsciiText, Box, ChartSurface, Text, useUiCapabilities, type BoxRenderable } from "../../../ui";
import { Button } from "../../ui/button";
import { useLiveStretch } from "../../../ui/live-stretch";
import { useOptionalPaneInstanceId, usePaneSettingValue } from "../../../state/app/context";
import {
  CHART_LAYOUT_SETTING_KEY,
  NO_CHART_LAYOUT,
  draggedPanelWeights,
  minimumPanelRows,
  parseChartLayoutPrefs,
  patchChartLayout,
  stepTopPanel,
  type ChartLayoutPrefs,
} from "./chart-layout";
import { usePaneFocused } from "../../../state/app/activity";
import { useTabCursorLink } from "../../../state/app/tab-cursor";
import { useThemeColors, useThemeId } from "../../../theme/theme-context";
import { themedSeriesColor } from "../../../theme/series-colors";
import { CHART_PALETTE, chartPaletteColor } from "../../../theme/chart-palette";
import type { ThemeColors } from "../../../theme/colors";
import { themeKeysDirection } from "../../../theme/themes";
import { assignSeriesLineCues } from "./series-cues";
import { chartSurfaceBackground, usePaneSurface } from "../../layout/pane/surface";
import { CHART_WATERMARK_ROLE } from "../../../utils/screenshot-watermark";
import { displayWidth } from "../../../utils/format";
import { useAppLanguage } from "../../../i18n/react";
import type { ResolvedSeries } from "../../../time-series/types";
import { isIntradayResolution } from "../../../time-series/resolution";
import { isOhlcSeriesStyle } from "../../../time-series/spec";
import { downsampleCompositeChartScene } from "./downsample";
import { reuseResolvedSeriesList } from "./panel-series";
import { chartText } from "../chart-text";
import { fallingBarColor, risingBarColor } from "../core/palette";
import { consumeChartMouseEvent, type ChartMouseEvent } from "../core/pointer";
import { useChartViewResetListener } from "../core/view-reset";
import { useShowChartTextFallback } from "../native/use-chart-text-fallback";
import { EventCaptions, StaticXAxisLabels, StaticXMarkerLabels, StaticXMarkerOverlay } from "./axis-overlays";
import { layoutEventCaptions } from "./event-captions";
import { formatCandleCountdown, formatCompositeCursorAxisDate } from "./format";
import {
  createCompositeCursorSource,
  createValueStore,
  useCursorScene,
  type CompositeCursorSource,
} from "./cursor-source";
import {
  resolveCompositeWheelPan,
  resolveCompositeWheelZoom,
  type CompositeNavigationFrame,
  type CompositeViewportRange,
} from "./interactions";
import { NO_VALUE_SCALES, resolveAxisDragSpanFactor } from "./value-scale";
import { useCompositeValueScales } from "./use-composite-value-scales";
import { COMPOSITE_RIGHT_OFFSET_RATIO, projectCompositeTimestamp } from "./time-scale";
import {
  allocateCompositePanelHeights,
  buildCompositeChartScene,
  compositeCursorAsOf,
  resizeCompositePanel,
  resolveAdjacentCompositeCursorDate,
} from "./scene";
import { buildCompositeTimeAxisLayout, buildCompositeViewportTimeAxisLayout } from "./time-axis";
import type {
  CompositeChartColors,
  CompositeChartProps,
  CompositeChartScene,
  CompositeChartEvent,
  CompositeChartXMarker,
  CompositeEventGuide,
  CompositePanelScene,
} from "./types";

// Wordmark cell grid at scale 1 (15 columns of 8px, 4 rows of 12px).
const WATERMARK_BASE_WIDTH_PX = 120;
const WATERMARK_BASE_HEIGHT_PX = 48;

/** The most lines a legend wraps to, and the plot rows each panel keeps when it does. */
const MAX_LEGEND_ROWS = 3;
const MIN_PANEL_ROWS_BESIDE_WRAPPED_LEGEND = 4;

/** Size the screenshot wordmark to roughly half the plot width, capped so it stays a mark rather than a poster. */
function chartWatermarkScale(plotWidthPx: number, plotHeightPx: number): number | null {
  const scale = Math.min(
    (plotWidthPx * 0.5) / WATERMARK_BASE_WIDTH_PX,
    (plotHeightPx * 0.4) / WATERMARK_BASE_HEIGHT_PX,
    3,
  );
  return scale >= 1 ? Math.round(scale * 4) / 4 : null;
}

const NO_X_MARKERS: readonly CompositeChartXMarker[] = [];
const NO_EVENTS: readonly CompositeChartEvent[] = [];
const NO_PROJECTED_EVENTS: readonly { event: CompositeChartEvent; guide: CompositeEventGuide }[] = [];
const subscribeToNothing = () => () => {};
const holdsNothing = () => false;
const pinsNothing = () => null;

function finiteTimestampOrNull(date: Date | null | undefined): number | null {
  const timestamp = date?.getTime() ?? null;
  return timestamp !== null && Number.isFinite(timestamp) ? timestamp : null;
}

/**
 * Desktop: the rows below the plot span the chart's box and their labels the width the gutters leave,
 * so when a resize draws the box at a new size between renders, or CSS sizes it to the box it sits in (`useLiveStretch`), they follow it by CSS.
 */
const DESKTOP_FULL_ROW = { width: "100%" } as const;
const DESKTOP_PLOT_COLUMN = { flex: "1 1 0px", width: "auto", minWidth: 0 } as const;
/** The time axis row where a drag on it zooms time. */
const TIME_AXIS_ROW = { ...DESKTOP_FULL_ROW, cursor: "ew-resize" } as const;

/** Whether a series draws a bar that fell in the chart's falling colour, beside its own for one that rose. */
const drawsFallingBars = (series: ResolvedSeries) => isOhlcSeriesStyle(series.style)
  || (series.style === "columns" && series.points.some((point) => point.fell));

/**
 * Each series in the colour the theme draws it: a default-palette slot in the theme's own palette
 * where it has one, a colour picked from the chart's palette lifted to read on its page, and bars that
 * rise in the theme's `positive` in the market's up colour.
 */
function useThemedSeriesList(list: ResolvedSeries[], themeId: string, theme: ThemeColors): ResolvedSeries[];
function useThemedSeriesList(list: ResolvedSeries[] | undefined, themeId: string, theme: ThemeColors): ResolvedSeries[] | undefined;
function useThemedSeriesList(list: ResolvedSeries[] | undefined, themeId: string, theme: ThemeColors): ResolvedSeries[] | undefined {
  return useMemo(() => {
    if (!list) return list;
    let moved = false;
    const themed = list.map((entry) => {
      const risen = risingBarColor(entry.color, theme);
      const color = risen !== entry.color && drawsFallingBars(entry) ? risen
        : chartPaletteColor(themedSeriesColor(entry.color, themeId), themeId);
      if (color === entry.color) return entry;
      moved = true;
      return { ...entry, color };
    });
    return moved ? themed : list;
  }, [list, theme, themeId]);
}

/** A line broken between its " · " parts to fit `width` cells, each part kept whole. */
function centeredLines(text: string, width: number): string[] {
  const lines: string[] = [];
  for (const part of text.split(" · ")) {
    const last = lines.at(-1);
    if (last !== undefined && last.length + 3 + part.length <= width) lines[lines.length - 1] = `${last} · ${part}`;
    else lines.push(part);
  }
  return lines;
}

type ChartLayoutUpdate = (update: (layout: ChartLayoutPrefs) => ChartLayoutPrefs) => void;
type ChartLayoutChild = (layout: ChartLayoutPrefs, update: ChartLayoutUpdate) => ReactNode;

/** A chart in a pane keeps its layout in the pane's settings, read as it renders so it never paints twice. */
function PaneChartLayout({ paneInstanceId, children }: { paneInstanceId: string; children: ChartLayoutChild }) {
  const [stored, setStored] = usePaneSettingValue<unknown>(CHART_LAYOUT_SETTING_KEY, undefined, paneInstanceId);
  const layout = useMemo(() => parseChartLayoutPrefs(stored), [stored]);
  const update = useCallback<ChartLayoutUpdate>((change) => {
    setStored((current: unknown) => {
      const previous = parseChartLayoutPrefs(current);
      const next = change(previous);
      if (next === previous) return current;
      return next === NO_CHART_LAYOUT ? undefined : next;
    });
  }, [setStored]);
  return <>{children(layout, update)}</>;
}

/** A chart outside a pane (a share page) keeps its layout while it is mounted. */
function LocalChartLayout({ children }: { children: ChartLayoutChild }) {
  const [layout, setLayout] = useState<ChartLayoutPrefs>(NO_CHART_LAYOUT);
  const update = useCallback<ChartLayoutUpdate>((change) => setLayout(change), []);
  return <>{children(layout, update)}</>;
}

export function CompositeChart(props: CompositeChartProps) {
  const themeId = useThemeId();
  const theme = useThemeColors();
  const series = useThemedSeriesList(props.series, themeId, theme);
  const legendSeries = useThemedSeriesList(props.legendSeries, themeId, theme);
  const paneInstanceId = useOptionalPaneInstanceId();
  const chart: ChartLayoutChild = (layout, update) => (
    <ThemedCompositeChart {...props} series={series} legendSeries={legendSeries} chartLayout={layout} onChartLayoutChange={update} />
  );
  return paneInstanceId
    ? <PaneChartLayout paneInstanceId={paneInstanceId}>{chart}</PaneChartLayout>
    : <LocalChartLayout>{chart}</LocalChartLayout>;
}

function ThemedCompositeChart({
  series,
  legendSeries,
  timelineSeries,
  panels,
  width,
  height,
  focused = false,
  cursorDate,
  cursorLink,
  viewport,
  clipToViewport = false,
  viewportResetKey,
  colors,
  interactive = true,
  navigable = true,
  enterable = false,
  panelRules = !navigable,
  formatAxisValue,
  xAxis,
  events,
  mergeEventCaptions,
  remoteKind,
  allowHistoricalBackfill = false,
  axisWidth = 9,
  showLegend = true,
  plainLines = false,
  candleCountdown,
  showLatestChangePercent = false,
  legendAccessory,
  legendAccessoryWidth,
  showTimeAxis = true,
  emptyMessage = chartText("No chart data"),
  emptyDetail,
  formatValue,
  onCursorDateChange,
  pinKeys = false,
  onPinnedMomentChange,
  onViewportChange,
  onActivate,
  onPress,
  onToggleSeries,
  isSeriesToggleable,
  timePick,
  pricePick,
  levels,
  rangeStatisticsSeriesId,
  chartLayout,
  onChartLayoutChange,
}: CompositeChartProps & { chartLayout: ChartLayoutPrefs; onChartLayoutChange: ChartLayoutUpdate }) {
  const activeThemeColors = useThemeColors();
  const keysDirection = themeKeysDirection(useThemeId());
  const { cellWidthPx = 8, cellHeightPx = 18, pixelRatio = 1, fractionalViewport = false } = useUiCapabilities();
  const isDesktopWeb = useUiCapabilities().nativePaneChrome === true;
  const showTextFallback = useShowChartTextFallback();
  // The chart's own cursor, in epoch ms. A pointer move sets it without
  // rendering the chart: only what draws the crosshair renders (see `cursorSource`).
  const [ownCursor] = useState(() => createValueStore<number | null>(null));
  const [toolSpan, setToolSpan] = useState<ChartToolSpan | null>(null);
  const [pointerDragging, setPointerDragging] = useState(false);
  const paneFocused = usePaneFocused();
  const paneInstanceId = useOptionalPaneInstanceId();
  const [drawings, setDrawings] = useState<readonly ChartDrawing[]>(NO_DRAWINGS);
  const [selectedDrawingId, setSelectedDrawingId] = useState<string | null>(null);
  const [drawColor, setDrawColor] = useState<string>(CHART_PALETTE[0]);
  const addDrawing = useCallback((drawing: ChartDrawing) => {
    setDrawings((current) => [...current, drawing]);
    setSelectedDrawingId(drawing.id);
  }, []);
  const editDrawing = useCallback((
    id: string,
    update: (drawing: ChartDrawing) => ChartDrawing,
  ) => {
    setDrawings((current) => current.map((drawing) => drawing.id === id ? update(drawing) : drawing));
  }, []);
  const removeDrawing = useCallback(() => {
    setDrawings((current) => {
      if (current.length === 0) return current;
      const target = selectedDrawingId
        ? current.filter((drawing) => drawing.id !== selectedDrawingId)
        : current.slice(0, -1);
      return target.length === current.length ? current.slice(0, -1) : target;
    });
    setSelectedDrawingId(null);
  }, [selectedDrawingId]);
  const pickDrawColor = useCallback((color: string) => {
    setDrawColor(color);
    if (!selectedDrawingId) return;
    setDrawings((current) => current.map(
      (drawing) => drawing.id === selectedDrawingId ? { ...drawing, color } : drawing,
    ));
  }, [selectedDrawingId]);
  // A cursor the owner rests on without following its moves (a seasonal
  // chart's latest week) is where the chart's own cursor goes back to: the
  // pointer moves it as on any chart, and the pointer leaving returns it.
  const restingCursor = cursorDate !== undefined && !onCursorDateChange;
  const ownsCursor = cursorDate === undefined || restingCursor;
  const ownerCursorTimestamp = finiteTimestampOrNull(cursorDate);
  const totalWidth = Math.max(1, Math.floor(width));
  // A capture that cannot grow draws a chart its body's bottom edge cuts in the rows above the edge.
  const captureChartRows = useContext(CaptureChartRowsContext);
  const captureChartId = useId();
  const captureRows = captureChartRows?.get(captureChartId);
  const totalHeight = Math.max(1, Math.floor(captureRows === undefined ? height : Math.min(height, captureRows)));
  const seriesIdentityRef = useRef<ResolvedSeries[]>([]);
  const stableSeries = reuseResolvedSeriesList(seriesIdentityRef.current, series);
  seriesIdentityRef.current = stableSeries;
  const visibleSeries = useMemo(() => stableSeries.filter((entry) => entry.points.length > 0), [stableSeries]);
  // Panel layout follows the authored series so a panel keeps its height while
  // its data loads; only the marks inside it wait for observations.
  const panelSeries = useMemo(() => stableSeries.filter((entry) => !entry.hidden), [stableSeries]);
  const marketTimelineSeries = useMemo(() => {
    const supplied = timelineSeries?.filter((entry) => entry.points.length > 0) ?? [];
    return supplied.some((entry) => entry.timeBasis?.kind === "market")
      ? supplied
      : visibleSeries;
  }, [timelineSeries, visibleSeries]);
  // A series with no observation in this window stays listed. Dropping it made
  // the legend disagree with the series editor and looked like the chart had
  // silently thrown the series away.
  const visibleLegendSeries = useMemo(
    () => legendSeries ?? visibleSeries,
    [legendSeries, visibleSeries],
  );
  const visibleSeriesIds = useMemo(
    () => new Set(visibleSeries.map((entry) => entry.id)),
    [visibleSeries],
  );
  // Assigned over the legend's list, hidden lines included, so toggling one
  // never restyles the rest.
  const cueSource = legendSeries ?? stableSeries;
  const cueKey = cueSource.map((entry) => `${entry.id}\u0000${entry.style}\u0000${entry.profile ? 1 : 0}\u0000${entry.label}\u0000${entry.color}`).join("\u0001");
  const cueSourceRef = useRef(cueSource);
  cueSourceRef.current = cueSource;
  // Keyed by ids and styles: a live tick hands over new series objects.
  const lineCues = useMemo(() => {
    void cueKey;
    return assignSeriesLineCues(plainLines ? [] : cueSourceRef.current);
  }, [cueKey, plainLines]);
  const {
    navigationFrame, activeUserViewport, effectiveViewport, authoredViewportChanged, authoredGeneration,
    panViewport, panViewportByRatio, zoomViewport, setViewportRange, resetViewport,
  } = useCompositeViewport({
    viewport, viewportResetKey, visibleSeries, marketTimelineSeries,
    allowHistoricalBackfill, onViewportChange,
  });
  // Values scaled by hand belong to the view they were scaled in: a new
  // authored view (another range, another listing) fits them again.
  const { valueScales: heldValueScales, setValueScale, resetPanelValueScale, resetValueScales } = useCompositeValueScales(authoredGeneration);
  const valueScales = authoredViewportChanged ? NO_VALUE_SCALES : heldValueScales;
  const scaledByHand = valueScales !== NO_VALUE_SCALES && Object.keys(valueScales).length > 0;
  // `0`, Reset Zoom and choosing the range again put both axes back.
  const resetView = useCallback(() => {
    resetViewport();
    resetValueScales();
  }, [resetValueScales, resetViewport]);
  // The pane's range control asks for this when its selected range is chosen again.
  useChartViewResetListener(resetView, interactive);
  const timeAxisRows = showTimeAxis ? 1 : 0;
  const axisMarkers = xAxis?.markers ?? NO_X_MARKERS;
  // Events in the view; their captions' row is kept whenever the chart has any, so panning never moves the plot.
  const viewStart = effectiveViewport?.start.getTime() ?? null;
  const viewEnd = effectiveViewport?.end.getTime() ?? null;
  const timedEvents = !xAxis && events?.length ? events : NO_EVENTS;
  const eventsInView = useMemo(() => (
    timedEvents.length === 0 || viewStart === null || viewEnd === null ? NO_EVENTS
      : timedEvents.filter((event) => event.time <= viewEnd && (event.endTime ?? event.time) >= viewStart)
  ), [timedEvents, viewEnd, viewStart]);
  const xMarkerRows = axisMarkers.some((marker) => marker.label) || timedEvents.some((event) => event.captions?.length) ? 1 : 0;
  const panelCount = new Set(panelSeries.map((entry) => entry.panelId)).size;
  // One legend line, or up to a few when its entries cannot share one and each
  // panel keeps a readable plot: the legend says how many it needs while no
  // cursor moves its values.
  const [legendWantedRows, setLegendWantedRows] = useState(1);
  const legendRoom = totalHeight - timeAxisRows - xMarkerRows - MIN_PANEL_ROWS_BESIDE_WRAPPED_LEGEND * Math.max(1, panelCount);
  const legendRows = showLegend && (visibleSeries.length > 0 || legendAccessory)
    ? Math.max(1, Math.min(legendWantedRows, MAX_LEGEND_ROWS, legendRoom))
    : 0;
  // A forming bar can change its extremes or volume without moving its close.
  const lastTickKey = visibleSeries.map((entry) => {
    const last = entry.points.at(-1);
    if (!last) return entry.id;
    return `${entry.id}:${last.date.getTime()}:${last.close ?? ""}:${last.value ?? ""}:${last.high ?? ""}:${last.low ?? ""}:${last.volume ?? ""}:${entry.latestChangeBasisPoints ?? entry.latestChangePercent ?? ""}`;
  }).join("|");
  const plotHeight = Math.max(panelCount, totalHeight - legendRows - timeAxisRows - xMarkerRows);
  const paneSurface = usePaneSurface();
  const resolvedColors = useMemo<CompositeChartColors>(() => ({
    background: chartSurfaceBackground(colors?.background, activeThemeColors.bg, paneSurface),
    grid: colors?.grid ?? activeThemeColors.border,
    crosshair: colors?.crosshair ?? activeThemeColors.borderFocused,
    text: colors?.text ?? activeThemeColors.text,
    textDim: colors?.textDim ?? activeThemeColors.textDim,
    negative: fallingBarColor(colors?.negative, activeThemeColors),
  }), [activeThemeColors, colors, paneSurface]);
  const language = useAppLanguage();
  // The button on a panel that has the whole plot.
  const restorePanelsLabel = chartText("All panels");
  const rangeStatisticsLevels = useMemo(() => {
    void lastTickKey;
    return compositeRangeStatisticsLevels(
      panelSeries.find((entry) => entry.id === rangeStatisticsSeriesId),
      effectiveViewport,
      resolvedColors.textDim,
      formatValue,
    );
  }, [effectiveViewport, formatValue, language, lastTickKey, panelSeries, rangeStatisticsSeriesId, resolvedColors.textDim]);
  const displayedLevels = useMemo(() => (
    levels && rangeStatisticsLevels && levels.seriesId === rangeStatisticsLevels.seriesId
      ? { ...levels, items: [...levels.items, ...rangeStatisticsLevels.items] }
      : levels ?? rangeStatisticsLevels
  ), [levels, rangeStatisticsLevels]);
  // A custom x axis means x is not time: a tenor, a fraction, a return. Its
  // last observation belongs at the right edge, under its own label.
  const rightOffsetRatio = xAxis ? 0 : COMPOSITE_RIGHT_OFFSET_RATIO;
  const projectedScene = useMemo(() => {
    // lastTickKey busts this memo when a live tick mutates series identity in place.
    void lastTickKey;
    return buildCompositeChartScene(panelSeries, panels, {
      candleCountdown,
      width: 1,
      height: Math.max(panelCount, 1),
      viewport: effectiveViewport ?? undefined,
      clipToViewport,
      timelineSeries: marketTimelineSeries,
      rightOffsetRatio,
      valueScales,
      referenceLevels: rangeStatisticsLevels,
    });
  }, [
    candleCountdown,
    clipToViewport,
    effectiveViewport,
    lastTickKey,
    marketTimelineSeries,
    panelCount,
    panelSeries,
    panels,
    rightOffsetRatio,
    rangeStatisticsLevels,
    valueScales,
  ]);
  // Gutters follow the axes the scene actually built. Reading the series list
  // instead drops a gutter the moment its series has no observation in view,
  // which is exactly what a zoom does, taking the axis labels with it.
  const scenePanels = projectedScene?.panels;
  const hasLeftAxis = scenePanels
    ? scenePanels.some((panel) => !!panel.axes.left)
    : visibleSeries.some((entry) => entry.axis === "left");
  const hasRightAxis = scenePanels
    ? scenePanels.some((panel) => !!panel.axes.right)
    : visibleSeries.some((entry) => entry.axis === "right");
  const maximumAxisWidth = Math.max(0, Math.floor(axisWidth));
  // Gutters follow their labels. A fixed budget left dead space beside short
  // prices, which costs plot width on every chart that does not need it.
  const axisCount = Number(hasLeftAxis) + Number(hasRightAxis);
  // Keep at least half the chart (and 12 cells on small charts) for the plot.
  const minimumPlotWidth = Math.min(totalWidth, Math.max(12, Math.floor(totalWidth / 2)));
  const availableAxisWidth = axisCount > 0
    ? Math.max(0, Math.floor((totalWidth - minimumPlotWidth) / axisCount) - 1)
    : 0;
  // Heights a drag is setting, shown before they are kept.
  const [draftPanelWeights, setDraftPanelWeights] = useState<Readonly<Record<string, number>> | null>(null);
  const panelWeights = draftPanelWeights ?? chartLayout.panelWeights;
  useEffect(() => setDraftPanelWeights(null), [chartLayout.panelWeights]);
  // A panel given the whole plot, while the chart still has it and another.
  const maximizedPanelId = projectedScene && projectedScene.panels.length > 1
    && projectedScene.panels.some((panel) => panel.id === chartLayout.maximizedPanelId)
    ? chartLayout.maximizedPanelId ?? null
    : null;
  const layoutPanels = useMemo<CompositePanelScene[] | null>(() => {
    if (!projectedScene) return null;
    const panelSpecById = new Map(panels.map((panel) => [panel.id, panel] as const));
    const shown = maximizedPanelId
      ? projectedScene.panels.filter((panel) => panel.id === maximizedPanelId)
      : projectedScene.panels;
    const panelHeights = allocateCompositePanelHeights(
      shown.map((panel) => ({
        id: panel.id,
        height: panelWeights?.[panel.id] ?? panelSpecById.get(panel.id)?.height,
      })),
      plotHeight,
    );
    // Terminal labels snap to rows; a fractional viewport places them exactly.
    return shown.map((panel) => {
      const resized = resizeCompositePanel(panel, panelHeights.get(panel.id) ?? 1, !fractionalViewport);
      return lineCues.size > 0 ? { ...resized, lineCues } : resized;
    });
  }, [fractionalViewport, lineCues, maximizedPanelId, panelWeights, panels, plotHeight, projectedScene]);
  // What a resize starts from: each shown panel's rows, and the weights they share.
  const panelLayoutRef = useRef<{ rows: { id: string; rows: number; weight: number }[]; weightTotal: number }>({ rows: [], weightTotal: 0 });
  {
    const rows = (layoutPanels ?? []).map((panel) => {
      const weight = panelWeights?.[panel.id] ?? panels.find((spec) => spec.id === panel.id)?.height;
      return { id: panel.id, rows: panel.height, weight: typeof weight === "number" && Number.isFinite(weight) && weight > 0 ? weight : 1 };
    });
    panelLayoutRef.current = { rows, weightTotal: rows.reduce((sum, entry) => sum + entry.weight, 0) };
  }
  // Static overview charts also pin the latest price with cursor precision.
  const includeCursorLabels = interactive || cursorDate !== undefined || !!scenePanels?.some((panel) => panel.lastPrice);
  const includeSeriesTags = isDesktopWeb && (interactive || cursorDate !== undefined);
  const resolvedAxisWidth = useMemo(() => maximumAxisWidth === 0 ? 0 : Math.min(
    availableAxisWidth,
    Math.max(
      Math.min(MINIMUM_AXIS_LABEL_WIDTH, maximumAxisWidth),
      candleCountdown ? formatCandleCountdown(candleCountdown, candleCountdown.start).length : 0,
      ...(displayedLevels?.items ?? []).map((level) => level.axisLabel?.length ?? 0),
      ...(layoutPanels ?? []).flatMap((panel) => (["left", "right"] as const).map((side) => {
        const width = compositeAxisLabelWidth(panel.axes[side], formatAxisValue, includeCursorLabels);
        if (!includeSeriesTags || !width) return includeCursorLabels ? width : Math.min(width, maximumAxisWidth);
        const count = panel.series.filter(({ source }) => source.axis === side && !source.hidden).length;
        const lanes = Math.max(1, Math.ceil(count / Math.max(1, Math.floor(panel.height))));
        // Reserve the observation leaders and dense-panel lanes before hover,
        // so moving the crosshair never moves the plot or its time axis.
        return (width + 1) * lanes;
      })),
    ),
  ), [availableAxisWidth, candleCountdown, displayedLevels?.items, formatAxisValue, includeCursorLabels, includeSeriesTags, layoutPanels, maximumAxisWidth]);
  const leftAxisWidth = hasLeftAxis ? resolvedAxisWidth : 0;
  const rightAxisWidth = hasRightAxis ? resolvedAxisWidth : 0;
  const axisGap = resolvedAxisWidth > 0 ? 1 : 0;
  const horizontalReserved = leftAxisWidth + rightAxisWidth
    + axisGap * ((leftAxisWidth ? 1 : 0) + (rightAxisWidth ? 1 : 0));
  const plotWidth = Math.max(1, totalWidth - horizontalReserved);
  const watermarkScale = isDesktopWeb
    ? chartWatermarkScale(plotWidth * cellWidthPx, plotHeight * cellHeightPx)
    : null;
  const downsampleWidth = Math.max(
    1,
    Math.round(plotWidth * cellWidthPx * Math.max(1, pixelRatio)),
  );
  // An event is a guide at its time on the scale the bars are drawn on, so it sits on its bar.
  const projectedEvents = useMemo(() => {
    if (eventsInView.length === 0 || !projectedScene) return NO_PROJECTED_EVENTS;
    const projected = eventsInView.flatMap((event) => {
      const ratio = projectCompositeTimestamp(projectedScene.timeScale, event.time)?.ratio;
      const end = event.endTime === undefined ? undefined : projectCompositeTimestamp(projectedScene.timeScale, event.endTime)?.ratio;
      if (ratio == null || event.endTime !== undefined && end == null) return [];
      if (end === undefined ? ratio < 0 || ratio > 1 : end! < 0 || ratio > 1) return [];
      const guide: CompositeEventGuide = { xRatio: ratio, ...(end !== undefined ? { endXRatio: end! } : {}), dotted: event.dotted === true };
      return [{ event, guide }];
    });
    return projected.length > 0 ? projected : NO_PROJECTED_EVENTS;
  }, [eventsInView, projectedScene]);
  const baseScene = useMemo<CompositeChartScene | null>(() => {
    if (!projectedScene || !layoutPanels) return null;
    const eventGuides = projectedEvents.length > 0 ? projectedEvents.map(({ guide }) => guide) : null;
    const laidOut: CompositeChartScene = {
      ...projectedScene,
      width: plotWidth,
      height: layoutPanels.reduce((sum, panel) => sum + panel.height, 0),
      panels: eventGuides ? layoutPanels.map((panel) => ({ ...panel, eventGuides })) : layoutPanels,
      // A panel with the whole plot still leaves the legend every series' value.
      ...(maximizedPanelId ? { cursorPanels: projectedScene.panels } : {}),
    };
    return downsampleCompositeChartScene(laidOut, downsampleWidth);
  }, [downsampleWidth, layoutPanels, maximizedPanelId, plotWidth, projectedEvents, projectedScene]);
  // The events' captions, in the row under the axis, each beside its guide.
  const eventCaptions = useMemo(() => {
    if (projectedEvents.length === 0) return [];
    const column = (ratio: number) => Math.round(Math.min(1, Math.max(0, ratio)) * Math.max(0, plotWidth - 1));
    return layoutEventCaptions(projectedEvents.map(({ event, guide }) => ({
      event, from: column(guide.xRatio), to: column(guide.endXRatio ?? guide.xRatio),
    })), plotWidth, mergeEventCaptions);
  }, [mergeEventCaptions, plotWidth, projectedEvents]);
  // The cursor shown: the chart's own, or else the owner's.
  const currentCursorTimestamp = useCallback(
    () => (ownsCursor ? ownCursor.get() : null) ?? ownerCursorTimestamp,
    [ownCursor, ownerCursorTimestamp, ownsCursor],
  );
  const normalizedCursorTimestamp = currentCursorTimestamp();
  // A custom x axis is not time, so there is no time to share. Otherwise an
  // interactive chart in a pane shares its crosshair with every chart in the
  // pane's layout tab, its siblings in the pane included: each chart is its
  // own source, so they never take turns. A chart that stops taking the
  // pointer for a while (under a dialog) keeps its place, so a cursor it
  // holds stays shared. Only an interactive chart shows the tab's pin and
  // lifts it, so only one counts toward keeping it.
  const chartId = useId();
  const tabLink = useTabCursorLink(
    cursorLink === undefined && !xAxis && paneInstanceId !== null ? `${paneInstanceId}${chartId}` : null,
    { viewer: interactive },
  );
  const link = xAxis ? undefined
    : cursorLink === undefined ? interactive ? tabLink : undefined
      : cursorLink ?? undefined;
  const subscribeToLink = link?.subscribe ?? subscribeToNothing;
  const sharedTime = link?.time;
  // Charts sharing a cursor show one: another chart's while it holds it, in
  // place of this one's own. An owner's resting cursor, such as a table's
  // selected row, comes back when it clears. Whether one shows renders the
  // chart; where it is renders only what draws it (see `cursorSource`).
  const showsSharedCursor = useSyncExternalStore(subscribeToLink, useCallback(() => sharedTime?.() != null, [sharedTime]));
  const holdsSharedCursor = useSyncExternalStore(subscribeToLink, link?.held ?? holdsNothing);
  const pinnedCursor = useSyncExternalStore(subscribeToLink, link?.pinned ?? holdsNothing);
  // An owner that follows the pin (a table under the chart) is told where it
  // moves, so only a chart that shares the tab's crosshair moves the owner.
  // A chart that goes (the band folding to a strip) leaves it nothing to follow.
  const pinnedMoment = useSyncExternalStore(subscribeToLink, link?.pinnedMoment ?? pinsNothing);
  useEffect(() => {
    onPinnedMomentChange?.(pinnedMoment);
    return () => onPinnedMomentChange?.(null);
  }, [onPinnedMomentChange, pinnedMoment]);
  const publishCursor = link?.publish;
  const cursorSource = useMemo<CompositeCursorSource | null>(() => baseScene ? createCompositeCursorSource({
    baseScene,
    own: ownsCursor ? ownCursor : null,
    fallback: ownerCursorTimestamp,
    link,
  }) : null, [baseScene, link, ownCursor, ownerCursorTimestamp, ownsCursor]);
  const lastCursorTimestampRef = useRef<number | null>(normalizedCursorTimestamp);
  const renderedCursorTimestampRef = useRef<number | null>(normalizedCursorTimestamp);
  // The cursor last shown, which a move to the same time does not report
  // again. It follows the chart's own cursor as it moves, between renders.
  const syncShownCursor = useCallback(() => {
    const shown = currentCursorTimestamp();
    if (renderedCursorTimestampRef.current === shown) return;
    renderedCursorTimestampRef.current = shown;
    lastCursorTimestampRef.current = shown;
  }, [currentCursorTimestamp]);
  syncShownCursor();
  useEffect(() => ownCursor.subscribe(syncShownCursor), [ownCursor, syncShownCursor]);

  const updateCursor = useCallback((date: Date | null) => {
    const timestamp = date?.getTime() ?? null;
    const nextTimestamp = timestamp !== null && Number.isFinite(timestamp) ? timestamp : null;
    if (lastCursorTimestampRef.current === nextTimestamp) return;
    lastCursorTimestampRef.current = nextTimestamp;
    if (ownsCursor) ownCursor.set(nextTimestamp);
    onCursorDateChange?.(date);
    publishCursor?.(date && baseScene && nextTimestamp !== null ? compositeCursorAsOf(baseScene, date) : null);
  }, [baseScene, onCursorDateChange, ownCursor, ownsCursor, publishCursor]);
  // Another chart taking the cursor, or clearing it, takes it from this one,
  // so it does not come back here later. Read live: a move since the render
  // makes this chart's cursor the shared one again.
  useEffect(() => {
    void holdsSharedCursor;
    if (!link || !ownsCursor || lastCursorTimestampRef.current === null || link.held()) return;
    updateCursor(null);
  }, [holdsSharedCursor, link, ownsCursor, updateCursor]);
  // Esc on a chart showing another chart's cursor clears it, as on that chart.
  // While the tab's cursor is pinned the arrows move the pin and Esc unpins it.
  const updateKeyboardCursor = useCallback((date: Date | null) => {
    if (link?.pinned?.()) {
      link.pin?.(date && baseScene ? compositeCursorAsOf(baseScene, date) : null);
      return;
    }
    if (date === null && showsSharedCursor) link?.clear();
    updateCursor(date);
  }, [baseScene, link, showsSharedCursor, updateCursor]);
  // `p` pins the crosshair where it is, this chart's own or another's, so
  // every chart in the tab holds that moment after the pointer leaves.
  // Another chart's is pinned at its own moment, not at the bar it lands on
  // here, so a daily chart pins an intraday chart's minute. With no crosshair
  // it pins the last one shown (the pointer leaves the plot on its way to the
  // footer's pin), and before any, the latest bar, where the arrows start.
  // The last time sits in a ref, so a moving crosshair costs no extra render,
  // and the footer's pin is there from the start: a hint appearing mid-hover
  // would move the plot under the pointer.
  const lastCursorAtRef = useRef<{ time: number; shared: boolean } | null>(null);
  const noteShownCursor = useCallback(() => {
    const cursorAt = cursorSource?.scene().cursorDate?.getTime() ?? null;
    if (cursorAt === null) return;
    const shared = sharedTime?.() ?? null;
    lastCursorAtRef.current = shared !== null ? { time: shared, shared: true } : { time: cursorAt, shared: false };
  }, [cursorSource, sharedTime]);
  noteShownCursor();
  useEffect(() => cursorSource?.subscribe(noteShownCursor), [cursorSource, noteShownCursor]);
  const pinnable = !!link?.pin;
  const togglePin = useCallback(() => {
    if (!link?.pin) return;
    if (link.pinned?.()) {
      link.pin(null);
      return;
    }
    const live = link.time();
    if (live !== null) {
      link.pin(live);
      return;
    }
    if (!baseScene) return;
    const last = lastCursorAtRef.current;
    if (last?.shared) {
      link.pin(last.time);
      return;
    }
    const date = last ? new Date(last.time) : resolveAdjacentCompositeCursorDate(baseScene, null, -1);
    if (date) link.pin(compositeCursorAsOf(baseScene, date));
  }, [baseScene, link]);

  // The layout the user leaves the chart in: kept with the pane, through the
  // latest values, so a handler bound once still acts on what is on screen.
  const layoutStateRef = useRef({ chartLayout, maximizedPanelId, onChartLayoutChange });
  layoutStateRef.current = { chartLayout, maximizedPanelId, onChartLayoutChange };
  const patchLayout = useCallback((patch: ChartLayoutPrefs | ((layout: ChartLayoutPrefs) => ChartLayoutPrefs)) => {
    layoutStateRef.current.onChartLayoutChange((layout) => patchChartLayout(layout, typeof patch === "function" ? patch(layout) : patch));
  }, []);
  // Shift+T and the bar's own button keep it open, or let it fold to the tool in hand again.
  const toggleToolbar = useCallback(() => {
    patchLayout({ toolbarPinned: layoutStateRef.current.chartLayout.toolbarPinned !== true });
  }, [patchLayout]);
  const toggleLegendCollapsed = useCallback(() => patchLayout((layout) => ({ legendCollapsed: !layout.legendCollapsed })), [patchLayout]);
  const resetPanelHeights = useCallback(() => {
    setDraftPanelWeights(null);
    patchLayout({ panelWeights: undefined });
  }, [patchLayout]);
  const resetPanelMaximized = useCallback(() => patchLayout({ maximizedPanelId: undefined }), [patchLayout]);
  const togglePanelMaximized = useCallback((panelId: string) => {
    const maximized = layoutStateRef.current.maximizedPanelId;
    patchLayout({ maximizedPanelId: maximized === panelId ? undefined : panelId });
  }, [patchLayout]);
  // A panel given the whole plot is let go once the chart no longer has it, so
  // it never comes back maximized, and when a panel is added beside it, so the
  // new one shows. The chart's panels are the ones it is given and the ones
  // its series bring; a panel whose data is loading is still given.
  const chartPanelIds = useMemo(() => {
    const ids = new Set(panels.map((panel) => panel.id));
    for (const panel of projectedScene?.panels ?? []) ids.add(panel.id);
    return [...ids].join("\u0000");
  }, [panels, projectedScene]);
  const seenPanelIdsRef = useRef<readonly string[] | null>(null);
  const savedMaximizedPanelId = chartLayout.maximizedPanelId;
  const chartDrawn = projectedScene !== null;
  useEffect(() => {
    const ids = chartPanelIds ? chartPanelIds.split("\u0000") : [];
    const previous = seenPanelIdsRef.current;
    seenPanelIdsRef.current = ids;
    if (!savedMaximizedPanelId) return;
    const gone = chartDrawn && !ids.includes(savedMaximizedPanelId);
    const added = !!previous && previous.length > 1 && previous.includes(savedMaximizedPanelId)
      && ids.some((id) => !previous.includes(id));
    if (gone || added) patchLayout({ maximizedPanelId: undefined });
  }, [chartDrawn, chartPanelIds, patchLayout, savedMaximizedPanelId]);
  // Shift+Up and Shift+Down: the top panel a row taller or shorter.
  const stepTopPanelRows = useCallback((direction: 1 | -1) => {
    const { rows } = panelLayoutRef.current;
    const plotRows = rows.reduce((sum, entry) => sum + entry.rows, 0);
    const weight = stepTopPanel(rows, direction, minimumPanelRows(plotRows, rows.length));
    const top = rows[0];
    if (weight === null || !top) return;
    patchLayout((layout) => ({ panelWeights: { ...layout.panelWeights, [top.id]: weight } }));
  }, [patchLayout]);
  const legendCollapsible = showLegend && visibleLegendSeries.length > 1;
  const legendCollapsed = legendCollapsible && chartLayout.legendCollapsed === true;
  const projectedPanelCount = projectedScene?.panels.length ?? 0;
  const layoutControls = useMemo(() => ({
    toolbarPinned: chartLayout.toolbarPinned === true,
    toggleToolbar,
    legendCollapsible,
    legendCollapsed,
    toggleLegend: toggleLegendCollapsed,
    panelsResizable: (layoutPanels?.length ?? 0) > 1,
    stepTopPanel: stepTopPanelRows,
    panelHeightsSet: projectedPanelCount > 1 && !!chartLayout.panelWeights,
    resetPanelHeights,
    panelMaximized: !!maximizedPanelId,
    restorePanels: resetPanelMaximized,
  }), [
    chartLayout.panelWeights,
    chartLayout.toolbarPinned,
    layoutPanels?.length,
    legendCollapsed,
    legendCollapsible,
    maximizedPanelId,
    projectedPanelCount,
    resetPanelHeights,
    resetPanelMaximized,
    stepTopPanelRows,
    toggleLegendCollapsed,
    toggleToolbar,
  ]);

  const {
    armedTool,
    armTool,
    cancelKeyboardPlacement,
    activateFromPointer,
    legendKeyboardIndex,
    levelHost,
    levelsEditable,
    selectedLevelId,
    setSelectedLevelId,
    keyboardToolDrag,
  } = useCompositeChartKeyboard({
    focused,
    interactive,
    navigable,
    enterable,
    showLegend,
    scene: baseScene,
    cursor: cursorSource,
    cursorDate,
    restingCursor,
    updateCursor: updateKeyboardCursor,
    pin: pinnable ? { pinned: pinnedCursor, toggle: togglePin } : null,
    pinKeys,
    onActivate,
    timePick,
    pricePick,
    levels: displayedLevels,
    visibleLegendSeries,
    visibleSeriesIds,
    onToggleSeries,
    isSeriesToggleable,
    navigationFrame,
    activeUserViewport,
    scaledByHand,
    panViewportByRatio,
    zoomViewport,
    setViewportRange,
    resetViewport: resetView,
    drawings,
    selectedDrawingId,
    setSelectedDrawingId,
    drawColor,
    addDrawing,
    removeDrawing,
    pickDrawColor,
    layout: layoutControls,
  });
  const pressFromPointer = useCallback(() => {
    onPress?.();
    activateFromPointer();
  }, [activateFromPointer, onPress]);
  const pressPlot = useCallback(() => {
    cancelKeyboardPlacement();
    onPress?.();
  }, [cancelKeyboardPlacement, onPress]);
  const handleEmptyMouseScroll = useCallback((event: ChartMouseEvent) => {
    const scroll = event.scroll;
    if (!interactive || !navigationFrame || !scroll) return;
    activateFromPointer();
    consumeChartMouseEvent(event);
    if (event.modifiers.ctrl && isVerticalWheelDirection(scroll.direction)) {
      const factor = resolveCompositeWheelZoom(scroll);
      if (factor < 1) {
        resetViewport();
        return;
      }
      zoomViewport(factor, 0.5);
      return;
    }
    panViewportByRatio(resolveCompositeWheelPan(scroll, plotWidth * cellWidthPx));
  }, [
    activateFromPointer,
    cellWidthPx,
    interactive,
    navigationFrame,
    panViewportByRatio,
    plotWidth,
    resetViewport,
    zoomViewport,
  ]);

  // The time axis under the pointer: a drag zooms time from the newest bar
  // in view, in (left) or out (right), as +/- do; a double click resets it.
  const timeScalable = interactive && navigable && !!navigationFrame && !xAxis;
  const timeAxisGestureRef = useRef<{
    startColumn: number;
    frame: CompositeNavigationFrame;
    from: CompositeViewportRange;
    moved: boolean;
  } | null>(null);
  const lastTimeAxisPressRef = useRef<number | null>(null);
  const latestTimeAxisRef = useRef({ navigationFrame, effectiveViewport, resetViewport, zoomViewport, activateFromPointer, cellWidthPx });
  latestTimeAxisRef.current = { navigationFrame, effectiveViewport, resetViewport, zoomViewport, activateFromPointer, cellWidthPx };
  const timeAxisGestures = useMemo(() => {
    if (!timeScalable) return undefined;
    const column = (event: ChartMouseEvent) => typeof event.preciseX === "number" ? event.preciseX : event.x;
    const release = () => {
      timeAxisGestureRef.current = null;
    };
    return {
      onMouseDown: (event: ChartMouseEvent) => {
        const latest = latestTimeAxisRef.current;
        latest.activateFromPointer();
        consumeChartMouseEvent(event);
        const now = Date.now();
        const last = lastTimeAxisPressRef.current;
        const double = typeof event.detail === "number"
          ? event.detail >= 2
          : last !== null && now - last < AXIS_DOUBLE_PRESS_MS;
        if (double) {
          lastTimeAxisPressRef.current = null;
          timeAxisGestureRef.current = null;
          latest.resetViewport();
          return;
        }
        lastTimeAxisPressRef.current = now;
        timeAxisGestureRef.current = latest.navigationFrame && latest.effectiveViewport
          ? { startColumn: column(event), frame: latest.navigationFrame, from: latest.effectiveViewport, moved: false }
          : null;
      },
      onMouseDrag: (event: ChartMouseEvent) => {
        const gesture = timeAxisGestureRef.current;
        if (!gesture) return;
        consumeChartMouseEvent(event);
        const latest = latestTimeAxisRef.current;
        const deltaPx = (column(event) - gesture.startColumn) * latest.cellWidthPx;
        if (!gesture.moved && Math.abs(deltaPx) < 1) return;
        gesture.moved = true;
        lastTimeAxisPressRef.current = null;
        latest.zoomViewport(1 / resolveAxisDragSpanFactor(deltaPx), 1, { frame: gesture.frame, from: gesture.from });
      },
      onMouseUp: release,
      onMouseDragEnd: release,
    };
  }, [timeScalable]);

  // The line between two panels on the desktop and the web: a drag moves it a
  // row at a time, the panel above taking what the one below gives, and a
  // double click puts back the split the chart was made with.
  const [resizingPanelIndex, setResizingPanelIndex] = useState<number | null>(null);
  const panelResizeRef = useRef<{
    index: number;
    startPixelY: number;
    rows: { id: string; rows: number }[];
    weightTotal: number;
    weights: Readonly<Record<string, number>> | null;
  } | null>(null);
  const latestPanelResizeRef = useRef({ activateFromPointer, cellHeightPx });
  latestPanelResizeRef.current = { activateFromPointer, cellHeightPx };
  const panelsResizableByPointer = interactive && isDesktopWeb && !maximizedPanelId && (layoutPanels?.length ?? 0) > 1;
  const panelDividerGestures = useMemo(() => {
    if (!panelsResizableByPointer) return null;
    const release = () => {
      const gesture = panelResizeRef.current;
      panelResizeRef.current = null;
      setResizingPanelIndex(null);
      const weights = gesture?.weights;
      if (weights) patchLayout((layout) => ({ panelWeights: { ...layout.panelWeights, ...weights } }));
    };
    return (index: number) => ({
      onMouseDown: (event: ChartMouseEvent) => {
        latestPanelResizeRef.current.activateFromPointer();
        consumeChartMouseEvent(event);
        if ((event.detail ?? 0) >= 2) {
          panelResizeRef.current = null;
          setResizingPanelIndex(null);
          resetPanelHeights();
          return;
        }
        const { rows, weightTotal } = panelLayoutRef.current;
        panelResizeRef.current = { index, startPixelY: event.pixelY ?? 0, rows, weightTotal, weights: null };
        setResizingPanelIndex(index);
      },
      onMouseDrag: (event: ChartMouseEvent) => {
        const gesture = panelResizeRef.current;
        if (!gesture) return;
        consumeChartMouseEvent(event);
        const deltaRows = ((event.pixelY ?? gesture.startPixelY) - gesture.startPixelY) / Math.max(1, latestPanelResizeRef.current.cellHeightPx);
        const plotRows = gesture.rows.reduce((sum, entry) => sum + entry.rows, 0);
        // Back where it started, or never a row away, the line saves nothing.
        const weights = draggedPanelWeights(gesture, gesture.index, deltaRows, minimumPanelRows(plotRows, gesture.rows.length));
        gesture.weights = weights;
        setDraftPanelWeights(weights
          ? (current) => ({ ...(current ?? layoutStateRef.current.chartLayout.panelWeights), ...weights })
          : null);
      },
      onMouseUp: release,
      onMouseDragEnd: release,
    });
  }, [panelsResizableByPointer, patchLayout, resetPanelHeights]);

  const leftPadding = leftAxisWidth + (leftAxisWidth ? axisGap : 0);
  const rightPadding = rightAxisWidth + (rightAxisWidth ? axisGap : 0);
  // The axis's ticks do not move with the cursor, so they are laid out once per chart, not per move.
  const timeAxisLayout = useMemo(
    () => baseScene && showTimeAxis ? buildCompositeTimeAxisLayout(baseScene, plotWidth) : null,
    [baseScene, language, plotWidth, showTimeAxis],
  );
  const emptyTimeAxisLayout = !baseScene && showTimeAxis && effectiveViewport
    ? buildCompositeViewportTimeAxisLayout(effectiveViewport, plotWidth)
    : null;

  // On the desktop the chart takes the box it sits in (a fraction of a cell
  // past its cells) and follows a resize by CSS where the boxes above it do;
  // elsewhere, while a resize has the pane ahead of this size, the chart's
  // box takes the size it will render at, the plot takes what the gutters
  // leave, and its bitmap stretches with it until the chart renders there.
  const rootRef = useRef<BoxRenderable | null>(null);
  useLiveStretch(rootRef, totalWidth, totalHeight);
  // Overlays over the plot keep the gutters around it rather than its size.
  const plotInsetStyle = isDesktopWeb
    ? { width: "auto", height: "auto", right: `calc(${rightPadding} * var(--cell-w))`, bottom: `calc(${timeAxisRows + xMarkerRows} * var(--cell-h))` }
    : undefined;

  const renderGutteredRow = (
    content: ReactNode,
    extra: {
      height?: number;
      style?: Record<string, unknown>;
      gestures?: Record<string, unknown>;
      interactive?: boolean;
      role?: string;
    } = {},
  ) => (
    <Box
      flexDirection="row"
      width={totalWidth}
      height={extra.height ?? 1}
      style={extra.style ?? (isDesktopWeb ? DESKTOP_FULL_ROW : undefined)}
      {...extra.gestures}
      data-gloom-interactive={extra.interactive ? "true" : undefined}
      data-gloom-role={extra.role}
    >
      {leftPadding > 0 ? <Box width={leftPadding} /> : null}
      {content}
      {rightPadding > 0 ? <Box width={rightPadding} /> : null}
    </Box>
  );

  if (!baseScene || !cursorSource) {
    const emptyPlotHeight = Math.max(0, totalHeight - legendRows - timeAxisRows - xMarkerRows);
    return (
      <Box
        ref={rootRef}
        flexDirection="column"
        width={totalWidth}
        height={totalHeight}
        overflow="hidden"
        data-gloom-role="composite-chart"
        data-gloom-capture-chart={captureChartRows ? captureChartId : undefined}
      >
        {legendRows > 0 && legendAccessory ? (
          <CompositeLegend
            scene={null}
            series={[]}
            visibleSeriesIds={new Set()}
            width={totalWidth}
            accessory={legendAccessory}
            accessoryWidth={legendAccessoryWidth}
            formatValue={formatValue}
            showLatestChangePercent={showLatestChangePercent}
            onActivate={pressFromPointer}
            onToggleSeries={onToggleSeries}
            isSeriesToggleable={isSeriesToggleable}
            keyboardIndex={legendKeyboardIndex}
          />
        ) : null}
        {emptyPlotHeight > 0 ? renderGutteredRow(
          <ChartSurface
            width={plotWidth}
            height={emptyPlotHeight}
            style={isDesktopWeb ? { ...DESKTOP_PLOT_COLUMN, height: "auto", alignSelf: "stretch" } : undefined}
            alignItems="center"
            justifyContent="center"
            onMouseScroll={interactive && navigable && navigationFrame ? handleEmptyMouseScroll : undefined}
            cursor={interactive && navigable && navigationFrame ? "grab" : undefined}
            data-gloom-interactive={interactive && navigable && navigationFrame ? "true" : undefined}
            data-gloom-role="composite-chart-empty"
            data-gloom-status={/loading/i.test(emptyMessage) ? "loading" : "empty"}
            data-gloom-label={emptyMessage}
          >
            {emptyDetail ? (
              // The kit's empty state: the message dim, what to do about it muted under it.
              <Box flexDirection="column" alignItems="center" maxWidth="100%">
                <Text fg={resolvedColors.textDim} wrapText>{emptyMessage}</Text>
                {centeredLines(emptyDetail, plotWidth - 2).map((line, index) => (
                  <Text key={index} fg={activeThemeColors.textMuted}>{line}</Text>
                ))}
              </Box>
            ) : (
              <Text fg={resolvedColors.textDim} wrapText>{emptyMessage}</Text>
            )}
          </ChartSurface>,
          { height: emptyPlotHeight, style: isDesktopWeb ? { width: "100%", flex: "1 1 0px", height: "auto", minHeight: 0 } : undefined },
        ) : null}
        {emptyTimeAxisLayout ? renderGutteredRow(
          <StaticXAxisLabels
            labels={[emptyTimeAxisLayout.text]}
            positionedLabels={emptyTimeAxisLayout.ticks}
            width={plotWidth}
            color={resolvedColors.textDim}
          />,
        ) : null}
      </Box>
    );
  }

  const withPointerPress = <A extends unknown[]>(fn: (...args: A) => void) => (...args: A) => {
    pressFromPointer();
    fn(...args);
  };

  const renderPlotOverlay = (
    zIndex: number,
    content: ReactNode,
    extra: { centered?: boolean; pointerNone?: boolean; role?: string } = {},
  ) => (
    <Box
      position="absolute"
      left={leftPadding}
      top={legendRows}
      width={plotWidth}
      height={plotHeight}
      zIndex={zIndex}
      alignItems={extra.centered ? "center" : undefined}
      justifyContent={extra.centered ? "center" : undefined}
      style={extra.pointerNone ? (isDesktopWeb ? { ...plotInsetStyle, pointerEvents: "none" } : undefined) : plotInsetStyle}
      data-gloom-role={extra.role}
    >
      {content}
    </Box>
  );

  // The tools belong to the focused pane, and stay while one is in hand or a
  // press drags the plot, so focus moving elsewhere never hides what is
  // drawing. A chart outside a pane (a share page) keeps them.
  const toolbarWanted = paneFocused !== false || armedTool !== null || pointerDragging || toolSpan !== null;
  const showToolbar = interactive && navigable && toolbarWanted && plotWidth > CHART_TOOLBAR_WIDTH + 4;
  // Bars shorter than a day carry a time of day the cursor reads out.
  const intradayBars = baseScene.timeZone !== undefined || visibleSeries.some((entry) => (
    !!entry.historyResolution && isIntradayResolution(entry.historyResolution)
  ));
  // The crosshair labels the moving end, so the axis only adds the anchor.
  const timeAxisMarkers = toolSpan
    ? [{
      ratio: toolSpan.startXRatio,
      label: formatCompositeCursorAxisDate(
        new Date(toolSpan.startTime),
        baseScene.startTime,
        baseScene.endTime,
        baseScene.timeZone,
        intradayBars,
        isDesktopWeb,
      ),
      color: toolSpan.color,
    }]
    : undefined;
  return (
    <Box
      ref={rootRef}
      flexDirection="column"
      width={totalWidth}
      height={totalHeight}
      overflow="hidden"
      // The tool overlay anchors here; without it the desktop pins it to the page.
      position="relative"
      data-gloom-role="composite-chart"
      data-gloom-capture-chart={captureChartRows ? captureChartId : undefined}
      // Where the view and the loaded bars start and end, in epoch ms, for checks that move it.
      data-gloom-view={effectiveViewport ? `${effectiveViewport.start.getTime()}:${effectiveViewport.end.getTime()}` : undefined}
      data-gloom-data={navigationFrame ? `${navigationFrame.dataStart}:${navigationFrame.dataEnd}` : undefined}
    >
      {showLegend ? (
        <CursorLegend
          // Every series' value at the crosshair, the latest ones when the
          // pointer leaves; the price and the time under it sit on the axes.
          cursor={cursorSource}
          series={visibleLegendSeries}
          visibleSeriesIds={visibleSeriesIds}
          lineCues={lineCues}
          cellPlot={showTextFallback && !isDesktopWeb}
          // A color-blind safe theme's blue and vermillion are no convention: a candle series keys them.
          directionDownColor={keysDirection ? resolvedColors.negative : null}
          width={totalWidth}
          accessory={legendAccessory}
          accessoryWidth={legendAccessoryWidth}
          formatValue={formatValue}
          showLatestChangePercent={showLatestChangePercent}
          onActivate={pressFromPointer}
          onToggleSeries={onToggleSeries}
          isSeriesToggleable={isSeriesToggleable}
          keyboardIndex={legendKeyboardIndex}
          rows={legendRows}
          onWantedRowsChange={setLegendWantedRows}
          collapsed={legendCollapsed}
          onToggleCollapsed={legendCollapsible && interactive ? withPointerPress(toggleLegendCollapsed) : undefined}
          pinnedCursor={pinnedCursor}
          intradayBars={intradayBars}
        />
      ) : null}
      {showToolbar ? (
        <ChartToolbar
          armedTool={armedTool}
          isDesktopWeb={isDesktopWeb}
          left={leftPadding}
          top={legendRows}
          drawColor={drawColor}
          showColors={isDrawingTool(armedTool) || !!selectedDrawingId}
          levelTool={levelsEditable}
          maxWidth={plotWidth}
          pinned={chartLayout.toolbarPinned === true}
          onTogglePinned={withPointerPress(toggleToolbar)}
          onArmTool={withPointerPress(armTool)}
          onPickColor={withPointerPress(pickDrawColor)}
        />
      ) : null}
      {maximizedPanelId && interactive ? (
        // A panel with the whole plot says so at its corner, as a value axis
        // scaled by hand does at its foot, and that is the way back.
        <Box
          position="absolute"
          left={leftPadding + Math.max(0, plotWidth - displayWidth(restorePanelsLabel) - 1)}
          top={legendRows}
          width={displayWidth(restorePanelsLabel)}
          height={1}
          zIndex={30}
          style={isDesktopWeb
            ? {
              left: "auto",
              right: `calc(${rightPadding} * var(--cell-w) + var(--gloom-space-xs))`,
              top: `calc(${legendRows} * var(--cell-h) + var(--gloom-space-xs))`,
              width: "auto",
              height: "auto",
            }
            : undefined}
          data-gloom-role="composite-chart-panels-restore"
        >
          <Button
            label={chartText("Show All Panels")}
            displayLabel={restorePanelsLabel}
            title={chartText("One panel has the chart. Show every panel again (or double-click the plot).")}
            variant="secondary"
            compact
            stopPropagation
            onPress={withPointerPress(resetPanelMaximized)}
          />
        </Box>
      ) : null}
      {paneInstanceId ? (
        <ChartDrawingStore
          paneInstanceId={paneInstanceId}
          drawings={drawings}
          onRestore={setDrawings}
        />
      ) : null}
      {baseScene.panels.map((panel, index) => (
        <CompositePanelSurface
          key={panel.id}
          panel={panel}
          scene={baseScene}
          cursor={cursorSource}
          plotWidth={plotWidth}
          leftAxisWidth={leftAxisWidth}
          rightAxisWidth={rightAxisWidth}
          axisGap={axisGap}
          colors={resolvedColors}
          interactive={interactive}
          navigable={navigable}
          formatAxisValue={formatAxisValue}
          remoteKind={remoteKind}
          viewport={effectiveViewport!}
          frame={navigationFrame!}
          armedTool={armedTool}
          drawings={drawings}
          selectedDrawingId={selectedDrawingId}
          drawColor={drawColor}
          onDraw={addDrawing}
          onEditDrawing={editDrawing}
          onSelectDrawing={setSelectedDrawingId}
          onActivate={activateFromPointer}
          onCursorDateChange={updateCursor}
          sharedCursor={showsSharedCursor}
          onPanViewport={panViewport}
          onZoomViewport={zoomViewport}
          onSetViewport={setViewportRange}
          onToolSpanChange={setToolSpan}
          onDragActiveChange={setPointerDragging}
          keyboardToolDrag={keyboardToolDrag?.panelId === panel.id ? keyboardToolDrag : null}
          onPointerPress={pressPlot}
          showTextFallback={showTextFallback}
          onPickTime={timePick?.onPick}
          onPickPrice={pricePick?.onPick}
          levels={levelHost?.panel.id === panel.id ? displayedLevels ?? null : null}
          selectedLevelId={selectedLevelId}
          onSelectLevel={setSelectedLevelId}
          valueScalable={interactive}
          onSetValueScale={setValueScale}
          onResetValueScale={resetPanelValueScale}
          ruleAbove={index > 0 && panelRules}
          dividerAbove={index > 0 && panelDividerGestures
            ? { active: resizingPanelIndex === index, gestures: panelDividerGestures(index) }
            : null}
          onToggleMaximized={interactive && navigable && projectedPanelCount > 1 ? () => togglePanelMaximized(panel.id) : undefined}
        />
      ))}
      {watermarkScale ? renderPlotOverlay(
        // Hidden until a screenshot reveals it (see utils/screenshot-watermark).
        // Above the opaque bitmaps, below drawings and the crosshair.
        5,
        <AsciiText text="Gloom" font="wordmark" scale={watermarkScale} color={resolvedColors.textDim} />,
        { centered: true, role: CHART_WATERMARK_ROLE },
      ) : null}
      {axisMarkers.length > 0 ? renderPlotOverlay(
        12,
        <StaticXMarkerOverlay markers={axisMarkers} width={plotWidth} height={plotHeight} fallbackColor={resolvedColors.textDim} />,
        { pointerNone: true },
      ) : null}
      {timeAxisLayout ? renderGutteredRow(
        <CursorTimeAxis
          cursor={cursorSource}
          formatCursor={xAxis?.formatCursor}
          intradayBars={intradayBars}
          cellWidthPx={cellWidthPx}
          labels={xAxis?.ticks ? [] : xAxis?.labels ? [...xAxis.labels] : [timeAxisLayout.text]}
          positionedLabels={xAxis?.ticks ?? (xAxis?.labels ? undefined : timeAxisLayout.ticks)}
          width={plotWidth}
          color={resolvedColors.textDim}
          cursorColor={resolvedColors.crosshair}
          cursorBackgroundColor={resolvedColors.background}
          extraMarkers={timeAxisMarkers}
          endInset={isDesktopWeb && rightPadding === 0 ? 1 : 0}
        />,
        {
          style: isDesktopWeb ? timeAxisGestures ? TIME_AXIS_ROW : DESKTOP_FULL_ROW : undefined,
          gestures: timeAxisGestures,
          interactive: !!timeAxisGestures,
          role: "composite-chart-time-scale",
        },
      ) : null}
      {xMarkerRows > 0 ? renderGutteredRow(
        axisMarkers.length > 0 ? (
          <StaticXMarkerLabels markers={axisMarkers} width={plotWidth} fallbackColor={resolvedColors.textDim} />
        ) : (
          <EventCaptions captions={eventCaptions} width={plotWidth} color={resolvedColors.textDim} />
        ),
      ) : null}
    </Box>
  );
}

/** The legend, rendering with the crosshair: its values are the series' at the cursor. */
function CursorLegend({ cursor, ...props }: Omit<ComponentProps<typeof CompositeLegend>, "scene"> & {
  cursor: CompositeCursorSource;
}) {
  return <CompositeLegend {...props} scene={useCursorScene(cursor)} />;
}

/** The time axis, rendering with the crosshair: its label sits at the cursor, and the ticks under it step aside. */
function CursorTimeAxis({
  cursor,
  formatCursor,
  intradayBars,
  cellWidthPx,
  width,
  ...props
}: Omit<ComponentProps<typeof StaticXAxisLabels>, "cursorColumn" | "cursorPixelX" | "cursorLabel"> & {
  cursor: CompositeCursorSource;
  formatCursor?: (ratio: number) => string;
  intradayBars: boolean;
  cellWidthPx: number;
}) {
  const scene = useCursorScene(cursor);
  const words = useUiCapabilities().nativePaneChrome === true;
  const cursorColumn = scene.cursorXRatio === null
    ? null
    : scene.cursorXRatio * Math.max(width - 1, 0);
  const cursorLabel = formatCursor && scene.cursorXRatio !== null
    ? formatCursor(scene.cursorXRatio)
    : scene.cursorDate
      ? formatCompositeCursorAxisDate(scene.cursorDate, scene.startTime, scene.endTime, scene.timeZone, intradayBars, words)
      : null;
  return (
    <StaticXAxisLabels
      {...props}
      width={width}
      cursorColumn={cursorColumn}
      cursorPixelX={cursorColumn === null ? null : cursorColumn * cellWidthPx}
      cursorLabel={cursorLabel}
    />
  );
}
