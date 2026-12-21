/**
 * Which listing a position a file names by ISIN is: an ISIN is the security, and the same security
 * trades on several exchanges in several currencies (iShares Core MSCI World is IWDA in Amsterdam, EUNL on Xetra and SWDA in London).
 */
import { parseListingWithdrawal } from "../../market-data/quotes/delisting";
import type { InstrumentSearchResult } from "../../types/instrument";
import { compatibleVenues, portfolioVenue } from "../../utils/portfolio-venue";
import { resolveCurrencyUnit } from "../../utils/currency-units";
import { EXCHANGE_NOTATION } from "../../utils/exchange-notation.generated";
import { canonicalExchange, exchangeCodeVenues, exchangeName, isKnownExchangeCode, isUsOtcVenue, typedExchangeVenue } from "../../utils/exchanges";
import { asiaVenue } from "./brokers";

/** German venues no search row lists (Tradegate, Lang & Schwarz, gettex), read as the German listing: Xetra, else Frankfurt. */
const GERMAN = ["XETRA", "FWB2"] as const;

/**
 * Venues as brokers write them, by name or by their own codes (DEGIRO's NDQ and EAM), and the venue
 * codes they are, in the order a listing is looked for.
 */
const BROKER_VENUES: Readonly<Record<string, readonly string[]>> = {
  NDQ: ["NASDAQ"], NAS: ["NASDAQ"], NSQ: ["NASDAQ"], NSY: ["NYSE"], NYS: ["NYSE"], ASE: ["AMEX"],
  XET: ["XETRA"], EAM: ["AMS"], EBR: ["BRU"], ELI: ["LIS"], MIL: ["BIT"], TDG: GERMAN, FRA: ["FWB2"],
  OMX: ["SFB"], HSE: ["HEL"], MAD: ["MCE"], MCE: ["MCE"], BME: ["MCE"], SIBE: ["MCE"],
  FRANKFURT: ["FWB2"], "BORSE FRANKFURT": ["FWB2"], "FRANKFURT STOCK EXCHANGE": ["FWB2"], "FRANKFURTER WERTPAPIERBORSE": ["FWB2"],
  TRADEGATE: GERMAN, "TRADEGATE EXCHANGE": GERMAN, TGAT: GERMAN, "LS EXCHANGE": GERMAN, "LANG & SCHWARZ": GERMAN,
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
 * The venue codes a broker's exchange cell names, in the order a listing is looked for: Tradegate is
 * the German listing, Xetra first.
 */
export function brokerVenueCodes(text: string | null | undefined): string[] {
  return readBrokerVenue(text).codes;
}

function brokerVenueName(text: string | null | undefined): string {
  return (text ?? "").normalize("NFKD").replace(/\p{M}/gu, "").replace(/ß/g, "SS").toUpperCase().replace(/\s+/g, " ").trim();
}

/** The venue codes a broker's exchange cell names, and whether the first is that venue itself rather than one standing in for it. */
function readBrokerVenue(text: string | null | undefined): { codes: string[]; own: boolean } {
  const name = brokerVenueName(text);
  if (!name) return { codes: [], own: false };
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

/** Keep the full Flex hint unless the broker spelling explicitly names one venue. */
export function ibkrVenue(exchange: string | null | undefined): string {
  // Raw lot cells and summaries already normalized by brokerListing must agree.
  const venue = asiaVenue(exchange?.trim() ?? "") ?? exchange;
  const market = portfolioVenue(venue);
  if (!market || market === "US" || market === "CN") return market;
  // readBrokerVenue can search by the first word alone, e.g. Nasdaq Stockholm
  // and Nasdaq Helsinki both try NASDAQ. That fallback cannot identify a lot.
  const listed = BROKER_VENUES[brokerVenueName(venue)];
  return listed?.length === 1 ? listed[0]! : market;
}

// Only an unambiguous full display name can stand in for its directory code.
const exchangeByName = new Map<string, string | null>();
for (const [code, label] of Object.entries(EXCHANGE_NOTATION.names)) {
  const name = brokerVenueName(label);
  exchangeByName.set(name, exchangeByName.has(name) ? null : code);
}

// Only exact aliases establish identity. Distinct venues can share an entire
// quote search order, including gettex and Munich or Tradegate and LS Exchange.
const GERMAN_VENUE_ALIASES: Readonly<Record<string, string>> = {
  TDG: "TRADEGATE", TGAT: "TRADEGATE", "TRADEGATE EXCHANGE": "TRADEGATE",
  "LANG & SCHWARZ": "L&S", "LANG UND SCHWARZ": "L&S", "LS EXCHANGE": "LSX",
  MUNCHEN: "MUNICH", "BORSE STUTTGART": "XSTU", DUSSELDORF: "XDUS",
  HAMBURG: "XHAM", HANNOVER: "HANOVER", BERLIN: "XBER",
};
const GERMAN_VENUE_IDS = new Set(Object.values(GERMAN_VENUE_ALIASES));

/** Compare Flex constraints without changing the broker hint used for lookup. */
export function ibkrVenueIdentity(hint: string): string {
  const name = brokerVenueName(hint);
  const typed = typedExchangeVenue(name);
  if (typed && GERMAN_VENUE_IDS.has(typed)) return typed;
  return exchangeByName.get(name) ?? GERMAN_VENUE_ALIASES[name] ?? hint;
}

export const IBKR_VENUE_CONFLICT = "Conflicting listing venues in the IBKR file. Export one level of detail or split the file by listing venue.";

export function conflictingIbkrVenues(exchanges: readonly (string | null | undefined)[]): boolean {
  const venues = new Set<string>();
  for (const exchange of exchanges) {
    const venue = ibkrVenueIdentity(ibkrVenue(exchange));
    if (!venue) continue;
    for (const prior of venues) if (!compatibleVenues(prior, venue)) return true;
    venues.add(venue);
  }
  return false;
}

/**
 * Canonical specific listing venue (`portfolioVenue` excluding blank, US, and CN), or null when
 * open/market-wide or already carrying multiple distinct specific venues. Two rows with different
 * non-null specific venues are guaranteed to satisfy `conflictingIbkrVenues`.
 */
export function specificIbkrVenue(exchanges: readonly (string | null | undefined)[]): string | null {
  let specific: string | null = null;
  for (const exchange of exchanges) {
    const venue = portfolioVenue(ibkrVenueIdentity(ibkrVenue(exchange)));
    if (!venue || venue === "US" || venue === "CN") continue;
    if (specific === null) specific = venue;
    else if (specific !== venue) return null;
  }
  return specific;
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
}

export type IsinListing =
  | { kind: "listing"; result: InstrumentSearchResult; note: string | null }
  | { kind: "choose"; results: InstrumentSearchResult[]; reason: string }
  | { kind: "none" };

/** The venue a search row is a listing on: the primary exchange when a broker routes through SMART. */
function venueOf(row: Pick<InstrumentSearchResult, "exchange" | "primaryExchange">): string {
  return canonicalExchange(row.exchange === "SMART" ? row.primaryExchange || row.exchange : row.exchange || row.primaryExchange || "");
}

function majorCurrency(code: string | null | undefined): string {
  return resolveCurrencyUnit(code ?? "").currency;
}

/** A ticker without its venue's suffix or marks: ASML.AS is ASML, BRK/B is BRK. */
function tickerRoot(symbol: string): string {
  return symbol.toUpperCase().split(/[.:\s/-]/)[0] ?? "";
}

/** The listings in the order they are offered: the home listing, then by venue. */
function ordered(rows: readonly InstrumentSearchResult[], currency: string | null): InstrumentSearchResult[] {
  const rank = (row: InstrumentSearchResult) => (row.homeListing === true ? 0 : 2) + (currency && majorCurrency(row.currency) === currency ? 0 : 1);
  return [...rows].sort((left, right) => rank(left) - rank(right) || venueOf(left).localeCompare(venueOf(right)));
}

/**
 * The listing of `isin` the file means, from the rows a search for the ISIN found: the venue it names,
 * else the ticker it writes, else the currency it says the listing trades in, else the cost's currency, else the company's home listing.
 */
export function chooseIsinListing(isin: string, rows: readonly InstrumentSearchResult[], hints: IsinListingHints): IsinListing {
  const { codes: venues, own } = readBrokerVenue(hints.exchange);
  const seen = new Set<string>();
  const candidates = rows.filter((row) => {
    const venue = venueOf(row);
    if (!row.symbol || !venue || row.delisting || parseListingWithdrawal(row.withdrawal)) return false;
    if (isUsOtcVenue(venue) && !venues.includes(venue)) return false;
    const key = `${row.symbol.toUpperCase()}:${venue}`;
    return !seen.has(key) && !!seen.add(key);
  });
  if (candidates.length === 0) return { kind: "none" };
  const several = candidates.length > 1;
  const listingCurrency = hints.listingCurrency ? majorCurrency(hints.listingCurrency) : null;
  const costCurrency = hints.costCurrency ? majorCurrency(hints.costCurrency) : null;
  const pick = (result: InstrumentSearchResult, why: string): IsinListing => ({
    kind: "listing", result, note: several ? `from ISIN ${isin}, ${why} (${candidates.length} listings)` : null,
  });
  const choose = (results: InstrumentSearchResult[], scope: string): IsinListing => ({
    kind: "choose", results: ordered(results, listingCurrency ?? costCurrency), reason: `${results.length} listings ${scope}: choose one`,
  });
  const byTicker = (list: readonly InstrumentSearchResult[]) => hints.ticker
    ? list.filter((row) => tickerRoot(row.symbol) === tickerRoot(hints.ticker!))
    : [];
  const inCurrency = (list: readonly InstrumentSearchResult[], code: string | null) => code
    ? list.filter((row) => majorCurrency(row.currency) === code)
    : [];

  // The venue the file names; for one no listing is on (Tradegate), the next it stands for (Xetra).
  for (const [index, venue] of venues.entries()) {
    const onVenue = candidates.filter((row) => venueOf(row) === venue);
    if (onVenue.length === 0) continue;
    const why = index === 0 && own ? `on ${exchangeName(venue)}, as the file says` : `on ${exchangeName(venue)} for the file's ${hints.exchange}`;
    if (onVenue.length === 1) return pick(onVenue[0]!, why);
    const narrowed = [byTicker(onVenue), inCurrency(onVenue, listingCurrency)].find((list) => list.length === 1);
    if (narrowed) return pick(narrowed[0]!, why);
    return choose(onVenue, `on ${exchangeName(venue)}`);
  }
  const ticker = byTicker(candidates);
  if (ticker.length === 1) return pick(ticker[0]!, `the listing of ${hints.ticker}`);
  const pool = ticker.length > 1 ? ticker : candidates;
  for (const code of [listingCurrency, costCurrency]) {
    const listed = inCurrency(pool, code);
    if (listed.length === 1) return pick(listed[0]!, `its listing in ${code}`);
    if (listed.length === 0) continue;
    const home = listed.filter((row) => row.homeListing === true);
    if (home.length === 1) return pick(home[0]!, `its home listing, in ${code}`);
    return choose(listed, `in ${code}`);
  }
  const home = pool.filter((row) => row.homeListing === true);
  if (home.length === 1) return pick(home[0]!, `its home listing on ${exchangeName(venueOf(home[0]!))}`);
  if (pool.length === 1) return pick(pool[0]!, `the listing of ${hints.ticker}`);
  return choose(pool, `for ISIN ${isin}`);
}

/** How a listing is told apart from the others of its security: its venue and currency. */
export function listingChoiceDetail(row: Pick<InstrumentSearchResult, "exchange" | "primaryExchange" | "currency">): string {
  return [exchangeName(venueOf(row)), row.currency].filter(Boolean).join(" · ");
}
