import { hasUsablePriceHistory } from "../../utils/price-history";
import { ApiRequestError, isTransientFailure } from "../../api-client/errors";
import { savedCopyAt } from "../../data/saved-copies";
import { isTransientSourceFailure, type QuoteFailureEvidence, type rateLimitHint } from "../../sources/provider-errors";
import type { PricePoint, Quote, TickerFinancials } from "../../types/financials";
import { hasFreshQuoteForCurrentSession, isQuoteStaleForCurrentSession } from "../quotes/freshness";
import {
  advancesMidpointWithdrawal, behindBook, isEarlierQuote, isUnpricedWithdrawal,
  midpointCutoff, recordBook, type MidpointBooks, type MidpointCutoff,
} from "../quotes/overnight-order";
import { rememberTickListing } from "../quotes/tick-listing";
import type { InstrumentRef } from "../request-types";
import type { ProviderAttempt, ProviderReasonCode, QueryEntry } from "../result-types";
import { resolveEntryData } from "../selectors";

const EMPTY_MESSAGE = "No data available";
const EXPECTED_EMPTY = /no data|not found|delisted|unavailable|unsupported/i;
export const SNAPSHOT_CACHE_TTL_MS = 5 * 60_000;
/** How long a failed or empty snapshot answer stands before an unforced load asks again. */
export const SNAPSHOT_FAILURE_RETRY_MS = 2 * 60_000;
export const CHART_CACHE_TTL_MS = 10 * 60_000;
export const OPTIONS_CACHE_TTL_MS = 10 * 60_000;
export const SEC_FILINGS_CACHE_TTL_MS = 10 * 60_000;
export const SEC_CONTENT_CACHE_TTL_MS = 24 * 60 * 60_000;
export const ARTICLE_SUMMARY_CACHE_TTL_MS = 24 * 60 * 60_000;
export const FX_CACHE_TTL_MS = 30 * 60_000;

export function classifyError(error: unknown): { reasonCode: ProviderReasonCode; message: string; httpStatus?: number } {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const reasonCode = reasonCodeOf(message);
  // The service's own HTTP answer rides along, so a reader can tell its 404 (nothing under the key asked) from a
  // failure to answer whose message reads alike ("Service unavailable" is a 503).
  const httpStatus = error instanceof ApiRequestError ? error.status : undefined;
  return httpStatus == null ? { reasonCode, message } : { reasonCode, message, httpStatus };
}

function reasonCodeOf(message: string): ProviderReasonCode {
  if (/timeout|timed out/i.test(message)) return "TIMEOUT";
  if (/unsupported/i.test(message)) return "UNSUPPORTED_RANGE";
  if (/mapping|symbol/i.test(message)) return "BAD_MAPPING";
  if (/not found|no data|unavailable|delisted/i.test(message)) return "NOT_FOUND";
  return "UPSTREAM_ERROR";
}

/**
 * How a load that threw is recorded: `retryable_error` for a failure asking again may get past (no
 * connection, a timeout, 429, a 5xx: `isTransientFailure`), including the router's answer that no source served it because one timed out (`isTransientSourceFailure`), whose kept data is then a saved copy (`savedCopyEntryAt`), and `fatal_error` for any other.
 */
export function errorStatus(error: unknown): "retryable_error" | "fatal_error" {
  return isTransientFailure(error) || isTransientSourceFailure(error) ? "retryable_error" : "fatal_error";
}

/** As `errorStatus`, with an answer that there is nothing (no data, not found) recorded as `empty`. */
export function failureStatus(error: unknown, classified: { message: string }): ProviderAttempt["status"] {
  const status = errorStatus(error);
  return status === "fatal_error" && EXPECTED_EMPTY.test(classified.message) ? "empty" : status;
}

export function hasFreshEntryData<T>(entry: QueryEntry<T>, ttlMs: number, now = Date.now()): boolean {
  if (entry.savedCopyAt != null || resolveEntryData(entry) == null) return false;
  return entry.fetchedAt != null && now - entry.fetchedAt < ttlMs;
}

