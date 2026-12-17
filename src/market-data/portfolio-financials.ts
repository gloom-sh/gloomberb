import { portfolioQuote } from "../portfolio/valuation-quote";
import type { TickerFinancials } from "../types/financials";
import type { TickerRecord } from "../types/ticker";
import { instrumentFromTicker, type TickerInstrumentOptions } from "./request-types";

const withoutQuoteCache = new WeakMap<TickerFinancials, TickerFinancials>();
const withoutPriceCache = new WeakMap<TickerFinancials, TickerFinancials>();

/** The same record without a price, kept stable so row caches still hit. */
function withoutPrice(financials: TickerFinancials, keepHistory = false): TickerFinancials {
  const cache = keepHistory ? withoutQuoteCache : withoutPriceCache;
  let stripped = cache.get(financials);
  if (!stripped) {
    stripped = { ...financials, quote: undefined, priceHistory: keepHistory ? financials.priceHistory : [] };
    cache.set(financials, stripped);
  }
  return stripped;
}

export function buildPortfolioFinancialsMap(
  portfolioTickers: TickerRecord[],
  cachedFinancials: Map<string, TickerFinancials>,
  marketFinancials: Map<string, TickerFinancials>,
  options: TickerInstrumentOptions = {},
): Map<string, TickerFinancials> {
  const result = new Map<string, TickerFinancials>();
  for (const ticker of portfolioTickers) {
    const symbol = ticker.metadata.ticker;
    const scoped = marketFinancials.get(symbol);
    const financials = scoped ?? cachedFinancials.get(symbol);
    if (!financials) continue;
    const instrument = instrumentFromTicker(ticker, symbol, options);
    // The symbol-only app cache cannot establish a broker price's contract.
    const ambiguous = options.portfolioId && !scoped && (instrument?.brokerId || ticker.metadata.broker_contracts?.length);
    if (!instrument || ambiguous) {
      result.set(symbol, withoutPrice(financials));
    } else if (options.portfolioId && financials.quote && !portfolioQuote(ticker, financials.quote, options.portfolioId)) {
      // Sparklines, sizing and quote status also read this map. Keep independent bars when only the quote fails.
      result.set(symbol, withoutPrice(financials, true));
    } else {
      result.set(symbol, financials);
    }
  }
  return result;
}
