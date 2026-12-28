import { isOhlcSeriesStyle } from "../../../../time-series/spec";
import type { ChartSpec, ResolvedSeries } from "../../../../time-series/types";
import type { ThemeColors } from "../../../../theme/colors";
import type { ChartCandleColours } from "./settings";

const isVolumeSpec = (series: ChartSpec["series"][number]) => (
  series.source.kind === "security" && series.source.fieldId === "market.volume"
);

/**
 * The one series a chart is of, when the chart compares nothing: its volume and its studies are drawn
 * with it, not against it. Null once a second series needs a colour to be told apart by, or once the
 * reader gave the series a colour of its own.
 */
function loneSeriesId(spec: ChartSpec): string | null {
  const drawn = spec.series.filter((series) => !isVolumeSpec(series));
  return drawn.length === 1 && !drawn[0]!.color ? drawn[0]!.id : null;
}

/**
 * A chart's series in the theme's own colours: one instrument's candles and volume in the theme's gain
 * colour against its loss colour, its line in the accent. Series compared with each other keep the
 * palette that tells them apart, unless the reader asks for gains and losses on every candle.
 */
export function chartSeriesColours(
  list: ResolvedSeries[],
  spec: ChartSpec,
  candles: ChartCandleColours,
  theme: Pick<ThemeColors, "positive" | "borderFocused">,
): ResolvedSeries[] {
  const lone = candles === "series" ? null : loneSeriesId(spec);
  const loneOhlc = spec.series.some((series) => series.id === lone && isOhlcSeriesStyle(series.style));
  if (lone === null && candles !== "change") return list;
  return list.map((entry) => {
    const color = isOhlcSeriesStyle(entry.style) && (candles === "change" || entry.id === lone) ? theme.positive
      : lone === null ? null
      : entry.id === lone ? theme.borderFocused
      : entry.unitGroup === "volume" ? (loneOhlc ? theme.positive : theme.borderFocused)
      : null;
    return color && color !== entry.color ? { ...entry, color } : entry;
  });
}
