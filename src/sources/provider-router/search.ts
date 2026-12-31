import { logFailure } from "../../utils/log-failure";
import type { DataProvider, SearchRequestContext } from "../../types/data-provider";
import type { InstrumentSearchResult } from "../../types/instrument";
import type { BrokerCandidate } from "./brokers";
import { answeredNothingFound, isProviderBusy, ProviderBusyError, SEARCH_BUSY_MESSAGE, shouldLogProviderError } from "../provider-errors";
import { searchInstrumentKey } from "../../tickers/search/identity";
import { OperationTimeoutError, settleWithin, withDeadline } from "../../utils/async-deadline";
import { isNetworkFailure } from "../../utils/network-failure";
import { hasNonLatinLetters } from "../../utils/typed-text";

const SEARCH_CACHE_TTL_MS = 30_000;
const SEARCH_CACHE_MAX_ENTRIES = 100;

const SEARCH_PROVIDER_TIMEOUT_MS = 5_000;
/** A keystroke path cannot wait the batch budget on a broker that is failing slowly. */
const INTERACTIVE_BROKER_SEARCH_TIMEOUT_MS = 800;

interface BrokerSearchCandidate {
  brokerId: string;
  brokerInstanceId: string;
  brokerLabel: string;
}

function buildSearchCacheKey(query: string, context?: SearchRequestContext): string {
  return JSON.stringify([
    query.trim().toUpperCase(),
    context?.preferBroker ?? true,
    context?.brokerInstanceId ?? "",
    context?.brokerId ?? "",
    context?.limit ?? null,
    context?.perpetuals ?? "",
  ]);
}

function mergeSearchResults(
  results: InstrumentSearchResult[],
  resultIndexByKey: Map<string, number>,
  items: InstrumentSearchResult[],
  context?: SearchRequestContext,
): void {
  for (const item of items) {
    const key = buildSearchResultKey(item);
    const existingIndex = resultIndexByKey.get(key);
    if (existingIndex == null) {
      resultIndexByKey.set(key, results.length);
      results.push(item);
      continue;
    }

    const existing = results[existingIndex]!;
    if (getSearchResultRichness(item, context) > getSearchResultRichness(existing, context)) {
      // A broker's richer row still describes the listing the cloud scored.
      results[existingIndex] = item.popularity == null && existing.popularity != null
        ? { ...item, popularity: existing.popularity }
        : item;
    }
  }
}

function annotateBrokerSearchResults(
  items: InstrumentSearchResult[],
  candidate: BrokerSearchCandidate,
): InstrumentSearchResult[] {
  return items.map((item) => ({
    ...item,
    brokerInstanceId: item.brokerInstanceId ?? candidate.brokerInstanceId,
    brokerLabel: item.brokerLabel ?? candidate.brokerLabel,
    brokerContract: item.brokerContract
      ? {
        ...item.brokerContract,
        brokerId: item.brokerContract.brokerId || candidate.brokerId,
        brokerInstanceId: item.brokerContract.brokerInstanceId ?? candidate.brokerInstanceId,
      }
      : undefined,
  }));
}

export interface ProviderRouterSearchDeps {
  getBrokerCandidates(preferredBrokerInstanceId?: string, preferredBrokerId?: string): BrokerCandidate[];
  providersInPriorityOrder(): DataProvider[];
  logProviderError(message: string): void;
}

interface SearchAnswer {
  results: InstrumentSearchResult[];
  failure?: Error;
  /** A broker answered first. Callers displaying partial answers can follow the catalogue. */
  catalogue?: Promise<SearchAnswer>;
}

export class ProviderRouterSearchRoutes {
  private readonly searchCache = new Map<string, { expiresAt: number; results: InstrumentSearchResult[] }>();
  private readonly searchInFlight = new Map<string, Promise<SearchAnswer>>();

  constructor(private readonly deps: ProviderRouterSearchDeps) {}

