import { isYieldIndexSymbol } from "../../tickers/index-roots";
import { classifyInstrumentType, kindFromListingSyntax } from "../../tickers/instrument-kind";
import { isPerpetualExchange } from "../../tickers/perpetual-listing";
import type { Quote } from "../../types/financials";
import { canonicalExchange } from "../../utils/exchanges";
import { isFiniteNumber } from "../../utils/guards";
import { formatUtcDayTime } from "../../utils/utc-time";
import { getLanguage, type AppLanguage } from "../../i18n";
import { fxPrintTradingDay } from "../../utils/fx-market-hours";
import { zonedDateKey } from "../../utils/zoned-date-time";
import { futuresChangeBasis, futuresQuoteMonth, futuresSettleText, isFuturesInstrument } from "../futures-contract";
import { quoteTradingDay } from "../quotes/day-range";
import { splitRatioText } from "../quotes/session-split";
import { hasPublishedSessionCalendar, isVenueTradingDay, latestRegularSessionOpen, previousPublishedSession, sessionCalendarTimeZone } from "./freshness";
import {
  EXTENDED_SESSION_MARKS,
  getActiveQuoteDisplay,
  getRegularSessionDisplay,
  regularSessionDisplayDate,
  type ExtendedSession,
} from "./status";

const DAY_MS = 86_400_000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * What a quote's day change is measured from, so every change line can say it: the close of a dated
 * session (a future's settlement or last trade), a previous close the venue's calendar cannot date, a coin's previous UTC day (its price at 00:00 UTC) or the last 24 hours.
 */
export type QuoteChangeBasis =
  | DatedChangeBasis
  | { kind: "session reference" | "ex-dividend reference"; date: string | null }
  | { kind: "previous close" }
  | {
    kind: "utc day";
    /**
     * The UTC day the move runs within, from its 00:00 (the quote's change
     * session, else its print's day): a print or stream tick read after the
     * next 00:00, before its source rolls, is still that day's move.
     */
    day?: string;
  }
  | { kind: "24h" };

/** A move from a dated session's close or settlement. */
interface DatedChangeBasis {
  kind: "close" | "settle";
  /** The exchange-local date of the session the move is measured from. */
  date: string;
  /** The venue, when its calendar dated the close. */
  venue?: string;
  /** Days of the venue's trading week it was closed between that session and the move's (holidays). */
  closed?: readonly string[];
  /** A split took effect in the move's session (Quote.sessionSplit): the close it is measured from is on the new share basis. */
  split?: { exDate: string; priceFactor: number };
}

export interface QuoteChangeBasisOptions {
  /**
   * Which move: the regular session a headline shows (getRegularSessionDisplay, the default), or the
   * latest print a position's day is valued at (getActiveQuoteDisplay), extended hours included.
   */
  session?: "regular" | "active";
  /** A future's contract terms, whose settlement names what its move is from. */
  terms?: Parameters<typeof futuresChangeBasis>[0];
  /** A cash distribution confirmed on the same TWSE listing. */
  exDividendDate?: string;
}

const dayBefore = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);

/**
 * The weekday before the one a move is dated to, Saturday and Sunday skipped:
 * a currency pair's week. A move dated on a weekend is Friday's, from Thursday.
 */
function weekdayBefore(date: string): string {
  let at = Date.parse(`${date}T00:00:00Z`);
  while (new Date(at).getUTCDay() % 6 === 0) at -= DAY_MS;
  at -= DAY_MS;
  while (new Date(at).getUTCDay() % 6 === 0) at -= DAY_MS;
  return new Date(at).toISOString().slice(0, 10);
}

function quoteVenue(quote: Quote): string {
  return canonicalExchange(quote.listingExchangeName || quote.exchangeName);
}

function isTwseStockQuote(quote: Quote | null | undefined): boolean {
  return !!quote && quoteVenue(quote) === "TWSE" && /^\d{4,6}[A-Z]?(?:\.TW|:TWSE)?$/i.test(quote.symbol);
}

