import { classifyInstrumentType } from "./instrument-kind";
import { portfolioExchange } from "../portfolio/display-ticker";
import { logFailure } from "../utils/log-failure";
import type { AppTickerRepositoryPort } from "../core/app-service-ports";
import type { SearchRequestContext, DataProvider } from "../types/data-provider";
import type { Quote } from "../types/financials";
import type { TickerRecord } from "../types/ticker";
import {
  AmbiguousTickerError,
  listingExchange,
  normalizeTickerInput,
  findExactTickerSearchMatch,
  resolveTickerSearch,
  upsertTickerFromSearchResult,
} from "./search";
import { tickerSelectionFromSearchResult } from "./selection";
import { conflictsWithCounter, equityListingKey } from "./search/mainland-names";
import { searchContractKey } from "./search/identity";
import { normalizeTickerSymbol } from "./search/ranking";
import type { TickerOpenTarget } from "./search/types";
import {
  canonicalExchange,
  isSharedExchangeCode,
  isUsListingExchange,
  parsePublicTickerKey,
  publicTickerKey,
  typedExchangeCode,
} from "../utils/exchanges";
import { getListingSymbol, tickerHasListingSuffix } from "../sources/listing-symbols";
import { settleTypedListingKey } from "./listing-venues";
import { savedListingKey, savedListingRow, savedListingSpellings } from "./saved-listing";
import { loadTickerRows } from "../data/ticker-writes";
import { isProviderBusy, type ProviderBusyError } from "../sources/provider-errors";

export type { TickerOpenTarget } from "./search/types";

/** What an open that found nothing says: neither the key's own quote nor the listing search found the listing. */
export function tickerOpenFailureMessage(symbol: string): string {
  return `Could not open ${symbol}: no quote or listing found.`;
}

/** A directory listing chosen for a read-only command. Conflicting evidence must never create a row. */
export interface ExpectedListing {
  key: string;
  currency: string;
  /** Nickname suggestions need a matching stock, including on the HKD counter. */
  requireStock?: boolean;
  /** A price pane must keep the stock, fund or index the row names. */
  type?: string;
  /** Whether the text that named it still asks for it. */
  isCurrent: () => boolean;
}

