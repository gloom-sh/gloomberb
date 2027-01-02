import { isCliFailure } from "./errors";
import { isListingName, namedListings, verifiedAdd } from "./named-listings";
import { namesCounter } from "../tickers/search/listing-names";
import { LIST_FINANCIALS_CONCURRENCY, mapWithConcurrency } from "../utils/concurrency";
import { resolveCounterAdd } from "./counter-add";
import { formatTemplate } from "../i18n";
import type { DataProvider } from "../types/data-provider";
import type { TickerRecord } from "../types/ticker";
import { listingFields, listingVenues, savedListingName, type ListingChoice } from "./listing-arg";
import { StagedTickerRepository, type TickerSource } from "./staged-tickers";
import { symbolInputKey } from "./symbol-args";
import { describeSuggestion, isPlainNoMatch, suggestListings, suggestUsTicker } from "./listing-suggestion";
import { NotASymbolError } from "./symbol-cells";
import {
  CoinListingError,
  ListingChoiceError,
  LookupUnansweredError,
  resolveCliTicker,
  resolveTickersForCli,
  TickerNotFoundError,
  type CliTicker,
  type CliTickerOptions,
  type CliTickerResolution,
} from "./ticker-resolution";
import { isUsSymbolVenue, LOOKUP_TIMEOUT_MS, movedAwayChange, tickerChangeLine, tickerChangeSymbol, type MovedTickerChange } from "../tickers/ticker-changes";
import { isVenueAbroad } from "../tickers/listing-fate";
import { serviceMarkedOtherListing } from "../tickers/company-name-listing";
import { companyNameCase, sameCompany, shortCompanyName } from "../tickers/company-name";
import { listingSuffixCandidate, resolvedListingKey, tickerHasListingSuffix } from "../sources/listing-symbols";
import { canonicalExchange, exchangeLabel, isUsListingExchange, parsePublicTickerKey, resolveExchangeTimeZone, storedKeyListing } from "../utils/exchanges";
import { resolveTickerInstrumentKind } from "../tickers/instrument-kind";
import { futuresGenericListing, parseFuturesGeneric } from "../utils/futures-generic";
import { isProviderBusy, isRateLimited, isSourceFailure, isTransientServiceFailure } from "../sources/provider-errors";
import { isCurrencyPairListing } from "../utils/fx-market-hours";
import { isCurrencyCode } from "../utils/currency-pair";
import { logFailure } from "../utils/log-failure";

/** What became of one symbol of an add or remove. */
export type SymbolStatus =
  | "added" | "already_listed" | "removed" | "not_listed" | "not_found" | "needs_choice" | "failed" | "not_a_symbol" | "not_looked_up";

/** One symbol's line: the `--json` and `--csv` row, and a line of text. */
export interface SymbolRow extends Record<string, unknown> {
  /** The symbol as given. */
  input: string;
  status: SymbolStatus;
  /** The listing that was stored, SAN:EPA, as the single-symbol commands name it. */
  listing: string | null;
  symbol: string | null;
  exchange: string | null;
  name: string | null;
  /** Why a symbol was not found, added or removed. */
  message: string | null;
  /** What the single-symbol add says beside the listing: the venue a bare symbol went to, a listing that stopped trading. */
  notes: string | null;
  /** How the symbol was read, when not as typed: a company's name as the listing it names. */
  readAs?: string;
  /** A not-found symbol's nearest listing in search, as the line names it: `USDNGN=X (US Dollar/Nigerian Naira)`. Only when asked for and found. */
  suggestion?: string;
  /** A bare coin ticker read as something other than the coin (ETH as a fund, SOL as Solvay), and the pair to use instead. */
  hint: string | null;
  /** A bare symbol several companies list: the first listings to choose from, and how many there are in all. */
  choices?: readonly ListingChoice[];
  listingCount?: number;
  /** What became of a symbol that asks for a choice, as `search` says it: "NEP became XIFR on 2025-02-03". */
  successor?: string;
  /** The symbol the company that held the symbol trades as now (COF for DFS), when it moved or merged away. */
  tradesAs?: string | null;
  /** An added row's line saying that company moved or merged away, so the listing stored is another's. */
  changeNote?: string;
  /** A bare symbol added on its only listing, abroad: "GARAN has no US listing; it trades on BIST, in TRY." */
  abroad?: string;
}

export type Verb = "add" | "remove";

/** The outcomes that leave the list as asked, with how the summary counts them. */
const SETTLED: Record<Verb, ReadonlyArray<readonly [SymbolStatus, string]>> = {
  add: [["added", "added"], ["already_listed", "already in the list"]],
  remove: [["removed", "removed"], ["not_listed", "not in the list"]],
};

export function settled(row: SymbolRow, verb: Verb): boolean {
  return SETTLED[verb].some(([status]) => status === row.status);
}

export function listingRow(
  input: string,
  status: SymbolStatus,
  ticker: TickerRecord,
  { notes = [], ended = null, hint = null, readAs = null, extra = {} }: {
    notes?: string[]; ended?: string | null; hint?: string | null; readAs?: string | null; extra?: Record<string, unknown>;
  } = {},
): SymbolRow {
  return { input, status, ...listingFields(savedListingName(ticker, true)), message: ended, notes: notes.join("; ") || null, hint,
    ...readAs ? { readAs } : {}, ...extra };
}

/** The status a failure gives its row: not found, not a symbol, not looked up, or failed for its own reason. */
function failureStatus(error: Error): SymbolStatus {
  if (error instanceof TickerNotFoundError) return "not_found";
  if (error instanceof NotASymbolError) return "not_a_symbol";
  if (error instanceof LookupUnansweredError) return "not_looked_up";
  return "failed";
}

export function failedRow(input: string, error: Error, status: SymbolStatus = failureStatus(error)): SymbolRow {
  const hint = error instanceof CoinListingError ? error.hint : null;
  const choice = error instanceof ListingChoiceError
    ? { choices: error.choices, listingCount: error.listingCount, ...error.successor ? { successor: error.successor } : {} }
    : {};
  return { input, status, listing: null, symbol: null, exchange: null, name: null, message: error.message, notes: null, hint, ...choice };
}

