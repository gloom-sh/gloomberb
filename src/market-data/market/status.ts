import type { MarketState, Quote } from "../../types/financials";
import { blendHex, colors, priceColor, type ThemeColors } from "../../theme/colors";
import { isFiniteNumber } from "../../utils/guards";
import { canonicalExchange, isKnownExchangeCode, isUsListingExchange, resolveExchangeTimeZone, usIndexPublisherMarket } from "../../utils/exchanges";
import { quoteTradingDay } from "../quotes/day-range";
import { awaitingFirstDelayedPrint, isQuoteBeforeLatestSession, isQuoteOnMiddayBreak } from "../quotes/freshness";
import { delistingLabel, delistingStateLabel } from "../quotes/delisting";
import { preMarketOpenOn, regularSessionCloseOn, venueSessionOnOrBefore } from "./freshness";
import { isOutsideFuturesProductHours } from "./futures-product-hours";
import { futuresWeekendClosure } from "./futures-week";
import { indexLevelMarketState } from "./index-level";
import { indexSessionVenue } from "./index-session-venues";
import { futuresSettlementTime } from "./session-close-note";

const CLOSED_CHANGE_MUTING_RATIO = 0.55;

export interface ActiveQuoteDisplay {
  price: number;
  change?: number;
  changePercent?: number;
}

/** Outside regular exchange hours: exchange pre-market/after-hours or US overnight ATS. */
export type ExtendedSession = "PRE" | "POST" | "OVERNIGHT";

export const EXTENDED_SESSION_LABELS: Record<ExtendedSession, string> = { PRE: "Pre-Market", POST: "After Hours", OVERNIGHT: "Overnight" };

const EXTENDED_SESSION_LINE_LABELS: Record<ExtendedSession, string> = { PRE: "Pre-Market", POST: "After-Hours", OVERNIGHT: "Overnight" };
export const EXTENDED_SESSION_MARKS: Record<ExtendedSession, string> = { PRE: "PM", POST: "AH", OVERNIGHT: "ON" };

export interface ExtendedSessionDisplay extends ActiveQuoteDisplay {
  session: ExtendedSession;
  /** True when price is a bid/ask midpoint rather than an executed trade. */
  mark?: true;
}

/** Label for an extended-hours row, appending "mid" when `display.mark` is set. */
export function extendedSessionLineLabel(display: ExtendedSessionDisplay, translate: (text: string) => string = (text) => text): string {
  const label = translate(EXTENDED_SESSION_LINE_LABELS[display.session]);
  return display.mark ? `${label} ${translate("mid")}` : label;
}

/** Display session state for status labels and dots: a venue's market state, plus its calendar midday break. */
export type QuoteSessionState = MarketState | "LUNCH";

export function marketStateLabel(state: QuoteSessionState): string {
  switch (state) {
    case "PRE": return "PRE-MKT";
    case "REGULAR": return "OPEN";
    case "LUNCH": return "LUNCH";
    case "POST": return "AFTER-HRS";
    case "PREPRE":
    case "POSTPOST":
    case "CLOSED": return "CLOSED";
  }
}

const STALE_SESSION_LABEL = "STALE";
const NO_TRADES_SESSION_LABEL = "NO TRADES";
const DAILY_CLOSE_SESSION_LABEL = "DAILY CLOSE";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const EXTENDED_BOOK_LABELS: Partial<Record<MarketState, string>> = { PRE: "pre-market book", POST: "after-hours book" };

/** Book qualifier when outside regular hours ("pre-market book", "after-hours book", or "last quote[, off-market]"); null in REGULAR/unknown. */
export function quoteBookSessionLabel(quote: Quote): string | null {
  const state = quote.marketState;
  if (!state || state === "REGULAR") return null;
  const label = EXTENDED_BOOK_LABELS[state] ?? "last quote";
  return label === "last quote" && offMarketBook(quote) ? `${label}, off-market` : label;
}

const OFF_MARKET_SHARE = 0.05;

/** True when bid or ask deviates >5% from last price on a closed market. */
function offMarketBook(quote: Pick<Quote, "price" | "bid" | "ask">): boolean {
  const last = quote.price;
  if (typeof last !== "number" || !Number.isFinite(last) || last <= 0) return false;
  return [quote.bid, quote.ask].some((side) =>
    typeof side === "number" && Number.isFinite(side) && side > 0 && Math.abs(side - last) / last > OFF_MARKET_SHARE);
}

