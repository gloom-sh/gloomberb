import type { AppLanguage } from "../../../../i18n";
import { DATA_SERVICE_UNREACHABLE_MESSAGE } from "../../../../utils/network-failure";
import { fixedIncomeTemplate, fixedIncomeText } from "../fixed-income/display";

/** Only a registered FRED series identifies the rating and region, never a provider's title. */
export function creditIndexName(seriesId: string, language: AppLanguage): string | undefined {
  if (language !== "zh-CN") return undefined;
  const key = `credit:${seriesId}`;
  const name = fixedIncomeText(key, language);
  return name === key ? undefined : name;
}

/** The loader appends a count when all requested series fail together. */
export function creditLoadError(error: string | null, count: number, language: AppLanguage): string | null {
  if (language !== "zh-CN") return error;
  if (error === DATA_SERVICE_UNREACHABLE_MESSAGE) return fixedIncomeText(error, language);
  if (count > 1 && error === `${DATA_SERVICE_UNREACHABLE_MESSAGE} (${count} series)`) {
    return fixedIncomeTemplate("{reason} ({count} series)", {
      reason: fixedIncomeText(DATA_SERVICE_UNREACHABLE_MESSAGE, language), count,
    }, language);
  }
  return error;
}
