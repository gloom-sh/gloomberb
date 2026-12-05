import { logFailure } from "../utils/log-failure";
import type { DataProvider } from "../types/data-provider";
import type { Quote } from "../types/financials";
import type { InstrumentSearchResult } from "../types/instrument";
import { canonicalExchange, isUsEquityExchange, isUsListingExchange, parsePublicTickerKey } from "../utils/exchanges";
import { companyLines, companyNameExtraWords, companyNameMatch, foldNameLetters, namedByService, otherLegalFormCompany, runTogether, sameCompany, shortCompanyName } from "./company-name";
import { LISTING_SEARCH_LIMIT } from "./search";
import { isFundReceipt, lineDistance, primaryCompanyLine, supplementUsFundHomeListings } from "./search/home-listing";
import { classifyInstrumentKind, isCryptoInstrumentType } from "./search/ranking";
import { isProviderBusy, type ProviderBusyError } from "../sources/provider-errors";
import { readTerminalListingCode, type TerminalListing, type TerminalListingCode } from "./terminal-codes";
import { hasNonLatinLetters } from "../utils/typed-text";
import { formerIssuerLine } from "./ticker-changes";
import { listingSuffixVenue } from "../sources/listing-symbols";

export interface CompanyNameListing {
  symbol: string;
  /** Canonical code of its exchange; empty for a US symbol read bare (a line its company `moved` to). */
  exchange: string;
  /** The listing's name as search gives it. */
  name: string;
  /** The service marked the listing with the name as typed (`searchAliases`): the company it means by it. */
  named?: true;
  /** The service marks the listing as its company's home line (`homeListing`). */
  home?: true;
  /** Common stock matching the run-together name when the primary match is a fund/index (e.g., "JP Morgan" -> JPM). */
  meant?: Omit<CompanyNameListing, "meant">;
  /** One-line symbol-move notice when the US line moved to a new ticker (e.g., "GETY became GETYQ on 2026-10-22"). */
  moved?: string;
  /** Same-company dual listings under the same symbol (`SYM:EXCH`), excluding OTC, receipts, and secondary US venues. */
  otherLines?: string[];
}

/** Looks up whether a listing's issuer moved to another symbol; returns the new symbol and notice, or null. */
export type MovedLineLookup = (
  listing: { symbol: string; exchange: string; quote: Quote | null; name: string | null },
) => Promise<{ symbol: string; note: string } | null>;

/** Non-common share classes even if search tags them as equity. */
const NOT_COMMON = /preferred|warrant|right|unit|note|bond|debenture/i;
/** Bond/debt name patterns (coupon %, subordinated, maturity date) misclassified by venues as equity. */
const DEBT_NAME = /\d(?:[.,]\d+)?\s?%|\bsubordinated\b|\b(?:notes?|bonds?|debentures?)\s+due\b|\bdue\s+(?:\d{1,2}\s+\p{L}+\s+)?(?:19|20)\d{2}\b/iu;

/** True when a search row is a bond or non-common instrument by type or name. */
export function isDebtLine(type: string, name: string | null | undefined): boolean {
  return NOT_COMMON.test(type) || DEBT_NAME.test(name ?? "");
}

/** Minimum listing lines across venues to treat a company as broadly listed. */
const BROAD_COMPANY_LINES = 3;
const RECEIPT = /depositary|^(?:ADR|ADS|GDR|CDR|BDR)$/i;

/** Search query variants: raw input, stripped legal form, and accent-folded form. */
export function companyNameQueries(typed: string): string[] {
  const name = typed.trim();
  return [...new Set([name, shortCompanyName(name), foldNameLetters(shortCompanyName(name))])].filter(Boolean);
}

/** Fallback query dropping the first word for 3+ word names whose full query only returned foreign/ADR lines. */
function homeLineQuery(typed: string): string | null {
  const words = foldNameLetters(shortCompanyName(typed.trim())).split(/\s+/).filter(Boolean);
  return words.length >= 3 ? words.slice(1).join(" ") : null;
}

const TICKER_WORD = /^\$?[A-Z0-9]{1,6}(?:[.\-/:][A-Z0-9]{1,6})*$/;

