import { AsciiText, Box, useContextMenu, useUiHost, type BoxRenderable, useNativeRenderer, useRendererHost, useUiCapabilities } from "../../../ui";
import { withPluginContextMenuItems } from "../../../ui/context-menu";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useShortcut, useViewport } from "../../../react/input";
import { useDialogState } from "../../../ui/dialog";
import { useSetupCardOpen } from "../../onboarding/setup-cards";
import { scheduleConfigSave } from "../../../state/config-save-scheduler";
import { holdInactivePaneSessions } from "../../../state/pane-session";
import type { DesktopDockPreviewState, DesktopWindowBridge } from "../../../types/desktop-window";
import {
  getDockDividerLayouts,
  getDockLeafLayouts,
  isPaneInLayout,
  type DockGeometryOptions,
  type LayoutBounds,
  type ResolvedPane,
} from "../../../layout/pane-manager";
import type { PluginRegistry } from "../../../plugins/registry";
import type { LayoutConfig } from "../../../types/config";
import {
  resolveTickerForPane,
  syncConfigActiveLayoutState,
  useAppDispatch,
  useAppSelector,
  useAppStateRef,
} from "../../../state/app/context";
import { useInterfaceStyle, useThemeColors } from "../../../theme/theme-context";
import { zhOnlyText } from "../../../i18n/scoped-display";
import { SPACE } from "../../../theme/ui-tokens";
import { getPaneDisplayTitle } from "../pane/title";
import { adjacentStackTabId, registerCoveredPaneSource } from "../pane/cycle-order";
import { resolveTitleCoveredPaneIds } from "./pane-occlusion";
import { paneHeaderRows } from "../pane/sizing";
import type { PaneHeaderQuickSetting } from "../pane/header";
import { getPaneFooter } from "../pane/footer";
import { getShortcutDisplayMode } from "../../../utils/shortcut-labels";
import { formatAdvertisedChord, matchesNavigationKey, useKeybindings, useTerminalReportsControlKeys } from "../../../app/keybindings";
import { modalSurfaceOwnsKey, paneManagementAccelerators } from "./shortcuts";
import {
  actionMenuWidth,
  menuForPane,
  paneFooterMenuItems,
  MENU_BACK_ID,
  menuItemsForFallback,
  type PaneMenuEntry,
} from "./menu";
import { tickerLinkMenuItems } from "./ticker-link-menu";
import { resolveTickerRetargetPane } from "../../../layout/ticker-retarget";
import { resolveExternalDockPreview } from "./drag";
import { magnetDistancesFor } from "./drag/magnets";
import { desktopDropZoneMetrics, TERMINAL_DROP_ZONE_METRICS } from "./drag/drop-zones";
import { resolveAppHeaderHeightCells } from "./chrome";
import { useAppChromeShown } from "../presentation";
import { fitResearchGrid } from "../../../layout/research-workspace";
import { useShellWindowMode } from "./window-mode";
import { ShellNativeSurfaceSync } from "./native/surfaces";
import { ShellWindowModeOverlays } from "./window-mode/overlays";
import { ShellPaneLayers } from "./pane/layers";
import { menuPageAfter, paneMenuButtonAnchor, ShellActionMenuOverlay, type ActionMenuState } from "./action-menu-overlay";
import { Button } from "../../ui/button";
import { ShellDragOverlays } from "./drag/overlays";
import {
  useShellDragRuntimeState,
  useShellPointerRuntime,
} from "./drag/runtime";
import { useShellPaneManagementShortcuts } from "./pane/management-shortcuts";
import { useShellPaneAsk } from "./pane/ask";
import {
  useShellResolvedPanes,
  useShellVisibleLayout,
} from "./layout-state";
import { restoreShellHiddenPanes } from "./visible-layout";
import { AuthDialogHost } from "../../../account/auth-dialog";
import { DeviceSignInDialogHost } from "../../../account/device-signin-dialog";
import { McpConnectDialogHost } from "../../../plugins/builtin/cloud/mcp-connect/dialog";
import { ManageNewsFeedsDialogHost } from "../../../plugins/builtin/markets/news/wire/manage-feeds-dialog";
import { BrokerSignInDialogHost } from "../../../brokers/signed-in/sign-in-dialog";
import { FeedbackDialogHost } from "../../feedback-dialog";
import { ManualLotConflictDialogHost } from "../../sync-conflict-dialog";
import { FormModalHost } from "../../form-modal";
import type { AppTickerRepositoryPort } from "../../../core/app-service-ports";
import type { DataProvider } from "../../../types/data-provider";
import { useShellPaneActions } from "./pane/actions";
import { useShellPaneCapture } from "./pane/capture";
import { canReportPaneBug } from "../../../shares/bug-report-flow";
import { useShellPaneLayoutMoves } from "./pane/new-layout";
import { resolvePaneFocusSourceLayout, withLivePanes } from "./fullscreen";
import { useTransientLayout } from "../transient-layout";
import {
  resolveShellCursorOcclusionRects,
  useShellCursorOcclusionGuard,
} from "./cursor-occlusion";
import { requestPaneDocs } from "../../../docs/requests";
import { DOCS_PANE_TEMPLATE_ID } from "../../../docs/content";
import { useFullViews } from "../../../full-views/use-full-views";
import { FullViewSurface } from "../full-view-surface";


interface ShellProps {
  pluginRegistry: PluginRegistry;
  /** What forms submit through; without them the shell opens no forms. */
  dataProvider?: DataProvider;
  tickerRepository?: AppTickerRepositoryPort;
  desktopWindowBridge?: DesktopWindowBridge;
  desktopDockPreview?: DesktopDockPreviewState | null;
  commandBarNativeOccluder?: LayoutBounds | null;
  /** Rows of app chrome between the header and the layout (the since-last-visit strip). */
  topBandRows?: number;
}

interface TransientFocusLayoutState {
  paneId: string;
  layout: LayoutConfig;
  sourceLayoutIndex: number;
  active: boolean;
}


