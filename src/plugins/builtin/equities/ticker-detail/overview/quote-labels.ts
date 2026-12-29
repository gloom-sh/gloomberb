import { tc } from "../../../../../i18n";

/** Market-data labels that share a word with a control, such as a price Close and a Close button. */
export function quoteText(text: string): string {
  return tc("quote:", text);
}