function closeLabel(date: string): string {
  return `${WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()]} close`;
}

/** Effective market state accounting for midday breaks, futures weekend/product hours, delayed-feed opens, and index closes. */
function quoteMarketState(quote: Quote | null | undefined, now = Date.now()): QuoteSessionState | undefined {
  if (!quote) return undefined;
  if (isQuoteOnMiddayBreak(quote, now)) return "LUNCH";
  if (!quote.marketState && quote.priceBasis === "points" && (futuresWeekendClosure(quote.listingExchangeName || quote.exchangeName, now)
    || isOutsideFuturesProductHours(quote, now))) return "CLOSED";
  if (!quote.marketState) return awaitingFirstDelayedPrint(quote, now) ? "REGULAR" : undefined;
  if (futuresWeekendClosure(quote.listingExchangeName || quote.exchangeName, now)) return "CLOSED";
  if (isOutsideFuturesProductHours(quote, now)) return "CLOSED";
  // Delayed feeds can stay non-REGULAR briefly after the venue opens or reopens from lunch.
  if (quote.marketState !== "REGULAR" && awaitingFirstDelayedPrint(quote, now)) return "REGULAR";
  return indexLevelMarketState(quote);
}

/** Status-cell market label (`OPEN`, `CLOSED`, `STALE`, `Thu close`, delisting notice, etc.). */
export function quoteMarketStateLabel(quote: Quote | null | undefined, now = Date.now()): string | null {
  if (quote?.delisting) return delistingLabel(quote.delisting);
  if (quote?.nominalPrice) return NO_TRADES_SESSION_LABEL;
  if (quote?.dailyClose) return DAILY_CLOSE_SESSION_LABEL;
  const state = quoteMarketState(quote, now);
  if (!quote || !state) return null;
  if (isQuoteBeforeLatestSession(quote, now)) return STALE_SESSION_LABEL;
  const awaiting = preMarketCloseAwaitingPrint(quote);
  return awaiting ? closeLabel(awaiting.date) : marketStateLabel(state);
}

/** An extended session's column, named as marketStateLabel names its state. */
export function extendedSessionStateLabel(session: ExtendedSession): string {
  return session === "OVERNIGHT" ? "OVERNIGHT" : marketStateLabel(session);
}

export function marketStateColor(state: QuoteSessionState, palette: ThemeColors = colors): string {
  switch (state) {
    case "REGULAR": return palette.positive;
    case "PRE":
    case "POST":
    case "LUNCH": return palette.textBright;
    case "PREPRE":
    case "POSTPOST":
    case "CLOSED": return palette.textDim;
  }
}

export function marketStateDot(state?: QuoteSessionState): string {
  switch (state) {
    case "REGULAR":
      return "\u25CF";
    case "PRE":
    case "POST":
    case "LUNCH":
      return "\u25D0";
    case "CLOSED":
    case "PREPRE":
    case "POSTPOST":
      return "\u25CB";
    default:
      return "\u25CC";
  }
}

function isClosedMarketState(state?: MarketState): boolean {
  return state === "CLOSED" || state === "PREPRE" || state === "POSTPOST";
}

/** Overnight ATS display while the exchange is closed, measured against the completed regular close. */
function overnightSessionDisplay(quote: Quote): ExtendedSessionDisplay | null {
  const price = quote.overnightPrice;
  if (!isClosedMarketState(quote.marketState) || !isPositive(price)) return null;
  const mark = quote.overnightPriceKind === "mark" ? { mark: true as const } : {};
  const close = completedRegularClose(quote);
  if (close != null) {
    const change = price - close;
    return { session: "OVERNIGHT", price, change, changePercent: (change / close) * 100, ...mark };
  }
  return { session: "OVERNIGHT", price, change: quote.overnightChange, changePercent: quote.overnightChangePercent, ...mark };
}

/** Display session label for UI status cells (includes `OVERNIGHT`, `Thu close`, and full delisting text). */
export function quoteSessionLabel(quote: Quote | null | undefined, now = Date.now()): string | null {
  return sessionLabel(quote, now, true);
}

/** Fixed-enum session label for exports (`PRE-MKT`, `DELISTED`, `INACTIVE`, etc., never weekday close labels). */
export function quoteSessionStateLabel(quote: Quote | null | undefined, now = Date.now()): string | null {
  return sessionLabel(quote, now, false);
}

