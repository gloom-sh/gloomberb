import { personalCollectionNames } from "../../../../../tickers/personal-collection-names";
import { nameDirectories, numberCodedListing, numberCodedName } from "../../../../../tickers/collection-names";
import { logFailure } from "../../../../../utils/log-failure";
import { useThemeColors } from "../../../../../theme/theme-context";
import { objectVersion } from "../../../../../utils/object-version";
import { listHomeMarket } from "../../../../../portfolio/listed-symbol";
import { isPaneDetached } from "../../../../../layout/pane-manager";
import { Box, useRendererHost, useUiCapabilities } from "../../../../../ui";
import type { ContextMenuItem } from "../../../../../types/context-menu";
import { brokerPortfolioLogo } from "../../../../../brokers/logos";
import { LogoMark } from "../../../../../components/ui/logo-mark";
import { describeFundamentalMarketCap } from "../../../../../utils/market-capitalization";
import { wrapTextLines } from "../../../../../utils/text-wrap";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  confirmDialog,
  RowNote,
  usePaneFooter,
  usePaneMenuItems,
  usePaneNoticeFooter,
  usePaneTabs,
  type DataTableKeyEvent,
  type TickerListVisibleRange,
} from "../../../../../components";
import { useRemoteUiNode } from "../../../../../remote/semantic-tree";
import { useTickerSourceActivate } from "../../../../../react/ticker-source";
import { useAnsweredSnapshots, useFxRatesMap, useTickerFinancialsMap } from "../../../../../market-data/hooks";
import { buildPortfolioFinancialsMap } from "../../../../../market-data/portfolio-financials";
import { useAppActive, useAppVisible, usePaneVisible } from "../../../../../state/app/activity";
import { translatedHintLabel } from "../../../../../components/ui/key-hint-words";
import { t, tf } from "../../../../../i18n";
import { scopedText } from "../../../../../i18n/scoped-display";
import { useAppLanguage } from "../../../../../i18n/react";
import { useDialog } from "../../../../../ui/dialog";
import {
  useAppDispatch,
  useAppSelector,
  useAppStateRef,
  usePaneCollection,
  useOptionalPaneSettingUpdater,
  usePaneInstance,
  usePaneSettingValue,
  usePaneStateValue,
  type CollectionSortPreference,
  useUpdatePaneSettings,
  usePaneAppConfig,
} from "../../../../../state/app/context";
import { summarizeFxRates, fxStatusLabel } from "../../../../../utils/fx-status";
import { convertCurrency } from "../../../../../utils/format";
import { nextHeaderSort } from "../../../../../utils/sort-values";
import { getSharedMarketDataCoordinator } from "../../../../../market-data/coordinator";
import { DEFAULT_PORTFOLIO_COLUMN_IDS } from "../../../../../types/config";
import type { TickerRecord } from "../../../../../types/ticker";
import type { TickerFinancials } from "../../../../../types/financials";
import type { PaneProps } from "../../../../../types/plugin";
import type { InstrumentRef } from "../../../../../market-data/request-types";
import { applyPortfolioPaneSetting, withPortfolioNameColumn, type AutomaticNames } from "../name-column";
import { portfolioRowSummary } from "../row-summary";
import {
  calculatePortfolioSummaryTotals,
  getSortValue,
  resolveCollectionSortPreference,
  resolvePortfolioTotalsCurrency,
  type ColumnContext,
} from "../metrics";
import {
  cashMarginDrawerHeight,
  PortfolioCashMarginDrawer,
} from "../header";
import {
  buildPortfolioFooterSegments,
  buildPortfolioFxFooterSegment,
  buildPortfolioSummaryNotices,
  buildPortfolioSummarySegments,
  layoutPortfolioSummaryHeader,
  renderSummarySegments,
} from "../summary";
import { usePortfolioAccountState } from "../summary/live-accounts";
import { useOfflineBrokerFooter } from "../../../shared/broker-reconnect";
import { useQuoteDelayFooter } from "../../../../cloud-ui";
import {
  getCollectionEntries,
  getPortfolioPaneSettings,
  resolveActiveCollectionId,
  resolveScopedCollectionEntries,
  resolveVisibleColumns,
  type PortfolioViewMode,
} from "../settings";
import { useQuoteFlashMap } from "../../../../../components/quote-flash";
import { sinceLastSeenAfterMs, useSinceLastSeen } from "../since-last-seen";
import { PortfolioTickerTable } from "../table";
import { PortfolioGrid } from "../grid";
import { useThrottledCursorSymbol } from "../use-throttled-cursor-symbol";
import { useCursorNeighborPrefetch } from "../use-cursor-neighbor-prefetch";
import { getSharedRegistry } from "../../../../registry";
import { usePluginAppActions, usePluginBrokerActions } from "../../../../runtime";
import { useFxDayMoves } from "./fx-day-moves";
import { isManualPortfolio } from "../../../../../portfolio/mutations";
import {
  cursorAfterRemoval,
  removableCollection,
  removeTickerFromCollection,
  tickerRemovalSummary,
} from "./remove-ticker";
import { QUICK_ADD_KEY, QuickAddTickerInput, type QuickAddCollectionKind } from "../quick-add";
import { usePositionsImport } from "../positions-import";
import { brokerAddOffered, startBrokerAdd } from "../../../broker/broker-manager/add-request";
import { BASE_CURRENCY_TITLE } from "../../../../../components/command-bar/routes/base-currency";
import { delistingLabel } from "../../../../../market-data/quotes/delisting";
import {
  buildTrackedCurrencies,
  holdsOtherCurrencies,
  getCollectionTickersFromConfig,
  getCollectionTypeFromConfig,
  resolveVisibleWarmupRequirements,
  sortTickers,
} from "./data";
import { usePortfolioPaneStreaming } from "./streaming";
import { usePortfolioSupplementalData } from "./supplemental";
import { PERPETUAL_COLUMN_IDS } from "../cell-version";
import { useListPerpetuals } from "../../../crypto/perps/list-perpetuals";
import { openPerpLabel, useOpenPerpMarket } from "../../../crypto/perps/open-market";
import { useLiveStreamingSetting } from "../../../../../state/hooks/live-streaming";
import { useThrottledTickerOrder } from "../use-throttled-ticker-order";
import { useThrottledMemo } from "../use-throttled-memo";
import { useUtcDay } from "../../../../../react/auto-refresh";
import { perpetualDisplaySymbol, perpetualListing, perpetualVenueName } from "../../../../../tickers/perpetual-listing";
import { useColumnClock } from "../use-column-clock";
import { liveMarketCapitalization } from "../../../../../market-data/quotes/live-valuation";
import { hasUnknownOptionMultiplier } from "../../../../../portfolio/position-metrics";
import { sharePositionMetrics } from "../../../../../portfolio/column-values";
import { withFuturesContractSizes } from "../../../../../portfolio/futures-positions";
import { withPurchaseDateCostFx } from "../../../../../portfolio/cost-fx";
import { usePortfolioFuturesTerms } from "./futures-terms";
import { useFuturesFrontNotes } from "./futures-front";
import { usePurchaseDateCostFx } from "./purchase-date-fx";
import { periodPnlLabel, periodPnlNotices, periodSummaryLines, usePanePeriodPnl } from "./period-pnl";
import type { LoadedPeriodPnl } from "../period-pnl";
import {
  allocationFigures,
  allocationWeightBase,
  buildPortfolioAllocation,
  CASH_SYMBOL,
  hasTargetWeights,
  pricedCashValue,
  resolvePortfolioCash,
  type AllocationCashBalance,
} from "../../../../../portfolio/allocation";
import { allocationSummaryRows, CASH_ROW_KEY } from "../allocation-rows";
import { useTargetWeightActions, type TargetRow } from "./target-weights";
import { groupIdOfRowKey, groupRowKey } from "../../../../../components/ticker/list-table-view";
import { withoutWatchlistSymbols } from "../../../../../portfolio/watchlist-groups";
import { applyConfig } from "../../../../../state/app/apply-config";
import { scheduleConfigSave } from "../../../../../state/config-save-scheduler";
import { formulaChangeText } from "../../../../../portfolio/formula-rows/cells";
import { formulaKeyOfRow, formulaRowKey } from "../../../../../portfolio/formula-rows/row";
import { removeWatchlistFormulas } from "../../../../../portfolio/watchlist-formulas";
import { PRICE_SPARKLINE_COLUMN_ID } from "../../../../../components/price-sparkline/view";
import { CHART_COMPOSER_TEMPLATE_ID } from "../../../equities/chart-composer/catalog-inventory";
import { formulaStreamOrder, listedWarmup, useFormulaBars, useFormulaRecords, useFormulaRows, type ListedFormula } from "./formula-rows";
import { buildWatchlistTableGroups, toggleCollapsedGroup, useWatchlistGroupActions, type CollapsedGroup } from "./groups";
import { useWatchlistRowOrder } from "./row-order";
import { useCollectionEarningsMenu } from "./earnings-calendar";
import { TableExample } from "../../../../../components/ui/table-example";

/** Columns that need the portfolio's total. */
/** A book as it looks with holdings, under the empty one. */
const PORTFOLIO_EXAMPLE = {
  columns: [
    { label: "Ticker", width: 8 }, { label: "Shares", width: 8, align: "right" as const }, { label: "Last", width: 9, align: "right" as const },
    { label: "Value", width: 10, align: "right" as const }, { label: "P&L", width: 9, align: "right" as const },
  ],
  rows: [["AAPL", "40", "$273.80", "$10,952", "+18.4%"], ["ASML", "12", "€902.10", "€10,825", "+6.1%"], ["7203", "300", "¥3,214", "¥964,200", "-2.7%"]],
};
const ALLOCATION_COLUMN_IDS = new Set(["weight", "drift", "trade", "trade_value"]);

