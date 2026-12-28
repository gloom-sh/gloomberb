import type { CloudQuotePayload } from "../../api-client/types";
import type { Quote } from "../../types/financials";
import { zonedDateTimeParts } from "../../utils/zoned-date-time";
import { isRegularSessionTime, quoteFeedDelayMinutes } from "../market/freshness";
import { quoteTradingDay } from "./day-range";
import { europeanLine } from "./europe-listings";

const MINUTE = 60_000;
// Allow the next completed minute time to arrive. Never roll forward a missing bar.
const VALID_FOR = MINUTE + 25_000;
type Line = NonNullable<ReturnType<typeof europeanLine>>;
type Minute = { price: number; end: number };

export function europeanTarget(key: string, exchange: string, home: Quote) {
  if (quoteFeedDelayMinutes(home) == null || home.marketState !== "REGULAR" || home.delisting ||
    home.stale || !(home.price > 0) || !Number.isFinite(home.price)) return null;
  const venue = home.listingExchangeName || home.exchangeName;
  if (!venue) return null;
  const line = europeanLine(key, exchange || venue, home.currency);
  if (!line) return null;
  const observed = europeanLine(home.symbol, venue, home.currency);
  return observed?.venue === line.venue && observed.symbol === line.symbol ? line : null;
}

export function europeanSession(venue: string, now: number): boolean {
  const { hour, minute } = zonedDateTimeParts(now, "Europe/London");
  const day = new Date(now).getUTCDay();
  const clock = hour * 60 + minute;
  return day > 0 && day < 6 && clock >= 8 * 60 && clock < 16 * 60 + 30
    && isRegularSessionTime(venue, now) !== false;
}

/** Local to Overview. Keep the listing's session and adjusted reference, never its delayed move or book. */
export function europeanOverviewQuote(home: Quote, minute: Minute): Quote {
  const { symbol, currency, instrumentType, listingExchangeName, exchangeName, providerId, previousClose } = home;
  const snapshot: Quote = {
    symbol, currency, instrumentType, listingExchangeName, exchangeName, providerId,
    price: minute.price, lastUpdated: minute.end, marketState: "REGULAR", dataSource: "snapshot",
    changeBasis: "none", change: 0, changePercent: 0,
  };
  const day = quoteTradingDay(snapshot);
  if (!day || day !== quoteTradingDay(home) || home.changeBasis ||
    previousClose == null || !Number.isFinite(previousClose) || previousClose <= 0) return snapshot;
  const change = minute.price - previousClose;
  return { ...snapshot, previousClose, changeSessionDate: day, sessionSplit: home.sessionSplit,
    changeBasis: undefined, change, changePercent: change / previousClose * 100 };
}

/** State for one visible listing only. The underlying home quote and order prices never change. */
export function europeanMinutes(line: Line) {
  let latest: Minute | undefined;
  let accepted: Minute | undefined;
  return {
    add(q: CloudQuotePayload, now: number, homePrice: number) {
      // The venue timestamps the start of the minute. Only show a completed bar.
      const end = q.lastUpdated + MINUTE;
      const venue = q.listingExchangeName || q.exchangeName;
      if (q.symbol !== line.symbol || (venue !== "CBOE" && venue !== "BCXE") ||
        q.currency !== line.currency || q.dataSource !== "live" || q.stale || q.marketState !== "REGULAR" ||
        !Number.isFinite(q.price) || q.price <= 0 ||
        !Number.isSafeInteger(end) || end % MINUTE !== 0 || end > now || now - end >= VALID_FOR ||
        (latest && end <= latest.end) || !europeanSession(line.venue, q.lastUpdated)) return;

      // A single off-market print can be far from the book. Require another
      // close near the new level or a return to the last accepted level.
      const near = (price: number) => Math.abs(q.price / price - 1) <= 0.01;
      const confirmed = latest && end - latest.end === MINUTE && near(latest.price);
      const anchor = accepted && end - accepted.end <= 2 * MINUTE ? accepted.price : homePrice;
      latest = { end, price: q.price };
      if (near(anchor) || confirmed) accepted = latest;
    },
    current(now: number, homeAt: number) {
      return accepted && accepted === latest && now >= accepted.end && now - accepted.end < VALID_FOR &&
        accepted.end > homeAt && europeanSession(line.venue, now) ? accepted : null;
    },
  };
}
