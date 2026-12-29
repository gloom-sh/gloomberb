const OUTCOMES = ["signed-in", "ended", "log-out", "account-deleted"] as const;

/**
 * What is known about the session here: the server confirmed an account, or how one came to an end. `ended`
 * is the server's own answer that there is no session; the other two were asked for by the person.
 */
export type SessionOutcome = (typeof OUTCOMES)[number];

/** An outcome another window or tab reported; a release from before it was sent reports none. */
export function parseSessionOutcome(value: unknown): SessionOutcome | undefined {
  return OUTCOMES.find((outcome) => outcome === value);
}
