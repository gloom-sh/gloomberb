import { useAppLanguage } from "../../../../../i18n/react";
import { scopedText } from "../../../../../i18n/scoped-display";
import { useAsyncResource } from "../../../../../react/async-resource";
import { collectionListingKey, collectionNames, nameDirectories } from "../../../../../tickers/collection-names";
import { logFailure } from "../../../../../utils/log-failure";
import { PerpEquityRow } from "../../../crypto/perps/equity-row";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Box, useRendererHost, useUiCapabilities } from "../../../../../ui";
import type { PaneProps } from "../../../../../types/plugin";
import { TICKER_RESEARCH_PANE_ID } from "../../../../../types/config";
import type { QuoteSubscriptionTarget } from "../../../../../types/data-provider";
import type { TickerRecord } from "../../../../../types/ticker";
import type { ChartRequest, InstrumentRef } from "../../../../../market-data/request-types";
import { instrumentFromTicker, quoteSubscriptionTargetFromTicker } from "../../../../../market-data/request-types";
import { getSharedMarketDataCoordinator } from "../../../../../market-data/coordinator";
import { buildChartKey, buildQuoteKey, resolveEntryData } from "../../../../../market-data/selectors";
import { DEFAULT_LIVE_CHART_REFRESH_INTERVAL_MS, useChartQueries, useTickerFinancialsMap } from "../../../../../market-data/hooks";
import { useAppSelector, usePaneInstance, usePaneTicker, useUpdateTickerListPane } from "../../../../../state/app/context";
import { useLiveQuoteEntries } from "../../../../../state/hooks/quote-streaming";
import { usePluginAppActions, usePluginTickerActions } from "../../../../runtime";
import { colors } from "../../../../../theme/colors";
import { EmptyState, usePaneFooter } from "../../../../../components";
import { QUOTE_MONITOR_MAX_TICKERS } from "../../../../../tickers/list";
import { savedListingKey } from "../../../../../tickers/saved-listing";
import { usePaneTickerList } from "../../../shared/pane-ticker-list";
import { buildQuoteMonitorPaneTitle, getQuoteMonitorPaneSettings } from "../settings";
import { useShortcut, type KeyEventLike } from "../../../../../react/input";
import { isPlainKey } from "../../../../../utils/keyboard";
import { QuoteMonitorCard } from "./card";
import { displayTickerKey, parsePublicTickerKey, publicTickerKey } from "../../../../../utils/exchanges";
import { listingAbroadVenue } from "../../../../../utils/sec";
import { useLiveStreamingSetting } from "../../../../../state/hooks/live-streaming";
import { registerPaneTableExporter } from "../../../../../state/pane-table-export-registry";
import { quoteMonitorCsv } from "./export";
import { getSharedRegistry } from "../../../../registry";

/**
 * One label form across a board: a listing abroad with its venue (8058:JPX), whether it was typed so
 * or added from a row saved under its bare code, and a US listing, an index or a pair as its symbol.
 */
function quoteMonitorLabel(symbol: string, ticker: TickerRecord | null): string {
  // By the venue's own code (9992:HKEX), as titles and the CLI name it; the card stays bound to the key as saved.
  if (parsePublicTickerKey(symbol).exchange) return displayTickerKey(symbol);
  if (/^\^|=|-USD$/i.test(symbol)) return symbol;
  const exchange = ticker?.metadata.exchange;
  return exchange && listingAbroadVenue(publicTickerKey(symbol, exchange)) ? displayTickerKey(publicTickerKey(symbol, exchange)) : symbol;
}

interface BoardEntry {
  symbol: string;
  /** What the card is headed with (quoteMonitorLabel). */
  label: string;
  ticker: TickerRecord | null;
  instrument: InstrumentRef | null;
  chartRequest: ChartRequest | null;
  quoteKey: string | null;
}

function chunkEntries(entries: BoardEntry[], columns: number): BoardEntry[][] {
  const rows: BoardEntry[][] = [];
  for (let index = 0; index < entries.length; index += columns) {
    rows.push(entries.slice(index, index + columns));
  }
  return rows;
}

