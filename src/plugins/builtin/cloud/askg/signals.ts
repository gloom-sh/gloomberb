import { getCompletedRegularSessionDisplay, getExtendedSessionDisplay, regularSessionDisplayDate, type ExtendedSession } from "../../../../market-data/market/status";
import { quoteTradingDay } from "../../../../market-data/quotes/day-range";
import { hasValidQuoteObservationTime, isQuoteStaleForCurrentSession } from "../../../../market-data/quotes/freshness";
import { isOptionTicker } from "../../../../portfolio/position-metrics";
import type { NextEarnings, Quote } from "../../../../types/financials";
import { shortCompanyName } from "../../../../tickers/company-name";
import type { TickerRecord } from "../../../../types/ticker";
import { formatCurrency } from "../../../../utils/format";
import { feedByTicker, feedCardLine, feedKey, feedRequestBody, feedTicker, type AskFeedCard } from "./signal-feed";

/**
 * What the first look says is happening in the person's own names: a
 * holding that moved, one at a 52-week high or low, one moving outside
 * regular hours, one about to report. Each is a card that asks its question
 * when pressed.
 *
 * They are detected here, on the device, from the prices and report dates
 * the app has for the signed-in account's holdings. When Data Signals is on,
 * first look also asks for those prices (`firstLookRequests`);
 * nothing about what is found leaves the device until a card is asked.
 *
 * Beside them stand the signals from Gloom's data (`signal-feed.ts`): a
 * ticker shows whichever of the two is the stronger, so a card is never
 * said twice. An option has no price signal of its own; it shows what the
 * data says about the stock under it.
 */
export interface ASKGSignal {
  id: string;
  kind: "earnings" | "high" | "low" | "move" | "extended" | "data";
  symbol: string;
  /** The company's name, when the app has it. */
  name: string | null;
  /** One line of what was found, with its figures; it says what kind of thing it is, the card has no other label. */
  line: string;
  direction: "up" | "down" | "flat";
  /** The question the card asks. */
  question: string;
  /** The figures need this plan, which the account does not have: the line says the finding without them, and the card offers the plan. */
  locked?: "plus" | "pro";
}

/** The smallest session move, in percent either way, that is a signal of its own. */
const MOVE_PERCENT = 3;
/** The smallest move outside regular hours that is one. */
const EXTENDED_MOVE_PERCENT = 2;
/** How close to its 52-week extreme, as a share of it, a price counts as there. */
const EXTREME_BAND = 0.005;
/** How many days ahead a report date is worth saying. */
const EARNINGS_DAYS = 7;
const DAY_MS = 86_400_000;
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

interface SignalSource {
  tickers: Iterable<TickerRecord>;
  /** The price on hand for a ticker, or null. */
  quoteOf: (ticker: TickerRecord) => Quote | null;
  /** When it reports next, when the app knows. */
  nextEarningsOf: (ticker: TickerRecord) => NextEarnings | null;
  now: number;
  /** How many cards the first look has room for. */
  limit?: number;
  /** The cards from Gloom's data, when the feed is on and has answered. */
  feed?: readonly AskFeedCard[];
}

/** A company's name as a card says it: without its legal form. */
function shortName(name: string | null | undefined): string | null {
  return name?.trim() ? shortCompanyName(name) || null : null;
}

function percent(value: number): string {
  return `${Math.abs(value).toFixed(1).replace(/\.0$/, "")}%`;
}

function price(value: number, currency: string): string {
  return formatCurrency(value, currency || "USD");
}

/** A price of this session that says what it moved from; anything else is no ground for a signal. */
function liveQuote(quote: Quote | null, now: number): Quote | null {
  if (!quote || !Number.isFinite(quote.price) || quote.price <= 0) return null;
  if (quote.nominalPrice || quote.sessionSplit) return null;
  if (!hasValidQuoteObservationTime(quote, now) || isQuoteStaleForCurrentSession(quote, now)) return null;
  return quote;
}

