import type { ReactNode } from "react";
import { t } from "../../i18n";
import type { ThemeColors } from "../../theme/colors";
import { useThemeColors } from "../../theme/theme-context";
import { Box, Text, TextAttributes, useUiCapabilities } from "../../ui";
import { MISSING_VALUE, clipToDisplayWidth, displayWidth, padTo } from "../../utils/format";
import { NATIVE_CLIP_STYLE } from "./clip-style";
import { SplitBar, type SplitBarPart } from "./split-bar";
import { formatDaysInText, withoutPaddedDays } from "../../utils/day-format";

/** `marketUp` and `marketDown` say which way a figure went; `positive` and `negative` say it is good or bad news about a state. */
export type StatTone = "neutral" | "marketUp" | "marketDown" | "positive" | "negative" | "warning" | "accent" | "muted";

/** A figure's tone as a theme colour; undefined for `neutral`, which keeps the component's own text colour. */
export function statToneColor(tone: StatTone | undefined, colors: ThemeColors): string | undefined {
  switch (tone) {
    case "marketUp": return colors.marketUp;
    case "marketDown": return colors.marketDown;
    case "positive": return colors.positive;
    case "negative": return colors.negative;
    case "warning": return colors.warning;
    case "accent": return colors.borderFocused;
    case "muted": return colors.textDim;
    default: return undefined;
  }
}

/**
 * One read-only figure in a StatGrid: a label, the value, and optional muted
 * context after it (a date, a percentile, a window).
 */
export interface StatItem {
  id?: string;
  /** Opt in only for figures that must survive ahead of table rows and pass screenshot certification. */
  essential?: boolean;
  label: string;
  value: string;
  detail?: string;
  /** Shorter forms of `detail`, longest first (an empty one shows none). */
  detailVariants?: readonly string[];
  tone?: StatTone;
  /** A domain colour (a price change, a series). Wins over `tone`. */
  color?: string;
  /** Takes a whole row, e.g. a figure with a long window description. */
  wide?: boolean;
  /** Takes this many columns of a grid whose pane sets its column count, e.g. a figure with a date beside two short ones. */
  span?: number;
  /** A whole and its parts (a Buy/Hold/Sell mix), drawn as a bar after the value when the cell has room. */
  split?: readonly SplitBarPart[];
}

export interface StatGridProps {
  items: StatItem[];
  width: number;
  /** Fixed column count; by default as many as fit, up to 4, a figure with a long note taking several (autoLayout). */
  columns?: number;
  /** The most lines the grid takes. */
  maxLines?: number;
}

const MAX_COLUMNS = 4;
const MAX_LABEL_CHARS = 18;
/** Terminal gap between cells. */
const CELL_GAP = 2;
/** The narrowest a cell is laid out, whatever the column count. */
const MIN_CELL_WIDTH = 8;
/** Cells a split bar takes after its value. */
const SPLIT_BAR_CELLS = 12;

function labelChars(items: StatItem[]): number {
  return Math.min(MAX_LABEL_CHARS, Math.max(4, ...items.map((item) => displayWidth(t(item.label)))));
}

/** The form of the detail the columns are sized by: the shortest. */
function sizingDetail(item: StatItem): string | undefined {
  return item.detailVariants?.length ? item.detailVariants[item.detailVariants.length - 1] : item.detail;
}

/** The longest form of a cell's detail that fits `room` cells, else its shortest. */
function fittingStatDetail(item: Pick<StatItem, "detail" | "detailVariants">, room: number): string | undefined {
  if (!item.detail || !item.detailVariants?.length) return item.detail;
  const forms = [item.detail, ...item.detailVariants];
  return forms.find((form) => displayWidth(form) <= room) ?? forms[forms.length - 1];
}

function naturalWidth(item: StatItem, labels: number): number {
  // A split bar takes the room the cell has left and is not counted here.
  const sized = sizingDetail(item);
  const detail = sized ? displayWidth(sized) + 2 : 0;
  return labels + 1 + displayWidth(item.value) + detail + CELL_GAP;
}

/** Columns a StatGrid uses at this width: as many as fit whole, spread evenly over the rows. */
export function statGridColumns(items: StatItem[], width: number): number {
  const cells = items.filter((item) => !item.wide);
  if (cells.length === 0) return 1;
  const labels = labelChars(items);
  const widest = Math.max(...cells.map((item) => naturalWidth(item, labels)));
  const fit = Math.max(1, Math.min(MAX_COLUMNS, cells.length, Math.floor((width - 2) / widest)));
  const rows = Math.ceil(cells.length / fit);
  return Math.ceil(cells.length / rows);
}

