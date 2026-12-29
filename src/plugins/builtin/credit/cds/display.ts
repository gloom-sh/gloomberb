import { formatTemplate, getLanguage, tcInLanguage, type AppLanguage } from "../../../../i18n";
import { formatCompact } from "../../../../utils/format";
import { formatDay } from "../../../../utils/day-format";
import { SETTLEMENT_TEXT } from "../credit-boards/model";
import {
  formatBp,
  formatNotional,
  formatPoints,
  formatQuoted,
  formatQuotedMove,
  formatSpreadRange,
  formatUpfront,
  newerPrintThanLevel,
  noLevelMessage,
  spreadSummary,
  spreadFigures,
  type CdsNewerPrint,
  type CdsSpreadLine,
  type CdsTrade,
} from "./model";
import type { StatItem } from "../../../../components";

/**
 * What the CDS views draw, in Simplified Chinese; every other language keeps the English passed in.
 * Reports and CSV never come through here.
 */
export function cdsText(text: string, language: AppLanguage = getLanguage()): string {
  return language === "zh-CN" ? tcInLanguage(language, "cds:", text) : text;
}

function cdsTemplate(
  template: string,
  params: Record<string, string | number>,
  language: AppLanguage = getLanguage(),
): string {
  return formatTemplate(cdsText(template, language), params);
}

/** `ABS UPFRONT USD`: the currency every print shares stays as it is. */
function cdsColumnLabel(label: string, language: AppLanguage): string {
  const [, text = label, currency = ""] = /^(ABS UPFRONT)( [A-Z]{3})$/.exec(label) ?? [];
  return `${cdsText(text, language)}${currency}`;
}

/**
 * Localize drawn headers without changing the raw columns used by exports and reports. A column of times
 * takes its label without the zone, which the table adds after it (`最近成交 EST`).
 */
export function localizeCdsColumns<C extends { label: string; clockLabel?: string; displayLabel?: string }>(
  columns: readonly C[],
  language: AppLanguage = getLanguage(),
): C[] {
  if (language !== "zh-CN") return [...columns];
  return columns.map((column) => ({ ...column, displayLabel: cdsColumnLabel(column.clockLabel ?? column.label, language) }));
}

/** A level older than the name's newest print: how much older, and that print's day and quote. */
function cdsStaleLevelText({ days, date, unit, value }: CdsNewerPrint, language: AppLanguage): string {
  return value == null
    ? cdsTemplate("stale: {days} days before the newest print, {date}", { days, date: formatDay(date) }, language)
    : cdsTemplate("stale: {days} days before the newest print, {quote} on {date}", {
      days, quote: formatQuoted(unit, value), date: formatDay(date),
    }, language);
}

/** The 5Y figure band, in Simplified Chinese when the UI asks for it. */
export function cdsSpreadFigures(
  line: CdsSpreadLine,
  trades: readonly CdsTrade[] = [],
  language: AppLanguage = getLanguage(),
): StatItem[] {
  if (language !== "zh-CN") return spreadFigures(line, trades);
  const summary = spreadSummary(line);
  if (!summary) return [];
  const { unit } = summary;
  const newer = newerPrintThanLevel(summary, trades);
  const summaryDay = formatDay(summary.date);
  const day = newer ? `${summaryDay} · ${cdsText("stale", language)}` : summaryDay;
  const dated = summary.settlement ? `${day} · ${cdsText(SETTLEMENT_TEXT, language)}` : day;
  const stale = newer ? {
    tone: "warning" as const,
    detailVariants: [`${summaryDay} · ${cdsStaleLevelText(newer, language)}`, dated],
  } : {};
  return [
    unit === "pts"
      ? {
        id: "spread",
        label: cdsText("5Y upfront", language),
        value: formatPoints(summary.level),
        detail: summary.couponBp == null ? dated
          : `${dated} · ${cdsTemplate("{coupon} coupon", { coupon: formatBp(summary.couponBp) }, language)}`,
        ...stale,
      }
      : {
        id: "spread",
        label: cdsText("5Y spread", language),
        value: formatBp(summary.level),
        detail: dated,
        ...stale,
      },
    ...(summary.change1w != null ? [{ id: "1w", label: cdsText("1W", language), value: formatQuotedMove(unit, summary.change1w) }] : []),
    ...(summary.change1m != null ? [{ id: "1m", label: cdsText("1M", language), value: formatQuotedMove(unit, summary.change1m) }] : []),
    ...(summary.range ? [{
      id: "range",
      label: cdsText("Range", language),
      value: formatSpreadRange(unit, summary.range).replace(" to ", " 至 "),
      detail: cdsTemplate("since {date}", { date: formatDay(summary.range.since) }, language),
    }] : []),
  ];
}

