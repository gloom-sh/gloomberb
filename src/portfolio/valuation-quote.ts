import { hongKongWorkingCode, listingSuffixExchange, resolvedListingKey } from "../sources/listing-symbols";
import type { Quote } from "../types/financials";
import type { TickerRecord } from "../types/ticker";
import { canonicalExchange, parsePublicTickerKey } from "../utils/exchanges";

function listingKey(symbol: string, venue: string): string {
  // 03988.HK and 3988 refer to one counter. Keep the leading 8 of 80700.
  if (venue === "HKEX") return hongKongWorkingCode(symbol.replace(/\.HK$/, "")) ?? symbol;
  return resolvedListingKey(symbol, venue);
}

export function listingCurrency(ticker: TickerRecord, quote: Quote | undefined): string {
  return quote?.currency?.trim() || ticker.metadata.currency?.trim() || "";
}

/** A price needs its own currency or a known listing currency. A lot may have been paid for in a different one. */
export function portfolioQuote(ticker: TickerRecord, quote: Quote | null | undefined): Quote | undefined {
  if (!quote) return undefined;
  const { metadata } = ticker;
  const currency = listingCurrency(ticker, quote);
  if (!currency) return undefined;

  // A provider may return the issuer's other listing, including the HKD sibling of an RMB counter.
  const target = parsePublicTickerKey(metadata.ticker);
  const saved = canonicalExchange(metadata.exchange);
  const venue = target.exchange || saved || listingSuffixExchange(target.symbol);
  if (venue === "HKEX" || venue === "SSE" || venue === "SZSE") {
    if (!quote.symbol || (saved && saved !== "SMART" && saved !== venue)) return undefined;
    const actual = parsePublicTickerKey(quote.symbol);
    const reported = canonicalExchange(quote.listingExchangeName || quote.exchangeName);
    const market = actual.exchange || reported || listingSuffixExchange(actual.symbol);
    if (market !== venue || (reported && reported !== venue)
      || listingKey(actual.symbol, market) !== listingKey(target.symbol, venue)
      || (metadata.currency?.trim() && currency.toUpperCase() !== metadata.currency.trim().toUpperCase())) return undefined;
  }
  return quote;
}