export function twseQuoteSnapshotFields(quote: Quote | null | undefined) {
  if (!quote || !isTwseStockQuote(quote)) return null;
  return {
    sessionReferencePrice: quote.previousClose ?? null,
    sessionReferenceDate: changeBasisSessionDate(quote),
    volumeBasis: isFiniteNumber(quote.volume) ? "regular-session snapshot (not full-day volume)" : null,
    volumeAsOf: isFiniteNumber(quote.volume) && isFiniteNumber(quote.lastUpdated) && quote.lastUpdated > 0
      ? new Date(quote.lastUpdated).toISOString() : null,
  };
}

/**
 * The venue whose calendar an index's sessions follow, where its quote names
 * the index's publisher or feed instead of a venue: the Hang Seng family's
 * HKSE trades HKEX's days, the Nikkei 225's OSAKA JPX's, and the US
 * publishers' the US equity calendar. An index quoted under a venue (KRX, NSE,
 * SSE) is that venue's already.
 */
const INDEX_CALENDAR_VENUES: Readonly<Record<string, string>> = {
  HKSE: "HKEX",
  OSAKA: "JPX",
  SNP: "NYSE",
  DJI: "NYSE",
  "NASDAQ GIDS": "NASDAQ",
  "CBOE INDICES": "CBOE",
  "CHICAGO OPTIONS": "CBOE",
};

/** The venue whose published calendar dates the quote's sessions, and whose zone dates its daily bars. */
export function calendarVenue(quote: Quote): string {
  const venue = quoteVenue(quote);
  return (isIndexQuote(quote) && INDEX_CALENDAR_VENUES[venue]) || venue;
}

function isCurrencyPair(quote: Quote): boolean {
  return classifyInstrumentType(quote.instrumentType) === "currency"
    || kindFromListingSyntax(quote.symbol, quote.listingExchangeName || quote.exchangeName) === "currency";
}

/**
 * The trading day a quote describes (quoteTradingDay); for a currency pair,
 * whose venue has no clock, the FX trading day of its print, which turns at
 * 17:00 New York, so every pair on a board is dated alike. Null for a pair's
 * print made while FX is shut, which belongs to no trading day. An index
 * whose quote names no session is dated by its home venue (indexPrintSession).
 */
function tradingDayOf(quote: Quote): string | null {
  const day = quoteTradingDay(quote);
  if (day || !Number.isFinite(quote.lastUpdated) || quote.lastUpdated <= 0) return day;
  if (isIndexQuote(quote)) return indexPrintSession(quote);
  return isCurrencyPair(quote) ? fxPrintTradingDay(quote.lastUpdated) : null;
}

function isIndexQuote(quote: Quote): boolean {
  return classifyInstrumentType(quote.instrumentType) === "index" || kindFromListingSyntax(quote.symbol) === "index";
}

/**
 * One of Cboe's Treasury yield indices (^IRX, ^FVX, ^TNX, ^TYX): computed on
 * the bond market's days, whose holidays (Veterans Day, Columbus Day) the
 * equity calendar Cboe's venue follows does not have.
 */
function isCboeYieldIndex(quote: Quote): boolean {
  return isIndexQuote(quote) && isYieldIndexSymbol(quote.symbol);
}

/**
 * The session of the venue whose calendar an index follows (calendarVenue)
 * that its last print sits in: the print's date in that venue's zone, when
 * its published calendar has a session that day and the print came after it
 * opened. The S&P 500's closing print at 16:37 New York on Fri 6 Nov 2026 is
 * Friday's, so its move is from Thursday's close. A print before the day's
 * open, or on a day the calendar has no session for, names none. An index
 * on a venue with no published calendar, or on Cboe's, whose days are Cboe's
 * own, is dated by its own sessions (`ownIndexSession`); a Cboe yield index,
 * which skips the bond market's holidays, by none.
 */
