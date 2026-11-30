import { logFailure } from "../../utils/log-failure";
import { ApiRequestError } from "../../api-client/errors";
import { canonicalHistoryInterval, HistoryRetentionError, isHistoryRetentionError, parseHistoryRecoveryCandidate,
  type HistoryRecoveryCandidate, type HistoryRetention, type HistorySourceOutcome } from "../history-retention";
import type { BrokerCandidate } from "./brokers";
import { withBrokerTimeout } from "./brokers";
import type { BrokerHistoryOptions } from "../../types/broker";
import type { DataProvider, MarketDataRequestContext } from "../../types/data-provider";
import type { PriceHistoryResult } from "../../types/price-history";
import { fetchHistoryResult, historyResolutionForInterval, InvalidHistoryResultError, normalizeHistoryResult } from "../history-result";
import type { PricePoint, SplitAction } from "../../types/financials";
import { TIME_RANGES, type TimeRange } from "../../time-series/range";
import {
  isIntradayResolution,
  normalizeChartResolutionSupport,
  parseBarInterval,
  type ChartResolutionSupport,
  type ManualChartResolution,
} from "../../time-series/resolution";
import { subtractTimeRange } from "../../time-series/date-window";
import { clipPriceHistoryToRange } from "../../time-series/history-window";
import { repairIsolatedIntradayOhlcOutliers } from "../../time-series/history-quality";
import { canonicalExchange, displayTickerKey, parsePublicTickerKey, publicTickerKey, resolveExchangeTimeZone } from "../../utils/exchanges";
import { isRoundTheClockCoin } from "../../utils/crypto-pair";
import { zonedDateKey } from "../../utils/zoned-date-time";
import { resolvePriceHistoryCurrencyUnit } from "../../utils/currency-units";
import { calendarHistoryFetchState, calendarHistoryLastBarDate, dropLeadingPlaceholderBars, getPricePointTimestamp, hasUsablePriceHistory, preservePriceHistoryGaps, isPriceHistoryStaleForCurrentWindow, normalizePriceHistory, priceHistoryIntervalMs, type CalendarHistoryFetchState } from "../../utils/price-history";
import { noProviderError, noteProviderAnswer, noteProviderMiss, shouldLogProviderError, StaleHistoryError, type ProviderMissNote } from "../provider-errors";
import { HistoryCoverageError } from "../history-coverage";
import { priceBasisBreaks, type PriceBasisBreak } from "../../market-data/market/split-price-basis";
import { markSavedCopy } from "../../data/saved-copies";
import { settleWithin } from "../../utils/async-deadline";
import {
  buildVariantKey,
  compactDate,
  isCurrentHistoryWindow,
  isIntradayRange,
  listCachedResources,
  type ProviderRouterCachePolicyKey,
} from "./cache";
import type { ProviderRouterCoreDeps, SourceResult } from "./route-types";
import { makeRouterRequestIdentity, scheduleRouterRevalidation, type RouterRequestIdentity } from "./routing";

type PriceHistoryCachePolicyKey = Extract<
  ProviderRouterCachePolicyKey,
  "priceHistoryIntraday" | "priceHistoryDaily"
>;
// Bumped instead of adding markers: every older record is a miss and refetches.
// Refetch source/session metadata under the current public backend contract.
// 8: copies saved while Gloom Cloud could serve bars on two split bases (NRDY
// after its 1-for-15 reverse split of 19 Aug 2026) are not shown again.
const PRICE_HISTORY_CACHE_VERSION = 8;
interface HistoryRequestDescriptor {
  target: { symbol: string; exchange: string };
  identity: RouterRequestIdentity;
  cacheVariantKeys: string[];
  exactCacheVariantKeys: string[];
  requestedRange?: TimeRange;
  requestedStart: number;
  requestedEnd?: number;
  interval?: string;
  method: "getPriceHistory" | "getPriceHistoryForResolution" | "getDetailedPriceHistory";
  context?: MarketDataRequestContext;
  /**
   * False to fetch from the providers alone: a broker's saved copy still
   * answers, but a broker is not asked, so reads made for every quote never
   * spend its request pacing.
   */
  askBrokers?: boolean;
  cachePolicyKey: PriceHistoryCachePolicyKey;
  missingProviderError?: string;
  /** `fetchedAt` is when the cached copy was fetched. */
  isCachedValueStale(value: PriceHistoryResult, fetchedAt: number): boolean;
  isFetchedValueStale(value: PriceHistoryResult): boolean;
  fetchBroker(candidate: BrokerCandidate): Promise<PricePoint[] | null>;
  fetchProvider(provider: DataProvider): Promise<PriceHistoryResult | null>;
}

/** The brokers a request may ask: none for one made for the providers alone. */
function askedBrokers(request: HistoryRequestDescriptor, candidates: BrokerCandidate[]): BrokerCandidate[] {
  return request.askBrokers === false ? [] : candidates;
}

interface HistoryAttempts {
  outcomes: Map<string, HistorySourceOutcome>;
  candidates: Map<string, HistoryRecoveryCandidate>;
  pending: Set<string>;
  /** Whether every provider that failed said it found no listing for the symbol. */
  misses: ProviderMissNote;
  coverageError?: HistoryCoverageError;
  retention?: HistoryRetention;
  /** The furthest-reaching bars a source answered and marked as stopping short of the present (StaleHistoryError). */
  behind?: PriceHistoryResult;
}

function noteBehindAnswer(attempts: HistoryAttempts | undefined, value: PriceHistoryResult): void {
  if (!attempts || !hasUsablePriceHistory(value.points)) return;
  if (!attempts.behind || lastBarTime(value) > lastBarTime(attempts.behind)) attempts.behind = value;
}

function lastBarTime(value: PriceHistoryResult): number {
  const last = value.points.at(-1);
  return last ? getPricePointTimestamp(last) : Number.NEGATIVE_INFINITY;
}

function recordHistoryOutcome(attempts: HistoryAttempts | undefined, sourceKey: string, outcome: HistorySourceOutcome["outcome"], status?: number): void {
  if (!attempts) return;
  attempts.pending.delete(sourceKey);
  attempts.outcomes.set(sourceKey, { sourceKey, outcome, ...(status !== undefined ? { status } : {}) });
}

function retentionForRequest(request: HistoryRequestDescriptor, sourceKey: string, error: HistoryRetentionError): HistoryRetention | null {
  if (!sourceKey.startsWith("provider:") || !request.interval) return null;
  const retention = error.retention;
  const target = parsePublicTickerKey(request.target.symbol);
  const exchange = target.exchange || canonicalExchange(request.target.exchange);
  if (retention.symbol !== target.symbol || retention.exchange !== exchange
    || retention.interval !== canonicalHistoryInterval(request.interval)) return null;
  // Trailing providers choose their actual clock bounds themselves. The typed
  // source owns those bounds; explicit detailed requests additionally match them.
  if (request.method === "getDetailedPriceHistory"
    && (retention.requestedStart !== Math.floor(request.requestedStart / 1000) * 1000
      || retention.requestedEnd !== Math.floor(Number(request.requestedEnd) / 1000) * 1000)) return null;
  return retention;
}

