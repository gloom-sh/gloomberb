import { type ComponentType, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRendererHost, useUiHost } from "../../../ui";
import { OpenTuiDataTable } from "./opentui";
import type {
  DataTableColumn,
  DataTableProps,
  DataTableVisibleRange,
} from "./types";
import { useRemoteUiNode } from "../../../remote/semantic-tree";
import { remoteNumberValue, resolveRemoteRowIndex } from "../../../remote/semantic-helpers";
import { useOptionalPaneInstanceId } from "../../../state/app/context";
import { registerPaneTableExporter } from "../../../state/pane-table-export-registry";
import { createDataTableCsv } from "../../data-table/export";
import { headerCase } from "../header-case";
import { t, tPlugin } from "../../../i18n";
import { useTranslationRevision } from "../../../i18n/react";
import { assertUtcHeaderReadsUtc, CLOCK_COLUMN_SAMPLE_LIMIT, hasClockText, isClockHeaderCheckEnabled, parseCellInstant, readerZoneLabel, withCellZoneLabel, zoneColumnLabel, zoneColumnLabelBounded } from "../../../utils/utc-time";
import { maxTimeZoneLabelLength, timeZoneHasSeasonLabels } from "../../../utils/zoned-date-time";
import { useReaderClockZone } from "../../use-reader-clock-zone";
import { figureColumnCells } from "./render-cell";
import { mutedRowCells } from "./muted-row";
import { useDataTableColumnOrder } from "./use-column-order";
import { dataTableDisplayColumns, dataTableReportTextColumns } from "./display-columns";
import { sameVisibleRange } from "./visible-range";
import { useDataTableColumnFit } from "./column-fit";
import { isAsOfColumn } from "../table-layout";

export type {
  DataTableCell,
  DataTableColumn,
  DataTableColumnFit,
  DataTableColumnReorder,
  DataTableProps,
  DataTableRowSource,
  DataTableSectionHeader,
  DataTableVisibleRange,
} from "./types";

/**
 * Resolves table column headers for display: applies plugin translations, labels `clockLabel`
 * columns from their cells' instants, and switches mixed-season DST columns (e.g. CET + CEST)
 * to per-cell zone suffixes with widened column budgets.
 */
export function resolveDataTableClockColumns<T, C extends DataTableColumn = DataTableColumn>(
  columns: readonly C[],
  items: readonly T[],
  renderCell: DataTableProps<T, C>["renderCell"],
  renderSectionHeader: DataTableProps<T, C>["renderSectionHeader"],
  clockZone: string,
  visibleRange?: DataTableVisibleRange | null,
  options?: { scanAll?: boolean },
): { headerColumns: C[]; mixedClockIds: Set<string> } {
  const seasonal = timeZoneHasSeasonLabels(clockZone);
  const mixedClockIds = new Set<string>();
  const headerColumns = columns.map((column) => {
    const translation = column.labelTranslation;
    let rawLabel: string;
    let zoneSuffix = "";
    let extraWidth = 0;
    if (column.clockLabel) {
      rawLabel = column.clockLabel;
      if (!seasonal || items.length === 0) {
        zoneSuffix = ` ${readerZoneLabel()}`;
      } else {
        const instantAt = (index: number) => {
          const item = items[index]!;
          if (renderSectionHeader?.(item, index)) return Number.NaN;
          const cell = renderCell(item, column, index, { selected: false });
          return hasClockText(cell.text) ? parseCellInstant(cell.value) : Number.NaN;
        };
        const columnZone = options?.scanAll
          ? zoneColumnLabel(clockZone, (function* () {
              for (let index = 0; index < items.length; index += 1) yield instantAt(index);
            })())
          : zoneColumnLabelBounded(clockZone, items.length, instantAt, visibleRange);
        if (columnZone.kind === "single") {
          zoneSuffix = ` ${columnZone.label}`;
        } else {
          mixedClockIds.add(column.id);
          extraWidth = maxTimeZoneLabelLength(clockZone) + 1;
        }
      }
    } else {
      rawLabel = translation ? tPlugin(translation.pluginId, translation.key, column.label) : column.label;
    }
    const label = headerCase(rawLabel + zoneSuffix);
    if (zoneSuffix && column.displayLabel) {
      return { ...column, label, displayLabel: column.displayLabel + zoneSuffix };
    }
    if (label === column.label && extraWidth === 0) return column;
    return { ...column, label, ...(extraWidth > 0 ? { width: column.width + extraWidth } : {}) };
  });
  return { headerColumns, mixedClockIds };
}

