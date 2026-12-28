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
import { isCurrencyCode } from "../../utils/currency-pair";
import { notTheCoinNote, coinElsewhereNote } from "../commands/crypto-hints";
import { commandWord } from "../../utils/shell-word";
import { type CliListing, type ListingArg, type ListingDataRequest, type ListingForLoad, MAX_OTHER_LISTINGS, type OtherListingsMessage, UNLISTED_TYPES, failIfNotTraded, isNoProviderError, listingIdentity, loadListingQuote, venueKey } from "./parse";
import { portfolioExchange } from "../../portfolio/display-ticker";

type BareListing = Pick<CliListing, "symbol" | "exchange"> & Partial<Pick<CliListing, "saved">>;

interface BareListingVenues {
  exchange: string;
  resolved: ListingVenue | null;
  others: ListingVenue[];
  /** True when multiple distinct companies share the bare symbol so the user must choose. */
  choose: boolean;
}

function namedByCode(symbol: string, venue: ListingVenue): boolean {
  return venue.name.trim().toUpperCase() === (venue.symbol ?? symbol).toUpperCase();
}

/** Groups venues by `companyId` (folding un-ID'd matches by name/alias; skipping unnamed/code-only/unmatched DRs), or null if none carry IDs. */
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

function listsSeveralCompanies(symbol: string, venues: readonly ListingVenue[]): boolean {
  const identified = identifiedCompanies(symbol, venues);
  if (identified) return identified.length > 1;
  return groupByCompany(venues, (venue) => namedByCode(symbol, venue) ? "" : venue.name).length > 1;
}

/** Picks the default venue for a bare symbol: marked home, else first named listing (preferring NSE over BSE). */
function homeVenue(symbol: string, venues: readonly ListingVenue[]): ListingVenue | null {
  const home = venues.find((venue) => venue.home && !venue.withdrawal);
  if (home) return home;
  const named = venues.filter((venue) => !namedByCode(symbol, venue));
  const candidates = named.length ? named : venues;
  const first = candidates[0] ?? null;
  return first?.exchange === "BSE" ? candidates.find((venue) => venue.exchange === "NSE") ?? first : first;
}

/** First venue in search order for each distinct other company sharing `symbol`. */
function otherCompanies(symbol: string, venues: readonly ListingVenue[], company: string, chosen?: ListingVenue): ListingVenue[] {
  const identified = chosen?.companyId ? identifiedCompanies(symbol, venues) : null;
  if (identified) return identified.filter((group) => !group.includes(chosen!)).map((group) => group[0]!);
  if (!company.trim()) return [];
  const known = venues.filter((venue) => !namesDepositaryReceipt(venue.name) || sameListedName(venue.name, company));
  return groupByCompany(known, (venue) => venue.name, sameListedName)
    .filter((group) => !group.some((venue) => sameListedName(venue.name, company)))
    .map((group) => group[0]!);
}

/** Disambiguation note when a bare symbol resolved to one company while other companies share the ticker. */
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

/** Disambiguation note when a bare US ticker also matches another company's non-US primary listing. */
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

/** True when a bare symbol resolved without an explicit exchange (or via a non-US saved binding). */
function isBareListing(listing: BareChoiceListing): boolean {
  if (listing.bareRead) return true;
  if (listing.exchange) return false;
  return !listing.saved || savedAbroadForBareSymbol(listing.symbol, listing.saved);
}

/** Pre-fetches venues for bare listings in parallel with the primary data request. */
export function loadBareVenues(listing: BareChoiceListing, deps: ListingDeps): Promise<ListingVenue[]> | null {
  return isBareListing(listing) ? listingVenues(listing.symbol, deps).catch(logFailure("cli.listing-arg", "Read listing venues failed", [])) : null;
}

export function listingReadNotes(listing: Pick<ListingArg, "readAs">): string[] {
  return listing.readAs ? [listing.readAs] : [];
}

/** Warns when a bare coin ticker (e.g. `SOL`, `ETH`) resolved to a non-coin listing. */
export function coinListingNotes(
  listing: Pick<CliListing, "symbol" | "exchange"> & Partial<Pick<CliListing, "bareRead">>,
  quote: Pick<Quote, "name" | "instrumentType" | "stale" | "delisting"> | null | undefined,
): string[] {
  const note = listing.exchange && !listing.bareRead ? null : notTheCoinNote(listing.symbol, quote);
  return note ? [note] : [];
}