/** Columns a cell takes in a grid of `columns`. */
function cellSpan(item: StatItem, columns: number): number {
  return Math.max(1, Math.min(columns, item.span ?? 1));
}

function spanned(row: StatItem[], columns: number): number {
  return row.reduce((taken, item) => taken + cellSpan(item, columns), 0);
}

function layoutRows(items: StatItem[], columns: number): StatItem[][] {
  const rows: StatItem[][] = [];
  for (const item of items) {
    const last = rows[rows.length - 1];
    if (item.wide || !last || last[0]?.wide || spanned(last, columns) + cellSpan(item, columns) > columns) rows.push([item]);
    else last.push(item);
  }
  return rows;
}

/** What a grid's cells share: the label column, the inner width and one cell's width, in terminal cells. */
function gridGeometry(items: StatItem[], width: number, columns: number, nativePaneChrome: boolean) {
  const labels = labelChars(items);
  const innerWidth = Math.max(1, width - (nativePaneChrome ? 0 : 2));
  const cellWidth = Math.max(MIN_CELL_WIDTH, Math.floor((innerWidth - CELL_GAP * (columns - 1)) / columns));
  const widestValue = Math.max(0, ...items.filter((item) => !item.wide && cellSpan(item, columns) === 1).map((item) => displayWidth(item.value)));
  return { labels, innerWidth, cellWidth, widestValue };
}

/** A cell's width: the row for a `wide` item, else its columns and the gaps between them. */
function itemWidth(item: StatItem, columns: number, { innerWidth, cellWidth }: { innerWidth: number; cellWidth: number }): number {
  const span = cellSpan(item, columns);
  return item.wide ? innerWidth : cellWidth * span + CELL_GAP * (span - 1);
}

/**
 * The label's column in a cell `width` wide: it grows into what the grid's widest value leaves, and
 * never gets less than half the cell, so one long value cannot cut every label in a grid with a fixed column count.
 */
function cellLabelWidth(width: number, labels: number, widestValue: number): number {
  return Math.min(labels + 1, Math.max(4, Math.floor(width * 0.5), width - widestValue - 1));
}

/** Cells a split bar takes after a value that leaves `room` in its column; none when too few to read. */
function splitBarCells(room: number): number {
  return room >= 4 ? Math.min(SPLIT_BAR_CELLS, room) : 0;
}

/**
 * Whether the shortest form of `item`'s detail fits beside its value in one cell of a grid of `items`
 * with `columns` columns, measured in terminal cells as a one-line cell draws it (the desktop's cell is never narrower).
 */
export function statDetailFits(items: StatItem[], width: number, columns: number, item: StatItem): boolean {
  const shortest = sizingDetail(item);
  if (!shortest) return true;
  const { labels, innerWidth, cellWidth, widestValue } = gridGeometry(items, width, Math.max(1, columns), false);
  const own = itemWidth({ ...item, wide: false }, Math.max(1, columns), { innerWidth, cellWidth });
  const valueWidth = Math.max(1, own - cellLabelWidth(own, labels, widestValue));
  const value = displayWidth(clipToDisplayWidth(item.value, valueWidth));
  const barCells = item.split ? splitBarCells(valueWidth - value - 1) : 0;
  return displayWidth(shortest) <= valueWidth - value - (barCells ? barCells + 1 : 0) - 2;
}

const MONTH = "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?";
/** A date, time or day count in a cell: `2026-10-29`, `18:00`, `Dec 9`, `30 Sep`, `Dec '26`, `2026`, `in 40 days`, `3d ago`. */
const DATED = new RegExp([
  "\\d{4}-\\d{2}",
  "\\b\\d{1,2}:\\d{2}\\b",
  `\\b${MONTH} (?:'\\d{2}|\\d{1,4})\\b`,
  `\\b\\d{1,2} ${MONTH}(?![a-z])`,
  "\\b(?:19|20)\\d{2}\\b",
  "\\bin \\d+ ?(?:d|days?|wks?|weeks?|mo|months?)\\b",
  "\\b\\d+ ?(?:d|h|m|min|days?|hours?) ago\\b",
].join("|"));

/** `text` cut to `room` after its last whole word that fits, behind a `…`; mid-word only when its first word does not fit. */
function clipWords(text: string, room: number): string {
  if (displayWidth(text) <= room) return text;
  const words = text.split(" ");
  for (let count = words.length - 1; count > 0; count--) {
    const kept = `${words.slice(0, count).join(" ")}…`;
    if (displayWidth(kept) <= room) return kept;
  }
  return clipToDisplayWidth(text, room);
}