export function Shell({
  pluginRegistry,
  dataProvider,
  tickerRepository,
  desktopWindowBridge,
  desktopDockPreview,
  commandBarNativeOccluder = null,
  topBandRows = 0,
}: ShellProps) {
  const colors = useThemeColors();
  const dispatch = useAppDispatch();
  const config = useAppSelector((state) => state.config);
  useLayoutEffect(() => holdInactivePaneSessions(config.layouts, config.activeLayoutIndex), [config.layouts, config.activeLayoutIndex]);
  const paneState = useAppSelector((state) => state.paneState);
  // A full view (Ask) has the window in place of the layout, which is kept
  // as it is but not drawn: none of its panes is on screen, so none has the
  // focus the pane keys act on, and only a pane at work stays mounted (as
  // under a fullscreen pane). Once opened a full view stays mounted, hidden
  // behind the layout, so what it was doing goes on.
  const { views: fullViews, active: fullView } = useFullViews();
  const [openedFullViewIds, setOpenedFullViewIds] = useState<readonly string[]>([]);
  if (fullView && !openedFullViewIds.includes(fullView.id)) setOpenedFullViewIds([...openedFullViewIds, fullView.id]);
  const layoutFocusedPaneId = useAppSelector((state) => state.focusedPaneId);
  const focusedPaneId = fullView ? null : layoutFocusedPaneId;
  const previousFocusedPaneId = useAppSelector((state) => state.previousFocusedPaneId);
  const commandBarOpen = useAppSelector((state) => state.commandBarOpen);
  const stateRef = useAppStateRef();
  const inputCaptured = useAppSelector((state) => state.inputCaptured);
  const rendererHost = useRendererHost();
  const nativeRenderer = useNativeRenderer();
  const { setTransientLayout } = useTransientLayout();
  const uiKind = useUiHost().kind;
  const shortcutDisplayMode = getShortcutDisplayMode(uiKind);
  const keybindings = useKeybindings();
  const openCommandBar = useCallback(() => {
    dispatch({ type: "SET_COMMAND_BAR", open: true, query: "" });
  }, [dispatch]);
  const legacyTerminal = useTerminalReportsControlKeys() === false;
  const paneAccelerators = useMemo(
    () => paneManagementAccelerators(keybindings, shortcutDisplayMode, { legacyTerminal }),
    [keybindings, legacyTerminal, shortcutDisplayMode],
  );
  const { nativePaneChrome = false, nativeContextMenu, precisePointer, titleBarOverlay, cellWidthPx, cellHeightPx } = useUiCapabilities();
  const { showContextMenu } = useContextMenu();
  const { width, height } = useViewport();
  const shellRef = useRef<BoxRenderable | null>(null);

  const chrome = useAppChromeShown();
  // Where the layout starts: the header, then any band of chrome under it.
  const appHeaderHeight = (chrome.header ? resolveAppHeaderHeightCells({ titleBarOverlay, cellHeightPx }) : 0) + topBandRows;
  const contentHeight = Math.max(1, height - appHeaderHeight - (chrome.statusBar ? 1 : 0));
  pluginRegistry.bindHost({ getTermSize: () => ({ width, height: contentHeight }) });

  const layout = useAppSelector((state) => state.config.layout);
  const dialogOpen = useDialogState((dialog) => dialog.isOpen);
  const setupCardOpen = useSetupCardOpen();
  const [hoveredPaneId, setHoveredPaneId] = useState<string | null>(null);
  const [menuState, setMenuState] = useState<ActionMenuState | null>(null);
  const [transientFocusLayoutState, setTransientFocusLayoutState] = useState<TransientFocusLayoutState | null>(null);
  const transientFocusLayoutStateRef = useRef<TransientFocusLayoutState | null>(null);
  transientFocusLayoutStateRef.current = transientFocusLayoutState;
  const [hoveredMenuItemId, setHoveredMenuItemId] = useState<string | null>(null);
  const hoveredMenuItemIdRef = useRef(hoveredMenuItemId);
  hoveredMenuItemIdRef.current = hoveredMenuItemId;
  const menuStateRef = useRef(menuState);
  menuStateRef.current = menuState;
  // The desktop menu closes on the press outside it, which re-renders before the menu button's own handler runs.
  const lastMenuCloseRef = useRef<{ paneId: string; at: number } | null>(null);
  const closePaneMenu = useCallback(() => {
    const open = menuStateRef.current;
    if (open) lastMenuCloseRef.current = { paneId: open.paneId, at: Date.now() };
    // Keys in the same burst must see the menu closed at once.
    menuStateRef.current = null;
    hoveredMenuItemIdRef.current = null;
    setMenuState(null);
    setHoveredMenuItemId(null);
  }, []);
  const showMenuPage = useCallback((menu: ActionMenuState, entryId?: string) => {
    const firstId = entryId ?? menu.items.find((item) => !item.divider && item.id !== MENU_BACK_ID)?.id ?? null;
    // Keys that arrive in the same burst as the one that opened it go to the menu.
    menuStateRef.current = menu;
    hoveredMenuItemIdRef.current = firstId;
    setHoveredMenuItemId(firstId);
    setMenuState(menu);
  }, []);
  const chooseMenuEntry = useCallback((entry: PaneMenuEntry) => {
    const page = menuStateRef.current && menuPageAfter(menuStateRef.current, entry);
    if (page) {
      // A page of its own takes its own width, from the same right edge.
      const menuWidth = nativePaneChrome ? page.menu.width : actionMenuWidth(page.menu.items, width);
      showMenuPage({ ...page.menu, width: menuWidth, x: Math.max(0, page.menu.x + page.menu.width - menuWidth) }, page.entryId);
      return;
    }
    closePaneMenu();
    entry.action();
  }, [closePaneMenu, nativePaneChrome, showMenuPage, width]);
  const overlayOpen = commandBarOpen || dialogOpen || !!menuState;
  useLayoutEffect(() => {
    if (commandBarOpen && menuStateRef.current) closePaneMenu();
  }, [closePaneMenu, commandBarOpen]);
  useEffect(() => {
    if (commandBarOpen) setHoveredPaneId(null);
  }, [commandBarOpen]);

  const dragRuntime = useShellDragRuntimeState({ contentHeight, nativePaneChrome, width });
  const {
    cancelActiveDrag,
    hasActiveDrag,
    live,
  } = dragRuntime;

  // A pane dragged across other headers is not hovering them: re-rendering
  // the layout for their menu buttons would only cost frames.
  const setHoveredPaneIfChanged = useCallback((paneId: string | null) => {
    if (commandBarOpen || hasActiveDrag()) return;
    setHoveredPaneId((current) => (current === paneId ? current : paneId));
  }, [commandBarOpen, hasActiveDrag]);

  const { disabledPaneIds, visibleLayout } = useShellVisibleLayout({
    disabledPlugins: config.disabledPlugins,
    layout,
    pluginRegistry,
  });
  const raised = useInterfaceStyle() === "raised";
  const dockGeometryOptions = useMemo<DockGeometryOptions>(() => {
    if (!nativePaneChrome) return { reserveDividerGutters: true };
    // A small gap between docked panes: dense, but each pane reads as its own.
    const gap = { horizontal: SPACE.xs / (cellWidthPx ?? 8), vertical: SPACE.xs / (cellHeightPx ?? 18) };
    return {
      precise: true,
      // A whole text row overlaps the next pane's header buttons. Keep the
      // visible divider centered and share its smaller hit rect with the host.
      dividerSize: { horizontal: 1, vertical: Math.min(1, 8 / (cellHeightPx ?? 18)) },
      gap,
      // Flat rules the lines between panes and lets the outer ones meet the bars. A raised pane is a
      // card with an edge all round, so the same gap runs round them all.
      edge: raised ? gap : undefined,
    };
  }, [nativePaneChrome, cellWidthPx, cellHeightPx, raised]);
  const bounds = useMemo<LayoutBounds>(() => ({ x: 0, y: 0, width, height: contentHeight }), [contentHeight, width]);
  const magnetDistances = useMemo(() => magnetDistancesFor(
    nativePaneChrome ? { width: cellWidthPx ?? 8, height: cellHeightPx ?? 18 } : null,
  ), [cellHeightPx, cellWidthPx, nativePaneChrome]);
  const dropZoneMetrics = useMemo(() => (nativePaneChrome
    ? desktopDropZoneMetrics({ width: cellWidthPx ?? 8, height: cellHeightPx ?? 18 })
    : TERMINAL_DROP_ZONE_METRICS
  ), [cellHeightPx, cellWidthPx, nativePaneChrome]);

  // Every edit here starts from the visible layout, so the panes it hides go
  // back in before the layout is saved, rather than being deleted with it.
  const persistLayout = useCallback((editedLayout: LayoutConfig, options?: { pushHistory?: boolean; focusedPaneId?: string | null }) => {
    const nextLayout = restoreShellHiddenPanes(
      stateRef.current.config.layout,
      editedLayout,
      disabledPaneIds,
      pluginRegistry.panes,
    );
    if (options?.pushHistory !== false) {
      dispatch({ type: "PUSH_LAYOUT_HISTORY" });
    }
    const hasFocusTarget = !!options && Object.prototype.hasOwnProperty.call(options, "focusedPaneId");
    dispatch(hasFocusTarget
      ? { type: "UPDATE_LAYOUT", layout: nextLayout, focusedPaneId: options.focusedPaneId ?? null }
      : { type: "UPDATE_LAYOUT", layout: nextLayout });
    const currentState = stateRef.current;
    scheduleConfigSave(syncConfigActiveLayoutState(
      { ...currentState.config, layout: nextLayout },
      currentState.paneState,
      hasFocusTarget ? (options.focusedPaneId ?? null) : currentState.focusedPaneId,
    ));
  }, [disabledPaneIds, dispatch, pluginRegistry, stateRef]);

  const focusPane = useCallback((paneId: string) => {
    dispatch({ type: "FOCUS_PANE", paneId });
  }, [dispatch]);

  const {
    activeLayout: windowModeLayout,
    nativeWindowModePanelRect,
    selectWindowModePane,
    startWindowMode,
    updateWindowModePreviewLayout,
    windowMode,
    windowModeDockMovePreview,
  } = useShellWindowMode({
    bounds,
    cancelActiveDrag,
    closePaneMenu,
    contentHeight,
    dockGeometryOptions,
    focusPane,
    focusedPaneId,
    hasActiveDrag,
    nativePaneChrome,
    persistLayout,
    pluginRegistry,
    visibleLayout,
    width,
  });
  const transientFocusActive = !fullView && !windowMode && transientFocusLayoutState?.active === true;
  // Fullscreen keeps its snapshot's arrangement but draws each pane as the layout has it now, so a ticker or
  // setting changed in place shows (withLivePanes).
  const focusSnapshot = transientFocusActive ? transientFocusLayoutState?.layout ?? null : null;
  const focusLayout = useMemo(() => focusSnapshot ? withLivePanes(focusSnapshot, visibleLayout) : null, [focusSnapshot, visibleLayout]);
  // Project only for display. Reordering, saving and fullscreen use the real layout.
  const activeLayout = useMemo(() => focusLayout ?? (windowMode ? windowModeLayout
    : fitResearchGrid(windowModeLayout, width, layoutFocusedPaneId, previousFocusedPaneId)),
  [focusLayout, layoutFocusedPaneId, previousFocusedPaneId, width, windowMode, windowModeLayout]);
  const transientFocusPaneId = transientFocusActive ? transientFocusLayoutState?.paneId ?? null : null;
  // The one pane on screen, when one has the whole of it: the fullscreen
  // pane, or a full view's, which is in no layout, so every pane of the
  // layout is off screen under it.
  const soloActive = transientFocusActive || !!fullView;
  const soloPaneId = fullView ? fullView.paneId : transientFocusPaneId;

  useEffect(() => {
    if (!windowMode || !transientFocusLayoutState) return;
    transientFocusLayoutStateRef.current = null;
    setTransientFocusLayoutState(null);
  }, [transientFocusLayoutState, windowMode]);

  const {
    dockedPanes,
    paneMap,
    visibleFloatingPanes,
  } = useShellResolvedPanes({
    activeLayout,
    contentHeight,
    disabledPaneIds,
    pluginRegistry,
    width,
  });
  // Read when the terminal draws a frame, so a pane on the move is covered where it is now.
  const resolveCursorOcclusionRects = useCallback(() => resolveShellCursorOcclusionRects({
    contentHeight,
    dragFloatingRect: live.get().floating,
    nativePaneChrome,
    overlayOpen,
    transientFocusActive: soloActive,
    visibleFloatingPanes,
    width,
  }), [
    contentHeight,
    live,
    nativePaneChrome,
    overlayOpen,
    soloActive,
    visibleFloatingPanes,
    width,
  ]);
  useShellCursorOcclusionGuard({
    resolveOcclusionRects: resolveCursorOcclusionRects,
    shellRef,
  });

  const titleState = useMemo(
    () => ({ config, paneState }) as Parameters<typeof resolveTickerForPane>[0],
    [config, paneState],
  );
  const getPaneTitle = useCallback(
    (pane: ResolvedPane): string => getPaneDisplayTitle(titleState, pane.instance, pane.def, pluginRegistry.panes),
    [pluginRegistry.panes, titleState],
  );
  const {
    canExportPaneCsv,
    closeAllFloatingPanes,
    closeFocusedFloatingPane,
    closeFocusedPane,
    closeFocusedPaneOnEscape,
    copyFocusedPaneScreenshot,
    copyPaneScreenshot,
    exportFocusedPaneCsv,
    exportPaneCsv,
    gridlockVisiblePanes,
    closePane,
    openFocusedPaneSettings,
    openPaneSettings,
    popOutFocusedPane,
    showAdjacentStackTab,
    toggleFocusedPaneFloating,
  } = useShellPaneActions({
    closePaneMenu,
    contentHeight,
    desktopWindowBridge,
    focusedPaneId,
    focusPane,
    getPaneTitle,
    nativePaneChrome,
    paneMap,
    persistLayout,
    previousFocusedPaneId,
    pluginRegistry,
    rendererHost,
    visibleLayout,
    width,
  });
  // The menu and the command bar offer the same handlers for a given pane.
  const paneExports = useCallback((paneId: string) => ({
    "pane-export-csv": canExportPaneCsv(paneId) ? exportPaneCsv : undefined,
    "pane-screenshot": nativePaneChrome && rendererHost.copyPngImage ? copyPaneScreenshot : undefined,
  }), [canExportPaneCsv, copyPaneScreenshot, exportPaneCsv, nativePaneChrome, rendererHost.copyPngImage]);
  useLayoutEffect(() => pluginRegistry.bindHost({
    paneExportAction(paneId, action) {
      if (fullView || !paneMap.has(paneId)) return;
      const handler = paneExports(paneId)[action];
      if (!handler) return;
      return {
        shortcut: formatAdvertisedChord(keybindings, action, shortcutDisplayMode, undefined, { legacyTerminal }),
        run: () => handler(paneId),
      };
    },
  }), [fullView, keybindings, legacyTerminal, paneExports, paneMap, pluginRegistry, shortcutDisplayMode]);

  const openLayoutGallery = useCallback(() => {
    pluginRegistry.showPane("layout-marketplace");
  }, [pluginRegistry]);
  const setTransientFocusLayout = useCallback((next: TransientFocusLayoutState | null) => {
    transientFocusLayoutStateRef.current = next;
    setTransientFocusLayoutState(next);
  }, []);
  const activateTransientFocusState = useCallback((current: TransientFocusLayoutState) => {
    closePaneMenu();
    setTransientFocusLayout({ ...current, active: true });
    const sourceLayout = config.layouts[current.sourceLayoutIndex]?.layout;
    if (
      current.sourceLayoutIndex !== config.activeLayoutIndex
      && sourceLayout
      && isPaneInLayout(sourceLayout, current.paneId)
    ) {
      dispatch({ type: "SWITCH_LAYOUT", index: current.sourceLayoutIndex });
    }
    focusPane(current.paneId);
  }, [closePaneMenu, config.activeLayoutIndex, config.layouts, dispatch, focusPane, setTransientFocusLayout]);
  /** Fullscreen for a given pane: the focused one from the key, the menu's own from its item. */
  const togglePaneFullscreen = useCallback((paneId: string | null) => {
    const current = transientFocusLayoutStateRef.current;
    if (current?.active) {
      setTransientFocusLayout(null);
      return true;
    }

    if (
      current
      && current.paneId === paneId
      && current.sourceLayoutIndex === config.activeLayoutIndex
    ) {
      activateTransientFocusState(current);
      return true;
    }

    const nextLayout = resolvePaneFocusSourceLayout(visibleLayout, paneId);
    if (!paneId || !nextLayout) {
      pluginRegistry.notify({ body: zhOnlyText("Focus a pane to make it fullscreen"), type: "info" });
      return false;
    }

    closePaneMenu();
    setTransientFocusLayout({
      paneId,
      layout: nextLayout,
      sourceLayoutIndex: config.activeLayoutIndex,
      active: true,
    });
    focusPane(paneId);
    return true;
  }, [
    activateTransientFocusState,
    closePaneMenu,
    config.activeLayoutIndex,
    focusPane,
    pluginRegistry,
    setTransientFocusLayout,
    visibleLayout,
  ]);
  const toggleFocusedPaneFullscreen = useCallback(
    () => togglePaneFullscreen(focusedPaneId),
    [focusedPaneId, togglePaneFullscreen],
  );
  useEffect(() => pluginRegistry.bindHost({ togglePaneFullscreen }), [pluginRegistry, togglePaneFullscreen]);
  // A pane leaving its layout leaves fullscreen with it, so the focus layout never points at it.
  const leaveTransientFocusForPane = useCallback((paneId: string) => {
    if (transientFocusLayoutStateRef.current?.paneId === paneId) setTransientFocusLayout(null);
  }, [setTransientFocusLayout]);
  const {
    movePaneBack,
    movePaneToNewLayout,
    paneLayoutMoveMenu,
    togglePaneNewLayout,
  } = useShellPaneLayoutMoves({
    closePaneMenu,
    dispatch,
    keybindings,
    leavePane: leaveTransientFocusForPane,
    pluginRegistry,
    shortcutDisplayMode,
    stateRef,
  });
  const toggleFocusedPaneNewLayout = useCallback(
    () => togglePaneNewLayout(focusedPaneId),
    [focusedPaneId, togglePaneNewLayout],
  );
  useEffect(
    () => pluginRegistry.bindHost({ movePaneBack, movePaneToNewLayout }),
    [movePaneBack, movePaneToNewLayout, pluginRegistry],
  );
  const activateTransientFocusLayout = useCallback(() => {
    const current = transientFocusLayoutStateRef.current;
    if (!current) return;
    activateTransientFocusState(current);
  }, [activateTransientFocusState]);
  const deactivateTransientFocusLayout = useCallback(() => {
    const current = transientFocusLayoutStateRef.current;
    if (!current || !current.active) return;
    closePaneMenu();
    setTransientFocusLayout({ ...current, active: false });
  }, [closePaneMenu, setTransientFocusLayout]);
  const exitTransientFocusLayout = useCallback(() => {
    closePaneMenu();
    setTransientFocusLayout(null);
  }, [closePaneMenu, setTransientFocusLayout]);

  // Fullscreen shows one pane.
  useEffect(() => {
    const current = transientFocusLayoutStateRef.current;
    if (!current?.active) return;
    if (focusedPaneId && focusedPaneId !== current.paneId) setTransientFocusLayout(null);
    else if (config.activeLayoutIndex !== current.sourceLayoutIndex) setTransientFocusLayout(null);
  }, [config.activeLayoutIndex, focusedPaneId, setTransientFocusLayout]);

  useEffect(() => {
    setTransientLayout(
      transientFocusLayoutState
        ? {
          id: "pane-focus",
          label: "Focus",
          shortcutActionId: "pane-fullscreen",
          active: transientFocusActive,
          onActivate: activateTransientFocusLayout,
          onDeactivate: deactivateTransientFocusLayout,
          onExit: exitTransientFocusLayout,
        }
        : null,
    );
    return () => setTransientLayout(null);
  }, [
    activateTransientFocusLayout,
    deactivateTransientFocusLayout,
    exitTransientFocusLayout,
    setTransientLayout,
    transientFocusActive,
    transientFocusLayoutState,
  ]);

  const dockLeafLayouts = useMemo(() => getDockLeafLayouts(activeLayout, bounds, dockGeometryOptions), [activeLayout, bounds, dockGeometryOptions]);
  const dockDividerLayouts = useMemo(() => getDockDividerLayouts(activeLayout, bounds, dockGeometryOptions), [activeLayout, bounds, dockGeometryOptions]);
  // What is on screen.
  const fullscreenRect = useMemo(() => ({ x: 0, y: 0, width, height: contentHeight }), [contentHeight, width]);
  const screenDockLeafLayouts = useMemo(() => (
    soloActive
      ? dockLeafLayouts.filter((leaf) => leaf.instanceId === soloPaneId).map((leaf) => ({ ...leaf, rect: fullscreenRect }))
      : dockLeafLayouts
  ), [dockLeafLayouts, fullscreenRect, soloActive, soloPaneId]);
  const screenFloatingPanes = useMemo(() => (
    soloActive
      ? visibleFloatingPanes.filter(({ pane }) => pane.instance.instanceId === soloPaneId).map((entry) => ({ ...entry, rect: fullscreenRect }))
      : visibleFloatingPanes
  ), [fullscreenRect, soloActive, soloPaneId, visibleFloatingPanes]);
  // Docked panes whose title bar a floating window hides: Tab passes them by,
  // so focus never lands where it cannot be seen.
  const titleCoveredPaneIds = useMemo(() => resolveTitleCoveredPaneIds(
    screenDockLeafLayouts.map((leaf) => ({ paneId: leaf.instanceId, rect: leaf.rect })),
    screenFloatingPanes.map((entry) => entry.rect),
    { headerRows: paneHeaderRows(nativePaneChrome) },
  ), [nativePaneChrome, screenDockLeafLayouts, screenFloatingPanes]);
  const titleCoveredRef = useRef(titleCoveredPaneIds);
  titleCoveredRef.current = titleCoveredPaneIds;
  useEffect(() => registerCoveredPaneSource(() => titleCoveredRef.current), []);
  const screenDockedPanes = useMemo(() => (
    soloActive
      ? dockedPanes.filter((pane) => pane.instance.instanceId === soloPaneId)
      : dockedPanes
  ), [dockedPanes, soloActive, soloPaneId]);
  const screenDividerLayouts = useMemo(
    () => (soloActive ? [] : dockDividerLayouts),
    [dockDividerLayouts, soloActive],
  );
  const externalDockPreview = useMemo(
    () => resolveExternalDockPreview(desktopDockPreview, bounds),
    [bounds, desktopDockPreview],
  );

  // The ticker a single-ticker pane shows ("" while it shows none), which ticker search changes from
  // it: a control in its title on the desktop and the web, a key in its footer in the terminal, and in its menu.
  const getPaneTicker = useCallback(
    (pane: ResolvedPane): string | null => (
      resolveTickerRetargetPane(config.layout, pane.instance.instanceId, pluginRegistry.panes)
        ? resolveTickerForPane(titleState, pane.instance.instanceId) ?? ""
        : null
    ),
    [config.layout, pluginRegistry.panes, titleState],
  );
  const openPaneTickerSearch = useCallback((paneId: string) => {
    focusPane(paneId);
    dispatch({ type: "SET_COMMAND_BAR", open: true, query: "", launch: { kind: "ticker-search", query: "" } });
  }, [dispatch, focusPane]);
  const { canAsk, askAboutPane, askAboutFocusedPane } = useShellPaneAsk({
    focusedPaneId,
    getPaneTitle,
    layout: visibleLayout,
    nativePaneChrome,
    paneMap,
    pluginRegistry,
    screenDockLeafLayouts,
    screenFloatingPanes,
    shellRef,
    stateRef,
  });
  // Where the terminal's kit menu last opened: Ask Gloom chosen from it reads
  // the pane from a frame the menu is still drawn over.
  const kitMenuRectRef = useRef<LayoutBounds | null>(null);
  const handlePaneQuickSetting = useCallback((paneId: string, key: string, event: any) => {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    focusPane(paneId);
    void pluginRegistry.togglePaneQuickSetting(paneId, key).catch((error) => {
      pluginRegistry.notify({
        body: error instanceof Error ? error.message : zhOnlyText("Could not update pane setting."),
        type: "error",
      });
    });
  }, [focusPane, pluginRegistry]);
  const getPaneQuickSettings = useCallback((paneId: string): PaneHeaderQuickSetting[] => (
    (pluginRegistry.resolvePaneQuickSettings?.(paneId) ?? []).map((setting) => ({
      key: setting.key,
      icon: setting.icon,
      label: setting.label,
      description: setting.description,
      active: setting.value,
      onMouseDown: (event) => handlePaneQuickSetting(paneId, setting.key, event),
    }))
  ), [config, handlePaneQuickSetting, pluginRegistry]);
  const sharePane = useCallback((paneId: string) => {
    pluginRegistry.sharePane(paneId);
  }, [pluginRegistry]);
  const shareFocusedPane = useCallback(() => {
    if (!focusedPaneId) return false;
    sharePane(focusedPaneId);
    return true;
  }, [focusedPaneId, sharePane]);

  const screenPaneRects = useCallback(() => new Map<string, LayoutBounds>([
    ...screenDockLeafLayouts.map((leaf) => [leaf.instanceId, leaf.rect] as const),
    ...screenFloatingPanes.map(({ pane, rect }) => [pane.instance.instanceId, rect] as const),
  ]), [screenDockLeafLayouts, screenFloatingPanes]);
  useShellPaneCapture({
    appHeaderHeight,
    closePaneMenu,
    focusedPaneId,
    getPaneTitle,
    layout: visibleLayout,
    nativePaneChrome,
    nativeRenderer,
    paneMap,
    pluginRegistry,
    screenRects: screenPaneRects,
  });

  const openPaneMenuRef = useRef<((paneId: string, rect: LayoutBounds, event?: undefined, options?: { keyboard?: boolean }) => void) | null>(null);
  const openFocusedPaneMenu = useCallback(() => {
    if (!focusedPaneId || windowMode) return false;
    const rect = screenDockLeafLayouts.find((leaf) => leaf.instanceId === focusedPaneId)?.rect
      ?? screenFloatingPanes.find(({ pane }) => pane.instance.instanceId === focusedPaneId)?.rect;
    if (!rect || !openPaneMenuRef.current) return false;
    openPaneMenuRef.current(focusedPaneId, rect, undefined, { keyboard: true });
    return true;
  }, [focusedPaneId, screenDockLeafLayouts, screenFloatingPanes, windowMode]);

  useShellPaneManagementShortcuts({
    askAboutFocusedPane,
    cancelActiveDrag,
    closeAllFloatingPanes,
    closeFocusedFloatingPane: soloActive ? () => false : closeFocusedFloatingPane,
    closeFocusedPane,
    closeFocusedPaneOnEscape,
    copyFocusedPaneScreenshot,
    exportFocusedPaneCsv,
    focusedPaneId,
    gridlockVisiblePanes,
    hasActiveDrag,
    inputCaptured,
    openFocusedPaneMenu,
    openFocusedPaneSettings,
    openLayoutGallery,
    // Under a full view no pane of the layout is there for these keys to act on.
    overlayOpen: overlayOpen || !!fullView,
    popOutFocusedPane,
    shareFocusedPane,
    showAdjacentStackTab,
    startWindowMode,
    toggleFocusedPaneFullscreen,
    toggleFocusedPaneFloating,
    toggleFocusedPaneNewLayout,
  });

  // The `?` in a pane's header and the Docs item in its menu: its entry in DOCS.
  const openPaneDocs = useCallback((paneId: string) => {
    requestPaneDocs(paneId, (id) => pluginRegistry.createPaneFromTemplate(DOCS_PANE_TEMPLATE_ID, { values: { pane: id } }));
  }, [pluginRegistry]);

  const openPaneMenu = useCallback((
    paneId: string,
    rect: LayoutBounds,
    event?: { preventDefault?: () => void; stopPropagation?: () => void; target?: unknown; pixelX?: number; pixelY?: number },
    options: { keyboard?: boolean } = {},
  ) => {
    const pane = paneMap.get(paneId);
    if (!pane) return;
    // A second press on the same pane's menu button closes it.
    if (menuStateRef.current?.paneId === paneId) {
      closePaneMenu();
      return;
    }
    const lastClose = lastMenuCloseRef.current;
    if (lastClose?.paneId === paneId && Date.now() - lastClose.at < 250) return;
    focusPane(paneId);
    const context = {
      kind: "pane" as const,
      paneId,
      paneType: pane.instance.paneId,
      title: getPaneTitle(pane),
      floating: !!pane.floating,
    };
    const nextStackTab = adjacentStackTabId(visibleLayout, paneId, 1);
    const previousStackTab = adjacentStackTabId(visibleLayout, paneId, -1);
    const actions = paneExports(paneId);
    const items = menuForPane(
      pane,
      visibleLayout,
      width,
      contentHeight,
      pluginRegistry,
      persistLayout,
      focusPane,
      openPaneSettings,
      desktopWindowBridge,
      actions["pane-screenshot"],
      () => sharePane(paneId),
      [
        ...(getPaneTicker(pane) !== null
          ? [{ id: "change-ticker", label: "Change Ticker...", accelerator: paneAccelerators.tickerSearch, onSelect: () => openPaneTickerSearch(paneId) }]
          : []),
        ...tickerLinkMenuItems({
          instance: pane.instance,
          layout: visibleLayout,
          panes: pluginRegistry.panes,
          state: stateRef.current,
          persistLayout,
        }),
      ],
      actions["pane-export-csv"],
      paneAccelerators,
      (pluginRegistry.resolvePaneQuickSettings?.(paneId) ?? []).map((setting) => ({
        key: setting.key,
        label: setting.label,
        active: setting.value,
        toggle: () => handlePaneQuickSetting(paneId, setting.key, undefined),
      })),
      {
        active: transientFocusLayoutStateRef.current?.active === true && transientFocusLayoutStateRef.current.paneId === paneId,
        toggle: () => { togglePaneFullscreen(paneId); },
      },
      paneFooterMenuItems(getPaneFooter(paneId)),
      paneLayoutMoveMenu(paneId),
      () => { openPaneDocs(paneId); },
      canAsk ? () => { askAboutPane(paneId, { cover: kitMenuRectRef.current }); } : undefined,
      canReportPaneBug(nativePaneChrome || !!nativeRenderer.capturePaneImage)
        ? () => { pluginRegistry.reportPaneBug(paneId); }
        : undefined,
      nextStackTab && previousStackTab
        ? { next: () => focusPane(nextStackTab), previous: () => focusPane(previousStackTab) }
        : undefined,
      () => closePane(paneId),
    );
    const showKitMenu = () => {
      const fallbackSourceItems = withPluginContextMenuItems(context, items, pluginRegistry);
      const fallbackItems = menuItemsForFallback(fallbackSourceItems, shortcutDisplayMode);
      if (fallbackItems.length === 0) return;
      const menuWidth = actionMenuWidth(fallbackItems, width);
      const menuX = Math.max(0, Math.min(width - menuWidth, rect.x + Math.max(0, rect.width - menuWidth)));
      // Under the pane's header, or higher when that leaves the menu no room.
      const menuY = Math.max(0, Math.min(rect.y + 1, contentHeight - 2 - fallbackItems.length, contentHeight - 3));
      kitMenuRectRef.current = {
        x: menuX,
        y: menuY,
        width: menuWidth,
        height: Math.min(fallbackItems.length, Math.max(1, contentHeight - menuY - 2)) + 2,
      };
      showMenuPage({
        paneId,
        x: menuX,
        y: menuY,
        width: menuWidth,
        maxRows: Math.max(1, contentHeight - menuY - 2),
        items: fallbackItems,
        anchor: nativePaneChrome
          ? (options.keyboard ? paneMenuButtonAnchor(paneId) : paneMenuAnchor(event))
          : undefined,
      });
    };
    // A native menu opens at the pointer, which is nowhere near the pane when
    // the keyboard asked for it; the kit menu opens under the pane's button.
    if (!nativePaneChrome || options.keyboard) {
      showKitMenu();
      return;
    }
    void showContextMenu(context, items, event).then((shown) => {
      if (!shown) showKitMenu();
    });
  }, [askAboutPane, canAsk, closePane, closePaneMenu, contentHeight, desktopWindowBridge, paneExports, focusPane, getPaneTicker, getPaneTitle, handlePaneQuickSetting, nativePaneChrome, nativeRenderer, togglePaneFullscreen, openPaneDocs, openPaneSettings, openPaneTickerSearch, paneAccelerators, paneLayoutMoveMenu, paneMap, persistLayout, pluginRegistry, sharePane, shortcutDisplayMode, showContextMenu, showMenuPage, titleState, visibleLayout, width]);
  openPaneMenuRef.current = openPaneMenu;


  // The open pane menu owns the keyboard, ahead of any pane however late it mounted, and over a text field it was opened from.
  useShortcut((event) => {
    const menu = menuStateRef.current;
    if (!menu || !modalSurfaceOwnsKey(event, keybindings)) return;
    event.preventDefault();
    event.stopPropagation();
    if (nativePaneChrome) return;
    const name = event.name;
    if (name === "escape") {
      closePaneMenu();
      return;
    }
    // Left goes back to the menu a submenu came from, and Right opens one.
    if (name === "left" && menu.parent) {
      showMenuPage(menu.parent.menu, menu.parent.entryId);
      return;
    }
    const choices = menu.items.filter((item) => !item.divider);
    const index = Math.max(0, choices.findIndex((item) => item.id === hoveredMenuItemIdRef.current));
    const last = choices.length - 1;
    let next: number | null = null;
    if (matchesNavigationKey(keybindings, "down", event, { allowEditable: true, defaultMatches: name === "down" || name === "j" }) || (name === "tab" && !event.shift)) next = index >= last ? 0 : index + 1;
    else if (matchesNavigationKey(keybindings, "up", event, { allowEditable: true, defaultMatches: name === "up" || name === "k" }) || (name === "tab" && event.shift)) next = index <= 0 ? last : index - 1;
    else if (name === "home" || name === "pageup") next = 0;
    else if (name === "end" || name === "pagedown") next = last;
    if (next !== null) {
      const id = choices[next]?.id ?? null;
      hoveredMenuItemIdRef.current = id;
      setHoveredMenuItemId(id);
      return;
    }
    const item = choices[index];
    if (item && (name === "return" || name === "enter" || name === "space" || (name === "right" && item.submenu))) chooseMenuEntry(item);
  }, { phase: "capture", scope: "pane-menu", allowEditable: true });

  // A menu whose pane went away (closed from inside it, a layout switch) closes too.
  useEffect(() => {
    if (menuState && !paneMap.has(menuState.paneId)) closePaneMenu();
  }, [closePaneMenu, menuState, paneMap]);

  const {
    handleFloatingCloseMouseDown,
    handleMouse,
    handleNativeDrag,
    handleNativePaneContextMenu,
    handleNativePaneMouseDown,
    handlePaneAction,
    startNativeDividerDrag,
    startNativeDockedDrag,
    startNativeFloatingDrag,
    startNativeFloatResize,
    startNativeTabDrag,
  } = useShellPointerRuntime({
    appHeaderHeight,
    bounds,
    closePaneMenu,
    contentHeight,
    dockGeometryOptions,
    // In fullscreen the pointer only ever meets the one pane on screen: hit
    // testing the tiled rects behind it would focus a pane nobody can see.
    dockDividerLayouts: screenDividerLayouts,
    dockLeafLayouts: screenDockLeafLayouts,
    dragRuntime,
    focusPane,
    focusedPaneId,
    handleFloatingClose: closePane,
    magnetDistances,
    dropZoneMetrics,
    restoreFullscreen: exitTransientFocusLayout,
    menuState,
    nativePaneChrome,
    openPaneMenu,
    openPaneDocs,
    getPaneTitle,
    getPaneQuickSettings,
    paneMap,
    persistLayout,
    precisePointer,
    selectWindowModePane,
    setHoveredMenuItemId,
    setMenuState,
    shellRef,
    transientFocusActive: soloActive,
    updateWindowModePreviewLayout,
    visibleFloatingPanes: screenFloatingPanes,
    visibleLayout,
    width,
    windowMode,
    commandBarOpen,
  });
  const windowModeDockResizePathKey = windowMode?.focus.kind === "dock-resize"
    ? windowMode.focus.pathKey
    : null;

  return (
    <Box
      ref={shellRef}
      flexDirection="row"
      flexGrow={1}
      flexShrink={1}
      flexBasis={0}
      minWidth={0}
      minHeight={0}
      height={nativePaneChrome ? undefined : contentHeight}
      position={nativePaneChrome ? "relative" : undefined}
      overflow="hidden"
      data-gloom-role="workspace"
      {...(!nativePaneChrome
        ? {
          onMouseDown: handleMouse,
          onMouseDrag: handleMouse,
          onMouseDragEnd: handleMouse,
          onMouseUp: handleMouse,
        }
        : {})}
    >
      {/* Render nothing; give the auth commands always-mounted components with dialog access. */}
      <DeviceSignInDialogHost />
      <BrokerSignInDialogHost />
      <AuthDialogHost />
      <McpConnectDialogHost />
      <ManageNewsFeedsDialogHost />
      <FeedbackDialogHost />
      <ManualLotConflictDialogHost />
      {dataProvider && tickerRepository && (
        <FormModalHost dataProvider={dataProvider} pluginRegistry={pluginRegistry} tickerRepository={tickerRepository} />
      )}
      {/* Behind the panes, where nothing is docked: the desktop's gap between
          docked panes would show slivers of it. */}
      {screenDockLeafLayouts.length === 0 && !fullView && (
        <Box
          position="absolute"
          left={0}
          top={0}
          width={width}
          height={contentHeight}
          alignItems="center"
          justifyContent="center"
        >
          <Box flexDirection="column" alignItems="center">
            <AsciiText text="Gloom" font="wordmark" color={colors.textMuted} />
            <Box height={1} />
            {/* An empty layout starts at the command bar: a click opens it, the key is beside it. */}
            <Button
              label="Search or run a command"
              shortcut={formatAdvertisedChord(keybindings, "command-bar", shortcutDisplayMode) || undefined}
              onPress={openCommandBar}
              stopPropagation
            />
          </Box>
        </Box>
      )}

      <ShellNativeSurfaceSync
        appHeaderHeight={appHeaderHeight}
        commandBarNativeOccluder={commandBarNativeOccluder}
        contentHeight={contentHeight}
        // A setup card is drawn over the panes as a dialog is: a pixel chart would show through either.
        dialogOpen={dialogOpen || setupCardOpen}
        dockDividerLayouts={screenDividerLayouts}
        dockedPanes={screenDockedPanes}
        externalDockPreview={externalDockPreview}
        live={live}
        menuState={menuState}
        nativeWindowModePanelRect={nativeWindowModePanelRect}
        visibleFloatingPanes={screenFloatingPanes}
        width={width}
        windowModeDockMovePreview={windowModeDockMovePreview}
      />

      <ShellPaneLayers
        contentHeight={contentHeight}
        dockDividerLayouts={dockDividerLayouts}
        dockLeafLayouts={dockLeafLayouts}
        focusedPaneId={focusedPaneId}
        focusPane={focusPane}
        floatingOrder={activeLayout.floating}
        getPaneTitle={getPaneTitle}
        getPaneTicker={getPaneTicker}
        getPaneQuickSettings={getPaneQuickSettings}
        handleFloatingClose={closePane}
        handleFloatingCloseMouseDown={handleFloatingCloseMouseDown}
        handleRestoreFullscreen={(event) => {
          event?.preventDefault?.();
          event?.stopPropagation?.();
          exitTransientFocusLayout();
        }}
        handleNativeDrag={handleNativeDrag}
        handleNativePaneContextMenu={handleNativePaneContextMenu}
        handleNativePaneMouseDown={handleNativePaneMouseDown}
        handlePaneAction={handlePaneAction}
        handlePaneHelp={openPaneDocs}
        handlePaneAsk={canAsk ? askAboutPane : null}
        handlePaneTicker={openPaneTickerSearch}
        hoveredPaneId={hoveredPaneId}
        live={live}
        menuPaneId={menuState?.paneId ?? null}
        nativeContextMenu={nativeContextMenu}
        nativePaneChrome={nativePaneChrome}
        overlayOpen={overlayOpen}
        paneMap={paneMap}
        setHoveredPaneIfChanged={setHoveredPaneIfChanged}
        startNativeDividerDrag={startNativeDividerDrag}
        startNativeDockedDrag={startNativeDockedDrag}
        startNativeFloatingDrag={startNativeFloatingDrag}
        startNativeFloatResize={startNativeFloatResize}
        startNativeTabDrag={startNativeTabDrag}
        transientFocusActive={soloActive}
        transientFocusPaneId={soloPaneId}
        visibleFloatingPanes={visibleFloatingPanes}
        width={width}
        windowModeDockResizePathKey={windowModeDockResizePathKey}
        windowModePaneId={windowMode?.paneId ?? null}
      />

      {fullViews.filter((view) => view === fullView || openedFullViewIds.includes(view.id)).map((view) => (
        <FullViewSurface
          key={view.id}
          view={view}
          active={view === fullView}
          pluginRegistry={pluginRegistry}
          width={width}
          height={contentHeight}
        />
      ))}

      <ShellWindowModeOverlays
        bounds={bounds}
        contentHeight={contentHeight}
        dockGeometryOptions={dockGeometryOptions}
        dockLeafLayouts={screenDockLeafLayouts}
        focusedPaneId={focusedPaneId}
        getPaneTitle={getPaneTitle}
        live={live}
        menuOpen={!!menuState}
        nativePaneChrome={nativePaneChrome}
        nativeWindowModePanelRect={nativeWindowModePanelRect}
        overlayOpen={overlayOpen}
        paneMap={paneMap}
        visibleFloatingPanes={screenFloatingPanes}
        width={width}
        windowMode={windowMode}
        windowModeDockMovePreview={windowModeDockMovePreview}
      />

      <ShellDragOverlays
        externalDockPreview={externalDockPreview}
        live={live}
        area={bounds}
        metrics={dropZoneMetrics}
      />

      <ShellActionMenuOverlay
        menuState={menuState}
        hoveredMenuItemId={hoveredMenuItemId}
        onClose={closePaneMenu}
        onChoose={chooseMenuEntry}
        onHoverItem={setHoveredMenuItemId}
      />
    </Box>
  );
}

/**
 * Desktop menu anchor: the bottom-right of the pane's `...` button when that is
 * what was pressed, otherwise the pointer (a right-click on the title bar).
 */
function paneMenuAnchor(event?: { target?: unknown; pixelX?: number; pixelY?: number }): ActionMenuState["anchor"] {
  const target = event?.target as { closest?: (selector: string) => { getBoundingClientRect(): { right: number; bottom: number } } | null } | undefined;
  const button = target?.closest?.("[data-gloom-role=pane-action]");
  if (button) {
    const rect = button.getBoundingClientRect();
    return { x: rect.right, y: rect.bottom, placement: "bottom-end" };
  }
  if (typeof event?.pixelX === "number" && typeof event.pixelY === "number") {
    return { x: event.pixelX, y: event.pixelY, placement: "bottom-start" };
  }
  return undefined;
}
