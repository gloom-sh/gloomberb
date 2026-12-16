import type { FuturesCurvePayload } from "../../../../api-client/futures-curve";
import { getExtendedSessionDisplay, type ExtendedSession } from "../../../../market-data/market/status";
import { activeUsMarketSession, isAlwaysOpenExchange } from "../../../../market-data/market/freshness";
import { getPublishedUsEquitySession } from "../../../../market-data/published-us-sessions";
import { verifiedIndexCloseTime } from "../../../../market-data/quotes/freshness";
import type { OptionsChain, PricePoint, Quote } from "../../../../types/financials";
import { expiryIsoDate } from "../../../../utils/option-expiry";
import { zonedWallClockToUtcMs } from "../../../../utils/zoned-date-time";
import { formatReaderDayTime, readerClockZone, readerZoneLabel } from "../../../../utils/utc-time";
import { formatClockTime } from "../../../../utils/datetime-format";
import {
  EXTENDED_US_OPTIONS_CLOSE_MS,
  hasExtendedUsOptionsClose,
  isUsOptionsSessionOpen,
  latestClosedUsOptionsSession,
  type OptionsSessionInstrument,
} from "../../shared/volatility/live-session";
import { optionQuoteValuationTime } from "../vol-surface/model";

/** The underlying price and instant a chain's IV and Greeks are valued at (docs/research-data.md#greeks-spot-and-time). */
export interface OptionModelSpot {
  price: number;
  /** When the price was observed: the session's close, or the quote's own time. */
  observedAt: number;
  /** The instant time to expiry is measured from. */
  valuationTime: number;
  /** `close`: the regular session's official close; `last`: the latest price; `future`: expiry-matched VX future for VIX options. */
  basis: "close" | "last" | "future";
  /** The session the latest price is from, when it is not the regular one. */
  session: "pre-market" | "after hours" | "overnight" | null;
  /** Exchange-local New York date (`YYYY-MM-DD`) of the official close when `basis === "close"`. */
  sessionDate?: string;
  /** Matched futures contract symbol when `basis === "future"` (e.g. `VX/Z6`). */
  futureSymbol?: string;
  /** ISO expiry date matched or attempted for VIX options. */
  futureExpiry?: string;
  /** True when a VIX option expiry fell back to spot ^VIX because no expiry-matched VX future was available. */
  vixSpotFallback?: boolean;
}

/**
 * True for Cboe VIX index options. Standard VIX options and VX futures cash-settle to the
 * VIX special opening quotation (SOQ), so the expiry-matched VX future is the pricing reference
 * rather than cash spot ^VIX.
 */
