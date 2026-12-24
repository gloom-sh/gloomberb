import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type RefObject } from "react";
import { columnDropBoundary, columnDropIndex } from "../../../components/ui/data-table/column-order";
import { trackPointerDrag } from "./pointer-drag";

/** A header being dragged: the column's index, and where the drop line stands in the table's content (null where it would stay). */
export interface WebColumnDrag {
  from: number;
  dropLeft: number | null;
}

interface Span {
  start: number;
  end: number;
}

/** Where the line between two columns stands: in the middle of the gap, or just past the last column. */
function dropLineX(spans: readonly Span[], boundary: number): number | null {
  const before = spans[boundary - 1];
  const after = spans[boundary];
  if (before && after) return (before.end + after.start) / 2;
  const gap = spans.length > 1 ? Math.max(0, spans[1]!.start - spans[0]!.end) : 0;
  if (before) return before.end + gap / 2;
  if (after) return after.start - gap / 2;
  return null;
}

/** A press on a movable header: released where it was, it sorts as a click does. */
export function useWebColumnDrag({
  contentRef,
  bodyRef,
  anchoredColumns,
  onColumnMove,
  onHeaderClick,
}: {
  contentRef: RefObject<HTMLDivElement | null>;
  bodyRef: RefObject<HTMLDivElement | null>;
  anchoredColumns: number;
  onColumnMove?: (columnId: string, toIndex: number) => void;
  onHeaderClick?: (columnId: string) => void;
}) {
  const [drag, setDrag] = useState<WebColumnDrag | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const latest = useRef({ anchoredColumns, onColumnMove, onHeaderClick });
  latest.current = { anchoredColumns, onColumnMove, onHeaderClick };
  useEffect(() => () => cleanupRef.current?.(), []);

  const startPress = useCallback((columnId: string, from: number, event: ReactMouseEvent<HTMLElement>) => {
    cleanupRef.current?.();
    const measure = (pointerX: number) => {
      const cells = contentRef.current?.querySelectorAll<HTMLElement>(
        '[data-gloom-role="data-table-header-row"] > [data-gloom-role="data-table-header-cell"]',
      ) ?? [];
      const spans = [...cells].map((cell) => {
        const bounds = cell.getBoundingClientRect();
        return { start: bounds.left, end: bounds.right };
      });
      // A frozen first column stays put while the others scroll under it: nothing drops among those it covers.
      const frozenEnd = cells[0]?.style.position === "sticky" ? spans[0]?.end : undefined;
      return { spans, frozenEnd, boundary: columnDropBoundary(spans, pointerX, latest.current.anchoredColumns, frozenEnd) };
    };
    const show = (pointerX: number) => {
      const { spans, frozenEnd, boundary } = measure(pointerX);
      const content = contentRef.current?.getBoundingClientRect();
      const gapX = columnDropIndex(from, boundary) === null ? null : dropLineX(spans, boundary);
      const lineX = gapX === null || frozenEnd === undefined ? gapX : Math.max(gapX, frozenEnd);
      const dropLeft = lineX === null || !content ? null : lineX - content.left;
      setDrag((current) => current?.from === from && current.dropLeft === dropLeft ? current : { from, dropLeft });
    };
    cleanupRef.current = trackPointerDrag(event, {
      axis: "x",
      bodyRef,
      onDrag: show,
      onRelease: (pointerX, dragged) => {
        const { onColumnMove: move, onHeaderClick: sort } = latest.current;
        if (!dragged) {
          sort?.(columnId);
          return;
        }
        const to = columnDropIndex(from, measure(pointerX).boundary);
        if (to !== null) move?.(columnId, to);
      },
      onEnd: () => {
        cleanupRef.current = null;
        setDrag(null);
      },
    });
  }, [bodyRef, contentRef]);

  return { drag, startPress };
}
