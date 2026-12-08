import { chartSeriesSourceKey } from "../../../../capabilities";
import type { ChartSpec } from "../../../../time-series/types";
import type { ChartInteractionViewport } from "./chart-spec";
import { defaultFinancialTimestampMode } from "./chart-spec-edit";

export interface RuntimeChartViewport {
  start: Date;
  end: Date;
}

export interface RuntimeChartViewportState {
  key: string;
  adaptiveViewport: RuntimeChartViewport | null;
  requestViewport: RuntimeChartViewport;
}

/**
 * The chart a saved pan or zoom (`chartInteractionViewport`) was made on: its range, bar size and
 * sources. A saved view comes back only on the chart it names. 1H and 4H add their `shortRange`; a
 * chart without one keeps the key it had before they existed, so its saved view survives the upgrade.
 */
export function chartAuthoredViewportKey(spec: ChartSpec): string {
  const { viewport } = spec;
  return JSON.stringify({
    range: viewport.range,
    ...(viewport.shortRange ? { shortRange: viewport.shortRange } : {}),
    resolution: viewport.resolution,
    dateWindow: viewport.dateWindow ?? null,
    maxPoints: viewport.maxPoints ?? null,
    sources: spec.series.map((entry) => entry.source.kind === "security"
      ? [
          entry.id,
          entry.source.kind,
          entry.source.instrument.symbol,
          entry.source.instrument.exchange ?? "",
          entry.source.fieldId,
          entry.source.period ?? "auto",
          entry.source.timestampMode
            ?? defaultFinancialTimestampMode(entry.source.fieldId)
            ?? "",
        ]
      : entry.source.kind === "economic"
        ? [entry.id, entry.source.kind, entry.source.seriesId]
        : [entry.id, entry.source.kind, chartSeriesSourceKey(entry.source)]),
  });
}

/** The saved pan or zoom, when it was made on the chart `authoredViewportKey` names. */
export function runtimeViewportFromSetting(
  setting: ChartInteractionViewport | null,
  authoredViewportKey: string,
): RuntimeChartViewportState | null {
  if (!setting || setting.authoredViewportKey !== authoredViewportKey) return null;
  const requestViewport = {
    start: new Date(setting.start),
    end: new Date(setting.end),
  };
  return {
    key: authoredViewportKey,
    adaptiveViewport: setting.adaptive ? requestViewport : null,
    requestViewport,
  };
}
