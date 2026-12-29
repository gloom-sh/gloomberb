import type { ReactNode, RefObject } from "react";
import type { ScrollBoxRenderable } from "../../../ui";
import type { ColumnConfig } from "../../../types/config";
import type { PriceTick } from "../tick";

export type DataTableColumn = Pick<
  ColumnConfig,
  "id" | "label" | "displayLabel" | "width" | "align"
> & {
  /**
   * Drawn for the reader but omitted from CSV, JSON/report rows and saved column orders
   * (for example an automatic portfolio Name column).
   */
  displayOnly?: boolean;
  /** A column this one's cells draw as well (a name beside its code). It has no place of its own, and is still copied with its row and sorted by. */
  foldedColumn?: DataTableColumn;
  /** Reserve two lines per web row when the folded value sits above its code. */
  stacked?: boolean;
  /**
   * A column of times on the reader's clock: the drawn header is this followed by the reader's zone (`TIME SGT`,
   * `TIME ET`), kept current when the zone setting changes. `label` stays the export and report header.
   */
  clockLabel?: string;
  /** Opts the drawn header into a plugin translation. The raw `label` remains the fallback and export/report label. */
  labelTranslation?: { pluginId: string; key: string };
  headerColor?: string;
  headerBackgroundColor?: string;
  /** Desktop/web decoration before the header label (e.g., flag). Ignored in terminal, exports, and screen readers. */
  headerLeading?: ReactNode;
  /** Desktop/web hover tooltip expanding a short header label (e.g., "Impact" for IMP). */
  title?: string;
  flexGrow?: number;
  /** Minimum cell width when fitting a `flexGrow` column; defaults to half its width, floor 12 (`tableColumnFitFloor`). */
  fitFloor?: number;
  /** Marks a non-leading column that identifies the row (e.g., option chain strike) so width-fitting never drops it. */
  identifiesRow?: boolean;
  /** Exempts the whole column from `shot --strict` blank-column checks (e.g., controls or pending-event outcomes). Use `DataTableCell.mayBeBlank` for row-specific blanks. */
  mayBeBlank?: boolean;
  /** Hides the column while all rows (or all visible rows with `"visible"`) are blank/MISSING_VALUE. Preserved in reports and CSV exports. */
  omitWhenEmpty?: boolean | "visible";
  /** Hides the column when 2+ rows render identical text (set only when all rows are loaded or query-fixed). Preserved in reports and CSV exports. */
  omitWhenSame?: boolean;
};

export interface DataTableCell {
  text: string;
  /** Text used by reports/exports/captures when drawn `text` omits pane context (e.g., FDA drug column). */
  reportText?: string;
  /** Muted suffix after `text`, shown only when both fit on one line. Ignored in exports. */
  note?: string;
  /** Trailing substring of `text` kept intact during truncation (e.g., contract month). Exports keep `text` whole. */
  keepEnd?: string;
  /** Raw numeric/ISO/Date value for CSV export (`null` exports empty); defaults to parsing right-aligned `text`. */
  value?: number | string | Date | null;
  /** Export unit appended to the CSV header (`MCAP (USD)`) when `text` omits it. */
  valueUnit?: string;
  /** Unit for numeric rendered-view reports and CSV export instead of parsing `text`. */
  reportValueUnit?: string;
  /** Exempts this cell from `shot --strict` blank checks when the row owes no value (pending release, in-talks deal). */
  mayBeBlank?: boolean;
  content?: ReactNode;
  /** Display width of `content` in terminal cells for column auto-sizing and edge clipping. */
  contentWidth?: number;
  /** Desktop/web decoration before `text` (e.g., flag). Ignored in terminal/exports; preserves text clipping and selection color. */
  leading?: ReactNode;
  color?: string;
  /** Keeps cell `color` on selected rows when `selectedTextOverridesCellColor` is set. */
  keepColorWhenSelected?: boolean;
  backgroundColor?: string;
  /** The listing this cell names (`NVDA`, `7203:TSE`): the desktop and the web show its price and chart when the pointer rests on it. */
  listing?: string;
  /** The figure just moved this way: a brief wash in the direction's colour. */
  tick?: PriceTick;
  attributes?: number;
  onMouseDown?: (event: any) => void;
}

export interface DataTableSectionHeader {
  text: string;
  color?: string;
  backgroundColor?: string;
  attributes?: number;
  /** Makes the header itself clickable, e.g. to collapse its group. */
  onMouseDown?: (event: any) => void;
  /** Collapsible group state; draws a disclosure marker and routes Enter on navigable headers to `onMouseDown`. */
  expanded?: boolean;
  /** Right-aligned group action control; pair with a pane footer shortcut since headers are not cursor stops. */
  action?: {
    /** Translated label showing the group's current setting. */
    label: string;
    /** Desktop hover tooltip. */
    title?: string;
    onPress: () => void;
  };
}

