import type { AppResourceStorePort } from "../../core/app-service-ports";
import type { CachedResourceRecord } from "../../data/resource-store";
import type { AnalystResearchData, CompanyProfile, CorporateActionsData, FinancialStatement, Fundamentals, Quote, TickerFinancials } from "../../types/financials";
import { hasLikelyQuoteUnitMismatch } from "../../utils/currency-units";
import { coalesceFinancialPeriodAliases, mergeFinancialStatementRows } from "../../utils/financial-statements";
import { normalizePriceHistory, normalizeTickerFinancialsPriceHistory } from "../../utils/price-history";
import { redactUnavailableFundamentals, RETRACTABLE_VALUATION_FIELDS, RETRACTED_FUNDAMENTALS_FIELDS, withReceiptCapGuarded } from "../../utils/fundamentals";
import { hasValidQuoteObservationTime, isExtendedHoursExchange, isQuoteStaleForCurrentSession } from "../../market-data/quotes/freshness";
import { mergeQuoteMetadata, quoteMetadataFromQuote, quoteMetadataMatchesTarget } from "../../market-data/quotes/metadata";
import { canonicalExchange, parsePublicTickerKey } from "../../utils/exchanges";
import {
  activeUsMarketSession,
  delayedFeedLagMs,
  isMiddayBreakPrint,
  isPublishedEquityHoliday,
  isRegularSessionTime,
  isUsExtendedHoursSessionPrint,
  isUsPriorSessionPremarketQuote,
  isUsRegularCloseQuoteInPostSession,
  latestRegularSessionOpen,
} from "../../market-data/market/freshness";
import {
  mergeQuoteContributionMaps,
  isQuoteContributionStaleForCurrentSession,
  resolveCanonicalQuote,
  resolveTickerFinancialsQuoteState,
  seedQuoteContributions,
} from "../../market-data/quotes/resolution";

export interface CachedFinancialsSelection {
  brokerRecord: CachedResourceRecord<TickerFinancials> | null;
  providerRecords?: CachedResourceRecord<TickerFinancials>[];
  providerValue: TickerFinancials | null;
  value: TickerFinancials | null;
  stale: boolean;
}

export interface CachedFinancialsReadOptions {
  includeStaleQuotes?: boolean;
  includeSymbolProviderFallback?: boolean;
}

export interface CachedQuoteSelection {
  quote: Quote | null;
  stale: boolean;
}

function researchInstrumentType(financials: Pick<TickerFinancials, "quote" | "quoteMetadata">): string | undefined {
  return (financials.quote?.instrumentType || financials.quoteMetadata?.instrumentType)?.toLowerCase().replace(/[\s_-]/g, "");
}

function isFundFinancials(financials: Pick<TickerFinancials, "quote" | "quoteMetadata">): boolean {
  return ["etf", "exchangetradedfund", "mutualfund", "fund"].includes(researchInstrumentType(financials) ?? "");
}

/**
 * What a fund's profile keeps: its description, and where a quoted one is
 * from with the fund's own page beside it. A provider's website for a fund is
 * its manager's, not the fund's.
 */
function fundProfile(profile: CompanyProfile): CompanyProfile {
  const source = profile.descriptionSource;
  return {
    description: profile.description,
    ...(source ? { descriptionSource: source, ...(profile.website ? { website: profile.website } : {}) } : {}),
  };
}

function excludeNonCompanyFinancials(financials: TickerFinancials): TickerFinancials {
  const type = researchInstrumentType(financials);
  if (!type || !["etf", "exchangetradedfund", "mutualfund", "fund", "index", "currency", "forex", "fx", "future", "futures", "cryptocurrency", "crypto", "digitalcurrency"].includes(type)) return financials;
  // An empty company response for a confirmed fund or other non-equity must
  // not inherit stale issuer accounts from a former symbol collision.
  const fund = isFundFinancials(financials);
  const statistics = financials.fundamentals;
  return {
    ...financials,
    financialCurrency: undefined,
    fundamentals: fund && statistics?.dividendYield != null ? {
      dividendYield: statistics.dividendYield,
      dividendYieldBasis: statistics.dividendYieldBasis,
      dividendYieldSource: statistics.dividendYieldSource,
      dividendRate: statistics.dividendRate,
      exDividendDate: statistics.exDividendDate,
      source: statistics.source,
      fetchedAt: statistics.fetchedAt,
      stale: statistics.stale,
    } : undefined,
    profile: fund && financials.profile?.description ? fundProfile(financials.profile) : undefined,
    nextEarnings: undefined,
    annualStatements: [],
    quarterlyStatements: [],
    periodFilings: undefined,
    taiwanExchangeStatements: undefined,
  };
}