/** The last request for this entry failed or came back empty a moment ago. */
export function hasRecentFailedAttempt<T>(entry: QueryEntry<T>, retryAfterMs: number, now = Date.now(), since = 0): boolean {
  const attempt = entry.attempts.at(-1);
  return !!attempt && attempt.status !== "success" && attempt.status !== "partial"
    && attempt.finishedAt > since && now - attempt.finishedAt < retryAfterMs;
}

/**
 * A load of this entry failed (its last request errored), rather than answering, empty or not: what an
 * outage leaves behind, and what is asked again once the service answers.
 */
export function hasFailedLoad<T>(entry: QueryEntry<T>): boolean {
  const status = entry.attempts.at(-1)?.status;
  if (status === "fatal_error" || status === "retryable_error") return true;
  return entry.phase === "error" && status !== "empty" && status !== "unsupported";
}

/**
 * Whether the saved copy an entry shows still waits for its refresh, which runs or has yet to start. One that settled
 * and left the copy in place failed, whether or not its answer says so, and asking again does not take that back.
 */
export function awaitsRefresh(entry: QueryEntry<unknown> | null | undefined): boolean {
  return !!entry && entry.error == null && !entry.refreshFailed
    && (entry.phase === "loading" || entry.phase === "refreshing" || entry.attempts.length === 0);
}

/** The last load of this entry failed, or answered with the saved copy it already showed. */
function lastLoadFailed(entry: QueryEntry<unknown>): boolean {
  return entry.refreshFailed === true || entry.error != null
    || (entry.attempts.length > 0 && (entry.savedCopyAt != null || savedCopyAt(resolveEntryData(entry)) != null));
}

export function hasFreshReadyEntry<T>(entry: QueryEntry<T>, ttlMs: number, now = Date.now()): boolean {
  return entry.savedCopyAt == null && entry.phase === "ready" && entry.fetchedAt != null && now - entry.fetchedAt < ttlMs;
}

export function hasFreshQuoteEntry(
  entry: QueryEntry<Quote>,
  instrument: InstrumentRef,
  ttlMs: number,
  now = Date.now(),
): boolean {
  const quote = resolveEntryData(entry);
  if (entry.savedCopyAt != null || !quote || entry.fetchedAt == null || now - entry.fetchedAt >= ttlMs) return false;
  const quoteForFreshness = instrument.exchange && !quote.listingExchangeName && !quote.exchangeName
    ? { ...quote, listingExchangeName: instrument.exchange }
    : quote;
  return !isQuoteStaleForCurrentSession(quoteForFreshness, now);
}

export function createAttempt(
  providerId: string,
  startedAt: number,
  status: ProviderAttempt["status"],
  reasonCode?: ProviderReasonCode,
  message?: string,
): ProviderAttempt {
  const finishedAt = Date.now();
  return {
    providerId,
    status,
    startedAt,
    finishedAt,
    latencyMs: Math.max(0, finishedAt - startedAt),
    reasonCode,
    message,
  };
}

export function loadingEntry<T>(current: QueryEntry<T>): QueryEntry<T> {
  return {
    ...current,
    phase: current.lastGoodData || current.data ? "refreshing" : "loading",
    ...(lastLoadFailed(current) ? { refreshFailed: true as const } : {}),
    error: null,
    attempts: [],
  };
}

export function readyEntry<T>(
  current: QueryEntry<T>,
  data: T | null,
  source: string,
  attempts: ProviderAttempt[],
  options: { keepLastGoodOnEmpty?: boolean } = {},
): QueryEntry<T> {
  const resolvedData = data ?? (options.keepLastGoodOnEmpty ? current.lastGoodData : null);
  return {
    phase: "ready",
    data,
    lastGoodData: resolvedData,
    source,
    fetchedAt: Date.now(),
    staleAt: null,
    error: data == null ? { reasonCode: "NO_DATA", message: EMPTY_MESSAGE } : null,
    attempts,
  };
}

