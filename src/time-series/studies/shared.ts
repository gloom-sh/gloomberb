import { alignTimeSeries, matchedFreshBarStart, scalarPointValue } from "../alignment";
import type { ManualChartResolution } from "../resolution";
import type { StudyBar } from "../trader-studies";
import type {
  ChartStudyKind,
  ChartStudySpec,
  ResolvedSeries,
  SeriesAxis,
  SeriesInterpolation,
  SeriesPeriod,
  SeriesStyle,
  TimeSeriesPoint,
} from "../types";
import { isFiniteNumber } from "../../utils/guards";

export interface NumericSample {
  point: TimeSeriesPoint;
  value: number;
}

export const STUDY_COLORS = ["#f6c85f", "#4dabf7", "#b197fc", "#63e6be", "#ffa94d", "#ff6b6b"];
/** Overlays that sit on the price keep colours of their own, never the blue the first price series takes. */
export const KIND_COLORS: Partial<Record<ChartStudyKind, string>> = {
  vwap: "#ffa94d",
  "anchored-vwap": "#b197fc",
  "volume-profile": "#adb5bd",
  atr: "#63e6be",
  leverage: "#e599f7",
};
/** The decay study's two lines: the fund against the daily line, the daily line against the period multiple. */
export const DECAY_COLORS = ["#ffa94d", "#66d9e8"] as const;
/** One per anchor, so eight lines never repeat a colour. */
export const ANCHOR_COLORS = ["#b197fc", "#66d9e8", "#8ce99a", "#e599f7", "#9775fa", "#3bc9db", "#c0eb75", "#d0bfff"];

export function positiveInteger(value: unknown, fallback: number): number {
  return isFiniteNumber(value) && value > 0 ? Math.max(1, Math.floor(value)) : fallback;
}

export function samplesFor(series: ResolvedSeries): NumericSample[] {
  return [...series.points]
    .sort((left, right) => left.date.getTime() - right.date.getTime())
    .flatMap((point) => {
      const value = scalarPointValue(point);
      return value === null ? [] : [{ point, value }];
    });
}

export function derivedPoint(sample: NumericSample, value: number | null): TimeSeriesPoint {
  return {
    date: new Date(sample.point.date),
    observedAt: new Date(sample.point.observedAt),
    availableAt: sample.point.availableAt ? new Date(sample.point.availableAt) : undefined,
    ...(sample.point.barStart ? { barStart: new Date(sample.point.barStart) } : {}),
    value,
    periodLabel: sample.point.periodLabel,
    provenance: {
      providerId: sample.point.provenance?.providerId,
      quality: "derived",
    },
  };
}

export function outputSeries(
  spec: ChartStudySpec,
  input: ResolvedSeries,
  options: {
    id?: string;
    label: string;
    points: TimeSeriesPoint[];
    color: string;
    unit?: string;
    unitGroup?: string;
    style?: SeriesStyle;
    interpolation?: SeriesInterpolation;
    axis?: Exclude<SeriesAxis, "auto">;
    nativeFrequency?: SeriesPeriod;
    historyResolution?: ManualChartResolution | null;
    /** The unit the legend states; by default the input's, while the output keeps its unit. */
    statedUnit?: string | null;
    /** The kind of price the output is, for its decimals; by default the input's, while the output keeps its unit. */
    priceAssetCategory?: string | null;
    /** The decimals a value worked out from prices prints at. */
    valueDecimals?: number;
  },
): ResolvedSeries {
  const historyResolution = options.historyResolution === undefined ? input.historyResolution : options.historyResolution;
  const sameUnit = (options.unit ?? input.unit) === input.unit && (options.unitGroup ?? input.unitGroup) === input.unitGroup;
  const statedUnit = options.statedUnit === undefined ? sameUnit ? input.statedUnit : undefined : options.statedUnit ?? undefined;
  return {
    id: options.id ?? spec.id,
    label: options.label,
    color: options.color,
    unit: options.unit ?? input.unit,
    unitGroup: options.unitGroup ?? input.unitGroup,
    ...(statedUnit ? { statedUnit } : {}),
    ...(options.valueDecimals !== undefined ? { valueDecimals: options.valueDecimals } : {}),
    // A study of a published figure in its unit (a moving average of deposits) prints at the figure's decimals.
    ...(sameUnit && input.figureDecimals !== undefined ? { figureDecimals: input.figureDecimals } : {}),
    priceAssetCategory: options.priceAssetCategory === undefined
      ? sameUnit ? input.priceAssetCategory : undefined
      : options.priceAssetCategory ?? undefined,
    // A study of a listing's price (a moving average) prints to its tick, as the price does.
    ...(options.priceAssetCategory === undefined && sameUnit && input.priceListingTickTable
      ? { priceListingTickTable: input.priceListingTickTable } : {}),
    nativeFrequency: options.nativeFrequency ?? input.nativeFrequency,
    ...(historyResolution !== undefined ? { historyResolution } : {}),
    ...(input.historyStart && historyResolution === input.historyResolution ? { historyStart: input.historyStart } : {}),
    ...(input.barSize && historyResolution === input.historyResolution ? { barSize: input.barSize } : {}),
    dataShape: "scalar",
    style: options.style ?? "line",
    transform: "raw",
    axis: spec.axis === "auto" ? options.axis ?? input.axis : spec.axis,
    panelId: spec.panelId,
    interpolation: options.interpolation ?? "none",
    timeBasis: historyResolution === null && input.timeBasis ? { ...input.timeBasis, cadenceMs: undefined } : input.timeBasis,
    observationKind: input.observationKind,
    points: options.points,
  };
}

