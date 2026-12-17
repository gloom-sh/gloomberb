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
import { scopedBrokerContractIdentityKey } from "../../utils/instrument-identity";
import { hongKongWorkingCode, listingSuffixVenue } from "../../sources/listing-symbols";
import { coinPairQuoteCurrency, exchangeLineCoinListing, isCoinRowType } from "../../utils/crypto-pair";

/**
 * The key a result is saved under when its symbol is already saved for another listing (`SAP:XETR`
 * beside a saved SAP on NYSE), or null when the symbol's own key serves.
 */
export function otherListingTickerKey(
  result: InstrumentSearchResult,
  symbol: string,
  saved: TickerRecord | null | undefined,
): string | null {
  const selectedExchange = canonicalExchange(
    result.exchange === "SMART" ? result.primaryExchange : result.exchange || result.primaryExchange,
  );
  const savedExchange = canonicalExchange(saved?.metadata.exchange);
  if (!saved || !selectedExchange || !savedExchange || selectedExchange === savedExchange) return null;
  return publicTickerKey(parsePublicTickerKey(symbol).symbol, selectedExchange);
}

export async function upsertTickerFromSearchResult(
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
  if (spellings) {
    const saved = await firstSavedSpelling(tickerRepository, spellings);
    symbol = saved ?? spellings[0]!;
    result = { ...result, symbol };
  }
  // HKEX uses both four- and five-digit renderings of the same counter.
  // Keep the key that owns the lots, including a previously migrated venue key.
  if (!options.tickerSymbol && (!result.brokerContract || result.brokerContract.secType === "STK")
    && canonicalExchange(listingVenue(result)) === "HKEX") {
    const saved = await savedHongKongCounter(tickerRepository, symbol, result);
    if (saved) {
      symbol = saved;
      result = { ...result, exchange: "HKEX" };
    }
  }
  let ticker = await tickerRepository.loadTicker(symbol);
  const otherListingKey = otherListingTickerKey(result, symbol, ticker);
  if (otherListingKey) {
    symbol = otherListingKey;
    ticker = await tickerRepository.loadTicker(symbol);
  } else if (!ticker && !options.tickerSymbol) {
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
  } else {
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
  return row && canonicalExchange(row.metadata.exchange) === exchange ? row : null;
}

/** The search result disagrees with a saved holding on this counter. */
export class HongKongCounterConflict extends Error {}

async function savedHongKongCounter(
  store: AppTickerRepositoryPort, symbol: string, result: InstrumentSearchResult,
): Promise<string | undefined> {
  const codeOf = (key: string) => {
    const parsed = parsePublicTickerKey(key);
    if (parsed.exchange && parsed.exchange !== "HKEX") return null;
    return hongKongWorkingCode(parsed.symbol.replace(/^HK\./, "").replace(/\.HK$/, ""));
  };
  const code = codeOf(symbol);
  if (!code) return;
  // Probe only spellings of this counter. Reading every saved row on each
  // search would also advance the repository's copy of unrelated holdings.
  const digits = String(Number(code));
  const held: TickerMetadata[] = [];
  for (let length = digits.length; length <= 5; length++) {
    const spelling = digits.padStart(length, "0");
    for (const form of [spelling, spelling + ".HK", "HK." + spelling]) {
      for (const key of [form, publicTickerKey(form, "HKEX"), form + ":HKEX", form + ":SEHK", form + ":HKG"]) {
        const row = (await store.loadTicker(key))?.metadata;
        if (row && canonicalExchange(row.exchange) === "HKEX" && (row.positions.length || row.portfolios.length)) held.push(row);
      }
    }
  }
  const saved = held[0];
  if (!saved) return;
  const isin = result.companyId?.match(/^isin:(.+)$/i)?.[1];
  if (held.length > 1 || (saved.currency && result.currency && saved.currency !== result.currency)
    || (saved.isin && isin && saved.isin.toUpperCase() !== isin.toUpperCase())) {
    throw new HongKongCounterConflict(`Review the saved listings for ${code} on HKEX before selecting this counter.`);
  }
  return saved.ticker;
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

function mergeTickerMetadataFromSearchResult(metadata: TickerMetadata, result: InstrumentSearchResult): boolean {
  let changed = false;
  const nextName = result.name?.trim();
  const nextExchange = result.exchange?.trim();
  const nextCurrency = (result.currency || result.brokerContract?.currency || "").trim();
  const nextAssetCategory = (result.brokerContract?.secType || result.type || "").trim();

  if (nextName && shouldReplaceTickerName(metadata.name, metadata.ticker, nextName)) {
    metadata.name = nextName;
    changed = true;
  }
  if (nextExchange && !metadata.exchange) {
    metadata.exchange = nextExchange;
    changed = true;
  } else if (
    nextExchange
    && metadata.exchange
    && canonicalExchange(nextExchange) !== canonicalExchange(metadata.exchange)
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