export function sanitizeCachedFinancials(
  financials: TickerFinancials,
  options: { includeStaleQuotes?: boolean; allowIncompleteSession?: boolean } = {},
): TickerFinancials {
  financials = excludeNonCompanyFinancials(withReceiptCapGuarded({
    ...financials,
    fundamentals: redactUnavailableFundamentals(financials.fundamentals),
    annualStatements: coalesceFinancialPeriodAliases(financials.annualStatements),
    quarterlyStatements: coalesceFinancialPeriodAliases(financials.quarterlyStatements),
  }));
  const stale = financials.quote && (options.allowIncompleteSession
    ? isQuoteContributionStaleForCurrentSession(financials.quote)
    : isQuoteStaleForCurrentSession(financials.quote));
  if (options.includeStaleQuotes || !stale) return financials;
  return {
    ...financials,
    quoteMetadata: mergeQuoteMetadata(quoteMetadataFromQuote(financials.quote!), financials.quoteMetadata),
    quote: undefined,
    quoteContributions: undefined,
  };
}

export function quoteWithFreshnessExchange(quote: Quote, exchange?: string): Quote {
  if (!exchange || quote.priceObservation != null || quote.listingExchangeName || quote.exchangeName) return quote;
  return {
    ...quote,
    listingExchangeName: exchange,
    exchangeName: exchange,
  };
}

function finitePositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

const ACTIVE_PROVIDER_QUOTE_MAX_AGE_MS = 10 * 60_000;
// A delayed quote is built from the last completed one-minute bar fifteen
// minutes back, so a fresh one is already sixteen minutes old; leave room for
// the server cache on top of that before calling the provider stuck.
const ACTIVE_DELAYED_PROVIDER_QUOTE_MAX_AGE_MS = 30 * 60_000;

/**
 * PRE and POST are live sessions only where the exchange trades outside
 * regular hours. Some sources report POST for Tokyo or Sydney for hours after the
 * close, and that closing quote is exactly what a world board should show.
 */
function isQuoteInActiveSession(quote: Quote, now: number): boolean {
  const exchange = quote.listingExchangeName || quote.exchangeName;
  if (isExtendedHoursExchange(quote)) return activeUsMarketSession(now, exchange) != null;
  return quote.marketState === "REGULAR" && !isPublishedEquityHoliday(exchange, now);
}

// An opening auction can print before the continuous open (Hong Kong's at 09:20).
const OPENING_AUCTION_MS = 15 * 60_000;

/**
 * Whether Gloom Cloud vouches that a quote is current, however long ago its
 * last trade was. The service judges more than that trade's age: it knows
 * when it asked for the quote and how often the listing trades, so a thinly
 * traded listing's hour-old trade can be the current price while its venue
 * trades. Its verdict stands in for the age bound when:
 * - the service answered on this request, or a cache entry still inside its
 *   TTL holds that answer (`recentAnswer`); a copy past the TTL is not vouched for;
 * - the answer says `stale: false`. One without the flag vouches for nothing,
 *   and one flagged stale never gets this far;
 * - it reports a US extended-hours session and the trade is no older than
 *   the regular session that session extends: after the close, today's
 *   regular session or its after-hours; before the open, the previous
 *   regular session or anything since. Whether the quote carries the
 *   session's price is the freshness rule's call, made before this one. The
 *   service bounds an extended-hours print's age itself, real-time or
 *   delayed: past half an hour it asks the source again and keeps the print
 *   only when the source shows nothing has traded since. GS after hours on
 *   16 Nov 2026 went more than ten minutes between trades, and its real-time
 *   quote was dropped as stuck, so the put screen had no price for it; or
 * - the quote is delayed, it reports the regular session, the venue's
 *   session is in progress as the delayed feed shows it, and the trade
 *   belongs to that session; a currency pair's session is the service's to
 *   judge. The service bounds a delayed quote's feed age in the regular
 *   session but not a real-time one's, so there real-time quotes keep the
 *   age bound.
 * The answer says nothing about how often a listing trades, so a liquid
 * listing the service wrongly vouches for is accepted too. The service's own
 * bound for liquid listings, about twenty minutes, is tighter than this one.
 */
