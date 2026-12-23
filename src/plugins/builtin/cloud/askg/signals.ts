import { getCompletedRegularSessionDisplay, getExtendedSessionDisplay, regularSessionDisplayDate, type ExtendedSession } from "../../../../market-data/market/status";
import { quoteTradingDay } from "../../../../market-data/quotes/day-range";
import { hasValidQuoteObservationTime, isQuoteStaleForCurrentSession } from "../../../../market-data/quotes/freshness";
import { getPortfolioPositionMetrics, isOptionTicker } from "../../../../portfolio/position-metrics";
import type { NextEarnings, Quote } from "../../../../types/financials";
import { FOLLOWING } from "../../../../tickers/starter-symbols";
import { shortCompanyName } from "../../../../tickers/company-name";
import type { TickerRecord } from "../../../../types/ticker";
import { convertCurrency, formatCurrency } from "../../../../utils/format";
import { feedByTicker, feedCardLine, feedCardMove, feedKey, feedRequestBody, feedListings, feedTicker, type AskCardMove, type AskFeedCard } from "../../shared/signals/signal-feed";

/**
 * What the first look says is happening in the names it reads: one that
 * moved, one at a 52-week high or low, one moving outside regular hours, one
 * about to report. Each is a card that asks its question when pressed.
 *
 * The names are the person's own first (`askgFirstLookNames`): what the
 * signed-in account holds, what it asked about, what it watches and what it
 * opened last. The main markets and the largest companies (market-names.ts)
 * are read for everybody and take the room a profile's own names leave, so a
 * new profile sees what is unusual in the market and a full one sees its own.
 *
 * Price signals are detected here, on the device, from the prices and report
 * dates the app has. When Data Signals is on, the first look also asks for
 * those prices (`firstLookRequests`); nothing about what is found leaves the
 * device until a card is asked.
 *
 * Beside them stand the signals from Gloom's data (`signal-feed.ts`): a
 * ticker shows whichever of the two is the stronger, so a card is never
 * said twice. An option has no price signal of its own; it shows what the
 * data says about the stock under it.
 */

/** What ties the person to a name the first look reads. A market name ties to nobody: it is read for everybody. */
export type AskTie = "held" | "asked" | "watched" | "recent" | "market";

export interface AskName {
  ticker: TickerRecord;
  tie: AskTie;
  /** When it was last asked about, for a name tied by a question. */
  at?: number;
  /** Local relevance only. Never part of a price or feed request. */
  holdingBonus?: number;
  /** What it is worth in USD, when a mark or a cost and a rate are on hand. As local as the bonus. */
  value?: number;
}

export interface AskListing {
  symbol: string;
  exchange?: string;
  assetCategory?: string;
  name: string | null;
}

export interface ASKGSignal extends AskListing {
  card?: AskFeedCard;
  priceSummary?: { title: string; figure: string; change: string };
  id: string;
  kind: "earnings" | "high" | "low" | "move" | "extended" | "data";
  /** One line of what was found, with its figures; it says what kind of thing it is, the card has no other label. */
  line: string;
  direction: "up" | "down" | "flat";
  /** The question the card asks. */
  question: string;
  /** Why the name is read. */
  tie: AskTie;
  /** The figures need this plan, which the account does not have: the line says the finding without them, and the card offers the plan. */
  locked?: "plus" | "pro";
  /** The price move the finding stands against, drawn as a figure beside the name; `line` is then the finding alone. */
  move?: AskCardMove;
}

/** The smallest session move, in percent either way, that is a signal of its own. */
const MOVE_PERCENT = 3;
/** The smallest move outside regular hours that is one. */
const EXTENDED_MOVE_PERCENT = 2;
/** How close to its 52-week extreme, as a share of it, a price counts as there. */
const EXTREME_BAND = 0.005;
/** How many days ahead a report date is worth saying. */
export const EARNINGS_DAYS = 7;
const DAY_MS = 86_400_000;
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

