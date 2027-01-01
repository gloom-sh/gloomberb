import { hkexCurrencyConflict, isHkexRmbCounter } from "./hkex-currency";
import { listingSuffixCandidate, listingSuffixVenue, resolvedListingKey } from "../../sources/listing-symbols";
import type { Quote } from "../../types/financials";
import { venueOfDatedContract } from "../../utils/futures-generic";
import { coinPairQuoteCurrency, exchangeLineCoinListing, isSpotCommodityOrCurrencyPair } from "../../utils/crypto-pair";
import { currencyPairCode, isCurrencyCode } from "../../utils/currency-pair";
import {
  exchangeCodeVenues, isSharedExchangeCode, isUsListingExchange, isUsOtcVenue,
  listingVenueCode, parsePublicTickerKey, typedExchangeCode, usIndexPublisherMarket,
} from "../../utils/exchanges";

type Listing = { symbol: string; exchange?: string; lastQuoteExchange?: string; lastQuoteCurrency?: string; listingCurrency?: string };

const TOKYO_CODE = /^\d[A-Z0-9]\d[A-Z0-9](?:\.T)?$/;

function venue(value: string | undefined, symbol: string): string {
  if (typeof value !== "string") return "";
  if (value.trim().toUpperCase() === "TSE" && TOKYO_CODE.test(parsePublicTickerKey(symbol).symbol)) return "JPX";
  const market = listingVenueCode(value);
  if (market === "SMART" || market === "AUTO" || market === "BEST") return "";
  if (market === "SHG" || market === "SS" || market === "SH") return "SSE";
  if (market === "SZ") return "SZSE";
  if (market === "HK") return "HKEX";
  return market === "IOB" ? "LSE" : market;
}

function qualifiedVenue(key: string, symbol: string, exchange: string): string {
  const qualifier = typedExchangeCode(key);
  if (exchange && isSharedExchangeCode(qualifier) && exchangeCodeVenues(qualifier).includes(exchange)) return exchange;
  return venue(qualifier, symbol);
}

function suffixVenue(symbol: string, market?: string): string {
  // A Tokyo security code distinguishes .T from a share class. Keep the
  // London exception for saved keys, excluding series such as BAC.PR.L.
  if (symbol.endsWith(".T") && TOKYO_CODE.test(symbol)) return "JPX";
  const suffix = !market && symbol.endsWith(".L") ? listingSuffixCandidate(symbol) : listingSuffixVenue(symbol, market);
  return venue(suffix?.exchange, symbol);
}

function sameVenue(symbol: string, a: string, b: string): boolean {
  // US primary listings share a tape and can move between exchanges.
  return a === b || (isUsListingExchange(a) && isUsListingExchange(b)) || (isUsOtcVenue(a) && isUsOtcVenue(b))
    || (symbol.startsWith("^") && !!usIndexPublisherMarket(a) && !!usIndexPublisherMarket(b));
}

/** A conflicting exchange cannot supply a reading for the listing named in the ticker. */
export function conflictingAlertExchange(rule: Listing): boolean {
  if (!rule.exchange) return false;
  const exchange = venue(rule.exchange, rule.symbol);
  return !!exchange && exchange !== alertVenue(rule);
}

/** Keep the qualified ticker's listing even if an older rule saved a different exchange. */
export function alertVenue(rule: Listing): string {
  const { symbol } = parsePublicTickerKey(rule.symbol);
  const exchange = venue(rule.exchange, symbol);
  const qualified = qualifiedVenue(rule.symbol, symbol, exchange) || suffixVenue(symbol);
  if (qualified) return sameVenue(symbol, qualified, exchange) ? exchange : qualified;
  if (exchange) return exchange;
  // A previous quote is only evidence for a venue compatible with the saved unit.
  const previous = venue(rule.lastQuoteExchange, symbol);
  if (!previous || !rule.listingCurrency) return previous;
  const unit = alertCurrencyUnit(rule.listingCurrency);
  const quoted = alertCurrencyUnit(rule.lastQuoteCurrency);
  if (unit && quoted && unit !== quoted) return "";
  return unitConflict(rule.symbol, previous, unit) ? "" : previous;
}

function code(symbol: string, market: string): string {
  const bare = parsePublicTickerKey(symbol).symbol;
  return currencyPairCode(bare, market) ?? venueOfDatedContract(bare) ?? parsePublicTickerKey(resolvedListingKey(bare, market)).symbol;
}

export function sameAlertListing(a: Listing, b: Listing): boolean {
  const left = alertVenue(a), right = alertVenue(b);
  const market = left || right;
  const symbol = code(a.symbol, market);
  return symbol === code(b.symbol, market) && (!left || !right || sameVenue(symbol, left, right));
}

export function alertCurrencyUnit(currency?: string): string {
  const value = typeof currency === "string" ? currency.trim().toUpperCase() : "";
  if (value === "CNH" || value === "RMB") return "CNY";
  return value === "GBX" ? "GBP" : value;
}

// A venue's usual currency cannot identify the unit of a threshold
// where other counters trade, such as Canadian USD lines and mainland B shares.
const SINGLE_CURRENCY_VENUES = new Map([
  ["JPX", "JPY"], ["KRX", "KRW"], ["KOSDAQ", "KRW"], ["NSE", "INR"], ["BSE", "INR"], ["BJSE", "CNY"],
  ["HOSE", "VND"], ["HNX", "VND"], ["UPCOM", "VND"], ["PSX", "PKR"], ["JAKARTA", "IDR"], ["B3", "BRL"],
]);

