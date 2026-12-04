import { createContext } from "react";
import { buildQuoteKey } from "../../../../market-data/selectors";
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
