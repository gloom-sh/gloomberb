import { logFailure } from "../../utils/log-failure";
import { cloudDisplayScope } from "../../api-client/plan-access";
import { createConcurrencyLimiter } from "../../utils/concurrency";
import type { CachedAssetArgs, CachedAssetMethod, CachedAssetValue, DataProvider, SecFilingDocument, SecFilingItem } from "../../types/data-provider";
import type { CorporateActionsData, OptionsChain, PricePoint, Quote, TickerFinancials } from "../../types/financials";
import { fetchHistoryResult, type HistoryResultRequest } from "../../sources/history-result";
import type { ChartRequest, InstrumentRef, OptionsRequest, SecFilingsRequest } from "../request-types";
import { QueryStore, type QueryStoreRetention } from "../query-store";
import type { QueryEntry } from "../result-types";
import { DATA_SERVICE_UNREACHABLE_MESSAGE, isNetworkFailure } from "../../utils/network-failure";
import { cachedValueSavedAt, type CachedQueryHandle } from "../../data/cached-query";
import {
  buildArticleSummaryKey,
  buildChartKey,
  buildFxKey,
  buildTickerFinancialsSnapshot,
  buildOptionsKey,
  buildQuoteKey,
  buildSecContentKey,
  buildSecDocumentsKey,
  buildSecFilingsKey,
  buildSnapshotKey,
  resolveEntryData,
  toMarketDataContext,
} from "../selectors";
import { couldQuoteHavePrintedSince } from "../quotes/freshness";
import { behindBook, isEarlierQuote, isUnpricedWithdrawal, midpointCutoff, overnightQuoteOrder, type MidpointBooks } from "../quotes/overnight-order";
import { measurePerf } from "../../utils/perf-marks";
import { startTickerChangeLookup, type TickerChangeLookup } from "../../tickers/ticker-changes";
import { fateListing, loadListingFate, loadNoQuoteLastTraded, NO_FATE, type ListingFate, type NoQuoteLastTrade } from "../../tickers/listing-fate";
import { hasLikelyQuoteUnitMismatch } from "../../utils/currency-units";
import { hasUsablePriceHistory, normalizePriceHistory } from "../../utils/price-history";
import { fxFreshUntil } from "../../utils/fx-market-hours";
import {
  createBaselineChartRequest,
  createChartLoadingEntry,
  freshChartFallback,
  normalizeFreshChartData,
} from "./chart";
import { MarketDataCoordinatorEvents } from "./events";
import type { DataFrameScheduler } from "../frame-scheduler";
import {
  FX_LIVE_RATE_MAX_AGE_MS,
  FX_LIVE_RATE_MAX_DEVIATION,
  FX_LIVE_RATE_MAX_OBSERVATION_AGE_MS,
  FX_LIVE_RATE_MIN_CHANGE,
  FX_LIVE_RATE_MIN_INTERVAL_MS,
  FX_LIVE_RATE_REFRESH_MS,
  FX_LIVE_RATE_STALE_MS,
  fxLegForCurrency,
  fxObservationAgeMs,
  fxRateFromLegQuote,
  type FxLeg,
} from "./fx-legs";
import {
  awaitsRefresh,
  CHART_CACHE_TTL_MS,
  OPTIONS_CACHE_TTL_MS,
  errorStatus,
  failureStatus,
  classifyError,
  createAttempt,
  errorEntry,
  hasFailedLoad,
  hasFreshEntryData,
  hasFreshReadyEntry,
  heldQuoteSupersedes,
  readyChartEntry,
  quoteBooks,
  readyQuoteEntry,
  withRecoveredBooks,
} from "./entries";
import {
  loadArticleSummaryEntry,
  loadFxRateEntry,
  loadOptionsEntry,
  loadSecFilingContentEntry,
  loadSecFilingDocumentsEntry,
  loadSecFilingsEntry,
} from "./auxiliary";
import {
  currentBookFinancials,
  loadFinancialsSnapshotBatch,
  loadFinancialsSnapshotEntry,
  primeFinancialsCache,
  resolveCoordinatorQuote,
  type FinancialCacheStores,
} from "./financials";
import {
  areStreamQuotesEquivalent,
  loadQuoteBatchEntries,
  loadQuoteEntry,
  QuoteSubscriptionManager,
  type QuoteSubscriptionHandle,
  type QuoteSubscriptionRequest,
} from "./quotes";
import { markSavedCopyRefreshing, quoteServedFromSavedCopy, savedCopyAt, withSavedCopyMarkOf } from "../../data/saved-copies";
import { readsInBatches } from "../batched-reads";
import { activeUsExtendedHoursSession } from "../market/freshness";
import {
  foldStreamTick, mergeStreamTickRanges, originalTickListing, quoteAtStreamTick, rememberTickListing,
  sameTickListing, streamTickFreshness, streamTicksAsShown, ticksSinceBook, type PendingTicks, type StreamTickRange,
} from "../quotes/tick-range";

/** Resolution checks only the last quote. Check the earlier prices of
 * each listing against the same book before replaying its high and low. */
function eligibleBookTicks(range: StreamTickRange, books: MidpointBooks | undefined): StreamTickRange | undefined {
  if (!books || !range.quote) return range;
  const cutoff = midpointCutoff(books, range.quote);
  if (behindBook(range.quote, cutoff)) return undefined;
  return cutoff ? ticksSinceBook(range, cutoff) : range;
}

/** How long a streamed tick may reuse the quote fields read from the cache. */
const STREAM_QUOTE_BASELINE_TTL_MS = 60_000;
/** A repeat of an unchanged quote, or one restamped within the same minute, only moves its arrival time and stamp. */
const STREAM_RECEIPT_REFRESH_MS = 5_000;
/** Keeps a long session of browsing from holding a baseline per visited symbol. */
const STREAM_QUOTE_BASELINE_LIMIT = 256;
/** Per-store ceiling for entries nothing on screen is watching. */
const RETAINED_ENTRIES_PER_STORE = 64;
/** Past this many remembered reloads, those for keys no pane watches are dropped. */
const REMEMBERED_RELOADS_PRUNE_AT = 512;
const outageReloadFailed = logFailure("market-data.coordinator.index", "Loading again after an outage failed");
/**
 * The least time between two sweeps of what an outage failed (`reloadAfterOutage`): a link that keeps
 * dropping and coming back is asked again once in this window, at its end, not at every flip.
 */
const OUTAGE_RELOAD_MIN_INTERVAL_MS = 10_000;
/**
 * How many loads a sweep after an outage runs at once, beside the one batch for quotes and the one for
 * snapshots: a layout of charts and tables must not send its whole backlog in the same instant.
 */
const OUTAGE_RELOAD_CONCURRENCY = 4;
/**
 * A delayed quote's last print is already its feed's lag old (15 minutes on the free feed) when it
 * arrives, so a stream that drops leaves it current until its market could have printed for this long since: then it is frozen and reads stale.
 */
const DELAYED_STREAM_OUTAGE_GRACE_MS = 5 * 60_000;
/** How long a quote opened from disk waits for the stream or its pane's own load before it is asked for. */
const SAVED_QUOTE_WAIT_MS = 10_000;

/** How a key a load wrote is asked again after an outage (`reloadAfterOutage`). */
interface RememberedReload {
  entry: () => QueryEntry<unknown>;
  reload: () => Promise<unknown>;
  /** A quote or snapshot, asked again with the others of its kind in one batch request. */
  batch?: { kind: "quote" | "snapshot"; instrument: InstrumentRef };
}

// A store hands out a fresh idle entry for every key it has never seen, so
// two idle reads of the same key must count as the same entry.
function sameQueryEntry<T>(left: QueryEntry<T>, right: QueryEntry<T>): boolean {
  return left === right || (left.phase === "idle" && right.phase === "idle" && left.data === null && right.data === null);
}

/** Opened from disk, and nothing has asked for it since. */
function neverAskedSavedCopy(entry: QueryEntry<Quote>): boolean {
  return entry.savedCopyAt != null && entry.phase === "ready" && entry.attempts.length === 0 && entry.error == null;
}

export interface MarketDataCoordinatorOptions {
  /** The frame clock for stream applies and notifications; tests inject a manual one. */
  frames?: DataFrameScheduler;
  /** In place of SAVED_QUOTE_WAIT_MS. */
  savedQuoteWaitMs?: number;
}

/** A frame can supply earlier ticks even when its final print was discarded.
 * A single store update, in turn, may have no additional ticks. */
export interface StreamTickFrame {
  quote: Quote | null;
  range: StreamTickRange | null;
}

export interface StreamTickFollow<T = StreamTickRange> {
  /** Each key's pending ticks since the last take. */
  take(): Map<string, T>;
  /** Follows these keys instead. The ranges of keys it still follows wait for the next take; a key it lets go of loses its own. */
  update(keys: readonly string[]): void;
  dispose(): void;
}

/** A chain that is one slice of `expiration`: it holds contracts, every one of them expiring then. */
function isOptionsSliceOf(chain: OptionsChain | null | undefined, expiration: number): boolean {
  const contracts = chain ? [...chain.calls, ...chain.puts] : [];
  return contracts.length > 0 && contracts.every((contract) => contract.expiration === expiration);
}

