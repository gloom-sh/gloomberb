import { EXCHANGE_NOTATION } from "./exchange-notation.generated";
import { ALIAS_SUFFIX_ENTRIES, LISTING_SUFFIXES } from "./listing-suffixes";

/** Every spelling read as a venue, by the venue's code. */
export const CANONICAL_EXCHANGE_ALIASES: Readonly<Record<string, string>> = EXCHANGE_NOTATION.aliases;

/** What a listing key writes for a venue when it is not the code: its MIC (VOD:XLON). */
const PUBLIC_EXCHANGE_ALIASES: Readonly<Record<string, string>> = EXCHANGE_NOTATION.keyCodes;

export const EXCHANGE_TIME_ZONES: Record<string, string> = {
  NASDAQ: "America/New_York",
  NYSE: "America/New_York",
  ARCA: "America/New_York",
  AMEX: "America/New_York",
  BATS: "America/New_York",
  FWB: "Europe/Berlin",
  FWB2: "Europe/Berlin",
  XETRA: "Europe/Berlin",
  SWX: "Europe/Zurich",
  SFB: "Europe/Stockholm",
  HKEX: "Asia/Hong_Kong",
  JPX: "Asia/Tokyo",
  TSX: "America/Toronto",
  TSXV: "America/Toronto",
  CSE: "America/Toronto",
  EPA: "Europe/Paris",
  AMS: "Europe/Amsterdam",
  BRU: "Europe/Brussels",
  LIS: "Europe/Lisbon",
  BIT: "Europe/Rome",
  HEL: "Europe/Helsinki",
  CPH: "Europe/Copenhagen",
  OSL: "Europe/Oslo",
  ICEX: "Atlantic/Reykjavik",
  WSE: "Europe/Warsaw",
  PSE: "Europe/Prague",
  VIE: "Europe/Vienna",
  WBDM: "Europe/Vienna",
  TPEX: "Asia/Taipei",
  TWSE: "Asia/Taipei",
  NSE: "Asia/Kolkata",
  BSE: "Asia/Kolkata",
  LSE: "Europe/London",
  ASX: "Australia/Sydney",
  SGX: "Asia/Singapore",
  XPHS: "Asia/Manila",
  HOSE: "Asia/Ho_Chi_Minh",
  HNX: "Asia/Ho_Chi_Minh",
  UPCOM: "Asia/Ho_Chi_Minh",
  KRX: "Asia/Seoul",
  KOSDAQ: "Asia/Seoul",
  NZX: "Pacific/Auckland",
  SSE: "Asia/Shanghai",
  SZSE: "Asia/Shanghai",
  BJSE: "Asia/Shanghai",
  MSE: "Asia/Ulaanbaatar",
  UZSE: "Asia/Tashkent",
  COLOMBO: "Asia/Colombo",
  KASE: "Asia/Almaty",
  BVL: "America/Lima",
  NGX: "Africa/Lagos",
  BMV: "America/Mexico_City",
  B3: "America/Sao_Paulo",
  BYMA: "America/Argentina/Buenos_Aires",
  JSE: "Africa/Johannesburg",
  TASE: "Asia/Jerusalem",
  TADAWUL: "Asia/Riyadh",
  QE: "Asia/Qatar",
  BHB: "Asia/Bahrain",
  DFM: "Asia/Dubai",
  MSX: "Asia/Muscat",
  KUWAIT: "Asia/Kuwait",
  EGX: "Africa/Cairo",
  BIST: "Europe/Istanbul",
  CCC: "UTC",
  HYPERLIQUID: "UTC",
  BINANCE: "UTC",
  BYBIT: "UTC",
  OKX: "UTC",
  DERIBIT: "UTC",
  DYDX: "UTC",
};

/** Venue names by canonical code, for output that names the listing a command resolved ("Euronext Paris (EPA)"). */
const EXCHANGE_NAMES: Readonly<Record<string, string>> = EXCHANGE_NOTATION.names;

const KNOWN_EXCHANGE_CODES: ReadonlySet<string> = new Set([
  ...Object.keys(CANONICAL_EXCHANGE_ALIASES),
  ...Object.values(CANONICAL_EXCHANGE_ALIASES),
  ...Object.keys(EXCHANGE_TIME_ZONES),
  ...Object.keys(EXCHANGE_NAMES),
]);

/** Whether a code (any spelling the alias table takes) names a venue the app knows. */
export function isKnownExchangeCode(value?: string): boolean {
  const normalized = normalizeExchange(value);
  return !!normalized && KNOWN_EXCHANGE_CODES.has(normalized);
}

