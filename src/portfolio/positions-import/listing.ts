/**
 * Which listing a position a file names by ISIN is: an ISIN is the security, and the same security
 * trades on several exchanges in several currencies (iShares Core MSCI World is IWDA in Amsterdam, EUNL on Xetra and SWDA in London).
 */
import { parseListingWithdrawal } from "../../market-data/quotes/delisting";
import { hongKongWorkingCode, resolvedListingKey } from "../../sources/listing-symbols";
import type { InstrumentSearchResult } from "../../types/instrument";
import { compatibleVenues, portfolioVenue } from "../../utils/portfolio-venue";
import { resolveCurrencyUnit } from "../../utils/currency-units";
import { EXCHANGE_NOTATION } from "../../utils/exchange-notation.generated";
import { canonicalExchange, exchangeCodeVenues, exchangeName, isKnownExchangeCode, isUsOtcVenue, parsePublicTickerKey, typedExchangeVenue } from "../../utils/exchanges";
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
  /** A shared account currency can rank matches but cannot rule out a listing. */
  sharedCurrency?: boolean;
  /** Cost currency only orders choices. */
  costCurrency: string | null;
  /** The ticker the file writes beside the ISIN. */
  ticker: string | null;
}

export type IsinListing =
  | { kind: "listing"; result: InstrumentSearchResult; note: string | null }
  | { kind: "choose"; results: InstrumentSearchResult[]; reason: string; unavailable?: string[] }
  | { kind: "conflict"; reason: string; candidate?: InstrumentSearchResult }
  | { kind: "none" };

/** The venue a search row is a listing on: the primary exchange when a broker routes through SMART. */
export function venueOf(row: Pick<InstrumentSearchResult, "exchange" | "primaryExchange">): string {
  return canonicalExchange(row.exchange === "SMART" ? row.primaryExchange || row.exchange : row.exchange || row.primaryExchange || "");
}

function majorCurrency(code: string | null | undefined): string {
  return resolveCurrencyUnit(code ?? "").currency;
}

/** Normalize vendor suffixes, class spellings and HK padding without losing a counter digit. */
export function importListingIdentity(ticker: string, exchange?: string) {
  const parsed = parsePublicTickerKey(resolvedListingKey(ticker, portfolioVenue(exchange)));
  const venue = parsed.exchange ?? "";
  return { symbol: hongKongWorkingCode(parsed.symbol, venue) ?? parsed.symbol, exchange: venue };
}

function matchesVenue(hint: string | null, venue: string): boolean {
  const expected = ibkrVenueIdentity(ibkrVenue(hint));
  if (!expected) return true;
  if (!venue) return false;
  if (compatibleVenues(expected, venue)) return true;
  if (GERMAN_VENUE_IDS.has(expected) && GERMAN.some((code) => code === venue)) return true;
  // A full directory name wins over a first-word search hint (Nasdaq Stockholm).
  if (exchangeByName.get(brokerVenueName(hint))) return false;
  return brokerVenueCodes(hint).includes(venue);
}

export type ListingFields = Pick<IsinListingHints, "ticker" | "exchange" | "listingCurrency" | "sharedCurrency">;

/** Check the same constraints on search hits, manual picks and the final saved listing. */
export function listingMismatch(hints: ListingFields, ticker: string, exchange: string, currency?: string): string | null {
  const candidate = importListingIdentity(ticker, exchange);
  const venue = candidate.exchange;
  if (!compatibleVenues(venue, exchange)) return `conflicting exchange ${exchange} for ${ticker}`;
  if (!matchesVenue(hints.exchange, venue)) return `expected exchange ${hints.exchange}`;
  if (hints.ticker) {
    const expected = importListingIdentity(hints.ticker, venue);
    if (expected.symbol !== candidate.symbol || expected.exchange !== venue) return `expected symbol ${hints.ticker}`;
  }
  if (!hints.sharedCurrency && hints.listingCurrency && majorCurrency(hints.listingCurrency) !== majorCurrency(currency)) {
    return `expected price currency ${hints.listingCurrency}`;
  }
  return null;
}

