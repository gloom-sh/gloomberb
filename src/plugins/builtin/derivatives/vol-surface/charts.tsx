import { formatFixed } from "../../../../utils/format";
import { useMemo } from "react";
import { buildDistinctAxisTicks } from "../../../../components/chart/core/axis-ticks";
import { EmptyState, KeyValueRow, StaticChartSurface, type StaticChartOverlay, type StaticChartXMarker } from "../../../../components";
import type { ProjectedChartPoint } from "../../../../components/chart/core/data";
import { resolveChartPalette } from "../../../../components/chart/core/palette";
import { useThemeColors } from "../../../../theme/theme-context";
import { Box, ScrollBox, Text } from "../../../../ui";
import { formatStrikeLabel } from "../../../../utils/options";
import { evaluateSmile, optionDelta } from "../../shared/volatility";
import { buildSurfaceGrid, deltaBasis, evaluateSurfaceSmile, type SurfaceExpiry, type SurfaceSnapshot } from "./model";
import { expiryLabel, formatPrice, surfaceTermAtmLabel, surfaceTermRows, type SurfaceAxis } from "./tables";
import { expiryDay, surfaceEventSummary, surfaceReadingShortLabel, type SurfaceEventReading } from "./events";
import { MACRO_EVENT_LABELS } from "../../quant/macro-day/releases";

