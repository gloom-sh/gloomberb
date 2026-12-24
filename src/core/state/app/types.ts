import type { BrokerAccount } from "../../../types/trading";
import type { AppConfig, KeybindingsConfig, LayoutConfig, LayoutOrigin, OnboardingProgress, PaneInstanceConfig, StarPromptConfig } from "../../../types/config";
import type { DesktopSharedStateSnapshot } from "../../../types/desktop-window";
import type { Quote, TickerFinancials } from "../../../types/financials";
import type { TickerRecord } from "../../../types/ticker";
import type { ThemeAppearance } from "../../../theme/themes";
import type { ReleaseInfo, UpdateProgress } from "../../../updater";
import type { TickerSearchPayload } from "./command-bar-launch";

export interface PaneRuntimeState {
  cursorSymbol?: string | null;
  collectionId?: string;
  activeTabId?: string;
  collectionSorts?: Record<string, CollectionSortPreference>;
  pluginState?: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

export interface LayoutHistoryEntry {
  past: LayoutConfig[];
  future: LayoutConfig[];
}

/** How a research pane opened ahead of the lookup that finds its ticker settled. */
export interface OpeningPaneSettlement {
  paneId: string;
  /** The key it was bound to while it loaded. */
  symbol: string;
  /**
   * The binding and title the lookup gave it, or null when its open came to
   * nothing: no listing, a choice of listings, or another pane already on it.
   */
  settled: Pick<PaneInstanceConfig, "binding" | "title"> | null;
  /** The history before the open, when no step was taken, undone or redone since. */
  before?: LayoutHistoryEntry;
}

type SortDirection = "asc" | "desc";

export interface CollectionSortPreference {
  columnId: string | null;
  direction: SortDirection;
}

interface CommandBarLaunchRequestBase {
  sequence: number;
}

interface CommandBarTickerSearchLaunchRequest extends CommandBarLaunchRequestBase {
  kind: "ticker-search";
  query?: string;
  /** The search route's payload: `SECURITY_DESCRIPTION_SEARCH` opens DES rather than changing the focused pane. */
  payload?: TickerSearchPayload;
}

/**
 * Submit `query` the moment the bar opens, as if it had been typed and
 * entered. A key bound to a command bar string arrives this way; text the
 * parser cannot run stays in the input so the user sees what it resolved to.
 */
interface CommandBarRunQueryLaunchRequest extends CommandBarLaunchRequestBase {
  kind: "run-query";
  query: string;
}

/** The add row opened the bar so the chosen venue joins this collection. */
interface CommandBarAddListingLaunchRequest extends CommandBarLaunchRequestBase {
  kind: "add-listing";
  collectionId: string;
  collectionKind: "watchlist" | "portfolio";
}

/** Forms open in their own modal (`openFormModal`), so the bar launches only its own screens. */
type CommandBarLaunch =
  | { kind: "ticker-search"; query?: string; payload?: TickerSearchPayload }
  | { kind: "run-query"; query: string }
  | { kind: "add-listing"; collectionId: string; collectionKind: "watchlist" | "portfolio" };

export interface AppState {
  config: AppConfig;
  tickers: Map<string, TickerRecord>;
  financials: Map<string, TickerFinancials>;
  /**
   * @deprecated The app neither reads it nor dispatches updates to it, so it stays `{ USD: 1 }`.
   * Read live rates with `useFxRatesMap` from `gloomberb/react`.
   */
  exchangeRates: Map<string, number>;
  brokerAccounts: Record<string, BrokerAccount[]>;
  /** A failed position import stays visible until this profile syncs successfully. */
  brokerSyncErrors: Record<string, string>;
  /**
   * @deprecated Never set. The app has no left or right panel state; read
   * `focusedPaneId` for the focused pane.
   */
  activePanel?: "left" | "right";
  focusedPaneId: string | null;
  previousFocusedPaneId: string | null;
  paneState: Record<string, PaneRuntimeState>;
  /** The tickers of panes in another desktop window that panes here follow, by pane id. */
  linkedTickers?: Record<string, string>;
  recentTickers: string[];
  commandBarOpen: boolean;
  commandBarQuery: string;
  commandBarLaunchRequest:
    | CommandBarTickerSearchLaunchRequest
    | CommandBarRunQueryLaunchRequest
    | CommandBarAddListingLaunchRequest
    | null;
  themePreview: string | null;
  /** The system's look, which `config.systemThemes` follows; null while nothing says. */
  systemAppearance: ThemeAppearance | null;
  refreshing: Set<string>;
  initialized: boolean;
  statusBarVisible: boolean;
  inputCaptured: boolean;
  inputCaptureOwners?: ReadonlySet<object>;
  updateAvailable: ReleaseInfo | null;
  updateProgress: UpdateProgress | null;
  updateCheckInProgress: boolean;
  updateNotice: string | null;
  layoutHistory: Record<number, LayoutHistoryEntry>;
  /** The pane-state keys set in this session, by pane id, as opposed to restored with the workspace (see `pane-choices.ts`). */
  paneChoices?: Record<string, Readonly<Record<string, true>>>;
  /** Panes at work that a layout change must not cut off: an Ask Gloom answer still coming in, with the tool calls it runs. */
  busyPaneIds?: ReadonlySet<string>;
  /**
   * The full view that has the window in place of the active layout (`src/full-views/registry.ts`), which
   * stays as it is behind it. Null or absent while a layout shows.
   */
  activeFullViewId?: string | null;
}

export type AppAction =
  | { type: "SET_CONFIG"; config: AppConfig }
  | { type: "REPLACE_ACCOUNT_WORKSPACE"; config: AppConfig; tickers: Map<string, TickerRecord> }
  | { type: "SET_KEYBINDINGS"; keybindings: KeybindingsConfig | undefined }
  /** Only the star prompt's own record, so a background write never touches layouts or a theme preview. */
  | { type: "SET_STAR_PROMPT"; starPrompt: StarPromptConfig | undefined }
  | {
      type: "SET_ONBOARDING_STATE";
      complete: boolean;
      progress: OnboardingProgress | undefined;
    }
  | { type: "SET_TICKERS"; tickers: Map<string, TickerRecord> }
  | { type: "UPDATE_TICKER"; ticker: TickerRecord }
  | { type: "REMOVE_TICKER"; symbol: string }
  /** @deprecated Never dispatched by the app. Use `HYDRATE_FINANCIALS`. */
  | { type: "SET_FINANCIALS"; symbol: string; data: TickerFinancials }
  | { type: "MERGE_QUOTE"; symbol: string; quote: Quote }
  | { type: "HYDRATE_FINANCIALS"; financials: Map<string, TickerFinancials> }
  /** @deprecated Never dispatched by the app. Recent tickers follow a pane's `cursorSymbol`. */
  | { type: "TRACK_TICKER"; symbol: string | null }
  /**
   * @deprecated Focuses the leftmost or rightmost docked pane, and does nothing
   * with `preserveFocus`. Use `switchPanel` or `FOCUS_PANE`.
   */
  | { type: "SET_ACTIVE_PANEL"; panel: "left" | "right"; preserveFocus?: boolean }
  | { type: "TOGGLE_COMMAND_BAR" }
  | {
      type: "SET_COMMAND_BAR";
      open: boolean;
      query?: string;
      launch?: CommandBarLaunch | null;
    }
  | { type: "SET_COMMAND_BAR_QUERY"; query: string }
  | { type: "RECORD_COMMAND"; id: string; label: string; arg?: string }
  | { type: "SET_REFRESHING"; symbol: string; refreshing: boolean }
  | { type: "SET_BROKER_ACCOUNTS"; instanceId: string; accounts: BrokerAccount[] }
  | { type: "SET_BROKER_SYNC_ERROR"; instanceId: string; error: string | null }
  | { type: "SET_INITIALIZED" }
  | { type: "TOGGLE_STATUS_BAR" }
  | { type: "SET_THEME"; theme: string }
  | { type: "MATCH_SYSTEM_THEME"; on: boolean }
  | { type: "SET_SYSTEM_APPEARANCE"; appearance: ThemeAppearance | null }
  | { type: "PREVIEW_THEME"; theme: string | null }
  | { type: "SET_UPDATE_AVAILABLE"; release: ReleaseInfo | null }
  | { type: "SET_UPDATE_PROGRESS"; progress: UpdateProgress | null }
  | { type: "SET_UPDATE_CHECK_IN_PROGRESS"; checking: boolean }
  | { type: "SET_UPDATE_NOTICE"; notice: string | null }
  /** Plugins switched on or off; `focusedPaneId` moves focus off a pane that just went hidden. */
  | { type: "SET_DISABLED_PLUGINS"; disabledPlugins: string[]; focusedPaneId?: string | null }
  | { type: "SET_INPUT_CAPTURED"; captured: boolean; owner?: object }
  /** @deprecated Only writes the unused `AppState.exchangeRates`. Use `useFxRatesMap`. */
  | { type: "SET_EXCHANGE_RATE"; currency: string; rate: number }
  /** @deprecated Only writes the unused `AppState.exchangeRates`. Use `useFxRatesMap`. */
  | { type: "HYDRATE_EXCHANGE_RATES"; exchangeRates: Map<string, number> }
  | { type: "PUSH_LAYOUT_HISTORY" }
  | { type: "UNDO_LAYOUT" }
  | { type: "REDO_LAYOUT" }
  | { type: "UPDATE_LAYOUT"; layout: LayoutConfig; focusedPaneId?: string | null }
  | { type: "SWITCH_LAYOUT"; index: number }
  | { type: "REORDER_LAYOUT"; fromIndex: number; toIndex: number }
  | { type: "NEW_LAYOUT"; name: string }
  | {
      type: "INSTALL_LAYOUT_COPY";
      nameIsDefault?: boolean;
      name: string;
      layout: LayoutConfig;
      paneState: Record<string, PaneRuntimeState>;
      /** Set when the tab is linked to a team layout. */
      origin?: LayoutOrigin;
    }
  /** Links, relinks, or unlinks a saved tab. Null drops the link and keeps the content. */
  | { type: "SET_LAYOUT_ORIGIN"; index: number; origin: LayoutOrigin | null }
  /** Replaces a saved tab's content with a pulled revision. */
  | {
      type: "REPLACE_LAYOUT_CONTENT";
      index: number;
      layout: LayoutConfig;
      paneState: Record<string, PaneRuntimeState>;
      origin: LayoutOrigin;
      name?: string;
    }
  | { type: "DELETE_LAYOUT"; index: number }
  | { type: "RENAME_LAYOUT"; index: number; name: string }
  | { type: "DUPLICATE_LAYOUT"; index: number }
  /** Moves a pane out of the active layout into a new layout of its own, named `name` (made unique), which becomes active. */
  | { type: "MOVE_PANE_TO_NEW_LAYOUT"; paneId: string; name: string; sourceLayoutId: string }
  /** Returns a pane Move to New Layout moved to the layout it came from, which becomes active. */
  | { type: "MOVE_PANE_BACK"; paneId: string }
  /** `trackTicker: false` keeps the pane's ticker out of the recent tickers: a pane still looking its ticker up. */
  | { type: "FOCUS_PANE"; paneId: string; trackTicker?: boolean }
  /**
   * A research pane opened ahead of the lookup that finds its ticker settles
   * in the active layout's undo history (`settleOpeningPaneHistory`).
   */
  | { type: "SETTLE_OPENING_PANE"; settlement: OpeningPaneSettlement }
  | { type: "FOCUS_NEXT"; paneOrder: string[] }
  | { type: "FOCUS_PREV"; paneOrder: string[] }
  | { type: "HYDRATE_DESKTOP_SNAPSHOT"; snapshot: DesktopSharedStateSnapshot }
  | {
      type: "UPDATE_PLUGIN_PANE_STATE";
      paneId: string;
      pluginId: string;
      key: string;
      value: unknown;
    }
  | { type: "REPLACE_PANE_STATE"; paneId: string; state: PaneRuntimeState }
  /** The user chose this pane-state value now, even if it already holds what they chose (see `pane-choices.ts`). */
  | { type: "CHOOSE_PANE_STATE"; paneId: string; key: string }
  | { type: "UPDATE_PANE_STATE"; paneId: string; patch: Partial<PaneRuntimeState> }
  /** The pane started or finished work a layout change must not cut off (`AppState.busyPaneIds`). */
  | { type: "SET_PANE_BUSY"; paneId: string; busy: boolean }
  /** Gives the window to a full view (`AppState.activeFullViewId`). */
  | { type: "OPEN_FULL_VIEW"; id: string }
  /** Gives the window back to the active layout. */
  | { type: "CLOSE_FULL_VIEW" };
