import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement, useCallback, useEffect, useMemo, useState } from "react";
import { AppPersistence } from "../../../../../data/app-persistence";
import { TickerRepository } from "../../../../../data/ticker-repository";
import { getLanguage, setLanguage } from "../../../../../i18n";
import type { NewsArticle } from "../../../../../news/types";
import { filterNewsArticles } from "./filter-articles";
import { newsCategories, newsLabel } from "./news-labels";
import { createLoadedStorySearchProvider } from "./news/command-bar-search";
import { meetsMinQueryLength } from "../../../../../components/command-bar/routes/root/search-providers";
import { NewsService } from "../../../../../news/aggregator";
import { cloudNewsSnapshotScope } from "../../../../../news/cloud-session";
import { getSharedNewsService, setSharedNewsService } from "../../../../../news/hooks";
import { createPluginPersistence } from "../../../../plugin-persistence";
import { PluginRegistry } from "../../../../registry";
import { createOpenTuiTestHarness } from "../../../../../renderers/opentui/test-utils";
import { appReducer, createInitialState, type AppAction, type AppState } from "../../../../../state/app/context";
import { createTestDataProvider } from "../../../../../test-support/data-provider";
import { createTestPaneConfig, TestPaneProvider } from "../../../../../test-support/pane";
import { createTestPluginRuntime } from "../../../../../test-support/plugin-runtime";
import { createPaneInstance, type AppConfig } from "../../../../../types/config";
import type { PluginConfigState } from "../../../../../types/plugin";
import { newsPlugin } from "../index";
import { DEFAULT_FEEDS } from "./default-feeds";
import {
  addUserNewsFeed,
  deleteUserNewsFeed,
  getEnabledNewsFeeds,
  listManagedNewsFeeds,
  loadNewsFeedSettings,
  newsFeedSnapshotSuffix,
  parseNewsFeedSettings,
  setNewsFeedEnabled,
  toggleNewsFeedEnabled,
  updateUserNewsFeed,
} from "./feed-config";
import { parseRssFeedDocument, type RssFeedConfig } from "./rss/parser";
import { createRssNewsCapability } from "./rss/source";

function createMemoryConfigState(initial: Record<string, unknown> = {}): PluginConfigState & { dump(): Record<string, unknown> } {
  const store = new Map<string, unknown>(Object.entries(initial));
  return {
    get<T = unknown>(key: string): T | null {
      return (store.has(key) ? store.get(key) : null) as T | null;
    },
    async set(key: string, value: unknown): Promise<void> {
      store.set(key, value);
    },
    async delete(key: string): Promise<void> {
      store.delete(key);
    },
    keys(): string[] {
      return [...store.keys()];
    },
    dump(): Record<string, unknown> {
      return Object.fromEntries(store.entries());
    },
  };
}

test("news filters accept localized labels alongside tickers and keep publisher text and category identifiers", () => {
  const article: NewsArticle = {
    id: "story", title: "Results", source: "Open", url: "", publishedAt: new Date("2026-12-15"),
    topic: "earnings", topics: ["earnings", "earn"], sectors: ["financials"],
    categories: ["earnings", "earn", "financials"], sentiment: "positive", tickers: ["ABC"],
    scores: { importance: 1, urgency: 1, marketImpact: 1, novelty: 1, confidence: 1 },
    importance: 1, isBreaking: false, isDeveloping: false,
  };
  const language = getLanguage();
  try {
    setLanguage("zh-CN");
    expect(newsCategories(article.categories)).toEqual(["财报", "金融"]);
    expect(newsLabel("Open")).toBe("Open");
    expect(filterNewsArticles([article], "ABC 财报 正面")).toEqual([article]);
    expect(filterNewsArticles([article], "财报 负面")).toEqual([]);
    expect(filterNewsArticles([article], "open financials earnings")).toEqual([article]);
    expect(article.categories).toEqual(["earnings", "earn", "financials"]);
    setLanguage("en");
    expect(newsCategories(article.categories)).toEqual(["Earnings", "Earn", "Financials"]);
    expect(filterNewsArticles([article], "财报")).toEqual([]);
  } finally {
    setLanguage(language);
  }
});

