import type { CachedFinancialsTarget, DataProvider } from "../../types/data-provider";
import type { PricePoint, Quote, TickerFinancials } from "../../types/financials";
import type { ChartRequest, InstrumentRef } from "../request-types";
import type { ProviderAttempt, QueryEntry } from "../result-types";
import { normalizeTickerFinancialsPriceHistory } from "../../utils/price-history";
import { QueryStore } from "../query-store";
import { activeQuotePriceField } from "../market/status";
import { resolveQuoteUpdate } from "../quotes/resolution";
import { getQuoteContributionKey } from "../quotes/contributions";
import { rememberTickListing, withPriceBookTime } from "../quotes/tick-listing";
import { behindBook, isUnpricedWithdrawal, midpointCutoff, overnightQuoteOrder, type MidpointBooks } from "../quotes/overnight-order";
import {
  buildChartKey,
  buildQuoteKey,
  buildSnapshotKey,
  toMarketDataContext,
} from "../selectors";
import { quoteBatchFailure, quoteFailureEvidence, type quoteRequestFailure } from "../../sources/provider-errors";
import { traceMarketData } from "../trace";
import { savedCopyAt, withSavedCopyMarkOf } from "../../data/saved-copies";
import { createBaselineChartRequest } from "./chart";
import {
  failureStatus,
  SNAPSHOT_CACHE_TTL_MS,
  SNAPSHOT_FAILURE_RETRY_MS,
  classifyError,
  createAttempt,
  marketErrorEntry,
  hasCachedSnapshotData,
  hasFreshEntryData,
  hasRecentFailedAttempt,
  heldQuoteSupersedes,
  loadingEntry,
  quoteBooks,
  readyQuoteEntry,
  readyEntry,
  readyChartEntry,
} from "./entries";

export interface FinancialCacheStores {
  quoteStore: QueryStore<Quote>;
  snapshotStore: QueryStore<TickerFinancials>;
  chartStore: QueryStore<PricePoint[]>;
}

function cachedFinancialsTargetFromInstrument(instrument: InstrumentRef): CachedFinancialsTarget {
  return {
    symbol: instrument.symbol,
    exchange: instrument.exchange,
    brokerId: instrument.brokerId,
    brokerInstanceId: instrument.brokerInstanceId,
    instrument: instrument.instrument ?? null,
  };
}

/** Listing metadata may come from a different provider than the price. */
function priceProviderKey(quote: Quote): string {
  return quote.provenance?.fields?.[activeQuotePriceField(quote)]?.providerId
    ?? quote.provenance?.price?.providerId ?? getQuoteContributionKey(quote);
}

function withPriceSource(quote: Quote, source: Quote, snapshot?: Quote): Quote {
  if (quote === source) return quote;
  const mark = savedCopyAt(snapshot) != null ? snapshot : source;
  const timed = quote.receivedAt === source.receivedAt && quote.delivery === source.delivery
    ? quote : { ...quote, receivedAt: source.receivedAt, delivery: source.delivery };
  const stored = withSavedCopyMarkOf(withPriceBookTime(timed, source), mark);
  rememberTickListing(stored, source);
  return stored;
}

function snapshotWithPriceSource(financials: TickerFinancials): TickerFinancials {
  const { quote, quoteContributions } = financials;
  if (!quote || !quoteContributions) return financials;
  const source = quoteContributions[priceProviderKey(quote)];
  return source ? { ...financials, quote: withPriceSource(quote, source, quote) } : financials;
}

/** An accepted update can enrich the listing while another provider still supplies the price. */
export function resolveCoordinatorQuote(cached: TickerFinancials | null, incoming: Quote) {
  const { quote, quoteContributions, updatedProvider } = resolveQuoteUpdate(cached, incoming);
  if (!quote) return { quote: incoming, quoteContributions, retained: false };
  const provider = priceProviderKey(quote);
  if (provider === updatedProvider) {
    return { quote: withPriceSource(quote, incoming), quoteContributions, retained: false };
  }
  const source = cached?.quoteContributions?.[provider] ?? cached?.quote ?? quote;
  return { quote: withPriceSource(quote, source, cached?.quote), quoteContributions, retained: true };
}

/** A snapshot may carry the price both directly and in its source contributions.
 * Drop withdrawn marks from both before the snapshot can seed a quote again. */
