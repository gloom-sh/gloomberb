import { logFailure } from "../../utils/log-failure";
import { readCompanyFrom } from "../../types/company-from";
import { exchangeRateMetadata } from "../../utils/exchange-rate-snapshot";
import type { ExchangeRateSnapshot } from "../../types/exchange-rate";
import type { TimeRange } from "../../time-series/range";
import { ALL_HISTORY_REACH_MONTHS, subtractTimeRange } from "../../time-series/date-window";
import { calendarMonthsBefore } from "../../utils/calendar-date";
import { HistoryCoverageError, parseHistoryCoverageNote, parseHistoryCoverageStart } from "../history-coverage";
import { cloudNonPositiveCloseDates } from "../history-omitted";
import {
  normalizeChartResolutionSupport,
  type ChartResolutionSupport,
  type ManualChartResolution,
} from "../../time-series/resolution";
import { assetDataProvider, newsProvider, type PluginCapability } from "../../capabilities";
import type {
  AssetDataProvider,
  CachedFinancialsTarget,
  EarningsEvent,
  SecFilingDocument,
  SecFilingItem,
  SecFilingsPage,
  SecFilingsPageQuery,
  SecForm4Trade,
  BatchedReadMethod,
  MarketDataRequestContext,
  QuoteBatchOptions,
  QuoteBatchResult,
  QuoteSubscriptionTarget,
  SearchRequestContext,
  TickerFinancialsBatchResult,
} from "../../types/data-provider";
import type { AnalystResearchData, CorporateActionsData, HolderData, OptionsChain, PricePoint, Quote, QuoteMetadata, SplitHistory, TickerFinancials } from "../../types/financials";
import { fundCorporateActions, isIndianEtfListing } from "../../market-data/fund-actions";
import type { PriceHistoryResult } from "../../types/price-history";
import { parseHistorySession } from "../../market-data/history-session";
import { isOtcQuoteVenue, quoteMetadataFromQuote, quoteMetadataMatchesTarget } from "../../market-data/quotes/metadata";
import type { InstrumentSearchResult } from "../../types/instrument";
import type { TickerChanges } from "../../types/ticker-changes";
import type { IssuerListings } from "../../types/issuer-listings";
import {
  apiClient,
  type CloudAnalystResearchPayload,
  type CloudCorporateActionsPayload,
  type CloudHoldersPayload,
  type CloudMarketResponse,
  type CloudPricePointPayload,
  type CloudSecFilingsResponse,
} from "../../api-client";
import type { CloudSecFilingsParams } from "../../api-client/paths";
import type { NewsArticle, NewsQuery } from "../../types/news-source";
import { normalizeNewsFeed } from "../../news/news-model";
import { resolveCurrencyUnit } from "../../utils/currency-units";
import { exchangeLineCoinListing, isRoundTheClockCoin, withExchangeLinesAsCoinListings } from "../../utils/crypto-pair";
import { canonicalExchange, canonicalTickerKey, parsePublicTickerKey, usShareClassSpellings } from "../../utils/exchanges";
import { normalizePriceHistory, priceHistoryIntervalMs, reachesLatestSettledSession } from "../../utils/price-history";
import { createProviderMiss, isNotFoundProviderMiss, isRateLimited, OtherListingMiss, ProviderBusyError, providerMissReason, StaleHistoryError } from "../provider-errors";
import { parseListingDelisting } from "../../market-data/quotes/delisting";
import { isRetryableApiError, markAskedTwice, sourceDidNotAnswer, wasAskedTwice } from "../../api-client/errors";
import { assertSecRegistrantMatches } from "../sec-registrant";
import { nonUsSecListingVenue } from "../../utils/sec";
import { publicListingTarget } from "../listing-target";
import { canonicalHistoryInterval, HistoryRetentionError, parseHistoryRecoveryCandidate, parseHistoryRetention, type HistoryRetention } from "../history-retention";
import { getRouterEntityKey } from "../provider-router/cache";
import { hongKongListingCode, tickerHasListingSuffix } from "../listing-symbols";
import { parseSecAcceptanceTime } from "../sec-edgar/acceptance-time";
import { hasMalformedIntradayHistory } from "../../time-series/history-quality";
import {
  cloudNewsReadArticles,
  mapCloudNewsArticle,
  readCloudNews,
} from "./news";
import {
  GLOOMBERB_CLOUD_PROVIDER_ID,
  formatCloudDateTime,
  formatCloudHistoryEnd,
  isCloudSourceFailure,
  isEmptyCloudStatus,
  mapBatchError,
  NOT_FOUND_REASON,
  mapCloudFinancials,
  mapOptionsChain,
  mapPricePoint,
  mapQuote,
  toCloudInterval,
  toHistoryRequest,
} from "./normalizers";
import {
  getPerpetualHistory,
  getPerpetualQuote,
  streamedPerpetualQuote,
  namesPerpetualMarket,
  perpetualTarget,
  searchPerpetualMarkets,
  boardSearchesFrom,
  PerpetualBoardCache,
} from "./perpetuals";
import { predictionMarketListing } from "../../tickers/prediction-listing";
import { cleanListingName } from "../../tickers/company-name";
import { settleWithin } from "../../utils/async-deadline";
import { cloudSearchBatch, cloudSplitHistoryBatch, cloudTickerChangesBatch } from "./batched-lookups";
import { cappedAnswerStart, firstBarDate, reachesWindowStart, withOlderBars } from "./dated-chunks";
import { chunked, mapWithConcurrency } from "../../utils/concurrency";
import { errorMessage } from "../../utils/errors";
import { isKnownTpexCode } from "./tpex-codes";

const providerId = GLOOMBERB_CLOUD_PROVIDER_ID;
/** Listings in one quote batch request: the most the service reads in a signed-out batch. */
const QUOTE_BATCH_SIZE = 100;
/** Quote batch requests of one long list in flight at once. */
const QUOTE_BATCHES_IN_FLIGHT = 3;
/** How long a search that is not typed waits for perpetual markets. */
const PERPETUAL_SEARCH_WAIT_MS = 2_000;
/** How long a batched search waits for the board it answers every query's perpetual markets from. */
const PERPETUAL_BOARD_WAIT_MS = 5_000;
/** A bare symbol a command looks up (AAPL, MCO), not a search the person typed to browse: `search` and the command bar keep the contracts. */
function isSymbolLookup(query: string, context?: SearchRequestContext): boolean {
  return !context?.interactive && context?.perpetuals !== "always" && /^[A-Za-z][A-Za-z0-9]{1,5}$/.test(query.trim());
}

const CLOUD_RESOLUTION_SUPPORT = normalizeChartResolutionSupport([
  { resolution: "1m", maxRange: "1W" },
  { resolution: "5m", maxRange: "1M" },
  { resolution: "15m", maxRange: "3M" },
  { resolution: "30m", maxRange: "6M" },
  { resolution: "1h", maxRange: "1Y" },
  { resolution: "1d", maxRange: "5Y" },
  { resolution: "1wk", maxRange: "5Y" },
  { resolution: "1mo", maxRange: "ALL" },
]);
const CLOUD_PROVIDER_MISS_PATTERNS = [
  /data not found/i,
  /symbol.*missing or invalid/i,
  /figi.*missing or invalid/i,
  /error in the query/i,
];

function mapCloudSecFiling(item: {
  accessionNumber: string;
  form: string;
  filingDate: string;
  acceptedAt?: string;
  /** Unmodified SEC acceptanceDateTime; a missing timezone is not inferred. */
  acceptedAtRaw?: string;
  primaryDocument?: string;
  primaryDocDescription?: string;
  items?: string;
  cik: string;
  companyName?: string;
  filingUrl: string;
  primaryDocumentUrl?: string;
  fileNumber?: string;
  fundSeries?: boolean;
  pressReleaseUrl?: string;
  form4?: unknown;
}): SecFilingItem {
  const form4 = readForm4Trade(item.form4);
  return {
    accessionNumber: item.accessionNumber,
    form: item.form,
    filingDate: new Date(`${item.filingDate}T00:00:00Z`),
    acceptedAt: parseSecAcceptanceTime(item.acceptedAt),
    acceptedAtRaw: item.acceptedAtRaw ?? item.acceptedAt,
    primaryDocument: item.primaryDocument,
    primaryDocDescription: item.primaryDocDescription,
    items: item.items,
    cik: item.cik,
    companyName: item.companyName,
    filingUrl: item.filingUrl,
    primaryDocumentUrl: item.primaryDocumentUrl,
    // Absent from an older server: no file number is not the same as an empty one.
    ...(typeof item.fileNumber === "string" ? { fileNumber: item.fileNumber } : {}),
    ...(typeof item.fundSeries === "boolean" ? { fundSeries: item.fundSeries } : {}),
    ...(typeof item.pressReleaseUrl === "string" && /^https:\/\/www\.sec\.gov\//.test(item.pressReleaseUrl)
      ? { pressReleaseUrl: item.pressReleaseUrl } : {}),
    ...(form4 ? { form4 } : {}),
  };
}