/** True when every whitespace-separated token looks like a ticker rather than a company name. */
function wordsAreTickers(typed: string): boolean {
  const words = typed.trim().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.every((word) => TICKER_WORD.test(word));
}

/** Multi-word list entries are treated as company names rather than symbols. */
export function isCompanyNameInput(input: string): boolean {
  return /\S\s+\S/.test(input.trim());
}

/**
 * Resolves a typed company name to its primary listing, excluding derivatives, preferreds, and debt.
 * Ranking: exact word count (no extra words) -> exact vs abbreviated match -> stock/receipt over fund/index ->
 * home listing -> plain lines -> cross-listings -> receipts -> service alias -> US venue -> shortest symbol -> search order.
 * Then prefers `primaryCompanyLine` for the matched company.
 * Options: `quoted` falls back within the same company to the first priced line; `meant` attaches run-together US stock
 * for fund/index matches; `oneWord` restricts single-word matches to top result, alias, or exact name (never crypto/abbreviations).
 * Throws `ProviderBusyError` if search was rate-limited and produced no match.
 */
export async function findListingOfCompanyName(
  dataProvider: Pick<DataProvider, "search"> & Partial<Pick<DataProvider, "getQuote">>,
  typed: string,
  options: { meant?: boolean; oneWord?: boolean; quoted?: boolean; movedLine?: MovedLineLookup } = {},
): Promise<CompanyNameListing | null> {
  const name = typed.trim();
  if (!name) return null;
  const queries = companyNameQueries(name);
  const answers = await Promise.all(queries.map((query) => searchListings(dataProvider, query)));
  const busy = answers.find(isProviderBusy);
  let results = await supplementUsFundHomeListings(name, answers.flatMap((answer) => Array.isArray(answer) ? answer : []));
  let listed = rankCompanyLines(name, results, options);
  // A company the answers list only abroad or by receipts (Türk Hava Yolları on Frankfurt and OTC) is searched again
  // under its later words, which can list its home line: THYAO in Istanbul. A line of tickers (`V MCO CPRT`) that
  // search found nothing for names no company, abroad or at home, so a shorter line would find nothing either.
  const lead = listed.find((listing) => listing.namesCompany);
  const tickersOnly = results.length === 0 && wordsAreTickers(name);
  const again = !options.oneWord && !tickersOnly && (!lead || (!lead.home && lead.rank[3]! > 1)) ? homeLineQuery(name) : null;
  if (again && !queries.includes(again)) {
    const more = await searchListings(dataProvider, again);
    if (Array.isArray(more) && more.length) {
      results = [...results, ...more];
      listed = rankCompanyLines(name, results, options);
    }
  }
  // The service's first answer, marked as its company's home, with every word typed in its name word for word.
  const servedFirst = listed.some((listing) => namedByService(name, listing.result)) ? undefined
    : listed.find((listing) => listing.served && listing.namesCompany && listing.result.symbol.toUpperCase() !== name.toUpperCase());
  const first = servedFirst ?? (options.oneWord ? broadlyListedInstead(listed) : undefined) ?? listed.find((listing) => listing.namesCompany);
  return settleCompanyListing(dataProvider, name, first, listed, results, busy, options);
}