function withMixedClockCell<T, C extends DataTableColumn>(
  renderCell: DataTableProps<T, C>["renderCell"],
  mixedClockIds: ReadonlySet<string>,
  clockZone: string,
  includeContentText = false,
): DataTableProps<T, C>["renderCell"] {
  if (mixedClockIds.size === 0) return renderCell;
  return (item, column, index, state) => {
    const cell = renderCell(item, column, index, state);
    if (!mixedClockIds.has(column.id)) return cell;
    if (!includeContentText && cell.content != null) return cell;
    const instant = parseCellInstant(cell.value);
    const nextText = withCellZoneLabel(cell.text, instant, clockZone);
    const nextReportText = cell.reportText != null ? withCellZoneLabel(cell.reportText, instant, clockZone) : undefined;
    if (nextText === cell.text && nextReportText === cell.reportText) return cell;
    return { ...cell, text: nextText, ...(nextReportText !== undefined ? { reportText: nextReportText } : {}) };
  };
}

/**
 * Resolves column headers and cell zone labels across ALL reported rows so a seasonal
 * zone (e.g. CET/CEST) never publishes an off-screen DST row under the wrong header zone.
 * Uses `props.renderCell` (which includes any `rowSource.read(item)` wrapper) and always
 * recomputes clock columns when `props.rowSource` is active so live sourced updates never
 * publish stale headers or cells.
 */
export function resolveDataTableReportedProps<T, C extends DataTableColumn = DataTableColumn>(
  props: DataTableProps<T, C>,
  displayColumns: readonly C[],
  reportOnlyColumns: readonly C[],
  headerColumns: readonly C[],
  mixedClockIds: ReadonlySet<string>,
  clockZone: string,
): {
  columns: C[];
  reportProps: DataTableProps<T, C>;
  sortMetadata: Partial<Pick<DataTableProps<T, C>, "sortColumnId" | "sortDirection">>;
} {
  const reportedDisplayColumns = displayColumns.filter((column) => !column.displayOnly);
  const reportedOnlyColumns = reportOnlyColumns.filter((column) => !column.displayOnly);
  const reportedHeaderColumns = headerColumns.filter((column) => !column.displayOnly);
  const headerLabelById = new Map(reportedHeaderColumns.map((column) => [column.id, column.label]));
  const allReportCols = [...reportedDisplayColumns, ...reportedOnlyColumns];
  const hasClockColumn = allReportCols.some((column) => Boolean(column.clockLabel));
  const hasUnresolvedReportClock = allReportCols.some((column) => Boolean(column.clockLabel) && !headerLabelById.has(column.id));
  const hasRowSource = Boolean(props.rowSource);
  const needsFullClockScan =
    hasUnresolvedReportClock
    || (hasRowSource && hasClockColumn)
    || (timeZoneHasSeasonLabels(clockZone)
      && props.items.length > CLOCK_COLUMN_SAMPLE_LIMIT
      && allReportCols.some((column) => Boolean(column.clockLabel) && !mixedClockIds.has(column.id)));

  let resolvedLabelById = headerLabelById;
  let resolvedMixedIds: ReadonlySet<string> = mixedClockIds;
  if (needsFullClockScan) {
    const full = resolveDataTableClockColumns(
      allReportCols,
      props.items,
      props.renderCell,
      props.renderSectionHeader,
      clockZone,
      null,
      { scanAll: true },
    );
    resolvedLabelById = new Map(full.headerColumns.map((column) => [column.id, column.label]));
    resolvedMixedIds = hasRowSource
      ? full.mixedClockIds
      : new Set([...mixedClockIds, ...full.mixedClockIds]);
  }

  const applyLabel = (column: C): C => {
    const label = resolvedLabelById.get(column.id);
    return label && label !== column.label ? { ...column, label } : column;
  };
  const columns = reportedDisplayColumns.map(applyLabel);
  const reportColumns = reportedOnlyColumns.map(applyLabel);
  const reportedSortColumnId = props.sortColumnId
    && allReportCols.some((column) => column.id === props.sortColumnId)
    ? props.sortColumnId
    : null;
  const renderCell = withMixedClockCell(props.renderCell, resolvedMixedIds, clockZone, true);
  return {
    columns,
    // A display-only sort has neither a column nor a direction in a report.
    sortMetadata: props.sortColumnId && !reportedSortColumnId
      ? {} : { sortColumnId: reportedSortColumnId, sortDirection: props.sortDirection },
    reportProps: {
      ...props,
      sortColumnId: reportedSortColumnId,
      renderCell,
      columns,
      reportColumns,
    },
  };
}

