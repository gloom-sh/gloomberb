import { logFailure } from "../utils/log-failure";
import { savedCopyAt, servedFromSavedCopy } from "../data/saved-copies";
import { hasValidQuoteObservationTime } from "../market-data/quotes/freshness";
import { rollAdjustedHistory } from "../market-data/futures-roll-returns";
import { delistingLabel } from "../market-data/quotes/delisting";
import { financialPeriodCoverage, financialPeriodCoverageWarnings, limitSeriesObservations } from "./financial-period-coverage";
import { historyCoverageNotice } from "../sources/history-coverage";
import { historyRetentionNotice, historyStartNotice } from "../sources/history-retention";
import type { BrokerContractRef } from "../types/instrument";
import { FINANCIAL_VINTAGE_NOTICE, SEC_EPS_BASIS_NOTICE } from "../utils/financial-statements";
import { subtractTimeRange } from "./date-window";
import { hiddenOnLogScale, logScaleHiddenWarning } from "./log-scale";
import {
  CHART_RESOLUTION_STEP_MS,
  chartBarSizeName,
  chartBarSizeSource,
  clampTimeRangeToMaxRange,
  DEFAULT_CHART_RESOLUTION_SUPPORT,
  getSupportMaxRange,
  intersectChartResolutionSupport,
  isCustomChartResolution,
  isIntradayResolution,
  normalizeChartResolutionSupport,
  type ChartResolutionSupport,
  type ManualChartResolution,
} from "./resolution";
import {
  aggregatePriceBars,
  futuresOpenMinuteOf,
  hasFormingPeriodDailyCoverage,
  withBuiltBarSize,
  withFormingCalendarPeriodBar,
} from "./bar-aggregation";
import {
  calendarBarStart,
  hasQuoteSessionVolume,
  isChartCalendarTradingDay,
  liveQuoteObservation,
  startsCalendarPeriod,
  type CalendarPeriodVolumeCoverage,
} from "./chart-data";
import { quoteTradingDay } from "../market-data/quotes/day-range";
import { fetchHistoryResult } from "../sources/history-result";
import { publicListingTarget } from "../sources/listing-target";
import { hasLikelyQuoteUnitMismatch } from "../utils/currency-units";
import { getPricePointTimestamp } from "../utils/price-history";
import { TIME_RANGES, type TimeRange } from "./range";
import type { DataProvider } from "../types/data-provider";
import type { CorporateActionsData, EarningsAction, PricePoint, Quote, TickerFinancials } from "../types/financials";
import { mergeQuoteMetadata, quoteMetadataFromQuote, quoteMetadataMatchesTarget } from "../market-data/quotes/metadata";
import { getSharedMarketDataCoordinator } from "../market-data/coordinator";
import { resolveEntryData } from "../market-data/selectors";
import type { FredSeriesRequest } from "../sources/gloomberb-cloud/fred-series";
import { fredCreditCoverageNotice } from "./economic";
import {
  getTimeSeriesField,
  isFundamentalFieldId,
  isMarketFieldId,
  isPriceOnlyMarketFieldId,
} from "./field-catalog";
import {
  fundamentalSeriesUsesAvailabilityFallback,
  valuationSeriesUsesLiveQuote,
  valuationSeriesUsesPriceHistory,
} from "./fundamentals";
import { FORWARD_PE_BASIS_NOTICE, REALIZED_NTM_PE_BASIS_NOTICE } from "./forward-valuation";
import { valuationPriceWarning } from "./valuation-price";
import { createValuationCurrencyContext, valuationFxHistories, VALUATION_CURRENCY_WARNING_PREFIX } from "./valuation-currency";
import { chartPriceHistoryIntegrityNotices } from "./market";
import { maxStudyWarmupPoints, resolveStudies } from "./studies/resolve";
import { isFormulaNextMonth, withFormulaNextMonths, withoutFormulaNextMonths } from "./formula-months";
import { formulaContractNote } from "./studies/formula";
import { clipSeriesToWindow } from "./alignment";
import { totalReturnSeries } from "./total-return";
import { currencySeries } from "./currency-conversion";
import {
  bufferPriceComparison,
  clipPriceComparison,
  closedPartialComparisonDays,
  comparisonSplitAssessment,
  eligibleComparisonSeries,
  observationDate,
  priceComparisonBoundsForSeries,
  priceComparisonSeriesIds,
  resolvePriceComparison,
  priceLevelsNotice,
  type PriceComparison,
} from "./price-comparison";
import { chartBellPairOf, chartQuoteOverrideKeyForSource } from "./live-quotes";
import { coinLegsAtSessionClose, isRoundTheClockLeg } from "./coin-session-close";
import { reconcileUsDailyClose } from "./session-bar";
import { chartSeriesSourceKey, uncoveredCapabilityMessage } from "../capabilities/chart-series";
import { rememberSeedListingFacts } from "./parsed-history-cache";
import {
  canonicalExchange,
  isUsListingExchange,
  parsePublicTickerKey,
} from "../utils/exchanges";
import { isPriceHistoryStaleForCurrentWindow } from "../utils/price-history";
import { listingTimeZone } from "../market-data/market/trading-sessions";
import { futuresGenericListing, futuresListingPriceBasis } from "../utils/futures-generic";
import { classifyInstrumentType, kindFromListingSyntax } from "../tickers/instrument-kind";
import { isDatasetChart } from "./spec";
import { seriesMessageName } from "./series-name";
import type {
  ChartResolutionResult,
  ChartSeriesSpec,
  ChartSpec,
  ResolvedSeries,
  TimeSeriesPoint,
} from "./types";
import {
  type ChartResolveSources,
  type ChartResolveOptions,
  type FormingPeriodDailyEntry,
  type LiveTailRequest,
  ChartResolveCache,
  type LoadedPriceHistory,
  requestContext,
  instrumentKey,
  instrumentLabel,
} from "./resolve-context";
import {
  dateOnly,
  explicitBounds,
  rangeDurationBounds,
  requestedBounds,
  runtimeAutoBounds,
  runtimeRequestBounds,
  sameBounds,
  requestResolution,
  calculationBounds,
  barsAhead,
  trailingRangeForStart,
  filterPoints,
  comparisonDisplayBounds,
  followLatestMarketObservation,
  capabilityRequestBounds,
  endAtComparedClose,
  endAtNewestObservation,
  startAtOldestObservation,
  latestSessionView,
} from "./chart-bounds";
import {
  type PriceHistoryRequest,
  NoPriceHistoryError,
  PriceHistoryAcquisitionError,
  priceHistoryAcquisitionIdentity,
  priceHistoryTailAcquisition,
  behindHistoryNotice,
  mergePriceHistoryWindows,
  historyIntersectsBounds,
  clampHistoryBoundsToSupport,
  retainedWarmup,
  loadPriceHistory,
} from "./history-acquisition";
import {
  unloadableSeries,
  emptyFinancials,
  chartCalculationSeriesIds,
  latestQuote,
  mergeHistory,
  baseSecuritySeries,
  withPriorClose,
  baseEconomicSeries,
  baseCapabilitySeries,
  staleFredWarning,
} from "./base-series";
import {
  resolvePriceHistoryIntegrity,
  assignAxes,
  adoptPriceUnits,
  prepareBaseSeriesForStudies,
  presentationBounds,
  applyStudyPresentationTransforms,
  studyAnchors,
} from "./series-presentation";
import { errorMessage } from "../utils/errors";

function withQuoteExchange(
  source: Extract<ChartSeriesSpec["source"], { kind: "security" }>,
  ...quotes: Array<Quote | undefined>
): Extract<ChartSeriesSpec["source"], { kind: "security" }> {
  if (source.instrument.exchange?.trim()) return source;
  const exchange = quotes
    .map((quote) => quote?.listingExchangeName?.trim() || quote?.exchangeName?.trim())
    .find((value): value is string => !!value);
  if (!exchange) return source;
  return {
    ...source,
    instrument: {
      ...source.instrument,
      exchange,
    },
  };
}


function chartIsPriceOnly(spec: ChartSpec, calculationSeriesIds: ReadonlySet<string>): boolean {
  return spec.series.every((entry) => {
    if (!calculationSeriesIds.has(entry.id) || entry.source.kind !== "security") return true;
    return isPriceOnlyMarketFieldId(entry.source.fieldId);
  });
}

/** A US stock or fund listing, including one a broker contract routes through SMART in dollars. */
function tradesUsExtendedHours(exchange: string | undefined, contract: BrokerContractRef | null | undefined): boolean {
  if (contract?.secType && !["STK", "ETF"].includes(contract.secType.toUpperCase())) return false;
  const venue = exchange || contract?.primaryExchange || contract?.exchange;
  return isUsListingExchange(venue) || isUsListingExchange(contract?.primaryExchange)
    || (!!contract && canonicalExchange(venue) === "SMART" && (!contract.currency || contract.currency.toUpperCase() === "USD"));
}

/** Fewer bars than this make a line or two, not a chart. */
const SHORT_HISTORY_MAX_BARS = 20;
/** Backoff and ceiling for retrying incomplete forming-period daily loads on the same day. */
const FORMING_DAILY_RETRY_BASE_MS = 30_000;
const FORMING_DAILY_RETRY_MAX_MS = 10 * 60_000;
const FORMING_DAILY_MAX_ATTEMPTS = 4;

/**
 * Auto on a preset range of market series alone, at no authored period and untouched by pan or zoom:
 * the chart that can fall back to the range a young listing has traded.
 */
function canFitShortHistory(spec: ChartSpec, options: ChartResolveOptions): boolean {
  const visible = spec.series.filter((entry) => entry.visible !== false);
  return spec.viewport.resolution === "auto" && spec.viewport.range !== "1D" && !explicitBounds(spec)
    && spec.viewport.maxPoints === undefined && !runtimeAutoBounds(options) && !runtimeRequestBounds(options)
    && visible.length > 0 && visible.every((entry) => entry.source.kind === "security" && isMarketFieldId(entry.source.fieldId)
      && (entry.source.period ?? "auto") === "auto");
}

function visibleMarketBars(result: ChartResolutionResult): { count: number; first: number } {
  let count = 0;
  let first = Number.POSITIVE_INFINITY;
  for (const series of result.series) {
    if (series.observationKind !== "market") continue;
    let bars = 0;
    for (const point of series.points) {
      const time = point.date.getTime();
      if (point.value === null || !Number.isFinite(point.value) || !Number.isFinite(time)) continue;
      bars += 1;
      first = Math.min(first, time);
    }
    count = Math.max(count, bars);
  }
  return { count, first };
}

/** The earliest plotted observation of any series, or +Infinity. */
function firstObservationTime(series: readonly ResolvedSeries[]): number {
  let first = Number.POSITIVE_INFINITY;
  for (const entry of series) {
    for (const point of entry.points) {
      const time = point.date.getTime();
      if (point.value !== null && Number.isFinite(point.value) && Number.isFinite(time) && time < first) first = time;
    }
  }
  return first;
}

/** The shortest preset range that holds an observation at `first`. */
function coveringRange(first: number, now: Date): TimeRange | null {
  return TIME_RANGES.find((range) => range !== "ALL" && subtractTimeRange(now, range).getTime() <= first) ?? null;
}

