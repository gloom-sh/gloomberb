import { futuresContractByCode } from "../market-data/futures-board";
import { getListingSymbol, hongKongListingCode, hongKongWorkingCode, listingSuffixCandidate, tickerHasListingSuffix } from "../sources/listing-symbols";
import { isCurrencyCode } from "../utils/currency-pair";
import { canonicalExchange, isKnownExchangeCode, isPredictionMarketExchange, isSharedExchangeCode, isUsListingExchange, typedExchangeVenue } from "../utils/exchanges";

/** A listing written the way a market data terminal names it, read as the listing it is. */
export interface TerminalListingCode {
  /** The code as typed, trimmed: `WFC.N`, `JPM US Equity`. */
  typed: string;
  /** The symbol, with a US share class after a dot: `WFC`, `BRK.B`, `0700`, `^GSPC`. */
  symbol: string;
  /** The canonical code of the venue the code names; "" for Bloomberg's US composite and for a code that names no venue (SPX Index). */
  exchange: string;
  /** `WFC:NYSE`, `VOD:LSE`, or `JPM` for the US composite. */
  key: string;
  /** Which terminal writes it so: a Bloomberg code is words, which a fund's name can also be. */
  terminal: "reuters" | "bloomberg";
  /** Bloomberg's market code, in capitals (`LN`); absent for a Reuters code and an index, a currency or a future. */
  market?: string;
  /** Bloomberg's yellow key, when the code is one: typed, or the Equity a market code implies. */
  yellowKey?: BloombergYellowKey;
  /**
   * Further listings the code can name, tried in order when search does not list the first: VOLV.B:SFB
   * for `VOLVB SS` (Bloomberg glues a Nordic class on), RY:TSXV for `RY CN` (Canada is Toronto, then the Venture exchange).
   */
  alternatives?: readonly TerminalListing[];
}

export interface TerminalListing {
  symbol: string;
  exchange: string;
  key: string;
}

/** The yellow keys the terminal reads. Govt, Corp, Mtge, Muni, Pfd and M-Mkt name securities no source here quotes. */
type BloombergYellowKey = "Equity" | "Index" | "Curncy" | "Comdty";

const YELLOW_KEYS: Readonly<Record<string, BloombergYellowKey>> = {
  equity: "Equity", index: "Index", curncy: "Curncy", comdty: "Comdty",
};

interface BloombergMarket {
  /**
   * The venues, as the shared exchange-notation table's canonical codes, in
   * the order tried; "" is a US listing, named by its bare symbol.
   */
  venues: readonly string[];
  /**
   * How a local symbol differs from Bloomberg's there: a Nordic share class glued on (VOLVB is VOLV.B),
   * a code without its leading zeros (700 is 0700), the China composite's venue read from the code (6 is Shanghai).
   */
  local?: "nordic-class" | "pad4" | "china";
  /** Where Bloomberg's ticker is not the venue's own code (Maybank is MAY MK, 1155 on Bursa): what to type instead. */
  hint?: string;
  /** A market no source here quotes, named for the refusal: the Philippine Stock Exchange. Its `venues` are empty. */
  name?: string;
}

const at = (...venues: string[]): BloombergMarket => ({ venues });
const US_COMPOSITE = at("");

/** Bloomberg's market codes, checked against OpenFIGI (Bloomberg's open symbology) with a known listing on each venue. */
export const BLOOMBERG_MARKETS: Readonly<Record<string, BloombergMarket>> = {
  US: US_COMPOSITE,
  UV: US_COMPOSITE,
  UN: at("NYSE"),
  UW: at("NASDAQ"),
  UQ: at("NASDAQ"),
  UR: at("NASDAQ"),
  UA: at("AMEX"),
  UP: at("ARCA"),
  UF: at("BATS"),
  LN: at("LSE"),
  GY: at("XETRA"),
  GR: at("XETRA"),
  GF: at("FWB2"),
  FP: at("EPA"),
  NA: at("AMS"),
  BB: at("BRU"),
  PL: at("LIS"),
  ID: at("ISE"),
  IM: at("BIT"),
  SM: at("MCE"),
  SW: at("SWX"),
  SE: at("SWX"),
  SS: { venues: ["SFB"], local: "nordic-class" },
  DC: { venues: ["CPH"], local: "nordic-class" },
  FH: { venues: ["HEL"], local: "nordic-class" },
  NO: { venues: ["OSL"], local: "nordic-class" },
  AV: at("VIE"),
  PW: at("WSE"),
  CP: at("PSE"),
  JT: at("JPX"),
  JP: at("JPX"),
  HK: { venues: ["HKEX"], local: "pad4" },
  CH: { venues: ["SSE", "SZSE"], local: "china" },
  CG: at("SSE"),
  CS: at("SZSE"),
  KS: at("KRX"),
  KQ: at("KOSDAQ"),
  TT: at("TWSE", "TPEX"),
  IN: at("NSE"),
  IS: at("NSE"),
  IB: at("BSE"),
  SP: { venues: ["SGX"], hint: "Bloomberg and SGX codes differ there: type the SGX code, such as D05 SP for DBS." },
  MK: { venues: ["BURSAMY"], hint: "Bloomberg and Bursa Malaysia codes differ there: type the Bursa code, such as 1155 MK for Maybank." },
  IJ: at("JAKARTA"),
  TB: at("SET"),
  PM: { venues: [], name: "Philippine Stock Exchange" },
  AU: at("ASX"),
  NZ: at("NZX"),
  CN: at("TSX", "TSXV", "CSE"),
  CT: at("TSX"),
  CV: at("TSXV"),
  CF: at("CSE"),
  MM: at("BMV"),
  BZ: at("B3"),
  BS: at("B3"),
  AR: at("BYMA"),
  SJ: at("JSE"),
  IT: at("TASE"),
  IR: at("ICEX"),
  TI: at("BIST"),
  AB: { venues: ["TADAWUL"], hint: "Bloomberg and Tadawul codes differ there: type the Tadawul code, such as 2222 AB for Saudi Aramco." },
  QD: at("QE"),
  BI: at("BHB"),
  DB: at("DFM"),
  OM: at("MSX"),
  KK: at("KUWAIT"),
  EY: at("EGX"),
};

