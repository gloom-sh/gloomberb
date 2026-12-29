import type { AppConfig } from "../types/config";
import type { TickerRecord, Watchlist } from "../types/ticker";

type OrderedList = Pick<Watchlist, "order">;
type Tickers = ReadonlyMap<string, TickerRecord>;

/**
 * A list's saved row order as it is kept: keys trimmed, each once where it first appears, anything that is not
 * a key left out, and no order at all for a list left with none. A key is opaque: nothing here reads it as a ticker.
 */
export function normalizeWatchlistOrder(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const keys = new Set(value.flatMap((key) => (typeof key === "string" && key.trim() ? [key.trim()] : [])));
  return keys.size > 0 ? [...keys] : undefined;
}

/** `items` in the list's saved order, those it does not name after them by key; as they came for a list without one. */
export function orderWatchlistItems<T>(watchlist: OrderedList | null | undefined, items: readonly T[], keyOf: (item: T) => string): T[] {
  const order = normalizeWatchlistOrder(watchlist?.order);
  if (!order) return [...items];
  const rank = new Map(order.map((key, index) => [key, index]));
  const rankOf = (item: T) => rank.get(keyOf(item)) ?? order.length;
  return [...items].sort((left, right) => rankOf(left) - rankOf(right) || keyOf(left).localeCompare(keyOf(right)));
}

/** The config with the list's rows in `order`; null, or no key, puts it back to alphabetical. */
export function setWatchlistOrder(config: AppConfig, watchlistId: string, order: readonly string[] | null): AppConfig {
  const kept = normalizeWatchlistOrder(order);
  return {
    ...config,
    watchlists: config.watchlists.map((watchlist) => {
      if (watchlist.id !== watchlistId) return watchlist;
      const { order: _order, ...rest } = watchlist;
      return kept ? { ...rest, order: kept } : rest;
    }),
  };
}

/** The keys of the list's rows, its tickers' and its formulas', as one without an order shows them. */
const membersOf = (tickers: Iterable<TickerRecord>, { id, formulas }: Watchlist) => [
  ...[...tickers].filter((ticker) => ticker.metadata.watchlists.includes(id)).map((ticker) => ticker.metadata.ticker),
  ...Object.keys(formulas ?? {}),
].sort((left, right) => left.localeCompare(right));

/** Where rows go: beside another row of the list, or to one of its ends. */
export type WatchlistRowPlace = { anchor: string; side: "before" | "after" } | "first" | "last";

/**
 * Puts the rows `keys` name in `place`, in the order given. Every row's place is written down then, the saved keys
 * with no loaded row where they were. The config comes back as it was when nothing moved.
 */
export function placeWatchlistRows(
  config: AppConfig, watchlistId: string, tickers: Iterable<TickerRecord>, keys: readonly string[], place: WatchlistRowPlace,
): AppConfig {
  const watchlist = config.watchlists.find((entry) => entry.id === watchlistId);
  if (!watchlist) return config;
  const current = normalizeWatchlistOrder([...watchlist.order ?? [], ...membersOf(tickers, watchlist)]) ?? [];
  const moving = keys.filter((key) => current.includes(key));
  const next = current.filter((key) => !moving.includes(key));
  const at = place === "first" ? 0 : place === "last" ? next.length : next.indexOf(place.anchor) + (place.side === "after" ? 1 : 0);
  if (typeof place === "object" && !next.includes(place.anchor)) return config;
  next.splice(at, 0, ...moving);
  return next.every((key, index) => key === current[index]) ? config : setWatchlistOrder(config, watchlistId, next);
}

/**
 * The config once rows joined a list: at the end of one the user put in order, after the rows its order never
 * named, which are written down first. A list without an order stays without.
 */
export function withJoinedWatchlistRows(config: AppConfig, watchlistId: string, tickers: Iterable<TickerRecord>, joined: readonly string[]): AppConfig {
  const watchlist = config.watchlists.find((entry) => entry.id === watchlistId);
  const order = watchlist?.order;
  if (!order || joined.every((key) => order.includes(key))) return config;
  const members = membersOf(tickers, watchlist).filter((key) => !joined.includes(key));
  return setWatchlistOrder(config, watchlistId, [...order, ...members, ...joined]);
}

/**
 * The config once `tickers` replaced `previous`: in a list the user put in order, a ticker that joined goes to the
 * end and one that left gives up its place, so it starts at the end if it comes back. Read from what changed, not
 * from what is there: a pull brings a list's order before its tickers.
 */
export function withWatchlistOrderFollowing(config: AppConfig, previous: Tickers, tickers: Tickers): AppConfig {
  // Nothing was loaded before: these are the rows the order was saved for.
  if (previous === tickers || previous.size === 0 || !config.watchlists.some((watchlist) => watchlist.order)) return config;
  const changed = [...new Set([...previous.keys(), ...tickers.keys()])].filter((key) => previous.get(key) !== tickers.get(key));
  let next = config;
  for (const { id, order } of config.watchlists) {
    if (!order) continue;
    const isIn = (rows: Tickers, key: string) => rows.get(key)?.metadata.watchlists.includes(id) === true;
    const left = new Set(changed.filter((key) => isIn(previous, key) && !isIn(tickers, key)));
    if (order.some((key) => left.has(key))) next = setWatchlistOrder(next, id, order.filter((key) => !left.has(key)));
    const joined = changed.filter((key) => !isIn(previous, key) && isIn(tickers, key));
    next = withJoinedWatchlistRows(next, id, tickers.values(), joined.sort((a, b) => a.localeCompare(b)));
  }
  return next;
}
