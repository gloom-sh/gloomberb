import { formatTemplate, getLanguage, tcStrictInLanguage, type AppLanguage } from "../../../i18n";

/** Composite-chart UI wording, scoped so timeline and tool words never inherit unrelated translations. */
export function chartUiText(text: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return text;
  return tcStrictInLanguage(language, "chart-ui:", text);
}

export function chartUiTemplate(
  template: string,
  params: Record<string, string | number>,
  language: AppLanguage = getLanguage(),
): string {
  return formatTemplate(chartUiText(template, language), params);
}

export function chartUiHint(action: string, englishSuffix: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return englishSuffix;
  const translated = chartUiText(action, language);
  return translated === action ? englishSuffix : ` ${translated}`;
}

/** The fixed chart palette names; hex values pass through unchanged. */
export function chartPaletteDisplayName(rawName: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return rawName;
  return tcStrictInLanguage(language, "chart-palette:", rawName) || rawName;
}

export function chartKeyboardToolHint(
  hint: { start: string; startTitle: string; finish: string; finishTitle: string },
  language: AppLanguage = getLanguage(),
): { start: string; startTitle: string; finish: string; finishTitle: string } {
  return {
    start: chartUiText(hint.start, language),
    startTitle: chartUiText(hint.startTitle, language),
    finish: chartUiText(hint.finish, language),
    finishTitle: chartUiText(hint.finishTitle, language),
  };
}
