import { hkexCurrencyConflict } from "../../../../market-data/quotes/hkex-currency";
import { listingSuffixVenue, resolvedListingKey } from "../../../../sources/listing-symbols";
import type { Quote } from "../../../../types/financials";
import { currencyPairCode } from "../../../../utils/currency-pair";
import { canonicalExchange, isUsListingExchange, isUsOtcVenue, parsePublicTickerKey, typedExchangeCode } from "../../../../utils/exchanges";
import type { AlertRule } from "./types";

type Listing = Pick<AlertRule, "symbol" | "exchange" | "lastQuoteExchange" | "listingCurrency">;

function venue(value: string | undefined, symbol: string): string {
  if (typeof value !== "string") return "";
  if (value.toUpperCase() === "TSE" && /^\d{3}[A-Z0-9]$/.test(symbol)) return "JPX";
  const market = canonicalExchange(value);
  if (market === "SMART" || market === "AUTO" || market === "BEST") return "";
  if (market === "SHG" || market === "SS" || market === "SH") return "SSE";
  if (market === "SZ") return "SZSE";
  if (market === "HK") return "HKEX";
  return market === "IOB" ? "LSE" : market;
}

function sameVenue(a: string, b: string): boolean {
  // US primary listings share a tape and can move between exchanges.
  return a === b || (isUsListingExchange(a) && isUsListingExchange(b)) || (isUsOtcVenue(a) && isUsOtcVenue(b));
}

/** A venue in the key also counts, including on older CLI and edited rules. */
export function alertVenue(rule: Listing): string {
  const { symbol } = parsePublicTickerKey(rule.symbol);
  return venue(rule.exchange, symbol) || venue(typedExchangeCode(rule.symbol), symbol)
    || listingSuffixVenue(symbol)?.exchange || venue(rule.lastQuoteExchange, symbol);
}

function code(symbol: string, market: string): string {
  const bare = parsePublicTickerKey(symbol).symbol;
  return currencyPairCode(bare, market) ?? parsePublicTickerKey(resolvedListingKey(bare, market)).symbol;
}

export function sameAlertListing(a: Listing, b: Listing): boolean {
  const left = alertVenue(a), right = alertVenue(b);
  const market = left || right;
  return (!left || !right || sameVenue(left, right)) && code(a.symbol, market) === code(b.symbol, market);
}

function unit(currency?: string): string {
  const value = typeof currency === "string" ? currency.trim().toUpperCase() : "";
  if (value === "CNH" || value === "RMB") return "CNY";
  return value === "GBX" ? "GBP" : value;
}

function currencyConflict(rule: Listing, market: string, currency: string): boolean {
  const symbol = code(rule.symbol, market);
  if (market === "HKEX" && hkexCurrencyConflict(symbol, currency)) return true;
  // A last reading can itself have been in the wrong currency. Only an independent
  // listing fact or the unit verified at creation can veto a later quote.
  const fixed = isUsListingExchange(market) ? "USD" : currencyPairCode(rule.symbol, market)?.slice(3);
  const pinned = unit(rule.listingCurrency);
  const expected = fixed || (market === "HKEX" && hkexCurrencyConflict(symbol, pinned) ? "" : pinned);
  return !!expected && unit(currency) !== expected;
}

export function quoteVenue(quote: Quote): string {
  return venue(quote.listingExchangeName, quote.symbol) || alertVenue({ symbol: quote.symbol, exchange: quote.exchangeName })
    || venue(quote.tradingExchangeName, quote.symbol);
}

/** Check the answer itself, even when the provider put it under the requested key. */
export function alertQuoteError(rule: Listing, quote: Quote): string | null {
  if (!quote.symbol) return "Unverified listing";
  const market = alertVenue(rule) || quoteVenue(quote);
  const symbol = code(rule.symbol, market);
  if (!market || !quoteVenue(quote)) return "Unverified listing";
  const routed = quote.routingExchangeName && quote.routingExchangeName === quote.exchangeName;
  const actual = parsePublicTickerKey(quote.symbol).symbol;
  const venues = [typedExchangeCode(quote.symbol), listingSuffixVenue(actual, market)?.exchange,
    quote.listingExchangeName, quote.tradingExchangeName, routed ? undefined : quote.exchangeName];
  for (const value of venues) {
    const other = venue(value, actual);
    if (other && !sameVenue(market, other)) return `Wrong venue: ${other}`;
  }
  if (code(quote.symbol, market) !== symbol) return `Wrong symbol: ${quote.symbol}`;
  if (quote.currency?.trim() && currencyConflict(rule, market, quote.currency)) return `Wrong currency: ${quote.currency}`;
  return null;
}

/** Do this only after accepting a quote. A rejected quote cannot change even the crossing baseline. */
export function acceptAlertListing(rule: AlertRule, quote: Quote): void {
  const market = alertVenue(rule);
  const last = venue(rule.lastQuoteExchange, rule.symbol);
  if (!market || (last && !sameVenue(last, market))
    || (rule.lastQuoteCurrency && (currencyConflict(rule, market, rule.lastQuoteCurrency)
      || (quote.currency && unit(rule.lastQuoteCurrency) !== unit(quote.currency))))) {
    rule.lastCheckedPrice = undefined;
    rule.lastQuoteUpdatedAt = undefined;
  }
  rule.exchange ||= market || quoteVenue(quote);
}
