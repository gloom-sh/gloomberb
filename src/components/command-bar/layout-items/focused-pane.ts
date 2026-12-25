import {
  dockPane,
  floatPane,
  getDockedPaneIds,
  removePane,
} from "../../../layout/pane-manager";
import { paneMoveBackTarget, paneNewLayoutBlock } from "../../../layout/pane-layout-move";
import { resolveTickerForPane } from "../../../state/app/context";
import { findPaneInstance, type LayoutConfig } from "../../../types/config";
import { closedPaneNotice } from "../../layout/pane/closed-notice";
import { tf } from "../../../i18n";
import { zhOnlyTemplate, zhOnlyText } from "../../../i18n/scoped-display";
import type { ResultItem } from "../list/model";
import { WINDOW_MODE_COMMAND_OPTIONS } from "./window-mode";
import { getDesktopWindows, windowMoveTargets } from "../../../state/desktop-windows";
import { fireAndForget } from "../../../utils/fire-and-forget";
import type { CloseAll, LayoutItemsContext } from "./types";

/** The desktop app's other windows, and a new one, where the focused pane can go. */
function focusedPaneWindowMoves(paneId: string, closeAll: CloseAll): ResultItem[] {
  const windows = getDesktopWindows();
  if (!windows) return [];
  return windowMoveTargets(windows, { prefix: "pane" }).map((move) => ({
    id: `layout-move-to-window:${move.key}`,
    label: move.label,
    detail: move.detail ?? zhOnlyText("Open a window for the focused pane"),
    searchText: "screen monitor display",
    category: "Focused Pane",
    kind: "action" as const,
    action: () => {
      closeAll({ revertThemePreview: false });
      fireAndForget(windows.movePane(paneId, move.target), "desktop.movePaneToWindow");
    },
  }));
}

