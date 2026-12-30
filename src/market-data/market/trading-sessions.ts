import { futuresListingVenue } from "../../utils/futures-generic";
import { canonicalExchange, isUsListingExchange } from "../../utils/exchanges";
import { zonedDateKey, zonedDateTimeParts, zonedWallClockToUtcMs } from "../../utils/zoned-date-time";
import { isRoundTheClockCoin } from "../../utils/crypto-pair";
import { isCurrencyPairListing, isFxMarketOpen, latestFxWeekClose } from "../../utils/fx-market-hours";
import {
  activeUsMarketSession, hasRegularCloseHour, isAlwaysOpenExchange, isRegularSessionTime, latestRegularSessionClose,
  latestRegularSessionOpen, middayBreakOn, regularSessionCloseOn, sessionCalendarTimeZone, usLateSessionCloseOn,
} from "./freshness";
import { futuresTradingWindow } from "./futures-product-hours";
import { DOLLAR_INDEX_SYMBOL, dollarIndexFeedWindow } from "./dollar-index-sessions";

const MS_PER_DAY = 24 * 60 * 60 * 1000;

interface SessionOpen {
  timeZone: string;
  /** Minutes after local midnight. */
  open: number;
  /** The session for each weekday opens the evening before it, Sunday for Monday. */
  overnight: boolean;
  /** A different open on Sunday evening. */
  sundayOpen?: number;
}

/** CME Group's Globex trading day opens at 17:00 Central the evening before (cmegroup.com/trading-hours). */
const GLOBEX: SessionOpen = { timeZone: "America/Chicago", open: 17 * 60, overnight: true };
const VENUE_OPENS: Readonly<Record<string, SessionOpen>> = { CME: GLOBEX, CBT: GLOBEX, NYM: GLOBEX, CMX: GLOBEX, CFE: GLOBEX };

/** ICE Futures U.S. regular trading hours, New York time (ice.com, September 2026), by contract root. */
const NEW_YORK = "America/New_York";
const ICE_US_OPENS: Readonly<Record<string, SessionOpen>> = {
  KC: { timeZone: NEW_YORK, open: 4 * 60 + 15, overnight: false },
  CC: { timeZone: NEW_YORK, open: 4 * 60 + 45, overnight: false },
  SB: { timeZone: NEW_YORK, open: 3 * 60 + 30, overnight: false },
  OJ: { timeZone: NEW_YORK, open: 8 * 60, overnight: false },
  CT: { timeZone: NEW_YORK, open: 21 * 60, overnight: true },
  DX: { timeZone: NEW_YORK, open: 20 * 60, overnight: true, sundayOpen: 18 * 60 },
};
/** Another ICE U.S. contract: 18:00, after every listed contract closes and before any opens. */
const ICE_US_BOUNDARY: SessionOpen = { timeZone: NEW_YORK, open: 18 * 60, overnight: true };

function futuresSessionOpen(symbol: string, exchange: string | undefined): SessionOpen | null {
  const listing = futuresListingVenue(symbol, exchange);
  if (!listing) return null;
  if (listing.venue === "NYB") return (listing.root && ICE_US_OPENS[listing.root]) || ICE_US_BOUNDARY;
  return VENUE_OPENS[listing.venue] ?? null;
}

function latestOpen(session: SessionOpen, time: number): number | null {
  const { year, month, day } = zonedDateTimeParts(time, session.timeZone);
  const today = Date.UTC(year, month - 1, day) / MS_PER_DAY;
  for (let offset = 0; offset <= 7; offset += 1) {
    const date = new Date((today - offset) * MS_PER_DAY);
    const weekday = date.getUTCDay();
    // Overnight sessions open Sunday to Thursday evenings; day sessions Monday to Friday.
    if (session.overnight ? weekday === 5 || weekday === 6 : weekday === 0 || weekday === 6) continue;
    const minutes = weekday === 0 && session.sundayOpen !== undefined ? session.sundayOpen : session.open;
    const open = zonedWallClockToUtcMs(session.timeZone, date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(),
      Math.floor(minutes / 60), minutes % 60, 0);
    if (open <= time) return open;
  }
  return null;
}

function sessionVenue(symbol: string | undefined, exchange: string | undefined): string | undefined {
  if (!symbol?.startsWith("^")) return exchange;
  const venue = canonicalExchange(exchange);
  if (/^(?:NASDAQ GIDS|SNP|DJI|WCB|CBOE(?: INDEX)?)$/.test(venue)
    || (!venue && /^\^(?:IXIC|GSPC|DJI|NDX|RUT|VIX|VXN|NYA|OEX|MID|SPX)$/.test(symbol))) return "NYSE";
  return exchange;
}

/**
 * When the trading session holding `time` opened: futures by their venue's published hours, other
 * listings by their regular session.
 */
export function latestTradingSessionOpen(symbol: string | undefined, exchange: string | undefined, time: number): number | null {
  if (!Number.isFinite(time)) return null;
  if (symbol?.trim().toUpperCase() === DOLLAR_INDEX_SYMBOL) return dollarIndexFeedWindow(time).sessionOpen;
  const futures = symbol || exchange ? futuresSessionOpen(symbol ?? "", exchange) : null;
  return futures ? latestOpen(futures, time) : latestRegularSessionOpen(sessionVenue(symbol, exchange), time);
}

