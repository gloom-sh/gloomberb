import { logFailure } from "../utils/log-failure";
import type { DataProvider } from "../types/data-provider";
import type { Quote } from "../types/financials";
import type { CliCommandContext } from "../types/plugin";
import type { TickerRecord } from "../types/ticker";
import { perpetualListingOfMarket, typedPerpetualListing } from "../tickers/perpetual-listing";
import {
  bareListingExchange,
  listingVenues,
  quotedOnVenue,
  readAmbiguousCurrencyPair,
  readSharedCode,
  savedRowOfBareSymbol,
  type ListingDeps,
  type ListingStore,
  type ListingVenue,
} from "../tickers/listing-venues";
import { findUsListingOfCompany, type UsListing } from "../tickers/us-listing";
import { issuerDepositaryPair, listingDepositaryPair } from "../market-data/depositary-pair";
import {
  findListingOfCompanyName, isCompanyNameInput, marksAnotherListing, readTerminalCodeArg, serviceMarkedListing, serviceMarkedOtherListing, serviceRenamedLine, type CompanyNameListing,
} from "../tickers/company-name-listing";
import { movedAwayChange, startTickerChangeLookup, type MovedTickerChange } from "../tickers/ticker-changes";
import { isVenueAbroad, lineMayHaveMoved, listingChangeLine, loadListingFate, MovedSymbolError, SUCCESSOR_CHANGE_WAIT_MS, type ListingFate } from "../tickers/listing-fate";
import { quotedListingName } from "../tickers/listing-name";
import { delistingLabel, withdrawalLabel } from "../market-data/quotes/delisting";
import { cliStyles } from "../utils/cli-output";
import { companyLinesName, companyNameExtraWords, groupByCompany, namesDepositaryReceipt, sameCompany, sameCompanyName, sameListedName, shortCompanyName } from "../tickers/company-name";
import {
  canonicalExchange,
  displayTickerKey,
  exchangeCodeVenues,
  exchangeLabel,
  exchangeName,
  isKnownExchangeCode,
  isSharedExchangeCode,
  isUsEquityExchange,
  isUsListingExchange,
  isUsOtcVenue,
  usShareClassSpellings,
  parsePublicTickerKey,
  publicTickerKey,
  typedExchangeCode,
  typedExchangeVenue,
} from "../utils/exchanges";
import { withMarketData } from "./scoped-context";
import { failWithFields } from "./errors";
import { stripStrayEdges, tickerShapedWord } from "./symbol-args";
import { isNoProviderMessage, isNoSourceAnswer, isProviderBusy, isRateLimited, isTransientServiceFailure, notATickerSymbol } from "../sources/provider-errors";
import { dashedCoinPair, exchangeLineCoinListing, isSpotCommodityOrCurrencyPair, MAJOR_COIN_NAMES, TOP_COIN_NAMES } from "../utils/crypto-pair";
import { boardCoinFor, primeBoardCoins } from "./board-coins";
import { knownGapMessage, unquotedGapMessage } from "./known-gaps";
import { currencyNameMiss } from "./currency-name-hint";
import { renamedListingFor, renamedListingHint, renamedListingReadAs, renamedListingSymbol } from "../tickers/renamed-listings";
import { currencyPairSpelling } from "../utils/currency-pair";
import { bareFuturesCode, futuresContractByCode, futuresContractByWord, listedFuturesSymbol } from "../market-data/futures-board";
import { commodityNameFuture } from "../market-data/commodity-names";
import { classifyInstrumentType, kindFromListingSyntax } from "../tickers/instrument-kind";
import type { InstrumentOfKind } from "../tickers/instrument-coverage";
import { brokerIndexCode, brokerIndexReadAs, indexRootAlsoLine } from "./index-roots";
import { indexRootFor } from "../tickers/index-roots";
import { isFuturesInstrument } from "../market-data/futures-contract";
import { continuousAliasGeneric } from "../utils/futures-generic";
import {
  bloombergCodeOf,
  bloombergMarketHint,
  endsInLegalForm,
  isSearchOnlyVenue,
  readLondonDottedSymbol,
  readNearMissListing,
  readVenueFirstListing,
  readTerminalListingCode,
  terminalCodeReadAs,
  unknownBloombergMarket,
  unreadBloombergCode,
  type NearMissListing,
  type TerminalListingCode,
} from "../tickers/terminal-codes";
import { unreadBloombergCodeMessage } from "./terminal-code-hints";
import { isKanjiOnlyName, japaneseNameChoice, japaneseNameReadAs, readExactJapaneseName, readJapaneseName, type JapaneseNameReading } from "../tickers/search/japanese-names";
import { listingAbroadVenue } from "../utils/sec";
import { savedAbroadForBareSymbol, savedUsListingOf } from "../tickers/search/bare-symbol";
import { hongKongWorkingCode, listingSuffixCandidate, listingSuffixVenue, tickerHasListingSuffix } from "../sources/listing-symbols";
import { isCurrencyPairListing } from "../utils/fx-market-hours";
import { coinElsewhereNote, notTheCoinNote } from "./commands/crypto-hints";
import { fredSeriesArgument, fredSeriesNotListing } from "../series/fred-argument";
import { commandWord } from "../utils/shell-word";

/** The `--exchange` option of every command that takes a ticker. */
export const EXCHANGE_OPTION = {
  flags: "--exchange <code>",
  description: "Listing exchange, for a symbol that trades in several places (same as SYMBOL:CODE)",
};

/** One listing a symbol's question names: BDI:TSX and its company. */
export interface ListingChoice {
  key: string;
  name: string | null;
}

export class ListingArgError extends Error {
  constructor(
    message: string,
    readonly details?: string,
    /** The listings it asks to choose between, when it asks which. */
    readonly choices?: readonly ListingChoice[],
  ) {
    super(message);
    this.name = "ListingArgError";
  }
}

export interface ListingArg {
  /** The symbol without a venue: SAN. */
  symbol: string;
  /** The canonical code of the exchange the user named, or "" when none was. */
  exchange: string;
  /** SAN:EPA, or SAN when no exchange was named. */
  key: string;
  /**
   * The code as typed when it names several venues (TSE: Toronto or Tokyo),
   * until `resolveCliListing` reads it as the one the symbol trades on.
   * `exchange` is meanwhile the code's first venue.
   */
  sharedCode?: string;
  /** What a shared code was read as, when not its first venue: "Read 7203:TSE as 7203:JPX: ...". */
  readAs?: string;
  /**
   * The company's common stock a name read as a fund or an index means
   * (`CompanyNameListing.meant`): JPM for "JP Morgan" read as ^JTEK:NIM.
   * `readAs` asks about it, and a command the listing fails asks too.
   */
  meant?: { symbol: string; name: string };
  /**
   * A bare symbol a company's name was read as still says what it was read
   * as (`listingChoiceNotes`): GETYQ for "getty images", whose NYSE line
   * became GETYQ. Other bare symbols say where the data service chose instead.
   */
  readFromName?: true;
  /**
   * One word typed alone, read as a company's name (`Group` as UNH:NYSE):
   * the words typed beside it are tried with it as one name first
   * (`joinCompanyNameWords`), so "MTN Group" is MTN Group's listing.
   */
  wordAsName?: true;
  /**
   * The venue is the one search lists the company's name on (`companyListingArg`), so a quote that answers
   * there is the listing's own, even on a US venue, whose quote answers as whichever one is asked.
   */
  venueFromSearch?: true;
}

/** "Did you mean JPM (JPMorgan Chase & Co.)?", for a name read as a fund or an index; empty for any other listing. */
export function meantQuestion(listing: Pick<ListingArg, "meant">): string {
  const meant = listing.meant;
  if (!meant) return "";
  return `Did you mean ${meant.name && meant.name.toUpperCase() !== meant.symbol ? `${meant.symbol} (${meant.name})` : meant.symbol}?`;
}

/**
 * `SAN:EPA` and `SAN --exchange EPA` name the same listing. Both spellings of
 * an exchange go through the app's alias table, so `SAN:XPAR` is `SAN:EPA`.
 * A symbol's own exchange and `--exchange` that disagree are an error, unless
 * the command takes several symbols and `--exchange` only fills in the ones
 * without an exchange of their own. A code that names several venues (TSE)
 * agrees with any of them. A futures board code no listed security uses is
 * its future: TTF is TTF=F, while NG stays NovaGold. A currency pair is the
 * one listing the service has for it, however it is written: EUR/USD,
 * EURUSD:CCY and JPY=X are EURUSD=X and USDJPY=X, so every spelling asks for
 * the same quote. USD-NGN and USDNGN could be a security's symbol, so
 * `resolveCliListing` asks search before reading them as USDNGN=X.
 */
export function parseListingArg(
  rawArg: string,
  exchangeOption?: string | null,
  { ownExchangeWins = false, terminalCode, listingSuffix = false, currentSnapshot = false }: {
    ownExchangeWins?: boolean;
    currentSnapshot?: boolean;
    /**
     * The terminal code `readTerminalCodeArg` read the text as, or null for
     * words that read as a Bloomberg code but are a name. Read here when not given.
     */
    terminalCode?: TerminalListingCode | null;
    /**
     * Read a vendor's venue suffix as the venue it names (GARAN.IS as
     * GARAN:BIST, `listingSuffixVenue`), so what is saved, found or removed is
     * the listing's one row. Commands that store a listing ask for it.
     */
    listingSuffix?: boolean;
  } = {},
): ListingArg {
  // A pasted ticker can bring the separator or quote marks that sat beside it (`UPST;`); search would ask for them.
  const stripped = stripStrayEdges(rawArg);
  const raw = stripped.text || rawArg;
  // A terminal's code (WFC.N, "VOD LN", "JPM US Equity") is that listing (WFC:NYSE, VOD:LSE, JPM), a symbol
  // written nearly as one is (700.HK, 6758.JP, BRK/B) its working form (0700.HK, 6758.T, BRK-B), and one written
  // venue first, as spreadsheets write it (TYO:7203, LON:LSEG), the symbol on that venue (7203:JPX, LSEG:LSE).
  const terminal = terminalCode === undefined ? readTerminalListingCode(raw) : terminalCode;
  const nearMiss = terminal ? null : readNearMissListing(raw) ?? (typedPerpetualListing(raw) ? null : readVenueFirstListing(raw));
  const reading = terminal ?? (nearMiss ? { typed: nearMiss.typed, key: nearMiss.symbol } : null);
  const parsed = parseCleanListingArg(reading?.key ?? raw, exchangeOption, { ownExchangeWins, currentSnapshot });
  // A vendor's suffix is the symbol's own exchange too: in a list, 9988.HK stays on HKEX under --exchange JPX.
  const own = listingSuffix && ownExchangeWins && exchangeOption
    ? readListingSuffix(parseCleanListingArg(reading?.key ?? raw, null, { ownExchangeWins, currentSnapshot })) : null;
  const listing = own ?? (listingSuffix ? readListingSuffix(parsed) ?? parsed : parsed);
  const notes = [...stripped.text ? stripped.notes : [], ...reading ? [terminalCodeReadAs(reading)] : []];
  return notes.length > 0 ? { ...listing, readAs: notes.join(" ") } : listing;
}

function parseCleanListingArg(
  raw: string,
  exchangeOption: string | null | undefined,
  { ownExchangeWins, currentSnapshot }: { ownExchangeWins: boolean; currentSnapshot: boolean },
): ListingArg {
  const optionCode = (exchangeOption ?? "").trim().toUpperCase();
  const option = canonicalExchange(optionCode);
  // VIX.X and $VIX.X, a broker's code for an index, are its own symbol ^VIX; $VIX is read in `resolveCliListing`.
  const index = option ? null : brokerIndexCode(raw);
  if (index && !index.bare) return { symbol: index.symbol, exchange: "", key: index.symbol, readAs: brokerIndexReadAs(index) };
  // VX=F, the continuous symbol VIX futures do not have, is the front generic VX1.
  const generic = option ? null : continuousAliasGeneric(raw);
  if (generic && currentSnapshot) {
    throw new ListingArgError(`No exact current listing for "${raw}".`, `The front generic ${generic} is a lookup alias. Import the contract shown by your broker.`);
  }
  // It says so, as a name read as a bare symbol does: VX1 is not what was typed.
  if (generic) return { symbol: generic, exchange: "", key: generic, readAs: `Read ${raw.trim().toUpperCase()} as ${generic}, the front VIX future.`, readFromName: true };
  // A perpetual's market id (binance:BZUSDT, as PERP names it) is its listing on that venue (BZUSDT:BINANCE).
  let typed = (typedPerpetualListing(raw)?.key ?? raw).trim().replace(/^\$/, "").toUpperCase();
  // `SAN:` asks which listing; with --exchange it has its answer.
  if (option && typed.endsWith(":")) typed = typed.slice(0, -1);
  const venueKey = parsePublicTickerKey(typed);
  // A crypto exchange's line of a pair (BTC/GBP:COINBASE PRO, as search offered it) is the crypto venue's BTC-GBP:CCC.
  const line = venueKey.exchange || optionCode ? exchangeLineCoinListing(venueKey.symbol, venueKey.exchange ?? optionCode) : null;
  if (line) return { symbol: line.symbol, exchange: line.exchange, key: `${line.symbol}:${line.exchange}` };
  // BTC/USD, as crypto venues write a pair, is the coin's own BTC-USD; spot crude (WTI/USD) and gold by the gram
  // (GAU/USD:COMMODITY) are not coins, though tokens share their letters.
  const coinPair = isSpotCommodityOrCurrencyPair(venueKey.symbol, venueKey.exchange ?? optionCode) ? null : dashedCoinPair(venueKey.symbol);
  const parsed = { ...venueKey, symbol: coinPair ?? venueKey.symbol };
  const ownCode = parsed.exchange ? typedExchangeCode(typed) : "";
  let exchange = parsed.exchange ?? option;
  let code = ownCode || optionCode;
  if (parsed.exchange && option) {
    const named = exchangeCodeVenues(optionCode);
    const agreed = exchangeCodeVenues(ownCode).filter((venue) => named.includes(venue));
    if (agreed.length === 0 && !ownExchangeWins) {
      throw new ListingArgError(
        `${typed} names exchange ${parsed.exchange}, but --exchange names ${option}.`,
        `Name the exchange once, as ${parsed.symbol}:${parsed.exchange} or ${parsed.symbol} --exchange ${option}.`,
      );
    }
    // TSE and --exchange JPX agree on Tokyo.
    if (agreed.length === 1) [exchange, code] = [agreed[0]!, agreed[0]!];
  }
  const pair = currencyPairSpelling(parsed.symbol, exchange);
  if (pair && !pair.ambiguous) return { symbol: pair.symbol, exchange: "", key: pair.symbol };
  const shared = isSharedExchangeCode(code) ? { sharedCode: code } : {};
  if (exchange) return { symbol: parsed.symbol, exchange, key: `${parsed.symbol}:${exchange}`, ...shared };
  // A contract as CTM prints it is its listing: ETHX26 is ETHX26.CME, CLZ26 is CLZ26.NYM.
  const listed = listedFuturesSymbol(parsed.symbol);
  if (listed) return { symbol: listed, exchange: "", key: listed };
  // A futures board code no security uses is its future: TTF is TTF=F.
  const symbol = (currentSnapshot ? null : bareFuturesCode(parsed.symbol))?.symbol ?? parsed.symbol;
  return { symbol, exchange, key: symbol };
}

export { listingVenues, type ListingDeps, type ListingVenue };

function tradesOn(symbol: string, venues: readonly ListingVenue[]): string {
  return venues.length > 0 ? ` ${symbol} trades on: ${venues.map((venue) => venue.exchange).join(", ")}.` : "";
}

/** The companies a symbol's venues are asked about for their line on another venue: the first few, home lines first. */
const MAX_COMPANIES_ASKED = 4;

/**
 * " Prudential plc trades on HKEX as 2378:HKEX." when a company that lists
 * as `symbol` elsewhere has a line of its own on `exchange`: PRU on LSE is
 * Prudential plc, whose Hong Kong line is 2378, and HSBC on NYSE is HSBC
 * Holdings, whose is 0005. Each company is asked once, by one of its venues;
 * empty when none has a line there or the service cannot say.
 */
async function companyLineOn(symbol: string, exchange: string, venues: readonly ListingVenue[], deps: ListingDeps): Promise<string> {
  const { getIssuerListings } = deps.dataProvider;
  if (!getIssuerListings) return "";
  const byCompany = new Map<string, ListingVenue>();
  for (const venue of [...venues].sort((a, b) => Number(!!b.home) - Number(!!a.home))) {
    const company = venue.companyId ?? venue.name;
    if (!byCompany.has(company)) byCompany.set(company, venue);
  }
  const asked = [...byCompany.values()].slice(0, MAX_COMPANIES_ASKED);
  const issuers = await Promise.all(asked.map((venue) => Promise.resolve()
    .then(() => getIssuerListings.call(deps.dataProvider, venue.symbol ?? symbol, venue.exchange))
    .catch(logFailure("cli.listing-arg", "Read a company's listings failed", null))));
  const lines = new Map<string, string>();
  issuers.forEach((issuer, index) => {
    const line = issuer?.listings.find((listing) => canonicalExchange(listing.exchange) === exchange);
    if (!issuer || !line) return;
    const key = parsePublicTickerKey(line.symbol).exchange ? displayTickerKey(line.symbol) : `${line.symbol}:${exchange}`;
    // The name search writes the line asked about under, its home line first (Prudential plc), as ADR names it.
    lines.set(key, `${companyLinesName(asked[index]!.name, issuer.name)} trades on ${exchange} as ${key}.`);
  });
  return [...lines.values()].map((line) => ` ${line}`).join("");
}

