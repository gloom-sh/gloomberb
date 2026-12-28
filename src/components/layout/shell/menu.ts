import type { DesktopWindowBridge } from "../../../types/desktop-window";
import {
  applyDrop,
  floatPane,
  removePane,
  type ResolvedPane,
} from "../../../layout/pane-manager";
import type { PluginRegistry } from "../../../plugins/registry";
import type { LayoutConfig } from "../../../types/config";
import { isPaneLocked, setPaneLocked } from "../../../pane-settings";
import { contextMenuDivider, type ContextMenuItem } from "../../../types/context-menu";
import { pluginContextMenuSlot } from "../../../ui/context-menu";
import { paneHintTitle, type CombinedPaneFooter } from "../pane/footer/model";
import type { ShortcutDisplayMode } from "../../../utils/shortcut-labels";
import { formatShortcutForHost } from "../../../app/keybindings";
import { PANE_MANAGEMENT_ACCELERATORS, type PaneManagementAccelerators } from "./shortcuts";
import { t, tf } from "../../../i18n";
import { displayWidth } from "../../../utils/format";
import { fireAndForget } from "../../../utils/fire-and-forget";
import { getDesktopWindows, windowMoveTargets } from "../../../state/desktop-windows";

const MENU_MIN_WIDTH = 18;
const MENU_MAX_WIDTH = 44;

export const MENU_Z_INDEX = 10_000;

/** The pane menu entry that opens Report a Bug, in the main window's and a popped-out window's menu. */
export const REPORT_BUG_MENU_LABEL = "Report a Bug";

/** One row of the kit pane menu; a divider row is skipped by the keyboard. */
export interface PaneMenuEntry {
  id: string;
  label: string;
  accelerator?: string;
  checked?: boolean;
  divider?: boolean;
  /** See ContextMenuActionItem.remoteScope. */
  remoteScope?: string;
  /** Choosing it shows these in the menu's place, with a way back. */
  submenu?: PaneMenuEntry[];
  action: () => void;
}

/** The first row of a submenu, which goes back to the menu it came from. */
export const MENU_BACK_ID = "menu:back";

/** A pane's header toggle (a quick setting), repeated in its menu so the keyboard reaches it. */
export interface PaneMenuQuickSetting {
  key: string;
  label: string;
  active: boolean;
  toggle: () => void;
}

/** Move to New Layout and Move Back as the pane menu offers them; either may be absent. */
export interface PaneMenuLayoutMove {
  /** Absent when the pane is alone in its layout. */
  moveToNewLayout?: () => void;
  /** Present when the pane was moved here from another layout. */
  moveBack?: { layoutName: string; onSelect: () => void };
}

/**
 * The pane's own actions at the top of its menu: every footer hint with its key, a footer shortcut
 * such as `!`, then what the pane's kit controls add (sort, filters, tabs).
 */
export function paneFooterMenuItems(footer: CombinedPaneFooter | undefined): ContextMenuItem[] {
  if (!footer) return [];
  const items: ContextMenuItem[] = [];
  for (const hint of footer.hints) {
    if (hint.disabled || !hint.onPress) continue;
    const onPress = hint.onPress;
    items.push({
      id: `pane-hint:${hint.id}`,
      label: paneHintTitle(hint),
      accelerator: hint.key,
      onSelect: () => onPress(),
      ...(hint.remoteScope ? { remoteScope: hint.remoteScope } : {}),
    });
  }
  for (const segment of footer.info) {
    if (segment.disabled || !segment.onPress || !segment.shortcut) continue;
    items.push({
      id: `pane-segment:${segment.id}`,
      label: segment.label ?? segment.title ?? segment.parts.map((part) => part.text).join(" "),
      accelerator: segment.shortcut,
      onSelect: segment.onPress,
    });
  }
  // A kit item for a key the pane already lists (its own "/ search") would repeat it.
  const listedKeys = new Set(items.flatMap((item) => (item.type === "divider" || !item.accelerator ? [] : [item.accelerator])));
  const kitItems = footer.menu.filter((item) => item.type === "divider" || !item.accelerator || !listedKeys.has(item.accelerator));
  if (kitItems.some((item) => item.type !== "divider")) {
    if (items.length > 0) items.push(contextMenuDivider("pane:footer-menu-divider"));
    items.push(...kitItems);
  }
  return items;
}

