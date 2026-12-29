import { priceSelectorText } from "../../../../../components/price-selector-display";
import { useAppLanguage } from "../../../../../i18n/react";
import { scopedText } from "../../../../../i18n/scoped-display";
import type { ReactNode } from "react";
import { ActionRow, ColumnGrid, ColumnGridPair, RangeTrack, usePaneLinkMenuEntry, type ColumnGridCell, type ColumnGridColumn } from "../../../../../components";
import { getLanguage, t, tf } from "../../../../../i18n";
import { formatMarketPrice, formatMarketPriceRange, formatMarketPriceWithCurrency, liveQuoteFormatOptions, type MarketFormatOptions } from "../../../../../market-data/market/format";
import { colors, hoverBg, priceColor } from "../../../../../theme/colors";
import type { Quote } from "../../../../../types/financials";
import { quoteBookTimeParts, QUOTE_BOOK_UNDATED } from "../../../../../market-data/quotes/time";
import { Box, Text, useUiCapabilities } from "../../../../../ui";
import { MISSING_VALUE, displayWidth, formatTradeSize, truncateToDisplayWidth } from "../../../../../utils/format";
import { wrapTextLines } from "../../../../../utils/text-wrap";
import type { OverviewFunctionLink, PositionTableRow, StatField } from "./types";
import { portfolioPnlLabel } from "../../../../../portfolio/position-metrics";

const STAT_COLUMN_GAP = 2;
const STAT_LABEL_WIDTH = 12;
const FUNDAMENTALS_MAX_COLUMN_WIDTH = 40;
const BOOK_LABEL_WIDTH = 4;
const RANGE_ENDPOINT_WIDTH = 14;
/** Shortest track worth drawing; below it the label shortens. */
const RANGE_MIN_TRACK_WIDTH = 6;
const POSITION_COLUMN_GAP = 1;
/** The account column never gets narrower than this. */
const ACCOUNT_MIN_WIDTH = 8;

interface PositionColumn {
  key: keyof Omit<PositionTableRow, "pnlValue" | "pnlBasis" | "quantityUnit" | "compact">;
  label: string;
  width: number;
  align?: "left" | "right";
  color?: (row: PositionTableRow) => string;
  /** Lowest pane width that still has room for this column. */
  minPaneWidth?: number;
}

/** Cells a range row needs around its track: label, endpoints and the gaps between them. */
export function rangeRowChrome(labelWidth: number, endpointWidth: number): number {
  return labelWidth + 1 + endpointWidth * 2 + 2;
}

/**
 * How a range row writes its ends: as the quote prints a price ($5,072.00), or, on a row too narrow
 * for those beside a track even under its short label, the bare number: a 27-cell CC=F pane cut its highs, "Day $5,072.00 ● $5,28".
 */
type RangeEndpointStyle = "price" | "compact";

const fractionDigits = (text: string) => /\.(\d+)\D*$/.exec(text)?.[1]!.length ?? 0;

/** The options a compact range writes its two ends with: the fewest decimals that still tell them apart. */
function compactRangeOptions(low: number, high: number, priceOptions: MarketFormatOptions): MarketFormatOptions {
  if (Math.max(Math.abs(low), Math.abs(high)) < 100) return priceOptions;
  // The decimals the price has, read without the cell cap, which drops them to fit.
  const unbounded = { ...priceOptions, maxWidth: undefined };
  const full = Math.max(fractionDigits(formatMarketPrice(low, unbounded)), fractionDigits(formatMarketPrice(high, unbounded)));
  for (let digits = 0; digits < full; digits += 1) {
    const options = { ...priceOptions, fixedFractionDigits: digits, minimumFractionDigits: digits, referencePrice: undefined };
    if (formatMarketPrice(low, options) !== formatMarketPrice(high, options)) return options;
  }
  return priceOptions;
}