  /**
   * Several searches answered by the preferred provider in a few requests, each merged as `search`
   * merges that source's rows.
   */
  async searchBatch(queries: string[], options?: { limit?: number; signal?: AbortSignal }): Promise<Map<string, InstrumentSearchResult[]> | null> {
    if (this.deps.getBrokerCandidates().some((candidate) => candidate.broker.searchInstruments)) return null;
    const [preferred] = this.deps.providersInPriorityOrder();
    if (!preferred?.searchBatch) return null;
    const answers = await preferred.searchBatch(queries, options)
      .catch(logFailure("sources.provider-router.search", "Batched search failed", null));
    if (!answers) return null;
    return new Map([...answers].map(([query, items]) => {
      const results: InstrumentSearchResult[] = [];
      mergeSearchResults(results, new Map(), items);
      return [query, results] as const;
    }));
  }

  async search(query: string, context?: SearchRequestContext): Promise<InstrumentSearchResult[]> {
    const cacheKey = buildSearchCacheKey(query, context);
    const cached = context?.isolated ? undefined : this.searchCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.results;
    if (cached) this.searchCache.delete(cacheKey);
    let pending = context?.isolated ? undefined : this.searchInFlight.get(cacheKey);
    if (!pending) {
      const { first, settled } = this.fetchSearchResults(query, context, cacheKey);
      pending = first;
      if (!context?.isolated) this.searchInFlight.set(cacheKey, first);
      // A retry can already have replaced an incomplete answer while its
      // remaining sources were settling.
      void settled.finally(() => {
        if (this.searchInFlight.get(cacheKey) === first) this.searchInFlight.delete(cacheKey);
      });
    }
    let answer = await pending;
    if (answer.catalogue && context?.onIncomplete) {
      context.onPartial?.(answer.results);
      answer = await answer.catalogue;
    }
    if (answer.failure) context?.onIncomplete?.(answer.failure);
    return answer.results;
  }