/**
 * A one-line cell's detail in `room` cells: whole, else its leading ` · `
 * parts that fit, else its leading words behind a `…` where they keep at
 * least half of it; otherwise none, as a figure cut to `0...` or a stub such
 * as `to…` says nothing (review, 12 Nov 2026: OMON's `pctl 4...`, `25d...`).
 */
function oneLineDetail(text: string, room: number): string {
  if (displayWidth(text) <= room) return text;
  const parts = text.split(" · ");
  for (let count = parts.length - 1; count > 0; count--) {
    const kept = parts.slice(0, count).join(" · ");
    if (displayWidth(kept) <= room) return kept;
  }
  const words = parts[0]!.split(" ");
  for (let count = words.length - 1; count > 0; count--) {
    const kept = words.slice(0, count).join(" ");
    if (displayWidth(kept) + 1 <= room) return displayWidth(kept) * 2 >= displayWidth(text) ? `${kept}…` : "";
  }
  return "";
}

/**
 * `text` cut to `width` without cutting a date: its ` · ` parts that have none
 * give way first, from the last, cut short at a word and then to a `…` that
 * says something is left out; then the words before a part's date
 * (`1,561,837 shares… 16:02:15.123`). Only dates too wide for the width are
 * cut at their end.
 */
function cutKeepingDates(text: string, width: number): string {
  const parts = text.split(" · ");
  const joined = () => parts.join(" · ");
  const roomFor = (index: number) => width - (displayWidth(joined()) - displayWidth(parts[index]!));
  for (let index = parts.length - 1; index >= 0 && displayWidth(joined()) > width; index--) {
    const part = parts[index]!;
    if (DATED.test(part)) continue;
    const room = roomFor(index);
    if (room >= 4) parts[index] = clipWords(part, room);
    else if (parts[index + 1] !== "…" && part !== "…") parts[index] = "…";
    else parts.splice(index, 1);
  }
  for (let index = parts.length - 1; index >= 0 && displayWidth(joined()) > width; index--) {
    const part = parts[index]!;
    const at = part.search(DATED);
    if (at <= 0) continue;
    const date = part.slice(at);
    const room = roomFor(index) - displayWidth(date) - 1;
    parts[index] = room >= 4 ? `${clipWords(part.slice(0, at).trimEnd(), room)} ${date}` : date;
  }
  return clipToDisplayWidth(joined(), width);
}

/**
 * `text` on at most two lines no wider than `width`: broken after the ` · `
 * parts that fit the first, else at its last space that does; the second line
 * is cut where it has no date (cutKeepingDates). The desktop and the web keep
 * both whole, for CSS to cut where the cell ends.
 */
function twoLines(text: string, width: number, nativePaneChrome: boolean): string[] {
  const parts = text.split(" · ");
  let first = "";
  let taken = 0;
  for (; taken < parts.length; taken++) {
    const next = first ? `${first} · ${parts[taken]}` : parts[taken]!;
    if (displayWidth(next) > width) break;
    first = next;
  }
  let rest = parts.slice(taken).join(" · ");
  if (!first) {
    // The first part alone is wider than a line: it breaks at a space, or is cut.
    const words = parts[0]!.split(" ");
    let count = 0;
    while (count < words.length && displayWidth(words.slice(0, count + 1).join(" ")) <= width) count++;
    first = count ? words.slice(0, count).join(" ") : nativePaneChrome ? words[0]! : clipToDisplayWidth(words[0]!, width);
    rest = [words.slice(Math.max(1, count)).join(" "), ...parts.slice(1)].filter(Boolean).join(" · ");
  }
  return rest ? [first, nativePaneChrome ? rest : cutKeepingDates(rest, width)] : [first];
}

/**
 * The end of a wrapped cell's line that the desktop and the web keep whole
 * while CSS cuts what comes before it, as a date is never what gives way: its
 * last ` · ` part from the date in it on, with the space or separator before
 * it. Null when that part has no date, or the line starts with it.
 */
function datedEnd(text: string): string | null {
  const last = text.split(" · ").at(-1)!;
  const at = last.search(DATED);
  if (at < 0) return null;
  const date = text.length - last.length + at;
  const start = text.slice(0, date).endsWith(" · ") ? date - 3 : text.slice(0, date).endsWith(" ") ? date - 1 : date;
  return start > 0 ? text.slice(start) : null;
}