/** Rows the reader puts in an order of their own (`DataTableProps.rowReorder`), by a drag or the move-row keys. */
export interface DataTableRowReorder<T> {
  /** The section a row moves within, whose rows are next to each other; null for a row that stays put (a group's header, a total). */
  sectionOf: (item: T, index: number) => string | null;
  /** The row `key` goes right before or after the row `anchor`, both as `getItemKey` names them. */
  onMove: (key: string, anchor: string, side: "before" | "after") => void;
  /** Set while the rows follow a column's sort: a move calls this instead, and no row is lifted or moved. */
  onBlocked?: () => void;
}

/** Column drag-reorder configuration (`DataTableProps.columnReorder`). */
export interface DataTableColumnReorder {
  /** Leading anchored columns kept first; defaults to `rowAnchorColumnCount`. */
  anchored?: number;
  /** Persistence key when a pane renders multiple tables sharing the same anchor column id. */
  key?: string;
  /** Controlled column order synced with pane settings (replaces internal `pane.columnOrder` storage). */
  control?: {
    order: readonly string[];
    /** Baseline order for Reset Columns; matching `defaultOrder` emits `undefined` to `onChange`. */
    defaultOrder?: readonly string[];
    /** Persists the new order, or `undefined` to reset to defaults. */
    onChange: (order: string[] | undefined) => void;
  };
}

/** Column width-fit state exposed by `DataTable` via `columnFitRef` for keyboard horizontal navigation. */
export interface DataTableColumnFit {
  hidden: number;
  fitted: boolean;
  all: boolean;
  showAll: () => void;
  fit: () => void;
}

/** Row alignment for `scrollToIndex`. */
export type DataTableScrollAlign = "nearest" | "center" | "start";

interface DataTableRowState {
  selected: boolean;
  /** Terminal: pane is unfocused, so the selected row uses `inactiveSelectedBg` and `inactiveSelectedText`. */
  inactive?: boolean;
}

export interface DataTableVisibleRange {
  start: number;
  end: number;
  /** Fully visible row range excluding partially clipped edge rows and overscan buffer. */
  wholeStart?: number;
  wholeEnd?: number;
}

/**
 * A row can follow independent external data without invalidating its table.
 * `version` is stable between notifications and changes when the row does.
 * `read` is pure and keeps the row key, order and geometry; change `items`
 * when those or omitWhenEmpty columns change.
 */
export interface DataTableRowSource<T> {
  subscribe(item: T, listener: () => void): () => void;
  version(item: T): number;
  read(item: T): T;
}

export interface DataTableProps<
  T,
  C extends DataTableColumn = DataTableColumn,
