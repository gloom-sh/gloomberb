import { layoutDisplayName } from "../i18n/workspace-names";
import { formatShortDate } from "../utils/datetime-format";
import {
  findPaneInstance,
  type LayoutConfig,
  type LayoutOrigin,
  type PaneInstanceConfig,
} from "../types/config";
import { getDockedPaneIds, layoutWindowCounts, withoutTransientPanes } from "../layout/pane-manager";
import type { PaneDef } from "../types/plugin";
import type { PaneRuntimeState } from "../core/state/app/types";
import { fuzzyFilter } from "../utils/fuzzy-search";
import type { TeamAccentColor, TeamSummary } from "../api-client";
import type { CloudLayoutEntry } from "./cloud";
import { linkedLayoutStatus, type LinkedLayoutStatus } from "./linked";
import type { LayoutMarketplaceEntry, PublishableLayoutContext } from "../shares/portable-layout";
import { paneImagery, type PaneImagery } from "./pane-imagery";
import { logFailure } from "../utils/log-failure";

type PanePlacement = "docked" | "floating" | "detached";

export interface GalleryPaneSummary {
  instanceId: string;
  paneId: string;
  /**
   * The pane's own window title ("Curve \u00b7 BZ"), as its type names the window or as it was saved, so
   * two panes of one type are told apart; else the registered pane name, or the raw pane id when the type is not installed.
   */
  name: string;
  icon: string;
  /** Public fixed ticker shown in the preview, unless the title already names it; follow bindings remain structural. */
  symbol: string | null;
  linked: boolean;
  placement: PanePlacement;
  missing: boolean;
  imagery: PaneImagery;
}

export interface GalleryEntry {
  id: string;
  marketplaceId: string | null;
  kind: "owned" | "community" | "team";
  /** Localized tab label. Sharing still uses the saved name. */
  displayName?: string;
  name: string;
  layout: LayoutConfig;
  paneState: Record<string, PaneRuntimeState>;
  /** Index into config.layouts; community entries have none, team entries have one when linked locally. */
  index: number | null;
  active: boolean;
  author: string | null;
  publishedAt: string | null;
  /** Team entries and linked owned entries. */
  team?: { id: string; name: string; shortName: string; accentColor: TeamAccentColor };
  revision?: number;
  /** Owned entries linked to a team layout. */
  linked?: LinkedLayoutStatus | null;
}

/** Saved layouts can keep instances that are no longer placed anywhere. */
function placedInstances(layout: LayoutConfig): Array<{ instance: PaneInstanceConfig; placement: PanePlacement }> {
  const placements: Array<[readonly string[], PanePlacement]> = [
    [getDockedPaneIds(layout), "docked"],
    [layout.floating.map((entry) => entry.instanceId), "floating"],
    [(layout.detached ?? []).map((entry) => entry.instanceId), "detached"],
  ];
  const result: Array<{ instance: PaneInstanceConfig; placement: PanePlacement }> = [];
  for (const [instanceIds, placement] of placements) {
    for (const instanceId of instanceIds) {
      const instance = findPaneInstance(layout, instanceId);
      if (instance) result.push({ instance, placement });
    }
  }
  return result;
}

/** The title a pane keeps for its window, as its header shows it. */
function savedPaneTitle(instance: PaneInstanceConfig): string | null {
  const title = typeof instance.title === "string" ? instance.title.trim() : "";
  return title && !/^(?:dm|group):/.test(title) ? title : null;
}

/** What a pane that names its windows by what they show calls this one, or null when it does not say. */
function derivedPaneTitle(def: PaneDef | undefined, instance: PaneInstanceConfig): string | null {
  if (!def?.instanceTitle) return null;
  try {
    const title: unknown = def.instanceTitle(instance);
    return typeof title === "string" && title.trim() ? title.trim() : null;
  } catch (error) {
    return logFailure("layout-marketplace.model", "Read derived pane title failed", null)(error);
  }
}

/**
 * Each window as the browser lists it, by its own title: the one its pane
 * derives from what it shows, else the title it saved, else the pane's name.
 */
export function summarizeLayoutPanes(
  layout: LayoutConfig,
  panes: ReadonlyMap<string, PaneDef>,
): GalleryPaneSummary[] {
  return placedInstances(layout).map(({ instance, placement }) => {
    const def = panes.get(instance.paneId);
    // A pane that names its windows by what they show is asked first: a saved title can predate it.
    const title = derivedPaneTitle(def, instance) ?? savedPaneTitle(instance);
    const symbol = instance.binding?.kind === "fixed" ? instance.binding.symbol : null;
    return {
      instanceId: instance.instanceId,
      paneId: instance.paneId,
      name: title ?? def?.name ?? instance.paneId,
      icon: (def?.icon ?? instance.paneId.charAt(0) ?? "?").toUpperCase().slice(0, 2),
      symbol: symbol && !title?.split(/\s+/).includes(symbol) ? symbol : null,
      linked: instance.binding?.kind === "follow",
      placement,
      missing: !def,
      imagery: paneImagery(instance.paneId),
    };
  });
}