/** Bloomberg's index tickers the quote sources carry, by the symbol each is quoted as. */
const BLOOMBERG_INDICES: Readonly<Record<string, string>> = {
  SPX: "^GSPC", INDU: "^DJI", CCMP: "^IXIC", NDX: "^NDX", RTY: "^RUT", VIX: "^VIX",
  UKX: "^FTSE", DAX: "^GDAXI", CAC: "^FCHI", SX5E: "^STOXX50E", SMI: "^SSMI", AEX: "^AEX", IBEX: "^IBEX",
  NKY: "^N225", HSI: "^HSI", KOSPI: "^KS11", TWSE: "^TWII", SENSEX: "^BSESN", NIFTY: "^NSEI", FSSTI: "^STI",
  AS51: "^AXJO", SPTSX: "^GSPTSE", MEXBOL: "^MXX", IBOV: "^BVSP", XU100: "XU100.IS", DXY: "DX-Y.NYB",
  USGG3M: "^IRX", USGG5YR: "^FVX", USGG10YR: "^TNX", USGG30YR: "^TYX", MOVE: "^MOVE",
};

const BARE_INDEX_SYMBOLS: ReadonlySet<string> = new Set(
  Object.values(BLOOMBERG_INDICES).filter((symbol) => symbol.startsWith("^")),
);

/** The index a bare cashtag can name by its code (SPX) or its symbol without the caret (DJI). */
export function indexSymbolForCashtag(symbol: string): string | undefined {
  if (Object.hasOwn(BLOOMBERG_INDICES, symbol)) return BLOOMBERG_INDICES[symbol];
  const caretSymbol = `^${symbol}`;
  return BARE_INDEX_SYMBOLS.has(caretSymbol) ? caretSymbol : undefined;
}

/** Index and volatility futures Bloomberg writes with the Index key (ES1 Index, DM1 Index, UX1 Index), by the root quoted here. */
const BLOOMBERG_INDEX_FUTURE_ROOTS: Readonly<Record<string, string>> = {
  ES: "ES", NQ: "NQ", RTY: "RTY", DM: "YM", YM: "YM", UX: "VX", VX: "VX",
};

/** Futures roots Bloomberg spells its own way (CO is Brent); the quote service reads these as its own roots. */
const BLOOMBERG_FUTURES_ALIASES: ReadonlySet<string> = new Set([
  "TY", "US", "FV", "TU", "UXY", "WN", "DM", "FF", "SFR", "CO", "XB", "LC", "LH", "FC", "SM", "BO", "KW",
]);

/** "EUR Curncy" is the dollar rate in market convention: these as XXXUSD, every other currency as USDXXX. */
const DOLLAR_BASE_CURRENCIES: ReadonlySet<string> = new Set(["EUR", "GBP", "AUD", "NZD"]);

/** Bloomberg writes bitcoin as XBT, and keys the dollar index as a currency too (DXY Curncy). */
const BLOOMBERG_CURRENCY_CODES: Readonly<Record<string, string>> = { XBT: "BTC-USD", XBTUSD: "BTC-USD", DXY: "DX-Y.NYB" };

/** Currency futures Bloomberg keys as currencies (JY1 Curncy is the yen future), by the root quoted here. */
const BLOOMBERG_CURRENCY_FUTURE_ROOTS: Readonly<Record<string, string>> = {
  JY: "6J", EC: "6E", BP: "6B", AD: "6A", CD: "6C", SF: "6S", NV: "6N", PE: "6M",
};

