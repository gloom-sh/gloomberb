import { describe, expect, test } from "bun:test";
import { ApiRequestError } from "../../../api-client/errors";
import type { CloudNewsListResponse, CloudNewsPayload } from "../../../api-client";
import { NewsService } from "../../../news/aggregator";
import type { NewsArticle, NewsPage, NewsQuery } from "../../../news/types";
import { createDesktopNewsSource, type BackendNews } from "./news-source";

function makeCloudPayload(overrides: Partial<CloudNewsPayload> & Pick<CloudNewsPayload, "id" | "headline" | "primaryUrl">): CloudNewsPayload {
  const iso = overrides.firstPublishedAt ?? "2026-06-10T12:00:00.000Z";
  return {
    id: overrides.id,
    headline: overrides.headline,
    primaryUrl: overrides.primaryUrl,
    primarySource: overrides.primarySource ?? "reuters",
    primaryPublisher: overrides.primaryPublisher ?? "Reuters",
    summary: overrides.summary ?? "Cloud summary",
    firstPublishedAt: iso,
    lastPublishedAt: overrides.lastPublishedAt ?? iso,
    firstSeenAt: overrides.firstSeenAt ?? iso,
    lastSeenAt: overrides.lastSeenAt ?? iso,
    topic: overrides.topic ?? "general",
    topics: overrides.topics ?? ["general"],
    sectors: overrides.sectors ?? [],
    tickerLinks: overrides.tickerLinks ?? [],
    scores: overrides.scores ?? { importance: 60, urgency: 10, marketImpact: 50, novelty: 40, confidence: 90 },
    flags: overrides.flags ?? { breaking: false, developing: false },
    sourceCount: overrides.sourceCount ?? 1,
    items: overrides.items ?? [{
      id: `${overrides.id}:item`,
      sourceKey: "reuters",
      sourceName: "Reuters",
      title: overrides.headline,
      summary: "Cloud story item",
      url: overrides.primaryUrl,
      publishedAt: iso,
      hasArticleText: true,
    }],
  };
}

function makeRssArticle(overrides: Partial<NewsArticle> & Pick<NewsArticle, "id" | "title" | "url">): NewsArticle {
  return {
    id: overrides.id,
    title: overrides.title,
    url: overrides.url,
    source: overrides.source ?? "Custom RSS",
    publishedAt: overrides.publishedAt ?? new Date("2026-06-10T12:30:00.000Z"),
    summary: overrides.summary,
    topic: overrides.topic ?? "tech",
    topics: overrides.topics ?? ["tech"],
    sectors: overrides.sectors ?? [],
    categories: overrides.categories ?? ["tech"],
    tickers: overrides.tickers ?? [],
    scores: overrides.scores ?? { importance: 40, urgency: 0, marketImpact: 40, novelty: 0, confidence: 0 },
    importance: overrides.importance ?? 40,
    isBreaking: overrides.isBreaking ?? false,
    isDeveloping: overrides.isDeveloping ?? false,
  };
}

function makeClient(handlers: {
  getCloudNews?: (params: Record<string, unknown>) => Promise<CloudNewsListResponse>;
  getCloudNewsStory?: (storyId: string) => Promise<CloudNewsPayload>;
  searchCloudNews?: (query: string, limit?: number, topics?: string[]) => Promise<CloudNewsListResponse>;
  hasSessionCredential?: () => boolean;
}) {
  return {
    getCloudNews: (handlers.getCloudNews ?? (async () => ({ items: [], nextCursor: null }))) as never,
    getCloudNewsStory: (handlers.getCloudNewsStory ?? (async () => { throw new Error("not found"); })) as never,
    searchCloudNews: (handlers.searchCloudNews ?? (async () => ({ items: [], nextCursor: null }))) as never,
    hasSessionCredential: handlers.hasSessionCredential ?? (() => true),
  };
}

function makeBackend(overrides: Partial<BackendNews> = {}): BackendNews {
  return {
    id: "desktop-backend",
    name: "Gloom Backend",
    getNews: overrides.getNews ?? (async () => []),
    getNewsPage: overrides.getNewsPage ?? (async () => ({ articles: [], nextCursor: null, access: null })),
    ...(overrides.getLocalNewsPage ? { getLocalNewsPage: overrides.getLocalNewsPage } : {}),
  };
}

