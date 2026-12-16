import type { AskGloomPaneAttachment } from "../../../../ask-gloom/pane-request";
import { getVerifiedCloudSession, subscribeVerifiedCloudSession, type VerifiedCloudSession } from "../../../../api-client/verified-session";
import { createListenerSet } from "../../../../utils/listeners";
import { createPaneRequestChannel } from "../../shared/pane-request";

function createASKGHandoff<T>() {
  const listeners = createListenerSet();
  let pending: { value: T; targetPaneId?: string } | null = null;
  return {
    subscribe: listeners.subscribe,
    getSnapshot: () => pending,
    request(value: T | null, targetPaneId?: string) {
      pending = value === null ? null : { value, ...(targetPaneId ? { targetPaneId } : {}) };
      listeners.notify();
    },
    take(request: { value: T; targetPaneId?: string }, session: VerifiedCloudSession): boolean {
      if (request !== pending || session !== getVerifiedCloudSession()) return false;
      pending = null;
      listeners.notify();
      return true;
    },
  };
}

export const askgQuestionHandoff = createASKGHandoff<string>();
export const askgAttachmentHandoff = createASKGHandoff<AskGloomPaneAttachment>();

export function askGloomQuestion(question: string, targetPaneId?: string): void {
  const trimmed = question.trim();
  if (trimmed) askgQuestionHandoff.request(trimmed, targetPaneId);
}

export const requestASKGPaneAttachment = askgAttachmentHandoff.request;

/** Hand-off for the command that edits what Gloom knows about the person: the pane asks, once it is open. */
const profileEdits = createPaneRequestChannel<true>();

export function requestASKGProfileEdit(): void {
  profileEdits.request(true);
}

export const subscribeASKGProfileEdits = profileEdits.subscribe;

/** Hand-off for the command that shows what Ask sends (data-explained.tsx): the Ask tab shows it, once it is open. */
const dataExplained = createPaneRequestChannel<true>();

export function requestASKGDataExplained(): void {
  dataExplained.request(true);
}

export const subscribeASKGDataExplained = dataExplained.subscribe;

let previousSession = getVerifiedCloudSession();
subscribeVerifiedCloudSession(() => {
  const retiring = previousSession;
  previousSession = getVerifiedCloudSession();
  if (!retiring) return;
  askgQuestionHandoff.request(null);
  askgAttachmentHandoff.request(null);
  profileEdits.clear();
});
