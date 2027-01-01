import type { Quote } from "../../types/financials";

type OvernightQuote = Pick<Quote,
  "symbol" | "providerId" | "dataSource" | "marketState" | "stale" | "lastUpdated" | "bidAskTime" | "overnightPrice" | "overnightPriceKind">;

const isMidpoint = (quote: OvernightQuote): boolean => quote.overnightPriceKind === "mark";
const inOpenSession = ({ marketState }: OvernightQuote): boolean => marketState === "PRE" || marketState === "REGULAR" || marketState === "POST";

/** When a quote's bid and ask are from. A midpoint is dated as its own bid and ask are. */
function bookTime(quote: OvernightQuote): number {
  return quote.bidAskTime ?? (isMidpoint(quote) ? quote.lastUpdated : Number.NaN);
}

/**
 * Whether `quote` says the overnight midpoint of `held` is no price any more: the same source, on a bid and ask no
 * older, gives an execution instead. That can be the last one before the session, hours older than the midpoint, so
 * `lastUpdated` alone would keep a price the source took back. The same bid and ask read again count too: they were
 * never a price, or their session is over.
 */
function withdrawsMidpoint(quote: OvernightQuote, held: OvernightQuote): boolean {
  return isMidpoint(held) && canWithdrawMidpoint(quote) && bookTime(quote) >= bookTime(held);
}

function canWithdrawMidpoint(quote: OvernightQuote): boolean {
  return !isMidpoint(quote) && (quote.overnightPrice == null || quote.overnightPriceKind === "trade")
    && Number.isFinite(quote.bidAskTime);
}

export function isUnpricedWithdrawal(quote: OvernightQuote): boolean {
  return quote.stale === true && quote.overnightPrice == null && canWithdrawMidpoint(quote);
}

function sameBook(a: OvernightQuote, b: OvernightQuote): boolean {
  return a.symbol === b.symbol && a.providerId === b.providerId && a.dataSource === b.dataSource;
}

/**
 * Which of two quotes of one listing is the later, where an overnight session decides it: above zero for `quote`,
 * below for `held`, zero where their times do as for any other quotes. A midpoint and an execution go by their bid
 * and ask, and an overnight execution never gives way to an earlier one while the session lasts.
 */
export function overnightQuoteOrder(quote: OvernightQuote, held: OvernightQuote): number {
  if (!sameBook(quote, held)) return 0;
  // Successive withdrawals can repeat the same last trade. A delayed
  // midpoint can also have the same observation time as a newer book.
  if ((isMidpoint(quote) && isMidpoint(held)) || (isUnpricedWithdrawal(quote) && isUnpricedWithdrawal(held))) {
    const next = bookTime(quote), previous = bookTime(held);
    return next > previous ? 1 : next < previous ? -1 : 0;
  }
  if (withdrawsMidpoint(quote, held)) return 1;
  if (withdrawsMidpoint(held, quote)) return -1;
  if (isMidpoint(quote) || inOpenSession(quote)) return 0;
  const behind = isMidpoint(held)
    ? quote.overnightPrice == null && bookTime(quote) < bookTime(held)
    : held.overnightPriceKind === "trade" && quote.lastUpdated < held.lastUpdated;
  return behind ? -1 : 0;
}

/** Only a withdrawal can replace a live quote with a stale one. An
 * advancing midpoint also has positive order but must still be fresh. */
export function advancesMidpointWithdrawal(quote: OvernightQuote, held: OvernightQuote): boolean {
  return canWithdrawMidpoint(quote) && overnightQuoteOrder(quote, held) > 0;
}

export interface MidpointCutoff {
  bookTime: number;
  withdrawn: boolean;
}

/** A batch keeps the original withdrawal to deliver after its eligible ticks.
 * Stored entries keep just the cutoff, independent of the displayed price. */
export type MidpointBooks<T = never> = ReadonlyMap<string, MidpointCutoff & { withdrawal?: T }>;

function bookKey(quote: OvernightQuote): string {
  return JSON.stringify([quote.symbol, quote.providerId, quote.dataSource]);
}

export function midpointCutoff(books: MidpointBooks<unknown> | undefined, quote: OvernightQuote): MidpointCutoff | undefined {
  return books?.get(bookKey(quote));
}

/** A withdrawal wins ties with a midpoint. Equal live books may repeat. */
export function behindBook(quote: OvernightQuote, cutoff: MidpointCutoff | undefined): boolean {
  if (!cutoff || (!isMidpoint(quote) && !isUnpricedWithdrawal(quote))) return false;
  const time = bookTime(quote);
  return cutoff.withdrawn ? !(time > cutoff.bookTime) : time < cutoff.bookTime;
}

/** Replace only this source's book. A trade does not reinstate a midpoint.
 * Copy on change so a later frame cannot modify an earlier entry. */
export function recordBook<T = never>(
  books: MidpointBooks<T> | undefined, quote: OvernightQuote, withdrawal?: T,
): MidpointBooks<T> | undefined {
  const withdrawn = isUnpricedWithdrawal(quote);
  if (!withdrawn && (!isMidpoint(quote) || quote.stale)) return books;
  const time = bookTime(quote);
  if (!Number.isFinite(time)) return books;
  const key = bookKey(quote);
  const held = books?.get(key);
  if (behindBook(quote, held) || (held?.bookTime === time && held.withdrawn === withdrawn)) return books;
  const next = new Map(books);
  next.set(key, { bookTime: time, withdrawn, ...(withdrawn && withdrawal !== undefined ? { withdrawal } : {}) });
  return next;
}

/** Whether `quote` is behind `held`, another quote of its listing. Without both times it is not known to be. */
export function isEarlierQuote(quote: OvernightQuote, held: OvernightQuote): boolean {
  const order = overnightQuoteOrder(quote, held);
  return order !== 0 ? order < 0 : quote.lastUpdated < held.lastUpdated;
}
