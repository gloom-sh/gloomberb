import { getLanguage, type AppLanguage } from "../../../../i18n";
import { scopedText } from "../../../../i18n/scoped-display";
import { VOLATILITY_INDICES } from "../../shared/volatility-indices";
import { termStateLabel, type TermState, type VolatilityBoardRow } from "./model";

const MEASURES = new Map<string, string>(VOLATILITY_INDICES.flatMap((definition) =>
  "measures" in definition ? [[definition.id, definition.measures]] : []));

export function volatilityText(text: string, language: AppLanguage = getLanguage()): string {
  return scopedText("volatility:", text, language);
}

/** Keep the feed key, table id and export wording independent of the displayed coverage. */
export function boardName(row: Pick<VolatilityBoardRow, "id" | "label">, language: AppLanguage): string {
  const raw = MEASURES.get(row.id) ?? row.label;
  if (language !== "zh-CN") return raw;
  const name = scopedText("volatility:covers:", row.id, language);
  return name === row.id ? raw : name;
}

export function shownTermState(state: TermState, language: AppLanguage): string | null {
  const raw = termStateLabel(state);
  return raw === null ? null : volatilityText(raw, language);
}
