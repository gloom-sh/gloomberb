import { shortCompanyName } from "../../../../tickers/company-name";
import type { TickerRecord } from "../../../../types/ticker";
import type { ASKGToolRow, ASKGTurn } from "./model";

type JsonValue = NonNullable<ASKGToolRow["args"]>[string];

/**
 * The names a person asked Ask about, so the first look reads them as it
 * reads what they hold: a question about a company is the plainest sign of
 * interest in it there is.
 *
 * A finished answer's names are the tickers its reads were about, kept with
 * the day in the Gloom Cloud plugin's settings: the symbol, its exchange when
 * the read named one, and when. Nothing of the question or the answer is
 * kept. Before any answer was seen on this device, the names are read from
 * the titles of the account's conversations, which the app lists anyway.
 * A name is dropped a month after it was last asked about.
 */

/** The Gloom Cloud plugin's setting that keeps them. */
export const ASK_ASKED_NAMES_SETTING = "askAskedNames";

export interface AskedName {
  symbol: string;
  exchange?: string;
  /** When it was last asked about. */
  at: number;
}

const DAY_MS = 86_400_000;
/** How long a question counts. */
const KEEP_MS = 30 * DAY_MS;
/** The most names kept. */
const KEEP_NAMES = 24;
/** The most names one answer adds. */
const TURN_NAMES = 5;
/** An answer that read more names than this was about a list, a screen or a portfolio; only the ones its question names count. */
const BROAD_TURN_NAMES = 8;
/** A listing's symbol, as a read names it; an option contract's is longer and has no place here. */
const SYMBOL = /^[A-Z0-9][A-Z0-9.\-=^]{0,11}$/;
const SYMBOL_KEYS = ["symbol", "symbols", "ticker", "tickers"] as const;

function symbolsIn(value: JsonValue | undefined, exchange: string | undefined, out: Array<{ symbol: string; exchange?: string }>): void {
  if (typeof value === "string") {
    for (const part of value.split(/[,\s]+/)) {
      const symbol = part.trim().toUpperCase();
      if (SYMBOL.test(symbol)) out.push({ symbol, ...(exchange ? { exchange } : {}) });
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) symbolsIn(item, exchange, out);
    return;
  }
  if (value && typeof value === "object") {
    const own = typeof value.exchange === "string" && value.exchange.trim() ? value.exchange.trim().toUpperCase() : exchange;
    for (const key of SYMBOL_KEYS) symbolsIn(value[key], own, out);
  }
}

/**
 * The names a finished answer was about: the tickers its reads named, the
 * ones the question itself names first, then the ones read most. Empty for an
 * answer still being written or one that failed.
 */
export function turnSubjects(turn: Pick<ASKGTurn, "prompt" | "tools" | "status">): Array<{ symbol: string; exchange?: string }> {
  if (turn.status !== "complete") return [];
  const read: Array<{ symbol: string; exchange?: string }> = [];
  for (const tool of turn.tools) {
    if (tool.args) symbolsIn(tool.args, undefined, read);
  }
  const found = new Map<string, { symbol: string; exchange?: string; count: number; first: number }>();
  read.forEach((entry, index) => {
    const known = found.get(entry.symbol);
    if (known) {
      known.count += 1;
      if (!known.exchange && entry.exchange) known.exchange = entry.exchange;
    } else {
      found.set(entry.symbol, { ...entry, count: 1, first: index });
    }
  });
  const words = new Set(turn.prompt.toUpperCase().split(/[^A-Z0-9.\-=^]+/).map((word) => word.replace(/^[.\-]+|[.\-]+$/g, "")));
  const all = [...found.values()];
  const named = all.filter((entry) => words.has(entry.symbol));
  const rest = all.length <= BROAD_TURN_NAMES ? all.filter((entry) => !words.has(entry.symbol)) : [];
  const byReads = (a: typeof all[number], b: typeof all[number]) => b.count - a.count || a.first - b.first;
  return [...named.sort(byReads), ...rest.sort(byReads)]
    .slice(0, TURN_NAMES)
    .map(({ symbol, exchange }) => ({ symbol, ...(exchange ? { exchange } : {}) }));
}

/** What the setting holds, as names: newest first, none older than a month, nothing that is not a name. */
export function storedAsked(value: unknown, now: number): AskedName[] {
  if (!Array.isArray(value)) return [];
  const names: AskedName[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const { symbol, exchange, at } = item as Partial<AskedName>;
    if (typeof symbol !== "string" || !SYMBOL.test(symbol) || typeof at !== "number" || !Number.isFinite(at)) continue;
    if (now - at > KEEP_MS || seen.has(symbol)) continue;
    seen.add(symbol);
    names.push({ symbol, ...(typeof exchange === "string" && exchange ? { exchange } : {}), at });
  }
  return names.sort((a, b) => b.at - a.at).slice(0, KEEP_NAMES);
}

