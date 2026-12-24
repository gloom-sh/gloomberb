import { createThrottledFetch } from "../../../../../../utils/throttled-fetch";
import { newsProvider, type NewsCapability } from "../../../../../../capabilities";
import type { NewsQuery, MarketNewsItem } from "../../../../../../types/news-source";
import { normalizeNewsFeed } from "../../../../../../news/news-model";
import type { PluginPersistence } from "../../../../../../types/plugin";
import type { PersistedResourceValue } from "../../../../../../types/persistence";
import { parseRssFeedDocument, type RssFeedConfig } from "./parser";
import { isManagedNewsFeedUrl } from "./managed-feed";
import { enrichNewsItem } from "../categories";

const RSS_CACHE_KIND = "rss-feed";
const RSS_FEED_CACHE_VERSION = 3;
const RSS_FEED_CACHE_POLICY = {
  staleMs: 2 * 60 * 1000,
  expireMs: 7 * 24 * 60 * 60 * 1000,
} as const;
const FEED_CATEGORY_VALUES = new Set<string>([
  "general",
  "tech",
  "energy",
  "finance",
  "healthcare",
  "macro",
  "crypto",
]);

interface CachedNewsItem extends Omit<MarketNewsItem, "publishedAt"> {
  publishedAt: string;
}

interface CachedFeedPayload {
  items: CachedNewsItem[];
}

const rssClient = createThrottledFetch({
  requestsPerMinute: 30,
  maxRetries: 1,
  timeoutMs: 10_000,
  defaultHeaders: {
    "User-Agent": "Gloomberb/0.4.1",
    Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml",
  },
});

export interface RssNewsCapabilityOptions {
  knownTickers?: Set<string>;
  persistence?: PluginPersistence;
  fetchText?: (url: string) => Promise<{ ok: boolean; text(): Promise<string> }>;
}

function supportsQuery(query: NewsQuery): boolean {
  return normalizeNewsFeed(query) === "latest" && !query.cursor && !query.regions?.length;
}

function serializeItem(item: MarketNewsItem): CachedNewsItem {
  return {
    ...item,
    publishedAt: item.publishedAt.toISOString(),
  };
}

function deserializeItem(item: unknown): MarketNewsItem | null {
  if (!item || typeof item !== "object") return null;
  const record = item as Record<string, unknown>;
  if (typeof record.id !== "string" || typeof record.title !== "string" || typeof record.url !== "string") return null;
  if (typeof record.source !== "string") return null;
  const publishedAt = new Date(String(record.publishedAt ?? ""));
  if (Number.isNaN(publishedAt.getTime())) return null;

  return {
    id: record.id,
    title: record.title,
    url: record.url,
    source: record.source,
    publishedAt,
    summary: typeof record.summary === "string" ? record.summary : undefined,
    imageUrl: typeof record.imageUrl === "string" ? record.imageUrl : undefined,
    topic: typeof record.topic === "string" ? record.topic : "general",
    topics: Array.isArray(record.topics)
      ? record.topics.filter((entry): entry is string => typeof entry === "string")
      : [],
    sectors: Array.isArray(record.sectors)
      ? record.sectors.filter((entry): entry is string => typeof entry === "string")
      : [],
    categories: Array.isArray(record.categories)
      ? record.categories.filter((entry): entry is string => typeof entry === "string")
      : [],
    tickers: Array.isArray(record.tickers)
      ? record.tickers.filter((entry): entry is string => typeof entry === "string")
      : [],
    sentiment:
      record.sentiment === "positive" || record.sentiment === "negative" || record.sentiment === "neutral"
        ? record.sentiment
        : undefined,
    scores: {
      importance: typeof record.importance === "number" ? record.importance : 0,
      urgency: record.isBreaking === true ? 80 : 0,
      marketImpact: typeof record.importance === "number" ? record.importance : 0,
      novelty: 0,
      confidence: 0,
    },
    isBreaking: record.isBreaking === true,
    isDeveloping: record.isDeveloping === true,
    importance: typeof record.importance === "number" ? record.importance : 0,
  };
}

