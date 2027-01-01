import { logFailure } from "../../utils/log-failure";
import type { SearchRequestContext, DataProvider } from "../../types/data-provider";
import type { InstrumentSearchResult } from "../../types/instrument";
import type { TickerRecord } from "../../types/ticker";
import { canonicalExchange, isSharedExchangeCode, isUsListingExchange, parsePublicTickerKey, publicTickerKey, typedExchangeCode } from "../../utils/exchanges";
import { getListingSymbol, listingSuffixConflictsWithExchange, listingSuffixVenue, tickerHasListingSuffix } from "../../sources/listing-symbols";
import { parseOptionSymbol, parseOptionTicker } from "../../utils/options";
import { resolveCurrencyUnit } from "../../utils/currency-units";
import { currencyPairSpelling } from "../../utils/currency-pair";
import { exactCoinNameListing, typedCoinPairListing } from "../../utils/crypto-pair";
import { assetClassMarketSymbol, parseAssetClassQuery } from "./asset-classes";
import { bareFuturesCode, futuresContractByCode } from "../../market-data/futures-board";
import { searchContractKey, searchInstrumentKey } from "./identity";
import { readMajorJapaneseName } from "./japanese-names";
import { tickerInstrumentLabel } from "../instrument-label";
import {
  answersOnlyByKeyword,
  buildSymbolAliases,
  classifyInstrumentKind,
  findExactTickerSearchMatch,
  getForexQuoteCurrency,
  isExplicitMarketSymbol,
  isCryptoInstrumentType,
  matchesExplicitVenue,
  normalizeSearchText,
  normalizeTickerSymbol,
  parseExplicitVenueQuery,
  rankTickerSearchItems,
  themeQueryWord,
} from "./ranking";
import {
  OTHER_VENUES_CATEGORY,
  type ResolvedTickerSearch,
  type TickerSearchCandidate,
} from "./types";
import {
  getSearchResultSymbol,
  isLowQualityTickerName,
} from "./result";

import { typedPerpetualListing } from "../perpetual-listing";
import { isCryptoVenueCopy, isIndicativeValueListing } from "../instrument-kind";
import { renamedListingFor, renamedListingFormerLine, renamedListingSymbol, type RenamedListing } from "../renamed-listings";
import { endsInLegalForm, mainlandIndexForCode, readNearMissListing, readVenueFirstListing, readTerminalListingCode } from "../terminal-codes";
import { answeredNothingFound, isProviderBusy, ProviderBusyError, SEARCH_BUSY_MESSAGE } from "../../sources/provider-errors";
import { settleWithin } from "../../utils/async-deadline";
import { companyNameExtraWords } from "../company-name";
import { candidateExchange, supplementUsFundHomeListings, withFundReceiptsAsFunds, withHomeListingLead, withHomeVenueLead, withNamedCompanyAfterUsLead, withoutOtherLegalFormMarks } from "./home-listing";
import { answeredInFull, rememberSearchAnswer, withKnownListings } from "./listing-index";
import { savedAbroadForBareSymbol, savedUsListingOf } from "./bare-symbol";
import { savedListingKey } from "../saved-listing";
import { isBareNameCollisionQuery, largerTickerNameMatch } from "./name-collision";
import { delistingLabel, parseListingWithdrawal, withdrawalLabel } from "../../market-data/quotes/delisting";
import type { ListingWithdrawal } from "../../types/financials";
import { hasNonLatinLetters } from "../../utils/typed-text";
import { isNetworkFailure } from "../../utils/network-failure";
import { portfolioExchange } from "../../portfolio/display-ticker";
export {
  OTHER_VENUES_CATEGORY,
  type ResolvedTickerSearch,
  type TickerSearchCandidate,
  type TickerSearchInstrumentClass,
} from "./types";
export {
  findExactTickerSearchMatch,
  isOtherVenueItem,
  matchesExplicitVenue,
  parseExplicitVenueQuery,
  rankTickerSearchItems,
  type ExplicitVenueQuery,
} from "./ranking";
export { upsertTickerFromSearchResult } from "./upsert";
export { candidateExchange, listingDistance, otherLegalFormRows, primaryCompanyLine } from "./home-listing";

const MAX_NAMED_LISTINGS = 6;

/** Search rows a symbol's listings are read from, by the command bar's `SAN:` venue list and the CLI's venue list alike. */
export const LISTING_SEARCH_LIMIT = 30;

/**
 * A listing's name as a choice between listings gives it: a listing that no longer trades says so and
 * when ("First Republic Bank · Last traded Apr 28, 2023"), and drops a name that only repeats its symbol.
 */
function listingChoiceName(result: InstrumentSearchResult): string {
  const withdrawal = parseListingWithdrawal(result.withdrawal);
  if (!result.delisting && !withdrawal) return result.name;
  const name = result.name && normalizeTickerSymbol(result.name) !== normalizeTickerSymbol(result.symbol) ? result.name : "";
  // A line its exchange withdrew says when it went (Hang Seng Bank · Delisted Jan 27, 2026), not why: the reason is its own message.
  const ended = result.delisting ? delistingLabel(result.delisting) : withdrawalLabel({ ...withdrawal!, reason: null });
  return [name, ended].filter(Boolean).join(" · ");
}

export class AmbiguousTickerError extends Error {
  constructor(
    readonly query: string,
    readonly listings: readonly string[],
    readonly listingNames: Readonly<Record<string, string>> = {},
    /** The listings among them their exchange withdrew, by key (`0011:HKEX`). */
    readonly listingWithdrawals: Readonly<Record<string, ListingWithdrawal>> = {},
    /** Each listing's company as the data service identifies it (`companyId`), by key, where it sent one. */
    readonly listingCompanies: Readonly<Record<string, string>> = {},
    /** The listings the data service marks as their company's home line (`homeListing`), by key. */
    readonly listingHomes: readonly string[] = [],
    /** The other names each listing's company answers to (a former name, a trade name), by key, where the service sent any. */
    readonly listingAliases: Readonly<Record<string, readonly string[]>> = {},
  ) {
    // Every listing is a choice: a list cut short could leave out the one meant.
    const more = listings.length - MAX_NAMED_LISTINGS;
    const named = `${listings.slice(0, MAX_NAMED_LISTINGS).join(", ")}${more > 0 ? ` or one of ${more} more in search` : ""}`;
    super(`Multiple listings match ${query}. Choose an exchange in search or use ${named}.`);
    this.name = "AmbiguousTickerError";
  }
}

export class AmbiguousContractError extends AmbiguousTickerError {
  constructor(query: string, contracts: readonly string[]) {
    super(query, contracts);
    this.name = "AmbiguousContractError";
    this.message = `Multiple contracts match ${query}. Choose a contract in search.`;
  }
}

const OPTION_TYPES = new Set(["OPT", "OPTION", "OPTIONS"]);

const SHARE_CLASS_SUFFIXES = new Set(["A", "B", "C", "D", "K"]);

/**
 * Venue codes people type after a dot in place of the listing suffix:
 * TTALO.HEL or TTALO.XHEL for TTALO.HE. Only tried once the literal symbol
 * finds nothing, so class shares such as BRK.B never reach them.
 */
const DOTTED_VENUE_CODES = new Set([
  "HEL", "XHEL", "STO", "XSTO", "CPH", "XCSE", "OSL", "XOSL",
  "AMS", "XAMS", "PAR", "XPAR", "LON", "XLON", "ETR", "XETR",
]);

/** The listing-suffix and colon spellings of `SYM.<venue code>`, in that order. */
function dottedVenueQueries(symbol: string): string[] {
  const dot = symbol.lastIndexOf(".");
  if (dot <= 0) return [];
  const base = symbol.slice(0, dot);
  const venue = symbol.slice(dot + 1);
  if (!DOTTED_VENUE_CODES.has(venue)) return [];
  return [...new Set([getListingSymbol(base, venue), `${base}:${venue}`])];
}

interface TickerSearchCandidateOptions {
  includeOptionContracts?: boolean;
  providerRanks?: ReadonlyMap<string, number>;
  providerPopularity?: ReadonlyMap<string, number>;
  /** Search's own row of each listing, by its key (9992:XHKG), the first it sent. */
  providerListings?: ReadonlyMap<string, InstrumentSearchResult>;
}

/**
 * The ticker typed, upper case; a perpetual's market id (`binance:BZUSDT`) as its listing (`BZUSDT:BINANCE`),
 * a terminal's code (`WFC.N`, `VOD LN`, `JPM US Equity`) as that listing (`WFC:NYSE`, `VOD:LSE`, `JPM`), and a
 * symbol written nearly as one is (`700.HK`, `6758.JP`, `BRK/B`) as its working form (`0700.HK`, `6758.T`, `BRK-B`). A name
 * before a legal form (`SAP SE`) stays the name, though SE is also a market code.
 */
export function normalizeTickerInput(activeTicker: string | null, arg?: string): string | null {
  const explicitTicker = arg
    ? (typedPerpetualListing(arg)?.key ?? (endsInLegalForm(arg) ? null : readTerminalListingCode(arg)?.key) ?? readNearMissListing(arg)?.symbol
      ?? readVenueFirstListing(arg)?.symbol ?? arg)
      .trim().toUpperCase()
    : "";
  if (explicitTicker) return explicitTicker;
  return activeTicker;
}

