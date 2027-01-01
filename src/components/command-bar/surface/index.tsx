import { useTargetNotice } from "../routes/ticker-search/notice";
import { useCallback, useEffect, useMemo, useRef } from "react";
import type { DataProvider } from "../../../types/data-provider";
import type { AppTickerRepositoryPort } from "../../../core/app-service-ports";
import type { PluginRegistry } from "../../../plugins/registry";
import type { LayoutBounds } from "../../../layout/pane-manager";
import { usePlanAccess } from "../../../api-client/plan-access";
import { useRendererHost } from "../../../ui/host";
import { buildAssistCommandInventory } from "../assist/inventory";
import { useCommandBarAssist } from "../assist/runtime";
import { shouldAutoAskAssist, type AssistRowHandlers } from "../assist/model";
import { automationActive, usageTelemetryAllowed } from "../../../telemetry/usage-counts";

/** Command-bar prefix of the assistant pane. */
const ASKG_SHORTCUT_PREFIX = "ASKG";
import {
  getAvailableCommandBarSearchProviders,
  useCommandBarSearchProviders,
} from "../routes/root/search-providers";
import { useRouteListState } from "../routing/list-state";
import { useHeaderMarketPicker } from "../routes/header-market";
import { useCommandBarRootRuntime } from "../routes/root/runtime";
import { useRootPickPrefetch } from "../routes/root/pick-prefetch";
import { createQuickLookTickerCandidates } from "../routes/ticker-search/results";
import { useCommandSearchReport } from "../routes/root/search-report";
import { getChosenThemeId, useAppStateRef } from "../../../state/app/context";
import { t } from "../../../i18n";
import { useAppLanguage } from "../../../i18n/react";
import { pickTheme, themes } from "../../../theme/themes";
import { typedListingChoice } from "../routes/root/ticker-first";
import { parseExplicitVenueQuery } from "../../../tickers/search";
import { savedListingKey } from "../../../tickers/saved-listing";
import { commandPromptTicker } from "../../../layout/selected-ticker";
import { leadingShortcutCode, parseRootShortcutIntent } from "../routes/root/shortcuts";
import { chineseWritePhrase, isPriceAction, parseChineseReadOnlyRequest, useChineseRequest, type ChineseReadOnlyActionId } from "../routes/root/chinese-request";
import type { ChineseReadOnlyActionTemplate } from "../routes/root/chinese-request-items";
import { namedAddCandidates } from "../routes/root/chinese-write-items";
import { useRootPluginInstallItem } from "../routes/root/plugin-install";
import { useRootPluginTurnOnItem } from "../routes/root/plugin-turn-on";
import { useCommandBarThemePreview } from "../theme-preview";
import { matchThemeOptions, themeSteps } from "../theme-options";
import { CommandBarPanel } from "../panel";
import { useCommandBarNavigationState } from "../routing/navigation-state";
import { useCommandBarSelectionRuntime } from "../selection-runtime";
import { useCommandBarPanelRuntime } from "../panel/runtime";
import { useCommandBarRouteEffects } from "../routing/effects";
import { useCommandBarEnvironment } from "./environment";
import { useCommandBarActionRuntime } from "../action-runtime";
import { requestKeybindingCapture } from "../../../app/keybindings";
import { resolveTickerRetargetPane } from "../../../layout/ticker-retarget";
import { resolveTickerEnterTarget } from "../pane-actions";
import { resolveSelectionKeyHints } from "../selection-hint";
import { findPaneInstance } from "../../../types/config";
import { getBasePaneDisplayTitle } from "../../layout/pane/title";
import { isDialogOpen } from "../../../ui/dialog-stack";
import { logFailure } from "../../../utils/log-failure";

interface CommandBarProps {
  dataProvider: DataProvider;
  tickerRepository: AppTickerRepositoryPort;
  pluginRegistry: PluginRegistry;
  quitApp: () => void;
  onCheckForUpdates?: () => void | Promise<void>;
  /** Settings' Run Setup Again; without it (the browser, or setup already showing) the command is left out. */
  onRunSetupAgain?: () => Promise<void>;
  onNativeOccluderChange?: (rect: LayoutBounds | null) => void;
}

