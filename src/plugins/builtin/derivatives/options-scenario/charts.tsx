import { useMemo } from "react";
import { StaticChartSurface, type StaticChartOverlay } from "../../../../components";
import { Box, Text } from "../../../../ui";
import { buildDistinctAxisTicks } from "../../../../components/chart/core/axis-ticks";
import { resolveChartPalette } from "../../../../components/chart/core/palette";
import { useThemeColors } from "../../../../theme/theme-context";
import { displayWidth, formatFixed } from "../../../../utils/format";
import { formatDay } from "../../../../utils/day-format";
import { ClippedText } from "../../../../components/ui/display";
import { currencyLabel, scenarioLegsText, scenarioValueUnit, type buildScenario } from "./model";

/** `session` is the extended session the position is valued in (`after hours`), when it is not the regular one. */
export function ScenarioPayoffChart({ scenario, width, height, focused = false, session = null }: {
  scenario: ReturnType<typeof buildScenario>; width: number; height: number; focused?: boolean; session?: string | null;
}) {
  const colors = useThemeColors();
  const { points, overlays, ticks, first, span } = useMemo(() => {
    const points = scenario.payoff.map((row) => ({ date: new Date(Math.round(row.spot * 1000)),
      open: row.expiry, high: row.expiry, low: row.expiry, close: row.expiry, volume: 0 }));
    const first = scenario.payoff[0]?.spot ?? 0;
    const span = Math.max(1e-9, (scenario.payoff.at(-1)?.spot ?? 1) - first);
    const overlays: StaticChartOverlay[] = [
      { id: "Selected date", color: colors.borderFocused,
        points: scenario.payoff.map((row, index) => ({ index, value: row.selected })) },
      { id: "Breakeven", color: colors.textDim,
        points: [{ index: 0, value: 0 }, { index: points.length - 1, value: 0 }] },
    ];
    const ticks = buildDistinctAxisTicks(first, first + span, (value, decimals) => formatFixed(value, decimals), {
      minDecimals: 2, maxDecimals: 6,
    });
    return { points, overlays, ticks, first, span };
  }, [scenario, colors]);
  const date = (value: number) => formatDay(value);
  // The legs the curves value, and the session when it is not the regular one.
  const valued = session ? `valued ${session}` : "";
  const legsRoom = Math.max(0, width - 2 - (valued ? displayWidth(valued) + 3 : 0));
  return <Box flexDirection="column" width={width} height={height}>
    <Box height={1} paddingX={1} flexDirection="row" gap={3}>
      <ClippedText fg={colors.text} text={scenarioLegsText(scenario.position)} width={legsRoom} />
      {valued ? <Text fg={colors.textMuted}>{valued}</Text> : null}
    </Box>
    <Box height={1} paddingX={1} flexDirection="row" gap={3}>
      <Text fg={colors.warning}>{`${scenario.expiryRisk.reason ? "First expiry" : "Expiry"} ${date(scenario.expiryDate)}`}</Text>
      <Text fg={colors.borderFocused}>{`Selected ${date(scenario.controls.date)}`}</Text>
      <Text fg={colors.textDim}>{`P&L ${currencyLabel(scenario.position.currency)} ${scenarioValueUnit(scenario.position)}`}</Text>
    </Box>
    <StaticChartSurface points={points} overlays={overlays} calendarSpaced
      width={width} height={Math.max(2, height - 2)} colors={{ ...resolveChartPalette(colors), lineColor: colors.warning }}
      xAxisTicks={ticks} formatXAxisCursorValue={(ratio) => `Spot ${(first + ratio * span).toFixed(2)}`}
      formatYAxisValue={(value) => formatFixed(value, 0)} focused={focused} />
  </Box>;
}
