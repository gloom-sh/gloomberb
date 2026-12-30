import type { CapabilityManifest } from "../../../../capabilities";
import { searchByReply } from "../../../../capabilities/search-reply";
import type { NewsArticle, NewsPage, NewsQuery } from "../../../../news/types";
import type { DataProvider } from "../../../../types/data-provider";
import type { TickerFinancials } from "../../../../types/financials";
import { backendRequest, getElectrobunBackendInitSnapshot, subscribeBackendCapability } from "../backend-rpc";
import { setForwardedServerClockOffset } from "../../../../market-data/quotes/clock";
import { createBackendQuoteSubscription } from "./backend-quote-subscription";
import { createCapabilityInvoker } from "./capability-invoker";
import { RemoteQuoteSubscriptionRegistry } from "./quote-subscription-registry";

const ASSET_DATA_CAPABILITY_ID = "asset-data.asset-data-router";
const NEWS_CAPABILITY_ID = "news.core";
const DESKTOP_LOCAL_NEWS_CAPABILITY_ID = "desktop-news.local";
const ASSET_DATA_REQUEST_TIMEOUT_MS = 115_000;

export type RemoteAssetDataClient = DataProvider & {
  getNews(query: NewsQuery): Promise<NewsArticle[]>;
  getNewsPage(query: NewsQuery): Promise<NewsPage>;
  getLocalNewsPage(query: NewsQuery): Promise<NewsPage | null>;
};

interface RemoteAssetDataClientBase {
  id: string;
  name: string;
  getCachedFinancialsForTargets: NonNullable<DataProvider["getCachedFinancialsForTargets"]>;
  getNews(query: NewsQuery): Promise<NewsArticle[]>;
  getNewsPage(query: NewsQuery): Promise<NewsPage>;
  getLocalNewsPage(query: NewsQuery): Promise<NewsPage | null>;
  search: DataProvider["search"];
  subscribeQuotes: NonNullable<DataProvider["subscribeQuotes"]>;
}

type PayloadBuilder = (...args: unknown[]) => Record<string, unknown>;

const assetDataPayloads: Record<string, PayloadBuilder> = {
  canProvide: (ticker, exchange, context) => ({ ticker, exchange, context }),
  primaryMarketSourceName: () => ({}),
  batchesReads: (method) => ({ method }),
  getCachedFinancialsForTargets: (targets, options) => ({ targets, options }),
  // An abort signal does not cross the bridge; the board stops waiting instead.
  getQuotesBatch: (targets, options) => {
    const { signal: _signal, ...sent } = (options ?? {}) as { signal?: unknown };
    return { targets, options: sent };
  },
  getTickerFinancialsBatch: (targets, options) => ({ targets, options }),
  getTickerFinancials: (ticker, exchange, context) => ({ ticker, exchange, context }),
  getQuote: (ticker, exchange, context) => ({ ticker, exchange, context }),
  getQuoteMetadata: (ticker, exchange, context) => ({ ticker, exchange, context }),
  getExchangeRate: (fromCurrency) => ({ fromCurrency }),
  getSecFilings: (ticker, count, exchange, context) => ({ ticker, count, exchange, context }),
  getSecFilingsPage: (ticker, query, exchange, context) => ({ ticker, query, exchange, context }),
  getHolders: (ticker, exchange, context) => ({ ticker, exchange, context }),
  getAnalystResearch: (ticker, exchange, context) => ({ ticker, exchange, context }),
  getCorporateActions: (ticker, exchange, context) => ({ ticker, exchange, context }),
  // An abort signal does not cross the bridge; the caller stops waiting instead.
  getSplitHistoryBatch: (symbols) => ({ symbols }),
  getIssuerListings: (symbol, exchange, options) => {
    const related = (options as { related?: boolean } | undefined)?.related;
    return related ? { symbol, exchange, related } : { symbol, exchange };
  },
  getTickerChanges: (symbol) => ({ symbol }),
  getSecFilingDocuments: (filing) => ({ filing }),
  getSecFilingContent: (filing) => ({ filing }),
  getEarningsCalendar: (symbols, context) => ({ symbols, context }),
  getArticleSummary: (url) => ({ url }),
  getPriceHistory: (ticker, exchange, range, context) => ({ ticker, exchange, range, context }),
  getPriceHistoryWithMetadata: (ticker, exchange, range, context) => ({ ticker, exchange, range, context }),
  getPriceHistoryForResolutionWithMetadata: (ticker, exchange, bufferRange, resolution, context) => ({ ticker, exchange, bufferRange, resolution, context }),
  getDetailedPriceHistoryWithMetadata: (ticker, exchange, startDate, endDate, barSize, context) => ({ ticker, exchange, startDate, endDate, barSize, context }),
  getPriceHistoryForResolution: (ticker, exchange, bufferRange, resolution, context) => ({ ticker, exchange, bufferRange, resolution, context }),
  getDetailedPriceHistory: (ticker, exchange, startDate, endDate, barSize, context) => ({ ticker, exchange, startDate, endDate, barSize, context }),
  getChartResolutionSupport: (ticker, exchange, context) => ({ ticker, exchange, context }),
  getChartResolutionCapabilities: (ticker, exchange, context) => ({ ticker, exchange, context }),
  getOptionsChain: (ticker, exchange, expirationDate, context) => ({ ticker, exchange, expirationDate, context }),
};