function resolveGridColumnCount(symbolCount: number, width: number, height: number, nativePaneChrome: boolean): number {
  if (symbolCount <= 1) return 1;

  const contentWidth = Math.max(1, width - (nativePaneChrome ? 0 : 2));
  const contentHeight = Math.max(1, height);
  const minimumCellWidth = nativePaneChrome ? 34 : 28;
  const minimumCellHeight = nativePaneChrome ? 4 : 3;
  const maxColumns = Math.max(1, Math.min(symbolCount, Math.floor(contentWidth / minimumCellWidth)));
  const targetAspect = nativePaneChrome ? 5.5 : 4.5;
  let bestColumns = 1;
  let bestScore = Number.POSITIVE_INFINITY;

  for (let columns = 1; columns <= maxColumns; columns++) {
    const rows = Math.ceil(symbolCount / columns);
    const cellWidth = Math.floor(contentWidth / columns);
    const cellHeight = Math.floor(contentHeight / rows);
    const aspect = cellWidth / Math.max(1, cellHeight);
    const emptySlots = columns * rows - symbolCount;
    const widthPenalty = cellWidth < minimumCellWidth ? (minimumCellWidth - cellWidth) * 0.5 : 0;
    const heightPenalty = cellHeight < minimumCellHeight ? (minimumCellHeight - cellHeight) * 1.4 : 0;
    const score = Math.abs(Math.log(aspect / targetAspect))
      + emptySlots * 0.35
      + widthPenalty
      + heightPenalty
      - columns * 0.03;
    if (score < bestScore) {
      bestScore = score;
      bestColumns = columns;
    }
  }

  return bestColumns;
}

type GridCursorMove = "left" | "right" | "up" | "down" | "first" | "last";

function quoteMonitorCursorMove(event: KeyEventLike): GridCursorMove | "open" | null {
  if (isPlainKey(event, "h", "left")) return "left";
  if (isPlainKey(event, "l", "right")) return "right";
  if (isPlainKey(event, "k", "up")) return "up";
  if (isPlainKey(event, "j", "down")) return "down";
  if (isPlainKey(event, "home")) return "first";
  if (isPlainKey(event, "end")) return "last";
  if (isPlainKey(event, "enter", "return")) return "open";
  return null;
}

/** The card a move lands on in a grid filled row by row. */
function moveGridCursor(index: number, count: number, columns: number, move: GridCursorMove): number {
  if (count <= 0) return 0;
  const last = count - 1;
  const current = Math.max(0, Math.min(last, index));
  const width = Math.max(1, columns);
  switch (move) {
    case "left": return Math.max(0, current - 1);
    case "right": return Math.min(last, current + 1);
    case "up": return current - width >= 0 ? current - width : current;
    case "down":
      if (current + width <= last) return current + width;
      return Math.floor(current / width) < Math.floor(last / width) ? last : current;
    case "first": return 0;
    case "last": return last;
  }
}

/** Desktop cards keep a 30-cell (240px) minimum, room for the symbol beside a
 * four-figure price once the name gives way, and the rows share the cards
 * evenly: six tickers that fit five across lay out 3x2, not 5+1. */
const DESKTOP_MIN_CARD_CELLS = 30;

function resolveDesktopGridColumnCount(symbolCount: number, width: number): number {
  const maxColumns = Math.max(1, Math.min(symbolCount, Math.floor(width / DESKTOP_MIN_CARD_CELLS)));
  return Math.ceil(symbolCount / Math.ceil(symbolCount / maxColumns));
}

/** Scrolls the desktop board, and nothing else: `scrollIntoView` would also move the workspace around a pane partly off it. */
function revealCard(boardId: string, index: number): void {
  const board = document.getElementById(boardId);
  const card = board?.children[index];
  if (!board || !card) return;
  const view = board.getBoundingClientRect();
  const box = card.getBoundingClientRect();
  const above = box.top - view.top;
  const below = box.bottom - view.bottom;
  // Whole pixels, and enough of them: WebKit drops the fraction, which hid the edge of the selection's ring.
  if (above < 0) board.scrollTop += Math.floor(above);
  else if (below > 0) board.scrollTop += Math.ceil(Math.min(above, below));
}