function sessionLabel(quote: Quote | null | undefined, now: number, standingClose: boolean): string | null {
  if (quote?.delisting) return standingClose ? delistingLabel(quote.delisting) : delistingStateLabel(quote.delisting);
  if (quote?.nominalPrice) return NO_TRADES_SESSION_LABEL;
  if (quote?.dailyClose) return DAILY_CLOSE_SESSION_LABEL;
  const state = quoteMarketState(quote, now);
  if (!quote || !state) return null;
  if (isQuoteBeforeLatestSession(quote, now)) return STALE_SESSION_LABEL;
  if (overnightSessionDisplay(quote)) return "OVERNIGHT";
  const awaiting = standingClose ? preMarketCloseAwaitingPrint(quote) : null;
  return awaiting ? closeLabel(awaiting.date) : marketStateLabel(state);
}

/** Color matching `quoteSessionLabel` (warning for stale/delisted/nominal/dailyClose, POST tone for overnight). */
export function quoteSessionColor(quote: Quote | null | undefined, palette: ThemeColors = colors, now = Date.now()): string {
  if (quote?.delisting || quote?.nominalPrice || quote?.dailyClose) return palette.warning;
  const state = quoteMarketState(quote, now);
  if (!quote || !state) return palette.textDim;
  if (isQuoteBeforeLatestSession(quote, now)) return palette.warning;
  if (overnightSessionDisplay(quote)) return marketStateColor("POST", palette);
  return marketStateColor(preMarketCloseAwaitingPrint(quote) ? "CLOSED" : state, palette);
}

/** Market state for the session indicator dot; undefined for delisted or stale quotes. */
export function quoteDotMarketState(quote: Quote | null | undefined, now = Date.now()): QuoteSessionState | undefined {
  return quote && !quote.delisting && !isQuoteBeforeLatestSession(quote, now) ? quoteMarketState(quote, now) : undefined;
}

/** Closed prices are final snapshots, so they should not look live or directional. */
export function marketPriceColor(change: number | undefined, state?: MarketState): string {
  return change == null || isClosedMarketState(state) ? colors.textDim : priceColor(change);
}

/** Preserve a closed session's direction while visually distinguishing it from a live move. */
export function marketChangeColor(change: number | undefined, state?: MarketState): string {
  if (change == null) return colors.textDim;
  const directionalColor = priceColor(change);
  if (!isClosedMarketState(state) || change === 0) return directionalColor;
  return blendHex(directionalColor, colors.textDim, CLOSED_CHANGE_MUTING_RATIO);
}

/** Canonical venue code (`EPA`, `JPX`, or US index market); preserves unknown venue strings verbatim. */
export function exchangeShortName(exchangeName?: string, fullExchangeName?: string): string {
  const name = exchangeName || fullExchangeName || "";
  const market = usIndexPublisherMarket(name);
  if (market) return market;
  return isKnownExchangeCode(name) ? canonicalExchange(name) : name;
}

/** The contribution that owns this field also owns the displayed price's listing. */
export function activeQuotePriceField(quote: Quote): "price" | "preMarketPrice" | "postMarketPrice" {
  if ((quote.marketState === "PRE" || quote.marketState === "PREPRE") && isPositive(quote.preMarketPrice)) return "preMarketPrice";
  if ((quote.marketState === "POST" || quote.marketState === "POSTPOST") && quote.postMarketPrice != null) return "postMarketPrice";
  return "price";
}

/** Active price and daily-reference change including extended hours; headlines with a separate extended row use `getRegularSessionDisplay`. */
export function getActiveQuoteDisplay(quote: Quote | null | undefined): ActiveQuoteDisplay | null {
  if (!quote) return null;
  const field = activeQuotePriceField(quote);
  if (field === "preMarketPrice") {
    return { price: quote.preMarketPrice!, change: quote.preMarketChange, changePercent: quote.preMarketChangePercent };
  }
  if (field === "postMarketPrice") {
    const extendedPrice = quote.postMarketPrice!;
    // Generic quote/day-P&L views use daily previousClose; extended-hours rows reference regularClose.
    const previousClose = quote.previousClose;
    const change = previousClose != null && Number.isFinite(previousClose) && previousClose > 0
      ? extendedPrice - previousClose : undefined;
    return { price: extendedPrice, change,
      changePercent: change != null ? (change / previousClose!) * 100 : undefined };
  }
  return { price: quote.price, change: quote.change, changePercent: quote.changePercent };
}