describe("createDesktopNewsSource", () => {
  test("merges Cloud and RSS stories newest-first, dedupes shared URLs keeping Cloud detail id, and preserves cursor", async () => {
    const sharedUrl = "https://example.com/shared-story";
    const cloudOlder = makeCloudPayload({
      id: "cloud-1",
      headline: "Cloud Story Older",
      primaryUrl: "https://example.com/cloud-1",
      firstPublishedAt: "2026-06-10T11:00:00.000Z",
    });
    const cloudShared = makeCloudPayload({
      id: "cloud-shared",
      headline: "Shared Story From Cloud",
      primaryUrl: sharedUrl,
      firstPublishedAt: "2026-06-10T12:00:00.000Z",
      scores: { importance: 50, urgency: 0, marketImpact: 50, novelty: 0, confidence: 90 },
    });
    const rssNewest = makeRssArticle({
      id: "rss-custom-1",
      title: "Custom RSS Headline",
      url: "https://myblog.example/post-1",
      source: "My Blog",
      publishedAt: new Date("2026-06-10T13:00:00.000Z"),
    });
    const rssDuplicate = makeRssArticle({
      id: "rss-dup-hash",
      title: "Shared Story From RSS",
      url: `${sharedUrl}/`,
      source: "CNBC",
      publishedAt: new Date("2026-06-10T12:05:00.000Z"),
      importance: 75,
    });

    const source = createDesktopNewsSource(
      makeBackend({
        getNewsPage: async () => ({
          articles: [rssNewest, rssDuplicate],
          nextCursor: null,
          access: null,
        }),
      }),
      makeClient({
        getCloudNews: async () => ({
          items: [cloudOlder, cloudShared],
          nextCursor: "cloud-cursor-2",
          access: "realtime",
        }),
      }),
    );

    const page = await source.provider.fetchNewsPage!({ feed: "latest", limit: 50 });

    expect(page.articles.map((article) => article.id)).toEqual([
      "rss-custom-1",
      "cloud-shared",
      "cloud-1",
    ]);
    expect(page.articles[0]!.source).toBe("My Blog");
    // Shared URL keeps Cloud's detail-capable id and story items.
    expect(page.articles[1]!.items).toHaveLength(1);
    expect(page.nextCursor).toBe("cloud-cursor-2");
    expect(page.access).toBe("realtime");
    expect(page.error).toBeNull();
  });

  test("returns RSS stories and reports partial failure when Cloud fails", async () => {
    const rssStory = makeRssArticle({
      id: "rss-only-1",
      title: "Local Feed Story",
      url: "https://feed.example/story-1",
      source: "Independent Feed",
    });

    const source = createDesktopNewsSource(
      makeBackend({
        getNewsPage: async () => ({
          articles: [rssStory],
          nextCursor: null,
          access: null,
        }),
      }),
      makeClient({
        getCloudNews: async () => {
          throw new Error("Cloud unreachable");
        },
      }),
    );

    const page = await source.provider.fetchNewsPage!({ feed: "latest" });

    expect(page.articles.map((article) => article.id)).toEqual(["rss-only-1"]);
    expect(page.error).toBe("1 of 2 news sources unavailable.");
  });

  test("keeps Cloud stories and surfaces error when an RSS feed fails partially or completely", async () => {
    const cloudStory = makeCloudPayload({
      id: "cloud-ok",
      headline: "Cloud Still Working",
      primaryUrl: "https://example.com/cloud-ok",
      firstPublishedAt: "2026-06-10T12:00:00.000Z",
    });
    const workingRss = makeRssArticle({
      id: "rss-ok",
      title: "Working RSS Feed",
      url: "https://good.example/story",
      publishedAt: new Date("2026-06-10T12:15:00.000Z"),
    });

    // Partial RSS failure: 1 feed failed while another succeeded.
    const partialSource = createDesktopNewsSource(
      makeBackend({
        getNewsPage: async () => ({
          articles: [workingRss],
          error: "1 of 2 RSS feeds unavailable.",
          nextCursor: null,
          access: null,
        }),
      }),
      makeClient({
        getCloudNews: async () => ({
          items: [cloudStory],
          nextCursor: "c-next",
          access: "realtime",
        }),
      }),
    );

    const partialPage = await partialSource.provider.fetchNewsPage!({ feed: "latest" });
    expect(partialPage.articles.map((article) => article.id)).toEqual(["rss-ok", "cloud-ok"]);
    expect(partialPage.nextCursor).toBe("c-next");
    expect(partialPage.error).toBe("1 of 2 RSS feeds unavailable.");

    // Backend/RSS rejection: Cloud stories still render alongside the partial-failure notice.
    const failingBackendSource = createDesktopNewsSource(
      makeBackend({
        getNewsPage: async () => {
          throw new Error("RSS backend timeout");
        },
      }),
      makeClient({
        getCloudNews: async () => ({
          items: [cloudStory],
          nextCursor: "c-next",
          access: "realtime",
        }),
      }),
    );

    const cloudOnlyPage = await failingBackendSource.provider.fetchNewsPage!({ feed: "latest" });
    expect(cloudOnlyPage.articles.map((article) => article.id)).toEqual(["cloud-ok"]);
    expect(cloudOnlyPage.nextCursor).toBe("c-next");
    expect(cloudOnlyPage.error).toBe("1 of 2 news sources unavailable.");
  });

  test("rejects when both Cloud and backend fail, preserving permanent client errors", async () => {
    const source = createDesktopNewsSource(
      makeBackend({
        getNewsPage: async () => {
          throw new Error("Backend down");
        },
      }),
      makeClient({
        getCloudNews: async () => {
          throw new ApiRequestError("Forbidden", 403);
        },
      }),
    );

    await expect(source.provider.fetchNewsPage!({ feed: "latest" })).rejects.toBeInstanceOf(ApiRequestError);
  });

  test("ranked feeds keep service order through deduplication and paging and retire superseded rows on refresh", async () => {
    const story = (id: string, hour: number) => makeCloudPayload({
      id, headline: id, primaryUrl: `https://cloud.example/${id}`,
      firstPublishedAt: `2026-06-10T${hour}:00:00.000Z`,
      flags: { breaking: true, developing: false },
    });
    const lead = story("decision", 10);
    const fresh = story("newer", 12);
    const tail = story("page-two", 11);
    for (const feed of ["top", "breaking", "ticker"] as const) {
      let items = [lead, fresh];
      const service = new NewsService();
      const query: NewsQuery = { feed, limit: 2, ...(feed === "ticker" ? { ticker: "AAPL" } : {}) };
      service.register(createDesktopNewsSource(makeBackend(), makeClient({
        getCloudNews: async ({ cursor }) => cursor
          ? { items: [fresh, tail], nextCursor: null }
          : { items, nextCursor: items.length ? "next" : null },
      })));
      const ids = () => service.getQueryState(query).articles.map((item) => item.id);
      await service.load(query);
      expect(ids()).toEqual(["decision", "newer"]);
      await service.loadMoreAndWait(query);
      expect(ids()).toEqual(["decision", "newer", "page-two"]);
      items = [fresh];
      await service.load(query);
      expect(ids()).toEqual(["newer", "page-two"]);
      items = [];
      await service.load(query);
      expect(ids()).toEqual([]);
    }
  });

  test("uses Cloud paging cursor on loadMore without re-querying RSS", async () => {
    const backendQueries: NewsQuery[] = [];
    const cloudCursors: Array<string | undefined> = [];

    const source = createDesktopNewsSource(
      makeBackend({
        getLocalNewsPage: async (query) => {
          backendQueries.push(query);
          return {
            articles: [makeRssArticle({
              id: "rss-p1",
              title: "RSS Item",
              url: "https://rss.example/1",
              publishedAt: new Date("2026-06-10T12:45:00.000Z"),
            })],
            nextCursor: null,
            access: null,
          };
        },
      }),
      makeClient({
        getCloudNews: async (params) => {
          const cursor = params.cursor as string | undefined;
          cloudCursors.push(cursor);
          if (!cursor) {
            return {
              items: [makeCloudPayload({
                id: "cloud-p1",
                headline: "Cloud Page 1",
                primaryUrl: "https://cloud.example/p1",
                firstPublishedAt: "2026-06-10T12:00:00.000Z",
              })],
              nextCursor: "cursor-page-2",
              access: "realtime",
            };
          }
          return {
            items: [makeCloudPayload({
              id: "cloud-p2",
              headline: "Cloud Page 2",
              primaryUrl: "https://cloud.example/p2",
              firstPublishedAt: "2026-06-10T10:00:00.000Z",
            })],
            nextCursor: "cursor-page-3",
            access: "realtime",
          };
        },
      }),
    );

    const newsService = new NewsService();
    newsService.register(source);
    const page1 = await newsService.load({ feed: "latest", limit: 50 });
    expect(page1.articles.map((article) => article.id)).toEqual(["rss-p1", "cloud-p1"]);
    expect(page1.nextCursor).toBe("cursor-page-2");
    expect(backendQueries).toHaveLength(1);

    await newsService.loadMoreAndWait({ feed: "latest", limit: 50 });
    const afterMore = newsService.getQueryState({ feed: "latest", limit: 50 });
    expect(afterMore.articles.map((article) => article.id)).toEqual(["rss-p1", "cloud-p1", "cloud-p2"]);
    expect(afterMore.nextCursor).toBe("cursor-page-3");
    expect(cloudCursors).toEqual([undefined, "cursor-page-2"]);
    // Cursor pages skip RSS just like the terminal aggregate.
    expect(backendQueries).toHaveLength(1);
  });

  test("handles ticker-filtered queries like the terminal aggregate", async () => {
    let backendCalls = 0;
    const source = createDesktopNewsSource(
      makeBackend({
        getLocalNewsPage: async () => {
          backendCalls += 1;
          return {
            articles: [makeRssArticle({
              id: "rss-unrelated",
              title: "General RSS Story",
              url: "https://rss.example/general",
            })],
            nextCursor: null,
            access: null,
          };
        },
      }),
      makeClient({
        getCloudNews: async () => ({
          items: [makeCloudPayload({
            id: "aapl-1",
            headline: "Apple launches product",
            primaryUrl: "https://example.com/aapl-1",
            tickerLinks: [{ symbol: "AAPL", exchange: "NASDAQ", canonicalTicker: "AAPL:NASDAQ" }],
          })],
          nextCursor: "aapl-cursor-2",
          access: "realtime",
        }),
      }),
    );

    const page = await source.provider.fetchNewsPage!({ feed: "ticker", ticker: "AAPL", limit: 50 });
    expect(page.articles.map((article) => article.id)).toEqual(["aapl-1"]);
    expect(page.nextCursor).toBe("aapl-cursor-2");
    expect(backendCalls).toBe(0);
  });

  test("reads only backend feeds when Gloom Cloud is disabled", async () => {
    let cloudCalls = 0;
    const rssPage: NewsPage = {
      articles: [makeRssArticle({
        id: "rss-only",
        title: "Offline RSS Story",
        url: "https://rss.example/offline",
      })],
      nextCursor: null,
      access: null,
    };

    const source = createDesktopNewsSource(
      makeBackend({ getLocalNewsPage: async () => rssPage }),
      makeClient({
        getCloudNews: async () => {
          cloudCalls += 1;
          return { items: [], nextCursor: null };
        },
      }),
      { isCloudEnabled: () => false },
    );

    const page = await source.provider.fetchNewsPage!({ feed: "latest" });
    expect(cloudCalls).toBe(0);
    expect(page.articles.map((article) => article.id)).toEqual(["rss-only"]);
  });
});

