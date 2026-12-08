import { quoteTradingDay } from "../../../../market-data/quotes/day-range";
import { hasValidQuoteObservationTime, isQuoteStaleForCurrentSession } from "../../../../market-data/quotes/freshness";
import type { NextEarnings, Quote } from "../../../../types/financials";
import { shortCompanyName } from "../../../../tickers/company-name";
import type { TickerRecord } from "../../../../types/ticker";
import { formatCurrency } from "../../../../utils/format";
import { feedByTicker, feedCardLine, feedKey, type AskFeedCard } from "./signal-feed";

/**
 * What the first look says is happening in the person's own names: a
 * holding that moved, one at a 52-week high or low, one moving outside
 * regular hours, one about to report. Each is a card that asks its question
 * when pressed.
 *
 * They are detected here, on the device, from the prices and report dates
 * the app has for the tickers in its portfolios and watchlists. The first
 * look asks for those prices as a watchlist would (`askgWatchedTickers`);
 * nothing about what is found leaves the device until a card is asked.
 *
 * Beside them stand the signals from Gloom's data (`signal-feed.ts`): a
 * ticker shows whichever of the two is the stronger, so a card is never
 * said twice.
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
const OPTION_CATEGORIES = new Set(["OPT", "FOP"]);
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
 * When the session a price describes was, as a card says it: `today` while
 * that trading day is still today here or in UTC, and its weekday once it is
 * not, so Friday's move read on a Saturday is said to be Friday's.
 */
function sessionDay(quote: Quote, now: number): { words: string; past: boolean } {
  const day = quoteTradingDay(quote);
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
  const moved = live && Number.isFinite(live.changePercent) && live.changeBasis !== "none" ? live.changePercent : null;
  const days = earnings ? daysUntil(earnings.date, now) : null;
  const session = live ? sessionDay(live, now) : { words: "today", past: false };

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
  if (live && live.low52w && live.price <= live.low52w * (1 + EXTREME_BAND) && (moved ?? 0) < 0) {
    return {
      kind: "low",
      line: `52-week low at ${price(live.price, live.currency)}${moved !== null ? `, down ${percent(moved)} ${session.words}` : ""}`,
      direction: "down",
      question: `${symbol} is at a 52-week low. What went wrong, and is anything changing?`,
      weight: 80 + Math.abs(moved ?? 0),
    };
  }
  if (live && live.high52w && live.price >= live.high52w * (1 - EXTREME_BAND) && (moved ?? 0) > 0) {
    return {
      kind: "high",
      line: `52-week high at ${price(live.price, live.currency)}${moved !== null ? `, up ${percent(moved)} ${session.words}` : ""}`,
      direction: "up",
      question: `${symbol} is at a 52-week high. What is driving it, and how stretched is it?`,
      weight: 70 + Math.abs(moved ?? 0),
    };
  }
  if (live && moved !== null && Math.abs(moved) >= MOVE_PERCENT) {
    const way = moved < 0 ? "down" : "up";
    return {
      kind: "move",
      line: `${moved < 0 ? "Down" : "Up"} ${percent(moved)} ${session.words}, at ${price(live.price, live.currency)}`,
      direction: way,
      question: session.past
        ? `Why did ${symbol} ${moved < 0 ? "fall" : "rise"} ${percent(moved)} ${session.words}?`
        : `Why is ${symbol} ${way} ${percent(moved)} today?`,
      weight: 40 + Math.abs(moved),
    };
  }
  const extended = live?.marketState === "POST" || live?.marketState === "POSTPOST"
    ? { percent: live.postMarketChangePercent, price: live.postMarketPrice, words: "after hours" }
    : live?.marketState === "PRE" || live?.marketState === "PREPRE"
      ? { percent: live.preMarketChangePercent, price: live.preMarketPrice, words: "before the open" }
      : null;
  if (live && extended && typeof extended.percent === "number" && Number.isFinite(extended.percent) && Math.abs(extended.percent) >= EXTENDED_MOVE_PERCENT) {
    const way = extended.percent < 0 ? "down" : "up";
    return {
      kind: "extended",
      line: `${extended.percent < 0 ? "Down" : "Up"} ${percent(extended.percent)} ${extended.words}${extended.price ? `, at ${price(extended.price, live.currency)}` : ""}`,
      direction: way,
      question: `Why is ${symbol} ${way} ${percent(extended.percent)} ${extended.words}?`,
      weight: 30 + Math.abs(extended.percent),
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
  for (const ticker of tickers) {
    const held = ticker.metadata.positions.some((position) => position.shares !== 0);
    const watched = ticker.metadata.watchlists.length > 0;
    if (!held && !watched) continue;
    if (OPTION_CATEGORIES.has(ticker.metadata.assetCategory?.toUpperCase() ?? "")) continue;
    const quote = quoteOf(ticker);
    const priced = strongest(ticker, quote, nextEarningsOf(ticker), now);
    const card = cards.get(feedKey(ticker.metadata.ticker, ticker.metadata.exchange));
    // A card's rank and a price signal's weight share a scale near enough: a once-a-year reading (80) stands with a
    // 52-week low, a once-a-quarter one (65) above a 3% day. A report today or tomorrow comes before either.
    const signal: Found | null = card && (!priced || card.rank >= priced.weight)
      ? { kind: "data", line: feedCardLine(card), direction: card.direction, question: card.question, weight: card.rank, ...(card.locked && card.plan !== "free" ? { locked: card.plan } : {}) }
      : priced;
    if (!signal) continue;
    const { weight, ...rest } = signal;
    found.push({
      ...rest,
      id: signal.kind === "data" && card ? `data:${card.id}:${ticker.metadata.ticker}` : `${signal.kind}:${ticker.metadata.ticker}`,
      symbol: ticker.metadata.ticker,
      name: shortName(ticker.metadata.name) ?? shortName(quote?.name),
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
export function askgWatchedTickers(tickers: Iterable<TickerRecord>, limit = WATCHED_LIMIT): TickerRecord[] {
  const held: TickerRecord[] = [];
  const watched: TickerRecord[] = [];
  for (const ticker of tickers) {
    if (OPTION_CATEGORIES.has(ticker.metadata.assetCategory?.toUpperCase() ?? "")) continue;
    if (ticker.metadata.positions.some((position) => position.shares !== 0)) held.push(ticker);
    else if (ticker.metadata.watchlists.length > 0) watched.push(ticker);
  }
  return [...held, ...watched].slice(0, limit);
}

/** The names the first look lists to ask about: holdings first, then watched ones, as the profile orders them. */
export function askgNames(tickers: Iterable<TickerRecord>, limit = 8): Array<{ symbol: string; name: string | null }> {
  return askgWatchedTickers(tickers, limit).map((ticker) => ({ symbol: ticker.metadata.ticker, name: shortName(ticker.metadata.name) }));
}
