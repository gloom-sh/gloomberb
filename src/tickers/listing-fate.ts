import { logFailure } from "../utils/log-failure";
import type { DataProvider } from "../types/data-provider";
import type { CompanyProfile, ListingDelisting, PricePoint, Quote } from "../types/financials";
import { savedCopyAt } from "../data/saved-copies";
import { sameCompany } from "./company-name";
import type { TickerChanges } from "../types/ticker-changes";
import {
  describeFormerIssuer,
  describeTickerChange,
  movedAwayChange,
  quotedListing,
  startTickerChangeLookup,
  tickerChangeLine,
  tickerChangeSymbol,
  type CurrentListing,
  type FormerIssuer,
  type MovedTickerChange,
  type TickerChange,
  type TickerChangeLookup,
} from "./ticker-changes";
import { isQuoteBeforeLatestSession, isQuoteStaleForCurrentSession } from "../market-data/quotes/freshness";
import { formatMarketPriceWithCurrency, quoteFormatOptions } from "../market-data/market/format";
import { canonicalExchange, exchangeLabel, isUsListingExchange, parsePublicTickerKey, resolveExchangeTimeZone } from "../utils/exchanges";
import { zonedDateKey } from "../utils/zoned-date-time";
import { delistingLabel, parseListingDelisting, parseListingWithdrawal, withdrawalLabel } from "../market-data/quotes/delisting";
import { hongKongWorkingCode, listingSuffixVenue } from "../sources/listing-symbols";

export async function searchRecordedListingEnd(
  listing: { symbol: string; exchange?: string | null }, dataProvider: Pick<DataProvider, "search">,
): Promise<{ name: string; notice: string; state: "DELISTED" | "INACTIVE" } | null> {
  const venue = canonicalExchange(listing.exchange ?? undefined);
  const symbol = hongKongWorkingCode(listing.symbol, venue) ?? listing.symbol.toUpperCase();
  const rows = await dataProvider.search(venue ? `${symbol}:${venue}` : symbol)
    .catch(logFailure("tickers-listing-fate", "Could not read the recorded listing end", []));
  for (const row of rows) {
    const parsed = parsePublicTickerKey(row.symbol);
    const exchange = parsed.exchange || canonicalExchange(row.exchange);
    const suffix = listingSuffixVenue(parsed.symbol, exchange);
    const code = suffix?.symbol ?? parsed.symbol;
    if ((hongKongWorkingCode(code, exchange) ?? code).replaceAll("-", ".") !== symbol.replaceAll("-", ".")
      || (venue && venue !== exchange)) continue;
    const withdrawal = parseListingWithdrawal(row.withdrawal);
    if (withdrawal) return { name: row.name, notice: withdrawalLabel(withdrawal), state: "DELISTED" };
    const delisting = parseListingDelisting(row.delisting);
    if (delisting) return { name: row.name, notice: delistingLabel(delisting), state: delisting.status === "delisted" ? "DELISTED" : "INACTIVE" };
  }
  return null;
}

// Quote age past which a stale quote is treated as stopped trading rather than a quiet day.
const ENDED_AFTER_MS = 183 * 24 * 60 * 60_000;

/** Exchange-local last trade date when delisted or stale for >6 months; null otherwise. */
function endedTradingDate(quote: Quote, now = Date.now()): string | null {
  if (quote.delisting) return quote.delisting.lastTradeDate;
  const last = Math.max(...[quote.lastTradeTime, quote.lastUpdated].filter((time): time is number => Number.isFinite(time)));
  if (!(last > 0) || now - last < ENDED_AFTER_MS || !isQuoteStaleForCurrentSession(quote, now)) return null;
  return quoteDateKey(quote, last);
}

function quoteDateKey(quote: Quote, time: number): string {
  return zonedDateKey(time, resolveExchangeTimeZone(quote.listingExchangeName || quote.exchangeName) ?? "UTC");
}

