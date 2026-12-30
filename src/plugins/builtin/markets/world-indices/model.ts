import type { Quote } from "../../../../types/financials";
import { DOLLAR_INDEX_SYMBOL } from "../../../../market-data/market/dollar-index-sessions";
import { quoteDotMarketState, type QuoteSessionState } from "../../../../market-data/market/status";
import { isQuoteStaleForDisplay } from "../../../../market-data/quotes/freshness";
import { compareSortValues, type SortDirection } from "../../../../utils/sort-values";
import { boardHeadlineQuote, type BoardQuoteMap } from "../../shared/use-quote-board";
import { REGION_ORDER, type IndexEntry } from "./indices";
import { dollarIndexQuoteStatus } from "./dollar-index";

export type WorldIndexTableRow =
  | { type: "header"; region: IndexEntry["region"] }
  | { type: "row"; entry: IndexEntry };

export type WorldIndexColumnId =
  | "status"
  | "symbol"
  | "name"
  | "price"
  | "change"
  | "changePercent"
  | "time";

export interface WorldIndexSortPreference {
  columnId: WorldIndexColumnId | null;
  direction: SortDirection;
}

export const DEFAULT_SORT_PREFERENCE: WorldIndexSortPreference = {
  columnId: null,
  direction: "asc",
};

/** The same stale flags drive the rows and footer, without changing the board's refresh state. */
export function worldIndexDisplayQuotes(quotes: BoardQuoteMap, now = Date.now()): BoardQuoteMap {
  let marked: BoardQuoteMap | null = null;
  for (const [symbol, state] of quotes) {
    if (state.loading || !state.quote) continue;
    const stale = symbol === DOLLAR_INDEX_SYMBOL
      ? state.stale || dollarIndexQuoteStatus(symbol, state.quote, now)?.stale === true
      : (state.stale && (!!state.error || state.quote.stale !== true)) || isQuoteStaleForDisplay(state.quote, now);
    if (stale !== state.stale) (marked ??= new Map(quotes)).set(symbol, { ...state, stale });
  }
  return marked ?? quotes;
}

/** Whether a row shows its quote's own observation rather than the regular session's headline: the dollar index's. */
export function worldIndexShowsObservation(symbol: string): boolean {
  return symbol === DOLLAR_INDEX_SYMBOL;
}

/**
 * The quote a WEI row shows, sorts and dates: the regular session's figures and their time (boardHeadlineQuote), so
 * a closed index is dated at its close; the dollar index's own observation. The one source for the pane's TIME
 * column and `fn WEI`'s lastUpdated, so the two never date one row apart.
 */
export function worldIndexRowQuote(symbol: string, quote: Quote | null | undefined): Quote | null {
  if (!quote) return null;
  return worldIndexShowsObservation(symbol) ? quote : boardHeadlineQuote(quote);
}

const MARKET_STATE_SORT_ORDER: Partial<Record<QuoteSessionState, number>> = {
  REGULAR: 0,
  LUNCH: 1,
  PREPRE: 1,
  PRE: 1,
  POST: 1,
  POSTPOST: 1,
  CLOSED: 2,
};

function getSortValue(
  columnId: WorldIndexColumnId,
  entry: IndexEntry,
  quotes: BoardQuoteMap,
): string | number | null {
  const sent = quotes.get(entry.symbol)?.quote;
  // Sorted by the figures the rows show.
  const quote = worldIndexRowQuote(entry.symbol, sent);

  switch (columnId) {
    case "status": {
      const dollarIndex = dollarIndexQuoteStatus(entry.symbol, sent);
      const state = dollarIndex ? dollarIndex.marketState : quoteDotMarketState(quote);
      return state ? MARKET_STATE_SORT_ORDER[state] ?? 3 : 3;
    }
    case "symbol":
      return entry.shortName;
    case "name":
      return entry.name;
    case "price":
      return quote?.price ?? null;
    case "change":
      return quote?.change ?? null;
    case "changePercent":
      return quote?.changePercent ?? null;
    case "time":
      return quote?.lastUpdated ?? null;
  }
}

function sortEntries(
  entries: IndexEntry[],
  sortPreference: WorldIndexSortPreference,
  quotes: BoardQuoteMap,
): IndexEntry[] {
  const sortColumnId = sortPreference.columnId;
  if (!sortColumnId) return entries;
  return [...entries].sort((left, right) => compareSortValues(
    getSortValue(sortColumnId, left, quotes),
    getSortValue(sortColumnId, right, quotes),
    sortPreference.direction,
  ));
}

export function buildFlatRows(
  indicesByRegion: Map<IndexEntry["region"], IndexEntry[]>,
  sortPreference: WorldIndexSortPreference,
  quotes: BoardQuoteMap,
): WorldIndexTableRow[] {
  const rows: WorldIndexTableRow[] = [];
  for (const region of REGION_ORDER) {
    const entries = sortEntries(indicesByRegion.get(region) ?? [], sortPreference, quotes);
    if (entries.length === 0) continue;
    rows.push({ type: "header", region });
    for (const entry of entries) {
      rows.push({ type: "row", entry });
    }
  }
  return rows;
}
