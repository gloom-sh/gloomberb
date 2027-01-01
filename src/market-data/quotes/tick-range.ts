import type { MarketState, Quote } from "../../types/financials";
import { isRecord } from "../../utils/guards";
import { savedCopyAt } from "../../data/saved-copies";
import { activeUsExtendedHoursSession, isUsRegularPrintDuringPost } from "../market/freshness";
import { getActiveQuoteDisplay, withActiveQuoteDisplay, type ActiveQuoteDisplay } from "../market/status";
import { hasValidQuoteObservationTime, isQuoteStaleForCurrentSession } from "./freshness";
import { originalTickListing, priceBookTime, tickListing } from "./tick-listing";
import { behindBook, hasInvalidMidpointTime, isUnpricedWithdrawal, midpointCutoff, recordBook, type MidpointBooks, type MidpointCutoff } from "./overnight-order";

export { originalTickListing, rememberTickListing, sameTickListing } from "./tick-listing";

const MARKET_STATES = new Set<string>(["PRE", "REGULAR", "POST", "PREPRE", "POSTPOST", "CLOSED"] satisfies MarketState[]);
const SESSION_NUMBERS = [
  "preMarketPrice", "preMarketChange", "preMarketChangePercent",
  "postMarketPrice", "postMarketChange", "postMarketChangePercent",
  "overnightPrice", "overnightChange", "overnightChangePercent",
  "mark", "bidAskTime", "lastTradeTime", "lastTradePrice",
] as const;

function sessionDate(value: unknown): string | undefined {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined;
}

// A missing close must stay missing even when the final print can price a move.
function tickReferences(source: Partial<Quote>) {
  return {
    previousClose: finiteOrUndefined(source.previousClose),
    previousCloseDate: sessionDate(source.previousCloseDate),
    previousCloseUndated: typeof source.previousCloseUndated === "boolean" ? source.previousCloseUndated : undefined,
    regularClose: finiteOrUndefined(source.regularClose),
    regularCloseSessionDate: sessionDate(source.regularCloseSessionDate),
    regularChange: finiteOrUndefined(source.regularChange),
    regularChangePercent: finiteOrUndefined(source.regularChangePercent),
    changeSessionDate: sessionDate(source.changeSessionDate),
    changeBasis: source.changeBasis === "24h" || source.changeBasis === "none" ? source.changeBasis : undefined,
  };
}

type TickPrices = Pick<Quote, typeof SESSION_NUMBERS[number] | "marketState" | "sessionConfidence"
  | "extendedSessionPrint" | "overnightPriceKind"> & Partial<ActiveQuoteDisplay> & ReturnType<typeof tickReferences>;

/** Copy only price and session fields, including absent slots so a later
 * print cannot supply them. JSON omits those slots, so restore them on read. */
function tickPrices(source: Partial<Quote>): TickPrices {
  const { marketState, sessionConfidence, extendedSessionPrint, overnightPriceKind } = source;
  const prices: TickPrices = {
    ...tickReferences(source),
    marketState: marketState && MARKET_STATES.has(marketState) ? marketState : undefined,
    sessionConfidence: sessionConfidence === "explicit" || sessionConfidence === "derived" || sessionConfidence === "unknown"
      ? sessionConfidence : undefined,
    extendedSessionPrint: typeof extendedSessionPrint === "boolean" ? extendedSessionPrint : undefined,
    overnightPriceKind: overnightPriceKind === "mark" || overnightPriceKind === "trade" ? overnightPriceKind : undefined,
  };
  for (const key of SESSION_NUMBERS) prices[key] = finiteOrUndefined(source[key]);
  // An extended trade can be carried alongside a different regular price.
  if (prices.preMarketPrice != null || prices.postMarketPrice != null) {
    prices.price = finiteOrUndefined(source.price);
    prices.change = finiteOrUndefined(source.change);
    prices.changePercent = finiteOrUndefined(source.changePercent);
  }
  return prices;
}

/** One tick at an edge of the range: its active-session price and move, and when it printed. */
export interface StreamTickReading extends ActiveQuoteDisplay {
  lastUpdated?: number;
  regular?: true;
  /** An untagged tick has a session object with no marketState. Older ranges omit the object. */
  session?: TickPrices;
  /** The book that priced an overnight midpoint, independent of the last trade. */
  midpointTime?: number;
}

