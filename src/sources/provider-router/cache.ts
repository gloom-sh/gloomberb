import { apiClient } from "../../api-client";
import { listingSuffixExchange } from "../listing-symbols";
import type { AppResourceStorePort } from "../../core/app-service-ports";
import type { CachedResourceRecord } from "../../data/resource-store";
import { isOtcQuoteVenue } from "../../market-data/quotes/metadata";
import type { TimeRange } from "../../time-series/range";
import type { BrokerContractRef } from "../../types/instrument";
import type { Quote, TickerFinancials } from "../../types/financials";
import type { CachePolicy, CachePolicyMap } from "../../types/persistence";
import { canonicalExchange, parsePublicTickerKey } from "../../utils/exchanges";
import { brokerContractIdentityKey } from "../../utils/instrument-identity";
import { providerFinancialsMatchTarget, providerQuoteMatchesTarget } from "./financials";

const MARKET_NAMESPACE = "market";
/** Quotes and price histories are read on every tick; their eviction order is refreshed at most this often. */
const HOT_READ_TOUCH_MS = 10 * 60_000;
// A record written under another version is a miss: bump these instead of
// repairing older records on read.
// 14: EBITDA is operating income plus D&A (utils/ebitda.ts), whatever an older record holds.
// 15: a row without operating income derives it for EBITDA (utils/ebitda.ts), a bank's or an insurer's excepted.
export const FINANCIALS_SCHEMA_VERSION = 15;
export const QUOTE_SCHEMA_VERSION = 3;
export const MARKET_METADATA_SCHEMA_VERSION = 2;
// Refresh persisted provider metadata through the managed backend on upgrade.
// corporateActions-v3: earnings rows resolved against the earnings history.
// corporateActions-v4: cash in the major currency unit (cashInMajorUnits).
const SCHEMA_VERSIONS: Record<string, number> = {
  financials: FINANCIALS_SCHEMA_VERSION,
  quote: QUOTE_SCHEMA_VERSION,
  holders: MARKET_METADATA_SCHEMA_VERSION,
  "analystResearch-v2": MARKET_METADATA_SCHEMA_VERSION,
  "corporateActions-v4": MARKET_METADATA_SCHEMA_VERSION,
  "options-chain": MARKET_METADATA_SCHEMA_VERSION,
  "exchange-rate": MARKET_METADATA_SCHEMA_VERSION,
};

const DEFAULT_CACHE_POLICIES = {
  brokerQuote: { staleMs: 15_000, expireMs: 15 * 60_000 },
  quote: { staleMs: 5 * 60_000, expireMs: 24 * 60 * 60_000 },
  financials: { staleMs: 60 * 60_000, expireMs: 7 * 24 * 60 * 60_000 },
  priceHistoryIntraday: { staleMs: 5 * 60_000, expireMs: 2 * 24 * 60 * 60_000 },
  priceHistoryDaily: { staleMs: 24 * 60 * 60_000, expireMs: 30 * 24 * 60 * 60_000 },
  news: { staleMs: 15 * 60_000, expireMs: 2 * 24 * 60 * 60_000 },
  holders: { staleMs: 24 * 60 * 60_000, expireMs: 7 * 24 * 60 * 60_000 },
  analystResearch: { staleMs: 24 * 60 * 60_000, expireMs: 7 * 24 * 60 * 60_000 },
  // Earnings rows carry report-day actuals and date changes; portfolios load these for every holding.
  corporateActions: { staleMs: 6 * 60 * 60_000, expireMs: 14 * 24 * 60 * 60_000 },
  secFilings: { staleMs: 15 * 60_000, expireMs: 2 * 24 * 60 * 60_000 },
  secFilingDocuments: { staleMs: 30 * 24 * 60 * 60_000, expireMs: 365 * 24 * 60 * 60_000 },
  secFilingContent: { staleMs: 30 * 24 * 60 * 60_000, expireMs: 365 * 24 * 60 * 60_000 },
  articleSummary: { staleMs: 30 * 24 * 60 * 60_000, expireMs: 90 * 24 * 60 * 60_000 },
  optionsChain: { staleMs: 5 * 60_000, expireMs: 2 * 24 * 60 * 60_000 },
  exchangeRate: { staleMs: 60 * 60_000, expireMs: 7 * 24 * 60 * 60_000 },
} satisfies Record<string, CachePolicy>;

export type ProviderRouterCachePolicyKey = keyof typeof DEFAULT_CACHE_POLICIES;

export function normalizeTicker(ticker: string): string {
  return ticker.trim().toUpperCase();
}

export function compactUrl(url: string): string {
  return url.trim();
}

export function compactDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function buildVariantKey(parts: Array<[string, string | number | undefined | null]>): string {
  return parts
    .filter(([, value]) => value !== undefined && value !== null && String(value).length > 0)
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(";");
}

