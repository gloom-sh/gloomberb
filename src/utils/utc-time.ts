import { zonedDateTimeParts } from "./zoned-date-time";

/**
 * Times in CLI and report text print in UTC with the zone named, so a value
 * copied out of a report means the same thing on every machine and in every
 * time zone. A reader who set a time zone (`config set timezone`) also gets
 * their own clock beside it. JSON keeps the raw ISO or epoch values.
 */

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
/** An ISO date and time with an explicit zone; one without a zone cannot be placed in UTC. */
const ZONED_ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;
// Epoch milliseconds between 2001 and 2286, so counts and prices are never read as times.
const EPOCH_MS_MIN = 1e12;
const EPOCH_MS_MAX = 1e13;

export interface ReportTime {
  /** Epoch milliseconds; a date-only value sits at UTC midnight. */
  time: number;
  /** The value named a calendar date, not an instant. */
  dateOnly: boolean;
}

export function isEpochMilliseconds(value: number): boolean {
  return Number.isFinite(value) && value >= EPOCH_MS_MIN && value < EPOCH_MS_MAX;
}

export function isZonedIsoDateTime(value: string): boolean {
  return ZONED_ISO_DATE_TIME.test(value);
}

/**
 * Reads a Date, epoch milliseconds, an ISO date or a zoned ISO date and time.
 * A date and time without a zone, or anything else, is not a report time.
 */
export function parseReportTime(value: unknown): ReportTime | null {
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? { time, dateOnly: false } : null;
  }
  if (typeof value === "number") return isEpochMilliseconds(value) ? { time: value, dateOnly: false } : null;
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (DATE_ONLY.test(text)) {
    const time = Date.parse(`${text}T00:00:00Z`);
    return Number.isFinite(time) ? { time, dateOnly: true } : null;
  }
  if (!ZONED_ISO_DATE_TIME.test(text)) return null;
  const time = Date.parse(text);
  return Number.isFinite(time) ? { time, dateOnly: false } : null;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
/** Region/City names and UTC; offsets (`+09:00`) and abbreviations (`JST`) are not zones a clock is kept in. */
const ZONE_NAME = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;
/** Zones that read the same as UTC all year: a reader there needs no second time. */
const UTC_ZONES = new Set(["UTC", "ETC/UTC", "UCT", "ETC/UCT", "GMT", "ETC/GMT", "GMT0", "ETC/GMT0", "ETC/GMT+0", "ETC/GMT-0",
  "GREENWICH", "ETC/GREENWICH", "UNIVERSAL", "ETC/UNIVERSAL", "ZULU", "ETC/ZULU"]);

let displayZone: string | null = null;
/** The zone the reader set, UTC included (`setDisplayTimeZone`, `setReaderClockZone`). */
let clockZone: string | null = null;

/** The IANA name a time zone is known by (`asia/tokyo` is `Asia/Tokyo`), or null when the text names none. */
export function canonicalTimeZone(value: string): string | null {
  const name = value.trim();
  if (!ZONE_NAME.test(name)) return null;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: name }).resolvedOptions().timeZone;
  } catch {
    // Intentional ignore: Unknown timezone names are represented by null.
    return null;
  }
}

/**
 * The zone CLI text shows a second, local time in, beside every UTC time. Unset,
 * an unknown name or a zone that is UTC all year prints UTC alone.
 */
export function setDisplayTimeZone(zone: string | null | undefined): void {
  displayZone = readerTimeZone(zone);
  setReaderClockZone(zone);
}

/** The zone CLI text shows local times in (setDisplayTimeZone), or null when none is set. */
export function displayTimeZone(): string | null {
  return displayZone;
}

/**
 * The reader's clock alone, with no second time beside each UTC one: for a
 * picture of a pane, which keeps UTC alone yet reads news and footer times
 * on the clock the reader set. `setDisplayTimeZone` sets it too.
 */
export function setReaderClockZone(zone: string | null | undefined): void {
  const next = zone ? canonicalTimeZone(zone) : null;
  if (next === clockZone) return;
  clockZone = next;
  for (const listener of [...clockZoneListeners]) listener();
}

const clockZoneListeners = new Set<() => void>();

/** Calls `listener` whenever the reader's clock (`setReaderClockZone`) changes; returns the unsubscribe. */
export function subscribeReaderClockZone(listener: () => void): () => void {
  clockZoneListeners.add(listener);
  return () => clockZoneListeners.delete(listener);
}

/**
 * The zone the reader set (`config set timezone`), UTC included, or null when
 * none is: the clock a footer's saved time and every news time read on
 * (readerClockZone), where `displayTimeZone` leaves UTC out.
 */
export function readerClockSetting(): string | null {
  return clockZone;
}

/** The zone a configured name shows a second clock in: null when unset, unknown or UTC all year. */
export function readerTimeZone(zone: string | null | undefined): string | null {
  const canonical = zone ? canonicalTimeZone(zone) : null;
  return canonical && !UTC_ZONES.has(canonical.toUpperCase()) ? canonical : null;
}

/** A zone's city, to head a column of its clock: `New York` for America/New_York. */
export function timeZoneCity(zone: string): string {
  return zone.split("/").at(-1)!.replaceAll("_", " ");
}

/**
 * An instant on a zone's clock: its date, `08:00`, and the label a column
 * prints, which leads with the weekday (`Tue 21:30`) when that clock is on
 * another day than the instant's UTC date.
 */