/** "PRU does not trade on HKEX. Prudential plc trades on HKEX as 2378:HKEX. PRU trades on: LSE, NYSE." */
async function notTradedText(
  listing: Pick<ListingArg, "symbol" | "exchange"> & { typed?: string },
  venues: readonly ListingVenue[],
  deps: ListingDeps,
): Promise<string> {
  const companyLine = await companyLineOn(listing.symbol, listing.exchange, venues, deps);
  return marketCodeNotTradedText(listing, venues, companyLine)
    ?? `${listing.symbol} does not trade on ${listing.exchange}.${companyLine}${tradesOn(listing.symbol, venues)}`;
}

/**
 * "IS is Bloomberg's code for NSE, where AKBNK does not trade. Did you mean
 * AKBNK TI (AKBNK:BIST)?" for a listing typed as a Bloomberg code (`AKBNK IS`,
 * read as AKBNK on NSE) whose symbol trades elsewhere: the code says which
 * venue it named, and each venue the symbol is on is written the way it was
 * typed, so the next try is one step. Null for a listing not typed so.
 */
function marketCodeNotTradedText(
  listing: Pick<ListingArg, "symbol" | "exchange"> & { typed?: string },
  venues: readonly ListingVenue[],
  companyLine: string,
): string | null {
  const code = listing.typed ? readTerminalListingCode(listing.typed) : null;
  if (!code?.market || code.exchange !== listing.exchange || venues.length === 0) return null;
  const symbol = code.symbol;
  const choices = [...new Set(venues.map((venue) => {
    const key = `${venue.symbol ?? symbol}:${venue.exchange}`;
    const written = bloombergCodeOf(venue.symbol ?? symbol, venue.exchange);
    return written ? `${written} (${key})` : key;
  }))].slice(0, 3);
  const meant = choices.length > 1 ? `${choices.slice(0, -1).join(", ")} or ${choices.at(-1)}` : choices[0]!;
  return `${code.market} is Bloomberg's code for ${listing.exchange}, where ${symbol} does not trade.${companyLine} Did you mean ${meant}?`;
}

/** "Toronto Stock Exchange (TSX) or Tokyo Stock Exchange (JPX)". */
function venueChoices(venues: readonly string[]): string {
  const labels = venues.map(exchangeLabel);
  return labels.length > 1 ? `${labels.slice(0, -1).join(", ")} or ${labels.at(-1)}` : labels[0] ?? "";
}

/**
 * A listing typed with a code that names several venues (7203:TSE), read as
 * the one of them its symbol trades on: the venues the `7203:` picker lists,
 * else the one its own quote prices (search can leave a venue out). The
 * listing says so in `readAs` when that is not the code's first venue. A
 * symbol on several of them asks which; one on none of them says where it
 * trades. When neither search nor a quote knows the symbol, the code's first
 * venue stands and the request's own failure speaks.
 */
async function settleSharedCode(listing: ListingArg, deps: ListingDeps): Promise<ListingArg> {
  const code = listing.sharedCode;
  if (!code) return listing;
  const { symbol } = listing;
  const meanings = exchangeCodeVenues(code);
  const reading = await readSharedCode(symbol, code, deps);
  if (reading.kind === "several") {
    throw new ListingArgError(
      `${code} is ${venueChoices(meanings)}, and ${symbol} trades on ${reading.venues.join(" and ")}.`,
      `Name one: ${reading.venues.map((venue) => `${symbol}:${venue}`).join(" or ")}.`,
    );
  }
  if (reading.kind === "unknown") return listing;
  if (reading.kind === "none") {
    throw new ListingArgError(`${code} is ${venueChoices(meanings)}, and ${symbol} trades on none of them.${tradesOn(symbol, reading.venues)}`);
  }
  const { exchange } = reading;
  const key = `${symbol}:${exchange}`;
  const why = exchange === meanings[0] ? "." : `: ${code} is ${venueChoices(meanings)}, and ${symbol} trades on ${exchange}.`;
  // Written venue first (TSE:7203), one reading says where it went: "Read TSE:7203 as 7203:JPX: ...".
  const typedAs = ` as ${symbol}:${code}.`;
  const readAs = listing.readAs?.endsWith(typedAs) ? `${listing.readAs.slice(0, -typedAs.length)} as ${key}${why}`
    : [listing.readAs, why === "." ? null : `Read ${symbol}:${code} as ${key}${why}`].filter(Boolean).join(" ");
  return { symbol, exchange, key, ...readAs ? { readAs } : {} };
}

/**
 * The keys a listing can be saved under: SAN:EPA, or for a code that names
 * several venues (7203:TSE) each of theirs, as local rows are looked up before
 * the code is read.
 */
export function listingKeys(listing: ListingArg): string[] {
  return listing.sharedCode
    ? exchangeCodeVenues(listing.sharedCode).map((exchange) => `${listing.symbol}:${exchange}`)
    : [listing.key];
}

/**
 * An exchange code the app does not know is accepted only when the symbol is
 * listed there, so a typo never falls back to another venue's line. A code
 * Gloom Cloud reads as a venue (IDX, KLSE, BKK: `typedExchangeVenue`) is that
 * venue's listing, said so, unless a row is saved on the code itself.
 */
async function checkListingExchange(listing: ListingArg, deps: ListingDeps): Promise<ListingArg> {
  if (listing.symbol.endsWith(":")) {
    const symbol = listing.symbol.slice(0, -1);
    throw new ListingArgError(`Choose an exchange for ${symbol}.${tradesOn(symbol, await listingVenues(symbol, deps))}`);
  }
  if (!listing.exchange || isKnownExchangeCode(listing.exchange)) return listing;
  // A row saved on that venue says it is real (GARAN:BIST, which the exchange table lacks), with no request.
  if (await loadSavedListing(deps.store, listing)) return listing;
  const typed = typedExchangeVenue(listing.exchange);
  if (typed) return typedVenueListing(listing, typed);
  const venues = await listingVenues(listing.symbol, deps);
  if (venues.some((venue) => venue.exchange === listing.exchange)) return listing;
  // Search busy, or missing the venue: the listing's own quote there settles it, as `quote` reads it.
  if (await quotedOnVenue(listing, deps)) return listing;
  throw new ListingArgError(
    `Unknown exchange ${listing.exchange} for ${listing.symbol}.${tradesOn(listing.symbol, venues)}`,
    venues.length > 0 ? undefined : `No listings of ${listing.symbol} were found.`,
  );
}

/** INTP:IDX read as INTP:JAKARTA: "Read INTP:IDX as INTP:JAKARTA.", or one reading of IDX:INTP typed venue first. */
function typedVenueListing(listing: ListingArg, exchange: string): ListingArg {
  const key = `${listing.symbol}:${exchange}`;
  const typedAs = ` as ${listing.key}.`;
  const readAs = listing.readAs?.endsWith(typedAs) ? `${listing.readAs.slice(0, -typedAs.length)} as ${key}.`
    : [listing.readAs, `Read ${listing.key} as ${key}.`].filter(Boolean).join(" ");
  return { ...listing, exchange, key, readAs };
}

/**
 * "SAN does not trade on TSX. SAN trades on: NYSE, EPA." for a listing whose
 * exchange the symbol is not listed on, from the same picker `SAN:` opens.
 * A venue the picker leaves out but the listing's quote prices (CAR:ASX) is
 * traded, as `quote` says. Null when no exchange was named, when the symbol is
 * listed there, or when its venues cannot be found, so the request's own
 * failure stands. It searches, so ask only after a request came back empty.
 */
export async function notTradedMessage(
  listing: Pick<ListingArg, "symbol" | "exchange"> & { typed?: string },
  deps: ListingDeps,
): Promise<string | null> {
  if (!listing.exchange) return null;
  const venues = await listingVenues(listing.symbol, deps).catch(logFailure("cli.listing-arg", "Read listing venues failed", []));
  // A line its exchange withdrew is on record, and says when it went and why.
  const withdrawn = venues.find((venue) => venue.exchange === listing.exchange && venue.withdrawal);
  if (withdrawn) return withdrawnListingMessage(listing, withdrawn);
  if (venues.length === 0 || venues.some((venue) => venue.exchange === listing.exchange)) return null;
  if (await quotedOnVenue(listing, deps)) return null;
  // A code its venue renamed is named by the line it trades as now: ROG on SWX is Roche's ROP:SWX.
  const renamed = await serviceRenamedLine(deps.dataProvider, listing.symbol, listing.exchange)
    .catch(logFailure("cli.listing-arg", "Read a renamed code's line failed", null));
  if (renamed) return `${listing.symbol}:${listing.exchange} now trades as ${renamed.symbol}:${renamed.exchange}${renamed.name ? ` (${renamed.name})` : ""}.`;
  return notTradedText(listing, venues, deps);
}

/**
 * "0011:HKEX (Hang Seng Bank Limited): Delisted Jan 27, 2026 (Privatised by
 * The Hongkong and Shanghai Banking Corporation Limited)." for a line its
 * exchange withdrew: no source prices it any more.
 */
function withdrawnListingMessage(listing: Pick<ListingArg, "symbol" | "exchange">, venue: ListingVenue): string {
  // The venue's name carries the day it went for a choice between listings; here the label says it.
  const name = venue.name.split(" · ")[0]?.trim();
  const key = `${listing.symbol}:${listing.exchange}`;
  return `${key}${name && name.toUpperCase() !== listing.symbol.toUpperCase() ? ` (${name})` : ""}: ${withdrawalLabel(venue.withdrawal!)}.`;
}

/** Fails the command with `notTradedMessage`; returns when the symbol does trade there. */
export async function failIfNotTraded(
  listing: Pick<ListingArg, "symbol" | "exchange"> & { typed?: string },
  deps: ListingDeps,
  ctx: Pick<CliCommandContext, "fail">,
): Promise<void> {
  const message = await notTradedMessage(listing, deps);
  if (message) ctx.fail(message);
}

/** What a command asked a listing for, to name it when the listing has none: `history` asks for "history". */
export interface ListingDataRequest {
  /** The command a retry runs, with any options to repeat: `history`, `history --range 5Y`. */
  command: string;
  /** What the listing has none of: "history", "a quote". */
  noun: string;
  /**
   * The retry for one listing, when the key does not go right after the
   * command (`gloom watchlist add Growth SAN:EPA`); null names the listings alone.
   */
  retry?: ((key: string) => string) | null;
  /**
   * What became of the symbol (`loadListingFate`), for a command a listing
   * that stopped trading has nothing for (history, options): a request no
   * source serves fails with `fate.note` instead of the source's miss, and the
   * change line leads any listings the failure names. A symbol whose company
   * moved, with nothing new listed under it, fails naming its new symbol
   * whatever came back (`failMovedSymbol`).
   */
  fate?: () => Promise<ListingFate>;
  /**
   * The listing's own quote, as the command reads it for itself: what says,
   * without the fate, whether the line can have moved at all. A line whose
   * quote trades is served as it comes back, with no lookup of its own.
   */
  quote?: Promise<Quote | null>;
}

/**
 * The router's answer when no source serves a symbol: "No history provider available for 2222",
 * or "Not a ticker: 2222." when the service found no listing for it.
 */
export function isNoProviderError(error: unknown): boolean {
  return isNoProviderMessage(error instanceof Error ? error.message : String(error ?? ""));
}

/**
 * The router's answer that no source served a request because one failed (a
 * timeout, a rate limit, a refused session) rather than missed: it says
 * nothing about whether the symbol exists, unlike "Not a ticker".
 */
export function isUnsettledNoProvider(error: unknown): boolean {
  return isNoProviderError(error) && !isNoSourceAnswer(error);
}

const MAX_OTHER_LISTINGS = 5;

type BareListing = Pick<CliListing, "symbol" | "exchange"> & Partial<Pick<CliListing, "saved">>;

/** Where a bare symbol went and where else it trades, in the order they are tried and named. */
interface BareListingVenues {
  /** Canonical code of the venue the symbol went to; "" when it went nowhere (`choose`). */
  exchange: string;
  /** That venue as search lists it; null for a saved venue search no longer lists. */
  resolved: ListingVenue | null;
  /** The symbol's other venues, in search order; every venue when `choose`. */
  others: ListingVenue[];
  /** Several companies list the symbol, so no venue is the one it means: the user picks. */
  choose: boolean;
}

/** A venue that names its line by the code alone (BSE's "ITBEES" beside NSE's "Nippon India ETF Nifty IT"). */
function namedByCode(symbol: string, venue: ListingVenue): boolean {
  return venue.name.trim().toUpperCase() === (venue.symbol ?? symbol).toUpperCase();
}

/**
 * The companies whose lines the venues are, when the data service identifies
 * any of them, each company's venues in search order. Venues with one id are
 * one company, never two because each names it its own way (DHL Group AG on
 * Xetra, Deutsche Post AG in Vienna). A venue with no id is a company's whose
 * identified venue it is named like, or whose name that venue's company is
 * known by besides (Deutsche Post AG, DHL Group's former name, on a line the
 * service cannot link), else another company (BMW Industries on BSE beside
 * Bayerische Motoren Werke on Xetra). A venue with no name, one that names its line by the code alone, and
 * a receipt named like no company there are none. Null when no venue has an id.
 */
function identifiedCompanies(symbol: string, venues: readonly ListingVenue[]): ListingVenue[][] | null {
  if (!venues.some((venue) => venue.companyId)) return null;
  const groups: Array<{ id: string | null; venues: ListingVenue[] }> = [];
  for (const venue of venues) {
    if (!venue.companyId) continue;
    const group = groups.find((entry) => entry.id === venue.companyId);
    if (group) group.venues.push(venue);
    else groups.push({ id: venue.companyId, venues: [venue] });
  }
  for (const venue of venues) {
    if (venue.companyId || !venue.name.trim() || namedByCode(symbol, venue)) continue;
    const named = (other: ListingVenue) => sameListedName(other.name, venue.name);
    // Or named as the company is known besides: the former name the service sends on its rows (Deutsche Post AG).
    const known = (other: ListingVenue) => (other.aliases ?? []).some((alias) => sameCompanyName(alias, venue.name));
    const group = groups.find((entry) => entry.id && entry.venues.some((other) => !!other.companyId && (named(other) || known(other))))
      ?? groups.find((entry) => !entry.id && entry.venues.some(named));
    if (group) group.venues.push(venue);
    else if (!namesDepositaryReceipt(venue.name)) groups.push({ id: null, venues: [venue] });
  }
  const order = (venue: ListingVenue) => venues.indexOf(venue);
  return groups.map((group) => group.venues.sort((left, right) => order(left) - order(right)))
    .sort((left, right) => order(left[0]!) - order(right[0]!));
}

/**
 * Whether the venues are several companies' lines: by the data service's
 * company ids where it gives any (`identifiedCompanies`). Without ids, the
 * names decide: a venue with no name is no other company, nor is one that
 * names its line by the code alone.
 */
function listsSeveralCompanies(symbol: string, venues: readonly ListingVenue[]): boolean {
  const identified = identifiedCompanies(symbol, venues);
  if (identified) return identified.length > 1;
  return groupByCompany(venues, (venue) => namedByCode(symbol, venue) ? "" : venue.name).length > 1;
}

/**
 * The venue a bare code goes to: the line the data service marks as its
 * company's home, else the first search lists with a real name, never one
 * that names its line by the code alone when another names it, and NSE,
 * India's main venue, before BSE whichever search listed first.
 */
function homeVenue(symbol: string, venues: readonly ListingVenue[]): ListingVenue | null {
  const home = venues.find((venue) => venue.home && !venue.withdrawal);
  if (home) return home;
  const named = venues.filter((venue) => !namedByCode(symbol, venue));
  const candidates = named.length ? named : venues;
  const first = candidates[0] ?? null;
  return first?.exchange === "BSE" ? candidates.find((venue) => venue.exchange === "NSE") ?? first : first;
}

/**
 * Every other company or fund that lists the symbol, once, at its first venue
 * in search order. A venue is another's only when its name says so: one with
 * no name, or a depositary receipt named unlike the company (a CEDEAR's short
 * form of its fund's name), is left out rather than guessed at, and one
 * fund's venues are one fund however each words it (`sameListedName`).
 */
function otherCompanies(symbol: string, venues: readonly ListingVenue[], company: string, chosen?: ListingVenue): ListingVenue[] {
  // A line the data service identifies is told apart by its id, never by a name difference (`identifiedCompanies`).
  const identified = chosen?.companyId ? identifiedCompanies(symbol, venues) : null;
  if (identified) return identified.filter((group) => !group.includes(chosen!)).map((group) => group[0]!);
  if (!company.trim()) return [];
  const known = venues.filter((venue) => !namesDepositaryReceipt(venue.name) || sameListedName(venue.name, company));
  return groupByCompany(known, (venue) => venue.name, sameListedName)
    .filter((group) => !group.some((venue) => sameListedName(venue.name, company)))
    .map((group) => group[0]!);
}

/**
 * "CAR = Avis Budget Group, NASDAQ (different companies on XETRA, ASX)": the
 * listing a bare symbol several companies list was read on, and where the
 * others list it. A bare symbol the data service read on the largest
 * company's home listing abroad says so, as "SXR8 -> XETRA" does, with each
 * other company's line: "BMW -> XETRA (Bayerische Motoren Werke); also
 * BMW:BSE, Bmw Industries". Null when no other company is known to list it,
 * so a symbol that means one thing (XLK, and its receipt in Buenos Aires)
 * says nothing.
 */
