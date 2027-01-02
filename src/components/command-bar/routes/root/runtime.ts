import { t } from "../../../../i18n";
import { includeSavedNames, manualRow, savedNameMatches } from "./saved-name-choices";
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { AppState } from "../../../../state/app/context";
import type { DataProvider } from "../../../../types/data-provider";
import type { PaneTemplateDef } from "../../../../types/plugin";
import { listingChoiceQuery, parseExplicitVenueQuery, symbolSearchQuery } from "../../../../tickers/search";
import { renamedListingFor } from "../../../../tickers/renamed-listings";
import { ASSIST_CATEGORY, ASSIST_SIGN_UP_ID, isAssistPlaceholderRow, type AssistRowHandlers } from "../../assist/model";
import { matchPrefix, type Command } from "../../commands/registry";
import { isDefaultSelectable, orderListResults, type ResultItem } from "../../list/model";
import { assistAfterListings, type CommandBarCategoryPriorities } from "../../view-model";
import type { CommandBarActionRuntime } from "../../action-runtime";
import type { CommandBarNavigationState } from "../../routing/navigation-state";
import type { CommandBarEnvironment } from "../../surface/environment";
import {
  exactFunctionShortcut, isLiteralTickerResult, isThreeLetterTickerQuery, normalizeCommandTickerSearchText,
  readRootTickerQuery, ROOT_INSTRUMENTS_CATEGORY,
} from "../ticker-search/results";
import { endsInLegalForm, readNearMissListing, readTerminalListingCode } from "../../../../tickers/terminal-codes";
import { fundQuery } from "../../../../tickers/search/listing-names";
import { isNumericFundQuery, requiresListingChoice } from "./selection";
import { appendEquityRows, awaitsLocalNames, chosenRowIndex, counterConflictItem, noteLocalNamesFailed, useEquityNames } from "../ticker-search/mainland";
import { useTickerSearchRouteResults } from "../ticker-search/route";
import { buildRootResultModel, type RootResultModel, type RootResultModelOptions } from "./results";
import { useRootProviderSearch } from "./provider-search";
import { isProviderResultItem } from "./search-providers";
import { buildRootShortcutFeedback } from "./shortcut-feedback";
import { shortcutLookupText, tickerLookupText } from "./ticker-first";
import { commandShortcutQuery, isBareCapitalCode, type ShortcutIntent } from "./shortcuts";
import {
  isChineseReadOnlyRequest,
  type ChineseReadOnlyActionId,
  type ChineseRequestState,
} from "./chinese-request";
import {
  buildChineseReadOnlyActionItems,
  chineseRequestRows,
  type ChineseReadOnlyActionTemplate,
} from "./chinese-request-items";
import { buildChineseWriteActionItems, chineseWriteFallbackRows, chineseWriteTargetPreview } from "./chinese-write-items";
import { clampIndex } from "../../../../utils/math";
import { homeMarketVenue, systemTimeZone } from "../../../../market-data/market/header-market";
import { savedListingsForPreview, useCompanyPreview, verifyListingPreview } from "./company-preview";
import { useFundChooser } from "./fund-chooser";
import { useAppLanguage } from "../../../../i18n/react";