/**
 * Why a row was not added or removed, as its line's parentheses say it: the listings to choose from
 * after a choice it asks for ("Choose an exchange for NEP: NEP:SET, NEP:XHAM"), and after them what became of the symbol.
 */
export function failedReason(row: SymbolRow, subject: string): string {
  const text = reason(row.message ?? "", subject);
  if (!row.choices?.length) return text;
  const more = (row.listingCount ?? row.choices.length) - row.choices.length;
  const listings = `${row.choices.map((choice) => choice.key).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
  return `${text}: ${listings}${row.successor ? `; ${row.successor}` : ""}`;
}

/** What a symbol's history says of the company that had it. */
interface SymbolHistory {
  /** Its line: "BRKL was Brookline Bancorp until 2025, now Beacon Financial: BBT". */
  note: string;
  /** The symbol that company trades as now. */
  successor: string | null;
  /** The day it left the symbol (YYYY-MM-DD). */
  left: string | null;
  /** Its name, when known. */
  company: string | null;
}

/** The history of a symbol's change or former issuer; null when it has neither. */
function successorOf(resolution: Pick<CliTicker, "change" | "formerIssuer">): SymbolHistory | null {
  const { change, formerIssuer } = resolution;
  const changeLine = tickerChangeLine(change);
  if (changeLine) return { note: changeLine, successor: change?.tradesAs ?? null, left: change?.changes[0]?.date ?? null, company: change?.issuer ?? null };
  return formerIssuer
    ? { note: formerIssuer.note, successor: formerIssuer.successor.symbol, left: formerIssuer.until, company: formerIssuer.name }
    : null;
}

/**
 * How recently another company may have left a symbol for its new holder to need a choice: a list kept
 * from then means that company.
 */
const RECENT_REUSE_MS = 2 * 365 * 24 * 60 * 60_000;

/**
 * Whether a listing trades outside the US: on a venue in another country's time zone (DFS:LSE), or, on
 * one the app cannot place, in another currency (GNTY:PSX in rupees).
 */
function isListedAbroad(ticker: TickerRecord): boolean {
  const venue = canonicalExchange(ticker.metadata.exchange);
  if (!venue || isCurrencyPairListing(ticker.metadata.ticker, venue)) return false;
  const zone = resolveExchangeTimeZone(venue);
  if (zone) return zone !== "UTC" && isVenueAbroad(venue);
  const currency = ticker.metadata.currency?.trim().toUpperCase();
  return !isUsSymbolVenue(venue) && !!currency && currency !== "USD";
}

/** A bare US-shaped symbol (JPM, BRK.B), not 7203 or RY.TO, which name a venue of their own. */
function bareUsShapedSymbol(resolution: Pick<CliTicker, "bareSymbol">): string | null {
  const symbol = resolution.bareSymbol;
  return symbol && tickerChangeSymbol(symbol) && !tickerHasListingSuffix(symbol) ? symbol : null;
}

type SymbolDeps = { store: TickerSource; dataProvider: DataProvider };

const NO_SAVED_ROWS = { loadTicker: async () => null, loadAllTickers: async () => [] };

/**
 * Whether a bare symbol also names a US listing: a US company had or has it (its change history: DFS
 * was Discover Financial Services), or it lists on a US venue, by the venues the lookup saw or, when it asked none (a saved row, read with no search), by search now, else by the symbol's own quote, which names its US line first.
 */
async function namesUsListing(resolution: CliTicker, deps: SymbolDeps): Promise<boolean> {
  if (resolution.change || resolution.formerIssuer) return true;
  if (resolution.otherVenues) return resolution.otherVenues.some((venue) => isUsSymbolVenue(venue));
  const symbol = resolution.bareSymbol!;
  // Search's listings, not the saved row it would answer with; none found (or search failed) says nothing.
  const venues = await listingVenues(symbol, { store: NO_SAVED_ROWS, dataProvider: deps.dataProvider })
    .catch(logFailure("cli.symbol-rows", "Read listing venues failed", []));
  if (venues.length > 0) return venues.some((venue) => isUsSymbolVenue(venue.exchange));
  const quote = await deps.dataProvider.getQuote(symbol, "").catch(logFailure("cli.symbol-rows", "Quote bare symbol failed", null));
  const venue = canonicalExchange(quote?.listingExchangeName || quote?.exchangeName);
  return !venue || isUsSymbolVenue(venue);
}

/**
 * Whether a bare symbol is stored on its listing abroad, still trading, and
 * that is all it names (`namesUsListing`): GARAN is added on BIST, saying so.
 */
async function listedOnlyAbroad(resolution: CliTicker, deps: SymbolDeps): Promise<boolean> {
  if (!bareUsShapedSymbol(resolution) || resolution.ended || !isListedAbroad(resolution.ticker)) return false;
  return !await namesUsListing(resolution, deps);
}

/** "GARAN has no US listing; it trades on BIST, in TRY.": the line an add says beside a symbol `listedOnlyAbroad`. */
function abroadOnlyNote(resolution: CliTicker): string {
  const { exchange, currency } = resolution.ticker.metadata;
  const unit = currency?.trim();
  return `${resolution.bareSymbol} has no US listing; it trades on ${exchangeLabel(exchange)}${unit ? `, in ${unit}` : ""}.`;
}

/**
 * What a bare symbol listed only abroad was more likely typed for: a currency (MXN, mixi Inc in
 * Stuttgart) or a US ticker one slip away (APPL, Aptus Pharma in Mumbai, for AAPL).
 */
async function meantInstead(symbol: string, deps: SymbolDeps): Promise<string | null> {
  if (symbol !== "USD" && /^[A-Z]{3}$/.test(symbol) && isCurrencyCode(symbol)) return `${symbol} is also a currency`;
  const suggestion = await suggestUsTicker(symbol, deps).catch(logFailure("cli.symbol-rows", "Suggest a US ticker failed", null));
  return suggestion ? `${symbol} is one slip from ${describeSuggestion(suggestion)}` : null;
}

/**
 * How a bare symbol matched abroad is settled: `abroad` when it is added
 * there, with its line, or `meant` when it is left for a choice as more
 * likely typed for something else. Both null for anything else, which
 * `choiceNeeded` decides.
 */
async function settleAbroad(resolution: CliTicker, deps: SymbolDeps): Promise<{ abroad: string | null; meant: string | null; onlyAbroad: boolean }> {
  if (!await listedOnlyAbroad(resolution, deps)) return { abroad: null, meant: null, onlyAbroad: false };
  const meant = await meantInstead(resolution.bareSymbol!, deps);
  if (meant) return { abroad: null, meant, onlyAbroad: true };
  // The listing the service names by the word, as `quote` says beside a minor line: "...; also 9432:JPX NTT, Inc.".
  const marked = await serviceMarkedOtherListing(deps.dataProvider, resolution.bareSymbol!, resolution.ticker.metadata.exchange ?? "")
    .catch(logFailure("cli.symbol-rows", "Read the listing a word names failed", null));
  const note = abroadOnlyNote(resolution);
  const also = marked ? `${note.replace(/\.$/, "")}; also ${marked.symbol}:${marked.exchange} ${marked.name}` : null;
  return { abroad: also ? /\.$/.test(also) ? also : `${also}.` : note, meant: null, onlyAbroad: true };
}

/** Whether a YYYY-MM-DD day is within `ms` before `now`. */
function within(day: string | null, ms: number, now: number): boolean {
  const at = day ? Date.parse(day.slice(0, 10)) : Number.NaN;
  return Number.isFinite(at) && now - at <= ms;
}

/**
 * Why a symbol of an add that named no exchange is not stored as it matched:
 * the listing found stopped trading (NYCB:NYSE), it is a listing abroad while
 * the symbol also names a US one (DFS Furniture's DFS:LSE for DFS, Discover's
 * old symbol) or was likely typed for something else (`meantInstead`: APPL
 * for AAPL), or the company that had the symbol left it in
 * the last two years (BRKL, Brookline Bancorp's until 2025, now a fund's). The message
 * leads with what became of the company that held the symbol, when the
 * symbol's history says ("DFS was Discover Financial Services until 2025, now
 * Capital One Financial: COF"), whose symbol now is the successor offered; the
 * match is offered too. Null for a match stored as it is: a trading US
 * listing whose symbol changed hands longer ago (its row says so) or never,
 * a listing abroad that is all the symbol names (GARAN:BIST for GARAN, said
 * with `abroadOnlyNote`), or one whose input named its exchange; coins,
 * perpetual markets and currency pairs, which trade in no one country, too.
 */
function choiceNeeded(
  input: string,
  resolution: CliTicker,
  { onlyAbroad, meant }: { onlyAbroad: boolean; meant: string | null },
  now = Date.now(),
): { message: string; successor: string | null } | null {
  const symbol = bareUsShapedSymbol(resolution);
  if (!symbol) {
    return !parsePublicTickerKey(symbolInputKey(input)).exchange && resolution.listingEnd && resolution.ended
      ? { message: resolution.ended, successor: null } : null;
  }
  const history = successorOf(resolution);
  const label = savedListingName(resolution.ticker).label;
  // A company that left lately: the match is another's, or that company's own line, still quoted.
  const recent = !!history?.successor && within(history.left, RECENT_REUSE_MS, now);
  const found = resolution.ended
    ?? (isListedAbroad(resolution.ticker) && (!onlyAbroad || meant)
      ? `${symbol} matched ${label}, a listing abroad${meant ? `; ${meant}` : ""}`
      : recent ? `${symbol} matched ${label}, ${sameCompany(resolution.ticker.metadata.name, history?.company) ? "that company's old line" : "another company's listing"}`
        : null);
  if (!found) return null;
  // The line stopped trading as its company moved on (Rite Aid to RADCQ): one line says both.
  const moved = resolution.ended ? movedAwayChange(resolution.change) : null;
  if (moved) return { message: stoppedTradingLine(symbol, moved, resolution.ticker.metadata.name), successor: moved.tradesAs };
  return { message: history ? `${history.note}; ${found}` : found, successor: history?.successor ?? null };
}

/**
 * Why a listing that cannot quote (`CliTicker.noQuote`: ZION:IEX, FRC:BMV) is
 * not stored as it matched, when the input did not name it: a bare symbol, or
 * a company's name read as it. What its company trades as now leads, when the
 * symbol's history says. A listing the input named is stored, its row saying
 * it has no quote (`quotelessNote`).
 */
function quotelessChoice(resolution: CliTicker): { message: string; successor: string | null } | null {
  if (!resolution.noQuote || (!resolution.bareSymbol && !resolution.readAs)) return null;
  const history = successorOf(resolution);
  const found = `${savedListingName(resolution.ticker).label} has no quote`;
  return { message: history ? `${history.note}; ${found}` : found, successor: history?.successor ?? null };
}

/** "no quote": what the row of a named listing that cannot quote (ZION:IEX) says, so it is never stored silently. */
function quotelessNote(resolution: CliTicker): string | null {
  return resolution.noQuote ? "no quote" : null;
}

/**
 * "Chesapeake Energy (CHK) stopped trading 2024-10-02, now EXE": a symbol
 * whose line ended as its company moved, named first by the listing's own
 * name as its quote gives it, else by the issuer the change names, when known.
 */
function stoppedTradingLine(symbol: string, moved: MovedTickerChange, name?: string | null): string {
  // Written as a name is, never in a feed's capitals ("CHESAPEAKE ENERGY CORP" is Chesapeake Energy).
  const own = name?.trim() && name.trim().toUpperCase() !== symbol.toUpperCase() ? shortCompanyName(companyNameCase(name.trim())) : null;
  const issuer = own ?? (moved.issuer ? companyNameCase(moved.issuer) : null);
  const who = issuer ? `${issuer} (${symbol})` : symbol;
  return `${who} stopped trading ${moved.changes[0]!.date}, now ${moved.tradesAs}`;
}

/** The plain no-match answer, which a "Not found" line already says. */
export const NO_MATCH = /^No ticker match found for /;

/**
 * "251 added, 5 already in the list, 43 not found: XXXXX, FAKE123; 3 need a
 * choice: DFS, PACW, FI; 2 not added: KHC, FITB; 1 repeat skipped." The first
 * count is always there, the others when there are any, and the symbols that
 * went nowhere are named so the list can be fixed.
 */
export function summarizeSymbolRows(rows: readonly SymbolRow[], verb: Verb, repeated: number, { names = Infinity, format = formatTemplate }: {
  /** The interactive add notice passes its translator. CLI output stays in English. */
  format?: typeof formatTemplate;
  /** The most symbols a group names, the rest counted (`and 12 more`): a notice has room for a few lines. */
  names?: number;
} = {}): string {
  // An entry that is no symbol, or was not looked up, is named as it was written: `$$$`, `philip morris intl`.
  const inputs = (status: SymbolStatus) => rows.filter((row) => row.status === status)
    .map((row) => status === "not_a_symbol" || status === "not_looked_up" ? row.input.trim() : symbolInputKey(row.input));
  const listed = (named: readonly string[], separator = ", ") => named.length > names
    ? format("{shown} and {count} more", { shown: named.slice(0, names).join(separator), count: named.length - names })
    : named.join(separator);
  const counts = SETTLED[verb]
    .map(([status, word], index) => ({ count: inputs(status).length, word, index }))
    .filter(({ count, index }) => index === 0 || count > 0)
    .map(({ count, word }) => format(`{count} ${word}`, { count }));
  const missing = inputs("not_found");
  if (missing.length > 0) counts.push(format("{count} not found: {symbols}", { count: missing.length, symbols: listed(missing) }));
  const groups = [counts.join(", ")];
  const choices = inputs("needs_choice");
  if (choices.length > 0) groups.push(format(choices.length === 1 ? "{count} needs a choice: {symbols}" : "{count} need a choice: {symbols}", { count: choices.length, symbols: listed(choices) }));
  const failed = inputs("failed");
  // Codes left for a choice of exchange that all list on one venue: the flag that adds them there.
  const shared = verb === "add" ? sharedExchangeChoice(rows) : null;
  const flag = shared
    ? format(shared.inputs.length === failed.length
      ? " (each lists on {exchange}: add them with --exchange {exchange})"
      : " ({count} of them list on {exchange}: add them with --exchange {exchange})",
      { count: shared.inputs.length, exchange: shared.exchange })
    : "";
  if (failed.length > 0) groups.push(format(verb === "add" ? "{count} not added: {symbols}" : "{count} not removed: {symbols}", { count: failed.length, symbols: listed(failed) }) + flag);
  const unanswered = inputs("not_looked_up");
  if (unanswered.length > 0) groups.push(format("{count} not looked up: {symbols}", { count: unanswered.length, symbols: listed(unanswered) }));
  const junk = inputs("not_a_symbol");
  if (junk.length > 0) {
    groups.push(format(junk.length === 1 ? "{count} not a symbol: {symbols}" : "{count} not symbols: {symbols}", {
      count: junk.length, symbols: listed(junk, junk.some((input) => input.includes(",")) ? "; " : ", "),
    }));
  }
  if (repeated > 0) groups.push(format(repeated === 1 ? "{count} repeat skipped" : "{count} repeats skipped", { count: repeated }));
  // An add names the rows that landed off the list's main venues, to check or name with their venue (BP:LSE).
  const off = verb === "add" ? offVenueSummary(rows, listed, format) : null;
  if (off) groups.push(off);
  return format("{summary}.", { summary: groups.join("; ") });
}

/** Rows a list must have before the venues most of them landed on are its main ones. */
const MAIN_VENUES_FROM = 10;
/** The share of a list's rows a venue holds to be one of its main venues. */
const MAIN_VENUE_SHARE = 0.1;

/**
 * The rows of an add that landed outside the venues most of the list is on: a
 * London and Tokyo book's BP on NYSE and NTT on Warsaw, which a bare symbol
 * or a name can land on. A symbol typed with its venue (DANGCEM:NGX) went
 * where it was asked to. Null for a short list, or one with no row off them.
 */
function offVenueRows(rows: readonly SymbolRow[]): { main: string[]; rows: SymbolRow[] } | null {
  const { main, landed } = mainVenues(rows);
  if (landed.length < MAIN_VENUES_FROM) return null;
  const off = landed.filter((row) => !main.includes(rowMarket(row)) && !typedWithItsVenue(row));
  return main.length > 0 && off.length > 0 ? { main, rows: off } : null;
}

/** Whether a row was typed with the venue it landed on (DANGCEM:NGX, DANGCEM.LG): asked for there, not landed there. */
function typedWithItsVenue(row: SymbolRow): boolean {
  const typed = symbolInputKey(row.input);
  const venue = parsePublicTickerKey(typed).exchange || listingSuffixCandidate(typed)?.exchange;
  return !!venue && rowMarket({ ...row, exchange: venue }) === rowMarket(row);
}

/** A pair or a coin has no venue to be off; the US exchanges are one market. */
function rowMarket(row: SymbolRow): string {
  return isUsListingExchange(row.exchange!) ? "US" : canonicalExchange(row.exchange!);
}

/** The rows of an add that landed on a venue, and the venues most of them did, the most first (`MAIN_VENUE_SHARE`). */
function mainVenues(rows: readonly SymbolRow[]): { main: string[]; landed: SymbolRow[] } {
  const landed = rows.filter((row) => (row.status === "added" || row.status === "already_listed") && row.exchange
    && !isCurrencyPairListing(row.symbol ?? undefined, row.exchange) && !UNVENUED.has(canonicalExchange(row.exchange)));
  const counts = new Map<string, number>();
  for (const row of landed) counts.set(rowMarket(row), (counts.get(rowMarket(row)) ?? 0) + 1);
  const main = [...counts].filter(([, count]) => count >= landed.length * MAIN_VENUE_SHARE).sort((a, b) => b[1] - a[1]).map(([venue]) => venue);
  return { main, landed };
}

/**
 * The one exchange the codes of an add left for a choice of exchange ("Choose an exchange for 8058: 8058:JPX,
 * 8058:HKEX") all list on, with those codes as typed: the list's main venue among the exchanges they share, else the
 * only one they share. `--exchange` with it adds them all there. Null for fewer than two such codes, or none shared.
 */
export function sharedExchangeChoice(rows: readonly SymbolRow[]): { exchange: string; inputs: string[] } | null {
  const asked = rows.filter((row) => row.status === "failed" && (row.choices?.length ?? 0) > 0 && !row.successor);
  if (asked.length < 2) return null;
  const venues = asked.map((row) => new Set(row.choices!.flatMap((choice) => {
    const exchange = parsePublicTickerKey(choice.key).exchange;
    return exchange ? [canonicalExchange(exchange)] : [];
  })));
  const shared = [...venues[0]!].filter((venue) => venues.every((set) => set.has(venue)));
  const exchange = mainVenues(rows).main.find((venue) => shared.includes(venue)) ?? (shared.length === 1 ? shared[0] : undefined);
  return exchange ? { exchange, inputs: asked.map((row) => symbolInputKey(row.input)) } : null;
}

/** Venues a row is on that are no market of listings: currencies, coins, perpetuals. */
const UNVENUED = new Set(["CCY", "CRYPTO", "FX"]);

/** "8 landed outside the list's main venues (LSE, JPX): BP:NYSE, NTT:WSE, ...", each as typed beside the listing it went to. */
function offVenueSummary(
  rows: readonly SymbolRow[],
  listed: (named: readonly string[]) => string,
  format: typeof formatTemplate,
): string | null {
  const off = offVenueRows(rows);
  if (!off) return null;
  const named = off.rows.map((row) => {
    const typed = symbolInputKey(row.input);
    return row.listing && typed !== row.listing ? format("{typed} as {listing}", { typed, listing: row.listing }) : row.listing ?? typed;
  });
  return format("{count} landed outside the list's main venues ({venues}): {symbols}", {
    count: off.rows.length, venues: off.main.join(", "), symbols: listed(named),
  });
}

/** A message in a line's parentheses, without the subject the line already names or its closing stop. */
export function reason(message: string, subject: string): string {
  const text = message.startsWith(`${subject}: `) ? message.slice(subject.length + 2) : message;
  return text.replace(/\.$/, "");
}

export interface BulkSymbolsOptions {
  symbols: readonly string[];
  exchange: string | undefined;
  store: TickerSource;
  /** Whether a saved row is in the list added to: its venues are where a bare symbol that read as a future is looked for first. */
  member?: (ticker: TickerRecord) => boolean;
  /** How long the list's venues have to answer for such a symbol; `LOOKUP_TIMEOUT_MS` (5 s) unless set. */
  venueWaitMs?: number;
}

/** A row that is a futures contract: a generic (ES3 on CME, the E-mini's third) or a dated or continuous one. */
function isFutureRow(ticker: TickerRecord): boolean {
  return resolveTickerInstrumentKind(ticker) === "future" || !!futuresGenericListing(ticker.metadata.ticker, ticker.metadata.exchange);
}

/**
 * The venues a list's listings trade on (its `members`, and the securities
 * `added` beside), other than the US's: SGX and HKEX for a book of DBS and
 * Tencent. Empty when the list holds a future, which makes a bare symbol's
 * future a fair reading.
 */
function listVenues(members: readonly TickerRecord[], added: readonly TickerRecord[] = []): string[] {
  if (members.some(isFutureRow)) return [];
  const venues = [...members, ...added.filter((ticker) => !isFutureRow(ticker))].flatMap((ticker) => {
    const { exchange } = storedKeyListing(ticker.metadata.ticker, ticker.metadata.exchange);
    const venue = canonicalExchange(exchange);
    return venue && !isUsListingExchange(venue) && !UNVENUED.has(venue) && !isCurrencyPairListing(ticker.metadata.ticker, venue) ? [venue] : [];
  });
  return [...new Set(venues)];
}

/**
 * A bare symbol a security could be listed as (ES3, D05), not a future's own
 * spelling: never a continuous symbol (ES=F), a dated contract (ESZ6, CLZ26),
 * a front generic (NQ1, ES1, how a future is typed) or a generic with a roll
 * or an adjustment (CL2F5, ES3R).
 */
function securityShaped(symbol: string): boolean {
  if (!/^[A-Z0-9]{1,6}$/.test(symbol)) return false;
  if (/^[A-Z0-9]{1,4}[FGHJKMNQUVXZ]\d{1,2}$/.test(symbol) && !/^\d+$/.test(symbol)) return false;
  const generic = parseFuturesGeneric(symbol);
  return !generic || (generic.position > 1 && generic.ticker === `${generic.prefix}${generic.position}`);
}

/** A lookup that did not answer (busy, timed out, at its request limit), which says nothing of whether the venue lists it. */
function unansweredLookup(error: unknown): boolean {
  return isProviderBusy(error) || isTransientServiceFailure(error) || isSourceFailure(error) || isRateLimited(error);
}

/**
 * A bare symbol that read as a future while the list's listings trade on a
 * venue that lists the symbol as a security is that listing: ES3 in a book
 * of DBS and OCBC on SGX is the Straits Times fund there, not the E-mini's
 * third generic on CME. The list's venues are asked at once, under one
 * deadline; one that is busy or does not answer in time makes the add ask
 * which is meant (`ListingChoiceError`) rather than guess another asset class.
 * Each venue's lookup is staged on its own and only the one kept is staged
 * for the commit, so a lookup that finishes late saves nothing.
 */
async function keepListVenue(
  lookup: CliTickerResolution,
  venues: readonly string[],
  { exchange, staged, dataProvider, retry, waitMs = LOOKUP_TIMEOUT_MS }: {
    exchange: string | undefined; staged: StagedTickerRepository; dataProvider: DataProvider; retry?: CliTickerOptions["retry"]; waitMs?: number;
  },
): Promise<CliTickerResolution> {
  if (lookup.error || exchange || venues.length === 0) return lookup;
  const typed = parsePublicTickerKey(symbolInputKey(lookup.input));
  if (typed.exchange || !securityShaped(typed.symbol.toUpperCase()) || !isFutureRow(lookup.ticker)) return lookup;
  const future = savedListingName(lookup.ticker);
  // Dropped first, so the venue's listing is saved under its own symbol (ES3:SGX as ES3, not ES3:XSES); an add of
  // the future after all saves it again.
  staged.discard(lookup.ticker.metadata.ticker);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), waitMs); });
  type Answer = { venue: string; key: string; layer: StagedTickerRepository; found: CliTicker | null; unanswered: boolean };
  const answers = await Promise.all(venues.map(async (venue): Promise<Answer> => {
    const key = `${typed.symbol}:${venue}`;
    const layer = new StagedTickerRepository(staged);
    const asked = resolveCliTicker(key, layer, dataProvider, undefined, { retry, changes: false }).then(
      (found) => ({ venue, key, layer, found, unanswered: false }),
      // Not listed there: the future stands. Busy or failed: the venue did not answer.
      (error: unknown) => ({ venue, key, layer, found: null, unanswered: unansweredLookup(error) }),
    );
    const answer = await Promise.race([asked, deadline]);
    return answer === "late" ? { venue, key, layer, found: null, unanswered: true } : answer;
  })).finally(() => clearTimeout(timer));
  const listed = answers.find((answer) => answer.found && !isFutureRow(answer.found.ticker));
  if (listed?.found) {
    // Only the listing kept is staged; the other venues' lookups, late ones included, are dropped.
    await listed.layer.commit();
    const note = `${typed.symbol} -> ${listed.venue}, the list's venue (not the ${future.exchange || "futures"} future)`;
    return { input: lookup.input, ...listed.found, notes: [note, ...listed.found.notes] };
  }
  const unanswered = answers.filter((answer) => answer.unanswered).map((answer) => answer.key);
  if (unanswered.length === 0) return lookup;
  const choices = [...unanswered.map((key) => ({ key, name: null })), { key: future.key, name: future.name }];
  return {
    input: lookup.input,
    error: new ListingChoiceError(
      `${typed.symbol} may be ${unanswered.join(" or ")}, on the list's venue, which did not answer, or the ${future.exchange || "futures"} future ${future.key}; name the listing`,
      choices.map((choice) => `  ${choice.key}${choice.name ? `  ${choice.name}` : ""}`).join("\n"),
      choices,
      choices.length,
      null,
    ),
  };
}

