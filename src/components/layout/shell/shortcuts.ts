import type { KeyEventLike } from "../../../react/input";
import {
  advertisedChord,
  getDefaultKeybindings,
  isPaneKeybindingAction,
  legacyTerminalSends,
  matchKeybinding,
  matchesNavigationKey,
  menuAcceleratorFor as platformAccelerator,
  serializeKeyChord,
  type CoreKeybindingActionId,
  type ResolvedKeybindings,
} from "../../../app/keybindings";
import type { ShortcutDisplayMode } from "../../../utils/shortcut-labels";

export type PaneManagementShortcut =
  | "menu"
  | "next-tab"
  | "prev-tab"
  | "settings"
  | "toggle-fullscreen"
  | "new-layout"
  | "toggle-floating"
  | "pop-out"
  | "copy-screenshot"
  | "export-csv"
  | "share"
  | "ask"
  | "close"
  | "close-all-floating"
  | "layout-gallery"
  | "gridlock-all"
  | "window-mode"
  | "window-resize-mode";

const PANE_ACTION_TO_SHORTCUT: Partial<Record<CoreKeybindingActionId, PaneManagementShortcut>> = {
  "pane-menu": "menu",
  "pane-next-tab": "next-tab",
  "pane-prev-tab": "prev-tab",
  "pane-settings": "settings",
  "pane-fullscreen": "toggle-fullscreen",
  "pane-new-layout": "new-layout",
  "pane-float": "toggle-floating",
  "pane-pop-out": "pop-out",
  "pane-screenshot": "copy-screenshot",
  "pane-export-csv": "export-csv",
  "pane-share": "share",
  "pane-ask": "ask",
  "pane-close": "close",
  "close-floating-panes": "close-all-floating",
  "layout-gallery": "layout-gallery",
  "tidy-windows": "gridlock-all",
  "window-move-mode": "window-mode",
  "window-resize-mode": "window-resize-mode",
};

export type PaneManagementAccelerators = Record<
  "menu" | "settings" | "fullscreen" | "newLayout" | "toggleFloating" | "popOut" | "copyScreenshot" | "exportCsv" | "share" | "ask" | "close"
  | "closeAllFloating" | "layoutGallery" | "gridlockAll" | "windowMode" | "windowResizeMode" | "tickerSearch"
  | "nextTab" | "prevTab",
  string | undefined
>;

/** Menu accelerators for the pane actions, read from the same table the keys are. */
export function paneManagementAccelerators(
  keybindings: ResolvedKeybindings,
  mode: ShortcutDisplayMode = "platform",
  { legacyTerminal = false }: {
    /** The terminal sends no Control+Shift chord (tmux): the menu names the chord it can send, Alt+F for Ctrl+Shift+F. */
    legacyTerminal?: boolean;
  } = {},
): PaneManagementAccelerators {
  const menuAcceleratorFor = (bindings: ResolvedKeybindings, id: string) => {
    const accelerator = platformAccelerator(bindings, id);
    if (mode !== "terminal" || !legacyTerminal || !accelerator) return accelerator;
    const chord = advertisedChord(bindings, id, "terminal", { legacyTerminal: true });
    return chord && legacyTerminalSends(chord) ? serializeKeyChord(chord) : accelerator;
  };
  const terminalAsk = mode === "terminal" ? advertisedChord(keybindings, "pane-ask", "terminal") : null;
  // The backtick has no modifier, so it is said as the terminal advertises it.
  const tickerSearch = advertisedChord(keybindings, "ticker-search", mode);
  // Stack tabs are on Control in every host; a native menu shows no
  // accelerator it cannot take on the platform modifier.
  const tabChord = (id: "pane-next-tab" | "pane-prev-tab") => {
    if (mode !== "terminal") return menuAcceleratorFor(keybindings, id);
    const chord = advertisedChord(keybindings, id, mode);
    return chord ? serializeKeyChord(chord) : undefined;
  };
  return {
    menu: menuAcceleratorFor(keybindings, "pane-menu"),
    settings: menuAcceleratorFor(keybindings, "pane-settings"),
    fullscreen: menuAcceleratorFor(keybindings, "pane-fullscreen"),
    newLayout: menuAcceleratorFor(keybindings, "pane-new-layout"),
    toggleFloating: menuAcceleratorFor(keybindings, "pane-float"),
    popOut: menuAcceleratorFor(keybindings, "pane-pop-out"),
    copyScreenshot: menuAcceleratorFor(keybindings, "pane-screenshot"),
    exportCsv: menuAcceleratorFor(keybindings, "pane-export-csv"),
    share: menuAcceleratorFor(keybindings, "pane-share"),
    ask: terminalAsk ? serializeKeyChord(terminalAsk) : menuAcceleratorFor(keybindings, "pane-ask"),
    close: menuAcceleratorFor(keybindings, "pane-close"),
    closeAllFloating: menuAcceleratorFor(keybindings, "close-floating-panes"),
    layoutGallery: menuAcceleratorFor(keybindings, "layout-gallery"),
    gridlockAll: menuAcceleratorFor(keybindings, "tidy-windows"),
    windowMode: menuAcceleratorFor(keybindings, "window-move-mode"),
    windowResizeMode: menuAcceleratorFor(keybindings, "window-resize-mode"),
    tickerSearch: tickerSearch ? serializeKeyChord(tickerSearch) : undefined,
    nextTab: tabChord("pane-next-tab"),
    prevTab: tabChord("pane-prev-tab"),
  };
}

