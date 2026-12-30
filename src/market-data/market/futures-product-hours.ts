import type { Quote } from "../../types/financials";
import { futuresListingVenue } from "../../utils/futures-generic";
import { zonedDateTimeParts, zonedWallClockToUtcMs } from "../../utils/zoned-date-time";
import { hasPublishedFuturesCalendar, isPublishedFuturesClosure } from "../published-futures-sessions";
import type { TradingWindow } from "./trading-sessions";
import { futuresSessionCloseAt, futuresTradingDayAt } from "./futures-week";
import { globexDayOpen } from "./globex-day";
import { getPublishedUsEquitySession } from "../published-us-sessions";

const MS_PER_DAY = 86_400_000;
const CHICAGO = "America/Chicago";
const NEW_YORK = "America/New_York";

/** One stretch of a trade date's trading, in minutes after local midnight. */
interface TradingStretch {
  open: number;
  close: number;
  evening?: true;
}

/** A product's hours: the venue whose calendar dates its trade dates, the zone its hours are kept in, and its stretches. */
interface ProductHours {
  venue: string;
  timeZone: string;
  stretches: readonly TradingStretch[];
}

const hm = (hours: number, minutes = 0) => hours * 60 + minutes;
const dayOnly = (venue: string, timeZone: string, open: number, close: number): ProductHours =>
  ({ venue, timeZone, stretches: [{ open, close }] });

/** CBOT grains and oilseeds: 19:00 to 07:45 Central from Sunday evening, a pause, then 08:30 to 13:20, Monday to Friday. */
const GRAINS: ProductHours = {
  venue: "CBT",
  timeZone: CHICAGO,
  stretches: [{ open: hm(19), close: hm(7, 45), evening: true }, { open: hm(8, 30), close: hm(13, 20) }],
};
/** CME livestock: 08:30 to 13:05 Central, Monday to Friday. */
const LIVESTOCK = dayOnly("CME", CHICAGO, hm(8, 30), hm(13, 5));

/**
 * Contracts whose regular hours are shorter than CME Globex's whole day (17:00 to 16:00 Central), by
 * root, as CME Group (cmegroup.com/trading-hours) and ICE Futures U.S. (ice.com, softs; trading-sessions.ts keeps their opens) publish them.
 */
const PRODUCT_HOURS: Readonly<Record<string, ProductHours>> = {
  ZC: GRAINS, ZS: GRAINS, ZW: GRAINS, ZM: GRAINS, ZL: GRAINS, KE: GRAINS, ZO: GRAINS, ZR: GRAINS,
  LE: LIVESTOCK, GF: LIVESTOCK, HE: LIVESTOCK,
  LBR: dayOnly("CME", CHICAGO, hm(9), hm(15, 5)),
  KC: dayOnly("NYB", NEW_YORK, hm(4, 15), hm(13, 30)),
  SB: dayOnly("NYB", NEW_YORK, hm(3, 30), hm(13)),
  CC: dayOnly("NYB", NEW_YORK, hm(4, 45), hm(13, 30)),
  OJ: dayOnly("NYB", NEW_YORK, hm(8), hm(14)),
  CT: { venue: "NYB", timeZone: NEW_YORK, stretches: [{ open: hm(21), close: hm(14, 20), evening: true }] },
};

const isoDay = (day: number) => new Date(day * MS_PER_DAY).toISOString().slice(0, 10);
const isWeekend = (day: number) => new Date(day * MS_PER_DAY).getUTCDay() % 6 === 0;

/** The trade date in days since the epoch, or null between trading stretches. */
function productTradeDay(hours: ProductHours, time: number) {
  const { year, month, day: localDay, hour, minute } = zonedDateTimeParts(time, hours.timeZone);
  const day = Date.UTC(year, month - 1, localDay) / MS_PER_DAY;
  const minutes = hour * 60 + minute;
  for (const stretch of hours.stretches) {
    const tradeDay = stretch.evening
      ? minutes >= stretch.open ? day + 1 : minutes < stretch.close ? day : null
      : minutes >= stretch.open && minutes < stretch.close ? day : null;
    if (tradeDay != null && !isWeekend(tradeDay)) return tradeDay;
  }
  return null;
}

/** A US holiday or early close, whose hours these products shorten or drop by notice. */
function isUsHolidayOrEarlyClose(date: string): boolean | null {
  const session = getPublishedUsEquitySession("NYSE", date);
  if (!session) return null;
  return session.kind === "closed" || zonedDateTimeParts(session.close, NEW_YORK).hour < 16;
}

/**
 * Whether a futures contract with its own shorter hours (grains and oilseeds, livestock, lumber, ICE
 * U.S. softs) is trading at `time`, by its product's clock and not by its quote: CBOT corn reopens at 19:00 Central on Sunday, two hours after CME Globex, coffee at 04:15 New York on Monday, and a quote of either can read REGULAR from Globex's reopen.
 */
export function futuresProductOpen(symbol: string | undefined, exchange: string | undefined, time: number): boolean | null {
  if (!symbol || !Number.isFinite(time)) return null;
  const root = futuresListingVenue(symbol, exchange)?.root;
  const hours = root ? PRODUCT_HOURS[root] : undefined;
  if (!hours) return null;
  const day = productTradeDay(hours, time);
  return day !== null ? hasRegularProductHours(hours, day) : false;
}

function hasRegularProductHours(hours: ProductHours, day: number): boolean | null {
  const tradeDate = isoDay(day);
  if (!hasPublishedFuturesCalendar(hours.venue, tradeDate)) return null;
  if (isPublishedFuturesClosure(hours.venue, tradeDate)) return false;
  return isUsHolidayOrEarlyClose(tradeDate) === false ? true : null;
}

/** The closing bell and any pause within a trading contract's session. Holiday hours vary by product, so require known hours. */
export function futuresTradingWindow(symbol: string, venue: string, time: number): TradingWindow | null {
  const root = futuresListingVenue(symbol, venue)?.root;
  const hours = root && PRODUCT_HOURS[root];
  if (!hours) {
    if (!globexDayOpen(venue, time)) return null;
    const day = futuresTradingDayAt(venue, time);
    const close = day && futuresSessionCloseAt(venue, day);
    return close ? { close } : null;
  }
  const day = productTradeDay(hours, time);
  if (day === null || !hasRegularProductHours(hours, day)) return null;
  const date = new Date(day * MS_PER_DAY);
  const at = (minutes: number) => zonedWallClockToUtcMs(hours.timeZone, date.getUTCFullYear(), date.getUTCMonth() + 1,
    date.getUTCDate(), Math.floor(minutes / 60), minutes % 60, 0);
  const [first, second] = hours.stretches;
  return {
    close: at(hours.stretches.at(-1)!.close),
    ...(first && second ? { pause: { start: at(first.close), end: at(second.open) } } : {}),
  };
}

/** Whether a quote's contract is shut by its product's own hours now (futuresProductOpen), whatever state the quote reports. */
export function isOutsideFuturesProductHours(quote: Pick<Quote, "symbol" | "listingExchangeName" | "exchangeName">, now: number): boolean {
  return futuresProductOpen(quote.symbol, quote.listingExchangeName || quote.exchangeName, now) === false;
}
