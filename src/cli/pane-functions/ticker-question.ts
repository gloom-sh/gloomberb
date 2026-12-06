import { apiClient } from "../../api-client";
import { majorListings } from "../../tickers/search/major-listings";
import { classifyInstrumentKind } from "../../tickers/search/ranking";
import type { InstrumentSearchResult } from "../../types/instrument";
import { settleWithin } from "../../utils/async-deadline";
import { CENTRAL_BANKS, centralBankNames } from "../../utils/central-banks";
import { renamedListingFor, renamedListingSymbol } from "../../tickers/renamed-listings";
import { isCurrencyCode } from "../../utils/currency-pair";
import { canonicalTickerKey, exchangeCodeVenues, isUsListingExchange, parsePublicTickerKey, publicTickerKey } from "../../utils/exchanges";
import { logFailure } from "../../utils/log-failure";
import { asksAboutRatesOrMacro } from "./rates-question";

/**
 * A question about named tickers, answered without AI by the functions a desk opens for them: their
 * prices over the days asked about (CMP for several, HP for one, QQ for today's), the first one's news (CN) and its analysts (ANR), or the one function a narrower question asks for (GUIDE, HDS).
 */

/**
 * Words a question writes in capitals that are no company it asks about, whether or not a listing
 * trades under them: AI is C3.ai's ticker and the AI trade, ON onsemi's and a word.
 */
const NOT_TICKERS = new Set([
  // Indices and their gauges: "How did DXY do?" asks about the dollar.
  "DXY", "DX", "VXN", "VVIX", "TOPIX", "ASX", "KOSDAQ", "SENSEX", "NIFTY", "CSI", "SSE", "STI", "KLCI", "SET", "JCI", "PSEI", "TAIEX",
  "TWSE", "IBOV", "MERVAL", "SMI", "AEX", "OMX", "ATX", "MIB", "BIST", "TASI", "JSE", "NZX",
  // Technical indicators, valuation and airline measures: "What does the RSI of NVDA say?" asks about NVDA.
  "RSI", "MACD", "EMA", "SMA", "VWAP", "TWAP", "ATR", "ADX", "OBV", "MFI", "ROC", "TRIX", "DMI", "STOCH", "KDJ", "SAR", "PEG", "BVPS",
  "DPS", "FFO", "AFFO", "GAAP", "CAGR", "WACC", "IRR", "NPV", "NII", "NIM", "ROTCE", "TAM", "LTV", "ASM", "ASMS", "RPM", "RPMS", "RASM",
  "CASM", "PRASM", "TRASM", "RASK", "CASK", "PRASK",
  // Macro figures, agencies and reference rates.
  "HICP", "CPIH", "RPI", "LEI", "GNP", "GDI", "BOP", "NAIRU", "NAHB", "NMI", "TIC", "EIA", "IEA", "DOE", "USDA", "WASDE", "CFTC", "COT",
  "FINRA", "FDIC", "OCC", "CFPB", "FHFA", "HUD", "NBER", "ESMA", "FCA", "PRA", "ESM", "EBA", "EFFR", "IORB", "RRP", "ONRRP", "TGA",
  "BTFP", "SLR", "LCR", "TLTRO", "MLF", "SLF", "OCR", "SELIC", "TIIE", "CORRA", "SARON", "STIBOR", "NIBOR", "BBSW", "BKBM", "JIBAR",
  "KOFR", "TONAR",
  "AM", "AN", "AS", "AT", "BE", "BY", "DO", "GO", "HE", "IF", "IN", "IS", "IT", "ME", "MY", "NO", "OF", "OK", "ON", "OR", "SO", "TO", "UP",
  "US", "WE", "ALL", "AND", "ARE", "CAN", "FOR", "HOW", "LOW", "NEW", "NOT", "NOW", "ONE", "THE", "WHO", "WHY", "YES",
  "AI", "USA", "UK", "EU", "CEO", "CFO", "COO", "CTO", "CPI", "PPI", "PCE", "GDP", "PMI", "ISM", "NFP", "FOMC", "FED", "ECB", "BOJ", "BOE",
  "RBA", "RBI", "PBOC", "SNB", "ETF", "ETFS", "ETN", "ETNS", "IPO", "IPOS", "EPS", "PE", "YTD", "QTD", "MTD", "YOY", "QOQ", "MOM", "ATH",
  "ATM", "OTM", "ITM", "IV", "HV", "DCF", "EBIT", "EBITDA", "FCF", "ROE", "ROA", "ROI", "ROIC", "SEC", "FDA", "FAA", "FTC", "DOJ", "EPA",
  "PDUFA", "ADCOM", "NDA", "BLA", "IND", "EMA", "NICE",
  "IRS", "NYSE", "OPEC", "WTI", "LNG", "EV", "EVS", "API", "SPX", "NDX", "VIX", "DAX", "FTSE", "FX", "PM", "ET", "UTC", "EST", "PST", "GMT",
  "HQ", "PR", "IR", "LBO", "VC", "OTC", "ADR", "ADRS", "REIT", "REITS", "SPAC", "NAV", "AUM", "BPS", "FY", "TTM", "NTM", "LTM", "YOLO",
  "USD", "EUR", "JPY", "GBP", "CNY", "CNH", "HKD", "SGD", "AUD", "CAD", "CHF", "NZD", "INR", "KRW", "BTC", "ETH", "AMEX", "NATO",
  "COVID", "FAANG", "ESG", "CAPEX", "OPEX", "ARPU", "MAU", "DAU", "SAAS", "NFT", "DEFI", "LLM", "LLMS", "GPU", "GPUS", "CPU", "IOT", "HR",
  "PNL", "TBD", "FAQ", "ASAP", "FYI", "IMO", "LOL", "IMF", "BIS", "OECD", "BRICS", "ASEAN", "NAFTA", "USMCA", "CBO", "BLS", "BEA",
  "JOLTS", "ECI", "UST", "JGB", "JGBS", "TIPS", "OAT", "OATS", "BTP", "BTPS", "ACGB", "CDS", "CDX", "SOFR", "OIS", "LIBOR", "SONIA",
  "ESTR", "TONA", "HIBOR", "SHIBOR", "RUT", "DJIA", "DJI", "SOX", "NKY", "HSI", "KOSPI", "TSX", "CAC", "IBEX", "STOXX", "RRR", "LPR",
  "ZIRP", "NIRP", "YCC", "SPR",
]);

