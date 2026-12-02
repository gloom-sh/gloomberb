import { isTickerPaneId, normalizePaneLayout } from "../../src/types/config";
import type { LogEntry } from "../../src/utils/debug-log";
import { fallbackInstance, type CatalogEntry } from "./web-app";

export function terminalFallbackInstance(entry: CatalogEntry) {
  const instance = fallbackInstance(entry);
  if (instance.binding.kind !== "none" || !isTickerPaneId(instance.paneId)) return instance;
  const layout = normalizePaneLayout({
    dockRoot: { kind: "pane", instanceId: instance.instanceId },
    instances: [instance], floating: [], detached: [],
  });
  return layout.dockRoot ? instance : { ...instance, binding: { kind: "fixed", symbol: "AAPL" } as const };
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
