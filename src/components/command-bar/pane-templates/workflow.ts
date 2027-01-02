import type { SearchTarget } from "../routes/ticker-search/target";
import { useCallback } from "react";
import type { ExpectedListing } from "../../../tickers/open-target";
import type { TickerRecord } from "../../../types/ticker";
import type {
  PaneTemplateCreateOptions,
  PaneTemplateDef,
} from "../../../types/plugin";
import { normalizeTickerInput } from "../../../tickers/search";
import { savedListingKey } from "../../../tickers/saved-listing";
import { sharedTickerKey } from "../../../tickers/selection";
import { commandPromptTicker } from "../../../layout/selected-ticker";
import { debugLog } from "../../../utils/debug-log";
import { logFailure } from "../../../utils/log-failure";
import {
  isCollectionCommand,
  type CollectionCommandId,
} from "../helpers";
import type { ResultItem } from "../list/model";
import {
  buildNonShortcutPaneTemplateItems,
  buildPaneShortcutItems,
  buildPaneTemplateContext,
  buildPaneTemplateItem,
  getAvailablePaneShortcutTemplatesForQuery,
  getAvailablePaneTemplatesForState,
  getPaneTemplateDisplayLabel,
  needsMoreThanFocusedTicker,
  paneTemplateArgError,
  recentPaneTemplateArg,
} from "./items";
import type { FormModalRequest } from "../../form-modal";
import type { CommandBarEnvironment } from "../surface/environment";
import {
  resolveTickerInput,
  prepareTickerListInput,
  type SharedWorkflowDeps,
} from "../workflow/ops";
import { findPopulatedWatchlist } from "../workflow/tickers";
import type { PluginRegistry } from "../../../plugins/registry";
import type { HostPaneTemplateCreateOptions } from "../../../plugins/registry/host-actions";
import { isThirdPartyPlugin } from "../../../plugins/external-runtime";
import { PluginOffError, notifyPluginOff } from "../../../plugins/plugin-off";
import { shouldOpenPaneTemplateConfig } from "./workflow-route";
import { getLanguage } from "../../../i18n";
import { localizedUiError } from "../../../utils/ui-error-text";
import { commandWords } from "../commands/plugin/items";
import { zhOnlyTemplate, zhOnlyText } from "../../../i18n/scoped-display";

interface UseCommandBarPaneTemplateActionsOptions {
  env: CommandBarEnvironment;
  buildWorkflowDeps: () => SharedWorkflowDeps;
  closeAll: (options?: { revertThemePreview?: boolean }) => void;
  executeCollectionCommand: (
    commandId: CollectionCommandId,
    rawInput?: string,
    explicitTargetId?: string | null,
    selectedTicker?: TickerRecord,
  ) => void | Promise<void>;
  notify: (body: string, options?: { type?: "info" | "success" | "error" }) => void;
  openForm: (request: FormModalRequest) => void;
  openModeRoute: (screen: "ticker-search" | "layout", initialQuery?: string, payload?: Record<string, unknown>) => void;
  pluginRegistry: PluginRegistry;
}

const commandBarLog = debugLog.createLogger("command-bar");

/** The ticker in focus as a list takes it, by its saved listing: a bare VOD on LSE goes in with its venue, as VOD typed is the US line. */
function focusedListTicker(key: string | null, tickers: ReadonlyMap<string, TickerRecord>): string {
  if (!key) return "";
  const listed = sharedTickerKey(key, tickers);
  return savedListingKey(tickers, listed) === key ? listed : key;
}

