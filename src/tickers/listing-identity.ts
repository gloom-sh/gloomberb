import { isRecord } from "../utils/guards";
import type { TickerRecord } from "../types/ticker";
import { canonicalExchange, isKnownExchangeCode, parsePublicTickerKey, usShareClassSpellings } from "../utils/exchanges";
import { resolveCurrencyUnit } from "../utils/currency-units";
import { listingSuffixExchange, listingSuffixMatchesExchange, tickerHasListingSuffix } from "../sources/listing-symbols";
import { classifyInstrumentKind } from "./search/ranking";
import { searchContractKey } from "./search/identity";
import { equityListingKey } from "./search/mainland-names";
import { portfolioExchange } from "../portfolio/display-ticker";

export function invalidListingContract(contract: unknown): boolean {
  return !isRecord(contract) || [contract.primaryExchange, contract.secType, contract.exchange, contract.currency,
    contract.symbol, contract.localSymbol, contract.right, contract.lastTradeDateOrContractMonth, contract.tradingClass, contract.multiplier]
    .some(field => field != null && typeof field !== "string");
}

/** A ticker row's canonical listing key, including the venue evidence on the row. */
export function tickerListing(ticker: TickerRecord) {
  const { metadata } = ticker;
  const parsed = parsePublicTickerKey(metadata.ticker);
  const suffixed = tickerHasListingSuffix(parsed.symbol);
  const symbol = suffixed ? parsed.symbol.slice(0, parsed.symbol.lastIndexOf(".")) : parsed.symbol;
  const unresolved = (conflict: boolean) => ({ symbol, key: null, conflict });
  const rawExchange = portfolioExchange(metadata);
  if (rawExchange === null) return unresolved(true);
  const stored = canonicalExchange(rawExchange);
  const routed = stored === "SMART" || parsed.exchange === "SMART";
  let exchange = parsed.exchange || stored || listingSuffixExchange(parsed.symbol);

  // SMART is a route, not a venue. Multiple spellings of one primary are fine,
  // but no storage qualifier or suffix can override conflicting broker evidence.
  let primary = "";
  for (const contract of metadata.broker_contracts ?? []) {
    if (invalidListingContract(contract)) return unresolved(true);
    const venue = canonicalExchange(contract.primaryExchange);
    if (!venue) continue;
    if (primary && primary !== venue) return unresolved(true);
    primary = venue;
  }
  if (routed) exchange = primary;
  if ((primary && primary !== exchange)
    || (stored && stored !== "SMART" && stored !== exchange)
    || (parsed.exchange && parsed.exchange !== "SMART" && parsed.exchange !== exchange)) return unresolved(true);
  if (!exchange || !isKnownExchangeCode(exchange)) return unresolved(false);
  // Require positive suffix evidence even when the venue has no mapping (BJSE).
  // ABC.V on NYSE may be a share class. Keep it out of alias matching without
  // treating its class letter as contradictory venue evidence for ordinary adds.
  if (suffixed && !listingSuffixMatchesExchange(parsed.symbol, exchange)) {
    return unresolved(!usShareClassSpellings(parsed.symbol, exchange));
  }
  return { symbol, key: equityListingKey(symbol, exchange), conflict: false };
}

export function tickerListingKey(ticker: TickerRecord): string | null {
  return tickerListing(ticker).key;
}

function canJoinCollectionListing(ticker: TickerRecord): boolean {
  const metadata = ticker.metadata;
  // A shared root symbol and exchange cannot identify an option, future or bond.
  const instrumentKind = classifyInstrumentKind(metadata.assetCategory);
  return !((metadata.assetCategory?.trim() && instrumentKind !== "equity" && instrumentKind !== "fund")
    || (metadata.broker_contracts ?? []).some((brokerContract) => searchContractKey({
      brokerContract,
      type: metadata.assetCategory || "",
    })));
}

/** A listing key that may group saved equity or fund rows independent of their storage spelling. */
function collectionListingKey(ticker: TickerRecord): string | null {
  const key = tickerListingKey(ticker);
  return key && canJoinCollectionListing(ticker) ? key : null;
}

export function listingIdentity(ticker: TickerRecord): string | null {
  const key = collectionListingKey(ticker);
  const currency = resolveCurrencyUnit(ticker.metadata.currency).currency;
  return key && currency ? `${key}:${currency}` : null;
}
