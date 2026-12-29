import { MISSING_VALUE, displayWidth } from "../../utils/format";
import { useMemo, useState, type ReactNode, type RefObject } from "react";
import { t } from "../../i18n";
import { scopedText } from "../../i18n/scoped-display";
import { useAppLanguage } from "../../i18n/react";
import { useThemeColors } from "../../theme/theme-context";
import type { PricePoint } from "../../types/financials";
import { Box, type ScrollBoxRenderable, useUiCapabilities } from "../../ui";
import { compareSortValues, nextHeaderSort, type SortPreference } from "../../utils/sort-values";
import { isLockedRow, lockedRowsOf, type LockedRow } from "../data-table/locked-rows";
import { DataTableStackView } from "../data-table/stack-view";
import { PriceSparkline } from "../price-sparkline/view";
import { PaneStatusBody, StatGrid, statGridRows, type DataTableColumn, type DataTableCell, type StatItem } from "../ui";
import { withCountryFlag, withFlagRoom } from "../ui/country-flag";
import { isoDay } from "../../utils/day-format";
import { formatDay } from "../ui/day-cell";
import { getTableWidth } from "../ui/table-layout";
import { usePaneFooter } from "../layout/pane/footer";
import { timestampFooterSegment } from "../layout/pane/footer/freshness";

export interface MarketBoardRow {
  id: string;
  label: string;
  /** Secondary name shown beside the label, such as the instrument a jurisdiction sets. */
  labelDetail?: string;
  /**
   * The country the row is (a jurisdiction, a sovereign), as a code or a
   * name: its flag leads the label on the desktop and the web.
   */
  country?: string | null;
  value: number | null;
  valueText: string;
  change: number | null;
  changeText: string;
  /** Date of the displayed move, independent from the latest observation. */
  changeAsOf?: string | null;
  percentile: number | null;
  percentileText?: string;
  asOf: string | null;
  asOfText?: string;
  history: PricePoint[];
  /**
   * Stale and partial rows carry a word beside their date: `stale` (in the warning colour) for an
   * observation too old to be the market now, `so far` for a day still trading, whose figures will move until it ends.
   */
  status?: "available" | "stale" | "partial" | "unavailable";
  /**
   * Which way a move is bad news when `signedChange` colours it: a spread
   * widening is "up"; a price falling is "down", the default.
   */
  adverseMove?: "up" | "down";
}

/** The colour of a signed move: the market's down colour when it goes the `adverse` way. */
export function signedMoveColor(
  change: number | null | undefined,
  adverse: "up" | "down" = "down",
  palette: { marketUp: string; marketDown: string; textMuted: string },
): string {
  if (change == null || change === 0 || !Number.isFinite(change)) return palette.textMuted;
  return (change > 0) === (adverse === "up") ? palette.marketDown : palette.marketUp;
}

export interface MarketBoardStackProps<T extends MarketBoardRow> {
  rows: T[];
  width: number;
  height: number;
  focused: boolean;
  selectedId: string | null;
  onSelectedIdChange: (id: string) => void;
  openId: string | null;
  onOpenIdChange: (id: string | null) => void;
  detailScrollRef?: RefObject<ScrollBoxRenderable | null>;
  renderDetail: (row: T) => ReactNode;
  /** Domain-specific interval, such as 1D or previous published observation. */
  changeLabel?: string;
  /** What a header or a date's own word reads as on screen. Exports keep the English. */
  displayText?: (text: string) => string;
  valueWidth?: number;
  labelWidth?: number;
  /** Header over the row names; defaults to INSTRUMENT. */
  labelHeader?: string;
  /** Header over `labelDetail`, shown when any row carries one. */
  labelDetailHeader?: string;
  labelDetailWidth?: number;
  /** A local explanation of the existing label, excluded from exports and sorting. */
  labelDetailDisplayOnly?: boolean;
  valueLabel?: string;
  percentileLabel?: string;
  asOfWidth?: number;
  /** Colour the change by sign. Off by default: a rate moving up is not good news. */
  signedChange?: boolean;
  extraColumns?: Array<{ column: DataTableColumn; sortValue: (row: T) => string | number | null; renderCell: (row: T) => DataTableCell }>;
  /** Content above the board. */
  rootBefore?: ReactNode | ((board: { columns: readonly DataTableColumn[] }) => ReactNode);
  emptyTitle?: string;
  /** What concerns one row (it has no figure, its figure is old), under the board while it is selected (DataTableView `rowNote`). */
  rowNote?: (row: T) => string | null;
  /** A free preview of the board: how many rows it leaves out, and the columns it withholds from the ones it shows. */
  locked?: {
    count: number;
    withheld: ReadonlySet<string>;
    /** A cell of a locked row by its index, or of a withheld column of a shown row. */
    renderCell: (column: DataTableColumn, lockedIndex: number | null) => DataTableCell;
    onActivate: () => void;
    /** Over the locked rows. */
    after?: ReactNode;
  };
}

