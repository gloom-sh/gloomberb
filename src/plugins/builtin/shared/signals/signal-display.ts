import { formatTemplate, getLanguage, tcInLanguage, type AppLanguage } from "../../../../i18n";

/** What a signal card draws, in Simplified Chinese; every other language keeps the English passed in. */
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