const calendarDaysBetween = (from: string, to: string) => (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;

// A strike tick reads as OMON writes strikes; moneyness and delta start as whole numbers and add decimals when narrow ranges collide.
const tickLabel = (value: number, axis: string, decimals = 0) => axis === "strike"
  ? (decimals <= 2 ? formatStrikeLabel(Number(value.toFixed(Math.max(2, decimals)))) : formatFixed(value, decimals))
  : `${formatFixed(value, decimals)}${axis === "spot" || axis === "forward" ? "%" : ""}`;

const point = (x: number, y: number): ProjectedChartPoint => ({ date: new Date(Math.round(x * 1_000_000)), open: y, high: y, low: y, close: y, volume: 0 });

export function SmileChart({ snapshot, expiry, overlay, axis, width, height, focused = false }: {
  snapshot: SurfaceSnapshot; expiry: SurfaceExpiry | null; overlay: boolean;
  axis: string; width: number; height: number; focused?: boolean;
}) {
  const colors = useThemeColors();
  const palette = resolveChartPalette(colors);
  const model = useMemo(() => {
    if (!expiry?.fit || !expiry.forward || expiry.points.length < 2) return null;
    const strikes = expiry.points.map((entry) => entry.strike).sort((a, b) => a - b);
    const min = strikes[0]!, max = strikes.at(-1)!;
    const grid = [...new Set([...strikes, ...Array.from({ length: 81 }, (_, i) => min + (max - min) * i / 80)])].sort((a, b) => a - b);
    const x = (strike: number) => {
      if (axis === "strike") return strike;
      if (axis === "delta") {
        const volatility = evaluateSmile(expiry.fit!, Math.log(strike / expiry.forward!));
        const delta = volatility == null ? null : optionDelta({ ...deltaBasis(expiry.rateMethod, snapshot.spot, expiry.forward!,
          expiry.rate ?? 0, expiry.dividendYield ?? 0), years: expiry.years, volatility }, strike, "call");
        return delta == null ? NaN : (1 - delta) * 100;
      }
      return strike / (axis === "forward" ? expiry.forward! : snapshot.spot) * 100;
    };
    const observations = grid.flatMap((strike) => {
      const volatility = evaluateSmile(expiry.fit!, Math.log(strike / expiry.forward!));
      const coordinate = x(strike);
      return volatility == null || !Number.isFinite(coordinate) ? [] : [{ strike, x: coordinate, iv: volatility }];
    }).sort((a, b) => a.x - b.x);
    const raw: StaticChartOverlay = { id: "Clean quotes", color: colors.warning, style: "points", points: [] };
    observations.forEach((observation, index) => {
      const quote = expiry.points.find((entry) => entry.strike === observation.strike);
      if (quote) (raw.points as {index:number;value:number}[]).push({ index, value: quote.volatility * 100 });
    });
    const overlays: StaticChartOverlay[] = [raw];
    if (overlay) {
      const peers = snapshot.expiries.filter((entry) => entry.fit && entry.forward && entry.expiration !== expiry.expiration)
        .sort((a, b) => Math.abs(a.years - expiry.years) - Math.abs(b.years - expiry.years)).slice(0, 2);
      peers.forEach((peer, peerIndex) => overlays.push({ id: expiryLabel(peer.expiration), color: peerIndex ? colors.negative : colors.textDim,
        points: observations.flatMap((observation, index) => {
          const strike = axis === "forward" ? observation.x / 100 * peer.forward!
            : axis === "delta" ? buildSurfaceGrid({ ...snapshot, expiries: [peer] }, {
              axis: "delta", coordinates: [1 - observation.x / 100],
            }).rows[0]?.cells[0]?.strike ?? NaN : observation.strike;
          const value = evaluateSurfaceSmile(peer, strike);
          return value == null ? [] : [{ index, value: value * 100 }];
        }) }));
    }
    const left = observations[0]?.x ?? 0, right = observations.at(-1)?.x ?? 1;
    return { points: observations.map((entry) => point(entry.x, entry.iv * 100)), overlays,
      ticks: buildDistinctAxisTicks(left, right, (value, decimals) => tickLabel(value, axis, decimals), {
        minDecimals: 0, maxDecimals: axis === "strike" ? 4 : 2,
      }),
      left, right };
  }, [axis, colors, expiry, overlay, snapshot]);
  // An expiry left unfitted says why, as the Table's expiry list does.
  const reason = expiry?.state === "empty" || expiry?.state === "error" ? expiry.error ?? expiry.warnings.at(-1) : null;
  if (!model) return <EmptyState title="Smile unavailable." hint={reason ? `${reason}.` : "No clean quoted smile for this expiry."} />;
  const axisLabel = axis === "strike" ? "Strike" : axis === "delta" ? "100 x (1 - call delta)" : `${axis === "forward" ? "Forward" : "Spot"} %`;
  return <Box flexDirection="column" width={width} height={height}>
    <Box height={1} flexDirection="row" gap={3} paddingX={1}>
      <Text fg={palette.lineColor}>Fitted smile</Text>
      <Text fg={colors.warning}>Clean quotes</Text>
      {model.overlays.filter((entry) => entry.id !== "Clean quotes").map((entry) => <Text key={entry.id} fg={entry.color}>{entry.id}</Text>)}
      <Text fg={colors.textDim}>{`IV % · ${axisLabel}`}</Text>
    </Box>
    <StaticChartSurface points={model.points} overlays={model.overlays} calendarSpaced width={width} height={Math.max(3, height - 1)}
      colors={palette} formatYAxisValue={(value) => `${formatFixed(value, 1)}%`}
      xAxisTicks={model.ticks} formatXAxisCursorValue={(ratio) => `${axisLabel} ${formatFixed(model.left + ratio * (model.right - model.left), 2)}`}
      focused={focused} />
  </Box>;
}

/** The legend's series and the axes' units on one row, with its padding and gaps. */
const TERM_LEGEND_UNITS_WIDTH = 2 + "ATM spot".length + "25d put".length + "25d call".length + "IV % · calendar days (log)".length + 3 * 3;

export function TermChart({ snapshot, axis, width, height, focused = false, events = [], historyFailed = false }: {
  snapshot: SurfaceSnapshot; axis: SurfaceAxis; width: number; height: number; focused?: boolean;
  /** The next scheduled FOMC and CPI read off the expiries either side of each. */
  events?: readonly SurfaceEventReading[];
  /** MDAY's moves on release days did not load. */
  historyFailed?: boolean;
}) {
  const colors = useThemeColors();
  const rows = surfaceTermRows(snapshot, axis);
  const atmLabel = surfaceTermAtmLabel(axis);
  if (!rows.length) return <EmptyState title="Term structure unavailable." hint={`No clean ${atmLabel} observations.`} />;
  // Log tenor spacing keeps daily front expiries readable next to LEAPS.
  const scale = (days: number) => Math.log(Math.max(days, 0.25));
  const first = scale(rows[0]!.days), last = scale(rows.at(-1)!.days);
  const dayLabel = (days: number, decimals = 0) => {
    const precision = decimals > 0 ? decimals : days < 10 ? 1 : 0;
    return `${days.toFixed(precision)}d`;
  };
  const cursorDayLabel = (ratio: number) => dayLabel(Math.exp(first + (last - first) * ratio));
  const termTicks = buildDistinctAxisTicks(first, last, (days, decimals) => dayLabel(days, decimals), {
    minDecimals: 0, maxDecimals: 2, valueAt: (ratio) => Math.exp(first + (last - first) * ratio),
  });
  const points = rows.map((row) => point(scale(row.days), row.atm * 100));
  const overlays: StaticChartOverlay[] = [
    { id: "25d put", color: colors.warning, points: rows.flatMap((row, index) => row.put25 == null ? [] : [{ index, value: row.put25 * 100 }]) },
    { id: "25d call", color: colors.negative, points: rows.flatMap((row, index) => row.call25 == null ? [] : [{ index, value: row.call25 * 100 }]) },
  ];
  // Each release sits on the calendar day it falls, counted back from the first expiry after it.
  const byExpiration = new Map(rows.map((expiry) => [expiry.expiration, expiry]));
  const xMarkers: StaticChartXMarker[] = events.flatMap((reading) => {
    const after = reading.after == null ? null : byExpiration.get(reading.after);
    if (!after || last <= first) return [];
    return reading.events.flatMap((event) => {
      const days = after.days - calendarDaysBetween(event.date, expiryDay(after.expiration));
      const ratio = (scale(days) - first) / (last - first);
      return ratio >= 0 && ratio <= 1 ? [{ id: event.kind, xRatio: ratio, label: MACRO_EVENT_LABELS[event.kind], color: colors.warning }] : [];
    });
  });
  const moveHeight = Math.min(7 + events.length, Math.max(2 + events.length, Math.floor(height / 4)));
  return <Box flexDirection="column" width={width} height={height}>
    <Box height={1} flexDirection="row" gap={3} paddingX={1}>
      <Text fg={colors.positive}>{atmLabel}</Text><Text fg={colors.warning}>25d put</Text><Text fg={colors.negative}>25d call</Text>
      {/* The axes' units give way first on a narrow pane: the y labels carry % and the x labels days. */}
      {width >= TERM_LEGEND_UNITS_WIDTH ? <Text fg={colors.textDim}>IV % · calendar days (log)</Text> : null}
    </Box>
    <StaticChartSurface points={points} overlays={overlays} calendarSpaced width={width} height={Math.max(3, height - moveHeight - 1)}
      colors={resolveChartPalette(colors)} formatYAxisValue={(value) => `${formatFixed(value, 1)}%`}
      xAxisTicks={termTicks}
      formatXAxisCursorValue={(ratio) => `${cursorDayLabel(ratio)} to expiry`} xMarkers={xMarkers} focused={focused} />
    {/* Takes what the chart's whole rows leave, so the list ends at the pane's edge on the desktop. */}
    <ScrollBox flexDirection="column" paddingX={1} height={moveHeight} flexGrow={1} scrollY focusable={false}>
      {events.map((reading) => <KeyValueRow key={reading.events.map((event) => event.kind).join("+")} label={surfaceReadingShortLabel(reading)} labelWidth={12}
        width={Math.max(1, width - 2)} color={colors.warning} value={surfaceEventSummary(reading, { historyFailed })} />)}
      {rows.map((row) => <KeyValueRow key={row.expiration}
        label={expiryLabel(row.expiration)} labelWidth={12} width={Math.max(1, width - 2)}
        value={`${formatPrice(row.straddle)} straddle / ${formatPrice(row.sigma)} 1-sigma (${formatPrice(row.sigmaPercent)}%)`} />)}
    </ScrollBox>
  </Box>;
}
