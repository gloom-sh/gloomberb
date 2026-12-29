import {
  OTHER_VENUES_CATEGORY,
  type TickerSearchInstrumentClass,
  type TickerSearchRankableItem,
} from "./types";
import { getListingSymbol, tickerHasListingSuffix } from "../../sources/listing-symbols";
import { currencyPairCode } from "../../utils/currency-pair";
import { typedCoinPairListing } from "../../utils/crypto-pair";
import {
  canonicalExchange,
  exchangeCodeVenues,
  isKnownExchangeCode,
  isPredictionMarketExchange,
  isSharedExchangeCode,
  isUsListingExchange,
  isUsOtcVenue,
  parsePublicTickerKey,
  typedExchangeCode,
  typedExchangeVenue,
  US_LISTING_EXCHANGES,
} from "../../utils/exchanges";
import { foldTypedText } from "../../utils/typed-text";
import { assetClassKeeps, assetClassMarketSymbol, instrumentClassCode, parseAssetClassQuery } from "./asset-classes";
import { futuresContractByCode } from "../../market-data/futures-board";
import { legalForm, otherLegalFormCompany, sameCompany } from "../company-name";

const FUND_TYPES = new Set(["ETF", "ETN", "ETP", "FUND", "MUTUALFUND", "CEF", "CLOSEDEND"]);
const DERIVATIVE_TYPES = new Set(["OPT", "OPTION", "OPTIONS", "FUT", "FUTURE", "FUTURES", "PERP", "PERPETUAL", "WARRANT", "WARRANTS", "RIGHT", "RIGHTS"]);
const EQUITY_TYPES = new Set(["STK", "STOCK", "EQUITY", "COMMONSTOCK", "COMMON STOCK", "ADR", "DEPOSITARY RECEIPT", "DEPOSITARYRECEIPT", "ORDINARYSHARES", "ORDINARY SHARES", "REIT", "REAL ESTATE INVESTMENT TRUST"]);
const COMPANY_NAME_SUFFIXES = new Set([
  "AG",
  "AKTIENGESELLSCHAFT",
  "CO",
  "COMPANY",
  "CORP",
  "CORPORATION",
  "INC",
  "INCORPORATED",
  "LTD",
  "LIMITED",
  "NV",
  "PLC",
  "R",
  "REGISTERED",
  "SA",
  "SE",
]);

/** Words in a search that say where to look ("toyota tokyo"), each with the venue labels it matches. */
const VENUE_HINT_ALIASES: Record<string, string[]> = {
  NASDAQ: ["NASDAQ", "NMS"],
  NYSE: ["NYSE", "NYSE ARCA", "ARCA"],
  AMEX: ["AMEX"],
  TSX: ["TSX", "TORONTO"],
  TORONTO: ["TORONTO", "TSX"],
  XETRA: ["XETRA"],
  TOKYO: ["TOKYO STOCK EXCHANGE", "TOKYO", "JPX"],
  JPX: ["JPX", "TOKYO STOCK EXCHANGE", "TOKYO"],
  LSE: ["LSE", "LONDON"],
  HKEX: ["HKEX", "HONG KONG"],
  SWISS: ["SWISS", "SIX"],
  BUE: ["BUENOS AIRES", "BUE"],
  BUENOS: ["BUENOS AIRES", "BUE"],
  AIRES: ["BUENOS AIRES", "BUE"],
};

/** A code the venue list reads as several venues (TSE: Toronto or Tokyo) ranks a row on any of them. */
function sharedCodeHint(code: string): string[] {
  return [code, ...exchangeCodeVenues(code).flatMap((venue) => VENUE_HINT_ALIASES[venue] ?? [venue])];
}

const EXCHANGE_HINT_ALIASES: Record<string, string[]> = { ...VENUE_HINT_ALIASES, TSE: sharedCodeHint("TSE") };

const ASSET_HINT_MAP: Record<string, TickerSearchInstrumentClass> = {
  STOCK: "equity",
  STK: "equity",
  EQUITY: "equity",
  SHARE: "equity",
  SHARES: "equity",
  COMMON: "equity",
  ETF: "fund",
  ETN: "fund",
  ETP: "fund",
  FUND: "fund",
  OPTION: "derivative",
  OPTIONS: "derivative",
  CALL: "derivative",
  PUT: "derivative",
  WARRANT: "derivative",
  WARRANTS: "derivative",
  FUTURE: "derivative",
  FUTURES: "derivative",
  PERP: "derivative",
  PERPS: "derivative",
  PERPETUAL: "derivative",
  PERPETUALS: "derivative",
};

const SAVED_MATCH_BONUS = 900;
/**
 * The symbol match rank of a benchmark future asked for by its commodity's name: above an exact symbol
 * (4), so the future leads and the company or fund of that ticker follows it.
 */
const BENCHMARK_FUTURE_RANK = 5;
/** What a benchmark future's own name is worth as a text match: an exact alias. */
const BENCHMARK_FUTURE_NAME_SCORE = 8_000;
/** How many times more popular a company whose name only starts with the query must be to lead one named exactly as typed. */
const POPULARITY_LEAD_RATIO = 2;

interface SearchQueryIntent {
  rawQuery: string;
  normalizedQuery: string;
  compactQuery: string;
  companyQuery: string;
  companyQueryKey: string;
  exchangeHints: string[];
  assetPreference: TickerSearchInstrumentClass | null;
}

export function findExactTickerSearchMatch<T extends Pick<TickerSearchRankableItem, "label"> & Partial<TickerSearchRankableItem>>(
  items: T[],
  query: string,
  options?: { allowPeerUsListingVenues?: boolean },
): T | null {
  const literal = items.find((item) => normalizeTickerSymbol(item.symbol || item.label) === normalizeTickerSymbol(query));
  if (literal) return literal;
  if (isQualifiedTickerQuery(query)) {
    return items.find((item) => matchesQualifiedTicker(item, query, options?.allowPeerUsListingVenues)) ?? null;
  }
  // Preserve provider-declared padding variants (00700 for 0700), but a
  // different numeric listing of the same company is only a search hit.
  const digits = /^\d+$/.test(query.trim()) ? query.trim().replace(/^0+/, "") : null;
  const aliasForms = buildSymbolAliases(query);
  const normalizedAliases = new Set(aliasForms.map((value) => normalizeSearchText(value)));
  const compactAliases = new Set(aliasForms.map((value) => compactSearchText(value)));

  return items.find((item) => {
    const symbol = item.symbol || item.label;
    if (isExplicitMarketSymbol(symbol) || isCryptoInstrumentType(item.instrumentType)) return false;
    if (digits != null) {
      const code = parsePublicTickerKey(symbol).symbol;
      if (/^\d+$/.test(code) && code.replace(/^0+/, "") !== digits) return false;
    }
    return getItemSearchAliases(item).some((alias) =>
      normalizedAliases.has(normalizeSearchText(alias))
      || compactAliases.has(compactSearchText(alias))
    );
  }) ?? null;
}

export function isCryptoInstrumentType(type?: string): boolean {
  return ["CRYPTO", "CRYPTOCURRENCY", "DIGITALCURRENCY"].includes((type ?? "").toUpperCase().replace(/[\s_-]/g, ""));
}

export interface ExplicitVenueQuery {
  /** The symbol or company name before the venue separator. */
  baseQuery: string;
  /** The venue code as typed, upper-cased (e.g. "NYSE", "HKEX", "TSE", "IDX"). */
  typedCode: string;
  /** Display venue label for messages ("NYSE", "HKEX", or shared code like "TSE"). */
  venueLabel: string;
  /** Canonical exchange codes that satisfy this venue constraint (e.g. ["TSX", "JPX"] for TSE, or all US listing venues for NYSE). */
  venues: readonly string[];
  /** Specific canonical venue named when the code belongs to a wider market (e.g. "NYSE" inside US listing venues), for tie-breaking. */
  exactVenue?: string;
}

/**
 * Canonical venues that satisfy an explicit typed exchange code.
 * The US primary listing venues (NYSE, NASDAQ, AMEX, ARCA, BATS) share one
 * market for this constraint; OTC does not count as one of them.
 */
function explicitVenueCodes(typedCode: string): string[] {
  const venues = exchangeCodeVenues(typedCode);
  if (venues.some((venue) => isUsListingExchange(venue))) {
    return [...new Set([...venues, ...US_LISTING_EXCHANGES])];
  }
  return venues;
}

