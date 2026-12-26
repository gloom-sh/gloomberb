import { formatTemplate, getLanguage, t, tcInLanguage, type AppLanguage } from "../i18n";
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

// An untrusted failure may also be a perfectly good dictionary key. Only
// recognize standalone errors emitted here, never ordinary labels or names.
const CLIENT_FAILURES = new Set([
  // Fixed validation failures from parseAlertEdit and its command parsers.
  "Use above, below, crosses, >, <, or x.",
  "Use SYMBOL above|below|crosses PRICE.",
  "Use SA SYMBOL above|below|crosses PRICE.",
  "Use SYMBOL moves|up|down PERCENT, such as GBPUSD=X moves 0.5%.",
  "Use AAPL pe below 25, AAPL ps above 12, NVDA rsi(14) under 30, SPY ma(50) crosses above ma(200), or TSLA closes above ma(200).",
  "Use a positive multiple, RSI from 0 to 100, and whole MA/RSI periods from 2 to 200 (fast MA shorter than slow MA).",
  "Relative strength alerts take the ratio of two listings or an RRG quadrant: alerts add XLK/SPY above 0.25, or alerts add XLE rrg leading [--benchmark SPY].",
  "An RRG alert names the quadrant it enters: leading, weakening, lagging or improving, such as alerts add XLE rrg leading [--benchmark SPY].",
  "Add a new alert to change between price and a valuation or technical measure.",
  "Add a new alert to change between a relative strength alert and a valuation or technical measure.",
  "Add a new alert to compare other listings.",
  "Use SYMBOL, SYMBOL:field, FRED:series, or CAP:capability-id:series-id.",
  "Use SYMBOL, SYMBOL:field, FUT:code, UST:maturity, FRED:series, GEO:series, CAP:capability-id:series-id, a catalog series' id or name (gloom catalog lists them), or a formula of series such as \"42*HO=F - CL=F\".",
  "News feed settings could not be read. Saved settings were kept.",
  "News feed was not found.",
  "Feed URL must be an http(s) URL.",
  "Feed name is required.",
  "News feed settings are not available right now.",
  "Focus a pane to share it.",
  "Show the pane on screen to share it.",
  "Image clipboard is unavailable.",
  "A public link is unavailable for this pane.",
  "Couldn't send the email. Try again.",
  "Could not share this pane.",
  "Could not report this bug.",
  "Could not copy pane screenshot.",
  "Enter at least one ticker.",
  "Watchlist name is required.",
  "Portfolio not found.",
  "Choose a manual portfolio.",
  "Layout name is required.",
  "No clean option quotes near 30 days",
  "The start date must be before the end date.",
  "Use two dates as YYYY-MM-DD to YYYY-MM-DD, or leave blank for the preset range.",
  "Choose a whole volatility window of at least two sessions.",
  "Choose either a log transform or a logarithmic panel scale, not both.",
  "A multiplier of 0 removes its series; leave the term out instead.",
  "A multiplier of 0 removes the formula; leave it out instead.",
  "A formula cannot be divided by 0.",
  "Quarter-over-quarter change requires quarterly or finer data.",
  "no observations in the selected date range.",
  "no quarterly figures are reported; annual figures are available.",
  "realized volatility requires daily prices. Choose Auto or 1D resolution and a daily price source.",
  "Comparison unavailable: need two shared dates and a nonzero baseline.",
  "No 25-delta quotes near 30 days",
  "No ATM quotes near 30 days",
  "Trailing P/E is unavailable or not meaningful.",
  "Trailing P/S is unavailable on a matching currency basis.",
  "Daily technical alerts need a published US listing calendar; delivery is unavailable for this listing.",
  "Completed daily history is unavailable from this connection.",
  "Daily history contains an invalid or duplicate bar.",
  "Daily close calendar unavailable for this listing or date.",
  "Daily close calendar unavailable for part of the history.",
  "No completed daily close available.",
  "Invalid alert history.",
  "Saved event alerts could not be read.",
  "Saved alerts contain a rule in the wrong list. Original data has been kept.",
  "FXY options are listed ETF options, not spot FX. Thin quotes may leave no usable 30-day IV reading.",
  "IV level rules use supported listed options, not futures options.",
]);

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
 * What the alert and command bar forms answer. The CLI prints the same sentences, so they are written in English and
 * read back here; `rest` and `error` are sentences of their own, `event` and `kind` words.
 */