test("signed-out command bar story search accepts 2-char Chinese queries without triggering on 2-char Latin queries", async () => {
  const articles: NewsArticle[] = [
    {
      id: "en-earnings", title: "Hormuz shipping outlook", source: "Wire", url: "", publishedAt: new Date("2026-12-15T12:00:00Z"),
      topic: "earnings", topics: ["earnings"], sectors: ["financials"],
      categories: ["earnings"], sentiment: "positive", tickers: ["AAPL"],
      scores: { importance: 1, urgency: 1, marketImpact: 1, novelty: 1, confidence: 1 },
      importance: 1, isBreaking: false, isDeveloping: false,
    },
    {
      id: "zh-headline", title: "苹果公布并购计划超预期", source: "Wire", url: "", publishedAt: new Date("2026-12-15T11:00:00Z"),
      topic: "m&a", topics: ["m&a"], sectors: ["technology"],
      categories: ["m&a"], sentiment: "neutral", tickers: ["AAPL"],
      scores: { importance: 1, urgency: 1, marketImpact: 1, novelty: 1, confidence: 1 },
      importance: 1, isBreaking: false, isDeveloping: false,
    },
    {
      id: "author-story", title: "Author notes shortage", source: "Wire", url: "", publishedAt: new Date("2026-12-15T10:00:00Z"),
      topic: "macro", topics: ["macro"], sectors: [],
      categories: ["macro"], sentiment: "neutral", tickers: [],
      scores: { importance: 1, urgency: 1, marketImpact: 1, novelty: 1, confidence: 1 },
      importance: 1, isBreaking: false, isDeveloping: false,
    },
  ];
  const fakeService = {
    getQueryState: () => ({ articles }),
    listArticles: () => articles,
  } as unknown as NewsService;
  let signedIn = false;
  const provider = createLoadedStorySearchProvider(
    { createPaneFromTemplate: () => {} },
    { getService: () => fakeService, isSignedIn: () => signedIn, now: () => Date.parse("2026-12-15T12:30:00Z") },
  );
  const controller = new AbortController();
  const context = { activeTicker: null, activeCollectionId: null };
  const language = getLanguage();
  try {
    setLanguage("zh-CN");
    // 2-char Chinese triggers provider; 2-char Latin and 1-char Chinese do not.
    expect(meetsMinQueryLength(provider, "财报")).toBe(true);
    expect(meetsMinQueryLength(provider, "并购")).toBe(true);
    expect(meetsMinQueryLength(provider, "ge")).toBe(false);
    expect(meetsMinQueryLength(provider, "财")).toBe(false);
    expect(meetsMinQueryLength({ ...provider, minQueryLength: 4 }, "财报")).toBe(false);

    // 2-char Chinese matches translated labels and substrings inside unspaced Chinese headlines.
    expect((await provider.provide("财报", context, controller.signal)).map((r) => r.id)).toEqual(["en-earnings"]);
    expect((await provider.provide("并购", context, controller.signal)).map((r) => r.id)).toEqual(["zh-headline"]);
    expect((await provider.provide("计划", context, controller.signal)).map((r) => r.id)).toEqual(["zh-headline"]);

    // 2-char Latin returns empty; 3-char Latin keeps prefix-only matching ("hor" finds Hormuz, not author/shortage).
    expect(await provider.provide("ge", context, controller.signal)).toEqual([]);
    expect((await provider.provide("hor", context, controller.signal)).map((r) => r.id)).toEqual(["en-earnings"]);

    // Signed-in users use cloud corpus search, so local story provider stays silent.
    signedIn = true;
    expect(await provider.provide("财报", context, controller.signal)).toEqual([]);
  } finally {
    setLanguage(language);
  }
});