/** Returns a copy of `quote` with `display` written into the session slot read by `getActiveQuoteDisplay`. */
export function withActiveQuoteDisplay(quote: Quote, display: ActiveQuoteDisplay): Quote {
  if ((quote.marketState === "PRE" || quote.marketState === "PREPRE") && isPositive(quote.preMarketPrice)) {
    const close = isPositive(quote.previousClose) ? quote.previousClose : undefined;
    return {
      ...quote, preMarketPrice: display.price,
      preMarketChange: display.change ?? (close != null ? display.price - close : undefined),
      preMarketChangePercent: display.changePercent ?? (close != null ? ((display.price - close) / close) * 100 : undefined),
    };
  }
  if ((quote.marketState === "POST" || quote.marketState === "POSTPOST") && quote.postMarketPrice != null) {
    return { ...quote, postMarketPrice: display.price };
  }
  return { ...quote, price: display.price, change: display.change ?? Number.NaN, changePercent: display.changePercent ?? Number.NaN };
}

export interface SessionPriceDisplay extends ActiveQuoteDisplay {
  session?: ExtendedSession;
  mark?: true;
}

/** `getActiveQuoteDisplay` annotated with its extended session when the active price is a traded extended print. */
export function getLatestPrintDisplay(quote: Quote | null | undefined): SessionPriceDisplay | null {
  const latest = getActiveQuoteDisplay(quote);
  if (!latest || quote?.extendedSessionPrint === false) return latest;
  const extended = getExtendedSessionDisplay(quote);
  if (!extended || extended.price !== latest.price) return latest;
  return { ...latest, session: extended.session, ...(extended.mark ? { mark: true as const } : {}) };
}

/** Extended session label if `price` matches the quote's latest extended print; null otherwise. */
export function extendedPrintSession(quote: Quote | null | undefined, price: number | null | undefined): ExtendedSession | null {
  const latest = getLatestPrintDisplay(quote);
  return latest?.session && price != null && latest.price === price ? latest.session : null;
}

function isPositive(value: number | undefined): value is number {
  return isFiniteNumber(value) && value > 0;
}

interface CompletedRegularSession {
  close: number;
  /** The close's move from the session before it, when the quote reports it with the close. */
  reported: { change: number; changePercent: number } | null;
  /** The session's exchange-local date when the quote reports it with the close; otherwise the quote's own day. */
  date?: string;
  /** The quote is dated to the session after this one (sessionBeforeDeclaredDay): its previous close is this close. */
  ahead?: true;
}

function reportedRegularMove(quote: Quote, close: number): CompletedRegularSession["reported"] {
  const change = quote.regularChange;
  if (!isFiniteNumber(change)) return null;
  const reference = close - change;
  const changePercent = isFiniteNumber(quote.regularChangePercent)
    ? quote.regularChangePercent
    : isPositive(reference) ? (change / reference) * 100 : null;
  return changePercent == null ? null : { change, changePercent };
}

/** Exchange trading day for `quote`, rolling non-trading days back to the latest completed session. */
function quoteSessionDay(quote: Quote): string | null {
  const day = quoteTradingDay(quote);
  if (!day) return null;
  return venueSessionOnOrBefore(quote.listingExchangeName || quote.exchangeName, day) ?? day;
}

/**
 * The completed session a closed-market quote belongs to when it is dated to the session after it: a US
 * overnight print (20:00 to 04:00 New York) that a source dates to the session it trades into, observed
 * before that session's pre-market opened. Null for any other quote.
 */
function sessionBeforeDeclaredDay(quote: Quote): string | null {
  if (!isClosedMarketState(quote.marketState)) return null;
  const declared = quote.changeSessionDate;
  const exchange = quote.listingExchangeName || quote.exchangeName;
  const opened = declared ? preMarketOpenOn(exchange, declared) : null;
  if (opened == null || !Number.isFinite(quote.lastUpdated) || quote.lastUpdated >= opened) return null;
  return venueSessionOnOrBefore(exchange, new Date(opened - DAY_MS).toISOString().slice(0, 10));
}