export function createLocalTickerSearchCandidates(
  tickers: Iterable<TickerRecord>,
  providerHints: ReadonlyMap<string, InstrumentSearchResult> = new Map(),
  options: TickerSearchCandidateOptions = {},
): TickerSearchCandidate[] {
  return Array.from(tickers).flatMap((ticker) => {
    const symbol = normalizeTickerSymbol(ticker.metadata.ticker);
    const rawSavedExchange = portfolioExchange(ticker.metadata);
    const savedExchange = rawSavedExchange ? canonicalExchange(rawSavedExchange) : "";
    // Search's row of the saved listing itself, under any key it was saved by (9992, 9992:XHKG).
    const savedListing = rawSavedExchange !== null && (savedExchange || parsePublicTickerKey(symbol).exchange)
      ? publicTickerKey(symbol, rawSavedExchange)
      : null;
    const ownRow = savedListing ? options.providerListings?.get(savedListing) : undefined;
    // The same symbol on another venue can be another security (MSFT's BYMA
    // receipt, NVO on Warsaw); it must not type or route the saved listing.
    const venueHint = rawSavedExchange === null ? undefined : (ownRow ?? providerHints.get(symbol));
    const hint = venueHint && savedExchange && isOtherVenue(venueHint, savedExchange) ? undefined : venueHint;
    const exchangeLabel = rawSavedExchange === null ? undefined : (rawSavedExchange || hint?.exchange || hint?.primaryExchange);
    const hintPrimaryExchange = canonicalExchange(hint?.primaryExchange);
    const primaryExchangeLabel = rawSavedExchange === null
      ? undefined
      : (!savedExchange || !hintPrimaryExchange || savedExchange === hintPrimaryExchange
        ? hint?.primaryExchange
        : undefined);
    const contractResults = (ticker.metadata.broker_contracts ?? [])
      .filter((brokerContract) => searchContractKey({ brokerContract, type: ticker.metadata.assetCategory || "" }))
      .map((brokerContract): InstrumentSearchResult => ({
        providerId: brokerContract.brokerId, brokerInstanceId: brokerContract.brokerInstanceId,
        symbol: ticker.metadata.ticker, name: tickerInstrumentLabel(ticker.metadata.ticker, brokerContract),
        exchange: brokerContract.exchange || "", primaryExchange: brokerContract.primaryExchange, currency: brokerContract.currency,
        type: brokerContract.secType || ticker.metadata.assetCategory || "", brokerContract,
      }));
    if (!contractResults.length && options.includeOptionContracts === false && isOptionTickerRecord(ticker)) return [];
    return (contractResults.length ? contractResults : [hint])
      .filter((result) => options.includeOptionContracts !== false || !result || !isOptionSearchResult(result))
      .map((result) => {
        const contractKey = result ? searchContractKey(result) : null;
        const instrumentType = contractKey ? result!.type : hint?.brokerContract?.secType || hint?.type || ticker.metadata.assetCategory;
        const venue = contractKey ? result!.exchange : exchangeLabel;
        return {
          id: `goto:${ticker.metadata.ticker}`,
          label: ticker.metadata.ticker,
          symbol,
          detail: contractKey ? result!.name : resolveLocalSearchName(ticker, hint),
          right: venue,
          exchangeLabel: venue,
          primaryExchangeLabel: contractKey ? result!.primaryExchange : primaryExchangeLabel,
          providerRank: options.providerRanks?.get(symbol)
            ?? (savedListing ? options.providerRanks?.get(savedListing) : undefined),
          popularity: options.providerPopularity?.get(symbol),
          category: "Saved",
          kind: "ticker",
          saved: true,
          instrumentClass: classifyInstrumentKind(instrumentType),
          instrumentType,
          // A saved listing ranks as search's own row of it would: the names it answers to and its mark as its
          // company's home, so saving the primary listing never moves it down ("popmart" is 9992 on HKEX).
          ...!contractKey && ownRow ? listingRankSignals(symbol, ownRow) : { searchAliases: buildSymbolAliases(symbol) },
          ticker,
          result,
          ...(contractKey ? { contractKey, id: `goto:${ticker.metadata.ticker}:${contractKey}` } : {}),
        } as TickerSearchCandidate;
      });
  });
}

/** What ranks search's row of a listing (its aliases, the names it was found by, its home mark), for the saved row of it. */
function listingRankSignals(symbol: string, row: InstrumentSearchResult): Pick<TickerSearchCandidate, "searchAliases" | "nameAliases" | "searchKeywords" | "homeListing"> {
  const names = searchResultNames(row);
  const keywords = searchResultKeywords(row);
  return {
    searchAliases: [...new Set([...buildSymbolAliases(symbol), ...buildSearchResultAliases(row)])],
    ...names ? { nameAliases: names } : {},
    ...keywords ? { searchKeywords: keywords } : {},
    ...row.homeListing === true ? { homeListing: true } : {},
  };
}

function createProviderTickerSearchCandidates(
  searchResults: InstrumentSearchResult[],
  localTickers: ReadonlyMap<string, TickerRecord>,
  options: TickerSearchCandidateOptions = {},
): TickerSearchCandidate[] {
  return searchResults.flatMap((result, providerRank) => {
    if (options.includeOptionContracts === false && isOptionSearchResult(result)) return [];
    const symbol = getSearchResultSymbol(result);
    const currency = result.currency || getForexQuoteCurrency(symbol);
    if (currency && !result.currency) result = { ...result, currency };
    const listingKey = publicTickerKey(symbol, listingExchange(result));
    const savedTicker = localTickers.get(listingKey) ?? localTickers.get(symbol);
    const savedExchange = savedTicker ? portfolioExchange(savedTicker.metadata) : null;
    // Saved under its own key, or another spelling of it (600519:SSE for a row of 600519 on SHH).
    const saved = (!!savedTicker
      && savedExchange !== null
      && publicTickerKey(savedTicker.metadata.ticker, savedExchange) === listingKey)
      || savedListingKey(localTickers, listingKey, { name: result.name, exchange: listingExchange(result) ?? "", currency: result.currency, type: result.type }) !== listingKey;
    return [{
      id: buildProviderCandidateId(result, symbol),
      contractKey: searchContractKey(result),
      label: symbol,
      symbol,
      detail: [result.name, result.brokerLabel, result.type].filter(Boolean).join(" | "),
      right: result.exchange || result.primaryExchange || result.type || undefined,
      exchangeLabel: result.exchange,
      primaryExchangeLabel: result.primaryExchange,
      providerRank,
      popularity: searchResultPopularity(result),
      ...(result.homeListing === true ? { homeListing: true } : {}),
      ...(result.delisting ? { delisted: true } : {}),
      category: saved ? "Saved" : "Other Listings",
      kind: "search",
      saved,
      instrumentClass: classifyInstrumentKind(result.brokerContract?.secType || result.type),
      instrumentType: result.brokerContract?.secType || result.type,
      searchAliases: buildSearchResultAliases(result),
      ...(searchResultNames(result) ? { nameAliases: searchResultNames(result) } : {}),
      ...(searchResultKeywords(result) ? { searchKeywords: searchResultKeywords(result) } : {}),
      result,
    }];
  });
}