/**
 * What a board gives up, in order, when the pane is too narrow for it: the second label, the
 * sparkline, the as-of year, then the change date, the percentile, the pane's own extra columns and the change.
 */
const FIT_STEPS = ["labelDetail", "history", "shortAsOf", "changeAsOf", "percentile", "extra", "change"] as const;
/** The narrowest the name column gives way to in a board too narrow for every column. */
const MIN_GROW_WIDTH = 10;
/** Narrower still, once only the name, the value and its date are left, so those two stay whole. */
const MIN_LABEL_WIDTH = 6;
/** The columns a board always has; any other is a pane's extra one. */
const BOARD_COLUMN_IDS = new Set(["label", "labelDetail", "value", "change", "changeAsOf", "percentile", "history", "asOf"]);
/** An as-of date without its year ("17 Sep"). */
const SHORT_AS_OF_WIDTH = 6;
const MONTH_DAY_WIDTH = 5; // MM-DD
/** The word a stale or partial row's date carries: "17 Sep 2026 stale", "19 Oct 2026 so far". */
const STATUS_WORDS: Partial<Record<NonNullable<MarketBoardRow["status"]>, string>> = { stale: "stale", partial: "so far" };

/** The one day every row's figures are of, or null when they differ or a row's date carries a word of its own. */
function sharedAsOf(rows: readonly MarketBoardRow[]): string | null {
  const first = rows[0];
  if (!first?.asOf || rows.length < 2) return null;
  return rows.every((row) => row.asOf === first.asOf && row.asOfText === undefined && !(row.status && STATUS_WORDS[row.status]))
    ? first.asOf : null;
}

/** Fit the board to the pane rather than cut its right edge mid-value. */
export function fitBoardColumns(candidates: DataTableColumn[], width: number, wordWidth: number, shortDateWidth: number): { columns: DataTableColumn[]; shortAsOf: boolean } {
  const withAsOfWidth = (list: DataTableColumn[], asOfWidth: number | null) => asOfWidth === null
    ? list
    : list.map((column) => column.id === "asOf" ? { ...column, width: asOfWidth } : column);
  // The detail name, when it survives, is the column that grows, and the one
  // that gives way when the board is still too wide, so the date and its word are never cut.
  const growing = (list: DataTableColumn[]) => {
    const id = list.some((column) => column.id === "labelDetail") ? "labelDetail" : "label";
    const floor = list.length <= 3 ? MIN_LABEL_WIDTH : MIN_GROW_WIDTH;
    return { id, floor, spare: Math.max(0, (list.find((column) => column.id === id)?.width ?? 0) - floor) };
  };
  let columns = candidates;
  let shortAsOf = false;
  for (const step of FIT_STEPS) {
    // A localized day can be wider than "17 Sep". The name gives up the difference before a column goes.
    const dayRoom = shortAsOf ? Math.min(shortDateWidth - SHORT_AS_OF_WIDTH, growing(columns).spare) : 0;
    if (getTableWidth(columns) - dayRoom <= width) break;
    if (step === "shortAsOf") {
      shortAsOf = true;
      columns = withAsOfWidth(columns, shortDateWidth + wordWidth);
    } else if (step === "extra") {
      columns = columns.filter((column) => BOARD_COLUMN_IDS.has(column.id));
    } else {
      columns = columns.filter((column) => column.id !== step);
    }
  }
  // Dropping a column after the dates were shortened may leave room for the year again.
  const fullAsOf = candidates.find((column) => column.id === "asOf")?.width ?? null;
  if (shortAsOf && getTableWidth(withAsOfWidth(columns, fullAsOf)) <= width) {
    shortAsOf = false;
    columns = withAsOfWidth(columns, fullAsOf);
  }
  const { id: growId, floor } = growing(columns);
  const excess = Math.max(0, getTableWidth(columns) - width);
  return {
    columns: columns.map((column) => column.id === growId
      ? { ...column, width: Math.max(Math.min(floor, column.width), column.width - excess), flexGrow: 1 } : column),
    shortAsOf,
  };
}

