import { logFailure } from "../utils/log-failure";
import { ApiRequestError, wasAskedTwice } from "../api-client/errors";
import { isNoSourceAnswer, isProviderBusy, SEARCH_BUSY_MESSAGE } from "../sources/provider-errors";
import type { DataProvider } from "../types/data-provider";
import type { Quote } from "../types/financials";
import type { InstrumentSearchResult } from "../types/instrument";
import type { TickerRecord } from "../types/ticker";
import type { AppTickerRepositoryPort } from "../core/app-service-ports";
import { connectionHealth, GLOOM_CLOUD_HTTP_CONNECTION_ID } from "../core/connection-health";
import { mapWithConcurrency } from "../utils/concurrency";
import { AmbiguousContractError, AmbiguousTickerError, listingExchange, resolveTickerSearch, upsertTickerFromSearchResult, type ResolvedTickerSearch, providerSearchQueries } from "../tickers/search";
import { getSearchResultSymbol, isLowQualityTickerName } from "../tickers/search/result";
import { sameCompanyName } from "../tickers/company-name";
import { canonicalExchange, isUsListingExchange, parsePublicTickerKey } from "../utils/exchanges";
import {
  chosenListingNote,
  isNoProviderError,
  ListingArgError,
  listingChoiceNote,
  listingReadNotes,
  listingVenues,
  movedSymbolLine,
  notTradedMessage,
  oneWordCompanyName,
  serviceNamedCompany,
  isTitleCaseWord,
  titleCaseCompanyName,
  parseListingArg,
  quoteBareListing,
  resolveCliListing,
  savedListingName,
  snapshotListingKey,
  UNLISTED_TYPES,
  type CliListing,
  type ListingChoice,
  type ListingDeps,
  type ListingIdentity,
} from "./listing-arg";
import { listingChangeLine, loadListingFate, noLongerTradingNote, searchRecordedListingEnd, tradingListing } from "../tickers/listing-fate";
import { delistingLabel, parseListingDelisting, parseListingWithdrawal, withdrawalLabel } from "../market-data/quotes/delisting";
import { quoteTradingExchange } from "../market-data/quotes/metadata";
import { securityInputKey } from "./symbol-args";
import {
  describeFormerIssuer,
  describeTickerChange,
  isUsSymbolVenue,
  movedAwayChange,
  LOOKUP_TIMEOUT_MS,
  startTickerChangeLookup,
  tickerChangeLine,
  tickerChangeSymbol,
  type CurrentListing,
  type FormerIssuer,
  type TickerChange,
  type TickerChangeLookup,
} from "../tickers/ticker-changes";
import { batchedListLookups, type ListLookupPlan } from "../tickers/batched-lookups";
import { coinElsewhereNote, savedListingCoinNote } from "./commands/crypto-hints";
import { NotASymbolError, notASymbolError } from "./symbol-cells";
import { kindFromListingSyntax } from "../tickers/instrument-kind";
import { optionContractName, parseOptionTicker } from "../utils/options";
import { classifyInstrumentKind, normalizeSearchText, normalizeTickerSymbol } from "../tickers/search/ranking";
import { companyNameQueries, findFormerIssuerOfName, isCompanyNameInput, settledTerminalCode } from "../tickers/company-name-listing";
import { unreadBloombergCode } from "../tickers/terminal-codes";
import { portfolioExchange } from "../portfolio/display-ticker";

/** The saved ticker for a symbol (`SAN:EPA`, or `SAN` with `--exchange EPA`), saving it from search first if needed. */
export async function resolveTickerForCli(
  symbol: string,
  store: AppTickerRepositoryPort,
  dataProvider: DataProvider,
  exchange?: string,
): Promise<TickerRecord> {
  return (await resolveCliTicker(symbol, store, dataProvider, exchange)).ticker;
}

export interface CliTicker {
  ticker: TickerRecord;
  /** Resolution notes (chosen venue, other listings, lifecycle/change/coin warnings). */
  notes: string[];
  ended: string | null;
  /** Structured lifecycle evidence for the resolved listing, never inferred from quote age. */
  listingEnd?: string;
  readAs: string | null;
  change: TickerChange | null;
  formerIssuer: FormerIssuer | null;
  /** Note when a bare coin ticker (`ETH`, `LINK`) resolved to a non-coin listing. */
  coinNote: string | null;
  /** Original bare symbol when no exchange was specified (null for named or company-name inputs). */
  bareSymbol: string | null;
  /** Other venues seen during lookup; null if lookup skipped search/quote (saved row). */
  otherVenues: string[] | null;
  /** True when a bare symbol or company-name quote lookup failed transiently (caller should retry). */
  unchecked?: true;
  /** True when the resolved listing returned a clean no-quote answer (not silently stored by list adds). */
  noQuote?: true;
}

export interface CliTickerOptions {
  member?: (ticker: TickerRecord) => boolean;
  retry?: (key: string) => string;
  ownExchangeWins?: boolean;
  changes?: boolean;
  /** Wait budget for ticker-change lookup after resolution (lists wait longer so moves affect storage). */
  changeGraceMs?: number;
  refreshName?: boolean;
  /** Fail with choices on ambiguous bare symbols instead of auto-picking the first quoted listing. */
  askWhenAmbiguous?: boolean;
  /** Import mode: resolve exact listing symbols only (no company-name or successor resolution). */
  currentSnapshot?: boolean;
}

function recordedListingEnd(delisting: unknown, withdrawal?: unknown): string | undefined {
  const withdrawn = parseListingWithdrawal(withdrawal);
  if (withdrawn) return withdrawalLabel(withdrawn);
  const recorded = parseListingDelisting(delisting);
  return recorded ? `Listing no longer trades (last traded ${recorded.lastTradeDate}).` : undefined;
}

