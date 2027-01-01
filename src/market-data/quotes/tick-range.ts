import type { Quote } from "../../types/financials";
import { activeUsExtendedHoursSession, isUsRegularPrintDuringPost } from "../market/freshness";
import { getActiveQuoteDisplay, type ActiveQuoteDisplay } from "../market/status";
import { hasValidQuoteObservationTime, isQuoteStaleForCurrentSession } from "./freshness";
import { behindBook, isUnpricedWithdrawal, midpointCutoff, recordBook, type MidpointBooks, type MidpointCutoff } from "./overnight-order";

/** A data frame applies only the newest tick of each key, and a key off screen waits a second between applies. */

/** One tick at an edge of the range: its active-session price and move, and when it printed. */
export interface StreamTickReading extends ActiveQuoteDisplay {
  lastUpdated?: number;
  regular?: true;
  /** The book that priced an overnight midpoint, independent of the last trade. */
  midpointTime?: number;
}

/** An extended session a tick that names none of its own can be a print of. */
type TickSession = "PRE" | "POST";
const TICK_SESSIONS: readonly TickSession[] = ["PRE", "POST"];

export interface StreamTickRange {
  /** Only ticks of one listing and unit may be replayed under the newest quote. */
  listing?: string;
  /** The last print for this identity. Other identities must be checked under their own metadata. */
  quote?: Quote;
  others?: StreamTickRange[];
  low: StreamTickReading;
  high: StreamTickReading;
  /** A tick after the first one at the low priced above it. */
  roseFromLow: boolean;
  /** A tick after the first one at the high priced below it. */
  fellFromHigh: boolean;
  /** The last tick's price, which the applied quote shows. */
  last: number;
  /**
   * The same ticks as a pre-market or after-hours quote shows them, once one named no session but
   * carried that session's print (an after-hours tick with its print and the regular close): the quote they are applied onto says which session they were in (`streamTicksAsShown`).
   */
  sessions?: Partial<Record<TickSession, StreamTickRange>>;
  regular?: StreamTickRange & { latest: StreamTickReading };
  /** Readings that can need filtering after a hop, by alert arming or
   * by a midpoint withdrawal already queued at the receiver. */
  prints?: StreamTickReading[];
}

export function isRegularSessionPrint(quote: Pick<Quote, "marketState" | "overnightPrice">): boolean {
  return quote.marketState === "REGULAR" && quote.overnightPrice == null;
}

/** A stream price older than 90 seconds yields to polling. */
export function hasFreshStreamReceipt(receivedAt: number | undefined, now: number): boolean {
  return typeof receivedAt === "number" && Number.isFinite(receivedAt) && now - receivedAt <= 90_000;
}

/** An unstamped stream input gets a local receipt. A supplied receipt must still be valid. */
export function hasExpiredStreamReceipt(quote: Quote, now = Date.now()): boolean {
  return quote.receivedAt != null && !hasFreshStreamReceipt(quote.receivedAt, now);
}

/** Earlier prints in a frame are judged in their own session. A regular
 * print from today can still be replayed after the US closing bell, even
 * though only the post-market price can be used as the live quote. */
export function streamTickFreshness(quote: Quote, now: number): "current" | "replay" | null {
  if (quote.stale === true) return null;
  if (!isQuoteStaleForCurrentSession(quote, now)) return "current";
  const venue = quote.listingExchangeName || quote.exchangeName;
  return isRegularSessionPrint(quote) && hasValidQuoteObservationTime(quote, now)
    && isUsRegularPrintDuringPost(quote.lastUpdated, venue, now) ? "replay" : null;
}

function reading(display: ActiveQuoteDisplay | null, quote: Quote): StreamTickReading | null {
  if (!display || !Number.isFinite(display.price)) return null;
  return { ...display, lastUpdated: quote.lastUpdated };
}

function tickReading(quote: Quote): StreamTickReading | null {
  if (quote.stale === true) return null;
  return reading(getActiveQuoteDisplay(quote), quote);
}

