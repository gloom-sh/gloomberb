import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { observeScrollBoxContentSize, observeScrollBoxViewportSize } from "../renderers/opentui/scrollbox-layout";
import { useOptionalPaneInstanceId } from "../state/app/context";
import { holdPaneScroll } from "../state/pane-scroll-registry";
import { useUiCapabilities, type ScrollBoxRenderable } from "../ui";

function observeLayout(box: ScrollBoxRenderable | null, notify: () => void) {
  const stopContent = observeScrollBoxContentSize(box, notify);
  const stopViewport = observeScrollBoxViewportSize(box, notify);
  return () => { stopContent?.(); stopViewport?.(); };
}

/** Native scroll ranges become available after computed layout, including the first frame. */
export function useScrollBoxLayout(scrollRef: RefObject<ScrollBoxRenderable | null>, onLayout: () => void) {
  const callback = useRef(onLayout);
  callback.current = onLayout;
  const desktop = !!useUiCapabilities().nativePaneChrome;
  useEffect(() => {
    if (desktop) return;
    return observeLayout(scrollRef.current, () => callback.current());
  }, [desktop, scrollRef]);
}

export function usePaneScrollPosition(
  scrollRef: RefObject<ScrollBoxRenderable | null>,
  key: string,
  content: unknown,
  initial: "start" | "end" = "start",
) {
  const paneId = useOptionalPaneInstanceId();
  const { nativePaneChrome } = useUiCapabilities();
  useLayoutEffect(() => {
    const box = scrollRef.current;
    if (!box) return;
    if (!paneId || content == null) {
      box.scrollTop = 0;
      return;
    }
    const position = holdPaneScroll(paneId, key, content, box, initial);
    position.restore();
    if (nativePaneChrome) return position.release;
    const stop = observeLayout(box, position.restore);
    return () => {
      stop();
      position.release();
    };
  }, [content, initial, key, nativePaneChrome, paneId, scrollRef]);
}
