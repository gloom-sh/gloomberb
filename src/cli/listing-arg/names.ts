import { logFailure } from "../../utils/log-failure";
import type { Quote } from "../../types/financials";
import type { ListingDeps } from "../../tickers/listing-venues";
import { type CompanyNameListing, isCompanyNameInput, marksAnotherListing, findListingOfCompanyName } from "../../tickers/company-name-listing";
import { type MovedTickerChange, movedAwayChange } from "../../tickers/ticker-changes";
import { lineMayHaveMoved, loadListingFate, type ListingFate } from "../../tickers/listing-fate";
import { companyNameExtraWords, sameCompany } from "../../tickers/company-name";
import { isUsListingExchange } from "../../utils/exchanges";
import { stripStrayEdges } from "../symbol-args";
import { isProviderBusy } from "../../sources/provider-errors";
import { MAJOR_COIN_NAMES } from "../../utils/crypto-pair";
import { primeBoardCoins, boardCoinFor } from "../board-coins";
import { knownGapMessage } from "../known-gaps";
import { commodityNameFuture } from "../../market-data/commodity-names";
import { brokerIndexCode, brokerIndexReadAs } from "../index-roots";
import { isKanjiOnlyName, readExactJapaneseName, japaneseNameChoice, japaneseNameReadAs } from "../../tickers/search/japanese-names";
import { type BareQuote, type ListingArg, ListingArgError, bareQuoteOnce, meantQuestion, nothingTradesAs, parseListingArg } from "./parse";

/**
 * The index a broker's code names, as a listing: VIX.X and $VIX.X at once,
 * $VIX when the sources answer that nothing trades as VIX. `$MOVE` stays
 * Corvex, whose quote then names the index beside it, and `$AAPL` is AAPL, as
 * no index is rooted at it. A quote that fails another way (a timeout, the
 * network) says nothing about what trades, so `$MID` stays MID as typed.
 * Null for anything else.
 */
export async function readBrokerIndexCode(
  raw: string,
  deps: Pick<ListingDeps, "dataProvider">,
  ownQuote: BareQuote = bareQuoteOnce(deps),
): Promise<ListingArg | null> {
  const code = brokerIndexCode(stripStrayEdges(raw).text || raw);
  if (!code) return null;
  if (code.bare && !await nothingTradesAs(code.bare, ownQuote)) return null;
  return { symbol: code.symbol, exchange: "", key: code.symbol, readAs: brokerIndexReadAs(code) };
}

/**
 * A word written as a name is, not as a ticker: letters, at least one small
 * (`Naspers`, `leumi`), no digit, dot or capitals alone (`UNISWAP`, `RY.TO`),
 * which a command reads as typed, at the cost of no extra quote.
 */
