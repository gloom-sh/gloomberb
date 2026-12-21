import { createListenerSet } from "./listeners";
import { hostTimeZone, timeZoneHasSeasonLabels, timeZoneLabel, zonedDateTimeParts } from "./zoned-date-time";
import { getLanguage } from "../i18n";

/**
 * Every time the app shows, in panes and in CLI text alike, reads on one clock: the zone the reader set
 * (`config set timezone`), else the host's, named beside it (`08:55 SGT`). A picture of a pane (`shot`)
 * uses the same clock. Exports (CSV, JSON) keep ISO times in UTC.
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

/** An ISO date and time that names no zone (`2026-12-04T20:00`, `2026-12-04 20:00:00`). */
const ZONELESS_ISO_DATE_TIME = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/;

/** A day or a timestamp without a zone, kept verbatim when a table exports it. */
export function isUnzonedDateText(text: string): boolean {
  return DATE_ONLY.test(text) || ZONELESS_ISO_DATE_TIME.test(text);
}

/**
 * Epoch milliseconds for a time written as text, NaN when it names none: what to read a time
 * with before it goes on the reader's clock. A date and time that names no zone is UTC, as every
 * service writes its times and as each hour key cut from one (`2026-12-04T20:00`) meant; `Date.parse`
 * reads it on the host's clock, so the time it then draws is off by the host's offset.
 */
export function parseInstant(text: string): number {
  const trimmed = text.trim();
  const zoneless = ZONELESS_ISO_DATE_TIME.exec(trimmed);
  return Date.parse(zoneless ? `${zoneless[1]}T${zoneless[2]}Z` : trimmed);
}

/**
 * Reads a Date, epoch milliseconds, an ISO date or a zoned ISO date and time. A date and time
 * with no zone is refused (null), so the formatters built on it print such text as it is, never
 * on a clock guessed for it.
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
const ZH_WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const ZH_TW_WEEKDAYS = ["週日", "週一", "週二", "週三", "週四", "週五", "週六"] as const;
const WEEK_MS = 7 * 86_400_000;
/** Region/City names and UTC; offsets (`+09:00`) and abbreviations (`JST`) are not zones a clock is kept in. */
const ZONE_NAME = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;
/** Zones that read the same as UTC all year: a reader there needs no second time. */
const UTC_ZONES = new Set(["UTC", "ETC/UTC", "UCT", "ETC/UCT", "GMT", "ETC/GMT", "GMT0", "ETC/GMT0", "ETC/GMT+0", "ETC/GMT-0",
  "GREENWICH", "ETC/GREENWICH", "UNIVERSAL", "ETC/UNIVERSAL", "ZULU", "ETC/ZULU"]);

function localizedWeekday(index: number, language = getLanguage()): string {
  if (language === "zh-CN") return ZH_WEEKDAYS[index]!;
  if (language === "zh-TW") return ZH_TW_WEEKDAYS[index]!;
  return WEEKDAYS[index]!;
}

function localizedDayText(year: number, month: number, day: number, includeYear: boolean, language = getLanguage()): string {
  if (language === "zh-CN" || language === "zh-TW") return `${includeYear ? `${year}年` : ""}${month + 1}月${day}日`;
  return `${day} ${MONTHS[month]}${includeYear ? ` ${year}` : ""}`;
}

/** The zone the reader set, UTC included (`setReaderClockZone`). */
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

/** Sets the reader's clock (`config set timezone`); null or an unknown name leaves the host's. */
export function setReaderClockZone(zone: string | null | undefined): void {
  const next = zone ? canonicalTimeZone(zone) : null;
  if (next === clockZone) return;
  clockZone = next;
  clockZoneListeners.notify();
}

const clockZoneListeners = createListenerSet();

/** Calls `listener` whenever the reader's clock (`setReaderClockZone`) changes; returns the unsubscribe. */
export const subscribeReaderClockZone = clockZoneListeners.subscribe;

/** The zone the reader set (`config set timezone`), UTC included, or null when none is. */
export function readerClockSetting(): string | null {
  return clockZone;
}

let hostZone: string | undefined;

