import { isPlainKey, type KeyboardModifierEventLike } from "../../../../utils/keyboard";

/** Keys typed just before a prompt appeared do not answer it. */
export const KEY_GRACE_MS = 600;

/** The first time an assistant asks to drive this terminal: `s` for this session, `a` for always. */
export const APPROVAL_KEYS = { s: "session", a: "always" } as const;
/** A call that can reach an outside service. */
export const CONFIRMATION_KEYS = { y: "allow" } as const;

/** What a key answers in one of the relay's prompts (prompts.tsx), or null when it answers nothing. */
export function relayPromptKeyAnswer<A extends string>(
  keys: Readonly<Record<string, A>>,
  event: KeyboardModifierEventLike,
  openForMs: number,
  graceMs = KEY_GRACE_MS,
): A | "deny" | null {
  if (event.name === "escape" || isPlainKey(event, "n", "d")) return "deny";
  if (openForMs < graceMs || !isPlainKey(event, ...Object.keys(keys))) return null;
  return keys[event.name!] ?? null;
}
