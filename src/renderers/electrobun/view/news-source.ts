import { CloudOffError } from "../../../api-client/cloud-switch";
import { apiClient } from "../../../api-client";
import { isPermanentClientError } from "../../../api-client/errors";
import { newsProvider, type NewsCapability } from "../../../capabilities";
import {
  combineNewsAccess,
  dedupeNewsArticles,
  filterNewsArticlesForQuery,
  markDetailCapableArticle,
  normalizeNewsFeed,
  normalizeNewsQuery,
} from "../../../news/news-model";
import { cloudNewsReadArticles, mapCloudNewsArticle, readCloudNews } from "../../../sources/gloomberb-cloud/news";
import type { NewsArticle, NewsPage, NewsQuery } from "../../../news/types";
import { predictionMarketListing } from "../../../tickers/prediction-listing";
import { readCompanyFrom } from "../../../types/company-from";

export interface BackendNews {
  id: string;
  name: string;
  getNews(query: NewsQuery): Promise<NewsArticle[]>;
  getNewsPage(query: NewsQuery): Promise<NewsPage>;
  /**
   * Optional non-Cloud backend news read (RSS and external news plugins), so the desktop view does
   * not issue a duplicate Cloud request. Returns null when no remaining source supports `query`.
   */
  getLocalNewsPage?(query: NewsQuery): Promise<NewsPage | null>;
}

export interface DesktopNewsSourceOptions {
  /** Whether Gloom Cloud news is enabled in config (defaults to true). */
  isCloudEnabled?: () => boolean;
}

type CloudNewsClient = Pick<typeof apiClient, "getCloudNews" | "getCloudNewsStory" | "searchCloudNews">
  & Partial<Pick<typeof apiClient, "hasSessionCredential">>;

const EMPTY_NEWS_PAGE: NewsPage = {
  articles: [],
  nextCursor: null,
  access: null,
  companyFrom: null,
};

/** Marks Cloud stories detail-capable before deduping against RSS items that share a URL. */
const CLOUD_DETAIL_SOURCE = newsProvider({
  id: "gloomberb-cloud",
  name: "Gloom Cloud",
  provider: {
    fetchNews: async () => [],
    fetchNewsStory: async () => null,
  },
});

async function fetchCloudPage(client: CloudNewsClient, query: NewsQuery): Promise<NewsPage> {
  const read = await readCloudNews(client, query);
  return {
    articles: cloudNewsReadArticles(read, query.ticker)
      .map((article) => markDetailCapableArticle(CLOUD_DETAIL_SOURCE, article)),
    nextCursor: read.nextCursor ?? null,
    access: read.access ?? null,
    companyFrom: readCompanyFrom(read.companyFrom),
  };
}

function partialFailureError(backendError: string | null | undefined, includeSourceGap: boolean): string | null {
  const alreadyReportsGap = !!backendError && /news sources unavailable/i.test(backendError);
  return [
    includeSourceGap && !alreadyReportsGap ? "1 of 2 news sources unavailable." : null,
    backendError,
  ].filter(Boolean).join(" ") || null;
}

/**
 * The view's news source: merges Gloom Cloud news (read with the view's live session) with
 * backend news sources (RSS and external plugins) using the same ordering, dedupe, paging and
 * ticker-query rules as the terminal aggregate.
 */