const REUTERS_VENUES: Record<string, string> = { N: "NYSE", O: "NASDAQ", OQ: "NASDAQ", VX: "SWX" };

/** `WFC.N`, `BRKb.N` (class B, in lower case as Reuters writes it), `wfc.n`, `AAPL.OQ`, `ROG.VX` (legacy SIX/Virt-X). */
const REUTERS_CODE = /^([A-Za-z]{1,6})\.(N|O|OQ|VX)$/i;
/** A root in capitals with one lower-case letter after it: the letter is the share class (BRKb). */
const REUTERS_CLASS = /^([A-Z]{1,5})([a-z])$/;
/** A Bloomberg ticker: letters and digits, a share class after a slash (BRK/B, BT/A), or BP/ as BP trades. */
const BLOOMBERG_ROOT = /^([A-Za-z0-9]{1,12})(?:\/([A-Za-z]{1,2})?)?$/;

/** A Bloomberg ticker's root and share class; a slash after one letter is a ratio or an abbreviation (P/E, N/A, Y/Y), never a class. */
function bloombergRoot(word: string): { ticker: string; shareClass: string | undefined } | null {
  const root = BLOOMBERG_ROOT.exec(word);
  if (!root || (word.includes("/") && root[1]!.length < 2)) return null;
  return { ticker: root[1]!, shareClass: root[2] };
}
/** A market code: two letters. */
const MARKET_CODE = /^[A-Za-z]{2}$/;

function keyOf(symbol: string, exchange: string): TerminalListing {
  return { symbol, exchange, key: exchange ? `${symbol}:${exchange}` : symbol };
}

/** The parts of a code written the Bloomberg way, read or not: `VOD LN Equity` is VOD, LN, Equity. */
interface BloombergParts {
  typed: string;
  /** The code's words before the yellow key. */
  parts: string[];
  yellowKey: BloombergYellowKey | null;
}

function bloombergParts(typed: string): BloombergParts | null {
  const words = typed.split(" ");
  if (words.length < 2 || words.length > 3) return null;
  const yellowKey = YELLOW_KEYS[words.at(-1)!.toLowerCase()] ?? null;
  const parts = yellowKey ? words.slice(0, -1) : words;
  return { typed, parts, yellowKey };
}

/**
 * Whether a code with no yellow key is written as one: the root and the
 * market in capitals (`VOD LN`, `7203 JP`). In lower case the same words
 * are a name or a phrase (`apple us`, `nestle sw`), as they were.
 */
function writtenAsCode(typed: string): boolean {
  return !/\p{Ll}/u.test(typed);
}

/** The local spellings of a Bloomberg equity ticker on its market, in the order tried. */
function equityListings(root: string, shareClass: string | undefined, market: BloombergMarket): TerminalListing[] {
  const ticker = root.toUpperCase();
  // Shanghai's codes start with 6 (shares), 5 (funds) or 9 (B shares); Shenzhen's with 0, 1, 2 or 3.
  const venues = market.local === "china" ? [/^[569]/.test(ticker) ? "SSE" : "SZSE"] : market.venues;
  return venues.flatMap((venue) => {
    // A share class reads as a broker writes it in the US (BRK-B, as `BRK/B` does) and after a dot abroad (BT.A), as search lists those.
    if (shareClass) return [keyOf(`${ticker}${!venue || isUsListingExchange(venue) ? "-" : "."}${shareClass.toUpperCase()}`, venue)];
    if (market.local === "pad4") return [keyOf(hongKongListingCode(ticker, venue), venue)];
    const spellings = [keyOf(ticker, venue)];
    // VOLVB is VOLV.B there; ABB, SAND and NOKIA end in a letter too, so the code as written goes first.
    const nordic = market.local === "nordic-class" ? /^([A-Z0-9]{2,})([A-D])$/.exec(ticker) : null;
    if (nordic) spellings.push(keyOf(`${nordic[1]}.${nordic[2]}`, venue));
    return spellings;
  }).filter((listing, index, all) => all.findIndex((other) => other.key === listing.key) === index);
}

function readBloombergEquity({ typed, parts, yellowKey }: BloombergParts): TerminalListingCode | null {
  if (parts.length !== 2) return null;
  const [rootWord, marketWord] = parts as [string, string];
  const root = bloombergRoot(rootWord);
  const code = marketWord.toUpperCase();
  const market = BLOOMBERG_MARKETS[code];
  if (!root || !market || !MARKET_CODE.test(marketWord)) return null;
  // Without its yellow key a code is read only as written in capitals.
  if (!yellowKey && !writtenAsCode(typed)) return null;
  const [first, ...alternatives] = equityListings(root.ticker, root.shareClass, market);
  if (!first) return null;
  return {
    typed, ...first, terminal: "bloomberg", market: code, yellowKey: "Equity",
    ...alternatives.length > 0 ? { alternatives } : {},
  };
}

