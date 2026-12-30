import { portfolioCashBalances, withPortfolioCashBalances } from "../portfolio/cash-balances";
import { watchlistFormulas } from "../portfolio/watchlist-formulas";
import { watchlistGroups } from "../portfolio/watchlist-groups";
import { STOCK_WATCHLIST } from "../tickers/starter-symbols";
import { createDefaultConfig } from "../types/config";
import type { Portfolio, Watchlist } from "../types/ticker";
import { isRecord } from "../utils/guards";
import { stableStringify } from "../utils/hash";

/** A watchlist or a portfolio, as it is synced. */
type Entry = { id: string } & Partial<Omit<Portfolio & Watchlist, "id">>;

const same = (a: unknown, b: unknown) => a === b || stableStringify(a) === stableStringify(b);

/** What a user can change of an entry: not when its broker last synced, nor whether an older build said its name is ours. */
const intent = ({ lastSyncedAt: _syncedAt, nameIsDefault: _nameIsDefault, ...entry }: Entry) => entry;

/**
 * One value both sides may have changed since `before`. Changed on one side it is that side's; changed on both it
 * stays this device's, whose push carries it on: the last device to sync wins. A change beats a removal. Without a
 * copy both last agreed on, `before` is this device's own from when the pull began: what only one side has stays.
 */
function pick<T>(ours: T | undefined, theirs: T | undefined, before: T | undefined, synced: boolean, equal: (a: T, b: T) => boolean = same): T | undefined {
  if (theirs === undefined) return synced && before !== undefined && ours !== undefined && equal(ours, before) ? undefined : ours;
  if (ours === undefined) return before === undefined || (synced && !equal(theirs, before)) ? theirs : undefined;
  return before !== undefined && equal(ours, before) ? theirs : ours;
}

/** Whether an order is `before` rearranged, not `before` with rows that joined at its end or left it. */
function rearranged(order: readonly string[], before: readonly string[]): boolean {
  const kept = before.filter((key) => order.includes(key));
  return !same(order.slice(0, kept.length), kept);
}

/**
 * A watchlist's row order. Rearranged on both sides, one side's wins whole, as `pick` has it. A side that only had
 * tickers added or removed arranged nothing: the other side's order stands, a reset too, with those rows joined at
 * its end or gone.
 */
function mergeOrder(ours: string[] | undefined, theirs: string[] | undefined, before: string[] | undefined, synced: boolean): string[] | undefined {
  if (!synced || !before) return pick(ours, theirs, before, synced);
  if (!ours || !theirs) {
    const left = ours ?? theirs;
    return left && rearranged(left, before) ? left : undefined;
  }
  if (rearranged(ours, before)) return ours;
  const joined = ours.filter((key) => !before.includes(key) && !theirs.includes(key));
  return [...theirs.filter((key) => ours.includes(key) || !before.includes(key)), ...joined];
}

/** Whether an entry is as it was at the last sync, but for a watchlist's rows that joined or left its order, or formula rows that left it. */
function unchangedSince(entry: Entry, before: Entry): boolean {
  const [{ order, formulas, ...fields }, { order: orderBefore, formulas: formulasBefore, ...fieldsBefore }] = [intent(entry), intent(before)];
  return same(fields, fieldsBefore) && (!order || (orderBefore !== undefined && !rearranged(order, orderBefore)))
    && Object.keys(formulas ?? {}).every((key) => formulasBefore?.[key] !== undefined);
}

/** An entry as the parts that change one by one: each field, each currency's cash, each symbol's target and group, each formula row. */
function partsOf(entry: Entry | undefined): Map<string, unknown> {
  const { cash: _cash, otherCash: _otherCash, targetWeights, groups: _groups, formulas: _formulas, ...fields } = entry ?? {} as Entry;
  return new Map<string, unknown>([
    ...Object.entries(fields).filter(([, value]) => value !== undefined).map(([key, value]) => [`field ${key}`, value] as const),
    ...portfolioCashBalances(entry).map(({ currency, amount }) => [`cash ${currency}`, amount] as const),
    ...Object.entries(targetWeights ?? {}).map(([symbol, weight]) => [`target ${symbol}`, weight] as const),
    ...watchlistGroups(entry as Watchlist).flatMap(({ name, symbols }) => symbols.map((symbol) => [`group ${symbol}`, name] as const)),
    ...Object.entries(watchlistFormulas(entry as Watchlist)).map(([key, formula]) => [`formula ${key}`, formula] as const),
  ]);
}