/** Search's rows that can be the company a name means, nearest the name first (`findListingOfCompanyName`). */
function rankCompanyLines(name: string, results: readonly InstrumentSearchResult[], options: { oneWord?: boolean }) {
  // The name typed with its legal form under another form is another company, one word further from the name, and
  // the marks the service gave it for the name without the form are not its: OWL (Blue Owl Capital Inc.) for
  // "Blue Owl Capital Corporation", which is OBDC.
  const otherForm = otherLegalFormCompany(name, results.map((result) => result.name));
  return results.flatMap((result, order) => {
    const exchange = listedExchange(result);
    const type = listedType(result);
    const other = otherForm(result.name);
    const named = !other && namedByService(name, result);
    const found = named ? { extra: 0, abbreviated: 0 } : companyNameMatch(name, result.name);
    const match = found && other ? { ...found, extra: found.extra + 1 } : found;
    if (!exchange || match == null || classifyInstrumentKind(type) === "derivative" || isDebtLine(type, result.name)
      || parsePublicTickerKey(result.symbol).exchange) return [];
    // A word alone names a company by these lines only; the company's other lines are still its lines.
    const namesCompany = !(options.oneWord && (match.abbreviated > 0 || isCryptoInstrumentType(type) || !(order === 0 || named || match.extra === 0)));
    // A receipt is a company's shares too, however search types it ("Depositary Receipt" or "American Depositary Receipt"),
    // unless it is one on a fund search lists under its name: the Tracker Fund's Thai receipt is the fund's line.
    const stock = RECEIPT.test(type) ? (isFundReceipt(result, results) ? 1 : 0) : classifyInstrumentKind(type) === "equity" ? 0 : 1;
    const home = !other && result.homeListing === true;
    const line = home ? 0 : 1 + lineDistance(type, exchange, result.symbol);
    return [{
      result, exchange, stock, home, namesCompany, other,
      // The service's first answer, marked as its company's home, with every word typed in its name word for word.
      served: order === 0 && home && match.abbreviated === 0 && stock === 0 && classifyInstrumentKind(type) === "equity",
      rank: [match.extra, match.abbreviated, stock, line, named ? 0 : 1, isUsListingExchange(exchange) ? 0 : 1, result.symbol.length, order],
    }];
  }).sort((left, right) => {
    const at = left.rank.findIndex((value, index) => value !== right.rank[index]);
    return at < 0 ? 0 : left.rank[at]! - right.rank[at]!;
  });
}

type RankedCompanyLine = ReturnType<typeof rankCompanyLines>[number];

/** At most this many of a company's other lines are named (`CompanyNameListing.otherLines`). */
const MAX_OTHER_LINES = 2;

