import { useAppLanguage } from "../../../../i18n/react";
import { statName, statText } from "./display";
import { MISSING_VALUE } from "../../../../utils/format";
import { useMemo } from "react";
import { ExternalLinkText, type StatItem } from "../../../../components/ui";
import { fredSeriesUrl, fredSourceLabel } from "../../../../sources/gloomberb-cloud/fred-series";
import { colors } from "../../../../theme/colors";
import { Box, Text } from "../../../../ui";
import { formatBasisPoints } from "../../../../utils/basis-points";
import { historySpanStat } from "../../shared/history-span";
import { formatMoveRank } from "../../shared/move-rank";
import { scalarLine, SeriesDetailChart, type SeriesAxis } from "../../shared/series-detail-chart";
import { statValueText, type StatDef } from "./defs";
import type { StatViewModel } from "./view";

const SOURCE_ROWS = 1;

function statAxis(stat: StatDef): SeriesAxis {
  return {
    unit: stat.axisUnit,
    unitGroup: stat.axisUnit === "%" ? "economic-percent" : "economic",
    nativeFrequency: stat.macro?.frequency ?? "monthly",
  };
}

/** The selected statistic: its range figures, the chart filling the column, and the official series it comes from. */
export function StatDetail({
  view,
  width,
  height,
  focused = false,
}: {
  view: StatViewModel;
  width: number;
  height: number;
  focused?: boolean;
}) {
  const language = useAppLanguage();
  const stat = view.stat;
  const visible = view.visible;
  // A spread in basis points, as its row and the report read it.
  const format = statValueText(stat);
  const chartName = statName(stat, "name");
  // A country's series has only an internal id; its publisher is named under the chart.
  const chartTitle = stat.macro ? chartName : `${chartName} · ${stat.seriesId}`;
  const stats = useMemo<StatItem[]>(() => [
    { id: "year-ago", label: statText("1Y ago"), value: view.yearAgo ? format(view.yearAgo.value) : MISSING_VALUE },
    { id: "high", label: statText("High"), value: format(view.high.value), detail: view.highPeriod },
    { id: "low", label: statText("Low"), value: format(view.low.value), detail: view.lowPeriod },
    // A range longer than the history shows all of it, from where it starts.
    ...[historySpanStat(view.span)].filter((item): item is StatItem => item !== null),
    // A daily rate's last moves, in bp, and how big each was against every one since the series began.
    ...view.moves.map((move): StatItem => ({
      id: `move-${move.horizon}`, label: move.horizon, value: formatBasisPoints(move.change),
      ...(formatMoveRank(move) ? { detail: formatMoveRank(move)! } : {}),
    })),
  ], [format, language, view.high, view.low, view.moves, view.span, view.yearAgo]);
  const lines = useMemo(
    () => [scalarLine(statAxis(stat), stat.id, statName(stat, "short"), colors.textBright, visible)],
    [language, stat, visible],
  );

  return (
    <SeriesDetailChart
      stats={stats}
      width={width}
      height={height}
      focused={focused}
      points={visible}
      lines={lines}
      axis={statAxis(stat)}
      mean={view.mean}
      meanLabel={statText("mean")}
      reference={stat.reference && { ...stat.reference, label: statText(stat.reference.label) }}
      aboveChartRows={language === "zh-CN" ? 1 : 0}
      aboveChart={language === "zh-CN" ? () => (
        <Box height={1} paddingX={1}>
          <Text fg={colors.textBright} wrapMode="none" truncate>{chartTitle}</Text>
        </Box>
      ) : undefined}
      resetKey={`${stat.id}:${view.range}`}
      formatValue={format}
      formatAxisValue={format}
      // The source line under the chart; the chart takes every other row.
      belowChartRows={SOURCE_ROWS}
      belowChart={(
        <Box flexDirection="row" flexWrap="wrap" paddingX={1} flexShrink={0}>
          {stat.macro ? <Text fg={colors.text}>{stat.macro.publisher}</Text> : <ExternalLinkText
            url={fredSeriesUrl(stat.seriesId)}
            label={fredSourceLabel(stat.seriesId)}
            color={colors.text}
          />}
          {stat.measurementBasis ? <Text fg={colors.textDim}>{` · ${stat.measurementBasis}`}</Text> : null}
        </Box>
      )}
    />
  );
}
