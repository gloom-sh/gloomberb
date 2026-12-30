import type { AppAction } from "../../../state/app/context";
import type { Dispatch } from "react";
import { describeLanguagePreference, LANGUAGE_PREFERENCES } from "../../../i18n/languages";
import { getTheme, getThemeIds } from "../../../theme/themes";
import type { ShortcutArgOption } from "../../../types/plugin";

type CommandExecutor = (dispatch: Dispatch<AppAction>, context: CommandContext) => void | Promise<void>;

interface CommandContext {
  activeTicker: string | null;
  activeCollectionId: string | null;
}

export interface Command {
  id: string;
  prefix: string;        // e.g., "DES", "AW", "RP"
  aliases?: string[];
  label: string;
  description: string;
  hasArg?: boolean;       // true if prefix takes an argument (e.g., "DES AMD")
  argPlaceholder?: string;
  /** Named values the argument accepts, when it is one of a set (a theme, a language). */
  argOptions?: () => readonly ShortcutArgOption[];
  shortcut?: string;
  category: string;
  execute?: CommandExecutor;
  /** A code the bar runs that is no function (QUIT): no help card, docs entry or place in HELP's lists. */
  listed?: false;
  /** Words HELP's search also finds it by, beyond its code, name and description: "zoom" for the font size. */
  keywords?: readonly string[];
}

/** What people look for the font size by: "No functions match" answered `catalog font` and `catalog accessibility`. */
const FONT_SIZE_KEYWORDS = ["font", "text size", "zoom", "accessibility", "larger text", "smaller text"];

/** What people type to get there: the pair every other app calls dark mode and light mode. */
const THEME_KEYWORDS = ["dark mode", "light mode", "appearance", "colors", "colours", "style", "raised", "shadows"];

