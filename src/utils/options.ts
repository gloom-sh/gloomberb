import type { OptionsRequest } from "../market-data/request-types";
import { isCoinWithoutOptions } from "../market-data/options-alternatives";
import type { BrokerContractRef } from "../types/instrument";
import type { TickerRecord } from "../types/ticker";
import { dayNeedsNoYear } from "./datetime-format";
import { parsePublicTickerKey } from "./exchanges";
import { listingAbroadVenue } from "./sec";

const MONTH_ABBREV = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * An expiry's day, `18 Dec 2026`, or `18 Dec` without its year. Chain timestamps encode an expiry calendar
 * date in UTC, not a local instant.
 */
export function formatExpDate(ts: number, { year = true }: { year?: boolean } = {}): string {
  const d = new Date(ts * 1000);
  const month = MONTH_ABBREV[d.getUTCMonth()] || String(d.getUTCMonth() + 1);
  return `${d.getUTCDate()} ${month}${year ? ` ${d.getUTCFullYear()}` : ""}`;
}

/** An expiry among others to pick or read down: `18 Dec`, `15 Jan`, with its year once it is about a year away (`17 Dec 2027`). */
export function formatExpDay(ts: number, now = Date.now()): string {
  return formatExpDate(ts, { year: !dayNeedsNoYear((ts * 1000 - now) / 86_400_000) });
}

/**
 * A strike as every options pane writes it: grouped, with every listed decimal (`82,000`, `82.5`). 15
 * significant digits keep every listed decimal but drop binary noise from computed strikes such as spot * 0.9.
 */
export function formatStrikeLabel(strike: number): string {
  return Number.isFinite(strike)
    ? strike.toLocaleString("en-US", { maximumSignificantDigits: 15 }) : "\u2014";
}