/** `SPX Index`, and an index future Bloomberg keys as one: `ES1 Index`. */
function readBloombergIndex(typed: string, code: string): TerminalListingCode | null {
  const index = BLOOMBERG_INDICES[code];
  if (index) return { typed, ...keyOf(index, ""), terminal: "bloomberg", yellowKey: "Index" };
  const future = /^([A-Z]{2,3})(\d{1,2})$/.exec(code);
  const root = future ? BLOOMBERG_INDEX_FUTURE_ROOTS[future[1]!] : undefined;
  return root ? genericFuture(typed, root, future![2]!, "Index") : null;
}

/** `EURUSD Curncy`, `JPY Curncy` (the dollar rate in market convention: USDJPY), `XBT Curncy`, `DXY Curncy`, `JY1 Curncy`. */
function readBloombergCurrency(typed: string, code: string): TerminalListingCode | null {
  const named = BLOOMBERG_CURRENCY_CODES[code];
  if (named) return { typed, ...keyOf(named, ""), terminal: "bloomberg", yellowKey: "Curncy" };
  const future = /^([A-Z]{2})(\d{1,2})$/.exec(code);
  const root = future ? BLOOMBERG_CURRENCY_FUTURE_ROOTS[future[1]!] : undefined;
  if (root) return genericFuture(typed, root, future![2]!, "Curncy");
  const [base, quote] = /^[A-Z]{6}$/.test(code) ? [code.slice(0, 3), code.slice(3)]
    : /^[A-Z]{3}$/.test(code) && code !== "USD" ? DOLLAR_BASE_CURRENCIES.has(code) ? [code, "USD"] : ["USD", code]
      : [null, null];
  if (!base || !quote || base === quote || !isCurrencyCode(base) || !isCurrencyCode(quote)) return null;
  return { typed, ...keyOf(`${base}${quote}=X`, ""), terminal: "bloomberg", yellowKey: "Curncy" };
}

/**
 * A Bloomberg generic future, `CL1 Comdty`, as the generic the quote service
 * rolls at expiry the way Bloomberg's do (CL1E). A dated contract (CLZ6) is
 * not read: no source here quotes one by that name.
 */
function readBloombergComdty(typed: string, code: string): TerminalListingCode | null {
  const generic = /^([A-Z]{1,3})(\d{1,2})$/.exec(code);
  if (!generic) return null;
  const root = generic[1]!;
  return futuresContractByCode(root) || BLOOMBERG_FUTURES_ALIASES.has(root) ? genericFuture(typed, root, generic[2]!, "Comdty") : null;
}

function genericFuture(typed: string, root: string, position: string, yellowKey: BloombergYellowKey): TerminalListingCode | null {
  if (position.startsWith("0")) return null;
  return { typed, ...keyOf(`${root}${position}E`, ""), terminal: "bloomberg", yellowKey };
}

function readBloombergCode(typed: string): TerminalListingCode | null {
  const code = bloombergParts(typed);
  if (!code) return null;
  if (code.yellowKey === "Equity" || !code.yellowKey) return readBloombergEquity(code);
  if (code.parts.length !== 1) return null;
  const word = code.parts[0]!.toUpperCase();
  if (code.yellowKey === "Index") return readBloombergIndex(typed, word);
  if (code.yellowKey === "Curncy") return readBloombergCurrency(typed, word);
  return readBloombergComdty(typed, word);
}

function listing(
  typed: string,
  root: string,
  shareClass: string | undefined,
  exchange: string,
  terminal: TerminalListingCode["terminal"],
): TerminalListingCode {
  const symbol = `${root.toUpperCase()}${shareClass ? `.${shareClass.toUpperCase()}` : ""}`;
  return { typed, ...keyOf(symbol, exchange), terminal };
}

function readReutersCode(typed: string): TerminalListingCode | null {
  const reuters = REUTERS_CODE.exec(typed);
  if (!reuters) return null;
  // Typed all in lower case (wfc.n), the last letter is part of the symbol, not a class.
  const shareClass = REUTERS_CLASS.exec(reuters[1]!);
  const exchange = REUTERS_VENUES[reuters[2]!.toUpperCase()]!;
  return shareClass
    ? listing(typed, shareClass[1]!, shareClass[2], exchange, "reuters")
    : listing(typed, reuters[1]!, undefined, exchange, "reuters");
}

function normalizeTyped(raw: string): string {
  return raw.trim().replace(/\s+/g, " ");
}