type SnapshotListing = Pick<ListingIdentity, "symbol"> & { exchange?: string };

function matchesSnapshotListing(left: SnapshotListing, right: SnapshotListing, allowBareRequest = false): boolean {
  const requested = snapshotListingKey(left);
  const candidate = snapshotListingKey(right);
  return !!requested && !!candidate && securityInputKey(requested.symbol) === securityInputKey(candidate.symbol)
    && (requested.exchange === candidate.exchange || (allowBareRequest && !requested.exchange));
}

function searchListingIdentity(row: InstrumentSearchResult): ListingIdentity {
  return { symbol: getSearchResultSymbol(row), exchange: listingExchange(row), name: row.name };
}

/** A snapshot identifies the listing by its trading venue. Keep the route on
 * the broker contract without letting it replace the ticker's primary venue.
 */
export function upsertSnapshotListing(store: AppTickerRepositoryPort, result: InstrumentSearchResult) {
  const exchange = listingExchange(result);
  return upsertTickerFromSearchResult(store, exchange === result.exchange ? result : { ...result, exchange });
}

function matchesIssuer(name: string | null, other: string | null): boolean {
  return name === other || sameCompanyName(name, other);
}

/** Ambiguous bare coin ticker with non-coin company listings (`hint` points to the coin pair). */
export class CoinListingError extends ListingArgError {
  constructor(message: string, details: string, readonly hint: string) {
    super(message, details.endsWith(hint) ? details : `${details}\n${hint}`);
    this.name = "CoinListingError";
  }
}

/** Ambiguous bare symbol shared across multiple companies, with candidate `choices` and optional `successor`. */
export class ListingChoiceError extends ListingArgError {
  constructor(
    message: string,
    details: string,
    override readonly choices: readonly ListingChoice[],
    readonly listingCount: number,
    readonly successor: string | null,
  ) {
    super(message, details, choices);
    this.name = "ListingChoiceError";
  }
}

export class TickerNotFoundError extends ListingArgError {
  constructor(
    message: string,
    readonly successor: string | null = null,
  ) {
    super(message);
    this.name = "TickerNotFoundError";
  }
}

/** Raised when retries were still rate-limited or unreachable so a symbol is neither found nor missing. */
export class LookupUnansweredError extends Error {
  constructor(readonly input: string) {
    super(`Could not look up ${input}: Gloom Cloud did not answer. Try again in a minute.`);
    this.name = "LookupUnansweredError";
  }
}

/**
 * Resolves and persists a CLI ticker via local store, own quote, or search, returning disambiguation,
 * ticker-change, delisting, and coin notes. Throws `NotASymbolError` or `ListingArgError` on failure.
 */
