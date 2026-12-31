import { hkexCurrencyConflict } from "./hkex-currency";
import { listingSuffixVenue, resolvedListingKey } from "../../sources/listing-symbols";
import type { Quote } from "../../types/financials";
import { venueOfDatedContract } from "../../utils/futures-generic";
import { currencyPairCode } from "../../utils/currency-pair";
import { canonicalExchange, isUsListingExchange, isUsOtcVenue, parsePublicTickerKey, typedExchangeCode, usIndexPublisherMarket } from "../../utils/exchanges";

type Listing = { symbol: string; exchange?: string; lastQuoteExchange?: string; lastQuoteCurrency?: string; listingCurrency?: string };

function venue(value: string | undefined, symbol: string): string {
  if (typeof value !== "string") return "";
  if (value.trim().toUpperCase() === "TSE" && /^\d[A-Z0-9]\d[A-Z0-9](?:\.T)?$/.test(parsePublicTickerKey(symbol).symbol)) return "JPX";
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
  return currencyPairCode(bare, market) ?? venueOfDatedContract(bare) ?? parsePublicTickerKey(resolvedListingKey(bare, market)).symbol;
}

export function sameAlertListing(a: Listing, b: Listing): boolean {
  const left = alertVenue(a), right = alertVenue(b);
  const market = left || right;
  return (!left || !right || sameVenue(left, right)) && code(a.symbol, market) === code(b.symbol, market);
}

export function alertCurrencyUnit(currency?: string): string {
  const value = typeof currency === "string" ? currency.trim().toUpperCase() : "";
  if (value === "CNH" || value === "RMB") return "CNY";
  return value === "GBX" ? "GBP" : value;
}

/** A valid earlier HKEX unit distinguishes USD, HKD and other non-RMB counters.
 * Never promote a reading from another venue or one the code itself rules out. */
export function alertListingCurrency(rule: Listing, market = alertVenue(rule)): string | undefined {
  if (market !== "HKEX") return rule.listingCurrency;
  const symbol = code(rule.symbol, market);
  const previous = venue(rule.lastQuoteExchange, rule.symbol);
  const legacy = !previous || previous === market ? rule.lastQuoteCurrency : undefined;
  return [rule.listingCurrency, legacy].find(unit => /^[A-Z]{3}$/.test(alertCurrencyUnit(unit)) && !hkexCurrencyConflict(symbol, unit));
}

function currencyConflict(rule: Listing, market: string, currency: string): boolean {
  const symbol = code(rule.symbol, market);
  if (market === "HKEX" && hkexCurrencyConflict(symbol, currency)) return true;
  const fixed = isUsListingExchange(market) ? "USD" : currencyPairCode(rule.symbol, market)?.slice(3);
  const expected = alertCurrencyUnit(fixed || alertListingCurrency(rule, market));
  return !!expected && alertCurrencyUnit(currency) !== expected;
}

/** An order route cannot verify the listing on its own. */
function exchangeOfQuote(quote: Quote): string | undefined {
  return quote.routingExchangeName === quote.exchangeName ? undefined : quote.exchangeName;
}

export function quoteVenue(quote: Quote): string {
  return venue(quote.listingExchangeName, quote.symbol) || alertVenue({ symbol: quote.symbol, exchange: exchangeOfQuote(quote) })
    || venue(quote.tradingExchangeName, quote.symbol);
}

/** Check the answer itself, even when the provider put it under the requested key. */
export function alertQuoteError(rule: Listing, quote: Quote): string | null {
  if (!quote.symbol) return "Unverified listing";
  const quoted = quoteVenue(quote);
  if (!quoted) return "Unverified listing";
  const market = alertVenue(rule) || quoted;
  const symbol = code(rule.symbol, market);
  const actual = parsePublicTickerKey(quote.symbol).symbol;
  const venues = [typedExchangeCode(quote.symbol), listingSuffixVenue(actual, market)?.exchange,
    quote.listingExchangeName, quote.tradingExchangeName, exchangeOfQuote(quote)];
  for (const value of venues) {
    const other = venue(value, actual);
    if (symbol.startsWith("^") && usIndexPublisherMarket(market) && usIndexPublisherMarket(other)) continue;
    if (other && !sameVenue(market, other)) return `Wrong venue: ${other}`;
  }
  if (code(quote.symbol, market) !== symbol) return `Wrong symbol: ${quote.symbol}`;
  if (quote.currency?.trim() && currencyConflict(rule, market, quote.currency)) return `Wrong currency: ${quote.currency}`;
  return null;
}

/** A reading synced from an older app is subject to the same checks as a new quote. */
export function conflictingAlertReading(rule: Listing, exchange?: string, currency?: string): boolean {
  const market = alertVenue(rule);
  const last = venue(exchange, rule.symbol);
  return !!market && ((!!last && !sameVenue(last, market)) || (!!currency && currencyConflict(rule, market, currency)));
}