export async function searchTickerCandidates({
  query: rawQuery,
  tickers,
  dataProvider,
  searchContext,
  localLimit = 6,
  totalLimit = 8,
  includeOptionContracts = true,
  onPartial,
  onIncomplete,
  shown = false,
  homeVenue,
}: {
  query: string;
  tickers: ReadonlyMap<string, TickerRecord>;
  dataProvider: DataProvider;
  searchContext?: SearchRequestContext;
  localLimit?: number;
  totalLimit?: number;
  includeOptionContracts?: boolean;
  /** The venue of the user's own market, whose lines of the company a word names lead (`withHomeVenueLead`). */
  homeVenue?: string | null;
  /**
   * Told why the typed text went unanswered when other rows still list. A caller that passes it
   * also has any such failure thrown when nothing lists. One that does not hears only of a busy
   * or unreachable service.
   */
  onIncomplete?: (error: Error) => void;
  /** Called when a slower, richer source improves results already returned. */
  onPartial?: (candidates: TickerSearchCandidate[]) => void;
  /**
   * The caller still shows its last whole answer for this text. A fast source's rows would cut that list
   * short, so they wait for the whole answer, and one that stays incomplete is thrown instead.
   */
  shown?: boolean;
}): Promise<TickerSearchCandidate[]> {
  const query = symbolSearchQuery(rawQuery);
  const assemble = (providerResults: InstrumentSearchResult[], allowCoinNames = true, limit = totalLimit) => buildTickerSearchCandidates({
    query,
    tickers,
    providerResults,
    localLimit,
    totalLimit: limit,
    // A search that hides contracts still shows them when asked: "AAPL OPT" or an explicit OCC contract symbol.
    includeOptionContracts: includeOptionContracts || queryRequestsOptionContracts(query),
    homeVenue,
    exactCoinNames: allowCoinNames && !searchContext?.brokerId && !searchContext?.brokerInstanceId,
  });
  const renamed = renamedListingFor(rawQuery);
  const brokerScoped = !!searchContext?.brokerId || !!searchContext?.brokerInstanceId;
  // A bare benchmark code is asked as its index beside the code itself, so the picker never waits on a second round trip.
  const benchmark = brokerScoped ? undefined : mainlandIndexForCode(rawQuery.trim());
  const benchmarkRows = benchmark
    ? dataProvider.search(getListingSymbol(benchmark.code, benchmark.exchange), searchContext)
      .catch(logFailure<InstrumentSearchResult[]>("tickers-search", "Index lookup failed", []))
    : null;
  // A broker that answers after the catalogue sends the providers' rows again, without what is added to them below.
  let withAdded: ((found: InstrumentSearchResult[]) => InstrumentSearchResult[]) | undefined;
  const [searched, renamedRow] = await Promise.all([
    searchProviderResults(
      dataProvider,
      query,
      searchContext,
      onPartial ? (found) => {
        if (withAdded || !shown) onPartial(assemble(withAdded?.(found) ?? found));
      } : undefined,
      true,
      !!onIncomplete,
    ),
    renamed ? renamedListingRow(dataProvider, renamed, searchContext) : null,
  ]);
  const { busy, unreachable } = searched;
  const failure = onIncomplete ? searched.failure : undefined;
  if (failure && shown) throw failure;
  const cutShort = !!(failure || busy || unreachable);
  const withRenamed = renamedRow ? withRenamedListingRow(searched.results, renamedRow) : searched.results;
  const results = brokerScoped ? withRenamed : await supplementUsFundHomeListings(query, withRenamed);
  // The symbol's lines are named at once the next time it is typed. An answer that may have
  // been cut short and found none of the lines leaves the ones search named before standing,
  // as the bar showed them, unless the search was a broker account's own.
  const complete = answeredInFull(results, cutShort);
  rememberSearchAnswer(query, results, complete);
  const checkCollision = !brokerScoped && isBareNameCollisionQuery(rawQuery);
  // Supplement the picker only. Keep bare-symbol resolution and the cached provider answer intact.
  let listings = !complete && !brokerScoped ? withKnownListings(query, results) : results;
  if (benchmark && benchmarkRows && (onIncomplete || !cutShort)) {
    const matches = (row: InstrumentSearchResult) => row.symbol === benchmark.code
      && canonicalExchange(row.exchange) === benchmark.exchange && row.type === "INDEX";
    if (!listings.some(matches)) {
      const index = (await benchmarkRows).find(matches);
      if (index) listings = [...listings, index];
    }
  }
  const homeRows = results.slice(0, results.length - withRenamed.length);
  const lastRows = listings.slice(results.length);
  withAdded = (found) => {
    const rows = renamedRow ? withRenamedListingRow(found, renamedRow) : found;
    const present = new Set(rows.map(buildProviderSearchResultKey));
    const missing = (row: InstrumentSearchResult) => !present.has(buildProviderSearchResultKey(row));
    return [...homeRows.filter(missing), ...rows, ...lastRows.filter(missing)];
  };
  const candidates = assemble(listings,
    !cutShort, checkCollision ? Infinity : totalLimit);
  // Saved tickers or another source's rows still answer. Nothing at all, because the data service
  // could not be reached or a source was busy, is no answer: not a name nothing lists.
  if (candidates.length === 0) {
    if (failure) throw failure;
    if (unreachable) throw unreachable;
    if (busy) throw onIncomplete ? busy : new ProviderBusyError(SEARCH_BUSY_MESSAGE);
  }
  if (failure) onIncomplete?.(failure);
  const lead = candidates[0];
  if (checkCollision && lead) {
    const match = await largerTickerNameMatch(rawQuery, lead, candidates, dataProvider);
    if (match) {
      const { hint, listings } = match;
      const named = listings.map((row): TickerSearchCandidate => ({ ...row, category: "Name Match" }));
      return [{ ...lead, nameCollisionHint: hint }, ...named,
        ...candidates.slice(1).filter((row) => !listings.includes(row))].slice(0, totalLimit);
    }
  }
  return candidates.slice(0, totalLimit);
}

export function buildTickerSearchCandidates({
  query,
  tickers,
  providerResults,
  localLimit = 6,
  totalLimit = 8,
  includeOptionContracts = true,
  homeVenue,
  exactCoinNames = true,
}: {
  query: string;
  tickers: ReadonlyMap<string, TickerRecord>;
  providerResults: InstrumentSearchResult[];
  localLimit?: number;
  totalLimit?: number;
  includeOptionContracts?: boolean;
  /** The venue of the user's own market (`homeMarketVenue`): its lines of the company a word names lead (`withHomeVenueLead`). */
  homeVenue?: string | null;
  exactCoinNames?: boolean;
}): TickerSearchCandidate[] {
  const coin = exactCoinNames ? exactCoinNameListing(query) : null;
  const results = coin && !providerResults.some((row) => row.symbol === coin.symbol && canonicalExchange(row.exchange) === "CCC")
    ? [...providerResults, { ...coin, providerId: "gloomberb-cloud", exchange: "CCC", type: "CRYPTOCURRENCY", currency: "USD" }]
    : providerResults;
  const showOptionContracts = includeOptionContracts || queryRequestsOptionContracts(query);
  const filteredProviderResults = showOptionContracts
    ? results
    : results.filter((result) => !isOptionSearchResult(result));
  const providerHints = buildProviderHints(filteredProviderResults, tickers);
  const candidateOptions = {
    includeOptionContracts: showOptionContracts,
    providerRanks: providerHints.ranks,
    providerPopularity: providerHints.popularity,
    providerListings: providerHints.listings,
  };
  const localItems = rankTickerSearchItems(
    createLocalTickerSearchCandidates(tickers.values(), providerHints.results, candidateOptions),
    query,
  );
  // A receipt on a fund is the fund's line, never a company's primary listing over it (HK01 on SET for the Tracker Fund).
  // A name typed with its legal form is never another company's that the service marked for the name without it.
  const providerItems = withoutOtherLegalFormMarks(
    withFundReceiptsAsFunds(createProviderTickerSearchCandidates(filteredProviderResults, tickers, candidateOptions)),
    query,
  );
  const ranked = withHomeVenueLead(withNamedCompanyAfterUsLead(
    withHomeListingLead(withSuccessorFirst(rankTickerSearchItems([...localItems, ...providerItems], query), query), query),
    query,
  ), query, homeVenue);
  const candidates = companyListingsFirst(assignTickerSearchCategories(ranked, query), query);
  return limitTickerSearchCandidates(coin ? withExactCoinNameLead(query, candidates) : candidates, totalLimit, localLimit);
}

export function withExactCoinNameLead(query: string, candidates: TickerSearchCandidate[]): TickerSearchCandidate[] {
  const coin = exactCoinNameListing(query);
  if (!coin) return candidates;
  const at = candidates.findIndex((row) => row.symbol === coin.symbol && canonicalExchange(candidateExchange(row)) === "CCC");
  if (at <= 0) return candidates;
  return [candidates[at]!, ...candidates.slice(0, at), ...candidates.slice(at + 1)];
}

/**
 * The row of the listing a renamed one moved to (AXIA3 for ELET3 or
 * "eletrobras"), as search lists it under its new symbol, carrying the old
 * name and symbol so it answers to them and says what it was. Null when
 * search does not list it.
 */
async function renamedListingRow(
  dataProvider: DataProvider,
  renamed: RenamedListing,
  searchContext?: SearchRequestContext,
): Promise<InstrumentSearchResult | null> {
  const found = await searchProviderResults(dataProvider, renamed.to, searchContext)
    .catch(logFailure("tickers.search", "Search for a renamed listing's new symbol failed", null));
  const row = found?.results.find((result) => result.symbol.toUpperCase() === renamed.to
    && canonicalExchange(result.exchange) === canonicalExchange(renamed.exchange));
  return row ? {
    ...row,
    searchAliases: [...new Set([
      ...(row.searchAliases ?? []),
      ...renamed.formerNames,
      renamed.from,
      `${renamed.from}${renamed.suffix}`,
      ...(renamed.suffixAliases ?? []).map((suffix) => `${renamed.from}${suffix}`),
      `${renamed.from}:${renamed.exchange}`,
      ...(renamed.exchangeAliases ?? []).map((venue) => `${renamed.from}:${venue}`),
    ])],
    formerName: renamedListingFormerLine(renamed),
  } : null;
}

/** Search's rows with the renamed listing's row first, in place of the row it already had of it and of its old symbol on the venue. */
function withRenamedListingRow(results: InstrumentSearchResult[], row: InstrumentSearchResult): InstrumentSearchResult[] {
  const venue = canonicalExchange(row.exchange);
  return [row, ...results.filter((result) => canonicalExchange(result.exchange) !== venue
    || (result.symbol.toUpperCase() !== row.symbol.toUpperCase() && !row.searchAliases?.includes(result.symbol.toUpperCase())))];
}

