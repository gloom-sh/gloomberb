import { createListenerSet } from "../../../utils/listeners";

/** The ALRT tab a rule's row is on: Levels (`prices`) or Events. */
export type AlertFocusTab = "prices" | "events";

export interface AlertFocus {
  tab: AlertFocusTab;
  /** The rule's id. */
  id: string;
}

let pending: AlertFocus | null = null;
const listeners = createListenerSet();

/**
 * ALRT should turn to this rule's tab and select its row: now when it is open, or when it next opens. A later
 * request replaces one not yet taken.
 */
export function requestAlertFocus(focus: AlertFocus): void {
  pending = focus;
  listeners.notify();
}

/** The same object until the request changes, as `useSyncExternalStore` needs. */
export function getAlertFocus(): AlertFocus | null {
  return pending;
}

export function clearAlertFocus(): void {
  if (!pending) return;
  pending = null;
  listeners.notify();
}

export const subscribeAlertFocus = listeners.subscribe;