/**
 * The venue a code the app does not know names where a listing is typed with it: IDX and XIDX are the
 * Indonesia Stock Exchange (JAKARTA), KLSE Bursa Malaysia, BKK the Stock Exchange of Thailand (the notation table's `typedAliases`, Gloom Cloud's own reading).
 */
export function typedExchangeVenue(value?: string): string | undefined {
  const normalized = normalizeExchange(value);
  if (!normalized || KNOWN_EXCHANGE_CODES.has(normalized)) return undefined;
  return EXCHANGE_NOTATION.typedAliases[normalized];
}

/** Gloom Cloud's own venue names among `typedAliases` (JAKARTA, SET), the US venues apart: a US listing's key is its bare symbol. */
const CLOUD_VENUES: ReadonlySet<string> = new Set(
  Object.values(EXCHANGE_NOTATION.typedAliases).filter((venue) => venue !== "TXSE" && venue !== "CBOE"),
);

/**
 * Whether a key that ends in this code is read as the venue's listing (`ENI:BIT`, `BBCA:JAKARTA`). A broker's or a
 * feed's own name for a venue (BVME, OTC MARKETS OTCPK) opens nothing.
 */
export function isReadableVenue(value?: string): boolean {
  return isKnownExchangeCode(value) || CLOUD_VENUES.has(canonicalExchange(value));
}

/** "Warsaw Stock Exchange" for a venue with a name, the canonical code otherwise (NASDAQ, whose name is its code). */
export function exchangeName(value?: string): string {
  const code = canonicalExchange(value);
  return EXCHANGE_NAMES[code] ?? code;
}

/** "Euronext Paris (EPA)" for a venue with a name, the canonical code otherwise; `US` for a US index's feed code (SNP). */
export function exchangeLabel(value?: string): string {
  const market = usIndexPublisherMarket(value);
  if (market) return market;
  const code = canonicalExchange(value);
  const name = EXCHANGE_NAMES[code];
  return name ? `${name} (${code})` : code;
}

export function normalizeSymbol(value: string): string {
  return value.trim().toUpperCase();
}

function normalizeExchange(value?: string): string {
  return (value ?? "").trim().toUpperCase();
}

export function canonicalExchange(value?: string): string {
  const normalized = normalizeExchange(value);
  return CANONICAL_EXCHANGE_ALIASES[normalized] ?? normalized;
}

/** Every suffix a listing is written with, beside its venue's canonical code. */
export const HOST_SUFFIX_ENTRIES: ReadonlyArray<readonly [venue: string, suffix: string]> = [
  ...Object.entries(LISTING_SUFFIXES).map(([venue, suffix]) => [canonicalExchange(venue), suffix] as const),
  ...ALIAS_SUFFIX_ENTRIES,
];

/**
 * Codes people type for more than one venue, the venue `canonicalExchange`
 * reads them as first. TSE is the Tokyo Stock Exchange's own short name, and
 * the code brokers and quote sites give Toronto; KRX is the Korea Exchange,
 * which runs both KOSPI and KOSDAQ; EURONEXT runs Paris, Amsterdam, Brussels,
 * Lisbon, Oslo and Milan. Data that arrives with one (a broker's contract)
 * keeps the first venue; a listing typed with one is the venue its symbol
 * trades on.
 */
const SHARED_EXCHANGE_CODES: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  Object.entries(EXCHANGE_NOTATION.sharedCodes).map(([code, shared]) => [code, shared.venues]),
);

/** Whether a typed exchange code names more than one venue (TSE: Tokyo or Toronto). */
export function isSharedExchangeCode(value?: string): boolean {
  return normalizeExchange(value) in SHARED_EXCHANGE_CODES;
}

/**
 * Every venue a typed exchange code can name, as canonical codes: TSE is
 * TSX or JPX, PAR is EPA, IDX is JAKARTA (or IDX, where a row is saved on
 * it). Empty for no code.
 */
export function exchangeCodeVenues(value?: string): string[] {
  const normalized = normalizeExchange(value);
  if (!normalized) return [];
  // A typed spelling of a venue (IDX) is that venue, or the spelling a row was saved under before it was read.
  const typed = typedExchangeVenue(normalized);
  if (typed) return [typed, normalized];
  return [...(SHARED_EXCHANGE_CODES[normalized] ?? [canonicalExchange(normalized)])];
}