function isVouchedCurrentByService(quote: Quote, exchange: string | undefined, now: number): boolean {
  if (quote.providerId !== "gloomberb-cloud" || quote.stale !== false) return false;
  if (quote.dataSource !== "live" && quote.dataSource !== "delayed") return false;
  if (quote.marketState === "PRE" || quote.marketState === "POST") {
    return isUsExtendedHoursSessionPrint(quote.lastUpdated, exchange, quote.marketState, now);
  }
  if (quote.dataSource !== "delayed" || quote.marketState !== "REGULAR") return false;
  // A currency pair trades around the clock through the week, and the service
  // measures its silence against how often that pair prints: a pegged or
  // exotic pair such as SAR=X goes hours without a print while its feed is fine.
  if (canonicalExchange(exchange) === "CCY") return true;
  const feedTime = now - delayedFeedLagMs(exchange, quote.symbol);
  if (isRegularSessionTime(exchange, feedTime) !== true) return false;
  const open = latestRegularSessionOpen(exchange, feedTime);
  return open != null && quote.lastUpdated >= open - OPENING_AUCTION_MS;
}

function isActiveProviderQuoteTooOld(quote: Quote, now = Date.now(), recentAnswer = false): boolean {
  // The shared freshness predicate already validates and dates a daily NAV.
  if (quote.priceObservation === "nav") return false;
  if (!isQuoteInActiveSession(quote, now)) return false;
  // A prior-session close before any pre-market trade has no in-session print
  // to age; the session-date rules bound it instead.
  const exchange = quote.listingExchangeName || quote.exchangeName;
  if (isUsPriorSessionPremarketQuote(quote.lastUpdated, exchange, quote.marketState, now)) {
    return false;
  }
  // Likewise today's regular close before any after-hours trade.
  if (quote.postMarketPrice == null && isUsRegularCloseQuoteInPostSession(quote.lastUpdated, exchange, quote.marketState, now)) {
    return false;
  }
  if (!Number.isFinite(quote.lastUpdated)) return false;
  const delayed = quote.dataSource === "delayed";
  const maxAge = delayed ? ACTIVE_DELAYED_PROVIDER_QUOTE_MAX_AGE_MS : ACTIVE_PROVIDER_QUOTE_MAX_AGE_MS;
  if (now - quote.lastUpdated <= maxAge) return false;
  // While the venue pauses at midday, the morning's last print is the current price.
  if (isMiddayBreakPrint(quote.lastUpdated, exchange, now, delayed ? delayedFeedLagMs(exchange, quote.symbol) : 0)) return false;
  return !(recentAnswer && isVouchedCurrentByService(quote, exchange, now));
}

export function providerQuoteMatchesTarget(quote: Quote | null | undefined, symbol?: string, exchange?: string): quote is Quote {
  if (!quote) return false;
  // Malformed source identity must reject this row, not throw out an entire
  // batch or prevent a cached record from falling through to a valid source.
  if (typeof quote.symbol !== "string" || !quote.symbol.trim()) return false;
  if ([quote.listingExchangeName, quote.exchangeName, quote.instrumentType]
    .some((value) => value != null && typeof value !== "string")) return false;
  if (symbol) {
    // Older quote providers omit listing metadata. They must still return the
    // requested symbol; an explicit OTC tier also needs matching evidence.
    if (!quoteMetadataMatchesTarget(quoteMetadataFromQuote(quote), symbol, exchange, { allowUnnamedListing: true })) return false;
  }
  return true;
}

/**
 * `recentAnswer`: the source answered with this quote on this request, or a
 * cache entry still inside its TTL holds it. Only then can the source's own
 * verdict on a delayed quote stand in for the age bound.
 */
export function isProviderQuoteUsableForCurrentSession(
  quote: Quote | null | undefined,
  exchange?: string,
  symbol?: string,
  options: { recentAnswer?: boolean } = {},
): quote is Quote {
  if (!providerQuoteMatchesTarget(quote, symbol, exchange)) return false;
  const normalized = quoteWithFreshnessExchange(quote, exchange);
  if (isQuoteStaleForCurrentSession(normalized)) return false;
  if (isActiveProviderQuoteTooOld(normalized, Date.now(), options.recentAnswer === true)) return false;
  return hasQuotedPrice(normalized);
}

