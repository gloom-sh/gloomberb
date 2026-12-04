import type { CurveSeries } from "../../../../components/chart/curve/model";
import type { StaticChartOverlay } from "../../../../components/chart/static/chart-surface";
import type { ProjectedChartPoint } from "../../../../components/chart/core/data";
import { staticSeries } from "../../../../components/chart/static/series";
import type { ResolvedSeries } from "../../../../time-series/types";
import type { VolatilityCurve, VolatilityCurveLookback, VolatilityCurvePoint } from "./model";

const DAY_MS = 86_400_000;

export interface VolatilityCurveDatum {
  tenor: string;
  days: number;
  value: number | null;
}

export interface VolatilityHistoryDatum {
  date: string;
  value: number | null;
}

/** VIX and VIX 3M with their ratio, as `VolatilityTermHistory` holds them. */
interface TermChartInput {
  legs: readonly { id: string; history: readonly VolatilityHistoryDatum[]; missingDates?: readonly string[] }[];
  ratioHistory: readonly VolatilityHistoryDatum[];
}

function chartPoint(date: Date, value: number | null | undefined): ProjectedChartPoint {
  // StaticChartSurface normalizes nonfinite values to explicit line breaks.
  const close = value != null && Number.isFinite(value) ? value : Number.NaN;
  return { date, open: close, high: close, low: close, close, volume: 0 };
}

export function volatilityCurveChartModel(curve: readonly VolatilityCurveDatum[]) {
  const ordered = curve.toSorted((left, right) => left.days - right.days);
  const first = ordered[0]?.days ?? 9, last = ordered.at(-1)?.days ?? 365;
  const span = Math.max(1, last - first);
  return {
    points: ordered.map((point) => chartPoint(new Date(point.days * DAY_MS), point.value)),
    ticks: ordered.map((point) => ({ label: point.tenor, ratio: (point.days - first) / span })),
    formatCursor: (ratio: number) => `${Math.round(first + Math.max(0, Math.min(1, ratio)) * span)} days`,
  };
}

export interface VolatilityCurveRow extends VolatilityCurvePoint {
  change1w: number | null;
  change1m: number | null;
}

/** The curve's tenors with how far each moved since a week and a month back. */
export function volatilityCurveRows(curve: VolatilityCurve, lookbacks: readonly VolatilityCurveLookback[]): VolatilityCurveRow[] {
  const change = (point: VolatilityCurvePoint, id: VolatilityCurveLookback["id"]) => {
    const past = lookbacks.find((lookback) => lookback.id === id)?.values[point.id];
    return point.value == null || past == null ? null : point.value - past;
  };
  return curve.points.map((point) => ({ ...point, change1w: change(point, "1W"), change1m: change(point, "1M") }));
}

/**
 * The curve by tenor in days, named as the table's IV column, then each
 * look-back that has a close as a ghost on the same tenors.
 */
export function volatilityCurveSeries(
  curve: VolatilityCurve,
  lookbacks: readonly VolatilityCurveLookback[],
  colors: { current: string; ghosts: Readonly<Record<string, string>> },
): CurveSeries[] {
  const points = (value: (point: VolatilityCurvePoint) => number | null) => curve.points
    .map((point) => ({ id: point.id, label: point.tenor, x: point.days, value: value(point) }));
  return [
    { id: "iv", label: "IV", role: "primary", color: colors.current, points: points((point) => point.value) },
    ...lookbacks.filter((lookback) => Object.keys(lookback.values).length > 0).map((lookback): CurveSeries => ({
      id: lookback.id, label: lookback.id, role: "ghost", asOf: lookback.date, color: colors.ghosts[lookback.id],
      points: points((point) => lookback.values[point.id] ?? null),
    })),
  ];
}

function observationMap(history: readonly VolatilityHistoryDatum[], missingDates: readonly string[] = []) {
  const validDate = (date: string) => /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date));
  const points = new Map(history.filter((point) => validDate(point.date)).map((point) => [point.date, point.value]));
  for (const date of missingDates) if (validDate(date)) points.set(date, null);
  return points;
}

