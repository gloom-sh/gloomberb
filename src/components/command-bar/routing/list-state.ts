import { useMemo } from "react";
import { useAppLanguage } from "../../../i18n/react";
import {
  getEmptyState,
  type CommandBarCategoryPriorities,
  type CommandBarMode,
  type CommandBarSectionOrder,
} from "../view-model";
import {
  getScreenFooterLeft,
  getScreenFooterRight,
} from "../helpers";
import {
  isDefaultSelectable,
  orderListResults,
  type ListScreenState,
  type ResultItem,
} from "../list/model";
import type { matchPrefix } from "../commands/registry";
import { fuzzyFilter } from "../../../utils/fuzzy-search";
import type { CommandBarPickerRoute, CommandBarRoute } from "../workflow/types";
import { t, tc } from "../../../i18n";
import { zhOnlyTemplate, zhOnlyText } from "../../../i18n/scoped-display";
import { HEADER_MARKET_TITLE, isHeaderMarketRoute } from "../routes/header-market";
import { tickerSearchTitle } from "../routes/ticker-search/title";

type ActiveCommandMatch = ReturnType<typeof matchPrefix>;

interface BuildRouteListStateOptions {
  activeMatch: ActiveCommandMatch;
  adaptTickerSearchRouteResult: (
    item: ResultItem,
    routePayload: Record<string, unknown> | undefined,
  ) => ResultItem;
  /** The header market picker's ticker rows: choosing one sets the header's market. */
  adaptHeaderMarketResult: (item: ResultItem) => ResultItem;
  /** The header market picker's benchmark rows for a query. */
  headerMarketItems: (query: string) => ResultItem[];
  /** A function's name by its pane template, which titles the ticker search it opens (Seasonality for SEAS). */
  paneTemplateLabel: (templateId: string) => string | null;
  buildLayoutItems: (query: string) => ResultItem[];
  currentRoute: CommandBarRoute | null;
  orderedRootResults: ResultItem[];
  rootHoveredIdx: number | null;
  rootModeKind: CommandBarMode;
  rootQuery: string;
  rootCategoryPriorities?: CommandBarCategoryPriorities;
  rootSearching: boolean;
  rootSectionOrder: CommandBarSectionOrder;
  rootSelectedIdx: number;
  tickerSearchPending: boolean;
  tickerSearchResults: ResultItem[];
}

function buildRouteListState(options: BuildRouteListStateOptions): ListScreenState | null {
  const {
    activeMatch,
    adaptHeaderMarketResult,
    adaptTickerSearchRouteResult,
    buildLayoutItems,
    currentRoute,
    headerMarketItems,
    orderedRootResults,
    paneTemplateLabel,
    rootHoveredIdx,
    rootModeKind,
    rootCategoryPriorities,
    rootQuery,
    rootSearching,
    rootSectionOrder,
    rootSelectedIdx,
    tickerSearchPending,
    tickerSearchResults,
  } = options;

  if (!currentRoute) {
    const emptyState = getEmptyState(
      rootModeKind,
      rootQuery,
      activeMatch?.command.id === "security-description" ? activeMatch.arg : undefined,
    );
    return {
      kind: "root",
      title: zhOnlyText("Commands"),
      query: rootQuery,
      selectedIdx: rootSelectedIdx,
      hoveredIdx: rootHoveredIdx,
      results: orderedRootResults,
      searching: rootSearching,
      emptyLabel: emptyState.label,
      emptyDetail: emptyState.detail,
      footerLeft: getScreenFooterLeft(null),
      footerRight: getScreenFooterRight(null),
      sectionOrder: rootSectionOrder,
      categoryPriorities: rootCategoryPriorities,
    };
  }

  if (currentRoute.kind === "mode") {
    switch (currentRoute.screen) {
      case "layout": {
        const results = buildLayoutItems(currentRoute.query);
        return {
          kind: "mode",
          title: zhOnlyText("Layout Actions"),
          subtitle: zhOnlyText("Organize panes and saved layouts."),
          query: currentRoute.query,
          selectedIdx: currentRoute.selectedIdx,
          hoveredIdx: currentRoute.hoveredIdx,
          results: orderListResults(results),
          searching: false,
          emptyLabel: getEmptyState("layout", currentRoute.query).label,
          emptyDetail: getEmptyState("layout", currentRoute.query).detail,
          footerLeft: getScreenFooterLeft(currentRoute),
          footerRight: getScreenFooterRight(currentRoute),
        };
      }
      case "ticker-search": {
        if (isHeaderMarketRoute(currentRoute.payload)) {
          const query = currentRoute.query;
          const searched = query.trim().length > 0;
          // Bare, the picker is its benchmarks; typed, the tickers the search finds follow the ones that match,
          // and a search that finds nothing says so only when no benchmark matched either.
          const benchmarks = headerMarketItems(query);
          const found = searched
            ? tickerSearchResults.filter((item) => benchmarks.length === 0 || item.id !== "no-results").map(adaptHeaderMarketResult)
            : [];
          const results = [...benchmarks, ...found];
          const ordered = orderListResults(results, { sectionOrder: "ranked" });
          const emptyState = getEmptyState("search", query, query);
          return {
            kind: "mode",
            title: zhOnlyText(HEADER_MARKET_TITLE),
            subtitle: zhOnlyText("Pick a benchmark, or search for any ticker."),
            query,
            selectedIdx: currentRoute.navigated ? currentRoute.selectedIdx : ordered.findIndex(isDefaultSelectable),
            hoveredIdx: currentRoute.hoveredIdx,
            results: ordered,
            searching: searched && tickerSearchPending,
            emptyLabel: emptyState.label,
            emptyDetail: emptyState.detail,
            footerLeft: getScreenFooterLeft(currentRoute),
            footerRight: getScreenFooterRight(currentRoute),
            sectionOrder: "ranked",
            searchesTickers: true,
          };
        }
        const results = tickerSearchResults.map((item) => adaptTickerSearchRouteResult(item, currentRoute.payload));
        const ordered = orderListResults(results, { sectionOrder: "ranked" });
        const emptyState = getEmptyState("search", currentRoute.query, currentRoute.query);
        const title = tickerSearchTitle(currentRoute.payload, paneTemplateLabel);
        return {
          kind: "mode",
          // Titled by the function its rows open: SEAS's search is Seasonality, not DES.
          title,
          // DES opens a research pane, a function's own search that function; the backtick's search changes the focused pane's ticker.
          subtitle: currentRoute.payload?.action === "pane-template" || currentRoute.payload?.action === "collection-command"
            ? zhOnlyTemplate("Resolve a ticker for {title}.", { title })
            : currentRoute.payload?.action
              ? zhOnlyText("Resolve a ticker, then open its Ticker Research pane.")
              : zhOnlyText("Resolve a ticker for the focused pane, or open it in a new pane."),
          query: currentRoute.query,
          selectedIdx: currentRoute.navigated ? currentRoute.selectedIdx : ordered.findIndex(isDefaultSelectable),
          hoveredIdx: currentRoute.hoveredIdx,
          results: ordered,
          searching: tickerSearchPending,
          emptyLabel: emptyState.label,
          emptyDetail: emptyState.detail,
          footerLeft: getScreenFooterLeft(currentRoute),
          footerRight: getScreenFooterRight(currentRoute),
          sectionOrder: "ranked",
          searchesTickers: true,
        };
      }
      default:
        return null;
    }
  }

  return currentRoute.kind === "picker" ? buildPickerListState(currentRoute) : null;
}

