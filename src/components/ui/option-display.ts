import { getLanguage, type AppLanguage } from "../../i18n";
import { zhOnlyText } from "../../i18n/scoped-display";

export interface OptionText {
  label: string;
  /** Only fixed UI copy opts in. Symbols, names and plugin data stay literal. */
  translate?: boolean;
  /** Already formatted text takes precedence over dictionary lookups. */
  displayLabel?: string;
}

interface OptionDetails extends OptionText {
  short?: string;
  displayShort?: string;
  description?: string;
  displayDescription?: string;
  group?: string;
}

/** Keep the source options for callbacks, search and dialogs that outlive a language change. */
export function displayOption<T extends OptionDetails>(option: T, language: AppLanguage = getLanguage()) {
  const shown = (text: string) => option.translate === true ? zhOnlyText(text, language) : text;
  return {
    ...option,
    label: option.displayLabel ?? shown(option.label),
    short: option.displayShort ?? (option.short && shown(option.short)),
    description: option.displayDescription ?? (option.description && shown(option.description)),
    group: option.group && shown(option.group),
    translate: false,
  };
}
