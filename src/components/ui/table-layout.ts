import { useCallback, useEffect, useState, type RefObject } from "react";
import type { ScrollBoxRenderable } from "../../ui";
import { clipToDisplayWidth, displayWidth } from "../../utils/format";
import { readerZoneLabel } from "../../utils/utc-time";

export interface TableWidthColumn {
  width: number;
  flexGrow?: number;
  /** A supplemental column shown only when every column that fits without it still fits. */
  showOnlyWhenItFits?: boolean;
  /** The fewest cells a fit narrows this column to, where the pane knows what its text needs (`tableColumnFitFloor`). */
  fitFloor?: number;
  align?: string;
  label?: string;
  /** Base header label for clock columns (`AS OF`), paired with the reader's active timezone (`AS OF CET`). */
  clockLabel?: string;
}

const TRAILING_COLUMN_GUTTER_WIDTH = 1;
const UNFITTED_COLUMNS = Symbol("unfitted table columns");
function columnHeaderLabel(column: Pick<TableWidthColumn, "label" | "clockLabel">): string | undefined {
  return column.clockLabel ? `${column.clockLabel} ${readerZoneLabel()}` : column.label;
}

export function unfittedTableColumns<C extends TableWidthColumn>(columns: readonly C[]): readonly C[] {
  type WithUnfittedColumns = C & { [UNFITTED_COLUMNS]?: readonly C[] };
  return (columns as readonly WithUnfittedColumns[]).find((column) => column[UNFITTED_COLUMNS])?.[UNFITTED_COLUMNS] ?? columns;
}

/** Preserve the pane's eligible columns for exports and reports, independently of its disclosure on screen. */
export function keepUnfittedTableColumns<C extends TableWidthColumn & { id: string }>(shown: C[], eligible: readonly C[]): C[] {
  if (!shown[0] || (shown.length >= eligible.length && unfittedTableColumns(shown) === shown)) return shown;
  return [Object.assign({ ...shown[0] }, { [UNFITTED_COLUMNS]: eligible }), ...shown.slice(1)];
}

/** Keep the pane's full set available to Show All Columns, reports and CSV. */
export function markHiddenTableColumns<C extends TableWidthColumn & { id: string }>(
  original: readonly C[],
  shown: C[],
  { restorable = false }: { restorable?: boolean } = {},
): C[] {
  return restorable ? shown : keepUnfittedTableColumns(shown, unfittedTableColumns(original));
}
/**
 * The columns when every row counts in one unit: it heads the figures (`LEVEL M BBL`) and its own column, which would
 * say it again on each row, goes (`omitWhenSame`; an export keeps both). Rows of several units keep the column as it is.
 */
export function unitInHeader<C extends TableWidthColumn & { id: string; label: string; omitWhenSame?: boolean }>(
  columns: readonly C[],
  units: readonly string[],
  figureIds: readonly string[],
  unitId = "unit",
): C[] {
  const unit = units.length >= 2 && units.every((value) => value === units[0]) ? units[0] : null;
  if (!unit) return [...columns];
  return columns.map((column) => {
    if (column.id === unitId) return { ...column, omitWhenSame: true };
    if (!figureIds.includes(column.id)) return column;
    const label = `${column.label} ${unit}`;
    return { ...column, label, width: Math.max(column.width, displayWidth(label)) };
  });
}
const WEB_CELL_UNIT = "var(--cell-w)";

/** Space the sort indicator (" \u25b2") needs on top of the header label. */
const HEADER_RESERVED_WIDTH = 2;

/** Cells the data table puts between two columns. */
export const TABLE_COLUMN_GAP = 1;

/** Extra 1-cell gap between a right-aligned column and a following left-aligned column (when `columnGap > 0`). */
export function tableColumnLeadGap(
  columns: readonly TableWidthColumn[],
  index: number,
  columnGap = TABLE_COLUMN_GAP,
): number {
  if (index <= 0 || columnGap <= 0) return 0;
  const previous = columns[index - 1];
  const column = columns[index];
  return previous?.align === "right" && (column?.align ?? "left") === "left" ? 1 : 0;
}

/**
 * How many cells a row's cell runs on past its column: the gap after it, and the lead gap before a left-aligned next
 * column. Its fill covers them, so neighbouring filled cells read as one band in both renderers.
 */
export function tableCellReach(
  columns: readonly TableWidthColumn[],
  index: number,
  columnGap = TABLE_COLUMN_GAP,
): number {
  return columnGap + (index + 1 < columns.length ? tableColumnLeadGap(columns, index + 1, columnGap) : 0);
}

/** Effective column width: at least its header label plus `HEADER_RESERVED_WIDTH`. */
export function tableColumnWidth(column: TableWidthColumn): number {
  const width = Math.max(1, Math.floor(column.width));
  const label = columnHeaderLabel(column);
  if (!label) return width;
  return Math.max(width, displayWidth(label) + HEADER_RESERVED_WIDTH);
}