export function isLiveIsinResult(row: InstrumentSearchResult): boolean {
  return !!row.symbol && !!venueOf(row) && !row.delisting && !parseListingWithdrawal(row.withdrawal);
}

/** A symbol must match the row and a live listing when search has coverage for this ISIN. */
export function matchesIsinResult(row: InstrumentSearchResult, hints: ListingFields, ticker: string, exchange: string): boolean {
  const venue = venueOf(row);
  if (!isLiveIsinResult(row) || listingMismatch(hints, row.symbol, venue, row.currency)) return false;
  const candidate = importListingIdentity(ticker, exchange);
  const result = importListingIdentity(row.symbol, venue);
  return candidate.symbol === result.symbol && candidate.exchange === result.exchange;
}

/** The listings in the order they are offered: the home listing, then by venue. */
function ordered(rows: readonly InstrumentSearchResult[], currency: string | null): InstrumentSearchResult[] {
  const rank = (row: InstrumentSearchResult) => (row.homeListing === true ? 0 : 2) + (currency && majorCurrency(row.currency) === currency ? 0 : 1);
  return [...rows].sort((left, right) => rank(left) - rank(right) || venueOf(left).localeCompare(venueOf(right)));
}

export type ListingEvidence = Pick<InstrumentSearchResult, "symbol" | "exchange" | "primaryExchange" | "currency">;

/** The other row names an alternative if it rules out the proposed listing
 * or ranks the alternative ahead of it in the broker's venue order. */
export function pointsToAlternative(other: ListingFields, alternativeVenue: string, proposed: ListingEvidence): boolean {
  const venue = venueOf(proposed);
  if (listingMismatch(other, proposed.symbol, venue, proposed.currency)) return true;
  if (!other.exchange || alternativeVenue === venue) return false;
  return brokerVenueCodes(other.exchange).find((code) => code === alternativeVenue || code === venue) === alternativeVenue;
}

export function importListingKey(ticker: string, venue: string): string {
  const { symbol, exchange } = importListingIdentity(ticker, venue);
  return symbol && exchange ? `${symbol}\0${exchange}` : `raw:${ticker}`;
}

function listingKey(row: ListingEvidence): string {
  return importListingKey(row.symbol, venueOf(row));
}

/**
 * Collect evidence before narrowing the search. A saved or withdrawn listing can
 * explain another row without being a valid destination for a new position.
 */
export function chooseIsinListing(
  isin: string,
  rows: readonly InstrumentSearchResult[],
  hints: IsinListingHints,
  otherRows: readonly ListingFields[] = [],
  saved: readonly ListingEvidence[] = [],
): IsinListing {
  const peers = otherRows.filter((other) => other.ticker || other.exchange || (other.listingCurrency && !other.sharedCurrency));
  const alternatives = new Map<string, { venue: string; named: ListingFields[] }>();
  if (peers.length) {
    for (const row of [...rows, ...saved]) {
      const venue = venueOf(row);
      if (!row.symbol || !venue || listingMismatch(hints, row.symbol, venue, row.currency)) continue;
      const named = peers.filter((other) => !listingMismatch(other, row.symbol, venue, row.currency));
      if (!named.length) continue;
      const key = listingKey(row);
      const existing = alternatives.get(key);
      if (existing) existing.named.push(...named);
      else alternatives.set(key, { venue, named });
    }
  }

  const preferred = preferredIsinListing(isin, rows, hints);
  if (!alternatives.size) return preferred;
  const offered = preferred.kind === "listing" ? [preferred.result] : preferred.kind === "choose" ? preferred.results : [];
  const options = new Map(offered.map((row) => [listingKey(row), row]));
  const missing = new Set<string>();
  for (const [key, { venue, named }] of alternatives) {
    if (options.has(key)) continue;
    if (named.some((other) => offered.every((hit) => pointsToAlternative(other, venue, hit)))) missing.add(key);
  }
  if (!missing.size) return preferred;

  // Restore compatible live alternatives as choices only. Never default to an
  // OTC line or offer a delisted result just because the file mentions it.
  for (const row of rows) {
    if (!isLiveIsinResult(row) || listingMismatch(hints, row.symbol, venueOf(row), row.currency)) continue;
    const key = listingKey(row);
    if (options.has(key)) continue;
    if (missing.has(key) || (!isUsOtcVenue(venueOf(row)) && preferred.kind === "listing")) options.set(key, row);
  }
  if (!options.size) return preferred;
  const results = ordered([...options.values()], majorCurrency(hints.listingCurrency ?? hints.costCurrency));
  const unavailable = [...missing].filter((key) => !options.has(key));
  const reason = unavailable.length
    ? `Another row names a listing outside the live results for ISIN ${isin}. Confirm the listing before importing.`
    : `Choose a listing for ISIN ${isin} before importing.`;
  return { kind: "choose", results, unavailable, reason };
}

