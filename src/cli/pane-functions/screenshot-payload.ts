import { logFailure } from "../../utils/log-failure";
import { isNoSourceAnswer, isPriceHistoryLocked } from "../../sources/provider-errors";
import { fetchTape } from "../../plugins/builtin/equities/time-sales/client";
import { captureScannerEvent, SCANNER_PANE_KINDS, usScannerSessionClosed, type ScannerCapture } from "../../plugins/builtin/shared/scanner-capture";
import { isOptionsUnavailableError } from "../../market-data/options-alternatives";
import type { TapeCapture } from "../../plugins/builtin/equities/time-sales/snapshot-client";
import { apiClient, type ScannerFeedEvent } from "../../api-client";
import { snapshotInstrumentKey, type SnapshotMarketData } from "../../market-data/snapshot-provider";
import { resumeStateKey } from "../../plugins/registry/plugin-state";
import { toMarketDataContext } from "../../market-data/selectors";
import type { ChartPaneModel } from "../../plugins/builtin/equities/chart-composer/headless";
import { buildHeadlessPaneLoadArgs, loadResolvedHeadlessPaneModel, type LoadedHeadlessPaneModel } from "./headless";
import { resolve } from "path";
import type { PaneRuntimeState } from "../../core/state/app/state";
import { CHART_COMPOSER_PANE_ID, TICKER_RESEARCH_PANE_ID, type AppConfig } from "../../types/config";
import type { OptionsChain, PricePoint, TickerFinancials } from "../../types/financials";
import type { InstrumentRef } from "../../market-data/request-types";
import { fetchHistoryResult } from "../../sources/history-result";
import { calendarMonthReturnsRequest, trailingDailyClosesRequest } from "../../time-series/calendar-month-returns";
import type { TickerRecord } from "../../types/ticker";
import { slugifyName } from "../../utils/slugify";
import { LIST_FINANCIALS_CONCURRENCY, mapWithConcurrency } from "../../utils/concurrency";
import { errorMessage } from "../../utils/errors";
import { requireThemeId } from "../commands/themes";
import type { DesktopPaneShotIntradayHistory, DesktopPaneShotPayload } from "../desktop-pane-shot";
import { optionPaneState, SHOT_SIZE_LIMITS, type ShotSizeClamp } from "./options";
import type { ResolvedPaneFunction } from "./resolver";
import type { MarketContext } from "../types";
import { capabilityPluginState, findCapabilityOption } from "./capabilities";
import type { TimeRange } from "../../time-series/range";
import { parseChartSpec } from "../../plugins/builtin/equities/chart-composer/chart-spec";
import { defaultValuationSeriesLoader, requiredSeries as valuationRequiredSeries } from "../../plugins/builtin/macro/market-valuation/client";
import type { DatedObservation } from "../../plugins/builtin/macro/market-valuation/series";
import { defaultStatLoader } from "../../plugins/builtin/macro/econ-statistics/client";
import { STATS } from "../../plugins/builtin/macro/econ-statistics/stats";
import { canonicalExchange, parsePublicTickerKey, publicTickerKey } from "../../utils/exchanges";
import { collectExternalPluginBundles } from "../../renderers/electrobun/bun/external-plugins";
import { getQuoteMonitorPaneSettings } from "../../plugins/builtin/equities/ticker-detail/settings";
import { isNotATickerMessage } from "../not-a-ticker";
import { HISTORY_DEFAULT_RANGE } from "../../plugins/builtin/equities/ticker-detail/data-panes/history-bars";
import { priceReturnDailyWindow } from "../../market-data/performance";
import { overviewBetaRequest } from "../../plugins/builtin/equities/ticker-detail/overview/model";
import { TICKER_NEWS_TAB_ID } from "../../plugins/builtin/markets/news/ticker-news";
import { findCollection } from "../../plugins/builtin/portfolio/portfolio-list/cli/render";
import { peekCachedBrokerAccounts } from "../../plugins/builtin/portfolio/portfolio-list/cached-account";
import { paneScreenshotEvidenceHook } from "./screenshot-evidence";
import {
  collectShotSymbols,
  clipPriceHistoryToRange,
  createFallbackTicker,
  fetchTickerFinancials,
  loadBrokerMarkedHolding,
  loadStoredShotTicker,
  isFinancialAnalysisFunction,
  readsDailyReturns,
  withShotDailyReturns,
  withShotPeriodEndHistory,
  withShotPriceHistory,
  withShotReturnHistory,
  withShotSeasonalityHistory,
} from "./data";
import { loadShotValuationFx, shotRatioTab } from "./financial-ratio-shot";
import { stripDesktopShotCredentials } from "./screenshot-bridge";

const DEFAULT_SHOT_DEVICE_SCALE_FACTOR = 2;

const DESKTOP_CELL_WIDTH_PX = 8;

const DESKTOP_CELL_HEIGHT_PX = 18;

const OPTIONS_PANE_ID = "options";