function normalizeTableColumns<C extends TableWidthColumn>(columns: readonly C[]): C[] {
  return columns.map((column) => {
    const width = tableColumnWidth(column);
    return width === column.width ? column : { ...column, width };
  });
}

function padToWidth(text: string, width: number, align: string | undefined): string {
  const padding = Math.max(0, width - displayWidth(text));
  if (align === "right") return " ".repeat(padding) + text;
  if (align === "center") {
    const left = Math.floor(padding / 2);
    return " ".repeat(left) + text + " ".repeat(padding - left);
  }
  return text + " ".repeat(padding);
}

/** Fits cell text to `width` with an ellipsis if clipped; `keepEnd` preserves a trailing suffix (e.g., contract month). */
export function fitTableCellText(text: string, width: number, align?: string, keepEnd?: string): string {
  return padToWidth(clipKeepingEnd(text, width, keepEnd), width, align);
}

/** Clips `text` to `width` cells while preserving trailing `keepEnd` after the ellipsis. */
export function clipKeepingEnd(text: string, width: number, keepEnd: string | undefined): string {
  if (!keepEnd || displayWidth(text) <= width || !text.endsWith(keepEnd)) return clipToDisplayWidth(text, width);
  const lead = text.slice(0, -keepEnd.length);
  const room = width - displayWidth(keepEnd);
  if (lead.trim() === "" || room < 2) return clipToDisplayWidth(text, width);
  return `${clipToDisplayWidth(lead, room)}${keepEnd}`;
}

/** Fits a header label while reserving 1 trailing cell before the next column when space allows. */
export function fitTableHeaderText(
  text: string,
  width: number,
  align?: string,
  hasNextColumn = true,
): string {
  const reserve = hasNextColumn && displayWidth(text) < width ? 1 : 0;
  const available = width - reserve;
  const inner = padToWidth(clipToDisplayWidth(text, available), available, align);
  return reserve > 0 ? `${inner} ` : inner;
}

export function getTableWidth(
  columns: readonly TableWidthColumn[],
  columnGap = 1,
  horizontalPadding = 1,
): number {
  return columns.reduce(
    (sum, column, index) => sum + tableColumnLeadGap(columns, index, columnGap) + tableColumnWidth(column) + columnGap,
    horizontalPadding * 2,
  );
}

function dropRequiredColumnsToFit<C extends TableWidthColumn & { id: string }>(
  columns: readonly C[],
  width: number,
  dropOrder: readonly (string | readonly string[])[],
  measure: (shown: readonly C[]) => number = getTableWidth,
): C[] {
  let shown = [...columns];
  for (const step of dropOrder) {
    if (measure(shown) <= width) break;
    const ids = typeof step === "string" ? [step] : step;
    shown = shown.filter((column) => !ids.includes(column.id));
  }
  return shown;
}

/** Drops columns in `dropOrder` (single ids or atomic groups) until `measure(shown) <= width`, marking omitted ones hidden. */
export function dropColumnsToFit<C extends TableWidthColumn & { id: string }>(
  columns: readonly C[],
  width: number,
  dropOrder: readonly (string | readonly string[])[],
  measure: (shown: readonly C[]) => number = getTableWidth,
): C[] {
  const required = columns.filter((column) => !column.showOnlyWhenItFits);
  if (required.length === columns.length || required.length === 0) {
    return markHiddenTableColumns(columns, dropRequiredColumnsToFit(columns, width, dropOrder, measure));
  }
  const requiredShown = dropRequiredColumnsToFit(required, width, dropOrder, measure);
  const requiredById = new Map(requiredShown.map((column) => [column.id, column]));
  const withOptional = columns.flatMap((column) => {
    if (column.showOnlyWhenItFits) return [column];
    const shown = requiredById.get(column.id);
    return shown ? [shown] : [];
  });
  return markHiddenTableColumns(columns, measure(withOptional) <= width ? withOptional : requiredShown);
}

/** Narrow-pane drop order, least needed first (`dropColumnsToFit`). */
export type TableColumnDropOrder = readonly (string | readonly string[])[];

/** Trims wide outlier columns 1 cell at a time down to `plain`/header floors until `room(columns) >= need` for the name column. */
export function narrowColumnsForName<C extends TableWidthColumn>(
  columns: readonly C[],
  room: (columns: readonly C[]) => number,
  need: number,
  plain: number | ((column: C) => number),
): C[] {
  const floor = (column: C) => Math.max(typeof plain === "number" ? plain : plain(column), tableColumnWidth({ width: 1, label: column.label }));
  let fitted = [...columns];
  while (room(fitted) < need) {
    let widest = -1;
    for (const [index, column] of fitted.entries()) {
      if (column.width > floor(column) && (widest < 0 || column.width > fitted[widest]!.width)) widest = index;
    }
    if (widest < 0) break;
    fitted = fitted.map((column, index) => (index === widest ? { ...column, width: column.width - 1 } : column));
  }
  return fitted;
}

