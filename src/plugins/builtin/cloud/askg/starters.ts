import { hasValidQuoteObservationTime, isQuoteStaleForCurrentSession } from "../../../../market-data/quotes/freshness";
import type { AppConfig } from "../../../../types/config";
import type { NextEarnings, Quote } from "../../../../types/financials";
import type { TickerRecord } from "../../../../types/ticker";
import { formatDay } from "../../../../utils/day-format";
import { signedFixed } from "../../../../utils/format";
import { readerDate } from "../../../../utils/utc-time";
import { daysUntil, EARNINGS_DAYS, sessionMove, type AskName } from "./signals";

/**
 * The questions a first look can send with one click, worded from what this
 * profile holds: a holding that moved, the portfolio, a watchlist by its
 * name, the ticker on screen. They are put together here, from the config
 * and the prices already on hand, and nothing about them is sent anywhere
 * until one is asked. The Ask tab's carry the figure that makes each worth
 * asking (`askgStarterCards`).
 */

/** The smallest move, in percent either way, worth a question of its own. */
const MIN_MOVE_PERCENT = 2;
/** A watchlist's name as a question carries it; a longer one is left out, not cut. */
const MAX_LIST_NAME_LENGTH = 24;
/** Option contracts move by tens of percent on a quiet day; a question is about a ticker. */
const OPTION_CATEGORIES = new Set(["OPT", "FOP"]);

interface StarterSource {
  config: Pick<AppConfig, "portfolios" | "watchlists">;
  tickers: Iterable<TickerRecord>;
  /** The ticker open beside the pane, when there is one. */
  activeSymbol: string | null;
  /** The price on hand for a ticker, or null: nothing is fetched for a starter. */
  quoteOf: (ticker: TickerRecord) => Quote | null;
  now: number;
}

interface Move {
  symbol: string;
  percent: number;
}

/** The session's move of a ticker, when its price on hand is one of this session and says what it moved from. */
function heldSessionMove(ticker: TickerRecord, quote: Quote | null, now: number): Move | null {
  if (!quote || OPTION_CATEGORIES.has(ticker.metadata.assetCategory?.toUpperCase() ?? "")) return null;
  if (!Number.isFinite(quote.price) || quote.price <= 0) return null;
  if (!Number.isFinite(quote.changePercent) || quote.changeBasis === "none") return null;
  // A price nothing traded at, or one from a split's session, is no move to ask about.
  if (quote.nominalPrice || quote.sessionSplit) return null;
  if (!hasValidQuoteObservationTime(quote, now) || isQuoteStaleForCurrentSession(quote, now)) return null;
  return { symbol: ticker.metadata.ticker, percent: quote.changePercent };
}

function larger(found: Move | null, next: Move | null): Move | null {
  if (!next || Math.abs(next.percent) < MIN_MOVE_PERCENT) return found;
  return !found || Math.abs(next.percent) > Math.abs(found.percent) ? next : found;
}

/** `Why is TSLA down 4.2%?`: the move as the quote has it, to one decimal. */
function moveQuestion(move: Move): string {
  const size = Math.abs(move.percent).toFixed(1).replace(/\.0$/, "");
  return `Why is ${move.symbol} ${move.percent < 0 ? "down" : "up"} ${size}%?`;
}

/** The watchlist with the most names, by the name the person gave it, when that name fits a question. */
function namedWatchlist(config: StarterSource["config"], counts: ReadonlyMap<string, number>): { id: string; name: string } | null {
  let best: { id: string; name: string; count: number } | null = null;
  for (const watchlist of config.watchlists) {
    const count = counts.get(watchlist.id) ?? 0;
    const name = watchlist.name.replace(/\s+/g, " ").trim();
    if (count === 0 || !name || name.length > MAX_LIST_NAME_LENGTH) continue;
    if (!best || count > best.count) best = { id: watchlist.id, name, count };
  }
  return best ? { id: best.id, name: best.name } : null;
}

/** `my Semis watchlist`, without saying "my" or "watchlist" twice for a list already called so. */
function watchlistPhrase(name: string): string {
  const named = /watch\s*list/i.test(name) ? name : `${name} watchlist`;
  return /^my\b/i.test(named) ? named : `my ${named}`;
}

