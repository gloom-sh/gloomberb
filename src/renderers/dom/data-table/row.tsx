/** @jsxImportSource react */
import { memo, type CSSProperties, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { TextAttributes } from "../../../ui/host";
import { DisclosureMarker } from "../../../components/ui/disclosure-marker";
import type {
  DataTableCell,
  DataTableColumn,
  DataTableProps,
  DataTableSectionHeader,
} from "../../../components/ui/data-table";
import { tableCellReach, tableColumnLeadGap } from "../../../components/ui/table-layout";
import { reportCellTime } from "../../../components/ui/data-table/render-cell";
import { tableCellSpill } from "../../../components/ui/data-table/spill";
import { tickStyle } from "../../../components/ui/tick";
import { displayWidth } from "../../../utils/format";
import { WebIcon } from "../desktop/icons";
import { useFrozenColumnInsets } from "./frozen-column";
import { WEB_CELL_HEIGHT, WEB_CELL_WIDTH } from "../../../theme/font-scale";
import { selectedRowCellColor } from "../../../theme/tone-contrast";
import { useThemeColors } from "../../../theme/theme-context";
import {
  CSS_BG,
  CSS_PANEL,
  CSS_SELECTED,
  CSS_SELECTED_TEXT,
  CSS_TEXT,
  CSS_TEXT_BRIGHT,
  CSS_TEXT_DIM,
  TABLE_INLINE_PADDING_PX,
  tableHeaderPx,
  cellTextStyle,
  clippedCellTextStyle,
  eventWithCellCoordinates,
} from "./dom";

/** Space between a label and its sort marker or the artwork drawn before it. */
const LABEL_GAP_PX = 4;
const SORT_MARKER_SIZE_PX = 9;

/** Artwork a column or cell draws before its text. */
function Leading({ children }: { children: ReactNode }) {
  return (
    <span
      aria-hidden="true"
      data-gloom-role="data-table-leading"
      style={{ display: "flex", flex: "none", alignItems: "center" }}
    >
      {children}
    </span>
  );
}

function contentJustifyForAlign(align: string | undefined): CSSProperties["justifyContent"] {
  if (align === "right") return "flex-end";
  if (align === "center") return "center";
  return "flex-start";
}

function columnGapCss(columnGap: number): CSSProperties["columnGap"] {
  return columnGap === 0 ? 0 : `calc(${columnGap} * var(--cell-w))`;
}

/**
 * The extra blank before a left-aligned column that follows a right-aligned
 * one. Its grid track already includes it; the cell steps past it as a margin,
 * so the frozen-column inset measured from the cell box stays right.
 */
function leadGapCss<C extends DataTableColumn>(columns: readonly C[], index: number, columnGap: number): CSSProperties["marginLeft"] {
  const lead = tableColumnLeadGap(columns, index, columnGap);
  return lead === 0 ? undefined : `calc(${lead} * var(--cell-w))`;
}

/**
 * How far a cell's fill runs on under the next cell's. Where columns meet inside a device pixel (a display at 125% or
 * 150%), two fills that only touch let a hairline of the row through.
 */
const FILL_OVERLAP_PX = 1;

function inlinePaddingPx(horizontalPadding: number): number {
  return TABLE_INLINE_PADDING_PX * horizontalPadding;
}

/** A header's fill past its column. */
function headerFillShadow(color: string, leftPx: number, rightPx: number): CSSProperties["boxShadow"] {
  return [leftPx > 0 ? `-${leftPx}px 0 0 ${color}` : null, rightPx > 0 ? `${rightPx}px 0 0 ${color}` : null]
    .filter(Boolean).join(", ") || undefined;
}

export function WebDataTableHeader<C extends DataTableColumn>({
  columns,
  freezeFirstColumn,
  scrollLeft = 0,
  viewportWidth = 0,
  columnGap,
  horizontalPadding,
  focusPane,
  onTableMouseDown,
  gridTemplateColumns,
  onHeaderClick,
  onMovableHeaderPress,
  anchoredColumns = 1,
  draggedColumn = null,
  sortColumnId,
  sortDirection,
}: {
  columns: C[];
  freezeFirstColumn?: boolean;
  scrollLeft?: number;
  viewportWidth?: number;
  columnGap: number;
  horizontalPadding: number;
  focusPane: () => void;
  onTableMouseDown?: (event: any) => void;
  gridTemplateColumns: string;
  onHeaderClick?: (columnId: string) => void;
  /** A left press on a header past the anchored ones, which sorts on release or drags the column (useWebColumnDrag). */
  onMovableHeaderPress?: (columnId: string, index: number, event: ReactMouseEvent<HTMLElement>) => void;
  anchoredColumns?: number;
  /** The column being dragged, drawn lifted. */
  draggedColumn?: number | null;
  sortColumnId: string | null;
  sortDirection: "asc" | "desc";
}) {
  const { ref, insets } = useFrozenColumnInsets(freezeFirstColumn === true, scrollLeft, viewportWidth, columns, columnGap * WEB_CELL_WIDTH);
  return (
    <div
      ref={ref}
      data-gloom-role="data-table-header-row"
      style={{
        position: "sticky",
        top: 0,
        zIndex: 2,
        display: "grid",
        gridTemplateColumns,
        columnGap: columnGapCss(columnGap),
        alignItems: "center",
        width: "100%",
        minWidth: 0,
        height: tableHeaderPx(),
        paddingLeft: inlinePaddingPx(horizontalPadding),
        paddingRight: inlinePaddingPx(horizontalPadding),
        boxSizing: "border-box",
        backgroundColor: CSS_PANEL,
      }}
    >
      {columns.map((column, columnIndex) => {
        const isSorted = sortColumnId === column.id;
        const color = isSorted ? CSS_TEXT : column.headerColor ?? CSS_TEXT_DIM;
        const pressMovable = columnIndex >= anchoredColumns ? onMovableHeaderPress : undefined;
        const movable = pressMovable !== undefined;
        const frozen = freezeFirstColumn === true && columnIndex === 0;
        const tinted = column.headerBackgroundColor !== undefined;
        const fill = column.headerBackgroundColor ?? CSS_PANEL;
        const paddingPx = inlinePaddingPx(horizontalPadding);
        const sortOnPress = onHeaderClick ? (event: ReactMouseEvent<HTMLElement>) => {
          focusPane();
          onTableMouseDown?.(event);
          event.preventDefault();
          onHeaderClick(column.id);
        } : undefined;
        return (
          <div
            key={column.id}
            data-gloom-role="data-table-header-cell"
            data-gloom-interactive={onHeaderClick || movable ? "true" : undefined}
            data-gloom-movable={movable ? "true" : undefined}
            data-gloom-dragging={draggedColumn === columnIndex ? "true" : undefined}
            data-gloom-tinted={column.headerColor ? "true" : undefined}
            style={{
              minWidth: 0,
              position: freezeFirstColumn && columnIndex === 0 ? "sticky" : undefined,
              left: freezeFirstColumn && columnIndex === 0 ? inlinePaddingPx(horizontalPadding) : undefined,
              zIndex: freezeFirstColumn && columnIndex === 0 ? 1 : undefined,
              marginLeft: leadGapCss(columns, columnIndex, columnGap),
              paddingLeft: columnIndex > 0 ? insets[columnIndex] : undefined,
              boxSizing: "border-box",
              height: tableHeaderPx(),
              overflow: "hidden",
              // The sort marker sits on the side away from the column's
              // alignment, inside the two cells every column reserves for it,
              // so a label never moves when sorting reaches it and a
              // right-aligned label stays flush over its numbers.
              display: "flex",
              alignItems: "center",
              justifyContent: contentJustifyForAlign(column.align),
              gap: column.label ? LABEL_GAP_PX : 0,
              backgroundColor: fill,
              boxShadow: frozen ? headerFillShadow(fill, paddingPx, columnGap * WEB_CELL_WIDTH)
                : tinted ? headerFillShadow(fill, columnIndex === 0 ? paddingPx : 0, columnIndex === columns.length - 1
                  ? paddingPx : tableCellReach(columns, columnIndex, columnGap) * WEB_CELL_WIDTH + FILL_OVERLAP_PX) : undefined,
            }}
            onMouseDown={pressMovable ? (event) => {
              if (event.button !== 0) {
                sortOnPress?.(event);
                return;
              }
              focusPane();
              onTableMouseDown?.(event);
              event.preventDefault();
              pressMovable(column.id, columnIndex, event);
            } : sortOnPress}
          >
            {column.headerLeading !== undefined ? <Leading>{column.headerLeading}</Leading> : null}
            <span
              title={column.title ?? (column.label || undefined)}
              style={{
                ...clippedCellTextStyle(column, color, TextAttributes.BOLD),
                width: "auto",
                flex: "0 1 auto",
                // Fill the chrome-height header row so labels sit on its
                // centre line like the pane header and query bar above.
                lineHeight: `${tableHeaderPx()}px`,
                whiteSpace: "pre",
              }}
            >
              {column.label}
            </span>
            {isSorted ? (
              <span
                data-gloom-role="data-table-sort-marker"
                style={{ display: "flex", flex: "none", color, order: column.align === "right" ? -1 : undefined }}
              >
                <WebIcon name={sortDirection === "asc" ? "sort-up" : "sort-down"} size={SORT_MARKER_SIZE_PX} />
              </span>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function WebDataTableRowInner<
  T,
  C extends DataTableColumn,
>({
  columns,
  freezeFirstColumn,
  scrollLeft = 0,
  viewportWidth = 0,
  cutColumns = null,
  columnGap,
  horizontalPadding,
  focusPane,
  onTableMouseDown,
  onActivateRow,
  onRowContextMenu,
  onRowHover,
  onRowMouseDown,
  onSelectRow,
  index,
  item,
  itemKey,
  gridTemplateColumns,
  getRowBackgroundColor,
  renderCell,
  reportTextColumns,
  renderSectionHeader,
  rowSize,
  rowStart,
  rowContextMenuSurface,
  selected,
  dragged = false,
  selectedTextOverridesCellColor,
}: {
  /** Only compared by the row memo; see `getRowVersion`. */
  rowVersion?: unknown;
  columns: C[];
  freezeFirstColumn?: boolean;
  scrollLeft?: number;
  viewportWidth?: number;
  /** The columns the body's edges cut, by index; null while every column shows whole. */
  cutColumns?: readonly boolean[] | null;
  columnGap: number;
  horizontalPadding: number;
  focusPane: () => void;
  onTableMouseDown?: (event: any) => void;
  onActivateRow?: (item: T, index: number) => void;
  onRowContextMenu?: DataTableProps<T, C>["onRowContextMenu"];
  onRowHover?: DataTableProps<T, C>["onRowHover"];
  onRowMouseDown?: DataTableProps<T, C>["onRowMouseDown"];
  onSelectRow: (item: T, index: number, event: ReactMouseEvent<HTMLElement>) => void;
  index: number;
  item: T;
  itemKey: string;
  gridTemplateColumns: string;
  getRowBackgroundColor?: DataTableProps<T, C>["getRowBackgroundColor"];
  renderCell: DataTableProps<T, C>["renderCell"];
  reportTextColumns?: DataTableProps<T, C>["reportTextColumns"];
  renderSectionHeader?: DataTableProps<T, C>["renderSectionHeader"];
  rowSize: number;
  rowStart: number;
  rowContextMenuSurface: boolean;
  selected: boolean;
  /** Being dragged to another place (useWebRowDrag), drawn lifted. */
  dragged?: boolean;
  selectedTextOverridesCellColor: boolean;
}) {
  // Each cell's box runs on past its column to where the next cell starts, and the first and last out to the row's
  // edges, its text kept to the column: filled cells side by side are one band, with no strip of the row between them.
  // A frozen column with others under it keeps to its own gap: their text shows right after that.
  const paddingPx = inlinePaddingPx(horizontalPadding);
  const reachOf = (columnIndex: number) => (
    freezeFirstColumn && columnIndex === 0 && scrollLeft > 0 ? columnGap : tableCellReach(columns, columnIndex, columnGap)
  );
  // A frozen first cell draws over the second, which runs on under it instead.
  const overlapOf = (columnIndex: number) => freezeFirstColumn && columnIndex === 0 ? 0 : FILL_OVERLAP_PX;
  const { ref, insets } = useFrozenColumnInsets(freezeFirstColumn === true, scrollLeft, viewportWidth, columns, columnGap * WEB_CELL_WIDTH,
    (columnIndex) => columnIndex === columns.length - 1 ? paddingPx : reachOf(columnIndex) * WEB_CELL_WIDTH + overlapOf(columnIndex));
  const colors = useThemeColors();
  const sectionHeader: DataTableSectionHeader | null =
    renderSectionHeader?.(item, index) ?? null;
  const baseRowStyle: CSSProperties = {
    position: "absolute",
    top: 0,
    left: 0,
    transform: `translateY(${rowStart}px)`,
    display: "grid",
    gridTemplateColumns,
    columnGap: columnGapCss(columnGap),
    alignItems: "center",
    width: "100%",
    minWidth: 0,
    height: rowSize,
    paddingLeft: inlinePaddingPx(horizontalPadding),
    paddingRight: inlinePaddingPx(horizontalPadding),
    boxSizing: "border-box",
    lineHeight: "var(--cell-h)",
  };

  if (sectionHeader) {
    // A header the cursor can land on (a collapsible group) shows it like a row.
    const headerColor = sectionHeader.color ?? (selected ? CSS_SELECTED_TEXT : CSS_TEXT_BRIGHT);
    const action = sectionHeader.action;
    return (
      <div
        key={itemKey}
        data-gloom-role="data-table-section-header"
        data-gloom-row-key={itemKey}
        data-selected={selected ? "true" : undefined}
        style={{
          ...baseRowStyle,
          backgroundColor: selected ? CSS_SELECTED : sectionHeader.backgroundColor ?? CSS_BG,
          cursor: sectionHeader.onMouseDown ? "pointer" : undefined,
        }}
        onMouseDown={(event) => {
          focusPane();
          onTableMouseDown?.(event);
          sectionHeader.onMouseDown?.(event);
          event.preventDefault();
        }}
      >
        <div
          title={sectionHeader.text}
          style={{
            ...cellTextStyle(
              headerColor,
              sectionHeader.attributes ?? TextAttributes.BOLD,
            ),
            gridColumn: "1 / -1",
            // Beside a pinned first column the heading stays in view too, not cut to its last letters.
            ...(freezeFirstColumn ? { position: "sticky", left: inlinePaddingPx(horizontalPadding), justifySelf: "start" } : {}),
            overflow: "hidden",
            textOverflow: "ellipsis",
            display: "flex",
            alignItems: "center",
            gap: 4,
            // Kept to the columns in view, so a table wider than its pane does not push the action out of sight.
            ...(action ? { maxWidth: `calc(100cqw - ${inlinePaddingPx(horizontalPadding) * 2}px)` } : {}),
          }}
        >
          {sectionHeader.expanded !== undefined && (
            <DisclosureMarker expanded={sectionHeader.expanded} color={headerColor} />
          )}
          {action ? (
            <>
              <span style={{ flex: "0 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{sectionHeader.text}</span>
              <button
                type="button"
                data-gloom-role="data-table-section-action"
                title={action.title ?? action.label}
                aria-haspopup="dialog"
                style={{ color: selected ? CSS_SELECTED_TEXT : CSS_TEXT }}
                onMouseDown={(event) => {
                  // The action, not the header's own press (a group's collapse).
                  event.stopPropagation();
                  focusPane();
                }}
                onClick={(event) => {
                  event.stopPropagation();
                  action.onPress();
                }}
              >
                {action.label}
                <WebIcon name="chevron-down" size={9} />
              </button>
            </>
          ) : sectionHeader.text}
        </div>
      </div>
    );
  }

  const rowState = { selected };
  const rowBackgroundColor = getRowBackgroundColor?.(item, index, rowState);
  const rowBg = selected
    ? CSS_SELECTED
    : rowBackgroundColor ?? CSS_BG;
  const cells: DataTableCell[] = columns.map((column) => renderCell(item, column, index, rowState));
  // A column left out as drawn-blank still says what this row reports there (DataTableProps.reportTextColumns).
  const reportCells = (reportTextColumns ?? []).flatMap(({ column, at }) => {
    const text = renderCell(item, column, index, rowState).reportText?.trim();
    return text ? [{ at, columnId: column.id, columnLabel: column.label, text }] : [];
  });
  // A cut name reads on into the blank of the figure after it in its row (tableCellSpill), between two columns that
  // both show whole: the frozen column, one sliding under it and one the body's edge cuts keep their cells. Its cell
  // spans the figure's column too, its text stopping a blank before the figure, which draws over it on no fill of its own.
  const spills = columns.map((column, columnIndex) => (
    (freezeFirstColumn && columnIndex === 0) || insets[columnIndex] || insets[columnIndex + 1]
      || cutColumns?.[columnIndex] || cutColumns?.[columnIndex + 1]
      ? false : tableCellSpill(column, cells[columnIndex]!, columns[columnIndex + 1], cells[columnIndex + 1], columnGap) > 0
  ));
  const spilled = spills.includes(true);

  return (
    <div
      key={itemKey}
      ref={ref}
      data-gloom-role="data-table-row"
      data-gloom-row-key={itemKey}
      data-gloom-row-report-cells={reportCells.length > 0 ? JSON.stringify(reportCells) : undefined}
      data-gloom-context-menu-surface={rowContextMenuSurface ? "true" : undefined}
      data-selected={selected ? "true" : undefined}
      data-gloom-dragging={dragged ? "true" : undefined}
      style={{
        ...baseRowStyle,
        backgroundColor: rowBg,
      }}
      onMouseDown={(event) => {
        focusPane();
        onTableMouseDown?.(event);
        // The right button asks for a menu (`onContextMenu` selects the row): it presses nothing.
        if (event.button === 2) return;
        if (onRowMouseDown?.(item, index, eventWithCellCoordinates(event)) === true) {
          return;
        }
        event.preventDefault();
        onSelectRow(item, index, event);
      }}
      onContextMenu={(event) => {
        focusPane();
        onRowContextMenu?.(item, index, eventWithCellCoordinates(event));
      }}
      onMouseEnter={onRowHover && (() => onRowHover(item, index))}
      onMouseLeave={onRowHover && (() => onRowHover(null, -1))}
      onDoubleClick={(event) => {
        focusPane();
        event.preventDefault();
        event.stopPropagation();
        onActivateRow?.(item, index);
      }}
    >
      {columns.map((column, columnIndex) => {
        const cell = cells[columnIndex]!;
        const time = reportCellTime(cell);
        const spillsOn = spills[columnIndex] === true;
        const spilledInto = columnIndex > 0 && spills[columnIndex - 1] === true;
        const first = columnIndex === 0;
        const last = columnIndex === columns.length - 1;
        const reach = reachOf(columnIndex);
        const overlap = overlapOf(columnIndex);
        const underFrozen = freezeFirstColumn === true && columnIndex === 1;
        const lead = leadGapCss(columns, columnIndex, columnGap);
        return (
          <div
            key={column.id}
            data-gloom-role="data-table-cell"
            data-gloom-ticker={cell.listing}
            // The instant behind a shortened time ("Wed 11:27"), so a rendered-view report can print it whole.
            data-gloom-cell-instant={time?.instant}
            data-gloom-cell-date={time?.rawDate}
            // The full-precision number behind a rounded cell (a trade of -9.4596 for -9.45963753), for the same reports.
            data-gloom-cell-value={typeof cell.value === "number" && Number.isFinite(cell.value) ? String(cell.value) : undefined}
            // A row that owes no value here (DataTableCell.mayBeBlank): a strict capture leaves the cell out, dash or words.
            data-gloom-cell-may-be-blank={cell.mayBeBlank ? "true" : undefined}
            // What a rendered-view report reads where the drawn text leans on the pane around it (DataTableCell.reportText).
            data-gloom-cell-report-text={cell.reportText !== undefined && cell.reportText !== cell.text ? cell.reportText : undefined}
            style={{
              minWidth: 0,
              // A row with a spill places each cell in its own column, the spilling one across the next too.
              ...spilled ? { gridRow: 1, gridColumn: spillsOn ? `${columnIndex + 1} / span 2` : `${columnIndex + 1}` } : {},
              position: freezeFirstColumn && first ? "sticky" : undefined,
              left: freezeFirstColumn && first ? 0 : undefined,
              zIndex: freezeFirstColumn && first ? 1 : undefined,
              marginLeft: first ? -paddingPx : underFrozen ? `calc(${lead ?? "0px"} - ${FILL_OVERLAP_PX}px)` : lead,
              marginRight: spillsOn ? undefined : last ? -paddingPx : `calc(${-reach} * var(--cell-w) - ${overlap}px)`,
              paddingLeft: first ? paddingPx : insets[columnIndex] || (underFrozen ? FILL_OVERLAP_PX : undefined),
              paddingRight: spillsOn ? spillStopCss(cells[columnIndex + 1]!) : last ? paddingPx : `calc(${reach} * var(--cell-w) + ${overlap}px)`,
              boxSizing: "border-box",
              height: rowSize,
              ...(rowSize > WEB_CELL_HEIGHT && { display: "grid", alignItems: "center", gridTemplateColumns: "minmax(0, 1fr)" }),
              overflow: "hidden",
              cursor: cell.onMouseDown ? "pointer" : undefined,
              backgroundColor: spilledInto ? "transparent" : cell.backgroundColor ?? rowBg,
              ...(cell.tick ? tickStyle(cell.tick, cell.backgroundColor ?? (selected ? colors.selected : rowBackgroundColor ?? colors.bg), colors) : {}),
            }}
            onMouseDown={(event) => {
              focusPane();
              onTableMouseDown?.(event);
              if (event.button === 2) {
                event.stopPropagation();
                return;
              }
              if (cell.onMouseDown) {
                cell.onMouseDown(eventWithCellCoordinates(event));
                return;
              }
              if (onRowMouseDown?.(item, index, eventWithCellCoordinates(event)) === true) {
                event.stopPropagation();
                return;
              }
              event.preventDefault();
              event.stopPropagation();
              onSelectRow(item, index, event);
            }}
            onDoubleClick={(event) => {
              if (cell.onMouseDown) {
                event.preventDefault();
                event.stopPropagation();
                return;
              }
              focusPane();
              event.preventDefault();
              event.stopPropagation();
              onActivateRow?.(item, index);
            }}
          >
            {cell.content !== undefined ? (
              <div
                title={cell.text}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: contentJustifyForAlign(column.align),
                  width: "100%",
                  height: "100%",
                  minWidth: 0,
                  overflow: "hidden",
                }}
              >
                {cell.content}
              </div>
            ) : (
              <CellText
                cell={cell}
                column={column}
                // The figure's text alone takes the pointer, so its title is not shown over the name before it.
                spilledInto={spilledInto}
                color={selected
                  ? selectedRowCellColor(cell.color, selectedTextOverridesCellColor, cell.keepColorWhenSelected, colors) ?? CSS_SELECTED_TEXT
                  : cell.color ?? CSS_TEXT}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * Where a spilling name's text stops in the cell it spans: a blank before the
 * figure the next column draws at its right end.
 */
function spillStopCss(next: DataTableCell): CSSProperties["paddingRight"] {
  return `calc(${displayWidth(next.text.trim()) + 1} * var(--cell-w))`;
}

function CellText({ cell, column, color, spilledInto = false }: {
  cell: DataTableCell;
  column: DataTableColumn;
  color: string;
  spilledInto?: boolean;
}) {
  const style = clippedCellTextStyle(column, color, cell.attributes ?? TextAttributes.NONE);
  // The blanks that lead a name are its place in a tree: a figure's are only padding.
  if (column.align !== "right" && cell.text.startsWith(" ")) style.whiteSpace = "pre";
  if (spilledInto) return <CellLabel cell={cell} column={column} style={{ ...style, width: "fit-content", marginLeft: "auto" }} />;
  if (cell.note) {
    const text = (
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignContent: "flex-start",
          justifyContent: contentJustifyForAlign(column.align),
          columnGap: "var(--gloom-space-sm)",
          width: "100%",
          height: "100%",
          minWidth: 0,
          overflow: "hidden",
        }}
      >
        <CellLabel cell={cell} column={column} style={{ ...style, width: "auto", flex: "0 1 auto", minWidth: 0 }} />
        <span data-gloom-role="data-table-cell-note" style={{ ...cellTextStyle(CSS_TEXT_DIM, TextAttributes.NONE), flex: "none" }}>{cell.note}</span>
      </div>
    );
    return cell.leading === undefined ? text : (
      <div style={{ display: "flex", alignItems: "center", gap: LABEL_GAP_PX, width: "100%", height: "100%", minWidth: 0, overflow: "hidden" }}>
        <Leading>{cell.leading}</Leading>
        {text}
      </div>
    );
  }
  if (cell.leading === undefined) return <CellLabel cell={cell} column={column} style={style} fill />;
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: contentJustifyForAlign(column.align),
        gap: LABEL_GAP_PX,
        width: "100%",
        height: "100%",
        minWidth: 0,
        overflow: "hidden",
      }}
    >
      <Leading>{cell.leading}</Leading>
      <CellLabel cell={cell} column={column} style={{ ...style, width: "auto", flex: "0 1 auto" }} />
    </div>
  );
}

/**
 * The cell's text, ending in an ellipsis where the column cuts it. A cell with
 * `keepEnd` is cut before that end, which always shows: "Brent Crude Oil Last
 * Day… Jan 2027". The two parts read as the whole text, and a text that fits
 * draws where it did as one. A label that fills its cell is a whole number of
 * characters wide plus a quarter pixel, so the part that gives way ends in its
 * ellipsis right before the end: a box rounded to layout units can otherwise
 * fall short of its characters by a fraction of a pixel and lose one more.
 */
function CellLabel({ cell, column, style, fill = false }: {
  cell: DataTableCell;
  column: DataTableColumn;
  style: CSSProperties;
  fill?: boolean;
}) {
  const keepEnd = cell.keepEnd;
  if (!keepEnd || !cell.text.endsWith(keepEnd) || cell.text.length === keepEnd.length) {
    return <span title={cell.text} style={style}>{cell.text}</span>;
  }
  return (
    <span
      title={cell.text}
      style={{
        ...style,
        display: "flex",
        justifyContent: contentJustifyForAlign(column.align),
        minWidth: 0,
        ...(fill ? { width: KEPT_END_LABEL_WIDTH } : { maxWidth: WHOLE_CHARACTERS }),
        textOverflow: "clip",
      }}
    >
      <span style={{ flex: "0 1 auto", minWidth: 0, overflow: "hidden", whiteSpace: "nowrap", textOverflow: "ellipsis" }}>
        {cell.text.slice(0, -keepEnd.length)}
      </span>
      <span style={{ flex: "none", whiteSpace: "pre" }}>{keepEnd}</span>
    </span>
  );
}

const WHOLE_CHARACTERS = "round(down, 100%, 1ch)";
const KEPT_END_LABEL_WIDTH = `calc(${WHOLE_CHARACTERS} + 0.25px)`;

export const WebDataTableRow = memo(WebDataTableRowInner) as typeof WebDataTableRowInner;
