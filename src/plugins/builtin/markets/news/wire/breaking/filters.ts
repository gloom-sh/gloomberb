import type { MarketNewsItem } from "../../../../../../types/news-source";
import { SECTOR_NEWS_SECTORS, sectorNewsLabel } from "../../../../../../news/query-presets";
import { getLanguage, t } from "../../../../../../i18n";
import { newsLabel } from "../news-labels";

export const BREAKING_NEWS_NOTIFICATIONS_ENABLED_KEY = "breakingNewsNotificationsEnabled";
export const BREAKING_NEWS_SCOPE_KEY = "breakingNewsScope";
export const BREAKING_NEWS_MUTED_SECTORS_KEY = "breakingNewsMutedSectors";

const BREAKING_SCOPES = [
  "watchlist-macro",
  "watchlist",
  "macro",
  "all",
] as const;

export type BreakingScope = (typeof BREAKING_SCOPES)[number];

const DEFAULT_BREAKING_SCOPE: BreakingScope = "watchlist-macro";

const BREAKING_SCOPE_OPTIONS: ReadonlyArray<{
  value: BreakingScope;
  label: string;
  description: string;
}> = [
  {
    value: "watchlist-macro",
    label: "Watchlist + macro",
    description: "Stories about tickers you track, plus market-wide events.",
  },
  {
    value: "watchlist",
    label: "Watchlist only",
    description: "Only stories linked to a ticker you watch or hold.",
  },
  {
    value: "macro",
    label: "Macro only",
    description: "Only market-wide events with no single ticker.",
  },
  { value: "all", label: "Everything", description: "Every breaking story." },
];

/** Breaking scope choices for the settings dialog; zh-CN is translated before the TUI draws raw option labels. */
export function breakingScopeOptions(): Array<{ value: BreakingScope; label: string; description: string }> {
  if (getLanguage() !== "zh-CN") return BREAKING_SCOPE_OPTIONS.map((option) => ({ ...option }));
  return BREAKING_SCOPE_OPTIONS.map((option) => ({
    ...option,
    label: t(option.label),
    description: t(option.description),
  }));
}

const MUTED_SECTOR_NEWS_LABELS: Record<(typeof SECTOR_NEWS_SECTORS)[number], string> = {
  information_technology: "Technology",
  energy: "Energy",
  financials: "Financials",
  health_care: "Health care",
  industrials: "Industrials",
  consumer_discretionary: "Consumer discretionary",
  consumer_staples: "Consumer staples",
  communication_services: "Communication services",
  materials: "Materials",
  utilities: "Utilities",
};

export const BREAKING_MUTED_SECTOR_OPTIONS = SECTOR_NEWS_SECTORS.map((sector) => ({
  value: sector,
  label: sectorNewsLabel(sector),
  /** Resolved on read so the static export never freezes a language at module load. */
  get displayLabel(): string | undefined {
    return getLanguage() === "zh-CN" ? newsLabel(MUTED_SECTOR_NEWS_LABELS[sector]) : undefined;
  },
}));

/** Muted-sector choices as the settings dialog draws them; saved values stay the sector ids. */
export function breakingMutedSectorOptions(): { value: string; label: string }[] {
  if (getLanguage() !== "zh-CN") return BREAKING_MUTED_SECTOR_OPTIONS;
  return BREAKING_MUTED_SECTOR_OPTIONS.map((option) => ({
    value: option.value,
    label: option.displayLabel ?? option.label,
  }));
}

export function parseBreakingScope(value: unknown): BreakingScope {
  return BREAKING_SCOPES.includes(value as BreakingScope)
    ? (value as BreakingScope)
    : DEFAULT_BREAKING_SCOPE;
}

export function parseMutedSectors(value: unknown): Set<string> {
  if (!Array.isArray(value)) return new Set();
  return new Set(
    value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0),
  );
}

/** A story with no ticker links is market-wide: policy, geopolitics, or market structure. */
function isMacroArticle(article: MarketNewsItem): boolean {
  return article.tickers.length === 0;
}

function matchesWatchlist(
  article: MarketNewsItem,
  watchedSymbols: ReadonlySet<string>,
): boolean {
  return article.tickers.some((ticker) => watchedSymbols.has(ticker.toUpperCase()));
}

function matchesScope(
  article: MarketNewsItem,
  scope: BreakingScope,
  watchedSymbols: ReadonlySet<string>,
): boolean {
  if (scope === "all") return true;
  if (scope === "macro") return isMacroArticle(article);
  if (scope === "watchlist") return matchesWatchlist(article, watchedSymbols);
  return isMacroArticle(article) || matchesWatchlist(article, watchedSymbols);
}

/** Muted only when every sector is muted. */
function isSectorMuted(
  article: MarketNewsItem,
  mutedSectors: ReadonlySet<string>,
): boolean {
  if (mutedSectors.size === 0 || article.sectors.length === 0) return false;
  return article.sectors.every((sector) => mutedSectors.has(sector));
}

export interface BreakingNotificationFilter {
  scope: BreakingScope;
  mutedSectors: ReadonlySet<string>;
  watchedSymbols: ReadonlySet<string>;
}

export function selectNotifiableArticles(
  articles: MarketNewsItem[],
  filter: BreakingNotificationFilter,
): MarketNewsItem[] {
  return articles.filter(
    (article) =>
      matchesScope(article, filter.scope, filter.watchedSymbols) &&
      !isSectorMuted(article, filter.mutedSectors),
  );
}
