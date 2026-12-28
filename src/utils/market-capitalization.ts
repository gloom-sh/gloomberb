import type { Fundamentals, Quote, SplitShareBasis } from "../types/financials";
import { formatCompact, formatNumber } from "./format";
import { getLanguage } from "../i18n";
import { formatReaderSeconds, parseInstant } from "./utc-time";

const compact = (value: number) => formatCompact(value, { locale: getLanguage() });

export interface MarketCapitalization {
  value: number;
  currency: string;
  provenance: {
    kind: "quote" | "fundamentals";
    source?: string;
    retrievedAt?: string;
    stale?: boolean;
  };
}

function usableValue(value: number | undefined): value is number {
  return value != null && Number.isFinite(value) && value >= 0;
}

function explicitCurrency(currency: string | undefined): currency is string {
  return currency != null && /^[A-Z]{3}$/.test(currency);
}

/** What every view says for a cap Gloom Cloud withheld, in the words its screener uses. */
const WITHHELD_MARKET_CAP: Record<NonNullable<Fundamentals["marketCapUnavailable"]>, { gap: string; note: string }> = {
  "receipt-priced-as-ordinary": {
    gap: "receipt, no ratio",
    note: "No market cap: a depositary receipt with no known ratio, whose source's cap is the receipt price x the company's ordinary shares.",
  },
};

/** Why a listing has no market cap when Gloom Cloud withheld it: `gap` for a cell, `note` for a line under a report. */
export function withheldMarketCap(
  fundamentals: Pick<Fundamentals, "unavailableFields" | "marketCapUnavailable" | "adrRatio"> | undefined,
): { gap: string; note: string } | null {
  if (!fundamentals?.unavailableFields?.includes("marketCap")) return null;
  if (
    fundamentals.marketCapUnavailable === "receipt-priced-as-ordinary" &&
    fundamentals.adrRatio != null &&
    Number.isFinite(fundamentals.adrRatio) &&
    fundamentals.adrRatio > 0
  ) {
    return {
      gap: "cap on ordinaries",
      note: "No market cap: the source's cap is the receipt price x the company's ordinary shares.",
    };
  }
  const reason = fundamentals.marketCapUnavailable ? WITHHELD_MARKET_CAP[fundamentals.marketCapUnavailable] : undefined;
  return reason ?? { gap: "withheld", note: "No market cap: Gloom Cloud withheld it." };
}

/**
 * A lightweight quote can omit capitalization without invalidating the snapshot. A cap Gloom Cloud withheld
 * (withheldMarketCap) is none, the quote's included.
 */
export function selectMarketCapitalization(
  quote: Quote | undefined,
  fundamentals: Fundamentals | undefined,
): MarketCapitalization | null {
  if (withheldMarketCap(fundamentals)) return null;
  if (usableValue(quote?.marketCap) && explicitCurrency(quote?.currency)) {
    return { value: quote.marketCap, currency: quote.currency,
      provenance: { kind: "quote", source: quote.providerId } };
  }
  if (!usableValue(fundamentals?.marketCap) || !explicitCurrency(fundamentals?.marketCapCurrency)) return null;
  return { value: fundamentals.marketCap, currency: fundamentals.marketCapCurrency,
    provenance: { kind: "fundamentals", source: fundamentals.source,
      retrievedAt: fundamentals.fetchedAt, stale: fundamentals.stale } };
}

export function describeFundamentalMarketCap(provenance: MarketCapitalization["provenance"]): string {
  const source = provenance.source ?? "source unavailable";
  const parsed = provenance.retrievedAt ? parseInstant(provenance.retrievedAt) : NaN;
  const retrieval = Number.isFinite(parsed)
    ? `retrieved ${formatReaderSeconds(parsed)}`
    : "retrieval time unavailable";
  return `${source} fundamentals, ${retrieval}${provenance.stale ? ", stale" : ""}; valuation date unavailable`;
}

export function convertMarketCapitalization(
  value: number | null,
  currency: string | null,
  baseCurrency: string,
  rates: ReadonlyMap<string, number>,
): number | null {
  if (value == null || !Number.isFinite(value) || !currency) return null;
  if (currency === baseCurrency) return value;
  const fromRate = currency === "USD" ? 1 : rates.get(currency);
  const toRate = baseCurrency === "USD" ? 1 : rates.get(baseCurrency);
  if (fromRate == null || toRate == null || !Number.isFinite(fromRate) || !Number.isFinite(toRate) || fromRate <= 0 || toRate <= 0) return null;
  return value * fromRate / toRate;
}

/**
 * A capitalization a list can print. A venue that prices a contract rather than a company (a crypto-venue Brent
 * line) reports 0 for it, which is no capitalization: null, so it reads as none.
 */
export function listedMarketCapitalization(value: number | null): number | null {
  return value != null && Number.isFinite(value) && value > 0 ? value : null;
}

/** Within this a provider's cap is the share count times the price at another moment, and is not worth a note. */
const SHARE_COUNT_TOLERANCE = 0.02;
/**
 * How far a provider's cap may sit from the share count times the price and
 * still be on that count, off by price timing or a recent issuance (EVN:ASX,
 * 3% in October 2026). Past it the count is not the cap's: one class's count
 * beside an all-class cap (NRDY).
 */
const SHARE_BASIS_LIMIT = 0.1;