export function isVixOptionUnderlying(symbol: string | null | undefined): boolean {
  return symbol?.trim().toUpperCase() === "^VIX";
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function parseSettlementDate(value: string | null | undefined): number {
  if (!value) return Number.NaN;
  const trimmed = value.trim();
  return ISO_DATE.test(trimmed) ? regularCloseTime("NYSE", trimmed) : Number.NaN;
}

function parseTradeTimestamp(value: string | null | undefined): number {
  if (!value) return Number.NaN;
  const trimmed = value.trim();
  if (!trimmed) return Number.NaN;
  return ISO_DATE.test(trimmed) ? regularCloseTime("NYSE", trimmed) : Date.parse(trimmed);
}

/**
 * The chain's own valuation instant, computed independently of whether a cash
 * underlying quote is present or fresh. Returns null when no chain or usable
 * chain timestamp is available.
 */
export function optionChainValuationTime(
  chain: (Pick<OptionsChain, "asOf" | "venue"> & { underlyingSymbol?: string }) | null | undefined,
  now: number,
  exchange?: string,
  instrument?: OptionsSessionInstrument | null,
): number | null {
  if (!chain) return null;
  const chainTime = chain.asOf ? Date.parse(chain.asOf) : Number.NaN;
  if (!Number.isFinite(chainTime)) return null;
  const alwaysOpen = Boolean(chain.venue) || (Boolean(exchange) && isAlwaysOpenExchange(exchange!));
  const sessionInstrument: OptionsSessionInstrument = {
    symbol: instrument?.symbol ?? chain.underlyingSymbol,
    exchange: instrument?.exchange ?? exchange,
    instrumentType: instrument?.instrumentType,
  };
  if (!alwaysOpen && !isUsOptionsSessionOpen(now, sessionInstrument)) {
    const closedSession = latestClosedUsOptionsSession(now, sessionInstrument);
    if (closedSession) {
      const chainDate = newYorkDate.format(chainTime);
      if (chainDate === closedSession.date && chainTime <= closedSession.close) return chainTime;
      if (chainTime < closedSession.open) return chainTime;
      return regularCloseTime(exchange, closedSession.date);
    }
  }
  return Math.min(chainTime, now);
}

/**
 * Resolves the valuation reference for ^VIX options: uses the expiry-matched Cboe VX future
 * only when its verified explicit expiration matches the option expiry, a finite independent
 * `chainValuationTime` is known for the chain itself, and the selected price carries its own
 * timestamp at or before that valuation instant. When the chain's own valuation timestamp is
 * unknown (null or non-finite), never falls back to `base.valuationTime` (which may come from
 * `now` or the cash close): returns cash spot ^VIX with `vixSpotFallback: true` (or null
 * when no cash quote is available).
 */
export function vixOptionModelSpot(
  base: OptionModelSpot | null,
  selectedExpiration: number | null,
  vxCurve: Pick<FuturesCurvePayload, "contracts" | "asOf" | "settlementDate"> | null | undefined,
  chainValuationTime: number | null,
): OptionModelSpot | null {
  const targetExpiry = selectedExpiration != null ? expiryIsoDate(selectedExpiration) : undefined;
  const independentTime = chainValuationTime != null && Number.isFinite(chainValuationTime) ? chainValuationTime : null;
  if (targetExpiry && independentTime != null && vxCurve?.contracts?.length) {
    // Only match on a verified explicit ISO expiration date; never infer expiry from lastTrade.
    const matched = vxCurve.contracts.find((contract) => {
      const explicitExpiry = contract.expiration?.trim();
      return Boolean(explicitExpiry && ISO_DATE.test(explicitExpiry) && explicitExpiry === targetExpiry);
    });
    const baseTime = base && Number.isFinite(base.valuationTime) ? base.valuationTime : null;
    const valuationTime = baseTime != null ? Math.min(baseTime, independentTime) : independentTime;
    if (matched) {
      const settlementAt = parseSettlementDate(vxCurve.settlementDate);
      const settlementCandidate = positive(matched.settlement) && Number.isFinite(settlementAt)
        && settlementAt <= valuationTime
        ? { price: matched.settlement, observedAt: settlementAt }
        : null;
      const tradeAt = parseTradeTimestamp(matched.asOf);
      const tradeCandidate = positive(matched.price) && Number.isFinite(tradeAt)
        && tradeAt <= valuationTime
        ? { price: matched.price, observedAt: tradeAt }
        : null;
      const preferSettlement = base?.basis === "close";
      const chosen = preferSettlement
        ? (settlementCandidate ?? tradeCandidate)
        : (tradeCandidate ?? settlementCandidate);
      if (chosen) {
        return {
          price: chosen.price,
          observedAt: chosen.observedAt,
          valuationTime,
          basis: "future",
          session: null,
          futureSymbol: matched.symbol,
          futureExpiry: targetExpiry,
        };
      }
    }
  }
  return base ? { ...base, vixSpotFallback: true, ...(targetExpiry ? { futureExpiry: targetExpiry } : {}) } : null;
}

const newYorkDate = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

function regularCloseTime(exchange: string | undefined, date: string): number {
  const session = getPublishedUsEquitySession(exchange || "NYSE", date);
  if (session?.kind === "session" && Number.isFinite(session.close)) return session.close;
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  return zonedWallClockToUtcMs("America/New_York", year, month, day, 16, 0, 0);
}

/** Previous US equity session date (`YYYY-MM-DD`) strictly before `date`, or null when outside the published calendar. */
function previousUsSessionDate(exchange: string | undefined, date: string): string | null {
  if (!ISO_DATE.test(date)) return null;
  const venue = exchange || "NYSE";
  let cursor = Date.parse(`${date}T12:00:00Z`);
  for (let step = 0; step < 10; step += 1) {
    cursor -= 86_400_000;
    const candidate = new Date(cursor).toISOString().slice(0, 10);
    const session = getPublishedUsEquitySession(venue, candidate);
    if (session?.kind === "session") return candidate;
    if (!session) {
      const weekday = new Date(cursor).getUTCDay();
      if (weekday !== 0 && weekday !== 6) return candidate;
    }
  }
  return null;
}

function dailyHistoryCloseOn(
  history: readonly Pick<PricePoint, "date" | "close" | "partial">[] | null | undefined,
  sessionDate: string | null | undefined,
): number | null {
  if (!history?.length || !sessionDate) return null;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const bar = history[index]!;
    if (bar.partial || !positive(bar.close)) continue;
    const time = bar.date instanceof Date ? bar.date.getTime() : Date.parse(String(bar.date));
    if (!Number.isFinite(time)) continue;
    // Date-only daily bars are stamped at 00:00 UTC (whose NY date is the prior calendar day);
    // use the NY exchange date only when the bar carries an intraday or close timestamp.
    const barDay = time % 86_400_000 === 0
      ? new Date(time).toISOString().slice(0, 10)
      : newYorkDate.format(time);
    if (barDay === sessionDate) return bar.close;
  }
  return null;
}

