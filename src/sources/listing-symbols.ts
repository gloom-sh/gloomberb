import { CANONICAL_EXCHANGE_ALIASES, canonicalExchange, parsePublicTickerKey, usShareClassSpellings } from "../utils/exchanges";

const EXCHANGE_SUFFIX_MAP: Record<string, string> = {
  NASDAQ: "", NMS: "", NYSE: "", AMEX: "", ARCA: "", NYSEArca: "", BATS: "", BYX: "", IEX: "", PINK: "", OTC: "",
  TSX: ".TO", VENTURE: ".V", CSE2: ".CN", CNSX: ".CN",
  TYO: ".T", JPX: ".T", TSEJ: ".T",
  HKEX: ".HK", SEHK: ".HK", HKG: ".HK",
  SSE: ".SS", SHG: ".SS", SZSE: ".SZ", SHE: ".SZ",
  TWSE: ".TW", TPE: ".TW", TPEX: ".TWO",
  KRX: ".KS", KSE: ".KS", KOSDAQ: ".KQ",
  SGX: ".SI", SES: ".SI",
  IDX: ".JK",
  NSE: ".NS", BSE: ".BO",
  ASX: ".AX", NZE: ".NZ",
  SET: ".BK", BKK: ".BK", KLSE: ".KL", MYX: ".KL", PSE: ".PS", XPHS: "", HOSE: ".VN", HNX: "",
  LSE: ".L", LSEETF: ".L",
  XETRA: ".DE", XETR: ".DE", IBIS: ".DE", IBIS2: ".DE", FWB: ".F", FWB2: ".F", GETTEX: ".DE", TGATE: ".DE", SWB: ".SG",
  EURONEXT: ".AS", AEB: ".AS", AMS: ".AS", SBF: ".PA", EPA: ".PA", "ENEXT.BE": ".BR", BRU: ".BR", BVL: ".LS", LIS: ".LS",
  // MCE and VIE are Madrid and Vienna as Gloom Cloud names them (REP.MC, OMV.VI).
  BVME: ".MI", BIT: ".MI", BM: ".MC", MCE: ".MC",
  SIX: ".SW", EBS: ".SW", SWX: ".SW",
  SFB: ".ST", Stockholm: ".ST", OMX: ".ST", CPH: ".CO", HEX: ".HE", HEL: ".HE", OSE: ".OL", OSL: ".OL", OMXNO: ".OL", ICEX: ".IC",
  VSE: ".VI", VIE: ".VI", WSE: ".WA", GPW: ".WA", PRA: ".PR", BUX: ".BD", ATHEX: ".AT", BVB: ".RO", BIST: ".IS",
  TASE: ".TA",
  MSX: ".OM",
  JSE: ".JO",
  BHB: ".BH",
  BVMF: ".SA", MEXI: ".MX", BMV: ".MX", BYMA: ".BA", BCS: ".SN",
  TADAWUL: ".SR", QE: ".QA", DFM: ".AE", KUWAIT: ".KW",
  EGX: ".CA",
  // The Pakistan Stock Exchange (OGDC.KA, Karachi).
  PSX: ".KA",
  // The Nigerian Exchange (DANGCEM.LG, Lagos).
  NGX: ".LG",
};

const EXCHANGE_FALLBACKS: Record<string, string[]> = {
  TSE: [".TO", ".T"],
  KRX: [".KS", ".KQ"], KSE: [".KS", ".KQ"],
  TWSE: [".TW", ".TWO"], TPE: [".TW", ".TWO"], TPEX: [".TWO", ".TW"],
  FWB2: [".F", ".DE"],
  EURONEXT: [".AS", ".PA", ".BR"], AEB: [".AS", ".PA", ".BR"], SBF: [".PA", ".AS", ".BR"],
};

const GENERIC_SUFFIX_FALLBACKS = [
  "", ".HK", ".T", ".TO", ".KS", ".KQ", ".TW", ".TWO", ".SS", ".SZ",
  ".AS", ".PA", ".BR", ".DE", ".F", ".L", ".MI", ".MC", ".SW", ".AX",
  ".SI", ".JK", ".OL", ".ST", ".CO", ".HE", ".NS", ".BO", ".SA",
  ".BK", ".KL", ".NZ", ".JO", ".TA", ".WA", ".VI",
];

// Alternate venue suffixes that resolve to an existing canonical venue without replacing its primary suffix
// (for example .IL for London International Order Book depositary receipts on LSE).
const ALIAS_SUFFIX_ENTRIES: ReadonlyArray<readonly [string, string]> = [
  ["LSE", ".IL"],
];

