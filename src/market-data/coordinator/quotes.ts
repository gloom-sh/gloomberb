import type { DataProvider, QuoteSubscriptionTarget } from "../../types/data-provider";
import type { Quote } from "../../types/financials";
import type { InstrumentRef } from "../request-types";
import { marketDataFrames, type DataFrameRequest, type DataFrameScheduler } from "../frame-scheduler";
import { mergeQuoteSubscriptionTargets } from "../quote-subscription-target";
import { QueryStore } from "../query-store";
import type { QueryEntry } from "../result-types";
import { buildQuoteKey, instrumentFromQuoteTarget, toMarketDataContext } from "../selectors";
import { measurePerf } from "../../utils/perf-marks";
import { priceBookTime } from "../quotes/tick-listing";
import { quoteStampBucket } from "../quotes/freshness";
import { foldPendingTick, hasExpiredStreamReceipt, type PendingTicks, type SplitTickBatch, type StreamTickRange } from "../quotes/tick-range";
import { isQuoteProviderFallback, quoteBatchFailure, quoteFailureEvidence, type quoteRequestFailure } from "../../sources/provider-errors";
import {
  failureStatus,
  SNAPSHOT_CACHE_TTL_MS,
  classifyError,
  createAttempt,
  marketErrorEntry,
  hasFreshQuoteEntry,
  loadingEntry,
  readyQuoteEntry,
} from "./entries";

type QuoteSubscriptionPriority = Pick<QuoteSubscriptionTarget, "route" | "surface" | "visible" | "selected" | "weight">;

export interface QuoteSubscriptionRequest {
  instrument: InstrumentRef;
  priority?: QuoteSubscriptionPriority;
}

/** Remains callable for compatibility with the original disposer API. */
export interface QuoteSubscriptionHandle {
  (): void;
  update(targets: QuoteSubscriptionRequest[]): void;
}

export interface QuoteSubscriptionEntry {
  target: QuoteSubscriptionTarget;
  targets: Map<number, QuoteSubscriptionTarget>;
  removeTimer: ReturnType<typeof setTimeout> | null;
}

interface PendingStreamQuote {
  instrument: InstrumentRef;
  batch: PendingTicks<Quote>;
  receivedAt?: number;
  later?: { quote: Quote; follow: boolean; range?: StreamTickRange; splitBatch?: SplitTickBatch }[];
}

// Prints with one receipt expire together. If receipts differ, keep the
// remaining arrivals in order until we know which can contribute prices,
// extrema and book cutoffs at application time.
function queuePrint(
  pending: PendingStreamQuote | undefined, instrument: InstrumentRef, quote: Quote, follow: boolean, range?: StreamTickRange,
  splitBatch?: SplitTickBatch,
): PendingStreamQuote | undefined {
  if (hasExpiredStreamReceipt(quote)) return pending;
  if (pending && (pending.later || pending.receivedAt !== quote.receivedAt)) {
    (pending.later ??= []).push({ quote, follow, range, splitBatch });
    return pending;
  }
  const batch = foldPendingTick(pending?.batch, quote, quote, follow, range, splitBatch);
  return batch && batch !== pending?.batch ? { instrument, batch, receivedAt: quote.receivedAt } : pending;
}

function freshBatch(pending: PendingStreamQuote): PendingTicks<Quote> | undefined {
  const now = Date.now();
  let fresh = hasExpiredStreamReceipt(pending, now) ? undefined : pending.batch;
  if (pending.later) for (const { quote, follow, range, splitBatch } of pending.later) {
    if (!hasExpiredStreamReceipt(quote, now)) fresh = foldPendingTick(fresh, quote, quote, follow, range, splitBatch);
  }
  return fresh;
}

export const QUOTE_SUBSCRIPTION_REMOVE_GRACE_MS = 250;
export const QUOTE_SUBSCRIPTION_PRIORITY_UPDATE_DELAY_MS = 100;
/** Keys nobody is looking at still feed totals and alerts, just not every frame. */
const BACKGROUND_QUOTE_APPLY_INTERVAL_MS = 1_000;
/** How long past its interval an off-screen key waits for a frame that carries visible quotes. */
const BACKGROUND_QUOTE_RIDE_MS = 250;

/** Visible and selected keys apply every data frame; every other key waits for the background interval. */
function isForegroundQuoteTarget(target: Pick<QuoteSubscriptionTarget, "visible" | "selected">): boolean {
  return target.selected === true || target.visible === true;
}