/** Whether a query is the start of a merged company's name, as the service matched it ("Golden Ocean"). */
function namesFormerIssuer(query: string, former: InstrumentSearchResult["formerIssuer"]): boolean {
  const asked = normalizeSearchText(query);
  return !!former?.name && asked.length > 0 && normalizeSearchText(former.name).startsWith(asked);
}

/**
 * A query naming a company that merged away ("Golden Ocean") lists the
 * company it merged into first (CMB.Tech's CMBT, the row the service added
 * for the old name), so it is the primary listing, though a leftover line of
 * the old company (GOLDEN OCEAN GROUP, GOGLC on BYMA) matches the name
 * better. The old company's lines follow it, each linked to it when its name
 * is the merged company's, so they say what it became; a line search cannot
 * link keeps its place below. Saved tickers keep theirs.
 */
function withSuccessorFirst<T extends TickerSearchCandidate>(items: T[], query: string): T[] {
  if (parseExplicitVenueQuery(query)) return items;
  const successor = items.find((item) => item.kind === "search" && !item.saved && item.instrumentClass === "equity"
    && namesFormerIssuer(query, item.result?.formerIssuer));
  const former = successor?.result?.formerIssuer;
  if (!successor || !former) return items;
  // The successor as the service names it beside a quote too, so both print the same line.
  const linked = { ...former, successor: former.successor ?? { symbol: successor.symbol, name: successor.result?.name ?? null } };
  const leftovers = items.filter((item) => item !== successor && item.kind === "search" && !item.saved
    && !item.result?.formerIssuer && companyNameExtraWords(former.name, item.result?.name) === 0);
  const at = items.findIndex((item) => item.kind === "search" && !item.saved);
  const rest = items.filter((item) => item !== successor && !leftovers.includes(item));
  return [
    ...rest.slice(0, at),
    successor,
    ...leftovers.map((item) => ({ ...item, result: { ...item.result!, formerIssuer: linked } })),
    ...rest.slice(at),
  ];
}

interface ResolveTickerSearchOptions {
  query?: string;
  activeTicker: string | null;
  tickers: ReadonlyMap<string, TickerRecord>;
  dataProvider: DataProvider;
  searchContext?: SearchRequestContext;
  includeNameCollisionHint?: boolean;
  /**
   * The query is the key of a saved row a list or badge shows: that row answers for it, never
   * the US listing the same bare symbol typed means (`savedAbroadForBareSymbol`).
   */
  savedRow?: boolean;
  /** Whether a typed US listing venue (NYSE, NASDAQ, AMEX, ARCA, BATS) matches peer US listing venues (never OTC). */
  allowPeerUsListingVenues?: boolean;
}

/** `NET:` asks which NET. `NET:N` narrows that list. `NET:XNYS` already names one. An index (`^VIX:`) is asked the same way. */
const LISTING_PICKER_QUERY = /^[A-Z0-9^][A-Z0-9.\-]{0,20}:$/;
const LISTING_CHOICE_QUERY = /^([A-Z0-9^][A-Z0-9.\-]{0,20}):([A-Z0-9.\-]*)$/;

function isListingPickerQuery(query: string): boolean {
  return LISTING_PICKER_QUERY.test(query.trim().toUpperCase());
}

/** `NET:` and `NET:N` name a symbol plus the exchange prefix still being typed. */
export function listingChoiceQuery(query: string): { symbol: string; suffix: string } | null {
  const match = LISTING_CHOICE_QUERY.exec(query.trim().toUpperCase());
  if (!match?.[1]) return null;
  return { symbol: match[1], suffix: match[2] ?? "" };
}

/** Search text for a ticker query. A trailing colon searches the symbol it qualifies. */
export function symbolSearchQuery(query: string): string {
  const trimmed = query.trim();
  if (!isListingPickerQuery(trimmed)) return trimmed;
  return trimmed.slice(0, -1).toUpperCase();
}

/** The symbol `resolveTickerSearch` looks a normalized query up as first, and the spellings it reads it in. */
function lookupSpelling(requested: string, tickers: ReadonlyMap<string, TickerRecord>) {
  // `NET:` lists NET's venues instead of settling on one.
  const pickListing = isListingPickerQuery(requested);
  const typed = symbolSearchQuery(requested);
  // A futures board code no security uses is its future (TTF is TTF=F), unless a saved ticker holds it.
  const future = pickListing || tickers.has(typed) ? null : bareFuturesCode(typed);
  // A currency pair is the one listing the service has for it, however it is written: EUR/USD and
  // JPY=X are EURUSD=X and USDJPY=X. USD-NGN and USDNGN, which a security could also be written as
  // (MNT-USD is a coin), are the pair only when nothing is listed under those letters.
  const pair = pickListing || future ? null : currencyPairSpelling(typed);
  // A coin pair written as crypto exchanges write it (BTC/GBP, or BTC/GBP:KRAKEN) is the crypto venue's BTC-GBP,
  // and what was typed when the venue has no such coin.
  const coin = pickListing || future || pair || tickers.has(typed) ? null : typedCoinPairListing(typed);
  const symbol = future?.symbol ?? coin?.symbol ?? (pair && !pair.ambiguous ? pair.symbol : typed);
  return { pickListing, typed, pair, coin, symbol };
}

/** The saved ticker a symbol names, as written or as a saved listing reads it. */
function savedTickerFor(
  symbol: string,
  tickers: ReadonlyMap<string, TickerRecord>,
  allowPeerUsListingVenues = false,
): TickerRecord | null {
  const exact = tickers.get(symbol);
  if (exact) return exact;
  const validTickers = Array.from(tickers.values()).filter((ticker) => portfolioExchange(ticker.metadata) !== null);
  return findExactTickerSearchMatch(createLocalTickerSearchCandidates(validTickers), symbol, { allowPeerUsListingVenues })?.ticker
    ?? null;
}

/**
 * The saved ticker a query names as `resolveTickerSearch` reads it, with no
 * source asked: `JPM US Equity` is JPM, `BRK/B` BRK-B, `TTF` its future TTF=F.
 * Null when none is saved, or for `NET:`, which asks for a choice of listings.
 */
export function savedTickerForQuery(query: string, tickers: ReadonlyMap<string, TickerRecord>): TickerRecord | null {
  const requested = normalizeTickerInput(null, query);
  if (!requested) return null;
  const { pickListing, symbol } = lookupSpelling(requested, tickers);
  return pickListing ? null : savedTickerFor(symbol, tickers);
}

export async function resolveTickerSearch(options: ResolveTickerSearchOptions): Promise<ResolvedTickerSearch | null> {
  const requested = normalizeTickerInput(options.activeTicker, options.query);
  if (!requested) return null;
  const home = options.savedRow || options.dataProvider.knownUsStock?.(requested) ? null : await readMajorJapaneseName(requested);
  if (home) return resolveTickerSymbol(home.listings[0]!.key, options, null);
  const renamed = renamedListingFor(requested);
  if (renamed) return resolveTickerSymbol(renamedListingSymbol(renamed), options, null);
  const { pickListing, typed, pair, coin, symbol } = lookupSpelling(requested, options.tickers);
  const literal = resolveTickerSymbol(symbol, options, pickListing ? requested : null);
  const alternatives = pickListing ? [] : [...dottedVenueQueries(symbol), ...pair?.ambiguous ? [pair.symbol] : [], ...coin ? [typed] : []];
  // A listing suffix search does not carry (CEZ.PR) is read from its own quote, as `quote` reads it.
  const quoted = !pickListing && tickerHasListingSuffix(symbol) && !parsePublicTickerKey(symbol).exchange;
  // Most input has no venue code to retry: hand back the literal lookup
  // itself, so it settles no later than it did before the retry existed.
  if (alternatives.length === 0 && !quoted) return literal;
  // A spelling search was too busy to answer is no miss: the others still get
  // their turn, and only when none resolves does the lookup say search was busy.
  let busy: ProviderBusyError | null = null;
  const unlessBusy = (lookup: Promise<ResolvedTickerSearch | null>) => lookup.catch((error: unknown) => {
    if (!isProviderBusy(error)) throw error;
    busy ??= error;
    return null;
  });
  return unlessBusy(literal).then(async (resolved) => {
    for (const alternative of resolved ? [] : alternatives) {
      const match = await unlessBusy(resolveTickerSymbol(alternative, options, null));
      if (match) return match;
    }
    const found = resolved ?? (quoted ? await quotedSuffixListing(symbol, options) : null);
    if (!found && busy) throw busy;
    return found;
  });
}

/** As long as a search source gets: past it, the key reads as unmatched. */
const SUFFIX_QUOTE_TIMEOUT_MS = 5_000;

/**
 * A suffixed listing (CEZ.PR, PETR4.SA, VOLV-B.ST) that search does not list,
 * vouched for by its own quote: the quote answers for that key, prices it, and
 * names a venue the suffix belongs to. This is how `quote` and opening the
 * key from the command bar read it, so adding it to a watchlist, a portfolio
 * or the first-run positions takes the same listing.
 */
