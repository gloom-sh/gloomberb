import { logFailure } from "../../../../utils/log-failure";
import { financialPeriodCoverage } from "../../../../time-series/financial-period-coverage";
import { FINANCIAL_VINTAGE_NOTICE, SEC_EPS_BASIS_NOTICE } from "../../../../utils/financial-statements";
import { graphRowsForFinancials, summarizeResolvedSeries } from "../../../../time-series/reporting";
import { priceHistoryIntegrityNotices, chartPriceHistoryIntegrityNotices, mixedDailyReadings } from "../../../../time-series/market";
import type { HeadlessPaneContext, HeadlessPaneDefinition, HeadlessPaneFreshness, HeadlessSeries, HeadlessSeriesResult } from "../../../../types/headless";
import type { CapabilitySeriesSource, ChartResolutionResult, ChartSeriesSource, ChartSeriesSpec, ChartSpec, ChartViewportSpec, ResolvedSeries } from "../../../../time-series/types";
import { resolveGeoChartSeries } from "../../markets/geo-series/geo-series";
import { GEO_SERIES_CAPABILITY_ID, parseSeriesExpression } from "./series-expression";
import { bareCatalogCandidate, registryCatalogLookups, withCatalogLabel, type CatalogSeriesLookups } from "./catalog-series";
import { notATickerSymbol } from "../../../../sources/provider-errors";
import { resolveChartSpecData } from "../../../../time-series/resolve";
import { mergePriceHistoryWindows, priceHistoryAcquisitionIdentity, priceHistoryTailAcquisition } from "../../../../time-series/history-acquisition";
import {
  chartBarSizeSource,
  getSupportMaxRange,
  intersectChartResolutionSupport,
  isIntradayResolution,
  normalizeChartResolutionSupport,
  type ChartBarSize,
  type ManualChartResolution,
} from "../../../../time-series/resolution";
import type { ChartResolution } from "../../../../time-series/range";
import { historicalIntradayClose, intradaySessionDates, intradaySessionTimeZone, loadIntradayWindow, resolveIntradayRequest, type IntradayRequest, type IntradayWindow, type LoadedIntradayWindow } from "./session-history";
import { sessionRangeReport, usBarCoverageNotice } from "./session-range";
import { createSnapshotDataProvider, snapshotInstrumentKey, type SnapshotMarketData } from "../../../../market-data/snapshot-provider";
import type { DataProvider } from "../../../../types/data-provider";
import type { InstrumentRef } from "../../../../market-data/request-types";
import type { HistorySession } from "../../../../types/price-history";
import type { TickerFinancials, PricePoint, Quote } from "../../../../types/financials";
import { chartQuoteOverrideKeyForSource, chartQuoteOverrideKeyForTarget, getLiveChartQuoteTargets } from "../../../../time-series/live-quotes";
import { createChartSeriesResolver } from "../../../../capabilities";
import { uncoveredCapabilityMessage } from "../../../../capabilities/chart-series";
import { loadFuturesContractTerms, loadFuturesPriceUnit } from "../../../../market-data/futures-contract";
import { formulaContractNote, formulaRollNote } from "../../../../time-series/studies/formula";
import { loadDailyFxCloses } from "../../../../time-series/currency-conversion";
import { DAY_SO_FAR_TEXT } from "../../../../time-series/session-bar";
import { loadStatementCurrency } from "../../shared/statement-currency";
import { canonicalExchange, isKnownExchangeCode, isUsListingExchange, parsePublicTickerKey, publicTickerKey } from "../../../../utils/exchanges";
import { zonedDateKey, zonedDateTimeParts } from "../../../../utils/zoned-date-time";
import { futuresSessionOpenMinute } from "../../../../market-data/market/trading-sessions";
import { CLOUD_QUOTE_DELAY_MINUTES } from "../../../../api-client/plan-rules";
import { isAlwaysOpenExchange, isRegularSessionTime, quoteFeedDelayMinutes } from "../../../../market-data/market/freshness";
import { isRoundTheClockCoin } from "../../../../utils/crypto-pair";
import { isCurrencyPairListing } from "../../../../utils/fx-market-hours";
import { cleanFloat32Price, historyPriceDecimals } from "../../../../cli/history-rows";
import { nearParCoinPriceDigits } from "../../../../market-data/market/format";
import { parseChartSpec } from "./chart-spec";
import { paneSchemas } from "./headless-schema";
import { barHistoryFreshness, DAILY_CLOSES, quoteObservation, REPORTED_DATA } from "../../shared/report-freshness";
import { regularSessionValuationStamp, valuationPriceFooter } from "../../../../market-data/quotes/regular-session-valuation";
import type { BarPeriodToDate } from "../../../../market-data/market/bar-period";
import { closedHistoryBarDay, formingHistoryBar } from "../ticker-detail/data-panes/history-bars";
import { quoteTradingDay } from "../../../../market-data/quotes/day-range";
import { inferSeriesFrequency } from "../../../../series/csv";
import { isDatasetChart } from "../../../../time-series/spec";
import { loadFundFacts } from "../../filings/sec/fund-facts";
import { comparedFundTickers, loadDailyObjectives, mayDrawDailyObjective, withLeverageOverlay } from "./leverage-overlay";
import { classifyInstrumentType } from "../../../../tickers/instrument-kind";
import { priceComparisonEndsIntraday, type PriceComparison } from "../../../../time-series/price-comparison";
import { LATEST_INTRADAY_TEXT, periodDayText } from "../../../../market-data/market/period-return";
import { CLOSING_PRINT_PENDING_TEXT, newestClosedSession, newestSessionClose, withOfficialCloses } from "../../../../time-series/official-close";
import { isUsCashListing } from "../../../../time-series/chart-data";
import { errorMessage } from "../../../../utils/errors";
import { formatReaderClockLabel } from "../../../../utils/utc-time";

export interface ChartPaneModel extends HeadlessSeriesResult {
  /** The renderer consumes the full model; generic reports project series and metadata. */
  chart: ChartResolutionResult;
  spec: ChartSpec;
  snapshot: {
    financials: Array<[string, TickerFinancials]>;
    instrumentFinancials?: SnapshotMarketData["instrumentFinancials"];
    historyVariants?: SnapshotMarketData["historyVariants"];
    intradayHistories: Array<IntradayWindow & Pick<LoadedIntradayWindow, "bufferedPoints" | "quote" | "priceDomainFailure" | "session" | "sourceKey"> & {
      symbol: string;
      exchange: string;
      target?: InstrumentRef;
      rangePreset: IntradayRequest["rangePreset"];
      resolution: IntradayRequest["resolution"];
      requestedSession: string | null;
      unavailableReason: string | null;
    }>;
  };
}

/**
 * Map series read straight from the Cloud client, so a report or screenshot charts them where plugin
 * capability handlers are not running; every other capability series goes through the registry as before.
 */
function headlessCapabilityResolver(context: HeadlessPaneContext) {
  const registry = context.capabilities ? createChartSeriesResolver(context.capabilities) : null;
  return async (source: CapabilitySeriesSource, viewport: ChartViewportSpec, spec: ChartSeriesSpec, barSize?: ChartBarSize) => {
    if (source.capabilityId === GEO_SERIES_CAPABILITY_ID) {
      const request = <T,>(path: string, init?: RequestInit) => context.apiClient.geo<T>(path, { ...init, signal: init?.signal ?? context.signal });
      return resolveGeoChartSeries(request, source.seriesId, viewport, context.signal);
    }
    if (!registry) throw new Error(uncoveredCapabilityMessage(source.capabilityId, source.seriesId));
    return registry(source, viewport, spec, barSize);
  };
}