function entryOf(parts: ReadonlyMap<string, unknown>): Entry {
  const kind = (prefix: string) => [...parts].flatMap(([key, value]) => (key.startsWith(`${prefix} `) ? [[key.slice(prefix.length + 1), value] as const] : []));
  const targets = kind("target");
  const formulas = kind("formula");
  const groups = new Map<string, string[]>();
  for (const [symbol, name] of kind("group")) groups.set(name as string, [...groups.get(name as string) ?? [], symbol]);
  return {
    ...withPortfolioCashBalances(Object.fromEntries(kind("field")), kind("cash").map(([currency, amount]) => ({ currency, amount: amount as number }))),
    ...(targets.length > 0 ? { targetWeights: Object.fromEntries(targets) as Record<string, number> } : {}),
    ...(groups.size > 0 ? { groups: [...groups].map(([name, symbols]) => ({ name, symbols })) } : {}),
    ...(formulas.length > 0 ? { formulas: Object.fromEntries(formulas) as Watchlist["formulas"] } : {}),
  } as Entry;
}

function mergeEntry(ours: Entry, theirs: Entry, before: Entry | undefined, synced: boolean): Entry {
  const nameIsDefault = theirs.nameIsDefault ?? ours.nameIsDefault;
  const [mine, pulled, base] = [intent(ours), intent(theirs), before && intent(before)] as [Entry, Entry, Entry | undefined];
  let merged = mine;
  if (!same(mine, pulled)) {
    if (synced && base && same(mine, base)) merged = pulled;
    else if (!synced || !base || !same(pulled, base)) {
      const [left, right, old] = [partsOf(mine), partsOf(pulled), partsOf(base)];
      merged = entryOf(new Map([...new Set([...left.keys(), ...right.keys()])].flatMap((key) => {
        const value = key === "field order"
          ? mergeOrder(mine.order, pulled.order, base?.order, synced)
          : pick(left.get(key), right.get(key), old.get(key), synced);
        return value === undefined ? [] : [[key, value] as const];
      })));
    }
  }
  // One that lost its broker on either side is synced by none.
  const isDetached = !merged.brokerId && !!(ours.brokerId || theirs.brokerId);
  const lastSyncedAt = isDetached ? 0 : Math.max(ours.lastSyncedAt ?? 0, theirs.lastSyncedAt ?? 0);
  const next = { ...merged, ...(lastSyncedAt > 0 ? { lastSyncedAt } : {}), ...(nameIsDefault !== undefined ? { nameIsDefault } : {}) };
  return same(next, ours) ? ours : next;
}

/** The starter list or portfolio every install begins with, as it came. */
function isUntouchedStarter(entry: Entry): boolean {
  const { portfolios, watchlists } = createDefaultConfig("");
  const { currency: _currency, ...fields } = intent(entry);
  return [...portfolios, ...watchlists].some(({ id, name }) => same(fields, { id, name }));
}

/**
 * Watchlists or portfolios of this device (`mine`) with the ones of a pulled copy, merged by id against the copy
 * both last agreed on. A list made on either side is kept, one deleted on one side goes unless the other changed
 * it since, and one changed on both merges part by part. `synced` null: this device never synced, so lists only
 * it has stay too, but for an untouched starter nothing is filed in.
 *
 * Null when a copy holds an id twice, for the caller to take or keep whole.
 */