export function listingChoiceNote(
  symbol: string,
  chosen: { exchange: string; name?: string | null },
  venues: readonly ListingVenue[],
): string | null {
  if (!chosen.exchange) return null;
  const chosenVenue = venues.find((venue) => venue.exchange === chosen.exchange);
  const name = chosen.name?.trim() || chosenVenue?.name || "";
  const otherVenues = otherCompanies(symbol, venues, chosenVenue?.name || name, chosenVenue)
    .filter((venue) => venue.exchange !== chosen.exchange);
  const others = otherVenues.map((venue) => venue.exchange);
  if (others.length === 0) return null;
  const more = others.length - MAX_OTHER_LISTINGS;
  if (isVenueAbroad(chosen.exchange)) {
    const also = otherVenues.slice(0, MAX_OTHER_LISTINGS)
      .map((venue) => `${venueKey(symbol, venue)}${venue.name ? `, ${shortCompanyName(venue.name)}` : ""}`).join("; ");
    return `${symbol} -> ${chosen.exchange}${name ? ` (${shortCompanyName(name)})` : ""}; also ${also}${more > 0 ? ` and ${more} more: gloom search ${symbol}` : ""}`;
  }
  const named = `${others.slice(0, MAX_OTHER_LISTINGS).map(venueInProse).join(", ")}${more > 0 ? ` and ${more} more: gloom search ${symbol}` : ""}`;
  const which = others.length === 1 ? "a different company" : "different companies";
  return `${symbol} = ${name ? `${shortCompanyName(name)}, ` : ""}${exchangeName(chosen.exchange)} (${which} on ${named})`;
}

/**
 * "CON = Concentra Group (NYSE); Continental AG is CON:XETRA": a bare symbol
 * read on a US company while another company's main listing abroad (the line
 * the data service marks as its home) carries the symbol too. Companies are
 * told apart by the service's ids where both lines carry one, else by name.
 * Null when no other company's main listing carries it.
 */
export function otherCompanyHomeNote(
  symbol: string,
  chosen: { exchange: string; name?: string | null },
  venues: readonly ListingVenue[],
): string | null {
  const chosenVenue = venues.find((venue) => venue.exchange === chosen.exchange);
  const name = chosen.name?.trim() || chosenVenue?.name || "";
  const id = chosenVenue?.companyId;
  const home = venues.find((venue) => venue.home && !venue.withdrawal && !isUsListingExchange(venue.exchange)
    && (id && venue.companyId ? venue.companyId !== id : !!name && !sameListedName(venue.name, name)));
  if (!home) return null;
  return `${symbol} = ${name ? `${shortCompanyName(name)} ` : ""}(${chosen.exchange}); ${home.name} is ${venueKey(symbol, home)}`;
}

/** A venue as a sentence names it, in full: "the Warsaw Stock Exchange", "Xetra", "NASDAQ" (a name that is its code). */
function venueInProse(code: string): string {
  const name = exchangeName(code);
  return /\b(?:Exchange|Bourse|Market)$/.test(name) ? `the ${name}` : name;
}

// Quotes of these never name a company's listing, so they are never a choice between companies.
export const UNLISTED_TYPES = new Set(["FUTURE", "INDEX", "CURRENCY", "CRYPTOCURRENCY", "OPTION"]);

type BareChoiceListing = Pick<CliListing, "symbol" | "exchange" | "saved"> & Partial<Pick<CliListing, "bareRead">>;

/**
 * Whether a bare code went where nobody named: the data service chose its
 * listing (no venue typed, none saved), it was read past its own listing that
 * stopped trading (SOL as SOL:ASX), or the row standing for it is one saved
 * abroad, which the symbol shares with other companies' lines (SOL saved on
 * ASX from the command bar). Its commands say which listing that is and where
 * the others are, whatever drew it. A row saved for a US symbol is the symbol.
 */
function isBareListing(listing: BareChoiceListing): boolean {
  if (listing.bareRead) return true;
  if (listing.exchange) return false;
  return !listing.saved || savedAbroadForBareSymbol(listing.symbol, listing.saved);
}

/**
 * The venues of a bare listing, started beside its data request so naming the
 * choice costs no wait; null for a listing whose venue was named or saved for a US symbol.
 */
export function loadBareVenues(listing: BareChoiceListing, deps: ListingDeps): Promise<ListingVenue[]> | null {
  return isBareListing(listing) ? listingVenues(listing.symbol, deps).catch(logFailure("cli.listing-arg", "Read listing venues failed", [])) : null;
}

/** What the resolver read a typed listing as (7203:TSE as 7203:JPX), for a command's warnings. */
export function listingReadNotes(listing: Pick<ListingArg, "readAs">): string[] {
  return listing.readAs ? [listing.readAs] : [];
}

/**
 * The coin line for a bare coin ticker (SOL, ETH) a command read as a listing that is
 * not the coin, from the quote it was read on (`notTheCoinNote`). A list, so a command can
 * spread it into its warnings. A named listing (`ETH:ARCA`, `--exchange`) asked for that
 * listing on purpose and gets none.
 */
export function coinListingNotes(
  listing: Pick<CliListing, "symbol" | "exchange"> & Partial<Pick<CliListing, "bareRead">>,
  quote: Pick<Quote, "name" | "instrumentType" | "stale" | "delisting"> | null | undefined,
): string[] {
  // SOL read as SOL:ASX past Emeren's stopped line was typed bare.
  const note = listing.exchange && !listing.bareRead ? null : notTheCoinNote(listing.symbol, quote);
  return note ? [note] : [];
}

/**
 * `coinListingNotes` for each listing of a list (CORR RIOT,BTC), asked only
 * of a bare top coin code, whose quote alone says whether it is the coin.
 */
export async function listCoinNotes(
  listings: ReadonlyArray<Pick<CliListing, "symbol" | "exchange" | "request">>,
  deps: Pick<ListingDeps, "dataProvider">,
): Promise<string[]> {
  const bare = listings.filter((listing) => !listing.exchange && TOP_COIN_NAMES.has(listing.symbol));
  const quotes = await Promise.all(bare.map((listing) => loadListingQuote(deps.dataProvider, listing)));
  return bare.flatMap((listing, index) => coinListingNotes(listing, quotes[index]));
}

/**
 * `listingChoiceNote` for a listing a command resolved, from the quote it was
 * read on: only a bare symbol went where the data service chose. A named
 * listing whose code names several venues says which it was read as
 * (`listingReadNotes`). A bare coin ticker read as another listing ends with
 * the coin's pair (`coinListingNotes`). A list, so a command can spread it into
 * its warnings.
 */
export async function listingChoiceNotes(
  listing: Pick<CliListing, "symbol" | "exchange" | "saved" | "readAs" | "readFromName"> & Partial<Pick<CliListing, "bareRead">>,
  deps: ListingDeps,
  quote: Pick<Quote, "name" | "listingExchangeName" | "exchangeName" | "instrumentType" | "stale" | "delisting" | "isDepositaryReceipt">
    | null | undefined,
  /** The venues `loadBareVenues` already started; looked up here when not given. */
  venues?: Promise<ListingVenue[]> | null,
): Promise<string[]> {
  const coin = coinListingNotes(listing, quote);
  if (!isBareListing(listing)) return [...listingReadNotes(listing), ...coin];
  // A bare symbol a name was read as says so: "Read "getty images" as GETYQ (...). GETY became GETYQ on 2026-10-22."
  if (listing.readFromName) return [...listingReadNotes(listing), ...coin];
  // One read past its own line that stopped trading says which line that was, before the choice it went to.
  const read = listing.bareRead ? listingReadNotes(listing) : [];
  if (!quote || UNLISTED_TYPES.has(quote.instrumentType?.trim().toUpperCase() ?? "")) return [...read, ...coin];
  const exchange = canonicalExchange(quote.listingExchangeName || quote.exchangeName);
  if (!exchange) return [...read, ...coin];
  // A bare symbol read on a company's own US line (JPM on NYSE) is what it means: companies abroad sharing the
  // letters are named only when one has its main listing under them (CON, Continental AG's on Xetra), from the
  // venues already asked for. A US receipt (SAN, Banco Santander's) may still be meant for another (Sanofi's SAN:EPA).
  if (isUsListingExchange(exchange) && quote.isDepositaryReceipt !== true) {
    const [listed, marked] = venues ? await Promise.all([
      venues,
      // So is a listing under another code the service names by the word (LINK: Link REIT, 0823 on HKEX), which the
      // command bar leads with on a Hong Kong desk. Search answered the same query for the venues, so this asks nothing new.
      serviceMarkedOtherListing(deps.dataProvider, listing.symbol, exchange).catch(logFailure("cli.listing-arg", "Read the listing a word names failed", null)),
    ]) : [[], null];
    const other = otherCompanyHomeNote(listing.symbol, { exchange, name: quote.name }, listed);
    const marking = marked && !sameCompany(marked.name, quote.name) ? `${marked.name} is ${marked.symbol}:${marked.exchange}` : null;
    const named = quote.name?.trim() ? `${shortCompanyName(quote.name)} ` : "";
    const choice = !marking ? other : `${other ?? `${listing.symbol} = ${named}(${exchange})`}; ${marking}`;
    return [...read, ...choice ? [choice] : [], ...coin];
  }
  const [listed, marked] = await Promise.all([
    venues ?? loadBareVenues(listing, deps) ?? [],
    // A primary listing the service names by the word, off the venue picked: NTT is NTT, Inc. (9432 on JPX), not Warsaw's NTT.
    serviceMarkedOtherListing(deps.dataProvider, listing.symbol, exchange).catch(logFailure("cli.listing-arg", "Read the listing a word names failed", null)),
  ]);
  const note = listingChoiceNote(listing.symbol, { exchange, name: quote.name }, listed);
  const marking = marked ? `${marked.symbol}:${marked.exchange} ${marked.name}` : null;
  const named = quote.name?.trim() ? `${shortCompanyName(quote.name)}, ` : "";
  // A note that already lists others ("; also BMW:BSE, Bmw Industries") takes the marked listing among them.
  const choice = !marking ? note
    : note?.includes("; also ") ? `${note}; ${marking}`
    : `${note ?? `${listing.symbol} = ${named}${exchangeName(exchange)}`}; also ${marking}`;
  return [...read, ...choice ? [choice] : [], ...coin];
}

/**
 * `listingChoiceNotes` for a command with no quote of its own to read the
 * listing from (`fn`): it loads the listing's quote, and only for a bare
 * symbol, so a named or saved listing costs nothing. A bare coin ticker read
 * as another listing (BTC, the Grayscale trust) ends with the coin's pair.
 */
export async function quotedListingChoiceNotes(
  listing: Pick<CliListing, "symbol" | "exchange" | "saved" | "request" | "readAs" | "readFromName"> & Partial<Pick<CliListing, "bareRead">>,
  deps: ListingDeps,
  /** A command that draws the listing's prices (`fn HP`) names the index or future a code it reads is typed for (`ownedCodeNotes`). */
  { pricesFor }: { pricesFor?: string } = {},
): Promise<string[]> {
  const venues = loadBareVenues(listing, deps);
  if (!venues) return listingReadNotes(listing);
  const quote = await loadListingQuote(deps.dataProvider, listing);
  return [...await listingChoiceNotes(listing, deps, quote, venues), ...pricesFor ? ownedCodeNotes(listing, quote, pricesFor) : []];
}

/**
 * The same company's line on a US exchange, under the same symbol: SAN:MCE's
 * New York receipt. Null when the US line is another company (SAN:EPA is
 * Sanofi, SAN in New York is Banco Santander) or there is none.
 */
export async function usLineOfListing(
  listing: Pick<ListingArg, "symbol" | "exchange">,
  company: string | null | undefined,
  deps: ListingDeps,
): Promise<ListingVenue | null> {
  if (!listing.exchange || isUsListingExchange(listing.exchange) || !company) return null;
  const venues = await listingVenues(listing.symbol, deps).catch(logFailure("cli.listing-arg", "Read listing venues failed", []));
  return venues.find((venue) => isUsListingExchange(venue.exchange) && sameCompany(venue.name, company)) ?? null;
}

/**
 * The US line a listing abroad's own quote names as its depositary receipt
 * (0700:HKEX's TCEHY, 9988:HKEX's BABA), on the venue the receipt's quote is
 * from: a US exchange, or over the counter (canonically OTC). Null when the
 * quote names none, the listing is the receipt, or the receipt trades
 * outside the US (Tencent's HTCD on SGX).
 */
async function depositaryReceiptLine(quote: Quote | null, deps: Pick<ListingDeps, "dataProvider">): Promise<UsListing | null> {
  const pair = listingDepositaryPair({ quote });
  if (!pair || quote?.isDepositaryReceipt === true) return null;
  const receipt = await deps.dataProvider.getQuote(pair.receipt, "").catch(logFailure("cli.listing-arg", "Read a depositary receipt's quote failed", null));
  const venue = canonicalExchange(receipt?.listingExchangeName || receipt?.exchangeName || "");
  const exchange = isUsListingExchange(venue) ? venue : isUsOtcVenue(venue) ? "OTC" : null;
  return receipt && exchange ? { symbol: pair.receipt, exchange, name: receipt.name ?? quote?.name ?? pair.receipt } : null;
}

/** A company's US line as a function abroad offers it: `line` when its data covers it; `otc` the line over the counter it does not. */
interface UsLineOffer {
  line: UsListing | null;
  otc: UsListing | null;
}

/**
 * The company's own listing in the US: its line under the same symbol
 * (SAN:MCE's New York receipt), else the receipt its quote names (Tencent's
 * TCEHY for 0700:HKEX), else the one search finds by its name (Sanofi's SNY
 * for SAN:EPA, Toyota's TM for 7203:JPX). Funds and contracts that carry its
 * name are not its listing. A line over the counter is offered only with
 * `otc`, for data that covers one (FINRA's short interest); otherwise it is
 * named apart. Nothing for a listing in the US or with no venue, and when
 * the company has no US line search knows.
 */
async function usListingOfCompany(
  listing: Pick<ListingArg, "symbol" | "exchange">,
  company: string | null | undefined,
  deps: ListingDeps,
  quote: Quote | null,
  otc: boolean,
): Promise<UsLineOffer> {
  const sameSymbol = await usLineOfListing(listing, company, deps);
  if (sameSymbol) return { line: { ...sameSymbol, symbol: listing.symbol }, otc: null };
  if (!listing.exchange || isUsListingExchange(listing.exchange)) return { line: null, otc: null };
  const receipt = await depositaryReceiptLine(quote, deps);
  if (receipt && (otc || receipt.exchange !== "OTC")) return { line: receipt, otc: null };
  const directory = await deps.dataProvider.getIssuerListings?.(listing.symbol, listing.exchange, { related: true })
    .catch(logFailure("cli.listing-arg", "Read the company's listings failed", null));
  const pair = issuerDepositaryPair(directory);
  const known = pair && !pair.receiptSide ? parsePublicTickerKey(pair.pair.receipt) : null;
  if (known?.exchange && (isUsListingExchange(known.exchange) || isUsOtcVenue(known.exchange))) {
    const line = { ...known, exchange: known.exchange, name: company || directory!.name };
    if (isUsListingExchange(line.exchange) || otc) return { line, otc: null };
    return { line: null, otc: line };
  }
  const searched = await findUsListingOfCompany(deps.dataProvider, company, { otc: true });
  if (searched && (otc || !isUsOtcVenue(searched.exchange))) return { line: searched, otc: null };
  return { line: null, otc: receipt ?? searched };
}

/**
 * What a function whose data covers US listings only (the US earnings board,
 * US options and trades, FINRA short interest) says for a listing abroad,
 * instead of a bare error or another company's numbers under the same
 * symbol: "Time and sales covers US listings only, and SAN:EPA is Sanofi on
 * Euronext Paris (EPA).", then the company's US listing with the command that
 * asks for it ("Sanofi's US listing: SNY (try: gloom fn TAS SNY)"), or that
 * none was found. With `otc` (usListingsOtc) a line over the counter is
 * offered too, said to be one ("Tencent Holdings's US listing: TCEHY, over
 * the counter"); without it such a line is named as one the data does not
 * cover, never offered.
 */
export async function usListingsOnlyMessage(
  what: string,
  listing: Pick<CliListing, "symbol" | "exchange" | "key" | "request" | "saved">,
  deps: ListingDeps,
  retry: (key: string) => string | null,
  { otc = false }: { otc?: boolean } = {},
): Promise<{ message: string; details: string }> {
  const quote = await loadListingQuote(deps.dataProvider, listing);
  const company = listingIdentity(listing, quote).name;
  // A listing read from its vendor suffix (7203.T) or its quote has no venue typed: it is the one its quote is from.
  const venue = canonicalExchange(listing.exchange || quote?.listingExchangeName || quote?.exchangeName || "");
  const suffix = listing.exchange ? null : listingSuffixCandidate(listing.symbol);
  const local = { symbol: suffix && canonicalExchange(suffix.exchange) === venue ? suffix.symbol : listing.symbol, exchange: venue };
  // A currency pair has no listing anywhere: say what it is, never "GBP/USD on ." or the code of a venue.
  if (isCurrencyPairListing(listing.symbol, venue)) {
    return { message: `${what} covers US listings only, and ${listing.key} is a currency pair.`, details: "A currency pair trades over the counter, with no exchange volume to follow." };
  }
  const where = venue ? exchangeLabel(venue) : "";
  const named = company ? `${shortCompanyName(company)}${where ? ` on ${where}` : ""}` : where || "not a US listing";
  const { line: us, otc: outside } = await usListingOfCompany(local, company, deps, quote, otc);
  const owner = company ? shortCompanyName(company) : listing.key;
  const command = us ? retry(us.symbol) : null;
  return {
    message: `${what} covers US listings only, and ${listing.key} is ${named}.`,
    details: us
      ? `${owner}'s US listing: ${us.symbol}${us.exchange === "OTC" || isUsOtcVenue(us.exchange) ? ", over the counter" : ""}${command ? ` (try: ${command})` : ""}`
      : outside
        ? `${owner} has no US exchange listing; its US line ${outside.symbol} trades over the counter, which this data does not cover.`
        : `No US listing of ${owner} was found.`,
  };
}