export async function resolveChartSpecData(
  spec: ChartSpec,
  sources: ChartResolveSources,
  cache = new ChartResolveCache(),
  options: ChartResolveOptions = {},
): Promise<ChartResolutionResult> {
  // A formula priced in one delivery month reads its legs' next months too, as hidden inputs of its own.
  return withoutFormulaNextMonths(await resolveChartSpecWindow(withFormulaNextMonths(spec), sources, cache, options));
}

async function resolveChartSpecWindow(
  spec: ChartSpec,
  sources: ChartResolveSources,
  cache: ChartResolveCache,
  options: ChartResolveOptions,
): Promise<ChartResolutionResult> {
  if (!canFitShortHistory(spec, options)) return resolveChartSpecPass(spec, sources, cache, options);
  // Captured inputs belong to the chart that is returned.
  type Capture = Parameters<NonNullable<ChartResolveSources["onSecurityData"]>>;
  const capturing = (captured: Capture[]): ChartResolveSources => sources.onSecurityData
    ? { ...sources, onSecurityData: (...args) => { captured.push(args); } } : sources;
  const now = sources.now ?? new Date();
  let captured: Capture[] = [];
  let shownSpec = spec;
  let noPriceHistory = false;
  let result = await resolveChartSpecPass(spec, capturing(captured), cache, options, () => { noPriceHistory = true; });
  const servesIntraday = !!result.resolutionSupport?.some((entry) => isIntradayResolution(entry.resolution));
  // A listing younger than the range has a few bars at its size: a bar or two at weekly or monthly size, a handful of hourly ones.
  let shown = result.resolution && servesIntraday ? visibleMarketBars(result) : { count: 0, first: Number.POSITIVE_INFINITY };
  let range = shown.count > 0 && shown.count < SHORT_HISTORY_MAX_BARS ? coveringRange(shown.first, now) : null;
  // A listing in its first session has no daily bar yet, so no bar at all at the range's size: its sources said they hold none.
  if (!range && noPriceHistory && servesIntraday && visibleMarketBars(result).count === 0) range = "1M";
  while (range && TIME_RANGES.indexOf(range) < TIME_RANGES.indexOf(shownSpec.viewport.range)) {
    const liveTails = cache.liveTails;
    const narrowedCaptured: Capture[] = [];
    const narrowedSpec = { ...shownSpec, viewport: { ...shownSpec.viewport, range } };
    const narrowed = await resolveChartSpecPass(narrowedSpec, capturing(narrowedCaptured), cache, options);
    const bars = visibleMarketBars(narrowed);
    if (bars.count <= shown.count) {
      cache.liveTails = liveTails;
      break;
    }
    [shownSpec, result, shown, captured] = [narrowedSpec, narrowed, bars, narrowedCaptured];
    range = coveringRange(bars.first, now);
  }
  // The axis opens at the first trade, as ALL does, not at an empty week.
  if (shownSpec !== spec && result.viewport && shown.first > result.viewport.start.getTime()) {
    result = { ...result, viewport: { start: new Date(shown.first), end: result.viewport.end } };
  }
  for (const args of captured) sources.onSecurityData?.(...args);
  return result;
}

/**
 * The splits a comparison's listings took inside their windows, read from each listing's corporate
 * actions (once per chart, as total returns read them), and any price basis breaks in the listing's native bars.
 */
async function assessComparedSplits(
  spec: ChartSpec,
  comparison: PriceComparison,
  nativeSeries: ReadonlyMap<string, ResolvedSeries>,
  loadActions: (source: Extract<ChartSeriesSpec["source"], { kind: "security" }>) => Promise<CorporateActionsData | null>,
  now: number,
) {
  const legs = await Promise.all(Object.keys(comparison.legs ?? {}).map(async (id) => {
    const source = spec.series.find((entry) => entry.id === id)?.source;
    if (source?.kind !== "security") return null;
    const actions = await loadActions(source).catch((error: unknown) => {
      logFailure("time-series-resolve", "Loading splits for a comparison failed")(error);
      return null;
    });
    const splits = actions?.coverage?.splits === "unavailable" ? null : actions?.splits ?? null;
    return { id, label: source.instrument.symbol, splits, series: nativeSeries.get(id) };
  }));
  return comparisonSplitAssessment(comparison, legs.filter((leg) => leg !== null), now);
}

/** The price fields whose returns a distribution adds to. */
function totalReturnFieldId(fieldId: string): boolean {
  const canonical = getTimeSeriesField(fieldId)?.id ?? fieldId;
  return canonical === "market.ohlcv" || canonical === "market.close" || canonical === "market.open"
    || canonical === "market.high" || canonical === "market.low";
}

