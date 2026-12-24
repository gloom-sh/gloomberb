import { MISSING_VALUE } from "./format";
import { toTimestampMillis } from "./timestamp";
import { parseInstant, readerClockZone } from "./utc-time";
import { getLanguage } from "../i18n";

export { readerClockZone };
import { timeZoneLabel, zonedDateTimeParts } from "./zoned-date-time";

export type DisplayDateValue = Date | string | number | null | undefined;

type DateLanguage = "en" | "zh-CN" | "zh-TW";

function dateLanguage(override?: DateLanguage): DateLanguage {
  const language = override ?? getLanguage();
  return language === "zh-CN" || language === "zh-TW" ? language : "en";
}

const ZH_WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const ZH_TW_WEEKDAYS = ["週日", "週一", "週二", "週三", "週四", "週五", "週六"] as const;

function localizedWeekday(date: Date, language = dateLanguage()): string {
  if (language === "zh-CN" || language === "zh-TW") {
    const weekday = date.getUTCDay();
    return (language === "zh-CN" ? ZH_WEEKDAYS : ZH_TW_WEEKDAYS)[weekday]!;
  }
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][date.getUTCDay()]!;
}

function localizedCalendarDate(
  parts: { year: string; month: string; day: string; weekday?: string },
  language: DateLanguage,
  options: Pick<ShortDateOptions, "year" | "day">,
): string {
  if (language === "en") {
    const year = parts.year && options.year !== false ? ` ${options.year === "2-digit" ? `'${parts.year.slice(-2)}` : parts.year}` : "";
    return `${parts.day.padStart(options.day === "2-digit" ? 2 : 1, "0")} ${parts.month}${year}`;
  }
  const year = options.year === false ? "" : `${options.year === "2-digit" ? parts.year.slice(-2) : parts.year}年`;
  return `${year}${Number(parts.month)}月${options.day === "2-digit" ? parts.day.padStart(2, "0") : Number(parts.day)}日`;
}

function localizedRelative(count: number, unit: "m" | "h" | "d", language = dateLanguage()): string {
  if (language === "zh-CN") return `${count}${unit === "m" ? "分钟" : unit === "h" ? "小时" : "天"}`;
  if (language === "zh-TW") return `${count}${unit === "m" ? "分鐘" : unit === "h" ? "小時" : "天"}`;
  return `${count}${unit}`;
}

function localizedJustNow(language = dateLanguage()): string {
  return language === "zh-CN" ? "刚刚" : language === "zh-TW" ? "剛剛" : "just now";
}

function localizedUnknown(language = dateLanguage()): string {
  return language === "zh-CN" ? "未知" : language === "zh-TW" ? "未知" : "unknown";
}

/** A value as a Date; text that names a date and time but no zone is UTC (`parseInstant`), never the host's clock. */
export function parseDisplayDate(value: DisplayDateValue): Date | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(typeof value === "string" ? parseInstant(value) : value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Whole minutes, hours or days in an age, the one ladder every relative-time label reads from. */
export function elapsedUnits(ageMs: number): { count: number; unit: "m" | "h" | "d" } | null {
  if (!(ageMs >= 60_000)) return null;
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 60) return { count: minutes, unit: "m" };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { count: hours, unit: "h" };
  return { count: Math.floor(hours / 24), unit: "d" };
}

/** Age for a narrow column: "<1m", "5m", "3h", "2d". */
export function formatRelativeTime(value: DisplayDateValue, now = Date.now(), fallback = MISSING_VALUE): string {
  const date = parseDisplayDate(value);
  if (!date) return fallback;

  const ms = now - date.getTime();
  if (!Number.isFinite(ms)) return fallback;
  const elapsed = elapsedUnits(ms);
  const language = dateLanguage();
  return elapsed ? localizedRelative(elapsed.count, elapsed.unit, language) : language === "en" ? "<1m" : language === "zh-CN" ? "<1分钟" : "<1分鐘";
}

