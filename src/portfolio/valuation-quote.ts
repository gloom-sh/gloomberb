import { instrumentFromTicker } from "../market-data/request-types";
import { hongKongWorkingCode, listingSuffixExchange, resolvedListingKey } from "../sources/listing-symbols";
import type { Quote } from "../types/financials";
import type { TickerRecord } from "../types/ticker";
import { canonicalExchange, parsePublicTickerKey } from "../utils/exchanges";

// A broker's order route says nothing about the listing's venue.
const ROUTES = new Set(["SMART", "AUTO", "BEST"]);

function listingVenue(exchange?: string): string {
  const venue = canonicalExchange(exchange);
  // Listing feeds also use SHG and short market codes outside the exchange alias table.
  if (venue === "SHG" || venue === "SS" || venue === "SH") return "SSE";
  if (venue === "SZ") return "SZSE";
  if (venue === "HK") return "HKEX";
  return ROUTES.has(venue) ? "" : venue;
}

function listingKey(symbol: string, venue: string): string {
  // 03988.HK and 3988 refer to one counter. Keep the leading 8 of 80700.
  if (venue === "HKEX") return hongKongWorkingCode(symbol.replace(/\.HK$/, "")) ?? symbol;
  return resolvedListingKey(symbol, venue);
}

export function listingCurrency(ticker: TickerRecord, quote: Quote | undefined): string {
  return quote?.currency?.trim() || ticker.metadata.currency?.trim() || "";
}

/** A price needs its own currency or a known listing currency. A lot may have been paid for in a different one. */
export function portfolioQuote(ticker: TickerRecord, quote: Quote | null | undefined, portfolioId?: string | null): Quote | undefined {
  if (!quote) return undefined;
  const { metadata } = ticker;
  const currency = listingCurrency(ticker, quote);
  if (!currency) return undefined;

  // A provider may return the issuer's other listing, including the HKD sibling of an RMB counter.
  const target = parsePublicTickerKey(metadata.ticker);
  const contracts = metadata.broker_contracts;
  const scoped = contracts?.length && (portfolioId || contracts.length === 1)
    ? instrumentFromTicker(ticker, null, { portfolioId }) : undefined;
  if (scoped === null) return undefined;
  const contract = scoped?.instrument;
  const route = contract?.primaryExchange ? canonicalExchange(contract.exchange) : "";
  const saved = route && route === canonicalExchange(metadata.exchange) ? "" : listingVenue(metadata.exchange);
  const primary = listingVenue(contract?.primaryExchange) || listingVenue(contract?.exchange);
  const suffix = listingSuffixExchange(target.symbol);
  const explicit = listingVenue(target.exchange);
  const expectedCurrency = (contract?.currency?.trim() || metadata.currency?.trim())?.toUpperCase();
  // A routed HK counter may have only a numeric code and the listing currency.
  const rmbCounter = expectedCurrency === "CNY" && /^8\d{4}$/.test(target.symbol);
  const hkdCounter = expectedCurrency === "HKD" && ROUTES.has(canonicalExchange(metadata.exchange))
    && !!hongKongWorkingCode(target.symbol);
  const venue = suffix || explicit || primary || saved || (rmbCounter || hkdCounter ? "HKEX" : "");
  if (venue === "HKEX" || venue === "SSE" || venue === "SZSE") {
    if (!quote.symbol || [explicit, primary, saved].some((value) => value && value !== venue)) return undefined;
    const actual = parsePublicTickerKey(quote.symbol);
    const routed = quote.routingExchangeName && canonicalExchange(quote.routingExchangeName) === canonicalExchange(quote.exchangeName);
    // A bare response can rely on the holding's venue. Every venue the quote does name must agree.
    const markets = [
      listingVenue(actual.exchange),
      listingSuffixExchange(actual.symbol),
      listingVenue(quote.listingExchangeName),
      listingVenue(quote.tradingExchangeName),
      routed ? "" : listingVenue(quote.exchangeName),
    ];
    if (markets.some((market) => market && market !== venue)
      || listingKey(actual.symbol, venue) !== listingKey(target.symbol, venue)
      || (expectedCurrency && currency.toUpperCase() !== expectedCurrency)) return undefined;
  }
  return quote;
}