export function CommandBar({
  dataProvider,
  tickerRepository,
  pluginRegistry,
  quitApp,
  onCheckForUpdates,
  onRunSetupAgain,
  onNativeOccluderChange,
}: CommandBarProps) {
  const language = useAppLanguage();
  const env = useCommandBarEnvironment();
  const {
    activeCollectionId,
    activeTickerSymbol,
    availableCommands: allAvailableCommands,
    dispatch,
    getCommittedThemeId,
    persistConfig,
    state,
    stateRef,
    themePickerRef,
    visibleListStateRef,
  } = env;
  const rendererHost = useRendererHost();
  const canExit = rendererHost.canExit !== false;
  const planAccess = usePlanAccess();
  // Only the web app on a computer whose desktop app opens links (a Mac) can hand one to it, and only an account has one to continue in.
  const handsOffToDesktopApp = !!rendererHost.openInDesktopApp && planAccess.signedIn;
  // Without an updater (the web terminal) neither checking nor a channel means anything.
  const availableCommands = useMemo(() => allAvailableCommands.filter((command) => {
    if (command.id === "check-for-updates" || command.id === "release-channel") return !!onCheckForUpdates;
    if (command.id === "run-setup-again") return !!onRunSetupAgain;
    // A browser tab is closed by the browser; the page cannot quit.
    if (command.id === "quit") return canExit;
    if (command.id === "open-in-desktop-app") return handsOffToDesktopApp;
    return true;
  }), [allAvailableCommands, canExit, handsOffToDesktopApp, onCheckForUpdates, onRunSetupAgain]);
  const {
    applyThemePreview,
    clearThemePreview,
    commitTheme,
    matchSystemTheme,
    restoreThemePreview,
    rootThemeBaseIdRef,
  } = useCommandBarThemePreview({
    dispatch,
    getCommittedThemeId,
    themePickerRef,
  });
  const nav = useCommandBarNavigationState({
    availableCommands,
    dispatch,
    initialQuery: state.commandBarQuery,
    restoreThemePreview,
  });
  const {
    closeAll,
    currentRoute,
    currentRouteRef,
    isAutomationQuery,
    lastMainBrowseRef,
    openingQuery,
    rootHoveredIdx,
    rootModeInfo,
    rootQuery,
    rootQueryRef,
    rootSelectedIdx,
    setRootQuery,
  } = nav;

  // Searches follow the Usage setting, both what the AI may keep and the report.
  const liveStateRef = useAppStateRef();
  const searchLoggingAllowed = useCallback(() => usageTelemetryAllowed(liveStateRef.current.config), [liveStateRef]);
  // Filled in below, once the assist runtime has run.
  const searchIdForRef = useRef<(query: string) => string | undefined>(() => undefined);
  const searchIdFor = useCallback((query: string) => searchIdForRef.current(query), []);
  const {
    choose: chooseSearchResult,
    dismiss: dismissSearchReport,
    finish: finishSearchReport,
    runRootRow,
    settle: settleSearchReport,
  } = useCommandSearchReport({
    currentRouteRef,
    isAutomationQuery,
    isEnabled: searchLoggingAllowed,
    openingQuery,
    rootQueryRef,
    routeOpen: currentRoute !== null,
    searchIdFor,
  });
  // Every close that follows something running goes through here, so the search report sends what ran rather than a dismissal.
  const closeAfterRun = useCallback((options?: { revertThemePreview?: boolean }) => {
    finishSearchReport();
    closeAll(options);
  }, [closeAll, finishSearchReport]);
  // A click outside the bar, read before closing clears the route it was on.
  const dismissOverlay = useCallback(() => {
    dismissSearchReport();
    closeAll();
  }, [closeAll, dismissSearchReport]);

  const actions = useCommandBarActionRuntime({
    env,
    nav,
    closeAll: closeAfterRun,
    dataProvider,
    onCheckForUpdates,
    onRunSetupAgain,
    pluginRegistry,
    quitApp,
    rootThemeBaseIdRef,
    tickerRepository,
  });
  const {
    adaptTickerSearchRouteResult,
    buildLayoutItems,
    createPluginCommandItem,
    getAvailablePaneShortcutTemplates,
    getAvailablePaneTemplates,
    getAvailablePluginCommands,
    mapTickerSearchCandidateToResultItem,
    openInlineConfirm,
  } = actions;

  const getTickerSearchTickers = useCallback(() => stateRef.current.tickers, []);
  const hasPaneSettings = useCallback((paneId: string) => pluginRegistry.hasPaneSettings(paneId), [pluginRegistry]);
  const buildRecentTickerItem = useCallback((symbol: string) => {
    // A restored pane's key can spell a saved listing its own way (600519:XSHG for 600519:SSE).
    const ticker = state.tickers.get(savedListingKey(state.tickers, symbol));
    if (!ticker) return null;
    const candidate = createQuickLookTickerCandidates([ticker])[0];
    return candidate ? mapTickerSearchCandidateToResultItem(candidate) : null;
  }, [mapTickerSearchCandidateToResultItem, state.tickers]);
  const getRecentPaneTemplate = useCallback(
    (id: string, arg?: string) => getAvailablePaneTemplates(arg ? { arg } : undefined, { includePromptableTickerTemplates: true })
      .find((template) => template.id === id),
    [getAvailablePaneTemplates],
  );

  const promptTickerSymbol = commandPromptTicker(state)?.symbol ?? null;
  const rootShortcutIntent = useMemo(() => {
    const shortcut = parseRootShortcutIntent({
      query: rootQuery,
      commands: availableCommands,
      pluginCommands: getAvailablePluginCommands(),
      paneTemplates: getAvailablePaneShortcutTemplates(rootQuery),
      templateOwner: (id) => pluginRegistry.getPaneTemplatePluginId(id),
      activeTicker: activeTickerSymbol,
      promptTicker: promptTickerSymbol,
    });
    // Resolve a Chinese security before dispatching a leading GP or HP code.
    if (language === "zh-CN" && shortcut.kind !== "none" && isPriceAction(shortcut.prefix)
      && parseChineseReadOnlyRequest(rootQuery)?.action === shortcut.prefix) return { kind: "none" } as const;
    return shortcut;
  }, [activeTickerSymbol, availableCommands, getAvailablePaneShortcutTemplates, getAvailablePluginCommands, language, pluginRegistry, promptTickerSymbol, rootQuery]);
  const writePhrase = language === "zh-CN" && !currentRoute && rootShortcutIntent.kind === "none"
    ? chineseWritePhrase(rootQuery) : null;
  const chineseRequest = useChineseRequest({
    query: rootQuery,
    enabled: !currentRoute && rootShortcutIntent.kind === "none",
    dataProvider,
    language,
  });
  const getReadOnlyActionTemplate = useCallback((action: ChineseReadOnlyActionId): ChineseReadOnlyActionTemplate | null => {
    for (const template of pluginRegistry.paneTemplates.values()) {
      if (template.shortcut?.prefix?.toUpperCase() !== action) continue;
      if (isPriceAction(action) && pluginRegistry.getPaneTemplatePluginId(template.id) !== "ticker-core") continue;
      if (pluginRegistry.getDisabledPaneTemplateOwner(template.id, state.config.disabledPlugins)) continue;
      return { template, instruments: pluginRegistry.panes.get(template.paneId)?.instruments };
    }
    return null;
  }, [pluginRegistry, state.config.disabledPlugins]);
  // Every code of an enabled plugin, whether or not it can open here, so text
  // it leads is never answered with only the sign-up offer.
  const leadingCode = useMemo(() => {
    if (rootShortcutIntent.kind !== "none") return null;
    const disabled = new Set(state.config.disabledPlugins ?? []);
    return leadingShortcutCode({
      query: rootQuery,
      commands: availableCommands,
      pluginCommands: getAvailablePluginCommands(),
      paneTemplates: [...pluginRegistry.paneTemplates.values()].filter((template) => {
        const pluginId = pluginRegistry.getPaneTemplatePluginId(template.id);
        return !pluginId || !disabled.has(pluginId);
      }),
    });
  }, [availableCommands, getAvailablePluginCommands, pluginRegistry, rootQuery, rootShortcutIntent.kind, state.config.disabledPlugins]);
  const listingChoice = !currentRoute && rootShortcutIntent.kind === "none"
    ? typedListingChoice(rootQuery)
    : null;
  const explicitVenue = !currentRoute && rootShortcutIntent.kind === "none"
    ? parseExplicitVenueQuery(rootQuery)
    : null;

  // Runs the typed text again once a plugin installed from the bar is in, the way a key bound to it would.
  const rerunQuery = useCallback((query: string) => {
    if (isDialogOpen()) return;
    dispatch({ type: "SET_COMMAND_BAR", open: true, query, launch: { kind: "run-query", query } });
  }, [dispatch]);
  const closeBar = useCallback(() => closeAfterRun({ revertThemePreview: false }), [closeAfterRun]);
  // A code whose plugin is switched off offers to turn it on. The install row
  // never offers a code the app has, so the two never compete.
  const pluginTurnOnItem = useRootPluginTurnOnItem({
    enabled: !currentRoute && rootShortcutIntent.kind === "none",
    query: rootQuery,
    pluginRegistry,
    disabledPlugins: state.config.disabledPlugins,
    rerunQuery,
  });
  const pluginInstallItem = useRootPluginInstallItem({
    enabled: !currentRoute && rootShortcutIntent.kind === "none",
    query: rootQuery,
    commands: allAvailableCommands,
    pluginRegistry,
    openInlineConfirm,
    rerunQuery,
    closeBar,
  });

  const buildAssistInventory = useCallback(() => buildAssistCommandInventory({
    commands: availableCommands,
    pluginCommands: getAvailablePluginCommands(),
    paneTemplates: getAvailablePaneTemplates(undefined, { includePromptableTickerTemplates: true }),
  }), [availableCommands, getAvailablePaneTemplates, getAvailablePluginCommands]);
  // Only the root list asks on its own, and only for text the prefix parser
  // could not claim — otherwise the user is mid-command, not mid-question.
  const assistAutoAsk = !currentRoute
    && !listingChoice
    && !explicitVenue
    && !chineseRequest.active
    && writePhrase !== rootQuery.trim()
    && planAccess.emailVerified
    && shouldAutoAskAssist({ query: rootQuery, hasShortcutIntent: rootShortcutIntent.kind !== "none" });
  // The server keeps a question unless told not to, so the answer always
  // goes out: false with the Usage setting off or for text remote control typed.
  const logSearches = useCallback((query: string) => (
    searchLoggingAllowed() && !automationActive() && !isAutomationQuery(query)
  ), [isAutomationQuery, searchLoggingAllowed]);
  const { assistActive, assistState: assistAnswer, askAssist, resetAssist, searchIdFor: assistSearchIdFor } = useCommandBarAssist({
    autoAsk: assistAutoAsk,
    getInventory: buildAssistInventory,
    logSearches,
    rootQuery,
  });
  searchIdForRef.current = assistSearchIdFor;
  const assistState = useMemo(() => writePhrase && assistAnswer.status === "answered"
    ? { ...assistAnswer, candidates: namedAddCandidates(assistAnswer.candidates) }
    : assistAnswer, [assistAnswer, writePhrase]);
  // Filled in below once the selection runtime exists, so an AI candidate runs
  // through the very same submit path as text the user typed.
  const runRootQueryRef = useRef<
    ((query: string, options?: { fallbackPrefix?: string }) => boolean) | null
  >(null);
  /** Query whose answer the user is already waiting on, set by activating the "Thinking…" row. */
  const assistPendingRunRef = useRef<string | null>(null);
  const askAssistNow = useCallback(() => {
    assistPendingRunRef.current = rootQueryRef.current.trim();
    askAssist();
  }, [askAssist, rootQueryRef]);
  useEffect(() => {
    const pendingQuery = assistPendingRunRef.current;
    if (!pendingQuery) return;
    // Still the very ask that was claimed; nothing to do until it answers.
    if (assistState.status === "loading" && assistState.query === pendingQuery) return;
    assistPendingRunRef.current = null;
    if (assistState.status !== "answered" || assistState.query !== pendingQuery) return;
    // Typing moved on, so the answer is no longer what the user is looking at.
    if (rootQueryRef.current.trim() !== pendingQuery) return;
    const candidate = assistState.candidates[0];
    if (!candidate) return;
    const run = () => {
      runRootQueryRef.current?.(
        candidate.input,
        candidate.prefix ? { fallbackPrefix: candidate.prefix } : undefined,
      );
    };
    // The claimed answer is the first AI row, which is what the user picked.
    const listState = visibleListStateRef.current;
    const rank = listState?.kind === "root"
      ? listState.results.findIndex((item) => item.searchChoice?.kind === "assist")
      : -1;
    const row = rank >= 0 ? listState?.results[rank] : undefined;
    if (row) runRootRow({ item: row, query: rootQueryRef.current, rank, isShortcut: () => false }, run);
    else run();
  }, [assistState, rootQueryRef, runRootRow, visibleListStateRef]);
  // The offer runs the step that turns the AI on: Sign Up, or for an account
  // whose email is not verified yet, sending the verification again.
  const startAssistSignUp = useCallback(() => {
    const commands = getAvailablePluginCommands();
    const command = commands.find((candidate) => candidate.id === "auth-signup")
      ?? commands.find((candidate) => candidate.id === "auth-resend-verification");
    if (command) {
      Promise.resolve(createPluginCommandItem(command).action())
        .catch(logFailure("command-bar.assist", "Start sign up from the AI offer failed"));
      return;
    }
    setRootQuery("Sign Up");
  }, [createPluginCommandItem, getAvailablePluginCommands, setRootQuery]);
  // The assistant pane ships with the cloud plugin, so the row only exists
  // while that pane template is registered.
  const askGloomTemplate = useMemo(() => (
    getAvailablePaneTemplates(undefined, { includePromptableTickerTemplates: true })
      .find((template) => template.shortcut?.prefix?.toUpperCase() === ASKG_SHORTCUT_PREFIX)
      ?? null
  ), [getAvailablePaneTemplates]);
  const assist = useMemo<AssistRowHandlers>(() => ({
    enabled: planAccess.emailVerified,
    auto: assistAutoAsk && assistActive,
    state: assistState,
    onAsk: askAssistNow,
    onSignUp: startAssistSignUp,
    onRunCandidate: (input: string, prefix?: string) => runRootQueryRef.current?.(
      input,
      prefix ? { fallbackPrefix: prefix } : undefined,
    ),
    // Runs through the same submit path as typing the shortcut by hand.
    ...(askGloomTemplate
      ? {
        onAskGloom: (question: string) => runRootQueryRef.current?.(
          `${ASKG_SHORTCUT_PREFIX} ${question}`,
          { fallbackPrefix: ASKG_SHORTCUT_PREFIX },
        ),
      }
      : {}),
  }), [askAssistNow, askGloomTemplate, assistActive, assistAutoAsk, assistState, planAccess.emailVerified, startAssistSignUp]);

  // The bar cannot capture a key while it owns the keyboard, so the request
  // goes to Help > Shortcuts, which captures once the bar is gone.
  const bindKey = useCallback((query: string) => {
    requestKeybindingCapture({ kind: "command", query });
    closeAfterRun({ revertThemePreview: false });
    pluginRegistry.showPane("help");
  }, [closeAfterRun, pluginRegistry]);

  const searchProviders = useMemo(
    () => getAvailableCommandBarSearchProviders(pluginRegistry, state.config.disabledPlugins),
    [pluginRegistry, state.config.disabledPlugins],
  );
  const searchProviderContext = useMemo(() => ({
    activeTicker: activeTickerSymbol,
    activeCollectionId,
  }), [activeCollectionId, activeTickerSymbol]);
  const closeAfterProviderResult = useCallback(() => {
    closeAfterRun({ revertThemePreview: false });
  }, [closeAfterRun]);
  const { providerResultItems, providerMatchItems, providerSearching } = useCommandBarSearchProviders({
    providers: searchProviders,
    query: rootQuery,
    // A colon or explicit venue query is a listing lookup, not a free-text corpus search.
    enabled: !currentRoute && !listingChoice && !explicitVenue && !chineseRequest.active,
    // A resolved prefix means the user is running a command, so free-text
    // providers neither ask the network nor add rows, unless they asked to
    // answer after that code.
    claimedShortcut: rootShortcutIntent.kind === "none" ? null : rootShortcutIntent.prefix,
    context: searchProviderContext,
    onExecuted: closeAfterProviderResult,
  });
  const providerCategoryPriorities = useMemo(
    () => new Map(searchProviders.map((provider) => [provider.category, provider.priority ?? 0])),
    [searchProviders],
  );

  const {
    activeMatch,
    orderedRootResults,
    fundBack,
    rootCategoryPriorities,
    rootGhostSuffix,
    rootResultsCurrent,
    rootSearching,
    rootSectionOrder,
    rootShortcutFeedback,
    tickerSearchPending,
    tickerSearchResults,
  } = useCommandBarRootRuntime({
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
    getTickers: getTickerSearchTickers,
    hasPaneSettings,
    leadingShortcutCode: leadingCode,
    pluginInstallItem: pluginTurnOnItem ?? pluginInstallItem,
    providerCategoryPriorities,
    providerMatchItems,
    providerResultItems,
    providerSearching,
    rootShortcutIntent,
    chineseRequest,
    writePhrase,
    getReadOnlyActionTemplate,
  });
  // The row plain Enter runs: the best match while the list is untouched. Not
  // the stand-in rows shown while the search for the typed query is out.
  useRootPickPrefetch(currentRoute || !rootResultsCurrent ? null : orderedRootResults[rootSelectedIdx]);
  const themePickerActive = !currentRoute && activeMatch?.command.id === "theme";
  const themePickerFilter = themePickerActive ? activeMatch.arg : "";
  // A theme picked from the root ("TH dracula", Enter) is the typed shortcut
  // running, so the visit reports it as it closes.
  const commitRootTheme = useCallback((themeId: string) => {
    if (!currentRouteRef.current) {
      const rank = themeSteps(matchThemeOptions(themePickerFilter)).indexOf(themeId);
      chooseSearchResult(rootQueryRef.current, {
        kind: "shortcut",
        label: themes[themeId]?.name ?? themeId,
        input: rootQueryRef.current.trim(),
        rank: Math.max(0, rank),
        category: "Themes",
        fromAssist: false,
      });
    }
    const { config, systemAppearance } = stateRef.current;
    commitTheme(themeId);
    if (config.systemThemes && !pickTheme(config, themeId, systemAppearance).systemThemes) {
      pluginRegistry.notify({ body: t("No longer matching the system"), type: "info" });
    }
  }, [chooseSearchResult, commitTheme, currentRouteRef, pluginRegistry, rootQueryRef, stateRef, themePickerFilter]);

  const {
    acceptRootShortcutTab,
    acceptSelectedShortcutTab,
    activateListSelection,
    runRootQuery,
    setActiveListQuery,
    typedTickerRow,
  } = useCommandBarSelectionRuntime({
    env,
    nav,
    actions,
    availableCommands,
    clearThemePreview,
    closeAll: closeAfterRun,
    pluginRegistry,
    promptTickerSymbol,
    rootShortcutIntent,
    rootThemeBaseIdRef,
    runRootRow,
    searchPending: rootSearching || !rootResultsCurrent,
  });
  runRootQueryRef.current = runRootQuery;

  // A key bound to command bar text opens the bar with a run-query launch:
  // the text is submitted exactly as if typed and entered, once per request,
  // and text the parser cannot run stays in the input. What a key runs is not
  // a search, so the visit ends with no report.
  const processedRunQuerySequenceRef = useRef<number | null>(null);
  useEffect(() => {
    const launch = state.commandBarLaunchRequest;
    if (!launch || launch.kind !== "run-query" || !state.commandBarOpen) return;
    if (processedRunQuerySequenceRef.current === launch.sequence) return;
    processedRunQuerySequenceRef.current = launch.sequence;
    if (runRootQuery(launch.query)) settleSearchReport();
  }, [runRootQuery, settleSearchReport, state.commandBarLaunchRequest, state.commandBarOpen]);

  const getLiveState = useCallback(() => stateRef.current, [stateRef]);
  const notifyFromPicker = useCallback((body: string, options?: { type?: "info" | "success" | "error" }) => {
    pluginRegistry.notify({ body, ...options });
  }, [pluginRegistry]);
  const { adaptHeaderMarketResult, headerMarketItems } = useHeaderMarketPicker({
    closeAll: closeAfterRun,
    dispatch,
    getState: getLiveState,
    notify: notifyFromPicker,
    persistConfig,
  });
  const paneTemplateLabel = useCallback((templateId: string) => pluginRegistry.paneTemplates.get(templateId)?.label ?? null, [pluginRegistry]);
  const listState = useRouteListState({
    activeMatch,
    adaptHeaderMarketResult,
    adaptTickerSearchRouteResult,
    headerMarketItems,
    buildLayoutItems,
    currentRoute,
    orderedRootResults,
    paneTemplateLabel,
    rootCategoryPriorities,
    rootHoveredIdx,
    rootModeKind: rootModeInfo.kind,
    rootQuery,
    rootSectionOrder,
    rootSearching,
    rootSelectedIdx,
    tickerSearchPending,
    tickerSearchResults,
  });
  const routeListState = useTargetNotice(listState, nav, language);
  useCommandBarRouteEffects({
    clearThemePreview,
    committedThemeId: getChosenThemeId(state),
    currentRoute,
    lastMainBrowseRef,
    rootModeKind: rootModeInfo.kind,
    rootQuery,
    rootSelectedIdx,
    rootThemeBaseIdRef,
  });

  const panelProps = useCommandBarPanelRuntime({
    env,
    nav: fundBack ? { ...nav, dismissCommandBar: fundBack } : nav,
    acceptRootShortcutTab,
    acceptSelectedShortcutTab,
    activateListSelection,
    applyThemePreview,
    matchSystemTheme,
    closeAll: closeAfterRun,
    commitTheme: commitRootTheme,
    dismissOverlay,
    onNativeOccluderChange,
    resetAssist,
    rootGhostSuffix,
    rootShortcutFeedback: fundBack ? `${env.nativePaneChrome ? "‹" : "\u2190"} ${t("Back")}` : rootShortcutFeedback,
    routeListState,
    setActiveListQuery,
    themePickerActive,
    themePickerFilter,
  });

  // Plain ticker search changes the focused pane's ticker when it shows one; DES's own search opens DES.
  const tickerSearchTarget = useMemo(() => {
    if (currentRoute?.kind !== "mode" || currentRoute.screen !== "ticker-search" || currentRoute.payload?.action) return null;
    const layout = state.config.layout;
    if (!resolveTickerRetargetPane(layout, state.focusedPaneId, pluginRegistry.panes)) return null;
    const focused = findPaneInstance(layout, state.focusedPaneId!);
    const paneDef = focused ? pluginRegistry.panes.get(focused.paneId) : undefined;
    return focused && paneDef ? getBasePaneDisplayTitle(state, focused, paneDef, pluginRegistry.panes) : null;
  }, [currentRoute, pluginRegistry.panes, state]);
  const runSecondary = useCallback(() => activateListSelection({ secondary: true }), [activateListSelection]);

  // Where Enter and Shift+Enter open the selected row in different places, the
  // prompt says so. Plain ticker search says it in its own chrome row
  // (tickerSearchTarget), and Enter on an add row's listing adds it instead.
  const { visibleListState } = panelProps;
  const addingListing = !currentRoute && state.commandBarLaunchRequest?.kind === "add-listing" && !!typedListingChoice(rootQuery);
  const plainTickerSearch = currentRoute?.kind === "mode" && currentRoute.screen === "ticker-search" && !currentRoute.payload?.action;
  const enterChangesFocusedPane = !!resolveTickerEnterTarget(state.config.layout, state.focusedPaneId, pluginRegistry.panes, "des");
  // Nothing is highlighted while DES's search is out, and Enter runs the ticker typed.
  const selectedRow = visibleListState?.results[visibleListState.selectedIdx]
    ?? (visibleListState?.kind === "root" ? typedTickerRow : null);
  const selectionKeyHints = selectedRow?.lookup || selectedRow?.id.startsWith("pane-template:") || themePickerActive || addingListing || plainTickerSearch
    ? null
    : resolveSelectionKeyHints(selectedRow, enterChangesFocusedPane);

  return (
    <CommandBarPanel
      {...panelProps}
      onRunShortcut={fundBack ?? panelProps.onRunShortcut}
      tickerSearchTarget={tickerSearchTarget}
      onRunSecondary={runSecondary}
      selectionKeyHints={selectionKeyHints}
    />
  );
}
