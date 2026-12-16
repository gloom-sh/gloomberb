import { tc } from "../../../../i18n";

export function screenText(text: string): string {
  return tc("eqs:", text);
}

/** Preserve mnemonic suffixes such as [a]dd filter in English. */
export function screenHint(action: string, suffix: string): string {
  const label = screenText(action);
  return label === action ? suffix : ` ${label}`;
}

/** Keep the source label for CSV and reports while rendering the localized header. */
export function screenHeader(label: string) {
  return { label, displayLabel: screenText(label) };
}