function indexPrintSession(quote: Quote): string | null {
  const venue = calendarVenue(quote);
  // A Cboe index's days are Cboe's own: one with its own sessions (the Russell 2000, quoted under CHICAGO OPTIONS) is
  // dated by them; a yield index, which skips the bond market's holidays, is not dated here.
  if (venue === "CBOE") {
    const zone = isCboeYieldIndex(quote) ? null : quote.indexSession?.timeZone;
    const date = zone ? zonedDateKey(quote.lastUpdated, zone) : null;
    return date ? ownIndexSession(quote, date) : null;
  }
  const zone = sessionCalendarTimeZone(venue) ?? quote.indexSession?.timeZone;
  if (!zone) return null;
  const date = zonedDateKey(quote.lastUpdated, zone);
  if (!date) return null;
  if (!hasPublishedSessionCalendar(venue, date)) return ownIndexSession(quote, date);
  if (!isVenueTradingDay(venue, date)) return null;
  const open = latestRegularSessionOpen(venue, quote.lastUpdated);
  return open != null && zonedDateKey(open, zone) === date ? date : null;
}

/**
 * For an index whose venue publishes no calendar (the Euro Stoxx 50 and the
 * FTSE 100, quoted under their publishers' ZURICH and FTSE INDEX), the
 * session of the index's own calendar (indexSession) its print sits in: one
 * that opened on `date`, at or before the print. Null when none did.
 */
function ownIndexSession(quote: Quote, date: string): string | null {
  const session = quote.indexSession;
  if (!session?.timeZone) return null;
  const windows = [...session.regular, ...(session.current ? [session.current] : [])];
  return windows.some((window) => window.start <= quote.lastUpdated && zonedDateKey(window.start, session.timeZone) === date) ? date : null;
}

/** A coin on the spot crypto venue: its day is the UTC day. */
function isSpotCoin(quote: Quote): boolean {
  return quoteVenue(quote) === "CCC";
}

/**
 * The index session before the one a move is dated to, from the regular
 * sessions an index quote carries (indexSession): the latest one on or before
 * `date` is the move's (a quote read on a Saturday has Friday's), and the one
 * before that is what it moves from.
 */
function previousIndexSession(quote: Quote, date: string): string | null {
  const session = quote.indexSession;
  if (!session?.timeZone) return null;
  const windows = [...session.regular, ...(session.current ? [session.current] : [])];
  const days = [...new Set(windows.map((window) => zonedDateKey(window.start, session.timeZone)))]
    .filter((day) => day <= date)
    .sort();
  return days.length >= 2 ? days.at(-2)! : null;
}

/**
 * The session before the one a move is dated to: from the venue's published
 * calendar, with the closures in between (an index's, the venue whose days it
 * follows); otherwise for an index from its own sessions; for a currency pair
 * the weekday before; for any other listing the day its own daily closes date
 * its previous close to (`previousCloseDate`, PreviousCloseDates). A thin
 * listing's previous trade before the calendar's session is its own day, and
 * one whose closes cannot name it is left undated. A Cboe yield index is
 * dated by its own closes alone. Null when nothing dates it.
 */
function previousSession(quote: Quote, sessionDate: string): DatedChangeBasis | null {
  if (quote.previousCloseUndated) return null;
  const venue = calendarVenue(quote);
  const dated = quote.previousCloseDate && ISO_DATE.test(quote.previousCloseDate) && quote.previousCloseDate < sessionDate
    ? quote.previousCloseDate : null;
  // A yield index's days are the bond market's: only its own daily closes date it, never its venue's equity calendar.
  if (isCboeYieldIndex(quote)) return dated ? { kind: "close", date: dated } : null;
  const published = previousPublishedSession(venue, sessionDate);
  // A listing that did not trade in the calendar's session moves from its previous trade, an earlier day.
  if (published && dated && dated < published.date) return { kind: "close", date: dated, venue };
  if (published) return { kind: "close", date: published.date, venue, closed: published.closed };
  const index = previousIndexSession(quote, sessionDate);
  if (index) return { kind: "close", date: index };
  if (isCurrencyPair(quote)) return { kind: "close", date: weekdayBefore(sessionDate) };
  return dated ? { kind: "close", date: dated } : null;
}