/** The exchange code after a listing key's colon, as typed: TSE for 7203:TSE; "" when there is none. */
export function typedExchangeCode(key: string): string {
  const normalized = normalizeSymbol(key);
  const separator = normalized.lastIndexOf(":");
  return separator > 0 ? normalized.slice(separator + 1) : "";
}

/**
 * The US primary listing venues, as canonical exchanges. All of them trade the
 * US regular and extended-hours sessions.
 */
export const US_LISTING_EXCHANGES: ReadonlySet<string> = new Set(["NASDAQ", "NYSE", "AMEX", "ARCA", "BATS"]);

export function isUsListingExchange(value?: string): boolean {
  return US_LISTING_EXCHANGES.has(canonicalExchange(value));
}

/**
 * The feeds a US index's quote names in place of a venue: its publisher's
 * (S&P's SNP, Dow Jones's DJI, Nasdaq's NIM and NASDAQ GIDS, FTSE Russell's
 * WCB) or Cboe's. They are codes, not markets: a reader is told the market
 * they follow, `US` (usIndexPublisherMarket).
 */
const US_INDEX_PUBLISHERS: ReadonlySet<string> = new Set([
  "SNP", "DJI", "NIM", "NASDAQ GIDS", "WCB", "CXI", "CBOE INDICES", "CHICAGO OPTIONS",
]);

/** `US` for a US index's publisher feed code (SNP, DJI, NASDAQ GIDS); null for anything else. */
export function usIndexPublisherMarket(value?: string): "US" | null {
  const code = (value ?? "").trim().toUpperCase();
  return code && (US_INDEX_PUBLISHERS.has(code) || US_INDEX_PUBLISHERS.has(canonicalExchange(code))) ? "US" : null;
}

/**
 * A US share class's spellings, the dotted one first: BRK.B, BRK-B and BRK/B
 * are one listing, and so one row. Null for any other symbol, and for one on
 * a venue abroad (RCI-B on TSX is that venue's own code).
 */
export function usShareClassSpellings(symbol: string, exchange?: string | null): string[] | null {
  const match = /^([A-Z]{1,5})[.\-/]([A-Z])$/.exec(symbol.trim().toUpperCase());
  const venue = canonicalExchange(exchange ?? "");
  if (!match || (venue && !isUsEquityExchange(venue))) return null;
  return [`${match[1]}.${match[2]}`, `${match[1]}-${match[2]}`, `${match[1]}/${match[2]}`];
}

/** Canonical US over-the-counter venues: OTC, and the OTC Markets tiers' listing codes. */
const US_OTC_EXCHANGES: ReadonlySet<string> = new Set(["OTC", "PINK", "PNK", "OQB", "OQX", "OEM", "OBB"]);

/** Canonical US equity venues: the listing exchanges plus other lit and OTC venues. */
const US_EQUITY_EXCHANGES: ReadonlySet<string> = new Set([
  ...US_LISTING_EXCHANGES,
  "BYX",
  "IEX",
  ...US_OTC_EXCHANGES,
]);

/**
 * A US over-the-counter venue, by its code (OTC, PNK, OQX) or as a quote
 * names it ("OTC MARKETS OTCPK" for TCEHY, "Other OTC").
 */
export function isUsOtcVenue(value?: string): boolean {
  const venue = canonicalExchange(value);
  return US_OTC_EXCHANGES.has(venue) || /^(?:OTC MARKETS\b|OTC(?:PK|QX|QB|ID|BB|B|M|Q)$|OID$|PINX$|EXPM$|NASDAQ OTCBB$|PINK SHEETS$|OTHER OTC$)/.test(venue);
}

/** A US venue a stock or fund trades on, listed or over the counter. */
export function isUsEquityExchange(value?: string): boolean {
  return US_EQUITY_EXCHANGES.has(canonicalExchange(value));
}

export function resolveExchangeTimeZone(value?: string): string | null {
  const canonical = canonicalExchange(value);
  return canonical ? EXCHANGE_TIME_ZONES[canonical] ?? null : null;
}

export function publicExchange(value?: string): string {
  const canonical = canonicalExchange(value);
  return PUBLIC_EXCHANGE_ALIASES[canonical] ?? canonical;
}

/**
 * Prediction-market venues. A market is saved venue first, `KALSHI:KXGREENLAND-29`,
 * the reverse of a listing key, so what follows the colon is its market id.
 */
const PREDICTION_MARKET_EXCHANGES: ReadonlySet<string> = new Set(["KALSHI"]);

/** Whether an exchange code is a prediction-market venue's. */
export function isPredictionMarketExchange(value?: string): boolean {
  return PREDICTION_MARKET_EXCHANGES.has(canonicalExchange(value));
}