const FIT_TEXT_FLOOR = 12;

/** Minimum width a column can shrink to in `fitColumnsToWidth`: fixed columns stay full width; `flexGrow` shrinks to `fitFloor` or `max(12, width/2)` (never below header). */
export function tableColumnFitFloor(column: TableWidthColumn): number {
  const width = tableColumnWidth(column);
  if (!((column.flexGrow ?? 0) > 0)) return width;
  const label = columnHeaderLabel(column);
  const header = label ? displayWidth(label) + HEADER_RESERVED_WIDTH : 0;
  return Math.min(width, Math.max(header, column.fitFloor ?? Math.max(FIT_TEXT_FLOOR, Math.ceil(width / 2))));
}

/** True for "As of" date columns, which `fitColumnsToWidth` drops after ordinary unlabeled columns. */
export function isAsOfColumn(column: TableWidthColumn): boolean {
  return /^as of\b/i.test((column.clockLabel ?? column.label)?.trim() ?? "");
}

/** Proportionally narrows `flexGrow` columns toward their fit floors until total width fits `width`. */
function narrowColumnsToWidth<C extends TableWidthColumn>(columns: readonly C[], width: number, columnGap: number, horizontalPadding: number): C[] {
  const over = getTableWidth(columns, columnGap, horizontalPadding) - width;
  const set = columns.map(tableColumnWidth);
  const slack = columns.map((column, index) => set[index]! - tableColumnFitFloor(column));
  const total = slack.reduce((sum, cells) => sum + cells, 0);
  if (over <= 0 || total <= 0) return [...columns];
  const take = Math.min(over, total);
  const cut = slack.map((cells) => Math.floor(cells * take / total));
  let left = take - cut.reduce((sum, cells) => sum + cells, 0);
  for (const index of slack.map((_, at) => at).sort((a, b) => (slack[b]! - cut[b]!) - (slack[a]! - cut[a]!))) {
    if (left <= 0) break;
    if (slack[index]! > cut[index]!) { cut[index]! += 1; left -= 1; }
  }
  return columns.map((column, index) => cut[index] ? { ...column, width: set[index]! - cut[index]! } : column);
}

interface FitColumnsOptions {
  dropOrder?: TableColumnDropOrder;
  /** The columns that say what each row is. */
  identifier?: readonly string[];
  /** The column the rows are sorted by. */
  sorted?: string | null;
  /** The date columns, where `columns` carry a label that no longer says so (a translated header). */
  asOf?: readonly string[];
  /** A table that reads from its last column (periods with the newest on the right): its first columns leave first. */
  fromStart?: boolean;
  columnGap?: number;
  horizontalPadding?: number;
}

function fitRequiredColumnsToWidth<C extends TableWidthColumn & { id: string }>(
  columns: readonly C[],
  width: number,
  { dropOrder = [], identifier = [], sorted = null, asOf, fromStart = false, columnGap = TABLE_COLUMN_GAP, horizontalPadding = 1 }: FitColumnsOptions,
): C[] {
  const overflows = (shown: readonly TableWidthColumn[]) => hasMeaningfulTableHorizontalOverflow(getTableWidth(shown, columnGap, horizontalPadding), width, columnGap);
  if (width <= 0 || !overflows(columns)) return columns as C[];
  // Whether the columns fit once the ones set to grow are at their floor.
  const fits = (shown: readonly C[]) => !overflows(shown.map((column) => ({ ...column, width: tableColumnFitFloor(column) })));
  const names = new Set(identifier);
  const stays = new Set([...identifier, ...sorted ? [sorted] : []]);
  // The order as sets of the columns this table has. Sets that share one of them are one set, in the place of the
  // first: `named` keeps every id its entries wrote, so a set stays for a column the pane sorts by and does not draw.
  const present = new Set(columns.map((column) => column.id));
  const sets: { ids: string[]; named: string[] }[] = [];
  for (const entry of dropOrder) {
    const named = typeof entry === "string" ? [entry] : [...entry];
    const ids = named.filter((id) => present.has(id));
    if (!ids.length) continue;
    const [first, ...others] = sets.filter((set) => set.ids.some((id) => ids.includes(id)));
    if (!first) { sets.push({ ids, named }); continue; }
    for (const joined of [...others, { ids, named }]) {
      first.ids.push(...joined.ids.filter((id) => !first.ids.includes(id)));
      first.named.push(...joined.named);
    }
    for (const joined of others) sets.splice(sets.indexOf(joined), 1);
  }
  const listed = new Set(dropOrder.flat());
  const unlisted = columns.filter((column) => !listed.has(column.id));
  const dates = new Set(asOf ?? columns.filter(isAsOfColumn).map((column) => column.id));
  const alone = (column: C) => ({ ids: [column.id], named: [column.id] });
  const leaving = (unlistedColumns: C[]) => fromStart ? unlistedColumns.map(alone) : unlistedColumns.map(alone).reverse();
  const steps = [
    ...sets,
    ...leaving(unlisted.filter((column) => !dates.has(column.id))),
    ...leaving(unlisted.filter((column) => dates.has(column.id))),
  ];
  const hasFigure = (shown: readonly C[]) => shown.some((column) => !names.has(column.id) && !dates.has(column.id));
  let shown = [...columns];
  for (const step of steps) {
    if (fits(shown)) break;
    // A set with one column that stays, stays whole.
    if (step.named.some((id) => stays.has(id))) continue;
    const rest = shown.filter((column) => !step.ids.includes(column.id));
    if (rest.length === shown.length || (hasFigure(shown) && !hasFigure(rest))) continue;
    shown = rest;
  }
  // The least worth drawing does not fit: every column, in a table that scrolls sideways.
  if (!fits(shown)) return columns as C[];
  return narrowColumnsToWidth(shown, width, columnGap, horizontalPadding);
}

