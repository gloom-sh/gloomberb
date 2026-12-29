import { useMemo, useRef, useState, type ReactNode } from "react";
import {
  Badge,
  Button,
  ColumnGrid,
  openUrl,
  RatioBar,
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
import { Box, Span, Text, TextAttributes, useUiCapabilities, type BoxRenderable } from "../../../../ui";
import { useMeasuredCells } from "../../../../ui/measured-cells";
import { displayWidth } from "../../../../utils/format";
import { ANSWER_BLOCK_INSET_CELLS, AnswerBlock, AnswerKpiTiles } from "./answer-block";
import { ASK_DATA_FACE, ASK_PROSE_STYLE, useAskFullView } from "./full-view-layout";
import type { ASKGTurnArtifacts } from "./model";
import type { ASKGAnswerSegment } from "./placed-blocks";
import { artifactUrlDestination } from "./artifacts";
import type {
  ASKGArtifactChart,
  ASKGArtifactExcerptItem,
  ASKGArtifactKpi,
  ASKGArtifactTable,
} from "./protocol";

const MAX_CHARTS = 4;
const MAX_TABLES = 3;
const COLLAPSED_TABLE_ROWS = 8;
const COLLAPSED_EXCERPT_CHARS = 340;
/** Desktop and web: a quote folds to about two lines of the column, and a group of more than three to its first two. */
const FOLDED_EXCERPT_CHARS = 230;
const FOLD_EXCERPTS_OVER = 3;
const FOLDED_EXCERPTS = 2;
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

const CURRENCY_UNIT_RE = /^([$€£¥])\s*(.*)$/;

/** A value with its unit the way it is read: `$131M`, `46.2%`, `1.2M shares`. */
function withUnit(value: number, unit: string): string {
  const text = formatCompact(value);
  if (!unit) return text;
  if (unit === "%") return `${text}%`;
  const currency = CURRENCY_UNIT_RE.exec(unit);
  if (currency) return `${value < 0 ? "-" : ""}${currency[1]}${formatCompact(Math.abs(value))}${currency[2]}`;
  return `${text} ${unit}`;
}

function stripTags(raw: string): string {
  return raw.replace(/<[^>]+>/g, "");
}

/**
 * Desktop and web: a span inside a wrapped line. A span is laid out as a box
 * of its own unless told otherwise, and a box does not break: a quote ran off
 * its card's edge, and a marked phrase dropped onto a line of its own.
 */
const INLINE_WRAP_STYLE = { display: "inline", whiteSpace: "pre-wrap", overflowWrap: "anywhere", minWidth: 0 } as const;

const MARK_RE = /(<mark>[\s\S]*?<\/mark>)/gi;

/** A quote as its plain parts and its marked ones, tags gone. */
function excerptParts(raw: string): Array<{ text: string; marked: boolean }> {
  const parts: Array<{ text: string; marked: boolean }> = [];
  for (const part of raw.split(MARK_RE)) {
    if (!part) continue;
    const match = /^<mark>([\s\S]*?)<\/mark>$/i.exec(part);
    const text = match ? stripTags(match[1] ?? "").trim() : stripTags(part);
    if (text) parts.push({ text, marked: !!match });
  }
  return parts;
}

/** The parts of a quote up to `budget` characters, cut at a word and never inside a marked phrase's tags. */
function foldedParts(parts: ReadonlyArray<{ text: string; marked: boolean }>, budget: number): Array<{ text: string; marked: boolean }> {
  const kept: Array<{ text: string; marked: boolean }> = [];
  let room = budget;
  for (const part of parts) {
    if (part.text.length <= room) {
      kept.push(part);
      room -= part.text.length;
      continue;
    }
    const cut = part.text.slice(0, room);
    const atWord = cut.lastIndexOf(" ");
    const text = (atWord > room / 2 ? cut.slice(0, atWord) : cut).trimEnd();
    if (text) kept.push({ text, marked: part.marked });
    break;
  }
  return kept;
}

function renderHighlightedSegments(raw: string, highlightColor: string) {
  return excerptParts(raw).map((part, index) => (part.marked ? (
    <Span key={index} fg={highlightColor} attributes={TextAttributes.BOLD}>
      {part.text}
    </Span>
  ) : <Span key={index}>{part.text}</Span>));
}

/**
 * The cells an answer's blocks have to draw in. The terminal lays a block out
 * in the columns it is given. The desktop's reading column is counted in
 * characters of its type, which are narrower than a cell, so the column
 * itself is measured, on a rule that holds no height, and a chart or a table
 * drawn for a count of cells ends where the text beside it does.
 */
export function useBlockColumn(width: number): { rule: ReactNode; width: number } {
  const { nativePaneChrome } = useUiCapabilities();
  const ruleRef = useRef<BoxRenderable | null>(null);
  const measured = useMeasuredCells(ruleRef, { width, height: 0 });
  return {
    rule: nativePaneChrome ? <Box ref={ruleRef} height={0} flexShrink={0} /> : null,
    width: nativePaneChrome ? Math.max(1, Math.floor(Math.min(width, measured.width))) : width,
  };
}

/** A chart's series with the points that can be drawn, in the order sent. */
function drawableSeries(chart: ASKGArtifactChart) {
  return chart.series
    .map((series) => ({
      label: series.label,
      unit: series.unit ?? chart.unit ?? "",
      points: series.points.filter((point): point is { x: string; y: number } => (
        point.y !== null && Number.isFinite(point.y)
      )),
    }))
    .filter((series) => series.points.length > 0);
}

/**
 * What a chart or a table is drawn in. The desktop and the web set it in the
 * frame of a pane, under a pane's header (answer-block.tsx); the terminal
 * draws it under a heading.
 */
function BlockShell({
  title,
  meta,
  role,
  width,
  children,
}: {
  title: string;
  /** What the block is counted in: on the desktop at the header's right end, in the terminal after the title. */
  meta?: string | null;
  role: string;
  width: number;
  children: ReactNode;
}) {
  const { nativePaneChrome } = useUiCapabilities();
  if (nativePaneChrome) return <AnswerBlock title={title} meta={meta} role={role} width={width}>{children}</AnswerBlock>;
  return (
    <Box flexDirection="column" paddingTop={1} gap={0} data-gloom-role={role}>
      <SectionHeading title={meta ? `${title} (${meta})` : title} />
      {children}
    </Box>
  );
}

/** The cells a block's own drawing has inside its shell. */
function useShellWidth(width: number): number {
  const { nativePaneChrome } = useUiCapabilities();
  return nativePaneChrome ? Math.max(1, width - ANSWER_BLOCK_INSET_CELLS) : width;
}

const LABEL_AXIS_TICKS = 5;

/** Up to five of a line's labels, the first and the last among them, for the axis under it. */
function axisLabels(labels: readonly string[]): string[] {
  if (labels.length <= LABEL_AXIS_TICKS) return [...labels];
  return Array.from({ length: LABEL_AXIS_TICKS }, (_, tick) => (
    labels[Math.round((tick * (labels.length - 1)) / (LABEL_AXIS_TICKS - 1))]!
  ));
}

/**
 * A line chart: over time when every x is a date, and otherwise through its
 * labels in the order sent (quarters, fiscal years), evenly spaced.
 */
function ArtifactLineChart({ chart, width }: { chart: ASKGArtifactChart; width: number }) {
  const colors = useThemeColors();
  const { nativePaneChrome } = useUiCapabilities();
  const inner = useShellWidth(width);
  const palette = useMemo(() => resolveChartPalette(colors), [colors]);
  const overlayColors = useMemo(
    () => [colors.borderFocused, colors.warning, colors.negative, colors.textBright],
    [colors],
  );

  const built = useMemo(() => {
    const all = drawableSeries(chart);
    const dated = all.length > 0 && all.every((series) => series.points.every((point) => ISO_DAY_RE.test(point.x) || ISO_MONTH_RE.test(point.x)));
    const validSeries = all
      .map((series) => ({
        ...series,
        points: dated
          ? series.points
            .flatMap((point) => {
              const date = parseArtifactDate(point.x);
              return date ? [{ ...point, date }] : [];
            })
            .sort((a, b) => a.date.getTime() - b.date.getTime())
          // A label has no date: each takes the next day, which only orders the points.
          : series.points.map((point, index) => ({ ...point, date: new Date(Date.UTC(2000, 0, 1 + index)) })),
      }))
      .filter((series) => series.points.length >= 2);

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

    // Other series join the first where they share its x: the same day, or the same label.
    const keyOf = (point: { x: string; date: Date }) => (dated ? point.date.toISOString().slice(0, 10) : point.x);
    const indexByKey = new Map(primary.points.map((point, index) => [keyOf(point), index]));

    const overlays: StaticChartOverlay[] = validSeries.slice(1, 5).flatMap((series, idx) => {
      const mapped = series.points.flatMap((pt) => {
        const aligned = indexByKey.get(keyOf(pt));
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
        latestText: withUnit(latest.y, series.unit),
      };
    });

    return { points, overlays, legend, labels: dated ? null : axisLabels(primary.points.map((point) => point.x)) };
  }, [chart, overlayColors, palette.lineColor]);

  if (!built) return null;
  // The desktop gives the column it measured, less the frame; the terminal's is the pane's, less its inset.
  const chartWidth = nativePaneChrome ? Math.max(24, inner) : Math.max(36, width - 2);

  return (
    <BlockShell title={chart.title} meta={chart.subtitle ?? chart.unit} role="askg-artifact-chart" width={width}>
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
        showTimeAxis={built.labels === null}
        xAxisLabels={built.labels ?? undefined}
        yAxisLabel={chart.unit ?? undefined}
        formatYAxisValue={(val) => formatCompact(val)}
      />
    </BlockShell>
  );
}

const MAX_BAR_ROWS = 24;
const BAR_LABEL_MAX = 22;
const BAR_VALUE_WIDTH = 10;
const BAR_GAP = 2;

/**
 * A bar chart: one row per label with a bar as long as its value against the
 * largest, and the value beside it. Several series give each label a row per
 * series, in the series' colour; a value below zero takes the market's down colour,
 * so a fourth series is in its up colour and never looks like one.
 */
function ArtifactBarChart({ chart, width }: { chart: ASKGArtifactChart; width: number }) {
  const colors = useThemeColors();
  const inner = useShellWidth(width);
  const seriesColors = useMemo(
    () => [colors.borderFocused, colors.warning, colors.textBright, colors.marketUp],
    [colors],
  );
  const built = useMemo(() => {
    const series = drawableSeries(chart).slice(0, 4);
    if (series.length === 0) return null;
    const labels: string[] = [];
    for (const entry of series) {
      for (const point of entry.points) {
        if (!labels.includes(point.x)) labels.push(point.x);
      }
    }
    const shown = labels.slice(0, MAX_BAR_ROWS);
    const values = series.map((entry) => new Map(entry.points.map((point) => [point.x, point.y])));
    const largest = Math.max(...series.flatMap((entry) => entry.points.map((point) => Math.abs(point.y))), 0);
    return { series, labels: shown, values, largest, more: labels.length - shown.length };
  }, [chart]);

  if (!built) return null;
  const several = built.series.length > 1;
  const labelWidth = Math.min(BAR_LABEL_MAX, Math.max(4, ...built.labels.map((label) => label.length)));
  // The bar takes what the label, the value and the two gaps between them leave.
  const barWidth = Math.max(8, Math.min(48, inner - labelWidth - BAR_VALUE_WIDTH - 2 * BAR_GAP));

  return (
    <BlockShell title={chart.title} meta={chart.subtitle ?? chart.unit} role="askg-artifact-bars" width={width}>
      {several ? (
        <Box flexDirection="row" flexWrap="wrap" gap={2}>
          {built.series.map((entry, index) => (
            <Box key={index} flexDirection="row" gap={1}>
              <Text fg={seriesColors[index % seriesColors.length]!} attributes={TextAttributes.BOLD}>●</Text>
              <Text fg={colors.textDim}>{entry.label}</Text>
            </Box>
          ))}
        </Box>
      ) : null}
      {built.labels.map((label) => built.series.map((entry, index) => {
        const value = built.values[index]!.get(label);
        if (value === undefined) return null;
        const color = value < 0 ? colors.marketDown : several ? seriesColors[index % seriesColors.length]! : colors.borderFocused;
        return (
          <Box key={`${label}:${index}`} flexDirection="row" gap={BAR_GAP} height={1}>
            <Box width={labelWidth} flexShrink={0}>
              <Text fg={index === 0 ? colors.text : colors.textDim} wrapMode="none" truncate>{index === 0 ? label : ""}</Text>
            </Box>
            <RatioBar ratio={built.largest > 0 ? Math.abs(value) / built.largest : 0} width={barWidth} color={color} resolution="eighth" track />
            <Box width={BAR_VALUE_WIDTH} flexShrink={0}>
              <Text fg={colors.textBright} wrapMode="none" truncate>{withUnit(value, entry.unit)}</Text>
            </Box>
          </Box>
        );
      }))}
      {built.more > 0 ? <Text fg={colors.textDim}>{`${built.more} more not shown`}</Text> : null}
    </BlockShell>
  );
}

function ArtifactChartCard({ chart, width }: { chart: ASKGArtifactChart; width: number }) {
  return chart.kind === "bar"
    ? <ArtifactBarChart chart={chart} width={width} />
    : <ArtifactLineChart chart={chart} width={width} />;
}

const TICKER_COLUMN_RE = /^(ticker|symbol|code|stock|company)$/i;
const TABLE_COLUMN_GAP = 2;
const TABLE_COLUMN_MIN = 6;
/** Room a company's badge takes beside its text. */
const BADGE_CHROME_WIDTH = 3;

/**
 * The columns of a table, each as wide as the longest text it holds. Where
 * they are together too wide for the room, the widest gives way first, a
 * character at a time, and none below its floor: a column of figures keeps
 * every digit, so its header is cut before a value is.
 */
function tableColumnWidths(columns: ReadonlyArray<{ natural: number; floor: number }>, width: number): number[] {
  const widths = columns.map((column) => Math.max(column.floor, column.natural));
  let over = widths.reduce((sum, cellsWide) => sum + cellsWide, 0) + Math.max(0, widths.length - 1) * TABLE_COLUMN_GAP - width;
  while (over > 0) {
    let widest = -1;
    for (let index = 0; index < widths.length; index++) {
      if (widths[index]! > columns[index]!.floor && (widest < 0 || widths[index]! > widths[widest]!)) widest = index;
    }
    if (widest < 0) break;
    widths[widest] = widths[widest]! - 1;
    over -= 1;
  }
  return widths;
}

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
  const { nativePaneChrome } = useUiCapabilities();
  const inner = useShellWidth(width);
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
  const gridWidth = Math.max(24, inner);

  const cells = useMemo(() => visibleRows.map((row) => shownCols.map((col) => {
    const raw = row[col.key];
    const text = raw === null || raw === undefined ? "-" : typeof raw === "number" ? formatCompact(raw) : String(raw);
    if (TICKER_COLUMN_RE.test(col.key)) {
      const rawTicker = tickerKey ? row[tickerKey] : col.key === "ticker" || col.key === "symbol" ? raw : null;
      const symbol = typeof rawTicker === "string" ? normalizeBadgeSymbol(rawTicker) : null;
      if (symbol) return { text, symbol, name: col.key === nameKey && typeof raw === "string" ? raw : undefined };
    }
    return { text };
  })), [nameKey, shownCols, tickerKey, visibleRows]);

  const gridColumns: ColumnGridColumn[] = useMemo(() => {
    const widths = tableColumnWidths(
      shownCols.map((col, index) => {
        const widest = Math.max(0, ...cells.map((row) => displayWidth(row[index]!.text) + ("symbol" in row[index]! ? BADGE_CHROME_WIDTH : 0)));
        return {
          natural: Math.max(displayWidth(col.label), widest),
          floor: col.align === "right" ? Math.max(TABLE_COLUMN_MIN, widest) : TABLE_COLUMN_MIN,
        };
      }),
      gridWidth,
    );
    const rest = widths.slice(1).reduce((sum, cellsWide) => sum + cellsWide + TABLE_COLUMN_GAP, 0);
    return shownCols.map((col, index) => ({
      // The first column takes what the others leave.
      width: index === 0 ? Math.max(widths[0]!, gridWidth - rest) : widths[index]!,
      growFrom: index === 0 ? widths[0]! : undefined,
      align: col.align ?? "left",
      gapBefore: index === 0 ? 0 : TABLE_COLUMN_GAP,
    }));
  }, [cells, gridWidth, shownCols]);

  const gridRows: ColumnGridCell[][] = useMemo(() => {
    const headerRow: ColumnGridCell[] = shownCols.map((col) => ({
      text: col.label.toUpperCase(),
      color: colors.textMuted,
      attributes: TextAttributes.BOLD,
    }));
    const dataRows: ColumnGridCell[][] = cells.map((row) => row.map((cell) => (
      "symbol" in cell && cell.symbol
        ? { content: <CompanyBadge symbol={cell.symbol} name={cell.name} onOpen={openTicker} /> }
        : { text: cell.text, color: colors.text }
    )));
    return [headerRow, ...dataRows];
  }, [cells, colors.text, colors.textMuted, openTicker, shownCols]);

  if (table.rows.length === 0 || shownCols.length === 0) return null;

  return (
    <BlockShell
      title={table.title}
      // A count of rows says how much there is to read; the terminal's heading stays the title alone.
      meta={nativePaneChrome ? `${table.rows.length} ${table.rows.length === 1 ? "row" : "rows"}` : null}
      role="askg-artifact-table"
      width={width}
    >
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
    </BlockShell>
  );
}

/** Terminal: one quoted passage, a heavy rule down its first column. */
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
  const [expanded, setExpanded] = useState(false);

  const plainLength = stripTags(item.excerpt).length;
  const isLong = plainLength > COLLAPSED_EXCERPT_CHARS;
  const shownText = isLong && !expanded
    ? `${item.excerpt.slice(0, COLLAPSED_EXCERPT_CHARS)}...`
    : item.excerpt;
  const dayText = item.date ? item.date.slice(0, 10) : null;
  const destination = artifactUrlDestination(item.url);
  const textWidth = Math.max(20, width - 3);

  return (
    <Box
      flexDirection="column"
      gap={0}
      data-gloom-role="askg-artifact-excerpt"
      border={["left"]}
      borderStyle="heavy"
      borderColor={colors.borderFocused}
      backgroundColor={terminalAccentTint(colors)}
      paddingLeft={1}
      paddingRight={1}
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
        <Text fg={colors.textBright} attributes={TextAttributes.BOLD} wrapText wrapMode="word" width={textWidth}>
          {item.title}
        </Text>
      ) : null}
      <Text fg={colors.text} wrapText wrapMode="word" width={textWidth}>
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