/** Each form's newest filing day as the service sent it, or null when it sent none (an older server). */
function readNewestByForm(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter((entry): entry is [string, string] => !!entry[0].trim() && typeof entry[1] === "string" && /^\d{4}-\d{2}-\d{2}$/.test(entry[1])));
}

/** A Form 4's trade as the service summarized it, or null when it sent none or an unreadable one. */
function readForm4Trade(value: unknown): SecForm4Trade | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const text = (field: unknown) => typeof field === "string" && field.trim() ? field.trim() : null;
  const issuerName = text(raw.issuerName);
  const sides = ["buy", "sell", "acquired", "disposed"] as const;
  const side = sides.find((entry) => entry === raw.side);
  const shares = typeof raw.shares === "number" && Number.isFinite(raw.shares) && raw.shares > 0 ? raw.shares : null;
  if (!issuerName || !side || shares == null) return null;
  const price = typeof raw.price === "number" && Number.isFinite(raw.price) && raw.price > 0 ? raw.price : null;
  const securityTitle = text(raw.securityTitle);
  const valueNote = text(raw.valueNote);
  return {
    ownerName: text(raw.ownerName) ?? "",
    issuerName,
    issuerTicker: text(raw.issuerTicker),
    issuerCik: text(raw.issuerCik),
    code: text(raw.code) ?? "",
    side,
    shares,
    price,
    ...(raw.derivative === true ? { derivative: true } : {}),
    ...(securityTitle ? { securityTitle } : {}),
    ...(valueNote ? { valueNote } : {}),
  };
}

/** Search rows with a venue's fixed-width name cleaned of the stray code after its spaces ("Americold Realty Trust Inc.   R"). */
function withCleanNames<T extends { name: string }>(rows: T[]): T[] {
  return rows.map((row) => {
    if (typeof row.name !== "string") return row;
    const name = cleanListingName(row.name);
    return name === row.name ? row : { ...row, name };
  });
}

function isCloudProviderMiss(error: unknown): boolean {
  const message = errorMessage(error);
  return CLOUD_PROVIDER_MISS_PATTERNS.some((pattern) => pattern.test(message));
}

async function withCloudFallback<T>(load: () => Promise<T>, message: string): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (isCloudProviderMiss(error)) {
      throw createProviderMiss(message, providerMissReason(error));
    }
    throw error;
  }
}

function isStaleCloudResponse(response: CloudMarketResponse<unknown>): boolean {
  return response.stale === true || response.providerMeta?.stale === true;
}

/**
 * History with the pre-market and after-hours bars when the chart asks for
 * them. A backend that cannot serve them answers the regular session, and one
 * that ignores the request answers it without saying it served them.
 */
async function loadCloudHistory(
  interval: string,
  load: (session?: "extended") => Promise<CloudMarketResponse<CloudPricePointPayload[]>>,
  context: MarketDataRequestContext | undefined,
): Promise<{ response: CloudMarketResponse<CloudPricePointPayload[]>; extendedHours: boolean }> {
  if (context?.historySession !== "extended" || !/^\d+(min|h)$/i.test(interval)) return { response: await load(), extendedHours: false };
  try {
    const response = await load("extended");
    if (response.status === "success" || response.status === "partial" || response.status === "empty") {
      return { response, extendedHours: response.session === "extended" };
    }
  } catch (error) {
    logFailure("sources.gloomberb-cloud.index", "Loading extended-hours history failed")(error);
  }
  return { response: await load(), extendedHours: false };
}

function mapCloudPriceHistory(
  response: CloudMarketResponse<CloudPricePointPayload[]>,
  ticker: string,
  exchange: string,
  interval: string,
  requestedStart: Date,
  requestedEnd?: Date,
  extendedHours = false,
): PriceHistoryResult {
  const coverageStart = parseHistoryCoverageStart(response.coverage);
  const coverageNote = parseHistoryCoverageNote(response.coverage);
  if (response.status === "empty" && coverageStart
    && requestedStart.getTime() < Date.parse(coverageStart)) throw new HistoryCoverageError(coverageStart);
  // The server marks a cached copy it could not refresh in time. Bars that
  // reach the venue's latest settled session still answer, and the router's
  // own current-window check applies to them as to any other copy. Older bars
  // are a miss that carries them, shown as behind when no source has the
  // present; a stale answer without bars is a miss.
  const stale = isStaleCloudResponse(response);
  if (stale && response.status !== "success" && response.status !== "partial") {
    throw new StaleHistoryError(`Cloud chart data is stale for ${ticker}`);
  }
  if (response.status === "unsupported" && response.reasonCode === "HISTORY_RETENTION" && requestedEnd) {
    const retention = parseHistoryRetention(response.historyRetention);
    const target = cloudInstrumentTarget(ticker, exchange);
    if (retention && retention.symbol === target.symbol && retention.exchange === (target.exchange ?? "")
      && retention.interval === canonicalHistoryInterval(interval)
      && retention.requestedStart === Math.floor(requestedStart.getTime() / 1000) * 1000
      && retention.requestedEnd === Math.floor(requestedEnd.getTime() / 1000) * 1000) {
      throw new HistoryRetentionError(retention);
    }
  }
  // Cloud history is already in major currency units unless the response
  // explicitly declares a raw subunit. The exchange alone cannot set its scale.
  const { divisor } = resolveCurrencyUnit(
    response.currency ?? response.providerMeta?.currency,
  );
  const coin = isRoundTheClockCoin(ticker, exchange);
  const points = normalizePriceHistory(
    unwrapRequiredCloudResponse(
      response,
      `Cloud chart data is unavailable for ${ticker}`,
    ).map((point) => mapPricePoint(point, divisor, exchange, coin)),
  );
  const intraday = /^\d+(min|h)$/i.test(interval);
  // Daily bars answering an intraday range: the listing has no intraday bars.
  const dailyBars = intraday && response.servedResolution === "1day";
  if (intraday && !dailyBars && hasMalformedIntradayHistory(points)) {
    throw createProviderMiss(`Cloud chart data failed OHLC validation for ${ticker}`);
  }
  const matchingInterval = [response.providerMeta?.servedResolution, response.providerMeta?.requestedResolution]
    .every((declared) => declared === undefined || canonicalHistoryInterval(declared) === canonicalHistoryInterval(interval));
  const resolution = dailyBars ? "1d" : matchingInterval ? cloudHistoryResolution(interval) : null;
  // Metadata this client cannot read (a newer version, a far-off clock) is
  // absent, not contradictory; only a readable mismatch rejects the history.
  const declared = parseHistorySession(response.historySession) !== null;
  const session = declared && resolution ? parseHistorySession(response.historySession, { symbol: ticker, exchange, interval }) : null;
  const matchingSource = [response.providerMeta?.provider, response.providerMeta?.upstream].every((source) =>
    source === undefined || source === "cache" || source === session?.source);
  const matchingIdentity = (response.providerMeta?.normalizedSymbol === undefined || response.providerMeta.normalizedSymbol === ticker)
    && (response.providerMeta?.normalizedExchange === undefined || canonicalExchange(response.providerMeta.normalizedExchange) === canonicalExchange(exchange))
    && [response.currency, response.providerMeta?.currency].every((currency) => currency === undefined || currency === "USD");
  if (declared && (!session || !matchingSource || !matchingIdentity || !matchingInterval)) {
    throw createProviderMiss(`Cloud chart session metadata does not match the requested history for ${ticker}`);
  }
  // Sessions of daily bars the answer left out for a close at or below zero.
  const nonPositiveCloseDates = resolution === "1d" ? cloudNonPositiveCloseDates(response.omittedSessions) : undefined;
  const delisting = parseListingDelisting(response.delisting);
  const result: PriceHistoryResult = {
    points,
    resolution,
    ...(delisting ? { delisting } : {}),
    ...(session && matchingSource && matchingIdentity ? { session } : {}),
    ...(nonPositiveCloseDates ? { nonPositiveCloseDates } : {}),
    ...(coverageStart ? { coverageStart } : {}),
    ...(coverageNote ? { coverageNote } : {}),
    ...(extendedHours ? { extendedHours: true } : {}),
  };
  if (stale && !reachesLatestSettledSession(points, Date.now(), { symbol: ticker, exchange, intervalMs: priceHistoryIntervalMs(interval) })) {
    throw new StaleHistoryError(`Cloud chart data is stale for ${ticker}`, result);
  }
  return result;
}

/**
 * One older chunk of bars an answer said were left out (withOlderBars): its
 * bars, or "empty" when the source has none in it.
 */
