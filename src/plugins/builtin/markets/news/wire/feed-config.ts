import type { PluginConfigState } from "../../../../../types/plugin";
import { logFailure } from "../../../../../utils/log-failure";
import { DEFAULT_FEEDS } from "./default-feeds";
import { hashString } from "../../../../../news/rss-hash";
import type { RssFeedConfig } from "./rss/parser";
import { isManagedNewsFeedUrl, MANAGED_NEWS_FEED } from "./rss/managed-feed";

const USER_FEEDS_KEY = "feeds";
const DISABLED_DEFAULT_FEED_IDS_KEY = "disabledDefaultFeedIds";

const DEFAULT_FEED_IDS = new Set(DEFAULT_FEEDS.map((feed) => feed.id));
const UNREADABLE_SETTINGS = "News feed settings could not be read. Saved settings were kept.";
const MISSING_FEED = "News feed was not found.";

export const NEWS_FEED_CATEGORIES = [
  { label: "General", value: "general" },
  { label: "Tech", value: "tech" },
  { label: "Energy", value: "energy" },
  { label: "Finance", value: "finance" },
  { label: "Healthcare", value: "healthcare" },
  { label: "Macro", value: "macro" },
  { label: "Crypto", value: "crypto" },
] as const;

export interface ManagedNewsFeed {
  id: string;
  kind: "user" | "default";
  feed: RssFeedConfig;
  enabled: boolean;
}

export interface UserNewsFeedUpdateInput {
  url?: string;
  name?: string;
  category?: string;
  authority?: number;
  enabled?: boolean;
}

export interface NewsFeedSettings {
  userFeeds: RssFeedConfig[];
  disabledDefaultFeedIds: string[];
  needsMigration: boolean;
  error?: string;
}

export interface UserNewsFeedInput {
  id?: string;
  url: string;
  name: string;
  category?: string;
  authority?: number;
  enabled?: boolean;
  updatedAt?: number;
}

function parseJsonArray(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    logFailure("news.feed-config", "Read stored news feed settings failed")(error);
    return null;
  }
}

function normalizeUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  return trimmed;
}

function normalizeName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeCategory(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  return trimmed || undefined;
}

function normalizeAuthority(value: unknown, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, Math.min(100, Math.round(parsed)));
}

function createUserFeedId(url: string, name: string): string {
  return `user-${hashString(`${url}|${name}`)}`;
}

function sameUserFeedIdentity(
  left: Pick<RssFeedConfig, "url" | "name">,
  right: Pick<RssFeedConfig, "url" | "name">,
): boolean {
  return left.url === right.url && left.name === right.name;
}

function allocateUserFeedId(
  existingFeeds: readonly RssFeedConfig[],
  feed: Pick<RssFeedConfig, "url" | "name">,
  explicitId?: string,
): string {
  const byId = new Map(existingFeeds.map((entry) => [entry.id, entry]));
  const baseId = explicitId?.trim() || createUserFeedId(feed.url, feed.name);
  let candidate = baseId;
  let suffix = 2;
  while (true) {
    if (DEFAULT_FEED_IDS.has(candidate)) {
      candidate = `${baseId}-${suffix++}`;
      continue;
    }
    const existing = byId.get(candidate);
    if (!existing || sameUserFeedIdentity(existing, feed)) {
      return candidate;
    }
    candidate = `${baseId}-${suffix++}`;
  }
}

function normalizeUpdatedAt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function createUserFeed(input: UserNewsFeedInput): RssFeedConfig {
  const url = normalizeUrl(input.url);
  const name = normalizeName(input.name);
  if (!url) throw new Error("Feed URL must be an http(s) URL.");
  if (!name) throw new Error("Feed name is required.");
  const updatedAt = normalizeUpdatedAt(input.updatedAt);

  return {
    id: input.id?.trim() || createUserFeedId(url, name),
    url,
    name: isManagedNewsFeedUrl(url) ? MANAGED_NEWS_FEED.name : name,
    category: normalizeCategory(input.category) ?? "general",
    authority: normalizeAuthority(input.authority, 50),
    enabled: input.enabled !== false,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

function normalizeUserFeed(value: unknown): RssFeedConfig | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  try {
    return createUserFeed({
      id: typeof record.id === "string" ? record.id : undefined,
      url: String(record.url ?? ""),
      name: String(record.name ?? ""),
      category: typeof record.category === "string" ? record.category : undefined,
      authority: typeof record.authority === "number" ? record.authority : undefined,
      enabled: record.enabled !== false,
      updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : undefined,
    });
  } catch {
    // Intentional ignore: invalid stored feed entries are omitted during normalization.
    return null;
  }
}

function normalizeDisabledDefaultFeedIds(values: unknown[]): string[] {
  const ids = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (DEFAULT_FEED_IDS.has(trimmed)) ids.add(trimmed);
    // Retired bundled feeds now flow through the managed news feed. Keep a
    // previous opt-out without retaining obsolete default identifiers.
    else if (trimmed.startsWith("default-")) ids.add(MANAGED_NEWS_FEED.id);
  }
  return [...ids];
}

