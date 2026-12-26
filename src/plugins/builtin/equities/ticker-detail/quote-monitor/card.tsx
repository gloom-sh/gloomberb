import type { ReactNode } from "react";
import { useMemo, useRef } from "react";
import { Box, Text, TextAttributes, useUiCapabilities } from "../../../../../ui";
import type { PricePoint, Quote, TickerFinancials } from "../../../../../types/financials";
import type { TickerRecord } from "../../../../../types/ticker";
import type { QueryEntry } from "../../../../../market-data/result-types";
import { resolveEntryData } from "../../../../../market-data/selectors";
import { useDoubleClickActivation } from "../../../../../components/use-double-click-activation";
import { FigureText } from "../../../../../components/ui/figure";
import { tickTextProps, type PriceTick } from "../../../../../components/ui/tick";
import { colors, priceColor } from "../../../../../theme/colors";
import { displayWidth, formatPercentRaw } from "../../../../../utils/format";
import { formatBasisPoints } from "../../../../../utils/basis-points";
import { isYieldIndexSymbol } from "../../../../../tickers/index-roots";
import { formatMarketPriceWithCurrency, formatSignedMarketPrice, liveQuoteFormatOptions } from "../../../../../market-data/market/format";
import {
  extendedPrintTime,
  getCompletedRegularSessionDisplay,
  getExtendedSessionDisplay,
  getRegularSessionDisplay,
  quoteHeadlineTime,
  EXTENDED_SESSION_MARKS,
  extendedSessionLineLabel,
  type ExtendedSessionDisplay,
} from "../../../../../market-data/market/status";
import { t } from "../../../../../i18n";
import { useAppLanguage } from "../../../../../i18n/react";
import { scopedTemplate, scopedText } from "../../../../../i18n/scoped-display";
import { useReaderClockZone } from "../../../../../components/use-reader-clock-zone";
import { isQuoteStaleForDisplay } from "../../../../../market-data/quotes/freshness";
import { delistingLabel, delistingStateLabel } from "../../../../../market-data/quotes/delisting";
import { formatExtendedPrintAsOf, formatQuoteNavAsOf, formatQuoteObservationClock, formatQuoteSessionAsOf } from "../../../../../market-data/quotes/time";
import { ClippedText } from "../../../../../components/ui/display";
import { useSelectionFill } from "../../../../../components/ui/selection-fill";
import { useQuoteFlashDirection } from "../../../../../components/quote-flash";
import { useSavedCopyFooter } from "../../../../../components/layout/pane/footer/registration";
import { savedCopyAt } from "../../../../../data/saved-copies";
import { followLiveSparklinePrice } from "../../../../../components/price-sparkline/model";
import { quoteMonitorMissingChangeLabel } from "./rows";
import {
  PriceAreaSparklineBackground,
  PriceSparkline,
  resolvePriceSparklineRange,
  type PriceSparklinePeriod,
  type PriceSparklineTrend,
} from "../../../../../components/price-sparkline/view";

function monitorText(text: string): string {
  return scopedText("quote-monitor:", text);
}

/** Only the feed/session prefix belongs to QQ. Keep the shared formatter's entire reader stamp. */
function sessionLine(line: string | null): string | null {
  if (!line) return line;
  const separator = line.indexOf(" · ");
  if (separator < 0) return line;
  const state = line.slice(0, separator);
  const delay = /^(\d+) min delayed$/.exec(state);
  const shown = delay ? scopedTemplate("quote-monitor:", "{m} min delayed", { m: delay[1]! }) : monitorText(state);
  return shown + line.slice(separator);
}

/** Drop the weekday before clipping a closed session's date or its reader clock. */
function narrowSessionLine(line: string, room: number): string {
  if (displayWidth(line) <= room) return line;
  const dated = /^(.+?) · \S+ (\d{4}年)(\d{1,2}月\d{1,2}日 .+)$/.exec(line);
  if (!dated) return line;
  const [, state, year, stamp] = dated;
  const fullDate = `${state} ${year}${stamp}`;
  return displayWidth(fullDate) <= room ? fullDate : `${state} ${stamp}`;
}

