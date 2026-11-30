import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import {
  type DockDividerLayout,
  type DockGeometryOptions,
  type DockLeafLayout,
  type FloatingRect,
  type LayoutBounds,
  type ResolvedPane,
} from "../../../../layout/pane-manager";
import type { LayoutConfig } from "../../../../types/config";
import {
  constrainFloatingRectToBounds,
  sameRect,
  type DragPreview,
  type PaneDragRectState,
  type ResizeEdges,
} from "./index";
import type { ActionMenuState } from "../action-menu-overlay";
import type { DividerPreviewState } from "../native/window-state";
import { createLiveDragStore, IDLE_DRAG, type LiveDockGeometry, type LiveDragStore } from "./live";
import type { MagnetDistances } from "./magnets";
import { sameDropZone, type DropZoneMetrics, type DropZoneState } from "./drop-zones";
import { beginLiveResize, createCatchUp } from "../../../../ui/live-resize";
import { useNativeRenderer } from "../../../../ui";
import type { WindowEditState } from "../../window-edit/mode";
import type { PaneHeaderQuickSetting } from "../../pane/header";
import { useShellActiveDrag } from "../active-drag";
import { useShellNativePointerRuntime } from "../native/pointer-runtime";
import { useShellTerminalPointerRuntime } from "../terminal-pointer-runtime";

type DragMode =
  | {
    type: "divider";
    path: Array<0 | 1>;
    axis: "horizontal" | "vertical";
    startX: number;
    startY: number;
    startRatio: number;
    bounds: LayoutBounds;
  }
  | {
    type: "pane-drag";
    paneId: string;
  } & PaneDragRectState
  | {
    type: "float-resize";
    paneId: string;
    startX: number;
    startY: number;
    origRect: FloatingRect;
    /** Omitted: the bottom-right corner. */
    edges?: ResizeEdges;
  };

export interface ShellMouseEvent {
  type: string;
  x: number;
  y: number;
  button?: number;
  /**
   * Where a drag reads the pointer, in cells: to the fraction of a cell on
   * the desktop; in the terminal the pressed cell plus the whole cells
   * travelled since.
   */
  preciseX?: number;
  preciseY?: number;
  /** Terminal, where it reports pixels: the pointer in px from the screen's corner. */
  pixelX?: number;
  pixelY?: number;
  /** Desktop: where the browser predicts the pointer a moment later, for drawing only. */
  predictedX?: number;
  predictedY?: number;
  /** Alt (Option) held: a moving or resizing pane ignores its magnets. */
  modifiers?: { alt?: boolean };
  /** Whether a later handler has claimed this pointer interaction. */
  isDefaultPrevented?: () => boolean;
  stopPropagation: () => void;
  preventDefault: () => void;
}

export interface VisibleFloatingPane {
  pane: ResolvedPane;
  rect: FloatingRect;
}

export interface ShellDragRuntimeState {
  cancelActiveDrag: () => void;
  dragRef: MutableRefObject<DragMode | null>;
  /** The release: the drag is over and what it previewed is laid out. */
  endDrag: () => void;
  hasActiveDrag: () => boolean;
  /** Positions that follow the pointer, outside React state. */
  live: LiveDragStore;
  startDrag: (drag: DragMode) => void;
  /** `dock`: on the desktop, the panes and dividers under the split, where the pointer has them. */
  updateDividerPreview: (next: DividerPreviewState | null, dock?: LiveDockGeometry | null) => void;
  updateDockPreview: (next: DragPreview | null) => void;
  /** The targets a pane on the move is over: the one on a pane, a window-edge strip. */
  updateDropZone: (next: DropZoneState | null) => void;
  updateDragFloatingRect: (next: { paneId: string; rect: FloatingRect } | null) => void;
  /** The windows a resize moves with it (shared edges), where the pointer has them. */
  updateDragPartners: (next: ReadonlyMap<string, FloatingRect> | null) => void;
}

/** Whether a moved or resized window would be drawn where it already is. */
function sameFloatingRect(a: FloatingRect, b: FloatingRect): boolean {
  return sameRect(a, b) && a.zIndex === b.zIndex;
}

function samePartners(a: ReadonlyMap<string, FloatingRect> | null, b: ReadonlyMap<string, FloatingRect> | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const [paneId, rect] of a) {
    const other = b.get(paneId);
    if (!other || !sameFloatingRect(rect, other)) return false;
  }
  return true;
}

function sameDragPreview(a: DragPreview | null, b: DragPreview | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind || !sameRect(a.rect, b.rect)) return false;
  if (a.kind === "float" && b.kind === "float") {
    return a.drop.type === b.drop.type && a.drop.targetId === b.drop.targetId
      && (a.drop.type !== "split" || (b.drop.type === "split" && a.drop.side === b.drop.side));
  }
  if (a.kind === "dock" && b.kind === "dock") {
    const [x, y] = [a.target, b.target];
    if (x.kind === "frame" && y.kind === "frame") return x.edge === y.edge;
    if (x.kind === "leaf" && y.kind === "leaf") return x.targetId === y.targetId && x.position === y.position;
    if (x.kind === "tab" && y.kind === "tab") return x.targetId === y.targetId;
  }
  return false;
}

