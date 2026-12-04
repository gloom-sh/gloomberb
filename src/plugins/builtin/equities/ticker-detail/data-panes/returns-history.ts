import { logFailure } from "../../../../../utils/log-failure";
import { fetchHistoryResult, InvalidHistoryResultError } from "../../../../../sources/history-result";
import { historyRetentionNotice, isHistoryRetentionError } from "../../../../../sources/history-retention";
import {
  CHART_RESOLUTION_STEP_MS,
  DEFAULT_CHART_RESOLUTION_SUPPORT,
  getChartResolutionLabel,
  getSupportedChartResolutionsForViewport,
  isIntradayResolution,
  type ChartResolutionSupport,
  type ManualChartResolution,
} from "../../../../../time-series/resolution";
import { priceWindowBarStart, type PriceWindow } from "../../../../../utils/price-window";
import type { DataProvider } from "../../../../../types/data-provider";
import type { PricePoint } from "../../../../../types/financials";
import { isRoundTheClockCoin } from "../../../../../utils/crypto-pair";
import { isCurrencyPairListing } from "../../../../../utils/fx-market-hours";
import { isAlwaysOpenExchange, latestRegularSessionClose } from "../../../../../market-data/market/freshness";
import { futuresSessionOpenMinute } from "../../../../../market-data/market/trading-sessions";
import { calendarBarStart } from "../../../../../time-series/chart-data";
import { newestClosedSession, newestSessionClose, withOfficialCloses } from "../../../../../time-series/official-close";
import {
  effectiveReturnResolution,
  endsAtLatestBar,
  latestBarTime,
  returnLookbackMs,
  returnRowsFrom,
  returnSupportRange,
  returnVisibleFrom,
  returnWindowEnd,
  returnWindowLookbackMs,
  type ReturnRange,
} from "./returns-model";

export interface ReturnSeries {
  points: PricePoint[];
  visibleFrom: number;
  visibleTo: number;
  coverageStart?: string;
  range: ReturnRange;
  resolution: ManualChartResolution;
  /** The market is shut: the local date of its last session, which the window ends at. */
  lastSession?: string;
  /** The venue whose sessions the window follows; empty when none is known. */
  venue: string;
  /** The local date of the newest session, closed but without its official close yet: its last bar ends on the last trade. */
  closingPrintPending?: string;
}

export interface ReturnSeriesRequest {
  symbol: string;
  exchange: string;
  range: ReturnRange;
  /** The chosen interval; a range it cannot cover loads the nearest coarser one. */
  resolution: ManualChartResolution;
  /** What the source serves; empty uses the default intervals. */
  support: readonly ChartResolutionSupport[];
  now: number;
  forceRefresh?: boolean;
  /** Dates in place of the range (`--from 2007 --to 2009`): every bar dated inside them. */
  window?: PriceWindow | null;
}

