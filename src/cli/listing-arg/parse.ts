import { logFailure } from "../../utils/log-failure";
import type { DataProvider } from "../../types/data-provider";
import type { Quote } from "../../types/financials";
import type { CliCommandContext } from "../../types/plugin";
import type { TickerRecord } from "../../types/ticker";
import { typedPerpetualListing, perpetualListingOfMarket } from "../../tickers/perpetual-listing";
import { listingVenues, type ListingDeps, type ListingVenue, readSharedCode, quotedOnVenue, type ListingStore } from "../../tickers/listing-venues";
import { serviceRenamedLine, serviceMarkedListing } from "../../tickers/company-name-listing";
import type { ListingFate } from "../../tickers/listing-fate";
import { quotedListingName } from "../../tickers/listing-name";
import { withdrawalLabel } from "../../market-data/quotes/delisting";
import { cliStyles } from "../../utils/cli-output";
import { companyLinesName } from "../../tickers/company-name";
import { canonicalExchange, parsePublicTickerKey, typedExchangeCode, exchangeCodeVenues, isSharedExchangeCode, displayTickerKey, exchangeLabel, isKnownExchangeCode, typedExchangeVenue, usShareClassSpellings, publicTickerKey } from "../../utils/exchanges";
import { stripStrayEdges } from "../symbol-args";
import { isNoProviderMessage, isNoSourceAnswer } from "../../sources/provider-errors";
import { exchangeLineCoinListing, isSpotCommodityOrCurrencyPair, dashedCoinPair } from "../../utils/crypto-pair";
import { currencyPairSpelling } from "../../utils/currency-pair";
import { listedFuturesSymbol, bareFuturesCode } from "../../market-data/futures-board";
import { kindFromListingSyntax, classifyInstrumentType } from "../../tickers/instrument-kind";
import type { InstrumentOfKind } from "../../tickers/instrument-coverage";
import { brokerIndexCode, brokerIndexReadAs } from "../index-roots";
import { continuousAliasGeneric } from "../../utils/futures-generic";
import { type TerminalListingCode, readTerminalListingCode, readNearMissListing, readVenueFirstListing, terminalCodeReadAs, bloombergCodeOf } from "../../tickers/terminal-codes";
import { listingAbroadVenue } from "../../utils/sec";
import { savedAbroadForBareSymbol, savedUsListingOf } from "../../tickers/search/bare-symbol";
import { listingSuffixCandidate, tickerHasListingSuffix, hongKongWorkingCode, listingSuffixVenue } from "../../sources/listing-symbols";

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
export async function notTradedText(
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
export async function settleSharedCode(listing: ListingArg, deps: ListingDeps): Promise<ListingArg> {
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
export async function checkListingExchange(listing: ListingArg, deps: ListingDeps): Promise<ListingArg> {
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

export const MAX_OTHER_LISTINGS = 5;

// Quotes of these never name a company's listing, so they are never a choice between companies.
export const UNLISTED_TYPES = new Set(["FUTURE", "INDEX", "CURRENCY", "CRYPTOCURRENCY", "OPTION"]);

export interface OtherListingsMessage {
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

/** A venue's listing as its key names it: under its own symbol there (BP:LSE for `BP.`), else the one asked for. */
export function venueKey(symbol: string, venue: Pick<ListingVenue, "exchange" | "symbol">): string {
  return `${venue.symbol ?? symbol}:${venue.exchange}`;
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

/** A bare symbol no listing carries (`readBareListing`): the error its quote failed with, "Not a ticker: UNISWAP.". */
export interface NotATicker {
  notATicker: Error;
}

export type ListingForLoad = Pick<ListingArg, "symbol" | "exchange"> & Partial<Pick<CliListing, "saved" | "request">>;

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

/** A row saved under a vendor's suffixed key (RY.TO) for the listing it was read as: on that venue, or on none it names. */
export async function loadSuffixedRow(store: ListingStore, key: string, exchange: string): Promise<TickerRecord | null> {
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
export async function builderDexMarket(listing: ListingArg, deps: ListingDeps): Promise<ListingArg | null> {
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
export async function readVenueSuffix(listing: ListingArg, deps: Pick<ListingDeps, "dataProvider">): Promise<ListingArg | null> {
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
export async function readHongKongShortCode(listing: ListingArg, deps: ListingDeps): Promise<ListingArg | null> {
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
export async function savedSuffixVenue(listing: ListingArg, store: ListingStore): Promise<ListingArg | null> {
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

/** A bare code's own quote (`getQuote(symbol, "")`), or the error it failed with. */
export type BareQuote = (symbol: string) => Promise<{ quote: Quote | null; error?: unknown }>;

/** `BareQuote` asked once per code, for one resolution: every reading of the code that asks gets the same answer. */
export function bareQuoteOnce(deps: Pick<ListingDeps, "dataProvider">): BareQuote {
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
export async function nothingTradesAs(symbol: string, ownQuote: BareQuote): Promise<boolean> {
  const { quote, error } = await ownQuote(symbol);
  if (error === undefined) return !quote;
  if (isNoProviderError(error)) return true;
  logFailure("cli.listing-arg", "Quote broker index root failed")(error);
  return false;
}

/**
 * Symbols at most whose venues a command looks up to name the company each
 * bare one went to, and whose words it checks as companies' names
 * (`companyWord`, a quote each): a desk's morning list of a dozen names (the
 * DAX names it covers) still says which company each one read. A longer
 * list is a batch of tickers.
 */
export const MAX_CHOICE_LOOKUPS = 12;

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
