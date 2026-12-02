import type { OptionsChain } from "../types/financials";
import { isRoundTheClockCoin } from "../utils/crypto-pair";
import { currencyPairCode, isCurrencyCode } from "../utils/currency-pair";
import { canonicalExchange, displayTickerKey, parsePublicTickerKey } from "../utils/exchanges";
import { parseFuturesGeneric } from "../utils/futures-generic";
import type { OptionsChainAnswer } from "../utils/options";
import { listingAbroadVenue, usListingsOnlyNote } from "../utils/sec";
import type { QueryEntry } from "./result-types";

/** A US-listed fund whose options track an instrument that has none of its own. */
export interface ListedOptionsAlternative {
  symbol: string;
  name: string;
}

/**
 * Futures roots with no option chain here, and the listed fund whose options
 * are the nearest stand-in. One table for every surface that says so.
 */
const FUTURES_ALTERNATIVES: Readonly<Record<string, ListedOptionsAlternative>> = {
  GC: { symbol: "GLD", name: "SPDR Gold Shares" },
  SI: { symbol: "SLV", name: "iShares Silver Trust" },
  HG: { symbol: "CPER", name: "United States Copper Index Fund" },
  PL: { symbol: "PPLT", name: "abrdn Physical Platinum Shares" },
  PA: { symbol: "PALL", name: "abrdn Physical Palladium Shares" },
  CL: { symbol: "USO", name: "United States Oil Fund" },
  BZ: { symbol: "BNO", name: "United States Brent Oil Fund" },
  NG: { symbol: "UNG", name: "United States Natural Gas Fund" },
  LTH: { symbol: "LIT", name: "Global X Lithium & Battery Tech ETF" },
  UX: { symbol: "URA", name: "Global X Uranium ETF" },
  ZC: { symbol: "CORN", name: "Teucrium Corn Fund" },
  ZW: { symbol: "WEAT", name: "Teucrium Wheat Fund" },
  ZS: { symbol: "SOYB", name: "Teucrium Soybean Fund" },
  ES: { symbol: "SPY", name: "SPDR S&P 500 ETF" },
  NQ: { symbol: "QQQ", name: "Invesco QQQ Trust" },
  YM: { symbol: "DIA", name: "SPDR Dow Jones Industrial Average ETF" },
  RTY: { symbol: "IWM", name: "iShares Russell 2000 ETF" },
  ZB: { symbol: "TLT", name: "iShares 20+ Year Treasury Bond ETF" },
  ZN: { symbol: "IEF", name: "iShares 7-10 Year Treasury Bond ETF" },
  "6E": { symbol: "FXE", name: "Invesco CurrencyShares Euro Trust" },
  "6J": { symbol: "FXY", name: "Invesco CurrencyShares Japanese Yen Trust" },
  "6B": { symbol: "FXB", name: "Invesco CurrencyShares British Pound Sterling Trust" },
  BTC: { symbol: "IBIT", name: "iShares Bitcoin Trust" },
  ETH: { symbol: "ETHA", name: "iShares Ethereum Trust" },
};

const MONTH_CODE_CONTRACT = /^([A-Z0-9]{1,3}?)[FGHJKMNQUVXZ]\d{1,4}$/;

/** The futures root a symbol names: GC=F, GCZ26 and the generic GC1 all give GC. `known` says which roots a bare contract may carry. */
function futuresRoot(symbol: string, known: (root: string) => boolean = (root) => !!FUTURES_ALTERNATIVES[root]): string | null {
  const ticker = symbol.trim().toUpperCase().replace(/[.:][A-Z]+$/, "");
  if (ticker.endsWith("=F")) {
    const body = ticker.slice(0, -2);
    return known(body) ? body : MONTH_CODE_CONTRACT.exec(body)?.[1] ?? body;
  }
  const generic = parseFuturesGeneric(ticker);
  if (generic) return generic.root;
  const contract = MONTH_CODE_CONTRACT.exec(ticker)?.[1];
  return contract && known(contract) ? contract : null;
}

/**
 * The listed fund whose options stand in for an instrument with no chain, if
 * there is one: a future's (GLD for gold), or the currency fund for an FX
 * pair or currency future (FXE for EUR/USD and 6E, UUP for AUD/USD). A cross
 * two funds hold (EUR/JPY) has none of its own.
 */