/**
 * A bare symbol goes to its saved listing, else to the one search lists first,
 * unless several companies list it (2222 is Kotobuki Spirits in Tokyo and Saudi
 * Aramco in Riyadh): then it asks, and none of the venues is the answer. Null
 * when it named its exchange.
 */
/** How long a bare symbol's venue search that failed for a moment waits before it is asked once more. */
const VENUE_RETRY_WAIT_MS = 1_000;

async function bareListingVenues(
  listing: BareListing,
  deps: ListingDeps,
  /**
   * A search that failed for a reason that says nothing of the symbol is
   * thrown: a list's 8306 read "Not a ticker" when its search was turned
   * away, where alone it asks which exchange. A busy moment is asked once
   * more first; the request limit never is.
   */
  { failTransient = false }: { failTransient?: boolean } = {},
): Promise<BareListingVenues | null> {
  if (listing.exchange) return null;
  const read = () => listingVenues(listing.symbol, deps, { failTransient });
  const venues = await (failTransient
    ? read().catch(async (error: unknown) => {
      if (!isTransientServiceFailure(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, VENUE_RETRY_WAIT_MS));
      return read();
    })
    : read()).catch((error: unknown) => {
    if (failTransient && (isTransientServiceFailure(error) || isRateLimited(error))) throw error;
    return logFailure("cli.listing-arg", "Read listing venues failed", [] as ListingVenue[])(error);
  });
  const savedExchange = canonicalExchange(listing.saved?.metadata.exchange);
  if (!savedExchange && listsSeveralCompanies(listing.symbol, venues)) return { exchange: "", resolved: null, others: venues, choose: true };
  const resolved = venues.find((venue) => venue.exchange === savedExchange) ?? (savedExchange ? null : homeVenue(listing.symbol, venues));
  const exchange = resolved?.exchange ?? savedExchange;
  if (!exchange) return null;
  return { exchange, resolved, others: venues.filter((venue) => venue !== resolved && venue.exchange !== savedExchange), choose: false };
}

interface OtherListingsMessage {
  message: string;
  details: string;
  /** What `listings` are, as a sentence names them: "Other listings", or "Listings" when none is the one the symbol went to. */
  heading: string;
  /** SAN:EPA, for each other listing. */
  listings: string[];
  /** Each other listing and its company. */
  choices: ListingChoice[];
  /** Several companies list the symbol, so it went to none of them and the message asks which. */
  choose: boolean;
}

/**
 * The command that asks again for another listing: `gloom history SAN:EPA
 * --range 5Y` keeps the options. Null where the request names listings alone.
 */
function retryCommand(request: Pick<ListingDataRequest, "command" | "retry">, key: string): string | null {
  if (request.retry !== undefined) return request.retry?.(commandWord(key)) ?? null;
  const [command, ...options] = request.command.split(" ");
  return ["gloom", command, commandWord(key), ...options].join(" ");
}

/**
 * "GC=F Gold future (try: gloom quote GC=F)", under a bare futures board
 * code a security keeps (GC, NG) when that security has no data: the future is
 * the other thing the code names. Null for any other symbol.
 */
export function futuresTryLine(symbol: string, request: ListingDataRequest, { words = false }: { words?: boolean } = {}): string | null {
  // With `words`, a commodity's word (BRENT, GOLD) names its future too, beside the securities that share it.
  const future = futuresContractByCode(symbol) ?? (words ? futuresContractByWord(symbol) : null);
  if (!future) return null;
  const retry = retryCommand(request, future.symbol);
  return `${future.symbol} ${future.name} future${retry ? ` (try: ${retry})` : ""}`;
}

/** A venue's listing as its key names it: under its own symbol there (BP:LSE for `BP.`), else the one asked for. */
function venueKey(symbol: string, venue: Pick<ListingVenue, "exchange" | "symbol">): string {
  return `${venue.symbol ?? symbol}:${venue.exchange}`;
}

function describeOtherListings(
  listing: BareListing,
  { exchange, resolved, others, choose }: BareListingVenues,
  request: ListingDataRequest,
  /** Listings just asked that had none: named as having none, never offered to try. */
  without: readonly ListingVenue[] = [],
): OtherListingsMessage | null {
  // BRENT's listings are two ETPs: Brent crude itself is the future BZ=F, offered beside them.
  const future = futuresTryLine(listing.symbol, request, { words: true });
  const offered = others.filter((venue) => !without.includes(venue));
  if (offered.length === 0 && !future && without.length === 0) return null;
  const name = resolved?.name || listing.saved?.metadata.name?.trim() || "";
  const lines = offered.slice(0, MAX_OTHER_LISTINGS).map((venue) => {
    const key = venueKey(listing.symbol, venue);
    const retry = retryCommand(request, key);
    return `${key}${venue.name ? ` ${venue.name}` : ""}${retry ? ` (try: ${retry})` : ""}`;
  });
  if (offered.length > MAX_OTHER_LISTINGS) lines.push(`and ${offered.length - MAX_OTHER_LISTINGS} more: gloom search ${listing.symbol}`);
  if (future) lines.push(future);
  // Every other listing was asked and had nothing: they are named as such, with nothing to try.
  const heading = choose ? "Listings" : lines.length === 0 ? `No ${request.noun} on its other listings either` : "Other listings";
  const named = lines.length === 0 ? without : offered;
  const listed = lines.length === 0 ? `${heading}: ${without.map((venue) => venueKey(listing.symbol, venue)).join(", ")}.`
    : lines.length === 1 ? `${heading}: ${lines[0]}` : [`${heading}:`, ...lines.map((line) => `  ${line}`)].join("\n");
  // A top coin's code (HYPE, SOL) none of the listings is: the coin may be what was meant.
  const coin = coinElsewhereNote(listing.symbol, [...resolved ? [resolved] : [], ...others]
    .map((venue) => ({ key: venueKey(listing.symbol, venue), name: venue.name })));
  const details = coin ? `${listed}\n${coin}` : listed;
  return {
    // The symbol went to no venue, so none of them is said to lack the data.
    message: choose
      ? `Choose an exchange for ${listing.symbol}.`
      : `${listing.symbol} resolved to ${name ? `${name} (${exchange})` : exchange}, which has no ${request.noun}.`,
    details,
    heading,
    listings: [...named.map((venue) => venueKey(listing.symbol, venue)), ...future ? [(futuresContractByCode(listing.symbol) ?? futuresContractByWord(listing.symbol))!.symbol] : []],
    choices: offered.slice(0, MAX_OTHER_LISTINGS).map((venue) => ({ key: venueKey(listing.symbol, venue), name: venue.name || null })),
    choose,
  };
}

/**
 * For a bare symbol whose request found no source: the listing it went to and
 * the symbol's other listings, each with the command that asks for it, such
 * as "SXR8 resolved to iShares Core S&P 500 UCITS ETF USD (Acc) (XETRA), which has
 * no history." and "SXR8:BUD iShares Core S&P 500 UCITS ETF USD (Acc) (try:
 * gloom history SXR8:BUD)". When several
 * companies list the code, it went to none of them: "Choose an exchange for
 * 2222." and every listing with its retry command, as `2222:` asks. Null when
 * the symbol named its exchange or has no other listing. It searches, so ask
 * only after a request failed.
 */
async function otherListingsMessage(
  listing: BareListing,
  deps: ListingDeps,
  request: ListingDataRequest,
): Promise<OtherListingsMessage | null> {
  const venues = await bareListingVenues(listing, deps);
  return venues && describeOtherListings(listing, venues, request);
}

/** The listing on one venue, as `SYM:EXCH` names it, under the venue's own symbol when search lists one. */
function namedListing(listing: CliListing, venue: Pick<ListingVenue, "exchange" | "symbol">): CliListing {
  const { exchange } = venue;
  const symbol = venue.symbol ?? listing.symbol;
  const key = `${symbol}:${exchange}`;
  const saved = canonicalExchange(listing.saved?.metadata.exchange) === exchange ? listing.saved : null;
  return { symbol, exchange, key, saved, request: { symbol: key, exchange } };
}

/**
 * Each listing's quote, null where it has none; `undefined` where the request
 * itself failed, which says nothing of whether it has one.
 */
async function quoteListings(
  dataProvider: DataProvider,
  listings: readonly CliListing[],
  refresh: boolean,
  datesChangeBasis = false,
): Promise<Array<Quote | null | undefined>> {
  if (listings.length === 0) return [];
  const targets = listings.map((listing) => listing.request);
  if (dataProvider.getQuotesBatch) {
    const results = await dataProvider.getQuotesBatch(targets, { forceRefresh: refresh, ...(datesChangeBasis ? { datesChangeBasis } : {}) })
      .catch(logFailure("cli.listing-arg", "Read listing quote batch failed", null));
    if (!results) return targets.map(() => undefined);
    return targets.map((target, index) => {
      const result = results.find((entry) => entry.target === target) ?? results[index];
      // No source quotes it, which is an answer; any other failure is none.
      return result?.quote ?? (result && (result.error == null || isNoProviderError(result.error)) ? null : undefined);
    });
  }
  return Promise.all(targets.map((target) => dataProvider.getQuote(target.symbol, target.exchange, {
    cacheMode: refresh ? "refresh" : "default",
    ...(datesChangeBasis ? { datesChangeBasis } : {}),
  }).catch((error: unknown) => {
    logFailure("cli.listing-arg", "Read listing quote failed")(error);
    return isNoProviderError(error) ? null : undefined;
  })));
}

export type BareListingQuote =
  | {
    kind: "quoted";
    /** The listing that has a quote: SXR8:XETRA. */
    listing: CliListing;
    quote: Quote;
    /** "SXR8 -> XETRA (other listings: BUD, MUNICH)". */
    note: string;
  }
  | ({ kind: "missing" } & OtherListingsMessage);

/**
 * The quote for a bare symbol no source quoted. The data service reads a
 * symbol with no US listing on its home listing abroad (`bareListingNote`),
 * so this is left for one it reads on none, and for a home listing with no
 * quote. Search knows where the symbol trades: each listing is asked again by
 * its own key (SXR8:XETRA), as a named one is. The listing the symbol resolved
 * to goes first, then the others together, and the first in search order with a
 * quote is the answer. When none has one, the `otherListingsMessage` failure.
 * A code several companies list (2222) is never answered from one of them: it is
 * that failure, asking which. Null when the symbol named its exchange (a named
 * venue never switches) or search knows no listing of it. It searches, so ask
 * only after a request failed. A search that fails twice for a reason that
 * says nothing of the symbol (a busy moment, the request limit) is thrown,
 * never read as a symbol no venue lists.
 */
export async function quoteBareListing(
  listing: CliListing,
  deps: ListingDeps,
  request: ListingDataRequest,
  { refresh = false, datesChangeBasis = false }: { refresh?: boolean; datesChangeBasis?: boolean } = {},
): Promise<BareListingQuote | null> {
  const venues = await bareListingVenues(listing, deps, { failTransient: true });
  if (!venues) return null;
  if (venues.choose) {
    const other = describeOtherListings(listing, venues, request);
    return other && { kind: "missing", ...other };
  }
  const first = [namedListing(listing, venues.resolved ?? { exchange: venues.exchange })];
  const rest = venues.others.map((venue) => namedListing(listing, venue));
  let tried = first;
  let quotes = await quoteListings(deps.dataProvider, first, refresh, datesChangeBasis);
  if (!quotes[0] && rest.length > 0) {
    tried = [...first, ...rest];
    quotes = [...quotes, ...await quoteListings(deps.dataProvider, rest, refresh, datesChangeBasis)];
  }
  const found = quotes.findIndex(Boolean);
  if (found < 0) {
    // A listing just asked that had no quote is no listing to try.
    const without = venues.others.filter((_venue, index) => quotes[index + 1] === null);
    const other = describeOtherListings(listing, venues, request, without);
    return other && { kind: "missing", ...other };
  }
  const answer = tried[found]!;
  const without = tried.slice(0, found).map((entry) => entry.exchange);
  // Listings not asked, or asked and quoted, are still there to name.
  const others = [...first, ...rest]
    .filter((entry, index) => entry !== answer && (index >= tried.length || quotes[index]))
    .map((entry) => entry.exchange);
  return {
    kind: "quoted",
    listing: answer,
    quote: quotes[found]!,
    // Under the venue's own symbol (BP:LSE for `BP.`), the note names the listing, not only its venue.
    note: chosenListingNote(listing.symbol, answer.symbol === listing.symbol ? answer.exchange : answer.key, others, without),
  };
}

/** A bare symbol as `quote` reads it (`readBareListing`). */
export interface ReadListing {
  symbol: string;
  /** The venue it was read on: the one it is saved on, or the listing that quoted it; empty when its own quote answered on none named. */
  exchange: string;
  /** The listing's company, from its quote. */
  name: string | null;
  /** A bare coin ticker read as a listing that is not the coin (`coinListingNotes`); null otherwise. */
  coinNote: string | null;
  /**
   * What became of the company that had the symbol, as `quote` says it ("GOGL was Golden Ocean Group until
   * 2025, now Cmb.Tech: CMBT"), when asked for (`successor`); null otherwise.
   */
  successorNote?: string | null;
  /** What `quote` says of a code a security owns that is typed for something else (`ownedCodeNotes`). */
  ownedNotes?: string[];
  /** What the symbol was read as, when the resolver read it as another listing (NDX as the Nasdaq-100). */
  readAs?: string;
}

/**
 * "GOLD is Gold.com, Inc.; for Gold, quote the future GC=F.": a commodity's
 * word a security trades as (WTI is W&T Offshore, GOLD is Gold.com), with
 * the future it may have meant. `quote` and `compare` say to quote it;
 * another command names itself run on the future. Null for any other symbol.
 */
export function futureByWordLine(symbol: string, name: string | null | undefined, command: string): string | null {
  const contract = futuresContractByWord(symbol);
  if (!contract) return null;
  const owner = `${symbol} is ${name?.trim() || "a security"}`;
  return command === "quote" || command === "compare"
    ? `${owner}; for ${contract.name}, quote the future ${contract.symbol}.`
    : `${owner}; for ${contract.name}, the future is ${contract.symbol} (gloom ${command} ${commandWord(contract.symbol)}).`;
}

/**
 * What `quote` says beside a bare code a security owns that people type for
 * something else, worded for `command`: the index rooted at it (MOVE is
 * Corvex: "also ^MOVE ICE BofA MOVE Index (gloom history "^MOVE")") and the
 * future a commodity's word names (`futureByWordLine`). None for a named
 * listing, no quote, or an index or a future quoted as itself.
 */
export function ownedCodeNotes(
  listing: Pick<ListingArg, "symbol" | "exchange">,
  quote: Pick<Quote, "name" | "instrumentType"> | null | undefined,
  command: string,
): string[] {
  if (listing.exchange || !quote) return [];
  const root = indexRootFor(listing.symbol);
  const index = root && quote.instrumentType?.trim().toUpperCase() !== "INDEX" ? indexRootAlsoLine(root, command) : null;
  const future = isFuturesInstrument(listing.symbol, quote.instrumentType) ? null : futureByWordLine(listing.symbol, quote.name, command);
  return [index, future].filter((line): line is string => !!line);
}

/**
 * A bare symbol read as `quote` reads it, for a command that draws its data
 * without asking for a quote (a chart's series): its own quote answers it, a
 * symbol no source quotes is read on the first of its listings that has one
 * (`quoteBareListing`), and a code several companies list (BDI is Black
 * Diamond Group in Toronto and B. D. Industries in Pune) fails asking which,
 * with `quote`'s message and each listing's retry. A symbol whose quote says
 * it is not a ticker and that no listing carries is `NotATicker`, with the
 * error the quote failed with, so the command can say so without asking for
 * its data. Null when nothing better than the symbol itself is known, so the
 * command's own request speaks.
 */
export async function readBareListing(
  symbol: string,
  deps: ListingDeps,
  request: ListingDataRequest,
  /** `successor`: also say what became of the company that had the symbol, looked up beside its quote. */
  { refresh = false, successor = false }: { refresh?: boolean; successor?: boolean } = {},
): Promise<ReadListing | NotATicker | null> {
  // Read on its listings below, beside its own quote, as `quote` reads it.
  const listing = await resolveCliListing(symbol, null, deps, { listingAbroad: false });
  // A code the resolver read as another listing (NDX as ^NDX:NIM, the Nasdaq-100) is that listing, saying so.
  if (listing.exchange) {
    return listing.readAs ? { symbol: listing.symbol, exchange: listing.exchange, name: null, coinNote: null, readAs: listing.readAs } : null;
  }
  const changes = successor ? startTickerChangeLookup(deps.dataProvider, listing.symbol, listing.exchange) : null;
  const answer = await loadListingQuoteAnswer(deps.dataProvider, listing);
  if (answer.quote) {
    const successorNote = changes
      ? listingChangeLine(await loadListingFate(listing, deps.dataProvider, { quote: answer.quote, changes, graceMs: SUCCESSOR_CHANGE_WAIT_MS }))
      : null;
    const ownedNotes = ownedCodeNotes(listing, answer.quote, request.command);
    return { symbol: listing.symbol, exchange: listing.request.exchange, name: answer.quote.name?.trim() || null, coinNote: coinListingNotes(listing, answer.quote)[0] ?? null,
      ...successorNote ? { successorNote } : {}, ...ownedNotes.length ? { ownedNotes } : {}, ...listing.readAs ? { readAs: listing.readAs } : {} };
  }
  if (!isNoProviderError(answer.error)) return null;
  const other = await quoteBareListing(listing, deps, request, { refresh });
  if (other?.kind === "quoted") {
    const ownedNotes = ownedCodeNotes(listing, other.quote, request.command);
    return { symbol: listing.symbol, exchange: other.listing.exchange, name: other.quote.name?.trim() || null, coinNote: coinListingNotes(listing, other.quote)[0] ?? null,
      ...ownedNotes.length ? { ownedNotes } : {} };
  }
  if (other?.choose) throw new ListingArgError(other.message, other.details, other.choices);
  // No venue lists it and its own quote says it is no ticker, as `quote UNISWAP` says.
  const message = answer.error instanceof Error ? answer.error.message : "";
  return !other && notATickerSymbol(message) ? { notATicker: answer.error as Error } : null;
}

