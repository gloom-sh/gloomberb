import type { Quote } from "../types/financials";

/** What a stock perpetual's premium to its stock is worked out from: its row, as PERP and the lists read it. */
export interface PerpetualPremiumRow {
  markPrice?: number | null;
  priceMultiplier?: number;
  underlying?: { currency: string } | null;
  /**
   * How Gloom Cloud matched the contract to the listing asked about: that very listing, or another of its issuer's
   * (a GOOGL contract for GOOG, BRK.A's for BRK.B), whose price is not the contract's reference.
   */
  equityMatch?: { basis: "listing" | "issuer" } | null;
  /** Gloom Cloud's figure: against the stock's stored price, or its regular close while its market is shut. */
  underlyingPremium: number | null;
}

/**
 * A stock perpetual's premium to its stock. While the stock's market is open, the stored price Gloom Cloud compares a
 * streaming mark with is minutes old, so a live quote of the stock, where the screen has one, is the reference
 * instead, when the contract tracks that very listing. Otherwise (another listing of the issuer, a quote that is
 * itself a contract's, a delayed quote, a shut market, another currency) the row's own figure stands.
 */
export function premiumToUnderlying(row: PerpetualPremiumRow, stock: Quote | null | undefined): number | null {
  return underlyingPremiumReading(row, stock).premium;
}

/**
 * `premiumToUnderlying` and what it is against: the stock's live quote (`quote`), or the price Gloom Cloud stated
 * with the row (`stated`), which a view names with its time, since it is not the quote the screen shows beside it.
 */
export function underlyingPremiumReading(
  row: PerpetualPremiumRow,
  stock: Quote | null | undefined,
): { premium: number | null; reference: "quote" | "stated" } {
  const mark = row.markPrice;
  if (
    mark == null || !row.underlying || row.equityMatch?.basis !== "listing" || !stock || stock.instrumentType === "PERP"
    || stock.stale === true || stock.dataSource !== "live"
    || stock.marketState !== "REGULAR" || stock.currency !== row.underlying.currency
    || !Number.isFinite(stock.price) || stock.price <= 0
  ) return { premium: row.underlyingPremium, reference: "stated" };
  return { premium: mark / (row.priceMultiplier ?? 1) / stock.price - 1, reference: "quote" };
}