interface SignalSource {
  /** The names to read, the person's own before the market's (`askgFirstLookNames`). */
  names: readonly AskName[];
  /** The price on hand for a ticker, or null. */
  quoteOf: (ticker: TickerRecord) => Quote | null;
  /** When it reports next, when the app knows. */
  nextEarningsOf: (ticker: TickerRecord) => NextEarnings | null;
  now: number;
  /** How many cards the first look has room for; the market's keep room for two beside a full set of the person's own. */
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
export function daysUntil(date: string, now: number): number | null {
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

type Found = Omit<ASKGSignal, "id" | "symbol" | "name" | "tie"> & { weight: number };

/**
 * What a question calls a name. One of the person's own is its symbol, as
 * they wrote it. A market's is its name: ES=F and 2330 are no words, and MC
 * is another company in New York.
 */
interface Subject {
  words: string;
  plural: boolean;
}

function subjectOf(name: AskName): Subject {
  const { ticker: symbol, name: called } = name.ticker.metadata;
  if (name.tie !== "market" || !called?.trim()) return { words: symbol, plural: false };
  return { words: called.trim(), plural: /futures$/i.test(called.trim()) };
}

/**
 * The move of the regular session a price stands for, in percent, and when
 * that session was: what a card or a starter may say a name did "today".
 * Null without a price of this session that says what it moved from.
 */
export function sessionMove(quote: Quote | null, now: number): { percent: number; day: { words: string; past: boolean } } | null {
  const live = liveQuote(quote, now);
  const regular = live ? regularSession(live) : null;
  if (!regular || regular.moved === null) return null;
  return { percent: regular.moved, day: sessionDay(regular.day, now) };
}

/**
 * How much a price move weighs: 45 at the smallest one that is a signal, and
 * 4 for each percent more. A 3% day gives way to a once-a-quarter reading
 * (65), an 8% day does not, and nothing in a day outranks a 52-week low.
 */
function moveWeight(moved: number, from: number): number {
  return Math.min(79, 45 + 4 * (Math.abs(moved) - from));
}

/** The one thing most worth saying about a ticker, or null. */
function strongest(subject: Subject, quote: Quote | null, earnings: NextEarnings | null, now: number): Found | null {
  const symbol = subject.words;
  const is = subject.plural ? "are" : "is";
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
      question: `${symbol} ${subject.plural ? "report" : "reports"} ${when}. What should I watch for?`,
      weight: 100 - days,
    };
  }
  if (live && regular && live.low52w && regular.price <= live.low52w * (1 + EXTREME_BAND) && (moved ?? 0) < 0) {
    const near = regular.price > live.low52w;
    const title = near ? "Near 52-week low" : "52-week low";
    return {
      kind: "low",
      priceSummary: {
        title,
        figure: price(regular.price, live.currency),
        change: said === null ? "" : `${said < 0 ? "−" : "+"}${percent(said)} ${session.words}`,
      },
      line: `${title} at ${price(regular.price, live.currency)}${said !== null ? `, down ${percent(said)} ${session.words}` : ""}`,
      direction: "down",
      question: `${symbol} ${is} ${near ? "near" : "at"} a 52-week low. What went wrong, and is anything changing?`,
      weight: 80 + Math.abs(moved ?? 0),
    };
  }
  if (live && regular && live.high52w && regular.price >= live.high52w * (1 - EXTREME_BAND) && (moved ?? 0) > 0) {
    const near = regular.price < live.high52w;
    const title = near ? "Near 52-week high" : "52-week high";
    return {
      kind: "high",
      priceSummary: {
        title,
        figure: price(regular.price, live.currency),
        change: said === null ? "" : `${said < 0 ? "−" : "+"}${percent(said)} ${session.words}`,
      },
      line: `${title} at ${price(regular.price, live.currency)}${said !== null ? `, up ${percent(said)} ${session.words}` : ""}`,
      direction: "up",
      question: `${symbol} ${is} ${near ? "near" : "at"} a 52-week high. What is driving it, and how stretched is it?`,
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
      priceSummary: { title: "Price move", figure: price(regular.price, live.currency), change: `${sessionMoved < 0 ? "−" : "+"}${percent(sessionMoved)} ${session.words}` },
      line: `${sessionMoved < 0 ? "Down" : "Up"} ${percent(sessionMoved)} ${session.words}, at ${price(regular.price, live.currency)}`,
      direction: way,
      question: session.past
        ? `Why did ${symbol} ${sessionMoved < 0 ? "fall" : "rise"} ${percent(sessionMoved)} ${session.words}?`
        : `Why ${is} ${symbol} ${way} ${percent(sessionMoved)} today?`,
      weight: moveWeight(sessionMoved, MOVE_PERCENT),
    };
  }
  if (live && print && printMoved !== null) {
    const way = printMoved < 0 ? "down" : "up";
    const words = EXTENDED_WORDS[print.session];
    return {
      kind: "extended",
      priceSummary: print.price ? { title: "Price move", figure: price(print.price, live.currency), change: `${printMoved < 0 ? "−" : "+"}${percent(printMoved)} ${words}` } : undefined,
      line: `${printMoved < 0 ? "Down" : "Up"} ${percent(printMoved)} ${words}${print.price ? `, at ${price(print.price, live.currency)}` : ""}`,
      direction: way,
      question: `Why ${is} ${symbol} ${way} ${percent(printMoved)} ${words}?`,
      weight: moveWeight(printMoved, EXTENDED_MOVE_PERCENT) - 5,
    };
  }
  if (earnings && days !== null && days <= EARNINGS_DAYS) {
    const when = reportDay(earnings.date, days);
    return {
      kind: "earnings",
      line: `Reports ${when}${earnings.timing ? REPORT_TIMING[earnings.timing] : ""}`,
      direction: "flat",
      question: `${symbol} ${subject.plural ? "report" : "reports"} ${when}. What should I watch for?`,
      weight: 20 - days,
    };
  }
  return null;
}

