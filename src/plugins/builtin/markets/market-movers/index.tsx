import { Box, useUiCapabilities } from "../../../../ui";
import { useThemeColors } from "../../../../theme/theme-context";
import { nextHeaderSort } from "../../../../utils/sort-values";
import { useCallback, useEffect, useMemo, useState } from "react";
import { DataTableView, EmptyState, QueryBar, usePaneFooter, usePaneTabs, type DataTableKeyEvent } from "../../../../components";
import { staleFooterSegment } from "../../../../components/layout/pane/status-footer";
import { handleRefreshKey, loadFailureNotice } from "../../../../components/data-table/table-pane";
import type { PaneProps } from "../../../../types/plugin";
import type { PluginModule } from "../../plugin-module";
import { TICKER_RESEARCH_PANE_ID } from "../../../../types/config";
import { publicTickerKey } from "../../../../utils/exchanges";
import { usePaneSettingValue } from "../../../../state/app/context";
import { useAssetData, usePluginPaneChoice, usePluginPaneState, usePluginTickerActions } from "../../../runtime";
import { CLOUD_QUOTE_DELAY_MINUTES, useCloudDisplayScope, usePlanAccess } from "../../../../api-client/plan-access";
import { isPermanentClientError, sourceDidNotAnswer } from "../../../../api-client/errors";
import { markSavedCopy } from "../../../../data/saved-copies";
import { shownPaneChoice } from "../../../../core/state/app/pane-choices";
import { useLiveQuoteEntries } from "../../../../state/hooks/quote-streaming";
import { useAutoRefresh } from "../../../../react/auto-refresh";
import { useAsyncResource } from "../../../../react/async-resource";
import { useQuoteBoard } from "../../shared/use-quote-board";
import { t } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import { useStableColumns } from "../../../../components/ui/data-table/stable-columns";
import { useLocalizedColumns, useTickerColumn } from "../../shared/column-fit";
import { useListDelayFooter } from "../../../cloud-ui";
import {
  attachMarketMoversPersistence,
  MARKET_SUMMARY_SYMBOLS,
  resetMarketMoversPersistence,
  type ScreenerQuote,
  type MarketSummaryQuote,
} from "./screener";
import {
  DEFAULT_SORT_PREFERENCE,
  INDEX_SHORT,
  TABS,
  createRows,
  isProOnlyTab,
  moverExtendedSessions,
  overlayMarketMoverQuotes,
  resolveSummarySymbols,
  resolveTabs,
  sortRows,
  summaryQuoteFromQuote,
  type MarketMoverColumn,
  type MarketMoverRow,
  type MarketMoverSortPreference,
  type MoverQuote,
  type ScreenerTabId,
  type TabId,
} from "./model";
import { loadMarketMoverTab, marketMoverQuoteError } from "./client";
import { moverFreshnessFooter, shownListSession, summaryFooterSegments } from "./footer";
import { isSessionTab, resolveActiveTab, usSessionAt, type UsSession } from "./session";
import { SessionMoversBody } from "./session-body";
import { ANY_FLOAT, minFloatEmptyTitle, minFloatFilter, minFloatShares, partialFloatFooter } from "./min-float";
import { marketMoversHeadless } from "./headless";
import { buildMarketMoverColumns, renderMarketMoverCell } from "./table";
import type { ExtendedSession } from "../../../../market-data/market/status";
import {
  LIVE_STREAMING_QUICK_SETTING,
  useLiveStreamingSetting,
  withLiveStreamingSetting,
} from "../../../../state/hooks/live-streaming";
import {
  buildScreenerQuoteTargets,
  resolveScreenerQuoteFeedStatus,
} from "../../../../market-data/quotes/screener-live-quotes";


