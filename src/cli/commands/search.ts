import { logFailure } from "../../utils/log-failure";
import {
  cliStyles,
  cliTerminalWidth,
  renderDefinitions,
  renderSection,
  renderTable,
  wrapText,
  wrapToTerminal,
} from "../../utils/cli-output";
import type { DataProvider } from "../../types/data-provider";
import type { Quote } from "../../types/financials";
import { parseListingWithdrawal, withdrawalLabel } from "../../market-data/quotes/delisting";
import { quotedListingName } from "../../tickers/listing-name";
import type { TickerRecord } from "../../types/ticker";
import {
  candidateExchange,
  LISTING_SEARCH_LIMIT,
  listingDistance,
  matchesExplicitVenue,
  OTHER_VENUES_CATEGORY,
  otherLegalFormRows,
  parseExplicitVenueQuery,
  primaryCompanyLine,
  searchTickerCandidates,
  withExactCoinNameLead,
  type ExplicitVenueQuery,
  type TickerSearchCandidate,
} from "../../tickers/search";
import { initMarketData, withMarketData } from "../context";
import { listingChangeLine, loadListingFate, loadNoQuoteEnding, noLongerListedNote, noQuoteLastTradeNote, tradingListing, type NoQuoteEnding } from "../../tickers/listing-fate";
import { formatMarketPriceWithCurrency, quoteFormatOptions, withCurrencyMinorDigits } from "../../market-data/market/format";
import { formerIssuerLine, startTickerChangeLookup, type TickerChangeLookup } from "../../tickers/ticker-changes";
import { fail, failRetryable, failWithError, isCliFailure, unreachableError } from "../errors";
import { isProviderBusy, SEARCH_BUSY_CODE, SEARCH_BUSY_MESSAGE } from "../../sources/provider-errors";
import { isNetworkFailure } from "../../utils/network-failure";
import type { MarketContext } from "../types";
import type { CliCommandContext, GloomPlugin } from "../../types/plugin";
import { indexRootTryLine } from "../index-roots";
import { indexRootFor } from "../../tickers/index-roots";
import { isCounterName, equityListingKey } from "../../tickers/search/mainland-names";
import { fundQuery, readListingNames, type ListingMatches } from "../../tickers/search/listing-names";
import { readNearMissListing } from "../../tickers/terminal-codes";
import { isTitleCaseWord, readBrokerIndexCode } from "../listing-arg";
import { knownGapMessage, commandPointer } from "../known-gaps";
import { instrumentTypeLabel } from "../../tickers/instrument-kind";
import { canonicalExchange, isKnownExchangeCode, isUsEquityExchange, isUsListingExchange } from "../../utils/exchanges";
import { addedCompanyWords, companyLines, companyNameExtraWords, groupByCompany, namedByService, sameCompany, sameCompanyName } from "../../tickers/company-name";
import { isDebtLine } from "../../tickers/company-name-listing";
import { isLowQualityTickerName } from "../../tickers/search/result";
import { findCatalogSeries, renderSeriesMatches, type SeriesMatch } from "../series-search";
import { centralBankAskedAbout, centralBankCiting, type CentralBank } from "../../utils/central-banks";
import { createPaneCatalog } from "../pane-functions/discovery";
import { buildPaneCatalogEntries, filterPaneCatalogEntries, selectPaneCatalogMatches } from "../pane-functions/catalog";
import { answersToFutureCode, isExplicitMarketSymbol, isQualifiedTickerQuery, normalizeSearchText } from "../../tickers/search/ranking";
import { hasNonLatinLetters } from "../../utils/typed-text";
import { isKanjiOnlyName, japaneseNameReadAs, readExactJapaneseName, readJapaneseName, type JapaneseNameListing } from "../../tickers/search/japanese-names";

interface SearchCommandDependencies {
  limit?: number;
  initMarketData?: () => Promise<MarketContext>;
  fail?: (message: string, details?: string) => never;
  printResult?: CliCommandContext["printResult"];
  /**
   * Plugins whose data catalog series a query can name, listed before the
   * tickers, and whose functions a search that finds no ticker lists.
   */
  plugins?: GloomPlugin[];
}

/** Series a search lists before pointing at the catalog for the rest. */
const SEARCH_SERIES_LIMIT = 3;
/** Functions a search that finds no ticker lists, as `catalog` would. */
const SEARCH_FUNCTION_LIMIT = 3;

/** A function a search lists: what `catalog` shows of it in a list. */
export interface SearchFunctionMatch {
  token: string;
  label: string;
  description: string;
}

/**
 * The functions that carry every word of the query in their name, keywords or description, best first,
 * as `catalog <query>` ranks them: "target weights rebalance" names no company, but PF does that.
 */
async function searchFunctionsForCli(query: string, plugins: GloomPlugin[], context: MarketContext): Promise<SearchFunctionMatch[]> {
  let registry: Awaited<ReturnType<typeof createPaneCatalog>> | null = null;
  try {
    registry = await createPaneCatalog(context, plugins);
    const entries = await buildPaneCatalogEntries(registry, context);
    const { shown, loose } = selectPaneCatalogMatches(filterPaneCatalogEntries(entries, query), query, SEARCH_FUNCTION_LIMIT);
    return loose ? [] : shown.map(({ token, label, description }) => ({ token, label, description }));
  } catch (error) {
    logFailure("cli.commands-search", "Discover plugin functions for search failed")(error);
    // A plugin that cannot set up for discovery leaves the search as it was.
    return [];
  } finally {
    registry?.destroy();
  }
}

/** A bare symbol's quote, asked as `quote SYM` asks it: on the venue a saved row of the symbol is on, else the bare symbol. */
function loadSearchedQuote(symbol: string, savedExchange: string, dataProvider: DataProvider): Promise<Quote | null> {
  return Promise.resolve().then(() => dataProvider.getQuote(symbol, savedExchange)).catch(logFailure("cli.commands-search", "Read searched symbol quote failed", null));
}

export async function searchCandidatesForCli({
  query,
  tickers,
  dataProvider,
  totalLimit = 10,
  localLimit = 6,
  quote: quoted,
}: {
  query: string;
  tickers: TickerRecord[];
  dataProvider: DataProvider;
  totalLimit?: number;
  localLimit?: number;
  /** The symbol's quote when the caller asked for it beside the search; otherwise asked only when search lists the symbol. */
  quote?: Promise<Quote | null>;
}): Promise<TickerSearchCandidate[]> {
  const trimmedQuery = query.trim();
  // Only signs (`!!!`) name nothing: no saved ticker is a match for them.
  if (!normalizeSearchText(trimmedQuery)) return [];

  const localTickerMap = new Map(
    tickers.map((ticker) => [ticker.metadata.ticker.toUpperCase(), ticker] as const),
  );
  try {
    const candidates = await searchTickerCandidates({
      query: trimmedQuery,
      tickers: localTickerMap,
      dataProvider,
      localLimit,
      // Every company's listing of a symbol several use (CAR's ASX line is past the first ten), cut after ordering.
      totalLimit: Math.max(totalLimit, LISTING_SEARCH_LIMIT),
      searchContext: { limit: Math.max(totalLimit, LISTING_SEARCH_LIMIT), perpetuals: "always" },
    });
    const symbol = trimmedQuery.toUpperCase();
    // A bare symbol search lists asks for the quote `quote SYM` reads, once, for its venue and its name:
    // on the venue a saved row of the symbol is on, as `quote` asks for it, else the bare symbol.
    const savedExchange = localTickerMap.get(symbol)?.metadata.exchange ?? "";
    const quote = BARE_SYMBOL.test(symbol) && candidates.some((candidate) => candidate.symbol.toUpperCase() === symbol)
      ? await (quoted ?? loadSearchedQuote(symbol, savedExchange, dataProvider))
      : null;
    // A word written as a name (`Aeon`) whose company search leads with keeps it first, as `quote Aeon` reads it.
    const explicitVenue = parseExplicitVenueQuery(trimmedQuery);
    const named = leadsWithNamedCompany(trimmedQuery, candidates, quote);
    const withHome = withHomeListingPrimary(trimmedQuery, withPrimaryListingFirst(symbol, candidates, named ? null : quote));
    const ordered = withLiveCompanyPrimary(symbol,
      withQuotedNames(symbol, explicitVenue ? withHome : withUsLineOfPrimary(withHome), quote),
      quote);
    const grouped = withExactCoinNameLead(trimmedQuery, withOtherCompaniesApart(ordered, symbol, named ? trimmedQuery : null));
    if (grouped[0]?.nameCollisionHint) {
      const named = grouped.filter((candidate) => candidate.category === "Name Match");
      return cutKeepingCompanies([grouped[0], ...named, ...grouped.slice(1).filter((row) => row.category !== "Name Match")], totalLimit, symbol);
    }
    return cutKeepingCompanies(grouped, totalLimit, symbol);
  } catch (error) {
    // Not "No matches found": a script or a reader would take that for a name nothing lists.
    if (isProviderBusy(error)) failRetryable(SEARCH_BUSY_MESSAGE, SEARCH_BUSY_CODE);
    // Nor is no answer at all: the command fails as "couldn't reach", as any command offline does.
    if (isNetworkFailure(error)) throw error;
    logFailure("cli.commands-search", "Search ticker candidates failed")(error);
    return [];
  }
}