/**
 * Fits desktop/web columns into `width` without partial right-edge clipping:
 * 1. Narrows `flexGrow` columns down to `tableColumnFitFloor`.
 * 2. Drops whole columns in `dropOrder` (merging overlapping atomic sets), then unlisted columns right-to-left, or
 *    left-to-right with `fromStart` (`asOf` dates last).
 * 3. Never drops `identifier`, `sorted`, or the final non-date figure column; if the required subset still overflows, returns `columns` unchanged for horizontal scrolling.
 * Supplemental columns marked `showOnlyWhenItFits` join only when every column kept without them still fits
 * at its baseline fit width.
 */
export function fitColumnsToWidth<C extends TableWidthColumn & { id: string }>(
  columns: readonly C[],
  width: number,
  options: FitColumnsOptions = {},
): C[] {
  const columnGap = options.columnGap ?? TABLE_COLUMN_GAP;
  const horizontalPadding = options.horizontalPadding ?? 1;
  const overflows = (shown: readonly TableWidthColumn[]) =>
    hasMeaningfulTableHorizontalOverflow(getTableWidth(shown, columnGap, horizontalPadding), width, columnGap);
  if (width <= 0 || !overflows(columns)) return columns as C[];
  const required = columns.filter((column) => !column.showOnlyWhenItFits);
  if (required.length === columns.length || required.length === 0) {
    return fitRequiredColumnsToWidth(columns, width, options);
  }
  const requiredShown = fitRequiredColumnsToWidth(required, width, options);
  const requiredById = new Map(requiredShown.map((column) => [column.id, column]));
  const withOptional = columns.flatMap((column) => {
    if (column.showOnlyWhenItFits) return [column];
    const shown = requiredById.get(column.id);
    return shown ? [shown] : [];
  });
  const narrowed = narrowColumnsToWidth(withOptional, width, columnGap, horizontalPadding);
  return overflows(narrowed) || !keepsBaselineColumnWidths(requiredShown, narrowed) ? requiredShown : narrowed;
}

/** A supplemental column may share space only while every kept baseline column keeps its fit width. */
function keepsBaselineColumnWidths<C extends TableWidthColumn>(
  baseline: readonly C[],
  fitted: readonly C[],
): boolean {
  const fittedBaseline = fitted.filter((column) => !column.showOnlyWhenItFits);
  return fittedBaseline.length === baseline.length
    && baseline.every((column, index) => tableColumnWidth(fittedBaseline[index]!) >= tableColumnWidth(column));
}

/** A supplemental column cannot narrow a baseline column below the content that fit before it. */
function keepsBaselineContentWidths<C extends TableWidthColumn>(
  baselineColumns: readonly C[],
  baselineContentWidths: readonly (number | null)[],
  baseline: readonly C[],
  fitted: readonly C[],
): boolean {
  const fittedBaseline = fitted.filter((column) => !column.showOnlyWhenItFits);
  return fittedBaseline.length === baseline.length && baseline.every((column, index) => {
    const kept = fittedBaseline[index]!;
    const original = baselineColumns[index]!;
    const width = tableColumnWidth(original);
    const floor = original.label ? Math.min(width, displayWidth(original.label) + HEADER_RESERVED_WIDTH) : 1;
    const content = baselineContentWidths[index];
    const want = content == null ? width : Math.max(floor, Math.ceil(content));
    return tableColumnWidth(kept) >= Math.min(tableColumnWidth(column), want);
  });
}