/** A whole-row cell on its two lines (wrapStatCell). */
interface WrappedStatCell {
  /** The value: one line, or both when it is wider than its column and the detail gives way. */
  value: string[];
  /** Cells of the split bar after the value on the first line; 0 for none. */
  bar: number;
  /** The detail on the second line, or null. */
  detail: string | null;
}

/** Lines a wrapped cell takes: its value, then its detail. */
const WRAPPED_CELL_LINES = 2;

/**
 * A whole-row cell (a `wide` item, or any cell of a one-column grid) that does
 * not fit one line, on two: the value and its split bar on the first, and the
 * detail on the second, in the longest form that fits, else cut where it has
 * no date. A value wider than its column takes both lines, its bar after the
 * first where it has room, when the detail can go (there is none, the pane
 * offers an empty form, or it has no date); with a dated detail the value is
 * cut instead, as a date is never what gives way.
 * Null when the cell fits one line as it is, with the detail form that fits
 * beside the value (an empty form counts: the pane chose to show none). Worked
 * out in terminal cells for both renderers, so the grid's rows are the same
 * count on each.
 */
function wrapStatCell(item: StatItem, width: number, labelWidth: number, nativePaneChrome: boolean): WrappedStatCell | null {
  const valueWidth = Math.max(1, width - labelWidth);
  const valueCells = displayWidth(item.value);
  const forms = item.detail ? [item.detail, ...(item.detailVariants ?? [])] : [];
  const shown = forms.filter(Boolean);
  // The terminal cuts a line too wide for the column itself; the desktop and the web cut it in CSS.
  const cut = (text: string) => (nativePaneChrome ? text : cutKeepingDates(text, valueWidth));
  const detailLine = () => shown.find((form) => displayWidth(form) <= valueWidth) ?? cut(shown.at(-1)!);
  if (valueCells <= valueWidth) {
    const bar = item.split ? splitBarCells(valueWidth - valueCells - 1) : 0;
    const detailRoom = valueWidth - valueCells - (bar ? bar + 1 : 0) - 2;
    const shortest = sizingDetail(item);
    if (!shortest || (detailRoom > 1 && displayWidth(shortest) <= detailRoom)) return null;
    return { value: [item.value], bar, detail: detailLine() };
  }
  const detailCanGo = shown.length === 0 || shown.length < forms.length || !shown.some((form) => DATED.test(form));
  if (detailCanGo) {
    const value = twoLines(item.value, valueWidth, nativePaneChrome);
    return { value, bar: item.split ? splitBarCells(valueWidth - Math.min(valueWidth, displayWidth(value[0]!)) - 1) : 0, detail: null };
  }
  return { value: [cut(item.value)], bar: 0, detail: detailLine() };
}

/** A laid-out row's one cell, wrapped, when it spans the row and does not fit one line (wrapStatCell). */
function wrappedRow(row: StatItem[], columns: number, geometry: ReturnType<typeof gridGeometry>, nativePaneChrome: boolean): WrappedStatCell | null {
  const item = row[0];
  if (!item || row.length > 1 || (!item.wide && columns > 1)) return null;
  const width = item.wide ? geometry.innerWidth : geometry.cellWidth;
  return wrapStatCell(item, width, cellLabelWidth(width, geometry.labels, geometry.widestValue), nativePaneChrome);
}

/** Cells a figure takes on one line with `detail`, its split bar whole. */
function lineCells(item: StatItem, labels: number, detail: string): number {
  return labels + 1 + displayWidth(item.value) + (item.split ? SPLIT_BAR_CELLS + 1 : 0) + (detail ? displayWidth(detail) + 2 : 0);
}

/**
 * The grid at `columns`, each figure spanning the fewest that show what it shows at `today` columns:
 * its label, its value and the same form of its detail. One that needs more keeps the whole row, where it can wrap.
 */
function spannedItems(items: StatItem[], width: number, columns: number, today: number): StatItem[] {
  const before = gridGeometry(items, width, today, false);
  const after = gridGeometry(items, width, columns, false);
  return items.map((item) => {
    if (item.wide) return item;
    const forms = item.detail ? [item.detail, ...item.detailVariants ?? []] : [""];
    const shown = forms.find((form) => lineCells(item, before.labels, form) <= before.cellWidth) ?? forms[0]!;
    const needed = lineCells(item, after.labels, shown);
    for (let span = 1; span < columns; span++) {
      const cells = itemWidth({ ...item, span }, columns, after);
      if (needed <= cells && cellLabelWidth(cells, after.labels, after.widestValue) > after.labels) return span > 1 ? { ...item, span } : item;
    }
    return { ...item, wide: true };
  });
}

