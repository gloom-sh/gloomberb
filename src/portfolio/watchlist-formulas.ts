import type { AppConfig } from "../types/config";
import type { TickerRecord, Watchlist, WatchlistFormula, WatchlistFormulaLeg } from "../types/ticker";
import { isRecord } from "../utils/guards";
import { watchlistTakesGroups, withoutWatchlistSymbols } from "./watchlist-groups";
import { withJoinedWatchlistRows } from "./watchlist-order";

/** A list's formula rows as they are kept: a row missing its expression or a leg's symbol is dropped, none leaves no field at all. */
export function normalizeWatchlistFormulas(value: unknown): Record<string, WatchlistFormula> | undefined {
  if (!isRecord(value)) return undefined;
  const kept = Object.entries(value).flatMap(([key, entry]) => {
    if (!key.trim() || !isRecord(entry) || typeof entry.expression !== "string" || !entry.expression.trim()) return [];
    if (!Array.isArray(entry.legs) || entry.legs.length === 0) return [];
    const legs: WatchlistFormulaLeg[] = [];
    for (const leg of entry.legs) {
      // A formula short of a listing would compute something else, so the whole row goes.
      if (!isRecord(leg) || typeof leg.symbol !== "string" || !leg.symbol.trim()) return [];
      legs.push({ symbol: leg.symbol, exchange: typeof leg.exchange === "string" ? leg.exchange : "" });
    }
    return [[key, { expression: entry.expression, legs }] as const];
  });
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

/** A list's formula rows by key, none for a list without; a config pulled from another device is read as it came, so this checks it. */
export function watchlistFormulas(watchlist: Pick<Watchlist, "formulas"> | null | undefined): Record<string, WatchlistFormula> {
  return normalizeWatchlistFormulas(watchlist?.formulas) ?? {};
}

/** Whether the list takes formula rows: a personal one, whose rows sync with its own config. */
export const watchlistTakesFormulas = watchlistTakesGroups;

function withFormulas(config: AppConfig, watchlistId: string, formulas: Record<string, WatchlistFormula>): AppConfig {
  const kept = normalizeWatchlistFormulas(formulas);
  return {
    ...config,
    watchlists: config.watchlists.map((watchlist) => {
      if (watchlist.id !== watchlistId) return watchlist;
      const { formulas: _formulas, ...rest } = watchlist;
      return kept ? { ...rest, formulas: kept } : rest;
    }),
  };
}

/**
 * Adds formula rows to a personal list, at the end of one the user put in order as a ticker joins it (`tickers` are the
 * loaded ones); the config comes back as it was when it held them all.
 */
export function addWatchlistFormulas(
  config: AppConfig, watchlistId: string, rows: Readonly<Record<string, WatchlistFormula>>, tickers: Iterable<TickerRecord>,
): AppConfig {
  const watchlist = config.watchlists.find((entry) => entry.id === watchlistId);
  if (!watchlist) throw new Error("Watchlist not found.");
  if (!watchlistTakesFormulas(watchlist)) throw new Error(teamListRefusal(watchlist.name));
  const held = watchlistFormulas(watchlist);
  // A row already there keeps the listings it was added on.
  const joined = Object.keys(rows).filter((key) => !held[key]);
  if (joined.length === 0) return config;
  return withJoinedWatchlistRows(withFormulas(config, watchlistId, { ...rows, ...held }), watchlistId, tickers, joined);
}

/** Removes formula rows from a list, its groups and its order. */
export function removeWatchlistFormulas(config: AppConfig, watchlistId: string, keys: readonly string[]): AppConfig {
  const held = watchlistFormulas(config.watchlists.find((entry) => entry.id === watchlistId));
  const kept = Object.fromEntries(Object.entries(held).filter(([key]) => !keys.includes(key)));
  if (Object.keys(kept).length === Object.keys(held).length) return config;
  return withoutWatchlistSymbols(withFormulas(config, watchlistId, kept), watchlistId, keys);
}

/** Why a team's list refuses a formula: its rows live on the server, which keeps listings only. */
export function teamListRefusal(name: string): string {
  return `"${name}" is a team watchlist; only your own watchlists hold a ratio or a spread.`;
}

/** Why a portfolio refuses a formula. */
export function portfolioRefusal(expression: string): string {
  return `${expression} is computed from other listings, so a portfolio cannot hold it. Add it to a watchlist.`;
}

/** How a collection refuses a formula, given its expression; null for a watchlist of the user's own, which takes it. */
export function formulaRefusal(config: AppConfig, { kind, id }: { kind: "watchlist" | "portfolio"; id: string }): ((expression: string) => string) | null {
  if (kind === "portfolio") return portfolioRefusal;
  const watchlist = config.watchlists.find((entry) => entry.id === id);
  if (!watchlist) return () => "Watchlist not found.";
  return watchlistTakesFormulas(watchlist) ? null : () => teamListRefusal(watchlist.name);
}