/** A range's two ends, in `style`, both to one number of decimals. */
function formatRangeEndpoints(
  low: number,
  high: number,
  currency: string,
  priceOptions: MarketFormatOptions,
  style: RangeEndpointStyle = "price",
): [string, string] {
  if (style === "price") return formatMarketPriceRange(low, high, priceOptions, currency);
  return formatMarketPriceRange(low, high, compactRangeOptions(low, high, priceOptions));
}

/** The longest endpoint among ranges drawn together, so stacked tracks start and end in one column. */
export function rangeEndpointWidth(
  ranges: ReadonlyArray<readonly [low: number, high: number]>,
  currency: string,
  priceOptions: MarketFormatOptions,
  style: RangeEndpointStyle = "price",
): number {
  const widths = ranges.flatMap(([low, high]) => formatRangeEndpoints(low, high, currency, priceOptions, style).map(displayWidth));
  return Math.min(RANGE_ENDPOINT_WIDTH, Math.max(1, ...widths));
}

/**
 * The ends rows of `width` write: the prices while they leave a track of
 * RANGE_MIN_TRACK_WIDTH under the short label, else the compact numbers.
 */
export function rangeEndpointStyle(width: number, shortLabelWidth: number, priceEndpointWidth: number): RangeEndpointStyle {
  return width - rangeRowChrome(shortLabelWidth, priceEndpointWidth) < RANGE_MIN_TRACK_WIDTH ? "compact" : "price";
}

/** Where the price sits in a range, on one row: the label, the low, a track with a neutral marker and the high. */
export function CompactRangeBar({
  current,
  low,
  high,
  label,
  shortLabel,
  labelWidth,
  endpointWidth,
  width,
  grow = false,
  currency,
  priceOptions,
  endpoints = "price",
  note,
}: {
  current: number;
  low: number;
  high: number;
  /** Translated, like `shortLabel`; `labelWidth` is measured from them. */
  label: string;
  /** Used when the full label would leave the track too short. */
  shortLabel?: string;
  /** Shared by ranges drawn together, so their values line up. */
  labelWidth: number;
  endpointWidth: number;
  /** Cells on the terminal, and what the label and track are chosen from. */
  width: number;
  /** The desktop, beside another bar in a row: take an equal share of it. Alone in a column the row fills it anyway. */
  grow?: boolean;
  currency: string;
  /** The quote's live price options, so the endpoints keep the price's decimals. */
  priceOptions: MarketFormatOptions;
  /** Shared by ranges drawn together, as `endpointWidth` is (rangeEndpointStyle). */
  endpoints?: RangeEndpointStyle;
  /**
   * Muted context after the high, where the range is not the source's own
   * (`daily bars`): shown only while the track keeps RANGE_MIN_TRACK_WIDTH.
   */
  note?: string;
}) {
  const { nativePaneChrome } = useUiCapabilities();
  const range = high - low;
  if (range <= 0) return null;
  const position = Math.max(0, Math.min(1, (current - low) / range));
  const useShortLabel = shortLabel != null && width - rangeRowChrome(labelWidth, endpointWidth) < RANGE_MIN_TRACK_WIDTH;
  const shownLabel = useShortLabel ? shortLabel : label;
  const shownLabelWidth = useShortLabel ? displayWidth(shortLabel) : labelWidth;
  const endpointOptions = { ...priceOptions, maxWidth: endpointWidth };
  const [lowText, highText] = formatRangeEndpoints(low, high, currency, endpointOptions, endpoints);
  const noteCells = note ? displayWidth(note) + 1 : 0;
  const shownNote = note && width - rangeRowChrome(shownLabelWidth, endpointWidth) - noteCells >= RANGE_MIN_TRACK_WIDTH ? note : null;
  const barWidth = Math.max(1, width - rangeRowChrome(shownLabelWidth, endpointWidth) - (shownNote ? noteCells : 0));
  // A letter is narrower than the desktop's cell: sized in letters, the high ends on the pane's right edge.
  const endpointStyle = nativePaneChrome ? { width: `${endpointWidth}ch` } : undefined;

  // The desktop and the web size the row and its track by CSS, so the high end keeps to the pane's edge on every frame of a
  // resize; the label, the endpoints and which of them show are still worked out from `width`, at each catch-up.
  return (
    <Box
      flexDirection="row"
      height={1}
      width={nativePaneChrome ? undefined : width}
      flexShrink={nativePaneChrome && grow ? 1 : 0}
      flexGrow={nativePaneChrome && grow ? 1 : undefined}
      flexBasis={nativePaneChrome && grow ? 0 : undefined}
      minWidth={nativePaneChrome ? 0 : undefined}
      overflow="hidden"
      data-gloom-role="range-row"
    >
      <Box width={shownLabelWidth + 1} flexShrink={0} overflow="hidden">
        <Text fg={colors.textDim}>{shownLabel}</Text>
      </Box>
      {/* The low sits against the track and the high starts after it, so stacked tracks align. */}
      <Box flexDirection="row" width={endpointWidth} flexShrink={0} justifyContent="flex-end" overflow="hidden" style={endpointStyle}>
        <Text fg={colors.text}>{lowText}</Text>
      </Box>
      <Box
        marginLeft={1}
        marginRight={1}
        flexShrink={nativePaneChrome ? 1 : 0}
        flexGrow={nativePaneChrome ? 1 : undefined}
        flexBasis={nativePaneChrome ? 0 : undefined}
        minWidth={nativePaneChrome ? 0 : undefined}
      >
        <RangeTrack width={barWidth} position={position} markerColor={colors.textBright} fill={nativePaneChrome} />
      </Box>
      <Box width={endpointWidth} flexShrink={0} overflow="hidden" style={endpointStyle}>
        <Text fg={colors.text}>{highText}</Text>
      </Box>
      {shownNote && (
        <Box width={noteCells} flexShrink={0} overflow="hidden" data-gloom-role="range-note">
          <Text fg={colors.textDim}>{` ${shownNote}`}</Text>
        </Box>
      )}
    </Box>
  );
}

