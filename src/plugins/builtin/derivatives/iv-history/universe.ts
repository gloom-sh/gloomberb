import { isKnownNonUsListing } from "../../../../utils/sec";
import { fxVolatilityNote } from "../../../../market-data/options-alternatives";
import type { InstrumentRef } from "../../../../market-data/request-types";
import type { TickerRecord } from "../../../../types/ticker";
import { TICKER_LIST_SEPARATOR } from "../../../../tickers/list";
import { canonicalExchange, parsePublicTickerKey, publicTickerKey } from "../../../../utils/exchanges";
import { VCA_LIMIT, VCA_PRESETS, type VcaPreset } from "./model";

const US_VENUES = new Set(["NASDAQ", "NYSE", "AMEX", "ARCA", "BATS", "CBOE", "NYSEARCA", "NYSEAMERICAN"]);
const SYMBOL = /^[A-Z][A-Z0-9.]{0,9}$/;
const PRESET_LABELS: Record<VcaPreset, string> = { etfs: "Index and sector ETFs", megacaps: "US mega caps" };

interface DroppedVcaSymbol { symbol: string; reason: string }
export interface VcaUniverse { label: string; instruments: InstrumentRef[]; dropped: DroppedVcaSymbol[]; error: string | null }

/** Stored IV covers US-listed option underlyings; other listings are left out rather than queued. */
function usListed(ticker: Pick<TickerRecord, "metadata">): boolean {
  const exchange = canonicalExchange(ticker.metadata.exchange);
  // A legacy bare symbol can still be screened like a custom symbol unless its listing is known to be abroad.
  return US_VENUES.has(exchange) || (!exchange && !isKnownNonUsListing(ticker));
}

function droppedCustomReason(instrument: InstrumentRef): string {
  const fx = fxVolatilityNote(instrument.symbol, instrument.exchange);
  if (fx) return fx;
  if (instrument.symbol.startsWith("^")) {
    return `${instrument.symbol} is an index: VCA covers US equity and ETF option underlyings (use VIX, OMON ${instrument.symbol}, or OVDV ${instrument.symbol}).`;
  }
  return `${instrument.symbol} is not a supported US equity or ETF option underlying.`;
}

export function vcaUniverse(scope: string, symbolsText: string, collectionId: string | null | undefined,
  tickers: readonly Pick<TickerRecord, "metadata">[]): VcaUniverse {
  let label: string, instruments: InstrumentRef[], skipped = 0;
  if (scope === "custom") {
    label = "Custom symbols";
    instruments = symbolsText.split(TICKER_LIST_SEPARATOR).filter(Boolean).map((value) => parsePublicTickerKey(value));
  } else if (scope === "collection") {
    label = "Linked collection";
    const members = tickers.filter((ticker) => collectionId && [...ticker.metadata.watchlists, ...ticker.metadata.portfolios].includes(collectionId));
    instruments = members.filter(usListed).map((ticker) => ({ symbol: ticker.metadata.ticker.toUpperCase(), exchange: ticker.metadata.exchange }));
    skipped = members.length - instruments.length;
  } else {
    const preset: VcaPreset = scope === "megacaps" ? "megacaps" : "etfs";
    label = PRESET_LABELS[preset];
    instruments = VCA_PRESETS[preset].map((symbol) => ({ symbol, exchange: "" }));
  }
  const droppedMap = new Map<string, DroppedVcaSymbol>();
  const validMap = new Map<string, InstrumentRef>();
  for (const instrument of instruments) {
    if (SYMBOL.test(instrument.symbol)) {
      validMap.set(publicTickerKey(instrument.symbol, instrument.exchange), instrument);
    } else if (scope === "custom") {
      const key = instrument.symbol.toUpperCase();
      if (key && !droppedMap.has(key)) droppedMap.set(key, { symbol: key, reason: droppedCustomReason(instrument) });
    }
  }
  const valid = [...validMap.values()];
  const dropped = [...droppedMap.values()];
  const error = !valid.length
    ? dropped.map((entry) => entry.reason).join(" ") || (scope === "collection" ? "Link a watchlist or portfolio with US-listed symbols in pane settings." : "Add symbols in pane settings.")
    : dropped.length ? dropped.map((entry) => entry.reason).join(" ")
      : valid.length > VCA_LIMIT ? `Only the first ${VCA_LIMIT} symbols are screened.`
        : skipped ? `${skipped} non-US listing${skipped === 1 ? "" : "s"} left out: stored implied volatility covers US option underlyings.` : null;
  return { label, instruments: valid.slice(0, VCA_LIMIT), dropped, error };
}
