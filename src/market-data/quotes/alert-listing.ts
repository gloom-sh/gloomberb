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

/** A shared label constrains a board but cannot pick one by itself. */
function sharedBoards(value: string | undefined, symbol: string): string[] | undefined {
  if (typeof value !== "string" || !isSharedExchangeCode(value)) return undefined;
  if (value.trim().toUpperCase() === "TSE" && (TOKYO_CODE.test(symbol) || /^[A-Z]/.test(symbol))) return undefined;
  return exchangeCodeVenues(value);
}

function venue(value: string | undefined, symbol: string, field: "listing" | "label" = "listing"): string {
  if (typeof value !== "string") return "";
  const name = value.trim().toUpperCase();
  if (name === "TSE") {
    const bare = parsePublicTickerKey(symbol).symbol;
    if (TOKYO_CODE.test(bare)) return "JPX";
    return /^[A-Z]/.test(bare) ? "TSX" : "";
  }
  // KRX identifies the main board in a listing field, but can describe
  // either Korean board in a ticker qualifier or a feed label.
  if (isSharedExchangeCode(name) && (field === "label" || name !== "KRX")) return "";
  const market = listingVenueCode(value);
  if (market === "SMART" || market === "AUTO" || market === "BEST") return "";
  if (market === "SHG" || market === "SS" || market === "SH") return "SSE";
  if (market === "SZ") return "SZSE";
  if (market === "HK") return "HKEX";
  return market === "IOB" ? "LSE" : market;
}

function fitsBoard(value: string | undefined, symbol: string, board: string): boolean {
  return sharedBoards(value, symbol)?.includes(board) ?? true;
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
  const { symbol } = parsePublicTickerKey(rule.symbol);
  const boards = sharedBoards(rule.exchange, symbol);
  if (!boards) {
    const exchange = venue(rule.exchange, symbol);
    return !!exchange && exchange !== alertVenue(rule);
  }
  const qualified = venue(typedExchangeCode(rule.symbol), symbol, "label");
  return [qualified, suffixVenue(symbol)].some(board => board && !boards.includes(board));
}

/** When rebuilding a rule, keep a shared constraint until its board is known. */
export function sharedAlertExchange(rule: Listing): string | undefined {
  const { symbol } = parsePublicTickerKey(rule.symbol);
  return sharedBoards(rule.exchange, symbol) && !conflictingAlertExchange(rule) ? rule.exchange : undefined;
}

function tickerVenue(value: string) {
  const { symbol } = parsePublicTickerKey(value);
  const qualifier = typedExchangeCode(value);
  const qualified = venue(qualifier, symbol, "label");
  const suffix = suffixVenue(symbol);
  const conflict = !!suffix && (!fitsBoard(qualifier, symbol, suffix)
    || (!!qualified && !sameVenue(symbol, qualified, suffix)));
  return { symbol, qualifier, ticker: qualified || suffix, conflict };
}

/** Keep the qualified ticker's listing even if an older rule saved a different exchange. */
export function alertVenue(rule: Listing): string {
  const { symbol, qualifier, ticker, conflict } = tickerVenue(rule.symbol);
  if (conflict) return "";
  const exchange = venue(rule.exchange, symbol);
  if (ticker) return sameVenue(symbol, ticker, exchange) ? exchange : ticker;
  // KRX in the listing field pins the main board unless the ticker names another board.
  if (exchange) return fitsBoard(qualifier, symbol, exchange) ? exchange : "";
  // A previous quote is only evidence for a venue compatible with the saved unit.
  const previous = venue(rule.lastQuoteExchange, symbol);
  if (!previous || !fitsBoard(qualifier, symbol, previous) || !fitsBoard(rule.exchange, symbol, previous)) return "";
  const unit = alertCurrencyUnit(rule.listingCurrency);
  const quoted = alertCurrencyUnit(rule.lastQuoteCurrency);
  if (unit && quoted && unit !== quoted) return "";
  // A shared label needs a sound reading to identify its board. Elsewhere
  // an old counter unit can be discarded without losing a known venue.
  const shared = sharedBoards(qualifier, symbol) || sharedBoards(rule.exchange, symbol);
  return unitConflict(rule.symbol, previous, unit || (shared ? quoted : "")) ? "" : previous;
}

/** A shared label restricts the listing even while its board is unknown.
 * Use this only to compare constraints, never to request a quote. */
export function alertVenueConstraint(rule: Listing): string {
  const market = alertVenue(rule);
  if (market) return market;
  const { symbol, qualifier } = tickerVenue(rule.symbol);
  if (sharedBoards(qualifier, symbol)) return qualifier;
  return sharedAlertExchange(rule)?.trim().toUpperCase() ?? "";
}

function code(symbol: string, market: string): string {
  const bare = parsePublicTickerKey(symbol).symbol;
  return currencyPairCode(bare, market) ?? venueOfDatedContract(bare) ?? parsePublicTickerKey(resolvedListingKey(bare, market)).symbol;
}