/** A bare symbol no listing carries (`readBareListing`): the error its quote failed with, "Not a ticker: UNISWAP.". */
export interface NotATicker {
  notATicker: Error;
}

/**
 * "IEO -> BATS (other listings: IEX, BMV)": the venue a bare symbol went to,
 * the venues it was not quoted on, and the ones it also trades on.
 */
export function chosenListingNote(symbol: string, exchange: string, others: readonly string[], without: readonly string[] = []): string {
  const more = others.length - MAX_OTHER_LISTINGS;
  const aside = [
    without.length > 0 ? `no quote on ${without.join(", ")}` : "",
    others.length > 0
      ? `other listings: ${others.slice(0, MAX_OTHER_LISTINGS).join(", ")}${more > 0 ? ` and ${more} more: gloom search ${symbol}` : ""}`
      : "",
  ].filter(Boolean).join("; ");
  return `${symbol} -> ${exchange}${aside ? ` (${aside})` : ""}`;
}

/**
 * "HFC became DINO on 2022-03-15: `gloom history DINO`": a symbol whose
 * company moved, with the command that asks for it under its new symbol.
 */
export function movedSymbolLine(change: MovedTickerChange, retry: string | null): string {
  return retry ? `${change.note}: \`${retry}\`` : change.note;
}

/**
 * Fails a command that has nothing to serve for a symbol whose company
 * moved (`ListingFate.moved`) with `movedSymbolLine`; `--json` reads the
 * change as quote rows carry it (`tickerChange`) and the command that asks
 * for the new symbol (`retry`). Exits as any failure does.
 */
export function failMovedSymbol(change: MovedTickerChange, request: Pick<ListingDataRequest, "command" | "retry">): never {
  const retry = retryCommand(request, change.tradesAs);
  return failWithFields(movedSymbolLine(change, retry), "ticker_moved", { tickerChange: change, retry });
}

/**
 * `loadListingFate` for a command's listing, looked up once whenever it is
 * asked for: the change lookup starts now, beside the command's own request,
 * and the fate reads the quote the command loads.
 */
export function listingFateLoader(
  listing: Pick<CliListing, "symbol" | "exchange" | "request">,
  deps: Pick<ListingDeps, "dataProvider">,
  quote: Promise<Quote | null>,
  /** `successor`: the command says what became of the company too (GOGL's merger), so the lookup is waited for. */
  { successor = false }: { successor?: boolean } = {},
): () => Promise<ListingFate> {
  const changes = startTickerChangeLookup(deps.dataProvider, listing.symbol, listing.exchange);
  let fate: Promise<ListingFate> | null = null;
  return () => fate ??= loadListingFate(listing, deps.dataProvider, { quote, changes, ...successor ? { graceMs: SUCCESSOR_CHANGE_WAIT_MS } : {} });
}

/**
 * A command's load for one listing beside its fate (`listingFateLoader`): a
 * symbol whose company moved serves nothing, whatever came back or failed,
 * and the command fails naming its new symbol (`failMovedSymbol`). A loader
 * that finds that itself (`MovedSymbolError`) fails the same way.
 */
export async function refuseMovedListing<T>(
  fate: (() => Promise<ListingFate>) | null,
  request: Pick<ListingDataRequest, "command" | "retry">,
  load: () => Promise<T>,
): Promise<T> {
  let value: T;
  try {
    value = await load();
  } catch (error) {
    if (error instanceof MovedSymbolError) failMovedSymbol(error.change, request);
    const moved = (await fate?.())?.moved;
    if (moved) failMovedSymbol(moved, request);
    throw error;
  }
  const moved = (await fate?.())?.moved;
  if (moved) failMovedSymbol(moved, request);
  return value;
}

/**
 * "Read 247540:KRX on KOSDAQ, where 247540 trades." for a listing Gloom Cloud
 * quoted from the board its symbol trades on rather than the one asked for: a
 * KOSDAQ code saved on KRX before search listed it on KOSDAQ. Null when the
 * quote is the listing's own line.
 */
export function tradingBoardNote(
  listing: Pick<CliListing, "symbol" | "request">,
  quote: Pick<Quote, "tradingExchangeName" | "listingExchangeName" | "exchangeName"> | null | undefined,
): string | null {
  const board = canonicalExchange(quote?.tradingExchangeName);
  const asked = canonicalExchange(listing.request.exchange || quote?.listingExchangeName || quote?.exchangeName);
  return board && asked && board !== asked ? `Read ${listing.symbol}:${asked} on ${board}, where ${listing.symbol} trades.` : null;
}

/**
 * Ends a command with what it says for a bare symbol no source serves: a
 * company that moved is under its new symbol, else the listing the symbol went
 * to and the others (`other`, from `otherListingsMessage`), else what became of
 * it. Returns when there is nothing to say.
 */
async function failUnservedListing(
  ctx: Pick<CliCommandContext, "fail">,
  request: ListingDataRequest,
  other: Promise<OtherListingsMessage | null>,
): Promise<void> {
  const [listings, fate] = await Promise.all([other, request.fate?.() ?? null]);
  // Nothing served either way: a company that moved is under its new symbol, before any other listing.
  const moved = movedAwayChange(fate?.change);
  if (moved) failMovedSymbol(moved, request);
  if (listings) ctx.fail(listings.message, [fate?.note, listings.details].filter(Boolean).join("\n"));
  if (fate?.note) ctx.fail(`${fate.note}.`);
}

/**
 * Refuses a bare symbol several companies list (FP is a newspaper group in
 * Toronto and Fondul Proprietatea in Bucharest) with the message `quote`
 * gives it, whatever the command's own request served: the data service answers
 * a history for the bare symbol from one of the listings, which is a pick the
 * user never made. Asked once the symbol's own quote (`loadListingQuoteAnswer`)
 * failed with no provider, so a symbol with a quote, a named or saved listing,
 * and a symbol one company lists go on as they were. It searches, so ask only then.
 */
export async function failUnchosenListing(
  listing: BareListing,
  deps: ListingDeps,
  ctx: Pick<CliCommandContext, "fail">,
  request: ListingDataRequest,
  quoteError: unknown,
): Promise<void> {
  if (!isNoProviderError(quoteError)) return;
  const venues = await bareListingVenues(listing, deps);
  if (venues?.choose) await failUnservedListing(ctx, request, Promise.resolve(describeOtherListings(listing, venues, request)));
}

/**
 * A data request for the listings a command named. When it throws, or `isMiss`
 * calls what it returned empty, and a listing's exchange is one its symbol does
 * not trade on, the command ends in that message instead of the request's own
 * "unavailable". With `request`, a bare symbol no source serves ends naming
 * its other listings (`otherListingsMessage`), and a symbol whose company
 * moved ends naming its new symbol, served or not. A request that succeeds
 * costs no extra lookup beyond the fate the command reads anyway, or, given
 * the command's own quote (`request.quote`), beyond a quote that says the
 * line stopped.
 */
export async function loadForListing<T>(
  listings: ListingForLoad | readonly ListingForLoad[],
  deps: ListingDeps,
  ctx: Pick<CliCommandContext, "fail">,
  load: () => Promise<T>,
  isMiss?: (value: T) => boolean,
  request?: ListingDataRequest,
): Promise<T> {
  const all = "symbol" in listings ? [listings] : listings;
  const named = all.filter((listing) => listing.exchange);
  const checkVenues = () => Promise.all(named.map((listing) => failIfNotTraded(listing, deps, ctx)));
  // One listing a command asked for: a company that moved ends the command naming its new symbol, as `quote` names
  // it, whether the load came back empty or failed (FI's window before the listing that reused the symbol has no bars
  // at all) or served the old line (FI's 2024 statements). A command that reads the fate itself asks it either way.
  // Otherwise a load that served asks only when the command's own quote says the line stopped, so a symbol that
  // trades costs no lookup; a load that failed or came back empty asks with the quote it has, or reads one.
  const one = request && all.length === 1 ? all[0]! : null;
  const refuseMoved = async (served: boolean) => {
    if (!one || !request) return;
    const quote = request.fate || !request.quote ? undefined : await request.quote.catch(() => {
      // Intentional ignore: the quote is the command's own read, which reports its failure; with none, the line reads as unquoted.
      return null;
    });
    if (served && !request.fate && (quote === undefined || !lineMayHaveMoved(quote))) return;
    const moved = (await (request.fate ?? commandFate(one, deps, quote))()).moved;
    if (moved) failMovedSymbol(moved, request);
  };
  let value: T;
  try {
    value = await load();
  } catch (error) {
    await checkVenues();
    await refuseMoved(false);
    if (request && all.length === 1 && isNoProviderError(error)) await failUnservedListing(ctx, request, otherListingsMessage(all[0]!, deps, request));
    throw error;
  }
  const missed = isMiss?.(value) === true;
  if (missed) await checkVenues();
  // Data came back, but the symbol's company moved and nothing new lists there: the data is another security's.
  await refuseMoved(!missed);
  return value;
}

/**
 * The fate of a command's one listing when the command did not look it up
 * itself (`listingFateLoader`), read with the quote the command has (`quote`;
 * left out, the fate reads one). A symbol the change history is not about (a
 * listing abroad, a pair) asks nothing of it.
 */
function commandFate(listing: ListingForLoad, deps: Pick<ListingDeps, "dataProvider">, quote?: Quote | null): () => Promise<ListingFate> {
  let fate: Promise<ListingFate> | null = null;
  return () => fate ??= loadListingFate(listing, deps.dataProvider, quote === undefined ? {} : { quote });
}

/** A command that ended naming the new symbol of a company that moved (`failMovedSymbol`). */
export function isMovedSymbolFailure(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === "ticker_moved";
}

type ListingForLoad = Pick<ListingArg, "symbol" | "exchange"> & Partial<Pick<CliListing, "saved" | "request">>;

/** The saved ticker for a listing: under its own key, or a saved symbol whose venue it is. */
export async function loadSavedListing(store: ListingStore, listing: ListingArg): Promise<TickerRecord | null> {
  const saved = await loadSavedSpelling(store, listing);
  // A US share class is one row whichever spelling saved it (BRK.B, BRK-B).
  const spellings = saved || listing.sharedCode ? null : usShareClassSpellings(listing.symbol, listing.exchange);
  for (const symbol of spellings?.filter((spelling) => spelling !== listing.symbol) ?? []) {
    const other = await loadSavedSpelling(store, { ...listing, symbol, key: listing.exchange ? `${symbol}:${listing.exchange}` : symbol });
    if (other) return other;
  }
  return saved;
}

async function loadSavedSpelling(store: ListingStore, listing: ListingArg): Promise<TickerRecord | null> {
  if (!listing.exchange) return store.loadTicker(listing.symbol);
  if (listing.sharedCode) {
    // 7203:TSE is the row saved on any venue TSE names.
    for (const exchange of exchangeCodeVenues(listing.sharedCode)) {
      const saved = await loadSavedListing(store, { symbol: listing.symbol, exchange, key: `${listing.symbol}:${exchange}` });
      if (saved) return saved;
    }
    return null;
  }
  for (const key of new Set([listing.key, publicTickerKey(listing.symbol, listing.exchange), listing.symbol])) {
    const ticker = await store.loadTicker(key);
    if (ticker && (key === listing.key || canonicalExchange(ticker.metadata.exchange) === listing.exchange)) return ticker;
  }
  return null;
}

/**
 * The listings a typed symbol may be saved as, most likely first. With a
 * vendor's suffix, its venue's listing (GARAN.IS as GARAN:BIST, 7203.T as
 * 7203:JPX), then the suffixed key as typed, for a row saved under it: a
 * broker's, or MKC.V, a US share class the suffix only looks like. A
 * one-letter suffix's venue is a guess that a row saved there confirms
 * (`loadSavedListingOf`). One listing for anything else.
 */
export function savedListingCandidates(raw: string, exchangeOption?: string | null, options: { ownExchangeWins?: boolean } = {}): ListingArg[] {
  const literal = parseListingArg(raw, exchangeOption, options);
  const venue = literal.exchange ? null : listingSuffixCandidate(literal.symbol);
  if (!venue) return [literal];
  return [{ symbol: venue.symbol, exchange: venue.exchange, key: `${venue.symbol}:${venue.exchange}`, ...literal.readAs ? { readAs: literal.readAs } : {} }, literal];
}

/**
 * The first of the listings that is saved, with its row; one `wanted` says is
 * meant (held in the list a command changes) before any other. Null when none is.
 */
export async function loadSavedListingOf(
  store: ListingStore,
  listings: readonly ListingArg[],
  wanted?: (ticker: TickerRecord) => boolean,
): Promise<{ listing: ListingArg; ticker: TickerRecord } | null> {
  const found: Array<{ listing: ListingArg; ticker: TickerRecord }> = [];
  const add = (listing: ListingArg, ticker: TickerRecord | null | undefined) => {
    if (ticker && !found.some((entry) => entry.ticker.metadata.ticker === ticker.metadata.ticker)) found.push({ listing, ticker });
  };
  for (const listing of listings) {
    if (found.some((entry) => entry.listing.key === listing.key)) continue;
    const ticker = await loadSavedListing(store, listing);
    // A bare symbol's US listing comes before a row abroad saved under its bare key (SHEL, saved from SHEL.L).
    if (ticker && !listing.exchange && savedAbroadForBareSymbol(listing.symbol, ticker)) {
      add(listing, savedUsListingOf(listing.symbol, await store.loadAllTickers()));
    }
    add(listing, ticker);
    // A suffixed key as typed may be saved with a venue (7203.T:JPX, GARAN.IS:XNYS): any row of that symbol.
    if (!ticker && !listing.exchange && tickerHasListingSuffix(listing.symbol)) {
      for (const row of await store.loadAllTickers()) {
        if (parsePublicTickerKey(row.metadata.ticker).symbol === listing.symbol) add(listing, row);
      }
    }
  }
  return (wanted && found.find((entry) => wanted(entry.ticker))) || found[0] || null;
}

/**
 * The saved row a command that changes a list names, and the listing it was
 * found as: one of `savedListingCandidates`, with no request when one is
 * saved (a broker's GARAN.IS while GARAN:BIST has no row), else the typed
 * listing as `requireListingArg` checks it, which fails the command when it
 * is no listing. The row is null when that listing has none.
 */
export async function requireSavedListing(
  raw: string,
  exchangeOption: string | null | undefined,
  ctx: Pick<CliCommandContext, "fail" | "initMarketData">,
  store: ListingStore,
  wanted?: (ticker: TickerRecord) => boolean,
): Promise<{ listing: ListingArg; ticker: TickerRecord | null }> {
  let candidates: ListingArg[] = [];
  try {
    candidates = savedListingCandidates(raw, exchangeOption);
  } catch {
    // Intentional ignore: requireListingArg below fails with what is wrong with the text.
  }
  const saved = await loadSavedListingOf(store, candidates, wanted);
  if (saved) return saved;
  const listing = await requireListingArg(raw, exchangeOption, ctx, { listingSuffix: true });
  return { listing, ticker: (await loadSavedListingOf(store, [listing], wanted))?.ticker ?? null };
}

/** A row saved under a vendor's suffixed key (RY.TO) for the listing it was read as: on that venue, or on none it names. */
async function loadSuffixedRow(store: ListingStore, key: string, exchange: string): Promise<TickerRecord | null> {
  const ticker = await store.loadTicker(key);
  const savedExchange = canonicalExchange(ticker?.metadata.exchange);
  return ticker && (!savedExchange || savedExchange === exchange) ? ticker : null;
}

export interface CliListing extends ListingArg {
  saved: TickerRecord | null;
  /** What was typed for it, as written (`Apple`), so a word no listing trades as can be read as a company's name. */
  typed?: string;
  /**
   * What data requests take: a named listing goes by its key (SAN:EPA), never
   * the bare symbol's cache; a bare symbol goes on its saved venue, as the
   * command bar opens it.
   */
  request: { symbol: string; exchange: string };
  /**
   * A code typed bare that the resolver read on a venue, so that everything
   * reading it by key gets the listing it names: SOL as SOL:ASX, past its own
   * quote's NYSE line that stopped (`readPastStoppedListing`), or SAN as
   * SAN:NYSE, Banco Santander's US line, past Sanofi's Euronext Paris row the
   * profile saved under the bare key. Its venue was not typed, so its commands
   * name the choice as for any bare code.
   */
  bareRead?: true;
}

/**
 * `XYZ:BRENTOIL`, which reads as a symbol on an exchange no venue has, as Hyperliquid's name for a market on one
 * of its builder dexes (`xyz:BRENTOIL`, its listing XYZ-BRENTOIL:HYPERLIQUID), when that market exists. Asked only
 * after the exchange was not found, so a mistyped exchange still says so.
 */
async function builderDexMarket(listing: ListingArg, deps: ListingDeps): Promise<ListingArg | null> {
  if (!/^[A-Z][A-Z0-9]{0,11}$/.test(listing.symbol) || !/^[A-Z0-9]{1,32}$/.test(listing.exchange)) return null;
  const market = perpetualListingOfMarket(`hyperliquid:${listing.symbol.toLowerCase()}:${listing.exchange}`);
  if (!market) return null;
  const found = await deps.dataProvider.search(market.key).catch(logFailure("cli.listing-arg", "Search market listing failed", []));
  return found.some((result) => result.symbol.toUpperCase() === market.key)
    ? { symbol: market.symbol, exchange: market.exchange, key: market.key }
    : null;
}

