import type { AppConfig } from "../types/config";
import { createListenerSet } from "../utils/listeners";

/**
 * A full view: a place that takes the whole window beside the saved layouts,
 * with a tab of its own before theirs. It is one pane drawn across the
 * window without a pane's chrome, so everything a pane can do works in it,
 * and it is in no layout: nothing moves, closes or saves it.
 *
 * Once opened it stays mounted behind the layouts, so work started in it
 * goes on while a layout is on screen.
 */
export interface FullView {
  id: string;
  /** The tab's text. */
  label: string;
  /** The plugin it comes with: it is gone while that plugin is off. */
  pluginId: string;
  /** The pane type it draws. */
  paneType: string;
  /** The pane instance it is there; never one a layout holds. */
  paneId: string;
  /**
   * Whether it is offered now, from the profile's settings and anything else
   * it reads (the account). `subscribe` tells of a change to the latter.
   */
  isAvailable(config: AppConfig): boolean;
  /** Something finished in it while a layout was on screen: its tab is marked until it is opened. */
  needsAttention?(): boolean;
  /** Takes its tab away, from the tab's own menu. */
  hide?(): void;
  subscribe?(listener: () => void): () => void;
}

const fullViews = new Map<string, { view: FullView; unsubscribe: () => void }>();
const listeners = createListenerSet();
let version = 0;

function changed(): void {
  version += 1;
  listeners.notify();
}

/** Offers a full view until the returned function is called. */
export function registerFullView(view: FullView): () => void {
  fullViews.get(view.id)?.unsubscribe();
  const entry = { view, unsubscribe: view.subscribe?.(changed) ?? (() => {}) };
  fullViews.set(view.id, entry);
  changed();
  return () => {
    if (fullViews.get(view.id) !== entry) return;
    entry.unsubscribe();
    fullViews.delete(view.id);
    changed();
  };
}

/** Tells of a full view added, removed, or changed in what it offers or marks. */
export const subscribeFullViews = listeners.subscribe;

/** Changes with every such change, for `useSyncExternalStore`. */
export function fullViewsVersion(): number {
  return version;
}

/** How the app puts a full view on screen. Bound by the window that shows them: the main one. */
interface FullViewHost {
  getConfig(): AppConfig;
  open(id: string): void;
}

let host: FullViewHost | null = null;

export function bindFullViewHost(next: FullViewHost): () => void {
  host = next;
  changed();
  return () => {
    if (host !== next) return;
    host = null;
    changed();
  };
}

/** The full views on offer under `config`, in the order registered. None in a window that shows none. */
export function availableFullViews(config: AppConfig): FullView[] {
  if (!host) return [];
  const off = config.disabledPlugins ?? [];
  return [...fullViews.values()]
    .map((entry) => entry.view)
    .filter((view) => !off.includes(view.pluginId) && view.isAvailable(config));
}

/** The full view that has the window: the one `activeFullViewId` names, while it is on offer. */
export function activeFullView(state: { config: AppConfig; activeFullViewId?: string | null }): FullView | null {
  if (!state.activeFullViewId) return null;
  return availableFullViews(state.config).find((view) => view.id === state.activeFullViewId) ?? null;
}

/** Puts the full view on screen. False when it is not on offer, so the caller opens what it opened before. */
export function openFullView(id: string): boolean {
  if (!host) return false;
  if (!availableFullViews(host.getConfig()).some((view) => view.id === id)) return false;
  host.open(id);
  return true;
}
