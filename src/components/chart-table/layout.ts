import { statGridRows, type StatItem } from "../ui/stat-grid";
import { getTableWidth, hasMeaningfulTableHorizontalOverflow, hiddenTableColumnRows, markHiddenTableColumns, type TableWidthColumn } from "../ui/table-layout";

/**
 * Drop optional columns in priority order, using the same widths as the table. An entry that lists several ids drops
 * them together: a figure and the date it is read with never show apart. What it drops is marked on the columns
 * (`markHiddenTableColumns`), so the table says so above its header (`2 hidden · OPEN INT, OI DATE`) instead of
 * leaving a narrow pane's columns out without a word.
 */
export function fitChartTableColumns<C extends TableWidthColumn & { id: string }>(
  columns: readonly C[],
  width: number,
  dropOrder: readonly (C["id"] | readonly C["id"][])[],
): C[] {
  let kept = [...columns];
  for (const entry of dropOrder) {
    // Reserve the vertical scrollbar, including when the current rows fit.
    if (getTableWidth(kept) <= width - 1) break;
    const ids: readonly string[] = typeof entry === "string" ? [entry] : entry;
    kept = kept.filter((column) => !ids.includes(column.id));
  }
  return markHiddenTableColumns(columns, kept);
}

/** A readable kit chart: legend row, four plot rows, time axis. */
export const CHART_MIN_ROWS = 6;
/** The least a kit chart draws in: legend, two plot rows, time axis. Only
 * used for rows a short table leaves, which would otherwise stay blank. */
export const CHART_COMPACT_ROWS = 4;
/** Narrower than this the axis labels no longer fit beside the plot. */
const CHART_MIN_WIDTH = 24;
/** The table keeps its header and this many rows before the chart gives way. */
const TABLE_MIN_BODY_ROWS = 4;
/** The chart's share of what the figures leave, while the table has more rows than fit. */
const CHART_SHARE = 0.4;
/** Below this many body rows the figures keep a single row. */
const SHORT_BODY_ROWS = 12;
const FIGURE_SHARE = 0.25;
/** The share of the body figures that wrap rather than cut a date may take, beyond FIGURE_SHARE. */
const WRAPPED_FIGURE_SHARE = 1 / 3;

/** An empty table's message: a line saying why, with a blank row above and below it. */
const EMPTY_TABLE_ROWS = 3;

/**
 * The body rows a table needs: its rows, or room for the message an empty one
 * draws. With no chrome there is no table, so no message: the chart takes it all.
 */
function tableBodyRows(rows: number, chrome: number): number {
  return rows > 0 ? rows : chrome > 0 ? EMPTY_TABLE_ROWS : 0;
}

/**
 * The rows a kit table spends outside its body: the header, a hidden-column
 * disclosure, and a horizontal scrollbar when its columns are wider than the pane.
 */
export function chartTableChromeRows(columns: readonly TableWidthColumn[], width: number, tableRows = 1): number {
  return 1 + hiddenTableColumnRows(columns, tableRows) + Number(hasMeaningfulTableHorizontalOverflow(getTableWidth(columns), width - 1));
}

/**
 * What the band above the table shows: the full chart, one row with the label,
 * a sparkline and the value, or nothing.
 */
export type ChartBandMode = "full" | "strip" | "none";

export interface ChartTableLayoutInput {
  width: number;
  /** Rows the header zone and the table share: the table's `rootHeight`. */
  height: number;
  /** Rows above the figures inside the zone, such as a `QueryBar`. */
  queryRows?: number;
  /** In priority order: the last ones go first when rows run short. */
  figures?: readonly StatItem[];
  /** Body rows the table holds. */
  tableRows: number;
  /** Rows the table spends on its header, plus one when a horizontal scrollbar shows. */
  tableChromeRows?: number;
  /**
   * Null when there is nothing to chart. `compactRows` is the least it can
   * draw in below a short table; `maxRows` caps content with a natural
   * height (a few bars), whose rows beyond it go to the table; `maxShare`
   * caps the query bar, the figures and the chart together at that share of
   * `height` (a third under a board whose rows come first), the figures
   * keeping one row and then the chart a strip when that is less than they
   * draw in.
   */
  chart: { minRows?: number; compactRows?: number; maxRows?: number; maxShare?: number; strip?: boolean } | null;
}

export interface ChartTableLayout {
  figures: StatItem[];
  figureRows: number;
  /** The lines the figures may take, so a whole-row cell too narrow for one line wraps within them (StatGrid's `maxLines`). */
  figureMaxLines: number;
  mode: ChartBandMode;
  chartRows: number;
}

/** Rows `figures` take within `maxLines` (StatGrid's own count). */
function figureRows(figures: readonly StatItem[], width: number, maxLines: number): number {
  return statGridRows([...figures], width, undefined, { maxLines });
}

/**
 * The figures that fit the row budget a line each, dropped from the end, and
 * the lines they may take: a whole-row figure too narrow for one line wraps
 * onto a second rather than cut a date, into rows up to WRAPPED_FIGURE_SHARE
 * of the body, the leading ones first; the rest keep one line, cut. Wrapping
 * never costs a figure that fits a line. A budget of one row wraps none.
 */
