import { dayFirstParts, formatShortDate } from "../../../../utils/datetime-format";
import { MISSING_VALUE, formatTradeSize } from "../../../../utils/format";
import { sampleStatistics } from "../../../../components/chart/curve/model";
import type { TapeQuote, TapeSnapshot, TapeTrade } from "../../../../api-client/tape";

/**
 * How the tape reaches the pane: `dropped` when it was live and went down while its market trades, which the reader has
 * to know, and `snapshot` where there is no live tape to lose (the market is closed, or the source has none).
 */
export function tapeConnection({ connected, interrupted, wasLive, trading, snapshotOnly }: {
  /** What the tape says of its own feed, and whether the stream to the app is down. */
  connected: boolean;
  interrupted: boolean;
  /** This listing's tape has been live since the pane opened it. */
  wasLive: boolean;
  trading: boolean;
  snapshotOnly: boolean;
}): "live" | "dropped" | "snapshot" {
  if (snapshotOnly) return "snapshot";
  if ((interrupted || !connected) && wasLive && trading) return "dropped";
  return connected ? "live" : "snapshot";
}

/** Preserve source order within a millisecond instead of rounding nanoseconds. */
export function tapeTimeKey(value: string): string {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(value);
  return match ? `${match[1]}.${(match[2] ?? "").padEnd(9, "0")}Z` : value;
}
const tapeTime = (value: string | null) => value ? value.replace("T", " ").replace(/Z$/, "") : MISSING_VALUE;
/** Footer and session stamps read to the second; row detail keeps the exact SIP nanoseconds. */
const tapeTimeSeconds = (value: string | null) => tapeTime(value).replace(/\.\d+$/, "");
const tapeClock = (value: string) => value.slice(11).replace(/Z$/, "");
/** Tape rows read at millisecond precision; the row detail keeps the exact SIP nanoseconds. */
const tapeClockMs = (value: string) => tapeClock(value).replace(/(\.\d{3})\d+$/, "$1");
/** Fixed decimals keep a column aligned: pass one digit count for the prices shown together. */
export const tapePrice = (value: number | null, digits?: number) => value == null ? MISSING_VALUE
  : value.toLocaleString("en-US", { minimumFractionDigits: digits ?? 2, maximumFractionDigits: digits ?? 4 });
const subPenny = (price: number | null) => price != null && Math.abs(price * 100 - Math.round(price * 100)) > 1e-6;
/** Two decimals, or four for a name below $1 (its SIP tick is $0.0001) or once any print in view is sub-penny. */
export const tapePriceDigits = (prices: readonly (number | null)[]) =>
  prices.some((price) => subPenny(price) || (price != null && price > 0 && price < 1)) ? 4 : 2;
export type TapeDigits = { symbol: string; digits: number };
/**
 * The first prices seen for a symbol set its decimals, and they only widen while
 * it stays on screen: a sub-penny print leaving the rolling window must not flip
 * every row and stat back to cents. Null until the symbol has a price.
 */
export function stickyTapePriceDigits(previous: TapeDigits | null, symbol: string, prices: readonly (number | null)[]): TapeDigits | null {
  if (previous?.symbol !== symbol) return prices.some((price) => price != null) ? { symbol, digits: tapePriceDigits(prices) } : null;
  return previous.digits < 4 && prices.some(subPenny) ? { symbol, digits: 4 } : previous;
}
export const tapeQuantity = (value: number) => formatTradeSize(value);
const tradeDate = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
export const tradeKey = (row: TapeTrade) => `${tradeDate.format(new Date(row.timestamp))}:${row.exchange}:${row.id}`;
export const quoteKey = (row: TapeQuote) => JSON.stringify([tapeTimeKey(row.timestamp), row.bidExchange, row.askExchange, row.bid, row.ask, row.bidSize, row.askSize, row.conditions, row.tape]);
export function newestFirst<T extends { timestamp: string }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => tapeTimeKey(b.timestamp).localeCompare(tapeTimeKey(a.timestamp)));
}
/** Two SIP stamps in time order, nanoseconds kept: negative when `a` is earlier. */
export function tapeTimeOrder(a: string, b: string): number {
  const left = tapeTimeKey(a);
  const right = tapeTimeKey(b);
  return left < right ? -1 : left > right ? 1 : 0;
}
/** A SIP stamp to the millisecond, the clock a pinned moment is on; `tapeAfterMoment` and `tapeTimeOrder` keep the nanoseconds. */
export const tapeMoment = (timestamp: string) => Date.parse(`${tapeTimeKey(timestamp).slice(0, 23)}Z`);
let momentKey: { at: number; key: string } | null = null;
/**
 * Whether a SIP stamp is after a moment in milliseconds, nanoseconds kept: the
 * one comparison both picking the row at a pinned moment and muting the rows
 * after it use, so a print at 14:30:00.000000002 is after a moment of
 * 14:30:00.000 for both.
 */
