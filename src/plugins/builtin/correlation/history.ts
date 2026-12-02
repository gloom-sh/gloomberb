import type { AssetDataProvider, MarketDataRequestContext } from "../../../types/data-provider";
import type { TimeRange } from "../../../time-series/range";
import type { ManualChartResolution } from "../../../time-series/resolution";
import { clipPriceHistoryToRange } from "../../../time-series/history-window";
import { DAY_SO_FAR_TEXT } from "../../../time-series/session-bar";
import { dailyBarState, NOT_FINAL_TEXT, NOT_SETTLED_TEXT, VERIFIED_CLOSE_TEXT, type DailyBarListing } from "../../../time-series/daily-bar-state";
import { intradayQuoteMembership } from "../../../time-series/chart-data";
import { sessionCalendarTimeZone } from "../../../market-data/market/freshness";
import { barSessionDay } from "../../../market-data/market/period-return";
import { zonedDateKey } from "../../../utils/zoned-date-time";
import type { PricePoint } from "../../../types/financials";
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

interface CorrelationHistoryLeg extends DailyBarListing {
  exchange: string;
  points: PricePoint[];
}

const DAY_MS = 86_400_000;

/**
 * What a daily-close analysis says of `day`, the newest date it uses, and
 * when it is as of: a US cash close the quote verifies (its bell), a session
 * still trading (today so far, by its quote), a future's unsettled close, or
 * a bar flagged unfinished whose session has ended or cannot be placed, which
 * is not final and no day so far either (dailyBarState). Null when every
 * leg's bar for `day` is a finished close.
 */
export function correlationBarFreshness(
  legs: readonly CorrelationHistoryLeg[],
  day: string | null | undefined,
  now = Date.now(),
): Pick<HeadlessPaneFreshness, "basis" | "note" | "asOf"> | null {
  if (!day) return null;
  const dayStart = Date.parse(`${day}T00:00:00Z`);
  const cashTime: number[] = [];
  const formingTime: number[] = [];
  let observations = 0, cashPriceOnly = false, forming = false, unconfirmed = false, unsettled = false, unfinished = false;
  for (const leg of legs) {
    const { exchange, points, quote } = leg;
    const bar = dailyCloseObservations(points).get(day);
    if (!bar) continue;
    observations++;
    const state = dailyBarState(leg, bar, now);
    if (state.kind === "final" || state.kind === "verified-close") {
      if (state.verifiedAt != null) cashTime.push(state.verifiedAt);
      cashPriceOnly ||= state.kind === "verified-close";
    } else if (state.kind === "unsettled") {
      unsettled = true;
    } else if (state.kind === "not-final") {
      if (state.cash) unconfirmed = true;
      else unfinished = true;
    } else {
      forming = true;
      const time = quote && quote.price === bar.close ? intradayQuoteMembership(quote, exchange, false)?.time : undefined;
      if (time == null || !Number.isFinite(time) || time > now) continue;
      const venue = exchange || quote?.listingExchangeName || quote?.exchangeName;
      const sessionDay = barSessionDay(bar.date.getTime(), venue);
      const zone = sessionDay !== day ? sessionCalendarTimeZone(venue) : null;
      if (zone ? zonedDateKey(time, zone) === sessionDay : time >= dayStart && time < dayStart + DAY_MS) formingTime.push(time);
    }
  }
  const notes = [
    ...(forming ? [`the newest bar is ${DAY_SO_FAR_TEXT}`] : []),
    ...(unfinished ? [`the newest bar is ${NOT_FINAL_TEXT}`] : []),
    ...(unsettled ? [`the newest bar is ${NOT_SETTLED_TEXT}`] : []),
    ...(unconfirmed ? ["cash close unconfirmed"] : []),
    ...(cashPriceOnly ? [VERIFIED_CLOSE_TEXT] : []),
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
