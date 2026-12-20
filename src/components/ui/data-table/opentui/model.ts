import { t } from "../../../../i18n";
import { displayWidth } from "../../../../utils/format";
import { fitTableCellText, tableColumnLeadGap, tableColumnStarts } from "../../table-layout";

/** A terminal fit can omit supplemental columns. Measurements and moves still use the original order. */
export function fittedColumnIndexes(
  columns: readonly { id: string }[],
  fitted: readonly { id: string }[],
): number[] | undefined {
  if (fitted.length === columns.length) return undefined;
  const indexes = new Map(columns.map((column, index) => [column.id, index]));
  return fitted.map((column) => indexes.get(column.id)!);
}

/**
 * Where the viewport cuts a column: `inset` cells hidden on its left (past the scroll, or under a
 * frozen first column), then `width` cells that show (0 when none do).
 */
export interface DataTableColumnClip {
  inset: number;
  width: number;
}

/** Whether the viewport's edge falls inside the column, not after it. */
function clipCutsRight(clip: DataTableColumnClip, columnWidth: number): boolean {
  return clip.inset + clip.width < columnWidth;
}

/** What a figure the viewport's edge cuts shows: that a value is there, and none of its digits. */
export const CUT_FIGURE = "\u2026";

/**
 * What a cut column draws in the cells that show. A right-aligned or centred figure the edge cuts is
 * not cut down to its last digits (`1.3%` of `+11.3%`): an ellipsis stands where its visible part ends,
 * or against the edge when none of it shows, so a cell that holds something never reads as empty. A
 * cut dash (no value) shows the same mark, as a blank would say the cell is empty; only an empty cell
 * stays blank. Left-aligned text is cut by `fit`, ending in an ellipsis where the edge cuts it.
 */
export function cutColumnText(
  text: string,
  align: string | undefined,
  columnWidth: number,
  clip: DataTableColumnClip,
  fit: (text: string, width: number, cutRight: boolean) => string,
): string {
  if (clip.width <= 0) return "";
  if (align !== "right" && align !== "center") return fit(text, clip.width, clipCutsRight(clip, columnWidth));
  const placed = fit(text, columnWidth, false);
  const body = placed.trim();
  const start = placed.length - placed.trimStart().length;
  const end = start + displayWidth(body);
  const shownEnd = clip.inset + clip.width;
  if (!body) return " ".repeat(clip.width);
  if (start < clip.inset || end > shownEnd) {
    const at = Math.max(clip.inset, Math.min(end, shownEnd) - 1) - clip.inset;
    return `${" ".repeat(at)}${CUT_FIGURE}${" ".repeat(clip.width - at - 1)}`;
  }
  return `${" ".repeat(start - clip.inset)}${body}${" ".repeat(shownEnd - end)}`;
}

/**
 * A note uses only spare room: neither the label nor part of the note is cut to fit it.
 * A cut label keeps `keepEnd` whole (a contract's month), cutting what comes first.
 */
export function fitColumnCellText(
  text: string,
  width: number,
  align: string | undefined,
  clip: DataTableColumnClip | null,
  note?: string,
  keepEnd?: string,
): { text: string; note?: string; padding?: string } {
  const fit = (value: string) => clip
    ? cutColumnText(value, align, width, clip, (body, shown) => fitTableCellText(body, shown, align, keepEnd))
    : width > 0 ? fitTableCellText(value, width, align, keepEnd) : "";
  const combined = note ? `${text} ${note}` : "";
  if (combined && displayWidth(combined) <= (clip?.width ?? width)) {
    const fitted = fit(combined);
    const start = fitted.indexOf(combined);
    // A right-aligned value may fit the visible width but sit beyond its edge.
    if (start >= 0) return {
      text: fitted.slice(0, start + text.length + 1),
      note,
      padding: fitted.slice(start + combined.length),
    };
  }
  return { text: fit(text) };
}

function sameClip(a: DataTableColumnClip | null, b: DataTableColumnClip | null): boolean {
  return a === b || (a !== null && b !== null && a.inset === b.inset && a.width === b.width);
}

/**
 * The previous clips when the new ones say the same, so the memoized rows a
 * horizontal scroll did not change keep their props and skip the render.
 */
export function reuseDataTableColumnClips(
  previous: readonly (DataTableColumnClip | null)[] | null,
  next: (DataTableColumnClip | null)[] | null,
): readonly (DataTableColumnClip | null)[] | null {
  if (previous === next || !previous || !next) return next;
  return previous.length === next.length && next.every((clip, index) => sameClip(clip, previous[index] ?? null)) ? previous : next;
}