/** Each listing a name in Japanese was read as, searched for by its key, in that order and once each. */
async function japaneseNameCandidates(
  listings: readonly JapaneseNameListing[],
  tickers: TickerRecord[],
  dataProvider: DataProvider,
): Promise<TickerSearchCandidate[]> {
  const found = await Promise.all(listings.map(({ key }) => searchCandidatesForCli({ query: key, tickers, dataProvider, totalLimit: 1, localLimit: 1 })));
  const seen = new Set<string>();
  return found.flat().filter((candidate) => {
    const key = `${candidate.symbol}:${candidate.result?.exchange ?? candidate.ticker?.metadata.exchange ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** A symbol search does not list whose quote stopped long ago: TWTR, last traded 2022-10-27. */
interface StoppedListing {
  symbol: string;
  /** The security's name, from its quote or the company that left the symbol; null when neither says. */
  name: string | null;
  /** The exchange-local date it last traded. */
  lastTraded: string;
  /** Its last price with its currency: $53.86. */
  lastPrice: string;
  /** What history and options say of it: "TWTR stopped trading 2022-10-27; no history or options served". */
  note: string;
}

interface SearchFate {
  /** The symbol searched for, when search no longer lists it and its quote stopped long ago. */
  stopped: StoppedListing | null;
  /** Lines beside the results: `quote`'s line for a company that left the symbol (FB), or a listed symbol that stopped trading. */
  notes: string[];
}

const NO_SEARCH_FATE: SearchFate = { stopped: null, notes: [] };

/**
 * What became of a bare symbol, read as `quote` reads it (`loadListingFate`):
 * one search does not list but whose quote stopped long ago is listed as no
 * longer trading, and a line says when its company left the symbol (FB) or a
 * listing search still lists stopped trading. Nothing for anything else.
 */
async function searchFate(
  symbol: string,
  candidates: readonly TickerSearchCandidate[],
  quote: Quote | null,
  dataProvider: DataProvider,
  changes: TickerChangeLookup,
  /** The symbol's last bars when it has no quote (loadNoQuoteEnding), read beside the search. */
  noQuoteEnding: Promise<NoQuoteEnding | null> = Promise.resolve(null),
): Promise<SearchFate> {
  const fate = await loadListingFate({ symbol }, dataProvider, { quote, changes });
  const unlisted = !candidates.some((candidate) => candidate.symbol.toUpperCase() === symbol);
  // No quote at all (a retired ETN): a listed row the service marks ended says when, and one search no longer lists is
  // listed with its last day and close, from its US line's last bars, when the service's record says it ended. Bars
  // alone that stopped over a month ago say only that it has not traded since.
  if (!quote) {
    const ended = candidates.find((candidate) => candidate.symbol.toUpperCase() === symbol && candidate.result?.delisting)?.result?.delisting;
    if (ended) return { stopped: null, notes: [`${noLongerListedNote(symbol, ended.lastTradeDate)}.`] };
    const ending = unlisted ? await noQuoteEnding : null;
    if (ending && !ending.recorded) return { stopped: null, notes: [`${noQuoteLastTradeNote(symbol, ending)}.`] };
    if (ending) {
      const note = noLongerListedNote(symbol, ending.date);
      return { stopped: { symbol, name: fate.change?.issuer || null, lastTraded: ending.date,
        lastPrice: ending.lastClose == null ? "—" : formatMarketPriceWithCurrency(ending.lastClose, "USD", withCurrencyMinorDigits({}, "USD")), note }, notes: [] };
    }
  }
  const stopped = unlisted && quote && fate.endedOn && fate.note
    ? {
      symbol,
      name: quote.name?.trim() || fate.change?.issuer || null,
      lastTraded: fate.endedOn,
      lastPrice: formatMarketPriceWithCurrency(quote.price, quote.currency, quoteFormatOptions(quote)),
      note: fate.note,
    }
    : null;
  // The row says when a listing stopped; a company that left the symbol, or merged away from it (GOGL), is a line of its own.
  const changed = listingChangeLine(fate);
  return { stopped, notes: changed ? [changed] : fate.note && !stopped ? [fate.note] : [] };
}

/**
 * A row search found by the old name of a company that merged into it
 * ("Golden Ocean" finds CMB.Tech's CMBT): the line `quote GOGL` prints.
 */
function formerIssuerNote(candidate: TickerSearchCandidate): string | null {
  const former = candidate.result?.formerIssuer;
  if (!former?.symbol || !former.name || !former.until || former.symbol.toUpperCase() === candidate.symbol.toUpperCase()) return null;
  // A leftover line of the merged company names the listing it became; the successor's own row is that listing.
  return formerIssuerLine(former.symbol, former, former.successor ?? { symbol: candidate.label, name: resolveSearchName(candidate) });
}

/**
 * A row search found by the name its company had before it was renamed
 * ("cassava" finds Filana Therapeutics' FLNA): says what it was called.
 */
function formerNameNote(candidate: TickerSearchCandidate): string | null {
  const formerName = candidate.result?.formerName;
  if (typeof formerName !== "string" || !formerName.trim()) return null;
  return `${candidate.label} is ${resolveSearchName(candidate)}, formerly ${formerName.trim()}`;
}

/**
 * A row its exchange withdrew: "0011:HKEX (Hang Seng Bank Limited): Delisted
 * Jan 27, 2026 (Privatised by …)", as `quote 0011:HKEX` says it.
 */
function withdrawnNote(candidate: TickerSearchCandidate): string | null {
  const withdrawal = parseListingWithdrawal(candidate.result?.withdrawal);
  return withdrawal ? `${quotableSearchSymbol(candidate)} (${resolveSearchName(candidate)}): ${withdrawalLabel(withdrawal)}` : null;
}

/** The merged, renamed and withdrawn companies' lines, once each, unless the symbol's own line already says it. */
function formerIssuerNotes(candidates: readonly TickerSearchCandidate[], fate: SearchFate): string[] {
  const notes = new Set(candidates.flatMap((candidate) => formerIssuerNote(candidate) ?? formerNameNote(candidate) ?? withdrawnNote(candidate) ?? []));
  return [...notes].filter((note) => !fate.notes.some((line) => line.split(" ")[0] === note.split(" ")[0]));
}

/** A query that is a bare symbol (CAR, BRK.B), not a name or a phrase. */
const BARE_SYMBOL = /^[A-Z0-9][A-Z0-9.\-]{0,11}$/;

/**
 * Whether two lines are one company's: by the data service's company ids when
 * both carry one (DHL Group AG on Xetra and Deutsche Post AG in Vienna), else
 * by their names, or by a name one's company is known by besides its own.
 */
function sameSearchCompany(left: TickerSearchCandidate, right: TickerSearchCandidate): boolean {
  const ids = [left.result?.companyId, right.result?.companyId];
  if (ids[0] && ids[1]) return ids[0] === ids[1];
  if (sameCompany(resolveSearchName(left), resolveSearchName(right))) return true;
  // A line with no id named as the other's company is known besides (a former name the service sends on its rows).
  const knownAs = (known: TickerSearchCandidate, line: TickerSearchCandidate) => !!known.result?.companyId
    && [...known.nameAliases ?? [], known.result.formerName].some((name) => sameCompanyName(name, resolveSearchName(line)));
  return knownAs(left, right) || knownAs(right, left);
}

/**
 * The companies whose lines `candidates` are, each in search order: lines
 * with one company id together, then each line without one with the company
 * of a line it is named like (Deutsche Post AG in Hanover with DHL Group's
 * Vienna line of that name), else a company of its own. A line named nothing
 * is no company's.
 */
function searchCompanies(candidates: readonly TickerSearchCandidate[]): TickerSearchCandidate[][] {
  const groups: TickerSearchCandidate[][] = [];
  const place = (candidate: TickerSearchCandidate) => {
    const group = groups.find((members) => members.some((member) => sameSearchCompany(member, candidate)));
    if (group) group.push(candidate);
    else groups.push([candidate]);
  };
  const identified = candidates.filter((candidate) => candidate.result?.companyId);
  identified.forEach(place);
  groupByCompany(candidates.filter((candidate) => !identified.includes(candidate)), resolveSearchName).flat().forEach(place);
  const order = (candidate: TickerSearchCandidate) => candidates.indexOf(candidate);
  return groups.map((group) => group.sort((left, right) => order(left) - order(right)))
    .sort((left, right) => order(left[0]!) - order(right[0]!));
}

/**
 * For a bare symbol several companies list (CAR: Avis, Carrefour, CAR Group),
 * the company of the listing `quote CAR` reads goes first, under its home
 * line when the service marks one of its listings so, then each
 * other company's first listing, then the rest of their venues, so a short
 * list still shows every company. A saved listing is the user's choice and
 * stays where search put it. Any other query keeps search's order.
 */
function withPrimaryListingFirst(
  symbol: string,
  candidates: TickerSearchCandidate[],
  quote: Quote | null,
): TickerSearchCandidate[] {
  if (!BARE_SYMBOL.test(symbol)) return candidates;
  const exact = candidates.filter((candidate) => candidate.symbol.toUpperCase() === symbol);
  if (exact.some((candidate) => candidate.kind === "ticker" || candidate.saved)) return candidates;
  const listed = exact.filter((candidate) => candidate.kind === "search" && (candidate.instrumentClass === "equity" || candidate.instrumentClass === "other"));
  const companies = searchCompanies(listed);
  if (companies.length < 2) return withHomeLineFirst(candidates, listed);
  const read = quotedCandidate(listed, quote);
  if (!read) return candidates;
  // A debt or preferred line never leads where another company's common share has its home line under the symbol, as
  // the bare symbol reads: DTG is Daimler Truck on Xetra, not DTE Energy's debentures in New York.
  // An equity line alone: a fund, whatever its name, is no debt line (TIP, the iShares TIPS Bond ETF).
  const debt = (candidate: TickerSearchCandidate) => candidate.instrumentClass === "equity"
    && isDebtLine(candidate.result?.type ?? "", candidate.result?.name);
  const quoted = debt(read) ? listed.find((candidate) => candidate.result?.homeListing === true && !debt(candidate)) ?? read : read;
  // That company leads with its home line where it lists one under the symbol too (TD on TSX before NYSE).
  const primary = companies.find((group) => group.includes(quoted))?.find((candidate) => candidate.result?.homeListing === true) ?? quoted;
  const firsts = companies.filter((group) => !group.includes(primary)).map((group) => group[0]!);
  const ordered = [primary, ...firsts, ...listed.filter((candidate) => candidate !== primary && !firsts.includes(candidate))];
  const at = candidates.indexOf(listed[0]!);
  const rest = candidates.filter((candidate) => !listed.includes(candidate));
  return [...rest.slice(0, at), ...ordered, ...rest.slice(at)].map((candidate) => (
    candidate === primary ? { ...candidate, category: "Primary Listing" as const }
      : listed.includes(candidate) || candidate.category === "Primary Listing" ? { ...candidate, category: "Other Listings" as const }
      : candidate
  ));
}

/**
 * A symbol whose own line stopped trading (DBS, the silver fund delisted in
 * 2023) leads with the company the service marks by it that still trades
 * (DBS Group Holdings' home line, D05 on SGX), as `quote DBS` asks after it;
 * the stopped line is another match. A saved row is the user's choice and
 * stays.
 */
function withLiveCompanyPrimary(symbol: string, candidates: TickerSearchCandidate[], quote: Quote | null, now = Date.now()): TickerSearchCandidate[] {
  const primary = candidates.find((candidate) => candidate.category === "Primary Listing");
  if (!primary || primary.saved || primary.otherVenue || primary.kind !== "search" || primary.symbol.toUpperCase() !== symbol) return candidates;
  if (!primary.delisted && (!quote || tradingListing(quote, now))) return candidates;
  const marked = (candidate: TickerSearchCandidate) => candidate !== primary && candidate.kind === "search" && !candidate.delisted && !candidate.otherVenue
    && candidate.symbol.toUpperCase() !== symbol && !!candidate.searchAliases?.some((alias) => alias.toUpperCase() === symbol);
  const live = candidates.find((candidate) => marked(candidate) && candidate.homeListing === true) ?? candidates.find(marked);
  if (!live) return candidates;
  const rest = candidates.filter((candidate) => candidate !== live && candidate !== primary);
  const at = Math.min(candidates.indexOf(primary), rest.length);
  return [...rest.slice(0, at), { ...live, category: "Primary Listing" as const }, ...rest.slice(at), { ...primary, category: "Other Matches" as const }];
}

/**
 * One company's lines of a symbol lead with the one the service marks as its
 * home, never a thin secondary line search ranked first: DHL is DHL Group's
 * Xetra line, not the Vienna one.
 */
function withHomeLineFirst(candidates: TickerSearchCandidate[], listed: readonly TickerSearchCandidate[]): TickerSearchCandidate[] {
  const home = listed.find((candidate) => candidate.result?.homeListing === true);
  const lead = candidates.find((candidate) => candidate.category === "Primary Listing");
  if (!home || !lead || home === lead || !listed.includes(lead)) return candidates;
  const rest = candidates.filter((candidate) => candidate !== home);
  const at = rest.indexOf(lead);
  return [...rest.slice(0, at), { ...home, category: "Primary Listing" as const }, { ...lead, category: "Other Listings" as const }, ...rest.slice(at + 1)];
}

/**
 * Whether a word written as a company's name (`Aeon`) leads search with the
 * home line of the company named that word (Aeon Co., Ltd.'s 8267 on JPX)
 * while the symbol's quote prices a company named more (AEON Biopharma):
 * the name's company stays primary, as `quote Aeon` reads the word
 * (`titleCaseCompanyName`), and the ticker's company is another match.
 */
function leadsWithNamedCompany(query: string, candidates: readonly TickerSearchCandidate[], quote: Quote | null): boolean {
  if (!quote || !isTitleCaseWord(query) || companyNameExtraWords(query, quote.name) === 0) return false;
  const lead = candidates.find((candidate) => candidate.category === "Primary Listing");
  return !!lead && lead.kind === "search" && lead.result?.homeListing === true
    && lead.symbol.toUpperCase() !== query.toUpperCase() && companyNameExtraWords(query, resolveSearchName(lead)) === 0;
}

/**
 * A company searched by name lists its home line as the primary listing. A
 * search row names no home exchange or volume, so a company's lines go by
 * how far each is from being its own line (`listingDistance`), then by the
 * search score the service gives the listings people look up most. The
 * listing search put first, often the one-off cross-listing whose short name
 * matched the query (LUFTHANSA on Budapest), gives way only to a closer line,
 * or to one searched at least twice as often, or any scored line when it has
 * no score. A listing searched by its own symbol is not moved, and nor is
 * the line the service marks as the company's home (`homeListing`).
 *
 * The line the service marks with the name as typed is the company the name
 * means ("coca cola" is The Coca-Cola Company's KO). A company whose name
 * only adds words to it (Coca-Cola Consolidated, Coca-Cola Europacific) is
 * not one of its lines, and no score outweighs the mark: only a closer line
 * of the same name takes the lead, its home line for a receipt.
 */
function withHomeListingPrimary(query: string, candidates: TickerSearchCandidate[]): TickerSearchCandidate[] {
  if (parseExplicitVenueQuery(query)) return candidates;
  const primary = candidates.find((candidate) => candidate.category === "Primary Listing");
  if (!primary || primary.kind !== "search" || primary.result?.homeListing === true
    || primary.symbol.toUpperCase() === query.toUpperCase()) return candidates;
  const company = resolveSearchName(primary);
  const marked = !!primary.result && namedByService(query, primary.result);
  // Never a line of another business its name is in (`companyLines`): Siemens Energy AG is not Siemens AG's, nor
  // OWL (Blue Owl Capital Inc.) OBDC's for "Blue Owl Capital Corporation" (`otherLegalFormRows`).
  const otherForm = otherLegalFormRows(candidates, query);
  const lines = companyLines(primary, candidates.filter((candidate) => candidate === primary || (candidate.kind === "search"
    && candidate.category !== "Funds & Derivatives" && !otherForm.has(candidate)
    && (candidate.instrumentClass === "equity" || candidate.instrumentClass === "other"))),
  (candidate) => ({
    name: resolveSearchName(candidate), exchange: candidateExchange(candidate),
    receipt: listingDistance(candidate) === 2, home: candidate.result?.homeListing === true,
  })).filter((candidate) => candidate === primary || !marked || companyNameExtraWords(resolveSearchName(candidate), company) != null);
  const home = primaryCompanyLine(primary, lines, (candidate) => ({
    distance: listingDistance(candidate), score: candidate.result?.popularity ?? candidate.popularity ?? null,
  }), { named: marked });
  if (home === primary) return candidates;
  const rest = candidates.filter((candidate) => candidate !== home);
  const at = rest.indexOf(primary);
  return [...rest.slice(0, at), { ...home, category: "Primary Listing" as const }, { ...primary, category: "Other Listings" as const }, ...rest.slice(at + 1)];
}

/**
 * A company whose primary listing is abroad lists the US line of the same
 * symbol right after it: the line `quote SHEL` reads (a bare symbol is its US
 * listing), which a name search ("shell") would otherwise rank below the
 * company's lines on other venues and cut. Any other list keeps its order.
 */
function withUsLineOfPrimary(candidates: TickerSearchCandidate[]): TickerSearchCandidate[] {
  const primary = candidates.find((candidate) => candidate.category === "Primary Listing");
  if (!primary || primary.kind !== "search" || isUsListingExchange(candidateExchange(primary))) return candidates;
  const company = resolveSearchName(primary);
  const us = candidates.find((candidate) => candidate !== primary && candidate.kind === "search" && !candidate.contractKey
    && candidate.category !== "Funds & Derivatives"
    && isUsListingExchange(candidateExchange(candidate)) && sameCompanyName(resolveSearchName(candidate), company));
  if (!us) return candidates;
  const rest = candidates.filter((candidate) => candidate !== us);
  const at = rest.indexOf(primary) + 1;
  return [...rest.slice(0, at), { ...us, category: "Other Listings" as const }, ...rest.slice(at)];
}

/** The candidate on the venue the quote prices; the US exchanges share one symbol, so a quote on any of them is its one US line. */
function quotedCandidate(candidates: readonly TickerSearchCandidate[], quote: Quote | null): TickerSearchCandidate | undefined {
  const quoted = canonicalExchange(quote?.listingExchangeName || quote?.exchangeName);
  if (!quoted) return undefined;
  return candidates.find((candidate) => candidateExchange(candidate) === quoted)
    ?? (isUsListingExchange(quoted) ? candidates.find((candidate) => isUsListingExchange(candidateExchange(candidate))) : undefined);
}

/**
 * A catalogue can keep a listing's name from before a rename. For a bare
 * symbol, the listing its quote prices goes by the quote's name, as `quote`,
 * `history` and the portfolio name it, and so do the same company's other
 * venues of the symbol. Other companies' listings keep their own.
 */
function withQuotedNames(symbol: string, candidates: TickerSearchCandidate[], quote: Quote | null): TickerSearchCandidate[] {
  const exact = candidates.filter((candidate) => candidate.symbol.toUpperCase() === symbol && !candidate.contractKey);
  const onVenue = quotedCandidate(exact, quote);
  const name = onVenue ? quotedListingName(candidateExchange(onVenue), quote) : null;
  if (!onVenue || !name) return candidates;
  const company = searchCompanies(exact).find((group) => group.includes(onVenue)) ?? [onVenue];
  return candidates.map((candidate) => {
    if (!company.includes(candidate) || resolveSearchName(candidate) === name) return candidate;
    const [, ...rest] = candidate.detail.split(" | ");
    return { ...candidate, detail: [name, ...rest].join(" | "), ...candidate.result ? { result: { ...candidate.result, name } } : {} };
  });
}

/** A symbol without a venue's suffix or code: DK for DK.BA or DK:BYMA. */
const baseSymbol = (symbol: string) => symbol.toUpperCase().replace(/[:.][A-Z]{1,4}$/, "");

/**
 * Other Listings are the primary listing's company's own lines alone: by its
 * name, a name it had (Cassava Sciences for Filana's FLNA), or, for a line
 * search names no company for, its symbol on another venue. Another company's
 * line, or a nameless line under another symbol (DKC1O on BYMA under
 * `search DK`), is an Other Match, listed after them. For a word read as the
 * company named it (`leadsWithNamedCompany`), a company named more words
 * (AEON Biopharma beside Aeon Co., Ltd.) is another company.
 */
function withOtherCompaniesApart(candidates: TickerSearchCandidate[], symbol: string, namedWord: string | null): TickerSearchCandidate[] {
  // A line search names no company for: no name, or only its symbol (DKC1O).
  const nameless = (candidate: TickerSearchCandidate) =>
    isLowQualityTickerName(candidate.result ? candidate.result.name ?? "" : resolveSearchName(candidate), candidate.symbol);
  // A saved listing that leads stands where the primary listing would: its company's lines are told apart by it.
  const lead = candidates[0];
  const primary = candidates.find((candidate) => candidate.category === "Primary Listing")
    ?? (lead?.category === "Saved" && lead.instrumentClass === "equity" ? lead : undefined);
  // A primary line search names no company for gives nothing to tell its company's lines by.
  if (!primary || nameless(primary)) return candidates;
  // The company ids decide where the primary and a line both carry one; the names of the primary's identified lines
  // (Deutsche Post AG, its Vienna line) are its names for a line without one.
  const id = primary.result?.companyId;
  const sameId = (candidate: TickerSearchCandidate) => !!id && candidate.result?.companyId === id;
  const names = [resolveSearchName(primary), primary.result?.formerName, ...primary.nameAliases ?? [],
    ...candidates.filter(sameId).map(resolveSearchName)];
  // A name with more words that another business goes by is not the primary's (`companyLines`): Mitsubishi UFJ
  // Financial Group, which lists in Tokyo beside Mitsubishi Corporation, is not one of its lines.
  const lines = new Set(companyLines(primary, candidates.filter((candidate) => candidate === primary || (candidate.kind === "search"
    && !isOtherVenueCandidate(candidate)
    && candidate.category !== "Funds & Derivatives" && (candidate.instrumentClass === "equity" || candidate.instrumentClass === "other"))),
  (candidate) => ({
    name: resolveSearchName(candidate), exchange: candidateExchange(candidate),
    receipt: listingDistance(candidate) === 2, home: candidate.result?.homeListing === true,
  })));
  const primaryName = resolveSearchName(primary);
  // The name typed with its legal form is the primary's, so the same name under another form is another company's.
  const otherForm = otherLegalFormRows(candidates, symbol);
  const elsewhere = candidates.filter((candidate) => candidate !== primary && !lines.has(candidate)
    && candidate.kind === "search" && sameCompany(resolveSearchName(candidate), primaryName));
  // Its other lines however a venue spells them: "MITSUBISHI HEAVY IND." goes with Mitsubishi Heavy Industries Ltd.
  const otherLeads = new Set(elsewhere.map((candidate) => addedCompanyWords(resolveSearchName(candidate), primaryName)[0]).filter(Boolean));
  const anotherBusiness = (candidate: TickerSearchCandidate) => elsewhere.includes(candidate)
    || (otherForm.has(candidate) && !otherForm.has(primary))
    || otherLeads.has(addedCompanyWords(resolveSearchName(candidate), primaryName)[0] ?? "");
  const ownLine = (candidate: TickerSearchCandidate) => id && candidate.result?.companyId ? sameId(candidate)
    : nameless(candidate)
    ? baseSymbol(candidate.symbol) === baseSymbol(primary.symbol)
    : names.some((company) => sameCompany(resolveSearchName(candidate), company))
      && !anotherBusiness(candidate)
      && (!namedWord || companyNameExtraWords(namedWord, resolveSearchName(candidate)) === 0);
  const others = candidates.filter((candidate) => candidate.category === "Other Listings" && !ownLine(candidate));
  if (others.length === 0) return candidates;
  const kept = candidates.filter((candidate) => !others.includes(candidate));
  const at = kept.findLastIndex((candidate) => candidate === primary || candidate.category === "Other Listings"
    || answersToFutureCode(candidate, symbol)) + 1;
  const apart = others.map((candidate) => ({ ...candidate, category: "Other Matches" as const }));
  return [...kept.slice(0, at), ...apart, ...kept.slice(at)];
}

/**
 * The first `limit` rows, with each other company's first line of the symbol
 * kept in place of the primary company's last venues: `search DTG` lists
 * Daimler Truck's lines and still DTE Energy's debenture. Only a line of
 * another company (`searchCompanies`, by id where both carry one) takes a
 * venue's place: never one of the primary company's own lines named as it
 * was (Deutsche Post AG for DHL Group).
 */
function cutKeepingCompanies(candidates: TickerSearchCandidate[], limit: number, symbol: string): TickerSearchCandidate[] {
  const head = candidates.slice(0, limit);
  if (candidates.length <= limit || !BARE_SYMBOL.test(symbol)) return head;
  // Each company of the symbol shown above the cut, its own lines and its lines named as it was among them.
  const companies = searchCompanies(candidates.filter((candidate) => candidate.symbol.toUpperCase() === symbol));
  const shown = new Set(head.flatMap((candidate) => companies.filter((group) => group.includes(candidate))));
  const missing = companies.filter((group) => !shown.has(group))
    .flatMap((group) => group.find((candidate) => candidate.category === "Other Matches") ?? []);
  const venues = head.filter((candidate) => candidate.category === "Other Listings");
  // The primary company keeps at least one other venue.
  const room = Math.min(missing.length, Math.max(0, venues.length - 1));
  if (room === 0) return head;
  const dropped = new Set(venues.slice(-room));
  const kept = head.filter((candidate) => !dropped.has(candidate));
  const at = kept.findLastIndex((candidate) => candidate.category === "Other Listings" || candidate.category === "Other Matches"
    || candidate.category === "Primary Listing") + 1;
  return [...kept.slice(0, at), ...missing.slice(0, room), ...kept.slice(at)];
}

/** "Saved", or the broker a row came from; never the data service's internal id. */
function searchSourceLabel(candidate: TickerSearchCandidate): string {
  return isSavedCandidate(candidate) ? "Saved" : candidate.result?.brokerLabel || "";
}

/** A saved ticker's row, or search's row of a listing that is saved: what the Saved section lists. */
function isSavedCandidate(candidate: TickerSearchCandidate): boolean {
  return candidate.kind === "ticker" || candidate.saved;
}

function resolveSearchName(candidate: TickerSearchCandidate): string {
  return candidate.detail.split(" | ")[0] || candidate.detail || "—";
}

/** The listing's type as the table shows it; a perpetual price a provider types as a coin says what it is. */
function searchType(candidate: TickerSearchCandidate): string | undefined {
  if (candidate.snapshotFund) return "ETF";
  return instrumentTypeLabel(candidate.result?.type
    || candidate.result?.brokerContract?.secType
    || candidate.ticker?.metadata.assetCategory || candidate.instrumentType, resolveSearchName(candidate), { symbol: candidate.symbol });
}

/** What `--json` lists for a symbol search no longer lists: its category says so, and it keeps its last date and price. */
function stoppedListingRow(stopped: StoppedListing) {
  return {
    category: STOPPED_CATEGORY, symbol: stopped.symbol, name: stopped.name ?? "", exchange: "", type: "", source: "", providerId: "",
    saved: false, lastTraded: stopped.lastTraded, lastPrice: stopped.lastPrice, note: stopped.note,
  };
}

const STOPPED_CATEGORY = "No Longer Trading";

/** The stopped listing in its own section, as the search results list: its name when known, its last date and price. */
function renderStoppedListing(stopped: StoppedListing): string {
  return [renderSection(STOPPED_CATEGORY), renderTable(
    [{ header: "Symbol" }, ...stopped.name ? [{ header: "Name" }] : [], { header: "Last traded" }, { header: "Last price", align: "right" as const }],
    [[stopped.symbol, ...stopped.name ? [stopped.name] : [], stopped.lastTraded, stopped.lastPrice]],
  )].join("\n");
}

/**
 * A line as `quote` takes it. A code of digits names listings on several Asian venues (9042 is a JPX stock and an
 * HKEX fund, and `quote 9042` asks which), so it carries its venue: 9042:HKEX. So does a symbol another row of the
 * results lists too (`sharedLabels`): IEF on BMV is IEF:BMV, as bare IEF quotes the US line. Any other symbol is
 * printed as listed.
 */
function quotableSearchSymbol(
  candidate: Pick<TickerSearchCandidate, "label" | "result" | "ticker" | "right">,
  shared: ReadonlySet<string> = new Set(),
  exchangeQualified = false,
): string {
  if (candidate.label.includes(":") || isExplicitMarketSymbol(candidate.label)) return candidate.label;
  const exchange = candidateExchange(candidate as TickerSearchCandidate);
  if (/^\d+$/.test(candidate.label) && isKnownExchangeCode(exchange) && !isUsListingExchange(exchange)) return `${candidate.label}:${exchange}`;
  // Qualify non-US symbols when the query requested an exchange or when multiple rows share the bare symbol, so the returned symbol always round-trips.
  return (exchangeQualified || shared.has(candidate.label.toUpperCase())) && exchange && !isUsEquityExchange(exchange)
    ? `${candidate.label}:${exchange}`
    : candidate.label;
}

/** The symbols more than one row lists, in capitals: IEF on NASDAQ, BMV and BVS. */
function sharedLabels(candidates: readonly Pick<TickerSearchCandidate, "label">[]): Set<string> {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const { label } of candidates) {
    const upper = label.toUpperCase();
    if (seen.has(upper)) shared.add(upper);
    seen.add(upper);
  }
  return shared;
}

export function searchCandidateRows(
  candidates: TickerSearchCandidate[],
  options: { exchangeQualified?: boolean } = {},
) {
  const shared = sharedLabels(candidates);
  const qualified = options.exchangeQualified === true;
  return candidates.map((candidate) => ({
    category: candidate.category,
    symbol: quotableSearchSymbol(candidate, shared, qualified),
    name: resolveSearchName(candidate),
    ...(candidate.snapshotFund ? {
      manager: candidate.snapshotFund.manager,
      expandedName: candidate.snapshotFund.name,
      shortName: candidate.snapshotFund.shortName,
      ...(candidate.snapshotFund.former ? { formerName: candidate.snapshotFund.former.name, formerNameNotice: candidate.snapshotFund.former.notice } : {}),
    } : {}),
    ...(candidate.snapshotCurrency ? { currency: candidate.snapshotCurrency } : {}),
    exchange: candidate.result?.exchange
      || candidate.result?.primaryExchange
      || candidate.ticker?.metadata.exchange
      || candidate.right
      || "",
    type: candidate.snapshotFund?.type || candidate.result?.type
      || candidate.result?.brokerContract?.secType
      || candidate.ticker?.metadata.assetCategory
      || candidate.instrumentType
      || "",
    source: searchSourceLabel(candidate),
    providerId: candidate.result?.providerId ?? "",
    saved: isSavedCandidate(candidate),
    // The company the data service identifies the line as one of: lines with one id are one company, whatever each venue names it.
    ...typeof candidate.result?.companyId === "string" && candidate.result.companyId
      ? { companyId: candidate.result.companyId } : {},
    // The company that merged into this one, whose old name the query is.
    ...candidate.result?.formerIssuer ? { formerIssuer: candidate.result.formerIssuer } : {},
    // The name a renamed company had, which the query is.
    ...typeof candidate.result?.formerName === "string" && candidate.result.formerName.trim()
      ? { formerName: candidate.result.formerName.trim() } : {},
  }));
}

/**
 * "^VIX  Cboe Volatility Index (try: gloom quote ^VIX)" for a bare index root, whose
 * search finds funds named after the index but not the index, unless it does list it.
 */
function indexRootNote(query: string, candidates: TickerSearchCandidate[]): string | null {
  const root = indexRootFor(query);
  if (!root || candidates.some((candidate) => candidate.label.toUpperCase() === root.symbol)) return null;
  return indexRootTryLine(root);
}

/**
 * The bank on the CBR board a query names ("SNB", "Norges Bank"), asks the
 * policy rate of ("bank of japan rate"), or whose row reads the FRED series
 * it names (DFEDTARU).
 */
function searchedCentralBank(query: string): CentralBank | null {
  return centralBankAskedAbout(query) ?? centralBankCiting(query.replace(/^FRED:/i, ""));
}

/** "Swiss National Bank (Switzerland): policy rate on the CBR board, gloom fn CBR." */
function centralBankLine(bank: CentralBank): string {
  return `${bank.name} (${bank.place}): policy rate on the CBR board, gloom fn CBR.`;
}

/** Search finds tickers and companies; a function, a dataset or a term is in the catalog, so an empty search points there. */
function catalogHint(query: string): string {
  return `Search finds tickers and company names. Try: gloom catalog "${query.replace(/"/g, "")}"`;
}