export function listedOptionsAlternative(symbol: string): ListedOptionsAlternative | null {
  const root = futuresRoot(symbol);
  const future = root ? FUTURES_ALTERNATIVES[root] ?? null : null;
  if (future) return future;
  const pair = fxVolatilityPair(symbol);
  const fund = pair ? fxVolatilityProxyFund(pair) : null;
  return fund ? { symbol: fund, name: CURRENCY_FUND_NAMES[fund]! } : null;
}

/** The currency funds' names, for the one that stands in for a pair. */
const CURRENCY_FUND_NAMES: Readonly<Record<string, string>> = {
  FXE: "Invesco CurrencyShares Euro Trust",
  FXY: "Invesco CurrencyShares Japanese Yen Trust",
  FXB: "Invesco CurrencyShares British Pound Sterling Trust",
  UUP: "Invesco DB US Dollar Index Bullish Fund",
};

/**
 * Venues abroad whose own derivatives market lists options on stocks trading
 * there, by the app's venue code: HKEX's stock options, Osaka's on Tokyo
 * listings, Eurex's on Xetra and SIX listings, Euronext's, Nasdaq Nordic's,
 * IDEM's, MEFF's, ICE Futures Europe's on London listings, the Montreal
 * Exchange's on Toronto listings, and the Korean, Taiwanese, Indian,
 * Australian, Brazilian, Mexican and South African exchanges'. Gloom serves
 * option chains on US listings, and on BTC and ETH, only: a listing on one of
 * these has options Gloom does not serve, not none at all, and no plan
 * changes that. A venue that lists none keeps "Options are not available".
 */
const UNSERVED_OPTIONS_VENUES: ReadonlySet<string> = new Set([
  "HKEX", "JPX", "KRX", "TWSE", "NSE", "BSE", "ASX",
  "LSE", "XETRA", "SWX", "EPA", "AMS", "BRU", "OSL", "BIT", "MCE", "SFB", "HEL", "CPH",
  "TSX", "B3", "BMV", "JSE",
]);

/** What a pane or the CLI says Gloom does serve, beside a chain it does not. */
const SERVED_OPTIONS = "Gloom serves options on US listings, BTC and ETH.";

/**
 * The venue of a listing whose options its venue lists and Gloom does not
 * serve (UNSERVED_OPTIONS_VENUES): HKEX for 0700:HKEX, as stored (0700:XHKG)
 * or bare with its exchange. Null anywhere else.
 */
export function unservedOptionsVenue(symbol: string, exchange?: string | null): string | null {
  const venue = parsePublicTickerKey(symbol.trim()).exchange ?? canonicalExchange(exchange ?? "");
  return venue && UNSERVED_OPTIONS_VENUES.has(venue) ? venue : null;
}

/**
 * What a chain that is not served points to, worded for the CLI: the listed
 * alternative and the command that reads its chain (`run`), with OSA on it;
 * the currency funds for a cross no one fund holds; for a listing whose venue
 * lists options Gloom does not serve, what it does serve; OSA on any listed
 * underlying otherwise. A coin has its own (`coinOptionsAlternativesText`).
 */
export function optionsUnavailableDetails(symbol: string, run: (symbol: string) => string, exchange?: string | null): string {
  const alternative = listedOptionsAlternative(symbol);
  if (alternative) {
    return `Nearest listed alternative: ${alternative.symbol} (${alternative.name}), ${run(alternative.symbol)}.`
      + ` Strategy payoffs: gloom fn OSA ${alternative.symbol}`;
  }
  const pair = fxVolatilityPair(symbol);
  if (pair) return `Currency funds with listed options: ${fxVolatilityFunds(pair).map(run).join(", ")}.`;
  if (unservedOptionsVenue(symbol, exchange)) return `${SERVED_OPTIONS} Strategy payoffs on a US listing: gloom fn OSA <ticker>`;
  return "Strategy payoffs on a listed underlying: gloom fn OSA <ticker>";
}

/** The same for a pane, which shows the alternative as an action: what to read instead, in a sentence. */
export function optionsUnavailableHint(symbol: string, exchange?: string | null): string {
  const alternative = listedOptionsAlternative(symbol);
  if (alternative) return `Nearest listed alternative: ${alternative.symbol} (${alternative.name}).`;
  const pair = fxVolatilityPair(symbol);
  if (pair) return `Currency funds with listed options: ${fxVolatilityFunds(pair).join(", ")}.`;
  if (unservedOptionsVenue(symbol, exchange)) return SERVED_OPTIONS;
  return "OSA builds strategy payoffs on a listed underlying.";
}