function findCapabilityManifest(capabilityId: string): CapabilityManifest | null {
  return getElectrobunBackendInitSnapshot()?.capabilityManifests.find((manifest) => manifest.id === capabilityId) ?? null;
}

function getRendererOperationIds(capabilityId: string): Set<string> | null {
  const manifest = findCapabilityManifest(capabilityId);
  if (!manifest) return null;
  return new Set(
    manifest.operations
      .filter((operation) => operation.rendererSafe)
      .map((operation) => operation.id),
  );
}

function hasRendererOperation(operations: Set<string> | null, operationId: string): boolean {
  return operations === null || operations.has(operationId);
}

export function createRemoteAssetDataClient(): RemoteAssetDataClient {
  const invoke = createCapabilityInvoker({
    request: backendRequest,
    shouldApplyDeadline: (capabilityId) => capabilityId === ASSET_DATA_CAPABILITY_ID,
    timeoutMs: ASSET_DATA_REQUEST_TIMEOUT_MS,
  });
  const assetDataOperations = getRendererOperationIds(ASSET_DATA_CAPABILITY_ID);
  const newsOperations = getRendererOperationIds(NEWS_CAPABILITY_ID);
  const localNewsOperations = getRendererOperationIds(DESKTOP_LOCAL_NEWS_CAPABILITY_ID);
  let quoteBackendFlushTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleQuoteBackendSubscriptionFlush = () => {
    if (quoteBackendFlushTimer) return;
    quoteBackendFlushTimer = setTimeout(() => {
      quoteBackendFlushTimer = null;
      flushQuoteBackendSubscription();
    }, 25);
  };

  const quoteSubscriptions = new RemoteQuoteSubscriptionRegistry(scheduleQuoteBackendSubscriptionFlush);
  const quoteBackend = createBackendQuoteSubscription({
    subscribe: (subscriptionId, targets, handlers) => subscribeBackendCapability({
      subscriptionId,
      capabilityId: ASSET_DATA_CAPABILITY_ID,
      operationId: "subscribeQuotes",
      payload: { targets },
      ...handlers,
    }),
    dispatch: (target, quote, ticks) => quoteSubscriptions.dispatch(target, quote, ticks),
    onClockOffset: setForwardedServerClockOffset,
    onError: (error) => console.error("Failed to subscribe to backend quotes", error),
  });

  const flushQuoteBackendSubscription = () => {
    if (!hasRendererOperation(assetDataOperations, "subscribeQuotes")) return;
    quoteBackend.sync(quoteSubscriptions.backendTargets());
  };

  const base: RemoteAssetDataClientBase = {
    id: "desktop-backend",
    name: "Gloom Backend",
    getCachedFinancialsForTargets: (targets, options) => (
      hasRendererOperation(assetDataOperations, "getCachedFinancialsForTargets")
        ? invoke<Map<string, TickerFinancials>>(ASSET_DATA_CAPABILITY_ID, "getCachedFinancialsForTargets", { targets, options })
        : new Map()
    ),
    getNews: (query) => (
      hasRendererOperation(newsOperations, "fetchNews")
        ? invoke<NewsArticle[]>(NEWS_CAPABILITY_ID, "fetchNews", { query })
        : Promise.resolve([])
    ),
    getNewsPage: (query) => (
      hasRendererOperation(newsOperations, "fetchNewsPage")
        ? invoke<NewsPage>(NEWS_CAPABILITY_ID, "fetchNewsPage", { query })
        : Promise.reject(new Error("News is unavailable."))
    ),
    getLocalNewsPage: (query) => (
      localNewsOperations?.has("fetchPage")
        ? invoke<NewsPage | null>(DESKTOP_LOCAL_NEWS_CAPABILITY_ID, "fetchPage", { query })
        : hasRendererOperation(newsOperations, "fetchNewsPage")
          ? invoke<NewsPage>(NEWS_CAPABILITY_ID, "fetchNewsPage", { query })
          : Promise.reject(new Error("News is unavailable."))
    ),
    // A list that follows its search hears of a fast source's rows, and of a failed one, in replies.
    search: (query, context) => context?.onIncomplete
      ? searchByReply((request) => invoke(ASSET_DATA_CAPABILITY_ID, "search", request), query, context)
      : invoke(ASSET_DATA_CAPABILITY_ID, "search", { query, context }),
    subscribeQuotes: (targets, onQuote) => {
      if (!hasRendererOperation(assetDataOperations, "subscribeQuotes")) return () => {};
      return quoteSubscriptions.subscribe(targets, onQuote);
    },
  };

  return new Proxy(base, {
    get(target, prop, receiver) {
      if (typeof prop !== "string" || prop in target) {
        return Reflect.get(target, prop, receiver);
      }
      const buildPayload = assetDataPayloads[prop];
      if (!buildPayload || !hasRendererOperation(assetDataOperations, prop)) return undefined;
      return (...args: unknown[]) => invoke(ASSET_DATA_CAPABILITY_ID, prop, buildPayload(...args));
    },
  }) as RemoteAssetDataClient;
}