/** Overlay values are split into runs because the shared overlay adapter omits nulls. */
function lineRuns(id: string, color: string, values: readonly (number | null | undefined)[]): StaticChartOverlay[] {
  const runs: StaticChartOverlay[] = [];
  let points: Array<{ index: number; value: number }> = [];
  const flush = () => {
    if (points.length) runs.push({ id: `${id}-${runs.length}`, color,
      style: points.length === 1 ? "points" : "line", points });
    points = [];
  };
  values.forEach((value, index) => {
    if (value == null || !Number.isFinite(value)) flush();
    else points.push({ index, value });
  });
  flush();
  return runs;
}

function termTimeline(term: TermChartInput) {
  const spotLeg = term.legs.find((leg) => leg.id === "vix");
  const threeMonthLeg = term.legs.find((leg) => leg.id === "vix3m");
  const spot = observationMap(spotLeg?.history ?? [], spotLeg?.missingDates);
  const threeMonth = observationMap(threeMonthLeg?.history ?? [], threeMonthLeg?.missingDates);
  const dates = [...new Set([...spot.keys(), ...threeMonth.keys()])].sort();
  return { spot, threeMonth, dates };
}

export function volatilityHistoryChartModel(term: TermChartInput, threeMonthColor: string) {
  const { spot, threeMonth, dates } = termTimeline(term);
  return {
    points: dates.map((date) => chartPoint(new Date(date), spot.get(date))),
    overlays: lineRuns("VIX 3M", threeMonthColor, dates.map((date) => threeMonth.get(date))),
  };
}

export function volatilityRatioChartModel(term: TermChartInput, referenceColor: string) {
  const { dates } = termTimeline(term);
  const ratios = observationMap(term.ratioHistory);
  return {
    points: dates.map((date) => chartPoint(new Date(date), ratios.get(date))),
    overlays: dates.length ? [{ id: "1.00", color: referenceColor,
      points: [{ index: 0, value: 1 }, ...(dates.length > 1 ? [{ index: dates.length - 1, value: 1 }] : [])],
    } satisfies StaticChartOverlay] : [],
  };
}

export interface VolatilityHistoryColors { spot: string; threeMonth: string; ratio: string; flat: string }

/**
 * VIX 30D and 3M levels over their 3M/30D ratio, one panel each on one date
 * axis. Every series spans the same dates, so a close either index lacks is a
 * gap in all of them, as in the separate level and ratio models.
 */
export function volatilityHistorySeries(term: TermChartInput, colors: VolatilityHistoryColors): ResolvedSeries[] {
  const { spot, threeMonth, dates } = termTimeline(term);
  const ratios = observationMap(term.ratioHistory);
  const line = (id: string, label: string, color: string, panelId: string, unitGroup: string, values: Map<string, number | null>): ResolvedSeries => ({
    ...staticSeries(dates.map((date) => {
      const value = values.get(date);
      return { date: new Date(date), observedAt: new Date(date), value: value != null && Number.isFinite(value) ? value : null };
    }), { id, label, color, calendarSpaced: true }),
    unit: unitGroup === "volatility" ? "index" : "", unitGroup, panelId,
  });
  const first = dates[0], last = dates.at(-1);
  return [
    line("vix", "VIX 30D", colors.spot, "vol", "volatility", spot),
    line("vix3m", "VIX 3M", colors.threeMonth, "vol", "volatility", threeMonth),
    line("ratio", "3M/30D", colors.ratio, "ratio", "ratio", ratios),
    ...(first && last ? [{
      ...staticSeries([...new Set([first, last])].map((date) => ({ date: new Date(date), observedAt: new Date(date), value: 1 })),
        { id: "flat", label: "1.00 flat", color: colors.flat, calendarSpaced: true }),
      unit: "", unitGroup: "ratio", panelId: "ratio",
    }] : []),
  ];
}

export function volatilityIndexHistoryPoints(history: readonly VolatilityHistoryDatum[], missingDates: readonly string[] = []): ProjectedChartPoint[] {
  return [...observationMap(history, missingDates)].sort(([left], [right]) => left.localeCompare(right))
    .map(([date, value]) => chartPoint(new Date(date), value));
}
