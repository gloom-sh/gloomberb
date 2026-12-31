import { tickerListing, tickerListingKey } from "./listing-identity";
import { resolveCollectionGroup, resolveVerifiedTicker } from "../components/command-bar/workflow/collection-ticker";
import { parseListingWithdrawal } from "../market-data/quotes/delisting";
import { candidateExchange, LISTING_SEARCH_LIMIT, listingExchange, searchTickerCandidates, type ResolvedTickerSearch } from "./search";
import { readListingNames, type ListingMatches } from "./search/listing-names";
import { isNetworkFailure } from "../utils/network-failure";
import { isProviderBusy } from "../sources/provider-errors";
import { logFailure } from "../utils/log-failure";
import { conflictsWithCounter, equityListingKey } from "./search/mainland-names";
import { searchContractKey } from "./search/identity";
import { classifyInstrumentKind, parseExplicitVenueQuery } from "./search/ranking";
import type { DataProvider } from "../types/data-provider";
import type { Quote } from "../types/financials";
import type { TickerRecord } from "../types/ticker";
import { canonicalExchange, parsePublicTickerKey } from "../utils/exchanges";

export interface QuickAddListing {
  key: string;
  name: string;
  disabled?: boolean;
  description?: string;
  /** Storage key of the verified owner, if the confirmation opened on a saved row. */
  savedSymbol?: string;
  verify?: { currency?: string; companyId?: string; isin?: string; type?: string };
}

/** Only local names use the dialog. Explicit codes keep their normal listing picker. */
export function localNameQuery(raw: string) {
  const explicit = parseExplicitVenueQuery(raw);
  const query = explicit?.baseQuery ?? raw;
  const suffix = /\.(SS|SH|SZ|HK)$/i.exec(query)?.[1]?.toUpperCase();
  const text = (suffix ? query.slice(0, -suffix.length - 1) : query).trim();
  if (!text || /^\d+$/.test(text) || text.includes(":")) return null;
  const venues: Record<string, string> = { HK: "HKEX", SS: "SSE", SH: "SSE", SZ: "SZSE" };
  const exchange = explicit?.exactVenue ?? venues[suffix ?? ""];
  if (explicit && !["HKEX", "SSE", "SZSE"].includes(exchange ?? "")) return null;
  return { text: text.toUpperCase(), exchange };
}

export async function listingChoices(query: string, tickers: Map<string, TickerRecord>, dataProvider: DataProvider, directory?: ListingMatches) {
  const parsed = localNameQuery(query);
  if (!parsed) return null;
  const { exchange, text } = parsed;
  const matches = directory ?? await readListingNames(query, { required: true });
  if (!matches) return null;
  if (!matches.exact && !matches.fundCount && !/\p{Script=Han}/u.test(text)) return null;
  const choices = new Map<string, QuickAddListing>();
  const candidates = await searchTickerCandidates({
    query: text, tickers, dataProvider, includeOptionContracts: false,
    localLimit: tickers.size, totalLimit: tickers.size + LISTING_SEARCH_LIMIT,
    searchContext: { limit: LISTING_SEARCH_LIMIT, interactive: true },
  }).catch((error) => {
    if (isNetworkFailure(error) || isProviderBusy(error)) return [];
    throw error;
  });
  const literal = (symbol: string) => parsePublicTickerKey(symbol).symbol === text;
  candidates.sort((a, b) => Number(literal(b.symbol)) - Number(literal(a.symbol)));
  // A Latin spelling that is also a ticker offers that ticker's best listing.
  let literalOffered = false;
  for (const row of candidates) {
    const venue = candidateExchange(row);
    if (!venue || (exchange && canonicalExchange(exchange) !== venue)) continue;
    const symbol = parsePublicTickerKey(row.symbol).symbol;
    const { result, ticker } = row;
    const name = ticker?.metadata.name || result?.name || symbol;
    if (![symbol, name, ...row.searchAliases].some((word) => word.toUpperCase() === text)) continue;
    const key = equityListingKey(symbol, venue);
    if (choices.has(key) || matches.otherCounters?.has(key)) continue;
    if (!exchange && literal(symbol) && venue !== "SSE" && venue !== "SZSE") {
      if (literalOffered) continue;
      literalOffered = true;
    }
    choices.set(key, {
      key, name,
      disabled: !!result?.delisting || !!parseListingWithdrawal(result?.withdrawal),
      verify: { companyId: result?.companyId, currency: result?.currency ?? ticker?.metadata.currency, type: row.instrumentType },
    });
  }
  for (const listing of matches.listings) {
    const { key, name } = listing;
    const existing = choices.get(key);
    const currency = listing.exchange === "HKEX" ? listing.currency : "CNY";
    const type = "type" in listing ? listing.type : "EQUITY";
    const description = "manager" in listing ? listing.manager : undefined;
    choices.set(key, {
      ...existing, key, name, description,
      verify: { ...existing?.verify, currency, type },
    });
  }
  return [...choices.values()];
}

const isCommonStock = (type?: string) => /^(STK|STOCK|EQUITY|COMMON STOCK)$/i.test(type ?? "");

/**
 * The quote an add is checked against: asked for now, never a saved or last-known one. Null when no source
 * has a current one, so nothing is saved and the add can be tried again.
 */
export function readListingQuote(
  provider: Pick<DataProvider, "getQuote">,
  symbol: string,
  exchange?: string,
  options?: { isolated: true },
): Promise<Quote | null> {
  return provider.getQuote(symbol, exchange, { ...options, cacheMode: "refresh", noFallback: true, instrument: null })
    .catch(logFailure("tickers.collection-listings", "Read quote to verify a listing failed", null));
}

