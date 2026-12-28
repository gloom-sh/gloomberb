import { useSyncExternalStore, type RefObject } from "react";
import { textIndexAtCaret, type InputRenderable } from "../../../ui/host";
import { createListenerSet } from "../../../utils/listeners";
import type { DialogKeyHint } from "../../ui/frame";

/** What the header prompt needs to act as the command bar's input while the bar is open. */
export interface CommandBarPromptBinding {
  /** Changes per screen so the input remounts with a fresh buffer. */
  screenKey: string;
  query: string;
  placeholder: string;
  /** Completion drawn after the typed text on the root screen, e.g. the ticker after "QQ". */
  ghostSuffix: string | null;
  /** Keys the prompt names at its end for the selected row (selection-hint.ts), or null. */
  keyHints: DialogKeyHint[] | null;
  onQueryChange: (query: string) => void;
}

let binding: CommandBarPromptBinding | null = null;
const listeners = createListenerSet();

/**
 * The prompt's field while the bar is open, so the bar's own editing keys (Ctrl+W, Ctrl+U) act at the
 * caret the person sees, as in every other field, and leave the caret where the text was cut.
 */
let promptInput: RefObject<InputRenderable | null> | null = null;
let pendingCaret: { query: string; caret: number } | null = null;

export function attachCommandBarPromptInput(input: RefObject<InputRenderable | null>): () => void {
  promptInput = input;
  return () => {
    if (promptInput === input) promptInput = null;
  };
}

/** Only a host that reports lost focus can disqualify a pending keyboard choice. */
export function commandBarPromptBlurred(): boolean {
  return promptInput?.current?.focused === false;
}

/** Where the prompt's caret is now, as an index into its text, or null with no prompt open. */
export function commandBarPromptCaret(): number | null {
  const input = promptInput?.current;
  const offset = input?.cursorOffset;
  return input && typeof offset === "number" ? textIndexAtCaret(input, offset) : null;
}

/** Asks the prompt to put its caret at `caret` once it shows `query`. */
export function placeCommandBarPromptCaret(query: string, caret: number): void {
  pendingCaret = { query, caret };
}

/** The caret asked for with `query`, once: the prompt reads it when it shows that query. */
export function takeCommandBarPromptCaret(query: string): number | null {
  const pending = pendingCaret;
  pendingCaret = null;
  return pending && pending.query === query ? pending.caret : null;
}

function sameBinding(a: CommandBarPromptBinding | null, b: CommandBarPromptBinding | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.screenKey === b.screenKey
    && a.query === b.query
    && a.placeholder === b.placeholder
    && a.ghostSuffix === b.ghostSuffix
    && a.keyHints === b.keyHints
    && a.onQueryChange === b.onQueryChange;
}

export function publishCommandBarPrompt(next: CommandBarPromptBinding | null): void {
  if (sameBinding(binding, next)) return;
  binding = next;
  listeners.notify();
}

function getSnapshot(): CommandBarPromptBinding | null {
  return binding;
}

export function useCommandBarPromptBinding(): CommandBarPromptBinding | null {
  return useSyncExternalStore(listeners.subscribe, getSnapshot, getSnapshot);
}
