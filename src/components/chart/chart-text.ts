import { formatTemplate, getLanguage, tcInLanguage, type AppLanguage } from "../../i18n";

/**
 * What a chart, its tools and its dialogs draw, in Simplified Chinese; every other language keeps the English
 * passed in. Reports, CSV, saved settings and the remote tree never come through here. A label the kit
 * translates itself (a button, a list row, a menu item) needs only its dictionary entry.
 */
export function chartText(text: string, language: AppLanguage = getLanguage()): string {
  return language === "zh-CN" ? tcInLanguage(language, "chart:", text) : text;
}

export function chartTemplate(
  template: string,
  params: Record<string, string | number>,
  language: AppLanguage = getLanguage(),
): string {
  return formatTemplate(chartText(template, language), params);
}

/** A footer key: `[s]eries`, and `[s] 序列` in Chinese. */
export function chartHint(action: string, englishSuffix = action): string {
  const text = chartText(action);
  return text === action ? englishSuffix : ` ${text}`;
}