/** Completed regular session close/move when outside REGULAR hours (including PRE before open); null in REGULAR. */
function completedRegularSession(quote: Quote): CompletedRegularSession | null {
  const state = quote.marketState;
  if (state == null || state === "REGULAR") return null;
  const close = quote.regularClose;
  if (isPositive(close)) {
    const closeDate = quote.regularCloseSessionDate;
    const reported = reportedRegularMove(quote, close);
    if (state === "PRE") {
      const today = quoteTradingDay(quote);
      return reported && closeDate && today && closeDate < today ? { close, reported, date: closeDate } : null;
    }
    // An overnight print dated to the session it trades into is still the completed session's.
    const ahead = closeDate ? sessionBeforeDeclaredDay(quote) : null;
    if (ahead && closeDate === ahead) return { close, reported, date: closeDate, ahead: true };
    if (closeDate ? closeDate === quoteSessionDay(quote) : state === "POST") {
      return closeDate ? { close, reported, date: closeDate } : { close, reported };
    }
  }
  if (state === "POST" && isFiniteNumber(quote.postMarketPrice) && isFiniteNumber(quote.postMarketChange)) {
    const derived = quote.postMarketPrice - quote.postMarketChange;
    if (derived > 0) return { close: derived, reported: null };
  }
  return null;
}

function completedRegularClose(quote: Quote): number | null {
  return completedRegularSession(quote)?.close ?? null;
}

function hasPreMarketPrint(quote: Quote, close: number, projected: boolean): boolean {
  const price = quote.preMarketPrice;
  if (!isPositive(price) || price === close) return false;
  return !(projected && price === quote.price);
}

/** Prior regular close date/timestamp when `marketState === "PRE"` has no traded pre-market print yet; null otherwise. */
function preMarketCloseAwaitingPrint(quote: Quote | null | undefined): { date: string; closedAt: number } | null {
  if (quote?.marketState !== "PRE" || quote.extendedSessionPrint === true) return null;
  const session = completedRegularSession(quote);
  const today = quoteTradingDay(quote);
  if (!session?.date || !today) return null;
  const exchange = quote.listingExchangeName || quote.exchangeName;
  const nonTradingDay = venueSessionOnOrBefore(exchange, today) !== today;
  const opened = nonTradingDay ? null : preMarketOpenOn(exchange, today);
  const carried = nonTradingDay || (opened != null && Number.isFinite(quote.lastUpdated) && quote.lastUpdated < opened);
  const saysNoTrade = quote.extendedSessionPrint === false;
  if (!saysNoTrade && !carried) return null;
  if (hasPreMarketPrint(quote, session.close, saysNoTrade && carried)) return null;
  const closedAt = regularSessionCloseOn(exchange, session.date);
  return closedAt == null ? null : { date: session.date, closedAt };
}

/** Observation timestamp for the headline price (capped to regular close once completed so extended prints do not advance it). */
export function quoteHeadlineTime(quote: Quote): number {
  const awaiting = preMarketCloseAwaitingPrint(quote);
  if (awaiting) return awaiting.closedAt;
  if (quote.delisting || !Number.isFinite(quote.lastUpdated)) return quote.lastUpdated;
  const exchange = quote.listingExchangeName || quote.exchangeName;
  // A future's settlement was set at its settlement time (gold's at 13:30 New York), hours before the session's last
  // trade the quote is stamped with.
  if (quote.futuresPriceKind === "settlement") {
    const settledAt = futuresSettlementTime(quote.symbol, exchange, quote.changeSessionDate);
    if (settledAt != null && settledAt < quote.lastUpdated) return settledAt;
  }
  const session = completedRegularSession(quote);
  const closeDay = session ? session.date ?? quoteSessionDay(quote) : null;
  const date = closeDay ?? (quote.marketState === "CLOSED" && !getExtendedSessionDisplay(quote) ? regularSessionDisplayDate(quote) : null);
  if (date) {
    const closedAt = regularSessionCloseOn(exchange, date);
    if (closedAt != null && quote.lastUpdated > closedAt) return closedAt;
  }
  return quote.lastUpdated;
}

