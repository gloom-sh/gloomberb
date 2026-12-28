import type { CloudCreditAccess, CreditLevelKind } from "../credit-boards";

/** One publicly disseminated single-name CDS transaction report. */
export interface CloudCdsTradePayload {
  disseminationId: string;
  originalDisseminationId: string | null;
  actionType: string;
  eventTimestamp: string;
  executionTimestamp: string | null;
  effectiveDate: string | null;
  expirationDate: string | null;
  maturityDate: string | null;
  issuerName: string | null;
  underlierId: string | null;
  underlierIdSource: string | null;
  upi: string | null;
  upiFisn: string | null;
  upiUnderlierName: string | null;
  notionalAmount: number | null;
  /** Reported notional is a regulatory cap, so the real trade was at least this size. */
  notionalCapped: boolean;
  notionalCurrency: string | null;
  fixedRate: number | null;
  reportedSpread: number | null;
  /** Unit of `reportedSpread`, e.g. basis points or percent. */
  spreadNotation: string | null;
  upfrontAmount: number | null;
  upfrontCurrency: string | null;
}

/** A row of the issuer list the free preview shows: its trades counted, and its latest 5Y level without the moves. */
export interface CloudCdsIssuerPreview {
  issuer: string;
  trades: number;
  lastTradeAt: string;
  level: CloudCdsLevelPayload | null;
}

export interface CloudCdsResponse extends CloudCreditAccess {
  source: string;
  asOf: string | null;
  /** Empty in the free preview, which counts them in `lockedRows`. */
  trades: CloudCdsTradePayload[];
  /** The free preview of the market-wide list: its first issuers. */
  issuers?: CloudCdsIssuerPreview[];
}

/** One New York trade date of an issuer's on-the-run 5Y spread. */
export interface CloudCdsHistoryPointPayload {
  date: string;
  /** Median of the day's prints in basis points. */
  spreadBp: number | null;
  prints: number;
  /** Prints that reported the spread; the rest were converted from their upfront. */
  reported: number;
  /** The contract on the run that day, e.g. "2031-12-20". */
  maturity: string;
  /** For a line quoted upfront: that day's level in points on the line's coupon. */
  upfrontPts?: number;
  /** The day's trades, or the settlement price on a day without enough of them (`prints` 0). */
  kind?: CreditLevelKind;
}

/** Past 2,000bp a name is quoted in points upfront on its running coupon, the level and its moves alike. */
interface CloudCdsUpfrontQuote {
  quote?: "spread" | "upfront";
  /** The line's running coupon, bp. */
  couponBp?: number | null;
  upfrontPts?: number | null;
  change1WPts?: number | null;
  change1MPts?: number | null;
}

export interface CloudCdsHistoryResponse extends CloudCdsUpfrontQuote, CloudCreditAccess {
  source: string;
  /** The matched reference entity, or null when nothing on the tape matched. */
  issuer: string | null;
  tenor: string;
  currency: string | null;
  asOf: string | null;
  /** The line's first day on file, which the free preview names. Absent from a server that predates it. */
  historyStart?: string | null;
  /** The latest day alone in the free preview. */
  points: CloudCdsHistoryPointPayload[];
  /**
   * The last point's move over a week and a month in bp, on one contract and chained through the
   * contract before across a roll, as the index board's.
   */
  change1W?: number | null;
  change1M?: number | null;
  /**
   * Why the line has no level in the month to its newest print, when one cause explains it:
   * `upfront-side-unknown` when the prints carry an upfront without the side that paid it and nothing else places the level.
   */
  noLevelReason?: string | null;
}

/** An issuer's latest 5Y level: the last point of its history over the last month. */
export interface CloudCdsLevelPayload extends CloudCdsUpfrontQuote {
  /** The reference entity as the history response names it. */
  issuer: string;
  /** Null where only the points upfront place the level, and in the free preview, which names who has one. */
  spreadBp: number | null;
  date: string;
  /** As the history response's last point. */
  kind?: CreditLevelKind;
  /** As the history response's moves for the same name. */
  change1W?: number | null;
  change1M?: number | null;
}

export interface CloudCdsLevelsResponse extends CloudCreditAccess {
  source: string;
  tenor: string;
  asOf: string | null;
  /** Every issuer traded in the last month whose 5Y line has a level in it. */
  levels: CloudCdsLevelPayload[];
}