export function buildFocusedPaneLayoutItems({
  closeAll,
  confirmDangerousActions,
  currentLayout,
  duplicatePane,
  focusedPaneId,
  getState,
  openInlineConfirm,
  persistLayoutChange,
  pluginRegistry,
  pushRoute,
  state,
}: LayoutItemsContext): ResultItem[] {
  const focusedPane = focusedPaneId ? findPaneInstance(currentLayout, focusedPaneId) : null;
  const focusedPaneDef = focusedPane ? pluginRegistry.panes.get(focusedPane.paneId) : null;

  if (!focusedPane || !focusedPaneDef) {
    return [{
      id: "layout-no-focused-pane",
      label: zhOnlyText("No focused pane"),
      detail: zhOnlyText("Focus a pane to show pane-specific layout actions"),
      category: "Focused Pane",
      kind: "info",
      action: () => {},
    }];
  }
  const closeFocused = (layout: LayoutConfig) => {
    persistLayoutChange(removePane(layout, focusedPane.instanceId));
    pluginRegistry.notify(closedPaneNotice(focusedPane.title || focusedPaneDef.name || focusedPane.instanceId, () => persistLayoutChange(layout)));
  };

  const dockedPaneIds = getDockedPaneIds(currentLayout);
  const focusedFloating = currentLayout.floating.find((entry) => entry.instanceId === focusedPane.instanceId);
  const newLayoutBlock = paneNewLayoutBlock(
    currentLayout,
    focusedPane.instanceId,
    (instanceId) => resolveTickerForPane(state, instanceId),
  );
  const moveBack = paneMoveBackTarget(state.config, focusedPane.instanceId);

  return [
    {
      id: "layout-toggle-mode",
      label: zhOnlyText(focusedFloating ? "Return to Layout" : "Float Pane"),
      detail: zhOnlyText(focusedFloating ? "Return the focused window to the layout" : "Take the focused pane out of the layout into a floating window"),
      category: "Focused Pane",
      kind: "action",
      action: () => {
        const { width, height } = pluginRegistry.getTermSize();
        const nextLayout = focusedFloating
          ? dockPane(currentLayout, focusedPane.instanceId)
          : floatPane(currentLayout, focusedPane.instanceId, width, height, focusedPaneDef);
        persistLayoutChange(nextLayout);
        closeAll({ revertThemePreview: false });
      },
    },
    {
      id: "layout-fullscreen",
      label: zhOnlyText("Fullscreen Pane"),
      detail: zhOnlyText("Fill the window with the focused pane, or restore it"),
      // What other apps call it: maximize a window, zoom a pane.
      searchText: "maximize maximise maximized zoom full screen expand",
      commandWords: ["fullscreen", "full", "screen", "maximize", "maximise", "maximized", "zoom", "expand"],
      category: "Focused Pane",
      kind: "action",
      action: () => {
        closeAll({ revertThemePreview: false });
        pluginRegistry.togglePaneFullscreen(focusedPane.instanceId);
      },
    },
    {
      id: "layout-move-to-new-layout",
      label: zhOnlyText("Move to New Layout"),
      detail: newLayoutBlock === "only-pane"
        ? zhOnlyText("Already the only pane in this layout")
        : zhOnlyText("Give the focused pane a layout of its own that it fills"),
      searchText: "own layout tab fullscreen",
      category: "Focused Pane",
      kind: "action",
      disabled: newLayoutBlock === "only-pane" || newLayoutBlock === "detached",
      action: () => {
        closeAll({ revertThemePreview: false });
        pluginRegistry.movePaneToNewLayout(focusedPane.instanceId);
      },
    },
    ...(moveBack ? [{
      id: "layout-move-back",
      label: tf("Move Back to {layout}", { layout: moveBack.name }),
      detail: moveBack.original
        ? zhOnlyText("Return the focused pane to the layout it came from")
        : zhOnlyText("The layout it came from is gone, so it goes into this one instead"),
      category: "Focused Pane",
      kind: "action" as const,
      action: () => {
        closeAll({ revertThemePreview: false });
        pluginRegistry.movePaneBack(focusedPane.instanceId);
      },
    }] : []),
    ...focusedPaneWindowMoves(focusedPane.instanceId, closeAll),
    ...WINDOW_MODE_COMMAND_OPTIONS.map((option) => ({
      id: `layout-window-mode:${option.mode}`,
      label: zhOnlyText(option.label),
      detail: zhOnlyText(option.detail),
      category: "Focused Pane",
      kind: "action" as const,
      right: option.query,
      action: () => {
        closeAll({ revertThemePreview: false });
        pluginRegistry.openWindowMode(focusedPane.instanceId, option.mode);
      },
    })),
    {
      id: "layout-swap",
      label: zhOnlyText("Swap With…"),
      detail: dockedPaneIds.length + currentLayout.floating.length > 1
        ? zhOnlyText("Choose another pane to swap positions")
        : zhOnlyText("Need at least two panes"),
      category: "Focused Pane",
      kind: "action",
      disabled: dockedPaneIds.length + currentLayout.floating.length <= 1,
      action: () => {
        const pickerOptions = [
          ...dockedPaneIds,
          ...currentLayout.floating.map((entry) => entry.instanceId),
        ]
          .filter((paneId) => paneId !== focusedPane.instanceId)
          .map((paneId) => {
            const instance = findPaneInstance(currentLayout, paneId)!;
            const isFloating = currentLayout.floating.some((entry) => entry.instanceId === paneId);
            return {
              id: paneId,
              label: instance.title || pluginRegistry.panes.get(instance.paneId)?.name || instance.paneId,
              detail: zhOnlyText(isFloating ? "Floating window" : "In the layout"),
              description: zhOnlyText(isFloating ? "Floating window" : "In the layout"),
            };
          });
        if (pickerOptions.length === 0) return;
        pushRoute({
          kind: "picker",
          pickerId: "layout-swap",
          title: zhOnlyText("Swap With…"),
          query: "",
          selectedIdx: 0,
          hoveredIdx: null,
          options: pickerOptions,
          payload: { sourcePaneId: focusedPane.instanceId },
        });
      },
    },
    {
      id: "layout-duplicate",
      label: zhOnlyText("Duplicate Pane"),
      detail: zhOnlyText("Create another instance next to the focused pane"),
      category: "Focused Pane",
      kind: "action",
      action: () => {
        duplicatePane(focusedPane.instanceId);
        closeAll({ revertThemePreview: false });
      },
    },
    {
      id: "layout-close-pane",
      label: zhOnlyText("Close Pane"),
      detail: zhOnlyText("Remove the focused pane from the layout"),
      category: "Focused Pane",
      kind: "action",
      action: confirmDangerousActions
        ? () => {
          openInlineConfirm({
            confirmId: "layout-close-pane",
            title: zhOnlyText("Close Pane"),
            body: [zhOnlyTemplate('Close "{name}"?', { name: focusedPane.title || focusedPaneDef.name || focusedPane.instanceId })],
            confirmLabel: zhOnlyText("Close Pane"),
            cancelLabel: zhOnlyText("Back"),
            tone: "danger",
            onConfirm: () => {
              closeFocused(getState().config.layout);
            },
          });
        }
        : () => {
          closeFocused(currentLayout);
          closeAll({ revertThemePreview: false });
        },
    },
  ];
}