const KNOWN_SUFFIXES = new Set(
  Object.values(EXCHANGE_SUFFIX_MAP).filter(Boolean)
    .concat(GENERIC_SUFFIX_FALLBACKS.filter(Boolean))
    .concat(ALIAS_SUFFIX_ENTRIES.map(([, suffix]) => suffix)),
);

// The legacy PSE suffix entry means the Philippines; the host's PSE means Prague (.PR).
const isLegacyPhilippinesEntry = ([venue, suffix]: readonly [string, string]) => venue === "PSE" && suffix === ".PS";
const LISTING_SUFFIXES: Record<string, string> = Object.fromEntries(
  Object.entries(EXCHANGE_SUFFIX_MAP).filter((entry) => !isLegacyPhilippinesEntry(entry)),
);
const HOST_SUFFIX_ENTRIES = [
  ...Object.entries(LISTING_SUFFIXES).map(([venue, suffix]) => [canonicalExchange(venue), suffix] as const),
  ...ALIAS_SUFFIX_ENTRIES,
];
const KNOWN_HOST_VENUES = new Set(Object.values(CANONICAL_EXCHANGE_ALIASES));
/** A venue's suffix by its canonical code, for a code the table spells another way (B3 for BVMF's .SA, PSE for PRA's .PR). */
const CANONICAL_SUFFIXES = new Map<string, string>();
for (const [venue, suffix] of HOST_SUFFIX_ENTRIES) if (!CANONICAL_SUFFIXES.has(venue)) CANONICAL_SUFFIXES.set(venue, suffix);

function listingSuffix(canonical: string, exchange: string): string | undefined {
  return LISTING_SUFFIXES[canonical] ?? LISTING_SUFFIXES[exchange] ?? CANONICAL_SUFFIXES.get(canonical);
}

export function getListingSymbol(ticker: string, exchange: string): string {
  const qualified = parsePublicTickerKey(ticker);
  ticker = qualified.symbol;
  exchange = qualified.exchange || exchange;
  if (tickerHasListingSuffix(ticker, exchange)) return ticker;
  const canonical = canonicalExchange(exchange) || exchange;
  return `${normalizeListingTicker(ticker, canonical)}${listingSuffix(canonical, exchange) ?? ""}`;
}

export function getListingSymbolsToTry(
  ticker: string,
  exchange: string,
  options: { exactExchange?: boolean } = {},
): string[] {
  const qualified = parsePublicTickerKey(ticker);
  ticker = qualified.symbol;
  exchange = qualified.exchange || exchange;
  const canonical = canonicalExchange(exchange) || exchange;
  // Explicit listings may use symbol spelling alternatives, but must not
  // resolve an unknown exchange to the default US suffix or try another venue.
  const exactSuffix = options.exactExchange
    ? HOST_SUFFIX_ENTRIES.find(([venue]) => venue === canonical)?.[1]
    : undefined;
  if (options.exactExchange && exactSuffix === undefined) return [];
  if (tickerHasListingSuffix(ticker, exchange)) {
    if (options.exactExchange && !HOST_SUFFIX_ENTRIES.some(([venue, suffix]) => venue === canonical && suffix && ticker.endsWith(suffix))) return [];
    return [ticker];
  }

  const normalized = normalizeListingTicker(ticker, canonical);
  const dotVariant = normalized.includes(".") ? normalized.replace(/\./g, "-") : null;

  if (!canonical) {
    const symbols = new Set<string>();
    const candidates = [normalized];
    if (dotVariant) candidates.unshift(dotVariant);
    if (/^\d+$/.test(normalized) && normalized.length < 4) {
      candidates.push(normalized.padStart(4, "0"));
    }
    for (const candidate of candidates) {
      for (const suffix of GENERIC_SUFFIX_FALLBACKS) symbols.add(`${candidate}${suffix}`);
    }
    return Array.from(symbols);
  }

  const fallbacks = options.exactExchange
    ? undefined
    : EXCHANGE_FALLBACKS[canonical] ?? EXCHANGE_FALLBACKS[exchange];
  if (fallbacks) {
    const results = fallbacks.map((suffix) => `${normalized}${suffix}`);
    if (dotVariant) results.unshift(...fallbacks.map((suffix) => `${dotVariant}${suffix}`));
    return results;
  }

  const primary = options.exactExchange ? `${normalized}${exactSuffix}` : getListingSymbol(ticker, canonical);
  if (dotVariant) {
    const suffix = exactSuffix ?? listingSuffix(canonical, exchange) ?? "";
    return [`${dotVariant}${suffix}`, primary];
  }
  return [primary];
}

