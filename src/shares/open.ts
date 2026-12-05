import type { PaneShareData } from "./payload";

/** How a share link opens in this window. */
type ShareOpener = (id: string, options: { fallback?: () => void }) => Promise<void>;

/**
 * How a pane share held here opens, the one a link carries once it is read: an Ask Gloom answer keeps
 * each source as one, and makes it a link only when the answer is shared.
 */
type SharedPaneOpener = (share: PaneShareData, options?: SharedPaneOptions) => Promise<void>;

/** `docked` sets the pane in the layout's grid, to stay; without it the pane floats, as a link's does. */
interface SharedPaneOptions {
  placement?: "floating" | "docked";
}

let opener: ShareOpener | null = null;
let paneOpener: SharedPaneOpener | null = null;

export function registerShareOpener(next: ShareOpener, nextPane?: SharedPaneOpener): () => void {
  opener = next;
  if (nextPane) paneOpener = nextPane;
  return () => {
    if (opener === next) opener = null;
    if (nextPane && paneOpener === nextPane) paneOpener = null;
  };
}

/** Opens a shared pane here, or runs `fallback` when nothing in this window opens shares. */
export function openShareLink(id: string, fallback?: () => void): void {
  if (!opener) {
    fallback?.();
    return;
  }
  void opener(id, { fallback });
}

/** Opens a pane share's pane as its link would, or runs `unavailable` when nothing in this window opens shares. */
export function openSharedPane(share: PaneShareData, unavailable?: () => void, options?: SharedPaneOptions): void {
  if (!paneOpener) {
    unavailable?.();
    return;
  }
  void paneOpener(share, options);
}