/**
 * The one reader of a terminal's code: Reuters' (WFC.N) and Bloomberg's (`VOD LN`, `JPM US Equity`,
 * `SPX Index`, `EURUSD Curncy`, `CL1 Comdty`).
 */
export function readTerminalListingCode(raw: string): TerminalListingCode | null {
  const typed = normalizeTyped(raw);
  return readReutersCode(typed) ?? readBloombergCode(typed);
}

/** `VOD LN` as typed, an `Equity` it left off implied: what a code's suggestion names. */
export interface UnknownBloombergMarket {
  typed: string;
  /** The ticker before the market code, in capitals: AAPL. */
  symbol: string;
  /** The market code no venue answers to, in capitals: GP. */
  market: string;
  /** Whether the code carried its yellow key, so its words cannot be two symbols. */
  keyed: boolean;
  /** The market's name when the code is a real one no source here quotes (PM, the Philippine Stock Exchange). */
  unquoted?: string;
}

/**
 * A line written as a Bloomberg equity code whose market code no venue here answers to (`AAPL GP`, `KO
 * PG`, `AAPL ZZ Equity`, `SM PM`): one entry, refused with a suggestion unless it is a company's name, never two symbols.
 */
export function unknownBloombergMarket(raw: string): UnknownBloombergMarket | null {
  const typed = normalizeTyped(raw);
  const code = bloombergParts(typed);
  if (!code || code.parts.length !== 2 || (code.yellowKey && code.yellowKey !== "Equity")) return null;
  const [rootWord, marketWord] = code.parts as [string, string];
  const market = BLOOMBERG_MARKETS[marketWord.toUpperCase()];
  if (!bloombergRoot(rootWord) || !MARKET_CODE.test(marketWord) || (market && market.venues.length > 0)) return null;
  if (!code.yellowKey && !writtenAsCode(typed)) return null;
  if (!code.yellowKey && readNearMissListing(typed) != null) return null;
  return {
    typed, symbol: rootWord.toUpperCase(), market: marketWord.toUpperCase(), keyed: !!code.yellowKey,
    ...market?.name ? { unquoted: market.name } : {},
  };
}

/** The yellow keys that make a line one code whatever it names: an index, a currency, a commodity, a government bond. */
const CODE_YELLOW_KEYS: Readonly<Record<string, UnreadBloombergCode["yellowKey"]>> = {
  index: "Index", curncy: "Curncy", comdty: "Comdty", govt: "Govt",
};

/** A word of a code: capitals and digits (MOVE, GTJPY10Y, 1M, 25D), never a word of a name (Hang, Seng). */
const CODE_WORD = /^[A-Z0-9][A-Z0-9&./-]{0,15}$/;

/** A line written as a Bloomberg code that names nothing quoted here (`GTJPY10Y Govt`, `VXJ Index`, `USDJPY BGN Curncy`). */
export interface UnreadBloombergCode {
  typed: string;
  /** The words before the yellow key, in capitals: `GTJPY10Y`, `USDJPY BGN`. */
  code: string;
  yellowKey: "Index" | "Curncy" | "Comdty" | "Govt";
}

/**
 * A line written as a Bloomberg code with an index, currency, commodity or government bond key that no
 * symbol here is read from: one entry, refused with a hint, never split into words or searched for as a company's name (`MOVE Index` found a Stuttgart product named after the index, and `GTJPY10Y Govt` split into GTJPY10Y and the GOVT fund).
 */
export function unreadBloombergCode(raw: string): UnreadBloombergCode | null {
  const typed = normalizeTyped(raw);
  const words = typed.split(" ");
  const yellowKey = words.length >= 2 ? CODE_YELLOW_KEYS[words.at(-1)!.toLowerCase()] : undefined;
  if (!yellowKey) return null;
  const parts = words.slice(0, -1);
  if (parts.length > (yellowKey === "Curncy" ? 4 : 1)) return null;
  if (!parts.every((part) => CODE_WORD.test(part.toUpperCase()))) return null;
  if (/\p{Ll}/u.test(parts[0]!) && !/\d/.test(parts[0]!)) return null;
  if (readTerminalListingCode(typed)) return null;
  return { typed, code: parts.join(" ").toUpperCase(), yellowKey };
}

/** What to type instead where Bloomberg's ticker is not the venue's own code (MK, SP); null elsewhere. */
export function bloombergMarketHint(market: string | undefined): string | null {
  return (market && BLOOMBERG_MARKETS[market]?.hint) || null;
}

/** Whether the venue a code names is one the exchange table has no entry for yet (JAKARTA), so search alone can say what is listed there. */
export function isSearchOnlyVenue(exchange: string): boolean {
  return !!exchange && !isKnownExchangeCode(exchange);
}

