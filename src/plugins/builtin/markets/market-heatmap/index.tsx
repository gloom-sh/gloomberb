import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { itemNavigationStep, navigationKeyLabel, useKeybindings } from "../../../../app/keybindings";
import type { MarketHeatmapDelayedQuote } from "../../../../api-client/market-discovery";
import { useCloudDisplayScope } from "../../../../api-client/plan-access";
import { useAsyncResource } from "../../../../react/async-resource";
import { Box, useUiCapabilities } from "../../../../ui";
import {
  formatHeatTileMove,
  HeatTreemapSurface,
  settleTreemapLayoutItems,
  useHeatTreemapScene,
  type HeatTreemapGroupSummary,
} from "../../../../components/metric-treemap";
import { useMetricTreemapNavigation } from "../../../../components/metric-treemap/navigation";
import {
  loadingText,
  PaneStatusBody,
  QueryBar,
  unavailableText,
  usePaneFooter,
  usePaneHeaderTabs,
  usePaneMenuItems,
  usePaneNoticeFooter,
  usePaneStatusFooter,
  type MetricTreemapItem,
  type PaneFooterSegment,
} from "../../../../components";
import { PaneViewTabs } from "../../../../components/layout/pane/pane-tabs";
import { usePaneViewNavigation } from "../../../../components/layout/pane/view-keys";
import { handleRefreshKey } from "../../../../components/data-table/table-pane";
import { TICKER_RESEARCH_PANE_ID } from "../../../../types/config";
import type { GloomPlugin, PaneProps, PaneSettingField } from "../../../../types/plugin";
import type { TickerRecord } from "../../../../types/ticker";
import { getLanguage, t, tf } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import { priceColor } from "../../../../theme/colors";
import { useThemeColors } from "../../../../theme/theme-context";
import { MISSING_VALUE, displayWidth, formatCompact, formatCurrency, formatPercentRaw } from "../../../../utils/format";
import { formatBasisPoints } from "../../../../utils/basis-points";
import { isPlainKey } from "../../../../utils/keyboard";
import { useAppSelector, usePaneAppConfig, usePaneSettingValue, usePaneStateValue } from "../../../../state/app/context";
import { usePluginTickerActions } from "../../../runtime";
import { useLiveQuoteEntries } from "../../../../state/hooks/quote-streaming";
import { useFxRatesMap, useTickerFinancialsMap } from "../../../../market-data/hooks";
import { getSharedMarketDataCoordinator } from "../../../../market-data/coordinator";
import { EXTENDED_SESSION_MARKS } from "../../../../market-data/market/status";
import { formatMarketPrice } from "../../../../market-data/market/format";
import { instrumentFromTicker, type InstrumentRef } from "../../../../market-data/request-types";
import {
  buildTrackedCurrencies,
  getCollectionTickersFromConfig,
  getCollectionTypeFromConfig,
} from "../../portfolio/portfolio-list/pane/data";
import { resolvePortfolioTotalsCurrency } from "../../portfolio/portfolio-list/metrics";
import { useThrottledMemo } from "../../portfolio/portfolio-list/use-throttled-memo";
import { PORTFOLIO_REORDER_THROTTLE_MS } from "../../portfolio/portfolio-list/use-throttled-ticker-order";
import {
  MARKET_HEATMAP_REQUEST_COUNT,
  MARKET_HEATMAP_UNIVERSES,
  fetchMarketHeatmap,
  heatmapCheckIntervalMs,
  resetMarketHeatmapCache,
  type MarketHeatmapBoard,
} from "./data";
import {
  HEATMAP_COLLECTION_KIND_STATE_KEY,
  HEATMAP_PICKED_LIST_STATE_KEY,
  PORTFOLIO_HEATMAP_TAB,
  buildPortfolioHeatmapAssets,
  portfolioHeatmapQuoteEntries,
  fallbackHeatmapCollectionId,
  heatmapCollectionLabel,
  heatmapFollowsCollection,
  heatmapListOptions,
  heatmapShownCollectionId,
  heatmapSourceSwitchedList,
  heatmapSizeBy,
  heatmapSizeByApplies,
  heatmapSizeWeight,
  heatmapTabId,
  isRemoteHeatmapUniverse,
  useLinkedHeatmapCollection,
  type HeatmapBoardAsset,
  type HeatmapSizeBy,
} from "./portfolio";
import { useAutoRefresh } from "../../../../react/auto-refresh";
import { useQuoteDelayFooter } from "../../../cloud-ui";
import {
  LIVE_STREAMING_QUICK_SETTING,
  useLiveStreamingSetting,
  withLiveStreamingSetting,
} from "../../../../state/hooks/live-streaming";
import type { QuoteSubscriptionTarget } from "../../../../types/data-provider";
import {
  buildHeatmapQuoteTargets,
  liveHeatmapWeight,
  rankHeatmapQuoteWeights,
  useSettledValue,
} from "./live";
import { useMarketHeatmapEvidence } from "./evidence";
import { marketHeatmapHeadless } from "./headless";
import {
  DELAYED_TILE_MARK,
  HEATMAP_NAME_COUNTS,
  heatmapBoardCaption,
  heatmapDelayedPrintTime,
  heatmapDelayedQuote,
  heatmapExtendedPrintTime,
  heatmapMove,
  heatmapNameCount,
  heatmapSessionBasis,
  regularSessionHeatmapAssets,
  resolveHeatmapGrouping,
  sizeWeightedMove,
  type HeatmapGrouping,
  type HeatmapSessionBasis,
} from "./model";
import {
  overlayScreenerQuoteEntries,
  resolveScreenerQuoteFeedStatus,
} from "../../../../market-data/quotes/screener-live-quotes";
import { logFailure } from "../../../../utils/log-failure";

const NO_ASSETS: HeatmapBoardAsset[] = [];
const NO_TARGETS: QuoteSubscriptionTarget[] = [];
const LAYOUT_THROTTLE_MS = 5_000;
/** A size change below this share of a tile's area is not worth moving it. */
const LAYOUT_TOLERANCE = 0.005;
/**
 * A move changes a tile's area far faster than a price changes a market cap
 * (1.0% to 1.1% is a tenth more area), so tiles sized by the day's move relayout
 * less often and only past a larger change, or the board would never sit still.
 */