function fixedCurrency(symbol: string, market: string): string {
  if (isUsListingExchange(market)) return "USD";
  const fixed = SINGLE_CURRENCY_VENUES.get(market);
  if (fixed) return fixed;
  const bare = parsePublicTickerKey(symbol).symbol;
  const spot = isSpotCommodityOrCurrencyPair(bare, market) && /\/([A-Z]{3})$/.exec(bare)?.[1];
  if (spot && isCurrencyCode(spot)) return alertCurrencyUnit(spot);
  const counter = /[.-]([A-Z]{3})$/.exec(code(bare, market))?.[1];
  if (counter && isCurrencyCode(counter)) return alertCurrencyUnit(counter);
  // A saved exchange line can use the board's dash spelling. Check the
  // venue before interpreting a dash on a stock or other counter as a pair.
  const coin = market === "CCC" && symbol.includes("-")
    ? coinPairQuoteCurrency(symbol)
    : exchangeLineCoinListing(symbol.replace("-", "/"), market)?.currency;
  return alertCurrencyUnit(coin ?? currencyPairCode(symbol, market)?.slice(3));
}

/** A fixed unit identifies an incompatible listing. HKEX code ranges only
 * constrain a quote once the listing is known. */
export function fixedAlertCurrencyConflict(symbol: string, market: string, currency: string): boolean {
  const fixed = fixedCurrency(symbol, market);
  return !!fixed && alertCurrencyUnit(currency) !== fixed;
}

function unitConflict(symbol: string, market: string, currency?: string): boolean {
  const unit = alertCurrencyUnit(currency);
  if (!unit) return false;
  return fixedAlertCurrencyConflict(symbol, market, unit)
    || (market === "HKEX" && (!/^[A-Z]{3}$/.test(unit) || hkexCurrencyConflict(code(symbol, market), unit)));
}

/** Older rules kept their unit only on the last quote. Keep it when it belongs
 * to this listing and no independent fact about the instrument contradicts it. */
export function alertListingCurrency(rule: Listing, market = alertVenue(rule)): string | undefined {
  const symbol = code(rule.symbol, market);
  const previous = venue(rule.lastQuoteExchange, rule.symbol);
  const ruleMarket = alertVenue(rule);
  const ownVenue = ruleMarket && sameVenue(symbol, ruleMarket, market);
  // Preserve an explicit pin on its own venue. Discarding it would silently
  // change the unit of the threshold the next time the rule is saved.
  if (ownVenue && alertCurrencyUnit(rule.listingCurrency)) return rule.listingCurrency;
  const legacy = ownVenue
    && (!rule.lastQuoteExchange || sameVenue(symbol, market, previous)) ? rule.lastQuoteCurrency : undefined;
  return [rule.listingCurrency, legacy].find(value => alertCurrencyUnit(value) && !unitConflict(rule.symbol, market, value));
}

function currencyConflict(rule: Listing, market: string, currency?: string): boolean {
  // A pinned unit must fit the listing even when the quote omits its currency.
  if (unitConflict(rule.symbol, market, rule.listingCurrency)) return true;
  if (!currency?.trim()) return false;
  const symbol = code(rule.symbol, market);
  if (market === "HKEX" && hkexCurrencyConflict(symbol, currency)) return true;
  const expected = fixedCurrency(rule.symbol, market) || alertCurrencyUnit(alertListingCurrency(rule, market));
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

/** Only these boards supply a price under another explicitly named listing. */
function pricingBoard(symbol: string, listing: string, board: string): boolean {
  return (listing === "KRX" && board === "KOSDAQ")
    || (listing === "TWSE" && board === "TPEX")
    || (listing === "HNX" && board === "HOSE")
    || (board === "CCC" && !!exchangeLineCoinListing(symbol, listing));
}

/** Check the answer itself, even when the provider put it under the requested key. */
export function alertQuoteError(rule: Listing, quote: Quote): string | null {
  if (!quote.symbol) return "Unverified listing";
  const quoted = quoteVenue(quote);
  if (!quoted) return "Unverified listing";
  const market = alertVenue(rule) || quoted;
  const symbol = code(rule.symbol, market);
  const actual = parsePublicTickerKey(quote.symbol).symbol;
  const listing = venue(quote.listingExchangeName, actual);
  const board = venue(quote.tradingExchangeName, actual);
  const exchange = venue(exchangeOfQuote(quote), actual);
  const venues = [qualifiedVenue(quote.symbol, actual, listing || exchange), suffixVenue(actual, market), listing, exchange];
  if (board && (!listing || !pricingBoard(actual, listing, board))) venues.push(board);
  for (const other of venues) {
    if (other && !sameVenue(symbol, market, other)) return `Wrong venue: ${other}`;
  }
  if (code(quote.symbol, market) !== symbol) return `Wrong symbol: ${quote.symbol}`;
  if (currencyConflict(rule, market, quote.currency)) {
    return quote.currency?.trim() ? `Wrong currency: ${quote.currency}` : `Wrong venue: ${market}`;
  }
  // A saved unit tells us which counter to follow, but cannot prove which
  // one supplied a new price. Older synced readings may lack this field.
  if (!quote.currency?.trim() && alertListingCurrency(rule, market) && !fixedCurrency(rule.symbol, market)
    && !(market === "HKEX" && isHkexRmbCounter(symbol))) return "Unverified currency";
  return null;
}

/** Discard conflicting evidence on older readings, which can omit the unit. */
export function conflictingAlertReading(rule: Listing, exchange?: string, currency?: string): boolean {
  const ruleMarket = alertVenue(rule);
  const last = venue(exchange, rule.symbol);
  const market = ruleMarket || last;
  return (!!last && !sameVenue(code(rule.symbol, market), last, market))
    || currencyConflict(rule, market, currency);
}