export function tapeAfterMoment(timestamp: string, at: number): boolean {
  if (momentKey?.at !== at) momentKey = { at, key: tapeTimeKey(new Date(at).toISOString()) };
  return tapeTimeKey(timestamp) > momentKey.key;
}
export function tapeStatistics(data: Pick<TapeSnapshot, "trades">) {
  const trades = newestFirst(data.trades);
  const prices = trades.map((row) => row.price);
  const sizes = trades.map((row) => row.size);
  const volume = sizes.reduce((sum, size) => sum + size, 0);
  const latest = trades[0] ?? null;
  return {
    latest, count: trades.length, volume,
    vwap: volume > 0 ? trades.reduce((sum, row) => sum + row.price * (row.size / volume), 0) : null,
    high: prices.length ? Math.max(...prices) : null,
    low: prices.length ? Math.min(...prices) : null,
    pricePercentile: prices.length < 20 ? null : sampleStatistics(prices, latest?.price ?? null).percentile,
    sizePercentile: sizes.length < 20 ? null : sampleStatistics(sizes, latest?.size ?? null).percentile,
    from: trades.at(-1)?.timestamp ?? null,
    asOf: latest?.timestamp ?? null,
  };
}
export function quoteSpread(row: TapeQuote) {
  if (row.bid == null || row.ask == null) return { spread: null, bps: null, state: "one-sided" as const };
  const spread = row.ask - row.bid, midpoint = (row.ask + row.bid) / 2;
  return { spread, bps: midpoint > 0 ? spread / midpoint * 10_000 : null,
    state: spread < 0 ? "crossed" as const : spread === 0 ? "locked" as const : "normal" as const };
}

const NEW_YORK_CLOCK = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});
const NEW_YORK_DAY = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" });
const toMs = (value: string) => new Date(value.replace(/(\.\d{3})\d+/, "$1"));
/** Tape rows on New York time, the market's own clock, to the millisecond. */
export function tapeClockNewYork(value: string): string {
  const date = toMs(value);
  if (Number.isNaN(date.getTime())) return tapeClockMs(value);
  return `${NEW_YORK_CLOCK.format(date)}.${/\.(\d{3})/.exec(value)?.[1] ?? "000"}`;
}
/** A footer stamp on New York time: "28 Sep 19:59:54 ET". */
export function tapeStampNewYork(value: string | null, language: "en" | "zh-CN" = "en"): string {
  if (!value) return MISSING_VALUE;
  const date = toMs(value);
  if (Number.isNaN(date.getTime())) return tapeTimeSeconds(value);
  const day = language === "zh-CN"
    ? formatShortDate(date, { timeZone: "America/New_York", year: false, language })
    : dayFirstParts(NEW_YORK_DAY, date);
  return `${day} ${NEW_YORK_CLOCK.format(date)} ET`;
}

// SIP participant codes. D is FINRA's facility, where off-exchange trades
// (wholesalers, dark pools) print.
const VENUES: Record<string, string> = {
  A: "NYSE Amer", B: "Nasdaq BX", C: "NSX", D: "Off-exch", E: "Mkt ind", H: "MIAX", I: "ISE", J: "EDGA", K: "EDGX",
  L: "LTSE", M: "NYSE Chi", N: "NYSE", P: "Arca", Q: "Nasdaq", S: "Nasdaq", T: "Nasdaq", U: "MEMX", V: "IEX",
  W: "Cboe", X: "PSX", Y: "BYX", Z: "BZX",
};
export const tapeVenue = (code: string) => VENUES[code.trim().toUpperCase()] ?? code;

// SIP sale conditions worth a word. "@" is a regular sale and says nothing.
const CONDITIONS: Record<string, string> = {
  F: "ISO", I: "odd lot", T: "ext hours", U: "ext hours late", Z: "late", L: "sold last", O: "open", Q: "official open",
  "5": "reopen", "6": "close", M: "official close", "9": "corrected close", "4": "derived", W: "avg price", X: "cross",
  "7": "QCT", V: "contingent", P: "prior ref", B: "bunched", C: "cash", N: "next day", R: "seller", H: "price var",
  K: "rule 155", "1": "stopped",
};
/** A trade's conditions in words, regular sales left out. Unknown codes stay as codes. */
export function tapeConditionWords(codes: readonly string[], show?: (word: string) => string): string {
  return codes.filter((code) => code.trim() && code !== "@").map((code) => {
    if (!Object.hasOwn(CONDITIONS, code)) return code;
    const word = CONDITIONS[code]!;
    return show ? show(word) : word;
  }).join(" · ");
}

/** Tick direction of each trade against the one before it; an unchanged price keeps the last direction. */
export function tapeTicks(trades: readonly TapeTrade[]): Map<TapeTrade, "up" | "down" | null> {
  const ticks = new Map<TapeTrade, "up" | "down" | null>();
  let last: number | null = null;
  let tick: "up" | "down" | null = null;
  for (const trade of [...trades].sort((a, b) => tapeTimeKey(a.timestamp).localeCompare(tapeTimeKey(b.timestamp)))) {
    if (last != null && trade.price > last) tick = "up";
    else if (last != null && trade.price < last) tick = "down";
    ticks.set(trade, tick);
    last = trade.price;
  }
  return ticks;
}