/** Whether an options request failed because nothing lists options on the instrument. */
export function isOptionsUnavailableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /\boptions provider available for\b/i.test(message);
}

/**
 * What the options path answered for an instrument's chain, from its first
 * read (`defaultOptionsChainRequest`): `listed`, with expiries; `none`, where
 * no source lists options on it or the answer holds no expiry; `pending`
 * before it answers; `unknown` where it could not answer (offline, a
 * timeout, a busy source) or nothing asked, which says nothing of the chain.
 */
export function optionsChainAnswer(
  entry: Pick<QueryEntry<OptionsChain>, "phase" | "data" | "lastGoodData" | "error" | "attempts"> | null | undefined,
): OptionsChainAnswer {
  if (!entry) return "unknown";
  if ((entry.data ?? entry.lastGoodData)?.expirationDates.length) return "listed";
  if (entry.phase === "idle" || entry.phase === "loading") return "pending";
  if (entry.attempts.at(-1)?.status === "retryable_error") return "unknown";
  if (entry.error?.reasonCode === "NO_DATA" || isOptionsUnavailableError(entry.error?.message)) return "none";
  return "unknown";
}

/**
 * "Options are not available for GC=F.": the dead end itself, before any
 * follow-up. A currency says what is not served: "Options on CME yen futures
 * (6J=F) are not served." CME lists them; this app does not. Nor does it
 * serve options on a spot pair: "Options on spot FX pairs (EURUSD=X) are not
 * served." A listing on a venue abroad that lists options says the same of
 * its venue's: "Options on HKEX listings (0700:HKEX) are not served." No plan
 * changes any of them. A listing is named as typed, by its venue's own code
 * (0700:HKEX, never the stored 0700:XHKG).
 */
export function optionsUnavailableTitle(symbol: string, exchange?: string | null): string {
  const typed = symbol.trim().toUpperCase();
  if (currencyFutureName(typed)) return fxVolatilityLead(typed);
  if (fxVolatilityPair(typed)) return `Options on spot FX pairs (${typed}) are not served.`;
  const venue = unservedOptionsVenue(typed, exchange);
  if (venue) {
    const listing = parsePublicTickerKey(typed).exchange ? displayTickerKey(typed) : `${typed}:${venue}`;
    return `Options on ${venue} listings (${listing}) are not served.`;
  }
  return `Options are not available for ${displayTickerKey(typed)}.`;
}

export function optionsListingCoverageTitle(symbol: string, exchange?: string | null): string | null {
  const refusal = usListingsOnlyNote("Options data", symbol, exchange);
  return refusal && unservedOptionsVenue(symbol, exchange) ? optionsUnavailableTitle(symbol, exchange) : refusal;
}

export function currentIvCoverageNote(symbol: string, exchange?: string | null): string | null {
  const venue = listingAbroadVenue(symbol, exchange);
  return venue ? `Options data covers US listings only, so ${parsePublicTickerKey(symbol).symbol}:${venue} has no current IV.` : null;
}

/**
 * The coins whose options Gloom Cloud serves, from Deribit, as BTC-USD and
 * ETH-USD: the standard options path (options, OMON, OPX, OVDV).
 */
const COIN_OPTION_UNDERLYINGS: Readonly<Record<string, string>> = { BTC: "BTC-USD", ETH: "ETH-USD" };

/** The exchange that lists a coin's options (BTC-USD's, ETH-USD's), as a chain names its venue; null for any other listing. */
export function coinOptionsExchange(symbol: string): string | null {
  return listedCoinOptions(symbol) ? "Deribit" : null;
}

/** BTC-USD or ETH-USD for a coin pair whose options are listed (on the coin board or bare); null otherwise. */
export function listedCoinOptions(symbol: string): string | null {
  const parsed = parsePublicTickerKey(symbol.trim().toUpperCase());
  if (!isRoundTheClockCoin(parsed.symbol, parsed.exchange)) return null;
  const pair = /^([A-Z0-9]+)-USD$/.exec(parsed.symbol)?.[1];
  return pair ? COIN_OPTION_UNDERLYINGS[pair] ?? null : null;
}