export function currentBookFinancials(data: TickerFinancials, books: MidpointBooks | undefined): TickerFinancials {
  if (!books) return data;
  const behind = (quote: Quote) => behindBook(quote, midpointCutoff(books, quote));
  const quote = data.quote && behind(data.quote) ? undefined : data.quote;
  let contributions = data.quoteContributions;
  if (contributions && Object.values(contributions).some(behind)) {
    contributions = Object.fromEntries(Object.entries(contributions).filter(([, value]) => !behind(value)));
  }
  return quote === data.quote && contributions === data.quoteContributions
    ? data : { ...data, quote, quoteContributions: contributions };
}

function snapshotForStore(
  stores: FinancialCacheStores, instrument: InstrumentRef, data: TickerFinancials, source: string, attempts: ProviderAttempt[],
): TickerFinancials {
  const normalized = snapshotWithPriceSource(normalizeTickerFinancialsPriceHistory(data));
  // Every source can withdraw its own book, including when another
  // source supplies the displayed price. Apply cutoffs before filtering.
  if (normalized.quote && isUnpricedWithdrawal(normalized.quote)) {
    storeSnapshotQuote(stores, instrument, normalized.quote, source, attempts);
  }
  for (const contribution of Object.values(normalized.quoteContributions ?? {})) {
    if (isUnpricedWithdrawal(contribution)) storeSnapshotQuote(stores, instrument, contribution, source, attempts);
  }
  return currentBookFinancials(normalized, quoteBooks(stores.quoteStore.get(buildQuoteKey(instrument))));
}

export function primeFinancialsCache(
  stores: FinancialCacheStores,
  instrument: InstrumentRef,
  financials: TickerFinancials,
  fallbackSource: string,
): void {
  const normalized = snapshotForStore(stores, instrument, financials, fallbackSource, []);
  const source = normalized.quote?.providerId ?? fallbackSource;
  const snapshotKey = buildSnapshotKey(instrument);
  const quoteKey = buildQuoteKey(instrument);

  if (hasCachedSnapshotData(normalized) && stores.snapshotStore.get(snapshotKey).phase === "idle") {
    stores.snapshotStore.set(
      snapshotKey,
      readyEntry(stores.snapshotStore.get(snapshotKey), normalized, source, [], { keepLastGoodOnEmpty: true }),
    );
  }
  const current = stores.quoteStore.get(quoteKey);
  const awaitingFirstPrice = !current.data && !current.lastGoodData && quoteBooks(current) != null;
  if (normalized.quote && (current.phase === "idle" || (awaitingFirstPrice && !normalized.quote.stale))) {
    stores.quoteStore.set(quoteKey, readyQuoteEntry(current, normalized.quote, normalized.quote.providerId ?? source, [], { snapshot: true }));
  }
  if (normalized.priceHistory.length > 0) {
    const chartRequest = createBaselineChartRequest(instrument);
    const chartKey = buildChartKey(chartRequest);
    if (stores.chartStore.get(chartKey).phase === "idle") {
      stores.chartStore.set(
        chartKey,
        readyChartEntry(stores.chartStore.get(chartKey), normalized.priceHistory, source, []),
      );
    }
  }
}

function storeFinancialsSnapshot(
  stores: FinancialCacheStores,
  instrument: InstrumentRef,
  data: TickerFinancials,
  source: string,
  attempts: ProviderAttempt[],
): QueryEntry<TickerFinancials> {
  const normalized = snapshotForStore(stores, instrument, data, source, attempts);
  const snapshotKey = buildSnapshotKey(instrument);
  const entry = stores.snapshotStore.update(snapshotKey, (current) =>
    readyEntry(current, normalized, source, attempts, { keepLastGoodOnEmpty: true })
  );
  if (normalized.quote) storeSnapshotQuote(stores, instrument, normalized.quote, source, attempts);
  if ((normalized.priceHistory ?? []).length > 0) {
    const chartRequest: ChartRequest = createBaselineChartRequest(instrument);
    stores.chartStore.set(
      buildChartKey(chartRequest),
      readyEntry(stores.chartStore.get(buildChartKey(chartRequest)), normalized.priceHistory, source, attempts, { keepLastGoodOnEmpty: true }),
    );
  }
  return entry;
}