/** The days from today to a report date, both as calendar days in UTC; null for a date already past or unreadable. */
function daysUntil(date: string, now: number): number | null {
  const day = Date.parse(`${date.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(day)) return null;
  const today = Date.parse(`${new Date(now).toISOString().slice(0, 10)}T00:00:00Z`);
  const days = Math.round((day - today) / DAY_MS);
  return days >= 0 ? days : null;
}

/**
 * The regular session a price stands for: its last price, its move and its
 * day. Outside regular hours that is the session that closed, never a print
 * made since: a stock up 4% yesterday and down 5% before the open did not
 * fall 5% today. Null before the open when the quote carries no close to
 * stand on, so a pre-market print is not taken for a session.
 */
function regularSession(quote: Quote): { price: number; moved: number | null; day: string | null } | null {
  const percent = (value: number | undefined) => quote.changeBasis !== "none" && typeof value === "number" && Number.isFinite(value) ? value : null;
  const state = quote.marketState;
  if (state == null || state === "REGULAR") return { price: quote.price, moved: percent(quote.changePercent), day: quoteTradingDay(quote) };
  const closed = getCompletedRegularSessionDisplay(quote);
  if (closed) return { price: closed.price, moved: percent(closed.changePercent), day: regularSessionDisplayDate(quote) };
  if (state === "PRE" || state === "PREPRE") return null;
  return { price: quote.price, moved: percent(quote.changePercent), day: quoteTradingDay(quote) };
}

const EXTENDED_WORDS: Record<ExtendedSession, string> = { PRE: "before the open", POST: "after hours", OVERNIGHT: "overnight" };

/**
 * When the session a price describes was, as a card says it: `today` while
 * that trading day is still today here or in UTC, and its weekday once it is
 * not, so Friday's move read on a Saturday is said to be Friday's.
 */
function sessionDay(day: string | null, now: number): { words: string; past: boolean } {
  const here = new Date(now);
  const local = `${here.getFullYear()}-${String(here.getMonth() + 1).padStart(2, "0")}-${String(here.getDate()).padStart(2, "0")}`;
  if (!day || day === local || day === here.toISOString().slice(0, 10)) return { words: "today", past: false };
  return { words: `on ${WEEKDAYS[new Date(`${day}T00:00:00Z`).getUTCDay()]}`, past: true };
}

function reportDay(date: string, days: number): string {
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  return `on ${WEEKDAYS[new Date(`${date.slice(0, 10)}T00:00:00Z`).getUTCDay()]}`;
}

const REPORT_TIMING: Record<NonNullable<NextEarnings["timing"]>, string> = {
  bmo: " before the open",
  dmh: " during market hours",
  amc: " after the close",
};

type Found = Omit<ASKGSignal, "id" | "symbol" | "name"> & { weight: number };

/** The one thing most worth saying about a ticker, or null. */
function strongest(ticker: TickerRecord, quote: Quote | null, earnings: NextEarnings | null, now: number): Found | null {
  const symbol = ticker.metadata.ticker;
  const live = liveQuote(quote, now);
  const regular = live ? regularSession(live) : null;
  const moved = regular?.moved ?? null;
  const days = earnings ? daysUntil(earnings.date, now) : null;
  const session = sessionDay(regular?.day ?? null, now);
  // A move that rounds to nothing is not said beside a high or a low.
  const said = moved !== null && percent(moved) !== "0%" ? moved : null;

  // A report today or tomorrow comes before anything the price did.
  if (earnings && days !== null && days <= 1) {
    const when = reportDay(earnings.date, days);
    return {
      kind: "earnings",
      line: `Reports ${when}${earnings.timing ? REPORT_TIMING[earnings.timing] : ""}`,
      direction: "flat",
      question: `${symbol} reports ${when}. What should I watch for?`,
      weight: 100 - days,
    };
  }
  if (live && regular && live.low52w && regular.price <= live.low52w * (1 + EXTREME_BAND) && (moved ?? 0) < 0) {
    return {
      kind: "low",
      line: `52-week low at ${price(regular.price, live.currency)}${said !== null ? `, down ${percent(said)} ${session.words}` : ""}`,
      direction: "down",
      question: `${symbol} is at a 52-week low. What went wrong, and is anything changing?`,
      weight: 80 + Math.abs(moved ?? 0),
    };
  }
  if (live && regular && live.high52w && regular.price >= live.high52w * (1 - EXTREME_BAND) && (moved ?? 0) > 0) {
    return {
      kind: "high",
      line: `52-week high at ${price(regular.price, live.currency)}${said !== null ? `, up ${percent(said)} ${session.words}` : ""}`,
      direction: "up",
      question: `${symbol} is at a 52-week high. What is driving it, and how stretched is it?`,
      weight: 70 + Math.abs(moved ?? 0),
    };
  }
  // A print outside regular hours is said as one, whatever its size, and it is the news when it is the larger move:
  // the session it follows is over.
  const print = live ? getExtendedSessionDisplay(live) : null;
  const printMoved = print && !print.mark && typeof print.changePercent === "number" && Number.isFinite(print.changePercent)
    && Math.abs(print.changePercent) >= EXTENDED_MOVE_PERCENT ? print.changePercent : null;
  const sessionMoved = moved !== null && Math.abs(moved) >= MOVE_PERCENT ? moved : null;
  if (live && regular && sessionMoved !== null && (printMoved === null || Math.abs(sessionMoved) > Math.abs(printMoved))) {
    const way = sessionMoved < 0 ? "down" : "up";
    return {
      kind: "move",
      line: `${sessionMoved < 0 ? "Down" : "Up"} ${percent(sessionMoved)} ${session.words}, at ${price(regular.price, live.currency)}`,
      direction: way,
      question: session.past
        ? `Why did ${symbol} ${sessionMoved < 0 ? "fall" : "rise"} ${percent(sessionMoved)} ${session.words}?`
        : `Why is ${symbol} ${way} ${percent(sessionMoved)} today?`,
      weight: 40 + Math.abs(sessionMoved),
    };
  }
  if (live && print && printMoved !== null) {
    const way = printMoved < 0 ? "down" : "up";
    const words = EXTENDED_WORDS[print.session];
    return {
      kind: "extended",
      line: `${printMoved < 0 ? "Down" : "Up"} ${percent(printMoved)} ${words}${print.price ? `, at ${price(print.price, live.currency)}` : ""}`,
      direction: way,
      question: `Why is ${symbol} ${way} ${percent(printMoved)} ${words}?`,
      weight: 30 + Math.abs(printMoved),
    };
  }
  if (earnings && days !== null && days <= EARNINGS_DAYS) {
    const when = reportDay(earnings.date, days);
    return {
      kind: "earnings",
      line: `Reports ${when}${earnings.timing ? REPORT_TIMING[earnings.timing] : ""}`,
      direction: "flat",
      question: `${symbol} reports ${when}. What should I watch for?`,
      weight: 20 - days,
    };
  }
  return null;
}

/**
 * The signals in the person's names, the strongest first and holdings before
 * names only watched; one a ticker, so a stock that fell to a low on its
 * report day is one card, not three.
 */
export function askgSignals({ tickers, quoteOf, nextEarningsOf, now, limit = 6, feed = [] }: SignalSource): ASKGSignal[] {
  const found: Array<ASKGSignal & { weight: number; held: boolean }> = [];
  const cards = feedByTicker(feed);
  // Options last: where the stock is held too, the card is the stock's.
  const all = [...tickers];
  const said = new Set<string>();
  for (const ticker of [...all.filter((item) => !isOptionTicker(item)), ...all.filter(isOptionTicker)]) {
    const held = ticker.metadata.positions.some((position) => position.shares !== 0);
    const watched = ticker.metadata.watchlists.length > 0;
    if (!held && !watched) continue;
    const option = isOptionTicker(ticker);
    const named = feedTicker(ticker);
    const quote = option ? null : quoteOf(ticker);
    const priced = option ? null : strongest(ticker, quote, nextEarningsOf(ticker), now);
    const known = named ? cards.get(feedKey(named.symbol, named.exchange)) : undefined;
    const card = known && !said.has(known.id) ? known : undefined;
    // A card's rank and a price signal's weight share a scale near enough: a once-a-year reading (80) stands with a
    // 52-week low, a once-a-quarter one (65) above a 3% day. A report today or tomorrow comes before either.
    const signal: Found | null = card && (!priced || card.rank >= priced.weight)
      ? { kind: "data", line: feedCardLine(card), direction: card.direction, question: card.question, weight: card.rank, ...(card.locked && card.plan !== "free" ? { locked: card.plan } : {}) }
      : priced;
    if (!signal) continue;
    if (signal.kind === "data" && card) said.add(card.id);
    // An option's card is about what is under it, and is shown under that symbol.
    const symbol = option && named ? named.symbol : ticker.metadata.ticker;
    const { weight, ...rest } = signal;
    found.push({
      ...rest,
      id: signal.kind === "data" && card ? `data:${card.id}:${symbol}` : `${signal.kind}:${symbol}`,
      symbol,
      name: option ? null : shortName(ticker.metadata.name) ?? shortName(quote?.name),
      weight,
      held,
    });
  }
  return found
    .sort((a, b) => Number(b.held) - Number(a.held) || b.weight - a.weight || a.symbol.localeCompare(b.symbol))
    .slice(0, limit)
    .map(({ weight: _weight, held: _held, ...signal }) => signal);
}

/** The most names the first look asks prices for. */
const WATCHED_LIMIT = 60;

/**
 * The tickers the first look reads for signals, holdings first: what it asks
 * prices for, so a signal does not wait on a pane that happens to show the name.
 */
function askgWatchedTickers(tickers: Iterable<TickerRecord>, limit = WATCHED_LIMIT): TickerRecord[] {
  return ordered(tickers, (ticker) => !isOptionTicker(ticker)).slice(0, limit);
}

/**
 * The tickers the feed is asked about, holdings first: the same names, and
 * the options too, which stand for the stock under them (`feedTicker`).
 */
export function askgFeedTickers(tickers: Iterable<TickerRecord>): TickerRecord[] {
  return ordered(tickers, () => true);
}

export function firstLookRequests(enabled: boolean, accountTickers: readonly TickerRecord[]) {
  return enabled ? {
    instruments: askgWatchedTickers(accountTickers).map(({ metadata }) => ({ symbol: metadata.ticker, exchange: metadata.exchange })),
    feedBody: feedRequestBody(askgFeedTickers(accountTickers)),
  } : null;
}

function ordered(tickers: Iterable<TickerRecord>, keep: (ticker: TickerRecord) => boolean): TickerRecord[] {
  const held: TickerRecord[] = [];
  const watched: TickerRecord[] = [];
  for (const ticker of tickers) {
    if (!keep(ticker)) continue;
    if (ticker.metadata.positions.some((position) => position.shares !== 0)) held.push(ticker);
    else if (ticker.metadata.watchlists.length > 0) watched.push(ticker);
  }
  return [...held, ...watched];
}

/** The names the first look lists to ask about: holdings first, then watched ones, as the profile orders them. */
export function askgNames(tickers: Iterable<TickerRecord>, limit = 8): Array<{ symbol: string; name: string | null }> {
  return askgWatchedTickers(tickers, limit).map((ticker) => ({ symbol: ticker.metadata.ticker, name: shortName(ticker.metadata.name) }));
}