describe("news feed settings persistence", () => {
  test("lists default and user feeds, adds, edits in place, toggles, and deletes user feeds", async () => {
    const configState = createMemoryConfigState();

    const added = await addUserNewsFeed(configState, {
      url: "https://custom.example/rss.xml",
      name: "Custom Wire",
      category: "tech",
    });
    const second = await addUserNewsFeed(configState, {
      url: "https://macro.example/atom.xml",
      name: "Macro Notes",
      category: "macro",
    });

    const listed = listManagedNewsFeeds(loadNewsFeedSettings(configState));
    expect(listed.slice(0, 2).map((entry) => ({ id: entry.id, kind: entry.kind, enabled: entry.enabled }))).toEqual([
      { id: added.id, kind: "user", enabled: true },
      { id: second.id, kind: "user", enabled: true },
    ]);
    expect(listed.slice(2).map((entry) => entry.id)).toEqual(DEFAULT_FEEDS.map((feed) => feed.id));

    // Edit preserves id, ordering, and enabled state.
    const edited = await updateUserNewsFeed(configState, added.id, {
      url: "https://custom.example/v2/feed.xml",
      name: "Custom Tech Wire",
      category: "finance",
    });
    expect(edited.id).toBe(added.id);
    expect(edited.url).toBe("https://custom.example/v2/feed.xml");
    expect(edited.name).toBe("Custom Tech Wire");
    expect(edited.category).toBe("finance");
    expect(edited.enabled).toBe(true);
    expect(loadNewsFeedSettings(configState).userFeeds.map((feed) => feed.id)).toEqual([added.id, second.id]);

    // Toggle user feed off and back on.
    const disabledUser = await toggleNewsFeedEnabled(configState, added.id);
    expect(disabledUser).toEqual({ id: added.id, kind: "user", enabled: false });
    expect(getEnabledNewsFeeds(loadNewsFeedSettings(configState)).some((feed) => feed.id === added.id)).toBe(false);
    expect(configState.dump().disabledDefaultFeedIds).toEqual([]);

    const reenabledUser = await setNewsFeedEnabled(configState, added.id, true);
    expect(reenabledUser).toEqual({ id: added.id, kind: "user", enabled: true });
    expect(getEnabledNewsFeeds(loadNewsFeedSettings(configState)).some((feed) => feed.id === added.id)).toBe(true);

    // Delete user feed.
    expect(await deleteUserNewsFeed(configState, added.id)).toBe(true);
    expect(await deleteUserNewsFeed(configState, added.id)).toBe(false);
    expect(loadNewsFeedSettings(configState).userFeeds.map((feed) => feed.id)).toEqual([second.id]);
    expect(getEnabledNewsFeeds(loadNewsFeedSettings(configState)).some((feed) => feed.id === added.id)).toBe(false);
  });

  test("ships with no bundled default RSS feeds and migrates retired default opt-outs cleanly", () => {
    expect(DEFAULT_FEEDS).toEqual([]);
    const fresh = loadNewsFeedSettings(createMemoryConfigState());
    expect(getEnabledNewsFeeds(fresh)).toEqual([]);
    expect(listManagedNewsFeeds(fresh)).toEqual([]);

    const retired = parseNewsFeedSettings([], ["default-cnbc-top", "default-marketwatch-top", "default-gloom-news"]);
    expect(retired.disabledDefaultFeedIds).toEqual([]);
    expect(retired.needsMigration).toBe(true);
  });

  test("rejects invalid edits and preserves unreadable settings without overwriting", async () => {
    const configState = createMemoryConfigState();
    const feed = await addUserNewsFeed(configState, {
      url: "https://valid.example/rss",
      name: "Valid Feed",
    });

    await expect(updateUserNewsFeed(configState, feed.id, { url: "ftp://invalid.example/rss" })).rejects.toThrow("http(s)");
    await expect(updateUserNewsFeed(configState, feed.id, { name: "   " })).rejects.toThrow("required");
    await expect(updateUserNewsFeed(configState, "missing-id", { name: "Other" })).rejects.toThrow("not found");
    expect(loadNewsFeedSettings(configState).userFeeds).toEqual([feed]);

    const corrupted = createMemoryConfigState({ feeds: "{not-json" });
    await expect(setNewsFeedEnabled(corrupted, feed.id, false)).rejects.toThrow("Saved settings were kept");
    await expect(deleteUserNewsFeed(corrupted, "any")).rejects.toThrow("Saved settings were kept");
    expect(corrupted.dump().feeds).toBe("{not-json");
  });

  test("reloading the latest feed drops stories from a disabled or deleted RSS feed immediately", async () => {
    const configState = createMemoryConfigState({
      disabledDefaultFeedIds: DEFAULT_FEEDS.map((feed) => feed.id),
    });
    const added = await addUserNewsFeed(configState, {
      url: "https://custom.example/feed.xml",
      name: "Custom Desk",
      category: "tech",
    });

    const xml = `<?xml version="1.0"?>
      <rss version="2.0"><channel><title>Custom Desk</title>
        <item>
          <title>Custom Headline Live</title>
          <link>https://custom.example/story-1</link>
          <pubDate>Wed, 10 Jun 2026 12:00:00 GMT</pubDate>
        </item>
      </channel></rss>`;

    const rssCapability = createRssNewsCapability(
      () => {
        const settings = loadNewsFeedSettings(configState);
        return { feeds: getEnabledNewsFeeds(settings), error: settings.error };
      },
      {
        fetchText: async () => ({ ok: true, text: async () => xml }),
      },
    );

    const newsService = new NewsService();
    newsService.register(rssCapability);
    const loaded = await newsService.load({ feed: "latest", limit: 20 });
    expect(loaded.articles.map((article) => article.title)).toEqual(["Custom Headline Live"]);

    // Disable the custom feed and reload: stale articles must not linger.
    await setNewsFeedEnabled(configState, added.id, false);
    newsService.reloadFeed("latest");
    const afterDisable = await newsService.load({ feed: "latest", limit: 20 });
    expect(afterDisable.articles).toEqual([]);

    // Non-cloud local page excludes gloomberb-cloud and still sees RSS when re-enabled.
    await setNewsFeedEnabled(configState, added.id, true);
    const localPage = await newsService.fetchPageExcluding({ feed: "latest", limit: 20 }, ["gloomberb-cloud"]);
    expect(localPage?.articles.map((article) => article.title)).toEqual(["Custom Headline Live"]);
    // Non-latest queries have no non-cloud source here and return null.
    expect(await newsService.fetchPageExcluding({ feed: "top", limit: 20 }, ["gloomberb-cloud"])).toBeNull();
  });

  test("re-adding a feed after editing the original allocates a distinct id so both survive reload and act independently", async () => {
    const configState = createMemoryConfigState();

    const originalA = await addUserNewsFeed(configState, {
      url: "https://alpha.example/rss.xml",
      name: "Alpha Wire",
      category: "tech",
    });

    // Edit A -> B (retains A's original id).
    const editedB = await updateUserNewsFeed(configState, originalA.id, {
      url: "https://beta.example/rss.xml",
      name: "Beta Desk",
      category: "macro",
    });
    expect(editedB.id).toBe(originalA.id);

    // Re-add A: must allocate a distinct id instead of deleting B.
    const readdedA = await addUserNewsFeed(configState, {
      url: "https://alpha.example/rss.xml",
      name: "Alpha Wire",
      category: "tech",
    });
    expect(readdedA.id).not.toBe(editedB.id);

    // Simulate reload from persisted JSON values.
    const rawDump = JSON.parse(JSON.stringify(configState.dump())) as Record<string, unknown>;
    const reloadedState = createMemoryConfigState(rawDump);
    const reloaded = loadNewsFeedSettings(reloadedState);
    expect(reloaded.userFeeds.map((feed) => ({ id: feed.id, url: feed.url, name: feed.name }))).toEqual([
      { id: editedB.id, url: "https://beta.example/rss.xml", name: "Beta Desk" },
      { id: readdedA.id, url: "https://alpha.example/rss.xml", name: "Alpha Wire" },
    ]);

    // Re-adding A again while A still exists updates A without creating a duplicate or dropping B.
    const updatedA = await addUserNewsFeed(reloadedState, {
      url: "https://alpha.example/rss.xml",
      name: "Alpha Wire",
      category: "finance",
    });
    expect(updatedA.id).toBe(readdedA.id);
    expect(loadNewsFeedSettings(reloadedState).userFeeds).toHaveLength(2);

    // Toggle B independently of A.
    await toggleNewsFeedEnabled(reloadedState, editedB.id);
    expect(loadNewsFeedSettings(reloadedState).userFeeds.map((feed) => ({ id: feed.id, enabled: feed.enabled }))).toEqual([
      { id: editedB.id, enabled: false },
      { id: readdedA.id, enabled: true },
    ]);

    // Toggle A independently of B.
    await toggleNewsFeedEnabled(reloadedState, readdedA.id);
    await toggleNewsFeedEnabled(reloadedState, editedB.id);
    expect(loadNewsFeedSettings(reloadedState).userFeeds.map((feed) => ({ id: feed.id, enabled: feed.enabled }))).toEqual([
      { id: editedB.id, enabled: true },
      { id: readdedA.id, enabled: false },
    ]);

    // Delete B independently: A survives reload.
    expect(await deleteUserNewsFeed(reloadedState, editedB.id)).toBe(true);
    const afterDeleteB = parseNewsFeedSettings(reloadedState.get("feeds"), reloadedState.get("disabledDefaultFeedIds"));
    expect(afterDeleteB.userFeeds.map((feed) => feed.id)).toEqual([readdedA.id]);

    // Delete A independently.
    expect(await deleteUserNewsFeed(reloadedState, readdedA.id)).toBe(true);
    expect(loadNewsFeedSettings(reloadedState).userFeeds).toEqual([]);
  });
});