export function menuForPane(
  pane: ResolvedPane,
  layout: LayoutConfig,
  width: number,
  contentHeight: number,
  pluginRegistry: PluginRegistry,
  persistLayout: (nextLayout: LayoutConfig, options?: { pushHistory?: boolean }) => void,
  focusPane: (paneId: string) => void,
  openPaneSettings: (paneId: string) => void,
  desktopWindowBridge?: DesktopWindowBridge,
  copyPaneScreenshot?: (paneId: string) => void | Promise<void>,
  sharePane?: () => void | Promise<void>,
  linkItems: ContextMenuItem[] = [],
  exportPaneCsv?: (paneId: string) => void | Promise<void>,
  accelerators: PaneManagementAccelerators = PANE_MANAGEMENT_ACCELERATORS,
  quickSettings: PaneMenuQuickSetting[] = [],
  fullscreen?: { active: boolean; toggle: () => void },
  paneItems: ContextMenuItem[] = [],
  layoutMove: PaneMenuLayoutMove = {},
  /** The pane's entry in DOCS, the same as the `?` in its header. */
  openDocs?: () => void,
  /** A new Ask Gloom conversation with this pane attached, the same as the button beside the `?`. */
  askGloom?: () => void,
  /** Report a Bug: the pane's picture and a line to #bugs; absent where it cannot be posted or pictured. */
  reportBug?: () => void,
  /** The pane is a tab of a stack: show the next or the previous tab. */
  stackTabs?: { next: () => void; previous: () => void },
  /** Closes the pane; the shell's own also offers the way back. */
  closePane: () => void = () => persistLayout(removePane(layout, pane.instance.instanceId)),
): ContextMenuItem[] {
  const paneId = pane.instance.instanceId;
  // Popped-out panes belong to the main window; elsewhere a pane moves to a window instead.
  const windows = getDesktopWindows();
  const popOut = desktopWindowBridge?.kind === "main" && (!windows || windows.windowId === "main") ? desktopWindowBridge.popOutPane : undefined;
  const locked = isPaneLocked(pane.instance);

  const share: ContextMenuItem[] = [];
  if (sharePane) share.push({ id: "share-pane", label: "Share Link", accelerator: accelerators.share, onSelect: sharePane });
  if (copyPaneScreenshot) {
    share.push({ id: "copy-screenshot", label: "Copy Screenshot", accelerator: accelerators.copyScreenshot, onSelect: () => copyPaneScreenshot(paneId) });
  }
  if (exportPaneCsv) {
    share.push({ id: "export-csv", label: "Export CSV", accelerator: accelerators.exportCsv, onSelect: () => exportPaneCsv(paneId) });
  }
  if (reportBug) share.push(contextMenuDivider("pane:report-divider"), { id: "report-bug", label: REPORT_BUG_MENU_LABEL, onSelect: reportBug });

  const arrange: ContextMenuItem[] = [];
  if (stackTabs) {
    arrange.push(
      { id: "stack-next-tab", label: "Next Tab", accelerator: accelerators.nextTab, onSelect: stackTabs.next },
      { id: "stack-prev-tab", label: "Previous Tab", accelerator: accelerators.prevTab, onSelect: stackTabs.previous },
      contextMenuDivider("pane:stack-divider"),
    );
  }
  if (layoutMove.moveToNewLayout) {
    arrange.push({ id: "move-to-new-layout", label: "Move to New Layout", accelerator: accelerators.newLayout, onSelect: layoutMove.moveToNewLayout });
  }
  if (layoutMove.moveBack) {
    arrange.push({
      id: "move-back",
      label: tf("Move Back to {layout}", { layout: layoutMove.moveBack.layoutName }),
      // The shortcut moves a pane back only when it is alone, where Move to New Layout is not offered.
      accelerator: layoutMove.moveToNewLayout ? undefined : accelerators.newLayout,
      onSelect: layoutMove.moveBack.onSelect,
    });
  }
  if (windows) {
    for (const move of windowMoveTargets(windows, { prefix: "pane" })) {
      arrange.push({
        id: `move-to-window:${move.key}`,
        label: move.label,
        onSelect: () => { fireAndForget(windows.movePane(paneId, move.target), "desktop.movePaneToWindow"); },
      });
    }
  }
  arrange.push(
    { id: "window-move-mode", label: "Move Window...", accelerator: accelerators.windowMode, onSelect: () => pluginRegistry.openWindowMode(paneId, "move") },
    { id: "window-resize-mode", label: "Resize Window...", accelerator: accelerators.windowResizeMode, onSelect: () => pluginRegistry.openWindowMode(paneId, "resize") },
    contextMenuDivider("pane:lock-divider"),
    // The label carries the state: the terminal menu has no checkmark column.
    { id: "toggle-pane-lock", label: locked ? "Unlock Pane" : "Lock Pane", onSelect: () => persistLayout(setPaneLocked(layout, paneId, !locked)) },
  );

  // The callers drop the dividers of a section that came out empty.
  // What the pane does, then what it is about, then what the app does with it: help, sharing, its place, and closing it last.
  const items: ContextMenuItem[] = [
    ...paneItems,
    contextMenuDivider("pane:own-actions-divider"),
    ...quickSettings.map((setting): ContextMenuItem => ({
      id: `quick-setting:${setting.key}`,
      label: setting.label,
      checked: setting.active,
      onSelect: setting.toggle,
    })),
    contextMenuDivider("pane:quick-settings-divider"),
    ...linkItems,
    contextMenuDivider("pane:link-divider"),
  ];
  if (pluginRegistry.hasPaneSettings(paneId)) {
    items.push({ id: "settings", label: "Settings", accelerator: accelerators.settings, onSelect: () => openPaneSettings(paneId) });
  }
  if (openDocs) items.push({ id: "pane-docs", label: "Docs", onSelect: openDocs });
  if (askGloom) items.push({ id: "ask-gloom", label: "Ask Gloom", accelerator: accelerators.ask, onSelect: askGloom });
  items.push(contextMenuDivider("pane:share-divider"));
  if (share.length > 0) items.push({ id: "share-menu", label: "Share", submenu: share });
  // Plugin actions sit with sharing and exporting.
  items.push(pluginContextMenuSlot("pane"), contextMenuDivider("pane:layout-divider"));
  if (fullscreen) {
    items.push({
      id: "toggle-fullscreen",
      label: fullscreen.active ? "Exit Fullscreen" : "Fullscreen",
      accelerator: accelerators.fullscreen,
      onSelect: fullscreen.toggle,
    });
  }
  items.push(pane.floating
    ? {
      id: "dock",
      label: "Return to Layout",
      accelerator: accelerators.toggleFloating,
      onSelect: () => {
        persistLayout(applyDrop(layout, paneId, { kind: "frame", edge: "right" }));
        focusPane(paneId);
      },
    }
    : {
      id: "float",
      label: "Float Pane",
      accelerator: accelerators.toggleFloating,
      onSelect: () => {
        persistLayout(floatPane(layout, paneId, width, contentHeight, pane.def));
        focusPane(paneId);
      },
    });
  if (popOut) {
    items.push({ id: "pop-out", label: "Pop Out", accelerator: accelerators.popOut, onSelect: () => { fireAndForget(popOut(paneId), "desktop.popOutPane"); } });
  }
  items.push(
    { id: "arrange-menu", label: "Arrange", submenu: arrange },
    contextMenuDivider("pane:close-divider"),
    { id: "close-pane", label: "Close Pane", accelerator: accelerators.close, onSelect: closePane },
  );
  return items;
}