/**
 * Parses a search query that explicitly names its venue (`NAME:EXCH` or `SYM:EXCH`,
 * where EXCH is a known exchange code or typed venue alias). Returns null for unqualified
 * queries, trailing-colon pickers (`NET:`), partial venue prefixes (`NET:N`), series keys
 * (`FRED:DFII10`), and prediction-market keys (`KALSHI:...`).
 */
export function parseExplicitVenueQuery(rawQuery: string): ExplicitVenueQuery | null {
  const assetClass = parseAssetClassQuery(rawQuery);
  const folded = foldTypedText(assetClass?.symbolQuery ?? rawQuery).trim();
  if (!folded) return null;
  const firstColon = folded.indexOf(":");
  if (firstColon > 0 && isPredictionMarketExchange(folded.slice(0, firstColon))) return null;
  const separator = folded.lastIndexOf(":");
  if (separator <= 0 || separator === folded.length - 1) return null;
  const typedCode = folded.slice(separator + 1).trim().toUpperCase();
  if (!typedCode || (!isKnownExchangeCode(typedCode) && !typedExchangeVenue(typedCode))) return null;
  const canonical = canonicalExchange(typedCode);
  let baseQuery = folded.slice(0, separator).trim();
  for (let nested = baseQuery.lastIndexOf(":"); nested > 0; nested = baseQuery.lastIndexOf(":")) {
    if (canonicalExchange(baseQuery.slice(nested + 1)) !== canonical) break;
    baseQuery = baseQuery.slice(0, nested).trim();
  }
  if (!baseQuery) return null;
  const venues = explicitVenueCodes(typedCode);
  if (venues.length === 0) return null;
  const venueLabel = isSharedExchangeCode(typedCode)
    ? typedCode
    : typedExchangeVenue(typedCode) ?? canonical;
  const exactVenue = isSharedExchangeCode(typedCode) ? undefined : venueLabel;
  return { baseQuery, typedCode, venueLabel, venues, exactVenue };
}

/** Whether a search candidate or command-bar row is an off-venue alternative. */
export function isOtherVenueItem(item: { otherVenue?: boolean; category?: string }): boolean {
  return item.otherVenue === true || item.category === OTHER_VENUES_CATEGORY;
}

/** Whether a canonical exchange code satisfies any venue in `venues` (including IOB on LSE, TPEX on TWSE, and OTC tiers on OTC). */
function exchangeMatchesVenues(canonical: string, venues: readonly string[]): boolean {
  return venues.includes(canonical)
    || (canonical === "IOB" && venues.includes("LSE"))
    || (canonical === "TPEX" && venues.includes("TWSE"))
    || (venues.includes("OTC") && isUsOtcVenue(canonical));
}

function itemCanonicalVenues(
  item: Partial<Pick<TickerSearchRankableItem, "label" | "symbol" | "exchangeLabel" | "primaryExchangeLabel" | "right">> & {
    listing?: { exchange?: string; primaryExchange?: string };
  },
): string[] {
  const fromSymbol = parsePublicTickerKey(normalizeTickerSymbol(item.symbol || item.label || "")).exchange;
  const exchangeLabel = item.exchangeLabel ?? item.listing?.exchange;
  const primaryExchangeLabel = item.primaryExchangeLabel ?? item.listing?.primaryExchange;
  const raw = exchangeLabel === "SMART"
    ? [fromSymbol, primaryExchangeLabel, item.right]
    : (exchangeLabel || primaryExchangeLabel)
      ? [fromSymbol, exchangeLabel, primaryExchangeLabel]
      : [fromSymbol, item.right];
  return raw
    .map((value) => canonicalExchange(value))
    .filter((value) => !!value && value !== "SMART");
}

/** Whether a search item trades on one of the venues named by an explicit-venue query. */
export function matchesExplicitVenue(
  item: Partial<Pick<TickerSearchRankableItem, "label" | "symbol" | "exchangeLabel" | "primaryExchangeLabel" | "right">> & {
    listing?: { exchange?: string; primaryExchange?: string };
  },
  explicit: Pick<ExplicitVenueQuery, "venues">,
): boolean {
  const venues = itemCanonicalVenues(item);
  return venues.some((venue) => exchangeMatchesVenues(venue, explicit.venues));
}

/** A query that names its venue or market: SYM:EXCH, a listing suffix (7203.T), a future or a pair. */
export function isQualifiedTickerQuery(query: string): boolean {
  const symbol = normalizeTickerSymbol(foldTypedText(query));
  return isExplicitMarketSymbol(symbol) || !!parsePublicTickerKey(symbol).exchange || tickerHasListingSuffix(symbol)
    || parseExplicitVenueQuery(query) != null;
}

/** Futures, currency pairs, and indices use punctuation as part of their identity. */
export function isExplicitMarketSymbol(symbol: string): boolean {
  return /[=^]/.test(symbol) || /^[A-Z]{3}\/[A-Z]{3}$/i.test(symbol.trim());
}

export function getForexQuoteCurrency(symbol: string): string | undefined {
  return currencyPairCode(normalizeTickerSymbol(symbol))?.slice(3);
}

/** A preferred share without a series is listed with or without a last dot: TY.PR. and TY.PR are one line. */
const withoutPreferredDot = (symbol: string) => symbol.replace(/\.PR\.$/, ".PR");

/** Venue and market syntax must survive exact matching. Only explicit FX forms are equivalent. */
function matchesQualifiedTicker(
  item: Pick<TickerSearchRankableItem, "label"> & Partial<TickerSearchRankableItem>,
  query: string,
  allowPeerUsListingVenues = false,
): boolean {
  const normalized = normalizeTickerSymbol(foldTypedText(query));
  const symbol = normalizeTickerSymbol(item.symbol || item.label);
  if (symbol === normalized) return true;
  const requested = parsePublicTickerKey(normalized);
  const candidate = parsePublicTickerKey(symbol);
  const exchanges = (item.exchangeLabel === "SMART"
    ? [candidate.exchange, item.primaryExchangeLabel, item.right]
    : [candidate.exchange, item.exchangeLabel, item.primaryExchangeLabel, item.right])
    .filter((value): value is string => !!value && value !== "SMART");
  if (requested.exchange) {
    // EURUSD:CCY and EURUSD:FX name the pair listed as EURUSD=X on CCY.
    const pair = currencyPairCode(requested.symbol, requested.exchange);
    // A code that names several venues (TSE: Toronto or Tokyo) matches a row on
    // any of them; in search contexts, US primary listing venues (NYSE, NASDAQ,
    // AMEX, ARCA, BATS; never OTC) also share one market.
    const typedCode = typedExchangeCode(normalized);
    const venues = allowPeerUsListingVenues ? explicitVenueCodes(typedCode) : exchangeCodeVenues(typedCode);
    const matchingExchanges = exchanges.filter((exchange) => exchangeMatchesVenues(canonicalExchange(exchange), venues));
    if (matchingExchanges.length === 0) return false;
    // A search row carrying its venue suffix (XU100.IS on BIST) matches the venue-qualified form (XU100:BIST).
    const suffixed = matchingExchanges.some((exchange) =>
      normalizeTickerSymbol(getListingSymbol(requested.symbol, exchange)) === candidate.symbol);
    // A code the venue renamed is the line the server sent with it as an alias there: ROG:SWX is Roche's ROP:SWX.
    // Another spelling of the row's own symbol (SHIB-USD for SHIB/USD) is no other code.
    const renamed = !isCryptoInstrumentType(item.instrumentType) && !!item.searchAliases?.some((alias) =>
      normalizeTickerSymbol(alias) === requested.symbol && compactSearchText(alias) !== compactSearchText(candidate.symbol));
    return withoutPreferredDot(candidate.symbol) === withoutPreferredDot(requested.symbol) || suffixed || renamed || (pair != null && currencyPairCode(candidate.symbol) === pair);
  }
  if (isExplicitMarketSymbol(requested.symbol)) {
    const pair = currencyPairCode(requested.symbol);
    return candidate.symbol === requested.symbol || (pair != null && currencyPairCode(candidate.symbol) === pair);
  }
  return exchanges.some((exchange) => getListingSymbol(candidate.symbol, exchange).toUpperCase() === normalized);
}

function getTickerSearchListingKey(item: Pick<TickerSearchRankableItem, "label"> & Partial<TickerSearchRankableItem>): string {
  const parsed = parsePublicTickerKey(normalizeTickerSymbol(item.symbol || item.label));
  const exchange = parsed.exchange || (item.exchangeLabel === "SMART" ? item.primaryExchangeLabel
    : item.exchangeLabel || item.primaryExchangeLabel || item.right);
  return `${parsed.symbol}|${canonicalExchange(exchange)}${item.contractKey ? `|${item.contractKey}` : ""}`;
}

