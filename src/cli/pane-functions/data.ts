import { logFailure } from "../../utils/log-failure";
import { isPriceHistoryLocked } from "../../sources/provider-errors";
import type { PricePoint, TickerFinancials } from "../../types/financials";
import type { TickerRecord } from "../../types/ticker";
export { clipPriceHistoryToRange } from "../../time-series/history-window";
import { CHART_COMPOSER_PANE_ID, LEGACY_TICKER_DETAIL_PANE_ID } from "../../types/config";
import { parseChartSpec } from "../../plugins/builtin/chart-composer/chart-spec";
import { normalizeTickerInput } from "../../tickers/search";
import { normalizeTickerSymbol } from "../../tickers/search/ranking";
import type { MarketContext } from "../types";
import { argumentNamesTicker, cleanTickerInput } from "./options";
import { canonicalExchange, parsePublicTickerKey, publicTickerKey } from "../../utils/exchanges";
import type { ResolvedPaneFunction } from "./resolver";
import { toMarketDataContext } from "../../market-data/selectors";
import { quoteMetadataFromQuote } from "../../market-data/quotes/metadata";
import { loadSeasonalityHistory } from "../../plugins/builtin/seasonality/client";
import type { InstrumentRef } from "../../market-data/request-types";
import { CORRELATION_HISTORY_RESOLUTION, loadCorrelationHistory } from "../../plugins/builtin/correlation/history";
import type { TimeRange } from "../../time-series/range";
import { loadPeriodEndHistory, PERIOD_END_HISTORY_RESOLUTION } from "../../plugins/builtin/ticker-detail/financials/period-end-history";
import { latestFinancialPeriodEnd } from "../../plugins/builtin/ticker-detail/financials/model";
import { oldestRatioPeriodEnd, periodEndClose, ratioStatements } from "../../plugins/builtin/ticker-detail/financials/ratios";
import { shotFinancialPeriod } from "./financial-ratio-shot";
import { loadReturnSeries } from "../../plugins/builtin/ticker-detail/data-panes/returns-history";
import { defaultReturnInterval, type ReturnRange } from "../../plugins/builtin/ticker-detail/data-panes/returns-model";
import type { ManualChartResolution } from "../../time-series/resolution";

const SHOT_PRICE_HISTORY_RANGE = "5Y" as const;
const FINANCIAL_ANALYSIS_PANE_ID = "financial-analysis";
const FINANCIAL_ANALYSIS_TEMPLATE_ID = "financial-analysis-pane";

/**
 * The saved row of the listing a pane function was given. A listing named by
 * its venue (0700:HKEX, or Z74 with --exchange SGX) that was saved under its
 * bare symbol on that venue is that row, keyed as named: the pane looks its
 * ticker up by the key it is bound to, and a row keyed 0700 would leave it
 * with no ticker at all. A bare row saved on another venue is another listing.
 */
export async function loadStoredShotTicker(context: MarketContext, symbol: string): Promise<TickerRecord | null> {
  const normalized = cleanTickerInput(symbol);
  const { symbol: bare, exchange } = parsePublicTickerKey(normalized);
  const named = await context.store.loadTicker(normalized);
  if (named || bare === normalized) return named;
  const saved = await context.store.loadTicker(bare);
  if (!saved) return null;
  if (!exchange) return saved;
  if (canonicalExchange(saved.metadata.exchange) !== canonicalExchange(exchange)) return null;
  return { ...saved, metadata: { ...saved.metadata, ticker: normalized } };
}

/**
 * A holding the pane can value without a quote: some position carries the
 * broker's own mark or market value. An option contract no quote covers stays
 * at that mark in the pane, so a failed quote lookup for it is not an error.
 */
export async function loadBrokerMarkedHolding(context: MarketContext, symbol: string): Promise<TickerRecord | null> {
  const ticker = await loadStoredShotTicker(context, symbol);
  const marked = ticker?.metadata.positions.some(({ shares, markPrice, marketValue }) => (
    shares !== 0 && (Number.isFinite(markPrice) || Number.isFinite(marketValue))
  ));
  return marked ? ticker : null;
}

