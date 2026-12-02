import { tickerHasListingSuffix } from "../../sources/listing-symbols";
import { isSharedExchangeCode, parsePublicTickerKey, publicTickerKey } from "../../utils/exchanges";

/**
 * The listing a link names, from a symbol and the venue beside it: the key
 * `?ticker=` and a `gloomberb://ticker/` link carry. Null for a symbol or a
 * venue no link carries.
 */
export function researchLinkSymbol(ticker: string | null | undefined, venue?: string | null): string | null {
  const symbol = ticker?.trim().toUpperCase();
  if (!symbol) return null;
  const requested = parsePublicTickerKey(symbol);
  const validSymbol = /^[A-Z0-9.^=_-]{1,24}$/.test(requested.symbol)
    || /^[A-Z0-9][A-Z0-9._-]{0,14}\/[A-Z0-9][A-Z0-9._-]{0,14}$/.test(requested.symbol);
  if (!validSymbol) return null;
  const exchange = venue?.trim().toUpperCase();
  if ([exchange, requested.exchange].some((code) => code && !/^[A-Z0-9][A-Z0-9 ._-]{0,31}$/.test(code))) return null;
  // Carry a separate venue through the same listing-qualified resolver used by
  // search and deep links. An explicit symbol suffix/key remains authoritative.
  // A code that names several venues (TSE: Tokyo or Toronto) stays as typed for
  // the resolver to read as the one the symbol trades on.
  return exchange && !requested.exchange && !tickerHasListingSuffix(symbol)
    ? isSharedExchangeCode(exchange) ? `${symbol}:${exchange}` : publicTickerKey(symbol, exchange)
    : symbol;
}

/** A research tab's id as a link carries it, or null for anything else. */
export function researchLinkTab(tab: string | null | undefined): string | null {
  return tab && /^[a-z-]{1,40}$/.test(tab) ? tab : null;
}

export function researchEntryFromSearch(search: string): { symbol: string; tab: string } | null {
  const params = new URLSearchParams(search);
  const symbol = researchLinkSymbol(params.get("ticker"), params.get("exchange"));
  return symbol ? { symbol, tab: researchLinkTab(params.get("tab")) ?? "overview" } : null;
}

/**
 * `?fn=ERN&arg=NVDA`: a function and what it opens on. The address only
 * carries it here; the deep-link runtime checks the code and argument.
 */
export function functionEntryFromSearch(search: string): { code: string; arg: string | null } | null {
  const params = new URLSearchParams(search);
  const code = params.get("fn")?.trim().toUpperCase();
  if (!code || !/^[A-Z0-9]{1,12}$/.test(code)) return null;
  const arg = params.get("arg")?.trim() || null;
  return { code, arg };
}