test("display requests identify the Cloud presentation, never local UUIDs or RSS headlines merged by URL", async () => {
  const { cloudStoryOrigin } = await import("../../../news/story-id");
  const id = "e1aae6b9-69af-4d08-857d-095de1740001";
  const item = makeCloudPayload({ id, headline: "Reported", primaryUrl: "https://example.com/market" });
  const cloud = makeClient({ getCloudNews: async () => ({ items: [item], nextCursor: null }) });
  const source = createDesktopNewsSource(makeBackend(), cloud);
  const [original] = (await source.provider.fetchNewsPage!({ feed: "breaking" })).articles;
  expect(cloudStoryOrigin(original!)).toEqual({ id, title: "Reported", feed: "breaking" });
  expect(cloudStoryOrigin({ ...original!, title: "Corrected" })).toBeNull();
  item.headline = "Corrected";
  const [edited] = (await source.provider.fetchNewsPage!({ feed: "top" })).articles;
  expect(cloudStoryOrigin(edited!)).toEqual({ id, title: "Corrected", feed: "top" });
  item.topSpare = true;
  const [replacement] = (await source.provider.fetchNewsPage!({ feed: "top" })).articles;
  expect(cloudStoryOrigin(replacement!)).toEqual({ id, title: "Corrected", feed: "top", topSpare: true });
  expect(cloudStoryOrigin(edited!)?.topSpare).toBeUndefined();
  const local = makeRssArticle({ id: "bb4e607d-f439-464b-bddd-9db4148ae095", title: "Local", url: item.primaryUrl, importance: 99 });
  expect(cloudStoryOrigin(local)).toBeNull();
  const mixed = createDesktopNewsSource(makeBackend({
    getNewsPage: async () => ({ articles: [local], nextCursor: null }),
  }), cloud);
  const [row] = (await mixed.provider.fetchNewsPage!({ feed: "latest" })).articles;
  expect(row!.title).toBe("Local");
  expect(cloudStoryOrigin(row!)).toBeNull();
});