function quoteTargetFromInstrument(
  instrument: InstrumentRef,
  priority: QuoteSubscriptionPriority = {},
): QuoteSubscriptionTarget {
  return {
    symbol: instrument.symbol,
    exchange: instrument.exchange ?? "",
    context: toMarketDataContext(instrument),
    ...priority,
  };
}

type CoordinatorSingleFlight = <T>(key: string, task: () => Promise<T>) => Promise<T>;
type CoordinatorLoadOptions = { forceRefresh?: boolean };

interface LoadQuoteEntryOptions {
  dataProvider: DataProvider;
  instrument: InstrumentRef;
  options?: CoordinatorLoadOptions;
  quoteStore: QueryStore<Quote>;
  runSingleFlight: CoordinatorSingleFlight;
  resolveQuote?: (instrument: InstrumentRef, quote: Quote) => Quote;
}

export async function loadQuoteEntry({
  dataProvider,
  instrument,
  options = {},
  quoteStore,
  runSingleFlight,
  resolveQuote,
}: LoadQuoteEntryOptions): Promise<QueryEntry<Quote>> {
  const key = buildQuoteKey(instrument);
  if (!options.forceRefresh) {
    const current = quoteStore.get(key);
    if (hasFreshQuoteEntry(current, instrument, SNAPSHOT_CACHE_TTL_MS)) return current;
  }
  const flightKey = options.forceRefresh ? `${key}|refresh` : key;
  return runSingleFlight(flightKey, async () => {
    quoteStore.update(key, loadingEntry);
    const startedAt = Date.now();
    try {
      const quote = await dataProvider.getQuote(
        instrument.symbol,
        instrument.exchange ?? "",
        {
          ...toMarketDataContext(instrument),
          cacheMode: options.forceRefresh ? "refresh" : "default",
        },
      );
      const resolvedQuote = resolveQuote?.(instrument, quote) ?? quote;
      const source = resolvedQuote.providerId ?? dataProvider.id;
      const attempts = [createAttempt(source, startedAt, "success")];
      return quoteStore.update(key, (current) => readyQuoteEntry(current, resolvedQuote, source, attempts, { keepNewerHeldQuote: true, acceptLastKnown: true }));
    } catch (error) {
      return storeQuoteFailure(quoteStore, key, instrument.symbol, dataProvider.id, startedAt, error);
    }
  });
}

// The serialized reason is inferred from text. Keep proof of a local failure
// with this particular error object, without changing the query or wire format.
type QuoteFailure = NonNullable<QueryEntry<Quote>["error"]>;
type QuoteFailureKind = NonNullable<ReturnType<typeof quoteRequestFailure>> | "unknown-symbol" | "empty" | "provider";
const failureKinds = new WeakMap<QuoteFailure, QuoteFailureKind>();

export function quoteFailureKind(error: QuoteFailure) {
  // Copies and older entries lack this evidence. Their reasonCode may
  // describe a retry heuristic rather than a provider's explicit answer.
  return failureKinds.get(error) ?? "provider";
}

function storeQuoteFailure(
  quoteStore: QueryStore<Quote>,
  key: string,
  symbol: string,
  providerId: string,
  startedAt: number,
  error: unknown,
  batch?: ReturnType<typeof quoteBatchFailure>,
): QueryEntry<Quote> {
  const classified = classifyError(batch?.message ?? error);
  const attempt = createAttempt(providerId, startedAt, failureStatus(error, classified), classified.reasonCode, classified.message);
  const evidence = batch?.evidence ?? quoteFailureEvidence(error);
  let kind: QuoteFailureKind = evidence?.kind === "request" ? evidence.failure : "provider";
  // Preserve an explanation unless the service's own words also read as an unknown symbol.
  if (evidence?.kind === "not-found" || (evidence?.kind === "worded-not-found"
    && (classified.reasonCode === "NOT_FOUND" || classified.reasonCode === "BAD_MAPPING"))) {
    kind = "unknown-symbol";
  }
  if ((evidence?.kind === "empty" && evidence.symbol === symbol) || isQuoteProviderFallback(error, symbol)) kind = "empty";
  return quoteStore.update(key, (current) => {
    const entry = marketErrorEntry(current, attempt, evidence);
    if (entry.error && kind !== "provider") failureKinds.set(entry.error, kind);
    return entry;
  });
}