const EXTENDED_MARKET_STATES = new Set<Quote["marketState"]>(["PRE", "POST", "PREPRE", "POSTPOST"]);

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

/** The spot the chain is valued at; null without a matching underlying price. */
export function optionModelSpot(
  quote: Quote | null | undefined,
  chain: Pick<OptionsChain, "asOf" | "venue"> & { underlyingSymbol?: string } | null | undefined,
  now: number,
  exchange?: string,
  instrument?: OptionsSessionInstrument | null,
  dailyHistory?: readonly Pick<PricePoint, "date" | "close" | "partial">[] | null,
): OptionModelSpot | null {
  if (!quote || quote.stale === true || !positive(quote.price)) return null;
  const alwaysOpen = Boolean(chain?.venue) || (Boolean(exchange) && isAlwaysOpenExchange(exchange!));
  const sessionInstrument: OptionsSessionInstrument = {
    symbol: instrument?.symbol ?? chain?.underlyingSymbol ?? quote.symbol,
    exchange: instrument?.exchange ?? exchange ?? quote.listingExchangeName ?? quote.exchangeName,
    instrumentType: instrument?.instrumentType ?? quote.instrumentType,
  };
  const chainTime = chain?.asOf ? Date.parse(chain.asOf) : Number.NaN;
  const chainDate = Number.isFinite(chainTime) ? newYorkDate.format(chainTime) : null;
  if (!alwaysOpen && !isUsOptionsSessionOpen(now, sessionInstrument)) {
    const closedSession = latestClosedUsOptionsSession(now, sessionInstrument);
    const matchesClosingSession = (candidateDate: string | null | undefined): candidateDate is string => Boolean(
      candidateDate && (
        (chainDate === candidateDate && chainTime <= now)
        || (closedSession != null && candidateDate === closedSession.date
          && (!Number.isFinite(chainTime) || (chainTime >= closedSession.open && chainTime <= now)))
      ),
    );
    const resolvedClose = ((): { price: number; date: string } | null => {
      if (positive(quote.regularClose) && matchesClosingSession(quote.regularCloseSessionDate)) {
        return { price: quote.regularClose, date: quote.regularCloseSessionDate };
      }
      if (positive(quote.previousClose)) {
        if (matchesClosingSession(quote.previousCloseDate)) {
          return { price: quote.previousClose, date: quote.previousCloseDate };
        }
        if (!quote.previousCloseDate && !quote.previousCloseUndated && quote.changeSessionDate) {
          const prevSession = previousUsSessionDate(sessionInstrument.exchange ?? undefined, quote.changeSessionDate);
          if (matchesClosingSession(prevSession)) {
            return { price: quote.previousClose, date: prevSession };
          }
        }
      }
      const targetCloseDate = chainDate && chainTime <= now ? chainDate : closedSession?.date ?? null;
      const historyClose = dailyHistoryCloseOn(dailyHistory, targetCloseDate);
      if (historyClose != null && targetCloseDate) {
        return { price: historyClose, date: targetCloseDate };
      }
      return null;
    })();
    if (resolvedClose) {
      const observedAt = regularCloseTime(exchange, resolvedClose.date);
      const optionsCloseAt = closedSession?.date === resolvedClose.date
        ? closedSession.close
        : observedAt + (hasExtendedUsOptionsClose(sessionInstrument) ? EXTENDED_US_OPTIONS_CLOSE_MS : 0);
      // A snapshot stamped during the instrument's own options session (16:00 ET equities, 16:15 ET ETF/index)
      // keeps its exact timestamp; a weekend or post-close re-stamp aligns back to the closing session's close.
      const valuationTime = Number.isFinite(chainTime) && chainDate === resolvedClose.date
        && chainTime <= optionsCloseAt
        ? chainTime
        : observedAt;
      return { price: resolvedClose.price, observedAt, valuationTime, basis: "close", session: null, sessionDate: resolvedClose.date };
    }
    const latest = latestOptionSpot(quote);
    const quoteSessionDate = quote.regularCloseSessionDate ?? quote.changeSessionDate ?? null;
    // Outside the US options session, never mix an extended-hours underlying print (pre-market, after hours,
    // overnight) or a newer session's quote into closed option quotes.
    if (
      latest.session != null
      || EXTENDED_MARKET_STATES.has(quote.marketState)
      || (chainDate != null && quoteSessionDate != null && quoteSessionDate > chainDate)
    ) {
      return null;
    }
  }
  return { ...latestOptionSpot(quote), observedAt: positive(quote.lastUpdated) ? quote.lastUpdated : now,
    valuationTime: optionQuoteValuationTime(chain ?? {}, now), basis: "last" };
}

