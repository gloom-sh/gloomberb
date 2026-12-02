import type { TickerRecord } from "../types/ticker";
import { tickerHasListingSuffix } from "../sources/listing-symbols";
import { canonicalExchange, canonicalTickerKey, exchangeLabel, isUsEquityExchange, isUsListingExchange, parsePublicTickerKey, publicTickerKey, resolveExchangeTimeZone } from "./exchanges";
import { shortListingTitle } from "../tickers/company-name";
import { classifyInstrumentType } from "../tickers/instrument-kind";

/** Order-routing destinations, not listings. */
const ROUTING_EXCHANGES = new Set(["SMART"]);

function normalize(value?: string): string {
  return (value ?? "").trim().toUpperCase();
}

/**
 * A type not filled in yet, or one that names a company's shares: common
 * stock, a depositary receipt, a REIT (EQIX, PLD, O as search types them), a
 * limited partnership or a preferred. Each is a company that files with the
 * SEC, its filings and insiders read as any US equity's.
 */
function isEquityType(value?: string): boolean {
  return normalize(value).length === 0 || classifyInstrumentType(value) === "equity";
}

const FUND_TYPES = new Set(["ETF", "ETP", "FUND", "MUTUALFUND", "CEF", "CLOSEDEND", "CLOSEDENDFUND"]);

/** An instrument type that names a fund (ETF, closed-end fund), which reports no earnings of its own. */
export function isFundType(value?: string): boolean {
  return FUND_TYPES.has(normalize(value).replace(/[\s_-]/g, ""));
}

/**
 * Whether an equity SEC pane (filings, insider transactions) can show the
 * ticker: an equity, or a type not filled in yet, that is not known to be
 * listed outside the US. A ticker whose venue and currency were never filled
 * in, as when its quote is unavailable, is looked up as a US ticker, as the
 * SEC issuer lookup does with a symbol that names no venue.
 */
export function mayBeUsEquityTicker(ticker: TickerRecord | null | undefined): boolean {
  return mayBeUsListingOfType(ticker, isEquityType);
}

/**
 * `mayBeUsEquityTicker`, or an equity listed abroad on a venue its metadata
 * names. The SEC lookup takes such a listing by its company, which either
 * files there (Sanofi, a foreign private issuer) or files nothing
 * (`noSecReportsNotice`); without the venue it cannot place the listing.
 */
export function mayBeSecEquityListing(ticker: TickerRecord | null | undefined): boolean {
  if (mayBeUsEquityTicker(ticker)) return true;
  return isTickerOfType(ticker, isEquityType) && nonUsSecListingVenue(ticker!.metadata.ticker, ticker!.metadata.exchange) != null;
}

/** The same for a view that also lists a US-listed fund's filings, which funds file with the SEC. */
export function mayBeUsEquityOrFundTicker(ticker: TickerRecord | null | undefined): boolean {
  return mayBeUsListingOfType(ticker, (type) => isEquityType(type) || isFundType(type));
}

/**
 * Whether the fund view (ETF) can open on the ticker: `mayBeUsEquityOrFundTicker`,
 * or an equity or fund known to be listed abroad (3046.HK), which the view
 * gives its issuer's figures where Gloom reads them, and its issuer's page
 * otherwise. Before this `ETF 3046.HK` opened nothing.
 */
export function mayBeFundViewTicker(ticker: TickerRecord | null | undefined): boolean {
  if (mayBeUsEquityOrFundTicker(ticker)) return true;
  return isTickerOfType(ticker, (type) => isEquityType(type) || isFundType(type)) && isKnownNonUsListing(ticker);
}

function isTickerOfType(ticker: TickerRecord | null | undefined, acceptsType: (type?: string) => boolean): boolean {
  if (!ticker) return false;
  const primaryContract = ticker.metadata.broker_contracts?.[0];
  return acceptsType(primaryContract?.secType ?? ticker.metadata.assetCategory);
}

function mayBeUsListingOfType(
  ticker: TickerRecord | null | undefined,
  acceptsType: (type?: string) => boolean,
): boolean {
  return isTickerOfType(ticker, acceptsType) && !isKnownNonUsListing(ticker);
}