export function missingPaneIds(
  layout: LayoutConfig,
  panes: ReadonlyMap<string, PaneDef>,
): string[] {
  return [...new Set(placedInstances(layout)
    .map(({ instance }) => instance.paneId)
    .filter((paneId) => !panes.has(paneId)))];
}

export function describeArrangement(layout: LayoutConfig): string {
  // Counted as `gloom layout` counts them, the Layouts window itself left out.
  const counts = layoutWindowCounts(layout);
  const parts = [`${counts.docked} docked`];
  if (counts.floating > 0) parts.push(`${counts.floating} floating`);
  if (counts.detached > 0) parts.push(`${counts.detached} detached`);
  return parts.join(" · ");
}

function galleryEntrySearchText(
  entry: GalleryEntry,
  panes: ReadonlyMap<string, PaneDef>,
): string {
  return [
    entry.name,
    ...(entry.displayName && entry.displayName !== entry.name ? [entry.displayName] : []),
    entry.author ?? "",
    ...summarizeLayoutPanes(entry.layout, panes).map((pane) => `${pane.paneId} ${pane.name}`),
  ].join(" ");
}

export function filterGalleryEntries(
  entries: GalleryEntry[],
  query: string,
  panes: ReadonlyMap<string, PaneDef>,
): GalleryEntry[] {
  return fuzzyFilter(entries, query.trim(), (entry) => galleryEntrySearchText(entry, panes));
}

function marketplaceAuthorLabel(author: LayoutMarketplaceEntry["author"]): string {
  return author.username ? `@${author.username}` : author.displayName;
}

export function formatPublishedAt(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return formatShortDate(date);
}

export function buildOwnedEntries(
  layouts: readonly {
    id?: string;
    nameIsDefault?: boolean;
    name: string;
    layout: LayoutConfig;
    paneState?: Record<string, PaneRuntimeState>;
    origin?: LayoutOrigin;
  }[],
  activeIndex: number,
  options: {
    panes?: ReadonlyMap<string, PaneDef>;
    teams?: readonly TeamSummary[];
    remoteRevisions?: ReadonlyMap<string, number>;
    config?: PublishableLayoutContext["config"];
  } = {},
): GalleryEntry[] {
  return layouts.map((saved, index) => {
    const team = saved.origin ? options.teams?.find((entry) => entry.id === saved.origin?.teamId) : undefined;
    const linked = saved.origin && options.panes
      ? linkedLayoutStatus(saved, options.panes, options.remoteRevisions?.get(saved.origin.layoutId), options.config)
      : null;
    return {
      id: `owned:${index}`,
      marketplaceId: saved.origin?.layoutId ?? null,
      kind: "owned" as const,
      name: saved.name,
      displayName: layoutDisplayName(saved, layouts),
      layout: withoutTransientPanes(saved.layout),
      paneState: saved.paneState ?? {},
      index,
      active: index === activeIndex,
      author: null,
      publishedAt: null,
      ...(team ? { team: { id: team.id, name: team.name, shortName: team.shortName, accentColor: team.accentColor } } : {}),
      ...(saved.origin ? { revision: saved.origin.revision } : {}),
      linked,
    };
  });
}

/** Team layouts from the server; a local tab linked to one carries its index. */
export function buildTeamEntries(
  items: readonly CloudLayoutEntry[],
  teams: readonly TeamSummary[],
  layouts: readonly { origin?: LayoutOrigin }[],
): GalleryEntry[] {
  const teamById = new Map(teams.map((team) => [team.id, team]));
  return items.flatMap((item) => {
    const team = teamById.get(item.owner.id);
    if (item.owner.kind !== "team" || !team) return [];
    const index = layouts.findIndex((saved) => saved.origin?.layoutId === item.id);
    return [{
      id: `team:${item.id}`,
      marketplaceId: item.id,
      kind: "team" as const,
      name: item.name,
      layout: item.layout,
      paneState: item.paneState,
      index: index >= 0 ? index : null,
      active: false,
      author: marketplaceAuthorLabel(item.author),
      publishedAt: item.publishedAt,
      team: { id: team.id, name: team.name, shortName: team.shortName, accentColor: team.accentColor },
      revision: item.revision,
    }];
  });
}

export function buildCommunityEntries(items: readonly LayoutMarketplaceEntry[]): GalleryEntry[] {
  return items.map((item) => ({
    id: `community:${item.id}`,
    marketplaceId: item.id,
    kind: "community" as const,
    name: item.name,
    layout: item.layout,
    paneState: item.paneState,
    index: null,
    active: false,
    author: marketplaceAuthorLabel(item.author),
    publishedAt: item.publishedAt,
  }));
}

/** The entry the desktop previews: the picked one, else the layout in use, else the first. */
export function resolvePreviewEntry(gallery: {
  entries: readonly GalleryEntry[];
  owned: readonly GalleryEntry[];
  selectedId: string | null;
}): GalleryEntry | null {
  return gallery.entries.find((entry) => entry.id === gallery.selectedId)
    ?? gallery.owned.find((entry) => entry.active)
    ?? gallery.entries[0]
    ?? null;
}
