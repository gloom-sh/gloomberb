import type { PaneBinding } from "../types/config";
import type { BrokerContractRef, InstrumentSearchResult, TickerListingRef } from "../types/instrument";
import type { TickerRecord } from "../types/ticker";
import { publicTickerKey } from "../utils/exchanges";
import { resolvedTickerOpenKey } from "./saved-listing";

export function tickerSelectionFromSearchResult(result?: InstrumentSearchResult): {
  instrument?: BrokerContractRef | null; listing?: TickerListingRef;
} {
  if (!result) return {};
  return {
    instrument: result.brokerContract ?? null,
    listing: { name: result.name, exchange: result.exchange, currency: result.currency, type: result.type },
  };
}

/** A key as someone else's app reads it, where the sender's saved row for it is not at hand: a bare VOD on LSE as VOD:XLON. */
export function sharedTickerKey(key: string, tickers?: ReadonlyMap<string, TickerRecord>): string {
  const row = tickers?.get(key);
  return row ? resolvedTickerOpenKey(row) : key;
}

/** Public shares carry a listing key; broker routes remain local layout context. */
export function publicTickerBindingSymbol(binding?: PaneBinding, tickers?: ReadonlyMap<string, TickerRecord>): string | null {
  if (binding?.kind !== "fixed" || binding.instrument || !binding.symbol.trim()) return null;
  return binding.listing?.exchange
    ? publicTickerKey(binding.symbol, binding.listing.exchange)
    : sharedTickerKey(binding.symbol.trim().toUpperCase(), tickers);
}
