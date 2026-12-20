import type { TickerRecord } from "../../../types/ticker";
import { canonicalExchange, isKnownExchangeCode, parsePublicTickerKey, publicTickerKey } from "../../../utils/exchanges";
import { resolveCurrencyUnit } from "../../../utils/currency-units";
import { tickerHasListingSuffix, listingSuffixConflictsWithExchange, listingSuffixExchange, listingSuffixVenue } from "../../../sources/listing-symbols";
import { classifyInstrumentKind } from "../../../tickers/search/ranking";
import { searchContractKey } from "../../../tickers/search/identity";
import { equityListingKey } from "../../../tickers/search/mainland-names";
import type { CollectionKind } from "./tickers";

export class AmbiguousCollectionTickerError extends Error {
  constructor(symbols: string[], kind: CollectionKind) {
    super(`Multiple saved records own this ${kind} listing: ${symbols.join(", ")}.`);
    this.name = "AmbiguousCollectionTickerError";
  }
}

/** Keep the candidate symbol even when a venue cannot safely identify its owner. */
export function tickerListing(ticker: TickerRecord) {
  const { metadata } = ticker;
  const parsed = parsePublicTickerKey(metadata.ticker);
  const suffixed = tickerHasListingSuffix(parsed.symbol);
  const symbol = suffixed ? parsed.symbol.slice(0, parsed.symbol.lastIndexOf(".")) : parsed.symbol;
  const unresolved = (conflict: boolean) => ({ symbol, key: null, conflict });
  const stored = canonicalExchange(metadata.exchange);
  const routed = stored === "SMART" || parsed.exchange === "SMART";
  let exchange = parsed.exchange || stored || listingSuffixExchange(parsed.symbol);

  // SMART is a route, not a venue. Multiple spellings of one primary are fine,
  // but no storage qualifier or suffix can override conflicting broker evidence.
  let primary = "";
  for (const contract of metadata.broker_contracts ?? []) {
    const venue = canonicalExchange(contract.primaryExchange);
    if (!venue) continue;
    if (primary && primary !== venue) return unresolved(true);
    primary = venue;
  }
  if (routed) exchange = primary;
  const conflict = !!(primary && primary !== exchange)
    || (stored && stored !== "SMART" && stored !== exchange)
    || (parsed.exchange && parsed.exchange !== "SMART" && parsed.exchange !== exchange)
    || !!(suffixed && exchange && listingSuffixConflictsWithExchange(parsed.symbol, exchange));
  if (!exchange || !isKnownExchangeCode(exchange) || conflict) return unresolved(conflict);
  return { symbol, key: equityListingKey(symbol, exchange), conflict: false };
}

export function tickerListingKey(ticker: TickerRecord): string | null {
  return tickerListing(ticker).key;
}

function listingIdentity(ticker: TickerRecord): string | null {
  const metadata = ticker.metadata;
  // A shared root symbol and exchange cannot identify an option, future or bond.
  const instrumentKind = classifyInstrumentKind(metadata.assetCategory);
  if ((metadata.assetCategory?.trim() && instrumentKind !== "equity" && instrumentKind !== "fund")
    || (metadata.broker_contracts ?? []).some((brokerContract) => searchContractKey({ brokerContract, type: metadata.assetCategory || "" }))) return null;
  const key = tickerListingKey(ticker);
  const currency = resolveCurrencyUnit(metadata.currency).currency;
  return key && currency ? `${key}:${currency}` : null;
}

function ownsCollection(ticker: TickerRecord, kind: CollectionKind, collectionId?: string | null): boolean {
  const memberships = kind === "portfolio" ? ticker.metadata.portfolios : ticker.metadata.watchlists;
  return (collectionId ? memberships.includes(collectionId) : memberships.length > 0)
    || (kind === "portfolio" && ticker.metadata.positions.some((position) => !collectionId || position.portfolio === collectionId));
}

/**
 * The row a research alias under a vendor's suffixed key (GARAN.IS, opened
 * from a link) joins a collection as: its listing's own row, saved under the
 * key GARAN:BIST is saved under, or a new one there. Null for any other row.
 */
function listingRow(
  ticker: TickerRecord,
  equivalent: readonly TickerRecord[],
  tickers: ReadonlyMap<string, TickerRecord>,
): TickerRecord | null {
  if ((ticker.metadata.broker_contracts ?? []).length > 0) return null;
  const parsed = parsePublicTickerKey(ticker.metadata.ticker);
  const venue = listingSuffixVenue(parsed.symbol, parsed.exchange ?? ticker.metadata.exchange);
  if (!venue) return null;
  const own = equivalent.find((candidate) => !tickerHasListingSuffix(parsePublicTickerKey(candidate.metadata.ticker).symbol));
  if (own) return own;
  // A saved row already keyed as its listing (0700.HK) is the row to add to, not an alias to split into a second one.
  if (tickers.get(ticker.metadata.ticker) === ticker
    && tickerListingKey(ticker) === equityListingKey(ticker.metadata.ticker, ticker.metadata.exchange)) return ticker;
  const onVenue = (row: TickerRecord | undefined) => !!row && canonicalExchange(row.metadata.exchange) === venue.exchange;
  const bare = tickers.get(venue.symbol);
  const venueKey = publicTickerKey(venue.symbol, venue.exchange);
  if (onVenue(bare)) return bare!;
  if (onVenue(tickers.get(venueKey))) return tickers.get(venueKey)!;
  // A new row takes the key adding GARAN:BIST takes: the bare symbol while it is free.
  const key = bare ? venueKey : venue.symbol;
  if (tickers.has(key)) return null;
  const { mergedLots: _lots, ...metadata } = ticker.metadata;
  return { metadata: { ...metadata, ticker: key, exchange: venue.exchange, portfolios: [], watchlists: [], positions: [], tags: [], custom: {} } };
}

/** Research aliases must not hide or duplicate the saved record that owns a holding. */
export function resolveCollectionTicker(
  ticker: TickerRecord,
  tickers: ReadonlyMap<string, TickerRecord>,
  kind: CollectionKind,
  collectionId?: string | null,
): TickerRecord {
  ticker = tickers.get(ticker.metadata.ticker) ?? ticker;
  const identity = listingIdentity(ticker);
  if (!identity) return listingRow(ticker, [], tickers) ?? ticker;
  const equivalent = [...new Map([...tickers, [ticker.metadata.ticker, ticker]]).values()]
    .filter((candidate) => listingIdentity(candidate) === identity);
  return resolveCollectionGroup(ticker, equivalent, tickers, kind, collectionId);
}

/** Select an owner without narrowing an already verified listing group by storage spelling. */
export function resolveCollectionGroup(
  ticker: TickerRecord,
  equivalent: readonly TickerRecord[],
  tickers: ReadonlyMap<string, TickerRecord>,
  kind: CollectionKind,
  collectionId?: string | null,
): TickerRecord {
  const owners = equivalent.filter((candidate) => ownsCollection(candidate, kind, collectionId));
  if (owners.length > 1) throw new AmbiguousCollectionTickerError(owners.map((owner) => owner.metadata.ticker), kind);
  if (owners.length === 1) return owners[0]!;
  // Reuse a unique saved owner when adding this listing to another collection.
  // If existing records own different collections, the requested empty record
  // can join a new collection without changing either existing owner.
  const otherOwners = collectionId ? equivalent.filter((candidate) => ownsCollection(candidate, kind)) : [];
  return otherOwners.length === 1 ? otherOwners[0]! : listingRow(ticker, equivalent, tickers) ?? ticker;
}