/** Stable identity: a fresh literal here would reload the board every render. */
const NO_SAVED_SELECTION: string[] = [];
const SESSION_CHECK_MS = 30_000;
const NO_QUOTES: MoverQuote[] = [];
const moverKey = (row: Pick<ScreenerQuote, "symbol" | "exchange">) => publicTickerKey(row.symbol, row.exchange);
const rowSymbol = (row: { symbol: string }) => row.symbol;

/** What is trading in New York, re-read every half minute so the pane follows 04:00, 09:30 and 16:00. */
function useUsSession(): UsSession {
  const [session, setSession] = useState(() => usSessionAt(Date.now()));
  useEffect(() => {
    const timer = setInterval(() => {
      const next = usSessionAt(Date.now());
      setSession((current) => (current.key === next.key ? current : next));
    }, SESSION_CHECK_MS);
    return () => clearInterval(timer);
  }, []);
  return session;
}

function MarketMoversPane({ focused, width, height }: PaneProps) {
  const liveStreaming = useLiveStreamingSetting();
  const [savedTabs] = usePaneSettingValue<string[]>("tabs", NO_SAVED_SELECTION);
  const [savedSummarySymbols] = usePaneSettingValue<string[]>("summarySymbols", NO_SAVED_SELECTION);
  const tabs = useMemo(() => resolveTabs(savedTabs), [savedTabs]);
  const summarySymbols = useMemo(() => resolveSummarySymbols(savedSummarySymbols), [savedSummarySymbols]);
  // Pane state rather than local state, so a restored layout opens on the tab the user picked.
  const [savedTab, setSavedTab] = usePluginPaneState<TabId>("activeTab", tabs[0]!.id);
  const [pickedIn, setPickedIn] = usePluginPaneState<string | null>("activeTabSession", null);
  const [requestedTab, setRequestedTab] = usePluginPaneState<TabId | null>("requestedTab", null);
  const session = useUsSession();
  const tabIds = useMemo(() => tabs.map((tab) => tab.id), [tabs]);
  const freeTabIds = useMemo(() => tabIds.filter((tab) => !isProOnlyTab(tab)), [tabIds]);
  // A list picked or asked for in this session, as opposed to restored with the workspace.
  const [listChosen, chooseList] = usePluginPaneChoice("activeTab");
  const [requestChosen] = usePluginPaneChoice("requestedTab");
  const access = usePlanAccess();
  const pick = { saved: savedTab, pickedIn, session, requested: requestedTab };
  // Gaps restored for an account without Pro open on the list the session
  // would show without them; the wall shows once Gaps is picked.
  const activeTab = shownPaneChoice(resolveActiveTab({ tabs: tabIds, ...pick }), {
    chosen: listChosen || requestChosen,
    hasProAccess: access.hasProAccess,
    proOnly: isProOnlyTab,
    fallback: freeTabIds.length > 0 ? resolveActiveTab({ tabs: freeTabIds, ...pick }) : tabIds[0]!,
  });

  // The index summary is a quote board like any other, so it runs on the shared
  // one instead of a third parallel pipeline against the same upstream.
  const { quotes: summaryBoard } = useQuoteBoard(summarySymbols, { liveStreaming });
  const summaryQuotes = useMemo<MarketSummaryQuote[]>(() => (
    summarySymbols
      .map((symbol) => {
        const quote = summaryBoard.get(symbol)?.quote;
        return quote ? summaryQuoteFromQuote(symbol, quote) : null;
      })
      .filter((quote): quote is MarketSummaryQuote => !!quote)
  ), [summaryBoard, summarySymbols]);

  // Kept between quotes, so the tab strip skips the renders a board update gives the pane.
  const tabItems = useMemo(() => tabs.map((tab) => ({ label: tab.label, value: tab.id })), [tabs]);
  const selectTab = useCallback((value: string) => {
    // Picking the list already saved changes no value, so say it was picked.
    if (!listChosen) chooseList();
    setSavedTab(value as TabId);
    setPickedIn(session.key);
    if (requestedTab) setRequestedTab(null);
  }, [chooseList, listChosen, requestedTab, session.key, setPickedIn, setRequestedTab, setSavedTab]);
  const { strip: tabStrip } = usePaneTabs({ tabs: tabItems, activeValue: activeTab, onSelect: selectTab, focused, compact: true, variant: "bare" });

  return (
    <Box flexDirection="column" width={width} height={height}>
      {tabStrip && <Box height={1} paddingX={1}>{tabStrip}</Box>}
      {isSessionTab(activeTab) ? (
        <SessionMoversBody
          view={activeTab}
          height={height - (tabStrip ? 1 : 0)}
          session={session}
          focused={focused}
          width={width}
          summaryQuotes={summaryQuotes}
          liveStreaming={liveStreaming}
        />
      ) : (
        <ScreenerMoversBody
          activeTab={activeTab}
          hasLiveAccess={access.hasLiveAccess}
          focused={focused}
          width={width}
          summaryQuotes={summaryQuotes}
          liveStreaming={liveStreaming}
        />
      )}
    </Box>
  );
}

