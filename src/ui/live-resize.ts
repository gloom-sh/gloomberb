import { createListenerSet } from "../utils/listeners";

/** Desktop: the pointer is resizing a frame right now (a pane, a split, a sidebar). */
let active = 0;
const startListeners = createListenerSet();
const endListeners = createListenerSet();

/** Starts a resize; call what it returns once, when the pointer lets go or the resize is put back. */
export function beginLiveResize(): () => void {
  active += 1;
  if (active === 1) startListeners.notify();
  let open = true;
  return () => {
    if (!open) return;
    open = false;
    active -= 1;
    if (active > 0) return;
    endListeners.notify();
  };
}

export function isLiveResizing(): boolean {
  return active > 0;
}

/** Called when a resize starts while none is under way, before its first move. */
export const onLiveResizeStart = startListeners.subscribe;

/** Called when the last resize under way ends. */
export const onLiveResizeEnd = endListeners.subscribe;

const catchUpListeners = createListenerSet();

/**
 * Called with every catch-up of a resize (`createCatchUp`), in the same task,
 * so what the listener renders lands in the catch-up's own commit rather than
 * in one of its own.
 */
export const onLiveCatchUp = catchUpListeners.subscribe;

/** How long content laid out on the cell grid waits, at most, to render at the size a resize has reached. */
const LIVE_RESIZE_CATCH_UP_MS = 100;

export interface CatchUp {
  /** A move changed the size: catch up within the interval, if not already due. */
  request(): void;
  cancel(): void;
}

/**
 * Runs `catchUp` one interval after a move, and again one interval after the next move once it has
 * run: a few times a second while the pointer moves, and once more after it stops.
 */
export function createCatchUp(catchUp: () => void, intervalMs = LIVE_RESIZE_CATCH_UP_MS): CatchUp {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    request() {
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        catchUp();
        catchUpListeners.notify();
      }, intervalMs);
    },
    cancel() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}