/** The quote book's columns: its labels, then the value right-aligned in the rest. */
function bookColumns(width: number, gap: number): ColumnGridColumn[] {
  return [
    { width: BOOK_LABEL_WIDTH },
    // Right-aligned, so a size changing length does not slide the price.
    { width: Math.max(0, width - BOOK_LABEL_WIDTH - gap), gapBefore: gap, growFrom: 0, align: "right" },
  ];
}

function bookPart(part: string, index: number): string {
  if (getLanguage() === "zh-CN" && (index !== 0 || part === QUOTE_BOOK_UNDATED)) return priceSelectorText(part);
  return part === QUOTE_BOOK_UNDATED ? t("not dated") : part;
}

/**
 * The lines of the book's Time row in a book `width` cells wide. `parts` is
 * the clock, then its session and feed (quoteBookTimeParts); `shortParts` the
 * same with the clock a table's (`26 Nov 00:59 UTC`).
 *
 * - All of it beside the label where it fits, a blank after `Time`.
 * - Else the clock beside the label, and the session and feed on one line
 *   under it. That line has no label, so it runs the book's whole width.
 * - A clock that would touch its label (`TimeThu 26 Nov 00:59 UTC`, in a book
 *   24 cells wide) gives up its weekday before it wraps.
 */
function quoteBookTimeLines(parts: readonly string[], shortParts: readonly string[], width: number): { clockLines: string[]; contextLines: string[] } {
  const [clock, ...context] = parts;
  if (!clock) return { clockLines: [], contextLines: [] };
  // The label, and a blank after it.
  const room = width - BOOK_LABEL_WIDTH - 1;
  const whole = parts.join(" · ");
  if (displayWidth(whole) <= room) return { clockLines: [whole], contextLines: [] };
  const shortClock = shortParts[0] ?? clock;
  const clockLines = displayWidth(clock) <= room ? [clock] : displayWidth(shortClock) <= room ? [shortClock] : wrapTextLines(clock, Math.max(1, room));
  const contextText = context.join(" · ");
  const contextLines = !contextText ? [] : displayWidth(contextText) <= width ? [contextText]
    : context.flatMap((part) => wrapTextLines(part, Math.max(1, width)));
  return { clockLines, contextLines };
}