/** Age of an epoch-ms timestamp: "just now", "5m ago", "3h ago", "2d ago"; `empty` when unset. */
export function formatRelativeAge(timestamp: number | undefined, now = Date.now(), empty = "never"): string {
  if (!timestamp) {
    const language = dateLanguage();
    return empty !== "never" || language === "en" ? empty : language === "zh-CN" ? "从未" : "從未";
  }
  const elapsed = elapsedUnits(now - timestamp);
  const language = dateLanguage();
  return elapsed ? `${localizedRelative(elapsed.count, elapsed.unit, language)}${language === "en" ? " ago" : "前"}` : localizedJustNow(language);
}

/** Time until something scheduled, on the same ladder: "in <1m", "in 25m", "in 3h", "in 3h 20m", "in 2d". */
export function formatCountdown(ms: number): string {
  const language = dateLanguage();
  const after = language === "zh-TW" ? "後" : "后";
  const elapsed = elapsedUnits(ms);
  if (!elapsed || ms === 60_000) return language === "en" ? "in <1m" : language === "zh-CN" ? "不到1分钟后" : "不到1分鐘後";
  const { count, unit } = elapsed;
  const minutes = unit === "h" ? Math.floor(ms / 60_000) % 60 : 0;
  const main = localizedRelative(count, unit, language);
  const rest = minutes ? localizedRelative(minutes, "m", language) : "";
  return language === "en" ? `in ${main}${rest ? ` ${rest}` : ""}` : `${main}${rest}${after}`;
}

// Reuse the locale formatter when a feed contains older items. Constructing
// one for every row dominates opening a long transcript, even without edits.

/**
 * Relative time that turns into a date ("1/5/26") after a week, for feeds read
 * by recency: "just now", "5m ago", "3h ago", "2d ago". `short` drops the
 * "ago" for a narrow column ("<1m", "5m").
 */
export function formatTimeAgo(date: Date | string, { short = false }: { short?: boolean } = {}): string {
  const ts = toTimestampMillis(date);
  const language = dateLanguage();
  if (Number.isNaN(ts)) return localizedUnknown(language);
  const now = Date.now();
  const elapsed = elapsedUnits(now - ts);
  if (!elapsed) return short ? (language === "en" ? "<1m" : language === "zh-CN" ? "<1分钟" : "<1分鐘") : localizedJustNow(language);
  if (elapsed.unit === "d" && elapsed.count >= 7) {
    // As a feed writes a day past the week: "5 Nov", "5 Nov 2025" in another year, never "11/5/26".
    const zone = readerClockZone();
    const sameYear = zonedDateTimeParts(ts, zone).year === zonedDateTimeParts(now, zone).year;
    return formatShortDate(ts, { year: sameYear ? false : "numeric", timeZone: zone });
  }
  return short ? localizedRelative(elapsed.count, elapsed.unit, language) : `${localizedRelative(elapsed.count, elapsed.unit, language)}${language === "en" ? " ago" : "前"}`;
}

export interface ShortDateOptions {
  /** "5 Jan 2026" (the default), no year at all ("5 Jan") where it is plain, or "5 Jan '26" where the last cell counts. */
  year?: "numeric" | "2-digit" | false;
  /** "2-digit" pads the day so dates line up in a column ("05 Jan"). */
  day?: "numeric" | "2-digit";
  /** Read the day in UTC, for date-only values that name a calendar day rather than an instant. */
  utc?: boolean;
  /** Read the date in a named IANA timezone. `utc` takes precedence for date-only values. */
  timeZone?: string;
  /** Select an explicit display language for report/export text. */
  language?: DateLanguage;
  /** Shown when the value is missing or does not parse. */
  fallback?: string;
}

const shortDateFormatters = new Map<string, Intl.DateTimeFormat>();

/**
 * A formatter's date written day first ("Fri 5 Jan 2026"). A two-digit year
 * takes an apostrophe ("5 Jan '26"), so it never reads as another day.
 */
export function dayFirstParts(formatter: Intl.DateTimeFormat, date: Date): string {
  const parts = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
  const year = parts.year ? ` ${parts.year.length === 2 ? `'${parts.year}` : parts.year}` : "";
  return `${parts.weekday ? `${parts.weekday} ` : ""}${parts.day} ${parts.month}${year}`;
}