/** Gainers, losers, most active and trending: day screeners with live quotes on the rows. */
function ScreenerMoversBody({ activeTab, hasLiveAccess, focused, width, summaryQuotes, liveStreaming }: {
  activeTab: ScreenerTabId;
  hasLiveAccess: boolean;
  focused: boolean;
  width: number;
  summaryQuotes: MarketSummaryQuote[];
  liveStreaming: boolean;
}) {
  const dataProvider = useAssetData();
  const scope = useCloudDisplayScope();
  const { pinTicker } = usePluginTickerActions();
  const [minFloatValue, setMinFloatValue] = usePluginPaneState<string>("minFloat", ANY_FLOAT);
  // Trending carries no float, so the minimum is not offered there.
  const floatFiltered = activeTab !== "trending";
  const minFloat = floatFiltered ? minFloatShares(minFloatValue) : null;
  const listKey = JSON.stringify([activeTab, minFloat, scope, dataProvider?.id]);
  const loader = useCallback(async (forceRefresh: boolean) => {
    let result;
    try {
      result = await loadMarketMoverTab(activeTab, dataProvider, { forceRefresh, minFloat });
    } catch (error) {
      if (isPermanentClientError(error)) throw error;
      throw sourceDidNotAnswer("Market movers temporarily unavailable");
    }
    const error = marketMoverQuoteError(result);
    if (error && result.quotes.length === 0) throw sourceDidNotAnswer(error);
    return result.savedAt == null ? result : markSavedCopy(result, result.savedAt);
  }, [activeTab, dataProvider, minFloat, scope]);
  const { data, loading, error, savedAt, load, reload, updatedAt } = useAsyncResource(loader, {
    savedCopy: scope ? { key: ["market-movers", listKey] } : null,
  });
  const visibleQuotes = data?.quotes ?? NO_QUOTES;
  const loadError = error ?? (data && marketMoverQuoteError(data));
  const [selectedSymbol, setSelectedSymbol] = useState<string | null>(null);
  const [sortPreference, setSortPreference] = useState<MarketMoverSortPreference>(DEFAULT_SORT_PREFERENCE);
  const [lastSuccess, setLastSuccess] = useState<{ key: string; at: number } | null>(null);

  const quoteTargets = useMemo(
    () => buildScreenerQuoteTargets(visibleQuotes, selectedSymbol),
    [visibleQuotes, selectedSymbol],
  );
  const {
    entries: liveQuoteEntries,
    freshnessNow,
    subscriptionStartedAt,
  } = useLiveQuoteEntries(quoteTargets, {
    freshnessScopeKey: `market-movers:${activeTab}`,
    liveStreaming,
  });
  const resolvedQuotes = useMemo(
    () => overlayMarketMoverQuotes(visibleQuotes, liveQuoteEntries),
    [liveQuoteEntries, visibleQuotes],
  );
  const feedStatus = useMemo(
    () => resolveScreenerQuoteFeedStatus(quoteTargets, liveQuoteEntries, {
      now: freshnessNow,
      subscriptionStartedAt,
    }),
    [freshnessNow, liveQuoteEntries, quoteTargets, subscriptionStartedAt],
  );
  const rankedRows = useMemo(() => createRows(resolvedQuotes), [resolvedQuotes]);
  // A pre-market or after-hours column only while a row has such a print.
  const extendedSessionsKey = moverExtendedSessions(rankedRows).join(",");
  const trending = activeTab === "trending";
  const language = useAppLanguage();
  const setColumns = useMemo(
    () => buildMarketMoverColumns(width, extendedSessionsKey ? extendedSessionsKey.split(",") as ExtendedSession[] : [], { float: minFloat != null, trending, rows: rankedRows }),
    [extendedSessionsKey, language, minFloat, rankedRows, trending, width],
  );
  // A ticker longer than the column shows whole out of the name's cells.
  // A price tick that changes no width keeps the columns, so only its own row draws again.
  const fittedColumns = useTickerColumn(useStableColumns(setColumns), rankedRows, rowSymbol, width, "symbol", "name");
  const columns = useLocalizedColumns(fittedColumns);
  const rows = useMemo(() => sortRows(rankedRows, sortPreference), [rankedRows, sortPreference]);
  const selectedIdx = selectedSymbol
    ? rows.findIndex((row) => moverKey(row) === selectedSymbol)
    : -1;
  useEffect(() => {
    if (selectedSymbol && selectedIdx >= 0) return;
    const firstRow = rows[0];
    if (firstRow) {
      setSelectedSymbol(moverKey(firstRow));
    } else if (selectedSymbol !== null) {
      setSelectedSymbol(null);
    }
  }, [rows, selectedIdx, selectedSymbol]);

  useEffect(() => {
    if (data && !data.stale && !loadError && savedAt == null && updatedAt != null) setLastSuccess({ key: listKey, at: updatedAt });
  }, [data, listKey, loadError, savedAt, updatedAt]);
  useAutoRefresh(lastSuccess?.key === listKey ? lastSuccess.at : null, load);

  const openSymbol = useCallback((row: MarketMoverRow) => {
    pinTicker(moverKey(row), { floating: true, paneType: TICKER_RESEARCH_PANE_ID, instrument: null });
  }, [pinTicker]);

  const handleHeaderClick = useCallback((columnId: string) => {
    setSortPreference((current) => nextHeaderSort(current, columnId as MarketMoverColumn["id"], {
      resetTo: DEFAULT_SORT_PREFERENCE,
    }));
  }, []);

  const logos = useUiCapabilities().nativePaneChrome === true;
  const themeColors = useThemeColors();
  const renderCell = useCallback((row: MarketMoverRow, column: MarketMoverColumn) => renderMarketMoverCell(row, column, logos), [logos]);
  const handleTableKeyDown = useCallback((event: DataTableKeyEvent) => (
    handleRefreshKey(event, reload, { stopPropagation: true })
  ), [reload]);

  const delayed = trending ? !hasLiveAccess : data?.source === "gloom";
  const quoteDelay = useListDelayFooter(delayed ? CLOUD_QUOTE_DELAY_MINUTES : null, "movers-delay");
  const stale = data && savedAt == null && (data.stale || loadError != null);
  usePaneFooter("market-movers", () => ({
    info: [
      ...(loadError ? [{ id: "load-error", notice: loadFailureNotice(loadError), parts: [{ text: loadError, tone: "warning" as const }] }] : []),
      ...(quoteDelay ? [quoteDelay] : []),
      ...(data ? moverFreshnessFooter(data.asOf, shownListSession(data.asOf, freshnessNow), freshnessNow) : []),
      ...(loading ? [{ id: "loading", progress: true, parts: [{ text: t("loading"), tone: "muted" as const }] }] : []),
      // Live quotes need no word, nor delayed ones, which never stream (the delay says it); a real-time list mixing
      // streamed and polled quotes, or only polling, says so.
      ...(feedStatus && feedStatus !== "live" && !quoteDelay ? [{ id: "feed", parts: [{ text: feedStatus, tone: "muted" as const }] }] : []),
      ...(stale ? [staleFooterSegment()] : []),
      // The FLOAT column shows while a minimum is set; a float the source does not date says so once.
      ...partialFloatFooter(columns.some((column) => column.id === "floatShares"), rows),
      ...summaryFooterSegments(summaryQuotes),
    ],
  }), [columns, data, delayed, feedStatus, freshnessNow, loadError, loading, stale, quoteDelay, rows, savedAt, summaryQuotes, themeColors, updatedAt]);

  return (
    <DataTableView<MarketMoverRow, MarketMoverColumn>
      focused={focused}
      rootBefore={floatFiltered ? (
        <QueryBar width={Math.max(1, width - 2)} filters={[minFloatFilter(minFloatValue, setMinFloatValue)]} />
      ) : undefined}
      selection={{
        kind: "id",
        selectedId: selectedSymbol,
        getId: moverKey,
        onChange: (symbol) => setSelectedSymbol(symbol),
      }}
      onRootKeyDown={handleTableKeyDown}
      resetScrollKey={listKey}
      sortable
      columns={columns}
      items={rows}
      sortColumnId={sortPreference.columnId}
      sortDirection={sortPreference.direction}
      onHeaderClick={handleHeaderClick}
      getItemKey={moverKey}
      onActivate={openSymbol}
      renderCell={renderCell}
      selectedTextOverridesCellColor
      emptyStateTitle={loading ? t("Loading movers...") : loadError ?? (minFloat != null ? minFloatEmptyTitle(minFloatValue) : t("No movers returned."))}
      emptyContent={loadError ? (
        <Box paddingX={1} paddingY={1}>
          <EmptyState title={loadError} message={t("Try again in a moment.")} />
        </Box>
      ) : undefined}
    />
  );
}

