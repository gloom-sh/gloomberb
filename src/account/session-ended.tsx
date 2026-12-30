import { useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { apiClient, type SessionOutcome } from "../api-client";
import { onAccountAction } from "../api-client/session-outcome";
import { recordAccountCreation } from "../sync/baseline";
import { cloudSessionGap } from "../api-client/verified-session";
import { useSetupCardMustWait } from "../components/onboarding/setup-cards";
import type { AppPluginStateStorePort } from "../core/app-service-ports";
import { t } from "../i18n";
import { useCloudPromptsActive } from "../plugins/cloud-prompts";
import { useAppActive } from "../state/app/activity";
import { cloudSyncController } from "../sync/controller";
import { createSessionEndStore, type SessionEndStore } from "../sync/session-end";
import { isDialogOpen } from "../ui/dialog-stack";
import { logFailure } from "../utils/log-failure";
import { requestAuthDialog } from "./auth-dialog";
import { setHadAccount } from "./had-account";

/** Long enough for another window's own log out to be heard of before this one speaks. */
const NOTICE_DELAY_MS = 1_000;

function subscribeSignedOut(onChange: () => void): () => void {
  const stops = [apiClient.subscribeSessionOutcome(onChange), apiClient.subscribeCurrentUser(onChange), cloudSyncController.subscribe(onChange)];
  return () => { for (const stop of stops) stop(); };
}

/**
 * Keeps the record of how the last session here ended (sync/session-end.ts), and tells the sign-in walls whether this
 * install had an account. Any window can hear that a session ended; `primary` alone writes it down.
 */
export function followSessionEnd(pluginState: AppPluginStateStorePort, primary: boolean): () => void {
  const ends = createSessionEndStore(pluginState);
  let heard: SessionOutcome | null = null;
  let signedIn = false;
  let deletingAccount: string | undefined;
  const pending = new Set<string>();
  // RPCs can arrive out of order. Keep cancelled request IDs for the lifetime of this window.
  const refused = new Set<string>();
  const update = () => {
    try {
      const outcome = apiClient.getSessionOutcome();
      if (outcome !== "account-deleted" || deletingAccount !== apiClient.getCurrentUser()?.id) pending.clear();
      if (primary && outcome !== heard) ends.note();
      heard = outcome;
      signedIn = outcome === "signed-in" || (signedIn && outcome !== "account-deleted");
      setHadAccount(signedIn || (outcome !== "account-deleted" && ends.hadAccount()));
    } catch (error) {
      logFailure("session-ended", "Read how the last session ended failed")(error);
    }
  };
  update();
  const stop = subscribeSignedOut(update);
  if (!primary) return stop;
  const stopActions = onAccountAction(action => {
    const { kind, accountId } = action;
    if (kind === "deleting" || kind === "refused") {
      const key = JSON.stringify([accountId, action.requestId]);
      if (kind === "refused") {
        refused.add(key);
        if (pending.delete(key) && !pending.size && apiClient.getCurrentUser()?.id === accountId
          && apiClient.getSessionOutcome() === "account-deleted") {
          apiClient.noteSessionOutcome("signed-in");
        }
        return;
      }
      if (apiClient.getCurrentUser()?.id !== accountId) throw new Error("Another sign-in replaced this request.");
      if (refused.has(key)) return;
      // Only roll back a deletion state started here. A previous unanswered DELETE can predate this listener.
      if (pending.size || apiClient.getSessionOutcome() !== "account-deleted") {
        deletingAccount = accountId;
        pending.add(key);
      }
      apiClient.invalidatePendingSessionCheck();
      apiClient.noteSessionOutcome("account-deleted");
      return;
    }
    recordAccountCreation(pluginState, kind === "created" ? accountId : null);
  });
  return () => { stopActions(); stop(); };
}

/** `followSessionEnd` from before the first paint, so that no wall is drawn one way and then the other. */
export function useSessionEndRecord(pluginState: AppPluginStateStorePort, primary: boolean): void {
  useLayoutEffect(() => followSessionEnd(pluginState, primary), [pluginState, primary]);
}

function isDue(ends: SessionEndStore): boolean {
  try {
    return cloudSessionGap() === "signed-out" && ends.isDue();
  } catch {
    return false;
  }
}

/** Opens the account form with the line, once for each session that ended, and never over another dialog. */
export function tellSessionEnded(ends: SessionEndStore, ask = requestAuthDialog, dialogOpen = isDialogOpen): void {
  if (!isDue(ends) || dialogOpen()) return;
  const asked = ask({
    mode: "login",
    placement: "session-ended",
    reason: t("You were signed out. Your lists and layouts are saved."),
  });
  if (asked) ends.markTold();
}

/**
 * Tells the person that their session ended, in the form it takes to come back, once the signed-out workspace is on
 * screen in the window in front with nothing else open.
 */
export function SessionEndedNotice({ pluginState }: { pluginState: AppPluginStateStorePort }) {
  const ends = useMemo(() => createSessionEndStore(pluginState), [pluginState]);
  const due = useSyncExternalStore(subscribeSignedOut, () => isDue(ends), () => isDue(ends));
  const appActive = useAppActive();
  const cloudPrompts = useCloudPromptsActive();
  const mustWait = useSetupCardMustWait();
  const ready = due && appActive && cloudPrompts && !mustWait;

  useEffect(() => {
    if (!ready) return;
    // Another window may have said it meanwhile, or a dialog opened: both are looked at again then.
    const timer = setTimeout(() => tellSessionEnded(ends), NOTICE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [ends, ready]);

  return null;
}
