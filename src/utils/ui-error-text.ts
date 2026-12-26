import { getLanguage, t, tf } from "../i18n";
import { sentenceReader } from "../i18n/sentences";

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

/** What a chart's series field and its settings answer, with what was typed in place; `rest` is a sentence of its own. */
const readChartError = sentenceReader([
  'Invalid chart series "{text}": no series between its separators. {rest}',
  'Invalid chart series "{text}". That is a Bloomberg code: write it {code}. {rest}',
  'Invalid chart series "{text}". That is a Bloomberg security: write the ticker alone (AAPL), or with its exchange (AAPL:NASDAQ). {rest}',
  'Invalid chart series "{text}". {code} reads as a currency pair: write it {pair}, or separate tickers with commas. {rest}',
  'Invalid chart series "{text}". Separate series with commas: {list}. {rest}',
  'Invalid chart series "{text}". {rest}',
  "Charts support up to {count} base series.",
  "Charts support up to {count} base series; {name} draws {lines}.",
  '"{text}" divides inside the formula. Divide the whole formula in brackets by a number or a series, as in {example}; chart a ratio of two series as A / B on its own.',
  '"{text}" is not a series. Use {forms}.',
  "A formula charts on its own, not in a list: chart {formula} by itself.",
  'The brackets in "{text}" do not pair up.',
  "Brackets go around the whole formula only, then divide or multiply it: {examples}.",
  'Expected a number or a series after "{before}", not "{text}".',
  'Expected a number or a series, not "{text}".',
  'Expected + or - after {before}, not "{text}".',
  'The formula ends with "{text}"; add the series it applies to.',
  "{text} is a number with no series: each term multiplies one series, such as {example}.",
  "{text} multiplies two series. Each term is one series times numbers, such as {example}.",
  "{text} appears twice. Write it once with its combined multiplier, such as {example}.",
  "{text} appears twice in the formula. Use each series once.",
  '"{text}" has no series to chart.',
  "Divide the whole formula in brackets by a number or a series, as in {example}.",
  "Divide the whole formula by a number or a series, such as {example} or {other}.",
  "Multiply the whole formula by a number or a series, such as {example} or {other}.",
  "Divide or multiply the whole formula in brackets, as in {example} or {other}.",
  'Unexpected "{text}" after the formula.',
  "A formula takes up to {count} series.",
  "Use a date as {formats}, such as {date}.",
  "Use a date as {formats}: {rest}.",
  "{text} is {first} or {second}; type {date} for {first} or {other} for {second}",
  'No series matching "{query}"',
]);

/**
 * Labels a known UI failure for Simplified Chinese. Raw provider messages and
 * every other language stay exactly as the caller supplied them.
 */
export function localizedUiError(text: string): string {
  if (!text || getLanguage() !== "zh-CN") return text;
  const chartError = readChartError(text);
  if (chartError) {
    const { rest } = chartError.params;
    return tf(chartError.template, { ...chartError.params, ...(rest ? { rest: localizedUiError(rest) } : {}) });
  }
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