export class MarketDataCoordinator {
  private readonly events: MarketDataCoordinatorEvents;
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly optionsLoads = new Map<string, Promise<QueryEntry<OptionsChain>>>();
  private readonly chartRequests = new Map<string, ChartRequest>();
  private readonly quoteSubscriptionManager: QuoteSubscriptionManager;
  private destroyed = false;
  private readonly cachedQueries = new Map<string, { query: CachedQueryHandle<unknown>; dispose: () => void }>();
  private readonly streamQuoteBaselines = new Map<string, { baseline: TickerFinancials | null; readAt: number }>();
  private readonly streamTickFollowers = new Map<string, {
    stored: Quote | null;
    readers: Set<(key: string, frame: StreamTickFrame) => void>;
  }>();
  /**
   * How to ask again for each key a load wrote, so what an outage failed is asked again for the panes
   * still showing it once the data service answers (`reloadAfterOutage`).
   */
  private readonly reloads = new Map<string, RememberedReload>();
  /** `loadNoQuoteEnding` answers, one per listing. */
  private readonly noQuoteEndings = new Map<string, Promise<NoQuoteLastTrade | null>>();
  private reloadsPruneAt = REMEMBERED_RELOADS_PRUNE_AT;
  /** When the last sweep after an outage ran, and the one waiting out OUTAGE_RELOAD_MIN_INTERVAL_MS. */
  private lastOutageSweepAt = Number.NEGATIVE_INFINITY;
  private outageSweepTimer: ReturnType<typeof setTimeout> | null = null;
  /** Loads in flight at a sweep that then failed, asked again together. */
  private outageRetries: RememberedReload[] = [];
  private outageRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly outageReloadGate = createConcurrencyLimiter(OUTAGE_RELOAD_CONCURRENCY);
  /** When the data service last answered again after an outage: a failure before it no longer holds a load back. */
  private failuresBefore = 0;
  /**
   * Since when the quote stream has been down, while it is down (`setQuoteStreamDown`): a streamed quote
   * nothing refreshed since reads as stale.
   */
  private quoteStreamDownSince: number | null = null;
  /** Tells streamed quotes' readers when a delayed quote's outage grace has run out. */
  private quoteStreamGraceTimer: ReturnType<typeof setTimeout> | null = null;
  /** Quote entries as read while the stream is down, so each keeps one identity for its readers. */
  private interruptedQuoteEntries = new WeakMap<QueryEntry<Quote>, QueryEntry<Quote>>();
  /** Quotes shown from disk that nothing has asked for yet, and since when (`awaitSavedQuote`). */
  private readonly savedQuotes = new Map<string, { instrument: InstrumentRef; since: number }>();
  private savedQuoteTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly savedQuoteWaitMs: number;

  private readonly retained: QueryStoreRetention = {
    maxRetainedEntries: RETAINED_ENTRIES_PER_STORE,
    isWatched: (key) => this.events.hasKeyListeners(key),
  };

  /**
   * The merged financials view below is derived from a snapshot entry and keyed the same way, so it has
   * to go when that entry does.
   */
  private readonly retainedSnapshots: QueryStoreRetention = {
    ...this.retained,
    onEvict: (key) => { this.financialsSnapshotCache.delete(key); },
  };

  /** Options, filings and article summaries mirror a provider query that holds the same value. */
  private readonly retainedCachedQueries: QueryStoreRetention = {
    ...this.retained,
    onEvict: (key) => {
      this.cachedQueries.get(key)?.dispose();
      this.cachedQueries.delete(key);
    },
  };

  // The answers panes open on after a restart are kept as saved copies: quotes,
  // snapshots, price histories, option chains and filing lists.
  private readonly displayScope = () => {
    const access = cloudDisplayScope();
    return access == null ? null : JSON.stringify([this.dataProvider.id, access]);
  };
  private readonly quoteStore = new QueryStore<Quote>((key) => this.quoteChanged(key), {
    savedCopies: { name: "quote", scope: this.displayScope, writeIntervalMs: 30_000, mark: quoteServedFromSavedCopy },
  });
  private readonly snapshotStore = new QueryStore<TickerFinancials>((key) => this.events.bump(key), { ...this.retainedSnapshots, savedCopies: { name: "snapshot", scope: this.displayScope, observedOnly: true } });
  private readonly chartStore = new QueryStore<PricePoint[]>((key) => this.events.bump(key), { ...this.retained, savedCopies: { name: "chart", scope: this.displayScope, observedOnly: true } });
  private readonly optionsStore = new QueryStore<OptionsChain>((key) => this.events.bump(key), { ...this.retainedCachedQueries, savedCopies: { name: "options", scope: this.displayScope } });
  private readonly secFilingsStore = new QueryStore<SecFilingItem[]>((key) => this.events.bump(key), { ...this.retainedCachedQueries, savedCopies: { name: "sec-filings", scope: this.displayScope } });
  private readonly secDocumentsStore = new QueryStore<SecFilingDocument[]>((key) => this.events.bump(key), this.retainedCachedQueries);
  private readonly secContentStore = new QueryStore<string | null>((key) => this.events.bump(key), this.retainedCachedQueries);
  private readonly articleSummaryStore = new QueryStore<string | null>((key) => this.events.bump(key), this.retainedCachedQueries);
  private readonly retainedStores: ReadonlyArray<Pick<QueryStore<unknown>, "watch" | "release">> = [
    this.quoteStore, this.snapshotStore, this.chartStore, this.optionsStore, this.secFilingsStore,
    this.secDocumentsStore, this.secContentStore, this.articleSummaryStore,
  ];
  private readonly liveFxRates = new Map<string, { rate: number; observedAt: number; receivedAt: number }>();
  /** The last rate a request loaded per currency. */
  private readonly loadedFxRates = new Map<string, { rate: number; asOf: number | null }>();
  /** The last pair quote each currency's leg received, as the stream sent it. */
  private readonly fxLegFrames = new Map<string, Quote>();
  private writingLiveFxRate = false;
  /** Currencies whose latest pair frame waits out FX_LIVE_RATE_MIN_INTERVAL_MS. */
  private readonly fxLegTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly fxLegsByQuoteKey = new Map<string, FxLeg>();
  private readonly fxLegsByCurrency = new Map<string, FxLeg>();
  private readonly fxStore = new QueryStore<number>(
    (key) => this.events.bump(key),
    { project: (key, entry) => this.projectLiveFxRate(key, entry) },
  );
  private readonly financialCacheStores: FinancialCacheStores = {
    quoteStore: this.quoteStore,
    snapshotStore: this.snapshotStore,
    chartStore: this.chartStore,
  };

  constructor(private readonly dataProvider: DataProvider, options: MarketDataCoordinatorOptions = {}) {
    this.savedQuoteWaitMs = options.savedQuoteWaitMs ?? SAVED_QUOTE_WAIT_MS;
    // A key a pane lets go of becomes the most recently used entry of its store.
    this.events = new MarketDataCoordinatorEvents(options.frames, {
      watched: (key) => { for (const store of this.retainedStores) store.watch(key); },
      released: (key) => { for (const store of this.retainedStores) store.release(key); },
    });
    this.quoteSubscriptionManager = new QuoteSubscriptionManager(
      dataProvider,
      (instrument, batch) => this.applyStreamBatch(instrument, batch),
      options.frames,
      (key) => this.streamTickFollowers.has(key),
    );
  }

  /** Ranges that carry more than the stored quote alone. */
  followStreamTicks(keys: readonly string[], listener: () => void): StreamTickFollow {
    return this.collectStreamTicks<StreamTickRange>(keys, listener, "ranges", (previous, frame) =>
      frame.range ? mergeStreamTickRanges(previous, frame.range) : previous);
  }

  /** Keep store writes in order with the ticks from frames that made no write. */
  followStreamFrames(keys: readonly string[], listener: () => void): StreamTickFollow<StreamTickFrame[]> {
    return this.collectStreamTicks<StreamTickFrame[]>(keys, listener, "frames", (pending = [], frame) => {
      pending.push(frame);
      return pending;
    });
  }

  private collectStreamTicks<T>(
    keys: readonly string[],
    listener: () => void,
    mode: "frames" | "ranges",
    collect: (previous: T | undefined, frame: StreamTickFrame) => T | undefined,
  ): StreamTickFollow<T> {
    let pending = new Map<string, T>();
    const follower = (key: string, frame: StreamTickFrame) => {
      const next = collect(pending.get(key), frame);
      if (next !== undefined) pending.set(key, next);
    };
    let followed = new Set<string>();
    let unsubscribe = () => {};
    let disposed = false;
    const follow = (next: ReadonlySet<string>) => {
      for (const key of followed) {
        if (next.has(key)) continue;
        pending.delete(key);
        const followers = this.streamTickFollowers.get(key);
        followers?.readers.delete(follower);
        if (followers?.readers.size === 0) this.streamTickFollowers.delete(key);
      }
      for (const key of next) {
        if (followed.has(key)) continue;
        const followers = this.streamTickFollowers.get(key);
        if (followers) followers.readers.add(follower);
        else this.streamTickFollowers.set(key, {
          stored: resolveEntryData(this.quoteStore.get(key)),
          readers: new Set([follower]),
        });
      }
      followed = new Set(next);
      // Off before on: a key it stays on keeps the one listener.
      unsubscribe();
      const keys = [...followed];
      const offTicks = this.events.subscribeTicks(keys, listener);
      // A single applied price only notifies store listeners. A listener on
      // both channels hears once when a frame has both a write and a range.
      const offStore = mode === "frames" ? this.events.subscribeKeys(keys, listener) : null;
      unsubscribe = () => {
        offTicks();
        offStore?.();
      };
    };
    follow(new Set(keys));
    return {
      take: () => {
        const taken = pending;
        pending = new Map();
        return taken;
      },
      update: (next) => {
        if (!disposed) follow(new Set(next));
      },
      dispose: () => {
        if (disposed) return;
        disposed = true;
        follow(new Set());
      },
    };
  }