/** The central banks by the one word a question names them with (RBNZ, SARB, CBRT, Banxico, Copom): never a company. */
const BANK_WORDS = new Set(CENTRAL_BANKS.flatMap((bank) => centralBankNames(bank))
  .filter((name) => /^[A-Za-z]+$/.test(name)).map((name) => name.toUpperCase()));

type TickerQuestionKind = "equity" | "fund" | "index" | "other";

interface KnownUsListing {
  exchange: string;
  kind: TickerQuestionKind;
}

function tickerKindOf(type?: string | null): TickerQuestionKind {
  if (/index/i.test(type ?? "")) return "index";
  const kind = classifyInstrumentKind(type ?? "");
  if (kind === "equity" || kind === "fund") return kind;
  return "other";
}

let majorUsSymbols: Promise<ReadonlyMap<string, KnownUsListing>> | null = null;

/** The US listings shipped with the app, read the first time a question names a symbol, so a launch never loads them. */
function knownUsSymbols(): Promise<ReadonlyMap<string, KnownUsListing>> {
  majorUsSymbols ??= majorListings().then((listings) => new Map(listings
    .filter(([, , exchange]) => isUsListingExchange(exchange))
    .map(([symbol, , exchange, type]) => [symbol.toUpperCase(), { exchange, kind: tickerKindOf(type) }])));
  return majorUsSymbols;
}

