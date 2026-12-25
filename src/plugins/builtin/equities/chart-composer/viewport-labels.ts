import type { ChartResolution } from "../../../../components/chart/core/types";
import { chartBarSizeName, chartBarSizeParts, isManualChartResolution, type ManualChartResolution } from "../../../../time-series/resolution";
import { formatShortDate } from "../../../../utils/datetime-format";
import { getLanguage, type AppLanguage } from "../../../../i18n";
import { periodDayText } from "../../../../market-data/market/period-return";

const RESOLUTION_LABELS: Record<ManualChartResolution | "auto", string> = {
  auto: "Auto",
  "1m": "1m",
  "5m": "5m",
  "15m": "15m",
  "30m": "30m",
  "45m": "45m",
  "1h": "1h",
  "1d": "D",
  "1wk": "W",
  "1mo": "M",
};

// Months take MO beyond one (3MO), as 3M and 6M are ranges in the same bar.
const BUILT_UNIT_LABELS = { m: "m", h: "h", d: "D", wk: "W", mo: "MO" } as const;

/** The one way chart intervals are labelled. */
export function formatChartResolution(resolution: ChartResolution): string {
  if (resolution === "auto" || isManualChartResolution(resolution)) return RESOLUTION_LABELS[resolution];
  const parts = chartBarSizeParts(resolution);
  return parts ? `${parts.count}${BUILT_UNIT_LABELS[parts.unit]}` : resolution;
}

const BAR_SIZE_UNIT_ZH: Record<string, string> = { m: "分钟", h: "小时", d: "日", wk: "周", mo: "月" };

function displayBarSizeName(resolution: Exclude<ChartResolution, "auto">, language: AppLanguage): string {
  if (language !== "zh-CN") return chartBarSizeName(resolution);
  const parts = chartBarSizeParts(resolution);
  return parts ? `${parts.count} ${BAR_SIZE_UNIT_ZH[parts.unit]}` : resolution;
}

export function describeChartResolution(resolution: ChartResolution, language: AppLanguage = getLanguage()): string {
  if (language !== "zh-CN") {
    if (resolution === "auto") return "Choose an interval automatically for the active range.";
    return `Use ${chartBarSizeName(resolution)} observations.`;
  }
  if (resolution === "auto") return "为当前区间自动选择时间粒度。";
  return `使用 ${displayBarSizeName(resolution, language)}观测值。`;
}

const viewportDateFormatters = new Map<string, Intl.DateTimeFormat | null>();

function viewportDateFormatter(timeZone: string, language: AppLanguage): Intl.DateTimeFormat | null {
  const locale = language === "zh-CN" ? "zh-CN" : "en-US";
  const key = `${locale}:${timeZone}`;
  let formatter = viewportDateFormatters.get(key);
  if (formatter === undefined) {
    try {
      formatter = new Intl.DateTimeFormat(locale, {
        timeZone,
        year: "numeric",
        month: language === "zh-CN" ? "numeric" : "short",
        day: "numeric",
      });
    } catch {
      // Intentional ignore: unsupported exchange time zones fall back to UTC.
      formatter = null;
    }
    viewportDateFormatters.set(key, formatter);
  }
  return formatter;
}

function calendarParts(date: Date, timeZone: string, language: AppLanguage): {
  key: string; year: number; month: number; day: number; label: string;
} {
  const formatter = viewportDateFormatter(timeZone, language) ?? viewportDateFormatter("UTC", language)!;
  const parts = formatter.formatToParts(date);
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  const year = Number(part("year"));
  const month = part("month");
  const day = part("day");
  const label = language === "zh-CN"
    ? `${Number(month)}月${Number(day)}日`
    : `${month} ${day}`;
  return { key: `${part("year")}-${month}-${day}`, year, month: Number(month), day: Number(day), label };
}

/**
 * A fixed chart window as the bar states it: one exchange session reads as
 * "Sep 23 session", a longer window as "Sep 17 to Sep 23". Dates are taken in
 * the exchange's zone, so a session that crosses UTC midnight stays one day;
 * a window of calendar days (YYYY-MM-DD) names those days.
 */
export function formatChartDateWindow(
  window: { start: string; end: string },
  timeZone = "UTC",
  now = new Date(),
  language: AppLanguage = "en",
): string | undefined {
  const start = new Date(window.start);
  const end = new Date(window.end);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) return undefined;
  // A window of calendar days (2025-12-31 to 2026-10-20) names those days, not UTC midnight in the exchange's zone.
  const calendarDays = [window.start, window.end].every((value) => /^\d{4}-\d{2}-\d{2}$/.test(value));
  const requestedZone = calendarDays ? "UTC" : timeZone;
  const zone = viewportDateFormatter(requestedZone, language) ? requestedZone : "UTC";
  const first = calendarParts(start, zone, language);
  const last = calendarParts(end, zone, language);
  if (language === "zh-CN") {
    const firstLabel = `${first.year}年${first.label}`;
    const lastLabel = first.year === last.year ? last.label : `${last.year}年${last.label}`;
    return first.key === last.key ? `${firstLabel}交易时段` : `${firstLabel}至${lastLabel}`;
  }
  const currentYear = calendarParts(now, zone, language).year;
  const withYear = first.year !== currentYear || last.year !== currentYear;
  const label = (entry: typeof first) => withYear ? `${entry.label} ${entry.year}` : entry.label;
  return first.key === last.key ? `${label(first)} session` : `${label(first)} to ${label(last)}`;
}

/** Comparison as-of text: a full Chinese date plus partial/close, or the existing English form. */
export function formatChartComparisonAsOf(
  endDay: string,
  currentYear: number,
  intraday: boolean,
  language: AppLanguage = getLanguage(),
): string {
  if (language === "zh-CN") {
    const date = formatShortDate(endDay, { year: "numeric", day: "numeric", utc: true, language });
    return `${date} ${intraday ? "部分交易" : "收盘"}`;
  }
  return `${periodDayText(endDay, currentYear)} ${intraday ? "partial" : "close"}`;
}
