import { useMemo, useState } from "react";
import {
  Badge,
  Button,
  ColumnGrid,
  openUrl,
  resolveChartPalette,
  SectionHeading,
  StatGrid,
  StaticChartSurface,
  type ColumnGridCell,
  type ColumnGridColumn,
  type ProjectedChartPoint,
  type StaticChartOverlay,
  type StatItem,
} from "../../../../components";
import { CompanyBadge, normalizeBadgeSymbol } from "../../../../components/company-badge";
import { quoteBlockStyle, terminalAccentTint } from "../../../../components/ui/quote";
import { useThemeColors } from "../../../../theme/theme-context";
import { Box, Span, Text, TextAttributes, useUiCapabilities } from "../../../../ui";
import type { ASKGTurnArtifacts } from "./model";
import { artifactUrlDestination } from "./artifacts";
import type {
  ASKGArtifactChart,
  ASKGArtifactExcerptItem,
  ASKGArtifactTable,
} from "./protocol";

const MAX_CHARTS = 4;
const MAX_TABLES = 3;
const COLLAPSED_TABLE_ROWS = 8;
const COLLAPSED_EXCERPT_CHARS = 340;
const ISO_DAY_RE = /^(\d{4}-\d{2}-\d{2})/;
const ISO_MONTH_RE = /^(\d{4}-\d{2})$/;

