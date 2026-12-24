import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useNativeRenderer, type ScrollBoxRenderable } from "../../../../ui";
import { capturePointerDrag, releasePointerDrag } from "../../../../ui/pointer-drag";
import { useShortcut } from "../../../../react/input";
import { useDoubleClickActivation } from "../../../use-double-click-activation";
import { COLUMN_DRAG_THRESHOLD_CELLS } from "../column-order";
import { ROW_CLICK_WOBBLE_MS, rowDropBoundary, rowMove, rowSectionAt } from "../row-order";
import type { DataTableRowReorder } from "../types";

/** How often a row held at the body's first or last line scrolls it by one, once held there for a few of these: dropped sooner, it lands on that line. */
const AUTO_SCROLL_MS = 60;
const AUTO_SCROLL_AFTER_TICKS = 4;

/** A row being dragged, by its key: rows may move under it. `boundary` is the gap it would drop into, null where it would stay. */
interface RowDrag {
  key: string;
  boundary: number | null;
}

/** A press on a row that may become a drag of it, or a selection of its text. */
interface RowPress {
  key: string;
  startX: number;
  startY: number;
  pointerY: number;
  startedAt: number;
  farthest: number;
  state: "pressed" | "dragging" | "text";
}

interface RowPointerEvent {
  x?: number;
  y?: number;
  button?: number;
  detail?: number;
  preventDefault?: () => void;
  stopPropagation?: () => void;
}

/**
 * A press on a row selects it at once, and once let go where it was counts as a click (a second one opens the row).
 * Moved down or up instead it drags the row, which takes the place of the one under the pointer; moved along the
 * row it selects its text. The body hears the pointer: its rows come and go as it scrolls.
 */
