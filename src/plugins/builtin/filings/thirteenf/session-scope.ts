import { useCallback, useState, useSyncExternalStore } from "react";
import { apiClient } from "../../../../api-client";
import { cloudDisplayScope } from "../../../../api-client/plan-access";
import { currentHoldingsSession, type HoldingsSession } from "./api";

/** What a pane shows of 13F books is the sign-in's it was read in. */
function scopeKey(session: HoldingsSession, display: string | null): string {
  return JSON.stringify([session.session, session.changes, session.credential, display]);
}

const liveScopeKey = () => scopeKey(currentHoldingsSession(), cloudDisplayScope());

/** A pane's 13F read: the sign-in it is bound to (loadFundDetail's `session`) and the key what it shows is kept under. */
interface ScopedRead {
  session: HoldingsSession;
  key: string;
}

/** Starts a pane's 13F read in the reader's sign-in now. */
export function beginScopedRead(): ScopedRead {
  const session = currentHoldingsSession();
  return { session, key: scopeKey(session, cloudDisplayScope()) };
}

/**
 * The reader's scope key, rendered again on every sign-in, credential, account or plan change, a
 * credential replaced before its account is known as well: a load that depends on it reruns.
 */
export function useHoldingsScopeKey(): string {
  return useSyncExternalStore((onChange) => apiClient.subscribeCurrentUser(onChange), liveScopeKey, liveScopeKey);
}

/** What a pane shows of a 13F read, kept under the key of the read that made it (`show(read.key, ...)`). */
export function useScopedShown<T>(key: string): readonly [T | null, (readKey: string, next: (current: T | null) => T | null) => void] {
  const [state, setState] = useState<{ key: string; value: T } | null>(null);
  const show = useCallback((readKey: string, next: (current: T | null) => T | null) => {
    if (readKey !== liveScopeKey()) return;
    setState((current) => {
      const value = next(current?.key === readKey ? current.value : null);
      return value == null ? null : { key: readKey, value };
    });
  }, []);
  return [state?.key === key ? state.value : null, show] as const;
}
