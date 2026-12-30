import { memo, useEffect, useMemo, useReducer } from "react";
import { Box, Text, useUiCapabilities } from "../../../ui";
import { colors } from "../../../theme/colors";
import { clamp } from "../../../utils/math";
import type { SeriesAxisTag } from "./panel-labels";
import { placeSeriesAxisTags, SeriesAxisTags } from "./series-axis-tags";
import type { ChartMouseEvent } from "../core/pointer";
import { usePaneVisible } from "../../../state/app/activity";
import type { CandleCountdown } from "./types";
import { fitCompositeAxisLabel, formatCandleCountdown } from "./format";

function formatAxisCell(label: string | null, width: number): string {
  if (width <= 0) return "";
  if (!label) return " ".repeat(width);
  return fitCompositeAxisLabel(label, width).padStart(width);
}

/** Only this label ticks. Read the wall clock on wake and after any missed second. */
function CountdownLabel({ bar, color }: { bar: CandleCountdown; color: string }) {
  const visible = usePaneVisible();
  const { closesAt, pause } = bar;
  const [, tick] = useReducer((n) => n + 1, 0);
  useEffect(() => {
    if (!visible) return;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      const now = Date.now();
      const left = closesAt - now;
      if (left <= 0) return;
      const delay = pause && now >= pause.start && now < pause.end ? pause.end - now : left % 1000 || 1000;
      timer = setTimeout(() => {
        tick();
        schedule();
      }, delay);
    };
    schedule();
    return () => clearTimeout(timer);
  }, [closesAt, pause, visible]);
  const text = visible && formatCandleCountdown(bar, Date.now());
  return text ? <Text fg={color} selectable={false}>{text}</Text> : null;
}

interface PriceAxisMarker {
  countdown?: CandleCountdown;
  row: number;
  pixelY: number;
  label: string;
  color: string;
}

interface PriceAxisLabelsProps {
  axisLabels: ReadonlyMap<number, string>;
  /** Tick labels at their exact heights, where the host can place text between rows. */
  axisTicks?: readonly { ratio: number; label: string }[];
  axisWidth: number;
  axisSectionWidth: number;
  side?: "left" | "right";
  height: number;
  cursorRow: number | null;
  cursorPixelY?: number | null;
  cursorLabel: string | null;
  cursorColor: string;
  cursorBackgroundColor?: string;
  axisColor?: string;
  /** Anchors that stay put while the cursor moves, such as a measure start. */
  extraMarkers?: readonly PriceAxisMarker[];
  /** Series observations, separate from a drawing tool's endpoint. */
  seriesTags?: readonly SeriesAxisTag[];
  measuredPixelHeight?: number;
  /** A value axis the pointer stretches and squeezes: a drag or the wheel on it, a double click back. */
  gestures?: PriceAxisGestures;
  /** A button sits at the foot of the axis (Auto, while scaled by hand): tick labels make room for it. */
  footButton?: boolean;
}

/** The button at the foot of an axis sits this far above its bottom edge (`--gloom-space-xs`). */
const FOOT_BUTTON_INSET_PX = 4;

interface PriceAxisGestures {
  onMouseDown: (event: ChartMouseEvent) => void;
  onMouseDrag: (event: ChartMouseEvent) => void;
  onMouseUp: (event: ChartMouseEvent) => void;
  onMouseDragEnd: (event: ChartMouseEvent) => void;
  onMouseScroll: (event: ChartMouseEvent) => void;
}

interface CursorPriceAxisOverlay {
  labelText: string | null;
  topPercent: number | null;
}

function buildCursorPriceAxisOverlay({
  axisWidth,
  height,
  cursorPixelY,
  cursorLabel,
  cellHeightPx,
}: {
  axisWidth: number;
  axisSectionWidth: number;
  height: number;
  cursorPixelY: number | null | undefined;
  cursorLabel: string | null;
  cellHeightPx: number;
}): CursorPriceAxisOverlay {
  const labelText = cursorLabel === null
    ? null
    : formatAxisCell(cursorLabel, axisWidth).trimStart();
  const pixelHeight = Math.max(height * cellHeightPx, 1);
  let topPercent: number | null = null;

  if (labelText && cursorPixelY !== null && cursorPixelY !== undefined && Number.isFinite(cursorPixelY) && pixelHeight > 1) {
    const halfLabelHeight = Math.min(cellHeightPx / 2, (pixelHeight - 1) / 2);
    const topPx = clamp(cursorPixelY, halfLabelHeight, Math.max(pixelHeight - halfLabelHeight, halfLabelHeight));
    topPercent = (topPx / Math.max(pixelHeight - 1, 1)) * 100;
  }

  return { labelText, topPercent };
}

