import counters from "./search/hk-counter-pairs.json";
import type { TickerListingRef } from "../types/instrument";
import type { TickerRecord } from "../types/ticker";
import { displayExchange, portfolioExchange } from "../portfolio/display-ticker";
import { hongKongWorkingCode, listingSuffixCandidate } from "../sources/listing-symbols";
import { isBrokerPortfolioId } from "../utils/broker-instances";
import { resolveCurrencyUnit } from "../utils/currency-units";
import {
  canonicalExchange,
  canonicalTickerKey,
  isPredictionMarketExchange,
  isUsListingExchange,
  listingKeySpellings,
  listingVenueCode,
  parseListingKey,
  parsePublicTickerKey,
  publicTickerKey,
} from "../utils/exchanges";
import { classifyInstrumentType } from "./instrument-kind";

/** Two known values that disagree. An older saved row can lack a currency, a type or an ISIN, which rules nothing out. */
function contradicts(left: string | null | undefined, right: string | null | undefined): boolean {
  const [a, b] = [left, right].map((value) => (typeof value === "string" ? value.trim().toUpperCase() : ""));
  return !!a && !!b && a !== b;
}

/** A currency for comparing: pence and pounds are one, as London quotes in GBp and saves in GBP. */
function currencyOf(value: string | null | undefined): string {
  return typeof value === "string" ? resolveCurrencyUnit(value.trim()).currency : "";
}

/**
 * Whether a row holds a broker's contract or lots. A sync files a holding under its bare symbol, in whatever row has
 * it: a Seoul share joins the Shenzhen row of the same six digits, so the row's venue does not prove what is held.
 */
function heldAtBroker({ metadata }: TickerRecord): boolean {
  return !!metadata.broker_contracts?.length || metadata.positions.some((position) => (
    position.broker !== "manual" || !!position.brokerAccountId || !!position.brokerInstanceId
    || position.brokerContractId != null || !!position.brokerContractIdentity || isBrokerPortfolioId(position.portfolio)
  ));
}

/** The symbol and venue a key names, a vendor's suffix read as its venue (0700.HK is 0700 on HKEX). Null for a bare key. */
function listingOfKey(key: string, exchange?: string): { symbol: string; venue: string } | null {
  const parsed = parseListingKey(key, exchange);
  const venue = listingVenueCode(parsed.exchange);
  const suffixed = listingSuffixCandidate(parsed.symbol, venue);
  const suffixVenue = listingVenueCode(suffixed?.exchange);
  if (suffixed && (!venue || venue === suffixVenue)) return { symbol: suffixed.symbol, venue: suffixVenue };
  // SMART routes for a broker; it names no venue.
  return venue && venue !== "SMART" && !isPredictionMarketExchange(venue) ? { symbol: parsed.symbol, venue } : null;
}

/** Every key the listing `key` names can be saved under (`listingKeySpellings`). None for a bare key no venue is known for. */
export function savedListingSpellings(key: string, exchange?: string): string[] {
  const named = listingOfKey(key, exchange);
  return named ? listingKeySpellings(named.symbol, named.venue) : [];
}

/** Whether two venues hold one listing of a symbol. The US venues share one namespace: any of them is the US line. */
function sameVenue(left: string, right: string): boolean {
  return left === right || (isUsListingExchange(left) && isUsListingExchange(right));
}

/** Whether a saved row is a listing on `venue`. */
function rowOnVenue(row: TickerRecord, venue: string): boolean {
  return sameVenue(listingVenueCode(displayExchange(row) || parsePublicTickerKey(row.metadata.ticker).exchange), venue);
}

/**
 * The key of the row saved for the listing `key` names: `key` itself, or, with
 * nothing saved there, the row saved for the same listing under another
 * spelling (`listingKeySpellings`): 688825, 688825:XSHG or 688825:SSE for
 * 688825.SS, VOD on LSE for VOD:LSE. A row counts only when its own venue names
 * the listing (a malformed one names none). One with holdings comes before an empty one saved beside it.
 * `listing` is what the caller knows of it, its venue for a bare key included.
 * A key with no such row, and a bare one no venue is known for, comes back as it is.
 */