export function rankTickerSearchItems<T extends Pick<TickerSearchRankableItem, "id" | "label" | "detail" | "kind" | "category" | "right"> & Partial<TickerSearchRankableItem>>(
  items: T[],
  rawQuery: string,
): T[] {
  // A trailing class code ("ES FUT") keeps only rows of that class and ranks
  // the words before it.
  const assetClass = parseAssetClassQuery(rawQuery);
  const query = assetClass?.symbolQuery ?? rawQuery;
  const explicitVenue = parseExplicitVenueQuery(query);
  const intent = analyzeSearchQuery(explicitVenue ? explicitVenue.baseQuery : query, query);
  if (!intent.normalizedQuery) return items;
  // A sector word ("defense") is answered by the funds that track it before the small companies whose names
  // contain it; the server's own order of those funds is the best signal of their size.
  const themeWord = explicitVenue ? null : themeQueryWord(items, query);
  // The rows the server sent for the whole query as a kind of fund ("spot bitcoin ETF" is IBIT, FBTC, ...)
  // carry it as a keyword: they answer it more than a fund whose name happens to hold the words.
  const categoryKeyword = assetClass ? normalizeSearchText(rawQuery) : "";
  // A name typed with its legal form matches its lines however a venue spells the form ("Blue Owl Capital Corp"
  // for "Blue Owl Capital Corporation"), and the same name under another form is another company, a near name.
  const formFree = legalForm(intent.companyQuery) ? intent.companyQueryKey : "";
  const otherForm = otherLegalFormCompany(intent.companyQuery, items.map((item) => item.detail.split("|")[0]));

  const ranked = (assetClass
    ? items.filter((item) => assetClassKeeps(assetClass.code, instrumentClassCode({
      instrumentClass: item.instrumentClass,
      instrumentType: item.instrumentType,
      symbol: item.symbol || item.label,
      exchange: item.exchangeLabel || item.right,
    })) || namesWholeQuery(item.detail.split("|")[0] ?? "", rawQuery))
    : items)
    .map((item, index) => {
      // A saved public key replaces its provider row during deduplication.
      const listing = parsePublicTickerKey(item.symbol || item.label);
      const exactListingSymbol = listing.exchange && !isQualifiedTickerQuery(query)
        && listing.symbol === normalizeTickerSymbol(query) ? listing.symbol : null;
      const normalizedLabel = normalizeSearchText(exactListingSymbol ?? item.label);
      const normalizedDetail = normalizeSearchText(item.detail);
      const normalizedRight = normalizeSearchText(item.right || "");
      const companyNameKey = getCompanyNameKey(item.detail);
      const textQueries = [intent.normalizedQuery, intent.companyQuery, formFree].filter(Boolean);
      const labelScore = maxScoreForQueries(textQueries, normalizedLabel, {
        exact: 24_000,
        prefix: 18_000,
        substring: 14_000,
        fuzzy: 7_000,
      });
      const detailScore = Math.max(
        maxScoreForQueries(textQueries, normalizedDetail, {
          exact: 4_500,
          prefix: 3_800,
          substring: 2_600,
          fuzzy: 600,
        }),
        explicitVenue ? 0 : maxScoreForQueries(textQueries, normalizedRight, {
          exact: 1_200,
          prefix: 1_000,
          substring: 700,
          fuzzy: 100,
        }),
      );
      const aliases = getItemSearchAliases(item);
      // "nasdaq futures" reads as a venue and a type with no name left to match, so the future the server sent
      // for what was typed matches by its own names.
      const aliasScore = (exactListingSymbol ? [...aliases, exactListingSymbol] : aliases)
        .reduce((best, alias) => Math.max(best, scoreSearchAlias(intent, alias)), answersToFutureName(item, query) ? BENCHMARK_FUTURE_NAME_SCORE : 0);
      // Several words match on all of them, in any order, across the name, type,
      // venue and the themes the row answers to; a theme alone ranks after a name.
      const keywordScore = scoreAllWords(intent, [...(item.searchKeywords ?? [])]) > 0 ? KEYWORD_MATCH_SCORE : 0;
      const wordsScore = labelScore + detailScore + aliasScore > 0 ? 0
        : scoreAllWords(intent, [item.label, item.detail, ...(explicitVenue ? [] : [item.right ?? ""]), ...(item.searchKeywords ?? [])]);
      const textScore = labelScore + detailScore + aliasScore + Math.max(keywordScore, wordsScore)
        + (isQualifiedTickerQuery(query) && matchesQualifiedTicker(item, query, true) ? 100_000 : 0);
      const onVenue = !explicitVenue || matchesExplicitVenue(item, explicitVenue);
      const exactVenueMatch = !!explicitVenue?.exactVenue
        && itemCanonicalVenues(item).includes(explicitVenue.exactVenue);
      const saved = isSavedSearchItem(item);
      const explicitIntentScore = scoreAssetPreference(intent, item.instrumentClass)
        + scoreExchangePreference(intent, item);
      const priorityScore = explicitIntentScore + scoreListingPriority(item);
      // A company or fund the service found by a name it does not bear in this row (the one it had before it was
      // renamed, a trade name) answers to that name as much as its listing's own name says so. An index answers to
      // its codes, never as a company.
      const companyAliases = (item.instrumentClass === "equity" || item.instrumentClass === "fund")
        && !(item.symbol || item.label).startsWith("^")
        ? item.nameAliases ?? []
        : [];
      const companyMatchRank = Math.min(Math.max(
        scoreCompanyNameMatch(intent, companyNameKey),
        ...companyAliases.map((alias) => scoreCompanyNameMatch(intent, normalizeCompanyName(alias))),
      ), otherForm(item.detail.split("|")[0]) ? 2 : 3);
      return {
        item,
        index,
        onVenue,
        exactVenueMatch,
        companyMatchRank,
        companyRank: companyMatchRank,
        companyNameKey,
        issuerGroupKey: companyMatchRank > 0 && item.instrumentClass === "equity"
          ? getIssuerGroupKey(item.detail)
          : null,
        explicitIntentScore,
        categoryFund: categoryKeyword && item.searchKeywords?.some((keyword) => normalizeSearchText(keyword) === categoryKeyword) ? 1 : 0,
        themeFund: themeWord != null && isThemeFund(item, themeWord) ? 1 : 0,
        themeCompany: themeWord != null && isThemeCompany(item, themeWord) ? 1 : 0,
        normalizedSymbol: normalizeSearchText(item.symbol || item.label),
        symbolMatchRank: scoreSymbolMatchRank(intent, item),
        nameOnly: companyMatchRank > 0 && labelScore + aliasScore <= 0
          && !(isQualifiedTickerQuery(query) && matchesQualifiedTicker(item, query, true)),
        textScore,
        score: textScore + priorityScore + (textScore > 0 && saved ? SAVED_MATCH_BONUS : 0),
      };
    });

  // A large company's name that is only a foreign line's ticker ("Visa" in Vienna, "Pfizer" for Pfizer Ltd. on
  // NSE, "BofA" for a Canadian receipt) asks for the company, which the server marks with the name as typed: its
  // US line leads, and those tickers rank by their names. A US line's ticker (SAP, GOLD) keeps every exact lead.
  if (namesUsCompany(ranked, query)) {
    for (const entry of ranked) {
      if (entry.symbolMatchRank !== 3 && entry.symbolMatchRank !== 4) continue;
      entry.symbolMatchRank = 0;
      entry.nameOnly = entry.companyMatchRank > 0;
    }
  }

  // A company named exactly as the word is what was asked for ("tesla"), whatever else a theme tags.
  const namedCompany = ranked.some((entry) => entry.companyMatchRank === 3 && entry.item.instrumentClass === "equity");
  // The first few funds in the server's order lead; the others list as funds always have.
  const leadingFunds = new Set<string>();
  for (const entry of ranked.filter(({ themeFund }) => themeFund).sort(byProviderRank)) {
    const symbol = normalizeTickerSymbol(entry.item.symbol || entry.item.label);
    if (!namedCompany && leadingFunds.size < LEADING_THEME_FUNDS) leadingFunds.add(symbol);
    if (!leadingFunds.has(symbol)) entry.themeFund = 0;
  }
  // The companies the server sent with the theme (Albemarle, SQM and PLS for "lithium") follow those funds, in its
  // order, ahead of the smaller companies whose names carry the word, so the leaders are on the first screen.
  const leadingCompanies = new Set<string>();
  for (const entry of ranked.filter(({ themeCompany }) => themeCompany).sort(byProviderRank)) {
    const key = getTickerSearchListingKey(entry.item);
    if (!namedCompany && leadingCompanies.size < LEADING_THEME_COMPANIES) leadingCompanies.add(key);
    if (!leadingCompanies.has(key)) entry.themeCompany = 0;
  }

  // A saved symbol replaces its own source listing, not every exchange using it.
  const matchedLocalListings = new Set(
    ranked
      .filter(({ item, textScore }) => textScore > 0 && item.kind === "ticker")
      .map(({ item }) => getTickerSearchListingKey(item)),
  );

  // BTC/GBP reads as a currency pair's spelling, and is the crypto venue's BTC-GBP.
  const coinListing = typedCoinPairListing(query)?.symbol;
  const filtered = ranked.filter(({ item, textScore }) => {
    if (textScore <= 0) return false;
    if (isExplicitMarketSymbol(query) && !isExplicitMarketSymbol(item.symbol || item.label)
      && parsePublicTickerKey(item.symbol || item.label).symbol !== coinListing) return false;
    if (item.kind !== "search") return true;
    return !matchedLocalListings.has(getTickerSearchListingKey(item));
  });

  promoteMuchMorePopularCompanies(filtered);

  type RankedEntry = (typeof ranked)[number];
  // One exact symbol can name several companies (NET is Cloudflare in New York and Netcall in London).
  const exactIssuerRank = new Map<string, number>();
  const exactIssuerKey = (entry: RankedEntry) => getIssuerGroupKey(entry.item.detail) || `item:${entry.index}`;
  // A lettered symbol is first its US listing, as the app resolves a bare symbol (`quote AAL` is American
  // Airlines): the companies under it that trade on a US exchange, then those with a line the service marks as
  // their home, the listed companies it knows abroad (ISP is Intesa). A word written as a name (`Aeon`) may be the
  // company of that name, so no US line goes ahead for it. A code of digits is one market's code (Hong Kong,
  // Tokyo, Taipei), and the mark says nothing between markets there: BYD's home is Shenzhen, not its Hong Kong
  // 1211, so the server's order of markets stands.
  const exactIssuerUs = new Set<string>();
  const exactIssuerHome = new Set<string>();
  const lettered = /\p{L}/u.test(query);
  const usFirst = readsAsUsTicker(query);
  for (const entry of filtered) {
    if (entry.symbolMatchRank !== 4) continue;
    if (usFirst && isUsLine(entry.item)) exactIssuerUs.add(exactIssuerKey(entry));
    if (lettered && entry.item.homeListing === true) exactIssuerHome.add(exactIssuerKey(entry));
    if (entry.item.providerRank == null) continue;
    const key = exactIssuerKey(entry);
    exactIssuerRank.set(key, Math.min(entry.item.providerRank, exactIssuerRank.get(key) ?? Number.POSITIVE_INFINITY));
  }
  const compareFallbackEntries = (a: RankedEntry, b: RankedEntry): number => {
    if (b.symbolMatchRank !== a.symbolMatchRank) return b.symbolMatchRank - a.symbolMatchRank;
    if (a.symbolMatchRank === 4) {
      const aSaved = isSavedSearchItem(a.item);
      const bSaved = isSavedSearchItem(b.item);
      if (aSaved !== bSaved) return aSaved ? -1 : 1;
      const aIssuerRank = exactIssuerRank.get(exactIssuerKey(a)) ?? Number.POSITIVE_INFINITY;
      const bIssuerRank = exactIssuerRank.get(exactIssuerKey(b)) ?? Number.POSITIVE_INFINITY;
      if (aIssuerRank !== bIssuerRank) return aIssuerRank - bIssuerRank;
    }
    // Rows the server sent for the name as typed (GOOGL and GOOG for "Google"; Microsoft, Micron and
    // Microchip for "micro", largest first) keep its order, rather than the shorter name or symbol first.
    if (a.symbolMatchRank === 2 && !isSavedSearchItem(a.item) && !isSavedSearchItem(b.item)) {
      const aProviderRank = a.item.providerRank ?? Number.POSITIVE_INFINITY;
      const bProviderRank = b.item.providerRank ?? Number.POSITIVE_INFINITY;
      if (aProviderRank !== bProviderRank) return aProviderRank - bProviderRank;
    }
    if (b.score !== a.score) return b.score - a.score;
    const aSaved = isSavedSearchItem(a.item);
    const bSaved = isSavedSearchItem(b.item);
    if (aSaved !== bSaved) return aSaved ? -1 : 1;
    if (a.item.label.length !== b.item.label.length) return a.item.label.length - b.item.label.length;
    return a.index - b.index;
  };

  const hasExplicitHint = intent.exchangeHints.length > 0 || intent.assetPreference != null;
  const bucketGroups = new Map<string, Map<string, RankedEntry[]>>();
  for (const entry of filtered) {
    const exactSymbolRank = entry.symbolMatchRank >= 2 ? entry.symbolMatchRank : 0;
    const bucketKey = [
      explicitVenue ? (entry.onVenue ? 1 : 0) : 1,
      exactSymbolRank,
      hasExplicitHint ? entry.explicitIntentScore : 0,
      entry.companyRank,
    ].join(":");
    const groupKey = entry.issuerGroupKey
      ? `issuer:${entry.issuerGroupKey}`
      : `item:${entry.index}`;
    const groups = bucketGroups.get(bucketKey) ?? new Map<string, RankedEntry[]>();
    const group = groups.get(groupKey) ?? [];
    group.push(entry);
    groups.set(groupKey, group);
    bucketGroups.set(bucketKey, groups);
  }

  const groupOrderByIndex = new Map<number, number>();
  for (const groups of bucketGroups.values()) {
    const orderedGroups = [...groups.values()]
      .map((entries) => ({
        entries,
        representative: entries.reduce((best, entry) =>
          compareFallbackEntries(entry, best) < 0 ? entry : best
        ),
        nameOnly: entries.every((entry) => entry.nameOnly && entry.symbolMatchRank === 0),
        saved: entries.some((entry) => isSavedSearchItem(entry.item)),
        providerRank: Math.min(...entries.map((entry) => entry.item.providerRank ?? Number.POSITIVE_INFINITY)),
      }))
      .sort((a, b) => {
        // Companies matched by name alone differ in text score only by name
        // and type length. The provider's popularity order is the better
        // signal there; a symbol match keeps its text relevance.
        if (a.nameOnly !== b.nameOnly) return a.nameOnly ? 1 : -1;
        if (a.nameOnly) {
          if (a.saved !== b.saved) return a.saved ? -1 : 1;
          if (a.providerRank !== b.providerRank) return a.providerRank - b.providerRank;
        }
        return compareFallbackEntries(a.representative, b.representative);
      });
    orderedGroups.forEach(({ entries }, order) => {
      entries.forEach((entry) => groupOrderByIndex.set(entry.index, order));
    });
  }

  filtered.sort((a, b) => {
    // An explicit venue partitions matches first: on-venue listings always lead,
    // and listings on other venues appear only below them as alternatives.
    if (explicitVenue && a.onVenue !== b.onVenue) return a.onVenue ? -1 : 1;
    // Precedence is exact symbol, the funds of a kind named in full, explicit query hints, a sector word's funds
    // and then the companies sent with it, each in the server's order, whole-word company relevance, issuer relevance, provider order within that issuer, partial
    // symbol, saved relevance, then stable source order.
    const aExactSymbolRank = a.symbolMatchRank >= 2 ? a.symbolMatchRank : 0;
    const bExactSymbolRank = b.symbolMatchRank >= 2 ? b.symbolMatchRank : 0;
    if (bExactSymbolRank !== aExactSymbolRank) return bExactSymbolRank - aExactSymbolRank;
    if (aExactSymbolRank === BENCHMARK_FUTURE_RANK) {
      const aProviderRank = a.item.providerRank ?? Number.POSITIVE_INFINITY;
      const bProviderRank = b.item.providerRank ?? Number.POSITIVE_INFINITY;
      if (aProviderRank !== bProviderRank) return aProviderRank - bProviderRank;
    }
    // The funds of a kind named in full lead in the server's order, ahead of any venue or asset hint.
    if (b.categoryFund !== a.categoryFund) return b.categoryFund - a.categoryFund;
    if (a.categoryFund) {
      const aProviderRank = a.item.providerRank ?? Number.POSITIVE_INFINITY;
      const bProviderRank = b.item.providerRank ?? Number.POSITIVE_INFINITY;
      if (aProviderRank !== bProviderRank) return aProviderRank - bProviderRank;
    }
    if (hasExplicitHint && b.explicitIntentScore !== a.explicitIntentScore) {
      return b.explicitIntentScore - a.explicitIntentScore;
    }
    if (b.themeFund !== a.themeFund) return b.themeFund - a.themeFund;
    if (b.themeCompany !== a.themeCompany) return b.themeCompany - a.themeCompany;
    if (a.themeFund || a.themeCompany) {
      const aProviderRank = a.item.providerRank ?? Number.POSITIVE_INFINITY;
      const bProviderRank = b.item.providerRank ?? Number.POSITIVE_INFINITY;
      if (aProviderRank !== bProviderRank) return aProviderRank - bProviderRank;
      return compareFallbackEntries(a, b);
    }
    // A symbol typed whole asks for a listing under it, not a name. The companies listed under it go saved
    // first, then the ones trading on a US exchange (`exactIssuerUs`), then the ones the service marks a home
    // line of (`exactIssuerHome`), then in the server's order (`exactIssuerRank`). A company whose name only is
    // or starts with the letters gets no head start (AXP Energy for AXP, CAT Strategic Metals for CAT), and a
    // line with no name or venue of its own (a Toronto `JNJ` named JNJ, an old line of ISP) follows the
    // companies.
    if (aExactSymbolRank === 4) {
      const aSaved = isSavedSearchItem(a.item);
      const bSaved = isSavedSearchItem(b.item);
      if (aSaved !== bSaved) return aSaved ? -1 : 1;
      const aPlaceholder = isPlaceholderLine(a.item);
      const bPlaceholder = isPlaceholderLine(b.item);
      if (aPlaceholder !== bPlaceholder) return aPlaceholder ? 1 : -1;
      const aUs = exactIssuerUs.has(exactIssuerKey(a));
      const bUs = exactIssuerUs.has(exactIssuerKey(b));
      if (aUs !== bUs) return aUs ? -1 : 1;
      const aHome = exactIssuerHome.has(exactIssuerKey(a));
      const bHome = exactIssuerHome.has(exactIssuerKey(b));
      if (aHome !== bHome) return aHome ? -1 : 1;
      const aIssuerRank = exactIssuerRank.get(exactIssuerKey(a)) ?? Number.POSITIVE_INFINITY;
      const bIssuerRank = exactIssuerRank.get(exactIssuerKey(b)) ?? Number.POSITIVE_INFINITY;
      if (aIssuerRank !== bIssuerRank) return aIssuerRank - bIssuerRank;
      // Of one company's lines, its US line leads (RACE is Ferrari on NYSE, before Milan).
      if (aUs && exactIssuerKey(a) === exactIssuerKey(b)) {
        const aLine = isUsLine(a.item);
        const bLine = isUsLine(b.item);
        if (aLine !== bLine) return aLine ? -1 : 1;
      }
      if (explicitVenue?.exactVenue && a.exactVenueMatch !== b.exactVenueMatch) {
        return a.exactVenueMatch ? -1 : 1;
      }
    }
    if (b.companyRank !== a.companyRank) {
      return b.companyRank - a.companyRank;
    }
    if (explicitVenue?.exactVenue && a.exactVenueMatch !== b.exactVenueMatch) {
      return a.exactVenueMatch ? -1 : 1;
    }
    const aGroupOrder = groupOrderByIndex.get(a.index) ?? a.index;
    const bGroupOrder = groupOrderByIndex.get(b.index) ?? b.index;
    if (aGroupOrder !== bGroupOrder) return aGroupOrder - bGroupOrder;
    if (
      a.issuerGroupKey
      && a.issuerGroupKey === b.issuerGroupKey
    ) {
      // Letters mixed with digits (4NVDA, NVDC34, 0R1I) mark a leveraged
      // product, a depositary receipt or a secondary venue's code filed under
      // the issuer's name, never its primary listing. All-digit symbols (Tokyo,
      // Shanghai, Hong Kong), SGX primary codes (D05, 5E2) and B3 primary codes
      // (PETR3, PETR4) are primary listings and must not be penalized.
      const aSynthetic = isMixedCode(a.item);
      const bSynthetic = isMixedCode(b.item);
      if (aSynthetic !== bSynthetic) return aSynthetic ? 1 : -1;
      // A company searched by name leads with its home listing when the
      // provider types the other line as a receipt. An exact ticker search
      // (ASML) keeps provider order, and untyped ADRs (Gloom's TM) cannot be
      // told apart from a second home listing, so they stay in provider order.
      if (a.nameOnly && b.nameOnly) {
        const aReceipt = isDepositaryReceiptType(a.item.instrumentType);
        const bReceipt = isDepositaryReceiptType(b.item.instrumentType);
        if (aReceipt !== bReceipt) return aReceipt ? 1 : -1;
      }
      const aProviderRank = a.item.providerRank ?? Number.POSITIVE_INFINITY;
      const bProviderRank = b.item.providerRank ?? Number.POSITIVE_INFINITY;
      if (aProviderRank !== bProviderRank) return aProviderRank - bProviderRank;
    }
    return compareFallbackEntries(a, b);
  });

  const deduped: T[] = [];
  const seen = new Set<string>();
  for (const entry of filtered) {
    const key = getTickerSearchDedupKey(entry.item);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(entry.item);
  }
  // Of one listing saved under two keys, the row whose key was typed leads.
  const typedKey = normalizeTickerSymbol(query);
  const typedIndex = deduped.findIndex((item) => item.kind === "ticker" && normalizeTickerSymbol(item.label) === typedKey);
  const typedListing = typedIndex > 0 ? getTickerSearchListingKey(deduped[typedIndex]!) : null;
  const twinIndex = typedListing ? deduped.findIndex((item) => getTickerSearchListingKey(item) === typedListing) : -1;
  if (twinIndex >= 0 && twinIndex < typedIndex) deduped.splice(twinIndex, 0, ...deduped.splice(typedIndex, 1));
  // "BTC CUR" means BTC-USD, which the word ranking puts behind wrapped coins
  // whose names contain "BTC".
  const marketSymbol = assetClass ? assetClassMarketSymbol(assetClass) : null;
  const marketIndex = marketSymbol
    ? deduped.findIndex((item) => parsePublicTickerKey(item.symbol || item.label).symbol === marketSymbol)
    : -1;
  if (marketIndex > 0) deduped.unshift(...deduped.splice(marketIndex, 1));
  // A futures board code's future ranks with its code, not with the derivatives
  // the word ranking puts last: first where no security uses the code (TTF),
  // right after the security that keeps it otherwise (NovaGold, then NG=F).
  const boardFuture = assetClass ? null : futuresContractByCode(query);
  const futureIndex = boardFuture
    ? deduped.findIndex((item) => normalizeTickerSymbol(item.symbol || item.label) === boardFuture.symbol)
    : -1;
  if (boardFuture && futureIndex >= 0) {
    deduped.splice(boardFuture.bareCode ? 0 : Math.min(1, futureIndex), 0, ...deduped.splice(futureIndex, 1));
  }
  return explicitVenue ? deduped : withHeadlineIndexFirst(deduped, rawQuery);
}

