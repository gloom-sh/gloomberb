import { afterEach, expect, test } from "bun:test";
import { setLanguage } from "../../../../i18n";
import {
  describeChartResolution,
  formatChartComparisonAsOf,
  formatChartDateWindow,
} from "./viewport-labels";

afterEach(() => setLanguage("en"));

const NOW = new Date("2026-12-25T00:00:00Z");

test("formats chart date windows in Simplified Chinese and keeps English unchanged", () => {
  expect(formatChartDateWindow({
    start: "2026-09-17T00:00:00Z",
    end: "2026-09-23T00:00:00Z",
  }, "UTC", NOW, "zh-CN")).toBe("2026年9月17日至9月23日");
  expect(formatChartDateWindow({
    start: "2025-12-31T00:00:00Z",
    end: "2026-01-05T00:00:00Z",
  }, "UTC", NOW, "zh-CN")).toBe("2025年12月31日至2026年1月5日");
  expect(formatChartDateWindow({
    start: "2026-09-23T00:00:00Z",
    end: "2026-09-23T00:00:00Z",
  }, "UTC", NOW, "zh-CN")).toBe("2026年9月23日交易时段");

  expect(formatChartDateWindow({
    start: "2026-09-17T00:00:00Z",
    end: "2026-09-23T00:00:00Z",
  }, "UTC", NOW, "en")).toBe("Sep 17 to Sep 23");
  expect(formatChartDateWindow({
    start: "2025-12-31T00:00:00Z",
    end: "2026-01-05T00:00:00Z",
  }, "UTC", NOW, "en")).toBe("Dec 31 2025 to Jan 5 2026");
  expect(formatChartDateWindow({
    start: "2026-09-23T00:00:00Z",
    end: "2026-09-23T00:00:00Z",
  }, "UTC", NOW, "en")).toBe("Sep 23 session");
});

test("caches date formatters by both language and time zone", () => {
  const window = { start: "2026-09-22T20:00:00Z", end: "2026-09-22T20:00:00Z" };
  expect(formatChartDateWindow(window, "UTC", NOW, "en")).toBe("Sep 22 session");
  expect(formatChartDateWindow(window, "Asia/Shanghai", NOW, "zh-CN")).toBe("2026年9月23日交易时段");
  expect(formatChartDateWindow(window, "UTC", NOW, "en")).toBe("Sep 22 session");
  expect(formatChartDateWindow(window, "UTC", NOW, "zh-CN")).toBe("2026年9月22日交易时段");
  expect(formatChartDateWindow(window, "Asia/Shanghai", NOW, "en")).toBe("Sep 23 session");
  expect(formatChartDateWindow(window, "Not/AZone", NOW, "zh-CN")).toBe("2026年9月22日交易时段");
});

test("formats comparison as-of text with localized partial and close wording", () => {
  expect(formatChartComparisonAsOf("2026-12-18", 2026, false, "zh-CN")).toBe("2026年12月18日 收盘");
  expect(formatChartComparisonAsOf("2026-12-18", 2026, true, "zh-CN")).toBe("2026年12月18日 部分交易");
  expect(formatChartComparisonAsOf("2026-12-18", 2026, false, "en")).toBe("Fri 18 Dec close");
  expect(formatChartComparisonAsOf("2026-12-18", 2026, false, "zh-TW")).toBe("Fri 18 Dec close");
  expect(formatChartComparisonAsOf("2026-12-18", 2026, false, "es")).toBe("Fri 18 Dec close");
});

test("describes chart resolutions in the request language without changing English", () => {
  expect(describeChartResolution("auto", "zh-CN")).toBe("为当前区间自动选择时间粒度。");
  expect(describeChartResolution("1h", "zh-CN")).toBe("使用 1 小时观测值。");
  expect(describeChartResolution("5m", "zh-CN")).toBe("使用 5 分钟观测值。");
  expect(describeChartResolution("auto", "en")).toBe("Choose an interval automatically for the active range.");
  expect(describeChartResolution("1h", "en")).toBe("Use hourly observations.");
  expect(describeChartResolution("5m", "ja")).toBe("Use 5-minute observations.");
});