export function createDesktopNewsSource(
  backend: BackendNews,
  client: CloudNewsClient = apiClient,
  options: DesktopNewsSourceOptions = {},
): NewsCapability {
  const readBackendPage = (query: NewsQuery): Promise<NewsPage | null> => (
    backend.getLocalNewsPage ? backend.getLocalNewsPage(query) : backend.getNewsPage(query)
  );

  async function fetchTickerPage(query: NewsQuery, normalized: NewsQuery): Promise<NewsPage> {
    const cloudSupported = !!normalized.ticker && !predictionMarketListing(normalized.ticker, normalized.exchange);
    if (!cloudSupported) {
      return (await readBackendPage(query)) ?? EMPTY_NEWS_PAGE;
    }

    try {
      const cloudPage = await fetchCloudPage(client, query);
      if (cloudPage.articles.length > 0 || normalized.cursor) return cloudPage;
      try {
        const backendPage = await readBackendPage(query);
        if (backendPage && backendPage.articles.length > 0) return backendPage;
      } catch {
        // Intentional ignore: keep Cloud's empty ticker response when fallback sources fail.
      }
      return cloudPage;
    } catch (cloudError) {
      try {
        const backendPage = await readBackendPage(query);
        if (backendPage) return backendPage;
      } catch {
        // Rethrow the Cloud error below so permanent client errors stay classified as denied.
      }
      throw cloudError;
    }
  }

  async function fetchCursorPage(query: NewsQuery): Promise<NewsPage> {
    try {
      return await fetchCloudPage(client, query);
    } catch (cloudError) {
      try {
        const backendPage = await readBackendPage(query);
        if (backendPage) return backendPage;
      } catch {
        // Rethrow Cloud's error when no fallback source can serve the cursor page.
      }
      throw cloudError;
    }
  }

  async function fetchMergedPage(query: NewsQuery, normalized: NewsQuery): Promise<NewsPage> {
    const [cloudResult, backendResult] = await Promise.allSettled([
      fetchCloudPage(client, query),
      readBackendPage(query),
    ]);

    const cloudPage = cloudResult.status === "fulfilled" ? cloudResult.value : null;
    const backendPage = backendResult.status === "fulfilled" ? backendResult.value : null;
    const cloudFailed = cloudResult.status === "rejected";
    const backendFailed = backendResult.status === "rejected";

    if (cloudFailed && (backendFailed || !backendPage)) {
      if (isPermanentClientError(cloudResult.reason) || cloudResult.reason instanceof CloudOffError) throw cloudResult.reason;
      throw new Error("News sources unavailable.");
    }

    if (cloudPage && !backendPage && !backendFailed) {
      return cloudPage;
    }

    if (cloudPage && backendFailed) {
      return {
        articles: filterNewsArticlesForQuery(dedupeNewsArticles(cloudPage.articles, normalized), normalized),
        nextCursor: cloudPage.nextCursor ?? null,
        access: cloudPage.access ?? null,
        companyFrom: cloudPage.companyFrom ?? null,
        error: "1 of 2 news sources unavailable.",
      };
    }

    if (!cloudPage && backendPage) {
      return {
        articles: filterNewsArticlesForQuery(dedupeNewsArticles(backendPage.articles, normalized), normalized),
        nextCursor: backendPage.nextCursor ?? null,
        access: backendPage.access ?? null,
        companyFrom: backendPage.companyFrom ?? null,
        error: partialFailureError(backendPage.error, true),
      };
    }

    const mergedArticles = filterNewsArticlesForQuery(
      dedupeNewsArticles([...cloudPage!.articles, ...backendPage!.articles], normalized),
      normalized,
    );
    return {
      articles: mergedArticles,
      nextCursor: cloudPage!.nextCursor ?? backendPage!.nextCursor ?? null,
      access: combineNewsAccess([cloudPage!.access, backendPage!.access]),
      companyFrom: cloudPage!.companyFrom ?? backendPage!.companyFrom ?? null,
      error: backendPage!.error ?? null,
    };
  }

  return newsProvider({
    id: backend.id,
    name: backend.name,
    priority: 0,
    provider: {
      fetchNews: (query) => backend.getNews(query),
      fetchNewsPage: async (query) => {
        const normalized = normalizeNewsQuery(query);
        if (options.isCloudEnabled?.() === false) {
          return (await readBackendPage(query)) ?? EMPTY_NEWS_PAGE;
        }
        if (normalizeNewsFeed(normalized) === "ticker") {
          return fetchTickerPage(query, normalized);
        }
        if (normalized.cursor) {
          return fetchCursorPage(query);
        }
        return fetchMergedPage(query, normalized);
      },
      fetchNewsStory: async (storyId) => mapCloudNewsArticle(await client.getCloudNewsStory(storyId)),
    },
  });
}