/** Settles the winning candidate to its primary line, a quoted line, or a moved US symbol. */
async function settleCompanyListing(
  dataProvider: Pick<DataProvider, "search"> & Partial<Pick<DataProvider, "getQuote">>,
  name: string,
  first: RankedCompanyLine | undefined,
  listed: readonly RankedCompanyLine[],
  results: readonly InstrumentSearchResult[],
  busy: ProviderBusyError | undefined,
  options: { meant?: boolean; quoted?: boolean; movedLine?: MovedLineLookup },
): Promise<CompanyNameListing | null> {
  // Listings are named in Latin letters: a name in another script ("任天堂 ソニー") names none, answered or not.
  if (!first && busy && !hasNonLatinLetters(name)) throw busy;
  if (!first) return null;
  // Another line the service marks as a home is another company's (Siemens Ltd. on NSE, for "SIEMENS AG"), and
  // so is a line named as that one is (Siemens Ltd. on BSE).
  const otherHomesThan = (lead: typeof first) => {
    const homes = new Set(listed.filter((listing) => listing.home && listing !== lead).map(({ result }) => plainName(result.name)));
    homes.delete(plainName(lead.result.name));
    return homes;
  };
  // The listing `search` calls the company's primary leads, though its name says more than the one typed: the
  // name typed opens what a search for it lists first (LHA on XETRA for "lufthansa", not LUFTHANSA on Budapest).
  const named = namedByService(name, first.result);
  const firstHomes = otherHomesThan(first);
  // Never a line of another business its name is in (`companyLines`): Siemens Energy AG is not Siemens AG's.
  const lead = first.home ? first : primaryCompanyLine(first, companyLines(first, listed, lineFacts).filter((listing) => listing === first
    || (!listing.home && !firstHomes.has(plainName(listing.result.name)) && listing.stock === first.stock && listing.other === first.other
    && (!named || companyNameExtraWords(listing.result.name, first.result.name) != null))),
  ({ result, exchange }) => ({ distance: lineDistance(listedType(result), exchange, result.symbol), score: result.popularity ?? null }),
  { named });
  // The lead may give way to its company's other lines: as near the name and of its kind.
  const otherHomes = otherHomesThan(lead);
  const lines = [lead, ...companyLines(lead, listed, lineFacts).filter((listing) => listing !== lead && !listing.home
    && !otherHomes.has(plainName(listing.result.name))
    && listing.rank.slice(0, NAME_RANKS).every((value, index) => value === lead.rank[index]))];
  const quoted = options.quoted ? await firstQuoted(dataProvider, lines, options.movedLine) : { line: lead, moved: null };
  const best = quoted.line;
  const found: CompanyNameListing = quoted.moved
    // The line it moved to is a US symbol, read bare as `quote` reads one (GETYQ, which trades over the counter).
    ? { symbol: quoted.moved.symbol, exchange: "", name: best.result.name, moved: quoted.moved.note }
    : {
      // A vendor's venue suffix on the venue it names is the listing's own code: GARAN.IS on BIST is GARAN there. An
      // index keeps the symbol its sources quote it by (XU100.IS, as ^GSPC): there is no share code to read it as.
      symbol: /^index$/i.test(listedType(best.result).trim()) ? best.result.symbol.toUpperCase()
        : suffixFree(best.result.symbol.toUpperCase(), best.exchange),
      exchange: best.exchange, name: best.result.name,
      ...namedByService(name, best.result) ? { named: true as const } : {},
      ...best.home ? { home: true as const } : {},
    };
  // The same symbol under the same name: a line under another symbol or name can be another company's (AEON on AMEX
  // beside Aeon Co.'s 8267 on JPX), however alike the names.
  const bestSymbol = suffixFree(best.result.symbol.toUpperCase(), best.exchange);
  const otherLines = quoted.moved || best.stock ? [] : [...new Set(companyLines(best, listed, lineFacts).flatMap((listing) => {
    if (listing === best || listing.stock || listing.exchange === best.exchange || otherHomes.has(plainName(listing.result.name))) return [];
    if (plainName(listing.result.name) !== plainName(best.result.name)) return [];
    if (suffixFree(listing.result.symbol.toUpperCase(), listing.exchange) !== bestSymbol) return [];
    if (lineDistance(listedType(listing.result), listing.exchange, listing.result.symbol) !== 0) return [];
    // Over the counter, a line quotes shares listed elsewhere; so does another US venue of a US line (IEX).
    if (listing.exchange.startsWith("OTC") || listing.exchange === "PNK" || listing.exchange === "PINK") return [];
    if (isUsVenue(best.exchange) && (isUsVenue(listing.exchange) || isUsEquityExchange(listing.exchange))) return [];
    return [`${suffixFree(listing.result.symbol.toUpperCase(), listing.exchange)}:${listing.exchange}`];
  }))].slice(0, MAX_OTHER_LINES);
  const listing = otherLines.length ? { ...found, otherLines } : found;
  const meant = best.stock && options.meant ? await stockNamedRunTogether(dataProvider, name, results) : null;
  return meant ? { ...listing, meant } : listing;
}

/** Finds a merged-away company via `formerIssuer` metadata on its successor listing, or null. */
export async function findFormerIssuerOfName(
  dataProvider: Pick<DataProvider, "search">,
  typed: string,
): Promise<{ note: string; successor: string } | null> {
  const name = typed.trim();
  if (!/\p{L}/u.test(name)) return null;
  const answer = await searchListings(dataProvider, name);
  if (!Array.isArray(answer)) return null;
  for (const result of answer) {
    const former = result.formerIssuer;
    if (!former?.symbol || !former.name || !former.until || !companyNameMatch(name, former.name)) continue;
    const successor = former.successor?.symbol?.trim() ? former.successor : { symbol: result.symbol, name: result.name };
    return { note: formerIssuerLine(former.symbol, former, successor), successor: successor.symbol.toUpperCase() };
  }
  return null;
}

/** The ranks that say how near a listing's name is to the one typed, and whether it is a stock: one company's lines share them. */
const NAME_RANKS = 3;

/** Lines past the first a name's listing is asked a quote for, at once, when the first has none. */
const QUOTE_FALLBACKS = 4;

interface RankedListing {
  result: InstrumentSearchResult;
  exchange: string;
}

/** A US exchange, or the US over-the-counter market a line moves to when it leaves one. */
function isUsVenue(exchange: string): boolean {
  return isUsListingExchange(exchange) || exchange.startsWith("OTC") || exchange === "PNK";
}

