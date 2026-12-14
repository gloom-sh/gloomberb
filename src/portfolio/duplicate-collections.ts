import type { WatchlistGroup } from "../types/ticker";
import { parseCollectionRef } from "../team/collections";
import { normalizeWatchlistGroups } from "./watchlist-groups";

interface CollectionEntry {
  id: string;
  teamId?: string;
  groups?: WatchlistGroup[];
}

/**
 * A team list keeps its team: a copy synced by a build that dropped `teamId` gets it back from its
 * `team:<teamId>:<id>` id, so the team's refresh replaces it instead of adding the team's list beside it.
 */
export function withTeamFromId<T extends CollectionEntry>(entry: T): T {
  if (entry.teamId) return entry;
  const ref = parseCollectionRef(entry.id);
  return ref.scope === "team" && ref.teamId ? { ...entry, teamId: ref.teamId } : entry;
}

/**
 * Watchlists or portfolios with one entry per id, where each id first appears. Entries that share an
 * id are one list shown twice: tickers name their lists by id, so the copies always hold the same
 * symbols. The first copy keeps its name and settings, a field only a later copy has is kept, and a
 * watchlist keeps the groups of every copy. Lists with different ids are never merged, whatever
 * their names: one made on purpose stays. Returns `entries` itself when nothing changed.
 */
export function mergeDuplicateCollections<T extends CollectionEntry>(entries: readonly T[]): T[] {
  const byId = new Map<string, T>();
  let changed = false;
  for (const entry of entries) {
    const own = withTeamFromId(entry);
    if (own !== entry) changed = true;
    const kept = byId.get(own.id);
    if (!kept) {
      byId.set(own.id, own);
      continue;
    }
    changed = true;
    byId.set(own.id, mergeCopy(kept, own));
  }
  return changed ? [...byId.values()] : entries as T[];
}

function mergeCopy<T extends CollectionEntry>(kept: T, copy: T): T {
  let merged: T = kept;
  for (const [key, value] of Object.entries(copy)) {
    if (value !== undefined && (merged as Record<string, unknown>)[key] === undefined) merged = { ...merged, [key]: value };
  }
  if (!kept.groups && !copy.groups) return merged;
  // A symbol stays in the first copy's group; a group only the later copy has is added after.
  const groups = normalizeWatchlistGroups([...kept.groups ?? [], ...copy.groups ?? []]);
  const { groups: _groups, ...rest } = merged;
  return (groups ? { ...rest, groups } : rest) as T;
}