function parseArtifactDate(raw: string): Date | null {
  const trimmed = raw.trim();
  const dayMatch = ISO_DAY_RE.exec(trimmed);
  if (dayMatch) {
    const ms = Date.parse(`${dayMatch[1]}T00:00:00Z`);
    return Number.isFinite(ms) ? new Date(ms) : null;
  }
  const monthMatch = ISO_MONTH_RE.exec(trimmed);
  if (monthMatch) {
    const ms = Date.parse(`${monthMatch[1]}-01T00:00:00Z`);
    return Number.isFinite(ms) ? new Date(ms) : null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? new Date(parsed) : null;
}

function formatCompact(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `${(value / 1_000).toFixed(1)}k`;
  if (Number.isInteger(value)) return value.toLocaleString("en-US");
  return value.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

function stripTags(raw: string): string {
  return raw.replace(/<[^>]+>/g, "");
}

function renderHighlightedSegments(raw: string, highlightColor: string) {
  const parts = raw.split(/(<mark>[\s\S]*?<\/mark>)/gi);
  return parts.map((part, index) => {
    if (!part) return null;
    const match = /^<mark>([\s\S]*?)<\/mark>$/i.exec(part);
    if (match) {
      const inner = stripTags(match[1] ?? "").trim();
      if (!inner) return null;
      return (
        <Span key={index} fg={highlightColor} attributes={TextAttributes.BOLD}>
          {inner}
        </Span>
      );
    }
    const clean = stripTags(part);
    return clean ? <Span key={index}>{clean}</Span> : null;
  });
}

function ArtifactChartCard({
  chart,
  width,
}: {
  chart: ASKGArtifactChart;
  width: number;
}) {
  const colors = useThemeColors();
  const palette = useMemo(() => resolveChartPalette(colors, "positive"), [colors]);
  const overlayColors = useMemo(
    () => [colors.borderFocused, colors.warning, colors.negative, colors.textBright],
    [colors],
  );

  const built = useMemo(() => {
    const validSeries = chart.series
      .map((s) => ({
        label: s.label,
        unit: s.unit ?? chart.unit ?? "",
        points: s.points
          .map((p) => {
            const date = parseArtifactDate(p.x);
            return date && p.y !== null && Number.isFinite(p.y)
              ? { x: p.x, date, y: p.y }
              : null;
          })
          .filter((p): p is { x: string; date: Date; y: number } => p !== null)
          .sort((a, b) => a.date.getTime() - b.date.getTime()),
      }))
      .filter((s) => s.points.length >= 2);

    const primary = validSeries[0];
    if (!primary) return null;

    const points: ProjectedChartPoint[] = primary.points.map((pt, index) => ({
      index,
      date: pt.date,
      open: pt.y,
      high: pt.y,
      low: pt.y,
      close: pt.y,
      volume: 0,
    }));

    const indexByDate = new Map<string, number>();
    for (let i = 0; i < primary.points.length; i += 1) {
      indexByDate.set(primary.points[i]!.date.toISOString().slice(0, 10), i);
    }

    const overlays: StaticChartOverlay[] = validSeries.slice(1, 5).flatMap((series, idx) => {
      const mapped = series.points.flatMap((pt) => {
        const key = pt.date.toISOString().slice(0, 10);
        const aligned = indexByDate.get(key);
        return aligned !== undefined ? [{ index: aligned, value: pt.y }] : [];
      });
      if (mapped.length < 2) return [];
      return [{
        id: `${chart.id}-ov-${idx}`,
        color: overlayColors[idx % overlayColors.length]!,
        style: "line",
        points: mapped,
      }];
    });

    const legend = validSeries.slice(0, 5).map((series, idx) => {
      const latest = series.points[series.points.length - 1]!;
      return {
        label: series.label,
        color: idx === 0 ? palette.lineColor : overlayColors[(idx - 1) % overlayColors.length]!,
        latestText: `${formatCompact(latest.y)}${series.unit ? ` ${series.unit}` : ""}`,
      };
    });

    return { points, overlays, legend };
  }, [chart, overlayColors, palette.lineColor]);

  if (!built) return null;
  const chartWidth = Math.max(36, width - 2);

  const chartHeading = chart.subtitle || chart.unit
    ? `${chart.title} (${chart.subtitle ?? chart.unit})`
    : chart.title;

  return (
    <Box flexDirection="column" paddingTop={1} gap={0} data-gloom-role="askg-artifact-chart">
      <SectionHeading title={chartHeading} />
      <Box flexDirection="row" flexWrap="wrap" gap={2} paddingBottom={0}>
        {built.legend.map((item, idx) => (
          <Box key={idx} flexDirection="row" gap={1}>
            <Text fg={item.color} attributes={TextAttributes.BOLD}>●</Text>
            <Text fg={colors.textDim}>{item.label}</Text>
            <Text fg={colors.textBright} attributes={TextAttributes.BOLD}>{item.latestText}</Text>
          </Box>
        ))}
      </Box>
      <StaticChartSurface
        points={built.points}
        overlays={built.overlays}
        width={chartWidth}
        height={10}
        mode="line"
        colors={palette}
        showTimeAxis
        yAxisLabel={chart.unit ?? undefined}
        formatYAxisValue={(val) => formatCompact(val)}
      />
    </Box>
  );
}

const TICKER_COLUMN_RE = /^(ticker|symbol|code|stock|company)$/i;

function ArtifactTableCard({
  table,
  width,
  openTicker,
}: {
  table: ASKGArtifactTable;
  width: number;
  openTicker: (symbol: string) => void;
}) {
  const colors = useThemeColors();
  const [expanded, setExpanded] = useState(false);

  const visibleRows = expanded ? table.rows : table.rows.slice(0, COLLAPSED_TABLE_ROWS);
  const tickerKey = useMemo(
    () => table.columns.find((col) => /^(ticker|symbol|code)$/i.test(col.key))?.key ?? null,
    [table.columns],
  );
  const nameKey = useMemo(
    () => table.columns.find((col) => /^(company|companyName|entity|name)$/i.test(col.key))?.key ?? null,
    [table.columns],
  );

  const colCount = Math.min(table.columns.length, 6);
  const shownCols = useMemo(() => table.columns.slice(0, colCount), [table.columns, colCount]);
  const gridWidth = Math.max(36, width);
  const gridColumns: ColumnGridColumn[] = useMemo(() => {
    const perCol = Math.max(10, Math.floor((gridWidth - Math.max(0, shownCols.length - 1) * 2) / Math.max(1, shownCols.length)));
    return shownCols.map((col, idx) => ({
      width: idx === 0 ? Math.max(14, perCol) : perCol,
      growFrom: idx === 0 ? 12 : undefined,
      align: col.align ?? "left",
      gapBefore: idx === 0 ? 0 : 2,
    }));
  }, [gridWidth, shownCols]);

  const gridRows: ColumnGridCell[][] = useMemo(() => {
    const headerRow: ColumnGridCell[] = shownCols.map((col) => ({
      text: col.label.toUpperCase(),
      color: colors.textMuted,
      attributes: TextAttributes.BOLD,
    }));
    const dataRows: ColumnGridCell[][] = visibleRows.map((row) => shownCols.map((col) => {
      const raw = row[col.key];
      const text = raw === null || raw === undefined ? "-" : typeof raw === "number" ? formatCompact(raw) : String(raw);
      if (TICKER_COLUMN_RE.test(col.key)) {
        const rawTicker = tickerKey ? row[tickerKey] : col.key === "ticker" || col.key === "symbol" ? raw : null;
        const sym = typeof rawTicker === "string" ? normalizeBadgeSymbol(rawTicker) : null;
        const companyName = col.key === nameKey && typeof raw === "string" ? raw : undefined;
        if (sym) {
          return {
            content: <CompanyBadge symbol={sym} name={companyName} onOpen={openTicker} />,
          };
        }
      }
      return { text, color: colors.text };
    }));
    return [headerRow, ...dataRows];
  }, [colors.text, colors.textMuted, nameKey, openTicker, shownCols, tickerKey, visibleRows]);

  if (table.rows.length === 0 || shownCols.length === 0) return null;

  return (
    <Box flexDirection="column" paddingTop={1} data-gloom-role="askg-artifact-table">
      <SectionHeading title={table.title} />
      <ColumnGrid
        columns={gridColumns}
        rows={gridRows}
        width={gridWidth}
        role="askg-artifact-table-grid"
        header
      />
      {table.rows.length > COLLAPSED_TABLE_ROWS ? (
        <Box flexDirection="row" paddingTop={0}>
          <Button
            label={expanded ? "Show fewer rows" : `Show all ${table.rows.length} rows`}
            variant="ghost"
            compact
            onPress={() => setExpanded((prev) => !prev)}
          />
        </Box>
      ) : null}
    </Box>
  );
}

function ArtifactExcerptCard({
  item,
  width,
  openTicker,
}: {
  item: ASKGArtifactExcerptItem;
  width: number;
  openTicker: (symbol: string) => void;
}) {
  const colors = useThemeColors();
  const desktop = useUiCapabilities().nativePaneChrome === true;
  const [expanded, setExpanded] = useState(false);

  const plainLength = stripTags(item.excerpt).length;
  const isLong = plainLength > COLLAPSED_EXCERPT_CHARS;
  const shownText = isLong && !expanded
    ? `${item.excerpt.slice(0, COLLAPSED_EXCERPT_CHARS)}...`
    : item.excerpt;
  const dayText = item.date ? item.date.slice(0, 10) : null;
  const destination = artifactUrlDestination(item.url);

  return (
    <Box
      flexDirection="column"
      gap={0}
      data-gloom-role="askg-artifact-excerpt"
      style={desktop ? quoteBlockStyle() : undefined}
      border={desktop ? undefined : ["left"]}
      borderStyle={desktop ? undefined : "heavy"}
      borderColor={desktop ? undefined : colors.borderFocused}
      backgroundColor={desktop ? undefined : terminalAccentTint(colors)}
      paddingLeft={desktop ? undefined : 1}
      paddingRight={desktop ? undefined : 1}
    >
      <Box flexDirection="row" flexWrap="wrap" alignItems="center" justifyContent="space-between" gap={1}>
        <Box flexDirection="row" flexWrap="wrap" alignItems="center" gap={1}>
          {item.ticker || item.companyName ? (
            <CompanyBadge
              symbol={item.ticker}
              name={item.companyName}
              onOpen={openTicker}
            />
          ) : null}
          {item.docType ? <Badge label={item.docType} variant="subtle" /> : null}
        </Box>
        <Box flexDirection="row" alignItems="center" gap={2}>
          {dayText ? <Text fg={colors.textMuted}>{dayText}</Text> : null}
          {destination ? (
            <Button
              label={destination.hostname}
              variant="ghost"
              compact
              onPress={() => openUrl(destination.url)}
            />
          ) : null}
        </Box>
      </Box>
      {item.title ? (
        <Text fg={colors.textBright} attributes={TextAttributes.BOLD} wrapText wrapMode="word" width={desktop ? "100%" : Math.max(20, width - 3)}>
          {item.title}
        </Text>
      ) : null}
      <Text fg={colors.text} wrapText wrapMode="word" width={desktop ? "100%" : Math.max(20, width - 3)}>
        {renderHighlightedSegments(shownText, colors.warning)}
      </Text>
      {isLong ? (
        <Box flexDirection="row">
          <Button
            label={expanded ? "Collapse quote" : "Read full quote"}
            variant="ghost"
            compact
            onPress={() => setExpanded((prev) => !prev)}
          />
        </Box>
      ) : null}
    </Box>
  );
}

export function AnswerArtifacts({
  artifacts,
  width,
  openTicker,
}: {
  artifacts: ASKGTurnArtifacts;
  width: number;
  openTicker: (symbol: string) => void;
}) {
  const kpiItems: StatItem[] = useMemo(
    () => artifacts.kpis.slice(0, 6).map((kpi) => ({
      id: kpi.id,
      label: kpi.label,
      value: kpi.value,
      detail: kpi.delta ?? undefined,
      tone: kpi.tone === "pos" ? "positive" : kpi.tone === "neg" ? "negative" : "neutral",
    })),
    [artifacts.kpis],
  );

  const charts = artifacts.charts.slice(0, MAX_CHARTS);
  const tables = artifacts.tables.slice(0, MAX_TABLES);
  const excerptItems = useMemo(
    () => artifacts.excerpts.flatMap((group) => group.items).slice(0, 6),
    [artifacts.excerpts],
  );

  if (kpiItems.length === 0 && charts.length === 0 && tables.length === 0 && excerptItems.length === 0) {
    return null;
  }

  return (
    <Box flexDirection="column" paddingTop={1} gap={1} data-gloom-role="askg-artifacts">
      {kpiItems.length > 0 ? (
        <StatGrid items={kpiItems} width={Math.max(36, width)} />
      ) : null}
      {charts.map((chart) => (
        <ArtifactChartCard key={chart.id} chart={chart} width={width} />
      ))}
      {tables.map((table) => (
        <ArtifactTableCard key={table.id} table={table} width={width} openTicker={openTicker} />
      ))}
      {excerptItems.length > 0 ? (
        <Box flexDirection="column" gap={1} paddingTop={1}>
          <SectionHeading title="Quoted sources" />
          {excerptItems.map((item) => (
            <ArtifactExcerptCard key={item.id} item={item} width={width} openTicker={openTicker} />
          ))}
        </Box>
      ) : null}
    </Box>
  );
}