export async function listCoinNotes(
  listings: ReadonlyArray<Pick<CliListing, "symbol" | "exchange" | "request">>,
  deps: Pick<ListingDeps, "dataProvider">,
): Promise<string[]> {
  const bare = listings.filter((listing) => !listing.exchange && TOP_COIN_NAMES.has(listing.symbol));
  const quotes = await Promise.all(bare.map((listing) => loadListingQuote(deps.dataProvider, listing)));
  return bare.flatMap((listing, index) => coinListingNotes(listing, quotes[index]));
}

/** Collects read-as, cross-company/marked-listing disambiguation, and bare-coin notes for a resolved listing. */
export async function listingChoiceNotes(
  listing: Pick<CliListing, "symbol" | "exchange" | "saved" | "readAs" | "readFromName"> & Partial<Pick<CliListing, "bareRead">>,
  deps: ListingDeps,
  quote: Pick<Quote, "name" | "listingExchangeName" | "exchangeName" | "instrumentType" | "stale" | "delisting" | "isDepositaryReceipt">
    | null | undefined,
  venues?: Promise<ListingVenue[]> | null,
): Promise<string[]> {
  const coin = coinListingNotes(listing, quote);
  if (!isBareListing(listing)) return [...listingReadNotes(listing), ...coin];
  if (listing.readFromName) return [...listingReadNotes(listing), ...coin];
  const read = listing.bareRead ? listingReadNotes(listing) : [];
  if (!quote || UNLISTED_TYPES.has(quote.instrumentType?.trim().toUpperCase() ?? "")) return [...read, ...coin];
  const exchange = canonicalExchange(quote.listingExchangeName || quote.exchangeName);
  if (!exchange) return [...read, ...coin];
  // Own US lines only warn for foreign primary homes or service-marked word matches; US DRs check all peers.
  if (isUsListingExchange(exchange) && quote.isDepositaryReceipt !== true) {
    const [listed, marked] = venues ? await Promise.all([
      venues,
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
    serviceMarkedOtherListing(deps.dataProvider, listing.symbol, exchange).catch(logFailure("cli.listing-arg", "Read the listing a word names failed", null)),
  ]);
  const note = listingChoiceNote(listing.symbol, { exchange, name: quote.name }, listed);
  const marking = marked ? `${marked.symbol}:${marked.exchange} ${marked.name}` : null;
  const named = quote.name?.trim() ? `${shortCompanyName(quote.name)}, ` : "";
  const choice = !marking ? note
    : note?.includes("; also ") ? `${note}; ${marking}`
    : `${note ?? `${listing.symbol} = ${named}${exchangeName(exchange)}`}; also ${marking}`;
  return [...read, ...choice ? [choice] : [], ...coin];
}

/** Loads a quote on demand for bare listings only and returns choice + optional index/future collision notes. */
export async function quotedListingChoiceNotes(
  listing: Pick<CliListing, "symbol" | "exchange" | "saved" | "request" | "readAs" | "readFromName"> & Partial<Pick<CliListing, "bareRead">>,
  deps: ListingDeps,
  { pricesFor }: { pricesFor?: string } = {},
): Promise<string[]> {
  const venues = loadBareVenues(listing, deps);
  if (!venues) return listingReadNotes(listing);
  const quote = await loadListingQuote(deps.dataProvider, listing);
  return [...await listingChoiceNotes(listing, deps, quote, venues), ...pricesFor ? ownedCodeNotes(listing, quote, pricesFor) : []];
}

/** Finds a same-symbol US listing for the same company, or null if none exists. */
async function usLineOfListing(
  listing: Pick<ListingArg, "symbol" | "exchange">,
  company: string | null | undefined,
  deps: ListingDeps,
): Promise<ListingVenue | null> {
  if (!listing.exchange || isUsListingExchange(listing.exchange) || !company) return null;
  const venues = await listingVenues(listing.symbol, deps).catch(logFailure("cli.listing-arg", "Read listing venues failed", []));
  return venues.find((venue) => isUsListingExchange(venue.exchange) && sameCompany(venue.name, company)) ?? null;
}

async function depositaryReceiptLine(quote: Quote | null, deps: Pick<ListingDeps, "dataProvider">): Promise<UsListing | null> {
  const pair = listingDepositaryPair({ quote });
  if (!pair || quote?.isDepositaryReceipt === true) return null;
  const receipt = await deps.dataProvider.getQuote(pair.receipt, "").catch(logFailure("cli.listing-arg", "Read a depositary receipt's quote failed", null));
  const venue = canonicalExchange(receipt?.listingExchangeName || receipt?.exchangeName || "");
  const exchange = isUsListingExchange(venue) ? venue : isUsOtcVenue(venue) ? "OTC" : null;
  return receipt && exchange ? { symbol: pair.receipt, exchange, name: receipt.name ?? quote?.name ?? pair.receipt } : null;
}

interface UsLineOffer {
  line: UsListing | null;
  otc: UsListing | null;
}

/** Finds a non-US company's US listing (same symbol, DR pair, issuer directory, or search); separates OTC unless `otc`. */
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

/** Explains that a US-only function does not cover a non-US listing and suggests the company's US line if found. */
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

const VENUE_RETRY_WAIT_MS = 1_000;

/** Resolves a bare symbol to its saved/home venue and peer venues (or `choose: true` if multiple companies share it). */
export async function bareListingVenues(
  listing: BareListing,
  deps: ListingDeps,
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
  const rawSavedExchange = listing.saved ? portfolioExchange(listing.saved.metadata) : "";
  const savedExchange = rawSavedExchange ? canonicalExchange(rawSavedExchange) : "";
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
  const tokens = request.command.split(" ").filter(Boolean);
  const optionAt = tokens.findIndex((token, index) => index > 0 && token.startsWith("-"));
  const prefix = optionAt < 0 ? tokens : tokens.slice(0, optionAt);
  const options = optionAt < 0 ? [] : tokens.slice(optionAt);
  return ["gloom", ...prefix, commandWord(key), ...options].join(" ");
}

// Quoted as dollars per unit (EURUSD=X); every other currency as units per dollar (USDARS=X).
const FX_DOLLARS_PER_UNIT = new Set(["EUR", "GBP", "AUD", "NZD"]);

/** Suggests the USD FX pair when a bare ISO currency code (e.g. ARS, MXN) collides with equity listings. */
function currencyPairTryLine(symbol: string, request: ListingDataRequest): { line: string; symbol: string } | null {
  const code = symbol.trim().toUpperCase();
  if (code === "USD" || !/^[A-Z]{3}$/.test(code) || !isCurrencyCode(code)) return null;
  const fxSymbol = FX_DOLLARS_PER_UNIT.has(code) ? `${code}USD=X` : `USD${code}=X`;
  const pairLabel = FX_DOLLARS_PER_UNIT.has(code) ? `${code}/USD` : `USD/${code}`;
  const retry = retryCommand(request, fxSymbol);
  return { symbol: fxSymbol, line: `${fxSymbol} ${pairLabel} FX pair${retry ? ` (try: ${retry})` : ""}` };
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
  const fxPair = currencyPairTryLine(listing.symbol, request);
  const offered = others.filter((venue) => !without.includes(venue));
  if (offered.length === 0 && !future && !fxPair && without.length === 0) return null;
  const name = resolved?.name || listing.saved?.metadata.name?.trim() || "";
  const lines = offered.slice(0, MAX_OTHER_LISTINGS).map((venue) => {
    const key = venueKey(listing.symbol, venue);
    const retry = retryCommand(request, key);
    return `${key}${venue.name ? ` ${venue.name}` : ""}${retry ? ` (try: ${retry})` : ""}`;
  });
  if (offered.length > MAX_OTHER_LISTINGS) lines.push(`and ${offered.length - MAX_OTHER_LISTINGS} more: gloom search ${listing.symbol}`);
  if (future) lines.push(future);
  if (fxPair) lines.push(fxPair.line);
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
    listings: [
      ...named.map((venue) => venueKey(listing.symbol, venue)),
      ...future ? [(futuresContractByCode(listing.symbol) ?? futuresContractByWord(listing.symbol))!.symbol] : [],
      ...fxPair ? [fxPair.symbol] : [],
    ],
    choices: offered.slice(0, MAX_OTHER_LISTINGS).map((venue) => ({ key: venueKey(listing.symbol, venue), name: venue.name || null })),
    choose,
  };
}