/** Exchange-local date (`YYYY-MM-DD`) of a quote's `lastTradeTime` or `lastUpdated`, or null. */
export function lastTradeDate(quote: Quote): string | null {
  const last = [quote.lastTradeTime, quote.lastUpdated].find((time): time is number => typeof time === "number" && Number.isFinite(time) && time > 0);
  return last == null ? null : quoteDateKey(quote, last);
}

/** Active listing from `quote`, or null if missing or ended trading. */
export function tradingListing(quote: Quote | null | undefined, now = Date.now()): CurrentListing | null {
  return quote && !endedTradingDate(quote, now) ? quotedListing(quote) : null;
}

/** Delisted or inactive-since notice with last price for a stopped quote, or null. */
export function noLongerTradingNote(label: string, quote: Quote, now = Date.now()): string | null {
  const date = endedTradingDate(quote, now);
  if (!date) return null;
  const price = formatMarketPriceWithCurrency(quote.price, quote.currency, quoteFormatOptions(quote));
  return quote.delisting
    ? `${label}: ${delistingLabel(quote.delisting)} (last price ${price})`
    : `${label}: no longer trading since ${date} (last price ${price})`;
}

const NO_QUOTE_ENDED_AFTER_MS = 30 * 24 * 60 * 60_000;

/** Last trade date for an unquoted listing; `recorded` is true only with an explicit delisting record (else >30d bar gap). */
export interface NoQuoteLastTrade {
  date: string;
  recorded: boolean;
}

/** Infers `NoQuoteLastTrade` from delisting metadata or a >30d bar gap (ignoring cached fallback copies). */
export function noQuoteLastTraded(
  history: { points: readonly Pick<PricePoint, "date">[]; delisting?: ListingDelisting; savedCopyBehind?: true },
  now = Date.now(),
): NoQuoteLastTrade | null {
  if (history.delisting) return { date: history.delisting.lastTradeDate, recorded: true };
  if (history.savedCopyBehind || savedCopyAt(history) != null) return null;
  const newest = Math.max(...history.points.map((point) => new Date(point.date).getTime()).filter(Number.isFinite));
  return Number.isFinite(newest) && now - newest > NO_QUOTE_ENDED_AFTER_MS
    ? { date: new Date(newest).toISOString().slice(0, 10), recorded: false }
    : null;
}

export function noLongerListedNote(symbol: string, lastTraded: string): string {
  return `${symbol} last traded ${lastTraded}; no longer listed`;
}

export function noQuoteLastTradeNote(symbol: string, lastTrade: NoQuoteLastTrade): string {
  return lastTrade.recorded ? noLongerListedNote(symbol, lastTrade.date) : `${symbol}: no trades since ${lastTrade.date}`;
}

export interface ListingProfileEvidence {
  usLine: boolean;
  issuerNames?: readonly (string | null | undefined)[];
}

const US_COUNTRY = /^(?:us|usa|united states(?: of america)?)$/i;

/** Returns the foreign/unrelated issuer name when a profile under a stopped symbol belongs to another listing, else null. */
export function otherListingProfile(
  profile: Pick<CompanyProfile, "name" | "country"> | null | undefined,
  evidence: ListingProfileEvidence,
): string | null {
  const named = profile?.name?.trim() || null;
  const country = profile?.country?.trim() || null;
  const issuers = (evidence.issuerNames ?? []).flatMap((name) => name?.trim() ? [name.trim()] : []);
  const ownName = !!named && issuers.some((issuer) => sameCompany(issuer, named));
  const otherIssuer = !!named && issuers.length > 0 && !ownName;
  const abroad = evidence.usLine && !!country && !US_COUNTRY.test(country) && !ownName;
  if (!otherIssuer && !abroad) return null;
  return named ?? `a company domiciled in ${country}`;
}

export function otherListingProfileNote(symbol: string, other: string): string {
  return `The profile served under ${symbol} is another listing's (${other}), not shown.`;
}