export function quoteBookPrices(quote: Quote, priceOptions: MarketFormatOptions) {
  // Bid, ask and spread keep the instrument's decimals on every tick ($224.58 / $224.60 / $0.02).
  const bidPrice = quote.bid != null ? formatMarketPriceWithCurrency(quote.bid, quote.currency, priceOptions) : MISSING_VALUE;
  const askPrice = quote.ask != null ? formatMarketPriceWithCurrency(quote.ask, quote.currency, priceOptions) : MISSING_VALUE;
  let spreadText = MISSING_VALUE;
  // A crossed book (a closing auction's last bid above its ask, Tencent's HK$430.80 / HK$430.40) has no spread to show.
  if (quote.bid != null && quote.ask != null && quote.ask >= quote.bid) {
    const spread = quote.ask - quote.bid;
    const mid = (quote.ask + quote.bid) / 2;
    const spreadPercent = mid > 0 ? ` (${((spread / mid) * 100).toFixed(2)}%)` : "";
    spreadText = `${formatMarketPriceWithCurrency(spread, quote.currency, priceOptions)}${spreadPercent}`;
  }

  return { bidPrice, askPrice, spreadText };
}

export function QuoteBook({ quote, assetCategory, width, belowWidth, desktopWidth, sharedTime }: {
  sharedTime?: string | null;
  /** When the book is below the quote, both sides can share the full row. */
  belowWidth?: number;
  quote: Quote;
  assetCategory?: string;
  /** Cells on the terminal. */
  width: number;
  /** The desktop's width for the book, in CSS. */
  desktopWidth?: string;
}) {
  const { nativePaneChrome } = useUiCapabilities();
  const language = useAppLanguage();
  const gap = language === "zh-CN" ? 1 : 0;
  const { bidPrice, askPrice, spreadText } = quoteBookPrices(quote, liveQuoteFormatOptions(quote, quote.currency, assetCategory));

  // The book's own time, or that its source sent none: never the trade's time in the header beside it.
  const parts = quoteBookTimeParts(quote).map(bookPart);
  const { clockLines, contextLines } = sharedTime && parts[0] === sharedTime
      ? { clockLines: [], contextLines: [parts.slice(1).join(" · ")].filter(Boolean) }
      : quoteBookTimeLines(parts, quoteBookTimeParts(quote, undefined, { weekday: false }).map(bookPart), width);
  const row = (label: string, value: string, color: string): ColumnGridCell[] => [{ text: label, color: colors.textDim }, { text: value, color }];
  const side = (label: string, price: string, size: number | undefined) => {
    const quantity = price !== MISSING_VALUE && size != null && size > 0 ? formatTradeSize(size) : null;
    return { label, price, size, quantity, combined: quantity ? `${quantity} × ${price}` : price };
  };
  const bid = side(t("Bid"), bidPrice, quote.bidSize);
  const ask = side(t("Ask"), askPrice, quote.askSize);
  if (belowWidth) {
    // Fit whole quotes only. Long prices, currencies and sizes keep the stacked layout below.
    const columns = [bid, ask].flatMap(({ label, combined }, index) => [
      { width: displayWidth(label), gapBefore: index ? 3 : 0 },
      { width: displayWidth(combined), gapBefore: 1 },
    ]);
    const spread = `${t("Spread")} ${spreadText}`;
    const context = [...clockLines, ...contextLines].join(" · ");
    const secondary = [spread, context].filter(Boolean).join("  ·  ");
    if (columns.reduce((sum, column) => sum + column.width + column.gapBefore, 0) <= belowWidth
      && displayWidth(spread) <= belowWidth) {
      const lines = displayWidth(secondary) <= belowWidth ? [secondary] : [spread, ...clockLines, ...contextLines];
      return (
        <Box flexDirection="column" flexShrink={0}>
          <ColumnGrid columns={columns} width={belowWidth} role="quote-book"
            rows={[[...row(bid.label, bid.combined, colors.textBright), ...row(ask.label, ask.combined, colors.textBright)]]} />
          {lines.map((line, index) => <Text key={index} fg={colors.textDim}>{line}</Text>)}
        </Box>
      );
    }
  }
  const bookRows = ({ label, price, size, quantity, combined }: ReturnType<typeof side>): ColumnGridCell[][] => {
    const room = Math.max(1, width - BOOK_LABEL_WIDTH - gap);
    if (displayWidth(combined) <= room) return [row(label, combined, colors.textBright)];
    const compact = quantity && language !== "zh-CN" ? `${formatTradeSize(size, { compact: true, locale: getLanguage() })} × ${price}` : null;
    if (compact && displayWidth(compact) <= room) return [row(label, compact, colors.textBright)];
    return [
      ...wrapTextLines(price, room).map((line, index) => row(index === 0 ? label : "", line, colors.textBright)),
      ...(quantity ? wrapTextLines(`× ${quantity}`, room).map((line) => row("", line, colors.textDim)) : []),
    ];
  };
  return (
    <Box flexDirection="column" width={nativePaneChrome ? undefined : width} flexShrink={0} style={nativePaneChrome ? { width: desktopWidth } : undefined}>
      <ColumnGrid
        columns={bookColumns(width, gap)}
        width={width}
        role="quote-book"
        rows={[
          // Neutral: a red ask would read as a loss.
          ...bookRows(bid),
          ...bookRows(ask),
          ...(gap ? wrapTextLines(spreadText, Math.max(1, width - BOOK_LABEL_WIDTH - gap)) : [spreadText]).map((line, index) => row(index ? "" : t("Spr"), line, colors.textDim)),
          ...clockLines.map((line, index) => row(index === 0 ? t("Time") : "", line, colors.textDim)),
        ]}
      />
      {/* Its session and feed, under the clock: no label beside them, so they have the book's whole width. */}
      {contextLines.map((line, index) => (
        <Box key={index} flexDirection="row" height={1} width={nativePaneChrome ? undefined : width} justifyContent="flex-end" data-gloom-role="quote-book-context">
          <Text fg={colors.textDim}>{line}</Text>
        </Box>
      ))}
    </Box>
  );
}