/** A question to start from, as the Ask tab's first look draws it. */
export interface AskStarter {
  question: string;
  /** What the prices on hand say about it: the move that makes it worth asking. Absent when they say nothing. */
  figure?: { label?: string; text: string; direction: "up" | "down" | "flat" };
}

/** `+2.1%`, and the day when it was not today's session. */
function moveFigure(move: { percent: number; day: { words: string; past: boolean } }, label?: string): NonNullable<AskStarter["figure"]> {
  const text = `${signedFixed(move.percent, 1)}%`;
  return {
    ...(label ? { label } : {}),
    text: move.day.past ? `${text} ${move.day.words}` : text,
    direction: /[1-9]/.test(text) ? (move.percent < 0 ? "down" : "up") : "flat",
  };
}

interface CardSource extends StarterSource {
  /** The profile's record of a symbol, for the price of the ticker on screen. */
  recordOf?: (symbol: string) => TickerRecord | undefined;
  /** When a ticker reports next, when the app knows. */
  nextEarningsOf?: (ticker: TickerRecord) => NextEarnings | null;
  /** The names the first look reads (`askgFirstLookNames`): what each holding is worth, and what was asked about and when. */
  names?: readonly AskName[];
  /** The market a question about "the market" is about, and the names read for everybody (market-names.ts). */
  market?: { index: TickerRecord; names: readonly TickerRecord[] };
  /** The symbols a signal card already speaks for: no starter asks about one again. */
  taken?: ReadonlySet<string>;
}

/** The share of a portfolio one holding has to be, and the holdings it has to be among, for its size to be the question. */
const LARGE_SHARE = 0.2;
const LARGE_AMONG = 3;

type SessionMove = NonNullable<ReturnType<typeof sessionMove>>;

/** The figure of a question that already says its day. */
function dayFigure(move: SessionMove, label?: string): NonNullable<AskStarter["figure"]> {
  return moveFigure({ ...move, day: { words: "today", past: false } }, label);
}

/** The largest holding and its share, when every holding has a value to be a share of. */
function largestShare(names: readonly AskName[]): { symbol: string; share: number } | null {
  const held = names.filter((name) => name.tie === "held");
  if (held.length < LARGE_AMONG || !held.every((name) => name.value && name.value > 0)) return null;
  const total = held.reduce((sum, name) => sum + name.value!, 0);
  const share = held[0]!.value! / total;
  return share >= LARGE_SHARE ? { symbol: held[0]!.ticker.metadata.ticker, share } : null;
}

/** The first of these that reports within the week, and how many more do. */
function nextReport(tickers: readonly TickerRecord[], nextEarningsOf: CardSource["nextEarningsOf"], now: number): { symbol: string; days: number; more: number } | null {
  let first: { symbol: string; days: number } | null = null;
  let count = 0;
  for (const ticker of tickers) {
    const report = nextEarningsOf?.(ticker);
    const days = report ? daysUntil(report.date, now) : null;
    if (days === null || days > EARNINGS_DAYS) continue;
    count += 1;
    if (!first || days < first.days) first = { symbol: ticker.metadata.ticker, days };
  }
  return first ? { ...first, more: count - 1 } : null;
}

/**
 * The Ask tab's questions to start from: four at most, each with the figure
 * behind it when the prices on hand have one. Each is about the session its
 * figure is of, so Friday's move is not asked about as today's on a Sunday.
 * None is about a name a signal card already shows (signals.ts), none names a
 * ticker nothing is known about, and none asks what the app can already see
 * has no answer: a question without its reason is only a guess at what to ask.
 */