/**
 * Test-only guard: asserts that any DataTable column whose header names UTC renders UTC cells
 * (invariant across reader zones) rather than reader-clock times.
 */
export function checkDataTableUtcHeaders<T, C extends DataTableColumn = DataTableColumn>(
  columns: readonly C[],
  items: readonly T[],
  renderCell: DataTableProps<T, C>["renderCell"],
  renderSectionHeader?: DataTableProps<T, C>["renderSectionHeader"],
): void {
  if (!isClockHeaderCheckEnabled() || items.length === 0) return;
  const sample: Array<{ item: T; index: number }> = [];
  for (let index = 0; index < items.length && sample.length < 50; index += 1) {
    const item = items[index]!;
    if (!renderSectionHeader?.(item, index)) sample.push({ item, index });
  }
  if (sample.length === 0) return;
  for (const column of columns) {
    const translation = column.labelTranslation;
    const headerFor = () => headerCase(
      column.clockLabel
        ? `${column.clockLabel} ${readerZoneLabel()}`
        : translation ? tPlugin(translation.pluginId, translation.key, column.label) : column.label,
    );
    assertUtcHeaderReadsUtc(
      headerFor,
      () => sample.map(({ item, index }) => renderCell(item, column, index, { selected: false }).text),
    );
  }
}