/**
 * The overview's fundamentals as label/value pairs in columns. Columns are
 * capped at FUNDAMENTALS_MAX_COLUMN_WIDTH so a wide pane gets more of them
 * instead of pushing each value half a pane away from its label.
 */
function fundamentalsGridColumns(width: number, columnGap = STAT_COLUMN_GAP): number {
  if (width < 58) return 1;
  return Math.max(2, Math.min(4, Math.ceil((width + columnGap) / (FUNDAMENTALS_MAX_COLUMN_WIDTH + columnGap))));
}

function gridLabelWidth(colWidth: number): number {
  return Math.min(STAT_LABEL_WIDTH, Math.max(8, Math.floor(colWidth * 0.45)));
}

/**
 * Columns for words rather than figures (an industry, a website): the most
 * the grid allows at which every value reads whole. A title that may be cut
 * (a SIC description) does not count.
 */
export function textGridColumns(fields: StatField[], width: number): number {
  const widest = Math.max(0, ...fields.map((field) => displayWidth(field.value)));
  for (let columns = fundamentalsGridColumns(width); columns > 1; columns -= 1) {
    const colWidth = Math.floor((width - STAT_COLUMN_GAP * (columns - 1)) / columns);
    if (colWidth - gridLabelWidth(colWidth) >= widest) return columns;
  }
  return 1;
}

/** What a figure opens, named as the pane menu lists it; `key` lists the same target once. */
interface StatTarget {
  key: string;
  label: string;
  open: () => void;
}