export const marketMoversModule: PluginModule = {
  setup(ctx) {
    attachMarketMoversPersistence(ctx.persistence);
  },

  dispose() {
    resetMarketMoversPersistence();
  },

  panes: [
    {
      id: "market-movers",
      name: "Market Movers",
      icon: "T",
      component: MarketMoversPane,
      defaultPosition: "right",
      defaultMode: "floating",
      defaultFloatingSize: { width: 100, height: 36 },
      tableExport: true,
      quickSettings: [LIVE_STREAMING_QUICK_SETTING],
      settings: (context) => withLiveStreamingSetting({
        title: "Market Movers Settings",
        values: {
          tabs: resolveTabs(context.settings.tabs as string[] | undefined).map((tab) => tab.id),
          summarySymbols: resolveSummarySymbols(context.settings.summarySymbols as string[] | undefined),
        },
        fields: [
          {
            key: "tabs",
            label: "Lists",
            type: "ordered-multi-select",
            options: TABS.map((tab) => ({ value: tab.id, label: tab.label })),
          },
          {
            key: "summarySymbols",
            label: "Index summary",
            type: "ordered-multi-select",
            options: MARKET_SUMMARY_SYMBOLS.map((symbol) => ({
              value: symbol,
              label: INDEX_SHORT[symbol] ?? symbol,
            })),
          },
        ],
      }, context.settings),
    },
  ],

  paneTemplates: [
    {
      id: "market-movers-pane",
      paneId: "market-movers",
      label: "Market Movers",
      description: "Top gainers, losers, most active, and trending tickers, pre-market and after-hours movers, and gaps.",
      keywords: ["movers", "gainers", "losers", "active", "trending", "screener", "top", "premarket", "pre-market", "after-hours", "gaps", "gap"],
      shortcut: { prefix: "MOST" },
      headless: marketMoversHeadless,
    },
  ],
};