const DAY_MOVE_LAYOUT_THROTTLE_MS = 30_000;
const DAY_MOVE_LAYOUT_TOLERANCE = 0.05;
const TERMINAL_PAINT_THROTTLE_MS = 250;
/** "loading", which comes and goes with each refresh. */
const LOADING_FOOTER_WIDTH = 7;
const SELECTION_STREAM_SETTLE_MS = 1_500;
const SIZE_BY_SETTING_KEY = "sizeBy";
const SQRT_SIZE_VALUE: HeatmapSizeBy = "sqrt-market-cap";
const DAY_MOVE_SIZE_VALUE: HeatmapSizeBy = "day-move";
const SESSION_BASIS_SETTING_KEY = "sessionBasis";
const REGULAR_SESSION_BASIS: HeatmapSessionBasis = "regular-session";
const NAME_COUNT_SETTING_KEY = "maxNames";
const NO_BOARD = { assets: NO_ASSETS, omitted: 0 };
const EMPTY_TICKERS: TickerRecord[] = [];
const NO_CURRENCIES: string[] = [];
const EMPTY_TITLE = "No market heatmap data.";
const EMPTY_PORTFOLIO_TITLE = "No symbols in this list.";
const EMPTY_PORTFOLIO_HINT = "Pick another list from List above, or add symbols to this one.";
/** The tab of the user's own lists; the List menu under it names the one shown. */
const LISTS_TAB_LABEL = "My Lists";

function loadCollectionSnapshots(
  tickers: readonly TickerRecord[],
  collectionId: string | null,
  kind: "portfolio" | "watchlist" | null,
  forceRefresh = false,
): void {
  const coordinator = getSharedMarketDataCoordinator();
  if (!coordinator || !collectionId) return;
  const instrumentOptions = kind === "portfolio" ? { portfolioId: collectionId } : {};
  const instruments = tickers.flatMap((ticker): InstrumentRef[] => {
    const instrument = instrumentFromTicker(ticker, ticker.metadata.ticker, instrumentOptions);
    return instrument ? [instrument] : [];
  });
  if (instruments.length > 0) void coordinator.loadSnapshotsBatch(instruments, { forceRefresh }).catch(logFailure("market-heatmap", "Load heatmap collection snapshots failed"));
}

function formatMoneyCompact(value: number | null | undefined, currency: string): string {
  if (value == null) return MISSING_VALUE;
  if (currency.toUpperCase() === "USD") return `$${formatCompact(value, { locale: getLanguage() })}`;
  return `${formatCompact(value, { locale: getLanguage() })} ${currency}`;
}

function footerSegmentWidth(segment: PaneFooterSegment): number {
  return segment.parts.reduce((total, part, index) => total + (index > 0 ? 1 : 0) + displayWidth(part.text), 0);
}

function sizeLabel(asset: HeatmapBoardAsset): string | null {
  if (asset.showSize === false || asset.size == null) return null;
  const label = asset.sizeCaption ?? (asset.sizeKind === "net-assets" ? "Assets" : "Mkt");
  return `${label} ${formatMoneyCompact(asset.size, asset.sizeCurrency ?? asset.currency)}`;
}

/** Marks a pre-market, after-hours or overnight move, which is measured from the regular close. */
function sessionMark(asset: HeatmapBoardAsset): string | null {
  return asset.extendedSession ? EXTENDED_SESSION_MARKS[asset.extendedSession] : null;
}

function formatMove(asset: HeatmapBoardAsset, change: number | null): string {
  const mark = sessionMark(asset);
  const text = yieldMoveText(asset, change) ?? (change == null ? null : formatPercentRaw(change));
  return text == null ? MISSING_VALUE : mark ? `${text} ${mark}` : text;
}

/** A yield's move in basis points (-5.4bp), as `quote` and the list pane give it; null for any other tile or no move. */
function yieldMoveText(asset: HeatmapBoardAsset, change: number | null): string | null {
  const points = asset.change;
  return asset.yieldIndex && change != null && points != null && Number.isFinite(points) ? formatBasisPoints(points, 1) : null;
}

/** A tile's price as `quote` gives it: a yield in percent (5.02%), an index in points, any other in its currency. */
function tilePriceText(asset: HeatmapBoardAsset, price: number): string {
  if (!asset.yieldIndex && !asset.indexLevel) return formatCurrency(price, asset.currency);
  const level = formatMarketPrice(price, { minimumFractionDigits: 2 });
  return asset.yieldIndex ? `${level}%` : level;
}

/** The name a tile shows: the list's listing (BA:LSE), else the board's symbol. */
const tileLabel = (asset: HeatmapBoardAsset) => asset.label ?? asset.symbol;

/**
 * The size transform applies to each name before groups sum them, so a
 * sector's block is the sum of its transformed names. A board that already
 * carries a weight (a portfolio or watchlist) applied it when it was built.
 * The day's move is the live tile's own, the one its colour reads, so a
 * pre-market or after-hours session sizes a tile as it colours it.
 */
function buildLayoutItems(
  snapshot: readonly HeatmapBoardAsset[],
  live: readonly HeatmapBoardAsset[],
  grouping: HeatmapGrouping,
  sizeBy: HeatmapSizeBy,
): Array<MetricTreemapItem<HeatmapBoardAsset>> {
  return snapshot.map((asset, index) => {
    const current = live[index] ?? asset;
    return {
      id: asset.symbol,
      label: tileLabel(asset),
      weight: asset.weight != null
        ? liveHeatmapWeight(asset, current)
        : heatmapSizeWeight(sizeBy, { marketCap: liveHeatmapWeight(asset, current), move: heatmapMove(current) }),
      group: grouping === "flat" ? undefined : asset.sector ?? null,
      subgroup: grouping === "sector-industry" ? asset.industry ?? null : undefined,
      data: asset,
    };
  });
}

/**
 * The overlay hands back the same asset object while its quote is unchanged,
 * so a tile's text is formatted once per tick of that name, not once per
 * frame for all 500.
 */
const paintItemCache = new WeakMap<HeatmapBoardAsset, { language: string; item: MetricTreemapItem<HeatmapBoardAsset> }>();