export async function loadChartPaneModel(
  spec: ChartSpec,
  context: HeadlessPaneContext,
): Promise<ChartPaneModel> {
  const financials = new Map<string, TickerFinancials>();
  type CapturedHistory = { resolution: ManualChartResolution | null | undefined; requestKey?: string; points: PricePoint[]; session?: HistorySession; sourceKey?: string };
  const histories = new Map<string, Map<string, CapturedHistory>>();
  const primaryHistories = new Map<string, { key: string; rank: number }>();
  const instruments = new Map<string, InstrumentRef>();
  const resolvedSeries = new Map<string, ChartSeriesSpec>();
  // The pane extends settled bars with streamed quotes.
  const quoteOverrides = new Map<string, Quote>();
  // A window of set dates (YTD, --from) ends where its dates do, so no quote extends its bars. The quote still
  // names each company: a listing whose history carries no quote (0700:HKEX, MC:EPA) printed `—` for a name.
  const quoteNames = new Map<string, string>();
  const dated = !!spec.viewport.dateWindow;
  const getQuote = context.marketData.getQuote?.bind(context.marketData);
  let quoteOverridesReady: Promise<unknown> | undefined;
  let quoteNamesReady: Promise<unknown> | undefined;
  if (getQuote) {
    const quotesRead = Promise.all(getLiveChartQuoteTargets(spec).map(async (target) => {
      const quote = await Promise.resolve().then(() => getQuote(target.symbol, target.exchange ?? "",
        context.refresh ? { ...target.context, cacheMode: "refresh" } : target.context)).catch(logFailure("chart-composer.headless", "Load chart live quote failed", null));
      if (!quote) return;
      const key = chartQuoteOverrideKeyForTarget(target);
      if (!dated) quoteOverrides.set(key, quote);
      else if (quote.name?.trim()) quoteNames.set(key, quote.name.trim());
    }));
    if (dated) quoteNamesReady = quotesRead;
    else quoteOverridesReady = quotesRead;
  }
  const chart = await resolveChartSpecData(spec, {
    dataProvider: context.marketData,
    quoteOverrides,
    quoteOverridesReady,
    onSecurityData(series, data, includesHistory) {
      const { source } = series;
      if (source.kind !== "security") return;
      resolvedSeries.set(series.id, series);
      const key = snapshotInstrumentKey(source.instrument);
      instruments.set(key, source.instrument);
      const previous = financials.get(key);
      const statements = previous?.statementHistory && !data.statementHistory ? previous : data;
      financials.set(key, {
        ...previous, ...data,
        quote: data.quote ?? previous?.quote,
        fundamentals: data.fundamentals ?? previous?.fundamentals,
        profile: data.profile ?? previous?.profile,
        quoteContributions: data.quoteContributions ?? previous?.quoteContributions,
        annualStatements: statements.annualStatements.length ? statements.annualStatements : previous?.annualStatements ?? [],
        quarterlyStatements: statements.quarterlyStatements.length ? statements.quarterlyStatements : previous?.quarterlyStatements ?? [],
        statementHistory: statements.statementHistory,
      });
      if (includesHistory) {
        const variants = histories.get(key) ?? new Map();
        const resolution = data.priceHistoryResolution;
        const requestKey = data.priceHistoryRequestKey;
        const incoming: CapturedHistory = { resolution, requestKey, points: data.priceHistory,
          session: data.priceHistorySession, sourceKey: data.priceHistorySourceKey };
        const variantKey = JSON.stringify([resolution === undefined ? "legacy" : resolution, resolution === null ? requestKey ?? null : null,
          priceHistoryAcquisitionIdentity(incoming)]);
        const previous = variants.get(variantKey);
        // Opaque defaults can change cadence between acquisitions. Preserve
        // one acquired array; only compatible known bars can be accumulated.
        const tail = priceHistoryTailAcquisition(previous, incoming);
        variants.set(variantKey, { resolution, requestKey, session: tail.session, sourceKey: tail.sourceKey,
          points: resolution === null ? previous?.points ?? data.priceHistory
            : mergePriceHistoryWindows(previous?.points ?? [], data.priceHistory, resolution ?? "1m") });
        histories.set(key, variants);
        const rank = spec.series.findIndex(entry => entry.id === series.id)
          + (source.fieldId.startsWith("market.") ? 0 : spec.series.length);
        const primary = primaryHistories.get(key);
        if (!primary || rank < primary.rank) primaryHistories.set(key, { key: variantKey, rank });
      }
    },
    resolveCapabilitySeries: headlessCapabilityResolver(context),
    loadFuturesPriceUnit: (symbol) => loadFuturesPriceUnit(symbol, (key) => loadFuturesContractTerms(key, context.apiClient)),
    loadEarningsHistory: (symbol) => context.apiClient.getCloudEarningsHistory(symbol, 100),
    loadFxCloses: (currency, startDate) => loadDailyFxCloses(currency, startDate, context.apiClient),
    loadStatementCurrency: (target, currencies) => loadStatementCurrency(target, currencies, context),
    loadFredSeries: async (request) => ({
      data: await context.apiClient.getCloudFredSeries(request.seriesId, {
        startDate: request.startDate,
        sortOrder: request.sortOrder,
      }),
      fetchedAt: Date.now(),
      stale: false,
      source: "network",
    }),
  }, undefined, { awaitResolutionSupport: true });
  // Settled whether or not a series waited for them, as the report was before.
  await quoteOverridesReady;
  await quoteNamesReady;
  spec = { ...spec, series: spec.series.map((series) => resolvedSeries.get(series.id) ?? series) };
  const ids = new Set(spec.series.map((series) => series.id));
  const periodCoverage = financialPeriodCoverage(spec, chart.series);
  const integrityNotices = [
    ...chart.dailyHistoryNotices?.map((notice) => notice.message) ?? [],
    ...chart.priceHistoryIntegrity ? chartPriceHistoryIntegrityNotices(chart.priceHistoryIntegrity) : priceHistoryIntegrityNotices(chart.series),
  ];
  const valuationPriceIssues = chart.series.flatMap((series) => series.valuationPriceIssues?.length
    ? [{ seriesId: series.id, label: series.label, issues: series.valuationPriceIssues }] : []);
  const capturedFinancials = (key: string, data: TickerFinancials): TickerFinancials => {
    const variants = histories.get(key);
    const primary = primaryHistories.get(key);
    const history = primary && variants?.get(primary.key);
    return history ? { ...data, priceHistory: history.points, priceHistoryResolution: history.resolution, priceHistoryRequestKey: history.requestKey,
      priceHistorySession: history.session, priceHistorySourceKey: history.sourceKey } : data;
  };
  // The company a security's series is of, from the quote it was read with, and a study's of one series
  // (its volume) that series'. A series labeled for what it is (FUT:CL is "WTI Crude Oil") names nothing more.
  const seriesCompany = (id: string, depth = 0): string | undefined => {
    const entry = spec.series.find((candidate) => candidate.id === id);
    if (entry) {
      return entry.source.kind === "security" && !entry.label?.trim()
        ? financials.get(snapshotInstrumentKey(entry.source.instrument))?.quote?.name?.trim()
          || quoteNames.get(chartQuoteOverrideKeyForSource(entry.source)) || undefined
        : undefined;
    }
    const study = spec.studies.find((candidate) => id === candidate.id || id.startsWith(`${candidate.id}:`));
    return study?.inputSeriesIds.length === 1 && depth < 4 ? seriesCompany(study.inputSeriesIds[0]!, depth + 1) : undefined;
  };
  const historyVariants = [...histories].flatMap(([key, variants]) => variants.size > 1
    ? [...variants.values()].flatMap(({ resolution, requestKey, points, session, sourceKey }) => resolution === undefined ? [] : [{ target: instruments.get(key)!, resolution, requestKey, points, session, sourceKey }]) : []);
  return {
    chart,
    spec,
    ...(periodCoverage.length ? {
      complete: periodCoverage.every((entry) => entry.complete),
      stats: periodCoverage.map((entry) => ({ label: `${entry.label} observations`, value: `${entry.returned}/${entry.requested} ${entry.period}${entry.complete ? "" : " (partial)"}` })),
    } : {}),
    ...(integrityNotices.length || valuationPriceIssues.length ? { complete: false } : {}),
    ...(chart.priceComparison?.incompleteSessions ? { complete: false, incompleteDetail: chart.priceComparison.incompleteSessions } : {}),
    snapshot: {
      financials: [...financials].filter(([key]) => !instruments.get(key)?.instrument).map(([key, data]) => [
        publicTickerKey(instruments.get(key)!.symbol, instruments.get(key)!.exchange), capturedFinancials(key, data),
      ]),
      instrumentFinancials: [...financials].filter(([key]) => instruments.get(key)?.instrument).map(([key, data]) => ({
        instrument: instruments.get(key)!, financials: capturedFinancials(key, data),
      })),
      ...(historyVariants.length ? { historyVariants } : {}),
      intradayHistories: [],
    },
    symbols: [...new Set(spec.series.flatMap(({ source }) => source.kind === "security"
      ? [publicTickerKey(source.instrument.symbol, source.instrument.exchange)] : []))],
    // A volume profile is drawn over the bars in view; its points are the
    // price's own bars, which a report would mislabel as the profile.
    series: chart.series.filter((series) => !series.profile).map((series) => {
      const source = spec.series.find((entry) => entry.id === series.id)?.source;
      const name = seriesCompany(series.id);
      const kind = source?.kind === "security" && source.fieldId.startsWith("fundamental.") ? "fundamental"
        : source?.kind === "security" && source.fieldId.startsWith("valuation.") ? "valuation" : null;
      const growth = kind && source?.kind === "security" ? new Map(graphRowsForFinancials(
        financials.get(snapshotInstrumentKey(source.instrument)) ?? null,
        kind, source.fieldId.split(".")[1]!, source.period === "quarterly" ? "quarterly" : "annual",
        source.instrument.symbol,
      ).map((row) => [row.date, row.growth])) : null;
      // A formula or a converted price prints at its legs' decimals in text; JSON keeps every digit.
      // A coin's dollar price near par prints to four decimals, as `quote`, `ticker` and CRYP print it.
      const { valueDecimals, latestChangeBasisPoints, ...reported } = series;
      const textDecimals = valueDecimals ?? (series.unitGroup === "price:%" ? 3 : source?.kind === "security" && series.unitGroup === "price:USD"
        ? nearParCoinPriceDigits(financials.get(snapshotInstrumentKey(source.instrument))?.quote) : undefined);
      return {
        ...reported,
        ...(!spec.viewport.dateWindow && spec.viewport.range === "1D" && latestChangeBasisPoints !== undefined ? { latestChangeBasisPoints } : {}),
        ...name ? { name } : {},
        ...textDecimals !== undefined ? { textDecimals } : {},
        // A company's reported total (revenue, market cap) reads as 63.33B in the report, as in the legend and the tables.
        ...series.unitGroup.split(":")[0] === "currency-total" ? { textCompact: true } : {},
        derived: !ids.has(series.id),
        points: withinLegsWindow(series, spec.studies, chart.series).map((point) => ({
          ...point,
          ...(growth ? { growth: growth.get(point.periodLabel === "Current" ? "Current" : point.observedAt.toISOString().slice(0, 10)) ?? null } : {}),
        })),
      };
    }),
    // A company with no quarterly figures says so, not that GF does not cover it.
    errors: [...chart.errors, ...chart.series.filter((series) => series.unreportedPeriod && series.points.length === 0)
      .map((series) => `${series.label}: no ${series.unreportedPeriod} figures are reported; use --period annual.`)],
    unavailableSymbols: spec.series.filter((series) => series.visible !== false).flatMap((series) => {
      if (chart.series.some((output) => output.id === series.id && (output.notMeaningful
        || output.points.some((point) => point.value !== null && Number.isFinite(point.value))))) return [];
      const source = series.source;
      return [source.kind === "security"
        ? publicTickerKey(source.instrument.symbol, source.instrument.exchange)
        : source.kind === "economic" ? `FRED:${source.seriesId}`
          : `CAP:${source.capabilityId}:${source.seriesId}`];
    }),
    metadata: {
      viewport: spec.viewport, panels: spec.panels, warnings: chart.warnings,
      ...(chart.priceHistoryIntegrity?.length ? { priceHistoryIntegrity: chart.priceHistoryIntegrity } : {}),
      ...(valuationPriceIssues.length ? { valuationPriceIssues } : {}),
      ...(periodCoverage.length ? { periodCoverage } : {}),
      notices: [...chart.coverageNotices ?? [], ...chart.returnBasisNotice ? [chart.returnBasisNotice] : [],
        ...longHistoryNotices(spec, chart.series),
        ...(!chart.priceComparison ? mixedDailyReadings(chart.series).map(({ text }) => text) : []),
        ...chart.warnings.filter((warning) => warning === FINANCIAL_VINTAGE_NOTICE || warning === SEC_EPS_BASIS_NOTICE || warning === chart.priceComparison?.notice
        || warning === chart.splitNotice || chart.delistings?.some((delisting) => delisting.notice === warning)), ...integrityNotices,
        // A futures formula says which months its legs are in and when they rolled, as `history` says a front month's rolls.
        ...chart.series.flatMap((series) => {
          if (!series.formulaLegs) return [];
          const roll = formulaRollNote(series);
          const months = formulaContractNote(series);
          return roll || months ? [`${series.label}: ${[roll, months].filter(Boolean).join("; ")}${months ? "" : "."}`] : [];
        })],
      priceComparison: chart.priceComparison ?? null,
      summaries: chart.series.filter((series) => !series.profile).map((series) => ({ id: series.id, ...summarizeResolvedSeries(series) })),
    },
  };
}