export async function resolveTickerOpenTarget({
  query,
  tickers,
  dataProvider,
  tickerRepository,
  searchContext,
  expectedListing,
  publicOnly = false,
  exchange,
}: {
  query: string;
  tickers: ReadonlyMap<string, TickerRecord>;
  dataProvider: DataProvider;
  tickerRepository: AppTickerRepositoryPort;
  searchContext?: SearchRequestContext;
  expectedListing?: ExpectedListing;
  publicOnly?: boolean;
  /**
   * The venue of the listing the caller shows under `query` (a list row's, a
   * holding's, a badge's): its saved row opens as it is (`savedListingRow`).
   */
  exchange?: string;
}): Promise<TickerOpenTarget | null> {
  const typed = normalizeTickerInput(null, query);
  if (!typed) return null;
  // What a row shows is what it opens: a bare key saved for a listing abroad (AAA on ASX) is that
  // listing, never the US one the same bare symbol typed in the command bar means.
  const shown = exchange !== undefined ? savedListingRow(query, exchange, tickers) : null;
  if (shown && publicOnly && !expectedListing) return { symbol: shown.metadata.ticker, ticker: shown, created: false };
  const own = shown?.metadata.ticker ?? typed;
  // A code that names several venues (7203:TSE, from a link, a chat message or
  // the command bar) opens the one its symbol trades on, under that listing's
  // own key (7203:JPX), as every command reads it. A symbol on several of them
  // is a choice; one nothing could read is left to search. A row saved under
  // the key itself is what it opens.
  const symbol = tickers.has(own) ? own : (await settleTypedListingKey(own, {
    store: { loadTicker: (key) => tickerRepository.loadTicker(key), loadAllTickers: async () => [...tickers.values()] },
    dataProvider,
  })).toUpperCase();
  // The listing saved under another spelling of its key (600519:SSE for 600519:XSHG, VOD on LSE for VOD:LSE)
  // opens that row, with its holdings, and adds none.
  const saved = tickers.has(symbol) || isSharedExchangeCode(typedExchangeCode(symbol)) ? undefined
    : tickers.get(savedListingKey(tickers, symbol));
  const requested = parsePublicTickerKey(symbol);
  if (saved) {
    if (expectedListing && (!isExpectedRow(saved) || (expectedListing.type && !await mayStoreExpected()))) return null;
    return { symbol: saved.metadata.ticker, ticker: saved, created: false };
  }
  const preserveListingKey = (!!requested.exchange && !isSharedExchangeCode(typedExchangeCode(symbol))) || tickerHasListingSuffix(symbol);

  let resolved: Awaited<ReturnType<typeof resolveTickerSearch>> | null = null;
  // Search too busy to answer: a quote may still vouch for the listing, else the open says search was busy.
  let busy: ProviderBusyError | null = null;
  try {
    resolved = publicOnly ? null : await resolveTickerSearch({
      query: symbol,
      activeTicker: null,
      tickers,
      dataProvider,
      searchContext,
      savedRow: !!shown && symbol === shown.metadata.ticker.toUpperCase(),
      allowPeerUsListingVenues: true,
    });
  } catch (error) {
    if (error instanceof AmbiguousTickerError) throw error;
    if (isProviderBusy(error)) busy = error;
    resolved = null;
  }

  if (expectedListing && !expectedListing.isCurrent()) return null;
  if (resolved?.kind === "local") {
    const savedExchange = portfolioExchange(resolved.ticker.metadata);
    const sameVenue = savedExchange !== null && (!requested.exchange || !savedExchange
      || canonicalExchange(savedExchange) === requested.exchange);
    if (expectedListing && !(isExpectedRow(resolved.ticker) && await mayStoreExpected())) return null;
    if (preserveListingKey && sameVenue && resolved.symbol !== symbol) {
      const metadata = resolved.ticker.metadata;
      const { ticker, created } = await upsertTickerFromSearchResult(tickerRepository, {
        providerId: dataProvider.id,
        symbol: resolved.symbol,
        exchange: metadata.exchange,
        currency: expectedListing?.currency ?? metadata.currency,
        name: metadata.name,
        type: metadata.assetCategory || "",
        brokerContract: metadata.broker_contracts?.[0],
      }, { tickerSymbol: symbol });
      return { symbol: ticker.metadata.ticker, ticker, created };
    }
    return { symbol: resolved.symbol, ticker: resolved.ticker, created: false };
  }

  if (resolved?.kind === "provider") {
    // Search validates the listing, but its provider symbol may omit the venue.
    // Keep the explicit key that an incoming layout and its followers reference,
    // except when the requested prefix was a company name rather than a symbol
    // (e.g. "中国银行:HKEX" resolves to 3988:XHKG, not a ticker named "中国银行:XHKG")
    // or when a US query matched a peer US listing exchange (e.g. "SPY:NYSE" -> "SPY" on ARCA).
    const resolvedVenue = listingExchange(resolved.result) || requested.exchange;
    const sameVenue = !requested.exchange || !resolvedVenue || canonicalExchange(resolvedVenue) === requested.exchange;
    if (expectedListing) {
      const { symbol: listed, currency, brokerContract } = resolved.result;
      if (!sameVenue || equityListingKey(listed, resolvedVenue) !== expectedListing.key
        || (expectedListing.type && (!listingExchange(resolved.result) || searchContractKey(resolved.result)))
        || ![currency, brokerContract?.currency].every((value) => matchesExpected(value, resolved.result.type))
        || (brokerContract?.primaryExchange && canonicalExchange(brokerContract.primaryExchange) !== requested.exchange)
        || !await mayStoreExpected()) return null;
      if (expectedListing.type && !currency) {
        let verifiedQuote: Quote | null = null;
        try {
          verifiedQuote = await dataProvider.getQuote(symbol, "", publicOnly ? { instrument: null } : undefined);
        } catch (error) {
          logFailure("tickers-open-target", "Could not verify ticker target currency")(error);
        }
        const verifiedExchange = verifiedQuote ? verifiedQuote.listingExchangeName ?? verifiedQuote.exchangeName : undefined;
        if (!verifiedQuote || !verifiedQuote.currency
          || !matchesExpected(verifiedQuote.currency, verifiedQuote.instrumentType)
          || canonicalExchange(verifiedExchange ?? "") !== requested.exchange
          || equityListingKey(verifiedQuote.symbol, verifiedExchange) !== expectedListing.key
          || !await mayStoreExpected()) return null;
      }
      resolved.result = { ...resolved.result, currency: expectedListing.currency };
    }
    const preserveAsTyped = preserveListingKey
      && sameVenue
      && (/^[A-Z0-9^][A-Z0-9.\-/=]*$/.test(requested.symbol) || tickerHasListingSuffix(symbol));
    const tickerSymbol = preserveAsTyped
      ? symbol
      : preserveListingKey && !isUsListingExchange(resolvedVenue)
        ? publicTickerKey(resolved.result.symbol, resolvedVenue)
        : undefined;
    const { ticker, created } = await upsertTickerFromSearchResult(tickerRepository, resolved.result, {
      tickerSymbol,
    });
    return { symbol: ticker.metadata.ticker, ticker, created, ...tickerSelectionFromSearchResult(resolved.result) };
  }

  let quote: Quote | null = null;
  try {
    quote = await dataProvider.getQuote(symbol, "", publicOnly ? { instrument: null } : undefined);
  } catch (error) {
    logFailure("tickers-open-target", "Could not load ticker target quote")(error);
  }
  const quoteExchange = quote ? quote.listingExchangeName ?? quote.exchangeName : undefined;
  if (expectedListing && quote && (!matchesExpected(quote.currency, quote.instrumentType)
    || (expectedListing.type && (!quote.currency || canonicalExchange(quoteExchange ?? "") !== requested.exchange))
    || equityListingKey(quote.symbol, quoteExchange) !== expectedListing.key)) return null;
  // A public open (a board row, a link) skips search for its quote. When the
  // quote cannot vouch for the listing, because no source prices it right now
  // or the one that answers prices another venue, search still lists it as
  // the command bar reads it, and the pane shows the quote's own state.
  if (!quote || (preserveListingKey && !quoteNamesListing(quote))) {
    if (busy) throw busy;
    // Only the quote vouches for an expected listing here: this search does not check which one it found.
    return publicOnly && !expectedListing ? openListedPublicTarget() : null;
  }

  try {
    const sameQuoteVenue = !requested.exchange || !quoteExchange || canonicalExchange(quoteExchange) === requested.exchange;
    const quoteSymbol = preserveListingKey && sameQuoteVenue ? symbol : normalizeTickerSymbol(quote.symbol || symbol);
    const quoteVenue = sameQuoteVenue ? (requested.exchange ?? quoteExchange ?? "") : (quoteExchange ?? requested.exchange ?? "");
    const selection = publicOnly ? tickerSelectionFromSearchResult({ providerId: dataProvider.id, symbol: quoteSymbol,
      name: quote.name || quoteSymbol, exchange: quoteVenue, currency: quote.currency, type: quote.instrumentType || "" }) : {};
    const existing = await tickerRepository.loadTicker(quoteSymbol);
    if (expectedListing && !await mayStoreExpected()) return null;
    if (existing) {
      return { symbol: existing.metadata.ticker, ticker: existing, created: false, ...selection };
    }

    const ticker = await tickerRepository.createTicker({
      ticker: quoteSymbol,
      exchange: quoteVenue,
      currency: expectedListing?.currency ?? (quote.currency || ""),
      name: quote.name || quoteSymbol,
      assetCategory: expectedListing?.type || undefined,
      portfolios: [],
      watchlists: [],
      positions: [],
      custom: {},
      tags: [],
    });

    return { symbol: ticker.metadata.ticker, ticker, created: true, ...selection };
  } catch (error) {
    logFailure("tickers-open-target", "Could not persist ticker target")(error);
    return null;
  }

  /** A missing currency or type says nothing against the directory's listing. Brokers file CNY lines under CNH. */
  function matchesExpected(currency?: string, type?: string, savedRow = false): boolean {
    const expected = expectedListing?.currency;
    if (expected === "CNY" ? conflictsWithCounter(currency) : currency && currency !== expected) return false;
    const kind = classifyInstrumentType(type);
    if (expectedListing?.type) {
      if (!type && savedRow) return true;
      return type?.toUpperCase() === expectedListing.type.toUpperCase()
        || (kind === "equity" && classifyInstrumentType(expectedListing.type) === "equity");
    }
    return !expectedListing?.requireStock || kind === null || kind === "equity";
  }

  /** A row with no venue saved says nothing against the key, a malformed one does. */
  function isExpectedRow({ metadata }: TickerRecord): boolean {
    const venue = portfolioExchange(metadata);
    if (!expectedListing?.isCurrent() || venue === null
      || equityListingKey(metadata.ticker, venue || requested.exchange) !== expectedListing.key) return false;
    if ((expectedListing.requireStock || expectedListing.type) && venue && canonicalExchange(venue) !== requested.exchange) return false;
    if (expectedListing.type && metadata.broker_contracts?.some(brokerContract =>
      searchContractKey({ brokerContract, type: metadata.assetCategory ?? "" })
      || (brokerContract.primaryExchange && canonicalExchange(brokerContract.primaryExchange) !== requested.exchange))) return false;
    return [metadata.currency, ...(metadata.broker_contracts ?? []).map((contract) => contract.currency)]
      .every((currency) => matchesExpected(currency, metadata.assetCategory, true));
  }

  /** The last check before a write. The store can hold a row the app has not read yet, saved in another window. */
  async function mayStoreExpected(): Promise<boolean> {
    const rows = await loadTickerRows(tickerRepository, savedListingSpellings(symbol));
    return !!expectedListing?.isCurrent() && rows.every(isExpectedRow);
  }

  /** Whether the quote answered for the listing the key names, not the same symbol on another venue. */
  function quoteNamesListing(answer: Quote): boolean {
    try {
      if (quoteExchange) {
        const baseSymbol = requested.exchange ? requested.symbol : symbol.slice(0, symbol.lastIndexOf("."));
        if (!findExactTickerSearchMatch([{ label: baseSymbol, right: quoteExchange }], symbol)) return false;
      }
      const listingAlias = requested.exchange ? getListingSymbol(requested.symbol, requested.exchange) : symbol;
      const explicitAliasMatches = tickerHasListingSuffix(listingAlias) && normalizeTickerSymbol(answer.symbol) === listingAlias;
      return explicitAliasMatches || !!findExactTickerSearchMatch([{ label: answer.symbol, right: quoteExchange }], symbol);
    } catch (error) {
      logFailure("tickers-open-target", "Could not verify quote listing")(error);
      return false;
    }
  }

  async function openListedPublicTarget(): Promise<TickerOpenTarget | null> {
    try {
      // Public listings only: no saved ticker or broker contract stands in for the key.
      const listed = await resolveTickerSearch({
        query: symbol,
        activeTicker: null,
        tickers: new Map(),
        dataProvider,
        searchContext: { ...searchContext, preferBroker: false },
        allowPeerUsListingVenues: true,
      });
      if (listed?.kind !== "provider" || listed.result.brokerContract) return null;
      const resolvedVenue = listingExchange(listed.result) || requested.exchange;
      const sameVenue = !requested.exchange || !resolvedVenue || canonicalExchange(resolvedVenue) === requested.exchange;
      const tickerSymbol = preserveListingKey && sameVenue
        ? symbol
        : preserveListingKey && !isUsListingExchange(resolvedVenue)
          ? publicTickerKey(listed.result.symbol, resolvedVenue)
          : undefined;
      const { ticker, created } = await upsertTickerFromSearchResult(tickerRepository, listed.result, {
        tickerSymbol,
      });
      return { symbol: ticker.metadata.ticker, ticker, created, ...tickerSelectionFromSearchResult(listed.result) };
    } catch (error) {
      if (error instanceof AmbiguousTickerError || isProviderBusy(error)) throw error;
      return null;
    }
  }
}