/** Apply the usual defaults independently of other rows in the file. */
function preferredIsinListing(isin: string, rows: readonly InstrumentSearchResult[], hints: IsinListingHints): IsinListing {
  const { codes: venues, own } = readBrokerVenue(hints.exchange);
  const candidates = rows.filter((row) => {
    const venue = venueOf(row);
    return isLiveIsinResult(row)
      && (!isUsOtcVenue(venue) || venues.includes(venue));
  });
  if (candidates.length === 0) return { kind: "none" };
  const seen = new Set<string>();
  const matches = candidates.filter((row) => {
    if (listingMismatch(hints, row.symbol, venueOf(row), row.currency)) return false;
    const key = listingKey(row);
    return !seen.has(key) && !!seen.add(key);
  });
  if (!matches.length) {
    const expected = [hints.ticker, hints.exchange, hints.listingCurrency].filter(Boolean).join(" ");
    return { kind: "conflict", reason: `No listing of ISIN ${isin} matches ${expected}.`,
      candidate: candidates.length === 1 ? candidates[0] : undefined };
  }
  // listingMismatch already checked explicit price units. A shared currency can only order choices.
  const listingCurrency = hints.sharedCurrency ? null : majorCurrency(hints.listingCurrency);
  const choiceCurrency = majorCurrency(hints.listingCurrency ?? hints.costCurrency);
  const choose = (results: InstrumentSearchResult[], scope: string): IsinListing => ({
    kind: "choose", results: ordered(results, choiceCurrency), reason: `${results.length} listings ${scope}: choose one`,
  });
  const pick = (result: InstrumentSearchResult, why: string): IsinListing => ({
    kind: "listing", result, note: candidates.length > 1 ? `from ISIN ${isin}, ${why} (${candidates.length} listings)` : null,
  });
  for (const [index, venue] of venues.entries()) {
    const onVenue = matches.filter((row) => venueOf(row) === venue);
    if (onVenue.length === 0) continue;
    const why = index === 0 && own ? `on ${exchangeName(venue)}, as the file says` : `on ${exchangeName(venue)} for the file's ${hints.exchange}`;
    return onVenue.length === 1 ? pick(onVenue[0]!, why) : choose(onVenue, `on ${exchangeName(venue)}`);
  }
  if (matches.length === 1) {
    const why = hints.ticker ? `the listing of ${hints.ticker}` : listingCurrency
      ? `its listing in ${listingCurrency}` : `on ${exchangeName(venueOf(matches[0]!))}`;
    return pick(matches[0]!, why);
  }
  const home = matches.filter((row) => row.homeListing === true);
  if (home.length === 1 && (listingCurrency || !choiceCurrency)
    && !matches.some((row) => row !== home[0] && venueOf(row) === venueOf(home[0]!))) {
    return pick(home[0]!, `its home listing on ${exchangeName(venueOf(home[0]!))}`);
  }
  return choose(matches, listingCurrency ? `in ${listingCurrency}` : `for ISIN ${isin}`);
}

/** How a listing is told apart from the others of its security: its venue and currency. */
export function listingChoiceDetail(row: Pick<InstrumentSearchResult, "exchange" | "primaryExchange" | "currency">): string {
  return [exchangeName(venueOf(row)), row.currency].filter(Boolean).join(" · ");
}