export function resetReaderClockHostZoneForTests(): void {
  hostZone = undefined;
}

/** The zone every time reads in: the one the reader set (readerClockSetting, UTC included), else the host's. */
export function readerClockZone(): string {
  // The host's is read once: a table asks for it for every cell it draws.
  return probeZone ?? clockZone ?? (hostZone ??= hostTimeZone());
}

/** A zone the clock-header check draws a column in for a moment (`assertUtcHeaderReadsUtc`), telling no listener. */
let probeZone: string | null = null;
/** Whether text tables check their UTC headers (`setClockHeaderCheckForTests`); off outside tests. */
let clockHeaderCheck = false;
/** +05:45: no zone a test pins reads any time the same as it does. */
const PROBE_ZONE = "Asia/Kathmandu";
const UTC_HEADER = /\bUTC\b/;

/** Turns on the check that a text column headed in UTC prints UTC (`assertUtcHeaderReadsUtc`); the test preload does. */
export function setClockHeaderCheckForTests(on: boolean): void {
  clockHeaderCheck = on;
}

/** Whether the test-only UTC header guard is active. */
export function isClockHeaderCheckEnabled(): boolean {
  return clockHeaderCheck;
}

/**
 * With the check on, throws where a text table's column is headed in UTC (`Observed UTC`) but draws the reader's
 * clock. `header` and `draw` give its header and cells, both drawn again on a probe zone: a column in UTC draws the
 * same cells, and a header that named the reader's zone (UTC, as tests read) names the probe's instead. A
 * reader-clock column names the reader's zone in its header (a headless column's `clockHeader`), drawn with it.
 */
export function assertUtcHeaderReadsUtc(header: () => string, draw: () => readonly string[]): void {
  if (!clockHeaderCheck) return;
  const shownHeader = header();
  if (!UTC_HEADER.test(shownHeader)) return;
  const shown = draw();
  probeZone = PROBE_ZONE;
  let probed: { header: string; cells: readonly string[] };
  try {
    probed = { header: header(), cells: draw() };
  } finally {
    probeZone = null;
  }
  if (!UTC_HEADER.test(probed.header)) return;
  const at = shown.findIndex((text, index) => text !== probed.cells[index]);
  if (at >= 0) {
    throw new Error(`Column "${shownHeader}" names UTC but draws the reader's clock ("${shown[at]}", "${probed.cells[at]}" on ${PROBE_ZONE}): head it with the reader's zone.`);
  }
}

/** The reader's zone as a time beside it names it at `at`: `SGT`, `ET`, `CET` or `CEST`, `UTC`, else its city. */
export function readerZoneLabel(at: number = Date.now()): string {
  return timeZoneLabel(readerClockZone(), Number.isFinite(at) ? at : Date.now());
}

/** Epoch milliseconds for a cell value naming an instant (Date, epoch ms, or timed ISO text), NaN for date-only or other values. */
export function parseCellInstant(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return isEpochMilliseconds(value) ? value : Number.NaN;
  if (typeof value !== "string") return Number.NaN;
  const trimmed = value.trim();
  if (!trimmed || DATE_ONLY.test(trimmed)) return Number.NaN;
  return parseInstant(trimmed);
}

export type ColumnZoneLabel = { kind: "single"; label: string } | { kind: "mixed" };

/** Tables up to this size scan every row; larger seasonal tables use bounded edge, boundary, viewport, and stride probes. */
export const CLOCK_COLUMN_SAMPLE_LIMIT = 64;
const CLOCK_COLUMN_EDGE_SCAN = 8;
const CLOCK_COLUMN_STRIDE_PROBES = 16;
const CLOCK_COLUMN_VISIBLE_CAP = 32;

/**
 * The zone label for a column of instants on `zone`: a single label when every instant shares one
 * (or `zone` does not rename across DST), or `mixed` when instants span seasons (e.g. CET and CEST).
 */