/**
 * How much a tie counts when two of the person's names both have something to
 * say. A holding gets a 5–25% boost. A name asked about counts while the question is
 * fresh, a watched name and one only opened less. A signal's weight is
 * multiplied by it, so a 52-week low in a watched name still comes before a
 * supplier's sales in a holding.
 */
const TIE_SHARE: Record<Exclude<AskTie, "market" | "asked" | "held">, number> = { watched: 0.8, recent: 0.7 };
const ASKED_SHARE_FRESH = 0.95;
const ASKED_SHARE_OLD = 0.7;
/** How long a question takes to count as an old one. */
const ASKED_FADE_MS = 21 * DAY_MS;
/** A name asked about longer ago than this is no longer read for it. */
const ASKED_KEEP_MS = 30 * DAY_MS;
/** A market name is shown for a move of a day's note or a reading seen once a quarter or less: nothing weaker is news to everybody. */
const MARKET_MIN_WEIGHT = 40;
/** A card the account can only read half of comes after one it can read whole, unless it is much the stronger. */
const LOCKED_COST = 30;
/** A market name's card is about the name itself, never about its supplier or its customer. */
const MARKET_RELATIONS = new Set<AskFeedCard["relation"]>(["direct", "underlying_of", "exposed_to"]);

function tieShare(name: AskName, now: number): number {
  if (name.tie === "market") return 1;
  if (name.tie === "held") return 1.05 + (name.holdingBonus ?? 0);
  if (name.tie !== "asked") return TIE_SHARE[name.tie];
  const age = Math.min(1, Math.max(0, now - (name.at ?? now)) / ASKED_FADE_MS);
  return ASKED_SHARE_FRESH - (ASKED_SHARE_FRESH - ASKED_SHARE_OLD) * age;
}

