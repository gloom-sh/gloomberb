import { useCallback } from "react";
import { ratioCount } from "../../../../../market-data/depositary-pair";
import { useAsyncResource } from "../../../../../react/async-resource";
import { hongKongListingCode, listingSuffixCandidate } from "../../../../../sources/listing-symbols";
import { resolveTickerInstrumentKind } from "../../../../../tickers/instrument-kind";
import type { TickerFinancials } from "../../../../../types/financials";
import type { IssuerListing, IssuerListings } from "../../../../../types/issuer-listings";
import type { TickerRecord } from "../../../../../types/ticker";
import {
  canonicalExchange,
  displayTickerKey,
  isUsEquityExchange,
  isUsListingExchange,
  isUsOtcVenue,
  parsePublicTickerKey,
} from "../../../../../utils/exchanges";
import { useAssetData } from "../../../../runtime";
import type { StatField } from "./types";

/** Listings shown before folding behind an expand row, so mega-caps stay compact in DES. */
export const DEFAULT_VISIBLE_OTHER_LISTINGS = 6;

const A_SHARE_VENUES = new Set(["SSE", "SZSE"]);
const REGIONAL_GERMAN_VENUES = new Set(["XSTU", "XDUS", "MUNICH", "XHAM", "HANOVER", "XBER"]);
const MAJOR_EUROPEAN_VENUES = new Set(["XETRA", "FWB2"]);
const MAJOR_RECEIPT_VENUES = new Set(["NYSE", "NASDAQ", "AMEX", "LSE"]);
const MAJOR_GLOBAL_VENUES = new Set([
  "HKEX", "SSE", "SZSE", "LSE", "NYSE", "NASDAQ", "AMEX", "JPX", "KRX", "KOSDAQ",
  "TWSE", "TPEX", "SGX", "ASX", "TSX", "AMS", "EPA", "SWX", "BIT", "MCE", "VIE",
  "SFB", "HEL", "CPH", "OSL", "NSE", "BSE", "B3", "BMV", "JSE", "TASE", "TADAWUL",
]);

/** Short venue labels that fit inside DES's 12-cell stat label column without clipping. */
const VENUE_LABELS: Readonly<Record<string, string>> = {
  NYSE: "NYSE",
  NASDAQ: "NASDAQ",
  AMEX: "NYSE Amer",
  ARCA: "NYSE Arca",
  BATS: "Cboe BZX",
  IEX: "IEX",
  TXSE: "TXSE",
  OTC: "OTC",
  LSE: "London",
  HKEX: "Hong Kong",
  SSE: "Shanghai",
  SZSE: "Shenzhen",
  BJSE: "Beijing",
  JPX: "Tokyo",
  KRX: "Korea",
  KOSDAQ: "KOSDAQ",
  TWSE: "Taiwan",
  TPEX: "Taipei",
  SGX: "Singapore",
  ASX: "Sydney",
  NZX: "New Zealand",
  TSX: "Toronto",
  TSXV: "TSX Venture",
  CSE: "CSE",
  NEO: "Cboe Canada",
  FWB2: "Frankfurt",
  XETRA: "Xetra",
  XSTU: "Stuttgart",
  XDUS: "Düsseldorf",
  MUNICH: "Munich",
  XHAM: "Hamburg",
  HANOVER: "Hanover",
  XBER: "Berlin",
  AMS: "Amsterdam",
  EPA: "Paris",
  BRU: "Brussels",
  LIS: "Lisbon",
  BIT: "Milan",
  MCE: "Madrid",
  SWX: "Zurich",
  VIE: "Vienna",
  SFB: "Stockholm",
  HEL: "Helsinki",
  CPH: "Copenhagen",
  OSL: "Oslo",
  WSE: "Warsaw",
  PSE: "Prague",
  BIST: "Istanbul",
  B3: "Sao Paulo",
  BMV: "Mexico",
  BYMA: "Buenos Aires",
  JSE: "Johannesburg",
  TASE: "Tel Aviv",
  TADAWUL: "Saudi",
  NSE: "India NSE",
  BSE: "India BSE",
  SET: "Thailand",
  JAKARTA: "Jakarta",
  BURSAMY: "Malaysia",
  XPHS: "Manila",
  HOSE: "Ho Chi Minh",
  HNX: "Hanoi",
};

/** Whether a ticker is an equity-like listing worth querying related company listings for. */
function shouldReadOtherListings(
  ticker: Pick<TickerRecord, "metadata"> | null | undefined,
  financials: Pick<TickerFinancials, "quote" | "profile"> | null | undefined,
  onContract: boolean,
): boolean {
  if (!ticker || onContract) return false;
  const kind = resolveTickerInstrumentKind(ticker, financials);
  return kind === "equity";
}

