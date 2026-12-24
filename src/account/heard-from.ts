/**
 * "Where did you hear about Gloom?", asked once in the app right after an account signs up (or in) on
 * the first run's account step or in the sign-in dialog.
 */
import type { HeardFromAnswer, HeardFromState } from "../api-client/heard-from";
import { createListenerSet } from "../utils/listeners";
import { logFailure } from "../utils/log-failure";

let dueAccount: string | null = null;
const listeners = createListenerSet();

/** An account just signed up or in here: ask it once nothing else is on screen. */
export function markHeardFromDue(accountId: string): void {
  if (!accountId || dueAccount === accountId) return;
  dueAccount = accountId;
  listeners.notify();
}

/** The account the question is due for, if any. */
export function heardFromDueAccount(): string | null {
  return dueAccount;
}

/** Takes the due mark: the question is asked at most once per sign-in. */
export function takeHeardFromDue(accountId: string): boolean {
  if (dueAccount !== accountId) return false;
  dueAccount = null;
  listeners.notify();
  return true;
}

export const subscribeHeardFromDue = listeners.subscribe;

/** What the person picked: an answer (with its note, if any), or null for Skip. */
export type HeardFromChoice = { answer: HeardFromAnswer; note?: string } | null;

export interface HeardFromQuestionDeps {
  isCurrent(): boolean;
  getState(): Promise<HeardFromState>;
  reportShown(): Promise<void>;
  answer(answer: HeardFromAnswer, note?: string): Promise<void>;
  skip(): Promise<void>;
  /** Shows the question and resolves with the choice. */
  ask(shown: () => void, picked: (answer: HeardFromAnswer) => void): Promise<HeardFromChoice>;
}

export type HeardFromOutcome = "not-asked" | "answered" | "skipped";

/** Asks when the service says to, and keeps the answer. */
export async function runHeardFromQuestion(deps: HeardFromQuestionDeps): Promise<HeardFromOutcome> {
  let state: HeardFromState;
  try {
    state = await deps.getState();
  } catch (error) {
    if (!deps.isCurrent()) return "not-asked";
    logFailure("heard-from", "Reading whether to ask failed")(error);
    return "not-asked";
  }
  if (!state.ask || !deps.isCurrent()) return "not-asked";
  let reported = false;
  const shown = () => {
    if (reported || !deps.isCurrent()) return;
    reported = true;
    deps.reportShown().catch(logFailure("heard-from", "Reporting the question shown failed"));
  };
  let kept: HeardFromAnswer | null = null;
  const picked = (answer: HeardFromAnswer) => {
    if (kept || !deps.isCurrent()) return;
    kept = answer;
    deps.answer(answer).catch(logFailure("heard-from", "Saving the answer failed"));
  };
  let choice: HeardFromChoice;
  try {
    choice = await deps.ask(shown, picked);
  } catch (error) {
    logFailure("heard-from", "Showing the question failed")(error);
    return kept ? "answered" : "not-asked";
  }
  if (!deps.isCurrent()) return "not-asked";
  if (kept) {
    if (choice?.answer === kept && choice.note) {
      deps.answer(kept, choice.note).catch(logFailure("heard-from", "Saving the note failed"));
    }
    return "answered";
  }
  if (!choice) {
    deps.skip().catch(logFailure("heard-from", "Saving the skip failed"));
    return "skipped";
  }
  deps.answer(choice.answer, choice.note).catch(logFailure("heard-from", "Saving the answer failed"));
  return "answered";
}
