import { useCallback, useRef, type Dispatch, type SetStateAction } from "react";
import {
  floatingStacks,
  type DockDividerLayout,
  type DockLeafLayout,
  type FloatingRect,
  type LayoutBounds,
  type ResolvedPane,
} from "../../../layout/pane-manager";
import {
  constrainFloatingRectToBounds,
  pointInRect,
  resolveHeaderHitAreas,
} from "./drag";
import type { ActionMenuState } from "./action-menu-overlay";
import type {
  ShellDragRuntimeState,
  ShellMouseEvent,
  VisibleFloatingPane,
} from "./drag/runtime";
import type { WindowEditState } from "../window-edit/mode";
import {
  paneHeaderTitleStart,
  terminalStackTabSpans,
  terminalHeaderTitleWidth,
  terminalHeaderTrailingWidth,
  type PaneHeaderQuickSetting,
} from "../pane/header";
import { displayWidth } from "../../../utils/format";
import { useNativeRenderer } from "../../../ui";
import { capturePointerDrag } from "../../../ui/pointer-drag";

interface UseShellTerminalPointerRuntimeOptions {
  appHeaderHeight: number;
  closePaneMenu: () => void;
  contentHeight: number;
  dockDividerLayouts: DockDividerLayout[];
  dockLeafLayouts: DockLeafLayout[];
  dragRuntime: ShellDragRuntimeState;
  focusPane: (paneId: string) => void;
  focusedPaneId: string | null;
  handleActiveDrag: (event: ShellMouseEvent) => void;
  handleFloatingClose: (paneId: string) => void;
  restoreFullscreen: () => void;
  menuState: ActionMenuState | null;
  openPaneMenu: (
    paneId: string,
    rect: LayoutBounds,
    event?: { preventDefault?: () => void; stopPropagation?: () => void },
  ) => void;
  /** The header's `?`: the pane's entry in DOCS. */
  openPaneDocs: (paneId: string) => void;
  getPaneTitle: (pane: ResolvedPane) => string;
  /** A pane's quick settings, which take room from a stack's tabs in its header. */
  getPaneQuickSettings: (paneId: string) => ReadonlyArray<Pick<PaneHeaderQuickSetting, "icon">>;
  paneMap: Map<string, ResolvedPane>;
  selectWindowModePane: (paneId: string) => void;
  setHoveredMenuItemId: Dispatch<SetStateAction<string | null>>;
  setMenuState: Dispatch<SetStateAction<ActionMenuState | null>>;
  /** The shell's own box, which these handlers are on. */
  shellRef: { readonly current: unknown };
  transientFocusActive: boolean;
  visibleFloatingPanes: VisibleFloatingPane[];
  /** The layout's floating windows in its order: a floating stack's tabs. */
  floatingOrder: readonly { instanceId: string }[];
  width: number;
  windowMode: WindowEditState | null;
}

/**
 * A press as the terminal reported it: its cell and, where the terminal
 * reports pixels, its pixel, with how many cells the drag it began has
 * travelled since.
 */
interface TerminalPress {
  x: number;
  y: number;
  pixelX: number | null;
  pixelY: number | null;
  stepX: number;
  stepY: number;
}

/** How far past the midpoint between two cells the pointer goes before a drag steps to the next, in cells. */
const TRAVEL_HOLD = 1 / 8;

/**
 * How many cells a drag has travelled on one axis: the pointer's `travel`
 * since the press, in cells, to the nearest whole one. It keeps the `step` it
 * was at until the pointer is an eighth of a cell past the midpoint to the
 * next, so a hand resting on a midpoint does not flick a pane between two
 * cells.
 *
 * A terminal that reports pixels gives the travel to the pixel, so what is
 * dragged follows once the pointer is a little over half a cell along,
 * whichever part of its cell the press was in, and is never further than that
 * from where it was grabbed. Counting the cells the pointer entered instead
 * (all a terminal that reports cells can do) moves it after anything from a
 * pixel to a whole cell of travel one way, and the rest of the cell the other.
 */
function travelStep(step: number, travel: number): number {
  return Math.abs(travel - step) <= 0.5 + TRAVEL_HOLD ? step : Math.round(travel);
}

function getVisibleFloatingRect(
  visibleRect: FloatingRect,
  paneId: string,
  dragFloatingRect: { paneId: string; rect: FloatingRect } | null,
  width: number,
  contentHeight: number,
): FloatingRect {
  return dragFloatingRect?.paneId === paneId
    ? constrainFloatingRectToBounds(dragFloatingRect.rect, width, contentHeight)
    : visibleRect;
}

/**
 * The tab of a stack whose title is `x` cells into its header's title, laid
 * out as the header lays it out (`terminalStackTabSpans`) in a header `width` wide
 * that shows `shown`.
 */