const MARKET_VALUATION_PANE_ID = "market-valuation";

const ECON_STATISTICS_PANE_ID = "econ-statistics";

/**
 * The pane reads its legs from a client cache the shot renderer cannot fill itself,
 * so fetch them here on the Bun side and hand them over with the payload.
 */
async function collectShotSeries<T>(
  enabled: boolean,
  defs: readonly T[],
  load: (def: T) => Promise<[string, DatedObservation[]]>,
  logMessage: string,
): Promise<Array<[string, DatedObservation[]]>> {
  if (!enabled) return [];
  const loaded = await Promise.all(defs.map((def) => load(def).catch(logFailure("cli.screenshot", logMessage, null))));
  return loaded.filter((entry): entry is [string, DatedObservation[]] => !!entry);
}

export function defaultScreenshotPath(resolved: ResolvedPaneFunction, rawArg: string): string {
  const suffix = slugifyName([resolved.token, rawArg].filter(Boolean).join("-"), "pane");
  return resolve(process.cwd(), `gloomberb-${suffix}.png`);
}

/**
 * The pixels of the PNG a `shot` of this size writes: the layout snapped to
 * whole cells, drawn at the device scale factor (twice the layout size, as
 * `--scale` trades cells for glyph size at the same output size).
 */
function shotImagePixels(widthPx: number, heightPx: number, scale = 1): { width: number; height: number } {
  const device = DEFAULT_SHOT_DEVICE_SCALE_FACTOR * scale;
  return {
    width: Math.round(Math.max(1, Math.floor(widthPx / scale / DESKTOP_CELL_WIDTH_PX)) * DESKTOP_CELL_WIDTH_PX * device),
    height: Math.round(Math.max(1, Math.floor(heightPx / scale / DESKTOP_CELL_HEIGHT_PX)) * DESKTOP_CELL_HEIGHT_PX * device),
  };
}

/** Whether a capture of this pane, on the tab it opens, grows to show every row (PaneDef.shotFitsRows). */
export function paneFitsRows(resolved: Pick<ResolvedPaneFunction, "pane" | "instance">): boolean {
  const fits = resolved.pane.shotFitsRows;
  return typeof fits === "function" ? fits(resolved.instance) : fits === true;
}

/** The tallest layout, in cells, a capture may grow to at this scale: the `--height` limit. */
export function shotMaxHeightCells(scale: number): number {
  return Math.max(1, Math.floor(SHOT_SIZE_LIMITS.height.max / scale / DESKTOP_CELL_HEIGHT_PX));
}

/** What `shot` says when it drew another size than the one asked for, naming the PNG it wrote. */
export function shotSizeWarnings(
  clamped: readonly ShotSizeClamp[] | undefined,
  size: { width: number; height: number; scale?: number },
): string[] {
  if (!clamped?.length) return [];
  const pixels = shotImagePixels(size.width, size.height, size.scale);
  return clamped.map(({ dimension, requested, used }) => {
    const { min, max } = SHOT_SIZE_LIMITS[dimension];
    const bound = requested < min ? `below the ${min} minimum` : `above the ${max} maximum`;
    const drawn = dimension === "width" ? `${pixels.width} px wide` : `${pixels.height} px tall`;
    return `--${dimension} ${requested} is ${bound}, so the capture used ${used} and the PNG is ${drawn}.`;
  });
}

/** The options typed, by their key: an alias or another spelling (`--min-amount`) reads as the option it names. */
function givenOptionKeys(capability: ResolvedPaneFunction["capability"], options: Record<string, string | true>): ReadonlySet<string> {
  return new Set(Object.keys(options).flatMap((key) => findCapabilityOption(capability, key)?.key ?? []));
}

/** What one row of a capture adds to its payload. */
interface ShotSymbolCapture {
  ticker: TickerRecord;
  financials?: [string, TickerFinancials];
  /** The row's read failed (refused, timed out): it shows without figures, and the capture names it with the source's reason. */
  unread?: { symbol: string; reason: string };
  tape?: TapeCapture;
  chain?: [string, OptionsChain];
  /** More than one cadence the pane reads for the row, each answering only its own requests. */
  historyVariants?: NonNullable<SnapshotMarketData["historyVariants"]>;
}

/**
 * PEB reads every week on record and, for the years they are served, the
 * daily closes that price each figure on its day; DES's overview charts the
 * weeks and measures its Price Return strip on five years of daily closes.
 * Captured history answers every request, so the weekly bars would stand in
 * for the daily ones and the capture read the week around each figure's day
 * (or each period's start): each cadence is its own, under the listing the
 * pane asks for. Without daily closes the weekly bars stand alone, as in the app.
 */