/** Start offset (in cells) of each already-normalized column including gaps and lead gaps. */
export function tableColumnStarts(columns: readonly TableWidthColumn[], columnGap = 1): number[] {
  const starts: number[] = [];
  let offset = 0;
  columns.forEach((column, index) => {
    offset += tableColumnLeadGap(columns, index, columnGap);
    starts.push(offset);
    offset += column.width + columnGap;
  });
  return starts;
}

const ROW_LABEL_MIN_WIDTH = 4;

/** Pins the first column on horizontal overflow when `freezeFirstColumn` is unset and it is >=4 cells wide while leaving >=50% viewport width. */
export function tableFreezesFirstColumn({
  freezeFirstColumn,
  columns,
  columnGap = 1,
  horizontalPadding = 1,
  viewportWidth,
  overflows,
}: {
  freezeFirstColumn: boolean | undefined;
  columns: readonly TableWidthColumn[];
  columnGap?: number;
  horizontalPadding?: number;
  viewportWidth: number;
  overflows: boolean;
}): boolean {
  if (freezeFirstColumn !== undefined) return freezeFirstColumn;
  const first = columns[0];
  if (!overflows || !first || columns.length < 2 || viewportWidth <= 0) return false;
  const width = tableColumnWidth(first);
  return width >= ROW_LABEL_MIN_WIDTH && (horizontalPadding + width + columnGap) * 2 <= viewportWidth;
}

/** Column-aligned scroll stops past a frozen first column plus the final edge that reveals the last column whole. */
function frozenBoardStops(columns: readonly TableWidthColumn[], columnGap: number, horizontalPadding: number, viewportWidth: number) {
  const normalized = normalizeTableColumns(columns);
  const starts = tableColumnStarts(normalized, columnGap);
  const frozenWidth = (normalized[0]?.width ?? 0) + columnGap;
  const edges = starts.slice(1).map((start) => start - frozenWidth).filter((edge) => edge > 0);
  const last = normalized.length - 1;
  const lastShown = Math.max(0, horizontalPadding + (starts[last] ?? 0) + (normalized[last]?.width ?? 0) - viewportWidth);
  return { edges, end: edges.find((edge) => edge >= lastShown) ?? null };
}

/**
 * Where a table scrolled to its end stops: as far as it goes, or beside a frozen first column the last stop that
 * shows a column whole there (`tableScrollStep`'s end), short of a far edge that would cut that column.
 */
export function tableScrollEnd({
  columns,
  columnGap = 1,
  horizontalPadding = 1,
  frozenFirstColumn = false,
  viewportWidth,
  maxLeft,
}: {
  columns: readonly TableWidthColumn[];
  columnGap?: number;
  horizontalPadding?: number;
  frozenFirstColumn?: boolean;
  viewportWidth: number;
  maxLeft: number;
}): number {
  if (!frozenFirstColumn) return Math.max(0, maxLeft);
  const { end } = frozenBoardStops(columns, columnGap, horizontalPadding, viewportWidth);
  return Math.max(0, Math.min(maxLeft, end ?? maxLeft));
}

/** Computes a half-viewport horizontal scroll step, snapping to column edges when the first column is frozen. */
export function tableScrollStep({
  columns,
  columnGap = 1,
  horizontalPadding = 1,
  frozenFirstColumn = false,
  scrollLeft,
  direction,
  viewportWidth,
  maxLeft,
}: {
  columns: readonly TableWidthColumn[];
  columnGap?: number;
  horizontalPadding?: number;
  frozenFirstColumn?: boolean;
  scrollLeft: number;
  direction: -1 | 1;
  viewportWidth: number;
  maxLeft: number;
}): number {
  const step = Math.max(1, Math.floor(viewportWidth / 2));
  const target = scrollLeft + direction * step;
  if (!frozenFirstColumn) return Math.max(0, Math.min(maxLeft, target));
  const board = frozenBoardStops(columns, columnGap, horizontalPadding, viewportWidth);
  const end = Math.min(maxLeft, board.end ?? maxLeft);
  const stops = [...new Set([0, ...board.edges.filter((edge) => edge < end), end])];
  const onward = stops.filter((stop) => (direction > 0 ? stop > scrollLeft : stop < scrollLeft));
  if (onward.length === 0) return Math.max(0, Math.min(end, scrollLeft));
  const within = onward.filter((stop) => (direction > 0 ? stop <= target : stop >= target));
  if (within.length > 0) return direction > 0 ? Math.max(...within) : Math.min(...within);
  return direction > 0 ? Math.min(...onward) : Math.max(...onward);
}