export async function resolveCliTicker(
  symbol: string,
  store: AppTickerRepositoryPort,
  dataProvider: DataProvider,
  exchange?: string,
  options: CliTickerOptions = {},
): Promise<CliTicker> {
  if (!symbol.trim()) {
    throw new Error("Ticker symbol is required.");
  }
  const notSymbol = notASymbolError(symbol);
  if (notSymbol) throw notSymbol;
  const upsert = options.currentSnapshot ? upsertSnapshotListing : upsertTickerFromSearchResult;
  const deps: ListingDeps = { store, dataProvider };
  // A vendor's suffix is the venue it names (GARAN.IS is GARAN:BIST), so the listing is saved under one key. A word that
  // names a company is read below, once the lookup says no listing trades as it (`oneWordCompanyName`).
  const listing = await resolveCliListing(symbol, exchange, deps, {
    member: options.member, ownExchangeWins: options.ownExchangeWins, currentSnapshot: options.currentSnapshot, listingSuffix: true, companyWord: false, listingAbroad: false,
  });
  const read = listingReadNotes(listing);
  // Looked up beside the search, so saying FB is now META costs no wait.
  const changes = options.changes === false ? null : startTickerChangeLookup(dataProvider, listing.symbol, listing.exchange);
  const withChange = async (resolved: ResolvedListing, current: CurrentListing | null | undefined) => {
    const result = await describeResolution(listing, changes, resolved, current, options.changeGraceMs);
    if (options.currentSnapshot && !matchesSnapshotListing(listing, savedListingName(result.ticker), true)) {
      throw new ListingArgError(`No exact listing match for "${symbol}".`, tickerChangeLine(result.change) ?? undefined);
    }
    return result;
  };
  const snapshotListing = async (identity: ListingIdentity, selected?: InstrumentSearchResult) => {
    const catalog = await dataProvider.search(listing.symbol).catch(logFailure("cli.ticker-resolution", "Listing lifecycle search failed", []));
    const target = snapshotListingKey(identity) ?? identity;
    const exact = (selected ? [selected, ...catalog] : catalog).filter((row) => matchesSnapshotListing(identity, searchListingIdentity(row)))
      .map((row) => ({ row, end: recordedListingEnd(row.delisting, row.withdrawal) }));
    const live = exact.filter(({ row, end }) => !end && !isLowQualityTickerName(row.name, target.symbol));
    const current = live[0]?.row;
    const issuer = current?.name ?? identity.name;
    const companyId = live.find(({ row }) => row.companyId && matchesIssuer(issuer, row.name))?.row.companyId;
    const sameIssuer = (row: InstrumentSearchResult) => companyId && row.companyId ? companyId === row.companyId
      : !issuer || matchesIssuer(issuer, row.name);
    if (live.some(({ row }) => !sameIssuer(row))) {
      const key = target.exchange ? `${target.symbol}:${target.exchange}` : target.symbol;
      throw new ListingArgError(`Multiple current issuers for "${key}".`, [...new Set(live.map(({ row }) => row.name))].join("; "));
    }
    const acceptsIssuer = (name: string | null): boolean => {
      if (!name) return exact.every(({ row }) => sameIssuer(row));
      const normalized = normalizeSearchText(name);
      const literal = exact.filter(({ row }) => normalizeSearchText(row.name) === normalized);
      const matches = literal.length ? literal : exact.filter(({ row }) => matchesIssuer(name, row.name));
      return matches.length ? matches.every(({ row }) => sameIssuer(row)) : !issuer || matchesIssuer(issuer, name);
    };
    const listingEnd = exact.find(({ row, end }) => end && sameIssuer(row))?.end;
    return { current, acceptsIssuer, listingEnd };
  };
  const requireCurrentIssuer = (ticker: TickerRecord, snapshot?: Awaited<ReturnType<typeof snapshotListing>>) => {
    if (snapshot?.current) {
      const identity = savedListingName(ticker);
      if (!snapshot.acceptsIssuer(identity.name)) {
        throw new ListingArgError(`Saved listing ${identity.label} does not match the current issuer (${snapshot.current.name}).`);
      }
    }
  };
  const resolveSaved = async (ticker: TickerRecord, quote: Quote | null, notes: string[], otherVenues?: string[]) => {
    if (options.currentSnapshot && portfolioExchange(ticker.metadata) === null) {
      throw new ListingArgError(`Saved ticker ${ticker.metadata.ticker} has a malformed listing exchange.`);
    }
    const snapshot = options.currentSnapshot ? await snapshotListing(savedListingName(ticker)) : undefined;
    requireCurrentIssuer(ticker, snapshot);
    const named = options.refreshName === false ? { ticker, quote: null }
      : await nameFromListingQuote(ticker, store, dataProvider, quote, snapshot?.acceptsIssuer);
    const saved = savedListingName(named.ticker);
    const recorded = !named.quote && saved.exchange === "HKEX" ? await searchRecordedListingEnd(saved, dataProvider) : null;
    const ended = named.quote ? noLongerTradingNote(saved.label, named.quote) : recorded ? `${saved.label}: ${recorded.notice}` : null;
    const listingEnd = snapshot?.listingEnd ?? recordedListingEnd(named.quote?.delisting) ?? recorded?.notice;
    return withChange({ ticker: named.ticker, notes: [...notes, ...ended ? [ended] : []], ended, otherVenues,
      ...(listingEnd ? { listingEnd } : {}), ...uncheckedIf(listing, named, ended) },
    named.quote ? tradingListing(named.quote) : { name: named.ticker.metadata.name });
  };
  // A saved listing names what lists there; the issuer that left, if it is that one, is its old line.
  if (listing.saved) return resolveSaved(listing.saved, null, read);
  // A listing its own quote names is found as `quote` finds it, the quote cache first, so a busy search never
  // blocks a listing the quote knows. Search is asked after, for the venues a note names, and may fail.
  const known = await listingOfOwnQuote(listing, dataProvider, options.currentSnapshot);
  if (known) {
    const snapshot = options.currentSnapshot ? await snapshotListing(searchListingIdentity(known.result)) : undefined;
    const result = snapshot?.current && !snapshot.acceptsIssuer(known.result.name) ? snapshot.current : known.result;
    const { ticker, created } = await upsert(store, result);
    if (!created) requireCurrentIssuer(ticker, snapshot);
    const named = options.currentSnapshot || created
      ? await nameFromListingQuote(ticker, store, dataProvider, known.quote, snapshot?.acceptsIssuer)
      : { ticker, quote: known.quote };
    const saved = savedListingName(named.ticker);
    const venues = listing.exchange ? [] : await listingVenues(listing.symbol, deps).catch(logFailure("cli.ticker-resolution", "Read quoted listing venues failed", []));
    const others = venues.map((venue) => venue.exchange).filter((venue) => venue !== saved.exchange);
    const venueNote = others.length > 0 && saved.exchange
      ? listingChoiceNote(listing.symbol, saved, venues) ?? chosenListingNote(listing.symbol, saved.exchange, others)
      : null;
    const listingEnd = snapshot?.listingEnd;
    return withChange({ ticker: named.ticker, notes: [...read, ...venueNote ? [venueNote] : []], ended: null, otherVenues: others,
      ...(listingEnd ? { listingEnd } : {}) }, options.currentSnapshot && !named.quote ? { name: saved.name } : tradingListing(known.quote));
  }

  const localTickers = new Map(
    (await store.loadAllTickers()).map((ticker) => [ticker.metadata.ticker.toUpperCase(), ticker] as const),
  );
  const search = (query: string) => resolveTickerSearch({ query, activeTicker: null, tickers: localTickers, dataProvider });
  let resolved: ResolvedTickerSearch | null;
  let bareNote: string | null = null;
  let bareQuote: Quote | null = null;
  let bareVenues: string[] = [];
  try {
    resolved = await search(listing.key);
  } catch (error) {
    if (!(error instanceof AmbiguousTickerError) || error instanceof AmbiguousContractError || listing.exchange || options.askWhenAmbiguous) throw error;
    // No quote of the bare symbol settles which listing it is: the one `quote` reads instead.
    const bare = await quoteBareListing(listing, deps, { command: "quote", noun: "quote", retry: options.retry ?? null });
    if (!bare) throw error;
    if (bare.kind === "missing") {
      const hint = coinElsewhereNote(listing.symbol, error.listings.map((key) => ({ key, name: error.listingNames[key] ?? "" })));
      if (hint) throw new CoinListingError(bare.message, bare.details, hint);
      if (!bare.choose) throw new ListingArgError(bare.message, bare.details);
      // What search says became of the symbol: a company that moved away (NEP became XIFR) is often the one meant.
      const fate = await loadListingFate(listing, dataProvider, changes ? { changes } : {});
      const successor = listingChangeLine(fate);
      const moved = movedAwayChange(fate.change);
      const successorLine = moved && options.retry ? movedSymbolLine(moved, options.retry(moved.tradesAs)) : successor;
      throw new ListingChoiceError(bare.message, [bare.details, successorLine].filter(Boolean).join("\n"), bare.choices, bare.listings.length, successor);
    }
    resolved = await search(bare.listing.key);
    bareNote = bare.note;
    bareQuote = bare.quote;
    bareVenues = error.listings.flatMap((key) => parsePublicTickerKey(key).exchange ?? []).filter((venue) => venue !== bare.listing.exchange);
  }

  if (!resolved) {
    const message = await missingListingMessage(listing, deps);
    const payload = await changes?.settle(options.changeGraceMs) ?? null;
    const change = describeTickerChange(listing.symbol, payload, null);
    const changeLine = tickerChangeLine(change);
    const formerIssuer = changeLine ? null : describeFormerIssuer(listing.symbol, payload, null);
    // A company's old name ("Comerica") that search finds on the row of the company it merged into (FITB). A word
    // a US ticker can be (NVDA) is not asked after: its own search just answered it.
    const typed = listing.typed || listing.symbol;
    const merged = changeLine || formerIssuer || !/\p{Ll}|\s|^\p{L}{6,}$/u.test(typed) ? null
      : await findFormerIssuerOfName(dataProvider, typed).catch(logFailure("cli.ticker-resolution", "Search a former issuer's name failed", null));
    const line = changeLine ?? formerIssuer?.note ?? merged?.note;
    const successor = changeLine ? change?.tradesAs ?? null : formerIssuer?.successor.symbol ?? merged?.successor ?? null;
    throw new TickerNotFoundError(line ? `${message} ${line}.` : message, successor);
  }
  if (resolved.kind === "local") {
    return resolveSaved(resolved.ticker, bareQuote, [...read, ...bareNote ? [bareNote] : []], bareNote ? bareVenues : undefined);
  }

  // A bare word no quote of its own placed, which search read on a listing abroad, is the company the service marks
  // with the word, as `quote` reads it: VISA is V:NYSE (Visa Inc.), not a receipt on Toronto; SHELL is SHEL:LSE.
  const abroad = !listing.exchange && !!listing.typed && !isUsListingExchange(canonicalExchange(resolved.result.exchange));
  const marked = abroad && !options.currentSnapshot ? await serviceNamedCompany(listing.typed!, deps)
    .catch(logFailure("cli.ticker-resolution", "Read a word the service marks as a name failed", null)) : null;
  if (marked) {
    const found = await resolveCliTicker(marked.key, store, dataProvider, undefined, options);
    return { ...found, readAs: marked.readAs ?? found.readAs };
  }
  const snapshot = options.currentSnapshot
    ? await snapshotListing(searchListingIdentity(resolved.result), resolved.quote ? undefined : resolved.result) : undefined;
  const result = snapshot?.current ?? resolved.result;
  const { ticker, created } = await upsert(store, result);
  if (!created) requireCurrentIssuer(ticker, snapshot);
  // A listing saved before (by an earlier look at a list) is read again too: its quote says whether it still trades.
  const named = options.currentSnapshot || created || !bareQuote
    ? await nameFromListingQuote(ticker, store, dataProvider, bareQuote, snapshot?.acceptsIssuer)
    : { ticker, quote: bareQuote };
  const saved = savedListingName(named.ticker);
  const others = resolved.otherListings?.map((key) => parsePublicTickerKey(key).exchange ?? key) ?? [];
  // Several companies' listings name the company it went to and theirs; one company's name its other venues.
  const venueNote = bareNote ?? (others.length > 0 && saved.exchange
    ? listingChoiceNote(listing.symbol, saved, await listingVenues(listing.symbol, deps).catch(logFailure("cli.ticker-resolution", "Read resolved ticker listing venues failed", [])))
      ?? chosenListingNote(listing.symbol, saved.exchange, others)
    : null);
  // A row search marks as delisted (UBSH, no venue, no quote) says so when its quote cannot.
  const listed = result.delisting;
  const listingEnd = snapshot?.listingEnd ?? recordedListingEnd(named.quote?.delisting) ?? recordedListingEnd(listed, result.withdrawal);
  const withdrawal = parseListingWithdrawal(result.withdrawal);
  const ended = (named.quote ? noLongerTradingNote(saved.label, named.quote) : null)
    ?? (withdrawal ? `${saved.label}: ${withdrawalLabel(withdrawal)}` : listed ? `${saved.label}: ${delistingLabel(listed)}` : null)
    ?? (listing.exchange ? null : await ownLineEnded(listing, saved.exchange, dataProvider));
  // Search listed it, so something trades there; its quote says whether that is the issuer that left.
  const current = named.quote ? tradingListing(named.quote) : { name: named.ticker.metadata.name };
  const found = await withChange({
    ticker: named.ticker,
    notes: [...read, venueNote, ended].filter((note): note is string => !!note),
    ended,
    ...(listingEnd ? { listingEnd } : {}),
    otherVenues: bareNote ? bareVenues : others,
    ...uncheckedIf(listing, named, ended),
  }, current);
  // A code its venue renamed, found as the line search sent with the code as an alias there, says what it was read
  // as: ROG.SW is Roche's ROP:SWX since SIX renamed it.
  const renamed = !!listing.exchange && normalizeTickerSymbol(result.symbol) !== listing.symbol
    && !!result.searchAliases?.some((alias) => normalizeTickerSymbol(alias) === listing.symbol);
  if (!renamed || found.readAs) return found;
  const readAs = `Read ${exchange ? listing.key : symbol.trim().toUpperCase()} as ${saved.label}.`;
  return { ...found, readAs, notes: [readAs, ...found.notes] };
}