/** Keep all-missing observation dates while marking price coverage unavailable. */
export function readyChartEntry(
  current: QueryEntry<PricePoint[]>, data: PricePoint[] | null, source: string, attempts: ProviderAttempt[],
  history?: QueryEntry<PricePoint[]>["history"],
): QueryEntry<PricePoint[]> {
  const entry = readyEntry(current, data, source, attempts, { keepLastGoodOnEmpty: true });
  if (data == null && current.lastGoodData != null) {
    return { ...entry, source: current.source, fetchedAt: current.fetchedAt, savedCopyAt: current.savedCopyAt, staleAt: current.staleAt,
      history: current.history };
  }
  return { ...entry, ...(history ? { history } : {}),
    ...(data && !hasUsablePriceHistory(data) ? { error: { reasonCode: "NO_DATA", message: EMPTY_MESSAGE } } : {}) };
}

/** A request can resolve after the stream has already delivered a later tick for the same key. */
export function heldQuoteSupersedes(current: QueryEntry<Quote>, incoming: Quote, now = Date.now()): Quote | null {
  const held = current.data ?? current.lastGoodData;
  if (current.savedCopyAt != null || !held || held === incoming) return null;
  if (!Number.isFinite(held.lastUpdated) || !Number.isFinite(incoming.lastUpdated)) return null;
  if (!isEarlierQuote(incoming, held)) return null;
  return isQuoteStaleForCurrentSession(held, now) ? null : held;
}

// Loading and failure entries spread this private metadata. It never
// contributes a display price or travels with a saved quote.
const midpointBooks = Symbol("midpointBooks");
type QuoteEntry = QueryEntry<Quote> & { [midpointBooks]?: MidpointBooks };

export function quoteBooks(entry: QuoteEntry): MidpointBooks | undefined {
  if (entry[midpointBooks]) return entry[midpointBooks];
  const held = resolveEntryData(entry);
  return held ? recordBook(undefined, held) : undefined;
}

function withBooks(entry: QuoteEntry, books: MidpointBooks | undefined): QuoteEntry {
  return books && books !== entry[midpointBooks] ? { ...entry, [midpointBooks]: books } : entry;
}

/** An earlier listing may have recovered before a different price closed
 * the frame. Its new lower bound still applies on the next frame. */
export function withRecoveredBooks(entry: QuoteEntry, batch: MidpointBooks<Quote>): QuoteEntry {
  const held = quoteBooks(entry);
  let next: Map<string, MidpointCutoff> | undefined;
  for (const [key, book] of batch) {
    if (book.withdrawn || (held?.get(key)?.bookTime ?? -Infinity) >= book.bookTime) continue;
    (next ??= new Map(held)).set(key, book);
  }
  return next ? withBooks(entry, next) : entry;
}

export function readyQuoteEntry(
  current: QuoteEntry,
  quote: Quote,
  source: string,
  attempts: ProviderAttempt[],
  options: { keepNewerHeldQuote?: boolean; acceptLastKnown?: boolean; snapshot?: boolean } = {},
): QueryEntry<Quote> {
  const books = quoteBooks(current);
  const previous = resolveEntryData(current);
  if (behindBook(quote, midpointCutoff(books, quote))) {
    if (!options.acceptLastKnown) return current;
    return previous ? { ...current, phase: "ready", error: null, attempts }
      : withBooks(readyEntry<Quote>(current, null, source, attempts), books);
  }
  if (isUnpricedWithdrawal(quote)) {
    // Losing a midpoint on one feed leaves a trade or another feed's
    // price standing. Record the cutoff even when no price changes.
    const updated = recordBook(books, quote);
    if (previous && !advancesMidpointWithdrawal(quote, previous)) {
      return withBooks(options.acceptLastKnown ? { ...current, phase: "ready", error: null, attempts } : current, updated);
    }
    // The last execution can still be shown. Its freshness and any stale
    // copy made for display are independent of the withdrawn book.
    if (previous && !quote.stale) {
      return withBooks(readyPriceEntry(current, quote, source, attempts, options), updated);
    }
    return withBooks(readyEntry(current, previous ? quote : null, source, attempts), updated);
  }
  const entry = options.snapshot ? readyEntry(current, quote, source, attempts)
    : readyPriceEntry(current, quote, source, attempts, options);
  return withBooks(entry, entry.data === quote ? recordBook(books, quote) : books);
}

