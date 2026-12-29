import { useAppLanguage } from "../../../../i18n/react";
import { tf, t } from "../../../../i18n";
import { useLocalizedColumns } from "../../shared/column-fit";
import { ownershipCell, ownershipHint, ownershipText } from "../ownership-display";
import { MISSING_VALUE } from "../../../../utils/format";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DataTableStackView,
  DataTableView,
  EmptyState, PaneStatusBody, QueryBar, StatGrid, usePagedRows, usePaneFooter, usePaneNoticeFooter, usePaneTabs, useQueryBarSearch, useTableLoadMore, type DataTableKeyEvent,
  type PageRequest, type PaneFooterSegment, type PaneHint, type StatItem
} from "../../../../components";
import { useShortcut } from "../../../../react/input";
import { useAppSelector, usePaneSettingValue } from "../../../../state/app/context";
import { colors } from "../../../../theme/colors";
import { TICKER_RESEARCH_PANE_ID } from "../../../../types/config";
import type { PaneProps } from "../../../../types/plugin";
import {
  Box,
  useRendererHost,
  type ScrollBoxRenderable,
} from "../../../../ui";
import { isDetailBackNavigationKey } from "../../../../utils/back-navigation";
import { countEscapeTowardClose } from "../../../../utils/double-escape-close";
import { isPlainKey } from "../../../../utils/keyboard";
import { logFailure } from "../../../../utils/log-failure";
import { newestPeriodOnRight } from "../../../../utils/period-columns";
import { useSearchUpRootKeyDown } from "../../../../components/input-search-bar";
import { nextHeaderSort } from "../../../../utils/sort-values";
import { useAssetData, usePluginPaneState, usePluginTickerActions } from "../../../runtime";
import { useMineTickers } from "../../shared/mine-tickers";
import { usePaneStatusFooter, usePaneStatusLinkFooter } from "../../../../components/layout/pane/status-footer";
import { corporateSplitLookup, createFundPrefetcher, loadBrowserRows, loadFilingPositions, loadFundDetail, loadSplitFactors, type BrowserLoadResult } from "./data";
import { FundOverlapView } from "./overlap-pane";
import { ThirteenFCrowdingPane, ThirteenFTickerHoldingsView } from "./signals-pane";
import { PaneFooterScope, savedCopyFooterInfo } from "../../../../components/layout/pane/footer";
import { handleRefreshKey, loadFailureNotice } from "../../../../components/data-table/table-pane";
import { useClaimResearchTabKeys } from "../../equities/ticker-detail/research-tab-keys";
import { isSignInChange } from "./api";
import { beginScopedRead, useHoldingsScopeKey, useScopedShown } from "./session-scope";
import {
  DEFAULT_BROWSER_SORT,
  DEFAULT_FILING_POSITION_SORT,
  DEFAULT_HOLDING_SORT,
  DEFAULT_TIMELINE_SORT,
  FUND_DETAIL_TABS,
  THIRTEENF_PANE_ID,
  amendmentKind,
  comparedWith,
  browserSortFor,
  buildBrowserColumns,
  priorReturnColumns,
  performanceColumnLayout,
  buildFilingPositionColumns,
  buildFilingPositionRows,
  buildFundHoldingRows,
  buildHoldingColumns,
  buildTimelineColumns,
  buildTimelineRows,
  inferBrowserTabFromQuery,
  isRankedByReportedValue,
  nextThirteenFDue,
  quartersBehindLatest,
  selectedIndexById,
  sortBrowserRows,
  sortFilingPositionRows,
  sortHoldingRows,
  sortTimelineRows,
} from "./model";
import { cappedReadPrompt, cappedReadText, filingDayText, filingGapText, holdingUnreadNotes, isOptionType, isStaleFiling, nextFilingText, quartersOldText } from "./report-notes";
import {
  renderBrowserCell,
  renderFilingPositionCell,
  renderHoldingCell,
  renderTimelineCell,
} from "./table";
import type {
  FilingPositionColumn,
  FilingPositionColumnId,
  FilingPositionRow,
  FundBrowserColumn,
  FundBrowserColumnId,
  FundBrowserRow,
  FundDetailData,
  FundHoldingColumn,
  FundHoldingColumnId,
  FundHoldingRow,
  FundSortPreference,
  FundTimelineColumn,
  FundTimelineColumnId,
  FundTimelineRow,
  LoadStatus,
  ThirteenFDetailTab,
} from "./types";
import { errorMessage } from "../../../../utils/errors";
import { registeredName } from "../../../../tickers/company-name";

interface FundSeed {
  cik: string;
  name: string;
}

const trimSearchValue = (value: string) => value.trim();
const SEARCH_DEBOUNCE_MS = 250;
const LOAD_MORE_THRESHOLD = 10;
const THIRTEENF_TABS = [{ label: "Funds", value: "funds" }, { label: "Crowding", value: "crowding" }];

const rowId = (row: { id: string }) => row.id;

function browserPageSnapshot({ rows, period, quarter, reportedValue, warning, savedAt, hasMore, nextOffset }: BrowserLoadResult): BrowserLoadResult {
  return { rows, period, quarter, reportedValue, warning, savedAt, hasMore, nextOffset };
}

