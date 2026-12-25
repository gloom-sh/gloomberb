import { getLanguage, type AppLanguage } from "../../i18n";
import { tcInLanguage } from "../../i18n";
import {
  scopedExistingText,
  scopedTemplate,
  scopedText,
} from "../../i18n/scoped-display";
import { localizeAmbiguousNumberMessage } from "../../utils/decimal-comma";

const ONBOARDING_CONTEXT = "onboarding:";

export function onboardingText(text: string, language: AppLanguage = getLanguage()): string {
  return scopedText(ONBOARDING_CONTEXT, text, language);
}

export function onboardingTemplate(
  template: string,
  params: Record<string, string | number>,
  language: AppLanguage = getLanguage(),
): string {
  return scopedTemplate(ONBOARDING_CONTEXT, template, params, language);
}

/** Preserve onboarding copy that already used `t()` outside zh-CN. */
export function onboardingExistingText(text: string, language: AppLanguage = getLanguage()): string {
  return scopedExistingText(ONBOARDING_CONTEXT, text, language);
}

/** A fixed count of plugins; plugin names and counts stay exact. */
export function onboardingPluginCount(
  count: number,
  singleName: string,
  language: AppLanguage = getLanguage(),
): string {
  if (count === 1) return singleName;
  return language === "zh-CN" ? `${count} 个插件` : `${count} plugins`;
}

const CLIENT_POSITION_ERRORS = new Set([
  "Use a ticker symbol",
  "No exact ticker match",
  "Search is busy",
  "Ticker lookup failed",
  "Enter a ticker symbol.",
  "Average cost must be a number.",
  "Shares must be a number.",
  "Contracts must be a number.",
  "Shares cannot be 0. Enter a negative number for a short.",
  "Contracts cannot be 0. Enter a negative number for a short.",
  "No price yet. Enter the average cost.",
  "Search is busy, try again in a moment.",
  "Could not add that position.",
  "  already added",
]);

/**
 * Translate only client-owned onboarding errors. Provider, broker and network
 * error text that does not match one of these complete patterns passes through
 * verbatim.
 */
export function onboardingErrorText(error: string | null | undefined, language: AppLanguage = getLanguage()): string {
  if (!error) return "";
  if (CLIENT_POSITION_ERRORS.has(error)) return tcInLanguage(language, ONBOARDING_CONTEXT, error);
  if (language !== "zh-CN") return error;
  const direct = onboardingText(error, language);
  if (direct !== error) return direct;
  const numeric = localizeAmbiguousNumberMessage(error, language);
  if (numeric !== error) return numeric;
  const unknownBroker = /^Unknown broker "(.+)"\.$/.exec(error);
  if (unknownBroker) return `未知券商“${unknownBroker[1]}”。`;
  const noPosition = /^No position (.+) is listed\.$/.exec(error);
  if (noPosition) {
    const symbol = /^"(.+)"$/.exec(noPosition[1]!)?.[1];
    return symbol ? `未列出代码为 ${symbol} 的持仓。` : "未列出该索引处的持仓。";
  }
  const install = /^Could not install (.+)\.$/.exec(error);
  if (install) return `无法安装 ${install[1]}。`;
  return error;
}
