import { type MouseEvent as ReactMouseEvent, type RefObject } from "react";
import { COLUMN_DRAG_THRESHOLD_PX } from "../../../components/ui/data-table/column-order";
import { hideDragShield, showDragShield } from "../host/drag-shield";
import { isImeComposing } from "../key-event";

/** How near the body's edge the pointer scrolls a longer table toward it while it drags, and how far each frame. */
const AUTO_SCROLL_EDGE_PX = 24;
const AUTO_SCROLL_STEP_PX = 8;

interface PointerDrag {
  /** The way the press drags: a column sideways, a row up and down. */
  axis: "x" | "y";
  bodyRef: RefObject<HTMLDivElement | null>;
  /** What covers the body's start: the header over the rows. */
  startInsetPx?: number;
  /** Whether scrolling on that way still brings a place to drop into view. */
  scrollsOn?: (step: number) => boolean;
  /** The press moved far enough to drag. False ends it here, as a release that does nothing. */
  onStart?: () => boolean;
  /** The pointer moved, or the table under it did. */
  onDrag: (pointer: number) => void;
  /** Let go; `dragged` is false for a press that never moved far enough. */
  onRelease: (pointer: number, dragged: boolean) => void;
  /** However it ended: let go, Esc, a release out of the window, another press. */
  onEnd: () => void;
}

/** Follows a press in a table that may become a drag, and scrolls the table while it is held near an edge. Returns what cancels it. */
export function trackPointerDrag(
  event: ReactMouseEvent<HTMLElement>,
  { axis, bodyRef, startInsetPx = 0, scrollsOn, onStart, onDrag, onRelease, onEnd }: PointerDrag,
): () => void {
  const at = (mouse: { clientX: number; clientY: number }) => axis === "x" ? mouse.clientX : mouse.clientY;
  const start = at(event);
  let pointer = start;
  let dragging = false;
  let frame = 0;
  const autoScroll = () => {
    frame = requestAnimationFrame(autoScroll);
    const body = bodyRef.current;
    if (!body || (axis === "x" ? body.scrollWidth <= body.clientWidth : body.scrollHeight <= body.clientHeight)) return;
    const bounds = body.getBoundingClientRect();
    const [first, last] = axis === "x" ? [bounds.left, bounds.right] : [bounds.top + startInsetPx, bounds.bottom];
    const past = Math.max(first + AUTO_SCROLL_EDGE_PX - pointer, pointer - last + AUTO_SCROLL_EDGE_PX);
    if (past <= 0) return;
    // Rows scroll the slower the farther from the edge, which leaves time to drop on the first or last one in view.
    const speed = axis === "x" ? AUTO_SCROLL_STEP_PX : Math.ceil(AUTO_SCROLL_STEP_PX * Math.min(1, past / AUTO_SCROLL_EDGE_PX));
    const step = pointer < first + AUTO_SCROLL_EDGE_PX ? -speed : speed;
    if (scrollsOn?.(step) === false) return;
    const side = axis === "x" ? "scrollLeft" : "scrollTop";
    const before = body[side];
    body[side] = before + step;
    if (body[side] !== before) onDrag(pointer);
  };
  const cleanup = () => {
    document.removeEventListener("mousemove", handleMove, true);
    document.removeEventListener("mouseup", handleUp, true);
    window.removeEventListener("keydown", handleKey, true);
    window.removeEventListener("blur", cleanup);
    cancelAnimationFrame(frame);
    if (dragging) hideDragShield();
    onEnd();
  };
  const handleMove = (moveEvent: MouseEvent) => {
    if (moveEvent.buttons === 0) {
      cleanup();
      return;
    }
    pointer = at(moveEvent);
    if (!dragging) {
      if (Math.abs(pointer - start) < COLUMN_DRAG_THRESHOLD_PX) return;
      if (onStart?.() === false) {
        cleanup();
        return;
      }
      dragging = true;
      showDragShield();
      frame = requestAnimationFrame(autoScroll);
    }
    moveEvent.preventDefault();
    onDrag(pointer);
  };
  const handleUp = (upEvent: MouseEvent) => {
    pointer = at(upEvent);
    const dragged = dragging;
    cleanup();
    onRelease(pointer, dragged);
  };
  const handleKey = (keyEvent: KeyboardEvent) => {
    if (keyEvent.key !== "Escape" || !dragging || isImeComposing(keyEvent)) return;
    keyEvent.preventDefault();
    keyEvent.stopPropagation();
    cleanup();
  };
  document.addEventListener("mousemove", handleMove, true);
  document.addEventListener("mouseup", handleUp, true);
  window.addEventListener("keydown", handleKey, true);
  window.addEventListener("blur", cleanup);
  return cleanup;
}