  subscribe(listener: () => void): () => void {
    return this.events.subscribe(listener);
  }

  subscribeKeys(keys: readonly string[], listener: () => void): () => void {
    return this.events.subscribeKeys(keys, listener);
  }

  getVersion(): number {
    return this.events.getVersion();
  }

  getKeyVersion(key: string): number {
    return this.events.getKeyVersion(key);
  }

  getKeysVersion(keys: readonly string[]): number {
    return this.events.getKeysVersion(keys);
  }

  getQuoteEntry(instrument: InstrumentRef): QueryEntry<Quote> {
    const key = buildQuoteKey(instrument);
    const entry = this.quoteStore.get(key);
    this.awaitSavedQuote(key, instrument, entry);
    if (!this.isInterruptedQuote(key, entry, [entry])) return entry;
    let interrupted = this.interruptedQuoteEntries.get(entry);
    if (!interrupted) {
      const quote = resolveEntryData(entry)!;
      const stale = { ...quote, stale: true as const };
      interrupted = { ...entry, data: stale, lastGoodData: entry.lastGoodData === quote ? stale : entry.lastGoodData };
      this.interruptedQuoteEntries.set(entry, interrupted);
    }
    return interrupted;
  }

  /**
   * A quote opened from disk is on its way to being refreshed only while something asks for it. A row below the fold
   * whose stream has no tick, or a listing whose snapshot came from the cache, would show the copy for good: what a
   * pane still shows from disk after the wait is asked for, in one batch.
   */
  private awaitSavedQuote(key: string, instrument: InstrumentRef, entry: QueryEntry<Quote>): void {
    if (this.destroyed || !neverAskedSavedCopy(entry) || this.savedQuotes.has(key)) return;
    this.savedQuotes.set(key, { instrument, since: Date.now() });
    this.savedQuoteTimer ??= this.savedQuoteTimeout(this.savedQuoteWaitMs);
  }

