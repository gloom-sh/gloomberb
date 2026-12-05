import { useCallback, useRef, type Dispatch } from "react";
import type { AppTickerRepositoryPort } from "../../core/app-service-ports";
import type { DataProvider } from "../../types/data-provider";
import {
  createPaneInstance,
  findPaneInstance,
  findPrimaryPaneInstance,
  resolveFollowBindingInstance,
  TICKER_RESEARCH_PANE_ID,
  type LayoutConfig,
  type PaneInstanceConfig,
} from "../../types/config";
import {
  addPaneFloating,
  addPaneToLayout,
} from "../../layout/pane-manager";
import { resolveTickerRetargetPane, retargetTickerPane } from "../../layout/ticker-retarget";
import type { PluginRegistry } from "../../plugins/registry";
import type { PaneDef, PinTickerOptions } from "../../types/plugin";
import { instrumentFromTicker } from "../../market-data/request-types";
import { resolveTickerForPane, type AppAction, type AppState } from "../../state/app/context";
import { recordFunctionOpen } from "../../telemetry/usage-counts";
import { resolveTickerOpenTarget, tickerOpenFailureMessage, type TickerOpenTarget } from "../../tickers/open-target";
import { offerTickerListings, publishTickerOpenTarget } from "../../app/pane-runtime/ticker-open-target";
import { AmbiguousTickerError } from "../../tickers/search";
import { errorMessage } from "../../utils/errors";
import { logFailure } from "../../utils/log-failure";

/** Points the portfolio pane the focus follows (or the main one) at a collection. */
export function showCollectionInPortfolioPane(
  state: AppState,
  dispatch: Dispatch<AppAction>,
  collectionId: string,
): void {
  const targetPaneId = resolveFollowBindingInstance(
    state.config.layout,
    state.focusedPaneId,
    (instance) => instance.paneId === "portfolio-list",
  )?.instanceId
    ?? findPrimaryPaneInstance(state.config.layout, "portfolio-list")?.instanceId
    ?? null;
  if (!targetPaneId) return;
  dispatch({ type: "UPDATE_PANE_STATE", paneId: targetPaneId, patch: { collectionId } });
}

/**
 * The pane a ticker's Enter changes in place, or null when Enter opens a pane instead (or goes to one
 * already open on the ticker).
 */
export function resolveTickerEnterTarget(
  layout: LayoutConfig,
  focusedPaneId: string | null,
  panes: ReadonlyMap<string, PaneDef>,
  how: "des" | "pane",
): PaneInstanceConfig | null {
  const retarget = how === "pane" ? resolveTickerRetargetPane(layout, focusedPaneId, panes) : null;
  if (retarget) return retarget;
  const focused = focusedPaneId ? findPaneInstance(layout, focusedPaneId) : null;
  return focused?.paneId === TICKER_RESEARCH_PANE_ID ? focused : null;
}

interface CommandBarPaneActionsOptions {
  dataProvider: DataProvider;
  dispatch: Dispatch<AppAction>;
  pluginRegistry: PluginRegistry;
  stateRef: { current: AppState };
  tickerRepository: AppTickerRepositoryPort;
}