/** Require a fresh, independently priced listing before trusting an offline name or reusing saved data. */
export function verifiedListing(choice: QuickAddListing, found: ResolvedTickerSearch, quote: Quote) {
  if (!choice.verify || choice.disabled || found.kind !== "provider") return false;
  const { symbol, exchange } = parsePublicTickerKey(choice.key);
  const { result } = found;
  const { currency, companyId, type } = choice.verify;
  const quoted = parsePublicTickerKey(quote.symbol);
  const contract = result.brokerContract;
  if (found.symbol !== symbol || result.symbol !== symbol || canonicalExchange(listingExchange(result)) !== exchange
    || (contract?.primaryExchange && canonicalExchange(contract.primaryExchange) !== exchange)
    || (contract?.currency && contract.currency !== quote.currency)
    || searchContractKey(result) || result.delisting || parseListingWithdrawal(result.withdrawal)
    || (companyId && companyId !== result.companyId)
    || (result.companyId?.startsWith("isin:") && conflictingIsins(choice.verify.isin, result.companyId.slice(5)))
    || (currency && currency !== quote.currency) || (result.currency && result.currency !== quote.currency)
    || quoted.symbol !== symbol || (quoted.exchange && quoted.exchange !== exchange)
    || canonicalExchange(quote.listingExchangeName || quote.exchangeName) !== exchange
    || quote.stale || quote.delisting || !Number.isFinite(quote.lastUpdated) || quote.lastUpdated <= 0
    || !Number.isFinite(quote.price) || quote.price <= 0) return false;
  if (exchange === "SSE" || exchange === "SZSE") {
    if (type === "ETF" || type === "INDEX") {
      return quote.currency === "CNY" && result.type?.toUpperCase() === type && quote.instrumentType?.toUpperCase() === type;
    }
    return quote.currency === "CNY" && isCommonStock(result.type) && isCommonStock(quote.instrumentType);
  }
  if (exchange === "HKEX" && type === "EQUITY") return isCommonStock(result.type) && isCommonStock(quote.instrumentType);
  const kind = classifyInstrumentKind(result.type);
  return (!type || classifyInstrumentKind(type) === kind) && (!quote.instrumentType || classifyInstrumentKind(quote.instrumentType) === kind);
}

export function conflictingIsins(left?: string, right?: string): boolean {
  const a = left?.trim().toUpperCase();
  const b = right?.trim().toUpperCase();
  return !!a && !!b && a !== b;
}

/** Keep the first known ISIN even if a later lookup returns only an issuer ID. */
export function retainListingIsin(choice: QuickAddListing, ticker: TickerRecord): QuickAddListing {
  const isin = ticker.metadata.isin?.trim();
  if (!isin || choice.verify?.isin) return choice;
  return { ...choice, verify: { ...choice.verify, isin } };
}

function matchesListingEvidence(
  ticker: TickerRecord, key: string, { currency, type, companyId, isin }: QuickAddListing["verify"] = {},
  preview = false,
): boolean {
  const { metadata } = ticker;
  const currencyConflict = (saved?: string) => preview && currency === "CNY"
    ? conflictsWithCounter(saved) : !!saved && saved !== currency;
  const contractConflict = metadata.broker_contracts?.some((brokerContract) =>
    searchContractKey({ brokerContract, type: metadata.assetCategory ?? "" })
    || currencyConflict(brokerContract.currency));
  return !(contractConflict
    || (/^\d+\.(SS|SZ|HK)$/.test(metadata.ticker) && equityListingKey(metadata.ticker) !== key)
    || currencyConflict(metadata.currency)
    || (metadata.assetCategory && classifyInstrumentKind(metadata.assetCategory) !== classifyInstrumentKind(type))
    || conflictingIsins(metadata.isin, isin)
    || (companyId?.startsWith("isin:") && conflictingIsins(metadata.isin, companyId.slice(5))));
}

/** Check the live owner as strictly as the repository snapshot used for verification. */
export function matchesListingChoice(ticker: TickerRecord, choice: QuickAddListing, options?: { preview: true }): boolean {
  return tickerListingKey(ticker) === choice.key
    && matchesListingEvidence(ticker, choice.key, choice.verify, options?.preview);
}

export function savedChoice(
  choice: QuickAddListing,
  tickers: Map<string, TickerRecord>,
  kind: "portfolio" | "watchlist",
  collectionId: string,
  quote: Pick<Quote, "currency" | "instrumentType">,
  companyId?: string,
) {
  const { exchange } = parsePublicTickerKey(choice.key);
  const rows: TickerRecord[] = [];
  for (const ticker of tickers.values()) {
    const { symbol, key } = tickerListing(ticker);
    // An unresolved alias is not evidence that the listing is free. Compare
    // under the requested venue solely to detect a possible owner, never to adopt it.
    if (!key && equityListingKey(symbol, exchange) === choice.key) {
      throw new Error("Unknown or ambiguous saved venue");
    }
    if (key !== choice.key) continue;
    if (!matchesListingEvidence(ticker, choice.key, {
      currency: quote.currency, type: quote.instrumentType, companyId, isin: choice.verify?.isin,
    })) {
      throw new Error("Conflicting saved listing");
    }
    rows.push(ticker);
  }
  if (rows.length < 2) return rows[0] ?? null;
  const instrument = classifyInstrumentKind(quote.instrumentType);
  const owner = instrument === "equity" || instrument === "fund"
    ? resolveCollectionGroup(rows[0]!, rows, tickers, kind, collectionId, choice.savedSymbol)
    : resolveVerifiedTicker(rows[0]!, tickers, kind, collectionId, choice.savedSymbol);
  if (!rows.includes(owner)) throw new Error("Ambiguous saved listing");
  return owner;
}