/**
 * An index named as typed leads the indices whose names only add to it:
 * "BIST 100" is the BIST 100 (XU100.IS) before the BIST 100-30 and BIST 100
 * (EURO), whatever order search sent them in. Any other list keeps its order.
 */
function withHeadlineIndexFirst<T extends Pick<TickerSearchRankableItem, "detail"> & Partial<TickerSearchRankableItem>>(items: T[], query: string): T[] {
  const name = normalizeSearchText(query);
  const isIndex = (item: T) => /^\s*index\s*$/i.test(item.instrumentType ?? "");
  const indexName = (item: T) => normalizeSearchText(item.detail.split("|")[0] ?? "");
  const headline = items.findIndex((item) => isIndex(item) && indexName(item) === name);
  if (!name || headline < 0) return items;
  const first = items.findIndex((item, index) => index < headline && isIndex(item) && indexName(item).startsWith(`${name} `));
  if (first < 0) return items;
  const ordered = [...items];
  ordered.splice(first, 0, ...ordered.splice(headline, 1));
  return ordered;
}

// Folding accents keeps "Nestlé" matchable as "nestle" instead of "NESTL".
function foldSearchText(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").trim().toUpperCase();
}

// Letters of every script are kept: a name typed in kana or kanji (任天堂) is no empty query that matches every row.
export function normalizeSearchText(text: string): string {
  return foldSearchText(text).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function compactSearchText(text: string): string {
  return foldSearchText(text).replace(/[^\p{L}\p{N}]+/gu, "");
}

export function normalizeTickerSymbol(symbol: string): string {
  return symbol.trim().toUpperCase();
}

export function buildSymbolAliases(symbol: string): string[] {
  const normalizedSymbol = normalizeTickerSymbol(symbol);
  if (!normalizedSymbol) return [];
  if (isExplicitMarketSymbol(normalizedSymbol)) {
    const pair = currencyPairCode(normalizedSymbol);
    return pair
      ? [...new Set([normalizedSymbol, `${pair}=X`, `${pair.slice(0, 3)}/${pair.slice(3)}`])]
      : [normalizedSymbol];
  }

  const searchText = normalizeSearchText(normalizedSymbol);
  const aliases = new Set<string>([
    normalizedSymbol,
    searchText,
    compactSearchText(normalizedSymbol),
  ]);

  if (searchText.includes(" ")) {
    aliases.add(searchText.replace(/ /g, "."));
    aliases.add(searchText.replace(/ /g, "-"));
  }

  return [...aliases].filter(Boolean);
}

export function classifyInstrumentKind(rawType?: string): TickerSearchInstrumentClass {
  const normalizedType = normalizeSearchText(rawType || "");
  if (!normalizedType) return "other";
  if (FUND_TYPES.has(normalizedType)) return "fund";
  if (DERIVATIVE_TYPES.has(normalizedType)) return "derivative";
  if (EQUITY_TYPES.has(normalizedType)) return "equity";
  if (normalizedType.includes("ETF") || normalizedType.includes("FUND")) return "fund";
  if (normalizedType.includes("OPT") || normalizedType.includes("FUT") || normalizedType.includes("WARRANT")) return "derivative";
  if (normalizedType.includes("EQUITY") || normalizedType.includes("STOCK") || normalizedType.includes("STK")) return "equity";
  return "other";
}

function analyzeSearchQuery(query: string, rawQuery = query): SearchQueryIntent {
  const normalizedQuery = normalizeSearchText(query);
  const compactQuery = compactSearchText(query);
  const tokens = normalizedQuery.split(" ").filter(Boolean);
  const exchangeHints = rawQuery === query
    ? Array.from(new Set(tokens.filter((token) => token in EXCHANGE_HINT_ALIASES)))
    : [];

  const assetHints = Array.from(new Set(
    tokens
      .map((token) => ASSET_HINT_MAP[token])
      .filter((token): token is TickerSearchInstrumentClass => token != null),
  ));
  const assetPreference = assetHints.length === 1 ? assetHints[0]! : null;

  const companyTokens = rawQuery === query
    ? tokens.filter((token) => !(token in EXCHANGE_HINT_ALIASES) && !(token in ASSET_HINT_MAP))
    : tokens.filter((token) => !(token in ASSET_HINT_MAP));
  const companyQuery = companyTokens.join(" ");

  return {
    rawQuery,
    normalizedQuery,
    compactQuery,
    companyQuery,
    companyQueryKey: normalizeCompanyName(companyQuery),
    exchangeHints,
    assetPreference,
  };
}

function getItemSearchAliases(item: Pick<TickerSearchRankableItem, "label"> & Partial<TickerSearchRankableItem>): string[] {
  const aliases = item.searchAliases && item.searchAliases.length > 0
    ? item.searchAliases
    : buildSymbolAliases(item.symbol || item.label);
  return aliases.length > 0 ? aliases : [item.label];
}

/**
 * Whether a row's name has the words of a query in a run, a class code at its
 * end included: "Blackstone Secured Lending Fund" is BXSL's name, a company's
 * stock, whatever FUND reads as after a name.
 */
function namesWholeQuery(name: string, query: string): boolean {
  const typed = normalizeSearchText(query);
  return typed.includes(" ") && ` ${normalizeSearchText(name)} `.includes(` ${typed} `);
}

/** A row that answers only to a theme it was sent with (`searchKeywords`), below any name match. */
const KEYWORD_MATCH_SCORE = 500;
/** Every query word found somewhere in the row, in any order. */
const ALL_WORDS_SCORE = 2_200;

/**
 * ALL_WORDS_SCORE when every word of the query (exchange and asset words
 * aside) starts a word of some field: "miners copper" finds "Copper Miners
 * ETF", "lithium" finds a row sent with the lithium theme. Zero otherwise.
 */
function scoreAllWords(intent: SearchQueryIntent, fields: readonly string[]): number {
  const terms = intent.companyQuery.split(" ").filter(Boolean);
  if (terms.length === 0) return 0;
  const words = fields.flatMap((field) => normalizeSearchText(field).split(" ").filter(Boolean));
  return terms.every((term) => words.some((word) => word.startsWith(term))) ? ALL_WORDS_SCORE : 0;
}

/**
 * Whether a row is in an answer for a theme it was sent with, not for its
 * name: the name lacks some of the query's words (Albemarle for "lithium",
 * Southern Copper for "copper miners").
 */
export function answersOnlyByKeyword(
  item: Pick<TickerSearchRankableItem, "label" | "detail"> & Partial<TickerSearchRankableItem>,
  query: string,
): boolean {
  if (!item.searchKeywords?.length) return false;
  const terms = analyzeSearchQuery(query).companyQuery.split(" ").filter(Boolean);
  const words = [item.label, item.detail].flatMap((field) => normalizeSearchText(field).split(" ").filter(Boolean));
  return terms.length > 0 && !terms.every((term) => words.some((word) => word.startsWith(term)));
}

/**
 * The query when it is one word the server sent rows with as a theme ("defense": a row `searchKeywords` carries
 * it), so it names a sector rather than a company. Null for any other query, and for one that says what it
 * wants (an exchange or "ETF" beside the word).
 */
export function themeQueryWord(
  items: ReadonlyArray<ThemeAnswerRow>,
  query: string,
): string | null {
  const intent = analyzeSearchQuery(query);
  const word = intent.normalizedQuery;
  if (!word || word.includes(" ") || intent.exchangeHints.length > 0 || intent.assetPreference != null) return null;
  const tagged = (item: ThemeAnswerRow) => item.searchKeywords?.some((keyword) => normalizeSearchText(keyword) === word) ?? false;
  if (!items.some(tagged)) return null;
  return namesOneCompany(items.filter((item) => !tagged(item))) ? null : word;
}

/** A row of an answer as `themeQueryWord` reads it: a search row (`name`) or a ranked row (`detail`, its name first). */
type ThemeAnswerRow = Pick<TickerSearchRankableItem, "searchKeywords" | "homeListing"> & { name?: string; detail?: string };

/**
 * Whether most of the rows the service sent for a word by name are one
 * company's lines, its home line among them: the word is that company's
 * name, whatever rows it also tags ("Hermes" is Hermès International,
 * though the service sends Federated Hermes's funds and holdings with the
 * word). A sector word's rows are many companies' ("steel", "gaming").
 */
function namesOneCompany(rows: readonly ThemeAnswerRow[]): boolean {
  const name = (row: ThemeAnswerRow) => row.name ?? row.detail?.split(" | ")[0] ?? "";
  return rows.some((home) => home.homeListing === true
    && rows.filter((row) => sameCompany(name(row), name(home))).length * 2 > rows.length);
}

/** How many sector funds lead a sector word's list: the rest of the list is the companies named for it. */
const LEADING_THEME_FUNDS = 5;
/** How many companies sent with a sector word follow its funds, before the companies named for it. */
const LEADING_THEME_COMPANIES = 5;

/** A company the server sent with the theme: a sector's leader whose name need not say it (Albemarle for "lithium"). */
function isThemeCompany(item: Partial<TickerSearchRankableItem>, word: string): boolean {
  return item.instrumentClass === "equity" && !!item.searchKeywords?.some((keyword) => normalizeSearchText(keyword) === word);
}

/**
 * A fund that tracks the theme (sent with it, or named for it) on a US exchange, where the large sector funds
 * list; the same fund's lines in Mexico City or Buenos Aires and the Korean and Chinese funds follow the names.
 */
function isThemeFund(
  item: Pick<TickerSearchRankableItem, "detail"> & Partial<TickerSearchRankableItem>,
  word: string,
): boolean {
  if (item.instrumentClass !== "fund") return false;
  const venue = item.exchangeLabel === "SMART" ? item.primaryExchangeLabel : item.exchangeLabel || item.primaryExchangeLabel;
  if (!isUsListingExchange(canonicalExchange(venue))) return false;
  if (item.searchKeywords?.some((keyword) => normalizeSearchText(keyword) === word)) return true;
  return normalizeSearchText(item.detail.split("|")[0] || "").split(" ").some((part) => part.startsWith(word));
}

function maxScoreForQueries(
  queries: string[],
  value: string,
  weights: { exact: number; prefix: number; substring: number; fuzzy: number },
): number {
  let best = 0;
  for (const query of queries) {
    best = Math.max(best, scoreSearchField(query, value, weights));
  }
  return best;
}

function scoreSearchAlias(intent: SearchQueryIntent, alias: string): number {
  if (!alias) return 0;
  const normalizedAlias = normalizeSearchText(alias);
  const compactAlias = compactSearchText(alias);

  let score = scoreSearchField(intent.normalizedQuery, normalizedAlias, {
    exact: 8_000,
    prefix: 5_000,
    substring: 3_400,
    fuzzy: 1_200,
  });

  if (intent.companyQuery && intent.companyQuery !== intent.normalizedQuery) {
    score = Math.max(score, scoreSearchField(intent.companyQuery, normalizedAlias, {
      exact: 6_000,
      prefix: 4_000,
      substring: 2_600,
      fuzzy: 800,
    }));
  }

  if (intent.compactQuery && compactAlias) {
    if (compactAlias === intent.compactQuery) {
      score = Math.max(score, 40_000 - compactAlias.length);
    } else if (compactAlias.startsWith(intent.compactQuery)) {
      score = Math.max(score, 6_000 - compactAlias.length);
    }
  }

  return score;
}

/**
 * Whether the query is, letter for letter, one of the codes the server sent an
 * index with: IBOV and "IBOV Index" for ^BVSP. A code is how that index is
 * typed (the symbol itself carries a caret nobody types), so the index answers
 * to it as to an exact symbol. Only an index does: a stock or a fund named by a
 * code keeps the rank its own symbol gives it.
 */
export function answersToIndexCode(
  item: Pick<TickerSearchRankableItem, "searchAliases" | "instrumentType">,
  query: string,
): boolean {
  const code = (text: string) => text.trim().replace(/\s+/g, " ").toUpperCase();
  const typed = code(query);
  return !!typed && normalizeSearchText(item.instrumentType ?? "") === "INDEX"
    && !!item.searchAliases?.some((alias) => code(alias) === typed);
}

/** Words a search adds to a commodity's name without asking for anything else: "gold futures" is "gold". */
const FUTURES_QUERY_FILLER = new Set(["FUTURE", "FUTURES", "FUT", "CONTRACT", "CONTRACTS"]);

function futuresNameKey(text: string): string {
  return normalizeSearchText(text).split(" ").filter((word) => word && !FUTURES_QUERY_FILLER.has(word)).join(" ");
}

/**
 * Whether the query is, word for word, a name the server sent a future with:
 * "brent", "oil" and "natgas" are how the market asks for a benchmark
 * (BZ=F, CL=F, NG=F), and "s&p 500 futures", "nasdaq futures", "10 year note
 * futures" or "vix futures" for an index, rate or volatility future (ES=F,
 * NQ=F, ZN=F, VX1), which the server lists first and names in
 * `searchAliases`. Only a continuous future answers, or the front generic of
 * a root with no continuous symbol (VX1) sent as a future: a stock or a fund
 * sent with the same word as an alias keeps the rank its own symbol gives it,
 * and "gold etf" or "gold mining" name something else than the future.
 */
export function answersToFutureName(
  item: Pick<TickerSearchRankableItem, "label"> & Partial<Pick<TickerSearchRankableItem, "symbol" | "searchAliases" | "instrumentType">>,
  query: string,
): boolean {
  const symbol = normalizeTickerSymbol(item.symbol || item.label);
  const typed = futuresNameKey(query);
  const isFront = /^[A-Z0-9]{1,6}=F$/.test(symbol) || (/^[A-Z]{2,5}1$/.test(symbol) && item.instrumentType?.toUpperCase() === "FUTURE");
  return typed !== "" && isFront && !!item.searchAliases?.some((alias) => (
    normalizeSearchText(alias) !== normalizeSearchText(symbol) && futuresNameKey(alias) === typed
  ));
}

export function answersToFutureCode(item: Pick<TickerSearchRankableItem, "label"> & Partial<Pick<TickerSearchRankableItem, "symbol">>, query: string): boolean {
  const future = futuresContractByCode(query);
  return !!future && parsePublicTickerKey(item.symbol || item.label).symbol === future.symbol;
}

function scoreSymbolMatchRank(
  intent: SearchQueryIntent,
  item: Pick<TickerSearchRankableItem, "label"> & Partial<TickerSearchRankableItem>,
): number {
  if (normalizeTickerSymbol(item.symbol || item.label) === normalizeTickerSymbol(intent.rawQuery)) return 4;
  if (isQualifiedTickerQuery(intent.rawQuery)) return matchesQualifiedTicker(item, intent.rawQuery, true) ? 4 : 0;
  if (parsePublicTickerKey(item.symbol || item.label).symbol === normalizeTickerSymbol(intent.rawQuery)) return 4;
  // Below a real symbol of that name (SPX Technologies), above every partial match (IBOV11).
  if (answersToIndexCode(item, intent.rawQuery)) return 2;
  // The benchmark future of a commodity named as such leads even the symbol of that name (GOLD is
  // a company before it is a metal, and still follows right behind the future).
  if (answersToFutureName(item, intent.rawQuery)) return BENCHMARK_FUTURE_RANK;
  if (answersToFutureCode(item, intent.rawQuery)) return 2;
  if (isCryptoInstrumentType(item.instrumentType)) return 0;
  if (isExplicitMarketSymbol(item.symbol || item.label)) return 0;
  if (!intent.normalizedQuery && !intent.compactQuery) return 0;
  const displaySymbol = normalizeSearchText(item.symbol || item.label);
  const compactDisplaySymbol = compactSearchText(item.symbol || item.label);

  if (
    displaySymbol === intent.normalizedQuery
    || (intent.compactQuery && compactDisplaySymbol === intent.compactQuery)
  ) {
    return 3;
  }

  const aliases = getItemSearchAliases(item);
  if (aliases.some((alias) => {
    const normalizedAlias = normalizeSearchText(alias);
    const compactAlias = compactSearchText(alias);
    return normalizedAlias === intent.normalizedQuery
      || (intent.compactQuery && compactAlias === intent.compactQuery);
  })) {
    return 2;
  }

  if (
    displaySymbol.startsWith(intent.normalizedQuery)
    || (intent.compactQuery && compactDisplaySymbol.startsWith(intent.compactQuery))
  ) {
    return 1;
  }

  return 0;
}

function scoreAssetPreference(intent: SearchQueryIntent, instrumentClass?: TickerSearchInstrumentClass): number {
  const itemClass = instrumentClass || "other";
  if (!intent.assetPreference) {
    if (itemClass === "equity") return 400;
    if (itemClass === "fund") return -250;
    if (itemClass === "derivative") return -500;
    return 0;
  }

  if (itemClass === intent.assetPreference) return 2_400;
  if (itemClass === "other") return -300;
  return -1_200;
}

function scoreExchangePreference(
  intent: SearchQueryIntent,
  item: Pick<TickerSearchRankableItem, "right"> & Partial<TickerSearchRankableItem>,
): number {
  if (intent.exchangeHints.length === 0) return 0;

  const exchangeTexts = [
    item.exchangeLabel,
    item.primaryExchangeLabel,
    item.right,
  ]
    .map((value) => normalizeSearchText(value || ""))
    .filter(Boolean);

  if (exchangeTexts.length === 0) return -400;

  const matchesHint = intent.exchangeHints.some((hint) =>
    (EXCHANGE_HINT_ALIASES[hint] ?? [hint]).some((alias) => {
      const normalizedAlias = normalizeSearchText(alias);
      return exchangeTexts.some((exchangeText) => exchangeText.includes(normalizedAlias));
    })
  );

  return matchesHint ? 2_000 : -800;
}

/** The venue a row lists on: a broker's SMART routing names none, its primary exchange does. */
function listingVenue(item: Partial<TickerSearchRankableItem>): string {
  return canonicalExchange(item.exchangeLabel === "SMART" ? item.primaryExchangeLabel : item.exchangeLabel || item.primaryExchangeLabel);
}

/**
 * Whether the server answered a company's name with the company's US line,
 * marked with the name as typed (`searchAliases`), while the rows whose ticker
 * is the query all list abroad and none is saved. A ticker typed with its
 * venue (VISA:VIE), or a US line that is the ticker, names that ticker instead.
 */
function namesUsCompany(
  entries: ReadonlyArray<{ item: Partial<TickerSearchRankableItem>; symbolMatchRank: number }>,
  query: string,
): boolean {
  if (isQualifiedTickerQuery(query) || !/\p{L}/u.test(query)) return false;
  const exact = entries.filter((entry) => entry.symbolMatchRank === 3 || entry.symbolMatchRank === 4);
  if (exact.length === 0 || exact.some(({ item }) => isUsListingExchange(listingVenue(item)) || item.saved || item.kind === "ticker")) return false;
  const typed = compactSearchText(query);
  return entries.some(({ item, symbolMatchRank }) => symbolMatchRank === 2 && item.kind === "search"
    && item.instrumentClass === "equity" && isUsListingExchange(listingVenue(item))
    && !!item.searchAliases?.some((alias) => compactSearchText(alias) === typed));
}

/**
 * A search line that names no company or venue of its own: its name is its
 * symbol or empty (an old line search keeps for a ticker, a Toronto `HD`
 * named HD), or it lists on no exchange.
 */
export function isPlaceholderLine(item: Pick<TickerSearchRankableItem, "label" | "detail" | "kind"> & Partial<TickerSearchRankableItem>): boolean {
  if (item.kind !== "search") return false;
  const name = compactSearchText(item.detail.split("|")[0] || "");
  return !name || name === compactSearchText(item.symbol || item.label) || !(item.exchangeLabel || item.primaryExchangeLabel);
}

/**
 * A lettered symbol typed as a ticker (`AAL`, `aal`), which is its US listing when it has one, rather than a word
 * written as a company's name (`Aeon`) or a code of digits.
 */
export function readsAsUsTicker(query: string): boolean {
  const typed = query.trim();
  return /\p{L}/u.test(typed) && !/^\p{Lu}\p{Ll}/u.test(typed);
}

/** A search line of a company's own on a US exchange that still trades: not a placeholder, OTC or Toronto line. */
function isUsLine(item: Pick<TickerSearchRankableItem, "label" | "detail" | "kind"> & Partial<TickerSearchRankableItem>): boolean {
  return item.kind === "search" && !item.delisted && isUsListingExchange(listingVenue(item)) && !isPlaceholderLine(item);
}

function isDepositaryReceiptType(type?: string): boolean {
  const normalized = normalizeSearchText(type || "");
  return normalized.includes("DEPOSITARY") || ["ADR", "ADS", "GDR", "CDR", "BDR"].includes(normalized);
}

/**
 * A name typed exactly ("Taiwan Semiconductor") normally beats names that only
 * start with it, which keeps Apple Inc. above Apple Hospitality. When the
 * provider scores popularity, a company searched at least
 * POPULARITY_LEAD_RATIO times as often as every exactly named one that it
 * scored leads instead. Without scores the order is unchanged.
 */
function promoteMuchMorePopularCompanies(entries: Array<{
  item: Partial<TickerSearchRankableItem>;
  index: number;
  companyMatchRank: number;
  companyRank: number;
  issuerGroupKey: string | null;
}>): void {
  const issuerKey = (entry: (typeof entries)[number]) => entry.issuerGroupKey ?? `item:${entry.index}`;
  const popularity = new Map<string, number>();
  for (const entry of entries) {
    const score = entry.item.popularity;
    if (typeof score !== "number" || !Number.isFinite(score)) continue;
    popularity.set(issuerKey(entry), Math.max(score, popularity.get(issuerKey(entry)) ?? score));
  }
  if (popularity.size === 0) return;
  let exactPopularity = 0;
  for (const entry of entries) {
    if (entry.companyMatchRank === 3) exactPopularity = Math.max(exactPopularity, popularity.get(issuerKey(entry)) ?? 0);
  }
  if (exactPopularity <= 0) return;
  for (const entry of entries) {
    const score = popularity.get(issuerKey(entry));
    if (entry.companyMatchRank === 2 && score != null && score >= exactPopularity * POPULARITY_LEAD_RATIO) {
      entry.companyRank = 4;
    }
  }
}

function byProviderRank(a: { item: Partial<TickerSearchRankableItem>; index: number }, b: typeof a): number {
  return (a.item.providerRank ?? Number.POSITIVE_INFINITY) - (b.item.providerRank ?? Number.POSITIVE_INFINITY) || a.index - b.index;
}

/** B3's primary equity/ETF codes: four letters plus class digits (PETR3, PETR4, BOVA11). */
const B3_PRIMARY_CODE = /^[A-Z]{4}\d{1,2}$/i;

function isMixedCode(item: Pick<TickerSearchRankableItem, "label"> & Partial<TickerSearchRankableItem>): boolean {
  const exchange = canonicalExchange(item.exchangeLabel || item.right || item.primaryExchangeLabel);
  if (exchange === "SGX") return false;
  const raw = parsePublicTickerKey(item.symbol || item.label).symbol;
  const symbol = raw.split(".")[0] ?? raw;
  if (exchange === "B3" && B3_PRIMARY_CODE.test(symbol)) return false;
  return /\d/.test(symbol) && /[A-Za-z]/.test(symbol);
}

function scoreListingPriority(item: Pick<TickerSearchRankableItem, "label"> & Partial<TickerSearchRankableItem>): number {
  const instrumentClass = item.instrumentClass || "other";
  if (instrumentClass !== "equity") return 0;
  let score = 180;
  if (item.label.includes(".")) score -= 140;
  if (item.label.length <= 5) score += 120;
  return score;
}

function getCompanyNameKey(detail: string): string {
  return normalizeCompanyName(detail.split("|")[0] || "");
}

export function getIssuerGroupKey(detail: string): string {
  // Listing descriptions do not create a different issuer. Strip only these
  // recognized tails for grouping, preserving full names and query relevance.
  const issuer = normalizeSearchText(detail.split("|")[0] || "")
    .replace(/\s+(?:(?:NY|NEW YORK) REGISTERED SHARES|DEPOSITARY RECEIPTS?)$/, "");
  return normalizeCompanyName(issuer);
}

function normalizeCompanyName(name: string): string {
  const tokens = normalizeSearchText(name).split(" ").filter(Boolean);
  // "The TJX Companies, Inc." is TJX's name as much as Hanover's "TJX COMPANIES INC. R" is.
  if (tokens.length > 1 && tokens[0] === "THE") tokens.shift();
  while (tokens.length > 1) {
    if (COMPANY_NAME_SUFFIXES.has(tokens.at(-1)!)) {
      tokens.pop();
      continue;
    }

    const punctuatedSuffix = [...COMPANY_NAME_SUFFIXES].find((suffix) =>
      suffix.length > 1
      && tokens.length > suffix.length
      && tokens.slice(-suffix.length).every((token, index) =>
        token.length === 1 && token === suffix[index]
      )
    );
    if (!punctuatedSuffix) break;
    tokens.splice(-punctuatedSuffix.length);
  }
  return tokens.join(" ");
}

function scoreCompanyNameMatch(intent: SearchQueryIntent, companyName: string): number {
  const query = intent.companyQueryKey;
  if (!query || !companyName) return 0;
  if (companyName === query) return 3;
  if (companyName.startsWith(`${query} `)) return 2;
  if (companyName.includes(` ${query} `) || companyName.endsWith(` ${query}`)) return 1;
  return 0;
}

function isSavedSearchItem(item: Pick<TickerSearchRankableItem, "kind" | "category"> & Partial<TickerSearchRankableItem>): boolean {
  return item.saved === true || item.kind === "ticker" || item.category === "Saved" || item.category === "Open";
}

function scoreSearchField(query: string, value: string, weights: { exact: number; prefix: number; substring: number; fuzzy: number }): number {
  if (!query || !value) return 0;
  if (value === query) return weights.exact - value.length;
  if (value.startsWith(query)) return weights.prefix - value.length;

  const substringIndex = value.indexOf(query);
  if (substringIndex >= 0) {
    return weights.substring - substringIndex * 25 - value.length;
  }

  let qi = 0;
  let score = 0;
  for (let i = 0; i < value.length && qi < query.length; i++) {
    if (value[i] !== query[qi]) continue;
    score += i === 0 || value[i - 1] === " " ? 10 : 2;
    qi += 1;
  }
  return qi === query.length ? weights.fuzzy + score : 0;
}

function getTickerSearchDedupKey(item: Pick<TickerSearchRankableItem, "id" | "kind" | "label" | "detail" | "right"> & Partial<TickerSearchRankableItem>): string {
  if (item.kind !== "ticker" && item.kind !== "search") return item.id;
  const listing = getTickerSearchListingKey(item);
  // One listing saved under two keys (600519:SSE, 600519:XSHG) is two rows, each with holdings of its own.
  return item.kind === "ticker" ? `${listing}|${normalizeTickerSymbol(item.label)}` : listing;
}
