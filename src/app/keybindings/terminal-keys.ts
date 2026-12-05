import { useSyncExternalStore } from "react";
import { createListenerSet } from "../../utils/listeners";
import type { KeyChord } from "./chord";

/**
 * Whether the terminal reports Control with any key (the kitty keyboard protocol), as the terminal
 * host learns it from the terminal's answers at start: true when it does, false when the terminal answered without it, null before it answers and outside a terminal.
 */
let reportsControlKeys: boolean | null = null;
const listeners = createListenerSet();

export function setTerminalReportsControlKeys(value: boolean | null): void {
  if (value === reportsControlKeys) return;
  reportsControlKeys = value;
  listeners.notify();
}

/** Whether the terminal reports Control with any key, as last learnt (`useTerminalReportsControlKeys` re-renders on it). */
export function terminalReportsControlKeys(): boolean | null {
  return reportsControlKeys;
}

export function useTerminalReportsControlKeys(): boolean | null {
  return useSyncExternalStore(listeners.subscribe, () => reportsControlKeys, () => null);
}

/**
 * Whether a terminal without the kitty protocol can send the chord: not Control with a digit, nor Control
 * with Shift, which arrives as Control alone (Ctrl+Shift+G as Ctrl+G), as it does through tmux.
 */
export function legacyTerminalSends(chord: KeyChord): boolean {
  const control = chord.ctrl || chord.primary;
  return !(control && (chord.shift || chord.key === "digit" || /^[0-9]$/.test(chord.key)));
}
