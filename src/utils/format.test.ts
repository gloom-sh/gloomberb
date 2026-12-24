import { afterEach, describe, expect, test } from "bun:test";
import { getLanguage, setLanguage } from "../i18n";
import { formatReportedMoney } from "./reported-money";
import {
  chineseFinancialLocale,
  chineseFinancialUnit,
  compactUnits,
  formatCompact,
  formatCompactAmount,
  formatCompactCurrency,
  formatChineseFinancialNumber,
  formatTradeSize,
  inFigureColumn,
  MISSING_VALUE,
} from "./format";

const originalLanguage = getLanguage();
afterEach(() => setLanguage(originalLanguage));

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

  test("Chinese compact rounding uses decimal HALF_UP at midpoints, neighbours and unit promotions", () => {
    const cases: Array<[number, string, string, string, string]> = [
      [11_500, "1.2万", "+1.2万", "1.2萬", "-1.2萬"],
      [100_500_000, "1.01亿", "+1.01亿", "1.01億", "-1.01億"],
      [1_005_000_000_000, "1.01万亿", "+1.01万亿", "1.01萬億", "-1.01萬億"],
      [174_400_000_000, "1744亿", "+1744.00亿", "1744億", "-1744.00億"],
    ];
    for (const [value, compact, signed, twCompact, twNegative] of cases) {
      expect(formatCompact(value, { locale: "zh-CN" }), String(value)).toBe(compact);
      expect(formatCompact(-value, { locale: "zh-CN" }), String(-value)).toBe(`-${compact}`);
      expect(formatCompact(value, { locale: "zh-TW" }), String(value)).toBe(twCompact);
      expect(formatCompact(-value, { locale: "zh-TW" }), String(-value)).toBe(`-${twCompact}`);
      expect(formatCompactAmount(value, { locale: "zh-CN", signed: true }), String(value)).toBe(signed);
      expect(formatCompactAmount(-value, { locale: "zh-TW" }), String(-value)).toBe(twNegative);
    }
    expect(formatCompact(11_499, { locale: "zh-CN" })).toBe("1.1万");
    expect(formatCompact(11_501, { locale: "zh-CN" })).toBe("1.2万");
    expect(formatCompact(100_499_999, { locale: "zh-CN" })).toBe("1亿");
    expect(formatCompact(100_500_001, { locale: "zh-CN" })).toBe("1.01亿");
    expect(formatCompact(1_004_999_999_999, { locale: "zh-CN" })).toBe("1万亿");
    expect(formatCompact(1_005_000_000_001, { locale: "zh-CN" })).toBe("1.01万亿");
    expect(formatCompact(9_999.995, { locale: "zh-CN" })).toBe("1万");
    expect(formatCompact(11_500, { locale: "zh-CN", fixedDecimals: true })).toBe("1.2万");
    expect(formatCompact(100_500_000, { locale: "zh-CN", fixedDecimals: true })).toBe("1.01亿");
    expect(formatCompact(10_000, { locale: "zh-TW", fixedDecimals: true })).toBe("1.0萬");
    expect(formatCompactAmount(0.005, { locale: "zh-CN", signed: true })).toBe("+0.01");
    expect(formatCompactAmount(-0.004, { locale: "zh-CN" })).toBe("0.00");
    expect(formatCompactAmount(0.004, { locale: "zh-CN" })).toBe("0.00");
  });

  test("locale tags parse complete language subtags and reject malformed Chinese tags", () => {
    const simplified = [
      "zh", "zh-CN", "zh_CN", "zh-CN-u-nu-latn", "zh-Hans", "zh-Hans-CN",
      "zh-Hans-SG", "zh-SG", "zh-MY", "zh_MY", "zh-CN-u-ca-gregory-nu-latn", "zh-Hans-TW",
    ];
    for (const locale of simplified) {
      expect(formatCompact(123_456_789, { locale }), locale).toBe("1.23亿");
    }
    const traditional = [
      "zh-TW", "zh_TW", "zh-HK", "zh_MO", "zh-Hant", "zh-Hant-TW",
      "zh-Hant-HK", "zh-HK-u-nu-latn", "zh-Hant-HK-u-nu-latn", "zh-Hant-CN",
    ];
    for (const locale of traditional) {
      expect(formatCompact(123_456_789, { locale }), locale).toBe("1.23億");
    }
    for (const locale of [
      "zh-hansfake", "zh-Hansfake", "zh-Latn", "zh-US", "zh-CN-extra",
      "zh--CN", "zh-CN-", "zh-CN-u", "zh-CN-u-nu-latn-u-ca-gregory",
      "fr-CN", "ja-JP", "ko-KR", "es-ES", "en-US", "", "   ",
    ]) {
      expect(formatCompact(123_456_789, { locale }), locale).toBe("123.46M");
    }
    expect(formatCompact(123_456_789, { locale: null })).toBe("123.46M");
    expect(formatCompact(123_456_789, { locale: undefined })).toBe("123.46M");
  });

  test.each([
    ["zh-TW-x-a", "1.23億"],
    ["zh-CN-u-nu-latn-x-u", "1.23亿"],
    ["zh-TW-X-a-x-u-12345678", "1.23億"],
    ["zh-CN-x", "123.46M"],
    ["zh-TW-x-a-", "123.46M"],
    ["zh-CN-x-abcdefghi", "123.46M"],
    ["zh-CN-x-a-!", "123.46M"],
    ["zh-CN-u-x-a", "123.46M"],
    ["zh-CN-u-nu-latn-U-ca-gregory-x-a", "123.46M"],
  ])("handles private use in %s", (locale, expected) => {
    expect(formatCompact(123_456_789, { locale })).toBe(expected);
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

  test("reported-money helper follows the active language without changing default English", () => {
    expect(formatReportedMoney(4_860_000_000_000, "USD")).toBe("4.86T USD");
    expect(formatReportedMoney(14_532_000_000, "USD")).toBe("14.53B USD");
    setLanguage("zh-CN");
    expect(formatReportedMoney(4_860_000_000_000, "USD")).toBe("4.86万亿 USD");
    expect(formatReportedMoney(14_532_000_000, "USD")).toBe("145.32亿 USD");
    setLanguage("zh-TW");
    expect(formatReportedMoney(4_860_000_000_000, "USD")).toBe("4.86萬億 USD");
  });

  test("compact trade sizes follow an explicit locale while default compact sizes stay English", () => {
    expect(formatTradeSize(12_345, { compact: true })).toBe("12.3k");
    expect(formatTradeSize(12_345, { compact: true, locale: "zh-CN" })).toBe("1.2万");
    expect(formatTradeSize(9_999, { compact: true, locale: "zh-CN" })).toBe("9,999");
  });
});

