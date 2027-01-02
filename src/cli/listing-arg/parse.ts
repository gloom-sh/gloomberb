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
import { canonicalExchange, canonicalTickerKey, parsePublicTickerKey, typedExchangeCode, exchangeCodeVenues, isSharedExchangeCode, displayTickerKey, exchangeLabel, isKnownExchangeCode, isUsListingExchange, typedExchangeVenue, usShareClassSpellings, publicTickerKey } from "../../utils/exchanges";
import { majorListings } from "../../tickers/search/major-listings";
import { failWithError } from "../errors";
import { loadTickerRows } from "../../data/ticker-writes";
import { savedListingSpellings } from "../../tickers/saved-listing";
import { stripStrayEdges, symbolInputKey } from "../symbol-args";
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
import { resolvedListingKey, listingSuffixCandidate, tickerHasListingSuffix, hongKongWorkingCode, listingSuffixVenue } from "../../sources/listing-symbols";
import { portfolioExchange } from "../../portfolio/display-ticker";

export const EXCHANGE_OPTION = {
  flags: "--exchange <code>",
  description: "Listing exchange, for a symbol that trades in several places (same as SYMBOL:CODE)",
};

import { ListingArgError, type ListingChoice } from "./error";
export { ListingArgError, type ListingChoice };

export interface ListingArg {
  symbol: string;
  exchange: string;
  key: string;
  /** Ambiguous exchange code (e.g. `TSE`) kept until `resolveCliListing` settles the venue. */
  sharedCode?: string;
  readAs?: string;
  /** Common stock suggested when a company name resolved to a fund/index. */
  meant?: { symbol: string; name: string };
  /** True when a bare ticker came from company-name/alias resolution so `listingChoiceNotes` keeps `readAs`. */
  readFromName?: true;
  /** Single word resolved as a company name; adjacent words may still be joined first. */
  wordAsName?: true;
  /** Venue came from search (so a quote on that venue belongs to this listing). */
  venueFromSearch?: true;
}

export function meantQuestion(listing: Pick<ListingArg, "meant">): string {
  const meant = listing.meant;
  if (!meant) return "";
  return `Did you mean ${meant.name && meant.name.toUpperCase() !== meant.symbol ? `${meant.symbol} (${meant.name})` : meant.symbol}?`;
}

/**
 * Parses a ticker + optional `--exchange` into canonical `SYMBOL` / `SYMBOL:EXCHANGE`,
 * normalizing exchange aliases, terminal/venue-first codes, FX pairs, and non-colliding futures codes.
 * Rejects conflicting inline vs `--exchange` venues unless `ownExchangeWins` is set.
 */
export function parseListingArg(
  rawArg: string,
  exchangeOption?: string | null,
  { ownExchangeWins = false, terminalCode, listingSuffix = false, currentSnapshot = false }: {
    ownExchangeWins?: boolean;
    currentSnapshot?: boolean;
    /** Pre-parsed terminal code from `readTerminalCodeArg`, or null if resolved as a name. */
    terminalCode?: TerminalListingCode | null;
    /** Parse vendor suffixes (`GARAN.IS` -> `GARAN:BIST`) without network lookups. */
    listingSuffix?: boolean;
  } = {},
): ListingArg {
  const stripped = stripStrayEdges(rawArg);
  const raw = stripped.text || rawArg;
  const terminal = terminalCode === undefined ? readTerminalListingCode(raw) : terminalCode;
  const nearMiss = terminal ? null : readNearMissListing(raw) ?? (typedPerpetualListing(raw) ? null : readVenueFirstListing(raw));
  const reading = terminal ?? (nearMiss ? { typed: nearMiss.typed, key: nearMiss.symbol } : null);
  const parsed = parseCleanListingArg(reading?.key ?? raw, exchangeOption, { ownExchangeWins, currentSnapshot });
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

const MAX_COMPANIES_ASKED = 4;

/** Finds whether an issuer listed as `symbol` elsewhere trades under another code on `exchange`. */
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
    lines.set(key, `${companyLinesName(asked[index]!.name, issuer.name)} trades on ${exchange} as ${key}.`);
  });
  return [...lines.values()].map((line) => ` ${line}`).join("");
}

export async function notTradedText(
  listing: Pick<ListingArg, "symbol" | "exchange"> & { typed?: string },
  venues: readonly ListingVenue[],
  deps: ListingDeps,
): Promise<string> {
  const companyLine = await companyLineOn(listing.symbol, listing.exchange, venues, deps);
  return marketCodeNotTradedText(listing, venues, companyLine)
    ?? `${listing.symbol} does not trade on ${listing.exchange}.${companyLine}${tradesOn(listing.symbol, venues)}`;
}

