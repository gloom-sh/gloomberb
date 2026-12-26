import { formatTemplate, getLanguage, tcInLanguage, type AppLanguage } from "../../i18n";

/**
 * What a chart, its tools and its dialogs draw, in Simplified Chinese; every other language keeps the English
 * passed in. Reports, CSV and saved settings never come through here. The kit looks a label up without the scope,
 * so a word that means something else in another pane is passed to it through here. The remote tree then names that
 * control (a drawing tool, Auto Scale, New Panel) in Chinese, as it does every button whose label the kit translates.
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
