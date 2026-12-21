import { newsSearchTerms } from "./news-labels";
import { t } from "../../../../../i18n";
import type { NewsArticle } from "../../../../../news/types";

/** Filters a news list by a free-text query. */
export function filterNewsArticles<T extends NewsArticle>(
  articles: readonly T[],
  query: string,
): T[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return articles as T[];
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return articles as T[];

  return articles.filter((article) => {
    const haystack = [
      article.title,
      article.source,
      article.summary ?? "",
      ...article.tickers,
      ...article.topics,
      ...article.categories,
      ...newsSearchTerms(article),
    ].join(" ").toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

/** The empty list's copy. */
export function newsListEmptyCopy(options: {
  query: string;
  /** Stories the list has loaded, before mutes. */
  loadedCount: number;
  /** Loaded stories left once the mutes are applied. */
  unmutedCount: number;
  fallback: { title: string; hint: string };
}): { title: string; hint: string } {
  if (options.loadedCount === 0) return options.fallback;
  if (options.unmutedCount === 0) {
    return {
      title: t("Every loaded story is muted"),
      hint: t("Muted Sources and Muted Keywords are in the pane settings."),
    };
  }
  if (!options.query.trim()) return options.fallback;
  return {
    title: t("No loaded story matches"),
    hint: t("Clear the filter to scroll and load older stories."),
  };
}
