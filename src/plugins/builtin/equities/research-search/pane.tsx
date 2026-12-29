import { recordResearchActivity } from "../../../../api-client/research-activity";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  confirmDialog,
  DataTableStackView,
  PaneStatusBody,
  QueryBar,
  Spinner,
  useExternalLinkFooter,
  usePagedRows,
  usePaneTabs,
  useTableLoadMore,
  type DataTableCell,
  type PageRequest,
  type PaneFooterSegment,
  type PaneHint,
} from "../../../../components";
import { TickerBadgeList } from "../../../../components/ticker/badge/list";
import { useShortcut } from "../../../../react/input";
import { colors } from "../../../../theme/colors";
import { Box, useShortcutLabel, type InputRenderable, type ScrollBoxRenderable } from "../../../../ui";
import { useDialog } from "../../../../ui/dialog";
import { useSearchUpRootKeyDown } from "../../../../components/input-search-bar";
import { usePaneSettingValue } from "../../../../state/app/context";
import { usePluginPaneState } from "../../../runtime";
import { shareItemExcerpt } from "../../../../shares/item";
import { usePaneShareItem } from "../../../../shares/pane-item";
import type { PaneProps } from "../../../../types/plugin";
import type {
  CloudSavedSearch,
  CloudSearchDocType,
  CloudSearchDocument,
  CloudSearchHit,
  CloudSearchSort,
} from "../../../../api-client";
import { SignInWall, useCloudPlanAction, useCloudUpgradeAction } from "../../../cloud-ui";
import { useOpenFilingLink } from "../../shared/open-filing";
import { usePlanAccess } from "../../../../api-client/plan-access";
import {
  createSavedSearch,
  deleteSavedSearch,
  cachedSearchDocument,
  isAbortError,
  loadSavedSearches,
  loadSearchDocument,
  runDocumentSearch,
  statusOf,
  updateSavedSearch,
} from "./data";
import { useDocumentFocusRequest, usePrivateResearchQuery, usePrivateResearchScope } from "./focus-handoff";
import { SearchDocumentView } from "./document-view";
import { searchArticle } from "./article";
import { useOpenTickerChoice } from "../../shared/ticker-choice";
import { SavedSearchesView } from "./saved-view";
import {
  buildResultColumns,
  buildSearchParams,
  DEFAULT_FILTERS,
  DOC_TYPE_OPTIONS,
  filtersFromSaved,
  filtersToSaved,
  formatHitDate,
  hitDocumentKey,
  hitMatchCountLabel,
  hitTypeLabel,
  parseTickerFilter,
  RANGE_OPTIONS,
  RESEARCH_SEARCH_PANE_ID,
  savedSearchName,
  SORT_OPTIONS,
  type SearchColumn,
  type SearchFilters,
  type SearchRangeKey,
} from "./model";
import { parseMarkedSnippet, snippetPlainText } from "./snippet";
import { SnippetText } from "./snippet-text";
import { errorMessage } from "../../../../utils/errors";
import { t } from "../../../../i18n";
import { loadFailureNotice } from "../../../../components/data-table/table-pane";

const QUERY_DEBOUNCE_MS = 300;
const TICKER_FIELD_WIDTH = 22;
const MODE_TABS = [
  { label: "Results", value: "results" },
  { label: "Saved", value: "saved" },
];

type PaneMode = "results" | "saved";
type LoadStatus = "idle" | "loading" | "loaded" | "error";
type ActiveField = "query" | "tickers" | null;

interface RequestFailure {
  message: string;
  status?: number;
}

function useResearchSearchState<T>(transient: boolean, key: string, fallback: T) {
  const local = useState<T>(fallback);
  const stored = usePluginPaneState<T>(key, fallback);
  return transient ? local : stored;
}

export function ResearchSearchPane(props: PaneProps) {
  const [teamSearch] = usePaneSettingValue("teamSearch", false);
  return teamSearch === true ? <PrivateResearchSearchPane {...props} /> : <ResearchSearchContent {...props} privateSearch={false} />;
}

