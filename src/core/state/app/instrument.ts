import { hongKongWorkingCode, listingSuffixVenue } from "../../../sources/listing-symbols";
import counters from "../../../tickers/search/hk-counter-pairs.json";
import type { AppState } from "./types";
import { findPaneInstance, type PaneBinding } from "../../../types/config";
import type { Quote } from "../../../types/financials";
import type { BrokerContractRef, TickerListingRef } from "../../../types/instrument";
import type { TickerRecord } from "../../../types/ticker";
import { instrumentFromTicker, type InstrumentRef } from "../../../market-data/request-types";
import { heldOnListing, sameBrokerContract } from "../../../utils/instrument-identity";
import { isBrokerPortfolioId } from "../../../utils/broker-instances";
import { searchContractKey } from "../../../tickers/search/identity";
import { classifyInstrumentType } from "../../../tickers/instrument-kind";
import { canonicalExchange, exchangeCodeVenues, parsePublicTickerKey, publicTickerKey } from "../../../utils/exchanges";
import { resolveCollectionForPane, resolveTickerForPane } from "./layout";
import { displayExchange, portfolioDisplayTicker } from "../../../portfolio/display-ticker";

/** Minimal quote fields needed to reconcile a pane's bound listing identity. */
export type ListingQuoteIdentity = Partial<Pick<Quote, "instrumentType" | "currency" | "exchangeName" | "listingExchangeName">>;

function sameListingVenue(left: string | null | undefined, right: string | null | undefined): boolean {
  const leftVenue = canonicalExchange(left ?? undefined);
  const rightVenue = canonicalExchange(right ?? undefined);
  if (!leftVenue || !rightVenue || leftVenue === "SMART" || rightVenue === "SMART") return false;
  if (leftVenue === rightVenue) return true;
  const rightVenues = exchangeCodeVenues(right ?? undefined);
  return exchangeCodeVenues(left ?? undefined).some((venue) => rightVenues.includes(venue));
}

function quoteMatchesListing(exchange: string | null | undefined, quote?: ListingQuoteIdentity | null): boolean {
  if (!quote) return false;
  const listingVenue = canonicalExchange(exchange ?? undefined);
  const quoteVenue = canonicalExchange((quote.listingExchangeName || quote.exchangeName) ?? undefined);
  if (!listingVenue || listingVenue === "SMART" || !quoteVenue || quoteVenue === "SMART") return true;
  return sameListingVenue(listingVenue, quoteVenue);
}

function isSpecificNonEquityType(type: string | null | undefined): boolean {
  const kind = classifyInstrumentType(type);
  return kind !== null && kind !== "equity";
}

function resolveBoundAssetCategory(
  listingType: string | undefined,
  contractType: string | undefined,
  savedType: string | undefined,
  quoteType: string | undefined,
  sameSavedVenue: boolean,
): string | undefined {
  const savedTrimmed = sameSavedVenue ? savedType?.trim() : undefined;
  const baseType = listingType?.trim() || contractType?.trim() || savedTrimmed;
  const quoteTrimmed = quoteType?.trim();
  // A binding captured from a generic equity row (or broker STK) yields to a specific
  // non-equity kind once the listing's quote or refreshed same-venue record identifies it,
  // without downgrading a specific type or guessing a fund from a stock's name.
  if (!isSpecificNonEquityType(baseType)) {
    if (isSpecificNonEquityType(quoteTrimmed)) return quoteTrimmed;
    if (isSpecificNonEquityType(savedTrimmed)) return savedTrimmed;
  }
  return baseType || quoteTrimmed || savedTrimmed;
}

/**
 * Reconcile a pane's bound listing with its loaded quote or refreshed saved ticker so an older
 * generic EQUITY binding without currency stops overriding an ETF quote on the same venue.
 */
export function reconcileBoundListing(
  listing: TickerListingRef | undefined,
  ticker?: TickerRecord | null,
  quote?: ListingQuoteIdentity | null,
): TickerListingRef | undefined {
  if (!listing) return undefined;
  if (ticker) ticker = portfolioDisplayTicker(ticker);
  const sameSavedVenue = !!ticker && (!listing.exchange || sameListingVenue(listing.exchange, ticker.metadata.exchange));
  const matchedQuote = quoteMatchesListing(listing.exchange || ticker?.metadata.exchange, quote) ? quote : null;
  const nextType = resolveBoundAssetCategory(
    listing.type,
    undefined,
    ticker?.metadata.assetCategory,
    matchedQuote?.instrumentType,
    sameSavedVenue,
  ) ?? listing.type;
  const nextCurrency = listing.currency?.trim()
    || (sameSavedVenue ? ticker?.metadata.currency?.trim() : "")
    || matchedQuote?.currency?.trim()
    || undefined;
  if (nextType === listing.type && (nextCurrency ?? "") === (listing.currency?.trim() ?? "")) {
    return listing;
  }
  return {
    ...listing,
    type: nextType,
    ...(nextCurrency ? { currency: nextCurrency } : {}),
  };
}