export function parsePublicTickerKey(value: string): { symbol: string; exchange?: string } {
  const normalized = normalizeSymbol(value);
  const venueEnd = normalized.indexOf(":");
  if (venueEnd > 0 && PREDICTION_MARKET_EXCHANGES.has(normalized.slice(0, venueEnd))) {
    // What follows the colon is the market id, not an exchange.
    const marketId = normalized.slice(venueEnd + 1);
    if (marketId && !marketId.includes(":")) return { symbol: marketId, exchange: normalized.slice(0, venueEnd) };
  }
  const separator = normalized.lastIndexOf(":");
  if (separator <= 0 || separator === normalized.length - 1) return { symbol: normalized };
  const exchange = canonicalExchange(normalized.slice(separator + 1));
  let symbol = normalized.slice(0, separator);
  // Older callers could append the same exchange more than once. Repair only
  // repeated aliases of that exchange, preserving any other symbol content.
  for (let nested = symbol.lastIndexOf(":"); nested > 0; nested = symbol.lastIndexOf(":")) {
    if (canonicalExchange(symbol.slice(nested + 1)) !== exchange) break;
    symbol = symbol.slice(0, nested);
  }
  return { symbol, exchange };
}

/**
 * A key read beside the exchange its listing is known on. A venue in the key wins, and the exchange settles a
 * code several venues share: 7203:TSE saved on JPX is Tokyo's, where the key alone reads as Toronto's.
 */
export function parseListingKey(key: string, exchange?: string): { symbol: string; exchange?: string } {
  const parsed = parsePublicTickerKey(key);
  if (!exchange) return parsed;
  const venue = canonicalExchange(exchange);
  return parsed.exchange && !SHARED_EXCHANGE_CODES[typedExchangeCode(key)]?.includes(venue) ? parsed : { symbol: parsed.symbol, exchange: venue };
}

/**
 * Whether two keys name the same listing, each written bare or with its venue
 * (ETH and ETH:ARCA): the symbols agree, and so do the venues where both name
 * one. A pane that draws a listing under the key it was asked for and one that
 * names its bare symbol both match the request; ETH:ARCA and ETH:NASDAQ do not.
 */
export function sameListingKey(left: string, right: string): boolean {
  const a = parsePublicTickerKey(left), b = parsePublicTickerKey(right);
  return a.symbol === b.symbol && (!a.exchange || !b.exchange || a.exchange === b.exchange);
}

export function canonicalTickerKey(symbol: string, exchange?: string): string {
  // An explicit listing in the symbol wins over remembered/default metadata.
  const parsed = parseListingKey(symbol, exchange);
  const canonical = parsed.exchange;
  return canonical ? `${parsed.symbol}:${canonical}` : parsed.symbol;
}

/**
 * A key as a person reads it: a listing by its venue's own code (`9992:XHKG` is `9992:HKEX`, `AAPL:XNAS` is
 * `AAPL:NASDAQ`), as titles, legends and exports name it. Anything else (a bare symbol, `FRED:DFII10`,
 * `CAP:bitcoin:hashrate`) stays as written. Display only: a stored key keeps its form.
 */
export function displayTickerKey(key: string): string {
  const parsed = parsePublicTickerKey(key);
  if (parsed.symbol.startsWith("^") && parsed.exchange) return parsed.symbol;
  return isKnownExchangeCode(parsed.exchange) ? canonicalTickerKey(key) : key;
}

/** A venue by the MIC a stored key writes for it (`XHKG` is HKEX), for the venues whose key code is not their own. */
const VENUE_BY_KEY_CODE: ReadonlyMap<string, string> = new Map(
  Object.entries(EXCHANGE_NOTATION.keyCodes).filter(([venue, code]) => venue !== code).map(([venue, code]) => [code, venue]),
);

/** A stored listing key in running text: a symbol, a colon and a key code (`0700:XHKG`, `XYZ:XNYS`). */
const STORED_LISTING_KEY = new RegExp(
  `(?<![\\w:.^=-])([A-Z0-9^][A-Z0-9.^=-]*):(${[...VENUE_BY_KEY_CODE.keys()].join("|")})(?![\\w:])`,
  "g",
);

/**
 * Text with every stored listing key in it written as a person types it, by
 * its venue's own code (displayTickerKey): "No data for 0700:XHKG" reads "No
 * data for 0700:HKEX", as titles, cards and the command bar name it. Anything
 * else stays as written. For text a pane or the CLI shows that may carry a key
 * as it was stored: an error, a state's title, a window's saved title.
 */