function stackTabAt(
  stack: readonly string[],
  shown: string,
  x: number,
  header: { width: number; framed: boolean; corner: boolean },
  paneMap: Map<string, ResolvedPane>,
  getPaneTitle: (pane: ResolvedPane) => string,
  getPaneQuickSettings: (paneId: string) => ReadonlyArray<Pick<PaneHeaderQuickSetting, "icon">>,
): string | null {
  const titles = stack.map((id) => {
    const pane = paneMap.get(id);
    return pane ? getPaneTitle(pane) : id;
  });
  const trailing = terminalHeaderTrailingWidth(getPaneQuickSettings(shown), paneMap.get(shown)?.instance.locked === true, true);
  const titleWidth = terminalHeaderTitleWidth(header.width, { framed: header.framed, corner: header.corner, trailing });
  const span = terminalStackTabSpans(titles, stack.indexOf(shown), titleWidth)
    .find((candidate) => x >= candidate.start && x < candidate.start + displayWidth(candidate.text));
  return span ? stack[span.index]! : null;
}

function sortedFloatingPanes(visibleFloatingPanes: VisibleFloatingPane[]): VisibleFloatingPane[] {
  return [...visibleFloatingPanes].sort((a, b) => (b.pane.floating?.zIndex ?? 50) - (a.pane.floating?.zIndex ?? 50));
}

function consumeEvent(event: ShellMouseEvent): void {
  event.stopPropagation();
  event.preventDefault();
}

