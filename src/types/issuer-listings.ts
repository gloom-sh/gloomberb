/**
 * Every listing of one company, as Gloom Cloud's company universe groups
 * them: share classes, a US receipt and its home line, dual listings. RCI on
 * the NYSE and RCI.B on the TSX are both Rogers Communications.
 */

/** One listing, written as the service writes it: bare on a US venue (RCI), SYMBOL:EXCHANGE elsewhere (RCI.B:TSX). */
export interface IssuerListing {
  symbol: string;
  /** The canonical venue code. */
  exchange: string;
  name: string;
  /** The company's primary line. */
  primary: boolean;
  /** Verified security ISIN when supplied by the related-listings directory. */
  isin?: string;
  /** True when this listing is a depositary receipt (ADR, GDR, CEDEAR). */
  depositary?: boolean;
  /** Underlying ordinary ISIN when this listing is a depositary receipt. */
  underlyingIsin?: string;
  /** Ordinary shares represented by one receipt (e.g. 5 for 1 ADR = 5 shares, 0.05 for 20 CEDEARs = 1 share). */
  sharesPerReceipt?: number;
  /** True when the listing comes from the supplemental trading-lines directory rather than company_universe. */
  directoryOnly?: boolean;
  /** The shares one lot trades in, where the line's exchange states it (an HKEX or SGX line); absent elsewhere. */
  boardLot?: number;
}

export interface IssuerListings {
  /** The resolved listing for a related-listings navigation lookup, in directory symbol format. */
  requestedSymbol?: string;
  /** The service's key for the company (cik:733099). */
  issuer: string;
  name: string;
  /**
   * Where the company is from, ISO 3166 alpha-2: its primary line's country,
   * or the SEC address of a foreign company whose only lines are in the US.
   */
  country: string;
  /** The primary line first. */
  listings: IssuerListing[];
}