/** A coin (SOL-USD, DOGE-USD) nothing lists options on: only BTC and ETH have them. */
export function isCoinWithoutOptions(symbol: string): boolean {
  const parsed = parsePublicTickerKey(symbol.trim().toUpperCase());
  return isRoundTheClockCoin(parsed.symbol, parsed.exchange) && listedCoinOptions(symbol) == null;
}

/**
 * What exists instead for a coin without options, worded for the CLI:
 * BTC and ETH options, and the bitcoin-linked US listings with their own,
 * each as the command that reads it (`options`, or `fn OPX`).
 */
export function coinOptionsAlternativesText(command = "options"): string {
  const run = (symbol: string) => `gloom ${command} ${symbol}`;
  return `Listed crypto options cover BTC and ETH: ${run("BTC-USD")}, ${run("ETH-USD")}.`
    + ` Bitcoin-linked US listings have their own: ${run("IBIT")}.`;
}

/** The same for a pane, which has no commands to give. */
export const COIN_OPTIONS_HINT = "Listed crypto options cover BTC-USD and ETH-USD; bitcoin-linked US funds such as IBIT list their own.";

/**
 * An options function's `refuseSymbol`: a coin nothing lists options on
 * (SOL-USD) is answered before any request, with what exists instead.
 */
export function coinWithoutOptionsRefusal(code: string) {
  return (key: string): { message: string; details: string } | null => isCoinWithoutOptions(key)
    ? { message: optionsUnavailableTitle(parsePublicTickerKey(key.trim().toUpperCase()).symbol), details: coinOptionsAlternativesText(`fn ${code}`) }
    : null;
}

/**
 * A CLI options function's `symbolAlias` (`gloom fn OPX BTC`, `shot`): a
 * bare BTC or ETH is read as the coin, with a note naming the Grayscale fund's
 * listing (BTC:ARCA) for its own options (`code` is the function, OPX). The
 * command bar and panes keep a bare BTC as the fund, as everywhere else.
 */
export function coinOptionsAlias(code: string) {
  return (typed: string): { symbol: string; note: string } | null => {
    const key = typed.trim().toUpperCase();
    const pair = COIN_OPTION_UNDERLYINGS[key];
    return pair ? { symbol: pair, note: `${key} read as ${pair}, the coin's options. For the US fund that trades as ${key}: gloom fn ${code} ${key}:ARCA` } : null;
  };
}

/**
 * The CME currency futures, each as the pair it settles on, in the order the
 * pair is quoted: 6E is EUR/USD, 6J USD/JPY. No chain of options on any of
 * them is served here, as none is on the spot pair.
 */
const FX_FUTURES_PAIRS: Readonly<Record<string, string>> = {
  "6E": "EURUSD", "6J": "USDJPY", "6B": "GBPUSD", "6A": "AUDUSD", "6C": "USDCAD", "6S": "USDCHF", "6N": "NZDUSD", "6M": "USDMXN",
};

/** What each CME currency future is a future on, as a sentence names it. */
const FX_FUTURES_CURRENCIES: Readonly<Record<string, string>> = {
  "6E": "euro", "6J": "yen", "6B": "pound", "6A": "Australian dollar", "6C": "Canadian dollar", "6S": "Swiss franc",
  "6N": "New Zealand dollar", "6M": "Mexican peso",
};

/** "yen" for a CME currency future (6J=F, 6JZ26, 6J1); null for anything else. */
function currencyFutureName(symbol: string): string | null {
  if (currencyPairCode(symbol)) return null;
  const root = futuresRoot(symbol, (candidate) => !!FX_FUTURES_PAIRS[candidate]);
  return root ? FX_FUTURES_CURRENCIES[root] ?? null : null;
}

/** The US-listed currency funds whose options stand in for an FX pair's volatility, by the currency they hold. */
const FX_VOL_FUNDS: Readonly<Record<string, string>> = { EUR: "FXE", JPY: "FXY", GBP: "FXB" };
/** The fund that holds the dollar against a basket, for a pair none of the single-currency funds holds. */
const DOLLAR_FUND = "UUP";
const FX_VOL_FUND_LIST = [...Object.values(FX_VOL_FUNDS), DOLLAR_FUND];

