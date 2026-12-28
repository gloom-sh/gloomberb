import { getLanguage } from "../../i18n";
import { scopedText } from "../../i18n/scoped-display";
import { fixedIncomeText } from "../../plugins/builtin/credit/fixed-income/display";
import { chartSettingText } from "../../plugins/builtin/equities/chart-composer/series-display";
import type { PaneSettingField } from "../../types/plugin";

/** The panes whose settings have words of their own: `Resolution` is a bar size on a chart, `Euro` a region's credit. */
const PANE_WORDS: Record<string, (text: string) => string> = {
  "chart-composer": chartSettingText,
  "fixed-income": fixedIncomeText,
  "market-valuation": (text) => scopedText("val:", text),
  "time-sales": (text) => scopedText("tape:", text),
  "treasury-auctions": fixedIncomeText,
};

/** A pane's settings as Simplified Chinese draws them. What is saved, and what the remote reads, keeps the English. */
export function shownPaneSettings(paneType: string | undefined, fields: PaneSettingField[]): PaneSettingField[] {
  const words = getLanguage() === "zh-CN" && paneType ? PANE_WORDS[paneType] : undefined;
  if (!words) return fields;
  const shown = <T extends { label: string; description?: string }>(entry: T): T => ({
    ...entry, label: words(entry.label), ...(entry.description ? { description: words(entry.description) } : {}),
  });
  return fields.map((field) => "options" in field ? { ...shown(field), options: field.options.map(shown) } : shown(field));
}