/**
 * US listings whose own last letters are also a venue's suffix: McCormick's voting class (.V is TSX Venture's)
 * and the preferred shares without a series letter (.PR is Prague's). Add a new listing of that kind here.
 */
const US_SYMBOLS_ON_A_VENUE_SUFFIX: ReadonlySet<string> = new Set([
  "MKC.V", "DCOM.PR", "ETI.PR", "PHXE.PR", "TFIN.PR", "TY.PR",
]);

/** A preferred share with its series: BAC.PR.L is not on London, nor MET.PR.F on Frankfurt. Toronto's are written so too. */
const PREFERRED_SERIES = /^[A-Z]{1,6}\.PR\.[A-Z]$/;

/**
 * Whether a symbol ends in a venue's suffix: VOD.L, 7203.T, CEZ.PR. The last letters of MKC.V, TY.PR and
 * BAC.PR.L are their own, so they end in none, unless `exchange` is the venue those letters name.
 */
export function tickerHasListingSuffix(ticker: string, exchange?: string): boolean {
  const dot = ticker.lastIndexOf(".");
  if (dot < 0 || !KNOWN_SUFFIXES.has(ticker.slice(dot))) return false;
  const symbol = ticker.toUpperCase();
  if (!US_SYMBOLS_ON_A_VENUE_SUFFIX.has(symbol) && !PREFERRED_SERIES.test(symbol)) return true;
  return !!exchange && listingSuffixMatchesExchange(symbol, exchange);
}

/** Positive venue evidence for a stored listing, including suffixes shared by several venues. */
export function listingSuffixMatchesExchange(ticker: string, exchange: string): boolean {
  const dot = ticker.lastIndexOf(".");
  if (dot < 0) return false;
  const suffix = ticker.slice(dot);
  const canonical = canonicalExchange(exchange);
  return HOST_SUFFIX_ENTRIES.some(([venue, entry]) => venue === canonical && entry === suffix);
}

/** Unknown venue mappings cannot establish a suffix conflict. */
export function listingSuffixConflictsWithExchange(ticker: string, exchange: string): boolean {
  if (!tickerHasListingSuffix(ticker, exchange)) return false;
  const canonical = canonicalExchange(exchange);
  const suffixes = HOST_SUFFIX_ENTRIES
    .filter(([venue]) => venue === canonical)
    .map(([, suffix]) => suffix);
  return suffixes.length > 0 && !suffixes.includes(ticker.slice(ticker.lastIndexOf(".")));
}

/**
 * The venue a vendor's suffix names, whatever else it could be: GARAN.IS is
 * GARAN on BIST, 7203.T 7203 on JPX, and ABC.V reads as ABC on TSXV, though it
 * may be a class on NYSE. For a caller that confirms it, by a row
 * saved on that venue or the listing's own quote (`listingSuffixVenue`). Null
 * for a symbol without a venue suffix (BRK.B, MKC.V unless sent with TSXV) and
 * a suffix several venues share.
 */
export function listingSuffixCandidate(ticker: string, exchange?: string): { symbol: string; exchange: string } | null {
  if (!tickerHasListingSuffix(ticker, exchange)) return null;
  const dot = ticker.lastIndexOf(".");
  const suffix = ticker.slice(dot);
  // The one host venue the suffix names, else the one venue the table names for it (BIST, which the host table lacks).
  const venues = new Set(HOST_SUFFIX_ENTRIES.filter(([, entry]) => entry === suffix).map(([venue]) => venue));
  const venue = listingSuffixExchange(ticker, exchange) ?? (venues.size === 1 ? [...venues][0] : undefined);
  return venue ? { symbol: ticker.slice(0, dot), exchange: venue } : null;
}

/** Identity of a resolved listing, independent of venue and share-class spelling. */
export function resolvedListingKey(key: string, exchange?: string): string {
  const parsed = parsePublicTickerKey(key);
  const rawVenue = parsed.exchange || canonicalExchange(exchange);
  const venue = rawVenue === "IOB" ? "LSE" : rawVenue;
  const suffix = listingSuffixCandidate(parsed.symbol, venue);
  const matchedSuffix = suffix && (!venue || canonicalExchange(suffix.exchange) === venue) ? suffix : null;
  const market = venue || canonicalExchange(matchedSuffix?.exchange);
  const symbol = hongKongListingCode(matchedSuffix?.symbol ?? parsed.symbol, market);
  const shareClass = market === "LSE"
    ? symbol.replace(/^([A-Z0-9]{1,5})[.-]([A-Z])$/, "$1.$2")
    : market ? usShareClassSpellings(symbol, market)?.[0] ?? symbol : symbol;
  return market ? `${shareClass}:${market}` : shareClass;
}