/** A market cap a view shows, and how it stands against the share count shown beside it. */
export interface ViewMarketCapitalization extends MarketCapitalization {
  /** Set when the cap shown is `shares` x `price` and the provider's sat more than 2% (and at most 10%) from it. */
  computed?: { shares: number; price: number; providerValue: number };
  /** Set when the provider's cap, shown, sits more than 10% from `shares` x `price`: the count is not the cap's. */
  otherBasis?: { shares: number; price: number; product: number };
  /** Set when a recent split put the share count and cap on the basis the listing trades on, with the count shown. */
  split?: SplitShareBasis & { shares?: number };
}

const positiveFinite = (value: number | null | undefined): value is number => value != null && Number.isFinite(value) && value > 0;

/**
 * The one market cap a view shows, so RV, `valuation` and EQS agree:
 * the share count shown times the price, the provider's figure only as a
 * noted fallback. The product stands while the provider's sits within 10% of
 * it, named in the note when more than 2% off (price timing, a recent
 * issuance); past 10% the count shown is not the cap's (one class's beside
 * an all-class cap), and the provider's is shown with a note saying the two
 * do not tie. `price` is the price the view measures at (the regular
 * session's); without a count or a price in the cap's currency the
 * provider's stands. Gloom Cloud's screener and earnings board apply the
 * same rule (sharesTimesLast in the server's market-cap-basis.ts).
 */
export function viewMarketCapitalization(
  quote: Quote | undefined,
  fundamentals: Fundamentals | undefined,
  price: number | null | undefined = quote?.price,
): ViewMarketCapitalization | null {
  const capitalization = viewCapitalization(quote, fundamentals, price);
  const split = fundamentals?.splitShareBasis;
  return capitalization && split
    ? { ...capitalization, split: { ...split, shares: fundamentals?.sharesOutstanding } }
    : capitalization;
}

function viewCapitalization(
  quote: Quote | undefined,
  fundamentals: Fundamentals | undefined,
  price: number | null | undefined,
): ViewMarketCapitalization | null {
  const selected = selectMarketCapitalization(quote, fundamentals);
  const shares = fundamentals?.sharesOutstanding;
  if (!selected || !(selected.value > 0) || selected.currency !== quote?.currency) return selected;
  if (!positiveFinite(shares) || !positiveFinite(price)) return selected;
  // In whole units, as caps are served.
  const product = Math.round(shares * price);
  const gap = Math.abs(selected.value - product);
  if (gap > SHARE_BASIS_LIMIT * product) return { ...selected, otherBasis: { shares, price, product } };
  return {
    value: product,
    currency: selected.currency,
    // Priced at the quote, whichever block the provider's figure came from.
    provenance: { kind: "quote", source: quote.providerId },
    ...(gap > SHARE_COUNT_TOLERANCE * product ? { computed: { shares, price, providerValue: selected.value } } : {}),
  };
}

/** "1-for-15 reverse split" for a price factor of 15, "10-for-1 split" for 0.1. */
function splitRatio(priceFactor: number): string {
  const ratio = (value: number) => String(Number(value.toPrecision(4)));
  return priceFactor >= 1 ? `1-for-${ratio(priceFactor)} reverse split` : `${ratio(1 / priceFactor)}-for-1 split`;
}

/**
 * What a view says when a recent split moved the share count shown:
 * - a filed count: "12.77M shares: 191.61M filed 2026-07-31, adjusted for the 1-for-15 reverse split on 2026-08-19."
 * - the provider's cap: "Provider's market cap; its 2.46B share count predates the 10-for-1 split on 2024-06-10."
 */
function splitShareCountNote(split: SplitShareBasis & { shares?: number }): string {
  const ratio = splitRatio(split.priceFactor);
  if (split.method === "provider_cap") {
    return `Provider's market cap; its ${compact(split.reportedShares)} share count predates the ${ratio} on ${split.exDate}.`;
  }
  const shown = positiveFinite(split.shares) ? `${compact(split.shares)} shares: ` : "";
  const filed = split.reportedAsOf ? ` filed ${split.reportedAsOf}` : " filed";
  return `${shown}${compact(split.reportedShares)}${filed}, adjusted for the ${ratio} on ${split.exDate}.`;
}

/**
 * What a view says when its market cap and the share count shown beside it are not the provider's cap alone:
 * - the product shown: "Market cap 23.69B AUD is the 1.99B shares shown x 11.93 AUD; the provider's is 24.40B AUD."
 * - the provider's shown, on another count: "Market cap 79.11M USD is the provider's and does not rest on the
 *   72.23M shares shown (x 0.7133 USD = 51.52M)."
 * A recent split that moved the count is said first (splitShareCountNote).
 * Undefined when the provider's cap ties with the count and no split moved it.
 */
export function marketCapBasisNote(capitalization: ViewMarketCapitalization | null): string | undefined {
  if (!capitalization) return undefined;
  const { split } = capitalization;
  const splitNote = split ? splitShareCountNote(split) : undefined;
  const basisNote = shareBasisNote(capitalization);
  return splitNote && basisNote ? `${splitNote} ${basisNote}` : splitNote ?? basisNote;
}

function shareBasisNote(capitalization: ViewMarketCapitalization): string | undefined {
  const { currency, computed, otherBasis } = capitalization;
  const priced = (price: number) => `${formatNumber(price, price < 1 ? 4 : 2)} ${currency}`;
  if (computed) {
    return `Market cap ${compact(capitalization.value)} ${currency} is the ${compact(computed.shares)} shares shown x ${priced(computed.price)}; the provider's is ${compact(computed.providerValue)} ${currency}.`;
  }
  if (otherBasis) {
    return `Market cap ${compact(capitalization.value)} ${currency} is the provider's and does not rest on the ${compact(otherBasis.shares)} shares shown (x ${priced(otherBasis.price)} = ${compact(otherBasis.product)}).`;
  }
  return undefined;
}