async function readCloudHistoryChunk(
  symbol: string, exchange: string, interval: string, from: Date, to: Date,
  context: MarketDataRequestContext | undefined, ticker: string,
): Promise<PriceHistoryResult | "empty"> {
  const { response, extendedHours } = await withCloudFallback(
    () => loadCloudHistory(interval, () => apiClient.getCloudHistory(symbol, exchange, {
      interval,
      startDate: formatCloudDateTime(from, false, exchange),
      endDate: formatCloudDateTime(to, false, exchange),
    }), context),
    `Cloud chart history is unavailable for ${ticker}`,
  );
  if (response.status === "empty" && !parseHistoryCoverageStart(response.coverage)) return "empty";
  return mapCloudPriceHistory(response, symbol, exchange, interval, from, to, extendedHours);
}

const DAY_MS = 86_400_000;
/** How long a single-read newestBars answer seeds an escalation to whole history without refetching the newest chunk. */
const RECENT_NEWEST_READ_TTL_MS = 5 * 60_000;
const RECENT_NEWEST_READ_LIMIT = 32;
/** Listings Gloom Cloud said no longer trade, by listing key: the day after each one's last session. */
const delistedHistoryEnds = new Map<string, Date>();

/**
 * Where a trailing window ends for a listing that no longer trades: the day
 * after its last session, as a window ending now ends the day after today's.
 * A window ending now would hold none of its bars, or only the last few.
 */
function delistedHistoryEnd(response: CloudMarketResponse<unknown>, key: string): Date | null {
  const delisting = parseListingDelisting(response.delisting);
  if (!delisting) {
    // The symbol trades again (another issuer took it): its windows end now.
    delistedHistoryEnds.delete(key);
    return null;
  }
  const end = new Date(Date.parse(`${delisting.lastTradeDate}T00:00:00Z`) + DAY_MS);
  if (delistedHistoryEnds.size >= 1024) delistedHistoryEnds.clear();
  delistedHistoryEnds.set(key, end);
  return end;
}

function cloudHistoryResolution(interval: string): ManualChartResolution | null {
  const canonical = canonicalHistoryInterval(interval);
  return (["1m", "5m", "15m", "30m", "1h", "1d", "1wk", "1mo"] as const)
    .find((resolution) => canonicalHistoryInterval(resolution) === canonical) ?? null;
}

// Class financials must use one listing key regardless of punctuation. A
// suffix that identifies a foreign venue has already been resolved here.
function classFinancialsTarget(target: ReturnType<typeof cloudInstrumentTarget>) {
  const symbol = usShareClassSpellings(target.symbol, target.exchange)?.[1];
  return symbol ? { ...target, symbol } : target;
}

function quoteTargetKey(symbol: string, exchange?: string): string {
  const target = cloudInstrumentTarget(symbol, exchange);
  const base = target.exchange && tickerHasListingSuffix(target.symbol) ? target.symbol.slice(0, target.symbol.indexOf(".")) : target.symbol;
  return canonicalTickerKey(base, target.exchange);
}

function cloudResponseTargetKey(key: string, requested: Set<string>): string | undefined {
  if (requested.has(key)) return key;
  const symbol = parsePublicTickerKey(key).symbol;
  // A venue-less request may discover one listing. Never guess between two
  // requested listings or erase an unresolved suffix to make it match.
  return requested.has(symbol) && [...requested].filter((candidate) => parsePublicTickerKey(candidate).symbol === symbol).length === 1
    ? symbol : undefined;
}

/**
 * The listing as Gloom Cloud knows it. A Hong Kong code goes out with its four
 * digits: Cloud has no 700 or 5 on HKEX, only 0700 and 0005. A crypto
 * exchange's line of a coin pair (BTC/GBP on COINBASE PRO), which no source
 * quotes, goes out as the crypto venue's listing of the pair, BTC-GBP on CCC.
 */
function cloudInstrumentTarget(symbol: string, exchange?: string) {
  rejectPredictionMarket(symbol, exchange);
  const target = publicListingTarget(symbol, exchange);
  const coin = exchangeLineCoinListing(target.symbol, target.exchange);
  if (coin) return { symbol: coin.symbol, exchange: coin.exchange };
  return target.exchange ? { ...target, symbol: hongKongListingCode(target.symbol, target.exchange) } : target;
}

/**
 * Whether a quote names a listing other than the one asked for: asked for BHP
 * on Cboe Australia, Gloom Cloud has answered with BHP on NYSE, in dollars. A
 * price for another instrument is worse than none. An unnamed listing is
 * judged by its symbol alone unless the request specifies an OTC tier.
 */
function pricesOtherListing(quote: Quote, target: ReturnType<typeof cloudInstrumentTarget>): boolean {
  return !quoteMetadataMatchesTarget(quoteMetadataFromQuote(quote), target.symbol, target.exchange, { allowUnnamedListing: true });
}

function otherListingMiss(ticker: string, quote: Quote) {
  const venue = quote.listingExchangeName || quote.exchangeName || parsePublicTickerKey(quote.symbol).exchange;
  return new OtherListingMiss(`Cloud quoted ${quote.symbol}${venue ? ` on ${venue}` : ""} for ${ticker}`, quote);
}

function cloudHistoryRecovery(
  context: MarketDataRequestContext | undefined,
  ticker: string, symbol: string, exchange: string, interval: string, start: Date, end: Date,
): HistoryRetention | undefined {
  if (!context?.historyRecovery) return undefined;
  const candidate = parseHistoryRecoveryCandidate(context.historyRecovery);
  const from = start.getTime();
  const to = end.getTime();
  if (!candidate || candidate.sourceKey !== `provider:${providerId}`
    || !Number.isFinite(from) || !Number.isFinite(to)
    || candidate.request.symbol !== symbol || candidate.request.exchange !== exchange
    || candidate.request.interval !== canonicalHistoryInterval(interval)
    || candidate.request.entityKey !== getRouterEntityKey(ticker, context.instrument)
    || candidate.request.brokerId !== (context.instrument?.brokerId ?? context.brokerId)
    || candidate.request.brokerInstanceId !== (context.instrument?.brokerInstanceId ?? context.brokerInstanceId)
    || from < candidate.retention.availableStart || from < candidate.retention.requestedStart
    || to > candidate.retention.requestedEnd || from >= to
    || (from === candidate.retention.requestedStart && to === candidate.retention.requestedEnd)) {
    throw new Error("Invalid history recovery request");
  }
  return candidate.retention;
}

function cloudBatchTargets<T extends { symbol: string; exchange?: string }>(targets: T[]) {
  const valid: Array<{ target: T; request: ReturnType<typeof cloudInstrumentTarget> }> = [];
  const invalid: Array<{ target: T; error: unknown }> = [];
  for (const target of targets) {
    try { valid.push({ target, request: cloudInstrumentTarget(target.symbol, target.exchange) }); }
    catch (error) { invalid.push({ target, error }); }
  }
  return { valid, invalid };
}

function matchCloudBatchItems<T extends { symbol: string; exchange?: string }, I extends { symbol: string; exchange?: string }>(
  targets: T[], items: I[], keyFor = quoteTargetKey,
) {
  const pending = new Map<string, T[]>();
  for (const target of targets) {
    const key = keyFor(target.symbol, target.exchange);
    pending.set(key, [...(pending.get(key) ?? []), target]);
  }
  const matched: Array<{ target: T; item: I }> = [];
  const requested = new Set(pending.keys());
  const responses = items.flatMap((item) => {
    try { return [{ item, key: keyFor(item.symbol, item.exchange) }]; }
    catch (error) {
      logFailure("sources.gloomberb-cloud.index", "Matching a cloud batch response failed")(error);
      return [];
    }
  });
  for (const { item, key: responseKey } of responses) {
    const key = cloudResponseTargetKey(responseKey, requested);
    if (!key) continue;
    if (key !== responseKey && new Set(responses.filter((response) => parsePublicTickerKey(response.key).symbol === key).map((response) => response.key)).size !== 1) continue;
    for (const target of pending.get(key) ?? []) matched.push({ target, item });
    pending.delete(key);
  }
  return { matched, missing: [...pending.values()].flat() };
}

function retainRequestedQuoteSymbol(quote: Quote, ticker: string): Quote {
  const requestedExchange = parsePublicTickerKey(ticker).exchange;
  if (typeof quote.symbol !== "string" || isOtcQuoteVenue(requestedExchange)
    || isOtcQuoteVenue(parsePublicTickerKey(quote.symbol).exchange)) return quote;
  return requestedExchange || tickerHasListingSuffix(ticker) ? { ...quote, symbol: ticker } : quote;
}

/** Whether a request asked TWSE for a confirmed TPEx listing code. */
function canFallbackTaiwanBoard(target: { symbol: string; exchange?: string }): boolean {
  return canonicalExchange(target.exchange) === "TWSE" && isKnownTpexCode(target.symbol);
}

/** Requires positive TPEX venue and symbol identity before relabeling a TWSE fallback response. */
function matchesTpexFallbackQuote(quote: Quote | null | undefined, symbol: string): quote is Quote {
  return !!quote && quoteMetadataMatchesTarget(quoteMetadataFromQuote(quote), symbol, "TPEX");
}