/** A tick that names no session, read as a quote in `session` shows it, when it carries that session's print. */
function sessionReading(quote: Quote, session: TickSession): StreamTickReading | null {
  if (quote.marketState != null || quote.stale === true) return null;
  const print = session === "PRE" ? quote.preMarketPrice : quote.postMarketPrice;
  if (print == null || !Number.isFinite(print) || (session === "PRE" && print <= 0)) return null;
  const display = getActiveQuoteDisplay({ ...quote, marketState: session });
  if (!display) return null;
  const close = quote.previousClose;
  const fromClose = close != null && Number.isFinite(close) && close > 0;
  return reading({
    price: display.price,
    change: display.change ?? (fromClose ? display.price - close : undefined),
    changePercent: display.changePercent ?? (fromClose ? ((display.price - close) / close) * 100 : undefined),
  }, quote);
}

function startRange(tick: StreamTickReading): StreamTickRange {
  return { low: tick, high: tick, roseFromLow: false, fellFromHigh: false, last: tick.price };
}

/** The range alone, without its sessions' views. */
function flatRange({ low, high, roseFromLow, fellFromHigh, last }: StreamTickRange): StreamTickRange {
  return { low, high, roseFromLow, fellFromHigh, last };
}

function foldReading(range: StreamTickRange, tick: StreamTickReading): void {
  const { price } = tick;
  if (price < range.low.price) {
    range.low = tick;
    range.roseFromLow = false;
  } else if (price > range.low.price) range.roseFromLow = true;
  if (price > range.high.price) {
    range.high = tick;
    range.fellFromHigh = false;
  } else if (price < range.high.price) range.fellFromHigh = true;
  range.last = price;
}

function foldRegular(range: StreamTickRange, tick: StreamTickReading): void {
  if (range.regular) {
    foldReading(range.regular, tick);
    range.regular.latest = tick;
  } else range.regular = { ...startRange(tick), latest: tick };
}

/** Exclude earlier regular prints before selecting the high and low.
 * Rebuild in arrival order so touches count only within this arming. */
export function replayTicksSince(range: StreamTickRange, armedAt: number): StreamTickRange | undefined {
  return filterTicks(range, tick => tick.regular === true && (tick.lastUpdated == null || tick.lastUpdated < armedAt));
}

/** Filter only this arrival. A midpoint may repeat a live book but must
 * be strictly newer than a withdrawal to start pricing again. */
export function ticksSinceBook(range: StreamTickRange, cutoff: MidpointCutoff): StreamTickRange | undefined {
  return filterTicks(range, tick => tick.midpointTime != null
    && (tick.midpointTime < cutoff.bookTime || (cutoff.withdrawn && tick.midpointTime === cutoff.bookTime)));
}

function filterTicks(range: StreamTickRange, exclude: (tick: StreamTickReading) => boolean): StreamTickRange | undefined {
  if (!range.prints?.some(exclude)) return range;
  const prints = range.prints.filter(tick => !exclude(tick));
  let filtered: StreamTickRange | undefined;
  for (const tick of prints) {
    if (filtered) foldReading(filtered, tick);
    else filtered = startRange(tick);
    if (tick.regular) foldRegular(filtered, tick);
  }
  return filtered && { ...filtered, prints, listing: range.listing, quote: range.quote, others: range.others };
}

function foldSessionReading(range: StreamTickRange, session: TickSession, sessionTick: StreamTickReading | null, tick: StreamTickReading): void {
  // A session's view starts as the ticks before read: none of them carried its print.
  if (sessionTick && !range.sessions?.[session]) (range.sessions ??= {})[session] = flatRange(range);
  const view = range.sessions?.[session];
  if (view) foldReading(view, sessionTick ?? tick);
}

function tickListing(quote: Quote): string {
  const listing = [quote.symbol, quote.listingExchangeName, quote.exchangeName, quote.tradingExchangeName,
    quote.routingExchangeName, quote.currency];
  // An overnight book can only withdraw prices from its own source.
  if (quote.overnightPriceKind) listing.push(quote.providerId, quote.dataSource);
  return listing.join("\0");
}

// Resolution can replace exchangeName with the listing venue. A tick follower
// needs the original evidence even on a single print with no range to replay.
const originalPrints = new WeakMap<Quote, Quote>();