const DAY_MS = 24 * 60 * 60_000;

/**
 * Surfaces start date, interior period gaps, and partial period-to-date volume
 * on long-horizon (`ALL` or multi-year weekly/monthly) price charts so gaps or
 * late coverage starts are never silent.
 */
function longHistoryNotices(spec: ChartSpec, series: readonly ResolvedSeries[]): string[] {
  const notices: string[] = [];
  const isAll = spec.viewport.range === "ALL";
  let partialVolumeKind: "month" | "week" | null = null;
  for (const entry of series) {
    if (entry.profile) continue;
    const resolution = entry.historyResolution;
    if (resolution !== "1mo" && resolution !== "1wk") continue;
    const valid = entry.points.filter((point) => (point.close ?? point.value) != null);
    if (valid.length < 2) continue;
    const firstDay = valid[0]!.date.toISOString().slice(0, 10);
    const lastDay = valid.at(-1)!.date.toISOString().slice(0, 10);
    const isVolume = entry.unitGroup.startsWith("volume:") || entry.label.toLowerCase() === "volume";
    if (isVolume) {
      const venue = entry.timeBasis?.exchange || entry.listing?.exchange || undefined;
      if (formingHistoryBar(resolution, lastDay, venue, Date.now())) {
        partialVolumeKind = resolution === "1mo" ? "month" : "week";
      }
      continue;
    }
    if (isAll) {
      const barWord = resolution === "1mo" ? "monthly" : "weekly";
      notices.push(`${entry.label}: history starts ${firstDay} (${valid.length} ${barWord} bars through ${lastDay}).`);
    }
    const maxGapDays = resolution === "1mo" ? 45 : 14;
    const gaps: Array<{ from: string; to: string }> = [];
    for (let i = 1; i < valid.length; i += 1) {
      const prev = valid[i - 1]!.date;
      const curr = valid[i]!.date;
      const diffDays = (curr.getTime() - prev.getTime()) / DAY_MS;
      if (diffDays > maxGapDays) {
        gaps.push({ from: prev.toISOString().slice(0, 10), to: curr.toISOString().slice(0, 10) });
      }
    }
    if (gaps.length > 0) {
      const periodWord = resolution === "1mo" ? "month" : "week";
      const sample = gaps.length === 1
        ? `${gaps[0]!.from} to ${gaps[0]!.to}`
        : `${gaps[0]!.from} through ${gaps.at(-1)!.to}`;
      notices.push(`${entry.label}: ${gaps.length} missing ${periodWord} ${gaps.length === 1 ? "gap" : "gaps"} (${sample}).`);
    }
  }
  if (partialVolumeKind) {
    notices.push(`Latest volume bar is partial ${partialVolumeKind}-to-date.`);
  }
  return notices;
}

const PERIOD_MONTHS = { monthly: 1, quarterly: 3, annual: 12 } as const;
type Periodicity = keyof typeof PERIOD_MONTHS;

/**
 * The period a series of period dates publishes in, from the spacing of its
 * dates, when its newest date starts one (FRED dates August's CPI 1 Aug).
 */
function seriesPeriodicity(dates: readonly Date[]): Periodicity | null {
  const frequency = inferSeriesFrequency(dates.map((date) => ({ date, value: 0 })));
  if (frequency !== "monthly" && frequency !== "quarterly" && frequency !== "annual") return null;
  const newest = dates.reduce((latest, date) => (date > latest ? date : latest));
  return newest.getUTCDate() === 1 && newest.getUTCMonth() % PERIOD_MONTHS[frequency] === 0 ? frequency : null;
}

/**
 * The dates of a chart of economic and catalog series whose observations are
 * days or periods, never instants (FRED's series, a plugin's daily closes): it
 * is dated by the day of its newest observation, with the oldest series'
 * newest when they end apart, even a day apart, and by the period when every series publishes
 * in the same one: `Aug 2026 (monthly)`, not `Sat 1 Aug 2026 00:00 UTC`;
 * with the newest figure's release when its points say it (`releasedOn`):
 * `Sep 2026, released Tue 20 Oct`. Nothing for a chart with a price series
 * or a series observed at a time of day.
 */
function periodChartDates(series: readonly HeadlessSeries[], spec: Pick<ChartSpec, "series">): Pick<HeadlessPaneFreshness, "asOf" | "oldest" | "oldestAnyDay" | "periodicity" | "releasedOn"> {
  if (!spec.series.length || spec.series.some(({ source }) => source.kind !== "economic" && source.kind !== "capability")) return {};
  const ends: Array<{ day: string; releasedOn: string | null }> = [];
  const periods = new Set<Periodicity | null>();
  for (const entry of series) {
    const points = entry.points.filter((point) => (point.value ?? point.close) != null);
    const dates = points.map((point) => new Date(point.date));
    if (!dates.length) continue;
    // A date at midnight UTC is a day; anything else is an observation time and keeps it.
    if (dates.some((date) => !Number.isFinite(date.getTime()) || date.getTime() % DAY_MS !== 0)) return {};
    const newest = dates.reduce((latest, date, index) => (date > dates[latest]! ? index : latest), 0);
    ends.push({ day: dates[newest]!.toISOString().slice(0, 10), releasedOn: releaseDay(points[newest]!.releasedOn) });
    periods.add(seriesPeriodicity(dates));
  }
  if (!ends.length) return {};
  ends.sort((left, right) => left.day.localeCompare(right.day));
  const [periodicity] = periods.size === 1 ? [...periods] : [null];
  const asOf = ends.at(-1)!.day;
  // The newest figure's release, when every series ending that day says the same one: `Sep 2026, released Tue 20 Oct`.
  const releases = new Set(ends.filter((end) => end.day === asOf).map((end) => end.releasedOn));
  const [releasedOn] = releases.size === 1 ? [...releases] : [null];
  return {
    asOf,
    ...(ends[0]!.day !== asOf ? { oldest: ends[0]!.day, oldestAnyDay: true } : {}),
    ...(periodicity ? { periodicity } : {}),
    ...(releasedOn ? { releasedOn } : {}),
  };
}

/** A point's release (`releasedOn`) as a day, when it is one. */
function releaseDay(value: unknown): string | null {
  const time = value instanceof Date ? value.getTime() : typeof value === "string" || typeof value === "number" ? new Date(value).getTime() : Number.NaN;
  return Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : null;
}

/**
 * Who a chart cites when each of its series names its own dataset (CBR's
 * policy rates: `FRED series ECBDFR`); nothing, so Gloom Cloud, otherwise.
 */
function seriesAttribution(series: readonly HeadlessSeries[]): Pick<HeadlessPaneFreshness, "source" | "publisher" | "publishedAt" | "fredUpdatedAt"> {
  const cited = series.map((entry) => (entry as HeadlessSeries & Pick<ResolvedSeries, "attribution">).attribution);
  if (!cited.length || cited.some((attribution) => !attribution)) return {};
  const publishers = [...new Set(cited.map((attribution) => attribution!.publisher))];
  // The chart was published with its last series: the newest publication, when every series says when.
  const published = cited.map((attribution) => attribution!.publishedAt);
  const publishedAt = published.every(Boolean) ? (published as string[]).sort().at(-1) : undefined;
  const updates = cited.flatMap((attribution) => attribution?.fredUpdatedAt ? [attribution.fredUpdatedAt] : []);
  const fredUpdatedAt = updates.length === cited.length ? updates.sort().at(-1) : undefined;
  return {
    source: [...new Set(cited.map((attribution) => attribution!.source))].join(", "),
    ...(publishers.every(Boolean) ? { publisher: publishers.join(", ") } : {}),
    publishedAt: publishedAt ?? null,
    ...(fredUpdatedAt ? { fredUpdatedAt } : {}),
  };
}

/**
 * Price series are bar histories, stale once bars of the coarsest size stop
 * arriving; fundamentals, valuations and economic series are reported data,
 * economic and catalog series dated by their days or periods (`periodChartDates`). A chart of
 * capability series alone (CHOKE's vessel transits) is a dataset, dated by its
 * newest observation and how far behind that is.
 */
/**
 * When a valuation series' newest point is priced: a multiple of reported figures runs to today at the listing's
 * quote, not at a period end or a daily close, so the footer names that price's time and feed apart from the
 * periods (`price 2026-12-01 22:48 SGT, 15 min delayed`, on the reader's clock). Several listings priced at different
 * times name the span (`prices 2026-12-01 22:48 to 22:50 SGT, 15 min delayed`). Null when no series ends at its quote.
 */
