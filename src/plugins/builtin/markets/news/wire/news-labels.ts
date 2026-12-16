import { getLanguage, t } from "../../../../../i18n";
import type { NewsArticle } from "../../../../../news/types";
import { formatNewsCategory } from "./categories";

/** Only translate known news vocabulary. A custom category may also be a UI action. */
export function newsLabel(label: string): string {
  const key = "news:" + label;
  const translated = t(key);
  return translated === key ? label : translated;
}

export function newsCategories(categories: readonly string[]): string[] {
  const labels = categories.map(formatNewsCategory).filter(Boolean);
  // A wire story can carry both a topic code and a category, e.g. earn and earnings.
  return getLanguage() === "zh-CN" ? [...new Set(labels.map(newsLabel))] : labels;
}

export function newsSearchTerms(article: Pick<NewsArticle, "categories" | "topics" | "sentiment">): string[] {
  const categories = [...article.categories, ...article.topics];
  const terms = categories.map(formatNewsCategory);
  if (article.sentiment) terms.push(article.sentiment);
  return getLanguage() === "zh-CN" ? [...terms, ...terms.map(newsLabel)] : terms;
}