/** Resolves a bare US symbol's exchange from quote metadata, defaulting to NYSE so foreign bars do not match. */
export async function usVenueOf(
  symbol: string,
  dataProvider: Pick<DataProvider, "getQuoteMetadata">,
): Promise<string> {
  const venue = (await dataProvider.getQuoteMetadata?.(symbol, "")
    .catch(logFailure("tickers-listing-fate", "Read a stopped listing's venue failed", null)))?.listingExchangeName;
  return venue && isUsListingExchange(venue) ? venue : "NYSE";
}

export interface NoQuoteEnding extends NoQuoteLastTrade {
  lastClose: number | null;
}

/** Fetches fresh 1M daily bars for an unquoted listing to determine last trade date and close (fails soft). */
export async function loadNoQuoteEnding(
  listing: { symbol: string; exchange?: string | null },
  dataProvider: Pick<DataProvider, "getPriceHistory" | "getPriceHistoryWithMetadata" | "getQuoteMetadata">,
  now = Date.now(),
): Promise<NoQuoteEnding | null> {
  try {
    const exchange = listing.exchange || await usVenueOf(listing.symbol, dataProvider);
    // Bypass cache so a bare-symbol foreign cache entry cannot answer for the venue.
    const history = dataProvider.getPriceHistoryWithMetadata
      ? await dataProvider.getPriceHistoryWithMetadata(listing.symbol, exchange, "1M", { cacheMode: "refresh" })
      : { points: await dataProvider.getPriceHistory(listing.symbol, exchange, "1M", { cacheMode: "refresh" }) };
    const lastTrade = noQuoteLastTraded(history, now);
    const close = history.points.at(-1)?.close;
    return lastTrade ? { ...lastTrade, lastClose: typeof close === "number" && Number.isFinite(close) ? close : null } : null;
  } catch (error) {
    logFailure("tickers-listing-fate", "Could not read a listing's last bars")(error);
    return null;
  }
}

export async function loadNoQuoteLastTraded(
  listing: { symbol: string; exchange?: string | null },
  dataProvider: Pick<DataProvider, "getPriceHistory" | "getPriceHistoryWithMetadata" | "getQuoteMetadata">,
  now = Date.now(),
): Promise<NoQuoteLastTrade | null> {
  const ending = await loadNoQuoteEnding(listing, dataProvider, now);
  return ending ? { date: ending.date, recorded: ending.recorded } : null;
}

/** Resolution of a symbol's trading status, ticker renames, delistings, and former-issuer mergers. */
export interface ListingFate {
  endedOn: string | null;
  change: TickerChange | null;
  /** Empty-state notice when nothing can be served (rename, delisting, or stopped-trading message). */
  note: string | null;
  /** Delisting notice carried alongside historical data up to the final session. */
  delisted?: string;
  /** Set when the issuer moved to a new symbol and nothing new lists here (prevents serving wrong-issuer data). */
  moved: MovedTickerChange | null;
  formerIssuer: FormerIssuer | null;
}

export function listingChangeLine(fate: Pick<ListingFate, "change" | "formerIssuer">): string | null {
  return tickerChangeLine(fate.change) ?? fate.formerIssuer?.note ?? null;
}

export const NO_FATE: ListingFate = { endedOn: null, change: null, note: null, moved: null, formerIssuer: null };
export const LATE_CHANGE_WAIT_MS = 2_000;
/** Max wait for an in-flight merger/change lookup once primary data has arrived. */
export const SUCCESSOR_CHANGE_WAIT_MS = 750;

const US_TIME_ZONES = new Set(["America/New_York", "America/Chicago"]);

/** True for known exchanges outside US time zones and US listing venues. */
export function isVenueAbroad(venue: string): boolean {
  const zone = resolveExchangeTimeZone(venue);
  return !!zone && !US_TIME_ZONES.has(zone) && !isUsListingExchange(venue);
}