/** Builds a fallback error listing other venues (or prompting exchange choice) for an unserved bare symbol. */
async function otherListingsMessage(
  listing: BareListing,
  deps: ListingDeps,
  request: ListingDataRequest,
): Promise<OtherListingsMessage | null> {
  const venues = await bareListingVenues(listing, deps);
  return venues && describeOtherListings(listing, venues, request);
}

/** Suggests the commodity future when a bare commodity word (e.g. `GOLD`, `WTI`) resolved to an equity. */
export function futureByWordLine(symbol: string, name: string | null | undefined, command: string): string | null {
  const contract = futuresContractByWord(symbol);
  if (!contract) return null;
  const owner = `${symbol} is ${name?.trim() || "a security"}`;
  return command === "quote" || command === "compare"
    ? `${owner}; for ${contract.name}, quote the future ${contract.symbol}.`
    : `${owner}; for ${contract.name}, the future is ${contract.symbol} (gloom ${command} ${commandWord(contract.symbol)}).`;
}

/** Notes index/future collisions when a bare ticker resolved to a non-index/non-future security. */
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

export function movedSymbolLine(change: MovedTickerChange, retry: string | null): string {
  return retry ? `${change.note}: \`${retry}\`` : change.note;
}

export function failMovedSymbol(change: MovedTickerChange, request: Pick<ListingDataRequest, "command" | "retry">): never {
  const retry = retryCommand(request, change.tradesAs);
  return failWithFields(movedSymbolLine(change, retry), "ticker_moved", { tickerChange: change, retry });
}