/** What a search for a name in another script (任天堂) that found nothing says: listings are named in Latin letters. */
const OTHER_SCRIPT_NO_MATCH = "No matches. Try the ticker or the English name.";

/** Words that say a query names a fund, which a fund's own name can hold anywhere ("Nippon India ETF Nifty IT"). */
const FUND_WORDS = new Set(["ETF", "ETFS", "ETN", "ETNS", "FUND", "FUNDS", "UCITS", "TRUST", "INDEX"]);

/**
 * For a fund's name of three words or more that found nothing: try fewer, the first half of the others
 * with the fund's word, as a fund can word its name in another order.
 */
function fundSearchHint(query: string): string | null {
  const words = query.replace(/"/g, "").trim().split(/\s+/).filter(Boolean);
  const fund = words.filter((word) => FUND_WORDS.has(word.toUpperCase()));
  const rest = words.filter((word) => !FUND_WORDS.has(word.toUpperCase()));
  if (words.length < 3 || fund.length === 0 || rest.length < 2) return null;
  return `A fund's name can put its words in another order. Try fewer words: gloom search "${[...rest.slice(0, Math.ceil(rest.length / 2)), ...fund].join(" ")}"`;
}

/** The line an empty search ends with: where else to look, or for a name in another script, what to type instead. */
function emptySearchHint(query: string): string {
  return hasNonLatinLetters(query) ? OTHER_SCRIPT_NO_MATCH : fundSearchHint(query) ?? catalogHint(query);
}

function isOtherVenueCandidate(candidate: TickerSearchCandidate): boolean {
  return candidate.otherVenue === true || candidate.category === OTHER_VENUES_CATEGORY;
}

function candidateMatchesExplicitVenue(candidate: TickerSearchCandidate, explicitVenue: ExplicitVenueQuery): boolean {
  return matchesExplicitVenue(candidate, explicitVenue) || explicitVenue.venues.includes(candidateExchange(candidate));
}

function splitExplicitVenueCandidates(
  query: string,
  candidates: TickerSearchCandidate[],
): {
  explicitVenue: ExplicitVenueQuery | null;
  onVenue: TickerSearchCandidate[];
  otherVenue: TickerSearchCandidate[];
} {
  const explicitVenue = parseExplicitVenueQuery(query);
  if (!explicitVenue) return { explicitVenue: null, onVenue: candidates, otherVenue: [] };
  const onVenue: TickerSearchCandidate[] = [];
  const otherVenue: TickerSearchCandidate[] = [];
  for (const candidate of candidates) {
    if (isOtherVenueCandidate(candidate) || !candidateMatchesExplicitVenue(candidate, explicitVenue)) {
      otherVenue.push(
        candidate.category === OTHER_VENUES_CATEGORY && candidate.otherVenue === true
          ? candidate
          : { ...candidate, category: OTHER_VENUES_CATEGORY, otherVenue: true },
      );
    } else {
      onVenue.push(candidate);
    }
  }
  return { explicitVenue, onVenue, otherVenue };
}

function noListingOnVenueLine(explicitVenue: ExplicitVenueQuery): string {
  return `No listing on ${explicitVenue.venueLabel}.`;
}

/**
 * The notes beside the results: the index a bare root names, data the query asks for that no source
 * carries yet, the central bank it names, the setting it names ("light theme"), and for an empty search the catalog, unless one of those or the functions listed already said where to look instead.
 */
function searchNotes(
  query: string,
  candidates: TickerSearchCandidate[],
  functions: readonly SearchFunctionMatch[],
  fate: SearchFate,
  venueQuery = query,
): string[] {
  const { explicitVenue, onVenue } = splitExplicitVenueCandidates(venueQuery, candidates);
  const gap = knownGapMessage(query);
  const bank = searchedCentralBank(query);
  const setting = commandPointer(query);
  const empty = onVenue.length === 0 && !fate.stopped;
  const emptyHint = empty && !gap && !bank && !setting && functions.length === 0
    ? (explicitVenue ? noListingOnVenueLine(explicitVenue) : emptySearchHint(query))
    : null;
  // A gap line that names the index (TNX's yield line names ^TNX) says it once.
  return [...fate.notes, ...formerIssuerNotes(onVenue, fate), gap ? null : indexRootNote(query, onVenue), gap, bank ? centralBankLine(bank) : null, setting,
    emptyHint]
    .filter((note): note is string => !!note);
}

/** The functions an empty search lists: each with what it does, whole, since that is why it matched. */
function renderFunctionMatches(functions: readonly SearchFunctionMatch[], hasListings = false): string {
  const width = Math.min(cliTerminalWidth() ?? 100, 100);
  return [
    renderSection("Functions"),
    ...renderDefinitions(functions.map((match) => [`${match.token}  ${match.label}`, match.description] as const), { width, termStyle: cliStyles.command }),
    "",
    ...wrapText((hasListings ? "" : "No ticker or company matches. ") + "gloom catalog <function> shows a function's options and examples.", width)
      .map((line) => cliStyles.muted(line)),
  ].join("\n");
}

export function buildSearchReport({
  query,
  candidates,
  series = [],
  functions = [],
  fate = NO_SEARCH_FATE,
  pointToCatalog = false,
  readAs,
  exchangeQualified,
}: {
  query: string;
  candidates: TickerSearchCandidate[];
  /** Data catalog series the query names: data, such as a price or a rate, that no ticker is. */
  series?: readonly SeriesMatch[];
  /** The functions that carry every word of a query no ticker matches. */
  functions?: readonly SearchFunctionMatch[];
  /** What became of the symbol searched for: a listing that stopped trading, a company that left it. */
  fate?: SearchFate;
  /** End with the catalog hint whatever search found: `quote` searched a phrase the user did not ask to search. */
  pointToCatalog?: boolean;
  /** What the query was searched as: "Read VIX.X as ^VIX (Cboe Volatility Index)." */
  readAs?: string;
  /** True when the search query targeted an explicit exchange (e.g. `TLT.V`, `TLT:TSXV`). */
  exchangeQualified?: boolean;
}): string {
  const { explicitVenue, onVenue, otherVenue } = splitExplicitVenueCandidates(query, candidates);
  const orderedCandidates = [...onVenue, ...otherVenue];
  // Every note is prose: it wraps to a narrow --width.
  const lines = [renderSection(`Search: ${query}`)];
  if (readAs) lines.push("", wrapToTerminal(readAs));
  const notes = [...fate.notes, ...formerIssuerNotes(onVenue, fate)];
  if (notes.length > 0) lines.push("", ...notes.map((note) => wrapToTerminal(note)));
  const gap = knownGapMessage(query);
  const indexNote = gap ? null : indexRootNote(query, onVenue);
  if (indexNote) lines.push("", wrapToTerminal(indexNote));
  if (gap) lines.push("", wrapToTerminal(gap));
  const bank = searchedCentralBank(query);
  if (bank) lines.push("", wrapToTerminal(centralBankLine(bank)));
  const setting = commandPointer(query);
  if (setting) lines.push("", wrapToTerminal(setting));
  const charted = renderSeriesMatches(query, series, SEARCH_SERIES_LIMIT, cliTerminalWidth() ?? 100);
  // A query that names the data ("carbon", "day-ahead") lists its series first; words that happen to
  // be in a series name ("apple") list them after the tickers.
  const seriesFirst = series.some((match) => match.exact);
  if (charted && (seriesFirst || onVenue.length === 0)) lines.push("", charted);
  // The symbol asked for goes first, though search no longer lists it.
  if (fate.stopped) lines.push("", renderStoppedListing(fate.stopped));

  if (functions.length && onVenue.length) lines.push("", renderFunctionMatches(functions, true));
  if (onVenue.length === 0) {
    if (fate.stopped) return lines.join("\n");
    if (explicitVenue) {
      lines.push("", cliStyles.muted(wrapToTerminal(noListingOnVenueLine(explicitVenue))));
      if (otherVenue.length === 0) {
        if (pointToCatalog) lines.push("", cliStyles.muted(wrapToTerminal(catalogHint(query))));
        return lines.join("\n");
      }
    } else {
      if (functions.length > 0) lines.push("", renderFunctionMatches(functions));
      else if (!gap && !bank && !setting && !charted) {
        return [...lines, ...hasNonLatinLetters(query) ? [cliStyles.muted(OTHER_SCRIPT_NO_MATCH)]
          : [cliStyles.muted("No matches found."), cliStyles.muted(wrapToTerminal(emptySearchHint(query)))]].join("\n");
      }
      if (pointToCatalog) lines.push("", cliStyles.muted(wrapToTerminal(catalogHint(query))));
      return lines.join("\n");
    }
  }

  const categories = Array.from(new Set(orderedCandidates.map((candidate) => candidate.category)));
  const shared = sharedLabels(orderedCandidates);
  const qualified = exchangeQualified ?? isQualifiedTickerQuery(query);
  // Where a row came from, only when one is saved or from a broker.
  const showSource = orderedCandidates.some((candidate) => searchSourceLabel(candidate));
  for (const category of categories) {
    const categoryRows = orderedCandidates.filter((candidate) => candidate.category === category);
    lines.push("");
    const showManager = categoryRows.some((row) => row.snapshotFund);
    lines.push(renderSection(category));
    lines.push(renderTable(
      [
        { header: "Symbol" },
        { header: "Name" },
        { header: "Exchange" },
        { header: "Type" },
        ...(showManager ? [{ header: "Manager" }] : []),
        ...(showSource ? [{ header: "Source" }] : []),
      ],
      categoryRows.map((candidate) => [
        quotableSearchSymbol(candidate, shared, qualified),
        resolveSearchName(candidate),
        candidate.result?.exchange
          || candidate.result?.primaryExchange
          || candidate.ticker?.metadata.exchange
          || candidate.right
          || "—",
        searchType(candidate) ?? "—",
        ...(showManager ? [candidate.snapshotFund?.manager ?? ""] : []),
        ...(showSource ? [searchSourceLabel(candidate) || "—"] : []),
      ]),
    ));
  }
  if (charted && !seriesFirst) lines.push("", charted);
  if (pointToCatalog) lines.push("", cliStyles.muted(wrapToTerminal(catalogHint(query))));

  return lines.join("\n");
}

/**
 * What a search says from its own text, whatever the ticker lookup does: the
 * data no source carries and its proxies ("baltic dry"), the central bank the
 * query names, the setting or report it names.
 */
function localSearchNotes(query: string): string[] {
  const bank = searchedCentralBank(query);
  return [knownGapMessage(query), bank ? centralBankLine(bank) : null, commandPointer(query)].filter((note): note is string => !!note);
}

/**
 * A ticker lookup that was busy or never reached the data service fails only
 * the ticker part of a search: the notes from local text print first (text) or
 * ride in the failure's details (JSON), then the failure says that no tickers
 * were looked up. A search with no such note fails as before.
 */
function failTickerLookup(error: unknown, query: string, printNotes: boolean): never {
  const notes = localSearchNotes(query);
  const busy = isCliFailure(error) && error.code === SEARCH_BUSY_CODE;
  if (notes.length === 0 || !(busy || isNetworkFailure(error))) throw error;
  if (printNotes) console.log([renderSection(`Search: ${query}`), "", ...notes.map((note) => wrapToTerminal(note))].join("\n"));
  const failure = busy ? { code: SEARCH_BUSY_CODE, message: TICKER_SEARCH_BUSY_MESSAGE, retryable: true } : unreachableError();
  return failWithError(printNotes ? failure : { ...failure, details: [failure.details, ...notes].filter(Boolean).join("\n") });
}

/** The busy line after a search's own notes printed: only the ticker lookup is missing. */
const TICKER_SEARCH_BUSY_MESSAGE = "Ticker search is busy, try again in a moment.";

/** The functions a search lists when it found no ticker, unless a known gap or a central bank already says where to look. */
function searchedFunctions(
  query: string,
  candidates: readonly TickerSearchCandidate[],
  fate: SearchFate,
  plugins: GloomPlugin[] | undefined,
  context: MarketContext,
): Promise<SearchFunctionMatch[]> {
  // Functions are named in English: a name in another script or an explicit-venue lookup is no function's.
  return candidates.length === 0 && !fate.stopped && !parseExplicitVenueQuery(query) && !knownGapMessage(query) && !searchedCentralBank(query) && plugins && !hasNonLatinLetters(query)
    ? searchFunctionsForCli(query, plugins, context)
    : Promise.resolve([]);
}

/**
 * What `quote "10 year yield"` prints for a phrase that is no ticker and no
 * company's name: what `search` finds for it, then the catalog, where the
 * functions and data series are found by what they do.
 */
export async function phraseSearchReport(phrase: string, context: MarketContext, plugins?: GloomPlugin[]): Promise<string> {
  const candidates = await searchCandidatesForCli({ query: phrase, tickers: await context.store.loadAllTickers(), dataProvider: context.dataProvider });
  const series = findCatalogSeries(plugins ?? [], phrase, "names");
  const functions = await searchedFunctions(phrase, candidates, NO_SEARCH_FATE, plugins, context);
  return buildSearchReport({ query: phrase, candidates, series, functions, pointToCatalog: true });
}

/**
 * Append local name hits only to the read-only search report, after all provider ranking and limits.
 * For funds, use exchange metadata only on an exact listing key. Keep saved names and provider order.
 */
function withListingNames(
  candidates: TickerSearchCandidate[], matches: ListingMatches | null, limit: number,
): { rows: TickerSearchCandidate[]; added: number } {
  if (!matches) return { rows: candidates, added: 0 };
  const { otherCounters } = matches;
  if (otherCounters) {
    candidates = candidates.filter((row) => !otherCounters.has(equityListingKey(row.symbol, candidateExchange(row))));
  }
  if (matches.fundCount) {
    const funds = new Map(matches.listings.map((listing) => [listing.key, listing]));
    candidates = candidates.map((row) => {
      const fund = funds.get(equityListingKey(row.symbol, candidateExchange(row)));
      if (!fund || !("manager" in fund) || row.result?.brokerContract || row.contractKey
        || row.instrumentClass === "derivative" || row.result?.currency && row.result.currency !== "CNY") return row;
      return {
        ...row, snapshotFund: fund, snapshotCurrency: "CNY",
        detail: isSavedCandidate(row) ? row.detail : fund.name,
      };
    });
  }
  const listed = new Set(candidates.map((row) => equityListingKey(row.symbol, candidateExchange(row))));
  const splitAt = candidates.findIndex(isOtherVenueCandidate);
  const onVenue = splitAt >= 0 ? candidates.slice(0, splitAt) : [...candidates];
  const otherVenue = splitAt >= 0 ? candidates.slice(splitAt) : [];
  const appended: TickerSearchCandidate[] = [];
  for (const listing of matches.listings) {
    if (onVenue.length + appended.length >= limit) break;
    if (listed.has(listing.key)) continue;
    listed.add(listing.key);
    const type = "type" in listing ? listing.type : "EQUITY";
    appended.push({
      id: `snapshot:${listing.key}`, kind: "search", category: type === "ETF" ? "Funds & Derivatives" : "Other Matches",
      label: listing.code, symbol: listing.code, exchangeLabel: listing.exchange, right: listing.exchange,
      ...(listing.exchange === "HKEX" ? { snapshotCurrency: listing.currency } : {}),
      ...("manager" in listing ? { snapshotFund: listing, snapshotCurrency: "CNY" } : {}),
      detail: listing.name, instrumentClass: type === "ETF" ? "fund" : type === "INDEX" ? "other" : "equity",
      instrumentType: type, saved: false, searchAliases: [],
    });
  }
  if (appended.length === 0) return { rows: candidates, added: 0 };
  const rows = [...onVenue, ...appended, ...otherVenue].slice(0, limit);
  return { rows, added: appended.length };
}

export async function search(query: string, dependencies: SearchCommandDependencies = {}) {
  const trimmedQuery = query.trim();
  const failCommand = dependencies.fail ?? fail;
  const initMarketDataFn = dependencies.initMarketData ?? initMarketData;
  if (!trimmedQuery) {
    failCommand("Usage: gloom search <query>");
  }

  await withMarketData(initMarketDataFn, async (context) => {
    const { store, dataProvider } = context;
    const names = readListingNames(trimmedQuery);
    const tickers = await store.loadAllTickers();
    // A broker's code for an index (VIX.X, $VIX) searches for the index, as `quote` reads it.
    // So does a symbol written nearly as a listing is (SHY.US, MC.FP, 700.HK): the listing `quote` reads it as.
    const brokerIndex = await readBrokerIndexCode(trimmedQuery, context);
    const nearMiss = brokerIndex ? null : readNearMissListing(trimmedQuery);
    const index = brokerIndex ?? (nearMiss ? { symbol: nearMiss.symbol, readAs: `Read ${nearMiss.typed} as ${nearMiss.symbol}.` } : null);
    const symbol = (index?.symbol ?? trimmedQuery).toUpperCase();
    // A bare symbol's quote and whether it changed (FB is now META) are asked beside the search, so they cost no wait.
    const bare = BARE_SYMBOL.test(symbol);
    const savedExchange = tickers.find((ticker) => ticker.metadata.ticker.toUpperCase() === symbol)?.metadata.exchange ?? "";
    const quote = bare ? loadSearchedQuote(symbol, savedExchange, dataProvider) : null;
    const changes = bare ? startTickerChangeLookup(dataProvider, symbol) : null;
    // With no quote, its US line's last bars, to list a retired symbol (STPP) with its last day.
    const ending = quote?.then((quoted) => quoted ? null : loadNoQuoteEnding({ symbol }, dataProvider));
    // A name typed in Japanese (トヨタ, ドル円) searches for the listings it names, which are named in Latin letters.
    const japanese = index ? null : await readJapaneseName(trimmedQuery);
    let offlineNote: string | undefined;
    const searched = japanese
      ? await japaneseNameCandidates(japanese.listings, tickers, dataProvider).catch((error: unknown) => failTickerLookup(error, trimmedQuery, !dependencies.printResult))
      : await searchCandidatesForCli({
        query: index?.symbol ?? trimmedQuery,
        tickers,
        dataProvider,
        totalLimit: dependencies.limit,
        ...quote ? { quote } : {},
      }).catch(async (error: unknown) => {
        const busy = isCliFailure(error) && error.code === SEARCH_BUSY_CODE;
        if (!(busy || isNetworkFailure(error)) || !await names) return failTickerLookup(error, trimmedQuery, !dependencies.printResult);
        offlineNote = "Ticker search unavailable. Showing local company names only.";
        return [];
      });
    // A name in kanji alone is the service's to read first (中電 is CLP in Hong Kong); a Tokyo company's whole name it
    // finds nothing for (中電工) is read from the Tokyo list.
    const exact = searched.length === 0 && !japanese && !index && isKanjiOnlyName(trimmedQuery) ? await readExactJapaneseName(trimmedQuery) : null;
    const literal = exact
      ? await japaneseNameCandidates(exact.listings, tickers, dataProvider).catch((error: unknown) => failTickerLookup(error, trimmedQuery, !dependencies.printResult))
      : searched;
    const reading = japanese ?? exact;
    const readAs = index?.readAs ?? (reading ? japaneseNameReadAs(trimmedQuery, reading) : undefined);
    const fate = quote && changes ? await searchFate(symbol, literal, await quote, dataProvider, changes, ending) : NO_SEARCH_FATE;

    const queryForVenue = index?.symbol ?? trimmedQuery;
    const series = findCatalogSeries(dependencies.plugins ?? [], trimmedQuery, "names");
    const bank = searchedCentralBank(trimmedQuery);
    // A query that names no ticker may name what a function does.
    const functions = await searchedFunctions(trimmedQuery, literal, fate, dependencies.plugins, context);
    // A cold or failed optional chunk must never hold a literal result.
    const hasLiteralOnVenue = splitExplicitVenueCandidates(queryForVenue, literal).onVenue.length > 0;
    const literalReady = hasLiteralOnVenue || fate.stopped || functions.length || series.length || bank;
    const fundText = fundQuery(trimmedQuery)?.text;
    const fundLookup = fundText && (fundText.includes("ETF") || /[\d\p{Script=Han}]/u.test(fundText));
    const matches = literalReady && !isCounterName(trimmedQuery) && !fundLookup
      ? await Promise.race([names, Promise.resolve(null)]) : await names;
    const { rows: candidates, added } = withListingNames(literal, matches, dependencies.limit ?? 10);
    const { explicitVenue, onVenue, otherVenue } = splitExplicitVenueCandidates(queryForVenue, candidates);
    // Keep literal ticker answers untouched. A provider may already supply the first line of a Chinese name.
    const hasHK = matches?.listings.some((listing) => listing.exchange === "HKEX");
    const named = hasHK && /\p{Script=Han}/u.test(trimmedQuery) && onVenue.some((row) => {
      const key = equityListingKey(row.symbol, candidateExchange(row));
      return matches?.listings.some((listing) => listing.key === key);
    });
    const count = added || named ? matches?.listings.length ?? 0 : 0;
    const fundCount = matches?.fundCount ?? 0;
    const matchNote = fundCount > 1 && !hasHK ? `${fundCount} ETFs match. Use the exchange-qualified code to select one.`
      : count > 1 ? `${count} ${hasHK ? "local" : "mainland"} listings match. Use the exchange-qualified code to select one.` : undefined;
    const reportNote = [readAs, offlineNote, matchNote].filter(Boolean).join(" ") || undefined;
    if (offlineNote || (!onVenue.length && !fate.stopped && !series.length && !functions.length && !bank && !commandPointer(trimmedQuery))) {
      process.exitCode = 1;
    }
    const exchangeQualified = isQualifiedTickerQuery(queryForVenue);
    if (dependencies.printResult) {
      const warnings = searchNotes(trimmedQuery, candidates, functions, fate, queryForVenue);
      dependencies.printResult({
        data: [...fate.stopped ? [stoppedListingRow(fate.stopped)] : [], ...searchCandidateRows(onVenue, { exchangeQualified })],
        metadata: { query: trimmedQuery, ...(fundCount ? { etfMatchCount: fundCount } : {}),
          ...(count && (!fundCount || hasHK) ? { [hasHK ? "localMatchCount" : "mainlandMatchCount"]: count } : {}),
          ...(explicitVenue ? { requestedExchange: explicitVenue.venueLabel } : {}),
          ...(otherVenue.length ? { otherVenues: searchCandidateRows(otherVenue, { exchangeQualified: true }) } : {}),
          ...(index ? { searched: index.symbol } : {}), ...(series.length ? { series } : {}), ...(functions.length ? { functions } : {}),
          ...(bank ? { centralBank: { id: bank.id, name: bank.name, place: bank.place, function: "CBR" } } : {}) },
        warnings: reportNote || warnings.length ? [...reportNote ? [reportNote] : [], ...warnings] : undefined,
      }, {
        columns: [
          { key: "category", header: "Category" },
          { key: "symbol", header: "Symbol" },
          { key: "name", header: "Name" },
          { key: "exchange", header: "Exchange" },
          { key: "type", header: "Type" },
          ...(fundCount ? [{ key: "manager", header: "Manager" }] : []),
          { key: "source", header: "Source" },
          ...fate.stopped ? [{ key: "lastTraded", header: "Last traded" }, { key: "lastPrice", header: "Last price" }] : [],
        ],
      });
      return;
    }

    console.log(buildSearchReport({
      query: trimmedQuery,
      candidates,
      series,
      functions,
      fate,
      readAs: reportNote,
      exchangeQualified,
    }));
  });
}