/**
 * Whether something other than the listing's own daily closes dates every
 * move of the quote: a future's terms, a coin's UTC day, a perpetual's 24
 * hours, a currency pair's weekday, or its venue's calendar for the year of
 * `now`; never a Cboe yield index's, which its own closes date. A few
 * lookups, for a caller that runs on every tick before it asks
 * quoteChangeBasis.
 */
export function isChangeBasisDatedWithoutCloses(quote: Quote, now = Date.now()): boolean {
  if (isSpotCoin(quote) || isCurrencyPair(quote) || isFuturesInstrument(quote.symbol, quote.instrumentType)) return true;
  if (isPerpetualExchange(quote.listingExchangeName || quote.exchangeName)) return true;
  if (isCboeYieldIndex(quote)) return false;
  return hasPublishedSessionCalendar(calendarVenue(quote), new Date(now).toISOString().slice(0, 10));
}

/**
 * The exchange-local date of the session a quote's regular move is dated to,
 * the one `quoteChangeBasis` measures from the session before; null when
 * nothing dates it.
 */
export function changeBasisSessionDate(quote: Quote): string | null {
  const date = regularSessionDisplayDate(quote) ?? tradingDayOf(quote);
  return date && ISO_DATE.test(date) ? date : null;
}

/**
 * What the quote's move is measured from. A coin moves from its previous UTC
 * day's close, the price at 00:00 UTC, unless Gloom Cloud says it moves over
 * the last 24 hours; a perpetual always moves over 24 hours. A future's is the
 * settlement or trade its terms name, or the close of the trade date before
 * on its venue's holiday calendar (futuresChangeBasis). Anything else is
 * the close of the session before the move's, dated by the venue's calendar;
 * on a venue without one, by the listing's own daily closes once they were
 * read (PreviousCloseDates), and otherwise left undated, never guessed.
 * Null for a quote with no move: none reported, or a listing that no longer
 * trades.
 */
export function quoteChangeBasis(
  quote: Quote | null | undefined,
  { session = "regular", terms = null, exDividendDate }: QuoteChangeBasisOptions = {},
): QuoteChangeBasis | null {
  if (!quote || quote.delisting || quote.changeBasis === "none") return null;
  const display = session === "active" ? getActiveQuoteDisplay(quote) : getRegularSessionDisplay(quote);
  if (!display || !isFiniteNumber(display.change)) return null;
  if (quote.changeBasis === "24h" || isPerpetualExchange(quote.listingExchangeName || quote.exchangeName)) return { kind: "24h" };
  if (isSpotCoin(quote)) {
    const day = quote.changeSessionDate && ISO_DATE.test(quote.changeSessionDate) ? quote.changeSessionDate
      : isFiniteNumber(quote.lastUpdated) && quote.lastUpdated > 0 ? new Date(quote.lastUpdated).toISOString().slice(0, 10) : null;
    return day ? { kind: "utc day", day } : { kind: "utc day" };
  }
  const sessionDate = (session === "active" ? quote.changeSessionDate : regularSessionDisplayDate(quote)) ?? tradingDayOf(quote);
  if (isTwseStockQuote(quote)) {
    const date = sessionDate && ISO_DATE.test(sessionDate) ? sessionDate : null;
    return { kind: date && date === exDividendDate ? "ex-dividend reference" : "session reference", date };
  }
  if (isFuturesInstrument(quote.symbol, quote.instrumentType)) {
    const basis = futuresChangeBasis(terms ?? { settlement: null }, futuresMove(quote, display, sessionDate), quoteVenue(quote));
    // A move to measure again (futuresQuoteFromSettle does), or one nothing dates, names no session.
    if (!basis || basis.from != null) return { kind: "previous close" };
    // A settlement Gloom Cloud quotes moves from the session before's settlement, as the terms say where they are read.
    const settled = !terms && basis.kind === "close" && quote.futuresPriceKind === "settlement" && display.price === quote.price;
    return { kind: settled ? "settle" : basis.kind, date: basis.session };
  }
  if (!sessionDate || !ISO_DATE.test(sessionDate)) return { kind: "previous close" };
  const previous = previousSession(quote, sessionDate);
  if (!previous) return { kind: "previous close" };
  // The split of the move's own session is said beside it, on every surface.
  const split = quote.sessionSplit;
  return split?.exDate === sessionDate ? { ...previous, split: { exDate: split.exDate, priceFactor: split.priceFactor } } : previous;
}

