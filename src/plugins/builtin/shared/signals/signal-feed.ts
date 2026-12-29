import { getLanguage } from "../../../../i18n";
import { apiClient } from "../../../../api-client";
import { defaultOptionContractMultiplier, isOptionTicker } from "../../../../portfolio/position-metrics";
import type { AppConfig } from "../../../../types/config";
import type { TickerRecord } from "../../../../types/ticker";
import { canonicalExchange, isUsListingExchange } from "../../../../utils/exchanges";
import { parseOptionTicker } from "../../../../utils/options";

/**
 * Signals from Gloom's data for the names the first look reads: an insider
 * purchase, a buyback, futures positioning, a supplier's sales, each beside
 * what the price did. The stories are written once per company, coin or
 * market for everybody; the feed only picks the ones about the tickers it is
 * asked for.
 *
 * What is sent is the list of tickers, as a quote request sends it: symbol
 * and exchange, and nothing else (`feedTicker` says how each is named: a coin
 * as a coin, an option as the stock under it). No share count, cost, value,
 * portfolio or watchlist name goes with it, and nothing says which of them is
 * held. The list is the signed-in account's names, without broker accounts
 * kept on this device (`askAccountTickers`), the tickers it opened or asked
 * about lately, and the market's names, which are the same for everybody
 * (`askgFirstLookNames`). The feed is on unless the person turns it off (the
 * Data Signals commands, the Ask menu, what Ask sends); off, nothing is
 * asked, and the signals found on the device from prices stay.
 */
/** The price move a story sets its reading against: which way, how far (`27%`) and over what stretch (`1 month`). */
interface AskFeedMove {
  direction: "up" | "down" | "flat";
  percent: string;
  over: string;
}

type Tier = "free" | "plus" | "pro";
type Proof = Array<{ label: string; value: string }>;
interface Research {
  context?: string;
  family: string;
  source: string;
  observed: string;
  expiresAt: string;
  evidence: Proof;
  history?: Proof;
  note?: string;
  action?: { kind: string; label: string; plan: Tier; params?: Record<string, string> };
}