function hasQuotedPrice(quote: Quote): boolean {
  // Futures may trade or settle at zero or negative prices. Require explicit
  // source type metadata; an alias alone cannot establish the price domain.
  const futures = ["FUT", "FUTURE", "FUTURES"].includes(quote.instrumentType?.trim().toUpperCase() ?? "");
  return [
    quote.price,
    quote.preMarketPrice,
    quote.postMarketPrice,
    quote.bid,
    quote.ask,
    quote.mark,
  ].some((value) => futures
    ? typeof value === "number" && Number.isFinite(value)
    : finitePositiveNumber(value));
}

/**
 * A source's answer for the target that is priced and dated but not current
 * for its session, flagged stale: the last price there is, for when no source
 * has a current one. It keeps its own observation time, which dates it
 * wherever it is shown, and the flag keeps it out of anything that needs a
 * current price. Null for an answer that names another listing, carries no
 * price or no valid time.
 */
export function lastKnownProviderQuote(quote: Quote | null | undefined, exchange?: string, symbol?: string): Quote | null {
  if (!providerQuoteMatchesTarget(quote, symbol, exchange)) return null;
  const normalized = quoteWithFreshnessExchange(quote, exchange);
  if (!hasValidQuoteObservationTime(normalized) || !hasQuotedPrice(normalized)) return null;
  return { ...quote, stale: true };
}

export function providerFinancialsMatchTarget(value: TickerFinancials, symbol: string, exchange?: string): boolean {
  const listing = parsePublicTickerKey(symbol);
  const venue = canonicalExchange(listing.exchange || exchange || value.quote?.listingExchangeName);
  if (listing.symbol === "VYLR" && (!venue || venue === "NYSE") && !value.statementScope && hasStatementRows(value)) return false;
  if (value.quote && !providerQuoteMatchesTarget(value.quote, symbol, exchange)) return false;
  if (Object.values(value.quoteContributions ?? {}).some((quote) => !providerQuoteMatchesTarget(quote, symbol, exchange))) return false;
  const metadata = value.quoteMetadata;
  if (!metadata) return true;
  if (typeof metadata.symbol !== "string" || !metadata.symbol.trim()
    || [metadata.listingExchangeName, metadata.instrumentType].some((field) => field != null && typeof field !== "string")) return false;
  return quoteMetadataMatchesTarget(metadata, symbol, exchange, { allowUnnamedListing: true });
}

export function dropUnusableProviderQuote(
  value: TickerFinancials,
  exchange?: string,
  options: { recentAnswer?: boolean } = {},
): TickerFinancials {
  if (!value.quote || isProviderQuoteUsableForCurrentSession(value.quote, exchange, undefined, options)) {
    return value;
  }

  return {
    ...value,
    quoteMetadata: mergeQuoteMetadata(quoteMetadataFromQuote(value.quote), value.quoteMetadata),
    quote: undefined,
    quoteContributions: undefined,
  };
}

function sanitizeCachedQuote(
  quote: Quote,
  exchange: string | undefined,
  options: { includeStaleQuotes?: boolean; allowIncompleteSession?: boolean } = {},
): Quote | null {
  const normalized = quoteWithFreshnessExchange(quote, exchange);
  const stale = options.allowIncompleteSession
    ? isQuoteContributionStaleForCurrentSession(normalized)
    : isQuoteStaleForCurrentSession(normalized);
  return options.includeStaleQuotes || !stale
    ? normalized
    : null;
}

export function hasMeaningfulProfile(data: TickerFinancials | null | undefined): boolean {
  return !!data && !!(
    data.profile?.description
    || data.profile?.sector
    || data.profile?.industry
  );
}

/** A statement response can be complete while its company profile is missing. */
export function needsFinancialProfile(data: TickerFinancials | null | undefined): boolean {
  return hasStatementRows(data) && !hasMeaningfulProfile(data);
}

/** Retry a missing profile after a short pause, scoped to the listing and providers. */
export function hasRecentFinancialProfileAttempt(resources: AppResourceStorePort | undefined, entityKey: string, variantKey: string, sourceKeys: string[]): boolean {
  const attempt = resources?.get<{ sourceKeys: string[] }>({ namespace: "market", kind: "financial-profile-attempt", entityKey, variantKey, sourceKey: "router" });
  return !!attempt && !attempt.stale && Array.isArray(attempt.value.sourceKeys)
    && attempt.value.sourceKeys.length === sourceKeys.length
    && attempt.value.sourceKeys.every((key, index) => key === sourceKeys[index]);
}

