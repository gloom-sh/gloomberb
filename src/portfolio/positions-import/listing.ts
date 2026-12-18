/**
 * Which listing a position a file names by ISIN is: an ISIN is the security, and the same security
 * trades on several exchanges in several currencies (iShares Core MSCI World is IWDA in Amsterdam, EUNL on Xetra and SWDA in London).
 */
import { hongKongWorkingCode, listingSuffixExchange, resolvedListingKey } from "../../sources/listing-symbols";
import { numericBrokerListing } from "./brokers";
import { parseListingWithdrawal } from "../../market-data/quotes/delisting";
import type { InstrumentSearchResult } from "../../types/instrument";
import { compatibleVenues, portfolioVenue } from "../../utils/portfolio-venue";
import { resolveCurrencyUnit } from "../../utils/currency-units";
import { parsePublicTickerKey, exchangeCodeVenues, exchangeName, isKnownExchangeCode, isUsOtcVenue, usShareClassSpellings } from "../../utils/exchanges";

/** Fallbacks for German trading venues absent from search results. */
const GERMAN = ["XETRA", "FWB2"] as const;
const TRADEGATE_CODES = ["TRADEGATE", "TGATE", "TGAT", "TDG"];
const TRADEGATE = [...TRADEGATE_CODES, ...GERMAN];

/**
 * Venues as brokers write them, by name or by their own codes (DEGIRO's NDQ and EAM), and the venue
 * codes they are, in the order a listing is looked for.
 */
const BROKER_VENUES: Readonly<Record<string, readonly string[]>> = {
  NDQ: ["NASDAQ"], NAS: ["NASDAQ"], NSQ: ["NASDAQ"], NSY: ["NYSE"], NYS: ["NYSE"], ASE: ["AMEX"],
  XET: ["XETRA"], EAM: ["AMS"], EBR: ["BRU"], ELI: ["LIS"], MIL: ["BIT"], TDG: TRADEGATE, FRA: ["FWB2"],
  OMX: ["SFB"], HSE: ["HEL"], MAD: ["MCE"], MCE: ["MCE"], BME: ["MCE"], SIBE: ["MCE"],
  FRANKFURT: ["FWB2"], "BORSE FRANKFURT": ["FWB2"], "FRANKFURT STOCK EXCHANGE": ["FWB2"], "FRANKFURTER WERTPAPIERBORSE": ["FWB2"],
  TRADEGATE, "TRADEGATE EXCHANGE": TRADEGATE, TGAT: TRADEGATE, TGATE: TRADEGATE,
  "LS EXCHANGE": GERMAN, "LANG & SCHWARZ": GERMAN,
  "LANG UND SCHWARZ": GERMAN, "L&S": GERMAN, LSX: GERMAN, QUOTRIX: GERMAN, BAADER: GERMAN, DIREKTHANDEL: GERMAN,
  AUSSERBORSLICH: GERMAN, GETTEX: ["MUNICH", ...GERMAN], MUNCHEN: ["MUNICH", ...GERMAN], MUNICH: ["MUNICH", ...GERMAN],
  STUTTGART: ["XSTU", ...GERMAN], "BORSE STUTTGART": ["XSTU", ...GERMAN], DUSSELDORF: ["XDUS", ...GERMAN],
  HAMBURG: ["XHAM", ...GERMAN], HANNOVER: ["HANOVER", ...GERMAN], BERLIN: ["XBER", ...GERMAN],
  PARIS: ["EPA"], "EURONEXT PARIS": ["EPA"], AMSTERDAM: ["AMS"], "EURONEXT AMSTERDAM": ["AMS"],
  BRUSSELS: ["BRU"], BRUXELLES: ["BRU"], BRUSSEL: ["BRU"], "EURONEXT BRUSSELS": ["BRU"],
  LISBON: ["LIS"], LISBOA: ["LIS"], "EURONEXT LISBON": ["LIS"],
  MILAN: ["BIT"], MILANO: ["BIT"], "BORSA ITALIANA": ["BIT"], "EURONEXT MILAN": ["BIT"], MTA: ["BIT"], ETFPLUS: ["BIT"],
  OSLO: ["OSL"], "EURONEXT OSLO": ["OSL"], LONDON: ["LSE"], "LONDON STOCK EXCHANGE": ["LSE"],
  SIX: ["SWX"], "SIX SWISS EXCHANGE": ["SWX"], ZURICH: ["SWX"], WIEN: ["VIE"], VIENNA: ["VIE"], "WIENER BORSE": ["VIE"],
  MADRID: ["MCE"], "BOLSA DE MADRID": ["MCE"], "MERCADO CONTINUO": ["MCE"],
  STOCKHOLM: ["SFB"], COPENHAGEN: ["CPH"], KOBENHAVN: ["CPH"], HELSINKI: ["HEL"], WARSAW: ["WSE"], WARSZAWA: ["WSE"],
  "NEW YORK": ["NYSE"], "NEW YORK STOCK EXCHANGE": ["NYSE"], "NYSE ARCA": ["ARCA"], "NYSE AMERICAN": ["AMEX"],
};