export async function fetchTickerFinancials(
  context: MarketContext,
  symbol: string,
  datesChangeBasis = false,
): Promise<{
  tickerFile: TickerRecord | null;
  financials: TickerFinancials;
  instrument: { symbol: string; exchange?: string };
}> {
  const normalized = cleanTickerInput(symbol);
  const instrument = parsePublicTickerKey(normalized);
  const tickerFile = await loadStoredShotTicker(context, symbol);
  const exchange = instrument.exchange ?? tickerFile?.metadata.exchange ?? "";
  const financials = await context.dataProvider.getTickerFinancials(instrument.symbol, exchange,
    datesChangeBasis ? { datesChangeBasis } : undefined);
  return { tickerFile, financials, instrument: { symbol: instrument.symbol, ...(exchange ? { exchange } : {}) } };
}

export async function withShotPriceHistory(
  context: MarketContext,
  symbol: string,
  tickerFile: TickerRecord | null,
  financials: TickerFinancials,
  preserveAccessGate = false,
): Promise<TickerFinancials> {
  if (financials.priceHistory?.length) return financials;
  const instrument = parsePublicTickerKey(symbol);
  const exchange = instrument.exchange
    ?? tickerFile?.metadata.exchange
    ?? financials.quote?.listingExchangeName
    ?? financials.quote?.exchangeName
    ?? "";
  try {
    // The app backs ticker panes with its all-history weekly baseline. A 5Y
    // window starts after the 5Y return's baseline bar and left it blank.
    const priceHistory = context.dataProvider.getPriceHistoryForResolution
      ? await context.dataProvider.getPriceHistoryForResolution(instrument.symbol, exchange, "ALL", "1wk",
        toMarketDataContext({ symbol: instrument.symbol, exchange }))
      : await context.dataProvider.getPriceHistory(instrument.symbol, exchange, SHOT_PRICE_HISTORY_RANGE);
    return priceHistory.length > 0 ? { ...financials, priceHistory } : financials;
  } catch (error) {
    if (preserveAccessGate && isPriceHistoryLocked(error)) throw error;
    return financials;
  }
}

/**
 * SEAS reads monthly closes, and its Weekdays tab daily ones. Captured history
 * answers every request, so the weekly seed would stand in for them and price
 * each month at a week's close. The pane's own load fetches the shot tab's
 * cadence, tagged so no other cadence is answered. Beside monthly closes it
 * also reads a month of daily ones, which name the close the running month
 * runs to: those are returned as `daily`, for the capture to answer that
 * request with.
 */
export async function withShotSeasonalityHistory(
  context: MarketContext,
  instrument: InstrumentRef,
  resolved: ResolvedPaneFunction,
  financials: TickerFinancials,
): Promise<{ financials: TickerFinancials; daily: PricePoint[] }> {
  const cadence = resolved.options.tab === "weekdays" ? "daily" : "monthly";
  const history = await loadSeasonalityHistory({ instrument, cadence, forceRefresh: context.refresh }, context.dataProvider);
  if (history.error || history.stale) {
    throw new Error(`${instrument.symbol}: ${history.error ?? `${cadence} price history is stale`}`);
  }
  // The bars as served: the pane closes a continuous future's rolls itself, from its daily bars.
  return { financials: { ...financials, priceHistory: history.served.points, priceHistoryResolution: history.served.resolution },
    daily: history.served.daily ?? [] };
}

/**
 * RETURN reads bars of its interval over its range. Captured history answers
 * every request, so the weekly seed stood in for its hourly bars, and a 5D
 * window held none of them. The pane's own load fetches the bars it asks
 * for, tagged so no other cadence is answered.
 */
