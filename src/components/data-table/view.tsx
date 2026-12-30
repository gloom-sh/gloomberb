import { matchesNavigationKey, rowMoveStep, useKeybindings, type ResolvedKeybindings } from "../../app/keybindings";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { useNativeRenderer, useRendererHost, useUiCapabilities, type ScrollBoxRenderable } from "../../ui";
import { tableRowText } from "../../ui/table-copy";
import { t } from "../../i18n";
import { getSharedRegistry } from "../../plugins/registry";
import { figureColumnCells } from "../ui/data-table/render-cell";
import { useBeforeShortcut, useShortcut } from "../../react/input";
import { isPlainKey, isPlainKeyboardEvent } from "../../utils/keyboard";
import { errorMessage } from "../../utils/errors";
import { isProRefusalText } from "../../api-client/errors";
import { RefusedTableContext } from "../ui/refused-read";
import { DataTable, PaneStatusBody, RowNote, type DataTableColumn, type DataTableColumnFit, type DataTableProps, type NoticeProps, type PaneStatusBodyProps } from "../ui";
import { useDataTableSortMenu } from "./sort-menu";
import { useDataTableColumnMenuItems } from "./column-menu";
import { drawnTableColumns, tableFreezesFirstColumn, tableRevealLeft, tableScrollEnd, tableScrollStep } from "../ui/table-layout";
import { pageCursorTarget } from "../ui/page-cursor";
import { useDataTableColumnOrder } from "../ui/data-table/use-column-order";
import { withFoldedColumns } from "../ui/data-table/column-order";
import { rowMove, rowSectionAt, withRowMoved } from "../ui/data-table/row-order";
import {
  TableViewFrame,
  useResetTableScroll,
  useTableBodyScrollActivity,
  useTableViewState,
} from "../table-view-shared";

export interface DataTableKeyEvent {
  name?: string;
  sequence?: string;
  ctrl?: boolean;
  meta?: boolean;
  super?: boolean;
  alt?: boolean;
  option?: boolean;
  shift?: boolean;
  readonly defaultPrevented?: boolean;
  readonly propagationStopped?: boolean;
  preventDefault?: () => void;
  stopPropagation?: () => void;
}

function stopTableKey(event: DataTableKeyEvent) {
  event.stopPropagation?.();
  event.preventDefault?.();
}

const DATA_TABLE_SELECTION_COMMIT_DELAY_MS = 150;

const ROW_COPIED_MS = 1500;

/**
 * Cmd+C, or Ctrl+C where a page has it to itself. A terminal's own Ctrl+C stays with the terminal: there it is
 * Ctrl+Shift+C, or Alt+C where a terminal cannot send that (`legacyTerminalSends`).
 */
function isRowCopyKey(event: DataTableKeyEvent, desktop: boolean): boolean {
  if (event.name !== "c") return false;
  if (event.alt || event.option) return !desktop && !event.ctrl && !event.shift;
  return event.super === true || event.meta === true || (event.ctrl === true && (desktop ? !event.shift : event.shift === true));
}

/** Text the reader selected on the page is what a copy takes. */
function pageTextSelected(): boolean {
  return typeof window !== "undefined" && typeof window.getSelection === "function" && !!window.getSelection()?.toString();
}

/** The keys that step the cursor: a burst of them is what the commit delay collapses. */
function isCursorStepKey(event: DataTableKeyEvent, bindings: ResolvedKeybindings): boolean {
  return matchesNavigationKey(bindings, "down", event) || matchesNavigationKey(bindings, "up", event)
    || isPlainKey(event, "home", "end", "pageup", "pagedown");
}

/** Shift+Left/Right or Ctrl+Left/Right, with no other modifier. */
function horizontalScrollDirection(event: DataTableKeyEvent): -1 | 0 | 1 {
  if (event.name !== "left" && event.name !== "right") return 0;
  const shiftOnly = event.shift === true && isPlainKeyboardEvent({ ...event, shift: false });
  const ctrlOnly = event.ctrl === true && isPlainKeyboardEvent({ ...event, ctrl: false });
  if (!shiftOnly && !ctrlOnly) return 0;
  return event.name === "left" ? -1 : 1;
}

export interface DataTableRootKeyContext {
  selectedIndex: number;
  itemCount: number;
}

export type DataTableSelectionChangeReason =
  | "keyboard"
  | "pointer"
  | "activation";

export type DataTableSelection<T> =
  | { kind: "none" }
  | {
      kind: "index";
      selectedIndex: number | null;
      onChange: (
        index: number,
        item: T,
        reason: DataTableSelectionChangeReason,
      ) => void;
    }
  | {
      kind: "id";
      selectedId: string | null;
      getId: (item: T, index: number) => string;
      onChange: (
        id: string,
        item: T,
        index: number,
        reason: DataTableSelectionChangeReason,
      ) => void;
    };

/**
 * What the table's body shows instead of rows while it has none to show: its first page loading after
 * a tab or filter change, a failed load, a state with nothing to list.
 */
export type DataTableBodyStatus = Omit<PaneStatusBodyProps, "children" | "width" | "height" | "align">;

function bodyStatusShown(status: DataTableBodyStatus | undefined): status is DataTableBodyStatus {
  return !!status && (!!status.error || status.loading === true || status.empty === true);
}

interface SelectionCommitTarget {
  index: number;
  id?: string;
}

/** The cursor's row to scroll into view, and the first row above it that comes with it. */
interface SelectionScrollTarget {
  index: number;
  from: number;
}

export interface DataTableViewProps<
  T,
  C extends DataTableColumn = DataTableColumn,