export function useShellDragRuntimeState({
  contentHeight,
  nativePaneChrome,
  width,
}: {
  contentHeight: number;
  nativePaneChrome: boolean;
  width: number;
}): ShellDragRuntimeState {
  const dragRef = useRef<DragMode | null>(null);
  const [live] = useState(createLiveDragStore);
  // A desktop resize: the content of what it resizes catches up a few times a
  // second, and size-driven renders elsewhere wait for its end.
  const [catchUp] = useState(() => createCatchUp(() => live.catchUp()));
  const endLiveResizeRef = useRef<(() => void) | null>(null);
  // The terminal draws a drag's frames as they come, for as long as it lasts.
  const nativeRenderer = useNativeRenderer();
  const stopFollowingRef = useRef<(() => void) | null>(null);
  const finishLiveResize = useCallback(() => {
    catchUp.cancel();
    const end = endLiveResizeRef.current;
    endLiveResizeRef.current = null;
    end?.();
    const stopFollowing = stopFollowingRef.current;
    stopFollowingRef.current = null;
    stopFollowing?.();
  }, [catchUp]);
  useEffect(() => finishLiveResize, [finishLiveResize]);

  const updateDragFloatingRect = useCallback((next: { paneId: string; rect: FloatingRect } | null) => {
    const current = live.get();
    const floating = next
      ? { paneId: next.paneId, rect: constrainFloatingRectToBounds(next.rect, width, contentHeight) }
      : null;
    // The pointer reports more often than a pane changes place: a terminal
    // that reports pixels sends one for each, some eight to a cell. A report
    // that leaves the pane where it is drawn is not news, so nothing renders.
    if (floating && current.floating?.paneId === floating.paneId && sameFloatingRect(current.floating.rect, floating.rect)) return;
    // A desktop pane being moved or resized follows by restyling itself
    // (`move`); its start and end, and every terminal frame, redraw through React.
    const follows = nativePaneChrome
      && floating !== null
      && current.floating?.paneId === floating.paneId
      && (current.paneDrag?.paneId === floating.paneId || current.paneResize?.paneId === floating.paneId);
    if (follows) {
      live.move({ floating });
      if (current.paneResize?.paneId === floating.paneId) catchUp.request();
    } else {
      live.set({ floating });
    }
  }, [catchUp, contentHeight, live, nativePaneChrome, width]);

  const updateDragPartners = useCallback((next: ReadonlyMap<string, FloatingRect> | null) => {
    const current = live.get();
    if (samePartners(current.partners, next)) return;
    // Like the resized window: restyled on the desktop once they have started following.
    if (nativePaneChrome && next && current.partners && current.paneResize) live.move({ partners: next });
    else live.set({ partners: next });
  }, [live, nativePaneChrome]);

  const updateDividerPreview = useCallback((next: DividerPreviewState | null, dock: LiveDockGeometry | null = null) => {
    const current = live.get().divider;
    // The desktop divider and the panes on both sides follow by restyling
    // themselves; React hears only that it started or ended, and the panes'
    // content catches up a few times a second.
    if (nativePaneChrome && next && current?.pathKey === next.pathKey) {
      live.move({ divider: next, dock });
      if (dock) catchUp.request();
    } else {
      live.set({ divider: next, dock: next ? dock : null });
    }
  }, [catchUp, live, nativePaneChrome]);

  const updateDockPreview = useCallback((next: DragPreview | null) => {
    // Recomputed on every move; only a different target is news.
    if (sameDragPreview(live.get().dockPreview, next)) return;
    live.set({ dockPreview: next });
  }, [live]);

  const updateDropZone = useCallback((next: DropZoneState | null) => {
    if (sameDropZone(live.get().zones, next)) return;
    live.set({ zones: next });
  }, [live]);

  const startDrag = useCallback((drag: DragMode) => {
    finishLiveResize();
    dragRef.current = drag;
    if (nativePaneChrome && drag.type !== "pane-drag") endLiveResizeRef.current = beginLiveResize();
    stopFollowingRef.current = nativeRenderer.followPointer?.() ?? null;
    live.set({
      paneDrag: drag.type === "pane-drag" ? { paneId: drag.paneId, mode: drag.mode } : null,
      paneResize: drag.type === "float-resize" ? { paneId: drag.paneId } : null,
    });
  }, [finishLiveResize, live, nativePaneChrome, nativeRenderer]);

  const endDrag = useCallback(() => {
    dragRef.current = null;
    live.set({ paneDrag: null, paneResize: null, partners: null, zones: null });
    finishLiveResize();
  }, [finishLiveResize, live]);

  const cancelActiveDrag = useCallback(() => {
    dragRef.current = null;
    live.set(IDLE_DRAG);
    finishLiveResize();
  }, [finishLiveResize, live]);

  const hasActiveDrag = useCallback(() => dragRef.current != null, []);

  return {
    cancelActiveDrag,
    dragRef,
    endDrag,
    hasActiveDrag,
    live,
    startDrag,
    updateDividerPreview,
    updateDockPreview,
    updateDragFloatingRect,
    updateDragPartners,
    updateDropZone,
  };
}