describe("Chinese financial statement units", () => {
  test("decimal scale, midpoints, small values and missing values follow the statement reference", () => {
    const cases: Array<[number[], number, string, string, string]> = [
      [[0, -0], 1, "", "", "0.00|0.00"],
      [[9_999.994], 1, "", "", "9,999.99"],
      [[9_999.995], 10_000, "万", "萬", "1.00"],
      [[10_000], 10_000, "万", "萬", "1.00"],
      [[11_500, -11_500], 10_000, "万", "萬", "1.15|-1.15"],
      [[99_999_949], 10_000, "万", "萬", "9,999.99"],
      [[99_999_950], 100_000_000, "亿", "億", "1.00"],
      [[100_000_000], 100_000_000, "亿", "億", "1.00"],
      [[100_500_000, -100_500_000], 100_000_000, "亿", "億", "1.01|-1.01"],
      [[999_999_499_999], 100_000_000, "亿", "億", "9,999.99"],
      [[999_999_500_000], 1_000_000_000_000, "万亿", "萬億", "1.00"],
      [[1_005_000_000_000], 1_000_000_000_000, "万亿", "萬億", "1.01"],
      [[174_434_000_000, 172_100_000_000], 100_000_000, "亿", "億", "1,744.34|1,721.00"],
      [[100_000_000, 100_000, 1_000, 1, -1], 100_000_000, "亿", "億", "1.00|0.0010|0.000010|1.00e-8|-1.00e-8"],
      [[Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY], 1, "", "", "—|—|—"],
      [[-201_500_000, 50_000_000, 0], 100_000_000, "亿", "億", "-2.02|0.50|0.00"],
      [[120], 1, "", "", "120.00"],
      [[1_797_594_600_000], 1_000_000_000_000, "万亿", "萬億", "1.80"],
      [[221_488_251_000], 100_000_000, "亿", "億", "2,214.88"],
      [[9_117_197_565], 100_000_000, "亿", "億", "91.17"],
      [[13_760_456_000_000], 1_000_000_000_000, "万亿", "萬億", "13.76"],
      [[-158_423_000_000], 100_000_000, "亿", "億", "-1,584.23"],
      [[2_149_124_000_000], 1_000_000_000_000, "万亿", "萬億", "2.15"],
      [[2_113_824_000_000], 1_000_000_000_000, "万亿", "萬億", "2.11"],
      [[3_190_038_000], 100_000_000, "亿", "億", "31.90"],
      [[428_405_000], 100_000_000, "亿", "億", "4.28"],
    ];
    for (const [values, divisor, simplified, traditional, expected] of cases) {
      expect(chineseFinancialUnit(values, "zh-CN")).toEqual({ divisor, suffix: simplified });
      expect(chineseFinancialUnit(values, "zh-TW")).toEqual({ divisor, suffix: traditional });
      expect(values.map((value) => formatChineseFinancialNumber(value, divisor)).join("|"), String(values)).toBe(expected);
    }
  });

  test("Chinese locale selection and whole share counts stay predictable", () => {
    expect(chineseFinancialLocale("zh-CN")).toBe("zh-CN");
    expect(chineseFinancialLocale("zh-Hans-SG")).toBe("zh-CN");
    expect(chineseFinancialLocale("zh-TW")).toBe("zh-TW");
    expect(chineseFinancialLocale("zh-Hant-HK")).toBe("zh-TW");
    expect(chineseFinancialLocale("en")).toBeNull();
    expect(chineseFinancialLocale("es-ES")).toBeNull();
    expect(formatChineseFinancialNumber(1_500, 1, { wholeInteger: true })).toBe("1,500");
    expect(formatChineseFinancialNumber(1_500.5, 1, { wholeInteger: true })).toBe("1,500.50");
  });
});