/** A day-first month-name date such as "5 Jan 2026", on the reader's clock (readerClockZone) unless `utc` is set. */
export function formatShortDate(value: DisplayDateValue, options: ShortDateOptions = {}): string {
  const date = parseDisplayDate(value);
  if (!date) return options.fallback ?? MISSING_VALUE;
  const { year = "numeric", day = "numeric", utc = false } = options;
  const timeZone = utc ? "UTC" : options.timeZone ?? readerClockZone();
  const language = dateLanguage(options.language);
  const key = `${language}:${year}:${day}:${timeZone}`;
  let formatter = shortDateFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(language === "zh-CN" ? "zh-CN" : language === "zh-TW" ? "zh-TW" : "en-US", {
      month: "short",
      day,
      year: year || undefined,
      timeZone,
    });
    shortDateFormatters.set(key, formatter);
  }
  if (language === "en") return dayFirstParts(formatter, date);
  const parts = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
  return localizedCalendarDate({ year: parts.year!, month: parts.month!, day: parts.day! }, language, { year, day });
}

const MONTH_ABBREVIATIONS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const ISO_MONTH = /^\d{2}(\d{2})-(0[1-9]|1[0-2])(?:$|-)/;

/**
 * A month and its year as an axis, a fiscal period or a meeting names it:
 * "Aug '24", the year marked so it never reads as a day ("Aug 24"). Read
 * from the ISO month or date it is given ("2024-08", "2024-08-22"), so no
 * time zone moves it and no day-first or month-first date is cut to make it.
 */
export function formatMonthYear(value: string | null | undefined, fallback = MISSING_VALUE): string {
  const match = ISO_MONTH.exec(value ?? "");
  if (!match) return fallback;
  const language = dateLanguage();
  return language === "zh-CN" || language === "zh-TW"
    ? `${value!.slice(0, 4)}年${Number(match[2])}月`
    : `${MONTH_ABBREVIATIONS[Number(match[2]) - 1]} '${match[1]}`;
}

const weekdayDayFormatters = new Map<string, Intl.DateTimeFormat>();

/** A weekday and day-first date ("Fri 16 Oct"), on the reader's clock unless `timeZone` names another, with a year only when asked for. */
export function formatWeekdayDay(value: DisplayDateValue, { timeZone = readerClockZone(), year = false }: { timeZone?: string; year?: boolean } = {}): string {
  const date = parseDisplayDate(value);
  if (!date) return MISSING_VALUE;
  const language = dateLanguage();
  const key = `${language}:${timeZone}:${year}`;
  let formatter = weekdayDayFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(language === "zh-CN" ? "zh-CN" : language === "zh-TW" ? "zh-TW" : "en-US", { weekday: "short", day: "numeric", month: "short", year: year ? "numeric" : undefined, timeZone });
    weekdayDayFormatters.set(key, formatter);
  }
  if (language === "en") return dayFirstParts(formatter, date);
  const parts = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
  const calendar = localizedCalendarDate({ year: parts.year!, month: parts.month!, day: parts.day! }, language, { year: year ? "numeric" : false, day: "numeric" });
  const weekday = parts.weekday ?? localizedWeekday(date, language);
  return `${weekday} ${calendar}`;
}

/**
 * The day a filing is dated, as the agency and the filer write it: "04 Nov
 * 2026", the day padded so a column of them lines up. A calendar day, read in
 * UTC, so it never moves with the viewer's zone: give it the filing date
 * (`2026-11-04`, or that day at midnight UTC), not an acceptance instant,
 * which can fall on the evening before or on a weekend.
 */
export function formatFilingDate(value: DisplayDateValue, fallback = "\u2014"): string {
  const date = parseDisplayDate(value);
  if (!date) return fallback;
  const language = dateLanguage();
  if (language === "zh-CN" || language === "zh-TW") return date.toISOString().slice(0, 10);
  return formatShortDate(value, { day: "2-digit", utc: true, fallback });
}

const weekdayClockFormatters = new Map<string, Intl.DateTimeFormat>();

