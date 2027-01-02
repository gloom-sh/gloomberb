import { useCallback, useRef } from "react";
import type { PluginRegistry } from "../../../plugins/registry";
import { useAppGetState } from "../../../state/app/context";
import { t } from "../../../i18n";
import type { TickerRecord } from "../../../types/ticker";
import { executeCollectionCommandAction } from "../commands/collection";
import type { CollectionCommandId } from "../helpers";
import {
  buildLayoutResultItems,
  buildWindowModeResultItems,
} from "../layout-items";
import type { ResultItem } from "../list/model";
import { buildPaneExportItems, buildPaneSettingResultItems } from "../pane-settings";
import type { CommandBarEnvironment } from "../surface/environment";
import type { CommandBarRoute } from "../workflow/types";
import type { OpenInlineConfirm } from "./confirm";
import type { QuickAddListing } from "../../../tickers/collection-listings";

interface UseCommandBarRouteActionsOptions {
  env: CommandBarEnvironment;
  navigation: Pick<import("./navigation-state").CommandBarNavigationState, "currentRouteRef" | "rootQueryRef" | "routeVisitRef">;
  buildSharedWorkflowDeps: Parameters<typeof executeCollectionCommandAction>[0]["buildWorkflowDeps"];
  closeAll: (options?: { revertThemePreview?: boolean }) => void;
  duplicatePane: (paneId: string) => void;
  notify: (body: string, options?: { type?: "info" | "success" | "error"; duration?: number }) => void;
  openAddToPortfolioWorkflow: (
    ticker: TickerRecord,
    preferredPortfolioId?: string | null,
    openedListing?: QuickAddListing,
  ) => void;
  openBuiltInWorkflow: (actionId: string) => void;
  openInlineConfirm: OpenInlineConfirm;
  openModeRoute: (screen: "ticker-search" | "layout", initialQuery?: string, payload?: Record<string, unknown>) => void;
  persistLayoutChange: (layout: CommandBarEnvironment["state"]["config"]["layout"]) => void;
  pluginRegistry: PluginRegistry;
  pushRoute: (route: CommandBarRoute) => void;
}

export function useCommandBarRouteActions({
  env,
  navigation: { currentRouteRef, rootQueryRef, routeVisitRef },
  buildSharedWorkflowDeps,
  closeAll,
  duplicatePane,
  notify,
  openAddToPortfolioWorkflow,
  openBuiltInWorkflow,
  openInlineConfirm,
  openModeRoute,
  persistLayoutChange,
  pluginRegistry,
  pushRoute,
}: UseCommandBarRouteActionsOptions) {
  const { activeCollectionId, activeFinancials, activeTickerData, activeTickerSymbol, dispatch, state } = env;
  const getState = useAppGetState();
  const buildWindowModeItems = useCallback((arg: string): ResultItem[] => buildWindowModeResultItems({
    arg,
    closeAll,
    focusedPaneId: state.focusedPaneId,
    pluginRegistry,
  }), [closeAll, pluginRegistry, state.focusedPaneId]);

  const buildLayoutItems = useCallback((
    query: string,
    options?: { confirmDangerousActions?: boolean },
  ): ResultItem[] => buildLayoutResultItems({
    closeAll,
    confirmDangerousActions: options?.confirmDangerousActions,
    dispatch,
    duplicatePane,
    getState,
    openBuiltInWorkflow,
    openInlineConfirm,
    persistLayoutChange,
    pluginRegistry,
    pushRoute,
    query,
    state,
  }), [
    closeAll,
    dispatch,
    duplicatePane,
    getState,
    openBuiltInWorkflow,
    openInlineConfirm,
    persistLayoutChange,
    pluginRegistry,
    pushRoute,
    state,
  ]);

  /** The real pane settings dialog, on the chosen setting when there is one. */
  const openPaneSettings = useCallback((paneId: string | null, fieldKey?: string) => {
    if (!paneId || !pluginRegistry.hasPaneSettings(paneId)) {
      notify(t("The focused pane has no settings."), { type: "info" });
      return;
    }
    closeAll({ revertThemePreview: false });
    pluginRegistry.openPaneSettings(paneId, fieldKey ? { fieldKey } : undefined);
  }, [closeAll, notify, pluginRegistry]);

  const collectionRequest = useRef(0);
  const executeCollectionCommand = useCallback(async (
    commandId: CollectionCommandId,
    rawInput?: string,
    explicitTargetId?: string | null,
    selectedTicker?: TickerRecord,
    directMembership?: boolean,
    listingKey?: string,
    resolvedListing?: QuickAddListing,
    positionOrigin?: object,
  ) => {
    const request = ++collectionRequest.current;
    const visit = routeVisitRef.current;
    const routeQuery = currentRouteRef.current?.query;
    const query = rootQueryRef.current;
    return executeCollectionCommandAction({
      listingKey,
      isCurrent: () => request === collectionRequest.current && getState().commandBarOpen
        && routeVisitRef.current === visit && currentRouteRef.current?.query === routeQuery && rootQueryRef.current === query,
      activeCollectionId,
      activeTickerSymbol,
      buildWorkflowDeps: buildSharedWorkflowDeps,
      closeAll,
      commandId,
      directMembership,
      explicitTargetId,
      getState,
      notify,
      openAddToPortfolioWorkflow,
      openModeRoute,
      pushRoute,
      rawInput,
      selectedTicker,
      resolvedListing,
      positionOrigin,
    });
  }, [
    currentRouteRef,
    rootQueryRef,
    activeCollectionId,
    activeTickerSymbol,
    buildSharedWorkflowDeps,
    closeAll,
    notify,
    openAddToPortfolioWorkflow,
    openModeRoute,
    pushRoute,
    getState,
    routeVisitRef,
  ]);

  // The bar mounts on open. Keep its pane even if focus moves before Enter.
  const openingPaneId = useRef(state.focusedPaneId);
  const buildPaneSettingItems = useCallback((
    paneId: string | null,
    query: string,
  ): ResultItem[] => [
    ...buildPaneExportItems(openingPaneId.current, pluginRegistry, closeAll),
    ...buildPaneSettingResultItems({ openPaneSettings, paneId, pluginRegistry, query }),
  ], [closeAll, openPaneSettings, pluginRegistry]);

  const tickerActionItems = useCallback((): ResultItem[] => {
    const ticker = activeTickerData;
    const financials = activeFinancials;
    if (!ticker) return [];

    return pluginRegistry.getEnabledTickerActions()
      .filter((action) => !action.filter || action.filter(ticker))
      .map((action) => ({
        id: `ticker-action:${action.id}`,
        label: action.label,
        detail: ticker.metadata.ticker,
        category: "Actions",
        kind: "action" as const,
        action: () => {
          void action.execute(ticker, financials);
          closeAll({ revertThemePreview: false });
        },
      }));
  }, [activeFinancials, activeTickerData, closeAll, pluginRegistry]);

  return {
    buildLayoutItems,
    buildPaneSettingItems,
    buildWindowModeItems,
    executeCollectionCommand,
    openPaneSettings,
    tickerActionItems,
  };
}
