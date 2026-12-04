import { fredSeriesUrl } from "../../../../sources/gloomberb-cloud/fred-series";
import type { SeriesDefinition } from "../../../../series/types";
import { ICE_CREDIT_PUBLISHER, ICE_CREDIT_SERIES, ICE_HISTORY_LIMIT_NOTICE } from "../../../../time-series/ice-credit";

/** Corporate bond option-adjusted spreads by rating and region, and the effective yields of the US indexes. */
export const CREDIT_SPREAD_SERIES: readonly SeriesDefinition[] = ICE_CREDIT_SERIES.map((series) => ({
  id: `fred:${series.seriesId}`,
  name: series.name,
  // Spreads in bp, as G draws them; yields in percent.
  unit: series.measure === "spread" ? "bp" : "%",
  frequency: "daily",
  group: "Credit",
  tags: [series.measure, ...series.tags, "corporate bonds"],
  publisher: ICE_CREDIT_PUBLISHER,
  // A fixed note on every ICE series. G and CRD read the same sentence from each series' FRED notes instead, so there it lapses if FRED lifts the limit.
  limitation: ICE_HISTORY_LIMIT_NOTICE,
  url: fredSeriesUrl(series.seriesId),
  expression: `FRED:${series.seriesId}`,
}));