type AddTicker = (ticker: TickerRecord) => { changed: boolean; ticker: TickerRecord };

function memberListingKey({ metadata }: TickerRecord): string {
  return resolvedListingKey(metadata.ticker, metadata.exchange);
}

/** One symbol of an add, decided: its row, and the error it failed with, if it did. */
interface AddOutcome {
  row: SymbolRow;
  error: Error | null;
  ticker?: TickerRecord;
}

/**
 * What one looked-up symbol of an add comes to, the same for a list and a symbol alone: added (or
 * already there), left for a choice (`choiceNeeded`, or nothing lists under it while its company trades as another), or failed.
 */
async function settleAdd(
  input: string,
  lookup: CliTickerResolution,
  staged: StagedTickerRepository,
  dataProvider: DataProvider,
  add: AddTicker,
  added: Set<string>,
  members = new Map<string, TickerRecord>(),
): Promise<AddOutcome> {
  if (lookup.error) {
    const { error } = lookup;
    if (isCliFailure(error)) throw error;
    // Nothing lists as the symbol, but its company trades as another now: that is the choice.
    return error instanceof TickerNotFoundError && error.successor
      ? { row: { ...failedRow(input, error, "needs_choice"), tradesAs: error.successor }, error }
      : { row: failedRow(input, error), error };
  }
  const abroad = await settleAbroad(lookup, { store: staged, dataProvider });
  const choice = choiceNeeded(input, lookup, abroad) ?? quotelessChoice(lookup);
  if (choice) {
    // The lookup saved the listing it matched; one that is in no list of this run is not kept.
    if (!added.has(lookup.ticker.metadata.ticker)) staged.discard(lookup.ticker.metadata.ticker);
    return { row: listingRow(input, "needs_choice", lookup.ticker, {
      notes: lookup.notes, readAs: lookup.readAs, extra: { message: choice.message, tradesAs: choice.successor },
    }), error: null };
  }
  // Read back: an earlier symbol may have added this listing already.
  const key = memberListingKey(lookup.ticker);
  const lookedUpKey = lookup.ticker.metadata.ticker;
  // A list can contain both spellings. Its other member must not absorb an explicit add.
  const member = symbolInputKey(input) === lookedUpKey && parsePublicTickerKey(lookedUpKey).exchange
    ? lookup.ticker : members.get(key);
  const memberKey = member?.metadata.ticker;
  const current = await staged.loadTicker(memberKey ?? lookedUpKey) ?? member ?? lookup.ticker;
  let result: ReturnType<AddTicker>;
  try {
    result = add(current);
  } catch (caught) {
    const error = caught instanceof Error ? caught : new Error(String(caught));
    return { row: failedRow(input, error), error };
  }
  if (result.changed) await staged.saveTicker(result.ticker);
  if (memberKey && memberKey !== lookedUpKey && !added.has(lookedUpKey)) staged.discard(lookedUpKey);
  added.add(result.ticker.metadata.ticker);
  members.set(key, result.ticker);
  // Another company had the symbol: the row says which, and what it trades as now.
  const history = successorOf(lookup);
  const quoteless = quotelessNote(lookup);
  return { row: listingRow(input, result.changed ? "added" : "already_listed", result.ticker, {
    notes: quoteless ? [...lookup.notes, quoteless] : lookup.notes, ended: lookup.ended ?? quoteless, hint: lookup.coinNote, readAs: lookup.readAs,
    extra: { ...history ? { changeNote: history.note, tradesAs: history.successor } : {}, ...abroad.abroad ? { abroad: abroad.abroad } : {} },
  }), error: null, ticker: result.ticker };
}

