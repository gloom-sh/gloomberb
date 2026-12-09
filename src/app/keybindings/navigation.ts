import type { ShortcutDisplayMode } from "../../utils/shortcut-labels";
import { formatActionChords } from "./labels";
import { isNavigationPunctuation, isTypingChord, matchesKeyChord, serializeKeyChord, type KeyChordEventLike } from "./chord";
import { matchKeybinding, type ResolvedKeybindings } from "./resolve";

export type NavigationAction = "left" | "right" | "up" | "down" | `${"prev" | "next"}-${"view" | "subview" | "item"}`;

type NavigationEvent = KeyChordEventLike & { targetEditable?: boolean };

/** Local navigation never takes a global shortcut or text typed into a field. */
export function matchesNavigationKey(
  bindings: ResolvedKeybindings,
  action: NavigationAction,
  event: NavigationEvent,
  { allowEditable = false, defaultMatches }: { allowEditable?: boolean; defaultMatches?: boolean } = {},
): boolean {
  if (event.targetEditable && !allowEditable) return false;
  const id = `navigate-${action}`;
  if (defaultMatches !== undefined && !bindings.actionsById.get(id)?.custom) return defaultMatches;
  return navigationActionId(bindings, event) === id;
}

function navigationActionId(bindings: ResolvedKeybindings, event: NavigationEvent): string | undefined {
  if (matchKeybinding(bindings, event)) return undefined;
  // Table order resolves hand-edited conflicts the same way as global bindings.
  return bindings.actions.find((entry) => entry.def?.category === "Navigation"
    && entry.chords.some((chord) => (!event.targetEditable || !isTypingChord(chord)) && matchesKeyChord(chord, event)))?.id;
}

export function itemNavigationStep(bindings: ResolvedKeybindings, event: NavigationEvent): -1 | 0 | 1 {
  if (event.targetEditable) return 0;
  const id = navigationActionId(bindings, event);
  return id === "navigate-prev-item" ? -1 : id === "navigate-next-item" ? 1 : 0;
}

function navigationChords(bindings: ResolvedKeybindings, action: NavigationAction): string[] {
  return bindings.actionsById.get(`navigate-${action}`)?.chords.map((chord) => {
    const text = serializeKeyChord(chord);
    return /^[A-Z]$/.test(text) ? chord.key : text;
  }) ?? [];
}

export function navigationKeyLabel(bindings: ResolvedKeybindings, action: NavigationAction): string | undefined {
  return navigationChords(bindings, action).join(" / ") || undefined;
}

export function navigationPairLabel(bindings: ResolvedKeybindings, kind: "view" | "subview" | "item"): string {
  const previous = navigationChords(bindings, `prev-${kind}`);
  const next = navigationChords(bindings, `next-${kind}`);
  return Array.from({ length: Math.max(previous.length, next.length) }, (_, index) => {
    const before = previous[index];
    const after = next[index];
    if (!before || !after) return before ?? after;
    if (isNavigationPunctuation(before) && isNavigationPunctuation(after)) return before + after;
    const prefix = before.slice(0, before.lastIndexOf("+") + 1);
    return prefix && after.startsWith(prefix) && !after.slice(prefix.length).includes("+")
      ? `${before}/${after.slice(prefix.length)}` : `${before} / ${after}`;
  }).join(" / ");
}

/** Keep the existing window-mode hint with defaults, and name the configured keys otherwise. */
export function navigationDirectionLabel(bindings: ResolvedKeybindings, mode: ShortcutDisplayMode): string {
  const directions = ["left", "down", "up", "right"] as const;
  if (directions.every((direction) => !bindings.actionsById.get(`navigate-${direction}`)?.custom)) return "arrows";
  return directions.flatMap((direction) => formatActionChords(bindings, `navigate-${direction}`, mode).slice(0, 1)).join("/") || "unbound";
}