> extends Omit<
    DataTableProps<T, C>,
    | "headerScrollRef"
    | "scrollRef"
    | "syncHeaderScroll"
    | "onBodyScrollActivity"
    | "isSelected"
    | "onSelect"
    | "onActivate"
    | "scrollToIndexFrom"
  > {
  focused?: boolean;
  selection: DataTableSelection<T>;
  onActivate?: (item: T, index: number) => void;
  /** Fires immediately as the lightweight visual cursor moves. */
  onCursorChange?: (
    item: T,
    index: number,
    reason: DataTableSelectionChangeReason,
  ) => void;
  isNavigable?: (item: T, index: number) => boolean;
  /**
   * A row that goes on from the row above it, as a wrapped description's second line does: pressing it
   * selects (or activates, or opens the menu of) the row it belongs to, as pressing that row's first line does.
   */
  continuesRowAbove?: (item: T, index: number) => boolean;
  rootBefore?: ReactNode;
  rootAfter?: ReactNode;
  /**
   * What concerns one row, said under the table while that row is selected (`RowNote`): the whole reason
   * behind the few words the row shows, such as a name a screen could not price or a peer whose figures are stale.
   */
  rowNote?: (item: T, index: number) => string | { text: string; tone: NonNullable<NoticeProps["tone"]> } | null | undefined;
  /** Replaces the table (header and rows) with a loading, error or empty state while `rootBefore` stays. */
  status?: DataTableBodyStatus;
  rootWidth?: number;
  rootHeight?: number;
  rootBackgroundColor?: string;
  headerScrollRef?: RefObject<ScrollBoxRenderable | null>;
  scrollRef?: RefObject<ScrollBoxRenderable | null>;
  syncHeaderScroll?: () => void;
  onBodyScrollActivity?: DataTableProps<T, C>["onBodyScrollActivity"];
  keyboardNavigation?: boolean;
  /** Offers "Sort by…" in the pane menu while the table is focused. */
  sortable?: boolean;
  /** Leaves columns a header click does not sort (a sparkline) out of "Sort by…". */
  isColumnSortable?: (column: C) => boolean;
  /** Sets the sort outright. */
  onSortChange?: (columnId: string, direction: "asc" | "desc") => void;
  /** Offers Clear Sort beside "Sort by…" while a column is sorted. */
  onClearSort?: () => void;
  onRootKeyDown?: (
    event: DataTableKeyEvent,
    context: DataTableRootKeyContext,
  ) => boolean | void;
  resetScrollKey?: unknown;
  initialScrollIndex?: number | null;
  /** A column to bring to the middle of a table too wide for its pane: on first draw and whenever it changes. */
  revealColumnId?: string | null;
}

function ignoreHeaderClick(): void {}

export function DataTableView<
  T,
  C extends DataTableColumn = DataTableColumn,
