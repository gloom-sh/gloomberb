import { rateLimitText } from "../rate-limit";
import { collectionListingKey, type collectionNames } from "../../../../../tickers/collection-names";
import type { ReactNode } from "react";
import { useMemo, useRef } from "react";
import { Box, Text, TextAttributes, useUiCapabilities } from "../../../../../ui";
import type { PricePoint, Quote, TickerFinancials } from "../../../../../types/financials";
import type { TickerRecord } from "../../../../../types/ticker";
import type { QueryEntry } from "../../../../../market-data/result-types";
import { awaitsRefresh } from "../../../../../market-data/coordinator/entries";
import { quoteFailureKind } from "../../../../../market-data/coordinator/quotes";
import { resolveEntryData } from "../../../../../market-data/selectors";
import { useDoubleClickActivation } from "../../../../../components/use-double-click-activation";
import { FigureText } from "../../../../../components/ui/figure";
import { tickTextProps, type PriceTick } from "../../../../../components/ui/tick";
import { colors, priceColor } from "../../../../../theme/colors";
import { TYPE } from "../../../../../theme/ui-tokens";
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
import { getLanguage, t } from "../../../../../i18n";
import { useAppLanguage } from "../../../../../i18n/react";
import { scopedTemplate, scopedText } from "../../../../../i18n/scoped-display";
import { formatReaderTime } from "../../../../../utils/utc-time";
import { useReaderClockZone } from "../../../../../components/use-reader-clock-zone";
import { isQuoteStaleForDisplay } from "../../../../../market-data/quotes/freshness";
import { delistingLabel, delistingStateLabel } from "../../../../../market-data/quotes/delisting";
import { formatExtendedPrintAsOf, formatQuoteNavAsOf, formatQuoteObservationClock, formatQuoteSessionAsOf } from "../../../../../market-data/quotes/time";
import { ClippedText } from "../../../../../components/ui/display";
import { useSelectionFill } from "../../../../../components/ui/selection-fill";
import { useQuoteFlashDirection } from "../../../../../components/quote-flash";
import { useSavedCopyFooter } from "../../../../../components/layout/pane/footer/registration";
import { savedCopiesRefreshing, savedCopyAt } from "../../../../../data/saved-copies";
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
export function extendedLineParts(
  extended: ExtendedSessionDisplay,
  priceText: string,
  times: readonly (string | null | undefined)[],
  room: number,
  kind: Quote["overnightPriceKind"],
  { headingRoom = 0, wrapFigures = false, percent = true }: { headingRoom?: number; wrapFigures?: boolean; percent?: boolean } = {},
): { label: string; figures: string; dated: boolean; heading?: string; stacked?: boolean } | null {
  // 盘后 is two cells wider than AH: where only the letters leave room for the print's time, the time stays.
  const mark = EXTENDED_SESSION_MARKS[extended.session];
  const full = extendedSessionLineLabel(extended, t);
  // A bare ON cannot distinguish an indicative midpoint from a trade. Never infer a trade
  // from missing provenance: older quotes only carried the session.
  const trade = getLanguage() === "zh-CN" ? monitorText("Overnight trade") : `${full} trade`;
  const labels = kind === "mark" ? [full, "ON mid"]
    : kind === "trade" ? [trade, "ON trade", "ON trd"]
    : [full, monitorText(mark), mark];
  const figures = percent ? `${priceText} ${formatPercentRaw(extended.changePercent)}` : priceText;
  const uniqueTimes = [...new Set(times.filter((value): value is string => !!value))];
  const labelRoom = room - displayWidth(figures) - 1;
  const short = labels.find((label) => displayWidth(label) <= labelRoom);
  const heading = kind && labels.find((label) => displayWidth(label) <= headingRoom);
  for (const time of uniqueTimes) {
    const timeWidth = displayWidth(time);
    const label = labels.find((text) => displayWidth(text) + 1 + timeWidth <= labelRoom);
    if (label) return { label: `${label} ${time}`, figures, dated: true };
    // The left of the change row is free above a full-width print. Keep the
    // print's clock with its figures even if the session needs that space.
    if (heading && timeWidth <= labelRoom) return { heading, label: time, figures, dated: true };
  }
  // A web grid row or a spare terminal line can hold a clock above the figures.
  if (wrapFigures && kind && displayWidth(figures) <= room) {
    for (const time of uniqueTimes) {
      const label = labels.find((text) => displayWidth(`${text} ${time}`) <= room);
      if (label) return { label: `${label} ${time}`, figures, dated: true, stacked: true };
    }
  }
  if (short && heading) {
    const stamp = uniqueTimes.find((time) => displayWidth(`${mark} ${time}`) <= headingRoom);
    if (stamp) return { heading: `${mark} ${stamp}`, label: short, figures, dated: true };
  }
  if (short) return { label: short, figures, dated: false };
  return heading && displayWidth(mark) <= labelRoom ? { heading, label: mark, figures, dated: false } : null;
}