describe("RSS legacy cache compatibility", () => {
  const sampleXml = (title: string, extra = "") => `<?xml version="1.0"?>
    <rss version="2.0"><channel><title>Desk</title>
      <item>
        <title>${title}</title>
        <link>https://legacy.example/${encodeURIComponent(title)}</link>
        <pubDate>Wed, 10 Jun 2026 12:00:00 GMT</pubDate>
        ${extra}
      </item>
    </channel></rss>`;

  function seedLegacyV3Row(
    persistence: ReturnType<typeof createPluginPersistence>,
    feed: RssFeedConfig,
    title: string,
    cachePolicy: { staleMs: number; expireMs: number },
  ) {
    const parsed = parseRssFeedDocument(sampleXml(title), feed);
    persistence.setResource("rss-feed", feed.id, {
      items: parsed.map((item) => ({ ...item, publishedAt: item.publishedAt.toISOString() })),
    }, {
      sourceKey: feed.url,
      schemaVersion: 3,
      cachePolicy,
      provenance: { url: feed.url, name: feed.name },
    });
  }

  test("serves a fresh legacy v3 URL-only cache hit without a network request and migrates while preserving freshness", async () => {
    const appPersistence = new AppPersistence(":memory:");
    try {
      const persistence = createPluginPersistence(
        appPersistence.pluginState,
        appPersistence.resources,
        "plugin:news",
        "news",
      );
      const feed: RssFeedConfig = {
        id: "user-legacy-fresh",
        url: "https://legacy.example/fresh.xml",
        name: "Legacy Fresh Wire",
        category: "tech",
        authority: 50,
        enabled: true,
      };
      seedLegacyV3Row(persistence, feed, "Fresh Legacy Headline", {
        staleMs: 60_000,
        expireMs: 7 * 24 * 60 * 60 * 1000,
      });

      const originalStaleAt = persistence.getResource("rss-feed", feed.id, {
        sourceKey: feed.url,
        schemaVersion: 3,
      })!.staleAt;

      let fetchCalls = 0;
      const rss = createRssNewsCapability([feed], {
        persistence,
        fetchText: async () => {
          fetchCalls += 1;
          throw new Error("should not hit network for fresh legacy cache");
        },
      });

      const page = await rss.provider.fetchNewsPage!({ feed: "latest", limit: 20 });
      expect(fetchCalls).toBe(0);
      expect(page.error).toBeNull();
      expect(page.articles.map((article) => article.title)).toEqual(["Fresh Legacy Headline"]);

      // Legacy URL-only row was migrated to the metadata-scoped key without extending staleness.
      expect(persistence.getResource("rss-feed", feed.id, { sourceKey: feed.url, schemaVersion: 3, allowExpired: true })).toBeNull();
      const migrated = persistence.getResource("rss-feed", feed.id, {
        sourceKey: `${feed.url}|${feed.name}|${feed.category}`,
        schemaVersion: 3,
      });
      expect(migrated).not.toBeNull();
      expect(migrated!.stale).toBe(false);
      expect(migrated!.staleAt).toBeLessThanOrEqual(originalStaleAt + 50);
    } finally {
      appPersistence.close();
    }
  });

  test("falls back to a stale legacy v3 URL-only cache on network failure without marking it fresh", async () => {
    const appPersistence = new AppPersistence(":memory:");
    try {
      const persistence = createPluginPersistence(
        appPersistence.pluginState,
        appPersistence.resources,
        "plugin:news",
        "news",
      );
      const feed: RssFeedConfig = {
        id: "user-legacy-stale",
        url: "https://legacy.example/stale.xml",
        name: "Legacy Stale Wire",
        category: "macro",
        authority: 50,
        enabled: true,
      };
      seedLegacyV3Row(persistence, feed, "Offline Legacy Headline", {
        staleMs: -60_000,
        expireMs: 6 * 24 * 60 * 60 * 1000,
      });

      let fetchCalls = 0;
      const rss = createRssNewsCapability([feed], {
        persistence,
        fetchText: async () => {
          fetchCalls += 1;
          throw new Error("network unreachable");
        },
      });

      // First fetch (without prior getCachedNews) must hit the network and fall back on failure.
      const firstPage = await rss.provider.fetchNewsPage!({ feed: "latest", limit: 20 });
      expect(fetchCalls).toBe(1);
      expect(firstPage.error).toBe("1 of 1 RSS feeds unavailable.");
      expect(firstPage.articles.map((article) => article.title)).toEqual(["Offline Legacy Headline"]);

      // A second offline fetch must still try the network rather than treating the migrated row as fresh.
      const secondPage = await rss.provider.fetchNewsPage!({ feed: "latest", limit: 20 });
      expect(fetchCalls).toBe(2);
      expect(secondPage.error).toBe("1 of 1 RSS feeds unavailable.");
      expect(secondPage.articles.map((article) => article.title)).toEqual(["Offline Legacy Headline"]);

      // Startup cache seeding on another stale legacy feed also reads and preserves staleness.
      const seededFeed: RssFeedConfig = {
        id: "user-legacy-seeded-stale",
        url: "https://legacy.example/seeded-stale.xml",
        name: "Seeded Stale Wire",
        category: "macro",
        authority: 50,
        enabled: true,
      };
      seedLegacyV3Row(persistence, seededFeed, "Seeded Offline Headline", {
        staleMs: -60_000,
        expireMs: 6 * 24 * 60 * 60 * 1000,
      });
      let seededFetchCalls = 0;
      const seededRss = createRssNewsCapability([seededFeed], {
        persistence,
        fetchText: async () => {
          seededFetchCalls += 1;
          throw new Error("network unreachable");
        },
      });
      expect(seededRss.provider.getCachedNews!({ feed: "latest", limit: 20 }).map((article) => article.title))
        .toEqual(["Seeded Offline Headline"]);
      const seededPage = await seededRss.provider.fetchNewsPage!({ feed: "latest", limit: 20 });
      expect(seededFetchCalls).toBe(1);
      expect(seededPage.articles.map((article) => article.title)).toEqual(["Seeded Offline Headline"]);
    } finally {
      appPersistence.close();
    }
  });

  test("does not revive pre-edit legacy metadata after renaming or recategorizing a feed", async () => {
    const appPersistence = new AppPersistence(":memory:");
    try {
      const persistence = createPluginPersistence(
        appPersistence.pluginState,
        appPersistence.resources,
        "plugin:news",
        "news",
      );
      const configState = createMemoryConfigState();
      const added = await addUserNewsFeed(configState, {
        url: "https://legacy.example/edited.xml",
        name: "Before Edit",
        category: "general",
      });
      seedLegacyV3Row(persistence, added, "Old Metadata Story", {
        staleMs: 60_000,
        expireMs: 7 * 24 * 60 * 60 * 1000,
      });

      // Renaming directly must reject legacy cache (provenance.name mismatch).
      const renamedFeed: RssFeedConfig = { ...added, name: "After Rename" };
      let renameFetches = 0;
      const renamedRss = createRssNewsCapability([renamedFeed], {
        persistence,
        fetchText: async () => {
          renameFetches += 1;
          throw new Error("offline");
        },
      });
      const renamePage = await renamedRss.provider.fetchNewsPage!({ feed: "latest", limit: 20 });
      expect(renameFetches).toBe(1);
      expect(renamePage.articles).toEqual([]);

      // Recategorizing via updateUserNewsFeed must also reject legacy cache even with the same url/name.
      const recategorized = await updateUserNewsFeed(configState, added.id, { category: "energy" });
      let categoryFetches = 0;
      const recatRss = createRssNewsCapability([recategorized], {
        persistence,
        fetchText: async () => {
          categoryFetches += 1;
          throw new Error("offline");
        },
      });
      const recatPage = await recatRss.provider.fetchNewsPage!({ feed: "latest", limit: 20 });
      expect(categoryFetches).toBe(1);
      expect(recatPage.articles).toEqual([]);
      expect(recatRss.provider.getCachedNews!({ feed: "latest", limit: 20 })).toEqual([]);
    } finally {
      appPersistence.close();
    }
  });
});