async function resolveChartSpecPass(
  spec: ChartSpec,
  sources: ChartResolveSources,
  cache: ChartResolveCache,
  options: ChartResolveOptions,
  /** Called when a series' sources answered that they hold no bars at the pass's size. */
  onNoPriceHistory?: () => void,
): Promise<ChartResolutionResult> {
  const errors: string[] = [];
  const warnings: string[] = spec.series.some((entry) => entry.visible !== false
    && entry.source.kind === "security" && isFundamentalFieldId(entry.source.fieldId))
    ? [FINANCIAL_VINTAGE_NOTICE] : [];
  const priorityWarnings: string[] = [];
  const coverageNotices: string[] = [];
  const delistings = new Map<string, { symbol: string; label: string; notice: string }>();
  // A formula's hidden next month (RB2 beside RB=F) adds no message of its own: the formula's note says where its legs' months differ.
  const quietSeriesIds = new Set(spec.series.flatMap((entry) => isFormulaNextMonth(entry.id) ? [entry.id] : []));
  const shownInstruments = new Set(spec.series.flatMap((entry) => (
    !quietSeriesIds.has(entry.id) && entry.source.kind === "security" ? [instrumentKey(entry.source)] : [])));
  const messages = { warnings, errors, priorityWarnings, coverageNotices };
  const baseSeriesIds = new Set(spec.series.map((entry) => entry.id));
  const visibleSeriesIds = new Set(spec.series
    .filter((entry) => entry.visible !== false)
    .map((entry) => entry.id));
  const calculationSeriesIds = chartCalculationSeriesIds(spec);
  const primaryMarketSeries = spec.series.find(entry => entry.source.kind === "security" && isMarketFieldId(entry.source.fieldId));
  if (!sources.dataProvider && spec.series.some((entry) => (
    calculationSeriesIds.has(entry.id) && entry.source.kind === "security"
  ))) {
    return { series: [], loading: false, errors: ["Market data is unavailable."], warnings };
  }

  const resolutionStartedAt = Date.now();
  const referenceNow = sources.now ?? new Date(resolutionStartedAt);
  const liveTails = new Map<string, LiveTailRequest>();
  const comparedSeriesIds = new Set(priceComparisonSeriesIds(spec) ?? []);
  const comparisonReturnTransforms = new Map<string, (
    series: ResolvedSeries, resolution: ManualChartResolution | undefined, now: number,
  ) => Promise<ResolvedSeries>>();
  const initialVisibleBounds = requestedBounds(spec, referenceNow);

  const loadFinancials = (source: Extract<ChartSeriesSpec["source"], { kind: "security" }>) => {
    const fieldId = getTimeSeriesField(source.fieldId)?.id ?? source.fieldId;
    // Calendar-window research needs the same full source bundle as a period count.
    const statementHistory = /^(fundamental|valuation)\./.test(fieldId)
      && (fieldId !== "valuation.pegRatio" || source.period === "daily")
      ? "extended" as const : undefined;
    const key = `${instrumentKey(source)}|history:${statementHistory ?? "default"}`;
    let pending = cache.financialsByInstrument.get(key);
    if (!pending) {
      pending = sources.dataProvider!
        .getTickerFinancials(
          source.instrument.symbol,
          source.instrument.exchange ?? "",
          { ...requestContext(source), statementHistory },
        )
        .then((value) => {
          if (value.statementHistory?.status === "retryable-failure") {
            warnings.push(`${source.instrument.symbol}: extended SEC history is temporarily unavailable; retained observations may be from an earlier retrieval.`);
          }
          if (statementHistory && (!value.statementHistory || value.statementHistory.status === "retryable-failure")) cache.financialsByInstrument.delete(key);
          return value;
        })
        .catch((error) => {
          logFailure("time-series-resolve", "Loading chart financials failed")(error);
          cache.financialsByInstrument.delete(key);
          return null;
        });
      cache.financialsByInstrument.set(key, pending);
      cache.revision += 1;
    }
    return pending;
  };
  const loadEarningsReleases = (source: Extract<ChartSeriesSpec["source"], { kind: "security" }>) => {
    const key = instrumentKey(source);
    let pending = cache.earningsReleasesByInstrument.get(key);
    if (!pending) {
      pending = (async () => {
        const [events, history] = await Promise.allSettled([
          sources.dataProvider?.getCorporateActions?.(source.instrument.symbol, source.instrument.exchange, requestContext(source)),
          isUsListingExchange(source.instrument.exchange) ? sources.loadEarningsHistory?.(source.instrument.symbol) : undefined,
        ]);
        const releases: EarningsAction[] = [];
        if (history.status === "fulfilled") for (const report of history.value?.reports ?? []) {
          if (report.dateStatus !== "reported") continue;
          releases.push({ date: report.date, dateType: "announcement", dateStatus: "reported",
            fiscalPeriod: report.fiscalPeriod ?? undefined, reportedAt: report.reportedAt ?? undefined,
            time: report.timingSource !== "history" ? report.timing ?? undefined : undefined });
        }
        else logFailure("time-series-resolve", "Loading earnings release history failed")(history.reason);
        if (events.status === "fulfilled") releases.push(...events.value?.earnings ?? []);
        else logFailure("time-series-resolve", "Loading earnings release events failed")(events.reason);
        if (events.status === "rejected" || history.status === "rejected") cache.earningsReleasesByInstrument.delete(key);
        return releases;
      })();
      cache.earningsReleasesByInstrument.set(key, pending);
      cache.revision += 1;
    }
    return pending;
  };
  // Total returns reinvest the cash a listing paid; each listing's history is read once per chart.
  const loadDistributions = (source: Extract<ChartSeriesSpec["source"], { kind: "security" }>) => {
    const key = instrumentKey(source);
    let pending = cache.distributionsByInstrument.get(key);
    if (!pending) {
      pending = (async (): Promise<CorporateActionsData | null> => {
        const read = sources.dataProvider?.getCorporateActions;
        if (!read) return null;
        try {
          return await read.call(sources.dataProvider, source.instrument.symbol, source.instrument.exchange, requestContext(source));
        } catch (error) {
          cache.distributionsByInstrument.delete(key);
          throw error;
        }
      })();
      cache.distributionsByInstrument.set(key, pending);
      cache.revision += 1;
    }
    return pending;
  };
  const loadQuoteMetadata = (source: Extract<ChartSeriesSpec["source"], { kind: "security" }>) => {
    const key = instrumentKey(source);
    let pending = cache.quoteMetadataByInstrument.get(key);
    // The pane showing this listing has usually just read its quote: its
    // currency and type answer without asking the server for the quote again.
    const held = resolveEntryData(getSharedMarketDataCoordinator()?.getQuoteEntry(source.instrument));
    const heldMetadata = held ? quoteMetadataFromQuote(held) : null;
    if (!pending && heldMetadata?.currency && heldMetadata.instrumentType
      && quoteMetadataMatchesTarget(heldMetadata, source.instrument.symbol, source.instrument.exchange)) {
      pending = Promise.resolve(heldMetadata);
      cache.quoteMetadataByInstrument.set(key, pending);
      cache.revision += 1;
    }
    if (!pending) {
      const provider = sources.dataProvider!;
      pending = Promise.resolve().then(() => provider.getQuoteMetadata
        ? provider.getQuoteMetadata(source.instrument.symbol, source.instrument.exchange ?? "", requestContext(source))
        : provider.getQuote(source.instrument.symbol, source.instrument.exchange ?? "", requestContext(source)).then(quoteMetadataFromQuote))
        .then((metadata) => metadata && quoteMetadataMatchesTarget(metadata, source.instrument.symbol, source.instrument.exchange) ? metadata : null)
        .then((metadata) => { if (!metadata) cache.quoteMetadataByInstrument.delete(key); return metadata; })
        .catch((error) => {
          logFailure("time-series-resolve", "Loading chart quote metadata failed")(error);
          cache.quoteMetadataByInstrument.delete(key);
          return null;
        });
      cache.quoteMetadataByInstrument.set(key, pending);
      cache.revision += 1;
    }
    return pending;
  };
  // True when a price-only chart painted with the placeholder list because the
  // real one had not answered yet. The placeholder must not narrow Auto's
  // choices: it is provider-shaped and omits 1m and 30m that other sources serve.
  let provisionalSupport = false;
  const notifiedSupportKeys = new Set<string>();
  const startResolutionSupport = (
    source: Extract<ChartSeriesSpec["source"], { kind: "security" }>,
  ): Promise<ChartResolutionSupport[]> => {
    const provider = sources.dataProvider!;
    const key = `${provider.id}|${instrumentKey(source)}`;
    let pending = cache.resolutionSupportByInstrument.get(key);
    if (!pending) {
      let result: ReturnType<NonNullable<DataProvider["getChartResolutionSupport"]>>;
      try {
        result = provider.getChartResolutionSupport!(
          source.instrument.symbol,
          source.instrument.exchange ?? "",
          requestContext(source),
        );
      } catch (error) {
        // A synchronous throw is a programming error, not a missing answer;
        // let the resolve fail the way it always has.
        pending = Promise.reject(error);
        cache.resolutionSupportByInstrument.set(key, pending);
        cache.rejectedResolutionSupport.add(key);
        cache.revision += 1;
        return pending;
      }
      if (Array.isArray(result)) {
        const settled = normalizeChartResolutionSupport(result);
        cache.settledResolutionSupport.set(key, settled);
        pending = Promise.resolve(settled);
      } else {
        // An unanswered source narrows nothing: empty support leaves the
        // preset in charge, the same as a source without the capability.
        pending = Promise.resolve(result)
          .then((value) => normalizeChartResolutionSupport(value))
          .catch(logFailure("time-series-resolve", "Could not load chart resolution support", [] as ChartResolutionSupport[]));
        const settledPending = pending;
        settledPending.then((settled) => {
          if (cache.resolutionSupportByInstrument.get(key) !== settledPending) return;
          cache.settledResolutionSupport.set(key, settled);
          cache.revision += 1;
        });
      }
      cache.resolutionSupportByInstrument.set(key, pending);
      cache.revision += 1;
    }
    return pending;
  };
  const loadResolutionSupport = (
    source: Extract<ChartSeriesSpec["source"], { kind: "security" }>,
    immediate: boolean,
  ): Promise<ChartResolutionSupport[]> => {
    const provider = sources.dataProvider!;
    if (!provider.getChartResolutionSupport) return Promise.resolve([]);
    const pending = startResolutionSupport(source);
    if (!immediate || options.awaitResolutionSupport) return pending;
    const key = `${provider.id}|${instrumentKey(source)}`;
    if (cache.rejectedResolutionSupport.has(key)) return pending;
    const settled = cache.settledResolutionSupport.get(key);
    if (settled) return Promise.resolve(settled);
    provisionalSupport = true;
    const notify = options.onResolutionSupportSettled;
    if (notify && !notifiedSupportKeys.has(key)) {
      notifiedSupportKeys.add(key);
      pending.then(() => notify());
    }
    return Promise.resolve(DEFAULT_CHART_RESOLUTION_SUPPORT);
  };
  const sourceWithResolvedExchange = async (
    source: Extract<ChartSeriesSpec["source"], { kind: "security" }>,
    financials: TickerFinancials | null,
  ) => {
    // A report's quotes arrive beside the histories: the venue one names waits for them.
    await sources.quoteOverridesReady;
    const quoteOverride = sources.quoteOverrides?.get(chartQuoteOverrideKeyForSource(source));
    return withQuoteExchange(
      source,
      latestQuote(financials?.quote, quoteOverride),
      financials?.quote,
      quoteOverride,
    );
  };

  const adaptiveBounds = spec.viewport.resolution === "auto"
    ? runtimeAutoBounds(options)
    : null;
  const requestBounds = runtimeRequestBounds(options) ?? adaptiveBounds;
  const activeMarketSources = [...new Map(spec.series.flatMap((entry) => (
    calculationSeriesIds.has(entry.id)
      && entry.source.kind === "security"
      && isMarketFieldId(entry.source.fieldId)
      ? [[instrumentKey(entry.source), entry.source] as const]
      : []
  ))).values()];
  const priceOnly = chartIsPriceOnly(spec, calculationSeriesIds);
  const resolutionSupportSources = await Promise.all(activeMarketSources.map(async (source) => (
    source.instrument.exchange?.trim()
      ? source
      : sourceWithResolvedExchange(source, await loadFinancials(source))
  )));
  const supportBySource = await Promise.all(resolutionSupportSources.map((source) => loadResolutionSupport(source, priceOnly)));
  const sharedSupport = activeMarketSources.length > 0 ? intersectChartResolutionSupport(supportBySource) : [];
  // A placeholder list is not what the source serves; only a real answer seeds the next open.
  if (!provisionalSupport) activeMarketSources.forEach((source, index) => {
    const served = supportBySource[index];
    if (served?.length) rememberSeedListingFacts(source.instrument, { resolutionSupport: served });
  });
  // Futures source bars start on the clock: bars built from them must not straddle a session's open.
  const openMinute = futuresOpenMinuteOf(activeMarketSources.map((source) => source.instrument));
  const initialResolution = requestResolution(
    spec,
    initialVisibleBounds,
    calculationSeriesIds,
    options,
    sharedSupport,
    provisionalSupport,
    openMinute,
  );
  const requestedSource = spec.viewport.resolution === "auto"
    ? null : chartBarSizeSource(spec.viewport.resolution, provisionalSupport ? [] : sharedSupport, openMinute);
  if (requestedSource !== null && initialResolution !== requestedSource) {
    warnings.push(
      `${spec.viewport.resolution.toUpperCase()} data is unavailable for this range. Auto resolution was used instead.`,
    );
  }
  // Bars of a size the source does not serve (4h, 2d) are built from the bars it does (1h, 1d).
  const builtBarSize = isCustomChartResolution(spec.viewport.resolution) && initialResolution === requestedSource
    ? spec.viewport.resolution : null;
  const requestVisibleBounds = requestBounds ?? initialVisibleBounds;
  // A view the user panned or zoomed to, as opposed to authored dates.
  const movedWindow = requestBounds !== null && !sameBounds(requestBounds, initialVisibleBounds);
  const hasExplicitWindow = explicitBounds(spec) !== null || movedWindow;
  const initialCalculationBounds = calculationBounds(spec, requestVisibleBounds, builtBarSize ?? initialResolution);

  // Only US stocks and funds trade before and after the regular session; asking elsewhere costs a request for nothing.
  const extendedHoursFor = (source: Extract<ChartSeriesSpec["source"], { kind: "security" }>, resolution: ManualChartResolution) => (
    spec.viewport.extendedHours === true && isMarketFieldId(source.fieldId) && isIntradayResolution(resolution)
      && tradesUsExtendedHours(source.instrument.exchange, source.instrument.instrument)
  );
  // A history starts after the visible window because its source keeps no more.
  let retainedHistoryOnly = false;
  const loadHistory = async (
    source: Extract<ChartSeriesSpec["source"], { kind: "security" }>,
    all = false,
  ) => {
    const notices = quietSeriesIds.size && !shownInstruments.has(instrumentKey(source)) ? [] as string[] : priorityWarnings;
    const support = await loadResolutionSupport(source, priceOnly);
    const dailyValuation = source.period === "daily" && source.fieldId.startsWith("valuation.");
    const sourceResolution = dailyValuation ? "1d" : initialResolution;
    const maxRange = getSupportMaxRange(support, sourceResolution);
    const ahead = movedWindow ? barsAhead(requestVisibleBounds, maxRange, referenceNow.getTime()) : 0;
    // Bars ahead that reach the present end wherever the clock is on this pass.
    // Such a window is named by its start and the present, so every pass shares
    // one acquisition and the stale-copy refresh below keeps it current. Named
    // by the clock, each live pass fetched and kept another copy of the history.
    const toPresent = ahead > 0 && requestVisibleBounds.end !== null
      && requestVisibleBounds.end + ahead >= referenceNow.getTime();
    const durationEnd = rangeDurationBounds(spec, initialCalculationBounds).end;
    const historyBounds = clampHistoryBoundsToSupport(
      ahead > 0 && initialCalculationBounds.end !== null
        ? { ...initialCalculationBounds, end: initialCalculationBounds.end + ahead } : initialCalculationBounds,
      maxRange,
      durationEnd === null ? null : durationEnd + ahead,
    );
    const requestedFallbackRange = all
      ? "ALL"
      : trailingRangeForStart(historyBounds.start, referenceNow);
    const fallbackRange = maxRange
      ? clampTimeRangeToMaxRange(requestedFallbackRange, maxRange)
      : requestedFallbackRange;
    const request: PriceHistoryRequest = {
      bounds: historyBounds,
      visibleBounds: requestVisibleBounds,
      explicitWindow: hasExplicitWindow,
      authoredWindow: hasExplicitWindow && !movedWindow,
      fallbackRange,
      resolution: sourceResolution,
      allowProviderDefaultFallback: !dailyValuation && spec.viewport.resolution === "auto",
      support,
      requiredWarmupPoints: maxStudyWarmupPoints(spec.studies),
      refresh: options.refreshHistory,
      ...(extendedHoursFor(source, initialResolution) ? { historySession: "extended" as const } : {}),
    };
    const key = [
      instrumentKey(source),
      request.resolution,
      ...(request.historySession ? [request.historySession] : []),
      request.fallbackRange,
      request.allowProviderDefaultFallback ? "auto" : "manual",
      isMarketFieldId(source.fieldId) ? source.period ?? "auto" : "auto",
      ...(request.explicitWindow
        ? toPresent
          ? [initialCalculationBounds.start ?? "open", "present"]
          : [request.bounds.start ?? "open", request.bounds.end ?? "open"]
        : []),
      // A moved view can chart retained bars that the same authored dates cannot.
      ...(request.explicitWindow && !request.authoredWindow && !request.allowProviderDefaultFallback ? ["moved"] : []),
    ].join("|");
    request.historyRequestKey = key;
    const expiresAt = cache.priceHistoryExpiryByRequest.get(key);
    if (expiresAt !== undefined && expiresAt <= Date.now()) {
      cache.priceHistoryByRequest.delete(key);
      cache.priceHistoryExpiryByRequest.delete(key);
    }
    let pending = cache.priceHistoryByRequest.get(key);
    const reused = pending !== undefined;
    const acquire = () => {
      const next = loadPriceHistory(sources.dataProvider!, source, request);
      cache.priceHistoryByRequest.set(key, next);
      cache.revision += 1;
      // Retention expiry is independent of the current session/bar boundary.
      void next.then((value) => {
        if (cache.priceHistoryByRequest.get(key) !== next) return;
        if (value.expiresAt !== undefined) cache.priceHistoryExpiryByRequest.set(key, value.expiresAt);
        else cache.priceHistoryExpiryByRequest.delete(key);
      }, (error: unknown) => {
        if (cache.priceHistoryByRequest.get(key) !== next) return;
        if (error instanceof PriceHistoryAcquisitionError) cache.priceHistoryExpiryByRequest.set(key, error.retryAt);
        else if ((cache.priceHistoryRefreshAfter.get(key) ?? 0) > Date.now()) {
          cache.priceHistoryExpiryByRequest.set(key, cache.priceHistoryRefreshAfter.get(key)!);
        } else cache.priceHistoryByRequest.delete(key);
      });
      return next;
    };
    pending ??= acquire();
    let loaded: LoadedPriceHistory;
    try {
      loaded = await pending;
    } catch (error) {
      // Another series' refetch failed and put the saved copy back below.
      const restored = cache.priceHistoryByRequest.get(key);
      if (!restored || restored === pending) throw error;
      pending = restored;
      loaded = await pending;
    }
    const now = () => referenceNow.getTime() + Math.max(0, Date.now() - resolutionStartedAt);
    const currentWindow = () => !request.explicitWindow
      || (request.bounds.end !== null && now() - (request.bounds.end + 1) < 60 * 60_000);
    // A copy with a session record is judged here; any other says so itself,
    // when the router answered it from a saved copy short of the latest session.
    const staleCurrent = (value: LoadedPriceHistory) => currentWindow() && (value.savedCopyBehind === true
      || (!!value.session && isPriceHistoryStaleForCurrentWindow(value.points, now(), {
        symbol: source.instrument.symbol, exchange: source.instrument.exchange, session: value.session,
        ...(value.resolution ? { intervalMs: CHART_RESOLUTION_STEP_MS[value.resolution] } : {}),
      })));
    // A copy behind the current session is fetched again at most every 30 s.
    // Until a fetch answers a current one, the saved copy is drawn with a
    // notice, as every other history path does, rather than an error.
    let behind = false;
    if (staleCurrent(loaded)) {
      const saved = pending;
      const savedValue = loaded;
      const latest = cache.priceHistoryByRequest.get(key);
      let refresh: Promise<LoadedPriceHistory> | undefined;
      if (reused && (cache.priceHistoryRefreshAfter.get(key) ?? 0) <= Date.now()) {
        // Claim the refresh before awaiting it so price/volume/studies share one attempt.
        cache.priceHistoryRefreshAfter.set(key, Date.now() + 30_000);
        refresh = latest && latest !== pending ? latest : acquire();
      } else if (latest && latest !== pending) {
        refresh = latest;
      }
      if (refresh) {
        const attempt = refresh;
        loaded = await attempt.catch(() => {
          // A failed refetch leaves the saved copy in place until the next one is due.
          if (cache.priceHistoryByRequest.get(key) === attempt) {
            cache.priceHistoryByRequest.set(key, saved);
            if (savedValue.expiresAt !== undefined) cache.priceHistoryExpiryByRequest.set(key, savedValue.expiresAt);
            else cache.priceHistoryExpiryByRequest.delete(key);
          }
          return savedValue;
        });
      }
      behind = staleCurrent(loaded);
      if (behind) {
        const previousDeadline = cache.priceHistoryRefreshAfter.get(key) ?? 0;
        cache.priceHistoryRefreshAfter.set(key, previousDeadline > Date.now() ? previousDeadline : Date.now() + 30_000);
        const notice = behindHistoryNotice(source, loaded.points, now());
        if (notice) notices.push(notice);
      }
    }
    if (!behind) cache.priceHistoryRefreshAfter.delete(key);
    const history = loaded.points;
    const coverageNotice = historyCoverageNotice(loaded.coverageStart, request.visibleBounds.start);
    if (coverageNotice) notices.push(coverageNotice);
    // A listing that no longer trades is named so beside its bars, which end on its last session.
    if (loaded.delisting) {
      const symbol = parsePublicTickerKey(source.instrument.symbol).symbol;
      const label = delistingLabel(loaded.delisting);
      const notice = `${symbol}: ${label}`;
      notices.push(notice);
      if (!delistings.has(notice)) delistings.set(notice, { symbol, label, notice });
    }
    // Read per request: one recovered window answers every visible window that shares its acquisition.
    if (loaded.recovery && request.visibleBounds.start !== null && request.visibleBounds.start < loaded.recovery.start) {
      notices.push(historyRetentionNotice(loaded.recovery.retention, builtBarSize ?? loaded.resolution ?? request.resolution,
        listingTimeZone(source.instrument.symbol, source.instrument.exchange)));
      retainedHistoryOnly = true;
    }
    // Only proven equal cadences can share an accumulated observation window.
    // An opaque default result stays attached to its original acquisition.
    const accumulationKey = loaded.resolution === null ? null
      : `${instrumentKey(source)}|${loaded.resolution}|${loaded.extendedHours ? "extended|" : ""}${priceHistoryAcquisitionIdentity(loaded)}`;
    const previous = accumulationKey ? cache.accumulatedPriceHistory.get(accumulationKey) : undefined;
    const previousHistory = previous?.points ?? [];
    if (
      request.explicitWindow
      && !historyIntersectsBounds(history, request.visibleBounds)
      && !historyIntersectsBounds(previousHistory, request.visibleBounds)
    ) {
      throw new Error(
        `Price history for the requested window is unavailable for ${instrumentLabel(source)}.`,
      );
    }
    // Live passes resolve the same load again; merging it again changes nothing.
    const unchanged = previous !== undefined && accumulationKey !== null
      && cache.accumulatedFrom.get(accumulationKey) === loaded;
    let combined: LoadedPriceHistory;
    if (unchanged) {
      combined = previous;
    } else {
      const accumulated = loaded.resolution === null ? history : mergePriceHistoryWindows(
        previousHistory, history, loaded.resolution,
      );
      const tail = priceHistoryTailAcquisition(previous, loaded);
      const historyStart = loaded.historyStart ?? previous?.historyStart;
      combined = { ...loaded, session: tail.session, sourceKey: tail.sourceKey, points: accumulated,
        ...(historyStart !== undefined ? { historyStart } : {}) };
      if (accumulationKey) {
        cache.accumulatedPriceHistory.set(accumulationKey, combined);
        cache.accumulatedFrom.set(accumulationKey, loaded);
        cache.revision += 1;
      }
    }
    const accumulated = combined.points;
    // A source that answered a panned view short, and then had nothing older, starts there.
    if (combined.historyStart !== undefined && !loaded.recovery && !combined.coverageStart && request.visibleBounds.start !== null
      && request.visibleBounds.start < combined.historyStart && combined.resolution) {
      notices.push(historyStartNotice(combined.historyStart, builtBarSize ?? combined.resolution,
        listingTimeZone(source.instrument.symbol, source.instrument.exchange), referenceNow.getTime()));
    }
    if (accumulationKey && loaded.resolution && isIntradayResolution(loaded.resolution)
      && isMarketFieldId(source.fieldId) && currentWindow()) {
      liveTails.set(key, { source, resolution: loaded.resolution, accumulationKey,
        ...(request.historySession && loaded.extendedHours ? { historySession: request.historySession } : {}) });
    }
    return { ...combined, requestKey: key, accumulationKey,
      ...(loaded.recovery ? { recovery: { ...loaded.recovery,
        requiredWarmupPoints: request.requiredWarmupPoints,
        usableWarmupPoints: retainedWarmup(accumulated, request.visibleBounds.start),
      } } : {}),
    };
  };

  // What a future's price counts, asked once per symbol beside its history.
  // Index and Treasury futures read in points or 32nds, which their unit already says.
  const loadPriceUnit = (
    source: Extract<ChartSeriesSpec["source"], { kind: "security" }>,
    instrumentType: string | undefined,
  ): Promise<string | null> => {
    const { symbol, exchange } = source.instrument;
    if (!sources.loadFuturesPriceUnit || getTimeSeriesField(source.fieldId)?.unitGroup !== "price" || !isMarketFieldId(source.fieldId)
      || (classifyInstrumentType(instrumentType) !== "future" && kindFromListingSyntax(symbol, exchange) !== "future")
      || futuresListingPriceBasis(symbol, exchange)) return Promise.resolve(null);
    const key = symbol.trim().toUpperCase();
    let pending = cache.futuresPriceUnits.get(key);
    if (!pending) {
      pending = sources.loadFuturesPriceUnit(key).catch(logFailure("time-series-resolve", "Could not load futures price unit", null)).then((unit) => {
        // Terms that did not say are asked again on a later pass, when the source allows.
        if (unit === null) cache.futuresPriceUnits.delete(key);
        else cache.revision += 1;
        return unit;
      });
      cache.futuresPriceUnits.set(key, pending);
    }
    return pending;
  };

  const loadEconomicSeries = (request: FredSeriesRequest) => {
    const key = `${request.seriesId.trim().toUpperCase()}|${request.startDate}|${request.sortOrder}`;
    let pending = cache.fredSeriesByRequest.get(key);
    if (!pending) {
      pending = sources.loadFredSeries(request);
      cache.fredSeriesByRequest.set(key, pending);
      cache.revision += 1;
    }
    return pending;
  };

  // The previous close each listing's quote measures its move from, and when it was quoted.
  const quoteReferences = new Map<string, { close: number; time: number }>();
  // Series whose history came with the pre-market and after-hours bars asked for.
  const extendedHistories = new Set<string>();
  const realizedVolInputs = new Set(spec.studies.filter((study) => study.kind === "realized-vol" && study.visible !== false)
    .flatMap((study) => study.inputSeriesIds));
  const historicalPriceSeries = new Map<string, ResolvedSeries>();
  const nativeComparisonSeries = new Map<string, ResolvedSeries>();
  // Coalesce forming-period daily loads across series within one pass, while bounding
  // retries for incomplete results under the per-day cache key.
  const passFormingPeriodDaily = new Map<string, Promise<PricePoint[]>>();
  const loadFormingPeriodDaily = (
    source: Extract<ChartSeriesSpec["source"], { kind: "security" }>,
    resolution: "1wk" | "1mo",
    periodStart: string,
    quoteDay: string,
    venue: string | undefined,
    quoteHasVolume: boolean,
    nowMs: number,
  ): Promise<PricePoint[]> => {
    const dailyKey = `${instrumentKey(source)}|${resolution}|${periodStart}|${quoteDay}`;
    const passKey = `${dailyKey}|${quoteHasVolume ? 1 : 0}`;
    const inPass = passFormingPeriodDaily.get(passKey);
    if (inPass) return inPass;
    const listing = { symbol: source.instrument.symbol, exchange: venue };
    const coversPrior = (points: readonly PricePoint[]) =>
      hasFormingPeriodDailyCoverage(points, periodStart, quoteDay, listing, { quoteHasVolume: true });
    const coversFull = (points: readonly PricePoint[]) =>
      hasFormingPeriodDailyCoverage(points, periodStart, quoteDay, listing, { quoteHasVolume: false });
    const covers = quoteHasVolume ? coversPrior : coversFull;
    // Key retry state by what a fetch actually covered so a caller whose live quote supplies
    // quoteDay volume never erases backoff or attempt counts for callers that need the daily row.
    const priorRetryKey = `${dailyKey}|prior`;
    const fullRetryKey = `${dailyKey}|full`;
    const retryKey = quoteHasVolume ? priorRetryKey : fullRetryKey;
    const recordMiss = (key: string) => {
      const currentRetry = cache.formingPeriodDailyRetryByKey.get(key);
      const attempts = (currentRetry?.attempts ?? 0) + 1;
      const delayMs = Math.min(FORMING_DAILY_RETRY_MAX_MS, FORMING_DAILY_RETRY_BASE_MS * (2 ** (attempts - 1)));
      cache.formingPeriodDailyRetryByKey.set(key, {
        attempts,
        retryAfter: Math.max(currentRetry?.retryAfter ?? 0, nowMs + delayMs),
      });
    };
    const clearCoveredRetries = (points: readonly PricePoint[]) => {
      if (coversPrior(points)) cache.formingPeriodDailyRetryByKey.delete(priorRetryKey);
      if (coversFull(points)) cache.formingPeriodDailyRetryByKey.delete(fullRetryKey);
    };
    const isRetryBlocked = (): boolean => {
      const retry = cache.formingPeriodDailyRetryByKey.get(retryKey);
      return !!retry && (retry.attempts >= FORMING_DAILY_MAX_ATTEMPTS || nowMs < retry.retryAfter);
    };
    const pending = (async (): Promise<PricePoint[]> => {
      let joinedFreshFetch = false;
      while (true) {
        const cached = cache.formingPeriodDailyByKey.get(dailyKey);
        if (cached) {
          const wasPending = !cached.settled;
          const cachedPoints = await cached.promise;
          clearCoveredRetries(cachedPoints);
          if (covers(cachedPoints)) {
            return cachedPoints;
          }
          const latest = cache.formingPeriodDailyByKey.get(dailyKey);
          if (latest && latest !== cached) {
            // Another waiter already replaced the stale cache entry with a fresh fetch; join it.
            joinedFreshFetch = true;
            continue;
          }
          const satisfiedByInFlight = (wasPending || joinedFreshFetch) && (quoteHasVolume || cached.triedRanged);
          if (satisfiedByInFlight || isRetryBlocked()) {
            return cachedPoints;
          }
          if (latest === cached) {
            cache.formingPeriodDailyByKey.delete(dailyKey);
          }
        } else if (isRetryBlocked()) {
          return [];
        }

        const target = publicListingTarget(source.instrument.symbol, source.instrument.exchange);
        const context = requestContext(source);
        const entry: FormingPeriodDailyEntry = {
          settled: false,
          triedRanged: false,
          promise: Promise.resolve([]),
        };
        entry.promise = (async (): Promise<PricePoint[]> => {
          try {
            const detail = await fetchHistoryResult(
              sources.dataProvider!,
              target.symbol,
              target.exchange ?? "",
              {
                kind: "detail",
                start: new Date(`${periodStart}T00:00:00Z`),
                end: new Date(`${quoteDay}T23:59:59.999Z`),
                interval: "1d",
              },
              context,
            ).catch(() => null);
            const detailPoints = detail?.points ?? [];
            let dailyPoints = detailPoints;
            if (!covers(detailPoints)) {
              entry.triedRanged = true;
              const ranged = await fetchHistoryResult(
                sources.dataProvider!,
                target.symbol,
                target.exchange ?? "",
                { kind: "resolution", range: resolution === "1wk" ? "1W" : "1M", resolution: "1d" },
                context,
              ).catch(() => null);
              dailyPoints = [...(ranged?.points ?? []), ...detailPoints];
            }
            const hasPrior = coversPrior(dailyPoints);
            const hasFull = coversFull(dailyPoints);
            if (hasPrior) cache.formingPeriodDailyRetryByKey.delete(priorRetryKey);
            if (hasFull) cache.formingPeriodDailyRetryByKey.delete(fullRetryKey);
            if (cache.formingPeriodDailyByKey.get(dailyKey) === entry) {
              if (!hasPrior) recordMiss(priorRetryKey);
              if (entry.triedRanged && !hasFull) recordMiss(fullRetryKey);
            }
            return dailyPoints;
          } finally {
            entry.settled = true;
          }
        })();
        cache.formingPeriodDailyByKey.set(dailyKey, entry);
        return await entry.promise;
      }
    })();
    passFormingPeriodDaily.set(passKey, pending);
    return pending;
  };
  const loaded = await Promise.all(spec.series.map(async (seriesSpec, index) => {
    if (!calculationSeriesIds.has(seriesSpec.id)) return null;
    const { warnings, errors, priorityWarnings, coverageNotices } = quietSeriesIds.has(seriesSpec.id)
      ? { warnings: [] as string[], errors: [] as string[], priorityWarnings: [] as string[], coverageNotices: [] as string[] } : messages;
    // The listing's own facts (its quote), read beside its history: a series whose history fails keeps the unit they give.
    let listingFacts: Promise<TickerFinancials | null> | null = null;
    try {
      if (seriesSpec.source.kind === "capability") {
        if (!sources.resolveCapabilitySeries) {
          throw new Error(uncoveredCapabilityMessage(seriesSpec.source.capabilityId, seriesSpec.source.seriesId));
        }
        const capabilityBounds = capabilityRequestBounds(requestVisibleBounds, initialVisibleBounds, movedWindow);
        const dateWindow = capabilityBounds.start !== null && capabilityBounds.end !== null
          ? { start: new Date(capabilityBounds.start).toISOString(), end: new Date(capabilityBounds.end).toISOString() }
          : spec.viewport.dateWindow && { start: spec.viewport.dateWindow.start, end: spec.viewport.dateWindow.end };
        // What a plugin can answer for: bars sources serve, so a size the chart builds (4h) goes as the bars it
        // builds it from (1h) and the size itself, and the session whose bars the chart draws. A loaded series
        // is asked the same (`SeriesLoadRequest`). Currency and total return are the chart's securities' own.
        const capabilityViewport: ChartSpec["viewport"] = {
          range: spec.viewport.range,
          resolution: isCustomChartResolution(spec.viewport.resolution) ? initialResolution : spec.viewport.resolution,
          ...(dateWindow ? { dateWindow } : {}),
          ...(spec.viewport.maxPoints !== undefined ? { maxPoints: spec.viewport.maxPoints } : {}),
          ...(spec.viewport.extendedHours === true ? { extendedHours: true } : {}),
        };
        const barSize = builtBarSize ?? undefined;
        const key = chartSeriesSourceKey(seriesSpec.source, capabilityViewport, barSize);
        let pending = cache.capabilitySeriesByRequest.get(key);
        if (!pending) {
          pending = sources.resolveCapabilitySeries(seriesSpec.source, capabilityViewport, seriesSpec, barSize);
          cache.capabilitySeriesByRequest.set(key, pending);
          cache.revision += 1;
        }
        return asSavedCopy(baseCapabilitySeries(seriesSpec, await pending, index));
      }
      if (seriesSpec.source.kind === "economic") {
        const request: FredSeriesRequest = {
          seriesId: seriesSpec.source.seriesId,
          startDate: initialCalculationBounds.start === null
            ? "1900-01-01"
            : dateOnly(new Date(initialCalculationBounds.start)),
          sortOrder: "asc",
        };
        const fred = await loadEconomicSeries(request);
        const result = baseEconomicSeries(seriesSpec, fred, index);
        const coverageNotice = fredCreditCoverageNotice(seriesSpec.source.seriesId, fred.data.info,
          requestVisibleBounds.start, fred.data.observations);
        if (result && coverageNotice) {
          priorityWarnings.push(`${result.label}: ${coverageNotice}`);
          coverageNotices.push(`${result.label}: ${coverageNotice}`);
        }
        // A saved copy that answered for a failed refresh is dated in the footer, as every pane's is.
        if (result && fred.source === "stale-fallback") return asSavedCopy({ ...result, savedAt: fred.fetchedAt });
        const freshnessWarning = staleFredWarning(fred);
        if (result && freshnessWarning) priorityWarnings.push(`${result.label}: ${freshnessWarning}`);
        return result;
      }

      const source = seriesSpec.source;
      const marketField = isMarketFieldId(source.fieldId);
      const dailyValuation = source.period === "daily" && source.fieldId.startsWith("valuation.");
      const quoteDerivedValuation = valuationSeriesUsesLiveQuote(source.fieldId);
      const historyPricedValuation = valuationSeriesUsesPriceHistory(source.fieldId, source.period);
      // Forward P/E only prices a history when the bundle carries estimates;
      // otherwise the provider's single figure stands and history is not required.
      const forwardPE = getTimeSeriesField(source.fieldId)?.id === "valuation.forwardPE";
      const needsHistory = marketField || (historyPricedValuation && !forwardPE);
      const needsFinancials = !isPriceOnlyMarketFieldId(source.fieldId)
        || !source.instrument.exchange?.trim();
      const financialsPromise = needsFinancials ? loadFinancials(source) : Promise.resolve(null);
      listingFacts = financialsPromise;
      // A continuous future (HO=F) is known by its symbol: its terms load beside its
      // history and are read below. A failed read already answers null.
      loadPriceUnit(source, undefined).catch(logFailure("time-series-resolve", "Starting a futures price unit read failed"));
      let resolvedSource = source;
      let financials: TickerFinancials | null;
      let history: LoadedPriceHistory | null;
      if (needsHistory && !source.instrument.exchange?.trim()) {
        financials = await financialsPromise;
        resolvedSource = await sourceWithResolvedExchange(source, financials);
        history = await loadHistory(resolvedSource, historyPricedValuation);
      } else {
        [financials, history] = await Promise.all([
          financialsPromise,
          needsHistory ? loadHistory(source, historyPricedValuation) : Promise.resolve(null),
        ]);
        resolvedSource = await sourceWithResolvedExchange(source, financials);
      }
      if (history?.extendedHours) extendedHistories.add(seriesSpec.id);
      else if (history && marketField && seriesSpec.visible !== false && extendedHoursFor(resolvedSource, initialResolution)) {
        warnings.push(`${instrumentLabel(resolvedSource)}: pre-market and after-hours bars are unavailable; the chart shows the regular session.`);
      }
      if (forwardPE && financials?.epsEstimates && !history) {
        history = await loadHistory(resolvedSource, true).catch((error: unknown) => {
          warnings.push(`${seriesMessageName(seriesSpec)}: ${errorMessage(error)}`);
          return null;
        });
      }
      // A provider's forward P/E snapshot keeps its own timestamp; only a series
      // that prices today's consensus itself follows the live quote.
      const followsLiveQuote = marketField
        || (quoteDerivedValuation && (!forwardPE || !!financials?.epsEstimates));
      if (followsLiveQuote) await sources.quoteOverridesReady;
      const quoteOverride = followsLiveQuote
        ? sources.quoteOverrides?.get(chartQuoteOverrideKeyForSource(source))
        : undefined;
      // Display style does not change the sampling interval: line and candle
      // charts must merge a live quote into the same active price bar.
      const liveBarResolution = history?.resolution;
      // The viewport's initial reference stays fixed while a source request
      // runs. Validate a newly arrived quote against the elapsed clock.
      const observationNow = referenceNow.getTime() + Math.max(0, Date.now() - resolutionStartedAt);
      let merged = financials ?? (history ? emptyFinancials() : null);
      if (merged && quoteOverride) merged = { ...merged, quote: latestQuote(merged.quote, quoteOverride) };
      if (!merged) throw new Error(`No financial data is available for ${instrumentLabel(source)}.`);
      if (dailyValuation && source.fieldId !== "valuation.forwardPE" && source.fieldId !== "valuation.realizedNtmPE"
        && merged.earningsReleases === undefined) {
        merged = { ...merged, earningsReleases: await loadEarningsReleases(resolvedSource) };
      }
      // Historical labels can retain listing facts after the live price is
      // unavailable. Reuse existing facts before requesting a price-free snapshot.
      const existingMetadata = merged.quoteMetadata && quoteMetadataMatchesTarget(merged.quoteMetadata, resolvedSource.instrument.symbol, resolvedSource.instrument.exchange)
        ? merged.quoteMetadata : undefined;
      const needsMetadata = marketField && (
        !(merged.quote?.currency || existingMetadata?.currency)
        || !(merged.quote?.instrumentType || existingMetadata?.instrumentType)
      );
      const quoteMetadata = mergeQuoteMetadata(existingMetadata, needsMetadata ? await loadQuoteMetadata(resolvedSource) : null);
      if (quoteMetadata || merged.quoteMetadata) merged = { ...merged, quoteMetadata };
      const contractUnit = await loadPriceUnit(resolvedSource, merged.quote?.instrumentType || quoteMetadata?.instrumentType);
      if (marketField) {
        // Same precedence as baseSecuritySeries: the quote's own facts first.
        const listingFacts = mergeQuoteMetadata(merged.quote ? quoteMetadataFromQuote(merged.quote) : undefined, quoteMetadata);
        rememberSeedListingFacts(source.instrument, { quoteMetadata: listingFacts ?? null });
        if (contractUnit) rememberSeedListingFacts(source.instrument, { contractUnit });
      }
      if (history) {
        // Classification must be available before combining observations. A
        // quote cannot establish the price basis of independent bond history.
        // Comparison endpoints also retain source history: a streamed quote
        // could otherwise update only one leg within a shared weekly bar.
        const comparisonHistory = liveBarResolution === "1d" && comparedSeriesIds.has(seriesSpec.id)
          ? reconcileUsDailyClose(history.points, merged.quote, { now: observationNow,
            venue: resolvedSource.instrument.exchange, assetCategory: quoteMetadata?.instrumentType })
          : history.points;
        let basePoints = comparisonHistory;
        let volumeCoverage: CalendarPeriodVolumeCoverage | undefined;
        // For weekly/monthly charts mid-period, fetch the forming period's daily bars so
        // volume equals the verified sum of every session rather than one day's or a subtotal.
        if (
          (liveBarResolution === "1wk" || liveBarResolution === "1mo")
          && marketField
          && !comparedSeriesIds.has(seriesSpec.id)
          && merged.quote
          && sources.dataProvider
        ) {
          const observation = liveQuoteObservation(
            merged.quote,
            observationNow,
            resolvedSource.instrument.instrument?.secType,
            "regular",
          );
          if (observation) {
            const venue = resolvedSource.instrument.exchange || merged.quote.listingExchangeName || merged.quote.exchangeName;
            const observationDay = calendarBarStart(observation.time, "1d", venue, false);
            const declaredDay = quoteTradingDay(merged.quote);
            const quoteDay = !declaredDay || declaredDay === observationDay ? (declaredDay ?? observationDay) : null;
            const latestBar = comparisonHistory.at(-1);
            const unitMismatch = !!latestBar && hasLikelyQuoteUnitMismatch(
              { currency: merged.quote.currency, price: latestBar.close },
              { currency: merged.quote.currency, price: observation.price },
            );
            if (quoteDay && !unitMismatch && isChartCalendarTradingDay(venue, quoteDay, resolvedSource.instrument.symbol)) {
              const periodStart = calendarBarStart(Date.parse(`${quoteDay}T00:00:00Z`), liveBarResolution, venue);
              const latestPeriod = latestBar ? calendarBarStart(getPricePointTimestamp(latestBar), liveBarResolution, venue) : null;
              if (!startsCalendarPeriod(quoteDay, liveBarResolution, venue, resolvedSource.instrument.symbol) && (!latestPeriod || latestPeriod <= periodStart)) {
                const dailyPoints = await loadFormingPeriodDaily(
                  resolvedSource,
                  liveBarResolution,
                  periodStart,
                  quoteDay,
                  venue,
                  hasQuoteSessionVolume(merged.quote),
                  observationNow,
                );
                const built = withFormingCalendarPeriodBar(comparisonHistory, dailyPoints, merged.quote, liveBarResolution, {
                  symbol: resolvedSource.instrument.symbol,
                  exchange: venue,
                  now: observationNow,
                  assetCategory: resolvedSource.instrument.instrument?.secType,
                });
                basePoints = built.points;
                volumeCoverage = built.volumeCoverage;
              }
            }
          }
        }
        merged = { ...mergeHistory(merged, basePoints, undefined, observationNow,
          liveBarResolution ?? undefined, resolvedSource.instrument.exchange,
          liveBarResolution != null && !comparedSeriesIds.has(seriesSpec.id), resolvedSource.instrument.instrument?.secType,
          { bars: marketField && history.accumulationKey ? cache.liveBarsFor(history.accumulationKey) : undefined,
            since: sources.liveSince, session: history.session, volumeCoverage, extendedHours: history.extendedHours === true,
            bellPair: marketField ? chartBellPairOf(quoteOverride) : undefined }),
          priceHistoryResolution: history.resolution, priceHistoryRequestKey: history.requestKey,
          priceHistorySession: history.session, priceHistorySourceKey: history.sourceKey };
      }
      // Built after the live quote joins the source bars, so the forming bar holds it too.
      // Captures keep the source bars, which their resolution names.
      const sourceBars = merged;
      const builtBars = builtBarSize && marketField && history?.resolution === initialResolution ? builtBarSize : null;
      if (builtBars) {
        merged = { ...merged, priceHistory: aggregatePriceBars(merged.priceHistory, builtBars, {
          symbol: resolvedSource.instrument.symbol, exchange: resolvedSource.instrument.exchange,
          extendedHours: history?.extendedHours === true, resolution: initialResolution,
        }) };
      }
      if ((source.fieldId === "fundamental.eps" || source.fieldId === "valuation.trailingPE")
        && [...merged.annualStatements, ...merged.quarterlyStatements].some((row) => row.epsBasis)) {
        warnings.push(SEC_EPS_BASIS_NOTICE);
      }
      const resolvedSpec = resolvedSource === source ? seriesSpec : { ...seriesSpec, source: resolvedSource };
      // Keep provider history separate from quote-extended display bars. A live
      // mark is not a daily closing observation, including on snapshot replay.
      const historical = history ? { ...merged, priceHistory: history.points } : merged;
      sources.onSecurityData?.(resolvedSpec, dailyValuation || history?.session || comparedSeriesIds.has(seriesSpec.id)
        || realizedVolInputs.has(seriesSpec.id) ? historical : sourceBars, history !== null);
      const forwardEps = (forwardPE || source.fieldId === "valuation.realizedNtmPE") ? merged.epsEstimates : undefined;
      const estimateCurrency = forwardEps?.currency ?? merged.financialCurrency;
      const valuationDates = !historyPricedValuation || !sources.loadFxCloses ? [] : forwardEps ? [
        ...forwardEps.reported.map((row) => ({ date: row.date, currency: estimateCurrency })),
        ...forwardEps.snapshots.map((row) => ({ date: row.observedOn, currency: estimateCurrency })),
        { date: dateOnly(referenceNow), currency: estimateCurrency },
      ] : [...merged.annualStatements, ...merged.quarterlyStatements];
      const valuationBasis = valuationDates.filter((row) => /^\d{4}-\d{2}-\d{2}/.test(row.date));
      const fxCodes = valuationBasis.length ? createValuationCurrencyContext(merged).fxCurrencies(valuationBasis) : [];
      const currencies = sources.loadFxCloses && fxCodes.length ? createValuationCurrencyContext(merged, await valuationFxHistories(
        fxCodes, valuationBasis.map((row) => row.date.slice(0, 10)).sort()[0]!, sources.loadFxCloses,
      )) : undefined;
      if (currencies) {
        const note = currencies.conversionNote(valuationBasis, (row) => row.date.slice(0, 10));
        if (note) warnings.push(`${instrumentLabel(resolvedSource)}: ${forwardEps ? note.replace("Period-end FX", "Dated FX") : note}`);
      }
      const returnHistory = comparedSeriesIds.has(seriesSpec.id) && history?.resolution === "1d"
        ? rollAdjustedHistory(merged.priceHistory, resolvedSource.instrument.symbol) : null;
      const base = baseSecuritySeries(
        resolvedSpec,
        dailyValuation ? historical : returnHistory?.note ? { ...merged, priceHistory: returnHistory.points } : merged,
        index,
        history?.resolution,
        quoteMetadata,
        contractUnit,
        { extendedHours: history?.extendedHours === true, currencies, barSize: builtBars ?? undefined },
      );
      if (!base) throw new Error(`Unknown field ${source.fieldId}.`);
      if (returnHistory?.note) base.returnRollNote = returnHistory.note;
      let result = builtBars ? withBuiltBarSize(base, builtBars) : base;
      if (comparedSeriesIds.has(seriesSpec.id)) nativeComparisonSeries.set(seriesSpec.id, result);
      if (totalReturnFieldId(source.fieldId) && (spec.viewport.totalReturn === true || spec.viewport.currency)) {
        const applyReturns = async (series: ResolvedSeries, cadence?: ManualChartResolution, now = +referenceNow) => {
          const priceCurrency = merged.quote?.currency || quoteMetadata?.currency;
          if (spec.viewport.totalReturn === true) {
            const { symbol, exchange } = resolvedSource.instrument;
            const unavailable = cadence === "1d" ? closedPartialComparisonDays(series, cadence, symbol, now, exchange) : undefined;
            const outcome = await totalReturnSeries(series, () => loadDistributions(resolvedSource), priceCurrency, referenceNow, unavailable);
            series = outcome.series;
            if (outcome.notice) warnings.push(`${instrumentLabel(resolvedSource)}: ${outcome.notice}`);
          }
          // Convert at the day's FX close after reinvesting in the listing's currency.
          if (spec.viewport.currency) {
            const converted = await currencySeries(series, {
              target: spec.viewport.currency, priceCurrency,
              loadCloses: sources.loadFxCloses, dayOf: (point) => observationDate(point.date.getTime(), series),
            });
            series = converted.series;
            if (converted.notice) warnings.push(`${instrumentLabel(resolvedSource)}: ${converted.notice}`);
          }
          return series;
        };
        if (comparedSeriesIds.has(seriesSpec.id) && spec.viewport.totalReturn === true) {
          comparisonReturnTransforms.set(seriesSpec.id, applyReturns);
        } else result = await applyReturns(result);
      }
      if (marketField && history?.historyStart !== undefined && Number.isFinite(history.historyStart)) {
        result.historyStart = new Date(history.historyStart);
      }
      const reference = merged.quote;
      // A rolled generic's previous session can be another contract; its bars carry the roll.
      if (marketField && reference && hasValidQuoteObservationTime(reference) && reference.previousClose !== undefined
        && Number.isFinite(reference.previousClose) && reference.previousClose > 0
        && !futuresGenericListing(resolvedSource.instrument.symbol, resolvedSource.instrument.exchange)) {
        quoteReferences.set(seriesSpec.id, { close: reference.previousClose, time: reference.lastUpdated });
      }
      if (realizedVolInputs.has(seriesSpec.id)) {
        const historicalResult = baseSecuritySeries(resolvedSpec, historical, index, history?.resolution, quoteMetadata, contractUnit);
        if (historicalResult) historicalPriceSeries.set(seriesSpec.id, historicalResult);
      }
      const reportedForwardPE = merged.fundamentals?.forwardPE;
      if (source.fieldId === "valuation.forwardPE" && merged.epsEstimates && !dailyValuation) {
        warnings.push(FORWARD_PE_BASIS_NOTICE);
      } else if (source.fieldId === "valuation.forwardPE" && reportedForwardPE != null
        && Number.isFinite(reportedForwardPE) && reportedForwardPE <= 0) {
        result.warning = [result.warning, "Reported forward P/E is non-positive and is not meaningful for valuation."].filter(Boolean).join(" ");
      }
      if (source.fieldId === "valuation.realizedNtmPE" && merged.epsEstimates) {
        warnings.push(REALIZED_NTM_PE_BASIS_NOTICE);
      }
      if (!dailyValuation && isFundamentalFieldId(source.fieldId) && fundamentalSeriesUsesAvailabilityFallback(merged, source)) {
        result.warning = [result.warning, "Publication dates are unavailable for some observations; period-end dates are used as a fallback."].filter(Boolean).join(" ");
      }
      const savedAt = savedCopyAt(history);
      return savedAt == null ? result : asSavedCopy({ ...result, savedAt });
    } catch (error) {
      const message = errorMessage(error);
      errors.push(`${seriesMessageName(seriesSpec)}: ${message}`);
      if (error instanceof NoPriceHistoryError) onNoPriceHistory?.();
      const facts = await listingFacts?.catch(() => {
        // Intentional ignore: the series already failed; without its quote it keeps the unit its symbol gives.
        return null;
      });
      // A future's unit is its terms' (USD / troy oz), which load beside its history and never reject.
      const contractUnit = seriesSpec.source.kind === "security"
        ? await loadPriceUnit(seriesSpec.source, facts?.quote?.instrumentType || facts?.quoteMetadata?.instrumentType) : null;
      return unloadableSeries(seriesSpec, index, message, facts ?? undefined, contractUnit);
    }
  }));

  let rawSeries = loaded.filter((entry): entry is ResolvedSeries => !!entry);
  const marketCadences = () => new Set(rawSeries.filter((entry) => entry.observationKind === "market" && entry.points.length > 0)
    .map((entry) => entry.historyResolution));
  const comparisonNow = () => +referenceNow + Math.max(0, Date.now() - resolutionStartedAt);
  const returnEligibilityTime = comparisonReturnTransforms.size ? comparisonNow() : undefined;
  if (returnEligibilityTime !== undefined) {
    const cadences = marketCadences();
    const cadence = cadences.size === 1 ? [...cadences][0] ?? undefined : undefined;
    rawSeries = await Promise.all(rawSeries.map((entry) => comparisonReturnTransforms.get(entry.id)?.(entry, cadence, returnEligibilityTime) ?? entry));
  }
  const statementTarget = spec.viewport.currency;
  if (statementTarget && sources.loadStatementCurrency) {
    const statements = new Set(spec.series.filter(({ source }) => source.kind === "security" && source.fieldId.startsWith("fundamental.")).map(({ id }) => id));
    const group = (series: ResolvedSeries) => /^(currency-total|per-share)(?::|$)/.exec(series.unitGroup)?.[1];
    const nativeCurrency = (series: ResolvedSeries) => series.unitGroup.split(":")[1] ?? "";
    const monetary = rawSeries.filter((series) => statements.has(series.id) && group(series) && series.points.length);
    if (monetary.length) {
      const { rates, note, rateNotes, failures } = await sources.loadStatementCurrency(statementTarget, monetary.map(nativeCurrency).filter(Boolean));
      if (note) { coverageNotices.push(note); warnings.push(...rateNotes ?? [note]); }
      warnings.push(...failures);
      rawSeries = rawSeries.map((series) => {
        const currency = nativeCurrency(series);
        if (!monetary.includes(series) || currency === statementTarget) return series;
        const rate = rates.get(currency);
        return {
          ...series, unit: group(series) === "per-share" ? `${statementTarget}/share` : statementTarget, unitGroup: `${group(series)}:${statementTarget}`,
          ...(rate == null ? { warning: `No ${currency || "reporting currency"}/${statementTarget} rate` } : {}),
          points: rate == null ? [] : series.points.map((point) => ({ ...point,
            ...(point.value == null ? {} : { nativeAmount: { value: point.value, currency: series.unit } }),
            value: point.value == null ? null : point.value * rate,
          })),
        };
      });
    }
  }
  const marketTimelineSeries = primaryMarketSeries?.visible === false
    ? rawSeries.filter((entry) => entry.id === primaryMarketSeries.id)
    : [];
  // Preset ranges normally end at the requested reference time. A quote fetched
  // asynchronously can be timestamped just after that reference, so advance an
  // untouched market viewport by the same amount instead of clipping its tail.
  // Explicit and user-created windows stay fixed through hasExplicitWindow.
  const firstRaw = primaryMarketSeries ? rawSeries.find((entry) => entry.id === primaryMarketSeries.id) : undefined;
  // The day is the first market listing's; when its history failed, the next one with bars, so the others are not
  // drawn on a rolling day that ends on a weekend.
  const primaryRaw = firstRaw && firstRaw.points.length === 0
    ? rawSeries.find((entry) => entry.observationKind === "market" && entry.listing && entry.points.length > 0) ?? firstRaw
    : firstRaw;
  // A panned day keeps its reference line; an authored date window has no latest session.
  const sessionView = spec.viewport.range === "1D" && !explicitBounds(spec)
    ? latestSessionView(primaryRaw, rawSeries,
      extendedHistories.has(primaryRaw?.id ?? ""), quoteReferences.get(primaryRaw?.id ?? ""), +referenceNow)
    : null;
  const dailyValuationView = spec.series.filter((entry) => entry.visible !== false);
  const shortDailyValuation = !hasExplicitWindow && (spec.viewport.range === "1D" || spec.viewport.range === "1W")
    && rawSeries.every(series => series.nativeFrequency === "daily")
    && dailyValuationView.length > 0 && dailyValuationView.every(({ source }) => source.kind === "security"
      && source.period === "daily" && source.fieldId.startsWith("valuation."));
  const dailyTimes = shortDailyValuation ? [...new Set(rawSeries.flatMap((entry) => entry.points.map((point) => point.date.getTime())))]
    .filter(Number.isFinite).sort((a, b) => a - b) : [];
  const latestDaily = dailyTimes.at(-1);
  // A daily multiple has no intraday observations. The day tab compares its
  // last two closes; the week tab ends at the last close even on a weekend.
  const dailyBounds = latestDaily === undefined ? null : {
    start: spec.viewport.range === "1D" ? dailyTimes.at(-2) ?? latestDaily - CHART_RESOLUTION_STEP_MS["1d"]
      : latestDaily - 7 * CHART_RESOLUTION_STEP_MS["1d"],
    end: latestDaily,
  };
  // A chart of published series alone (FRED, Gloom Cloud datasets) opens where they start, not on blank years.
  const publishedOnly = spec.series.length > 0 && spec.series.every(({ source }) => source.kind !== "security");
  const presetBounds = isDatasetChart(spec)
    ? endAtNewestObservation(initialVisibleBounds, rawSeries)
    : followLatestMarketObservation(initialVisibleBounds, rawSeries);
  const bounds = hasExplicitWindow
    ? requestVisibleBounds
    : dailyBounds ?? sessionView?.bounds ?? (publishedOnly ? startAtOldestObservation(presetBounds, rawSeries) : presetBounds);
  if (sessionView?.priorClose != null && primaryRaw?.transform === "raw"
    && primaryRaw.unitGroup.startsWith("price") && primaryRaw.unitGroup !== "price:unknown") {
    const index = rawSeries.indexOf(primaryRaw);
    rawSeries[index] = withPriorClose(primaryRaw, sessionView.priorClose);
  }
  const servedCadences = marketCadences();
  const commonCadence = servedCadences.size === 1 ? [...servedCadences][0] : undefined;
  // A series served in other bars than the chart's (a source that did not answer for 5-minute bars, then
  // answered daily ones) says so, so its line is not read in the bars the others are in.
  if (servedCadences.size > 1) {
    const chartBars = builtBarSize ?? initialResolution;
    for (const entry of rawSeries) {
      const served = entry.barSize ?? entry.historyResolution;
      if (!visibleSeriesIds.has(entry.id) || entry.observationKind !== "market" || !entry.points.length || !served || served === chartBars) continue;
      warnings.push(`${entry.label}: ${chartBarSizeName(served)} bars, not the chart's ${chartBarSizeName(chartBars)} bars.`);
    }
  }
  const resolution = commonCadence ?? undefined;
  const comparisonResolution = resolution ?? "auto";
  const comparisonOptions = { preset: hasExplicitWindow ? null : spec.viewport.range, now: returnEligibilityTime ?? comparisonNow() };
  const comparisonWindow = requestBounds ? null : spec.viewport.dateWindow;
  let priceComparison = resolvePriceComparison(spec, rawSeries, bounds, comparisonResolution, comparisonWindow, comparisonOptions);
  // A coin compared in daily closes with a listing that closes each day is measured at that close when its hourly bars reach.
  const comparisonProvider = sources.dataProvider;
  if (comparisonProvider && priceComparison && comparisonResolution === "1d"
    && rawSeries.some((entry) => comparedSeriesIds.has(entry.id) && isRoundTheClockLeg(entry))) {
    const candidate = resolvePriceComparison(spec, rawSeries, bounds, comparisonResolution, comparisonWindow,
      { ...comparisonOptions, sampleCoinClose: true });
    const sampleComparison = async (selection: PriceComparison | null) => {
      const timed = await coinLegsAtSessionClose(selection, rawSeries, comparisonProvider, comparisonOptions.now);
      if (!timed?.samples.size) return null;
      const comparison = resolvePriceComparison(spec, timed.series, bounds, comparisonResolution, comparisonWindow,
        { ...comparisonOptions, sessionCloseSamples: timed.samples });
      return comparison?.sourceBounds ? { comparison, series: timed.series } : null;
    };
    let timed = await sampleComparison(candidate);
    if (!timed && candidate?.end !== priceComparison.end) {
      timed = await sampleComparison(priceComparison);
    }
    if (timed) {
      rawSeries.splice(0, rawSeries.length, ...timed.series);
      priceComparison = timed.comparison;
    }
  }
  const splitAssessment = priceComparison?.legs
    ? await assessComparedSplits(spec, priceComparison, nativeComparisonSeries, loadDistributions, comparisonOptions.now) : null;
  const splitNotice = splitAssessment?.notice;
  if (priceComparison && splitAssessment?.dropped.length) {
    priceComparison = { ...priceComparison, dropped: [...priceComparison.dropped ?? [], ...splitAssessment.dropped] };
  }
  const comparedBounds = comparisonDisplayBounds(bounds, priceComparison, !hasExplicitWindow && !requestBounds && spec.viewport.range === "1D");
  const displayBounds = spec.viewport.dateWindow?.endAtLatestObservation && !requestBounds
    ? endAtNewestObservation(comparedBounds, rawSeries) : comparedBounds;
  const comparisonBounds = priceComparison && priceComparison.start !== null
    ? priceComparison : bounds;
  const baseSeries = rawSeries
    .filter((entry) => visibleSeriesIds.has(entry.id))
    .map((entry) => eligibleComparisonSeries(entry, priceComparison))
    .map((entry) => prepareBaseSeriesForStudies(entry, priceComparisonBoundsForSeries(entry, priceComparison) ?? comparisonBounds, false, priceComparison ? undefined : requestVisibleBounds));
  // Studies run over the same loaded history their base series carries.
  const calculationSeries = rawSeries;
  let resolved = baseSeries;

  // Study outputs are appended by the pure engine before the final viewport clip.
  if (spec.studies.length > 0) {
    const studyResult = resolveStudies(calculationSeries, spec.studies, resolution, historicalPriceSeries,
      studyAnchors(calculationSeries, priceComparison, comparisonBounds), builtBarSize ?? undefined);
    resolved = [
      ...resolved,
      ...applyStudyPresentationTransforms(
        studyResult.series,
        spec.studies,
        rawSeries,
        comparisonBounds,
        priceComparison ? undefined : requestVisibleBounds,
        priceComparison,
        bounds,
      ),
    ];
    warnings.push(...studyResult.warnings);
    errors.push(...studyResult.errors);
  }

  const bufferedSeries = assignAxes(adoptPriceUnits(resolved, spec.series), [...spec.series, ...spec.studies], warnings)
    .map((entry) => bufferPriceComparison(entry, priceComparison, bounds));
  resolved = bufferedSeries.map((entry) => {
    const entryBounds = presentationBounds(entry, spec.studies, priceComparison, bounds);
    return entryBounds.start !== null && entryBounds.end !== null
      ? clipSeriesToWindow(entry, new Date(entryBounds.start), new Date(entryBounds.end))
      : { ...entry, points: filterPoints(entry.points, entryBounds) };
  });
  resolved = resolved.map((entry) => limitSeriesObservations(spec, entry));
  resolved = resolved.map((entry) => clipPriceComparison(entry, priceComparison));
  resolved = resolved.map((entry) => {
    const visibleIssues = entry.points.flatMap((point) => point.provenance?.valuationPriceIssues ?? []);
    if (!entry.valuationPriceIssues?.length && !visibleIssues.length) return entry;
    const dates = new Set(entry.points.map((point) => point.date.getTime()));
    const requestedIssues = (entry.valuationPriceIssues ?? []).filter((issue) => {
      const time = issue.affectedAt ? Date.parse(issue.affectedAt) : NaN;
      if (issue.kind === "history") return dates.has(time);
      // Explicit financial-period requests exclude Current observations entirely.
      if (spec.viewport.maxPoints !== undefined) return false;
      if (!Number.isFinite(time)) return !hasExplicitWindow || bounds.end === null || bounds.end >= referenceNow.getTime();
      return (bounds.start === null || time >= bounds.start) && (bounds.end === null || time <= bounds.end);
    });
    const issues = [...new Map([...requestedIssues, ...visibleIssues].map((issue) => [JSON.stringify(issue), issue])).values()];
    return { ...entry, valuationPriceIssues: issues.length ? issues : undefined,
      warning: [entry.warning, valuationPriceWarning(issues)].filter(Boolean).join(" ") || undefined };
  });
  // A futures formula's caveat is about the dates in view: their legs' months.
  resolved = resolved.map((entry) => {
    const note = entry.formulaLegs ? formulaContractNote(entry) : null;
    return note ? { ...entry, warning: [entry.warning, note].filter(Boolean).join(" ") } : entry;
  });
  const priceHistoryIntegrity = resolvePriceHistoryIntegrity(
    spec, rawSeries, resolved,
    bounds, comparisonResolution, requestBounds ? null : spec.viewport.dateWindow ?? null,
  );
  if (priceComparison) warnings.push(priceComparison.notice);
  if (splitNotice) warnings.push(splitNotice);
  // A raw-price chart of total returns is no comparison, and its levels say what they are instead.
  const returnBasisNotice = priceComparison ? null : priceLevelsNotice(spec, rawSeries);
  if (returnBasisNotice) warnings.push(returnBasisNotice);
  warnings.push(...chartPriceHistoryIntegrityNotices(priceHistoryIntegrity));
  warnings.push(...financialPeriodCoverageWarnings(financialPeriodCoverage(spec, resolved)));
  const resolvedById = new Map(resolved.map((entry) => [entry.id, entry] as const));
  const hiddenBaseSeries = rawSeries
    .filter((entry) => !visibleSeriesIds.has(entry.id))
    .map((entry) => prepareBaseSeriesForStudies(entry, bounds, true, requestVisibleBounds));
  const hiddenBaseById = new Map(hiddenBaseSeries.map((entry) => [entry.id, entry] as const));
  const legendSeries = [
    ...spec.series.flatMap((seriesSpec) => {
      const entry = resolvedById.get(seriesSpec.id) ?? hiddenBaseById.get(seriesSpec.id);
      return entry ? [entry] : [];
    }),
    ...resolved.filter((entry) => !baseSeriesIds.has(entry.id)),
  ];
  for (const entry of resolved) {
    if (entry.warning) warnings.push(`${entry.label}: ${entry.warning}`);
    if (entry.points.length === 0 && entry.unreportedPeriod) {
      warnings.push(`${entry.label}: no ${entry.unreportedPeriod} figures are reported; annual figures are available.`);
    } else if (entry.points.length === 0 && !entry.notMeaningful && !entry.warning?.startsWith(VALUATION_CURRENCY_WARNING_PREFIX)) {
      // A currency mismatch or an N/M already explains an empty valuation series.
      warnings.push(`${entry.label}: no observations in the selected date range.`);
    }
  }
  for (const panel of spec.panels) {
    if (panel.scale !== "log") continue;
    const isHidden = (point: TimeSeriesPoint) => hiddenOnLogScale(point.value);
    const affected = resolved.filter((entry) => entry.panelId === panel.id && entry.points.some(isHidden));
    const hiddenCount = affected.reduce((total, entry) => total + entry.points.filter(isHidden).length, 0);
    if (hiddenCount > 0) {
      // A panel without a title is named by the series it holds, never by its id (`main`).
      const name = panel.label ?? [...new Set(affected.map((entry) => entry.label))].join(", ");
      warnings.push(logScaleHiddenWarning(name, hiddenCount));
    }
  }

  cache.liveTails = liveTails;
  const exposeViewport = hasExplicitWindow || spec.viewport.maxPoints === undefined;
  const shownBounds = endAtComparedClose(displayBounds, priceComparison ?? null, resolved,
    hasExplicitWindow ? spec.viewport.dateWindow?.endAtLatestObservation === true && !requestBounds : true);
  let viewport = exposeViewport && shownBounds.start !== null && shownBounds.end !== null
    ? { start: new Date(shownBounds.start), end: new Date(shownBounds.end) }
    : undefined;
  // The axis opens at the first retained bar, as a young listing's does, not
  // at an empty stretch the source no longer keeps.
  if (viewport && retainedHistoryOnly && !hasExplicitWindow) {
    const first = firstObservationTime(resolved);
    if (first > viewport.start.getTime() && first <= viewport.end.getTime()) viewport = { start: new Date(first), end: viewport.end };
  }
  return {
    series: resolved,
    ...(priceHistoryIntegrity.length ? { priceHistoryIntegrity } : {}),
    ...(priceComparison ? { priceComparison } : {}),
    ...(sharedSupport.length > 0 ? { resolutionSupport: sharedSupport } : {}),
    legendSeries,
    ...(spec.viewport.maxPoints === undefined ? { bufferedSeries } : {}),
    ...(marketTimelineSeries.length > 0 ? { timelineSeries: marketTimelineSeries } : {}),
    loading: false,
    errors,
    warnings: [...new Set([...priorityWarnings, ...warnings])],
    ...savedCopyOf(rawSeries.filter((entry) => visibleSeriesIds.has(entry.id))),
    ...(coverageNotices.length ? { coverageNotices: [...new Set(coverageNotices)] } : {}),
    ...(returnBasisNotice ? { returnBasisNotice } : {}),
    ...(splitNotice ? { splitNotice } : {}),
    ...(delistings.size ? { delistings: [...delistings.values()] } : {}),
    viewport,
    resolution,
    ...(builtBarSize && rawSeries.some((entry) => entry.barSize === builtBarSize) ? { barSize: builtBarSize } : {}),
  };
}

/**
 * A series drawn from a copy a failed refresh left answering (`savedAt`),
 * marked as one, so a command charting it ends with "couldn't refresh; saved
 * copy from …" as the app's footer says.
 */
function asSavedCopy(series: ResolvedSeries): ResolvedSeries {
  return series.savedAt != null ? servedFromSavedCopy(series, series.savedAt) : series;
}

/** The oldest saved copy among `series` that answered for a failed refresh, which the chart's footer dates. */
function savedCopyOf(series: readonly ResolvedSeries[]): { savedAt?: number } {
  const saved = series.flatMap((entry) => entry.savedAt != null && Number.isFinite(entry.savedAt) ? [entry.savedAt] : []);
  return saved.length ? { savedAt: Math.min(...saved) } : {};
}