/** The overnight heading sits after the symbol when stacked, below it otherwise.
 * Leave both insets and the gap so a wrapping symbol cannot push the heading out. */
export function terminalQuoteHeader(width: number, symbolWidth: number, figuresWidth: number, overnight: boolean) {
  const available = width - 3;
  const stacked = overnight ? symbolWidth + figuresWidth > available : width < 31;
  return { stacked, room: Math.max(0, available - (stacked ? symbolWidth : figuresWidth)) };
}

/**
 * A known overnight print on a short terminal card whose spare rows hold the warning and the close's time: beside
 * the change, else after the symbol with the regular figures on one line below. Its percent goes only where neither holds it.
 */
function squeezedPrint(
  rooms: { change: number; symbol: number },
  fit: (room: number, percent: boolean) => ReturnType<typeof extendedLineParts>,
) {
  for (const percent of [true, false]) {
    for (const line of ["change", "symbol"] as const) {
      const parts = fit(rooms[line], percent);
      if (parts) return { line, parts };
    }
  }
  return null;
}

const DESKTOP_DETAIL_TEXT_STYLE = { fontSize: "var(--gloom-type-ui)", lineHeight: "14px", whiteSpace: "nowrap" };

/** The card colour left of the desktop price, over the sparkline. */
const PRICE_BACKING_INSET = "var(--gloom-space-xs)";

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
  parts: { label: string; figures: string; stacked?: boolean };
  color: string;
  tick?: PriceTick;
  /** Placement on the desktop card's grid; the terminal gives the line one row. */
  desktopStyle?: Record<string, string | number | undefined>;
}) {
  const textStyle = desktopStyle ? DESKTOP_DETAIL_TEXT_STYLE : undefined;
  return (
    <Box flexDirection={parts.stacked ? "column" : "row"} gap={parts.stacked ? 0 : 1} height={desktopStyle ? undefined : parts.stacked ? 2 : 1} overflow="hidden" style={desktopStyle}>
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

function resolveQuoteStatus(entry: QueryEntry<Quote> | null, symbol: string, quote: Quote | null | undefined, simplified: boolean): QuoteStatus {
  const error = entry?.error;
  if (error) {
    if (simplified) {
      const retry = rateLimitText(error);
      if (retry) return { failed: true, text: retry };
      switch (quoteFailureKind(error)) {
        case "offline": return { failed: true, text: t("Gloom couldn't reach its data service") };
        case "TIMEOUT": return { failed: true, text: monitorText("Quote request timed out") };
        case "UPSTREAM_ERROR": return { failed: true, text: monitorText("The source did not answer") };
        case "empty": return { failed: true, text: monitorText("No quote provider available") };
        case "unknown-symbol": return { failed: true, text: scopedTemplate("quote-monitor:", "{symbol} not recognized", { symbol }) };
        case "provider": return { failed: true, text: error.message || monitorText("Quote unavailable") };
      }
    }
    return UNKNOWN_SYMBOL_REASONS.has(error.reasonCode)
      ? { failed: true, text: scopedTemplate("quote-monitor:", "{symbol} not recognized", { symbol }) }
      : { failed: true, text: error.message || monitorText("Quote unavailable") };
  }
  if (quote?.delisting) return { failed: true, text: delistingLabel(quote.delisting), stale: true, ended: delistingStateLabel(quote.delisting) };
  if (isQuoteStaleForDisplay(quote)) return { failed: true, text: monitorText("Stale quote"), stale: true };
  if (entry?.phase === "ready") return { failed: false, text: monitorText("No quote data") };
  return { failed: false, text: monitorText("Loading quote...") };
}

/**
 * The desktop price: the title's size, or the symbol's where the two do not fit side by side on the card. Both are set
 * in one monospace face, so CSS picks the size from their characters (`ch` of the title's) and the card's own width
 * (`cqi`): nothing is measured, whatever a tick or a resize brings.
 */
function headlineFontSize(label: string, price: string, gap: string): string {
  const symbol = `${displayWidth(label) * TYPE.heading / TYPE.title}ch * var(--gloom-font-scale)`;
  const needed = `${symbol} + ${gap} + ${PRICE_BACKING_INSET} + ${displayWidth(price)}ch`;
  // Steep enough to be a step between the two sizes, with the larger one where the room is exact.
  return `clamp(${TYPE.heading}px, (100cqi - (${needed}) + 0.02px) * 1000, ${TYPE.title}px)`;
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
  nameRecord = ticker,
  lookup,
}: {
  perpetuals?: ReactNode;
  symbol: string;
  /** What the card is headed with, when not the symbol as saved: one form across the board (8058:JPX). */
  label?: string;
  nameRecord?: TickerRecord | null;
  lookup?: Awaited<ReturnType<typeof collectionNames>> | null;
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
  const savedAt = savedCopyAt(quote);
  useSavedCopyFooter(savedAt, savedAt != null && (awaitsRefresh(quoteEntry) || savedCopiesRefreshing([quote])));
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
  const quoteStatus = resolveQuoteStatus(quoteEntry, symbol, quote, simplified);
  const quoteFailed = quoteStatus.failed && !!display;
  const navAsOf = formatQuoteNavAsOf(quote);
  // Each card says what its own price is as of (`CLOSED · 08:09 UTC` beside `CLOSED · Fri 21:00 UTC`, a close
  // dated at the close while its after-hours print says its own time); a fund says its NAV's date instead.
  const sessionAsOf = quoteStatus.ended ? null : sessionLine(formatQuoteSessionAsOf(quote))
    ?? (quoteStatus.stale && quote ? formatQuoteObservationClock(quoteHeadlineTime(quote)) : null);
  const changeColor = quoteFailed ? colors.textDim : priceColor(display?.change ?? 0);
  const headlineTick = headlineHolds ? undefined : flashDirection;
  const currency = quote?.currency || ticker?.metadata.currency || "USD";
  // One decimal count per instrument, so streamed ticks never narrow or widen the price column.
  const priceOptions = liveQuoteFormatOptions(quote, currency, assetCategory, cachedFinancials?.quoteMetadata?.instrumentType);
  const priceText = display ? formatMarketPriceWithCurrency(display.price, currency, priceOptions) : "";
  const missingLabel = quoteMonitorMissingChangeLabel(quote);
  const missingChange = missingLabel && monitorText(missingLabel);
  // A listing that no longer trades shows its last close alone: no move, not even a dash for one.
  // A Treasury yield moves in basis points, as `quote`, QQ's export and the lists give it: -5.4bp, not -1.06% -0.05.
  const move = display?.change;
  const noMove = !!quote?.delisting || (quote?.changeBasis === "none" && !missingChange) || (quote?.stale === true && move == null);
  const yieldMove = isYieldIndexSymbol(symbol) && move != null && Number.isFinite(move) ? formatBasisPoints(move, 1) : null;
  const changePercentText = display && !noMove && !missingChange && !yieldMove ? formatPercentRaw(display.changePercent) : "";
  const changeValueText = display && !noMove ? missingChange ?? yieldMove ?? formatSignedMarketPrice(display.change, priceOptions) : "";
  const changeWidth = displayWidth(changePercentText) + displayWidth(changeValueText) + 1;
  const priceColumnWidth = Math.max(displayWidth(priceText), changeWidth);
  const kind = extended?.session === "OVERNIGHT" ? quote?.overnightPriceKind : undefined;
  const compactQuoteFailure = quoteFailed && height <= 3 && (width < 31 || (!!kind && !nativePaneChrome));
  const compactNavAsOf = navAsOf && width < 31 && height <= 3;
  const compactPrice = compactQuoteFailure
    ? `${priceText} · ${monitorText(quoteStatus.ended ?? (quoteStatus.stale ? "STALE" : "ERROR"))}`
    : priceText;
  const headerWidth = Math.max(priceColumnWidth, displayWidth(compactPrice));
  const header = terminalQuoteHeader(width, displayWidth(label), headerWidth, !!kind && !nativePaneChrome && !compactNavAsOf);
  const nameMaxWidth = Math.max(10, width - priceColumnWidth - (nativePaneChrome ? 5 : 3));
  // The terminal sets the line beside the change, under the symbol (or after it in a
  // stacked card); the desktop gives it a row of its own under the name.
  const extendedRoom = nativePaneChrome
    ? (width * cellWidthPx - 24) / DESKTOP_DETAIL_CHAR_PX
    : header.room;
  const extendedTime = formatExtendedPrintAsOf(quote);
  const printTime = extendedPrintTime(quote);
  const extendedClock = formatQuoteObservationClock(printTime);
  const compactDate = kind && printTime != null ? formatReaderTime(Math.min(printTime, Date.now())) : null;
  const extendedTimes = [extendedTime, compactDate, extendedClock];
  const extendedPriceText = extended ? formatMarketPriceWithCurrency(extended.price, currency, priceOptions) : "";
  const besideParts = display && extended
    ? extendedLineParts(extended, extendedPriceText, extendedTimes, extendedRoom, kind, { wrapFigures: nativePaneChrome })
    : null;
  const sparklineRange = resolvePriceSparklineRange(priceHistory, chartPeriod);
  // A price in 32nds already has a hyphen (104-16½), so its range reads "to".
  const rangeSeparator = priceOptions.priceBasis === "thirty-seconds" ? ` ${monitorText("to")} ` : " – ";
  const rangeLabel = sparklineRange
    ? `${monitorText(chartPeriod)} ${formatMarketPriceWithCurrency(sparklineRange.min, currency, priceOptions)}${rangeSeparator}${formatMarketPriceWithCurrency(sparklineRange.max, currency, priceOptions)}`
    : "";
  const sparklineWidth = Math.max(8, width - (nativePaneChrome ? displayWidth(rangeLabel) + 5 : 2));
  const trend = quoteTrend(display?.change);
  const preferredSparklineHeight = !nativePaneChrome && width >= 31 && height >= 4 ? 2 : 1;
  const statusRows = (quoteFailed && !compactQuoteFailure ? 1 : 0) + (navAsOf && !compactNavAsOf ? 1 : 0);
  // A long symbol can keep its own line if the regular figures fit together below it.
  const closeFitsOneLine = kind && !nativePaneChrome && !compactNavAsOf
    && displayWidth(compactPrice) + 1 + changeWidth <= width - 2;
  const headerRows = header.stacked && !closeFitsOneLine ? 3 : 2;
  // In three stacked rows a sparkline can paint over the first wide character of the change label.
  const protectChange = simplified && missingChange && height <= headerRows;
  const fixedRows = headerRows + statusRows + (perpetuals ? 1 : 0);
  const spareRows = height - fixedRows;
  const canDrawSparkline = (!quoteFailed && !navAsOf && !protectChange)
    || height >= headerRows + statusRows + preferredSparklineHeight;
  const sparkRows = canDrawSparkline ? preferredSparklineHeight : 0;
  const showTerminalSessionAsOf = !!sessionAsOf && spareRows > sparkRows;
  const available = spareRows - (showTerminalSessionAsOf ? 1 : 0);
  const rowPrint = (percent: boolean) => extended && extendedLineParts(extended, extendedPriceText, extendedTimes, width - 2, kind, {
    headingRoom: compactNavAsOf ? 0 : extendedRoom,
    wrapFigures: available > 1,
    percent,
  });
  // A known overnight price takes priority over a sparkline row, but never the close's
  // own timestamp. Other sessions keep their existing row budget.
  const rowParts = !nativePaneChrome && display && extended && !besideParts?.dated
    && (extendedTimes.some(Boolean) || !besideParts)
    && available > (kind ? 0 : sparkRows)
    ? rowPrint(true) ?? (kind && !besideParts ? rowPrint(false) : null)
    : null;
  const extendedRowParts = rowParts?.dated || (kind && !besideParts) ? rowParts : null;
  const squeezed = kind && !nativePaneChrome && !compactNavAsOf && display && extended && !extendedRowParts && !besideParts
    ? squeezedPrint({
        change: displayWidth(label) + 1 + displayWidth(compactPrice) <= width - 2 ? width - 3 - changeWidth : 0,
        symbol: closeFitsOneLine ? width - 3 - displayWidth(label) : 0,
      }, (room, percent) => extendedLineParts(extended, extendedPriceText, extendedTimes, room, kind, { percent }))
    : null;
  const stacked = header.stacked || squeezed?.line === "symbol";
  const inlineClose = stacked && closeFitsOneLine;
  const extendedParts = extendedRowParts ? null : besideParts ?? squeezed?.parts;
  const printRows = extendedRowParts?.stacked ? 2 : 1;
  const terminalSparklineHeight = extendedRowParts ? Math.min(sparkRows, available - printRows) : sparkRows;
  const showTerminalSparkline = terminalSparklineHeight > 0;
  // Else a print whose line had no room for its time is dated on the as-of line.
  const datedSessionLines = sessionAsOf && extended && extendedParts && !extendedParts.dated
    ? [extendedTime, extendedClock]
        .filter((value): value is string => !!value)
        .map((stamp) => `${sessionAsOf} · ${monitorText(EXTENDED_SESSION_MARKS[extended.session])} ${stamp}`)
    : [];
  const wholeSessionLine = datedSessionLines.find((line) => displayWidth(line) <= (nativePaneChrome ? extendedRoom : width - 2));
  // Outside Simplified Chinese a terminal card cuts the longest stamp, unless a known print's clock fits whole.
  const cutsSessionLine = !nativePaneChrome && !simplified && !squeezed && !(kind && wholeSessionLine);
  const sessionAsOfLine = (cutsSessionLine ? datedSessionLines[0] : wholeSessionLine) ?? sessionAsOf;
  const metadata = nameRecord?.metadata;
  const key = simplified && lookup && metadata && display && !quoteStatus.failed
    ? collectionListingKey(symbol, metadata.exchange) : null;
  const localName = key && nameRecord && collectionListingKey(nameRecord.metadata.ticker, nameRecord.metadata.exchange) === key
    ? lookup?.(nameRecord, quote) : undefined;
  const displayName = localName ?? ticker?.metadata.name;
  // Use only free cells. An extended print or a compact NAV date owns its existing line.
  const room = stacked ? width - 2 : width - 3 - priceColumnWidth;
  const name = !nativePaneChrome && !extendedParts && !extendedRowParts?.heading && !compactNavAsOf ? localName : undefined;
  const beside = name && displayWidth(label) + 1 + displayWidth(name) <= room;
  const heading = beside ? `${label} ${name}` : label;
  const below = name && !stacked && !beside && displayWidth(name) <= room;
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
  const headerGap = localName ? "var(--gloom-space-sm)" : "var(--gloom-space-md)";
  const headlineStyle = nativePaneChrome
    ? { ...figureHalo, fontSize: headlineFontSize(label, priceText, headerGap) }
    : figureHalo;
  const renderHeadline = (headline: string) => (
    <FigureText fg={changeColor} tick={headlineTick} style={headlineStyle}>{headline}</FigureText>
  );
  const renderChange = (alignEnd: boolean) => (
    <Box flexDirection="row" gap={1} justifyContent={alignEnd ? "flex-end" : undefined}>
      <FigureText part="sub" fg={changeColor} tick={headlineTick} style={figureHalo}>{changeValueText}</FigureText>
      <FigureText part="sub" fg={changeColor} tick={headlineTick} style={figureHalo}>{changePercentText}</FigureText>
    </Box>
  );
  const renderPriceBlock = (headline: string, alignEnd: boolean) => (
    <>
      {renderHeadline(headline)}
      {renderChange(alignEnd)}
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
            gridTemplateColumns: "minmax(0, 1fr)",
            // The symbol and price, what the price is as of, an extended print, the range, a perpetual. Each row
            // keeps its line's height however short the card: a line cut for width (overflow hidden) counts for
            // no height in an `auto` row, and on a narrow board the as-of, after-hours and range lines drew over
            // one another ("After-Hours $155.90 -0." under the range, the as-of half hidden). The board gives the
            // card that height (QuoteMonitorPane).
            gridTemplateRows: `${CARD_LINE_ROW} ${CARD_LINE_ROW} minmax(min-content, 1fr) ${CARD_LINE_ROW} ${CARD_LINE_ROW}`,
            containerType: "inline-size",
            width: "100%",
            height: "100%",
          }}
        >
          {/* The price goes under the symbol only where the two do not fit side by side. What else stands under the
              symbol is cut to the room beside the price, so a long name or error never moves it. */}
          <Box flexDirection="row" flexWrap="wrap" style={{ gridRow: "1", columnGap: headerGap }}>
            <Box flexDirection="column" flexGrow={1} style={{ maxWidth: "100%", overflow: "hidden" }}>
              <Text attributes={TextAttributes.BOLD} fg={symbolFg} bg={symbolBg} style={{ ...desktopSymbolStyle, whiteSpace: "normal", overflowWrap: "anywhere" }}>
                {label}
              </Text>
              {quoteFailed && !endedRow && (
                <Text fg={quoteStatus.ended ? colors.warning : colors.negative} style={{ fontSize: "var(--gloom-type-ui)", lineHeight: "14px", contain: "inline-size" }}>
                  {quoteStatus.text}
                </Text>
              )}
              {!quoteFailed && displayName && (
                <Text fg={colors.textDim} title={localName} style={{ ...DESKTOP_META_LINE_STYLE, contain: "inline-size" }}>
                  {displayName}
                </Text>
              )}
            </Box>
            <Box
              flexDirection="column"
              alignItems="flex-end"
              data-gloom-role="quote-monitor-price"
              style={{
                marginLeft: "auto",
                flexShrink: 0,
                // One title-size character is a `ch` for the price inside (headlineFontSize).
                fontSize: `${TYPE.title}px`,
                backgroundColor: colors.bg,
                borderRadius: "var(--gloom-radius-sm)",
                boxShadow: `0 0 0 2px ${colors.bg}`,
                paddingLeft: PRICE_BACKING_INSET,
                paddingBottom: 1,
              }}
            >
              {renderPriceBlock(priceText, true)}
            </Box>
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
          {squeezed?.line === "change" ? (
            // Line by line, not in columns: a long symbol wider than the room beside the change still has the price's line.
            <>
              <Box flexDirection="row" gap={1} height={1} justifyContent="space-between" overflow="hidden">
                <Text attributes={TextAttributes.BOLD} fg={symbolFg} bg={symbolBg}>{label}</Text>
                {renderHeadline(compactPrice)}
              </Box>
              <Box flexDirection="row" gap={1} height={1} justifyContent="space-between" overflow="hidden">
                <ExtendedSessionLine parts={squeezed.parts} color={extendedColor} tick={extendedTick} />
                {renderChange(true)}
              </Box>
            </>
          ) : stacked ? (
            <Box flexDirection="column">
              <Box flexDirection="row" gap={1} height={1} overflow="hidden">
                <Text attributes={TextAttributes.BOLD} fg={symbolFg} bg={symbolBg} style={desktopSymbolStyle}>
                  {heading}
                </Text>
                {compactNavAsOf && <Text fg={colors.textDim}>{navAsOf}</Text>}
                {extendedRowParts?.heading && <Text fg={colors.textDim}>{extendedRowParts.heading}</Text>}
                {extendedParts && <ExtendedSessionLine parts={extendedParts} color={extendedColor} tick={extendedTick} />}
              </Box>
              <Box flexDirection={inlineClose ? "row" : "column"} justifyContent={inlineClose ? "space-between" : undefined}>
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
                  {heading}
                </Text>
                {extendedRowParts?.heading && <Text fg={colors.textDim}>{extendedRowParts.heading}</Text>}
                {extendedParts && <ExtendedSessionLine parts={extendedParts} color={extendedColor} tick={extendedTick} />}
                {below && <Text fg={colors.textDim}>{name}</Text>}
                {nativePaneChrome && displayName && width >= 36 && (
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
                    {displayName}
                  </Text>
                )}
              </Box>
              <Box flexDirection="column" alignItems="flex-end">
                {renderPriceBlock(compactPrice, true)}
              </Box>
            </Box>
          )}

          {extendedRowParts?.heading && <ExtendedSessionLine parts={extendedRowParts} color={extendedColor} tick={extendedTick} />}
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
          {extendedRowParts && !extendedRowParts.heading && <ExtendedSessionLine parts={extendedRowParts} color={extendedColor} tick={extendedTick} />}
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
