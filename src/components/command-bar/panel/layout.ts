import type { LayoutBounds } from "../../../layout/pane-manager";
import { resolveAppHeaderHeightCells, resolveHeaderPromptGeometry } from "../../layout/shell/chrome";
import { NATIVE_COMMAND_SURFACE } from "./native-surface";
import type { CommandBarRoute } from "../workflow/types";
import { TICKER_PREVIEW_ROWS } from "../../ticker/preview";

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
/** The terminal's theme list is a narrow sheet, so the app it previews on stays in view beside it. The desktop's cards use the whole width and stay short instead. */
const TERMINAL_THEME_SHEET_COLUMNS = 60;
/** The highlighted instrument's price and chart, right of a list that has instruments and the width to spare. */
const PREVIEW_COLUMNS = 30;
const PREVIEW_GAP_COLUMNS = 3;
const PREVIEW_MIN_LIST_COLUMNS = 52;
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
  /** Columns of the instrument preview beside the list; 0 without one. */
  previewWidth: number;
  resultsInnerWidth: number;
  shouldUseCompactListHeight: boolean;
}

export function resolveCommandBarPanelLayout({
  cellHeightPx,
  cellWidthPx,
  currentRoute,
  hasInstruments = false,
  hasRootFeedback,
  hasVisibleListState,
  laidOutPromptWidth = null,
  nativeListRowCount,
  nativePaneChrome,
  nativeWindowChrome,
  termHeight,
  termWidth,
  themePickerActive,
  themePickerRowsAt,
  titleBarOverlay,
  windowFullscreen,
}: {
  cellHeightPx: number;
  cellWidthPx: number;
  currentRoute: CommandBarRoute | null;
  /** Some row of the list is an instrument, so the sheet previews the highlighted one. */
  hasInstruments?: boolean;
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
  /** Rows the theme picker takes at a width in text columns. */
  themePickerRowsAt: (width: number) => number;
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
  const barWidth = themePickerActive && !nativePaneChrome ? Math.min(sheetWidth, TERMINAL_THEME_SHEET_COLUMNS) : sheetWidth;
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
  const shouldUseCompactListHeight = nativePaneChrome
    && (hasVisibleListState || themePickerActive);
  // The themes may run down the window: seeing them side by side is the point.
  const tallest = themePickerActive ? Math.max(baseBodyHeight, termHeight - bottomClearance - paddingRows) : baseBodyHeight;
  const innerWidth = Math.max(12, barWidth - nativePanelPaddingColumns - contentPadding * 2);
  const previewWidth = hasInstruments && innerWidth >= PREVIEW_MIN_LIST_COLUMNS + PREVIEW_GAP_COLUMNS + PREVIEW_COLUMNS ? PREVIEW_COLUMNS : 0;
  // The theme picker keeps its own rows rather than a list state, so it reports a count of its own.
  const compactRowCount = themePickerActive ? themePickerRowsAt(innerWidth) : nativeListRowCount;
  const listBodyHeight = shouldUseCompactListHeight
    ? Math.min(tallest, Math.max(previewWidth > 0 ? TICKER_PREVIEW_ROWS : 1, compactRowCount))
    : baseBodyHeight;
  const bodyHeight = shouldUseCompactListHeight
    ? listBodyHeight
    : baseBodyHeight;
  const barHeight = bodyHeight + paddingRows + chromeRows;
  const appHeaderHeight = resolveAppHeaderHeightCells({ titleBarOverlay, cellHeightPx });
  const barTop = appHeaderHeight;
  const resultsInnerWidth = innerWidth - (previewWidth > 0 ? previewWidth + PREVIEW_GAP_COLUMNS : 0);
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
    previewWidth,
    resultsInnerWidth,
    shouldUseCompactListHeight,
  };
}