export function askgStarterCards({ config, tickers, activeSymbol, quoteOf, now, recordOf, nextEarningsOf, names = [], market, taken = new Set() }: CardSource): AskStarter[] {
  const holdings: TickerRecord[] = [];
  let up = 0;
  let down = 0;
  // The sessions the holdings' moves are of: one day's for most profiles, two where markets of two continents are held.
  const sessions = new Set<string>();
  const watchlistCounts = new Map<string, number>();
  const watched: TickerRecord[] = [];
  const widest = new Map<string, { symbol: string; move: SessionMove; said: boolean }>();
  for (const ticker of tickers) {
    const held = ticker.metadata.positions.some((position) => position.shares !== 0);
    if (!held && ticker.metadata.watchlists.length === 0) continue;
    (held ? holdings : watched).push(ticker);
    const move = OPTION_CATEGORIES.has(ticker.metadata.assetCategory?.toUpperCase() ?? "") ? null : sessionMove(quoteOf(ticker), now);
    // Counted as a figure rounds it: a holding that shows 0.0% is neither.
    if (held && move && Math.abs(move.percent) >= 0.05) {
      if (move.percent < 0) down += 1;
      else up += 1;
      sessions.add(move.day.words);
    }
    // A list's widest move, and first one no signal card already says.
    const said = taken.has(ticker.metadata.ticker.toUpperCase());
    for (const id of ticker.metadata.watchlists) {
      watchlistCounts.set(id, (watchlistCounts.get(id) ?? 0) + 1);
      const best = widest.get(id);
      if (move && (!best || (best.said && !said) || (best.said === said && Math.abs(move.percent) > Math.abs(best.move.percent)))) {
        widest.set(id, { symbol: ticker.metadata.ticker, move, said });
      }
    }
  }
  const holds = holdings.length > 0;
  const list = namedWatchlist(config, watchlistCounts);
  const watchlist = list?.name ?? null;
  const moved = list ? widest.get(list.id) : undefined;
  // At the weekend the week worth asking about is the one ahead.
  const weekend = [0, 6].includes(new Date(`${readerDate(now)}T00:00:00Z`).getUTCDay());
  const week = weekend ? "next week" : "this week";

  // How many holdings rose and fell, not what the portfolio made: that takes every position's size and currency.
  const session = sessions.size === 1 ? [...sessions][0]! : sessions.size === 0 ? "today" : "";
  const portfolio: AskStarter | null = holds ? {
    question: session && session !== "today" ? `How did my portfolio do ${session}?` : `How is my portfolio doing${session ? " today" : ""}?`,
    ...(up + down > 0 ? {
      figure: {
        text: `${up} up, ${down} down`,
        direction: up === down ? "flat" as const : up > down ? "up" as const : "down" as const,
      },
    } : {}),
  } : null;

  const indexMove = market ? sessionMove(quoteOf(market.index), now) : null;
  const marketStarter: AskStarter = {
    question: `What moved the market ${indexMove?.day.words ?? "today"}?`,
    ...(market && indexMove ? { figure: dayFigure(indexMove, market.index.metadata.name) } : {}),
  };

  // One name to ask about: the ticker on screen, the one asked about before, the person's watchlist, or the large
  // company that moved most.
  let about: AskStarter | null = null;
  const onScreen = activeSymbol && !taken.has(activeSymbol.toUpperCase()) ? activeSymbol : null;
  const asked = names.find((name) => name.tie === "asked" && name.at !== undefined
    && readerDate(name.at) !== readerDate(now) && !taken.has(name.ticker.metadata.ticker.toUpperCase()));
  if (onScreen) {
    const record = recordOf?.(onScreen);
    const move = record ? sessionMove(quoteOf(record), now) : null;
    about = { question: `What moved ${onScreen} ${move?.day.words ?? "today"}?`, ...(move ? { figure: dayFigure(move) } : {}) };
  } else if (asked) {
    const move = sessionMove(quoteOf(asked.ticker), now);
    about = {
      question: `What is new in ${asked.ticker.metadata.ticker} since ${formatDay(readerDate(asked.at!), "no-year")}?`,
      ...(move ? { figure: moveFigure(move) } : {}),
    };
  } else if (watchlist) {
    about = {
      question: `What moved in ${watchlistPhrase(watchlist)} ${moved?.move.day.words ?? "today"}?`,
      ...(moved ? { figure: dayFigure(moved.move, moved.symbol) } : {}),
    };
  } else if (market) {
    let best: { name: string; move: SessionMove } | null = null;
    for (const ticker of market.names) {
      const { ticker: symbol, name, assetCategory } = ticker.metadata;
      if (assetCategory !== "STK" || !name || taken.has(symbol.toUpperCase())) continue;
      const move = sessionMove(quoteOf(ticker), now);
      if (move && (!best || Math.abs(move.percent) > Math.abs(best.move.percent))) best = { name, move };
    }
    if (best && Math.abs(best.move.percent) >= 0.5) {
      about = { question: `What moved ${best.name} ${best.move.day.words}?`, figure: dayFigure(best.move) };
    }
  }

  // Asked only when a date on hand says one does: "none of them" is an answer nobody needs.
  const report = nextReport(holds ? holdings : watched, nextEarningsOf, now);
  const reports: AskStarter | null = report && (holds || watchlist) ? {
    question: holds ? "Which of my holdings report earnings next?" : `Which names in ${watchlistPhrase(watchlist!)} report next?`,
    figure: { text: report.more ? `${report.symbol} and ${report.more} more` : report.symbol, direction: "flat" },
  } : null;

  const largest = largestShare(names);
  const concentration: AskStarter | null = holds ? {
    question: "How concentrated is my portfolio?",
    ...(largest ? { figure: { label: largest.symbol, text: `${Math.round(largest.share * 100)}%`, direction: "flat" } } : {}),
  } : null;

  const calendar: AskStarter = { question: `What is on ${week}'s economic calendar?` };
  // Somebody with nothing in the app yet is asking the app itself what it is for.
  const help: AskStarter = { question: "What can I do with Gloom?" };
  const order = holds
    ? [portfolio, about, reports, ...(largest ? [concentration] : []), marketStarter, concentration, calendar]
    : watchlist
      ? [about, marketStarter, reports, calendar, help]
      : [marketStarter, about, help, calendar];
  const seen = new Set<string>();
  return order.filter((starter): starter is AskStarter => {
    if (!starter || seen.has(starter.question)) return false;
    seen.add(starter.question);
    return true;
  }).slice(0, 4);
}