export function displayListingKeys(text: string): string {
  if (!text.includes(":")) return text;
  return text.replace(STORED_LISTING_KEY, (_match, symbol: string, code: string) => `${symbol}:${VENUE_BY_KEY_CODE.get(code)!}`);
}

/**
 * A stored key as the listing a request names: a row saved under its venue's
 * code (`ES3:XSES`, as a key is when another listing holds the bare symbol)
 * is ES3 on SGX, as `D05` on SGX is D05 there. A key whose suffix names no
 * venue (`FRED:DFII10`) is requested as stored, on the row's exchange.
 */
export function storedKeyListing(key: string, exchange?: string): { symbol: string; exchange: string } {
  const parsed = key.includes(":") ? parseListingKey(key, exchange) : null;
  return parsed?.exchange && isKnownExchangeCode(parsed.exchange)
    ? { symbol: parsed.symbol, exchange: parsed.exchange }
    : { symbol: key, exchange: exchange ?? "" };
}

export function publicTickerKey(symbol: string, exchange?: string): string {
  const parsed = parseListingKey(symbol, exchange);
  const publicValue = publicExchange(parsed.exchange);
  if (parsed.symbol.startsWith("^") && publicValue && (usIndexPublisherMarket(publicValue) || /\s/.test(publicValue))) {
    return parsed.symbol;
  }
  return publicValue ? `${parsed.symbol}:${publicValue}` : parsed.symbol;
}

/** What follows the symbol in each key a listing on a venue can be saved under, by venue. */
const keyEndings = new Map<string, readonly string[]>();

function listingKeyEndings(venue: string): readonly string[] {
  const known = keyEndings.get(venue);
  if (known) return known;
  // The US venues share one namespace: a row on any of them is the US line.
  const venues = [...new Set(US_LISTING_EXCHANGES.has(venue) ? [venue, ...US_LISTING_EXCHANGES] : [venue])];
  const codes = [CANONICAL_EXCHANGE_ALIASES, EXCHANGE_NOTATION.typedAliases, SHARED_EXCHANGE_CODES].flatMap((table) => Object.keys(table))
    .filter((code) => /^\S+$/.test(code) && exchangeCodeVenues(code).some((entry) => venues.includes(entry)));
  const suffixes = HOST_SUFFIX_ENTRIES.filter(([code, suffix]) => suffix && venues.includes(listingVenueCode(code))).map(([, suffix]) => suffix);
  const endings = [...new Set([
    "",
    ...venues.flatMap((entry) => [`:${publicExchange(entry)}`, `:${entry}`]),
    ...codes.map((code) => `:${code}`),
    ...suffixes,
  ])];
  keyEndings.set(venue, endings);
  return endings;
}

/** A listing's symbol as it can be written: Hong Kong's with its zeros added or left out, a share class with a dot, a dash or a slash. */
function listingSymbolSpellings(symbol: string, venue: string): readonly string[] {
  if (venue === "HKEX" && /^\d{1,5}$/.test(symbol)) {
    const digits = symbol.replace(/^0+(?=\d)/, "");
    return [symbol, digits.padStart(4, "0"), digits, digits.padStart(5, "0")];
  }
  if (venue === "LSE" && /^[A-Z0-9]{1,5}[.-][A-Z]$/.test(symbol)) return [symbol, symbol.replace(".", "-"), symbol.replace("-", ".")];
  return [symbol, ...usShareClassSpellings(symbol, venue) ?? []];
}

/** The venue an exchange code names, a typed spelling the app does not save read as its venue (IDX is JAKARTA). */
export function listingVenueCode(value?: string): string {
  const venue = typedExchangeVenue(value) ?? canonicalExchange(value);
  // Older listing suffix tables also use these names for Kuala Lumpur and Madrid.
  if (venue === "MYX") return "BURSAMY";
  if (venue === "BM") return "MCE";
  return venue;
}

/**
 * Every key the listing of `symbol` on `venue` (`listingVenueCode`) can be saved under, the app's own first:
 * 600519, 600519:XSHG, 600519:SSE, then the venue's other codes and suffixes (600519:SHA, 600519.SS). The bare
 * key, a code several venues share (7203:TSE) and a suffix name the listing only when the row's own venue does.
 */
export function listingKeySpellings(symbol: string, venue: string): string[] {
  const endings = listingKeyEndings(venue);
  return [...new Set(listingSymbolSpellings(symbol, venue))].flatMap((spelling) => endings.map((ending) => spelling + ending));
}
