import { useMemo, useRef } from "react";
import type { DataTableColumn } from "../../../components";
import { tc } from "../../../i18n";
import { useAppLanguage } from "../../../i18n/react";
import { getTableWidth, tableColumnFitFloor, tableColumnWidth, type TableWidthColumn } from "../../../components/ui/table-layout";
import { displayWidth } from "../../../utils/format";

/** Cells left and right of the columns, and between two of them. */
export const TABLE_PADDING = 2;
export const COLUMN_GAP = 1;
/** The kit widens a column to fit its header plus the sort arrow. */
const HEADER_EXTRA = 2;

/** Translate only the drawn heading. The table appends the reader's zone to clock headings. */
export function useLocalizedColumns<C extends DataTableColumn>(columns: readonly C[], context = "table-header"): C[] {
  const language = useAppLanguage();
  return useMemo(() => columns.map((column) => {
    const heading = column.clockLabel ?? column.label;
    const displayLabel = tc(context, heading);
    return displayLabel === heading ? column : { ...column, displayLabel };
  }), [columns, context, language]);
}

export function fitColumnWidth(texts: readonly string[], label: string, max: number): number {
  const widest = texts.reduce((width, value) => Math.max(width, displayWidth(value)), 0);
  return Math.max(displayWidth(label) + HEADER_EXTRA, Math.min(max, widest));
}

/** Total width of positive-width columns, each followed by `COLUMN_GAP`. */
export function sumColumnWidths(widths: readonly number[]): number {
  return widths.reduce((sum, columnWidth) => sum + (columnWidth > 0 ? columnWidth + COLUMN_GAP : 0), 0);
}

/** The most cells a ticker column grows to: a long symbol with its venue (`BAJFINANCE:NSE`). */
export const TICKER_COLUMN_MAX = 14;

/** The cells the longest of `tickers` takes, up to `max`: what a ticker column needs to show every one whole. */
export function tickerCells(tickers: Iterable<string | null | undefined>, max = TICKER_COLUMN_MAX): number {
  let widest = 0;
  for (const ticker of tickers) {
    if (ticker && widest < max) widest = Math.max(widest, displayWidth(ticker));
  }
  return Math.min(max, widest);
}

/** A column that takes up a change in the pane's width with its text: a name, a title, a sentence. */
const givesWay = (column: TableWidthColumn) => (column.flexGrow ?? 0) > 0 && column.align !== "right";
/** The cells a text column keeps: the floor a fit narrows a growing column to, whether or not the pane set it to grow. */
const textFloor = (column: TableWidthColumn) => tableColumnFitFloor((column.flexGrow ?? 0) > 0 ? column : { ...column, flexGrow: 1 });

/**
 * `columns`, as a pane set or fitted them for a table `width` cells wide, with the ticker column
 * (`id`) widened to `cells`, the room its longest ticker takes (`tickerCells`), so a listing with its venue (`SIE:XETRA`) is not cut beside a name with cells to spare.
 */
export function fitTickerColumn<C extends TableWidthColumn & { id: string }>(
  columns: readonly C[],
  cells: number,
  width: number,
  id = "ticker",
  from?: string,
): C[] {
  const at = columns.findIndex((column) => column.id === id);
  const ticker = columns[at];
  const set = ticker ? tableColumnWidth(ticker) : 0;
  // A ticker column that grows already takes the room there is.
  if (!ticker || !(cells > set) || !Number.isFinite(width) || (ticker.flexGrow ?? 0) > 0) return columns as C[];
  const tableWidth = getTableWidth(columns);
  const slack = columns.map((column, index) => index !== at && (givesWay(column) || column.id === from) ? Math.max(0, tableColumnWidth(column) - textFloor(column)) : 0);
  const spare = Math.max(0, Math.floor(width) - tableWidth);
  // What is left once every name is at its floor: nothing where the pane is narrower than that, and columns leave.
  const room = Math.max(0, Math.floor(width) - (tableWidth - slack.reduce((sum, value) => sum + value, 0)));
  const grow = Math.min(Math.ceil(cells) - set, room);
  if (grow <= 0) return columns as C[];
  // The names give what the pane's spare cells do not cover, the one with the most to give first.
  let owed = grow - Math.min(grow, spare);
  const taken = slack.map(() => 0);
  while (owed > 0) {
    let most = -1;
    for (const [index, value] of slack.entries()) {
      if (value - taken[index]! > 0 && (most < 0 || value - taken[index]! > slack[most]! - taken[most]!)) most = index;
    }
    if (most < 0) break;
    taken[most]! += 1;
    owed -= 1;
  }
  return columns.map((column, index) => index === at ? { ...column, width: set + grow - owed }
    : taken[index] ? { ...column, width: tableColumnWidth(column) - taken[index]! } : column);
}

/**
 * A pane's `columns` with the ticker column fitted to the tickers of the rows it lists
 * (`fitTickerColumn`), for a table whose columns are set apart from its rows.
 */
export function useTickerColumn<C extends TableWidthColumn & { id: string }, R>(
  columns: readonly C[],
  rows: readonly R[],
  ticker: (row: R) => string | null | undefined,
  width: number,
  id = "ticker",
  from?: string,
): C[] {
  const read = useRef(ticker);
  read.current = ticker;
  const cells = useMemo(() => tickerCells(rows.map((row) => read.current(row))), [rows]);
  return useMemo(() => fitTickerColumn(columns, cells, width, id, from), [cells, columns, from, id, width]);
}
