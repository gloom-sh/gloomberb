import { parseHex } from "../../theme/color-utils";
import { colors, type ThemeColors } from "../../theme/colors";
import { appendLiveQuotePoint } from "../../time-series/chart-data";
import type { PricePoint, Quote } from "../../types/financials";
import { clamp } from "../../utils/math";
import { getPricePointTimestamp, largeHistoryGapMs } from "../../utils/price-history";

const SPARKLINE_FALLBACK_POINTS = 22;
/** Vertical steps a one-row sparkline can show; a smaller live move redraws nothing. */
const LIVE_POINT_STEPS = 64;

export type PriceSparklineTrend = "positive" | "negative" | "neutral";
export type PriceSparklinePeriod = "1D" | "1W" | "1M" | "1Y";
/** A window, or "all" for every point of a series whose span the caller already chose. */
export type SparklineWindow = PriceSparklinePeriod | "all";

export interface SparklineSample {
  x: number;
  y: number;
}

const PERIOD_WINDOW_DAYS: Record<SparklineWindow, number> = {
  "1D": 1,
  "1W": 7,
  "1M": 30,
  "1Y": 365,
  all: Number.POSITIVE_INFINITY,
};

const PERIOD_FALLBACK_POINTS: Record<SparklineWindow, number> = {
  "1D": 2,
  "1W": 7,
  "1M": SPARKLINE_FALLBACK_POINTS,
  "1Y": 252,
  all: Number.POSITIVE_INFINITY,
};

function closeValue(point: PricePoint): number | null {
  return Number.isFinite(point.close) ? point.close : null;
}

/** The bars a sparkline draws: those within the period of the latest one, or the last few when that leaves fewer than two. */
export function resolveSparklineHistory(priceHistory: PricePoint[], period: SparklineWindow = "1M"): PricePoint[] {
  let latest = priceHistory.length - 1;
  while (latest >= 0 && !Number.isFinite(getPricePointTimestamp(priceHistory[latest]!))) latest -= 1;
  if (latest < 0) return [];

  const cutoffTime = getPricePointTimestamp(priceHistory[latest]!) - PERIOD_WINDOW_DAYS[period] * 86_400_000;
  const windowHistory: PricePoint[] = [];
  for (let index = latest; index >= 0; index -= 1) {
    const point = priceHistory[index]!;
    const time = getPricePointTimestamp(point);
    if (!Number.isFinite(time)) continue;
    if (time < cutoffTime) break;
    windowHistory.push(point);
  }
  if (windowHistory.length >= 2) return recentContinuousHistory(windowHistory.reverse());

  const recentHistory: PricePoint[] = [];
  for (let index = latest; index >= 0 && recentHistory.length < PERIOD_FALLBACK_POINTS[period]; index -= 1) {
    const point = priceHistory[index]!;
    if (Number.isFinite(getPricePointTimestamp(point))) recentHistory.push(point);
  }
  return recentContinuousHistory(recentHistory.reverse());
}

function recentContinuousHistory(history: PricePoint[]): PricePoint[] {
  const times = history.map(getPricePointTimestamp);
  const maxGap = largeHistoryGapMs(times);
  for (let index = times.length - 1; index > 0; index--) {
    if (times[index]! - times[index - 1]! > maxGap) {
      // A trailing observation lag followed by a single newer reading (e.g. a
      // central-bank rate confirmed after a reporting pause) must not discard
      // the continuous year of history and leave the sparkline blank.
      if (history.length - index < 2) continue;
      return history.slice(index);
    }
  }
  return history;
}

export function sparklineValues(priceHistory: PricePoint[]): number[] {
  return priceHistory
    .map(closeValue)
    .filter((value): value is number => value != null);
}

export function sparklineColor(
  values: number[],
  trend?: PriceSparklineTrend,
  palette: ThemeColors = colors,
): string {
  if (trend === "positive") return palette.marketUp;
  if (trend === "negative") return palette.marketDown;
  if (trend === "neutral") return palette.textMuted;

  const first = values[0];
  const last = values.at(-1);
  if (first == null || last == null) return palette.textMuted;
  return last >= first ? palette.marketUp : palette.marketDown;
}

export function buildSamples(values: number[], width: number, height: number, padding: number): SparklineSample[] {
  if (values.length < 2) return [];
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || 1;
  const left = padding;
  const right = Math.max(left, width - padding);
  const top = padding;
  const bottom = Math.max(top, height - padding);
  return values.map((value, index) => ({
    x: left + (index / Math.max(values.length - 1, 1)) * (right - left),
    y: bottom - ((value - min) / range) * (bottom - top),
  }));
}

export function svgPath(samples: SparklineSample[]): string {
  return samples
    .map((sample, index) => `${index === 0 ? "M" : "L"}${sample.x.toFixed(2)} ${sample.y.toFixed(2)}`)
    .join(" ");
}

export function svgAreaPath(samples: SparklineSample[], baseline: number): string {
  const linePath = svgPath(samples);
  if (!linePath || samples.length === 0) return "";
  const first = samples[0]!;
  const last = samples[samples.length - 1]!;
  return `${linePath} L${last.x.toFixed(2)} ${baseline.toFixed(2)} L${first.x.toFixed(2)} ${baseline.toFixed(2)} Z`;
}

export function colorWithAlpha(color: string, alpha: number): string {
  if (!/^#[0-9a-f]{6}$/i.test(color)) return color;
  const [r, g, b] = parseHex(color);
  return `rgba(${r}, ${g}, ${b}, ${clamp(alpha, 0, 1)})`;
}

export function resolvePriceSparklineRange(
  priceHistory: PricePoint[] | undefined,
  period: PriceSparklinePeriod = "1M",
): { min: number; max: number } | null {
  const values = sparklineValues(resolveSparklineHistory(priceHistory ?? [], period));
  if (values.length < 2) return null;
  return {
    min: Math.min(...values),
    max: Math.max(...values),
  };
}

/**
 * Completed bars end at the last fetch; during a session the live price closes
 * the line. Pass the series returned for the previous quote on the same bars:
 * a move too small to show keeps that series, so a tick does not redraw it.
 */
export function followLiveSparklinePrice(
  priceHistory: PricePoint[],
  quote: Quote | null | undefined,
  options: { assetCategory?: string; period?: PriceSparklinePeriod; previous?: PricePoint[]; now?: number } = {},
): PricePoint[] {
  const next = appendLiveQuotePoint(priceHistory, quote, { assetCategory: options.assetCategory, now: options.now });
  const previous = options.previous;
  if (!previous || next === priceHistory || previous === priceHistory || previous.length !== next.length) return next;
  const shown = sparklineValues(resolveSparklineHistory(next, options.period));
  const prior = previous.at(-1)?.close;
  const latest = shown.at(-1);
  if (shown.length < 3 || prior == null || latest == null || !Number.isFinite(prior)) return next;
  const bars = shown.slice(0, -1);
  const min = Math.min(...bars);
  const max = Math.max(...bars);
  const inside = (value: number) => value >= min && value <= max;
  // The line's colour compares the last point with the first.
  const sameTrend = (latest >= shown[0]!) === (prior >= shown[0]!);
  return sameTrend && inside(prior) && inside(latest) && Math.abs(latest - prior) * LIVE_POINT_STEPS <= max - min
    ? previous : next;
}