function readyPriceEntry(
  current: QueryEntry<Quote>, quote: Quote, source: string, attempts: ProviderAttempt[],
  options: { keepNewerHeldQuote?: boolean; acceptLastKnown?: boolean },
): QueryEntry<Quote> {
  const held = options.keepNewerHeldQuote ? heldQuoteSupersedes(current, quote) : null;
  if (held) {
    return readyEntry(current, held, current.source ?? source, attempts, { keepLastGoodOnEmpty: true });
  }
  const savedAt = savedCopyAt(quote);
  if (savedAt != null) {
    return { ...readyEntry(current, quote, source, attempts), fetchedAt: savedAt, savedCopyAt: savedAt, staleAt: 0 };
  }
  if (isQuoteStaleForCurrentSession(quote)) {
    // An overnight midpoint this quote takes back is no current price.
    const standing = [current.data, current.lastGoodData].filter((held) => held && !advancesMidpointWithdrawal(quote, held));
    const withdraws = standing.length === 0 && resolveEntryData(current) != null;
    // A request answers with a stale quote only when no source has a current one (`acceptLastKnown`).
    if ((options.acceptLastKnown || withdraws) && !hasFreshQuoteForCurrentSession(standing)) {
      const stale = { ...quote, stale: true };
      rememberTickListing(stale, quote);
      return readyEntry(current, stale, source, attempts, { keepLastGoodOnEmpty: true });
    }
    // A discarded frame must not empty the entry or renew the held price's receipt time.
    const previous = resolveEntryData(current);
    if (!previous) return readyEntry(current, null, source, attempts);
    if (!options.acceptLastKnown) return current;
    return { ...current, phase: "ready", data: previous, error: null, attempts };
  }
  return readyEntry(current, quote, source, attempts, { keepLastGoodOnEmpty: true });
}

export function errorEntry<T>(current: QueryEntry<T>, attempt: ProviderAttempt, httpStatus?: number): QueryEntry<T> {
  const discard = current.savedCopyAt != null && (attempt.status === "fatal_error" || attempt.status === "empty");
  const data = discard ? null : current.lastGoodData;
  return {
    ...current,
    phase: data ? "ready" : "error",
    data,
    lastGoodData: data,
    ...(discard ? { savedCopyAt: undefined, fetchedAt: null, staleAt: null } : {}),
    error: {
      reasonCode: attempt.reasonCode ?? "UPSTREAM_ERROR",
      message: attempt.message ?? EMPTY_MESSAGE,
      ...(httpStatus != null ? { httpStatus } : {}),
    },
    attempts: [attempt],
  };
}

// Keep the retry hint local to this answer, just like the quote failure kind.
// A message copied across a bridge cannot establish a rate limit by itself.
type QueryFailure = NonNullable<QueryEntry<unknown>["error"]>;
const rateLimits = new WeakMap<QueryFailure, NonNullable<ReturnType<typeof rateLimitHint>>>();

export function entryRateLimit(error: QueryFailure) {
  return rateLimits.get(error);
}

export function marketErrorEntry<T>(current: QueryEntry<T>, attempt: ProviderAttempt, evidence: QuoteFailureEvidence | undefined): QueryEntry<T> {
  const entry = errorEntry(current, attempt);
  if (entry.error && evidence?.kind === "limited") rateLimits.set(entry.error, { retryAfterMs: evidence.retryAfterMs });
  return entry;
}

export function hasCachedSnapshotData(financials: TickerFinancials): boolean {
  return !!financials.profile
    || Object.keys(financials.fundamentals ?? {}).length > 0
    || financials.annualStatements.length > 0
    || financials.quarterlyStatements.length > 0;
}
