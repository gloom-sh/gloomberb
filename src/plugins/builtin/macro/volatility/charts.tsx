import { useMemo } from "react";
import { CompositeChart, EmptyState, StaticChartSurface } from "../../../../components";
import { formatCompositeAxisValue, formatCompositeCursorValue } from "../../../../components/chart/composite/format";
import type { CompositeAxisDomain } from "../../../../components/chart/composite/types";
import { resolveChartPalette } from "../../../../components/chart/core/palette";
import { useThemeColors } from "../../../../theme/theme-context";
import { volatilityHistorySeries, volatilityIndexHistoryPoints } from "./chart-model";
import type { VolatilityBoardRow, VolatilityTermHistory } from "./model";

interface ChartSize { width: number; height: number }

const HISTORY_PANELS = [{ id: "vol", height: 2 }, { id: "ratio", height: 1 }];
const formatHistoryAxis = Object.assign(
  (value: number, domain: CompositeAxisDomain) => domain.unitGroup === "ratio" ? formatCompositeAxisValue(value, domain) : value.toFixed(0),
  { tag: (value: number, domain: CompositeAxisDomain) => domain.unitGroup === "ratio" ? formatCompositeCursorValue(value, domain) : value.toFixed(0) },
);

/** VIX 30D and 3M over the 3M/30D ratio on one date axis, with the flat line at 1.00. */
export function VolatilityHistoryChart({ term, width, height, focused = false }: ChartSize & { term: VolatilityTermHistory; focused?: boolean }) {
  const colors = useThemeColors();
  const palette = resolveChartPalette(colors);
  const ratioColor = term.termState === "backwardation" ? colors.warning : palette.lineColor;
  const series = useMemo(() => volatilityHistorySeries(term,
    { spot: colors.warning, threeMonth: colors.borderFocused, ratio: ratioColor, flat: colors.textDim }),
  [term, colors.warning, colors.borderFocused, colors.textDim, ratioColor]);
  // The flat reference is drawn, not named: its level is the whole point of it.
  const legendSeries = useMemo(() => series.filter((entry) => entry.id !== "flat"), [series]);
  if (!series.some((entry) => entry.id !== "flat" && entry.points.some((point) => point.value != null))) {
    return <EmptyState title="VIX history unavailable." />;
  }
  return <CompositeChart series={series} legendSeries={legendSeries} panels={HISTORY_PANELS} width={width} height={height}
    focused={focused} navigable={false} showLegend showTimeAxis remoteKind="vix-history"
    formatAxisValue={formatHistoryAxis}
    colors={{ background: palette.bgColor, grid: palette.gridColor, crosshair: palette.crosshairColor, text: colors.text,
      textDim: palette.axisColor, negative: colors.marketDown }} />;
}

export function VolatilityIndexHistoryChart({ row, width, height, focused = false }: ChartSize & { row: VolatilityBoardRow; focused?: boolean }) {
  const colors = useThemeColors();
  const points = useMemo(() => volatilityIndexHistoryPoints(row.history, row.missingDates), [row.history, row.missingDates]);
  if (!points.some((point) => Number.isFinite(point.close))) return <EmptyState title="Index history unavailable." />;
  return <StaticChartSurface points={points} calendarSpaced showTimeAxis width={width} height={height}
    colors={resolveChartPalette(colors, "neutral")} formatYAxisValue={(value) => value.toFixed(1)} focused={focused} />;
}
