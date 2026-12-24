import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type RefObject } from "react";
import type { DataTableRowReorder } from "../../../components/ui/data-table/types";
import { columnDropIndex } from "../../../components/ui/data-table/column-order";
import { rowMove, rowSectionAt } from "../../../components/ui/data-table/row-order";
import { WEB_CELL_HEIGHT } from "../../../theme/font-scale";
import { tableHeaderPx } from "./dom";
import { trackPointerDrag } from "./pointer-drag";

/** A row being dragged, by its key: rows may move under it. `dropTop` is where the drop line stands in the table's content, null where the row would stay. */
export interface WebRowDrag {
  key: string;
  dropTop: number | null;
}

/** A press on a row, which selected it already, drags it to another place in its section. */
export function useWebRowDrag<T>({ contentRef, bodyRef, items, getItemKey, rowReorder }: {
  contentRef: RefObject<HTMLDivElement | null>;
  bodyRef: RefObject<HTMLDivElement | null>;
  items: readonly T[];
  getItemKey: (item: T, index: number) => string;
  rowReorder?: DataTableRowReorder<T>;
}) {
  const [drag, setDrag] = useState<WebRowDrag | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const redrawRef = useRef<(() => void) | null>(null);
  const latest = useRef({ items, getItemKey, rowReorder });
  latest.current = { items, getItemKey, rowReorder };
  useEffect(() => () => cleanupRef.current?.(), []);
  // Rows added, removed or moved while one is dragged: the line keeps to the pointer, and a row that left is let go.
  useLayoutEffect(() => { redrawRef.current?.(); }, [items, rowReorder]);

  const pressRow = useCallback((pressed: T, pressedIndex: number, event: ReactMouseEvent<HTMLElement>) => {
    cleanupRef.current?.();
    const reorder = latest.current.rowReorder;
    if (!reorder || event.button !== 0 || reorder.sectionOf(pressed, pressedIndex) === null) return;
    const key = latest.current.getItemKey(pressed, pressedIndex);
    /** Where the row is now, and the gap nearest the pointer in its section; null once it has left the table. */
    const measure = (pointerY: number) => {
      const { items: rows, getItemKey: keyOf, rowReorder: current } = latest.current;
      const from = rows.findIndex((item, index) => keyOf(item, index) === key);
      const section = current ? rowSectionAt(rows, from, current.sectionOf) : null;
      const content = contentRef.current?.getBoundingClientRect();
      if (!section || !content) return null;
      const gap = Math.round((pointerY - content.top - tableHeaderPx()) / WEB_CELL_HEIGHT);
      const boundary = Math.max(section.start, Math.min(section.end, gap));
      return { from, section, boundary, to: columnDropIndex(from, boundary) };
    };
    const show = (pointerY: number) => {
      const place = measure(pointerY);
      if (!place) {
        cleanupRef.current?.();
        return;
      }
      redrawRef.current = () => show(pointerY);
      const dropTop = place.to === null ? null : tableHeaderPx() + place.boundary * WEB_CELL_HEIGHT;
      setDrag((current) => current?.key === key && current.dropTop === dropTop ? current : { key, dropTop });
    };
    cleanupRef.current = trackPointerDrag(event, {
      axis: "y",
      bodyRef,
      startInsetPx: tableHeaderPx(),
      scrollsOn: (step) => {
        const body = bodyRef.current;
        const section = measure(event.clientY)?.section;
        if (!body || !section) return false;
        return step < 0 ? body.scrollTop > section.start * WEB_CELL_HEIGHT
          : body.scrollTop + body.clientHeight < tableHeaderPx() + section.end * WEB_CELL_HEIGHT;
      },
      onStart: () => {
        const blocked = latest.current.rowReorder?.onBlocked;
        blocked?.();
        return !blocked;
      },
      onDrag: show,
      onRelease: (pointerY, dragged) => {
        const place = dragged ? measure(pointerY) : null;
        const { items: rows, getItemKey: keyOf, rowReorder: current } = latest.current;
        const move = place && place.to !== null ? rowMove(rows, place.from, place.to, keyOf) : null;
        if (move) current?.onMove(...move);
      },
      onEnd: () => {
        cleanupRef.current = null;
        redrawRef.current = null;
        setDrag(null);
      },
    });
  }, [bodyRef, contentRef]);

  return { drag, pressRow };
}