/** Resolves the symbols several at a time and adds each that resolves. */
export async function addSymbols({
  symbols,
  exchange,
  store,
  dataProvider,
  reject,
  add,
  onRetry,
  onProgress,
  retry,
  askWhenAmbiguous,
  failure,
  suggest,
  dryRun = false,
  member,
  venueWaitMs,
  other,
}: BulkSymbolsOptions & {
  dataProvider: DataProvider;
  /** Adds an entry that is no one listing (a watchlist's `RSP/SPY`) and gives its row; null for one to look up as a symbol. */
  other?: (input: string) => Promise<SymbolRow | null>;
  /** Told when requests failed and the symbols that failed are about to be looked up again. */
  onRetry?: (count: number, waitMs: number) => void;
  /** Told as the symbols are looked up, with how many are and how many there are. */
  onProgress?: (looked: number, total: number) => void;
  /** The command that adds one listing, for the choices a failure names. */
  retry?: (key: string) => string;
  /** Why a symbol cannot be added before it is looked up, such as the cash line; null when it can. */
  reject?: (input: string) => Error | null;
  /** A bare symbol with several listings is not added to the first that has a quote: it fails with the choice. */
  askWhenAmbiguous?: boolean;
  /** Rewrites the error a symbol failed with before it is reported, to say it as the caller's own surface does. */
  failure?: (error: Error) => Error;
  /** A symbol search finds no listing for is given the nearest listing search knows, when it is a near match (USD_NGN, USDNGN=X). */
  suggest?: boolean;
  /** Work out every row but save nothing. */
  dryRun?: boolean;
  /** May throw to refuse the listing (an alias of a holding in two records); that symbol fails alone. */
  add: AddTicker;
}): Promise<SymbolRow[]> {
  const staged = new StagedTickerRepository(store);
  const rejected = new Map(symbols.map((input) => [input, reject?.(input) ?? null] as const));
  const members = member ? (await store.loadAllTickers()).filter(member) : [];
  const others = new Map<string, SymbolRow>();
  // One after another: a list holds a few at most, and each looks its own listings up.
  if (other) for (const input of symbols) {
    const row = rejected.get(input) ? null : await other(input);
    if (row) others.set(input, row);
  }
  const pending = symbols.filter((input) => !rejected.get(input) && !others.has(input));
  const counters: string[] = [];
  const regular: string[] = [];
  for (const input of pending) {
    if (await namesCounter(input)) counters.push(input);
    else regular.push(input);
  }
  const looked = await resolveTickersForCli(regular, staged, dataProvider, exchange, {
    member, onRetry, onProgress: (count) => onProgress?.(count, pending.length), retry, askWhenAmbiguous,
  });
  if (counters.length) {
    let count = looked.length;
    const verified = await mapWithConcurrency(counters, LIST_FINANCIALS_CONCURRENCY, async (input) => {
      const result = await resolveCounterAdd(input, staged, dataProvider, exchange);
      onProgress?.(++count, pending.length);
      return result;
    });
    looked.push(...verified);
  }
  // The list's venues, with those of the symbols added beside: a US, HKEX and SGX add keeps a bare ES3 on SGX.
  const venues = listVenues(members, looked.flatMap((resolution) => resolution.error ? [] : [resolution.ticker]));
  const resolutions = await Promise.all(looked.map((resolution) => keepListVenue(resolution, venues, { exchange, staged, dataProvider, retry, waitMs: venueWaitMs })));
  const resolved = new Map(resolutions.map((resolution) => [resolution.input, resolution] as const));
  const rows: SymbolRow[] = [];
  // Listings a symbol of this list was added to, which a later symbol's choice must not drop.
  const added = new Set<string>();
  const byListing = new Map(members.map((ticker) => [memberListingKey(ticker), ticker]));
  for (const input of symbols) {
    const settledRow = others.get(input);
    if (settledRow) {
      rows.push(settledRow);
      continue;
    }
    const refusal = rejected.get(input);
    const resolution = resolved.get(input);
    if (refusal || !resolution) {
      rows.push(failedRow(input, refusal ?? new Error("Not looked up.")));
      continue;
    }
    const { row } = await settleAdd(input, resolution, staged, dataProvider, add, added, byListing);
    rows.push(resolution.error && row.status !== "needs_choice" && failure ? failedRow(input, failure(resolution.error)) : row);
  }
  if (!dryRun) await staged.commit();
  return suggest ? withSuggestions(rows, staged, dataProvider) : rows;
}