interface LoadQuoteBatchEntriesOptions {
  dataProvider: DataProvider;
  instruments: InstrumentRef[];
  options?: CoordinatorLoadOptions;
  quoteStore: QueryStore<Quote>;
  runSingleFlight: CoordinatorSingleFlight;
  resolveQuote?: (instrument: InstrumentRef, quote: Quote) => Quote;
}

export async function loadQuoteBatchEntries({
  dataProvider,
  instruments,
  options = {},
  quoteStore,
  runSingleFlight,
  resolveQuote,
}: LoadQuoteBatchEntriesOptions): Promise<QueryEntry<Quote>[]> {
  const uniqueInstruments = [...new Map(instruments.map((instrument) => [buildQuoteKey(instrument), instrument] as const)).values()];
  const results = new Map<string, QueryEntry<Quote>>();
  const followUps = new Map<string, { forceRefresh: boolean; keepLastKnown?: () => QueryEntry<Quote> }>();
  const misses: InstrumentRef[] = [];

  for (const instrument of uniqueInstruments) {
    const key = buildQuoteKey(instrument);
    const current = quoteStore.get(key);
    if (!options.forceRefresh && hasFreshQuoteEntry(current, instrument, SNAPSHOT_CACHE_TTL_MS)) {
      results.set(key, current);
    } else {
      misses.push(instrument);
    }
  }

  if (misses.length > 0 && dataProvider.getQuotesBatch) {
    const startedAt = Date.now();
    const batchResults = await dataProvider.getQuotesBatch(
      misses.map((instrument) => quoteTargetFromInstrument(instrument)),
      { forceRefresh: options.forceRefresh, deferFollowUps: true },
    );
    batchResults.forEach((item, index) => {
      const instrument = misses[index];
      if (!instrument) return;
      const key = buildQuoteKey(instrument);
      if (item.followUp) followUps.set(key, { forceRefresh: item.followUp === "refresh" });
      if (!item.quote) {
        // The batch already asked for this one, one by one where the batch
        // answer fell short, and says why it failed. Asking again here would
        // only send the same request a second time.
        if (item.error != null) results.set(key, storeQuoteFailure(quoteStore, key, instrument.symbol, dataProvider.id, startedAt, item.error, quoteBatchFailure(item)));
        return;
      }
      const quote = resolveQuote?.(instrument, item.quote) ?? item.quote;
      const source = quote.providerId ?? dataProvider.id;
      const attempts = [createAttempt(source, Date.now(), "success")];
      const store = () => quoteStore.update(key, (current) => readyQuoteEntry(current, quote, source, attempts, { keepNewerHeldQuote: true, acceptLastKnown: true }));
      // A dated price shows, flagged stale, while the listing's own read is out, and stays if that brings none.
      if (item.followUp) followUps.get(key)!.keepLastKnown = store;
      const entry = store();
      if (!item.followUp) results.set(key, entry);
    });
  }

  await Promise.all(misses.map(async (instrument) => {
    const key = buildQuoteKey(instrument);
    if (results.has(key)) return;
    const followUp = followUps.get(key);
    const entry = await loadQuoteEntry({
      dataProvider,
      instrument,
      options: followUp ?? options,
      quoteStore,
      runSingleFlight,
      resolveQuote,
    });
    results.set(key, entry.error && followUp?.keepLastKnown ? followUp.keepLastKnown() : entry);
  }));

  return instruments.map((instrument) => results.get(buildQuoteKey(instrument)) ?? quoteStore.get(buildQuoteKey(instrument)));
}

export class QuoteSubscriptionManager {
  private readonly quoteSubscriptions = new Map<string, QuoteSubscriptionEntry>();
  private readonly pendingStreamQuotes = new Map<string, PendingStreamQuote>();
  private readonly lastStreamQuoteAppliedAt = new Map<string, number>();
  private readonly streamQuoteFrame = () => this.flushPendingStreamQuotes();
  private pendingPriorityUpdateTimer: ReturnType<typeof setTimeout> | null = null;
  private nextQuoteSubscriptionId = 1;
  private quoteSubscriptionDispose: (() => void) | null = null;
  private quoteSubscriptionSignature = "";
  private quoteSubscriptionRoutingSignature = "";

  constructor(
    private readonly dataProvider: DataProvider,
    private readonly applyBatch: (instrument: InstrumentRef, batch: PendingTicks<Quote>) => void,
    private readonly frames: DataFrameScheduler = marketDataFrames,
    /** Whether a reader judges every tick of a key, not only the one a frame applies. */
    private readonly followsTicks: (key: string) => boolean = () => false,
  ) {}

