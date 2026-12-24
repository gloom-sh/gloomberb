import { useSyncExternalStore } from "react";
import { useOptionalAppSelector } from "../../state/app/context";
import { useDialogState } from "../../ui/dialog";
import { createListenerSet } from "../../utils/listeners";

/**
 * Whether a full-window setup card is up: the first-run setup, "Which companies do you follow?" after
 * a sign-up, or any other card drawn with OnboardingModal.
 */
let openCards = 0;
const listeners = createListenerSet();

/** Counts a card as up until the returned release is called (once). */
export function holdSetupCard(): () => void {
  openCards += 1;
  listeners.notify();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    openCards -= 1;
    listeners.notify();
  };
}

function setupCardOpen(): boolean {
  return openCards > 0;
}

export function useSetupCardOpen(): boolean {
  return useSyncExternalStore(listeners.subscribe, setupCardOpen, setupCardOpen);
}

/** Whether a dialog or the command bar is open. Either is drawn over a card, and has the keyboard. */
export function useSetupCardCovered(): boolean {
  const dialogOpen = useDialogState((state) => state.isOpen);
  const commandBarOpen = useOptionalAppSelector((state) => state.commandBarOpen, false);
  return dialogOpen || commandBarOpen;
}

/** Whether a card that opens by itself has to wait: one card at a time, and none under what the user has open. */
export function useSetupCardMustWait(): boolean {
  const cardOpen = useSetupCardOpen();
  return useSetupCardCovered() || cardOpen;
}