/** Flags `noQuote` on unquoted equities/funds and `unchecked` when a bare/named quote check failed transiently. */
function uncheckedIf(
  listing: Pick<CliListing, "symbol" | "exchange" | "readAs">,
  read: { ticker: TickerRecord; failed?: true; missing?: true },
  ended: string | null = null,
): { unchecked?: true; noQuote?: true } {
  const kind = classifyInstrumentKind(read.ticker.metadata.assetCategory ?? "");
  if (read.missing && !ended && (kind === "equity" || kind === "fund")) return { noQuote: true };
  return read.failed && ((!listing.exchange && tickerChangeSymbol(listing.symbol)) || !!listing.readAs) ? { unchecked: true } : {};
}

/** Resolves an active quoted equity/fund directly from its own quote (skips named US venues unless `venueFromSearch`). */
async function listingOfOwnQuote(listing: CliListing, dataProvider: DataProvider, currentSnapshot = false): Promise<{ result: InstrumentSearchResult; quote: Quote } | null> {
  if (listing.sharedCode || kindFromListingSyntax(listing.key, listing.exchange)) return null;
  if (listing.exchange && isUsSymbolVenue(listing.exchange) && !listing.venueFromSearch) return null;
  let quote: Quote;
  try {
    quote = await dataProvider.getQuote(listing.request.symbol, listing.request.exchange);
  } catch (error) {
    if (!isNoProviderError(error)) logFailure("cli.ticker-resolution", "Quote listing before search failed")(error);
    return null;
  }
  const quoted = { symbol: quote.symbol ?? "", exchange: canonicalExchange(quote.listingExchangeName || quote.exchangeName) };
  const exchange = currentSnapshot ? snapshotListingKey(quoted)?.exchange : quoted.exchange;
  if (!exchange) return null;
  if (currentSnapshot ? !matchesSnapshotListing(listing, quoted, true)
    : (listing.exchange && exchange !== listing.exchange) || ![listing.symbol, listing.key].includes(normalizeTickerSymbol(quoted.symbol))) return null;
  if (!Number.isFinite(quote.price) || quote.price === 0 || !(quote.lastUpdated > 0)) return null;
  if (quote.delisting || noLongerTradingNote(listing.key, quote)) return null;
  if (UNLISTED_TYPES.has(quote.instrumentType?.trim().toUpperCase() ?? "")) return null;
  // Save new listings under TPEX only when a quote routed from the legacy TWSE alias to TPEX.
  const tradingExchange = quoteTradingExchange(quote);
  const resolvedExchange = !currentSnapshot && exchange === "TWSE" && tradingExchange === "TPEX" ? "TPEX" : exchange;
  const optionName = parseOptionTicker(listing.symbol) ? optionContractName(listing.symbol) : null;
  const quotedName = quote.name?.trim();
  return {
    quote,
    result: {
      providerId: dataProvider.id,
      symbol: listing.symbol,
      name: optionName && (!quotedName || quotedName.toUpperCase() === listing.symbol.toUpperCase())
        ? optionName
        : quotedName || listing.symbol,
      exchange: resolvedExchange,
      ...quote.currency ? { currency: quote.currency } : {},
      type: quote.instrumentType || (optionName || resolvedExchange === "OPTIONS" || resolvedExchange === "OPR" || resolvedExchange === "OPRA" ? "OPTION" : ""),
    },
  };
}

