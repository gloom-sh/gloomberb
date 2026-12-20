import type { TickerRecord } from "../../../types/ticker";
import { canonicalExchange, parsePublicTickerKey, publicTickerKey } from "../../../utils/exchanges";
import { tickerHasListingSuffix, listingSuffixVenue } from "../../../sources/listing-symbols";
import { normalizeTickerInput } from "../../../tickers/search";
import { listingIdentity, tickerListing, tickerListingKey } from "../../../tickers/listing-identity";
import type { CollectionKind } from "./tickers";

export { tickerListing, tickerListingKey };

export class AmbiguousCollectionTickerError extends Error {
  constructor(symbols: string[], kind: CollectionKind) {
    super(`Multiple saved records own this ${kind} listing: ${symbols.join(", ")}.`);
    this.name = "AmbiguousCollectionTickerError";
  }
}

/** A typed suffix can normalize (700.HK to 0700.HK) before saved-row lookup.
 * Use that spelling for collection resolution without upserting a provider row. */
export function normalizedResearchAlias(
  source: TickerRecord, rows: ReadonlyMap<string, TickerRecord>,
): TickerRecord | null {
  const { metadata } = source;
  if (!tickerHasListingSuffix(metadata.ticker) || metadata.broker_contracts?.length) return null;
  const ticker = normalizeTickerInput(null, metadata.ticker);
  if (!ticker || rows.has(ticker) || !tickerHasListingSuffix(ticker)) return null;
  const normalized = { metadata: { ...metadata, ticker } };
  const identity = listingIdentity(source);
  return identity && identity === listingIdentity(normalized) ? normalized : null;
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
  savedSymbol?: string,
): TickerRecord {
  ticker = tickers.get(ticker.metadata.ticker) ?? ticker;
  const identity = listingIdentity(ticker);
  const equivalent = identity
    ? [...new Map([...tickers, [ticker.metadata.ticker, ticker]]).values()]
      .filter((candidate) => listingIdentity(candidate) === identity)
    : [];
  return resolveCollectionGroup(ticker, equivalent, tickers, kind, collectionId, savedSymbol);
}

/** Select an owner without narrowing an already verified listing group by storage spelling. */
export function resolveCollectionGroup(
  ticker: TickerRecord,
  equivalent: readonly TickerRecord[],
  tickers: ReadonlyMap<string, TickerRecord>,
  kind: CollectionKind,
  collectionId?: string | null,
  savedSymbol?: string,
): TickerRecord {
  const owners = equivalent.filter((candidate) => ownsCollection(candidate, kind, collectionId));
  if (owners.length > 1) throw new AmbiguousCollectionTickerError(owners.map((owner) => owner.metadata.ticker), kind);
  if (owners.length === 1) return owners[0]!;
  // Reuse a unique saved owner when adding this listing to another collection.
  // If existing records own different collections, the requested empty record
  // can join a new collection without changing either existing owner.
  const otherOwners = collectionId ? equivalent.filter((candidate) => ownsCollection(candidate, kind)) : [];
  if (otherOwners.length === 1) return otherOwners[0]!;
  // A verified, saved alias is already a storage destination. Only ordinary
  // research lookups need to synthesize a row when no collection owns it.
  if (savedSymbol) {
    if (ticker.metadata.ticker === savedSymbol) return ticker;
    const saved = equivalent.find(row => row.metadata.ticker === savedSymbol);
    if (saved) return saved;
  }
  return listingRow(ticker, equivalent, tickers) ?? ticker;
}