  private savedQuoteTimeout(delayMs: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.savedQuoteTimer = null;
      this.askSavedQuotes();
    }, delayMs);
    (timer as { unref?: () => void }).unref?.();
    return timer;
  }

  private askSavedQuotes(): void {
    if (this.destroyed) return;
    const now = Date.now();
    const due: InstrumentRef[] = [];
    let next = Number.POSITIVE_INFINITY;
    // The rows of one list are read over many milliseconds: those nearly due go in the same request.
    const dueBy = now + this.savedQuoteWaitMs / 10;
    for (const [key, { instrument, since }] of [...this.savedQuotes]) {
      if (since + this.savedQuoteWaitMs > dueBy) {
        next = Math.min(next, since + this.savedQuoteWaitMs);
        continue;
      }
      this.savedQuotes.delete(key);
      if (this.events.hasKeyListeners(key) && neverAskedSavedCopy(this.quoteStore.get(key))) due.push(instrument);
    }
    if (next < Number.POSITIVE_INFINITY) this.savedQuoteTimer ??= this.savedQuoteTimeout(next - now);
    if (due.length > 0) this.loadQuotesBatch(due).catch(logFailure("market-data.coordinator.index", "Refreshing saved quotes failed"));
  }

  /** The quote stream went down at `since`, or runs again (null). */
  setQuoteStreamDown(since: number | null): void {
    if (this.destroyed || this.quoteStreamDownSince === since) return;
    this.quoteStreamDownSince = since;
    this.interruptedQuoteEntries = new WeakMap();
    this.bumpStreamingQuotes();
    if (this.quoteStreamGraceTimer) clearTimeout(this.quoteStreamGraceTimer);
    this.quoteStreamGraceTimer = since == null ? null : setTimeout(() => {
      this.quoteStreamGraceTimer = null;
      if (this.quoteStreamDownSince === since) this.bumpStreamingQuotes();
    }, Math.max(0, since + DELAYED_STREAM_OUTAGE_GRACE_MS - Date.now()) + 1_000);
  }

  private bumpStreamingQuotes(): void {
    for (const key of this.quoteSubscriptionManager.streamingKeys()) this.events.bump(key);
  }

  /**
   * A streamed quote shown from entries none of which was written since the stream went down, whose
   * market could have printed since: for a delayed quote, for at least DELAYED_STREAM_OUTAGE_GRACE_MS of that time.
   */
  private isInterruptedQuote(key: string, quoteEntry: QueryEntry<Quote>, entries: ReadonlyArray<QueryEntry<unknown>>): boolean {
    const since = this.quoteStreamDownSince;
    if (since == null) return false;
    const quote = resolveEntryData(quoteEntry);
    if (!quote || quote.stale === true || !this.quoteSubscriptionManager.isStreaming(key)
      || !entries.every((entry) => (entry.fetchedAt ?? 0) <= since)) return false;
    const until = Date.now() - (quote.dataSource === "delayed" ? DELAYED_STREAM_OUTAGE_GRACE_MS : 0);
    return until >= since && couldQuoteHavePrintedSince(quote, since, until);
  }

  getSnapshotEntry(instrument: InstrumentRef): QueryEntry<TickerFinancials> {
    return this.snapshotStore.get(buildSnapshotKey(instrument));
  }

  getChartEntry(request: ChartRequest): QueryEntry<PricePoint[]> {
    return this.chartStore.get(buildChartKey(request));
  }

  getOptionsEntry(request: OptionsRequest): QueryEntry<OptionsChain> {
    return this.optionsStore.get(buildOptionsKey(request));
  }

  getSecFilingsEntry(request: SecFilingsRequest): QueryEntry<SecFilingItem[]> {
    return this.secFilingsStore.get(buildSecFilingsKey(request));
  }

  getSecContentEntry(accessionNumber: string): QueryEntry<string | null> {
    return this.secContentStore.get(buildSecContentKey(accessionNumber));
  }

  getSecDocumentsEntry(accessionNumber: string): QueryEntry<SecFilingDocument[]> {
    return this.secDocumentsStore.get(buildSecDocumentsKey(accessionNumber));
  }

  getArticleSummaryEntry(url: string): QueryEntry<string | null> {
    return this.articleSummaryStore.get(buildArticleSummaryKey(url));
  }

  getFxEntry(currency: string): QueryEntry<number> {
    return this.fxStore.get(buildFxKey(currency));
  }

  /** Building the merged view re-normalizes the whole price history, and every consumer asks for it on every render. */
  private readonly financialsSnapshotCache = new Map<string, {
    snapshotEntry: QueryEntry<TickerFinancials>;
    quoteEntry: QueryEntry<Quote>;
    chartEntry: QueryEntry<PricePoint[]>;
    streamDownSince: number | null;
    /** Whether the quote read as interrupted: a market that opens while the stream is down turns it. */
    interrupted: boolean;
    financials: TickerFinancials | null;
  }>();

  getTickerFinancialsSync(instrument: InstrumentRef): TickerFinancials | null {
    const key = buildSnapshotKey(instrument);
    const quoteKey = buildQuoteKey(instrument);
    const snapshotEntry = this.getSnapshotEntry(instrument);
    // The quote as stored: it is resolved against the snapshot's first, and marked stale after.
    const quoteEntry = this.quoteStore.get(quoteKey);
    this.awaitSavedQuote(quoteKey, instrument, quoteEntry);
    const chartEntry = this.getChartEntry(createBaselineChartRequest(instrument));
    const streamDownSince = this.quoteStreamDownSince;
    const interrupted = this.isInterruptedQuote(quoteKey, quoteEntry, [quoteEntry, snapshotEntry]);
    const cached = this.financialsSnapshotCache.get(key);
    if (
      cached
      && sameQueryEntry(cached.snapshotEntry, snapshotEntry)
      && sameQueryEntry(cached.quoteEntry, quoteEntry)
      && sameQueryEntry(cached.chartEntry, chartEntry)
      && cached.streamDownSince === streamDownSince
      && cached.interrupted === interrupted
    ) {
      return cached.financials;
    }
    // A withdrawal may have arrived after this snapshot was cached.
    const data = resolveEntryData(snapshotEntry);
    const filtered = data && currentBookFinancials(data, quoteBooks(quoteEntry));
    let financials = buildTickerFinancialsSnapshot(filtered === data ? snapshotEntry
      : { ...snapshotEntry, data: filtered, lastGoodData: filtered }, quoteEntry, chartEntry);
    // Marked after the quote is resolved: a stale streamed quote must not hand the price back to an older snapshot's.
    if (financials?.quote && financials.quote.stale !== true && interrupted) {
      financials = { ...financials, quote: { ...financials.quote, stale: true } };
    }
    if (financials?.quote && savedCopyAt(financials.quote) != null && awaitsRefresh(quoteEntry)
      && !snapshotEntry.error && !snapshotEntry.refreshFailed) {
      financials = { ...financials, quote: markSavedCopyRefreshing(financials.quote) };
    }
    this.financialsSnapshotCache.set(key, { snapshotEntry, quoteEntry, chartEntry, streamDownSince, interrupted, financials });
    return financials;
  }

  /**
   * The ticker change lookup for an instrument's symbol (`startTickerChangeLookup`), through this
   * coordinator's source: what `listingFateGate` reads beside the quote.
   */
  lookupTickerChanges(instrument: InstrumentRef): TickerChangeLookup {
    const listing = fateListing(instrument);
    return startTickerChangeLookup(listing ? this.dataProvider : null, listing?.symbol ?? "", listing?.exchange);
  }

  /**
   * What became of an instrument's listing (`loadListingFate`): its quote as this store has or loads it,
   * its changes from `lookupTickerChanges`.
   */
  async loadListingFate(instrument: InstrumentRef): Promise<ListingFate> {
    const listing = fateListing(instrument);
    if (!listing) return NO_FATE;
    const quote = this.loadQuote(instrument).then(resolveEntryData, logFailure("market-data.coordinator.index", "Loading a listing fate quote failed", null));
    return loadListingFate(listing, this.dataProvider, { quote, changes: this.lookupTickerChanges(instrument) });
  }

  /**
   * When a listing with no quote last traded (`loadNoQuoteLastTraded`), as `quote`, `ticker` and
   * `history` say it ("STPP last traded 2020-07-16; no longer listed"): null for one that has a quote, traded within the month, or is a broker's contract.
   */
  loadNoQuoteEnding(instrument: InstrumentRef): Promise<NoQuoteLastTrade | null> {
    const listing = fateListing(instrument);
    if (!listing) return Promise.resolve(null);
    const key = `${listing.symbol}\u001f${listing.exchange}`;
    let pending = this.noQuoteEndings.get(key);
    if (!pending) {
      pending = this.loadQuote(instrument)
        .then(resolveEntryData, logFailure("market-data.coordinator.index", "Loading a stopped listing's quote failed", null))
        .then((quote) => quote ? null : loadNoQuoteLastTraded(listing, this.dataProvider));
      this.noQuoteEndings.set(key, pending);
    }
    return pending;
  }

  /**
   * The instrument's dividends, splits and earnings dates from this coordinator's source,
   * which caches them; null from a source that has none.
   */
  async loadCorporateActions(instrument: InstrumentRef): Promise<CorporateActionsData | null> {
    if (!this.dataProvider.getCorporateActions) return null;
    return this.dataProvider.getCorporateActions(instrument.symbol, instrument.exchange ?? "");
  }

  primeCachedFinancials(entries: Array<{ instrument: InstrumentRef; financials: TickerFinancials }>): void {
    for (const { instrument, financials } of entries) {
      primeFinancialsCache(this.financialCacheStores, instrument, financials, this.dataProvider.id);
    }
  }

  prefetchTicker(instrument: InstrumentRef | null | undefined): void {
    if (!instrument) return;
    const snapshotKey = buildSnapshotKey(instrument);
    if (this.events.hasKeyListeners(snapshotKey) || !this.snapshotStore.hasSaved(snapshotKey)) {
      void this.loadSnapshot(instrument).catch(logFailure("market-data.coordinator.index", "Loading a financial snapshot failed"));
    }
    const chartRequest = createBaselineChartRequest(instrument);
    const chartKey = buildChartKey(chartRequest);
    if (this.events.hasKeyListeners(chartKey) || !this.chartStore.hasSaved(chartKey)) {
      void this.loadChart(chartRequest).catch(logFailure("market-data.coordinator.index", "Loading chart data failed"));
    }
  }

  /**
   * Loads only what the caches lack for an instrument. Rows the user is about
   * to land on should have something to show; whether that something is
   * stale is for the pane that shows it to decide, so a warm-up never issues
   * a refresh of data that is already there.
   */
  warmTickerGaps(instrument: InstrumentRef | null | undefined): void {
    if (!instrument) return;
    if (!this.snapshotStore.hasSaved(buildSnapshotKey(instrument)) && resolveEntryData(this.getSnapshotEntry(instrument)) == null) {
      void this.loadSnapshot(instrument).catch(logFailure("market-data.coordinator.index", "Loading a financial snapshot failed"));
    }
    this.warmBaselineBars(instrument);
  }

  /** The bars an instrument's sparkline draws, only when the caches hold none. */
  warmBaselineBars(instrument: InstrumentRef): void {
    const chartRequest = createBaselineChartRequest(instrument);
    if (!this.chartStore.hasSaved(buildChartKey(chartRequest)) && resolveEntryData(this.getChartEntry(chartRequest)) == null) {
      void this.loadChart(chartRequest).catch(logFailure("market-data.coordinator.index", "Loading chart data failed"));
    }
  }

  /** Remembers how to ask again for `key` (`reloadAfterOutage`). */
  private rememberReload<T>(key: string, store: QueryStore<T>, reload: () => Promise<unknown>, batch?: RememberedReload["batch"]): void {
    this.reloads.set(key, { entry: () => store.get(key), reload, batch });
    if (this.reloads.size <= this.reloadsPruneAt) return;
    for (const remembered of this.reloads.keys()) {
      if (!this.events.hasKeyListeners(remembered)) this.reloads.delete(remembered);
    }
    this.reloadsPruneAt = Math.max(REMEMBERED_RELOADS_PRUNE_AT, this.reloads.size * 2);
  }

  /**
   * The data service answers again after an outage. A failure from before now
   * no longer holds a load back, and what a pane still shows that failed is
   * asked again (`sweepAfterOutage`), at most once per
   * OUTAGE_RELOAD_MIN_INTERVAL_MS: a recovery inside that window is swept at
   * its end.
   */
  reloadAfterOutage(): void {
    if (this.destroyed) return;
    this.failuresBefore = Date.now();
    if (this.outageSweepTimer) return;
    const waitMs = this.lastOutageSweepAt + OUTAGE_RELOAD_MIN_INTERVAL_MS - Date.now();
    if (waitMs <= 0) {
      this.sweepAfterOutage();
      return;
    }
    const timer = setTimeout(() => {
      this.outageSweepTimer = null;
      this.sweepAfterOutage();
    }, waitMs);
    (timer as { unref?: () => void }).unref?.();
    this.outageSweepTimer = timer;
  }

  /**
   * Asks again for what a pane still shows that failed, and for what waits on
   * a request sent into the outage, should that request fail. Keys no pane
   * watches are left until something asks.
   */
  private sweepAfterOutage(): void {
    if (this.destroyed) return;
    this.lastOutageSweepAt = Date.now();
    const failed: RememberedReload[] = [];
    for (const [key, remembered] of [...this.reloads]) {
      if (!this.events.hasKeyListeners(key)) {
        this.reloads.delete(key);
        continue;
      }
      const current = remembered.entry();
      if (current.phase === "loading" || current.phase === "refreshing") {
        // Joins the request in flight; a failure it ends in was the outage's.
        void remembered.reload().then(() => {
          if (hasFailedLoad(remembered.entry())) this.retryAfterOutage(remembered);
        }).catch(outageReloadFailed);
      } else if (hasFailedLoad(current)) {
        failed.push(remembered);
      }
    }
    void this.reloadTogether(failed);
  }

  /** A load in flight at a sweep failed: asked again with the others that fail with it (one deadline, one dropped connection). */
  private retryAfterOutage(remembered: RememberedReload): void {
    if (this.destroyed) return;
    this.outageRetries.push(remembered);
    if (this.outageRetryTimer) return;
    this.outageRetryTimer = setTimeout(() => {
      this.outageRetryTimer = null;
      const retries = this.outageRetries;
      this.outageRetries = [];
      void this.reloadTogether(retries);
    }, 0);
  }

  /**
   * Asks again for keys an outage failed: the quotes in one batch request,
   * the snapshots in another, and the rest OUTAGE_RELOAD_CONCURRENCY at a
   * time, rather than one request per symbol all at once.
   */
  private async reloadTogether(remembered: readonly RememberedReload[]): Promise<void> {
    const quotes: InstrumentRef[] = [];
    const snapshots: InstrumentRef[] = [];
    const rest: Array<() => Promise<unknown>> = [];
    for (const { batch, reload } of remembered) {
      if (batch?.kind === "quote") quotes.push(batch.instrument);
      else if (batch?.kind === "snapshot") snapshots.push(batch.instrument);
      else rest.push(reload);
    }
    const runs: Array<() => Promise<unknown>> = [...rest];
    if (quotes.length > 0) runs.unshift(() => this.loadQuotesBatch(quotes));
    if (snapshots.length > 0) runs.unshift(() => this.loadSnapshotsBatch(snapshots));
    await Promise.all(runs.map((run) => this.outageReloadGate(async () => {
      if (!this.destroyed) await run();
    }).catch(outageReloadFailed)));
  }

  private runSingleFlight<T>(key: string, task: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing) {
      return existing as Promise<T>;
    }
    const promise = task().finally(() => {
      this.inFlight.delete(key);
    });
    this.inFlight.set(key, promise);
    return promise;
  }

  async loadSnapshot(
    instrument: InstrumentRef,
    options: { forceRefresh?: boolean } = {},
  ): Promise<QueryEntry<TickerFinancials>> {
    this.rememberReload(buildSnapshotKey(instrument), this.snapshotStore, () => this.loadSnapshot(instrument), { kind: "snapshot", instrument });
    return loadFinancialsSnapshotEntry({
      dataProvider: this.dataProvider,
      instrument,
      options,
      runSingleFlight: (key, task) => this.runSingleFlight(key, task),
      stores: this.financialCacheStores,
      failuresBefore: this.failuresBefore,
    });
  }

  async loadSnapshotsBatch(
    instruments: InstrumentRef[],
    options: { forceRefresh?: boolean } = {},
  ): Promise<QueryEntry<TickerFinancials>[]> {
    for (const instrument of instruments) {
      this.rememberReload(buildSnapshotKey(instrument), this.snapshotStore, () => this.loadSnapshot(instrument), { kind: "snapshot", instrument });
    }
    return loadFinancialsSnapshotBatch({
      dataProvider: this.dataProvider,
      instruments,
      options,
      runSingleFlight: (key, task) => this.runSingleFlight(key, task),
      stores: this.financialCacheStores,
      failuresBefore: this.failuresBefore,
    });
  }

  async loadQuote(
    instrument: InstrumentRef,
    options: { forceRefresh?: boolean } = {},
  ): Promise<QueryEntry<Quote>> {
    this.rememberReload(buildQuoteKey(instrument), this.quoteStore, () => this.loadQuote(instrument), { kind: "quote", instrument });
    return loadQuoteEntry({
      dataProvider: this.dataProvider,
      instrument,
      options,
      quoteStore: this.quoteStore,
      runSingleFlight: (key, task) => this.runSingleFlight(key, task),
      resolveQuote: (targetInstrument, quote) => this.resolveIncomingQuote(targetInstrument, quote).quote,
    });
  }

  async loadQuotesBatch(
    instruments: InstrumentRef[],
    options: { forceRefresh?: boolean } = {},
  ): Promise<QueryEntry<Quote>[]> {
    for (const instrument of instruments) {
      this.rememberReload(buildQuoteKey(instrument), this.quoteStore, () => this.loadQuote(instrument), { kind: "quote", instrument });
    }
    return loadQuoteBatchEntries({
      dataProvider: this.dataProvider,
      instruments,
      options,
      quoteStore: this.quoteStore,
      runSingleFlight: (key, task) => this.runSingleFlight(key, task),
      resolveQuote: (targetInstrument, quote) => this.resolveIncomingQuote(targetInstrument, quote).quote,
    });
  }

  async loadChart(
    request: ChartRequest,
    options: { forceRefresh?: boolean } = {},
  ): Promise<QueryEntry<PricePoint[]>> {
    const key = buildChartKey(request);
    this.chartRequests.set(key, request);
    this.rememberReload(key, this.chartStore, () => this.loadChart(request));
    const current = this.chartStore.get(key);
    const currentData = normalizeFreshChartData(resolveEntryData(current), request, current.history, current.fetchedAt);
    if (!options.forceRefresh && currentData.length > 0 && hasFreshEntryData(current, CHART_CACHE_TTL_MS)) {
      if (currentData !== resolveEntryData(current)) {
        return this.chartStore.update(key, (entry) =>
          ({ ...entry, data: currentData, lastGoodData: currentData })
        );
      }
      return current;
    }
    // A fresh whole-history entry already holds every bar a newestBars read asks for.
    if (!options.forceRefresh && request.newestBars) {
      const wholeRequest: ChartRequest = { ...request, newestBars: undefined };
      const whole = this.chartStore.get(buildChartKey(wholeRequest));
      const wholeData = normalizeFreshChartData(resolveEntryData(whole), wholeRequest, whole.history, whole.fetchedAt);
      if (wholeData.length > 0 && hasFreshEntryData(whole, CHART_CACHE_TTL_MS)) {
        return whole;
      }
    }
    const flightKey = options.forceRefresh ? `${key}|refresh` : key;
    return this.runSingleFlight(flightKey, async () => {
      this.chartStore.update(key, (current) => createChartLoadingEntry({
        key,
        request,
        current,
        chartRequests: this.chartRequests,
        getEntry: (entryKey) => this.chartStore.get(entryKey),
        resolveEntryData,
      }));
      const startedAt = Date.now();
      try {
        const requested: HistoryResultRequest = request.granularity === "detail" && request.startDate && request.endDate && request.barSize
          ? { kind: "detail", start: request.startDate, end: request.endDate, interval: request.barSize }
          : request.granularity === "resolution" && request.resolution
            ? { kind: "resolution", range: request.bufferRange, resolution: request.resolution }
            : { kind: "range", range: request.bufferRange };
        const context = { ...toMarketDataContext(request.instrument),
          cacheMode: options.forceRefresh ? "refresh" as const : "default" as const,
          ...(request.newestBars ? { newestBars: true } : {}) };
        const load = (historyRequest: HistoryResultRequest) => fetchHistoryResult(this.dataProvider,
          request.instrument.symbol, request.instrument.exchange ?? "", historyRequest, context);
        const result = await load(requested) ?? await load({ kind: "range", range: request.bufferRange });
        if (!result) throw new Error("No chart history method is available");
        const { points, ...history } = result;
        // The router answers a copy short of the latest session only when a
        // refetch failed, and that saved copy beats an empty chart.
        const data = normalizePriceHistory(points);
        const source = result.sourceKey ?? this.dataProvider.id;
        const status = hasUsablePriceHistory(data) ? "success" : "empty";
        const attempts = [createAttempt(source, startedAt, status, status === "empty" ? "NO_DATA" : undefined)];
        return this.chartStore.update(key, (current) => readyChartEntry(freshChartFallback(current, request), data.length > 0 ? data : null, source, attempts, history));
      } catch (error) {
        const classified = classifyError(error);
        const attempt = createAttempt(this.dataProvider.id, startedAt, failureStatus(error, classified), classified.reasonCode, classified.message);
        return this.chartStore.update(key, (current) => errorEntry(freshChartFallback(current, request), attempt));
      }
    });
  }

  /** Whether expiries asked together reach the source in batch requests (`DataProvider.batchesReads`). */
  batchesOptions(): Promise<boolean> {
    return readsInBatches(this.dataProvider, "getOptionsChain");
  }

  /**
   * `batch`: one of many expiries asked at once, from a source that batches them (`batchesOptions`).
   * `current`: the caller ranks or values the chain, so a stored copy past its stale time waits for
   * the refresh it starts (or joins the one already running) rather than standing in while the app
   * reads it again in the background. One read either way; a refresh that fails leaves its error on
   * the entry beside the stored copy.
   */
  async loadOptions(
    request: OptionsRequest,
    options: { forceRefresh?: boolean; batch?: boolean; current?: boolean } = {},
  ): Promise<QueryEntry<OptionsChain>> {
    const key = buildOptionsKey(request);
    this.rememberReload(key, this.optionsStore, () => this.loadOptions(request, { batch: options.batch }));
    const loadingKey = options.forceRefresh ? `${key}|refresh` : options.current ? `${key}|current` : key;
    const existing = this.optionsLoads.get(loadingKey);
    if (existing) return existing;
    const load = async (): Promise<QueryEntry<OptionsChain>> => {
      if (request.expirationDate != null && !options.forceRefresh) {
        const defaultKey = buildOptionsKey({ instrument: request.instrument });
        // A concurrent OMON catalogue request already contains one actual slice.
        // Wait for its identity before requesting the same expiry again. A
        // stored catalogue read again in the background is that request too:
        // a long-lived app's OMON opens on its saved copy, and asking for the
        // expiry beside it built the chain twice. Another expiry than the
        // stored slice's is read beside that refresh, not after it.
        await (this.optionsLoads.get(`${defaultKey}|refresh`) ?? this.optionsLoads.get(defaultKey));
        if (isOptionsSliceOf(this.optionsStore.get(defaultKey).data, request.expirationDate)) await this.backgroundRefresh(defaultKey);
        const catalogue = this.optionsStore.get(defaultKey);
        const now = Date.now();
        const fresh = (entry: QueryEntry<OptionsChain>) => hasFreshReadyEntry(entry, OPTIONS_CACHE_TTL_MS, now)
          && !entry.error && (entry.staleAt == null || entry.staleAt > now);
        if (fresh(catalogue) && isOptionsSliceOf(catalogue.data, request.expirationDate)
          && catalogue.data!.expirationDates.includes(request.expirationDate)) {
          const current = this.optionsStore.get(key);
          const currentNewer = current.fetchedAt != null && (current.fetchedAt > (catalogue.fetchedAt ?? 0)
            || (current.fetchedAt === catalogue.fetchedAt && (current.responseSequence ?? 0) >= (catalogue.responseSequence ?? 0)));
          if (fresh(current) && currentNewer) return current;
          if (!currentNewer && !current.error && current.phase !== "loading" && current.phase !== "refreshing") {
            this.optionsStore.set(key, catalogue);
            return catalogue;
          }
        }
      }
      const context = { ...toMarketDataContext(request.instrument), ...(options.batch ? { batch: true } : {}) };
      return this.loadCachedQuery("getOptionsChain", [request.instrument.symbol, request.instrument.exchange, request.expirationDate, context], key, this.optionsStore, options.forceRefresh, (value) => value.expirationDates.length === 0, options.current) ?? loadOptionsEntry({
        dataProvider: this.dataProvider,
        forceRefresh: options.forceRefresh,
        batch: options.batch,
        request,
        store: this.optionsStore,
        runSingleFlight: (flightKey, task) => this.runSingleFlight(flightKey, task),
      });
    };
    const loading = load();
    this.optionsLoads.set(loadingKey, loading);
    try { return await loading; }
    finally { if (this.optionsLoads.get(loadingKey) === loading) this.optionsLoads.delete(loadingKey); }
  }

  private loadAuxiliary<K extends CachedAssetMethod>(
    key: string,
    store: QueryStore<CachedAssetValue<K>>,
    method: K,
    args: CachedAssetArgs<K>,
    reload: () => Promise<unknown>,
    fallback: () => Promise<QueryEntry<CachedAssetValue<K>>>,
    forceRefresh?: boolean,
    isEmpty?: (value: CachedAssetValue<K>) => boolean,
  ): Promise<QueryEntry<CachedAssetValue<K>>> {
    this.rememberReload(key, store, reload);
    return this.loadCachedQuery(method, args, key, store, forceRefresh, isEmpty) ?? fallback();
  }

  loadSecFilings(request: SecFilingsRequest, options: { forceRefresh?: boolean } = {}): Promise<QueryEntry<SecFilingItem[]>> {
    return this.loadAuxiliary(
      buildSecFilingsKey(request), this.secFilingsStore, "getSecFilings",
      [request.instrument.symbol, request.count ?? 50, request.instrument.exchange, toMarketDataContext(request.instrument)],
      () => this.loadSecFilings(request),
      () => loadSecFilingsEntry({ forceRefresh: options.forceRefresh, dataProvider: this.dataProvider, request, store: this.secFilingsStore, runSingleFlight: (key, task) => this.runSingleFlight(key, task) }),
      options.forceRefresh, (value) => value.length === 0,
    );
  }

  loadSecFilingContent(filing: SecFilingItem, options: { forceRefresh?: boolean } = {}): Promise<QueryEntry<string | null>> {
    return this.loadAuxiliary(
      buildSecContentKey(filing.accessionNumber), this.secContentStore, "getSecFilingContent", [filing],
      () => this.loadSecFilingContent(filing),
      () => loadSecFilingContentEntry({ forceRefresh: options.forceRefresh, dataProvider: this.dataProvider, filing, store: this.secContentStore, runSingleFlight: (key, task) => this.runSingleFlight(key, task) }),
      options.forceRefresh,
    );
  }

  loadSecFilingDocuments(filing: SecFilingItem, options: { forceRefresh?: boolean } = {}): Promise<QueryEntry<SecFilingDocument[]>> {
    return this.loadAuxiliary(
      buildSecDocumentsKey(filing.accessionNumber), this.secDocumentsStore, "getSecFilingDocuments", [filing],
      () => this.loadSecFilingDocuments(filing),
      () => loadSecFilingDocumentsEntry({ forceRefresh: options.forceRefresh, dataProvider: this.dataProvider, filing, store: this.secDocumentsStore, runSingleFlight: (key, task) => this.runSingleFlight(key, task) }),
      options.forceRefresh, (value) => value.length === 0,
    );
  }

  loadArticleSummary(url: string): Promise<QueryEntry<string | null>> {
    return this.loadAuxiliary(
      buildArticleSummaryKey(url), this.articleSummaryStore, "getArticleSummary", [url],
      () => this.loadArticleSummary(url),
      () => loadArticleSummaryEntry({ dataProvider: this.dataProvider, url, store: this.articleSummaryStore, runSingleFlight: (key, task) => this.runSingleFlight(key, task) }),
    );
  }

  loadFxRate(currency: string, options: { forceRefresh?: boolean } = {}): Promise<QueryEntry<number>> {
    return this.loadAuxiliary(
      buildFxKey(currency), this.fxStore, "getExchangeRate", [currency],
      () => this.loadFxRate(currency),
      () => loadFxRateEntry({ dataProvider: this.dataProvider, currency, forceRefresh: options.forceRefresh, store: this.fxStore, runSingleFlight: (key, task) => this.runSingleFlight(key, task) }),
      options.forceRefresh,
    );
  }

  /** Settles with the background refresh of the stored copy under `key`, when one is running; whatever it answers. */
  private async backgroundRefresh(key: string): Promise<void> {
    const query = this.cachedQueries.get(key)?.query;
    // A load while one runs joins it: no request of its own.
    if (query?.getSnapshot().loading) {
      await query.load().catch(() => {
        // Intentional ignore: a refresh that failed leaves its error on the entry, which the caller reads.
      });
    }
  }

  /** QueryStore is only a renderer projection here; the provider owns age and refreshes. */
  private loadCachedQuery<K extends CachedAssetMethod>(
    method: K,
    args: CachedAssetArgs<K>,
    key: string,
    store: QueryStore<CachedAssetValue<K>>,
    force = false,
    isEmpty: (value: CachedAssetValue<K>) => boolean = (value) => value == null,
    /** Wait for a stale copy's refresh even where the provider revalidates in the background (`loadOptions`' `current`). */
    current = false,
  ): Promise<QueryEntry<CachedAssetValue<K>>> | undefined {
    if (this.destroyed) return Promise.resolve(store.get(key));
    const query = this.dataProvider.getCachedQuery?.(method, args);
    if (!query) return undefined;
    const update = () => {
      const { result, loading, error } = query.getSnapshot();
      const current = store.get(key);
      const empty = result != null && isEmpty(result.value);
      // An empty options catalogue is itself a successful observation. Retain
      // it through errors so old expirations cannot return via lastGoodData.
      const value = result && (!empty || method === "getOptionsChain") ? result.value : null;
      const classified = error ? classifyError(error) : null;
      if (!result && current.savedCopyAt != null) {
        store.set(key, { ...current, phase: loading ? "refreshing" : "ready", error: classified });
        return;
      }
      store.set(key, {
        phase: loading ? (result ? "refreshing" : "loading") : result ? "ready" : "error",
        data: value,
        // FX query ownership includes the maximum source age. A null result
        // means there is no valid conversion fallback left to project.
        lastGoodData: value ?? (method === "getExchangeRate" ? null : current.lastGoodData),
        source: result?.source ?? null,
        fetchedAt: result?.fetchedAt ?? null,
        savedCopyAt: cachedValueSavedAt(result) ?? undefined,
        responseSequence: result?.responseSequence,
        asOf: result?.asOf,
        delayMinutes: result?.delayMinutes,
        staleAt: result?.staleAt ?? null,
        error: classified ?? (!loading && empty ? { reasonCode: "NO_DATA", message: "No data available" } : null),
        // A read that failed with nothing to show records the failure too, so its entry says whether asking again may answer.
        attempts: result ? [createAttempt(result.source, result.fetchedAt, error ? errorStatus(error) : empty ? "empty" : "success", classified?.reasonCode, classified?.message)]
          : error ? [createAttempt(this.dataProvider.id, Date.now(), errorStatus(error), classified?.reasonCode, classified?.message)] : [],
      });
    };
    const existing = this.cachedQueries.get(key);
    if (existing?.query !== query) {
      existing?.dispose();
      this.cachedQueries.set(key, { query, dispose: query.subscribe(update) });
      update();
    }
    const settle = (loaded: boolean) => {
      if (this.destroyed) return store.get(key);
      const held = this.cachedQueries.get(key)?.query;
      // An entry evicted while it loaded goes back: its caller asked for it just now.
      if (!held || (loaded && held === query)) update();
      return store.get(key);
    };
    // A CLI report exits before a background refresh lands, so it would
    // print a stale entry (options chains stay stored for two days).
    return query.load({ force, background: !current && (this.dataProvider.revalidatesInBackground ?? true) }).then(
      () => settle(true),
      () => settle(false),
    );
  }

  destroy(): void {
    this.destroyed = true;
    this.quoteSubscriptionManager.dispose();
    this.events.dispose();
    for (const { dispose } of this.cachedQueries.values()) dispose();
    this.cachedQueries.clear();
    this.streamQuoteBaselines.clear();
    this.streamTickFollowers.clear();
    this.reloads.clear();
    if (this.outageSweepTimer) clearTimeout(this.outageSweepTimer);
    if (this.outageRetryTimer) clearTimeout(this.outageRetryTimer);
    if (this.quoteStreamGraceTimer) clearTimeout(this.quoteStreamGraceTimer);
    if (this.savedQuoteTimer) clearTimeout(this.savedQuoteTimer);
    this.savedQuoteTimer = null;
    this.savedQuotes.clear();
    this.quoteStreamGraceTimer = null;
    this.outageSweepTimer = null;
    this.outageRetryTimer = null;
    this.outageRetries = [];
    for (const timer of this.fxLegTimers.values()) clearTimeout(timer);
    this.fxLegTimers.clear();
  }

  subscribeQuotes(targets: QuoteSubscriptionRequest[]): QuoteSubscriptionHandle {
    return this.quoteSubscriptionManager.subscribe(targets);
  }

  /**
   * Streams the USD pair behind each currency so converted values move with
   * the market. The pairs ride the normal quote subscription (one per pair,
   * shared by every caller) at background priority, and their mids replace
   * the loaded rate while they are current; the loaded rate stays the fallback.
   */
  subscribeFxRates(currencies: readonly string[]): QuoteSubscriptionHandle {
    const legs = new Map<string, FxLeg>();
    for (const currency of currencies) {
      const leg = fxLegForCurrency(currency);
      if (!leg) continue;
      const key = buildQuoteKey(leg.instrument);
      legs.set(key, leg);
      this.fxLegsByQuoteKey.set(key, leg);
      this.fxLegsByCurrency.set(leg.currency, leg);
    }
    return this.quoteSubscriptionManager.subscribe([...legs.values()].map((leg) => ({
      instrument: leg.instrument,
      priority: { visible: false, selected: false, weight: 20 },
    })));
  }

  private applyLiveFxLeg(leg: FxLeg, quote: Quote | undefined): void {
    if (!quote || quote.stale === true) return;
    const now = Date.now();
    // Only a current observation is a live rate; a delayed or quiet pair
    // leaves the loaded rate in charge.
    if (!Number.isFinite(quote.lastUpdated) || quote.lastUpdated <= 0
      || fxObservationAgeMs(quote.lastUpdated, now) > FX_LIVE_RATE_MAX_OBSERVATION_AGE_MS) return;
    const observedAt = Math.min(quote.lastUpdated, now);
    const rate = fxRateFromLegQuote(leg, quote);
    if (rate == null) return;
    // Without a loaded rate there is nothing to catch a wrong pair or a bad print.
    const reference = this.loadedFxRates.get(leg.currency);
    if (reference == null || Math.abs(rate / reference.rate - 1) > FX_LIVE_RATE_MAX_DEVIATION) return;
    if (reference.asOf != null && reference.asOf > observedAt) return;
    const previous = this.liveFxRates.get(leg.currency);
    if (previous && Math.abs(rate / previous.rate - 1) < FX_LIVE_RATE_MIN_CHANGE && now - previous.receivedAt < FX_LIVE_RATE_REFRESH_MS) return;
    // A clock set back counts as time up rather than freezing the rate.
    const wait = previous && now >= previous.receivedAt ? previous.receivedAt + FX_LIVE_RATE_MIN_INTERVAL_MS - now : 0;
    if (wait > 0) {
      this.scheduleLiveFxLeg(leg, wait);
      return;
    }
    this.liveFxRates.set(leg.currency, { rate, observedAt, receivedAt: now });
    const key = buildFxKey(leg.currency);
    this.writingLiveFxRate = true;
    try {
      this.fxStore.set(key, this.fxStore.get(key));
    } finally {
      this.writingLiveFxRate = false;
    }
  }

  /** Applies the leg's latest frame once the interval since the last write is up. */
  private scheduleLiveFxLeg(leg: FxLeg, delayMs: number): void {
    if (this.destroyed || this.fxLegTimers.has(leg.currency)) return;
    const timer = setTimeout(() => {
      this.fxLegTimers.delete(leg.currency);
      if (!this.destroyed) this.applyLiveFxLeg(leg, this.fxLegFrames.get(leg.currency));
    }, delayMs);
    (timer as { unref?: () => void }).unref?.();
    this.fxLegTimers.set(leg.currency, timer);
  }

  private projectLiveFxRate(key: string, entry: QueryEntry<number>): QueryEntry<number> {
    const currency = key.slice(key.indexOf(":") + 1);
    const live = this.liveFxRates.get(currency);
    const loaded = entry.data ?? entry.lastGoodData;
    // A loading or error entry built from the current one still carries the
    // streamed value; only a rate a request produced is a reference.
    if (!this.writingLiveFxRate && loaded != null && Number.isFinite(loaded) && loaded > 0 && loaded !== live?.rate) {
      const firstReference = !this.loadedFxRates.has(currency);
      const asOf = typeof entry.asOf === "number" && Number.isFinite(entry.asOf) ? entry.asOf : null;
      this.loadedFxRates.set(currency, { rate: loaded, asOf });
      // A pair that streamed before any rate loaded can be checked now.
      const leg = firstReference && !live ? this.fxLegsByCurrency.get(currency) : undefined;
      if (leg) queueMicrotask(() => this.applyLiveFxLeg(leg, this.fxLegFrames.get(leg.currency)));
    }
    if (!live || fxObservationAgeMs(live.observedAt, Date.now()) > FX_LIVE_RATE_MAX_AGE_MS) return entry;
    // A request that observed the market after the last tick is the better rate.
    const loadedAsOf = this.loadedFxRates.get(currency)?.asOf;
    if (loadedAsOf != null && loadedAsOf > live.observedAt) return entry;
    if (entry.data === live.rate && entry.asOf === live.observedAt) return entry;
    return {
      ...entry,
      phase: "ready",
      data: live.rate,
      lastGoodData: live.rate,
      error: null,
      asOf: live.observedAt,
      fetchedAt: Math.max(entry.fetchedAt ?? 0, live.receivedAt),
      staleAt: fxFreshUntil(live.observedAt, FX_LIVE_RATE_STALE_MS),
    };
  }

  private quoteChanged(key: string): void {
    // Capture loads at publication, before another frame can replace the
    // price. A refresh that keeps the same quote is only a state change.
    const followers = this.streamTickFollowers.get(key);
    if (followers) {
      const quote = resolveEntryData(this.quoteStore.get(key));
      if (quote !== followers.stored) {
        followers.stored = quote;
        if (quote?.delivery === "stream" && !quote.stale && !isUnpricedWithdrawal(quote)) this.passStreamTicks(key, { quote, range: null });
      }
    }
    this.events.bump(key);
  }

  private applyStreamBatch(instrument: InstrumentRef, { latest, ticks, books }: PendingTicks<Quote>): void {
    if (latest) {
      this.applyStreamQuote(instrument, latest, ticks);
      if (books && (books.size > 1 || latest.overnightPriceKind !== "mark")) {
        const key = buildQuoteKey(instrument);
        const current = this.quoteStore.get(key);
        const next = withRecoveredBooks(current, books);
        if (next !== current) this.quoteStore.set(key, next);
      }
    }
    if (books) for (const { withdrawal } of books.values()) {
      if (withdrawal) this.applyStreamQuote(instrument, withdrawal);
    }
  }

  private applyStreamQuote(instrument: InstrumentRef, quote: Quote, ticks: StreamTickRange | null = null): void {
    const key = buildQuoteKey(instrument);
    const current = this.quoteStore.get(key);
    const { quote: resolvedQuote, retained } = quote.stale === true
      ? { quote, retained: false } : this.resolveIncomingQuote(instrument, quote);
    const currentQuote = current.data ?? current.lastGoodData;
    const frame = ticks && this.streamTickFrame(instrument, ticks, retained ? null : resolvedQuote, quoteBooks(current));
    if (frame) {
      this.passStreamTicks(key, frame);
      this.events.markTicks(key);
    }
    if (retained && (resolvedQuote === currentQuote || heldQuoteSupersedes(current, resolvedQuote))) return;
    const startedAt = Date.now();
    const receivedAt = retained || resolvedQuote.stale === true ? resolvedQuote.receivedAt : startedAt;
    const storedQuote = receivedAt === resolvedQuote.receivedAt ? resolvedQuote
      : withSavedCopyMarkOf({ ...resolvedQuote, receivedAt }, resolvedQuote);
    if (storedQuote !== resolvedQuote) rememberTickListing(storedQuote, resolvedQuote);
    if (current.savedCopyAt == null && areStreamQuotesEquivalent(currentQuote, storedQuote)
      && sameTickListing(currentQuote, storedQuote)) {
      const previousReceipt = currentQuote?.receivedAt;
      if (receivedAt == null || (previousReceipt != null && receivedAt - previousReceipt < STREAM_RECEIPT_REFRESH_MS)) return;
    }
    const attempts = [createAttempt(resolvedQuote.providerId ?? this.dataProvider.id, startedAt, "success")];
    const entry = readyQuoteEntry(current, storedQuote, resolvedQuote.providerId ?? this.dataProvider.id, attempts);
    if (entry === current) return;
    // A range already supplied its final price. A retained price supplies
    // no new print. Only a single applied price still needs a store event.
    const followers = this.streamTickFollowers.get(key);
    if (followers && (frame?.quote || retained)) followers.stored = resolveEntryData(entry);
    this.quoteStore.set(key, entry);
    const fxLeg = this.fxLegsByQuoteKey.get(key);
    if (fxLeg && entry.data && !retained) {
      this.fxLegFrames.set(fxLeg.currency, quote);
      this.applyLiveFxLeg(fxLeg, quote);
    }
  }

  /** A rejected final print says nothing about the earlier prices in its frame.
   * Resolve those independently and deliver only their range, without a store write. */
  private ticksBeforeRetained(instrument: InstrumentRef, range: StreamTickRange, receivedAt: number): StreamTickRange | null {
    const { quote, sessions } = range;
    if (!quote) return null;
    // Replay each extended price with its own observation time.
    const session = sessions && activeUsExtendedHoursSession(receivedAt, quote.listingExchangeName || quote.exchangeName);
    const prints = (session && sessions?.[session]?.prints) ?? range.prints;
    if (!prints || prints.length < 2) return null;
    let eligible: StreamTickRange | null = null;
    const arrivals: number[] = [];
    for (let i = 0; i < prints.length - 1; i++) {
      const tick = prints[i]!;
      const candidate = quoteAtStreamTick(quote, tick);
      if (!candidate) continue;
      const resolved = this.resolveIncomingQuote(instrument, candidate);
      if (resolved.retained) continue;
      // Resolution can infer an untagged session, but its display fields
      // can omit a tagged print such as the last after-hours trade.
      const source = originalTickListing(resolved.quote);
      const print = tick.session?.marketState ? quoteAtStreamTick(source, tick) : source;
      if (!print) continue;
      const received = { ...print, receivedAt };
      eligible = foldStreamTick(eligible, received);
      if (range.arrivals && eligible?.quote === received) arrivals.push(range.arrivals[i]!);
    }
    if (eligible && range.arrivals) eligible.arrivals = arrivals;
    return eligible;
  }

  /** Each listing in a mixed frame must pass resolution on its own. Only the
   * final print can update the store, so earlier listings need their own
   * receipt and must reach followers even when they have just one tick. */
  private streamTickFrame(instrument: InstrumentRef, ticks: StreamTickRange, applied: Quote | null, books: MidpointBooks | undefined): StreamTickFrame | null {
    const receivedAt = Date.now();
    // A regular print can arrive just after the close. Deliver it as a
    // range only, even for one tick, since it cannot update the live price.
    const freshness = applied && streamTickFreshness(applied, receivedAt);
    const primary = applied && eligibleBookTicks(ticks, books);
    let shown = !applied ? this.ticksBeforeRetained(instrument, ticks, receivedAt)
      : primary && freshness ? streamTicksAsShown(primary, applied, { includeSingle: freshness === "replay" }) : null;
    const print = shown && applied ? { ...originalTickListing(applied), receivedAt } : null;
    if (shown && print) shown.quote = print;
    if (ticks.others?.length) {
      const siblings: StreamTickRange[] = [];
      for (const part of ticks.others) {
        if (!part.quote || part.quote.stale || savedCopyAt(part.quote) != null) continue;
        const { quote, retained } = this.resolveIncomingQuote(instrument, part.quote);
        if (retained) {
          const earlier = this.ticksBeforeRetained(instrument, part, receivedAt);
          if (earlier) siblings.push(earlier);
          continue;
        }
        if (!streamTickFreshness(quote, receivedAt)) continue;
        const eligible = eligibleBookTicks(part, books);
        const range = eligible && streamTicksAsShown(eligible, quote, { includeSingle: true });
        if (!range) continue;
        range.quote = { ...originalTickListing(quote), receivedAt };
        siblings.push(range);
      }
      shown ??= siblings.pop() ?? null;
      if (shown) shown.others = siblings.length ? siblings : undefined;
    }
    return shown ? { quote: freshness === "current" ? print : null, range: shown } : null;
  }

  private passStreamTicks(key: string, frame: StreamTickFrame): void {
    const followers = this.streamTickFollowers.get(key);
    if (followers) for (const receive of followers.readers) receive(key, frame);
  }

  private resolveIncomingQuote(instrument: InstrumentRef, quote: Quote): { quote: Quote; retained: boolean } {
    const current = this.quoteStore.get(buildQuoteKey(instrument));
    const held = resolveEntryData(current);
    const books = quoteBooks(current);
    if (behindBook(quote, midpointCutoff(books, quote))) return { quote, retained: true };
    if (isUnpricedWithdrawal(quote)) return { quote, retained: false };
    if (held && overnightQuoteOrder(quote, held) < 0) return { quote: held, retained: true };
    let snapshot = resolveEntryData(this.snapshotStore.get(buildSnapshotKey(instrument)));
    // An overnight midpoint withdrawn since the snapshot was read is no price to go back to.
    if (held && snapshot?.quote && overnightQuoteOrder(held, snapshot.quote) > 0) {
      const update = resolveCoordinatorQuote(snapshot, { ...originalTickListing(held), stale: undefined });
      snapshot = { ...snapshot, quote: update.quote, quoteContributions: update.quoteContributions };
    }
    if (snapshot) snapshot = currentBookFinancials(snapshot, books);
    if (snapshot?.quote) {
      if (hasLikelyQuoteUnitMismatch(snapshot.quote, quote)) return { quote, retained: false };
      if (isEarlierQuote(quote, snapshot.quote)) return { quote: snapshot.quote, retained: true };
    }
    if (snapshot) return resolveCoordinatorQuote(snapshot, quote);
    const baseline = this.streamQuoteBaseline(instrument);
    return resolveCoordinatorQuote(baseline && currentBookFinancials(baseline, books), quote);
  }

  /**
   * What a streamed tick is merged onto before a real snapshot exists. Reading
   * it from the resource cache costs a query, a parse and a sanitize of the
   * whole financial record, and a batch of ticks used to pay that per symbol,
   * per tick: a burst after subscribing to a pane froze the app for as long as
   * it took to walk every record. Only the quote fields survive the read, and
   * one read per instrument per minute is enough, because a snapshot takes
   * over as soon as one loads and the record on disk is not moving meanwhile.
   */
  private streamQuoteBaseline(instrument: InstrumentRef): TickerFinancials | null {
    const key = buildSnapshotKey(instrument);
    const now = Date.now();
    const memo = this.streamQuoteBaselines.get(key);
    if (memo && now - memo.readAt < STREAM_QUOTE_BASELINE_TTL_MS) return memo.baseline;

    const cached = this.readCachedFinancialsForInstrument(instrument);
    const baseline: TickerFinancials | null = cached && {
      annualStatements: [],
      quarterlyStatements: [],
      priceHistory: [],
      quote: cached.quote,
      quoteMetadata: cached.quoteMetadata,
      quoteContributions: cached.quoteContributions,
    };
    if (this.streamQuoteBaselines.size >= STREAM_QUOTE_BASELINE_LIMIT) {
      for (const [staleKey, entry] of this.streamQuoteBaselines) {
        if (now - entry.readAt >= STREAM_QUOTE_BASELINE_TTL_MS) this.streamQuoteBaselines.delete(staleKey);
      }
      if (this.streamQuoteBaselines.size >= STREAM_QUOTE_BASELINE_LIMIT) this.streamQuoteBaselines.clear();
    }
    this.streamQuoteBaselines.set(key, { baseline, readAt: now });
    return baseline;
  }

  private readCachedFinancialsForInstrument(instrument: InstrumentRef): TickerFinancials | null {
    if (!this.dataProvider.getCachedFinancialsForTargets) return null;
    return measurePerf("market-data.quote-baseline-read", () => {
      const result = this.dataProvider.getCachedFinancialsForTargets!([{
        symbol: instrument.symbol,
        exchange: instrument.exchange,
        brokerId: instrument.brokerId,
        brokerInstanceId: instrument.brokerInstanceId,
        instrument: instrument.instrument ?? null,
      }], {
        allowExpired: true,
        includeStaleQuotes: true,
      });
      if (result instanceof Promise) return null;
      return result.get(instrument.symbol.trim().toUpperCase()) ?? null;
    }, { symbol: instrument.symbol });
  }
}