/** Preserves the requested listing venue while marking the board the quote actually trades on. */
function onRequestedBoard(quote: Quote, requestedExchange: string, tradingBoard: string): Quote {
  return {
    ...quote,
    listingExchangeName: requestedExchange,
    listingExchangeFullName: requestedExchange,
    exchangeName: requestedExchange,
    fullExchangeName: requestedExchange,
    tradingExchangeName: tradingBoard,
  };
}

function retainRequestedFinancialsSymbol(financials: TickerFinancials, ticker: string): TickerFinancials {
  if (financials.quote && usShareClassSpellings(ticker, financials.quote.listingExchangeName)?.includes(financials.quote.symbol)) {
    return { ...financials, quote: { ...financials.quote, symbol: ticker } };
  }
  return financials.quote
    ? { ...financials, quote: retainRequestedQuoteSymbol(financials.quote, ticker) }
    : financials;
}

function unwrapRequiredCloudResponse<T>(response: CloudMarketResponse<T>, message: string): T {
  if ((response.status === "success" || response.status === "partial") && response.data != null) {
    return response.data;
  }
  if (isEmptyCloudStatus(response.status)) {
    throw createProviderMiss(response.reasonCode ?? message, response.message, { notFound: response.reasonCode === NOT_FOUND_REASON });
  }
  // The service's own source failed on a listing read asked twice (`readListing`): not an answer that the listing has nothing.
  if (isCloudSourceFailure(response.status) && wasAskedTwice(response)) throw markAskedTwice(sourceDidNotAnswer(response.reasonCode ?? message));
  throw new Error(response.reasonCode ?? message);
}

/** Perpetual markets go to the PERP dataset; every other listing to the quote service. */
function splitPerpetualTargets<T extends { symbol: string; exchange?: string }>(targets: T[]): { perpetuals: T[]; others: T[] } {
  const perpetuals: T[] = [];
  const others: T[] = [];
  for (const target of targets) (perpetualTarget(target.symbol, target.exchange) ? perpetuals : others).push(target);
  return { perpetuals, others };
}

/** A perpetual contract has no holders, filings or options; asking the quote service would only miss. */
function rejectPerpetual(ticker: string, exchange: string | undefined, what: string): void {
  if (perpetualTarget(ticker, exchange)) throw createProviderMiss(`Perpetual markets have no ${what}: ${ticker}`);
}

/**
 * A prediction market has no quote, history or company data on Gloom Cloud.
 * Every listing request is built from `cloudInstrumentTarget`, so this keeps
 * one saved as `KALSHI:KXGREENLAND-29` from going out as a stock named KALSHI.
 */
function rejectPredictionMarket(ticker: string, exchange: string | undefined): void {
  const market = predictionMarketListing(ticker, exchange);
  if (market) throw createProviderMiss(`Prediction markets have no market data: ${market.symbol}`);
}

/** A perpetual has a price and nothing a company reports. */
function perpetualFinancials(quote: Quote): TickerFinancials {
  return { quote, annualStatements: [], quarterlyStatements: [], priceHistory: [] };
}

export class GloomberbCloudProvider implements AssetDataProvider {
  /** See `AssetDataProvider.knownUsStock`; this provider asks for no perpetual contracts of such a symbol either. */
  knownUsStock?: (symbol: string) => boolean;
  private readonly perpetualBoards = new PerpetualBoardCache();
  private readonly recentNewestResolutionReads = new Map<string, {
    result: PriceHistoryResult;
    startDate: Date;
    endDate: Date;
    fetchedAt: number;
  }>();

  readonly id = providerId;
  readonly name = "Gloom Cloud";
  readonly priority = 100;

  getChartResolutionSupport(): ChartResolutionSupport[] {
    return CLOUD_RESOLUTION_SUPPORT;
  }

  getChartResolutionCapabilities(): ManualChartResolution[] {
    return CLOUD_RESOLUTION_SUPPORT.map((entry) => entry.resolution);
  }

  async canProvide(): Promise<boolean> {
    return true;
  }

  async getTickerFinancials(ticker: string, exchange = "", context?: MarketDataRequestContext): Promise<TickerFinancials> {
    const perpetual = perpetualTarget(ticker, exchange);
    if (perpetual) return perpetualFinancials(await getPerpetualQuote(perpetual));
    const target = classFinancialsTarget(cloudInstrumentTarget(ticker, exchange));
    return withCloudFallback(async () => {
      const response = await apiClient.getCloudFinancials(target.symbol, target.exchange, context?.statementHistory);
      try {
        if (isStaleCloudResponse(response)) {
          throw createProviderMiss(`Cloud financials are stale for ${ticker}`);
        }
        const payload = unwrapRequiredCloudResponse(response, `Cloud financials are unavailable for ${ticker}`);
        return retainRequestedFinancialsSymbol(mapCloudFinancials(payload, response.providerMeta), ticker);
      } catch (error) {
        if (!isNotFoundProviderMiss(error) || !canFallbackTaiwanBoard(target)) throw error;
        try {
          const fallbackResponse = await apiClient.getCloudFinancials(target.symbol, "TPEX", context?.statementHistory);
          if (isStaleCloudResponse(fallbackResponse)) {
            throw createProviderMiss(`Cloud financials are stale for ${ticker}`);
          }
          const fallbackPayload = unwrapRequiredCloudResponse(fallbackResponse, `Cloud financials are unavailable for ${ticker}`);
          const mapped = mapCloudFinancials(fallbackPayload, fallbackResponse.providerMeta);
          if (!matchesTpexFallbackQuote(mapped.quote, target.symbol)) {
            throw mapped.quote ? otherListingMiss(ticker, mapped.quote) : createProviderMiss(`Cloud financials did not identify ${target.symbol} on TPEX`);
          }
          return retainRequestedFinancialsSymbol({
            ...mapped,
            quote: onRequestedBoard(mapped.quote, "TWSE", "TPEX"),
          }, ticker);
        } catch {
          throw error;
        }
      }
    }, `Cloud financials are unavailable for ${ticker}`);
  }

  async getTickerFinancialsBatch(
    targets: CachedFinancialsTarget[],
    options: { forceRefresh?: boolean } = {},
  ): Promise<TickerFinancialsBatchResult[]> {
    if (targets.some((target) => target.statementHistory === "extended")) {
      return Promise.all(targets.map(async (target) => {
        try { return { target, financials: await this.getTickerFinancials(target.symbol, target.exchange, target) }; }
        catch (error) { return { target, financials: null, error }; }
      }));
    }
    const { perpetuals, others } = splitPerpetualTargets(targets);
    if (perpetuals.length) {
      const [listed, answered] = await Promise.all([
        others.length ? this.getTickerFinancialsBatch(others, options) : Promise.resolve([]),
        Promise.all(perpetuals.map(async (target) => {
          try { return { target, financials: await this.getTickerFinancials(target.symbol, target.exchange, target) }; }
          catch (error) { return { target, financials: null, error }; }
        })),
      ]);
      return [...listed, ...answered];
    }
    const { valid, invalid } = cloudBatchTargets(targets);
    const rejected = invalid.map((entry) => ({ ...entry, financials: null }));
    if (!valid.length) return rejected;
    const submitted = valid.map((entry) => entry.target);
    return withCloudFallback(async () => {
      const response = await apiClient.getCloudFinancialsBatch(
        valid.map((entry) => classFinancialsTarget(entry.request)),
        options.forceRefresh ? "refresh" : "cache-first",
      );
      if (isStaleCloudResponse(response)) {
        throw createProviderMiss("Cloud financials are stale");
      }
      const payload = unwrapRequiredCloudResponse(response, "Cloud financials are unavailable");
      const { matched, missing } = matchCloudBatchItems(submitted, payload.items, (symbol, exchange) => {
        const target = classFinancialsTarget(cloudInstrumentTarget(symbol, exchange));
        return quoteTargetKey(target.symbol, target.exchange);
      });
      return [...rejected, ...matched.map(({ target, item }) => {
        if ((item.status === "success" || item.status === "partial") && item.data) {
          return {
            target,
            financials: retainRequestedFinancialsSymbol(mapCloudFinancials(item.data), target.symbol),
          };
        }
        return {
          target,
          financials: null,
          error: mapBatchError(item, `Cloud financials are unavailable for ${target.symbol}`),
        };
      }), ...missing.map((target) => ({ target, financials: null, error: createProviderMiss(`Cloud financials are unavailable for ${target.symbol}`) }))];
    }, "Cloud financials are unavailable");
  }

