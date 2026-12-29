/** Every built-in action a key can be bound to, with the chords it ships with. */
export type CoreKeybindingActionId =
  | "navigate-left"
  | "navigate-right"
  | "navigate-up"
  | "navigate-down"
  | "navigate-prev-view"
  | "navigate-next-view"
  | "navigate-prev-subview"
  | "navigate-next-subview"
  | "navigate-prev-item"
  | "navigate-next-item"
  | "move-row-up"
  | "move-row-down"
  | "command-bar"
  | "ticker-search"
  | "help"
  | "function-help"
  | "switch-layout"
  | `switch-layout-${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9}`
  | "full-view"
  | "focus-next-pane"
  | "focus-prev-pane"
  | "refresh-ticker"
  | "refresh-all"
  | "install-update"
  | "notification-action"
  | "notification-dismiss"
  | "quit"
  | "pane-menu"
  | "pane-next-tab"
  | "pane-prev-tab"
  | "pane-close"
  | "close-floating-panes"
  | "pane-settings"
  | "pane-fullscreen"
  | "pane-new-layout"
  | "pane-float"
  | "pane-pop-out"
  | "pane-screenshot"
  | "pane-export-csv"
  | "pane-share"
  | "pane-ask"
  | "layout-gallery"
  | "layout-undo"
  | "layout-redo"
  | "tidy-windows"
  | "window-move-mode"
  | "window-resize-mode";

type KeybindingActionCategory = "Global Keys" | "Pane Management" | "Navigation" | "Layouts";

export interface KeybindingActionDef {
  id: CoreKeybindingActionId;
  category: KeybindingActionCategory;
  /** Help text. Kept in English here; the help pane translates it. */
  description: string;
  defaults: readonly string[];
  /** A direct saved-layout binding; zero based, independent of the key pressed. */
  layoutIndex?: number;
  /**
   * Default chords the terminal adds after `defaults`, for keys only a terminal needs: each Control+Shift
   * letter has its Alt letter, since a terminal without the kitty protocol, tmux among them, sends
   * Ctrl+Shift+G as Ctrl+G (`legacyTerminalSends`), as Ask has Alt+A.
   */
  terminalDefaults?: readonly string[];
  /** Only the desktop app has this action; the terminal hides the row. */
  desktopOnly?: boolean;
  /** Only the terminal has this action; the desktop app hides the row. */
  terminalOnly?: boolean;
}

export const PANE_ACTION_IDS = new Set<CoreKeybindingActionId>([
  "pane-menu",
  "pane-next-tab",
  "pane-prev-tab",
  "pane-close",
  "close-floating-panes",
  "pane-settings",
  "pane-fullscreen",
  "pane-new-layout",
  "pane-float",
  "pane-pop-out",
  "pane-screenshot",
  "pane-export-csv",
  "pane-share",
  "pane-ask",
  "layout-gallery",
  "layout-undo",
  "layout-redo",
  "tidy-windows",
  "window-move-mode",
  "window-resize-mode",
]);

/**
 * Order matters twice: it is the order the help pane lists rows in, and the
 * order chords are matched in when two actions share one.
 */