/** Checks if a bare US ticker's own quote ended on another US venue (e.g. OTC after NASDAQ delisting). */
async function ownLineEnded(listing: CliListing, venue: string, dataProvider: DataProvider): Promise<string | null> {
  if (!isUsSymbolVenue(venue)) return null;
  const quote = await dataProvider.getQuote(listing.request.symbol, listing.request.exchange).catch(() => {
    // Intentional ignore: with no quote of its own, the row search listed stands.
    return null;
  });
  const own = canonicalExchange(quote?.listingExchangeName || quote?.exchangeName);
  if (!quote || !own || own === venue || !isUsSymbolVenue(own) || normalizeTickerSymbol(quote.symbol ?? "") !== listing.symbol) return null;
  return noLongerTradingNote(listing.symbol, quote);
}

type ResolvedListing = Omit<CliTicker, "change" | "formerIssuer" | "coinNote" | "readAs" | "bareSymbol" | "otherVenues"> & { otherVenues?: string[] | null };

/** Attaches ticker-change/former-issuer notes (leading) and bare-coin warnings (trailing). */
async function describeResolution(
  listing: Pick<CliListing, "symbol" | "exchange" | "readAs">,
  lookup: TickerChangeLookup | null,
  resolved: ResolvedListing,
  current: CurrentListing | null | undefined,
  graceMs?: number,
): Promise<CliTicker> {
  const payload = await lookup?.settle(graceMs) ?? null;
  const change = describeTickerChange(listing.symbol, payload, current);
  const formerIssuer = describeFormerIssuer(listing.symbol, payload, current);
  const line = tickerChangeLine(change) ?? formerIssuer?.note;
  const coinNote = listing.exchange ? null : savedListingCoinNote(listing.symbol, resolved.ticker, { ended: !!resolved.ended });
  return { ...resolved, notes: [...line ? [line] : [], ...resolved.notes, ...coinNote ? [coinNote] : []], change, formerIssuer, coinNote,
    readAs: listing.readAs ?? null, bareSymbol: listing.exchange ? null : listing.symbol, otherVenues: resolved.otherVenues ?? null };
}

