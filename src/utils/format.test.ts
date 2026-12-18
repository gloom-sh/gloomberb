import { describe, expect, test } from "bun:test";
import {
  compactUnits,
  formatCompact,
  formatCompactAmount,
  formatCompactCurrency,
  inFigureColumn,
  MISSING_VALUE,
} from "./format";

describe("localized compact numbers", () => {
  test("the default and explicit English locale preserve existing output", () => {
    const values = [0, 999, 9_999, 12_345, 999_950, 1_234_567, 1_234_567_890, 1.23e12, -12_345, -0.004];
    expect(values.map((value) => formatCompact(value))).toEqual([
      "0",
      "999",
      "10k",
      "12.3k",
      "1M",
      "1.23M",
      "1.23B",
      "1.23T",
      "-12.3k",
      "0",
    ]);
    expect(values.map((value) => formatCompact(value, { locale: "en" }))).toEqual(values.map((value) => formatCompact(value)));
    expect(formatCompact(12_000, { fixedDecimals: true })).toBe("12.0k");
    expect(formatCompactAmount(-12_000)).toBe("-12.0k");
    expect(formatCompactAmount(12_000, { signed: true })).toBe("+12.0k");
    expect(formatCompactCurrency(1.25e9, "USD")).toBe("1.25B USD");
    expect([undefined, Number.NaN, Number.POSITIVE_INFINITY].map((value) => formatCompact(value, { locale: "zh-CN" })))
      .toEqual([MISSING_VALUE, MISSING_VALUE, MISSING_VALUE]);
  });

  test("zh-CN uses 万, 亿 and 万亿 with base-10000 promotion", () => {
    const cases: Array<[number, string, string | undefined]> = [
      [9_999, "9999", "not 1万"],
      [10_000, "1万", "first unit"],
      [12_345, "1.2万", "one decimal in 万"],
      [9_999_999, "1000万", "do not promote to 亿 early"],
      [99_999_999, "1亿", "round up at 10,000万"],
      [123_456_789, "1.23亿", "two decimals in 亿"],
      [999_999_999_999, "1万亿", "round up at 10,000亿"],
      [1_234_567_890_123, "1.23万亿", "two decimals in 万亿"],
      [-12_345, "-1.2万", "negative sign"],
      [-0.004, "0", "a value rounding to zero carries no sign"],
      [-0, "0", "negative zero"],
    ];
    for (const [value, expected] of cases) {
      expect(formatCompact(value, { locale: "zh-CN" }), String(value)).toBe(expected);
    }
  });

  test("zh-TW uses traditional units and accepts traditional locale tags", () => {
    for (const locale of ["zh-TW", "zh_TW", "zh-Hant", "zh-Hant-TW", "zh-HK"]) {
      expect(formatCompact(12_345, { locale }), locale).toBe("1.2萬");
      expect(formatCompact(123_456_789, { locale }), locale).toBe("1.23億");
      expect(formatCompact(1_234_567_890_123, { locale }), locale).toBe("1.23萬億");
    }
    for (const locale of ["zh-CN", "zh_CN", "zh-Hans", "zh-Hans-CN", "zh-SG"]) {
      expect(formatCompact(1_234_567_890_123, { locale }), locale).toBe("1.23万亿");
    }
  });

  test("fixed decimals keep columns aligned in Chinese and figure-column scope stays opt-in per call", () => {
    expect(formatCompact(10_000, { locale: "zh-CN", fixedDecimals: true })).toBe("1.0万");
    expect(formatCompact(12_000, { locale: "zh-TW", fixedDecimals: true })).toBe("1.2萬");
    expect(formatCompact(1e8, { locale: "zh-CN", fixedDecimals: true })).toBe("1.00亿");
    expect(formatCompact(1e12, { locale: "zh-TW", fixedDecimals: true })).toBe("1.00萬億");
    expect(inFigureColumn(() => formatCompact(12_000, { locale: "zh-CN" }))).toBe("1.2万");
    expect(formatCompact(12_000, { locale: "zh-CN" })).toBe("1.2万");
    expect(inFigureColumn(() => formatCompact(12_000, { locale: "en" }))).toBe("12.0k");
  });

  test("amounts, currencies and unknown locales share the same unit tables", () => {
    expect(formatCompactAmount(12_000, { locale: "zh-CN" })).toBe("1.2万");
    expect(formatCompactAmount(-1e8, { locale: "zh-TW" })).toBe("-1.00億");
    expect(formatCompactAmount(1e8, { locale: "zh-CN", signed: true })).toBe("+1.00亿");
    expect(formatCompactCurrency(1.25e9, "CNY", { locale: "zh-CN" })).toBe("12.5亿 CNY");
    expect(formatCompactCurrency(1.25e12, "USD", { locale: "zh-TW" })).toBe("1.25萬億 USD");
    for (const locale of [undefined, null, "", "en-US", "ja", "ko", "es-ES"]) {
      expect(formatCompact(12_345, { locale }), String(locale)).toBe("12.3k");
    }
    expect(compactUnits("zh-CN").map(({ divisor, suffix }) => [divisor, suffix])).toEqual([
      [1e12, "万亿"],
      [1e8, "亿"],
      [1e4, "万"],
      [1, ""],
    ]);
    expect(compactUnits("en").map(({ divisor, suffix }) => [divisor, suffix])).toEqual([
      [1e12, "T"],
      [1e9, "B"],
      [1e6, "M"],
      [1e3, "k"],
      [1, ""],
    ]);
  });
});