>({
  focused = false,
  selection,
  onActivate,
  onCursorChange,
  isNavigable,
  continuesRowAbove,
  rootBefore,
  rootAfter,
  rowNote,
  status,
  rootWidth,
  rootHeight,
  rootBackgroundColor,
  headerScrollRef,
  scrollRef,
  syncHeaderScroll,
  onBodyScrollActivity,
  keyboardNavigation = true,
  sortable,
  isColumnSortable,
  onSortChange,
  onClearSort,
  onRootKeyDown,
  resetScrollKey,
  revealColumnId,
  scrollToIndex,
  scrollToIndexAlign,
  scrollToIndexVersion = 0,
  initialScrollIndex,
  onVisibleRangeChange,
  ...tableProps
}: DataTableViewProps<T, C>) {
  const onHeaderClick = tableProps.onHeaderClick;
  // Ordered here, so a sideways step and a revealed column count the columns as they are drawn.
  const columnOrder = useDataTableColumnOrder(
    tableProps.columns,
    tableProps.onColumnMove ? false : tableProps.columnReorder,
    { menu: false },
  );
  const columns = columnOrder.columns;
  const listedColumns = useMemo(() => withFoldedColumns(columns), [columns]);
  const onColumnMove = tableProps.onColumnMove ?? columnOrder.onColumnMove;
  const anchoredColumns = tableProps.onColumnMove ? tableProps.anchoredColumns ?? 1 : columnOrder.anchoredColumns;
  const columnItems = useDataTableColumnMenuItems({
    enabled: focused && keyboardNavigation,
    columns,
    anchoredColumns,
    onColumnMove,
    customized: columnOrder.customized,
    reset: columnOrder.reset,
  });
  useDataTableSortMenu({
    enabled: focused && keyboardNavigation && !!onHeaderClick && (sortable ?? true),
    columns: isColumnSortable ? listedColumns.filter(isColumnSortable) : listedColumns,
    sortColumnId: tableProps.sortColumnId ?? null,
    sortDirection: tableProps.sortDirection ?? "asc",
    onHeaderClick: onHeaderClick ?? ignoreHeaderClick,
    onSortChange,
    onClearSort,
    columnItems,
  });
  const {
    effectiveHeaderScrollRef,
    effectiveScrollRef,
    effectiveSyncHeaderScroll,
  } = useTableViewState({
    headerScrollRef,
    scrollRef,
    syncHeaderScroll,
  });
  const navigation = useKeybindings();
  const nativeRenderer = useNativeRenderer();
  const rendererHost = useRendererHost();
  const desktop = useUiCapabilities().nativePaneChrome === true;
  const [cursorIndex, setCursorIndex] = useState<number | null>(null);
  const pendingCommitRef = useRef(false);
  const pendingCommitTargetRef = useRef<SelectionCommitTarget | null>(null);
  const pendingCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const lastKeyboardCommitAtRef = useRef(Number.NEGATIVE_INFINITY);
  const selectionKey = selection.kind === "id"
    ? selection.selectedId
    : selection.kind === "index"
      ? selection.selectedIndex
      : null;
  const selectedIndexFromSelection = useMemo(() => {
    if (selection.kind === "none") return -1;
    if (selection.kind === "index") {
      const index = selection.selectedIndex;
      return typeof index === "number"
        && index >= 0
        && index < tableProps.items.length
        ? index
        : -1;
    }
    if (selection.selectedId == null) return -1;
    return tableProps.items.findIndex(
      (item, index) => selection.getId(item, index) === selection.selectedId,
    );
  }, [selection, selectionKey, tableProps.items]);
  const navigableIndices = useMemo(() => {
    if (!isNavigable) return null;
    return tableProps.items.reduce<number[]>((indices, item, index) => {
      if (isNavigable(item, index)) indices.push(index);
      return indices;
    }, []);
  }, [isNavigable, tableProps.items]);

  const isValidCursorIndex = useCallback((index: number | null) => {
    if (index == null || index < 0 || index >= tableProps.items.length) {
      return false;
    }
    if (!isNavigable) return true;
    const item = tableProps.items[index];
    return item !== undefined && isNavigable(item, index);
  }, [isNavigable, tableProps.items]);

  const defaultCursorIndex = selection.kind === "none"
    ? -1
    : isValidCursorIndex(selectedIndexFromSelection)
      ? selectedIndexFromSelection
      : navigableIndices
        ? navigableIndices[0] ?? -1
        : tableProps.items.length > 0
          ? 0
          : -1;
  // The row a key just moved, where it goes and the rows in that order, until the pane gives them so. Then the cursor
  // is on it at once, not first on the row now where it was.
  const movedRowRef = useRef<{ key: string; to: number; rows: readonly T[] } | null>(null);
  const movedRow = movedRowRef.current;
  const rowMovedTo = movedRow ? tableProps.items[movedRow.to] : undefined;
  const movedIndex = movedRow && rowMovedTo !== undefined && tableProps.getItemKey(rowMovedTo, movedRow.to) === movedRow.key ? movedRow.to : -1;
  const effectiveSelectedIndex = selection.kind === "none"
    ? -1
    : movedIndex >= 0 ? movedIndex : isValidCursorIndex(cursorIndex)
      ? cursorIndex!
      : defaultCursorIndex;
  const effectiveSelectedIndexRef = useRef(effectiveSelectedIndex);
  effectiveSelectedIndexRef.current = effectiveSelectedIndex;
  // The row the cursor last reached by a key.
  const keyboardCursorIndexRef = useRef<number | null>(null);
  const firstRowShownWithRef = useRef((index: number) => index);
  firstRowShownWithRef.current = (index) => {
    if (!isNavigable || index >= tableProps.items.length) return index;
    let first = index;
    while (first > 0 && !isNavigable(tableProps.items[first - 1]!, first - 1)) first -= 1;
    return first;
  };
  const [selectionScrollVersion, setSelectionScrollVersion] = useState(0);
  const [selectionScrollTarget, setSelectionScrollTarget] = useState<SelectionScrollTarget | null>(null);
  const selectionScrollTargetRef = useRef<SelectionScrollTarget | null>(null);
  const lastExternalSelectionScrollRef = useRef<{
    kind: DataTableSelection<T>["kind"];
    key: string | number | null;
    resolved: boolean;
  } | null>(null);
  const lastControlledScrollRequestRef = useRef({
    index: scrollToIndex,
    version: scrollToIndexVersion,
  });
  const controlledScrollRequestChanged = scrollToIndex !== undefined
    && (
      lastControlledScrollRequestRef.current.index !== scrollToIndex
      || lastControlledScrollRequestRef.current.version !== scrollToIndexVersion
    );
  const [restoreIndex, setRestoreIndex] = useState(initialScrollIndex ?? null);
  const restoring = restoreIndex !== null && scrollToIndex == null && selectionScrollTarget === null;
  const reportVisibleRange = useCallback<NonNullable<DataTableProps<T, C>["onVisibleRangeChange"]>>((range) => {
    if (restoring) {
      if (range.end === 0 || (range.start !== restoreIndex && range.end < tableProps.items.length)) return;
      setRestoreIndex(null);
    }
    onVisibleRangeChange?.(range);
  }, [onVisibleRangeChange, restoreIndex, restoring, tableProps.items.length]);
  const selectionScrollActive = !restoring && !controlledScrollRequestChanged && selectionScrollTarget !== null;
  const effectiveScrollToIndex = restoring ? restoreIndex : controlledScrollRequestChanged
    ? scrollToIndex
    : selectionScrollTarget?.index ?? scrollToIndex;

  const requestSelectionScroll = useCallback((index: number) => {
    if (index < 0) return;
    const from = keyboardCursorIndexRef.current === index ? firstRowShownWithRef.current(index) : index;
    const pending = selectionScrollTargetRef.current;
    if (pending?.index === index && pending.from === from) return;
    const scrollBox = effectiveScrollRef.current;
    const viewportHeight = scrollBox?.viewport?.height;
    const scrollTop = scrollBox?.scrollTop;
    if (
      typeof viewportHeight === "number"
      && typeof scrollTop === "number"
      && from >= Math.floor(scrollTop)
      && index < Math.floor(scrollTop) + Math.max(1, Math.floor(viewportHeight))
    ) return;
    const target = { index, from };
    selectionScrollTargetRef.current = target;
    setSelectionScrollTarget(target);
    setSelectionScrollVersion((current) => current + 1);
  }, [effectiveScrollRef]);
  const clearSelectionScrollTarget = useCallback(() => {
    if (selectionScrollTargetRef.current === null) return;
    selectionScrollTargetRef.current = null;
    setSelectionScrollTarget(null);
  }, []);

  useEffect(() => {
    lastControlledScrollRequestRef.current = {
      index: scrollToIndex,
      version: scrollToIndexVersion,
    };
    if (scrollToIndex === undefined) return;
    clearSelectionScrollTarget();
  }, [clearSelectionScrollTarget, scrollToIndex, scrollToIndexVersion]);

  const clearPendingCommit = useCallback(() => {
    if (pendingCommitTimerRef.current) {
      clearTimeout(pendingCommitTimerRef.current);
      pendingCommitTimerRef.current = null;
    }
    pendingCommitRef.current = false;
    pendingCommitTargetRef.current = null;
    clearSelectionScrollTarget();
  }, [clearSelectionScrollTarget]);

  useEffect(() => {
    if (selection.kind === "none") {
      clearPendingCommit();
      setCursorIndex(null);
      return;
    }
    if (pendingCommitRef.current) return;
    setCursorIndex(defaultCursorIndex >= 0 ? defaultCursorIndex : null);
  }, [
    clearPendingCommit,
    defaultCursorIndex,
    navigableIndices,
    selectedIndexFromSelection,
    selection.kind,
    selectionKey,
    tableProps.items.length,
  ]);

  useEffect(() => () => {
    if (pendingCommitTimerRef.current) {
      clearTimeout(pendingCommitTimerRef.current);
      pendingCommitTimerRef.current = null;
    }
  }, []);

  const handleBodyScrollActivity = useTableBodyScrollActivity({
    onBodyScrollActivity,
    syncHeaderScroll: effectiveSyncHeaderScroll,
  });

  useResetTableScroll({
    headerScrollRef: effectiveHeaderScrollRef,
    scrollRef: effectiveScrollRef,
    resetScrollKey,
  });

  useEffect(() => {
    const current = {
      kind: selection.kind,
      key: selectionKey,
      resolved: selectedIndexFromSelection >= 0,
    };
    const previous = lastExternalSelectionScrollRef.current;
    lastExternalSelectionScrollRef.current = current;

    if (selection.kind === "none") {
      clearSelectionScrollTarget();
      return;
    }
    if (restoring || effectiveSelectedIndex < 0) return;

    const selectionChanged = !previous
      || previous.kind !== current.kind
      || previous.key !== current.key;
    const selectedRowAppeared = !previous?.resolved && current.resolved;
    // A pane that asks for this very row has the table bring it in, on the pane's terms: a target of the selection's own
    // would outlive that request, and pull the reader back to the row once their scroll has ended it.
    if (scrollToIndex != null && scrollToIndex === defaultCursorIndex && !pendingCommitRef.current) return;
    if (selectionChanged || selectedRowAppeared) {
      // An external selection renders before the optimistic cursor's syncing
      // effect commits. Scroll to the new selection, retaining an immediate
      // cursor only while a keyboard navigation commit is still pending.
      requestSelectionScroll(pendingCommitRef.current ? effectiveSelectedIndex : defaultCursorIndex);
    }
  }, [
    clearSelectionScrollTarget,
    defaultCursorIndex,
    effectiveSelectedIndex,
    requestSelectionScroll,
    restoring,
    scrollToIndex,
    selectedIndexFromSelection,
    selection.kind,
    selectionKey,
  ]);

  const commitIndex = useCallback((
    index: number,
    reason: DataTableSelectionChangeReason,
  ) => {
    if (selection.kind === "none") return;
    if (index < 0 || index >= tableProps.items.length) return;
    const item = tableProps.items[index]!;
    if (isNavigable && !isNavigable(item, index)) return;

    if (selection.kind === "index") {
      selection.onChange(index, item, reason);
      return;
    }

    selection.onChange(selection.getId(item, index), item, index, reason);
  }, [isNavigable, selection, tableProps.items]);
  const commitIndexRef = useRef(commitIndex);

  useEffect(() => {
    commitIndexRef.current = commitIndex;
  }, [commitIndex]);

  const getCommitTarget = useCallback((index: number): SelectionCommitTarget | null => {
    if (selection.kind === "none") return null;
    if (index < 0 || index >= tableProps.items.length) return null;
    const item = tableProps.items[index]!;
    if (isNavigable && !isNavigable(item, index)) return null;
    return selection.kind === "id"
      ? { index, id: selection.getId(item, index) }
      : { index };
  }, [isNavigable, selection, tableProps.items]);

  const commitTarget = useCallback((
    target: SelectionCommitTarget | null,
    reason: DataTableSelectionChangeReason,
  ) => {
    if (!target) return;
    if (selection.kind !== "id" || target.id == null) {
      commitIndexRef.current(target.index, reason);
      return;
    }
    const currentIndex = tableProps.items.findIndex(
      (item, index) => selection.getId(item, index) === target.id,
    );
    if (currentIndex < 0) return;
    commitIndexRef.current(currentIndex, reason);
  }, [selection, tableProps.items]);

  const commitIndexImmediately = useCallback((
    index: number,
    reason: DataTableSelectionChangeReason,
  ) => {
    const target = getCommitTarget(index);
    clearPendingCommit();
    lastKeyboardCommitAtRef.current = performance.now();
    commitTarget(target, reason);
  }, [clearPendingCommit, commitTarget, getCommitTarget]);

  const flushPendingCommit = useCallback(() => {
    if (!pendingCommitRef.current) return;
    const target = pendingCommitTargetRef.current;
    clearPendingCommit();
    lastKeyboardCommitAtRef.current = performance.now();
    commitTarget(target, "keyboard");
  }, [clearPendingCommit, commitTarget]);
  const flushPendingCommitRef = useRef(flushPendingCommit);
  flushPendingCommitRef.current = flushPendingCommit;

  // The delay only coalesces a burst of steps. Any other key acts on the row
  // under the cursor, so a step still waiting commits before the key reaches
  // a handler, which reads the selection the pane holds.
  useBeforeShortcut((event) => {
    if (event.defaultPrevented || event.propagationStopped || isCursorStepKey(event, navigation)) return;
    flushPendingCommitRef.current();
  });

  const scheduleCommitIndex = useCallback((index: number) => {
    if (selection.kind === "none") return;
    const target = getCommitTarget(index);
    if (!target) return;
    // The first step after a pause commits at once, so a follower pane moves
    // with the cursor; steps that follow within the delay collapse into one
    // trailing commit, which is what keeps a held key from firing a load per
    // row.
    if (!pendingCommitRef.current && performance.now() - lastKeyboardCommitAtRef.current >= DATA_TABLE_SELECTION_COMMIT_DELAY_MS) {
      commitIndexImmediately(index, "keyboard");
      return;
    }
    if (pendingCommitTimerRef.current) {
      clearTimeout(pendingCommitTimerRef.current);
    }
    pendingCommitRef.current = true;
    pendingCommitTargetRef.current = target;
    pendingCommitTimerRef.current = setTimeout(() => {
      pendingCommitTimerRef.current = null;
      flushPendingCommitRef.current();
    }, DATA_TABLE_SELECTION_COMMIT_DELAY_MS);
  }, [commitIndexImmediately, getCommitTarget, selection.kind]);

  const updateCursorIndex = useCallback((
    index: number,
    options: {
      commit: "deferred" | "immediate" | "none";
      reason?: DataTableSelectionChangeReason;
    },
  ) => {
    if (selection.kind === "none") return;
    if (index < 0 || index >= tableProps.items.length) return;
    const item = tableProps.items[index]!;
    if (isNavigable && !isNavigable(item, index)) return;
    const reason = options.reason ?? (options.commit === "deferred"
      ? "keyboard"
      : options.commit === "immediate"
        ? "pointer"
        : "keyboard");
    if (effectiveSelectedIndexRef.current === index) {
      if (options.commit === "immediate") commitIndexImmediately(index, reason);
      return;
    }
    effectiveSelectedIndexRef.current = index;
    movedRowRef.current = null;
    keyboardCursorIndexRef.current = options.commit === "deferred" ? index : null;
    setCursorIndex(index);
    onCursorChange?.(item, index, reason);
    if (options.commit === "deferred") {
      requestSelectionScroll(index);
    }
    if (options.commit === "immediate") {
      commitIndexImmediately(index, reason);
    } else if (options.commit === "deferred") {
      scheduleCommitIndex(index);
    }
  }, [
    commitIndexImmediately,
    isNavigable,
    onCursorChange,
    requestSelectionScroll,
    scheduleCommitIndex,
    selection.kind,
    tableProps.items,
  ]);

  const activateIndex = useCallback((index: number) => {
    if (index < 0 || index >= tableProps.items.length) return;
    const item = tableProps.items[index]!;
    if (isNavigable && !isNavigable(item, index)) return;
    updateCursorIndex(index, { commit: "none", reason: "activation" });
    commitIndexImmediately(index, "activation");
    // Enter on a collapsible group header does what clicking it does.
    const header = tableProps.renderSectionHeader?.(item, index);
    if (header?.expanded !== undefined && header.onMouseDown) {
      header.onMouseDown({ preventDefault: () => {}, stopPropagation: () => {} });
      return;
    }
    onActivate?.(item, index);
  }, [commitIndexImmediately, isNavigable, onActivate, tableProps.items, tableProps.renderSectionHeader, updateCursorIndex]);

  const selectByOffset = useCallback((offset: number) => {
    if (!navigableIndices) {
      if (tableProps.items.length === 0) return;
      const selectedIndex = effectiveSelectedIndexRef.current;
      const nextIndex = selectedIndex >= 0
        ? Math.max(
            0,
            Math.min(selectedIndex + offset, tableProps.items.length - 1),
          )
        : 0;
      updateCursorIndex(nextIndex, { commit: "deferred" });
      return;
    }
    if (navigableIndices.length === 0) return;
    const currentPosition = navigableIndices.indexOf(effectiveSelectedIndexRef.current);
    const nextPosition = currentPosition >= 0
      ? Math.max(
          0,
          Math.min(currentPosition + offset, navigableIndices.length - 1),
        )
      : 0;
    const nextIndex = navigableIndices[nextPosition];
    if (nextIndex !== undefined) {
      updateCursorIndex(nextIndex, { commit: "deferred" });
    }
  }, [navigableIndices, tableProps.items.length, updateCursorIndex]);

  /** Home and End jump to the ends, PageUp and PageDown by one screen of rows. */
  const selectByJump = useCallback((name: string | undefined): boolean => {
    const total = navigableIndices?.length ?? tableProps.items.length;
    if (total === 0) return false;
    if (name === "home" || name === "end") {
      const edge = name === "home" ? 0 : total - 1;
      updateCursorIndex(navigableIndices ? navigableIndices[edge]! : edge, { commit: "deferred" });
      return true;
    }
    if (name !== "pageup" && name !== "pagedown") return false;
    const page = Math.max(1, Math.floor(effectiveScrollRef.current?.viewport?.height ?? 10) - 1);
    if (!navigableIndices) {
      selectByOffset(name === "pageup" ? -page : page);
      return true;
    }
    // A page is the rows the screen shows, group headers among them, not that many selectable rows: counting
    // only those ran past rows a header pushed off the screen without ever showing them.
    const current = effectiveSelectedIndexRef.current;
    if (!navigableIndices.includes(current)) {
      updateCursorIndex(navigableIndices[0]!, { commit: "deferred" });
      return true;
    }
    const navigable = new Set(navigableIndices);
    const next = pageCursorTarget((index) => navigable.has(index), tableProps.items.length, current,
      name === "pageup" ? -1 : 1, page);
    updateCursorIndex(next, { commit: "deferred" });
    return true;
  }, [effectiveScrollRef, navigableIndices, selectByOffset, tableProps.items.length, updateCursorIndex]);

  /** Copies the row as drawn, its cells split by tabs, so it pastes into a sheet as cells. */
  const copyRow = (index: number): boolean => {
    const item = tableProps.items[index];
    if (item === undefined || tableProps.renderSectionHeader?.(item, index)) return false;
    const cell = figureColumnCells(tableProps.renderCell);
    const text = tableRowText(listedColumns.map((column) => cell(item, column, index, { selected: false }).text));
    if (!text) return false;
    const notify = (body: string, type: "success" | "error") =>
      getSharedRegistry()?.notify({ body, type, duration: type === "success" ? ROW_COPIED_MS : undefined, key: "row-copied" });
    rendererHost.copyText(text).then(
      () => notify(t("Row copied"), "success"),
      (error: unknown) => notify(errorMessage(error, t("Could not copy this row.")), "error"),
    );
    return true;
  };

  const rowReorder = tableProps.rowReorder;
  const moveSelectedRow = (step: -1 | 1) => {
    if (!rowReorder) return;
    if (rowReorder.onBlocked) {
      rowReorder.onBlocked();
      return;
    }
    const { getItemKey: keyOf, items } = tableProps;
    // A burst of steps goes on from its own last one.
    const moved = movedRowRef.current?.rows.length === items.length ? movedRowRef.current : null;
    const rows = moved?.rows ?? items;
    const at = moved?.to ?? effectiveSelectedIndexRef.current;
    const section = rowSectionAt(rows, at, rowReorder.sectionOf);
    const to = at + step;
    if (!section || to < section.start || to >= section.end) return;
    const move = rowMove(rows, at, to, keyOf);
    if (!move) return;
    movedRowRef.current = { key: move[0], to, rows: withRowMoved(rows, at, to) };
    rowReorder.onMove(...move);
  };
  useEffect(() => { movedRowRef.current = null; }, [selectionKey]);
  // The row is kept in view where it went, and the cursor is on it from here on.
  useEffect(() => {
    if (movedIndex < 0) return;
    requestSelectionScroll(movedIndex);
    // Not one moved again since these rows were drawn.
    if (cursorIndex === movedIndex && movedRowRef.current === movedRow) movedRowRef.current = null;
  }, [cursorIndex, movedIndex, movedRow, requestSelectionScroll]);

  const activateSelection = useCallback(() => {
    if (!navigableIndices) {
      if (tableProps.items.length === 0) return;
      const selectedIndex = effectiveSelectedIndexRef.current;
      const activationIndex = selectedIndex >= 0
        && selectedIndex < tableProps.items.length
        ? selectedIndex
        : 0;
      activateIndex(activationIndex);
      return;
    }
    if (navigableIndices.length === 0) return;
    const selectedIndex = effectiveSelectedIndexRef.current;
    const selectedIsNavigable = navigableIndices.includes(selectedIndex);
    activateIndex(selectedIsNavigable ? selectedIndex : navigableIndices[0]!);
  }, [activateIndex, navigableIndices, tableProps.items.length]);

  const isItemSelected = useCallback((item: T, index: number) => (
    index === effectiveSelectedIndex
    && (!isNavigable || isNavigable(item, index))
  ), [effectiveSelectedIndex, isNavigable]);

  // The row handlers reach the latest cursor logic through a ref, so their identity survives a parent render.
  const ownerIndex = (index: number) => {
    let owner = index;
    while (continuesRowAbove && owner > 0 && owner < tableProps.items.length
      && continuesRowAbove(tableProps.items[owner]!, owner)) owner -= 1;
    return owner;
  };
  const rowHandlerStateRef = useRef({
    activateIndex,
    onRowContextMenu: tableProps.onRowContextMenu,
    onRowMouseDown: tableProps.onRowMouseDown,
    ownerIndex,
    items: tableProps.items,
    updateCursorIndex,
  });
  rowHandlerStateRef.current = {
    activateIndex,
    onRowContextMenu: tableProps.onRowContextMenu,
    onRowMouseDown: tableProps.onRowMouseDown,
    ownerIndex,
    items: tableProps.items,
    updateCursorIndex,
  };

  const handleTableSelect = useCallback((_item: T, index: number) => {
    const latest = rowHandlerStateRef.current;
    latest.updateCursorIndex(latest.ownerIndex(index), { commit: "immediate" });
  }, []);

  const handleTableActivate = useCallback((_item: T, index: number) => {
    const latest = rowHandlerStateRef.current;
    latest.activateIndex(latest.ownerIndex(index));
  }, []);

  const handleRowMouseDown = useCallback((item: T, index: number, event: any) => {
    const latest = rowHandlerStateRef.current;
    const owner = latest.ownerIndex(index);
    const handled = latest.onRowMouseDown?.(latest.items[owner] ?? item, owner, event);
    if (handled === true) {
      latest.updateCursorIndex(owner, { commit: "immediate" });
    }
    return handled;
  }, []);

  const handleRowContextMenu = useCallback((item: T, index: number, event: any) => {
    const latest = rowHandlerStateRef.current;
    const owner = latest.ownerIndex(index);
    // Already the chosen row, a second press on it would open it where a table opens its rows that way.
    if (owner !== effectiveSelectedIndexRef.current) latest.updateCursorIndex(owner, { commit: "immediate" });
    latest.onRowContextMenu?.(latest.items[owner] ?? item, owner, event);
  }, []);

  // Wide tables scroll their columns on Shift+Left/Right, the way a chart pans,
  // and on Ctrl+Left/Right where the OS leaves those alone (macOS takes them to
  // switch Spaces). Plain arrows stay with tabs. Scoped so it runs before a tab
  // strip in the same pane, which would otherwise read Shift+Left as Left.
  const horizontalScrollScope = `data-table-columns:${useId()}`;
  // What the table's fit left out for width, and the way back to it (`DataTableProps.columnDropOrder`).
  const columnFitRef = useRef<DataTableColumnFit | null>(null);
  const cancelEndPlacementRef = useRef<(() => void) | null>(null);
  useShortcut((event) => {
    if (event.defaultPrevented || event.propagationStopped || event.targetEditable) return;
    const direction = horizontalScrollDirection(event);
    if (!direction || tableProps.items.length === 0) return;
    const body = effectiveScrollRef.current;
    const viewportWidth = body?.viewport?.width ?? 0;
    const currentLeft = body?.scrollLeft ?? 0;
    const fit = columnFitRef.current;
    const visible = fit?.all ? (tableProps.unfittedColumns ?? columnOrder.unfittedColumns) : columns;
    // The columns in their order, at the widths the terminal's fit drew them.
    const drawn = (body && drawnTableColumns.get(body)) ?? visible;
    const shared = { columns: drawn, columnGap: tableProps.columnGap, horizontalPadding: tableProps.horizontalPadding };
    const frozenFirstColumn = tableFreezesFirstColumn({ ...shared, freezeFirstColumn: tableProps.freezeFirstColumn, viewportWidth, overflows: true });
    // As far as the steps go: beside a frozen first column the last stop that shows a column whole, short of the
    // far edge. The steps stop there and the step on from there fits the table again, so both read this one end.
    const end = tableScrollEnd({ ...shared, frozenFirstColumn, viewportWidth, maxLeft: Math.max(0, (body?.scrollWidth ?? 0) - viewportWidth) });
    // The step right from a table fitted to its width draws every column as set, scrolled to the first one the
    // fit had left out; the step left from the start of all its columns fits them again. A table read from its
    // end (`openAtEnd`) left out its first columns: the step left brings them, the step right from its end fits it.
    const towardLeftOut = tableProps.openAtEnd ? -1 : 1;
    if (direction === towardLeftOut && fit?.fitted) {
      stopTableKey(event);
      cancelEndPlacementRef.current?.();
      fit.showAll();
      return;
    }
    if (direction === -towardLeftOut && fit?.all && (tableProps.openAtEnd ? currentLeft >= end : currentLeft <= 0)) {
      stopTableKey(event);
      fit.fit();
      return;
    }
    if (!body || viewportWidth <= 0 || end <= 0) return;
    // At either edge the key is still the table's, so it never falls through
    // to switch a tab.
    stopTableKey(event);
    const nextLeft = tableScrollStep({ ...shared, frozenFirstColumn, scrollLeft: currentLeft, direction, viewportWidth, maxLeft: end });
    if (nextLeft === currentLeft) return;
    cancelEndPlacementRef.current?.();
    body.scrollLeft = nextLeft;
    effectiveSyncHeaderScroll();
  }, {
    enabled: focused && keyboardNavigation && tableProps.showHorizontalScrollbar !== false,
    scope: horizontalScrollScope,
  });

  // The column asked for, in the middle of the scrolled columns once the body has its width. Keyed on the
  // column and the pane's width only: a refresh that resizes a column to its new figures, or a scroll the
  // reader made with Shift+arrows, stays where it is. An empty table waits for its rows.
  const revealColumnIndex = revealColumnId == null ? -1 : columns.findIndex((column) => column.id === revealColumnId);
  const revealKey = revealColumnIndex < 0 ? null : `${revealColumnIndex}:${rootWidth ?? ""}`;
  const revealedKeyRef = useRef<string | null>(null);
  const hasRows = tableProps.items.length > 0;
  useEffect(() => {
    if (revealKey == null || !hasRows || revealedKeyRef.current === revealKey) return;
    /** True once the body is measured and placed, or there is nothing to scroll. */
    const reveal = () => {
      const body = effectiveScrollRef.current;
      const viewportWidth = body?.viewport?.width ?? 0;
      if (!body || viewportWidth <= 0) return false;
      const scrollWidth = body.scrollWidth ?? 0;
      const maxLeft = Math.max(0, scrollWidth - viewportWidth);
      if (maxLeft <= 0) {
        if (scrollWidth > 0) revealedKeyRef.current = revealKey;
        return scrollWidth > 0;
      }
      // The columns in their order, at the widths the terminal's fit drew them.
      const shared = { columns: drawnTableColumns.get(body) ?? columns, columnGap: tableProps.columnGap, horizontalPadding: tableProps.horizontalPadding };
      const nextLeft = tableRevealLeft({ ...shared, columnIndex: revealColumnIndex, viewportWidth, maxLeft,
        frozenFirstColumn: tableFreezesFirstColumn({ ...shared, freezeFirstColumn: tableProps.freezeFirstColumn, viewportWidth, overflows: true }) });
      if (nextLeft !== body.scrollLeft) {
        body.scrollLeft = nextLeft;
        effectiveSyncHeaderScroll();
      }
      revealedKeyRef.current = revealKey;
      return true;
    };
    // The body measures its width a frame or more after it mounts; a few tries, then it stays where it is.
    if (reveal()) return;
    const timers = [0, 50, 150, 400].map((delay) => setTimeout(() => {
      if (reveal()) timers.forEach(clearTimeout);
    }, delay));
    return () => timers.forEach(clearTimeout);
  }, [revealKey, hasRows]);

  // A table that reads from its end (`openAtEnd`, periods with the newest on the right) is scrolled to its last
  // column: when it first draws, after a reset (`resetScrollKey`, a new tab or period) and when its columns or the
  // pane's width change. A scroll the reader makes in the meantime stays where they put it.
  const endKey = tableProps.openAtEnd && hasRows
    ? [String(resetScrollKey ?? ""), rootWidth ?? "", ...columns.map((column) => `${column.id}:${column.width}`)].join("\u0000")
    : null;
  useEffect(() => {
    if (endKey == null) return;
    let placed: number | null = null;
    const toEnd = () => {
      const body = effectiveScrollRef.current;
      const viewportWidth = body?.viewport?.width ?? 0;
      if (!body || viewportWidth <= 0) return;
      const drawn = drawnTableColumns.get(body) ?? columns;
      const shared = { columns: drawn, columnGap: tableProps.columnGap, horizontalPadding: tableProps.horizontalPadding };
      const end = tableScrollEnd({
        ...shared,
        frozenFirstColumn: tableFreezesFirstColumn({ ...shared, freezeFirstColumn: tableProps.freezeFirstColumn, viewportWidth, overflows: true }),
        viewportWidth,
        maxLeft: Math.max(0, (body.scrollWidth ?? 0) - viewportWidth),
      });
      // Moved since it was placed, and not to where a layout that measured its columns short leaves it (the start, or
      // a nearer end): the reader scrolled it.
      const scrollLeft = body.scrollLeft ?? 0;
      if (placed !== null && Math.abs(scrollLeft - placed) > 1 && scrollLeft > 1 && scrollLeft < end - 1) {
        cancelPlacement();
        return;
      }
      if (scrollLeft !== end) {
        body.scrollLeft = end;
        effectiveSyncHeaderScroll();
      }
      placed = body.scrollLeft ?? 0;
    };
    // The body lays out new columns a frame or more after they render, so it is placed again a few times.
    const timers = [0, 50, 150, 400].map((delay) => setTimeout(toEnd, delay));
    const cancelPlacement = () => {
      timers.forEach(clearTimeout);
      cancelEndPlacementRef.current = null;
    };
    cancelEndPlacementRef.current = cancelPlacement;
    toEnd();
    return cancelPlacement;
  }, [endKey]);
  // Turned back to read from its start (the newest period on the left again), it goes back to its first column; a
  // scroll kept from its end would open it past the newest period. Turned on, the end above places it.
  const openAtEnd = tableProps.openAtEnd === true;
  const readFromEndRef = useRef(openAtEnd);
  useEffect(() => {
    const was = readFromEndRef.current;
    readFromEndRef.current = openAtEnd;
    const body = effectiveScrollRef.current;
    if (!was || openAtEnd || !body || (body.scrollLeft ?? 0) === 0) return;
    body.scrollLeft = 0;
    effectiveSyncHeaderScroll();
  }, [openAtEnd]);

  useShortcut((event) => {
    if (event.defaultPrevented || event.propagationStopped) return;
    if (!focused || !keyboardNavigation) return;

    if (onRootKeyDown?.(event, {
      selectedIndex: effectiveSelectedIndexRef.current,
      itemCount: tableProps.items.length,
    })) {
      // Handled: nothing later, such as the footer's hint keys, acts on it again.
      event.preventDefault();
      return;
    }
    // Without a cursor there is nothing for these keys to move, so they stay
    // free for the pane scroll keys to scroll the rows.
    if (tableProps.items.length === 0 || selection.kind === "none") return;

    if (isRowCopyKey(event, desktop) && !event.targetEditable && !nativeRenderer.getSelection?.()?.getSelectedText()
      && !pageTextSelected() && copyRow(effectiveSelectedIndexRef.current)) {
      stopTableKey(event);
      return;
    }

    if (matchesNavigationKey(navigation, "down", event)) {
      stopTableKey(event);
      selectByOffset(1);
      return;
    }

    if (matchesNavigationKey(navigation, "up", event)) {
      stopTableKey(event);
      selectByOffset(-1);
      return;
    }

    const rowStep = rowReorder ? rowMoveStep(navigation, event) : 0;
    if (rowStep) {
      stopTableKey(event);
      moveSelectedRow(rowStep);
      return;
    }

    // Enter activates with or without modifiers.
    if (event.name === "enter" || event.name === "return") {
      stopTableKey(event);
      activateSelection();
      return;
    }

    if (isPlainKeyboardEvent(event) && !event.targetEditable && selectByJump(event.name)) {
      stopTableKey(event);
    }
  });

  // The selected row's note follows the cursor, as the row's highlight does.
  const selectedItem = rowNote && effectiveSelectedIndex >= 0 && !bodyStatusShown(status) ? tableProps.items[effectiveSelectedIndex] : undefined;
  const note = selectedItem !== undefined ? rowNote!(selectedItem, effectiveSelectedIndex) : null;
  const noteView = note ? typeof note === "string" ? <RowNote>{note}</RowNote> : <RowNote tone={note.tone}>{note.text}</RowNote> : null;
  const refused = bodyStatusShown(status) ? isProRefusalText(status?.error) : tableProps.items.length === 0 && isProRefusalText(tableProps.emptyStateTitle);
  return (
    <TableViewFrame
      width={rootWidth}
      height={rootHeight}
      fit={tableProps.fitRows}
      backgroundColor={rootBackgroundColor}
      before={refused ? <RefusedTableContext value>{rootBefore}</RefusedTableContext> : rootBefore}
      after={noteView ? <>{rootAfter}{noteView}</> : rootAfter}
    >
      {bodyStatusShown(status) ? <PaneStatusBody {...status} /> : <DataTable<T, C>
        {...tableProps}
        columns={columns}
        unfittedColumns={tableProps.unfittedColumns ?? columnOrder.unfittedColumns}
        // The table drawn here gets the columns in order; a pane's own export gets that order to put on its columns.
        exportCsv={tableProps.exportCsv && (() => tableProps.exportCsv!(columnOrder.order))}
        columnReorder={false}
        onColumnMove={onColumnMove}
        anchoredColumns={anchoredColumns}
        columnFitRef={columnFitRef}
        headerScrollRef={effectiveHeaderScrollRef}
        scrollRef={effectiveScrollRef}
        syncHeaderScroll={effectiveSyncHeaderScroll}
        onBodyScrollActivity={handleBodyScrollActivity}
        onVisibleRangeChange={restoring || onVisibleRangeChange ? reportVisibleRange : undefined}
        scrollToIndex={effectiveScrollToIndex}
        scrollToIndexFrom={selectionScrollActive ? selectionScrollTarget?.from : undefined}
        scrollToIndexAlign={restoring ? "start" : scrollToIndexAlign}
        scrollToIndexVersion={scrollToIndexVersion + selectionScrollVersion}
        isSelected={isItemSelected}
        onSelect={handleTableSelect}
        onActivate={handleTableActivate}
        onRowMouseDown={handleRowMouseDown}
        onRowContextMenu={handleRowContextMenu}
      />}
    </TableViewFrame>
  );
}