function storeSnapshotQuote(
  stores: FinancialCacheStores,
  instrument: InstrumentRef,
  quote: Quote,
  source: string,
  attempts: ProviderAttempt[],
): void {
  const key = buildQuoteKey(instrument);
  const current = stores.quoteStore.get(key);
  if (behindBook(quote, midpointCutoff(quoteBooks(current), quote))) return;
  // A tick streamed while the snapshot was in flight is newer than its quote.
  if (!isUnpricedWithdrawal(quote) && (heldQuoteSupersedes(current, quote) || repeatsHeldSavedCopy(current, quote))) return;
  stores.quoteStore.set(key, readyQuoteEntry(current, quote, quote.providerId ?? source, attempts, { snapshot: true }));
}

function repeatsHeldSavedCopy(current: QueryEntry<Quote>, incoming: Quote): boolean {
  const held = current.data ?? current.lastGoodData;
  return !!held && savedCopyAt(held) != null && savedCopyAt(incoming) == null
    && !(overnightQuoteOrder(incoming, held) > 0 || incoming.lastUpdated > held.lastUpdated);
}

/** Fresh data, or a failure too recent to ask about again unless forced. */
function canReuseSnapshotEntry(entry: QueryEntry<TickerFinancials>, failuresBefore = 0): boolean {
  return hasFreshEntryData(entry, SNAPSHOT_CACHE_TTL_MS)
    || hasRecentFailedAttempt(entry, SNAPSHOT_FAILURE_RETRY_MS, Date.now(), failuresBefore);
}

// A provider can use the same words as the router. Trust only the original
// failure, and keep that evidence out of persisted snapshots and reports.
type SnapshotError = NonNullable<QueryEntry<TickerFinancials>["error"]>;
const snapshotFailures = new WeakMap<SnapshotError, NonNullable<ReturnType<typeof quoteRequestFailure>>>();

export function snapshotFailureKind(error: SnapshotError) {
  return snapshotFailures.get(error);
}

function storeFinancialsFailure(
  stores: FinancialCacheStores,
  key: string,
  providerId: string,
  startedAt: number,
  error: unknown,
  batch?: ReturnType<typeof quoteBatchFailure>,
): QueryEntry<TickerFinancials> {
  const classified = classifyError(batch?.message ?? error);
  const attempt = createAttempt(providerId, startedAt, failureStatus(error, classified), classified.reasonCode, classified.message);
  const evidence = batch?.evidence ?? quoteFailureEvidence(error);
  return stores.snapshotStore.update(key, (current) => {
    const entry = marketErrorEntry(current, attempt, evidence);
    if (entry.error && evidence?.kind === "request") snapshotFailures.set(entry.error, evidence.failure);
    return entry;
  });
}

type CoordinatorSingleFlight = <T>(key: string, task: () => Promise<T>) => Promise<T>;
type CoordinatorLoadOptions = { forceRefresh?: boolean };

interface SnapshotLoadPolicy {
  /** Failures that finished before this moment no longer hold an unforced load back (`canReuseSnapshotEntry`). */
  failuresBefore?: number;
}

interface LoadFinancialsSnapshotEntryOptions extends SnapshotLoadPolicy {
  dataProvider: DataProvider;
  instrument: InstrumentRef;
  options?: CoordinatorLoadOptions;
  runSingleFlight: CoordinatorSingleFlight;
  stores: FinancialCacheStores;
  /** What a batch read already holds of the listing: its answer when this read brings none. */
  batched?: TickerFinancials;
}