/**
 * `resolveCliTicker` for a symbol a list takes outside an add (`portfolio position set`): a bare
 * symbol that read as a future keeps the list's venue, or asks, as an add does (`keepListVenue`).
 */
export async function resolveListTicker(
  symbol: string,
  { store, dataProvider, exchange, member }: { store: TickerSource; dataProvider: DataProvider; exchange: string | undefined; member: BulkSymbolsOptions["member"] },
): Promise<CliTicker> {
  const staged = new StagedTickerRepository(store);
  // Position and target writes need the same counter verification as membership adds.
  const looked: CliTickerResolution = await namesCounter(symbol)
    ? await resolveCounterAdd(symbol, staged, dataProvider, exchange)
    : { input: symbol, ...await resolveCliTicker(symbol, staged, dataProvider, exchange, { member }) };
  const members = member ? (await store.loadAllTickers()).filter(member) : [];
  const kept = await keepListVenue(looked, listVenues(members), { exchange, staged, dataProvider });
  if (kept.error) throw kept.error;
  await staged.commit();
  return kept;
}

async function resolveNamedAdd(
  input: string, store: TickerSource, dataProvider: DataProvider, exchange: string | undefined,
  target: { kind: "portfolio" | "watchlist"; id: string }, retry?: (key: string) => string,
): Promise<CliTickerResolution | null> {
  const tickers = new Map((await store.loadAllTickers()).map(row => [row.metadata.ticker, row]));
  const matches = await namedListings(input, tickers, dataProvider, exchange);
  if (!matches) return null;
  const { choices, exact } = matches;
  if (!exact) {
    const lines = choices.slice(0, 10).map(({ key, name, description, verify, disabled }) =>
      [key, name, verify?.type, verify?.currency, description, disabled ? "unavailable" : retry?.(key)].filter(Boolean).join(" · "));
    throw new ListingChoiceError(
      `Choose a listing for "${input}" (${choices.length} matches). Enter a code and exchange.`,
      lines.join("\n"), choices, choices.length, null,
    );
  }
  const choice = choices[0]!;
  const ticker = await verifiedAdd(choice, store, dataProvider, target.kind, target.id);
  if (!ticker) throw new Error(`Could not verify listing ${choice.key} for "${input}".`);
  return {
    input, ticker, readAs: input + " → " + choice.key, notes: [], ended: null, change: null,
    formerIssuer: null, coinNote: null, bareSymbol: null, otherVenues: null,
  };
}