export interface AlignedDerivedSample {
  point: TimeSeriesPoint;
  values: number[];
  points: TimeSeriesPoint[];
}

function isIntradaySeries(series: ResolvedSeries): boolean {
  if (series.historyResolution && /^[0-9]+[mh]$/.test(series.historyResolution)) return true;
  return series.points.some((point) => point.barStart !== undefined);
}

/**
 * Whether an input carries its last observation forward onto another input's
 * timestamps when combining series in a formula or pair study. Only genuine
 * as-of series carry forward: `available-at` fundamentals filed on different
 * dates, or a coarser `step-after` series combined with intraday bars. Daily
 * economic/FRED series (which default to step-after chart styling) and market
 * or dataset series align strictly on dates every input has so a stale leg is
 * never carried onto a newer date.
 */
export function usesAsOfCarry(series: ResolvedSeries, inputs: readonly ResolvedSeries[]): boolean {
  if (series.timestampMode === "available-at") return true;
  return series.interpolation === "step-after" && !isIntradaySeries(series) && inputs.some(isIntradaySeries);
}

export function alignedDerivedSamples(
  series: readonly ResolvedSeries[],
  carryForward: boolean,
): AlignedDerivedSample[] {
  return alignTimeSeries(series, {
    mode: "intersection",
    carryForward: carryForward ? (entry) => usesAsOfCarry(entry, series) : false,
  }).flatMap((row) => {
    const aligned = series.map((input) => row.values[input.id]);
    if (aligned.some((entry) => !isFiniteNumber(entry?.value))) return [];
    const availability = Math.max(...aligned.map((entry) => entry!.point.availableAt?.getTime() ?? entry!.point.date.getTime()));
    const barStart = matchedFreshBarStart(aligned);
    return [{
      values: aligned.map((entry) => entry!.value as number),
      points: aligned.map((entry) => entry!.point),
      point: {
        date: new Date(barStart ?? row.date.getTime()),
        observedAt: new Date(row.date),
        availableAt: Number.isFinite(availability) ? new Date(availability) : undefined,
        ...(barStart !== undefined ? { barStart: new Date(barStart) } : {}),
        value: null,
        provenance: { quality: "derived" as const },
      },
    }];
  });
}

export function sharedFrequency(series: readonly ResolvedSeries[]): SeriesPeriod {
  const first = series[0]?.nativeFrequency ?? "auto";
  return series.every((input) => input.nativeFrequency === first) ? first : "auto";
}

export function sharedHistoryResolution(series: readonly ResolvedSeries[]): ManualChartResolution | null | undefined {
  const first = series[0]?.historyResolution;
  return series.every((input) => input.historyResolution === first) ? first : null;
}

export function studyPeriod(spec: ChartStudySpec, fallback: number): number {
  return positiveInteger(spec.parameters.period, fallback);
}

/** Bars with a range and volume; a close-only point stands for a bar with no range. */
export function studyBars(input: ResolvedSeries): Array<StudyBar & { sample: NumericSample }> {
  return samplesFor(input).flatMap((sample) => {
    const close = isFiniteNumber(sample.point.close) ? sample.point.close : sample.value;
    const high = isFiniteNumber(sample.point.high) ? sample.point.high : close;
    const low = isFiniteNumber(sample.point.low) ? sample.point.low : close;
    return [{
      time: sample.point.date.getTime(),
      high: Math.max(high, low, close),
      low: Math.min(high, low, close),
      close,
      volume: isFiniteNumber(sample.point.volume) ? sample.point.volume : 0,
      sample,
    }];
  });
}
