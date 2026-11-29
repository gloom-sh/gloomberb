// What an empty alerts list offers someone who already follows tickers: a few of their own held and watched names,
// each opening the form that adds an alert on it, filled in. Nothing is saved until the form is sent.
import { tf } from "../../../i18n";
import { resolveTickerInstrumentKind } from "../../../tickers/instrument-kind";
import { SEEDED_LIST_MIN_STARTERS, STARTER_SYMBOLS } from "../../../tickers/starter-symbols";
import type { TickerInstrumentKind } from "../../../types/instrument";
import type { Portfolio, TickerRecord, Watchlist } from "../../../types/ticker";
import { ADD_ALERT_COMMAND_ID, alertListingOfTicker } from "../../../ui/context-menu";
import { isUsListingExchange, parsePublicTickerKey } from "../../../utils/exchanges";
import { alertListing } from "./format";
import { earningsResultsAlertValues, listingResearchAlertValues } from "./research-builder";

/** Add Event Alert, the command whose form adds an earnings alert. */
const ADD_EVENT_ALERT_COMMAND_ID = "set-event-alert";

/** The most names an empty list offers: a start, not a list of its own. */
const ALERT_STARTER_LIMIT = 3;

/** Prices offers a price alert on a name; Events an earnings alert on one. */
export type AlertStarterKind = "price" | "earnings";

/** The command whose form each kind opens: SA's, or Add Event Alert's. */
export const ALERT_STARTER_COMMANDS: Readonly<Record<AlertStarterKind, string>> = { price: ADD_ALERT_COMMAND_ID, earnings: ADD_EVENT_ALERT_COMMAND_ID };

interface AlertStarter {
  /** The listing the form is filled in with, which no two starters share. */
  key: string;
  /** What its button says: AAPL, BHP:ASX, NVDA earnings. */
  text: string;
  /** What it does, in full, as the pane menu lists it. */
  label: string;
  values: Record<string, string>;
}

/** What a price alert reads from a listing's quote. An option, a bond, a perpetual or an event contract is added by hand. */
const PRICED_KINDS: ReadonlySet<TickerInstrumentKind> = new Set(["equity", "fund", "crypto", "currency", "index", "future"]);

/**
 * The user's own names, held before watched: each by the first of their lists
 * it is on, in the order the lists are kept, and by symbol within a list, as
 * PF lists them. A portfolio imported from a manager's 13F holds the
 * manager's names, not theirs, so it comes after the watchlists. A ticker on
 * no list the config still has is followed by none.
 *
 * A watchlist of starter names only, as many as the app seeds, is the app's
 * list, not theirs, as the server and the company picker read it: it offers
 * none. On a watchlist of their own, a starter name comes after the names
 * they added to it.
 */
function followedTickers(
  lists: { portfolios: readonly Portfolio[]; watchlists: readonly Watchlist[] },
  tickers: Iterable<TickerRecord>,
): TickerRecord[] {
  const all = [...tickers];
  const members = new Map<string, string[]>();
  for (const { metadata } of all) {
    for (const id of metadata.watchlists) members.set(id, [...members.get(id) ?? [], metadata.ticker]);
  }
  const watchlists = lists.watchlists.filter((watchlist) => {
    const symbols = members.get(watchlist.id) ?? [];
    return symbols.length < SEEDED_LIST_MIN_STARTERS || !symbols.every((symbol) => STARTER_SYMBOLS.has(symbol));
  });
  const own = lists.portfolios.filter((portfolio) => !portfolio.importedFrom);
  const imported = lists.portfolios.filter((portfolio) => portfolio.importedFrom);
  const portfolioRank = new Map([...own.map((portfolio, index) => [portfolio.id, index] as const),
    ...imported.map((portfolio, index) => [portfolio.id, own.length + watchlists.length + index] as const)]);
  const watchlistRank = new Map(watchlists.map((watchlist, index) => [watchlist.id, own.length + index] as const));
  const ranked: Array<{ ticker: TickerRecord; rank: number; seeded: boolean }> = [];
  for (const ticker of all) {
    const held = ticker.metadata.portfolios.map((id) => portfolioRank.get(id)).filter((rank): rank is number => rank !== undefined);
    const watched = ticker.metadata.watchlists.map((id) => watchlistRank.get(id)).filter((rank): rank is number => rank !== undefined);
    if (!held.length && !watched.length) continue;
    const rank = Math.min(...held, ...watched);
    ranked.push({ ticker, rank, seeded: !held.includes(rank) && STARTER_SYMBOLS.has(ticker.metadata.ticker) });
  }
  return ranked
    .sort((left, right) => left.rank - right.rank || Number(left.seeded) - Number(right.seeded)
      || left.ticker.metadata.ticker.localeCompare(right.ticker.metadata.ticker))
    .map(({ ticker }) => ticker);
}

/**
 * A listing as its button says it: by its symbol on a US venue, which is the
 * US line SA reads a bare symbol as, and with its venue anywhere else (BHP:ASX
 * beside the NYSE receipt's BHP). A coin or a currency pair names itself, as
 * the alerts list writes it.
 */
function shownListing(listing: string): string {
  const shown = alertListing({ symbol: listing });
  const { symbol, exchange } = parsePublicTickerKey(shown);
  return exchange && isUsListingExchange(exchange) ? symbol : shown;
}

/** SA's form on the row's listing, as a ticker row's Add Alert opens it. */
function priceStarter(ticker: TickerRecord): AlertStarter | null {
  if (!PRICED_KINDS.has(resolveTickerInstrumentKind(ticker))) return null;
  const listing = alertListingOfTicker(ticker);
  const text = shownListing(listing);
  return { key: listing, text, label: tf("Add alert on {listing}", { listing: text }), values: { symbol: listing } };
}

/**
 * Add Event Alert's form for an earnings alert once results are out, as ERN
 * opens it, on a company's shares on a US exchange only: the form refuses a
 * listing abroad (BHP:ASX, SAN in Paris saved under the bare SAN) or over the
 * counter, and a fund has no earnings.
 */
function earningsStarter(ticker: TickerRecord): AlertStarter | null {
  if (resolveTickerInstrumentKind(ticker) !== "equity") return null;
  const { symbol, exchange } = parsePublicTickerKey(alertListingOfTicker(ticker));
  if (!exchange || !isUsListingExchange(exchange) || !listingResearchAlertValues("earnings_date", { symbol, exchange })) return null;
  return {
    key: `${symbol}:${exchange}`,
    text: tf("{symbol} earnings", { symbol }),
    label: tf("Add earnings alert on {symbol}", { symbol }),
    values: earningsResultsAlertValues(symbol, exchange),
  };
}

/** The first few followed names `kind` can be added on, each once, holdings first. */
export function alertStarters(
  kind: AlertStarterKind,
  lists: { portfolios: readonly Portfolio[]; watchlists: readonly Watchlist[] },
  tickers: Iterable<TickerRecord>,
  limit = ALERT_STARTER_LIMIT,
): AlertStarter[] {
  const starters = new Map<string, AlertStarter>();
  for (const ticker of followedTickers(lists, tickers)) {
    if (starters.size >= limit) break;
    const starter = kind === "price" ? priceStarter(ticker) : earningsStarter(ticker);
    if (starter && !starters.has(starter.key)) starters.set(starter.key, starter);
  }
  return [...starters.values()];
}