/**
 * The metadata places the listing outside the US: a non-USD currency, venues
 * none of which is a US exchange, or, with no venue, a symbol that names one
 * abroad (SAN:EPA, VOD.L, 7203.T). A missing currency or venue is unknown
 * rather than foreign. SEC filings, FINRA short interest, 13F and
 * congressional disclosures only cover US listings.
 */
export function isKnownNonUsListing(ticker: TickerRecord | null | undefined): boolean {
  if (!ticker) return false;
  const primaryContract = ticker.metadata.broker_contracts?.[0];
  const currency = normalize(primaryContract?.currency ?? ticker.metadata.currency);
  if (currency && currency !== "USD") return true;
  const venues = [primaryContract?.primaryExchange, primaryContract?.exchange, ticker.metadata.exchange]
    .map(normalize)
    .filter((exchange) => exchange.length > 0 && !ROUTING_EXCHANGES.has(exchange));
  if (venues.length > 0) return !venues.some((exchange) => isUsEquityExchange(exchange));
  const symbol = parsePublicTickerKey(ticker.metadata.ticker ?? "");
  if (symbol.exchange) return !ROUTING_EXCHANGES.has(symbol.exchange) && !isUsEquityExchange(symbol.exchange);
  return tickerHasListingSuffix(symbol.symbol);
}

/**
 * The metadata shows the ticker is not a US equity: a non-equity type or a
 * listing known to be outside the US. A ticker with no venue or currency is
 * unknown rather than foreign, e.g. an unsaved symbol whose quote is
 * unavailable.
 */
export function isKnownNonUsEquityTicker(ticker: TickerRecord | null | undefined): boolean {
  return !!ticker && !mayBeUsEquityTicker(ticker);
}

/**
 * The venue an SEC issuer lookup has to respect: a listing outside the US,
 * whose bare symbol the SEC may know as another company (SAN is Banco
 * Santander in New York, Sanofi in Paris). Null for a US venue, a routing
 * destination or no venue at all, which look the symbol up as a US ticker.
 */
export function nonUsSecListingVenue(ticker: string, exchange?: string): string | null {
  const listing = parsePublicTickerKey(ticker);
  const venue = listing.exchange ?? (canonicalExchange(exchange)
    || (/^[A-Z0-9][A-Z0-9-]{0,11}\.PS$/i.test(listing.symbol) ? "XPHS" : ""));
  if (!venue || ROUTING_EXCHANGES.has(venue) || isUsEquityExchange(venue)) return null;
  return venue;
}

// The zones of the US exchanges; a venue in another is abroad.
const US_TIME_ZONES = new Set(["America/New_York", "America/Chicago"]);

/**
 * The exchange abroad a listing key names, for data that covers US listings
 * only (US options and trades, FINRA short interest, the US earnings board):
 * EPA for SAN:EPA, JPX for 7203:JPX. Null for a US exchange, no exchange, and
 * venues with no home market (futures, currency and crypto venues), which
 * such data reads by symbol.
 */
export function listingAbroadVenue(key: string, exchange?: string | null): string | null {
  const venue = nonUsSecListingVenue(key, exchange ?? undefined);
  const zone = venue ? resolveExchangeTimeZone(venue) : null;
  return venue && zone && zone !== "UTC" && !US_TIME_ZONES.has(zone) ? venue : null;
}

/** What `ticker` and ETF say of a fund listed abroad: the facts Gloom collects are the US-listed funds' and Hong Kong's spot coin funds'. */
export const US_FUND_FACTS_ONLY = "Fund facts (fee, NAV, premium) cover US-listed funds and Hong Kong's spot bitcoin and ether ETFs only.";

/**
 * Whether a fund on this venue abroad can have facts: Hong Kong, whose spot
 * bitcoin and ether ETFs Gloom reads from their issuers. The server says which
 * of its funds are covered.
 */