  async getQuote(ticker: string, exchange = "", context?: MarketDataRequestContext): Promise<Quote> {
    const perpetual = perpetualTarget(ticker, exchange);
    if (perpetual) return getPerpetualQuote(perpetual);
    const target = cloudInstrumentTarget(ticker, exchange);
    return withCloudFallback(
      async () => {
        const readQuote = async (quoteTarget: ReturnType<typeof cloudInstrumentTarget>) => {
          const response = await apiClient.getCloudQuote(quoteTarget.symbol, quoteTarget.exchange, {
            ownRequest: context?.noFallback,
            ...(context?.isolated ? { isolated: true } : {}),
          });
          const payload = unwrapRequiredCloudResponse(response, `Cloud quotes are unavailable for ${ticker}`);
          // A stale answer is the last price the service has. It stays flagged, so
          // no freshness check passes it and only a request with no current quote
          // from any source falls back to it. A close the service could not place,
          // an index's verified one or a share's on a venue it keeps no hours for,
          // is not stale (mapQuote's withVerifiedIndexClose).
          const answered = mapQuote(isStaleCloudResponse(response) ? { ...payload, stale: true } : payload, response.providerMeta);
          if (pricesOtherListing(answered, quoteTarget)) throw otherListingMiss(ticker, answered);
          return answered;
        };
        try {
          return retainRequestedQuoteSymbol(await readQuote(target), ticker);
        } catch (error) {
          if (!isNotFoundProviderMiss(error) || !canFallbackTaiwanBoard(target)) throw error;
          try {
            const fallback = await readQuote({ symbol: target.symbol, exchange: "TPEX" });
            if (!matchesTpexFallbackQuote(fallback, target.symbol)) throw otherListingMiss(ticker, fallback);
            return retainRequestedQuoteSymbol(onRequestedBoard(fallback, "TWSE", "TPEX"), ticker);
          } catch {
            throw error;
          }
        }
      },
      `Cloud quotes are unavailable for ${ticker}`,
    );
  }

  async getQuoteMetadata(ticker: string, exchange = ""): Promise<QuoteMetadata | null> {
    const perpetual = perpetualTarget(ticker, exchange);
    if (perpetual) return quoteMetadataFromQuote(await getPerpetualQuote(perpetual));
    const target = cloudInstrumentTarget(ticker, exchange);
    const readMetadata = async (quoteTarget: ReturnType<typeof cloudInstrumentTarget>) => {
      const response = await apiClient.getCloudQuote(quoteTarget.symbol, quoteTarget.exchange);
      const quote = mapQuote(unwrapRequiredCloudResponse(response, `Cloud quote metadata is unavailable for ${ticker}`), response.providerMeta);
      const metadata = quoteMetadataFromQuote(quote);
      if (isStaleCloudResponse(response)) metadata.source.stale = true;
      return { quote, metadata };
    };
    try {
      const { metadata } = await readMetadata(target);
      return quoteMetadataMatchesTarget(metadata, ticker, target.exchange) ? metadata : null;
    } catch (error) {
      if (!isNotFoundProviderMiss(error) || !canFallbackTaiwanBoard(target)) throw error;
      try {
        const { quote, metadata } = await readMetadata({ symbol: target.symbol, exchange: "TPEX" });
        if (!quoteMetadataMatchesTarget(metadata, target.symbol, "TPEX")) return null;
        const boarded = quoteMetadataFromQuote(onRequestedBoard(quote, "TWSE", "TPEX"));
        if (metadata.source.stale) boarded.source.stale = true;
        return quoteMetadataMatchesTarget(boarded, ticker, target.exchange) ? boarded : null;
      } catch {
        throw error;
      }
    }
  }

  async getQuotesBatch(
    targets: QuoteSubscriptionTarget[],
    options: QuoteBatchOptions = {},
  ): Promise<QuoteBatchResult[]> {
    // This provider keeps no quote cache of its own.
    if (options.cacheOnly) return targets.map((target) => ({ target, quote: null }));
    const { perpetuals, others } = splitPerpetualTargets(targets);
    if (perpetuals.length) {
      const [listed, answered] = await Promise.all([
        others.length ? this.getQuotesBatch(others, options) : Promise.resolve([]),
        Promise.all(perpetuals.map(async (target) => {
          try { return { target, quote: await this.getQuote(target.symbol, target.exchange) }; }
          catch (error) { return { target, quote: null, error }; }
        })),
      ]);
      return [...listed, ...answered];
    }
    const { valid, invalid } = cloudBatchTargets(targets);
    const rejected = invalid.map((entry) => ({ ...entry, quote: null }));
    if (!valid.length) return rejected;
    // A request per hundred listings, a few in flight: the service reads a signed-out batch of a hundred at most and
    // refuses a longer one whole, which left a pasted list of 300 to be asked one listing at a time.
    // A request refused for the service's request limit leaves its listings, and those of the requests not sent yet,
    // with that refusal: the others keep their answers.
    if (valid.length > QUOTE_BATCH_SIZE) {
      let refusal: unknown = null;
      const chunks = await mapWithConcurrency(chunked(valid.map((entry) => entry.target), QUOTE_BATCH_SIZE), QUOTE_BATCHES_IN_FLIGHT,
        async (chunk): Promise<QuoteBatchResult[]> => {
          if (refusal) return chunk.map((target) => ({ target, quote: null, error: refusal }));
          try {
            return await this.getQuotesBatch(chunk, options);
          } catch (error) {
            if (!isRateLimited(error)) throw error;
            refusal = error;
            return chunk.map((target) => ({ target, quote: null, error }));
          }
        });
      return [...rejected, ...chunks.flat()];
    }
    const submitted = valid.map((entry) => entry.target);
    return withCloudFallback(async () => {
      const response = await apiClient.getCloudQuotesBatch(
        valid.map((entry) => entry.request),
        options.forceRefresh ? "refresh" : "cache-first",
      );
      if (isStaleCloudResponse(response)) {
        throw createProviderMiss("Cloud quotes are stale");
      }
      const payload = unwrapRequiredCloudResponse(response, "Cloud quotes are unavailable");
      const { matched, missing } = matchCloudBatchItems(submitted, payload.items);
      const results: QuoteBatchResult[] = [...rejected, ...matched.map(({ target, item }) => {
        // A successful batch can contain an expired cache fallback for only
        // one listing: the last price the service has, flagged stale as the
        // single-quote route flags it. No freshness check passes it, so the
        // router asks for that listing alone and keeps this price only when
        // that read brings none. A listing that no longer trades has only
        // that last quote too.
        if ((item.status === "success" || item.status === "partial") && item.data) {
          // Flagged stale before it is read, so a close the service could not place is placed once (mapQuote).
          const answered = mapQuote(item.stale === true ? { ...item.data, stale: true } : item.data);
          if (pricesOtherListing(answered, cloudInstrumentTarget(target.symbol, target.exchange))) {
            return { target, quote: null, error: otherListingMiss(target.symbol, answered) };
          }
          return { target, quote: retainRequestedQuoteSymbol(answered, target.symbol) };
        }
        return {
          target,
          quote: null,
          error: mapBatchError(item, `Cloud quotes are unavailable for ${target.symbol}`),
        };
      }), ...missing.map((target) => ({ target, quote: null, error: createProviderMiss(`Cloud quotes are unavailable for ${target.symbol}`) }))];
      const tpexFallbacks = results.flatMap((entry, index) => {
        if (entry.quote || !isNotFoundProviderMiss(entry.error)) return [];
        const request = cloudInstrumentTarget(entry.target.symbol, entry.target.exchange);
        return canFallbackTaiwanBoard(request) ? [{ index, target: entry.target, request: { symbol: request.symbol, exchange: "TPEX" } }] : [];
      });
      if (tpexFallbacks.length > 0) {
        try {
          const uniqueRequests = [...new Map(tpexFallbacks.map((entry) => [entry.request.symbol, entry.request])).values()];
          const fallbackResponse = await apiClient.getCloudQuotesBatch(
            uniqueRequests,
            options.forceRefresh ? "refresh" : "cache-first",
          );
          if (!isStaleCloudResponse(fallbackResponse) && (fallbackResponse.status === "success" || fallbackResponse.status === "partial") && fallbackResponse.data) {
            const { matched: fallbackMatched } = matchCloudBatchItems(
              uniqueRequests,
              fallbackResponse.data.items,
            );
            const byFallbackSymbol = new Map(fallbackMatched.map(({ target, item }) => [target.symbol, item]));
            for (const entry of tpexFallbacks) {
              const item = byFallbackSymbol.get(entry.request.symbol);
              if (!item || (item.status !== "success" && item.status !== "partial") || !item.data) continue;
              const answered = mapQuote(item.stale === true ? { ...item.data, stale: true } : item.data);
              if (!matchesTpexFallbackQuote(answered, entry.request.symbol)) continue;
              results[entry.index] = {
                target: entry.target,
                quote: retainRequestedQuoteSymbol(onRequestedBoard(answered, "TWSE", "TPEX"), entry.target.symbol),
              };
            }
          }
        } catch (error) {
          logFailure("sources.gloomberb-cloud.index", "Retrying TWSE quote batch misses on TPEX failed")(error);
        }
      }
      return results;
    }, "Cloud quotes are unavailable");
  }

  async getExchangeRate(fromCurrency: string): Promise<number> {
    return (await this.getExchangeRateSnapshot(fromCurrency)).rate;
  }