async function quotedSuffixListing(
  symbol: string,
  { dataProvider, searchContext }: ResolveTickerSearchOptions,
): Promise<ResolvedTickerSearch | null> {
  // No source prices the key, or none answers in time: it stays unmatched.
  const quote = await settleWithin(dataProvider.getQuote(symbol, "", {
    brokerId: searchContext?.brokerId,
    brokerInstanceId: searchContext?.brokerInstanceId,
  }), SUFFIX_QUOTE_TIMEOUT_MS);
  if (!quote) return null;
  const exchange = canonicalExchange(quote.listingExchangeName || quote.exchangeName);
  if (!exchange || normalizeTickerSymbol(quote.symbol || "") !== symbol
    || !Number.isFinite(quote.price) || quote.price === 0
    || listingSuffixConflictsWithExchange(symbol, exchange)) return null;
  return {
    kind: "provider",
    symbol,
    result: {
      providerId: dataProvider.id,
      symbol,
      name: quote.name?.trim() || symbol,
      exchange,
      currency: quote.currency || undefined,
      type: quote.instrumentType || "",
    },
    quote,
  };
}

/** A search row for an index, as the service types one. */
const isIndexRow = (result: InstrumentSearchResult | undefined) => /^\s*index\s*$/i.test(result?.type ?? "");

async function resolveTickerSymbol(
  symbol: string,
  { query, tickers, dataProvider, searchContext, savedRow, includeNameCollisionHint, allowPeerUsListingVenues = false }: ResolveTickerSearchOptions,
  /** The `NET:` text that asked for every venue, or null to settle on one. */
  pickerQuery: string | null,
): Promise<ResolvedTickerSearch | null> {
  const local = savedTickerFor(symbol, tickers, allowPeerUsListingVenues);
  if (local) {
    const contracts = new Map((local.metadata.broker_contracts ?? []).flatMap((brokerContract) => {
      const key = searchContractKey({ brokerContract, type: local.metadata.assetCategory || "" });
      return key ? [[key, brokerContract] as const] : [];
    }));
    if (contracts.size > 1) throw new AmbiguousContractError(symbol,
      [...contracts.values()].map((contract) => tickerInstrumentLabel(local.metadata.ticker, contract)));
  }
  // A bare symbol is its US listing whenever it has one (`savedAbroadForBareSymbol`): a row abroad saved under it
  // (SHEL on LSE, from SHEL.L) gives way to the US row saved beside it, else to search's US listing. A row's
  // own key, opened from the row, is never read as typed.
  const abroad = !pickerQuery && !savedRow && !!local && savedAbroadForBareSymbol(symbol, local);
  const savedUs = abroad ? savedUsListingOf(symbol, tickers.values()) : null;
  const checkCollision = includeNameCollisionHint && !pickerQuery && !savedRow && !searchContext?.brokerId
    && !searchContext?.brokerInstanceId && !!query && query.trim().toUpperCase() === symbol && isBareNameCollisionQuery(query);
  const withHint = async (resolution: ResolvedTickerSearch, exact: TickerSearchCandidate | undefined,
    rows?: TickerSearchCandidate[]): Promise<ResolvedTickerSearch> => {
    if (!checkCollision || !exact) return resolution;
    const searched = rows ? null : await searchProviderResults(dataProvider, symbol,
      { ...searchContext, limit: Math.max(searchContext?.limit ?? 0, LISTING_SEARCH_LIMIT) }).catch(() => null);
    const candidates = rows ?? (searched ? createProviderTickerSearchCandidates(searched.results, tickers) : []);
    const match = await largerTickerNameMatch(symbol, exact, candidates, dataProvider);
    return match ? { ...resolution, nameCollisionHint: match.hint } : resolution;
  };
  if (savedUs) return withHint({ kind: "local", symbol: savedUs.metadata.ticker, ticker: savedUs },
    checkCollision ? createLocalTickerSearchCandidates([savedUs])[0] : undefined);
  // A saved symbol keeps its company. The colon still offers the others.
  let saved: ResolvedTickerSearch | null = local ? { kind: "local", symbol: local.metadata.ticker, ticker: local } : null;
  if (saved && !pickerQuery && !abroad) return withHint(saved,
    checkCollision ? createLocalTickerSearchCandidates([local!])[0] : undefined);

  const { results, busy } = await searchProviderResults(dataProvider, symbol, searchContext);
  const providerItems = createProviderTickerSearchCandidates(results, tickers);
  const literalMatches = providerItems.filter((item) => normalizeTickerSymbol(item.symbol) === symbol);
  let matches = literalMatches.length ? literalMatches
    : providerItems.filter((item) => findExactTickerSearchMatch([item], symbol, { allowPeerUsListingVenues }));
  const requestedExchange = parsePublicTickerKey(symbol).exchange;
  if (allowPeerUsListingVenues && requestedExchange && matches.length > 1) {
    const exactVenue = matches.filter((item) => item.result && canonicalExchange(listingExchange(item.result)) === requestedExchange);
    if (exactVenue.length > 0) matches = exactVenue;
  }
  // A code search lists only with its venue's suffix is that listing when it is an index (XU100 is the BIST 100,
  // listed as XU100.IS) or the only line: BMW, listed as BMW.DE and BMW.F, stays a code no listing is written as.
  if (!matches.length && !parsePublicTickerKey(symbol).exchange && !tickerHasListingSuffix(symbol)) {
    const suffixed = providerItems.filter((item) => item.result
      && listingSuffixVenue(item.symbol, listingExchange(item.result))?.symbol === symbol);
    const indices = suffixed.filter((item) => isIndexRow(item.result));
    matches = indices.length ? indices : suffixed.length === 1 ? suffixed : [];
  }
  // An index's name typed as one word is that index: BIST100 is the BIST 100 (XU100.IS).
  if (!matches.length && !parsePublicTickerKey(symbol).exchange && /\d/.test(symbol)) {
    matches = providerItems.filter((item) => isIndexRow(item.result)
      && (item.result?.name ?? "").replace(/\s+/g, "").toUpperCase() === symbol);
  }
  if (abroad) {
    // A US line that stopped trading (SOL's Emeren Group) never takes the symbol from a row saved abroad.
    const us = matches.filter((item) => isUsListingExchange(listingExchange(item.result!)) && stillTrades(item.result!));
    // No US listing that trades: the row abroad is the symbol's.
    if (us.length === 0) return saved;
    matches = us;
    saved = null;
  }
  let exactMatch = matches[0];
  if (!exactMatch?.result) {
    // Nothing matched while a source was too busy to answer: that is no answer, not a miss.
    if (busy && !saved) throw new ProviderBusyError(SEARCH_BUSY_MESSAGE);
    return saved;
  }

  const contracts = new Set(matches.map((item) => item.contractKey).filter(Boolean));
  if (contracts.size > 1 || (contracts.size && matches.some((item) => !item.contractKey))) {
    throw new AmbiguousContractError(symbol, matches.map((item) => tickerInstrumentLabel(item.symbol, item.result?.brokerContract)));
  }
  const listings = new Set(matches.map((item) => publicTickerKey(item.symbol, listingExchange(item.result!))));
  // A line the service marks as a company's home leads the choices: YAR is Yara on Oslo before Americold's German lines.
  const homeFirst = [...matches.filter((item) => item.result?.homeListing === true), ...matches.filter((item) => item.result?.homeListing !== true)];
  const choices = new Set(homeFirst.map((item) => publicTickerKey(item.symbol, listingExchange(item.result!))));
  const ambiguity = (query: string) => new AmbiguousTickerError(query, [...choices], Object.fromEntries(matches.map((item) => [
    publicTickerKey(item.symbol, listingExchange(item.result!)), listingChoiceName(item.result!),
  ])), Object.fromEntries(matches.flatMap((item) => {
    const withdrawal = parseListingWithdrawal(item.result!.withdrawal);
    return withdrawal ? [[publicTickerKey(item.symbol, listingExchange(item.result!)), withdrawal]] : [];
  })), Object.fromEntries(matches.flatMap((item) => typeof item.result!.companyId === "string" && item.result!.companyId
    ? [[publicTickerKey(item.symbol, listingExchange(item.result!)), item.result!.companyId]] : [])),
  matches.filter((item) => item.result!.homeListing === true).map((item) => publicTickerKey(item.symbol, listingExchange(item.result!))),
  Object.fromEntries(matches.flatMap((item) => {
    const aliases = otherNamesOf(item.result!);
    return aliases.length > 0 ? [[publicTickerKey(item.symbol, listingExchange(item.result!)), aliases]] : [];
  })));
  if (pickerQuery && listings.size > 1) throw ambiguity(pickerQuery);
  // A code that names several venues (TSE) the symbol trades on more than one of is a choice.
  if (!saved && isSharedExchangeCode(typedExchangeCode(symbol))
    && new Set(matches.map((item) => canonicalExchange(listingExchange(item.result!)))).size > 1) throw ambiguity(symbol);
  if (saved) return saved;
  if (listings.size > 1 && !parsePublicTickerKey(symbol).exchange && !tickerHasListingSuffix(symbol)) {
    // Search order is relevance, not a canonical listing identifier. Align bare
    // symbols with the quote source only when it supplies the exact identity.
    let verified: TickerSearchCandidate[] = [];
    try {
      const quote = await dataProvider.getQuote(symbol, "", {
        brokerId: searchContext?.brokerId,
        brokerInstanceId: searchContext?.brokerInstanceId,
      });
      const exchange = canonicalExchange(quote.listingExchangeName || quote.exchangeName);
      const currency = resolveCurrencyUnit(quote.currency).currency;
      const ended = quote.delisting;
      const live = ended ? liveHomeLine(homeFirst) : null;
      if (live) {
        verified = [live];
      } else if (ended) {
        // The symbol's own quote is a US listing that no longer trades (a bare FRC, whose
        // venue is not on record): it is the run search offers with the same last session.
        verified = matches.filter((item) => item.result?.delisting?.lastTradeDate === ended.lastTradeDate);
      } else if (exchange && currency && Number.isFinite(quote.price) && quote.price !== 0
        && Number.isFinite(quote.lastUpdated) && quote.lastUpdated > 0) {
        const sameSecurity = matches.filter((item) => {
          const result = item.result!;
          const candidateCurrency = resolveCurrencyUnit(result.currency).currency;
          return (!candidateCurrency || candidateCurrency === currency)
            && findExactTickerSearchMatch([{ label: quote.symbol, right: exchange, instrumentType: quote.instrumentType }], item.symbol)
            && (!isCryptoInstrumentType(result.type) || quote.price > 0);
        });
        verified = quotedListings(sameSecurity, exchange).map((item) => ({ ...item, result: { ...item.result!, currency } }));
      }
    } catch (error) {
      logFailure("tickers-search", "Could not verify default listing")(error);
    }
    if (new Set(verified.map((item) => publicTickerKey(item.symbol, listingExchange(item.result!)))).size !== 1) {
      throw ambiguity(symbol);
    }
    exactMatch = verified[0]!;
    const chosen = publicTickerKey(exactMatch.symbol, listingExchange(exactMatch.result!));
    return withHint({ kind: "provider", symbol: exactMatch.symbol, result: exactMatch.result!,
      otherListings: [...listings].filter((key) => key !== chosen) }, exactMatch, providerItems);
  }

  return withHint({
    kind: "provider",
    symbol: exactMatch.symbol,
    result: exactMatch.result!,
  }, exactMatch, providerItems);
}

