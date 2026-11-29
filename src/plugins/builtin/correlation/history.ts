import type { AssetDataProvider, MarketDataRequestContext } from "../../../types/data-provider";
import type { TimeRange } from "../../../time-series/range";
import type { ManualChartResolution } from "../../../time-series/resolution";
import { clipPriceHistoryToRange } from "../../../time-series/history-window";
import { DAY_SO_FAR_TEXT, verifiedUsDailyClose } from "../../../time-series/session-bar";
import { intradayQuoteMembership, isUsCashListing, liveQuoteObservation } from "../../../time-series/chart-data";
import { isAlwaysOpenExchange, isRegularSessionTime, latestRegularSessionClose, sessionCalendarTimeZone } from "../../../market-data/market/freshness";
import { barSessionDay, isIntradayDailyBar } from "../../../market-data/market/period-return";
import { globexDayOpen, globexPrintSession } from "../../../market-data/market/globex-day";
import { futuresProductOpen } from "../../../market-data/market/futures-product-hours";
import { fxTradingDay, isCurrencyPairListing, isFxMarketOpen } from "../../../utils/fx-market-hours";
import type { PricePoint, Quote } from "../../../types/financials";
import type { HeadlessPaneFreshness } from "../../../types/headless";
import { dailyCloseObservations } from "./compute";

/** Risk views need daily closes even when a chart preset defaults to intraday or weekly bars. */
export const CORRELATION_HISTORY_RESOLUTION: ManualChartResolution = "1d";

export async function loadCorrelationHistory(
  provider: AssetDataProvider, symbol: string, exchange: string, range: TimeRange,
  context?: MarketDataRequestContext,
) {
  const points = provider.getPriceHistoryForResolution
    ? await provider.getPriceHistoryForResolution(symbol, exchange, range, CORRELATION_HISTORY_RESOLUTION, context)
    : await provider.getPriceHistory(symbol, exchange, range, context);
  return clipPriceHistoryToRange(points, range);
}

interface CorrelationHistoryLeg {
  /** The listing as asked (`USDJPY=X`, `ES=F`), which says a pair or a future where its venue may not. */
  symbol?: string;
  exchange: string;
  points: PricePoint[];
  quote?: Quote | null;
}

const DAY_MS = 86_400_000;

/**
 * Whether the daily bar dated `day` is a session its venue still trades at
 * `now`, by the venue's own clock: a coin's UTC day, a currency pair's while
 * the FX week is open, a future's trade date while its hours run, a listing's
 * session before its close. A bar served `partial` stays flagged in a copy
 * read after its session ended (a Friday coin or pair read on Saturday), and
 * that is no day so far. Where no clock here can tell (a venue without a
 * calendar, a future on a US holiday or early close), a current quote that
 * says its session trades decides; null when nothing can.
 */
function dailyBarTrading(leg: CorrelationHistoryLeg, bar: PricePoint, day: string, now: number): boolean | null {
  const { exchange, quote } = leg;
  const symbol = quote?.symbol || leg.symbol;
  const today = new Date(now).toISOString().slice(0, 10);
  if (isAlwaysOpenExchange(exchange)) return day === today;
  if (isCurrencyPairListing(symbol, exchange)) return isFxMarketOpen(now) && (day === today || day === fxTradingDay(now));
  const futuresOpen = futuresProductOpen(symbol, exchange, now) ?? globexDayOpen(exchange, now);
  if (futuresOpen !== null) return futuresOpen && (day === today || day === globexPrintSession(exchange, now)?.tradeDate);
  if (sessionCalendarTimeZone(exchange) && latestRegularSessionClose(exchange, now)) {
    return isIntradayDailyBar(barSessionDay(new Date(bar.date).getTime(), exchange), exchange, now);
  }
  if (!quote) return null;
  if (quote.marketState === "REGULAR" && quote.lastUpdated >= Date.parse(`${day}T00:00:00Z`) && liveQuoteObservation(quote, now)) return true;
  return quote.marketState === "CLOSED" || quote.marketState === "POST" || quote.marketState === "POSTPOST" ? false : null;
}

/**
 * What a daily-close analysis says of `day`, the newest date it uses, and
 * when it is as of: a US cash close the quote verifies (its bell), a session
 * still trading (today so far, by its quote), a future's unsettled close, or
 * a bar flagged unfinished whose session has ended or cannot be placed, which
 * is not final and no day so far either. Null when every leg's bar for `day`
 * is a finished close.
 */
