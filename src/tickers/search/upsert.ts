import type { InstrumentSearchResult } from "../../types/instrument";
import type { TickerRecord, TickerMetadata } from "../../types/ticker";
import type { AppTickerRepositoryPort } from "../../core/app-service-ports";
import {
  classifyInstrumentKind,
} from "./ranking";
import {
  getSearchResultSymbol,
  shouldReplaceTickerName,
} from "./result";
import { canonicalExchange, parsePublicTickerKey, publicTickerKey, usShareClassSpellings } from "../../utils/exchanges";
import { savedListingKey, savedListingSpellings } from "../saved-listing";
import { scopedBrokerContractIdentityKey } from "../../utils/instrument-identity";
import { listingSuffixVenue } from "../../sources/listing-symbols";
import { coinPairQuoteCurrency, exchangeLineCoinListing, isCoinRowType } from "../../utils/crypto-pair";
import { portfolioExchange } from "../../portfolio/display-ticker";
import { loadTickerRows } from "../../data/ticker-writes";

/**
 * The key a result is saved under when its symbol is already saved for another listing (`SAP:XETR`
 * beside a saved SAP on NYSE), or null when the symbol's own key serves.
 */
export function otherListingTickerKey(
  result: InstrumentSearchResult,
  symbol: string,
  saved: TickerRecord | null | undefined,
): string | null {
  if (!saved) return null;
  const selectedExchange = canonicalExchange(
    result.exchange === "SMART" ? result.primaryExchange : result.exchange || result.primaryExchange,
  );
  if (!selectedExchange) return null;
  const rawSavedExchange = portfolioExchange(saved.metadata);
  if (rawSavedExchange === null) {
    const qualified = publicTickerKey(parsePublicTickerKey(symbol).symbol, selectedExchange);
    return qualified !== saved.metadata.ticker ? qualified : null;
  }
  const savedExchange = canonicalExchange(rawSavedExchange);
  if (!savedExchange || selectedExchange === savedExchange) return null;
  return publicTickerKey(parsePublicTickerKey(symbol).symbol, selectedExchange);
}

const upsertQueues = new WeakMap<AppTickerRepositoryPort, Map<string, Promise<void>>>();

/** Serializes concurrent upserts competing on the same normalized symbol key in one store. */
function serializeUpsertForKey<T>(
  repo: AppTickerRepositoryPort,
  key: string,
  run: () => Promise<T>,
): Promise<T> {
  let byKey = upsertQueues.get(repo);
  if (!byKey) {
    byKey = new Map();
    upsertQueues.set(repo, byKey);
  }
  const previous = byKey.get(key);
  const result = previous ? previous.then(run, run) : run();
  const tail = result.then(
    () => { if (byKey.get(key) === tail) byKey.delete(key); },
    () => { if (byKey.get(key) === tail) byKey.delete(key); },
  );
  byKey.set(key, tail);
  return result;
}

export function upsertTickerFromSearchResult(
  tickerRepository: AppTickerRepositoryPort,
  result: InstrumentSearchResult,
  options: { tickerSymbol?: string } = {},
): Promise<{ ticker: TickerRecord; created: boolean }> {
  // A crypto exchange's line of a coin pair (BTC/GBP on COINBASE PRO), which no source quotes, is saved as the
  // crypto venue's listing of the pair (BTC-GBP on CCC), in the currency the pair is quoted in.
  const coin = result.brokerContract ? null
    : exchangeLineCoinListing(getSearchResultSymbol(result), listingVenue(result), { coinRow: isCoinRowType(result.type) });
  if (coin) {
    result = { ...result, symbol: coin.symbol, exchange: coin.exchange, primaryExchange: undefined, currency: coin.currency };
    if (options.tickerSymbol) options = { ...options, tickerSymbol: publicTickerKey(coin.symbol, coin.exchange) };
  } else if (!result.currency && !result.brokerContract && canonicalExchange(listingVenue(result)) === "CCC") {
    // The venue's own row of a pair (BTC-GBP) often comes without its currency, which the pair names.
    const currency = coinPairQuoteCurrency(getSearchResultSymbol(result));
    if (currency) result = { ...result, currency };
  }
  let symbol = options.tickerSymbol ?? getSearchResultSymbol(result);
  // A vendor's suffixed symbol (GARAN.IS) is saved as the listing it is (GARAN on BIST), under the key
  // GARAN:BIST is saved under, so one listing is one row. A key the caller names is kept as given.
  const venue = options.tickerSymbol || result.brokerContract ? null : listingSuffixVenue(symbol, listingVenue(result));
  if (venue) {
    symbol = venue.symbol;
    // A venue code the exchange table does not know (IST) is the one the suffix names.
    const exchange = canonicalExchange(listingVenue(result)) === venue.exchange ? result.exchange : venue.exchange;
    result = { ...result, symbol: venue.symbol, exchange };
  }
  // BRK.B and BRK-B are one US share class: the row saved under either spelling, else a new one under the dotted.
  const spellings = options.tickerSymbol || result.brokerContract ? null : usShareClassSpellings(symbol, listingVenue(result));
  const lockKey = (spellings?.[0] ?? parsePublicTickerKey(symbol).symbol).trim().toUpperCase();
  return serializeUpsertForKey(
    tickerRepository,
    lockKey,
    () => upsertTickerFromSearchResultInner(tickerRepository, result, symbol, spellings, options),
  );
}

