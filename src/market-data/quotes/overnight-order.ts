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
  return isMidpoint(held) && !isMidpoint(quote)
    && (quote.overnightPrice == null || quote.overnightPriceKind === "trade")
    && bookTime(quote) >= bookTime(held);
}

/**
 * Which of two quotes of one listing is the later, where an overnight session decides it: above zero for `quote`,
 * below for `held`, zero where their times do as for any other quotes. A midpoint and an execution go by their bid
 * and ask, and an overnight execution never gives way to an earlier one while the session lasts.
 */
export function overnightQuoteOrder(quote: OvernightQuote, held: OvernightQuote): number {
  if (quote.providerId !== held.providerId || quote.dataSource !== held.dataSource) return 0;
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
  return quote.stale === true && isMidpoint(held) && overnightQuoteOrder(quote, held) > 0;
}

/** Whether `quote` is behind `held`, another quote of its listing. Without both times it is not known to be. */
export function isEarlierQuote(quote: OvernightQuote, held: OvernightQuote): boolean {
  const order = overnightQuoteOrder(quote, held);
  return order !== 0 ? order < 0 : quote.lastUpdated < held.lastUpdated;
}
