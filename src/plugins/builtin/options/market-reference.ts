import { MISSING_VALUE } from "../../../utils/format";
import type { OptionContract } from "../../../types/financials";
import { formatMarketPrice, stablePriceFractionDigits } from "../../../market-data/market/format";
import { formatExpDate } from "../../../utils/options";

/** A saved contract observation, never a claim that its prices are executable. */
export type OptionMarketReference = Pick<OptionContract,
  "contractSymbol" | "expiration" | "currency" | "bid" | "ask" | "lastPrice" | "lastTradeDate" | "lastUpdated"> & { lastStale?: boolean };

export function isStaleOptionLast(contract: Pick<OptionContract, "lastPrice" | "bid" | "ask" | "volume">): boolean {
  const { lastPrice, bid, ask, volume } = contract;
  if (volume !== 0 || !(lastPrice > 0 && bid > 0 && ask >= bid)) return false;
  const tolerance = Math.max(ask - bid, 0.02);
  return lastPrice < bid - tolerance || lastPrice > ask + tolerance;
}

export function optionMarketReference(value: unknown): OptionMarketReference | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.contractSymbol !== "string" || !raw.contractSymbol.trim()
    || typeof raw.expiration !== "number" || !Number.isFinite(raw.expiration)
    || raw.expiration <= 0 || !Number.isFinite(new Date(raw.expiration * 1000).getTime())) return undefined;
  const number = (key: string): number => typeof raw[key] === "number" && Number.isFinite(raw[key]) && raw[key] >= 0
    ? raw[key] : 0;
  return {
    contractSymbol: raw.contractSymbol,
    expiration: raw.expiration,
    currency: typeof raw.currency === "string" ? raw.currency : "",
    bid: number("bid"), ask: number("ask"), lastPrice: number("lastPrice"), lastTradeDate: number("lastTradeDate"),
    ...(raw.lastStale === true || (raw.volume === 0 && isStaleOptionLast({ volume: 0, bid: number("bid"), ask: number("ask"), lastPrice: number("lastPrice") }))
      ? { lastStale: true } : {}),
    ...(number("lastUpdated") > 0 ? { lastUpdated: number("lastUpdated") } : {}),
  };
}

export function parseOptionMarketReference(value: string | undefined): OptionMarketReference | undefined {
  if (!value) return undefined;
  try { return optionMarketReference(JSON.parse(value)); } catch { /* Intentional ignore: a market reference that does not parse opens the contract without one. */ return undefined; }
}

function timestamp(milliseconds: number | undefined): string | null {
  if (!milliseconds || !Number.isFinite(milliseconds)) return null;
  const date = new Date(milliseconds);
  return Number.isFinite(date.getTime()) ? date.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC") : null;
}

const OPTION_PRICE_DIGITS = stablePriceFractionDigits({ assetCategory: "OPT" });

/**
 * A premium at the contract's fixed decimals whatever the quote, so a bid on a
 * whole dime prints 1.20 rather than 1.2 and streamed prices hold their width.
 * A cell too narrow drops grouping first, then decimals.
 */
export function formatOptionPrice(value: number, maxWidth?: number): string {
  return formatMarketPrice(value, { assetCategory: "OPT", fixedFractionDigits: OPTION_PRICE_DIGITS, maxWidth });
}

const price = (value: number) => Number.isFinite(value) && value > 0 ? formatOptionPrice(value) : MISSING_VALUE;

/**
 * The spread is the one quote fact the chain table cannot show: its columns
 * carry bid and ask separately, never the width between them. Callers format
 * it at their own density, so the arithmetic lives here only once.
 */
export type OptionSpread =
  | { kind: "two-sided"; spread: number; percentOfMid: number }
  | { kind: "crossed" | "one-sided" | "unavailable" };

export function optionSpread({ bid, ask }: Pick<OptionMarketReference, "bid" | "ask">): OptionSpread {
  if (bid > 0 && ask >= bid) {
    const spread = ask - bid;
    return { kind: "two-sided", spread: Number(spread.toPrecision(12)), percentOfMid: spread / ((bid + ask) / 2) * 100 };
  }
  if (bid > ask && ask > 0) return { kind: "crossed" };
  return { kind: bid > 0 || ask > 0 ? "one-sided" : "unavailable" };
}

/**
 * Providers send 0 for a side with no quote. A zero ask is never a real offer;
 * a zero bid is one (nobody pays for a far wing) unless the ask is missing too.
 */
export function optionQuoteSide(contract: Pick<OptionContract, "bid" | "ask">, side: "bid" | "ask"): number | null {
  const valid = (value: number) => Number.isFinite(value) && value > 0;
  if (side === "ask") return valid(contract.ask) ? contract.ask : null;
  return valid(contract.bid) || valid(contract.ask) ? contract.bid : null;
}

export function optionMarketReferenceLines(reference: OptionMarketReference): string[] {
  const { bid, ask } = reference;
  const spread = optionSpread(reference);
  const market = spread.kind === "two-sided"
    ? `spread ${formatOptionPrice(spread.spread)} (${spread.percentOfMid.toFixed(2)}% of mid)`
    : spread.kind === "crossed" ? "crossed quote; no midpoint"
      : spread.kind === "one-sided" ? "one-sided quote; no midpoint" : "bid/ask unavailable";
  const quoteTime = timestamp(reference.lastUpdated);
  const tradeTime = timestamp(reference.lastTradeDate * 1000);
  return [
    `${reference.contractSymbol} · ${reference.currency || "currency unknown"} · expires ${formatExpDate(reference.expiration)}`,
    `Bid ${price(bid)} · Ask ${price(ask)} · ${market}`,
    `Quote ${quoteTime ?? "time unavailable"} · Last ${reference.lastStale ? "stale" : price(reference.lastPrice)} · trade ${tradeTime ?? "time unavailable"}`,
  ];
}