async function upsertTickerFromSearchResultInner(
  tickerRepository: AppTickerRepositoryPort,
  result: InstrumentSearchResult,
  symbol: string,
  spellings: readonly string[] | null,
  options: { tickerSymbol?: string },
): Promise<{ ticker: TickerRecord; created: boolean }> {
  if (spellings) {
    const saved = await firstSavedSpelling(tickerRepository, spellings);
    symbol = saved ?? spellings[0]!;
    result = { ...result, symbol };
  }
  let ticker = await tickerRepository.loadTicker(symbol);
  const otherListingKey = otherListingTickerKey(result, symbol, ticker);
  if (otherListingKey) {
    symbol = otherListingKey;
    ticker = await tickerRepository.loadTicker(symbol);
  }
  if (!ticker && !result.brokerContract) {
    // Saved under another spelling of its key (600519:SSE for a search row of 600519): that row, its blanks filled.
    const saved = await savedListing(tickerRepository, result, symbol);
    if (saved) {
      if (fillBlankMetadata(saved.metadata, result)) await tickerRepository.saveTicker(saved);
      return { ticker: saved, created: false };
    }
  }
  if (!ticker && !otherListingKey && !options.tickerSymbol) {
    // The listing's row saved under its venue's key while the bare key was free (a merged GARAN.IS, as GARAN:BIST).
    const keyed = await venueKeyedRow(tickerRepository, result, symbol);
    if (keyed) {
      symbol = keyed.metadata.ticker;
      ticker = keyed;
    }
  }
  const created = !ticker;

  if (!ticker) {
    const metadata: TickerMetadata = {
      ticker: symbol,
      exchange: result.exchange,
      // Unknown stays unknown (empty): a guessed USD outranked the portfolio's and base currency, and valued a Helsinki holding as dollars.
      currency: result.currency || result.brokerContract?.currency || "",
      name: result.name || symbol,
      assetCategory: result.brokerContract?.secType || result.type || undefined,
      broker_contracts: result.brokerContract ? [result.brokerContract] : [],
      portfolios: [],
      watchlists: [],
      positions: [],
      custom: {},
      tags: [],
    };
    ticker = await tickerRepository.createTicker(metadata);
  } else if (portfolioExchange(ticker.metadata) !== null) {
    const changed = mergeTickerMetadataFromSearchResult(ticker.metadata, result);
    const existingContracts = ticker.metadata.broker_contracts ?? [];
    if (result.brokerContract) {
      const nextContracts = [...existingContracts];
      const hasContract = nextContracts.some((contract) =>
        scopedBrokerContractIdentityKey(contract) === scopedBrokerContractIdentityKey(result.brokerContract!)
      );
      if (!hasContract) {
        nextContracts.push(result.brokerContract);
        ticker.metadata.broker_contracts = nextContracts;
      }
    }
    if (changed || ticker.metadata.broker_contracts !== existingContracts) {
      await tickerRepository.saveTicker(ticker);
    }
  }

  return { ticker, created };
}

