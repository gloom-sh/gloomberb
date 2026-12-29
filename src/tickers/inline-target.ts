import { parseListingWithdrawal } from "../market-data/quotes/delisting";
import { isUsListingExchange, parsePublicTickerKey } from "../utils/exchanges";
import { resolveTickerOpenTarget, type TickerOpenTarget } from "./open-target";
import { savedUsListingOf } from "./search/bare-symbol";
import { LISTING_SEARCH_LIMIT, listingExchange, resolveTickerSearch, upsertTickerFromSearchResult } from "./search";
import { classifyInstrumentKind } from "./search/ranking";
import { indexSymbolForCashtag } from "./terminal-codes";

type InlineTargetOptions = Pick<Parameters<typeof resolveTickerOpenTarget>[0],
  "query" | "tickers" | "dataProvider" | "tickerRepository">;

export async function resolveInlineTickerTarget(options: InlineTargetOptions): Promise<TickerOpenTarget | null> {
  const { query, tickers, dataProvider, tickerRepository } = options;
  if (parsePublicTickerKey(query).exchange || query.startsWith("^")) return resolveTickerOpenTarget(options);

  const index = indexSymbolForCashtag(query);
  if (index) {
    const saved = savedUsListingOf(query, tickers.values());
    if (saved && classifyInstrumentKind(saved.metadata.assetCategory) === "equity") {
      return { symbol: saved.metadata.ticker, ticker: saved, created: false };
    }
    const rows = await dataProvider.search(query, { limit: LISTING_SEARCH_LIMIT });
    const stock = rows.find((row) => row.symbol.toUpperCase() === query
      && isUsListingExchange(listingExchange(row))
      && classifyInstrumentKind(row.type) === "equity"
      && !row.delisting && !parseListingWithdrawal(row.withdrawal));
    if (stock) {
      const { ticker, created } = await upsertTickerFromSearchResult(tickerRepository, stock);
      return { symbol: ticker.metadata.ticker, ticker, created };
    }
    return resolveTickerOpenTarget({ ...options, query: index });
  }

  const resolved = await resolveTickerSearch({ query, activeTicker: null, tickers, dataProvider });
  if (!resolved) return null;
  if (resolved.kind === "local") return { ...resolved, created: false };
  const { ticker, created } = await upsertTickerFromSearchResult(tickerRepository, resolved.result);
  return { symbol: ticker.metadata.ticker, ticker, created };
}