export const PANE_MANAGEMENT_ACCELERATORS = paneManagementAccelerators(getDefaultKeybindings());

export function resolvePaneManagementShortcut(
  event: Pick<KeyEventLike, "name" | "key" | "ctrl" | "meta" | "super" | "shift" | "alt">,
  keybindings: ResolvedKeybindings = getDefaultKeybindings(),
): PaneManagementShortcut | null {
  const match = matchKeybinding(keybindings, event);
  if (!match || match.kind !== "action" || !isPaneKeybindingAction(match.id)) return null;
  return PANE_ACTION_TO_SHORTCUT[match.id as CoreKeybindingActionId] ?? null;
}

/**
 * Whether a modal surface (the pane menu, window mode) keeps a key from the app behind it: every
 * unmodified key, and a modified chord only when it is one of the app's own bindings, so platform chords (Cmd+Q, copy) still work.
 */
export function modalSurfaceOwnsKey(
  event: Pick<KeyEventLike, "name" | "key" | "ctrl" | "meta" | "super" | "shift" | "alt">,
  keybindings: ResolvedKeybindings = getDefaultKeybindings(),
): boolean {
  if (!event.ctrl && !event.meta && !event.super && !event.alt) return true;
  return matchKeybinding(keybindings, event) !== null
    || (["left", "right", "up", "down", "prev-view", "next-view", "prev-item", "next-item"] as const)
      .some((action) => matchesNavigationKey(keybindings, action, event));
}

export function inputCaptureAllowsPaneManagementShortcut(
  shortcut: PaneManagementShortcut,
  event: Pick<KeyEventLike, "ctrl" | "meta" | "super" | "targetEditable">,
): boolean {
  // A screenshot does not edit the field that captured input. Keep it available
  // from composers (ASKG, chat, etc.) on both desktop modifier layouts.
  if (shortcut === "copy-screenshot") return event.ctrl || event.meta || event.super === true;
  // Stepping a stack's tabs edits no field; a chord rebound to a plain key stays the field's.
  if (shortcut === "next-tab" || shortcut === "prev-tab") return event.ctrl || event.meta || event.super === true;
  // Command chords are never text. Alt+A and Ctrl+Shift+A edit a terminal
  // field (line start), so a field that has the keyboard keeps them there.
  if (shortcut === "toggle-fullscreen" || shortcut === "new-layout" || shortcut === "ask") return event.meta || event.super === true;
  if (shortcut !== "close" && shortcut !== "close-all-floating") return false;
  return event.meta || event.super || event.targetEditable !== true;
}