export const NAME_WRITTEN_WORD = /^(?=.*\p{Ll})\p{L}[\p{L}&'’-]*$/u;

/** At most this many words typed apart are tried as one company's name (`joinCompanyNameWords`). */
export const MAX_JOINED_NAME_WORDS = 4;

/**
 * At most this many runs of words around one word are searched as a name
 * (`joinedRun`), all at once: its two-word runs, then three, then one of four.
 */
export const MAX_JOINED_NAME_LOOKUPS = 6;

/** `readBrokerIndexCode` for a `$ROOT` code only: the `ROOT.X` codes are read where the listing is parsed. */
export function readDollarIndexCode(raw: string, deps: Pick<ListingDeps, "dataProvider">, ownQuote: BareQuote): Promise<ListingArg | null> {
  return brokerIndexCode(stripStrayEdges(raw).text || raw)?.bare ? readBrokerIndexCode(raw, deps, ownQuote) : Promise.resolve(null);
}

/**
 * The listing a company's name typed where a symbol goes stands for
 * (`findListingOfCompanyName`), saying which one it was read as; null for a
 * symbol, and for a name search finds no listing for, which then fails as a
 * symbol would.
 */
export async function companyNameListingArg(raw: string, deps: ListingDeps): Promise<{ listing: ListingArg; found: CompanyNameListing } | null> {
  const typed = stripStrayEdges(raw).text || raw;
  const found = isCompanyNameInput(typed) ? await findCompanyName(typed, deps) : null;
  return found ? { listing: companyListingArg(typed, found), found } : null;
}

/** `Read "crude oil" as CL=F (WTI Crude Oil), the benchmark future; Brent is BZ=F.` */
export function commodityFutureReadAs(typed: string, { contract, other }: NonNullable<ReturnType<typeof commodityNameFuture>>): string {
  const alternative = other ? `; ${other.name} is ${other.contract.symbol}` : "";
  return `Read "${typed.trim()}" as ${contract.symbol} (${contract.name}), the benchmark future${alternative}.`;
}

/** One word that can be a company's name: letters first, no venue, pair or index mark (`Apple`, `Petrobras`, `Coca-Cola`). */
export const ONE_WORD_NAME = /^\p{L}[\p{L}\p{N}&'’.-]*$/u;

/**
 * A company's name typed as one word (`Apple`) where a symbol goes, once the
 * sources said no listing trades as it, read as the listing search names for
 * it the way a name of several words is (`companyNameListingArg`): "Read
 * "Apple" as AAPL:NASDAQ (Apple Inc.).". A real ticker never gets here, so it
 * always wins over a name. A word many names share (`oil`) is a name only
 * when search puts it first, the service marks it, or a listing's name is
 * the word alone (`findListingOfCompanyName` with `oneWord`). A coin's name
 * (`bitcoin`, or any the crypto board lists) and a subject the app knows of
 * (`carbon`, `freight`) are never read as a company: they keep their own
 * hint, the coin's pair (BTC-USD) or the search that says where it is. Null
 * for anything else, and when search names no company or is too busy to say.
 */
/**
 * The Tokyo listing a name in kanji alone is the whole name of (中電工 is
 * 1941:JPX), for `quote` once the service has named no company for it
 * (`oneWordCompanyName`): never a name it only starts. Null for any other word.
 */
export async function tokyoCompanyNameArg(typed: string): Promise<ListingArg | null> {
  const reading = isKanjiOnlyName(typed) ? await readExactJapaneseName(typed) : null;
  if (!reading) return null;
  if (reading.total > 1) throw new ListingArgError(japaneseNameChoice(typed, reading));
  return { ...parseListingArg(reading.listings[0]!.key), readAs: japaneseNameReadAs(typed, reading), readFromName: true };
}

export async function oneWordCompanyName(typed: string, deps: Pick<ListingDeps, "dataProvider">): Promise<ListingArg | null> {
  const found = await findOneWordCompany(typed, deps);
  return found ? companyListingArg(typed, found) : null;
}

/**
 * A word the service marks as a company's name (`searchAliases`), read as
 * that company's listing as `oneWordCompanyName` reads a word, for a bare
 * symbol no source quotes, before it is read on the symbol's listings abroad:
 * "siemens" is SIE on XETRA (Siemens AG), not SIEMENS on NSE (Siemens Ltd.).
 * Null when the service marks no listing with the word, or marks the word's
 * own symbol, and when search names no company or is too busy to say.
 */
export async function serviceNamedCompany(typed: string, deps: Pick<ListingDeps, "dataProvider">): Promise<ListingArg | null> {
  // Most symbols are no company's name: one search says so before any listing is weighed or quoted.
  if (!ONE_WORD_NAME.test(typed.trim()) || !await marksAnotherListing(deps.dataProvider, typed)) return null;
  const found = await findOneWordCompany(typed, deps);
  if (!found?.named || found.symbol.toUpperCase() === typed.trim().toUpperCase()) return null;
  return companyListingArg(typed, found);
}

/** A word written as a company's name is (`Aeon`, `Panasonic`): a capital, then small letters, never a ticker's capitals. */
const TITLE_CASE_WORD = /^\p{Lu}\p{Ll}[\p{L}&'’.-]*$/u;

/** Whether a word is written as a company's name is (`Aeon`), never as a ticker is (`AEON`, `aeon`). */
export function isTitleCaseWord(text: string): boolean {
  return TITLE_CASE_WORD.test(text.trim());
}

/**
 * A word written as a company's name (`Aeon`, not `AEON` or `aeon`) that is
 * also a ticker, read as the company named exactly that word whose home line
 * the service marks, when the ticker's company is named more than the word:
 * "Aeon" in a pasted book is Aeon Co., Ltd. (8267:JPX), not AEON Biopharma,
 * whose ticker it is ("Read "Aeon" as 8267:JPX (Aeon Co., Ltd.); the ticker
 * AEON is AEON Biopharma, Inc."). A word in capitals stays the ticker, and
 * so does one whose ticker's company bears the name (`Snap` is Snap Inc.).
 * Null otherwise, and when search names no such company or is too busy to say.
 */
export async function titleCaseCompanyName(
  typed: string,
  ticker: { symbol: string; name: string | null | undefined },
  deps: Pick<ListingDeps, "dataProvider">,
): Promise<ListingArg | null> {
  const word = typed.trim();
  if (!TITLE_CASE_WORD.test(word) || companyNameExtraWords(word, ticker.name) === 0) return null;
  const found = await findOneWordCompany(word, deps);
  if (!found?.home || found.moved || companyNameExtraWords(word, found.name) !== 0) return null;
  const listing = companyListingArg(word, found);
  if (listing.key.toUpperCase() === ticker.symbol.toUpperCase()) return null;
  const owner = ticker.name?.trim().replace(/\.$/, "") || "another company";
  return { ...listing, readAs: `${listing.readAs!.replace(/\.$/, "")}; the ticker ${ticker.symbol.toUpperCase()} is ${owner}.` };
}

/** The company `oneWordCompanyName` reads a word as, before it is read as a listing. */
async function findOneWordCompany(typed: string, deps: Pick<ListingDeps, "dataProvider">): Promise<CompanyNameListing | null> {
  const word = typed.trim();
  if (!ONE_WORD_NAME.test(word) || knownGapMessage(word) || isMajorCoinName(word)) return null;
  const found = await findCompanyName(word, deps, { oneWord: true }).catch((error: unknown) => {
    if (!isProviderBusy(error)) throw error;
    // Intentional ignore: a busy search says nothing about the name, so the word keeps its own "Not a ticker".
    return null;
  });
  if (!found) return null;
  // The board is read only for a word that names a company, and once for the run (`primeBoardCoins`).
  if (/^[A-Za-z0-9]+$/.test(word)) await primeBoardCoins([`Not a ticker: ${word.toUpperCase()}.`]);
  return boardCoinFor(word) ? null : found;
}

function isMajorCoinName(word: string): boolean {
  const wanted = word.toLowerCase();
  return [...MAJOR_COIN_NAMES.values()].some((name) => name.toLowerCase() === wanted);
}

export function findCompanyName(typed: string, deps: Pick<ListingDeps, "dataProvider">, options: { oneWord?: boolean } = {}): Promise<CompanyNameListing | null> {
  return findListingOfCompanyName(deps.dataProvider, typed, { meant: true, quoted: true, movedLine: (listing) => movedLineOf(listing, deps), ...options });
}

/**
 * Where the company of a US line that stopped trading, or has no quote, trades
 * now when it moved off the symbol (`loadListingFate`): GETY became GETYQ on
 * 2026-10-22, so "getty images" is GETYQ rather than its delisted NYSE line or
 * the Munich line still quoting the old shares. A line that trades is not
 * looked up.
 */
async function movedLineOf(
  listing: { symbol: string; exchange: string; quote: Quote | null; name: string | null },
  deps: Pick<ListingDeps, "dataProvider">,
): Promise<{ symbol: string; note: string } | null> {
  const { quote, name, ...line } = listing;
  if (quote && !lineMayHaveMoved(quote)) return null;
  const fate = await loadListingFate(line, deps.dataProvider, { quote });
  const moved = fate.moved ?? (quote ? null : movedWithoutQuote(fate.change, name));
  return moved ? { symbol: moved.tradesAs, note: moved.note } : null;
}

/**
 * The move of a line with no quote, when it is the move of the company search
 * names on the line. With no quote nothing tells the company's change from an
 * older one's: a reused symbol's change data is the company that held it
 * before, so it is followed only when that company is this one.
 */
function movedWithoutQuote(change: ListingFate["change"], name: string | null): MovedTickerChange | null {
  const moved = movedAwayChange(change);
  return moved && sameCompany(name, moved.issuer) ? moved : null;
}

export function companyListingArg(typed: string, found: CompanyNameListing): ListingArg {
  const key = found.exchange ? `${found.symbol}:${found.exchange}` : found.symbol;
  // A fund or an index carrying the name asks about the company's stock: "Did you mean JPM (JPMorgan Chase & Co.)?".
  const meant = found.meant ? { symbol: found.meant.symbol, name: found.meant.name } : null;
  const question = meant ? ` ${meantQuestion({ meant })}` : "";
  // A company that moved off the line search lists says so: "GETY became GETYQ on 2026-10-22."
  const moved = found.moved ? ` ${found.moved}.` : "";
  // The company's other own lines, where it is listed twice: "Read "Elbit Systems" as ESLT:NASDAQ (Elbit Systems Ltd.); also ESLT:TASE."
  const also = found.otherLines?.length ? `; also ${found.otherLines.join(", ")}` : "";
  return {
    ...parseListingArg(key), readAs: `Read "${typed.trim()}" as ${key} (${found.name})${also}.${moved}${question}`,
    ...meant ? { meant } : {}, ...found.exchange ? { venueFromSearch: true as const } : { readFromName: true as const },
    ...!/\s/.test(typed.trim()) ? { wordAsName: true as const } : {},
  };
}

/**
 * The listing search names for a company's name typed where a ticker goes,
 * as a sentence offers it: `PLTR (Palantir Technologies Inc.)`, a listing
 * abroad with its venue (`SIE:XETRA (Siemens AG)`), a fund or an index that
 * carries the name as the company's stock it means. Null when the words name
 * no company, search is busy, or the listing found is the word itself: a
 * real ticker is never a company's name. Never throws.
 */
export async function companyNameSuggestion(typed: string, deps: Pick<ListingDeps, "dataProvider">): Promise<{ symbol: string; name: string } | null> {
  const words = typed.trim().replace(/^\$/, "");
  if (!words) return null;
  try {
    const found = isCompanyNameInput(words) ? await findCompanyName(words, deps).catch(busyAsMiss) : await findOneWordCompany(words, deps);
    const listing = found?.meant ?? found;
    if (!listing || listing.symbol.toUpperCase() === words.toUpperCase()) return null;
    return { symbol: !listing.exchange || isUsListingExchange(listing.exchange) ? listing.symbol : `${listing.symbol}:${listing.exchange}`, name: listing.name };
  } catch (error) {
    logFailure("cli.listing-arg", "Search a company name for a suggestion failed")(error);
    return null;
  }
}

/** A search too busy to answer is no company, as a name that matches none. */
export function busyAsMiss(error: unknown): null {
  if (!isProviderBusy(error)) throw error;
  // Intentional ignore: a busy search says nothing about the name, so no company is suggested.
  return null;
}
