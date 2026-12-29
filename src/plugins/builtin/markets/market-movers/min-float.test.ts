import { afterEach, describe, expect, test } from "bun:test";
import { getLanguage, setLanguage } from "../../../../i18n";
import {
  ANY_FLOAT,
  meetsMinFloat,
  minFloatEmptyTitle,
  minFloatFilter,
  minFloatShares,
  normalizeMinFloat,
} from "./min-float";

const originalLanguage = getLanguage();

afterEach(() => setLanguage(originalLanguage));

describe("mover float minimum", () => {
  test("normalizes and stores exact shares independently of the display language", () => {
    for (const language of ["en", "zh-CN", "zh-TW"] as const) {
      setLanguage(language);
      for (const [raw, shares] of [
        ["500k", 500_000],
        ["10M", 10_000_000],
        ["10000000", 10_000_000],
        ["25000000", 25_000_000],
        ["1B", 1_000_000_000],
        ["1234567", 1_234_567],
        ["9999", 9_999],
      ] as const) {
        const normalized = normalizeMinFloat(raw);
        expect(normalized, `${language} ${raw}`).toBe(String(shares));
        expect(minFloatShares(normalized), `${language} ${raw}`).toBe(shares);
        expect(minFloatShares(raw), `${language} ${raw}`).toBe(shares);
      }
      expect(normalizeMinFloat("any")).toBe(ANY_FLOAT);
      expect(normalizeMinFloat("0")).toBe(ANY_FLOAT);
      for (const invalid of ["", "movers", "1T", "1.2.3M"]) {
        expect(() => normalizeMinFloat(invalid), `${language} ${invalid}`).toThrow("--min-float");
      }
    }
    expect(minFloatShares("1000万")).toBeNull();
    expect(minFloatShares("1000萬")).toBeNull();
    expect(() => normalizeMinFloat("1000万")).toThrow("--min-float");
  });

  test("keeps exact filters and formats their labels in the active language", () => {
    const rows = [{ symbol: "SMALL", floatShares: 1_000_000 }, { symbol: "EXACT", floatShares: 10_000_000 },
      { symbol: "LARGE", floatShares: 25_000_000 }, { symbol: "UNKNOWN", floatShares: null }];
    const minimum = minFloatShares(normalizeMinFloat("10M"));
    expect(rows.filter((row) => meetsMinFloat(row.floatShares, minimum)).map((row) => row.symbol)).toEqual(["EXACT", "LARGE"]);
    const exact = minFloatShares(normalizeMinFloat("1234567"));
    expect(rows.filter((row) => meetsMinFloat(row.floatShares, exact)).map((row) => row.symbol)).toEqual(["EXACT", "LARGE"]);

    setLanguage("zh-CN");
    const preset = minFloatFilter("10000000", () => {});
    expect(preset.value).toBe("10M");
    expect(preset.options.find((option) => option.value === "10M")?.label).toBe("1000万");
    expect(minFloatEmptyTitle("10000000")).toContain("1000万");
    const custom = minFloatFilter("500000", () => {});
    expect(custom.value).toBe("500000");
    expect(custom.options.find((option) => option.value === "500000")?.label).toBe("50万");

    setLanguage("zh-TW");
    expect(minFloatFilter("10000000", () => {}).options.find((option) => option.value === "10M")?.label).toBe("1000萬");
    expect(minFloatEmptyTitle("10000000")).toContain("1000萬");

    setLanguage("en");
    expect(minFloatFilter("10000000", () => {}).options.find((option) => option.value === "10M")?.label).toBe("10M");
    expect(minFloatEmptyTitle("10000000")).toContain("10M");
  });
});