/**
 * The layout a grid takes when its pane sets no column count. Its columns are sized by the widest figure, so one
 * long note (`75% of shares sold, 10b5-1`) would leave the short figures alone on their rows: where giving that
 * figure several columns saves rows, with no figure showing less, it takes them and the others share rows.
 * Never more columns than the narrowest cells leave room for: past that a row runs out of the pane, its last figures with it.
 */
function autoLayout(items: StatItem[], width: number, maxLines?: number): { items: StatItem[]; columns: number } {
  const columns = statGridColumns(items, width);
  let best = { items, columns, lines: planStatGrid(items, width, columns, maxLines).lines };
  if (items.some((item) => item.span)) return best;
  const { innerWidth } = gridGeometry(items, width, columns, false);
  const room = Math.floor((innerWidth + CELL_GAP) / (MIN_CELL_WIDTH + CELL_GAP));
  for (let count = columns + 1; count <= Math.min(MAX_COLUMNS, items.length, room); count++) {
    const packed = spannedItems(items, width, count, columns);
    const lines = planStatGrid(packed, width, count, maxLines).lines;
    if (lines < best.lines) best = { items: packed, columns: count, lines };
  }
  return best;
}

/**
 * The grid's rows and which of them wrap: every whole-row cell too narrow for
 * one line, in order, while the grid stays within `maxLines`; past that a cell
 * keeps its one line, cut. Decided in terminal cells on both renderers, so a
 * pane sizes the same rows on each.
 */
function planStatGrid(items: StatItem[], width: number, columns: number, maxLines = Number.POSITIVE_INFINITY, nativePaneChrome = false) {
  const rows = layoutRows(items, columns);
  const geometry = gridGeometry(items, width, columns, false);
  let spare = maxLines - rows.length;
  const wrapped = rows.map((row) => {
    if (spare < WRAPPED_CELL_LINES - 1) return null;
    const cell = wrappedRow(row, columns, geometry, nativePaneChrome);
    if (cell) spare -= WRAPPED_CELL_LINES - 1;
    return cell;
  });
  const lines = rows.length + wrapped.filter(Boolean).length * (WRAPPED_CELL_LINES - 1);
  return { rows, wrapped, lines };
}

/**
 * Rows a StatGrid takes, so panes can size what sits below it: a whole-row
 * cell that wraps counts both its lines. With `maxLines`, the grid drawn with
 * the same `maxLines`.
 */
export function statGridRows(items: StatItem[], width: number, columns?: number, { maxLines }: { maxLines?: number } = {}): number {
  const layout = columns == null ? autoLayout(items, width, maxLines) : { items, columns: Math.max(1, columns) };
  return planStatGrid(layout.items, width, layout.columns, maxLines).lines;
}

/**
 * The leading items that fit a band of `maxLines`, in whole rows: as many rows
 * as there are lines, and the rows they leave for a whole-row cell to wrap
 * into (`maxLines` on the grid, which `lines` counts).
 */
export function statGridWithin(items: StatItem[], width: number, maxLines: number, columns?: number): { items: StatItem[]; lines: number } {
  if (maxLines < 1 || items.length === 0) return { items: [], lines: 0 };
  const layout = columns == null ? autoLayout(items, width) : { items, columns: Math.max(1, columns) };
  const count = layoutRows(layout.items, layout.columns).slice(0, maxLines).flat().length;
  const shown = items.slice(0, count);
  return { items: shown, lines: statGridRows(shown, width, columns, { maxLines }) };
}

const WRAPPED_HEAD_STYLE = { ...NATIVE_CLIP_STYLE, flex: "0 1 auto" } as const;
/**
 * A desktop detail that shrinks to its cell and ends in a `…` should its room be measured long (a text box keeps its
 * width by default): the native clip (NATIVE_CLIP_STYLE) draws the ellipsis, on one line.
 */
const DETAIL_STYLE = { ...NATIVE_CLIP_STYLE, flex: "0 1 auto" } as const;
/** A desktop label column that shrinks, cut behind a `…` (NATIVE_CLIP_STYLE), so the value beside it stays whole. */
const LABEL_YIELDS_STYLE = { ...NATIVE_CLIP_STYLE, flex: "0 10000 auto" } as const;
/** The value beside it, cut behind a `…` once the label has no room left to give: a company name wider than its cell. */
const VALUE_YIELDS_STYLE = { ...NATIVE_CLIP_STYLE, flex: "0 1 auto" } as const;
/**
 * A desktop label longer than the grid's label column, cut behind a `…` where the column ends: a text box draws past
 * its width by default, so the label ran on under the value and the detail beside it.
 */
