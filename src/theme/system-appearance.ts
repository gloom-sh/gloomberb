/**
 * Whether the system is set to its dark or its light look, for an app that matches it: the browser's or the
 * window's on the desktop and the web, the terminal's own where the app runs in one. Null while nothing says.
 */
import { createListenerSet } from "../utils/listeners";
import type { ThemeAppearance } from "./themes";

const LIGHT_QUERY = "(prefers-color-scheme: light)";

let appearance: ThemeAppearance | null = null;
let documentQuery: MediaQueryList | null = null;
const listeners = createListenerSet();

export function setSystemAppearance(next: ThemeAppearance | null): void {
  if (next === appearance) return;
  appearance = next;
  listeners.notify();
}

function watchDocument(): void {
  if (documentQuery || typeof window === "undefined" || typeof window.matchMedia !== "function") return;
  const query = window.matchMedia(LIGHT_QUERY);
  documentQuery = query;
  appearance = query.matches ? "light" : "dark";
  query.addEventListener?.("change", () => setSystemAppearance(query.matches ? "light" : "dark"));
}

export function systemAppearance(): ThemeAppearance | null {
  watchDocument();
  return appearance;
}

/** Calls `listener` when the system turns dark or light. Returns the unsubscribe. */
export function subscribeSystemAppearance(listener: () => void): () => void {
  watchDocument();
  return listeners.subscribe(listener);
}