function formatWeekdayClock(date: Date, timeZone: string): string {
  const language = dateLanguage();
  const key = `${language}:${timeZone}`;
  let formatter = weekdayClockFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(language === "zh-CN" ? "zh-CN" : language === "zh-TW" ? "zh-TW" : "en-US", {
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZone,
    });
    weekdayClockFormatters.set(key, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
  return language === "en" ? formatter.format(date).replace(",", "") : `${parts.weekday} ${parts.hour}:${parts.minute}`;
}

function utcMidnight(date: Date): number {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

/** Days back a feed time names by its weekday: six days back is tomorrow's weekday, read as tomorrow. */
const FEED_WEEKDAY_DAYS = 6;
/** Days either side of today a day and its month name one date without a year: last December's, read in January. */
const PLAIN_YEAR_DAYS = 330;

/** Whether a day this many days from today reads as one date without its year ("4 Jan", in December). */
export function dayNeedsNoYear(daysAway: number): boolean {
  return Math.abs(daysAway) <= PLAIN_YEAR_DAYS;
}

/** A feed's day past the week: "18 Sep", or its month and year ("Sep '25") once the day alone could be another year's. */
function feedDay(midnight: number, daysAgo: number): string {
  return dayNeedsNoYear(daysAgo) ? formatShortDate(midnight, { year: false, utc: true })
    : formatMonthYear(new Date(midnight).toISOString().slice(0, 10));
}

/**
 * When a feed item was published, on the reader's clock, as a newswire prints it:
 * the time today ("14:32"), the weekday and time over the five days before
 * ("Mon 09:10"), and the date for anything older ("18 Sep", or "Sep '25" for
 * one about a year back). A weekday never names a day six or more days back. With
 * `utc`, the same in UTC, and with `timeZone` on that zone's clock, its days
 * counted there, for a column or section that names the zone.
 */
export function formatFeedTime(
  value: DisplayDateValue,
  now = Date.now(),
  fallback = MISSING_VALUE,
  { utc = false, dayToday = false, timeZone }: {
    utc?: boolean;
    /** Today's time carries its weekday too ("Sat 00:47"), for a column whose other rows name theirs ("Fri 21:00"). */
    dayToday?: boolean;
    /** An IANA zone to read the time in instead of the reader's (readerClockZone). */
    timeZone?: string;
  } = {},
): string {
  const date = parseDisplayDate(value);
  if (!date) return fallback;
  if (!utc) return formatZonedFeedTime(date, now, timeZone ?? readerClockZone(), dayToday);
  const today = new Date(now);
  const daysAgo = Math.round((utcMidnight(today) - utcMidnight(date)) / 86_400_000);
  if (daysAgo === 0 && !dayToday) return formatClockTime(date, fallback, "UTC");
  if (daysAgo >= 0 && daysAgo < FEED_WEEKDAY_DAYS) return formatWeekdayClock(date, "UTC");
  return feedDay(utcMidnight(date), daysAgo);
}

const zonedWeekdayClockFormatters = new Map<string, Intl.DateTimeFormat>();

/** `formatFeedTime` on `timeZone`'s clock: its days counted, and its weekday and date named, there. */
function formatZonedFeedTime(date: Date, now: number, timeZone: string, dayToday: boolean): string {
  const day = (time: number) => {
    const parts = zonedDateTimeParts(time, timeZone);
    return Date.UTC(parts.year, parts.month - 1, parts.day);
  };
  const midnight = day(date.getTime());
  const daysAgo = Math.round((day(now) - midnight) / 86_400_000);
  if (daysAgo === 0 && !dayToday) return formatClockTime(date, MISSING_VALUE, timeZone);
  if (daysAgo >= 0 && daysAgo < FEED_WEEKDAY_DAYS) {
    const language = dateLanguage();
    const key = `${language}:${timeZone}`;
    let formatter = zonedWeekdayClockFormatters.get(key);
    if (!formatter) {
      formatter = new Intl.DateTimeFormat(language === "zh-CN" ? "zh-CN" : language === "zh-TW" ? "zh-TW" : "en-US", { weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone });
      zonedWeekdayClockFormatters.set(key, formatter);
    }
    if (language === "en") return formatter.format(date).replace(",", "");
    const parts = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
    return `${parts.weekday} ${parts.hour}:${parts.minute}`;
  }
  return feedDay(midnight, daysAgo);
}

/**
 * A date and time on the reader's clock (readerClockZone) unless `timeZone`
 * names another, with the zone named: "7 Oct 2026, 23:38 CET", "... 17:38
 * ET", "... 21:38 UTC". Without the zone a time read beside a list in UTC
 * looks two hours off.
 */
export function formatDetailDate(value: DisplayDateValue, fallback = MISSING_VALUE, timeZone = readerClockZone()): string {
  const date = parseDisplayDate(value);
  if (!date) return fallback;

  const datePart = formatShortDate(date, { year: "numeric", timeZone });
  return `${datePart}, ${formatDetailTime(date, fallback, timeZone)}`;
}

/**
 * The reader's zone (or `timeZone`) as a time beside it names it, for a column header over times
 * in that zone ("TIME CET"), as `formatDetailTime` names it after one time:
 * the name the charts and session lines give it at that time ("UTC", "ET",
 * "CET" or "CEST", "JST", else the city). News read "TIME GMT+1" over a
 * chart's "CET" (review, 12 Nov 2026).
 */
export function localTimeZoneShortName(now: DisplayDateValue = Date.now(), timeZone = readerClockZone()): string {
  return timeZoneLabel(timeZone, (parseDisplayDate(now) ?? new Date()).getTime());
}

const zonedClockFormatters = new Map<string, Intl.DateTimeFormat>();

/**
 * A time of day on the 24-hour clock every pane reads ("09:05", "23:38"), on
 * the reader's clock (readerClockZone) unless `timeZone` is given. Never AM/PM: one footer read
 * "8:30 AM" beside another's "14:32" (review, 12 Nov 2026).
 */
export function formatClockTime(value: DisplayDateValue, fallback = MISSING_VALUE, timeZone = readerClockZone()): string {
  const date = parseDisplayDate(value);
  if (!date) return fallback;
  let formatter = zonedClockFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone });
    zonedClockFormatters.set(timeZone, formatter);
  }
  return formatter.format(date);
}