/** Funding, policy, volume and price boards share sorting, date context,
 * native sparklines, stable selection and a mouse/keyboard detail stack. */
export function MarketBoardStack<T extends MarketBoardRow>({ rows, width, height, focused,
  selectedId, onSelectedIdChange, openId, onOpenIdChange, detailScrollRef, renderDetail, changeLabel = "1D", displayText = (text) => text, valueWidth = 12,
  labelWidth = 18, labelHeader = "INSTRUMENT", labelDetailHeader = "DETAIL", labelDetailWidth = 22, labelDetailDisplayOnly, valueLabel = "LEVEL", percentileLabel = "PCTL 1Y", asOfWidth = 11, signedChange = false, extraColumns,
  rootBefore, emptyTitle = "No observations.", rowNote, locked }: MarketBoardStackProps<T>) {
  const colors = useThemeColors();
  // A board of countries leads each name with its flag where one is drawn.
  const { nativePaneChrome } = useUiCapabilities();
  const flagged = nativePaneChrome === true && rows.some((row) => row.country !== undefined);
  const [sort, setSort] = useState<SortPreference<string>>({ columnId: null, direction: "asc" });
  const sorted = useMemo(() => sort.columnId ? [...rows].sort((a, b) => {
    const key = sort.columnId as "label" | "labelDetail" | "value" | "change" | "percentile" | "asOf" | "changeAsOf";
    const extra = extraColumns?.find((item) => item.column.id === sort.columnId);
    const left = extra ? extra.sortValue(a) : a[key], right = extra ? extra.sortValue(b) : b[key];
    return compareSortValues(left, right, sort.direction);
  }) : rows, [rows, sort, extraColumns]);
  const lockedCount = locked?.count ?? 0;
  // Locked rows stay under the shown ones, whatever the sort.
  const items = useMemo<(T | LockedRow)[]>(() => [...sorted, ...lockedRowsOf(lockedCount)], [sorted, lockedCount]);
  const open = rows.find((row) => row.id === openId);
  const statusWord = (row: T, shown = displayText) => {
    const word = row.status && STATUS_WORDS[row.status];
    return word ? ` ${shown(word)}` : "";
  };
  // A stale or partial row's date carries a word, so the column has room for both and the date is never cut.
  const wordWidth = Math.max(0, ...rows.map((row) => displayWidth(statusWord(row))));
  const boardDay = sharedAsOf(rows);
  const language = useAppLanguage();
  // Measure localized days without changing the terminal’s column drop order.
  const shortDateWidth = useMemo(() => {
    if (boardDay || (!nativePaneChrome && language !== "zh-CN")) return SHORT_AS_OF_WIDTH;
    return rows.reduce((widest, row) => {
      if (!row.asOf || row.asOfText !== undefined) return widest;
      return Math.max(widest, displayWidth(formatDay(row.asOf, "no-year")));
    }, SHORT_AS_OF_WIDTH);
  }, [boardDay, language, nativePaneChrome, rows]);
  usePaneFooter("market-board-day", () => {
    const day = boardDay ? timestampFooterSegment("board-day", t("as of"), boardDay) : null;
    return day ? { info: [day] } : null;
  }, [boardDay]);
  const asOfColumn: DataTableColumn = { id: "asOf", label: "AS OF", width: asOfWidth + wordWidth, align: "left" };
  const fitted = fitBoardColumns([
    withFlagRoom({ id: "label", label: labelHeader, width: labelWidth, align: "left" }, flagged),
    ...(rows.some((row) => row.labelDetail !== undefined)
      ? [{ id: "labelDetail", label: labelDetailHeader, width: labelDetailWidth, displayOnly: labelDetailDisplayOnly, align: "left" as const }] : []),
    { id: "value", label: valueLabel, width: valueWidth, align: "right" },
    { id: "change", label: changeLabel, width: 10, align: "right" },
    ...(rows.some((row) => row.changeAsOf !== undefined) ? [{ id: "changeAsOf", label: "LAST CHANGE", width: 11, align: "left" as const }] : []),
    ...(extraColumns?.map((item) => item.column) ?? []),
    { id: "percentile", label: percentileLabel, width: 8, align: "right" },
    { id: "history", label: "1Y", width: 14, align: "left" },
    ...(boardDay ? [] : [asOfColumn]),
  ], width, wordWidth, nativePaneChrome ? shortDateWidth : SHORT_AS_OF_WIDTH);
  const { shortAsOf } = fitted;
  // Once only name, quote and date remain, spend unused quote
  // padding first, then use MM-DD so the status stays with its observation.
  const compactStatus = (row: T) => row.status === "partial" ? ` ${scopedText("market-board:", "so far", language)}` : statusWord(row);
  let compactDay = false;
  if (language === "zh-CN" && shortAsOf && wordWidth > 0 && fitted.columns.length === 3) {
    const quoteWidth = rows.reduce((max, row) => Math.max(max, displayWidth(row.valueText)), displayWidth(displayText(valueLabel)));
    fitted.columns = fitted.columns.map((column) => {
      if (column.id === "value") return { ...column, width: Math.min(column.width, quoteWidth) };
      if (column.id === "asOf") return { ...column, width: shortDateWidth + wordWidth };
      return column;
    });
    if (getTableWidth(fitted.columns) > width && rows.every((row) => row.asOfText === undefined && (!row.asOf || isoDay(row.asOf)))) {
      compactDay = true;
      const statusWidth = rows.reduce((max, row) => Math.max(max, displayWidth(compactStatus(row))), 0);
      fitted.columns = fitted.columns.map((column) => column.id === "asOf"
        ? { ...column, width: MONTH_DAY_WIDTH + statusWidth } : column);
    }
  }
  // Left off the screen, an export still dates every row.
  const columns = (boardDay ? [...fitted.columns, { ...asOfColumn, omitWhenSame: true }] : fitted.columns).map((column) => {
    const displayLabel = displayText(column.label);
    return displayLabel === column.label ? column : { ...column, displayLabel };
  });
  const renderCell = (row: T | LockedRow, column: DataTableColumn): DataTableCell => {
    if (isLockedRow(row)) return locked!.renderCell(column, row.lockedIndex);
    if (locked?.withheld.has(column.id)) return locked.renderCell(column, null);
    const extra = extraColumns?.find((item) => item.column.id === column.id);
    if (extra) return extra.renderCell(row);
    const muted = row.status === "unavailable" ? colors.textDim : colors.text;
    if (column.id === "label") return withCountryFlag({ text: row.label, color: muted }, row.country, flagged);
    if (column.id === "labelDetail") return { text: row.labelDetail ?? "", color: colors.textMuted };
    if (column.id === "value") return { text: row.valueText, color: muted };
    if (column.id === "change") return { text: row.changeText,
      color: signedChange ? signedMoveColor(row.change, row.adverseMove, colors) : colors.textMuted };
    if (column.id === "changeAsOf") return { text: formatDay(row.changeAsOf), ...(row.changeAsOf ? { value: row.changeAsOf } : {}), color: colors.textDim };
    if (column.id === "percentile") return { text: row.percentileText ?? row.percentile?.toFixed(0) ?? MISSING_VALUE, color: row.percentile != null && (row.percentile <= 10 || row.percentile >= 90) ? colors.warning : colors.textMuted };
    if (column.id === "history") return { text: "", content: <PriceSparkline priceHistory={row.history} width={column.width} period="1Y" trend="neutral" /> };
    // A day is written day first, as every table writes one; a row's own wording of it (a gas day "est") is kept.
    const asOfText = row.asOfText ?? formatDay(row.asOf, shortAsOf ? "no-year" : "full");
    // A narrow board drops the year; the export keeps the full date. The word
    // stays with the color, so a stale row is not color alone.
    const day = compactDay ? isoDay(row.asOf)?.slice(5) : undefined;
    const text = `${day ?? asOfText}${compactDay ? compactStatus(row) : statusWord(row)}`;
    const reportText = `${asOfText}${statusWord(row, (word) => word)}`;
    return { text, ...(text === reportText ? {} : { reportText }), ...(row.asOf ? { value: row.asOf } : {}),
      color: row.status === "stale" ? colors.warning : colors.textDim };
  };
  const canSort = (id: string) => id !== "history" && !(labelDetailDisplayOnly && id === "labelDetail");
  return <DataTableStackView columns={columns} items={items} getItemKey={(row) => row.id} renderCell={renderCell}
    focused={focused} selection={{ kind: "id", selectedId, getId: (row) => row.id,
      onChange: (id, row) => { if (!isLockedRow(row)) onSelectedIdChange(id); } }}
    onActivate={(row) => isLockedRow(row) ? locked!.onActivate() : onOpenIdChange(row.id)} detailOpen={!!open} onBack={() => onOpenIdChange(null)}
    detailScrollRef={detailScrollRef} detailTitle={open?.label} detailContent={open ? renderDetail(open) : null}
    sortable isColumnSortable={(column) => canSort(column.id)}
    sortColumnId={sort.columnId} sortDirection={sort.direction} onHeaderClick={(id) => {
      if (canSort(id)) setSort((current) => nextHeaderSort(current, id));
    }} rootWidth={width} rootHeight={Math.max(3, height)} rootBefore={typeof rootBefore === "function" ? rootBefore({ columns: fitted.columns }) : rootBefore}
    freezeFirstColumn emptyStateTitle={emptyTitle} bodyAfter={locked?.after}
    {...(rowNote ? { rowNote: (row: T | LockedRow) => isLockedRow(row) ? null : rowNote(row) } : {})} />;
}

export interface StatChartDetailProps {
  items: StatItem[];
  width: number;
  height: number;
  /** Nothing to chart; the body says so under the figures instead. */
  empty: boolean;
  emptySubject: string;
  emptyTitle: string;
  /** The history chart, given the rows the figures leave it. */
  renderChart: (height: number) => ReactNode;
}

/** An opened board row: its figures over a chart of its history. */
export function StatChartDetail({ items, width, height, empty, emptySubject, emptyTitle, renderChart }: StatChartDetailProps) {
  return (
    <Box flexDirection="column" width={width} height={height}>
      {/* A figure wraps only into rows the chart's least leaves, so the detail never spills. */}
      <StatGrid items={items} width={width} maxLines={height - 3} />
      <PaneStatusBody empty={empty} subject={emptySubject} emptyTitle={emptyTitle}>
        {renderChart(Math.max(3, height - statGridRows(items, width, undefined, { maxLines: height - 3 })))}
      </PaneStatusBody>
    </Box>
  );
}
