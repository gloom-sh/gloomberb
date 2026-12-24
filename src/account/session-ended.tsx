import { useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { apiClient } from "../api-client";
import { cloudSessionGap } from "../api-client/verified-session";
import { setupCardOpen, subscribeSetupCards } from "../components/onboarding/setup-cards";
import type { AppPluginStateStorePort } from "../core/app-service-ports";
import { t } from "../i18n";
import { useCloudPromptsActive } from "../plugins/cloud-prompts";
import { useAppActive } from "../state/app/activity";
import { useOptionalAppSelector } from "../state/app/context";
import { cloudSyncController } from "../sync/controller";
import { createSessionEndStore } from "../sync/session-end";
import { useDialogState } from "../ui/dialog";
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
export function useSessionEndRecord(pluginState: AppPluginStateStorePort, primary: boolean): void {
  // Before the first paint, so that no wall is drawn one way and then the other.
  useLayoutEffect(() => {
    const ends = createSessionEndStore(pluginState);
    let heard: ReturnType<typeof apiClient.getSessionOutcome> = null;
    let signedIn = false;
    const update = () => {
      try {
        const outcome = apiClient.getSessionOutcome();
        if (primary && outcome !== heard) ends.note();
        heard = outcome;
        signedIn = outcome === "signed-in" || (signedIn && outcome !== "account-deleted");
        setHadAccount(signedIn || (outcome !== "account-deleted" && ends.hadAccount()));
      } catch (error) {
        logFailure("session-ended", "Read how the last session ended failed")(error);
      }
    };
    update();
    return subscribeSignedOut(update);
  }, [pluginState, primary]);
}

/**
 * Says once that the session ended by itself, in the account form it takes to come back. It waits for the signed-out
 * workspace to be on screen in the window in front, with nothing else open. Closed, it does not come back for that session.
 */
export function SessionEndedNotice({ pluginState }: { pluginState: AppPluginStateStorePort }) {
  const ends = useMemo(() => createSessionEndStore(pluginState), [pluginState]);
  const isDue = () => {
    try {
      return cloudSessionGap() === "signed-out" && ends.isDue();
    } catch {
      return false;
    }
  };
  const due = useSyncExternalStore(subscribeSignedOut, isDue, isDue);
  const appActive = useAppActive();
  const cloudPrompts = useCloudPromptsActive();
  const dialogOpen = useDialogState((state) => state.isOpen);
  const commandBarOpen = useOptionalAppSelector((state) => state.commandBarOpen, false);
  const cardOpen = useSyncExternalStore(subscribeSetupCards, setupCardOpen, setupCardOpen);
  const ready = due && appActive && cloudPrompts && !dialogOpen && !commandBarOpen && !cardOpen;

  useEffect(() => {
    if (!ready) return;
    const timer = setTimeout(() => {
      // Another window may have said it meanwhile, or a dialog opened.
      if (!isDue() || isDialogOpen()) return;
      const asked = requestAuthDialog({
        mode: "login",
        placement: "session-ended",
        reason: t("You were signed out. Your lists and layouts are saved."),
      });
      if (asked) ends.markTold();
    }, NOTICE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [ends, ready]);

  return null;
}
