import { MISSING_VALUE } from "../../utils/format";
import { colors } from "../../theme/colors";
import { clamp } from "../../utils/math";

export interface SpeedometerSegment {
  from: number;
  to: number;
  label: string;
  /** The name on a dial with no room for both ends' whole ones; the label's last word when not given. */
  shortLabel?: string;
  color: string;
}

export interface SpeedometerGaugeProps {
  value: number;
  valueLabel: string;
  width: number;
  segments: SpeedometerSegment[];
  min?: number;
  max?: number;
  currentLabel?: string;
  minWidth?: number;
  maxWidth?: number;
  compact?: boolean;
}

export const DEFAULT_MIN_WIDTH = 34;
export const DEFAULT_MAX_WIDTH = 50;

export const DESKTOP_VIEWBOX_WIDTH = 520;
export const DESKTOP_MAX_WIDTH_PX = 420;

export function desktopViewBoxHeight(compact: boolean): number {
  return compact ? 214 : 232;
}

export function gaugeCells(width: number, minWidth = DEFAULT_MIN_WIDTH, maxWidth = DEFAULT_MAX_WIDTH): number {
  return Math.min(Math.max(width - 2, minWidth), maxWidth);
}

/** The rows the drawn dial fills at this width, so no blank ones stand above and below it. */
export function desktopGaugeRows(cells: number, compact: boolean, cellWidthPx = 8, cellHeightPx = 18): number {
  const drawnPx = Math.min(cells * cellWidthPx, DESKTOP_MAX_WIDTH_PX) * desktopViewBoxHeight(compact) / DESKTOP_VIEWBOX_WIDTH;
  return Math.min(compact ? 9 : 12, Math.ceil(drawnPx / cellHeightPx));
}

export function normalizeValue(value: number, min: number, max: number): number {
  if (max <= min) return 0;
  return clamp((value - min) / (max - min), 0, 1);
}

export function valueToAngle(value: number, min: number, max: number): number {
  return Math.PI - normalizeValue(value, min, max) * Math.PI;
}

export function valueToDegrees(value: number, min: number, max: number): number {
  return -90 + normalizeValue(value, min, max) * 180;
}

export function formatGaugeValue(value: number): string {
  if (!Number.isFinite(value)) return MISSING_VALUE;
  return String(Math.round(value));
}

export function compactSegmentLabel(segment: SpeedometerSegment): string {
  return segment.label.replace(/^EXTREME /, "EXT ");
}

/** The desktop gauge's drawing, in its SVG's units. */
export const DESKTOP_GAUGE = { centerX: 260, centerY: 182, arcRadius: 138, arcStroke: 22, labelFontSize: 14 } as const;
/** Where a segment's label starts: clear of the arc's outer edge, so no letter sits on it. */
const DESKTOP_LABEL_RADIUS = DESKTOP_GAUGE.arcRadius + DESKTOP_GAUGE.arcStroke / 2 + 15;
/** A label this close to the top (degrees) is centred over the arc; the others run outward from it. */
const DESKTOP_LABEL_CENTRED_WITHIN = 12;

/** A point at `angleDegrees` from the top, clockwise, `radius` from the centre. */
export function gaugePoint(centerX: number, centerY: number, radius: number, angleDegrees: number) {
  const angleRadians = (angleDegrees - 90) * Math.PI / 180;
  return {
    x: centerX + radius * Math.cos(angleRadians),
    y: centerY + radius * Math.sin(angleRadians),
  };
}

/**
 * Where a segment's label goes on the desktop gauge: one at the top centred above the arc, one on the
 * left ending at its anchor and one on the right starting from it, so each runs away from the arc.
 */
export function desktopGaugeLabel(segment: SpeedometerSegment, min: number, max: number) {
  const midpoint = (valueToDegrees(segment.from, min, max) + valueToDegrees(segment.to, min, max)) / 2;
  const { x, y } = gaugePoint(DESKTOP_GAUGE.centerX, DESKTOP_GAUGE.centerY, DESKTOP_LABEL_RADIUS, midpoint);
  const centred = Math.abs(midpoint) <= DESKTOP_LABEL_CENTRED_WITHIN;
  return {
    x,
    y,
    textAnchor: centred ? "middle" as const : midpoint < 0 ? "end" as const : "start" as const,
    dominantBaseline: centred ? "auto" as const : "middle" as const,
  };
}

function segmentForValue(value: number, segments: SpeedometerSegment[]): SpeedometerSegment | null {
  return segments.find((segment) => value >= segment.from && value <= segment.to)
    ?? segments[segments.length - 1]
    ?? null;
}

export function segmentColorForScore(score: number, segments: SpeedometerSegment[]): string {
  return segmentForValue(score, segments)?.color ?? colors.textDim;
}
