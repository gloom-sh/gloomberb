import {
  formatTemplate,
  getLanguage,
  tcInLanguage,
  tcStrictInLanguage,
  type AppLanguage,
} from ".";

type ScopedParams = Record<string, string | number>;

/**
 * Simplified-Chinese-only display lookup under a mandatory context. Every
 * other language, and every unscoped report/export caller, receives the raw
 * source string unchanged.
 */
export function scopedText(
  context: string,
  text: string,
  language: AppLanguage = getLanguage(),
): string {
  return language === "zh-CN" ? tcStrictInLanguage(language, context, text) : text;
}

/**
 * Strict zh-CN display lookup for a string that already passes through `t()`
 * in other languages. It keeps their existing translation while letting
 * Simplified Chinese use a context-specific meaning.
 */
export function scopedExistingText(
  context: string,
  text: string,
  language: AppLanguage = getLanguage(),
): string {
  return language === "zh-CN"
    ? tcStrictInLanguage(language, context, text)
    : tcInLanguage(language, context, text);
}

/** Translate a fixed client template, then substitute raw data parameters. */
export function scopedTemplate(
  context: string,
  template: string,
  params: ScopedParams,
  language: AppLanguage = getLanguage(),
): string {
  const shown = language === "zh-CN" ? scopedText(context, template, language) : template;
  return formatTemplate(shown, params);
}

/** Like `scopedTemplate`, preserving the previous global `t()` path outside zh-CN. */
export function scopedExistingTemplate(
  context: string,
  template: string,
  params: ScopedParams,
  language: AppLanguage = getLanguage(),
): string {
  const shown = scopedExistingText(context, template, language);
  return formatTemplate(shown, params);
}

/**
 * Simplified-Chinese-only lookup against the shared dictionary. Use this when
 * the caller receives a fixed client label but did not translate it before:
 * English and all other languages keep the source text unchanged.
 */
export function zhOnlyText(text: string, language: AppLanguage = getLanguage()): string {
  return language === "zh-CN" ? tcStrictInLanguage(language, "", text) : text;
}

/** Template form of `zhOnlyText`; parameters are inserted after lookup. */
export function zhOnlyTemplate(
  template: string,
  params: ScopedParams,
  language: AppLanguage = getLanguage(),
): string {
  return formatTemplate(zhOnlyText(template, language), params);
}

/**
 * Localize column headings without mutating their stable `label` or `id`.
 * Time columns show `clockLabel` in the table and receive the zone suffix
 * elsewhere, so a localized time header is derived from that same word.
 */
export function localizeScopedColumns<
  C extends { label: string; clockLabel?: string; displayLabel?: string },
>(
  context: string,
  columns: readonly C[],
  language: AppLanguage = getLanguage(),
): C[] {
  if (language !== "zh-CN") return [...columns];
  return columns.map((column) => {
    const heading = column.clockLabel ?? column.label;
    const displayLabel = scopedText(context, heading, language);
    return displayLabel === heading ? column : { ...column, displayLabel };
  });
}

/**
 * Keep a terminal keycap's literal mnemonic suffix while translating the
 * action's words. The returned leading space is what the key-hint composer
 * expects between keycap and action.
 */
export function scopedHint(
  context: string,
  action: string,
  englishSuffix: string,
  language: AppLanguage = getLanguage(),
): string {
  if (language !== "zh-CN") return englishSuffix;
  const translated = scopedText(context, action, language);
  return translated === action ? englishSuffix : ` ${translated}`;
}