export function rememberTickListing(stored: Quote, print: Quote): void {
  const original = originalPrints.get(print) ?? print;
  if (tickListing(stored) !== tickListing(original)) originalPrints.set(stored, original);
}

export function originalTickListing(quote: Quote): Quote {
  const print = originalPrints.get(quote);
  return print ? {
    ...quote, symbol: print.symbol, currency: print.currency, exchangeName: print.exchangeName,
    listingExchangeName: print.listingExchangeName, tradingExchangeName: print.tradingExchangeName,
    routingExchangeName: print.routingExchangeName,
  } : quote;
}

export function sameTickListing(current: Quote | null | undefined, next: Quote): boolean {
  return !!current && tickListing(originalPrints.get(current) ?? current) === tickListing(originalPrints.get(next) ?? next);
}

/** Fold an eligible print in arrival order, mutating the caller's range.
 * On rejection the range and its last accepted quote stay together. */
export function foldStreamTick(range: StreamTickRange | null, quote: Quote): StreamTickRange | null {
  const tick = tickReading(quote);
  if (!tick) return range;
  const pre = sessionReading(quote, "PRE");
  const post = sessionReading(quote, "POST");
  // Filter before the extrema are folded. A stale high or low would
  // otherwise erase a smaller crossing in both desktop and local batches.
  const now = Date.now();
  // A provider receipt, when present, must still be fresh before the
  // coordinator stamps the whole frame with its local receipt.
  if (hasExpiredStreamReceipt(quote, now)) return range;
  const session = (pre || post) && activeUsExtendedHoursSession(now, quote.listingExchangeName || quote.exchangeName);
  if (!streamTickFreshness(session ? { ...quote, marketState: session } : quote, now)) return range;
  const listing = tickListing(quote);
  if (isRegularSessionPrint(quote)) tick.regular = true;
  if (quote.overnightPriceKind === "mark") tick.midpointTime = quote.bidAskTime ?? quote.lastUpdated;
  const print = tick.regular || quote.marketState === "POST" || quote.overnightPriceKind ? tick : post;
  if (!range || range.listing !== listing) {
    const started = startRange(tick);
    started.listing = listing;
    started.quote = quote;
    if (print) started.prints = [print];
    if (tick.regular) foldRegular(started, tick);
    if (pre) (started.sessions ??= {}).PRE = startRange(pre);
    if (post) (started.sessions ??= {}).POST = startRange(post);
    return mergeStreamTickRanges(range ?? undefined, started);
  }
  range.quote = quote;
  if (print) (range.prints ??= []).push(print);
  if (tick.regular) foldRegular(range, tick);
  if (pre || post || range.sessions) {
    foldSessionReading(range, "PRE", pre, tick);
    foldSessionReading(range, "POST", post, tick);
  }
  foldReading(range, tick);
  return range;
}

/** The last price and its replay range travel together. Withdrawals have
 * no alert price and drain separately, one per book, after that range. */
export interface PendingTicks<T> {
  latest?: T;
  ticks: StreamTickRange | null;
  books?: MidpointBooks<T>;
}

export function foldPendingTick<T>(
  pending: PendingTicks<T> | undefined, quote: Quote, event: T, follow: boolean, carried?: StreamTickRange,
): PendingTicks<T> | undefined {
  const cutoff = midpointCutoff(pending?.books, quote);
  if (behindBook(quote, cutoff)) return pending;
  if (isUnpricedWithdrawal(quote)) {
    return { latest: pending?.latest, ticks: pending?.ticks ?? null, books: recordBook(pending?.books, quote, event) };
  }
  // Filter only the new arrivals, preserving eligible ticks that came
  // before a withdrawal in the same frame.
  if (carried && cutoff) carried = ticksSinceBook(carried, cutoff);
  const ticks = !follow ? null
    : carried ? mergeStreamTickRanges(pending?.ticks ?? undefined, carried)
    : foldStreamTick(pending?.ticks ?? null, quote);
  if (!carried && ticks && ticks.quote !== quote) return pending;
  let books = pending?.books;
  // The bridge may have folded a recovered midpoint into a range
  // ending in a trade. The trade cannot carry its book time for it.
  if (quote.overnightPriceKind === "trade" && carried?.prints) {
    const time = carried.prints.findLast(tick => tick.midpointTime != null)?.midpointTime;
    if (time != null) books = recordBook(books, { ...quote, overnightPriceKind: "mark", bidAskTime: time });
  }
  if (quote.overnightPriceKind === "mark" && streamTickFreshness(quote, Date.now())) {
    books = recordBook(books, quote);
  }
  return { latest: event, ticks, books };
}