function sameFinancialListing(source: TickerFinancials, target: TickerFinancials, request?: { symbol: string; exchange?: string }): boolean {
  const identity = (value: TickerFinancials) => [
    value.quote ? quoteMetadataFromQuote(value.quote) : undefined, value.quoteMetadata,
  ].find(metadata => metadata && typeof metadata.symbol === "string" && (metadata.listingExchangeName || parsePublicTickerKey(metadata.symbol).exchange));
  const actual = identity(source), requested = identity(target);
  if (!actual || !requested) return false;
  const symbol = request?.symbol ?? requested.symbol;
  const listing = parsePublicTickerKey(symbol).exchange || request?.exchange || requested.listingExchangeName || parsePublicTickerKey(requested.symbol).exchange;
  const actualListing = actual.listingExchangeName || parsePublicTickerKey(actual.symbol).exchange;
  return typeof listing === "string" && typeof actualListing === "string" && !!listing.trim() && !!actualListing.trim()
    && providerFinancialsMatchTarget(source, symbol, listing) && providerFinancialsMatchTarget(target, symbol, listing)
    && quoteMetadataMatchesTarget(requested, symbol, listing) && quoteMetadataMatchesTarget(actual, symbol, listing);
}

/** Company classification may only cross sources for the same explicit listing. */
export function profileForSameListing(source: TickerFinancials, target: TickerFinancials, request?: { symbol: string; exchange?: string }): TickerFinancials["profile"] {
  return hasMeaningfulProfile(source) && sameFinancialListing(source, target, request) ? source.profile : undefined;
}

export function hasStatementRows(data: TickerFinancials | null | undefined): boolean {
  return !!data && (
    data.annualStatements.length > 0 ||
    data.quarterlyStatements.length > 0
  );
}

const DETAILED_STATEMENT_KEYS: Array<keyof FinancialStatement> = [
  "accountsReceivable",
  "inventory",
  "stockBasedCompensation",
  "purchaseOfPPE",
  "cashFlowFromContinuingOperatingActivities",
  "interestPaidSupplementalData",
  "accountsPayable",
  "currentDeferredRevenue",
  "additionalPaidInCapital",
  "totalNonCurrentAssets",
  "totalNonCurrentLiabilities",
];

export function hasDetailedStatementRows(data: TickerFinancials | null | undefined): boolean {
  if (!data) return false;
  const rows = [...data.annualStatements, ...data.quarterlyStatements];
  return rows.some((row) => DETAILED_STATEMENT_KEYS.some((key) => typeof row[key] === "number"));
}

export function hasDeepStatementHistory(data: TickerFinancials | null | undefined): boolean {
  if (!data) return false;
  return data.annualStatements.length >= 5 || data.quarterlyStatements.length >= 8;
}

export function hasShallowStatementHistory(data: TickerFinancials | null | undefined): boolean {
  return hasStatementRows(data) && !hasDeepStatementHistory(data);
}

export function mergeMissingStatementArrays(primary: TickerFinancials, fallback: TickerFinancials): TickerFinancials {
  const scoped = scopedResearch(primary, fallback);
  const pending = hasStatementRows(primary) ? primary.filedStatementsPending : fallback.filedStatementsPending;
  const { filedStatementsPending: _primaryPending, ...primaryRest } = primary;
  return excludeNonCompanyFinancials({
    ...primaryRest,
    ...pending ? { filedStatementsPending: true as const } : {},
    profile: mergeDefinedObject(primary.profile, profileForSameListing(fallback, primary)),
    statementHistory: fallback.statementHistory?.status === "available" ? fallback.statementHistory : primary.statementHistory ?? fallback.statementHistory,
    periodFilings: primary.periodFilings ?? (fallback.periodFilings && sameFinancialListing(fallback, primary) ? fallback.periodFilings : undefined),
    taiwanExchangeStatements: primary.taiwanExchangeStatements ?? fallback.taiwanExchangeStatements,
    financialCurrency: primary.financialCurrency ?? (hasStatementRows(primary) ? undefined : fallback.financialCurrency),
    ...scoped,
  });
}

export function hasAnalystResearchValue(data: AnalystResearchData): boolean {
  return !!data.priceTarget
    || data.recommendations.length > 0
    || data.ratings.length > 0
    || data.earningsEstimates.length > 0
    || data.revenueEstimates.length > 0;
}

function hasAnalystRatingPriceTargets(data: AnalystResearchData): boolean {
  return data.ratings.some((rating) => (
    rating.currentPriceTarget != null || rating.priorPriceTarget != null
  ));
}

export function isAnalystResearchMissingRatingTargets(data: AnalystResearchData): boolean {
  return data.ratings.length > 0 && !hasAnalystRatingPriceTargets(data);
}