/** A symbol written with a venue's suffix, as data vendors write a listing abroad: RY.TO, 7203.T, VOD.L, 0700.HK. */
const VENUE_SUFFIX = /^([A-Z0-9][A-Z0-9&-]*)\.([A-Z]{1,3})$/;

/**
 * RY.TO, 7203.T, VOD.L: a listing abroad written with a data vendor's venue
 * suffix, read as the listing its own quote names (RY:TSX, 7203:JPX,
 * VOD:LSE), the way `quote` names it, so data that is read by venue (a
 * company's SEC filings, data that covers US listings only) finds the same
 * listing the quote is for. A US share class (BRK.B, quoted on NYSE), a
 * suffix no quote answers and a named venue stay as typed.
 */
async function readVenueSuffix(listing: ListingArg, deps: Pick<ListingDeps, "dataProvider">): Promise<ListingArg | null> {
  const match = listing.exchange ? null : VENUE_SUFFIX.exec(listing.symbol);
  if (!match) return null;
  let quote: Quote | null;
  try {
    quote = await deps.dataProvider.getQuote(listing.symbol, "");
  } catch (error) {
    // The command's own request then says what is wrong with the symbol.
    if (!isNoProviderError(error)) logFailure("cli.listing-arg", "Quote venue suffix failed")(error);
    return null;
  }
  const venue = canonicalExchange(quote?.listingExchangeName || quote?.exchangeName);
  const key = `${match[1]}:${venue}`;
  if (!venue || !isKnownExchangeCode(venue) || !listingAbroadVenue(key)) return null;
  return { symbol: match[1]!, exchange: venue, key, readAs: `Read ${listing.symbol} as ${key}.` };
}

/** One to three digits: a Hong Kong code written without its leading zeros (700, 5, 388). */
const SHORT_HONG_KONG_CODE = /^\d{1,3}$/;

/**
 * A Hong Kong code written without its leading zeros as its HKEX listing,
 * "Read 700 as 0700:HKEX.", where search marks that listing with the code as
 * typed (`searchAliases`) as it does for 700 and 5. A row saved under the
 * code keeps it. Null for any other symbol, and when search marks no HKEX
 * listing with it, cannot search or is too busy to say.
 */
async function readHongKongShortCode(listing: ListingArg, deps: ListingDeps): Promise<ListingArg | null> {
  if (listing.exchange || !SHORT_HONG_KONG_CODE.test(listing.symbol)) return null;
  const symbol = hongKongWorkingCode(listing.symbol);
  if (!symbol || await deps.store.loadTicker(listing.symbol)) return null;
  const marked = await serviceMarkedListing(deps.dataProvider, listing.symbol, symbol);
  if (marked?.exchange !== "HKEX") return null;
  const key = `${symbol}:HKEX`;
  const readAs = [listing.readAs, `Read ${listing.symbol} as ${key}.`].filter(Boolean).join(" ");
  return { symbol, exchange: "HKEX", key, readAs };
}

/** 7203.T as 7203:JPX when a row of 7203 on JPX is saved: a suffix `readListingSuffix` leaves to be confirmed. Null otherwise. */
async function savedSuffixVenue(listing: ListingArg, store: ListingStore): Promise<ListingArg | null> {
  const venue = listing.exchange ? null : listingSuffixCandidate(listing.symbol);
  if (!venue) return null;
  const candidate = { symbol: venue.symbol, exchange: venue.exchange, key: `${venue.symbol}:${venue.exchange}` };
  if (!await loadSavedListing(store, candidate)) return null;
  return listing.readAs ? { ...candidate, readAs: listing.readAs } : candidate;
}

/** GARAN.IS as GARAN:BIST: a vendor's venue suffix read as the venue it names (`listingSuffixVenue`), with no request. */
function readListingSuffix(listing: ListingArg): ListingArg | null {
  const venue = listing.exchange ? null : listingSuffixVenue(listing.symbol);
  return venue ? { symbol: venue.symbol, exchange: venue.exchange, key: `${venue.symbol}:${venue.exchange}` } : null;
}

export function snapshotListingKey(listing: { symbol: string; exchange?: string }): { symbol: string; exchange: string } | null {
  const parsed = parsePublicTickerKey(listing.symbol);
  const reported = canonicalExchange(listing.exchange);
  if (!parsed.symbol || (parsed.exchange && reported && parsed.exchange !== reported)) return null;
  const venue = parsed.exchange || reported;
  const suffix = listingSuffixVenue(parsed.symbol, venue);
  const confirmed = suffix && (!venue || suffix.exchange === venue) ? suffix : null;
  const exchange = confirmed?.exchange ?? venue;
  const symbol = confirmed?.symbol ?? parsed.symbol;
  return { symbol: hongKongWorkingCode(symbol, exchange) ?? symbol, exchange };
}

export async function resolveCliListing(
  raw: string,
  exchangeOption: string | null | undefined,
  deps: ListingDeps,
  options: {
    ownExchangeWins?: boolean;
    /** Resolve only the requested security for a current holdings import, not a name or successor. */
    currentSnapshot?: boolean;
    /**
     * Read a venue suffix (RY.TO) as the listing its quote names (RY:TSX).
     * Only pane functions ask for it (`applyListingArgument`, which `fn` and
     * `shot` run through), as their data is read by venue.
     */
    venueSuffix?: boolean;
    /** Read a venue suffix as the venue it names, with no request (`parseListingArg`). */
    listingSuffix?: boolean;
    /**
     * Read a word no source quotes as the company it names (`readBareCompanyName`). On by default;
     * `quote` reads names after its own quote request, and turns it off.
     */
    companyWord?: boolean;
    /**
     * The command a word read as a company's name would have run, which a word naming a currency is pointed back
     * at with its pair (`history yen`: `gloom history USDJPY=X`). `quote` when not given.
     */
    command?: string;
    /**
     * Read a bare symbol no source quotes on the listing `quote` reads it on (`readBareListingAbroad`): O8A
     * is O8A:FWB2. On by default; `quote` reads it after its own quote request, and turns it off, as does a
     * lookup that searches for the listing itself (`resolveCliTicker`).
     */
    listingAbroad?: boolean;
    /** Keep the venue of a bare listing already quoted or saved abroad for venue-specific coverage checks. */
    qualifyBareAbroad?: boolean;
  } = {},
): Promise<CliListing> {
  // "JPM US Equity" is Bloomberg's code for JPM; "Putnam US Equity", whose root is no US ticker, is a name.
  const typed = stripStrayEdges(raw).text || raw;
  // FRED:T10Y2Y is the series the catalog prints, never the symbol FRED on a venue called T10Y2Y.
  const fred = exchangeOption?.trim() ? null : fredSeriesArgument(typed);
  if (fred) {
    const { message, details } = fredSeriesNotListing(fred);
    throw new ListingArgError(message, details);
  }
  // "iron ore" has no live price: it says so and where the monthly one is, never Kumba Iron Ore's stock.
  const unquoted = exchangeOption?.trim() ? null : unquotedGapMessage(typed);
  if (unquoted) throw new ListingArgError(unquoted);
  // "GTJPY10Y Govt" and "VXJ Index" are Bloomberg codes no symbol here is read from: refused with what has them,
  // never searched for as a name (MOVE Index found another venue's product named after the index).
  const unreadCode = exchangeOption?.trim() ? null : unreadBloombergCode(typed);
  if (unreadCode) throw new ListingArgError(unreadBloombergCodeMessage(unreadCode));
  // A name typed in Japanese (ドル円, トヨタ自動車) is the listing it names, which is named in Latin letters; one several
  // companies' names start with (トヨタ) asks which. A name in kanji alone is the service's to read first, below.
  const japanese = exchangeOption?.trim() || options.currentSnapshot ? null : await readJapaneseName(typed);
  if (japanese) return await japaneseNameListing(typed, japanese, deps, options);
  // A listing that moved to a new symbol (ELET3, "eletrobras") is the one it trades as now, saying so.
  const renamed = exchangeOption?.trim() ? null : renamedListingFor(typed);
  if (renamed && !options.currentSnapshot) {
    const now = await resolveCliListing(renamedListingSymbol(renamed), null, deps, options);
    return { ...now, readAs: [renamedListingReadAs(typed, renamed), now.readAs].filter(Boolean).join(" "), readFromName: true };
  }
  // "crude oil" is the benchmark future search ranks first (CL=F, Brent beside it), never a fund named for it.
  const commodity = exchangeOption?.trim() || options.currentSnapshot ? null : commodityNameFuture(typed);
  if (commodity) {
    const future = await resolveCliListing(commodity.contract.symbol, null, deps, options);
    return { ...future, readAs: [commodityFutureReadAs(typed, commodity), future.readAs].filter(Boolean).join(" "), readFromName: true };
  }
  // "BRK B" is Berkshire's class B with a space for its mark, never a fund whose name carries "BRK/B".
  const shareClass = exchangeOption?.trim() ? null : await readShareClassCode(typed, deps);
  if (shareClass) {
    const line = await resolveCliListing(shareClass.key, null, deps, options);
    return { ...line, readAs: shareClass.readAs, readFromName: true, typed: typed.trim() };
  }
  const read = await readTerminalCodeArg(deps.dataProvider, typed);
  // A company's name, an entry of a comma list (`WHR, Whirlpool Corporation`), is the listing search names for it.
  // A name before a legal form ("SAP SE", "SIEMENS AG") is looked up first: SE is also SIX Swiss's market code.
  const legalForm = !!read && endsInLegalForm(typed);
  const asName = !options.currentSnapshot && (!read || legalForm) ? await companyNameListingArg(raw, deps) : null;
  // Read both ways as two companies ("ZURN SE": Zurich Insurance on SIX, Zurn Elkay by name), the code's listing wins.
  const codeWins = legalForm && asName ? await codeOverCompanyName(read!, asName.found, deps) : null;
  const named = codeWins ? null : asName?.listing ?? null;
  const terminal = named ? null : read;
  // "AAPL GP" is written as a code, with a market code no venue answers to and no company's name: one entry, never AAPL and GP.
  if (!terminal && !named) await refuseUnknownMarketCode(typed, deps);
  // `BP.` is London's code for BP: its London line where London lists it, and `GE.` a US ticker with a stray dot.
  const dotted = terminal || named || exchangeOption?.trim() ? null : readLondonDottedSymbol(typed);
  let parsed = named ?? (dotted ? await londonDottedListing(dotted, deps) : parseListingArg(raw, exchangeOption, { ...options, terminalCode: terminal }));
  if (options.currentSnapshot) {
    if (parsed.exchange) {
      const own = snapshotListingKey(parsed);
      if (own && own.symbol !== parsed.symbol) parsed = { ...parsed, symbol: own.symbol, key: `${own.symbol}:${own.exchange}` };
    }
    const successor = renamed ?? renamedListingFor(parsed.key);
    if (successor) throw new ListingArgError(`No exact current listing for "${typed}".`,
      `${renamedListingHint(successor)} Reconcile the holding with your broker before importing the current symbol.`);
  }
  if (codeWins) parsed = { ...parsed, readAs: codeWins };
  if (!parsed.symbol) throw new ListingArgError("Ticker symbol is required.");
  // A bare code's own quote is asked once, however many of the readings below ask whether anything trades as it.
  const ownQuote = bareQuoteOnce(deps);
  // $VIX is Schwab's code for ^VIX, unless a security trades as VIX: $AAPL is a cashtag.
  const index = named || parsed.exchange ? null : await readDollarIndexCode(raw, deps, ownQuote);
  if (index) parsed = index;
  // Ordinary lookup reads NDX as the Nasdaq-100 when no security trades as NDX.
  const rooted = options.currentSnapshot || named || index || terminal || parsed.exchange ? null : await readBareIndexRoot(parsed, typed, deps, ownQuote);
  if (rooted) parsed = rooted;
  // USD-NGN and USDNGN are the pair USDNGN=X unless a security is listed under those letters.
  const pair = parsed.exchange ? null : await readAmbiguousCurrencyPair(parsed.symbol, deps);
  if (pair) parsed = { symbol: pair, exchange: "", key: pair };
  // 700 is how Hong Kong writes Tencent's 0700, and search reads it so.
  const hongKong = pair || named || index ? null : await readHongKongShortCode(parsed, deps);
  if (hongKong) parsed = hongKong;
  // A word no source quotes that names a company (`Naspers`) is its listing, for every command, as `quote` reads it.
  const askCompany = !(options.currentSnapshot || options.companyWord === false || pair || named || index || rooted || hongKong || terminal || dotted);
  // One that names a currency (`yen`) is that currency, never a company named after it (Yen Sun Technology): a ticker
  // first (`real` is The RealReal), then the currency, and only then a company's name.
  const currency = askCompany ? await bareCurrencyWord(parsed, typed, deps, ownQuote, options.command ?? "quote") : null;
  if (currency) throw new ListingArgError(currency.message, currency.details);
  const company = askCompany ? await readBareCompanyName(parsed, typed, deps, ownQuote) : null;
  if (company) parsed = company;
  // A name in kanji alone the service names no company for (中電工; 中電 is CLP in Hong Kong) is a Tokyo company's
  // whole name, when it is one.
  const tokyo = askCompany && !company && !exchangeOption?.trim() && isKanjiOnlyName(typed) ? await readExactJapaneseName(typed) : null;
  if (tokyo) return await japaneseNameListing(typed, tokyo, deps, options);
  // A one-letter suffix (7203.T) is read as its venue only when a row saved there says so; the listing's quote may later.
  const hkex = !parsed.exchange && /^(\d{1,5})\.HK$/.exec(parsed.symbol);
  const hkCode = hkex ? hongKongWorkingCode(hkex[1]!) : null;
  const hkKey = hkCode ? `${hkCode}:HKEX` : null;
  const hkListing = hkCode && hkKey ? { symbol: hkCode, exchange: "HKEX", key: hkKey, readAs: `Read ${parsed.symbol} as ${hkKey}.` } : null;
  const venueRow = hkListing ?? (options.listingSuffix && !pair && !named ? await savedSuffixVenue(parsed, deps.store) : null);
  if (venueRow) parsed = venueRow;
  const suffixed = pair || named || venueRow || !options.venueSuffix ? null : await readVenueSuffix(parsed, deps);
  // The row may be saved under the suffixed key itself: a link or a layout's key is kept as it came.
  const typedKey = suffixed ? parsed.symbol : null;
  if (suffixed) {
    const readAs = [parsed.readAs, suffixed.readAs].filter(Boolean).join(" ");
    parsed = { ...suffixed, ...readAs ? { readAs } : {} };
  }
  try {
    // A code's venue is one the app reads; where search alone knows it (`BBCA IJ`) or the codes differ (`DBS SP`), search says what trades there.
    if (terminal?.market && parsed.exchange === terminal.exchange) await checkTerminalCodeVenue(parsed, terminal.market, deps);
    else parsed = await checkListingExchange(parsed, deps);
  } catch (error) {
    const market = error instanceof ListingArgError ? await builderDexMarket(parsed, deps) : null;
    if (!market) throw error;
    parsed = market;
  }
  let listing = await settleSharedCode(parsed, deps);
  const found = await loadSavedListing(deps.store, listing) ?? (typedKey ? await loadSuffixedRow(deps.store, typedKey, listing.exchange) : null);
  // A bare symbol is its US listing when it has one that trades, whatever row abroad holds the bare key (SHEL saved
  // from SHEL.L). It is read on that line's venue, so a report that reads the store by key never draws the row abroad.
  const bareRow = listing.exchange ? null : await savedRowOfBareSymbol(listing.symbol, found, deps);
  const usLine = bareRow?.usExchange;
  if (usLine) listing = { ...listing, exchange: usLine, key: `${listing.symbol}:${usLine}` };
  const saved = bareRow ? bareRow.row : found;
  // A code nothing could read stays the venue it is saved on.
  const savedExchange = canonicalExchange(saved?.metadata.exchange);
  if (listing.sharedCode && savedExchange) listing = { symbol: listing.symbol, exchange: savedExchange, key: `${listing.symbol}:${savedExchange}` };
  const resolved: CliListing = {
    ...listing,
    saved,
    typed: typed.trim(),
    request: listing.exchange
      ? { symbol: listing.key, exchange: listing.exchange }
      : { symbol: listing.symbol, exchange: saved?.metadata.exchange ?? "" },
    ...usLine ? { bareRead: true as const } : {},
  };
  // A bare code no source quotes (O8A, listed in Frankfurt alone) is the listing `quote` reads it on, for every command.
  const readElse = pair || named || index || rooted || company || hongKong || terminal || dotted || suffixed || venueRow;
  const bare = !(options.currentSnapshot || options.listingAbroad === false || readElse || listing.exchange || saved);
  const abroad = bare ? await readBareListingAbroad(resolved, deps, ownQuote) : null;
  // One whose own quote stopped trading (SOL's Emeren Group) is the company's line that still trades under it.
  const live = bare && !abroad && mayReadPastStopped(resolved, deps) ? await readPastStoppedListing(resolved, (await ownQuote(resolved.symbol)).quote, deps) : null;
  if (options.qualifyBareAbroad && !abroad && !live && !listing.exchange && !readElse) {
    const quote = bare && mayReadPastStopped(resolved, deps) ? (await ownQuote(resolved.symbol)).quote : null;
    const exchange = canonicalExchange(savedExchange || quote?.listingExchangeName || quote?.exchangeName);
    if (listingAbroadVenue(listing.symbol, exchange)) {
      const key = `${listing.symbol}:${exchange}`;
      return { ...resolved, key, exchange, request: { symbol: key, exchange } };
    }
  }
  return abroad ?? live ?? resolved;
}

/**
 * A bare code whose own quote is a listing that stopped trading, read on the
 * company's home line that still trades under it, as the command bar leads
 * with it and `resolveTickerSearch` reads it: SOL, whose NYSE line (Emeren
 * Group) last traded on 12 Dec 2025, is SOL:ASX (Washington H. Soul
 * Pattinson), saying so. Null for a code whose quote trades, one with no such
 * line (HFC, which became DINO, stays its old listing for its successor's
 * note), and when search cannot say.
 */
