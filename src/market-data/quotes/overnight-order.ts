import type { Quote } from "../../types/financials";

type OvernightQuote = Pick<Quote,
  "providerId" | "dataSource" | "marketState" | "stale" | "lastUpdated" | "bidAskTime" | "overnightPrice" | "overnightPriceKind">;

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

function sameSource(a: OvernightQuote, b: OvernightQuote): boolean {
  return a.providerId === b.providerId && a.dataSource === b.dataSource;
}

/**
 * Which of two quotes of one listing is the later, where an overnight session decides it: above zero for `quote`,
 * below for `held`, zero where their times do as for any other quotes. A midpoint and an execution go by their bid
 * and ask, and an overnight execution never gives way to an earlier one while the session lasts.
 */
export function overnightQuoteOrder(quote: OvernightQuote, held: OvernightQuote): number {
  if (!sameSource(quote, held)) return 0;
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

export type MidpointBook = OvernightQuote & Pick<Quote, "symbol">;

function sameBook(a: MidpointBook, b: MidpointBook): boolean {
  return a.symbol === b.symbol && sameSource(a, b);
}

/** When the batch switches listings or sources, the previous book still
 * governs later arrivals from that source until the frame drains. */
export function siblingBooks(others: Quote[] | undefined, previous: Quote, next: Quote): Quote[] | undefined {
  if (sameBook(previous, next)) return others;
  const remaining = others?.filter(book => !sameBook(book, next));
  if (!isMidpoint(previous) && !isUnpricedWithdrawal(previous)) return remaining;
  return [...(remaining ?? []), previous];
}

export interface MidpointCutoff {
  bookTime: number;
  withdrawn: boolean;
}

/** Decide before folding a price, including when a withdrawal arrived first.
 * A withdrawal wins ties with a midpoint. A recovered midpoint becomes
 * the new lower bound for any later batch from the same source. */
export function midpointBatchAction(
  quote: Quote, pending: MidpointBook, withdrawal?: Quote, others?: Quote[],
): "accept" | "ignore" | "withdraw" | MidpointCutoff {
  const latest = withdrawal ?? pending;
  if (!sameBook(quote, latest)) {
    const sibling = others?.find(book => sameBook(quote, book));
    return sibling ? midpointBatchAction(quote, sibling) : "accept";
  }
  const withdrawn = latest.stale === true && canWithdrawMidpoint(latest);
  if (quote.stale === true && canWithdrawMidpoint(quote)) {
    if (withdrawn && bookTime(quote) <= bookTime(latest)) return "ignore";
    if (isMidpoint(pending)) return withdrawsMidpoint(quote, pending) ? "withdraw" : "ignore";
  }
  // Even a batch ending in a trade can contain an older midpoint.
  if (withdrawn || isMidpoint(latest)) {
    const cutoff = bookTime(latest);
    if (isMidpoint(quote)) {
      const incoming = bookTime(quote);
      if (withdrawn ? !(incoming > cutoff) : incoming < cutoff) return "ignore";
    }
    return { bookTime: cutoff, withdrawn };
  }
  return "accept";
}

/** Whether `quote` is behind `held`, another quote of its listing. Without both times it is not known to be. */
export function isEarlierQuote(quote: OvernightQuote, held: OvernightQuote): boolean {
  const order = overnightQuoteOrder(quote, held);
  return order !== 0 ? order < 0 : quote.lastUpdated < held.lastUpdated;
}
