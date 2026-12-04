import { getExtendedSessionDisplay, type ExtendedSession } from "../../../market-data/market/status";
import { activeUsMarketSession } from "../../../market-data/market/freshness";
import { getPublishedUsEquitySession } from "../../../market-data/published-us-sessions";
import type { OptionsChain, Quote } from "../../../types/financials";
import { zonedWallClockToUtcMs } from "../../../utils/zoned-date-time";
import { localTimeSuffix } from "../../../utils/utc-time";
import { optionQuoteValuationTime } from "../vol-surface/model";

/**
 * The underlying price and instant a chain's IV and Greeks are valued at
 * (docs/research-data.md#greeks-spot-and-time). The chain's quotes and the
 * spot belong to one moment:
 *
 * - when the quote carries the official close of the regular session the
 *   chain's quotes were taken in (a chain from the close, read before the next
 *   open or early in it), that close, at the chain's time;
 * - otherwise the underlying's latest price, at the chain's time once its
 *   quotes are over an hour old (outside the session) and now while they are
 *   current.
 *
 * So a pre-market print never moves the delta of a chain still quoting the
 * last close.
 */
export interface OptionModelSpot {
  price: number;
  /** When the price was observed: the session's close, or the quote's own time. */
  observedAt: number;
  /** The instant time to expiry is measured from. */
  valuationTime: number;
  /** `close`: the regular session's official close; `last`: the latest price. */
  basis: "close" | "last";
  /** The session the latest price is from, when it is not the regular one. */
  session: "pre-market" | "after hours" | "overnight" | null;
}

const newYorkDate = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

function regularCloseTime(exchange: string | undefined, date: string): number {
  const session = getPublishedUsEquitySession(exchange || "NYSE", date);
  if (session?.kind === "session" && Number.isFinite(session.close)) return session.close;
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  return zonedWallClockToUtcMs("America/New_York", year, month, day, 16, 0, 0);
}

/** The session a quote's price is from when it is not the regular one; null in the regular session or when nothing traded outside it. */
export function extendedSession(quote: Quote): OptionModelSpot["session"] {
  return latestOptionSpot(quote).session;
}

export function latestOptionSpot(quote: Quote) {
  const display = quote.extendedSessionPrint !== false && quote.marketState !== "REGULAR" ? getExtendedSessionDisplay(quote) : null;
  return display && !display.mark
    ? { price: display.price, session: EXTENDED_SESSION_WORDS[display.session] }
    : { price: quote.price, session: null };
}