/**
 * One symbol added as a symbol of a list is (`settleAdd`), for `watchlist add` and `portfolio add`
 * given one: a match a list would leave for a choice is left for it alone too, and nothing of it saved.
 */
export async function addSymbol(
  input: string,
  { exchange, store, dataProvider, reject, retry, dryRun = false, add, member, target }: {
    target?: { kind: "portfolio" | "watchlist"; id: string };
    exchange: string | undefined;
    store: TickerSource;
    dataProvider: DataProvider;
    reject?: (input: string) => Error | null;
    retry?: CliTickerOptions["retry"];
    dryRun?: boolean;
    add: AddTicker;
    member?: BulkSymbolsOptions["member"];
  },
): Promise<AddOutcome & { lookup: CliTicker | null }> {
  const refusal = reject?.(input);
  if (refusal) return { row: failedRow(input, refusal), error: refusal, lookup: null };
  const staged = new StagedTickerRepository(store);
  let lookup: CliTickerResolution;
  try {
    // A list waits for the symbol's history, which decides whether the match is stored; so does one symbol.
    if (await namesCounter(input)) {
      lookup = await resolveCounterAdd(input, staged, dataProvider, exchange);
    } else {
      const named = target && isListingName(input)
        ? await resolveNamedAdd(input, store, dataProvider, exchange, target, retry)
        : null;
      lookup = named ?? { input, ...await resolveCliTicker(input, staged, dataProvider, exchange, { member, retry, changeGraceMs: LOOKUP_TIMEOUT_MS }) };
    }
  } catch (caught) {
    lookup = { input, error: caught instanceof Error ? caught : new Error(String(caught)) };
  }
  const members = member ? (await store.loadAllTickers()).filter(member) : [];
  if (member) lookup = await keepListVenue(lookup, listVenues(members), { exchange, staged, dataProvider, retry });
  const outcome = await settleAdd(input, lookup, staged, dataProvider, add, new Set(), new Map(members.map((ticker) => [memberListingKey(ticker), ticker])));
  if (!dryRun) await staged.commit();
  return { ...outcome, lookup: lookup.error ? null : { ...lookup, ticker: outcome.ticker ?? lookup.ticker } };
}