export function hasFundFactsAbroad(exchange?: string | null): boolean {
  return canonicalExchange(exchange ?? undefined) === "HKEX";
}

/**
 * What fund facts are asked for by, for a fund on a venue abroad: a bare
 * code with its venue's key (3046 on HKEX as 3046:XHKG), so the server reads
 * it as that listing and not as a US ticker; a key or suffix that already
 * names its venue (3046:HKEX, 3046.HK) as it is.
 */
export function fundFactsAbroadKey(symbol: string, exchange?: string | null): string {
  if (parsePublicTickerKey(symbol).exchange || tickerHasListingSuffix(symbol)) return symbol;
  return publicTickerKey(symbol, exchange ?? undefined);
}

/**
 * The symbol data that covers US listings only reads a listing by: AAPL for
 * AAPL:NASDAQ, ^SPX as it is. A listing abroad throws, naming what covers US
 * listings only, rather than read its bare symbol, which can be another
 * company's US ticker (SAN:EPA is Sanofi, SAN in New York Banco Santander).
 */
export function usListingsOnlyNote(what: string, key: string, exchange?: string | null): string | null {
  const venue = listingAbroadVenue(key, exchange);
  return venue ? `${what} covers US listings only, and ${parsePublicTickerKey(key.trim()).symbol}:${venue} is listed on ${exchangeLabel(venue)}.` : null;
}

export function usListingSymbol(key: string, what: string): string {
  const note = usListingsOnlyNote(what, key);
  if (note) throw new Error(note);
  return parsePublicTickerKey(key.trim()).symbol.toUpperCase();
}

/**
 * "CAR Group (ASX) files no SEC reports.": what the SEC functions (filings,
 * holders --form, insider and INS, in the CLI and the pane) say for a listing
 * abroad whose company the SEC has nothing from.
 */
export function noSecReportsNotice(listing: { symbol: string; exchange: string; name: string | null }): string {
  return `${shortListingTitle(listing)} files no SEC reports.`;
}

/** The country of a venue abroad, ISO 3166 alpha-2, for the companies an SEC report may list there. */
const VENUE_COUNTRY: Readonly<Record<string, string>> = {
  TSX: "CA", TSXV: "CA", CSE: "CA", NEO: "CA",
  LSE: "GB",
  ASX: "AU", CXA: "AU", NZX: "NZ",
  SWX: "CH",
  XETRA: "DE", FWB2: "DE", EPA: "FR", AMS: "NL", BRU: "BE", LIS: "PT", BIT: "IT", MCE: "ES", ISE: "IE",
  SFB: "SE", HEL: "FI", CPH: "DK", OSL: "NO", ICEX: "IS", WSE: "PL", PSE: "CZ", VIE: "AT", WBDM: "AT",
  JPX: "JP", HKEX: "HK", KRX: "KR", KOSDAQ: "KR", TWSE: "TW", TPEX: "TW", SSE: "CN", SZSE: "CN", BJSE: "CN",
  NSE: "IN", BSE: "IN", SGX: "SG", SET: "TH", JAKARTA: "ID", HOSE: "VN", HNX: "VN", UPCOM: "VN", XPHS: "PH", BURSAMY: "MY",
  MSE: "MN", UZSE: "UZ", COLOMBO: "LK", KASE: "KZ", BVL: "PE", NGX: "NG",
  BMV: "MX", B3: "BR", BYMA: "AR", JSE: "ZA", TASE: "IL", BIST: "TR", TADAWUL: "SA",
};

/** The European Economic Area, whose issuers report managers' dealings under the Market Abuse Regulation. */
const EEA = new Set(["AT", "BE", "CZ", "DE", "DK", "ES", "FI", "FR", "IE", "IS", "IT", "NL", "NO", "PL", "PT", "SE"]);

/** Insider reports outside the SEC by the name they go by, by the issuer's country. */
const HOME_INSIDER_REPORTS: Readonly<Record<string, string>> = {
  CA: "Canadian insider reports (SEDI)",
  GB: "UK insider reports (PDMR notifications)",
  AU: "Australian insider reports (Appendix 3Y)",
};