/** Notice when a bare symbol resolved to a non-US exchange (e.g., `Z74` on SGX); null for explicit venues or US venues. */
export function bareListingNote(
  listing: { symbol: string; request: { exchange: string } },
  quote: Pick<Quote, "listingExchangeName" | "exchangeName" | "currency"> | null | undefined,
): string | null {
  if (listing.request.exchange || !quote || !/^[A-Z0-9]{1,10}$/.test(listing.symbol)) return null;
  const venue = canonicalExchange(quote.listingExchangeName || quote.exchangeName);
  if (!isVenueAbroad(venue)) return null;
  const unit = quote.currency?.trim();
  return `${listing.symbol} has no US listing; it trades on ${exchangeLabel(venue)}${unit ? `, in ${unit}` : ""}.`;
}

/** `ListingFate` from a listing's quote (null when it has none) and its ticker changes. */
export function describeListingFate(
  listing: { symbol: string; exchange?: string | null },
  quote: Quote | null,
  changes: TickerChanges | null,
  now = Date.now(),
): ListingFate {
  const symbol = listing.symbol.trim().toUpperCase();
  const endedOn = quote ? endedTradingDate(quote, now) : null;
  // A bare symbol read on a listing abroad (SXR8 -> XETRA) is not the US symbol the changes are of.
  const abroad = !!quote && !!bareListingNote({ symbol, request: { exchange: listing.exchange ?? "" } }, quote);
  const current = tradingListing(quote, now);
  const change = abroad ? null : describeTickerChange(symbol, changes, current);
  const delisted = quote?.delisting && !abroad ? `${symbol}: ${delistingLabel(quote.delisting)}` : undefined;
  const note = tickerChangeLine(change) ?? delisted ?? (endedOn ? `${symbol} stopped trading ${endedOn}; no history or options served` : null);
  const formerIssuer = abroad ? null : describeFormerIssuer(symbol, changes, current);
  return { endedOn, change, note, moved: quote ? movedAwayChange(change) : null, formerIssuer, ...(delisted ? { delisted } : {}) };
}

/** True when a quote missed a full session or ended long ago (the only lines eligible for moved-symbol lookups). */
export function lineMayHaveMoved(quote: Quote | null, now = Date.now()): boolean {
  return !!quote && (isQuoteBeforeLatestSession(quote, now) || endedTradingDate(quote, now) != null);
}

/** Loads quote + ticker-change fate (fails soft to `NO_FATE`); waits `LATE_CHANGE_WAIT_MS` for stopped lines or `graceMs` otherwise. */
export async function loadListingFate(
  listing: { symbol: string; exchange?: string | null; request?: { symbol: string; exchange: string } },
  dataProvider: Pick<DataProvider, "getQuote" | "getTickerChanges">,
  options: { quote?: Quote | null | Promise<Quote | null>; changes?: TickerChangeLookup; graceMs?: number } = {},
): Promise<ListingFate> {
  const request = listing.request ?? { symbol: listing.symbol, exchange: listing.exchange ?? "" };
  const lookup = options.changes ?? startTickerChangeLookup(dataProvider, listing.symbol, listing.exchange);
  try {
    const quote = await (options.quote !== undefined
      ? options.quote
      : dataProvider.getQuote(request.symbol, request.exchange).catch(logFailure("tickers-listing-fate", "Could not load listing fate quote", null)));
    const changes = await lookup.settle(!options.changes || lineMayHaveMoved(quote) ? LATE_CHANGE_WAIT_MS : options.graceMs);
    return describeListingFate(listing, quote, changes);
  } catch (error) {
    logFailure("tickers-listing-fate", "Could not resolve listing fate")(error);
    return NO_FATE;
  }
}

/** Pre-flight check for stopped US lines that moved to a new ticker (e.g., SQ -> XYZ); null for actively trading or non-US lines. */
export async function movedListing(
  listing: { symbol: string; exchange?: string | null },
  dataProvider: Pick<DataProvider, "getQuote" | "getTickerChanges">,
): Promise<MovedTickerChange | null> {
  if (!tickerChangeSymbol(listing.symbol, listing.exchange)) return null;
  const quote = await dataProvider.getQuote(listing.symbol, listing.exchange ?? "")
    .catch(logFailure("tickers-listing-fate", "Could not load a moved listing's quote", null));
  if (!lineMayHaveMoved(quote)) return null;
  return (await loadListingFate(listing, dataProvider, { quote })).moved;
}

