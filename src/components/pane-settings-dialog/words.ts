import { getLanguage, t } from "../../i18n";
import { scopedTemplate, scopedText } from "../../i18n/scoped-display";
import { fixedIncomeText } from "../../plugins/builtin/credit/fixed-income/display";
import { chartSettingText } from "../../plugins/builtin/equities/chart-composer/series-display";
import type { PaneSettingField } from "../../types/plugin";

/** The panes whose settings have words of their own: `Resolution` is a bar size on a chart, `Euro` a region's credit. */
const PANE_WORDS: Record<string, (text: string) => string> = {
  "chart-composer": chartSettingText,
  "fixed-income": fixedIncomeText,
  "market-valuation": (text) => scopedText("val:", text),
  "quote-monitor": (text) => {
    const max = /^Enter up to (\d+) tickers separated by commas\.$/.exec(text)?.[1];
    return max ? scopedTemplate("quote-monitor:", "Enter up to {max} tickers separated by commas.", { max })
      : scopedText("quote-monitor:", text);
  },
  "time-sales": (text) => scopedText("tape:", text),
  "treasury-auctions": fixedIncomeText,
};

/** A pane's settings as Simplified Chinese draws them. What is saved, and what the remote reads, keeps the English. */
export function shownPaneSettings(paneType: string | undefined, fields: PaneSettingField[]): PaneSettingField[] {
  // Only the fixed book columns opt in. Collection names and saved field values are data.
  if (paneType === "portfolio-list" && getLanguage() === "zh-CN") {
    return fields.map(field => {
      if (field.key !== "columnIds" || field.type !== "ordered-multi-select") return field;
      return { ...field, options: field.options.map(option => {
        if (option.value === "spread_pct") return { ...option, label: scopedText("book:", "SPR%") };
        if (option.value !== "book_time") return option;
        return { ...option, label: scopedText("book:", "BOOK"), description: option.description && t(option.description) };
      }) };
    });
  }
  const words = getLanguage() === "zh-CN" && paneType ? PANE_WORDS[paneType] : undefined;
  if (!words) return fields;
  const shown = <T extends { label: string; description?: string }>(entry: T): T => ({
    ...entry, label: words(entry.label), ...(entry.description ? { description: words(entry.description) } : {}),
  });
  return fields.map((field) => "options" in field ? { ...shown(field), options: field.options.map(shown) } : shown(field));
}
