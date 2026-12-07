import type { AskGloomPaneAttachment } from "../../../../ask-gloom/pane-request";
import { createPaneRequestChannel } from "../../shared/pane-request";

/** Hand-off for a question typed at the command bar. */
const questions = createPaneRequestChannel<string>();

export function askGloomQuestion(question: string): void {
  const trimmed = question.trim();
  if (trimmed) questions.request(trimmed);
}

export const subscribeASKGQuestions = questions.subscribe;

/**
 * Hand-off for a pane asked about from its header, its menu or the pane-ask key: the pane opens (or
 * focuses) and starts a new conversation with it.
 */
const panes = createPaneRequestChannel<AskGloomPaneAttachment>();

export const requestASKGPaneAttachment = panes.request;
export const subscribeASKGPaneAttachments = panes.subscribe;

/** Hand-off for the command that edits what Gloom knows about the person: the pane asks, once it is open. */
const profileEdits = createPaneRequestChannel<true>();

export function requestASKGProfileEdit(): void {
  profileEdits.request(true);
}

export const subscribeASKGProfileEdits = profileEdits.subscribe;

export function clearASKGRequests(): void {
  questions.clear();
  panes.clear();
  profileEdits.clear();
}