/** Written the way a symbol is: up to five letters and a share class (AAPL, nvda, BRK.B). */
const SYMBOL_SHAPED_QUERY = /^[A-Za-z]{1,5}(?:[.\-/][A-Za-z]{1,2})?$/;
/** Written the way an Asian exchange numbers its listings: Hong Kong's 0700, Tokyo's 7203, Shanghai's 600519. */
const LISTING_NUMBER_QUERY = /^\d{3,6}$/;
/** Written the way Singapore codes them, letters and digits in capitals: D05, C6L, A17U. */
const LISTING_CODE_QUERY = /^(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{3,4}$/;

/**
 * Text that asks for a symbol rather than a local row: symbol-shaped, and in capitals or in no row's
 * name, or a listing's number or code.
 */
function readsAsSymbol(text: string, rows: readonly ResultItem[]): boolean {
  if (LISTING_NUMBER_QUERY.test(text) || LISTING_CODE_QUERY.test(text)) return true;
  if (!SYMBOL_SHAPED_QUERY.test(text)) return false;
  if (text === text.toUpperCase()) return true;
  const wanted = text.toLowerCase();
  return !rows.some((row) => isDefaultSelectable(row) && row.label.toLowerCase().includes(wanted));
}

interface UseCommandBarRootRuntimeOptions {
  pluginRegistry: RootResultModelOptions["pluginRegistry"];
  env: CommandBarEnvironment;
  nav: CommandBarNavigationState;
  actions: CommandBarActionRuntime;
  assist: AssistRowHandlers;
  availableCommands: Command[];
  bindKey?: (query: string) => void;
  buildRecentTickerItem?: (symbol: string) => ResultItem | null;
  dataProvider: DataProvider;
  getRecentPaneTemplate?: (id: string, arg?: string) => PaneTemplateDef | undefined;
  getTickers(): AppState["tickers"];
  hasPaneSettings(paneId: string): boolean;
  leadingShortcutCode?: string | null;
  pluginInstallItem?: ResultItem | null;
  providerResultItems?: ResultItem[];
  providerMatchItems?: ResultItem[];
  providerCategoryPriorities?: CommandBarCategoryPriorities;
  providerSearching?: boolean;
  rootShortcutIntent: ShortcutIntent;
  chineseRequest: ChineseRequestState;
  writePhrase: string | null;
  getReadOnlyActionTemplate: (action: ChineseReadOnlyActionId) => ChineseReadOnlyActionTemplate | null;
}

export function useCommandBarRootRuntime({
  pluginRegistry,
  env,
  nav,
  actions,
  assist,
  availableCommands,
  bindKey,
  buildRecentTickerItem,
  dataProvider,
  getRecentPaneTemplate,
  getTickers,
  hasPaneSettings,
  leadingShortcutCode,
  pluginInstallItem = null,
  providerResultItems = [],
  providerMatchItems = [],
  providerCategoryPriorities,
  providerSearching = false,
  rootShortcutIntent,
  chineseRequest,
  writePhrase,
  getReadOnlyActionTemplate,
}: UseCommandBarRootRuntimeOptions): {
  activeMatch: ReturnType<typeof matchPrefix>;
  orderedRootResults: ResultItem[];
  rootGhostSuffix: string | null;
  rootCategoryPriorities: CommandBarCategoryPriorities | undefined;
  rootResultModel: RootResultModel;
  rootResultsCurrent: boolean;
  rootSearching: boolean;
  rootSectionOrder: ReturnType<typeof useRootProviderSearch>["rootSectionOrder"];
  fundBack?: () => void;
  rootShortcutFeedback: string | null;
  rootShortcutIntent: ShortcutIntent;
  tickerSearchPending: boolean;
  tickerSearchResults: ResultItem[];
} {
  const {
    activeCollectionId,
    activePortfolio,
    activeTickerData,
    activeTickerSymbol,
    nativeListScrollRef,
    skipTickerSearchDebounceRef,
    state,
  } = env;
  const language = useAppLanguage();
  const {
    currentRoute,
    rootModeInfo: { kind: rootModeKind },
    rootQuery,
    rootQueryRef,
    rootSelectionNavigatedRef,
    setRootQuery,
    setRootHoveredIdx,
    setRootSelectedIdx,
  } = nav;
  const {
    buildLayoutItems,
    buildPaneSettingItems,
    buildTickerSearchResultItems,
    buildWindowModeItems,
    createPaneTemplateItem,
    createPluginCommandItem,
    executeCollectionCommand,
    getAvailablePaneShortcutTemplates,
    localTickerSearchResultItems,
    nonShortcutPaneTemplateItems,
    notify,
    openModeRoute,
    paneShortcutItems,
    pluginCommandItems,
    pluginCommandResultItems,
    readTickerSearchCache,
    runDirectCommand,
    runSecurityDescriptionShortcut,
    tickerActionItems,
    writeTickerSearchCache,
  } = actions;
  const chineseActive = chineseRequest.active;
  const previousRootSelectionContextRef = useRef<{ query: string; mode: string } | null>(null);
  const previousRootResultsRef = useRef<ResultItem[]>([]);
  /** The row the untouched highlight rests on once the query's answer is in, and the answer it was on. */
  const pinnedRootRowRef = useRef<{ id: string; answer: string | null } | null>(null);
  const previousAnswerTookTopRef = useRef(0);
  // `MC FP Equity DES` is `DES MC:EPA`, as `MC FP Equity GP` is `GP MC:EPA`.
  const activeMatch = matchPrefix(commandShortcutQuery(rootQuery, rootShortcutIntent), availableCommands);

  const tickerSearchRouteQuery = currentRoute?.kind === "mode" && currentRoute.screen === "ticker-search"
    ? currentRoute.query
    : null;
  // The market the header shows is the desk's own: search leads with its lines of the company a word names.
  const headerMarket = state.config.headerMarket;
  const homeVenue = useMemo(() => homeMarketVenue(headerMarket, systemTimeZone()), [headerMarket]);

  const {
    tickerSearchPending,
    tickerSearchResults: routeResults,
  } = useTickerSearchRouteResults({
    brokerId: activePortfolio?.brokerId,
    brokerInstanceId: activePortfolio?.brokerInstanceId,
    buildTickerSearchResultItems,
    dataProvider,
    getTickers,
    homeVenue,
    localTickerSearchResultItems,
    readTickerSearchCache,
    routeQuery: tickerSearchRouteQuery,
    searchTarget: currentRoute?.kind === "mode"
      ? currentRoute.payload?.searchTarget ?? currentRoute.payload?.listingGuard : undefined,
    skipTickerSearchDebounceRef,
    writeTickerSearchCache,
  });

  const rootResultModel = useMemo(() => chineseActive ? { items: [], initialIdx: 0 } : buildRootResultModel({
    pluginRegistry,
    pushRoute: nav.pushRoute,
    activeCollectionId,
    activeTickerData,
    activeTickerSymbol,
    assist,
    availableCommands,
    bindKey,
    buildLayoutItems,
    buildPaneSettingItems,
    buildRecentTickerItem,
    buildWindowModeItems,
    createPaneTemplateItem,
    createPluginCommandItem,
    currentRoute,
    executeCollectionCommand,
    getAvailablePaneShortcutTemplates,
    getRecentPaneTemplate,
    hasPaneSettings,
    leadingShortcutCode,
    localTickerSearchResultItems,
    nonShortcutPaneTemplateItems,
    openModeRoute,
    paneShortcutItems,
    pluginCommandItems,
    pluginCommandResultItems,
    pluginInstallItem,
    rootQuery,
    rootShortcutIntent,
    providerResultItems,
    providerMatchItems,
    runDirectCommand,
    runSecurityDescriptionShortcut,
    state,
    tickerActionItems,
  }), [
    activeCollectionId,
    activeTickerData,
    activeTickerSymbol,
    assist,
    availableCommands,
    bindKey,
    buildLayoutItems,
    buildPaneSettingItems,
    buildRecentTickerItem,
    buildWindowModeItems,
    createPaneTemplateItem,
    createPluginCommandItem,
    currentRoute,
    executeCollectionCommand,
    getAvailablePaneShortcutTemplates,
    getRecentPaneTemplate,
    hasPaneSettings,
    leadingShortcutCode,
    localTickerSearchResultItems,
    nonShortcutPaneTemplateItems,
    openModeRoute,
    paneShortcutItems,
    pluginCommandItems,
    pluginCommandResultItems,
    pluginInstallItem,
    rootQuery,
    rootShortcutIntent,
    providerResultItems,
    providerMatchItems,
    runDirectCommand,
    runSecurityDescriptionShortcut,
    state,
    tickerActionItems,
    chineseActive,
    pluginRegistry,
    nav.pushRoute,
    language,
  ]);

  // `DES VOD LN` searches the listing the code names, as Enter opens it; `DES SAP SE` the company.
  const rootSecurityDescriptionArg = !chineseActive && activeMatch?.command.id === "security-description" && activeMatch.arg.length >= 1
    && !(rootShortcutIntent.kind !== "none" && rootShortcutIntent.plainLanguage)
    ? (endsInLegalForm(activeMatch.arg) ? null : readTerminalListingCode(activeMatch.arg)?.key) ?? readNearMissListing(activeMatch.arg)?.symbol ?? activeMatch.arg
    : null;
  const lookupQuery = shortcutLookupText(rootQuery);
  const shortcutTickerQuery = !chineseActive && !currentRoute && isBareCapitalCode(rootQuery)
    && ((rootShortcutIntent.kind !== "none" && lookupQuery.trim() === rootShortcutIntent.prefix)
      || (isThreeLetterTickerQuery(lookupQuery) && (activeMatch || rootShortcutIntent.kind !== "none"))) ? lookupQuery.trim() : null;
  // Free text that no prefix claims also goes to symbol search, so "nvidia" finds NVDA without the backtick.
  const tickerQuery = tickerLookupText(rootQuery);
  const rootListingChoice = useMemo(() => {
    if (chineseActive || currentRoute || activeMatch || rootShortcutIntent.kind !== "none") return null;
    if (renamedListingFor(tickerQuery)) return null;
    return listingChoiceQuery(tickerQuery);
  }, [activeMatch, chineseActive, currentRoute, tickerQuery, rootShortcutIntent.kind]);
  const rootExplicitVenue = useMemo(() => (
    chineseActive || currentRoute || activeMatch || rootShortcutIntent.kind !== "none" ? null : parseExplicitVenueQuery(tickerQuery)
  ), [activeMatch, chineseActive, currentRoute, tickerQuery, rootShortcutIntent.kind]);
  // `VOD LN`, `AAPL GP` and `700.HK` search the symbol they are read as, and the rows say which listing they name.
  const rootTickerReading = useMemo(() => (
    chineseActive || currentRoute || activeMatch || rootShortcutIntent.kind !== "none" || rootListingChoice ? null : readRootTickerQuery(tickerQuery)
  ), [activeMatch, chineseActive, currentRoute, rootListingChoice, tickerQuery, rootShortcutIntent.kind]);
  const rootPlainTickerSearchArg = useMemo(() => {
    if (chineseActive || currentRoute || activeMatch || rootShortcutIntent.kind !== "none") return null;
    // An explicit venue choice also searches one-letter symbols and names shared with local actions.
    if (rootListingChoice) return rootListingChoice.symbol;
    if (rootTickerReading) return rootTickerReading.search;
    const symbolQuery = symbolSearchQuery(tickerQuery);
    // One letter is too little to be worth a search; one digit is a Hong Kong code as people type it (5 is HSBC's 0005).
    if (symbolQuery.length < 2 && !/^\d$/.test(symbolQuery)) return null;
    const normalizedQuery = normalizeCommandTickerSearchText(symbolQuery);
    // The install row for "TV" is labelled TV, but it leads on purpose and must not keep Grupo Televisa out of the list.
    const hasExactLocalRow = rootResultModel.items.some((item) => (
      item !== pluginInstallItem
      && item.kind !== "ticker"
      && item.kind !== "search"
      && !isProviderResultItem(item)
      && normalizeCommandTickerSearchText(item.label) === normalizedQuery
    ));
    return hasExactLocalRow && !isThreeLetterTickerQuery(tickerQuery) ? null : symbolQuery;
  }, [activeMatch, chineseActive, currentRoute, pluginInstallItem, rootListingChoice, tickerQuery, rootResultModel.items, rootShortcutIntent.kind, rootTickerReading]);
  const rootTickerSearchArg = rootSecurityDescriptionArg ?? shortcutTickerQuery ?? rootPlainTickerSearchArg;

  // The sign-up row answers nothing: it leads only where the bar found nothing of its own.
  const offersSignUpBesideMatches = rootResultModel.items.some((item) => item.id === ASSIST_SIGN_UP_ID)
    && rootResultModel.items.some((item) => item.category !== ASSIST_CATEGORY && !isProviderResultItem(item));
  // Nor does the AI's reading of a phrase lead the function that phrase names.
  const aiFollows = offersSignUpBesideMatches || rootResultModel.namesFunction === true;
  const offerCategoryPriorities = useMemo(
    () => (aiFollows ? assistAfterListings(providerCategoryPriorities) : providerCategoryPriorities),
    [aiFollows, providerCategoryPriorities],
  );

  const {
    activeRootProviderResultsKey,
    orderedRootResults: answeredRootResults,
    rootAnswerTookTop,
    rootCategoryPriorities: providerPriorities,
    rootResultsCurrent,
    rootSearching: tickerSearching,
    rootSectionOrder,
  } = useRootProviderSearch({
    activeCollectionId,
    activeTickerSymbol,
    buildTickerSearchResultItems,
    categoryPriorities: offerCategoryPriorities,
    currentRoute,
    dataProvider,
    homeVenue,
    localTickerSearchResultItems,
    portfolios: state.config.portfolios,
    readTickerSearchCache,
    rootPlainTickerSearchArg,
    shortcutTickerQuery,
    listingSuffix: rootPlainTickerSearchArg && rootListingChoice ? rootListingChoice.suffix : null,
    reading: rootPlainTickerSearchArg ? rootTickerReading : null,
    rootResultItems: rootResultModel.items,
    rootSelectionNavigatedRef,
    rootTickerSearchArg,
    tickers: state.tickers,
    writeTickerSearchCache,
  });
  const routeNames = currentRoute?.kind === "mode" && currentRoute.screen === "ticker-search"
    && (!currentRoute.payload?.action || currentRoute.payload.action === "security-description");
  const plainNameQuery = !chineseActive && rootPlainTickerSearchArg && (!rootTickerReading || fundQuery(rootQuery)) ? rootQuery : null;
  const fundShortcut = rootShortcutIntent.kind !== "none" && rootShortcutIntent.tickerFirst && isNumericFundQuery(rootQuery);
  const rootNameQuery = fundShortcut ? rootQuery : rootSecurityDescriptionArg ?? plainNameQuery;
  const nameQuery = currentRoute ? (routeNames ? tickerSearchRouteQuery : null) : rootNameQuery;
  const names = useEquityNames(
    activePortfolio?.brokerId || activePortfolio?.brokerInstanceId ? null : nameQuery,
    !currentRoute && !!plainNameQuery && !rootTickerReading && (!rootListingChoice || !!rootExplicitVenue),
  );
  const choosingName = !currentRoute && !!(fundShortcut || plainNameQuery)
    && requiresListingChoice(rootQuery, answeredRootResults, names);
  // Keep ticker-first shortcuts such as 510300 ETF unless several funds share the name.
  const matches = !currentRoute && fundShortcut && !choosingName ? null : names.matches;
  const rootCategoryPriorities = useMemo(() => {
    if (!matches || currentRoute) return providerPriorities;
    const priorities = assistAfterListings(providerPriorities);
    return choosingName ? new Map([...priorities, [ROOT_INSTRUMENTS_CATEGORY, -1]]) : priorities;
  }, [choosingName, currentRoute, matches, providerPriorities]);
  const awaitingName = awaitsLocalNames(names);
  const tickerSearchResults = useMemo(() => {
    const rows = appendEquityRows(routeResults, routeNames ? matches : null, runSecurityDescriptionShortcut, state.tickers);
    if (!routeNames || !awaitingName) return rows;
    return names.state === "failed" ? noteLocalNamesFailed(rows) : rows.filter((row) => row.id !== "no-results");
  }, [awaitingName, matches, names.state, routeNames, routeResults, runSecurityDescriptionShortcut, state.tickers]);
  const rootSearching = tickerSearching || providerSearching;
  // A symbol whose search has not answered: the rows on screen are what the
  // letters match locally (a pane whose example names AAPL), not the symbol,
  // so none of them is highlighted and Enter waits for the answer, as it would
  // get had the symbol been typed slowly. Lower case found in a row's name
  // (`upd`, `list`) is that row and runs at once. DES's rows before its answer
  // are saved tickers the letters match (`DES BA:LSE` finds Berkshire's BRK.B),
  // never the listing typed: none is highlighted, and Enter runs the text.
  const shortcutNeedsListing = shortcutTickerQuery !== null
    && !rootResultModel.items.some((item) => exactFunctionShortcut(shortcutTickerQuery, item));
  const rootSymbolAnswerPending = !rootResultsCurrent && (shortcutNeedsListing || rootSecurityDescriptionArg !== null || (rootPlainTickerSearchArg !== null
    && (rootTickerReading !== null || rootListingChoice !== null || rootExplicitVenue !== null || readsAsSymbol(rootPlainTickerSearchArg, answeredRootResults))));
  const calendarItems = useMemo(() => {
    if (!chineseActive || chineseRequest.parsed?.phrase !== "财报") return [];
    const byCode = new Map(paneShortcutItems({
      includePromptableTickerTemplates: true,
      searchedQuery: "财报",
    }).map((item) => [item.shortcutQuery?.toUpperCase(), item]));
    return ["ERN", "EVTS", "RIPL"].flatMap((code) => {
      const item = byCode.get(code);
      return item ? [item] : [];
    });
  }, [chineseActive, chineseRequest.parsed?.phrase, paneShortcutItems]);
  // Invalidate retained row callbacks on edit, dismissal or unmount.
  const currentChineseResolution = useRef(chineseRequest.resolution);
  useLayoutEffect(() => {
    currentChineseResolution.current = chineseRequest.resolution;
    return () => { currentChineseResolution.current = null; };
  }, [chineseRequest.resolution]);
  const companies = useCompanyPreview(chineseRequest.resolution, env, nav, dataProvider, language);
  const fundChooser = useFundChooser(chineseRequest.resolution, env, nav, executeCollectionCommand, language);
  const chooser = companies ?? fundChooser;
  const selectionAttempt = useRef(0);
  const chineseItems = useMemo(() => {
    if (!chineseActive || !chineseRequest.resolution) return [];
    const resolution = chineseRequest.resolution;
    const isCurrent = () => currentChineseResolution.current === resolution && rootQueryRef.current.trim() === resolution.query;
    const request = resolution.request;
    const rows = chineseRequestRows(resolution, chooser, (answer) => {
      if (isChineseReadOnlyRequest(request)) {
        return buildChineseReadOnlyActionItems({
          request,
          listings: answer.listings,
          requiresChoice: answer.requiresChoice,
          actionTemplate: getReadOnlyActionTemplate(request.action),
          createPaneTemplateItem,
          calendarItems: request.phrase === "财报" ? calendarItems : [],
          conflict: counterConflictItem(answer.listings, state.tickers),
          isCurrent,
        });
      }
      return buildChineseWriteActionItems({
        request,
        fundMatches: answer.fundMatches,
        listings: answer.listings,
        targetPreview: (listing) => chineseWriteTargetPreview(state, activeCollectionId, request.targetKind, listing),
        executeCollectionCommand,
        isCurrent,
      });
    });
    if (language !== "zh-CN" || chooser?.back) return rows;
    return includeSavedNames(resolution, rows, state.tickers, owner => buildRecentTickerItem?.(owner) ?? null, (listing, owner) => {
      const check = async (run: () => void | Promise<void>) => {
        if (!isCurrent()) return;
        const attempt = ++selectionAttempt.current;
        const visit = nav.routeVisitRef.current;
        const current = () => isCurrent() && visit === nav.routeVisitRef.current && selectionAttempt.current === attempt
          && getTickers().get(owner)?.metadata === state.tickers.get(owner)?.metadata;
        const saved = savedListingsForPreview(state.tickers.values(), [listing]);
        const verified = await verifyListingPreview(listing, saved, dataProvider, current).catch(() => false);
        if (!current()) return;
        if (!verified) {
          notify(t("Could not verify listing") + " · " + listing.key + " · " + t("Retry or enter the security code."), { type: "error" });
          return;
        }
        return run();
      };
      if (!isChineseReadOnlyRequest(request)) {
        return buildChineseWriteActionItems({
          request, listings: [listing], savedSymbol: owner, executeCollectionCommand, isCurrent,
          targetPreview: row => chineseWriteTargetPreview(state, activeCollectionId, request.targetKind, row),
        })[0];
      }
      const row = buildChineseReadOnlyActionItems({
        request, listings: [listing], saved: true, isCurrent, createPaneTemplateItem,
        actionTemplate: getReadOnlyActionTemplate(request.action),
      })[0];
      if (!row || row.disabled) return row;
      const secondary = row.secondaryAction;
      return { ...row, action: () => check(row.action), secondaryAction: secondary ? () => check(secondary) : undefined };
    });
  }, [
    notify, buildRecentTickerItem, dataProvider, nav.routeVisitRef, getTickers,
    chooser,
    activeCollectionId,
    calendarItems,
    chineseActive,
    chineseRequest.resolution,
    createPaneTemplateItem,
    executeCollectionCommand,
    getReadOnlyActionTemplate,
    language,
    rootQueryRef,
    state,
  ]);
  // Nor does the AI hold a place for itself meanwhile: its Thinking row would
  // lead the list until the symbol's rows came in above it.
  const normalOrderedRootResults = useMemo(() => {
    const literal = rootSymbolAnswerPending ? answeredRootResults.filter((item) => !isAssistPlaceholderRow(item)) : answeredRootResults;
    const namesMissing = names.state === "failed" && !matches?.listings.length && !tickerSearching;
    if (currentRoute || (!matches && !choosingName && !namesMissing)) return literal;
    const rows = appendEquityRows(literal, matches, runSecurityDescriptionShortcut, state.tickers);
    const guarded = choosingName ? rows.map((item) =>
      item.category === "Exact Match" && (item.kind === "search" || item.kind === "ticker")
      ? item : { ...item, defaultSelectable: false }) : rows;
    return orderListResults(namesMissing && !guarded.some(isDefaultSelectable) ? noteLocalNamesFailed(guarded) : guarded, {
      sectionOrder: rootSectionOrder, categoryPriorities: rootCategoryPriorities,
    });
  }, [answeredRootResults, choosingName, currentRoute, language, matches, names.state, rootCategoryPriorities, rootSectionOrder, rootSymbolAnswerPending, runSecurityDescriptionShortcut, state.tickers, tickerSearching]);
  const orderedRootResults = useMemo(() => {
    if (chineseActive) return chineseItems;
    if (language === "zh-CN" && plainNameQuery) {
      const saved = savedNameMatches(plainNameQuery, state.tickers);
      const [only] = saved.values();
      const conflict = saved.size > 1 || (only && (names.state === "pending" ||
        matches?.listings.some(listing => listing.key !== only.listing?.key)));
      if (conflict) {
        return normalOrderedRootResults.map(row => {
          const stored = row.kind === "ticker" && state.tickers.get(row.label);
          const match = matches?.listings.find(listing => listing.key === row.label);
          const currency = stored ? stored.metadata.currency : row.listing?.currency
            ?? (match && (match.exchange === "HKEX" ? match.currency : "CNY"));
          return manualRow(currency ? { ...row, right: currency } : row, stored ? "Saved" : row.category);
        });
      }
    }
    if (!writePhrase) return normalOrderedRootResults;
    return chineseWriteFallbackRows(rootQuery, writePhrase, normalOrderedRootResults, activeTickerData, (text) => {
      if (rootQueryRef.current === rootQuery) setRootQuery(text);
    });
  }, [language, plainNameQuery, state.tickers, names.state, matches, activeTickerData, chineseActive, chineseItems, normalOrderedRootResults, rootQuery, rootQueryRef, setRootQuery, writePhrase]);
  const previousChoiceScreen = useRef<string | undefined>(undefined);
  // The names still to come decide what Enter runs, so it waits for them and the list says it is searching.
  const awaitingNames = (choosingName || (!currentRoute && awaitingName)) && names.state === "pending";
  const effectiveRootResultsCurrent = chineseActive ? !chineseRequest.pending : rootResultsCurrent && !awaitingNames;
  const effectiveRootSearching = chineseActive ? chineseRequest.pending : rootSearching || awaitingNames;
  const effectiveRootSymbolAnswerPending = chineseActive ? false : rootSymbolAnswerPending;

  useLayoutEffect(() => {
    if (currentRoute) return;

    const resultIds = orderedRootResults.map((item) => item.id);
    const previousResults = previousRootResultsRef.current;
    previousRootResultsRef.current = orderedRootResults;

    setRootHoveredIdx((current) => (current != null && current < resultIds.length ? current : null));

    // A Chinese request reads the same with a space around it, so its rows and the one chosen stay.
    const selectionQuery = chineseActive ? rootQuery.trim() : rootQuery;
    const selectionContextChanged =
      previousRootSelectionContextRef.current?.query !== selectionQuery
      || previousRootSelectionContextRef.current?.mode !== rootModeKind;
    previousRootSelectionContextRef.current = { query: selectionQuery, mode: rootModeKind };
    if (selectionContextChanged) {
      rootSelectionNavigatedRef.current = false;
      pinnedRootRowRef.current = null;
    }
    const choiceScreen = chooser?.items?.[0]?.id;
    if (previousChoiceScreen.current !== choiceScreen) {
      previousChoiceScreen.current = choiceScreen;
      pinnedRootRowRef.current = null;
      rootSelectionNavigatedRef.current = false;
      setRootHoveredIdx(null);
      if (chooser?.returnIndex !== undefined) {
        rootSelectionNavigatedRef.current = chooser.returnIndex >= 0;
        setRootSelectedIdx(chooser.returnIndex);
        nativeListScrollRef.current?.scrollTo(chooser.scrollTop ?? 0);
        return;
      }
    }
    // An answer that led with another listing than the index named takes the highlight the user left alone.
    if (previousAnswerTookTopRef.current !== rootAnswerTookTop) {
      previousAnswerTookTopRef.current = rootAnswerTookTop;
      if (!rootSelectionNavigatedRef.current) pinnedRootRowRef.current = null;
    }

    setRootSelectedIdx((current) => {
      if (rootSelectionNavigatedRef.current) {
        // The user picked this row.
        const shiftedIdx = chosenRowIndex(orderedRootResults, previousResults[current]);
        // A verified counter can remove the user's row. Never transfer that choice to its sibling.
        if (shiftedIdx >= 0 || matches?.otherCounters || matches?.pinyin) return shiftedIdx;
        return clampIndex(current, resultIds.length);
      }
      const pinnedIdx = pinnedRootRowRef.current ? resultIds.indexOf(pinnedRootRowRef.current.id) : -1;
      if (pinnedIdx >= 0 && isDefaultSelectable(orderedRootResults[pinnedIdx]!)) return pinnedIdx;
      // Untouched, the selection follows the best row on offer until the answer is in.
      const defaultIdx = orderedRootResults.findIndex(isDefaultSelectable);
      if (defaultIdx < 0 || effectiveRootSymbolAnswerPending) return -1;
      const selected = clampIndex(Math.max(rootResultModel.initialIdx, defaultIdx), resultIds.length);
      pinnedRootRowRef.current = effectiveRootResultsCurrent && resultIds[selected]
        ? { id: resultIds[selected]!, answer: activeRootProviderResultsKey }
        : null;
      return selected;
    });
  }, [
    activeRootProviderResultsKey,
    chineseActive,
    effectiveRootResultsCurrent,
    effectiveRootSymbolAnswerPending,
    chooser,
    nativeListScrollRef,
    activeMatch?.command.id,
    currentRoute,
    orderedRootResults,
    matches,
    rootAnswerTookTop,
    rootModeKind,
    rootQuery,
    rootResultModel.initialIdx,
    rootSelectionNavigatedRef,
    setRootHoveredIdx,
    setRootSelectedIdx,
  ]);

  useEffect(() => {
    if (chineseActive || !activeRootProviderResultsKey) return;
    // A later answer that only reorders the rows leaves the highlight on its row.
    const pinned = pinnedRootRowRef.current;
    if (pinned && pinned.answer !== activeRootProviderResultsKey
      && orderedRootResults.some((item) => item.id === pinned.id)) return;
    const defaultIdx = orderedRootResults.findIndex(isDefaultSelectable);
    setRootSelectedIdx(defaultIdx);
    const top = defaultIdx >= 0 ? orderedRootResults[defaultIdx] : undefined;
    pinnedRootRowRef.current = top ? { id: top.id, answer: activeRootProviderResultsKey } : null;
    setRootHoveredIdx(null);
    nativeListScrollRef.current?.scrollTo(0);
  }, [activeRootProviderResultsKey, chineseActive, nativeListScrollRef, setRootHoveredIdx, setRootSelectedIdx]);

  const rootGhostCompletion = !currentRoute && rootShortcutIntent.kind === "inferred-complete"
    ? rootShortcutIntent.completionQuery
    : null;
  const rootGhostSuffix = rootGhostCompletion && rootGhostCompletion.startsWith(lookupQuery)
    ? rootGhostCompletion.slice(rootQuery.length)
    : null;
  const listingLeadsShortcut = !chineseActive && shortcutTickerQuery !== null && (rootSymbolAnswerPending ||
    (orderedRootResults[0] != null && isLiteralTickerResult(orderedRootResults[0], shortcutTickerQuery)));
  const rootShortcutFeedback = useMemo(() => chineseActive || listingLeadsShortcut || (fundShortcut && choosingName) ? null : buildRootShortcutFeedback({
    activeCollectionId,
    activeTickerSymbol,
    currentRoute,
    rootShortcutIntent,
    state,
  }), [activeCollectionId, activeTickerSymbol, chineseActive, currentRoute, choosingName, fundShortcut, language, listingLeadsShortcut, rootShortcutIntent, state]);

  return {
    activeMatch,
    orderedRootResults,
    rootCategoryPriorities,
    rootGhostSuffix,
    rootResultModel,
    rootResultsCurrent: effectiveRootResultsCurrent,
    rootSearching: effectiveRootSearching,
    rootSectionOrder,
    fundBack: chooser?.back,
    rootShortcutFeedback,
    rootShortcutIntent,
    tickerSearchPending: tickerSearchPending || (routeNames && awaitingName && names.state === "pending"),
    tickerSearchResults,
  };
}