export function savedListingKey(tickers: ReadonlyMap<string, TickerRecord>, key: string, listing?: TickerListingRef): string {
  if (tickers.has(key)) return key;
  const named = listingOfKey(key, listing?.exchange);
  if (!named) return key;
  const { symbol, venue } = named;
  if (listing?.exchange && !sameVenue(listingVenueCode(listing.exchange), venue)) return key;
  let found: string | undefined;
  for (const spelling of listingKeySpellings(symbol, venue)) {
    const row = tickers.get(spelling);
    if (!row || row.metadata.ticker !== spelling || portfolioExchange(row.metadata) === null || !rowOnVenue(row, venue)
      || heldAtBroker(row) || contradictsListing(row, symbol, venue, listing)) continue;
    if (row.metadata.positions.length > 0) return spelling;
    found ??= spelling;
  }
  return found ?? key;
}

function contradictsListing({ metadata }: TickerRecord, symbol: string, venue: string, listing?: TickerListingRef): boolean {
  // The two counters of one Hong Kong company differ by code and by currency.
  const code = venue === "HKEX" ? hongKongWorkingCode(symbol) : null;
  const pair = code ? counters.pairs.find(([hkd, rmb]) => hkd === code || rmb === code) : undefined;
  return contradicts(classifyInstrumentType(metadata.assetCategory), classifyInstrumentType(listing?.type))
    || contradicts(currencyOf(metadata.currency), currencyOf(listing?.currency))
    || (!!pair && (contradicts(metadata.currency, pair[1] === code ? "CNY" : "HKD") || contradicts(metadata.isin, pair[2])));
}

/**
 * The saved row of the listing a list row, a holding or a badge shows under
 * `key` on `exchange`: the row saved under the key or another spelling of it
 * (`listingKeySpellings`) that is a listing on that venue. Null when none is,
 * and the key reads as typed. A row with a broker's lots answers to the bare
 * symbol and the venue's own keys only (AAA, AAA:XASX, AAA:ASX).
 */
export function savedListingRow(key: string, exchange: string, tickers: ReadonlyMap<string, TickerRecord>): TickerRecord | null {
  const typed = key.trim().toUpperCase();
  // A venue in the key wins over the one beside it, as `canonicalTickerKey` reads them.
  const { symbol, exchange: named } = parseListingKey(typed, portfolioExchange({ exchange }) ?? "");
  const venue = listingVenueCode(named);
  const own = new Set([typed, symbol, publicTickerKey(symbol, venue), canonicalTickerKey(symbol, venue)]);
  let found: TickerRecord | null = null;
  for (const candidate of new Set([...own, ...listingKeySpellings(symbol, venue)])) {
    const row = tickers.get(candidate);
    if (!row || !rowOnVenue(row, venue) || (!own.has(candidate) && heldAtBroker(row))) continue;
    if (candidate === typed || row.metadata.positions.length > 0) return row;
    found ??= row;
  }
  return found;
}

/** The keys among `rows` whose listing another of them is saved for too (600519:SSE beside 600519:XSHG). */
export function savedListingTwins(rows: readonly TickerRecord[]): ReadonlySet<string> {
  const byKey = new Map(rows.map((row) => [row.metadata.ticker, row]));
  return new Set([...byKey].flatMap(([key, row]) => {
    const spellings = savedListingSpellings(key, displayExchange(row));
    return spellings.some((spelling) => spelling !== key && byKey.has(spelling)
      && rowOnVenue(byKey.get(spelling)!, listingOfKey(key, displayExchange(row))!.venue)) ? [key] : [];
  }));
}

/**
 * The key that names a saved row's listing on its own, for a chart's series or someone else's app: the row's key,
 * with its venue where the key alone names another listing. A bare VOD saved on LSE would read as the US line, and
 * 7203:TSE saved on JPX as Toronto's. A saved row itself opens under its own key (`HostPinTickerOptions.savedRow`).
 */
export function resolvedTickerOpenKey(ticker: TickerRecord): string {
  const key = ticker.metadata.ticker;
  const { symbol, exchange } = parsePublicTickerKey(key);
  const venue = canonicalExchange(displayExchange(ticker) || exchange);
  if (!venue || venue === "SMART" || isUsListingExchange(venue)) return key;
  const namesVenue = listingOfKey(key)?.venue === listingVenueCode(venue);
  return namesVenue && key.split(":").length <= 2 ? key : publicTickerKey(symbol, venue);
}