export interface AskFeedCard {
  research?: Research;
  id: string;
  /** The ticker of the person's own the card is shown for, as it was sent. */
  symbol: string;
  exchange: string;
  /** What the story is about, when that is not the ticker itself: its supplier, the metal a trust holds. */
  about: { name: string; nameEn?: string; symbol: string; exchange: string } | null;
  relation: "direct" | "underlying_of" | "exposed_to" | "supplier_of" | "customer_of" | "peer_of";
  direction: "up" | "down" | "flat";
  /** One line with its figures; for a locked card, the same finding without them. */
  line: string;
  /**
   * The line without the sentence that states the price move, and that move,
   * for a card that draws the move as a figure. Sent together or not at all:
   * an older server, a locked card and a line that says the move in its own
   * words send neither.
   */
  finding?: string | null;
  move?: AskFeedMove | null;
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
/** The most tickers one request names: every holding and watched name of an ordinary profile, and the market's. */
const FEED_TICKER_LIMIT = 200;
const FEED_TIMEOUT_MS = 15_000;

/** On unless the person turned it off. */
export function askSignalFeedOn(config: AppConfig): boolean {
  return config.pluginConfig?.[CLOUD_PLUGIN_ID]?.[ASK_SIGNAL_FEED_SETTING] !== false;
}

/** How a ticker and a card find each other: the symbol and exchange that were sent. */
export function feedKey(symbol: string, exchange: string | undefined): string {
  return `${symbol.trim().toUpperCase()}|${(exchange ?? "").trim().toUpperCase()}`;
}

const COIN_CATEGORIES = new Set(["CRYPTO", "CRYPTOCURRENCY"]);
/** A coin with what it is priced in: BTC-USD, ETH/EUR. */
const COIN_PAIR = /^([A-Z0-9]+)[-/][A-Z]{3,4}$/;
/** Where an order was routed, which is no listing: Interactive Brokers names many countries' shares this way. */
const routed = (exchange: string | undefined) => canonicalExchange(exchange) === "SMART";

/**
 * How a ticker is named to the feed, or null for one the feed has nothing to
 * say about. The feed is told a symbol and an exchange and nothing else, so
 * what the letters cannot say is said here, where the kind of holding is known:
 *
 * - a coin is named as a coin (BTC-USD), because SOL and LINK are also
 *   companies' tickers and a broker sends the bare letters;
 * - a standard US option is named as the stock, fund or index under it;
 * - a listing a broker names only by where the order was routed is named by
 *   its primary exchange, or as a US listing when it is priced in dollars,
 *   and not at all otherwise: MC routed in euros is LVMH, and the bare
 *   letters another company.
 */
export function feedTicker(ticker: TickerRecord): { symbol: string; exchange: string } | null {
  const { metadata } = ticker;
  const symbol = metadata.ticker.trim().toUpperCase();
  if (!symbol) return null;
  const category = metadata.assetCategory?.trim().toUpperCase() ?? "";
  const contracts = metadata.broker_contracts ?? [];
  const dollars = [metadata.currency, ...contracts.map((contract) => contract.currency)]
    .every((currency) => !currency || currency.trim().toUpperCase() === "USD");
  if (isOptionTicker(ticker)) {
    if (category === "FOP") return null;
    const parsed = defaultOptionContractMultiplier(ticker) !== null ? parseOptionTicker(symbol)?.underlying : null;
    const exchange = metadata.exchange?.trim() ?? "";
    const named = dollars && (!exchange || routed(exchange) || isUsListingExchange(exchange))
      ? contracts.find((contract) => contract.secType?.toUpperCase() === "OPT" && contract.symbol && contract.symbol !== contract.localSymbol)?.symbol
      : null;
    const underlying = (parsed ?? named)?.trim().toUpperCase();
    return underlying ? { symbol: underlying, exchange: "" } : null;
  }
  if (COIN_CATEGORIES.has(category)) {
    const coin = COIN_PAIR.exec(symbol)?.[1] ?? (/USD[TC]?$/.test(symbol) ? null : symbol);
    return { symbol: coin ? `${coin}-USD` : symbol, exchange: "CCC" };
  }
  const exchange = metadata.exchange?.trim() ?? "";
  if (!routed(exchange)) return { symbol, exchange };
  const primary = contracts.map((contract) => contract.primaryExchange?.trim()).find((venue) => venue && !routed(venue));
  if (primary) return { symbol, exchange: primary };
  return dollars ? { symbol, exchange: "" } : null;
}

/**
 * What the feed is asked, as the request's body: each ticker's symbol and
 * exchange (`feedTicker`). Null with no ticker to ask about.
 */
export function feedRequestBody(tickers: Iterable<TickerRecord>): string | null {
  const out = feedListings(tickers);
  return out.length > 0 ? JSON.stringify({ tickers: out }) : null;
}

export function feedListings(tickers: Iterable<TickerRecord>) {
  const seen = new Set<string>();
  const out: Array<{ symbol: string; exchange: string }> = [];
  for (const ticker of tickers) {
    const named = feedTicker(ticker);
    if (!named) continue;
    const key = feedKey(named.symbol, named.exchange);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(named);
    if (out.length >= FEED_TICKER_LIMIT) break;
  }
  return out;
}

export function isSignalCard(value: unknown): value is AskFeedCard {
  if (!value || typeof value !== "object") return false;
  const card = value as Partial<AskFeedCard>;
  if (card.research) {
    const { family, observed, expiresAt, source, evidence, history, action } = card.research;
    if (!/^f[1-9][0-9]{0,17}$/.test(card.id ?? "") || typeof card.exchange !== "string"
      || ![family, observed, expiresAt, source, card.day].every((v) => typeof v === "string" && v.length > 0)
      || (card.research.context != null && typeof card.research.context !== "string")
      || (card.research.note != null && typeof card.research.note !== "string")
      || !Number.isFinite(Date.parse(observed)) || !Number.isFinite(Date.parse(expiresAt))
      || !Array.isArray(evidence) || !evidence.length || (history != null && !Array.isArray(history))
      || [...evidence, ...(history ?? [])].some((row) => typeof row?.label !== "string" || typeof row.value !== "string")
      || (action && (typeof action.kind !== "string" || typeof action.label !== "string"
        || !["free", "plus", "pro"].includes(action.plan)
        || (action.params && (typeof action.params !== "object" || Array.isArray(action.params)
          || Object.values(action.params).some((v) => typeof v !== "string")))))) return false;
  }
  if (card.about?.nameEn != null && typeof card.about.nameEn !== "string") return false;
  if (card.about && ![card.about.name, card.about.symbol, card.about.exchange].every((v) => typeof v === "string")) return false;
  return typeof card.id === "string" && typeof card.symbol === "string" && typeof card.line === "string" && card.line.length > 0
    && typeof card.question === "string" && typeof card.rank === "number";
}

/** The cards for a request (`feedRequestBody`), strongest first. */
export async function loadAskSignalFeed(body: string, signal: AbortSignal): Promise<AskFeedCard[]> {
  return (await loadSignalPage(body, signal, "ask")).cards;
}

/** Pass only the existing quote-shaped ticker list, view and optional cursor.
 * Never persist user-specific results or carry them across plan changes. */
export async function loadSignalPage(body: string, signal: AbortSignal, view: "ask" | "ticker" | "history", before?: string, id?: string) {
  const { tickers } = JSON.parse(body);
  const payload = await apiClient.requestJson<{ cards?: unknown; next?: string }>("/cloud/signals/feed", {
    method: "POST",
    body: JSON.stringify({ tickers, view, before, id }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(FEED_TIMEOUT_MS)]),
  });
  const cards = Array.isArray(payload?.cards) ? payload.cards.filter(isSignalCard).filter((card) =>
    !card.research || view === "history" || Date.parse(card.research.expiresAt) > Date.now()) : [];
  return { cards, next: payload.next };
}