function valuationQuoteNote(series: readonly HeadlessSeries[], spec: ChartSpec, quotes: ReadonlyMap<string, Quote>): string | null {
  const stamps = series.flatMap((entry) => {
    const source = spec.series.find((candidate) => candidate.id === entry.id)?.source;
    const quote = quotes.get(entry.id);
    const last = entry.points.at(-1);
    if (source?.kind !== "security" || !source.fieldId.startsWith("valuation.") || !quote || !last) return [];
    if (new Date(last.date).getTime() !== quote.lastUpdated) return [];
    const stamp = regularSessionValuationStamp(quote);
    return stamp ? [{ stamp, time: quote.lastUpdated }] : [];
  }).sort((a, b) => a.time - b.time);
  if (!stamps.length) return null;
  const first = stamps[0]!, last = stamps.at(-1)!;
  if (first.stamp.at === last.stamp.at || stamps.length === 1) return valuationPriceFooter(first.stamp);
  const feeds = [...new Set(stamps.map(({ stamp }) => stamp.feed ?? ""))];
  const sameDay = first.stamp.at.slice(0, 10) === last.stamp.at.slice(0, 10);
  const end = sameDay ? last.stamp.at.slice(11) : last.stamp.at;
  const kind = stamps.every(({ stamp }) => stamp.close) ? "closes" : "prices";
  // The first time without its zone, which the end names (`2026-12-01 22:48`).
  return `${kind} ${first.stamp.at.slice(0, 16)} to ${end}${feeds.length === 1 && feeds[0] ? `, ${feeds[0]}` : ""}`;
}

/** What a chart of one past session's intraday bars is, said after its date. */
const PAST_SESSION_TEXT = "intraday bars of a past session";

function latestBarTime(series: readonly HeadlessSeries[]): string | undefined {
  return series.flatMap((entry) => entry.points.at(-1)?.date ?? [])
    .map((date) => new Date(date).toISOString()).sort().at(-1);
}

function chartFreshness(
  allSeries: readonly HeadlessSeries[],
  spec: ChartSpec,
  comparison?: PriceComparison | null,
  quotes: ReadonlyMap<string, Quote> = new Map(),
): HeadlessPaneFreshness {
  const quoteTimes = new Map([...quotes].map(([id, quote]) => [id, quote.lastUpdated] as const));
  const order = ["1wk", "1mo"];
  // A leg that failed to load has no bars to date; the ones that loaded say what the chart is.
  const loaded = allSeries.filter((entry) => entry.points.length > 0);
  const series = loaded.length ? loaded : allSeries;
  const visible = spec.series.filter((entry) => entry.visible !== false);
  if (visible.length && series.every(entry => (entry as HeadlessSeries & Pick<ResolvedSeries, "nativeFrequency">).nativeFrequency === "daily")
    && visible.every((entry) => entry.source.kind === "security"
    && entry.source.period === "daily" && entry.source.fieldId.startsWith("valuation."))) {
    const ends = series.flatMap((entry) => entry.points.at(-1)?.date ?? []).map((date) => new Date(date).toISOString().slice(0, 10)).sort();
    return { ...DAILY_CLOSES, ...(ends.length ? { asOf: ends.at(-1)!, oldest: ends[0]! } : {}) };
  }
  const resolutions = series.map((entry) => (entry as HeadlessSeries & { historyResolution?: string }).historyResolution);
  const dataset = isDatasetChart(spec);
  if (!series.length || resolutions.some((resolution) => !resolution)) {
    const dates = resolutions.some(Boolean) ? mixedChartDates(series, spec, quoteTimes) : periodChartDates(series, spec);
    const priced = valuationQuoteNote(series, spec, quotes);
    return { ...REPORTED_DATA, basis: "reported and published data", ...(dataset ? { dataset } : {}), ...dates, ...seriesAttribution(series),
      ...(priced ? { note: priced } : {}) };
  }
  const coarsest = resolutions.reduce((worst, resolution) => (
    order.indexOf(resolution!) > order.indexOf(worst!) ? resolution : worst
  ), resolutions[0]);
  if (!comparison && coarsest === "1d" && mixedDailyReadings(series).length) {
    return { ...barHistoryFreshness("1d"), prices: false, basis: "daily bars, separate session times", oldest: null };
  }
  const closedDay = closedPriceBarDay(series);
  const intraday = !["1d", "1wk", "1mo"].includes(coarsest!);
  // A window that ended before today (`--to 2026-10-23`) is the history asked for, which no later close makes stale:
  // `daily closes through Fri 23 Oct`.
  const windowEnd = spec.viewport.dateWindow?.end;
  if (windowEnd && /^\d{4}-\d{2}-\d{2}$/.test(windowEnd) && windowEnd < new Date().toISOString().slice(0, 10)) {
    const asOf = intraday ? latestBarTime(series) : closedDay;
    const through = asOf?.slice(0, 10) ?? latestBarTime(series)?.slice(0, 10);
    const basis = coarsest === "1d" ? "daily closes" : coarsest === "1wk" ? "weekly closes" : coarsest === "1mo" ? "monthly closes" : "intraday bars";
    return { status: "not-a-feed", basis: through ? `${basis} through ${periodDayText(through, new Date().getUTCFullYear())}` : basis,
      ...(asOf ? { asOf } : {}), oldest: null };
  }
  // Intraday bars of listings whose quotes carry them on are dated as their capture dates them: by those quotes,
  // with their delay and where their markets stand (GIP: `Tue 3 Nov 2026 17:10 UTC · 15 min delayed`).
  // Only a quote of the newest bar's trading date in the venue's zone carries them on: a session of the past
  // (`--session 2026-10-01`, or yesterday's) is not what today's quote carries on.
  const visibleSecurities = visible.filter((entry) => entry.source.kind === "security");
  const newestBar = (id: string) => new Date(series.find((item) => item.id === id)?.points.at(-1)?.date ?? "").getTime();
  const carriedOn = (entry: ChartSeriesSpec) => {
    const time = newestBar(entry.id);
    const quoted = quotes.get(entry.id)?.lastUpdated;
    if (!Number.isFinite(time) || quoted == null || !Number.isFinite(quoted) || entry.source.kind !== "security") return false;
    const zone = intradaySessionTimeZone(entry.source.instrument.symbol, entry.source.instrument.exchange);
    return zonedDateKey(quoted, zone) === zonedDateKey(time, zone);
  };
  if (intraday && visibleSecurities.length === visible.length && visible.length > 0
    && visibleSecurities.every(carriedOn)) {
    return { prices: true, observations: visibleSecurities.map((entry) => {
      const observation = quoteObservation(quotes.get(entry.id)!);
      return { ...observation, updatedAt: Math.max(observation.updatedAt, newestBar(entry.id)) };
    }) };
  }
  const forming = formingPriceBar(series);
  // A history: its first bars are not stale data, so the line dates it by the bar still forming alone.
  if (forming) return { ...barHistoryFreshness(coarsest), periodToDate: forming, oldest: null };
  // A comparison whose newest point is a session still trading is not a day's closes.
  // Daily bars whose newest is a session still trading are not all closes: that bar is the day so far, as HP says.
  const basis = coarsest === "1d" && priceComparisonEndsIntraday(comparison) ? { basis: LATEST_INTRADAY_TEXT }
    : coarsest === "1d" && formingDailyBar(series) ? { basis: "daily bars", note: `the newest bar is ${DAY_SO_FAR_TEXT}` } : {};
  // Daily bars are dated by the time of the newest point: a closed session's day, or when a session still trading was last quoted.
  const asOf = intraday ? latestBarTime(series)
    : coarsest === "1d" ? newestDailyPoint(series, closedDay, quoteTimes) : closedDay;
  return { ...barHistoryFreshness(coarsest), ...basis, ...(asOf ? { asOf } : {}) };
}

/**
 * The dates of a chart of price bars beside reported series (`G DHI,
 * FRED:PERMIT`): as of its newest daily point, as a chart of the prices alone
 * is, and when the reported series end before it, the oldest is their newest
 * period: `Fri 23 Oct 2026 (oldest Sep 2026)`. A weekly or monthly bar still
 * forming is dated by the last day it covers, not the 1st its month starts on,
 * and reported series that run past the prices date the line, the prices'
 * day then the oldest: each series is dated by its own last day, even a day
 * apart. Bars of a time of day keep the line's own dating; only the oldest is
 * named.
 */
function mixedChartDates(series: readonly HeadlessSeries[], spec: ChartSpec, quoteTimes: ReadonlyMap<string, number>): Pick<HeadlessPaneFreshness, "asOf" | "oldest" | "oldestPeriodicity" | "periodicity" | "oldestAnyDay"> {
  const withResolution = series as ReadonlyArray<HeadlessSeries & Partial<Pick<ResolvedSeries, "historyResolution">>>;
  const priced = withResolution.filter((entry) => entry.historyResolution);
  const reported = withResolution.filter((entry) => !entry.historyResolution);
  const reportedIds = new Set(reported.map((entry) => entry.id));
  const ends = periodChartDates(reported, { series: spec.series.filter((entry) => reportedIds.has(entry.id)) });
  const daily = priced.every((entry) => ["1d", "1wk", "1mo"].includes(entry.historyResolution!));
  const asOf = !daily ? null
    : priced.every((entry) => entry.historyResolution === "1d") ? newestDailyPoint(priced, closedPriceBarDay(priced), quoteTimes)
    : closedPriceBarDay(priced) ?? formingPriceBar(priced)?.through ?? null;
  const newestPrice = asOf ?? priced.flatMap((entry) => entry.points.at(-1)?.date ?? []).map((date) => new Date(date).toISOString()).sort().at(-1);
  const reportedEnd = typeof ends.asOf === "string" ? ends.asOf : null;
  const reportedOldest = typeof ends.oldest === "string" ? ends.oldest : reportedEnd;
  if (!reportedEnd || !reportedOldest || !newestPrice) return asOf ? { asOf } : {};
  const priceDay = newestPrice.slice(0, 10);
  // A series published after the prices' last bar (a closed month's) dates the line; the prices can then be the oldest.
  const reportedLeads = !!asOf && reportedEnd > priceDay;
  const newest = reportedLeads ? { asOf: reportedEnd, ...(ends.periodicity ? { periodicity: ends.periodicity } : {}) }
    : asOf ? { asOf } : {};
  const oldest = reportedOldest < priceDay ? { oldest: reportedOldest, oldestPeriodicity: ends.periodicity ?? null }
    : reportedLeads ? { oldest: priceDay, oldestPeriodicity: null } : null;
  return { ...newest, ...(oldest ? { ...oldest, oldestAnyDay: true } : {}) };
}