export function mergeCollections(
  mine: readonly Entry[],
  pulled: readonly Entry[],
  synced: unknown,
  started: readonly Entry[],
  isFiled: (id: string) => boolean,
): Entry[] | null {
  const base = Array.isArray(synced) ? synced.filter((entry): entry is Entry => isRecord(entry) && typeof entry.id === "string") : null;
  const [ours, theirs, before] = ([mine, pulled, base ?? started] as Array<readonly Entry[]>).map((list) => new Map(list.map((entry) => [entry.id, entry])));
  if (ours!.size !== mine.length || theirs!.size !== pulled.length || before!.size !== (base ?? started).length) return null;
  // The order follows the cloud's, unless it was changed on this device alone.
  const movedFrom = (list: readonly Entry[]) => {
    const shared = list.filter(({ id }) => before!.has(id)).map(({ id }) => id);
    const kept = new Set(shared);
    return !same(shared, [...before!.keys()].filter((id) => kept.has(id)));
  };
  const order = base && movedFrom(mine) && !movedFrom(pulled) ? [...mine, ...pulled] : [...pulled, ...mine];
  return [...new Set(order.map(({ id }) => id))].flatMap((id) => {
    const [own, cloud, old] = [ours!.get(id), theirs!.get(id), before!.get(id)];
    // A stock list created during the first pull just gives local picks a home. Keep the cloud's name and settings.
    if (own && cloud && !base && !old && own.nameIsDefault !== false && same(intent(own), STOCK_WATCHLIST)) return [cloud];
    if (own && cloud) return [mergeEntry(own, cloud, old, base !== null)];
    if (own && !base && isUntouchedStarter(own) && !isFiled(id)) return [];
    return pick(own, cloud, old, base !== null, unchangedSince) ?? [];
  });
}

/**
 * The last synced copy of a page's lists or portfolios (`own`) in the parts it shows as `sibling`, a later synced copy of
 * another page on the same workspace, has them. The parts it shows otherwise stay, for its own edits to differ from.
 */
export function withPartsShown(own: readonly Entry[], sibling: readonly Entry[], shown: readonly Entry[]): readonly Entry[] {
  const [before, agreed, view] = [own, sibling, shown].map((list) => new Map(list.map((entry) => [entry.id, entry])));
  if (before!.size !== own.length || agreed!.size !== sibling.length || view!.size !== shown.length) return own;
  const taken = (id: string): Entry[] => {
    const [old, theirs, here] = [before!.get(id), agreed!.get(id), view!.get(id)];
    // One a page does not show may be its own deletion, and one it does not find there its own addition.
    if (!here || !theirs) return old ? [old] : [];
    if (same(intent(here), intent(theirs))) return [theirs];
    const [was, now, seen] = [partsOf(old), partsOf(theirs), partsOf(here)];
    return [entryOf(new Map([...new Set([...was.keys(), ...now.keys()])].flatMap((key) => {
      const value = same(seen.get(key), now.get(key)) ? now.get(key) : was.get(key);
      return value === undefined ? [] : [[key, value] as const];
    })))];
  };
  const inBoth = (list: readonly Entry[], other: ReadonlyMap<string, Entry>) => list.flatMap(({ id }) => (other.has(id) ? [id] : []));
  const order = same(inBoth(shown, agreed!), inBoth(sibling, view!)) ? [...sibling, ...own] : [...own, ...sibling];
  return [...new Set(order.map(({ id }) => id))].flatMap(taken);
}

/**
 * The watchlists a ticker is in: added on either side it is in, taken off on either side it is out. Without a copy
 * both last agreed on (`before`), every list of both. The same array when nothing changes here.
 */
export function mergeMemberships(mine: string[], pulled: unknown, before: unknown): string[] {
  if (!Array.isArray(pulled)) return mine;
  const ids = pulled.filter((id): id is string => typeof id === "string");
  const kept = [...new Set([...ids, ...mine])].filter((id) => (
    !Array.isArray(before) || !before.includes(id) || (mine.includes(id) && ids.includes(id))
  ));
  return same([...kept].sort(), [...mine].sort()) ? mine : kept;
}
