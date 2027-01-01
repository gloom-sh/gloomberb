import { hasUsablePriceHistory } from "../../utils/price-history";
import { ApiRequestError, isTransientFailure } from "../../api-client/errors";
import { savedCopyAt } from "../../data/saved-copies";
import { isTransientSourceFailure, rateLimitHint } from "../../sources/provider-errors";
import type { PricePoint, Quote, TickerFinancials } from "../../types/financials";
import { hasFreshQuoteForCurrentSession, isQuoteStaleForCurrentSession } from "../quotes/freshness";
import { advancesMidpointWithdrawal, isEarlierQuote, isUnpricedWithdrawal, midpointBatchAction, type MidpointBook } from "../quotes/overnight-order";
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

// A withdrawal can arrive before the first price. Keep its ordering evidence
// on the entry through loading and errors, outside both readable price fields.
const withdrawnBook = Symbol("withdrawnBook");
type QuoteEntry = QueryEntry<Quote> & { [withdrawnBook]?: MidpointBook };

export function quoteBook(entry: QuoteEntry): MidpointBook | null {
  return resolveEntryData(entry) ?? entry[withdrawnBook] ?? null;
}

function emptyQuoteEntry(current: QuoteEntry, source: string, attempts: ProviderAttempt[], book = current[withdrawnBook]): QuoteEntry {
  const entry: QuoteEntry = readyEntry<Quote>(current, null, source, attempts);
  if (book) entry[withdrawnBook] = book;
  return entry;
}

export function readyQuoteEntry(
  current: QuoteEntry,
  quote: Quote,
  source: string,
  attempts: ProviderAttempt[],
  options: { keepNewerHeldQuote?: boolean; acceptLastKnown?: boolean } = {},
): QueryEntry<Quote> {
  const cutoff = current[withdrawnBook];
  if (cutoff && midpointBatchAction(quote, cutoff) === "ignore") {
    return options.acceptLastKnown ? emptyQuoteEntry(current, source, attempts) : current;
  }
  if (isUnpricedWithdrawal(quote) && !resolveEntryData(current)) {
    const { symbol, providerId, dataSource, bidAskTime, lastUpdated } = quote;
    return emptyQuoteEntry(current, source, attempts, { symbol, providerId, dataSource, bidAskTime, lastUpdated, stale: true });
  }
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
      return readyEntry(current, { ...quote, stale: true }, source, attempts, { keepLastGoodOnEmpty: true });
    }
    // A discarded frame must not empty the entry or renew the held price's receipt time.
    const previous = resolveEntryData(current);
    if (!previous) return emptyQuoteEntry(current, source, attempts);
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

export function marketErrorEntry<T>(current: QueryEntry<T>, attempt: ProviderAttempt, cause: unknown): QueryEntry<T> {
  const entry = errorEntry(current, attempt);
  const hint = rateLimitHint(cause);
  if (entry.error && hint) rateLimits.set(entry.error, hint);
  return entry;
}

export function hasCachedSnapshotData(financials: TickerFinancials): boolean {
  return !!financials.profile
    || Object.keys(financials.fundamentals ?? {}).length > 0
    || financials.annualStatements.length > 0
    || financials.quarterlyStatements.length > 0;
}
