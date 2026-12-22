import { awaitsTicker } from "../../src/layout/pane-follow";
import type { LogEntry } from "../../src/utils/debug-log";
import { fallbackInstance, type CatalogEntry } from "./web-app";

export function terminalFallbackInstance(entry: CatalogEntry) {
  const instance = fallbackInstance(entry);
  return awaitsTicker(instance) ? { ...instance, binding: { kind: "fixed", symbol: "AAPL" } as const } : instance;
}

export function terminalRenderFailure(
  entry: { paneId: string; plugin?: string }, errors: readonly LogEntry[],
): { message: string; warning: boolean } | undefined {
  const prefix = `Pane ${entry.paneId} stopped rendering: `;
  let headlessWarning: { message: string; warning: true } | undefined;
  for (const error of errors) {
    if (error.level !== "error" || !error.message.startsWith(prefix)) continue;
    const message = error.message.slice(prefix.length);
    if (entry.plugin === "context" && error.source === entry.plugin && entry.paneId === "context-circuit" && message === "window is not defined") {
      headlessWarning = { message: "requires a browser window (window is not defined)", warning: true };
    } else {
      return { message: error.message, warning: false };
    }
  }
  return headlessWarning;
}
