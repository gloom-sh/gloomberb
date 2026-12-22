import { useCallback, useRef, type Dispatch } from "react";
import type { AppTickerRepositoryPort } from "../../core/app-service-ports";
import {
  addPaneFloating,
  addPaneToLayout,
  bringToFront,
  findDockLeaf,
  getDockedPaneIds,
  isPaneDetached,
  isPaneInLayout,
} from "../../layout/pane-manager";
import type { PluginRegistry } from "../../plugins/registry";
import { PluginOffError, notifyPluginOff } from "../../plugins/plugin-off";
import type { LoadedExternalPlugin } from "../../plugins/loader";
import {
  getFocusedCollectionId,
  linkedSourceIds,
  resolveTickerForPane,
  syncConfigActiveLayoutState,
  type AppAction,
  type AppState,
} from "../../state/app/context";
import { scheduleConfigSave } from "../../state/config-save-scheduler";
import { awaitsTicker, pinOrphanedFollower } from "../../layout/pane-follow";
import {
  createPaneInstance,
  isTickerPaneId,
  normalizePaneId,
  normalizePaneLayout,
  TICKER_RESEARCH_PANE_ID,
  type LayoutConfig,
  type PaneBinding,
  type PaneInstanceConfig,
} from "../../types/config";
import type { DataProvider } from "../../types/data-provider";
import type {
  PaneDef,
  PaneTemplateInstanceConfig,
} from "../../types/plugin";
import type { DialogApi } from "../../ui/dialog";
import {
  gridDockTarget,
  utilityWindowsOf,
  resolvePaneShowTarget,
  resolvePaneTarget as resolvePaneTargetInLayout,
  selectEdgeAnchor,
} from "./layout-placement";
import { useAppPaneSettingsRuntime } from "./pane-settings-runtime";
import { useAppPaneTemplateRuntime } from "./pane-template-runtime";
import { bindAppPanePluginRegistry } from "./plugin-bindings";
import { useAppTickerInspectorRuntime } from "./ticker-inspector-runtime";
import { useAppTickerOpenRuntime } from "./ticker-open-runtime";

interface AppPaneRuntimeArgs {
  dataProvider: DataProvider;
  detachedPaneId: string | null;
  dialog: DialogApi;
  dispatch: Dispatch<AppAction>;
  externalPlugins: readonly LoadedExternalPlugin[];
  /** Desktop main window: raises a detached pane's own window. */
  focusDetachedPane?: (paneId: string) => void;
  isDetachedWindow: boolean;
  notify: (body: string, options?: { type?: "info" | "success" | "error" }) => void;
  persistConfig: (nextConfig: AppState["config"]) => void;
  pluginRegistry: PluginRegistry;
  state: AppState;
  stateRef: { current: AppState };
  tickerRepository: AppTickerRepositoryPort;
}