/** Normalized key used to match and deduplicate a listing across spellings (`0005.HK`, `5:HKEX`, `00005:HKEX`, `HSBC:NYSE`). */
function normalizedListingId(symbol: string, exchange?: string | null): string {
  const parsed = parsePublicTickerKey(symbol);
  const suffixed = parsed.exchange ? null : listingSuffixCandidate(parsed.symbol);
  const rawCode = suffixed?.symbol ?? parsed.symbol;
  const venue = canonicalExchange(parsed.exchange ?? suffixed?.exchange ?? exchange ?? "");
  const code = venue === "HKEX" && /^0\d{4}$/.test(rawCode) ? rawCode.slice(1) : rawCode;
  const hkNormalized = hongKongListingCode(code, venue);
  const normalizedCode = isUsEquityExchange(venue) ? hkNormalized.replace(/[-/]/g, ".") : hkNormalized;
  if (isUsListingExchange(venue)) return normalizedCode;
  if (isUsOtcVenue(venue)) return `${normalizedCode}:OTC`;
  return venue ? `${normalizedCode}:${venue}` : normalizedCode;
}

/** Ticker key as shown and opened in DES (`HSBC` on US exchanges, `HSBA:LSE`, `0005:HKEX`, `HBC1:FWB2`, `TCEHY:OTC`). */
export function otherListingOpenKey(line: Pick<IssuerListing, "symbol" | "exchange">): string {
  const parsed = parsePublicTickerKey(line.symbol);
  const venue = canonicalExchange(parsed.exchange ?? line.exchange);
  const code = hongKongListingCode(parsed.symbol, venue);
  if (isUsListingExchange(venue)) return code;
  if (isUsOtcVenue(venue)) return `${code}:OTC`;
  return displayTickerKey(venue ? `${code}:${venue}` : code);
}

/** Short human-readable venue name for DES's label column. */
export function otherListingVenueLabel(exchange: string): string {
  const venue = canonicalExchange(exchange);
  if (isUsOtcVenue(venue)) return "OTC";
  return VENUE_LABELS[venue] ?? venue;
}

/** Formats a verified receipt conversion ratio: `1:5` for 5 shares per ADR, `20:1` for 20 CEDEARs per share. */
export function formatReceiptRatio(sharesPerReceipt: number): string | null {
  if (!Number.isFinite(sharesPerReceipt) || sharesPerReceipt <= 0) return null;
  if (sharesPerReceipt >= 1) return `1:${ratioCount(sharesPerReceipt)}`;
  return `${ratioCount(1 / sharesPerReceipt)}:1`;
}

function receiptKindLabel(exchange: string): string {
  const venue = canonicalExchange(exchange);
  if (venue === "BYMA") return "CEDEAR";
  if (isUsEquityExchange(venue)) return "ADR";
  return "GDR";
}

/** Factual, non-guessed role text for an alternate listing beside its ticker. */
function otherListingDetail(
  line: IssuerListing,
  own: IssuerListing | null,
  hasAhStructure: boolean,
): string | [string, string] | undefined {
  const venue = canonicalExchange(line.exchange);
  const ratio = line.sharesPerReceipt != null ? formatReceiptRatio(line.sharesPerReceipt) : null;

  if (line.depositary || line.underlyingIsin || ratio) {
    const kind = receiptKindLabel(venue);
    const sameUnderlying = !!(own?.isin && line.underlyingIsin && line.underlyingIsin === own.isin)
      || !!(own?.underlyingIsin && line.underlyingIsin && line.underlyingIsin === own.underlyingIsin);
    const differentClassReceipt = !!(
      own
      && !own.depositary
      && own.isin
      && line.underlyingIsin
      && line.underlyingIsin !== own.isin
    );
    if (ratio) {
      return differentClassReceipt
        ? [`${kind} ${ratio} · other class`, `${kind} ${ratio}`]
        : [`${kind} ${ratio}`, ratio];
    }
    if (differentClassReceipt) return [`${kind} · other class`, kind];
    if (sameUnderlying || line.depositary) return kind;
  }

  const isAShare = A_SHARE_VENUES.has(venue);
  const isHShare = venue === "HKEX";

  if (line.primary) {
    if (hasAhStructure && isAShare) return ["Primary · A share", "Primary"];
    if (hasAhStructure && isHShare) return ["Primary · H share", "Primary"];
    return "Primary";
  }

  if (hasAhStructure && isAShare) return "A share";
  if (hasAhStructure && isHShare) return "H share";

  if (own?.underlyingIsin && line.isin && line.isin === own.underlyingIsin) {
    return "Underlying";
  }

  if (own && !own.depositary && own.isin && line.isin) {
    return line.isin === own.isin ? "Same class" : "Other class";
  }

  return undefined;
}

