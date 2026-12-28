import { getLanguage, type AppLanguage } from "../../../../i18n";
import { scopedText } from "../../../../i18n/scoped-display";

const CONTEXT = "account:";

export function accountText(text: string, language: AppLanguage = getLanguage()): string {
  return scopedText(CONTEXT, text, language);
}

