import { tc } from "../../../../i18n";

export function screenText(text: string): string {
  return tc("eqs:", text);
}

/** Preserve mnemonic suffixes such as [a]dd filter in English. */
export function screenHint(action: string, suffix: string): string {
  const label = screenText(action);
  return label === action ? suffix : ` ${label}`;
}