export function zoneColumnLabel(zone: string, instants: Iterable<number>): ColumnZoneLabel {
  if (!timeZoneHasSeasonLabels(zone)) return { kind: "single", label: timeZoneLabel(zone) };
  let found: string | null = null;
  for (const at of instants) {
    if (!Number.isFinite(at)) continue;
    const label = timeZoneLabel(zone, at);
    if (found === null) found = label;
    else if (found !== label) return { kind: "mixed" };
  }
  return { kind: "single", label: found ?? timeZoneLabel(zone) };
}

/**
 * Bounded version of `zoneColumnLabel` for indexed tables (`0..count-1`):
 * - Non-seasonal zones return in O(1) without calling `instantAt`.
 * - Tables up to `CLOCK_COLUMN_SAMPLE_LIMIT` scan all rows, exiting on the first season change.
 * - Larger tables probe the first/last clock rows (with binary search for the clock-prefix boundary when trailing rows are date-only),
 *   any visible viewport rows, and evenly spaced interior probes, exiting on the first season change.
 */
export function zoneColumnLabelBounded(
  zone: string,
  count: number,
  instantAt: (index: number) => number,
  visibleRange?: { start: number; end: number } | null,
): ColumnZoneLabel {
  if (!timeZoneHasSeasonLabels(zone) || count <= 0) {
    return { kind: "single", label: timeZoneLabel(zone) };
  }
  let found: string | null = null;
  const seen = new Set<number>();
  const probe = (index: number): "none" | "same" | "mixed" => {
    if (index < 0 || index >= count || seen.has(index)) return "none";
    seen.add(index);
    const at = instantAt(index);
    if (!Number.isFinite(at)) return "none";
    const label = timeZoneLabel(zone, at);
    if (found === null) {
      found = label;
      return "same";
    }
    return found === label ? "same" : "mixed";
  };

  if (count <= CLOCK_COLUMN_SAMPLE_LIMIT) {
    for (let index = 0; index < count; index += 1) {
      if (probe(index) === "mixed") return { kind: "mixed" };
    }
    return { kind: "single", label: found ?? timeZoneLabel(zone) };
  }

  // 1. First and last clock rows (skipping a few leading/trailing section headers or date-only rows).
  let headHit = -1;
  for (let index = 0; index < CLOCK_COLUMN_EDGE_SCAN && index < count; index += 1) {
    const hit = probe(index);
    if (hit === "mixed") return { kind: "mixed" };
    if (hit === "same") { headHit = index; break; }
  }
  let tailHit = -1;
  for (let offset = 0; offset < CLOCK_COLUMN_EDGE_SCAN && count - 1 - offset > headHit; offset += 1) {
    const index = count - 1 - offset;
    const hit = probe(index);
    if (hit === "mixed") return { kind: "mixed" };
    if (hit === "same") { tailHit = index; break; }
  }

  // 2. When leading rows carry clock times and trailing rows are date-only (e.g. a long news archive where
  //    only recent stories render HH:MM), binary-search for the oldest clock-timed row so a DST boundary inside
  //    the recent window is never missed.
  if (headHit >= 0 && tailHit < 0) {
    let lo = headHit;
    let hi = count - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      const hit = probe(mid);
      if (hit === "mixed") return { kind: "mixed" };
      if (hit === "same") lo = mid;
      else hi = mid;
    }
  }

  // 3. Visible viewport rows when supplied (bounded so a wide virtual range stays fast).
  if (visibleRange && visibleRange.end > visibleRange.start) {
    const start = Math.max(0, visibleRange.start);
    const end = Math.min(count, visibleRange.end);
    const span = end - start;
    const step = span <= CLOCK_COLUMN_VISIBLE_CAP ? 1 : Math.ceil(span / CLOCK_COLUMN_VISIBLE_CAP);
    for (let index = start; index < end; index += step) {
      if (probe(index) === "mixed") return { kind: "mixed" };
    }
  }

  // 4. Evenly spaced interior probes (catches winter->summer->winter spans and non-chronological sorts).
  for (let i = 1; i <= CLOCK_COLUMN_STRIDE_PROBES; i += 1) {
    const index = Math.floor((i * count) / (CLOCK_COLUMN_STRIDE_PROBES + 1));
    if (probe(index) === "mixed") return { kind: "mixed" };
  }

  return { kind: "single", label: found ?? timeZoneLabel(zone) };
}