/**
 * The listing a suffixed symbol stands for, when that is settled:
 * GARAN.IS is GARAN on BIST, VOD.L and SMSN.IL on LSE are VOD and SMSN there.
 * A venue the table knows settles it, either way: its own suffix maps, another's
 * (ABC.V on NYSE, a share class) does not. With no venue, or one the
 * table does not know (IST, JNB, IOB), the suffix's own venue is read for a suffix
 * of two letters or more; a one-letter suffix is also a US class letter (BRK.B),
 * so it maps only when a venue agrees. Null when it does not map.
 */
export function listingSuffixVenue(ticker: string, exchange?: string): { symbol: string; exchange: string } | null {
  const candidate = listingSuffixCandidate(ticker, exchange);
  if (!candidate) return null;
  const suffix = ticker.slice(ticker.lastIndexOf("."));
  const rawGiven = canonicalExchange(exchange);
  const given = rawGiven === "IOB" ? "LSE" : rawGiven;
  // SMART routes for a broker; it names no venue.
  const suffixes = given && given !== "SMART" ? HOST_SUFFIX_ENTRIES.filter(([venue]) => venue === given).map(([, entry]) => entry) : [];
  if (suffixes.length > 0) return suffixes.includes(suffix) ? { symbol: candidate.symbol, exchange: given } : null;
  return suffix.length > 2 ? candidate : null;
}

/** Infer a venue only when the suffix names one recognized host exchange. */
export function listingSuffixExchange(ticker: string, exchange?: string): string | undefined {
  if (!tickerHasListingSuffix(ticker, exchange)) return undefined;
  const suffix = ticker.slice(ticker.lastIndexOf("."));
  const venues = new Set(HOST_SUFFIX_ENTRIES
    .filter(([, candidate]) => candidate === suffix)
    .map(([venue]) => venue)
    .filter((venue) => KNOWN_HOST_VENUES.has(venue)));
  return venues.size === 1 ? [...venues][0] : undefined;
}

/**
 * A Hong Kong listing's code as market data writes it: 0700 for Tencent and
 * 0005 for HSBC, which Interactive Brokers reports as 700 and 5 and the
 * exchange itself as 00700 and 00005. A fifth digit of its own stays (80700).
 */
export function hongKongListingCode(ticker: string, exchange: string): string {
  return isHongKongExchange(exchange) && /^\d+$/.test(ticker) ? ticker.replace(/^0+(?=\d{4})/, "").padStart(4, "0") : ticker;
}

/** Accept both short and zero-padded Hong Kong codes without dropping a significant fifth digit. */
export function hongKongWorkingCode(ticker: string, exchange = "HKEX"): string | null {
  if (!isHongKongExchange(exchange) || !/^\d{1,5}$/.test(ticker) || !Number(ticker)) return null;
  return String(Number(ticker)).padStart(4, "0");
}

/**
 * Qualifies a bare numeric code (`3317`, `700`) onto an exchange-specific
 * function's home market (`3317:HKEX`, `0700:HKEX`). Non-numeric symbols
 * (`BABA`, `HSI`), already-qualified keys (`3317:JPX`, `3317.HK`), and zero
 * codes return null.
 */
export function qualifyBareNumericForExchange(raw: string, defaultExchange?: string): string | null {
  if (!defaultExchange) return null;
  const trimmed = raw.trim();
  if (!/^\d{1,5}$/.test(trimmed)) return null;
  if (isHongKongExchange(defaultExchange)) {
    const code = hongKongWorkingCode(trimmed, defaultExchange);
    return code ? `${code}:HKEX` : null;
  }
  return null;
}

function normalizeListingTicker(ticker: string, exchange: string): string {
  return hongKongListingCode(ticker, exchange).replace(/ /g, "-");
}

function isHongKongExchange(exchange: string): boolean {
  const canonical = canonicalExchange(exchange) || exchange;
  return canonical === "HKEX" || canonical === "SEHK" || canonical === "HKG";
}