function sameUserFeeds(raw: unknown, normalized: RssFeedConfig[]): boolean {
  if (!Array.isArray(raw) || raw.length !== normalized.length) return false;
  return raw.every((entry, index) => {
    const feed = normalized[index];
    if (!feed || !entry || typeof entry !== "object") return false;
    const record = entry as Record<string, unknown>;
    return record.id === feed.id
      && record.url === feed.url
      && record.name === feed.name
      && record.category === feed.category
      && record.authority === feed.authority
      && record.enabled === feed.enabled
      && record.updatedAt === feed.updatedAt;
  });
}

function sameIdList(raw: unknown, normalized: string[]): boolean {
  if (!Array.isArray(raw) || raw.length !== normalized.length) return false;
  return raw.every((value, index) => value === normalized[index]);
}

export function loadNewsFeedSettings(configState: PluginConfigState): NewsFeedSettings {
  return parseNewsFeedSettings(configState.get(USER_FEEDS_KEY), configState.get(DISABLED_DEFAULT_FEED_IDS_KEY));
}

export function parseNewsFeedSettings(rawUserFeeds: unknown, rawDisabledIds: unknown): NewsFeedSettings {
  const userFeedValues = parseJsonArray(rawUserFeeds);
  const userFeeds = (userFeedValues ?? [])
    .map(normalizeUserFeed)
    .filter((feed): feed is RssFeedConfig => !!feed);

  const disabledIdValues = parseJsonArray(rawDisabledIds);
  const disabledDefaultFeedIds = normalizeDisabledDefaultFeedIds(disabledIdValues ?? []);
  if (userFeedValues === null || disabledIdValues === null) {
    return { userFeeds, disabledDefaultFeedIds, needsMigration: false, error: UNREADABLE_SETTINGS };
  }

  const needsMigration = (rawUserFeeds !== null && !sameUserFeeds(rawUserFeeds, userFeeds))
    || (rawDisabledIds !== null && !sameIdList(rawDisabledIds, disabledDefaultFeedIds));

  return { userFeeds, disabledDefaultFeedIds, needsMigration };
}

function requireReadableSettings(configState: PluginConfigState): NewsFeedSettings {
  const settings = loadNewsFeedSettings(configState);
  if (settings.error) throw new Error(settings.error);
  return settings;
}

export async function saveNewsFeedSettings(
  configState: PluginConfigState,
  settings: Pick<NewsFeedSettings, "userFeeds" | "disabledDefaultFeedIds">,
): Promise<void> {
  requireReadableSettings(configState);
  await configState.set(USER_FEEDS_KEY, settings.userFeeds);
  requireReadableSettings(configState);
  await configState.set(DISABLED_DEFAULT_FEED_IDS_KEY, settings.disabledDefaultFeedIds);
}

export function getEnabledNewsFeeds(settings: Pick<NewsFeedSettings, "userFeeds" | "disabledDefaultFeedIds" | "error">): RssFeedConfig[] {
  if (settings.error) return [];
  const disabled = new Set(settings.disabledDefaultFeedIds);
  return [
    ...DEFAULT_FEEDS.filter((feed) => feed.enabled && !disabled.has(feed.id)),
    ...settings.userFeeds.filter((feed) => feed.enabled),
  ];
}

export function listManagedNewsFeeds(
  settings: Pick<NewsFeedSettings, "userFeeds" | "disabledDefaultFeedIds">,
): ManagedNewsFeed[] {
  const disabled = new Set(settings.disabledDefaultFeedIds);
  return [
    ...settings.userFeeds.map((feed): ManagedNewsFeed => ({
      id: feed.id,
      kind: "user",
      feed,
      enabled: feed.enabled,
    })),
    ...DEFAULT_FEEDS.map((feed): ManagedNewsFeed => ({
      id: feed.id,
      kind: "default",
      feed,
      enabled: feed.enabled && !disabled.has(feed.id),
    })),
  ];
}

export function newsFeedSnapshotSuffix(
  settings: Pick<NewsFeedSettings, "userFeeds" | "disabledDefaultFeedIds" | "error">,
): string {
  if (settings.error) return "invalid";
  if (settings.userFeeds.length === 0 && settings.disabledDefaultFeedIds.length === 0) return "";
  const enabled = getEnabledNewsFeeds(settings).map((feed) => [
    feed.id,
    feed.url,
    feed.name,
    feed.category ?? "",
  ]);
  return hashString(JSON.stringify(enabled));
}