/** The row saved under the result's venue key (GARAN:BIST) for a symbol the bare key does not hold, on that venue; null otherwise. */
async function venueKeyedRow(tickerRepository: AppTickerRepositoryPort, result: InstrumentSearchResult, symbol: string): Promise<TickerRecord | null> {
  const exchange = canonicalExchange(listingVenue(result));
  if (!exchange || parsePublicTickerKey(symbol).exchange) return null;
  const row = await tickerRepository.loadTicker(publicTickerKey(symbol, exchange));
  const rowExchange = row ? portfolioExchange(row.metadata) : null;
  return row && rowExchange !== null && canonicalExchange(rowExchange) === exchange ? row : null;
}

/** The row saved for the result's listing under another spelling of `symbol` (`savedListingKey`), or null. */
async function savedListing(tickerRepository: AppTickerRepositoryPort, result: InstrumentSearchResult, symbol: string): Promise<TickerRecord | null> {
  const exchange = parsePublicTickerKey(symbol).exchange ?? listingVenue(result) ?? "";
  const rows = await loadTickerRows(tickerRepository, savedListingSpellings(symbol, exchange));
  const saved = new Map(rows.map((row) => [row.metadata.ticker, row]));
  return saved.get(savedListingKey(saved, symbol, { name: result.name, exchange, currency: result.currency, type: result.type })) ?? null;
}

/** The first of a share class's spellings a row is saved under, or null. */
async function firstSavedSpelling(tickerRepository: AppTickerRepositoryPort, spellings: readonly string[]): Promise<string | null> {
  for (const spelling of spellings) {
    if (await tickerRepository.loadTicker(spelling)) return spelling;
  }
  return null;
}

function listingVenue(result: InstrumentSearchResult): string | undefined {
  return result.exchange === "SMART" ? result.primaryExchange : result.exchange || result.primaryExchange;
}

/** Fills what a saved row left empty from a result for its listing, and replaces nothing. Whether it filled anything. */
function fillBlankMetadata(metadata: TickerMetadata, result: InstrumentSearchResult): boolean {
  const known = { name: result.name, exchange: result.exchange, currency: result.currency, assetCategory: result.type };
  let changed = false;
  for (const field of ["name", "exchange", "currency", "assetCategory"] as const) {
    const value = known[field]?.trim();
    if (!value || metadata[field]?.trim()) continue;
    metadata[field] = value;
    changed = true;
  }
  return changed;
}

function mergeTickerMetadataFromSearchResult(metadata: TickerMetadata, result: InstrumentSearchResult): boolean {
  const currentExchange = portfolioExchange(metadata);
  if (currentExchange === null) return false;
  let changed = false;
  const nextName = result.name?.trim();
  const nextExchange = result.exchange?.trim();
  const nextCurrency = (result.currency || result.brokerContract?.currency || "").trim();
  const nextAssetCategory = (result.brokerContract?.secType || result.type || "").trim();

  if (nextName && shouldReplaceTickerName(metadata.name, metadata.ticker, nextName)) {
    metadata.name = nextName;
    changed = true;
  }
  if (nextExchange && !currentExchange) {
    metadata.exchange = nextExchange;
    changed = true;
  } else if (
    nextExchange
    && currentExchange
    && canonicalExchange(nextExchange) !== canonicalExchange(currentExchange)
  ) {
    metadata.exchange = nextExchange;
    if (nextName) metadata.name = nextName;
    if (nextCurrency) metadata.currency = nextCurrency;
    changed = true;
  }
  if (nextCurrency && !metadata.currency) {
    metadata.currency = nextCurrency;
    changed = true;
  }
  if (nextAssetCategory && shouldReplaceAssetCategory(metadata.assetCategory, nextAssetCategory)) {
    metadata.assetCategory = nextAssetCategory;
    changed = true;
  }

  return changed;
}

function shouldReplaceAssetCategory(currentCategory: string | undefined, nextCategory: string): boolean {
  if (!currentCategory?.trim()) return true;
  const currentClass = classifyInstrumentKind(currentCategory);
  const nextClass = classifyInstrumentKind(nextCategory);
  return currentClass === "equity" && nextClass !== "equity";
}