/** Memoized fate loader; starts ticker-change lookup eagerly alongside the command's primary request. */
export function listingFateLoader(
  listing: Pick<CliListing, "symbol" | "exchange" | "request">,
  deps: Pick<ListingDeps, "dataProvider">,
  quote: Promise<Quote | null>,
  { successor = false }: { successor?: boolean } = {},
): () => Promise<ListingFate> {
  const changes = startTickerChangeLookup(deps.dataProvider, listing.symbol, listing.exchange);
  let fate: Promise<ListingFate> | null = null;
  return () => fate ??= loadListingFate(listing, deps.dataProvider, { quote, changes, ...successor ? { graceMs: SUCCESSOR_CHANGE_WAIT_MS } : {} });
}

/** Runs `load` and fails via `failMovedSymbol` if the listing's company moved to a new ticker. */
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

/** Notes when a quote was served from a different trading board than requested (e.g. KOSDAQ for KRX). */
export function tradingBoardNote(
  listing: Pick<CliListing, "symbol" | "request">,
  quote: Pick<Quote, "tradingExchangeName" | "listingExchangeName" | "exchangeName"> | null | undefined,
): string | null {
  const board = canonicalExchange(quote?.tradingExchangeName);
  const asked = canonicalExchange(listing.request.exchange || quote?.listingExchangeName || quote?.exchangeName);
  return board && asked && board !== asked ? `Read ${listing.symbol}:${asked} on ${board}, where ${listing.symbol} trades.` : null;
}

async function failUnservedListing(
  ctx: Pick<CliCommandContext, "fail">,
  request: ListingDataRequest,
  other: Promise<OtherListingsMessage | null>,
): Promise<void> {
  const [listings, fate] = await Promise.all([other, request.fate?.() ?? null]);
  const moved = movedAwayChange(fate?.change);
  if (moved) failMovedSymbol(moved, request);
  if (listings) ctx.fail(listings.message, [fate?.note, listings.details].filter(Boolean).join("\n"));
  if (fate?.note) ctx.fail(`${fate.note}.`);
}

/** Fails with exchange disambiguation when a bare symbol has no quote provider and belongs to multiple companies. */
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

/** Runs `load` for listing(s), enriching misses/errors with wrong-exchange, other-listings, and moved-ticker checks. */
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