/** Computes horizontal scroll offset to center `columnIndex`, snapping to column edges when the first column is frozen. */
export function tableRevealLeft({
  columns,
  columnGap = 1,
  horizontalPadding = 1,
  frozenFirstColumn = false,
  columnIndex,
  viewportWidth,
  maxLeft,
}: {
  columns: readonly TableWidthColumn[];
  columnGap?: number;
  horizontalPadding?: number;
  frozenFirstColumn?: boolean;
  columnIndex: number;
  viewportWidth: number;
  maxLeft: number;
}): number {
  const normalized = normalizeTableColumns(columns);
  const starts = tableColumnStarts(normalized, columnGap);
  const column = normalized[columnIndex];
  if (!column || viewportWidth <= 0 || maxLeft <= 0) return 0;
  const frozenEnd = frozenFirstColumn && columnIndex > 0 ? horizontalPadding + (normalized[0]?.width ?? 0) + columnGap : 0;
  const start = horizontalPadding + starts[columnIndex]!;
  const centred = start + column.width / 2 - (frozenEnd + (viewportWidth - frozenEnd) / 2);
  const clamp = (left: number) => Math.max(0, Math.min(maxLeft, left));
  if (!frozenFirstColumn) return clamp(Math.round(centred));
  // A column edge just past the frozen column, the nearest to centring it that still shows it whole.
  const shows = (left: number) => start - left >= frozenEnd && start + column.width - left <= viewportWidth;
  const edges = [0, ...starts.slice(1).map((edge) => edge - (normalized[0]?.width ?? 0) - columnGap), maxLeft]
    .map(clamp).filter(shows);
  return edges.length ? edges.reduce((best, edge) => Math.abs(edge - centred) < Math.abs(best - centred) ? edge : best)
    : clamp(Math.round(centred));
}

/** Trailing blank cells needed past the last column so scrolling to the far edge aligns cleanly beside a frozen first column. */
export function tableFarEdgePad({
  columns,
  columnGap = 1,
  horizontalPadding = 1,
  contentWidth,
  viewportWidth,
}: {
  columns: readonly TableWidthColumn[];
  columnGap?: number;
  horizontalPadding?: number;
  contentWidth: number;
  viewportWidth: number;
}): number {
  const maxLeft = contentWidth - viewportWidth;
  if (viewportWidth <= 0 || maxLeft <= 0) return 0;
  const { end } = frozenBoardStops(columns, columnGap, horizontalPadding, viewportWidth);
  return end == null ? 0 : Math.max(0, end - maxLeft);
}

export function hasMeaningfulTableHorizontalOverflow(
  tableWidth: number,
  viewportWidth: number,
  columnGap = TRAILING_COLUMN_GUTTER_WIDTH,
): boolean {
  return viewportWidth > 0 && tableWidth - viewportWidth > columnGap;
}

/** Actual drawn terminal column widths per body scroll box (after `fitTableColumns`), used by keyboard scroll steps. */
export const drawnTableColumns = new WeakMap<object, readonly TableWidthColumn[]>();

function growColumns(widths: number[], targets: readonly number[], indexes: readonly number[], extra: number): number {
  let left = extra;
  while (left > 0) {
    const short = indexes.filter((index) => widths[index]! < targets[index]!);
    if (short.length === 0) break;
    for (const index of short) {
      if (left <= 0) break;
      widths[index]! += 1;
      left -= 1;
    }
  }
  return left;
}

/**
 * Rebalances terminal column widths against measured `contentWidths` and `viewportWidth`:
 * reclaims unused whitespace down to header floors, reallocates room to clipped columns (then restores slack),
 * and when still overflowing keeps as many leading columns whole beside `edgeHint` as possible.
 * Returns `columns` unchanged if fitting does not reveal more columns or unclip any column.
 */