  async getExchangeRateSnapshot(fromCurrency: string): Promise<ExchangeRateSnapshot> {
    const currency = fromCurrency.trim().toUpperCase();
    const response = await apiClient.getCloudExchangeRate(currency);
    const data = unwrapRequiredCloudResponse(response, `Cloud exchange rate is unavailable for ${currency}`);
    exchangeRateMetadata({ ...data, asOf: data.asOf ?? response.asOf }, currency);
    // Older servers have no observation metadata. Keep asOf unknown rather than
    // presenting the request completion time as the rate's time.
    return { ...data, rate: data.rate, fromCurrency: currency, toCurrency: "USD", source: data.source ?? this.id,
      asOf: data.asOf ?? response.asOf, fetchedAt: data.fetchedAt ?? new Date().toISOString(),
      stale: data.stale === true || response.stale === true };
  }

  async search(query: string, context?: SearchRequestContext): Promise<InstrumentSearchResult[]> {
    // Perpetual markets are listings too, asked for beside the others. They are optional: a failed lookup leaves the
    // other results, and a keystroke waits for them only briefly once the listings are in, unless the query names one.
    const pending = isSymbolLookup(query, context) && this.knownUsStock?.(query) === true ? null
      : searchPerpetualMarkets(query, apiClient, this.perpetualBoards).catch(logFailure("sources.gloomberb-cloud.index", "Searching perpetual markets failed", [] as InstrumentSearchResult[]));
    // A crypto exchange's line of a coin pair, which no source quotes, is offered as the crypto venue's listing.
    const listings = await withCloudFallback(
      async () => withExchangeLinesAsCoinListings(withCleanNames(
        await apiClient.searchInstruments(query, context?.limit ?? 10, {
          interactive: context?.interactive,
          ...(context?.isolated ? { isolated: true } : {}),
        }))),
      "Cloud search is unavailable",
    ).catch((error: unknown) => {
      // Rate limited or overloaded: the search was not run, which is not a search that found nothing.
      throw isRetryableApiError(error) ? new ProviderBusyError("Cloud search is busy", { cause: error }) : error;
    });
    const perpetuals = pending ? await settleWithin(pending, namesPerpetualMarket(query) || !context?.interactive ? PERPETUAL_SEARCH_WAIT_MS : 250) ?? [] : [];
    // Ahead of the listings, so a contract found by its plain name ("brent" for BZUSDT:BINANCE) is not cut
    // behind every warrant that names it; an exact symbol still leads.
    return perpetuals.length ? [...perpetuals, ...listings] : listings;
  }

  async getSecFilings(ticker: string, count = 15, exchange?: string, context?: MarketDataRequestContext): Promise<SecFilingItem[]> {
    return (await this.readSecFilings(ticker, exchange, context, { limit: count, offset: 0 })).filings;
  }

  async getSecFilingsPage(ticker: string, query: SecFilingsPageQuery, exchange?: string, context?: MarketDataRequestContext): Promise<SecFilingsPage> {
    const { filings, response } = await this.readSecFilings(ticker, exchange, context, {
      forms: query.forms, limit: query.limit, offset: query.offset ?? 0, newestByForm: true,
    });
    const newestByForm = readNewestByForm(response.newestByForm);
    return {
      filings,
      hasMore: response.hasMore === true,
      nextOffset: typeof response.nextOffset === "number" ? response.nextOffset : (query.offset ?? 0) + response.filings.length,
      ...(newestByForm ? { newestByForm } : {}),
    };
  }

  /** A listing's filings as the service lists them, checked to be its company's when it trades abroad. */
  private async readSecFilings(
    ticker: string,
    exchange: string | undefined,
    context: MarketDataRequestContext | undefined,
    page: Pick<CloudSecFilingsParams, "forms" | "limit" | "offset" | "newestByForm">,
  ): Promise<{ filings: SecFilingItem[]; response: CloudSecFilingsResponse }> {
    rejectPerpetual(ticker, exchange, "SEC filings");
    rejectPredictionMarket(ticker, exchange);
    const venue = nonUsSecListingVenue(ticker, exchange);
    const name = venue ? context?.listingName?.trim() || await this.listingName(ticker, venue) || undefined : undefined;
    const { filings, response } = await withCloudFallback(async () => {
      const response = await apiClient.getCloudSecFilings({ ticker, exchange, name, ...page });
      // A foreign line's filings read from its company's home line say whose, each of them.
      const companyFrom = readCompanyFrom(response.companyFrom);
      return {
        response,
        filings: response.filings.map((filing) => companyFrom ? { ...mapCloudSecFiling(filing), companyFrom } : mapCloudSecFiling(filing)),
      };
    }, `Cloud SEC filings are unavailable for ${ticker}`);
    // The service matched a line read from its company's home line to the company itself.
    if (!venue || filings.length === 0 || filings[0]!.companyFrom) return { filings, response };
    const symbol = parsePublicTickerKey(ticker).symbol;
    // Without the listing's company the filings cannot be told apart from another company's.
    if (!name) throw createProviderMiss(`SEC filings for ${symbol} could not be matched to its ${venue} listing`);
    assertSecRegistrantMatches(filings, { symbol, exchange: venue, name });
    return { filings, response };
  }

  /** The company a listing belongs to, from its own quote; null when the quote prices another venue. */
  private async listingName(ticker: string, venue: string): Promise<string | null> {
    try {
      const quote = await this.getQuote(ticker, venue);
      const quoteVenue = canonicalExchange(quote.listingExchangeName || quote.exchangeName);
      return quoteVenue === venue ? quote.name?.trim() || null : null;
    } catch (error) {
      logFailure("sources.gloomberb-cloud.index", "Loading the filing listing name failed")(error);
      return null;
    }
  }

  async getSecFilingDocuments(filing: SecFilingItem): Promise<SecFilingDocument[]> {
    return withCloudFallback(async () => {
      const response = await apiClient.getCloudSecFilingDocuments({
        cik: filing.cik,
        accession: filing.accessionNumber,
        form: filing.form,
        primaryDocument: filing.primaryDocument,
        filingUrl: filing.filingUrl,
      });
      return response.documents;
    }, "Cloud SEC filing documents are unavailable");
  }

  async getSecFilingContent(filing: SecFilingItem): Promise<string | null> {
    return withCloudFallback(async () => {
      const response = await apiClient.getCloudSecFilingContent({
        cik: filing.cik,
        accession: filing.accessionNumber,
        form: filing.form,
        primaryDocument: filing.primaryDocument,
        primaryDocumentUrl: filing.primaryDocumentUrl,
        filingUrl: filing.filingUrl,
      });
      return response.content;
    }, "Cloud SEC filing content is unavailable");
  }

  async getHolders(ticker: string, exchange = "", _context?: MarketDataRequestContext): Promise<HolderData> {
    rejectPerpetual(ticker, exchange, "holders");
    const target = cloudInstrumentTarget(ticker, exchange);
    return withCloudFallback(async () => {
      const response = await apiClient.getCloudHolders(target.symbol, target.exchange);
      return unwrapRequiredCloudResponse(response, `Cloud holders are unavailable for ${ticker}`) as CloudHoldersPayload;
    }, `Cloud holders are unavailable for ${ticker}`);
  }

  async getAnalystResearch(ticker: string, exchange = "", _context?: MarketDataRequestContext): Promise<AnalystResearchData> {
    rejectPerpetual(ticker, exchange, "analyst research");
    const target = cloudInstrumentTarget(ticker, exchange);
    return withCloudFallback(async () => {
      const response = await apiClient.getCloudAnalystResearch(target.symbol, target.exchange);
      return unwrapRequiredCloudResponse(response, `Cloud analyst research is unavailable for ${ticker}`) as CloudAnalystResearchPayload;
    }, `Cloud analyst research is unavailable for ${ticker}`);
  }

  async getCorporateActions(ticker: string, exchange = "", _context?: MarketDataRequestContext): Promise<CorporateActionsData> {
    rejectPerpetual(ticker, exchange, "corporate actions");
    const target = cloudInstrumentTarget(ticker, exchange);
    return withCloudFallback(async () => {
      const response = await apiClient.getCloudCorporateActions(target.symbol, target.exchange);
      const actions = unwrapRequiredCloudResponse(response, `Cloud corporate actions are unavailable for ${ticker}`) as CloudCorporateActionsPayload;
      return isIndianEtfListing(actions.exchange || target.exchange, actions.name)
        ? fundCorporateActions(actions, { uncertainEmptyPayouts: true }) : actions;
    }, `Cloud corporate actions are unavailable for ${ticker}`);
  }