/** What Pro draws in place of the preview's one level: `Upgrade for moves and daily history since 18 Sep 2024`. */
export function cdsLockedHistoryText(historyStart: string | null, language: AppLanguage = getLanguage()): string {
  return historyStart
    ? cdsTemplate("Upgrade for moves and daily history since {date}", { date: formatDay(historyStart) }, language)
    : cdsText("Upgrade for moves and daily history", language);
}

/** What Pro adds under the preview's rows, counted. */
export function cdsLockedRowsText(rows: "issuers" | "trades", count: number, language: AppLanguage = getLanguage()): string {
  return cdsTemplate(rows === "issuers" ? "Upgrade to see {count} more issuers" : count === 1 ? "Upgrade to see {count} trade" : "Upgrade to see {count} trades", { count }, language);
}

/** The same in a terminal table's first column. */
export function cdsLockedRowsShort(rows: "issuers" | "trades", count: number, language: AppLanguage = getLanguage()): string {
  return cdsTemplate(rows === "issuers" ? "Pro: {count} more" : count === 1 ? "Pro: {count} trade" : "Pro: {count} trades", { count }, language);
}

/** Why a name has no level, or none since `lastLevel`. */
export function cdsNoLevelMessage(
  reason: Parameters<typeof noLevelMessage>[0],
  lastLevel: string | null,
  language: AppLanguage = getLanguage(),
): string | null {
  const message = noLevelMessage(reason, lastLevel);
  if (language !== "zh-CN" || !message) return message;
  return lastLevel
    ? cdsTemplate("5Y level not derivable after {date}: DTCC prints carry upfront without payer side", { date: formatDay(lastLevel) }, language)
    : cdsText(message, language);
}

/** The model's `noTradesMessage`, matched back to its template. */
export function cdsNoTradesMessage(message: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return message;
  let match = /^No single-name CDS trades in the last (\d+) days\.$/.exec(message);
  if (match) return cdsTemplate("No single-name CDS trades in the last {days} days.", { days: match[1]! }, language);
  match = /^No CDS trades for (.+) in the last (\d+) days\.$/.exec(message);
  if (match) return cdsTemplate("No CDS trades for {name} in the last {days} days.", { name: match[1]!, days: match[2]! }, language);
  match = /^No CDS issuer matches (.+)\. Closest covered issuers: (.+)\.$/.exec(message);
  if (match) {
    return cdsTemplate("No CDS issuer matches {query}. Closest covered issuers: {issuers}.", { query: match[1]!, issuers: match[2]! }, language);
  }
  match = /^No CDS issuer matches (.+)\.$/.exec(message);
  return match ? cdsTemplate("No CDS issuer matches {query}.", { query: match[1]! }, language) : message;
}

export function cdsDisplayNotional(trade: Pick<CdsTrade, "notional" | "notionalCapped">, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN" || trade.notional == null) return formatNotional(trade);
  return `${formatCompact(trade.notional, { locale: language })}${trade.notionalCapped ? "+" : ""}`;
}

export function cdsDisplayUpfront(
  trade: Pick<CdsTrade, "upfront" | "upfrontCurrency">,
  headerCurrency: string | null = null,
  language: AppLanguage = getLanguage(),
): string {
  if (language !== "zh-CN" || trade.upfront == null) return formatUpfront(trade, headerCurrency);
  const code = trade.upfrontCurrency && trade.upfrontCurrency !== headerCurrency ? ` ${trade.upfrontCurrency}` : "";
  return `${formatCompact(Math.abs(trade.upfront), { fixedDecimals: true, locale: language })}${code}`;
}
