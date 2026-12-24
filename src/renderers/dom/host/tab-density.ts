import { useLayoutEffect, useState, type RefObject } from "react";
import { isLiveResizing, onLiveResizeEnd } from "../../../ui/live-resize";

/** What a tight tab gives up of its padding, both sides together: 8px a side becomes 4px (styles.css). */
const TIGHT_SAVES_PX = 8;
/** Of a title bar's free width, what its tabs leave to drag the pane by. */
const DRAG_ROOM_PX = 24;

/**
 * Whether a tab strip draws its tabs close together: only when they do not fit
 * with the usual space between them, one label a cell from the next reads as
 * one phrase ("Issuer Debt Bonds"). A title-bar strip is as wide as its tabs,
 * so the free width after it (`pane-header-space`) counts as its own.
 */
export function useTightTabs(ref: RefObject<HTMLElement | null>, adapts: boolean, labels: string): boolean {
  const [tight, setTight] = useState(false);

  useLayoutEffect(() => {
    const list = ref.current;
    if (!list || !adapts) {
      setTight(false);
      return;
    }
    const space = list.closest('[data-gloom-role="pane-header"]')?.querySelector<HTMLElement>('[data-gloom-role="pane-header-space"]') ?? null;
    const update = () => {
      if (!list.clientWidth) return;
      let roomy = 0;
      for (const tab of list.children) {
        if (tab instanceof HTMLElement) roomy += tab.offsetWidth + (tab.dataset.dense === "true" ? TIGHT_SAVES_PX : 0);
      }
      const room = list.clientWidth + (space ? Math.max(0, space.offsetWidth - DRAG_ROOM_PX) : 0);
      setTight(roomy > room + 1);
    };
    update();
    // A pane the pointer is resizing changes size every frame: read once the resize ends.
    let updateAfterResize = false;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
      if (isLiveResizing()) updateAfterResize = true;
      else update();
    });
    const stopListening = onLiveResizeEnd(() => {
      if (!updateAfterResize) return;
      updateAfterResize = false;
      requestAnimationFrame(update);
    });
    observer?.observe(list);
    if (space) observer?.observe(space);
    return () => {
      observer?.disconnect();
      stopListening();
    };
  }, [ref, adapts, labels]);

  return tight;
}