/** The time of `formatDetailDate` alone, its zone named: "23:38 CET", for a day stated beside it. */
export function formatDetailTime(value: DisplayDateValue, fallback = MISSING_VALUE, timeZone = readerClockZone()): string {
  const date = parseDisplayDate(value);
  if (!date) return fallback;
  return `${formatClockTime(date, fallback, timeZone)} ${localTimeZoneShortName(date, timeZone)}`;
}

/**
 * An instant on the reader's clock (or `timeZone`'s) with its day and zone
 * named, the year only when it is not this one: "20 Nov 14:30 HKT", "3 Mar
 * 2025 09:31 ET". For one moment several panes name on the same clock, such
 * as the tab's pinned crosshair, whatever clock their own rows read on.
 */
export function formatZonedMoment(value: DisplayDateValue, now = Date.now(), timeZone = readerClockZone()): string {
  const date = parseDisplayDate(value);
  if (!date) return MISSING_VALUE;
  const zone = timeZone;
  const withYear = zonedDateTimeParts(date.getTime(), zone).year !== zonedDateTimeParts(now, zone).year;
  return `${formatShortDate(date, { year: withYear ? "numeric" : false, timeZone: zone })} ${formatDetailTime(date, MISSING_VALUE, zone)}`;
}

/**
 * When something a footer speaks of was saved or synced, on the reader's
 * clock: its time (`14:37`), with its day (`20 Nov`) when it was not today
 * and that day's year when not this year, unless `year` is false. The
 * reader's clock is the zone `config set timezone` names (readerClockZone),
 * else the host's: a CLI run on a host eight hours ahead of a reader who set
 * America/Los_Angeles printed "saved copy from 23:16" at 07:16 there.
 */
export function readerStampParts(at: number, now = Date.now(), { year = true }: { year?: boolean } = {}): { day: string | null; time: string } {
  const zone = readerClockZone();
  const time = formatClockTime(at, MISSING_VALUE, zone);
  const stamp = zonedDateTimeParts(at, zone);
  const today = zonedDateTimeParts(now, zone);
  if (stamp.year === today.year && stamp.month === today.month && stamp.day === today.day) return { day: null, time };
  const withYear = year && stamp.year !== today.year;
  const day = formatShortDate(Date.UTC(stamp.year, stamp.month - 1, stamp.day), { year: withYear ? "numeric" : false, utc: true });
  return { day, time };
}