async function shotDailyHistory(
  context: MarketContext, ticker: TickerRecord, exchange: string,
  /** DES's window (priceReturnDailyWindow), which it asks for by its dates; PEB's is the 5Y range. */
  window?: { start: Date; end: Date },
) {
  const target = { symbol: ticker.metadata.ticker, exchange: ticker.metadata.exchange ?? "" };
  const provider = context.dataProvider;
  const read = window
    ? provider.getDetailedPriceHistoryWithMetadata?.(target.symbol, exchange, window.start, window.end, "1d", toMarketDataContext(target))
      .then((result) => result.points)
      ?? provider.getDetailedPriceHistory?.(target.symbol, exchange, window.start, window.end, "1d", toMarketDataContext(target))
    : provider.getPriceHistoryForResolution?.(target.symbol, exchange, "5Y", "1d", toMarketDataContext(target));
  const daily = await (read ?? Promise.resolve([])).catch(logFailure("cli.pane-functions.screenshot-payload", "Read daily closes for a capture failed", []));
  return { target, daily };
}

/**
 * The scanner answer the page replays, taken while the US market is shut. A cold scanner answers `starting` while it
 * seeds (a few seconds for FLOW, over twenty for HILO), and a pane's feed drops a starting payload to wait for the next,
 * which the page never gets: FLOW stayed on "Waiting for the scanner..." until the capture timed out. While shut, that
 * answer is the closed session, as `fn FLOW` reports it.
 */
function closedSessionAnswer(event: ScannerFeedEvent, closed: boolean): ScannerFeedEvent {
  return closed && event.type === "data" && event.payload.status === "starting"
    ? { ...event, payload: { ...event.payload, status: "closed" } }
    : event;
}