export function useCommandBarPaneTemplateActions({
  env,
  buildWorkflowDeps,
  closeAll,
  executeCollectionCommand,
  notify,
  openForm,
  openModeRoute,
  pluginRegistry,
}: UseCommandBarPaneTemplateActionsOptions) {
  const { activeCollectionId, activeTickerSymbol, dispatch, state: { config, focusedPaneId } } = env;
  const getPaneTemplateContext = useCallback(() => buildPaneTemplateContext({
    activeCollectionId,
    activeTicker: activeTickerSymbol,
    config,
    focusedPaneId,
  }), [activeCollectionId, activeTickerSymbol, config, focusedPaneId]);

  const recordPaneTemplate = useCallback((template: PaneTemplateDef, arg?: string) => {
    const tickerArg = recentPaneTemplateArg(template, arg);
    dispatch({
      type: "RECORD_COMMAND",
      id: `pane-template:${template.id}`,
      label: getPaneTemplateDisplayLabel(template),
      ...(tickerArg ? { arg: tickerArg } : {}),
    });
  }, [dispatch]);

  const openPaneTemplateWorkflow = useCallback((template: PaneTemplateDef, options?: { arg?: string }) => {
    recordPaneTemplate(template, options?.arg);
    openForm({ kind: "pane-template", templateId: template.id, arg: options?.arg });
  }, [openForm, recordPaneTemplate]);

  const openPaneTemplateDirect = useCallback(async (
    template: PaneTemplateDef,
    createOptions?: HostPaneTemplateCreateOptions,
    nameCollisionHint?: string,
  ) => {
    recordPaneTemplate(template, createOptions?.arg);
    try {
      await pluginRegistry.createPaneFromTemplateAsync(template.id, createOptions);
      closeAll({ revertThemePreview: false });
      if (nameCollisionHint) notify(nameCollisionHint, { type: "info" });
    } catch (error) {
      if (error instanceof PluginOffError) {
        notifyPluginOff(pluginRegistry, error, () => { void openPaneTemplateDirect(template, createOptions, nameCollisionHint); });
        return;
      }
      if (error instanceof Error) {
        const chart = template.id === "chart-composer-pane"
          && pluginRegistry.getPaneTemplatePluginId(template.id) === "ticker-core";
        notify(chart ? localizedUiError(error.message) : error.message, { type: "error" });
        return;
      }
      const displayLabel = getPaneTemplateDisplayLabel(template);
      notify(zhOnlyTemplate("Could not create {name}.", {
        name: getLanguage() === "zh-CN" && isThirdPartyPlugin(pluginRegistry.getPaneTemplatePluginId(template.id))
          ? displayLabel
          : commandWords(displayLabel),
      }), { type: "error" });
    }
  }, [closeAll, notify, pluginRegistry, recordPaneTemplate]);

  const runPaneTemplateShortcut = useCallback(async (
    template: PaneTemplateDef,
    rawArg?: string,
    /** A word's preset options (`PDUFA`'s type), kept on every way the pane opens. */
    presetOptions?: PaneTemplateCreateOptions["preset"],
    forceNewPane = false,
    expectedListing?: ExpectedListing,
    searchTarget?: SearchTarget,
    isCurrent?: () => boolean,
    values?: PaneTemplateCreateOptions["values"],
  ) => {
    const trimmedArg = rawArg?.trim() || "";
    const preset = presetOptions && Object.keys(presetOptions).length > 0 ? { preset: presetOptions } : {};
    const argKind = template.shortcut?.argKind ?? template.shortcut?.argPlaceholder;
    // Required ticker panes use the instrument already in the command prompt
    // when nothing was typed. Optional panes stay unbound.
    const promptSymbol = template.shortcut?.argOptional
      ? null
      : commandPromptTicker(buildWorkflowDeps().getState())?.symbol ?? null;
    if (argKind === "ticker") {
      const target = forceNewPane ? { forceNewPane: true } : {};
      if (!trimmedArg && template.shortcut?.argOptional) {
        await openPaneTemplateDirect(template, preset.preset ? preset : undefined);
        return;
      }
      // A saved prompt key that names its venue (600519:SSE) opens its row as it is, whatever contracts it holds.
      if (!trimmedArg && promptSymbol?.includes(":") && template.id === "historical-prices-pane"
        && pluginRegistry.getPaneTemplatePluginId(template.id) === "ticker-core") {
        const ticker = buildWorkflowDeps().getState().tickers.get(promptSymbol);
        if (ticker) {
          await openPaneTemplateDirect(template, { ...target, ...preset, symbol: promptSymbol, ticker });
          return;
        }
      }
      const resolvedTicker = await resolveTickerInput(
        trimmedArg || undefined,
        promptSymbol ?? activeTickerSymbol,
        activeCollectionId,
        buildWorkflowDeps(),
        { preserveListingKey: true, includeNameCollisionHint: !!trimmedArg, expectedListing },
      );
      if (searchTarget && !isCurrent?.()) return;
      if (expectedListing) {
        if (!expectedListing.isCurrent()) return;
        if (!resolvedTicker) {
          notify(zhOnlyText("Could not verify listing") + " · " + trimmedArg, { type: "error" });
          return;
        }
      }
      if (!resolvedTicker) {
        // Typed alone with no active ticker: the pane's own view without one (INS's insider buying).
        if (!trimmedArg && template.shortcut?.openWithoutArg) {
          await openPaneTemplateDirect(template);
          return;
        }
        openModeRoute("ticker-search", trimmedArg, {
          action: "pane-template",
          templateId: template.id,
          ...(searchTarget ? { searchTarget } : {}),
          ...target,
          ...preset,
        });
        return;
      }
      await openPaneTemplateDirect(template, {
        ...target,
        arg: resolvedTicker.symbol,
        ...(values ? { values } : {}),
        symbol: resolvedTicker.symbol,
        ticker: resolvedTicker.ticker,
        ...(resolvedTicker.instrument !== undefined ? { instrument: resolvedTicker.instrument } : {}),
        ...(resolvedTicker.listing ? { listing: resolvedTicker.listing } : {}),
        ...preset,
      }, resolvedTicker.nameCollisionHint);
      return;
    }

    if (argKind === "ticker-list") {
      // A board with a list of its own (RRG's sectors) opens on it: no form to fill, and not the ticker in focus alone.
      if (!trimmedArg && template.shortcut?.argOptional && !template.shortcut.openWithoutArg) {
        await openPaneTemplateDirect(template, preset.preset || forceNewPane
          ? { ...preset, ...(forceNewPane ? { forceNewPane: true } : {}) }
          : undefined);
        return;
      }
      const trimmedList = trimmedArg || focusedListTicker(normalizeTickerInput(activeTickerSymbol, undefined), buildWorkflowDeps().getState().tickers);
      if (!trimmedList && template.shortcut?.openWithoutArg) {
        await openPaneTemplateDirect(template, preset.preset ? preset : undefined);
        return;
      }
      if (!trimmedList || (/[,，\n]\s*$/.test(trimmedList) && !findPopulatedWatchlist(trimmedList, buildWorkflowDeps().getState()))) {
        openPaneTemplateWorkflow(template, { arg: trimmedArg });
        return;
      }
      // A single inferred ticker cannot complete a comparison. Let the form collect
      // the next symbol before resolving or saving any of its listings. A function
      // that refuses no list (CORR) opens on its own symbols instead.
      if (!trimmedArg && needsMoreThanFocusedTicker(template)) {
        if (template.canCreate) openPaneTemplateWorkflow(template, { arg: `${trimmedList}, ` });
        else await openPaneTemplateDirect(template, { ...preset, symbols: [] });
        return;
      }
      try {
        // A watchlist's name reads as its symbols, at most the function's maximum, and the bar says so.
        const notes: string[] = [];
        const tickerList = await prepareTickerListInput(
          trimmedList,
          activeCollectionId,
          buildWorkflowDeps(),
          template.shortcut?.keepArgToken,
          {
            minimum: template.headless?.argument.minimum,
            maximum: template.headless?.argument.maximum,
            paneId: template.paneId,
            notes,
          },
        );
        const createOptions = {
          arg: trimmedList,
          symbols: tickerList.symbols,
          ...preset,
        };
        if (template.canCreate && !template.canCreate(getPaneTemplateContext(), createOptions)) {
          // The ticker in focus is a comparison's first: the form opens with it, ready for the next.
          openPaneTemplateWorkflow(template, { arg: trimmedArg || `${trimmedList}, ` });
          return;
        }
        if (notes.length > 0) notify(notes.join(" "), { type: "info" });
        await openPaneTemplateDirect(template, { ...createOptions, tickerList });
      } catch {
        openPaneTemplateWorkflow(template, { arg: trimmedArg });
      }
      return;
    }

    if (shouldOpenPaneTemplateConfig(template, trimmedArg)) {
      openPaneTemplateWorkflow(template, { arg: trimmedArg });
      return;
    }
    await openPaneTemplateDirect(
      template,
      trimmedArg || preset.preset || forceNewPane
        ? { ...(trimmedArg ? { arg: trimmedArg } : {}), ...preset, ...(forceNewPane ? { forceNewPane: true } : {}) }
        : undefined,
    );
  }, [
    activeCollectionId,
    activeTickerSymbol,
    buildWorkflowDeps,
    getPaneTemplateContext,
    notify,
    openModeRoute,
    openPaneTemplateDirect,
    openPaneTemplateWorkflow,
    pluginRegistry,
  ]);

  const adaptTickerSearchRouteResult = useCallback((
    item: ResultItem,
    routePayload: Record<string, unknown> | undefined,
  ): ResultItem => {
    const routeAction = String(routePayload?.action ?? "");
    if (!item.resolveTicker) return item;
    const withResolvedTicker = (run: (ticker: TickerRecord) => Promise<void>): ResultItem => ({
      ...item,
      secondaryAction: undefined,
      action: async () => {
        try {
          await run(await item.resolveTicker!());
        } catch (error) {
          notify(error instanceof Error ? error.message : zhOnlyText("Could not open the selected listing."), { type: "error" });
        }
      },
    });
    if (routeAction === "pane-template") {
      const template = pluginRegistry.paneTemplates.get(String(routePayload?.templateId ?? ""));
      if (!template) return item;
      const preset = routePayload?.preset && typeof routePayload.preset === "object"
        ? { preset: routePayload.preset as Record<string, string> } : {};
      return withResolvedTicker((ticker) => openPaneTemplateDirect(template, {
        arg: ticker.metadata.ticker, symbol: ticker.metadata.ticker, ticker,
        instrument: item.instrument, listing: item.listing, ...preset,
        ...(routePayload?.forceNewPane ? { forceNewPane: true } : {}),
      }, item.nameCollisionHint));
    }
    if (routeAction === "collection-command") {
      const commandId = String(routePayload?.commandId ?? "");
      if (!isCollectionCommand(commandId)) return item;
      return withResolvedTicker((ticker) => Promise.resolve(executeCollectionCommand(commandId, ticker.metadata.ticker, undefined, ticker)));
    }
    // Plain ticker search (the backtick, a pane header's ticker) changes the focused pane's ticker;
    // a search DES opened keeps opening DES.
    if (!routeAction && item.pickTicker) {
      const pick = item.pickTicker;
      return { ...item, action: () => pick("pane") };
    }
    return item;
  }, [executeCollectionCommand, notify, openPaneTemplateDirect, pluginRegistry.paneTemplates]);

  const getAvailablePaneTemplates = useCallback((
    options?: PaneTemplateCreateOptions,
    availability?: { includePromptableTickerTemplates?: boolean },
  ): PaneTemplateDef[] => {
    return getAvailablePaneTemplatesForState({
      context: getPaneTemplateContext(),
      createOptions: options,
      disabledPlugins: config.disabledPlugins || [],
      includePromptableTickerTemplates: availability?.includePromptableTickerTemplates,
      logError: (message, details) => commandBarLog.error(message, details),
      pluginRegistry,
    });
  }, [config.disabledPlugins, getPaneTemplateContext, pluginRegistry]);

  const getAvailablePaneShortcutTemplates = useCallback((query: string): PaneTemplateDef[] => {
    return getAvailablePaneShortcutTemplatesForQuery({
      context: getPaneTemplateContext(),
      disabledPlugins: config.disabledPlugins || [],
      logError: (message, details) => commandBarLog.error(message, details),
      pluginRegistry,
      query,
    });
  }, [config.disabledPlugins, getPaneTemplateContext, pluginRegistry]);

  const createPaneTemplateItem = useCallback((
    template: PaneTemplateDef,
    options?: {
      category?: string;
      createOptions?: PaneTemplateCreateOptions;
      showShortcut?: boolean;
      shortcutExecution?: boolean;
      expectedListing?: ExpectedListing;
      searchTarget?: SearchTarget;
      isCurrent?: () => boolean;
    },
  ): ResultItem => buildPaneTemplateItem({
    argError: paneTemplateArgError(template, options?.createOptions?.arg, getPaneTemplateContext()),
    category: options?.category,
    createOptions: options?.createOptions,
    openPaneTemplateDirect,
    openPaneTemplateWorkflow,
    pluginRegistry,
    runPaneTemplateShortcut: (pane, arg, preset, forceNewPane) => {
      runPaneTemplateShortcut(pane, arg, preset, forceNewPane || options?.createOptions?.forceNewPane,
        options?.expectedListing, options?.searchTarget, options?.isCurrent, options?.createOptions?.values)
        .catch(logFailure("command-bar", "Could not run pane template shortcut"));
    },
    shortcutExecution: options?.shortcutExecution,
    shouldOpenTemplateConfig: shouldOpenPaneTemplateConfig,
    showShortcut: options?.showShortcut,
    template,
  }), [
    getPaneTemplateContext,
    openPaneTemplateDirect,
    openPaneTemplateWorkflow,
    pluginRegistry,
    runPaneTemplateShortcut,
  ]);

  const paneShortcutItems = useCallback((options?: {
    filterQuery?: string;
    searchedQuery?: string;
    createOptions?: PaneTemplateCreateOptions;
    includePromptableTickerTemplates?: boolean;
  }): ResultItem[] => buildPaneShortcutItems({
    createItem: createPaneTemplateItem,
    createOptions: options?.createOptions,
    filterQuery: options?.filterQuery,
    searchedQuery: options?.searchedQuery,
    registry: pluginRegistry,
    templates: getAvailablePaneTemplates(options?.createOptions, {
      includePromptableTickerTemplates: options?.includePromptableTickerTemplates,
    }),
  }), [createPaneTemplateItem, getAvailablePaneTemplates, pluginRegistry]);

  const nonShortcutPaneTemplateItems = useCallback((filterQuery?: string): ResultItem[] => {
    return buildNonShortcutPaneTemplateItems({
      createItem: createPaneTemplateItem,
      filterQuery,
      templates: getAvailablePaneTemplates(),
    });
  }, [createPaneTemplateItem, getAvailablePaneTemplates]);

  return {
    adaptTickerSearchRouteResult,
    createPaneTemplateItem,
    getAvailablePaneShortcutTemplates,
    getAvailablePaneTemplates,
    nonShortcutPaneTemplateItems,
    openPaneTemplateWorkflow,
    paneShortcutItems,
  };
}