function ThirteenFBrowserPane({ focused, width, height, onDetailChange }: PaneProps & { onDetailChange: (open: boolean) => void }) {
  const language = useAppLanguage();
  const [storedQuery] = usePaneSettingValue("query", "");
  const [initialCik] = usePaneSettingValue("initialCik", "");
  const normalizedQuery = String(storedQuery ?? "").trim();
  const [query, setQuery] = usePluginPaneState<string>("query", normalizedQuery);
  const [sortPreference, setSortPreference] = usePluginPaneState<FundSortPreference<FundBrowserColumnId>>(
    "sortPreference",
    DEFAULT_BROWSER_SORT,
  );
  const browserMode = useMemo(() => inferBrowserTabFromQuery(query), [query]);
  // A ticker query lists its holders with their positions, as `fn 13F` does. A
  // ticker the positions lookup cannot resolve falls back to the holders' books.
  const [tickerFallbackQuery, setTickerFallbackQuery] = useState<string | null>(null);
  const showTickerHoldings = browserMode === "byTicker" && tickerFallbackQuery !== query;
  // Selection is pane state, so a reload or a shared layout keeps the row.
  const [selectedId, setSelectedId] = usePluginPaneState<string | null>("selectedId", null);
  const loadPage = useCallback(({ offset, signal, force }: PageRequest) => (
    loadBrowserRows(browserMode, query, signal, offset > 0 ? { offset } : { forceRefresh: force })
  ), [browserMode, query]);
  // A new query starts from an empty list; a refresh keeps the rows it has.
  const browser = usePagedRows(showTickerHoldings ? null : loadPage, {
    getId: rowId, savedCopy: { key: ["thirteenf-browser", browserMode, query] }, snapshotPage: browserPageSnapshot,
  });
  const { loading, loadingMore, rows } = browser;
  const [reportPaint, setReportPaint] = useState(0);
  useEffect(() => {
    let alive = true;
    void Promise.all(browser.pages.map((page) => page.reportsLoaded ?? Promise.resolve())).then(() => {
      if (alive) setReportPaint((value) => value + 1);
    }, logFailure("thirteenf.pane", "Load filing metadata for fund rows failed"));
    return () => { alive = false; };
  }, [browser.pages]);
  const error = browser.error?.message ?? null;
  // A refresh clears the pages' warnings until it answers.
  const pagesSettled = !loading && !browser.error;
  const warning = useMemo(() => {
    const notes = [...(pagesSettled ? browser.pages.map((page) => page.warning) : []), browser.moreError?.message];
    return [...new Set(notes.filter(Boolean))].join(" ") || null;
  }, [browser.moreError, browser.pages, pagesSettled, reportPaint]);
  // A page a failed refresh answered from a saved copy says when it was saved, as every pane does.
  const savedInfo = useMemo(() => savedCopyFooterInfo(pagesSettled ? browser.pages.map((page) => page.savedAt) : [], false),
    [browser.pages, pagesSettled, reportPaint]);
  const [detailSeed, setDetailSeed] = useState<FundSeed | null>(() => (
    initialCik ? { cik: String(initialCik), name: normalizedQuery || String(initialCik) } : null
  ));
  useEffect(() => { onDetailChange(!!detailSeed); return () => onDetailChange(false); }, [detailSeed, onDetailChange]);
  // A ticker query opens its funds inside the holders view, not through detailSeed.
  const [tickerFundOpen, setTickerFundOpen] = useState(false);
  const handleTickerDetailChange = useCallback((open: boolean) => {
    setTickerFundOpen(open);
    onDetailChange(open);
  }, [onDetailChange]);
  const detailOpen = !!detailSeed || tickerFundOpen;
  const { active: searchFocused, focus: focusSearch, blur: blurSearch, searchProps } = useQueryBarSearch();
  const tableScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const didOpenInitialCikRef = useRef(false);

  useEffect(() => {
    if (!initialCik || didOpenInitialCikRef.current) return;
    didOpenInitialCikRef.current = true;
    setDetailSeed({ cik: String(initialCik), name: query || String(initialCik) });
  }, [initialCik, query]);

  useShortcut((event) => {
    if (!focused || detailOpen) return;
    if (searchFocused) {
      if (isPlainKey(event, "escape")) {
        event.stopPropagation?.();
        event.preventDefault?.();
        blurSearch();
      }
      return;
    }
    if (event.targetEditable) return;
    // The ticker holdings view refreshes itself.
    if (!showTickerHoldings) handleRefreshKey(event, browser.reload, { stopPropagation: true });
  }, { allowEditable: true });

  const rankedByReportedValue = browserMode === "performance" && isRankedByReportedValue(rows);
  const browserSort = useMemo(() => browserSortFor(sortPreference, browserMode, rankedByReportedValue), [sortPreference, browserMode, rankedByReportedValue]);
  // The rows' reports fill the rows in place after their page answers (from the network or a saved copy);
  // a row the table drew before then is drawn again only as a new object.
  const sortedRows = useMemo(() => sortBrowserRows(rows.map((row) => ({ ...row })), browserSort), [rows, browserSort, reportPaint]);
  // The earlier quarters' returns, newest first or with the newest on the right (`newestPeriod`).
  const newestRight = useAppSelector((state) => newestPeriodOnRight(state.config));
  const baseColumns = useMemo(() => {
    if (browserMode !== "performance") return buildBrowserColumns(false);
    if (rankedByReportedValue) return buildBrowserColumns({ withEstimate: false, rankedByReportedValue: true, withCik: false });
    const history = rows[0]?.priorReturns ?? [];
    return [...buildBrowserColumns({ withCik: false }).filter(column => !["rows", "filed"].includes(column.id)), ...priorReturnColumns(history, newestRight)];
  }, [browserMode, newestRight, rows, rankedByReportedValue]);
  const columns = useLocalizedColumns(baseColumns, "ownership");
  // With the newest on the right it opens on the newest quarter, and the oldest leaves first for width.
  const returnLayout = useMemo(() => performanceColumnLayout(columns, newestRight), [columns, newestRight]);

  useEffect(() => {
    if (selectedId && sortedRows.some((row) => row.id === selectedId)) return;
    setSelectedId(sortedRows[0]?.id ?? null);
  }, [selectedId, setSelectedId, sortedRows]);

  const loadMoreFromScroll = useTableLoadMore(tableScrollRef, browser.hasMore, browser.loadMore, LOAD_MORE_THRESHOLD);

  const refresh = browser.reload;
  const updateQuery = useCallback((nextQuery: string) => {
    const trimmed = nextQuery.trim();
    setQuery(trimmed);
    setSelectedId(null);
  }, [setQuery]);

  const openDetail = useCallback((row: FundBrowserRow) => {
    blurSearch();
    setDetailSeed({ cik: row.cik, name: registeredName(row.name) });
  }, [blurSearch]);
  // The fund's first requests are read ahead while the cursor rests on its
  // row, one fund at a time, and stopped when the cursor moves on.
  const prefetcher = useMemo(() => createFundPrefetcher(), []);
  useEffect(() => () => prefetcher.cancel(), [prefetcher]);
  const prefetchDetail = useCallback((row: FundBrowserRow) => prefetcher.prefetch(row.cik), [prefetcher]);

  const reportedValue = useMemo(() => (
    pagesSettled && rankedByReportedValue ? browser.pages.find((page) => page.reportedValue)?.reportedValue : undefined
  ), [browser.pages, pagesSettled, rankedByReportedValue]);
  const reportedThrough = reportedValue?.through
    ? tf("filings through {date}", { date: language === "zh-CN" ? reportedValue.through : filingDayText(reportedValue.through) }) : null;
  const reportedNotice = reportedValue
    ? [reportedThrough,
      !reportedValue.complete && ownershipText("still indexing")].filter(Boolean).join(" · ")
    : null;
  const browserStatusInfo = useMemo<PaneFooterSegment[]>(() => [
        ...(loadingMore ? [{ id: "loading-more", progress: true, parts: [{ text: ownershipText("loading more"), tone: "muted" as const }] }] : []),
        ...(reportedNotice ? [{
          id: "reported-value",
          ...(reportedValue?.complete ? {} : {
            notice: t("The latest 13F filings are still being indexed, so some funds' reported values are not in yet."),
            ...(reportedThrough ? { row: { parts: [{ text: reportedThrough, tone: "muted" as const }] } } : {}),
          }),
          parts: [{ text: reportedNotice, tone: reportedValue?.complete ? ("muted" as const) : ("warning" as const) }] }] : []),
        ...(warning ? [{ id: "warning", notice: loadFailureNotice(warning), parts: [{ text: warning, tone: "warning" as const }] }] : []),
        ...savedInfo,
  ], [language, loadingMore, reportedNotice, reportedThrough, reportedValue?.complete, warning, savedInfo]);
  const searchHints = useMemo(() => [{ id: "search", key: "/", ...ownershipHint("Search", "search"), onPress: focusSearch }], [focusSearch, language]);
  usePaneStatusFooter({
    registrationId: THIRTEENF_PANE_ID,
    enabled: !detailSeed && !showTickerHoldings,
    loading,
    error,
    info: browserStatusInfo,
    hints: searchHints,
  });

  const renderQueryBar = (meta?: string) => (
    <QueryBar
      width={width}
      meta={meta}
      search={{
        value: query,
        onChange: updateQuery,
        placeholder: ownershipText("fund, ticker or CIK"),
        focused: focused && !detailOpen,
        ...searchProps,
        debounceMs: SEARCH_DEBOUNCE_MS,
        normalizeValue: trimSearchValue,
      }}
    />
  );
  // Funds of one quarter have no Period column (`omitWhenSame`): the bar over them says which.
  const firstPeriod = sortedRows[0]?.periodOfReport;
  const sharedPeriod = firstPeriod && sortedRows.length >= 2 && sortedRows.every((row) => row.periodOfReport === firstPeriod) ? firstPeriod : null;
  const rootBefore = renderQueryBar(sharedPeriod ? tf("holdings on {date}", { date: filingDayText(sharedPeriod) }) : undefined);

  const emptyTitle = loading
    ? ownershipText("Loading 13F funds...")
    : error ?? warning ?? ownershipText("No 13F funds found.");

  const handleRefreshRootKey = useCallback((event: DataTableKeyEvent) => handleRefreshKey(event, refresh, { stopPropagation: true }), [refresh]);
  const handleRootKeyDown = useSearchUpRootKeyDown(focusSearch, handleRefreshRootKey);
  const handleTickerRootKeyDown = useSearchUpRootKeyDown(focusSearch);

  if (showTickerHoldings) {
    return (
      <Box flexDirection="column" width={width} height={height}>
        <ThirteenFTickerHoldingsView
          symbol={query.replace(/^\$/, "").toUpperCase()}
          focused={focused && !searchFocused}
          width={width}
          height={height}
          queryBar={renderQueryBar}
          hints={searchHints}
          onRootKeyDown={handleTickerRootKeyDown}
          onUnavailable={() => setTickerFallbackQuery(query)}
          onDetailChange={handleTickerDetailChange}
        />
      </Box>
    );
  }

  return (
    <Box flexDirection="column" width={width} height={height}>
      <DataTableStackView<FundBrowserRow, FundBrowserColumn>
        focused={focused && (!searchFocused || !!detailSeed)}
        detailOpen={!!detailSeed}
        onBack={() => setDetailSeed(null)}
        detailTitle={detailSeed?.name}
        detailContent={detailSeed ? (
          <FundDetailView
            focused={focused}
            seed={detailSeed}
            width={width}
          />
        ) : (
          <Box flexGrow={1} />
        )}
        selection={{
          kind: "id",
          selectedId,
          getId: (row) => row.id,
          onChange: (id) => setSelectedId(id),
        }}
        onActivate={openDetail}
        prefetchDetail={prefetchDetail}
        onRootKeyDown={handleRootKeyDown}
        rootWidth={width}
        rootBefore={rootBefore}
        scrollRef={tableScrollRef}
        onBodyScrollActivity={loadMoreFromScroll}
        resetScrollKey={`${browserMode}:${query}`}
        columns={columns}
        openAtEnd={returnLayout.openAtEnd}
        columnDropOrder={returnLayout.columnDropOrder}
        // Performance adds the quarters' returns in period order after the fund's columns.
        columnReorder={browserMode === "performance" ? false : undefined}
        items={sortedRows}
        sortColumnId={browserSort.columnId}
        sortDirection={browserSort.direction}
        onHeaderClick={(columnId) => {
          setSortPreference(nextHeaderSort(browserSort, columnId as FundBrowserColumnId, {
            firstDirection: columnId === "fund" || columnId === "cik" ? "asc" : "desc",
          }));
        }}
        getItemKey={(row) => row.id}
        renderCell={renderBrowserCell}
        selectedTextOverridesCellColor
        emptyStateTitle={emptyTitle}
      />
    </Box>
  );
}