interface PlacedAxisTick {
  label: string;
  ratio: number;
  topPercent: number;
}

/** Lines of the axis's small text read apart with less than a row between their centres. */
const TICK_SPACING_ROWS = 0.8;

/** Tick labels at their exact heights, clear of each other and of the badges. */
export function placeAxisTicks({
  ticks,
  height,
  cellHeightPx,
  badgeCentersPx = [],
}: {
  ticks: readonly { ratio: number; label: string }[];
  height: number;
  cellHeightPx: number;
  badgeCentersPx?: readonly number[];
}): PlacedAxisTick[] {
  const pixelHeight = Math.max(height * cellHeightPx, 1);
  const halfLabel = Math.min(cellHeightPx / 2, (pixelHeight - 1) / 2);
  const spacing = cellHeightPx * TICK_SPACING_ROWS;
  const placed = ticks
    .map((tick) => ({
      label: tick.label,
      ratio: tick.ratio,
      topPx: clamp(tick.ratio * (pixelHeight - 1), halfLabel, Math.max(pixelHeight - halfLabel, halfLabel)),
    }))
    .sort((left, right) => left.topPx - right.topPx);
  const first = placed[0];
  const last = placed[placed.length - 1];
  const kept = first ? [first] : [];
  for (const tick of placed.slice(1, -1)) {
    if (tick.topPx - kept[kept.length - 1]!.topPx >= spacing && last!.topPx - tick.topPx >= spacing) {
      kept.push(tick);
    }
  }
  if (last && last !== first && last.topPx - kept[kept.length - 1]!.topPx >= spacing) kept.push(last);
  return kept
    .filter((tick) => badgeCentersPx.every((center) => Math.abs(tick.topPx - center) >= cellHeightPx * 0.9))
    .map((tick) => ({
      label: tick.label,
      ratio: tick.ratio,
      topPercent: (tick.topPx / Math.max(pixelHeight - 1, 1)) * 100,
    }));
}

