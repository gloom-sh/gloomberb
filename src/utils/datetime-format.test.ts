import { afterEach, expect, test } from "bun:test";
import { getLanguage, setLanguage } from "../i18n";
import {
  formatCountdown,
  formatFilingDate,
  formatFeedTime,
  formatDetailDate,
  formatMonthYear,
  formatRelativeAge,
  formatRelativeTime,
  formatShortDate,
  formatTimeAgo,
  formatWeekdayDay,
} from "./datetime-format";
import { formatDayTime } from "./day-format";
import { formatReaderDayTime, readerClockSetting, setReaderClockZone, type ReportTime } from "./utc-time";

const date = "2026-12-18T12:05:00Z";
const now = Date.parse("2026-12-18T13:05:00Z");
const previousLanguage = getLanguage();
const previousReaderClockZone = readerClockSetting();

afterEach(() => {
  setLanguage(previousLanguage);
  setReaderClockZone(previousReaderClockZone);
});

test("shared dates localize Simplified Chinese while filing dates remain ISO", () => {
  setReaderClockZone("UTC");
  setLanguage("zh-CN");
  expect(formatShortDate(date)).toBe("2026年12月18日");
  expect(formatShortDate(date, { year: false })).toBe("12月18日");
  expect(formatWeekdayDay(date)).toBe("周五 12月18日");
  expect(formatMonthYear("2026-12")).toBe("2026年12月");
  expect(formatFilingDate("2026-12-18")).toBe("2026-12-18");
  expect(formatDayTime(date, "UTC")).toBe("2026年12月18日 12:05");
  expect(formatFeedTime(date, now, "", { utc: true })).toBe("12:05");
  expect(formatDetailDate(date, "", "UTC")).toBe("2026年12月18日, 12:05 UTC");
  expect(formatReaderDayTime({ time: Date.parse(date), dateOnly: false } satisfies ReportTime, now)).toBe("周五 12月18日 12:05");
});

test("shared dates localize Traditional Chinese and invalidate formatter language cache", () => {
  setReaderClockZone("UTC");
  setLanguage("zh-CN");
  expect(formatShortDate(date)).toBe("2026年12月18日");
  setLanguage("zh-TW");
  expect(formatShortDate(date)).toBe("2026年12月18日");
  expect(formatWeekdayDay(date)).toBe("週五 12月18日");
  expect(formatRelativeAge(now - 5 * 60_000, now)).toBe("5分鐘前");
  expect(formatCountdown(25 * 60_000)).toBe("25分鐘後");
  expect(formatCountdown(2 * 60 * 60_000 + 5 * 60_000)).toBe("2小時5分鐘後");
});

test("relative labels localize and preserve the existing English ladder", () => {
  setLanguage("en");
  expect(formatRelativeTime(date, now)).toBe("1h");
  expect(formatRelativeAge(now - 3 * 60 * 60_000, now)).toBe("3h ago");
  expect(formatCountdown(25 * 60_000)).toBe("in 25m");
  setLanguage("zh-CN");
  expect(formatRelativeTime(date, now)).toBe("1小时");
  expect(formatRelativeAge(now - 3 * 60 * 60_000, now)).toBe("3小时前");
  expect(formatCountdown(25 * 60_000)).toBe("25分钟后");
  const recent = Date.now() - 5 * 60_000;
  expect(formatTimeAgo(new Date(recent))).toBe("5分钟前");
});

test("reader dates order the year on the local calendar and countdowns keep whole days", () => {
  setReaderClockZone("Asia/Hong_Kong");
  const at = Date.parse("2026-12-31T23:59:00Z");
  const before = Date.parse("2026-12-31T15:59:00Z");
  for (const [locale, stamp, days] of [
    ["zh-CN", "周五 2027年1月1日 07:59", "49天后"],
    ["zh-TW", "週五 2027年1月1日 07:59", "49天後"],
    ["en", "Fri 1 Jan 2027 07:59", "in 49d"],
  ] as const) {
    setLanguage(locale);
    expect(formatReaderDayTime({ time: at, dateOnly: false }, before)).toBe(stamp);
    expect(formatReaderDayTime({ time: at, dateOnly: false }, at)).not.toContain("2027");
    expect(formatCountdown(49 * 86_400_000)).toBe(days);
  }
});