/** What an open fund shows: its book, the split factors its Est P&L reads, and how its read went. */
interface FundShown {
  data: FundDetailData | null;
  /** The split factors of the lines that moved as across a split; null until their corporate actions answer. */
  splitFactors: ReadonlyMap<string, number | null> | null;
  status: LoadStatus;
  error: string | null;
}

const NOTHING_SHOWN: FundShown = { data: null, splitFactors: null, status: "loading", error: null };

export function FundDetailView({
  focused,
  seed,
  width,
}: {
  focused: boolean;
  seed: FundSeed;
  width: number;
}) {
  const rendererHost = useRendererHost();
  const mine = useMineTickers();
  const [mineOnly, setMineOnly] = usePluginPaneState<boolean>("13f:mine", false);
  const { pinTicker } = usePluginTickerActions();
  const [storedTab, setStoredTab] = usePluginPaneState<ThirteenFDetailTab>("detailTab", "holdings");
  const language = useAppLanguage();
  const activeTab: ThirteenFDetailTab = storedTab === "filings" || storedTab === "overlap" ? storedTab : "holdings";
  const [holdingSort, setHoldingSort] = usePluginPaneState<FundSortPreference<FundHoldingColumnId>>("holdingSort", DEFAULT_HOLDING_SORT);
  const [filingSort, setFilingSort] = usePluginPaneState<FundSortPreference<FundTimelineColumnId>>("filingSort", DEFAULT_TIMELINE_SORT);
  // Selections and the open filing are pane state, so a reload or a shared
  // layout comes back to the same rows.
  const [holdingSelectedId, setHoldingSelectedId] = usePluginPaneState<string | null>("holdingSelectedId", null);
  const [filingSelectedId, setFilingSelectedId] = usePluginPaneState<string | null>("filingSelectedId", null);
  const [openFilingId, setOpenFilingId] = usePluginPaneState<string | null>("openFilingId", null);
  const [filingReturnTab, setFilingReturnTab] = useState<ThirteenFDetailTab | null>(null);
  // All the pane shows of the fund is the sign-in's it was read in: after a sign-in change none of it is shown while
  // the fund is read again, nor when that read fails.
  const scopeKey = useHoldingsScopeKey();
  const [shown, show] = useScopedShown<FundShown>(scopeKey);
  const { data, splitFactors, status, error } = shown ?? NOTHING_SHOWN;
  const abortRef = useRef<AbortController | null>(null);
  const marketData = useAssetData();
  const marketDataRef = useRef(marketData);
  marketDataRef.current = marketData;
  // In the Research pane's 13F tab, h/l move between these sections while the
  // fund is open, as they do in the 13F pane.
  useClaimResearchTabKeys(focused);

  const load = useCallback((refresh = false) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    // The fund, its split factors and how its read went, all read in this one sign-in and shown under its key.
    const read = beginScopedRead();
    const update = (next: (current: FundShown) => FundShown) => {
      if (abortRef.current === controller) show(read.key, (current) => next(current ?? NOTHING_SHOWN));
    };
    update((current) => ({ ...current, status: "loading", error: null }));
    void loadFundDetail(seed.cik, seed.name, controller.signal, {
      forceRefresh: refresh,
      session: read.session,
      // A first load shows the fund as it fills in; a refresh keeps what is on screen until it answers whole.
      ...(refresh ? {} : { onProgress: (partial: FundDetailData | null) => update((current) => ({ ...current, data: partial })) }),
    })
      .then((nextData) => {
        if (abortRef.current !== controller) return;
        update(() => ({ data: nextData, splitFactors: null, status: "loaded", error: null }));
        // The table is up already: a line that moved as across a split has no Est P&L until its corporate actions say whether one happened.
        const provider = marketDataRef.current;
        void (provider
          ? loadSplitFactors(nextData, corporateSplitLookup(provider), controller.signal)
          : Promise.resolve(new Map<string, number | null>())
        ).then((factors) => {
          update((current) => ({ ...current, splitFactors: factors }));
        }, () => {
          // Intentional ignore: split lookups reject only on cancellation; individual failures remain unconfirmed.
        });
      })
      .catch((loadError) => {
        if (abortRef.current !== controller) return;
        if (loadError instanceof Error && loadError.name === "AbortError") return;
        // The sign-in changed under the read: its key is gone, so the fund is read again in the new one.
        if (isSignInChange(loadError)) return;
        // A first load that failed after its first rows shows the error, not a part of the filing as the fund.
        update((current) => ({
          ...current,
          data: current.data?.loading ? null : current.data,
          error: errorMessage(loadError),
          status: "error",
        }));
      });
  }, [seed.cik, seed.name, show]);

  // Signing in or out reads the fund again.
  useEffect(() => {
    load(false);
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [load, scopeKey]);

  const timelineColumns = useLocalizedColumns(useMemo(() => buildTimelineColumns(width), [width]), "ownership");
  const holdingColumns = useLocalizedColumns(useMemo<FundHoldingColumn[]>(() => [
    { id: "mine", label: "MINE", width: 5, align: "left" },
    ...buildHoldingColumns(),
  ], []), "ownership");
  const holdingRows = useMemo(() => buildFundHoldingRows(data, splitFactors ?? undefined), [data, splitFactors]);
  const visibleHoldingRows = useMemo(() => (
    sortHoldingRows(holdingRows.filter(row => !mineOnly || mine.has(row.ticker)).map(row => ({ ...row, mine: mine.has(row.ticker) })), holdingSort)
  ), [holdingRows, holdingSort, mineOnly, mine]);
  const filingRows = useMemo(() => sortTimelineRows(buildTimelineRows(data?.forms ?? []), filingSort), [data?.forms, filingSort]);
  const selectedHoldingIndex = selectedIndexById(visibleHoldingRows, holdingSelectedId);
  const selectedFilingIndex = selectedIndexById(filingRows, filingSelectedId);
  const selectedHolding = activeTab === "holdings" ? visibleHoldingRows[selectedHoldingIndex] ?? null : null;
  const selectedFiling = filingRows[selectedFilingIndex] ?? null;
  const openFiling = openFilingId
    ? filingRows.find((row) => row.id === openFilingId) ?? null
    : null;
  const latestForm = data?.latestForm ?? null;
  const selectedHoldingFiling = selectedHolding?.accessionNumber
    ? filingRows.find((row) => row.id === selectedHolding.accessionNumber) ?? null
    : latestForm
      ? filingRows.find((row) => row.id === latestForm.accessionNumber) ?? null
      : null;
  const filingTarget = openFiling
    ? null
    : activeTab === "holdings"
      ? selectedHoldingFiling
      : selectedFiling;
  const currentSourceUrl = activeTab === "filings"
    ? openFiling?.url ?? selectedFiling?.url
    : selectedHoldingFiling?.url ?? latestForm?.url;
  useEffect(() => {
    if (holdingSelectedId && visibleHoldingRows.some((row) => row.id === holdingSelectedId)) return;
    setHoldingSelectedId(visibleHoldingRows[0]?.id ?? null);
  }, [holdingSelectedId, visibleHoldingRows]);

  useEffect(() => {
    if (filingSelectedId && filingRows.some((row) => row.id === filingSelectedId)) return;
    setFilingSelectedId(filingRows[0]?.id ?? null);
  }, [filingRows, filingSelectedId]);

  useEffect(() => {
    if (!openFilingId) return;
    if (filingRows.some((row) => row.id === openFilingId)) return;
    setOpenFilingId(null);
  }, [filingRows, openFilingId]);

  const refresh = useCallback(() => load(true), [load]);
  const openTicker = useCallback(() => {
    if (selectedHolding?.ticker) pinTicker(selectedHolding.ticker, { floating: true, paneType: TICKER_RESEARCH_PANE_ID });
  }, [pinTicker, selectedHolding?.ticker]);
  const closeOpenFiling = useCallback(() => {
    setOpenFilingId(null);
    if (filingReturnTab) {
      setStoredTab(filingReturnTab);
      setFilingReturnTab(null);
    }
  }, [filingReturnTab, setStoredTab]);
  const openFilingInPane = useCallback((row: FundTimelineRow | null, returnTab: ThirteenFDetailTab | null = null) => {
    if (!row) return;
    setFilingSelectedId(row.id);
    setFilingReturnTab(returnTab);
    setOpenFilingId(row.id);
    setStoredTab("filings");
  }, [setStoredTab]);
  const openSelectedFilingInPane = useCallback(() => {
    openFilingInPane(filingTarget, activeTab === "holdings" ? "holdings" : null);
  }, [activeTab, filingTarget, openFilingInPane]);

  const selectDetailTab = useCallback((tab: string) => {
    setStoredTab(tab as ThirteenFDetailTab);
    setOpenFilingId(null);
    setFilingReturnTab(null);
  }, [setStoredTab]);

  useShortcut((event) => {
    if (!focused || !data) return;
    const direction = isPlainKey(event, "h", "left") ? -1 : isPlainKey(event, "l", "right") ? 1 : 0;
    if (!direction) return;
    event.preventDefault?.();
    event.stopPropagation?.();
    const index = FUND_DETAIL_TABS.findIndex((entry) => entry.value === activeTab);
    const next = FUND_DETAIL_TABS[Math.max(0, Math.min(FUND_DETAIL_TABS.length - 1, index + direction))];
    if (next && next.value !== activeTab) selectDetailTab(next.value);
  });

  useShortcut((event) => {
    if (!focused || !openFiling || event.targetEditable) return;
    if (!isDetailBackNavigationKey(event)) return;
    // Ahead of the shell's own Esc handler when restored with it, so it counts the Esc itself.
    countEscapeTowardClose(event);
    event.preventDefault?.();
    event.stopPropagation?.();
    closeOpenFiling();
  }, { phase: "before" });

  useShortcut((event) => {
    if (event.defaultPrevented || event.propagationStopped) return;
    if (!focused || event.targetEditable || activeTab === "overlap") return;
    if (!openFiling && handleRefreshKey(event, refresh, { stopPropagation: true })) return;
    if (isPlainKey(event, "m") && activeTab === "holdings") {
      event.preventDefault?.(); event.stopPropagation?.(); setMineOnly(value => !value); return;
    }
    if (isPlainKey(event, "f") && filingTarget) {
      event.preventDefault?.();
      event.stopPropagation?.();
      openSelectedFilingInPane();
      return;
    }
    if (isPlainKey(event, "t") && selectedHolding?.ticker) {
      event.preventDefault?.();
      event.stopPropagation?.();
      openTicker();
    }
  });

  const quartersBehind = quartersBehindLatest(data?.latestForm?.periodOfReport);
  const nextDue = nextThirteenFDue(data?.latestForm?.periodOfReport);
  const nextFiling = nextDue ? nextFilingText(nextDue) : null;
  const deadline = nextDue && language === "zh-CN" ? tf("due {date}", { date: nextDue.due }) : nextFiling?.due;
  const staleFiling = isStaleFiling(quartersBehind);
  const comparison = comparedWith(data);
  const filingDate = data?.latestForm?.filedAsOfDate || MISSING_VALUE;
  const filingDetails = [
    tf("filed {date}", { date: filingDate }),
    data?.latestForm && amendmentKind(data.latestForm) === "restatement" && ownershipText("restated"),
    staleFiling && (language === "zh-CN" ? tf("{count} quarters old", { count: quartersBehind }) : quartersOldText(quartersBehind)),
  ].filter(Boolean);
  const holdingStats: StatItem[] = [
    { id: "reported", label: ownershipText("Reported"), value: data?.latestForm?.periodOfReport ?? MISSING_VALUE,
      detail: filingDetails.join(", "),
      ...(staleFiling ? { tone: "warning" as const } : {}) },
    { id: "compared", label: ownershipText("Compared with"), ...comparison,
      value: ownershipText(comparison.value), detail: comparison.detail && ownershipText(comparison.detail) },
    // When the next quarter's holdings come out: 45 days after it ends, moved past a weekend or holiday.
    ...(nextFiling ? [{ id: "next", label: ownershipText("Next 13F"), value: nextFiling.quarter, detail: deadline }] : []),
    ...(data?.latestReport && data.latestReport.filings.length > 1
      ? [{ id: "combined", label: ownershipText("Combined"), value: tf("{count} filings", { count: data.latestReport.filings.length }) }]
      : []),
    // The value basis of option rows, like a unit: only for a fund that holds them.
    ...(holdingRows.some((row) => isOptionType(row.putCall))
      ? [{ id: "options", label: "CALL/PUT", value: ownershipText("underlying value"), tone: "muted" as const }]
      : []),
  ];

  // A 13F-NT, or no 13F, for the newest quarter past its deadline; a stale filing's age is in the stats already.
  const filingGap = data?.filingGap && (data.filingGap.filing || !staleFiling) ? filingGapText(data.filingGap, { command: false }) : null;
  // Lines left without an Est P&L because their split could not be confirmed, said once their corporate actions have answered; a confirmed split is method, not a warning.
  const splitNotices = useMemo(() => (activeTab === "holdings" && splitFactors ? holdingUnreadNotes(visibleHoldingRows) : []), [activeTab, splitFactors, visibleHoldingRows]);
  const sourceWarnings = useMemo(() => {
    const warnings = data?.warnings ?? [];
    if (language !== "zh-CN") return warnings;
    // Reuse the reported counts, including the case where the filing gives no total.
    const labels = new Map<string, string>();
    for (const report of [data?.latestReport, data?.previousReport]) {
      if (!report?.capped) continue;
      const { loaded, entries, limit } = report.capped;
      const counts = { period: report.periodOfReport, loaded, limit };
      labels.set(cappedReadText(report), entries == null
        ? tf("Signed out: first {loaded} lines of {period} in filing order (limit {limit}). Sign in for all holdings.", counts)
        : tf("Signed out: first {loaded} of {entries} lines of {period} in filing order (limit {limit}). Sign in for all holdings.", { ...counts, entries }));
    }
    return warnings.map((warning) => labels.get(warning) ?? warning);
  }, [data, language]);
  const holdingNotices = useMemo(() => [...(filingGap ? [filingGap] : []), ...splitNotices, ...sourceWarnings], [filingGap, splitNotices, sourceWarnings]);
  const signInPrompt = cappedReadPrompt(data);
  usePaneNoticeFooter({
    registrationId: "thirteenf-holdings-notices",
    notices: holdingNotices,
    prompt: signInPrompt,
    focused,
    enabled: !openFiling && activeTab !== "overlap",
  });

  // `f` opens the selected holding's own filing in the pane; Enter opens its ticker.
  // Mine is a query bar toggle, which also lists it in the pane menu.
  const hasHoldingFiling = activeTab === "holdings" && !!filingTarget;
  const detailHints = useMemo<PaneHint[]>(() => hasHoldingFiling
    ? [{ id: "filing", key: "f", ...ownershipHint("Open Filing", "iling"), onPress: openSelectedFilingInPane }]
    : [], [hasHoldingFiling, language, openSelectedFilingInPane]);
  // An open filing and the overlap tab say when their own saved copies are from.
  const detailSavedInfo = useMemo(() => savedCopyFooterInfo(openFiling || activeTab === "overlap" ? [] : [data?.savedAt], status === "loading"),
    [activeTab, data?.savedAt, openFiling, status]);
  usePaneStatusLinkFooter({
    registrationId: "thirteenf-detail",
    focused,
    url: openFiling ? currentSourceUrl : null,
    source: openFiling ? "SEC 13F" : null,
    loading: activeTab !== "overlap" && status === "loading",
    error: activeTab === "overlap" ? null : error,
    info: detailSavedInfo,
    showOpenHint: true,
    hints: detailHints,
  });

  if ((status === "loading" || status === "idle") && !data) {
    return (
      <Box flexDirection="column" width={width} flexGrow={1} overflow="hidden">
        <PaneStatusBody loading align="center" loadingLabel={ownershipText("Loading 13F filing...")} />
      </Box>
    );
  }

  if (status === "error" && !data) {
    return (
      <Box flexDirection="column" width={width} flexGrow={1} overflow="hidden">
        <Box padding={1}>
          <EmptyState status={error ? "error" : "empty"} title={ownershipText("13F fund unavailable.")} message={error ?? ownershipText("Failed to load fund.")} />
        </Box>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" width={width} flexGrow={1} overflow="hidden">
      <QueryBar
        width={width}
        filters={[
          { id: "section", label: ownershipText("Show"), inline: true, value: activeTab, options: FUND_DETAIL_TABS.map(({ label, value }) => ({ label: ownershipText(label), value })), onChange: selectDetailTab },
          ...(activeTab === "holdings" ? [{ id: "mine", kind: "toggle" as const, label: ownershipText("Mine"), value: mineOnly, onChange: setMineOnly }] : []),
        ]}
        meta={data?.name && data.name !== seed.name && !(language === "zh-CN" && activeTab === "overlap" && width < 80) ? data.name : undefined}
      />
      {activeTab === "overlap" && data ? data.loading?.positions || data.loading?.comparison ? (
        <PaneStatusBody loading align="center" loadingLabel={ownershipText("Loading 13F filing...")} />
      ) : <FundOverlapView data={data} focused={focused} width={width} /> : activeTab === "filings" ? (
        <DataTableStackView<FundTimelineRow, FundTimelineColumn>
          focused={focused}
          detailOpen={!!openFiling}
          onBack={closeOpenFiling}
          detailTitle={openFiling ? tf("{period} filing", { period: openFiling.periodOfReport }) : ownershipText("13F filing")}
          detailContent={openFiling ? (
            <FilingDetailView focused={focused} filing={openFiling} width={width} sourceWarnings={sourceWarnings} signInPrompt={signInPrompt} sourceSavedAt={data?.savedAt} />
          ) : (
            <Box flexGrow={1} />
          )}
          selection={{
            kind: "id",
            selectedId: filingSelectedId,
            getId: (row) => row.id,
            onChange: (id) => setFilingSelectedId(id),
          }}
          onActivate={(row) => openFilingInPane(row)}
          onDetailKeyDown={(event) => {
            if (!isPlainKey(event, "o") || !openFiling?.url) return false;
            event.preventDefault?.();
            event.stopPropagation?.();
            void rendererHost.openExternal(openFiling.url);
            return true;
          }}
          rootWidth={width}
          columns={timelineColumns}
          items={filingRows}
          sortColumnId={filingSort.columnId}
          sortDirection={filingSort.direction}
          onHeaderClick={(columnId) => setFilingSort((current) => nextHeaderSort(current, columnId as FundTimelineColumnId, {
            firstDirection: "desc",
          }))}
          getItemKey={(row) => row.id}
          renderCell={renderTimelineCell}
          selectedTextOverridesCellColor
          emptyStateTitle={ownershipText("No 13F filings.")}
        />
      ) : (
        <DataTableView<FundHoldingRow, FundHoldingColumn>
          focused={focused}
          selection={{
            kind: "id",
            selectedId: holdingSelectedId,
            getId: (row) => row.id,
            onChange: (id) => setHoldingSelectedId(id),
          }}
          rootWidth={width}
          rootBefore={<StatGrid items={holdingStats} width={width} />}
          columns={holdingColumns}
          items={visibleHoldingRows}
          sortColumnId={holdingSort.columnId}
          sortDirection={holdingSort.direction}
          onHeaderClick={(columnId) => {
            setHoldingSort((current) => nextHeaderSort(current, columnId as FundHoldingColumnId, {
              firstDirection: columnId === "ticker" || columnId === "type" || columnId === "issuer" || columnId === "action" ? "asc" : "desc",
            }));
          }}
          getItemKey={(row) => row.id}
          onActivate={(row) => {
            if (row.ticker) pinTicker(row.ticker, { floating: true, paneType: TICKER_RESEARCH_PANE_ID });
          }}
          renderCell={(row, column, index, state) => column.id === "mine" ? { ...ownershipCell(mine.has(row.ticker) ? "yes" : ""), color: colors.positive } : renderHoldingCell(row, column, index, state)}
          selectedTextOverridesCellColor
          emptyStateTitle={ownershipText("No 13F holdings.")}
        />
      )}
    </Box>
  );
}

function FilingDetailView({
  focused,
  filing,
  width,
  sourceWarnings,
  signInPrompt,
  sourceSavedAt,
}: {
  focused: boolean;
  filing: FundTimelineRow;
  width: number;
  sourceWarnings: string[];
  /** When the fund's saved copy was saved, when a failed refresh left it on screen. */
  signInPrompt: readonly string[];
  sourceSavedAt?: number;
}) {
  const { pinTicker } = usePluginTickerActions();
  const [sortPreference, setSortPreference] = usePluginPaneState<FundSortPreference<FilingPositionColumnId>>(
    "filingPositionSort",
    DEFAULT_FILING_POSITION_SORT,
  );
  const [selectedPositionId, setSelectedPositionId] = usePluginPaneState<string | null>("selectedPositionId", null);
  const positionScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const loadPage = useCallback(({ offset, signal, force }: PageRequest) => (
    loadFilingPositions(filing.cik, filing.accessionNumber, signal, offset > 0 ? { offset } : { forceRefresh: force, offset })
  ), [filing.accessionNumber, filing.cik]);
  // Another filing starts empty; a refresh keeps its positions on screen.
  const positions = usePagedRows(loadPage, { savedCopy: { key: ["thirteenf-positions", filing.cik, filing.accessionNumber] } });
  const holdings = positions.rows;
  const error = (positions.error ?? positions.moreError)?.message ?? null;
  // A refresh clears the pages' warnings until it answers.
  const pagesSettled = !positions.loading && !positions.error;
  const warnings = useMemo(() => (
    pagesSettled ? [...new Set(positions.pages.flatMap((page) => page.warnings))] : []
  ), [pagesSettled, positions.pages]);
  const onBodyScrollActivity = useTableLoadMore(positionScrollRef, positions.hasMore, positions.loadMore);

  const positionRows = useMemo(() => (
    sortFilingPositionRows(
      buildFilingPositionRows(holdings, filing.tableValueTotal),
      sortPreference,
    )
  ), [filing.tableValueTotal, holdings, sortPreference]);
  const columns = useLocalizedColumns(useMemo(buildFilingPositionColumns, []), "ownership");

  useEffect(() => {
    if (selectedPositionId && positionRows.some((row) => row.id === selectedPositionId)) return;
    setSelectedPositionId(positionRows[0]?.id ?? null);
  }, [positionRows, selectedPositionId]);

  const refresh = positions.reload;
  const openPositionTicker = useCallback((row: FilingPositionRow | null | undefined) => {
    if (!row?.ticker) return;
    pinTicker(row.ticker, { floating: true, paneType: TICKER_RESEARCH_PANE_ID });
  }, [pinTicker]);

  const handlePositionKeyDown = useCallback(
    (event: DataTableKeyEvent) => handleRefreshKey(event, refresh, { stopPropagation: true }),
    [refresh],
  );

  usePaneNoticeFooter({ registrationId: "thirteenf-filing-notices", notices: [...new Set([...sourceWarnings, ...warnings])], prompt: signInPrompt, focused });
  const savedInfo = useMemo(() => savedCopyFooterInfo([sourceSavedAt, ...(pagesSettled ? positions.pages.map((page) => page.savedAt) : [])], false),
    [pagesSettled, positions.pages, sourceSavedAt]);
  usePaneFooter("thirteenf-filing-saved", () => ({ info: savedInfo }), [savedInfo]);

  // An untyped amendment may replace or add to the report, so only it is a caveat.
  const kind = amendmentKind(filing);
  const amendmentStat: StatItem | null = kind && {
    id: "amendment",
    label: ownershipText("Amendment"),
    value: kind === "restatement" ? ownershipText("Restatement") : kind === "new-holdings" ? ownershipText("New holdings") : ownershipText("Unknown type"),
    tone: kind === "unknown" ? "warning" : undefined,
  };
  // The fund names the stack and `o` opens the filing, so neither repeats here.
  const summaryItems: StatItem[] = [
    { id: "filed", label: ownershipText("Filed"), value: filing.filedAsOfDate || MISSING_VALUE },
    { id: "form", label: ownershipText("Form"), value: filing.submissionType || MISSING_VALUE },
    ...(amendmentStat ? [amendmentStat] : []),
    { id: "cik", label: "CIK", value: filing.cik },
    { id: "accession", label: ownershipText("Accession"), value: filing.accessionNumber },
  ];
  const summary = <StatGrid items={summaryItems} width={width} />;
  const emptyTitle = positions.loading
    ? ownershipText("Loading filing positions...")
    : error ?? ownershipText("No positions in filing.");

  return (
    <Box flexDirection="column" width={width} flexGrow={1} overflow="hidden">
      <DataTableView<FilingPositionRow, FilingPositionColumn>
        focused={focused}
        selection={{
          kind: "id",
          selectedId: selectedPositionId,
          getId: (row) => row.id,
          onChange: (id) => setSelectedPositionId(id),
        }}
        onActivate={openPositionTicker}
        onRootKeyDown={handlePositionKeyDown}
        rootWidth={width}
        rootBefore={summary}
        scrollRef={positionScrollRef}
        onBodyScrollActivity={onBodyScrollActivity}
        resetScrollKey={filing.accessionNumber}
        columns={columns}
        items={positionRows}
        sortColumnId={sortPreference.columnId}
        sortDirection={sortPreference.direction}
        onHeaderClick={(columnId) => {
          setSortPreference((current) => nextHeaderSort(current, columnId as FilingPositionColumnId, {
            firstDirection: columnId === "ticker" || columnId === "type" || columnId === "issuer" || columnId === "cusip" || columnId === "discretion" ? "asc" : "desc",
          }));
        }}
        getItemKey={(row) => row.id}
        renderCell={renderFilingPositionCell}
        selectedTextOverridesCellColor
        emptyStateTitle={emptyTitle}
      />
    </Box>
  );
}

export function ThirteenFPane(props: PaneProps) {
  useAppLanguage();
  const [tab, setTab] = usePluginPaneState<string>("browserTab", "funds");
  const [detailOpen, setDetailOpen] = useState(false);
  const { strip: tabStrip, rows: tabRows } = usePaneTabs({
    tabs: THIRTEENF_TABS.map(({ label, value }) => ({ label: ownershipText(label), value })),
    activeValue: tab, onSelect: setTab, focused: props.focused && !detailOpen, compact: true,
  });
  return <Box flexDirection="column" width={props.width} height={props.height}>
    {tabStrip}
    <PaneFooterScope active>
      {tab === "crowding" ? <ThirteenFCrowdingPane {...props} height={Math.max(1, props.height - tabRows)} /> : <ThirteenFBrowserPane {...props} onDetailChange={setDetailOpen} height={Math.max(1, props.height - tabRows)} />}
    </PaneFooterScope>
  </Box>;
}