  subscribe(targets: QuoteSubscriptionRequest[]): QuoteSubscriptionHandle {
    if (!this.dataProvider.subscribeQuotes) {
      return this.createNoopSubscription();
    }

    const subscriptionId = this.nextQuoteSubscriptionId++;
    let subscribedKeys = new Set<string>();
    let disposed = false;
    const update = (nextTargets: QuoteSubscriptionRequest[]) => {
      if (disposed) return;
      subscribedKeys = this.updateSubscriptionTargets(subscriptionId, subscribedKeys, nextTargets);
    };
    const dispose = (() => {
      if (disposed) return;
      disposed = true;
      subscribedKeys = this.updateSubscriptionTargets(subscriptionId, subscribedKeys, []);
    }) as QuoteSubscriptionHandle;
    dispose.update = update;
    update(targets);
    return dispose;
  }

  /** Whether a pane streams this quote key now. */
  isStreaming(key: string): boolean {
    return (this.quoteSubscriptions.get(key)?.targets.size ?? 0) > 0;
  }

  /** The quote keys panes stream now. */
  streamingKeys(): string[] {
    return [...this.quoteSubscriptions].filter(([, entry]) => entry.targets.size > 0).map(([key]) => key);
  }

  private createNoopSubscription(): QuoteSubscriptionHandle {
    const dispose = (() => {}) as QuoteSubscriptionHandle;
    dispose.update = () => {};
    return dispose;
  }

  private updateSubscriptionTargets(
    subscriptionId: number,
    subscribedKeys: Set<string>,
    targets: QuoteSubscriptionRequest[],
  ): Set<string> {
    const nextTargets = new Map<string, QuoteSubscriptionTarget>();
    for (const { instrument, priority } of targets) {
      const key = buildQuoteKey(instrument);
      const target = quoteTargetFromInstrument(instrument, priority);
      const duplicate = nextTargets.get(key);
      nextTargets.set(
        key,
        duplicate
          ? mergeQuoteSubscriptionTargets([duplicate, target]) ?? target
          : target,
      );
    }

    const nextKeys = new Set(nextTargets.keys());
    const affectedKeys = new Set([...subscribedKeys, ...nextKeys]);
    let shouldFlush = false;
    for (const key of affectedKeys) {
      const nextTarget = nextTargets.get(key);
      let entry = this.quoteSubscriptions.get(key);
      if (nextTarget) {
        if (!entry) {
          entry = {
            target: nextTarget,
            targets: new Map(),
            removeTimer: null,
          };
          this.quoteSubscriptions.set(key, entry);
        }
        entry.targets.set(subscriptionId, nextTarget);
        if (entry.removeTimer) {
          clearTimeout(entry.removeTimer);
          entry.removeTimer = null;
        }
      } else if (entry) {
        entry.targets.delete(subscriptionId);
      }
      if (!entry) continue;

      const mergedTarget = mergeQuoteSubscriptionTargets(entry.targets.values());
      if (mergedTarget) {
        entry.target = mergedTarget;
        shouldFlush = true;
        // A row scrolled into view shows its held-back tick on the next frame.
        if (this.pendingStreamQuotes.has(key) && isForegroundQuoteTarget(mergedTarget)) {
          this.frames.request(this.streamQuoteFrame);
        }
        continue;
      }
      this.scheduleSubscriptionRemoval(key, entry);
    }
    if (shouldFlush) {
      this.flush();
    } else if (![...this.quoteSubscriptions.values()].some((entry) => entry.targets.size > 0)) {
      this.cancelPendingPriorityUpdate();
    }
    return nextKeys;
  }

  private scheduleSubscriptionRemoval(key: string, entry: QuoteSubscriptionEntry): void {
    if (entry.removeTimer) return;
    this.clearPendingStreamQuote(key);
    entry.removeTimer = setTimeout(() => {
      const current = this.quoteSubscriptions.get(key);
      if (!current || current.targets.size > 0) return;
      this.quoteSubscriptions.delete(key);
      this.clearPendingStreamQuote(key);
      this.lastStreamQuoteAppliedAt.delete(key);
      this.flush();
    }, QUOTE_SUBSCRIPTION_REMOVE_GRACE_MS);
  }