/** A figure's target: the DES of the listing it names, else its research function; none without a handler for it. */
function statTarget(
  field: StatField,
  onOpenLink: ((link: OverviewFunctionLink) => void) | undefined,
  onOpenListing: ((ticker: string) => void) | undefined,
): StatTarget | null {
  const { opens, link } = field;
  // Keyed as a ticker badge keys its listing, so the menu offers it once.
  if (opens && onOpenListing) return { key: `ticker:${opens}`, label: tf("Open {ticker}", { ticker: opens }), open: () => onOpenListing(opens) };
  if (link && onOpenLink) return { key: `function:${link.templateId}`, label: tf("Open {label}", { label: t(link.name) }), open: () => onOpenLink(link) };
  return null;
}

/** A figure that opens its target: the whole cell is the target. */
function LinkedStatCell({
  target,
  width,
  children,
}: {
  target: StatTarget;
  width: number;
  children: ReactNode;
}) {
  // The pane menu lists each target once, so the keyboard reaches what a click opens.
  usePaneLinkMenuEntry(target.key, target.label, target.open);
  const { nativePaneChrome } = useUiCapabilities();
  return (
    <Box
      width={nativePaneChrome ? undefined : width}
      flexGrow={nativePaneChrome ? 1 : undefined}
      style={nativePaneChrome ? { minWidth: 0 } : undefined}
      flexDirection="row"
      hoverBackgroundColor={hoverBg()}
      onMouseDown={(event?: { button?: number }) => {
        if ((event?.button ?? 0) === 0) target.open();
      }}
      cursor="pointer"
      data-gloom-interactive="true"
      data-gloom-label={target.label}
      data-gloom-ui="key-value-row"
    >
      {children}
    </Box>
  );
}

/**
 * The way from a section into the function that has all of it ("Open
 * Financials" under Fundamentals).
 * Inside a `PaneLinkMenu` the pane menu lists it once with the section's
 * figures that open the same function.
 */
export function FunctionLinkRow({ link, onOpen }: { link: OverviewFunctionLink; onOpen: (link: OverviewFunctionLink) => void }) {
  const label = tf("Open {label}", { label: t(link.name) });
  usePaneLinkMenuEntry(`function:${link.templateId}`, label, () => onOpen(link));
  return <ActionRow label={label} onPress={() => onOpen(link)} />;
}

function fundamentalsGridWidths(width: number, columns?: number, columnGap = STAT_COLUMN_GAP): number[] {
  const columnCount = columns ?? fundamentalsGridColumns(width, columnGap);
  const availableWidth = width - columnGap * (columnCount - 1);
  const baseColWidth = Math.floor(availableWidth / columnCount);
  const extraWidth = availableWidth - baseColWidth * columnCount;
  return Array.from({ length: columnCount }, (_, index) => baseColWidth + (index === columnCount - 1 ? extraWidth : 0));
}

/** The detail a field of the grid shows in a column that wide: the first of its forms with room, else none (""). */
function shownStatDetail(field: StatField, colWidth: number, nativePaneChrome: boolean): string {
  const valueWidth = Math.max(1, colWidth - gridLabelWidth(colWidth));
  // A long value (an industry, a SIC title) is cut from the end, never from the label side:
  // ColumnGridPair cuts it, and its detail, in cells or by CSS. This is the room the cut value leaves.
  const valueCells = nativePaneChrome ? Math.min(displayWidth(field.value), valueWidth) : displayWidth(truncateToDisplayWidth(field.value, valueWidth));
  const detailRoom = valueWidth - valueCells - 1;
  if (field.label === "Board Lot" && getLanguage() === "zh-CN") return detailRoom >= 2 ? scopedText("book:", "shares") : "";
  const details = typeof field.detail === "string" ? [field.detail] : field.detail ?? [];
  // A cut "in 4..." misleads; a title cut to "Semicond..." still names it.
  return details.find((text) => displayWidth(text) <= detailRoom)
    ?? (field.clipDetail && details[0] && detailRoom >= 4 ? nativePaneChrome ? details[0] : truncateToDisplayWidth(details[0], detailRoom) : "");
}

