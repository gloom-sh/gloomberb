import { COMPOSITE_BAR_BODY_SHARE } from "../../../../components/chart/composite/rasterizer";
import { COMPOSITE_RIGHT_OFFSET_RATIO } from "../../../../components/chart/composite/time-scale";
import {
  isShortTimeRange,
  SHORT_TIME_RANGE_MS,
  SHORT_TIME_RANGES,
  TIME_RANGES,
  type ShortTimeRange,
  type TimeRange,
} from "../../../../time-series/range";
import { chartBarSizeStepMs, type ChartBarSize } from "../../../../time-series/resolution";
import { isOhlcSeriesStyle } from "../../../../time-series/spec";
import type { ChartViewportSpec, ResolvedSeries } from "../../../../time-series/types";

/** A range on a chart's range bar: the newest hours of the session, or a preset. */
export type ChartRangeChoice = ShortTimeRange | TimeRange;

/** Every range from the shortest to the longest. */
const ALL_CHART_RANGES: readonly ChartRangeChoice[] = [...SHORT_TIME_RANGES, ...TIME_RANGES];

/**
 * The ranges a chart offers, shortest first. The hours of a session (1H, 4H) need bars of a market
 * series drawn as its own prices: a comparison measures returns from the session's start, and a
 * statement line or FRED series has no session.
 */
export function chartRangeChoices(sessionHours: boolean): readonly ChartRangeChoice[] {
  return sessionHours ? ALL_CHART_RANGES : TIME_RANGES;
}

/** The range a chart is set to: its hours of the session, or its preset. */
export function chartRangeChoice(viewport: Pick<ChartViewportSpec, "range" | "shortRange">): ChartRangeChoice {
  return viewport.shortRange ?? viewport.range;
}

/** The viewport set to `choice`, without the date window or period count a range replaces. */
export function withChartRange(viewport: ChartViewportSpec, choice: ChartRangeChoice): ChartViewportSpec {
  const { shortRange: _shortRange, dateWindow: _dateWindow, maxPoints: _maxPoints, ...rest } = viewport;
  return isShortTimeRange(choice) ? { ...rest, range: "1D", shortRange: choice } : { ...rest, range: choice };
}

/** The viewport the data is loaded for: hours of a session load the session's bars. */
export function withoutShortRange<T extends { viewport: ChartViewportSpec }>(spec: T): T {
  if (spec.viewport.shortRange === undefined) return spec;
  const { shortRange: _shortRange, ...viewport } = spec.viewport;
  return { ...spec, viewport };
}

/**
 * The range of `choices` next to `current`: the longest shorter one (-1) or the shortest longer one
 * (1). Null past either end, so stepping never wraps from ALL back to the hours.
 */
export function adjacentChartRange(
  choices: readonly ChartRangeChoice[],
  current: ChartRangeChoice,
  direction: -1 | 1,
): ChartRangeChoice | null {
  const order = (choice: ChartRangeChoice) => ALL_CHART_RANGES.indexOf(choice);
  const at = order(current);
  const sorted = [...choices].sort((left, right) => order(left) - order(right));
  return (direction > 0
    ? sorted.find((choice) => order(choice) > at)
    : sorted.findLast((choice) => order(choice) < at)) ?? null;
}

/** Bars a short range needs to be worth drawing, as a range needs before it offers a bar size. */
const MINIMUM_BARS_IN_SHORT_RANGE = 2;

/** Whether `size` makes enough bars for the hours of the session: 1H offers bars up to 30m, 4H up to 2h. */
export function barSizeFitsShortRange(size: ChartBarSize, shortRange: ShortTimeRange | undefined): boolean {
  return !shortRange || SHORT_TIME_RANGE_MS[shortRange] / chartBarSizeStepMs(size) >= MINIMUM_BARS_IN_SHORT_RANGE;
}

/** The narrowest candle body a 1D chart opens on, in pixels at the app's scale (CSS pixels on the desktop). */
const MINIMUM_CANDLE_BODY_PX = 3;
/** Cells the value axis and its gap take beside the plot at most, left out of the width candles share. */
const VALUE_AXIS_CELLS = 10;
/** However narrow the chart, it opens on at least this many bars, as a zoom keeps them. */
const MINIMUM_OPENING_BARS = 2;

/**
 * How many candles a chart `widthCells` wide draws with bodies at least MINIMUM_CANDLE_BODY_PX wide:
 * the plot beside the value axis, less the space kept clear after the newest bar.
 */
export function readableCandleCount(widthCells: number, cellWidthPx: number): number {
  const plotPx = Math.max(0, widthCells - VALUE_AXIS_CELLS) * cellWidthPx * (1 - COMPOSITE_RIGHT_OFFSET_RATIO);
  return Math.max(MINIMUM_OPENING_BARS, Math.floor(plotPx * COMPOSITE_BAR_BODY_SHARE / MINIMUM_CANDLE_BODY_PX));
}

const DAY_MS = 86_400_000;

function intradayBars(series: Pick<ResolvedSeries, "barSize" | "historyResolution">): boolean {
  const size = series.barSize ?? series.historyResolution;
  return !!size && chartBarSizeStepMs(size) < DAY_MS;
}

/**
 * The bars a 1D chart opens on: the start of each intraday bar of its first market series shown,
 * oldest first, and whether that series draws candles (or OHLC bars) rather than a line. Empty
 * when the chart has no intraday market bars (a daily fallback, a FRED series).
 */
export function sessionBarTimes(
  series: readonly Pick<ResolvedSeries, "observationKind" | "hidden" | "style" | "barSize" | "historyResolution" | "points">[],
): { times: number[]; candles: boolean } {
  const market = series.filter((entry) => entry.observationKind === "market" && !entry.hidden && entry.points.length > 0 && intradayBars(entry));
  const primary = market.find((entry) => isOhlcSeriesStyle(entry.style)) ?? market[0];
  if (!primary) return { times: [], candles: false };
  const times = primary.points.map((point) => point.date.getTime()).filter(Number.isFinite);
  return { times, candles: isOhlcSeriesStyle(primary.style) };
}

/**
 * Where an untouched 1D chart opens, given the session `viewport` its data covers. 1H and 4H open on
 * that session's newest hour or four (the whole session when it has traded for less). Candles that
 * would draw narrower than MINIMUM_CANDLE_BODY_PX open on the newest `candleFit` of them instead:
 * 390 one-minute candles of a New York session are about two pixels wide on a laptop. The bars
 * before stay loaded, so a pan or zoom out reaches them. Null `candleFit` leaves the count alone (a
 * line reads at any density). The same viewport comes back when nothing is cut.
 */
export function openingSessionViewport(
  viewport: { start: Date; end: Date } | undefined,
  barTimes: readonly number[],
  shortRange: ShortTimeRange | undefined,
  candleFit: number | null,
): { start: Date; end: Date } | undefined {
  if (!viewport || barTimes.length === 0) return viewport;
  const end = viewport.end.getTime();
  let start = viewport.start.getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) return viewport;
  if (shortRange) {
    // The newest hour is the bars that start after the hour before the newest: 60 one-minute bars, not 61.
    const from = end - SHORT_TIME_RANGE_MS[shortRange];
    start = Math.max(start, barTimes.find((time) => time > from) ?? from);
  }
  if (candleFit !== null) {
    const shown = barTimes.filter((time) => time >= start && time <= end);
    if (shown.length > candleFit) start = shown[shown.length - candleFit]!;
  }
  return start === viewport.start.getTime() ? viewport : { start: new Date(start), end: viewport.end };
}