export async function readPastStoppedListing(
  listing: CliListing,
  /** The bare code's own quote, already asked for. */
  quote: Pick<Quote, "name" | "listingExchangeName" | "exchangeName" | "delisting"> | null | undefined,
  deps: ListingDeps,
): Promise<CliListing | null> {
  if (!mayReadPastStopped(listing, deps)) return null;
  const ended = quote?.delisting;
  if (!quote || !ended) return null;
  const stopped = canonicalExchange(quote.listingExchangeName || quote.exchangeName);
  const exchange = await bareListingExchange(listing.symbol, deps)
    .catch(logFailure("cli.listing-arg", "Read the line a stopped listing gives way to failed", ""));
  if (!exchange || exchange === stopped) return null;
  const key = `${listing.symbol}:${exchange}`;
  const read: ListingArg = { symbol: listing.symbol, exchange, key };
  // "Emeren Group Ltd American Depositary Shares, each representing 10 shares" is Emeren Group's line.
  const company = quote.name?.replace(/\s+(?:American\s+)?Depositary\b.*$/i, "").trim() ?? "";
  const name = company ? shortCompanyName(company) : "";
  const was = `${stopped ? `${listing.symbol}:${stopped}` : listing.symbol}${name ? ` (${name})` : ""}`;
  return {
    ...read,
    saved: await loadSavedListing(deps.store, read),
    typed: listing.typed,
    request: { symbol: key, exchange },
    readAs: [listing.readAs, `${was}: ${delistingLabel(ended)}, so ${listing.symbol} is read as ${key}.`].filter(Boolean).join(" "),
    bareRead: true,
  };
}

/** Whether a listing is a bare code, none saved, the shipped listings do not know as a US stock: only such a code is read past a stopped line. */
function mayReadPastStopped(listing: Pick<CliListing, "symbol" | "exchange" | "saved">, deps: Pick<ListingDeps, "dataProvider">): boolean {
  return !listing.exchange && !listing.saved && BARE_LISTING_CODE.test(listing.symbol) && !deps.dataProvider.knownUsStock?.(listing.symbol);
}

/** A listing's code typed bare: letters and digits alone (O8A, 2222, SXR8), with no venue, suffix, pair or index mark. */
const BARE_LISTING_CODE = /^[A-Z0-9]{1,10}$/;

/**
 * A bare code no source quotes, read on the listing `quote` reads it on, so
 * every command asks that listing for its data and names it: O8A, which
 * Pelican Aqua lists in Frankfurt alone, is O8A:FWB2, saying "O8A -> FWB2",
 * where the data service answers "Not a ticker" for the bare code. As in
 * `quote`, a word the service marks as a company's name is that company
 * first (`serviceNamedCompany`). Null, so the symbol stays as typed, for a
 * code with a quote of its own, whatever venue the service reads it on (AAPL;
 * SXR8, which it reads on Xetra), for one the shipped listings know as a US
 * stock, which costs no request, for a code several companies list (2222),
 * which a command asks about once its own request fails, and when the quote
 * or the search cannot answer.
 */
async function readBareListingAbroad(listing: CliListing, deps: ListingDeps, ownQuote: BareQuote): Promise<CliListing | null> {
  if (!BARE_LISTING_CODE.test(listing.symbol) || deps.dataProvider.knownUsStock?.(listing.symbol)) return null;
  const own = await ownQuote(listing.symbol);
  // Only a source's answer that nothing lists the code: one that failed (a timeout, a refusal) says nothing of it.
  if (own.quote || !isNoSourceAnswer(own.error)) return null;
  try {
    const named = listing.typed ? await serviceNamedCompany(listing.typed, deps) : null;
    if (named) return { ...await resolveNamedListing(named, deps), typed: listing.typed };
    const other = await quoteBareListing(listing, deps, { command: "quote", noun: "a quote" });
    if (other?.kind !== "quoted") return null;
    return { ...other.listing, typed: listing.typed, readAs: [listing.readAs, other.note].filter(Boolean).join(" ") };
  } catch (error) {
    return logFailure("cli.listing-arg", "Read a bare code on its listing abroad failed", null)(error);
  }
}

/**
 * How a symbol and a market code read when the words are also a company's name
 * before its legal form, SE being both SIX Swiss's code and a European
 * company's form: "ZURN SE" is Zurich Insurance on SIX as a code and Zurn
 * Elkay Water Solutions as a name, "NOVN SE" Novartis and Novan, "SAP SE" SAP
 * either way. Two companies: the code names one listing on one venue, as a
 * desk typing a terminal's codes means it, so it wins, and the note names the
 * company the words would be ("Read "ZURN SE" as ZURN:SWX (Zurich Insurance
 * Group AG), not ZWS:NYSE (Zurn Elkay ...)"). One company, by the service's
 * company ids or by name: null, so the name reads the company's home listing
 * (SAP on Xetra, not its SIX line). Null too when the code's venue lists
 * nothing under the symbol.
 */
async function codeOverCompanyName(code: TerminalListingCode, found: CompanyNameListing, deps: ListingDeps): Promise<string | null> {
  if (!code.exchange) return null;
  const venues = await listingVenues(code.symbol, deps).catch(logFailure("cli.listing-arg", "Read a market code's listing failed", [] as ListingVenue[]));
  const line = venues.find((venue) => venue.exchange === code.exchange && venue.name.trim());
  if (!line) return null;
  const company = found.meant ?? found;
  const companyLine = company.symbol.toUpperCase() === code.symbol.toUpperCase()
    ? venues.find((venue) => venue.exchange === company.exchange) : undefined;
  const ids = [line.companyId, companyLine?.companyId];
  if (ids[0] && ids[1] ? ids[0] === ids[1] : sameCompany(line.name, company.name)) return null;
  const key = company.exchange ? `${company.symbol}:${company.exchange}` : company.symbol;
  return `${terminalCodeReadAs(code).replace(/\.$/, "")} (${line.name.trim()}), not ${key} (${company.name.trim()}).`;
}

/** A US share class typed with a space for its mark: `BRK B`, `brk b`. */
const SPACED_SHARE_CLASS = /^([A-Za-z]{1,5})\s+([A-Za-z])$/;
/** A US share class typed with no mark at all, in capitals: `BRKB`, `BFB`. */
const JOINED_SHARE_CLASS = /^([A-Z]{2,5})([A-Z])$/;
/** Lines of the joined code abroad a read names. */
const SHARE_CLASS_OTHER_LINES = 3;

/**
 * A US share class typed without its mark, read as that class's listing:
 * `BRK B` and `BRKB` are BRK.B, the row saved for it first, then the US line
 * search lists for it (a listing exchange before IEX), as `search` ranks it.
 * The answer says so and names the joined code's lines abroad ("Read "BRKB"
 * as BRK.B (Berkshire Hathaway Inc.); also BRKB:BMV, BRKB:WSE."). The
 * spaced form reads so wherever the class trades. The joined form is a code
 * of its own first: one saved under it, one a US venue lists, or one abroad
 * of another company (HEIA is Heineken, not HEI.A) stays as typed, and
 * without `unsaved` only a saved class reads it, so a plain ticker costs no
 * search. Null for anything else, and when no US line of the class is found.
 */
export async function readShareClassCode(
  typed: string,
  deps: ListingDeps,
  { unsaved = false }: { unsaved?: boolean } = {},
): Promise<ListingArg | null> {
  const words = typed.trim();
  const spaced = SPACED_SHARE_CLASS.exec(words);
  const joined = spaced ? null : JOINED_SHARE_CLASS.exec(words);
  const parts = spaced ?? joined;
  if (!parts) return null;
  const code = `${parts[1]}${parts[2]}`.toUpperCase();
  const dotted = `${parts[1]}.${parts[2]}`.toUpperCase();
  const quiet = <T,>(fallback: T) => logFailure("cli.listing-arg", "Read a share class failed", fallback);
  const saved = await loadSavedListing(deps.store, parseListingArg(dotted)).catch(quiet(null));
  if (joined && (!saved && !unsaved || await deps.store.loadTicker(code).catch(quiet(null)))) return null;
  const venues = await listingVenues(code, deps).catch(quiet([] as ListingVenue[]));
  // BRKB has no US line; a code that has one is a ticker of its own.
  if (joined && venues.some((venue) => isUsEquityExchange(venue.exchange))) return null;
  const savedExchange = saved ? canonicalExchange(saved.metadata.exchange) : "";
  const savedLine = saved ? { symbol: saved.metadata.ticker, exchange: savedExchange, name: saved.metadata.name } : null;
  // A class row saved with no exchange (an import, an older profile) is still the class: search names its US
  // line, and with search out of reach the row itself is read. Never the name search, which finds funds on it.
  const searched = savedLine && isUsEquityExchange(savedExchange) ? null : await usShareClassLine(dotted, deps).catch(quiet(null));
  const line = savedLine && isUsEquityExchange(savedExchange)
    ? savedLine
    : searched ? { ...searched, name: searched.name || savedLine?.name || "" } : savedLine && !savedExchange ? savedLine : null;
  if (!line || (line.exchange ? !isUsEquityExchange(line.exchange) : line !== savedLine)) return null;
  const abroad = venues.filter((venue) => !isUsEquityExchange(venue.exchange));
  if (joined && abroad.some((venue) => venue.name && line.name && !sameCompany(venue.name, line.name))) return null;
  const shown = abroad.slice(0, SHARE_CLASS_OTHER_LINES).map((venue) => `${venue.symbol ?? code}:${venue.exchange}`);
  const also = shown.length ? `; also ${shown.join(", ")}${abroad.length > shown.length ? ` and ${abroad.length - shown.length} more` : ""}` : "";
  // A US listing is read bare, as BRK.B is; another US venue keeps its name.
  const key = !line.exchange || isUsListingExchange(line.exchange) ? line.symbol : `${line.symbol}:${line.exchange}`;
  return { ...parseListingArg(key), readAs: `Read "${words}" as ${line.symbol} (${line.name || "share class"})${also}.`, readFromName: true };
}

/** The US line search lists for a share class (BRK.B on NYSE before IEX), null when it lists none. */
async function usShareClassLine(dotted: string, deps: ListingDeps): Promise<{ symbol: string; exchange: string; name: string } | null> {
  const spellings = new Set(usShareClassSpellings(dotted) ?? [dotted]);
  const venues = (await listingVenues(dotted, deps)).filter((venue) => isUsEquityExchange(venue.exchange)
    && (!venue.symbol || spellings.has(venue.symbol)));
  const venue = venues.find((entry) => isUsListingExchange(entry.exchange)) ?? venues[0];
  return venue ? { symbol: dotted, exchange: venue.exchange, name: venue.name } : null;
}

/**
 * A two-letter symbol written with London's trailing dot (`BP.`, `RR.`) as its
 * London line, said as "Read BP. as BP:LSE.", where search lists it on LSE or
 * its quote there says it trades. Elsewhere the dot was a slip after the
 * ticker, dropped as a stray edge is (`GE.` is GE).
 */
async function londonDottedListing(dotted: NearMissListing, deps: ListingDeps): Promise<ListingArg> {
  const london = { symbol: dotted.symbol, exchange: "LSE" };
  const venues = await listingVenues(dotted.symbol, deps).catch(logFailure("cli.listing-arg", "Read listing venues failed", []));
  const listed = venues.some((venue) => venue.exchange === london.exchange) || await quotedOnVenue(london, deps);
  if (!listed) return parseListingArg(dotted.symbol);
  const key = `${london.symbol}:${london.exchange}`;
  return { ...parseListingArg(key), readAs: `Read ${dotted.typed} as ${key}.` };
}

/**
 * Fails a line written as a Bloomberg code whose market code no venue answers
 * to (`AAPL GP`), suggesting the code of the symbol's own listing (`AAPL
 * US`), where else it trades, and, when the words could be two symbols, how
 * to write them as two. A real market no source quotes (`SM PM`) says so.
 * Run once no company's name was found in the words. Returns for anything else.
 */
async function refuseUnknownMarketCode(typed: string, deps: ListingDeps): Promise<void> {
  const unknown = unknownBloombergMarket(typed);
  if (!unknown) return;
  const twoSymbols = unknown.keyed ? null : `For two symbols, separate them with a comma: ${unknown.symbol}, ${unknown.market}.`;
  // A real market no source quotes (PM): the symbol's listings elsewhere are as likely another company's (SM US is SM Energy).
  if (unknown.unquoted) throw new ListingArgError(`${unknown.market} is the ${unknown.unquoted}, which has no quotes here.`, twoSymbols ?? undefined);
  const venues = await listingVenues(unknown.symbol, deps).catch(logFailure("cli.listing-arg", "Read listing venues failed", []));
  const codes = [...new Set(venues.flatMap((venue) => bloombergCodeOf(unknown.symbol, venue.exchange) ?? []))];
  const also = codes.slice(1, 1 + MAX_OTHER_LISTINGS);
  const details = [also.length > 0 ? `${unknown.symbol} also trades as ${also.join(", ")}.` : null, twoSymbols].filter(Boolean).join("\n");
  throw new ListingArgError(`${unknown.market} is not a market code; did you mean ${codes[0] ?? unknown.symbol}?`, details || undefined);
}

/**
 * A code's venue where the exchange table has no entry for it (`BBCA IJ` is
 * JAKARTA) or Bloomberg's ticker is not the venue's code (`MAY MK`, Bursa's
 * 1155): "MAY does not trade on BURSAMY", with where it does and what to
 * type instead, rather than an unknown exchange. Returns for a venue the table
 * knows, which the listing's own request checks, and when search lists the
 * symbol there or cannot say.
 */
async function checkTerminalCodeVenue(listing: ListingArg, market: string, deps: ListingDeps): Promise<void> {
  const hint = bloombergMarketHint(market);
  if (!hint && !isSearchOnlyVenue(listing.exchange)) return;
  // Only what search answers refuses the code: a busy or unreachable search leaves the listing's own request to speak.
  const venues = await listingVenues(listing.symbol, deps, { failTransient: true })
    .catch(logFailure("cli.listing-arg", "Read listing venues failed", null));
  if (!venues) return;
  const there = venues.filter((venue) => venue.exchange === listing.exchange);
  const own = (venue: ListingVenue) => !venue.symbol || venue.symbol.toUpperCase() === listing.symbol.toUpperCase();
  if (there.some(own) || (there.length > 0 && !hint)) return;
  // Where the codes differ, Bloomberg's ticker can name the company search lists there under the venue's code
  // (ARAMCO AB is Saudi Aramco, 2222 on Tadawul): say which one to type.
  const listed = there.find((venue) => !own(venue));
  const line = !hint ? null : listed ? { symbol: listed.symbol!, name: listed.name.trim() } : await venueLineNamed(listing, deps);
  if (line) {
    throw new ListingArgError(`${listing.symbol} is not a ${listing.exchange} code; did you mean ${line.symbol} ${market}${line.name ? ` (${line.name})` : ""}?`, hint!);
  }
  // Search lists the symbol nowhere: the request's own answer says what it finds, as it did before codes were checked.
  if (venues.length === 0) return;
  throw new ListingArgError(await notTradedText(listing, venues, deps), hint ?? undefined);
}

/** The one line search lists on the listing's venue for its symbol read as a name (ARAMCO: 2222 on TADAWUL); null for none or several. */
async function venueLineNamed(listing: ListingArg, deps: ListingDeps): Promise<{ symbol: string; name: string } | null> {
  const found = await deps.dataProvider.search(listing.symbol).catch(logFailure("cli.listing-arg", "Search a code's company failed", []));
  const lines = found.filter((result) => canonicalExchange(result.exchange || result.primaryExchange) === listing.exchange);
  const symbols = [...new Set(lines.map((result) => parsePublicTickerKey(result.symbol).symbol))];
  return symbols.length === 1 && symbols[0] !== listing.symbol.toUpperCase() ? { symbol: symbols[0]!, name: lines[0]!.name.trim() } : null;
}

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

/** A bare code's own quote (`getQuote(symbol, "")`), or the error it failed with. */
type BareQuote = (symbol: string) => Promise<{ quote: Quote | null; error?: unknown }>;

/** `BareQuote` asked once per code, for one resolution: every reading of the code that asks gets the same answer. */
function bareQuoteOnce(deps: Pick<ListingDeps, "dataProvider">): BareQuote {
  const asked = new Map<string, Promise<{ quote: Quote | null; error?: unknown }>>();
  return (symbol) => {
    let answer = asked.get(symbol);
    if (!answer) {
      answer = loadListingQuoteAnswer(deps.dataProvider, { request: { symbol, exchange: "" } });
      asked.set(symbol, answer);
    }
    return answer;
  };
}

/** Whether the sources answer that no security trades as `symbol`: no quote, or a no-provider miss. */
async function nothingTradesAs(symbol: string, ownQuote: BareQuote): Promise<boolean> {
  const { quote, error } = await ownQuote(symbol);
  if (error === undefined) return !quote;
  if (isNoProviderError(error)) return true;
  logFailure("cli.listing-arg", "Quote broker index root failed")(error);
  return false;
}

/**
 * A bare index root (NDX, VIX) no security trades as, read as its index: the
 * listing the service marks for the word (^NDX:NIM), else the ^ symbol, with
 * the line that says so ("Read "NDX" as ^NDX:NIM (NASDAQ-100)."). A source
 * can still serve old bars for the bare code (a stopped Frankfurt line's),
 * which no command means. A code a security trades as (MOVE, Corvex) or a
 * row saved under it stays as typed, as does one whose quote failed another
 * way (the network). Null for any other symbol.
 */
