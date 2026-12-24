import type { PortfolioCash, WatchlistFormula, WatchlistGroup } from "../types/ticker";
import { parseCollectionRef } from "../team/collections";
import { stableStringify } from "../utils/hash";
import { portfolioCashBalances, withPortfolioCashBalances } from "./cash-balances";
import { normalizeWatchlistFormulas } from "./watchlist-formulas";
import { normalizeWatchlistGroups } from "./watchlist-groups";
import { normalizeWatchlistOrder } from "./watchlist-order";

interface CollectionEntry {
  id: string;
  teamId?: string;
  groups?: WatchlistGroup[];
  order?: string[];
  formulas?: Record<string, WatchlistFormula>;
  cash?: PortfolioCash;
  otherCash?: PortfolioCash[];
  targetWeights?: Record<string, number>;
}

/** Fields two copies combine part by part, rather than having to agree on as a whole. */
const PART_FIELDS = new Set(["groups", "order", "formulas", "cash", "otherCash", "targetWeights"]);

/**
 * A team list keeps its team: a copy synced by a build that dropped `teamId` gets it back from its
 * `team:<teamId>:<id>` id, so the team's refresh replaces it instead of adding the team's list beside it.
 */
function withTeamFromId<T extends CollectionEntry>(entry: T): T {
  if (entry.teamId) return entry;
  const ref = parseCollectionRef(entry.id);
  return ref.scope === "team" && ref.teamId ? { ...entry, teamId: ref.teamId } : entry;
}

/**
 * Watchlists or portfolios with one entry per id, where each id first appears. Entries that share an
 * id are one list shown twice: tickers name their lists by id, so the copies always hold the same
 * symbols. Copies fold into one when nothing they hold disagrees: a field only one copy sets is kept,
 * a watchlist keeps the groups and formula rows of every copy and the first's row order, and a portfolio the cash of every currency and the
 * target of every symbol. Copies that disagree (two names, two USD balances, two targets for one
 * symbol) stay as they are, so nothing either holds is lost. Lists with different ids are never
 * merged, whatever their names: one made on purpose stays. Returns `entries` itself when nothing changed.
 */
export function mergeDuplicateCollections<T extends CollectionEntry>(entries: readonly T[]): T[] {
  const own = entries.map(withTeamFromId);
  const copies = new Map<string, T[]>();
  for (const entry of own) copies.set(entry.id, [...copies.get(entry.id) ?? [], entry]);
  const folded = new Map<string, T | null>();
  for (const [id, group] of copies) {
    folded.set(id, group.slice(1).reduce<T | null>((kept, copy) => kept && mergeCopy(kept, copy), group[0]!));
  }
  const result: T[] = [];
  const placed = new Set<string>();
  for (const entry of own) {
    const one = folded.get(entry.id);
    if (!one) result.push(entry);
    else if (!placed.has(entry.id)) {
      placed.add(entry.id);
      result.push(one);
    }
  }
  const changed = result.length !== entries.length || result.some((entry, index) => entry !== entries[index]);
  return changed ? result : entries as T[];
}

/** The two copies as one, the first's order and wording kept; null when they disagree. */
function mergeCopy<T extends CollectionEntry>(kept: T, copy: T): T | null {
  let merged = { ...kept } as Record<string, unknown>;
  for (const [key, value] of Object.entries(copy)) {
    if (value === undefined || PART_FIELDS.has(key)) continue;
    const held = merged[key];
    if (held === undefined) merged = { ...merged, [key]: value };
    else if (stableStringify(held) !== stableStringify(value)) return null;
  }
  if (kept.groups || copy.groups) {
    // A symbol stays in the first copy's group; a group only the later copy has is added after.
    const { groups: _groups, ...rest } = merged;
    const groups = normalizeWatchlistGroups([...kept.groups ?? [], ...copy.groups ?? []]);
    merged = groups ? { ...rest, groups } : rest;
  }
  if (kept.order || copy.order) {
    // The first copy's order, then the rows only the later one places.
    merged = { ...merged, order: normalizeWatchlistOrder([...kept.order ?? [], ...copy.order ?? []]) };
  }
  if (kept.formulas || copy.formulas) {
    const { formulas: _formulas, ...rest } = merged;
    const formulas = normalizeWatchlistFormulas({ ...copy.formulas, ...kept.formulas });
    merged = formulas ? { ...rest, formulas } : rest;
  }
  const extraCash = portfolioCashBalances(copy);
  if (extraCash.length > 0) {
    const balances = portfolioCashBalances(kept);
    for (const balance of extraCash) {
      const held = balances.find((entry) => entry.currency === balance.currency);
      if (!held) balances.push(balance);
      else if (held.amount !== balance.amount) return null;
    }
    merged = withPortfolioCashBalances(merged, balances);
  }
  if (copy.targetWeights) {
    const targets = { ...kept.targetWeights };
    for (const [symbol, weight] of Object.entries(copy.targetWeights)) {
      if (targets[symbol] === undefined) targets[symbol] = weight;
      else if (targets[symbol] !== weight) return null;
    }
    merged = { ...merged, targetWeights: targets };
  }
  return merged as T;
}
