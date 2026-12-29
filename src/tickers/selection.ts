import type { PaneBinding } from "../types/config";
import type { BrokerContractRef, InstrumentSearchResult, TickerListingRef } from "../types/instrument";
import type { TickerRecord } from "../types/ticker";
import { isPredictionMarketExchange, publicTickerKey } from "../utils/exchanges";
import {
  holdsAnotherListing,
  keyForVenue,
  listingOpenKey,
  resolvedTickerOpenKey,
  selectedVenue,
  showsSavedListing,
  type ListingSelection,
} from "./saved-listing";

export function tickerSelectionFromSearchResult(result?: InstrumentSearchResult): {
  instrument?: BrokerContractRef | null; listing?: TickerListingRef;
} {
  if (!result) return {};
  return {
    instrument: result.brokerContract ?? null,
    listing: { name: result.name, exchange: result.exchange, currency: result.currency, type: result.type },
  };
}

/**
 * A key as someone else's app reads it, where the sender's saved row for it is not at hand: a bare VOD on LSE as
 * VOD:XLON. A pane bound to a contract or a listing (`selection`) is named by that one's venue, and by the row's only
 * for a contract that names none and is the row's listing. A row that holds another listing's contract keeps its key: a
 * broker's sync files NYSE's SHEL in the row of London's.
 */
export function sharedTickerKey(key: string, tickers?: Pick<ReadonlyMap<string, TickerRecord>, "get">, selection: ListingSelection = {}): string {
  const venue = selectedVenue(selection);
  if (venue) return listingOpenKey(keyForVenue(key, venue), venue);
  const row = tickers?.get(key);
  if (!row || (!selection.instrument && selection.listing?.exchange)) return key;
  return (selection.instrument ? showsSavedListing(row, selection) : !holdsAnotherListing(row)) ? resolvedTickerOpenKey(row) : key;
}

/** Public shares carry a listing key; broker routes remain local layout context. */
export function publicTickerBindingSymbol(binding?: PaneBinding, tickers?: ReadonlyMap<string, TickerRecord>): string | null {
  if (binding?.kind !== "fixed" || binding.instrument || !binding.symbol.trim()) return null;
  const { listing } = binding;
  const key = binding.symbol.trim().toUpperCase();
  return listing?.exchange && !isPredictionMarketExchange(listing.exchange)
    ? publicTickerKey(binding.symbol, listing.exchange)
    : sharedTickerKey(key, tickers, binding);
}
