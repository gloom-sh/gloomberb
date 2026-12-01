import type { IssuerListings } from "../types/issuer-listings";
import { canonicalExchange, parsePublicTickerKey } from "../utils/exchanges";
import { hongKongListingCode, listingSuffixCandidate } from "../sources/listing-symbols";
import { pricesTimingNote, type PairPriceInput } from "./depositary-pair";

/**
 * A Chinese issuer's onshore and offshore share classes: its A shares in
 * Shanghai or Shenzhen (CNY), its H shares in Hong Kong (HKD), and, where
 * listed on CEINEX in Frankfurt, its D shares (EUR, such as Haier Smart
 * Home's 690D:XETRA beside 6690:HKEX and 600690:SSE). Each class carries the
 * same underlying economic claim per share, so comparing their prices at FX
 * spot gives the A/H and D-share discounts desks quote.
 */
export interface AhPair {
  /** The H share line (`1088:HKEX`), or null if an A+D issuer has no H line. */
  h: string | null;
  /** The A share line (`600690:SSE`). */
  a: string;
  /** The CEINEX D share line in Frankfurt (`690D:XETRA`), when listed. */
  d: string | null;
}

const A_SHARE_VENUES = new Set(["SSE", "SZSE"]);

/**
 * A listing of the company universe as a key: `1088:HKEX`, `601088:SSE`. A
 * Hong Kong code in the five digits HKEX writes it in (`01211`, as a ticker
 * may be saved) is the four-digit line the company universe lists (`1211`).
 */
function listingKey(line: { symbol: string; exchange: string }): string {
  const { symbol, exchange } = parsePublicTickerKey(line.symbol);
  const venue = canonicalExchange(exchange ?? line.exchange);
  const code = venue === "HKEX" && /^0\d{4}$/.test(symbol) ? symbol.slice(1) : symbol;
  return `${hongKongListingCode(code, venue)}:${venue}`;
}

/**
 * The A, H, and optional CEINEX D share lines of a Chinese issuer in Gloom
 * Cloud's company universe: one A-share line in Shanghai or Shenzhen paired
 * with an H-share line in Hong Kong, a D-share line on Xetra, or both. Null
 * for any other company or when a venue has more than one line.
 */
export function ahPairOf(issuer: Pick<IssuerListings, "listings"> | null | undefined): AhPair | null {
  const lines = issuer?.listings ?? [];
  const h = lines.filter((line) => canonicalExchange(line.exchange) === "HKEX");
  const a = lines.filter((line) => A_SHARE_VENUES.has(canonicalExchange(line.exchange)));
  const d = lines.filter((line) => canonicalExchange(line.exchange) === "XETRA");
  if (a.length !== 1 || h.length > 1 || d.length > 1) return null;
  if (h.length === 0 && d.length === 0) return null;
  return {
    a: listingKey(a[0]!),
    h: h.length === 1 ? listingKey(h[0]!) : null,
    d: d.length === 1 ? listingKey(d[0]!) : null,
  };
}

/**
 * A listing as the pair writes its lines: `1088:HKEX` for 1088 on HKEX,
 * `1088.HK` or `1088:HKEX`, the venue read from the key, a vendor's suffix or
 * `exchange`.
 */
export function ahListingKey(symbol: string, exchange?: string | null): string {
  const parsed = parsePublicTickerKey(symbol);
  const suffixed = parsed.exchange ? null : listingSuffixCandidate(parsed.symbol);
  return listingKey({ symbol: suffixed?.symbol ?? parsed.symbol, exchange: canonicalExchange(parsed.exchange ?? suffixed?.exchange ?? exchange ?? "") });
}

/** Venues whose own lists state a line's board lot, which the company universe serves with its listings. */
const BOARD_LOT_VENUES: ReadonlySet<string> = new Set(["HKEX", "SGX"]);

/** Whether a listing trades on a venue that states its board lot (`BOARD_LOT_VENUES`), so its company's listings are worth reading for it. */
export function statesBoardLot(symbol: string | null | undefined, exchange?: string | null): boolean {
  return !!symbol && BOARD_LOT_VENUES.has(parsePublicTickerKey(ahListingKey(symbol, exchange)).exchange ?? "");
}

/**
 * The shares one lot of a listing trades in, as its company's listings carry
 * it: 500 for Zijin Mining's 2899:HKEX, 400 for HSBC's 0005:HKEX. Null where
 * the listing is not among them or its lot is not a positive whole number.
 */
export function listingBoardLot(issuer: Pick<IssuerListings, "listings"> | null | undefined, symbol: string, exchange?: string | null): number | null {
  const key = ahListingKey(symbol, exchange);
  const lot = issuer?.listings.find((line) => listingKey(line) === key)?.boardLot;
  return typeof lot === "number" && Number.isSafeInteger(lot) && lot > 0 ? lot : null;
}