export const KEYBINDING_ACTIONS: readonly KeybindingActionDef[] = [
  {
    id: "command-bar",
    category: "Global Keys",
    description: "Open the command bar.",
    defaults: ["Ctrl+P", "CmdOrCtrl+K"],
  },
  {
    id: "ticker-search",
    category: "Global Keys",
    description: "Change the focused pane's ticker.",
    // One chord on purpose: the command bar already searches symbols for
    // free text, so a layout without a backtick key still has Ctrl+P and
    // typing. A dedicated key is a rebind away for anyone who wants one.
    defaults: ["`"],
  },
  {
    id: "help",
    category: "Global Keys",
    description: "Open help.",
    defaults: ["?"],
  },
  {
    id: "function-help",
    category: "Global Keys",
    description: "Open the focused pane's help card: what it shows, its keys and how fresh its data is.",
    // F1 is help on every platform and nothing in the app used it.
    defaults: ["F1"],
  },
  {
    id: "switch-layout",
    category: "Layouts",
    description: "Switch saved layouts by number.",
    defaults: ["CmdOrCtrl+Digit"],
    // A terminal without the kitty protocol never sends Control with a digit (Ctrl+1 arrives as 1, Ctrl+3 as Esc), but it sends Alt+1.
    terminalDefaults: ["Alt+Digit"],
  },
  {
    id: "full-view",
    category: "Layouts",
    description: "Open Ask, or go back to the layout.",
    // The digit before the layouts' own, as its tab is before theirs.
    defaults: ["CmdOrCtrl+0"],
    desktopOnly: true,
  },
  {
    id: "focus-next-pane",
    category: "Global Keys",
    description: "Move focus to the next pane or floating window.",
    defaults: ["Tab"],
  },
  {
    id: "focus-prev-pane",
    category: "Global Keys",
    description: "Move focus to the previous pane or floating window.",
    defaults: ["Shift+Tab"],
  },
  {
    id: "refresh-ticker",
    category: "Global Keys",
    description: "Refresh the focused ticker.",
    defaults: ["R"],
  },
  {
    id: "refresh-all",
    category: "Global Keys",
    description: "Refresh everything.",
    defaults: ["Shift+R"],
  },
  {
    id: "install-update",
    category: "Global Keys",
    description: "Restart into a downloaded app update, or retry one that failed.",
    defaults: ["U"],
  },
  {
    id: "notification-action",
    category: "Global Keys",
    description: "Run the newest notification's action, such as Review or Revert.",
    // Alt+Enter reaches every terminal; the desktop app advertises its own.
    defaults: ["Alt+Enter", "CmdOrCtrl+Shift+Enter"],
  },
  {
    id: "notification-dismiss",
    category: "Global Keys",
    description: "Dismiss the newest notification.",
    defaults: ["Alt+Backspace", "CmdOrCtrl+Shift+Backspace"],
  },
  {
    id: "quit",
    category: "Global Keys",
    description: "Quit the terminal app.",
    defaults: ["Q"],
    // The desktop app quits from its menu (Cmd+Q, Alt+F4); a bare letter
    // there would close the window on a stray keystroke.
    terminalOnly: true,
  },
  {
    id: "pane-menu",
    category: "Pane Management",
    description: "Open the focused pane's menu: settings, toggles, layout and window actions.",
    // "." stands for the pane's "..." button. Shift+F10 and the Menu key are
    // the platform keys for a context menu, and this is the pane's.
    defaults: [".", "Shift+F10", "ContextMenu"],
  },
  {
    id: "pane-next-tab",
    category: "Pane Management",
    description: "Show the next tab of the focused pane's stack.",
    // Tab moves between panes and passes the tabs a stack hides; these step through them.
    defaults: ["Ctrl+PageDown", "Ctrl+Tab"],
  },
  {
    id: "pane-prev-tab",
    category: "Pane Management",
    description: "Show the previous tab of the focused pane's stack.",
    defaults: ["Ctrl+PageUp", "Ctrl+Shift+Tab"],
  },
  {
    id: "pane-close",
    category: "Pane Management",
    description: "Close the focused pane, in the layout or floating. Locked panes stay open.",
    defaults: ["CmdOrCtrl+W"],
  },
  {
    id: "close-floating-panes",
    category: "Pane Management",
    description: "Close all floating panes except locked ones.",
    defaults: ["CmdOrCtrl+Alt+W"],
  },
  {
    id: "pane-settings",
    category: "Pane Management",
    description: "Edit settings for the focused pane.",
    defaults: ["CmdOrCtrl+,"],
  },
  {
    id: "pane-fullscreen",
    category: "Pane Management",
    description: "Fill the window with the focused pane, or restore it.",
    defaults: ["CmdOrCtrl+Shift+F"],
    terminalDefaults: ["Alt+F"],
  },
  {
    id: "pane-new-layout",
    category: "Pane Management",
    description: "Move the focused pane to a new layout of its own, or back to the layout it came from.",
    // N for new, and no app chord had it. Browsers keep Ctrl/Cmd+Shift+N for a
    // private window, so on the web the pane menu and command bar carry it.
    defaults: ["CmdOrCtrl+Shift+N"],
    terminalDefaults: ["Alt+N"],
  },
  {
    id: "pane-float",
    category: "Pane Management",
    description: "Float the focused pane, or return it to the layout.",
    defaults: ["CmdOrCtrl+Shift+D"],
    terminalDefaults: ["Alt+D"],
  },
  {
    id: "pane-pop-out",
    category: "Pane Management",
    description: "Pop the focused pane out to a desktop window.",
    defaults: ["CmdOrCtrl+Shift+O"],
    desktopOnly: true,
  },
  {
    id: "pane-screenshot",
    category: "Pane Management",
    description: "Copy a screenshot of the focused pane.",
    defaults: ["CmdOrCtrl+Shift+C"],
    desktopOnly: true,
  },
  {
    id: "pane-export-csv",
    category: "Pane Management",
    description: "Export the focused pane's table as CSV.",
    defaults: ["CmdOrCtrl+Shift+E"],
    terminalDefaults: ["Alt+E"],
  },
  {
    id: "pane-share",
    category: "Pane Management",
    description: "Share the focused pane: copy a link to it.",
    defaults: ["CmdOrCtrl+Shift+S"],
    terminalDefaults: ["Alt+S"],
  },
  {
    id: "pane-ask",
    category: "Pane Management",
    description: "Ask Gloom about the focused pane, in a new conversation with the pane attached.",
    // A for ask.
    defaults: ["Alt+A", "CmdOrCtrl+Shift+A"],
  },
  {
    id: "layout-gallery",
    category: "Pane Management",
    description: "Open layout actions.",
    defaults: ["CmdOrCtrl+Shift+L"],
    terminalDefaults: ["Alt+L"],
  },
  {
    id: "layout-undo",
    category: "Pane Management",
    description: "Undo the last layout change.",
    defaults: ["CmdOrCtrl+Z"],
  },
  {
    id: "layout-redo",
    category: "Pane Management",
    description: "Redo the last undone layout change.",
    defaults: ["CmdOrCtrl+Shift+Z"],
    terminalDefaults: ["Alt+Z"],
  },
  {
    id: "tidy-windows",
    category: "Pane Management",
    description: "Tidy Windows",
    defaults: ["CmdOrCtrl+Shift+G"],
    terminalDefaults: ["Alt+G"],
  },
  {
    id: "window-move-mode",
    category: "Pane Management",
    description: "Enter window move mode.",
    defaults: ["CmdOrCtrl+Shift+M"],
    terminalDefaults: ["Alt+M"],
  },
  {
    id: "window-resize-mode",
    category: "Pane Management",
    description: "Enter window resize mode.",
    defaults: ["CmdOrCtrl+Shift+R"],
    terminalDefaults: ["Alt+R"],
  },
  ...Array.from({ length: 9 }, (_, index): KeybindingActionDef => ({
    id: `switch-layout-${index + 1}` as CoreKeybindingActionId,
    category: "Layouts",
    description: `Switch to saved layout ${index + 1}.`,
    defaults: [],
    layoutIndex: index,
  })),
  {
    id: "navigate-left",
    category: "Navigation",
    description: "Move left or select the previous tab.",
    defaults: ["H", "Left"],
  },
  {
    id: "navigate-right",
    category: "Navigation",
    description: "Move right or select the next tab.",
    defaults: ["L", "Right"],
  },
  {
    id: "navigate-up",
    category: "Navigation",
    description: "Move up through rows, fields or content.",
    defaults: ["K", "Up"],
  },
  {
    id: "navigate-down",
    category: "Navigation",
    description: "Move down through rows, fields or content.",
    defaults: ["J", "Down"],
  },
  {
    id: "navigate-prev-view",
    category: "Navigation",
    description: "Show the previous nested view.",
    defaults: ["{", "Ctrl+Alt+PageUp"],
  },
  {
    id: "navigate-next-view",
    category: "Navigation",
    description: "Show the next nested view.",
    defaults: ["}", "Ctrl+Alt+PageDown"],
  },
  {
    id: "navigate-prev-subview",
    category: "Navigation",
    description: "Show the previous third-level view.",
    defaults: ["(", "Alt+PageUp"],
  },
  {
    id: "navigate-next-subview",
    category: "Navigation",
    description: "Show the next third-level view.",
    defaults: [")", "Alt+PageDown"],
  },
  {
    id: "navigate-prev-item",
    category: "Navigation",
    description: "Previous pane item (such as an expiry, sort column, or drawing).",
    defaults: ["[", "Alt+Up"],
  },
  {
    id: "navigate-next-item",
    category: "Navigation",
    description: "Next pane item (such as an expiry, sort column, or drawing).",
    defaults: ["]", "Alt+Down"],
  },
  {
    id: "move-row-up",
    category: "Navigation",
    description: "Move a watchlist's selected row up, in an order of your own.",
    defaults: ["Shift+K"],
  },
  {
    id: "move-row-down",
    category: "Navigation",
    description: "Move a watchlist's selected row down, in an order of your own.",
    defaults: ["Shift+J"],
  },
];

const ACTION_BY_ID = new Map(KEYBINDING_ACTIONS.map((action) => [action.id, action]));

export function getKeybindingAction(id: string): KeybindingActionDef | undefined {
  return ACTION_BY_ID.get(id as CoreKeybindingActionId);
}

export function isCoreKeybindingActionId(id: string): id is CoreKeybindingActionId {
  return ACTION_BY_ID.has(id as CoreKeybindingActionId);
}

export const PLUGIN_ACTION_PREFIX = "plugin:";

export function pluginShortcutActionId(shortcutId: string): string {
  return `${PLUGIN_ACTION_PREFIX}${shortcutId}`;
}