function quoteTrend(value: number | null | undefined): PriceSparklineTrend {
  if (value == null || value === 0) return "neutral";
  return value > 0 ? "positive" : "negative";
}

/** Desktop body text is 12px in the card's monospace face, 0.6 of its size wide. */
const DESKTOP_DETAIL_CHAR_PX = 12 * 0.6;

/**
 * The extended print's line, "After-Hours Sat 00:34 UTC $70.60 +1.35%": the full label where the room
 * allows, else "AH", "PM" or "ON" as the heat map marks them, each with the print's own time (the close above is dated at the close), then without it (`dated` false: the as-of line says it instead), and no line where even that does not fit.
 */
function extendedLineParts(
  extended: ExtendedSessionDisplay,
  priceText: string,
  times: readonly (string | null | undefined)[],
  fits: (text: string) => boolean,
): { label: string; figures: string; dated: boolean } | null {
  // 盘后 is two cells wider than AH: where only the letters leave room for the print's time, the time stays.
  const mark = EXTENDED_SESSION_MARKS[extended.session];
  const labels = [extendedSessionLineLabel(extended, t), monitorText(mark), mark];
  const figures = `${priceText} ${formatPercentRaw(extended.changePercent)}`;
  const uniqueTimes = [...new Set(times.filter((value): value is string => !!value))];
  const candidates = [
    ...uniqueTimes.flatMap((time) => labels.map((label) => ({ label: `${label} ${time}`, figures, dated: true }))),
    ...labels.map((label) => ({ label, figures, dated: false })),
  ];
  return candidates.find(({ label }) => fits(`${label} ${figures}`)) ?? null;
}

const DESKTOP_DETAIL_TEXT_STYLE = { fontSize: "var(--gloom-type-ui)", lineHeight: "14px", whiteSpace: "nowrap" };

/** A desktop card row: its line's height at least, more only as its line needs. */
const CARD_LINE_ROW = "minmax(min-content, auto)";

/** The desktop card's muted lines: the name under its symbol, and what the price is as of. */
/** A line set over the sparkline, backed in the card's colour (the theme's, as drawn) so the line does not run through it. */
function backedLineStyle() {
  return { alignSelf: "start", maxWidth: "100%", backgroundColor: colors.bg, boxShadow: `0 0 0 2px ${colors.bg}`, paddingRight: 2 };
}