export function DataTable<T, C extends DataTableColumn = DataTableColumn>(
  ownProps: DataTableProps<T, C>,
) {
  // Every renderer, report and export reads the cells through this, so a column of figures lines up everywhere.
  const drawnCell = useMemo(
    () => mutedRowCells(figureColumnCells(ownProps.renderCell), ownProps.isRowMuted),
    [ownProps.isRowMuted, ownProps.renderCell],
  );
  // A row source's reports and exports read each row's current data; a row on screen is drawn from it already.
  const renderCell = useMemo((): DataTableProps<T, C>["renderCell"] => {
    const source = ownProps.rowSource;
    return source ? (item, column, index, state) => drawnCell(source.read(item) ?? item, column, index, state) : drawnCell;
  }, [drawnCell, ownProps.rowSource]);
  // A caller that already ordered the columns (`DataTableView`) passes the move it resolved.
  const order = useDataTableColumnOrder(ownProps.columns, ownProps.onColumnMove ? false : ownProps.columnReorder);
  const exportIdentity = useMemo(() => {
    if (!ownProps.exportIdentity || !ownProps.rowSource) return ownProps.exportIdentity;
    const identity = ownProps.exportIdentity;
    const source = ownProps.rowSource;
    return { ...identity, cells: (item: T) => identity.cells(source.read(item)) };
  }, [ownProps.exportIdentity, ownProps.rowSource]);
  const [all, setAll] = useState(false);
  const unfittedColumns = ownProps.unfittedColumns ?? order.unfittedColumns;
  // A pane can fit its own columns before the renderer measures them. Restore those
  // from the same ordered set that feeds exports, including in the terminal.
  const omitted = useMemo(() => unfittedColumns.length > order.columns.length && ownProps.showHorizontalScrollbar !== false
    ? unfittedColumns.filter((column) => !order.columns.some(({ id }) => id === column.id)) : [],
  [order.columns, unfittedColumns, ownProps.showHorizontalScrollbar]);
  const expanded = all && omitted.length > 0;
  const props = {
    ...ownProps,
    renderCell,
    exportIdentity,
    // Exports and reports read the columns in the order the reader sees them.
    columns: useMemo(() => expanded ? [...unfittedColumns] : order.columns, [expanded, order.columns, unfittedColumns]),
    unfittedColumns,
    // A pane's own export gets the same order to put on the columns it writes (`DataTableView` passes its own).
    exportCsv: ownProps.exportCsv && (() => ownProps.exportCsv!(order.order)),
    onColumnMove: ownProps.onColumnMove ?? order.onColumnMove,
    anchoredColumns: ownProps.onColumnMove ? ownProps.anchoredColumns : order.anchoredColumns,
  };
  const [visibleRange, setVisibleRange] = useState<DataTableVisibleRange | null>(null);
  const onVisibleRangeChange = useCallback((range: DataTableVisibleRange) => {
    // A viewport not laid out yet reports no rows: it would hide every in-view
    // column for a frame, so the columns wait for a range with rows in it.
    if (range.end > range.start) setVisibleRange((previous) => previous && sameVisibleRange(previous, range) ? previous : range);
    ownProps.onVisibleRangeChange?.(range);
  }, [ownProps.onVisibleRangeChange]);
  const shownColumns = useMemo(() => dataTableDisplayColumns(props, visibleRange),
    [props.columns, props.items, props.renderCell, props.renderSectionHeader, props.isSelected, visibleRange]);
  // Only the drawn headers use translated labels. Exports and automation keep the raw columns.
  const translationRevision = useTranslationRevision(shownColumns.some((column) => column.labelTranslation));
  // The columns as their headers read: translated where a column opted in, in the table's one case. A header wider
  // than its column widens it, so the fit below measures these and not the raw labels.
  // A column of times names the reader's zone, read again when the zone setting changes.
  // Across a DST boundary (e.g. CET/CEST), mixed-season columns drop the single header zone and label each cell by its own instant.
  const clockZone = useReaderClockZone();
  const needsVisibleClockProbe = timeZoneHasSeasonLabels(clockZone)
    && props.items.length > CLOCK_COLUMN_SAMPLE_LIMIT
    && shownColumns.some((column) => Boolean(column.clockLabel));
  const clockVisibleRange = needsVisibleClockProbe ? visibleRange : null;
  const { headerColumns, mixedClockIds } = useMemo(
    () => resolveDataTableClockColumns(shownColumns, props.items, props.renderCell, props.renderSectionHeader, clockZone, clockVisibleRange),
    [shownColumns, translationRevision, clockZone, clockVisibleRange, props.items, props.renderCell, props.renderSectionHeader],
  );
  // Test-only guard: a DataTable column headed in UTC must print UTC, not the reader's clock.
  checkDataTableUtcHeaders(shownColumns, props.items, props.renderCell, props.renderSectionHeader);
  // The fit narrows a column into a copy of it and the header's label is one too: from here on a column is known
  // by its id, never by being the same object.
  const shownIds = useMemo(() => new Set(shownColumns.map((column) => column.id)), [shownColumns]);
  // Fit and draw localized headings without passing them to reports or exports.
  const drawnHeaders = useMemo(() => {
    if (!headerColumns.some((column) => column.displayLabel)) return headerColumns;
    return headerColumns.map((column) => column.displayLabel && !column.labelTranslation
      ? { ...column, label: headerCase(column.displayLabel) }
      : column);
  }, [headerColumns]);
  const columnFit = useDataTableColumnFit(drawnHeaders, {
    all, setAll, omitted,
    anchoredColumns: props.columns.slice(0, props.anchoredColumns ?? 1).filter((column) => shownIds.has(column.id)).length,
    sortColumnId: props.sortColumnId,
    scrollsSideways: props.showHorizontalScrollbar !== false,
    dropOrder: props.columnDropOrder,
    fromStart: props.openAtEnd === true,
    asOfColumnIds: useMemo(() => shownColumns.filter(isAsOfColumn).map((column) => column.id), [shownColumns]),
    columnGap: props.columnGap,
    horizontalPadding: props.horizontalPadding,
  });
  const columnFitRef = ownProps.columnFitRef;
  if (columnFitRef) columnFitRef.current = columnFit.fit;
  useEffect(() => () => { if (columnFitRef) columnFitRef.current = null; }, [columnFitRef]);
  // The columns on screen as the pane gave them, raw label and set width, for what reads the table and not its picture.
  const displayColumns = useMemo(() => {
    const fitted = columnFit.fitted;
    return fitted ? shownColumns.filter((column) => fitted.ids.has(column.id)) : shownColumns;
  }, [columnFit.fitted, shownColumns]);
  const displayIds = useMemo(() => new Set(displayColumns.map((column) => column.id)), [displayColumns]);
  const displayCell = useMemo(
    () => withMixedClockCell(drawnCell, mixedClockIds, clockZone),
    [drawnCell, mixedClockIds, clockZone],
  );
  // Every column not on screen, once: a report reads each id in one cell a row.
  const reportOnlyColumns = useMemo(() => [
    ...props.unfittedColumns.filter((column) => !displayIds.has(column.id)),
    ...props.reportColumns ?? [],
  ], [props.unfittedColumns, displayIds, props.reportColumns]);
  const paneId = useOptionalPaneInstanceId();
  const renderer = useRendererHost();
  const propsRef = useRef(props);
  propsRef.current = props;
  // The semantic snapshot can be taken every frame; both full-row clock headers and rows are cached until inputs change.
  const reportedTableRef = useRef<{
    source: readonly unknown[];
    value: ReturnType<typeof resolveDataTableReportedProps<T, C>>;
  } | null>(null);
  const reportedRowsRef = useRef<{ source: readonly unknown[]; rows: ReturnType<typeof reportedRows> } | null>(null);
  const getReported = () => {
    if (ownProps.rowSource) {
      return resolveDataTableReportedProps(
        props,
        displayColumns,
        reportOnlyColumns,
        headerColumns,
        mixedClockIds,
        clockZone,
      );
    }
    const source = [
      props.items,
      props.sortColumnId,
      props.sortDirection,
      displayColumns,
      reportOnlyColumns,
      props.renderCell,
      props.renderSectionHeader,
      props.isSelected,
      props.getItemKey,
      headerColumns,
      mixedClockIds,
      clockZone,
      translationRevision,
    ];
    const cached = reportedTableRef.current;
    if (cached && cached.source.length === source.length && cached.source.every((value, index) => value === source[index])) {
      return cached.value;
    }
    const value = resolveDataTableReportedProps(
      props,
      displayColumns,
      reportOnlyColumns,
      headerColumns,
      mixedClockIds,
      clockZone,
    );
    reportedTableRef.current = { source, value };
    return value;
  };

  useEffect(() => {
    if (!paneId || !renderer.saveTextFile || props.exportEnabled === false) return;
    return registerPaneTableExporter(paneId, (filename) => renderer.saveTextFile!({
      name: filename,
      text: propsRef.current.exportCsv?.() ?? createDataTableCsv({
        ...propsRef.current,
        items: propsRef.current.exportItems ?? propsRef.current.items,
      }),
      mimeType: "text/csv;charset=utf-8",
    }), () => propsRef.current.exportName);
  }, [paneId, props.exportEnabled, renderer]);

  const semanticNodeId = useRemoteUiNode({
    role: "table",
    label: t("Data table"),
    actions: {
      selectRow: (input) => {
        const index = resolveTableIndex(input, props);
        const item = index >= 0 ? props.items[index] : undefined;
        if (item) props.onSelect(item, index);
      },
      activateRow: (input) => {
        const index = resolveTableIndex(input, props);
        const item = index >= 0 ? props.items[index] : undefined;
        if (item) {
          props.onSelect(item, index);
          props.onActivate?.(item, index);
        }
      },
      sort: (input) => {
        const columnId = typeof input === "string"
          ? input
          : input && typeof input === "object" && typeof (input as { columnId?: unknown }).columnId === "string"
            ? (input as { columnId: string }).columnId
            : null;
        if (columnId && props.columns.some((column) => column.id === columnId)) {
          props.onHeaderClick?.(columnId);
        }
      },
      scrollTo: (input) => {
        const box = props.scrollRef.current;
        if (!box) return;
        box.scrollTo(Math.max(0, Math.round(remoteNumberValue(input, ["top", "index"]))));
        props.onBodyScrollActivity();
      },
      scrollBy: (input) => {
        const box = props.scrollRef.current;
        if (!box) return;
        const direction = input && typeof input === "object"
          ? (input as { direction?: unknown }).direction
          : undefined;
        const delta = direction === "up"
          ? remoteNumberValue(input, ["delta"], -1)
          : remoteNumberValue(input, ["delta"], 1);
        box.scrollTo(Math.max(0, Math.round((box.scrollTop ?? 0) + delta)));
        props.onBodyScrollActivity();
      },
    },
    getMetadata: () => {
      const reported = getReported();
      return {
        paneInstanceId: paneId,
        ...reported.sortMetadata,
        columns: reported.columns.map((column) => ({ id: column.id, label: column.label, ...(column.mayBeBlank ? { mayBeBlank: true } : {}) })),
        rowCount: props.items.length,
        selectedId: firstSelectedId(props),
        ...(props.reportEveryRow ? { rows: ownProps.rowSource ? reportedRows(reported.reportProps) : cachedReportedRows(reported.reportProps, reportedRowsRef) } : {}),
      };
    },
    // Read for this table alone: a confirmation names the row a call would open.
    getDetail: () => {
      const reported = getReported();
      return { rows: ownProps.rowSource ? reportedRows(reported.reportProps) : cachedReportedRows(reported.reportProps, reportedRowsRef) };
    },
  });
  // The renderer uses the fitted widths. Reports keep the original widths.
  const columns = useMemo(() => {
    const fitted = columnFit.fitted;
    if (!fitted) return drawnHeaders;
    return drawnHeaders.filter((column) => fitted.ids.has(column.id))
      .map((column) => fitted.widths.has(column.id) ? { ...column, width: fitted.widths.get(column.id)! } : column);
  }, [columnFit.fitted, drawnHeaders]);
  // The columns left out as drawn-blank whose cells still carry a report text, at the drawn index each would take.
  const reportTextColumns = useMemo(() => {
    const left = dataTableReportTextColumns(props, shownColumns);
    if (left.length === 0) return undefined;
    const drawnIds = new Set(columns.map((column) => column.id));
    return left.map((column) => ({
      column,
      at: props.columns.slice(0, props.columns.indexOf(column)).filter((before) => drawnIds.has(before.id)).length,
    }));
  }, [props.columns, props.items, props.renderCell, props.renderSectionHeader, props.isSelected, shownColumns, columns]);
  const HostDataTable = useUiHost().DataTable as
    | ComponentType<DataTableProps<T, C>>
    | undefined;
  const displayProps = {
    ...props,
    renderCell: displayCell,
    columns,
    anchoredColumns: props.anchoredColumns == null ? undefined
      : props.columns.slice(0, props.anchoredColumns).filter((column) => displayIds.has(column.id)).length,
    // A drag lands on a drawn column, which may be a narrowed copy: it is found among the table's own by id.
    onColumnMove: props.onColumnMove && !expanded ? (columnId: string, toIndex: number) => {
      const target = columns[toIndex];
      const index = target ? props.columns.findIndex((column) => column.id === target.id) : -1;
      if (index >= 0) props.onColumnMove?.(columnId, index);
    } : undefined,
    onVisibleRangeChange: props.columns.some((column) => column.omitWhenEmpty === "visible") || needsVisibleClockProbe
      ? onVisibleRangeChange : props.onVisibleRangeChange,
    onViewportWidthChange: columnFit.onViewportWidthChange,
    scrollToColumn: columnFit.scrollToColumn,
    reportTextColumns,
    semanticNodeId,
  };
  if (HostDataTable) {
    return <HostDataTable {...displayProps} />;
  }
  return <OpenTuiDataTable {...displayProps} />;
}