async function missingListingMessage(listing: CliListing, deps: ListingDeps): Promise<string> {
  const notTraded = await notTradedMessage(listing, deps);
  if (notTraded) return notTraded;
  const quote = await deps.dataProvider.getQuote(listing.request.symbol, listing.request.exchange).catch(logFailure("cli.ticker-resolution", "Read missing listing quote failed", null));
  const ended = quote ? noLongerTradingNote(listing.key, quote) : null;
  return ended ? `${ended}.` : `No ticker match found for "${listing.key}".`;
}

/** Refreshes a saved ticker's display name from its listing-matched quote (catalogue names can collide across venues). */
async function nameFromListingQuote(
  ticker: TickerRecord,
  store: AppTickerRepositoryPort,
  dataProvider: DataProvider,
  known: Quote | null,
  acceptsSnapshotIssuer?: (name: string | null) => boolean,
): Promise<{ ticker: TickerRecord; quote: Quote | null; failed?: true; missing?: true }> {
  const { metadata } = ticker;
  const savedExchange = portfolioExchange(metadata);
  if (savedExchange === null) return { ticker, quote: null };
  try {
    const quote = known ?? await dataProvider.getQuote(metadata.ticker, savedExchange);
    const name = quote.name?.trim();
    const quoteExchange = canonicalExchange(quote.listingExchangeName || quote.exchangeName);
    const tradingExchange = quoteTradingExchange(quote);
    const ownExchange = canonicalExchange(savedExchange);
    const isConfirmedTpexAlias = ownExchange === "TPEX" && quoteExchange === "TWSE" && tradingExchange === "TPEX";
    if (acceptsSnapshotIssuer) {
      const quoted = { symbol: quote.symbol ?? "", exchange: quoteExchange };
      if ((!snapshotListingKey(quoted)?.exchange && !quote.delisting) || !matchesSnapshotListing(savedListingName(ticker), quoted)
        || !acceptsSnapshotIssuer(name || null)) return { ticker, quote: null };
    } else if ((quoteExchange !== ownExchange && !isConfirmedTpexAlias) || (!quoteExchange && !quote.delisting)) return { ticker, quote: null };
    if (!name || name === metadata.name || (isLowQualityTickerName(name, metadata.ticker) && !isLowQualityTickerName(metadata.name, metadata.ticker))) return { ticker, quote };
    const named: TickerRecord = { ...ticker, metadata: { ...metadata, name } };
    await store.saveTicker(named);
    return { ticker: named, quote };
  } catch (error) {
    return { ticker, quote: null, ...quoteRefused(error) ? { failed: true as const } : isNoSourceAnswer(error) ? { missing: true as const } : {} };
  }
}

/** True for transient service refusals (408/429/503/network); false for clean misses, 4xx, or retried errors. */
function quoteRefused(error: unknown): boolean {
  if (isNoSourceAnswer(error)) return false;
  for (let current = error, depth = 0; current && typeof current === "object" && depth < 5; depth += 1) {
    if (current instanceof ApiRequestError) {
      const { status } = current;
      if (status === 408 || status === 429 || status === 503) return true;
      if (status !== undefined && status >= 400 && status < 500) return false;
      return !wasAskedTwice(current);
    }
    if (wasAskedTwice(current)) return false;
    current = (current as { failure?: unknown }).failure ?? (current as { cause?: unknown }).cause;
  }
  return true;
}

export type CliTickerResolution =
  | ({ input: string; error?: undefined } & CliTicker)
  | { input: string; ticker?: undefined; error: Error };

const RESOLVE_CONCURRENCY = 8;
const ANSWERED_CONCURRENCY = 100;
const RETRY_CONCURRENCY = 4;
const MARKET_OPERATION = /^(?:GET|POST) \/market\//;
/** Retry backoffs (first exceeds the 5s empty-search cache TTL) before marking entries `LookupUnansweredError`. */
const RETRY_WAITS_MS = [6_000, 15_000];

/** Tracks failed `/market/*` requests during batch resolution to decide whether misses warrant retries. */
function watchFailedRequests(): { count: () => number; stop: () => void } {
  const dispose = connectionHealth.hasSource(GLOOM_CLOUD_HTTP_CONNECTION_ID)
    ? null
    : connectionHealth.registerSource({ id: GLOOM_CLOUD_HTTP_CONNECTION_ID, name: "Gloom Cloud HTTP", kind: "api" });
  const failures = new Set<string>();
  const unsubscribe = connectionHealth.subscribe(() => {
    const failure = connectionHealth.getSnapshot().sources.find((source) => source.id === GLOOM_CLOUD_HTTP_CONNECTION_ID)?.lastError;
    if (failure && MARKET_OPERATION.test(failure.operation)) failures.add(`${failure.at}|${failure.latencyMs}|${failure.error ?? ""}`);
  });
  return { count: () => failures.size, stop: () => { unsubscribe(); dispose?.(); } };
}

/** Whether a lookup's failure may be the service refusing it, so a new look could answer: not one refused before any request. */
function mayBeRefusal(error: Error): boolean {
  return !(error instanceof NotASymbolError);
}