/**
 * When the newest point of a chart of daily bars is from: for a session still
 * trading, the time its listing was last quoted (`Fri 23 Oct 2026 15:42 UTC`),
 * or its day when no quote of that day is known; else the day of the newest
 * closed session (`closedDay`). Never the midnight a daily bar is dated at.
 */
function newestDailyPoint(series: readonly HeadlessSeries[], closedDay: string | null, quoteTimes: ReadonlyMap<string, number>): string | null {
  const now = Date.now();
  const stamps = closedDay ? [{ time: Date.parse(`${closedDay}T00:00:00Z`), text: closedDay }] : [];
  for (const entry of series as ReadonlyArray<HeadlessSeries & Partial<Pick<ResolvedSeries, "historyResolution" | "timeBasis" | "listing">>>) {
    const bar = entry.historyResolution === "1d" ? newestBar(entry) : null;
    if (!bar || closedHistoryBarDay("1d", bar.day, bar.venue, now)) continue;
    const quoted = quoteTimes.get(entry.id);
    const dayStart = Date.parse(`${bar.day}T00:00:00Z`);
    stamps.push(quoted != null && quoted >= dayStart && quoted <= now + 10 * 60_000
      ? { time: quoted, text: new Date(quoted).toISOString() }
      : { time: dayStart, text: bar.day });
  }
  return stamps.reduce<{ time: number; text: string } | null>((newest, stamp) => (!newest || stamp.time > newest.time ? stamp : newest), null)?.text ?? null;
}

/** When each security series' listing was last quoted, by series id, from the quotes the chart was read with. */
function chartQuotes(model: Pick<ChartPaneModel, "spec" | "snapshot">): Map<string, Quote> {
  const quotes = new Map<string, Quote>();
  for (const entry of model.spec.series) {
    if (entry.source.kind !== "security") continue;
    const { instrument } = entry.source;
    const key = publicTickerKey(instrument.symbol, instrument.exchange);
    const instrumentKey = snapshotInstrumentKey(instrument);
    const data = model.snapshot.financials.find(([candidate]) => candidate === key)?.[1]
      ?? model.snapshot.instrumentFinancials?.find((item) => snapshotInstrumentKey(item.instrument) === instrumentKey)?.financials;
    const time = data?.quote?.lastUpdated;
    if (data?.quote && typeof time === "number" && Number.isFinite(time)) quotes.set(entry.id, data.quote);
  }
  return quotes;
}

/** A series' venue and the day its newest bar starts, as the forming and closed bar checks read them. */
function newestBar(entry: HeadlessSeries & Partial<Pick<ResolvedSeries, "historyResolution" | "timeBasis" | "listing">>): { day: string; venue: string | undefined } | null {
  const last = entry.points.at(-1);
  const time = last ? new Date(last.date).getTime() : Number.NaN;
  if (!entry.historyResolution || !Number.isFinite(time)) return null;
  return { day: new Date(time).toISOString().slice(0, 10), venue: entry.timeBasis?.exchange || entry.listing?.exchange || undefined };
}

/**
 * A series whose newest weekly or monthly bar is still forming, with the day
 * its latest value is from (`latestDate`): the trading day of the quote the
 * bar ends on. As it was for any other series, or with no such quote.
 */
export function withLatestQuoteDay(series: HeadlessSeries, quote: Quote | undefined, now = Date.now()): HeadlessSeries {
  const entry = series as HeadlessSeries & Partial<Pick<ResolvedSeries, "historyResolution" | "timeBasis" | "listing">>;
  const bar = newestBar(entry);
  if (!quote || !bar) return series;
  if (entry.historyResolution === "1wk" || entry.historyResolution === "1mo") {
    if (!formingHistoryBar(entry.historyResolution, bar.day, bar.venue, now)) return series;
    const day = quoteTradingDay(quote) ?? (Number.isFinite(quote.lastUpdated) ? new Date(quote.lastUpdated).toISOString().slice(0, 10) : null);
    return day && day >= bar.day ? { ...series, latestDate: day } : series;
  }
  const last = series.points.at(-1);
  if (!last || !Number.isFinite(quote.lastUpdated)) return series;
  const startTime = last.barStart != null ? new Date(last.barStart).getTime() : new Date(last.date).getTime();
  const endTime = last.availableAt != null ? new Date(last.availableAt).getTime() : Number.NaN;
  const delayMinutes = quote.dataSource === "delayed"
    ? (quoteFeedDelayMinutes(quote) ?? CLOUD_QUOTE_DELAY_MINUTES)
    : (quoteFeedDelayMinutes(quote) ?? 0);
  const feedNow = now - delayMinutes * 60_000;
  const hasSpan = Number.isFinite(startTime) && Number.isFinite(endTime) && endTime > startTime;
  const formingByClock = hasSpan && startTime <= now && feedNow < endTime;
  const formingIntraday = last.partial === true || formingByClock;
  if (!formingIntraday || !Number.isFinite(startTime)) return series;
  const points = last.partial === true
    ? series.points
    : [...series.points.slice(0, -1), { ...last, partial: true }];
  const printInsideBar = quote.lastUpdated >= startTime
    && (!hasSpan || quote.lastUpdated < endTime);
  if (printInsideBar) {
    return { ...series, points, latestPrintAt: quote.lastUpdated };
  }
  return points === series.points ? series : { ...series, points };
}

/**
 * A pair or formula's points within its legs' shared window, for the report: drawn as a step, it carries the value
 * it enters the chart with from before its legs' first observation (a 1Y NVDA/SMH ratio from Fri 28 Nov 2025
 * beside legs from Mon 1 Dec), which a report would print as a row its legs do not have. The chart keeps it.
 */
function withinLegsWindow(series: ResolvedSeries, studies: ChartSpec["studies"], all: readonly ResolvedSeries[]): ResolvedSeries["points"] {
  if (series.interpolation !== "step-after") return series.points;
  const study = studies.find((candidate) => series.id === candidate.id || series.id.startsWith(`${candidate.id}:`));
  const firsts = (study?.inputSeriesIds ?? []).map((id) => all.find((entry) => entry.id === id)?.points
    .find((point) => point.value != null && Number.isFinite(point.value))?.date.getTime());
  if (!firsts.length || firsts.some((time) => time === undefined)) return series.points;
  const start = Math.max(...firsts as number[]);
  return series.points.filter((point) => point.date.getTime() >= start);
}

/**
 * The day the newest complete daily, weekly or monthly bar of the chart closed
 * on, the latest across its series: a week of bars dated Mon 12 Oct 2026 is
 * dated Fri 16 Oct, the day their closes are from. Null for intraday bars.
 */
function closedPriceBarDay(series: readonly HeadlessSeries[]): string | null {
  const days = (series as ReadonlyArray<HeadlessSeries & Partial<Pick<ResolvedSeries, "historyResolution" | "timeBasis" | "listing">>>).flatMap((entry) => {
    const bar = newestBar(entry);
    const day = bar ? closedHistoryBarDay(entry.historyResolution!, bar.day, bar.venue, Date.now()) : null;
    return day ? [day] : [];
  });
  return days.length ? days.sort().at(-1)! : null;
}

/** Whether a series' newest daily bar is of a session still trading, by its venue's hours. */
function formingDailyBar(series: readonly HeadlessSeries[]): boolean {
  const now = Date.now();
  return (series as ReadonlyArray<HeadlessSeries & Partial<Pick<ResolvedSeries, "historyResolution" | "timeBasis" | "listing">>>).some((entry) => {
    const bar = entry.historyResolution === "1d" ? newestBar(entry) : null;
    return !!bar && !closedHistoryBarDay("1d", bar.day, bar.venue, now);
  });
}

/**
 * The first series whose newest weekly or monthly bar is a week or month that
 * had not ended, as `history` and HP date it: the report is then dated by how
 * far that bar runs (`month to date, through Fri 16 Oct 2026`), not by the
 * first day of the period the bar is dated by.
 */
function formingPriceBar(series: readonly HeadlessSeries[]): BarPeriodToDate | null {
  for (const entry of series as ReadonlyArray<HeadlessSeries & Partial<Pick<ResolvedSeries, "historyResolution" | "timeBasis" | "listing">>>) {
    const bar = newestBar(entry);
    const forming = bar ? formingHistoryBar(entry.historyResolution!, bar.day, bar.venue, Date.now()) : null;
    if (forming) return forming;
  }
  return null;
}

const REGULAR_OPEN_MINUTE = 9 * 60 + 30;
const REGULAR_CLOSE_MINUTE = 16 * 60;

/**
 * GIP asks for a US listing's regular session only, so an 08:30 New York
 * release is not in its bars. Said when every bar of a US stock venue's
 * window starts from the 09:30 open to the 16:00 close; null for another
 * venue, a future, or bars outside those hours.
 */
function regularSessionNotice(windows: ReadonlyArray<{ symbol: string; exchange: string; points: ReadonlyArray<Pick<PricePoint, "date">> }>): string | null {
  const us = windows.filter(({ symbol, exchange, points }) => points.length > 0 && isUsListingExchange(exchange) && futuresSessionOpenMinute(symbol, exchange) == null);
  if (!us.length) return null;
  const regular = us.every(({ points }) => points.every(({ date }) => {
    const { hour, minute } = zonedDateTimeParts(new Date(date).getTime(), "America/New_York");
    const at = hour * 60 + minute;
    return at >= REGULAR_OPEN_MINUTE && at <= REGULAR_CLOSE_MINUTE;
  }));
  return regular ? "Regular session only, from the 09:30 New York open: pre-market and after-hours bars are not included." : null;
}

/**
 * Intraday bars as traded: each price the decimal the feed's float stands
 * for (85.1, not 85.099998; a sub-penny print such as 86.3775 stays), as
 * `history` writes them. A `value` that only repeats each bar's close is
 * marked so, and `--csv` writes Close alone.
 */
