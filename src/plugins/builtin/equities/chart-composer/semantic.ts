import { inferSeriesFrequency } from "../../../../series/csv";
import type { UseChartResolutionResult } from "../../../../time-series/use-chart-resolution";
import type { ChartSeriesSpec, ChartSpec, ResolvedSeries, TimeSeriesPoint } from "../../../../time-series/types";
import { publicTickerKey } from "../../../../utils/exchanges";

/**
 * The bars a market series was served in (`1mo`), else how often the series
 * observes (`quarterly`), else how far apart its points are (a FRED series
 * charts at its own frequency: `daily` for DEXSFUS, `weekly` for bank deposits).
 */
export function servedSeriesInterval(
  series: Pick<ResolvedSeries, "historyResolution" | "barSize" | "nativeFrequency"> & { points: ReadonlyArray<{ date: Date | string | number }> },
): string | undefined {
  if (series.historyResolution) return series.barSize ?? series.historyResolution;
  if (series.nativeFrequency && series.nativeFrequency !== "auto") return series.nativeFrequency;
  const spacing = inferSeriesFrequency(series.points.map((point) => ({ date: point.date, value: 0 })));
  return spacing === "irregular" ? undefined : spacing;
}

function pointValue(point: TimeSeriesPoint | undefined): number | null {
  const value = point?.value ?? point?.close;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function pointEvidence(point: TimeSeriesPoint | undefined) {
  if (!point) return null;
  const date = point.date instanceof Date ? point.date : new Date(point.date);
  return Number.isFinite(date.getTime())
    ? { date: date.toISOString(), value: pointValue(point) }
    : null;
}

function viewportEvidence(viewport: UseChartResolutionResult["viewport"]) {
  if (!viewport) return null;
  return {
    start: viewport.start.toISOString(),
    end: viewport.end.toISOString(),
    spanMs: viewport.end.getTime() - viewport.start.getTime(),
  };
}

function sourceEvidence(series: ChartSeriesSpec) {
  if (series.source.kind === "security") return {
    sourceKind: "security",
    symbol: publicTickerKey(series.source.instrument.symbol, series.source.instrument.exchange),
    exchange: series.source.instrument.exchange ?? null,
    fieldId: series.source.fieldId,
    period: series.source.period ?? "auto",
    timestampMode: series.source.timestampMode ?? null,
  };
  if (series.source.kind === "economic") return {
    sourceKind: "economic",
    provider: series.source.provider,
    economicSeriesId: series.source.seriesId,
  };
  return {
    sourceKind: "capability",
    capabilityId: series.source.capabilityId,
    providerSeriesId: series.source.seriesId,
  };
}

/** Stable semantic evidence used by desktop automation and bot-safe screenshots. */
export function chartComposerSemanticMetadata(
  spec: ChartSpec,
  resolution: UseChartResolutionResult,
  runtimeViewport?: { start: Date; end: Date } | null,
): Record<string, unknown> {
  const resolvedById = new Map(resolution.series.map((series) => [series.id, series] as const));
  const symbols = [...new Set(spec.series.flatMap((series) => (
    series.source.kind === "security"
      ? [publicTickerKey(series.source.instrument.symbol, series.source.instrument.exchange)]
      : []
  )))];
  const baseSeries = spec.series.map((series) => {
    const resolved = resolvedById.get(series.id);
    return {
      id: series.id,
      ...sourceEvidence(series),
      style: series.style,
      transform: series.transform,
      axis: resolved?.axis ?? series.axis,
      panelId: series.panelId,
      visible: series.visible !== false,
      pointCount: resolved?.points.length ?? 0,
      // What the series was drawn in: a capture asked for weekly bars checks a weekly series against it.
      interval: (resolved ? servedSeriesInterval(resolved) : undefined) ?? null,
      latestChangePercent: resolved?.latestChangePercent ?? null,
      ...(resolved?.latestChangeBasisPoints !== undefined ? { latestChangeBasisPoints: resolved.latestChangeBasisPoints } : {}),
      first: pointEvidence(resolved?.points[0]),
      last: pointEvidence(resolved?.points.at(-1)),
    };
  });
  return {
    kind: "chart-composer",
    version: spec.version,
    symbols,
    rangePreset: spec.viewport.range,
    shortRange: spec.viewport.shortRange ?? null,
    resolution: spec.viewport.resolution,
    dateWindow: spec.viewport.dateWindow ?? null,
    maxPoints: spec.viewport.maxPoints ?? null,
    loading: resolution.loading,
    ready: !resolution.loading,
    errors: resolution.errors,
    warnings: resolution.warnings,
    priceComparison: resolution.priceComparison ?? null,
    resolutionSupport: resolution.resolutionSupport ?? null,
    viewport: viewportEvidence(runtimeViewport ?? resolution.viewport),
    authoredViewport: viewportEvidence(resolution.viewport),
    baseSeries,
    bufferedSeries: (resolution.bufferedSeries ?? []).map((series) => ({
      id: series.id,
      pointCount: series.points.length,
      first: pointEvidence(series.points[0]),
      last: pointEvidence(series.points.at(-1)),
    })),
    resolvedSeries: resolution.series.map((series) => ({
      id: series.id,
      label: series.label,
      style: series.style,
      transform: series.transform,
      axis: series.axis,
      panelId: series.panelId,
      timeBasis: series.timeBasis ?? null,
      pointCount: series.points.length,
      first: pointEvidence(series.points[0]),
      last: pointEvidence(series.points.at(-1)),
    })),
    projectedPointCount: Math.max(0, ...resolution.series.map((series) => series.points.length)),
  };
}