function feedCacheSourceKey(feed: RssFeedConfig): string {
  return `${feed.url}|${feed.name}|${feed.category ?? ""}`;
}

function deserializeCachedPayload(payload: CachedFeedPayload | undefined): MarketNewsItem[] | null {
  if (!payload || !Array.isArray(payload.items)) return null;
  const items = payload.items
    .map(deserializeItem)
    .filter((item): item is MarketNewsItem => !!item);
  return items.length === payload.items.length ? items : null;
}

function isCompatibleLegacyFeedCache(
  record: PersistedResourceValue<CachedFeedPayload>,
  feed: RssFeedConfig,
  items: MarketNewsItem[],
): boolean {
  if (feed.updatedAt != null) return false;
  const provenance = record.provenance;
  if (provenance && typeof provenance === "object") {
    const meta = provenance as Record<string, unknown>;
    if (typeof meta.url === "string" && meta.url !== feed.url) return false;
    if (typeof meta.name === "string" && meta.name !== feed.name) return false;
    if (typeof meta.category === "string" && meta.category !== (feed.category ?? "")) return false;
  } else if (
    items.length > 0
    && !isManagedNewsFeedUrl(feed.url)
    && !items.some((item) => item.source === feed.name)
  ) {
    return false;
  }

  if (feed.category && items.length > 0) {
    const hasMatchingCategory = items.some((item) => item.categories[0] === feed.category);
    const hasStaleGeneral = feed.category !== "general"
      && items.some((item) => item.categories[0] === "general");
    const allFromOtherFeedCategories = items.every(
      (item) => typeof item.categories[0] === "string" && FEED_CATEGORY_VALUES.has(item.categories[0]),
    );
    if (hasStaleGeneral || (!hasMatchingCategory && allFromOtherFeedCategories)) return false;
  }

  return true;
}

function migrateLegacyFeedCache(
  persistence: PluginPersistence,
  feed: RssFeedConfig,
  legacy: PersistedResourceValue<CachedFeedPayload>,
  currentKey: string,
): void {
  const now = Date.now();
  const isStale = legacy.stale === true || legacy.staleAt < now;
  const isExpired = legacy.expired === true || legacy.expiresAt < now;
  const staleMs = isStale
    ? Math.min(-1, legacy.staleAt - now)
    : Math.max(0, legacy.staleAt - now);
  const expireMs = isExpired
    ? Math.min(-1, legacy.expiresAt - now)
    : Math.max(1, legacy.expiresAt - now);

  persistence.setResource<CachedFeedPayload>(RSS_CACHE_KIND, feed.id, legacy.value, {
    sourceKey: currentKey,
    schemaVersion: RSS_FEED_CACHE_VERSION,
    cachePolicy: { staleMs, expireMs },
    provenance: { url: feed.url, name: feed.name, category: feed.category ?? "" },
  });
  persistence.deleteResource(RSS_CACHE_KIND, feed.id, { sourceKey: feed.url });
}

function readFeedCache(
  persistence: PluginPersistence | undefined,
  feed: RssFeedConfig,
  options?: { allowExpired?: boolean; allowStale?: boolean },
): MarketNewsItem[] | null {
  if (!persistence) return null;
  const currentKey = feedCacheSourceKey(feed);
  const current = persistence.getResource<CachedFeedPayload>(RSS_CACHE_KIND, feed.id, {
    sourceKey: currentKey,
    schemaVersion: RSS_FEED_CACHE_VERSION,
    allowExpired: options?.allowExpired,
  });
  if (current) {
    if (current.stale && !options?.allowStale && !options?.allowExpired) return null;
    return deserializeCachedPayload(current.value);
  }

  if (currentKey === feed.url || feed.updatedAt != null) return null;

  const legacy = persistence.getResource<CachedFeedPayload>(RSS_CACHE_KIND, feed.id, {
    sourceKey: feed.url,
    schemaVersion: RSS_FEED_CACHE_VERSION,
    allowExpired: options?.allowExpired,
  });
  if (!legacy) return null;
  if (legacy.stale && !options?.allowStale && !options?.allowExpired) return null;
  const items = deserializeCachedPayload(legacy.value);
  if (!items || !isCompatibleLegacyFeedCache(legacy, feed, items)) return null;

  migrateLegacyFeedCache(persistence, feed, legacy, currentKey);
  return items;
}