export function sameAlertListing(a: Listing, b: Listing): boolean {
  const left = alertVenue(a), right = alertVenue(b);
  const market = left || right;
  const symbol = code(a.symbol, market);
  if (market && (!fitsBoard(typedExchangeCode(a.symbol), symbol, market) || !fitsBoard(a.exchange, symbol, market)
    || !fitsBoard(typedExchangeCode(b.symbol), symbol, market) || !fitsBoard(b.exchange, symbol, market))) return false;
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

type QuoteIdentity = Pick<Quote, "symbol" | "currency" | "listingExchangeName" | "exchangeName" | "tradingExchangeName" | "routingExchangeName">;

/** An order route cannot verify the listing on its own. */
function exchangeOfQuote(quote: QuoteIdentity): string | undefined {
  return quote.routingExchangeName === quote.exchangeName ? undefined : quote.exchangeName;
}

/** Resolve the source independently of the requested listing. */
function quoteListing(quote: QuoteIdentity) {
  const { symbol } = parsePublicTickerKey(quote.symbol);
  const qualifier = typedExchangeCode(quote.symbol);
  const reported = exchangeOfQuote(quote);
  const listing = venue(quote.listingExchangeName, symbol);
  const board = venue(quote.tradingExchangeName, symbol, "label");
  const exchange = venue(reported, symbol, "label");
  const qualified = venue(qualifier, symbol, "label");
  const suffix = suffixVenue(symbol, listing || exchange || board);
  const market = listing || exchange || qualified || suffix || board;
  const labels = [qualifier, quote.listingExchangeName, reported, quote.tradingExchangeName];
  const conflict = market && labels.find(label => !fitsBoard(label, symbol, market));
  const venues = [qualified, suffix, listing, exchange];
  if (board && (!listing || !pricingBoard(symbol, listing, board))) venues.push(board);
  return { market, conflict: conflict || venues.find(other => other && !sameVenue(symbol, market, other)) };
}

export function quoteVenue(quote: Quote): string {
  const { market, conflict } = quoteListing(quote);
  return conflict ? "" : market;
}

/** Only these boards supply a price under another explicitly named listing. */
function pricingBoard(symbol: string, listing: string, board: string): boolean {
  return (listing === "KRX" && board === "KOSDAQ")
    || (listing === "TWSE" && board === "TPEX")
    || (listing === "HNX" && board === "HOSE")
    || (board === "CCC" && !!exchangeLineCoinListing(symbol, listing));
}

/** A price used for a crossing needs its own counter, even before the rule pins one. */
export function missingAlertCounter(symbol: string, market: string, currency?: string): boolean {
  return !alertCurrencyUnit(currency) && !fixedCurrency(symbol, market)
    && !(market === "HKEX" && isHkexRmbCounter(code(symbol, market)));
}

/** Check the answer itself, even when the provider put it under the requested key. */
export function alertQuoteError(rule: Listing & { condition?: string; move?: boolean }, quote: QuoteIdentity): string | null {
  if (!quote.symbol) return "Unverified listing";
  const { market: quoted, conflict } = quoteListing(quote);
  if (conflict) return `Wrong venue: ${conflict}`;
  if (!quoted) return "Unverified listing";
  const pinned = alertVenue(rule);
  const market = pinned || quoted;
  const symbol = code(rule.symbol, market);
  const qualifier = typedExchangeCode(rule.symbol);
  if (!sameVenue(symbol, market, quoted) || !fitsBoard(qualifier, symbol, quoted)
    || !fitsBoard(rule.exchange, symbol, quoted)) return `Wrong venue: ${quoted}`;
  if (!pinned && (venue(qualifier, symbol, "label") || sharedBoards(qualifier, symbol) || sharedBoards(rule.exchange, symbol))) {
    return "Unverified listing";
  }
  if (code(quote.symbol, market) !== symbol) return `Wrong symbol: ${quote.symbol}`;
  if (currencyConflict(rule, market, quote.currency)) {
    return quote.currency?.trim() ? `Wrong currency: ${quote.currency}` : `Wrong venue: ${market}`;
  }
  // A pin tells us which counter to follow, but cannot prove which one supplied a price.
  if (missingAlertCounter(rule.symbol, market, quote.currency)
    && ((!rule.move && rule.condition === "crosses") || alertListingCurrency(rule, market))) return "Unverified currency";
  return null;
}

/** Discard conflicting evidence on older readings, which can omit the unit. */
export function conflictingAlertReading(rule: Listing, exchange?: string, currency?: string): boolean {
  const ruleMarket = alertVenue(rule);
  if (!ruleMarket && tickerVenue(rule.symbol).conflict) return true;
  const last = venue(exchange, rule.symbol);
  const market = ruleMarket || last;
  const { symbol } = parsePublicTickerKey(rule.symbol);
  if (sharedBoards(exchange, symbol) && !last) return true;
  if (market && (!fitsBoard(typedExchangeCode(rule.symbol), symbol, market) || !fitsBoard(rule.exchange, symbol, market))) return true;
  return (!!last && !sameVenue(code(rule.symbol, market), last, market))
    || currencyConflict(rule, market, currency);
}
