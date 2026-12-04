import { createListenerSet } from "../../../../utils/listeners";

let pending: string | null = null;
const listeners = createListenerSet();

/**
 * ECO should select this release's row, named by the row's id, and bring it into view: now when it is open, or
 * when it next opens. A later request replaces one not yet taken.
 */
export function requestCalendarRelease(id: string): void {
  pending = id;
  listeners.notify();
}

export function getCalendarReleaseRequest(): string | null {
  return pending;
}

export function clearCalendarReleaseRequest(): void {
  if (!pending) return;
  pending = null;
  listeners.notify();
}

export const subscribeCalendarReleaseRequest = listeners.subscribe;
