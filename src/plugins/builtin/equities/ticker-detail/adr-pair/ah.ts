import { useCallback } from "react";
import { useAsyncResource } from "../../../../../react/async-resource";
import { useFxRateObservations, useQuoteEntry } from "../../../../../market-data/hooks";
import { resolveEntryData } from "../../../../../market-data/selectors";
import { issuerDepositaryPair, listingDepositaryPair, pairPriceInput } from "../../../../../market-data/depositary-pair";
import {
  ahListingKey, ahPairOf, ahPairSide, ahSpotFromUsdValues, compareAhPair, compareDSharePair,
  type AhComparison, type AhPair, type DShareComparison,
} from "../../../../../market-data/ah-pair";
import type { Quote, TickerFinancials } from "../../../../../types/financials";
import type { TickerRecord } from "../../../../../types/ticker";
import { kindFromListingSyntax, resolveTickerInstrumentKind } from "../../../../../tickers/instrument-kind";
import { canonicalExchange, isUsEquityExchange, isUsOtcVenue, parsePublicTickerKey } from "../../../../../utils/exchanges";
import { useAssetData } from "../../../../runtime";

/** Venues where China multi-class shares (A, H, and CEINEX D shares) trade. */
const AH_VENUES = new Set(["HKEX", "SSE", "SZSE", "XETRA"]);
const NO_FX: string[] = [];
const AH_FX = ["CNY", "HKD"];
const AD_FX = ["CNY", "EUR"];
const AHD_FX = ["CNY", "HKD", "EUR"];

export function useDirectoryDepositaryPair(symbol: string | null | undefined, ticker: TickerRecord | null | undefined, financials: TickerFinancials | null | undefined) {
  const data = useAssetData();
  const listing = ticker?.metadata.ticker ?? symbol;
  const exchange = financials?.quote?.listingExchangeName || ticker?.metadata.exchange || financials?.quote?.exchangeName
    || (listing ? parsePublicTickerKey(listing).exchange : undefined);
  const loader = useCallback(
    () => data!.getIssuerListings!(listing!, exchange ?? undefined, { related: true }),
    [data, listing, exchange],
  );
  const reads = !!listing && !!exchange && !!financials && !!data?.getIssuerListings
    && !isUsEquityExchange(exchange) && !isUsOtcVenue(exchange) && !kindFromListingSyntax(listing, exchange)
    && resolveTickerInstrumentKind(ticker, financials) === "equity" && !listingDepositaryPair(financials);
  const { data: issuer, loading } = useAsyncResource(reads ? loader : null);
  return { pair: reads ? issuerDepositaryPair(issuer) : null, loading: reads && loading };
}

/** Whether a listing is on a venue where an A+H or CEINEX D-share line trades, so its issuer lines are worth reading. */
export function mayBeAhLine(symbol: string | null | undefined, exchange?: string | null): boolean {
  if (!symbol) return false;
  const venue = parsePublicTickerKey(ahListingKey(symbol, exchange)).exchange;
  return AH_VENUES.has(canonicalExchange(venue ?? ""));
}

/** Lightweight presence check for DES tab visibility without subscribing to peer quotes. */
export function useCrossListingTabPresence(
  symbol: string | null | undefined,
  exchange: string | null | undefined,
): { hasPair: boolean; loading: boolean } {
  const dataProvider = useAssetData();
  const reads = mayBeAhLine(symbol, exchange) && !!dataProvider?.getIssuerListings;
  const loader = useCallback(
    () => dataProvider!.getIssuerListings!(symbol!, exchange ?? undefined),
    [dataProvider, exchange, symbol],
  );
  const issuer = useAsyncResource(reads ? loader : null);
  if (!reads) return { hasPair: false, loading: false };
  const pair = ahPairOf(issuer.data);
  const hasPair = !!(pair && symbol && ahPairSide(pair, symbol, exchange));
  return { hasPair, loading: !issuer.data && issuer.loading };
}

/** The listing's China share-class set (A, H, and optional D share) and how their prices compare at FX spot. */
export interface AhPairState {
  pair: AhPair;
  /** Which share class the open listing is. */
  side: "h" | "a" | "d";
  quotes: { h: Quote | null; a: Quote | null; d: Quote | null };
  /** H vs A comparison, null when no H line exists or a price is missing. */
  comparison: AhComparison | null;
  /** D vs A (and D vs H) comparison, null when no D line exists or a price is missing. */
  dComparison: DShareComparison | null;
  /** True while issuer lines or a peer share class's quote is still loading. */
  loading: boolean;
}

/**
 * The A+H (and optional CEINEX D-share) lines of `symbol` (on `exchange`),
 * from Gloom Cloud's company universe (`getIssuerListings`), with each peer
 * line quoted through the standard quote path and compared at spot FX.
 */
export function useAhPair(symbol: string | null | undefined, exchange: string | null | undefined, ownQuote: Quote | null | undefined): AhPairState | null {
  const dataProvider = useAssetData();
  const reads = mayBeAhLine(symbol, exchange) && !!dataProvider?.getIssuerListings;
  const loader = useCallback(
    () => dataProvider!.getIssuerListings!(symbol!, exchange ?? undefined),
    [dataProvider, exchange, symbol],
  );
  const issuer = useAsyncResource(reads ? loader : null);
  const pair = reads ? ahPairOf(issuer.data) : null;
  const side = pair && symbol ? ahPairSide(pair, symbol, exchange) : null;
  const hEntry = useQuoteEntry(pair && side !== "h" ? pair.h : null, null);
  const aEntry = useQuoteEntry(pair && side !== "a" ? pair.a : null, null);
  const dEntry = useQuoteEntry(pair && side !== "d" ? pair.d : null, null);
  const fxList = !pair || !side ? NO_FX : pair.h && pair.d ? AHD_FX : pair.d ? AD_FX : AH_FX;
  const rates = useFxRateObservations(fxList);
  if (!pair || !side) return null;

  const hQuote = side === "h" ? (ownQuote ?? null) : (resolveEntryData(hEntry) ?? null);
  const aQuote = side === "a" ? (ownQuote ?? null) : (resolveEntryData(aEntry) ?? null);
  const dQuote = side === "d" ? (ownQuote ?? null) : (resolveEntryData(dEntry) ?? null);
  const quotes = { h: hQuote, a: aQuote, d: dQuote };

  const cny = rates.get("CNY") ?? null;
  const hkd = rates.get("HKD") ?? null;
  const eur = rates.get("EUR") ?? null;

  const hInput = pair.h ? pairPriceInput(pair.h, hQuote) : null;
  const aInput = pairPriceInput(pair.a, aQuote);
  const dInput = pair.d ? pairPriceInput(pair.d, dQuote) : null;

  const ahSpot = pair.h ? ahSpotFromUsdValues(cny, hkd) : null;
  const comparison = pair.h ? compareAhPair(hInput, aInput, ahSpot) : null;
  const dComparison = pair.d
    ? compareDSharePair(dInput, aInput, hInput, {
      eurCny: ahSpotFromUsdValues(eur, cny),
      eurHkd: pair.h ? ahSpotFromUsdValues(eur, hkd) : null,
    })
    : null;

  const pending = (key: string | null, quote: Quote | null, entry: typeof hEntry) =>
    !!key && !quote && (!entry || entry.phase === "loading" || entry.phase === "idle");
  const loading = (side !== "h" && pending(pair.h, hQuote, hEntry))
    || (side !== "a" && pending(pair.a, aQuote, aEntry))
    || (side !== "d" && pending(pair.d, dQuote, dEntry));

  return { pair, side, quotes, comparison, dComparison, loading };
}