function fitFigures(figures: readonly StatItem[], width: number, maxRows: number, body: number): { figures: StatItem[]; maxLines: number } {
  const kept = [...figures];
  while (kept.length > 0 && figureRows(kept, width, maxRows) > maxRows) {
    const optional = kept.findLastIndex((item) => item.essential !== true);
    kept.splice(optional >= 0 ? optional : kept.length - 1, 1);
  }
  return { figures: kept, maxLines: maxRows > 1 ? Math.max(maxRows, Math.floor(body * WRAPPED_FIGURE_SHARE)) : maxRows };
}

/**
 * The one height rule for a pane that shows figures, then a chart, then a
 * table, at every size:
 *
 * - The table always keeps its header and a few rows (all of them when it has
 *   fewer, and the line saying why when it has none), so the rows the pane is
 *   about never vanish.
 * - The chart takes 40% of what is left, or everything the table does not
 *   need when all its rows fit, so no blank band opens under a short table.
 * - Below a readable chart the band becomes a one-row strip, then nothing.
 */
export function chartTableLayout(input: ChartTableLayoutInput): ChartTableLayout {
  const body = Math.max(0, Math.floor(input.height) - (input.queryRows ?? 0));
  const essential = (input.figures ?? []).filter((item) => item.essential === true);
  const essentialRows = figureRows(essential, input.width, body);
  const figureCap = Math.max(essentialRows, body < SHORT_BODY_ROWS ? 1 : Math.max(1, Math.floor(body * FIGURE_SHARE)));
  const layout = layoutWithFigureRows(input, body, figureCap);
  if (layout.mode !== "full" && layout.figureRows > 1) {
    const tighter = layoutWithFigureRows(input, body, 1);
    if (tighter.mode === "full" && essential.every((item) => tighter.figures.includes(item))) return tighter;
  }
  // Without a full chart, rows a short table leaves go back to figures that
  // were dropped, rather than to a blank band under the table.
  if (layout.mode !== "full" && layout.figures.length < (input.figures?.length ?? 0)) {
    const chrome = input.tableChromeRows ?? 1;
    const tableFit = chrome + tableBodyRows(input.tableRows, chrome);
    const spare = body - layout.figureRows - layout.chartRows - tableFit;
    if (spare > 0) {
      const roomier = layoutWithFigureRows(input, body, layout.figureRows + spare);
      if (roomier.mode === layout.mode && roomier.figureRows > layout.figureRows) return roomier;
    }
  }
  return layout;
}

function layoutWithFigureRows(input: ChartTableLayoutInput, body: number, figureCap: number): ChartTableLayout {
  const width = Math.floor(input.width);
  const chrome = input.tableChromeRows ?? 1;
  const tableRows = tableBodyRows(input.tableRows, chrome);
  const tableMin = chrome + Math.min(tableRows, TABLE_MIN_BODY_ROWS);
  const tableFit = chrome + tableRows;

  // A table with no room for a single row after the figures gets the body back.
  const essentialRows = figureRows((input.figures ?? []).filter((item) => item.essential === true), width, body);
  const figureBudget = Math.min(figureCap, Math.max(0, body - tableMin,
    Math.min(Math.max(1, essentialRows), body - chrome - Math.min(tableRows, 1))));
  const { figures, maxLines: figureMaxLines } = figureBudget > 0 ? fitFigures(input.figures ?? [], width, figureBudget, body) : { figures: [], maxLines: 0 };
  const shownRows = figures.length ? figureRows(figures, width, figureMaxLines) : 0;

  const rest = body - shownRows;
  const none: ChartTableLayout = { figures, figureRows: shownRows, figureMaxLines, mode: "none", chartRows: 0 };
  if (!input.chart || width < CHART_MIN_WIDTH) return none;

  const minRows = input.chart.minRows ?? CHART_MIN_ROWS;
  const compactRows = Math.min(minRows, input.chart.compactRows ?? minRows);
  // A share caps the whole zone, the query bar and the figures with the band, so the rows keep the rest.
  const shareRows = input.chart.maxShare != null
    ? Math.max(0, Math.floor(Math.max(0, input.height) * input.chart.maxShare) - (input.queryRows ?? 0) - shownRows)
    : Number.POSITIVE_INFINITY;
  const maxRows = Math.min(input.chart.maxRows ?? Number.POSITIVE_INFINITY, shareRows);
  // A share smaller than the least the chart draws in leaves the rows its band would take to the table.
  const room = Math.min(rest - tableMin, shareRows);
  const spare = Math.min(rest - tableFit, shareRows);
  const full = (rows: number): ChartTableLayout => ({ figures, figureRows: shownRows, figureMaxLines, mode: "full", chartRows: Math.min(rows, maxRows) });
  if (room >= minRows) {
    // With every table row in view beside a readable chart, the chart takes
    // exactly the rest; otherwise its 40% share, never below what it draws in.
    const share = Math.round(rest * CHART_SHARE);
    return full(spare >= minRows ? spare : Math.min(room, Math.max(minRows, share)));
  }
  // A short table that fits whole: a compact chart fills the rows it leaves
  // instead of a strip over a blank band.
  if (spare >= compactRows) return full(spare);
  if (input.chart.strip !== false && room >= 1) {
    return { figures, figureRows: shownRows, figureMaxLines, mode: "strip", chartRows: 1 };
  }
  return none;
}