export function PriceAxisLabels({
  axisLabels,
  axisTicks,
  axisWidth,
  axisSectionWidth,
  side,
  height,
  cursorRow,
  cursorPixelY = null,
  cursorLabel,
  cursorColor,
  cursorBackgroundColor = colors.bg,
  axisColor = colors.textDim,
  extraMarkers,
  seriesTags,
  measuredPixelHeight,
  gestures,
  footButton = false,
}: PriceAxisLabelsProps) {
  const { cellHeightPx = 18, fractionalViewport = false, nativePaneChrome } = useUiCapabilities();
  const overlay = useMemo(() => buildCursorPriceAxisOverlay({
    axisWidth,
    axisSectionWidth,
    height,
    cursorPixelY,
    cursorLabel,
    cellHeightPx,
  }), [axisSectionWidth, axisWidth, cellHeightPx, cursorLabel, cursorPixelY, height]);
  const usePixelOverlay = fractionalViewport && overlay.labelText !== null && overlay.topPercent !== null;
  // Row-snapped labels drift up to a row off the gridlines they name.
  const usePixelTicks = fractionalViewport && axisTicks !== undefined;
  const pixelHeight = Math.max(measuredPixelHeight ?? height * cellHeightPx, 1);
  const placedSeriesTags = useMemo(
    () => seriesTags ? placeSeriesAxisTags(seriesTags, pixelHeight, cellHeightPx) : [],
    [cellHeightPx, pixelHeight, seriesTags],
  );
  const lanes = Math.max(1, ...placedSeriesTags.map((tag) => tag.lane + 1));
  // A price at the very top or foot of its panel keeps its whole label inside: a stock near its low showed half of one.
  const halfLabelPx = Math.min(cellHeightPx, pixelHeight) / 2;
  const markerScale = pixelHeight / Math.max(height * cellHeightPx - 1, 1);
  // Fixed reference labels yield to observations, never the other way round.
  const visibleMarkers = extraMarkers
    ?.map((marker) => ({ ...marker, pixelY: clamp(marker.pixelY * markerScale, halfLabelPx, pixelHeight - halfLabelPx) }))
    .filter((marker) => placedSeriesTags.every((tag) => Math.abs(tag.centerY - marker.pixelY) >= cellHeightPx));
  // Try immediately below the price, then above it. The cursor, levels and
  // observations keep their places. Only an ordinary grid tick can yield.
  const markers = fractionalViewport ? visibleMarkers : extraMarkers;
  const price = markers?.find((marker) => marker.countdown);
  const bar = price?.countdown;
  const pixelAxis = usePixelOverlay || usePixelTicks;
  const center = (marker: PriceAxisMarker) => pixelAxis ? marker.pixelY : (marker.row + 0.5) * cellHeightPx;
  const cursorY = usePixelOverlay ? overlay.topPercent! / 100 * pixelHeight
    : cursorLabel && cursorRow !== null ? (cursorRow + 0.5) * cellHeightPx : null;
  const countdownY = price && bar && markers && formatCandleCountdown(bar, bar.start).length <= axisWidth
    ? [center(price) + cellHeightPx, center(price) - cellHeightPx].find((y) =>
      y >= halfLabelPx && y <= pixelHeight - halfLabelPx - (footButton ? cellHeightPx + FOOT_BUTTON_INSET_PX : 0)
      && (cursorY === null || Math.abs(y - cursorY) >= cellHeightPx)
      && placedSeriesTags.every((tag) => Math.abs(tag.centerY - y) >= cellHeightPx)
      && markers.every((marker) => marker === price || Math.abs(center(marker) - y) >= cellHeightPx))
    : undefined;
  const placedTicks = usePixelTicks
    ? placeAxisTicks({
      ticks: axisTicks,
      height,
      cellHeightPx,
      badgeCentersPx: [
        ...(usePixelOverlay ? [(overlay.topPercent! / 100) * (pixelHeight - 1)] : []),
        ...(countdownY !== undefined ? [countdownY] : []),
        ...(visibleMarkers?.map((marker) => marker.pixelY) ?? []),
        ...placedSeriesTags.map((tag) => tag.centerY),
        ...(footButton ? [pixelHeight - FOOT_BUTTON_INSET_PX - cellHeightPx / 2] : []),
      ],
    })
    : null;
  const axisPaddingWidth = Math.max(0, axisSectionWidth - axisWidth);
  const axisLabelJustify = side === "left"
    ? "flex-end"
    : side === "right"
      ? "flex-start"
      : fractionalViewport
        ? "flex-start"
        : "flex-end";

  const placedStyle = usePixelOverlay || usePixelTicks ? { position: "relative", height: "auto", alignSelf: "stretch" } : undefined;
  return (
    <Box
      width={axisSectionWidth}
      height={height}
      flexDirection="column"
      overflow="hidden"
      // Labels placed in percentages follow the row's height as a resize
      // draws the chart at a new size between renders.
      style={gestures && nativePaneChrome ? { ...placedStyle, cursor: "ns-resize" } : placedStyle}
      {...gestures}
      data-gloom-interactive={gestures ? "true" : undefined}
      data-gloom-role={side ? "composite-chart-value-axis" : undefined}
      data-gloom-side={side}
    >
      {Array.from({ length: height }, (_, row) => {
        const seriesTag = fractionalViewport ? undefined : placedSeriesTags.find((tag) =>
          Math.min(height - 1, Math.floor(tag.centerY / pixelHeight * height)) === row);
        const isCursorRow = !usePixelOverlay && cursorLabel !== null && cursorRow === row;
        if (!pixelAxis && price && bar && countdownY !== undefined && row === Math.floor(countdownY / cellHeightPx)) {
          return (
            <Box key={row} height={1} width={axisWidth} flexDirection="row" justifyContent={axisLabelJustify}>
              <CountdownLabel bar={bar} color={price.color} />
            </Box>
          );
        }
        const marker = usePixelOverlay || usePixelTicks
          ? undefined
          : extraMarkers?.find((entry) => entry.row === row);
        const label = seriesTag?.label ?? (isCursorRow
          ? cursorLabel
          : marker?.label ?? (usePixelTicks || (footButton && row === height - 1) ? null : axisLabels.get(row) ?? null));
        return (
          <AxisRow
            key={row}
            label={label}
            fg={seriesTag?.color ?? (isCursorRow ? cursorColor : marker ? marker.color : axisColor)}
            side={side}
            axisWidth={axisWidth}
            axisSectionWidth={axisSectionWidth}
            fractional={fractionalViewport}
            justify={axisLabelJustify}
          />
        );
      })}
      {pixelAxis && price && bar && countdownY !== undefined ? (
        <AxisTick
          label={<CountdownLabel bar={bar} color={price.color} />}
          topPercent={countdownY / pixelHeight * 100}
          color={price.color}
          axisWidth={axisWidth}
          axisSectionWidth={axisSectionWidth}
          justify={axisLabelJustify}
        />
      ) : null}
      {placedTicks ? placedTicks.map((tick) => (
        <AxisTick
          key={`${tick.label}:${tick.ratio}`}
          label={tick.label}
          topPercent={tick.topPercent}
          color={axisColor}
          axisWidth={axisWidth}
          axisSectionWidth={axisSectionWidth}
          justify={axisLabelJustify}
        />
      )) : null}
      {usePixelOverlay || usePixelTicks ? visibleMarkers?.map((marker) => (
        <Box
          key={`${marker.label}:${marker.pixelY}`}
          width={axisSectionWidth}
          bg={cursorBackgroundColor}
          flexDirection="row"
          style={{
            position: "absolute",
            left: 0,
            top: `${(marker.pixelY / pixelHeight) * 100}%`,
            transform: "translateY(-50%)",
            whiteSpace: "pre",
            pointerEvents: "none",
            zIndex: 1,
          }}
        >
          <Box flexDirection="row" width={axisWidth} justifyContent={axisLabelJustify} overflow="hidden">
            <Text fg={marker.color} selectable={false}>{formatAxisCell(marker.label, axisWidth).trimStart()}</Text>
          </Box>
          {axisPaddingWidth > 0 ? <Box width={axisPaddingWidth} /> : null}
        </Box>
      )) : null}
      {seriesTags && fractionalViewport ? <SeriesAxisTags placed={placedSeriesTags} pixelHeight={pixelHeight} lanes={lanes} background={cursorBackgroundColor} /> : null}
      {usePixelOverlay ? (
        <Box
          width={axisSectionWidth}
          bg={cursorBackgroundColor}
          flexDirection="row"
          data-gloom-role="chart-price-axis-cursor"
          style={{
            position: "absolute",
            left: 0,
            top: `${overlay.topPercent}%`,
            transform: "translateY(-50%)",
            whiteSpace: "pre",
            pointerEvents: "none",
            // The value under the pointer reads whole, over a series' tag at that height.
            zIndex: 3,
          }}
        >
          <Box flexDirection="row" width={axisWidth} justifyContent={axisLabelJustify} overflow="hidden">
            <Text fg={cursorColor} selectable={false}>{overlay.labelText}</Text>
          </Box>
          {axisPaddingWidth > 0 ? <Box width={axisPaddingWidth} /> : null}
        </Box>
      ) : null}
    </Box>
  );
}