/**
 * What a table's header says at its right edge while columns are out of view
 * past it, longest first: the longest that fits beside the last column shown
 * whole is drawn. It names the key that scrolls there, Shift+Right in compact
 * notation (`⇧→`): a plain Right switches a pane's tabs. With that column
 * against the edge, the arrow takes the blank its label ends in. The hint
 * never hides a column: with no blank to take, the horizontal scrollbar is
 * the only sign.
 */
const MORE_COLUMNS_LABELS = ["more ⇧→", "⇧→", "→"] as const;
/** The cells the "more ⇧→" hint takes at the right edge with the blank before it, whole and at its shortest with a key. */
export const MORE_COLUMNS_HINT_WIDTH = {
  whole: displayWidth(MORE_COLUMNS_LABELS[0]) + 1,
  least: displayWidth(MORE_COLUMNS_LABELS[1]) + 1,
} as const;

export interface MoreColumnsHint {
  /** The cells the hint draws: its label, after a blank unless it takes the last column's own. */
  text: string;
  /** Where `text` starts, from the viewport's left edge. */
  left: number;
  /** Cells at the body's right edge the rows leave blank under the hint (`resolveDataTableColumnClips`). */
  reserve: number;
}

interface HintColumn {
  width: number;
  align?: string;
  /** The header label as drawn, with its sort mark. */
  label: string;
}

/**
 * Whether a column is out of view past the body's right edge at this scroll.
 * A column the edge cuts counts when it shows nothing to read: figures (and
 * dashes) cut on the right show only the cut mark (`cutColumnText`), and text
 * shows less than its label. Text cut after its label ends in an ellipsis
 * instead.
 */
function hasColumnsPastRightEdge(columns: readonly HintColumn[], starts: readonly number[], right: number): boolean {
  return columns.some((column, index) => {
    const start = starts[index] ?? 0;
    if (start + column.width <= right) return false;
    const shown = right - start;
    return shown <= 0 || (column.align ?? "left") !== "left" || shown < displayWidth(column.label);
  });
}

/**
 * The "more ⇧→" hint at the header's right edge while columns are out of view
 * past it, or null. The header's scroll box is as wide as the viewport, and
 * `besideHeader` blank cells follow it on the header row (the cell over the
 * body's vertical scrollbar); the hint, laid over the row, can reach them.
 * The hint sits after a blank: a gap, cells past the last column shown whole,
 * or that column's own trailing blank (a label shorter than its column keeps
 * one, `fitTableHeaderText`), and only cut columns give it room. Never in a
 * viewport too narrow to show a column beside it, or before it is measured.
 */
export function resolveMoreColumnsHint({
  columns,
  columnGap,
  columnStarts,
  besideHeader = 0,
  frozenFirstColumn = false,
  horizontalPadding,
  scrollLeft,
  viewportWidth,
}: {
  columns: readonly HintColumn[];
  columnGap: number;
  /** Where each column's content starts, from the first column (tableColumnStarts). */
  columnStarts: readonly number[];
  /** Blank cells right of the header's scroll box on the header row. */
  besideHeader?: number;
  frozenFirstColumn?: boolean;
  horizontalPadding: number;
  scrollLeft: number;
  viewportWidth: number;
}): MoreColumnsHint | null {
  if (columns.length === 0 || viewportWidth < MORE_COLUMNS_HINT_WIDTH.whole * 2) return null;
  const right = scrollLeft + viewportWidth;
  const starts = columns.map((_, index) => horizontalPadding + (columnStarts[index] ?? 0));
  if (!hasColumnsPastRightEdge(columns, starts, right)) return null;
  // The last column drawn whole (a frozen first column rides along with the scroll), and whether its label
  // ends in a blank of its own.
  let lastEnd = scrollLeft;
  let lastPadded = false;
  columns.forEach((column, index) => {
    const start = (starts[index] ?? 0) + (frozenFirstColumn && index === 0 ? scrollLeft : 0);
    const end = start + column.width;
    if (end > right || end <= lastEnd) return;
    lastEnd = end;
    const next = columns[index + 1];
    lastPadded = !!next && tableColumnLeadGap(columns, index + 1, columnGap) === 0 && displayWidth(column.label) < column.width;
  });
  const headerRight = right + Math.max(0, besideHeader);
  const place = (label: string) => {
    const labelStart = headerRight - displayWidth(label);
    // The rows stop where the blank before the label starts, unless that blank is the last column's own.
    const rowsEnd = labelStart === lastEnd && lastPadded ? lastEnd : labelStart - 1;
    return { text: ` ${label}`, left: labelStart - 1 - scrollLeft, reserve: Math.max(0, right - rowsEnd), fits: rowsEnd >= lastEnd };
  };
  const fitted = MORE_COLUMNS_LABELS.map((label) => place(t(label))).find((candidate) => candidate.fits);
  if (fitted) return { text: fitted.text, left: fitted.left, reserve: fitted.reserve };
  // The last column ends at the header's edge: the arrow takes its label's trailing blank, the rows keep it.
  if (lastPadded && headerRight === lastEnd) return { text: MORE_COLUMNS_LABELS[2], left: lastEnd - 1 - scrollLeft, reserve: 0 };
  return null;
}