const LABEL_CUT_STYLE = NATIVE_CLIP_STYLE;

/** The desktop's style for a label: none while it fits its column whole. */
function nativeLabelStyle(line: Pick<StatCellLine, "labelYields" | "labelCut">) {
  return line.labelYields ? LABEL_YIELDS_STYLE : line.labelCut ? LABEL_CUT_STYLE : undefined;
}
const WRAPPED_END_STYLE = { flex: "0 0 auto", whiteSpace: "pre" } as const;

/**
 * A wrapped cell's line on the desktop and the web, whole: CSS cuts it where
 * the cell ends, after what comes before a date at its end (datedEnd). What
 * follows the text on its line (the value's split bar) comes as children.
 */
function NativeWrappedLine({ text, role, fg, bold = false, children }: {
  text: string;
  role: "stat-grid-value" | "stat-grid-detail";
  fg: string;
  bold?: boolean;
  children?: ReactNode;
}) {
  const end = datedEnd(text);
  const attributes = bold ? TextAttributes.BOLD : undefined;
  return (
    <Box height={1} flexDirection="row" minWidth={0} overflow="hidden">
      <Text fg={fg} attributes={attributes} data-gloom-role={role} style={WRAPPED_HEAD_STYLE}>{end ? text.slice(0, -end.length) : text}</Text>
      {end ? <Text fg={fg} attributes={attributes} data-gloom-role={`${role}-end`} style={WRAPPED_END_STYLE}>{end}</Text> : null}
      {children}
    </Box>
  );
}

/** A label in its column, cut and padded by terminal cells, so a wide character keeps the values aligned. */
function labelText(label: string, labelWidth: number): string {
  return padTo(clipToDisplayWidth(label, labelWidth - 1), labelWidth);
}

/**
 * A cell's label as drawn, and whether it is cut for being longer than its column: the terminal's `labelWidth` cells
 * (one is the gap before the value), the desktop's `labels` characters, where CSS draws the `…`.
 */
function cellLabel(label: string, labelWidth: number, labels: number, nativePaneChrome: boolean): Pick<StatCellLine, "label" | "labelCut"> {
  const cells = displayWidth(label);
  return nativePaneChrome
    ? { label, labelCut: cells > labels }
    : { label: labelText(label, labelWidth), labelCut: cells > labelWidth - 1 };
}

/**
 * Characters of the desktop's text per cell: its 12px monospace font (0.6em a character) in 8px cells, both scaled
 * by FONT+. A desktop cell's room is counted in characters, or a detail that fits whole is dropped as too long.
 */
const NATIVE_CHARS_PER_CELL = 8 / (12 * 0.6);
/** Cells a desktop cell's insets and the gaps around its value take. */
const NATIVE_CELL_CHROME = 4;

/** What a one-line cell shows (statCellLine). */
export interface StatCellLine {
  /** The label as drawn: the terminal's cut behind a `…` and padded to its column, the desktop's whole for CSS to cut. */
  label: string;
  /** The terminal's label column, in cells. */
  labelWidth: number;
  /** The label column gives way to the value: cut behind a `…` (the desktop shrinks it). */
  labelYields: boolean;
  /** The label is longer than its column and ends in a `…` there, so the value and the detail keep their own room. */
  labelCut: boolean;
  value: string;
  /** Cells of the split bar after the value; 0 for none. */
  bar: number;
  /** The detail as shown; empty for none. */
  detail: string;
}

/**
 * A one-line cell `width` terminal cells wide (one column's cell, or the row for a `wide` item) in a grid whose label
 * column is `labels` and widest value `widestValue`. A figure shows whole or not at all, never cut to a stub
 * (`In CCASS 82.79% 16` for `16.48B sh`): the label column gives way to the value first, and the detail shows in the
 * longest form that fits beside it, else its leading parts or words where they keep at least half of it, else none.
 * A label longer than its column ends in a `…` there and never runs under the value (a 62-character KPI name did).
 * Worked out in terminal cells; the desktop's room in its own characters, which are narrower than its cells.
 */