function candidateForRequest(request: HistoryRequestDescriptor, sourceKey: string, error: HistoryRetentionError): HistoryRecoveryCandidate | null {
  const retention = retentionForRequest(request, sourceKey, error);
  if (!retention) return null;
  const brokerId = request.context?.instrument?.brokerId ?? request.context?.brokerId;
  const brokerInstanceId = request.context?.instrument?.brokerInstanceId ?? request.context?.brokerInstanceId;
  return parseHistoryRecoveryCandidate({ sourceKey, retention, request: {
    symbol: retention.symbol, exchange: retention.exchange, interval: retention.interval, entityKey: request.identity.entityKey,
    ...(brokerId !== undefined ? { brokerId } : {}), ...(brokerInstanceId !== undefined ? { brokerInstanceId } : {}),
    requestedStart: retention.requestedStart, requestedEnd: retention.requestedEnd,
  } });
}

function recordHistoryError(attempts: HistoryAttempts | undefined, request: HistoryRequestDescriptor, sourceKey: string, error: unknown): void {
  if (!attempts) return;
  noteProviderMiss(attempts.misses, error);
  if (error instanceof StaleHistoryError) {
    // It has the bars, only not up to the present: behind, as a stale copy it served would be.
    recordHistoryOutcome(attempts, sourceKey, "stale");
    if (error.behind) noteBehindAnswer(attempts, normalizeRequestResult({ ...error.behind, sourceKey }, request));
  } else if (error instanceof InvalidHistoryResultError) {
    recordHistoryOutcome(attempts, sourceKey, "malformed");
  } else if (isHistoryRetentionError(error)) {
    recordHistoryOutcome(attempts, sourceKey, "retention");
    attempts.retention ??= retentionForRequest(request, sourceKey, error) ?? undefined;
    const candidate = candidateForRequest(request, sourceKey, error);
    if (candidate) attempts.candidates.set(sourceKey, candidate);
  } else if (error instanceof HistoryCoverageError) {
    recordHistoryOutcome(attempts, sourceKey, "coverage");
    attempts.coverageError ??= error;
  } else {
    const status = error instanceof ApiRequestError ? error.status : undefined;
    recordHistoryOutcome(attempts, sourceKey, status === 401 || status === 403 ? "auth" : status === 429 ? "rate-limit"
      : status === 408 || (status !== undefined && status >= 500) ? "transient" : "failure", status);
  }
}

function priceHistoryVariantParts(
  parts: Array<[string, string | number | undefined | null]>,
  exchange: string,
): Array<[string, string | number | undefined | null]> {
  const unit = resolvePriceHistoryCurrencyUnit(null, exchange);
  const versionedParts: Array<[string, string | number | undefined | null]> = [...parts, ["version", PRICE_HISTORY_CACHE_VERSION]];
  return unit.divisor === 1
    ? versionedParts
    : [...versionedParts, ["unit", unit.currency]];
}

function makeHistoryRequestIdentity(
  deps: Pick<ProviderRouterCoreDeps, "getEntityKey">,
  input: {
    kind: string;
    ticker: string;
    exchange: string;
    context?: MarketDataRequestContext;
    variantParts: Array<[string, string | number | undefined | null]>;
    fallbackVariantParts: Array<[string, string | number | undefined | null]>;
  },
): Pick<HistoryRequestDescriptor, "identity" | "cacheVariantKeys" | "exactCacheVariantKeys" | "target"> {
  // Extended-hours bars are another history; they never answer for the regular session. Nor do
  // the newest bars of one read (newestBars) answer for every bar kept.
  const session: Array<[string, string | undefined]> = [["session", input.context?.historySession],
    ["bars", input.context?.newestBars ? "newest" : undefined]];
  const identity = makeRouterRequestIdentity(deps, {
    kind: input.kind,
    ticker: input.ticker,
    context: input.context,
    variantParts: priceHistoryVariantParts([...input.variantParts, ...session], input.exchange),
  });
  const cacheVariantKeys = [
    identity.variantKey,
    buildVariantKey(priceHistoryVariantParts([...input.fallbackVariantParts, ...session], input.exchange)),
  ];
  return {
    target: { symbol: input.ticker, exchange: input.exchange },
    identity,
    cacheVariantKeys,
    exactCacheVariantKeys: cacheVariantKeys,
  };
}