/** Regular-session headline price and change, frozen at the completed regular close once regular hours end. */
export function getRegularSessionDisplay(quote: Quote | null | undefined): ActiveQuoteDisplay | null {
  if (!quote) return null;
  if (quote.delisting || quote.changeBasis === "none") return { price: quote.price };
  const session = completedRegularSession(quote);
  if (session == null) return { price: quote.price, change: quote.change, changePercent: quote.changePercent };
  const { close, reported } = session;
  if (reported) return { price: close, ...reported };
  // Dated past the session, the quote measures from that session's own close: its move is unknown.
  if (session.ahead) return { price: close };
  const reference = isPositive(quote.previousClose)
    ? quote.previousClose
    : isFiniteNumber(quote.change) && isPositive(quote.price - quote.change) ? quote.price - quote.change : null;
  if (reference == null) return { price: close };
  const change = close - reference;
  return { price: close, change, changePercent: (change / reference) * 100 };
}

/** Exchange-local session date (`YYYY-MM-DD`) for `getRegularSessionDisplay`, or null. */
export function regularSessionDisplayDate(quote: Quote | null | undefined): string | null {
  if (!quote) return null;
  return completedRegularSession(quote)?.date ?? quote.changeSessionDate ?? null;
}

/** Exchange-local date (`YYYY-MM-DD`) of the completed regular close held by the headline; null during live regular hours or delistings. */
export function headlineCloseDate(quote: Quote | null | undefined): string | null {
  if (!quote || quote.delisting || completedRegularClose(quote) == null) return null;
  const date = regularSessionDisplayDate(quote);
  return date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null;
}

function extendedSessionStart(quote: Quote, session: ExtendedSession): number | null {
  const exchange = quote.listingExchangeName || quote.exchangeName;
  const closeDay = completedRegularSession(quote)?.date;
  const closedAt = closeDay ? regularSessionCloseOn(exchange, closeDay) : null;
  const today = session === "PRE" && quote.marketState === "PRE" ? quoteTradingDay(quote) : null;
  const opened = today ? preMarketOpenOn(exchange, today) : null;
  return closedAt != null && opened != null ? Math.max(closedAt, opened) : closedAt ?? opened;
}

const DAY_MS = 86_400_000;

/** Observation timestamp of the active extended print; null if `lastUpdated` predates the extended session or is a date-only midnight stamp. */
export function extendedPrintTime(quote: Quote | null | undefined): number | null {
  const extended = quote ? getExtendedSessionDisplay(quote) : null;
  if (!quote || !extended) return null;
  const time = quote.lastUpdated;
  if (!Number.isFinite(time) || time <= 0) return null;
  const began = extendedSessionStart(quote, extended.session);
  if (began != null) return time >= began ? time : null;
  return time % DAY_MS === 0 ? null : time;
}

/** `getRegularSessionDisplay` only after the regular session has closed (including pre-market carrying prior close); null while open. */
export function getCompletedRegularSessionDisplay(quote: Quote | null | undefined): ActiveQuoteDisplay | null {
  return quote && completedRegularClose(quote) != null ? getRegularSessionDisplay(quote) : null;
}

/** Regular-session close for daily/weekly/monthly bars (never an extended print); null in pre-market without a known prior close. */
export function getRegularSessionBarClose(quote: Quote | null | undefined): { price: number; sessionDate: string | null } | null {
  if (!quote) return null;
  const state = quote.marketState;
  if (state == null || state === "REGULAR") return { price: quote.price, sessionDate: null };
  const session = completedRegularSession(quote);
  if (session) return { price: session.close, sessionDate: session.date ?? null };
  if (state === "PRE" || (state === "PREPRE" && quote.preMarketPrice != null)) return null;
  return { price: quote.price, sessionDate: null };
}

/** Regular-session move for columns labeled as regular-only; returns null for extended prints lacking a known regular close. */
export function regularSessionMove(quote: Quote | null | undefined, change: unknown): number | null {
  const known = quote && (!quote.marketState || quote.marketState === "REGULAR" || getCompletedRegularSessionDisplay(quote)
    || !venueHoldsExtendedSession(quote));
  return known && typeof change === "number" && Number.isFinite(change) ? change : null;
}

const OWN_SESSION_INSTRUMENT_TYPES = new Set(["FUTURE", "CRYPTOCURRENCY", "CURRENCY", "OPTION"]);

/** True for US venues, unknown venues, and futures/crypto/FX/options; false for known non-US equity venues (LSE, HKEX, JPX) with no extended session. */
function venueHoldsExtendedSession(quote: Quote): boolean {
  if (OWN_SESSION_INSTRUMENT_TYPES.has(quote.instrumentType?.toUpperCase() ?? "")) return true;
  const venue = indexSessionVenue(quote.symbol) ?? canonicalExchange(quote.listingExchangeName || quote.exchangeName);
  if (!venue || isUsListingExchange(venue)) return true;
  return !(isKnownExchangeCode(venue) && resolveExchangeTimeZone(venue));
}

