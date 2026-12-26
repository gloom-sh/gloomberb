import { useMemo } from "react";
import type { DataTableCell, DataTableColumn, StatItem } from "../../../../components";
import { formatTemplate, getLanguage, tcInLanguage, type AppLanguage } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import { sentenceReader } from "../../../../i18n/sentences";

/**
 * What the Fixed Income views draw, in Simplified Chinese; every other language keeps the English passed in.
 * Reports and CSV never come through here. The kit looks a label up without the scope, so a word that means
 * something else in another pane (Modified, Frequency) is passed to it through here. The remote tree then names a
 * control in Chinese, as it does every button whose label the kit translates.
 */
export function fixedIncomeText(text: string, language: AppLanguage = getLanguage()): string {
  return language === "zh-CN" ? tcInLanguage(language, "fixed-income:", text) : text;
}

export function fixedIncomeTemplate(
  template: string,
  params: Record<string, string | number>,
  language: AppLanguage = getLanguage(),
): string {
  return formatTemplate(fixedIncomeText(template, language), params);
}

/** Sentences the models write for reports too, with what they name in place; `rest`, `label` and `error` are read on their own. */
const readSentence = sentenceReader([
  "No prints for {query} or {name} on {date}.",
  "No prints for {query} on {date}.",
  "No prints for {query} or {name}.",
  "No prints for {query}.",
  "No kept prints since {date}.",
  "Showing the bonds linked to {company}.",
  "Showing the bonds of {company}, which issues {query}'s debt.",
  "Showing bonds for {name} ({company}): none trade under {query}.",
  "Coupon must be a number; use a dot: {number}",
  "Yield must be a number; use a dot: {number}",
  "Clean price must be a number; use a dot: {number}",
  "Yield must exceed {percent}%",
  "No reported {metric} to compare yet. {rest}",
  "No reported {metric} to compare yet.",
  "The filing doesn't say if exactly {limit} passes.",
  "The {limit} limit can step up to {next} after permitted acquisitions.",
  "The {limit} limit can step up to {next} under conditions in the filing.",
  "Put at {percent}%",
  "Cost proxy %: none for {years}.",
  "partial principal schedule at {date}",
  "Interest over average principal since {date}",
  "Current {current} · Non-current {noncurrent}",
  "{label} percentile against the tenor's last 24 auctions",
  "{label}, fails to deliver",
  "{label}, fails to receive",
  "{label} refresh failed; showing saved data: {error}",
  "History for {label} is unavailable: {error}",
  "{label} unavailable: {error}",
]);

/** A model's finished sentence in Chinese; one the dictionary does not have stays as it is written. */
export function fixedIncomeSentence(text: string, read = readSentence): string {
  if (getLanguage() !== "zh-CN") return text;
  const sentence = read(text);
  if (!sentence) return fixedIncomeText(text);
  const { template, params: { rest, label, error, ...params } } = sentence;
  return fixedIncomeTemplate(template, {
    ...params,
    ...(rest ? { rest: fixedIncomeSentence(rest) } : {}),
    ...(label ? { label: fixedIncomeSentence(label) } : {}),
    ...(error ? { error: fixedIncomeText(error) } : {}),
  });
}

/** A header keeps its currency after the translated words: `Outstanding USD`, `Principal total (USD)`. */
export function fixedIncomeLabel(label: string, language: AppLanguage = getLanguage()): string {
  const [, words = label, currency = ""] = /^(.+?)( [A-Z]{3}| \([A-Z]{3}\))$/.exec(label) ?? [];
  const text = fixedIncomeText(label, language);
  return text === label ? fixedIncomeText(words, language) + currency : text;
}

/** A day without its year in a table: `24 Dec`, `12月24日`. */
export const fixedIncomeDayWidth = (language: AppLanguage): number => language === "zh-CN" ? 8 : 6;

/** Localize drawn headers without changing the raw labels used by exports and reports. */
export function localizeFixedIncomeColumns<C extends DataTableColumn>(
  columns: readonly C[],
  language: AppLanguage = getLanguage(),
): C[] {
  if (language !== "zh-CN") return [...columns];
  return columns.map((column) => ({
    ...column,
    displayLabel: fixedIncomeLabel(column.label, language),
    ...(column.title ? { title: fixedIncomeSentence(column.title) } : {}),
  }));
}

/** A word in a table cell: the CSV and the pane's report keep the English one. */
export function fixedIncomeCell(text: string, shown = fixedIncomeText(text)): DataTableCell {
  return shown === text ? { text } : { text: shown, value: text, reportText: text };
}

/** A query bar draws its options as they are given. */
export function useFixedIncomeOptions<T extends { label: string }>(options: readonly T[], scope = "fixed-income:"): readonly T[] {
  const language = useAppLanguage();
  return useMemo(() => language === "zh-CN"
    ? options.map((option) => ({ ...option, label: tcInLanguage(language, scope, option.label) }))
    : options, [language, options, scope]);
}

/** A footer key: `[f]ilter`, and `[f] 筛选` in Chinese. */
export function fixedIncomeHint(action: string, englishSuffix: string): string {
  const text = fixedIncomeText(action);
  return text === action ? englishSuffix : ` ${text}`;
}

/** `89 pctl 1Y`, as utils/format's formatPercentileRank writes it, with whatever follows it on the line. */
export function fixedIncomeRank(rank: string): string {
  return rank.replace(/^(\S+) pctl (\d+)Y(, price inverted)?/, (_match, value: string, years: string, inverted?: string) =>
    fixedIncomeTemplate(`{rank} pctl {years}Y${inverted ?? ""}`, { rank: value, years }));
}

/** A figure band under translated labels; its values and details are translated where they are written. */
export function localizeFixedIncomeStats(items: readonly StatItem[]): StatItem[] {
  return items.map((item) => ({ ...item, label: fixedIncomeText(item.label) }));
}