export function hasCorporateActionsValue(data: CorporateActionsData): boolean {
  return data.dividends.length > 0
    || data.splits.length > 0
    || data.earnings.length > 0;
}

function mergeDefinedObject<T extends object>(preferred: T | null | undefined, fallback: T | null | undefined): T | undefined {
  const mergedEntries: Array<[string, unknown]> = [];

  for (const source of [fallback, preferred]) {
    if (!source) continue;
    for (const [key, value] of Object.entries(source)) {
      if (value !== undefined) {
        mergedEntries.push([key, value]);
      }
    }
  }

  if (mergedEntries.length === 0) return undefined;
  return Object.fromEntries(mergedEntries) as T;
}

/** Forward P/E, its consensus EPS and the year it is for: one observation, never pieced together from two. */
const FORWARD_FIELDS = ["forwardPE", "forwardEps", "forwardEpsCurrency", "forwardEpsPeriodEnd", "forwardEpsObservedAt"] as const;

/** A block that read next year's consensus says what it found, even none: its forward fields stand whole. */
function readsConsensus(fundamentals: Fundamentals | undefined): boolean {
  return fundamentals?.forwardEpsPeriodEnd !== undefined;
}

function setOrDelete<K extends "dividendRate" | (typeof FORWARD_FIELDS)[number]>(target: Fundamentals, key: K, value: Fundamentals[K]): void {
  if (value === undefined) delete target[key];
  else target[key] = value;
}

function mergeFundamentals(primary: Fundamentals | undefined, fallback: Fundamentals | undefined): Fundamentals | undefined {
  primary = redactUnavailableFundamentals(primary);
  fallback = redactUnavailableFundamentals(fallback);
  if (primary?.financialCurrency && fallback?.financialCurrency && primary.financialCurrency !== fallback.financialCurrency) {
    // Revenue and cash flows must come from the same reporting currency.
    return primary;
  }
  const merged = mergeDefinedObject(primary, fallback);
  if (merged) {
    const cashFlow = primary?.freeCashFlow != null ? primary : fallback;
    if (cashFlow?.freeCashFlow != null) {
      merged.freeCashFlowCurrency = cashFlow.freeCashFlowCurrency === undefined ? cashFlow.financialCurrency ?? null : cashFlow.freeCashFlowCurrency;
    } else delete merged.freeCashFlowCurrency;
    const unavailable = new Set(fallback?.unavailableFields ?? []);
    for (const field of RETRACTED_FUNDAMENTALS_FIELDS) {
      if (primary?.unavailableFields?.includes(field)) unavailable.add(field);
      else if (typeof primary?.[field] === "number" && Number.isFinite(primary[field])) unavailable.delete(field);
    }
    if (unavailable.size) merged.unavailableFields = [...unavailable];
    else delete merged.unavailableFields;
    // A retracted cap is none, whatever an older observation held; its reason goes with the retraction that stands.
    if (unavailable.has("marketCap")) {
      delete merged.marketCap;
      merged.marketCapUnavailable = primary?.unavailableFields?.includes("marketCap")
        ? primary.marketCapUnavailable : fallback?.marketCapUnavailable;
      if (!merged.marketCapUnavailable) delete merged.marketCapUnavailable;
    } else {
      delete merged.marketCapUnavailable;
    }
  }
  const dividend = primary?.dividendYield != null ? primary : fallback;
  if (merged && dividend) {
    // A yield's source, basis and per-share rate must come from the same
    // observation as its value, never from an unrelated fallback that supplied
    // other metrics.
    merged.dividendYieldBasis = dividend.dividendYieldBasis;
    merged.dividendYieldSource = dividend.dividendYieldSource;
    setOrDelete(merged, "dividendRate", dividend.dividendRate);
  }
  const forward = primary?.forwardPE != null || readsConsensus(primary) ? primary : fallback;
  // Forward EPS reprices the forward multiple, so it pairs with that multiple's
  // observation; a withdrawn one never comes back from an older fallback, and
  // a consensus that is a loss or none never takes an older multiple.
  if (merged && forward) {
    if (readsConsensus(forward)) for (const key of FORWARD_FIELDS) setOrDelete(merged, key, forward[key]);
    else setOrDelete(merged, "forwardEps", forward.forwardEps);
  }
  if (merged && primary && !primary.financialCurrency && [
    primary.revenue, primary.netIncome, primary.operatingCashFlow, primary.freeCashFlow, primary.eps,
  ].some((value) => value != null)) {
    // A fallback cannot retrospectively denominate an older cached snapshot.
    delete merged.financialCurrency;
  }
  if (merged) {
    // A conversion, or an EPS currency apart from the amounts', describes the currency it came with, never one
    // merged from elsewhere.
    const denominated = primary?.financialCurrency ? primary : merged.financialCurrency ? fallback : undefined;
    if (denominated?.ttmConversion) merged.ttmConversion = denominated.ttmConversion;
    else delete merged.ttmConversion;
    if (denominated?.epsCurrency) merged.epsCurrency = denominated.epsCurrency;
    else delete merged.epsCurrency;
    // The rate a trailing P/E converted its EPS at pairs with that multiple.
    const trailing = primary?.trailingPE != null ? primary : fallback;
    if (trailing?.trailingPEConversion) merged.trailingPEConversion = trailing.trailingPEConversion;
    else delete merged.trailingPEConversion;
    // An enterprise value check describes the EV it came with, or its withdrawal.
    const valued = primary?.enterpriseValue != null || primary?.unavailableFields?.includes("enterpriseValue") ? primary : fallback;
    if (valued?.enterpriseValueCheck) merged.enterpriseValueCheck = valued.enterpriseValueCheck;
    else delete merged.enterpriseValueCheck;
  }
  return redactUnavailableFundamentals(merged);
}

