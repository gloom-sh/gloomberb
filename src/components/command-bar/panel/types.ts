import type { RefObject } from "react";
import type { LayoutBounds } from "../../../layout/pane-manager";
import type { InterfaceStyle } from "../../../types/config";
import type { ScrollBoxRenderable } from "../../../ui";
import type { DialogKeyHint } from "../../ui/frame";
import type { CommandBarListRow, ListScreenState, ResultItem } from "../list/model";
import type { CommandBarListScrollEvent } from "../list/view";
import type { MatchSystemState, ThemePickerHandle } from "../theme-picker";
import type { CommandBarRoute } from "../workflow/types";

export interface CommandBarPanelProps {
  bodySlotKey: string;
  committedThemeId: string;
  contentPadding: number;
  currentRoute: CommandBarRoute | null;
  /** The sheet height already reserves the chrome row, so the body must render it whenever this is set. */
  hasChromeRow: boolean;
  labelWidth: number;
  listBodyHeight: number;
  nativeListRows: CommandBarListRow[];
  nativeListScrollRef: RefObject<ScrollBoxRenderable | null>;
  nativeOccluderRect: LayoutBounds;
  nativePaneChrome: boolean;
  onBack: () => void;
  onListHoverIndex: (index: number | null) => void;
  onListRowMouseDown: (event: any, item: ResultItem, globalIdx: number) => void;
  onListScroll: (event: CommandBarListScrollEvent) => void;
  onNativeOccluderChange?: (rect: LayoutBounds | null) => void;
  onOverlayClose: (event: any) => void;
  onQueryChange: (query: string) => void;
  /** Null where nothing says what the system looks like. */
  matchSystem: MatchSystemState | null;
  onMatchSystem: (on: boolean) => void;
  committedStyle: InterfaceStyle;
  onStyle: (style: InterfaceStyle, typed: boolean) => void;
  onThemeCommit: (themeId: string) => void;
  onThemePreview: (themeId: string | null) => void;
  panelBounds: LayoutBounds;
  queryDisplayWidth: number;
  rootGhostSuffix: string | null;
  rootShortcutFeedback: string | null;
  /** What Enter does on the root screen: runs the typed shortcut the feedback line names. */
  onRunShortcut: () => void;
  /** Line the scroll box has to reach for the selected row to be fully visible, or -1 when nothing is selected. */
  selectedScrollRowIndex: number;
  termHeight: number;
  termWidth: number;
  themePickerActive: boolean;
  themePickerFilter: string;
  themePickerRef: RefObject<ThemePickerHandle | null>;
  trailingWidth: number;
  /** Columns the highlighted instrument's price and chart take beside the list; 0 without any. */
  previewWidth: number;
  /**
   * Ticker search's Enter changes this pane's ticker (its title, as its header shows it): the
   * chrome row says so and offers the new pane the secondary action opens. Null otherwise.
   */
  tickerSearchTarget?: string | null;
  /** Runs the selected row's secondary action, as Shift+Enter does. */
  onRunSecondary?: () => void;
  /** What Enter and Shift+Enter do with the selected row, for the prompt to name (selection-hint.ts). */
  selectionKeyHints?: DialogKeyHint[] | null;
  visibleListState: ListScreenState | null;
}
