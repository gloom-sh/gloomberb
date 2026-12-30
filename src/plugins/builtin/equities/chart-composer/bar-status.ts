import { createContext } from "react";
import { buildQuoteKey } from "../../../../market-data/selectors";
import { formingBarClose } from "../../../../time-series/bar-aggregation";
import { isMarketFieldId } from "../../../../time-series/field-catalog";
import type { ChartSpec, ResolvedSeries } from "../../../../time-series/types";

export const ChartBarStatusContext = createContext<((shown: boolean) => void) | null>(null);

export function chartBarStatuses(spec: ChartSpec, series: readonly Pick<ResolvedSeries, "id" | "points">[]) {
  return series.flatMap((entry) => {
    const source = spec.series.find(({ id }) => id === entry.id)?.source;
    if (source?.kind !== "security" || source.fieldId === "market.volume") return [];
    const latest = entry.points.findLast((point) => point.value != null && !point.partial && !point.quoteOnly);
    if (!latest || (!latest.priceVenue && !latest.priceDelayMinutes)) return [];
    return [{ key: buildQuoteKey(source.instrument), venue: latest.priceVenue, delay: latest.priceDelayMinutes }];
  });
}

/** Match the price tag to a real bar, using the cadence served or built even on Auto. */
export function chartCandleCountdown(spec: ChartSpec, series: readonly ResolvedSeries[], now = Date.now()) {
  const price = series.find((entry) => {
    if (entry.hidden || !entry.listing || !entry.points.length) return false;
    const source = spec.series.find(({ id }) => id === entry.id)?.source;
    return source?.kind === "security" && isMarketFieldId(source.fieldId) && source.fieldId !== "market.volume"
      && (!source.period || source.period === "auto");
  });
  const size = price?.barSize ?? price?.historyResolution;
  const latest = price?.points.at(-1);
  if (!price?.listing || !size || latest?.value == null) return;
  const start = latest.date.getTime();
  const closesAt = formingBarClose(start, size, {
    ...price.listing,
    extendedHours: spec.viewport.extendedHours,
  }, now);
  if (closesAt === null) return;
  return { seriesId: price.id, start, closesAt };
}
