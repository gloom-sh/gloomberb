import type { TickerRecord } from "../types/ticker";

// A blank venue permits an OCC default. Remember when it was actually malformed,
// including through the metadata spreads used for cost FX and futures terms.
const malformedExchange = Symbol("malformedExchange");
const INVALID_EXCHANGE_CHARS = /[:\x00-\x1f\x7f]/;

function isValidSavedExchange(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === "string" && !INVALID_EXCHANGE_CHARS.test(value));
}

/** For quote requests and UI labels only. Identity checks and contract sizing need portfolioExchange's null. */
export function displayExchange(ticker: TickerRecord | null | undefined): string {
  const exchange = ticker?.metadata.exchange ?? "";
  return isValidSavedExchange(exchange) ? exchange : "";
}

/** Only display copies get a blank venue. Never rewrite the saved record. */
export function portfolioDisplayTicker(ticker: TickerRecord): TickerRecord {
  if (isValidSavedExchange(ticker.metadata.exchange)) return ticker;
  const metadata = { ...ticker.metadata, exchange: "", [malformedExchange]: true };
  return { ...ticker, metadata };
}

/** An absent venue is allowed, but a malformed one cannot establish a contract size or listing identity. */
export function portfolioExchange(metadata: { exchange?: string }): string | null {
  if (malformedExchange in metadata) return null;
  const exchange = metadata.exchange;
  if (exchange === undefined) return "";
  return typeof exchange === "string" && !INVALID_EXCHANGE_CHARS.test(exchange) ? exchange : null;
}