export async function buildDesktopShotPayload(
  resolved: ResolvedPaneFunction,
  context: MarketContext,
  rawArg: string,
  options: Record<string, string | true>,
  widthPx: number,
  heightPx: number,
  theme: string | null,
  scale: number,
  watermark: string | null,
  loadModel: () => Promise<LoadedHeadlessPaneModel> = () => loadResolvedHeadlessPaneModel(resolved, context, rawArg),
  scannerFeed: Pick<typeof apiClient, "subscribeScanner"> = apiClient,
): Promise<DesktopPaneShotPayload> {
  // The requested size is the output size. Scale shrinks the CSS viewport and
  // raises the device scale factor by the same factor, so a 1200px wide shot at
  // scale 1.5 lays out 100 cells instead of 150 and every glyph is 1.5x larger.
  // Snap to whole cells: rounding up used to make the pane a few pixels taller
  // than the capture, which clipped the bottom axis of charts.
  const widthCells = Math.max(1, Math.floor(widthPx / scale / DESKTOP_CELL_WIDTH_PX));
  const heightCells = Math.max(1, Math.floor(heightPx / scale / DESKTOP_CELL_HEIGHT_PX));
  widthPx = widthCells * DESKTOP_CELL_WIDTH_PX;
  heightPx = heightCells * DESKTOP_CELL_HEIGHT_PX;
  const deviceScaleFactor = DEFAULT_SHOT_DEVICE_SCALE_FACTOR * scale;
  const initialPaneState = optionPaneState(resolved.options);
  const pluginState = capabilityPluginState(resolved.capability, resolved.options);
  if (Object.keys(pluginState).length > 0) {
    initialPaneState.pluginState = {
      ...(initialPaneState.pluginState ?? {}),
      ...pluginState,
    };
  }
  if (isFinancialAnalysisFunction(resolved) && !initialPaneState.activeTabId) {
    initialPaneState.activeTabId = "financials";
  }
  // A capture of a ratio tab shows each ratio's inputs (NOPAT, invested capital), as the report lists them; the
  // pane opens them collapsed for a reader who opens the one they want.
  if (shotRatioTab(resolved)) initialPaneState.financialRatiosExpanded = true;
  // The pane opens on what the report found (13F: the fund a name resolved to, on its view's tab).
  const opened = resolved.headless?.shotState
    ? await resolved.headless.shotState(
      buildHeadlessPaneLoadArgs(resolved.headless, resolved.token, rawArg, resolved.options),
      async () => (await loadModel()).result as never,
      givenOptionKeys(resolved.capability, options),
    )
    : null;
  for (const [pluginId, state] of Object.entries(opened?.pluginState ?? {})) {
    initialPaneState.pluginState = {
      ...(initialPaneState.pluginState ?? {}),
      [pluginId]: { ...(initialPaneState.pluginState?.[pluginId] ?? {}), ...state },
    };
  }
  const paneState = stripDesktopShotCredentials<Record<string, PaneRuntimeState>>({
    [resolved.instance.instanceId]: initialPaneState,
  });
  let shotInstance = stripDesktopShotCredentials<typeof resolved.instance>(
    opened?.settings ? { ...resolved.instance, settings: { ...resolved.instance.settings, ...opened.settings } } : resolved.instance,
  );
  const layout = {
    dockRoot: null,
    instances: [shotInstance],
    floating: [{
      instanceId: resolved.instance.instanceId,
      x: 0,
      y: 0,
      width: widthCells,
      height: heightCells,
      zIndex: 1,
    }],
    detached: [],
  };
  const config = stripDesktopShotCredentials<AppConfig>({
    ...context.config,
    ...(theme ? { theme: requireThemeId(theme) } : {}),
    layout,
    // The capture draws its pane alone in a layout of its own, after the reader's layouts for the layout gallery
    // (LAY) to list, which leaves the capture's own out.
    layouts: [
      ...resolved.pane.id === LAYOUT_GALLERY_PANE_ID ? context.config.layouts : [],
      { name: "CLI Shot", layout, paneState, focusedPaneId: resolved.instance.instanceId },
    ],
    activeLayoutIndex: resolved.pane.id === LAYOUT_GALLERY_PANE_ID ? context.config.layouts.length : 0,
    onboardingComplete: true,
  });

  const tickers: TickerRecord[] = [];
  /** Rows of a list whose read failed (refused, timed out): shown without figures, and named under the picture. */
  const unreadRows: string[] = [];
  const unreadReasons: Record<string, string> = {};
  const financials: Array<[string, TickerFinancials]> = [];
  const intradayHistories: DesktopPaneShotIntradayHistory[] = [];
  let instrumentFinancials: SnapshotMarketData["instrumentFinancials"];
  let historyVariants: SnapshotMarketData["historyVariants"];
  const optionsChains: Array<[string, OptionsChain]> = [];
  const tapeSnapshots: TapeCapture[] = [];
  const [valuationSeries, statSeries] = await Promise.all([
    collectShotSeries(
      resolved.pane.id === MARKET_VALUATION_PANE_ID,
      valuationRequiredSeries(),
      async (def) => [def.key, (await defaultValuationSeriesLoader(def)).observations],
      "Read screenshot valuation series failed",
    ),
    collectShotSeries(
      resolved.pane.id === ECON_STATISTICS_PANE_ID && (resolved.options.country ?? "US") === "US",
      STATS,
      async (def) => {
        const result = await defaultStatLoader(def);
        return [def.seriesId, Array.isArray(result) ? result : result.observations];
      },
      "Read screenshot statistics series failed",
    ),
  ]);
  const includeOptionsChains = resolved.pane.id === OPTIONS_PANE_ID || resolved.template?.paneId === OPTIONS_PANE_ID;
  const datesChangeBasis = resolved.pane.id === TICKER_RESEARCH_PANE_ID
    && (!resolved.options.tab || resolved.options.tab === "overview");
  /** One row's data, or null for an argument the report reads as words rather than a ticker. */
  const captureShotSymbol = async (symbol: string): Promise<ShotSymbolCapture | null> => {
    let entry: Awaited<ReturnType<typeof fetchTickerFinancials>>;
    try {
      entry = await fetchTickerFinancials(context, symbol, datesChangeBasis);
    } catch (error) {
      // A report that reads its own argument (CDS's issuer name) renders it with no ticker data, as `fn` does.
      if (resolved.headless?.argument.kind === "free-text" && isNotATickerMessage(error instanceof Error ? error.message : null)) return null;
      if (!COLLECTION_PANE_IDS.has(resolved.pane.id)) throw error;
      // The pane values a holding no quote covers, such as an option contract,
      // at the broker's mark. It has no financials to capture.
      const holding = await loadBrokerMarkedHolding(context, symbol);
      if (holding) return { ticker: holding };
      // Any other row whose read failed (an over-the-counter name no source
      // carries, a read refused or timed out) is still a row of the list: it
      // shows without a price, and the capture names it rather than failing.
      const stored = await loadStoredShotTicker(context, symbol);
      if (!stored) throw error;
      return {
        ticker: stored,
        financials: [symbol, { annualStatements: [], quarterlyStatements: [], priceHistory: [] }],
        ...(!isNoSourceAnswer(error) ? { unread: { symbol, reason: errorMessage(error).replace(/\.+$/, "") } } : {}),
      };
    }
    const requestedRange = shotPriceHistoryRange(resolved);
    let data = entry.financials;
    /** SEAS's daily closes beside its monthly ones, which name the close the running month runs to. */
    let seasonalityDaily: PricePoint[] = [];
    const exchange = entry.instrument.exchange
      ?? entry.tickerFile?.metadata.exchange
      ?? data.quote?.listingExchangeName
      ?? data.quote?.exchangeName
      ?? "";
    const overview = resolved.pane.id === TICKER_RESEARCH_PANE_ID && resolved.template?.id !== "adr-pair-pane" && !isFinancialAnalysisFunction(resolved);
    const researchChart = overview && resolved.options.tab === "chart";
    const overviewTicker = overview ? entry.tickerFile ?? await createFallbackTicker(symbol, data, context) : null;
    if (overviewTicker && !entry.tickerFile && !entry.instrument.exchange && resolved.options.tab === TICKER_NEWS_TAB_ID) {
      overviewTicker.metadata.exchange = "";
    }
    const returnHistory = overviewTicker ? shotDailyHistory(context, overviewTicker, exchange, priceReturnDailyWindow()) : null;
    // OVDV's Term tab reads MDAY's moves off five years of daily closes, as MDAY does.
    const fiveYearsDaily = resolved.pane.id === "realized-vol" || resolved.pane.id === "iv-history" || resolved.pane.id === "macro-day"
      || resolved.pane.id === "vol-surface" && resolved.options.tab === "term";
    // KELLY's History tab reads monthly returns off the daily closes its own request names, from the month-end
    // before the window, as the KELLY report does; a source with no dated history, its trailing range.
    const kellyHistory = resolved.pane.id === "kelly-sizer"
      ? await loadKellyShotHistory(context, entry.instrument, exchange, kellyShotYears(resolved)) : null;
    if (kellyHistory) {
      data = { ...data, priceHistory: kellyHistory };
    } else if (fiveYearsDaily || resolved.pane.id === "kelly-sizer" || resolved.pane.id === "iv-screen" || resolved.pane.id === "short-watch"
      || resolved.pane.id === "backtest" || resolved.pane.id === OPTIONS_PANE_ID) {
      // Generic 5Y snapshots can contain weekly bars. The snapshot provider
      // treats captured history as authoritative, even for a later 1d request.
      // Preserve the pane's daily buffer and warmup before the renderer clips it.
      if (!context.dataProvider.getPriceHistoryForResolution) {
        throw new Error("Daily-history screenshots require daily history resolution support.");
      }
      const priceHistory = await context.dataProvider.getPriceHistoryForResolution(
        entry.instrument.symbol, exchange,
        resolved.pane.id === "kelly-sizer" ? trailingDailyClosesRequest(entry.instrument, kellyShotYears(resolved)).bufferRange
          : fiveYearsDaily ? "5Y" : resolved.pane.id === "backtest" ? "ALL" : "1Y",
        "1d", toMarketDataContext(entry.instrument),
      );
      data = { ...data, priceHistory };
    } else if (shotRatioTab(resolved)?.key === "valuation") {
      data = await withShotPeriodEndHistory(context, entry.instrument, exchange, resolved, data);
    } else if (resolved.pane.id === "seasonality") {
      ({ financials: data, daily: seasonalityDaily } = await withShotSeasonalityHistory(context, entry.instrument, resolved, data));
    } else if (resolved.pane.id === "returns") {
      data = await withShotReturnHistory(context, entry.instrument, exchange, resolved, data);
    } else if (requestedRange && readsDailyReturns(resolved)) {
      data = await withShotDailyReturns(context, entry.instrument, exchange, requestedRange, data);
    } else if (requestedRange) {
      try {
        const priceHistory = await context.dataProvider.getPriceHistory(entry.instrument.symbol, exchange, requestedRange);
        data = { ...data, priceHistory: clipPriceHistoryToRange(priceHistory, requestedRange) };
      } catch (error) {
        if (researchChart && isPriceHistoryLocked(error)) throw error;
        data = await withShotPriceHistory(context, symbol, entry.tickerFile, data, researchChart);
      }
    } else {
      // The cloud's financials carry no price history. The snapshot provider
      // treats a captured dataset as authoritative, so an empty history here
      // left the overview chart and quote monitor sparklines blank instead of
      // letting the pane fetch them.
      data = await withShotPriceHistory(context, symbol, entry.tickerFile, data, researchChart);
    }
    const capture: ShotSymbolCapture = {
      ticker: overviewTicker ?? entry.tickerFile ?? await createFallbackTicker(symbol, data, context),
      financials: [symbol, data],
    };
    if (resolved.pane.id === "time-sales") {
      capture.tape = [entry.instrument.symbol, exchange, await fetchTape(entry.instrument.symbol, exchange)];
    }
    // Each of SEAS's two requests is answered by its own bars: the monthly closes, and the daily ones that date the running month.
    if (seasonalityDaily.length && data.priceHistoryResolution) {
      const target = { symbol: capture.ticker.metadata.ticker, exchange: capture.ticker.metadata.exchange ?? "" };
      capture.historyVariants = [{ target, resolution: data.priceHistoryResolution, points: data.priceHistory ?? [] },
        { target, resolution: "1d", points: seasonalityDaily }];
    }
    // DES (the research pane's overview, not its financials or the ADR pair) measures returns on daily closes.
    if (resolved.pane.id === "pe-band" || overview) {
      const { target, daily } = await (returnHistory ?? shotDailyHistory(context, capture.ticker, exchange));
      capture.historyVariants = [{ target, resolution: "1wk", points: data.priceHistory ?? [] },
        ...(daily.length ? [{ target, resolution: "1d" as const, points: daily }] : [])];
      const beta = overview && daily.length ? overviewBetaRequest(capture.ticker, data) : null;
      if (beta) {
        const benchmark = beta.pair[1];
        const provider = context.dataProvider;
        const points = await (provider.getPriceHistoryForResolution?.(benchmark, "", beta.range, "1d")
          ?? provider.getPriceHistory(benchmark, "", beta.range))
          .catch(logFailure("cli.pane-functions.screenshot-payload", "Read the beta benchmark failed", []));
        capture.historyVariants = [...capture.historyVariants, { target: { symbol: benchmark, exchange: "" }, resolution: "1d", points }];
      }
    }
    if (includeOptionsChains && context.dataProvider.getOptionsChain) {
      // A future with no chain of its own is the pane's to explain (the listed alternative), not a failed shot.
      const chain = await context.dataProvider.getOptionsChain(entry.instrument.symbol, exchange, undefined,
        context.refresh ? { cacheMode: "refresh" } : undefined).catch((error: unknown) => {
        if (isOptionsUnavailableError(error)) return null;
        throw error;
      });
      if (chain) capture.chain = [symbol, chain];
    }
    return capture;
  };
  let chartModel: ChartPaneModel | undefined;
  const evidenceHook = paneScreenshotEvidenceHook(resolved);
  if (evidenceHook?.prepare) {
    const prepared = await evidenceHook.prepare({ resolved, context, settings: shotInstance.settings ?? {}, loadModel });
    shotInstance = { ...shotInstance, settings: { ...shotInstance.settings, ...prepared.settings } };
    for (const [symbol, data] of prepared.financials ?? []) {
      financials.push([symbol, data]);
      // A listing the user saved keeps its company's name (0700 on HKEX is Tencent Holdings), as the app shows it.
      tickers.push(withSavedName(await createFallbackTicker(symbol, data, context), await savedListing(context, symbol)));
    }
  } else if (resolved.pane.id === "analytics") {
    const loaded = await loadModel();
    shotInstance = { ...shotInstance, settings: { ...shotInstance.settings, analyticsView: "risk", riskSnapshot: loaded.result.metadata?.model ?? null } };
  } else if (resolved.pane.id === CHART_COMPOSER_PANE_ID) {
    const loaded = await loadModel();
    chartModel = loaded.result as ChartPaneModel;
    // Charts keep failed series as rows in their model. A lone name with no
    // listing must fail the command before that empty chart is rendered.
    if (collectShotSymbols(resolved, rawArg).length === 1 && chartModel.series.every((series) => series.points.length === 0)) {
      const unknown = chartModel.chart.series.find((series) => isNotATickerMessage(series.warning))?.warning;
      if (unknown) throw new Error(unknown);
    }
    shotInstance = { ...shotInstance, settings: { ...shotInstance.settings, chartSpec: chartModel.spec } };
    const authored = parseChartSpec(resolved.instance.settings?.chartSpec);
    const captured = new Map(chartModel.snapshot.financials);
    instrumentFinancials = chartModel.snapshot.instrumentFinancials;
    historyVariants = chartModel.snapshot.historyVariants;
    const identities = new Map(chartModel.spec.series.flatMap((series) => {
      if (series.source.kind !== "security") return [];
      const key = publicTickerKey(series.source.instrument.symbol, series.source.instrument.exchange);
      const original = authored?.series.find(({ id }) => id === series.id)?.source;
      const label = original?.kind === "security" ? publicTickerKey(original.instrument.symbol, original.instrument.exchange) : key;
      return [[snapshotInstrumentKey(series.source.instrument), { key, label, target: series.source.instrument }] as const];
    }));
    for (const [identity, { key, label, target }] of identities) {
      const data = (target.instrument ? instrumentFinancials?.find(entry => snapshotInstrumentKey(entry.instrument) === identity)?.financials : captured.get(key))
        ?? { annualStatements: [], quarterlyStatements: [], priceHistory: [] };
      if (!target.instrument) financials.push([label, data]);
      const { symbol } = parsePublicTickerKey(key);
      const ticker = await context.store.loadTicker(key) ?? await context.store.loadTicker(symbol);
      tickers.push(ticker ?? await createFallbackTicker(key, data, context));
    }
    intradayHistories.push(...chartModel.snapshot.intradayHistories.map((history) => ({
      ...history, start: history.start?.toISOString() ?? null, end: history.end?.toISOString() ?? null,
    })));
  } else {
    // For bare `shot PF`, when the default collection is empty and another collection
    // of the same kind holds items, target that non-empty collection so the capture
    // renders the active book rather than failing validation on an empty default.
    let targetCollection: ReturnType<typeof findCollection> = null;
    if (resolved.pane.id === "portfolio-list") {
      const allTickers = await context.store.loadAllTickers();
      const named = rawArg.trim() ? findCollection(context.config, rawArg, { prefix: true }) : null;
      if (named) {
        targetCollection = named;
      } else {
        const instanceId = typeof shotInstance.params?.collectionId === "string" ? shotInstance.params.collectionId : null;
        const memberCount = (id: string, kind: "portfolio" | "watchlist") => allTickers.filter(({ metadata }) => (
          kind === "portfolio" ? metadata.portfolios : metadata.watchlists
        ).includes(id)).length;
        const currentWatchlist = instanceId ? context.config.watchlists.find((w) => w.id === instanceId) : undefined;
        if (currentWatchlist) {
          const picked = memberCount(currentWatchlist.id, "watchlist") > 0
            ? currentWatchlist
            : (context.config.watchlists.find((w) => memberCount(w.id, "watchlist") > 0) ?? currentWatchlist);
          targetCollection = { kind: "watchlist", id: picked.id, name: picked.name };
          if (picked.id !== instanceId) {
            shotInstance = { ...shotInstance, params: { ...shotInstance.params, collectionId: picked.id } };
          }
        } else {
          const currentPortfolio = context.config.portfolios.find((p) => p.id === instanceId) ?? context.config.portfolios[0];
          const picked = currentPortfolio && memberCount(currentPortfolio.id, "portfolio") > 0
            ? currentPortfolio
            : (context.config.portfolios.find((p) => memberCount(p.id, "portfolio") > 0) ?? currentPortfolio);
          if (picked) {
            targetCollection = { kind: "portfolio", id: picked.id, name: picked.name, portfolio: picked };
            if (picked.id !== instanceId) {
              shotInstance = { ...shotInstance, params: { ...shotInstance.params, collectionId: picked.id } };
            }
          }
        }
      }
    }
    // Each row is read at once, a few at a time, and kept in the list's order;
    // the first row in that order whose read fails the capture fails it.
    const captures = await mapWithConcurrency(
      await collectShotSymbolsWithCollections(resolved, context, rawArg, targetCollection),
      // As many at once as portfolio show reads them.
      LIST_FINANCIALS_CONCURRENCY,
      (symbol) => captureShotSymbol(symbol).then((capture) => ({ capture }), (error: unknown) => ({ error })),
    );
    for (const result of captures) {
      if ("error" in result) throw result.error;
      const { capture } = result;
      if (!capture) continue;
      tickers.push(capture.ticker);
      if (capture.financials) financials.push(capture.financials);
      if (capture.unread) {
        unreadRows.push(capture.unread.symbol);
        unreadReasons[capture.unread.symbol] = capture.unread.reason;
      }
      if (capture.tape) tapeSnapshots.push(capture.tape);
      if (capture.chain) optionsChains.push(capture.chain);
      if (capture.historyVariants?.length) historyVariants = [...historyVariants ?? [], ...capture.historyVariants];
    }
  }
  // PF over a period draws the report's P&L between the two closes: the page reads no history of its own.
  if (resolved.pane.id === "portfolio-list" && typeof resolved.options.from === "string" && resolved.options.from) {
    const loaded = await loadModel();
    shotInstance = { ...shotInstance, settings: { ...shotInstance.settings, periodPnlSnapshot: loaded.result.metadata?.periodPnl ?? null } };
  }
  // A scanner pane reads one answer from the capture's own session: the page's socket is refused (see createSnapshotScannerClient).
  // While the US market is shut the pane says so from the calendar, so the scanner's first answer is taken, not waited on.
  const scannerKind = SCANNER_PANE_KINDS[resolved.pane.id];
  const scannerClosed = scannerKind ? usScannerSessionClosed(Date.now()) : false;
  const scannerSnapshots: ScannerCapture[] = scannerKind
    ? [[scannerKind, closedSessionAnswer(
      await captureScannerEvent(scannerFeed, scannerKind, new AbortController().signal, undefined, { closed: scannerClosed }),
      scannerClosed,
    )]]
    : [];
  layout.instances[0] = shotInstance;
  config.layout.instances[0] = shotInstance;
  if (config.layouts[0]) config.layouts[0].layout.instances[0] = shotInstance;

  const deviceState = (resolved.headless?.shotDeviceState ?? []).flatMap(({ pluginId, key }) => {
    try {
      const saved = context.persistence?.pluginState.getStrict(pluginId, resumeStateKey(key));
      return saved ? [{ pluginId, key: resumeStateKey(key), value: stripDesktopShotCredentials(saved.value) }] : [];
    } catch (error) {
      return logFailure("headless.shot-device-state", `Read ${pluginId}'s device state failed`, [])(error);
    }
  });
  const valuationFx = await loadShotValuationFx(resolved, financials[0]?.[1]);
  const payload: DesktopPaneShotPayload = {
    config,
    ...(deviceState.length ? { deviceState } : {}),
    marketDataProviderId: context.dataProvider.id,
    paneId: resolved.instance.instanceId,
    widthCells,
    heightCells,
    widthPx,
    heightPx,
    deviceScaleFactor,
    watermark,
    tickers,
    ...(COLLECTION_PANE_IDS.has(resolved.pane.id)
      ? { brokerAccounts: peekCachedBrokerAccounts(context.config, context.persistence?.resources) }
      : {}),
    financials,
    ...(valuationFx?.length ? { valuationFx } : {}),
    ...(instrumentFinancials?.length ? { instrumentFinancials } : {}),
    ...(historyVariants?.length ? { historyVariants } : {}),
    intradayHistories,
    optionsChains,
    ...(tapeSnapshots.length ? { tapeSnapshots } : {}),
    ...(scannerSnapshots.length ? { scannerSnapshots } : {}),
    ...(unreadRows.length ? { unreadRows, unreadReasons } : {}),
    valuationSeries,
    statSeries,
    paneState,
    externalPlugins: await collectExternalPluginBundles(),
  };
  if (chartModel) payload.chartModel = chartModel.chart;
  return payload;
}

