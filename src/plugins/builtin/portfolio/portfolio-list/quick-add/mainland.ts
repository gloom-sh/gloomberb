import { resolveCollectionTicker } from "../../../../../components/command-bar/workflow/collection-ticker";
import { parseListingWithdrawal } from "../../../../../market-data/quotes/delisting";
import { candidateExchange, LISTING_SEARCH_LIMIT, listingExchange, searchTickerCandidates, type ResolvedTickerSearch } from "../../../../../tickers/search";
import { mainlandListingKey, mainlandNameQuery, readMainlandNames } from "../../../../../tickers/search/mainland-names";
import { searchContractKey } from "../../../../../tickers/search/identity";
import { classifyInstrumentKind } from "../../../../../tickers/search/ranking";
import type { DataProvider } from "../../../../../types/data-provider";
import type { Quote } from "../../../../../types/financials";
import type { TickerRecord } from "../../../../../types/ticker";
import { canonicalExchange, parsePublicTickerKey } from "../../../../../utils/exchanges";

export interface QuickAddListing {
  key: string;
  name: string;
  disabled?: boolean;
  verify?: { currency?: string; companyId?: string; type?: string };
}

/** Only complete names/readings enter the add flow. A spelling is never a symbol alias. */
export async function mainlandChoices(query: string, tickers: Map<string, TickerRecord>, dataProvider: DataProvider) {
  const matches = await readMainlandNames(query, { required: true });
  if (!matches?.exact) return null;
  const { exchange, text } = mainlandNameQuery(query)!;
  const choices = new Map<string, QuickAddListing>();
  const candidates = await searchTickerCandidates({
    query: text.toUpperCase(), tickers, dataProvider, includeOptionContracts: false,
    localLimit: tickers.size, totalLimit: tickers.size + LISTING_SEARCH_LIMIT,
    searchContext: { limit: LISTING_SEARCH_LIMIT, interactive: true },
  });
  const literal = (symbol: string) => parsePublicTickerKey(symbol).symbol.toLowerCase() === text;
  candidates.sort((a, b) => Number(literal(b.symbol)) - Number(literal(a.symbol)));
  // A Latin spelling that is also a ticker offers that ticker's best listing, not its every venue.
  let literalOffered = false;
  for (const row of candidates) {
    const venue = candidateExchange(row);
    if (!venue || (exchange && exchange !== venue)) continue;
    const symbol = parsePublicTickerKey(row.symbol).symbol;
    const { result, ticker } = row;
    const name = ticker?.metadata.name || result?.name || symbol;
    if (![symbol, name, ...row.searchAliases].some((word) => word.toLowerCase() === text)) continue;
    const key = mainlandListingKey(symbol, venue);
    if (choices.has(key)) continue;
    if (!exchange && symbol.toLowerCase() === text && venue !== "SSE" && venue !== "SZSE") {
      if (literalOffered) continue;
      literalOffered = true;
    }
    choices.set(key, {
      key, name,
      disabled: !!result?.delisting || !!parseListingWithdrawal(result?.withdrawal),
      verify: { companyId: result?.companyId, currency: result?.currency ?? ticker?.metadata.currency, type: row.instrumentType },
    });
  }
  for (const { key, name } of matches.listings) {
    const existing = choices.get(key);
    choices.set(key, { ...existing, key, name, verify: { ...existing?.verify, currency: "CNY", type: "EQUITY" } });
  }
  return [...choices.values()];
}

const isCommonStock = (type?: string) => /^(STK|STOCK|EQUITY|COMMON STOCK)$/i.test(type ?? "");

/** Require a fresh, independently priced listing before trusting an offline name or reusing saved data. */
export function verifiedListing(choice: QuickAddListing, found: ResolvedTickerSearch, quote: Quote) {
  if (!choice.verify || choice.disabled || found.kind !== "provider") return false;
  const { symbol, exchange } = parsePublicTickerKey(choice.key);
  const { result } = found;
  const { currency, companyId, type } = choice.verify;
  if (found.symbol !== symbol || result.symbol !== symbol || canonicalExchange(listingExchange(result)) !== exchange
    || searchContractKey(result) || result.delisting || parseListingWithdrawal(result.withdrawal)
    || (companyId && companyId !== result.companyId)
    || (currency && currency !== quote.currency) || (result.currency && result.currency !== quote.currency)
    || quote.symbol !== symbol || canonicalExchange(quote.listingExchangeName || quote.exchangeName) !== exchange
    || quote.stale || quote.delisting || !Number.isFinite(quote.lastUpdated) || quote.lastUpdated <= 0
    || !Number.isFinite(quote.price) || quote.price <= 0) return false;
  if (exchange === "SSE" || exchange === "SZSE") {
    return quote.currency === "CNY" && isCommonStock(result.type) && isCommonStock(quote.instrumentType);
  }
  const kind = classifyInstrumentKind(result.type);
  return (!type || classifyInstrumentKind(type) === kind) && (!quote.instrumentType || classifyInstrumentKind(quote.instrumentType) === kind);
}

export function savedChoice(
  choice: QuickAddListing,
  tickers: Map<string, TickerRecord>,
  kind: "portfolio" | "watchlist",
  collectionId: string,
  quote: Quote,
  companyId?: string,
) {
  const { symbol, exchange } = parsePublicTickerKey(choice.key);
  const rows = [...tickers.values()].filter(({ metadata }) => mainlandListingKey(metadata.ticker, metadata.exchange) === choice.key);
  const bare = tickers.get(symbol);
  if (bare && !bare.metadata.exchange) throw new Error("Unknown saved venue");
  for (const { metadata } of rows) {
    const contractConflict = metadata.broker_contracts?.some((brokerContract) =>
      searchContractKey({ brokerContract, type: metadata.assetCategory ?? "" })
      || (brokerContract.primaryExchange && canonicalExchange(brokerContract.primaryExchange) !== exchange)
      || (brokerContract.currency && brokerContract.currency !== quote.currency));
    if (contractConflict || (metadata.exchange && canonicalExchange(metadata.exchange) !== exchange)
      || (/^\d{6}\.(SS|SZ)$/.test(metadata.ticker) && mainlandListingKey(metadata.ticker) !== choice.key)
      || (metadata.currency && metadata.currency !== quote.currency)
      || (metadata.assetCategory && classifyInstrumentKind(metadata.assetCategory) !== classifyInstrumentKind(quote.instrumentType))
      || (metadata.isin && companyId?.startsWith("isin:") && metadata.isin !== companyId.slice(5))) {
      throw new Error("Conflicting saved listing");
    }
  }
  if (rows.length < 2) return rows[0] ?? null;
  const owner = resolveCollectionTicker(rows[0]!, tickers, kind, collectionId);
  if (!rows.includes(owner)) throw new Error("Ambiguous saved listing");
  return owner;
}
