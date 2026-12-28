import { getLanguage, type AppLanguage } from "../../../../i18n";
import { scopedText } from "../../../../i18n/scoped-display";
import type { StatDef } from "./defs";

export function statText(text: string, language: AppLanguage = getLanguage()): string {
  return scopedText("ecst:", text, language);
}

/** The same short English heading can describe different measures across countries. */
export function statName(stat: StatDef, form: "short" | "name", language: AppLanguage = getLanguage()): string {
  const original = form === "short" ? stat.shortLabel : stat.label;
  if (language !== "zh-CN") return original;
  const label = scopedText(`ecst:${form}:`, stat.seriesId, language);
  return label === stat.seriesId ? original : label;
}