/**
 * The questions a pane's first look offers: three, the first about the
 * holding that moved most when one did.
 */
export function askgStarters({ config, tickers, activeSymbol, quoteOf, now }: StarterSource): string[] {
  let holding: string | null = null;
  let heldMove: Move | null = null;
  let watchedMove: Move | null = null;
  const watchlistCounts = new Map<string, number>();
  for (const ticker of tickers) {
    const held = ticker.metadata.positions.some((position) => position.shares !== 0);
    const watched = ticker.metadata.watchlists.length > 0;
    if (!held && !watched) continue;
    if (held && !holding) holding = ticker.metadata.ticker;
    for (const id of ticker.metadata.watchlists) watchlistCounts.set(id, (watchlistCounts.get(id) ?? 0) + 1);
    const move = heldSessionMove(ticker, quoteOf(ticker), now);
    if (held) heldMove = larger(heldMove, move);
    else watchedMove = larger(watchedMove, move);
  }
  const watchlist = namedWatchlist(config, watchlistCounts)?.name ?? null;
  const move = heldMove ?? watchedMove;
  const portfolio = "How is my portfolio doing today?";
  const market = "What moved the market today?";
  const symbol = activeSymbol && activeSymbol !== move?.symbol ? activeSymbol : null;
  // A ticker to ask about when nothing better is at hand, never the one the first question names.
  const fallback = [holding, "NVDA", "SPY"].find((entry) => entry && entry !== move?.symbol)!;

  const first = move ? moveQuestion(move) : holding ? portfolio : market;
  const second = move && holding
    ? portfolio
    : symbol
      ? `What moved ${symbol} today?`
      : watchlist
        ? `What moved in ${watchlistPhrase(watchlist)} today?`
        : `What moved ${fallback} today?`;
  const third = holding
    ? "Which of my holdings report earnings this week?"
    : watchlist
      ? `Which names in ${watchlistPhrase(watchlist)} report this week?`
      : "What is on this week's economic calendar?";
  // Two wordings of one question would be two buttons for one answer.
  return [...new Set([first, second, third])];
}