export async function withShotReturnHistory(
  context: MarketContext,
  instrument: InstrumentRef,
  exchange: string,
  resolved: ResolvedPaneFunction,
  financials: TickerFinancials,
): Promise<TickerFinancials> {
  const support = await Promise.resolve(context.dataProvider.getChartResolutionSupport?.(instrument.symbol, exchange) ?? [])
    .catch(logFailure("cli.pane-functions-data", "Read chart resolution support failed", []));
  const range = (resolved.options.range ?? "5D") as ReturnRange;
  const series = await loadReturnSeries(context.dataProvider, {
    symbol: instrument.symbol,
    exchange,
    range,
    resolution: (resolved.options.interval ?? defaultReturnInterval(range)) as ManualChartResolution,
    support,
    now: Date.now(),
    forceRefresh: context.refresh,
  });
  return { ...financials, priceHistory: series.points, priceHistoryResolution: series.resolution };
}

/** Correlation and relationship panes read daily returns at every range. */
export function readsDailyReturns(resolved: ResolvedPaneFunction): boolean {
  return resolved.capability.id === "return-correlation" || resolved.capability.id === "security-relationship";
}

/**
 * A range capture is weekly at 5Y and monthly at ALL. Captured history answers
 * the panes' daily request, so it would turn their daily returns into weekly or
 * monthly ones.
 */
export async function withShotDailyReturns(
  context: MarketContext,
  instrument: InstrumentRef,
  exchange: string,
  range: TimeRange,
  financials: TickerFinancials,
): Promise<TickerFinancials> {
  const priceHistory = await loadCorrelationHistory(context.dataProvider, instrument.symbol, exchange, range,
    { ...toMarketDataContext(instrument), ...(context.refresh ? { cacheMode: "refresh" as const } : {}) });
  return { ...financials, priceHistory, priceHistoryResolution: CORRELATION_HISTORY_RESOLUTION };
}

/**
 * Valuation prices each column at its period-end close and accepts only daily
 * bars. Captured history answers every request, so the weekly seed stood in
 * for them and every cell read "no price". The pane's own load fetches daily
 * closes back to its oldest column, tagged so no other cadence is answered.
 */
export async function withShotPeriodEndHistory(
  context: MarketContext,
  instrument: InstrumentRef,
  exchange: string,
  resolved: ResolvedPaneFunction,
  financials: TickerFinancials,
): Promise<TickerFinancials> {
  const statements = ratioStatements(financials, shotFinancialPeriod(resolved, financials));
  const oldest = oldestRatioPeriodEnd(statements);
  // Without statements the pane shows its empty state, which the shot reports.
  if (!oldest) return financials;
  const fail = (reason: string) => new Error(`${instrument.symbol}: ${reason}`);
  const priceHistory = await loadPeriodEndHistory(context.dataProvider, instrument.symbol, exchange, oldest,
    { ...toMarketDataContext(instrument), ...(context.refresh ? { cacheMode: "refresh" as const } : {}) })
    .catch((error: unknown) => { throw fail(error instanceof Error ? error.message : String(error)); });
  const last = priceHistory.reduce((latest, point) => Math.max(latest, new Date(point.date).getTime() || -Infinity), -Infinity);
  if (!Number.isFinite(last)) throw fail("daily price history is unavailable");
  const lastClose = new Date(last).toISOString().slice(0, 10);
  const newest = latestFinancialPeriodEnd(statements)!;
  if (lastClose < newest && periodEndClose(priceHistory, newest) === undefined) {
    throw fail(`daily price history is stale: the last close is ${lastClose}, before the ${newest} period end`);
  }
  return { ...financials, priceHistory, priceHistoryResolution: PERIOD_END_HISTORY_RESOLUTION };
}

export function isFinancialAnalysisFunction(resolved: ResolvedPaneFunction): boolean {
  if (resolved.pane.id === FINANCIAL_ANALYSIS_PANE_ID) return true;
  if (resolved.template?.id === FINANCIAL_ANALYSIS_TEMPLATE_ID) return true;
  return resolved.pane.id === LEGACY_TICKER_DETAIL_PANE_ID
    && resolved.instance.settings?.lockedTabId === "financials";
}

