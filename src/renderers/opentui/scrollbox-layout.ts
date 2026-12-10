import type { BoxRenderable, ScrollBoxRenderable as NativeScrollBoxRenderable } from "@opentui/core";
import type { ScrollBoxRenderable } from "../../ui/host";

/** Observe computed native content layout after ScrollBox updates its range. */
export function observeScrollBoxContentSize(
  scrollBox: ScrollBoxRenderable | null,
  onSizeChange: () => void,
): (() => void) | undefined {
  return observeSizeChange((scrollBox as NativeScrollBoxRenderable | null)?.content, onSizeChange);
}

/**
 * Lets a scroll box's content run past its width, or holds it to it, after the box was made: OpenTUI reads
 * `scrollX` only when it builds the box, so one made without it never scrolls sideways when the prop turns on.
 */
export function setScrollBoxScrollsX(scrollBox: ScrollBoxRenderable | null, scrollX: boolean): void {
  const content = (scrollBox as NativeScrollBoxRenderable | null)?.content;
  // An unset maximum, as a box made with `scrollX` has.
  if (content) content.maxWidth = scrollX ? undefined : "100%";
}

/** Scrollbars can resize the viewport without changing the scroll box itself. */
export function observeScrollBoxViewportSize(
  scrollBox: ScrollBoxRenderable | null,
  onSizeChange: () => void,
): (() => void) | undefined {
  return observeSizeChange((scrollBox as NativeScrollBoxRenderable | null)?.viewport, onSizeChange);
}

function observeSizeChange(content: BoxRenderable | undefined, onSizeChange: () => void) {
  if (!content) return;
  // Computed layout invokes onSizeChange, not the explicit resize event.
  // Preserve the internal handler that recalculates the scrollbars.
  const previousSizeChange = content.onSizeChange;
  const handleContentSizeChange = () => {
    previousSizeChange?.call(content);
    onSizeChange();
  };
  content.onSizeChange = handleContentSizeChange;
  return () => {
    if (content.onSizeChange === handleContentSizeChange) {
      content.onSizeChange = previousSizeChange;
    }
  };
}