function lookUpTickers(
  symbols: readonly string[],
  concurrency: number,
  resolve: (symbol: string) => Promise<CliTicker>,
  looked?: () => void,
): Promise<CliTickerResolution[]> {
  return mapWithConcurrency(symbols, concurrency, async (input): Promise<CliTickerResolution> => {
    try {
      return { input, ...await resolve(input) };
    } catch (error) {
      return { input, error: error instanceof Error ? error : new Error(String(error)) };
    } finally {
      looked?.();
    }
  });
}

/**
 * Whether a lookup failed as busy: a search no source answered in time
 * ("Search is busy"), which gives up before its request fails, so the
 * requests the service failed do not count it.
 */
function busyLookup(entry: CliTickerResolution): boolean {
  return !!entry.error && (entry.error.message === SEARCH_BUSY_MESSAGE || isProviderBusy(entry.error));
}

/** Whether a lookup is to be made again while requests fail: one that failed as refused, or a match whose quote was refused. */
function lookAgain(entry: CliTickerResolution): boolean {
  return entry.error ? mayBeRefusal(entry.error) : entry.unchecked === true;
}

/**
 * What a symbol of a list asks the sources for, so the whole list's searches
 * and change lookups go out in batches first: a bare symbol searches its
 * spellings (`providerSearchQueries`); one with a venue, or read another way,
 * is searched as it always is.
 */
function listLookupPlan(input: string, exchange: string | undefined, currentSnapshot?: boolean): ListLookupPlan {
  // What cannot be a symbol is refused without a request.
  if (notASymbolError(input)) return { searches: [], changes: null };
  // A terminal's code abroad (`VOD LN`) is its listing as written: it asks only for its quote.
  const code = settledTerminalCode(input);
  // One on the US composite (`DISH US Equity`) is looked up as its bare symbol is, its venue and any move included:
  // its searches and change go in the first batches, not one small request each while the list waits its turn.
  if (code && !code.exchange && /^[A-Z0-9][A-Z0-9.-]{0,11}$/.test(code.symbol)) {
    return { searches: providerSearchQueries(code.symbol), changes: tickerChangeSymbol(code.symbol, code.exchange), quote: code.symbol };
  }
  if (code || unreadBloombergCode(input)) return { searches: [], changes: null };
  // A company's name searches what its reading searched (`readNameEntries`), answered by the same batch.
  if (isCompanyNameInput(input)) return { searches: companyNameQueries(input), changes: null };
  try {
    // GARAN.IS names its venue, as GARAN:BIST does: it is looked up as a named listing is.
    const listing = parseListingArg(input, exchange, { ownExchangeWins: true, listingSuffix: true, currentSnapshot });
    const searchable = !listing.exchange && /^[A-Z0-9][A-Z0-9.-]{0,11}$/.test(listing.symbol);
    // A named US venue (ZION:NASDAQ, as a company's name reads) is looked up by search (`listingOfOwnQuote`).
    const usVenue = !!listing.exchange && !listing.sharedCode && isUsSymbolVenue(listing.exchange);
    return {
      searches: searchable ? providerSearchQueries(listing.symbol) : usVenue ? providerSearchQueries(listing.key) : [],
      changes: tickerChangeSymbol(listing.symbol, listing.exchange),
      quote: searchable ? listing.symbol : null,
    };
  } catch {
    // Intentional ignore: an input that is not a listing fails its own lookup, which says why.
    return { searches: [], changes: null };
  }
}

/**
 * `resolveCliTicker` for a list of symbols, several at a time; a symbol that
 * fails gives its error without failing the rest. `--exchange` names the
 * venue of the symbols that do not name their own. Every symbol's change is
 * looked up and waited for, the searches and changes of the whole list in a
 * few batched requests first (`batchedListLookups`). "Not found" means search
 * found no listing: while the service refuses requests, the symbols that
 * failed are looked up again after a pause, and any it still did not answer
 * for fail with `LookupUnansweredError`. One that cannot be a symbol fails
 * with `NotASymbolError` at once: it is never asked for, looked up again or
 * waited for.
 */
