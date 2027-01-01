import type { Quote } from "../../types/financials";

type OvernightQuote = Pick<Quote,
  "providerId" | "dataSource" | "marketState" | "lastUpdated" | "bidAskTime" | "overnightPrice" | "overnightPriceKind">;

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
  if (withdrawsMidpoint(quote, held)) return 1;
  if (withdrawsMidpoint(held, quote)) return -1;
  if (isMidpoint(quote) || inOpenSession(quote)) return 0;
  const behind = isMidpoint(held)
    ? quote.overnightPrice == null && bookTime(quote) < bookTime(held)
    : held.overnightPriceKind === "trade" && quote.lastUpdated < held.lastUpdated;
  return behind ? -1 : 0;
}

/** A source can take back a midpoint even when its last execution is too old to price alerts. */
export function isStaleMidpointWithdrawal(quote: Quote, held: Quote): boolean {
  return quote.stale === true && sameSource(quote, held) && withdrawsMidpoint(quote, held);
}

/** Decide before folding a price, including when a withdrawal arrived first.
 * A withdrawal wins ties with a midpoint. An earlier eligible range stays
 * attached to its own quote until a newer book supplies a price again. */
export function midpointBatchAction(
  quote: Quote, pending: Quote, withdrawal?: Quote,
): "accept" | "ignore" | "withdraw" | { resumeAfter: number } {
  const latest = withdrawal ?? pending;
  if (!sameSource(quote, latest)) return "accept";
  if (latest.stale === true && canWithdrawMidpoint(latest)) {
    const cutoff = bookTime(latest);
    if (isMidpoint(quote)) return bookTime(quote) > cutoff ? { resumeAfter: cutoff } : "ignore";
    if (quote.stale === true && canWithdrawMidpoint(quote) && bookTime(quote) <= cutoff) return "ignore";
  }
  if (isMidpoint(pending)) {
    if (isStaleMidpointWithdrawal(quote, pending)) return "withdraw";
    if ((isMidpoint(quote) || quote.stale === true) && bookTime(quote) < bookTime(pending)) return "ignore";
  }
  return "accept";
}

/** Whether `quote` is behind `held`, another quote of its listing. Without both times it is not known to be. */
export function isEarlierQuote(quote: OvernightQuote, held: OvernightQuote): boolean {
  const order = overnightQuoteOrder(quote, held);
  return order !== 0 ? order < 0 : quote.lastUpdated < held.lastUpdated;
}
