import type { ChartResolution } from "../../../../components/chart/core/types";
import { getLanguage } from "../../../../i18n";
import { chartTemplate, chartText } from "../../../../components/chart/chart-text";
import { formatShortDate } from "../../../../utils/datetime-format";
import { chartBarSizeName, chartBarSizeParts, isManualChartResolution, type ManualChartResolution } from "../../../../time-series/resolution";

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

export function describeChartResolution(resolution: ChartResolution): string {
  if (resolution === "auto") return chartText("Choose an interval automatically for the active range.");
  const parts = getLanguage() === "zh-CN" ? chartBarSizeParts(resolution) : null;
  return chartTemplate("Use {size} observations.", {
    size: parts ? `${parts.count} ${chartText(`bar-size:${parts.unit}`)}` : chartBarSizeName(resolution),
  });
}

const viewportDateFormatters = new Map<string, Intl.DateTimeFormat | null>();

function viewportDateFormatter(timeZone: string): Intl.DateTimeFormat | null {
  let formatter = viewportDateFormatters.get(timeZone);
  if (formatter === undefined) {
    try {
      formatter = new Intl.DateTimeFormat("en-US", {
        timeZone,
        year: "numeric",
        month: "short",
        day: "numeric",
      });
    } catch {
      // Intentional ignore: unsupported exchange time zones fall back to UTC.
      formatter = null;
    }
    viewportDateFormatters.set(timeZone, formatter);
  }
  return formatter;
}

function calendarParts(date: Date, timeZone: string): { key: string; year: number; label: string } {
  const formatter = viewportDateFormatter(timeZone) ?? viewportDateFormatter("UTC")!;
  const parts = formatter.formatToParts(date);
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  const year = Number(part("year"));
  return { key: `${part("year")}-${part("month")}-${part("day")}`, year, label: `${part("month")} ${part("day")}` };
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
): string | undefined {
  const start = new Date(window.start);
  const end = new Date(window.end);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) return undefined;
  // A window of calendar days (2025-12-31 to 2026-10-20) names those days, not UTC midnight in the exchange's zone.
  const calendarDays = [window.start, window.end].every((value) => /^\d{4}-\d{2}-\d{2}$/.test(value));
  const requestedZone = calendarDays ? "UTC" : timeZone;
  const zone = viewportDateFormatter(requestedZone) ? requestedZone : "UTC";
  const first = calendarParts(start, zone);
  const last = calendarParts(end, zone);
  const currentYear = calendarParts(now, zone).year;
  const withYear = first.year !== currentYear || last.year !== currentYear;
  const label = (entry: typeof first, date: Date) => getLanguage() === "zh-CN"
    ? formatShortDate(date, { year: withYear ? "numeric" : false, timeZone: zone })
    : withYear ? `${entry.label} ${entry.year}` : entry.label;
  return first.key === last.key
    ? chartTemplate("{date} session", { date: label(first, start) })
    : chartTemplate("{start} to {end}", { start: label(first, start), end: label(last, end) });
}