export function useShellTerminalPointerRuntime({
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
  floatingOrder,
  width,
  windowMode,
}: UseShellTerminalPointerRuntimeOptions) {
  const {
    live,
    startDrag: startShellDrag,
    updateDividerPreview,
    updateDragFloatingRect,
  } = dragRuntime;
  const nativeRenderer = useNativeRenderer();
  const pressRef = useRef<TerminalPress | null>(null);
  // A drag the shell starts is the shell's until the release: every report
  // comes here, wherever the pointer goes. Left to itself the renderer sends
  // them to whatever the pointer was over at the first one, as often as not a
  // line of the pane's own text. A resize that redraws that text away leaves
  // them going to nothing, and the window stops at its first step until the
  // release; a pane whose numbers change under a divider drag does the same.
  const startDrag = useCallback((drag: Parameters<typeof startShellDrag>[0]) => {
    capturePointerDrag(nativeRenderer, shellRef.current);
    startShellDrag(drag);
  }, [nativeRenderer, shellRef, startShellDrag]);

  return useCallback((event: ShellMouseEvent) => {
    const shellY = event.y - appHeaderHeight;
    // A press above the shell is not its own. A drag it began goes on wherever
    // the pointer is: over the header a pane is against the top edge, and a
    // release there still lands it.
    if (event.type === "down" && shellY < 0) return;
    // Where the pointer has a drag, in whole cells: the pressed cell plus the
    // cells travelled since (`travelStep`), or the cell it is in when the
    // terminal reports no pixels.
    let preciseX = event.x;
    let preciseY = event.y;
    if (event.type === "down") {
      pressRef.current = { x: event.x, y: event.y, pixelX: event.pixelX ?? null, pixelY: event.pixelY ?? null, stepX: 0, stepY: 0 };
    } else {
      const press = pressRef.current;
      const resolution = nativeRenderer.resolution;
      const cellWidth = resolution ? resolution.width / Math.max(1, nativeRenderer.terminalWidth) : 0;
      const cellHeight = resolution ? resolution.height / Math.max(1, nativeRenderer.terminalHeight) : 0;
      if (press && press.pixelX !== null && press.pixelY !== null && event.pixelX != null && event.pixelY != null && cellWidth > 0 && cellHeight > 0) {
        press.stepX = travelStep(press.stepX, (event.pixelX - press.pixelX) / cellWidth);
        press.stepY = travelStep(press.stepY, (event.pixelY - press.pixelY) / cellHeight);
        preciseX = press.x + press.stepX;
        preciseY = press.y + press.stepY;
      }
    }
    const preciseShellY = preciseY - appHeaderHeight;
    // The same event as the drag reads it: the pointer where its travel puts it.
    const continueDrag = () => handleActiveDrag({
      type: event.type,
      x: event.x,
      y: event.y,
      button: event.button,
      preciseX,
      preciseY,
      modifiers: event.modifiers,
      stopPropagation: () => event.stopPropagation(),
      preventDefault: () => event.preventDefault(),
    });

    const beginFloatResize = (paneId: string, rect: FloatingRect) => {
      const origRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      startDrag({ type: "float-resize", paneId, startX: preciseX, startY: preciseShellY, origRect });
      updateDragFloatingRect({ paneId, rect: origRect });
    };

    const tryDividerDrag = (): boolean => {
      for (const divider of dockDividerLayouts) {
        if (!pointInRect(divider.rect, event.x, shellY)) continue;
        startDrag({
          type: "divider",
          path: divider.path,
          axis: divider.axis,
          startX: preciseX,
          startY: preciseShellY,
          startRatio: divider.ratio,
          bounds: divider.bounds,
        });
        updateDividerPreview({ pathKey: divider.path.join("."), rect: divider.rect, ratio: divider.ratio });
        consumeEvent(event);
        return true;
      }
      return false;
    };

    const handleHeaderDown = (
      paneId: string,
      rect: LayoutBounds,
      relativeX: number,
      floating: boolean,
      stack: readonly string[] | undefined,
    ) => {
      const isFocused = focusedPaneId === paneId;
      const headerAreas = resolveHeaderHitAreas(rect.width, {
        floating,
        focused: isFocused,
        fullscreen: transientFocusActive,
      });
      if (event.button === 2) {
        openPaneMenu(paneId, rect, event);
        return;
      }
      if ((floating || transientFocusActive) && headerAreas.closeStart != null && relativeX >= headerAreas.closeStart && relativeX < rect.width) {
        if (transientFocusActive) restoreFullscreen();
        else handleFloatingClose(paneId);
        consumeEvent(event);
        return;
      }
      if (headerAreas.actionStart != null && relativeX >= headerAreas.actionStart
        && (headerAreas.closeStart == null || relativeX < headerAreas.closeStart)) {
        openPaneMenu(paneId, rect, event);
        consumeEvent(event);
        return;
      }
      if (headerAreas.helpStart != null && headerAreas.actionStart != null
        && relativeX >= headerAreas.helpStart && relativeX < headerAreas.actionStart) {
        openPaneDocs(paneId);
        consumeEvent(event);
        return;
      }
      if (transientFocusActive) {
        consumeEvent(event);
        return;
      }
      const framed = floating || isFocused;
      const tabId = stack
        ? stackTabAt(stack, paneId, relativeX - paneHeaderTitleStart(framed), {
          width: rect.width,
          framed,
          corner: floating,
        }, paneMap, getPaneTitle, getPaneQuickSettings)
        : null;
      const origRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      startDrag({
        type: "pane-drag",
        paneId: tabId ?? paneId,
        mode: floating ? (tabId ? "tab" : "floating") : "docked",
        startX: preciseX,
        startY: preciseShellY,
        origRect,
      });
      if (floating && !tabId) updateDragFloatingRect({ paneId, rect: origRect });
      consumeEvent(event);
    };

    if (windowMode) {
      if (event.type !== "down") {
        continueDrag();
        consumeEvent(event);
        return;
      }
      if (menuState) closePaneMenu();

      for (const { pane, rect: visibleRect } of sortedFloatingPanes(visibleFloatingPanes)) {
        const paneId = pane.instance.instanceId;
        const rect = getVisibleFloatingRect(visibleRect, paneId, live.get().floating, width, contentHeight);
        if (!pointInRect(rect, event.x, shellY)) continue;
        selectWindowModePane(paneId);
        if (event.x - rect.x >= rect.width - 2 && shellY - rect.y >= rect.height - 1) {
          beginFloatResize(paneId, rect);
        }
        consumeEvent(event);
        return;
      }

      if (!transientFocusActive && tryDividerDrag()) return;

      for (const leaf of dockLeafLayouts) {
        if (!pointInRect(leaf.rect, event.x, shellY)) continue;
        selectWindowModePane(leaf.instanceId);
        consumeEvent(event);
        return;
      }

      consumeEvent(event);
      return;
    }

    if (event.type === "down") {
      if (menuState) {
        setMenuState(null);
        setHoveredMenuItemId(null);
      }

      for (const { pane, rect: visibleRect } of sortedFloatingPanes(visibleFloatingPanes)) {
        const paneId = pane.instance.instanceId;
        const rect = getVisibleFloatingRect(visibleRect, paneId, live.get().floating, width, contentHeight);
        if (!pointInRect(rect, event.x, shellY)) continue;
        const relativeX = event.x - rect.x;
        const relativeY = shellY - rect.y;
        focusPane(paneId);
        if (relativeY === 0) {
          const stack = floatingStacks(visibleFloatingPanes.map((entry) => entry.pane.floating!), floatingOrder).get(paneId);
          handleHeaderDown(paneId, rect, relativeX, true, stack);
          return;
        }
        if (!transientFocusActive && relativeX >= rect.width - 2 && relativeY >= rect.height - 1) {
          beginFloatResize(paneId, rect);
          consumeEvent(event);
          return;
        }
        return;
      }

      if (tryDividerDrag()) return;

      for (const leaf of dockLeafLayouts) {
        if (!pointInRect(leaf.rect, event.x, shellY)) continue;
        if (!paneMap.get(leaf.instanceId)) continue;
        focusPane(leaf.instanceId);
        if (shellY - leaf.rect.y === 0) {
          handleHeaderDown(leaf.instanceId, leaf.rect, event.x - leaf.rect.x, false, leaf.stack);
        }
        return;
      }

      return;
    }

    continueDrag();
  }, [
    appHeaderHeight,
    closePaneMenu,
    contentHeight,
    dockDividerLayouts,
    dockLeafLayouts,
    focusPane,
    floatingOrder,
    focusedPaneId,
    getPaneQuickSettings,
    getPaneTitle,
    handleActiveDrag,
    handleFloatingClose,
    live,
    nativeRenderer,
    restoreFullscreen,
    menuState,
    openPaneMenu,
    openPaneDocs,
    paneMap,
    selectWindowModePane,
    setHoveredMenuItemId,
    setMenuState,
    startDrag,
    transientFocusActive,
    updateDividerPreview,
    updateDragFloatingRect,
    visibleFloatingPanes,
    windowMode,
    width,
  ]);
}
