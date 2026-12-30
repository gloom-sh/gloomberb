import { afterEach, describe, expect, test } from "bun:test";
import { getLanguage, setLanguage } from "../../../i18n";
import {
  compositeAxisTicks,
  formatCandleCountdown,
  formatChartLegendValue,
  formatCompositeAxisValue,
  formatCompositeCursorValue,
  formatCompositePointDetails,
  formatCompositeSeriesValue,
} from "./format";
import { compositeAxisLabelWidth } from "./panel-labels";
import type { CompositeAxisDomain } from "./types";
import type { ResolvedSeries } from "../../../time-series/types";

const originalLanguage = getLanguage();

function domain(min: number, max: number, unit = "", unitGroup = ""): CompositeAxisDomain {
  return { side: "left", min, max, scale: "linear", unit, unitGroup, seriesIds: ["series"] };
}

function logDomain(min: number, max: number, unit = "", unitGroup = ""): CompositeAxisDomain {
  return { ...domain(min, max, unit, unitGroup), scale: "log", maxTicks: 9 };
}

afterEach(() => setLanguage(originalLanguage));

describe("localized composite chart formatting", () => {
  test("English chart legends, axes and cursors keep their existing units", () => {
    setLanguage("en");
    expect(formatChartLegendValue(123_456_789, "USD", "currency-total")).toBe("$123.46M");
    expect(formatChartLegendValue(-123_456_789, "USD", "currency-total")).toBe("-$123.46M");
    expect(formatCompositeAxisValue(11_500, domain(0, 20_000))).toBe("12K");
    expect(formatCompositeAxisValue(100_500_000, domain(0, 150_000_000))).toBe("101M");
    expect(formatCompositeCursorValue(123_456_789, domain(0, 1_000_000_000, "USD", "currency-total"))).toBe("$123.46M");
    expect(compositeAxisTicks(domain(0, 1_000_000_000, "USD", "currency-total")).map((tick) => tick.label))
      .toEqual(["$1B", "$800M", "$600M", "$400M", "$200M", "$0"]);
  });

  test("Chinese chart units use 万, 亿 and 万亿 with HALF_UP and one unit for the axis", () => {
    setLanguage("zh-CN");
    expect(formatChartLegendValue(123_456_789, "USD", "currency-total")).toBe("$1.23亿");
    expect(formatChartLegendValue(-123_456_789, "USD", "currency-total")).toBe("-$1.23亿");
    expect(formatCompositeAxisValue(11_500, domain(0, 20_000))).toBe("1.2万");
    expect(formatCompositeAxisValue(100_500_000, domain(0, 150_000_000))).toBe("1.01亿");
    expect(formatCompositeAxisValue(-1_050_000_000_000, domain(-1_200_000_000_000, 1_200_000_000_000))).toBe("-1.05万亿");
    expect(formatCompositeCursorValue(123_456_789, domain(0, 1_000_000_000, "USD", "currency-total"))).toBe("$1.23亿");
    const ticks = compositeAxisTicks(domain(0, 1_000_000_000, "USD", "currency-total")).map((tick) => tick.label);
    expect(ticks).toEqual(["$10亿", "$8亿", "$6亿", "$4亿", "$2亿", "$0"]);

    setLanguage("zh-TW");
    expect(formatChartLegendValue(123_456_789, "USD", "currency-total")).toBe("$1.23億");
    expect(formatCompositeAxisValue(11_500, domain(0, 20_000))).toBe("1.2萬");
    expect(compositeAxisTicks(domain(0, 1_000_000_000, "USD", "currency-total")).map((tick) => tick.label))
      .toEqual(["$10億", "$8億", "$6億", "$4億", "$2億", "$0"]);
  });

  test("log axes keep every positive tick distinct across Chinese units", () => {
    setLanguage("zh-CN");
    const millions = compositeAxisTicks(logDomain(1, 100_000_000)).map((tick) => tick.label);
    expect(millions).toEqual(["1亿", "1000万", "100万", "10万", "1万", "1000", "100", "10", "1"]);
    expect(new Set(millions).size).toBe(millions.length);
    expect(millions.every((label) => /[1-9]/.test(label))).toBe(true);
    expect(compositeAxisTicks(logDomain(1, 10_000, "USD", "price")).map((tick) => tick.label))
      .toEqual(["$1万", "$1000", "$100", "$10", "$1"]);

    setLanguage("zh-TW");
    expect(compositeAxisTicks(logDomain(1, 1_000_000, "CNY", "currency-total")).map((tick) => tick.label))
      .toEqual(["¥100萬", "¥10萬", "¥1萬", "¥1000", "¥100", "¥10", "¥1"]);

    setLanguage("en");
    expect(compositeAxisTicks(logDomain(1, 100_000_000)).map((tick) => tick.label))
      .toEqual(["100M", "10M", "1M", "100K", "10K", "1K", "100", "10", "1"]);
  });

  test("Chinese currency legends and cursors keep sub-wan values in full units", () => {
    setLanguage("zh-CN");
    const total = domain(0, 20_000, "CNY", "currency-total");
    for (const [value, expected] of [[999, "¥999"], [1000, "¥1000"], [1500, "¥1500"], [9999, "¥9999"],
      [9999.995, "¥1万"], [10000, "¥1万"], [-1500, "-¥1500"]] as const) {
      expect(formatChartLegendValue(value, "CNY", "currency-total"), String(value)).toBe(expected);
      expect(formatCompositeCursorValue(value, total), String(value)).toBe(expected);
    }
    setLanguage("zh-TW");
    expect(formatChartLegendValue(1500, "CNY", "currency-total")).toBe("¥1500");
    expect(formatChartLegendValue(9999.995, "CNY", "currency-total")).toBe("¥1萬");
    setLanguage("en");
    expect(formatChartLegendValue(1500, "CNY", "currency-total")).toBe("¥1.5K");
    expect(formatChartLegendValue(9999, "CNY", "currency-total")).toBe("¥10K");
  });

  test("Cached axis labels refresh when the language changes", () => {
    const range = domain(0, 1_000_000_000, "USD", "currency-total");
    setLanguage("en");
    expect(compositeAxisTicks(range)[0]?.label).toBe("$1B");
    setLanguage("zh-CN");
    expect(compositeAxisTicks(range)[0]?.label).toBe("$10亿");
    setLanguage("zh-TW");
    expect(compositeAxisTicks(range)[0]?.label).toBe("$10億");
    setLanguage("en");
    expect(compositeAxisTicks(range)[0]?.label).toBe("$1B");
  });
});