function mergeFlat(earlier: StreamTickRange, later: StreamTickRange): StreamTickRange {
  const lower = later.low.price < earlier.low.price;
  const higher = later.high.price > earlier.high.price;
  return {
    low: lower ? later.low : earlier.low,
    high: higher ? later.high : earlier.high,
    // Every later tick comes after the earlier low: one above it is a rise from it.
    roseFromLow: lower ? later.roseFromLow : earlier.roseFromLow || later.high.price > earlier.low.price,
    fellFromHigh: higher ? later.fellFromHigh : earlier.fellFromHigh || later.low.price < earlier.high.price,
    last: later.last,
  };
}

/** Two ranges as one, `later`'s ticks after `earlier`'s. */
export function mergeStreamTickRanges(earlier: StreamTickRange | undefined, later: StreamTickRange): StreamTickRange {
  if (!earlier) return later;
  if (!earlier.others && !later.others && earlier.listing === later.listing) return mergeListing(earlier, later);
  // Keep one range per distinct identity, in order of last appearance. An
  // intervening bad print must neither replace nor widen a good range.
  const groups = new Map<string | undefined, StreamTickRange>();
  for (const range of [...(earlier.others ?? []), earlier, ...(later.others ?? []), later]) {
    const previous = groups.get(range.listing);
    const { others: _others, ...single } = range;
    groups.delete(range.listing);
    groups.set(range.listing, previous ? mergeListing(previous, single) : single);
  }
  const current = groups.get(later.listing)!;
  groups.delete(later.listing);
  current.others = [...groups.values()];
  return current;
}

function mergeListing(earlier: StreamTickRange, later: StreamTickRange): StreamTickRange {
  const merged = mergeFlat(earlier, later);
  merged.listing = later.listing;
  merged.quote = later.quote;
  if (earlier.prints || later.prints) merged.prints = [...(earlier.prints ?? []), ...(later.prints ?? [])];
  if (earlier.regular || later.regular) {
    merged.regular = earlier.regular && later.regular
      ? { ...mergeFlat(earlier.regular, later.regular), latest: later.regular.latest } : earlier.regular ?? later.regular;
  }
  for (const session of TICK_SESSIONS) {
    const before = earlier.sessions?.[session];
    const after = later.sessions?.[session];
    // A range with no view of the session reads every tick of it as it reads it.
    if (before || after) (merged.sessions ??= {})[session] = mergeFlat(before ?? earlier, after ?? later);
  }
  return merged;
}

/** Whether any tick priced other than the last: the applied quote alone says everything the others did. */
function spansOtherPrices(range: StreamTickRange): boolean {
  return range.low.price < range.last || range.high.price > range.last;
}

/** Whether the range, in any session it can be read in, says something the newest tick alone does not. */
export function carriesOtherPrices(range: StreamTickRange): boolean {
  if (range.quote?.overnightPriceKind === "trade" && range.prints?.some(tick => tick.midpointTime != null)) return true;
  if (range.regular && range.quote && !isRegularSessionPrint(range.quote)) return true;
  // An equal price that printed later can be the only one after arming.
  const lastTime = range.regular?.latest.lastUpdated;
  if (lastTime != null && range.prints?.some(tick => tick.regular && (tick.lastUpdated ?? 0) > lastTime)) return true;
  return !!range.others?.length || spansOtherPrices(range) || TICK_SESSIONS.some((session) => {
    const view = range.sessions?.[session];
    return view != null && spansOtherPrices(view);
  });
}

