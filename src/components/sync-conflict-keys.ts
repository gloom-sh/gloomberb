import type { ManualLotConflictChoice } from "../sync/manual-lot-conflicts";
import { isPlainKey, KEY_GRACE_MS, type KeyboardModifierEventLike } from "../utils/keyboard";

const CHOICES: Readonly<Record<string, ManualLotConflictChoice>> = { k: "keep-local", c: "use-cloud", b: "keep-both" };

/**
 * What a key does in the lot review, or null when it is not the review's: a copy, or Tab and Enter on its buttons.
 * The review opens on its own, so what was being typed, or a key still held, chooses nothing.
 */
export function lotReviewKey(
  event: KeyboardModifierEventLike & { repeat?: boolean },
  openForMs: number,
): ManualLotConflictChoice | "later" | "show-all" | "ignored" | { scroll: number; pages: boolean } | null {
  if (event.name === "escape") return "later";
  if (isPlainKey(event, "up", "pageup")) return { scroll: -1, pages: event.name === "pageup" };
  if (isPlainKey(event, "down", "pagedown")) return { scroll: 1, pages: event.name === "pagedown" };
  if (isPlainKey(event, "e")) return "show-all";
  if (!isPlainKey(event, ...Object.keys(CHOICES))) return null;
  return openForMs < KEY_GRACE_MS || event.repeat ? "ignored" : CHOICES[event.name!]!;
}