export async function loadFinancialsSnapshotEntry({
  dataProvider,
  instrument,
  options = {},
  runSingleFlight,
  stores,
  failuresBefore,
  batched,
}: LoadFinancialsSnapshotEntryOptions): Promise<QueryEntry<TickerFinancials>> {
  const key = buildSnapshotKey(instrument);
  const current = stores.snapshotStore.get(key);
  if (!options.forceRefresh && canReuseSnapshotEntry(current, failuresBefore)) {
    return current;
  }
  const flightKey = options.forceRefresh ? `${key}|refresh` : key;
  return runSingleFlight(flightKey, async () => {
    stores.snapshotStore.update(key, loadingEntry);
    const startedAt = Date.now();
    traceMarketData("snapshot:start", { key, symbol: instrument.symbol, exchange: instrument.exchange ?? "" });
    try {
      const data = await dataProvider.getTickerFinancials(
        instrument.symbol,
        instrument.exchange ?? "",
        {
          ...toMarketDataContext(instrument),
          cacheMode: options.forceRefresh ? "refresh" : "default",
        },
      );
      const source = data.quote?.providerId ?? dataProvider.id;
      const attempts = [createAttempt(source, startedAt, data ? "success" : "empty")];
      const entry = storeFinancialsSnapshot(stores, instrument, data, source, attempts);
      traceMarketData("snapshot:ready", {
        key,
        symbol: instrument.symbol,
        source,
        priceHistory: data.priceHistory.length,
      });
      return entry;
    } catch (error) {
      traceMarketData("snapshot:error", { key, symbol: instrument.symbol, ...classifyError(error) });
      if (batched) {
        const source = batched.quote?.providerId ?? dataProvider.id;
        return storeFinancialsSnapshot(stores, instrument, batched, source, [createAttempt(source, startedAt, "success")]);
      }
      return storeFinancialsFailure(stores, key, dataProvider.id, startedAt, error);
    }
  });
}

interface LoadFinancialsSnapshotBatchOptions extends SnapshotLoadPolicy {
  dataProvider: DataProvider;
  instruments: InstrumentRef[];
  options?: CoordinatorLoadOptions;
  runSingleFlight: CoordinatorSingleFlight;
  stores: FinancialCacheStores;
}

export async function loadFinancialsSnapshotBatch({
  dataProvider,
  instruments,
  options = {},
  runSingleFlight,
  stores,
  failuresBefore,
}: LoadFinancialsSnapshotBatchOptions): Promise<QueryEntry<TickerFinancials>[]> {
  const uniqueInstruments = [...new Map(instruments.map((instrument) => [buildSnapshotKey(instrument), instrument] as const)).values()];
  const results = new Map<string, QueryEntry<TickerFinancials>>();
  const incomplete = new Map<string, TickerFinancials>();
  const misses: InstrumentRef[] = [];

  for (const instrument of uniqueInstruments) {
    const key = buildSnapshotKey(instrument);
    const current = stores.snapshotStore.get(key);
    if (!options.forceRefresh && canReuseSnapshotEntry(current, failuresBefore)) {
      results.set(key, current);
    } else {
      misses.push(instrument);
    }
  }

  if (misses.length > 0 && dataProvider.getTickerFinancialsBatch) {
    const startedAt = Date.now();
    const batchResults = await dataProvider.getTickerFinancialsBatch(
      misses.map((instrument) => cachedFinancialsTargetFromInstrument(instrument)),
      { forceRefresh: options.forceRefresh, deferFollowUps: true },
    );
    batchResults.forEach((item, index) => {
      const instrument = misses[index];
      if (!instrument) return;
      const key = buildSnapshotKey(instrument);
      if (!item.financials) {
        // The batch already asked for this one, one by one where the batch
        // answer fell short, and says why it failed. Asking again here would
        // only send the same request a second time.
        if (item.error != null) results.set(key, storeFinancialsFailure(stores, key, dataProvider.id, startedAt, item.error, quoteBatchFailure(item)));
        return;
      }
      const source = item.financials.quote?.providerId ?? dataProvider.id;
      const attempts = [createAttempt(source, Date.now(), "success")];
      if (item.followUp) {
        // Its price shows now, with every other row's; its own read below brings what else it lacks.
        const partial = snapshotForStore(stores, instrument, item.financials, source, attempts);
        incomplete.set(key, partial);
        if (partial.quote) storeSnapshotQuote(stores, instrument, partial.quote, source, attempts);
        return;
      }
      results.set(key, storeFinancialsSnapshot(stores, instrument, item.financials, source, attempts));
    });
  }

  await Promise.all(misses.map(async (instrument) => {
    const key = buildSnapshotKey(instrument);
    if (results.has(key)) return;
    results.set(key, await loadFinancialsSnapshotEntry({
      dataProvider,
      instrument,
      options,
      runSingleFlight,
      stores,
      failuresBefore,
      batched: incomplete.get(key),
    }));
  }));

  return instruments.map((instrument) => results.get(buildSnapshotKey(instrument)) ?? stores.snapshotStore.get(buildSnapshotKey(instrument)));
}