/** `zoneColumnLabel` on the reader's clock (`readerClockZone`). */
export function readerColumnZoneLabel(instants: Iterable<number>): ColumnZoneLabel {
  return zoneColumnLabel(readerClockZone(), instants);
}

const CLOCK_TEXT = /\d{1,2}:\d{2}/;

/** Whether `text` renders a clock time (`HH:MM`) that carries a timezone. */
export function hasClockText(text: string): boolean {
  return CLOCK_TEXT.test(text);
}

/** Appends the zone label for `instant` when `text` draws a clock time and does not already name it. */
export function withCellZoneLabel(text: string, instant: number, zone = readerClockZone()): string {
  if (!text || !Number.isFinite(instant) || !hasClockText(text)) return text;
  const label = timeZoneLabel(zone, instant);
  return text.endsWith(` ${label}`) ? text : `${text} ${label}`;
}

/** Captures and text reports use the same local clock. */
export function pictureClockZone(): string {
  return readerClockZone();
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
  return { date, time: clock, label: otherDay ? `${localizedWeekday(new Date(`${date}T00:00:00Z`).getUTCDay())} ${clock}` : clock };
}

/**
 * `, 20:30 Singapore`: an instant on the reader's clock, to follow its UTC time
 * where a listing stays in UTC (a calendar's releases), with the weekday when
 * that clock is on another day. Empty where the reader's clock is UTC.
 */
export function readerClockBeside(time: number): string {
  const zone = readerTimeZone(readerClockZone());
  return zone && Number.isFinite(time) ? `, ${zonedClock(time, zone).label} ${timeZoneCity(zone)}` : "";
}

/** An instant on the reader's clock: its date, `Sun`, `11 Oct`, the year, and `01:56` (to the second with `seconds`). */
function readerParts(time: number, seconds = false) {
  const local = zonedDateTimeParts(time, readerClockZone());
  const date = `${local.year}-${String(local.month).padStart(2, "0")}-${String(local.day).padStart(2, "0")}`;
  const clock = [local.hour, local.minute, ...(seconds ? [local.second] : [])].map((part) => String(part).padStart(2, "0")).join(":");
  const weekday = localizedWeekday(new Date(Date.UTC(local.year, local.month - 1, local.day)).getUTCDay());
  return { date, clock, weekday, day: local.day, month: local.month, year: local.year };
}

/** `08:08` on the reader's clock (`08:08:15` with `seconds`), for text that names the zone once beside it. */
export function formatReaderClock(time: number, seconds = false): string {
  return Number.isFinite(time) ? readerParts(time, seconds).clock : "";
}

/** `08:08 SGT`: an instant's time on the reader's clock, its zone named. */
export function formatReaderClockLabel(time: number, seconds = false): string {
  return Number.isFinite(time) ? `${readerParts(time, seconds).clock} ${readerZoneLabel(time)}` : "";
}

/** The reader's calendar day of an instant, `2026-10-09`: what a time "today" is counted by. */
export function readerDate(time: number): string {
  return readerParts(time).date;
}

/**
 * `2026-10-09 08:08 SGT` on the reader's clock, its zone named. Only an
 * explicitly date-only value prints as `2026-10-09`, the date it names;
 * midnight instants keep their time and zone.
 */
export function formatReaderTime(value: ReportTime | Date | number | string): string {
  const parsed = typeof value === "object" && !(value instanceof Date) ? value : parseReportTime(value);
  if (!parsed) return typeof value === "string" ? value : "";
  if (parsed.dateOnly) return new Date(parsed.time).toISOString().slice(0, 10);
  const local = readerParts(parsed.time);
  return `${local.date} ${local.clock} ${readerZoneLabel(parsed.time)}`;
}

/**
 * `2026-10-09 08:08:00 SGT`: `formatReaderTime` to the second, for a column
 * whose times are to the second, so a time that fell on a whole minute reads
 * like the rest. Text that is not a time comes back as it is.
 */