/** Suggests Bloomberg-formatted alternatives when a typed Bloomberg market code doesn't list `symbol`. */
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

function venueChoices(venues: readonly string[]): string {
  const labels = venues.map(exchangeLabel);
  return labels.length > 1 ? `${labels.slice(0, -1).join(", ")} or ${labels.at(-1)}` : labels[0] ?? "";
}

/** Resolves an ambiguous exchange code (e.g. `7203:TSE`) to the venue where `symbol` actually trades. */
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
  const typedAs = ` as ${symbol}:${code}.`;
  const readAs = listing.readAs?.endsWith(typedAs) ? `${listing.readAs.slice(0, -typedAs.length)} as ${key}${why}`
    : [listing.readAs, why === "." ? null : `Read ${symbol}:${code} as ${key}${why}`].filter(Boolean).join(" ");
  return { symbol, exchange, key, ...readAs ? { readAs } : {} };
}

/** Validates an unknown exchange code against saved rows, aliases, search venues, or live quotes. */
export async function checkListingExchange(listing: ListingArg, deps: ListingDeps): Promise<ListingArg> {
  if (listing.symbol.endsWith(":")) {
    const symbol = listing.symbol.slice(0, -1);
    throw new ListingArgError(`Choose an exchange for ${symbol}.${tradesOn(symbol, await listingVenues(symbol, deps))}`);
  }
  if (!listing.exchange) return listing;
  if (isKnownExchangeCode(listing.exchange)) {
    // Reject explicit US listing exchange mismatches (e.g. SPY:NYSE when SPY lists on ARCA).
    if (isUsListingExchange(listing.exchange) && !(await loadSavedListing(deps.store, listing))) {
      const home = (await majorListings()).find((entry) => entry[0] === listing.symbol && isUsListingExchange(canonicalExchange(entry[2])));
      const homeExchange = home ? canonicalExchange(home[2]) : "";
      if (homeExchange && homeExchange !== listing.exchange) {
        const venues = await listingVenues(listing.symbol, deps).catch(logFailure("cli.listing-arg", "Read listing venues failed", []));
        if (!venues.some((venue) => venue.exchange === listing.exchange)) {
          const choices = venues.length > 0 ? venues : [{ exchange: homeExchange, name: home![1], symbol: home![0] }];
          throw new ListingArgError(await notTradedText(listing, choices, deps));
        }
      }
    }
    return listing;
  }
  if (await loadSavedListing(deps.store, listing)) return listing;
  const typed = typedExchangeVenue(listing.exchange);
  if (typed) return typedVenueListing(listing, typed);
  const venues = await listingVenues(listing.symbol, deps);
  if (venues.some((venue) => venue.exchange === listing.exchange)) return listing;
  if (await quotedOnVenue(listing, deps)) return listing;
  throw new ListingArgError(
    `Unknown exchange ${listing.exchange} for ${listing.symbol}.${tradesOn(listing.symbol, venues)}`,
    venues.length > 0 ? undefined : `No listings of ${listing.symbol} were found.`,
  );
}

function typedVenueListing(listing: ListingArg, exchange: string): ListingArg {
  const key = `${listing.symbol}:${exchange}`;
  const typedAs = ` as ${listing.key}.`;
  const readAs = listing.readAs?.endsWith(typedAs) ? `${listing.readAs.slice(0, -typedAs.length)} as ${key}.`
    : [listing.readAs, `Read ${listing.key} as ${key}.`].filter(Boolean).join(" ");
  return { ...listing, exchange, key, readAs };
}

/** Returns a withdrawn/renamed/wrong-exchange message after an empty load, or null if traded/unknown. */
export async function notTradedMessage(
  listing: Pick<ListingArg, "symbol" | "exchange"> & { typed?: string },
  deps: ListingDeps,
): Promise<string | null> {
  if (!listing.exchange) return null;
  const venues = await listingVenues(listing.symbol, deps).catch(logFailure("cli.listing-arg", "Read listing venues failed", []));
  const withdrawn = venues.find((venue) => venue.exchange === listing.exchange && venue.withdrawal);
  if (withdrawn) return withdrawnListingMessage(listing, withdrawn);
  if (venues.length === 0 || venues.some((venue) => venue.exchange === listing.exchange)) return null;
  if (await quotedOnVenue(listing, deps)) return null;
  const renamed = await serviceRenamedLine(deps.dataProvider, listing.symbol, listing.exchange)
    .catch(logFailure("cli.listing-arg", "Read a renamed code's line failed", null));
  if (renamed) return `${listing.symbol}:${listing.exchange} now trades as ${renamed.symbol}:${renamed.exchange}${renamed.name ? ` (${renamed.name})` : ""}.`;
  return notTradedText(listing, venues, deps);
}