/** Company legal forms written after a name. */
const LEGAL_FORMS: ReadonlySet<string> = new Set([
  "AG", "SE", "SA", "NV", "AB", "AS", "BV", "KK", "OY", "CO", "PLC", "ASA", "OYJ", "SPA", "LTD", "INC", "CORP", "LLC",
  "GMBH", "KGAA", "BHD", "TBK", "PCL",
]);

/** Whether a word is a company's legal form (`INC`, `AG`, `PLC`), the last word of a name. */
export function isLegalForm(word: string): boolean {
  return LEGAL_FORMS.has(word.toUpperCase());
}

/** Two words, the second a company's legal form (`SAP SE`, `VOLVO AB`): a name to look up before reading it as a code. */
export function endsInLegalForm(raw: string): boolean {
  const words = normalizeTyped(raw).split(" ");
  return words.length === 2 && LEGAL_FORMS.has(words[1]!.toUpperCase());
}

/** Bloomberg's code for each venue, the first the table lists for it: US for every US exchange, LN for LSE. */
const BLOOMBERG_CODE_OF_VENUE: ReadonlyMap<string, string> = (() => {
  const codes = new Map<string, string>();
  for (const [code, market] of Object.entries(BLOOMBERG_MARKETS)) {
    if (market.local === "china") continue;
    for (const venue of market.venues) if (venue && !codes.has(venue)) codes.set(venue, code);
  }
  return codes;
})();

/** `AAPL US` for AAPL on NASDAQ, `VOD LN` for VOD on LSE: a listing as Bloomberg writes it; null where no code here names its venue. */
export function bloombergCodeOf(symbol: string, exchange: string): string | null {
  const code = isUsListingExchange(exchange) ? "US" : BLOOMBERG_CODE_OF_VENUE.get(exchange);
  return code ? `${symbol} ${code}` : null;
}

const MAINLAND_INDICES: { code: string; exchange: "SSE" | "SZSE"; names: string[] }[] = [
  { code: "000001", exchange: "SSE", names: ["上证指数", "上证综指", "上证综合指数", "上海证券综合指数"] },
  { code: "000300", exchange: "SSE", names: ["沪深300", "沪深300指数"] },
  { code: "399001", exchange: "SZSE", names: ["深证成指", "深证成份指数", "深证成分指数"] },
  { code: "399006", exchange: "SZSE", names: ["创业板指", "创业板指数"] },
];

/** A bare code can also be an unrelated listing (000300 on KRX). Only offer the index alongside it. */
export function mainlandIndexForCode(code: string) {
  return MAINLAND_INDICES.find((index) => index.code === code);
}

export function mainlandIndexForName(name: string) {
  return MAINLAND_INDICES.find((entry) => entry.names.includes(name));
}

function mainlandListing(typed: string): string | undefined {
  const prefix = /^(SH|SZ)\.?(\d{6})$/.exec(typed);
  if (prefix) return getListingSymbol(prefix[2]!, prefix[1] === "SH" ? "SSE" : "SZSE");
  const shanghai = /^(\d{6})\.SH$/.exec(typed);
  if (shanghai) return getListingSymbol(shanghai[1]!, "SSE");
  const name = typed.replace(/^沪深 300/, "沪深300");
  const index = mainlandIndexForName(name);
  return index && getListingSymbol(index.code, index.exchange);
}

/** A symbol typed nearly as a listing's: what was typed and the working form it reads as. */
export interface NearMissListing {
  typed: string;
  /** An alternate spelling that identifies the listing without a correction. */
  exact?: true;
  /** The working spelling: 0700.HK, 6758.T, BRK-B. */
  symbol: string;
}

/**
 * `BP.`, `RR.`: London's code for a company with a two-letter symbol, which
 * the exchange writes with a dot to make three. No other venue writes a
 * trailing dot, though one can trail a US ticker by slip (`GE.`).
 */
const LONDON_DOTTED = /^([A-Z]{2})\.$/;

/**
 * A two-letter symbol written with London's trailing dot (`BP.`): what was
 * typed and the symbol (BP). Whether it is London's line (BP:LSE) or a US
 * ticker with a stray dot (`GE.`) is for where London lists it to say
 * (`resolveCliListing`). Null for anything else.
 */
export function readLondonDottedSymbol(raw: string): NearMissListing | null {
  const typed = raw.trim();
  const london = LONDON_DOTTED.exec(typed.toUpperCase());
  return london ? { typed, symbol: london[1]! } : null;
}

/** `BRK/B`: a US share class after a slash, as a broker writes it. One letter before the slash is a ratio or an abbreviation (P/E, N/A). */
const SLASH_CLASS = /^([A-Z]{2,5})\/([A-Z])$/;
/**
 * `700.HK`, `03042.HK`, `00700:HKEX`: a Hong Kong code without its leading
 * zeros, or with the five digits HKEXnews and the Product Key Facts print.
 * `3042.HKG` is the suffix some data vendors write for HKEX.
 */
