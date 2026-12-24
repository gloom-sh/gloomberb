import { getLanguage, t, tf } from "../i18n";

const NEWS_SOURCE_FAILURE = /(\d+) of (\d+) news sources unavailable\./g;
const RSS_FEED_FAILURE = /(\d+) of (\d+) RSS feeds unavailable\./g;
const COMPARE_TICKERS = /You can compare up to (\d+) tickers\./g;
const PANE_TICKERS = /This pane accepts up to (\d+) tickers\./g;

/** Errors that can share a status line with another source failure. */
const KNOWN_ERROR_SENTENCES = [
  "Story detail unavailable.",
  "Story detail identity mismatch.",
  "The earnings calendar is not available yet.",
  "Earnings history is not available yet.",
  "The server returned an invalid earnings calendar",
  "The server returned an invalid earnings history",
  "Gloom Cloud is off. Turn it on in Plugins to load this.",
] as const;

/**
 * Labels a known UI failure for Simplified Chinese. Raw provider messages and
 * every other language stay exactly as the caller supplied them.
 */
export function localizedUiError(text: string): string {
  if (!text || getLanguage() !== "zh-CN") return text;
  let next = text
    .replace(NEWS_SOURCE_FAILURE, (_match, failed: string, total: string) =>
      tf("{failed} of {total} news sources unavailable.", { failed: Number(failed), total: Number(total) }))
    .replace(RSS_FEED_FAILURE, (_match, failed: string, total: string) =>
      tf("{failed} of {total} RSS feeds unavailable.", { failed: Number(failed), total: Number(total) }))
    .replace(COMPARE_TICKERS, (_match, max: string) =>
      tf("You can compare up to {max} tickers.", { max: Number(max) }))
    .replace(PANE_TICKERS, (_match, maximum: string) =>
      tf("This pane accepts up to {maximum} tickers.", { maximum: Number(maximum) }));
  for (const sentence of KNOWN_ERROR_SENTENCES) next = next.split(sentence).join(t(sentence));
  return t(next);
}

/**
 * Existing EmptyState callers already pass text through `t()` in every
 * language. Keep that behavior outside zh-CN and add the dynamic zh-CN forms.
 */
export function translatedUiError(text: string): string {
  return getLanguage() === "zh-CN" ? localizedUiError(text) : t(text);
}