/**
 * A tile of a real-time board the server could not price live, until the
 * stream does: grey, as a tile without a move, with the delayed move marked
 * by the clock and dated in its tooltip, so it never reads as a live one.
 */
function delayedPaintItem(asset: HeatmapBoardAsset, delayed: MarketHeatmapDelayedQuote, language: string): MetricTreemapItem<HeatmapBoardAsset> {
  const details = [
    typeof delayed.price === "number" && delayed.price > 0 ? tilePriceText(asset, delayed.price) : null,
    sizeLabel(asset),
    delayed.volume != null ? `Vol ${formatCompact(delayed.volume, { locale: language })}` : null,
  ].filter((part): part is string => !!part);
  const name = asset.name && asset.name !== asset.symbol ? asset.name : null;
  const move = `${delayed.changePercent == null ? MISSING_VALUE : formatPercentRaw(delayed.changePercent)} ${DELAYED_TILE_MARK} ${heatmapDelayedPrintTime(delayed, Date.now())}`;
  return {
    id: asset.symbol,
    label: tileLabel(asset),
    weight: asset.weight ?? asset.size ?? 0,
    colorValue: null,
    primaryText: formatHeatTileMove(delayed.changePercent),
    primaryTextSuffix: DELAYED_TILE_MARK,
    tooltip: [
      name ? { text: [tileLabel(asset), name, move].join(" · "), keepEnd: ` · ${move}` } : [tileLabel(asset), move].join(" · "),
      ...(details.length > 0 ? [details.join(" · ")] : []),
    ],
    data: asset,
  };
}

function paintItem(asset: HeatmapBoardAsset, language: string): MetricTreemapItem<HeatmapBoardAsset> {
  const cached = paintItemCache.get(asset);
  if (cached?.language === language) return cached.item;
  const delayed = heatmapDelayedQuote(asset);
  if (delayed) {
    const item = delayedPaintItem(asset, delayed, language);
    paintItemCache.set(asset, { language, item });
    return item;
  }
  const change = heatmapMove(asset);
  const details = [
    asset.price > 0 ? tilePriceText(asset, asset.price) : null,
    sizeLabel(asset),
    asset.volume != null ? `Vol ${formatCompact(asset.volume, { locale: language })}` : null,
  ].filter((part): part is string => !!part);
  // The move closes the line, so a long name gives way instead of hiding it.
  const name = asset.name && asset.name !== asset.symbol ? asset.name : null;
  const move = formatMove(asset, change);
  const item: MetricTreemapItem<HeatmapBoardAsset> = {
    id: asset.symbol,
    label: tileLabel(asset),
    weight: asset.weight ?? asset.size ?? 0,
    colorValue: change,
    primaryText: yieldMoveText(asset, change) ?? formatHeatTileMove(change),
    primaryTextSuffix: sessionMark(asset),
    tooltip: [
      name ? { text: [tileLabel(asset), name, move].join(" · "), keepEnd: ` · ${move}` } : [tileLabel(asset), move].join(" · "),
      ...(details.length > 0 ? [details.join(" · ")] : []),
    ],
    data: asset,
  };
  paintItemCache.set(asset, { language, item });
  return item;
}

function buildPaintItems(assets: readonly HeatmapBoardAsset[], language: string): Array<MetricTreemapItem<HeatmapBoardAsset>> {
  return assets.map((asset) => paintItem(asset, language));
}

/** A sector's name where its tile is too narrow for the whole of it. */
const SECTOR_SHORT_LABELS: Readonly<Record<string, string>> = {
  "Technology": "Tech",
  "Financial Services": "Financials",
  "Communication Services": "Comm Svcs",
  "Healthcare": "Health",
  "Consumer Cyclical": "Cons Cyc",
  "Consumer Defensive": "Cons Def",
  "Industrials": "Industr",
  "Basic Materials": "Matls",
  "Utilities": "Utils",
  "Real Estate": "Real Est",
};
const HEATMAP_GROUP_LABELS = { groupShortLabel: (sector: string) => SECTOR_SHORT_LABELS[sector] ?? null };

/**
 * A sector's tile, where the pane is too small for its names to have their own (80x24): the sector's move,
 * weighted by their size as the footer's is, and how many names it holds.
 */
function sectorTileSummary(members: readonly MetricTreemapItem<HeatmapBoardAsset>[]): HeatTreemapGroupSummary {
  const move = sizeWeightedMove(members.map((member) => member.data));
  const sector = members[0]?.data.sector ?? t("Other");
  return {
    colorValue: move,
    primaryText: formatHeatTileMove(move),
    tooltip: [
      [sector, ...(move != null ? [`${formatPercentRaw(move)} ${t("cap-weighted")}`] : [])].join(" · "),
      tf("{count} names", { count: members.length }),
    ],
  };
}

function otherSummary(items: readonly MetricTreemapItem<HeatmapBoardAsset>[]): string {
  return tf("{count} names", { count: items.length });
}

function otherTooltip(items: readonly MetricTreemapItem<HeatmapBoardAsset>[]): string[] {
  const move = sizeWeightedMove(items.map((item) => item.data));
  return [
    tf("Other · {count} smaller names", { count: items.length }),
    ...(move != null ? [`${formatPercentRaw(move)} ${t("cap-weighted")}`] : []),
  ];
}

function useSettledLayoutItems<T>(items: readonly MetricTreemapItem<T>[], tolerance: number): readonly MetricTreemapItem<T>[] {
  const settledRef = useRef<readonly MetricTreemapItem<T>[] | null>(null);
  const settled = settleTreemapLayoutItems(settledRef.current, items, tolerance);
  settledRef.current = settled;
  return settled;
}