export function useAppPaneRuntime({
  dataProvider,
  detachedPaneId,
  dialog,
  dispatch,
  externalPlugins,
  focusDetachedPane,
  isDetachedWindow,
  notify,
  persistConfig,
  pluginRegistry,
  state,
  stateRef,
  tickerRepository,
}: AppPaneRuntimeArgs) {
  const resolvePaneTarget = useCallback((paneId: string, layout: LayoutConfig = state.config.layout): string | null => {
    return resolvePaneTargetInLayout(layout, paneId);
  }, [state.config.layout]);

  const persistLayout = useCallback((layout: LayoutConfig, options?: { pushHistory?: boolean; focusedPaneId?: string | null }) => {
    const currentState = stateRef.current;
    const normalizedLayout = normalizePaneLayout(layout, {
      resolveOrphanSymbol: (instanceId) => resolveTickerForPane(currentState, instanceId),
      pinOrphan: pinOrphanedFollower(currentState.config.layout),
      externalSourceIds: linkedSourceIds(currentState),
    });
    if (options?.pushHistory !== false) {
      dispatch({ type: "PUSH_LAYOUT_HISTORY" });
    }
    const hasFocusTarget = !!options && Object.prototype.hasOwnProperty.call(options, "focusedPaneId");
    dispatch(hasFocusTarget
      ? { type: "UPDATE_LAYOUT", layout: normalizedLayout, focusedPaneId: options.focusedPaneId ?? null }
      : { type: "UPDATE_LAYOUT", layout: normalizedLayout });
    scheduleConfigSave(syncConfigActiveLayoutState(
      { ...currentState.config, layout: normalizedLayout },
      currentState.paneState,
      hasFocusTarget ? (options.focusedPaneId ?? null) : currentState.focusedPaneId,
    ));
  }, [dispatch, stateRef]);

  const activatePane = useCallback((paneId: string, options?: { trackTicker?: boolean }) => {
    dispatch({ type: "FOCUS_PANE", paneId, ...options });
  }, [dispatch]);

  const {
    buildPaneBinding,
    selectTickerInPane,
    showTickerResearchPane,
    switchTickerResearchTab,
  } = useAppTickerInspectorRuntime({
    activatePane,
    dispatch,
    notify,
    persistLayout,
    pluginRegistry,
    state,
  });

  const buildPaneInstance = useCallback((paneType: string, options?: {
    title?: string;
    binding?: PaneBinding;
    params?: Record<string, string>;
    settings?: Record<string, unknown>;
    instanceId?: string;
  }): PaneInstanceConfig | null => {
    const normalizedPaneType = normalizePaneId(paneType);
    if (normalizedPaneType === "portfolio-list") {
      const collectionId = options?.params?.collectionId
        ?? getFocusedCollectionId(state)
        ?? state.config.portfolios[0]?.id
        ?? state.config.watchlists[0]?.id
        ?? "";
      return createPaneInstance(normalizedPaneType, {
        instanceId: options?.instanceId,
        title: options?.title,
        binding: options?.binding ?? { kind: "none" },
        params: { collectionId },
        settings: options?.settings,
      });
    }
    const binding = options?.binding ?? buildPaneBinding(normalizedPaneType);
    if (isTickerPaneId(normalizedPaneType) && !binding) return null;
    // Only a pane already open stays without a ticker; Ticker Research alone also opens empty.
    if (normalizedPaneType !== TICKER_RESEARCH_PANE_ID && awaitsTicker({ paneId: normalizedPaneType, binding: binding ?? undefined })) return null;
    return createPaneInstance(normalizedPaneType, {
      instanceId: options?.instanceId,
      title: options?.title,
      binding: binding ?? { kind: "none" },
      params: options?.params,
      settings: options?.settings,
    });
  }, [buildPaneBinding, state]);

  const focusVisiblePane = useCallback((paneId: string, layout: LayoutConfig = state.config.layout) => {
    const nextLayout = layout.floating.some((entry) => entry.instanceId === paneId)
      ? bringToFront(layout, paneId)
      : layout;

    if (nextLayout !== state.config.layout) {
      persistLayout(nextLayout, { pushHistory: false });
    }
    activatePane(paneId);
    // Focus in this window's state alone would leave the pane's window behind this one.
    if (isPaneDetached(nextLayout, paneId)) focusDetachedPane?.(paneId);
  }, [activatePane, focusDetachedPane, persistLayout, state.config.layout]);

  /** The layouts this window has been filling from empty, which a new pane docks into as a grid (gridDockTarget). */
  const gridLayouts = useRef(new Set<string>());

  const placePaneInstance = useCallback((
    instance: PaneInstanceConfig,
    paneDef: PaneDef,
    options?: PaneTemplateInstanceConfig,
  ) => {
    const { width, height } = pluginRegistry.getTermSize();
    // Templates can await ticker resolution before placing their pane, so the
    // layout from the render that started the request may be out of date.
    const { config, focusedPaneId } = stateRef.current;
    const { layout } = config;
    const relativeTo = options?.relativeToPaneId
      ? resolvePaneTarget(options.relativeToPaneId, layout)
      : (focusedPaneId && isPaneInLayout(layout, focusedPaneId) ? focusedPaneId : null);
    const relativePosition = options?.relativePosition ?? "right";
    let nextLayout = layout;
    const dockedPaneIds = getDockedPaneIds(nextLayout);

    const floating = options?.placement === "floating" || (options?.placement !== "docked" && paneDef.defaultMode === "floating");
    // A pane that would float, as most functions ask to, docks into a layout being built as a grid; one placed
    // beside a given pane goes there, and a utility window (account, brokers, Ask Gloom, team) floats.
    const grid = floating && !options?.relativeToPaneId && !paneDef.utilityWindow
      ? gridDockTarget(gridLayouts.current, config, instance.instanceId, { width, height },
        utilityWindowsOf(layout, (paneId) => !!pluginRegistry.panes.get(paneId)?.utilityWindow)) : null;
    if (grid) {
      nextLayout = addPaneToLayout(nextLayout, instance, grid);
    } else if (floating) {
      nextLayout = addPaneFloating(nextLayout, instance, width, height, paneDef, { focusedPaneId });
    } else if (relativeTo && findDockLeaf(nextLayout, relativeTo)) {
      nextLayout = addPaneToLayout(nextLayout, instance, { relativeTo, position: relativePosition });
    } else if (dockedPaneIds.length === 0) {
      nextLayout = addPaneToLayout(nextLayout, instance, { relativeTo: instance.instanceId, position: "right" });
    } else if (paneDef.defaultPosition === "left") {
      const leftAnchor = selectEdgeAnchor(nextLayout, "left");
      nextLayout = leftAnchor
        ? addPaneToLayout(nextLayout, instance, { relativeTo: leftAnchor, position: "below" })
        : addPaneToLayout(nextLayout, instance, { relativeTo: dockedPaneIds[0]!, position: "left" });
    } else {
      const rightAnchor = selectEdgeAnchor(nextLayout, "right");
      nextLayout = rightAnchor
        ? addPaneToLayout(nextLayout, instance, { relativeTo: rightAnchor, position: "below" })
        : addPaneToLayout(nextLayout, instance, { relativeTo: dockedPaneIds[dockedPaneIds.length - 1]!, position: "right" });
    }

    persistLayout(nextLayout);
    activatePane(instance.instanceId);
  }, [
    activatePane,
    persistLayout,
    pluginRegistry,
    resolvePaneTarget,
    stateRef,
  ]);

  const showPane = useCallback((paneId: string) => {
    const target = resolvePaneShowTarget(state.config.layout, paneId);
    const paneDef = pluginRegistry.panes.get(target.paneType);
    if (!paneDef) return;
    // Its pane would be added, or focused, hidden.
    const owner = pluginRegistry.getDisabledPaneOwner(target.paneType, stateRef.current.config.disabledPlugins);
    if (owner) {
      notifyPluginOff(pluginRegistry, new PluginOffError(owner, paneDef.name), () => pluginRegistry.showPane(paneId));
      return;
    }

    if (target.paneType === TICKER_RESEARCH_PANE_ID) {
      showTickerResearchPane();
      return;
    }

    if (target.instance && isPaneInLayout(state.config.layout, target.instance.instanceId)) {
      pluginRegistry.focusPane(target.instance.instanceId);
      return;
    }

    const instance = target.instance ?? buildPaneInstance(target.paneType);
    if (!instance) {
      if (isTickerPaneId(target.paneType)) {
        notify("Open a ticker or collection context first.");
      }
      return;
    }
    placePaneInstance(instance, paneDef, { placement: "default" });
  }, [
    buildPaneInstance,
    notify,
    placePaneInstance,
    pluginRegistry,
    showTickerResearchPane,
    state.config.layout,
    stateRef,
  ]);

  const { createPaneFromTemplate } = useAppPaneTemplateRuntime({
    buildPaneInstance,
    dataProvider,
    dispatch,
    notify,
    placePaneInstance,
    pluginRegistry,
    stateRef,
    tickerRepository,
  });

  const { openPaneSettings } = useAppPaneSettingsRuntime({
    dataProvider,
    dialog,
    dispatch,
    persistLayout,
    pluginRegistry,
    resolvePaneTarget,
    stateRef,
    tickerRepository,
  });

  const {
    openPinnedTicker,
    placePinnedTickerTarget,
    publishTickerOpenTarget,
    resolveOpenTickerTarget,
  } = useAppTickerOpenRuntime({
    activatePane,
    buildPaneInstance,
    dataProvider,
    dispatch,
    focusVisiblePane,
    gridLayouts: gridLayouts.current,
    persistLayout,
    pluginRegistry,
    stateRef,
    tickerRepository,
  });

  bindAppPanePluginRegistry({
    activatePane,
    buildPaneInstance,
    createPaneFromTemplate,
    dataProvider,
    detachedPaneId,
    dispatch,
    externalPlugins,
    focusVisiblePane,
    isDetachedWindow,
    openPaneSettings,
    openPinnedTicker,
    persistConfig,
    persistLayout,
    placePaneInstance,
    placePinnedTickerTarget,
    pluginRegistry,
    publishTickerOpenTarget,
    resolveOpenTickerTarget,
    resolvePaneTarget,
    selectTickerInPane,
    showPane,
    state,
    stateRef,
    switchTickerResearchTab,
    tickerRepository,
  });
}
