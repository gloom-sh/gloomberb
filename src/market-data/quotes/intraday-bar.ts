import type { Quote, QuoteIntradayBar } from "../../types/financials";
import { isQuoteStaleForDisplay } from "./freshness";
import { formatReaderClock, formatReaderClockLabel } from "../../utils/utc-time";

/**
 * A price Gloom Cloud took from a currency pair's own intraday bar, the pair's
 * print having stopped behind it, and why a print that trails stands: as the
 * data service states them, read so a malformed field is dropped, not shown.
 */
export function readIntradayBar(value: unknown): QuoteIntradayBar | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { start, minutes } = value as Record<string, unknown>;
  return typeof start === "number" && Number.isFinite(start) && typeof minutes === "number" && Number.isInteger(minutes) && minutes > 0
    ? { start, minutes }
    : undefined;
}

export function readStaleReason(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** `14:30–14:35 SGT bar close, quotes paused` (or `bar forming` before bar end), on the reader's clock. */
function intradayBarText(bar: QuoteIntradayBar, now: number): string {
  const end = bar.start + bar.minutes * 60_000;
  const state = now < end ? "bar forming" : "bar close";
  return `${formatReaderClock(bar.start)}–${formatReaderClockLabel(end)} ${state}, quotes paused`;
}

/**
 * The lines a quote's row adds about its pair's bars (`quote USD/BRL`): the
 * bar its price is from, and, while it reads stale, why its print
 * stands. Empty for any other quote.
 */
export function quoteBarNotes(label: string, quote: Quote, now = Date.now()): string[] {
  return [
    ...quote.intradayBar ? [`${label}: ${intradayBarText(quote.intradayBar, now)}`] : [],
    ...quote.staleReason && isQuoteStaleForDisplay(quote, now) ? [`${label}: ${quote.staleReason}`] : [],
  ];
}
