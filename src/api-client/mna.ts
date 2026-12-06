import type { CompanyFrom } from "../types/company-from";
/** Mergers and acquisitions read from news, press releases and SEC filings. */

/** Reported talks, a signed or launched deal, or its end. */
export type MnaStatus = "talks" | "pending" | "completed" | "terminated";

type MnaConsideration = "cash" | "stock" | "mixed" | "undisclosed";

export interface MnaParty {
  name: string;
  /** Listing symbol, suffixed outside the US (`RXL.PA`); null for a private company. */
  symbol: string | null;
  /** ISO 3166 alpha-2 country of the company's head office, when known. */
  country: string | null;
}

interface MnaCollarTerms {
  lowPrice: number;
  highPrice: number;
  lowRatio: number;
  highRatio: number;
  stockValue: number;
}

interface MnaElectionMix {
  cashPerShare: number;
  exchangeRatio: number;
}

export interface MnaTerms {
  consideration: MnaConsideration;
  /** Cash per target share, in `currency`. */
  cashPerShare: number | null;
  /** Acquirer shares per target share. */
  exchangeRatio: number | null;
  /** The listing the exchange ratio pays in, usually the acquirer's. */
  ratioSymbol: string | null;
  currency: string | null;
  /** Each holder chooses the cash or the shares (usually prorated to a fixed mix) instead of getting both. */
  election?: boolean;
  /** A contingent value right rides on top of the per-share terms. */
  cvr: boolean;
  /** The offer is for part of the shares, so the spread applies to a prorated slice. */
  partial: boolean;
  /** Collared exchange ratio parameters, when the stock leg uses a collar. */
  collar?: MnaCollarTerms | null;
  /** Fixed dollar value per target share of a floating/NAV stock leg. */
  stockValuePerShare?: number | null;
  /** Mixed-election option in a 3-way Cash / Stock / Mixed election. */
  electionMix?: MnaElectionMix | null;
  /** Quoted unit for per-share figures ("ADS" when stated per ADS). */
  unit?: "share" | "ADS" | null;
  /** Ordinary shares represented by 1 ADS, when applicable. */
  adsRatio?: number | null;
}

export interface MnaDeal {
  id: string;
  target: MnaParty;
  /** Null while a sale is reported without a named buyer. */
  acquirer: MnaParty | null;
  status: MnaStatus;
  /** Where a pending deal stands, e.g. "Tender offer", "Shareholder vote". */
  stage: string | null;
  hostile: boolean;
  terms: MnaTerms;
  /** Headline transaction value in `valueCurrency`. */
  value: number | null;
  valueCurrency: string | null;
  /** The same value in US dollars, for sorting and the size filter. */
  valueUsd: number | null;
  /** Day the deal or the talks were first reported. */
  announced: string;
  /** Expected close as the parties state it, e.g. "2026-12-31" or "Q1 2027". */
  expectedClose: string | null;
  /** The merger agreement's outside date, as a filing states it; null or left out (older servers) when none was read. */
  outsideDate?: MnaOutsideDate | null;
  closed: string | null;
  /** One line on the latest development. */
  headline: string;
  updatedAt: string;
  /** The last day a story or filing reported on the deal. */
  lastReported: string;
  /** A pending private deal with no news for six months; nothing will report it closing. */
  stale: boolean;
}

/**
 * The day after which either side may end the merger agreement if the deal has not closed: a deadline,
 * not an expected close.
 */
export interface MnaOutsideDate {
  /** `YYYY-MM-DD`. */
  date: string;
  extendedTo: string | null;
  /** What moves it, e.g. "if only antitrust approvals and the Nasdaq listing remain". */
  extension: string | null;
  /** The filing it is read from. */
  source: { form: string; filed: string; url: string | null };
}

export type MnaStatusFilter = MnaStatus | "all";
export type MnaTargetFilter = "all" | "public" | "private";
export type MnaRegionFilter = "all" | "us" | "intl";

export interface MnaDealsParams {
  status?: MnaStatusFilter;
  target?: MnaTargetFilter;
  region?: MnaRegionFilter;
  /** Deals where this symbol is the target or the buyer. */
  symbol?: string;
  query?: string;
  /** Inclusive YYYY-MM-DD lower bound (on closed for completed/terminated, else announced). */
  from?: string;
  /** Inclusive YYYY-MM-DD upper bound (on closed for completed/terminated, else announced). */
  to?: string;
  offset?: number;
  limit?: number;
}

export interface MnaDealsPayload {
  deals: MnaDeal[];
  /** The company's home line the data is read from, when not the listing asked (a receipt, a foreign line). */
  companyFrom?: CompanyFrom;
  hasMore: boolean;
  nextOffset: number;
  /** "delayed" hides deals first reported within `delayDays` from a free account. */
  access: "full" | "delayed";
  delayDays: number;
  /** Deals the delay hides from this list. */
  lockedDeals: number;
  asOf: string;
}

type MnaEventKind =
  | "talks"
  | "announced"
  | "amended"
  | "filing"
  | "tender"
  | "vote"
  | "regulatory"
  | "completed"
  | "terminated"
  | "update";

export interface MnaDealEvent {
  id: string;
  /** Calendar day of the event. */
  date: string;
  kind: MnaEventKind;
  title: string;
  /** SEC form or the publisher of the story. */
  source: string;
  url: string | null;
}

export interface MnaDealPayload {
  deal: MnaDeal;
  events: MnaDealEvent[];
  access: "full" | "delayed";
}
