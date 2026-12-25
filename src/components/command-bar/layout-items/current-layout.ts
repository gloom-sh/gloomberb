import {
  removeFloatingPanes,
  tidyWindows,
} from "../../../layout/pane-manager";
import {
  DEFAULT_LAYOUT,
  cloneLayout,
  type SavedLayout,
} from "../../../types/config";
import { groupIdFor } from "../../layout/status-bar-groups";
import type { ResultItem } from "../list/model";
import type { CloseAll, LayoutItemsContext } from "./types";
import { getDesktopWindows, layoutMoveTargets } from "../../../state/desktop-windows";
import { fireAndForget } from "../../../utils/fire-and-forget";
import { getLanguage } from "../../../i18n";
import { zhOnlyTemplate, zhOnlyText } from "../../../i18n/scoped-display";

/** The desktop app's other windows, and a new one, where the current layout tab can go. */
function layoutWindowMoves(layoutId: string | undefined, tabCount: number, closeAll: CloseAll): ResultItem[] {
  const windows = getDesktopWindows();
  if (!windows || !layoutId) return [];
  return layoutMoveTargets(windows, tabCount).map((move) => ({
    id: `layout-move-to-window:${move.key}`,
    label: move.label,
    detail: move.detail ?? zhOnlyText("Open a window for the current layout tab"),
    searchText: "screen monitor display",
    category: "Current Layout",
    kind: "action" as const,
    action: () => {
      closeAll({ revertThemePreview: false });
      fireAndForget(windows.moveLayout(layoutId, move.target), "desktop.moveLayoutToWindow");
    },
  }));
}

/**
 * The saved layouts drawn in the same run of status bar tabs as `index`, in tab
 * order. The bar groups tabs by owner (personal, then each team), so moving a
 * tab only ever trades places inside its own group.
 */
function layoutTabGroupIndexes(layouts: readonly SavedLayout[], index: number): number[] {
  const layout = layouts[index];
  if (!layout) return [];
  const groupId = groupIdFor(layout);
  return layouts.flatMap((entry, entryIndex) => (groupIdFor(entry) === groupId ? [entryIndex] : []));
}