/** The market's cards a first look always has room for, however many the person's own names have: what is most unusual in the world today. */
const MARKET_ROOM = 2;

/**
 * The signals in the names the first look reads, the strongest first; one a
 * ticker, so a stock that fell to a low on its report day is one card, not
 * three. The person's own names come before the market's, which take the
 * room theirs leave and never less than two cards.
 */
export function askgSignals({ names, quoteOf, nextEarningsOf, now, limit = 6, feed = [] }: SignalSource): ASKGSignal[] {
  const found: Array<ASKGSignal & { score: number }> = [];
  const cards = feedByTicker(feed);
  const said = new Set<string>();
  // Options last: where the stock is held too, the card is the stock's. The market's names after everyone's own.
  const own = names.filter((name) => name.tie !== "market");
  const ordered = [
    ...own.filter((name) => !isOptionTicker(name.ticker)),
    ...own.filter((name) => isOptionTicker(name.ticker)),
    ...names.filter((name) => name.tie === "market"),
  ];
  for (const name of ordered) {
    const { ticker, tie } = name;
    const option = isOptionTicker(ticker);
    const named = feedTicker(ticker);
    const quote = option ? null : quoteOf(ticker);
    const priced = option ? null : strongest(subjectOf(name), quote, nextEarningsOf(ticker), now);
    const known = named ? cards.get(feedKey(named.symbol, named.exchange)) : undefined;
    const card = known && !said.has(known.id) && (tie !== "market" || MARKET_RELATIONS.has(known.relation)) ? known : undefined;
    // A card's rank and a price signal's weight share a scale near enough: a once-a-year reading (80) stands with a
    // 52-week low, a once-a-quarter one (65) above a 3% day and under an 8% one. A report today or tomorrow comes before either.
    const apart = card ? feedCardMove(card) : null;
    const signal: Found | null = card && (!priced || card.rank >= priced.weight)
      ? {
          kind: "data",
          ...(card.research ? { card } : {}),
          line: apart ? apart.finding : feedCardLine(card),
          direction: card.direction,
          question: card.question,
          weight: card.rank,
          ...(card.locked && card.plan !== "free" ? { locked: card.plan } : {}),
          ...(apart ? { move: apart.move } : {}),
        }
      : priced;
    if (!signal || (tie === "market" && signal.weight < MARKET_MIN_WEIGHT)) continue;
    if (signal.kind === "data" && card) said.add(card.id);
    // An option's card is about what is under it, and is shown under that symbol.
    const symbol = option && named ? named.symbol : ticker.metadata.ticker;
    const { weight, ...rest } = signal;
    found.push({
      ...rest,
      id: signal.kind === "data" && card ? `data:${card.id}:${symbol}` : `${signal.kind}:${symbol}`,
      symbol,
      exchange: named?.exchange ?? ticker.metadata.exchange,
      assetCategory: option ? "STK" : ticker.metadata.assetCategory,
      name: option ? null : shortName(ticker.metadata.name) ?? shortName(quote?.name),
      tie,
      score: weight * tieShare(name, now) - (signal.locked ? LOCKED_COST : 0),
    });
  }
  const seen = new Set<string>();
  const choose = (market: boolean, room: number) => {
    const candidates = found.filter((signal) => (signal.tie === "market") === market);
    const chosen: typeof candidates = [];
    // A different topic breaks close races, but a weak watchlist item shouldn't
    // displace a second material holding just because both reported sales.
    const counts = new Map<string, number>();
    while (chosen.length < room) {
      let best: typeof candidates[number] | undefined;
      let highest = -Infinity;
      for (const candidate of candidates) {
        if (seen.has(candidate.symbol.toUpperCase()) || seen.has(candidate.card?.about?.symbol.toUpperCase() ?? "")) continue;
        const repeats = counts.get(candidate.card?.research?.family ?? candidate.kind) ?? 0;
        const score = candidate.score - Math.min(18, repeats * 9);
        if (score > highest || (score === highest && best && candidate.symbol.localeCompare(best.symbol) < 0)) {
          best = candidate;
          highest = score;
        }
      }
      if (!best) break;
      seen.add(best.symbol.toUpperCase());
      if (best.card?.about) seen.add(best.card.about.symbol.toUpperCase());
      const family = best.card?.research?.family ?? best.kind;
      counts.set(family, (counts.get(family) ?? 0) + 1);
      chosen.push(best);
    }
    return chosen;
  };
  const theirs = choose(false, limit);
  const markets = choose(true, Math.max(MARKET_ROOM, limit - theirs.length));
  return [...theirs, ...markets].map(({ score: _score, ...signal }) => signal);
}

