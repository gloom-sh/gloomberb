import { logFailure } from "../utils/log-failure";
import { canonicalTimeSeriesFieldId, isMarketFieldId } from "./field-catalog";
import type { QuoteSubscriptionTarget } from "../types/data-provider";
import type { Quote } from "../types/financials";
import type { ChartSeriesSpec, ChartSpec, SecuritySeriesSource } from "./types";
import { activeStudyInputSeriesIds } from "./studies/resolve";
import { withFormulaNextMonths } from "./formula-months";
import { valuationSeriesUsesLiveQuote } from "./fundamentals";
import { hasValidQuoteObservationTime, quoteStampBucket } from "../market-data/quotes/freshness";
import { overnightQuoteOrder } from "../market-data/quotes/overnight-order";
import type { InstrumentRef } from "../market-data/request-types";
import type { QueryEntry } from "../market-data/result-types";
import { buildQuoteKey, instrumentFromQuoteTarget, resolveEntryData } from "../market-data/selectors";
import { instrumentIdentityKey } from "../utils/instrument-identity";
import { intradayQuoteMembership, usAfterHoursSessionBell } from "./chart-data";
import { chartBarSizeSource, isIntradayResolution } from "./resolution";

/** A terminal chart re-rasterizes its whole bitmap for each redraw. */
export const LIVE_CHART_TERMINAL_FRAME_MS = 250;

export function chartQuoteOverrideKeyForSource(source: SecuritySeriesSource): string {
  return instrumentIdentityKey(source.instrument);
}

export function chartQuoteOverrideKeyForTarget(target: QuoteSubscriptionTarget): string {
  return instrumentIdentityKey(instrumentFromQuoteTarget(target));
}

function supportsLiveQuote(
  series: ChartSeriesSpec,
  activeStudyInputs: ReadonlySet<string>,
): series is ChartSeriesSpec & {
  source: SecuritySeriesSource;
} {
  if ((series.visible === false && !activeStudyInputs.has(series.id)) || series.source.kind !== "security") {
    return false;
  }
  const fieldId = canonicalTimeSeriesFieldId(series.source.fieldId);
  return isMarketFieldId(fieldId) || valuationSeriesUsesLiveQuote(fieldId);
}

/** Displayed or study-required quote-sensitive instruments, deduplicated by routing identity. */
export function getLiveChartQuoteTargets(
  chart: ChartSpec,
  priority: { selected?: boolean; visible?: boolean } = {},
): QuoteSubscriptionTarget[] {
  const spec = withFormulaNextMonths(chart);
  const targets = new Map<string, QuoteSubscriptionTarget>();
  const activeStudyInputs = activeStudyInputSeriesIds(spec.studies);
  for (const series of spec.series) {
    if (!supportsLiveQuote(series, activeStudyInputs)) continue;
    const target: QuoteSubscriptionTarget = {
      symbol: series.source.instrument.symbol,
      exchange: series.source.instrument.exchange,
      context: {
        brokerId: series.source.instrument.brokerId,
        brokerInstanceId: series.source.instrument.brokerInstanceId,
        instrument: series.source.instrument.instrument ?? null,
      },
      surface: "detail",
      visible: priority.visible !== false,
      ...(priority.selected && priority.visible !== false ? { selected: true } : {}),
      weight: 1,
    };
    targets.set(chartQuoteOverrideKeyForTarget(target), target);
  }
  return [...targets.values()];
}

export function liveChartQuoteTargetSignature(spec: ChartSpec): string {
  return getLiveChartQuoteTargets(spec)
    .map(chartQuoteOverrideKeyForTarget)
    .sort()
    .join("\n");
}

/** A malformed timestamp cannot outrank a usable source observation forever. */
export function compareChartQuoteRecency(next: Quote, current: Quote): number {
  const overnight = overnightQuoteOrder(next, current);
  if (overnight !== 0) return overnight;
  const now = Date.now();
  const sourceTime = (quote: Quote) => hasValidQuoteObservationTime(quote, now) ? quote.lastUpdated : -Infinity;
  const nextTime = sourceTime(next);
  const currentTime = sourceTime(current);
  if (nextTime !== currentTime) return nextTime > currentTime ? 1 : -1;
  const receipt = (quote: Quote) => Number.isFinite(quote.receivedAt) ? quote.receivedAt! : 0;
  return receipt(next) - receipt(current);
}

function isNewerQuote(next: Quote, current: Quote | undefined, completesBellPair: boolean): boolean {
  if (!current) return true;
  const order = compareChartQuoteRecency(next, current);
  // Providers can change status while retaining the original source/receipt timestamps.
  return order > 0 || (order === 0 && next.lastUpdated === current.lastUpdated
    && (completesBellPair || (next.stale === true) !== (current.stale === true)));
}

const bellPairs = new WeakMap<Quote, readonly [Quote, Quote]>();

export function chartBellPairOf(quote: Quote | undefined): readonly [Quote, Quote] | undefined {
  return quote && bellPairs.get(quote);
}