export function correlationBarFreshness(
  legs: readonly CorrelationHistoryLeg[],
  day: string | null | undefined,
  now = Date.now(),
): Pick<HeadlessPaneFreshness, "basis" | "note" | "asOf"> | null {
  if (!day) return null;
  const dayStart = Date.parse(`${day}T00:00:00Z`);
  const today = new Date(now).toISOString().slice(0, 10);
  const cashTime: number[] = [];
  const formingTime: number[] = [];
  let observations = 0, cashPriceOnly = false, forming = false, unconfirmed = false, unsettled = false, unfinished = false;
  for (const leg of legs) {
    const { exchange, points, quote } = leg;
    const bar = dailyCloseObservations(points).get(day);
    if (!bar) continue;
    observations++;
    const cash = isUsCashListing(exchange, quote?.instrumentType) && !quote?.symbol.startsWith("^");
    const verified = verifiedUsDailyClose(bar, quote, { now, venue: exchange });
    if (!bar.unsettled && verified?.close === bar.close) {
      cashTime.push(verified.time);
      cashPriceOnly ||= !!bar.partial || (bar.open == null && bar.high == null && bar.low == null && bar.volume == null);
      continue;
    }
    unsettled ||= !!bar.unsettled;
    if (!bar.partial) continue;
    if (cash ? day !== today || isRegularSessionTime(exchange, now) !== true : !dailyBarTrading(leg, bar, day, now)) {
      if (cash) unconfirmed = true;
      else unfinished = true;
    } else {
      forming = true;
      const time = quote && quote.price === bar.close ? intradayQuoteMembership(quote, exchange, false)?.time : undefined;
      if (time != null && time >= dayStart && time < dayStart + DAY_MS && time <= now) formingTime.push(time);
    }
  }
  const notes = [
    ...(forming ? [`the newest bar is ${DAY_SO_FAR_TEXT}`] : []),
    ...(unfinished ? ["the newest bar is not final"] : []),
    ...(unsettled ? ["the newest bar is not yet settled"] : []),
    ...(unconfirmed ? ["cash close unconfirmed"] : []),
    ...(cashPriceOnly ? ["regular-session close price verified (not full daily bars)"] : []),
  ];
  if (!notes.length) return null;
  const times = forming ? formingTime : observations === cashTime.length ? cashTime : [];
  return { basis: "daily bars", note: notes.join("; "), ...(times.length ? { asOf: new Date(Math.max(...times)).toISOString() } : {}) };
}

/** Below this many shared daily returns a correlation says why it has so few. */
const CORRELATION_EXPLAINED_RETURNS = 20;

interface CorrelationSide {
  label: string;
  /** Daily closes the side has in the range, contradictory bars left out. */
  closes: number;
}

/**
 * Why a pair has fewer than CORRELATION_EXPLAINED_RETURNS shared daily
 * returns: the side with no daily bars in the range, or, when both have bars,
 * how many each has. Null when there are enough.
 */
export function thinCorrelationNote(left: CorrelationSide, right: CorrelationSide, returns: number, range: string): string | null {
  if (returns >= CORRELATION_EXPLAINED_RETURNS) return null;
  const empty = [...new Set([left, right].filter((side) => side.closes === 0).map((side) => side.label))];
  if (empty.length > 0) return `${empty.join(" and ")} ${empty.length === 1 ? "has" : "have"} no daily bars in the ${range} range`;
  const bars = (count: number) => `${count} daily ${count === 1 ? "bar" : "bars"}`;
  const sides = left.label === right.label ? `${left.label} has ${bars(left.closes)}`
    : `${left.label} has ${bars(left.closes)} and ${right.label} ${bars(right.closes)}`;
  return `${sides} in the ${range} range; ${returns === 0 ? "no" : returns} daily ${returns === 1 ? "return falls" : "returns fall"} between dates both have`;
}

/** "3046:HKEX: 8 of 245 bars have contradictory prices in the source data; left out, as history leaves them blank", or null. */
export function contradictoryBarsNote(label: string, left: number, total: number): string | null {
  if (left <= 0) return null;
  return `${label}: ${left} of ${total} ${left === 1 && total === 1 ? "bar" : "bars"} ${left === 1 ? "has" : "have"} contradictory prices in the source data; left out, as history leaves them blank`;
}

export const CORRELATION_RETURN_BASIS = "Local-price close-to-close returns between shared UTC dates; cash distributions and FX conversion are excluded, and exchange closing times may differ.";
export const CORRELATION_PRICE_RETURN_NOTE = "Price returns · no distributions or FX";

export const GEO_CORRELATION_CHANGE_BASIS = "Map series (GEO:) use the change in daily value between the same shared UTC dates, because counts such as transits can be zero.";