export function statCellLine(
  item: StatItem,
  width: number,
  { labels, widestValue, nativePaneChrome = false }: { labels: number; widestValue: number; nativePaneChrome?: boolean },
): StatCellLine {
  const valueCells = displayWidth(item.value);
  // The desktop's cell has no gap between cells: its label column, inset and gaps take the room.
  const nativeRoom = width + (item.wide ? 0 : CELL_GAP) - labels;
  const fullLabel = cellLabelWidth(width, labels, widestValue);
  const labelWidth = nativePaneChrome ? labels : Math.min(fullLabel, Math.max(2, width - valueCells));
  const labelYields = nativePaneChrome ? nativeRoom - valueCells < 2 : labelWidth < fullLabel;
  const valueWidth = Math.max(1, width - labelWidth);
  const value = nativePaneChrome ? item.value : clipWords(item.value, valueWidth);
  // The bar shows only whole enough to read; the value never gives way to it.
  const bar = !item.split ? 0 : nativePaneChrome ? SPLIT_BAR_CELLS : splitBarCells(valueWidth - displayWidth(value) - 1);
  // The desktop's label column and value are in characters; its insets, gaps and bar in cells.
  const room = nativePaneChrome
    ? Math.floor((width + (item.wide ? 0 : CELL_GAP) - NATIVE_CELL_CHROME - (bar ? bar + 1 : 0)) * NATIVE_CHARS_PER_CELL) - labels - displayWidth(value)
    : valueWidth - displayWidth(value) - (bar ? bar + 1 : 0) - 2;
  const shown = fittingStatDetail(item, room);
  return { ...cellLabel(t(item.label), labelWidth, labels, nativePaneChrome), labelWidth, labelYields, value, bar, detail: shown ? oneLineDetail(shown, room) : "" };
}

/** A rank nobody could work out ("— pctl 1Y") says nothing beside the figure. */
const UNKNOWN_RANK = new RegExp(`^${MISSING_VALUE} pctl\\b`);
const withoutUnknownRank = (detail: string) => detail.includes(`${MISSING_VALUE} pctl`)
  ? detail.split(" · ").filter((part) => !UNKNOWN_RANK.test(part)).join(" · ") || undefined
  : detail;

/** An ISO day in a figure's words is written day first, as every date in a pane. */
function writtenDays(item: StatItem): StatItem {
  const value = withoutPaddedDays(formatDaysInText(item.value));
  const detail = item.detail && withoutUnknownRank(withoutPaddedDays(formatDaysInText(item.detail)));
  return value === item.value && detail === item.detail ? item : { ...item, value, detail };
}

/**
 * The figures that summarise a pane (a spread, a percentile, a range) as one
 * aligned sheet under the query bar: label, value and muted context per cell.
 * It is the read-only sibling of FieldGrid. The desktop draws the same band of
 * hairline-split cells, so the top of the pane reads as one piece of chrome;
 * the terminal draws aligned text columns.
 */