function tradedBars(series: HeadlessSeries): HeadlessSeries {
  if (!series.points.some((point) => point.close != null)) return series;
  const valueIsClose = series.points.every((point) => point.value == null || point.value === point.close);
  const traded = (price: number | null | undefined) => price == null || !Number.isFinite(price) ? price : cleanFloat32Price(price);
  return {
    ...series,
    ...(valueIsClose ? { valueIsClose } : {}),
    points: series.points.map((point) => {
      const bar = { ...point };
      for (const field of ["open", "high", "low", "close"] as const) if (point[field] !== undefined) bar[field] = traded(point[field]);
      if (point.value != null && valueIsClose) bar.value = bar.close;
      return bar;
    }),
  };
}

/** The significant digits an exported bar price keeps however few decimals its series needs, as `formatSignificant` shows a small value. */
const PRICE_SIGNIFICANT_FLOOR = 4;

/**
 * A chart's bars at the series' own precision: each price the decimal the
 * feed's float stands for (113.045, not 113.044998), then all of them to the
 * decimals nine in ten need (historyPriceDecimals), so a bar from a finer
 * source reads as the rest do: USDJPY=X's 154.19901 among three-decimal bars
 * is 154.199. A price those decimals would leave with fewer than four
 * significant digits keeps four, so a reverse-split penny stock adjusted up to
 * 50,000 still writes its 0.00421875 as 0.004219, never 0. A `value` that is
 * no close (a transform) keeps its digits.
 */
function barsAtSeriesPrecision(series: HeadlessSeries): HeadlessSeries {
  if (!series.points.some((point) => point.close != null)) return series;
  const valueIsClose = series.points.every((point) => point.value == null || point.value === point.close);
  const clean = (price: number | null | undefined) => price == null || !Number.isFinite(price) ? price : cleanFloat32Price(price);
  const decimals = historyPriceDecimals(series.points.map((point) => ({
    open: clean(point.open) ?? null, high: clean(point.high) ?? null, low: clean(point.low) ?? null, close: clean(point.close) ?? null,
  })));
  const round = (price: number | null | undefined) => {
    const cleaned = clean(price);
    if (cleaned == null || !Number.isFinite(cleaned) || cleaned === 0) return cleaned;
    const floorDecimals = PRICE_SIGNIFICANT_FLOOR - 1 - Math.floor(Math.log10(Math.abs(cleaned)));
    return floorDecimals > decimals ? Number(cleaned.toPrecision(PRICE_SIGNIFICANT_FLOOR)) : Number(cleaned.toFixed(decimals));
  };
  return {
    ...series,
    points: series.points.map((point) => {
      const bar = { ...point };
      for (const field of ["open", "high", "low", "close"] as const) if (point[field] !== undefined) bar[field] = round(point[field]);
      if (point.value != null && valueIsClose) bar.value = bar.close;
      return bar;
    }),
  };
}

/** What a chart series was asked as: a listing as typed (`USDZAR=X`, `SAN:EPA`), a FRED series by its ID. */
function askedSymbol(source: ChartSeriesSource): string {
  switch (source.kind) {
    case "security": return publicTickerKey(source.instrument.symbol, source.instrument.exchange || undefined);
    case "economic": return source.seriesId.toUpperCase();
    case "capability": return `CAP:${source.capabilityId}:${source.seriesId}`;
  }
}

/**
 * The bars a market series was served in (`1mo`), else how often the series
 * observes (`quarterly`), else how far apart its points are (a FRED series
 * charts at its own frequency, `daily` for DEXSFUS).
 */
function servedInterval(series: Pick<ResolvedSeries, "historyResolution" | "barSize" | "nativeFrequency"> & Pick<HeadlessSeries, "points">): string | undefined {
  if (series.historyResolution) return series.barSize ?? series.historyResolution;
  if (series.nativeFrequency && series.nativeFrequency !== "auto") return series.nativeFrequency;
  const spacing = inferSeriesFrequency(series.points.map((point) => ({ date: point.date, value: 0 })));
  return spacing === "irregular" ? undefined : spacing;
}

/** A dropped resolution, as JSON's `metadata.resolution` states it. */
interface ChartResolutionDrop {
  requested: ChartBarSize;
  returned: ChartBarSize;
  range: string;
  reason: string;
}

/**
 * A bar size asked for that the chart's price series did not come back in:
 * what was asked, what was returned and why, so a report never hands back
 * monthly bars for `--chartResolution 1d` without saying so. Null when every
 * price series is in the bars asked for, or none was asked.
 */
function chartResolutionDrop(
  requested: ChartResolution,
  viewport: Pick<ChartViewportSpec, "range" | "dateWindow">,
  series: ReadonlyArray<Pick<ResolvedSeries, "historyResolution" | "barSize"> & { symbol?: string }>,
  support: ChartResolutionResult["resolutionSupport"],
): { drop: ChartResolutionDrop; warning: string } | null {
  if (requested === "auto") return null;
  const servedIn = (entry: Pick<ResolvedSeries, "historyResolution" | "barSize">) => entry.historyResolution ? entry.barSize ?? entry.historyResolution : null;
  const dropped = series.filter((entry) => servedIn(entry) && servedIn(entry) !== requested);
  const returned = dropped[0] ? servedIn(dropped[0]) : null;
  if (!returned) return null;
  const range = viewport.dateWindow ? "this window" : viewport.range;
  const symbols = [...new Set(dropped.flatMap((entry) => entry.symbol ? [entry.symbol] : []))];
  // A size built from shorter bars reaches back as far as those do.
  const source = chartBarSizeSource(requested, support ?? []);
  const maxRange = support?.length ? getSupportMaxRange(support, source) : null;
  const reason = !support?.length ? `the source returned ${returned} bars`
    : maxRange == null ? `the source does not serve ${source === requested ? requested : `the ${source} bars ${requested} bars are built from`}`
      : `${requested} bars go back ${maxRange} at most`;
  const on = symbols.length > 0 ? ` on ${symbols.join(" and ")}` : "";
  return {
    drop: { requested, returned, range, reason },
    warning: `${requested} is not available for ${range}${on} (${reason}); returning ${returned} bars.`,
  };
}

/**
 * The chart's argument with a bare symbol's series on one listing: `BDI` with
 * BDI:TSX is `BDI:TSX`, `BDI:volume, AAPL` is `BDI:TSX:volume, AAPL`. The
 * listing alone when the argument does not name the symbol as a series.
 */
function argumentWithListing(argument: string, symbol: string, key: string): string {
  let named = false;
  const legs = argument.split(/([;,\n]\s*)/).map((leg, index) => {
    if (index % 2 === 1) return leg;
    const parsed = parseSeriesExpression(leg);
    const typed = /^(\s*)([^:\s]+)(.*)$/s.exec(leg);
    if (parsed?.kind !== "security" || parsed.exchange || !typed || typed[2]!.toUpperCase() !== symbol.toUpperCase()) return leg;
    named = true;
    return `${typed[1]}${key}${typed[3]}`;
  });
  return named ? legs.join("") : key;
}

/**
 * A catalog series typed where a ticker goes, as its chart: a FRED series id
 * (`fn G DFII10` is FRED:DFII10), or a word a series lists as an alias
 * (`fn G hashrate` is CAP:bitcoin:hashrate), when the catalog lists it, no
 * listing answers to it, and the quote source says it is not a ticker. A
 * real ticker of the same letters, read as a listing or quoted, still charts
 * as the ticker; null then, and for any other symbol.
 */
async function bareCatalogSeries(
  series: ChartSeriesSpec,
  readListing: () => Promise<unknown>,
  context: Pick<HeadlessPaneContext, "marketData" | "catalogSeriesName" | "catalogSeriesNamed">,
): Promise<ChartSeriesSpec | null> {
  const catalog = bareCatalogCandidate(series, headlessCatalogLookups(context));
  if (!catalog || series.source.kind !== "security" || await readListing()) return null;
  const id = series.source.instrument.symbol.trim().toUpperCase();
  const failure = await Promise.resolve().then(() => context.marketData.getQuote(id, ""))
    .then((quote) => quote ? null : `Not a ticker: ${id}.`, (error: unknown) => errorMessage(error));
  return failure && notATickerSymbol(failure) ? catalog : null;
}

/** The catalog `fn` reads, the app's registry before it where one is loaded, as the pane reads it (registryCatalogLookups). */
function headlessCatalogLookups(context: Pick<HeadlessPaneContext, "catalogSeriesName" | "catalogSeriesNamed">): CatalogSeriesLookups {
  const registry = registryCatalogLookups();
  return {
    catalogSeriesName: (expression) => context.catalogSeriesName?.(expression) ?? registry.catalogSeriesName?.(expression),
    catalogSeriesNamed: (word) => context.catalogSeriesNamed?.(word) ?? registry.catalogSeriesNamed?.(word),
  };
}

/** The reads of a listing's quote, profile and bars, each taking the symbol first and its venue second. */
const LISTING_READS = new Set<string>([
  "getQuote", "getQuoteMetadata", "getTickerFinancials", "getCorporateActions", "getPriceHistory", "getPriceHistoryWithMetadata",
  "getPriceHistoryForResolution", "getPriceHistoryForResolutionWithMetadata", "getDetailedPriceHistory", "getDetailedPriceHistoryWithMetadata",
]);

/**
 * The data source with each bare symbol `quote` read as no ticker answered at
 * once with the error its quote failed with: `fn G uniswap` says "Not a
 * ticker" without asking again for its quote, profile and bars, each a miss.
 * A symbol on a named venue is asked as usual.
 */
function withoutNonTickers(provider: DataProvider, notTickers: ReadonlyMap<string, Error>): DataProvider {
  return new Proxy(provider, {
    get(target, property) {
      // Every method runs on the provider itself, as the snapshot provider runs its fallback's.
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== "function") return value;
      const method = (value as (...input: unknown[]) => unknown).bind(target);
      if (typeof property !== "string" || !LISTING_READS.has(property)) return method;
      return (...args: unknown[]) => {
        const [symbol, exchange] = args;
        const error = typeof symbol === "string" && !exchange ? notTickers.get(symbol.trim().toUpperCase()) : undefined;
        return error ? Promise.reject(error) : method(...args);
      };
    },
  });
}