type AxisLabelJustify = "flex-start" | "flex-end";

/**
 * One row of the axis, with its label or none. A row only renders when its
 * label does: the cursor's moving down the axis renders the rows it leaves
 * and lands on, not the column.
 */
const AxisRow = memo(function AxisRow({ label, fg, side, axisWidth, axisSectionWidth, fractional, justify }: {
  label: string | null;
  fg: string;
  side: "left" | "right" | undefined;
  axisWidth: number;
  axisSectionWidth: number;
  fractional: boolean;
  justify: AxisLabelJustify;
}) {
  const formatted = formatAxisCell(label, axisWidth);
  const text = side === "right" ? formatted.trimStart().padEnd(axisWidth) : formatted;
  const axisPaddingWidth = Math.max(0, axisSectionWidth - axisWidth);
  return (
    <Box height={1}>
      {fractional ? (
        <Box flexDirection="row" width={axisSectionWidth} height={1}>
          <Box flexDirection="row" width={axisWidth} justifyContent={justify} overflow="hidden">
            {label ? <Text fg={fg} selectable={false}>{text.trim()}</Text> : null}
          </Box>
          {axisPaddingWidth > 0 ? <Box width={axisPaddingWidth} /> : null}
        </Box>
      ) : (
        <Text fg={fg} selectable={false}>{text.padEnd(axisSectionWidth)}</Text>
      )}
    </Box>
  );
});

/** A tick label at its exact height, which holds still while the cursor moves past. */
const AxisTick = memo(function AxisTick({ label, topPercent, color, axisWidth, axisSectionWidth, justify }: {
  label: string | React.ReactElement;
  topPercent: number;
  color: string;
  axisWidth: number;
  axisSectionWidth: number;
  justify: AxisLabelJustify;
}) {
  const axisPaddingWidth = Math.max(0, axisSectionWidth - axisWidth);
  return (
    <Box
      width={axisSectionWidth}
      flexDirection="row"
      style={{
        position: "absolute",
        left: 0,
        top: `${topPercent}%`,
        transform: "translateY(-50%)",
        whiteSpace: "pre",
        pointerEvents: "none",
      }}
    >
      <Box flexDirection="row" width={axisWidth} justifyContent={justify} overflow="hidden">
        {typeof label === "string" ? <Text fg={color} selectable={false}>{label}</Text> : label}
      </Box>
      {axisPaddingWidth > 0 ? <Box width={axisPaddingWidth} /> : null}
    </Box>
  );
});