function formsBellPair(next: Quote, current: Quote, exchange: string | undefined): boolean {
  const time = next.lastUpdated;
  if (time !== current.lastUpdated || next.stale || current.stale || !hasValidQuoteObservationTime(next)) return false;
  const nextSession = intradayQuoteMembership(next, exchange, true);
  const currentSession = intradayQuoteMembership(current, exchange, true);
  return (nextSession?.afterHoursStart === time && currentSession?.time === time - 1)
    || (currentSession?.afterHoursStart === time && nextSession?.time === time - 1);
}

function hasResolutionRelevantChange(next: Quote, current: Quote | undefined): boolean {
  if (!current) return true;
  // Bid/ask updates restamp a quote many times a second without moving its price or volume.
  return !Object.is(quoteStampBucket(next), quoteStampBucket(current))
    || next.price !== current.price
    || next.volume !== current.volume
    || next.stale !== current.stale
    || next.currency !== current.currency
    || next.instrumentType !== current.instrumentType
    || next.providerId !== current.providerId
    || next.marketState !== current.marketState
    || next.preMarketPrice !== current.preMarketPrice
    || next.postMarketPrice !== current.postMarketPrice
    || next.exchangeName !== current.exchangeName
    || next.listingExchangeName !== current.listingExchangeName;
}

/** The shared quote store, as exposed by the market data coordinator. */
interface ChartQuoteStore {
  subscribeKeys(keys: readonly string[], listener: () => void): () => void;
  getQuoteEntry(instrument: InstrumentRef): QueryEntry<Quote>;
}

export interface LiveChartQuoteObserverOptions {
  readSpec: () => ChartSpec;
  store: ChartQuoteStore;
  /** Latest quote per chart instrument, after any change that affects the chart. */
  onChange: (quoteOverrides: ReadonlyMap<string, Quote>) => void;
}

/** Follows the chart's instruments in the shared quote store. */
export function observeLiveChartQuotes({ readSpec, store, onChange }: LiveChartQuoteObserverOptions): () => void {
  const entries = getLiveChartQuoteTargets(readSpec()).map((target) => ({
    key: chartQuoteOverrideKeyForTarget(target),
    instrument: instrumentFromQuoteTarget(target),
  }));
  if (entries.length === 0) return () => {};
  const quoteOverrides = new Map<string, Quote>();
  let disposed = false;
  const read = () => {
    if (disposed) return;
    const { extendedHours, resolution } = readSpec().viewport;
    const allowBellPair = extendedHours === true && (resolution === "auto" || isIntradayResolution(chartBarSizeSource(resolution)));
    let changed = false;
    for (const { key, instrument } of entries) {
      const quote = resolveEntryData(store.getQuoteEntry(instrument));
      const previous = quoteOverrides.get(key);
      if (!quote || quote === previous) continue;
      const venue = instrument.exchange || quote.listingExchangeName || quote.exchangeName || previous?.listingExchangeName || previous?.exchangeName;
      const heldPair = allowBellPair ? chartBellPairOf(previous) : undefined;
      const completesBellPair = allowBellPair && !!previous && !heldPair && formsBellPair(quote, previous, venue);
      if (!isNewerQuote(quote, previous, completesBellPair)) continue;
      const pair = completesBellPair ? [previous!, quote] as const
        : heldPair && usAfterHoursSessionBell(quote.lastUpdated, venue) === heldPair[0].lastUpdated ? heldPair : undefined;
      const snapshot = pair ? { ...quote } : quote;
      if (pair) bellPairs.set(snapshot, pair);
      quoteOverrides.set(key, snapshot);
      if (completesBellPair || hasResolutionRelevantChange(quote, previous)) changed = true;
    }
    if (changed) onChange(new Map(quoteOverrides));
  };
  const unsubscribe = store.subscribeKeys(entries.map(({ instrument }) => buildQuoteKey(instrument)), read);
  read();
  return () => {
    if (disposed) return;
    disposed = true;
    unsubscribe();
  };
}

export interface LiveChartRefresher {
  /** Ask for a refresh; requests made while one runs collapse into one follow-up. */
  request: () => void;
  dispose: () => void;
}

/** Serializes chart refreshes. */
export function createLiveChartRefresher(
  run: () => Promise<void> | void,
  minIntervalMs = 0,
): LiveChartRefresher {
  let disposed = false;
  let pending = false;
  let inFlight = false;
  let lastStartedAt = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const pump = () => {
    if (disposed || inFlight || !pending || timer !== null) return;
    const wait = lastStartedAt + minIntervalMs - Date.now();
    if (wait > 0) {
      timer = setTimeout(() => {
        timer = null;
        pump();
      }, wait);
      return;
    }
    pending = false;
    inFlight = true;
    lastStartedAt = Date.now();
    Promise.resolve()
      .then(run)
      .catch(logFailure("time-series-live-quotes", "Could not refresh live chart"))
      .finally(() => {
        inFlight = false;
        pump();
      });
  };
  return {
    request: () => {
      if (disposed) return;
      pending = true;
      pump();
    },
    dispose: () => {
      disposed = true;
      pending = false;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}