/**
 * The compared tickers whose fund facts could state a daily objective: each
 * but those a quote already cached says are not funds (a stock, an index).
 * The facts are read through the ETF pane's cache, so a ticker read once
 * is not asked again for a day.
 */
async function possibleFundTickers(spec: ChartSpec, context: HeadlessPaneContext): Promise<string[]> {
  const tickers = comparedFundTickers(spec);
  const read = context.marketData.getCachedFinancialsForTargets;
  const cached = tickers.length && read
    ? await Promise.resolve().then(() => read.call(context.marketData, tickers.map((symbol) => ({ symbol })), { allowExpired: true, includeStaleQuotes: true }))
      .catch(logFailure("chart-composer.headless", "Read cached chart fund types failed", null))
    : null;
  return tickers.filter((ticker) => {
    const financials = cached?.get(ticker);
    const kind = classifyInstrumentType(financials?.quote?.instrumentType ?? financials?.quoteMetadata?.instrumentType);
    return kind === null || kind === "fund";
  });
}

/**
 * `--exchange TSX`: every ticker series that names no venue, on that one, as
 * `BDI:TSX` would be. A code the app does not know fails before any request.
 */
function onExchange(spec: ChartSpec, exchange: string): ChartSpec {
  const code = exchange.trim().toUpperCase();
  if (!isKnownExchangeCode(code)) throw new Error(`Unknown exchange "${exchange.trim()}". Write a venue code such as TSX, LSE or XETRA, or name it in the series: BDI:TSX.`);
  return { ...spec, series: spec.series.map((series) => series.source.kind !== "security" || series.source.instrument.exchange || series.source.instrument.instrument
    ? series
    : { ...series, source: { ...series.source, instrument: { ...series.source.instrument, exchange: canonicalExchange(code) } } }) };
}

/** The price charts, which draw a currency pair as any listing; the fundamentals and estimates graphs take companies. */
const PRICE_CHARTS: ReadonlySet<string> = new Set(["graph-price-pane", "graph-intraday-price-pane", "comparison-chart-pane"]);