export function formatReaderSeconds(value: unknown): string {
  const parsed = parseReportTime(value);
  if (!parsed || parsed.dateOnly) return typeof value === "string" ? value : "";
  const local = readerParts(parsed.time, true);
  return `${local.date} ${local.clock} ${readerZoneLabel(parsed.time)}`;
}

/**
 * `Fri 9 Oct 23:59` in UTC, or `Fri 9 Oct` for a date, the year only when it
 * is not the year of `now`: a calendar day as a row lists it (a date is the
 * date it names, on no clock). An instant a reader reads is on their clock
 * (`formatReaderDayTime`); this one stays for plugins that print UTC.
 */
export function formatUtcDayTime(value: ReportTime, now = Date.now(), language = getLanguage()): string {
  const date = new Date(value.time);
  const includeYear = date.getUTCFullYear() !== new Date(now).getUTCFullYear();
  const day = `${localizedWeekday(date.getUTCDay(), language)} ${localizedDayText(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), includeYear, language)}`;
  return value.dateOnly ? day : `${day} ${date.toISOString().slice(11, 16)}`;
}

/**
 * `Fri 9 Oct 23:59` on the reader's clock, or `Fri 9 Oct` for a date, for a
 * table cell whose header names the zone (readerZoneLabel): a time without its
 * zone, so each row stays short. The year follows only when it is not the year
 * of `now` there. A date is the date it names, on no clock.
 */
export function formatReaderDayTime(value: ReportTime, now = Date.now()): string {
  if (value.dateOnly) {
    const date = new Date(value.time);
    const includeYear = date.getUTCFullYear() !== readerParts(now).year;
    return `${localizedWeekday(date.getUTCDay())} ${localizedDayText(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), includeYear)}`;
  }
  const local = readerParts(value.time);
  const day = localizedDayText(local.year, local.month - 1, local.day, local.year !== readerParts(now).year);
  return `${local.weekday} ${day} ${local.clock}`;
}

/** `Fri 9 Oct 23:59 SGT`: an instant standing alone on the reader's clock, its day and zone named (formatReaderDayTime). */
export function formatReaderMoment(time: number, now = Date.now()): string {
  return `${formatReaderDayTime({ time, dateOnly: false }, now)} ${readerZoneLabel(time)}`;
}

/**
 * `Sat 11:30` on the reader's clock, for a cell inside a window shorter than
 * a week (a 24-hour low) whose header names the zone: the weekday tells the day.
 */
export function formatReaderWeekdayTime(time: number): string {
  if (!Number.isFinite(time)) return "";
  const local = readerParts(time);
  return `${local.weekday} ${local.clock}`;
}

/**
 * When something was observed, on the reader's clock with its zone named:
 * `08:09 SGT` on the reader's today, `Thu 08:09 SGT` within the week, `Thu 29
 * Oct 08:09 SGT` before it, with the year when not this one.
 */
export function formatReaderStamp(time: number, now = Date.now()): string {
  const label = readerZoneLabel(time);
  if (readerDate(time) === readerDate(now)) return `${readerParts(time).clock} ${label}`;
  return `${now - time < WEEK_MS && time <= now ? formatReaderWeekdayTime(time) : formatReaderDayTime({ time, dateOnly: false }, now)} ${label}`;
}

/** `07:25 SGT` on the reader's today, `2026-12-04 07:25 SGT` on another of their days: a time a line names once. */
export function formatReaderAt(time: number, now = Date.now()): string {
  if (!Number.isFinite(time)) return "";
  return readerDate(time) === readerDate(now) ? formatReaderClockLabel(time) : formatReaderTime(time);
}

/** `2026-11-28 01:59–02:00 SGT`: a span on the reader's clock (a bar's start to its close), the end's date only when another. */
export function formatReaderSpan(start: number, end: number, seconds = false): string {
  const from = readerParts(start, seconds), to = readerParts(end, seconds);
  const startZone = readerZoneLabel(start), endZone = readerZoneLabel(end);
  const startStamp = startZone === endZone ? `${from.date} ${from.clock}` : `${from.date} ${from.clock} ${startZone}`;
  return `${startStamp}–${to.date === from.date ? "" : `${to.date} `}${to.clock} ${endZone}`;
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
