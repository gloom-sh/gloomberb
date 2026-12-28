/** @jsxImportSource react */
import { t } from "../../../i18n";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import { EmptyState } from "../../../components/ui/status";
import { usePaneInstance } from "../../../state/app/context";
import { useRegisterPaneScrollBox } from "../../../state/pane-scroll-registry";
import { useRafCallback } from "../../../react/use-raf-callback";
import { measurePerf } from "../../../utils/perf-marks";
import type {
  DataTableColumn,
  DataTableProps,
} from "../../../components/ui/data-table";
import {
  isLayoutScroll,
  resolveDataTableScrollTop,
  scrollRequestDue,
  type PlacedScrollRequest,
} from "../../../components/ui/data-table/visible-range";
import { useFocusOwningPane, useVisibleRangeEmitter } from "../../../components/ui/data-table/hooks";
import { ObservedTableRow } from "../../../components/ui/data-table/observed-row";
import {
  buildTableGridTemplateColumns,
  getTableWidth,
  hasMeaningfulTableHorizontalOverflow,
  tableFreezesFirstColumn,
} from "../../../components/ui/table-layout";
import { WEB_CELL_HEIGHT, WEB_CELL_WIDTH } from "../../../theme/font-scale";
import { isLiveResizing, onLiveResizeEnd } from "../../../ui/live-resize";
import { LivePaneFrameContext } from "../../../ui/live-stretch";
import { useScrollbarActivity } from "../scrollbar-activity";
import { useHorizontalScrollEdges } from "../host/overflow-fade";
import { trackTable } from "../host/surface-fit";
import {
  CSS_BG,
  CSS_PANEL,
  CSS_TEXT,
  CSS_TEXT_DIM,
  tableHeaderPx,
  toCellX,
  toCellY,
  useScrollBoxHandle,
  useScrollbarState,
} from "./dom";
import { WebDataTableHeader, WebDataTableRow } from "./row";
import { useWebColumnDrag } from "./column-drag";
import { useWebRowDrag } from "./row-drag";

interface VirtualRow {
  index: number;
  key: string | number;
  size: number;
  start: number;
}

/** Width of the fade that marks columns hidden past a horizontal edge. */
const OVERFLOW_FADE_PX = 28;
/**
 * A fade over one horizontal edge of the table, drawn above the scroller rather than as a mask on it
 * so the vertical scrollbar stays crisp.
 */
function overflowFadeStyle(side: "left" | "right", offsetPx: number, bottomPx: number, top: CSSProperties["top"]): CSSProperties {
  const direction = side === "left" ? "to left" : "to right";
  const headerPx = tableHeaderPx();
  return {
    position: "absolute",
    top,
    bottom: bottomPx,
    [side]: offsetPx,
    width: OVERFLOW_FADE_PX,
    zIndex: 3,
    pointerEvents: "none",
    background: [
      `linear-gradient(${direction}, transparent, ${CSS_PANEL}) 0 0 / 100% ${headerPx}px no-repeat`,
      `linear-gradient(${direction}, transparent, ${CSS_BG}) 0 ${headerPx}px / 100% calc(100% - ${headerPx}px) no-repeat`,
    ].join(", "),
  };
}

/**
 * The columns a table lays out, and the ref for its root. While a resize of
 * its pane lays the table out at the frame's width on every frame
 * (host/surface-fit.ts), it keeps the columns it had when the resize began:
 * the pane renders a few times a second meanwhile, and columns it sizes from
 * its width would move in whole cells at each of those, or overflow the
 * width the body was last measured at. Once the resize ends, the table takes
 * the columns the pane gives it at its final size.
 */
function useResizeHeldColumns<C>(columns: C[]): { columns: C[]; rootRef: RefObject<HTMLDivElement | null> } {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const pane = useContext(LivePaneFrameContext);
  const followsRef = useRef(false);
  const heldRef = useRef(columns);
  const latestRef = useRef(columns);
  latestRef.current = columns;
  const [, settle] = useReducer((count: number) => count + 1, 0);
  if (!followsRef.current || pane?.live() == null) heldRef.current = columns;
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    return trackTable(root, (follows) => {
      followsRef.current = follows;
      if (!follows && heldRef.current !== latestRef.current) settle();
    });
  }, []);
  return { columns: heldRef.current, rootRef };
}

