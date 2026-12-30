import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import { useNativeRenderer } from "../../../ui";
import type { ListScreenState, ResultItem } from "./model";

/** What a key or pointer event says about itself. A press from remote control has a `detail` of 0. */
interface Press {
  repeat?: boolean;
  detail?: number;
  timeStamp?: number;
  x?: number;
  y?: number;
}

/**
 * A terminal sends no click count, so presses this close together on one spot are one double click there. Twice the
 * usual system setting, since a busy machine hands the second one over late.
 */
const DOUBLE_CLICK_MS = 1000;

/** Whether a press may run `row`; see `ResultItem.freshPress`. */
export type TakesPress = (press: Press, row: ResultItem | undefined) => boolean;

interface FrameHost {
  document?: { hidden?: boolean };
  requestAnimationFrame?: (callback: () => void) => number;
  cancelAnimationFrame?: (id: number) => void;
}

/** The rows on a screen that has one asking for its own press. Moving through them keeps the screen. */
function screenOf(listState: ListScreenState | null): string | null {
  return listState?.results.some((item) => item.freshPress)
    ? listState.results.map((item) => item.id).join("\n")
    : null;
}

/**
 * Tells a press made for the rows on screen from one meant for the rows before them. A new screen takes presses once
 * its frame is out and the presses already waiting then have been handed over, so it goes by what came first: a slow
 * frame holds the screen back for as long as it takes, and the first press after it counts however soon it comes.
 */
export function useFreshPress(
  listState: ListScreenState | null,
  listStateRef: RefObject<ListScreenState | null>,
  desktop: boolean,
): TakesPress {
  const nativeRenderer = useNativeRenderer();
  const screen = screenOf(listState);
  const shown = useRef<{ screen: string; at: number } | null>(null);
  const firstClick = useRef<{ x: number; y: number; at: number; screen: string | null } | null>(null);

  useLayoutEffect(() => {
    shown.current = null;
    if (screen === null) return;
    // Runs as a task queued after the frame, so behind the presses that came in while it was drawn.
    const show = () => { shown.current = { screen, at: performance.now() }; };
    if (!desktop) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onFrame = () => {
        nativeRenderer.off("frame", onFrame);
        timer = setTimeout(show, 0);
      };
      nativeRenderer.on("frame", onFrame);
      nativeRenderer.requestRender();
      return () => {
        nativeRenderer.off("frame", onFrame);
        clearTimeout(timer);
      };
    }
    // A message rather than a timer, which Firefox can run tens of milliseconds late.
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = show;
    const drawn = () => port2.postMessage(null);
    const host = globalThis as FrameHost;
    // A hidden window draws no frame to wait for.
    const frame = host.document?.hidden ? undefined : host.requestAnimationFrame?.(drawn);
    if (frame === undefined) drawn();
    return () => {
      if (frame !== undefined) host.cancelAnimationFrame?.(frame);
      port1.close();
    };
  }, [desktop, nativeRenderer, screen]);

  return useCallback((press, row) => {
    const screen = screenOf(listStateRef.current);
    const first = firstClick.current;
    const click = press.detail === undefined && press.x !== undefined && press.y !== undefined
      ? { x: press.x, y: press.y, at: Date.now(), screen }
      : null;
    // The later presses of a double click belong to the screen of the first, which the time also counts from.
    if (click && first && click.at - first.at < DOUBLE_CLICK_MS
      && Math.abs(click.x - first.x) <= 1 && Math.abs(click.y - first.y) <= 1) {
      click.screen = first.screen;
    } else {
      firstClick.current = click;
    }
    if (!row?.freshPress || press.detail === 0) return true;
    if (press.repeat === true || (press.detail !== undefined && press.detail > 1)) return false;
    if (click && click.screen !== screen) return false;
    if (shown.current === null || shown.current.screen !== screen) return false;
    // After a long frame some browsers run the task before the clicks that waited. Those carry the time they were made.
    return !(press.timeStamp !== undefined && press.timeStamp > 0 && press.timeStamp < shown.current.at);
  }, [listStateRef]);
}