function PrivateResearchSearchPane(props: PaneProps) {
  const scope = usePrivateResearchScope();
  return <ResearchSearchContent key={scope ?? "pending"} {...props} privateSearch />;
}

function ResearchSearchContent({ focused, paneId, width, height, privateSearch }: PaneProps & { privateSearch: boolean }) {
  const access = usePlanAccess();
  const openPlan = useCloudPlanAction();
  const openUpgrade = useCloudUpgradeAction("srch-wall");
  const dialog = useDialog();
  const saveKey = useShortcutLabel()("Ctrl+S");

  const [seedQuery] = usePaneSettingValue("query", "");
  const [mode, setMode] = useResearchSearchState<PaneMode>(privateSearch, "mode", "results");
  const [query, setQuery] = useResearchSearchState(privateSearch, "query", privateSearch ? "" : String(seedQuery ?? "").trim());
  const [filters, setFilters] = useResearchSearchState<SearchFilters>(privateSearch, "filters", DEFAULT_FILTERS);

  // The selected row and the open document are kept by hit id, so a reload or
  // a shared layout comes back to the same document.
  const [selectedHitId, setSelectedHitId] = useResearchSearchState<string | null>(privateSearch, "selectedHitId", null);
  const [openHitId, setOpenHitId] = useResearchSearchState<string | null>(privateSearch, "openHitId", null);
  usePrivateResearchQuery(paneId, useCallback((nextQuery: string) => {
    setOpenHitId(null);
    setSelectedHitId(null);
    setFilters(DEFAULT_FILTERS);
    setQuery(nextQuery);
  }, [setFilters, setOpenHitId, setQuery, setSelectedHitId]));
  const [document, setDocument] = useState<CloudSearchDocument | null>(null);
  const [documentLoading, setDocumentLoading] = useState(false);
  const [documentFailure, setDocumentFailure] = useState<RequestFailure | null>(null);

  const [saved, setSaved] = useState<CloudSavedSearch[]>([]);
  const [savedStatus, setSavedStatus] = useState<LoadStatus>("idle");
  const [savedFailure, setSavedFailure] = useState<RequestFailure | null>(null);
  const [savedSelectedId, setSavedSelectedId] = usePluginPaneState<string | null>("savedSelectedId", null);
  const [savedBusy, setSavedBusy] = useState(false);

  const [activeField, setActiveField] = useState<ActiveField>(null);
  const [fieldFocusToken, setFieldFocusToken] = useState(0);
  const [typePickerOpen, setTypePickerOpen] = useState(false);
  const queryInputRef = useRef<InputRenderable | null>(null);
  const tickerInputRef = useRef<InputRenderable | null>(null);
  const tableScrollRef = useRef<ScrollBoxRenderable | null>(null);

  const trimmedQuery = query.trim();
  const searchPage = useCallback(async ({ offset, signal }: PageRequest) => {
    const response = await runDocumentSearch(buildSearchParams(trimmedQuery, filters, { offset }), signal);
    return { ...response, rows: response.hits ?? [] };
  }, [filters, trimmedQuery]);
  // The last results stay up while a refined query loads.
  const search = usePagedRows(trimmedQuery && access.emailVerified ? searchPage : null, {
    getId: hitDocumentKey,
    keepPreviousRows: !privateSearch,
  });
  const { loadingMore, status } = search;
  const hits = search.rows;
  // A failed later page keeps the rows, but a 401/402/403 on it still gates the pane.
  const failedWith = search.error ?? search.moreError;
  const failure = useMemo<RequestFailure | null>(() => (
    failedWith ? { message: errorMessage(failedWith), status: statusOf(failedWith) } : null
  ), [failedWith]);
  const openHitIndex = useMemo(
    () => (openHitId ? hits.findIndex((hit) => hit.id === openHitId) : -1),
    [hits, openHitId],
  );
  const openHit = openHitIndex >= 0 ? hits[openHitIndex]! : null;
  // A link to the pane says what it is on: the result open or picked. Never
  // the words typed in the search, which are the person's own.
  usePaneShareItem(() => {
    if (privateSearch) return null;
    const picked = openHit ?? hits.find((hit) => hit.id === selectedHitId);
    return picked ? { title: picked.title, excerpt: shareItemExcerpt(snippetPlainText(picked.snippet)) } : null;
  });
  // The document the cache holds paints at once; another document never
  // shows under this hit's title while its own loads.
  const [seededDocumentKey, setSeededDocumentKey] = useState<string | null>(null);
  const openDocumentKey = openHit ? hitDocumentKey(openHit) : null;
  if (seededDocumentKey !== openDocumentKey) {
    setSeededDocumentKey(openDocumentKey);
    setDocument(openHit ? cachedSearchDocument(openHit.docType, openHit.sourceId) : null);
  }

  const focusField = useCallback((field: Exclude<ActiveField, null>) => {
    setActiveField(field);
    setFieldFocusToken((current) => current + 1);
  }, []);
  const blurField = useCallback(() => setActiveField(null), []);

  const loadMoreFromScroll = useTableLoadMore(tableScrollRef, search.hasMore, search.loadMore);

  useEffect(() => {
    if (!openHit) {
      setDocument(null);
      setDocumentFailure(null);
      return;
    }
    const controller = new AbortController();
    setDocumentLoading(true);
    setDocumentFailure(null);
    void loadSearchDocument(openHit.docType, openHit.sourceId, controller.signal)
      .then((loaded) => {
        if (controller.signal.aborted) return;
        setDocument(loaded);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || isAbortError(error)) return;
        const status = statusOf(error);
        // Losing entitlement re-gates the document, not the copy the cache seeded.
        if (status === 401 || status === 402 || status === 403) setDocument(null);
        setDocumentFailure({ message: errorMessage(error), status });
      })
      .finally(() => {
        if (!controller.signal.aborted) setDocumentLoading(false);
      });
    return () => controller.abort();
  }, [openHit]);

  const refreshSaved = useCallback(() => {
    if (!access.emailVerified) return;
    setSavedStatus((current) => (current === "loaded" ? current : "loading"));
    setSavedFailure(null);
    void loadSavedSearches()
      .then((searches) => {
        setSaved(searches);
        // Alerts and delete act on the cursor row, so the list must start on one.
        setSavedSelectedId((current) => (
          current && searches.some((search) => search.id === current)
            ? current
            : searches[0]?.id ?? null
        ));
        setSavedStatus("loaded");
      })
      .catch((error: unknown) => {
        setSavedFailure({ message: errorMessage(error), status: statusOf(error) });
        setSavedStatus("error");
      });
  }, [access.emailVerified]);

  useEffect(() => {
    if (mode !== "saved") return;
    refreshSaved();
  }, [mode, refreshSaved]);

  const saveCurrentSearch = useCallback(() => {
    if (privateSearch || !trimmedQuery || savedBusy) return;
    setSavedBusy(true);
    void createSavedSearch({
      name: savedSearchName(trimmedQuery, filters),
      query: trimmedQuery,
      filters: filtersToSaved(filters),
    })
      .then((search) => {
        setSaved((current) => [search, ...current.filter((entry) => entry.id !== search.id)]);
        setSavedSelectedId(search.id);
        setSavedStatus("loaded");
        setSavedFailure(null);
        setMode("saved");
      })
      .catch((error: unknown) => {
        setSavedFailure({ message: errorMessage(error), status: statusOf(error) });
      })
      .finally(() => setSavedBusy(false));
  }, [filters, privateSearch, savedBusy, setMode, trimmedQuery]);

  const toggleAlert = useCallback((search: CloudSavedSearch) => {
    const next = !search.alertEnabled;
    // Optimistic: the switch has to answer the click, and a failure puts it back.
    setSaved((current) => current.map((entry) => (
      entry.id === search.id ? { ...entry, alertEnabled: next } : entry
    )));
    void updateSavedSearch(search.id, { alertEnabled: next })
      .then((updated) => {
        setSaved((current) => current.map((entry) => (entry.id === updated.id ? updated : entry)));
        setSavedFailure(null);
      })
      .catch((error: unknown) => {
        setSaved((current) => current.map((entry) => (
          entry.id === search.id ? { ...entry, alertEnabled: search.alertEnabled } : entry
        )));
        setSavedFailure({ message: errorMessage(error), status: statusOf(error) });
      });
  }, []);

  const removeSaved = useCallback(async (search: CloudSavedSearch) => {
    const confirmed = await confirmDialog(dialog, {
      title: "Delete saved search?",
      body: [
        `Delete "${search.name || search.query}"?`,
        search.alertEnabled ? "Its keyword alert stops with it." : "",
      ].filter((line) => line.length > 0),
      confirmLabel: "Delete",
      width: 44,
    });
    if (!confirmed) return;

    const previous = saved;
    setSaved((current) => current.filter((entry) => entry.id !== search.id));
    try {
      await deleteSavedSearch(search.id);
      setSavedFailure(null);
    } catch (error) {
      setSaved(previous);
      setSavedFailure({ message: errorMessage(error), status: statusOf(error) });
    }
  }, [dialog, saved]);

  const runSavedSearch = useCallback((search: CloudSavedSearch) => {
    setQuery(search.query);
    setFilters(filtersFromSaved(search));
    setSelectedHitId(null);
    setMode("results");
  }, [setFilters, setMode, setQuery, setSelectedHitId]);

  const columns = useMemo(() => buildResultColumns(width), [width]);

  const renderCell = useCallback((
    hit: CloudSearchHit,
    column: SearchColumn,
    _index: number,
    rowState: { selected: boolean },
  ): DataTableCell => {
    switch (column.id) {
      case "ticker":
        return {
          text: hit.ticker,
          color: colors.textBright,
          content: (
            <TickerBadgeList
              symbols={[hit.ticker]}
              width={column.width}
              fallbackColor={rowState.selected ? colors.selectedText : colors.textBright}
            />
          ),
        };
      case "type":
        return { text: hitTypeLabel(hit), color: colors.textMuted };
      case "date":
        return { text: formatHitDate(hit.publishedAt), color: colors.textDim };
      case "title":
        return { text: hit.title, color: colors.text };
      case "match": {
        // The count leads so collapsing chunks into one row stays visible even
        // where the snippet behind it is cut off.
        const count = hitMatchCountLabel(hit);
        const segments = [...(count ? [{ text: count, marked: false }] : []), ...parseMarkedSnippet(hit.snippet)];
        return {
          text: `${count}${snippetPlainText(hit.snippet)}`,
          content: (
            <SnippetText
              segments={segments}
              width={column.width}
              color={rowState.selected ? colors.selectedText : colors.text}
              dimColor={rowState.selected ? colors.selectedText : colors.textDim}
            />
          ),
        };
      }
    }
  }, []);

  const closeDetail = useCallback(() => setOpenHitId(null), [setOpenHitId]);
  // n and p read on through the results without going back to the list.
  const openAdjacent = useCallback((step: 1 | -1) => {
    const next = hits[openHitIndex + step];
    if (!next) return;
    setSelectedHitId(next.id);
    setOpenHitId(next.id);
  }, [hits, openHitIndex, setOpenHitId, setSelectedHitId]);
  const openNext = useMemo(
    () => (openHitIndex >= 0 && openHitIndex < hits.length - 1 ? () => openAdjacent(1) : null),
    [hits.length, openAdjacent, openHitIndex],
  );
  const openPrevious = useMemo(
    () => (openHitIndex > 0 ? () => openAdjacent(-1) : null),
    [openAdjacent, openHitIndex],
  );
  const openTickerChoice = useOpenTickerChoice();

  // Opened straight onto a hit from the command bar, ahead of its own results.
  const focusRequestedHit = useCallback((hit: CloudSearchHit) => {
    setSelectedHitId(hit.id);
    setOpenHitId(hit.id);
  }, [setOpenHitId, setSelectedHitId]);
  useDocumentFocusRequest(paneId, focusRequestedHit);

  const focusQuery = useCallback(() => focusField("query"), [focusField]);
  // Ctrl+S and [t]icker are footer hints: the footer binds them across the pane, Ctrl+S also while a field has focus.
  const handleRootKeyDown = useSearchUpRootKeyDown(focusQuery);

  // Tab and Shift+Tab move between the query and the tickers field. The app's
  // pane cycle never sees Tab from a field, so the ring only has to claim it
  // from the webview's own focus order.
  useShortcut((event) => {
    if (event.name !== "tab" || event.ctrl || event.meta || event.alt || event.super) return;
    event.preventDefault();
    event.stopPropagation();
    focusField(activeField === "query" ? "tickers" : "query");
  }, {
    allowEditable: true,
    enabled: focused && activeField !== null && !openHit && mode === "results",
    scope: "research-search:fields",
  });

  // Search is free and uncapped, so nothing is gated up front: the upsell only
  // appears if the server itself refuses the query.
  const proRequired = failure?.status === 402;
  useEffect(() => {
    if (focused && status === "loaded") recordResearchActivity("research_viewed", "search");
  }, [focused, status]);
  const signInRequired = !access.signedIn || failure?.status === 401 || savedFailure?.status === 401;
  const verificationRequired = !signInRequired
    && (!access.emailVerified || failure?.status === 403);

  const footerInfo = useMemo<PaneFooterSegment[]>(() => {
    const info: PaneFooterSegment[] = [];
    if (status === "loading" || documentLoading || savedStatus === "loading") {
      info.push({ id: "loading", progress: true, parts: [{ text: "loading", tone: "muted" }] });
    }
    if (loadingMore) {
      info.push({ id: "loading-more", progress: true, parts: [{ text: "loading more", tone: "muted" }] });
    }
    if (proRequired) {
      info.push({ id: "pro", inWords: "plan", parts: [{ text: "pro required", tone: "warning" }] });
    }
    // The results table and the document view each show their own failure, so
    // only a status token belongs here. Saved-search writes have nowhere else.
    if (failure && status === "error" && !proRequired) {
      info.push({ id: "error", notice: t("The search could not be completed."), parts: [{ text: "error", tone: "warning" }] });
    }
    if (savedFailure) {
      // Saving, alerting on or deleting a search is the reader's own work; the list alone is a load like any other.
      info.push({ id: "saved-error", ...(savedStatus === "error" ? { notice: loadFailureNotice(savedFailure.message) } : { inWords: "act-now" as const }), parts: [{ text: savedFailure.message, tone: "warning" }] });
    }
    return info;
  }, [
    documentLoading,
    failure,
    loadingMore,
    proRequired,
    savedFailure,
    savedStatus,
    status,
  ]);

  // The tickers [t] offers: those the open document names, else the cursor
  // row's (the table's cursor rests on the first row until one is chosen).
  const documentTickers = useMemo(
    () => (openHit && document ? searchArticle(document, openHit).tickers : null),
    [document, openHit],
  );
  const hintTickers = useMemo(() => {
    if (mode !== "results") return [];
    if (documentTickers && documentTickers.length > 0) return documentTickers;
    const ticker = (openHit ?? hits.find((hit) => hit.id === selectedHitId) ?? hits[0])?.ticker;
    return ticker ? [ticker] : [];
  }, [documentTickers, hits, mode, openHit, selectedHitId]);
  const footerHints = useMemo<PaneHint[]>(() => {
    // A wall or upsell replaces the results, so nothing there can be saved or opened.
    if (signInRequired || verificationRequired || proRequired) return [];
    if (mode === "saved") {
      const selected = saved.find((entry) => entry.id === savedSelectedId);
      if (!selected) return [];
      return [
        { id: "alert", key: "a", label: "lerts", onPress: () => toggleAlert(selected) },
        { id: "delete", key: "d", label: "elete", onPress: () => { void removeSaved(selected); } },
      ];
    }
    return [
      ...(hintTickers.length > 0 ? [{ id: "ticker", key: "t", label: "icker", onPress: () => openTickerChoice(hintTickers) }] : []),
      ...(!privateSearch && !openHit && trimmedQuery ? [{ id: "save", key: "Ctrl+S", label: "save search", onPress: saveCurrentSearch }] : []),
    ];
  }, [
    hintTickers,
    mode,
    openHit,
    openTickerChoice,
    privateSearch,
    proRequired,
    removeSaved,
    saved,
    savedSelectedId,
    saveCurrentSearch,
    signInRequired,
    toggleAlert,
    trimmedQuery,
    verificationRequired,
  ]);

  // The reader's header names the open document, its source, date and
  // tickers, so the footer keeps to what changes and what can be done.
  const openFilingLink = useOpenFilingLink();
  useExternalLinkFooter({
    registrationId: RESEARCH_SEARCH_PANE_ID,
    focused,
    url: openHit?.url ?? null,
    info: footerInfo,
    hints: footerHints,
    showHint: !!openHit?.url,
    onOpen: (url) => openFilingLink(url, { symbol: openHit?.ticker, accession: openHit?.metadata.accession }),
  });

  const modeTabs = MODE_TABS;
  // Every tab leads to the same wall, so the strip waits until it is gone.
  const { strip: tabs, rows: tabRows } = usePaneTabs(privateSearch || signInRequired || verificationRequired ? null : {
    tabs: modeTabs,
    activeValue: mode,
    onSelect: (value) => setMode(value as PaneMode),
    focused: focused && !openHit && activeField === null && !typePickerOpen,
  });

  if (signInRequired || verificationRequired) {
    return (
      <SignInWall
        placement="srch-signin"
        width={width} height={height}
        action="search transcripts, news, and filings"
        needsVerification={verificationRequired}
      />
    );
  }

  if (mode === "saved") {
    return (
      <Box flexDirection="column" width={width} height={height}>
        {tabs}
        <SavedSearchesView
          searches={saved}
          selectedId={savedSelectedId}
          onSelect={setSavedSelectedId}
          onRun={runSavedSearch}
          onToggleAlert={toggleAlert}
          onDelete={(search) => { void removeSaved(search); }}
          focused={focused}
          width={width}
          height={Math.max(1, height - tabRows)}
          emptyTitle={savedStatus === "loading"
            ? "Loading saved searches..."
            : `Run a search, then press ${saveKey} to save it and get keyword alerts.`}
        />
      </Box>
    );
  }

  if (proRequired) {
    return (
      <Box flexDirection="column" width={width} height={height}>
        {tabs}
        <PaneStatusBody
          empty
          emptyTitle="This search needs Gloom Cloud Pro."
          actions={<>
            <Button label="Upgrade to Pro" compact onPress={openUpgrade} />
            <Button label="Manage account" variant="secondary" compact onPress={openPlan} />
          </>}
        />
      </Box>
    );
  }

  const queryBar = (
    <QueryBar
      width={width}
      search={{
        value: query,
        onChange: setQuery,
        placeholder: "words or phrase across calls, news, and filings",
        focused: focused && !openHit && !typePickerOpen,
        active: activeField === "query",
        onActiveChange: (active) => active ? focusField("query") : blurField(),
        focusToken: fieldFocusToken,
        inputRef: queryInputRef,
        debounceMs: QUERY_DEBOUNCE_MS,
        onNavigateDown: blurField,
      }}
      filters={[
        {
          id: "tickers",
          kind: "text",
          label: "Tickers",
          value: filters.tickers.join(" "),
          onChange: (value: string) => setFilters({ ...filters, tickers: parseTickerFilter(value) }),
          placeholder: "any",
          focused: focused && !openHit && !typePickerOpen,
          active: activeField === "tickers",
          onActiveChange: (active: boolean) => active ? focusField("tickers") : blurField(),
          focusToken: fieldFocusToken,
          inputRef: tickerInputRef,
          debounceMs: QUERY_DEBOUNCE_MS,
          width: TICKER_FIELD_WIDTH,
        },
        {
          id: "types",
          kind: "multi",
          label: "Types",
          title: "Document types",
          values: filters.docTypes,
          options: DOC_TYPE_OPTIONS,
          emptyLabel: "All",
          onOpenChange: setTypePickerOpen,
          onChange: (values: string[]) => setFilters({ ...filters, docTypes: values as CloudSearchDocType[] }),
        },
        {
          id: "range",
          label: "Date",
          inline: true,
          value: filters.range === "custom" ? "all" : filters.range,
          defaultValue: "all",
          options: RANGE_OPTIONS,
          onChange: (value: string) => setFilters({
            ...filters,
            range: value as SearchRangeKey,
            // Presets own the window from here, so stored bounds must not linger.
            from: undefined,
            to: undefined,
          }),
        },
      ]}
      view={{
        value: filters.sort,
        options: SORT_OPTIONS,
        onChange: (value: string) => setFilters({ ...filters, sort: value as CloudSearchSort }),
      }}
    />
  );

  const emptyTitle = !trimmedQuery
    ? "Type a query to search transcripts, news, and filings."
    : failure
      ? "Search failed."
      : "No documents matched.";

  return (
    <Box flexDirection="column" width={width} height={height}>
      {tabs}
      <DataTableStackView<CloudSearchHit, SearchColumn>
        exportEnabled={!privateSearch}
        focused={focused && activeField === null && !typePickerOpen}
        detailOpen={!!openHit}
        onBack={closeDetail}
        // No title in the stack bar: the reader sets the headline at the top of the text.
        detailContent={openHit ? (
          <SearchDocumentView
            hit={openHit}
            document={document}
            loading={documentLoading}
            error={documentFailure?.status === 402
              ? "This document is part of Gloom Cloud Pro."
              : documentFailure?.message ?? null}
            width={width}
            height={Math.max(1, height - tabRows - 1)}
            focused={focused && activeField === null && !typePickerOpen}
            onNext={openNext}
            onPrevious={openPrevious}
          />
        ) : (
          <Box flexGrow={1} />
        )}
        rootBefore={queryBar}
        onRootKeyDown={handleRootKeyDown}
        rootWidth={width}
        rootHeight={Math.max(1, height - tabRows)}
        scrollRef={tableScrollRef}
        onBodyScrollActivity={loadMoreFromScroll}
        resetScrollKey={`${trimmedQuery}:${filters.sort}:${filters.range}:${filters.tickers.join(",")}:${filters.docTypes.join(",")}`}
        columns={columns}
        items={hits}
        selection={{
          kind: "id",
          selectedId: selectedHitId,
          getId: (hit) => hit.id,
          onChange: setSelectedHitId,
        }}
        onActivate={(hit) => {
          blurField();
          setOpenHitId(hit.id);
        }}
        sortColumnId={filters.sort === "relevance" ? "match" : "date"}
        sortDirection={filters.sort === "oldest" ? "asc" : "desc"}
        onHeaderClick={(columnId) => {
          if (columnId === "match") {
            setFilters({ ...filters, sort: "relevance" });
            return;
          }
          if (columnId !== "date") return;
          setFilters({ ...filters, sort: filters.sort === "newest" ? "oldest" : "newest" });
        }}
        getItemKey={(hit) => hit.id}
        renderCell={renderCell}
        selectedTextOverridesCellColor
        showHorizontalScrollbar={false}
        emptyContent={status === "loading" && hits.length === 0
          ? <Spinner label="Searching..." />
          : undefined}
        emptyStateTitle={emptyTitle}
        emptyStateHint={failure?.message}
      />
    </Box>
  );
}