function withdrawnListingMessage(listing: Pick<ListingArg, "symbol" | "exchange">, venue: ListingVenue): string {
  const name = venue.name.split(" · ")[0]?.trim();
  const key = `${listing.symbol}:${listing.exchange}`;
  return `${key}${name && name.toUpperCase() !== listing.symbol.toUpperCase() ? ` (${name})` : ""}: ${withdrawalLabel(venue.withdrawal!)}.`;
}

export async function failIfNotTraded(
  listing: Pick<ListingArg, "symbol" | "exchange"> & { typed?: string },
  deps: ListingDeps,
  ctx: Pick<CliCommandContext, "fail">,
): Promise<void> {
  const message = await notTradedMessage(listing, deps);
  if (message) ctx.fail(message);
}

export interface ListingDataRequest {
  command: string;
  noun: string;
  retry?: ((key: string) => string | null) | null;
  /** Optional fate loader used to report delisted/moved symbols on empty or failed requests. */
  fate?: () => Promise<ListingFate>;
  /** Command's own quote; active quotes skip extra fate lookups unless explicitly requested. */
  quote?: Promise<Quote | null>;
}

export function isNoProviderError(error: unknown): boolean {
  return isNoProviderMessage(error instanceof Error ? error.message : String(error ?? ""));
}

/** True when a no-provider error came from a transient failure (timeout/rate-limit) rather than a clean miss. */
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
  /** The listing's type, from its quote. */
  instrumentType?: string;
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

export function failAmbiguousListing(listing: string, records: readonly TickerRecord[]): never {
  const keys = records.map(row => row.metadata.ticker);
  failWithError({
    code: "ambiguous_saved_listing", keys,
    message: `Multiple saved records match ${listing}. Use a stored key: ${keys.join(", ")}.`,
  });
}

/** A separate venue qualifies a bare symbol, so it cannot select a bare saved key by spelling. */
export function savedListingInput(raw: string, exchangeOption?: string | null): string | undefined {
  return exchangeOption?.trim() && !typedExchangeCode(raw) ? undefined : symbolInputKey(raw);
}

/** The saved ticker for a listing: under its own key, or a saved symbol whose venue it is. */
export async function loadSavedListing(
  store: ListingStore,
  listing: ListingArg & { input?: string },
  member?: (ticker: TickerRecord) => boolean,
): Promise<TickerRecord | null> {
  if (listing.exchange && (member || listing.input)) {
    // A shared code can name several venues. Read each saved key beside its own
    // exchange before choosing between records, just as for a single venue.
    const keys = listing.sharedCode
      ? exchangeCodeVenues(listing.sharedCode).map(exchange => `${listing.symbol}:${exchange}`)
      : [listing.key];
    const spellings = [...new Set(keys.flatMap(key => savedListingSpellings(key)))];
    const identities = new Set(keys.map(key => resolvedListingKey(key)));
    const matches = ({ metadata }: TickerRecord) => portfolioExchange(metadata) !== null
      && identities.has(resolvedListingKey(canonicalTickerKey(metadata.ticker, metadata.exchange)));
    if (listing.input && spellings.includes(listing.input)) {
      const exact = await store.loadTicker(listing.input);
      if (exact && matches(exact)) return exact;
    }
    if (member) {
      const saved = (await loadTickerRows(store, spellings)).filter(matches);
      const held = saved.filter(member);
      const candidates = held.length ? held : saved;
      if (candidates.length > 1) failAmbiguousListing(listing.sharedCode ? `${listing.symbol}:${listing.sharedCode}` : listing.key, candidates);
      if (candidates.length) return candidates[0]!;
    }
  }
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
    const savedExchange = ticker ? portfolioExchange(ticker.metadata) : null;
    if (ticker && savedExchange !== null && (key === listing.key || canonicalExchange(savedExchange) === listing.exchange)) return ticker;
  }
  return null;
}

