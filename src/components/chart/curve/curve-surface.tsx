import { useCallback, useMemo, useRef, useState } from "react";
import { Box, Text, useUiCapabilities } from "../../../ui";
import { useThemeColors } from "../../../theme/theme-context";
import { useShortcut } from "../../../react/input";
import { DataTableView } from "../../data-table/view";
import { EmptyState } from "../../ui";
import { MISSING_VALUE, displayWidth, formatPercentileRank, truncateToDisplayWidth } from "../../../utils/format";
import { CompositeChart } from "../composite/composite-chart";
import type { CompositeAxisValueFormatter } from "../composite/format";
import { assignSeriesLineCues, seriesCueCssBackground } from "../composite/series-cues";
import { useShowChartTextFallback } from "../native/use-chart-text-fallback";
import { ClippedText } from "../../ui/display";
import {
  buildCurveChart, curveLegendLayout, curveLegendText, curveLookbackLabel, curvePlotWidth, curvePrimarySeries, curveTableRows,
  isCurveRowSeries, type CurvePoint, type CurveSeries, type CurveTableRow, type CurveXScale,
} from "./model";

export interface CurveSlopeReadout {
  label: string;
  value: number | null;
  percentile?: number | null;
  window?: string;
  asOf?: string | null;
  formatValue?: (value: number) => string;
}

export interface CurveSurfaceProps {
  series: readonly CurveSeries[];
  width: number;
  height: number;
  focused?: boolean;
  primarySeriesId?: string;
  selectedPointId?: string | null;
  /**
   * Whether `selectedPointId` was picked (in the table, by a key or on the chart) rather than being the
   * row a pane falls back to while nothing is picked (its first maturity).
   */
  selectionPicked?: boolean;
  onSelectedPointChange?: (id: string, point: CurvePoint) => void;
  /** "auto" draws the chart and falls back to the table when the chart has no
   * room; "chart" draws nothing then, for callers that list the points below. */
  display?: "auto" | "chart" | "table" | "both";
  /** What the curve plots, dim at the start of the legend row ("Yield % by maturity"). */
  caption?: string;
  /** "log" spreads maturities from a month to decades; "even" gives every row one slot. */
  xScale?: CurveXScale;
  formatValue?: (value: number) => string;
  /** A ghost in the readout: the primary minus the ghost at the row. Defaults to a signed `formatValue`. */
  formatChange?: (change: number) => string;
  /** Gridline labels; defaults to formatValue. */
  formatAxisValue?: CompositeAxisValueFormatter;
  /** The grid the value axis ticks on, for prices quoted in fractions of a point: a Treasury future's 32nds. */
  valueGrid?: number;
  /** @deprecated The cursor badge shows the row label. */
  formatX?: (value: number) => string;
  valueLabel?: string;
  slope?: CurveSlopeReadout;
}

interface LegendItem { id: string; text: string; color: string | undefined }

const PANELS = [{ id: "main" }];
const formatNumber = (value: number) => value.toFixed(2);
const rowKey = (row: CurveTableRow) => row.id;
const sourceTime = (value: string) => value.replace("T", " ").slice(0, 16);
const READOUT_GAP = "  ";
/** A legend entry's sample of its line, and the gap after it. */
const LEGEND_MARKER_CELLS = 3;

/** A flat series (a policy rate drawn across the curve) is context, not a reading. */
function isConstant(entry: CurveSeries): boolean {
  const values = entry.points.flatMap((point) => point.value != null && Number.isFinite(point.value) ? [point.value] : []);
  return values.length > 1 && values.every((value) => value === values[0]);
}

/** One numeric-axis curve surface across terminal bitmap, text and desktop.
 * Each ghost owns its coordinates and nulls, so missing months stay gaps. */
