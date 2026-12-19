import { describe, expect, test } from "bun:test";
import { compositeAxisTicks } from "../chart/composite/format";
import type { CompositeAxisDomain } from "../chart/composite/types";
import { formatCompactAxis } from "./axis";

describe("localized compact chart axes", () => {
  test("English axes keep the existing compact units and precision", () => {
    expect(formatCompactAxis(91_250_000_000, { min: 0, max: 100_000_000_000 }, "en")).toBe("91B");
    expect(formatCompactAxis(600_000, { min: 0, max: 1_000_000 }, "en")).toBe("0.6M");
  });

  test("Chinese axes use 万, 亿 and 万亿 with decimal HALF_UP rounding", () => {
    expect(formatCompactAxis(11_500, { min: 0, max: 20_000 }, "zh-CN")).toBe("1.2万");
    expect(formatCompactAxis(100_500_000, { min: 100_000_000, max: 150_000_000 }, "zh-CN")).toBe("1.01亿");
    expect(formatCompactAxis(-1.05e12, { min: -1.2e12, max: 1.2e12 }, "zh-TW")).toBe("-1.1萬億");
    expect(formatCompactAxis(0, { min: 0, max: 1e8 }, "zh-CN")).toBe("0");
  });

  test("narrow linear ranges keep every tick after choosing a shared unit", () => {
    const domain: CompositeAxisDomain = {
      side: "left", min: 100_000_000, max: 100_040_000, scale: "linear", unit: "", unitGroup: "volume", seriesIds: ["series"], maxTicks: 9,
    };
    const labels = compositeAxisTicks(domain, (value, axis) => formatCompactAxis(value, axis, "zh-CN")).map((tick) => tick.label);
    expect(labels).toEqual(["1.00040亿", "1.00035亿", "1.00030亿", "1.00025亿", "1.00020亿", "1.00015亿", "1.00010亿", "1.00005亿", "1.00000亿"]);
    expect(new Set(labels).size).toBe(labels.length);
  });

  test("log table axes use per-tick units instead of collapsing positive values to zero", () => {
    const domain: CompositeAxisDomain = {
      side: "left", min: 1, max: 100_000_000, scale: "log", unit: "", unitGroup: "volume", seriesIds: ["series"], maxTicks: 9,
    };
    for (const locale of ["en", "zh-CN", "zh-TW"] as const) {
      const labels = compositeAxisTicks(domain, (value, axis) => formatCompactAxis(value, axis, locale)).map((tick) => tick.label);
      expect(labels).toHaveLength(9);
      expect(new Set(labels).size).toBe(labels.length);
      expect(labels.every((label) => /[1-9]/.test(label))).toBe(true);
    }
  });
});
