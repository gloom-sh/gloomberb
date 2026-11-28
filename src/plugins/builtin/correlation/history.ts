import type { AssetDataProvider, MarketDataRequestContext } from "../../../types/data-provider";
import type { TimeRange } from "../../../time-series/range";
import type { ManualChartResolution } from "../../../time-series/resolution";
import { clipPriceHistoryToRange } from "../../../time-series/history-window";
import { DAY_SO_FAR_TEXT, verifiedUsDailyClose } from "../../../time-series/session-bar";
import { intradayQuoteMembership, isUsCashListing } from "../../../time-series/chart-data";
import { isRegularSessionTime } from "../../../market-data/market/freshness";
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
  exchange: string;
  points: PricePoint[];
  quote?: Quote | null;
}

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
  let observations = 0, cashPriceOnly = false, forming = false, unconfirmed = false, unsettled = false;
  for (const { exchange, points, quote } of legs) {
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
    if (cash && (day !== today || isRegularSessionTime(exchange, now) !== true)) {
      unconfirmed = true;
    } else {
      forming = true;
      const time = quote && quote.price === bar.close ? intradayQuoteMembership(quote, exchange, false)?.time : undefined;
      if (time != null && time >= dayStart && time < dayStart + 86_400_000 && time <= now) formingTime.push(time);
    }
  }
  const notes = [
    ...(forming ? [`the newest bar is ${DAY_SO_FAR_TEXT}`] : []),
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
