import type { TickerFinancials } from "../types/financials";
import type { TickerInstrumentKind } from "../types/instrument";
import type { TickerRecord } from "../types/ticker";
import { canonicalExchange, parsePublicTickerKey } from "../utils/exchanges";
import { perpetualListing } from "./perpetual-listing";
import { predictionMarketListing } from "./prediction-listing";

const KIND_BY_TYPE: Record<string, TickerInstrumentKind> = {
  STK: "equity",
  STOCK: "equity",
  EQUITY: "equity",
  COMMONSTOCK: "equity",
  ADR: "equity",
  DEPOSITARYRECEIPT: "equity",
  AMERICANDEPOSITARYRECEIPT: "equity",
  GLOBALDEPOSITARYRECEIPT: "equity",
  LIMITEDPARTNERSHIP: "equity",
  REIT: "equity",
  PREFERREDSTOCK: "equity",
  ETF: "fund",
  ETN: "fund",
  ETP: "fund",
  FUND: "fund",
  MUTUALFUND: "fund",
  CEF: "fund",
  CLOSEDEND: "fund",
  CLOSEDENDFUND: "fund",
  EXCHANGETRADEDFUND: "fund",
  MONEYMARKET: "fund",
  CRYPTO: "crypto",
  CRYPTOCURRENCY: "crypto",
  DIGITALCURRENCY: "crypto",
  COIN: "crypto",
  TOKEN: "crypto",
  CASH: "currency",
  FX: "currency",
  FOREX: "currency",
  CCY: "currency",
  CURRENCY: "currency",
  CURRENCYPAIR: "currency",
  IND: "index",
  INDEX: "index",
  IDX: "index",
  FUT: "future",
  FUTURE: "future",
  FUTURES: "future",
  CONTFUT: "future",
  PERP: "perpetual",
  PERPETUAL: "perpetual",
  KALSHI: "prediction",
  OPT: "option",
  OPTION: "option",
  OPTIONS: "option",
  FOP: "option",
  BOND: "bond",
  BILL: "bond",
  FIXEDINCOME: "bond",
  WAR: "other",
  WARRANT: "other",
  CFD: "other",
  CMDTY: "other",
};

function normalizeInstrumentType(type: string | null | undefined): string {
  return (type ?? "").trim().toUpperCase().replace(/[\s_-]+/g, "");
}

/** A provider or broker type string, or null when it names nothing known. */
export function classifyInstrumentType(type: string | null | undefined): TickerInstrumentKind | null {
  const normalized = normalizeInstrumentType(type);
  if (!normalized) return null;
  const exact = KIND_BY_TYPE[normalized];
  if (exact) return exact;
  if (normalized.includes("CRYPTO")) return "crypto";
  if (normalized.includes("ETF") || normalized.includes("FUND")) return "fund";
  if (normalized.includes("FOREX") || normalized.includes("CURRENCY")) return "currency";
  return null;
}

/** Market listing syntax: `CCC` coins, a perpetual venue's contracts, a prediction market, `^` indices, `=X` pairs, `=F` futures. */
export function kindFromListingSyntax(listing: string, exchange?: string): TickerInstrumentKind | null {
  if (canonicalExchange(exchange) === "CCC") return "crypto";
  if (perpetualListing(listing, exchange)) return "perpetual";
  if (predictionMarketListing(listing, exchange)) return "prediction";
  const symbol = parsePublicTickerKey(listing).symbol;
  if (symbol.startsWith("^")) return "index";
  if (symbol.endsWith("=X")) return "currency";
  if (symbol.endsWith("=F")) return "future";
  return null;
}

function kindFromListing(ticker: TickerRecord | null | undefined): TickerInstrumentKind | null {
  return ticker ? kindFromListingSyntax(ticker.metadata.ticker, ticker.metadata.exchange) : null;
}

function instrumentTypes(
  ticker: TickerRecord | null | undefined,
  financials?: Pick<TickerFinancials, "quote" | "quoteMetadata"> | null,
) {
  return [
    financials?.quote?.instrumentType,
    financials?.quoteMetadata?.instrumentType,
    ticker?.metadata.broker_contracts?.[0]?.secType,
    ticker?.metadata.assetCategory,
  ];
}

/**
 * Explicit mutual-fund and money-market shares have neither listed options nor
 * 13F-reportable ownership. Use the kind resolver's type precedence; generic
 * funds, ETFs and closed-end funds stay eligible.
 */
export function isKnownMutualFund(
  ticker: TickerRecord | null | undefined,
  financials?: Pick<TickerFinancials, "quote" | "quoteMetadata"> | null,
): boolean {
  const type = instrumentTypes(ticker, financials).find((candidate) => {
    const kind = classifyInstrumentType(candidate);
    return kind !== null && kind !== "equity";
  });
  return ["MUTUALFUND", "MONEYMARKET", "MONEYMARKETFUND"].includes(normalizeInstrumentType(type));
}

/**
 * The ticker's instrument kind from its quote, broker contract, saved type and
 * listing syntax. Brokers file funds and stocks under one generic type (`STK`),
 * so a specific kind from any source outranks a generic equity type from a
 * higher-priority one. A ticker nothing classifies resolves to equity, the
 * common case for a bare symbol.
 */