/** The most of the person's names the first look asks prices for; the feed is asked about all of them. */
const OWN_LIMIT = 60;
/** The most names read because they were asked about, and because they were opened. */
const ASKED_LIMIT = 12;
const RECENT_LIMIT = 12;

/** A record with what names a listing and nothing a profile added to it: a name read for a question or a search holds no position here. */
function bare(ticker: TickerRecord): TickerRecord {
  const { ticker: symbol, exchange, currency, name, assetCategory } = ticker.metadata;
  return { metadata: { ticker: symbol, exchange, currency, name, ...(assetCategory ? { assetCategory } : {}), portfolios: [], watchlists: [], positions: [], custom: {}, tags: [] } };
}

interface NameSource {
  /** What the signed-in account holds and watches (`askAccountTickers`). */
  account: Iterable<TickerRecord>;
  /** Cached USD rates only. Missing rates leave a holding unweighted. */
  rates?: Map<string, number>;
  /** What the person asked about, newest first (asked.ts). */
  asked?: ReadonlyArray<{ symbol: string; exchange?: string; at: number }>;
  /** The tickers the person opened last, newest first. */
  recent?: readonly string[];
  /** The profile's record of a symbol, for its exchange and its name. */
  recordOf?: (symbol: string) => TickerRecord | undefined;
  /** The names read for everybody (market-names.ts). */
  market?: readonly TickerRecord[];
  now: number;
}

/**
 * The names the first look reads, each once, by its strongest tie: what the
 * account holds, what was asked about in the last month, what it watches,
 * what was opened last, then the market's. A market name the person already
 * has is theirs.
 */