function MarketHeatmapPane({ focused, width, height }: PaneProps) {
  const colors = useThemeColors();
  const language = useAppLanguage();
  const { pinTicker } = usePluginTickerActions();
  const liveStreaming = useLiveStreamingSetting();
  const { nativePaneChrome } = useUiCapabilities();
  // A pane setting, not private pane state, so the settings dialog can show it.
  const [universeSetting, setActiveUniverse] = usePaneSettingValue<string>("universe", "us-equity");
  const [linkPortfolio] = usePaneSettingValue<boolean>("linkPortfolio", false);
  // Unset until the pane chooses: the board's own default applies, which depends on the tab.
  const [sizeBySetting] = usePaneSettingValue<unknown>(SIZE_BY_SETTING_KEY, null);
  const [sessionBasisSetting] = usePaneSettingValue<unknown>(SESSION_BASIS_SETTING_KEY, null);
  const regularSession = heatmapSessionBasis(sessionBasisSetting) === REGULAR_SESSION_BASIS;
  const [nameCountSetting] = usePaneSettingValue<unknown>(NAME_COUNT_SETTING_KEY, null);
  const nameCount = heatmapNameCount(nameCountSetting);
  const activeUniverse = heatmapTabId(universeSetting);
  const sizeBy = heatmapSizeBy(sizeBySetting, activeUniverse);
  const portfolioTab = activeUniverse === PORTFOLIO_HEATMAP_TAB;
  const config = usePaneAppConfig();
  const tickersBySymbol = useAppSelector((state) => state.tickers);
  const linkedPortfolio = useLinkedHeatmapCollection();
  const followedCollectionId = linkedPortfolio.collectionId ?? fallbackHeatmapCollectionId(config);
  // A list picked in the List menu holds until the followed portfolio pane switches lists.
  const [pickedList, setPickedList] = usePaneStateValue<string>(HEATMAP_PICKED_LIST_STATE_KEY, "");
  const collectionId = heatmapShownCollectionId(config, pickedList, followedCollectionId);
  const collectionKind = getCollectionTypeFromConfig(config, collectionId);
  const [, publishCollectionKind] = usePaneStateValue<string>(HEATMAP_COLLECTION_KIND_STATE_KEY, "");
  const portfolioLabel = heatmapCollectionLabel(config, collectionId);
  const listOptions = useMemo(() => heatmapListOptions(config), [config]);
  const universeTabs = useMemo(() => [
    ...MARKET_HEATMAP_UNIVERSES.map((universe) => ({ label: universe.label, value: universe.id })),
    { label: LISTS_TAB_LABEL, value: PORTFOLIO_HEATMAP_TAB },
  ], []);
  const collectionTickers = useMemo(
    () => (portfolioTab && collectionId && collectionKind
      ? getCollectionTickersFromConfig(config, tickersBySymbol, collectionId)
      : EMPTY_TICKERS),
    [collectionId, collectionKind, config, portfolioTab, tickersBySymbol],
  );
  const collectionSymbolsKey = collectionTickers.map((ticker) => ticker.metadata.ticker).join(",");
  const financials = useTickerFinancialsMap(
    collectionTickers,
    collectionKind === "portfolio" && collectionId ? { portfolioId: collectionId } : {},
  );
  // Holdings in the portfolio's currency, as its pane totals them; a watchlist's caps in the base currency.
  const boardCurrency = collectionKind === "portfolio"
    ? resolvePortfolioTotalsCurrency(config.portfolios.find((portfolio) => portfolio.id === collectionId), config.baseCurrency)
    : resolvePortfolioTotalsCurrency(null, config.baseCurrency);
  const trackedCurrencies = useMemo(
    () => (collectionTickers.length > 0
      ? buildTrackedCurrencies(collectionTickers, financials, null, boardCurrency)
      : NO_CURRENCIES),
    [boardCurrency, collectionTickers, financials],
  );
  const exchangeRates = useFxRatesMap(trackedCurrencies);
  // Tile areas follow prices on the portfolio pane's reorder cadence, so a
  // tick does not reshuffle the board; colors and captions stream below.
  // A snapshot arriving (the map growing) or a new list applies at once.
  const portfolioBoard = useThrottledMemo(
    () => (collectionId && collectionKind
      ? buildPortfolioHeatmapAssets({
        tickers: collectionTickers,
        financials,
        collectionId,
        kind: collectionKind,
        currency: boardCurrency,
        exchangeRates,
        sizeBy,
        regularSession,
      })
      : NO_BOARD),
    [financials],
    [boardCurrency, collectionId, collectionKind, collectionTickers, exchangeRates, financials.size, regularSession, sizeBy],
    PORTFOLIO_REORDER_THROTTLE_MS,
  );
  const portfolioAssets = portfolioBoard.assets;
  // The last market board that loaded, with the universe and count it was
  // asked for. It is drawn only under its own tab, so a switch never paints the
  // previous universe's tiles, and its footer names its own count while a new
  // one is on its way.
  const scope = useCloudDisplayScope();
  const [selectedSymbol, setSelectedSymbol] = useState<string | null>(null);
  const seenCollection = useRef<string | null>(null);
  const requestCount = isRemoteHeatmapUniverse(activeUniverse)
    ? Math.min(MARKET_HEATMAP_REQUEST_COUNT[activeUniverse], nameCount)
    : 0;
  const loadUniverse = useMemo(() => isRemoteHeatmapUniverse(activeUniverse)
    ? (forceRefresh: boolean) => fetchMarketHeatmap(activeUniverse, { count: requestCount, forceRefresh })
    : null, [activeUniverse, requestCount, scope]);
  const { data: currentBoard, loading, error, reload } = useAsyncResource(loadUniverse, {
    savedCopy: scope ? { key: ["market-heatmap", scope, activeUniverse, requestCount] } : null,
  });
  const previousBoard = useRef<{ scope: string | null; board: MarketHeatmapBoard } | null>(null);
  if (previousBoard.current?.scope !== scope || previousBoard.current?.board.universe !== activeUniverse) previousBoard.current = null;
  if (currentBoard) previousBoard.current = { scope, board: currentBoard };
  const board = currentBoard ?? (loading ? previousBoard.current?.board ?? null : null);
  const loadError = error ? unavailableText("Market heatmap") : null;
  const shownBoard = board?.universe === activeUniverse ? board : null;
  const stale = board?.stale === true;
  const marketAssets = useMemo(
    () => {
      const assets: readonly HeatmapBoardAsset[] = shownBoard?.assets ?? NO_ASSETS;
      return regularSession ? regularSessionHeatmapAssets(assets, shownBoard?.session) : assets;
    },
    [regularSession, shownBoard],
  );
  const boardAssets = portfolioTab ? portfolioAssets : marketAssets;
  const hasBoard = boardAssets.length > 0;

  const selectUniverse = useCallback((value: string) => {
    setActiveUniverse(heatmapTabId(value));
    setSelectedSymbol(null);
  }, [setActiveUniverse]);
  // The pane's only partition: the desktop draws it in the title bar, which
  // gives the treemap the row the strip used to take.
  const tabsInHeader = usePaneHeaderTabs({
    tabs: universeTabs,
    activeValue: activeUniverse,
    onSelect: selectUniverse,
    focused,
    keyboardNavigation: false,
  });
  const viewClaim = usePaneViewNavigation({ options: universeTabs, value: activeUniverse, onChange: selectUniverse, label: "Universe" },
    "tabs", { focused, picker: true });

  // The lists tab picks its list in a query bar above the map.
  const listBar = portfolioTab && listOptions.length > 0;
  const chartHeight = Math.max(1, height - (tabsInHeader ? 0 : 1) - (listBar ? 1 : 0));

  // Stream weights by market-cap rank, fixed for this load of the board.
  const quoteWeightsRef = useRef<{ tab: string; weights: Map<string, number> } | null>(null);
  const quoteWeights = useMemo(() => {
    const previous = quoteWeightsRef.current?.tab === activeUniverse ? quoteWeightsRef.current.weights : null;
    const weights = rankHeatmapQuoteWeights(boardAssets, previous);
    quoteWeightsRef.current = { tab: activeUniverse, weights };
    return weights;
  }, [activeUniverse, boardAssets]);
  const streamSelection = useSettledValue(selectedSymbol, SELECTION_STREAM_SETTLE_MS);
  // With streaming off the board refreshes from snapshots only: no 500-name poll on top of them.
  const quoteTargets = useMemo(
    () => (liveStreaming ? buildHeatmapQuoteTargets(boardAssets, quoteWeights, streamSelection) : NO_TARGETS),
    [boardAssets, liveStreaming, quoteWeights, streamSelection],
  );
  const {
    entries: streamedEntries,
    freshnessNow,
    subscriptionStartedAt,
  } = useLiveQuoteEntries(quoteTargets, {
    freshnessScopeKey: `market-heatmap:${activeUniverse}`,
    liveStreaming,
  });
  const liveQuoteEntries = useMemo(
    () => portfolioTab && collectionKind === "portfolio" && collectionId
      ? portfolioHeatmapQuoteEntries(collectionTickers, collectionId, streamedEntries)
      : streamedEntries,
    [collectionId, collectionKind, collectionTickers, portfolioTab, streamedEntries],
  );
  const completedSessionDate = shownBoard?.regularSessionDate ?? null;
  const resolvedAssets = useMemo(
    () => overlayScreenerQuoteEntries(boardAssets, liveQuoteEntries, regularSession
      ? { regularSession: true, completedSessionDate }
      : { extendedSessions: true }),
    [boardAssets, completedSessionDate, liveQuoteEntries, regularSession],
  );
  const feedStatus = useMemo(
    () => resolveScreenerQuoteFeedStatus(quoteTargets, liveQuoteEntries, {
      now: freshnessNow,
      subscriptionStartedAt,
    }),
    [freshnessNow, liveQuoteEntries, quoteTargets, subscriptionStartedAt],
  );

  // Sizes follow live prices at most every LAYOUT_THROTTLE_MS and only past
  // LAYOUT_TOLERANCE; a new snapshot relays out at once. Ticks only recolour.
  const grouping = useMemo(
    () => resolveHeatmapGrouping(boardAssets, activeUniverse === "us-equity"),
    [activeUniverse, boardAssets],
  );
  const byMove = sizeBy === DAY_MOVE_SIZE_VALUE;
  // A new board, or a new Colour by, applies at once rather than on the next tick.
  const layoutAssets = useThrottledMemo(
    () => resolvedAssets,
    [resolvedAssets],
    [boardAssets, regularSession],
    byMove ? DAY_MOVE_LAYOUT_THROTTLE_MS : LAYOUT_THROTTLE_MS,
  );
  const layoutItems = useSettledLayoutItems(
    useMemo(() => buildLayoutItems(boardAssets, layoutAssets, grouping, sizeBy), [boardAssets, grouping, layoutAssets, sizeBy]),
    byMove ? DAY_MOVE_LAYOUT_TOLERANCE : LAYOUT_TOLERANCE,
  );
  // The board on screen seeds the next layout's order, so a refresh nudges
  // tiles instead of reshuffling them; a resize lays it out once it settles.
  const { scene, resizing } = useHeatTreemapScene(layoutItems, width, chartHeight, activeUniverse, HEATMAP_GROUP_LABELS);
  // The terminal repaints whole cells: colours there move at most four times a second.
  const paintAssets = useThrottledMemo(
    () => resolvedAssets,
    [resolvedAssets],
    [boardAssets, regularSession],
    nativePaneChrome ? 0 : TERMINAL_PAINT_THROTTLE_MS,
  );
  const paintItems = useMemo(() => buildPaintItems(paintAssets, language), [language, paintAssets]);
  const visibleTiles = scene.tiles;
  useMarketHeatmapEvidence({
    tab: activeUniverse,
    sizedBy: heatmapSizeByApplies(activeUniverse, collectionKind) ? sizeBy : "position-value",
    tiles: visibleTiles,
    assets: paintAssets,
    grouped: grouping !== "flat",
    loading: !portfolioTab && loading,
    retained: !portfolioTab && (stale || loadError != null),
  });
  const selectedTileIndex = selectedSymbol ? visibleTiles.findIndex((tile) => tile.item.id === selectedSymbol) : -1;
  const activeIdx = selectedTileIndex >= 0 ? selectedTileIndex : (visibleTiles.length > 0 ? 0 : -1);
  const activeSymbol = activeIdx >= 0 ? visibleTiles[activeIdx]!.item.id : null;
  // On a pane too small for single names the tiles are sectors: the one selected, with the names it holds.
  const selectedSector = activeIdx >= 0 ? visibleTiles[activeIdx]!.members ?? null : null;
  const selectedAsset = activeSymbol
    ? resolvedAssets.find((asset) => asset.symbol === activeSymbol) ?? null
    : null;

  useEffect(() => {
    const previous = seenCollection.current;
    seenCollection.current = followedCollectionId;
    if (!heatmapFollowsCollection(linkPortfolio, previous, followedCollectionId)) return;
    setActiveUniverse(PORTFOLIO_HEATMAP_TAB);
    setSelectedSymbol(null);
  }, [followedCollectionId, linkPortfolio, setActiveUniverse]);

  // The followed portfolio pane switching lists is the newer choice: it takes over from a list picked here.
  const seenSource = useRef<{ instanceId: string | null; collectionId: string | null } | null>(null);
  useEffect(() => {
    const next = { instanceId: linkedPortfolio.sourceInstanceId, collectionId: linkedPortfolio.collectionId };
    const previous = seenSource.current;
    seenSource.current = next;
    if (pickedList && heatmapSourceSwitchedList(previous, next)) setPickedList("");
  }, [linkedPortfolio.collectionId, linkedPortfolio.sourceInstanceId, pickedList, setPickedList]);

  const pickList = useCallback((value: string) => {
    setPickedList(value);
    setSelectedSymbol(null);
  }, [setPickedList]);

  // The header shows the square-root control only where it changes the board.
  useEffect(() => {
    publishCollectionKind(collectionKind ?? "");
  }, [collectionKind, publishCollectionKind]);

  // The financials map only reads the cache; this fills it for the list on screen.
  useEffect(() => {
    if (!portfolioTab) return;
    loadCollectionSnapshots(collectionTickers, collectionId, collectionKind);
    // Keyed by the symbols: another ticker's record changing does not reload the list.
  }, [collectionId, collectionKind, collectionSymbolsKey, portfolioTab]);

  // Only drawn tiles are selectable; a name folded into Other hands the selection to the first tile.
  useEffect(() => {
    if (selectedSymbol && visibleTiles.some((tile) => tile.item.id === selectedSymbol)) return;
    const first = visibleTiles[0]?.item.id ?? null;
    if (first !== selectedSymbol) setSelectedSymbol(first);
  }, [selectedSymbol, visibleTiles]);

  const refresh = useCallback(() => {
    if (portfolioTab) {
      loadCollectionSnapshots(collectionTickers, collectionId, collectionKind, true);
      return;
    }
    reload();
  }, [collectionId, collectionKind, collectionTickers, portfolioTab, reload]);

  const selectAdjacentUniverse = useCallback((direction: -1 | 1) => {
    const index = universeTabs.findIndex((tab) => tab.value === activeUniverse);
    const nextTab = universeTabs[Math.max(0, Math.min(universeTabs.length - 1, index + direction))];
    if (nextTab && nextTab.value !== activeUniverse) {
      setActiveUniverse(nextTab.value);
      setSelectedSymbol(null);
    }
  }, [activeUniverse, setActiveUniverse, universeTabs]);

  const selectUniverseAt = useCallback((index: number) => {
    const tab = universeTabs[index];
    if (!tab || tab.value === activeUniverse) return;
    setActiveUniverse(tab.value);
    setSelectedSymbol(null);
  }, [activeUniverse, setActiveUniverse, universeTabs]);

  // A portfolio or watchlist tile is a saved row: it opens the listing it is (AAA held on ASX).
  // A market board's tile (no collection rows) is the symbol as the board names it.
  const openSymbol = useCallback((symbol: string) => {
    const saved = collectionTickers.find((ticker) => ticker.metadata.ticker === symbol);
    pinTicker(symbol, { floating: true, paneType: TICKER_RESEARCH_PANE_ID, ...(saved ? { exchange: saved.metadata.exchange } : {}) });
  }, [collectionTickers, pinTicker]);

  // j and k walk the tiles in reading order: sector by sector, largest first.
  const selectIndex = useCallback((index: number) => {
    const tile = visibleTiles[index];
    if (tile) setSelectedSymbol(tile.item.id);
  }, [visibleTiles]);

  const bindings = useKeybindings();
  usePaneMenuItems("market-heatmap:universe", () => [
    { id: "universe-previous", label: "Previous Universe", accelerator: navigationKeyLabel(bindings, "prev-item"), onSelect: () => selectAdjacentUniverse(-1) },
    { id: "universe-next", label: "Next Universe", accelerator: navigationKeyLabel(bindings, "next-item"), onSelect: () => selectAdjacentUniverse(1) },
  ], [bindings, selectAdjacentUniverse]);
  useMetricTreemapNavigation({
    focused,
    tiles: visibleTiles,
    itemCount: visibleTiles.length,
    activeIndex: activeIdx,
    activeId: activeSymbol,
    selectIndex,
    selectTile: (tile) => setSelectedSymbol(tile.item.id),
    vimHorizontal: true,
    onActivate: selectedAsset ? () => openSymbol(selectedAsset.symbol) : undefined,
    onExtraKey: (event) => {
      if (handleRefreshKey(event, refresh, { stopPropagation: true })) return true;
      const run = (action: () => void) => {
        event.preventDefault();
        event.stopPropagation();
        action();
        return true;
      };
      if (isPlainKey(event, "1")) return run(() => selectUniverseAt(0));
      if (isPlainKey(event, "2")) return run(() => selectUniverseAt(1));
      if (isPlainKey(event, "3")) return run(() => selectUniverseAt(2));
      const step = itemNavigationStep(bindings, event);
      if (step) return run(() => selectAdjacentUniverse(step));
      return false;
    },
  });

  // The snapshot carries sizes and every name the stream does not: a minute on the server, a quarter of one real-time.
  useAutoRefresh(board?.checkedAt ?? null, reload, { intervalMs: heatmapCheckIntervalMs(board) });

  usePaneStatusFooter({ registrationId: "market-heatmap-retained", stale: hasBoard && stale && !portfolioTab });
  // Signed out or free, a market board is the delayed one, and the holdings' quotes are delayed ones.
  const quoteDelay = useQuoteDelayFooter(
    portfolioTab
      ? Array.from(financials.values(), (entry) => entry?.quote)
      : shownBoard ? [{ dataSource: shownBoard.access === "realtime" ? "live" as const : "delayed" as const }] : [],
    "heatmap-delay",
  );
  usePaneNoticeFooter({
    registrationId: "market-heatmap-omitted",
    notices: portfolioTab && portfolioBoard.omitted > 0
      ? [tf("The {count} smallest names in {list} are left out of the map.", { count: portfolioBoard.omitted, list: portfolioLabel })]
      : [],
    focused,
  });

  // A selected sector's tile reads its names' live moves, as the tile does.
  const sectorAssets = useMemo(() => {
    if (!selectedSector) return null;
    const live = new Map(paintAssets.map((asset) => [asset.symbol, asset]));
    return selectedSector.map((member) => live.get(member.id) ?? member.data);
  }, [paintAssets, selectedSector]);
  usePaneFooter("market-heatmap", () => {
    const printTime = selectedAsset ? heatmapExtendedPrintTime(selectedAsset) : null;
    const delayed = selectedAsset ? heatmapDelayedQuote(selectedAsset) : null;
    // A selected tile the server could not price live shows its delayed figures, marked, and when they printed.
    const selected: PaneFooterSegment[] = selectedAsset && delayed ? [{
      id: "selected",
      // The clock on the tile's print time is the delay it is quoted at.
      inWords: "plan" as const,
      parts: [
        { text: tileLabel(selectedAsset), tone: "label" as const },
        { text: delayed.changePercent == null ? MISSING_VALUE : formatPercentRaw(delayed.changePercent), tone: "muted" as const, bold: true },
        { text: `${DELAYED_TILE_MARK} ${heatmapDelayedPrintTime(delayed, Date.now())}`, tone: "warning" as const },
        ...(typeof delayed.price === "number" && delayed.price > 0
          ? [{ text: tilePriceText(selectedAsset, delayed.price), tone: "muted" as const }]
          : []),
        ...(sizeLabel(selectedAsset) ? [{ text: sizeLabel(selectedAsset)!, tone: "muted" as const }] : []),
        ...(delayed.volume != null
          ? [{ text: `Vol ${formatCompact(delayed.volume, { locale: getLanguage() })}`, tone: "muted" as const }]
          : []),
      ],
    }] : selectedAsset ? [{
      id: "selected",
      parts: [
        { text: tileLabel(selectedAsset), tone: "label" as const },
        {
          text: yieldMoveText(selectedAsset, heatmapMove(selectedAsset))
            ?? (heatmapMove(selectedAsset) == null ? MISSING_VALUE : formatPercentRaw(heatmapMove(selectedAsset)!)),
          tone: "value" as const,
          color: heatmapMove(selectedAsset) == null ? undefined : priceColor(heatmapMove(selectedAsset)!),
          bold: true,
        },
        ...(printTime ? [{ text: `${sessionMark(selectedAsset)} · ${printTime}`, tone: "muted" as const }] : []),
        ...(selectedAsset.price > 0
          ? [{ text: tilePriceText(selectedAsset, selectedAsset.price), tone: "value" as const }]
          : []),
        ...(sizeLabel(selectedAsset) ? [{ text: sizeLabel(selectedAsset)!, tone: "muted" as const }] : []),
        ...(selectedAsset.volume != null
          ? [{ text: `Vol ${formatCompact(selectedAsset.volume, { locale: getLanguage() })}`, tone: "muted" as const }]
          : []),
      ],
    }] : sectorAssets && sectorAssets.length > 0 ? [((move) => ({
      id: "selected",
      parts: [
        { text: sectorAssets[0]!.sector ?? t("Other"), tone: "label" as const },
        { text: move == null ? MISSING_VALUE : formatPercentRaw(move), tone: "value" as const, color: move == null ? undefined : priceColor(move), bold: true },
        ...(!portfolioTab ? [{ text: t("cap-weighted"), tone: "muted" as const }] : []),
        { text: tf("{count} names", { count: sectorAssets.length }), tone: "muted" as const },
      ],
    }))(sizeWeightedMove(sectorAssets))] : [];
    // Without a board the body carries the failure.
    const failed: PaneFooterSegment[] = !portfolioTab && loadError && hasBoard
      ? [{ id: "error", notice: t("The map could not be refreshed."), parts: [{ text: "refresh failed", tone: "warning" as const }] }]
      : [];
    // A live feed needs no word, nor a delayed board, which never streams (its clock says it); a real-time board
    // mixing streamed and polled quotes, or only polling, says so.
    const feed: PaneFooterSegment[] = feedStatus && feedStatus !== "live" && !quoteDelay
      ? [{ id: "feed", parts: [{ text: feedStatus, tone: "muted" as const }] }]
      : [];
    const loadingSegment: PaneFooterSegment[] = !portfolioTab && loading
      ? [{ id: "loading", progress: true, parts: [{ text: "loading", tone: "muted" as const }] }]
      : [];
    const legend: PaneFooterSegment = {
      id: "legend",
      parts: [
        { text: "\u25bc Down", color: colors.marketDown },
        { text: "\u25b2 Up", color: colors.marketUp },
      ],
    };
    // The caption takes the room the rest leaves, with "loading" counted in
    // always, so a refresh never squeezes the row; a narrow pane drops its
    // least important parts rather than truncating every segment.
    const others = [...selected, legend, ...failed, ...feed, ...(quoteDelay ? [quoteDelay] : [])];
    const room = width - others.reduce((total, segment) => total + footerSegmentWidth(segment) + 1, 0) - LOADING_FOOTER_WIDTH - 1;
    const caption = shownBoard ? heatmapBoardCaption(shownBoard, { now: Date.now(), maxWidth: room }) : null;
    return {
      info: [
        ...selected,
        legend,
        ...failed,
        ...(caption ? [{ id: "board", parts: [{ text: caption, tone: "muted" as const }] }] : []),
        ...feed,
        ...loadingSegment,
        ...(quoteDelay ? [quoteDelay] : []),
      ],
    };
  }, [colors.marketDown, colors.marketUp, feedStatus, hasBoard, loadError, loading, portfolioTab, quoteDelay, sectorAssets, selectedAsset, shownBoard, width]);

  return (
    <Box flexDirection="column" width={width} height={height}>
      {!tabsInHeader && (
        <Box height={1} paddingX={1}>
          <PaneViewTabs
            claim={viewClaim}
            tabs={universeTabs}
            activeValue={activeUniverse}
            onSelect={selectUniverse}
            compact
            variant="bare"
            focused={focused}
            keyboardNavigation={false}
          />
        </Box>
      )}
      {listBar && (
        <Box height={1} flexShrink={0}>
          <QueryBar
            width={width}
            filters={[{ id: "list", label: "List", value: collectionId ?? "", options: listOptions, onChange: pickList }]}
          />
        </Box>
      )}

      <PaneStatusBody
        loading={!portfolioTab && loading && !hasBoard}
        loadingLabel={loadingText("market heatmap")}
        error={portfolioTab || hasBoard ? null : loadError}
        empty={!hasBoard}
        emptyTitle={portfolioTab ? EMPTY_PORTFOLIO_TITLE : EMPTY_TITLE}
        emptyMessage={listBar ? EMPTY_PORTFOLIO_HINT : undefined}
      >
        <HeatTreemapSurface
          scene={scene}
          resizing={resizing}
          items={paintItems}
          width={width}
          height={chartHeight}
          selectedId={activeSymbol}
          onSelect={(item) => setSelectedSymbol(item.id)}
          onActivate={(item) => openSymbol(item.id)}
          emptyStateTitle={portfolioTab ? EMPTY_PORTFOLIO_TITLE : EMPTY_TITLE}
          otherTooltip={otherTooltip}
          otherSummary={otherSummary}
          groupSummary={sectorTileSummary}
        />
      </PaneStatusBody>
    </Box>
  );
}