export function shownFundamentalsConversions(fields: readonly StatField[], width: number, nativePaneChrome: boolean, columns?: number) {
  const colWidths = fundamentalsGridWidths(width, columns);
  return fields.flatMap((field, index) => field.conversion
    && shownStatDetail(field, colWidths[index % colWidths.length]!, nativePaneChrome) !== ""
    ? [{ metric: field.label, ...field.conversion }] : []);
}

export function fundamentalsCurrencyGridColumns(fields: readonly StatField[], width: number, nativePaneChrome: boolean): number {
  const conversions = fields.filter((field) => field.conversion).length;
  for (let columns = fundamentalsGridColumns(width); columns > 1; columns -= 1) {
    if (shownFundamentalsConversions(fields, width, nativePaneChrome, columns).length !== conversions) continue;
    const widths = fundamentalsGridWidths(width, columns);
    const fits = fields.every((field, index) => {
      if (!field.keepDetail) return true;
      const full = typeof field.detail === "string" ? field.detail : field.detail?.[0];
      return shownStatDetail(field, widths[index % columns]!, nativePaneChrome) === full;
    });
    if (fits) return columns;
  }
  return 1;
}

export function FundamentalsGrid({
  fields,
  width,
  columns,
  expandedLabels = false,
  columnGap = STAT_COLUMN_GAP,
  labelText = t,
  shortLabelText,
  onOpenLink,
  onOpenListing,
}: {
  fields: StatField[];
  width: number;
  expandedLabels?: boolean;
  /** A label in the app's language; the overview words some by the listing's kind (figureLabel). */
  labelText?: (label: string) => string;
  /** A whole shorter label for a cell too narrow for the label, where there is one (figureShortLabel). */
  shortLabelText?: (label: string) => string | undefined;
  /** Fixed column count; by default as many as keep each value near its label. */
  columns?: number;
  /** Gap between columns in cells/characters (defaults to STAT_COLUMN_GAP). */
  columnGap?: number;
  /** Opens a figure's research function; without it figures are plain. */
  onOpenLink?: (link: OverviewFunctionLink) => void;
  /** Opens the DES of the listing a figure names (`opens`); without it that figure is plain. */
  onOpenListing?: (ticker: string) => void;
}) {
  const { nativePaneChrome } = useUiCapabilities();
  useAppLanguage();
  const colWidths = fundamentalsGridWidths(width, columns, columnGap);
  const columnCount = colWidths.length;
  const baseColWidth = colWidths[0]!;
  // Equal columns on the desktop too, sharing the pane's width there.
  // A column never gets narrower than its labels, so a label cannot reach the next column.
  const gridColumns: ColumnGridColumn[] = colWidths.map((colWidth, index) => ({
    width: colWidth,
    growFrom: gridLabelWidth(colWidth),
    gapBefore: index > 0 ? columnGap : 0,
  }));
  const rows: ColumnGridCell[][] = [];
  for (let i = 0; i < fields.length; i += columnCount) {
    rows.push(Array.from({ length: columnCount }, (_, offset): ColumnGridCell => {
      const field = fields[i + offset];
      if (!field) return null;
      const colWidth = colWidths[offset] ?? baseColWidth;
      const detail = shownStatDetail(field, colWidth, nativePaneChrome === true);
      const labelWidth = expandedLabels
        ? Math.max(1, Math.min(displayWidth(labelText(field.label)), colWidth - displayWidth(field.value) - (detail ? displayWidth(detail) + 1 : 0) - 1))
        : gridLabelWidth(colWidth);
      const content = (
        <ColumnGridPair
          label={labelText(field.label)}
          shortLabel={field.label === "Income to Common Shareholders" ? t("Common NI") : shortLabelText?.(field.label)}
          labelWidth={labelWidth}
          width={colWidth}
          value={field.value}
          valueColor={field.valueColor}
          detail={detail || undefined}
          url={field.url}
        />
      );
      const target = statTarget(field, onOpenLink, onOpenListing);
      return {
        content: target
          ? <LinkedStatCell target={target} width={colWidth}>{content}</LinkedStatCell>
          : (
            <Box
              width={nativePaneChrome ? undefined : colWidth}
              flexGrow={nativePaneChrome ? 1 : undefined}
              flexDirection="row"
              data-gloom-ui="key-value-row"
              style={nativePaneChrome ? { minWidth: 0 } : undefined}
            >
              {content}
            </Box>
          ),
      };
    }));
  }

  return <ColumnGrid columns={gridColumns} rows={rows} role="fundamentals-grid" />;
}

