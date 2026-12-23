import type { LayoutBounds } from "../../../layout/pane-manager";
import { resolveAppHeaderHeightCells, resolveHeaderPromptGeometry } from "../../layout/shell/chrome";
import { NATIVE_COMMAND_SURFACE } from "./native-surface";
import type { CommandBarRoute } from "../workflow/types";

const BODY_MIN_ROWS = 9;
const BODY_MAX_ROWS = 26;
/** Rows a short window keeps regardless of its share, so 24-row terminals lose nothing. */
const BODY_SHORT_WINDOW_ROWS = 16;
/** Share of the window a tall one gives the list; multi-line document rows need the room. */
const BODY_HEIGHT_SHARE = 0.55;
/** Rows of the app that stay visible under the sheet on the terminal. */
const TERMINAL_BOTTOM_CLEARANCE = 6;
const DESKTOP_BOTTOM_CLEARANCE = 4;
/** Below this many columns the terminal's sheet spans the window (see `barWidth`). */
const TERMINAL_FULL_SHEET_COLUMNS = 100;
/** The theme picker is a narrow sheet, so the app it previews on stays in view beside it. */
const DESKTOP_THEME_SHEET_PX = 376;
const TERMINAL_THEME_SHEET_COLUMNS = 60;
/** One padding row above the list and one below. */
const SHEET_PADDING_ROWS = 2;
/** The chrome row plus the blank line that separates it from the first heading. */
const CHROME_ROWS = 2;

export interface CommandBarPanelLayout {
  barWidth: number;
  baseBodyHeight: number;
  bodyHeight: number;
  contentPadding: number;
  /** True when the sheet opens with a chrome row (back link, feedback) above the list. */
  hasChromeRow: boolean;
  listBodyHeight: number;
  nativeOccluderRect: LayoutBounds;
  nativePanelPaddingColumns: number;
  /** The sheet, the one thing the open bar covers: the panes beside and below it stay as they are. */
  panelBounds: LayoutBounds;
  queryDisplayWidth: number;
  labelWidth: number;
  trailingWidth: number;
  resultsInnerWidth: number;
  shouldUseCompactListHeight: boolean;
}

