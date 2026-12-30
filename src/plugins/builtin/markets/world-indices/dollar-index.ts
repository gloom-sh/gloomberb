import type { Quote } from "../../../../types/financials";
import { DOLLAR_INDEX_SYMBOL, dollarIndexFeedWindow } from "../../../../market-data/market/dollar-index-sessions";
import { quoteFeedDelayMinutes } from "../../../../market-data/market/freshness";
import { hasValidQuoteObservationTime } from "../../../../market-data/quotes/freshness";

const MINUTE = 60_000;

export function dollarIndexQuoteStatus(symbol: string, quote: Quote | null | undefined, now = Date.now()) {
  if (symbol !== DOLLAR_INDEX_SYMBOL || !quote || !Number.isFinite(now)) return null;
  const window = dollarIndexFeedWindow(now);
  const expectedAt = now - ((quoteFeedDelayMinutes(quote) ?? 0) + 5) * MINUTE;
  const observed = quote.lastUpdated;
  const invalid = quote.stale === true || !hasValidQuoteObservationTime(quote, now);

  // Keep the last window's close on screen until the first delayed print arrives or becomes overdue.
  const hasWindowPrint = observed >= window.start && observed <= now && (window.end == null || observed <= window.end);
  const awaitingPrint = expectedAt < window.expectedStart && !hasWindowPrint;
  const expected = awaitingPrint ? dollarIndexFeedWindow(Math.min(expectedAt, window.start - 1)) : window;
  // After a window closes, only its last print window can stand for the close.
  const withinExpected = expected.end == null
    ? observed >= expectedAt
    : observed >= Math.max(expected.start, Math.min(expectedAt, expected.finalPrintFrom)) && observed <= expected.end;
  return {
    marketState: window.end == null ? null : now < window.end && !awaitingPrint ? "REGULAR" as const : "CLOSED" as const,
    stale: invalid || !withinExpected,
  };
}