  /**
   * Brokers and the preferred provider run at once, rather than each being
   * awaited in turn. The old order tried brokers one at a time before the
   * preferred provider was asked at all, so one unreachable broker delayed
   * every lookup by its full timeout.
   *
   * Fallback providers stay a fallback: they are only asked when that first
   * round found nothing, because they are metered upstreams and racing them on
   * every keystroke would bill for answers already in hand.
   *
   * Ordering still matters, it just no longer costs latency: `mergeSearchResults`
   * keeps the richest entry per symbol, so a broker arriving after the cloud
   * still upgrades the row, and `onPartial` hands that upgrade to the caller.
   *
   * A search nothing answered because a provider was busy (rate limited,
   * overloaded, out of time) rejects with a `ProviderBusyError` instead of
   * reading as an empty one, and is not cached, so asking again asks again.
   * One nothing answered because the data service could not be reached
   * (offline, a refused or hung connection) rejects with that failure: it is
   * no answer, not a search that found nothing.
   */
  private fetchSearchResults(
    query: string,
    context: SearchRequestContext | undefined,
    cacheKey: string,
  ): { first: Promise<SearchAnswer>; settled: Promise<void> } {
    const results: InstrumentSearchResult[] = [];
    const resultIndexByKey = new Map<string, number>();
    const brokerTimeoutMs = context?.interactive
      ? INTERACTIVE_BROKER_SEARCH_TIMEOUT_MS
      : SEARCH_PROVIDER_TIMEOUT_MS;

    const cacheResults = (ttl = SEARCH_CACHE_TTL_MS) => {
      if (context?.isolated) return;
      this.searchCache.set(cacheKey, {
        expiresAt: Date.now() + ttl,
        results: [...results],
      });
      if (this.searchCache.size > SEARCH_CACHE_MAX_ENTRIES) {
        this.searchCache.delete(this.searchCache.keys().next().value!);
      }
    };

    let resolveFirst!: (value: SearchAnswer) => void;
    let rejectFirst!: (error: unknown) => void;
    const first = new Promise<SearchAnswer>((resolve, reject) => {
      resolveFirst = resolve;
      rejectFirst = reject;
    });
    let answered = false;
    let failure: Error | undefined;
    let fallbackBusy: Error | undefined;
    let catalogue: Promise<SearchAnswer> | undefined;
    /** Lets the next search ask again, unless a later run already holds the entry. */
    const release = () => {
      if (this.searchInFlight.get(cacheKey) === first) this.searchInFlight.delete(cacheKey);
    };

    const record = (items: InstrumentSearchResult[] | null, pendingCatalogue?: Promise<SearchAnswer>) => {
      if (!items?.length) return;
      mergeSearchResults(results, resultIndexByKey, items, context);
      if (!catalogue && !failure) cacheResults();
      if (!answered) {
        answered = true;
        if (failure) release();
        resolveFirst({ results: [...results], failure, catalogue: pendingCatalogue });
        return;
      }
      // The caller already has an answer, so a later, richer source is handed
      // over rather than silently dropped into the cache.
      context?.onPartial?.([...results]);
    };

    const searchBroker = (candidate: BrokerCandidate) => (async () => {
      try {
        const items = await settleWithin(
          candidate.broker.searchInstruments!(query, candidate.instance),
          brokerTimeoutMs,
        );
        record(items && annotateBrokerSearchResults(items, candidate), catalogue);
      } catch (error) {
        logFailure("sources.provider-router.search", "Searching broker instruments failed")(error);
      }
    })();

    const searchProvider = (provider: DataProvider) => (async () => {
      try {
        record(await withDeadline(provider.search(query, context), SEARCH_PROVIDER_TIMEOUT_MS, `${provider.id} search timed out`));
      } catch (error) {
        if (answeredNothingFound(error)) return;
        const cause = error instanceof OperationTimeoutError ? new ProviderBusyError(SEARCH_BUSY_MESSAGE, { cause: error })
          : error instanceof Error ? error : new Error("Search failed", { cause: error });
        // Fallback catalogues supplement a valid empty answer, so only the preferred
        // one can make it incomplete, unless a fallback was too busy to look. A source
        // can fail on a name in another script every time, which is not worth a retry.
        if (provider === preferred) failure = cause;
        else if (isProviderBusy(cause) && !hasNonLatinLetters(query)) fallbackBusy ??= cause;
        if (!isNetworkFailure(error) && !isProviderBusy(error) && shouldLogProviderError(error)) {
          this.deps.logProviderError(`${provider.id} failed: ${error}`);
        }
      }
    })();

    const brokers = context?.preferBroker === false
      ? []
      : this.deps
        .getBrokerCandidates(context?.brokerInstanceId, context?.brokerId)
        .filter((candidate) => candidate.broker.searchInstruments);
    const [preferred, ...fallbacks] = this.deps.providersInPriorityOrder();

    const settled = (async () => {
      if (preferred) {
        catalogue = searchProvider(preferred).then(() => {
          catalogue = undefined;
          if (results.length) {
            if (failure) release();
            else cacheResults();
          }
          return { results: [...results], failure };
        });
      }
      await Promise.allSettled([...brokers.map(searchBroker), catalogue]);
      if (results.length === 0) {
        await Promise.allSettled(fallbacks.map(searchProvider));
      }
    })().then(() => {
      if (answered) return;
      answered = true;
      const unanswered = failure ?? fallbackBusy;
      if (unanswered) {
        release();
        rejectFirst(unanswered);
        return;
      }
      // Nothing matched anywhere, so hold the empty answer briefly rather
      // than asking every source again on the next keystroke.
      cacheResults(Math.min(SEARCH_CACHE_TTL_MS, 5_000));
      resolveFirst({ results: [] });
    });

    return { first, settled };
  }
}

function buildSearchResultKey(item: InstrumentSearchResult): string {
  return searchInstrumentKey(item);
}

function getSearchResultRichness(item: InstrumentSearchResult, context?: SearchRequestContext): number {
  let score = 0;
  if (item.brokerContract) score += 500;
  if (item.brokerInstanceId) score += 250;
  if (item.brokerLabel) score += 100;
  if (item.name) score += Math.min(80, item.name.length);
  if (context?.brokerInstanceId && item.brokerInstanceId === context.brokerInstanceId) score += 800;
  if (context?.brokerId && item.brokerContract?.brokerId === context.brokerId) score += 400;
  return score;
}