/** The kept names with an answer's added: the newest first, each once. */
export function rememberAsked(stored: readonly AskedName[], subjects: ReadonlyArray<{ symbol: string; exchange?: string }>, now: number): AskedName[] {
  const added = subjects.map((subject) => ({ ...subject, at: now }));
  const fresh = new Set(added.map((entry) => entry.symbol));
  return storedAsked([...added, ...stored.filter((entry) => !fresh.has(entry.symbol))], now);
}

/** Capital letters a question uses that are no company's ticker there, though each is one somewhere. */
const NOT_A_TICKER = new Set([
  "AI", "IT", "US", "UK", "EU", "HK", "CEO", "CFO", "IPO", "ETF", "EPS", "GDP", "CPI", "PCE", "PMI", "FED", "FOMC", "ECB", "BOJ",
  "USD", "EUR", "JPY", "HKD", "CNY", "YOY", "QOQ", "YTD", "TTM", "PE", "EV", "FCF", "DCF", "ROE", "ROI", "SEC", "FDA", "API", "ATH",
  "OTC", "ADR", "REIT", "SPAC", "ESG", "FY", "Q1", "Q2", "Q3", "Q4", "H1", "H2", "AM", "PM", "ET", "OK", "VS", "ALL", "ANY", "ARE",
  "CAN", "FOR", "HAS", "NOW", "ON", "ONE", "OR", "OUT", "SO", "TWO", "BE", "BY", "GO", "IS", "ME", "MY", "NO", "OF", "TO", "UP", "WE",
]);
/** A company's name that is also a word a question uses for something else. */
const NOT_A_COMPANY = new Set([
  "block", "unity", "target", "shell", "match", "chase", "square", "coach", "nasdaq", "global", "vital", "public", "delta",
  "united", "american", "progressive", "discovery", "paramount", "frontier", "spirit", "republic", "service", "toast", "compass",
]);
/** The shortest company name looked for in a title: a shorter one is too often another word. */
const NAME_LETTERS = 5;

/**
 * The names the titles of an account's conversations are about, newest
 * first. A title is the opening of its question, so this reads only what a
 * person typed: a known symbol written as one, in capitals, or the name of a
 * company the first look already reads. It finds less than an answer's reads
 * do and stands in for them until there are some.
 */
export function askedInTitles(
  conversations: ReadonlyArray<{ title: string | null; lastMessageAt?: string | null; updatedAt?: string | null }>,
  /** The profile's tickers and the market's: a symbol counts only if it is one of these. */
  known: Iterable<TickerRecord>,
  /** The names looked for by company name too: what the account holds and watches, and the market's. */
  byName: Iterable<TickerRecord>,
  now: number,
): AskedName[] {
  const symbols = new Map<string, TickerRecord>();
  for (const ticker of known) {
    const symbol = ticker.metadata.ticker.trim().toUpperCase();
    if (SYMBOL.test(symbol) && !symbols.has(symbol)) symbols.set(symbol, ticker);
  }
  const companies: Array<{ pattern: RegExp; ticker: TickerRecord }> = [];
  for (const ticker of byName) {
    const name = ticker.metadata.name?.trim() ? shortCompanyName(ticker.metadata.name).trim().toLowerCase() : "";
    if (name.length < NAME_LETTERS || NOT_A_COMPANY.has(name) || !SYMBOL.test(ticker.metadata.ticker.trim().toUpperCase())) continue;
    companies.push({ pattern: new RegExp(`(?<![\\p{L}\\p{N}])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "iu"), ticker });
  }
  const found = new Map<string, AskedName>();
  const note = (ticker: TickerRecord, at: number) => {
    const symbol = ticker.metadata.ticker.trim().toUpperCase();
    const held = found.get(symbol);
    if (held && held.at >= at) return;
    const exchange = ticker.metadata.exchange?.trim();
    found.set(symbol, { symbol, ...(exchange ? { exchange } : {}), at });
  };
  for (const conversation of conversations) {
    const title = conversation.title?.trim();
    const at = Date.parse(conversation.lastMessageAt ?? conversation.updatedAt ?? "");
    if (!title || !Number.isFinite(at) || now - at > KEEP_MS) continue;
    for (const raw of title.split(/[^A-Za-z0-9.\-=^$]+/)) {
      const word = raw.replace(/^\$/, "").replace(/[.\-]+$/, "");
      // Written as a ticker: in capitals, or after a dollar sign. A number is one only where four digits or more are no year.
      const cashtag = raw.startsWith("$");
      if (!cashtag && word !== word.toUpperCase()) continue;
      const symbol = word.toUpperCase();
      if (symbol.length < 2 || (!cashtag && NOT_A_TICKER.has(symbol))) continue;
      if (/^\d+$/.test(symbol) && (symbol.length < 4 || /^(19|20)\d\d$/.test(symbol))) continue;
      const ticker = symbols.get(symbol);
      if (ticker) note(ticker, at);
    }
    for (const company of companies) {
      if (company.pattern.test(title)) note(company.ticker, at);
    }
  }
  return [...found.values()].sort((a, b) => b.at - a.at).slice(0, KEEP_NAMES);
}