export async function resolveTickersForCli(
  symbols: readonly string[],
  store: AppTickerRepositoryPort,
  dataProvider: DataProvider,
  exchange?: string,
  {
    retry,
    member,
    askWhenAmbiguous,
    currentSnapshot,
    onRetry,
    onProgress,
    retryWaitsMs = RETRY_WAITS_MS,
  }: Pick<CliTickerOptions, "member" | "retry" | "askWhenAmbiguous" | "currentSnapshot"> & {
    /** Told before each new look, with how many symbols and how long it waits first. */
    onRetry?: (count: number, waitMs: number) => void;
    /** Told (0, total) as the first look starts, then as each of its symbols is settled, with how many are and how many there are. */
    onProgress?: (looked: number, total: number) => void;
    retryWaitsMs?: readonly number[];
  } = {},
): Promise<CliTickerResolution[]> {
  const plans = new Map(symbols.map((input) => [input, listLookupPlan(input, exchange, currentSnapshot)] as const));
  let settled = 0;
  const progress = onProgress ? () => onProgress(++settled, symbols.length) : undefined;
  // Told before any answer, so a slow first answer is said to be awaited.
  onProgress?.(0, symbols.length);
  // Symbols every search and own quote of which the service answered in some look: one found nothing for is not
  // found, whatever it refused the others, so it is neither looked up again nor offered to try again.
  const told = new Set<string>();
  const notFound = (entry: CliTickerResolution) => entry.error instanceof TickerNotFoundError && told.has(entry.input);
  // Each look asks for its symbols' searches and changes in batches first.
  const look = async (inputs: readonly string[], concurrency: number, looked?: () => void): Promise<Map<string, CliTickerResolution>> => {
    const batched = await batchedListLookups(dataProvider, inputs.map((input) => plans.get(input)!));
    for (const input of inputs) if (batched.settled(plans.get(input)!)) told.add(input);
    const resolve = (symbol: string) => resolveCliTicker(symbol, store, batched.dataProvider, exchange, {
      retry, member, askWhenAmbiguous, currentSnapshot, ownExchangeWins: true, changeGraceMs: LOOKUP_TIMEOUT_MS,
    });
    // Symbols whose searches were answered ask only for quotes, which go out together; the rest ask as before.
    const answered = (input: string) => batched.answered(plans.get(input)!);
    return new Map((await Promise.all([
      lookUpTickers(inputs.filter(answered), ANSWERED_CONCURRENCY, resolve, looked),
      lookUpTickers(inputs.filter((input) => !answered(input)), concurrency, resolve, looked),
    ])).flat().map((entry) => [entry.input, entry] as const));
  };
  const failedRequests = watchFailedRequests();
  try {
    const looked = await look(symbols, RESOLVE_CONCURRENCY, progress);
    let lookups = symbols.map((input) => looked.get(input)!);
    let failing = failedRequests.count() > 0 || lookups.some(busyLookup);
    for (const waitMs of retryWaitsMs) {
      // A match whose quote was refused is looked at again too, so it gets the check a first look gives.
      const failed = lookups.filter((entry) => lookAgain(entry) && !notFound(entry)).map((entry) => entry.input);
      if (!failing || failed.length === 0) break;
      onRetry?.(failed.length, waitMs);
      await new Promise((resolveWait) => setTimeout(resolveWait, waitMs));
      const before = failedRequests.count();
      const again = await look(failed, RETRY_CONCURRENCY);
      lookups = lookups.map((entry) => again.get(entry.input) ?? entry);
      failing = failedRequests.count() > before || [...again.values()].some(busyLookup);
    }
    // A company's name typed as one word (Canon, ADVANTEST) that no listing trades as is read as `quote` reads it.
    if (!currentSnapshot) lookups = await withOneWordNames(lookups, store, dataProvider, { retry, member, askWhenAmbiguous });
    // One written as a name (Aeon) that went to another company's ticker is the company of that name.
    if (!currentSnapshot) lookups = await withTitleCaseNames(lookups, store, dataProvider, { retry, member, askWhenAmbiguous });
    if (!failing) return lookups;
    // Still refused after the last wait: a failure may only be the refusal, so none is called not found,
    // and a match whose quote was refused is not taken as trading.
    return lookups.map((entry) => lookAgain(entry) && !notFound(entry)
      ? { input: entry.input, error: new LookupUnansweredError(entry.input) }
      : entry);
  } finally {
    failedRequests.stop();
  }
}

const NAME_CONCURRENCY = 4;

/** Re-resolves unfound single-word inputs (`CANON`) as company names via `oneWordCompanyName`. */
async function withOneWordNames(
  lookups: CliTickerResolution[],
  store: AppTickerRepositoryPort,
  dataProvider: DataProvider,
  options: Pick<CliTickerOptions, "member" | "retry" | "askWhenAmbiguous">,
): Promise<CliTickerResolution[]> {
  const words = lookups.filter((entry) => entry.error instanceof TickerNotFoundError && !entry.error.successor && ONE_WORD.test(entry.input));
  if (words.length === 0) return lookups;
  const read = new Map((await mapWithConcurrency(words, NAME_CONCURRENCY, async (entry): Promise<CliTickerResolution> => {
    try {
      const named = await oneWordCompanyName(entry.input, { dataProvider });
      if (!named) return entry;
      const found = await resolveCliTicker(named.key, store, dataProvider, undefined, { ...options, ownExchangeWins: true, changeGraceMs: LOOKUP_TIMEOUT_MS });
      return { input: entry.input, ...found, readAs: named.readAs ?? found.readAs };
    } catch (error) {
      logFailure("cli.ticker-resolution", "Read a word as a company's name failed")(error);
      return entry;
    }
  })).map((entry) => [entry.input, entry] as const));
  return lookups.map((entry) => read.get(entry.input) ?? entry);
}

/** Re-resolves title-case company names (`Aeon`) that matched an unrelated ticker symbol. */
async function withTitleCaseNames(
  lookups: CliTickerResolution[],
  store: AppTickerRepositoryPort,
  dataProvider: DataProvider,
  options: Pick<CliTickerOptions, "member" | "retry" | "askWhenAmbiguous">,
): Promise<CliTickerResolution[]> {
  const words = lookups.filter((entry) => !entry.error && !entry.readAs && isTitleCaseWord(entry.input));
  if (words.length === 0) return lookups;
  const read = new Map((await mapWithConcurrency(words, NAME_CONCURRENCY, async (entry): Promise<CliTickerResolution> => {
    try {
      const named = await titleCaseCompanyName(entry.input, { symbol: entry.ticker!.metadata.ticker, name: entry.ticker!.metadata.name }, { dataProvider });
      if (!named) return entry;
      const found = await resolveCliTicker(named.key, store, dataProvider, undefined, { ...options, ownExchangeWins: true, changeGraceMs: LOOKUP_TIMEOUT_MS });
      return { input: entry.input, ...found, readAs: named.readAs ?? found.readAs };
    } catch (error) {
      // A name that cannot be read keeps the ticker the word went to.
      logFailure("cli.ticker-resolution", "Read a word written as a name failed")(error);
      return entry;
    }
  })).map((entry) => [entry.input, entry] as const));
  return lookups.map((entry) => read.get(entry.input) ?? entry);
}

/** A word that can be a company's name: letters, three and more, as a pasted name is (`Canon`, `ENEOS`). */
const ONE_WORD = /^\p{L}[\p{L}&'-]{2,}$/u;