type InstrumentState = Pick<AppState, "config" | "paneState" | "tickers">;

export function hasAmbiguousTickerContracts(ticker: TickerRecord | null | undefined): boolean {
  return new Set((ticker?.metadata.broker_contracts ?? []).map((brokerContract) => (
    searchContractKey({ brokerContract, type: ticker?.metadata.assetCategory || "" })
  )).filter(Boolean)).size > 1;
}

function fixedSelection(state: InstrumentState, paneId: string, seen = new Set<string>()): Extract<PaneBinding, { kind: "fixed" }> | undefined {
  if (seen.has(paneId)) return undefined;
  seen.add(paneId);
  const pane = findPaneInstance(state.config.layout, paneId);
  if (!pane) return undefined;
  const cursor = state.paneState[paneId]?.cursorSymbol;
  // A row cursor owns its own target, even in a pane with a fixed default.
  if (typeof cursor === "string" && cursor.trim()) return undefined;
  if (pane.binding?.kind === "fixed") return pane.binding;
  return pane.binding?.kind === "follow" ? fixedSelection(state, pane.binding.sourceInstanceId, seen) : undefined;
}

export function resolveListingForPane(state: InstrumentState, paneId: string): TickerListingRef | undefined {
  return fixedSelection(state, paneId)?.listing;
}

// Only these labels describe the same share class. Broader equity
// classifications also include ADRs and preferred shares.
function restoredListingType(value?: string): "stock" | "ETF" | undefined {
  const type = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (type === "ETF") return type;
  return /^(EQUITY|STK|STOCK|COMMON STOCK)$/.test(type) ? "stock" : undefined;
}

/** Only pane data reads can use the other spelling. Navigation, recents and
 * persisted bindings keep the exact symbol selected in the layout. */
export function resolvePaneTickerReadKey(state: InstrumentState, paneId: string): string | null {
  const key = resolveTickerForPane(state as AppState, paneId);
  if (!key || state.tickers.has(key)) return key;
  const fixed = fixedSelection(state, paneId);
  if (!fixed || fixed.symbol !== key || fixed.instrument) return key;

  return savedChinaListingKey(state.tickers, key, fixed.listing) ?? key;
}

/** Keep the requested key for a new listing. A conflicting saved alias must
 * not fall through to an open that would create a second, empty record. */
export function savedChinaListingKey(
  tickers: ReadonlyMap<string, TickerRecord>,
  key: string,
  listing?: TickerListingRef,
  quote?: Quote | null,
  verifiedEtf?: string,
): string | null {
  if (tickers.has(key)) return key;
  const { symbol, exchange } = parsePublicTickerKey(key);
  const mainland = (exchange === "SSE" || exchange === "SZSE") && /^\d{6}$/.test(symbol);
  const hongKong = exchange === "HKEX" && /^\d{4,5}$/.test(symbol);
  if (!mainland && !hongKong) return key;
  const display = `${symbol}:${exchange}`;
  const mic = publicTickerKey(symbol, exchange);
  if (key !== display && key !== mic) return key;
  const alternate = key === display ? mic : display;
  const row = tickers.get(alternate);
  if (!row) return key;
  if (row.metadata.ticker !== alternate || canonicalExchange(displayExchange(row)) !== exchange) return null;

  const meta = row.metadata;
  if (meta.broker_contracts?.length || meta.positions.some(position =>
    position.broker !== "manual" || position.brokerAccountId || position.brokerInstanceId
    || position.brokerContractId != null || position.brokerContractIdentity || isBrokerPortfolioId(position.portfolio)
  )) return null;
  if (listing?.exchange && canonicalExchange(listing.exchange) !== exchange) return null;
  if (listing?.currency && listing.currency !== meta.currency) return null;
  const type = restoredListingType(meta.assetCategory);
  if (!type || (listing?.type && restoredListingType(listing.type) !== type)) return null;

  const code = hongKong ? hongKongWorkingCode(symbol) : symbol;
  if (!code) return null;
  if (quote) {
    const reported = parsePublicTickerKey(quote.symbol);
    const suffix = listingSuffixVenue(reported.symbol);
    const quoted = suffix?.symbol ?? reported.symbol;
    if ((hongKong ? hongKongWorkingCode(quoted) : quoted) !== code) return null;
    const venues = [reported.exchange, suffix?.exchange, quote.listingExchangeName || quote.exchangeName];
    if (venues.some(venue => venue && canonicalExchange(venue) !== exchange)) return null;
    if (quote.currency && quote.currency !== meta.currency) return null;
    const genericEtf = type === "ETF" && quote.instrumentType === "EQUITY" && verifiedEtf === `${code}:${exchange}`;
    if (quote.instrumentType && !genericEtf && restoredListingType(quote.instrumentType) !== type) return null;
  }

  if (mainland) return meta.currency === "CNY" ? alternate : null;
  const pair = counters.pairs.find(([hkd, rmb]) => hkd === code || rmb === code);
  if (pair && meta.isin && meta.isin !== pair[2]) return null;
  const currency = pair?.[1] === code ? "CNY" : "HKD";
  return meta.currency === currency ? alternate : null;
}