/** Candidate saved keys (venue-qualified suffix form first, then literal form). */
export function savedListingCandidates(
  raw: string, exchangeOption?: string | null, options: { ownExchangeWins?: boolean } = {},
): Array<ListingArg & { input?: string }> {
  const input = savedListingInput(raw, exchangeOption);
  const literal = { ...parseListingArg(raw, exchangeOption, options), input };
  const venue = literal.exchange ? null : listingSuffixCandidate(literal.symbol);
  if (!venue) return [literal];
  return [{ input, symbol: venue.symbol, exchange: venue.exchange, key: `${venue.symbol}:${venue.exchange}`, ...literal.readAs ? { readAs: literal.readAs } : {} }, literal];
}

export async function loadSavedListingOf(
  store: ListingStore,
  listings: readonly (ListingArg & { input?: string })[],
  wanted?: (ticker: TickerRecord) => boolean,
): Promise<{ listing: ListingArg; ticker: TickerRecord } | null> {
  const found: Array<{ listing: ListingArg; ticker: TickerRecord }> = [];
  const add = (listing: ListingArg, ticker: TickerRecord | null | undefined) => {
    if (ticker && !found.some((entry) => entry.ticker.metadata.ticker === ticker.metadata.ticker)) found.push({ listing, ticker });
  };
  for (const listing of listings) {
    if (found.some((entry) => entry.listing.key === listing.key)) continue;
    const ticker = await loadSavedListing(store, listing, wanted);
    if (ticker && ticker.metadata.ticker === listing.input) return { listing, ticker };
    // Prefer a saved US listing over a non-US row stored under the bare key.
    if (ticker && !listing.exchange && savedAbroadForBareSymbol(listing.symbol, ticker)) {
      add(listing, savedUsListingOf(listing.symbol, await store.loadAllTickers()));
    }
    add(listing, ticker);
    if (!ticker && !listing.exchange && tickerHasListingSuffix(listing.symbol)) {
      for (const row of await store.loadAllTickers()) {
        if (parsePublicTickerKey(row.metadata.ticker).symbol === listing.symbol) add(listing, row);
      }
    }
  }
  return (wanted && found.find((entry) => wanted(entry.ticker))) || found[0] || null;
}

export async function loadMalformedSavedForRemoval(
  store: ListingStore,
  raw: string,
  listings: readonly ListingArg[],
  wanted?: (ticker: TickerRecord) => boolean,
): Promise<{ listing: ListingArg; ticker: TickerRecord } | null> {
  const keys = new Set<string>();
  if (raw) keys.add(raw);
  const trimmed = raw.trim();
  if (trimmed) {
    keys.add(trimmed);
    keys.add(trimmed.toUpperCase());
  }
  for (const listing of listings) {
    keys.add(listing.key);
    if (listing.exchange) keys.add(publicTickerKey(listing.symbol, listing.exchange));
  }
  const found: Array<{ listing: ListingArg; ticker: TickerRecord }> = [];
  for (const key of keys) {
    const ticker = await store.loadTicker(key);
    if (!ticker || portfolioExchange(ticker.metadata) !== null) continue;
    const listing = listings[0] ?? { symbol: ticker.metadata.ticker, exchange: "", key: ticker.metadata.ticker };
    if (!found.some((entry) => entry.ticker.metadata.ticker === ticker.metadata.ticker)) {
      found.push({ listing, ticker });
    }
  }
  return (wanted && found.find((entry) => wanted(entry.ticker))) || found[0] || null;
}

export async function loadSuffixedRow(store: ListingStore, key: string, exchange: string): Promise<TickerRecord | null> {
  const ticker = await store.loadTicker(key);
  const rawExchange = ticker ? portfolioExchange(ticker.metadata) : null;
  if (!ticker || rawExchange === null) return null;
  const savedExchange = canonicalExchange(rawExchange);
  return !savedExchange || savedExchange === exchange ? ticker : null;
}

export interface CliListing extends ListingArg {
  saved: TickerRecord | null;
  typed?: string;
  /** Symbol/exchange pair sent to data requests (named listings use `key`, bare listings use saved exchange). */
  request: { symbol: string; exchange: string };
  /** True when a bare input was auto-qualified to a venue so downstream choice notes still treat it as bare. */
  bareRead?: true;
}