const HONG_KONG_CODE = /^(\d{1,5})(\.HKG?|:HKEX)$/;

/** `6758.JP`, `MC.FP`: a symbol with a Bloomberg market code where a listing suffix goes. */
const MARKET_SUFFIX = /^([A-Z0-9]{1,10})\.([A-Z]{2})$/;
/**
 * The market codes read after a dot: those no listing suffix uses and no one
 * writes for another country. SE (Swiss, Sweden's ISO code), IT (Tel Aviv,
 * Italy's), PL (Lisbon, Poland's), GR (Germany, Greece's) and the like stay
 * as typed, and so does UN, which a Canadian unit trust writes (REI.UN).
 */
const MARKET_SUFFIX_CODES: ReadonlySet<string> = new Set([
  "JP", "JT", "LN", "FP", "GY", "NA", "IM", "SM", "AU", "TT", "IN", "IB", "FH", "DC", "NO", "AV", "PW", "BB", "SJ", "MM", "BZ", "CT", "CV",
]);

/** `SHY.US`, `BRK-B.US`: a US listing with the `.US` many data sites and downloads put after it. */
const US_SUFFIX = /^([A-Z0-9][A-Z0-9.-]{0,9})\.US$/;
/** `mbg-de`, `700-hk`, `bmw-de`: a listing suffix typed after a dash instead of a dot. Single-letter suffixes stay share classes (`BRK-B`). */
const DASHED_LISTING_SUFFIX = /^([A-Z0-9][A-Z0-9.]{0,9})-([A-Z]{2,3})$/;
/** US preferred stock series notation (`USB-PA`, `BAC-PL`, `BAC-PR`, `BAC-PS`): never rewrite to a foreign listing suffix. */
const US_PREFERRED_DASH_SUFFIX = /^P[A-Z]$/;
/** `vow3 de`, `bmw de`, `700 hk`: a listing suffix typed after a space instead of a dot. */
const SPACED_LISTING_SUFFIX = /^([A-Z0-9][A-Z0-9.-]{0,9}) ([A-Z]{2,3})$/;
/** Suffixes that collide with English words or other venues when typed lowercase after a space (`go to`, `what is`, `wall st`). */
const SPACED_SUFFIX_WORDS: ReadonlySet<string> = new Set(["TO", "IS", "AT", "HE", "ST", "PR", "CN"]);
/** Common English first words that should not be rewritten as tickers before a two-letter suffix. */
const SPACED_FIRST_WORDS: ReadonlySet<string> = new Set([
  "THE", "AND", "FOR", "WITH", "FROM", "THIS", "THAT", "WHAT", "HOW", "WHY", "WHO",
  "ALL", "NEW", "TOP", "BEST", "BUY", "SELL", "GO", "UP", "BACK", "DUE", "OUT", "OPEN",
  "BANK", "FUND", "BOND", "RATE", "NEWS", "PRICE", "STOCK", "INDEX", "YIELD", "OIL", "GOLD",
]);

function readListingSuffixNearMiss(typed: string, root: string, suffix: string): NearMissListing | null {
  if (suffix === "HK" || suffix === "HKG") {
    const hkCode = hongKongWorkingCode(root);
    return hkCode ? { typed, symbol: `${hkCode}.HK` } : null;
  }
  const dotted = `${root}.${suffix}`;
  return listingSuffixCandidate(dotted) ? { typed, symbol: dotted } : null;
}

/**
 * A symbol written nearly as a listing is (`700.HK`, `6758.JP`, `BRK/B`,
 * `SHY.US`, `mbg-de`, `vow3 de`), read as the working form (`0700.HK`,
 * `6758.T`, `BRK-B`, `SHY`, `MBG.DE`, `VOW3.DE`);
 * a Hong Kong code with HKEX's five digits (`03042.HK`, `00700:HKEX`) drops
 * its leading zeros (`3042.HK`, `0700:HKEX`). A Bloomberg market
 * code after the dot is that market's listing suffix (`MC.FP` is `MC.PA`),
 * `MARKET_SUFFIX_CODES` only, so `600519.SS` stays Shanghai. Null for
 * anything else.
 */
