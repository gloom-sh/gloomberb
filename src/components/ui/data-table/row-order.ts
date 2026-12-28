/** Moving a table's rows by a drag or a key: which rows a row moves among, and where it lands (`DataTableProps.rowReorder`). */

import { COLUMN_DRAG_THRESHOLD_CELLS } from "./column-order";
import type { DataTableRowReorder } from "./types";

/**
 * The terminal's row is as tall as two cells are wide, so a press that crosses into the next row may be a drag by one
 * place or a click near the edge that wobbled. Let go sooner than this it is the click; past COLUMN_DRAG_THRESHOLD_CELLS it is a drag.
 */
const ROW_CLICK_WOBBLE_MS = 250;

/** Whether a press that got `farthest` rows from where it began, and ended `heldMs` after, moved its row; one that did not is a click. */
export function rowPressMoves(farthest: number, heldMs: number): boolean {
  return farthest >= COLUMN_DRAG_THRESHOLD_CELLS || (farthest > 0 && heldMs >= ROW_CLICK_WOBBLE_MS);
}

/** The rows a row moves among, itself with them: `start` to `end`, `end` left out. */
export interface RowSection {
  start: number;
  end: number;
}

/** The section of the row at `index`, or null for a row that stays put. */
export function rowSectionAt<T>(items: readonly T[], index: number, sectionOf: DataTableRowReorder<T>["sectionOf"]): RowSection | null {
  if (index < 0 || index >= items.length) return null;
  const section = sectionOf(items[index]!, index);
  if (section === null) return null;
  let start = index;
  while (start > 0 && sectionOf(items[start - 1]!, start - 1) === section) start -= 1;
  let end = index + 1;
  while (end < items.length && sectionOf(items[end]!, end) === section) end += 1;
  return { start, end };
}

/** The gap a row from `from` drops into to take the place of the row at `to`, or null where it already is. */
export function rowDropBoundary(from: number, to: number): number | null {
  if (to === from) return null;
  return to > from ? to + 1 : to;
}

/** A row's move as its owner hears it: right before or after the row whose place it takes. */
export function rowMove<T>(
  items: readonly T[], from: number, to: number, keyOf: (item: T, index: number) => string,
): Parameters<DataTableRowReorder<T>["onMove"]> | null {
  if (to === from || items[from] === undefined || items[to] === undefined) return null;
  return [keyOf(items[from]!, from), keyOf(items[to]!, to), to > from ? "after" : "before"];
}

/** The rows as they are once the one at `from` took the place of the one at `to`. */
export function withRowMoved<T>(items: readonly T[], from: number, to: number): T[] {
  const next = [...items];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}