export function buildCurrentLayoutItems({
  closeAll,
  confirmDangerousActions,
  currentLayout,
  dispatch,
  getState,
  openBuiltInWorkflow,
  openInlineConfirm,
  persistLayoutChange,
  pluginRegistry,
  state,
}: LayoutItemsContext): ResultItem[] {
  const layoutHistory = state.layoutHistory[state.config.activeLayoutIndex];
  const floatingPaneCount = currentLayout.floating.length;
  const floatingPaneLabel = floatingPaneCount === 1 ? "floating pane" : "floating panes";
  const activeLayoutIndex = state.config.activeLayoutIndex;
  const tabGroup = layoutTabGroupIndexes(state.config.layouts, activeLayoutIndex);
  const tabPosition = tabGroup.indexOf(activeLayoutIndex);
  // The bar stays open so Enter can move the tab again; the position on the
  // right is the feedback when the status bar is hidden.
  const moveLayoutTab = (direction: -1 | 1): ResultItem => {
    const toIndex = tabPosition < 0 ? undefined : tabGroup[tabPosition + direction];
    const side = direction < 0 ? "left" : "right";
    const sideLabel = getLanguage() === "zh-CN" ? (direction < 0 ? "左" : "右") : side;
    return {
      id: `layout-move-${side}`,
      label: zhOnlyText(direction < 0 ? "Move Layout Left" : "Move Layout Right"),
      detail: toIndex === undefined
        ? zhOnlyText(direction < 0 ? "Already the first layout tab" : "Already the last layout tab")
        : zhOnlyTemplate("Trade places with the layout tab to the {side}", { side: sideLabel }),
      category: "Current Layout",
      kind: "action",
      right: tabPosition < 0 ? undefined : `${tabPosition + 1}/${tabGroup.length}`,
      disabled: toIndex === undefined,
      action: () => {
        if (toIndex === undefined) return;
        dispatch({ type: "REORDER_LAYOUT", fromIndex: activeLayoutIndex, toIndex });
      },
    };
  };

  return [
    {
      id: "layout-undo",
      label: zhOnlyText("Undo Layout Change"),
      detail: zhOnlyText((layoutHistory?.past.length ?? 0) > 0 ? "Restore the previous layout state" : "No previous layout state"),
      category: "Current Layout",
      kind: "action",
      disabled: (layoutHistory?.past.length ?? 0) === 0,
      action: () => {
        if ((layoutHistory?.past.length ?? 0) === 0) return;
        dispatch({ type: "UNDO_LAYOUT" });
        closeAll({ revertThemePreview: false });
      },
    },
    {
      id: "layout-redo",
      label: zhOnlyText("Redo Layout Change"),
      detail: zhOnlyText((layoutHistory?.future.length ?? 0) > 0 ? "Reapply the next layout state" : "No later layout state"),
      category: "Current Layout",
      kind: "action",
      disabled: (layoutHistory?.future.length ?? 0) === 0,
      action: () => {
        if ((layoutHistory?.future.length ?? 0) === 0) return;
        dispatch({ type: "REDO_LAYOUT" });
        closeAll({ revertThemePreview: false });
      },
    },
    {
      id: "layout-reset",
      label: zhOnlyText("Reset Current Layout"),
      detail: zhOnlyText("Restore the default two-pane layout"),
      category: "Current Layout",
      kind: "action",
      action: confirmDangerousActions
        ? () => {
          openInlineConfirm({
            confirmId: "layout-reset",
            title: zhOnlyText("Reset Current Layout"),
            body: [zhOnlyText("Reset the current layout to the default two-pane arrangement?")],
            confirmLabel: zhOnlyText("Reset Layout"),
            cancelLabel: zhOnlyText("Back"),
            tone: "danger",
            onConfirm: () => {
              persistLayoutChange(cloneLayout(DEFAULT_LAYOUT));
            },
          });
        }
        : () => {
          persistLayoutChange(cloneLayout(DEFAULT_LAYOUT));
          closeAll({ revertThemePreview: false });
        },
    },
    {
      id: "layout-gridlock",
      label: zhOnlyText("Tidy Windows"),
      detail: currentLayout.floating.length > 0
        ? zhOnlyText("Infer a tiled layout from the current window positions")
        : zhOnlyText("Retile all panes from their current arrangement"),
      category: "Current Layout",
      kind: "action",
      action: () => {
        tidyWindows({
          layout: currentLayout,
          size: pluginRegistry.getTermSize(),
          paneTypes: pluginRegistry.panes,
          apply: persistLayoutChange,
          notify: pluginRegistry.notify,
          onRevert: () => dispatch({ type: "UNDO_LAYOUT" }),
        });
        closeAll({ revertThemePreview: false });
      },
    },
    {
      id: "layout-close-all-floating",
      label: zhOnlyText("Close All Floating Panes"),
      detail: floatingPaneCount > 0
        ? zhOnlyTemplate("Remove {count} {panes} from the current layout", { count: floatingPaneCount, panes: zhOnlyText(floatingPaneLabel) })
        : zhOnlyText("No floating panes in the current layout"),
      category: "Current Layout",
      kind: "action",
      disabled: floatingPaneCount === 0,
      action: confirmDangerousActions
        ? () => {
          if (floatingPaneCount === 0) return;
          openInlineConfirm({
            confirmId: "layout-close-all-floating",
            title: zhOnlyText("Close All Floating Panes"),
            body: [zhOnlyTemplate("Close {count} {panes}?", { count: floatingPaneCount, panes: zhOnlyText(floatingPaneLabel) })],
            confirmLabel: zhOnlyText("Close Floating Panes"),
            cancelLabel: zhOnlyText("Back"),
            tone: "danger",
            onConfirm: () => {
              persistLayoutChange(removeFloatingPanes(getState().config.layout));
            },
          });
        }
        : () => {
          if (floatingPaneCount === 0) return;
          persistLayoutChange(removeFloatingPanes(currentLayout));
          closeAll({ revertThemePreview: false });
        },
    },
    {
      id: "layout-rename",
      label: zhOnlyText("Rename Layout"),
      detail: zhOnlyText("Change the current saved layout name"),
      searchText: "preset",
      category: "Current Layout",
      kind: "action",
      action: () => openBuiltInWorkflow("rename-layout"),
    },
    moveLayoutTab(-1),
    moveLayoutTab(1),
    ...layoutWindowMoves(state.config.layouts[activeLayoutIndex]?.id, state.config.layouts.length, closeAll),
    {
      id: "layout-duplicate-layout",
      label: zhOnlyText("Duplicate Layout"),
      detail: zhOnlyText("Create a copy of the current layout"),
      category: "Current Layout",
      kind: "action",
      action: () => {
        dispatch({ type: "DUPLICATE_LAYOUT", index: state.config.activeLayoutIndex });
        closeAll({ revertThemePreview: false });
      },
    },
    {
      id: "layout-new",
      label: zhOnlyText("New Layout"),
      detail: zhOnlyText("Create a fresh saved layout"),
      searchText: "add workspace",
      commandWords: ["new"],
      category: "Current Layout",
      kind: "action",
      action: () => openBuiltInWorkflow("new-layout"),
    },
    {
      id: "layout-add-desk",
      label: zhOnlyText("Add a Desk"),
      detail: zhOnlyText("A ready-made layout for equities, options, futures, rates, FX or trading"),
      searchText: "desk add workspace template starter",
      category: "Current Layout",
      kind: "action",
      right: "DESK",
      action: () => dispatch({ type: "SET_COMMAND_BAR", open: true, query: "DESK " }),
    },
  ];
}
