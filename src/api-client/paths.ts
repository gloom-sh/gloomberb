import type {
  CloudSearchDocType,
  CloudSearchSort,
} from "./types";
import { isUsListingExchange, normalizeSymbol, parsePublicTickerKey } from "../utils/exchanges";
import { nonUsSecListingVenue } from "../utils/sec";
import type { HistoryRetention } from "../sources/history-retention";

export type CloudHistoryParams = {
  interval?: string;
  outputsize?: number;
  startDate?: string;
  endDate?: string;
  rangeKey?: string;
  historyRecovery?: HistoryRetention;
  /** Ask for pre-market and after-hours bars too. */
  session?: "extended";
};

export type CloudFredSeriesParams = {
  startDate?: string;
  endDate?: string;
  limit?: number;
  sortOrder?: "asc" | "desc";
};

export type CloudCdsParams = {
  /** Reference entity name, matched by the backend against DTCC issuer names. */
  issuer?: string;
  days?: number;
  limit?: number;
};

export type CloudCdsHistoryParams = {
  /** Company name; the backend matches it to one reference entity. */
  issuer: string;
  days?: number;
};

type CloudCongressChamber = "all" | "house" | "senate";

export type CloudCongressHouseParams = {
  /** Which feed to read; House when omitted. */
  chamber?: CloudCongressChamber;
  year?: number;
  limit?: number;
  offset?: number;
  filingLimit?: number;
  filingOffset?: number;
  member?: string;
  ticker?: string;
  refresh?: boolean;
  side?: "BUY" | "SELL" | "EXCHANGE" | "OTHER";
  owner?: "self" | "spouse" | "joint" | "dependent" | "other";
  assetType?: "stock" | "option" | "other";
  minAmount?: number;
};

/** The listing an issuer lookup is for, so a listing abroad never reads a US namesake. */
export type IssuerListingParams = {
  /** The listing's venue. Sent only for a venue outside the US, with `name`. */
  exchange?: string;
  /** The listing's company name, from its ticker or its own quote. */
  name?: string;
};

export type CloudEarningsCallsParams = IssuerListingParams & {
  ticker?: string;
  limit?: number;
  offset?: number;
  /** Include calls still working through the transcription pipeline. */
  includePending?: boolean;
  /** Every company's calls on these New York days (YYYY-MM-DD), earliest first, in place of a company or the shelf. */
  upcoming?: { from: string; to: string };
};

export type CloudNewsParams = {
  feed?: "latest" | "top" | "breaking" | "ticker" | "sector" | "topic";
  ticker?: string;
  exchange?: string;
  tickerTier?: "primary" | "related" | "any";
  tickerRelations?: string[];
  limit?: number;
  topics?: string[];
  categories?: string[];
  sectors?: string[];
  sources?: string[];
  excludeSources?: string[];
  sentiment?: "positive" | "neutral" | "negative";
  minImportance?: number;
  minUrgency?: number;
  breaking?: boolean;
  since?: Date;
  until?: Date;
  cursor?: string;
};

const LOGO_SYMBOL_RE = /^[A-Z0-9][A-Z0-9._^:-]{0,23}$/;
const CRYPTO_QUOTE = /[-/](USD|USDT|USDC|EUR|GBP|BTC)$/;

export type CloudLogoKind = "ticker" | "crypto";

function normalizeCloudLogoSymbol(
  kind: CloudLogoKind,
  symbol: string,
): string | null {
  let normalized = symbol.trim().toUpperCase();
  // A coin is its code alone: BTC-USD:CCC and BTC/USDT are both BTC.
  if (kind === "crypto") normalized = parsePublicTickerKey(normalized).symbol.replace(CRYPTO_QUOTE, "");
  return LOGO_SYMBOL_RE.test(normalized) ? normalized : null;
}

export function cloudLogoPath(
  kind: CloudLogoKind,
  symbol: string,
): string | null {
  const normalized = normalizeCloudLogoSymbol(kind, symbol);
  if (!normalized) return null;
  return `/cloud/logos/${kind}/${encodeURIComponent(normalized)}`;
}

export type QueryParamValue = string | number | boolean | readonly (string | number)[] | null | undefined;

/** Appends defined, non-null entries to `path` as `?a=1&b=2`; omits `?` when empty. Non-empty arrays join with `,`. */
export function queryPath(
  path: string,
  params: Record<string, QueryParamValue> | object,
  options?: { skipEmpty?: boolean },
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      if (value.length > 0) search.set(key, value.join(","));
      continue;
    }
    if (options?.skipEmpty && value === "") continue;
    search.set(key, String(value));
  }
  const query = search.toString();
  return query ? `${path}?${query}` : path;
}

export function cloudCdsHistoryPath(params: CloudCdsHistoryParams): string {
  // `upfrontDays`: the days of a line quoted upfront that only points read, with no spread, are sent too.
  return queryPath("/cloud/credit/cds/history", { issuer: params.issuer.trim(), days: params.days, upfrontDays: 1 });
}