/**
 * What a table's header says at its left edge while columns are out of view past it, longest first: "more ⇧→"
 * turned round, naming Shift+Left. Drawn only by a table that reads from its end (`DataTableProps.openAtEnd`).
 */
const EARLIER_COLUMNS_LABELS = ["⇧← more", "⇧←", "←"] as const;

/**
 * The "⇧← more" hint at the left edge of the header while columns are out of view past it, or null: the mirror of
 * `resolveMoreColumnsHint`. Beside a frozen first column it takes the blank its label leaves at its end, which the
 * columns slide under; otherwise, or with no such blank, the cells at the edge before the first column shown whole,
 * which the rows leave blank under it (`reserve`, from that edge). It never hides a column or the frozen label.
 */
export function resolveEarlierColumnsHint({
  columns,
  columnGap,
  columnStarts,
  frozenFirstColumn = false,
  horizontalPadding,
  scrollLeft,
  viewportWidth,
}: {
  columns: readonly HintColumn[];
  columnGap: number;
  /** Where each column's content starts, from the first column (tableColumnStarts). */
  columnStarts: readonly number[];
  frozenFirstColumn?: boolean;
  horizontalPadding: number;
  scrollLeft: number;
  viewportWidth: number;
}): MoreColumnsHint | null {
  if (columns.length === 0 || scrollLeft <= 0 || viewportWidth < MORE_COLUMNS_HINT_WIDTH.whole * 2) return null;
  const frozen = frozenFirstColumn ? columns[0] : undefined;
  // Where the scrolled columns show from: past a frozen first column and its gap, else the viewport's own edge.
  const edge = scrollLeft + (frozen ? horizontalPadding + frozen.width + columnGap : 0);
  let firstWhole = scrollLeft + viewportWidth;
  let past = false;
  columns.forEach((column, index) => {
    if (frozen && index === 0) return;
    const start = horizontalPadding + (columnStarts[index] ?? 0);
    if (start >= edge) {
      firstWhole = Math.min(firstWhole, start);
      return;
    }
    // Figures cut on the left show only the cut mark (`cutColumnText`); text, its first letters.
    const shown = start + column.width - edge;
    if (shown <= 0 || (column.align ?? "left") !== "left" || shown < displayWidth(column.label)) past = true;
  });
  if (!past) return null;
  const labels = EARLIER_COLUMNS_LABELS.map((label) => t(label));
  if (frozen) {
    // In the frozen header's own blank, after its label and a blank, ending where the frozen column does.
    const end = horizontalPadding + frozen.width;
    const labelEnd = horizontalPadding + displayWidth(frozen.label);
    const label = labels.find((candidate) => end - displayWidth(candidate) - 1 >= labelEnd);
    if (label) return { text: ` ${label}`, left: end - displayWidth(label) - 1, reserve: 0 };
  }
  const label = labels.find((candidate) => edge + displayWidth(candidate) + 1 <= firstWhole);
  return label ? { text: `${label} `, left: edge - scrollLeft, reserve: displayWidth(label) + 1 } : null;
}

/**
 * How many leading columns a table scrolled to its start shows whole, the
 * rows' cells under the "more ⇧→" hint aside (`resolveMoreColumnsHint`).
 */
