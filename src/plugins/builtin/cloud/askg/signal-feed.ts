import { apiClient } from "../../../../api-client";
import { instrumentFromTicker } from "../../../../market-data/request-types";
import type { AppConfig } from "../../../../types/config";
import type { TickerRecord } from "../../../../types/ticker";

/**
 * Signals from Gloom's data for the person's names: an insider purchase, a
 * buyback, futures positioning, a supplier's sales, each beside what the
 * price did. The stories are written once per company, coin or market for
 * everybody; the feed only picks the ones about the tickers it is asked for.
 *
 * What is sent is the list of tickers, as a quote request sends it: symbol
 * and exchange, and nothing else. No share count, cost, value, portfolio or
 * watchlist name goes with it, and which of a person's names matter most
 * (holdings before watched names) is decided here. The tickers are the ones
 * Ask may see: what a broker account kept on this device holds is left out
 * (`askVisibleTickers`). The feed is on unless the person turns it off (the
 * Data Signals commands, the Ask menu, what Ask sends); off, nothing is
 * asked, and the signals found on the device from prices stay.
 */
export interface AskFeedCard {
  id: string;
  /** The ticker of the person's own the card is shown for, as it was sent. */
  symbol: string;
  exchange: string;
  /** What the story is about, when that is not the ticker itself: its supplier, the metal a trust holds. */
  about: { name: string; symbol: string; exchange: string } | null;
  relation: "direct" | "underlying_of" | "exposed_to" | "supplier_of" | "customer_of" | "peer_of";
  direction: "up" | "down" | "flat";
  /** One line with its figures; for a locked card, the same finding without them. */
  line: string;
  question: string;
  /** The figures need a plan the account does not have. */
  locked: boolean;
  plan: "free" | "plus" | "pro";
  /** 0 to 100: how unusual the reading is for its own series, less for a story one link away or an old figure. */
  rank: number;
  day: string;
}

/** The Gloom Cloud plugin's setting that turns the feed off. */
export const ASK_SIGNAL_FEED_SETTING = "askSignalFeed";
const CLOUD_PLUGIN_ID = "gloomberb-cloud";
/** The most tickers one request names: every holding and watched name of an ordinary profile. */
export const FEED_TICKER_LIMIT = 200;
const FEED_TIMEOUT_MS = 15_000;

/** On unless the person turned it off. */
export function askSignalFeedOn(config: AppConfig): boolean {
  return config.pluginConfig?.[CLOUD_PLUGIN_ID]?.[ASK_SIGNAL_FEED_SETTING] !== false;
}

/** How a ticker and a card find each other: the symbol and exchange that were sent. */
export function feedKey(symbol: string, exchange: string | undefined): string {
  return `${symbol.trim().toUpperCase()}|${(exchange ?? "").trim().toUpperCase()}`;
}

/**
 * What the feed is asked, as the request's body: each ticker's symbol and
 * exchange, as a quote request names it. Null with no ticker to ask about.
 */
export function feedRequestBody(tickers: Iterable<TickerRecord>): string | null {
  const seen = new Set<string>();
  const out: Array<{ symbol: string; exchange: string }> = [];
  for (const ticker of tickers) {
    const instrument = instrumentFromTicker(ticker);
    if (!instrument) continue;
    const key = feedKey(instrument.symbol, instrument.exchange);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ symbol: instrument.symbol, exchange: instrument.exchange ?? "" });
    if (out.length >= FEED_TICKER_LIMIT) break;
  }
  return out.length > 0 ? JSON.stringify({ tickers: out }) : null;
}

function isCard(value: unknown): value is AskFeedCard {
  if (!value || typeof value !== "object") return false;
  const card = value as Partial<AskFeedCard>;
  return typeof card.id === "string" && typeof card.symbol === "string" && typeof card.line === "string" && card.line.length > 0
    && typeof card.question === "string" && typeof card.rank === "number";
}

/** The cards for a request (`feedRequestBody`), strongest first. */
export async function loadAskSignalFeed(body: string, signal: AbortSignal): Promise<AskFeedCard[]> {
  const payload = await apiClient.requestJson<{ cards?: unknown }>("/cloud/signals/feed", {
    method: "POST",
    body,
    signal: AbortSignal.any([signal, AbortSignal.timeout(FEED_TIMEOUT_MS)]),
  });
  return Array.isArray(payload?.cards) ? payload.cards.filter(isCard) : [];
}

/** The strongest card for each ticker that has one, by `feedKey`. */
export function feedByTicker(cards: readonly AskFeedCard[]): Map<string, AskFeedCard> {
  const best = new Map<string, AskFeedCard>();
  for (const card of cards) {
    const key = feedKey(card.symbol, card.exchange);
    const held = best.get(key);
    if (!held || card.rank > held.rank) best.set(key, card);
  }
  return best;
}

const RELATION_WORDS: Partial<Record<AskFeedCard["relation"], string>> = {
  supplier_of: "Supplier",
  customer_of: "Customer",
  peer_of: "Peer",
};

/**
 * A card's line as the first look shows it. A story about a supplier or a
 * customer says whose it is; one about what a fund holds already names the
 * metal or the coin in its own words.
 */
export function feedCardLine(card: AskFeedCard): string {
  const relation = card.about ? RELATION_WORDS[card.relation] : undefined;
  return relation && card.about ? `${relation} ${card.about.name}: ${card.line}` : card.line;
}