export const commands: Command[] = [
  // Security description
  {
    id: "security-description",
    prefix: "DES",
    aliases: ["T"],
    label: "Description",
    description: "Open security details for a ticker",
    hasArg: true,
    argPlaceholder: "ticker",
    category: "Search",
  },
  {
    id: "help",
    prefix: "HELP",
    aliases: ["HL"],
    label: "Help",
    description: "Open the help window, or a function's help card",
    // Optional: HELP alone opens the window, HELP OMON the card, HELP HELP support.
    hasArg: true,
    argPlaceholder: "function",
    category: "Navigation",
  },
  {
    id: "quit",
    prefix: "QUIT",
    aliases: ["EXIT"],
    label: "Quit",
    description: "Quit Gloom",
    category: "Navigation",
    listed: false,
  },
  {
    id: "send-feedback",
    prefix: "FB",
    aliases: ["FEEDBACK", "BUG"],
    label: "Send Feedback",
    description: "Report a bug or suggest an idea",
    category: "Navigation",
  },
  // Listed only in the web app on a Mac, signed in, with a ticker on screen.
  {
    id: "open-in-desktop-app",
    prefix: "",
    label: "Open in Desktop App",
    description: "Continue in the desktop app, which keeps alerts running",
    category: "Navigation",
  },

  // Watchlist/Portfolio management
  {
    id: "add-watchlist",
    prefix: "AW",
    label: "Add to Watchlist",
    description: "Add current ticker to active watchlist",
    hasArg: true,
    argPlaceholder: "ticker",
    category: "Portfolio",
  },
  {
    id: "add-portfolio",
    prefix: "AP",
    label: "Add to Portfolio",
    description: "Add current ticker to active portfolio",
    hasArg: true,
    argPlaceholder: "ticker",
    category: "Portfolio",
  },
  {
    id: "remove-watchlist",
    prefix: "RW",
    label: "Remove from Watchlist",
    description: "Remove current ticker from active watchlist",
    hasArg: true,
    argPlaceholder: "ticker",
    category: "Portfolio",
  },
  {
    id: "remove-portfolio",
    prefix: "RP",
    label: "Remove from Portfolio",
    description: "Remove current ticker from active portfolio",
    hasArg: true,
    argPlaceholder: "ticker",
    category: "Portfolio",
  },
  {
    id: "set-portfolio-position",
    prefix: "",
    label: "Set Portfolio Position",
    description: "Create or update a manual position in a portfolio",
    category: "Portfolio",
  },

  // Create / Delete
  {
    id: "new-portfolio",
    prefix: "",
    label: "New Portfolio",
    description: "Create a new portfolio",
    category: "Create",
  },
  {
    id: "new-watchlist",
    prefix: "",
    label: "New Watchlist",
    description: "Create a new watchlist",
    category: "Create",
  },
  {
    id: "delete-portfolio",
    prefix: "",
    label: "Delete Portfolio",
    description: "Remove a portfolio and its data",
    category: "Danger",
  },
  {
    id: "delete-watchlist",
    prefix: "",
    label: "Delete Watchlist",
    description: "Remove a watchlist",
    category: "Danger",
  },
  {
    id: "add-broker-account",
    prefix: "",
    label: "Add Broker Account",
    description: "Connect a new broker profile",
    category: "Config",
  },
  {
    id: "disconnect-broker-account",
    prefix: "",
    label: "Disconnect Broker Account",
    description: "Remove one connected broker profile and its imported data",
    category: "Danger",
  },

  {
    id: "share-pane",
    prefix: "",
    aliases: ["share pane", "share link", "copy link"],
    label: "Share",
    description: "Copy a link to the focused pane",
    category: "Config",
  },
  {
    id: "pane-settings",
    prefix: "PS",
    label: "Pane Settings",
    description: "Edit settings for the focused pane",
    category: "Config",
  },
  {
    id: "layout-marketplace",
    prefix: "LAY",
    aliases: ["BLP"],
    label: "Layouts",
    description: "Open the layout browser to switch, publish, or add layouts",
    category: "Config",
  },
  {
    id: "layout",
    prefix: "LMA",
    label: "Layout Actions",
    description: "Organize panes and saved layouts",
    hasArg: true,
    argPlaceholder: "action",
    category: "Config",
  },
  {
    id: "window-mode",
    prefix: "WIN",
    aliases: ["WM"],
    label: "Window Mode",
    description: "Move or resize the focused window",
    hasArg: true,
    argPlaceholder: "move|resize",
    category: "Config",
  },
  // Listed only in the desktop app's full windows.
  {
    id: "new-window",
    prefix: "",
    label: "New Window",
    description: "Open another app window with its own layout tabs, for another screen",
    category: "Config",
  },
  // The keyboard's way to the title bar buttons the desktop draws for itself
  // on Windows; the command bar lists these only on that host.
  {
    id: "minimize-window",
    prefix: "",
    label: "Minimize Window",
    description: "Minimize the app window",
    category: "Config",
  },
  {
    id: "maximize-window",
    prefix: "",
    label: "Maximize Window",
    description: "Maximize the app window, or restore it when maximized",
    category: "Config",
  },
  {
    id: "toggle-status-bar",
    prefix: "SB",
    label: "Toggle Status Bar",
    description: "Show or hide the status bar",
    category: "Config",
    execute: (dispatch) => {
      dispatch({ type: "TOGGLE_STATUS_BAR" });
    },
  },
  {
    id: "toggle-presentation-mode",
    prefix: "",
    label: "Toggle Presentation Mode",
    description: "Let the panes fill the window, without the header or the status bar",
    category: "Config",
  },
  {
    id: "header-market",
    prefix: "",
    label: "Header Market",
    description: "Choose the market the header shows, from the benchmarks or any ticker",
    category: "Config",
  },
  {
    // No code: the words are its way in, `Base Currency EUR` sets it at once, and the PF pane menu runs it by name.
    id: "base-currency",
    prefix: "",
    aliases: ["base currency"],
    label: "Base Currency",
    description: "Choose the currency portfolio totals and values convert into",
    hasArg: true,
    argPlaceholder: "currency code",
    category: "Config",
  },
  {
    id: "toggle-value-flashing",
    prefix: "VF",
    label: "Toggle Value Flashing",
    description: "Turn quote update flashing on or off",
    category: "Config",
  },
  {
    id: "toggle-market-colors",
    prefix: "",
    label: "Market Colors",
    description: "Show gains in red and losses in green, or in the theme's colors",
    category: "Config",
  },
  {
    id: "toggle-since-last-visit",
    prefix: "",
    label: "Since Last Visit",
    description: "Turn on or off the strip that shows alerts, earnings and moves in your tickers since your last visit",
    category: "Config",
  },
  {
    id: "toggle-newest-period",
    prefix: "",
    label: "Period Columns",
    description: "Put the newest period on the left or the right of FA and every table with a column per period",
    category: "Config",
  },
  {
    id: "toggle-row-height",
    prefix: "",
    label: "Row Height",
    description: "Give every row more room at the same text size",
    category: "Config",
  },
  {
    id: "font-size-increase",
    prefix: "FONT+",
    label: "Increase Font Size",
    description: "Increase the app-wide font size",
    category: "Config",
    keywords: FONT_SIZE_KEYWORDS,
  },
  {
    id: "font-size-decrease",
    prefix: "FONT-",
    label: "Decrease Font Size",
    description: "Decrease the app-wide font size",
    category: "Config",
    keywords: FONT_SIZE_KEYWORDS,
  },
  {
    id: "check-for-updates",
    prefix: "",
    label: "Check for Updates",
    description: "Check GitHub releases for a newer version",
    category: "Config",
  },
  {
    // Not "Update ...": "update" has to land on Check for Updates first.
    id: "release-channel",
    prefix: "",
    label: "Release Channel",
    description: "Update from stable releases, or from nightly builds as well",
    category: "Config",
  },
  {
    id: "toggle-crash-reports",
    prefix: "",
    label: "Crash Reports",
    description: "Turn automatic crash reports on or off",
    category: "Config",
  },
  {
    id: "toggle-usage-counts",
    prefix: "",
    label: "Usage Counts",
    description: "Turn usage counts and the command bar search log on or off",
    category: "Config",
  },

  // Theme
  {
    id: "theme",
    prefix: "TH",
    label: "Change Theme",
    description: "Switch color theme",
    hasArg: true,
    argPlaceholder: "theme name",
    argOptions: () => getThemeIds().map((id) => ({ value: id, label: getTheme(id).name })),
    category: "Config",
    keywords: THEME_KEYWORDS,
  },
  {
    id: "cycle-chart-renderer",
    prefix: "CR",
    label: "Cycle Chart Renderer",
    description: "Cycle chart rendering between Auto, Kitty, and Braille",
    category: "Config",
  },
  {
    id: "language",
    prefix: "LANG",
    label: "Change Language",
    description: "Switch the interface language",
    hasArg: true,
    argPlaceholder: "locale",
    argOptions: () => LANGUAGE_PREFERENCES.map((value) => ({ value, label: describeLanguagePreference(value) })),
    category: "Config",
  },

  // Setup, from its first step on what the user has (components/onboarding/run-setup-again.ts)
  {
    id: "run-setup-again",
    prefix: "",
    label: "Run Setup Again",
    description: "Rebuild Home and setup's desk tabs; your other layouts stay",
    category: "Config",
  },

  // Import/Export
  {
    id: "export-config",
    prefix: "",
    label: "Export Config",
    description: "Save config to ~/gloomberb-config-backup.json",
    category: "Config",
  },
  {
    id: "import-config",
    prefix: "",
    label: "Import Config",
    description: "Load config from ~/gloomberb-config-backup.json",
    category: "Config",
  },

  // Danger zone
  {
    id: "reset-all-data",
    prefix: "",
    label: "Reset All Data",
    description: "Delete all data and reset to first-run state",
    category: "Danger",
  },
];

/** Find a command whose prefix matches the start of the input */
export function matchPrefix(input: string, commandList: Command[] = commands): { command: Command; arg: string; prefix: string } | null {
  const upper = input.toUpperCase().trim();
  if (!upper) return null;

  // Sort by prefix length descending so longer prefixes match first (e.g., "AW" before "A")
  const sorted = commandList
    .flatMap((command) => getCommandPrefixes(command).map((prefix) => ({ command, prefix })))
    .sort((a, b) => b.prefix.length - a.prefix.length);

  for (const { command, prefix } of sorted) {
    if (upper.startsWith(`${prefix} `) || upper === prefix) {
      const arg = input.slice(prefix.length).trim();
      return { command, arg, prefix };
    }
  }

  return null;
}

export function getCommandPrefixes(command: Command): string[] {
  return [command.prefix, ...(command.aliases ?? [])]
    .map((prefix) => prefix.trim().toUpperCase())
    .filter(Boolean);
}