export function chartHeadless(template: keyof typeof paneSchemas): HeadlessPaneDefinition<"series"> {
  return {
    ...paneSchemas[template],
    shape: "series",
    ...(PRICE_CHARTS.has(template) ? { currencyPairs: true } : {}),
    async load(args, context) {
      const intradayHistories: ChartPaneModel["snapshot"]["intradayHistories"] = [];
      const closingPrintsPending: string[] = [];
      const historicalCloses = new Map<string, NonNullable<ReturnType<typeof historicalIntradayClose>>>();
      const stored = parseChartSpec(context.settings?.chartSpec);
      if (!stored) throw new Error("The chart specification is invalid.");
      const saved = typeof args.options.exchange === "string" ? onExchange(stored, args.options.exchange) : stored;
      // A leveraged or inverse fund compared with anything draws its daily objective beside it.
      const parsed = template === "comparison-chart-pane" && mayDrawDailyObjective(saved)
        ? withLeverageOverlay(saved, await loadDailyObjectives(
          await possibleFundTickers(saved, context),
          async (ticker, signal) => (await loadFundFacts(ticker, false, { client: context.apiClient, signal })).payload,
          { signal: context.signal },
        ))
        : saved;
      // A bare symbol is the listing `quote` reads it as: BDI, which two companies list, asks which,
      // as `quote BDI` does, instead of charting whichever line a source picked.
      const reads = new Map<string, ReturnType<typeof readSeriesListing>>();
      const listings = new Map<string, Promise<Awaited<ReturnType<NonNullable<typeof context.resolveListing>>> | null>>();
      // A symbol `quote` reads as no ticker, with the error its quote failed with: its series fail with it at once.
      const notTickers = new Map<string, Error>();
      const readListing = (symbol: string) => {
        if (!listings.has(symbol)) {
          listings.set(symbol, (context.resolveListing?.(symbol, (key) => argumentWithListing(args.rawArgument, symbol, key)) ?? Promise.resolve(null))
            .then((read) => {
              if (!read?.notATicker) return read;
              notTickers.set(symbol.trim().toUpperCase(), read.notATicker);
              return null;
            }));
        }
        return listings.get(symbol)!;
      };
      const readSeriesListing = async (symbol: string): Promise<{ symbol: string; exchange?: string } | null> => {
        const read = await readListing(symbol);
        if (read) return { symbol: read.symbol, ...read.exchange ? { exchange: read.exchange } : {} };
        return context.resolveInstrument ? context.resolveInstrument(symbol) : null;
      };
      let spec = context.resolveInstrument || context.resolveListing ? {
        ...parsed,
        series: await Promise.all(parsed.series.map(async (series) => {
          if (series.source.kind !== "security") return series;
          const { symbol, exchange } = series.source.instrument;
          if (exchange) {
            // An index's key typed on its publisher's venue code (^NDX:NIM), which the parser takes for any index, is checked as
            // `quote` checks it: ^NDX:XYZ says where ^NDX is. A broker's contract or a venue the app lists is charted as named.
            const typedIndexKey = symbol.startsWith("^") && !series.source.instrument.instrument && !isKnownExchangeCode(exchange);
            if (typedIndexKey) await readListing(publicTickerKey(symbol, exchange));
            return series;
          }
          // A FRED id (DFII10) or a series alias (hashrate) no ticker answers to is that series; an intraday chart has none.
          const catalog = template === "graph-intraday-price-pane" ? null : await bareCatalogSeries(series, () => readListing(symbol), context);
          if (catalog) return catalog;
          if (!reads.has(symbol)) reads.set(symbol, readSeriesListing(symbol));
          const instrument = await reads.get(symbol)!;
          return instrument ? { ...series, source: { ...series.source, instrument: { ...series.source.instrument, ...instrument } } } : series;
        })),
      } : parsed;
      // A FRED series reads by the catalog's short name however it was typed (FRED:DFII10 beside GC=F), as it does alone.
      const catalogLookups = headlessCatalogLookups(context);
      if (spec.series.some((series) => withCatalogLabel(series, catalogLookups) !== series)) {
        spec = { ...spec, series: spec.series.map((series) => withCatalogLabel(series, catalogLookups)) };
      }
      if (template === "graph-intraday-price-pane" && !spec.viewport.dateWindow) {
        const instruments = new Map(spec.series.flatMap(({ source }) => source.kind === "security"
          ? [[snapshotInstrumentKey(source.instrument), source.instrument] as const] : []));
        const support = spec.viewport.resolution === "auto" && context.marketData.getChartResolutionSupport
          ? intersectChartResolutionSupport(await Promise.all([...instruments.values()].map(async (target) => (
            normalizeChartResolutionSupport(await Promise.resolve(context.marketData.getChartResolutionSupport!(
              target.symbol, target.exchange ?? "", { brokerId: target.brokerId, brokerInstanceId: target.brokerInstanceId, instrument: target.instrument },
            )).catch(logFailure("chart-composer.headless", "Read intraday resolution support failed", [])))
          ))))
          : [];
        const request = resolveIntradayRequest({
          rangePreset: spec.viewport.range,
          chartResolution: spec.viewport.resolution,
          session: args.options.session,
          support,
        });
        const histories = await Promise.all([...instruments.values()].map(async (target) => ({
          target, symbol: target.symbol, exchange: target.exchange ?? "", resolution: request.resolution, rangePreset: request.rangePreset, requestedSession: request.session,
          ...await loadIntradayWindow({ provider: context.marketData, symbol: target.symbol, exchange: target.exchange ?? "", request, context: { brokerId: target.brokerId, brokerInstanceId: target.brokerInstanceId, instrument: target.instrument } }),
        })));
        context.signal.throwIfAborted();
        // One quote per listing, read once: it dates the footer as the capture dates the bars, decides a closed session's
        // last bar, and answers the chart's metadata. A captured shot's source can have none.
        await Promise.all(histories.map(async (history) => {
          if (history.quote || !history.points.length || typeof context.marketData.getQuote !== "function") return;
          const quote = await Promise.resolve(context.marketData.getQuote(history.symbol, history.exchange,
            { brokerId: history.target.brokerId, brokerInstanceId: history.target.brokerInstanceId, instrument: history.target.instrument }))
            .catch(logFailure("chart-composer.headless", "Read an intraday chart's quote failed", null));
          if (quote) history.quote = quote;
        }));
        // Once a session has closed, its last bar ends on the official close (the closing auction's print), as
        // `history` and CMP give it, not on the last trade before it; until the quote has that close, the footer says so.
        histories.forEach((history) => {
          // A future settles rather than closing on an auction print, and a coin or a currency pair has no session
          // to close: their bars stay as traded, and no quote is read for them.
          if (!history.points.length || futuresSessionOpenMinute(history.symbol, history.exchange) != null
            || isRoundTheClockCoin(history.symbol, history.exchange) || isCurrencyPairListing(history.symbol, history.exchange)) return;
          const now = Date.now();
          const known = history.exchange || history.quote?.listingExchangeName || history.quote?.exchangeName || undefined;
          if (request.session && known && isUsCashListing(known, history.quote?.instrumentType)) {
            const dated = historicalIntradayClose(history.points, known, request.session, now);
            if (dated) historicalCloses.set(history.symbol, dated);
            return;
          }
          if (known && isAlwaysOpenExchange(known)) return;
          // While the session trades, no session of the chart has closed since its bars were read.
          if (history.quote?.marketState === "REGULAR" || (known && isRegularSessionTime(known, now) === true)) return;
          if (known && !newestClosedSession(history.points, { venue: known, now })) return;
          // A captured shot's source can have no quotes: its bars are drawn as captured.
          const quote = history.quote ?? null;
          const venue = known || quote?.listingExchangeName || quote?.exchangeName || undefined;
          const newest = newestClosedSession(history.points, { venue, now });
          const decided = newest ? newestSessionClose(quote, { ...newest, venue }) : null;
          if (!newest || !decided) return;
          if ("pending" in decided) {
            closingPrintsPending.push(history.symbol);
            return;
          }
          const closes = new Map([[newest.date, decided.close]]);
          history.points = withOfficialCloses(history.points, closes, { venue, now });
          history.bufferedPoints = withOfficialCloses(history.bufferedPoints, closes, { venue, now });
        });
        intradayHistories.push(...histories);
        const starts = histories.flatMap(({ start }) => start ? [start.getTime()] : []);
        const ends = histories.flatMap(({ end }) => end ? [end.getTime()] : []);
        spec = { ...spec, viewport: {
          ...spec.viewport, range: request.rangePreset, resolution: request.resolution,
          ...(starts.length && ends.length ? { dateWindow: {
            start: new Date(Math.min(...starts)).toISOString(),
            end: new Date(Math.max(...ends)).toISOString(),
          } } : {}),
        } };
        context = { ...context, marketData: createSnapshotDataProvider({
          financials: [],
          intradayHistories: histories,
        }, context.marketData) };
      }
      const model = await loadChartPaneModel(spec, notTickers.size ? { ...context, marketData: withoutNonTickers(context.marketData, notTickers) } : context);
      // What became of the company that had a bare symbol (GOGL), and a bare coin ticker charted as another listing
      // (ETH, the Grayscale fund), are said as `quote` says them.
      const readListings = await Promise.all(listings.values());
      // So are a code read as another listing (NDX, the Nasdaq-100) and the index or future a code a security owns is typed for (GOLD).
      const listingNotes = [...readListings.flatMap((read) => read?.readAs ?? []), ...readListings.flatMap((read) => read?.successorNote ?? []),
        ...readListings.flatMap((read) => read?.coinNote ?? []), ...readListings.flatMap((read) => read?.ownedNotes ?? [])];
      if (listingNotes.length) model.warnings = [...model.warnings ?? [], ...listingNotes];
      if (template === "graph-intraday-price-pane" && !intradayHistories.length && model.chart.viewport) {
        const { start, end } = model.chart.viewport;
        for (const { target, data } of [
          ...model.snapshot.financials.map(([key, data]) => ({ target: { ...parsePublicTickerKey(key), instrument: null } as InstrumentRef, data })),
          ...(model.snapshot.instrumentFinancials ?? []).map(({ instrument, financials }) => ({ target: instrument, data: financials })),
        ]) {
          const historyResolution = data.priceHistoryResolution;
          if (!historyResolution || !isIntradayResolution(historyResolution)) continue;
          const { symbol, exchange = "" } = target;
          const points = data.priceHistory.filter(({ date }) => date >= start && date <= end);
          intradayHistories.push({
            target, symbol, exchange, points, bufferedPoints: data.priceHistory, start, end, session: data.priceHistorySession, sourceKey: data.priceHistorySourceKey,
            ...data.quote ? { quote: data.quote } : {},
            rangePreset: spec.viewport.range === "1W" ? "1W" : "1D",
            resolution: historyResolution, requestedSession: null,
            sessionDates: intradaySessionDates(points, intradaySessionTimeZone(symbol, exchange)),
            unavailableReason: points.length ? null : model.chart.errors[0] ?? `No intraday price history is available for ${symbol} for the requested window.`,
          });
        }
      }
      model.snapshot.intradayHistories = intradayHistories;
      // On a depeg or a crash the question is how low it went and when: each listing's low and high, with their times.
      // Named as the series are: a window read before the listing was settled takes the venue the chart resolved.
      const listingExchange = (symbol: string, exchange: string) => exchange || model.spec.series.flatMap(({ source }) => (
        source.kind === "security" && source.instrument.symbol.toUpperCase() === symbol.toUpperCase() ? [source.instrument.exchange ?? ""] : []
      )).find(Boolean) || "";
      const ranges = sessionRangeReport(intradayHistories.map((window) => ({ ...window, exchange: listingExchange(window.symbol, window.exchange) })));
      if (ranges.entries.length) {
        model.stats = [...model.stats ? Array.isArray(model.stats) ? model.stats : Object.entries(model.stats).map(([label, value]) => ({ label, value })) : [], ...ranges.entries];
        model.metadata = { ...model.metadata, sessionRanges: ranges.ranges };
      }
      // Exports name each series by what it was asked as and the bars or frequency it came back in.
      const asked = new Map(parsed.series.map((series) => [series.id, askedSymbol(series.source)]));
      model.series = model.series.map((series) => {
        const symbol = asked.get(series.id);
        const interval = servedInterval(series as HeadlessSeries & Pick<ResolvedSeries, "historyResolution" | "barSize" | "nativeFrequency">);
        return { ...series, ...(symbol ? { symbol } : {}), ...(interval ? { interval } : {}) };
      });
      // GIP keeps each intraday print as traded (a sub-penny 86.3775); a chart's bars read at the series' precision.
      if (template !== "graph-intraday-price-pane") model.series = model.series.map(barsAtSeriesPrecision);
      if (template === "graph-intraday-price-pane") {
        model.exportSeriesLatest = true;
        model.series = model.series.map(tradedBars);
        const windows = intradayHistories.map((window) => ({ ...window, exchange: listingExchange(window.symbol, window.exchange) }));
        // What the bars count, and the minutes of the session with no print that sets a price.
        const notices = [regularSessionNotice(windows), usBarCoverageNotice(windows)].filter((notice): notice is string => !!notice);
        if (notices.length) model.metadata = { ...model.metadata, notices: [...(Array.isArray(model.metadata?.notices) ? model.metadata.notices : []), ...notices] };
      }
      const dropped = chartResolutionDrop(
        parsed.viewport.resolution,
        model.spec.viewport,
        (model.series as Array<HeadlessSeries & Pick<ResolvedSeries, "historyResolution" | "barSize"> & { derived?: boolean }>).filter((series) => !series.derived),
        model.chart.resolutionSupport,
      );
      if (dropped) {
        model.warnings = [...model.warnings ?? [], dropped.warning];
        model.metadata = { ...model.metadata, resolution: dropped.drop };
      }
      const quotes = chartQuotes(model);
      // GIP's bars are dated by the quote that carries them on, as its capture dates them: the one its window read.
      if (template === "graph-intraday-price-pane") {
        for (const entry of model.spec.series) {
          if (entry.source.kind !== "security" || quotes.has(entry.id)) continue;
          const { symbol, exchange } = entry.source.instrument;
          const quote = intradayHistories.find((window) => window.quote && window.symbol.toUpperCase() === symbol.toUpperCase()
            && (!exchange || !window.exchange || canonicalExchange(window.exchange) === canonicalExchange(exchange)))?.quote;
          if (quote && Number.isFinite(quote.lastUpdated)) quotes.set(entry.id, quote);
        }
      }
      // A week or month still forming is dated by its value's own day, its quote's: ^NDX's November bar by Mon 9 Nov's close,
      // not the 1st the bar starts on, beside a coin's that runs to today.
      model.series = model.series.map((series) => withLatestQuoteDay(series, quotes.get(series.id)));
      model.freshness = chartFreshness(model.series, model.spec, model.chart.priceComparison, quotes);
      // A session asked for by its date (`GIP AAPL --session 2026-11-10`) that today's quote does not carry on is a past
      // observation: dated by that session, as a stored close or a past curve is, never stale and never the live quote.
      const pastSession = template === "graph-intraday-price-pane" && (!model.freshness.observations || historicalCloses.size > 0)
        ? intradayHistories.find((window) => window.requestedSession && window.points.length)?.requestedSession : null;
      if (pastSession) {
        const asOf = latestBarTime(model.series);
        model.freshness = { status: "not-a-feed", basis: PAST_SESSION_TEXT, asOf: asOf ?? pastSession, oldest: null };
      }
      if (historicalCloses.size) {
        const time = (at: number) => formatReaderClockLabel(at);
        const short = [...historicalCloses].map(([symbol, { at, lastAt }]) => (historicalCloses.size > 1 ? `${symbol} ` : "") + (at === undefined
          ? `${lastAt === undefined ? "" : `last regular print ${time(lastAt)}; `}official close unavailable` : `official close ${time(at)}`));
        const declared = [...historicalCloses.values()].some(({ at }) => at !== undefined);
        model.freshness = { ...model.freshness, basis: short.join(" · "),
          ...(declared ? { note: "Closing print shown separately from the minute bars." } : {}) };
        if ([...historicalCloses.values()].some(({ at }) => at === undefined)) model.complete = false;
      }
      if (closingPrintsPending.length) {
        model.freshness = { ...model.freshness, note: [model.freshness.note, CLOSING_PRINT_PENDING_TEXT].filter(Boolean).join(", ") };
      }
      const priceDomainFailures = intradayHistories.flatMap(({ symbol, exchange, priceDomainFailure }) =>
        priceDomainFailure ? [{ symbol, exchange, ...priceDomainFailure }] : []);
      if (priceDomainFailures.length) {
        model.complete = false;
        model.metadata = { ...model.metadata, intradayPriceDomainFailures: priceDomainFailures };
      }
      for (const { symbol, exchange, target, points, unavailableReason } of intradayHistories) {
        const key = publicTickerKey(symbol, exchange);
        if (target?.instrument) {
          if (!model.snapshot.instrumentFinancials?.some(entry => snapshotInstrumentKey(entry.instrument) === snapshotInstrumentKey(target))) {
            model.snapshot.instrumentFinancials = [...model.snapshot.instrumentFinancials ?? [], { instrument: target, financials: { annualStatements: [], quarterlyStatements: [], priceHistory: points } }];
          }
        } else if (!model.snapshot.financials.some(([candidate]) => candidate === key)) {
          model.snapshot.financials.push([key, { annualStatements: [], quarterlyStatements: [], priceHistory: points }]);
        }
        if (unavailableReason && !model.chart.errors.some((error) => error === unavailableReason || error.endsWith(`: ${unavailableReason}`))) {
          model.chart.errors.push(unavailableReason);
        }
      }
      return model;
    },
  };
}
