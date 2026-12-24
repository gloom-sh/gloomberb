import { formatTemplate, getLanguage, tcInLanguage, type AppLanguage } from "../../../../i18n";
import { formatCompact } from "../../../../utils/format";
import { isoDay } from "../../../../utils/day-format";
import { formatShortDate } from "../../../../utils/datetime-format";
import { SETTLEMENT_TEXT } from "../credit-boards/model";
import {
  formatBp,
  formatPoints,
  formatQuoted,
  formatQuotedMove,
  formatSpreadRange,
  newerPrintThanLevel,
  noLevelMessage,
  noTradesMessage,
  spreadSummary,
  spreadFigures,
  type CdsQuoteUnit,
  type CdsSpreadLine,
  type CdsTrade,
} from "./model";
import type { StatItem } from "../../../../components";

/** Simplified-Chinese display text for the CDS entry; every other language is returned unchanged. */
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

const UPFRONT_LABEL = /^ABS UPFRONT(?: ([A-Z]{3}))?$/;

function cdsColumnLabel(label: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return label;
  const upfront = UPFRONT_LABEL.exec(label);
  if (upfront) {
    return upfront[1]
      ? cdsTemplate("ABS UPFRONT {currency}", { currency: upfront[1] }, language)
      : cdsText("ABS UPFRONT", language);
  }
  return cdsText(label, language);
}

/** Localize drawn headers without changing the raw columns used by exports and reports. */
export function localizeCdsColumns<C extends { label: string; clockLabel?: string; displayLabel?: string }>(
  columns: readonly C[],
  language: AppLanguage = getLanguage(),
): C[] {
  if (language !== "zh-CN") return [...columns];
  return columns.map((column) => {
    const displayLabel = cdsColumnLabel(column.clockLabel ?? column.label, language);
    return displayLabel === column.label ? column : { ...column, displayLabel };
  });
}

export function cdsObservationLabel(observation: string | undefined, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return observation ?? "last trade";
  return cdsText(observation ?? "last trade", language);
}

/** Localize a footer line assembled by the shared freshness formatter. */
export function cdsFooterLine(line: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return line;
  return line.replace(/ · lag (\d+) days?$/, (_, days: string) => ` · 滞后 ${days} 天`);
}

function cdsStaleLevelText(
  newer: NonNullable<ReturnType<typeof newerPrintThanLevel>>,
  language: AppLanguage,
): string {
  const date = cdsDay(newer.date, language);
  if (newer.value == null) {
    return cdsTemplate("stale: {days} days before the newest print, {date}", {
      days: newer.days,
      date,
    }, language);
  }
  return cdsTemplate("stale: {days} days before the newest print, {quote} on {date}", {
    days: newer.days,
    quote: formatQuoted(newer.unit, newer.value),
    date,
  }, language);
}

function cdsSpreadRange(unit: CdsQuoteUnit, range: { low: number; high: number }, language: AppLanguage = getLanguage()): string {
  const typed = range as Parameters<typeof formatSpreadRange>[1];
  if (language !== "zh-CN") return formatSpreadRange(unit, typed);
  const raw = formatSpreadRange(unit, typed);
  return raw.replace(" to ", " 至 ");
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
  const summaryDay = cdsDay(summary.date, language);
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
        detail: summary.couponBp == null ? dated : `${dated} · ${formatBp(summary.couponBp)} ${cdsText("coupon", language)}`,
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
      value: cdsSpreadRange(unit, summary.range, language),
      detail: cdsTemplate("since {date}", { date: cdsDay(summary.range.since, language) }, language),
    }] : []),
  ];
}

/** Same calendar-day conventions as `formatDay`, without depending on the active global language. */
function cdsDay(value: string, language: AppLanguage): string {
  const day = isoDay(value);
  if (!day) return value || "—";
  if (language === "zh-CN") return day;
  if (language === "zh-TW") return formatShortDate(day, { year: false, day: "2-digit", utc: true, language: "zh-TW" });
  return formatShortDate(day, {
    year: "numeric",
    day: "2-digit",
    utc: true,
    language: "en",
  });
}

export function cdsNoLevelMessage(
  reason: Parameters<typeof noLevelMessage>[0],
  lastLevel: string | null,
  language: AppLanguage = getLanguage(),
): string | null {
  if (language !== "zh-CN") return noLevelMessage(reason, lastLevel);
  if (reason !== "upfront-side-unknown") return null;
  return lastLevel
    ? cdsTemplate("5Y level not derivable after {date}: DTCC prints carry upfront without payer side", { date: lastLevel }, language)
    : cdsText("5Y level not derivable: DTCC prints carry upfront without payer side", language);
}

export function cdsNoTradesMessage(raw: string, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") return raw;
  let match = /^No single-name CDS trades in the last (\d+) days\.$/.exec(raw);
  if (match) return cdsTemplate("No single-name CDS trades in the last {days} days.", { days: Number(match[1]) }, language);
  match = /^No CDS trades for (.+) in the last (\d+) days\.$/.exec(raw);
  if (match) {
    return cdsTemplate("No CDS trades for {name} in the last {days} days.", {
      name: match[1]!, days: Number(match[2]),
    }, language);
  }
  match = /^No CDS issuer matches (.+)\. Closest covered issuers: (.+)\.$/.exec(raw);
  if (match) {
    return cdsTemplate("No CDS issuer matches {query}. Closest covered issuers: {issuers}.", {
      query: match[1]!, issuers: match[2]!,
    }, language);
  }
  match = /^No CDS issuer matches (.+)\.$/.exec(raw);
  if (match) return cdsTemplate("No CDS issuer matches {query}.", { query: match[1]! }, language);
  return raw;
}

export function cdsNoTradesMessageFor(
  params: Parameters<typeof noTradesMessage>[0],
  language: AppLanguage = getLanguage(),
): string {
  return cdsNoTradesMessage(noTradesMessage(params), language);
}

export function cdsUiMessage(text: string, language: AppLanguage = getLanguage()): string {
  if (!text || language !== "zh-CN") return text;
  return cdsText(text, language);
}

export function cdsDisplayNotional(trade: Pick<CdsTrade, "notional" | "notionalCapped">, language: AppLanguage = getLanguage()): string {
  if (trade.notional == null) return "—";
  if (language !== "zh-CN") return `${formatCompact(trade.notional)}${trade.notionalCapped ? "+" : ""}`;
  return `${formatCompact(trade.notional, { locale: language })}${trade.notionalCapped ? "+" : ""}`;
}

export function cdsDisplayUpfront(
  trade: Pick<CdsTrade, "upfront" | "upfrontCurrency">,
  headerCurrency: string | null = null,
  language: AppLanguage = getLanguage(),
): string {
  if (trade.upfront == null) return "—";
  if (language !== "zh-CN") {
    const code = trade.upfrontCurrency && trade.upfrontCurrency !== headerCurrency ? ` ${trade.upfrontCurrency}` : "";
    return `${formatCompact(Math.abs(trade.upfront), { fixedDecimals: true })}${code}`;
  }
  const code = trade.upfrontCurrency && trade.upfrontCurrency !== headerCurrency ? ` ${trade.upfrontCurrency}` : "";
  return `${formatCompact(Math.abs(trade.upfront), { fixedDecimals: true, locale: language })}${code}`;
}