/** Extended-hours (PRE/POST/OVERNIGHT) display measured from the prior regular close, or null if absent or unsupported on the venue. */
export function getExtendedSessionDisplay(quote: Quote | null | undefined): ExtendedSessionDisplay | null {
  if (!quote || quote.delisting || !venueHoldsExtendedSession(quote)) return null;
  const cashVix = quote.symbol.trim().toUpperCase() === "^VIX";
  const overnight = cashVix ? null : overnightSessionDisplay(quote);
  if (overnight) return overnight;
  const state = quote.marketState;
  if (state === "PRE" || state === "PREPRE") {
    // Nothing has traded in the pre-market: its figures are the close carried forward, no print.
    if (state === "PRE" && preMarketCloseAwaitingPrint(quote)) return null;
    // A pre-market price of 0 is no print.
    if (isPositive(quote.preMarketPrice)) {
      // Against the close the headline shows, so the two cannot disagree about it.
      const close = state === "PRE" ? completedRegularClose(quote) : null;
      if (close != null) {
        const change = quote.preMarketPrice - close;
        return { session: "PRE", price: quote.preMarketPrice, change, changePercent: (change / close) * 100 };
      }
      return { session: "PRE", price: quote.preMarketPrice, change: quote.preMarketChange, changePercent: quote.preMarketChangePercent };
    }
    if (state === "PRE") return null;
  }
  if (cashVix) return null;
  const close = completedRegularClose(quote);
  if (close == null) {
    return state === "POST" && isFiniteNumber(quote.postMarketPrice)
      ? { session: "POST", price: quote.postMarketPrice, change: quote.postMarketChange, changePercent: quote.postMarketChangePercent }
      : null;
  }
  const price = state === "POST" ? quote.postMarketPrice ?? quote.price : quote.price;
  // Once the session is over, a last print at the close means nothing traded after it.
  if (!isPositive(price) || (state !== "POST" && price === close)) return null;
  const change = price - close;
  return { session: "POST", price, change, changePercent: (change / close) * 100 };
}

/** Flat regular and extended session fields for reports and exports. */
export function getQuoteSessionFields(quote: Quote | null | undefined) {
  const headline = getRegularSessionDisplay(quote);
  const extended = getExtendedSessionDisplay(quote);
  return {
    price: headline?.price ?? null,
    change: headline?.change ?? null,
    changePercent: headline?.changePercent ?? null,
    extendedSession: extended?.session ?? null,
    extendedPrice: extended?.price ?? null,
    extendedChange: extended?.change ?? null,
    extendedChangePercent: extended?.changePercent ?? null,
  };
}

function getOpenExtendedSessionDisplay(quote: Quote | null | undefined): ExtendedSessionDisplay | null {
  if (!quote) return null;
  return quote.marketState === "PRE" || quote.marketState === "POST" ? getExtendedSessionDisplay(quote) : overnightSessionDisplay(quote);
}

/** Regular-session display only (live during REGULAR, completed close after, null outside if no regular close is known). */
export function getRegularSessionMoveDisplay(quote: Quote | null | undefined): ActiveQuoteDisplay | null {
  if (!quote) return null;
  if (quote.marketState == null || quote.marketState === "REGULAR") {
    return { price: quote.price, change: quote.change, changePercent: quote.changePercent };
  }
  return getCompletedRegularSessionDisplay(quote);
}

/** Active move for tile coloring: open extended session if active, else regular session. */
export function getSessionMoveDisplay(
  quote: Quote | null | undefined,
): (ActiveQuoteDisplay & { session?: ExtendedSession }) | null {
  return getOpenExtendedSessionDisplay(quote) ?? getRegularSessionDisplay(quote);
}

/** `getSessionMoveDisplay` falling back to regular session when extended hours have no trades yet or overnight is mark-only. */
export function getTradedSessionMoveDisplay(
  quote: Quote | null | undefined,
): (ActiveQuoteDisplay & { session?: ExtendedSession }) | null {
  return quote?.extendedSessionPrint === false || quote?.overnightPriceKind === "mark"
    ? getRegularSessionDisplay(quote)
    : getSessionMoveDisplay(quote);
}
