import { classifyInstrumentType, kindFromListingSyntax } from "../../tickers/instrument-kind";
import type { Quote } from "../../types/financials";
import { isUsListingExchange, parsePublicTickerKey } from "../../utils/exchanges";
import { parseOptionTicker } from "../../utils/options";
import { isRegularSessionTime, latestRegularSessionClose } from "../market/freshness";
import { hasValidQuoteObservationTime } from "./freshness";
import { bookKey, originalTickListing, priceBookTime } from "./tick-listing";

const isMidpoint = (quote: Quote): boolean => quote.overnightPriceKind === "mark";
const inOpenSession = ({ marketState }: Quote): boolean => marketState === "PRE" || marketState === "REGULAR" || marketState === "POST";

/** When a quote's bid and ask are from. A midpoint is dated as its own bid and ask are. */
function bookTime(quote: Quote): number {
  return priceBookTime(quote) ?? Number.NaN;
}

/**
 * Whether `quote` says the overnight midpoint of `held` is no price any more: the same source, on a bid and ask no
 * older, gives an execution instead. That can be the last one before the session, hours older than the midpoint, so
 * `lastUpdated` alone would keep a price the source took back. The same bid and ask read again count too: they were
 * never a price, or their session is over.
 */
function withdrawsMidpoint(quote: Quote, held: Quote): boolean {
  return isMidpoint(held) && canWithdrawMidpoint(quote) && bookTime(quote) >= bookTime(held);
}

function hasValidBookTime(quote: Quote, now?: number): boolean {
  return hasValidQuoteObservationTime({ lastUpdated: bookTime(quote) }, now);
}

/** An undated midpoint cannot use a later update or another source's displayed book. */
export function hasInvalidMidpointTime(quote: Quote, now: number): boolean {
  return isMidpoint(quote) && !hasValidBookTime(quote, now);
}

function canWithdrawMidpoint(quote: Quote): boolean {
  return quote.overnightPriceKind === "trade" ? hasValidBookTime(quote) : isUnpricedWithdrawal(quote);
}

/** A US listing can omit its type. An option can also name its underlying's exchange. */
function supportsOvernightMidpoint(source: Quote): boolean {
  if (!isUsListingExchange(source.listingExchangeName || source.exchangeName)) return false;
  if (source.indexSession || source.futuresPriceKind || source.priceObservation
    || (source.priceBasis && source.priceBasis !== "per-unit")) return false;
  const type = source.instrumentType?.trim();
  if (type && classifyInstrumentType(type) !== "equity" && !/^(ETF|EXCHANGE[ _-]?TRADED[ _-]?FUND)$/i.test(type)) return false;
  const { symbol, exchange } = parsePublicTickerKey(source.symbol);
  if (exchange && !isUsListingExchange(exchange)) return false;
  return !kindFromListingSyntax(symbol) && !parseOptionTicker(symbol);
}

export function isUnpricedWithdrawal(quote: Quote, now?: number): boolean {
  if (quote.overnightPrice != null || isMidpoint(quote)) return false;
  if (quote.stale !== true && quote.marketState !== "CLOSED") return false;
  if (!hasValidBookTime(quote, now)) return false;
  const source = originalTickListing(quote);
  if (!supportsOvernightMidpoint(source)) return false;
  if (quote.stale === true) return true;
  // A closed book can revert to the last execution without flagging it stale.
  const venue = source.listingExchangeName || source.exchangeName;
  const time = bookTime(quote);
  // The venue is closed at the bell, but a book stamped at the bell belongs to the closing session.
  return isRegularSessionTime(venue, time) === false && latestRegularSessionClose(venue, time)?.close !== time;
}

/**
 * Which of two quotes of one listing is the later, where an overnight session decides it: above zero for `quote`,
 * below for `held`, zero where their times do as for any other quotes. A midpoint and an execution go by their bid
 * and ask, and an overnight execution never gives way to an earlier one while the session lasts.
 */
export function overnightQuoteOrder(quote: Quote, held: Quote): number {
  // A delayed execution cannot relabel a newer trade on the same feed.
  // Only midpoint ordering depends on a particular venue's bid and ask.
  if (!isMidpoint(quote) && !isMidpoint(held) && !(isUnpricedWithdrawal(quote) && isUnpricedWithdrawal(held))) {
    return held.overnightPriceKind === "trade" && !inOpenSession(quote) && quote.lastUpdated < held.lastUpdated
      && quote.symbol === held.symbol && quote.providerId === held.providerId && quote.dataSource === held.dataSource ? -1 : 0;
  }
  if (bookKey(quote) !== bookKey(held)) return 0;
  // Successive withdrawals can repeat the same last trade. A delayed
  // midpoint can also have the same observation time as a newer book.
  if ((isMidpoint(quote) && isMidpoint(held)) || (isUnpricedWithdrawal(quote) && isUnpricedWithdrawal(held))) {
    const next = bookTime(quote), previous = bookTime(held);
    return next > previous ? 1 : next < previous ? -1 : 0;
  }
  if (withdrawsMidpoint(quote, held)) return 1;
  if (withdrawsMidpoint(held, quote)) return -1;
  if (isMidpoint(quote) || inOpenSession(quote)) return 0;
  return isMidpoint(held) && quote.overnightPrice == null && bookTime(quote) < bookTime(held) ? -1 : 0;
}

/** Only a withdrawal can replace a live quote with a stale one. An
 * advancing midpoint also has positive order but must still be fresh. */
export function advancesMidpointWithdrawal(quote: Quote, held: Quote): boolean {
  return canWithdrawMidpoint(quote) && overnightQuoteOrder(quote, held) > 0;
}

export interface MidpointCutoff {
  bookTime: number;
  withdrawn: boolean;
}

/** A batch keeps the original withdrawal to deliver after its eligible ticks.
 * Stored entries keep just the cutoff, independent of the displayed price. */
export type MidpointBooks<T = never> = ReadonlyMap<string, MidpointCutoff & { withdrawal?: T }>;

export function midpointCutoff(books: MidpointBooks<unknown> | undefined, quote: Quote): MidpointCutoff | undefined {
  return books?.get(bookKey(quote));
}

/** A withdrawal wins ties with a midpoint. Equal live books may repeat. */
export function behindBook(quote: Quote, cutoff: MidpointCutoff | undefined): boolean {
  if (!cutoff || (!isMidpoint(quote) && !isUnpricedWithdrawal(quote))) return false;
  const time = bookTime(quote);
  return cutoff.withdrawn ? !(time > cutoff.bookTime) : time < cutoff.bookTime;
}

/** Replace only this source's book. A trade does not reinstate a midpoint.
 * Copy on change so a later frame cannot modify an earlier entry. */
export function recordBook<T = never>(
  books: MidpointBooks<T> | undefined, quote: Quote, withdrawal?: T,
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
export function isEarlierQuote(quote: Quote, held: Quote): boolean {
  const order = overnightQuoteOrder(quote, held);
  return order !== 0 ? order < 0 : quote.lastUpdated < held.lastUpdated;
}