function writeFeedCache(
  persistence: PluginPersistence | undefined,
  feed: RssFeedConfig,
  items: MarketNewsItem[],
): void {
  if (!persistence) return;
  const currentKey = feedCacheSourceKey(feed);
  persistence.setResource<CachedFeedPayload>(RSS_CACHE_KIND, feed.id, {
    items: items.map(serializeItem),
  }, {
    sourceKey: currentKey,
    schemaVersion: RSS_FEED_CACHE_VERSION,
    cachePolicy: RSS_FEED_CACHE_POLICY,
    provenance: { url: feed.url, name: feed.name, category: feed.category ?? "" },
  });
  if (currentKey !== feed.url) {
    persistence.deleteResource(RSS_CACHE_KIND, feed.id, { sourceKey: feed.url });
  }
}

export function createRssNewsCapability(
  feedsOrGetter: RssFeedConfig[] | (() => RssFeedConfig[] | { feeds: RssFeedConfig[]; error?: string }),
  options: RssNewsCapabilityOptions = {},
): NewsCapability {
  const fetchText = options.fetchText ?? ((url: string) => rssClient.fetch(url));
  const getFeeds = () => {
    const selection = Array.isArray(feedsOrGetter) ? feedsOrGetter : feedsOrGetter();
    return Array.isArray(selection) ? { feeds: selection } : selection;
  };

  async function fetchFeed(feed: RssFeedConfig): Promise<{ articles: MarketNewsItem[]; failed: boolean }> {
    const freshCache = readFeedCache(options.persistence, feed);
    if (freshCache) return { articles: freshCache, failed: false };

    try {
      const resp = await fetchText(feed.url);
      if (!resp.ok) throw new Error("Feed request failed.");
      const articles = parseRssFeedDocument(await resp.text(), feed)
        .map((item) => enrichNewsItem(item, feed.authority, options.knownTickers));
      writeFeedCache(options.persistence, feed, articles);
      return { articles, failed: false };
    } catch {
      return { articles: readFeedCache(options.persistence, feed, { allowExpired: true }) ?? [], failed: true };
    }
  }

  async function fetchPage(query: NewsQuery) {
    if (!supportsQuery(query)) return { articles: [] };
    const selection = getFeeds();
    if (selection.error) return { articles: [], error: selection.error };
    const feeds = selection.feeds.filter((feed) => feed.enabled);
    const results = await Promise.all(feeds.map(fetchFeed));
    const failed = results.filter((result) => result.failed).length;
    return {
      articles: results.flatMap((result) => result.articles),
      error: failed ? `${failed} of ${feeds.length} RSS feeds unavailable.` : null,
    };
  }

  return newsProvider({
    id: "rss",
    name: "RSS Feeds",
    priority: 2000,
    provider: {
      supports: supportsQuery,
      getCachedNews(query: NewsQuery): MarketNewsItem[] {
        if (!supportsQuery(query)) return [];
        const selection = getFeeds();
        if (selection.error) return [];
        const enabledFeeds = selection.feeds.filter((feed) => feed.enabled);
        return enabledFeeds.flatMap((feed) => readFeedCache(options.persistence, feed, { allowExpired: true }) ?? []);
      },
      fetchNewsPage: fetchPage,
      async fetchNews(query: NewsQuery): Promise<MarketNewsItem[]> {
        const error = supportsQuery(query) ? getFeeds().error : undefined;
        if (error) throw new Error(error);
        return (await fetchPage(query)).articles;
      },
    },
  });
}