const POSITION_COLUMNS: readonly PositionColumn[] = [
  { key: "account", label: "Account", width: 0 },
  { key: "qty", label: "Qty", width: 8, align: "right" },
  { key: "avg", label: "Avg", width: 9, align: "right", minPaneWidth: 70 },
  { key: "mark", label: "Mark", width: 9, align: "right", minPaneWidth: 70 },
  { key: "cost", label: "Cost", width: 11, align: "right", minPaneWidth: 84 },
  { key: "value", label: "Value", width: 11, align: "right" },
  { key: "pnl", label: "P&L", width: 12, align: "right", color: (row) => priceColor(row.pnlValue ?? 0) },
  { key: "ret", label: "Ret", width: 7, align: "right", color: (row) => priceColor(row.pnlValue ?? 0), minPaneWidth: 84 },
];

/**
 * The positions table's columns at `width`: each figure as wide as its widest
 * cell, so `45,000 sh` and `NGN1,323.00` read whole, as the header prints the
 * price, while the account keeps its least; else the narrow table's fixed
 * widths, with Avg and Mark fitted to them (`compact`). The account takes what
 * the figures leave.
 */
export function createPositionColumns(width: number, rows: readonly PositionTableRow[]): { columns: PositionColumn[]; compact: boolean } {
  const face = rows.some((row) => row.quantityUnit === "face");
  const narrow = POSITION_COLUMNS.filter((column) => width >= (column.minPaneWidth ?? 0)).map((column) => ({
    ...column, width: column.key === "qty" && face ? 11 : column.width,
  }));
  const whole = narrow.map((column) => column.key === "account" ? column : {
    ...column, width: Math.max(column.width, displayWidth(t(column.label)), ...rows.map((row) => displayWidth(row[column.key]))),
  });
  const fixedWidth = (columns: readonly PositionColumn[]) => columns.slice(1).reduce((sum, column) => sum + column.width, 0)
    + POSITION_COLUMN_GAP * (columns.length - 1);
  const compact = fixedWidth(whole) + ACCOUNT_MIN_WIDTH > width;
  const columns = compact ? narrow : whole;
  columns[0] = { ...columns[0]!, width: Math.max(ACCOUNT_MIN_WIDTH, width - fixedWidth(columns)) };
  return { columns, compact };
}

export function PositionTable({ rows, width }: { rows: PositionTableRow[]; width: number }) {
  const { columns, compact } = createPositionColumns(width, rows);
  const pnlLabel = portfolioPnlLabel(rows.map((row) => row.pnlBasis));
  const gridColumns: ColumnGridColumn[] = columns.map((column, index) => ({
    width: column.width,
    align: column.align,
    gapBefore: index > 0 ? POSITION_COLUMN_GAP : 0,
    // The account takes what the figures leave, on the desktop too.
    ...(column.key === "account" ? { growFrom: ACCOUNT_MIN_WIDTH } : {}),
  }));
  const header: ColumnGridCell[] = columns.map((column) => ({
    text: t(column.key === "pnl" ? pnlLabel : column.label),
    color: colors.textDim,
  }));
  const body = rows.map((row): ColumnGridCell[] => columns.map((column) => ({
    text: compact && (column.key === "avg" || column.key === "mark") ? row.compact[column.key] : row[column.key],
    color: column.color?.(row) ?? (column.key === "account" ? colors.textBright : colors.text),
  })));

  return <ColumnGrid columns={gridColumns} rows={[header, ...body]} width={width} role="position-table" header />;
}