function scopedResearch(primary: TickerFinancials, fallback: TickerFinancials) {
  const owned = !primary.statementScope ? (fallback.statementScope ? fallback : undefined) : !fallback.statementScope ? primary
    : primary.statementScope.basis !== fallback.statementScope.basis ? (fallback.statementScope.basis === "standalone" ? fallback : primary)
    : (fallback.statementReview?.reviewedThrough ?? "") > (primary.statementReview?.reviewedThrough ?? "") ? fallback : primary;
  return owned ? { statementScope: owned.statementScope, statementReview: owned.statementReview, financialCurrency: owned.financialCurrency,
    annualStatements: owned.annualStatements, quarterlyStatements: owned.quarterlyStatements,
    trailingStatement: owned.trailingStatement, fundamentals: owned.fundamentals } : {
    annualStatements: mergeFinancialStatementRows(primary.annualStatements, fallback.annualStatements),
    quarterlyStatements: mergeFinancialStatementRows(primary.quarterlyStatements, fallback.quarterlyStatements),
  };
}

export function mergeFinancials(primary: TickerFinancials | null, fallback: TickerFinancials | null): TickerFinancials | null {
  if (!primary || !fallback) {
    const single = primary ?? fallback;
    const resolved = single ? resolveTickerFinancialsQuoteState(normalizeTickerFinancialsPriceHistory(single)) : null;
    return resolved ? excludeNonCompanyFinancials({ ...resolved,
      fundamentals: redactUnavailableFundamentals(resolved.fundamentals),
    }) : null;
  }

  const preferFallbackPriceData = hasLikelyQuoteUnitMismatch(primary.quote, fallback.quote);
  const dominant = preferFallbackPriceData ? fallback : primary;
  const secondary = preferFallbackPriceData ? primary : fallback;
  const quoteContributions = mergeQuoteContributionMaps(
    seedQuoteContributions(primary),
    seedQuoteContributions(fallback),
  );
  const resolvedQuote = resolveCanonicalQuote(quoteContributions).quote;
  const metadata = (value: TickerFinancials) => mergeQuoteMetadata(
    value.quote ? quoteMetadataFromQuote(value.quote) : undefined, value.quoteMetadata,
  );
  const quoteMetadata = mergeQuoteMetadata(
    resolvedQuote ? quoteMetadataFromQuote(resolvedQuote) : undefined,
    mergeQuoteMetadata(metadata(primary), metadata(fallback)),
  );
  const resolvedIdentity = { quote: resolvedQuote, quoteMetadata };
  // A fund's distribution yield or description must not be borrowed from an
  // old company response for a colliding symbol. Only classified fund sources
  // can contribute those fields when the resolved security is a fund.
  const primaryResearch = isFundFinancials(resolvedIdentity) && !isFundFinancials(primary) ? undefined : primary;
  const fallbackResearch = isFundFinancials(resolvedIdentity) && !isFundFinancials(fallback) ? undefined : fallback;

  // Whether the rows stood in for the filed ones follows the side whose rows lead: the primary's, or with none,
  // the fallback's (a saved quote enriched by a fresh read).
  const { filedStatementsPending: _primaryPending, ...primaryRest } = primary;
  const { filedStatementsPending: _fallbackPending, ...fallbackRest } = fallback;
  const pending = hasStatementRows(primary) ? primary.filedStatementsPending : fallback.filedStatementsPending;
  return excludeNonCompanyFinancials({
    ...fallbackRest,
    ...primaryRest,
    ...pending ? { filedStatementsPending: true as const } : {},
    statementHistory: primary.statementHistory ?? fallback.statementHistory,
    financialCurrency: primary.financialCurrency ?? (hasStatementRows(primary) ? undefined : fallback.financialCurrency),
    quote: resolvedQuote,
    quoteMetadata,
    quoteContributions,
    profile: mergeDefinedObject(primaryResearch?.profile, fallbackResearch?.profile),
    fundamentals: mergeFundamentals(primaryResearch?.fundamentals, fallbackResearch?.fundamentals),
    priceHistory: normalizePriceHistory(dominant.priceHistory.length > 0 ? dominant.priceHistory : secondary.priceHistory),
    ...scopedResearch(primary, fallback),
  });
}