// Rows follow every tick. Totals walk the whole collection, so the footer
// coalesces to about four updates a second and the weight denominator to one.
const FOOTER_TOTALS_THROTTLE_MS = 250;
const WEIGHT_TOTAL_THROTTLE_MS = 1_000;
const DAY_MS = 86_400_000;
/** DRIFT sorts by its size, so its first click puts the largest drift on top. */
const firstSortDirection = (columnId: string) => columnId === "drift" ? "desc" as const : "asc" as const;
/** One fallback for every render: a fresh `{}` would read as a changed value each time. */
const NO_COLLECTION_SORTS: Record<string, CollectionSortPreference> = {};
/** What the pane's `cursorSummaryRow` holds while the cursor is on the CASH row. */
const CASH_SUMMARY_ROW = "cash";
/** What it holds, before the group's id, while the cursor is on a watchlist group's header. */
const GROUP_SUMMARY_ROW = "group:";
/** What it holds, before the formula's key, while the cursor is on a ratio's or a spread's row. */
const FORMULA_SUMMARY_ROW = "formula:";
const NO_COLLAPSED_GROUPS: CollapsedGroup[] = [];

export function PortfolioListPane({ focused, width, height }: PaneProps) {
  const activateTicker = useTickerSourceActivate();
  const paneInstance = usePaneInstance();
  const appActive = useAppVisible();
  const config = usePaneAppConfig();
  const tickersBySymbol = useAppSelector((state) => state.tickers);
  const cachedFinancials = useAppSelector((state) => state.financials);
  const brokerAccounts = useAppSelector((state) => state.brokerAccounts);
  const refreshingSize = useAppSelector((state) => state.refreshing.size);
  const paneCollection = usePaneCollection();
  const liveStreaming = useLiveStreamingSetting();

  const [currentCollectionId, setCurrentCollectionId] = usePaneStateValue<string>("collectionId", paneCollection.collectionId ?? "");
  const [committedCursorSymbol, setCommittedCursorSymbol] = usePaneStateValue<string | null>("cursorSymbol", null);
  // The CASH row's, a group header's and a formula's cursor have a key of their own: `cursorSymbol`, which followers,
  // recent tickers and saved layouts read, only ever holds a ticker, and keeps the last one while the cursor is on them.
  const [cursorSummaryRow, setCursorSummaryRow] = usePaneStateValue<string | null>("cursorSummaryRow", null);
  const committedCursorRow = cursorSummaryRow === CASH_SUMMARY_ROW ? CASH_ROW_KEY
    : cursorSummaryRow?.startsWith(GROUP_SUMMARY_ROW) ? groupRowKey(cursorSummaryRow.slice(GROUP_SUMMARY_ROW.length))
      : cursorSummaryRow?.startsWith(FORMULA_SUMMARY_ROW) ? formulaRowKey(cursorSummaryRow.slice(FORMULA_SUMMARY_ROW.length))
        : committedCursorSymbol;
  const commitCursorRow = useCallback((row: string | null) => {
    if (row === CASH_ROW_KEY) {
      setCursorSummaryRow(CASH_SUMMARY_ROW);
      return;
    }
    const group = groupIdOfRowKey(row);
    if (group != null) {
      setCursorSummaryRow(`${GROUP_SUMMARY_ROW}${group}`);
      return;
    }
    const formula = formulaKeyOfRow(row);
    if (formula != null) {
      setCursorSummaryRow(`${FORMULA_SUMMARY_ROW}${formula}`);
      return;
    }
    setCursorSummaryRow(null);
    setCommittedCursorSymbol(row);
  }, [setCommittedCursorSymbol, setCursorSummaryRow]);
  const [collectionSorts, setCollectionSorts] = usePaneStateValue<Record<string, CollectionSortPreference>>("collectionSorts", NO_COLLECTION_SORTS);
  const [cashDrawerExpanded, setCashDrawerExpanded] = usePaneStateValue<boolean>("cashDrawerExpanded", false);
  // The watchlist groups this pane shows collapsed, of any list.
  const [collapsedGroups, setCollapsedGroups] = usePaneStateValue<CollapsedGroup[]>("collapsedGroups", NO_COLLAPSED_GROUPS);
  const [, setViewMode] = usePaneSettingValue<PortfolioViewMode>("viewMode", "table");
  const updateColumnIds = useOptionalPaneSettingUpdater(paneInstance?.instanceId ?? null, "columnIds");
  const updatePaneSettings = useUpdatePaneSettings(paneInstance?.instanceId);

  const [streamWindow, setStreamWindow] = useState({ start: 0, end: 24 });
  const [quickAddFocused, setQuickAddFocused] = useState(false);

  const {
    cursorSymbol,
    setCursorSymbol,
    flushCursorSymbol,
    cancelPendingCursorSymbol,
  } = useThrottledCursorSymbol(committedCursorRow, commitCursorRow);

  const paneSettings = useMemo(
    () => getPortfolioPaneSettings(paneInstance?.settings),
    [paneInstance?.settings],
  );
  const language = useAppLanguage();
  const themeColors = useThemeColors();
  const collectionEntries = useMemo(
    () => getCollectionEntries(config),
    [config, language],
  );
  const visibleCollections = useMemo(
    () => resolveScopedCollectionEntries(collectionEntries, paneSettings),
    [collectionEntries, paneSettings],
  );
  const activeCollectionId = resolveActiveCollectionId(currentCollectionId, visibleCollections);
  const isPortfolioTab = getCollectionTypeFromConfig(config, activeCollectionId) === "portfolio";
  const activeCollectionEntry = visibleCollections.find((collection) => collection.id === activeCollectionId) ?? null;
  const currentPortfolio = useMemo(() => (
    isPortfolioTab
      ? config.portfolios.find((portfolio) => portfolio.id === activeCollectionId) ?? null
      : null
  ), [activeCollectionId, config.portfolios, isPortfolioTab]);
  const currentWatchlist = useMemo(() => (
    isPortfolioTab ? null : config.watchlists.find((watchlist) => watchlist.id === activeCollectionId) ?? null
  ), [activeCollectionId, config.watchlists, isPortfolioTab]);
  const viewMode: PortfolioViewMode = isPortfolioTab ? paneSettings.viewMode : "table";
  const valuationBasis = paneSettings.valueAtClose ? "regular-close" as const : "latest-print" as const;

  const collectionTickers = useMemo(
    () => getCollectionTickersFromConfig(config, tickersBySymbol, activeCollectionId),
    [activeCollectionId, config, tickersBySymbol],
  );
  // Totals, money columns and account values are in the portfolio's currency.
  const totalsCurrency = useMemo(
    () => resolvePortfolioTotalsCurrency(currentPortfolio, config.baseCurrency),
    [config.baseCurrency, currentPortfolio],
  );
  // A future counts contracts of the size its terms give, and at the close is valued at its settlement.
  const futuresTerms = usePortfolioFuturesTerms(collectionTickers, { enabled: true, settlement: isPortfolioTab && valuationBasis === "regular-close" });
  const futuresFrontNotes = useFuturesFrontNotes(futuresTerms.terms, { enabled: appActive && viewMode === "table", liveStreaming });
  // A dated lot in another currency costs what its purchase date's FX close says in that currency, as portfolio show values it.
  const purchaseDateFx = usePurchaseDateCostFx(collectionTickers, { enabled: isPortfolioTab, portfolioId: activeCollectionId, into: totalsCurrency });
  const tickers = useMemo(
    () => withPurchaseDateCostFx(withFuturesContractSizes(collectionTickers, futuresTerms.terms), purchaseDateFx, totalsCurrency, activeCollectionId),
    [activeCollectionId, collectionTickers, futuresTerms.terms, purchaseDateFx, totalsCurrency],
  );
  const financialsInstrumentOptions = useMemo(() => ({
    portfolioId: isPortfolioTab ? activeCollectionId : undefined,
  }), [activeCollectionId, isPortfolioTab]);
  // A watchlist's ratios and spreads, worked out from listings it quotes beside its own tickers.
  const formulaRecords = useFormulaRecords(currentWatchlist, tickersBySymbol, tickers);
  const { formulas: listedFormulas, quoted: quotedTickers } = formulaRecords;
  const marketFinancialsMap = useTickerFinancialsMap(quotedTickers, financialsInstrumentOptions);
  // Until a row's snapshot answers, a dash in its company columns may still fill in: PF hides none yet.
  const answeredSnapshots = useAnsweredSnapshots(tickers, financialsInstrumentOptions);
  const financialsMap = useMemo(
    () => buildPortfolioFinancialsMap(quotedTickers, cachedFinancials, marketFinancialsMap, financialsInstrumentOptions),
    [quotedTickers, cachedFinancials, marketFinancialsMap, financialsInstrumentOptions],
  );
  // P&L between two closes (the pane's P&L From), as portfolio show --from reads it; since cost without one.
  const periodPnl = usePanePeriodPnl({
    from: paneSettings.pnlFrom,
    to: paneSettings.pnlTo,
    enabled: isPortfolioTab,
    portfolioId: activeCollectionId,
    tickers: collectionTickers,
    currency: totalsCurrency,
    futures: futuresTerms.terms,
    futuresVersion: futuresTerms.version,
    financialsMap,
    snapshot: (paneInstance?.settings?.periodPnlSnapshot ?? null) as LoadedPeriodPnl | null,
  });
  const periodColumns = periodPnl?.window ? periodPnl : null;
  const valueFlashingEnabled = useAppSelector((state) => state.config.valueFlashingEnabled);

  const accountStateInput = useMemo(() => ({ brokerAccounts, config }), [brokerAccounts, config]);
  const { accountState, accountsError, offline } = usePortfolioAccountState(currentPortfolio, accountStateInput);
  const brokerPortfolio = isPortfolioTab && !!currentPortfolio?.brokerInstanceId;
  // The positions stay as last synced while the broker is away, dated, with one key to bring it back.
  const offlineBrokerFooter = useOfflineBrokerFooter(brokerPortfolio ? offline : null);
  const portfolioTargets = currentPortfolio?.targetWeights;
  // A boolean, so a quote tick does not rebuild the columns.
  const otherCurrencies = holdsOtherCurrencies(tickers, financialsMap, totalsCurrency);
  const baseColumns = useMemo(
    () => resolveVisibleColumns(paneSettings.columnIds, isPortfolioTab, { targetWeights: hasTargetWeights(currentPortfolio), otherCurrencies }),
    [currentPortfolio, isPortfolioTab, language, otherCurrencies, paneSettings.columnIds],
  );
  const paneVisible = usePaneVisible();
  const personalTable = !isPortfolioTab || (!!currentPortfolio && isManualPortfolio(currentPortfolio));
  const personalNameTable = viewMode === "table" && personalTable;
  const hasBaseName = baseColumns.some((column) => column.id === "name");
  const wantsDirectoryNames = paneSettings.nameDisplay !== "hidden" && personalNameTable
    && language.startsWith("zh-") && (hasBaseName || paneSettings.nameDisplay === "auto" || paneSettings.nameDisplay === "always");
  const { shares, exchange } = useMemo(() => nameDirectories(wantsDirectoryNames ? collectionTickers : []), [wantsDirectoryNames, collectionTickers]);
  const [names, setNames] = useState<{ language: string; shares: boolean; exchange: boolean; resolve: Awaited<ReturnType<typeof personalCollectionNames>> }>();
  // A directory once read stays, so going back to a list shows its names at once.
  const needsDirectory = shares || exchange;
  const readShares = shares || !!names?.shares;
  const readExchange = exchange || !!names?.exchange;
  useEffect(() => {
    if (!appActive || !paneVisible || !needsDirectory) return;
    let active = true;
    void personalCollectionNames(language, readShares, readExchange).then(resolve => {
      if (active) setNames({ language, shares: readShares, exchange: readExchange, resolve });
    }).catch(logFailure("portfolio-list", "Could not prepare the Name column"));
    return () => { active = false; };
  }, [appActive, paneVisible, needsDirectory, readShares, readExchange, language]);
  const directoryName = wantsDirectoryNames && names?.language === language ? names.resolve : undefined;
  const directoriesRead = !!directoryName && (names!.shares || !shares) && (names!.exchange || !exchange);
  // In every language a row whose code is a number takes its listing's name beside it. A list without one, such as a
  // US-only list, reads no name and keeps its columns.
  const hasNumberCodes = useMemo(() => paneSettings.nameDisplay === "auto" && personalNameTable && !hasBaseName
    && collectionTickers.some(({ metadata }) => numberCodedListing(metadata.ticker, metadata.exchange)),
  [collectionTickers, hasBaseName, paneSettings.nameDisplay, personalNameTable]);
  const listingName = useMemo<ColumnContext["collectionName"]>(() => hasNumberCodes
    ? (ticker, quote) => numberCodedName(ticker, quote, language, directoryName) : undefined,
  [directoryName, hasNumberCodes, language]);
  const automaticNames = useMemo((): AutomaticNames | null => {
    // Codes alone until every directory this list needs is read: the last list's may not cover its rows.
    if (!listingName || (needsDirectory && !directoriesRead)) return null;
    const quoteOf = (ticker: TickerRecord) => financialsMap.get(ticker.metadata.ticker)?.quote;
    // A Chinese list keeps the Name column its directory names have always had.
    if (directoryName && collectionTickers.some((ticker) => directoryName(ticker, quoteOf(ticker)))) return "column";
    const named = collectionTickers.filter((ticker) => listingName(ticker, quoteOf(ticker))).length;
    return named === 0 ? null : named * 4 >= collectionTickers.length ? "beside" : "few";
  }, [collectionTickers, directoriesRead, directoryName, financialsMap, listingName, needsDirectory]);
  const columns = useMemo(() => withPortfolioNameColumn(baseColumns, {
    mode: paneSettings.nameDisplay,
    viewMode,
    personalTable,
    automatic: automaticNames,
  }), [automaticNames, baseColumns, paneSettings.nameDisplay, personalTable, viewMode]);
  // An explicit Name column keeps the name it always had: the Chinese directory's, or the listing's in full.
  const collectionName = columns.some((column) => column.id === "name") ? listingName ?? directoryName : undefined;
  const showsSparklines = columns.some((column) => column.id === PRICE_SPARKLINE_COLUMN_ID);
  const formulaRows = useFormulaRows(formulaRecords, financialsMap, showsSparklines);
  const flashSymbols = useQuoteFlashMap(financialsMap, valueFlashingEnabled, formulaRows.values);
  // A header dragged to a new place rewrites the Columns setting, so Settings lists them as the table shows them;
  // back in the default order, the setting goes, so columns later added to the defaults still show.
  const changeColumnOrder = useCallback((ids: string[] | undefined) => {
    if (ids === undefined) {
      updateColumnIds(() => undefined);
      return;
    }
    updatePaneSettings(applyPortfolioPaneSetting({
      columnIds: paneSettings.columnIds,
      nameDisplay: paneSettings.nameDisplay,
    }, "columnIds", ids));
  }, [paneSettings.columnIds, paneSettings.nameDisplay, updateColumnIds, updatePaneSettings]);
  const columnReorder = useMemo(() => ({
    control: {
      order: paneSettings.columnIds,
      defaultOrder: DEFAULT_PORTFOLIO_COLUMN_IDS,
      onChange: changeColumnOrder,
    },
  }), [changeColumnOrder, paneSettings.columnIds]);
  const supplementalData = usePortfolioSupplementalData(tickers, columns, appActive, financialsMap);
  // One lookup for the whole list, only while a perpetual column is on screen.
  const showsPerpetuals = viewMode === "table" && columns.some((column) => PERPETUAL_COLUMN_IDS.has(column.id));
  // The rows in view, from the last render: their contracts follow the quote stream.
  const [perpetualsInView, setPerpetualsInView] = useState<ReadonlySet<string>>(() => new Set());
  const perpetuals = useListPerpetuals(tickers, showsPerpetuals, perpetualsInView);
  const openPerpMarket = useOpenPerpMarket();
  const visibleWarmupRequirements = useMemo(
    () => listedWarmup(resolveVisibleWarmupRequirements(columns), tickers),
    [columns, tickers],
  );

  // The broker account's cash when it reports one, else each currency's cash entered by hand.
  const cashLine = useMemo(
    () => isPortfolioTab ? resolvePortfolioCash(currentPortfolio, accountState?.account) : null,
    [accountState, currentPortfolio, isPortfolioTab],
  );
  const trackedCurrencies = useMemo(
    () => buildTrackedCurrencies(tickers, financialsMap, accountState, totalsCurrency,
      cashLine?.source === "manual" ? cashLine.balances.map((balance) => balance.currency) : undefined),
    [accountState, cashLine, financialsMap, tickers, totalsCurrency],
  );
  const exchangeRates = useFxRatesMap(trackedCurrencies);
  // The day's move of a holding in another currency holds that currency's move, as `portfolio show` counts it.
  const fxDayMoves = useFxDayMoves(isPortfolioTab ? trackedCurrencies : [], totalsCurrency);
  const conversionCurrencies = trackedCurrencies.some((currency) => currency !== totalsCurrency) ? trackedCurrencies : [];
  const fxStatus = summarizeFxRates(conversionCurrencies, exchangeRates, (currency) => getSharedMarketDataCoordinator()?.getFxEntry(currency));
  const fxStatusText = fxStatusLabel(fxStatus, language);
  const fxFooterSegment = useMemo(
    () => isPortfolioTab && conversionCurrencies.length > 0
      ? buildPortfolioFxFooterSegment({
        conversionCurrencies,
        baseCurrency: totalsCurrency,
        exchangeRates,
        readEntry: (currency) => getSharedMarketDataCoordinator()?.getFxEntry(currency),
      })
      : null,
    [conversionCurrencies, exchangeRates, isPortfolioTab, language, totalsCurrency, fxStatus.oldestAsOf, fxStatus.stale],
  );
  const activeSort = resolveCollectionSortPreference(activeCollectionId, isPortfolioTab, collectionSorts);
  const accountCurrency = accountState?.account.currency ?? "";
  const convertAccountValue = useCallback(
    (value: number) => convertCurrency(value, accountCurrency, totalsCurrency, exchangeRates),
    [accountCurrency, exchangeRates, totalsCurrency],
  );
  // Each balance in the totals currency; one without a rate has no value and stays out of the total, as an unpriced holding does.
  const cashBalances = useMemo((): AllocationCashBalance[] => (cashLine?.balances ?? []).map(({ amount, currency }) => {
    const value = cashLine?.source === "broker" ? convertAccountValue(amount) : convertCurrency(amount, currency, totalsCurrency, exchangeRates);
    return { amount, currency, value: Number.isFinite(value) ? value : null };
  }), [cashLine, convertAccountValue, exchangeRates, totalsCurrency]);
  // The cash the total counts, and the whole cash line, unknown while a balance has no rate.
  const cashValue = pricedCashValue(cashBalances);
  const cashLineValue = cashBalances.every((balance) => balance.value != null) ? cashValue : null;
  // Only weights divide by the total: skip the walk when nothing shows one.
  const needsWeightTotal = isPortfolioTab
    && (viewMode === "grid" || columns.some((column) => ALLOCATION_COLUMN_IDS.has(column.id)));
  const weightHoldings = useThrottledMemo(
    () => needsWeightTotal ? calculatePortfolioSummaryTotals(
      tickers,
      financialsMap,
      totalsCurrency,
      exchangeRates,
      isPortfolioTab,
      activeCollectionId,
      valuationBasis,
      futuresTerms.terms,
    ).allocationHoldings : undefined,
    [financialsMap],
    [activeCollectionId, exchangeRates, futuresTerms.terms, isPortfolioTab, needsWeightTotal, tickers, totalsCurrency, valuationBasis],
    WEIGHT_TOTAL_THROTTLE_MS,
  );
  // Priced holdings plus cash, or a hedged book's gross exposure, as `portfolio show` weighs them.
  const weightBase = weightHoldings ? allocationWeightBase(weightHoldings, cashValue) : null;
  const portfolioWeightBase = weightBase?.value ?? undefined;
  const portfolioWeightBasis = weightBase?.basis;

  // The header, footer and notices move with live quotes a few times a second,
  // not on every tick.
  const portfolioSummaryTotals = useThrottledMemo(
    () => calculatePortfolioSummaryTotals(
      tickers,
      financialsMap,
      totalsCurrency,
      exchangeRates,
      isPortfolioTab,
      activeCollectionId,
      valuationBasis,
      futuresTerms.terms,
      fxDayMoves,
    ),
    [financialsMap],
    [activeCollectionId, exchangeRates, futuresTerms.terms, fxDayMoves, isPortfolioTab, language, tickers, totalsCurrency, valuationBasis],
    FOOTER_TOTALS_THROTTLE_MS,
  );

  const now = useColumnClock(columns, appActive && viewMode === "table");
  // A row outside the list's home market shows its venue (BA:LSE in a US list).
  const homeMarket = useMemo(() => listHomeMarket(collectionTickers), [collectionTickers]);
  const baseColumnContext = useMemo(() => ({
    collectionName,
    activeTab: isPortfolioTab ? activeCollectionId : undefined,
    homeMarket,
    language,
    baseCurrency: totalsCurrency,
    exchangeRates,
    fxDayMoves,
    // A watchlist values nothing: its LAST is the regular session's, as `quote` heads it.
    ...(isPortfolioTab ? { valuationBasis } : {}),
    portfolioWeightBase,
    portfolioWeightBasis,
    portfolioTargets,
    supplementalVersion: supplementalData.version,
    analystResearch: supplementalData.analystResearch,
    corporateActions: supplementalData.corporateActions,
    earningsEvents: supplementalData.earningsEvents,
    perpetuals: perpetuals.markets,
    perpetualsVersion: perpetuals.version,
    futuresTerms: futuresTerms.terms,
    futuresTermsVersion: futuresTerms.version,
    ...(periodColumns ? { periodPnl: { rows: periodColumns.rows, pending: periodColumns.pending, lines: periodSummaryLines(periodColumns.result) }, periodPnlVersion: periodColumns.version } : {}),
  }), [
    activeCollectionId,
    collectionName,
    exchangeRates,
    fxDayMoves,
    futuresTerms,
    homeMarket,
    isPortfolioTab,
    language,
    periodColumns,
    perpetuals,
    portfolioTargets,
    portfolioWeightBase,
    portfolioWeightBasis,
    supplementalData,
    totalsCurrency,
    valuationBasis,
  ]);
  // Cells and sort keys share each row's position figures: the clock does not move them.
  const columnContext: ColumnContext = useMemo(() => sharePositionMetrics({ ...baseColumnContext, now }, baseColumnContext), [baseColumnContext, now]);
  // The order only follows the per-second clock when sorting by quote age;
  // day-based columns read the day, which the day's start stands for.
  const sortNow = activeSort.columnId === "latency" ? now : Math.floor(now / DAY_MS) * DAY_MS;
  const sortContext: ColumnContext = useMemo(() => sharePositionMetrics({ ...baseColumnContext, now: sortNow }, baseColumnContext), [baseColumnContext, sortNow]);

  const candidateSort = useMemo(
    () => sortTickers(formulaRecords.rows, formulaRows.financialsMap, activeSort, sortContext, columns),
    [formulaRecords.rows, formulaRows.financialsMap, activeSort, sortContext, columns],
  );
  const candidateSymbols = useMemo(
    () => candidateSort.tickers.map((ticker) => ticker.metadata.ticker),
    [candidateSort],
  );
  // A row the reader moved shows in its new place at once.
  const orderResetKey = `${activeCollectionId}|${activeSort.columnId ?? ""}|${activeSort.direction}|${activeSort.columnId === "name" ? objectVersion(collectionName) : 0}|${currentWatchlist?.order?.join(" ") ?? ""}`;
  // Rows getting their first figure (the quotes landing after the rows) take their place at once.
  const orderedSymbols = useThrottledTickerOrder(candidateSymbols, orderResetKey, { valuedSymbols: candidateSort.valued });
  // Keyed on the records, not the re-sorted candidates, so the rows keep their
  // identity across ticks until the throttled order actually moves.
  const rowByKey = useMemo(
    () => new Map(formulaRecords.rows.map((ticker) => [ticker.metadata.ticker, ticker])),
    [formulaRecords.rows],
  );
  const sortedTickers = useMemo(
    () => orderedSymbols.flatMap((symbol) => {
      const ticker = rowByKey.get(symbol);
      return ticker ? [ticker] : [];
    }),
    [orderedSymbols, rowByKey],
  );
  // A watchlist with groups shows its rows under them, each group sorted on its own; any other list has none.
  const tableGroups = useMemo(
    () => viewMode === "table" ? buildWatchlistTableGroups(currentWatchlist, sortedTickers, collapsedGroups) : undefined,
    [collapsedGroups, currentWatchlist, sortedTickers, viewMode],
  );
  // The rows the table shows, in its order: a collapsed group's are left out.
  const displayedTickers = useMemo(
    () => tableGroups ? tableGroups.flatMap((group) => group.collapsed ? [] : group.tickers) : sortedTickers,
    [sortedTickers, tableGroups],
  );
  // The order quotes stream in: the rows shown, which the visible range counts, then a collapsed group's, off screen.
  const streamOrder = useMemo(
    () => tableGroups ? [...displayedTickers, ...tableGroups.flatMap((group) => group.collapsed ? group.tickers : [])] : sortedTickers,
    [displayedTickers, sortedTickers, tableGroups],
  );
  const shownGroupKeys = useMemo(() => new Set(tableGroups?.map((group) => groupRowKey(group.id))), [tableGroups]);

  // What LAST shows for each row, snapshotted when the table goes out of sight.
  const priceColumn = viewMode === "table" ? columns.find((column) => column.id === "price") : undefined;
  const lastSeenInputsRef = useRef({ tickers, financialsMap, columnContext, formulaValues: formulaRows.values });
  lastSeenInputsRef.current = { tickers, financialsMap, columnContext, formulaValues: formulaRows.values };
  const readLastPrices = useCallback(() => {
    const prices = new Map<string, number>();
    const inputs = lastSeenInputsRef.current;
    if (!priceColumn) return prices;
    for (const ticker of inputs.tickers) {
      const price = getSortValue(priceColumn, ticker, inputs.financialsMap.get(ticker.metadata.ticker), inputs.columnContext);
      if (typeof price === "number") prices.set(ticker.metadata.ticker, price);
    }
    for (const [key, { value }] of inputs.formulaValues) if (value.value != null) prices.set(key, value.value);
    return prices;
  }, [priceColumn]);
  const appFocused = useAppActive();
  // Away is out of sight, not out of focus: a PF beside the focused pane is still watched.
  const { recap: sinceLastSeen, dismiss: dismissSinceLastSeen } = useSinceLastSeen({
    paneKey: paneInstance?.instanceId,
    present: appFocused && paneVisible,
    afterMs: priceColumn ? sinceLastSeenAfterMs(paneSettings.sinceLastSeen) : null,
    readPrices: readLastPrices,
    pricesVersion: financialsMap,
    resetKey: `${activeCollectionId}|${viewMode}`,
  });

  const selectedIdx = sortedTickers.findIndex((ticker) => ticker.metadata.ticker === cursorSymbol);

  const prefetchInstrument = useCallback((instrument: InstrumentRef) => {
    getSharedMarketDataCoordinator()?.warmTickerGaps(instrument);
  }, []);
  const noteCursorForPrefetch = useCursorNeighborPrefetch({
    tickers: displayedTickers,
    cursorSymbol,
    portfolioId: financialsInstrumentOptions.portfolioId,
    enabled: appActive,
    prefetch: prefetchInstrument,
  });
  const handleCursorChange = useCallback((ticker: TickerRecord) => {
    noteCursorForPrefetch(ticker.metadata.ticker);
  }, [noteCursorForPrefetch]);

  const showCashDrawer = !paneSettings.hideCash && !!(isPortfolioTab && currentPortfolio?.brokerInstanceId && accountState);
  const summaryAccountState = useMemo(
    () => accountState
      ? { account: accountState.account, sourceLabel: accountState.sourceLabel, snapshotBasis: accountState.snapshotBasis }
      : null,
    [accountState],
  );
  // Cash entered by hand gets its own figures; a broker account's cash is already in the header.
  const manualCash = useMemo(() => {
    if (!isPortfolioTab || accountState || (cashLine == null && portfolioTargets?.[CASH_SYMBOL] == null)) return null;
    const allocation = buildPortfolioAllocation({
      holdings: portfolioSummaryTotals.allocationHoldings ?? [],
      cash: cashBalances,
      targets: portfolioTargets,
    });
    return allocation.cash ? { ...allocation.cash, total: allocation.total } : null;
  }, [accountState, cashBalances, cashLine, isPortfolioTab, language, portfolioSummaryTotals, portfolioTargets]);
  // Under the holdings of a book with cash entered by hand or targets, its CASH and TOTAL rows, as
  // `portfolio show` prints them: cash takes a target and a trade like a holding, so the trades add up.
  const showsAllocationRows = isPortfolioTab && viewMode === "table" && !paneSettings.hideCash
    && (cashLine?.source === "manual" || hasTargetWeights(currentPortfolio));
  const allocationRows = useMemo(() => {
    if (!showsAllocationRows) return undefined;
    const allocation = buildPortfolioAllocation({
      holdings: portfolioSummaryTotals.allocationHoldings ?? [],
      cash: cashBalances,
      targets: portfolioTargets,
    });
    return allocationSummaryRows(allocation, {
      currency: totalsCurrency,
      totals: portfolioSummaryTotals,
      period: periodColumns ? {
        total: periodColumns.result?.total ?? null,
        contribution: periodColumns.result?.totalContribution ?? null,
      } : null,
    });
  }, [cashBalances, periodColumns, portfolioSummaryTotals, portfolioTargets, showsAllocationRows, themeColors, totalsCurrency]);
  const cashRowShown = !!allocationRows?.some((row) => row.id === "cash");
  const summarySegments = useMemo(() => buildPortfolioSummarySegments({
    totals: portfolioSummaryTotals,
    accountState: summaryAccountState,
    isPortfolioTab,
    convertAccountValue,
    currency: totalsCurrency,
    baseCurrency: config.baseCurrency,
    manualCash,
    brokerPortfolio,
    valuationBasis,
    cashInTable: cashRowShown,
    otherCurrencies,
    period: periodColumns ? {
      label: periodPnlLabel(periodColumns),
      total: periodColumns.result?.total ?? null,
      contribution: periodColumns.result?.totalContribution ?? null,
    } : null,
  }), [brokerPortfolio, cashRowShown, config.baseCurrency, convertAccountValue, isPortfolioTab, language, manualCash, otherCurrencies, periodColumns, portfolioSummaryTotals,
    summaryAccountState, themeColors, totalsCurrency, valuationBasis]);
  // The header row sits in the pane's one-cell side padding, like the table.
  const summaryWidth = Math.max(0, width - 2);
  const summaryLayout = useMemo(() => layoutPortfolioSummaryHeader(summarySegments, summaryWidth, {
    cashDrawer: showCashDrawer,
    hideHeader: paneSettings.hideHeader,
  }), [paneSettings.hideHeader, showCashDrawer, summarySegments, summaryWidth]);
  const showCollectionTabs = visibleCollections.length > 1;
  const handleCollectionSelect = useCallback((collectionId: string) => {
    cancelPendingCursorSymbol();
    setCurrentCollectionId(collectionId);
  }, [cancelPendingCursorSymbol, setCurrentCollectionId]);
  const { getBrokerAdapter, getBrokerLogo } = usePluginBrokerActions();
  const desktop = useUiCapabilities().nativePaneChrome === true;
  const collectionTabs = useMemo(() => visibleCollections.map((collection) => {
    const portfolio = desktop && collection.kind === "portfolio"
      ? config.portfolios.find((entry) => entry.id === collection.id)
      : undefined;
    // A broker account's tab leads with its broker's logo on the desktop and the web.
    const logo = portfolio ? brokerPortfolioLogo(portfolio, config.brokerInstances, getBrokerAdapter, getBrokerLogo) : null;
    return {
      label: collection.displayName,
      translate: false,
      value: collection.id,
      ...(logo ? { leading: <LogoMark src={logo.src} name={logo.name} /> } : {}),
    };
  }), [config.brokerInstances, config.portfolios, desktop, getBrokerAdapter, getBrokerLogo, visibleCollections]);
  const { strip: tabStrip, rows: headerHeight } = usePaneTabs(showCollectionTabs
    ? {
      tabs: collectionTabs,
      activeValue: activeCollectionId,
      onSelect: handleCollectionSelect,
      focused: focused && !quickAddFocused,
      compact: true,
    }
    : null);
  const summaryHeight = summaryLayout.row.length > 0 && height > headerHeight + 2 ? 1 : 0;
  // The table keeps the paging keys, so the drawer shows its balances rather than
  // scrolling them: it grows to fit, up to half the body once past six rows.
  const bodyRows = height - (headerHeight + summaryHeight);
  const drawerLimit = Math.max(1, Math.min(bodyRows - 2, Math.max(6, Math.floor(bodyRows / 2))));
  const drawerHeight = showCashDrawer && cashDrawerExpanded
    ? Math.min(cashMarginDrawerHeight(accountState, summaryLayout.detail.length), drawerLimit)
    : 0;

  // An intentionally empty portfolio or watchlist reports a confirmed empty state so headless captures succeed cleanly.
  useRemoteUiNode(displayedTickers.length === 0 ? {
    role: "pane-empty-result",
    label: "No tickers",
  } : null);

  const handleVisibleRangeChange = useCallback(({ start, end }: TickerListVisibleRange) => {
    setStreamWindow((current) => (
      current.start === start && current.end === end ? current : { start, end }
    ));
  }, []);

  const setSortPreference = useCallback((preference: CollectionSortPreference) => {
    if (!activeCollectionId) return;
    setCollectionSorts({
      ...collectionSorts,
      [activeCollectionId]: preference,
    });
  }, [activeCollectionId, collectionSorts, setCollectionSorts]);

  const handleHeaderClick = useCallback((columnId: string) => {
    setSortPreference(nextHeaderSort(activeSort, columnId, {
      firstDirection: firstSortDirection,
      resetTo: { columnId: null, direction: "asc" },
    }));
  }, [activeSort.columnId, activeSort.direction, setSortPreference]);

  // A row opens the listing it shows: AAA held on ASX under its bare key is that fund, not the US one typed AAA means.
  const openTickerFloating = useCallback((ticker: TickerRecord, options?: { newPane?: boolean }) => {
    activateTicker(ticker.metadata.ticker, { floating: true, newPane: options?.newPane, exchange: ticker.metadata.exchange });
  }, [activateTicker]);

  const toggleViewMode = useCallback(() => {
    if (!isPortfolioTab) return;
    setViewMode((current) => current === "table" ? "grid" : "table");
  }, [isPortfolioTab, setViewMode]);

  const { createPaneFromTemplate, notify } = usePluginAppActions();
  // A ratio or a spread opens its chart in G, on the listings the row was added on.
  const openFormulaChart = useCallback(({ formula, spec }: ListedFormula) => {
    if (spec) createPaneFromTemplate(CHART_COMPOSER_TEMPLATE_ID, { shareData: { chartSpec: spec } });
    else notify({ type: "error", body: tf("This version cannot chart {formula}. Update Gloomberb.", { formula: formula.expression }) });
  }, [createPaneFromTemplate, notify]);

  // A perpetual opens PERP on its market's history, as its PERP% and FUND 8H cells do; any other row its research.
  const handleRowActivate = useCallback((ticker: TickerRecord) => {
    flushCursorSymbol(ticker.metadata.ticker);
    const formula = listedFormulas.get(ticker.metadata.ticker);
    if (formula) {
      openFormulaChart(formula);
      return;
    }
    const perpetual = perpetualListing(ticker.metadata.ticker, ticker.metadata.exchange);
    if (perpetual) openPerpMarket(perpetual.marketId);
    else openTickerFloating(ticker);
  }, [flushCursorSymbol, listedFormulas, openFormulaChart, openPerpMarket, openTickerFloating]);
  const handleTickerAdded = useCallback((symbol: string) => {
    setCursorSymbol(symbol, { immediate: true });
  }, [setCursorSymbol]);

  const openTickerInNewPane = useCallback((ticker: TickerRecord) => {
    // A formula has no research of its own: its chart always opens in a new pane.
    if (listedFormulas.has(ticker.metadata.ticker)) {
      handleRowActivate(ticker);
      return;
    }
    flushCursorSymbol(ticker.metadata.ticker);
    openTickerFloating(ticker, { newPane: true });
  }, [flushCursorSymbol, handleRowActivate, listedFormulas, openTickerFloating]);

  // `c` (cash), `d` (delete), and `s` (table or grid) are footer hints, which
  // bind their own keys in both views; the table only adds Shift+Enter.
  const handleTableKeyDown = useCallback((event: DataTableKeyEvent) => {
    if (!focused) return;
    // The next key clears the moves since last seen, as a click in the table does.
    dismissSinceLastSeen();

    const key = event.name;
    const isEnter = key === "enter" || key === "return";

    if (isEnter && event.shift && !event.ctrl && !event.meta && !event.alt) {
      event.preventDefault?.();
      event.stopPropagation?.();
      // The cash row opens nothing.
      const ticker = selectedIdx >= 0 ? sortedTickers[selectedIdx] : undefined;
      if (ticker) openTickerInNewPane(ticker);
      return true;
    }

    return false;
  }, [dismissSinceLastSeen, focused, openTickerInNewPane, selectedIdx, sortedTickers]);

  useEffect(() => {
    if (activeCollectionId !== currentCollectionId) {
      cancelPendingCursorSymbol();
      setCurrentCollectionId(activeCollectionId);
    }
  }, [activeCollectionId, cancelPendingCursorSymbol, currentCollectionId, setCurrentCollectionId]);

  useEffect(() => {
    if (sortedTickers.length === 0) {
      if (cursorSymbol !== null) setCursorSymbol(null, { immediate: true });
      return;
    }

    // The cash row and a group's header take the cursor too, while they are shown.
    const hasSelection = cursorSymbol && ((cursorSymbol === CASH_ROW_KEY && cashRowShown) || shownGroupKeys.has(cursorSymbol)
      || displayedTickers.some((ticker) => ticker.metadata.ticker === cursorSymbol));
    if (!hasSelection) {
      // Every group collapsed: the first header.
      const first = displayedTickers[0]?.metadata.ticker ?? (tableGroups?.[0] ? groupRowKey(tableGroups[0].id) : null);
      if (first) setCursorSymbol(first, { immediate: true });
    }
  }, [cashRowShown, cursorSymbol, displayedTickers, setCursorSymbol, shownGroupKeys, sortedTickers.length, tableGroups]);

  const effectiveStreamWindow = useMemo(() => (
    viewMode === "grid"
      ? { start: 0, end: Math.min(sortedTickers.length, 96) }
      : {
        start: streamWindow.start,
        end: Math.min(displayedTickers.length, Math.max(streamWindow.end, height + 4)),
      }
  ), [displayedTickers.length, height, sortedTickers.length, streamWindow, viewMode]);

  const perpetualsInViewKey = showsPerpetuals
    ? displayedTickers.slice(effectiveStreamWindow.start, effectiveStreamWindow.end).map((ticker) => ticker.metadata.ticker).join("\u001f")
    : "";
  useEffect(() => {
    setPerpetualsInView(new Set(perpetualsInViewKey ? perpetualsInViewKey.split("\u001f") : []));
  }, [perpetualsInViewKey]);

  // A formula in view streams its listings in its place.
  const stream = useMemo(
    () => formulaStreamOrder(formulaRecords, streamOrder, effectiveStreamWindow),
    [effectiveStreamWindow, formulaRecords, streamOrder],
  );
  useFormulaBars(formulaRecords, displayedTickers.slice(effectiveStreamWindow.start, effectiveStreamWindow.end), appActive && showsSparklines);
  usePortfolioPaneStreaming({
    appActive,
    activeCollectionId: isPortfolioTab ? activeCollectionId : undefined,
    sortedTickers: stream.tickers,
    cursorSymbol,
    streamWindow: stream.window,
    isPortfolioTab,
    activeSort,
    financialsMap,
    visibleWarmupRequirements,
    liveStreaming,
  });

  // The footer speaks of the quotes on screen, a formula's listings among them.
  const footerTickers = listedFormulas.size > 0 ? quotedTickers : sortedTickers;
  // The quotes' time of today drops its day; the next day the footer names it.
  const utcDay = useUtcDay();
  const summaryFooterInfo = useThrottledMemo(() => buildPortfolioFooterSegments({
    accountState: summaryAccountState,
    accountStatusText: accountsError
      ? `Accounts unavailable: ${accountsError}`
      : brokerPortfolio && !accountState ? "Acct missing" : undefined,
    brokerOffline: brokerPortfolio && offline ? { dated: offline.syncedAt != null } : undefined,
    financialsMap,
    isPortfolioTab,
    refreshingSize,
    sortedTickers: footerTickers,
    quotesFormulas: listedFormulas.size > 0,
    totals: portfolioSummaryTotals,
  }), [financialsMap, footerTickers], [
    accountState,
    accountsError,
    brokerPortfolio,
    isPortfolioTab,
    offline,
    portfolioSummaryTotals,
    refreshingSize,
    summaryAccountState,
    utcDay,
  ], FOOTER_TOTALS_THROTTLE_MS);
  const fxWarning = !!(fxStatus.stale || fxStatus.unknownTime || fxStatus.unavailable);
  // Signed out or free, the rows' prices are the delayed ones; a list of coins is live and says nothing.
  const quoteDelay = useQuoteDelayFooter(rowQuotes(footerTickers, financialsMap), "portfolio-delay");
  const summaryNotices = isPortfolioTab
    ? buildPortfolioSummaryNotices({
      totals: portfolioSummaryTotals,
      accountState: summaryAccountState,
      baseCurrency: totalsCurrency,
      convertAccountValue,
      fxStatus: fxWarning ? fxStatus : undefined,
    })
    : fxWarning ? [`${scopedText("portfolio:", "FX")} ${fxStatusText}`] : [];

  const dispatch = useAppDispatch();
  const dialog = useDialog();
  const appStateRef = useAppStateRef();
  const removalCollection = useMemo(
    () => removableCollection(config, activeCollectionId),
    [activeCollectionId, config, language],
  );
  const selectedRow = cursorSymbol ? rowByKey.get(cursorSymbol) : undefined;
  const selectedFormula = cursorSymbol ? listedFormulas.get(cursorSymbol) : undefined;
  const selectedTicker = selectedFormula ? undefined : selectedRow;
  const sortedTickersRef = useRef(displayedTickers);
  sortedTickersRef.current = displayedTickers;
  const removingRef = useRef(false);
  // Asks first: a manual portfolio's position goes with the row, and a stray
  // key should not take either.
  const removeSelectedTicker = useCallback(async () => {
    if (!removalCollection || !selectedTicker || removingRef.current) return;
    const symbol = selectedTicker.metadata.ticker;
    const collection = removalCollection;
    removingRef.current = true;
    try {
      const confirmed = await confirmDialog(dialog, {
        title: tf("Remove {symbol} from {collection}?", { symbol, collection: collection.name }),
        body: tickerRemovalSummary(selectedTicker, collection),
        confirmLabel: "Remove",
      });
      if (!confirmed) return;

      // The record as it is now, in case a sync touched it while the dialog was open.
      const current = appStateRef.current.tickers.get(symbol) ?? selectedTicker;
      const result = removeTickerFromCollection(current, collection);
      if (!result.changed) {
        notify({ type: "info", body: tf("{symbol} is not in {collection}.", { symbol, collection: collection.name }) });
        return;
      }
      const registry = getSharedRegistry();
      if (!registry) throw new Error("No ticker repository");
      await registry.tickerRepository.saveTicker(result.ticker);
      const symbols = sortedTickersRef.current.map((ticker) => ticker.metadata.ticker);
      setCursorSymbol(cursorAfterRemoval(symbols, symbol), { immediate: true });
      dispatch({ type: "UPDATE_TICKER", ticker: result.ticker });
      // Out of its group too: added back later, it starts in none.
      if (collection.kind === "watchlist") {
        const config = appStateRef.current.config;
        const next = withoutWatchlistSymbols(config, collection.id, [symbol]);
        if (next !== config) {
          dispatch({ type: "SET_CONFIG", config: next });
          scheduleConfigSave(next);
        }
      }
      notify({ type: "success", body: tf("Removed {symbol} from {collection}.", { symbol, collection: collection.name }) });
    } catch {
      notify({ type: "error", body: tf("Failed to remove {symbol}.", { symbol }) });
    } finally {
      removingRef.current = false;
    }
  }, [appStateRef, dialog, dispatch, notify, removalCollection, selectedTicker, setCursorSymbol]);

  const removeFormula = useCallback(async ({ key, formula }: ListedFormula) => {
    if (!removalCollection || removingRef.current) return;
    const symbol = formula.expression;
    const collection = removalCollection;
    removingRef.current = true;
    try {
      const confirmed = await confirmDialog(dialog, {
        title: tf("Remove {symbol} from {collection}?", { symbol, collection: collection.name }),
        body: [t("Its listings and other lists stay.")],
        confirmLabel: "Remove",
      });
      if (!confirmed) return;

      // The list as it is now, in case a sync touched it while the dialog was open.
      const current = appStateRef.current.config;
      const next = removeWatchlistFormulas(current, collection.id, [key]);
      if (next === current) {
        notify({ type: "info", body: tf("{symbol} is not in {collection}.", { symbol, collection: collection.name }) });
        return;
      }
      const rows = sortedTickersRef.current.map((row) => row.metadata.ticker);
      applyConfig(appStateRef.current, dispatch, next);
      setCursorSymbol(cursorAfterRemoval(rows, formulaRowKey(key)), { immediate: true });
      notify({ type: "success", body: tf("Removed {symbol} from {collection}.", { symbol, collection: collection.name }) });
    } finally {
      removingRef.current = false;
    }
  }, [appStateRef, dialog, dispatch, notify, removalCollection, setCursorSymbol]);
  const startFormulaRemoval = useCallback((formula: ListedFormula) => {
    removeFormula(formula).catch(logFailure("portfolio-list", "Remove a formula from a watchlist failed"));
  }, [removeFormula]);

  // A broker's positions export, previewed and then saved to a portfolio; the new one is shown.
  const positionsImport = usePositionsImport({
    activePortfolio: currentPortfolio,
    onImported: setCurrentCollectionId,
  });
  // Open the importer directly when available. Otherwise the command bar offers to
  // install or turn on the plugin, then opens it after the user confirms.
  const startTradingViewImport = useCallback(() => {
    const registry = getSharedRegistry();
    const { config } = appStateRef.current;
    if (paneInstance && isPaneDetached(config.layout, paneInstance.instanceId)) {
      notify({ type: "info", body: t("Open this from the main window.") });
      return;
    }
    const template = "tradingview-pane";
    if (registry?.paneTemplates.has(template) && !registry.getDisabledPaneTemplateOwner(template, config.disabledPlugins)) {
      createPaneFromTemplate(template, { forceNewPane: true });
    } else {
      registry?.openCommandBar("TVW");
    }
  }, [appStateRef, createPaneFromTemplate, notify, paneInstance]);

  // Setup has its own ways to import. Afterwards, offer the personal list's
  // imports in the empty table or in the pane menu once it has rows.
  const setupDone = useAppSelector((state) => state.config.onboardingComplete === true && !state.config.onboardingProgress);
  const manualBook = setupDone && removalCollection?.kind === "portfolio";
  const offersImport = manualBook && collectionTickers.length === 0;
  const offersBroker = manualBook && brokerAddOffered(config.disabledPlugins);
  const offersTradingView = setupDone && removalCollection?.kind === "watchlist";
  const emptyWatchlist = offersTradingView && sortedTickers.length === 0;
  const emptyActions = offersImport ? (
    <>
      <Button label="Import CSV" onPress={positionsImport.start} />
      {offersBroker ? <Button label="Import from Broker" onPress={startBrokerAdd} /> : null}
    </>
  ) : emptyWatchlist ? <Button label="Import from TradingView" onPress={startTradingViewImport} /> : undefined;
  const emptyExample = offersImport ? <TableExample {...PORTFOLIO_EXAMPLE} /> : undefined;
  // The empty state's buttons are in the pane menu already.
  usePaneMenuItems("portfolio-list-import", () => offersImport ? null : [
    ...(offersTradingView && !emptyWatchlist ? [{ id: "import-from-tradingview", label: t("Import from TradingView…"), onSelect: startTradingViewImport }] : []),
    { id: "import-positions", label: t("Import Positions…"), onSelect: positionsImport.start },
    ...(offersBroker ? [{ id: "import-from-broker", label: t("Import from Broker…"), onSelect: startBrokerAdd }] : []),
  ], [emptyWatchlist, offersBroker, offersImport, offersTradingView, positionsImport.start, startTradingViewImport]);
  // The app's base currency, which manual portfolios total in: the command bar's Base Currency picker, run by name.
  usePaneMenuItems("portfolio-list-base-currency", () => isPortfolioTab ? [
    { id: "base-currency", label: t("Base Currency…"), onSelect: () => getSharedRegistry()?.runCommandBarQuery(BASE_CURRENCY_TITLE) },
  ] : null, [isPortfolioTab]);
  useCollectionEarningsMenu({
    portfolio: currentPortfolio,
    watchlist: currentWatchlist,
    tickerCount: collectionTickers.length,
    setupDone,
    disabledPlugins: config.disabledPlugins,
  });

  // The cursor row's perpetual, for the keyboard: the pane menu opens what clicking its cell opens. A row that is a
  // perpetual market opens its own, as Enter does.
  const cursorPerpetual = showsPerpetuals && cursorSymbol ? perpetuals.markets.get(cursorSymbol) ?? null : null;
  const cursorMarket = useMemo(() => selectedTicker ? perpetualListing(selectedTicker.metadata.ticker, selectedTicker.metadata.exchange) : null,
    [selectedTicker]);
  usePaneMenuItems("portfolio-list-perpetual", () => cursorPerpetual
    ? [{ id: "open-perpetual", label: openPerpLabel(cursorPerpetual), onSelect: () => openPerpMarket(cursorPerpetual.marketId) }]
    : cursorMarket
      ? [{ id: "open-perpetual", label: tf("Open {label}", { label: `PERP ${perpetualDisplaySymbol(cursorMarket)} · ${perpetualVenueName(cursorMarket.exchange)}` }),
        onSelect: () => openPerpMarket(cursorMarket.marketId) }]
      : null, [cursorMarket, cursorPerpetual, openPerpMarket]);

  // The cursor row's target weight: a holding's, or the cash line's on the CASH row.
  const targetRow = useMemo<TargetRow | null>(() => {
    if (!isPortfolioTab || !currentPortfolio) return null;
    if (cursorSymbol === CASH_ROW_KEY) {
      return cashRowShown ? { cash: true, symbol: CASH_SYMBOL, label: "Cash", weight: cashWeight(cashLineValue, portfolioWeightBase, portfolioWeightBasis) } : null;
    }
    if (!selectedTicker) return null;
    const symbol = selectedTicker.metadata.ticker;
    const holding = weightHoldings?.find((entry) => entry.symbol === symbol);
    const weight = holding ? allocationFigures(holding, portfolioWeightBase, null).weight : null;
    return { cash: false, symbol, label: symbol, weight };
  }, [cashLineValue, cashRowShown, currentPortfolio, cursorSymbol, isPortfolioTab, portfolioWeightBase, portfolioWeightBasis, selectedTicker, weightHoldings]);
  const listedSymbols = useMemo(() => new Set(collectionTickers.map((ticker) => ticker.metadata.ticker)), [collectionTickers]);
  useTargetWeightActions({ portfolio: currentPortfolio, row: targetRow, listedSymbols, enabled: focused && viewMode === "table" && !quickAddFocused });

  // A group's header collapses or expands its rows; one collapsing with the cursor in it leaves the cursor on it.
  const toggleGroup = useCallback((id: string) => {
    const group = tableGroups?.find((entry) => entry.id === id);
    if (!group || !activeCollectionId) return;
    if (!group.collapsed && group.tickers.some((ticker) => ticker.metadata.ticker === cursorSymbol)) {
      setCursorSymbol(groupRowKey(id), { immediate: true });
    }
    setCollapsedGroups((current) => toggleCollapsedGroup(current, activeCollectionId, id));
  }, [activeCollectionId, cursorSymbol, setCollapsedGroups, setCursorSymbol, tableGroups]);
  // A row moved to a group that is collapsed opens it, so the cursor stays on the row.
  const showMovedRow = useCallback((row: TickerRecord, group: string | null) => {
    if (!activeCollectionId) return;
    const id = group ?? "";
    setCollapsedGroups((current) => current.filter((entry) => entry.list !== activeCollectionId || entry.group !== id));
    setCursorSymbol(row.metadata.ticker, { immediate: true });
  }, [activeCollectionId, setCollapsedGroups, setCursorSymbol]);
  const cursorGroupId = groupIdOfRowKey(cursorSymbol);
  const groupRowMenuItems = useWatchlistGroupActions({
    watchlist: currentWatchlist,
    cursorRow: selectedRow ?? null,
    // Ungrouped has no name to change.
    cursorGroup: cursorGroupId ? cursorGroupId : null,
    enabled: focused && viewMode === "table" && !quickAddFocused,
    onMoved: showMovedRow,
  });
  const clearSort = useCallback(() => setSortPreference({ columnId: null, direction: "asc" }), [setSortPreference]);
  const rowSections = useMemo(() => tableGroups?.map((group) => group.tickers) ?? [sortedTickers], [sortedTickers, tableGroups]);
  const { rowMove, rowMenuItems: orderRowMenuItems } = useWatchlistRowOrder({
    watchlist: currentWatchlist,
    sections: rowSections,
    // A sort by a column the table no longer has orders nothing.
    sorted: columns.some((column) => column.id === activeSort.columnId),
    onClearSort: clearSort,
  });
  const watchlistRowMenuItems = useMemo(() => groupRowMenuItems && orderRowMenuItems
    ? (ticker: TickerRecord) => [...groupRowMenuItems(ticker), ...orderRowMenuItems(ticker)]
    : undefined, [groupRowMenuItems, orderRowMenuItems]);
  // A formula's row menu is all its own: none of what is offered for a listing means anything for it.
  const { copyText } = useRendererHost();
  const rowMenuItems = useMemo(() => listedFormulas.size === 0 ? watchlistRowMenuItems : (row: TickerRecord): ContextMenuItem[] => {
    const listed = listedFormulas.get(row.metadata.ticker);
    const listItems = watchlistRowMenuItems?.(row) ?? [];
    if (!listed) return listItems;
    return [
      { id: "formula:open", label: tf("Open {symbol} Chart", { symbol: listed.formula.expression }), accelerator: "Enter", onSelect: () => openFormulaChart(listed) },
      { id: "formula:copy", label: t("Copy Formula"), onSelect: () => copyText(listed.formula.expression) },
      { type: "divider", id: "formula:list-divider" },
      ...listItems,
      ...removalCollection
        ? [{ id: "formula:remove", label: tf("Remove from {collection}", { collection: removalCollection.name }), accelerator: "d", onSelect: () => startFormulaRemoval(listed) }]
        : [],
    ];
  }, [copyText, language, listedFormulas, openFormulaChart, removalCollection, startFormulaRemoval, watchlistRowMenuItems]);

  usePaneFooter("portfolio-list", () => ({
    info: [
      ...offlineBrokerFooter.asOf,
      ...summaryFooterInfo,
      ...offlineBrokerFooter.status,
      // The delay clock beside the quotes' source and date. Multi-currency portfolios also name their active FX rate and date.
      ...(quoteDelay ? [quoteDelay] : []),
      ...(fxFooterSegment ? [fxFooterSegment] : []),
      ...(showsPerpetuals && perpetuals.stale ? [{ id: "perpetuals", notice: t("Perpetual futures positions are out of date."), parts: [{ text: "perpetuals stale", tone: "warning" as const }] }] : []),
    ],
    hints: [
      ...offlineBrokerFooter.hints,
      ...(removalCollection
        ? [{
            id: "delete",
            key: "d",
            label: translatedHintLabel("Remove", "elete"),
            title: tf("Remove from {collection}", { collection: removalCollection.name }),
            onPress: () => {
              if (selectedFormula) startFormulaRemoval(selectedFormula);
              else void removeSelectedTicker();
            },
            disabled: !selectedRow,
          }]
        : []),
      ...(showCashDrawer
        ? [{
            id: "cash",
            key: "c",
            label: translatedHintLabel("Cash", "ash"),
            onPress: () => setCashDrawerExpanded(!cashDrawerExpanded),
          }]
        : []),
      // Watchlists have no grid, so only a portfolio offers the switch.
      ...(isPortfolioTab
        ? [{
            id: "view",
            key: "s",
            label: viewMode === "table" ? translatedHintLabel("Grid", " grid") : translatedHintLabel("Table", " table"),
            title: viewMode === "table" ? t("Grid View") : t("Table View"),
            onPress: toggleViewMode,
          }]
        : []),
    ],
  }), [
    cashDrawerExpanded,
    fxFooterSegment,
    fxStatusText,
    fxWarning,
    isPortfolioTab,
    offlineBrokerFooter,
    perpetuals.stale,
    quoteDelay,
    removalCollection,
    removeSelectedTicker,
    selectedFormula,
    selectedRow,
    setCashDrawerExpanded,
    showCashDrawer,
    showsPerpetuals,
    startFormulaRemoval,
    summaryFooterInfo,
    toggleViewMode,
    viewMode,
  ]);

  const quickAddCollectionKind = useMemo<QuickAddCollectionKind | null>(() => {
    if (!activeCollectionId) return null;
    const collectionType = getCollectionTypeFromConfig(config, activeCollectionId);
    if (collectionType === "watchlist") return "watchlist";
    if (collectionType === "portfolio" && currentPortfolio && isManualPortfolio(currentPortfolio)) {
      return "portfolio";
    }
    return null;
  }, [activeCollectionId, config, currentPortfolio]);
  const showQuickAdd = !!(activeCollectionId && activeCollectionEntry && quickAddCollectionKind);
  const quickAddHeight = showQuickAdd ? 1 : 0;
  const selectedFinancials = cursorSymbol ? financialsMap.get(cursorSymbol) : undefined;
  const selectedCap = liveMarketCapitalization(selectedFinancials?.quote, selectedFinancials?.fundamentals);
  // A cap repriced from the live price has no stale valuation date to explain.
  const capNotice = viewMode === "table" && columns.some((column) => column.id === "market_cap")
    && selectedCap?.provenance.kind === "fundamentals" && !selectedCap.live
    ? `${cursorSymbol} market cap: ${describeFundamentalMarketCap(selectedCap.provenance)}.` : undefined;
  const multiplierNotice = isPortfolioTab && selectedTicker && hasUnknownOptionMultiplier(selectedTicker, activeCollectionId)
    ? `${cursorSymbol} has no contract multiplier; its value assumes 1x.` : undefined;
  // The row's change cells say DELISTED; the notice gives its last session.
  const selectedDelisting = selectedFinancials?.quote?.delisting;
  const delistedNotice = selectedDelisting ? `${cursorSymbol}: ${delistingLabel(selectedDelisting)}.` : undefined;
  usePaneNoticeFooter({
    registrationId: "portfolio-list-notices",
    notices: [...summaryNotices, ...periodPnlNotices(periodPnl)],
    focused: focused && !quickAddFocused,
  });
  // What concerns the selected holding is said under the list while it is selected, as a table's row note is:
  // its delisting, where its market cap comes from, its missing multiplier, a formula's own note. The footer's notes are the list's.
  // For a ratio or a spread, why it has no value or what its chart warns of, and the move CHG% cannot say of a value below zero.
  const selectedValue = selectedFormula && formulaRows.values.get(cursorSymbol!)?.value;
  const moveNote = selectedValue && selectedValue.change != null && selectedValue.changePercent == null && !columns.some((column) => column.id === "change")
    ? tf("{change} (no % at or below zero)", { change: formulaChangeText(selectedValue) }) : null;
  const formulaNote = [selectedValue?.note, moveNote].filter(Boolean).join(" ");
  const cursorNote = [delistedNotice, capNotice, multiplierNotice, formulaNote ? `${selectedFormula!.formula.expression}: ${formulaNote}` : null].filter((notice): notice is string => !!notice).join(" ");
  const cursorNoteHeight = cursorNote ? wrapTextLines(cursorNote, Math.max(1, width - 2)).length : 0;
  const baseContentHeight = Math.max(1, height - headerHeight - summaryHeight - drawerHeight - quickAddHeight - cursorNoteHeight);
  const rowSummary = useMemo(() => {
    if (!selectedTicker || cursorSummaryRow || cursorNote || baseContentHeight <= 2) return null;
    // Where most rows are tickers, every one of them would give up a row of the list to repeat what it says.
    if (!automaticNames || automaticNames === "few") return null;
    if (!displayedTickers.some((ticker) => ticker.metadata.ticker === selectedTicker.metadata.ticker)) return null;
    return portfolioRowSummary({
      ticker: selectedTicker,
      quote: financialsMap.get(selectedTicker.metadata.ticker)?.quote,
      collectionName,
      homeMarket,
      width,
    });
  }, [
    automaticNames,
    baseContentHeight,
    collectionName,
    cursorNote,
    cursorSummaryRow,
    displayedTickers,
    financialsMap,
    homeMarket,
    selectedTicker,
    width,
  ]);
  const contentHeight = baseContentHeight;
  const quickAddRow = activeCollectionId && activeCollectionEntry && quickAddCollectionKind ? (
    <QuickAddTickerInput
      collectionId={activeCollectionId}
      collectionKind={quickAddCollectionKind}
      collectionName={activeCollectionEntry.displayName}
      focused={focused}
      width={width}
      onAdded={handleTickerAdded}
      onFocusChange={setQuickAddFocused}
    />
  ) : null;

  return (
    <Box flexDirection="column" width={width} height={height}>
      {tabStrip && (
        <Box flexDirection="column" height={headerHeight}>
          <Box flexDirection="row" height={1}>
            <Box flexShrink={1} overflow="hidden">{tabStrip}</Box>
          </Box>
        </Box>
      )}

      {summaryHeight > 0 && (
        <Box height={1} paddingX={1} overflow="hidden">
          {renderSummarySegments(summaryLayout.row, summaryWidth)}
        </Box>
      )}

      {viewMode === "table" ? (
        <PortfolioTickerTable
          columns={columns}
          focused={focused && !quickAddFocused}
          sortColumnId={activeSort.columnId}
          sortDirection={activeSort.direction}
          onHeaderClick={handleHeaderClick}
          sortedTickers={sortedTickers}
          cursorSymbol={cursorSymbol}
          setCursorSymbol={setCursorSymbol}
          onCursorChange={handleCursorChange}
          financialsMap={formulaRows.financialsMap}
          columnContext={columnContext}
          futuresFrontNotes={futuresFrontNotes}
          flashSymbols={flashSymbols}
          sinceLastSeen={sinceLastSeen}
          onRootKeyDown={handleTableKeyDown}
          onTableMouseDown={dismissSinceLastSeen}
          onVisibleRangeChange={handleVisibleRangeChange}
          visibleRangeBuffer={3}
          resetScrollKey={activeCollectionId}
          onRowActivate={handleRowActivate}
          addTickerShortcut={showQuickAdd ? QUICK_ADD_KEY : undefined}
          emptyActions={emptyActions}
          emptyExample={emptyExample}
          onOpenPerpetual={showsPerpetuals ? openPerpMarket : undefined}
          rootHeight={contentHeight}
          width={width}
          answeredSnapshots={answeredSnapshots}
          exportName={activeCollectionEntry?.name}
          allocationRows={allocationRows}
          columnReorder={columnReorder}
          groups={tableGroups}
          onToggleGroup={toggleGroup}
          rowMove={rowMove}
          onClearSort={rowMove && clearSort}
          rowMenuItems={rowMenuItems}
          rowSummary={rowSummary}
        />
      ) : (
        <PortfolioGrid
          sortedTickers={sortedTickers}
          financialsMap={financialsMap}
          columnContext={columnContext}
          isPortfolioTab={isPortfolioTab}
          cursorSymbol={cursorSymbol}
          setCursorSymbol={(symbol) => setCursorSymbol(symbol)}
          onRowActivate={handleRowActivate}
          onOpenInNewPane={openTickerInNewPane}
          focused={focused && !quickAddFocused}
          width={width}
          height={contentHeight}
          emptyActions={emptyActions}
          emptyExample={emptyExample}
        />
      )}
      <RowNote>{cursorNote}</RowNote>

      {quickAddRow}
      {positionsImport.picker}

      {drawerHeight > 0 && accountState && (
        <Box height={drawerHeight} paddingX={1}>
          <PortfolioCashMarginDrawer
            accountState={accountState}
            detail={summaryLayout.detail}
            onToggle={() => setCashDrawerExpanded(false)}
            width={summaryWidth}
            height={drawerHeight}
          />
        </Box>
      )}

    </Box>
  );
}

/** The cash line's weight, as its row shows it: none against a hedged book's gross exposure. */
function cashWeight(cashValue: number | null, weightBase: number | undefined, basis: "total" | "gross" | undefined): number | null {
  if (cashValue == null || basis === "gross") return null;
  return allocationFigures({ held: true, marketValue: cashValue, units: 0, unitPrice: null }, weightBase, null).weight;
}

/** The quotes of the rows, in order, for the delayed clock, which stops at the first late one. */
function* rowQuotes(tickers: readonly TickerRecord[], financialsMap: ReadonlyMap<string, TickerFinancials>) {
  for (const ticker of tickers) yield financialsMap.get(ticker.metadata.ticker)?.quote;
}
