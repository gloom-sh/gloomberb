import type { TickerRecord } from "../types/ticker";

// A blank venue permits an OCC default. Remember when it was actually malformed,
// including through the metadata spreads used for cost FX and futures terms.
const malformedExchange = Symbol("malformedExchange");

/** Only display copies get a blank venue. Never rewrite the saved record. */
export function portfolioDisplayTicker(ticker: TickerRecord): TickerRecord {
  if (typeof ticker.metadata.exchange === "string" || ticker.metadata.exchange === undefined) return ticker;
  const metadata = { ...ticker.metadata, exchange: "", [malformedExchange]: true };
  return { ...ticker, metadata };
}

/** An absent venue is allowed, but a malformed one cannot establish a contract size. */
export function portfolioExchange(metadata: { exchange?: string }): string | null {
  if (malformedExchange in metadata) return null;
  if (metadata.exchange === undefined) return "";
  return typeof metadata.exchange === "string" ? metadata.exchange : null;
}