export function columnsShownWhole({
  columns,
  columnGap,
  besideHeader = 0,
  horizontalPadding,
  viewportWidth,
}: {
  columns: readonly HintColumn[];
  columnGap: number;
  besideHeader?: number;
  horizontalPadding: number;
  viewportWidth: number;
}): number {
  const columnStarts = tableColumnStarts(columns, columnGap);
  const hint = resolveMoreColumnsHint({ columns, columnGap, columnStarts, besideHeader, horizontalPadding, scrollLeft: 0, viewportWidth });
  const right = viewportWidth - (hint?.reserve ?? 0);
  let count = 0;
  while (count < columns.length && horizontalPadding + columnStarts[count]! + columns[count]!.width <= right) count += 1;
  return count;
}

/**
 * Each column's clip at the current scroll, null for a column shown whole.
 * A frozen first column stays, and what slides under it counts as cut on the
 * left. `rightReserve` cells at the right edge show no column (under the
 * "more ⇧→" hint, `resolveMoreColumnsHint`), nor do `leftReserve` cells at the left edge, past a frozen first
 * column (under "⇧← more", `resolveEarlierColumnsHint`). Null for the whole table when every column is whole or
 * nothing is measured yet.
 */
export function resolveDataTableColumnClips({
  columnGap,
  columnStarts,
  frozenFirstColumn,
  horizontalPadding,
  leftReserve = 0,
  rightReserve = 0,
  scrollLeft,
  viewportWidth,
  widths,
  labels,
}: {
  columnGap: number;
  /** Where each column's content starts, from the first column (tableColumnStarts). */
  columnStarts: readonly number[];
  frozenFirstColumn: boolean;
  horizontalPadding: number;
  /** Cells at the left edge of the scrolled columns that show no column. */
  leftReserve?: number;
  /** Cells at the viewport's right edge that show no column. */
  rightReserve?: number;
  scrollLeft: number;
  viewportWidth: number;
  /** Each column's drawn width. */
  widths: readonly number[];
  /**
   * Each column's header as drawn, with its alignment. Text the right edge leaves fewer cells than its
   * label shows none of them: a sliver would read as a stray ellipsis, and "more ⇧→" counts the column
   * as past the edge (hasColumnsPastRightEdge).
   */
  labels?: readonly HintColumn[];
}): (DataTableColumnClip | null)[] | null {
  if (viewportWidth <= 0 || widths.length === 0) return null;
  const right = scrollLeft + viewportWidth - Math.max(0, rightReserve);
  const left = (frozenFirstColumn ? scrollLeft + horizontalPadding + (widths[0] ?? 0) + columnGap : scrollLeft) + Math.max(0, leftReserve);
  let cut = false;
  const clips = widths.map((width, index): DataTableColumnClip | null => {
    if (frozenFirstColumn && index === 0) return null;
    const start = horizontalPadding + (columnStarts[index] ?? 0);
    const end = start + width;
    if (start >= left && end <= right) return null;
    cut = true;
    const inset = Math.min(width, Math.max(0, left - start));
    const shown = Math.max(0, Math.min(end, right) - start - inset);
    const header = labels?.[index];
    const sliver = !!header && (header.align ?? "left") !== "right" && inset + shown < width && shown < displayWidth(header.label);
    return { inset, width: sliver ? 0 : shown };
  });
  return cut ? clips : null;
}

interface DataTableVisibleWindowOptions<T> {
  appViewportHeight: number;
  items: T[];
  measuredViewportHeight: number | undefined;
  overscan: number;
  scrollTop: number;
  virtualize: boolean;
}

export interface DataTableVisibleWindow<T> {
  endIndex: number;
  startIndex: number;
  viewportHeight: number;
  visibleItems: T[];
}

export function resolveDataTableVisibleWindow<T>({
  appViewportHeight,
  items,
  measuredViewportHeight,
  overscan,
  scrollTop,
  virtualize,
}: DataTableVisibleWindowOptions<T>): DataTableVisibleWindow<T> {
  // A viewport the renderer has not laid out yet reads 0 (a laid-out one is at
  // least a row): a render before the first layout keeps the default window
  // rather than drawing one row until the size change re-renders the table.
  const viewportHeight = virtualize
    ? Math.max(
        1,
        Math.min(
          measuredViewportHeight || Math.min(items.length, 16),
          Math.max(1, Math.ceil(appViewportHeight)),
        ),
      )
    : items.length;
  const startIndex = virtualize ? Math.max(scrollTop - overscan, 0) : 0;
  const endIndex = virtualize
    ? Math.min(startIndex + viewportHeight + overscan * 2, items.length)
    : items.length;

  return {
    endIndex,
    startIndex,
    viewportHeight,
    visibleItems: items.slice(startIndex, endIndex),
  };
}