function fitTableColumnsCore<C extends TableWidthColumn>(
  columns: readonly C[],
  contentWidths: readonly (number | null)[],
  viewportWidth: number,
  columnGap = 1,
  horizontalPadding = 1,
  edgeHint: {
    least: number;
    whole: number;
    /** How many leading columns these widths show whole beside the hint, as the table draws it. */
    shownWhole?: (columns: readonly C[]) => number;
  } = { least: 0, whole: 0 },
): C[] {
  const set = normalizeTableColumns(columns);
  if (viewportWidth <= 0 || set.length === 0) return set;
  const floors = set.map((column) => (column.label ? Math.min(column.width, displayWidth(column.label) + HEADER_RESERVED_WIDTH) : 1));
  const wants = set.map((column, index) => {
    const content = contentWidths[index];
    return content == null ? column.width : Math.max(floors[index]!, Math.ceil(content));
  });
  const cut = set.flatMap((column, index) => (wants[index]! > column.width ? [index] : []));
  const room = Math.floor(viewportWidth);
  const overflows = hasMeaningfulTableHorizontalOverflow(getTableWidth(set, columnGap, horizontalPadding), room, columnGap);
  if (cut.length === 0 && !overflows) return set;
  const widths = set.map((column, index) => Math.min(column.width, wants[index]!));
  const sized = () => set.map((column, index) => (widths[index] === column.width ? column : { ...column, width: widths[index]! }));
  const setWidths = set.map((column) => column.width);
  const cutGrew = (indexes: readonly number[]) => indexes.some((index) => widths[index]! > setWidths[index]!);
  let extra = room - getTableWidth(sized(), columnGap, horizontalPadding);
  if (extra >= 0) {
    extra = growColumns(widths, wants, cut, extra);
    if (!overflows && !cutGrew(cut)) return set;
    growColumns(widths, setWidths, set.map((_, index) => index), extra);
    return sized();
  }
  // Where the first `count` columns end, without the blank after the last.
  const prefixEnd = (count: number, columns: readonly C[] = sized()) => (
    getTableWidth(columns.slice(0, count), columnGap, horizontalPadding) - columnGap - horizontalPadding
  );
  const least = edgeHint.least > 0 ? edgeHint.least : horizontalPadding;
  // What the first `count` columns keep after them: the hint, or the padding, while columns follow; after the
  // last its padding, unless the set widths already ran into it: the table runs no further past the edge.
  const lastTail = Math.max(0, Math.min(horizontalPadding, room - prefixEnd(set.length, set)));
  const tail = (count: number) => (count < set.length ? least : lastTail);
  let count = 0;
  while (count < set.length && prefixEnd(count + 1) + tail(count + 1) <= room) count += 1;
  if (count === 0) return sized();
  // The columns the set widths show whole, the last one's blank past it cut or not: a fit never shows fewer.
  const shownWhole = edgeHint.shownWhole ?? ((columns: readonly C[]) => {
    let shown = 0;
    while (shown < set.length && prefixEnd(shown + 1, columns) + (shown + 1 < set.length ? least : 0) <= room) shown += 1;
    return shown;
  });
  const setCount = shownWhole(set);
  if (count < setCount) return set;
  const shown = set.slice(0, count).map((_, index) => index);
  extra = room - tail(count) - prefixEnd(count);
  const shownCut = cut.filter((index) => index < count);
  extra = growColumns(widths, wants, shownCut, extra);
  if (count === setCount && !cutGrew(shownCut)) return set;
  if (count < set.length) {
    // Kept for the hint's whole form, a last column after them would have that many cells in view, which text
    // shows cut rather than leave to the hint when they reach its label (hasColumnsPastRightEdge). With more
    // columns past it the hint shows anyway.
    const next = set[count]!;
    const nextInView = edgeHint.whole - columnGap - tableColumnLeadGap(sized(), count, columnGap);
    const nextShowsText = count === set.length - 1 && (next.align ?? "left") !== "right" && nextInView >= displayWidth(next.label ?? "");
    const wholeHint = Math.max(0, edgeHint.whole - least);
    if (edgeHint.least > 0 && wholeHint > 0 && extra >= wholeHint && !nextShowsText) extra -= wholeHint;
  }
  growColumns(widths, setWidths, shown, extra);
  const fitted = sized();
  return cutGrew(shownCut) || shownWhole(fitted) > setCount ? fitted : set;
}

/**
 * Fits terminal columns to `viewportWidth`. A supplemental column marked `showOnlyWhenItFits` stays only when
 * every baseline column fits whole and adding it still fits without narrowing any baseline column below the
 * content that fit without it.
 */
export function fitTableColumns<C extends TableWidthColumn>(
  columns: readonly C[],
  contentWidths: readonly (number | null)[],
  viewportWidth: number,
  columnGap = 1,
  horizontalPadding = 1,
  edgeHint: {
    least: number;
    whole: number;
    /** How many leading columns these widths show whole beside the hint, as the table draws it. */
    shownWhole?: (columns: readonly C[]) => number;
  } = { least: 0, whole: 0 },
): C[] {
  if (!columns.some((column) => column.showOnlyWhenItFits)) {
    return fitTableColumnsCore(columns, contentWidths, viewportWidth, columnGap, horizontalPadding, edgeHint);
  }
  const room = Math.floor(viewportWidth);
  const fitsWhole = (fitted: readonly C[]) => !hasMeaningfulTableHorizontalOverflow(
    getTableWidth(fitted, columnGap, horizontalPadding),
    room,
    columnGap,
  );
  const baselineColumns = columns.filter((column) => !column.showOnlyWhenItFits);
  const baselineContentWidths = contentWidths.filter((_, index) => !columns[index]?.showOnlyWhenItFits);
  const baseline = fitTableColumnsCore(
    baselineColumns,
    baselineContentWidths,
    viewportWidth,
    columnGap,
    horizontalPadding,
    edgeHint,
  );
  if (!fitsWhole(baseline)) return baseline;
  const withOptional = fitTableColumnsCore(columns, contentWidths, viewportWidth, columnGap, horizontalPadding, edgeHint);
  return fitsWhole(withOptional)
    && keepsBaselineContentWidths(baselineColumns, baselineContentWidths, baseline, withOptional)
    ? withOptional
    : baseline;
}

