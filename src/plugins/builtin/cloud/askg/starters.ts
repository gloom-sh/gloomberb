import { hasValidQuoteObservationTime, isQuoteStaleForCurrentSession } from "../../../../market-data/quotes/freshness";
import type { AppConfig } from "../../../../types/config";
import type { Quote } from "../../../../types/financials";
import type { TickerRecord } from "../../../../types/ticker";

/**
 * The questions a first look can send with one click, worded from what this
 * profile holds: a holding that moved, the portfolio, a watchlist by its
 * name, the ticker on screen. They are put together here, from the config
 * and the prices already on hand, and nothing about them is sent anywhere
 * until one is asked.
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
function sessionMove(ticker: TickerRecord, quote: Quote | null, now: number): Move | null {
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
function namedWatchlist(config: StarterSource["config"], counts: ReadonlyMap<string, number>): string | null {
  let best: { name: string; count: number } | null = null;
  for (const watchlist of config.watchlists) {
    const count = counts.get(watchlist.id) ?? 0;
    const name = watchlist.name.replace(/\s+/g, " ").trim();
    if (count === 0 || !name || name.length > MAX_LIST_NAME_LENGTH) continue;
    if (!best || count > best.count) best = { name, count };
  }
  return best?.name ?? null;
}

/** `my Semis watchlist`, without saying "my" or "watchlist" twice for a list already called so. */
function watchlistPhrase(name: string): string {
  const named = /watch\s*list/i.test(name) ? name : `${name} watchlist`;
  return /^my\b/i.test(named) ? named : `my ${named}`;
}

/** A question to start from, with the word that says what it is about. */
export interface ASKGStarter {
  label: string;
  question: string;
}

/**
 * The questions to start from. A pane offers three, the first about the
 * holding that moved most when one did. `cards` is the Ask tab's first look:
 * four, and none about one ticker's move, which its signals say (signals.ts).
 */
export function askgStarters({ config, tickers, activeSymbol, quoteOf, now, cards = false }: StarterSource & { cards?: boolean }): ASKGStarter[] {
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
    const move = cards ? null : sessionMove(ticker, quoteOf(ticker), now);
    if (held) heldMove = larger(heldMove, move);
    else watchedMove = larger(watchedMove, move);
  }
  const watchlist = namedWatchlist(config, watchlistCounts);
  const move = heldMove ?? watchedMove;
  const portfolio: ASKGStarter = { label: "Portfolio", question: "How is my portfolio doing today?" };
  const market: ASKGStarter = { label: "Market", question: "What moved the market today?" };
  const symbol = activeSymbol && activeSymbol !== move?.symbol ? activeSymbol : null;
  // A ticker to ask about when nothing better is at hand, never the one the first question names.
  const fallback = [holding, "NVDA", "SPY"].find((entry) => entry && entry !== move?.symbol)!;

  const first: ASKGStarter = move ? { label: move.symbol, question: moveQuestion(move) } : holding ? portfolio : market;
  const second: ASKGStarter = move && holding
    ? portfolio
    : symbol
      ? { label: symbol, question: `What moved ${symbol} today?` }
      : watchlist
        ? { label: "Watchlist", question: `What moved in ${watchlistPhrase(watchlist)} today?` }
        : { label: fallback, question: `What moved ${fallback} today?` };
  const calendar: ASKGStarter = { label: "Macro", question: "What is on this week's economic calendar?" };
  const third: ASKGStarter = holding
    ? { label: "Earnings", question: "Which of my holdings report earnings this week?" }
    : watchlist
      ? { label: "Earnings", question: `Which names in ${watchlistPhrase(watchlist)} report this week?` }
      : calendar;
  const starters = cards ? [first, second, third, first === market ? calendar : market, calendar] : [first, second, third];
  // Two wordings of one question would be two buttons for one answer.
  const seen = new Set<string>();
  return starters.filter((starter) => !seen.has(starter.question) && !!seen.add(starter.question)).slice(0, cards ? 4 : 3);
}