export function QuoteMonitorPane({ paneId, focused, width, height }: PaneProps) {
  const pane = usePaneInstance();
  const { symbol: fallbackSymbol, ticker: fallbackTicker } = usePaneTicker();
  const liveStreaming = useLiveStreamingSetting();
  const settings = useMemo(
    () => getQuoteMonitorPaneSettings(pane?.settings, fallbackSymbol),
    [fallbackSymbol, pane?.settings],
  );
  const symbols = settings.symbols;
  const financialsBySymbol = useAppSelector((state) => state.financials);
  const tickersBySymbol = useAppSelector((state) => state.tickers);
  const valueFlashingEnabled = useAppSelector((state) => state.config.valueFlashingEnabled);
  // One board-wide subscription and one board-wide history batch.
  const boardEntries = useMemo<BoardEntry[]>(() => symbols.map((symbol) => {
    const own = tickersBySymbol.get(symbol) ?? (fallbackTicker?.metadata.ticker === symbol ? fallbackTicker : null);
    const ticker = own ?? tickersBySymbol.get(savedListingKey(tickersBySymbol, symbol)) ?? null;
    const instrument = instrumentFromTicker(ticker, symbol);
    const chartRequest: ChartRequest | null = instrument
      ? { instrument, bufferRange: settings.chartPeriod, granularity: "range" }
      : null;
    return {
      symbol,
      // A row saved under another spelling names and values the card, which stays headed as it was added.
      label: quoteMonitorLabel(symbol, own),
      ticker,
      instrument,
      chartRequest,
      quoteKey: instrument ? buildQuoteKey(instrument) : null,
    };
  }), [fallbackTicker, settings.chartPeriod, symbols, tickersBySymbol]);
  const streamingTargets = useMemo<QuoteSubscriptionTarget[]>(() => {
    const targets: QuoteSubscriptionTarget[] = [];
    for (const { symbol, ticker } of boardEntries) {
        const target = quoteSubscriptionTargetFromTicker(ticker, symbol, "provider");
        if (target) {
          targets.push({ ...target, surface: "monitor", visible: true, selected: symbol === fallbackSymbol, weight: symbol === fallbackSymbol ? 100 : 90 });
        }
    }
    return targets;
  }, [boardEntries, fallbackSymbol]);
  const boardTickers = useMemo(() => boardEntries.flatMap(({ ticker }) => ticker ? [ticker] : []), [boardEntries]);
  const language = useAppLanguage();
  // Old boards can store a suffix or a venue alias. Resolve it only for the name,
  // without changing the subscription, event target or exported listing.
  const nameRecords = useMemo(() => {
    const records = new Map<string, TickerRecord>();
    if (language !== "zh-CN") return records;
    for (const { symbol, ticker } of boardEntries) {
      const key = collectionListingKey(symbol, ticker?.metadata.exchange ?? "");
      if (!key) continue;
      const record = tickersBySymbol.get(symbol) ?? tickersBySymbol.get(key) ?? tickersBySymbol.get(publicTickerKey(key));
      if (record) records.set(symbol, record);
    }
    return records;
  }, [boardEntries, language, tickersBySymbol]);
  const { shares, exchange } = useMemo(() => nameDirectories([...nameRecords.values()]), [nameRecords]);
  const loadNames = useCallback(() => collectionNames(language, shares, exchange), [language, shares, exchange]);
  const { data: lookup } = useAsyncResource(shares || exchange ? loadNames : null);
  const observedFinancials = useTickerFinancialsMap(boardTickers);
  const cachedFinancials = (entry: BoardEntry) => observedFinancials.get(entry.ticker?.metadata.ticker ?? entry.symbol)
    ?? financialsBySymbol.get(entry.symbol) ?? null;
  const { entries: quoteEntries } = useLiveQuoteEntries(streamingTargets, { liveStreaming });
  const chartRequests = useMemo(
    () => boardEntries.flatMap((entry) => entry.chartRequest ? [entry.chartRequest] : []),
    [boardEntries],
  );
  const chartEntries = useChartQueries(chartRequests, {
    refreshIntervalMs: DEFAULT_LIVE_CHART_REFRESH_INTERVAL_MS,
  });
  // Providers without a quote stream never fill the subscription, so warm the
  // board with a single batched request instead of one snapshot per card. The
  // polling path already batches when streaming is off.
  const boardInstruments = useMemo(
    () => boardEntries.flatMap((entry) => entry.instrument ? [entry.instrument] : []),
    [boardEntries],
  );
  const boardInstrumentKey = boardEntries.map((entry) => entry.quoteKey ?? "").join("\u001f");
  useEffect(() => {
    const coordinator = getSharedMarketDataCoordinator();
    if (!coordinator || !liveStreaming || boardInstruments.length === 0) return;
    void coordinator.loadQuotesBatch(boardInstruments).catch(logFailure("ticker-detail.quote-monitor", "Warm quote monitor board failed"));
  }, [boardInstrumentKey, liveStreaming]);
  // Export CSV writes the board's quotes as `fn QQ --csv` does, each card its own as-of and session.
  const renderer = useRendererHost();
  const exportCsvRef = useRef<() => string>(() => "");
  exportCsvRef.current = () => quoteMonitorCsv(boardEntries.map((entry) => ({
    symbol: entry.symbol,
    instrument: entry.instrument,
    quote: (entry.quoteKey ? resolveEntryData(quoteEntries.get(entry.quoteKey)) : null) ?? cachedFinancials(entry)?.quote,
  })), Date.now(), (providerId) => getSharedRegistry()?.getBrokerAdapter(providerId)?.name);
  useEffect(() => {
    if (!renderer.saveTextFile) return;
    return registerPaneTableExporter(paneId, (filename) => renderer.saveTextFile!({
      name: filename,
      text: exportCsvRef.current(),
      mimeType: "text/csv;charset=utf-8",
    }));
  }, [paneId, renderer]);
  const { pinTicker } = usePluginTickerActions();
  const { openPaneSettings } = usePluginAppActions();
  const { nativePaneChrome } = useUiCapabilities();
  const openTicker = useCallback((nextSymbol: string) => {
    pinTicker(nextSymbol, { paneType: TICKER_RESEARCH_PANE_ID, floating: true, savedListing: true });
  }, [pinTicker]);
  const editTickers = useCallback(() => openPaneSettings(paneId), [openPaneSettings, paneId]);
  usePaneFooter("quote-monitor", () => ({
    hints: [{ id: "tickers", key: "t", label: language === "zh-CN" ? ` ${scopedText("quote-monitor:", "tickers", language)}` : "ickers",
      title: scopedText("quote-monitor:", "Edit Tickers", language), onPress: editTickers }],
  }), [editTickers, language]);

  // A keyboard cursor over the cards: arrows or h/j/k/l move it, Enter opens
  // the symbol in Ticker Research the way a double-click does.
  const [cursorSymbol, setCursorSymbol] = useState<string | null>(null);
  const cursorIndex = Math.max(0, cursorSymbol ? symbols.indexOf(cursorSymbol) : 0);
  const updateList = useUpdateTickerListPane();
  usePaneTickerList(pane?.binding?.kind === "follow" ? null : {
    symbols, selected: symbols[cursorIndex], minimum: 1, maximum: QUOTE_MONITOR_MAX_TICKERS,
    save: (next) => updateList({
      symbols: next, title: buildQuoteMonitorPaneTitle(next), primarySymbol: next[0], settings: { symbol: next[0] },
    }),
  });
  // Keys can arrive faster than renders; each press moves from the last one.
  const cursorIndexRef = useRef(cursorIndex);
  cursorIndexRef.current = cursorIndex;
  const gridColumns = nativePaneChrome
    ? resolveDesktopGridColumnCount(symbols.length, width)
    : resolveGridColumnCount(symbols.length, width, height, false);
  const boardId = useId();
  // A resize keeps the selection in view, but only where it was: a reader who scrolled away from it stays there. Ticks
  // and clicks never scroll, so a card cannot move from under the pointer.
  const selectionInView = useRef(true);
  useEffect(() => {
    const board = nativePaneChrome ? document.getElementById(boardId) : null;
    const card = board?.children[cursorIndex];
    if (!card) return;
    // Told after the frame's resize observers, so a resize still finds how the selection stood before it.
    const seen = new IntersectionObserver((entries) => {
      selectionInView.current = entries.at(-1)!.intersectionRatio >= 0.5;
    }, { root: board, threshold: 0.5 });
    seen.observe(card);
    return () => seen.disconnect();
  }, [boardId, cursorIndex, nativePaneChrome, symbols]);
  useEffect(() => {
    const board = nativePaneChrome ? document.getElementById(boardId) : null;
    if (!board) return;
    const resized = new ResizeObserver(() => { if (selectionInView.current) revealCard(boardId, cursorIndexRef.current); });
    resized.observe(board);
    return () => resized.disconnect();
  }, [boardId, gridColumns, nativePaneChrome, symbols]);

  useShortcut((event) => {
    if (event.defaultPrevented) return;
    const move = quoteMonitorCursorMove(event);
    if (!move) return;
    event.preventDefault();
    event.stopPropagation();
    if (move === "open") {
      const symbol = symbols[cursorIndexRef.current];
      if (symbol) openTicker(symbol);
      return;
    }
    const next = moveGridCursor(cursorIndexRef.current, symbols.length, gridColumns, move);
    const nextSymbol = symbols[next];
    if (!nextSymbol) return;
    cursorIndexRef.current = next;
    setCursorSymbol(nextSymbol);
    if (nativePaneChrome) revealCard(boardId, next);
  }, { enabled: focused && symbols.length > 0 });
  const showCursor = focused && symbols.length > 1;

  if (symbols.length === 0) {
    return (
      <Box flexDirection="column" flexGrow={1} paddingX={1}>
        <EmptyState title="No tickers selected." />
      </Box>
    );
  }

  const columns = gridColumns;
  const rows = chunkEntries(boardEntries, columns);
  const contentWidth = Math.max(1, width - (nativePaneChrome ? 0 : 2));
  const contentHeight = Math.max(3, height);
  const cardHeight = Math.max(nativePaneChrome ? 4 : 3, Math.floor(contentHeight / rows.length));
  const cardWidth = Math.max(1, Math.floor(contentWidth / columns));
  // The stock's perpetual, under a card with room for it. A saved ticker often has no asset class, so the quote
  // says whether it is a stock, as it does in DES.
  const perpetuals = (entry: BoardEntry) => {
    if (cardHeight < 8) return undefined;
    const financials = financialsBySymbol.get(entry.symbol);
    const quote = (entry.quoteKey ? resolveEntryData(quoteEntries.get(entry.quoteKey)) : null) ?? financials?.quote;
    // Inside the card's padding: a cell each side here, about three on the desktop.
    return <PerpEquityRow maxRows={1} symbol={entry.symbol} exchange={entry.ticker?.metadata.exchange} width={cardWidth - (nativePaneChrome ? 3 : 2)}
      instrumentType={quote?.instrumentType ?? financials?.quoteMetadata?.instrumentType ?? entry.ticker?.metadata.assetCategory} />;
  };

  const renderCard = (
    entry: BoardEntry,
    cardProps: { width: number; height: number; showRightDivider: boolean; showBottomDivider: boolean; selected: boolean },
  ) => (
    <QuoteMonitorCard
      key={entry.symbol}
      symbol={entry.symbol}
      label={entry.label}
      nameRecord={nameRecords.get(entry.symbol) ?? null}
      lookup={lookup}
      ticker={entry.ticker}
      cachedFinancials={cachedFinancials(entry)}
      quoteEntry={entry.quoteKey ? quoteEntries.get(entry.quoteKey) ?? null : null}
      chartEntry={entry.chartRequest ? chartEntries.get(buildChartKey(entry.chartRequest)) ?? null : null}
      chartPeriod={settings.chartPeriod}
      valueFlashingEnabled={valueFlashingEnabled}
      onSelect={setCursorSymbol}
      onOpen={openTicker}
      perpetuals={perpetuals(entry)}
      {...cardProps}
    />
  );

  if (nativePaneChrome) {
    const desktopColumns = gridColumns;
    return (
      <Box
        id={boardId}
        flexGrow={1}
        backgroundColor={colors.bg}
        style={{
          display: "grid",
          gridTemplateColumns: `repeat(${desktopColumns}, minmax(0, 1fr))`,
          // The rows share the board, each at least as tall as its cards' lines: a board too short for every card
          // scrolls rather than draw a card's lines over one another.
          gridAutoRows: "minmax(min-content, 1fr)",
          overflowX: "hidden",
          overflowY: "auto",
          alignItems: "stretch",
          alignContent: "stretch",
          width: "100%",
          height: "100%",
        }}
      >
        {boardEntries.map((entry, index) => renderCard(entry, {
          width: Math.floor(width / desktopColumns),
          height: Math.floor(height / Math.ceil(symbols.length / desktopColumns)),
          showRightDivider: false,
          showBottomDivider: true,
          selected: showCursor && index === cursorIndex,
        }))}
      </Box>
    );
  }

  return (
    <Box
      flexDirection="column"
      flexGrow={1}
      backgroundColor={colors.bg}
      paddingX={nativePaneChrome ? 0 : 1}
      paddingY={0}
      overflow="hidden"
    >
      {rows.map((row, rowIndex) => (
        <Box key={`${rowIndex}:${row.map((entry) => entry.symbol).join(",")}`} flexDirection="row" height={cardHeight}>
          {row.map((entry, columnIndex) => renderCard(entry, {
            width: cardWidth,
            height: cardHeight,
            showRightDivider: columnIndex < row.length - 1,
            showBottomDivider: rowIndex < rows.length - 1,
            selected: showCursor && rowIndex * columns + columnIndex === cursorIndex,
          }))}
        </Box>
      ))}
    </Box>
  );
}
