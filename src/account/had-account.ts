import { useSyncExternalStore } from "react";
import { createListenerSet } from "../utils/listeners";
import type { AccountMode } from "./auth-model";

/** Whether this install had an account signed in, as src/sync/session-end.ts remembers it. */
let hadAccount = false;
const listeners = createListenerSet();
export const isReturningInstall = () => hadAccount;

export function setHadAccount(next: boolean): void {
  if (hadAccount === next) return;
  hadAccount = next;
  listeners.notify();
}

/** The account actions a wall offers, the main one first: someone who had an account here logs in, a new visitor signs up. */
export function accountActions(returning: boolean, offersSignup = true): readonly AccountMode[] {
  if (!offersSignup) return ["login"];
  return returning ? ["login", "signup"] : ["signup", "login"];
}

export function useAccountActions(offersSignup = true): readonly AccountMode[] {
  return accountActions(useSyncExternalStore(listeners.subscribe, isReturningInstall, isReturningInstall), offersSignup);
}