/**
 * The range as `applied`, the quote its last tick left, shows its price: in that quote's session when
 * ticks named none (`sessions`).
 */
export function streamTicksAsShown(
  range: StreamTickRange,
  applied: Quote,
  options: { includeSingle?: boolean } = {},
): StreamTickRange | null {
  // The coordinator may enrich exchangeName with the listing's name. Keep
  // the original venue and routing evidence with the prices it supplied.
  const print = range.quote ?? applied;
  if (applied.stale === true || range.listing !== tickListing(print)) return null;
  const shown = getActiveQuoteDisplay(applied)?.price;
  const state = applied.marketState;
  const session = state === "PRE" || state === "PREPRE" ? range.sessions?.PRE
    : state === "POST" || state === "POSTPOST" ? range.sessions?.POST : undefined;
  for (const view of [session, range]) {
    if (!view || view.last !== shown) continue;
    return (options.includeSingle || range.others?.length || spansOtherPrices(view) || (range.regular && !isRegularSessionPrint(applied)))
      ? { ...flatRange(view), prints: range.prints, listing: range.listing, quote: print, others: range.others, ...(range.regular ? { regular: range.regular } : {}) } : null;
  }
  return null;
}

function finiteOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readReading(value: unknown): StreamTickReading | null {
  if (!value || typeof value !== "object") return null;
  const tick = value as Record<string, unknown>;
  const price = finiteOrUndefined(tick.price);
  if (price === undefined) return null;
  return {
    price, change: finiteOrUndefined(tick.change), changePercent: finiteOrUndefined(tick.changePercent),
    lastUpdated: finiteOrUndefined(tick.lastUpdated), ...(tick.regular === true ? { regular: true } : {}),
    midpointTime: finiteOrUndefined(tick.midpointTime),
  };
}

function readFlatRange(value: unknown): StreamTickRange | undefined {
  if (!value || typeof value !== "object") return undefined;
  const range = value as Record<string, unknown>;
  const low = readReading(range.low);
  const high = readReading(range.high);
  const last = finiteOrUndefined(range.last);
  if (!low || !high || last === undefined || typeof range.roseFromLow !== "boolean" || typeof range.fellFromHigh !== "boolean") return undefined;
  if (low.price > last || high.price < last) return undefined;
  return { low, high, roseFromLow: range.roseFromLow, fellFromHigh: range.fellFromHigh, last };
}

/**
 * A range as it crossed from another process in JSON (a desktop window's quote batch), where an
 * unavailable move arrives as null.
 */
function readListingRange(value: unknown): StreamTickRange | undefined {
  const range = readFlatRange(value);
  if (!range) return undefined;
  const listing = (value as { listing?: unknown }).listing;
  if (typeof listing === "string") range.listing = listing;
  const rawRegular = (value as { regular?: { latest?: unknown } }).regular;
  const regular = readFlatRange(rawRegular);
  const latest = readReading(rawRegular?.latest);
  if (regular && latest?.price === regular.last) range.regular = { ...regular, latest };
  const prints = (value as { prints?: unknown }).prints;
  if (Array.isArray(prints)) range.prints = prints.map(readReading).filter(tick => tick !== null);
  const sessions = (value as { sessions?: unknown }).sessions;
  for (const session of TICK_SESSIONS) {
    const view = sessions && typeof sessions === "object" ? readFlatRange((sessions as Record<string, unknown>)[session]) : undefined;
    if (view) (range.sessions ??= {})[session] = view;
  }
  return range;
}

export function readStreamTickRange(value: unknown, quote?: Quote): StreamTickRange | undefined {
  const range = readListingRange(value);
  if (!range) return undefined;
  range.quote = quote;
  const others = (value as { others?: unknown }).others;
  if (Array.isArray(others)) {
    for (const item of others) {
      const part = readListingRange(item);
      const print = item?.quote as Quote | undefined;
      if (!part || typeof print?.symbol !== "string" || part.listing !== tickListing(print)
        || tickReading(print)?.price !== part.last) continue;
      (range.others ??= []).push({ ...part, quote: print });
    }
  }
  return range;
}
