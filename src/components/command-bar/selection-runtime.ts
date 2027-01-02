import { useCallback, useEffect, useMemo, useReducer, useRef, type MutableRefObject } from "react";
import { getLanguage, t } from "../../i18n";
import type { PluginRegistry } from "../../plugins/registry";
import type { Command } from "./commands/registry";
import { commandBarPromptBlurred } from "./panel/prompt-binding";
import { resolveCommandBarMode } from "./view-model";
import { isDefaultSelectable, type ResultItem } from "./list/model";
import type { CommandBarActionRuntime } from "./action-runtime";
import type { CommandBarNavigationState } from "./routing/navigation-state";
import type { CommandBarEnvironment } from "./surface/environment";
import {
  acceptRootShortcutTabAction,
  buildImmediateRootSelection,
  rootEnterSelection,
  type RootSelectionSource,
} from "./routes/root/selection";
import { chineseWritePhrase } from "./routes/root/chinese-request";
import { typedListingChoice } from "./routes/root/ticker-first";
import { activatePickerSelectionAction } from "./picker-activation";
import { applyBaseCurrency } from "./routes/base-currency";
import { getChosenThemeId } from "../../state/app/context";
import type { RunRootRow } from "./routes/root/search-report";
import type { ShortcutIntent } from "./routes/root/shortcuts";

interface UseCommandBarSelectionRuntimeOptions {
  env: CommandBarEnvironment;
  nav: CommandBarNavigationState;
  actions: CommandBarActionRuntime;
  availableCommands: Command[];
  clearThemePreview: (themeId: string) => void;
  closeAll: (options?: { revertThemePreview?: boolean }) => void;
  pluginRegistry: PluginRegistry;
  promptTickerSymbol?: string | null;
  rootShortcutIntent: ShortcutIntent;
  rootThemeBaseIdRef: MutableRefObject<string | null>;
  /**
   * The command-search report, which runs each root row (and Tab on a typed shortcut) so it can tell a
   * row that ran from one that only opened a route or rewrote the query.
   */
  runRootRow?: RunRootRow;
  /** The search that decides the best row is still out, so the list on screen is a stand-in for the answer. */
  searchPending: boolean;
}