export async function addUserNewsFeed(
  configState: PluginConfigState,
  input: UserNewsFeedInput,
): Promise<RssFeedConfig> {
  const settings = requireReadableSettings(configState);
  const draft = createUserFeed(input);
  const id = allocateUserFeedId(settings.userFeeds, draft, input.id);
  const previous = settings.userFeeds.find((entry) => entry.id === id);
  const metadataChanged = !!previous && (
    previous.url !== draft.url
    || previous.name !== draft.name
    || previous.category !== draft.category
  );
  const updatedAt = metadataChanged ? Date.now() : draft.updatedAt ?? previous?.updatedAt;
  const feed: RssFeedConfig = {
    ...draft,
    id,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
  const nextUserFeeds = [
    ...settings.userFeeds.filter((entry) => entry.id !== feed.id),
    feed,
  ];
  await saveNewsFeedSettings(configState, {
    userFeeds: nextUserFeeds,
    disabledDefaultFeedIds: settings.disabledDefaultFeedIds,
  });
  return feed;
}

export async function updateUserNewsFeed(
  configState: PluginConfigState,
  feedId: string,
  input: UserNewsFeedUpdateInput,
): Promise<RssFeedConfig> {
  const settings = requireReadableSettings(configState);
  const index = settings.userFeeds.findIndex((entry) => entry.id === feedId);
  if (index < 0) throw new Error(MISSING_FEED);

  const existing = settings.userFeeds[index]!;
  const draft = createUserFeed({
    id: existing.id,
    url: input.url ?? existing.url,
    name: input.name ?? existing.name,
    category: input.category ?? existing.category,
    authority: input.authority ?? existing.authority,
    enabled: input.enabled ?? existing.enabled,
    updatedAt: existing.updatedAt,
  });
  const metadataChanged = draft.url !== existing.url
    || draft.name !== existing.name
    || draft.category !== existing.category;
  const updated: RssFeedConfig = metadataChanged
    ? { ...draft, updatedAt: Date.now() }
    : draft;
  const nextUserFeeds = settings.userFeeds.map((entry, idx) => (idx === index ? updated : entry));
  await saveNewsFeedSettings(configState, {
    userFeeds: nextUserFeeds,
    disabledDefaultFeedIds: settings.disabledDefaultFeedIds,
  });
  return updated;
}

export async function deleteUserNewsFeed(
  configState: PluginConfigState,
  feedId: string,
): Promise<boolean> {
  const settings = requireReadableSettings(configState);
  const nextUserFeeds = settings.userFeeds.filter((entry) => entry.id !== feedId);
  if (nextUserFeeds.length === settings.userFeeds.length) return false;
  await saveNewsFeedSettings(configState, {
    userFeeds: nextUserFeeds,
    disabledDefaultFeedIds: settings.disabledDefaultFeedIds,
  });
  return true;
}

export async function setNewsFeedEnabled(
  configState: PluginConfigState,
  feedId: string,
  enabled: boolean,
): Promise<{ id: string; kind: "user" | "default"; enabled: boolean }> {
  const settings = requireReadableSettings(configState);
  if (DEFAULT_FEED_IDS.has(feedId)) {
    const nextDisabled = enabled
      ? settings.disabledDefaultFeedIds.filter((id) => id !== feedId)
      : [...new Set([...settings.disabledDefaultFeedIds, feedId])];
    await saveNewsFeedSettings(configState, {
      userFeeds: settings.userFeeds,
      disabledDefaultFeedIds: nextDisabled,
    });
    return { id: feedId, kind: "default", enabled };
  }

  const index = settings.userFeeds.findIndex((entry) => entry.id === feedId);
  if (index < 0) throw new Error(MISSING_FEED);

  const nextUserFeeds = settings.userFeeds.map((entry, idx) => (
    idx === index ? { ...entry, enabled } : entry
  ));
  await saveNewsFeedSettings(configState, {
    userFeeds: nextUserFeeds,
    disabledDefaultFeedIds: settings.disabledDefaultFeedIds,
  });
  return { id: feedId, kind: "user", enabled };
}

export async function toggleNewsFeedEnabled(
  configState: PluginConfigState,
  feedId: string,
): Promise<{ id: string; kind: "user" | "default"; enabled: boolean }> {
  const settings = requireReadableSettings(configState);
  const current = listManagedNewsFeeds(settings).find((entry) => entry.id === feedId);
  if (!current) throw new Error(MISSING_FEED);
  return setNewsFeedEnabled(configState, feedId, !current.enabled);
}