/** The country of a venue abroad that a company's insiders may report in (TSX is CA); null for a US venue or one not placed. */
export function venueHomeCountry(exchange: string | null | undefined): string | null {
  return VENUE_COUNTRY[canonicalExchange(exchange ?? "")] ?? null;
}

/** A country's English name ("Japan"), or null when the runtime has none. */
function countryName(code: string): string | null {
  try {
    const name = new Intl.DisplayNames(["en"], { type: "region" }).of(code);
    return name && name !== code ? name : null;
  } catch {
    // Intentional ignore: a runtime without region names leaves the home market unnamed.
    return null;
  }
}

/**
 * What a company from abroad's insiders report at home, which Form 4 data
 * does not cover: "Canadian insider reports (SEDI) not covered." Where home
 * is comes from the company's country (Gloom Cloud's issuer listings: RY in
 * New York is Royal Bank of Canada), else its listing's venue abroad (RY:TSX).
 * A foreign private issuer placed by neither gets its home market unnamed.
 * Null for a US company, and for a US listing of a company that files as a
 * domestic one, whose insiders file Form 4.
 */
export function homeInsiderReportsNote({ country, exchange, foreignPrivateIssuer = false }: {
  /** The company's country, ISO 3166 alpha-2, when known. */
  country?: string | null;
  /** The listing's venue. */
  exchange?: string | null;
  foreignPrivateIssuer?: boolean;
}): string | null {
  const venueHome = venueHomeCountry(exchange) ?? "";
  if (!venueHome && !foreignPrivateIssuer) return null;
  // ZZ is the service's own word for a country it does not know.
  const given = normalize(country ?? "");
  const home = (given !== "ZZ" ? given : "") || venueHome;
  if (home === "US") return null;
  if (!home) return foreignPrivateIssuer ? "Home-market insider reports not covered." : null;
  const named = HOME_INSIDER_REPORTS[home] ?? (EEA.has(home) ? "European insider reports (MAR managers' transactions)" : null);
  if (named) return `${named} not covered.`;
  const place = countryName(home);
  return place ? `Insider reports filed in ${place} not covered.` : "Home-market insider reports not covered.";
}

/**
 * The key an issuer read is cached and deduplicated under: the ticker as given
 * for a US listing or a symbol with no venue, SYMBOL:VENUE for a listing
 * elsewhere, so SAN in Paris and SAN in New York never share an entry.
 */
export function secListingKey(ticker: string, exchange?: string): string {
  const venue = nonUsSecListingVenue(ticker, exchange);
  return venue ? `${parsePublicTickerKey(ticker).symbol}:${venue}` : normalize(ticker);
}

/**
 * The item codes in EDGAR's `items` field ("2.02,9.01"). EDGAR fills the same
 * field with other values for some forms, such as the order dates of a CT
 * ORDER ("20250123,20250123"); those are not items and are dropped.
 */
export function secFilingItemCodes(items: string | null | undefined): string | null {
  const codes = (items ?? "")
    .split(",")
    .map((code) => code.trim())
    .filter((code) => /^\d{1,2}\.\d{2}$/.test(code));
  return codes.length > 0 ? codes.join(",") : null;
}

/**
 * An accession number as EDGAR prints it, `0001375365-26-000022`, from either
 * form it is written in: dashed, or the eighteen digits of a filing's folder.
 * Null for anything else.
 */