/**
 * The venue codes a broker's exchange cell names, in the order a listing is looked for.
 */
export function brokerVenueCodes(text: string | null | undefined): string[] {
  return readBrokerVenue(text).codes;
}

/** The venue codes a broker's exchange cell names, and whether the first is that venue itself rather than one standing in for it. */
function readBrokerVenue(text: string | null | undefined): { codes: string[]; own: boolean } {
  const name = (text ?? "").normalize("NFKD").replace(/\p{M}/gu, "").replace(/ß/g, "SS").toUpperCase().replace(/\s+/g, " ").trim();
  if (["SG", "SI", "SINGAPORE", "SINGAPORE EXCHANGE"].includes(name)) return { codes: ["SGX"], own: true };
  if (name === "HONG KONG STOCK EXCHANGE") return { codes: ["HKEX"], own: true };
  const market = portfolioVenue(name);
  if (!market || market === "US" || market === "CN") return { codes: [], own: false };
  if (["HKEX", "SSE", "SZSE"].includes(market)) return { codes: [market], own: true };
  const known = (code: string) => isKnownExchangeCode(code) || exchangeCodeVenues(code).some((venue) => venue !== code);
  const read = (spelling: string): { codes: string[]; own: boolean } => {
    const listed = BROKER_VENUES[spelling];
    if (listed) return { codes: [...listed], own: listed !== GERMAN };
    return { codes: known(spelling) ? exchangeCodeVenues(spelling) : [], own: true };
  };
  const whole = read(name);
  // NASDAQ GS, Xetra (EUR), NYSE / Arca: the name before its qualifier.
  return whole.codes.length ? whole : read(name.split(/[\s(/,-]/)[0] ?? "");
}

export interface IsinListingHints {
  /** The venue the file names, as it writes it. */
  exchange: string | null;
  /** The currency the file says the listing trades in. */
  listingCurrency: string | null;
  /** The currency the file's cost is in, which an account abroad keeps in its own currency: the weaker hint. */
  costCurrency: string | null;
  /** The ticker the file writes beside the ISIN. */
  ticker: string | null;
  /** Keep all compatible choices when the user picks one or search hit its limit. */
  requireChoice?: boolean;
}

export type IsinListing =
  | { kind: "listing"; result: InstrumentSearchResult; note: string | null }
  | { kind: "choose"; results: InstrumentSearchResult[]; reason: string }
  | { kind: "none" };

/** The venue a search row is a listing on: the primary exchange when a broker routes through SMART. */
function venueOf(row: Pick<InstrumentSearchResult, "exchange" | "primaryExchange">): string {
  const venue = portfolioVenue(row.exchange);
  if (!venue || venue === "US" || venue === "CN") return portfolioVenue(row.primaryExchange) || venue;
  return venue;
}

function majorCurrency(code: string | null | undefined): string {
  return resolveCurrencyUnit(code ?? "").currency;
}

/** Keep share classes and separate counters intact when comparing a file code with a listing. */
function importListingKey(symbol: string, exchange: string): string {
  const parsed = parsePublicTickerKey(symbol);
  const code = numericBrokerListing(parsed.symbol)?.symbol ?? parsed.symbol;
  if (exchange === "HKEX") {
    const hk = hongKongWorkingCode(code.replace(/^HK\./, "").replace(/\.HK$/, ""));
    if (hk) return resolvedListingKey(hk, exchange);
  }
  if (exchange === "US" || !exchange) return usShareClassSpellings(code)?.[0] ?? code;
  return resolvedListingKey(code, exchange);
}

function symbolVenue(code: string, venue: string): string | undefined {
  if (usShareClassSpellings(code, venue === "US" ? "" : venue)) return;
  return numericBrokerListing(code)?.exchange ?? listingSuffixExchange(code);
}

export function matchesFileListing(
  hints: Pick<IsinListingHints, "exchange" | "ticker" | "listingCurrency">,
  symbol: string,
  exchange: string,
  currency: string | undefined,
): boolean {
  const actual = parsePublicTickerKey(symbol);
  const parsed = parsePublicTickerKey(hints.ticker ?? "");
  const venues = brokerVenueCodes(hints.exchange);
  const market = portfolioVenue(exchange);
  const fields = [market, actual.exchange, parsed.exchange,
    venues.length === 1 ? venues[0] : venues.length ? "" : portfolioVenue(hints.exchange)];
  const specific = () => fields.find((value) => value && value !== "US" && value !== "CN") || fields.find(Boolean) || "";
  const given = specific();
  fields.push(symbolVenue(actual.symbol, given), symbolVenue(parsed.symbol, given));
  const venue = specific();
  if (fields.some((value) => !compatibleVenues(value, venue))) return false;
  if (venues.length && !venues.some((value) => compatibleVenues(value, venue))) return false;
  if (hints.listingCurrency?.trim() && currency?.trim() && majorCurrency(hints.listingCurrency) !== majorCurrency(currency)) return false;
  return !hints.ticker?.trim() || importListingKey(hints.ticker, venue) === importListingKey(symbol, venue);
}

/** The listings in the order they are offered: the home listing, then by venue. */
function ordered(rows: readonly InstrumentSearchResult[], currency: string | null): InstrumentSearchResult[] {
  const rank = (row: InstrumentSearchResult) => (row.homeListing === true ? 0 : 2) + (currency && majorCurrency(row.currency) === currency ? 0 : 1);
  return [...rows].sort((left, right) => rank(left) - rank(right) || venueOf(left).localeCompare(venueOf(right)));
}

/**
 * Intersect explicit identifiers before ranking. Broker venue preferences, cost currency
 * and the home listing can only narrow compatible results.
 */
export function chooseIsinListing(isin: string, rows: readonly InstrumentSearchResult[], hints: IsinListingHints): IsinListing {
  const { codes: venues, own } = readBrokerVenue(hints.exchange);
  const seen = new Set<string>();
  // Use the listing venue for both validation and staging. Routing remains
  // on the nested broker contract, where order entry needs it.
  const listings = rows.map((row) => {
    const parsed = parsePublicTickerKey(row.symbol);
    const exchange = venueOf(row) || parsed.exchange || symbolVenue(parsed.symbol, "") || "";
    return { ...row, exchange };
  });
  // A published Tradegate listing takes precedence even for manual picks.
  // An incompatible exact listing must not silently fall back to Xetra.
  const exact = venues[0] === "TRADEGATE"
    ? listings.filter((row) => TRADEGATE_CODES.includes(row.exchange))
    : [];
  const candidates = (exact.length ? exact : listings).filter((row) => {
    const venue = venueOf(row);
    if (!row.symbol || !venue || row.delisting || parseListingWithdrawal(row.withdrawal)) return false;
    if (isUsOtcVenue(venue) && !venues.includes(venue)) return false;
    if (row.companyId?.startsWith("isin:") && row.companyId.slice(5).toUpperCase() !== isin) return false;
    if (!matchesFileListing(hints, row.symbol, venue, row.currency)) return false;
    const key = importListingKey(row.symbol, venue);
    return !seen.has(key) && !!seen.add(key);
  });
  if (candidates.length === 0) return { kind: "none" };
  const several = rows.length > 1;
  const listingCurrency = hints.listingCurrency ? majorCurrency(hints.listingCurrency) : null;
  const costCurrency = hints.costCurrency ? majorCurrency(hints.costCurrency) : null;
  const pick = (result: InstrumentSearchResult, why: string): IsinListing => ({
    kind: "listing", result, note: several ? `from ISIN ${isin}, ${why} (${rows.length} listings)` : null,
  });
  const choose = (results: InstrumentSearchResult[], scope: string): IsinListing => ({
    kind: "choose", results: ordered(results, listingCurrency ?? costCurrency), reason: `${results.length} listings ${scope}: choose one`,
  });
  // One published HK line can still be one side of a dual counter absent from this response.
  const hk = candidates.some((row) => venueOf(row) === "HKEX");
  if (hints.requireChoice || (hk && !hints.ticker && !listingCurrency)) {
    return choose(candidates, `for ISIN ${isin}`);
  }
  const inCurrency = (list: readonly InstrumentSearchResult[], code: string | null) => code
    ? list.filter((row) => majorCurrency(row.currency) === code)
    : [];

  // Try the broker's fallbacks only when its own venue is absent.
  for (const [index, venue] of venues.entries()) {
    const onVenue = candidates.filter((row) => venueOf(row) === venue);
    if (onVenue.length === 0) continue;
    const why = index === 0 && own ? `on ${exchangeName(venue)}, as the file says` : `on ${exchangeName(venue)} for the file's ${hints.exchange}`;
    if (onVenue.length === 1) return pick(onVenue[0]!, why);
    return choose(onVenue, `on ${exchangeName(venue)}`);
  }

  // A cost may be recorded in either currency of a dual counter, or in a third currency.
  if (candidates.length > 1 && hk) {
    return choose(candidates, `for ISIN ${isin}`);
  }
  for (const code of [listingCurrency, costCurrency]) {
    const listed = inCurrency(candidates, code);
    if (listed.length === 1) return pick(listed[0]!, `its listing in ${code}`);
    if (listed.length === 0) continue;
    const home = listed.filter((row) => row.homeListing === true);
    if (home.length === 1) return pick(home[0]!, `its home listing, in ${code}`);
    return choose(listed, `in ${code}`);
  }
  const home = candidates.filter((row) => row.homeListing === true);
  if (home.length === 1) return pick(home[0]!, `its home listing on ${exchangeName(venueOf(home[0]!))}`);
  if (candidates.length === 1) return pick(candidates[0]!, `matching ${hints.ticker ?? isin}`);
  return choose(candidates, `for ISIN ${isin}`);
}

/** How a listing is told apart from the others of its security: its venue and currency. */
export function listingChoiceDetail(row: Pick<InstrumentSearchResult, "exchange" | "primaryExchange" | "currency">): string {
  return [exchangeName(venueOf(row)), row.currency].filter(Boolean).join(" · ");
}