/**
 * The ticker a shot shows for a symbol that is not saved. Without a usable
 * quote (a thin US listing after the close), the listing comes from the quote
 * metadata kept when the quote was dropped, or else from asking the source
 * for it, so the pane still knows a US stock from a listing abroad. What no
 * source knows stays empty rather than guessed from the base currency.
 */
export async function createFallbackTicker(symbol: string, financials: TickerFinancials | null, context: MarketContext): Promise<TickerRecord> {
  const instrument = parsePublicTickerKey(symbol);
  const quote = financials?.quote;
  const known = quote ? quoteMetadataFromQuote(quote) : financials?.quoteMetadata;
  const listing = instrument.exchange || known?.listingExchangeName
    ? known
    : await context.dataProvider.getQuoteMetadata?.(instrument.symbol, "").catch(logFailure("cli.pane-functions-data", "Read screenshot quote metadata failed", null)) ?? known;
  const exchange = instrument.exchange ?? listing?.listingExchangeName ?? "";
  // A listing with no quote (a retired note: STPP) is named as `search` lists it, so the pane names it and its type.
  const searched = quote ? null : await searchedListingName(context, instrument.symbol, exchange);
  return {
    metadata: {
      // A listing key stays the key the pane is bound to (CAR:ASX), as a saved listing abroad is keyed.
      ticker: instrument.exchange ? symbol : instrument.symbol,
      exchange,
      currency: listing?.currency ?? "",
      name: quote?.name ?? searched ?? instrument.symbol,
      portfolios: [],
      watchlists: [],
      positions: [],
      custom: {},
      tags: [],
    },
  };
}

/** The name `search` lists a symbol's own row under, on `exchange` when one is known; null when no row is the symbol's. */
async function searchedListingName(context: MarketContext, symbol: string, exchange: string): Promise<string | null> {
  if (!context.dataProvider.search) return null;
  const rows = await context.dataProvider.search(symbol)
    .catch(logFailure("cli.pane-functions-data", "Search a listing with no quote failed", []));
  const own = rows.filter((row) => normalizeTickerSymbol(row.symbol) === normalizeTickerSymbol(symbol)
    && (!exchange || canonicalExchange(row.exchange) === canonicalExchange(exchange)));
  return own.length === 1 ? own[0]!.name?.trim() || null : null;
}

export function collectShotSymbols(resolved: ResolvedPaneFunction, rawArg: string): string[] {
  if (resolved.pane.id === CHART_COMPOSER_PANE_ID) {
    const spec = parseChartSpec(resolved.instance.settings?.chartSpec);
    if (spec) {
      return [...new Set(spec.series.flatMap((series) => (
        series.source.kind === "security"
          ? [publicTickerKey(series.source.instrument.symbol, series.source.instrument.exchange)]
          : []
      )).filter(Boolean))];
    }
  }
  // A text argument is a phrase, not a symbol, so it must never be looked up as one.
  const argIsTicker = argumentNamesTicker(resolved.template, resolved.headless, resolved.pane);
  let symbols = resolved.createOptions?.symbols?.length
    ? resolved.createOptions.symbols
    : [
      resolved.createOptions?.symbol
        ?? (argIsTicker ? normalizeTickerInput(null, cleanTickerInput(rawArg)) : null),
    ].filter((symbol): symbol is string => !!symbol);
  if (resolved.capability.id === "security-relationship" && symbols.length === 1) {
    symbols = [...symbols, "SPY"];
  }
  // Entries a ticker list keeps as typed (CORR's GEO:HORMUZ) are not tickers to fetch.
  const keep = resolved.template?.shortcut?.keepArgToken;
  return [...new Set(symbols.filter((symbol) => !keep?.(symbol)).map(cleanTickerInput).filter(Boolean))];
}