export function useCommandBarSelectionRuntime({
  env,
  nav,
  actions,
  availableCommands,
  clearThemePreview,
  closeAll,
  pluginRegistry,
  promptTickerSymbol = null,
  rootShortcutIntent,
  rootThemeBaseIdRef,
  runRootRow,
  searchPending,
}: UseCommandBarSelectionRuntimeOptions) {
  const { activeTickerSymbol, dispatch, persistConfig, state: { config: { layout: stateConfigLayout } }, stateRef, visibleListStateRef } = env;
  const {
    currentRoute,
    currentRouteRef,
    rootModeKindRef,
    rootQuery,
    rootQueryRef,
    rootSelectedIdx,
    rootSelectionNavigatedRef,
    setRootQuery,
    updateTopRoute,
  } = nav;
  const {
    collectionWorkflowActions,
    createPaneTemplateItem,
    createPluginCommandItem,
    executeCollectionCommand,
    getAvailablePaneShortcutTemplates,
    getAvailablePluginCommands,
    openInlineConfirm,
    openModeRoute,
    openPaneTemplateWorkflow,
    persistLayoutChange,
    pluginCommandResultItems,
    runDirectCommand,
    runSecurityDescriptionShortcut,
  } = actions;

  const startThemePicker = useCallback((arg: string) => {
    rootThemeBaseIdRef.current = getChosenThemeId(stateRef.current);
    setRootQuery(arg ? `TH ${arg}` : "TH ");
  }, [rootThemeBaseIdRef, setRootQuery, stateRef]);

  /** A rapid edit to a Chinese add request must not use the previous query's row, such as an AW/AP on the focused ticker. */
  const addRequestOutran = useCallback(() => !currentRoute && rootQueryRef.current !== rootQuery
    && getLanguage() === "zh-CN" && chineseWritePhrase(rootQueryRef.current) !== null, [currentRoute, rootQuery, rootQueryRef]);

  const acceptSelectedShortcutTab = useCallback((): boolean => {
    const listState = visibleListStateRef.current;
    if (listState?.kind !== "root") return false;

    if (addRequestOutran()) return false;
    const selected = listState.results[listState.selectedIdx];
    const shortcutQuery = selected?.shortcutQuery?.trim();
    if (!shortcutQuery) return false;

    setRootQuery(`${shortcutQuery} `);
    return true;
  }, [addRequestOutran, setRootQuery, visibleListStateRef]);

  const rootSelectionOptions = useMemo(() => ({
    activeTickerSymbol,
    promptTickerSymbol,
    availableCommands,
    createPaneTemplateItem,
    createPluginCommandItem,
    executeCollectionCommand,
    getAvailablePaneShortcutTemplates,
    getAvailablePluginCommands,
    openModeRoute,
    openPaneTemplateWorkflow,
    pluginCommandResultItems,
    runDirectCommand,
    runSecurityDescriptionShortcut,
    setRootQuery,
    startThemePicker,
  }), [
    activeTickerSymbol,
    promptTickerSymbol,
    availableCommands,
    createPaneTemplateItem,
    createPluginCommandItem,
    executeCollectionCommand,
    getAvailablePaneShortcutTemplates,
    getAvailablePluginCommands,
    openModeRoute,
    openPaneTemplateWorkflow,
    pluginCommandResultItems,
    runDirectCommand,
    runSecurityDescriptionShortcut,
    setRootQuery,
    startThemePicker,
  ]);

  const resolveImmediateRootSelection = useCallback(
    (query: string, source?: RootSelectionSource): ResultItem | null =>
      buildImmediateRootSelection({ ...rootSelectionOptions, query, source }),
    [rootSelectionOptions],
  );

  /**
   * The typed ticker command Enter runs while no row is highlighted (DES
   * before its search answers), so the prompt names its keys as a ticker row's.
   */
  const typedTickerRow = useMemo(() => (
    !currentRoute && rootShortcutIntent.kind !== "none" && rootShortcutIntent.argKind === "ticker"
      ? resolveImmediateRootSelection(rootQuery) : null
  ), [currentRoute, resolveImmediateRootSelection, rootQuery, rootShortcutIntent]);

  /**
   * Tab on a typed shortcut: it completes the prefix, or opens what the
   * shortcut starts (a ticker search in the bar, a pane form in the form
   * modal), which is the typed text running.
   */
  const acceptRootShortcutTab = useCallback((): boolean => {
    const query = rootQueryRef.current;
    const accept = () => acceptRootShortcutTabAction({ ...rootSelectionOptions, query });
    const shortcutRow = runRootRow ? resolveImmediateRootSelection(query) : null;
    if (!runRootRow || !shortcutRow) return accept();
    let accepted = false;
    runRootRow({ item: shortcutRow, query, rank: 0, isShortcut: () => true }, () => {
      accepted = accept();
      return accepted;
    });
    return accepted;
  }, [resolveImmediateRootSelection, rootQueryRef, rootSelectionOptions, runRootRow]);

  /**
   * Submits a root query through the shortcut parser. Argless prefixes reject a trailing argument outright
   * ("ERN NVDA" resolves to nothing), so the bare prefix gets a second try
   * before the text is merely dropped into the input. Returns whether a row
   * ran.
   */
  const runRootQuery = useCallback((query: string, options?: { source?: "assist"; fallbackPrefix?: string }): boolean => {
    const source = options?.source;
    // Normalize the separator before parsing and keep the original text for editing.
    const input = source === "assist" ? query.trimStart().replace(/^(\S+)\s+/, "$1 ") : query;
    const item = resolveImmediateRootSelection(input, source);
    if (item && !item.disabled) {
      void item.action();
      return true;
    }
    const trimmed = query.trim();
    const fallbackPrefix = (options?.fallbackPrefix ?? trimmed.split(/\s+/)[0] ?? "").trim();
    if (fallbackPrefix && fallbackPrefix.toUpperCase() !== trimmed.toUpperCase()) {
      const fallbackItem = resolveImmediateRootSelection(fallbackPrefix, source === "assist" ? "assist-fallback" : undefined);
      if (fallbackItem && !fallbackItem.disabled) {
        void fallbackItem.action();
        return true;
      }
    }
    setRootQuery(query);
    return false;
  }, [resolveImmediateRootSelection, setRootQuery]);

  const setActiveListQuery = useCallback((nextQuery: string) => {
    const route = currentRouteRef.current;
    if (!route) {
      if (rootModeKindRef.current === "themes" && resolveCommandBarMode(nextQuery, availableCommands).kind !== "themes") {
        clearThemePreview(rootThemeBaseIdRef.current ?? getChosenThemeId(stateRef.current));
        rootThemeBaseIdRef.current = null;
      }
      setRootQuery(nextQuery);
      return;
    }

    updateTopRoute((route) => ({
      ...route,
      query: nextQuery,
      ...(route.kind === "mode" && route.payload?.searchTarget && nextQuery !== route.query
        ? { payload: { ...route.payload, listingGuard: route.payload.searchTarget, searchTarget: undefined } } : {}),
      selectedIdx: 0,
      hoveredIdx: null,
      ...(route.kind === "mode" ? { navigated: false } : {}),
    }));
  }, [
    availableCommands,
    clearThemePreview,
    currentRouteRef,
    rootModeKindRef,
    rootThemeBaseIdRef,
    setRootQuery,
    stateRef,
    updateTopRoute,
  ]);

  /**
   * An Enter pressed with no row to run while the search is still out. It
   * waits for the answer instead of running whatever else the list shows, and
   * is dropped when the user types, moves the selection or leaves the root.
   */
  const pendingEnterRef = useRef<{ query: string; secondary: boolean; rows?: string } | null>(null);
  const [drawnAgain, drawAgain] = useReducer((count: number) => count + 1, 0);

  const activateListSelection = useCallback((options?: { secondary?: boolean; item?: ResultItem }) => {
    const listState = visibleListStateRef.current;
    if (!listState) return;
    if (addRequestOutran()) return;
    // A delayed pointer action belongs to the answer that drew its row.
    if (options?.item && currentRoute?.kind === "mode" && currentRoute.screen === "ticker-search"
      && !listState.results.includes(options.item)) return;
    // Enter opens exactly the highlighted row. The typed command runs as typed
    // only while no listing for it is highlighted: before its search answers
    // (`DES HFC` then opens the listing `quote HFC` reads), or while the rows
    // on screen are an earlier query's.
    const highlighted = listState.results[listState.selectedIdx];
    const { selected, typed, listingHighlighted, wait } = !options?.item && !currentRoute
      ? rootEnterSelection({
        query: rootQueryRef.current,
        renderedQuery: rootQuery,
        intent: rootShortcutIntent,
        highlighted,
        navigated: rootSelectionNavigatedRef.current,
        searchPending,
        resolveTyped: resolveImmediateRootSelection,
      })
      : { selected: options?.item ?? highlighted, typed: false, listingHighlighted: false, wait: false };
    if (!selected) {
      if (wait) {
        pendingEnterRef.current = { query: rootQueryRef.current, secondary: options?.secondary === true };
      }
      return;
    }
    if (selected.disabled) return;

    // Opened from an add row: a venue picked from the colon list joins that
    // collection. Any other text or screen runs as usual.
    const addListing = stateRef.current.commandBarLaunchRequest;
    if (
      !options?.secondary
      && addListing?.kind === "add-listing"
      && !currentRoute
      && typedListingChoice(rootQueryRef.current)
      && (selected.kind === "ticker" || selected.kind === "search")
      && selected.resolveTicker
    ) {
      const launch = addListing;
      void (async () => {
        try {
          const ticker = await selected.resolveTicker!();
          await executeCollectionCommand(
            launch.collectionKind === "watchlist" ? "add-watchlist" : "add-portfolio",
            ticker.metadata.ticker,
            launch.collectionId,
            ticker,
            true,
          );
        } catch (error) {
          pluginRegistry.notify({
            type: "error",
            body: error instanceof Error ? error.message : t("Could not add the selected listing."),
          });
        }
      })();
      return;
    }

    const run = () => {
      if (options?.secondary && selected.secondaryAction) {
        void selected.secondaryAction();
        return;
      }

      if (currentRoute?.kind === "picker") {
        activatePickerSelectionAction({
          closeAll,
          collectionWorkflowActions,
          executeCollectionCommand,
          layout: stateConfigLayout,
          openInlineConfirm,
          persistLayoutChange,
          pluginRegistry,
          route: currentRoute,
          selectedId: selected.id,
          setBaseCurrency: (code) => applyBaseCurrency({
            dispatch,
            getState: () => stateRef.current,
            notify: (body, notice) => { pluginRegistry.notify({ body, ...notice }); },
            persistConfig,
            typed: code,
          }),
        });
        return;
      }

      void selected.action();
    };
    if (currentRoute || !runRootRow) {
      run();
      return;
    }
    // Read before the row runs, which can rewrite the query.
    const query = rootQueryRef.current;
    runRootRow({
      item: selected,
      query,
      rank: typed ? 0 : Math.max(0, listState.results.indexOf(selected)),
      // A listing row stays a ticker choice; a submitted command is the shortcut itself.
      isShortcut: () => !listingHighlighted && (typed || resolveImmediateRootSelection(query)?.id === selected.id),
    }, run);
  }, [
    addRequestOutran,
    closeAll,
    collectionWorkflowActions,
    currentRoute,
    dispatch,
    executeCollectionCommand,
    openInlineConfirm,
    persistConfig,
    persistLayoutChange,
    pluginRegistry,
    resolveImmediateRootSelection,
    rootQuery,
    rootQueryRef,
    rootSelectionNavigatedRef,
    rootShortcutIntent,
    runRootRow,
    searchPending,
    stateConfigLayout,
    stateRef,
    visibleListStateRef,
  ]);

  useEffect(() => {
    const pending = pendingEnterRef.current;
    if (!pending) return;
    if (currentRoute || commandBarPromptBlurred() || rootQueryRef.current !== pending.query || rootSelectionNavigatedRef.current) {
      pendingEnterRef.current = null;
      return;
    }
    const listState = visibleListStateRef.current;
    if (!listState?.results.some(isDefaultSelectable)) {
      // Still searching: the answer may bring a row. Answered with none: there is nothing to run.
      if (!searchPending) pendingEnterRef.current = null;
      return;
    }
    // New rows are drawn with the previous highlight, the index of another row, and get their own in the next render.
    const rows = [rootQuery, ...listState.results.map((item) => item.id + (isDefaultSelectable(item) ? "" : " -"))].join("\n");
    if (pending.rows !== rows) {
      pending.rows = rows;
      drawAgain();
      return;
    }
    if (!listState.results[listState.selectedIdx]) return;
    pendingEnterRef.current = null;
    activateListSelection({ secondary: pending.secondary });
  }, [
    activateListSelection,
    currentRoute,
    drawnAgain,
    rootQuery,
    rootQueryRef,
    rootSelectedIdx,
    rootSelectionNavigatedRef,
    searchPending,
    visibleListStateRef,
  ]);

  return {
    acceptRootShortcutTab,
    acceptSelectedShortcutTab,
    activateListSelection,
    runRootQuery,
    setActiveListQuery,
    typedTickerRow,
  };
}