export function optionHeaderSpot(quote: Quote, modelSpot: OptionModelSpot | null, now: number): OptionModelSpot | null {
  const closeAt = quote.stale !== true ? verifiedIndexCloseTime(quote, now) : null;
  return closeAt == null ? modelSpot
    : { price: quote.price, observedAt: closeAt, valuationTime: closeAt, basis: "close", session: null };
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `Fri 9 Oct 2026` for a calendar date, YYYY-MM-DD. */
export function formatCalendarDay(date: string): string {
  const day = new Date(`${date}T00:00:00Z`);
  return `${WEEKDAYS[day.getUTCDay()]} ${day.getUTCDate()} ${MONTHS[day.getUTCMonth()]} ${day.getUTCFullYear()}`;
}

/** `Mon 12 Oct 2026 20:00 UTC`: when a spot was observed, on the reader's clock with its date, year and zone. */
export function formatSpotTime(time: number): string {
  return `${formatReaderDayTime({ time, dateOnly: false }, 0)} ${readerZoneLabel(time)}`;
}

type SpotStampInput = Pick<OptionModelSpot, "basis" | "session" | "observedAt" | "futureSymbol">;

/**
 * The stamp every options pane puts beside the spot it priced a chain with
 * (docs/research-data.md#greeks-spot-and-time): `close Tue 20 Oct` for the
 * official close of the session the chain was quoted in, `VX/Z6 future Fri 4 Dec`
 * for an expiry-matched VIX future, `pre-market Wed 21 Oct 2026 09:35 UTC`
 * on the reader's clock (`after hours`, `overnight`) for an extended-session print.
 * Null for the regular session's latest price, which the pane's live or
 * delayed status already dates.
 */
export function modelSpotStamp(spot: SpotStampInput): string | null {
  const dated = Number.isFinite(spot.observedAt);
  if (spot.basis === "future") {
    const label = `${spot.futureSymbol ?? "VX"} future`;
    return dated ? `${label} ${formatCalendarDay(newYorkDate.format(spot.observedAt))}` : label;
  }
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
  if (spot.basis === "future") return [`${spot.futureSymbol ?? "VX"} future`, "future"];
  if (spot.basis === "close") return ["close"];
  return [`${spot.session} ${formatClockTime(spot.observedAt, "", readerClockZone())} ${readerZoneLabel(spot.observedAt)}`, spot.session!];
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