/** The pair a symbol is: a spot pair in any spelling (EURUSD=X, EUR/USD), or a currency future (6E=F, 6EZ26, 6E1) as the pair it settles on; null for anything else. */
export function fxVolatilityPair(symbol: string, exchange?: string): string | null {
  const spot = currencyPairCode(symbol, exchange);
  // Metals quoted against a currency (XAUUSD=X) are no currency pair.
  if (spot) return isCurrencyCode(spot.slice(0, 3)) && isCurrencyCode(spot.slice(3)) ? spot : null;
  const root = futuresRoot(symbol, (candidate) => !!FX_FUTURES_PAIRS[candidate]);
  return root ? FX_FUTURES_PAIRS[root] ?? null : null;
}

/**
 * The listed fund that stands in for an FX pair's volatility: the one that
 * holds the pair's euro, yen or pound, else the dollar index fund.
 */
function fxVolatilityFunds(pair: string): string[] {
  const held = [pair.slice(0, 3), pair.slice(3)].map((code) => FX_VOL_FUNDS[code]).filter((fund): fund is string => !!fund);
  return held.length > 0 ? held : FX_VOL_FUND_LIST;
}

/**
 * The one fund whose options stand in for a pair's volatility: the fund that
 * holds its euro, yen or pound (USDJPY: FXY), else the dollar fund for a
 * dollar pair (AUDUSD: UUP). Null for a cross two funds hold, or none.
 */
export function fxVolatilityProxyFund(pair: string): string | null {
  const funds = fxVolatilityFunds(pair);
  if (funds === FX_VOL_FUND_LIST) return pair.includes("USD") ? DOLLAR_FUND : null;
  return funds.length === 1 ? funds[0]! : null;
}

/**
 * What a currency fund's options give, said before the funds are named: an
 * at-the-money IV30 and no more. Their chains are too thin for 25-delta
 * wings, so the risk reversal and butterfly an FX desk reads are not there.
 */
const FX_PROXY_GIVES = "Currency-ETF options are the listed proxy and give an ATM IV30 only, no 25-delta risk reversal or butterfly";

/**
 * What exists instead for the volatility of an FX pair or currency future,
 * worded as one line for the CLI: OTC FX volatility is not served, the
 * currency funds' options are the nearest listed thing (the one that holds
 * the pair's euro, yen or pound, else any of them) and what they give, HIVG
 * for that fund's IV history, and HVT for the pair's realized volatility.
 * Null for anything that is no FX pair. `code` is the function asked (OVDV),
 * `symbol` as typed.
 */
function fxVolatilityAnswer(code: string, symbol: string): string | null {
  const pair = fxVolatilityPair(symbol);
  if (!pair) return null;
  const typed = symbol.trim().toUpperCase();
  const funds = fxVolatilityFunds(pair);
  // The pair's own fund, or the dollar's when it has none.
  const fund = funds === FX_VOL_FUND_LIST ? DOLLAR_FUND : funds[0]!;
  // VCA screens every fund; the others read the one.
  const read = code === "VCA" ? funds.join(",") : fund;
  const history = code === "HIVG" ? "" : `, history gloom fn HIVG ${fund}`;
  return `${fxVolatilityLead(typed)} ${FX_PROXY_GIVES}: `
    + `${funds.join(", ")} (gloom fn ${code} ${read}${history}). Realized volatility: gloom fn HVT ${typed}.`;
}

/** What is not served: options on a CME currency future, which CME lists, or OTC volatility for a spot pair. */
function fxVolatilityLead(typed: string): string {
  const currency = currencyFutureName(typed);
  return currency ? `Options on CME ${currency} futures (${typed}) are not served.` : `OTC FX volatility is not covered for ${typed}.`;
}

/**
 * The same for a pane, which has no commands to give: what is not covered,
 * the funds whose options stand in and what they give, and HVT for realized
 * volatility.
 */
export function fxVolatilityNote(symbol: string, exchange?: string): string | null {
  const pair = fxVolatilityPair(symbol, exchange);
  if (!pair) return null;
  return `${fxVolatilityLead(symbol.trim().toUpperCase())} ${FX_PROXY_GIVES}: `
    + `${fxVolatilityFunds(pair).join(", ")}. HVT shows the pair's realized volatility.`;
}

/**
 * A volatility function's `refuseSymbol` for FX (OVDV, VCA, HIVG): an FX pair
 * or currency future is answered before any request, with one line saying
 * OTC FX volatility is not covered and what to read instead.
 */
export function fxVolatilityRefusal(code: string) {
  return (key: string): { message: string; details?: string } | null => {
    const message = fxVolatilityAnswer(code, key);
    return message ? { message } : null;
  };
}
