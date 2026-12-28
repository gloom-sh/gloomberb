import { useMemo } from "react";
import type { DataTableCell, DataTableColumn } from "../../../../components";
import { getTableWidth } from "../../../../components/ui/table-layout";
import { useLocalizedColumns } from "../../shared/column-fit";
import { ccassParticipantSuffix, type HkCcassBigChangeRow } from "../../../../api-client/hk-ccass";
import { dayCell } from "../../../../components/ui/day-cell";
import { getLanguage, tc } from "../../../../i18n";
import { formatShortDate } from "../../../../utils/datetime-format";
import { registeredName } from "../../../../tickers/company-name";

export const ccassText = (text: string) => tc("ccass", text);

// CSV and rendered reports use the original names and category codes.
export function ccassCell(original: string, text = ccassText(original)) {
  return text === original ? { text } : { text, value: original, reportText: original };
}

export function ccassStockCell(row: Pick<HkCcassBigChangeRow, "stockName" | "stockNameZh" | "symbol">) {
  const original = row.stockName || row.stockNameZh || row.symbol;
  const text = getLanguage() === "zh-CN" ? row.stockNameZh?.trim() || row.stockName?.trim() || row.symbol : original;
  return ccassCell(original, text);
}

export function ccassParticipantCell(name: string, id: string | null): DataTableCell {
  // The two clearing links share a name. Keep their suffix visible even when the name is clipped.
  const suffix = ccassParticipantSuffix(id);
  name = registeredName(name);
  if (!suffix) return { text: name };
  const keepEnd = ccassText(suffix);
  return { ...ccassCell(name + suffix, name + keepEnd), keepEnd };
}

export function ccassDay(value: string): DataTableCell {
  const cell = dayCell(value);
  return (getLanguage() === "zh-CN" || getLanguage() === "zh-TW") && typeof cell.value === "string"
    ? { ...cell, text: cell.value, reportText: formatShortDate(cell.value, { day: "2-digit", utc: true, language: "en" }) }
    : cell;
}

export function ccassHint(title: string, suffix: string) {
  const translated = ccassText(title);
  return { title: translated, label: translated === title ? suffix : ` ${translated}` };
}

// The boards give their name column all remaining space before labels are translated.
// Let it absorb wider headings while keeping the participant or stock name readable.
export function useCcassColumns<C extends DataTableColumn>(base: readonly C[], width: number) {
  const columns = useLocalizedColumns(base, "ccass");
  return useMemo(() => {
    if (!columns.some((column) => column.displayLabel)) return columns;
    const drawn = columns.map((column) => ({ ...column, label: column.displayLabel ?? column.label }));
    const overflow = getTableWidth(drawn) - width;
    if (overflow <= 0) return columns;
    return columns.map((column) => column.id === "stock" || column.id === "name"
      ? { ...column, width: Math.max(14, column.width - overflow) }
      : column);
  }, [columns, width]);
}