/**
 * The listings a bare symbol's own quote is on: those on the venue it names.
 * The US exchanges share one symbol namespace, so a quote on any of them is
 * the symbol's one US listing, whichever venue the feed labels it with (ET's
 * NYSE line comes back as NYSE American).
 */
function quotedListings(items: TickerSearchCandidate[], exchange: string): TickerSearchCandidate[] {
  const venue = (item: TickerSearchCandidate) => canonicalExchange(listingExchange(item.result!));
  const named = items.filter((item) => venue(item) === exchange);
  if (named.length > 0 || !isUsListingExchange(exchange)) return named;
  return items.filter((item) => isUsListingExchange(venue(item)));
}

/** Whether a search row's listing still trades: search names no last session for it, nor a withdrawal. */
function stillTrades(result: InstrumentSearchResult): boolean {
  return !result.delisting && !parseListingWithdrawal(result.withdrawal);
}

/**
 * The line a bare symbol whose own quote stopped trading stands for instead:
 * a company's home line that still trades under it, the first in the order
 * the choices are listed. A listing that stopped trading counts only when no
 * such line answers, so SOL, whose NYSE line (Emeren Group) last traded on 12
 * Dec 2025, is Washington H. Soul Pattinson on ASX, as the command bar leads
 * with it. A line no service marks as a company's home (a German regional
 * venue, Hampton Financial's HFC in Toronto) never takes the symbol from the
 * company that stopped: `quote HFC` still says it became DINO.
 */
function liveHomeLine(matches: readonly TickerSearchCandidate[]): TickerSearchCandidate | null {
  return matches.find((item) => item.result?.homeListing === true && stillTrades(item.result)) ?? null;
}

/** The venue a search row is a listing on: the primary exchange when a broker routes through SMART. */
export function listingExchange(result: InstrumentSearchResult): string {
  return result.exchange === "SMART" ? result.primaryExchange || result.exchange
    : result.exchange || result.primaryExchange || "";
}

function buildProviderHints(
  searchResults: InstrumentSearchResult[],
  localTickers: ReadonlyMap<string, TickerRecord>,
): {
  results: Map<string, InstrumentSearchResult>;
  ranks: Map<string, number>;
  popularity: Map<string, number>;
  listings: Map<string, InstrumentSearchResult>;
} {
  const results = new Map<string, InstrumentSearchResult>();
  const ranks = new Map<string, number>();
  const popularity = new Map<string, number>();
  const listings = new Map<string, InstrumentSearchResult>();
  for (const [rank, result] of searchResults.entries()) {
    const symbol = getSearchResultSymbol(result);
    if (!ranks.has(symbol)) ranks.set(symbol, rank);
    // A saved second listing is keyed with its venue (SAP:XETR); it takes
    // that venue's place instead of the end of the issuer's listings.
    const listingKey = publicTickerKey(symbol, listingExchange(result));
    if (listingKey !== symbol && !ranks.has(listingKey)) ranks.set(listingKey, rank);
    if (listingKey !== symbol && !listings.has(listingKey) && !searchContractKey(result)) listings.set(listingKey, result);
    const score = searchResultPopularity(result);
    if (score != null) popularity.set(symbol, Math.max(score, popularity.get(symbol) ?? score));
    const existing = results.get(symbol);
    const localTicker = localTickers.get(symbol);
    const preferredExchange = localTicker ? (portfolioExchange(localTicker.metadata) ?? undefined) : undefined;
    if (
      !existing
      || getProviderHintScore(result, preferredExchange) > getProviderHintScore(existing, preferredExchange)
    ) {
      results.set(symbol, result);
    }
  }
  return { results, ranks, popularity, listings };
}

/** Older servers and other providers send no popularity; ignore anything else malformed. */
function searchResultPopularity(result: InstrumentSearchResult): number | undefined {
  return typeof result.popularity === "number" && Number.isFinite(result.popularity) ? result.popularity : undefined;
}

interface ProviderSearch {
  results: InstrumentSearchResult[];
  /** Why the typed text itself went unanswered, whatever its other spellings found. */
  failure?: Error;
  /** A spelling went unanswered because a source was busy, so an empty list may not mean nothing matches. */
  busy: ProviderBusyError | null;
  /** Why a spelling went unanswered when the data service could not be reached (offline, a hung connection). */
  unreachable: unknown;
}

