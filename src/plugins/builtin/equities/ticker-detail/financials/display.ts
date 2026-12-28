import { formatTemplate, getLanguage, tc } from "../../../../../i18n";
import { formatDay } from "../../../../../utils/day-format";
import { financialPeriodEndLabel, type FinancialGrowthBasis } from "./model";

export const financialText = (label: string) => tc("financial:", label);
export const financialTemplate = (template: string, params: Record<string, string | number>) => formatTemplate(financialText(template), params);

// A cash flow and a balance can share a caption (e.g. Net PPE). Keep the model's unit suffix verbatim.
export function financialLineLabel(row: { kind: "metric" | "group"; id: string; key?: string; label: string; unitLabel: string }): string {
  const field = row.kind === "group" ? row.id : row.key;
  const label = field ? tc("financial." + field + ":", row.label) : financialText(row.label);
  return label + row.unitLabel.slice(row.label.length);
}

export function financialValueText(value: string): string {
  return value === "no D&A" ? financialText(value) : value;
}

export function financialDay(end: string): string {
  return getLanguage() === "zh-CN" ? end : formatDay(end);
}

export function displayedPeriodEnd(end: string, basis?: FinancialGrowthBasis | null): string {
  if (getLanguage() !== "zh-CN") return financialPeriodEndLabel(end, basis);
  return basis ? end + " · " + financialText(basis) : end;
}