export function askgFirstLookNames({ account, rates = new Map(), asked = [], recent = [], recordOf, market = [], now }: NameSource): AskName[] {
  const names: AskName[] = [];
  const seen = new Set<string>();
  const called = new Set<string>();
  const add = (ticker: TickerRecord, tie: AskTie, at?: number, holding?: { bonus: number; value: number }) => {
    const symbol = ticker.metadata.ticker.trim().toUpperCase();
    const name = shortName(ticker.metadata.name)?.toLowerCase();
    if (!symbol || seen.has(symbol) || (tie === "market" && name && called.has(name))) return;
    seen.add(symbol);
    if (name) called.add(name);
    names.push({ ticker, tie, ...(at !== undefined ? { at } : {}), ...(holding ? { ...(holding.bonus ? { holdingBonus: holding.bonus } : {}), value: holding.value } : {}) });
  };
  const held: Array<{ ticker: TickerRecord; value: number }> = [];
  const valuation = { currency: "USD", convert: (v: number, currency: string) => convertCurrency(v, currency, "USD", rates) };
  const followed: TickerRecord[] = [];
  const watched: TickerRecord[] = [];
  for (const ticker of account) {
    if (ticker.metadata.positions.some((position) => Number.isFinite(position.shares) && position.shares !== 0)) {
      // Snapshot values survive a paused sync. For manual lots use cost when
      // there is no mark. Never compare raw share counts or mixed currencies.
      const metrics = getPortfolioPositionMetrics(ticker, undefined, ticker.metadata.currency, valuation);
      const amount = metrics.hasBrokerMktValue ? metrics.brokerMktValue : metrics.totalCost;
      held.push({ ticker, value: Number.isFinite(amount) ? Math.abs(amount) : 0 });
    } else if (ticker.metadata.watchlists.includes(FOLLOWING.id)) followed.push(ticker);
    else if (ticker.metadata.watchlists.length > 0) watched.push(ticker);
  }
  held.sort((a, b) => b.value - a.value);
  const largest = held[0]?.value || 1;
  for (const { ticker, value } of held) add(ticker, "held", undefined, { bonus: 0.2 * Math.sqrt(value / largest), value });
  // A name read for a question or a search: the profile's record names its listing, or the market's does; without
  // either the symbol stands alone.
  const listed = new Map(market.map((ticker) => [ticker.metadata.ticker.trim().toUpperCase(), ticker]));
  const named = (symbol: string, exchange?: string): TickerRecord | null => {
    const known = recordOf?.(symbol) ?? listed.get(symbol.trim().toUpperCase());
    if (known) return isOptionTicker(known) ? null : bare(known);
    return { metadata: { ticker: symbol, exchange: exchange ?? "", currency: "", name: "", portfolios: [], watchlists: [], positions: [], custom: {}, tags: [] } };
  };
  for (const entry of asked.filter((item) => now - item.at <= ASKED_KEEP_MS).slice(0, ASKED_LIMIT)) {
    const ticker = named(entry.symbol, entry.exchange);
    if (ticker) add(ticker, "asked", entry.at);
  }
  for (const ticker of followed) add(ticker, "watched");
  for (const ticker of watched) add(ticker, "watched");
  for (const symbol of recent.slice(0, RECENT_LIMIT)) {
    const ticker = recordOf?.(symbol);
    if (ticker && !isOptionTicker(ticker)) add(bare(ticker), "recent");
  }
  for (const ticker of market) add(ticker, "market");
  return names;
}

/**
 * What the first look asks for while Data Signals is on, and null while it is
 * off: the prices of the names it reads, so a signal does not wait on a pane
 * that happens to show the name. The feed returns at most 24 cards. Give
 * the first 24 personal names their own page when the list is longer.
 * Sort each batch independently of holding size before sending it. The
 * market request stays identical for everyone.
 */
export function firstLookRequests(enabled: boolean, names: readonly AskName[], market: readonly TickerRecord[] = []) {
  if (!enabled) return null;
  const own = names.filter((name) => name.tie !== "market");
  const priced = [...own.filter((name) => !isOptionTicker(name.ticker)).slice(0, OWN_LIMIT), ...names.filter((name) => name.tie === "market")];
  const listings = feedListings(own.map((name) => name.ticker));
  const byListing = (a: { symbol: string; exchange: string }, b: { symbol: string; exchange: string }) =>
    a.symbol.localeCompare(b.symbol) || a.exchange.localeCompare(b.exchange);
  const page = (tickers: typeof listings) => tickers.length ? JSON.stringify({ tickers: tickers.sort(byListing) }) : null;
  const pageSize = 24;
  return {
    instruments: priced.map(({ ticker }) => ({ symbol: ticker.metadata.ticker, exchange: ticker.metadata.exchange })).sort(byListing),
    feedBody: page(listings.slice(0, pageSize)),
    moreBody: page(listings.slice(pageSize)),
    marketBody: feedRequestBody(market),
  };
}

/** The names the first look lists to ask about: largest saved holdings first, then watched names. */
export function askgNames(names: readonly AskName[], limit = 8): AskListing[] {
  return names
    .filter((name) => (name.tie === "held" || name.tie === "watched") && !isOptionTicker(name.ticker))
    .slice(0, limit)
    .map(({ ticker }) => ({
      symbol: ticker.metadata.ticker,
      exchange: feedTicker(ticker)?.exchange ?? ticker.metadata.exchange,
      assetCategory: ticker.metadata.assetCategory,
      name: shortName(ticker.metadata.name),
    }));
}