function expandedHistoryCacheVariantKeys(
  deps: Pick<ProviderRouterCoreDeps, "getEntityKey">,
  input: {
    ticker: string;
    exchange: string;
    context?: MarketDataRequestContext;
    range: TimeRange;
    resolution?: ManualChartResolution;
  },
): string[] {
  const start = TIME_RANGES.indexOf(input.range);
  const ranges = start >= 0 ? TIME_RANGES.slice(start) : [input.range];
  const keys: string[] = [];
  for (const range of ranges) {
    const { cacheVariantKeys } = makeHistoryRequestIdentity(deps, {
      kind: "price-history",
      ticker: input.ticker,
      exchange: input.exchange,
      context: input.context,
      variantParts: input.resolution
        ? [["exchange", canonicalExchange(input.exchange)], ["range", range], ["resolution", input.resolution]]
        : [["exchange", canonicalExchange(input.exchange)], ["range", range]],
      fallbackVariantParts: input.resolution
        ? [["range", range], ["resolution", input.resolution]]
        : [["range", range]],
    });
    keys.push(...cacheVariantKeys);
  }
  return [...new Set(keys)];
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
// A broader cached range can answer a narrower range only at a bar size the
// narrower range uses itself. Weekly 5Y bars clipped to 1M hide the current
// week, and a weekly series is never judged stale.
const MAX_RANGE_BAR_MS: Record<TimeRange, number> = {
  "1D": 15 * 60_000, "1W": HOUR_MS, "1M": DAY_MS, "3M": DAY_MS, "6M": DAY_MS, "1Y": DAY_MS, "5Y": 7 * DAY_MS, ALL: Infinity,
};

function hasRangeBarSize(points: PricePoint[], range: TimeRange): boolean {
  const limit = MAX_RANGE_BAR_MS[range];
  if (limit === undefined || limit === Infinity) return true;
  const times = [...new Set(points.slice(-40).map(getPricePointTimestamp).filter(Number.isFinite))].sort((a, b) => a - b);
  let shortest = Infinity;
  for (let index = 1; index < times.length; index++) shortest = Math.min(shortest, times[index]! - times[index - 1]!);
  // Daily and weekly labels at exchange opens move by an hour across DST.
  return shortest <= (limit >= DAY_MS ? limit + HOUR_MS : limit);
}

function normalizeRequestHistory(
  points: PricePoint[],
  request: Pick<HistoryRequestDescriptor, "cachePolicyKey">,
): PricePoint[] {
  const normalized = dropLeadingPlaceholderBars(normalizePriceHistory(points));
  return request.cachePolicyKey === "priceHistoryIntraday"
    ? repairIsolatedIntradayOhlcOutliers(normalized)
    : normalized;
}

function mergeRequestHistoryGaps(
  value: PricePoint[], unavailable: readonly PricePoint[][], range?: TimeRange,
): PricePoint[] {
  if (!range || range === "ALL") return preservePriceHistoryGaps(value, unavailable);
  if (!hasUsablePriceHistory(value)) return clipPriceHistoryToRange(preservePriceHistoryGaps(value, unavailable), range);
  // A broader cache cannot move the selected response's window or add older dates.
  const end = value.reduce((latest, point) => Math.max(latest, getPricePointTimestamp(point)), Number.NEGATIVE_INFINITY);
  if (!Number.isFinite(end)) return value;
  const start = subtractTimeRange(new Date(end), range).getTime();
  return preservePriceHistoryGaps(value, unavailable.map((points) => points.filter((point) => {
    const time = getPricePointTimestamp(point);
    return time >= start && time <= end;
  })));
}

/** The extended session goes only to a broker that serves it, and only when the chart asked. */
function brokerHistoryOptions(candidate: BrokerCandidate, context?: MarketDataRequestContext): [BrokerHistoryOptions] | [] {
  return context?.historySession === "extended" && candidate.broker.extendedHoursHistory === true ? [{ session: "extended" }] : [];
}

/**
 * With Ext hours on, a broker that serves only the regular session answers
 * after the market-data providers, which may hold the extended session; it is
 * still the last resort before nothing. Otherwise the order is unchanged.
 */
function brokersForSession(candidates: BrokerCandidate[], context?: MarketDataRequestContext): { first: BrokerCandidate[]; last: BrokerCandidate[] } {
  if (context?.historySession !== "extended") return { first: candidates, last: [] };
  return {
    first: candidates.filter((candidate) => candidate.broker.extendedHoursHistory === true),
    last: candidates.filter((candidate) => candidate.broker.extendedHoursHistory !== true),
  };
}

/** How long a history waits on its listing's recorded splits before it is kept as a move. */
const RECORDED_SPLITS_WAIT_MS = 3_000;
/** How far a jump may stray from a split's price factor and still be that split: the market moves across the seam too. */
const SPLIT_FACTOR_TOLERANCE = 1.5;
/** Days a split's recorded date may trail the bar its jump shows in. */
const SPLIT_DATE_SLACK_DAYS = 10;

/** The jumps past fivefold between two closes of a daily or longer series. */
function closeCliffs(value: PriceHistoryResult, request: Pick<HistoryRequestDescriptor, "cachePolicyKey">): PriceBasisBreak[] {
  if (request.cachePolicyKey !== "priceHistoryDaily") return [];
  const bars = value.points.flatMap((point) => {
    const time = getPricePointTimestamp(point);
    return Number.isFinite(time) ? [{ date: new Date(time).toISOString(), close: point.close }] : [];
  });
  return priceBasisBreaks(bars, [], { includeUnrecorded: true }).filter((cliff) => cliff.kind === "close");
}

/** What a split multiplies the price by (a 1-for-50 reverse split, 50), or null for one no share count states. */
function splitPriceFactor(split: SplitAction): number | null {
  const { fromFactor: from, toFactor: to } = split;
  if (Number.isInteger(from) && Number.isInteger(to) && from! > 0 && to! > 0 && from !== to) return from! / to!;
  return split.ratio && Number.isFinite(split.ratio) && split.ratio > 0 ? 1 / split.ratio : null;
}

/**
 * A jump is a split left unadjusted when it is the split's own price factor,
 * in the split's direction, in a bar no later than the split: the closes
 * before it are on the old share count. It need not be the split's bar: a
 * source that kept closes from before a split and added adjusted ones after
 * shows the split where its two stretches meet, NFE's weeks before its 1:50
 * reverse split of 14 Sep 2026 going from 1.17 to 55.50 in December 2025.
 */
function isUnadjustedSplit(cliff: PriceBasisBreak, splits: readonly SplitAction[]): boolean {
  return splits.some((split) => {
    const factor = splitPriceFactor(split);
    const latest = new Date(Date.parse(split.date.slice(0, 10)) + SPLIT_DATE_SLACK_DAYS * DAY_MS).toISOString().slice(0, 10);
    return factor !== null && Math.abs(Math.log(cliff.ratio / factor)) <= Math.log(SPLIT_FACTOR_TOLERANCE) && cliff.day <= latest;
  });
}

function isIntradayInterval(interval: string | undefined): boolean {
  const ms = interval ? priceHistoryIntervalMs(interval) : null;
  return ms != null && ms < 24 * 60 * 60 * 1000;
}

function normalizeRequestResult(value: PriceHistoryResult, request: HistoryRequestDescriptor): PriceHistoryResult {
  // Only this router says a copy is behind, when it answers: neither a source
  // nor a stored copy can carry that verdict in.
  const { savedCopyBehind: _behind, ...kept } = value;
  return { ...kept, points: normalizeRequestHistory(value.points, request),
    // A public equity response cannot establish a broker contract's session.
    ...(request.context?.instrument ? { session: undefined } : {}),
  };
}

/**
 * A copy fetched at `fetchedAt`, now for a source's answer. A listing that no
 * longer trades is never behind: its bars end on its last session for good.
 */
function resultIsStale(value: PriceHistoryResult, symbol: string, exchange: string, fetchedAt: number, intervalMs?: number | null): boolean {
  if (value.delisting) return false;
  return isPriceHistoryStaleForCurrentWindow(value.points, Date.now(), {
    symbol, exchange, intervalMs: intervalMs ?? (value.resolution ? priceHistoryIntervalMs(value.resolution) : undefined), session: value.session,
    fetchedAt,
  });
}

// Longer than any intraday break (lunch, futures maintenance), shorter than a night.
const SESSION_BREAK_MS = 3 * 3_600_000;

/**
 * 1D is the latest session. A broader cached range clipped to the trailing
 * 24 hours would otherwise also keep the previous session's afternoon, so cut
 * at the last overnight break. Round-the-clock markets have none, and a thin
 * listing's quiet hours within one local day are not a break.
 */
function clipHistoryToRange(value: PriceHistoryResult, range: TimeRange, exchange: string): PriceHistoryResult {
  const points = clipPriceHistoryToRange(value.points, range);
  if (range !== "1D") return { ...value, points };
  const timeZone = value.session?.timeZone ?? resolveExchangeTimeZone(exchange);
  const times = points.map(getPricePointTimestamp);
  const breakIndex = times.findLastIndex((time, index) => index > 0 && time - times[index - 1]! >= SESSION_BREAK_MS
    && (!timeZone || zonedDateKey(time, timeZone) !== zonedDateKey(times[index - 1]!, timeZone)));
  return { ...value, points: breakIndex > 0 ? points.slice(breakIndex) : points };
}

function historyCoverage(request: HistoryRequestDescriptor) {
  return {
    isUsable: (value: PriceHistoryResult) => hasUsablePriceHistory(value.points),
    merge: (value: PriceHistoryResult, unavailable: PriceHistoryResult[]) => ({ ...value,
      points: mergeRequestHistoryGaps(value.points, unavailable.map(result => result.points), request.requestedRange) }),
  };
}

const CALENDAR_RECHECK_MARKER_POLICY = { staleMs: 7 * DAY_MS, expireMs: 7 * DAY_MS };

function calendarRecheckMarkerKey(request: HistoryRequestDescriptor) {
  return { namespace: "market", kind: "price-history-recheck", entityKey: request.identity.entityKey,
    variantKey: request.identity.variantKey, sourceKey: "router" };
}

interface HistoryRouteDeps extends ProviderRouterCoreDeps {
  /** False in a short-lived process that must await refreshes of stale copies. */
  revalidatesInBackground?(): boolean;
  /** The listing's share splits on record, read only for a series that jumps past fivefold. */
  recordedSplits?(ticker: string, exchange: string, context?: MarketDataRequestContext): Promise<SplitAction[]>;
}

export class ProviderRouterHistoryRoutes {
  constructor(private readonly deps: HistoryRouteDeps) {}
  private readonly historyRefreshInFlight = new Map<string, Promise<unknown>>();
  private readonly calendarRecheckAt = new Map<string, number>();

  /**
   * A daily or longer series whose close jumps past fivefold by a split its
   * listing has on record (`isUnadjustedSplit`): the source served the closes
   * before it unadjusted. NFE's weekly closes once went from 1.17 to 55.50,
   * where the adjusted series reads 58.50 to 55.50. Such a series is not kept,
   * and a saved one answers only when no source does. A jump that is no split
   * on record is a move (an 85% crash in a day, a coin's sixfold week), kept
   * like any other series, and so is one whose splits do not come back in
   * time. Only a series with such a jump reads the splits.
   */
  private async unadjustedAcrossSplit(value: PriceHistoryResult, request: HistoryRequestDescriptor): Promise<boolean> {
    const cliffs = closeCliffs(value, request);
    if (!this.deps.recordedSplits || cliffs.length === 0) return false;
    const target = parsePublicTickerKey(request.target.symbol);
    if (isRoundTheClockCoin(target.symbol, target.exchange || request.target.exchange)) return false;
    const { cacheMode: _cacheMode, historyRecovery: _recovery, ...context }: MarketDataRequestContext = request.context ?? {};
    const splits = await settleWithin(this.deps.recordedSplits(request.target.symbol, request.target.exchange, context), RECORDED_SPLITS_WAIT_MS);
    return !!splits?.length && cliffs.some((cliff) => isUnadjustedSplit(cliff, splits));
  }

  /** The latest calendar re-check of this request, kept with the cache so it binds every process. */
  private calendarCheckedAt(request: HistoryRequestDescriptor): number | undefined {
    let persisted: number | undefined;
    try {
      const marker = this.deps.resources?.get<{ checkedAt?: unknown }>(calendarRecheckMarkerKey(request));
      if (typeof marker?.value?.checkedAt === "number") persisted = marker.value.checkedAt;
    } catch (error) {
      logFailure("sources.provider-router.history", "Reading the calendar refresh marker failed")(error);
    }
    const local = this.calendarRecheckAt.get(request.identity.revalidationKey);
    return persisted === undefined ? local : local === undefined ? persisted : Math.max(persisted, local);
  }

  private markCalendarChecked(request: HistoryRequestDescriptor, checkedAt: number): void {
    if (this.calendarRecheckAt.size >= 4096) this.calendarRecheckAt.clear();
    this.calendarRecheckAt.set(request.identity.revalidationKey, checkedAt);
    try {
      this.deps.resources?.set(calendarRecheckMarkerKey(request), { checkedAt }, { cachePolicy: CALENDAR_RECHECK_MARKER_POLICY });
    } catch (error) {
      logFailure("sources.provider-router.history", "Saving the calendar refresh marker failed")(error);
    }
  }

  async getPriceHistory(
    ticker: string,
    exchange: string,
    range: TimeRange,
    context?: MarketDataRequestContext,
    options: Pick<HistoryRequestDescriptor, "askBrokers"> = {},
  ): Promise<PricePoint[]> {
    return (await this.getPriceHistoryWithMetadata(ticker, exchange, range, context, options)).points;
  }

  private executeRangeHistory(
    ticker: string,
    exchange: string,
    range: TimeRange,
    context: MarketDataRequestContext | undefined,
    extra: {
      resolution?: ManualChartResolution;
      askBrokers?: HistoryRequestDescriptor["askBrokers"];
      method: "getPriceHistory" | "getPriceHistoryForResolution";
      missingProviderError: string;
      fetchBroker: HistoryRequestDescriptor["fetchBroker"];
      fetchProvider: HistoryRequestDescriptor["fetchProvider"];
    },
  ): Promise<PriceHistoryResult> {
    if (context?.historyRecovery) throw new Error("History recovery requires an exact detailed request");
    const resolution = extra.resolution;
    const resolutionPart: Array<[string, string]> = resolution ? [["resolution", resolution]] : [];
    const identity = makeHistoryRequestIdentity(this.deps, {
      kind: "price-history",
      ticker,
      exchange,
      context,
      variantParts: [["exchange", canonicalExchange(exchange)], ["range", range], ...resolutionPart],
      fallbackVariantParts: [["range", range], ...resolutionPart],
    });
    const intraday = resolution ? isIntradayResolution(resolution) : isIntradayRange(range);
    const intervalMs = resolution ? priceHistoryIntervalMs(resolution) : undefined;
    return this.executeHistoryRequest({
      ...identity,
      cacheVariantKeys: expandedHistoryCacheVariantKeys(this.deps, { ticker, exchange, context, range, ...(resolution ? { resolution } : {}) }),
      requestedRange: range,
      requestedStart: subtractTimeRange(new Date(), range).getTime(),
      method: extra.method,
      ...(resolution ? { interval: resolution } : {}),
      context,
      askBrokers: extra.askBrokers,
      cachePolicyKey: intraday ? "priceHistoryIntraday" : "priceHistoryDaily",
      missingProviderError: extra.missingProviderError,
      isCachedValueStale: (value, fetchedAt) => intraday && resultIsStale(value, ticker, exchange, fetchedAt, intervalMs),
      isFetchedValueStale: (value) => intraday && resultIsStale(value, ticker, exchange, Date.now(), intervalMs),
      fetchBroker: extra.fetchBroker,
      fetchProvider: extra.fetchProvider,
    });
  }

  async getPriceHistoryWithMetadata(
    ticker: string,
    exchange: string,
    range: TimeRange,
    context?: MarketDataRequestContext,
    { askBrokers }: Pick<HistoryRequestDescriptor, "askBrokers"> = {},
  ): Promise<PriceHistoryResult> {
    return this.executeRangeHistory(ticker, exchange, range, context, {
      askBrokers,
      method: "getPriceHistory",
      missingProviderError: `No history provider available for ${ticker}`,
      fetchBroker: async (candidate) => candidate.broker.getPriceHistory
        ? candidate.broker.getPriceHistory(ticker, candidate.instance, exchange, range, context?.instrument ?? null)
        : null,
      fetchProvider: (provider) => fetchHistoryResult(provider, ticker, exchange, { kind: "range", range }, context),
    });
  }

  async getPriceHistoryForResolution(ticker: string, exchange: string, bufferRange: TimeRange, resolution: ManualChartResolution, context?: MarketDataRequestContext): Promise<PricePoint[]> {
    return (await this.getPriceHistoryForResolutionWithMetadata(ticker, exchange, bufferRange, resolution, context)).points;
  }

  async getPriceHistoryForResolutionWithMetadata(
    ticker: string,
    exchange: string,
    bufferRange: TimeRange,
    resolution: ManualChartResolution,
    context?: MarketDataRequestContext,
  ): Promise<PriceHistoryResult> {
    return this.executeRangeHistory(ticker, exchange, bufferRange, context, {
      resolution,
      method: "getPriceHistoryForResolution",
      missingProviderError: `No resolution-aware history provider available for ${ticker}`,
      fetchBroker: async (candidate) => candidate.broker.getPriceHistoryForResolution
        ? candidate.broker.getPriceHistoryForResolution(
          ticker, candidate.instance, exchange, bufferRange, resolution, context?.instrument ?? null,
          ...brokerHistoryOptions(candidate, context),
        )
        : null,
      fetchProvider: (provider) => fetchHistoryResult(provider, ticker, exchange, { kind: "resolution", range: bufferRange, resolution }, context),
    });
  }

  async getChartResolutionSupport(
    ticker: string,
    exchange?: string,
    context?: MarketDataRequestContext,
  ): Promise<ChartResolutionSupport[]> {
    const resolveSupport = async (
      readSupport?: () => ChartResolutionSupport[] | Promise<ChartResolutionSupport[]>,
      readCapabilities?: () => ManualChartResolution[] | Promise<ManualChartResolution[]>,
    ): Promise<ChartResolutionSupport[] | null> => {
      if (readSupport) return normalizeChartResolutionSupport(await readSupport());
      if (readCapabilities) return normalizeChartResolutionSupport((await readCapabilities()).map((resolution) => ({ resolution, maxRange: "ALL" })));
      return null;
    };
    const candidates = this.deps.getBrokerCandidatesForContext(context, false);
    const brokerSupport = await withBrokerTimeout(this.firstBrokerResult(candidates, async (candidate) => {
      const result = await resolveSupport(
        candidate.broker.getChartResolutionSupport
          ? () => candidate.broker.getChartResolutionSupport!(ticker, candidate.instance, exchange, context?.instrument ?? null) : undefined,
        candidate.broker.getChartResolutionCapabilities
          ? () => candidate.broker.getChartResolutionCapabilities!(ticker, candidate.instance, exchange, context?.instrument ?? null) : undefined,
      );
      return result && result.length > 0 ? result : null;
    }));
    if (brokerSupport) return brokerSupport.value;

    const providerSupport = await this.firstProviderResult(async (provider) => {
      if (provider.canProvide && !await provider.canProvide(ticker, exchange, context)) return null;
      return resolveSupport(
        provider.getChartResolutionSupport ? () => provider.getChartResolutionSupport!(ticker, exchange, context) : undefined,
        provider.getChartResolutionCapabilities ? () => provider.getChartResolutionCapabilities!(ticker, exchange, context) : undefined,
      );
    });
    return providerSupport?.value ?? [];
  }

  async getChartResolutionCapabilities(
    ticker: string,
    exchange?: string,
    context?: MarketDataRequestContext,
  ): Promise<ManualChartResolution[]> {
    const support = await this.getChartResolutionSupport(ticker, exchange, context);
    return support.map((entry) => entry.resolution);
  }

  async getDetailedPriceHistory(ticker: string, exchange: string, startDate: Date, endDate: Date, barSize: string, context?: MarketDataRequestContext): Promise<PricePoint[]> {
    return (await this.getDetailedPriceHistoryWithMetadata(ticker, exchange, startDate, endDate, barSize, context)).points;
  }

  async getDetailedPriceHistoryWithMetadata(
    ticker: string,
    exchange: string,
    startDate: Date,
    endDate: Date,
    barSize: string,
    context?: MarketDataRequestContext,
  ): Promise<PriceHistoryResult> {
    const intervalMs = priceHistoryIntervalMs(barSize);
    const barUnit = parseBarInterval(barSize)?.unit;
    const calendarBounds = barUnit === "day" || barUnit === "week" || barUnit === "month";
    // Intraday requests forward exact times. Date-only keys could reuse another
    // window or suppress its refresh; ISO bounds also bypass those legacy keys.
    const primaryParts: Array<[string, string | number | undefined | null]> = [
      ["exchange", canonicalExchange(exchange)],
      ["start", calendarBounds ? compactDate(startDate) : startDate.toISOString()],
      ["end", calendarBounds ? compactDate(endDate) : endDate.toISOString()],
      ["bar", barSize],
      // An ordinary Cloud cache does not identify its internal winning source.
      // Scoped recovery must only reuse a cache explicitly acquired this way.
      ["historyRecovery", context?.historyRecovery ? "gloom" : undefined],
    ];
    const fallbackParts = primaryParts.slice(1);
    const identity = makeHistoryRequestIdentity(this.deps, {
      kind: "detailed-price-history",
      ticker,
      exchange,
      context,
      variantParts: primaryParts,
      fallbackVariantParts: fallbackParts,
    });
    const currentWindowAtLookup = isCurrentHistoryWindow(endDate);
    return this.executeHistoryRequest({
      ...identity,
      requestedStart: startDate.getTime(),
      requestedEnd: endDate.getTime(),
      method: "getDetailedPriceHistory",
      interval: barSize,
      context,
      cachePolicyKey: intervalMs != null && intervalMs >= 24 * 60 * 60 * 1000 ? "priceHistoryDaily" : "priceHistoryIntraday",
      isCachedValueStale: (value, fetchedAt) => currentWindowAtLookup
        && resultIsStale(value, ticker, exchange, fetchedAt, intervalMs),
      isFetchedValueStale: (value) => isCurrentHistoryWindow(endDate)
        && resultIsStale(value, ticker, exchange, Date.now(), intervalMs),
      fetchBroker: async (candidate) => candidate.broker.getDetailedPriceHistory
        ? candidate.broker.getDetailedPriceHistory(
          ticker,
          candidate.instance,
          exchange,
          startDate,
          endDate,
          barSize,
          context?.instrument ?? null,
          ...brokerHistoryOptions(candidate, context),
        )
        : null,
      fetchProvider: (provider) => fetchHistoryResult(provider, ticker, exchange, { kind: "detail", start: startDate, end: endDate, interval: barSize }, context),
    });
  }

  /** The answer, named by the source that served it, so a caller can say which one did. */
  private async executeHistoryRequest(request: HistoryRequestDescriptor): Promise<PriceHistoryResult> {
    const answer = await this.answerHistoryRequest(request);
    const sourceName = answer.sourceKey ? this.sourceName(answer.sourceKey, request.context) : undefined;
    return sourceName ? { ...answer, sourceName } : answer;
  }

  private sourceName(sourceKey: string, context?: MarketDataRequestContext): string | undefined {
    const provider = this.deps.providersInPriorityOrder().find((candidate) => this.deps.providerSourceKey(candidate) === sourceKey);
    if (provider) return provider.name;
    return this.deps.getBrokerCandidatesForContext(context, false)
      .find((candidate) => this.deps.brokerSourceKey(candidate) === sourceKey)?.broker.name;
  }

  private async answerHistoryRequest(request: HistoryRequestDescriptor): Promise<PriceHistoryResult> {
    const recovery = this.validateRecovery(request);
    const { first: brokerCandidates, last: regularSessionBrokers } = brokersForSession(
      recovery ? [] : this.deps.getBrokerCandidatesForContext(request.context, false), request.context);
    // Cached copies rank in the order the sources are asked.
    const sourceKeys = recovery ? [recovery.sourceKey] : [
      ...brokerCandidates.map((candidate) => this.deps.brokerSourceKey(candidate)),
      ...this.deps.getProviderSourceKeys(),
      ...regularSessionBrokers.map((candidate) => this.deps.brokerSourceKey(candidate)),
    ];
    const cachedRecords = listCachedResources<unknown>(
      this.deps.resources,
      request.identity.kind,
      request.identity.entityKey,
      request.cacheVariantKeys,
      sourceKeys,
      false,
    ).flatMap((record) => {
      const value = normalizeHistoryResult(record.value, request.target, request.interval);
      if (!value) return [];
      // Source identity belongs to the selected cache record, not its payload.
      const normalized = normalizeRequestResult({ ...value, sourceKey: record.sourceKey }, request);
      return [{ ...record, value: normalized }];
    }).filter((record) => !request.requestedRange || !!request.interval || request.exactCacheVariantKeys.includes(record.variantKey)
      || hasRangeBarSize(record.value.points, request.requestedRange));
    // A background revalidation cannot correct bars from before a close in
    // time: a one-shot CLI exits first, and this caller keeps the old bars.
    // That holds for daily bars and for intraday bars that stop short of the
    // close. Broader variants answer the same way. A current copy under
    // another key (such as the refetch of this range) answers first. Next come copies
    // fetched after the latest settled close that are behind, due a re-check
    // or not, the one reaching furthest first. A copy fetched before that close
    // answers only when no later copy exists: its latest bar may be the session
    // in progress, and ranking it by that bar would refetch on every request
    // without ever replacing it.
    const target = parsePublicTickerKey(request.target.symbol);
    const currentWindow = request.requestedEnd === undefined || isCurrentHistoryWindow(new Date(request.requestedEnd));
    const now = Date.now();
    const fetchState = (record: { fetchedAt: number; value: PriceHistoryResult }, checkedAt?: number): CalendarHistoryFetchState => currentWindow
      && !record.value.delisting
      ? calendarHistoryFetchState(record.value.points, record.fetchedAt, now, {
        symbol: target.symbol,
        exchange: target.exchange || request.target.exchange,
        checkedAt,
        // Bar size comes from the request: a cached weekly or monthly series
        // can end in a trade-time row that hides its cadence.
        intervalMs: record.value.resolution ? priceHistoryIntervalMs(record.value.resolution)
          : request.cachePolicyKey === "priceHistoryDaily" ? DAY_MS : undefined,
      })
      : "current";
    const fetchTier: Record<CalendarHistoryFetchState, number> = { current: 0, behind: 1, recheck: 1, pending: 2, unsettled: 2 };
    const ranked = cachedRecords.filter((record) => hasUsablePriceHistory(record.value.points)).map((record) => {
      const tier = fetchTier[fetchState(record)];
      return { record, tier, exact: request.exactCacheVariantKeys.includes(record.variantKey),
        lastBar: tier === 0 ? "" : calendarHistoryLastBarDate(record.value.points, target.exchange || request.target.exchange, target.symbol) ?? "" };
    });
    // Current copies keep their listed order. Otherwise ties go to this key's
    // own copy, then the latest fetch, rather than to row order.
    ranked.sort((a, b) => a.tier - b.tier || (a.tier === 0 ? 0 : b.lastBar.localeCompare(a.lastBar)
      || Number(b.exact) - Number(a.exact) || b.record.fetchedAt - a.record.fetchedAt));
    // A copy saved unadjusted across a recorded split (before its splits were
    // read, or by an older build) does not answer while a source can: it is
    // asked again. It stays the last fallback, which beats an empty chart.
    const unadjusted = new Set<(typeof cachedRecords)[number]>();
    for (const { record } of ranked) if (await this.unadjustedAcrossSplit(record.value, request)) unadjusted.add(record);
    const cached = ranked.find((entry) => !unadjusted.has(entry.record))?.record
      ?? cachedRecords.find((record) => !hasUsablePriceHistory(record.value.points)) ?? null;
    const cachedValue: PriceHistoryResult = cached?.value ?? { points: [], resolution: historyResolutionForInterval(request.interval) };
    const reportedGaps = cachedRecords.map((record) => record.value)
      .filter((value) => !hasUsablePriceHistory(value.points));
    const withReportedGaps = (value: PriceHistoryResult) => historyCoverage(request).merge(value, reportedGaps);
    const clip = (value: PriceHistoryResult) => request.requestedRange
      ? clipHistoryToRange(value, request.requestedRange, request.target.exchange) : value;
    const cachedHistoryStale = request.isCachedValueStale(cachedValue, cached?.fetchedAt ?? Number.NEGATIVE_INFINITY);
    const forceRefresh = request.context?.cacheMode === "refresh";
    // A recent re-check, even a failed, empty or rejected one, defers the next
    // one; it does not make the copy current. A broader copy only tells what
    // its own key answered, so this key is asked at least once.
    const servedState = cached ? fetchState(cached, Math.max(this.calendarCheckedAt(request) ?? Number.NEGATIVE_INFINITY,
      request.exactCacheVariantKeys.includes(cached.variantKey) ? cached.fetchedAt : Number.NEGATIVE_INFINITY)) : "current";
    const cachedBeforeClose = servedState === "unsettled" || servedState === "recheck";
    if (cachedBeforeClose) this.markCalendarChecked(request, now);
    // A copy that a re-check since the close could not replace answers until
    // the next one is due, though it does not hold the whole session.
    const usableCached = hasUsablePriceHistory(cachedValue.points) && cached && !cached.expired
      && (!cachedHistoryStale || servedState === "pending") && !cachedBeforeClose;
    // A copy behind or before the latest session is re-checked on the paced
    // schedule above, not on its short TTL: the source is likely to answer
    // the same. A short-lived process (the CLI) closes its store before a
    // background refresh lands, so it refetches a copy past its TTL before
    // answering and falls back to that copy.
    const refreshDue = !!cached?.stale && servedState === "current";
    const awaitRefresh = refreshDue && !(this.deps.revalidatesInBackground?.() ?? true);
    if (usableCached && !forceRefresh && !awaitRefresh) {
      const exactHit = request.exactCacheVariantKeys.includes(cached.variantKey);
      if (refreshDue) {
        // A refresh from the providers alone never stands in for one that asks the brokers too.
        const refreshKey = request.askBrokers === false ? `${request.identity.revalidationKey}|providers` : request.identity.revalidationKey;
        scheduleRouterRevalidation(this.historyRefreshInFlight, refreshKey, () => this.refreshHistory(request));
      }
      // Only a copy a re-check could not replace reaches here short of the latest session.
      const answered = cachedHistoryStale ? { ...cachedValue, savedCopyBehind: true as const } : cachedValue;
      return exactHit || !request.requestedRange
        ? withReportedGaps(answered)
        : clip(withReportedGaps(answered));
    }

    const supersededCacheSources = new Set<string>();
    const onUnavailable = (sourceKey: string, value: PriceHistoryResult) => {
      if (value.points.length && !hasUsablePriceHistory(value.points)) supersededCacheSources.add(sourceKey);
    };
    const attempts: HistoryAttempts = { outcomes: new Map(), candidates: new Map(), pending: new Set(), misses: {} };
    const brokerResult = await withBrokerTimeout(this.fetchBrokerHistory(request, askedBrokers(request, brokerCandidates), onUnavailable, attempts));
    for (const sourceKey of [...attempts.pending]) recordHistoryOutcome(attempts, sourceKey, "timeout");
    if (brokerResult && hasUsablePriceHistory(brokerResult.value.points)) return withReportedGaps(brokerResult.value);
    if (brokerResult) reportedGaps.push(brokerResult.value);

    let coverageError: HistoryCoverageError | null = null;
    const providerResult = await this.fetchProviderHistory(request, onUnavailable, attempts).catch((error: unknown) => {
      if (!(error instanceof HistoryCoverageError)) throw error;
      coverageError = error;
      return null;
    });
    if (providerResult && hasUsablePriceHistory(providerResult.value.points)) return withReportedGaps(providerResult.value);
    if (providerResult) reportedGaps.push(providerResult.value);
    if (askedBrokers(request, regularSessionBrokers).length) {
      const regularResult = await withBrokerTimeout(this.fetchBrokerHistory(request, regularSessionBrokers, onUnavailable, attempts));
      for (const sourceKey of [...attempts.pending]) recordHistoryOutcome(attempts, sourceKey, "timeout");
      if (regularResult && hasUsablePriceHistory(regularResult.value.points)) return withReportedGaps(regularResult.value);
      if (regularResult) reportedGaps.push(regularResult.value);
    }
    // A failed refetch falls back in the same order the cache hit used, so a
    // failing request answers what the next request will: a current copy
    // first, else a saved copy short of the latest session, which beats an
    // empty chart. Intraday copies expire two days after they are saved. A
    // coin never closes, so its old copy is not shown: the miss says why.
    const coin = isRoundTheClockCoin(target.symbol, target.exchange || request.target.exchange);
    const fallbackEntries = ranked.filter((entry) => !supersededCacheSources.has(entry.record.sourceKey))
      .sort((a, b) => Number(unadjusted.has(a.record)) - Number(unadjusted.has(b.record)));
    const fallbackRecords = fallbackEntries.map((entry) => entry.record);
    const fallbackRecord = fallbackRecords.find((record) => !request.isCachedValueStale(record.value, record.fetchedAt))
      ?? (coin ? undefined : fallbackRecords[0]);
    // A source's own answer that stops short of the present (the service's
    // stored series while its source refuses) is shown, said to be behind, as
    // a saved copy short of the latest session is: unless a copy is current or
    // reaches further. A coin's is not, in the current window, for the reason
    // its old copy is not.
    const behindAnswer = coin && currentWindow ? undefined : attempts.behind;
    const fallbackCurrent = !!fallbackRecord && !request.isCachedValueStale(fallbackRecord.value, fallbackRecord.fetchedAt)
      && fallbackEntries.find((entry) => entry.record === fallbackRecord)?.tier === 0;
    if (behindAnswer && !fallbackCurrent && (!fallbackRecord || lastBarTime(behindAnswer) >= lastBarTime(fallbackRecord.value))) {
      return withReportedGaps({ ...behindAnswer, savedCopyBehind: true });
    }
    if (fallbackRecord) {
      // A copy short of the latest session says so, so the chart can tell it
      // from a current one: a thin listing's complete copy is not behind.
      const fallbackValue = request.isCachedValueStale(fallbackRecord.value, fallbackRecord.fetchedAt)
        ? { ...fallbackRecord.value, savedCopyBehind: true as const } : fallbackRecord.value;
      const answer = request.requestedRange ? clip(withReportedGaps(fallbackValue)) : withReportedGaps(fallbackValue);
      // A refetch that failed, rather than one that found nothing newer, leaves the saved copy answering.
      return attempts.misses.failure !== undefined ? markSavedCopy(answer, fallbackRecord.fetchedAt, true) : answer;
    }
    if (coverageError) throw coverageError;
    if (attempts.coverageError) throw attempts.coverageError;
    // Explicit reported gaps and usable original caches retain their existing
    // precedence. Only original source exhaustion exposes a recovery candidate.
    if (!reportedGaps.some((value) => value.points.length > 0) && !recovery && attempts.retention) {
      const sourceOrder = this.deps.getProviderSourceKeys();
      const candidates = [...attempts.candidates.values()].sort((a, b) => sourceOrder.indexOf(a.sourceKey) - sourceOrder.indexOf(b.sourceKey));
      throw new HistoryRetentionError(candidates[0]?.retention ?? attempts.retention, { candidates, outcomes: [...attempts.outcomes.values()] });
    }
    // A source answered but its history stops short of the present, and was not shown (a coin's, one without
    // bars, or one this router's own check finds behind): say so, not that nothing answered.
    if (!providerResult && !reportedGaps.some((value) => value.points.length > 0)
      && [...attempts.outcomes.values()].some((outcome) => outcome.outcome === "stale")) {
      throw new Error(`Latest history for ${target.symbol} is behind`);
    }
    const listing = displayTickerKey(publicTickerKey(target.symbol, target.exchange || request.target.exchange));
    if (!providerResult && request.missingProviderError && !reportedGaps.some((value) => value.points.length > 0)) {
      // A reason the service gave ("ADX listings have daily bars only.") says why; one that has no
      // listing for the symbol says it is not a ticker; otherwise no source answered. A coin trades
      // around the clock and its sources are there: they could not answer just now. So could a
      // source that failed (a timeout, a 5xx) rather than had nothing: that is no listing without
      // history, and never reads as one ("No history provider available").
      const failed = coin || attempts.misses.failure !== undefined;
      throw noProviderError(failed ? `No source could load history for ${request.target.symbol} just now` : request.missingProviderError,
        attempts.misses, listing);
    }
    // A window of dates no source could answer, because one failed rather than had nothing, is that failure:
    // an empty answer would read as no bars in the window (`history --from` printing "0 bars").
    if (!providerResult && attempts.misses.failure !== undefined && !reportedGaps.some((value) => value.points.length > 0)) {
      throw noProviderError(`No source could load history for ${request.target.symbol} just now`, attempts.misses, listing);
    }
    return withReportedGaps(providerResult?.value ?? { points: [], resolution: historyResolutionForInterval(request.interval) });
  }

  private validateRecovery(request: HistoryRequestDescriptor): HistoryRecoveryCandidate | null {
    if (!request.context?.historyRecovery) return null;
    const candidate = parseHistoryRecoveryCandidate(request.context.historyRecovery);
    const target = parsePublicTickerKey(request.target.symbol);
    const brokerId = request.context.instrument?.brokerId ?? request.context.brokerId;
    const brokerInstanceId = request.context.instrument?.brokerInstanceId ?? request.context.brokerInstanceId;
    if (!candidate || request.method !== "getDetailedPriceHistory" || candidate.request.symbol !== target.symbol
      || candidate.request.exchange !== (target.exchange || canonicalExchange(request.target.exchange))
      || candidate.request.entityKey !== request.identity.entityKey || candidate.request.brokerId !== brokerId
      || candidate.request.brokerInstanceId !== brokerInstanceId || candidate.request.interval !== canonicalHistoryInterval(request.interval)
      || request.requestedStart < candidate.retention.availableStart || request.requestedStart >= Number(request.requestedEnd)
      || Number(request.requestedEnd) > candidate.retention.requestedEnd
      || !this.deps.providersInPriorityOrder().some((provider) => this.deps.providerSourceKey(provider) === candidate.sourceKey && (typeof provider.getDetailedPriceHistory === "function" || typeof provider.getDetailedPriceHistoryWithMetadata === "function"))) {
      throw new Error("Invalid or unavailable history recovery source");
    }
    return candidate;
  }

  private async refreshHistory(request: HistoryRequestDescriptor): Promise<void> {
    try {
      const recovery = this.validateRecovery(request);
      const { first, last } = brokersForSession(recovery ? [] : this.deps.getBrokerCandidatesForContext(request.context, false), request.context);
      const brokerResult = await withBrokerTimeout(this.fetchBrokerHistory(request, askedBrokers(request, first)));
      if (brokerResult && hasUsablePriceHistory(brokerResult.value.points)) return;
      const providerResult = await this.fetchProviderHistory(request);
      if (providerResult && hasUsablePriceHistory(providerResult.value.points)) return;
      if (askedBrokers(request, last).length) await withBrokerTimeout(this.fetchBrokerHistory(request, last));
    } catch (error) {
      logFailure("sources.provider-router.history", "Refreshing background price history failed")(error);
    }
  }

  private async runHistoryFetch(
    request: HistoryRequestDescriptor,
    sourceKey: string,
    hasMethod: boolean,
    read: () => Promise<PriceHistoryResult | null | "malformed">,
    policy: ReturnType<ProviderRouterCoreDeps["resolveProviderPolicy"]>,
    onUnavailable?: (sourceKey: string, value: PriceHistoryResult) => void,
    attempts?: HistoryAttempts,
  ): Promise<PriceHistoryResult | null> {
    if (!hasMethod) { recordHistoryOutcome(attempts, sourceKey, "missing-method"); return null; }
    attempts?.pending.add(sourceKey);
    try {
      const fetched = await read();
      if (fetched === null) { recordHistoryOutcome(attempts, sourceKey, "empty"); return null; }
      if (fetched === "malformed") { recordHistoryOutcome(attempts, sourceKey, "malformed"); return null; }
      const value = normalizeRequestResult({ ...fetched, sourceKey }, request);
      if (hasUsablePriceHistory(value.points) && request.isFetchedValueStale(value)) { recordHistoryOutcome(attempts, sourceKey, "stale"); return null; }
      recordHistoryOutcome(attempts, sourceKey, hasUsablePriceHistory(value.points) ? "success" : value.points.length ? "reported-gaps" : "empty");
      onUnavailable?.(sourceKey, value);
      if (!(await this.unadjustedAcrossSplit(value, request))) {
        this.deps.cacheResource(request.identity.kind, request.identity.entityKey, request.identity.variantKey, sourceKey, value, policy);
      }
      return value;
    } catch (error) { recordHistoryError(attempts, request, sourceKey, error); throw error; }
  }

  private fetchBrokerHistory(
    request: HistoryRequestDescriptor,
    candidates: BrokerCandidate[],
    onUnavailable?: (sourceKey: string, value: PriceHistoryResult) => void,
    attempts?: HistoryAttempts,
  ): Promise<SourceResult<PriceHistoryResult> | null> {
    return this.firstBrokerResult(candidates, (candidate) => this.runHistoryFetch(
      request,
      this.deps.brokerSourceKey(candidate),
      typeof candidate.broker[request.method] === "function",
      async () => {
        const fetched = await request.fetchBroker(candidate);
        if (fetched === null) return null;
        if (!Array.isArray(fetched)) return "malformed";
        return {
          points: fetched,
          resolution: historyResolutionForInterval(request.interval),
          ...(brokerHistoryOptions(candidate, request.context).length && isIntradayInterval(request.interval) ? { extendedHours: true } : {}),
        };
      },
      this.deps.resolveBrokerPolicy(request.cachePolicyKey, candidate.broker),
      onUnavailable,
      attempts,
    ), historyCoverage(request));
  }

  private fetchProviderHistory(
    request: HistoryRequestDescriptor,
    onUnavailable?: (sourceKey: string, value: PriceHistoryResult) => void,
    attempts?: HistoryAttempts,
  ): Promise<SourceResult<PriceHistoryResult> | null> {
    return this.firstProviderResult((provider) => this.runHistoryFetch(
      request,
      this.deps.providerSourceKey(provider),
      typeof provider[request.method] === "function" || typeof provider[`${request.method}WithMetadata`] === "function",
      async () => {
        const fetched = await request.fetchProvider(provider);
        noteProviderAnswer(attempts?.misses);
        if (fetched === null) return null;
        return Array.isArray(fetched.points) ? fetched : "malformed";
      },
      this.deps.resolveProviderPolicy(request.cachePolicyKey, provider),
      onUnavailable,
      attempts,
    ), historyCoverage(request), request.context?.historyRecovery
      ? this.deps.providersInPriorityOrder().filter((provider) => this.deps.providerSourceKey(provider) === request.context!.historyRecovery!.sourceKey)
      : undefined);
  }

  private async firstBrokerResult<T>(
    candidates: BrokerCandidate[],
    fetch: (candidate: BrokerCandidate) => Promise<T | null>,
    coverage?: { isUsable(value: T): boolean; merge(value: T, unavailable: T[]): T },
  ): Promise<SourceResult<T> | null> {
    const unavailable: T[] = [];
    let firstUnavailable: SourceResult<T> | null = null;
    for (const candidate of candidates) {
      try {
        const value = await fetch(candidate);
        if (value !== null) {
          const result = { sourceKey: this.deps.brokerSourceKey(candidate), value };
          if (coverage && !coverage.isUsable(value)) { unavailable.push(value); firstUnavailable ??= result; continue; }
          return coverage ? { ...result, value: coverage.merge(value, unavailable) } : result;
        }
      } catch (error) {
        logFailure("sources.provider-router.history", "Loading broker history failed")(error);
      }
    }
    return firstUnavailable && coverage
      ? { ...firstUnavailable, value: coverage.merge(firstUnavailable.value, unavailable) } : firstUnavailable;
  }

  private async firstProviderResult<T>(
    fetch: (provider: DataProvider) => Promise<T | null>,
    coverage?: { isUsable(value: T): boolean; merge(value: T, unavailable: Array<T>): T },
    scopedProviders?: DataProvider[],
  ): Promise<SourceResult<T> | null> {
    const unavailable: Array<T> = [];
    const usable = coverage?.isUsable ?? ((value: T) => Array.isArray(value) && value.length > 0);
    const withUnavailable = (result: SourceResult<T> | null) => result && coverage
      ? { ...result, value: coverage.merge(result.value, unavailable) } : result;
    const providers = scopedProviders ?? this.deps.providersInPriorityOrder();
    let firstEmptyResult: SourceResult<T> | null = null;
    let coverageError: HistoryCoverageError | null = null;
    const tryProvider = async (provider: DataProvider): Promise<SourceResult<T> | null> => {
      try {
        const value = await fetch(provider);
        if (value === null) return null;
        const result = { sourceKey: this.deps.providerSourceKey(provider), value };
        if (!usable(value)) { unavailable.push(value); firstEmptyResult ??= result; }
        return result;
      } catch (error) {
        if (error instanceof HistoryCoverageError) coverageError ??= error;
        if (!isHistoryRetentionError(error) && shouldLogProviderError(error)) {
          this.deps.logProviderError(`${provider.id} failed: ${error}`);
        }
        return null;
      }
    };

    if (providers.length <= 1) {
      for (const provider of providers) {
        const result = await tryProvider(provider);
        if (result && usable(result.value)) return withUnavailable(result);
      }
      if (coverageError) throw coverageError;
      return withUnavailable(firstEmptyResult);
    }

    const preferred = tryProvider(providers[0]!);
    const speculativeDelay = new Promise<"timeout">((resolve) => {
      setTimeout(() => resolve("timeout"), 200);
    });
    const first = await Promise.race([preferred, speculativeDelay]);
    if (first !== "timeout" && first && usable(first.value)) return withUnavailable(first);

    const remaining = providers.slice(1).map((provider) => tryProvider(provider));
    return await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (result: SourceResult<T> | null) => {
        if (settled || !result || !usable(result.value)) return;
        settled = true;
        resolve(withUnavailable(result));
      };
      void preferred.then((result) => {
        if (result && usable(result.value)) finish(result);
      });
      for (const pending of remaining) {
        void pending.then(finish);
      }
      void Promise.all([preferred, ...remaining]).then(() => {
        if (!settled) {
          if (coverageError) reject(coverageError);
          else resolve(withUnavailable(firstEmptyResult));
        }
      });
    });
  }
}