export function StatGrid({ items: given, width, columns: columnsProp, maxLines }: StatGridProps) {
  const colors = useThemeColors();
  const { nativePaneChrome } = useUiCapabilities();
  const written = given.map(writtenDays);
  if (written.length === 0) return null;
  const { items, columns } = columnsProp == null
    ? autoLayout(written, width, maxLines)
    : { items: written, columns: Math.max(1, columnsProp) };
  const { rows, wrapped: wrapping, lines: lineCount } = planStatGrid(items, width, columns, maxLines, !!nativePaneChrome);
  const { labels, innerWidth, cellWidth, widestValue } = gridGeometry(items, width, columns, !!nativePaneChrome);

  const toneColor = (item: StatItem): string =>
    item.color || (statToneColor(item.tone, colors) ?? (nativePaneChrome ? colors.textBright : colors.text));

  return (
    <Box
      flexDirection="column"
      paddingX={nativePaneChrome ? 0 : 1}
      height={lineCount}
      flexShrink={0}
      data-gloom-role="stat-grid"
      style={nativePaneChrome ? { "--stat-label-w": `${labels}ch`, "--stat-columns": String(columns) } : undefined}
    >
      {rows.map((row, rowIndex) => {
        const wrapped = wrapping[rowIndex];
        if (wrapped) {
          const item = row[0]!;
          const width = item.wide ? innerWidth : cellWidth;
          const labelWidth = cellLabelWidth(width, labels, widestValue);
          const { label, labelCut } = cellLabel(t(item.label), labelWidth, labels, !!nativePaneChrome);
          const [firstValue, ...moreValue] = wrapped.value;
          return (
            <Box key={rowIndex} height={WRAPPED_CELL_LINES} flexDirection="row" data-gloom-role="stat-grid-row">
              <Box
                key={item.id ?? `${rowIndex}:0`}
                width={nativePaneChrome ? undefined : width}
                height={WRAPPED_CELL_LINES}
                flexDirection="row"
                overflow="hidden"
                data-gloom-role="stat-grid-cell"
                data-wide={item.wide ? "true" : undefined}
                data-wrapped="true"
                data-gloom-stat-id={item.id}
                data-gloom-essential={item.essential === true ? "true" : undefined}
              >
                <Text fg={colors.textDim} data-gloom-role="stat-grid-label" style={nativePaneChrome ? nativeLabelStyle({ labelYields: false, labelCut }) : undefined}>
                  {label}
                </Text>
                <Box flexDirection="column" flexGrow={1} minWidth={0}>
                  {nativePaneChrome ? (
                    <>
                      <NativeWrappedLine text={firstValue!} role="stat-grid-value" fg={toneColor(item)} bold>
                        {item.split && wrapped.bar ? (
                          <Box flexShrink={1} style={{ minWidth: 0 }}>
                            <SplitBar parts={item.split} width={SPLIT_BAR_CELLS} />
                          </Box>
                        ) : null}
                      </NativeWrappedLine>
                      {moreValue.map((line, index) => (
                        <NativeWrappedLine key={`value:${index}`} text={line} role="stat-grid-value" fg={toneColor(item)} bold />
                      ))}
                      {wrapped.detail != null ? <NativeWrappedLine text={wrapped.detail} role="stat-grid-detail" fg={colors.textDim} /> : null}
                    </>
                  ) : (
                    <>
                      <Box height={1} flexDirection="row">
                        <Text fg={toneColor(item)} attributes={TextAttributes.BOLD} data-gloom-role="stat-grid-value">{firstValue}</Text>
                        {item.split && wrapped.bar ? (
                          <Box marginLeft={1} flexShrink={0}>
                            <SplitBar parts={item.split} width={wrapped.bar} />
                          </Box>
                        ) : null}
                      </Box>
                      {moreValue.map((line, index) => (
                        <Text key={`value:${index}`} fg={toneColor(item)} attributes={TextAttributes.BOLD} data-gloom-role="stat-grid-value">{line}</Text>
                      ))}
                      {wrapped.detail != null ? (
                        <Text fg={colors.textDim} data-gloom-role="stat-grid-detail">{wrapped.detail}</Text>
                      ) : null}
                    </>
                  )}
                </Box>
              </Box>
            </Box>
          );
        }
        return (
        <Box key={rowIndex} height={1} flexDirection="row" gap={nativePaneChrome ? 0 : CELL_GAP} data-gloom-role="stat-grid-row">
          {row.map((item, index) => {
            const width = itemWidth(item, columns, { innerWidth, cellWidth });
            // The last cell of a short row takes the columns left over, so the
            // band never ends in an empty cell.
            const span = cellSpan(item, columns) + (index === row.length - 1 ? Math.max(0, columns - spanned(row, columns)) : 0);
            const { label, labelYields, labelCut, value, bar: barCells, detail } = statCellLine(item, width, { labels, widestValue, nativePaneChrome: !!nativePaneChrome });
            return (
              <Box
                key={item.id ?? `${rowIndex}:${index}`}
                width={nativePaneChrome ? undefined : width}
                height={1}
                flexDirection="row"
                overflow="hidden"
                data-gloom-role="stat-grid-cell"
                data-wide={item.wide ? "true" : undefined}
                data-gloom-stat-id={item.id}
                data-gloom-essential={item.essential === true ? "true" : undefined}
                style={nativePaneChrome && !item.wide && span > 1 ? { gridColumn: `span ${span}` } : undefined}
              >
                <Text fg={colors.textDim} data-gloom-role="stat-grid-label" style={nativePaneChrome ? nativeLabelStyle({ labelYields, labelCut }) : undefined}>
                  {label}
                </Text>
                <Text fg={toneColor(item)} attributes={TextAttributes.BOLD} data-gloom-role="stat-grid-value" style={nativePaneChrome && labelYields ? VALUE_YIELDS_STYLE : undefined}>{value}</Text>
                {item.split && barCells ? (
                  <Box marginLeft={nativePaneChrome ? 0 : 1} flexShrink={nativePaneChrome ? 1 : 0} style={nativePaneChrome ? { minWidth: 0 } : undefined}>
                    <SplitBar parts={item.split} width={barCells} />
                  </Box>
                ) : null}
                {detail ? (
                  <Text fg={colors.textDim} data-gloom-role="stat-grid-detail" style={nativePaneChrome ? DETAIL_STYLE : undefined}>{nativePaneChrome ? detail : `  ${detail}`}</Text>
                ) : null}
              </Box>
            );
          })}
        </Box>
        );
      })}
    </Box>
  );
}