export function CurveSurface({ series, width, height, focused = false, primarySeriesId, selectedPointId,
  selectionPicked = true, onSelectedPointChange, display = "auto", caption, xScale, formatValue = formatNumber, formatChange, formatAxisValue,
  valueGrid, slope }: CurveSurfaceProps) {
  const colors = useThemeColors();
  const { nativePaneChrome } = useUiCapabilities();
  const cellPlot = useShowChartTextFallback();
  const [localSelection, setLocalSelection] = useState<string | null>(null);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const hoverRef = useRef<string | null>(null);
  const pressRef = useRef(false);
  const totalWidth = Math.max(1, Math.floor(width));
  const totalHeight = Math.max(1, Math.floor(height));
  const primary = curvePrimarySeries(series, primarySeriesId);
  const palette = useMemo(() => [colors.positive, colors.textMuted, colors.warning, colors.textDim], [colors]);
  const chart = useMemo(() => buildCurveChart(series, totalWidth, palette, { xScale, valueGrid }),
    [series, totalWidth, palette, xScale, valueGrid]);
  const rows = useMemo(() => curveTableRows(series), [series]);
  const activeId = selectedPointId === undefined ? localSelection : selectedPointId;
  const selected = rows.find((row) => row.id === activeId);
  const plottedCount = chart.series.reduce((sum, entry) => sum + entry.points.filter((point) => point.value != null).length, 0);
  const colorOf = (id: string) => chart.series.find((row) => row.id === id)?.color;
  const visible = series.filter((entry) => entry.chartVisible !== false);
  const legendRows: LegendItem[][] = [];
  // With a caption, the series named in its row are the ones drawn: a line the
  // legend has no room to name is left off rather than drawn unnamed.
  let named: Set<string> | null = null;
  if (caption) {
    // One row: the caption, then the series it draws when there is more than one to tell apart, the primary first.
    const ordered = primary ? [primary, ...visible.filter((entry) => entry !== primary)] : visible;
    const pack = (withCaption: boolean) => {
      const row: LegendItem[] = withCaption ? [{ id: "caption", text: caption, color: undefined }] : [];
      const ids = new Set<string>();
      let used = withCaption ? displayWidth(caption) : -3;
      let complete = true;
      for (const entry of visible.length > 1 ? ordered : []) {
        const text = curveLookbackLabel(entry.label);
        // Two lines that draw one band (a target floor and ceiling) share a label and one entry.
        if (row.some((item) => item.text === text)) {
          ids.add(entry.id);
          continue;
        }
        if (used + 3 + displayWidth(text) + LEGEND_MARKER_CELLS > totalWidth - 2) {
          complete = false;
          break;
        }
        row.push({ id: entry.id, text, color: colorOf(entry.id) });
        ids.add(entry.id);
        used += 3 + displayWidth(text) + LEGEND_MARKER_CELLS;
      }
      return { row, ids, complete };
    };
    let packed = pack(true);
    if (!packed.complete) packed = pack(false);
    legendRows.push(packed.row);
    if (visible.length > 1) named = packed.ids;
  } else {
    for (const row of curveLegendLayout(series, totalWidth)) {
      legendRows.push(row.map((entry) => ({ id: entry.id, text: curveLegendText(entry), color: colorOf(entry.id) })));
    }
  }
  const unnamedKey = named ? visible.filter((entry) => !named!.has(entry.id)).map((entry) => entry.id).join("|") : "";
  const unnamed = useMemo(() => new Set(unnamedKey ? unnamedKey.split("|") : []), [unnamedKey]);
  const drawnSeries = useMemo(
    () => unnamed.size ? chart.series.filter((entry) => !unnamed.has(entry.id)) : chart.series,
    [chart.series, unnamed],
  );
  // The chart below draws these same lines, so the legend's samples are the lines' own.
  const cues = useMemo(() => assignSeriesLineCues(drawnSeries), [drawnSeries]);
  const legendMarker = (entry: LegendItem) => {
    const cue = cues.get(entry.id);
    if (!nativePaneChrome) return <Text fg={entry.color}>{cue ? `${cellPlot ? cue.glyph : cue.sample} ` : "● "}</Text>;
    return <Box flexShrink={0} style={cue && entry.color
      ? { width: 16, height: Math.max(2, Math.round(cue.thickness)), marginInlineEnd: 6, background: seriesCueCssBackground(cue, entry.color) }
      : { width: 8, height: 8, marginInlineEnd: 6, borderRadius: "var(--gloom-radius-full)", backgroundColor: entry.color }} />;
  };
  const showChart = display !== "table" && totalWidth >= 24 && totalHeight >= Math.max(1, legendRows.length) + 6 && plottedCount >= 2;
  const showTable = display === "table" || display === "both" || (display === "auto" && !showChart);
  const legendHeight = showChart ? legendRows.length : 0;
  const slopeHeight = slope && totalHeight > 5 ? 1 : 0;
  // A caller that lists the points under the chart reads the row there: the same figures over it would say them twice.
  const cursorHeight = showChart && display !== "chart" ? 1 : 0;
  const contentHeight = Math.max(1, totalHeight - legendHeight - slopeHeight - cursorHeight);
  const tableHeight = showTable ? showChart ? Math.min(rows.length + 2, Math.max(3, Math.floor(contentHeight * 0.4))) : contentHeight : 0;
  const chartHeight = showChart ? Math.max(3, contentHeight - tableHeight) : 0;
  const axisFormat = formatAxisValue ?? formatValue;
  // Axis labels are culled at the plot's width, not the surface's: the value
  // gutter takes its labels' width off the right.
  const plotWidth = useMemo(() => showChart ? curvePlotWidth(drawnSeries, totalWidth, chartHeight - 1, axisFormat) : totalWidth,
    [axisFormat, drawnSeries, chartHeight, showChart, totalWidth]);
  const select = useCallback((row: CurveTableRow) => {
    setLocalSelection(row.id);
    hoverRef.current = null;
    setHoverId(null);
    const point = (primary && row.points[primary.id]) ?? Object.values(row.points)[0];
    if (point) onSelectedPointChange?.(row.id, point);
  }, [onSelectedPointChange, primary]);
  const nearestRow = useCallback((ratio: number) => rows.reduce<CurveTableRow | null>((best, row) => (
    best == null || Math.abs(chart.ratioOf(row.x) - ratio) < Math.abs(chart.ratioOf(best.x) - ratio) ? row : best
  ), null), [chart, rows]);
  useShortcut((event) => {
    if (!focused || showTable || !showChart || event.ctrl || event.meta || event.shift || event.targetEditable) return;
    const offset = event.name === "left" ? -1 : event.name === "right" ? 1 : 0;
    if (!offset || !rows.length) return;
    event.preventDefault();
    event.stopPropagation?.();
    const index = rows.findIndex((row) => row.id === activeId);
    select(rows[Math.max(0, Math.min(rows.length - 1, index < 0 ? 0 : index + offset))]!);
  });
  // The pointer snaps to the nearest row, so the crosshair, the badge and the
  // readout always name the same maturity.
  const onCursorDateChange = useCallback((date: Date | null) => {
    const row = date == null ? null : nearestRow(chart.dateRatio(date));
    hoverRef.current = row?.id ?? null;
    setHoverId(hoverRef.current);
    if (pressRef.current && row) {
      pressRef.current = false;
      select(row);
    }
  }, [chart, nearestRow, select]);
  // A press activates the chart before it moves the cursor: select the row
  // under the pointer, or the one the press is about to report.
  const onActivate = useCallback(() => {
    const row = rows.find((entry) => entry.id === hoverRef.current);
    if (row) {
      select(row);
      return;
    }
    pressRef.current = true;
    queueMicrotask(() => { pressRef.current = false; });
  }, [rows, select]);
  const hovered = rows.find((row) => row.id === hoverId) ?? null;
  // The crosshair, and each curve's value tagged on the axis, sit on the pointer's row or the one picked; a row
  // the pane falls back to puts no cursor on the chart (`selectionPicked`).
  const cursorTarget = hovered ?? (selectionPicked ? selected : null) ?? null;
  const cursorDate = cursorTarget ? chart.toDate(cursorTarget.x) : null;
  // The readout names the row the table selects, picked or not; with none, the
  // primary curve's last point rather than a blank row.
  const cursorRow = hovered ?? selected
    ?? rows.findLast((row) => primary != null && row.points[primary.id]?.value != null) ?? null;
  const xAxis = useMemo(() => ({
    ticks: chart.ticksAt(plotWidth),
    formatCursor: (ratio: number) => nearestRow(ratio)?.label ?? "",
  }), [chart, nearestRow, plotWidth]);
  const rowAsOf = useCallback((row: CurveTableRow) => (
    (primary && row.points[primary.id]?.asOf) ?? primary?.asOf ?? MISSING_VALUE
  ), [primary]);
  // One shared date is already in the legend or the pane footer; a column
  // repeating it on every row only earns its width when the rows differ.
  const mixedDates = useMemo(() => new Set(rows.map(rowAsOf)).size > 1, [rowAsOf, rows]);
  const tableSeries = useMemo(() => series.filter(isCurveRowSeries), [series]);
  const columns = useMemo(() => [
    { id: "label", label: "Tenor", width: Math.max(10, Math.min(18, Math.floor(totalWidth / 4))), align: "left" as const },
    ...tableSeries.map((entry) => ({ id: entry.id, label: entry.label, width: Math.max(9, Math.min(15, Math.floor((totalWidth - 24) / Math.max(1, tableSeries.length)))), align: "right" as const })),
    ...(mixedDates ? [{ id: "asOf", label: "As of", width: 10, align: "left" as const }] : []),
  ], [mixedDates, tableSeries, totalWidth]);
  const renderCell = useCallback((row: CurveTableRow, column: { id: string }) => {
    if (column.id === "label") return { text: row.label };
    if (column.id === "asOf") return { text: rowAsOf(row), color: colors.textMuted };
    const point = row.points[column.id];
    return { text: point?.value != null && Number.isFinite(point.value) ? formatValue(point.value) : MISSING_VALUE };
  }, [colors.textMuted, formatValue, rowAsOf]);
  const readout = useMemo(() => {
    if (!cursorRow) return [];
    const value = primary ? cursorRow.points[primary.id]?.value : null;
    const change = formatChange ?? ((delta: number) => `${delta > 0 ? "+" : delta < 0 ? "-" : ""}${formatValue(Math.abs(delta))}`);
    const parts = [{ label: cursorRow.label, value: value == null || !Number.isFinite(value) ? MISSING_VALUE : formatValue(value) }];
    // Look-backs read as how far the curve moved since; a flat reference is
    // the same everywhere, so it is drawn and named but never read out.
    for (const entry of series) {
      if (entry === primary || !isCurveRowSeries(entry) || entry.role === "primary" || isConstant(entry)) continue;
      // A line the legend could not name is not drawn, so it is not read out either.
      if (unnamed.has(entry.id)) continue;
      const past = cursorRow.points[entry.id]?.value;
      if (value == null || past == null || !Number.isFinite(value) || !Number.isFinite(past)) continue;
      parts.push({ label: curveLookbackLabel(entry.label), value: change(value - past) });
    }
    return parts;
  }, [cursorRow, formatChange, formatValue, primary, series, unnamed]);
  if (!rows.length) return <EmptyState title="No curve observations." />;
  if (!showChart && !showTable) return null;
  // The readout keeps the row and its value, then as many look-backs as fit.
  const readoutRoom = Math.max(0, totalWidth - 2);
  const shownReadout: typeof readout = [];
  let readoutUsed = 0;
  for (const [index, part] of readout.entries()) {
    const partWidth = displayWidth(part.label) + 1 + displayWidth(part.value) + (index ? READOUT_GAP.length : 0);
    if (index > 0 && readoutUsed + partWidth > readoutRoom) break;
    shownReadout.push(part);
    readoutUsed += partWidth;
  }
  return <Box width={totalWidth} height={totalHeight} flexDirection="column" overflow="hidden">
    {showChart ? legendRows.map((row, index) => <Box key={index} height={1} flexShrink={0} paddingX={1} gap={3} flexDirection="row" overflow="hidden">
      {row.map((entry) => entry.id === "caption" && caption
        ? <Text key={entry.id} fg={colors.textDim}>{entry.text}</Text>
        : caption
          ? <Box key={entry.id} flexDirection="row" flexShrink={0} alignItems="center">
            {legendMarker(entry)}
            <Text fg={colors.text}>{entry.text}</Text>
          </Box>
          : <Text key={entry.id} fg={entry.color}>{entry.text}</Text>)}
    </Box>) : null}
    {slopeHeight && slope ? <Box height={1} paddingX={1} flexShrink={0}>
      <Text fg={colors.text}>{slope.label} {slope.value == null ? MISSING_VALUE : (slope.formatValue ?? formatValue)(slope.value)}
        {` · ${formatPercentileRank(slope.percentile, slope.window)}`}
        {slope.asOf ? ` · ${sourceTime(slope.asOf)}` : ""}</Text>
    </Box> : null}
    {/* Left/Right step the rows above, so the chart takes no keys of its own. */}
    {showChart ? <CompositeChart series={drawnSeries} panels={PANELS} width={totalWidth} height={chartHeight}
      navigable={false} showLegend={false} showTimeAxis xAxis={xAxis}
      formatAxisValue={axisFormat} cursorDate={cursorDate} onCursorDateChange={onCursorDateChange}
      onActivate={onActivate} remoteKind="curve-chart" /> : null}
    {cursorHeight ? <Box height={1} flexShrink={0} paddingX={1} flexDirection="row" overflow="hidden">
      {shownReadout.length ? shownReadout.map((part, index) => <Box key={index} flexDirection="row" flexShrink={index ? 0 : 1}>
        {index
          ? <Text fg={colors.textMuted}>{`${READOUT_GAP}${part.label} `}</Text>
          // The first label gives way to the values, by CSS on the desktop and the web.
          : nativePaneChrome
            ? <><ClippedText fg={colors.textMuted} text={part.label} width={0} /><Text fg={colors.textMuted}> </Text></>
            : <Text fg={colors.textMuted}>{`${truncateToDisplayWidth(part.label, Math.max(1, readoutRoom - displayWidth(part.value) - 1))} `}</Text>}
        <Text fg={index ? colors.textMuted : colors.text}>{part.value}</Text>
      </Box>) : <Text fg={colors.textMuted}> </Text>}
    </Box> : null}
    {showTable ? <DataTableView columns={columns} items={rows} focused={focused}
      rootHeight={tableHeight} rootWidth={totalWidth} getItemKey={rowKey} renderCell={renderCell}
      selection={{ kind: "id", selectedId: activeId, getId: rowKey, onChange: (_id, row) => select(row) }}
      onActivate={select} sortColumnId={null} sortDirection="asc"
      emptyStateTitle="No curve observations." /> : null}
  </Box>;
}