/** Panes that render the user's portfolio or watchlist rather than an argument. */
export const COLLECTION_PANE_IDS = new Set(["portfolio-list", "analytics", "kelly-sizer", "earnings-calendar"]);

/** The row saved for a listing key (0700:HKEX), under that key or bare on its venue; null when none is. */
/** KELLY's lookback: `--years` (checked against the function's bounds when read), else the function's default. */
function kellyShotYears(resolved: ResolvedPaneFunction): number {
  return Number(resolved.options.years ?? findCapabilityOption(resolved.capability, "years")?.defaultValue ?? 5);
}

/** The daily closes KELLY's History tab asks for (`calendarMonthReturnsRequest`), from the month-end before its window. */
async function loadKellyShotHistory(
  context: MarketContext, instrument: InstrumentRef, exchange: string, years: number,
): Promise<PricePoint[] | null> {
  const request = calendarMonthReturnsRequest({ symbol: instrument.symbol, exchange }, years);
  const result = await fetchHistoryResult(context.dataProvider, instrument.symbol, exchange,
    { kind: "detail", start: request.startDate!, end: request.endDate!, interval: request.barSize! }, toMarketDataContext(instrument))
    .catch(logFailure("cli.pane-functions-screenshot-payload", "Read KELLY's dated daily closes failed", null));
  return result?.points.length ? result.points : null;
}

