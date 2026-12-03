import { logFailure } from "../../utils/log-failure";
import type { Quote } from "../../types/financials";
import type { CliCommandContext } from "../../types/plugin";
import { type ListingVenue, type ListingDeps, listingVenues } from "../../tickers/listing-venues";
import { type UsListing, findUsListingOfCompany } from "../../tickers/us-listing";
import { listingDepositaryPair, issuerDepositaryPair } from "../../market-data/depositary-pair";
import { serviceMarkedOtherListing } from "../../tickers/company-name-listing";
import { type MovedTickerChange, startTickerChangeLookup, movedAwayChange } from "../../tickers/ticker-changes";
import { isVenueAbroad, type ListingFate, loadListingFate, SUCCESSOR_CHANGE_WAIT_MS, MovedSymbolError, lineMayHaveMoved } from "../../tickers/listing-fate";
import { sameListedName, sameCompanyName, namesDepositaryReceipt, groupByCompany, shortCompanyName, sameCompany } from "../../tickers/company-name";
import { exchangeName, isUsListingExchange, canonicalExchange, isUsOtcVenue, parsePublicTickerKey, exchangeLabel } from "../../utils/exchanges";
import { failWithFields } from "../errors";
import { isTransientServiceFailure, isRateLimited } from "../../sources/provider-errors";
import { TOP_COIN_NAMES } from "../../utils/crypto-pair";
import { futuresContractByCode, futuresContractByWord } from "../../market-data/futures-board";
import { indexRootAlsoLine } from "../index-roots";
import { indexRootFor } from "../../tickers/index-roots";
import { isFuturesInstrument } from "../../market-data/futures-contract";
import { savedAbroadForBareSymbol } from "../../tickers/search/bare-symbol";
import { listingSuffixCandidate } from "../../sources/listing-symbols";
import { isCurrencyPairListing } from "../../utils/fx-market-hours";
import { notTheCoinNote, coinElsewhereNote } from "../commands/crypto-hints";
import { commandWord } from "../../utils/shell-word";
import { type CliListing, type ListingArg, type ListingDataRequest, type ListingForLoad, MAX_OTHER_LISTINGS, type OtherListingsMessage, UNLISTED_TYPES, failIfNotTraded, isNoProviderError, listingIdentity, loadListingQuote, venueKey } from "./parse";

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

export async function bareListingVenues(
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

export function describeOtherListings(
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