export function zonedClock(time: number, zone: string): { date: string; time: string; label: string } {
  const local = zonedDateTimeParts(time, zone);
  const date = `${local.year}-${String(local.month).padStart(2, "0")}-${String(local.day).padStart(2, "0")}`;
  const clock = `${String(local.hour).padStart(2, "0")}:${String(local.minute).padStart(2, "0")}`;
  const otherDay = date !== new Date(time).toISOString().slice(0, 10);
  return { date, time: clock, label: otherDay ? `${WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()]} ${clock}` : clock };
}

/**
 * ` (Sun 11 Oct 01:56 Asia/Tokyo)`: an instant on the reader's clock, to follow
 * its UTC time, with the weekday and date because the two can fall on
 * different days; to the second with `seconds`. Empty when no zone is set.
 */
export function localTimeSuffix(time: number, seconds = false): string {
  if (!displayZone || !Number.isFinite(time)) return "";
  const local = localClock(time, displayZone, seconds);
  return ` (${local.day} ${local.clock} ${displayZone})`;
}

/** An instant on `zone`'s clock: `Sun 11 Oct` and `01:56` (to the second with `seconds`). */
function localClock(time: number, zone: string, seconds = false): { day: string; clock: string } {
  const local = zonedDateTimeParts(time, zone);
  const weekday = WEEKDAYS[new Date(Date.UTC(local.year, local.month - 1, local.day)).getUTCDay()];
  const clock = [local.hour, local.minute, ...(seconds ? [local.second] : [])].map((part) => String(part).padStart(2, "0")).join(":");
  return { day: `${weekday} ${local.day} ${MONTHS[local.month - 1]}`, clock };
}

/**
 * ` (Sat 28 Nov 01:59–02:00 Asia/Hong_Kong)`: a span on the reader's clock, to
 * follow its UTC span (a bar's start to its close), the end's day named only
 * when it is another. `note` joins the same brackets (`, 1-minute bar
 * close`). Empty when no zone is set.
 */
export function localSpanSuffix(start: number, end: number, note = ""): string {
  if (!displayZone || !Number.isFinite(start) || !Number.isFinite(end)) return "";
  const from = localClock(start, displayZone), to = localClock(end, displayZone);
  return ` (${from.day} ${from.clock}–${to.day === from.day ? "" : `${to.day} `}${to.clock} ${displayZone}${note})`;
}

/**
 * `2026-10-09 00:08 UTC`, with the reader's local time beside it when they set
 * a zone. Only an explicitly date-only value prints as `2026-10-09`; midnight
 * instants keep their time and zone.
 */
export function formatUtcTime(value: ReportTime | Date | number | string): string {
  const parsed = typeof value === "object" && !(value instanceof Date) ? value : parseReportTime(value);
  if (!parsed) return typeof value === "string" ? value : "";
  const iso = new Date(parsed.time).toISOString();
  if (parsed.dateOnly) return iso.slice(0, 10);
  return `${iso.slice(0, 16).replace("T", " ")} UTC${localTimeSuffix(parsed.time)}`;
}

/**
 * `2026-10-09 00:08:00 UTC`: `formatUtcTime` to the second, for a column whose
 * times are to the second, so a time that fell on a whole minute reads like
 * the rest. Text that is not a time comes back as it is.
 */
export function formatUtcSeconds(value: unknown): string {
  const parsed = parseReportTime(value);
  if (!parsed || parsed.dateOnly) return typeof value === "string" ? value : "";
  return `${new Date(parsed.time).toISOString().slice(0, 19).replace("T", " ")} UTC${localTimeSuffix(parsed.time, true)}`;
}

/**
 * `Fri 9 Oct 23:59` in UTC, or `Fri 9 Oct` for a date, for a table cell whose
 * header names the zone: a time without its zone, so each row stays short. The
 * year follows only when it is not the year of `now`.
 */
export function formatUtcDayTime(value: ReportTime, now = Date.now()): string {
  const date = new Date(value.time);
  const year = date.getUTCFullYear() === new Date(now).getUTCFullYear() ? "" : ` ${date.getUTCFullYear()}`;
  const day = `${WEEKDAYS[date.getUTCDay()]} ${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}${year}`;
  return value.dateOnly ? day : `${day} ${date.toISOString().slice(11, 16)}`;
}

/**
 * `Sat 11:30` in UTC, for a cell inside a window shorter than a week (a
 * 24-hour low) whose header names the zone: the weekday tells the day.
 */
export function formatUtcWeekdayTime(time: number): string {
  if (!Number.isFinite(time)) return "";
  const date = new Date(time);
  return `${WEEKDAYS[date.getUTCDay()]} ${date.toISOString().slice(11, 16)}`;
}

/** The newest of some report times, as given, so a loader can declare its as-of from the rows it means. */
export function newestReportTime<T>(values: Iterable<T>): T | null {
  let best: { value: T; time: number } | null = null;
  for (const value of values) {
    const parsed = parseReportTime(value);
    if (parsed && (!best || parsed.time > best.time)) best = { value, time: parsed.time };
  }
  return best?.value ?? null;
}

export function oldestReportTime<T>(values: Iterable<T>): T | null {
  let best: { value: T; time: number } | null = null;
  for (const value of values) {
    const parsed = parseReportTime(value);
    if (parsed && (!best || parsed.time < best.time)) best = { value, time: parsed.time };
  }
  return best?.value ?? null;
}
