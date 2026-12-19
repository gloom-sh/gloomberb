import { afterEach, describe, expect, test } from "bun:test";
import { getLanguage, setLanguage } from "../../../i18n";
import {
  compositeAxisTicks,
  formatChartLegendValue,
  formatCompositeAxisValue,
  formatCompositeCursorValue,
} from "./format";
import type { CompositeAxisDomain } from "./types";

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