function historyErrorMessage(error: unknown, resolution: ManualChartResolution): Error {
  const label = getChartResolutionLabel(resolution);
  if (isHistoryRetentionError(error)) return new Error(historyRetentionNotice(error.retention, label, null));
  // The source answered at another cadence than asked: those bars are not this interval's returns.
  if (error instanceof InvalidHistoryResultError) return new Error(`${label} bars are unavailable for this ticker`);
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * The venue whose sessions set where the window ends: the one the ticker
 * names, else the listing its quote names, so a bare VTI ends at the NYSE
 * Arca close on a weekend, with the listing's currency when that was read.
 * A coin trades every day on its own calendar (CCC): its week ends on the
 * Sunday and its month on the 31st, as `history` dates them, never on a
 * weekday. A currency pair needs none.
 */
async function sessionVenue(provider: DataProvider, symbol: string, exchange: string): Promise<{ venue: string; currency?: string }> {
  if (isRoundTheClockCoin(symbol, exchange)) return { venue: exchange && isAlwaysOpenExchange(exchange) ? exchange : "CCC" };
  if (exchange || isCurrencyPairListing(symbol, exchange)) return { venue: exchange };
  try {
    const metadata = provider.getQuoteMetadata
      ? await provider.getQuoteMetadata(symbol, exchange)
      : await provider.getQuote(symbol, exchange);
    return { venue: metadata?.listingExchangeName ?? "", ...(metadata?.currency ? { currency: metadata.currency } : {}) };
  } catch (error) {
    return { venue: logFailure("ticker-detail.data-panes.returns-history", "Read return session venue failed", "")(error) };
  }
}

const DAY_MS = 86_400_000;

/**
 * Intraday bars with each closed session's last bar on its official close
 * (withOfficialCloses), so every total and the base they are measured from
 * are the closes `history` and CMP give, not the last trade before the
 * closing auction. Earlier sessions take their daily bar's close, dated by
 * the venue's local date; the newest closed session the close
 * newestSessionClose picks from the quote and its daily bar, or the note
 * that its print is to come. Daily and longer bars, futures (which settle
 * rather than close on a print) and listings without sessions are returned
 * as loaded.
 */
async function withSessionCloses(
  provider: DataProvider,
  target: { symbol: string; exchange: string; venue: string; currency?: string },
  interval: ManualChartResolution,
  points: PricePoint[],
  now: number,
  context: { cacheMode: "refresh" } | undefined,
): Promise<{ points: PricePoint[]; closingPrintPending?: string }> {
  const venue = target.venue || undefined;
  if (!isIntradayResolution(interval) || !points.length || futuresSessionOpenMinute(target.symbol, target.venue || target.exchange) != null
    || !latestRegularSessionClose(venue, now)) return { points };
  const newest = newestClosedSession(points, { venue, now });
  // Whole UTC days, so the same window asks the same read (and its cached copy) all day.
  const first = Math.floor(new Date(points[0]!.date).getTime() / DAY_MS) * DAY_MS - 2 * DAY_MS;
  const end = Math.floor(Math.min(now, new Date(points.at(-1)!.date).getTime() + DAY_MS) / DAY_MS) * DAY_MS + DAY_MS - 1;
  const [daily, quote] = await Promise.all([
    fetchHistoryResult(provider, target.symbol, target.exchange, { kind: "detail", start: new Date(first), end: new Date(end), interval: "1d" }, context)
      .catch(logFailure("ticker-detail.data-panes.returns-history", "Read the daily closes of a return window failed", null)),
    // Only the newest closed session needs the quote's word on its close.
    newest
      ? Promise.resolve(provider.getQuote(target.symbol, target.exchange, context))
        .catch(logFailure("ticker-detail.data-panes.returns-history", "Read the official close of a return window failed", null))
      : null,
  ]);
  const dailyCloses = new Map<string, number>();
  for (const bar of daily?.points ?? []) {
    const time = new Date(bar.date).getTime();
    if (!bar.partial && Number.isFinite(time) && Number.isFinite(bar.close) && bar.close > 0) {
      dailyCloses.set(calendarBarStart(time, "1d", venue), bar.close);
    }
  }
  const closes = new Map([...dailyCloses].filter(([date]) => date !== newest?.date));
  const decided = newest
    ? newestSessionClose(quote, { ...newest, venue, currency: target.currency ?? null, dailyClose: dailyCloses.get(newest.date) ?? null })
    : null;
  if (newest && decided && "close" in decided) closes.set(newest.date, decided.close);
  return {
    points: withOfficialCloses(points, closes, { venue, now }),
    ...(newest && decided && "pending" in decided ? { closingPrintPending: newest.date } : {}),
  };
}

/**
 * The bars of a return window and where it starts and ends, as RETURN, its
 * report and its capture all load them: the window ends now while the
 * market trades and at its last session's close while it is shut
 * (`returnWindowEnd`); the request reaches back far enough for the bar
 * before the window, which every return is measured from.
 */
export async function loadReturnSeries(provider: DataProvider, request: ReturnSeriesRequest): Promise<ReturnSeries> {
  if (request.window) return loadReturnWindow(provider, request, request.window);
  const { symbol, exchange, range, support, now } = request;
  const interval = effectiveReturnResolution(range, request.resolution, support);
  const { venue, currency } = await sessionVenue(provider, symbol, exchange);
  const windowEnd = returnWindowEnd({ symbol, exchange: venue }, now);
  const visibleFrom = returnVisibleFrom(range, interval, windowEnd.end, venue || undefined);
  const start = new Date(visibleFrom - returnLookbackMs(range, interval, support));
  const end = new Date(now);
  const context = request.forceRefresh ? { cacheMode: "refresh" as const } : undefined;
  let result;
  try {
    // Exact bounds first, then the interval's range history, as charts do
    // when a source keeps no bars for the exact window or failed to load it
    // (the range history may answer from a saved copy); the failure stands when that has none either.
    let detailFailure: unknown = null;
    result = await fetchHistoryResult(provider, symbol, exchange, { kind: "detail", start, end, interval }, context)
      .catch((error: unknown) => { detailFailure = error; return null; });
    if (!result?.points.length) {
      result = await fetchHistoryResult(provider, symbol, exchange, { kind: "resolution", range: returnSupportRange(range), resolution: interval }, context) ?? result;
    }
    if (!result?.points.length && detailFailure) throw detailFailure;
  } catch (error) {
    throw historyErrorMessage(error, interval);
  }
  if (!result) throw new Error("Price history unavailable");
  const latest = latestBarTime(result.points);
  const closed = await withSessionCloses(provider, { symbol, exchange, venue, currency }, interval, result.points, now, context);
  return {
    points: closed.points,
    ...(closed.closingPrintPending ? { closingPrintPending: closed.closingPrintPending } : {}),
    // A 1W to 5Y window's rows start after its base close, found among the bars by their session days.
    visibleFrom: endsAtLatestBar(range) && latest !== null && latest < windowEnd.end
      ? returnVisibleFrom(range, interval, latest, venue || undefined)
      : returnRowsFrom(result.points, range, interval, windowEnd.end, venue || undefined),
    visibleTo: now,
    ...(result.coverageStart ? { coverageStart: result.coverageStart } : {}),
    range,
    resolution: interval,
    ...(windowEnd.lastSession ? { lastSession: windowEnd.lastSession } : {}),
    venue,
  };
}

/**
 * The bars of a dated window and the one before it, in the chosen interval
 * when the window is short enough for it and else the nearest coarser one, as
 * a chart of those dates picks. A source that keeps no intraday bars that far
 * back (it serves none, or says how far back it keeps them) answers in daily
 * bars. A weekly or monthly window starts with the week or month its first
 * date falls in, as `history` does.
 */
async function loadReturnWindow(provider: DataProvider, request: ReturnSeriesRequest, window: PriceWindow): Promise<ReturnSeries> {
  const { symbol, exchange, support, now } = request;
  const first = Date.parse(`${window.from}T00:00:00Z`);
  const last = Date.parse(`${window.to}T23:59:59.999Z`);
  const available = getSupportedChartResolutionsForViewport("ALL", support.length > 0 ? support : DEFAULT_CHART_RESOLUTION_SUPPORT,
    { start: new Date(first), end: new Date(last) });
  const step = CHART_RESOLUTION_STEP_MS[request.resolution];
  let interval = available.includes(request.resolution) ? request.resolution
    : available.find((candidate) => CHART_RESOLUTION_STEP_MS[candidate] >= step) ?? available.at(-1) ?? "1d";
  const { venue, currency } = await sessionVenue(provider, symbol, exchange);
  const context = request.forceRefresh ? { cacheMode: "refresh" as const } : undefined;
  const load = async (resolution: ManualChartResolution) => {
    // A daily or longer bar is stamped at midnight UTC, so the window takes every bar from its first date's day, week or month on.
    const visibleFrom = isIntradayResolution(resolution) ? first : priceWindowBarStart(window.from, resolution) - 1;
    const result = await fetchHistoryResult(provider, symbol, exchange,
      { kind: "detail", start: new Date(visibleFrom - returnWindowLookbackMs(resolution)), end: new Date(Math.min(last, now)), interval: resolution }, context);
    return { result, visibleFrom };
  };
  let loaded: Awaited<ReturnType<typeof load>> | null = null;
  try {
    loaded = await load(interval);
  } catch (error) {
    // `1H history starts Oct 23, 2024`: a window before that is read in daily bars, which the report says it got.
    if (!isIntradayResolution(interval) || !isHistoryRetentionError(error)) throw historyErrorMessage(error, interval);
  }
  if (!loaded?.result?.points.length && isIntradayResolution(interval)) {
    interval = "1d";
    try {
      loaded = await load(interval);
    } catch (error) {
      throw historyErrorMessage(error, interval);
    }
  }
  if (!loaded?.result) throw new Error("Price history unavailable");
  const closed = await withSessionCloses(provider, { symbol, exchange, venue, currency }, interval, loaded.result.points, now, context);
  return {
    points: closed.points,
    ...(closed.closingPrintPending ? { closingPrintPending: closed.closingPrintPending } : {}),
    visibleFrom: loaded.visibleFrom,
    visibleTo: Math.min(last, now),
    ...(loaded.result.coverageStart ? { coverageStart: loaded.result.coverageStart } : {}),
    range: request.range,
    resolution: interval,
    venue,
  };
}
