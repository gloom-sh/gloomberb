import type { RssFeedConfig } from "./rss/parser";

/**
 * Bundled RSS feeds are empty by default: both signed-in and signed-out
 * terminals read Gloom Wire from Gloom Cloud, while users can add their own
 * RSS feeds via Add News Feed or Manage News Feeds.
 */
export const DEFAULT_FEEDS: RssFeedConfig[] = [];