export function movedListingNote(change: MovedTickerChange): string {
  return `${change.note}; showing ${change.tradesAs}.`;
}

/** Formats delisting, ticker-change, and pre-rename historical-bar notices for a report. */
export function listingFateNotes(fate: ListingFate, served: { served: boolean; firstDate?: string | null }): string[] {
  if (!served.served) return fate.note ? [fate.note] : [];
  const { change } = fate;
  const first = served.firstDate?.slice(0, 10);
  const earlier = change?.kind === "formerly" && first ? change.changes.filter((hop) => first < hop.date).map((hop) => hop.from) : [];
  return [
    fate.delisted ?? null,
    listingChangeLine(fate),
    earlier.length > 0 ? `Includes ${earlier.join("- and ")}-era bars: ${change!.note}` : null,
  ].filter((line): line is string => !!line);
}

/** Merges `listingFateNotes` with load errors (replacing empty-load errors with fate notes, or throwing `MovedSymbolError`). */
export function listingFateReport(
  fate: ListingFate,
  served: { served: boolean; firstDate?: string | null },
  errors: readonly string[],
): { notes: string[]; errors: string[] } {
  if (fate.moved) throw new MovedSymbolError(fate.moved);
  const notes = listingFateNotes(fate, served);
  return { notes, errors: !served.served && notes.length > 0 ? [] : [...errors] };
}

/** Produces an empty-report message from `listingFateReport` when nothing was served. */
export function listingFateEmpty(fate: ListingFate, errors: readonly string[]): { empty?: string; errors: string[] } {
  const report = listingFateReport(fate, { served: false }, errors);
  return report.notes.length ? { empty: report.notes.join(" "), errors: report.errors } : { errors: report.errors };
}

/** Thrown when a requested symbol's issuer moved away and nothing new trades under it. */
export class MovedSymbolError extends Error {
  constructor(readonly change: MovedTickerChange) {
    super(change.note);
    this.name = "MovedSymbolError";
  }
}

/** Normalizes a public instrument into `{ symbol, exchange }` for fate checks; null for broker contracts. */
export function fateListing(instrument: {
  symbol: string;
  exchange?: string | null;
  brokerId?: string;
  instrument?: unknown;
}): { symbol: string; exchange: string } | null {
  if (instrument.brokerId || instrument.instrument) return null;
  const key = parsePublicTickerKey(instrument.symbol);
  return { symbol: key.symbol, exchange: key.exchange ?? instrument.exchange ?? "" };
}

/** Pane gate: serve immediately, wait for quote/change disambiguation on stopped/moved lines, or show moved-symbol notice. */
export type ListingFateGate =
  | { kind: "serve" }
  | { kind: "wait" }
  | { kind: "moved"; change: MovedTickerChange };

const SERVE: ListingFateGate = { kind: "serve" };
const WAIT: ListingFateGate = { kind: "wait" };

/** Evaluates `ListingFateGate` from in-flight (`undefined`) or settled (`null`/value) `quote` and `changes`. */
export function listingFateGate(
  listing: { symbol: string; exchange?: string | null },
  { quote, changes }: { quote: Quote | null | undefined; changes: TickerChanges | null | undefined },
  now = Date.now(),
): ListingFateGate {
  if (changes === undefined) return quote && endedTradingDate(quote, now) ? WAIT : SERVE;
  if (!changes?.moved) return SERVE;
  if (quote === undefined) return movedAwayChange(describeTickerChange(listing.symbol, changes)) ? WAIT : SERVE;
  const { moved } = describeListingFate(listing, quote, changes, now);
  return moved ? { kind: "moved", change: moved } : SERVE;
}