  private flush({
    coalescePriorityChanges = true,
    requireStableRouting = false,
  }: {
    coalescePriorityChanges?: boolean;
    requireStableRouting?: boolean;
  } = {}): void {
    if (!this.dataProvider.subscribeQuotes) return;

    const activeEntries = [...this.quoteSubscriptions.entries()]
      .filter(([, entry]) => entry.targets.size > 0)
      .sort(([left], [right]) => left.localeCompare(right));
    const nextRoutingSignature = JSON.stringify(activeEntries.map(([key, entry]) => [
      key,
      entry.target.route ?? "auto",
    ]));
    const nextSignature = JSON.stringify(activeEntries.map(([key, entry]) => [
      key,
      entry.target.route ?? "auto",
      entry.target.surface ?? "",
      entry.target.visible === true,
      entry.target.selected === true,
      Number.isFinite(entry.target.weight) ? entry.target.weight : null,
    ]));
    if (nextSignature === this.quoteSubscriptionSignature) {
      this.cancelPendingPriorityUpdate();
      return;
    }
    if (requireStableRouting && nextRoutingSignature !== this.quoteSubscriptionRoutingSignature) {
      return;
    }

    const priorityOnlyChange = this.quoteSubscriptionSignature.length > 0
      && nextRoutingSignature === this.quoteSubscriptionRoutingSignature;
    if (coalescePriorityChanges && priorityOnlyChange) {
      this.schedulePriorityUpdate();
      return;
    }
    this.cancelPendingPriorityUpdate();

    const targets = activeEntries.map(([, entry]) => entry.target);
    const nextDispose = targets.length > 0
      ? this.dataProvider.subscribeQuotes(targets, (target, quote, ticks) => {
          this.enqueueStreamQuote({ ...instrumentFromQuoteTarget(target), exchange: target.exchange ?? "" }, quote, ticks);
        })
      : null;
    // Register first so the cloud socket and desktop registries can merge the
    // overlapping listeners without observing a zero-listener disconnect.
    const previousDispose = this.quoteSubscriptionDispose;
    this.quoteSubscriptionDispose = nextDispose;
    this.quoteSubscriptionSignature = nextSignature;
    this.quoteSubscriptionRoutingSignature = nextRoutingSignature;
    previousDispose?.();
  }

  private schedulePriorityUpdate(): void {
    // Do not reset this timer. Continuous navigation must still publish the
    // latest priorities instead of postponing them indefinitely.
    if (this.pendingPriorityUpdateTimer !== null) return;
    this.pendingPriorityUpdateTimer = setTimeout(() => {
      this.pendingPriorityUpdateTimer = null;
      this.flush({ coalescePriorityChanges: false, requireStableRouting: true });
    }, QUOTE_SUBSCRIPTION_PRIORITY_UPDATE_DELAY_MS);
  }

  private cancelPendingPriorityUpdate(): void {
    if (this.pendingPriorityUpdateTimer === null) return;
    clearTimeout(this.pendingPriorityUpdateTimer);
    this.pendingPriorityUpdateTimer = null;
  }

  /** `carried`: the range of the ticks `quote` is the newest of, from a hop that kept only the newest (a desktop window's quote batch). */
  private enqueueStreamQuote(instrument: InstrumentRef, quote: Quote, carried?: StreamTickRange): void {
    const key = buildQuoteKey(instrument);
    const subscription = this.quoteSubscriptions.get(key);
    if (!subscription || subscription.targets.size === 0) return;

    const follow = this.followsTicks(key);
    const previous = this.pendingStreamQuotes.get(key);
    let pending = previous;
    // The bridge orders listings by last appearance. Check each against
    // pending books before merging, even if the final listing is rejected.
    // The listings share one set of arrival positions, even when receipt
    // checks defer their merge until the frame is applied.
    const splitBatch = carried?.others?.length ? {} : undefined;
    if (carried?.others?.length) {
      for (const part of carried.others) {
        if (part.quote) pending = queuePrint(pending, instrument, part.quote, follow, part, splitBatch);
      }
      carried = { ...carried, others: undefined };
    }
    pending = queuePrint(pending, instrument, quote, follow, carried, splitBatch);
    if (!pending || pending === previous) return;
    this.pendingStreamQuotes.set(key, pending);
    this.frames.request(this.streamQuoteFrame, this.streamQuoteRequest(
      this.streamQuoteDueAt(key, subscription.target),
      isForegroundQuoteTarget(subscription.target),
    ));
  }

