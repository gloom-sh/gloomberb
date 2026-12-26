import { formatTemplate, getLanguage, tcInLanguage, type AppLanguage } from ".";

type ScopedParams = Record<string, string | number>;

/**
 * Text a pane draws in Simplified Chinese; every other language keeps the English passed in. A word that belongs
 * to one part of the app is looked up under that part's scope (`alerts:Move`), then without it, so a plain entry
 * is only for a word that means the same in every pane. Reports, CSV and saved settings never come through here.
 * The kit translates the labels it is given in every language: pass it this text only where that must differ.
 */
export function scopedText(context: string, text: string, language: AppLanguage = getLanguage()): string {
  return language === "zh-CN" ? tcInLanguage(language, context, text) : text;
}

/** A fixed client template, translated, then its raw data put in. */
export function scopedTemplate(
  context: string,
  template: string,
  params: ScopedParams,
  language: AppLanguage = getLanguage(),
): string {
  return formatTemplate(scopedText(context, template, language), params);
}

/** `scopedText` without a scope, for text that means one thing wherever it is drawn. */
export function zhOnlyText(text: string, language: AppLanguage = getLanguage()): string {
  return scopedText("", text, language);
}

/** Template form of `zhOnlyText`. */
export function zhOnlyTemplate(template: string, params: ScopedParams, language: AppLanguage = getLanguage()): string {
  return scopedTemplate("", template, params, language);
}

/** The Chinese a row is drawn with, for a filter that reads the row's English; nothing in any other language. */
export function zhSearchText(label: string): string {
  const shown = zhOnlyText(label);
  return shown === label ? "" : `${shown} `;
}

/**
 * A button's `displayLabel` where Simplified Chinese has its own word for it, else nothing: the kit draws a
 * `displayLabel` as given, so English passed there would keep it from translating `label` in the other languages.
 */
export function ownLabel(label: string, shown: string): string | undefined {
  return shown === label ? undefined : shown;
}

/**
 * Column headings drawn in Simplified Chinese; their `label` and `id` stay, for reports, CSV and saved sorts.
 * A time column draws its `clockLabel` and names the zone elsewhere, so its heading is that word's.
 */
export function localizeScopedColumns<C extends { label: string; clockLabel?: string; displayLabel?: string }>(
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

/** A table cell drawn translated: the CSV and the pane's report keep the English one. */
export function displayCell(text: string, shown: string): { text: string; value?: string; reportText?: string } {
  return shown === text ? { text } : { text: shown, value: text, reportText: text };
}

/** A footer key: `[d]elete` in English, `[d] 删除` in Simplified Chinese. */
export function scopedHint(
  context: string,
  action: string,
  englishSuffix: string,
  language: AppLanguage = getLanguage(),
): string {
  const text = scopedText(context, action, language);
  return text === action ? englishSuffix : ` ${text}`;
}