export const marketHeatmapPlugin: GloomPlugin = {
  id: "market-heatmap",
  name: "Market Heatmap",
  version: "1.0.0",
  description: "Largest US stocks and ETFs, or any of your portfolios and watchlists, sized by the day's move, market cap or position value and colored by daily move",
  toggleable: true,
  targets: ["cli", "tui", "desktop", "web"],

  dispose() {
    resetMarketHeatmapCache();
  },

  panes: [
    {
      id: "market-heatmap",
      name: "Market Heatmap",
      icon: "H",
      component: MarketHeatmapPane,
      // Portfolio tiles disclose position values; watchlist and market tiles do not.
      personalData: ({ settings, paneState }) => (
        settings.universe === PORTFOLIO_HEATMAP_TAB
        && paneState[HEATMAP_COLLECTION_KIND_STATE_KEY] === "portfolio"
          ? "holdings" : null
      ),
      headless: marketHeatmapHeadless,
      defaultPosition: "right",
      defaultMode: "floating",
      defaultFloatingSize: { width: 110, height: 36 },
      quickSettings: [
        LIVE_STREAMING_QUICK_SETTING,
        {
          type: "toggle",
          key: SIZE_BY_SETTING_KEY,
          icon: "sqrt",
          onValue: SQRT_SIZE_VALUE,
          label: "Size by square root of market cap",
          // Off picks the field's first other option, the day's move.
          visible: (context) => heatmapSizeByApplies(context.settings.universe, context.paneState[HEATMAP_COLLECTION_KIND_STATE_KEY]),
        },
      ],
      settings: (context) => withLiveStreamingSetting({
        title: "Market Heatmap Settings",
        values: {
          linkPortfolio: context.settings.linkPortfolio === true,
          [SIZE_BY_SETTING_KEY]: heatmapSizeBy(context.settings[SIZE_BY_SETTING_KEY], context.settings.universe),
          [SESSION_BASIS_SETTING_KEY]: heatmapSessionBasis(context.settings[SESSION_BASIS_SETTING_KEY]),
          [NAME_COUNT_SETTING_KEY]: String(heatmapNameCount(context.settings[NAME_COUNT_SETTING_KEY])),
        },
        fields: [
          {
            key: "universe",
            label: "Universe",
            type: "select",
            options: [
              ...MARKET_HEATMAP_UNIVERSES.map((universe) => ({
                value: universe.id,
                label: universe.label,
              })),
              { value: PORTFOLIO_HEATMAP_TAB, label: LISTS_TAB_LABEL },
            ],
          },
          {
            key: SIZE_BY_SETTING_KEY,
            label: "Size by",
            type: "select",
            options: [
              { value: DAY_MOVE_SIZE_VALUE, label: "Day move" },
              { value: "market-cap", label: "Market cap" },
              { value: SQRT_SIZE_VALUE, label: "Square root of market cap" },
            ],
            description: "Day move sizes each name by how far it moved, up or down, so today's movers stand out; colour still shows the direction. Square root gives mid-size names room next to the largest. A portfolio is always sized by position value.",
          },
          {
            key: SESSION_BASIS_SETTING_KEY,
            label: "Colour by",
            type: "select",
            options: [
              { value: REGULAR_SESSION_BASIS, label: "Regular session" },
              { value: "active-session", label: "Active session" },
            ],
            description: "Active session follows pre-market and after-hours trading. Regular session shows the regular session alone: its move while it trades, then its close and move until the next one opens.",
          },
          {
            key: NAME_COUNT_SETTING_KEY,
            label: "Names",
            type: "select",
            options: HEATMAP_NAME_COUNTS.map((count) => ({ value: String(count), label: `Top ${count}` })),
            description: "How many of the largest names US Stocks draws, and US ETFs up to 160. Fewer names leave fewer in Other.",
          },
          {
            key: "linkPortfolio",
            label: "Link to portfolio",
            type: "toggle",
            description: "Open My Lists on the portfolio pane's list whenever that pane switches lists.",
          },
        ] satisfies PaneSettingField[],
      }, context.settings),
    },
  ],

  paneTemplates: [
    {
      id: "market-heatmap-pane",
      paneId: "market-heatmap",
      label: "Market Heatmap",
      description: "Largest US stocks and ETFs, or any of your portfolios and watchlists, sized by the day's move, market cap or position value and colored by daily move.",
      keywords: ["heatmap", "market", "largest", "top", "stocks", "etf", "portfolio", "watchlist", "screener"],
      shortcut: { prefix: "HM" },
    },
  ],
};