/**
 * A futures move as futuresChangeBasis reads it: the print's own time when
 * the move shown is the latest print's (not a completed session's close), so
 * a print after the Globex reopen dates it, and the month the quote prices.
 */
function futuresMove(quote: Quote, display: { price: number; change?: number | null }, sessionDate: string | null) {
  const live = display.price === quote.price && Number.isFinite(quote.lastUpdated) && quote.lastUpdated > 0;
  return { ...display, sessionDate, tradedAt: live ? quote.lastUpdated : null, month: futuresQuoteMonth(quote) };
}

const roundMove = (value: number) => Math.round(value * 1e10) / 1e10;

/**
 * A futures quote whose move is measured again from the settlement of the
 * session before when the source measured it from something else, for the
 * same contract (futuresChangeBasis): that settlement becomes its previous
 * close, its session the date. Every surface that shows a futures move with
 * its terms (quote, ticker, the Overview, FUT and the portfolio) reads it
 * through this, so they never disagree. The move still covers one session;
 * a reference the terms cannot pair with that session's settlement, around a
 * roll or while they lag, is left as the source measured it. Any other quote
 * is returned as it is, as is one whose headline is a completed session's
 * close rather than its price.
 */
export function futuresQuoteFromSettle<Q extends Quote | null | undefined>(
  quote: Q,
  terms: QuoteChangeBasisOptions["terms"],
): Q {
  if (!quote || !terms || quote.delisting || quote.changeBasis === "none" || !isFuturesInstrument(quote.symbol, quote.instrumentType)) return quote;
  const display = getRegularSessionDisplay(quote);
  if (!display || display.price !== quote.price || display.change !== quote.change) return quote;
  const sessionDate = regularSessionDisplayDate(quote) ?? tradingDayOf(quote);
  const basis = futuresChangeBasis(terms, futuresMove(quote, display, sessionDate), quoteVenue(quote));
  if (basis?.from == null || !(basis.from > 0)) return quote;
  const change = roundMove(quote.price - basis.from);
  return { ...quote, change, changePercent: (change / basis.from) * 100, previousClose: basis.from, previousCloseDate: basis.session };
}

/**
 * A futures quote's Settle line, paired with its Change line: the settlement
 * is shown when it is of the session the move is measured from or a later one,
 * and reads `--` with that session when the terms have not caught up to it
 * (futuresSettleText), so the two lines never name different sessions.
 */
export function quoteSettleText(
  quote: Quote | null | undefined,
  terms: NonNullable<QuoteChangeBasisOptions["terms"]> & Parameters<typeof futuresSettleText>[0],
): string {
  const basis = quoteChangeBasis(quote, { terms });
  return futuresSettleText(terms, quote, basis && "date" in basis ? basis.date : null);
}

/**
 * The exchange-local date of `quote.previousClose`: the session before the
 * one the quote's change is declared for (changeSessionDate), the UTC day
 * before for a coin. Null when the quote has no previous close or nothing
 * dates it, and for a coin or perpetual measured over 24 hours.
 */