const readFormError = sentenceReader([
  'A move is a percent from the previous close, above 0 and up to 100, not "{text}": {example}.',
  'A move is a percent from the previous close, above 0 and up to 100, not "{text}".',
  "Days before must be a whole number from 1 to {max}.",
  'An ATM IV level is in %, not vol points ("{text}").',
  'A risk reversal is in vol points, not % ("{text}").',
  "Name the benchmark of an RRG alert after it: {example}.",
  "An RRG alert compares {symbol} with another listing: {example}.",
  "A ratio alert takes above, below or crosses and a ratio: {example}.",
  "A ratio alert divides one listing by another: {example}.",
  "A ratio alert takes a positive ratio: {example}.",
  "{symbol} is quoted in {quote}, not {typed}. Set the target in {quote}. {rest}",
  "{symbol} is quoted in {quote}, not {typed}. Set the target in {quote}.",
  "About {price} ({rate}).",
  "Cannot verify the {currency} target: the quote currency for {symbol} is unavailable.",
  "{symbol} trades in its own currency; pence (p) only apply to London prices.",
  "{symbol} trades in {currency}; pence (p) only apply to London prices.",
  "{symbol} is quoted in pounds (GBP), not pence: type {pounds} for {pence}p.",
  "A target of {target} is more than 10 times {symbol}'s last price of {price}. {rest}",
  "A target of {target} is under 1/10 of {symbol}'s last price of {price}. {rest}",
  'The quote for "{symbol}" is stale.',
  'No quote found for "{symbol}".',
  "No current price for {symbol}",
  'Alert price must be a number, got "{text}"; type 81000 or 81k.',
  "Waiting for the {date} daily close of {symbol}.",
  "Waiting for the {date} daily close.",
  "Waiting for the {date} weekly close of {symbol}.",
  "Waiting for the {date} weekly close.",
  "Daily history is missing {date} for {symbol}.",
  "Daily history is missing {date}.",
  "No session before {date}.",
  "No session in the week ending {date}.",
  "Need {count} contiguous weekly closes.",
  "Completed daily history for {symbol} is required.",
  "Need {count} completed daily bars; only {available} available.",
  "Unexpected daily bar on {date}.",
  "Earnings alerts follow US listings, such as CRWV or AAPL:NASDAQ. {listing} is not one.",
  "The economic calendar could not be loaded ({error}), so no alert was added.",
  "Earnings dates for {symbol} could not be loaded ({error}), so no alert was added. Check the symbol, or try again later.",
  "The next {event} date could not be loaded ({error}), so no alert was added.",
  "The economic calendar lists no upcoming {event}, so no alert was added.",
  "No upcoming earnings date is known for {symbol}, so no alert was added.",
  "No upcoming {event} date is known, so no alert was added.",
  "Option chains cannot be read here to find {contract}.",
  "Not a benchmark listing: {listing}.",
  "Compare {symbol} with another listing.",
  "{listing} cannot be a benchmark: relative strength alerts compare two US listings.",
  "A move is its own alert: {command}.",
  "A price level is its own alert: {command}.",
  "Relative strength alerts compare two US listings; {symbol} has no published US listing calendar here.",
  "Not a live contract: {contract} expired on {date}. Its underlying's live expiries: {command}.",
  "Use a valid OCC contract, such as {example}.",
  "Option quotes for {symbol} did not arrive within {seconds} s",
  "OTC FX implied volatility is not served for {symbol}. {rest}",
  "OTC FX implied volatility is not served for {symbol}.",
  "Futures options implied volatility is not served for {symbol}. {rest}",
  "Futures options implied volatility is not served for {symbol}.",
  "{rest} Inspect with gloom fn OVDV {fund} or gloom options {fund}.",
  "{fund} is a listed fund; its options do not measure IV on {symbol}.",
  "Saved {kind} alerts could not be read: {error}",
  "Saved {kind} alerts contain an unreadable entry. Original data has been kept.",
  "Could not install {name}: {error}",
  "{name} installed but did not load: {error}",
  'Unknown broker "{id}".',
  'Watchlist "{name}" already exists.',
  'Unknown pane template "{templateId}".',
  'Unknown pane "{paneId}".',
  "Can't create {name} right now.",
  'No ticker match found for "{query}". {rest}',
  'No ticker match found for "{query}".',
  "{symbol} trades in whole shares",
  "{symbol} trades in whole contracts",
  "{currency} has {digits} decimals",
]);