/** Returns the first line in `lines` with a live quote, following moved US tickers before foreign fallbacks. */
async function firstQuoted<T extends RankedListing>(
  dataProvider: Partial<Pick<DataProvider, "getQuote">>,
  lines: readonly T[],
  movedLine?: MovedLineLookup,
): Promise<{ line: T; moved: { symbol: string; note: string } | null }> {
  const first = lines[0]!;
  const only = (line: T) => ({ line, moved: null });
  if (!dataProvider.getQuote) return only(first);
  const quoteOf = ({ result, exchange }: RankedListing) => dataProvider.getQuote!(result.symbol.toUpperCase(), exchange);
  let quote: Quote | null = null;
  try {
    quote = await quoteOf(first) ?? null;
  } catch (error) {
    // A busy source says nothing of the listing; any other failure is a listing with no quote.
    if (isProviderBusy(error)) return only(first);
  }
  if (movedLine && isUsVenue(first.exchange)) {
    const symbol = first.result.symbol.toUpperCase();
    const moved = await movedLine({ symbol, exchange: first.exchange, quote, name: first.result.name?.trim() || null });
    if (moved && moved.symbol.toUpperCase() !== symbol) return { line: first, moved: { ...moved, symbol: moved.symbol.toUpperCase() } };
  }
  if (hasPrice(quote)) return only(first);
  // A US line no source prices (ZION on IEX, as search lists it) is its symbol's: the US listing its own quote names
  // and prices (ZION on NASDAQ), as `quote ZION` reads it. The US venues share one symbol, so it is the same company.
  if (isUsEquityExchange(first.exchange)) {
    const own = await dataProvider.getQuote(first.result.symbol.toUpperCase(), "").catch(() => {
      // Intentional ignore: with no quote of its own, the symbol's other lines are asked below.
      return null;
    });
    const venue = canonicalExchange(own?.listingExchangeName || own?.exchangeName);
    if (hasPrice(own) && venue && venue !== first.exchange && isUsEquityExchange(venue)) return only({ ...first, exchange: venue });
  }
  const keys = new Set([listingKey(first)]);
  const next: T[] = [];
  for (const line of lines) {
    if (next.length === QUOTE_FALLBACKS) break;
    if (keys.has(listingKey(line))) continue;
    keys.add(listingKey(line));
    next.push(line);
  }
  const priced = await Promise.all(next.map((line) => quoteOf(line).then(hasPrice).catch(() => {
    // Intentional ignore: a line whose quote fails is a line with no quote.
    return false;
  })));
  return only(next.find((_, index) => priced[index]) ?? first);
}

/** For single-word queries where the top match is a single-venue stock, prefers a broadly listed company on that same venue (e.g., GARAN over Garanti Faktoring). */
function broadlyListedInstead<T extends { result: InstrumentSearchResult; exchange: string; stock: number; namesCompany: boolean; rank: number[] }>(
  listed: readonly T[],
): T | undefined {
  const top = listed.find((listing) => listing.rank.at(-1) === 0);
  if (!top || !top.namesCompany || top.stock !== 0) return undefined;
  const linesOf = (lead: T) => listed.filter((listing) => sameCompany(listing.result.name, lead.result.name));
  if (new Set(linesOf(top).map((listing) => listing.exchange)).size > 1) return undefined;
  return listed.find((listing) => listing.exchange === top.exchange && listing.stock === 0 && listing.rank[1] === 0
    && !sameCompany(listing.result.name, top.result.name)
    && linesOf(listing).length >= BROAD_COMPANY_LINES
    && new Set(linesOf(listing).map((line) => line.exchange)).size >= BROAD_COMPANY_LINES - 1);
}

function lineFacts({ result, exchange, home }: { result: InstrumentSearchResult; exchange: string; home: boolean }) {
  return { name: result.name, exchange, receipt: RECEIPT.test(listedType(result)), home };
}

function suffixFree(symbol: string, exchange: string): string {
  const own = listingSuffixVenue(symbol, exchange);
  return own && own.exchange === exchange ? own.symbol : symbol;
}

