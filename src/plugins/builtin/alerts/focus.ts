import { useEffect, useRef, useSyncExternalStore } from "react";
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

/**
 * Keeps a tab's selection on the right rule: the one a notification asked for, and the one already selected when
 * a rule is added above it (its next level), which would otherwise leave the selection on the row that took its
 * place, where `m` and `d` would act on another rule. A rule deleted since it fired leaves the selection where
 * it was, and a rule that only changes place (re-armed, gone off) leaves the selection on its row, as before.
 */
export function useAlertRowSelection(tab: AlertFocusTab, ids: readonly string[], selected: number, select: (index: number) => void): void {
  const focus = useSyncExternalStore(subscribeAlertFocus, getAlertFocus, getAlertFocus);
  const shown = useRef<{ ids: readonly string[]; selectedId: string | null }>({ ids: [], selectedId: null });
  useEffect(() => {
    const previous = shown.current;
    let index = -1;
    if (focus?.tab === tab) {
      index = ids.indexOf(focus.id);
      clearAlertFocus();
    }
    if (index < 0 && previous.selectedId && ids.some((id) => !previous.ids.includes(id))) index = ids.indexOf(previous.selectedId);
    if (index >= 0 && index !== selected) {
      select(index);
      shown.current = { ids, selectedId: ids[index]! };
      return;
    }
    shown.current = { ids, selectedId: ids[selected] ?? null };
  }, [focus, ids, select, selected, tab]);
}
