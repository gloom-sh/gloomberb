import { createListenerSet } from "../../utils/listeners";

/** A request handed to Help > Shortcuts. */
export type KeybindingCaptureRequest =
  | { kind: "command"; query: string }
  | { kind: "review" };

let pending: KeybindingCaptureRequest | null = null;
const listeners = createListenerSet();

export function requestKeybindingCapture(request: KeybindingCaptureRequest): void {
  pending = request;
  listeners.notify();
}

/** Whether a request is waiting, for a pane deciding which tab to open on. */
export function hasKeybindingCaptureRequest(): boolean {
  return pending !== null;
}

/** Returns and clears the pending request, so it is honoured exactly once. */
export function takeKeybindingCaptureRequest(): KeybindingCaptureRequest | null {
  const request = pending;
  pending = null;
  return request;
}

export const subscribeKeybindingCapture = listeners.subscribe;
