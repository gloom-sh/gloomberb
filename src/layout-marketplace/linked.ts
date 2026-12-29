import type { PaneRuntimeState } from "../core/state/app/types";
import type { LayoutConfig, LayoutOrigin, SavedLayout } from "../types/config";
import type { PaneDef } from "../types/plugin";
import { layoutContentFingerprint, type CloudLayoutEntry } from "./cloud";
import { publishableMarketplaceLayout, type PublishableLayoutContext } from "../shares/portable-layout";
import { logFailure } from "../utils/log-failure";

export interface LinkedLayoutStatus {
  origin: LayoutOrigin;
  /** Local content differs from the revision the tab last matched, or cannot be compared with it. */
  dirty: boolean;
  /** The team holds a revision newer than the one linked. */
  updateAvailable: number | null;
}

/** Whether a pane titles its windows from what they show, so the title is no edit of its own. */
function derivesTitle(panes: ReadonlyMap<string, PaneDef>): (paneId: string) => boolean {
  return (paneId) => panes.get(paneId)?.instanceTitle !== undefined;
}

/**
 * Fingerprints a saved tab the same way the server sees it: through the
 * publishable projection, so private fields and geometry never count as
 * edits. Throws only when the layout cannot be projected at all.
 */
function fingerprintSavedLayout(
  layout: LayoutConfig,
  paneState: Record<string, PaneRuntimeState>,
  panes: ReadonlyMap<string, PaneDef>,
  context: PublishableLayoutContext,
): string | null {
  try {
    return layoutContentFingerprint(publishableMarketplaceLayout(layout, paneState, panes, context), derivesTitle(panes));
  } catch (error) {
    return logFailure("layout-marketplace.linked", "Fingerprint linked layout failed", null)(error);
  }
}

export function linkedLayoutStatus(
  saved: Pick<SavedLayout, "layout" | "paneState" | "origin">,
  panes: ReadonlyMap<string, PaneDef>,
  remoteRevision: number | null | undefined,
  { config, tickers }: Pick<PublishableLayoutContext, "config" | "tickers"> = {},
): LinkedLayoutStatus | null {
  const { origin } = saved;
  if (!origin) return null;
  const matches = (context: PublishableLayoutContext) => fingerprintSavedLayout(
    saved.layout,
    (saved.paneState ?? {}) as Record<string, PaneRuntimeState>,
    panes,
    context,
  ) === origin.contentHash;
  return {
    origin,
    // A tab that cannot be fingerprinted may hold edits, so a newer team revision asks instead of replacing it. One
    // published from here names its tickers for the others (a bare VOD on LSE as VOD:XLON), which is no edit either.
    dirty: !matches({ config }) && !(tickers?.size && matches({ config, tickers })),
    updateAvailable: remoteRevision != null && remoteRevision > origin.revision ? remoteRevision : null,
  };
}

/** Marker for a status bar tab: `*` dirty, `↓` update waiting, both when both. */
export function linkedLayoutMarker(status: LinkedLayoutStatus | null): string {
  if (!status) return "";
  return `${status.dirty ? "*" : ""}${status.updateAvailable ? "↓" : ""}`;
}

type Listener = () => void

/**
 * What the last check said each linked layout's team revision is. Small and
 * in memory: it is re-derived on start and whenever a layout-updated card
 * arrives, so nothing here needs to survive a restart.
 */
class LinkedLayoutUpdates {
  private remote = new Map<string, number>();
  private readonly listeners = new Set<Listener>();

  remoteRevision(layoutId: string): number | null {
    return this.remote.get(layoutId) ?? null;
  }

  setRemoteRevision(layoutId: string, revision: number): void {
    if (this.remote.get(layoutId) === revision) return;
    this.remote = new Map(this.remote).set(layoutId, revision);
    for (const listener of this.listeners) listener();
  }

  forget(layoutId: string): void {
    if (!this.remote.has(layoutId)) return;
    this.remote = new Map(this.remote);
    this.remote.delete(layoutId);
    for (const listener of this.listeners) listener();
  }

  snapshot(): ReadonlyMap<string, number> {
    return this.remote;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export const linkedLayoutUpdates = new LinkedLayoutUpdates();

/**
 * The auto-pull rule from the plan, decided per tab:
 * clean and newer on the server pulls silently; dirty and newer asks.
 */
export function decideLinkedAction(
  status: LinkedLayoutStatus | null,
): "pull" | "ask" | "none" {
  if (!status || !status.updateAvailable) return "none";
  return status.dirty ? "ask" : "pull";
}

export function originFromEntry(entry: CloudLayoutEntry, panes: ReadonlyMap<string, PaneDef>): LayoutOrigin | null {
  if (entry.owner.kind !== "team") return null;
  return {
    kind: "team",
    teamId: entry.owner.id,
    layoutId: entry.id,
    revision: entry.revision,
    contentHash: layoutContentFingerprint(entry, derivesTitle(panes)),
    syncedAt: new Date().toISOString(),
  };
}

/**
 * The origin with its hash taken again from the revision it links, when an
 * older build hashed that same revision another way (it counted a title the
 * pane derives). Null when the hashes agree, or when the team holds another
 * revision, whose content says nothing about the one linked.
 */
export function rehashedOrigin(
  origin: LayoutOrigin,
  entry: CloudLayoutEntry,
  panes: ReadonlyMap<string, PaneDef>,
): LayoutOrigin | null {
  if (entry.id !== origin.layoutId || entry.revision !== origin.revision) return null;
  const contentHash = layoutContentFingerprint(entry, derivesTitle(panes));
  return contentHash === origin.contentHash ? null : { ...origin, contentHash };
}
