import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { usePaneMenuItems } from "../../layout/pane/footer/registration";
import { fitColumnsToWidth, type TableColumnDropOrder } from "../table-layout";
import type { DataTableColumn, DataTableColumnFit } from "./types";
import { useAppLanguage } from "../../../i18n/react";
import { zhOnlyTemplate, zhOnlyText } from "../../../i18n/scoped-display";

/**
 * False where a table draws every column whatever its width: a report reads
 * them all, and no reader is there to ask for the ones a fit left out.
 */
export const TableColumnFitContext = createContext(true);

interface ColumnFitOptions {
  all: boolean;
  setAll: (all: boolean) => void;
  omitted: readonly DataTableColumn[];
  /** The leading columns that name the row where no column says it does (`DataTableColumn.identifiesRow`): they never leave. */
  anchoredColumns: number;
  /** The column the table is sorted by stays: rows in an order no column shows read as unsorted. */
  sortColumnId: string | null;
  /**
   * False for a table set not to scroll sideways: the desktop narrows its columns to the pane instead of
   * drawing them at their set widths, so there is no column for the pane's edge to cut and none to leave out.
   */
  scrollsSideways: boolean;
  dropOrder: TableColumnDropOrder | undefined;
  /** A table that reads from its last column (`DataTableProps.openAtEnd`): its first columns leave first, past `dropOrder`. */
  fromStart?: boolean;
  /** The columns that date a row's figures, which leave last. */
  asOfColumnIds?: readonly string[];
  columnGap: number | undefined;
  horizontalPadding: number | undefined;
}

/** A table's columns fitted to a body `cells` wide (`fitColumnsToWidth`), by what the table says of them. */
function fitDataTableColumns<C extends DataTableColumn>(
  columns: readonly C[],
  cells: number,
  options: Pick<ColumnFitOptions, "anchoredColumns" | "sortColumnId"> & Partial<Pick<ColumnFitOptions, "dropOrder" | "fromStart" | "asOfColumnIds" | "columnGap" | "horizontalPadding">>,
): C[] {
  const marked = columns.filter((column) => column.identifiesRow);
  return fitColumnsToWidth(columns, cells, {
    dropOrder: options.dropOrder,
    fromStart: options.fromStart,
    identifier: (marked.length ? marked : columns.slice(0, options.anchoredColumns)).map((column) => column.id),
    sorted: options.sortColumnId,
    asOf: options.asOfColumnIds,
    columnGap: options.columnGap,
    horizontalPadding: options.horizontalPadding,
  });
}

/**
 * The columns a table draws at the width its renderer reports (`onViewportWidthChange`): all of them
 * as set where they fit, where the renderer reports none (the terminal, which fits what its columns hold) or where the table narrows its columns rather than scroll sideways, else the ones `fitColumnsToWidth` keeps, at the widths it narrowed them to.
 */
export function useDataTableColumnFit<C extends DataTableColumn>(columns: readonly C[], options: ColumnFitOptions): {
  /** The columns the fit draws and the width of each one it narrowed; null draws them all as set. */
  fitted: { ids: ReadonlySet<string>; widths: ReadonlyMap<string, number> } | null;
  fit: DataTableColumnFit;
  onViewportWidthChange: (cells: number) => void;
  scrollToColumn: { id: string; version: number } | undefined;
} {
  const language = useAppLanguage();
  const enabled = useContext(TableColumnFitContext);
  const [viewportCells, setViewportCells] = useState<number | null>(null);
  const { all, setAll, omitted } = options;
  const [scrollToColumn, setScrollToColumn] = useState<{ id: string; version: number } | undefined>(undefined);
  // A pane's order written inline is a new array on every render: the fit follows what it says.
  const orderRef = useRef(options.dropOrder);
  orderRef.current = options.dropOrder;
  const orderKey = options.dropOrder ? JSON.stringify(options.dropOrder) : "";
  const fitted = useMemo(() => {
    if (!enabled || !options.scrollsSideways || viewportCells == null) return null;
    const drawn = fitDataTableColumns(columns, viewportCells, {
      anchoredColumns: options.anchoredColumns, sortColumnId: options.sortColumnId, dropOrder: orderRef.current,
      fromStart: options.fromStart, asOfColumnIds: options.asOfColumnIds, columnGap: options.columnGap, horizontalPadding: options.horizontalPadding,
    });
    if (drawn === columns) return null;
    const set = new Map(columns.map((column) => [column.id, column.width]));
    return {
      ids: new Set(drawn.map((column) => column.id)),
      widths: new Map(drawn.filter((column) => column.width !== set.get(column.id)).map((column) => [column.id, column.width])),
    };
  }, [columns, enabled, options.anchoredColumns, options.asOfColumnIds, options.columnGap, options.fromStart, options.horizontalPadding, options.scrollsSideways, options.sortColumnId, orderKey, viewportCells]);
  const hidden = omitted.length + (fitted && !all ? columns.length - fitted.ids.size : 0);
  const isFitted = fitted != null || omitted.length > 0;
  // Wide enough for every column as set again: the next narrow width starts from the fit.
  useEffect(() => {
    if (all && !isFitted) setAll(false);
  }, [all, isFitted, setAll]);

  const latest = useRef({ columns, fitted, omitted, fromStart: options.fromStart });
  latest.current = { columns, fitted, omitted, fromStart: options.fromStart };
  const showAll = useCallback(() => {
    const { columns: current, fitted: fit, omitted: missing, fromStart } = latest.current;
    if (!fit && !missing.length) return;
    setAll(true);
    // The column the fit left out beside the ones it drew: past them on the right, or on the left where the first leave first.
    const left = missing.length ? missing : current.filter((column) => !fit?.ids.has(column.id));
    const next = fromStart ? left.at(-1) : left[0];
    if (next) setScrollToColumn((previous) => ({ id: next.id, version: (previous?.version ?? 0) + 1 }));
  }, [setAll]);
  const fit = useCallback(() => setAll(false), [setAll]);
  usePaneMenuItems(`data-table-fit:${useId()}`, () => !isFitted ? null
    : [all ? { id: "fit-columns", label: zhOnlyText("Fit Columns", language), onSelect: fit }
      : {
          id: "show-all-columns",
          label: hidden
            ? zhOnlyTemplate("Show All Columns (+{count})", { count: hidden }, language)
            : zhOnlyText("Full Column Widths", language),
          onSelect: showAll,
        }],
  [all, fit, hidden, isFitted, language, showAll]);

  return {
    fitted: all ? null : fitted,
    fit: useMemo(() => ({ hidden: all ? 0 : hidden, fitted: !all && isFitted, all: all && isFitted, showAll, fit }), [all, fit, hidden, isFitted, showAll]),
    onViewportWidthChange: useCallback((cells: number) => {
      setViewportCells((current) => current === cells ? current : cells);
    }, []),
    scrollToColumn,
  };
}