> {
  columns: C[];
  items: T[];
  sortColumnId: string | null;
  sortDirection: "asc" | "desc";
  /** Sorts by a column. Without it the header is plain labels and ignores clicks. */
  onHeaderClick?: (columnId: string) => void;
  /** Enables header drag-reordering persisted under `pane.columnOrder`; `false` locks fixed axes (periods, strikes). */
  columnReorder?: false | DataTableColumnReorder;
  /** Internal: injected by `DataTable` from `columnReorder` for the renderer. */
  onColumnMove?: (columnId: string, toIndex: number) => void;
  /** Internal: leading columns excluded from drag/drop. */
  anchoredColumns?: number;
  /** Rows move by a drag, and in `DataTableView` by the move-row keys. Without it a press on a row only selects or opens it. */
  rowReorder?: DataTableRowReorder<T>;
  /**
   * Columns to hide first when narrow (least needed first; string[] entries drop/keep as an atomic
   * group, and overlapping groups merge).
   */
  columnDropOrder?: readonly (string | readonly string[])[];
  /** Internal: reports measured body width in cells. */
  onViewportWidthChange?: (cells: number) => void;
  /** @deprecated Width-hidden columns are revealed by the pane menu. */
  onShowAllColumns?: () => void;
  /** Scrolls a column horizontally into view whenever `version` changes. */
  scrollToColumn?: { id: string; version: number };
  /** Internal: omitted columns whose cells still carry `reportText`, emitted via `data-gloom-row-report-cells` for captures. */
  reportTextColumns?: ReadonlyArray<{ column: C; at: number }>;
  /** Internal: semantic tree node id (`data-gloom-ui-node`) binding rendered columns to this specific table. */
  semanticNodeId?: string | null;
  /** Internal: exposes width-fit state to `DataTableView` horizontal navigation keys. */
  columnFitRef?: RefObject<DataTableColumnFit | null>;
  headerScrollRef: RefObject<ScrollBoxRenderable | null>;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  syncHeaderScroll: () => void;
  /** Controlled browser scrolling reports its origin; all scrolls still notify pagination. */
  onBodyScrollActivity: (source?: "programmatic" | "user") => void;
  headerScrollId?: string;
  bodyScrollId?: string;
  getItemKey: (item: T, index: number) => string;
  isSelected: (item: T, index: number) => boolean;
  onSelect: (item: T, index: number) => void;
  onActivate?: (item: T, index: number) => void;
  onTableMouseDown?: (event: any) => void;
  /** Changes when the meaning of row indexes changes without changing table geometry. */
  visibleRangeKey?: string | number;
  onVisibleRangeChange?: (range: DataTableVisibleRange) => void;
  /** Rows past each edge of the viewport that the reported range also covers. */
  visibleRangeBuffer?: number;
  onRowMouseDown?: (item: T, index: number, event: any) => boolean | void;
  onRowContextMenu?: (item: T, index: number, event: any) => void;
  /** The row under the pointer, or null once it leaves; section headers never report. */
  onRowHover?: (item: T | null, index: number) => void;
  rowContextMenuSurface?: boolean;
  renderCell: (
    item: T,
    column: C,
    index: number,
    rowState: DataTableRowState,
  ) => DataTableCell;
  /** Overrides cell `color` with selection text color on selected rows (except positive/negative tones and `keepColorWhenSelected`). */
  selectedTextOverridesCellColor?: boolean;
  /** Per-row cache key so fast updates (e.g., quotes) re-render only the changed row while keeping `renderCell` stable. */
  getRowVersion?: (item: T, index: number) => unknown;
  /** Independent updates for visible rows; `read` also supplies exports and reports. */
  rowSource?: DataTableRowSource<T>;
  renderSectionHeader?: (
    item: T,
    index: number,
  ) => DataTableSectionHeader | null;
  getRowBackgroundColor?: (
    item: T,
    index: number,
    rowState: DataTableRowState,
  ) => string | undefined;
  /** Renders the entire row (including value colors and badges) in `textMuted` while keeping it selectable. */
  isRowMuted?: (item: T, index: number) => boolean;
  /**
   * Optional one-line context above the table header, given the columns the renderer actually draws
   * (after width fitting). Returns null when there is nothing to say.
   */
  tableTop?: (columns: readonly C[]) => ReactNode;
  emptyContent?: ReactNode;
  bodyAfter?: ReactNode;
  emptyStateTitle: string;
  emptyStateHint?: string;
  /** Action buttons rendered under `emptyStateTitle` (e.g., Clear search). */
  emptyStateActions?: ReactNode;
  /** A faint sketch of the filled table (TableExample) under the empty state on the desktop and the web. */
  emptyStateExample?: ReactNode;
  virtualize?: boolean;
  /** Sizes the table to fit all rows inline without internal scrolling (e.g., shortcut tables). */
  fitRows?: boolean;
  overscan?: number;
  columnGap?: number;
  horizontalPadding?: number;
  fillAvailableWidth?: boolean;
  showHorizontalScrollbar?: boolean;
  /** Pins the first column during horizontal scroll when it leaves >=50% viewport width (`tableFreezesFirstColumn`); `false` disables pinning. */
  freezeFirstColumn?: boolean;
  /**
   * Reads from its last column: a table of periods with the newest on the right (`AppConfig.newestPeriod`).
   * `DataTableView` scrolls it to its end when it first draws, when `resetScrollKey` changes and when its
   * columns change; the terminal then names columns out of view past the left edge as it does those past the right.
   * Too narrow for its columns, the desktop fit leaves out its first ones first, and Shift+Left brings them back.
   */
  openAtEnd?: boolean;
  /** Append export-only source records after the displayed table. */
  getExportMetadata?: () => readonly (readonly unknown[])[];
  exportEnabled?: boolean;
  /** Base filename for CSV export instead of the pane title. */
  exportName?: string;
  /** Extra identity columns appended to CSV exports (`QUOTE_EXPORT_IDENTITY_HEADERS`); return `null` for non-record rows. */
  exportIdentity?: {
    headers: readonly string[];
    cells: (item: T) => readonly unknown[] | null;
  };
  /** Custom CSV generator replacing table rows (e.g., backtest equity curve); `inReaderOrder` applies the user's column drag order. */
  exportCsv?: (inReaderOrder: (columns: readonly C[]) => C[]) => string;
  /** Eligible columns in reader order before width-fitting. */
  unfittedColumns?: readonly C[];
  /** Full row list for CSV export when `items` omits collapsed or filtered rows. */
  exportItems?: T[];
  /** Includes all rows in rendered-view `gloom fn` reports instead of only visible rows (use only for bounded tables). */
  reportEveryRow?: boolean;
  /** Hidden columns rendered via `renderCell` for CSV export and `reportEveryRow` JSON/CSV reports (omitted from text reports). */
  reportColumns?: readonly C[];
  /**
   * The row to bring into view. A centered or top row keeps its place when the body changes height, until the reader
   * scrolls; a new `scrollToIndexVersion` asks again.
   */
  scrollToIndex?: number | null;
  /** Secondary anchor row above `scrollToIndex` brought into view together if space permits (ignored when centered). */
  scrollToIndexFrom?: number | null;
  scrollToIndexAlign?: DataTableScrollAlign;
  scrollToIndexVersion?: number;
}