/** Normalized uppercase name for cross-venue comparison ("SIEMENS LTD"). */
function plainName(name: string | null | undefined): string {
  return foldNameLetters(name ?? "").toUpperCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function listingKey({ result, exchange }: RankedListing): string {
  return `${result.symbol.toUpperCase()}:${exchange}`;
}

function hasPrice(quote: { price?: number } | null | undefined): boolean {
  return !!quote && Number.isFinite(quote.price) && quote.price !== 0;
}

/** True if search aliases `word` to a listing with a different symbol (`searchAliases`). */
export async function marksAnotherListing(dataProvider: Partial<Pick<DataProvider, "search">>, word: string): Promise<boolean> {
  if (typeof dataProvider.search !== "function") return false;
  const answer = await searchListings(dataProvider as Pick<DataProvider, "search">, word.trim());
  return Array.isArray(answer) && answer.some((result) =>
    result.symbol.toUpperCase() !== word.trim().toUpperCase() && namedByService(word, result));
}

/** Returns a listing aliased by `word` under another symbol off `exchange`, or null. */
export async function serviceMarkedOtherListing(dataProvider: Partial<Pick<DataProvider, "search">>, word: string,
  exchange: string): Promise<{ symbol: string; exchange: string; name: string } | null> {
  if (typeof dataProvider.search !== "function") return null;
  const answer = await searchListings(dataProvider as Pick<DataProvider, "search">, word.trim());
  const marked = Array.isArray(answer) ? answer.find((result) => result.symbol.toUpperCase() !== word.trim().toUpperCase()
    && namedByService(word, result) && !!listedExchange(result) && listedExchange(result) !== canonicalExchange(exchange)
    && !parsePublicTickerKey(result.symbol).exchange) : undefined;
  return marked ? { symbol: marked.symbol.toUpperCase(), exchange: listedExchange(marked), name: marked.name } : null;
}

/** Returns the listing of `symbol` aliased by `word` (e.g., `^VIX` for "VIX"), or null. */
export async function serviceMarkedListing(dataProvider: Partial<Pick<DataProvider, "search">>, word: string,
  symbol: string): Promise<{ symbol: string; exchange: string; name: string } | null> {
  if (typeof dataProvider.search !== "function") return null;
  const answer = await searchListings(dataProvider as Pick<DataProvider, "search">, word.trim());
  const marked = Array.isArray(answer) ? answer.find((result) => result.symbol.toUpperCase() === symbol.toUpperCase()
    && namedByService(word, result)) : undefined;
  return marked ? { symbol: marked.symbol.toUpperCase(), exchange: listedExchange(marked), name: marked.name } : null;
}

/** Returns a renamed symbol on `exchange` aliased by `code:exchange` (e.g., ROG -> ROP on SWX), or null. */
export async function serviceRenamedLine(dataProvider: Partial<Pick<DataProvider, "search">>, code: string,
  exchange: string): Promise<{ symbol: string; exchange: string; name: string } | null> {
  if (typeof dataProvider.search !== "function") return null;
  const venue = canonicalExchange(exchange);
  const answer = await searchListings(dataProvider as Pick<DataProvider, "search">, `${code.trim()}:${venue}`);
  const line = Array.isArray(answer) ? answer.find((result) => result.symbol.toUpperCase() !== code.trim().toUpperCase()
    && listedExchange(result) === venue && !parsePublicTickerKey(result.symbol).exchange && namedByService(code, result)) : undefined;
  return line ? { symbol: line.symbol.toUpperCase(), exchange: venue, name: line.name } : null;
}

function searchListings(dataProvider: Pick<DataProvider, "search">, query: string): Promise<InstrumentSearchResult[] | ProviderBusyError> {
  return dataProvider.search(query, { limit: LISTING_SEARCH_LIMIT })
    .catch((error: unknown): InstrumentSearchResult[] | ProviderBusyError => {
      if (isProviderBusy(error)) return error;
      logFailure("tickers-company-name-listing", "Could not search company listings")(error);
      return [];
    });
}

function listedExchange(result: InstrumentSearchResult): string {
  return canonicalExchange(result.exchange === "SMART" ? result.primaryExchange : result.exchange || result.primaryExchange);
}

function listedType(result: InstrumentSearchResult): string {
  return result.brokerContract?.secType || result.type || "";
}

/** Finds a US common stock whose name starts with the multi-word input run together (e.g., "JP Morgan" -> JPMorgan). */
async function stockNamedRunTogether(
  dataProvider: Pick<DataProvider, "search">,
  typed: string,
  results: readonly InstrumentSearchResult[],
): Promise<Omit<CompanyNameListing, "meant"> | null> {
  const wanted = runTogether(typed);
  if (wanted.length < 4 || !/\s/.test(typed.trim())) return null;
  const stockOf = (rows: readonly InstrumentSearchResult[]) => rows.find((result) => {
    const type = listedType(result);
    return classifyInstrumentKind(type) === "equity" && !NOT_COMMON.test(type) && !RECEIPT.test(type)
      && isUsListingExchange(listedExchange(result)) && !parsePublicTickerKey(result.symbol).exchange
      && (runTogether(result.name).startsWith(wanted) || namedByService(typed, result));
  });
  let stock = stockOf(results);
  if (!stock) {
    const answer = await searchListings(dataProvider, typed.trim().replace(/\s+/g, ""));
    stock = Array.isArray(answer) ? stockOf(answer) : undefined;
  }
  return stock ? { symbol: stock.symbol.toUpperCase(), exchange: listedExchange(stock), name: stock.name } : null;
}

/** `BRK.B`, `BRK-B` and `BRK/B` alike. */
const shareClassSymbol = (symbol: string) => symbol.trim().toUpperCase().replace(/[-/]/g, ".");

/** True when a Bloomberg-style equity code must be verified via search (US without mixed-case `Equity` suffix, or lowercase root). */
function terminalCodeVerified(code: TerminalListingCode): boolean {
  const us = !code.exchange || isUsListingExchange(code.exchange);
  const keyed = /\s[Ee]quity$/.test(code.typed) && !/\p{Ll}/u.test(code.typed.split(" ")[0]!);
  return (us && !keyed) || /\p{Ll}/u.test(code.typed.split(" ")[0]!);
}

/** Parses a terminal listing code that needs no search verification or alternative disambiguation (e.g., `VOD LN`, `7203 JT`). */
export function settledTerminalCode(typed: string): TerminalListingCode | null {
  const code = readTerminalListingCode(typed);
  return code?.market && !code.alternatives && !terminalCodeVerified(code) ? code : null;
}

/**
 * Parses a Reuters or Bloomberg terminal code (`WFC.N`, `MC FP`, `SEAS US Equity`).
 * Verifies ambiguous US/lowercase equity codes and multi-listing alternatives via search;
 * keeps the parsed code if search fails.
 */
export async function readTerminalCodeArg(
  dataProvider: Pick<DataProvider, "search">,
  typed: string,
): Promise<TerminalListingCode | null> {
  const code = readTerminalListingCode(typed);
  if (!code?.market) return code;
  const us = !code.exchange || isUsListingExchange(code.exchange);
  const verify = terminalCodeVerified(code);
  if (!verify && !code.alternatives) return code;
  const listings: TerminalListing[] = [code, ...code.alternatives ?? []];
  try {
    const searched = new Set<string>();
    for (const { symbol } of listings) {
      if (searched.has(shareClassSymbol(symbol))) continue;
      searched.add(shareClassSymbol(symbol));
      const results = await dataProvider.search(symbol, { limit: LISTING_SEARCH_LIMIT });
      for (const listing of listings) {
        const listed = results.find((result) => shareClassSymbol(result.symbol) === shareClassSymbol(listing.symbol)
          && (us ? isUsListingExchange(listedExchange(result)) : listedExchange(result) === listing.exchange));
        // Abroad, the listing goes by search's own spelling of it, as the venue lists it.
        const symbol = listed && !us ? listed.symbol.toUpperCase() : listing.symbol;
        if (listed) return { ...code, symbol, exchange: listing.exchange, key: listing.exchange ? `${symbol}:${listing.exchange}` : symbol };
      }
    }
    return verify ? null : code;
  } catch (error) {
    if (!isProviderBusy(error)) logFailure("tickers-company-name-listing", "Could not search a terminal code's root")(error);
    return code;
  }
}