/** A midpoint is observed when its source book is stamped. */
function tickObservationTime(tick: StreamTickReading): number | undefined {
  return tick.midpointTime ?? tick.lastUpdated;
}

/** Restore an earlier price under its listing before resolving or judging it. */
export function quoteAtStreamTick(quote: Quote, tick: StreamTickReading, since = 0): Quote | null {
  // A folded tick cannot borrow the final print's timestamp.
  const lastUpdated = tickObservationTime(tick);
  if (lastUpdated == null || lastUpdated < since) return null;
  // Legacy ranges only identify regular prints and carry no close references.
  const session = { ...quote, ...(tick.session ?? tickReferences({})) };
  if (!tick.session && tick.regular && session.marketState === "POST") session.marketState = "REGULAR";
  const print = { ...withActiveQuoteDisplay(session, tick), lastUpdated };
  if (tick.session && print.provenance?.priceBookTime !== undefined) {
    print.provenance = { ...print.provenance, priceBookTime: tick.session.bidAskTime ?? null };
  }
  if (tick.midpointTime != null) {
    print.overnightPriceKind = "mark";
    print.overnightPrice = tick.price;
    print.mark = tick.price;
    print.bidAskTime = tick.midpointTime;
    print.provenance = { ...print.provenance, priceBookTime: tick.midpointTime };
  } else if (print.overnightPriceKind === "mark") {
    // A trade folded into a frame ending in a midpoint keeps its execution clock.
    print.overnightPriceKind = "trade";
    print.overnightPrice = tick.price;
  }
  return print;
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
export function hasExpiredStreamReceipt(quote: Pick<Quote, "receivedAt">, now = Date.now()): boolean {
  return quote.receivedAt != null && !hasFreshStreamReceipt(quote.receivedAt, now);
}

/** Earlier prints in a frame are judged in their own session. A regular
 * print from today can still be replayed after the US closing bell, even
 * though only the post-market price can be used as the live quote. */
export function streamTickFreshness(quote: Quote, now: number): "current" | "replay" | null {
  if (quote.stale === true || savedCopyAt(quote) != null || hasInvalidMidpointTime(quote, now) || isUnpricedWithdrawal(quote, now)) return null;
  if (!isQuoteStaleForCurrentSession(quote, now)) return "current";
  const venue = quote.listingExchangeName || quote.exchangeName;
  return isRegularSessionPrint(quote) && hasValidQuoteObservationTime(quote, now)
    && isUsRegularPrintDuringPost(quote.lastUpdated, venue, now) ? "replay" : null;
}

function reading(display: ActiveQuoteDisplay | null, quote: Quote): StreamTickReading | null {
  if (!display || !Number.isFinite(display.price)) return null;
  const session = tickPrices(quote);
  session.bidAskTime = priceBookTime(quote);
  return { ...display, lastUpdated: quote.lastUpdated, session };
}

function tickReading(quote: Quote): StreamTickReading | null {
  if (quote.stale === true || savedCopyAt(quote) != null) return null;
  return reading(getActiveQuoteDisplay(quote), quote);
}

/** A tick that names no session, read as a quote in `session` shows it, when it carries that session's print. */
function sessionReading(quote: Quote, session: TickSession): StreamTickReading | null {
  if (quote.marketState != null || quote.stale === true) return null;
  const print = session === "PRE" ? quote.preMarketPrice : quote.postMarketPrice;
  if (print == null || !Number.isFinite(print) || (session === "PRE" && print <= 0)) return null;
  const projected = { ...quote, marketState: session };
  const display = getActiveQuoteDisplay(projected);
  if (!display) return null;
  const close = quote.previousClose;
  const fromClose = close != null && Number.isFinite(close) && close > 0;
  return reading({
    price: display.price,
    change: display.change ?? (fromClose ? display.price - close : undefined),
    changePercent: display.changePercent ?? (fromClose ? ((display.price - close) / close) * 100 : undefined),
  }, projected);
}

function startRange(tick: StreamTickReading): StreamTickRange {
  return { low: tick, high: tick, roseFromLow: false, fellFromHigh: false, last: tick.price };
}

/** The range alone, without its sessions' views. */
function flatRange({ low, high, roseFromLow, fellFromHigh, last }: StreamTickRange): StreamTickRange {
  return { low, high, roseFromLow, fellFromHigh, last };
}

// Edges restored from one legacy envelope are observations, not an arrival
// log. Keep their shared origin across merges without changing the wire.
const legacyBatches = new WeakMap<StreamTickReading, {
  batch: { terminal?: number; regularTerminal?: number };
  regularLast: boolean;
}>();

function followsTouch(tick: StreamTickReading, touch: StreamTickReading): boolean {
  const edge = legacyBatches.get(tick);
  if (!edge || edge.batch !== legacyBatches.get(touch)?.batch) return true;
  const { batch, regularLast } = edge;
  // A price the batch never left follows every different price. The
  // regular session also has its own known last print.
  return tick.price === batch.terminal || !!(tick.regular && touch.regular
    && (regularLast || tick.price === batch.regularTerminal));
}

function foldReading(range: StreamTickRange, tick: StreamTickReading): void {
  const { price } = tick;
  if (price < range.low.price) {
    range.low = tick;
    range.roseFromLow = false;
  } else if (price > range.low.price && followsTouch(tick, range.low)) range.roseFromLow = true;
  if (price > range.high.price) {
    range.high = tick;
    range.fellFromHigh = false;
  } else if (price < range.high.price && followsTouch(tick, range.high)) range.fellFromHigh = true;
  range.last = price;
}

function foldRegular(range: StreamTickRange, tick: StreamTickReading): void {
  if (range.regular) {
    foldReading(range.regular, tick);
    range.regular.latest = tick;
  } else range.regular = { ...startRange(tick), latest: tick };
}

/** Rebuild in arrival order so old extrema and touches cannot hide eligible prices. */
export function replayTicksSince(range: StreamTickRange, since: number): StreamTickRange | undefined {
  const eligible = filterTicks(range, tick => {
    const time = tickObservationTime(tick);
    return time == null || time < since;
  });
  // The wire carries regular prints once, in the full list. Project them
  // after filtering so regular-only replay also sees moves between the edges.
  if (!eligible?.regular || !eligible.prints || eligible.regular.prints) return eligible;
  const prints = eligible.prints.filter(tick => tick.regular);
  return { ...eligible, regular: { ...eligible.regular, prints } };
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
  if (sessionTick && !range.sessions?.[session]) {
    (range.sessions ??= {})[session] = { ...flatRange(range), prints: range.prints?.slice() };
  }
  const view = range.sessions?.[session];
  if (view) {
    const print = sessionTick ?? tick;
    (view.prints ??= []).push(print);
    foldReading(view, print);
  }
}

/** Fold an eligible print in arrival order, mutating the caller's range.
 * On rejection the range and its last accepted quote stay together. */
export function foldStreamTick(
  range: StreamTickRange | null, quote: Quote, original?: StreamTickReading,
): StreamTickRange | null {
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
  if (quote.overnightPriceKind === "mark") tick.midpointTime = priceBookTime(quote);
  // Re-resolving the surviving prices of a retained frame creates new
  // readings. Every projection still has the original edge's ordering limits.
  const edge = original && legacyBatches.get(original);
  if (edge) {
    legacyBatches.set(tick, edge);
    if (pre) legacyBatches.set(pre, edge);
    if (post) legacyBatches.set(post, edge);
  }
  if (!range || range.listing !== listing) {
    const started = startRange(tick);
    started.listing = listing;
    started.quote = quote;
    started.prints = [tick];
    if (tick.regular) foldRegular(started, tick);
    if (pre) (started.sessions ??= {}).PRE = { ...startRange(pre), prints: [pre] };
    if (post) (started.sessions ??= {}).POST = { ...startRange(post), prints: [post] };
    return mergeStreamTickRanges(range ?? undefined, started);
  }
  range.quote = quote;
  if (tick.regular) foldRegular(range, tick);
  if (pre || post || range.sessions) {
    foldSessionReading(range, "PRE", pre, tick);
    foldSessionReading(range, "POST", post, tick);
  }
  (range.prints ??= []).push(tick);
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
  // A saved copy supplies neither a new book nor a live event, even without range followers.
  if (savedCopyAt(quote) != null) return pending;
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
    if (time != null) books = recordBook(books, {
      ...originalTickListing(quote), overnightPriceKind: "mark", bidAskTime: time, provenance: undefined,
    });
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
    ...(earlier.prints || later.prints ? { prints: [...(earlier.prints ?? []), ...(later.prints ?? [])] } : {}),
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

/** Whether the range, in any session it can be read in, says something the newest tick alone does not. */
export function carriesOtherPrices(range: StreamTickRange): boolean {
  if (range.quote?.overnightPriceKind === "trade" && range.prints?.some(tick => tick.midpointTime != null)) return true;
  if (range.regular && range.quote && !isRegularSessionPrint(range.quote)) return true;
  return !!range.others?.length || hasOtherReadings(range) || TICK_SESSIONS.some((session) => {
    const view = range.sessions?.[session];
    return view != null && hasOtherReadings(view);
  });
}

// Equal prices can have different moves, reference sessions or arming eligibility.
function hasOtherReadings(range: StreamTickRange): boolean {
  if (range.low.price < range.last || range.high.price > range.last) return true;
  const { prints } = range;
  if (!prints?.length) return true; // Legacy ranges lack the final reading to compare against.
  if (prints.length === 1) return false;
  const last = prints[prints.length - 1]!;
  const lastTime = tickObservationTime(last);
  const reference = last.session;
  return prints.some(tick => {
    const session = tick.session;
    return (lastTime != null && (tickObservationTime(tick) ?? 0) > lastTime)
      || !Object.is(tick.change, last.change) || !Object.is(tick.changePercent, last.changePercent)
      || session?.previousClose !== reference?.previousClose
      || session?.previousCloseDate !== reference?.previousCloseDate
      || session?.previousCloseUndated !== reference?.previousCloseUndated
      || session?.changeSessionDate !== reference?.changeSessionDate
      || session?.changeBasis !== reference?.changeBasis
      || session?.marketState !== reference?.marketState
      || session?.overnightPriceKind !== reference?.overnightPriceKind
      || (session?.preMarketPrice != null) !== (reference?.preMarketPrice != null)
      || (session?.postMarketPrice != null) !== (reference?.postMarketPrice != null);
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
  if (applied.stale === true || savedCopyAt(applied) != null || savedCopyAt(print) != null) return null;
  if (range.listing !== tickListing(applied) || (print !== applied && range.listing !== tickListing(print))) return null;
  const shown = getActiveQuoteDisplay(applied)?.price;
  const state = applied.marketState;
  const session = state === "PRE" || state === "PREPRE" ? range.sessions?.PRE
    : state === "POST" || state === "POSTPOST" ? range.sessions?.POST : undefined;
  for (const view of [session, range]) {
    if (!view || view.last !== shown) continue;
    return (options.includeSingle || range.others?.length || hasOtherReadings(view) || (range.regular && !isRegularSessionPrint(applied)))
      ? { ...flatRange(view), prints: view.prints, listing: range.listing, quote: print, others: range.others, ...(range.regular ? { regular: range.regular } : {}) } : null;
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
    session: tick.session && typeof tick.session === "object" ? tickPrices(tick.session as Partial<Quote>) : undefined,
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
  const result: StreamTickRange = { low, high, roseFromLow: range.roseFromLow, fellFromHigh: range.fellFromHigh, last };
  if (Array.isArray(range.prints)) result.prints = range.prints.map(readReading).filter(tick => tick !== null);
  return result;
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
  const sessions = (value as { sessions?: unknown }).sessions;
  for (const session of TICK_SESSIONS) {
    const view = sessions && typeof sessions === "object" ? readFlatRange((sessions as Record<string, unknown>)[session]) : undefined;
    if (view) (range.sessions ??= {})[session] = view;
  }
  return range;
}

// Only the original single-listing envelope can inherit its accompanying
// quote's identity. Check the wire before the decoder drops unknown fields.
function legacyTickRange(value: unknown): boolean {
  const reading = (item: unknown) => isRecord(item)
    && Object.keys(item).every(key => ["price", "change", "changePercent", "lastUpdated"].includes(key));
  const flat = (item: unknown, extra: string[] = []) => isRecord(item)
    && Object.keys(item).every(key => ["low", "high", "last", "roseFromLow", "fellFromHigh"].includes(key) || extra.includes(key))
    && reading(item.low) && reading(item.high);
  if (!isRecord(value) || !flat(value, ["regular", "sessions"])) return false;
  const { regular, sessions } = value;
  if (regular !== undefined && (!isRecord(regular) || !flat(regular, ["latest"]) || !reading(regular.latest))) return false;
  return sessions === undefined || (isRecord(sessions) && Object.entries(sessions).every(([key, view]) =>
    (key === "PRE" || key === "POST") && flat(view)));
}

function terminalPrice(range: StreamTickRange): number | undefined {
  return !range.fellFromHigh ? range.high.price : !range.roseFromLow ? range.low.price : undefined;
}

// When both edges were left, either could have arrived first. Use the
// newest observation as a fallback reading, never as proof of a departure.
function legacyEdges(range: StreamTickRange): StreamTickReading[] {
  const { low, high } = range;
  if (low.price === high.price) return [low];
  const terminal = terminalPrice(range);
  const lowFirst = terminal == null ? (low.lastUpdated ?? 0) <= (high.lastUpdated ?? 0) : terminal === high.price;
  return lowFirst ? [low, high] : [high, low];
}

function restoreLegacyPrints(range: StreamTickRange, quote: Quote, latest: StreamTickReading): void {
  const same = (a: StreamTickReading, b: StreamTickReading) => a.price === b.price && a.lastUpdated === b.lastUpdated
    && a.change === b.change && a.changePercent === b.changePercent;
  const regular = range.regular ? legacyEdges(range.regular) : [];
  if (range.regular && !same(regular.at(-1)!, range.regular.latest)) regular.push(range.regular.latest);
  const restore = (view: StreamTickRange, last: StreamTickReading, session?: TickSession) => {
    // Keep the regular projection in its own order. Insert the wider
    // session's edges around it, using time only where the flags allow.
    const prints: StreamTickReading[] = regular.map(tick => ({
      ...tick, regular: true, session: tickPrices({ marketState: "REGULAR" }),
    }));
    const terminal = terminalPrice(view);
    const batch = { terminal, regularTerminal: range.regular && terminalPrice(range.regular) };
    const regularLast = prints.at(-1);
    for (const edge of legacyEdges(view)) {
      if (prints.some(item => same(item, edge))) continue;
      // A legacy session edge may have no corresponding headline edge.
      // Keep its price and session on the reading that owns the timestamp.
      if (session) edge.session = tickPrices({
        marketState: session, price: edge.price,
        ...(session === "PRE" ? { preMarketPrice: edge.price } : { postMarketPrice: edge.price }),
      });
      // No different price can follow a high or low the batch never left.
      const before = prints.findIndex(item => {
        if (!item.regular || edge.price === terminal) return false;
        if (item.price === terminal) return true;
        return edge.lastUpdated != null && item.lastUpdated != null && edge.lastUpdated < item.lastUpdated;
      });
      prints.splice(before < 0 ? prints.length : before, 0, edge);
    }
    if (isRegularSessionPrint(quote)) last.regular = true;
    if (quote.overnightPriceKind === "mark") last.midpointTime = priceBookTime(quote);
    if (same(prints.at(-1)!, last)) prints.pop();
    // Only the accompanying quote is known to follow all of these edges.
    for (const tick of prints) legacyBatches.set(tick, { batch, regularLast: tick === regularLast });
    prints.push(last);
    view.prints = prints;
  };
  restore(range, latest);
  for (const session of TICK_SESSIONS) {
    const view = range.sessions?.[session];
    if (view) restore(view, sessionReading(quote, session) ?? latest, session);
  }
}

export function readStreamTickRange(value: unknown, quote?: Quote): StreamTickRange | undefined {
  const range = readListingRange(value);
  if (!range) return undefined;
  if (quote) {
    const latest = tickReading(quote);
    if (!latest || latest.price !== range.last) return undefined;
    const listing = tickListing(quote);
    if (range.listing === undefined && legacyTickRange(value)) {
      range.listing = listing;
      restoreLegacyPrints(range, quote, latest);
    }
    if (range.listing !== listing) return undefined;
  }
  if (!range.listing) return undefined;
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