async function searchProviderResults(
  dataProvider: DataProvider,
  rawQuery: string,
  searchContext?: SearchRequestContext,
  onPartial?: (results: InstrumentSearchResult[]) => void,
  /** Also look for the funds of a sector word, for a list of matches rather than one resolved symbol. */
  withThemeFunds = false,
  trackIncomplete = false,
): Promise<ProviderSearch> {
  const assetClass = parseAssetClassQuery(rawQuery);
  const query = assetClass?.symbolQuery ?? rawQuery;
  // The variants are independent lookups of the same words, so they run
  // together. Awaited in turn they multiplied every per-source timeout by the
  // number of spellings tried. Their rows list in the order the spellings
  // are, not as they arrive. Only keyword-tagged whole-query matches lead
  // the spelling answers; a loose name match must not displace an exact listing.
  const searchQueries = providerSearchQueries(rawQuery);
  const answers: InstrumentSearchResult[][] = searchQueries.map(() => []);
  const wholeIndex = assetClass && (assetClass.code === "ETF" || assetClass.code === "FUND")
    ? searchQueries.findIndex((asked) => sameSearchText(asked, rawQuery)) : -1;
  const taggedWhole = (result: InstrumentSearchResult) =>
    searchResultKeywords(result)?.some((keyword) => sameSearchText(keyword, rawQuery)) ?? false;
  // A later source can send back a richer version of a row already recorded;
  // it replaces the row in its place, so an upgrade does not reorder the list.
  const upgrades = new Map<string, InstrumentSearchResult>();
  // A sector word's funds, which lead, and a market symbol verified by its quote, which follows (both below).
  let leading: InstrumentSearchResult[] = [];
  let verified: InstrumentSearchResult[] = [];
  const byKey = new Map<string, InstrumentSearchResult>();
  const merge = () => {
    const named = new Map<string, InstrumentSearchResult>();
    const whole = answers[wholeIndex] ?? [];
    const ordered = [
      ...whole.filter(taggedWhole),
      ...answers.flatMap((rows, index) => index === wholeIndex ? [] : rows),
      ...whole.filter((result) => !taggedWhole(result)),
      ...verified,
    ];
    for (const result of ordered) {
      const key = buildProviderSearchResultKey(result);
      if (!named.has(key)) named.set(key, upgrades.get(key) ?? result);
    }
    byKey.clear();
    for (const result of leading) {
      const key = buildProviderSearchResultKey(result);
      if (!byKey.has(key)) byKey.set(key, result);
    }
    // A row both found keeps the funds' place and the name search's richer version of it (its theme).
    for (const [key, result] of named) byKey.set(key, result);
  };
  let failure: Error | undefined;
  let busy: ProviderBusyError | null = null;
  let unreachable: unknown = null;
  const ask = async (searchQuery: string, index: number) => {
    try {
      const results = await dataProvider.search(searchQuery, {
        ...searchContext,
        // The typed text is asked first. A guess at another spelling that goes unanswered (BRK-B beside
        // BRK.B) says nothing about the rows the text itself found.
        ...(trackIncomplete ? { onIncomplete: (error: Error) => { if (index === 0) failure = error; } } : {}),
        ...(onPartial
          ? {
            onPartial: (upgraded: InstrumentSearchResult[]) => {
              answers[index] = upgraded;
              for (const result of upgraded) upgrades.set(buildProviderSearchResultKey(result), result);
              merge();
              onPartial([...byKey.values()]);
            },
          }
          : {}),
      });
      answers[index] = results;
      merge();
    } catch (error) {
      if (answeredNothingFound(error)) return;
      if (index === 0) failure = error instanceof Error ? error : new Error("Search failed", { cause: error });
      if (isNetworkFailure(error)) unreachable ??= error;
      else if (isProviderBusy(error)) busy ??= error;
      else logFailure("tickers-search", "Could not search ticker spelling")(error);
    }
  };
  // A share class written without its mark (BRKB for BRK.B) is guessed at beside the symbol's own search, unless the
  // symbol is known to be a US stock: NVDA is Nvidia, and NVD-A and NVD.A are two more searches for nothing.
  const notAsked = dataProvider.knownUsStock?.(query) ? new Set(compactShareClassAliases(query)) : new Set<string>();
  await Promise.all(searchQueries.map((searchQuery, index) => notAsked.has(searchQuery) ? null : ask(searchQuery, index)));

  // Catalogues can omit exact market symbols or return a crypto pair from a
  // different venue. Verify the requested quote before accepting an alias.
  const futureSymbol = assetClass?.code === "FUT" ? assetClassMarketSymbol(assetClass)
    : !assetClass ? futuresContractByCode(query)?.symbol : null;
  const exactQuery = futureSymbol ?? query;
  const requested = parsePublicTickerKey(normalizeTickerSymbol(exactQuery));
  const possibleCryptoPair = /^[A-Z0-9]{1,15}-[A-Z]{3,5}$/.test(requested.symbol);
  if ((isExplicitMarketSymbol(exactQuery) || possibleCryptoPair)
    && !findExactTickerSearchMatch([...byKey.values()].map((result) => ({
      label: getSearchResultSymbol(result), instrumentType: result.type, right: result.exchange,
    })), exactQuery)) {
    const { symbol, exchange } = requested;
    const marketType = /=F$/.test(symbol) ? "FUTURE"
      : /^(?:[A-Z]{3}(?:\/[A-Z]{3}|(?:[A-Z]{3})?=X))$/.test(symbol) ? "CURRENCY"
      : /^\^[A-Z0-9.-]+$/.test(symbol) ? "INDEX" : null;
    if (marketType || possibleCryptoPair) {
      try {
        const quote = await dataProvider.getQuote(symbol, exchange);
        const type = isCryptoInstrumentType(quote.instrumentType) ? quote.instrumentType : marketType;
        if (Number.isFinite(quote.price) && quote.price !== 0
          && Number.isFinite(quote.lastUpdated) && quote.lastUpdated > 0
          && quote.currency?.trim()
          && type
          && (!isCryptoInstrumentType(type) || quote.price > 0)
          && (!exchange || canonicalExchange(quote.listingExchangeName || quote.exchangeName) === exchange)
          && (possibleCryptoPair ? normalizeTickerSymbol(quote.symbol) === symbol
            : findExactTickerSearchMatch([{ label: quote.symbol }], symbol))) {
          verified = [{
            providerId: quote.providerId || dataProvider.id,
            symbol,
            name: quote.name || symbol,
            exchange: exchange || quote.listingExchangeName || quote.exchangeName || "",
            currency: quote.currency,
            type,
          }];
          merge();
        }
      } catch (error) {
        logFailure("tickers-search", "Could not verify market symbol")(error);
      }
    }
  }

  // A sector word ("defense", which the server answers with rows tagged with it) lists its small companies by
  // name; the server orders "defense ETF" by size, which a name search does not. Those funds lead the list.
  // So do they when the funds are asked for by name: "defense etf" searches "defense", whose answer holds
  // only the few funds tagged with it (not ITA), and "gold miners etf" a phrase no symbol is.
  const fundsAsked = assetClass?.code === "ETF" || assetClass?.code === "FUND";
  const theme = withThemeFunds && (!assetClass || fundsAsked)
    && (themeQueryWord([...byKey.values()], query) || (fundsAsked && /\s/.test(query.trim())));
  if (theme) {
    try {
      // "spot bitcoin ETF" was asked whole above, and its answer is these funds: not asked twice.
      const themeQuery = `${query.trim()} ETF`;
      const askedAt = searchQueries.findIndex((asked) => sameSearchText(asked, themeQuery));
      const { onPartial: _ignored, ...context } = searchContext ?? {};
      leading = askedAt >= 0 ? answers[askedAt]! : await dataProvider.search(themeQuery, context);
      merge();
    } catch (error) {
      logFailure("tickers-search", "Could not search theme funds")(error);
    }
  }

  // Listings are named in Latin letters, and a source can fail on a name typed in another script (任天堂)
  // every time it is asked: nothing found for it is no answer to wait for and ask again.
  return { results: [...byKey.values()], failure, busy: hasNonLatinLetters(query) ? null : busy, unreachable };
}

/** Two search texts the server answers alike: its search ignores case and runs of spaces. */
function sameSearchText(left: string, right: string): boolean {
  const key = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();
  return key(left) === key(right);
}

/**
 * The searches a lookup of `rawQuery` asks the sources for: its spellings (BRK.B,
 * BRK-B), and the future a board code or an asset class names. A list of symbols
 * asks for all of them at once beforehand (`batchedListLookups`).
 */
export function providerSearchQueries(rawQuery: string): string[] {
  // "ES FUT" looks up ES, and ES=F as well: the catalogue answers a bare root
  // with stocks only. The ranking keeps the futures.
  const assetClass = parseAssetClassQuery(rawQuery);
  const query = assetClass?.symbolQuery ?? rawQuery;
  const marketSymbol = assetClass ? assetClassMarketSymbol(assetClass) : null;
  const searchQueries = buildProviderSearchQueries(query);
  if (marketSymbol && !searchQueries.includes(marketSymbol)) searchQueries.push(marketSymbol);
  // Words before ETF or FUND name a kind of fund as well as a name ("bitcoin ETF", "spot ether ETF"), which
  // the server answers whole with the funds of that kind. merge() promotes its keyword-tagged rows.
  if (assetClass && (assetClass.code === "ETF" || assetClass.code === "FUND") && /\p{L}{2}/u.test(query)) {
    const whole = rawQuery.trim().replace(/\s+/g, " ");
    if (!searchQueries.includes(whole)) searchQueries.unshift(whole);
  }
  // A futures board code also finds its future, which the catalogue files under
  // the continuous symbol only: NG finds NovaGold and NG=F.
  const boardFuture = assetClass ? null : futuresContractByCode(query)?.symbol;
  if (boardFuture && !searchQueries.includes(boardFuture)) searchQueries.push(boardFuture);
  return searchQueries;
}

function buildProviderSearchQueries(query: string): string[] {
  const trimmedQuery = query.trim();
  if (!trimmedQuery) return [];
  const explicitVenue = parseExplicitVenueQuery(trimmedQuery);
  if (explicitVenue) {
    const base = /^[A-Za-z0-9.^=\-/]+$/.test(explicitVenue.baseQuery)
      ? explicitVenue.baseQuery.toUpperCase()
      : explicitVenue.baseQuery;
    return [...new Set([`${base}:${explicitVenue.typedCode}`, base])];
  }
  const qualified = parsePublicTickerKey(trimmedQuery);
  if (qualified.exchange) return [trimmedQuery.toUpperCase(), qualified.symbol];
  if (tickerHasListingSuffix(trimmedQuery.toUpperCase())) return [trimmedQuery.toUpperCase()];

  const symbolLike = /^[A-Za-z0-9.^=\-/]+$/.test(trimmedQuery);
  const queries = new Set<string>();

  if (!symbolLike) queries.add(trimmedQuery);
  for (const alias of buildSymbolAliases(trimmedQuery)) queries.add(alias);
  for (const alias of compactShareClassAliases(trimmedQuery)) queries.add(alias);
  queries.add(trimmedQuery);
  return [...queries].slice(0, 4);
}

/** The share-class spellings a four or five letter code with a class letter at its end may be (NVDA: NVD-A, NVD.A). */
function compactShareClassAliases(query: string): string[] {
  const normalized = normalizeTickerSymbol(query);
  if (!/^[A-Z]{4,5}$/.test(normalized)) return [];
  const shareClass = normalized.slice(-1);
  if (!SHARE_CLASS_SUFFIXES.has(shareClass)) return [];
  const base = normalized.slice(0, -1);
  if (base.length < 2) return [];
  return [`${base}-${shareClass}`, `${base}.${shareClass}`];
}

function buildProviderSearchResultKey(result: InstrumentSearchResult): string {
  return searchInstrumentKey(result);
}

