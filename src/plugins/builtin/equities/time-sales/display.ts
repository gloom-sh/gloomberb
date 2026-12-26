import type { DataTableColumn } from "../../../../components";
import { getLanguage, type AppLanguage } from "../../../../i18n";
import { scopedText, scopedTemplate } from "../../../../i18n/scoped-display";
import { MISSING_VALUE } from "../../../../utils/format";
import { tapeConditionWords, tapePrice, tapeQuantity } from "./model";

export function tapeText(text: string, language: AppLanguage = getLanguage()): string {
  return scopedText("tape:", text, language);
}

export function tapeTemplate(template: string, params: Record<string, string | number>): string {
  return scopedTemplate("tape:", template, params);
}

// The two LOTS and VENUE columns have identical export labels. Only the headings name the side.
const sideHeadings: Record<string, string> = {
  bidSize: "BID LOTS", askSize: "ASK LOTS", bidExchange: "BID VENUE", askExchange: "ASK VENUE",
};
const titles: Record<string, string> = {
  tape: "Tape", bidExchange: "Bid venue", askExchange: "Ask venue",
  bidSize: "Bid size in round lots", askSize: "Ask size in round lots", spread: "Spread in basis points",
};

export function tapeColumns(columns: DataTableColumn[], language: AppLanguage): DataTableColumn[] {
  if (language !== "zh-CN") return columns;
  return columns.map((column) => {
    const heading = sideHeadings[column.id] ?? column.label;
    const title = titles[column.id];
    return {
      ...column,
      displayLabel: column.id === "tape" ? column.label : tapeText(heading, language),
      ...(title ? { title: tapeText(title, language) } : {}),
    };
  });
}

// Specialized reporting rules retain their English names until their meanings are confirmed.
const translatedConditions = new Set([
  "odd lot", "ext hours", "ext hours late", "late", "open", "official open",
  "reopen", "close", "official close", "corrected close", "avg price", "cross",
]);

export function shownTapeConditions(codes: readonly string[]): string {
  return tapeConditionWords(codes, (word) => translatedConditions.has(word) ? tapeText(word) : word);
}

export function tapeRange(low: number | null, high: number | null, digits: number): string {
  return tapeTemplate("{low} to {high}", { low: tapePrice(low, digits), high: tapePrice(high, digits) });
}

export function tapeRank(value: number | null): string {
  return value == null ? tapeTemplate("last pctl {p}", { p: MISSING_VALUE })
    : tapeTemplate("last {p} pctl", { p: value.toFixed(0) });
}

export function tapeLots(size: number, exchange: string): string {
  return tapeTemplate("{n} round lots · {exchange}", { n: tapeQuantity(size), exchange });
}