  /**
   * The share splits of several bare symbols, read without buying anything; a
   * symbol that names a venue (SHOP.TO) or is not a listing is left out, for
   * its corporate actions to be read on their own.
   */
  async getSplitHistoryBatch(symbols: string[], options: { signal?: AbortSignal } = {}): Promise<Map<string, SplitHistory | null> | null> {
    const asked = new Map<string, string[]>();
    for (const symbol of symbols) {
      let target: ReturnType<typeof cloudInstrumentTarget>;
      try {
        rejectPerpetual(symbol, "", "corporate actions");
        target = cloudInstrumentTarget(symbol, "");
      } catch {
        // Intentional ignore: not a listing the batch reads, left for the caller to read on its own.
        continue;
      }
      if (target.exchange) continue;
      const key = target.symbol.trim().toUpperCase();
      asked.set(key, [...asked.get(key) ?? [], symbol]);
    }
    if (!asked.size) return new Map();
    const answers = await cloudSplitHistoryBatch([...asked.keys()], options);
    if (!answers) return null;
    const bySymbol = new Map<string, SplitHistory | null>();
    for (const [key, history] of answers) {
      for (const symbol of asked.get(key.trim().toUpperCase()) ?? []) bySymbol.set(symbol, history);
    }
    return bySymbol;
  }

  async getTickerChanges(symbol: string, options: { signal?: AbortSignal } = {}): Promise<TickerChanges | null> {
    const response = await apiClient.getCloudTickerChanges(symbol, options);
    // "empty" is an answer: no change on record.
    return response.status === "success" || response.status === "partial" ? response.data : null;
  }

  getTickerChangesBatch(symbols: string[], options: { signal?: AbortSignal } = {}): Promise<Map<string, TickerChanges | null> | null> {
    return cloudTickerChangesBatch(symbols, options);
  }

  async getIssuerListings(symbol: string, exchange = "", options: { signal?: AbortSignal; related?: boolean } = {}): Promise<IssuerListings | null> {
    const response = await apiClient.getCloudIssuerListings(symbol, exchange, options);
    // "empty" is an answer: the service holds no company for the listing.
    return response.status === "success" || response.status === "partial" ? response.data : null;
  }

  async searchBatch(queries: string[], options: { limit?: number; signal?: AbortSignal } = {}): Promise<Map<string, InstrumentSearchResult[]> | null> {
    const answers = await cloudSearchBatch(queries, options);
    if (!answers) return null;
    for (const [query, rows] of answers) answers.set(query, withExchangeLinesAsCoinListings(withCleanNames(rows)));
    // Perpetual markets lead each answer, as `search` gives them, so a symbol in a list resolves as it does alone:
    // one read of the board answers every query's search of it. A query that found no listing is searched again
    // on its own, which finds them then; a board that does not answer leaves them out, as a search does.
    const found = queries.filter((query) => answers.get(query)?.length);
    const board = found.length
      ? await settleWithin(this.perpetualBoards.read(apiClient).catch(logFailure("sources.gloomberb-cloud.index", "Reading the perpetual board failed", null)), PERPETUAL_BOARD_WAIT_MS)
      : null;
    if (!board) return answers;
    const client = boardSearchesFrom(board);
    for (const query of found) {
      const perpetuals = await searchPerpetualMarkets(query, client)
        .catch(logFailure("sources.gloomberb-cloud.index", "Searching perpetual markets failed", [] as InstrumentSearchResult[]));
      if (perpetuals.length) answers.set(query, [...perpetuals, ...answers.get(query)!]);
    }
    return answers;
  }

  async getArticleSummary(url: string): Promise<string | null> {
    return (await apiClient.getCloudArticleSummary(url)).summary;
  }

  async getEarningsCalendar(symbols: string[]): Promise<EarningsEvent[]> {
    const unique = [...new Set(symbols.map((symbol) => symbol.trim().toUpperCase()).filter(Boolean))];
    const events: EarningsEvent[] = [];
    for (let index = 0; index < unique.length; index += 100) {
      const response = await apiClient.getMarketEarningsCalendar(unique.slice(index, index + 100));
      const payload = unwrapRequiredCloudResponse(response, "Cloud earnings calendar is unavailable");
      for (const event of payload) {
        const earningsDate = new Date(event.earningsDate);
        if (!Number.isFinite(earningsDate.getTime())) continue;
        const earningsCallDate = event.earningsCallDate ? new Date(event.earningsCallDate) : null;
        events.push({ ...event, earningsDate,
          earningsCallDate: earningsCallDate && Number.isFinite(earningsCallDate.getTime()) ? earningsCallDate : null });
      }
    }
    return events.sort((left, right) => left.earningsDate.getTime() - right.earningsDate.getTime());
  }

  async getPriceHistory(ticker: string, exchange: string, range: TimeRange, _context?: MarketDataRequestContext): Promise<PricePoint[]> {
    return (await this.getPriceHistoryWithMetadata(ticker, exchange, range, _context)).points;
  }

  async getPriceHistoryWithMetadata(ticker: string, exchange: string, range: TimeRange, _context?: MarketDataRequestContext): Promise<PriceHistoryResult> {
    if (_context?.historyRecovery) throw new Error("History recovery requires exact bounds");
    const perpetual = perpetualTarget(ticker, exchange);
    if (perpetual) {
      const end = new Date();
      return getPerpetualHistory(perpetual, subtractTimeRange(end, range), end);
    }
    const target = cloudInstrumentTarget(ticker, exchange);
    exchange = target.exchange ?? "";
    const request = toHistoryRequest(range);
    const { response, extendedHours } = await withCloudFallback(
      () => loadCloudHistory(request.interval, (session) => apiClient.getCloudHistory(target.symbol, exchange, { ...request, ...(session ? { session } : {}) },
        { batch: _context?.batch }), _context),
      `Cloud chart data is unavailable for ${ticker}`,
    );
    const now = new Date();
    const windowStart = subtractTimeRange(now, range);
    const result = mapCloudPriceHistory(response, target.symbol, exchange, request.interval, windowStart, undefined, extendedHours);
    // ALL's bars filling its count, or beginning with its window, go further back: they are read on to ALL's reach.
    if (range !== "ALL" || _context?.newestBars
      || !(result.points.length >= request.outputsize || reachesWindowStart(result, windowStart, request.interval))) return result;
    return withOlderBars(result, request.interval, calendarMonthsBefore(now, ALL_HISTORY_REACH_MONTHS), firstBarDate(result) ?? windowStart,
      (from, to) => readCloudHistoryChunk(target.symbol, exchange, request.interval, from, to, _context, ticker));
  }

  async getPriceHistoryForResolution(
    ticker: string,
    exchange: string,
    bufferRange: TimeRange,
    resolution: ManualChartResolution,
    _context?: MarketDataRequestContext,
  ): Promise<PricePoint[]> {
    return (await this.getPriceHistoryForResolutionWithMetadata(ticker, exchange, bufferRange, resolution, _context)).points;
  }

  async getPriceHistoryForResolutionWithMetadata(
    ticker: string, exchange: string, bufferRange: TimeRange, resolution: ManualChartResolution,
    _context?: MarketDataRequestContext,
  ): Promise<PriceHistoryResult> {
    if (_context?.historyRecovery) throw new Error("History recovery requires exact bounds");
    const perpetual = perpetualTarget(ticker, exchange);
    if (perpetual) {
      const end = new Date();
      return getPerpetualHistory(perpetual, subtractTimeRange(end, bufferRange), end);
    }
    const target = cloudInstrumentTarget(ticker, exchange);
    exchange = target.exchange ?? "";
    const interval = toCloudInterval(resolution);
    const includeTime = /^\d+(min|h)$/i.test(interval);
    const listingKey = canonicalTickerKey(target.symbol, exchange);
    const load = (endDate: Date) => {
      const startDate = subtractTimeRange(endDate, bufferRange);
      return withCloudFallback(
        () => loadCloudHistory(interval, (session) => apiClient.getCloudHistory(target.symbol, exchange, {
          interval,
          startDate: formatCloudDateTime(startDate, includeTime, exchange),
          endDate: formatCloudHistoryEnd(endDate, includeTime, exchange),
          ...(session ? { session } : {}),
        }), _context),
        `Cloud chart data is unavailable for ${ticker}`,
      ).then((answer) => ({ ...answer, startDate, endDate }));
    };
    // A listing that no longer trades is read up to its last session, not up to now.
    const knownEnd = delistedHistoryEnds.get(listingKey);
    const now = new Date();
    const requestEnd = knownEnd ?? now;
    const requestStart = subtractTimeRange(requestEnd, bufferRange);
    const makeSeedKey = (from: Date, to: Date) =>
      `${listingKey}|${bufferRange}|${interval}|${_context?.historySession ?? ""}|`
      + `${formatCloudDateTime(from, includeTime, exchange)}|${formatCloudHistoryEnd(to, includeTime, exchange)}`;
    const recent = !_context?.newestBars && _context?.cacheMode !== "refresh"
      ? this.recentNewestResolutionReads.get(makeSeedKey(requestStart, requestEnd))
      : undefined;
    let result: PriceHistoryResult;
    let startDate: Date;
    let endDate: Date;
    if (recent && Date.now() - recent.fetchedAt < RECENT_NEWEST_READ_TTL_MS) {
      result = recent.result;
      startDate = recent.startDate;
      endDate = recent.endDate;
    } else {
      let answer = await load(requestEnd);
      const delistedEnd = delistedHistoryEnd(answer.response, listingKey);
      if (delistedEnd ? delistedEnd.getTime() < answer.endDate.getTime() : knownEnd) answer = await load(delistedEnd ?? now);
      result = mapCloudPriceHistory(answer.response, target.symbol, exchange, interval, answer.startDate, answer.endDate, answer.extendedHours);
      startDate = answer.startDate;
      endDate = answer.endDate;
      if (_context?.newestBars) {
        const key = makeSeedKey(startDate, endDate);
        this.recentNewestResolutionReads.delete(key);
        this.recentNewestResolutionReads.set(key, { result, startDate, endDate, fetchedAt: Date.now() });
        if (this.recentNewestResolutionReads.size > RECENT_NEWEST_READ_LIMIT) {
          this.recentNewestResolutionReads.delete(this.recentNewestResolutionReads.keys().next().value!);
        }
        return result;
      }
    }
    // Asked as before; more only where the answer was cut: the bar cap, then ALL's bars beginning with its window.
    const readChunk = (from: Date, to: Date) => readCloudHistoryChunk(target.symbol, exchange, interval, from, to, _context, ticker);
    const cut = cappedAnswerStart(result, startDate);
    const whole = cut ? await withOlderBars(result, interval, startDate, cut, readChunk) : result;
    if (bufferRange !== "ALL" || whole.truncatedBefore || !reachesWindowStart(whole, startDate, interval)) return whole;
    return withOlderBars(whole, interval, calendarMonthsBefore(endDate, ALL_HISTORY_REACH_MONTHS), startDate, readChunk);
  }