export function WebDataTable<T, C extends DataTableColumn = DataTableColumn>({
  columns: paneColumns,
  items,
  sortColumnId,
  sortDirection,
  onHeaderClick,
  onColumnMove,
  anchoredColumns = 1,
  rowReorder,
  headerScrollRef,
  scrollRef,
  syncHeaderScroll: _syncHeaderScroll,
  onBodyScrollActivity,
  getItemKey,
  isSelected,
  onSelect,
  onActivate,
  onTableMouseDown,
  visibleRangeKey,
  onVisibleRangeChange,
  visibleRangeBuffer,
  onRowMouseDown,
  onRowContextMenu,
  onRowHover,
  rowContextMenuSurface = false,
  renderCell,
  selectedTextOverridesCellColor = false,
  getRowVersion,
  rowSource,
  renderSectionHeader,
  getRowBackgroundColor,
  emptyContent,
  bodyAfter,
  emptyStateTitle,
  emptyStateHint,
  emptyStateActions,
  emptyStateExample,
  virtualize = true,
  fitRows = false,
  overscan = 3,
  columnGap = 1,
  horizontalPadding = 1,
  fillAvailableWidth = true,
  showHorizontalScrollbar = true,
  freezeFirstColumn: freezeFirstColumnProp,
  scrollToIndex,
  scrollToIndexFrom,
  scrollToIndexAlign = "nearest",
  scrollToIndexVersion = 0,
  onViewportWidthChange,
  scrollToColumn,
  openAtEnd = false,
  reportTextColumns,
  semanticNodeId,
  tableTop,
}: DataTableProps<T, C>) {
  const paneInstanceId = usePaneInstance()?.instanceId ?? null;
  const focusPane = useFocusOwningPane();
  const { columns, rootRef: rootElementRef } = useResizeHeldColumns(paneColumns);
  const bodyElementRef = useRef<HTMLDivElement | null>(null);
  const contentElementRef = useRef<HTMLDivElement | null>(null);
  const { drag: columnDrag, startPress: pressMovableHeader } = useWebColumnDrag({
    contentRef: contentElementRef,
    bodyRef: bodyElementRef,
    anchoredColumns,
    onColumnMove,
    onHeaderClick,
  });
  const { drag: rowDrag, pressRow } = useWebRowDrag({ contentRef: contentElementRef, bodyRef: bodyElementRef, items, getItemKey, rowReorder });
  const headerHorizontal = useScrollbarState(false);
  const headerVertical = useScrollbarState(false);
  const bodyHorizontal = useScrollbarState(showHorizontalScrollbar);
  const bodyVertical = useScrollbarState(true);
  const [viewportWidth, setViewportWidth] = useState(0);
  const [frozenScrollLeft, setFrozenScrollLeft] = useState(0);
  const [scrollbarActive, markScrollbarActive] = useScrollbarActivity();
  const tableWidth = useMemo(
    () => getTableWidth(columns, columnGap, horizontalPadding),
    [columnGap, columns, horizontalPadding],
  );
  const gridTemplateColumns = useMemo(
    () => buildTableGridTemplateColumns(columns, fillAvailableWidth, columnGap),
    [columnGap, columns, fillAvailableWidth],
  );
  // Column names over a table that never had a row head nothing. One a filter just emptied keeps them in place.
  const everFilledRef = useRef(false);
  if (items.length > 0) everFilledRef.current = true;
  const showsHeader = everFilledRef.current;
  const selectRow = useCallback((item: T, index: number, event: ReactMouseEvent<HTMLElement>) => {
    onSelect(item, index);
    pressRow(item, index, event);
  }, [onSelect, pressRow]);
  const activateRow = useCallback((item: T, index: number) => {
    onActivate?.(item, index);
  }, [onActivate]);

  const rowLines = columns.some((column) => column.stacked) ? 2 : 1;
  const rowPx = WEB_CELL_HEIGHT * rowLines;
  const reportVisibleRange = useVisibleRangeEmitter({
    itemCount: items.length,
    visibleRangeKey,
    visibleRangeBuffer,
    onVisibleRangeChange,
  });
  const emitVisibleRange = useCallback(() => {
    const element = bodyElementRef.current;
    if (!element) return;
    reportVisibleRange({
      rowSize: rowPx,
      scrollOffset: element.scrollTop,
      viewportSize: Math.max(0, element.clientHeight - tableHeaderPx()),
    });
  }, [reportVisibleRange, rowPx]);
  const handleBodyScrollActivity = useCallback(() => {
    onBodyScrollActivity();
    emitVisibleRange();
  }, [emitVisibleRange, onBodyScrollActivity]);
  const scheduleBodyScrollActivity = useRafCallback(handleBodyScrollActivity);
  const scheduleControlledScrollActivity = useRafCallback(() => {
    onBodyScrollActivity("programmatic");
    emitVisibleRange();
  });
  const scheduleVisibleRangeMeasure = useRafCallback(emitVisibleRange);
  const placedScrollRef = useRef<PlacedScrollRequest | null>(null);
  /** Where the body last was in view. `hidden` while a tab that is not shown holds it. */
  const lastScrollRef = useRef({ top: 0, left: 0, hidden: false });
  const controlledScrollOffsetRef = useRef<{ top: number; left: number } | null>(null);

  const headerPx = tableHeaderPx();
  // A new key reader makes the virtualizer read the row height again, in the render that changes it.
  const getRowKey = useMemo(() => (index: number) => index, [rowLines]);
  const rowVirtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => bodyElementRef.current,
    estimateSize: () => rowPx,
    getItemKey: getRowKey,
    overscan,
    paddingStart: headerPx,
    scrollPaddingStart: headerPx,
  });

  const placedRowsRef = useRef({ lines: rowLines, px: rowPx });
  // A wider table may temporarily fit every row, even after the reader
  // scrolled away from the selection. Remember that position for the return.
  const manualAnchor = useRef<{ key: string | number | null; first: number } | null>(null);
  // Rows that grow to two lines, or shrink back to one, keep the same rows in view; a new text size alone does not
  // move the table. A manual scroll away from the cursor must not pull that cursor back onto the screen.
  useLayoutEffect(() => {
    const previous = placedRowsRef.current;
    placedRowsRef.current = { lines: rowLines, px: rowPx };
    const body = bodyElementRef.current;
    if (previous.lines === rowLines || !body) return;
    // Where the body last was: its own offset is already cut to the new height, and reads 0 in a hidden tab.
    const last = lastScrollRef.current;
    const first = Math.floor(last.top / previous.px + 0.05);
    const available = body.clientHeight - headerPx;
    // At the scroll limit the first row can be clipped. Rounding its index
    // and the viewport separately would omit the fully visible last row.
    const end = Math.min(items.length, Math.ceil((last.top + available) / previous.px));
    const selected = items.findIndex(isSelected);
    const selectedKey = selected < 0 ? null : getItemKey(items[selected]!, selected);
    const anchor = manualAnchor.current;
    manualAnchor.current = null;
    let top = first;
    if (anchor && anchor.key === selectedKey) {
      top = anchor.first;
    } else if (selected >= first && selected < end) {
      top = Math.max(first, selected + 1 - Math.max(1, Math.floor(available / rowPx)));
    } else if (rowLines < previous.lines) {
      manualAnchor.current = { key: selectedKey, first };
    }
    last.top = top * rowPx;
    // A hidden body takes its offset when its tab shows it again.
    if (body.clientHeight === 0) return;
    body.scrollTop = last.top;
    last.top = body.scrollTop;
    controlledScrollOffsetRef.current = { top: body.scrollTop, left: body.scrollLeft };
    scheduleVisibleRangeMeasure();
  }, [getItemKey, headerPx, isSelected, items, rowLines, rowPx, scheduleVisibleRangeMeasure]);
  const allRows = useMemo<VirtualRow[]>(
    () => {
      if (virtualize) return [];
      return Array.from({ length: items.length }, (_, index) => ({
        index,
        key: getItemKey(items[index]!, index),
        size: rowPx,
        start: headerPx + index * rowPx,
      }));
    },
    [getItemKey, headerPx, items, rowPx, virtualize],
  );
  const virtualRows = virtualize
    ? (rowVirtualizer.getVirtualItems() as VirtualRow[])
    : allRows;
  const totalHeight = virtualize
    ? rowVirtualizer.getTotalSize()
    : headerPx + items.length * rowPx;
  const bodyAfterHeight = bodyAfter ? WEB_CELL_HEIGHT * 6 : 0;
  const horizontalScrollEnabled = showHorizontalScrollbar
    && hasMeaningfulTableHorizontalOverflow(tableWidth, viewportWidth, columnGap);
  const freezeFirstColumn = tableFreezesFirstColumn({
    freezeFirstColumn: freezeFirstColumnProp, columns, columnGap, horizontalPadding, viewportWidth,
    overflows: horizontalScrollEnabled,
  });
  // A table that pins by default pins once scrolled: unscrolled nothing is under
  // its first column, so a pane dragged or resized at rest draws no sticky cells.
  const pinned = freezeFirstColumn && (freezeFirstColumnProp === true || frozenScrollLeft > 0);
  // Pinned from a scroll that came before it, it starts where the body is.
  useLayoutEffect(() => {
    if (freezeFirstColumn) setFrozenScrollLeft(bodyElementRef.current?.scrollLeft ?? 0);
  }, [freezeFirstColumn]);
  const scrollContentWidth = horizontalScrollEnabled
    || !fillAvailableWidth
    ? Math.max(1, tableWidth * WEB_CELL_WIDTH)
    : "100%";
  const reportViewportWidthRef = useRef(onViewportWidthChange);
  reportViewportWidthRef.current = onViewportWidthChange;
  const measureViewportWidth = useCallback(() => {
    const element = bodyElementRef.current;
    const nextValue = element ? toCellX(element.clientWidth) : 0;
    setViewportWidth((current) => current === nextValue ? current : nextValue);
    // The table fits its columns to this width: a column that would be cut at the edge leaves whole.
    if (nextValue > 0) reportViewportWidthRef.current?.(nextValue);
  }, []);
  const scheduleViewportWidthMeasure = useRafCallback(measureViewportWidth);
  // The pane's scroll request (below), placed again when the body shows another number of rows.
  const placeScrollRequestRef = useRef<() => void>(() => {});
  // Which columns the body's edges cut (below), read again whenever the body changes size.
  const measureCutColumnsRef = useRef<(sync: boolean) => void>(() => {});
  // Measured before the first paint, so the table is never drawn with columns it is about to give up.
  useLayoutEffect(measureViewportWidth, [measureViewportWidth]);

  useEffect(() => {
    measureViewportWidth();
    scheduleVisibleRangeMeasure();
    const element = bodyElementRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const last = lastScrollRef.current;
      const reopened = last.hidden && element.clientHeight > 0;
      last.hidden = element.clientHeight === 0;
      if (reopened && (element.scrollTop !== last.top || element.scrollLeft !== last.left)) {
        // WebKit drops the offset of a body its tab hid: back on that tab, it is where the reader left it.
        element.scrollTo(last.left, last.top);
        controlledScrollOffsetRef.current = { top: element.scrollTop, left: element.scrollLeft };
      }
      // Before this frame paints, so the row asked for never shows off its place.
      placeScrollRequestRef.current();
      scheduleViewportWidthMeasure();
      scheduleVisibleRangeMeasure();
      measureCutColumnsRef.current(false);
    };
    // While the pointer resizes the pane, its columns stretch by CSS and the
    // pane renders the table at the new size a few times a second; measuring
    // on every cell the body crosses would render it once per cell. It is
    // measured once the resize ends, a frame after its layout lands.
    let measureAfterResize = false;
    const observer = new ResizeObserver(() => {
      if (isLiveResizing()) measureAfterResize = true;
      else measure();
    });
    const stopListening = onLiveResizeEnd(() => {
      if (!measureAfterResize) return;
      measureAfterResize = false;
      measure();
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      stopListening();
    };
  }, [measureViewportWidth, scheduleViewportWidthMeasure, scheduleVisibleRangeMeasure]);

  useEffect(() => {
    scheduleVisibleRangeMeasure();
  }, [items.length, scheduleVisibleRangeMeasure, visibleRangeKey]);

  // Rows sit on a whole-cell grid, so the offset is computed in rows and only
  // then converted to pixels. Letting the virtualizer scroll by pixels landed
  // mid-row and clipped the first and last visible rows into slivers.
  // Its height too: a new text size shows another number of them in the same body.
  const placeScrollRequest = useCallback(() => {
    const element = bodyElementRef.current;
    if (!element || lastScrollRef.current.hidden || scrollToIndex == null || items.length === 0) return;
    const viewportRows = Math.max(1, Math.floor((element.clientHeight - tableHeaderPx()) / rowPx));
    const key = `${scrollToIndex}:${scrollToIndexFrom ?? ""}:${scrollToIndexVersion}:${scrollToIndexAlign}`;
    // A row only brought into view keeps its place in a body that changes height.
    const placedRows = scrollToIndexAlign === "nearest" ? 0 : viewportRows;
    if (!scrollRequestDue(placedScrollRef.current, key, placedRows)) return;
    const targetIndex = Math.max(0, Math.min(scrollToIndex, items.length - 1));
    const currentTop = toCellY(element.scrollTop, rowPx);
    const nextTop = resolveDataTableScrollTop(targetIndex, currentTop, viewportRows, items.length, scrollToIndexAlign, scrollToIndexFrom);
    if (nextTop !== currentTop) {
      element.scrollTop = nextTop * rowPx;
      // A controlled scroll is navigation requested by the app. Reporting it
      // as user activity makes panes such as options stop following the spot
      // price before the user has touched the table. Remember the actual
      // (possibly clamped) offset to recognize the ensuing native scroll event.
      controlledScrollOffsetRef.current = { top: element.scrollTop, left: element.scrollLeft };
      lastScrollRef.current.top = element.scrollTop;
      scheduleControlledScrollActivity();
    }
    placedScrollRef.current = { key, viewportRows: placedRows, released: false };
    scheduleVisibleRangeMeasure();
  }, [
    items.length,
    rowPx,
    scrollToIndex,
    scrollToIndexAlign,
    scrollToIndexFrom,
    scrollToIndexVersion,
    scheduleControlledScrollActivity,
    scheduleVisibleRangeMeasure,
  ]);
  placeScrollRequestRef.current = placeScrollRequest;
  useEffect(() => {
    if (scrollToIndex == null || items.length === 0) {
      placedScrollRef.current = null;
      if (items.length === 0 && bodyElementRef.current) {
        // Loading a different dataset removes the rows and the browser clamps
        // the old vertical offset to zero. Treat that ensuing scroll like our
        // own centering, so it cannot become a user's manual selection lock.
        controlledScrollOffsetRef.current = {
          top: 0,
          left: bodyElementRef.current.scrollLeft,
        };
      }
      return;
    }
    placeScrollRequest();
  }, [items.length, placeScrollRequest, scrollToIndex]);

  useScrollBoxHandle(
    headerScrollRef,
    bodyElementRef,
    headerHorizontal.bar,
    headerVertical.bar,
    { headerOnly: true },
  );
  useScrollBoxHandle(
    scrollRef,
    bodyElementRef,
    bodyHorizontal.bar,
    bodyVertical.bar,
    { viewportTopInsetPx: headerPx, rowPx },
  );
  // The terminal table body is a ScrollBox the pane scroll keys already reach;
  // this is the same for the desktop one. A table with a cursor takes the keys
  // first, so only a table without one is scrolled by them.
  useRegisterPaneScrollBox(scrollRef, { enabled: true });

  useEffect(() => {
    headerHorizontal.bar.visible = false;
    bodyHorizontal.bar.visible = horizontalScrollEnabled;
    if (!horizontalScrollEnabled) {
      if (bodyElementRef.current) bodyElementRef.current.scrollLeft = 0;
    }
  }, [bodyHorizontal.bar, headerHorizontal.bar, horizontalScrollEnabled]);

  const overflowEdges = useHorizontalScrollEdges(bodyElementRef, [horizontalScrollEnabled]);
  // Every column drawn at the reader's asking: the first one the fit had left out is scrolled into view, whole,
  // past a frozen first column.
  const scrolledToColumnRef = useRef(scrollToColumn?.version);
  useLayoutEffect(() => {
    if (!scrollToColumn || scrolledToColumnRef.current === scrollToColumn.version) return;
    const body = bodyElementRef.current;
    const index = columns.findIndex((column) => column.id === scrollToColumn.id);
    const cells = body ? [...body.querySelectorAll<HTMLElement>('[data-gloom-role="data-table-header-cell"]')] : [];
    const cell = cells[index];
    if (!body || !cell || !horizontalScrollEnabled) return;
    scrolledToColumnRef.current = scrollToColumn.version;
    // Read off the page as it is laid out, before any scroll: the table's inset is where its first column starts,
    // and what stays in place ends where the second one does.
    const bounds = body.getBoundingClientRect();
    const rect = cell.getBoundingClientRect();
    const inset = (cells[0]?.getBoundingClientRect().left ?? bounds.left) - bounds.left;
    const stays = freezeFirstColumn && index > 0 && cells[1] ? cells[1].getBoundingClientRect().left - bounds.left : inset;
    if (openAtEnd) {
      // A table read from its end keeps its last columns in view, as they were, and slides left no further than
      // puts the column's left edge beside what stays.
      const maxLeft = Math.max(0, body.scrollWidth - body.clientWidth);
      body.scrollLeft = Math.min(maxLeft, body.scrollLeft + rect.left - bounds.left - stays);
      return;
    }
    const overRight = rect.right - (bounds.left + body.clientWidth);
    // No further than puts its left edge beside what stays (the frozen column, or the table's own edge).
    if (overRight > 0) body.scrollLeft += Math.min(overRight + inset, rect.left - bounds.left - stays);
  }, [columns, freezeFirstColumn, horizontalScrollEnabled, openAtEnd, scrollToColumn]);
  // The columns the body's edges cut, read off the page as the terminal reads them off its viewport: a name reads on
  // into the next column's blank only where both show whole (tableCellSpill), so a name beside a column half out of
  // view keeps its ellipsis in view. Null while every column shows whole. The body cuts columns where the table
  // scrolls sideways, and where it does not but its columns are as wide as the body or wider: tracks kept at their
  // set widths (`fillAvailableWidth={false}`) run past it, scrolling or not.
  const columnsMayBeCut = horizontalScrollEnabled || tableWidth >= viewportWidth;
  const [cutColumns, setCutColumns] = useState<readonly boolean[] | null>(null);
  const cutColumnsRef = useRef(cutColumns);
  const measuredScrollLeftRef = useRef<number | null>(null);
  const measureCutColumns = useCallback((sync: boolean) => {
    const body = bodyElementRef.current;
    let next: boolean[] | null = null;
    // A table narrower than its body reads nothing off the page: every column of it shows whole.
    if (body && columnsMayBeCut) {
      measuredScrollLeftRef.current = body.scrollLeft;
      const left = body.getBoundingClientRect().left + body.clientLeft;
      const right = left + body.clientWidth;
      const cut = Array.from(body.querySelectorAll<HTMLElement>('[data-gloom-role="data-table-header-cell"]'), (cell) => {
        const rect = cell.getBoundingClientRect();
        // Half a pixel either way is the page rounding a column that shows whole.
        return rect.left < left - 0.5 || rect.right > right + 0.5;
      });
      if (cut.includes(true)) next = cut;
    }
    const current = cutColumnsRef.current;
    if (current === next || (current && next && current.length === next.length && current.every((value, index) => value === next[index]))) return;
    cutColumnsRef.current = next;
    // From a scroll, before the frame shows a name running on under the edge.
    if (sync) flushSync(() => setCutColumns(next));
    else setCutColumns(next);
  }, [columnsMayBeCut]);
  measureCutColumnsRef.current = measureCutColumns;
  // Set only on a change: a state update from a layout effect costs the render a second commit.
  useLayoutEffect(() => { measureCutColumns(false); }, [columns, gridTemplateColumns, measureCutColumns, pinned, viewportWidth]);
  // A frozen first column already covers what scrolls under it, so the left
  // fade starts past it and its gap.
  const [frozenEdgePx, setFrozenEdgePx] = useState(0);
  useLayoutEffect(() => {
    const body = bodyElementRef.current;
    const frozenCell = pinned && overflowEdges.start
      ? body?.querySelector<HTMLElement>('[data-gloom-role="data-table-header-cell"]')
      : null;
    // The gap after it is the next column's margin, as laid out.
    const following = frozenCell?.nextElementSibling;
    const gap = following ? parseFloat(following.ownerDocument.defaultView?.getComputedStyle(following).marginLeft ?? "") || 0 : 0;
    const next = frozenCell && body
      ? Math.max(0, frozenCell.getBoundingClientRect().right - body.getBoundingClientRect().left + gap)
      : 0;
    // Set only on a change: a state update from a layout effect costs the render a second commit.
    if (next !== frozenEdgePx) setFrozenEdgePx(next);
  }, [columnGap, columns, pinned, frozenEdgePx, overflowEdges.start, viewportWidth]);

  const rootStyle: CSSProperties = {
    position: "relative",
    display: "flex",
    flexDirection: "column",
    // A table set inline in a page is as tall as its header and rows.
    flex: fitRows ? "0 0 auto" : "1 1 0px",
    width: "100%",
    minWidth: 0,
    minHeight: 0,
    backgroundColor: CSS_BG,
    overflow: "hidden",
    // Its width comes from where it sits, never from its columns. When the
    // columns overflow, the content is laid out at their full width; in a box
    // that sizes to its content (a pane's side beside a sidebar), that widened
    // the box until they fit, which turned the scrolling off and narrowed it
    // again: a measure and a render every frame, at rest.
    contain: "inline-size",
  };
  const tableTopNode = tableTop?.(columns);
  const headerTop = tableTopNode ? "var(--cell-h)" : 0;
  const bodyScrollerStyle: CSSProperties = {
    width: "100%",
    // What is kept to the columns in view (a section header's action) measures the body in `cqw`.
    containerType: "inline-size",
    flex: fitRows ? "0 0 auto" : "1 1 0px",
    minWidth: 0,
    minHeight: 0,
    overflowX: horizontalScrollEnabled ? "auto" : "hidden",
    overflowY: fitRows ? "hidden" : "auto",
    backgroundColor: CSS_BG,
    // The table runs to the pane footer. A partly visible last row is how every
    // scrolling list reads; trimming the viewport to whole rows left a blank
    // strip above the footer, and a half row over it after a trackpad scroll.
  };

  return (
    <div ref={rootElementRef} role="group" aria-label={t("Data table")} data-gloom-role="data-table" data-gloom-ui-node={semanticNodeId ?? undefined} style={rootStyle}>
      {tableTopNode ? (
        <div
          data-gloom-role="data-table-top"
          style={{
            flex: "0 0 auto",
            padding: "0 var(--cell-w)",
            color: CSS_TEXT,
            height: "var(--cell-h)",
            lineHeight: "var(--cell-h)",
            whiteSpace: "pre",
            overflow: "hidden",
          }}
        >
          {tableTopNode}
        </div>
      ) : null}
      <div
        ref={bodyElementRef}
        data-gloom-role="data-table-body-scroll"
        data-gloom-scrollbar-x={
          horizontalScrollEnabled && bodyHorizontal.visible
            ? "visible"
            : "hidden"
        }
        data-gloom-scrollbar-y={bodyVertical.visible ? "visible" : "hidden"}
        data-gloom-scrollbar-active={scrollbarActive ? "true" : undefined}
        style={bodyScrollerStyle}
        onMouseDown={() => {
          focusPane();
          onTableMouseDown?.({});
        }}
        onScroll={(event) => {
          markScrollbarActive();
          if (freezeFirstColumn) {
            const left = event.currentTarget.scrollLeft;
            // Pinning on the first scroll away draws before that frame shows the column leaving.
            if (!pinned && left > 0) flushSync(() => setFrozenScrollLeft(left));
            else setFrozenScrollLeft(left);
          }
          // A scroll down or up moves no column past an edge: only a sideways one is measured.
          if (columnsMayBeCut && event.currentTarget.scrollLeft !== measuredScrollLeftRef.current) measureCutColumns(true);
          const controlledOffset = controlledScrollOffsetRef.current;
          controlledScrollOffsetRef.current = null;
          const { scrollTop, scrollLeft, scrollHeight, clientHeight } = event.currentTarget;
          // The reset of a hidden body is no scroll: it comes before the body is measured in view again.
          if (clientHeight === 0 || lastScrollRef.current.hidden) return;
          const movedByLayout = isLayoutScroll(lastScrollRef.current.top, scrollTop, scrollHeight - clientHeight);
          lastScrollRef.current.top = scrollTop;
          lastScrollRef.current.left = scrollLeft;
          if (controlledOffset
            && scrollTop === controlledOffset.top
            && scrollLeft === controlledOffset.left) {
            scheduleVisibleRangeMeasure();
            return;
          }
          if (movedByLayout) {
            scheduleControlledScrollActivity();
            return;
          }
          manualAnchor.current = null;
          if (placedScrollRef.current) placedScrollRef.current.released = true;
          scheduleBodyScrollActivity();
        }}
        onWheel={() => {
          controlledScrollOffsetRef.current = null;
          markScrollbarActive();
        }}
        onTouchMove={() => { controlledScrollOffsetRef.current = null; }}
      >
        <div
          ref={contentElementRef}
          data-gloom-role="data-table-scroll-content"
          style={{
            position: "relative",
            width: scrollContentWidth,
            height: items.length > 0 ? totalHeight + bodyAfterHeight : "100%",
            minHeight: WEB_CELL_HEIGHT,
          }}
        >
          {showsHeader && <WebDataTableHeader
            columns={columns}
            freezeFirstColumn={pinned}
            scrollLeft={frozenScrollLeft}
            viewportWidth={pinned && frozenScrollLeft > 0 ? viewportWidth : 0}
            columnGap={columnGap}
            horizontalPadding={horizontalPadding}
            focusPane={focusPane}
            onTableMouseDown={onTableMouseDown}
            gridTemplateColumns={gridTemplateColumns}
            onHeaderClick={onHeaderClick}
            onMovableHeaderPress={onColumnMove ? pressMovableHeader : undefined}
            anchoredColumns={anchoredColumns}
            draggedColumn={columnDrag?.from ?? null}
            sortColumnId={sortColumnId}
            sortDirection={sortDirection}
          />}
          {columnDrag?.dropLeft != null ? (
            <div
              data-gloom-role="data-table-drop-indicator"
              aria-hidden="true"
              style={{ left: columnDrag.dropLeft }}
            />
          ) : null}
          {rowDrag?.dropTop != null ? (
            <div
              data-gloom-role="data-table-row-drop-indicator"
              aria-hidden="true"
              style={{ top: rowDrag.dropTop }}
            />
          ) : null}
          {items.length === 0 ? (
            emptyContent ?? (
              <EmptyBody body={bodyElementRef}>
                <EmptyState title={emptyStateTitle} hint={emptyStateHint} actions={emptyStateActions} example={emptyStateExample} />
              </EmptyBody>
            )
          ) : measurePerf(
            "data-table.desktop.render-virtual-rows",
            () =>
              virtualRows.map((row) => {
                const item = items[row.index];
                if (!item) return null;
                const selected = isSelected(item, row.index);
                const itemKey = getItemKey(item, row.index);
                const renderRow = (item: T) => (
                  <WebDataTableRow<T, C>
                    key={itemKey}
                    rowSize={row.size}
                    rowStart={row.start}
                    index={row.index}
                    item={item}
                    itemKey={itemKey}
                    columns={columns}
                    freezeFirstColumn={pinned}
                    scrollLeft={frozenScrollLeft}
                    // Only a frozen first column scrolled past places itself by it: every
                    // other row stays memoized when the viewport changes width.
                    viewportWidth={pinned && frozenScrollLeft > 0 ? viewportWidth : 0}
                    cutColumns={cutColumns}
                    columnGap={columnGap}
                    horizontalPadding={horizontalPadding}
                    focusPane={focusPane}
                    onTableMouseDown={onTableMouseDown}
                    gridTemplateColumns={gridTemplateColumns}
                    onActivateRow={onActivate ? activateRow : undefined}
                    onRowContextMenu={onRowContextMenu}
                    onRowHover={onRowHover}
                    onRowMouseDown={onRowMouseDown}
                    onSelectRow={selectRow}
                    getRowBackgroundColor={getRowBackgroundColor}
                    renderCell={renderCell}
                    reportTextColumns={reportTextColumns}
                    renderSectionHeader={renderSectionHeader}
                    rowContextMenuSurface={rowContextMenuSurface}
                    rowVersion={getRowVersion?.(item, row.index)}
                    selected={selected}
                    dragged={rowDrag?.key === itemKey}
                    selectedTextOverridesCellColor={selectedTextOverridesCellColor}
                  />
                );
                return rowSource ? <ObservedTableRow key={itemKey} item={item} source={rowSource}>{renderRow}</ObservedTableRow> : renderRow(item);
              }),
            {
              columnCount: columns.length,
              itemCount: items.length,
              paneId: paneInstanceId,
              renderedCount: virtualRows.length,
              virtualize,
            },
          )}
          {items.length > 0 && bodyAfter ? (
            <div
              data-gloom-role="data-table-body-after"
              style={{
                position: "absolute",
                top: totalHeight,
                left: 0,
                width: "100%",
                minHeight: bodyAfterHeight,
              }}
            >
              {bodyAfter}
            </div>
          ) : null}
        </div>
      </div>
      {horizontalScrollEnabled && overflowEdges.start ? (
        <div
          data-gloom-role="data-table-overflow-fade"
          data-gloom-edge="left"
          style={overflowFadeStyle("left", frozenEdgePx, overflowEdges.scrollbarBottom, headerTop)}
        />
      ) : null}
      {horizontalScrollEnabled && overflowEdges.end ? (
        <div
          data-gloom-role="data-table-overflow-fade"
          data-gloom-edge="right"
          style={overflowFadeStyle("right", overflowEdges.scrollbarRight, overflowEdges.scrollbarBottom, headerTop)}
        />
      ) : null}
      {horizontalScrollEnabled && overflowEdges.end && items.length ? (
        <button type="button" aria-label={t("Show more columns")} onClick={() => {
          const body = bodyElementRef.current;
          if (!body) return;
          focusPane();
          const bounds = body.getBoundingClientRect();
          const visibleRight = bounds.left + body.clientWidth;
          const next = [...body.querySelectorAll<HTMLElement>('[data-gloom-role="data-table-header-cell"]')]
            .map((cell) => cell.getBoundingClientRect()).find((cell) => cell.right > visibleRight + 1 && cell.left > bounds.left + frozenEdgePx + 1);
          body.scrollLeft += next ? next.left - bounds.left - frozenEdgePx : body.clientWidth - frozenEdgePx;
        }} style={{ position: "absolute", insetInlineEnd: overflowEdges.scrollbarRight, top: headerTop, zIndex: 4,
          cursor: "pointer", border: 0, height: headerPx, background: CSS_PANEL, color: CSS_TEXT_DIM, font: "inherit" }}>
          More
        </button>
      ) : null}
    </div>
  );
}

/**
 * An empty table's message, as wide as the body shows: it stays in view
 * however wide the columns scroll. Read from the body's laid-out width, and
 * set on the element, so a resize does not render the table.
 */
function EmptyBody({ body, children }: { body: RefObject<HTMLDivElement | null>; children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const element = ref.current, scroller = body.current;
    if (!element || !scroller) return;
    const fit = () => {
      element.style.width = scroller.clientWidth > 0 ? `${scroller.clientWidth}px` : "100%";
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fit);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [body]);
  return (
    <div
      ref={ref}
      data-gloom-role="data-table-empty"
      style={{
        maxWidth: "100%",
        boxSizing: "border-box",
        position: "sticky",
        left: 0,
        padding: `${WEB_CELL_HEIGHT}px ${WEB_CELL_WIDTH}px`,
        color: CSS_TEXT_DIM,
        lineHeight: "var(--cell-h)",
      }}
    >
      {children}
    </div>
  );
}