/**
 * When a futures listing's sessions open, in minutes after local midnight: its source's minute and
 * hour bars start on the clock, not at the open, so a bar built from them must not straddle it.
 */
export function futuresSessionOpenMinute(symbol: string | undefined, exchange: string | undefined): number | null {
  // The cash index's 19:45, 18:00 and 09:30 starts all fit on quarter-hour bars.
  if (symbol?.trim().toUpperCase() === DOLLAR_INDEX_SYMBOL) return 15;
  const session = symbol || exchange ? futuresSessionOpen(symbol ?? "", exchange) : null;
  if (!session) return null;
  const gcd = (left: number, right: number): number => (right === 0 ? left : gcd(right, left % right));
  return session.sundayOpen === undefined ? session.open : gcd(session.open, session.sundayOpen);
}

/**
 * The zone a listing's intraday times read in: a futures venue's own clock (Chicago for CME Group, New
 * York for ICE U.S.), otherwise the venue's.
 */
export function listingTimeZone(symbol: string | undefined, exchange: string | undefined): string | null {
  const futures = symbol || exchange ? futuresSessionOpen(symbol ?? "", exchange) : null;
  if (futures) return futures.timeZone;
  const zone = sessionCalendarTimeZone(sessionVenue(symbol, exchange));
  return zone === "UTC" ? null : zone;
}

/** US pre-market trading opens at 04:00 New York time. */
const US_PRE_MARKET_OPEN_MINUTES = 4 * 60;

/**
 * Where a one-day chart of a listing starts: the open of the trading session holding its latest bar,
 * so a closed market, a weekend or a holiday shows the last session.
 */
export function latestSessionStart(
  symbol: string | undefined,
  exchange: string | undefined,
  latest: number,
  options: { extendedHours?: boolean } = {},
): number | null {
  const open = latestTradingSessionOpen(symbol, exchange, latest);
  if (open === null || !options.extendedHours || symbol?.startsWith("^") || !isUsListingExchange(exchange)
    || (symbol && futuresSessionOpen(symbol, exchange))) return open;
  const preMarket = (time: number) => {
    const { year, month, day } = zonedDateTimeParts(time, NEW_YORK);
    return zonedWallClockToUtcMs(NEW_YORK, year, month, day,
      Math.floor(US_PRE_MARKET_OPEN_MINUTES / 60), US_PRE_MARKET_OPEN_MINUTES % 60, 0);
  };
  const today = preMarket(latest);
  return today <= latest ? today : preMarket(open);
}

export interface TradingWindow {
  close: number;
  pause?: { start: number; end: number };
}

/** The session trading at `time`, or null in a break or without known hours. */
export function tradingWindow(symbol: string, exchange: string, time: number, extendedHours: boolean): TradingWindow | null {
  const midnight = (Math.floor(time / MS_PER_DAY) + 1) * MS_PER_DAY;
  if (isAlwaysOpenExchange(exchange) || isRoundTheClockCoin(symbol, exchange)) return { close: midnight };
  if (isCurrencyPairListing(symbol, exchange)) {
    if (!isFxMarketOpen(time)) return null;
    const friday = latestFxWeekClose(midnight);
    return { close: friday && friday > time ? friday : midnight };
  }
  const future = futuresListingVenue(symbol, exchange);
  if (future) return futuresTradingWindow(symbol, future.venue, time);
  const venue = sessionVenue(symbol, exchange);
  const zone = sessionCalendarTimeZone(venue);
  if (!zone || !hasRegularCloseHour(venue)) return null;
  const day = zonedDateKey(time, zone);
  if (extendedHours && !symbol.startsWith("^") && isUsListingExchange(venue)) {
    const close = activeUsMarketSession(time, venue) && usLateSessionCloseOn(venue, day);
    return close ? { close } : null;
  }
  if (!isRegularSessionTime(venue, time)) return null;
  const pause = middayBreakOn(venue, time);
  if (pause && time >= pause.start && time < pause.end) return null;
  const close = regularSessionCloseOn(venue, day);
  return close ? { close, pause: pause ?? undefined } : null;
}

/**
 * The close a session is measured from: the last bar before `start` that traded in the previous
 * session, its regular hours on a stock venue with known hours.
 */
export function priorSessionClose(
  bars: ReadonlyArray<{ time: number; close: number }>,
  start: number,
  symbol: string | undefined,
  exchange: string | undefined,
): number | null {
  const futures = !!(symbol || exchange) && futuresSessionOpen(symbol ?? "", exchange) !== null;
  const canonical = canonicalExchange(sessionVenue(symbol, exchange));
  const cnEquity = canonical === "SSE" || canonical === "SZSE";
  for (let index = bars.length - 1; index >= 0; index -= 1) {
    const bar = bars[index]!;
    if (!(bar.time < start) || !Number.isFinite(bar.close)) continue;
    if (futures || isRegularSessionTime(canonical, bar.time) !== false) return bar.close;
    // A print stamped at the end of the closing auction can be the session's close.
    if (cnEquity && latestRegularSessionClose(canonical, bar.time)?.close === bar.time) return bar.close;
  }
  return null;
}
