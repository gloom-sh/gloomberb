import type { Quote } from "../types/financials";
import type { TickerRecord } from "../types/ticker";
import { collectionListingKey, collectionNames } from "./collection-names";
import { savedStockDisplay } from "./search/listing-index";

/** A personal label wins unless the saved text is independently known to be the listing's name. */
export async function personalCollectionNames(language: string, shares: boolean, exchange: boolean) {
  const directory = await collectionNames(language, shares, exchange);
  if (!directory || language !== "zh-CN") return directory;

  const resolve = (ticker: TickerRecord, quote?: Quote | null) => {
    const meta = ticker.metadata;
    const key = collectionListingKey(meta.ticker, meta.exchange);
    if (!key || !directory.lists(ticker)) return;
    const name = typeof meta.name === "string" ? meta.name.trim() : "";
    const saved = name && collectionListingKey(name, meta.exchange) !== key ? name : undefined;
    const official = directory(ticker, quote);
    if (!official || !meta.currency || !meta.assetCategory) return saved;
    if (!saved || saved === official) return official;
    const matchesQuote = quote && typeof quote.providerId === "string" && quote.providerId.trim()
      && !quote.delisting && quote.currency && quote.instrumentType
      && collectionListingKey(quote.symbol, quote.listingExchangeName || quote.exchangeName || "") === key
      && quote.name?.trim() === saved;
    return matchesQuote || savedStockDisplay(meta) ? official : saved;
  };
  return Object.assign(resolve, { lists: directory.lists });
}