export function quotePreviousCloseDate(quote: Quote | null | undefined): string | null {
  if (!quote || !isFiniteNumber(quote.previousClose) || quote.changeBasis != null) return null;
  if (isTwseStockQuote(quote)) return null;
  if (isPerpetualExchange(quote.listingExchangeName || quote.exchangeName)) return null;
  const sessionDate = quote.changeSessionDate ?? tradingDayOf(quote);
  if (!sessionDate || !ISO_DATE.test(sessionDate)) return null;
  if (isSpotCoin(quote)) return dayBefore(sessionDate);
  if (isFuturesInstrument(quote.symbol, quote.instrumentType)) {
    return futuresChangeBasis({ settlement: null }, futuresMove(quote, { price: quote.price, change: 0 }, sessionDate), quoteVenue(quote))?.session ?? null;
  }
  return previousSession(quote, sessionDate)?.date ?? null;
}

/**
 * Whether the quote's print is older than what its move is measured from, so
 * the move, labelled as of now, is not one: a move over 24 hours whose print
 * is older than that, or a coin's undated move whose last print is before
 * today's 00:00 UTC. A move from a dated close is measured from the print's
 * own session, so it never is, nor is a coin's dated by its UTC day
 * (TUSD-USD's 29 Oct print read on 3 Nov is "since Thu 29 Oct 00:00 UTC").
 */
export function printPredatesChangeBasis(
  quote: Pick<Quote, "lastUpdated"> | null | undefined,
  basis: QuoteChangeBasis | null | undefined,
  now = Date.now(),
): boolean {
  const printed = quote?.lastUpdated;
  if (!basis || !isFiniteNumber(printed) || printed <= 0 || printed > now) return false;
  // A coin's move dated by its own UTC day says which day it is ("since Sat 5 Dec 00:00 UTC").
  if (basis.kind === "utc day") return !basis.day && printed < Math.floor(now / DAY_MS) * DAY_MS;
  if (basis.kind === "24h") return printed < now - DAY_MS;
  return false;
}

/** `Fri 16 Oct`, with the year when it is not `now`'s. */
export function sessionDay(date: string, now = Date.now(), language = getLanguage()): string {
  return formatUtcDayTime({ time: Date.parse(`${date}T00:00:00Z`), dateOnly: true }, now, language);
}

/**
 * The close a headline price is, by its session's day: "Tue 17 Nov close",
 * worded as the close a move is from ("vs Mon 16 Nov close"), so a report that
 * shows an after-hours print beside it dates the two apart (headlineCloseDate).
 */
export function closeDayLabel(date: string, now = Date.now(), language = getLanguage()): string {
  const close = language === "zh-CN" ? "收盘" : language === "zh-TW" ? "收盤" : "close";
  return `${sessionDay(date, now, language)} ${close}`;
}

/**
 * The words a change line ends with, the same on every surface: "vs Fri 16
 * Oct close", "vs Fri 16 Oct settle", "vs prev close", "since 00:00 UTC",
 * "24h".
 */
