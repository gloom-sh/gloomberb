import { formatTemplate, getLanguage, tcInLanguage, type AppLanguage } from "../../../../i18n";

/** Simplified-Chinese display vocabulary for signal cards; other languages keep their source text. */
export function signalText(text: string, language: AppLanguage = getLanguage()): string {
  return language === "zh-CN" ? tcInLanguage(language, "signal:", text) : text;
}

export function signalTemplate(
  template: string,
  params: Record<string, string | number>,
  language: AppLanguage = getLanguage(),
): string {
  return formatTemplate(signalText(template, language), params);
}