/** Every issuer's latest 5Y level, each the last day its history reads, a day only points read included. */
export function cloudCdsLevelsPath(): string {
  return queryPath("/cloud/credit/cds/levels", { upfrontDays: 1 });
}

export type CloudSecFilingsParams = {
  proceedsSince?: string;
  ticker: string;
  /** The listing's venue. Sent only for a venue outside the US, with `name`. */
  exchange?: string;
  /** The listing's company name, from its own quote. */
  name?: string;
  limit?: number;
  offset?: number;
  /** Only these forms, each with its amendment (`8-K` is also `8-K/A`). A server that predates the filter sends every form. */
  forms?: readonly string[];
  /** Also the newest filing day of each form the whole list holds (`newestByForm`), whatever the page's forms. */
  newestByForm?: boolean;
};

export type CloudSecFilingParams = {
  cik?: string;
  accession?: string;
  form?: string;
  primaryDocument?: string;
  primaryDocumentUrl?: string;
  filingUrl?: string;
};

export function cloudCongressHousePath(params: CloudCongressHouseParams = {}): string {
  return queryPath(`/cloud/congress/${params.chamber ?? "house"}`, {
    year: params.year,
    limit: params.limit,
    offset: params.offset,
    filingLimit: params.filingLimit,
    filingOffset: params.filingOffset,
    member: params.member || undefined,
    ticker: params.ticker || undefined,
    side: params.side || undefined,
    owner: params.owner || undefined,
    assetType: params.assetType || undefined,
    minAmount: params.minAmount,
    refresh: params.refresh,
  });
}

/** Issuer endpoints accept US ticker symbols, not the pane's listing key. */
export function normalizeIssuerResearchTicker(ticker: string): string {
  const parsed = parsePublicTickerKey(ticker);
  return isUsListingExchange(parsed.exchange) ? parsed.symbol : normalizeSymbol(ticker);
}

export interface CloudJobsPostingsParams {
  function?: string;
  q?: string;
  limit?: number;
  offset?: number;
  includeClosed?: boolean;
}

/** A listing outside the US, as an issuer lookup names it: its bare symbol, venue and company. */
export interface ListingAbroad {
  symbol: string;
  exchange: string;
  name?: string;
}

/**
 * The listing abroad a ticker names, from its key or the given venue: AI in
 * Paris is Air Liquide, AI in New York is C3.ai. Null for a US listing, a
 * routing destination or a symbol with no venue, which keep their US lookup.
 */
export function listingAbroad(ticker: string, exchange?: string, name?: string | null): ListingAbroad | null {
  const venue = nonUsSecListingVenue(ticker, exchange);
  if (!venue) return null;
  const company = name?.trim();
  return { symbol: parsePublicTickerKey(ticker).symbol, exchange: venue, ...(company ? { name: company } : {}) };
}

/** Query entries for a listing abroad (empty for a US listing). */
export function listingAbroadParams(listing: ListingAbroad | null): Record<string, QueryParamValue> {
  return listing ? { exchange: listing.exchange, name: listing.name } : {};
}

/**
 * An issuer read's path: a US listing or a bare symbol keeps its US ticker
 * and sends nothing else; a listing abroad sends its bare symbol with its
 * venue and company (listingAbroad).
 */
export function issuerPath(base: string, ticker: string, listing: IssuerListingParams = {}, suffix = "", extra?: Record<string, QueryParamValue>): string {
  const abroad = listingAbroad(ticker, listing.exchange, listing.name);
  return queryPath(
    `${base}/${encodeURIComponent(abroad?.symbol ?? normalizeIssuerResearchTicker(ticker))}${suffix}`,
    { ...listingAbroadParams(abroad), ...extra },
  );
}

/**
 * The maturity schedule; a US symbol goes as given, as it always has.
 * `version=3` asks for schedules in a filing's own bands too, and for the
 * schedules a newer debt-free 10-K superseded under history; servers before
 * it answer version 2 or 1.
 */
export function cloudDebtMaturitiesPath(symbol: string, listing: IssuerListingParams = {}): string {
  const abroad = listingAbroad(symbol, listing.exchange, listing.name);
  return queryPath("/cloud/debt-maturities", { symbol: abroad?.symbol ?? symbol, ...listingAbroadParams(abroad), version: "3" });
}

export type CloudSearchParams = {
  query: string;
  tickers?: readonly string[];
  docTypes?: readonly CloudSearchDocType[];
  sources?: readonly string[];
  /** Inclusive ISO date or timestamp bounds on `publishedAt`. */
  from?: string;
  to?: string;
  sort?: CloudSearchSort;
  limit?: number;
  offset?: number;
  /** Set false to skip the total-count pass when only the top hits are shown. */
  count?: boolean;
  /** One row per source document instead of one per matching chunk. */
  distinct?: boolean;
};