interface UseShellPointerRuntimeOptions {
  appHeaderHeight: number;
  bounds: LayoutBounds;
  closePaneMenu: () => void;
  contentHeight: number;
  dockGeometryOptions: DockGeometryOptions;
  dockDividerLayouts: DockDividerLayout[];
  dockLeafLayouts: DockLeafLayout[];
  dragRuntime: ShellDragRuntimeState;
  focusPane: (paneId: string) => void;
  focusedPaneId: string | null;
  handleFloatingClose: (paneId: string) => void;
  /** How close a moving or resizing pane's edge comes to another before it sticks, in cells; null in the terminal, which has no magnets. */
  magnetDistances: MagnetDistances | null;
  /** The size of the drop targets a moving pane is offered, in cells. */
  dropZoneMetrics: DropZoneMetrics;
  restoreFullscreen: () => void;
  menuState: ActionMenuState | null;
  nativePaneChrome: boolean;
  openPaneMenu: (
    paneId: string,
    rect: LayoutBounds,
    event?: { preventDefault?: () => void; stopPropagation?: () => void },
  ) => void;
  openPaneDocs: (paneId: string) => void;
  /** A pane's title as its header shows it: the terminal finds a stack's tabs by it. */
  getPaneTitle: (pane: ResolvedPane) => string;
  /** A pane's quick settings, which take room from a stack's tabs in its terminal header. */
  getPaneQuickSettings: (paneId: string) => ReadonlyArray<Pick<PaneHeaderQuickSetting, "icon">>;
  paneMap: Map<string, ResolvedPane>;
  persistLayout: (nextLayout: LayoutConfig, options?: { pushHistory?: boolean }) => void;
  precisePointer: boolean | undefined;
  selectWindowModePane: (paneId: string) => void;
  setHoveredMenuItemId: Dispatch<SetStateAction<string | null>>;
  setMenuState: Dispatch<SetStateAction<ActionMenuState | null>>;
  /** The shell's own box: what the terminal's pointer handlers are on. */
  shellRef: { readonly current: unknown };
  transientFocusActive: boolean;
  updateWindowModePreviewLayout: (nextLayout: LayoutConfig, paneId?: string) => void;
  visibleFloatingPanes: VisibleFloatingPane[];
  visibleLayout: LayoutConfig;
  width: number;
  windowMode: WindowEditState | null;
  commandBarOpen: boolean;
}

export function useShellPointerRuntime({
  appHeaderHeight,
  bounds,
  closePaneMenu,
  contentHeight,
  dockGeometryOptions,
  dockDividerLayouts,
  dockLeafLayouts,
  dragRuntime,
  focusPane,
  focusedPaneId,
  handleFloatingClose,
  magnetDistances,
  dropZoneMetrics,
  restoreFullscreen,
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
  transientFocusActive,
  updateWindowModePreviewLayout,
  visibleFloatingPanes,
  visibleLayout,
  width,
  windowMode,
  commandBarOpen,
}: UseShellPointerRuntimeOptions) {
  const handleActiveDrag = useShellActiveDrag({
    appHeaderHeight,
    bounds,
    contentHeight,
    dockGeometryOptions,
    dockLeafLayouts,
    focusPane,
    dragRuntime,
    magnetDistances,
    dropZoneMetrics,
    nativePaneChrome,
    paneMap,
    persistLayout,
    precisePointer,
    updateWindowModePreviewLayout,
    visibleLayout,
    windowMode,
    width,
  });

  const handleMouse = useShellTerminalPointerRuntime({
    appHeaderHeight,
    closePaneMenu,
    contentHeight,
    dockDividerLayouts,
    dockLeafLayouts,
    dragRuntime,
    focusPane,
    focusedPaneId,
    handleActiveDrag,
    handleFloatingClose,
    restoreFullscreen,
    menuState,
    openPaneMenu,
    openPaneDocs,
    getPaneTitle,
    getPaneQuickSettings,
    paneMap,
    selectWindowModePane,
    setHoveredMenuItemId,
    setMenuState,
    shellRef,
    transientFocusActive,
    visibleFloatingPanes,
    floatingOrder: visibleLayout.floating,
    width,
    windowMode,
  });

  const nativePointerRuntime = useShellNativePointerRuntime({
    appHeaderHeight,
    dragRuntime,
    focusPane,
    handleActiveDrag,
    handleFloatingClose,
    menuState,
    nativePaneChrome,
    openPaneMenu,
    selectWindowModePane,
    setHoveredMenuItemId,
    setMenuState,
    transientFocusActive,
    windowMode,
    commandBarOpen,
  });

  return {
    handleMouse,
    ...nativePointerRuntime,
  };
}
