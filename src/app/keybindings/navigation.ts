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

/** The move-row keys: the selected row itself one place up or down, where the reader orders the rows (`DataTableProps.rowReorder`). */
export function rowMoveStep(bindings: ResolvedKeybindings, event: NavigationEvent): -1 | 0 | 1 {
  if (event.targetEditable) return 0;
  const id = navigationActionId(bindings, event);
  return id === "move-row-up" ? -1 : id === "move-row-down" ? 1 : 0;
}

/** The key a menu shows beside a row's move, its first one. */
export function rowMoveKey(bindings: ResolvedKeybindings, direction: "up" | "down"): string | undefined {
  const chord = bindings.actionsById.get(`move-row-${direction}`)?.chords[0];
  return chord && serializeKeyChord(chord);
}

function navigationChords(bindings: ResolvedKeybindings, action: NavigationAction): string[] {
  return bindings.actionsById.get(`navigate-${action}`)?.chords.map((chord) => {
    const text = serializeKeyChord(chord);
    return /^[A-Z]$/.test(text) ? chord.key : text;
  }) ?? [];
}

// Hints name only an action's first key, so a bar reads "() range", not every alternate bound to it.
// Every bound key still works: matching goes through matchesNavigationKey.
export function navigationKeyLabel(bindings: ResolvedKeybindings, action: NavigationAction): string | undefined {
  return navigationChords(bindings, action)[0];
}

export function navigationPairLabel(bindings: ResolvedKeybindings, kind: "view" | "subview" | "item"): string {
  const before = navigationChords(bindings, `prev-${kind}`)[0];
  const after = navigationChords(bindings, `next-${kind}`)[0];
  if (!before || !after) return before ?? after ?? "";
  if (isNavigationPunctuation(before) && isNavigationPunctuation(after)) return before + after;
  const prefix = before.slice(0, before.lastIndexOf("+") + 1);
  return prefix && after.startsWith(prefix) && !after.slice(prefix.length).includes("+")
    ? `${before}/${after.slice(prefix.length)}` : `${before} / ${after}`;
}

/** Keep the existing window-mode hint with defaults, and name the configured keys otherwise. */
export function navigationDirectionLabel(bindings: ResolvedKeybindings, mode: ShortcutDisplayMode): string {
  const directions = ["left", "down", "up", "right"] as const;
  if (directions.every((direction) => !bindings.actionsById.get(`navigate-${direction}`)?.custom)) return "arrows";
  return directions.flatMap((direction) => formatActionChords(bindings, `navigate-${direction}`, mode).slice(0, 1)).join("/") || "unbound";
}