/**
 * How a typed symbol the command bar adds on its own is decided, as a symbol of a pasted list is
 * (`settleAdd`): a needs-choice row when it would not be stored as it matched, else the row it would add, which says when it is listed only abroad; null when nothing was looked up.
 */
export async function typedSymbolChoice(input: string, store: TickerSource, dataProvider: DataProvider): Promise<SymbolRow | null> {
  const symbol = input.trim().toUpperCase();
  // Only a bare US-shaped symbol can need one (`choiceNeeded`); anything else is not looked up twice.
  if (!tickerChangeSymbol(symbol) || tickerHasListingSuffix(symbol)) return null;
  const staged = new StagedTickerRepository(store);
  let lookup: CliTickerResolution;
  try {
    lookup = { input: symbol, ...await resolveCliTicker(symbol, staged, dataProvider, undefined, { askWhenAmbiguous: true, changeGraceMs: LOOKUP_TIMEOUT_MS }) };
  } catch (caught) {
    lookup = { input: symbol, error: caught instanceof Error ? caught : new Error(String(caught)) };
  }
  const { row } = await settleAdd(symbol, lookup, staged, dataProvider, (ticker) => ({ changed: false, ticker }), new Set());
  return row;
}

/** The rows, each symbol search found no listing for with the nearest listing it did find, when that is a near match. */
async function withSuggestions(rows: SymbolRow[], store: StagedTickerRepository, dataProvider: DataProvider): Promise<SymbolRow[]> {
  const missing = rows.filter((row) => row.status === "not_found" && isPlainNoMatch(row.message));
  const suggestions = await suggestListings(missing.map((row) => row.input), { store, dataProvider });
  const byInput = new Map(missing.map((row, index) => [row, suggestions[index] ?? null] as const));
  return rows.map((row) => {
    const suggestion = byInput.get(row);
    return suggestion ? { ...row, suggestion: describeSuggestion(suggestion) } : row;
  });
}