export function signalRequest(symbol: string, exchange = "") {
  return JSON.stringify({ tickers: [{ symbol, exchange }] });
}

export async function currentSignal(card: AskFeedCard, signal: AbortSignal, view: "ask" | "ticker") {
  const result = await loadSignalPage(signalRequest(card.symbol, card.exchange), signal, view, undefined, card.id);
  return result.cards.find((item) => item.id === card.id && item.research);
}

export function signalPrompt(card: AskFeedCard): string {
  const research = card.research;
  if (!research) return card.question;
  return research.context ? card.question + "\n\n" + research.context : card.question;
}

/** The strongest card for each ticker that has one, by the `feedKey` of the name it was sent under (`feedTicker`). */
export function feedByTicker(cards: readonly AskFeedCard[]): Map<string, AskFeedCard> {
  const best = new Map<string, AskFeedCard>();
  for (const card of cards) {
    const key = feedKey(card.symbol, card.exchange);
    const held = best.get(key);
    if (!held || card.rank > held.rank) best.set(key, card);
  }
  return best;
}

export const RELATION_WORDS: Partial<Record<AskFeedCard["relation"], string>> = {
  supplier_of: "Supplier",
  customer_of: "Customer",
  peer_of: "Peer",
};

/** Keep local names in their own language. Never translate or match by bare ticker on the client. */
export function signalCompanyName(about: NonNullable<AskFeedCard["about"]>): string {
  const language = getLanguage();
  const local = language.startsWith("zh") && ["TWSE", "TPEX", "HKEX", "SSE", "SZSE", "BSECN"].includes(about.exchange)
    || language === "ja" && about.exchange === "JPX"
    || language === "ko" && about.exchange === "KRX";
  return local ? about.name : about.nameEn?.trim() || about.name;
}

/**
 * A card's line as the first look shows it. A story about a supplier or a
 * customer says whose it is; one about what a fund holds already names the
 * metal or the coin in its own words.
 */
export function feedCardLine(card: AskFeedCard): string {
  const relation = card.about ? RELATION_WORDS[card.relation] : undefined;
  if (card.about && card.research) return [relation, signalCompanyName(card.about), "·", card.line].filter(Boolean).join(" ");
  return relation && card.about ? `${relation} ${signalCompanyName(card.about)}: ${card.line}` : card.line;
}

const MOVE_DIRECTIONS = new Set(["up", "down", "flat"]);
/** `1 month` as a desk writes it beside a figure: 1M, 5D, 1Y. */
const STRETCH = /^(\d+) (?:trading )?(day|week|month|year)s?$/;

/** The price move a card draws as a figure: whose it is, when not the card's own name, and how it reads (`-27%`, `1M`). */
export interface AskCardMove {
  /** `Bitcoin` for a fund that holds it, `Customer Gigabyte Technology` for a story one link away; null for the card's own shares. */
  whose: string | null;
  direction: AskFeedMove["direction"];
  text: string;
  over: string;
}

/**
 * The finding and the move of a card whose feed sent them apart, or null for
 * one that sent the line whole. The finding stands alone here: whose story it
 * is goes with the move's figure.
 */
export function feedCardMove(card: AskFeedCard): { finding: string; move: AskCardMove } | null {
  const { finding, move } = card;
  if (typeof finding !== "string" || !finding || !move || typeof move !== "object") return null;
  if (!MOVE_DIRECTIONS.has(move.direction) || typeof move.percent !== "string" || typeof move.over !== "string") return null;
  if (move.direction !== "flat" && !/^\d[\d.,]*%$/.test(move.percent)) return null;
  const relation = card.about ? RELATION_WORDS[card.relation] : undefined;
  const stretch = STRETCH.exec(move.over);
  return {
    finding,
    move: {
      whose: card.about ? (relation ? `${relation} ${signalCompanyName(card.about)}` : signalCompanyName(card.about)) : null,
      direction: move.direction,
      text: move.direction === "flat" ? "0%" : `${move.direction === "up" ? "+" : "-"}${move.percent}`,
      over: stretch ? `${stretch[1]}${stretch[2]![0]!.toUpperCase()}` : move.over,
    },
  };
}