/** Enrichment keeps existing quote/field priorities, but new valuation decisions
 * must supersede the older cache that caused this provider fetch. */
export function mergeRefreshedFinancials(cached: TickerFinancials, fresh: TickerFinancials | null): TickerFinancials {
  const merged = mergeFinancials(cached, fresh)!;
  if (merged.statementScope) return fresh?.statementScope ? { ...merged, ...scopedResearch(fresh, cached) } : merged;
  const statistics = redactUnavailableFundamentals(fresh?.fundamentals);
  if (!statistics) return merged;
  const update: Fundamentals = {
    unavailableFields: statistics.unavailableFields,
    ...statistics.marketCapUnavailable ? { marketCapUnavailable: statistics.marketCapUnavailable } : {},
  };
  const currencyConflict = cached.fundamentals?.financialCurrency && statistics.financialCurrency
    && cached.fundamentals.financialCurrency !== statistics.financialCurrency;
  for (const field of RETRACTABLE_VALUATION_FIELDS) {
    if (!currencyConflict && typeof statistics[field] === "number" && Number.isFinite(statistics[field])) update[field] = statistics[field];
  }
  if (!currencyConflict && statistics.enterpriseValueCheck) update.enterpriseValueCheck = statistics.enterpriseValueCheck;
  // Fresh statistics that read next year's consensus replace the forward figures whole, a loss or none included.
  if (readsConsensus(statistics)) for (const key of FORWARD_FIELDS) if (statistics[key] !== undefined) update[key] = statistics[key] as never;
  let fundamentals = mergeFundamentals(update, merged.fundamentals);
  // The source serving a multiple or yield without its per-share base has
  // withdrawn that base, so an older one must not keep repricing the figure.
  const withdrawForwardEps = statistics.forwardPE != null && statistics.forwardEps === undefined;
  const withdrawDividendRate = statistics.dividendYield != null && statistics.dividendRate === undefined;
  if (fundamentals && (withdrawForwardEps || withdrawDividendRate)) {
    fundamentals = { ...fundamentals };
    if (withdrawForwardEps) delete fundamentals.forwardEps;
    if (withdrawDividendRate) delete fundamentals.dividendRate;
  }
  return excludeNonCompanyFinancials({ ...merged, fundamentals });
}

export function mergeCachedFinancialRecords(
  records: CachedResourceRecord<TickerFinancials>[],
  options: { includeStaleQuotes?: boolean } = {},
): {
  value: TickerFinancials | null;
  stale: boolean;
} {
  let merged: TickerFinancials | null = null;
  let stale = false;

  for (const record of records) {
    merged = mergeFinancials(merged, sanitizeCachedFinancials(record.value, options));
    stale = stale || record.stale === true;
  }

  return { value: merged, stale };
}

export function selectCachedQuoteRecord(
  records: CachedResourceRecord<Quote>[],
  exchange: string | undefined,
  options: { includeStaleQuotes?: boolean } = {},
  brokerSourceKeys: readonly string[] = [],
): CachedQuoteSelection {
  let stale = false;

  for (const record of records) {
    stale ||= record.stale === true;
    const quote = sanitizeCachedQuote(record.value, exchange, {
      ...options, allowIncompleteSession: brokerSourceKeys.includes(record.sourceKey),
    });
    if (quote) return { quote, stale };
  }

  return { quote: null, stale };
}