async function readBareIndexRoot(parsed: ListingArg, typed: string, deps: ListingDeps, ownQuote: BareQuote): Promise<ListingArg | null> {
  const root = indexRootFor(parsed.symbol);
  const word = typed.trim();
  if (!root || word.toUpperCase() !== parsed.symbol) return null;
  if (await deps.store.loadTicker(parsed.symbol).catch(logFailure("cli.listing-arg", "Read a saved index root failed", null))) return null;
  if (!await nothingTradesAs(parsed.symbol, ownQuote)) return null;
  const marked = await serviceMarkedListing(deps.dataProvider, word, root.symbol)
    .catch(logFailure("cli.listing-arg", "Read the listing an index root names failed", null));
  const key = marked?.exchange ? `${marked.symbol}:${marked.exchange}` : marked?.symbol ?? root.symbol;
  return { ...parseListingArg(key), readAs: `Read "${word}" as ${key} (${marked?.name || root.name}).`, readFromName: true };
}

/**
 * A company's name typed as one word where a symbol goes (`Naspers`,
 * `Leumi`), written as a name is (NAME_WRITTEN_WORD), once the sources say
 * nothing trades as it, read as `quote` reads it (`oneWordCompanyName`):
 * "Read "Naspers" as NPN:JSE (Naspers Limited).". A real ticker always wins
 * (MTN stays Vail Resorts), and so do a row saved under the word and a code
 * listed abroad under it. Null for anything else, and when search names no
 * company.
 */
async function readBareCompanyName(parsed: ListingArg, typed: string, deps: ListingDeps, ownQuote: BareQuote): Promise<ListingArg | null> {
  const word = typed.trim();
  if (parsed.exchange || !NAME_WRITTEN_WORD.test(word) || word.toUpperCase() !== parsed.symbol) return null;
  if (await deps.store.loadTicker(parsed.symbol).catch(logFailure("cli.listing-arg", "Read a saved word failed", null))) return null;
  const name = oneWordCompanyName(word, deps).catch(logFailure("cli.listing-arg", "Read a word as a company's name failed", null));
  if (!await nothingTradesAs(parsed.symbol, ownQuote)) return null;
  const named = await name;
  // A code listed abroad under the word (FP on TSXV and BVB) is a symbol, whose listings the command names: never a name.
  return named && named.symbol.toUpperCase() !== parsed.symbol ? named : null;
}

/**
 * The stop for a word written as a name that names one currency (`yen`,
 * `euro`), when nothing saved or quoted trades as it: its rate and its pair,
 * pointed at `command`. Null for a word a listing trades as (`real`), one
 * with an exchange, and one that names no currency or several (`franc`).
 */
async function bareCurrencyWord(parsed: ListingArg, typed: string, deps: ListingDeps, ownQuote: BareQuote, command: string) {
  const word = typed.trim();
  if (parsed.exchange || !NAME_WRITTEN_WORD.test(word) || word.toUpperCase() !== parsed.symbol) return null;
  const stop = currencyNameMiss(word, command);
  if (!stop) return null;
  if (await deps.store.loadTicker(parsed.symbol).catch(logFailure("cli.listing-arg", "Read a saved word failed", null))) return null;
  return await nothingTradesAs(parsed.symbol, ownQuote) ? stop : null;
}

/**
 * A word written as a name is, not as a ticker: letters, at least one small
 * (`Naspers`, `leumi`), no digit, dot or capitals alone (`UNISWAP`, `RY.TO`),
 * which a command reads as typed, at the cost of no extra quote.
 */
const NAME_WRITTEN_WORD = /^(?=.*\p{Ll})\p{L}[\p{L}&'’-]*$/u;

/**
 * Symbols at most whose venues a command looks up to name the company each
 * bare one went to, and whose words it checks as companies' names
 * (`companyWord`, a quote each): a desk's morning list of a dozen names (the
 * DAX names it covers) still says which company each one read. A longer
 * list is a batch of tickers.
 */
export const MAX_CHOICE_LOOKUPS = 12;

/** At most this many words typed apart are tried as one company's name (`joinCompanyNameWords`). */
const MAX_JOINED_NAME_WORDS = 4;

/**
 * At most this many runs of words around one word are searched as a name
 * (`joinedRun`), all at once: its two-word runs, then three, then one of four.
 */
const MAX_JOINED_NAME_LOOKUPS = 6;

/**
 * Words typed apart that name one company: when a word of the arguments is
 * read as a company's name (`wordAsName`: "Group" as UNH:NYSE), the run of
 * words around it is tried as one name first, longest first, and a company
 * whose name has every word of it is that run's listing ("Read "MTN Group"
 * as MTN:JSE (MTN Group Ltd.)."), in place of the words. A word that names
 * no company with its neighbours keeps its own reading. `entries` are the
 * arguments in the order typed, each with the listing it was read as, null
 * where none; the answer is in the same order, a joined run one entry.
 */
export async function joinCompanyNameWords<T extends { typed: string; listing: Pick<ListingArg, "wordAsName"> | null }>(
  entries: readonly T[],
  deps: Pick<ListingDeps, "dataProvider">,
): Promise<Array<T | { typed: string; joined: ListingArg; words: T[] }>> {
  // A word shaped as a ticker (BRK.B, 0700) is never part of a name.
  const word = (entry: T | undefined) => !!entry && ONE_WORD_NAME.test(entry.typed.trim()) && !tickerShapedWord(entry.typed.trim());
  const out: Array<T | { typed: string; joined: ListingArg; words: T[] }> = [];
  const tried = new Set<string>();
  let index = 0;
  while (index < entries.length) {
    const entry = entries[index]!;
    if (!entry.listing?.wordAsName) {
      out.push(entry);
      index += 1;
      continue;
    }
    let first = index;
    let last = index;
    // Words before it still stand as typed at the end of the answer; a run already joined is no word.
    while (first > 0 && index - first + 1 < MAX_JOINED_NAME_WORDS && word(entries[first - 1])
      && out[out.length - (index - first) - 1] === entries[first - 1]) first -= 1;
    while (last < entries.length - 1 && last - index + 1 < MAX_JOINED_NAME_WORDS && word(entries[last + 1])) last += 1;
    const joined = await joinedRun(entries.map((item) => item.typed.trim()), first, last, index, deps, tried);
    if (!joined) {
      out.push(entry);
      index += 1;
      continue;
    }
    // Words before the one read as a name that the run takes were pushed already: they are the run's now.
    out.splice(out.length - (index - joined.start), index - joined.start);
    const words = entries.slice(joined.start, joined.end);
    out.push({ typed: words.map((item) => item.typed.trim()).join(" "), joined: joined.listing, words });
    index = joined.end;
  }
  return out;
}

/** The listing a company's name was read as (`named`), resolved as its key is, still saying what it was read as. */
export async function resolveNamedListing(named: ListingArg, deps: ListingDeps): Promise<CliListing> {
  // The name chose the listing: its key is never read again on another one.
  const resolved = await resolveCliListing(named.key, null, deps, { listingAbroad: false });
  return {
    ...resolved, readAs: named.readAs, ...named.meant ? { meant: named.meant } : {},
    ...named.readFromName ? { readFromName: named.readFromName } : {}, ...named.venueFromSearch ? { venueFromSearch: named.venueFromSearch } : {},
  };
}

/**
 * The longest run of `words[first..last]` holding `at`, two words or more,
 * that names one company, the leftmost of the longest. The runs are searched
 * at once, the shortest first up to MAX_JOINED_NAME_LOOKUPS, and a run
 * searched for an earlier word (`tried`) is not searched again.
 */
async function joinedRun(
  words: readonly string[], first: number, last: number, at: number, deps: Pick<ListingDeps, "dataProvider">, tried: Set<string>,
): Promise<{ start: number; end: number; listing: ListingArg } | null> {
  const runs: Array<{ start: number; end: number; phrase: string }> = [];
  for (let size = 2; size <= Math.min(last - first + 1, MAX_JOINED_NAME_WORDS); size += 1) {
    for (let start = Math.max(first, at - size + 1); start <= Math.min(at, last - size + 1); start += 1) {
      const phrase = words.slice(start, start + size).join(" ");
      if (tried.has(phrase) || runs.length >= MAX_JOINED_NAME_LOOKUPS) continue;
      tried.add(phrase);
      runs.push({ start, end: start + size, phrase });
    }
  }
  const found = await Promise.all(runs.map(async (run) => {
    const company = await findCompanyName(run.phrase, deps).catch(busyAsMiss)
      .catch(logFailure("cli.listing-arg", "Read words as one company's name failed", null));
    return company && companyNameExtraWords(run.phrase, company.name) != null ? { ...run, company } : null;
  }));
  const best = found.filter((run) => run != null)
    .sort((left, right) => (right.end - right.start) - (left.end - left.start) || left.start - right.start)[0];
  return best ? { start: best.start, end: best.end, listing: companyListingArg(best.phrase, best.company) } : null;
}

/** `readBrokerIndexCode` for a `$ROOT` code only: the `ROOT.X` codes are read where the listing is parsed. */
function readDollarIndexCode(raw: string, deps: Pick<ListingDeps, "dataProvider">, ownQuote: BareQuote): Promise<ListingArg | null> {
  return brokerIndexCode(stripStrayEdges(raw).text || raw)?.bare ? readBrokerIndexCode(raw, deps, ownQuote) : Promise.resolve(null);
}

/** The listing a name typed in Japanese reads as, saying so; one that names several companies asks which, with how many. */
async function japaneseNameListing(
  typed: string,
  reading: JapaneseNameReading,
  deps: ListingDeps,
  options: Parameters<typeof resolveCliListing>[3],
): Promise<CliListing> {
  if (reading.total > 1) throw new ListingArgError(japaneseNameChoice(typed, reading));
  const listing = await resolveCliListing(reading.listings[0]!.key, null, deps, options);
  return { ...listing, readAs: japaneseNameReadAs(typed, reading), readFromName: true, typed: typed.trim() };
}

/**
 * The listing a company's name typed where a symbol goes stands for
 * (`findListingOfCompanyName`), saying which one it was read as; null for a
 * symbol, and for a name search finds no listing for, which then fails as a
 * symbol would.
 */
async function companyNameListingArg(raw: string, deps: ListingDeps): Promise<{ listing: ListingArg; found: CompanyNameListing } | null> {
  const typed = stripStrayEdges(raw).text || raw;
  const found = isCompanyNameInput(typed) ? await findCompanyName(typed, deps) : null;
  return found ? { listing: companyListingArg(typed, found), found } : null;
}

/** `Read "crude oil" as CL=F (WTI Crude Oil), the benchmark future; Brent is BZ=F.` */
function commodityFutureReadAs(typed: string, { contract, other }: NonNullable<ReturnType<typeof commodityNameFuture>>): string {
  const alternative = other ? `; ${other.name} is ${other.contract.symbol}` : "";
  return `Read "${typed.trim()}" as ${contract.symbol} (${contract.name}), the benchmark future${alternative}.`;
}

/** One word that can be a company's name: letters first, no venue, pair or index mark (`Apple`, `Petrobras`, `Coca-Cola`). */
const ONE_WORD_NAME = /^\p{L}[\p{L}\p{N}&'’.-]*$/u;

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

function findCompanyName(typed: string, deps: Pick<ListingDeps, "dataProvider">, options: { oneWord?: boolean } = {}): Promise<CompanyNameListing | null> {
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

function companyListingArg(typed: string, found: CompanyNameListing): ListingArg {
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
function busyAsMiss(error: unknown): null {
  if (!isProviderBusy(error)) throw error;
  // Intentional ignore: a busy search says nothing about the name, so no company is suggested.
  return null;
}

/** `resolveCliListing` for a command: a bad exchange fails the command with its message. */
export async function requireCliListing(
  raw: string,
  exchangeOption: string | null | undefined,
  deps: ListingDeps,
  ctx: Pick<CliCommandContext, "fail">,
  options: { ownExchangeWins?: boolean; venueSuffix?: boolean; companyWord?: boolean; listingAbroad?: boolean; command?: string; qualifyBareAbroad?: boolean } = {},
): Promise<CliListing> {
  try {
    return await resolveCliListing(raw, exchangeOption, deps, options);
  } catch (error) {
    if (error instanceof ListingArgError) ctx.fail(error.message, error.details);
    throw error;
  }
}

/**
 * The listing for commands that store things by symbol (notes, alerts). The
 * data sources are only opened to check an exchange the app does not know.
 */
export async function requireListingArg(
  raw: string,
  exchangeOption: string | null | undefined,
  ctx: Pick<CliCommandContext, "fail" | "initMarketData">,
  options: { listingSuffix?: boolean } = {},
): Promise<ListingArg> {
  try {
    const listing = parseListingArg(raw, exchangeOption, options);
    if (listing.symbol.endsWith(":") || (listing.exchange && !isKnownExchangeCode(listing.exchange)) || listing.sharedCode) {
      return await withMarketData(ctx, async (market) => settleSharedCode(await checkListingExchange(listing, market), market));
    }
    return listing;
  } catch (error) {
    if (error instanceof ListingArgError) ctx.fail(error.message, error.details);
    throw error;
  }
}

export interface ListingIdentity {
  symbol: string;
  /** Canonical code of the venue the data is for. */
  exchange: string;
  /** The listing's company, from its own quote. */
  name: string | null;
}

export function listingIdentity(
  listing: Pick<CliListing, "symbol" | "exchange" | "saved">,
  quote?: Pick<Quote, "name" | "listingExchangeName" | "exchangeName"> & Partial<Pick<Quote, "symbol">> | null,
): ListingIdentity {
  const quoteExchange = canonicalExchange(quote?.listingExchangeName || quote?.exchangeName);
  const exchange = listing.exchange || quoteExchange || canonicalExchange(listing.saved?.metadata.exchange);
  // The listing's own quote names it, as a portfolio and search do; a quote that prices another venue names another listing's company.
  return { symbol: listing.symbol, exchange, name: quotedListingName(exchange, quote) || listing.saved?.metadata.name?.trim() || null };
}

/** The listing's own quote, for its company name and venue; null when it has none. */
export async function loadListingQuote(dataProvider: DataProvider, listing: Pick<CliListing, "request">): Promise<Quote | null> {
  return (await loadListingQuoteAnswer(dataProvider, listing)).quote;
}

/** The listing's own quote, or the error its request failed with: "Not a ticker: PALANTIR." for a name typed as a symbol. */
export async function loadListingQuoteAnswer(
  dataProvider: DataProvider,
  listing: Pick<CliListing, "request">,
): Promise<{ quote: Quote | null; error?: unknown }> {
  try {
    return { quote: await dataProvider.getQuote(listing.request.symbol, listing.request.exchange) };
  } catch (error) {
    return { quote: null, error };
  }
}

/**
 * What a listing is: an index, a pair, a future or a coin by its symbol
 * (^VIX, EURUSD=X), anything else by its quote's type, then its saved record's.
 * A specific kind outranks a generic equity type, as brokers file funds as
 * stocks. Null when nothing says, as for a symbol whose quote fails.
 */
export async function listingInstrument(
  listing: Pick<CliListing, "key" | "exchange" | "request" | "saved">,
  deps: Pick<ListingDeps, "dataProvider">,
): Promise<InstrumentOfKind | null> {
  const syntax = kindFromListingSyntax(listing.key, listing.exchange);
  if (syntax) return { symbol: listing.key, kind: syntax };
  const quote = await loadListingQuote(deps.dataProvider, listing);
  const types = [quote?.instrumentType, listing.saved?.metadata.broker_contracts?.[0]?.secType, listing.saved?.metadata.assetCategory];
  const typed = types.flatMap((type) => {
    const kind = classifyInstrumentType(type);
    return kind ? [{ kind, type }] : [];
  });
  const found = typed.find(({ kind }) => kind !== "equity") ?? typed[0];
  return found ? { symbol: listing.key, kind: found.kind, type: found.type ?? null } : null;
}

/** One line above a table naming what it is about: "Sanofi  ·  Euronext Paris (EPA)". */
export function listingHeading(identity: ListingIdentity): string {
  const venue = identity.exchange ? cliStyles.muted(`  ·  ${exchangeLabel(identity.exchange)}`) : "";
  return `${cliStyles.bold(identity.name || identity.symbol)}${venue}`;
}

/** "Sanofi (EPA)", for sentences. */
export function listingTitle(identity: ListingIdentity): string {
  const name = identity.name || identity.symbol;
  return identity.exchange ? `${name} (${identity.exchange})` : name;
}

export interface SavedListingName {
  symbol: string;
  /** Canonical code of the venue the row is saved for, or "" when it has none. */
  exchange: string;
  /** SAN:EPA, whichever way the row is stored (SAN, SAN:XNYS). */
  key: string;
  name: string | null;
  /** "SAN:EPA (Sanofi)", for sentences. */
  label: string;
}

/** What every collection command reports about the listing it changed, as JSON and as the sentence's subject. */
export function listingFields(saved: Pick<SavedListingName, "key" | "symbol" | "exchange" | "name">) {
  return { listing: saved.key, symbol: saved.symbol, exchange: saved.exchange || null, name: saved.name };
}

/** The listing a saved ticker row is, as a collection command names it after adding or removing it. */
export function savedListingName(ticker: TickerRecord): SavedListingName {
  const { symbol, exchange: stored } = parsePublicTickerKey(ticker.metadata.ticker);
  // A row stored under its venue (ASML:XAMS) with none beside it is that venue's listing.
  const exchange = canonicalExchange(ticker.metadata.exchange) || stored || "";
  const key = exchange ? `${symbol}:${exchange}` : symbol;
  // A row saved without a company carries its symbol as the name.
  const typed = ticker.metadata.name?.trim();
  const name = typed && typed !== symbol && typed !== ticker.metadata.ticker ? typed : null;
  return { symbol, exchange, key, name, label: name ? `${key} (${name})` : key };
}
