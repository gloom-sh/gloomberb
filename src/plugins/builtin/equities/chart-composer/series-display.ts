import { chartTemplate, chartText } from "../../../../components/chart/chart-text";
import { getLanguage, tcInLanguage, type AppLanguage } from "../../../../i18n";
import { sentenceReader } from "../../../../i18n/sentences";
import { localizedHistoryFailure, localizedUiError } from "../../../../utils/ui-error-text";

/**
 * A field's or a registered series' name as the chart draws it, where the dictionary has it under `series:`. The
 * ticker in front (`AAPL · 5Y CDS spread`, `AAPL 5Y CDS spread`) and the company after it (`AAPL Price · Apple`)
 * stay, and any other label is returned as it is: the registry, saved charts, search and reports keep the English.
 */
export function seriesDisplayName(label: string, language: AppLanguage = getLanguage()): string {
  if (language === "en") return label;
  const starts = [0, ...[...label.matchAll(/ · /g)].map((match) => match.index + 3), ...(/^[^\sa-z]+ /.test(label) ? [label.indexOf(" ") + 1] : [])];
  for (const start of starts) {
    // The name is the whole key: no unscoped word stands in for a series the dictionary does not have.
    const name = tcInLanguage(language, `series:${label.slice(start)}`, "");
    if (name) return label.slice(0, start) + name;
  }
  const company = label.lastIndexOf(" · ");
  return company < 0 ? label : seriesDisplayName(label.slice(0, company), language) + label.slice(company);
}

/** The name in a table: the CSV and the pane's report keep the English one. */
export function seriesNameCell(name: string, language: AppLanguage = getLanguage()) {
  const text = seriesDisplayName(name, language);
  return text === name ? { text } : { text, value: name, reportText: name };
}

/** Each word of a line in Chinese: `Line · Raw · Left axis · main`, `Rates · percent · daily`. */
export function chartWords(line: string): string {
  return line.split(" · ").map((word) => chartText(word)).join(" · ");
}

/** A field, a panel, a roll rule or an indicator with what it runs with, as the editor and the settings name them. */
const readLabel = sentenceReader([
  "{name} ({count} anchor)",
  "{name} ({count} anchors)",
  "{name} (±{value}σ bands)",
  "{name} ({count} rows)",
  "Scale ({name})",
  "{name} ({setting})",
  "{name} period",
  "Panel {number}",
  "panel-{number}",
  "Fundamentals {number}",
  "Standard, after {notice}",
  "Standard, {days}d before {notice}",
  "{days}d before {notice}",
  "{days} day before {notice}",
  "{days} days before {notice}",
  "fixed day {day}",
]);

export function chartLabel(label: string): string {
  const read = getLanguage() === "zh-CN" ? readLabel(label) : null;
  if (!read) return chartText(label);
  return chartTemplate(read.template, Object.fromEntries(Object.entries(read.params).map(([name, value]) => [name, chartLabel(value)])));
}

const readSeriesSetting = sentenceReader(["Style ({series})", "Choose how {series} is drawn."]);

/** A label, a description or a choice in the chart's settings; two of them name the series they are about. */
export function chartSettingText(text: string): string {
  const setting = readSeriesSetting(text);
  return setting ? chartTemplate(setting.template, { series: seriesDisplayName(setting.params.series!) }) : chartLabel(text);
}

/** The name and the words a series is listed with in Simplified Chinese, which a search reads after its English ones; none in any other language. */
export function chineseSeriesWords(name: string, ...words: string[]): string[] {
  return getLanguage() === "zh-CN" ? [seriesDisplayName(name), ...words.filter(Boolean).map((word) => chartText(word))] : [];
}

/** The choices as Simplified Chinese draws them; the saved values stay. */
export function localizeChartOptions<T extends { label: string; description?: string }>(options: readonly T[], language: AppLanguage = getLanguage()): T[] {
  return language === "zh-CN"
    ? options.map((option) => ({ ...option, label: chartLabel(option.label), ...(option.description ? { description: chartText(option.description) } : {}) }))
    : [...options];
}

/** What the chart says about its series and studies, which it names first; `rest` is a sentence of its own. */
const readSeriesMessage = sentenceReader([
  "Volume unit unknown: {series}.",
  "FRED coverage: {start} to {end}. Earlier dates are unavailable from this source.",
  "{series}: {rest}",
  "{series} has no quarterly figures. Set Period to Annual in Series.",
  "{series} is not on the board right now.",
  "{series} has no spread equivalent from this server yet.",
  "{series} already uses a candle or OHLC style on {panel}. Give it another style first.",
  "{study} needs intraday bars: choose 1D or 1W, or a minute timeframe.",
  "{study} needs traded volume, which {series} does not report.",
  "{study} starts before the loaded history; choose a longer range.",
  "{period} market series cannot use the coarser {size} viewport interval. Choose Auto or {finest} (or finer).",
  "{served} bars, not the chart's {bars} bars.",
  "{count} non-positive observation is hidden on the logarithmic scale.",
  "{count} non-positive observations are hidden on the logarithmic scale.",
  "not enough shared daily closes to measure {factor} daily {symbol}.",
  "not enough valid daily history to calculate {estimator} realized volatility.",
  "not enough valid history to calculate {kind}.",
]);

/** An error or a notice of the chart in Chinese; one the dictionary does not have stays as it is written. */
export function chartMessage(text: string): string {
  if (getLanguage() !== "zh-CN") return text;
  const failure = localizedHistoryFailure(text);
  if (failure) return failure;
  const known = localizedUiError(text);
  const message = known === text ? readSeriesMessage(text) : null;
  if (!message) return known;
  const { rest, series, panel, served, bars, ...params } = message.params;
  const said = rest && chartMessage(rest);
  if (rest && said === rest) return text;
  if (series && rest && said?.startsWith(series + " ") && localizedHistoryFailure(rest)) return said;
  return chartTemplate(message.template, {
    ...params,
    ...(said ? { rest: said } : {}),
    ...(series ? { series: chartText(seriesDisplayName(series)) } : {}),
    ...(panel ? { panel: chartLabel(panel) } : {}),
    ...(served && bars ? { served: chartText(served), bars: chartText(bars) } : {}),
  });
}