  async getDetailedPriceHistory(
    ticker: string,
    exchange: string,
    startDate: Date,
    endDate: Date,
    barSize: string,
    _context?: MarketDataRequestContext,
  ): Promise<PricePoint[]> {
    return (await this.getDetailedPriceHistoryWithMetadata(ticker, exchange, startDate, endDate, barSize, _context)).points;
  }

  async getDetailedPriceHistoryWithMetadata(
    ticker: string, exchange: string, startDate: Date, endDate: Date, barSize: string,
    _context?: MarketDataRequestContext,
  ): Promise<PriceHistoryResult> {
    const perpetual = perpetualTarget(ticker, exchange);
    if (perpetual) return getPerpetualHistory(perpetual, startDate, endDate);
    const target = cloudInstrumentTarget(ticker, exchange);
    exchange = target.exchange ?? "";
    const interval = toCloudInterval(barSize);
    const includeTime = /^\d+(min|h)$/i.test(interval);
    const historyRecovery = cloudHistoryRecovery(_context, ticker, target.symbol, exchange, interval, startDate, endDate);
    const { response, extendedHours } = await withCloudFallback(
      () => loadCloudHistory(interval, (session) => apiClient.getCloudHistory(target.symbol, exchange, {
        interval,
        startDate: formatCloudDateTime(startDate, includeTime, exchange),
        endDate: formatCloudDateTime(endDate, includeTime, exchange),
        ...(historyRecovery ? { historyRecovery } : {}),
        ...(session ? { session } : {}),
      }), historyRecovery ? undefined : _context),
      `Cloud detailed chart history is unavailable for ${ticker}`,
    );
    const result = mapCloudPriceHistory(response, target.symbol, exchange, interval, startDate, endDate, extendedHours);
    // Asked as before; a window longer than the bar cap (daily bars from 1990) is read on back from where its answer starts.
    const cut = historyRecovery || _context?.newestBars ? null : cappedAnswerStart(result, startDate);
    return cut ? withOlderBars(result, interval, startDate, cut,
      (from, to) => readCloudHistoryChunk(target.symbol, exchange, interval, from, to, _context, ticker)) : result;
  }

  /** Trailing history and dated expiries asked with others (`batch`) go out as batch requests while the service reads them so. */
  batchesReads(method: BatchedReadMethod): boolean {
    return apiClient.batchesReads(method === "getPriceHistory" ? "history" : "options");
  }

  async getOptionsChain(ticker: string, exchange?: string, expirationDate?: number, _context?: MarketDataRequestContext): Promise<OptionsChain> {
    rejectPerpetual(ticker, exchange, "options chains");
    const target = cloudInstrumentTarget(ticker, exchange);
    return withCloudFallback(async () => {
      const adjusted = _context?.adjustedOptions === true;
      const response = await apiClient.getCloudOptionsChain(target.symbol, target.exchange, expirationDate, { batch: _context?.batch, adjusted });
      const chain = unwrapRequiredCloudResponse(
        response,
        `Cloud options chains are unavailable for ${ticker}`,
      );
      return mapOptionsChain(chain, { adjusted });
    }, `Cloud options chains are unavailable for ${ticker}`);
  }

  subscribeQuotes(
    targets: QuoteSubscriptionTarget[],
    onQuote: (target: QuoteSubscriptionTarget, quote: Quote) => void,
  ): () => void {
    // A perpetual market streams as its listing on its venue (BTC:HYPERLIQUID): Gloom Cloud follows the venue's own
    // socket for it, once the server says it can (the socket holds it back until then).
    const { perpetuals, others } = splitPerpetualTargets(targets);
    const valid: Array<{ target: QuoteSubscriptionTarget; request: { symbol: string; exchange?: string } }> = [
      ...cloudBatchTargets(others).valid,
      ...perpetuals.flatMap((target) => {
        const listing = perpetualTarget(target.symbol, target.exchange);
        return listing ? [{ target, request: { symbol: listing.symbol, exchange: listing.exchange } }] : [];
      }),
    ];
    if (!valid.length) return () => {};
    // No-op without a session credential; covers browser cookie sessions too.
    void apiClient.ensureVerifiedSession().catch(logFailure("sources.gloomberb-cloud.index", "Verifying the quote streaming session failed"));
    const targetMap = new Map<string, QuoteSubscriptionTarget[]>();
    for (const { target, request } of valid) {
      // A perpetual comes back as its listing, whatever form it was asked for in.
      const key = perpetuals.includes(target) ? quoteTargetKey(request.symbol, request.exchange) : quoteTargetKey(target.symbol, target.exchange);
      const matches = targetMap.get(key) ?? [];
      matches.push(target);
      targetMap.set(key, matches);
    }
    const requested = new Set(targetMap.keys());

    return apiClient.subscribeQuotes(
      valid.map(({ target, request }) => ({
        ...request,
        surface: target.surface,
        visible: target.visible,
        selected: target.selected,
        weight: target.weight,
      })),
      (target, quote) => {
        let key: string;
        try { key = quoteTargetKey(target.symbol, target.exchange); }
        catch (error) {
          logFailure("sources.gloomberb-cloud.index", "Matching a streamed quote failed")(error);
          return;
        }
        const matchedKey = cloudResponseTargetKey(key, requested);
        const matches = matchedKey ? targetMap.get(matchedKey) ?? [] : [];
        if (!matches.length) return;
        const listing = perpetualTarget(target.symbol, target.exchange);
        const mappedQuote = listing ? streamedPerpetualQuote(quote, listing) : mapQuote(quote);
        if (!mappedQuote) return;
        for (const match of matches) {
          onQuote(match, retainRequestedQuoteSymbol(mappedQuote, match.symbol));
        }
      },
    );
  }
}

export function createGloomberbCloudProvider(): AssetDataProvider {
  return new GloomberbCloudProvider();
}

export function createGloomberbCloudCapabilities(provider = createGloomberbCloudProvider()): PluginCapability[] {
  return [
    assetDataProvider(provider),
    newsProvider({
      id: providerId,
      name: "Gloom Cloud",
      priority: 10,
      provider: {
        supports(query: NewsQuery): boolean {
          return normalizeNewsFeed(query) === "ticker" ? !!query.ticker && !predictionMarketListing(query.ticker, query.exchange) : true;
        },
        async fetchNewsPage(query: NewsQuery) {
          const read = await withCloudFallback(
            () => readCloudNews(apiClient, query),
            "Cloud news is unavailable",
          );
          return {
            articles: cloudNewsReadArticles(read, query.ticker),
            nextCursor: read.nextCursor ?? null,
            access: read.access ?? null,
            companyFrom: readCompanyFrom(read.companyFrom),
          };
        },
        async fetchNews(query: NewsQuery): Promise<NewsArticle[]> {
          const read = await withCloudFallback(
            () => readCloudNews(apiClient, query),
            "Cloud news is unavailable",
          );
          return cloudNewsReadArticles(read, query.ticker);
        },
        async fetchNewsStory(storyId: string): Promise<NewsArticle | null> {
          const story = await withCloudFallback(
            () => apiClient.getCloudNewsStory(storyId),
            "Cloud news story is unavailable",
          );
          return mapCloudNewsArticle(story);
        },
      },
    }),
  ];
}