/** Resolve the same instrument for a pane, its followers and restored caches. */
export function resolveInstrumentForPane(state: InstrumentState, paneId: string): InstrumentRef | null {
  const symbol = resolvePaneTickerReadKey(state, paneId);
  if (!symbol) return null;
  const ticker = state.tickers.get(symbol);
  const selection = fixedSelection(state, paneId);
  const instrument = selection?.instrument;
  if (instrument === null) return { symbol, exchange: selection?.listing?.exchange || displayExchange(ticker), instrument: null };
  if (instrument) return {
    symbol,
    exchange: selection?.listing?.exchange || instrument.exchange || displayExchange(ticker),
    brokerId: instrument.brokerId,
    brokerInstanceId: instrument.brokerInstanceId,
    instrument,
  };
  const collectionId = resolveCollectionForPane(state as AppState, paneId);
  const portfolioId = collectionId && (
    isBrokerPortfolioId(collectionId) || state.config.portfolios.some((portfolio) => portfolio.id === collectionId)
    || ticker?.metadata.positions.some((position) => position.portfolio === collectionId)
  ) ? collectionId : undefined;
  if (!portfolioId && hasAmbiguousTickerContracts(ticker)) return null;
  return instrumentFromTicker(ticker, symbol, { portfolioId });
}

/** The listing a contract trades on. */
function contractListingExchange(ticker: TickerRecord, instrument: BrokerContractRef): string {
  const routed = (exchange?: string) => canonicalExchange(exchange) === "SMART";
  if (instrument.exchange === undefined) return ticker.metadata.exchange;
  if (!routed(instrument.exchange)) return instrument.exchange;
  if (instrument.primaryExchange && !routed(instrument.primaryExchange)) return instrument.primaryExchange;
  const sameCurrency = !instrument.currency || !ticker.metadata.currency || instrument.currency === ticker.metadata.currency;
  return sameCurrency && !routed(ticker.metadata.exchange) ? ticker.metadata.exchange : "";
}

/** A view of one contract, without changing the shared saved ticker record. */
export function tickerForInstrument(
  ticker: TickerRecord | null,
  instrument: BrokerContractRef | null | undefined,
  listing?: TickerListingRef,
  quote?: ListingQuoteIdentity | null,
): TickerRecord | null {
  if (!ticker || instrument === undefined) return null;
  ticker = portfolioDisplayTicker(ticker);
  const exchange = listing?.exchange ?? (instrument ? contractListingExchange(ticker, instrument) : ticker.metadata.exchange);
  const knownExchange = canonicalExchange(exchange);
  const venueUnknown = !knownExchange || knownExchange === "SMART";
  const sameSavedVenue = (!listing?.exchange && (!instrument || venueUnknown))
    || (!!knownExchange && sameListingVenue(knownExchange, ticker.metadata.exchange));
  const matchedQuote = quoteMatchesListing(exchange, quote) ? quote : null;
  const currency = listing?.currency?.trim()
    || instrument?.currency?.trim()
    || (sameSavedVenue ? ticker.metadata.currency?.trim() : "")
    || matchedQuote?.currency?.trim()
    || "";
  const assetCategory = resolveBoundAssetCategory(
    listing?.type,
    instrument?.secType,
    ticker.metadata.assetCategory,
    matchedQuote?.instrumentType,
    sameSavedVenue,
  ) ?? (!listing ? ticker.metadata.assetCategory : undefined);
  if (!instrument && !listing && !ticker.metadata.broker_contracts?.length) {
    if (currency === ticker.metadata.currency && assetCategory === ticker.metadata.assetCategory) return ticker;
    return { ...ticker, metadata: { ...ticker.metadata, currency, assetCategory } };
  }
  // A position is this contract's however the broker routed it: SPY held through SMART is the ARCX listing's.
  const positions = ticker.metadata.positions.filter((position) => {
    const selected = instrumentFromTicker({ ...ticker, metadata: { ...ticker.metadata, positions: [position] } }, null, { portfolioId: position.portfolio });
    const held = selected?.instrument;
    if (!selected) return false;
    if (!held) return !instrument;
    // A pane opened on a listing from search has no broker contract; a share held there is still its.
    if (!instrument) return !!listing && heldOnListing(held, listing);
    return held.brokerId === instrument.brokerId && (held.brokerInstanceId ?? "") === (instrument.brokerInstanceId ?? "") && sameBrokerContract(held, instrument);
  });
  return { ...ticker, metadata: {
    ...ticker.metadata,
    name: listing?.name ?? ticker.metadata.name,
    exchange,
    currency,
    assetCategory,
    broker_contracts: instrument ? [instrument] : [],
    positions,
  } };
}
