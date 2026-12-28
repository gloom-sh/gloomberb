import type { DataTableCell, DataTableColumn } from "../../../../components";
import { getLanguage, type AppLanguage } from "../../../../i18n";
import { displayCell, localizeScopedColumns, scopedHint, scopedTemplate, scopedText } from "../../../../i18n/scoped-display";

/** The alerts' own words, in Simplified Chinese; every other language keeps the English passed in. */
const SCOPE = "alerts:";

export function alertsText(text: string, language: AppLanguage = getLanguage()): string {
  return scopedText(SCOPE, text, language);
}

export function alertsTemplate(
  template: string,
  params: Record<string, string | number>,
  language: AppLanguage = getLanguage(),
): string {
  return scopedTemplate(SCOPE, template, params, language);
}

/** A rule's state: `Alerted` is one here and a heading for when elsewhere, so states have their own scope. */
export function alertStateText(state: string, language: AppLanguage = getLanguage()): string {
  return scopedText("alert-state:", state, language);
}

export function alertsHint(action: string, englishSuffix: string, language: AppLanguage = getLanguage()): string {
  return scopedHint(SCOPE, action, englishSuffix, language);
}

/** A cell drawn translated; the CSV and the pane's report keep `english`. */
export const alertsCell = (english: string, shown = alertsText(english)): DataTableCell => displayCell(english, shown);

export function localizeAlertColumns<C extends DataTableColumn>(columns: readonly C[], language: AppLanguage = getLanguage()): C[] {
  return localizeScopedColumns(SCOPE, columns, language);
}

/** A controlled FX rate's fixed basis, as a sentence starts: `Official wholesale rate`. */
export function displayFxRateBasis(control: { kind: string }, language: AppLanguage = getLanguage()): string {
  return alertsText(`${control.kind[0]!.toUpperCase()}${control.kind.slice(1)} rate`, language);
}