/** The spot the chain is valued at; null without a current underlying price. */
export function optionModelSpot(
  quote: Quote | null | undefined,
  chain: Pick<OptionsChain, "asOf"> | null | undefined,
  now: number,
  exchange?: string,
): OptionModelSpot | null {
  if (!quote || quote.stale === true || !positive(quote.price)) return null;
  const chainTime = chain?.asOf ? Date.parse(chain.asOf) : Number.NaN;
  const chainDate = Number.isFinite(chainTime) ? newYorkDate.format(chainTime) : null;
  if (chainDate && positive(quote.regularClose) && quote.regularCloseSessionDate === chainDate && chainTime <= now) {
    return { price: quote.regularClose, observedAt: regularCloseTime(exchange, chainDate), valuationTime: chainTime,
      basis: "close", session: null };
  }
  return { ...latestOptionSpot(quote), observedAt: positive(quote.lastUpdated) ? quote.lastUpdated : now,
    valuationTime: optionQuoteValuationTime(chain ?? {}, now), basis: "last" };
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `Fri 9 Oct` for a calendar date, YYYY-MM-DD. */
export function formatCalendarDay(date: string): string {
  const day = new Date(`${date}T00:00:00Z`);
  return `${WEEKDAYS[day.getUTCDay()]} ${day.getUTCDate()} ${MONTHS[day.getUTCMonth()]}`;
}

/** `Mon 12 Oct 20:00 UTC`, with the reader's clock beside it in CLI text when they set a zone (localTimeSuffix). */
export function formatSpotTime(time: number): string {
  const date = new Date(time);
  return `${WEEKDAYS[date.getUTCDay()]} ${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.toISOString().slice(11, 16)} UTC${localTimeSuffix(time)}`;
}

type SpotStampInput = Pick<OptionModelSpot, "basis" | "session" | "observedAt">;

/**
 * The stamp every options pane puts beside the spot it priced a chain with
 * (docs/research-data.md#greeks-spot-and-time): `close Tue 20 Oct` for the
 * official close of the session the chain was quoted in, `pre-market Wed 21
 * Oct 09:35 UTC` (`after hours`, `overnight`) for an extended-session print.
 * Null for the regular session's latest price, which the pane's live or
 * delayed status already dates.
 */
export function modelSpotStamp(spot: SpotStampInput): string | null {
  const dated = Number.isFinite(spot.observedAt);
  if (spot.basis === "close") return dated ? `close ${formatCalendarDay(newYorkDate.format(spot.observedAt))}` : "close";
  return spot.session && dated ? `${spot.session} ${formatSpotTime(spot.observedAt)}` : null;
}

/**
 * The stamp's shorter forms, longest first, for a figure with less room
 * (`StatItem.detailVariants`): `pre-market 09:35 UTC`, then `pre-market`;
 * `close`. Empty when there is no stamp.
 */
export function modelSpotStampVariants(spot: SpotStampInput): string[] {
  if (!modelSpotStamp(spot)) return [];
  if (spot.basis === "close") return ["close"];
  return [`${spot.session} ${new Date(spot.observedAt).toISOString().slice(11, 16)} UTC`, spot.session!];
}

/** The stamp where a report or footer always dates the spot: `last Wed 21 Oct 14:05 UTC` for the regular session's price. */
export function modelSpotLabel(spot: SpotStampInput): string {
  return modelSpotStamp(spot) ?? `last ${formatSpotTime(spot.observedAt)}`;
}

/**
 * A spot known only by its price and when it was observed, such as the one
 * Gloom Cloud prices dealer gamma at: the session that time falls in on the
 * listing's calendar. Pre-market from 04:00 New York to the open, after hours
 * for four hours from the close, overnight between; a day the calendar does
 * not know reads as the latest price.
 */
export function observedModelSpot(price: number, observedAt: number, exchange?: string): OptionModelSpot {
  const day = Number.isFinite(observedAt) ? getPublishedUsEquitySession(exchange || "NYSE", newYorkDate.format(observedAt)) : null;
  const active = day?.kind === "session" ? activeUsMarketSession(observedAt, exchange || "NYSE") : null;
  const session = active === "PRE" || active === "POST" ? EXTENDED_SESSION_WORDS[active]
    : day?.kind === "session" && active == null ? EXTENDED_SESSION_WORDS.OVERNIGHT : null;
  return { price, observedAt, valuationTime: observedAt, basis: "last", session };
}

const EXTENDED_SESSION_WORDS: Record<ExtendedSession, NonNullable<OptionModelSpot["session"]>> = {
  PRE: "pre-market", POST: "after hours", OVERNIGHT: "overnight",
};

/**
 * The underlying's extended-session print beside a spot priced at the close,
 * named by its session as the stamp names it: `pre-market 770.65`, `after
 * hours mid 771.10`. Null when the spot is not the close, nothing traded
 * outside the session, or the print is the spot.
 */
export function modelSpotExtendedPrint(
  quote: Quote | null | undefined,
  spot: Pick<OptionModelSpot, "basis" | "price">,
  format: (price: number) => string = formatModelSpotPrice,
): string | null {
  if (spot.basis !== "close") return null;
  const print = getExtendedSessionDisplay(quote);
  if (!print || !positive(print.price) || format(print.price) === format(spot.price)) return null;
  return `${EXTENDED_SESSION_WORDS[print.session]}${print.mark ? " mid" : ""} ${format(print.price)}`;
}

/**
 * Spot as every options pane writes it (OMON, OPX, OVDV): grouped, to the
 * cent, or to the tick it was quoted at below a dollar.
 */
export function formatModelSpotPrice(price: number): string {
  return price.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: price < 1 ? 4 : 2 });
}