let sharedCoordinator: MarketDataCoordinator | null = null;

export function setSharedMarketDataCoordinator(coordinator: MarketDataCoordinator | null): void {
  sharedCoordinator = coordinator;
}

export function getSharedMarketDataCoordinator(): MarketDataCoordinator | null {
  return sharedCoordinator;
}

export function resolveTickerFinancialsForInstrument(instrument: InstrumentRef | null | undefined): TickerFinancials | null {
  if (!instrument || !sharedCoordinator) return null;
  return sharedCoordinator.getTickerFinancialsSync(instrument);
}

export function resolveEntryValue<T>(entry: QueryEntry<T>): T | null {
  return resolveEntryData(entry);
}

/**
 * When `entry`'s data was saved, if it is kept from an earlier load because
 * asking again failed for a reason a retry may get past: no connection, a
 * timeout, 429 or a 5xx, the rule every saved copy follows
 * (`isTransientFailure`, recorded as a `retryable_error` attempt). A saved
 * copy is shown as one rather than as an error. Null otherwise; a refusal
 * stays the error it is.
 */
export function savedCopyEntryAt<T>(entry: QueryEntry<T> | null | undefined): number | null {
  if (!entry || resolveEntryData(entry) == null) return null;
  return entry.savedCopyAt ?? (entryFailedTransiently(entry) ? entry.fetchedAt : null);
}

/**
 * Whether `entry`'s last load failed for a reason asking again may get past:
 * no connection, a timeout, 429 or a 5xx (a `retryable_error` attempt), as
 * opposed to an answer that there is nothing or a refusal.
 */
export function entryFailedTransiently<T>(entry: QueryEntry<T> | null | undefined): boolean {
  if (!entry?.error) return false;
  const { reasonCode, message } = entry.error;
  return entry.attempts.at(-1)?.status === "retryable_error"
    || reasonCode === "TIMEOUT" || message === DATA_SERVICE_UNREACHABLE_MESSAGE || isNetworkFailure(message);
}