  /**
   * A visible or selected key, and the first tick of any key, sets a frame
   * off itself. An off-screen key held for its interval applies with the next
   * frame that carries visible quotes, and sets a frame off only when none
   * came within BACKGROUND_QUOTE_RIDE_MS of it falling due. A frame of its own
   * spaces the next one: with a list longer than the screen the off-screen
   * keys came due all second long, each held the next visible quote back for a
   * frame interval, and every visible row updated twice as late.
   */
  private streamQuoteRequest(dueAt: number, foreground: boolean): DataFrameRequest {
    if (foreground || dueAt === Number.NEGATIVE_INFINITY) return { notBefore: dueAt };
    return { notBefore: dueAt, rideUntil: Math.max(dueAt, this.frames.now()) + BACKGROUND_QUOTE_RIDE_MS };
  }

  private streamQuoteDueAt(key: string, target: QuoteSubscriptionTarget): number {
    if (isForegroundQuoteTarget(target)) return Number.NEGATIVE_INFINITY;
    const lastAppliedAt = this.lastStreamQuoteAppliedAt.get(key);
    return lastAppliedAt == null ? Number.NEGATIVE_INFINITY : lastAppliedAt + BACKGROUND_QUOTE_APPLY_INTERVAL_MS;
  }

  private flushPendingStreamQuotes(): void {
    if (this.pendingStreamQuotes.size === 0) return;
    const now = this.frames.now();
    const due: PendingStreamQuote[] = [];
    let nextDueAt = Number.POSITIVE_INFINITY;
    for (const [key, pending] of this.pendingStreamQuotes) {
      const subscription = this.quoteSubscriptions.get(key);
      if (!subscription?.targets.size) {
        this.pendingStreamQuotes.delete(key);
        continue;
      }
      const dueAt = this.streamQuoteDueAt(key, subscription.target);
      if (dueAt > now) {
        nextDueAt = Math.min(nextDueAt, dueAt);
        continue;
      }
      this.pendingStreamQuotes.delete(key);
      this.lastStreamQuoteAppliedAt.set(key, now);
      due.push(pending);
    }
    if (nextDueAt !== Number.POSITIVE_INFINITY) {
      this.frames.request(this.streamQuoteFrame, this.streamQuoteRequest(nextDueAt, false));
    }
    if (due.length === 0) return;

    // One mark for the whole batch: a single tick is never slow, but a batch
    // applies every subscribed symbol in one synchronous pass, so this is the
    // section that can hold the frame.
    measurePerf("market-data.stream-quote-flush", () => {
      for (const pending of due) {
        const batch = freshBatch(pending);
        if (batch) this.applyBatch(pending.instrument, batch);
      }
    }, { count: due.length });
  }

  private clearPendingStreamQuote(key: string): void {
    this.pendingStreamQuotes.delete(key);
  }

  dispose(): void {
    this.frames.remove(this.streamQuoteFrame);
    this.cancelPendingPriorityUpdate();
    this.pendingStreamQuotes.clear();
  }
}

/**
 * Whether a tick would change nothing but its arrival time, or its stamp
 * within the minute it already has. Most of a busy symbol's ticks restamp a
 * quote whose price, size and book did not move, and a stamp that stays in the
 * same minute changes no chart bar, as-of clock or session edge, so the pane
 * has nothing to redraw (the caller still refreshes the receipt now and then).
 * A stamp that reaches another minute is a change. Unavailable numbers are NaN
 * on the wire and count as equal to each other; key order and
 * absent-versus-undefined keys do not matter.
 */
export function areStreamQuotesEquivalent(current: Quote | null | undefined, next: Quote): boolean {
  if (!current) return false;
  if (current === next) return true;
  // An unchanged midpoint on a newer book can outlive a delayed withdrawal.
  if (next.overnightPriceKind === "mark" && priceBookTime(current) !== priceBookTime(next)) return false;
  const left = current as unknown as Record<string, unknown>;
  const right = next as unknown as Record<string, unknown>;
  const sameStampMinute = Object.is(quoteStampBucket(current), quoteStampBucket(next))
    && Number.isFinite(current.lastUpdated);
  for (const key in left) {
    if (key === "receivedAt" || key === "provenance" || (key === "lastUpdated" && sameStampMinute)) continue;
    if (!Object.is(left[key], right[key])) return false;
  }
  for (const key in right) {
    if (key === "receivedAt" || key === "provenance" || (key === "lastUpdated" && sameStampMinute)) continue;
    if (!(key in left) && right[key] !== undefined) return false;
  }
  return current.provenance === next.provenance
    || JSON.stringify(current.provenance ?? null) === JSON.stringify(next.provenance ?? null);
}