/** Resolves Hyperliquid builder-dex syntax (`XYZ:BRENTOIL` -> `XYZ-BRENTOIL:HYPERLIQUID`) when search confirms it. */
export async function builderDexMarket(listing: ListingArg, deps: ListingDeps): Promise<ListingArg | null> {
  if (!/^[A-Z][A-Z0-9]{0,11}$/.test(listing.symbol) || !/^[A-Z0-9]{1,32}$/.test(listing.exchange)) return null;
  const market = perpetualListingOfMarket(`hyperliquid:${listing.symbol.toLowerCase()}:${listing.exchange}`);
  if (!market) return null;
  const found = await deps.dataProvider.search(market.key).catch(logFailure("cli.listing-arg", "Search market listing failed", []));
  return found.some((result) => result.symbol.toUpperCase() === market.key)
    ? { symbol: market.symbol, exchange: market.exchange, key: market.key }
    : null;
}

const VENUE_SUFFIX = /^([A-Z0-9][A-Z0-9&-]*)\.([A-Z]{1,3})$/;

/** Resolves a vendor-suffixed foreign symbol (`RY.TO` -> `RY:TSX`) using its quote's canonical venue. */
export async function readVenueSuffix(listing: ListingArg, deps: Pick<ListingDeps, "dataProvider">): Promise<ListingArg | null> {
  const match = listing.exchange ? null : VENUE_SUFFIX.exec(listing.symbol);
  if (!match) return null;
  let quote: Quote | null;
  try {
    quote = await deps.dataProvider.getQuote(listing.symbol, "");
  } catch (error) {
    if (!isNoProviderError(error)) logFailure("cli.listing-arg", "Quote venue suffix failed")(error);
    return null;
  }
  const venue = canonicalExchange(quote?.listingExchangeName || quote?.exchangeName);
  const key = `${match[1]}:${venue}`;
  if (!venue || !isKnownExchangeCode(venue) || !listingAbroadVenue(key)) return null;
  return { symbol: match[1]!, exchange: venue, key, readAs: `Read ${listing.symbol} as ${key}.` };
}

const SHORT_HONG_KONG_CODE = /^\d{1,3}$/;

/** Resolves unpadded HKEX codes (`700` -> `0700:HKEX`) when marked by search and not saved locally. */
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

export async function savedSuffixVenue(listing: ListingArg, store: ListingStore): Promise<ListingArg | null> {
  const venue = listing.exchange ? null : listingSuffixCandidate(listing.symbol);
  if (!venue) return null;
  const candidate = { symbol: venue.symbol, exchange: venue.exchange, key: `${venue.symbol}:${venue.exchange}` };
  if (!await loadSavedListing(store, candidate)) return null;
  return listing.readAs ? { ...candidate, readAs: listing.readAs } : candidate;
}

function readListingSuffix(listing: ListingArg): ListingArg | null {
  const venue = listing.exchange ? null : listingSuffixVenue(listing.symbol);
  return venue ? { symbol: venue.symbol, exchange: venue.exchange, key: `${venue.symbol}:${venue.exchange}` } : null;
}

export type BareQuote = (symbol: string) => Promise<{ quote: Quote | null; error?: unknown }>;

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

export async function nothingTradesAs(symbol: string, ownQuote: BareQuote): Promise<boolean> {
  const { quote, error } = await ownQuote(symbol);
  if (error === undefined) return !quote;
  if (isNoProviderError(error)) return true;
  logFailure("cli.listing-arg", "Quote broker index root failed")(error);
  return false;
}

/** Max batch size for per-symbol company-name and choice lookups before treating input as raw tickers. */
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
  const rawSavedExchange = listing.saved ? portfolioExchange(listing.saved.metadata) : "";
  const exchange = listing.exchange || quoteExchange || (rawSavedExchange ? canonicalExchange(rawSavedExchange) : "");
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
export function savedListingName(ticker: TickerRecord, storedKey = false): SavedListingName {
  const { symbol, exchange: stored } = parsePublicTickerKey(ticker.metadata.ticker);
  const rawExchange = portfolioExchange(ticker.metadata);
  // A row stored under its venue (ASML:XAMS) with none beside it is that venue's listing,
  // unless its saved exchange is malformed and cannot establish a venue.
  const exchange = rawExchange === null ? "" : (canonicalExchange(rawExchange) || stored || "");
  const display = rawExchange === null ? displayTickerKey(ticker.metadata.ticker) : exchange ? `${symbol}:${exchange}` : symbol;
  const key = storedKey && stored ? ticker.metadata.ticker : display;
  // A row saved without a company carries its symbol as the name.
  const typed = typeof ticker.metadata.name === "string" ? ticker.metadata.name.trim() : "";
  const name = typed && typed !== symbol && typed !== ticker.metadata.ticker ? typed : null;
  return { symbol, exchange, key, name, label: name ? `${key} (${name})` : key };
}