export function changeBasisLabel(basis: QuoteChangeBasis, now = Date.now(), language = getLanguage()): string {
  const chinese = language === "zh-CN" || language === "zh-TW";
  const compare = language === "zh-TW" ? "較" : "较";
  const settle = language === "zh-TW" ? "結算價" : "结算价";
  const reference = language === "zh-TW" ? "參考價" : "参考价";
  const exDividend = language === "zh-TW" ? "除息參考價" : "除息参考价";
  switch (basis.kind) {
    case "previous close":
      return chinese ? `${compare}${language === "zh-TW" ? "前一日收盤" : "前收盘"}` : "vs prev close";
    case "session reference":
    case "ex-dividend reference":
      if (!chinese) return `vs ${basis.date ? `${sessionDay(basis.date, now, language)} ` : ""}${basis.kind}`;
      return `${compare}${basis.date ? ` ${sessionDay(basis.date, now, language)} ` : ""}${basis.kind === "ex-dividend reference" ? exDividend : reference}`;
    case "utc day":
      // Read after the next 00:00 UTC, before its source rolls, the move is still the day before's, and says so.
      if (chinese) return basis.day && basis.day !== new Date(now).toISOString().slice(0, 10)
        ? `自 ${sessionDay(basis.day, now, language)} UTC 00:00 起` : "自 UTC 00:00 起";
      return basis.day && basis.day !== new Date(now).toISOString().slice(0, 10)
        ? `since ${sessionDay(basis.day, now, language)} 00:00 UTC` : "since 00:00 UTC";
    case "24h":
      return chinese ? (language === "zh-TW" ? "近24小時" : "近24小时") : "24h";
    case "close":
      return `${chinese ? compare : "vs"} ${closeDayLabel(basis.date, now, language)}`;
    case "settle":
      if (!chinese) return `vs ${sessionDay(basis.date, now, language)} ${basis.kind}`;
      return `${compare} ${sessionDay(basis.date, now, language)} ${settle}`;
  }
}

/**
 * What a reader needs beside the close a move is measured from: a split in
 * the move's session, "3-for-1 split Thu 5 Nov, close adjusted" (the close is
 * on the new share basis), and the days a venue was closed since that close,
 * "HKEX closed Mon 19 Oct, holiday"; three or more read as a span, "TWSE
 * closed Thu 12 Feb to Fri 20 Feb, holidays". Null when there is neither.
 */
export function changeBasisNote(basis: QuoteChangeBasis | null | undefined, now = Date.now(), language = getLanguage()): string | null {
  const chinese = language === "zh-CN" || language === "zh-TW";
  const closedAt = language === "zh-TW" ? "於" : "于";
  const holiday = language === "zh-TW" ? "假日" : "节假日";
  if (basis?.kind === "ex-dividend reference") return chinese
    ? (language === "zh-TW" ? "TWSE 的除息參考價不是前一日收盤價。" : "TWSE 的除息参考价不是前一日收盘价。")
    : "The TWSE ex-dividend reference is not the previous close.";
  if (basis?.kind === "session reference") return chinese
    ? (language === "zh-TW" ? "TWSE 在這些日期使用除息或除權參考價，不是前一日收盤價。" : "TWSE 在这些日期使用除息或除权参考价，而不是前一日收盘价。")
    : "TWSE uses the ex-dividend or ex-rights reference on those dates, not the previous close.";
  if (!basis || basis.kind !== "close") return null;
  const notes: string[] = [];
  const ratio = basis.split ? splitRatioText(basis.split.priceFactor) : null;
  if (basis.split && ratio) {
    const splitDay = sessionDay(basis.split.exDate, now, language);
    // The source ratio is after-for-before. Chinese names the original shares first.
    const split = ratio.replace(/^(\d+)-for-(\d+)( reverse)?$/, (_, after, before, reverse) =>
      `${before}${reverse ? "合" : "拆"}${after}`);
    notes.push(chinese
      ? `${split}，${splitDay}，${language === "zh-TW" ? "收盤價已調整" : "收盘价已调整"}`
      : `${ratio} split ${splitDay}, close adjusted`);
  }
  if (basis.venue && basis.closed?.length) {
    const days = basis.closed.map((date) => sessionDay(date, now, language));
    const span = days.length === 1 ? days[0] : chinese
      ? days.length === 2 ? `${days[0]}至${days[1]}` : `${days[0]}至${days.at(-1)}`
      : days.length === 2 ? `${days[0]} and ${days[1]}` : `${days[0]} to ${days.at(-1)}`;
    notes.push(chinese
      ? `${basis.venue} ${closedAt} ${span} 休市（${holiday}）`
      : `${basis.venue} closed ${span}, ${days.length === 1 ? "holiday" : "holidays"}`);
  }
  return notes.length ? notes.join("; ") : null;
}

