import type { TickerRecord } from "../../../types/ticker";
import { canonicalExchange, parsePublicTickerKey, publicTickerKey } from "../../../utils/exchanges";
import { resolveCurrencyUnit } from "../../../utils/currency-units";
import { tickerHasListingSuffix, listingSuffixConflictsWithExchange, listingSuffixExchange, listingSuffixVenue } from "../../../sources/listing-symbols";
import { classifyInstrumentKind } from "../../../tickers/search/ranking";
import { searchContractKey } from "../../../tickers/search/identity";
import { listingIdentity as verifiedIdentity } from "../../../tickers/listing-identity";
import { portfolioExchange } from "../../../portfolio/display-ticker";
import type { CollectionKind } from "./tickers";

export class AmbiguousCollectionTickerError extends Error {
  constructor(symbols: string[], kind: CollectionKind) {
    super(`Multiple saved records own this ${kind} listing: ${symbols.join(", ")}.`);
    this.name = "AmbiguousCollectionTickerError";
  }
}

function listingIdentity(ticker: TickerRecord): string | null {
  const metadata = ticker.metadata;
  // A shared root symbol and exchange cannot identify an option, future or bond.
  const instrumentKind = classifyInstrumentKind(metadata.assetCategory);
  if ((metadata.assetCategory?.trim() && instrumentKind !== "equity" && instrumentKind !== "fund")
    || (metadata.broker_contracts ?? []).some((brokerContract) => searchContractKey({ brokerContract, type: metadata.assetCategory || "" }))) return null;
  const rawExchange = portfolioExchange(metadata);
  if (rawExchange === null) return null;
  const parsed = parsePublicTickerKey(metadata.ticker);
  let exchange = parsed.exchange ?? canonicalExchange(rawExchange);
  if (exchange === "SMART") {
    const venues = new Set((metadata.broker_contracts ?? []).map((contract) => canonicalExchange(contract.primaryExchange)).filter(Boolean));
    if (venues.size !== 1) return null;
    exchange = [...venues][0]!;
  }
  let symbol = parsed.symbol;
  if (tickerHasListingSuffix(symbol)) {
    if (exchange && listingSuffixConflictsWithExchange(symbol, exchange)) return null;
    exchange ||= listingSuffixExchange(symbol) ?? "";
    symbol = symbol.slice(0, symbol.lastIndexOf("."));
  }
  const currency = resolveCurrencyUnit(metadata.currency).currency;
  return exchange && currency ? `${symbol}:${exchange}:${currency}` : null;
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
  const rawExchange = portfolioExchange(ticker.metadata);
  if (rawExchange === null) return null;
  const parsed = parsePublicTickerKey(ticker.metadata.ticker);
  const venue = listingSuffixVenue(parsed.symbol, parsed.exchange ?? rawExchange);
  if (!venue) return null;
  const own = equivalent.find((candidate) => !tickerHasListingSuffix(parsePublicTickerKey(candidate.metadata.ticker).symbol));
  if (own) return own;
  const onVenue = (row: TickerRecord | undefined) => {
    const saved = row ? portfolioExchange(row.metadata) : null;
    return !!row && saved !== null && canonicalExchange(saved) === venue.exchange;
  };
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

/** Chinese adds must keep the verified key and include all canonical venue aliases. */
export function resolveVerifiedTicker(
  ticker: TickerRecord,
  tickers: ReadonlyMap<string, TickerRecord>,
  kind: CollectionKind,
  collectionId?: string | null,
  savedSymbol?: string,
): TickerRecord {
  ticker = tickers.get(ticker.metadata.ticker) ?? ticker;
  const identity = verifiedIdentity(ticker);
  const equivalent = identity
    ? [...new Map([...tickers, [ticker.metadata.ticker, ticker]]).values()]
      .filter((candidate) => verifiedIdentity(candidate) === identity)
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