describe("News Feed pane persisted snapshot invalidation", () => {
  const tui = createOpenTuiTestHarness();
  let previousService: NewsService | null = null;
  let activePersistence: AppPersistence | null = null;
  let activeRegistry: PluginRegistry | null = null;

  afterEach(() => {
    setSharedNewsService(previousService);
    previousService = null;
    activeRegistry?.destroy();
    activeRegistry = null;
    activePersistence?.close();
    activePersistence = null;
  });

  test("disabling or deleting the last custom feed clears its headlines from the News Feed pane and persisted snapshot", async () => {
    previousService = getSharedNewsService();
    const persistence = new AppPersistence(":memory:");
    activePersistence = persistence;
    const registry = new PluginRegistry(
      createTestDataProvider(),
      new TickerRepository(persistence.tickers),
      persistence,
    );
    activeRegistry = registry;

    const paneInstance = createPaneInstance("news-feed", { instanceId: "news-feed:test" });
    const initialConfig = createTestPaneConfig("/tmp/gloom-news-feed-pane-test", paneInstance);
    const disabledDefaultFeedIds = DEFAULT_FEEDS.map((feed) => feed.id);

    let currentConfig: AppConfig = {
      ...initialConfig,
      pluginConfig: {
        ...initialConfig.pluginConfig,
        news: {
          feeds: [],
          disabledDefaultFeedIds,
        },
      },
    };
    const configListeners = new Set<() => void>();
    const notifyConfig = () => {
      for (const listener of configListeners) listener();
    };

    const configState: PluginConfigState = {
      get<T = unknown>(key: string): T | null {
        const newsConfig = currentConfig.pluginConfig.news;
        return (newsConfig && key in newsConfig ? newsConfig[key] : null) as T | null;
      },
      async set(key: string, value: unknown): Promise<void> {
        currentConfig = {
          ...currentConfig,
          pluginConfig: {
            ...currentConfig.pluginConfig,
            news: {
              ...(currentConfig.pluginConfig.news ?? {}),
              [key]: value,
            },
          },
        };
        notifyConfig();
      },
      async delete(key: string): Promise<void> {
        const nextNews = { ...(currentConfig.pluginConfig.news ?? {}) };
        delete nextNews[key];
        currentConfig = {
          ...currentConfig,
          pluginConfig: {
            ...currentConfig.pluginConfig,
            news: nextNews,
          },
        };
        notifyConfig();
      },
      keys(): string[] {
        return Object.keys(currentConfig.pluginConfig.news ?? {});
      },
    };

    const customFeed = await addUserNewsFeed(configState, {
      url: "https://only-custom.example/feed.xml",
      name: "Only Custom Desk",
      category: "tech",
    });

    const xml = `<?xml version="1.0"?>
      <rss version="2.0"><channel><title>Only Custom Desk</title>
        <item>
          <title>Last Custom Feed Headline</title>
          <link>https://only-custom.example/story-1</link>
          <pubDate>Wed, 10 Jun 2026 12:00:00 GMT</pubDate>
        </item>
      </channel></rss>`;

    // Only RSS is registered (Cloud disabled), and all bundled feeds are disabled.
    const newsService = new NewsService();
    newsService.register(createRssNewsCapability(
      () => {
        const settings = loadNewsFeedSettings(configState);
        return { feeds: getEnabledNewsFeeds(settings), error: settings.error };
      },
      { fetchText: async () => ({ ok: true, text: async () => xml }) },
    ));
    setSharedNewsService(newsService);

    const FeedPane = newsPlugin.panes!.find((pane) => pane.id === "news-feed")!.component;
    const runtime = createTestPluginRuntime({
      newsPaneSnapshots: registry.newsPaneSnapshots,
      getConfigState: (pluginId, key) => (currentConfig.pluginConfig[pluginId]?.[key] as never) ?? null,
    });

    function NewsFeedPaneHarness({ width, height }: { width: number; height: number }) {
      const [config, setConfig] = useState<AppConfig>(currentConfig);
      const [paneState, setPaneState] = useState<AppState["paneState"]>({});
      useEffect(() => {
        const listener = () => setConfig(currentConfig);
        configListeners.add(listener);
        return () => { configListeners.delete(listener); };
      }, []);
      const base = useMemo(() => createInitialState(config), [config]);
      const state = useMemo(() => ({ ...base, paneState }), [base, paneState]);
      const dispatch = useCallback((action: AppAction) => {
        setPaneState((current) => appReducer({ ...base, paneState: current }, action).paneState);
      }, [base]);

      return createElement(TestPaneProvider, {
        state,
        dispatch,
        paneId: paneInstance.instanceId,
        pluginId: "news",
        runtime,
        children: createElement(FeedPane, {
          paneId: paneInstance.instanceId,
          paneType: paneInstance.paneId,
          focused: true,
          width,
          height,
        }),
      });
    }

    await act(async () => {
      await tui.render(createElement(NewsFeedPaneHarness, { width: 100, height: 24 }), { width: 100, height: 24 });
    });

    // 1. Custom headline renders and is written to the pane snapshot store.
    await tui.waitForFrameToContain("Last Custom Feed Headline");
    const scope = cloudNewsSnapshotScope();
    const enabledSuffix = newsFeedSnapshotSuffix(loadNewsFeedSettings(configState));
    const enabledKey = `feed:${enabledSuffix}:articles:v2`;
    expect(registry.newsPaneSnapshots.read(paneInstance, "news", enabledKey, scope)).toHaveLength(1);

    // 2. Disable the last custom feed and reload: headline disappears and empty state shows.
    await act(async () => {
      await setNewsFeedEnabled(configState, customFeed.id, false);
      newsService.reloadFeed("latest");
    });
    await tui.waitForFrameToExclude("Last Custom Feed Headline");
    await tui.waitForFrameToContain("No feed stories yet");
    expect(registry.newsPaneSnapshots.read(paneInstance, "news", enabledKey, scope)).toBeNull();

    // 3. Re-enable, load headline again, then delete the feed: headline disappears and stays gone after remount.
    await act(async () => {
      await setNewsFeedEnabled(configState, customFeed.id, true);
      newsService.reloadFeed("latest");
    });
    await tui.waitForFrameToContain("Last Custom Feed Headline");

    await act(async () => {
      await deleteUserNewsFeed(configState, customFeed.id);
      newsService.reloadFeed("latest");
    });
    await tui.waitForFrameToExclude("Last Custom Feed Headline");
    await tui.waitForFrameToContain("No feed stories yet");

    // Remounting the pane must not resurrect the deleted feed's headlines from persisted snapshots.
    await act(async () => {
      await tui.render(createElement(NewsFeedPaneHarness, { width: 100, height: 24 }), { width: 100, height: 24 });
    });
    await tui.waitForFrameToContain("No feed stories yet");
    expect(tui.frame()).not.toContain("Last Custom Feed Headline");
  });
});
