import { apiClient } from "../../../api-client";
import { ApiRequestError, isProRequired } from "../../../api-client/errors";
import type { PlanAccess } from "../../../api-client/plan-rules";
import type { PaneLock } from "../../../types/plugin";
import { lockNoteReason } from "./pro-lock-note";

/** A Gloom Cloud refusal the reader can act on: signed out, an unverified email, or no Pro plan. */
type CloudDeniedStatus = 401 | 402 | 403;

/** The account refusal behind a failed request, or null when it failed for another reason. */
function cloudDenied(error: unknown): { status: CloudDeniedStatus; needsPro: boolean } | null {
  for (let current = error, depth = 0; current && depth < 4; depth += 1) {
    const status = current instanceof ApiRequestError ? current.status : undefined;
    if (status === 401 || status === 402 || status === 403) return { status, needsPro: isProRequired(current) };
    current = current instanceof Error ? current.cause : undefined;
  }
  return null;
}

/** What a refused read has a pane put over itself: the sign-in wall, the same wall asking for the email, or the Pro wall. */
export type RefusalWall = "sign-in" | "verify-email" | "pro";

/**
 * The wall a pane puts up for a refused read, or null when it says the failure itself. A read kept for
 * Gloom Pro is refused with a 403 whoever asks, so the account says which wall it is. An account that has
 * Pro gets none: its session was not read this once, and the read is asked again.
 */
export function refusalWall(error: unknown, access: Pick<PlanAccess, "signedIn" | "hasProAccess">): RefusalWall | null {
  const denied = cloudDenied(error);
  if (!denied) return null;
  if (denied.needsPro) return access.hasProAccess ? null : access.signedIn ? "pro" : "sign-in";
  return denied.status === 402 ? "pro" : denied.status === 401 ? "sign-in" : "verify-email";
}

/**
 * Whether a refused read is kept for Gloom Pro, so a free account would not open it. Refused for want of an
 * account alone (a 401), it is one a free sign-up opens.
 */
export function refusedForPro(error: unknown): boolean {
  return cloudDenied(error)?.needsPro === true;
}

/**
 * Keeps what a pane's reads were refused with, for as long as they ask the same question: one account, on one
 * plan, about one company. Only a refusal is kept, so a later failure of another kind does not take its wall down,
 * and it is kept for the question the read was sent for, so one that lands late says nothing about the next.
 */
export function trackRefusals(onRefused: () => void) {
  let asked: { question: string | null; refusal: unknown } = { question: null, refusal: null };
  return {
    /** Names the question every read from here on asks, and returns the refusal it has met. */
    refusalOf(question: string): unknown {
      if (asked.question !== question) asked = { question, refusal: null };
      return asked.refusal;
    },
    guard<T>(read: Promise<T>): Promise<T> {
      const sentFor = asked;
      return read.catch((error: unknown) => {
        if (cloudDenied(error)) {
          sentFor.refusal = error;
          onRefused();
        }
        throw error;
      });
    },
  };
}

/** The wall a refused read stands for in a report, as the pane's own wall puts it up (`refusalWall`). */
export function refusedLock(error: unknown): Pick<PaneLock, "gate" | "verifyEmail"> | null {
  const denied = cloudDenied(error);
  if (!denied) return null;
  if (denied.status === 402 || (denied.needsPro && apiClient.isSignedIn())) return { gate: "pro" };
  return { gate: "sign-in", ...denied.status === 403 && !denied.needsPro ? { verifyEmail: true } : {} };
}

/**
 * What a headless read throws when the server refused it behind a wall: the pane's lock note on one
 * line, so every consumer of the read says what is locked and how to unlock it, with the refusal as its cause for `fn`, which prints the whole note.
 */
export async function explainRefusal(
  error: unknown,
  note: (lock: PaneLock) => string | Promise<string>,
  lock: Pick<PaneLock, "symbol" | "token" | "context">,
): Promise<unknown> {
  const refused = refusedLock(error);
  return refused ? new Error(lockNoteReason(await note({ ...refused, ...lock })), { cause: error }) : error;
}