export function useCommandBarPaneActions({
  dataProvider,
  dispatch,
  pluginRegistry,
  stateRef,
  tickerRepository,
}: CommandBarPaneActionsOptions) {
  const pendingRetargets = useRef(new Map<string, symbol>());
  const openFixedTickerPane = useCallback((symbol: string, options?: PinTickerOptions) => {
    pluginRegistry.pinTicker(symbol, {
      floating: true,
      paneType: TICKER_RESEARCH_PANE_ID,
      forceNewPane: options?.forceNewPane,
      instrument: options?.instrument,
      listing: options?.listing,
      tabId: options?.tabId,
      tabState: options?.tabState,
    });
  }, [pluginRegistry]);

  const persistLayoutChange = useCallback((nextLayout: LayoutConfig) => {
    pluginRegistry.updateLayout(nextLayout);
  }, [pluginRegistry]);

  /**
   * Pins `target` on the ticker; the focus stays on the pane it was on. `opening`: the command opened the
   * research pane on the ticker (DES), so a research pane moved to another ticker shows its first tab, or the
   * tab the command named, as one opened anew does; changing a pane's ticker keeps the tab it is on.
   */
  const retargetPane = useCallback(async (target: PaneInstanceConfig, symbol: string, options?: PinTickerOptions, opening = false) => {
    const request = Symbol();
    pendingRetargets.current.set(target.instanceId, request);
    const isPending = () => pendingRetargets.current.get(target.instanceId) === request;
    const focusedPaneId = stateRef.current.focusedPaneId;
    try {
      const { tickers } = stateRef.current;
      const saved = tickers.get(symbol) ?? await tickerRepository.loadTicker(symbol);
      const resolved: TickerOpenTarget | null = saved ? { symbol: saved.metadata.ticker, ticker: saved, created: false }
        : await resolveTickerOpenTarget({ query: symbol, tickers, dataProvider, tickerRepository,
          publicOnly: options?.instrument === null, exchange: options?.exchange });
      const currentState = stateRef.current;
      const currentPane = findPaneInstance(currentState.config.layout, target.instanceId);
      if (!isPending() || !currentPane || currentPane.binding !== target.binding) return;
      if (!resolved) throw new Error(tickerOpenFailureMessage(symbol));
      publishTickerOpenTarget(resolved, { tickers: currentState.tickers, dispatch, events: pluginRegistry.events });
      if (target.paneId === TICKER_RESEARCH_PANE_ID) recordFunctionOpen({ shortcut: "DES", externalPluginId: null });
      const instrument = options?.instrument !== undefined ? options.instrument
        : resolved.instrument !== undefined ? resolved.instrument : instrumentFromTicker(resolved.ticker)?.instrument;
      const previous = resolveTickerForPane(currentState, target.instanceId);
      persistLayoutChange(retargetTickerPane(currentState.config.layout, currentPane, resolved.symbol, {
        instrument,
        listing: options?.listing ?? resolved.listing,
        previous,
        paneDef: pluginRegistry.panes.get(target.paneId),
      }));
      if (target.paneId === TICKER_RESEARCH_PANE_ID && (options?.tabId || (opening && previous !== resolved.symbol))) {
        // No tab named: the pane's own first one (Overview), as a research pane opened on the ticker shows.
        dispatch({ type: "UPDATE_PANE_STATE", paneId: target.instanceId,
          patch: options?.tabId ? { ...options.tabState, activeTabId: options.tabId } : { activeTabId: undefined } });
      }
      if (currentState.focusedPaneId === focusedPaneId) dispatch({ type: "FOCUS_PANE", paneId: focusedPaneId ?? target.instanceId });
    } catch (error) {
      if (!isPending()) return;
      if (error instanceof AmbiguousTickerError) offerTickerListings(error, symbol, dispatch);
      else pluginRegistry.notify({ type: "error", body: errorMessage(error) });
    } finally {
      if (isPending()) pendingRetargets.current.delete(target.instanceId);
    }
  }, [dataProvider, dispatch, persistLayoutChange, pluginRegistry, stateRef, tickerRepository]);

  /**
   * DES and the command bar's ticker rows: a focused Ticker Research pane changes to the ticker,
   * and from any other pane a research pane opens on it.
   */
  const focusTicker = useCallback((symbol: string, options?: PinTickerOptions) => {
    const currentState = stateRef.current;
    const target = options?.forceNewPane
      ? null
      : resolveTickerEnterTarget(currentState.config.layout, currentState.focusedPaneId, pluginRegistry.panes, "des");
    if (target) retargetPane(target, symbol, options, true).catch(logFailure("command-bar", "Retarget ticker pane failed"));
    else openFixedTickerPane(symbol, options);
  }, [openFixedTickerPane, pluginRegistry.panes, retargetPane, stateRef]);

  /**
   * Ticker search's Enter (the backtick, or the ticker in a pane's header): the focused pane changes to
   * the ticker when it shows one, with the panes linked to it (the rule is `resolveTickerRetargetPane`).
   */
  const changePaneTicker = useCallback((symbol: string, options?: PinTickerOptions) => {
    const currentState = stateRef.current;
    const target = options?.forceNewPane
      ? null
      : resolveTickerEnterTarget(currentState.config.layout, currentState.focusedPaneId, pluginRegistry.panes, "pane");
    if (target) retargetPane(target, symbol, options).catch(logFailure("command-bar", "Retarget ticker pane failed"));
    else openFixedTickerPane(symbol, options);
  }, [openFixedTickerPane, pluginRegistry.panes, retargetPane, stateRef]);

  const duplicatePane = useCallback((paneId: string) => {
    const currentState = stateRef.current;
    const pane = findPaneInstance(currentState.config.layout, paneId);
    if (!pane) return;
    const paneDef = pluginRegistry.panes.get(pane.paneId);
    if (!paneDef) return;

    const duplicate = createPaneInstance(pane.paneId, {
      title: pane.title,
      binding: pane.binding,
      params: pane.params,
      settings: pane.settings,
    });

    const { width, height } = pluginRegistry.getTermSize();
    const nextLayout = currentState.config.layout.floating.some((entry) => entry.instanceId === paneId)
      ? addPaneFloating(currentState.config.layout, duplicate, width, height, paneDef, { focusedPaneId: paneId })
      : addPaneToLayout(currentState.config.layout, duplicate, { relativeTo: paneId, position: "right" });
    persistLayoutChange(nextLayout);
    dispatch({ type: "FOCUS_PANE", paneId: duplicate.instanceId });
  }, [dispatch, persistLayoutChange, pluginRegistry, stateRef]);

  return {
    changePaneTicker,
    duplicatePane,
    focusTicker,
    persistLayoutChange,
  };
}