describe("published figures in their own unit and scale", () => {
  const figures = (unit: string, unitGroup: string, figureDecimals: number): ResolvedSeries => ({
    id: "series", label: "Series", color: "#fff", unit, unitGroup, figureDecimals, nativeFrequency: "auto", dataShape: "scalar",
    style: "step", transform: "raw", axis: "left", panelId: "main", interpolation: "step-after", points: [],
  });
  const axis = (min: number, max: number, unit: string, unitGroup: string, figureDecimals: number): CompositeAxisDomain => (
    { ...domain(min, max, unit, unitGroup), figureDecimals }
  );

  test("a legend value, its axis and its cursor tag read in full, never as a rounded K or M", () => {
    setLanguage("en");
    // Weekly bank deposits in billions of dollars: 5.7K and 13K read as thousands and lost the unit.
    const deposits = figures("billion USD", "economic:billion usd", 2);
    expect(formatCompositeSeriesValue(5723.7547, deposits)).toBe("5,723.75");
    expect(formatCompositeSeriesValue(12639.9332, deposits)).toBe("12,639.93");
    const billions = axis(4_600, 12_900, "billion USD", "economic:billion usd", 2);
    expect(compositeAxisTicks(billions).map((tick) => tick.label)).toEqual(["12,000", "10,000", "8,000", "6,000"]);
    expect(formatCompositeCursorValue(5723.7547, billions)).toBe("5,723.75");
    // The gutter is sized for the tag's decimals, so the cursor's value is never clipped.
    expect(compositeAxisLabelWidth(billions, undefined, true)).toBeGreaterThanOrEqual("12,639.93".length);
    // A balance sheet in millions of dollars: 6.7M read as 6.7 million dollars.
    expect(formatCompositeSeriesValue(6_749_679, figures("million USD", "economic:million usd", 0))).toBe("6,749,679");
    expect(compositeAxisTicks(axis(6_560_000, 6_810_000, "million USD", "economic:million usd", 0)).map((tick) => tick.label))
      .toEqual(["6,800,000", "6,750,000", "6,700,000", "6,650,000", "6,600,000"]);
    // A level that crosses zero keeps a bare 0 beside ticks that need decimals.
    expect(compositeAxisTicks(axis(-0.03, 0.03, "index", "economic:index", 2)).map((tick) => tick.label))
      .toEqual(["0.02", "0", "-0.02"]);
  });

  test("a rate, a spread and a price keep their published decimals and their own unit mark", () => {
    setLanguage("en");
    // 4.0 was padded to 4.00% and 14.75 rounded to 14.8%.
    const rate = figures("%", "percent", 1);
    expect(formatCompositeSeriesValue(4, rate)).toBe("4.0%");
    expect(formatCompositeSeriesValue(14.75, figures("%", "percent", 2))).toBe("14.75%");
    expect(formatCompositeCursorValue(14.75, axis(10, 20, "%", "percent", 2))).toBe("14.75%");
    expect(compositeAxisTicks(axis(3.3, 4.5, "%", "percent", 1)).map((tick) => tick.label))
      .toEqual(["4.4%", "4.2%", "4.0%", "3.8%", "3.6%", "3.4%"]);
    expect(formatCompositeSeriesValue(97, figures("bp", "series:bp", 0))).toBe("97 bp");
    // A price per quantity states its unit beside the number, as a futures price does, and tags its axis with its sign.
    const gasoline = { ...figures("USD/gallon", "economic:usd/gallon", 3), statedUnit: "USD/gallon" };
    expect(formatCompositeSeriesValue(2.712, gasoline)).toBe("2.712");
    const perGallon = axis(2.1, 3.4, "USD/gallon", "economic:usd/gallon", 3);
    expect(formatCompositeCursorValue(2.712, perGallon)).toBe("$2.712");
    // An axis no step of 1, 2 or 5 suits takes quarters, to the cent: never 2.75 as a rounded $2.8.
    expect(compositeAxisTicks(perGallon).map((tick) => tick.label)).toEqual(["$3.25", "$3.00", "$2.75", "$2.50", "$2.25"]);
  });

  test("figures keep their source's scale in Chinese, where other axes take 万 and 亿", () => {
    setLanguage("zh-CN");
    const billions = axis(4_600, 12_900, "billion USD", "economic:billion usd", 2);
    expect(compositeAxisTicks(billions).map((tick) => tick.label)).toEqual(["12,000", "10,000", "8,000", "6,000"]);
    expect(formatCompositeSeriesValue(12639.9332, figures("billion USD", "economic:billion usd", 2))).toBe("12,639.93");
    expect(formatCompositeAxisValue(11_500, domain(0, 20_000))).toBe("1.2万");
  });

  test("a point's details say when its served version became available", () => {
    const date = new Date("2026-12-09T00:00:00Z");
    expect(formatCompositePointDetails({ date, observedAt: date, value: 5723.7547, availableOn: "2026-12-18" }))
      .toBe("Observed 2026-12-09 · Available 2026-12-18");
    expect(formatCompositePointDetails({ date, observedAt: date, value: 5723.7547 })).toBe("Observed 2026-12-09");
  });
});

test("a countdown rounds up to whole seconds, holds its width and stops at the close", () => {
  const bar = { seriesId: "price", start: 0, closesAt: 7_200_000 };
  expect(formatCandleCountdown(bar, 0)).toBe("02:00:00");
  expect(formatCandleCountdown(bar, 3_601_000)).toBe("00:59:59");
  const split = { ...bar, pause: { start: 900_000, end: 2_700_000 } };
  expect(formatCandleCountdown(split, 900_000)).toBe("");
  expect(formatCandleCountdown(split, 2_700_000)).toBe("01:15:00");
  expect(formatCandleCountdown(bar, bar.closesAt - 1)).toBe("00:00:01");
  expect(formatCandleCountdown(bar, bar.closesAt)).toBe("");
  expect(formatCandleCountdown({ ...bar, closesAt: 300_000 }, 1)).toBe("05:00");
});
