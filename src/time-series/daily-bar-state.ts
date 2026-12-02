import type { Quote } from "../types/financials";
import { isAlwaysOpenExchange, isRegularSessionTime, latestRegularSessionClose, sessionCalendarTimeZone } from "../market-data/market/freshness";
import { barSessionDay, isIntradayDailyBar } from "../market-data/market/period-return";
import { globexDayOpen, globexPrintSession } from "../market-data/market/globex-day";
import { futuresProductOpen } from "../market-data/market/futures-product-hours";
import { fxTradingDay, isCurrencyPairListing, isFxMarketOpen } from "../utils/fx-market-hours";
import { isUsCashListing, liveQuoteObservation } from "./chart-data";
import { verifiedUsDailyClose } from "./session-bar";

/** A daily bar flagged unfinished whose session has ended, or cannot be placed: no day so far either. */
export const NOT_FINAL_TEXT = "not final";
/** A future's closed session whose settlement is not in yet: its close is the last trade. */
export const NOT_SETTLED_TEXT = "not yet settled";
/** A US cash bar whose close the quote verifies at the bell, with no verified open, high, low or volume beside it. */
export const VERIFIED_CLOSE_TEXT = "regular-session close price verified (not full daily bars)";

/** The listing a daily bar is of: what places its session on a clock, and the quote that can verify its close. */
export interface DailyBarListing {
  /** The listing as asked (`USDJPY=X`, `ES=F`), which says a pair or a future where its venue may not. */
  symbol?: string;
  /** The listing's venue; the quote's when left empty. */
  exchange?: string;
  quote?: Quote | null;
}

/** The parts of a daily bar its state is read from. */
export interface DailyBarFields {
  /** The bar's day: a timestamp, or a date as BT keys its sessions (`2026-11-27`), read as UTC. */
  date: Date | string;
  /** The original timestamp when `date` is a UTC key rather than the bar's timestamp. */
  sessionTimestamp?: number;
  close: number;
  partial?: boolean;
  unsettled?: boolean;
  open?: number | null;
  high?: number | null;
  low?: number | null;
  volume?: number | null;
}

/**
 * What a daily bar is at a time:
 * - `final`: a finished bar; `verifiedAt` is the bell when the quote verifies a US cash close.
 * - `verified-close`: a US cash bar flagged partial, or with no open, high, low or volume, whose close the quote
 *   verifies at the bell (verifiedUsDailyClose): a finished close, not a full daily bar.
 * - `day-so-far`: a bar flagged partial whose session still trades, by the venue's own clock.
 * - `not-final`: a bar flagged partial whose session has ended or cannot be placed; `cash` when it is a US cash
 *   bar, whose close is then unconfirmed.
 * - `unsettled`: a future's closed session whose settlement is not in yet.
 */
export type DailyBarState =
  | { kind: "final"; verifiedAt?: number }
  | { kind: "verified-close"; verifiedAt: number }
  | { kind: "day-so-far" }
  | { kind: "not-final"; cash: boolean }
  | { kind: "unsettled" };

function barTime(bar: Pick<DailyBarFields, "date" | "sessionTimestamp">): number {
  if (bar.sessionTimestamp !== undefined) return bar.sessionTimestamp;
  const date = bar.date as Date | string | number;
  return (date instanceof Date ? date : new Date(date)).getTime();
}

function listingVenue({ exchange, quote }: DailyBarListing): string {
  return exchange || quote?.listingExchangeName || quote?.exchangeName || "";
}

/** A US share or fund whose daily bar is its regular session's: not an index. */
function usCashListing(listing: DailyBarListing): boolean {
  const { quote } = listing;
  return isUsCashListing(listingVenue(listing), quote?.instrumentType) && !(quote?.symbol || listing.symbol || "").startsWith("^");
}

/**
 * Whether the daily bar dated `day` (its UTC date) is a session its venue
 * still trades at `now`, by the venue's own clock: a coin's UTC day, a
 * currency pair's while the FX week is open, a future's trade date while its
 * hours run, a US share's session before its close, any other listing's
 * session before its close. A bar served `partial` stays flagged in a copy
 * read after its session ended (a Friday coin or pair read on Saturday, a US
 * early close read on the weekend), and that is no day so far. Where no clock
 * here can tell (a venue without a calendar, a future on a US holiday or
 * early close), a current quote that says its session trades decides; null
 * when nothing can.
 */
function dailyBarTrading(listing: DailyBarListing, time: number, day: string, now: number): boolean | null {
  const { quote } = listing;
  const exchange = listingVenue(listing);
  const symbol = quote?.symbol || listing.symbol;
  const today = new Date(now).toISOString().slice(0, 10);
  if (usCashListing(listing)) return day === today && isRegularSessionTime(exchange, now) === true;
  if (isAlwaysOpenExchange(exchange)) return day === today;
  if (isCurrencyPairListing(symbol, exchange)) return isFxMarketOpen(now) && (day === today || day === fxTradingDay(now));
  const futuresOpen = futuresProductOpen(symbol, exchange, now) ?? globexDayOpen(exchange, now);
  if (futuresOpen !== null) return futuresOpen && (day === today || day === globexPrintSession(exchange, now)?.tradeDate);
  if (sessionCalendarTimeZone(exchange) && latestRegularSessionClose(exchange, now)) {
    return isIntradayDailyBar(barSessionDay(time, exchange), exchange, now);
  }
  if (!quote) return null;
  if (quote.marketState === "REGULAR" && quote.lastUpdated >= Date.parse(`${day}T00:00:00Z`) && liveQuoteObservation(quote, now)) return true;
  return quote.marketState === "CLOSED" || quote.marketState === "POST" || quote.marketState === "POSTPOST" ? false : null;
}

/**
 * What `bar` is at `now` (DailyBarState): the one reading GR, CORR and the
 * daily studies (HVG, BT, HIVG) share, so only the venue's own clock calls a
 * bar the day so far and only a quote that verifies a US cash close at the
 * bell makes an unfinished bar's close a finished one.
 */
export function dailyBarState(listing: DailyBarListing, bar: DailyBarFields, now: number): DailyBarState {
  const time = barTime(bar);
  const verified = bar.unsettled ? null : verifiedUsDailyClose({ date: new Date(time), close: bar.close }, listing.quote,
    { now, venue: listingVenue(listing) || undefined });
  if (verified && verified.close === bar.close) {
    const priceOnly = bar.partial === true || (bar.open == null && bar.high == null && bar.low == null && bar.volume == null);
    return priceOnly ? { kind: "verified-close", verifiedAt: verified.time } : { kind: "final", verifiedAt: verified.time };
  }
  const day = Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : null;
  if (bar.partial && day && dailyBarTrading(listing, time, day, now) === true) return { kind: "day-so-far" };
  if (bar.unsettled) return { kind: "unsettled" };
  if (bar.partial) return { kind: "not-final", cash: usCashListing(listing) };
  return { kind: "final" };
}

/**
 * What of a quote dailyBarState reads, as one string, so a pane recomputes a
 * study when its newest bar's reading can change (the session closes, the
 * regular close arrives, a new day's quote), not on every price tick.
 */
export function dailyBarQuoteKey(quote: Quote | null | undefined): string {
  if (!quote) return "";
  const day = Number.isFinite(quote.lastUpdated) ? new Date(quote.lastUpdated).toISOString().slice(0, 10) : "";
  return [quote.symbol, quote.marketState, quote.regularCloseSessionDate, quote.regularClose, quote.listingExchangeName,
    quote.exchangeName, quote.instrumentType, day].join("|");
}