export function readNearMissListing(raw: string): NearMissListing | null {
  const typed = normalizeTyped(raw);
  const upper = typed.toUpperCase();
  const mainland = mainlandListing(upper);
  if (mainland) return { typed, symbol: mainland, exact: true };
  const slash = SLASH_CLASS.exec(upper);
  if (slash) return { typed, symbol: `${slash[1]}-${slash[2]}` };
  // No venue's suffix is .US: a US listing is its bare symbol.
  const us = US_SUFFIX.exec(upper);
  if (us) return { typed, symbol: us[1]! };
  const hongKong = HONG_KONG_CODE.exec(upper);
  const code = hongKong ? hongKongWorkingCode(hongKong[1]!) : null;
  const suffix = hongKong?.[2] === ".HKG" ? ".HK" : hongKong?.[2];
  if (hongKong) return code && (code !== hongKong[1] || suffix !== hongKong[2]) ? { typed, symbol: `${code}${suffix}` } : null;
  const suffixed = MARKET_SUFFIX.exec(upper);
  if (suffixed && MARKET_SUFFIX_CODES.has(suffixed[2]!) && !tickerHasListingSuffix(upper)) {
    const venue = BLOOMBERG_MARKETS[suffixed[2]!]!.venues[0]!;
    const symbol = getListingSymbol(suffixed[1]!, venue);
    return tickerHasListingSuffix(symbol) ? { typed, symbol } : null;
  }
  const dashed = DASHED_LISTING_SUFFIX.exec(upper);
  if (dashed && !tickerHasListingSuffix(upper) && !US_PREFERRED_DASH_SUFFIX.test(dashed[2]!)) {
    const resolved = readListingSuffixNearMiss(typed, dashed[1]!, dashed[2]!);
    if (resolved) return resolved;
  }
  const spaced = SPACED_LISTING_SUFFIX.exec(upper);
  if (spaced && !endsInLegalForm(typed) && readTerminalListingCode(typed) == null) {
    const [, root, spaceSuffix] = spaced as unknown as [string, string, string];
    // Lowercase multi-letter names like `nestle sw` stay company-name searches; short ticker roots, digit roots (`vow3 de`, `700 hk`), and all-caps codes (`BMW DE`) rewrite.
    const plausibleRoot = writtenAsCode(typed) || /\d/.test(root) || root.length <= 4;
    if (plausibleRoot && !SPACED_FIRST_WORDS.has(root)) {
      if (spaceSuffix === "SS") {
        // Uppercase `VOLVB SS` is Stockholm (readTerminalListingCode above); Shanghai codes are 6 digits.
        if (/^\d{6}$/.test(root)) return { typed, symbol: `${root}.SS` };
        return null;
      }
      if (!SPACED_SUFFIX_WORDS.has(spaceSuffix) || writtenAsCode(typed) || /\d/.test(root)) {
        const resolved = readListingSuffixNearMiss(typed, root, spaceSuffix);
        if (resolved) return resolved;
      }
    }
  }
  return null;
}

/** `TYO:7203`, `LON:LSEG`, `NASDAQ:AAPL`: an exchange's code, a colon, then the symbol, as spreadsheets and quote sites write a listing. */
const VENUE_FIRST = /^([A-Z][A-Z0-9]{1,11}):([A-Z0-9][A-Z0-9.&-]{0,19})$/;

/**
 * A listing written venue first, as Google Sheets and quote sites write it
 * (`TYO:7203`, `LON:LSEG`, `NASDAQ:AAPL`), read as the symbol on that venue
 * (`7203:JPX`, `LSEG:LSE`, `AAPL:NASDAQ`): the part before the colon is an
 * exchange code the app knows and the part after it is none, so `SAN:EPA`,
 * written symbol first, and `BATS:LSE`, whose symbol is also a venue's code,
 * stay as typed, as does a ticker before a two-letter market code (`ICE:US`,
 * `ASX:AU`, `BSE:IN`, `AMS:SW`), the code it is written symbol first with.
 * A code that names several venues (`TSE:7203`) is kept for the listing to
 * settle, as is a code Gloom Cloud reads as a venue the app has no code of
 * (`IDX:BBCA`, as Google Sheets writes Jakarta's, is `BBCA:IDX`, which the
 * listing reads as BBCA:JAKARTA). A prediction market's id (`KALSHI:...`) is
 * not a listing. Null for anything else.
 */
export function readVenueFirstListing(raw: string): NearMissListing | null {
  const typed = raw.trim();
  const match = VENUE_FIRST.exec(typed.toUpperCase());
  if (!match) return null;
  const [, code, symbol] = match as unknown as [string, string, string];
  if (!(isKnownExchangeCode(code) || typedExchangeVenue(code)) || isKnownExchangeCode(symbol) || typedExchangeVenue(symbol)
    || isPredictionMarketExchange(code)) return null;
  if (symbol.length === 2 && BLOOMBERG_MARKETS[symbol]) return null;
  return { typed, symbol: `${symbol}:${isSharedExchangeCode(code) ? code : canonicalExchange(code)}` };
}

/** `Read WFC.N as WFC:NYSE.`, for a command's warnings. */
export function terminalCodeReadAs(code: Pick<TerminalListingCode, "typed" | "key">): string {
  return `Read ${/\s/.test(code.typed) ? `"${code.typed}"` : code.typed} as ${code.key}.`;
}
