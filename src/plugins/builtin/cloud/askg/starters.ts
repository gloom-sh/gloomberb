import { hasValidQuoteObservationTime, isQuoteStaleForCurrentSession } from "../../../../market-data/quotes/freshness";
import type { AppConfig } from "../../../../types/config";
import type { Quote } from "../../../../types/financials";
import type { TickerRecord } from "../../../../types/ticker";
import { signedFixed } from "../../../../utils/format";
import { sessionMove } from "./signals";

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
  /** The market a question about "the market" is about, and the names read for everybody (market-names.ts). */
  market?: { index: TickerRecord; names: readonly TickerRecord[] };
  /** The symbols a signal card already speaks for: no starter asks about one again. */
  taken?: ReadonlySet<string>;
}

/**
 * The Ask tab's questions to start from: four at most, each with the figure
 * behind it when the prices on hand have one. None is about a name a signal
 * card already shows (signals.ts), and none names a ticker nothing is known
 * about: a question without its reason is only a guess at what to ask.
 */
export function askgStarterCards({ config, tickers, activeSymbol, quoteOf, now, recordOf, market, taken = new Set() }: CardSource): AskStarter[] {
  let holds = false;
  let up = 0;
  let down = 0;
  // The sessions the holdings' moves are of: one day's for most profiles, two where markets of two continents are held.
  const sessions = new Set<string>();
  const watchlistCounts = new Map<string, number>();
  const widest = new Map<string, { symbol: string; move: NonNullable<ReturnType<typeof sessionMove>>; said: boolean }>();
  for (const ticker of tickers) {
    const held = ticker.metadata.positions.some((position) => position.shares !== 0);
    if (!held && ticker.metadata.watchlists.length === 0) continue;
    const move = OPTION_CATEGORIES.has(ticker.metadata.assetCategory?.toUpperCase() ?? "") ? null : sessionMove(quoteOf(ticker), now);
    if (held) {
      holds = true;
      // Counted as a figure rounds it: a holding that shows 0.0% is neither.
      if (move && Math.abs(move.percent) >= 0.05) {
        if (move.percent < 0) down += 1;
        else up += 1;
        sessions.add(move.day.words);
      }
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
  const list = namedWatchlist(config, watchlistCounts);
  const watchlist = list?.name ?? null;
  const moved = list ? widest.get(list.id) : undefined;

  // How many holdings rose and fell, not what the portfolio made: that takes every position's size and currency.
  const session = sessions.size === 1 ? [...sessions][0]! : "";
  const portfolio: AskStarter | null = holds ? {
    question: "How is my portfolio doing today?",
    ...(up + down > 0 ? {
      figure: {
        label: session === "today" ? "Holdings" : session ? `Holdings ${session}` : "Holdings, last session",
        text: `${up} up, ${down} down`,
        direction: up === down ? "flat" as const : up > down ? "up" as const : "down" as const,
      },
    } : {}),
  } : null;

  const indexMove = market ? sessionMove(quoteOf(market.index), now) : null;
  const marketStarter: AskStarter = {
    question: "What moved the market today?",
    ...(market && indexMove ? { figure: moveFigure(indexMove, market.index.metadata.name) } : {}),
  };

  // One name to ask about: the ticker on screen, the person's watchlist, or the large company that moved most today.
  let about: AskStarter | null = null;
  const onScreen = activeSymbol && !taken.has(activeSymbol.toUpperCase()) ? activeSymbol : null;
  if (onScreen) {
    const record = recordOf?.(onScreen);
    const move = record ? sessionMove(quoteOf(record), now) : null;
    about = { question: `What moved ${onScreen} today?`, ...(move ? { figure: moveFigure(move) } : {}) };
  } else if (watchlist) {
    about = {
      question: `What moved in ${watchlistPhrase(watchlist)} today?`,
      ...(moved ? { figure: moveFigure(moved.move, moved.symbol) } : {}),
    };
  } else if (market) {
    let best: { name: string; move: NonNullable<ReturnType<typeof sessionMove>> } | null = null;
    for (const ticker of market.names) {
      const { ticker: symbol, name, assetCategory } = ticker.metadata;
      if (assetCategory !== "STK" || !name || taken.has(symbol.toUpperCase())) continue;
      const move = sessionMove(quoteOf(ticker), now);
      if (move && (!best || Math.abs(move.percent) > Math.abs(best.move.percent))) best = { name, move };
    }
    // Asked about the session the move was in, so the figure beside it needs no day of its own.
    if (best && Math.abs(best.move.percent) >= 0.5) {
      about = { question: `What moved ${best.name} ${best.move.day.words}?`, figure: moveFigure({ ...best.move, day: { words: "today", past: false } }) };
    }
  }

  const reports: AskStarter | null = holds
    ? { question: "Which of my holdings report earnings this week?" }
    : watchlist
      ? { question: `Which names in ${watchlistPhrase(watchlist)} report this week?` }
      : null;
  const calendar: AskStarter = { question: "What is on this week's economic calendar?" };
  const order = holds ? [portfolio, about, reports, marketStarter, calendar] : [marketStarter, about, reports, calendar];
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