const DESKTOP_META_LINE_STYLE = {
  fontSize: "var(--gloom-type-ui)",
  lineHeight: "14px",
  maxWidth: "100%",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

function ExtendedSessionLine({
  parts,
  color,
  tick,
  desktopStyle,
}: {
  parts: { label: string; figures: string; dated: boolean };
  color: string;
  tick?: PriceTick;
  /** Placement on the desktop card's grid; the terminal gives the line one row. */
  desktopStyle?: Record<string, string | number | undefined>;
}) {
  const textStyle = desktopStyle ? DESKTOP_DETAIL_TEXT_STYLE : undefined;
  return (
    <Box flexDirection="row" gap={1} height={desktopStyle ? undefined : 1} overflow="hidden" style={desktopStyle}>
      <Text fg={colors.textDim} style={textStyle}>{parts.label}</Text>
      <Text fg={color} {...tickTextProps(tick, desktopStyle !== undefined, colors, textStyle)}>{parts.figures}</Text>
    </Box>
  );
}

/** A mistyped ticker and a broken provider are not the same problem. */
const UNKNOWN_SYMBOL_REASONS = new Set(["NOT_FOUND", "BAD_MAPPING"]);

interface QuoteStatus {
  failed: boolean;
  text: string;
  stale?: boolean;
  /** DELISTED or INACTIVE: the listing no longer trades, and `text` says since when. */
  ended?: string;
}

function resolveQuoteStatus(entry: QueryEntry<Quote> | null, symbol: string, quote: Quote | null | undefined): QuoteStatus {
  const error = entry?.error;
  if (error) {
    return UNKNOWN_SYMBOL_REASONS.has(error.reasonCode)
      ? { failed: true, text: scopedTemplate("quote-monitor:", "{symbol} not recognized", { symbol }) }
      : { failed: true, text: error.message || monitorText("Quote unavailable") };
  }
  if (quote?.delisting) return { failed: true, text: delistingLabel(quote.delisting), stale: true, ended: delistingStateLabel(quote.delisting) };
  if (isQuoteStaleForDisplay(quote)) return { failed: true, text: monitorText("Stale quote"), stale: true };
  if (entry?.phase === "ready") return { failed: false, text: monitorText("No quote data") };
  return { failed: false, text: monitorText("Loading quote...") };
}

export function QuoteMonitorCard({
  symbol,
  ticker,
  cachedFinancials,
  quoteEntry,
  chartEntry,
  width,
  height,
  showRightDivider,
  showBottomDivider,
  chartPeriod,
  valueFlashingEnabled,
  selected = false,
  onSelect,
  onOpen,
  perpetuals,
  label = symbol,
}: {
  perpetuals?: ReactNode;
  symbol: string;
  /** What the card is headed with, when not the symbol as saved: one form across the board (8058:JPX). */
  label?: string;
  ticker: TickerRecord | null;
  cachedFinancials: TickerFinancials | null;
  quoteEntry: QueryEntry<Quote> | null;
  chartEntry: QueryEntry<PricePoint[]> | null;
  width: number;
  height: number;
  showRightDivider: boolean;
  showBottomDivider: boolean;
  chartPeriod: PriceSparklinePeriod;
  valueFlashingEnabled: boolean;
  /** The board's keyboard cursor is on this card. */
  selected?: boolean;
  onSelect?: (symbol: string) => void;
  onOpen: (symbol: string) => void;
}) {
  const simplified = useAppLanguage() === "zh-CN";
  useReaderClockZone();
  const { nativePaneChrome, cellWidthPx = 8 } = useUiCapabilities();
  const selectionFill = useSelectionFill();
  const quote = resolveEntryData(quoteEntry) ?? cachedFinancials?.quote;
  useSavedCopyFooter(savedCopyAt(quote), !quoteEntry?.error);
  const queriedPriceHistory = resolveEntryData(chartEntry);
  const barHistory = queriedPriceHistory && queriedPriceHistory.length >= 2
    ? queriedPriceHistory
    : cachedFinancials?.priceHistory;
  const assetCategory = quote?.instrumentType ?? ticker?.metadata.assetCategory;
  // Completed bars end at the prior close; the live price closes the line and the stated range.
  const sparklineRef = useRef<PricePoint[] | undefined>(undefined);
  const priceHistory = useMemo(() => {
    if (!barHistory) return undefined;
    const next = followLiveSparklinePrice(barHistory, quote, { assetCategory, period: chartPeriod, previous: sparklineRef.current });
    sparklineRef.current = next;
    return next;
  }, [assetCategory, barHistory, chartPeriod, quote]);
  const flashFinancials = useMemo<TickerFinancials | null>(
    () => quote ? { quote, annualStatements: [], quarterlyStatements: [], priceHistory: [] } : null,
    [quote],
  );
  const flashDirection = useQuoteFlashDirection(flashFinancials, valueFlashingEnabled);
  // The headline is the regular session, which holds at its close; a pre-market or
  // after-hours print is its own line, measured from that close, as on the Overview.
  const display = getRegularSessionDisplay(quote);
  const extended = getExtendedSessionDisplay(quote);
  // Once the close is in, a tick moves only the extended print, so only that line flashes.
  const headlineHolds = getCompletedRegularSessionDisplay(quote) != null;
  const quoteStatus = resolveQuoteStatus(quoteEntry, symbol, quote);
  const quoteFailed = quoteStatus.failed && !!display;
  const navAsOf = formatQuoteNavAsOf(quote);
  // Each card says what its own price is as of (`CLOSED · 08:09 UTC` beside `CLOSED · Fri 21:00 UTC`, a close
  // dated at the close while its after-hours print says its own time); a fund says its NAV's date instead.
  const sessionAsOf = quoteStatus.ended ? null : sessionLine(formatQuoteSessionAsOf(quote))
    ?? (quoteStatus.stale && quote ? formatQuoteObservationClock(quoteHeadlineTime(quote)) : null);
  const changeColor = quoteFailed ? colors.textDim : priceColor(display?.change ?? 0);
  const headlineTick = headlineHolds ? undefined : flashDirection;
  const currency = quote?.currency || ticker?.metadata.currency || "USD";
  const stacked = width < 31;
  const compactQuoteFailure = quoteFailed && stacked && height <= 3;
  const compactNavAsOf = navAsOf && stacked && height <= 3;
  // One decimal count per instrument, so streamed ticks never narrow or widen the price column.
  const priceOptions = liveQuoteFormatOptions(quote, currency, assetCategory, cachedFinancials?.quoteMetadata?.instrumentType);
  const priceText = display ? formatMarketPriceWithCurrency(display.price, currency, priceOptions) : "";
  const compactPrice = compactQuoteFailure
    ? `${priceText} · ${monitorText(quoteStatus.ended ?? (quoteStatus.stale ? "STALE" : "ERROR"))}`
    : priceText;
  const missingLabel = quoteMonitorMissingChangeLabel(quote);
  const missingChange = missingLabel && monitorText(missingLabel);
  // A listing that no longer trades shows its last close alone: no move, not even a dash for one.
  // A Treasury yield moves in basis points, as `quote`, QQ's export and the lists give it: -5.4bp, not -1.06% -0.05.
  const move = display?.change;
  const noMove = !!quote?.delisting || (quote?.changeBasis === "none" && !missingChange) || (quote?.stale === true && move == null);
  const yieldMove = isYieldIndexSymbol(symbol) && move != null && Number.isFinite(move) ? formatBasisPoints(move, 1) : null;
  const changePercentText = display && !noMove && !missingChange && !yieldMove ? formatPercentRaw(display.changePercent) : "";
  const changeValueText = display && !noMove ? missingChange ?? yieldMove ?? formatSignedMarketPrice(display.change, priceOptions) : "";
  const priceColumnWidth = Math.max(displayWidth(priceText), displayWidth(changePercentText) + displayWidth(changeValueText) + 1);
  const nameMaxWidth = Math.max(10, width - priceColumnWidth - (nativePaneChrome ? 5 : 3));
  // The terminal sets the line beside the change, under the symbol (or after it in a
  // stacked card); the desktop gives it a row of its own under the name.
  const extendedRoom = nativePaneChrome
    ? (width * cellWidthPx - 24) / DESKTOP_DETAIL_CHAR_PX
    : stacked ? width - 3 - displayWidth(label) : width - 3 - priceColumnWidth;
  const extendedTime = formatExtendedPrintAsOf(quote);
  const extendedClock = formatQuoteObservationClock(extendedPrintTime(quote));
  const extendedTimes = [extendedTime, extendedClock];
  const extendedPriceText = extended ? formatMarketPriceWithCurrency(extended.price, currency, priceOptions) : "";
  const besideParts = display && extended
    ? extendedLineParts(extended, extendedPriceText, extendedTimes, (text) => displayWidth(text) <= extendedRoom)
    : null;
  const sparklineRange = resolvePriceSparklineRange(priceHistory, chartPeriod);
  // A price in 32nds already has a hyphen (104-16½), so its range reads "to".
  const rangeSeparator = priceOptions.priceBasis === "thirty-seconds" ? ` ${monitorText("to")} ` : " – ";
  const rangeLabel = sparklineRange
    ? `${monitorText(chartPeriod)} ${formatMarketPriceWithCurrency(sparklineRange.min, currency, priceOptions)}${rangeSeparator}${formatMarketPriceWithCurrency(sparklineRange.max, currency, priceOptions)}`
    : "";
  const sparklineWidth = Math.max(8, width - (nativePaneChrome ? displayWidth(rangeLabel) + 5 : 2));
  const trend = quoteTrend(display?.change);
  const terminalSparklineHeight = !nativePaneChrome && !stacked && height >= 4 ? 2 : 1;
  const statusRows = (quoteFailed && !compactQuoteFailure ? 1 : 0) + (navAsOf && !compactNavAsOf ? 1 : 0);
  const headerRows = stacked ? 3 : 2;
  // In three stacked rows a sparkline can paint over the first wide character of the change label.
  const protectChange = simplified && missingChange && height <= headerRows;
  const showTerminalSparkline = (!quoteFailed && !navAsOf && !protectChange)
    || height >= headerRows + statusRows + terminalSparklineHeight;
  const terminalRowsUsed = headerRows + statusRows + (perpetuals ? 1 : 0) + (showTerminalSparkline ? terminalSparklineHeight : 0);
  // The terminal gives the as-of line a row only where the card has one to spare: the sparkline keeps its rows.
  const showTerminalSessionAsOf = !!sessionAsOf && height >= terminalRowsUsed + 1;
  // A terminal print whose time does not fit beside the change takes a row of its own across the card, with its
  // time, where the card has one more to spare: `AH Sat 00:34 UTC $70.60 +1.35%` under `CLOSED · Fri 21:00 UTC`.
  const rowParts = !nativePaneChrome && display && extended && extendedTimes.some(Boolean) && !besideParts?.dated
    && height >= terminalRowsUsed + (showTerminalSessionAsOf ? 1 : 0) + 1
    ? extendedLineParts(extended, extendedPriceText, extendedTimes, (text) => displayWidth(text) <= width - 2)
    : null;
  const extendedRowParts = rowParts?.dated ? rowParts : null;
  const extendedParts = extendedRowParts ? null : besideParts;
  // Else a print whose line had no room for its time is dated on the as-of line only when it fits without clipping.
  const sessionRoom = nativePaneChrome ? extendedRoom : simplified ? width - 2 : Infinity;
  const appendedExtended = sessionAsOf && extended && extendedParts && !extendedParts.dated
    ? [extendedTime, extendedClock]
        .filter((value): value is string => !!value)
        .map((stamp) => `${sessionAsOf} · ${monitorText(EXTENDED_SESSION_MARKS[extended.session])} ${stamp}`)
        .find((line) => displayWidth(line) <= sessionRoom)
    : null;
  const sessionAsOfLine = appendedExtended ?? sessionAsOf;
  const desktopAsOf = nativePaneChrome ? navAsOf ?? sessionAsOfLine : null;
  // A desktop card says a listing no longer trades on a row of its own.
  const endedRow = nativePaneChrome && quoteFailed && !!quoteStatus.ended && !extendedParts;
  const extendedColor = quoteFailed ? colors.textDim : priceColor(extended?.change ?? 0);
  const extendedTick = headlineHolds ? flashDirection : undefined;
  // Figures sit over the sparkline, so the desktop rings them in the card colour.
  const figureHalo = { textShadow: `0 1px 2px ${colors.bg}` };
  // The card's title: a heading over the app's 12px name, under the 20px price.
  const desktopSymbolStyle = nativePaneChrome
    ? {
        fontSize: "var(--gloom-type-heading)",
        lineHeight: "18px",
      }
    : undefined;

  const handleMouseDown = useDoubleClickActivation<string>({
    onSelect,
    onActivate: onOpen,
  });
  // The terminal marks the cursor on the symbol, quieter while the board does
  // not have the keys; the desktop rings the card.
  const symbolFg = selected && !nativePaneChrome && selectionFill.lit ? colors.selectedText : colors.textBright;
  const symbolBg = selected && !nativePaneChrome ? selectionFill.bg : undefined;
  const renderPriceBlock = (headline: string, alignEnd: boolean) => (
    <>
      <FigureText fg={changeColor} tick={headlineTick} style={figureHalo}>{headline}</FigureText>
      <Box flexDirection="row" gap={1} justifyContent={alignEnd ? "flex-end" : undefined}>
        <FigureText part="sub" fg={changeColor} tick={headlineTick} style={figureHalo}>{changeValueText}</FigureText>
        <FigureText part="sub" fg={changeColor} tick={headlineTick} style={figureHalo}>{changePercentText}</FigureText>
      </Box>
    </>
  );

  return (
    <Box
      flexDirection="column"
      width={nativePaneChrome ? undefined : width}
      height={nativePaneChrome ? undefined : height}
      backgroundColor={colors.bg}
      paddingX={nativePaneChrome ? 0 : 1}
      paddingY={0}
      overflow="hidden"
      onMouseDown={(event: any) => {
        event.preventDefault?.();
        handleMouseDown(symbol, symbol, event);
      }}
      data-gloom-role="quote-monitor-card"
      data-gloom-symbol={label}
      style={nativePaneChrome ? {
        cursor: "pointer",
        position: "relative",
        width: "100%",
        height: "100%",
        padding: "var(--gloom-space-xs) var(--gloom-inset)",
        // The rules between the board's cards are the app's hairline.
        borderRight: showRightDivider ? "1px solid var(--gloom-hairline)" : undefined,
        borderBottom: showBottomDivider ? "1px solid var(--gloom-hairline)" : undefined,
        outline: selected ? `1px solid ${colors.borderFocused}` : undefined,
        outlineOffset: selected ? -1 : undefined,
      } : undefined}
    >
      {nativePaneChrome && display && (
        <PriceAreaSparklineBackground priceHistory={priceHistory} trend={trend} period={chartPeriod} insetTop={44} />
      )}
      {!display ? (
        <Box flexDirection="column" flexGrow={1} justifyContent="center">
          <Text attributes={TextAttributes.BOLD} fg={symbolFg} bg={symbolBg} style={desktopSymbolStyle}>
            {label}
          </Text>
          <Text fg={quoteStatus.ended ? colors.warning : quoteStatus.failed ? colors.negative : colors.textDim}>{quoteStatus.text}</Text>
        </Box>
      ) : nativePaneChrome ? (
        <Box
          flexGrow={1}
          style={{
            position: "relative",
            zIndex: 1,
            display: "grid",
            // The price keeps its natural width; the symbol/name column absorbs width pressure without pushing price or range off-card.
            gridTemplateColumns: "minmax(0, 1fr) auto",
            // The symbol and price, what the price is as of, an extended print, the range, a perpetual. Each row
            // keeps its line's height however short the card: a line cut for width (overflow hidden) counts for
            // no height in an `auto` row, and on a narrow board the as-of, after-hours and range lines drew over
            // one another ("After-Hours $155.90 -0." under the range, the as-of half hidden). The board gives the
            // card that height (QuoteMonitorPane).
            gridTemplateRows: `${CARD_LINE_ROW} ${CARD_LINE_ROW} minmax(min-content, 1fr) ${CARD_LINE_ROW} ${CARD_LINE_ROW}`,
            columnGap: "var(--gloom-space-md)",
            width: "100%",
            height: "100%",
          }}
        >
          <Box
            flexDirection="column"
            minWidth={0}
            style={{
              gridColumn: "1",
              gridRow: extendedParts || endedRow || desktopAsOf ? "1" : "1 / span 3",
              minWidth: 0,
              overflow: "hidden",
            }}
          >
            <Text attributes={TextAttributes.BOLD} fg={symbolFg} bg={symbolBg} style={{ ...desktopSymbolStyle, whiteSpace: "nowrap" }}>
              {label}
            </Text>
            {quoteFailed && !endedRow && (
              <Text fg={quoteStatus.ended ? colors.warning : colors.negative} style={{ fontSize: "var(--gloom-type-ui)", lineHeight: "14px" }}>
                {quoteStatus.text}
              </Text>
            )}
            {!quoteFailed && ticker?.metadata.name && (
              // No width of its own: the column is the symbol's, and the name is cut to it.
              <Text fg={colors.textDim} style={{ ...DESKTOP_META_LINE_STYLE, contain: "inline-size" }}>
                {ticker.metadata.name}
              </Text>
            )}
          </Box>

          <Box
            flexDirection="column"
            alignItems="flex-end"
            data-gloom-role="quote-monitor-price"
            style={{
              gridColumn: "2",
              gridRow: "1",
              justifySelf: "end",
              backgroundColor: colors.bg,
              borderRadius: "var(--gloom-radius-sm)",
              boxShadow: `0 0 0 2px ${colors.bg}`,
              paddingLeft: "var(--gloom-space-xs)",
              paddingBottom: 1,
            }}
          >
            {renderPriceBlock(priceText, true)}
          </Box>

          {desktopAsOf && (
            // Across the card under the name and the price; contain inline-size so a wide timestamp never expands the grid past the card.
            <Text
              fg={colors.textDim}
              style={{
                ...DESKTOP_META_LINE_STYLE,
                ...(simplified && { whiteSpace: "normal", wordBreak: "keep-all", textWrap: "balance" }),
                contain: "inline-size",
                width: "100%",
                minWidth: 0,
                gridColumn: "1 / -1",
                gridRow: "2",
                justifySelf: "start",
                ...backedLineStyle(),
              }}
            >
              {desktopAsOf}
            </Text>
          )}

          {endedRow && (
            // Under the price, across the card, so the date is never cut on a narrow card;
            // backed like the price so the sparkline does not run through it.
            <Text
              fg={colors.warning}
              style={{
                gridColumn: "1 / -1",
                gridRow: "3",
                justifySelf: "start",
                alignSelf: "start",
                contain: "inline-size",
                width: "100%",
                minWidth: 0,
                overflow: "hidden",
                textOverflow: "ellipsis",
                fontSize: "var(--gloom-type-ui)",
                lineHeight: "14px",
                whiteSpace: "nowrap",
                backgroundColor: colors.bg,
                borderRadius: "var(--gloom-radius-sm)",
                boxShadow: `0 0 0 2px ${colors.bg}`,
              }}
            >
              {quoteStatus.text}
            </Text>
          )}

          {extendedParts && (
            <ExtendedSessionLine
              parts={extendedParts}
              color={extendedColor}
              tick={extendedTick}
              desktopStyle={{
                gridColumn: "1 / -1",
                gridRow: "3",
                justifySelf: "start",
                alignSelf: "start",
                minWidth: 0,
                maxWidth: "100%",
                marginTop: 2,
                backgroundColor: colors.bg,
                boxShadow: `0 0 0 2px ${colors.bg}`,
                paddingRight: 2,
              }}
            />
          )}

          {perpetuals && <Box style={{ gridColumn: "1 / -1", gridRow: "5", alignSelf: "end", minWidth: 0, overflow: "hidden" }}>{perpetuals}</Box>}
          {rangeLabel && (
            <Text
              fg={colors.textDim}
              data-gloom-role="quote-monitor-range"
              style={{
                // Across the card, so a wide range never widens the price's column into the symbol's.
                gridColumn: "1 / -1",
                gridRow: "4",
                justifySelf: "end",
                alignSelf: "end",
                maxWidth: "100%",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                fontSize: "var(--gloom-type-ui)",
                lineHeight: "14px",
                backgroundColor: colors.bg,
                paddingLeft: "var(--gloom-space-xs)",
                paddingRight: 2,
                boxShadow: `0 0 0 2px ${colors.bg}`,
              }}
            >
              {rangeLabel}
            </Text>
          )}
        </Box>
      ) : (
        <Box flexDirection="column" flexGrow={1} justifyContent="flex-start">
          {stacked ? (
            <Box flexDirection="column">
              <Box flexDirection="row" gap={1} height={1} overflow="hidden">
                <Text attributes={TextAttributes.BOLD} fg={symbolFg} bg={symbolBg} style={desktopSymbolStyle}>
                  {label}
                </Text>
                {compactNavAsOf && <Text fg={colors.textDim}>{navAsOf}</Text>}
                {extendedParts && <ExtendedSessionLine parts={extendedParts} color={extendedColor} tick={extendedTick} />}
              </Box>
              <Box flexDirection="column">
                {renderPriceBlock(compactPrice, false)}
              </Box>
            </Box>
          ) : (
            <Box
              flexDirection="row"
              alignItems="flex-start"
              justifyContent="space-between"
              gap={1}
            >
              <Box flexDirection="column" flexGrow={1} minWidth={0}>
                <Text attributes={TextAttributes.BOLD} fg={symbolFg} bg={symbolBg} style={desktopSymbolStyle}>
                  {label}
                </Text>
                {extendedParts && <ExtendedSessionLine parts={extendedParts} color={extendedColor} tick={extendedTick} />}
                {nativePaneChrome && ticker?.metadata.name && width >= 36 && (
                  <Text
                    fg={colors.textDim}
                    style={{
                      fontSize: "var(--gloom-type-ui)",
                      lineHeight: "16px",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                    maxWidth={nameMaxWidth}
                  >
                    {ticker.metadata.name}
                  </Text>
                )}
              </Box>
              <Box flexDirection="column" alignItems="flex-end">
                {renderPriceBlock(priceText, true)}
              </Box>
            </Box>
          )}

          {quoteFailed && !compactQuoteFailure && (
            <Box height={1} overflow="hidden"><Text fg={quoteStatus.ended ? colors.warning : colors.negative}>{quoteStatus.text}</Text></Box>
          )}
          {navAsOf && !compactNavAsOf && (
            <Box height={1} overflow="hidden"><Text fg={colors.textDim}>{navAsOf}</Text></Box>
          )}
          {showTerminalSessionAsOf && sessionAsOfLine && (
            <Box height={1} overflow="hidden">
              <ClippedText
                text={simplified ? narrowSessionLine(sessionAsOfLine, width - 2) : sessionAsOfLine}
                width={Math.max(1, width - 2)}
                keepEnd={simplified ? sessionAsOfLine.match(/ \d{1,2}:\d{2} .+$/)?.[0] : null}
                fg={colors.textDim}
              />
            </Box>
          )}
          {extendedRowParts && <ExtendedSessionLine parts={extendedRowParts} color={extendedColor} tick={extendedTick} />}
          {perpetuals}
          {showTerminalSparkline && <Box height={terminalSparklineHeight} flexDirection="row" alignItems="center" gap={1}>
            <PriceSparkline
              priceHistory={priceHistory}
              width={sparklineWidth}
              height={terminalSparklineHeight}
              trend={trend}
              period={chartPeriod}
              area={!nativePaneChrome}
            />
            {nativePaneChrome && rangeLabel && (
              <Text fg={colors.textDim} style={{ fontSize: "var(--gloom-type-ui)", lineHeight: "14px" }}>
                {rangeLabel}
              </Text>
            )}
          </Box>}
        </Box>
      )}
    </Box>
  );
}