function listingPriorityTier(line: IssuerListing): number {
  const venue = canonicalExchange(line.exchange);
  if (line.primary) return 0;
  if (!line.depositary && !line.directoryOnly && !isUsOtcVenue(venue)) return 1;
  if (line.depositary && MAJOR_RECEIPT_VENUES.has(venue)) return 2;
  if (isUsOtcVenue(venue)) return 3;
  if (MAJOR_EUROPEAN_VENUES.has(venue)) return 4;
  if (!line.depositary && MAJOR_GLOBAL_VENUES.has(venue)) return 5;
  if (REGIONAL_GERMAN_VENUES.has(venue) || venue === "BYMA") return 7;
  return 6;
}

export interface OtherListingItem {
  key: string;
  venueLabel: string;
  exchange: string;
  detail?: string | [string, string];
  listing: IssuerListing;
}

/**
 * Filters out the currently viewed listing, deduplicates by canonical key, and
 * sorts the remaining company listings from primary / core venues down to
 * secondary regional markets and certificates.
 */
export function buildOtherListingItems(
  issuer: IssuerListings | null | undefined,
  currentSymbol: string,
  currentExchange?: string | null,
): OtherListingItem[] {
  const rawLines = issuer?.listings ?? [];
  if (rawLines.length < 2) return [];

  const ownIds = new Set<string>([normalizedListingId(currentSymbol, currentExchange)]);
  if (issuer?.requestedSymbol) ownIds.add(normalizedListingId(issuer.requestedSymbol));

  const own = rawLines.find((line) => ownIds.has(normalizedListingId(line.symbol, line.exchange))) ?? null;
  if (own) ownIds.add(normalizedListingId(own.symbol, own.exchange));

  const hasH = rawLines.some((line) => canonicalExchange(line.exchange) === "HKEX");
  const hasA = rawLines.some((line) => A_SHARE_VENUES.has(canonicalExchange(line.exchange)));
  const hasAhStructure = hasH && hasA;

  const seen = new Set<string>(ownIds);
  const others: IssuerListing[] = [];
  for (const line of rawLines) {
    const id = normalizedListingId(line.symbol, line.exchange);
    if (seen.has(id)) continue;
    seen.add(id);
    others.push(line);
  }
  if (others.length === 0) return [];

  const targetIsin = own?.underlyingIsin ?? own?.isin ?? null;
  others.sort((left, right) => {
    const tierDiff = listingPriorityTier(left) - listingPriorityTier(right);
    if (tierDiff !== 0) return tierDiff;
    const leftSameIsin = targetIsin ? Number((left.underlyingIsin ?? left.isin) === targetIsin) : 0;
    const rightSameIsin = targetIsin ? Number((right.underlyingIsin ?? right.isin) === targetIsin) : 0;
    if (leftSameIsin !== rightSameIsin) return rightSameIsin - leftSameIsin;
    const dirDiff = Number(Boolean(left.directoryOnly)) - Number(Boolean(right.directoryOnly));
    if (dirDiff !== 0) return dirDiff;
    return otherListingOpenKey(left).localeCompare(otherListingOpenKey(right));
  });

  return others.map((listing) => ({
    key: otherListingOpenKey(listing),
    venueLabel: otherListingVenueLabel(listing.exchange),
    exchange: canonicalExchange(listing.exchange),
    detail: otherListingDetail(listing, own, hasAhStructure),
    listing,
  }));
}

/** Converts sorted other-listing items into clickable DES FundamentalsGrid fields. */
export function otherListingsToStatFields(items: readonly OtherListingItem[]): StatField[] {
  return items.map((item) => ({
    label: item.venueLabel,
    value: item.key,
    ...(item.detail ? { detail: item.detail } : {}),
    opens: item.key,
  }));
}

/**
 * Loads every verified trading line of the current equity's issuer from Gloom
 * Cloud (`getIssuerListings(..., { related: true })`), excluding the line open
 * right now. Returns an empty list for non-equities, single-venue issuers, or
 * while loading.
 */
export function useOtherListings(
  ticker: Pick<TickerRecord, "metadata"> | null | undefined,
  financials: Pick<TickerFinancials, "quote" | "profile"> | null | undefined,
  onContract: boolean,
): OtherListingItem[] {
  const dataProvider = useAssetData();
  const symbol = ticker?.metadata.ticker ?? null;
  const exchange = ticker?.metadata.exchange || financials?.quote?.listingExchangeName || "";
  const reads = shouldReadOtherListings(ticker, financials, onContract) && !!symbol && !!dataProvider?.getIssuerListings;
  const loader = useCallback(
    () => dataProvider!.getIssuerListings!(symbol!, exchange || undefined, { related: true }),
    [dataProvider, exchange, symbol],
  );
  const resource = useAsyncResource(reads ? loader : null);
  if (!reads || !symbol || !resource.data) return [];
  return buildOtherListingItems(resource.data, symbol, exchange);
}