// Desktop and web: quoted passages as one block, a quote's rule down its left edge and a hairline between the passages.
const EXCERPTS_STYLE = { ...quoteBlockStyle(), padding: 0, minWidth: 0 } as const;
const EXCERPT_ROW_STYLE = { padding: "var(--gloom-space-sm) var(--gloom-space-md)", gap: "var(--gloom-space-xs)", boxSizing: "border-box", minWidth: 0 } as const;
const EXCERPT_RULE_STYLE = { borderTop: "1px solid var(--gloom-hairline)" } as const;
const EXCERPT_FOOT_STYLE = { ...EXCERPT_RULE_STYLE, padding: "var(--gloom-space-xs) var(--gloom-space-md)", boxSizing: "border-box" } as const;
/** What a passage says, in the type of the prose it bears out; its source, kind and day stay in the app's face over it. */
const EXCERPT_TEXT_STYLE = { display: "block", minWidth: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.5 } as const;

function hostLabel(hostname: string): string {
  return hostname.replace(/^www\./, "");
}

/** Desktop and web: one quoted passage in the block: where it is from, its title, then what it says. */
function ExcerptRow({
  item,
  first,
  openTicker,
}: {
  item: ASKGArtifactExcerptItem;
  first: boolean;
  openTicker: (symbol: string) => void;
}) {
  const colors = useThemeColors();
  const fullView = useAskFullView();
  const [expanded, setExpanded] = useState(false);
  const parts = useMemo(() => excerptParts(item.excerpt), [item.excerpt]);
  const length = parts.reduce((sum, part) => sum + part.text.length, 0);
  // A quote a few words over the fold is shown whole rather than cut for them.
  const isLong = length > FOLDED_EXCERPT_CHARS + 40;
  const shown = isLong && !expanded ? foldedParts(parts, FOLDED_EXCERPT_CHARS) : parts;
  const dayText = item.date ? item.date.slice(0, 10) : null;
  const destination = artifactUrlDestination(item.url);
  const textStyle = fullView ? { ...ASK_PROSE_STYLE, ...EXCERPT_TEXT_STYLE } : EXCERPT_TEXT_STYLE;
  return (
    <Box
      flexDirection="column"
      flexShrink={0}
      data-gloom-role="askg-artifact-excerpt"
      style={first ? EXCERPT_ROW_STYLE : { ...EXCERPT_ROW_STYLE, ...EXCERPT_RULE_STYLE }}
    >
      <Box flexDirection="row" flexWrap="wrap" alignItems="center" justifyContent="space-between" gap={1} style={ASK_DATA_FACE}>
        <Box flexDirection="row" flexWrap="wrap" alignItems="center" gap={1} minWidth={0}>
          {item.ticker || item.companyName ? (
            <CompanyBadge symbol={item.ticker} name={item.companyName} onOpen={openTicker} />
          ) : null}
          {item.docType ? <Badge label={item.docType} variant="subtle" /> : null}
          {dayText ? <Text fg={colors.textMuted}>{dayText}</Text> : null}
        </Box>
        {destination ? (
          <Button label={hostLabel(destination.hostname)} variant="ghost" compact onPress={() => openUrl(destination.url)} />
        ) : null}
      </Box>
      {item.title ? (
        <Text fg={colors.textBright} attributes={TextAttributes.BOLD} wrapText wrapMode="word" style={textStyle}>
          {item.title}
        </Text>
      ) : null}
      <Text fg={colors.textDim} wrapText wrapMode="word" style={textStyle}>
        {shown.map((part, index) => (
          <Span
            key={index}
            fg={part.marked ? colors.warning : undefined}
            attributes={part.marked ? TextAttributes.BOLD : undefined}
            wrapText
            wrapMode="word"
            style={INLINE_WRAP_STYLE}
          >
            {part.text}
          </Span>
        ))}
        {isLong && !expanded ? "\u2026" : null}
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

/**
 * The passages an answer quotes. The desktop and the web set them as one
 * block that folds past three to its first two; the terminal keeps a card each.
 */
function Excerpts({
  items,
  width,
  openTicker,
}: {
  items: readonly ASKGArtifactExcerptItem[];
  width: number;
  openTicker: (symbol: string) => void;
}) {
  const colors = useThemeColors();
  const desktop = useUiCapabilities().nativePaneChrome === true;
  const [all, setAll] = useState(false);
  if (!desktop) {
    return <>{items.map((item) => <ArtifactExcerptCard key={item.id} item={item} width={width} openTicker={openTicker} />)}</>;
  }
  const folds = items.length > FOLD_EXCERPTS_OVER;
  const shown = folds && !all ? items.slice(0, FOLDED_EXCERPTS) : items;
  return (
    <Box flexDirection="column" flexShrink={0} data-gloom-role="askg-excerpts" style={EXCERPTS_STYLE}>
      {shown.map((item, index) => <ExcerptRow key={item.id} item={item} first={index === 0} openTicker={openTicker} />)}
      {folds ? (
        <Box flexDirection="row" alignItems="center" justifyContent="space-between" style={EXCERPT_FOOT_STYLE}>
          <Button
            label={all ? "Show fewer" : `Show ${items.length - FOLDED_EXCERPTS} more`}
            variant="ghost"
            compact
            onPress={() => setAll((previous) => !previous)}
          />
          <Text fg={colors.textMuted} selectable={false}>{`${items.length} quotes`}</Text>
        </Box>
      ) : null}
    </Box>
  );
}

function kpiStatItems(kpis: readonly ASKGArtifactKpi[]): StatItem[] {
  return kpis.slice(0, 6).map((kpi) => ({
    id: kpi.id,
    label: kpi.label,
    value: kpi.value,
    detail: kpi.delta ?? undefined,
    tone: kpi.tone === "pos" ? "marketUp" : kpi.tone === "neg" ? "marketDown" : "neutral",
  }));
}

/** The headline figures: tiles on the desktop and the web, the terminal's sheet of aligned figures. */
function KpiStrip({ kpis, width, flush }: { kpis: readonly ASKGArtifactKpi[]; width: number; /** Whatever holds it sets the space above. */ flush?: boolean }) {
  const { nativePaneChrome } = useUiCapabilities();
  if (nativePaneChrome) return <AnswerKpiTiles kpis={kpis} width={width} flush={flush} />;
  return (
    <Box paddingTop={flush ? 0 : 1} data-gloom-role="askg-placed-kpis">
      <StatGrid items={kpiStatItems(kpis)} width={Math.max(36, width)} />
    </Box>
  );
}

/**
 * One block where the answer placed it (placed-blocks.ts): a strip of
 * figures, a chart or several set together, a table, or quoted passages.
 * Drawn with the same parts as the blocks stacked under an older answer.
 */
export function PlacedBlock({
  segment,
  width,
  openTicker,
}: {
  segment: Exclude<ASKGAnswerSegment, { kind: "text" | "pane" }>;
  /** The cells the block has to draw in (`useBlockColumn`). */
  width: number;
  openTicker: (symbol: string) => void;
}) {
  if (segment.kind === "kpis") return <KpiStrip kpis={segment.kpis} width={width} />;
  if (segment.kind === "charts") {
    return (
      <Box flexDirection="column" data-gloom-role="askg-placed-charts">
        {segment.charts.map((chart) => <ArtifactChartCard key={chart.id} chart={chart} width={width} />)}
      </Box>
    );
  }
  if (segment.kind === "table") {
    return <ArtifactTableCard table={segment.table} width={width} openTicker={openTicker} />;
  }
  return (
    <Box flexDirection="column" gap={1} paddingTop={1} data-gloom-role="askg-placed-excerpts">
      <Excerpts items={segment.excerpts.flatMap((group) => group.items)} width={width} openTicker={openTicker} />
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
  const charts = artifacts.charts.slice(0, MAX_CHARTS);
  const tables = artifacts.tables.slice(0, MAX_TABLES);
  const excerptItems = useMemo(
    () => artifacts.excerpts.flatMap((group) => group.items).slice(0, 6),
    [artifacts.excerpts],
  );

  if (artifacts.kpis.length === 0 && charts.length === 0 && tables.length === 0 && excerptItems.length === 0) {
    return null;
  }

  return (
    <Box flexDirection="column" paddingTop={1} gap={1} data-gloom-role="askg-artifacts">
      {artifacts.kpis.length > 0 ? <KpiStrip kpis={artifacts.kpis} width={width} flush /> : null}
      {charts.map((chart) => (
        <ArtifactChartCard key={chart.id} chart={chart} width={width} />
      ))}
      {tables.map((table) => (
        <ArtifactTableCard key={table.id} table={table} width={width} openTicker={openTicker} />
      ))}
      {excerptItems.length > 0 ? (
        <Box flexDirection="column" gap={1} paddingTop={1}>
          <SectionHeading title="Quoted sources" />
          <Excerpts items={excerptItems} width={width} openTicker={openTicker} />
        </Box>
      ) : null}
    </Box>
  );
}
