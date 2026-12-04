import { useSyncExternalStore } from "react";
import { createListenerSet } from "../utils/listeners";

/** Panes placed before their ticker is found. */
const opening = new Set<string>();
const listeners = createListenerSet();

/** Marks a pane as opening; the returned stop clears it, once. */
export function markTickerPaneOpening(instanceId: string): () => void {
  opening.add(instanceId);
  listeners.notify();
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    if (opening.delete(instanceId)) listeners.notify();
  };
}

function isTickerPaneOpening(instanceId: string | null | undefined): boolean {
  return !!instanceId && opening.has(instanceId);
}

/** Whether the pane's ticker is still being looked up. */
export function useTickerPaneOpening(instanceId: string | null | undefined): boolean {
  return useSyncExternalStore(listeners.subscribe, () => isTickerPaneOpening(instanceId), () => false);
}

export function resetOpeningTickerPanesForTests(): void {
  opening.clear();
}