export function buildPickerListState(currentRoute: CommandBarPickerRoute): ListScreenState {
  const filteredOptions = currentRoute.query
    ? fuzzyFilter(currentRoute.options, currentRoute.query, (option) => `${option.label} ${t(option.label)} ${option.name || ""} ${option.detail || ""} ${option.description || ""}`)
    : currentRoute.options;
  const filtered = filteredOptions.map((option) => ({
    id: option.id,
    label: option.label,
    translate: currentRoute.pickerId !== "collection-listing" && currentRoute.pickerId !== "collection-target"
      && currentRoute.pickerId !== "delete-portfolio" && currentRoute.pickerId !== "delete-watchlist",
    ...(option.name ? { name: option.name } : {}),
    detail: option.detail || "",
    category: tc("picker-heading", "Options"),
    kind: "action" as const,
    disabled: option.disabled,
    current: option.current,
    action: () => {},
  }));
  const selectedIdx = filtered.length === 0
    ? 0
    : Math.max(0, Math.min(currentRoute.selectedIdx, filtered.length - 1));
  return {
    kind: "picker",
    title: currentRoute.title,
    query: currentRoute.query,
    selectedIdx,
    hoveredIdx: currentRoute.hoveredIdx,
    results: orderListResults(filtered),
    searching: false,
    emptyLabel: zhOnlyText("No matches"),
    emptyDetail: zhOnlyText("Adjust the filter to see more options."),
    footerLeft: getScreenFooterLeft(currentRoute),
    footerRight: getScreenFooterRight(currentRoute),
  };
}

export function useRouteListState(options: BuildRouteListStateOptions): ListScreenState | null {
  const language = useAppLanguage();
  const {
    activeMatch,
    adaptHeaderMarketResult,
    adaptTickerSearchRouteResult,
    buildLayoutItems,
    currentRoute,
    headerMarketItems,
    orderedRootResults,
    paneTemplateLabel,
    rootCategoryPriorities,
    rootHoveredIdx,
    rootModeKind,
    rootQuery,
    rootSearching,
    rootSectionOrder,
    rootSelectedIdx,
    tickerSearchPending,
    tickerSearchResults,
  } = options;

  return useMemo(() => buildRouteListState(options), [
    activeMatch,
    adaptHeaderMarketResult,
    adaptTickerSearchRouteResult,
    buildLayoutItems,
    currentRoute,
    headerMarketItems,
    orderedRootResults,
    paneTemplateLabel,
    rootCategoryPriorities,
    rootHoveredIdx,
    rootModeKind,
    rootQuery,
    rootSearching,
    rootSectionOrder,
    rootSelectedIdx,
    tickerSearchPending,
    tickerSearchResults,
    language,
  ]);
}
