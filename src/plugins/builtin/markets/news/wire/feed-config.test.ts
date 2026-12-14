import { describe, expect, test } from "bun:test";
import type { PluginConfigState } from "../../../../../types/plugin";
import { NewsService } from "../../../../../news/aggregator";
import { DEFAULT_FEEDS } from "./default-feeds";
import {
  addUserNewsFeed,
  deleteUserNewsFeed,
  getEnabledNewsFeeds,
  listManagedNewsFeeds,
  loadNewsFeedSettings,
  setNewsFeedEnabled,
  toggleNewsFeedEnabled,
  updateUserNewsFeed,
} from "./feed-config";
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

  test("toggles default feeds via disabledDefaultFeedIds without duplicating ids", async () => {
    const configState = createMemoryConfigState();
    const targetDefault = DEFAULT_FEEDS[0]!;

    expect(getEnabledNewsFeeds(loadNewsFeedSettings(configState)).some((feed) => feed.id === targetDefault.id)).toBe(true);

    const turnedOff = await setNewsFeedEnabled(configState, targetDefault.id, false);
    expect(turnedOff).toEqual({ id: targetDefault.id, kind: "default", enabled: false });
    await setNewsFeedEnabled(configState, targetDefault.id, false);
    expect(loadNewsFeedSettings(configState).disabledDefaultFeedIds).toEqual([targetDefault.id]);
    expect(getEnabledNewsFeeds(loadNewsFeedSettings(configState)).some((feed) => feed.id === targetDefault.id)).toBe(false);

    const turnedOn = await toggleNewsFeedEnabled(configState, targetDefault.id);
    expect(turnedOn).toEqual({ id: targetDefault.id, kind: "default", enabled: true });
    expect(loadNewsFeedSettings(configState).disabledDefaultFeedIds).toEqual([]);
    expect(getEnabledNewsFeeds(loadNewsFeedSettings(configState)).some((feed) => feed.id === targetDefault.id)).toBe(true);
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
    await expect(setNewsFeedEnabled(corrupted, DEFAULT_FEEDS[0]!.id, false)).rejects.toThrow("Saved settings were kept");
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
});
