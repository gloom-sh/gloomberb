import { getLanguage, type AppLanguage } from "../../i18n";
import { scopedTemplate, scopedText } from "../../i18n/scoped-display";
import { localizedUiErrorInLanguage } from "../../utils/ui-error-text";

const SCOPE = "onboarding:";

export function onboardingText(text: string, language: AppLanguage = getLanguage()): string {
  return scopedText(SCOPE, text, language);
}

export function onboardingTemplate(
  template: string,
  params: Record<string, string | number>,
  language: AppLanguage = getLanguage(),
): string {
  return scopedTemplate(SCOPE, template, params, language);
}

/** The plugins a notice is about: one by its name, more by their count. */
export function onboardingPluginCount(names: readonly string[], language: AppLanguage = getLanguage()): string {
  return names.length === 1 ? names[0]! : onboardingTemplate("{count} plugins", { count: names.length }, language);
}

/** Suffix for an install summary when a timeout stopped the queue. */
export function deferredPluginNotice(names: readonly string[], language: AppLanguage = getLanguage()): string {
  return names.length
    ? " " + onboardingTemplate("Deferred until next launch: {names}.", { names: names.join(", ") }, language)
    : "";
}

/** What went wrong in setup. A broker's or the network's own words stay as they are. */
export function onboardingErrorText(error: string, language: AppLanguage = getLanguage()): string {
  const known = onboardingText(error, language);
  return known === error ? localizedUiErrorInLanguage(error, language) : known;
}