function buildProviderCandidateId(result: InstrumentSearchResult, symbol: string): string {
  return [
    "search",
    normalizeTickerSymbol(symbol),
    normalizeSearchText(result.exchange || result.primaryExchange || result.type || ""),
    normalizeSearchText(result.currency || ""),
    typeof result.providerId === "string" ? normalizeSearchText(result.providerId) : "",
    searchContractKey(result),
  ].filter(Boolean).join(":");
}

function getProviderHintRichness(result: InstrumentSearchResult): number {
  let score = 0;
  if (result.name) score += Math.min(120, result.name.length);
  if (result.exchange) score += 60;
  if (result.primaryExchange) score += 40;
  if (result.currency) score += 20;
  return score;
}

function resultVenues(result: InstrumentSearchResult): string[] {
  return [
    result.exchange,
    result.primaryExchange,
    result.brokerContract?.exchange,
    result.brokerContract?.primaryExchange,
  ].map((exchange) => canonicalExchange(exchange)).filter(Boolean);
}

/** A result that names a listing venue, none of them the saved one. Broker
 * routing (SMART) names no venue. */
function isOtherVenue(result: InstrumentSearchResult, savedExchange: string): boolean {
  if (savedExchange === "SMART") return false;
  const venues = resultVenues(result).filter((exchange) => exchange !== "SMART");
  return venues.length > 0 && !venues.includes(savedExchange);
}

function getProviderHintScore(result: InstrumentSearchResult, preferredExchange?: string): number {
  const canonicalPreferredExchange = canonicalExchange(preferredExchange);
  const matchesPreferredExchange = !!canonicalPreferredExchange
    && resultVenues(result).includes(canonicalPreferredExchange);
  return getProviderHintRichness(result) + (matchesPreferredExchange ? 10_000 : 0);
}

/** The names the row's company answers to besides its own: those the service sent it for and the name it had before. */
export function otherNamesOf(result: InstrumentSearchResult): string[] {
  const names = [...searchResultNames(result) ?? [], ...typeof result.formerName === "string" ? [result.formerName] : []]
    .map((name) => name.trim()).filter(Boolean);
  return [...new Set(names)];
}

/** The names the service sent the row for, without the symbol spellings; older servers send none. */
function searchResultNames(result: InstrumentSearchResult): string[] | undefined {
  const names = Array.isArray(result.searchAliases)
    ? result.searchAliases.filter((alias): alias is string => typeof alias === "string" && !!alias.trim())
    : [];
  return names.length > 0 ? names : undefined;
}

/** Older servers send none; anything malformed is ignored. */
function searchResultKeywords(result: InstrumentSearchResult): string[] | undefined {
  const keywords = Array.isArray(result.searchKeywords)
    ? result.searchKeywords.filter((keyword): keyword is string => typeof keyword === "string" && !!keyword.trim())
    : [];
  return keywords.length > 0 ? keywords : undefined;
}

function assignTickerSearchCategories<T extends TickerSearchCandidate>(items: T[], query: string): T[] {
  let assignedPrimaryListing = false;
  const explicitVenue = parseExplicitVenueQuery(query);

  return items.map((item) => {
    if (explicitVenue && !matchesExplicitVenue(item, explicitVenue)) {
      return { ...item, category: OTHER_VENUES_CATEGORY, otherVenue: true as const };
    }
    // A company the theme's funds hold is not another listing of the one searched for, nor a saved row the query
    // names: it is related, whether its listing is saved or not.
    if (item.instrumentClass === "equity" && answersOnlyByKeyword(item, query)) {
      return { ...item, category: "Related" };
    }
    if (item.saved || item.kind === "ticker") {
      if (item.instrumentClass !== "fund" && item.instrumentClass !== "derivative") {
        assignedPrimaryListing = true;
      }
      return { ...item, category: "Saved" };
    }
    if (item.instrumentClass === "fund" || item.instrumentClass === "derivative") {
      return { ...item, category: "Funds & Derivatives" };
    }
    // A fund's indicative value (^ARKK-IV) or a crypto venue's token or perpetual on a fund names no listing of its own.
    if (item.kind === "search" && (isIndicativeValueListing(item.symbol, item.result?.type) || isCryptoVenueCopy(item.result?.type, item.result?.name))) {
      return { ...item, category: "Other Matches" };
    }
    if (!assignedPrimaryListing) {
      assignedPrimaryListing = true;
      return { ...item, category: "Primary Listing" };
    }
    return { ...item, category: "Other Listings" };
  }) as T[];
}

/**
 * A query that names a company lists the company's listings before the
 * mutual funds that carry its name: "banorte" is GFNORTEO (Grupo Financiero
 * Banorte) and its other lines first, then the four Banorte Siefore pension
 * funds search ranked above it. Only when the primary listing's name holds
 * every word of the query and every fund ranked above it is a mutual fund: a
 * future or an ETF the query names keeps its lead (GC=F for "gold", LIT for
 * "lithium", Fidelity's ETFs for "fidelity"). Only the primary listing and
 * the lines under its own name move: another company's listing keeps its
 * place behind the funds.
 */
function companyListingsFirst<T extends TickerSearchCandidate>(items: T[], query: string): T[] {
  const primary = items.findIndex((item) => item.category === "Primary Listing");
  const firstFund = items.findIndex((item) => item.category === "Funds & Derivatives");
  if (primary < 0 || firstFund < 0 || firstFund > primary) return items;
  const ahead = items.slice(0, primary).filter((item) => item.category === "Funds & Derivatives");
  if (!ahead.every((item) => /mutual\s*fund/i.test(item.instrumentType ?? item.result?.type ?? ""))) return items;
  const wanted = normalizeSearchText(query).split(" ").filter(Boolean);
  const lead = items[primary]!;
  const leadName = normalizeSearchText(lead.result?.name ?? lead.ticker?.metadata.name ?? lead.detail ?? "");
  if (!wanted.length || !wanted.every((word) => ` ${leadName} `.includes(` ${word} `))) return items;
  const listings = items.filter((item) => item === lead || (item.category === "Other Listings"
    && normalizeSearchText(item.result?.name ?? item.ticker?.metadata.name ?? item.detail ?? "") === leadName));
  const before = items.slice(0, firstFund).filter((item) => !listings.includes(item));
  const rest = items.slice(firstFund).filter((item) => !listings.includes(item));
  return [...before, ...listings, ...rest];
}

function limitTickerSearchCandidates<T extends TickerSearchCandidate>(
  items: T[],
  totalLimit: number,
  savedLimit: number,
): T[] {
  const limited: T[] = [];
  let savedCount = 0;

  for (const item of items) {
    if (limited.length >= totalLimit) break;
    if (item.category === "Saved") {
      if (savedCount >= savedLimit) continue;
      savedCount += 1;
    }
    limited.push(item);
  }

  return limited;
}

function resolveLocalSearchName(ticker: TickerRecord, hint?: InstrumentSearchResult): string {
  if (hint?.name && isLowQualityTickerName(ticker.metadata.name, ticker.metadata.ticker)) {
    return hint.name;
  }
  return ticker.metadata.name;
}

/** Whether a ticker search query explicitly asks for option contracts ("AAPL OPT" or an OCC symbol). */
export function queryRequestsOptionContracts(query: string): boolean {
  const trimmed = query.trim();
  return parseAssetClassQuery(trimmed)?.code === "OPT" || parseOptionTicker(parsePublicTickerKey(trimmed).symbol) != null;
}

function isOptionTickerRecord(ticker: TickerRecord): boolean {
  return isOptionType(ticker.metadata.assetCategory)
    || parseOptionTicker(parsePublicTickerKey(ticker.metadata.ticker).symbol) != null
    || (ticker.metadata.broker_contracts ?? []).some(isOptionBrokerContract);
}

function isOptionSearchResult(result: InstrumentSearchResult): boolean {
  return isOptionType(result.type)
    || parseOptionTicker(parsePublicTickerKey(result.symbol).symbol) != null
    || isOptionBrokerContract(result.brokerContract);
}

function isOptionBrokerContract(contract: InstrumentSearchResult["brokerContract"]): boolean {
  if (!contract) return false;
  return isOptionType(contract.secType)
    || parseOptionSymbol(contract.localSymbol || "") != null
    || contract.right === "C"
    || contract.right === "P"
    || contract.strike != null;
}

function isOptionType(rawType?: string): boolean {
  return OPTION_TYPES.has(normalizeSearchText(rawType || ""));
}

function buildSearchResultAliases(result: InstrumentSearchResult): string[] {
  const aliases = new Set(buildSymbolAliases(result.symbol));
  const resolvedSymbol = getSearchResultSymbol(result);
  for (const alias of buildSymbolAliases(resolvedSymbol)) aliases.add(alias);
  if (result.brokerContract?.symbol) {
    for (const alias of buildSymbolAliases(result.brokerContract.symbol)) aliases.add(alias);
  }
  // Older servers send none. Anything else malformed is ignored.
  if (Array.isArray(result.searchAliases)) {
    for (const alias of result.searchAliases) {
      if (typeof alias === "string" && alias.trim()) aliases.add(alias.trim());
    }
  }
  return [...aliases];
}