const TICKER_WORD = /(?<![\p{L}\p{N}&/.$:\-])(\$)?([A-Za-z0-9]+(?:[.\-][A-Za-z0-9]+)*)(?::([A-Za-z0-9]+(?::[A-Za-z0-9]+)*))?(?:['’]s)?(?![\p{L}\p{N}&/:\-]|\.[A-Za-z0-9])/gu;
const QUESTION_LISTING_WAIT_MS = 2_000;
const MAX_QUESTION_LOOKUPS = 12;

interface ResolvedQuestionTicker {
  input: string;
  kind: TickerQuestionKind;
}

/** A qualified listing is one token. Bare words still follow the CLI's US-first convention. */
async function questionTickers(question: string, functionCodes: ReadonlySet<string> = new Set()): Promise<ResolvedQuestionTicker[]> {
  const mixedCase = /\p{Ll}/u.test(question);
  const macro = asksAboutRatesOrMacro(question);
  const candidates = new Map<string, { symbol: string; venue?: string; cashtag?: boolean }>();
  for (const match of question.matchAll(TICKER_WORD)) {
    const [, cashtag, word, venue] = match;
    const symbol = word!.toUpperCase();
    if (venue) {
      if (!venue.includes(":")) candidates.set(`${symbol}:${venue.toUpperCase()}`, { symbol, venue });
    } else if (symbol.includes(".") && renamedListingFor(symbol)) {
      candidates.set(symbol, { symbol });
    } else if (cashtag || (mixedCase && word === symbol && /^[A-Z]{2,5}(?:\.[A-Z])?$/.test(symbol)
      && !NOT_TICKERS.has(symbol) && !BANK_WORDS.has(symbol))) {
      candidates.set(symbol, { symbol, cashtag: !!cashtag || candidates.get(symbol)?.cashtag });
    }
  }
  if (!candidates.size) return [];
  const known = await knownUsSymbols();
  const renamedHits = new Map<string, string>();
  for (const [token] of candidates) {
    const renamed = renamedListingFor(token);
    if (renamed) renamedHits.set(token, renamedListingSymbol(renamed));
  }
  const queries = [...candidates.entries()].flatMap(([token, { symbol, venue, cashtag }]) => {
    if (renamedHits.has(token)) return [];
    return venue
      ? exchangeCodeVenues(venue).map((exchange) => publicTickerKey(symbol, exchange))
      : !known.has(symbol) && (cashtag || (!macro && !functionCodes.has(symbol))) ? [symbol] : [];
  });
  const asked = [...new Set(queries)].slice(0, MAX_QUESTION_LOOKUPS);
  const results = asked.length ? await settleWithin(
    apiClient.searchInstrumentsBatch(asked, 40, { signal: AbortSignal.timeout(QUESTION_LISTING_WAIT_MS) })
      .catch(logFailure("cli.ticker-question", "Checking question listings failed", null)), QUESTION_LISTING_WAIT_MS) : null;
  const found = new Map<string, ResolvedQuestionTicker>();
  for (const [token, { symbol, venue }] of candidates) {
    const renamedSymbol = renamedHits.get(token);
    if (renamedSymbol) {
      const parsed = parsePublicTickerKey(renamedSymbol);
      const key = publicTickerKey(parsed.symbol, parsed.exchange);
      if (!found.has(key)) found.set(key, { input: canonicalTickerKey(key), kind: "equity" });
      continue;
    }
    const venues = exchangeCodeVenues(venue);
    const rows = venue ? venues.flatMap((exchange) => results?.get(publicTickerKey(symbol, exchange)) ?? []) : results?.get(token) ?? [];
    const listing = questionListing(symbol, venues, rows, venue ? undefined : known.get(symbol));
    if (listing && (!found.has(listing.key) || venue)) found.set(listing.key, { input: listing.input, kind: listing.kind });
  }
  return [...found.values()];
}

function questionListing(symbol: string, venues: readonly string[], rows: readonly InstrumentSearchResult[], knownUs?: KnownUsListing) {
  const matching = new Map<string, TickerQuestionKind>();
  for (const row of rows) {
    const parsed = parsePublicTickerKey(row.symbol);
    const exchange = parsed.exchange ?? (row.exchange === "SMART" ? row.primaryExchange : row.exchange || row.primaryExchange);
    const [canonical] = exchangeCodeVenues(exchange);
    if (parsed.symbol === symbol && canonical && (!venues.length || venues.includes(canonical)) && !matching.has(canonical)) {
      matching.set(canonical, tickerKindOf(row.type));
    }
  }
  const us = !venues.length && (knownUs?.exchange ?? [...matching.keys()].find(isUsListingExchange));
  if (us) return { key: publicTickerKey(symbol, us), input: symbol, kind: knownUs?.kind ?? matching.get(us) ?? "other" };
  if (matching.size !== 1) return null;
  const [onlyVenue, onlyKind] = [...matching.entries()][0]!;
  const key = publicTickerKey(symbol, onlyVenue);
  return { key, input: canonicalTickerKey(key), kind: onlyKind };
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH = String.raw`(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?`;
const DAY = String.raw`(\d{1,2})(?:st|nd|rd|th)?`;
const YEAR = String.raw`(?:,?\s+(\d{4}))?`;
/** "November 9", "Nov 13, 2026", "9 November 2026", "2026-11-09". */
const DATE = new RegExp(String.raw`\b(?:${MONTH}\s+${DAY}${YEAR}|${DAY}\s+${MONTH}${YEAR}|(\d{4})-(\d{2})-(\d{2}))\b`, "gi");

interface QuestionDate {
  month: number;
  day: number;
  year: number | null;
  at: number;
}

function monthIndex(name: string): number {
  return MONTHS.indexOf(name.toLowerCase().slice(0, 3)) + 1;
}

function questionDates(question: string): QuestionDate[] {
  return [...question.matchAll(DATE)].flatMap((match): QuestionDate[] => {
    const [, monthFirst, dayAfter, yearA, dayFirst, monthAfter, yearB, isoYear, isoMonth, isoDay] = match;
    const date = isoYear
      ? { month: Number(isoMonth), day: Number(isoDay), year: Number(isoYear) }
      : monthFirst
        ? { month: monthIndex(monthFirst), day: Number(dayAfter), year: yearA ? Number(yearA) : null }
        : { month: monthIndex(monthAfter!), day: Number(dayFirst), year: yearB ? Number(yearB) : null };
    return date.month >= 1 && date.month <= 12 && date.day >= 1 && date.day <= 31 ? [{ ...date, at: match.index ?? 0 }] : [];
  });
}

const pad = (value: number) => String(value).padStart(2, "0");

/** A calendar day, or null for one that does not exist (31 November). */
function isoDay(year: number, month: number, day: number): string | null {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 ? `${year}-${pad(month)}-${pad(day)}` : null;
}

/** The days a question asks about: from its first date to its second, or from the one it names. */
interface QuestionWindow {
  from: string;
  /** Absent for "since October 9": up to today. */
  to?: string;
}

/**
 * The dates a question names, as a window: "from November 9 to November 13,
 * 2026" is 2026-11-09 to 2026-11-13, a year given once counting for both. A
 * date without a year is this year's, last year's when this year's has not
 * come yet. One date is that day, or from it after "since", "after" or
 * "from". Null when it names none.
 */
function questionWindow(question: string, now = new Date()): QuestionWindow | null {
  const dates = questionDates(question);
  if (dates.length === 0) return null;
  const today = now.toISOString().slice(0, 10);
  const statedYear = dates.find((date) => date.year !== null)?.year ?? null;
  const days = dates.slice(0, 2).map((date) => {
    const year = date.year ?? statedYear ?? now.getUTCFullYear();
    const day = isoDay(year, date.month, date.day);
    // "October 9" asked in January is last October's.
    return day && date.year === null && statedYear === null && day > today ? isoDay(year - 1, date.month, date.day) : day;
  });
  if (days.some((day) => day === null)) return null;
  const [first, second] = days as string[];
  if (second) return first! <= second ? { from: first!, to: second } : { from: second, to: first! };
  // "How did DAL trade after its earnings on October 9?" asks from that day on.
  const opened = /\b(?:since|after|from)\b[^.?!;]*$/i.test(question.slice(0, dates[0]!.at));
  return opened ? { from: first! } : { from: first!, to: first! };
}

/** A year a question asks about whole ("in 2025"), or from ("since 2024"). */
function questionYear(question: string, now: Date): QuestionWindow | null {
  const match = /\b(in|during|for|since|from)\s+((?:19|20)\d{2})\b/i.exec(question);
  const year = match ? Number(match[2]) : NaN;
  if (!match || year > now.getUTCFullYear()) return null;
  return /^(?:since|from)$/i.test(match[1]!) ? { from: `${year}-01-01` } : { from: `${year}-01-01`, to: `${year}-12-31` };
}

/** A span of recent days a question names in words, as CMP's presets: today's quotes, this week, this month, this year. */
type QuestionSpan = "today" | "1W" | "1M" | "YTD";

function questionSpan(text: string): QuestionSpan | null {
  if (/\b(?:ytd|year[- ]to[- ]date|this year)\b/.test(text)) return "YTD";
  if (/\b(?:this|past|last) month\b/.test(text)) return "1M";
  if (/\b(?:this|past|last) week\b/.test(text)) return "1W";
  if (/\b(?:today|right now|intraday|this morning|this afternoon)\b/.test(text)) return "today";
  return null;
}

/** How a price moved, traded or compares: what the price functions answer. */
const PRICE_MOVE = new RegExp(String.raw`\b(?:mov(?:e|ed|es|ing|ement|ements)|trad(?:e|ed|es|ing)|perform(?:ed|s|ing|ance)?|returns?|returned|`
  + String.raw`rall(?:y|ied|ies)|f[ae]ll|falls|falling|drop(?:s|ped|ping)?|slump(?:ed|s)?|plung(?:e|ed|es)|sank|sink(?:s|ing)?|tank(?:ed|s)?|`
  + String.raw`tumbl(?:e|ed|es)|ris(?:e|en|es|ing)|rose|gain(?:ed|s)?|lost|jump(?:ed|s)?|surg(?:e|ed|es)|soar(?:ed|s)?|spik(?:e|ed|es)|`
  + String.raw`climb(?:ed|s)?|los(?:e|es|ing)|sell-?offs?|sold off|price action|prices?(?! targets?)|chart|compare[sd]?|comparison|versus|vs)\b`
  + String.raw`|\d(?:\.\d+)?\s?%`
  + String.raw`|\bhow (?:did|does|do|is|are|has|have)\b.*\b(?:do|doing|done|go|going|gone)\b`);
const NEWS = /\b(?:news|headlines?|stor(?:y|ies)|why|happen(?:ed|ing)?|going on)\b/;
const ANALYSTS = /\b(?:analysts?|upgrad\w*|downgrad\w*|ratings?|rated|price targets?|targets?|recommendations?|coverage|initiat\w*|overweight|underweight|outperform)\b/;
const GUIDANCE = /\b(?:guid(?:e|ed|es|ing|ance)|outlook|forecasts?)\b/;
const HOLDERS = /\b(?:holds?|holders?|owns?|owners?|ownership|institutions?|institutional|stakes?)\b/;
/** The growth a price assumes: what RDCF solves for ("implied FCF growth", "priced-in growth", "reverse DCF"). */
const IMPLIED_GROWTH = /\b(?:implied|priced[- ]in|price implies|market[- ]implied)\b[^.?!]*\bgrowth\b|\b(?:reverse )?dcf\b|\bdiscounted cash flows?\b/;
/** How the tickers are valued: RV's multiples and yields side by side. */
const VALUATION = /\b(?:valuations?|valued|valuing|cheap(?:er|est)?|expensive|over-?valued|under-?valued|multiples?|p\/e|pe ratios?|fcf yields?|free cash flow yields?|ev\/s(?:ales)?)\b/;
/** A ranking of the tickers that names no price move or window: RV's columns rank them. */
const RANKING = /\brank(?:s|ed|ing)?\b/;
/** Options, skew, IV, and hedging asks for a named ticker. */
const HEDGE_SCENARIO = /\b(?:tail\s+hedg\w*|put\s+hedg\w*|protective\s+put|collar|option\s+scenario|payoff|hedg\w*[^.?!]*\b(?:puts?|options?)|(?:puts?|options?)[^.?!]*\bhedg\w*)\b/;
const VOL_SKEW = /\b(?:implied\s+vol\w*|vol(?:atility)?\s+surface|put\s+skew|vol(?:atility)?\s+skew|skew)\b/;
const IV_HISTORY = /\b(?:iv\s+(?:rank|percentile|pctl|history)|implied\s+vol\w*\s+(?:rank|percentile|history)|vol\s+comp\w*)\b/;
const OPTIONS_CHAIN = /\b(?:options?\s+chain|put\s+cost|option\s+cost|puts?|calls?|strikes?|expir(?:y|ies|ation))\b/;
/** Biotech catalyst, liquidity/runway, dividend, and SEC risk-factor asks for named tickers. */
const PDUFA_ASK = /\b(?:pdufa|fda\s+(?:action|target|decision)\s+dates?|drug\s+decision\s+dates?)\b/;
const ADVISORY_ASK = /\b(?:advisory\s+committees?|adcoms?)\b/;
const RUNWAY_ASK = /\b(?:cash\s+runway|runway|cash\s+burn|burn\s+rate|months\s+of\s+cash)\b/;
const DIVIDEND_ASK = /\b(?:dividends?|payout\s+ratios?|ex-?dates?)\b/;
const RISK_FACTORS_ASK = /\b(?:risk\s+factors?|item\s+1a|10-?k\s+risks?)\b/;
/** Company-only functions that error on ETFs, funds, and indices. */
const COMPANY_ONLY_CODES = new Set<TickerQuestionFunction["code"]>(["CN", "ANR", "GUIDE", "RDCF", "RISK"]);

/** Explicit reporting currency named after "in" ("in CHF", "denominated in EUR"), validated as ISO 4217. */
function questionCurrency(question: string): string | null {
  const match = /\b(?:in|denominated\s+in|converted\s+to)\s+([A-Z]{3})\b/.exec(question)
    ?? /\b(?:in|denominated\s+in|converted\s+to)\s+(usd|eur|gbp|jpy|chf|cad|aud|nzd|hkd|sgd|cny|cnh|sek|nok|dkk|inr|krw|twd|brl|mxn|zar|try|pln|ils)\b/i.exec(question);
  const code = match?.[1]?.toUpperCase();
  return code && isCurrencyCode(code) ? code : null;
}

/** A function a ticker question is answered with, and how to run it for the tickers named. */
interface TickerQuestionFunction {
  /** The function's code, as `gloom fn` and the command bar take it. */
  code: "CMP" | "HP" | "QQ" | "CN" | "ANR" | "GUIDE" | "HDS" | "DES" | "RDCF" | "RV" | "OMON" | "OVDV" | "OSA" | "VCA" | "CATL" | "FA" | "DVD" | "RISK" | "FXC";
  /** As `gloom fn` takes it after the code (`DAL,UAL,AAL --from 2026-11-09 --to 2026-11-13`). */
  argument: string;
  /** As the command bar takes it after the code (`DAL,UAL,AAL`). */
  input: string;
}

/** What a question asks of the tickers it names; null when it names none. */
export interface TickerQuestion {
  tickers: string[];
  /** The first verified listing, used by functions that take one. */
  primary: string;
  /** Detected asset class of the primary listing so ETFs and indices skip company-only functions. */
  primaryKind: TickerQuestionKind;
  functions: TickerQuestionFunction[];
}

function priceFunction(
  tickers: readonly string[],
  window: QuestionWindow | null,
  span: QuestionSpan | null,
  now: Date,
  currency: string | null = null,
): TickerQuestionFunction {
  const list = tickers.join(",");
  const dates = window ? ` --from ${window.from}${window.to ? ` --to ${window.to}` : ""}` : "";
  if (!window && span === "today") return { code: "QQ", argument: list, input: list };
  if (tickers.length > 1) {
    const preset = !window && span && span !== "today" ? ` --range-preset ${span}` : "";
    const ccy = currency ? ` --currency ${currency}` : "";
    return { code: "CMP", argument: `${list}${dates}${preset}${ccy}`, input: list };
  }
  const range = window ? dates : span === "YTD" ? ` --from ${now.getUTCFullYear()}` : span === "1W" || span === "1M" ? ` --range ${span}` : "";
  return { code: "HP", argument: `${list}${range}`, input: list };
}

/**
 * What a question naming tickers asks of them. A move, a trade, a comparison
 * or days asked about get the price function run over those days, then the
 * first ticker's news and analysts; a question about guidance or holders gets
 * that function; one about news or analysts those; a question that names
 * tickers and asks nothing a function answers gets DES, CN and ANR. A
 * question about the growth a price implies gets RDCF for each ticker and RV
 * for all of them; one about valuation, or a ranking that names no price move,
 * RV first. A question about
 * earnings or the like is left to the catalog, run for the tickers
 * (`functionsForQuestion`).
 */
export async function tickerQuestion(
  question: string,
  { now = new Date(), functionCodes }: { now?: Date; functionCodes?: ReadonlySet<string> } = {},
): Promise<TickerQuestion | null> {
  const resolved = await questionTickers(question, functionCodes);
  if (resolved.length === 0) return null;
  const tickers = resolved.map((entry) => entry.input);
  const kinds = new Map(resolved.map((entry) => [entry.input, entry.kind]));
  const text = question.toLowerCase();
  const primary = tickers[0]!;
  const primaryKind = resolved[0]!.kind;
  const allowsCompany = (ticker = primary) => {
    const kind = kinds.get(ticker) ?? "other";
    return kind !== "fund" && kind !== "index";
  };
  const keepCompatible = (fns: TickerQuestionFunction[], targetFor = (fn: TickerQuestionFunction) => fn.input.split(",")[0] ?? primary) =>
    fns.filter((fn) => !COMPANY_ONLY_CODES.has(fn.code) || allowsCompany(targetFor(fn)));
  const window = questionWindow(question, now) ?? questionYear(question, now);
  const span = questionSpan(text);
  const currency = questionCurrency(question);
  const one = (code: TickerQuestionFunction["code"], ticker = primary): TickerQuestionFunction => ({ code, argument: ticker, input: ticker });
  const firstCompany = tickers.find((ticker) => allowsCompany(ticker)) ?? primary;
  const list = tickers.join(",");
  const topical: TickerQuestionFunction[] = keepCompatible([
    ...(RUNWAY_ASK.test(text) ? [{ code: "FA" as const, argument: `${firstCompany} --statement liquidity`, input: firstCompany }] : []),
    ...(PDUFA_ASK.test(text) ? [{ code: "CATL" as const, argument: `${firstCompany} --type pdufa`, input: firstCompany }] : []),
    ...(ADVISORY_ASK.test(text) ? [{ code: "CATL" as const, argument: `${firstCompany} --type advisory`, input: firstCompany }] : []),
    ...(RISK_FACTORS_ASK.test(text) ? [one("RISK", firstCompany)] : []),
    ...(DIVIDEND_ASK.test(text) ? [{ code: "DVD" as const, argument: list, input: list }] : []),
  ]);
  // "Rank MSFT and META on implied FCF growth" asks RDCF of each and RV of all of them, never one ticker's IV history:
  // the first ticker's RDCF, every ticker side by side in RV, then the other tickers' RDCF.
  const relative = { code: "RV" as const, argument: list, input: list };
  if (IMPLIED_GROWTH.test(text)) {
    return {
      tickers, primary, primaryKind,
      functions: keepCompatible([one("RDCF"), ...(tickers.length > 1 ? [relative] : []), ...tickers.slice(1).map((ticker) => one("RDCF", ticker))]),
    };
  }
  if (VALUATION.test(text)) {
    return { tickers, primary, primaryKind, functions: keepCompatible([relative, ...tickers.map((ticker) => one("RDCF", ticker))]) };
  }
  const optionFns: TickerQuestionFunction[] = [
    ...(HEDGE_SCENARIO.test(text) ? [one("OSA")] : []),
    ...(IV_HISTORY.test(text) ? [one("VCA")] : []),
    ...(VOL_SKEW.test(text) ? [one("OVDV")] : []),
    ...(OPTIONS_CHAIN.test(text) ? [one("OMON")] : []),
  ];
  if (optionFns.length > 0) {
    const asksPrice = /\b(?:current\s+price|prices?,)\b/.test(text);
    const functions = asksPrice ? [one("DES"), ...optionFns] : optionFns;
    return { tickers, primary, primaryKind, functions };
  }
  // A single-ETF yield/duration comparison against Treasuries needs DES + GC, not HP/CN/ANR.
  const bondCompareOnly = tickers.length === 1 && primaryKind === "fund" && asksAboutRatesOrMacro(question)
    && !window && !span && /\b(?:yield|duration)\b/.test(text);
  if (bondCompareOnly) {
    return { tickers, primary, primaryKind, functions: [one("DES")] };
  }
  if (window || span || PRICE_MOVE.test(text)) {
    const price = priceFunction(tickers, window, span, now, currency);
    if (topical.length > 0) {
      return { tickers, primary, primaryKind, functions: [price, ...topical] };
    }
    const follow = allowsCompany() ? [one("CN"), one("ANR")] : [one("DES")];
    return { tickers, primary, primaryKind, functions: [price, ...follow] };
  }
  if (topical.length > 0) {
    const fx = currency ? [{ code: "FXC" as const, argument: currency, input: currency }] : [];
    return { tickers, primary, primaryKind, functions: [...topical, ...fx] };
  }
  if (RANKING.test(text)) {
    return { tickers, primary, primaryKind, functions: keepCompatible([relative, ...tickers.map((ticker) => one("RDCF", ticker))]) };
  }
  const asked: TickerQuestionFunction[] = keepCompatible([
    ...(GUIDANCE.test(text) ? [one("GUIDE")] : []),
    ...(HOLDERS.test(text) ? [one("HDS")] : []),
    ...(ANALYSTS.test(text) ? [one("ANR")] : []),
    ...(NEWS.test(text) ? [one("CN")] : []),
  ]);
  return { tickers, primary, primaryKind, functions: asked };
}