export function expandTableColumns<C extends TableWidthColumn>(
  columns: readonly C[],
  targetWidth: number,
  columnGap = 1,
  horizontalPadding = 1,
): C[] {
  const normalized = normalizeTableColumns(columns);
  const currentWidth = getTableWidth(normalized, columnGap, horizontalPadding);
  const extraWidth = Math.floor(targetWidth) - currentWidth;
  if (extraWidth <= 0) return normalized;

  const growIndex = normalized.findIndex((column) => (column.flexGrow ?? 0) > 0);
  if (growIndex < 0) return normalized;

  return normalized.map((column, index) => {
    return index === growIndex ? { ...column, width: column.width + extraWidth } : column;
  });
}

function columnMinCh(column: TableWidthColumn): number {
  const width = tableColumnWidth(column);
  const headerFloor = column.label
    ? Math.min(width, displayWidth(column.label) + HEADER_RESERVED_WIDTH)
    : 0;
  const heuristic = (() => {
    if ((column.flexGrow ?? 0) > 0) {
      return Math.max(8, Math.min(18, Math.floor(width * 0.35)));
    }
    if (column.align === "right") {
      return Math.max(3, Math.min(width, 8));
    }
    if (width >= 16) {
      return Math.max(8, Math.min(16, Math.floor(width * 0.35)));
    }
    return Math.max(1, Math.min(width, 8));
  })();
  return Math.max(heuristic, headerFloor);
}

function columnFlexWeight(column: TableWidthColumn): number {
  const flexGrow = column.flexGrow ?? 0;
  const baseWeight = tableColumnWidth(column);
  return flexGrow > 0 ? baseWeight * Math.max(1, flexGrow) : baseWeight;
}

function cellWidthCss(width: number): string {
  return `calc(${width} * ${WEB_CELL_UNIT})`;
}

/**
 * Grid tracks for the desktop table. A column's lead gap is part of its own
 * track (the cell sits after it as a margin), so the tracks add up to
 * getTableWidth and the row and header grids stay in step.
 */
export function buildTableGridTemplateColumns(
  columns: readonly TableWidthColumn[],
  fillAvailableWidth = true,
  columnGap = TABLE_COLUMN_GAP,
): string {
  const hasFlexColumn = columns.some((column) => (column.flexGrow ?? 0) > 0);
  return columns
    .map((column, index) => {
      const lead = tableColumnLeadGap(columns, index, columnGap);
      const width = tableColumnWidth(column) + lead;
      const minWidth = cellWidthCss(columnMinCh(column) + lead);
      if (!fillAvailableWidth) {
        return `minmax(${minWidth}, ${cellWidthCss(width)})`;
      }
      if (!hasFlexColumn || (column.flexGrow ?? 0) > 0) {
        return `minmax(${minWidth}, ${columnFlexWeight(column) + lead}fr)`;
      }
      return `minmax(${minWidth}, ${cellWidthCss(width)})`;
    })
    .join(" ");
}

export function useMeasuredTableContentWidth(
  tableWidth: number,
  headerScrollRef: RefObject<ScrollBoxRenderable | null> | undefined,
  scrollRef: RefObject<ScrollBoxRenderable | null> | undefined,
) {
  const [viewportWidth, setViewportWidth] = useState(0);

  const measureContentWidth = useCallback(() => {
    const bodyWidth = scrollRef?.current?.viewport?.width || scrollRef?.current?.width || 0;
    const headerWidth = headerScrollRef?.current?.viewport?.width || headerScrollRef?.current?.width || 0;
    const nextWidth = bodyWidth || headerWidth;
    setViewportWidth((current) => current === nextWidth ? current : nextWidth);
  }, [headerScrollRef, scrollRef]);
  const scheduleContentWidthMeasure = useCallback(() => {
    measureContentWidth();
    queueMicrotask(measureContentWidth);
  }, [measureContentWidth]);

  useEffect(scheduleContentWidthMeasure, [scheduleContentWidthMeasure]);

  return {
    contentWidth: Math.max(tableWidth, viewportWidth),
    viewportWidth,
    measureContentWidth: scheduleContentWidthMeasure,
  };
}

export function tableContentWidthProps(contentWidth: number) {
  return {
    width: contentWidth,
  };
}