/** `ambiguousNumberMessage`, after the field's name on a form: "Shares 1.250 could be 1250 (thousands) or …". */
const AMBIGUOUS_NUMBER = /^(?:(?<label>.+?):? )?(?<typed>\S+) could be (?<thousands>\S+) \(thousands\) or (?<decimal>\S+) \((?<mark>decimal comma|decimal point)\)(?:, and (?<because>.+))?; type (?<thousandsAs>\S+) or (?<decimalAs>\S+?)(?<period>\.)?$/;

/**
 * Labels a known UI failure for Simplified Chinese. Raw provider messages and
 * every other language stay exactly as the caller supplied them.
 */
export function localizedUiError(text: string): string {
  return localizedUiErrorInLanguage(text, getLanguage());
}

/** Explicit-language form for pure display helpers and candidate probes. */
export function localizedUiErrorInLanguage(text: string, language: AppLanguage): string {
  if (!text || language !== "zh-CN") return text;
  const lookup = (value: string) => tcInLanguage(language, "", value);
  const fill = (template: string, params: Record<string, string | number>) => formatTemplate(lookup(template), params);
  const amount = AMBIGUOUS_NUMBER.exec(text)?.groups;
  if (amount) {
    const { label, because, period, ...values } = amount;
    const reason = because && readFormError(because);
    return [
      label ? `${tcInLanguage(language, "form:", label)} ` : "",
      fill(`{typed} could be {thousands} (thousands) or {decimal} (${amount.mark})`, values),
      reason ? fill(`, and ${reason.template}`, reason.params) : because ? `, ${because}` : "",
      fill(`; type {thousandsAs} or {decimalAs}${period ?? ""}`, values),
    ].join("");
  }
  const sentence = readChartError(text) ?? readFormError(text);
  if (sentence) {
    const { rest, error, event, kind } = sentence.params;
    return fill(sentence.template, {
      ...sentence.params,
      ...(rest ? { rest: localizedUiErrorInLanguage(rest, language) } : {}),
      ...(error ? { error: localizedUiErrorInLanguage(error, language) } : {}),
      ...(event ? { event: lookup(event) } : {}),
      ...(kind ? { kind: tcInLanguage(language, "saved-alerts:", kind) } : {}),
    });
  }
  let next = text
    .replace(NEWS_SOURCE_FAILURE, (_match, failed: string, total: string) =>
      fill("{failed} of {total} news sources unavailable.", { failed: Number(failed), total: Number(total) }))
    .replace(RSS_FEED_FAILURE, (_match, failed: string, total: string) =>
      fill("{failed} of {total} RSS feeds unavailable.", { failed: Number(failed), total: Number(total) }))
    .replace(COMPARE_TICKERS, (_match, max: string) =>
      fill("You can compare up to {max} tickers.", { max: Number(max) }))
    .replace(PANE_TICKERS, (_match, maximum: string) =>
      fill("This pane accepts up to {maximum} tickers.", { maximum: Number(maximum) }));
  for (const sentence of KNOWN_ERROR_SENTENCES) next = next.split(sentence).join(lookup(sentence));
  return CLIENT_FAILURES.has(next) ? lookup(next) : next;
}

/**
 * Existing EmptyState callers already pass text through `t()` in every
 * language. Keep that behavior outside zh-CN and add the dynamic zh-CN forms.
 */
export function translatedUiError(text: string): string {
  if (getLanguage() !== "zh-CN") return t(text);
  const shown = localizedUiError(text);
  return shown === text ? t(text) : shown;
}