export function resolveTickerInstrumentKind(
  ticker: TickerRecord | null | undefined,
  financials?: Pick<TickerFinancials, "quote" | "quoteMetadata"> | null,
): TickerInstrumentKind {
  const typed = instrumentTypes(ticker, financials).map(classifyInstrumentType);
  return typed.find((kind) => kind !== null && kind !== "equity")
    ?? kindFromListing(ticker)
    ?? "equity";
}

/**
 * A coin-typed listing named "<asset> (Derivatives)", such as NATGAS-USD
 * "Natural Gas (Derivatives) USD": the price perpetual futures on that asset
 * trade at on crypto venues, around the clock. It is neither the asset's
 * exchange-listed future nor its spot price, though its type reads as a coin.
 */
export function isCryptoVenuePerpetual(type: string | null | undefined, name: string | null | undefined): boolean {
  return classifyInstrumentType(type) === "crypto" && /\(derivatives\)/i.test(name ?? "");
}

/** An exchange-traded fund's intraday indicative value as an index feed lists it, under the fund's own name: ^ARKK-IV. */
export function isIndicativeValueListing(symbol: string | null | undefined, type?: string | null): boolean {
  return /^\^[A-Z0-9.]{1,10}-IV$/i.test(parsePublicTickerKey(symbol ?? "").symbol) || normalizeInstrumentType(type) === "INDICATIVEVALUE";
}

/**
 * A crypto venue's copy of a fund's or a company's price: a token on its
 * shares ("... Tokenized ETF (Ondo)", typed as a coin) or a perpetual on it
 * ("... ETF (Derivatives)"). Neither is a listing of the fund or the company.
 * A fund or share whose own name says tokenized is a listing.
 */
export function isCryptoVenueCopy(type: string | null | undefined, name: string | null | undefined): boolean {
  return normalizeInstrumentType(type) === "TOKENIZEDPRODUCT"
    || (classifyInstrumentType(type) === "crypto" && /\btokeni[sz]ed\b/i.test(name ?? ""))
    || (isCryptoVenuePerpetual(type, name) && /\b(?:ETFS?|ETNS?|FUNDS?|TRUST|SHARES?|STOCK)\b/i.test(name ?? ""));
}

/**
 * A quote type's code in the words the other types are written in ("Common
 * Stock", "Depositary Receipt"), so one search lists one vocabulary. A generic
 * EQUITY is any share, a receipt's too, so it reads as Stock, never Common
 * Stock. A broker's own codes (STK, CASH) stay as the broker files them.
 */
const TYPE_CODE_WORDS: Record<string, string> = {
  EQUITY: "Stock",
  CRYPTOCURRENCY: "Cryptocurrency",
  INDEX: "Index",
  FUTURE: "Future",
  MUTUALFUND: "Mutual Fund",
  MONEYMARKET: "Money Market Fund",
  CURRENCY: "Currency",
  OPTION: "Option",
};

/** Types that say only "a share", which a note's or fund's own name says more than. */
const PLAIN_SHARE_TYPES = new Set(["COMMONSTOCK", "STOCK", "EQUITY"]);
/** An exchange-traded note's or fund's own name, in capitals as issuers write it: a sponsor's ("Global X ETFs") is not one. */
const EXCHANGE_TRADED_NAMES: readonly [RegExp, string][] = [[/\bETN\b/, "ETN"], [/\bETF\b/, "ETF"]];

/**
 * A listing's type, in plain words: a provider's type code as the words the
 * others use, and where the type misleads (a perpetual typed as a coin), what
 * it is. `detail` says what it is not, for a report line.
 */
export function instrumentTypeLabel(
  type: string | null | undefined,
  name: string | null | undefined,
  options: { detail?: boolean; symbol?: string } = {},
): string | undefined {
  if (isIndicativeValueListing(options.symbol, type)) return options.detail ? "Indicative value (the fund's intraday estimate, not a listing)" : "Indicative value";
  if (normalizeInstrumentType(type) !== "TOKENIZEDPRODUCT" && /\btokeni[sz]ed\b/i.test(name ?? "") && classifyInstrumentType(type) === "crypto") {
    return options.detail ? "Tokenized product (a crypto token, not the listing)" : "Tokenized product";
  }
  if (isCryptoVenuePerpetual(type, name)) {
    return options.detail ? "Perpetual futures price (24/7 on crypto venues; not the listed future, not spot)" : "Perpetual futures price";
  }
  if (classifyInstrumentType(type) === "perpetual") return "Perpetual futures";
  // A note or fund a source types as a plain share is what its own name says (STPP, "iPath US Treasury Steepener ETN").
  const named = PLAIN_SHARE_TYPES.has(normalizeInstrumentType(type)) ? EXCHANGE_TRADED_NAMES.find(([pattern]) => pattern.test(name ?? ""))?.[1] : undefined;
  if (named) return named;
  const written = type?.trim();
  // Only a code: a type written in words ("Equity Fund") stays as written.
  return (written && written === written.toUpperCase() ? TYPE_CODE_WORDS[written] : undefined) ?? (written || undefined);
}