export function secAccessionNumber(value: string | null | undefined): string | null {
  const text = value?.trim() ?? "";
  const match = /^(\d{10})-(\d{2})-(\d{6})$/.exec(text) ?? /^(\d{10})(\d{2})(\d{6})$/.exec(text);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

const SEC_HOSTS = new Set(["sec.gov", "www.sec.gov"]);

function secHost(url: string | null | undefined): URL | null {
  try {
    const parsed = new URL(url ?? "");
    return /^https?:$/.test(parsed.protocol) && SEC_HOSTS.has(parsed.hostname.toLowerCase()) ? parsed : null;
  } catch {
    // Intentional ignore: a link that is no URL is no SEC filing.
    return null;
  }
}

/**
 * The filing an EDGAR link opens, by its filer's CIK and accession: an
 * Archives path into a filing's folder (`.../data/1375365/000137536526000022/
 * smci-20260630.htm`), its index page or full text without the folder
 * (`.../data/1375365/0001375365-26-000022-index.htm`, `.txt`), and either
 * through the inline XBRL viewer (`/ix?doc=/Archives/...`). Null for any
 * other page, a company's folder and EDGAR's company search included.
 */
export function secFilingLink(url: string | null | undefined): { cik: string; accession: string } | null {
  const parsed = secHost(url);
  if (!parsed) return null;
  const path = parsed.pathname.replace(/\/+$/, "") === "/ix" ? parsed.searchParams.get("doc") ?? "" : parsed.pathname;
  const match = /^\/Archives\/edgar\/data\/(\d{1,10})\/([^/]+)/i.exec(path);
  if (!match) return null;
  const accession = secAccessionNumber(match[2])
    ?? secAccessionNumber(/^(\d{10}-\d{2}-\d{6})(?:-index(?:-headers)?\.html?|\.txt)$/i.exec(match[2]!)?.[1]);
  return accession ? { cik: String(Number(match[1])), accession } : null;
}

/**
 * The key the SEC pane is opened on and a filing awaited under: a US listing
 * by its bare symbol, as the pane names it (SMCI:XNAS and SMCI:NASDAQ are
 * SMCI), a listing abroad by its venue's code (SAN:XPAR is SAN:EPA).
 */
export function secPaneSymbol(symbol: string): string {
  const parsed = parsePublicTickerKey(symbol);
  return parsed.exchange && isUsListingExchange(parsed.exchange) ? parsed.symbol : canonicalTickerKey(symbol);
}

/**
 * The SEC filing a source link opens in the app, under the listing given:
 * the accession its EDGAR link names, else the one a row carries beside a
 * sec.gov link or no link at all (another venue's document ids can look like
 * one). Null opens the link in the browser: any other page, or a filing with
 * no listing to show it under.
 */
export function secFilingRoute(
  url: string | null | undefined,
  target: { symbol?: string | null; accession?: string | null } = {},
): { symbol: string; accession: string } | null {
  const symbol = target.symbol?.trim();
  if (!symbol) return null;
  const linked = secFilingLink(url);
  if (linked) return { symbol, accession: linked.accession };
  if (url?.trim() && !secHost(url)) return null;
  const accession = secAccessionNumber(target.accession);
  return accession ? { symbol, accession } : null;
}

/** What the SEC pane does with a filing it was asked to open. */
export type SecFilingFocusStep = "show" | "supplements" | "filters" | "wait" | "browser" | "drop";

/**
 * What the SEC pane does with the filing `id` it was asked to open, by where
 * its lists hold it: show the row; show the pricing supplements, or drop the
 * Form and Filer filters, that hide it; wait while the list reads. A filing
 * the company's list does not hold (an acquirer's own 8-K in a deal, one
 * past the list) goes to the browser when it came with a link, as it opened
 * before; a restored one gone from the list closes.
 */
export function secFilingFocusStep(id: string, pane: {
  /** Ids of the rows the pane lists. */
  shown: readonly string[];
  /** Pricing supplements the Form and Filer filters keep and the pane hides. */
  hiddenSupplements: readonly string[];
  /** Every filing the pane read for the company. */
  listed: readonly string[];
  /** Whether a Form or Filer filter is on. */
  filtered: boolean;
  /** Whether every list has been read: none loading, none failed. */
  settled: boolean;
  /** Whether the filing came with a link the browser can open. */
  link: boolean;
}): SecFilingFocusStep {
  if (pane.shown.includes(id)) return "show";
  if (pane.hiddenSupplements.includes(id)) return "supplements";
  if (pane.filtered && pane.listed.includes(id)) return "filters";
  if (!pane.settled) return "wait";
  return pane.link ? "browser" : pane.shown.length ? "drop" : "wait";
}
