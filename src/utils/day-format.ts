import { dayNeedsNoYear, formatClockTime, formatFilingDate, formatShortDate, parseDisplayDate, type DisplayDateValue } from "./datetime-format";
import { MISSING_VALUE } from "./format";
import { readerClockZone } from "./utc-time";

const ISO_DAY = /^(\d{4}-\d{2}-\d{2})(?:$|[T ])/;

/** A UTC calendar day (`YYYY-MM-DD`) for a Date or epoch ms. */
export function utcDay(value: Date | number): string {
  return (value instanceof Date ? value : new Date(value)).toISOString().slice(0, 10);
}

/**
 * The calendar day a value names, as an ISO day (`2026-08-21`): the day an ISO date or timestamp
 * string starts with, as written, or a Date or epoch read in UTC.
 */
export function isoDay(value: unknown): string | null {
  if (typeof value === "string") return ISO_DAY.exec(value.trim())?.[1] ?? null;
  const date = value instanceof Date || typeof value === "number" ? parseDisplayDate(value) : null;
  return date ? date.toISOString().slice(0, 10) : null;
}

/** `21 Aug 2026`, or `21 Aug` where a column has no room for the year. */
export type DayCellForm = "full" | "no-year";

/**
 * A calendar day as every table, and the text report beside it, writes one (docs/pane-conventions.md,
 * "One date format"): `21 Aug 2026`, `21 Aug`.
 */
export function formatDay(value: unknown, form: DayCellForm = "full"): string {
  const day = isoDay(value);
  if (!day) return typeof value === "string" && value.trim() ? value : MISSING_VALUE;
  return form === "no-year" ? formatShortDate(day, { year: false, day: "2-digit", utc: true }) : formatFilingDate(day);
}

const ISO_DAYS_IN_TEXT = /\b\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])\b/g;

/**
 * Words with every ISO day in them written day first, for a figure's dated detail (`2026-10-16 close`
 * is `16 Oct 2026 close`).
 */
export function formatDaysInText(text: string, form: DayCellForm = "full"): string {
  return text.replace(ISO_DAYS_IN_TEXT, (day) => formatDay(day, form));
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const CHINESE_DAY = /^(\d{4})年(1[0-2]|[1-9])月(\d{1,2})日$/;
const DAY_TEXT = /^(\d{2}) ([A-Z][a-z]{2}) (\d{4})$/;

/** The ISO day `formatDay` wrote (`21 Aug 2026` is `2026-08-21`), so an export of a drawn day keeps the day. */
export function dayFromText(text: string): string | null {
  const trimmed = text.trim();
  const chinese = CHINESE_DAY.exec(trimmed);
  if (chinese) return checkedDay(chinese[1]!, Number(chinese[2]), Number(chinese[3]));
  const match = DAY_TEXT.exec(trimmed);
  return match ? checkedDay(match[3]!, MONTHS.indexOf(match[2]!) + 1, Number(match[1])) : null;
}

function checkedDay(year: string, month: number, day: number): string | null {
  if (!month || new Date(Date.UTC(Number(year), month - 1, day)).getUTCDate() !== day) return null;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

const DAYS_IN_TEXT = /\b(\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4})\b/g;

/**
 * Words with every day `formatDaysInText` wrote day first back as ISO days, as
 * an export writes them (`ended 16 Nov 2026` is `ended 2026-11-16`). A day
 * without its year (`16 Nov`) stays as it is.
 */
export function isoDaysInText(text: string): string {
  return text.replace(DAYS_IN_TEXT, (day) => dayFromText(day) ?? day);
}

const DATED_DAYS_IN_TEXT = /\b(\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)) (\d{4})\b/g;

/**
 * A line of status without the years a reader knows: `as of 30 Sep 2026` is `as of 30 Sep`, until the day is
 * about a year away and could be another year's.
 */
export function withoutPlainYears(text: string, now = Date.now()): string {
  return text.replace(DATED_DAYS_IN_TEXT, (written, day: string) => (
    dayNeedsNoYear((Date.parse(`${written} UTC`) - now) / 86_400_000) ? day : written
  ));
}

const PADDED_DAY_IN_TEXT = /(?<![\d.,])0([1-9] (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec))\b/g;

/** `2 Dec 2026` for the `02 Dec 2026` a column lines its days up with: in a sentence there is no column. */
export function withoutPaddedDays(text: string): string {
  return text.replace(PADDED_DAY_IN_TEXT, "$1");
}

const DAY_TIME_TEXT = /^(.+) ([01]\d|2[0-3]):([0-5]\d)( UTC)?$/;

/**
 * A complete day or instant drawn in English or Chinese, as an export writes it: `21 Aug
 * 2026` is `2026-08-21`, `09 Oct 2026 13:21` is `2026-10-09 13:21`, and a
 * zone it names stays (`09 Oct 2026 13:21 UTC` is `2026-10-09 13:21 UTC`).
 * Null for any other text: a day without its year (`21 Aug`), or words or a
 * figure around a day.
 */
export function isoFromDayText(text: string): string | null {
  const trimmed = text.trim();
  const timed = DAY_TIME_TEXT.exec(trimmed);
  if (!timed) return dayFromText(trimmed);
  const day = dayFromText(timed[1]!);
  return day ? `${day} ${timed[2]}:${timed[3]}${timed[4] ?? ""}` : null;
}

/**
 * An instant as a table writes it beside its day: `09 Oct 2026 21:21`, the day
 * first as every table's dates, on the reader's clock unless a zone is given;
 * the column's header names the zone (`LAST SGT`, a column's `clockLabel`).
 * The dash when there is none.
 */
export function formatDayTime(value: DisplayDateValue, timeZone = readerClockZone()): string {
  const date = parseDisplayDate(value);
  if (!date) return MISSING_VALUE;
  return `${formatShortDate(date, { day: "2-digit", year: "numeric", timeZone })} ${formatClockTime(date, MISSING_VALUE, timeZone)}`;
}
