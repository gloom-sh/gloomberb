import { getLanguage, tcInLanguage, type AppLanguage } from "../../../../i18n";

/**
 * A registered series' name as the chart draws it, where the dictionary has it under `series:`. The ticker in
 * front (`AAPL · 5Y CDS spread`, `AAPL 5Y CDS spread`) stays, and any other label is returned as it is: the
 * registry, saved charts, search and reports keep the English.
 */
export function seriesDisplayName(label: string, language: AppLanguage = getLanguage()): string {
  if (language === "en") return label;
  const starts = [0, ...[...label.matchAll(/ · /g)].map((match) => match.index + 3), label.indexOf(" ") + 1];
  for (const start of starts) {
    // The name is the whole key: no unscoped word stands in for a series the dictionary does not have.
    const name = tcInLanguage(language, `series:${label.slice(start)}`, "");
    if (name) return label.slice(0, start) + name;
  }
  return label;
}

/** The name in a table: the CSV and the pane's report keep the English one. */
export function seriesNameCell(name: string, language: AppLanguage = getLanguage()) {
  const text = seriesDisplayName(name, language);
  return text === name ? { text } : { text, value: name, reportText: name };
}