export function getRouterEntityKey(ticker: string, instrument?: BrokerContractRef | null): string {
  if (instrument) return `contract:${brokerContractIdentityKey(instrument)}`;
  const target = parsePublicTickerKey(ticker);
  const suffixExchange = !target.exchange && listingSuffixExchange(target.symbol);
  // Earlier bare-suffix caches may have parsed dates using unrelated exchange
  // metadata or UTC. A qualified entity bypasses those records on upgrade.
  return suffixExchange ? `${target.symbol}:${suffixExchange}` : normalizeTicker(ticker);
}

export function getTickerVariantCandidates(exchange?: string): string[] {
  const normalizedExchange = canonicalExchange(exchange);
  return [
    buildVariantKey([["exchange", normalizedExchange]]),
    "",
  ].filter((value, index, array) => value.length > 0 || array.indexOf(value) === index);
}

export function isIntradayRange(range: TimeRange): boolean {
  return range === "1D" || range === "1W" || range === "1M" || range === "3M";
}

export function isCurrentHistoryWindow(endDate?: Date): boolean {
  if (!endDate) return true;
  const endMs = endDate.getTime();
  return Number.isFinite(endMs) && Date.now() - endMs < 60 * 60_000;
}

export function resolveCachePolicy(
  overrides: CachePolicyMap | undefined,
  key: ProviderRouterCachePolicyKey,
): CachePolicy {
  return overrides?.[key] ?? DEFAULT_CACHE_POLICIES[key];
}

export function cacheRouterResource<T>(
  resources: AppResourceStorePort | undefined,
  kind: string,
  entityKey: string,
  variantKey: string,
  sourceKey: string,
  value: T,
  cachePolicy: CachePolicy,
): void {
  const provenance = askedBySession(kind, sourceKey) ? CLOUD_SESSION_PROVENANCE : null;
  resources?.set(
    {
      namespace: MARKET_NAMESPACE,
      kind,
      entityKey,
      variantKey,
      sourceKey,
    },
    value,
    { cachePolicy, ...(SCHEMA_VERSIONS[kind] ? { schemaVersion: SCHEMA_VERSIONS[kind] } : {}), ...(provenance ? { provenance } : {}) },
  );
}

const CLOUD_SOURCE_KEY = "provider:gloomberb-cloud";
/** A cloud quote, or financials carrying one, saved from a read that carried a session. */
const CLOUD_SESSION_PROVENANCE = { session: true } as const;

/**
 * Whether this read of Gloom Cloud's quotes carries a session. The service
 * answers a session with its account's feed and anyone else with the delayed
 * one, so each saved copy says which it was (`delayedForSignedOut`).
 */
function askedBySession(kind: string, sourceKey: string): boolean {
  return sourceKey === CLOUD_SOURCE_KEY && (kind === "quote" || kind === "financials") && apiClient.hasSessionCredential();
}

/**
 * A delayed cloud quote read with no session is the feed anyone gets, not this
 * session's: stale to a process that now has one, so a Pro account reads the
 * listing again, live, rather than for minutes from the copy a signed-out read
 * left. A copy read signed in, a free account's delayed one too, is kept.
 */
function delayedForSignedOut<T>(record: CachedResourceRecord<T>, kind: string): boolean {
  if (record.stale || record.sourceKey !== CLOUD_SOURCE_KEY || (kind !== "quote" && kind !== "financials")) return false;
  const quote = kind === "quote" ? record.value as Quote : (record.value as TickerFinancials).quote;
  if (quote?.dataSource !== "delayed") return false;
  const provenance = record.provenance as { session?: unknown } | null;
  return provenance?.session !== true && apiClient.hasSessionCredential();
}

export function sortCachedRecords<T>(
  records: CachedResourceRecord<T>[],
  variantKeys: string[],
  sourceKeys: string[],
): CachedResourceRecord<T>[] {
  const sourceRank = new Map(sourceKeys.map((sourceKey, index) => [sourceKey, index]));
  const variantRank = new Map(variantKeys.map((variantKey, index) => [variantKey, index]));
  return [...records].sort((a, b) => {
    if (a.expired !== b.expired) return a.expired ? 1 : -1;
    if (a.stale !== b.stale) return a.stale ? 1 : -1;
    const sourceDelta = (sourceRank.get(a.sourceKey) ?? Number.MAX_SAFE_INTEGER) - (sourceRank.get(b.sourceKey) ?? Number.MAX_SAFE_INTEGER);
    if (sourceDelta !== 0) return sourceDelta;
    const variantDelta = (variantRank.get(a.variantKey ?? "") ?? Number.MAX_SAFE_INTEGER) - (variantRank.get(b.variantKey ?? "") ?? Number.MAX_SAFE_INTEGER);
    if (variantDelta !== 0) return variantDelta;
    return b.fetchedAt - a.fetchedAt;
  });
}