/** A submenu as a page in its menu's place: its own name leads back. */
function menuPage(label: string, items: PaneMenuEntry[]): PaneMenuEntry[] {
  return [
    { id: MENU_BACK_ID, label: `\u2039 ${t(label)}`, action: () => {} },
    { id: "menu:back-divider", label: "", divider: true, action: () => {} },
    ...items,
  ];
}

export function menuItemsForFallback(
  items: ContextMenuItem[],
  shortcutDisplayMode: ShortcutDisplayMode,
): PaneMenuEntry[] {
  return items.flatMap((item, index): PaneMenuEntry[] => {
    if (item.type === "divider") return [{ id: item.id ?? `divider:${index}`, label: "", divider: true, action: () => {} }];
    if (item.type === "role" || item.enabled === false || item.hidden === true) return [];
    const submenu = item.submenu ? menuItemsForFallback(item.submenu, shortcutDisplayMode) : [];
    if (!item.onSelect && submenu.length === 0) return [];
    return [{
      id: item.id,
      label: item.label,
      checked: item.checked,
      accelerator: submenu.length > 0 ? "\u203a" : item.accelerator
        ? formatShortcutForHost(item.accelerator, shortcutDisplayMode)
        : undefined,
      ...(submenu.length > 0 ? { submenu: menuPage(item.label, submenu) } : {}),
      ...(item.remoteScope ? { remoteScope: item.remoteScope } : {}),
      action: () => { void item.onSelect?.(); },
    }];
  });
}

export function actionMenuWidth(
  items: Array<{ label: string; accelerator?: string; checked?: boolean; divider?: boolean }>,
  availableWidth: number,
): number {
  const requested = Math.max(
    MENU_MIN_WIDTH,
    ...items.map((item) => (
      (item.checked === undefined ? 0 : 4)
      + displayWidth(t(item.label))
      + (item.accelerator ? displayWidth(item.accelerator) + 3 : 0)
      + 2
    )),
  );
  return Math.max(MENU_MIN_WIDTH, Math.min(MENU_MAX_WIDTH, availableWidth, requested));
}