async function savedListing(context: MarketContext, key: string): Promise<TickerRecord | null> {
  const { symbol, exchange } = parsePublicTickerKey(key);
  const row = await context.store.loadTicker(key) ?? (exchange ? await context.store.loadTicker(symbol) : null);
  return row && (!exchange || canonicalExchange(row.metadata.exchange) === canonicalExchange(exchange)) ? row : null;
}

/** A capture's ticker with the saved row's name, when the capture has only the code. */
function withSavedName(ticker: TickerRecord, saved: TickerRecord | null): TickerRecord {
  const name = saved?.metadata.name?.trim();
  return name && ticker.metadata.name === parsePublicTickerKey(ticker.metadata.ticker).symbol
    ? { ...ticker, metadata: { ...ticker.metadata, name } }
    : ticker;
}

/**
 * The page only knows the tickers the payload carries, so a collection pane captured with just the
 * argument symbol showed an empty portfolio.
 */
async function collectShotSymbolsWithCollections(
  resolved: ResolvedPaneFunction,
  context: MarketContext,
  rawArg: string,
  targetCollection?: ReturnType<typeof findCollection>,
): Promise<string[]> {
  if (!COLLECTION_PANE_IDS.has(resolved.pane.id)) return collectShotSymbols(resolved, rawArg);
  // `shot PF Retirement` names a portfolio, not a ticker to fetch: its rows alone are read, never another list's.
  const named = targetCollection ?? (rawArg.trim() ? findCollection(context.config, rawArg, { prefix: true }) : null);
  const symbols = named ? [] : collectShotSymbols(resolved, rawArg);
  const members = (await context.store.loadAllTickers())
    .filter(({ metadata }) => named
      ? (named.kind === "portfolio" ? metadata.portfolios : metadata.watchlists).includes(named.id)
      : metadata.portfolios.length > 0 || metadata.watchlists.length > 0)
    .map(({ metadata }) => metadata.ticker);
  return [...new Set([...symbols, ...members])];
}

/** The layout gallery's pane (LAY, BLP). */
const LAYOUT_GALLERY_PANE_ID = "layout-marketplace";

function shotPriceHistoryRange(resolved: ResolvedPaneFunction): TimeRange | null {
  // Captured history is authoritative, and the generic 5Y capture is weekly.
  if (resolved.pane.id === "quote-monitor") return getQuoteMonitorPaneSettings(resolved.instance.settings).chartPeriod;
  switch (resolved.capability.id) {
    case "return-correlation":
      return (resolved.options.rangePreset ?? "1Y") as TimeRange;
    case "historical-prices":
      return (resolved.options.range ?? HISTORY_DEFAULT_RANGE) as TimeRange;
    case "security-relationship":
      return (resolved.options.range ?? "1Y") as TimeRange;
    default:
      return null;
  }
}