function resolveTableIndex<T, C extends DataTableColumn>(
  input: unknown,
  props: DataTableProps<T, C>,
): number {
  // `id` reads the same key the snapshot publishes as `selectedId`.
  return resolveRemoteRowIndex(input, props.items, (item, index) => props.getItemKey(item, index));
}

/** Every row as a report reads it: the key, whether it is selected and each column's text, the same text the cells draw. */
export function reportedRows<T, C extends DataTableColumn>(props: DataTableProps<T, C>) {
  const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
  const instantValue = (value: unknown, text: string): string | undefined => {
    const instant = value instanceof Date
      ? value.getTime()
      : typeof value === "string" ? parseCellInstant(value) : Number.NaN;
    return Number.isFinite(instant) && hasClockText(text) ? new Date(instant).toISOString() : undefined;
  };
  const drawColumns = props.columns.filter((column) => !column.displayOnly);
  const extraColumns = (props.reportColumns ?? []).filter((column) => !column.displayOnly);
  const first = drawColumns[0];
  return props.items.map((item, index) => {
    const selected = props.isSelected(item, index);
    const section = props.renderSectionHeader?.(item, index);
    const cells = section
      ? [{
        ...(first ? { columnId: first.id } : {}),
        columnLabel: first?.label ?? "Row",
        text: normalize(section.action ? `${section.text} ${section.action.label}` : section.text),
      }]
      : [...drawColumns, ...extraColumns].map((column, columnIndex) => {
        const cell = props.renderCell(item, column, index, { selected });
        const instant = instantValue(cell.value, cell.text);
        return {
          columnId: column.id,
          // A header padded to center it over its column (FA's periods) is read as its words.
          columnLabel: normalize(column.label),
          text: normalize(cell.reportText ?? cell.text),
          ...(instant ? { instant } : {}),
          ...(typeof cell.value === "number" && Number.isFinite(cell.value) ? { value: cell.value } : {}),
          ...(cell.reportValueUnit ? { unit: cell.reportValueUnit, ...cell.value == null ? { value: null } : {} } : {}),
          // Read by the JSON and CSV, never drawn or printed as text.
          ...(columnIndex >= drawColumns.length ? { reportOnly: true } : {}),
        };
      });
    // A section header (FUT's sector) is marked, so a count of the table's rows can leave it out.
    return { key: props.getItemKey(item, index), selected, ...(section ? { section: true } : {}),
      cells: cells.filter((cell) => cell.text.length > 0) };
  });
}

function cachedReportedRows<T, C extends DataTableColumn>(
  props: DataTableProps<T, C>,
  cache: { current: { source: readonly unknown[]; rows: ReturnType<typeof reportedRows> } | null },
) {
  const source = [props.items, props.columns, props.reportColumns, props.renderCell, props.isSelected, props.renderSectionHeader];
  const cached = cache.current;
  if (cached && cached.source.length === source.length && cached.source.every((value, index) => value === source[index])) {
    return cached.rows;
  }
  const rows = reportedRows(props);
  cache.current = { source, rows };
  return rows;
}

function firstSelectedId<T, C extends DataTableColumn>(props: DataTableProps<T, C>): string | null {
  const index = props.items.findIndex((item, itemIndex) => props.isSelected(item, itemIndex));
  const item = props.items[index];
  if (item === undefined) return null;
  return props.getItemKey(item, index);
}
