import { useSyncExternalStore } from "react";
import { createListenerSet } from "../../utils/listeners";

let windowFullscreen = false;
let windowMaximized = false;
const listeners = createListenerSet();

/**
 * Whether the window hosting this view is in the platform's own fullscreen, which is not the same as a
 * pane being maximized inside the workspace.
 */
export function setWindowFullscreen(next: boolean): void {
  if (windowFullscreen === next) return;
  windowFullscreen = next;
  listeners.notify();
}

export function useWindowFullscreen(): boolean {
  return useSyncExternalStore(listeners.subscribe, () => windowFullscreen, () => false);
}

/** Whether the window hosting this view is maximized. */
export function setWindowMaximized(next: boolean): void {
  if (windowMaximized === next) return;
  windowMaximized = next;
  listeners.notify();
}

export function useWindowMaximized(): boolean {
  return useSyncExternalStore(listeners.subscribe, () => windowMaximized, () => false);
}
