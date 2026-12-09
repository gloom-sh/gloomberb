import { useLayoutEffect, useRef } from "react";
import { isTypingChord, matchesKeyChord, parseKeyChord, type KeyChord } from "../../../../app/keybindings/chord";
import { matchesNavigationKey, useKeybindings, type ResolvedKeybindings } from "../../../../app/keybindings";
import { useShortcut, type KeyEventLike } from "../../../../react/input";
import { hintMayRepeat } from "../../../../react/key-repeat";
import { useOptionalAppSelector } from "../../../../state/app/context";
import type { CombinedPaneFooter } from "./model";

const chordCache = new Map<string, KeyChord | null>();

/** Each mounted pane's current footer, for the pane menu to list its actions. */
const paneFooters = new Map<string, CombinedPaneFooter>();

export function getPaneFooter(paneId: string): CombinedPaneFooter | undefined {
  return paneFooters.get(paneId);
}

/**
 * Hint keys are written the way the footer shows them: `a`, `!`, `Enter`,
 * `Ctrl+S`, and `G` for Shift+G, since a capital is what the user presses.
 */
function hintChord(key: string): KeyChord | null {
  let chord = chordCache.get(key);
  if (chord === undefined) {
    chord = parseKeyChord(key);
    if (chord && /^[A-Z]$/.test(key)) chord = { ...chord, shift: true };
    chordCache.set(key, chord);
  }
  return chord;
}

/** The footer action a key press names: an enabled hint, or an info segment that advertises a shortcut. */
function resolvePaneFooterKey(
  footer: CombinedPaneFooter,
  event: KeyEventLike,
  typingBlocked: boolean,
  bindings: ResolvedKeybindings,
): (() => void) | null {
  const candidates: Array<{ key: string; press: () => void }> = [];
  for (const hint of [...footer.hints, ...footer.keys]) {
    if (hint.disabled || !hint.onPress || hint.navigationAction) continue;
    const onPress = hint.onPress;
    candidates.push({ key: hint.key, press: () => onPress() });
  }
  for (const segment of footer.info) {
    if (segment.disabled || !segment.onPress || !segment.shortcut) continue;
    candidates.push({ key: segment.shortcut, press: segment.onPress });
  }
  for (const candidate of candidates) {
    const chord = hintChord(candidate.key);
    if (!chord || !matchesKeyChord(chord, event)) continue;
    if (typingBlocked && isTypingChord(chord)) return null;
    return candidate.press;
  }
  if (!typingBlocked) {
    for (const key of [...footer.hints, ...footer.keys]) {
      if (!key.disabled && key.onPress && key.navigationAction && matchesNavigationKey(bindings, key.navigationAction, event)) {
        return () => key.onPress?.();
      }
    }
  }
  return null;
}

/**
 * Every footer hint is a key binding while its pane is focused, so a pane that shows `[a]dd` does not
 * also have to remember to bind `a`.
 */
export function PaneFooterKeys({
  paneId,
  footer,
  focused,
}: {
  paneId: string;
  footer: CombinedPaneFooter;
  focused: boolean;
}): null {
  useLayoutEffect(() => {
    paneFooters.set(paneId, footer);
  }, [footer, paneId]);
  useLayoutEffect(() => () => {
    paneFooters.delete(paneId);
  }, [paneId]);
  const inputCaptured = useOptionalAppSelector((state) => state.inputCaptured, false);
  const bindings = useKeybindings();
  const footerRef = useRef(footer);
  footerRef.current = footer;
  const inputCapturedRef = useRef(inputCaptured);
  inputCapturedRef.current = inputCaptured;

  useShortcut((event) => {
    if (event.defaultPrevented || event.propagationStopped) return;
    const typingBlocked = inputCapturedRef.current || event.targetEditable === true;
    const press = resolvePaneFooterKey(footerRef.current, event, typingBlocked, bindings);
    if (!press) return;
    event.preventDefault();
    event.stopPropagation();
    // A held key pressed the hint when it went down; only a movement or zoom key presses it again.
    if (event.repeat === true && !hintMayRepeat(event)) return;
    press();
  }, { phase: "after", enabled: focused });
  return null;
}