/** The listing a market cache variant key names, if any. */
function variantExchange(variantKey: string | undefined): string | undefined {
  return variantKey?.match(/(?:^|;)exchange=([^;]+)/)?.[1];
}

function cachedProviderFinancialsMatchTarget(value: TickerFinancials, symbol: string, exchange?: string): boolean {
  // Older cache metadata can contain only currency/type. Use the cache key
  // solely to validate its remaining declarations; never write an inferred
  // symbol into the returned metadata or bypass quote/contribution checks.
  const metadata = value.quoteMetadata;
  const checked = metadata && metadata.symbol === undefined
    ? { ...value, quoteMetadata: { ...metadata, symbol: parsePublicTickerKey(symbol).symbol } }
    : value;
  return providerFinancialsMatchTarget(checked, symbol, exchange);
}

export function listCachedResources<T>(
  resources: AppResourceStorePort | undefined,
  kind: string,
  entityKey: string,
  variantKeys: string[],
  sourceKeys: string[],
  allowExpired: boolean,
): CachedResourceRecord<T>[] {
  if (!resources) return [];
  const records = resources.list<T>({
    namespace: MARKET_NAMESPACE,
    kind,
    entityKey,
  }, {
    variantKeys,
    sourceKeys,
    allowExpired,
    ...(SCHEMA_VERSIONS[kind] ? { schemaVersion: SCHEMA_VERSIONS[kind] } : {}),
    ...(kind === "quote" || kind === "price-history" || kind === "price-history-recheck" ? { touchIntervalMs: HOT_READ_TOUCH_MS } : {}),
  }).filter((record) => {
    if (!record.sourceKey.startsWith("provider:") || entityKey.startsWith("contract:")
      || (kind !== "financials" && kind !== "quote")) return true;
    const requestedExchange = parsePublicTickerKey(entityKey).exchange
      || canonicalExchange(variantExchange(variantKeys.find((key) => variantExchange(key) !== undefined)));
    // Check every declared identity before stale-quote sanitation or merging
    // can hide a conflicting symbol, metadata record or contribution.
    if (kind === "financials"
      ? !cachedProviderFinancialsMatchTarget(record.value as TickerFinancials, entityKey, requestedExchange)
      : !providerQuoteMatchesTarget(record.value as Quote, entityKey, requestedExchange)) return false;
    const quote = kind === "quote" ? record.value as Quote : (record.value as TickerFinancials).quote;
    const metadata = kind === "financials" ? (record.value as TickerFinancials).quoteMetadata : undefined;
    const declaredExchange = canonicalExchange(quote?.listingExchangeName || quote?.exchangeName
      || metadata?.listingExchangeName || parsePublicTickerKey(quote?.symbol ?? metadata?.symbol ?? "").exchange);
    // OTC identity was checked above using the listing venue and symbol suffix
    // together. Other cached listings still require the declared venue.
    if (requestedExchange && declaredExchange && !isOtcQuoteVenue(requestedExchange) && requestedExchange !== declaredExchange) return false;
    // A bare lookup that names no listing cannot say which venue it priced:
    // the unqualified BA quote is Boeing's, never BAE Systems' London line.
    return !(requestedExchange && !declaredExchange && !parsePublicTickerKey(entityKey).exchange
      && variantExchange(record.variantKey) === undefined);
  }).map((record) => delayedForSignedOut(record, kind) ? { ...record, stale: true } : record).map((record) => {
    if (kind !== "financials" || record.sourceKey !== CLOUD_SOURCE_KEY) return record;
    // A new client can cache an old backend response during a rolling deploy.
    // Require the metric's own provenance before reusing a cloud yield; retain
    // valid quotes and other issuer data.
    const value = record.value as TickerFinancials;
    // Statements another source stood in with while the SEC filings were read: the next read asks again.
    if (value.filedStatementsPending) return { ...record, stale: true };
    const statistics = value.fundamentals;
    const hasDividendProvenance = ["forward", "trailing"].includes(statistics?.dividendYieldBasis ?? "")
      && statistics?.dividendYieldSource === "gloom";
    if (statistics?.dividendYield == null || hasDividendProvenance) return record;
    return { ...record, stale: true, value: { ...value, fundamentals: { ...statistics,
      dividendYield: undefined, dividendYieldBasis: undefined, dividendYieldSource: undefined, dividendRate: undefined } } as T };
  });
  if (records.length === 0) return [];

  return sortCachedRecords(records, variantKeys, sourceKeys);
}

export function selectCachedResource<T>(
  resources: AppResourceStorePort | undefined,
  kind: string,
  entityKey: string,
  variantKeys: string[],
  sourceKeys: string[],
  allowExpired: boolean,
): CachedResourceRecord<T> | null {
  return listCachedResources<T>(resources, kind, entityKey, variantKeys, sourceKeys, allowExpired)[0] ?? null;
}