/** Which share class of the issuer a listing is (`ahListingKey`); null for none. */
export function ahPairSide(pair: AhPair, symbol: string, exchange?: string | null): "h" | "a" | "d" | null {
  const key = ahListingKey(symbol, exchange);
  if (pair.h && key === pair.h) return "h";
  if (key === pair.a) return "a";
  if (pair.d && key === pair.d) return "d";
  return null;
}

/** Cross FX spot rate (quote units per base unit), derived from each currency's USD value, and when it was read. */
export interface AhSpot {
  rate: number;
  observedAt: number | null;
}

/**
 * Cross rate (`quote` units per 1 `base` unit) from each currency's US dollar
 * value (dollars per unit), dated by the older of the two reads. Null without
 * both positive rates.
 */
export function ahSpotFromUsdValues(
  base: { rate: number | null | undefined; asOf?: number | null } | null | undefined,
  quote: { rate: number | null | undefined; asOf?: number | null } | null | undefined,
): AhSpot | null {
  const baseUsd = base?.rate;
  const quoteUsd = quote?.rate;
  if (baseUsd == null || quoteUsd == null || !(baseUsd > 0) || !(quoteUsd > 0) || !Number.isFinite(baseUsd / quoteUsd)) return null;
  const times = [base?.asOf, quote?.asOf].filter((time): time is number => time != null && Number.isFinite(time));
  return { rate: baseUsd / quoteUsd, observedAt: times.length === 2 ? Math.min(...times) : null };
}

export interface AhComparison {
  h: PairPriceInput;
  a: PairPriceInput;
  spot: AhSpot | null;
  /** The A price in Hong Kong dollars at spot. */
  aInHkd: number | null;
  /** The H price over the A price at spot, in percent: H / (A × spot) - 1. */
  premiumPercent: number | null;
  /** Said when the two prices were not set together; null when they were. */
  timingNote: string | null;
}

/** The comparison, or null without both prices, each in its own currency (HKD and CNY). */
export function compareAhPair(h: PairPriceInput | null, a: PairPriceInput | null, spot: AhSpot | null, now = Date.now()): AhComparison | null {
  if (!h || !a || h.currency !== "HKD" || a.currency !== "CNY") return null;
  const aInHkd = spot ? a.price * spot.rate : null;
  const premiumPercent = aInHkd != null && aInHkd > 0 ? (h.price / aInHkd - 1) * 100 : null;
  return { h, a, spot, aInHkd, premiumPercent, timingNote: pricesTimingNote(a, h, now) };
}

export interface DShareComparison {
  d: PairPriceInput;
  a: PairPriceInput;
  h: PairPriceInput | null;
  eurCny: AhSpot | null;
  eurHkd: AhSpot | null;
  /** The D price in yuan at spot: D × EUR/CNY. */
  dInCny: number | null;
  /** The D price over the A price at spot, in percent: (D × EUR/CNY) / A - 1. */
  vsAPercent: number | null;
  /** The D price in Hong Kong dollars at spot: D × EUR/HKD. */
  dInHkd: number | null;
  /** The D price over the H price at spot, in percent: (D × EUR/HKD) / H - 1. */
  vsHPercent: number | null;
  /** Said when the D and A prices were not set together; null when they were. */
  timingNote: string | null;
}

/** Compares a Frankfurt CEINEX D share (EUR) against its mainland A share (CNY) and optional H share (HKD) at spot. */
export function compareDSharePair(
  d: PairPriceInput | null,
  a: PairPriceInput | null,
  h: PairPriceInput | null,
  spots: { eurCny: AhSpot | null; eurHkd: AhSpot | null },
  now = Date.now(),
): DShareComparison | null {
  if (!d || !a || d.currency !== "EUR" || a.currency !== "CNY") return null;
  const hLeg = h && h.currency === "HKD" ? h : null;
  const dInCny = spots.eurCny ? d.price * spots.eurCny.rate : null;
  const vsAPercent = dInCny != null && a.price > 0 ? (dInCny / a.price - 1) * 100 : null;
  const dInHkd = hLeg && spots.eurHkd ? d.price * spots.eurHkd.rate : null;
  const vsHPercent = dInHkd != null && hLeg && hLeg.price > 0 ? (dInHkd / hLeg.price - 1) * 100 : null;
  return {
    d,
    a,
    h: hLeg,
    eurCny: spots.eurCny,
    eurHkd: hLeg ? spots.eurHkd : null,
    dInCny,
    vsAPercent,
    dInHkd,
    vsHPercent,
    timingNote: pricesTimingNote(a, d, now),
  };
}

/** `CNY/HKD`: Hong Kong dollars a yuan, as `fx` names the pair. */
export const AH_SPOT_LABEL = "CNY/HKD";
/** `EUR/CNY`: yuan per euro. */
export const D_A_SPOT_LABEL = "EUR/CNY";
/** `EUR/HKD`: Hong Kong dollars per euro. */
export const D_H_SPOT_LABEL = "EUR/HKD";