/** Parse IBKR option symbol like "UBER 260821C00090000" into components. */
export function parseOptionSymbol(symbol: string): { underlying: string; expTs: number; strike: number; side: "C" | "P" } | null {
  const m = symbol.match(/^(\S+)\s+(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/);
  if (!m) return null;
  const [, underlying, yy, mm, dd, side, rawStrike] = m;
  const strike = parseInt(rawStrike!, 10) / 1000;
  const year = 2000 + parseInt(yy!, 10);
  const month = parseInt(mm!, 10) - 1;
  const day = parseInt(dd!, 10);
  const expTs = Math.floor(Date.UTC(year, month, day) / 1000);
  return { underlying: underlying!, expTs, strike, side: side as "C" | "P" };
}

/** An option ticker's contract as a broker writes it ("UBER 260821C00090000") or as OCC does ("AAPL261218C00300000"). */
export function parseOptionTicker(symbol: string): ReturnType<typeof parseOptionSymbol> {
  const contract = parseOptionContract(symbol);
  if (!contract) return null;
  return { underlying: contract.underlying, expTs: Math.floor(Date.UTC(contract.year, contract.month - 1, contract.day) / 1000),
    strike: contract.strike, side: contract.side };
}

/**
 * One contract of a chain, on the broker that served it: the underlying's broker and profile, with the
 * expiry, side, strike and 100-share deliverable the symbol carries.
 */
export function chainOptionContract(contractSymbol: string, underlying: BrokerContractRef | null | undefined, currency: string): BrokerContractRef | null {
  const contract = parseOptionContract(contractSymbol);
  if (!contract || !underlying?.brokerId) return null;
  const pad = (value: number) => String(value).padStart(2, "0");
  return {
    brokerId: underlying.brokerId,
    ...(underlying.brokerInstanceId ? { brokerInstanceId: underlying.brokerInstanceId } : {}),
    symbol: contract.underlying,
    localSymbol: contractSymbol.trim().toUpperCase(),
    secType: "OPT",
    currency: currency || underlying.currency || "USD",
    lastTradeDateOrContractMonth: `${contract.year}${pad(contract.month)}${pad(contract.day)}`,
    right: contract.side,
    strike: contract.strike,
    multiplier: "100",
  };
}

/**
 * The OCC identity of an option contract, from its symbol or its fields,
 * however a broker writes the date or routes it; null for anything else.
 */
export function optionContractIdentity(contract: BrokerContractRef): string | null {
  if (contract.secType?.toUpperCase() !== "OPT" && contract.secType?.toUpperCase() !== "OPTION") return null;
  const parsed = parseOptionContract(contract.localSymbol ?? "") ?? parseOptionContract(contract.symbol);
  if (parsed) return `${parsed.underlying}|${parsed.year}${String(parsed.month).padStart(2, "0")}${String(parsed.day).padStart(2, "0")}|${parsed.side}|${parsed.strike}`;
  const date = contract.lastTradeDateOrContractMonth?.replace(/\D/g, "");
  if (!date || date.length !== 8 || !contract.right || contract.strike === undefined) return null;
  return `${contract.symbol.trim().toUpperCase()}|${date}|${contract.right}|${contract.strike}`;
}

/**
 * The indices whose option chains Gloom serves for certain, by the index's
 * symbol: the cash-settled US index chains (SPX and its mini XSP, NDX and
 * XND, RUT, RUI, OEX and XEO, DJX on a hundredth of the Dow, VIX). An index
 * another symbol names reads the chain of the one its options are listed on
 * (INDEX_OPTION_CHAIN_ALIASES). Any other index may have a chain or none
 * (^XAU has one, ^DJI none): the options path's own answer says which
 * (`asksIndexChain`).
 */
const INDEX_OPTION_CHAINS: ReadonlySet<string> = new Set([
  "^SPX", "^XSP", "^NDX", "^XND", "^RUT", "^RUI", "^OEX", "^XEO", "^DJX", "^VIX",
]);

/** ^GSPC is the S&P 500 under another symbol: its options are SPX's. The Dow (^DJI) is not DJX, which is a hundredth of it. */
const INDEX_OPTION_CHAIN_ALIASES: Readonly<Record<string, string>> = { "^GSPC": "^SPX" };

/** The symbol whose chain answers for `symbol`: ^SPX for ^GSPC, the symbol itself for anything else. */
export function optionsChainSymbol(symbol: string): string {
  return INDEX_OPTION_CHAIN_ALIASES[symbol.trim().toUpperCase()] ?? symbol;
}

/** An ICE US index level under its own code (the US Dollar Index, DX-Y.NYB), no `^` before it. */
const ICE_INDEX_CODE = /^[A-Z]{2}-Y\.[A-Z]+$/;

/**
 * Whether a view asks the options path before it offers Options for `symbol`:
 * an index (^SOX, ^XAU, ^DJI, DX-Y.NYB) whose chain is not one Gloom serves
 * for certain (INDEX_OPTION_CHAINS). A share, a fund or one of those indices
 * offers it at once.
 */
export function asksIndexChain(symbol: string): boolean {
  const index = symbol.trim().toUpperCase();
  return (index.startsWith("^") || ICE_INDEX_CODE.test(index)) && !INDEX_OPTION_CHAINS.has(optionsChainSymbol(index).toUpperCase());
}

export interface ResolvedOptionsTarget {
  isOptionTicker: boolean;
  parsedOption: ReturnType<typeof parseOptionSymbol>;
  effectiveTicker: string;
  effectiveExchange: string;
  instrument: BrokerContractRef | null;
  cacheKey: string;
}

function buildOptionsCacheKey(
  effectiveTicker: string,
  effectiveExchange: string,
  instrument: BrokerContractRef | null,
): string {
  return [
    effectiveTicker.trim().toUpperCase(),
    effectiveExchange.trim().toUpperCase(),
    instrument?.brokerInstanceId ?? "",
    instrument?.conId != null ? String(instrument.conId) : "",
  ].join("|");
}

const OPTION_ASSET_CATEGORIES = new Set(["OPT", "OPTION", "OPTIONS", "FOP"]);

export function resolveOptionsTarget(ticker: TickerRecord | null | undefined): ResolvedOptionsTarget | null {
  if (!ticker) return null;

  const category = ticker.metadata.assetCategory?.trim().toUpperCase() ?? "";
  const { symbol } = parsePublicTickerKey(ticker.metadata.ticker);
  const parsedSymbol = parseOptionTicker(symbol);
  const isOptionTicker = OPTION_ASSET_CATEGORIES.has(category) || (!category && parsedSymbol !== null);
  const parsedOption = isOptionTicker ? parsedSymbol : null;
  const underlying = parsedOption?.underlying ?? ticker.metadata.ticker;
  // An index under another symbol than its options' (^GSPC) reads their chain (^SPX), which no venue of its own names.
  const effectiveTicker = underlying ? optionsChainSymbol(underlying) : underlying;

  if (!effectiveTicker) return null;

  const effectiveExchange = isOptionTicker || effectiveTicker !== underlying ? "" : (ticker.metadata.exchange ?? "");
  const instrument = ticker.metadata.broker_contracts?.[0] ?? null;

  return {
    isOptionTicker,
    parsedOption,
    effectiveTicker,
    effectiveExchange,
    instrument,
    cacheKey: buildOptionsCacheKey(effectiveTicker, effectiveExchange, instrument),
  };
}

/**
 * The venue abroad of a listing the options path asks nothing for (Gloom
 * serves chains on US listings): by its own exchange, else its quote's
 * (`quoteVenue`). Null for a broker's contract, an option and a US listing.
 */
export function optionsListingAbroad(target: ResolvedOptionsTarget | null, quoteVenue?: string | null): string | null {
  if (!target || target.instrument) return null;
  return listingAbroadVenue(target.effectiveTicker, target.effectiveExchange || (target.isOptionTicker ? undefined : quoteVenue || undefined));
}

/**
 * What the options path answered for a chain (`optionsChainAnswer`): `listed`
 * with expiries, `none` where nothing lists options on it, `pending` before it
 * answers, `unknown` where it could not answer or nothing asked.
 */
export type OptionsChainAnswer = "listed" | "none" | "pending" | "unknown";

/**
 * Whether a view offers Options for `target`: never for a foreign listing;
 * at once for domestic shares, funds and known indices such as ^SPX.
 * Any other index (`asksIndexChain`) is offered once the options path answers
 * it with a chain (^XAU) or cannot answer (offline: the tab says so), and
 * never where it answers none (^SOX, ^DJI) or, `abroad` (^STI), asks nothing.
 * `pending` while that answer is out.
 */
export function optionsTabOffer(
  target: ResolvedOptionsTarget | null,
  index: { abroad: boolean; answer: OptionsChainAnswer },
): boolean | "pending" {
  if (!target?.effectiveTicker || index.abroad || optionsListingAbroad(target) || isCoinWithoutOptions(target.effectiveTicker)) return false;
  if (!asksIndexChain(target.effectiveTicker)) return true;
  if (index.answer === "none") return false;
  return index.answer === "pending" ? "pending" : true;
}

/** The chain's first read, at its default expiry: what OMON asks for first, and what a view asks before it offers an index's Options tab. */
export function defaultOptionsChainRequest(target: ResolvedOptionsTarget): OptionsRequest {
  const { instrument } = target;
  return {
    instrument: {
      symbol: target.effectiveTicker,
      exchange: target.effectiveExchange,
      brokerId: instrument?.brokerId,
      brokerInstanceId: instrument?.brokerInstanceId,
      instrument,
    },
  };
}

/** `UBER 260821C00090000` as a broker writes it, or `AAPL261218C00300000` as OCC does and Gloom Cloud serves it. */
const OPTION_CONTRACT = /^(\S+?)\s*(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/;

/** A strike as a person writes it: 300, 12.5, 12.75; the symbol holds it in thousandths. */
function formatOptionStrike(strike: number): string {
  return String(Number(strike.toFixed(3)));
}

/** A contract's parts from an OCC symbol, spaced or compact; null for anything else, including a date that does not exist. */
function parseOptionContract(symbol: string): { underlying: string; year: number; month: number; day: number; side: "C" | "P"; strike: number } | null {
  const match = OPTION_CONTRACT.exec(symbol.trim());
  if (!match) return null;
  const [, underlying, yy, mm, dd, side, rawStrike] = match;
  const year = 2000 + parseInt(yy!, 10);
  const month = parseInt(mm!, 10);
  const day = parseInt(dd!, 10);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return { underlying: underlying!, year, month, day, side: side as "C" | "P", strike: parseInt(rawStrike!, 10) / 1000 };
}

/**
 * Format an option symbol like "UBER 260821C00090000" or "UBER260821C00090000" into readable form.
 * e.g. "UBER C $90 Aug'26"
 */
export function formatOptionTicker(symbol: string): string {
  const contract = parseOptionContract(parsePublicTickerKey(symbol).symbol);
  if (!contract) return symbol;
  const month = MONTH_ABBREV[contract.month - 1]!;
  return `${contract.underlying} ${contract.side} $${formatOptionStrike(contract.strike)} ${month}'${String(contract.year).slice(2)}`;
}

/** The name of an option contract written out: underlying, expiry day, strike and side, as the options chain dates it. */
export function optionContractName(symbol: string): string | null {
  const contract = parseOptionContract(parsePublicTickerKey(symbol).symbol);
  if (!contract) return null;
  const expiry = formatExpDate(Date.UTC(contract.year, contract.month - 1, contract.day) / 1000);
  return `${contract.underlying} ${expiry} $${formatOptionStrike(contract.strike)} ${contract.side === "C" ? "Call" : "Put"}`;
}
