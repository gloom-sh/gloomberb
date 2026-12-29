import type { DataTableColumn } from "../../../../components";
import { tableColumnWidth } from "../../../../components/ui/table-layout";
import { getLanguage, tc } from "../../../../i18n";
import { epsBasisPair, epsBasisWords, type EpsBasisName } from "../../shared/earnings-report";
import { datedYear, shortDate, weekday } from "./format";

export const earningsText = (text: string) => tc("earnings", text);

// Both tables decide which columns fit before the shared table draws them.
export function earningsColumn<C extends DataTableColumn>(column: C): C {
  const displayLabel = tc("table-header", column.label);
  if (displayLabel === column.label) return column;
  return { ...column, displayLabel, width: tableColumnWidth({ ...column, label: displayLabel }) };
}

// The CSV and rendered-view reports use the same vocabulary as the headless report.
export function earningsCell(original: string, text = earningsText(original)) {
  return text === original ? { text } : { text, value: original, reportText: original };
}

export function earningsDate(date: string, year = false) {
  if (getLanguage() === "zh-CN") return year ? date : date.slice(5);
  return year ? datedYear(date) : shortDate(date);
}

export function earningsDay(date: string) {
  return `${earningsText(weekday(date))} ${earningsDate(date)}`;
}

/**
 * What the EPS beside it is measured on, in words: the basis it shares with its estimate, both where they differ
 * ("GAAP vs Adjusted"), and only the known one where the other is not. Exports keep the pair (`street/unknown`).
 */
export function earningsBasisCell(actual?: EpsBasisName | "basic" | null, estimate?: EpsBasisName | null) {
  const words = [...new Set([actual, estimate].map(epsBasisWords))].filter(Boolean).map(earningsText);
  return earningsCell(epsBasisPair(actual, estimate), words.join(" vs "));
}

/** " (adjusted)" after an EPS; nothing where no source states its basis. */
export const earningsBasisNote = (basis?: EpsBasisName | null) => (basis && basis !== "unknown" ? ` (${earningsText(basis)})` : "");

// English shortcuts complete a word with the key. A translated label follows the key in full.
export function earningsHint(title: string, suffix: string) {
  const translated = earningsText(title);
  return { label: translated === title ? suffix : ` ${translated}`, title: translated };
}