/** What several moves summed into one (a portfolio's day) are measured from, when they say. */
const MIXED_CHANGE_BASIS_LABEL = "vs mixed closes";

/**
 * The label of a total over moves measured from different closes: the one
 * label when they agree, "vs mixed closes" when they do not, so a total over
 * an HKEX and a US listing never names one date for both. Null without a
 * basis.
 */
export function combinedChangeBasisLabel(bases: Iterable<QuoteChangeBasis | null | undefined>, now = Date.now(), language = getLanguage()): string | null {
  const labels = new Set<string>();
  for (const basis of bases) if (basis) labels.add(changeBasisLabel(basis, now, language));
  if (labels.size === 0) return null;
  if (labels.size === 1) return [...labels][0]!;
  return language === "zh-CN" ? "较多个收盘价" : language === "zh-TW" ? "較多個收盤價" : MIXED_CHANGE_BASIS_LABEL;
}

/** An extended session as a day's move names its print in words, where there is room: "after hours vs Tue 10 Nov close". */
/** An extended session in a sentence: "the move after hours vs Tue 10 Nov close", "Last price 158.78 after hours". */
export const EXTENDED_PRINT_WORDS: Record<ExtendedSession, string> = { PRE: "pre-market", POST: "after hours", OVERNIGHT: "overnight" };

/**
 * The basis of a day's move summed over the prices a book is valued at, when
 * some are pre-market, after-hours or overnight prints (its latest print): the
 * session of those prints, then the close the moves are from, so the line says
 * which print it compares with which close. `marks` gives the session as a row
 * marks its price ("AH vs Tue 10 Nov close"), otherwise in words ("after hours
 * vs Tue 10 Nov close"); prints from several sessions read EXT or "extended
 * hours". Without an extended print, the close alone, as
 * combinedChangeBasisLabel gives it; null without a basis.
 */
export function dayMoveBasisLabel(
  bases: Iterable<QuoteChangeBasis | null | undefined>,
  prints: Iterable<ExtendedSession | null | undefined>,
  { marks = false, now = Date.now(), language = getLanguage() }: { marks?: boolean; now?: number; language?: AppLanguage } = {},
): string | null {
  const basis = combinedChangeBasisLabel(bases, now, language);
  const sessions = new Set<ExtendedSession>();
  for (const print of prints) if (print) sessions.add(print);
  if (!basis || sessions.size === 0) return basis;
  const [session] = sessions;
  const print = sessions.size > 1 ? (marks ? "EXT" : language === "zh-CN" ? "多时段" : language === "zh-TW" ? "多時段" : "extended hours")
    : marks ? EXTENDED_SESSION_MARKS[session!] : language === "zh-CN"
      ? ({ PRE: "盘前", POST: "盘后", OVERNIGHT: "夜盘" } as const)[session!]
      : language === "zh-TW"
        ? ({ PRE: "盤前", POST: "盤後", OVERNIGHT: "夜盤" } as const)[session!]
        : EXTENDED_PRINT_WORDS[session!];
  return `${print} ${basis}`;
}

/**
 * The basis as `--json` gives it beside a move: the kind, the dated session
 * (`date`), the venue's closures in between and the label and note a change
 * line shows.
 */
export function changeBasisJson(basis: QuoteChangeBasis | null, now = Date.now()) {
  if (!basis) return null;
  const note = changeBasisNote(basis, now, "en");
  return {
    kind: basis.kind,
    date: "date" in basis ? basis.date : null,
    ...("closed" in basis && basis.closed?.length ? { closed: [...basis.closed] } : {}),
    ...("split" in basis && basis.split ? { split: { ...basis.split } } : {}),
    label: changeBasisLabel(basis, now, "en"),
    ...(note ? { note } : {}),
  };
}