export function resolveCommandBarPanelLayout({
  cellHeightPx,
  cellWidthPx,
  currentRoute,
  hasRootFeedback,
  hasVisibleListState,
  laidOutPromptWidth = null,
  nativeListRowCount,
  nativePaneChrome,
  nativeWindowChrome,
  termHeight,
  termWidth,
  themePickerActive,
  themePickerRowCount,
  titleBarOverlay,
  windowFullscreen,
}: {
  cellHeightPx: number;
  cellWidthPx: number;
  currentRoute: CommandBarRoute | null;
  hasRootFeedback: boolean;
  hasVisibleListState: boolean;
  /** The open prompt's width as the desktop laid it out, in cells (prompt-width.ts). */
  laidOutPromptWidth?: number | null;
  nativeListRowCount: number;
  nativePaneChrome: boolean;
  nativeWindowChrome?: boolean;
  termHeight: number;
  termWidth: number;
  themePickerActive: boolean;
  themePickerRowCount: number;
  titleBarOverlay: boolean | undefined;
  windowFullscreen: boolean;
}): CommandBarPanelLayout {
  const prompt = resolveHeaderPromptGeometry({
    nativePaneChrome,
    nativeWindowChrome,
    termWidth,
    titleBarOverlay,
    windowFullscreen,
  });
  // The sheet is the prompt grown downward, so it takes the prompt's width:
  // the geometry's, or less where the desktop squeezed the open prompt. A
  // narrow terminal's sheet spans the window: the header's market cluster
  // squeezes the prompt, nothing squeezes the rows under it, and a pane beside
  // the sheet would show a few cells while its names were cut.
  const sheetWidth = nativePaneChrome
    ? laidOutPromptWidth != null && laidOutPromptWidth < prompt.width - 0.01 ? laidOutPromptWidth : prompt.width
    : termWidth < TERMINAL_FULL_SHEET_COLUMNS ? Math.max(prompt.width, termWidth - prompt.left - 1) : prompt.width;
  const barWidth = !themePickerActive ? sheetWidth
    : Math.min(sheetWidth, nativePaneChrome ? Math.ceil(DESKTOP_THEME_SHEET_PX * (cellHeightPx / 18) / Math.max(1, cellWidthPx)) : TERMINAL_THEME_SHEET_COLUMNS);
  const contentPadding = nativePaneChrome ? 1 : 3;
  const nativePanelPaddingColumns = nativePaneChrome
    ? Math.ceil((NATIVE_COMMAND_SURFACE.paddingXPx * 2) / Math.max(1, cellWidthPx))
    : 0;
  const nativePanelPaddingRows = nativePaneChrome
    ? Math.ceil((NATIVE_COMMAND_SURFACE.paddingYPx * 2) / Math.max(1, cellHeightPx))
    : 0;
  // A nested screen shows its back link; the root shows shortcut feedback when
  // there is any. Otherwise the list starts right under the padding row.
  const hasChromeRow = currentRoute !== null || hasRootFeedback;
  const paddingRows = nativePaneChrome ? nativePanelPaddingRows : SHEET_PADDING_ROWS;
  const chromeRows = hasChromeRow ? CHROME_ROWS : 0;
  const bottomClearance = nativePaneChrome ? DESKTOP_BOTTOM_CLEARANCE : TERMINAL_BOTTOM_CLEARANCE;
  // Budgeted for a sheet without a chrome row.
  const listBudget = Math.max(
    BODY_MIN_ROWS,
    Math.min(
      BODY_MAX_ROWS,
      termHeight - bottomClearance - paddingRows,
      Math.max(BODY_SHORT_WINDOW_ROWS, Math.floor(termHeight * BODY_HEIGHT_SHARE)),
    ),
  );
  const baseBodyHeight = Math.max(BODY_MIN_ROWS, listBudget - chromeRows);
  // The theme picker keeps its own rows rather than a list state, so it reports a count of its own.
  const compactRowCount = themePickerActive ? themePickerRowCount : nativeListRowCount;
  const shouldUseCompactListHeight = nativePaneChrome
    && (hasVisibleListState || themePickerActive);
  // The narrow theme sheet may run down the window: it covers a column, not the screen.
  const tallest = themePickerActive ? Math.max(baseBodyHeight, termHeight - bottomClearance - paddingRows) : baseBodyHeight;
  const listBodyHeight = shouldUseCompactListHeight
    ? Math.min(tallest, Math.max(1, compactRowCount))
    : baseBodyHeight;
  const bodyHeight = shouldUseCompactListHeight
    ? listBodyHeight
    : baseBodyHeight;
  const barHeight = bodyHeight + paddingRows + chromeRows;
  const appHeaderHeight = resolveAppHeaderHeightCells({ titleBarOverlay, cellHeightPx });
  const barTop = appHeaderHeight;
  const resultsInnerWidth = Math.max(12, barWidth - nativePanelPaddingColumns - contentPadding * 2);
  const trailingWidth = Math.max(8, Math.min(12, Math.floor(resultsInnerWidth * 0.18)));
  const labelWidth = Math.max(10, resultsInnerWidth - trailingWidth);
  const queryDisplayWidth = Math.max(8, resultsInnerWidth);

  return {
    barWidth,
    baseBodyHeight,
    bodyHeight,
    contentPadding,
    hasChromeRow,
    listBodyHeight,
    // Occluder coordinates are relative to the content area, which starts where
    // the sheet does, so the sheet's own top is the content origin.
    nativeOccluderRect: {
      x: prompt.left,
      y: 0,
      width: barWidth,
      height: barHeight,
    },
    nativePanelPaddingColumns,
    panelBounds: {
      x: prompt.left,
      y: barTop,
      width: barWidth,
      height: barHeight,
    },
    queryDisplayWidth,
    labelWidth,
    trailingWidth,
    resultsInnerWidth,
    shouldUseCompactListHeight,
  };
}