export function useRowDrag<T>({ scrollRef, items, getItemKey, rowReorder, onActivate }: {
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  items: readonly T[];
  getItemKey: (item: T, index: number) => string;
  rowReorder?: DataTableRowReorder<T>;
  onActivate?: (item: T, index: number) => void;
}) {
  const nativeRenderer = useNativeRenderer();
  const [drag, setDrag] = useState<RowDrag | null>(null);
  const pressRef = useRef<RowPress | null>(null);
  const latest = useRef({ items, getItemKey, rowReorder });
  latest.current = { items, getItemKey, rowReorder };
  const indexOfKey = (key: string) => latest.current.items.findIndex((item, index) => latest.current.getItemKey(item, index) === key);
  const click = useDoubleClickActivation<string>({
    onActivate: onActivate && ((key) => {
      const index = indexOfKey(key);
      if (index >= 0) onActivate(latest.current.items[index]!, index);
    }),
  });

  /** Where the row is, and the row under the pointer in its section, whose place it takes; null once it has left the table. */
  const placeOf = useCallback((press: RowPress) => {
    const { items: rows, rowReorder: reorder } = latest.current;
    const body = scrollRef.current;
    const from = indexOfKey(press.key);
    const section = reorder ? rowSectionAt(rows, from, reorder.sectionOf) : null;
    if (!section || !body?.viewport) return null;
    // Read as if the drop line took no room, so a pointer back where it pressed is back on its row.
    const under = press.pointerY - (body.viewport.y ?? 0) + body.scrollTop;
    return { from, section, to: Math.max(section.start, Math.min(section.end - 1, under)) };
  }, [scrollRef]);

  const end = useCallback(() => {
    if (pressRef.current?.state === "dragging") releasePointerDrag(nativeRenderer);
    pressRef.current = null;
    setDrag(null);
  }, [nativeRenderer]);

  const show = useCallback(() => {
    const press = pressRef.current;
    if (press?.state !== "dragging") return;
    const place = placeOf(press);
    if (!place) {
      end();
      return;
    }
    const next = { key: press.key, boundary: rowDropBoundary(place.from, place.to) };
    setDrag((current) => current?.key === next.key && current.boundary === next.boundary ? current : next);
  }, [end, placeOf]);

  // Rows added, removed or moved while one is dragged: the line keeps to the pointer, and a row that left is let go.
  useLayoutEffect(show, [items, rowReorder, show]);

  /** Whether the press waits for its release: a row that moves. */
  const pressRow = useCallback((key: string, index: number, event: RowPointerEvent): boolean => {
    end();
    const { items: rows, rowReorder: reorder } = latest.current;
    if (!reorder || (event.button ?? 0) !== 0 || typeof event.x !== "number" || typeof event.y !== "number") return false;
    if (rows[index] === undefined || reorder.sectionOf(rows[index]!, index) === null) return false;
    pressRef.current = {
      key, startX: event.x, startY: event.y, pointerY: event.y, startedAt: performance.now(), farthest: 0, state: "pressed",
    };
    return true;
  }, [end]);

  const onMouseDrag = useCallback((event: RowPointerEvent) => {
    const press = pressRef.current;
    if (!press || press.state === "text" || typeof event.x !== "number" || typeof event.y !== "number") return;
    const rows = Math.abs(event.y - press.startY);
    press.farthest = Math.max(press.farthest, rows);
    if (press.state === "pressed") {
      if (rows === 0) {
        if (Math.abs(event.x - press.startX) >= COLUMN_DRAG_THRESHOLD_CELLS) press.state = "text";
        return;
      }
      const blocked = latest.current.rowReorder?.onBlocked;
      if (blocked) {
        // Its text goes on being selected; the row stays.
        if (rows < COLUMN_DRAG_THRESHOLD_CELLS) return;
        press.state = "text";
        blocked();
        return;
      }
      press.state = "dragging";
      const body = scrollRef.current;
      nativeRenderer.clearSelection?.();
      // The press began a selection of the row's text, which scrolls the body on its own near an edge, from this move too.
      queueMicrotask(() => body?.stopAutoScroll?.());
      capturePointerDrag(nativeRenderer, body);
    }
    press.pointerY = event.y;
    event.preventDefault?.();
    event.stopPropagation?.();
    show();
  }, [nativeRenderer, scrollRef, show]);

  const onMouseUp = useCallback((event: RowPointerEvent) => {
    const press = pressRef.current;
    if (!press) return;
    const moved = press.farthest >= COLUMN_DRAG_THRESHOLD_CELLS
      || (press.farthest > 0 && performance.now() - press.startedAt >= ROW_CLICK_WOBBLE_MS);
    if (typeof event.y === "number") press.pointerY = event.y;
    const place = moved && press.state === "dragging" ? placeOf(press) : null;
    end();
    if (press.state === "text") return;
    const { items: rows, getItemKey: keyOf, rowReorder: reorder } = latest.current;
    if (!moved) {
      click(press.key, press.key, event);
      return;
    }
    event.preventDefault?.();
    event.stopPropagation?.();
    if (press.state === "pressed") reorder?.onBlocked?.();
    const move = place && rowMove(rows, place.from, place.to, keyOf);
    if (move) reorder?.onMove(...move);
  }, [click, end, placeOf]);

  const dragging = drag !== null;
  // A release that never came (let go outside the window) ends at the next move with no button held, the next
  // press or the terminal losing focus, and moves nothing.
  const onMouseMove = useCallback(() => {
    if (pressRef.current) end();
  }, [end]);
  useEffect(() => {
    if (!dragging || typeof nativeRenderer?.on !== "function") return;
    nativeRenderer.on("blur", end);
    return () => nativeRenderer.off("blur", end);
  }, [dragging, end, nativeRenderer]);
  useShortcut((event) => {
    if (event.name !== "escape" || pressRef.current?.state !== "dragging") return;
    event.preventDefault?.();
    event.stopPropagation?.();
    end();
  }, { enabled: dragging, phase: "capture" });
  // Held on the first or last line, or past it, the row scrolls the rows under it.
  useEffect(() => {
    if (!dragging) return;
    let held = 0;
    const timer = setInterval(() => {
      const press = pressRef.current;
      const body = scrollRef.current;
      if (press?.state !== "dragging" || !body?.viewport) return;
      const line = press.pointerY - (body.viewport.y ?? 0);
      const { height } = body.viewport;
      const before = body.scrollTop;
      const section = placeOf(press)?.section;
      // No further than shows the end of its section, the drop line with it.
      const step = !section ? 0 : line <= 0 && before > section.start ? -1
        : line >= height - 1 && before + height < section.end + 1 ? 1 : 0;
      held = step === 0 ? 0 : held + 1;
      if (held > AUTO_SCROLL_AFTER_TICKS) body.scrollTo(before + step);
    }, AUTO_SCROLL_MS);
    return () => clearInterval(timer);
  }, [dragging, placeOf, scrollRef]);
  useEffect(() => end, [end]);

  return { drag, pressRow, followScroll: show, bodyHandlers: { onMouseDrag, onMouseUp, onMouseDragEnd: onMouseUp, onMouseMove } };
}
