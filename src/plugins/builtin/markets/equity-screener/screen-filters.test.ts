import { expect, test } from "bun:test";
import type { ScreenCriterion, ScreenDefinition, ScreenFieldDefinition } from "../../../../api-client/equity-screener";
import { getLanguage, setLanguage } from "../../../../i18n";
import { screenText } from "./labels";
import { criterionText, formatCriterion, DEFAULT_SCREEN, parseCriterion, parseScreenDefinition } from "./model";
import {
  activeInValues,
  applyCurrencyFilter,
  applyExchangeFilter,
  applySectorFilter,
  applySortMetric,
  buildExchangeOptions,
  buildSectorOptions,
  defaultOperatorForField,
  groupedFieldOptions,
  parseEqsArg,
} from "./screen-filters";

test("picking a non-USD exchange auto-switches currency to its home currency and drops the untouched USD 10B default", () => {
  const result = applyExchangeFilter(DEFAULT_SCREEN, ["hkex"], ["USD", "HKD", "JPY"]);
  expect(result.definition.currency).toBe("HKD");
  expect(result.definition.criteria).toEqual([{ field: "exchange", op: "in", value: ["HKEX"] }]);
  expect(result.note).toContain("HKD");
  expect(parseScreenDefinition(result.definition).currency).toBe("HKD");
});

test("picking an exchange preserves user-added criteria and normalizes common aliases", () => {
  const custom: ScreenDefinition = {
    version: 1,
    currency: "USD",
    criteria: [
      { field: "trailingPE", op: "lte", value: 15 },
      { field: "dividendYieldPercent", op: "gte", value: 3 },
    ],
    sort: { field: "marketCap", direction: "desc" },
  };
  const result = applyExchangeFilter(custom, ["idx"], ["USD", "IDR"]);
  expect(result.definition.currency).toBe("IDR");
  expect(activeInValues(result.definition, "exchange")).toEqual(["JAKARTA"]);
  expect(result.definition.criteria).toHaveLength(3);
  expect(parseScreenDefinition(result.definition).currency).toBe("IDR");
});

test("picking multiple exchanges across different currencies switches cleanly to All currencies without monetary-sort failure", () => {
  const result = applyExchangeFilter(DEFAULT_SCREEN, ["HKEX", "JPX"], ["USD", "HKD", "JPY"]);
  expect(result.definition.currency).toBeNull();
  expect(result.definition.sort).toEqual({ field: "changePercent", direction: "desc" });
  expect(result.nextMetric).toBe("changePercent");
  expect(result.definition.criteria).toEqual([{ field: "exchange", op: "in", value: ["HKEX", "JPX"] }]);
  expect(parseScreenDefinition(result.definition).currency).toBeNull();
});

test("applyCurrencyFilter to All currencies clears monetary thresholds and switches monetary sort safely", () => {
  const screen: ScreenDefinition = {
    version: 1,
    currency: "USD",
    criteria: [
      { field: "marketCap", op: "gte", value: 10_000_000_000 },
      { field: "trailingPE", op: "lte", value: 20 },
    ],
    sort: { field: "marketCap", direction: "desc" },
  };
  const result = applyCurrencyFilter(screen, null);
  expect(result.definition.currency).toBeNull();
  expect(result.definition.criteria).toEqual([{ field: "trailingPE", op: "lte", value: 20 }]);
  expect(result.definition.sort).toEqual({ field: "changePercent", direction: "desc" });
  expect(result.nextMetric).toBe("changePercent");
  expect(parseScreenDefinition(result.definition).currency).toBeNull();
});

test("applySortMetric restores the selected exchange's home currency when sorting by a monetary metric from All currencies", () => {
  const screen: ScreenDefinition = {
    version: 1,
    currency: null,
    criteria: [{ field: "exchange", op: "in", value: ["JPX"] }],
    sort: { field: "changePercent", direction: "desc" },
  };
  const result = applySortMetric(screen, "marketCap");
  expect(result.definition.currency).toBe("JPY");
  expect(result.definition.sort).toEqual({ field: "marketCap", direction: "desc" });
  expect(parseScreenDefinition(result.definition).currency).toBe("JPY");
});

test("applySectorFilter adds, updates, and clears sector criteria", () => {
  const added = applySectorFilter(DEFAULT_SCREEN, ["Technology", "Financial Services"]);
  expect(activeInValues(added, "sector")).toEqual(["Technology", "Financial Services"]);
  const cleared = applySectorFilter(added, []);
  expect(activeInValues(cleared, "sector")).toEqual([]);
});

test("parseEqsArg builds top-companies screens for known exchange codes and aliases", () => {
  const hk = parseEqsArg("hkex");
  expect(hk).not.toBeNull();
  expect(hk?.currency).toBe("HKD");
  expect(activeInValues(hk!, "exchange")).toEqual(["HKEX"]);
  expect(hk?.sort).toEqual({ field: "marketCap", direction: "desc" });

  const id = parseEqsArg("idx");
  expect(id?.currency).toBe("IDR");
  expect(activeInValues(id!, "exchange")).toEqual(["JAKARTA"]);

  const multi = parseEqsArg("HKEX JPX");
  expect(multi?.currency).toBeNull();
  expect(activeInValues(multi!, "exchange")).toEqual(["HKEX", "JPX"]);

  expect(parseEqsArg("not-an-exchange")).toBeNull();
  expect(parseEqsArg("")).toBeNull();
});

test("parseCriterion canonicalizes typed exchange, sector, and currency values", () => {
  const exchangeField: ScreenFieldDefinition = { id: "exchange", label: "Exchange", kind: "category", unit: "", description: "", operators: ["in"] };
  const sectorField: ScreenFieldDefinition = { id: "sector", label: "Sector", kind: "category", unit: "", description: "", operators: ["in"] };
  const currencyField: ScreenFieldDefinition = { id: "currency", label: "Currency", kind: "category", unit: "", description: "", operators: ["in"] };

  expect(parseCriterion(exchangeField, "in", "hkex, idx, klse")).toEqual({
    field: "exchange",
    op: "in",
    value: ["HKEX", "JAKARTA", "BURSAMY"],
  });
  expect(parseCriterion(sectorField, "in", "technology, financial services")).toEqual({
    field: "sector",
    op: "in",
    value: ["Technology", "Financial Services"],
  });
  expect(parseCriterion(currencyField, "in", "hkd, jpy")).toEqual({
    field: "currency",
    op: "in",
    value: ["HKD", "JPY"],
  });
});

test("groupedFieldOptions puts Universe & Identity first and defaultOperatorForField picks intuitive operators", () => {
  const sample: ScreenFieldDefinition[] = [
    { id: "trailingPE", label: "Trailing P/E", kind: "number", unit: "x", description: "", operators: ["gte", "lte", "between"] },
    { id: "marketCap", label: "Market cap", kind: "number", unit: "currency", description: "", operators: ["gte", "lte", "between"] },
    { id: "exchange", label: "Exchange", kind: "category", unit: "", description: "", operators: ["in"] },
    { id: "sp500Member", label: "S&P 500 member", kind: "number", unit: "", description: "", operators: ["eq", "gte", "lte"] },
  ];
  const grouped = groupedFieldOptions(sample);
  expect(grouped[0]?.value).toBe("exchange");
  expect(grouped[0]?.group).toBe("Universe & Identity");
  expect(defaultOperatorForField(sample[0]!)).toBe("lte");
  expect(defaultOperatorForField(sample[1]!)).toBe("gte");
  expect(defaultOperatorForField(sample[2]!)).toBe("in");
  expect(defaultOperatorForField(sample[3]!)).toBe("eq");
});

test("buildExchangeOptions groups venues by region with readable names and home currencies", () => {
  const options = buildExchangeOptions(["NASDAQ", "HKEX", "BURSAMY", "LSE"]);
  expect(options[0]?.value).toBe("BURSAMY");
  expect(options[0]?.group).toBe("Asia-Pacific");
  expect(options[0]?.label).toBe("BURSAMY");
  expect(options[0]?.description).toBe("Bursa Malaysia · MYR");
  const hkex = options.find((o) => o.value === "HKEX");
  expect(hkex?.label).toBe("HKEX");
  expect(hkex?.description).toContain("Hong Kong");
  expect(hkex?.description).toContain("HKD");
  expect(options.find((o) => o.value === "NASDAQ")?.group).toBe("Americas");
  expect(options.find((o) => o.value === "LSE")?.group).toBe("Europe");
});

test("Chinese screen pickers keep English search terms, API values and raw report criteria", () => {
  const previous = getLanguage();
  try {
    setLanguage("zh-CN");
    const [field] = groupedFieldOptions([
      { id: "trailingPE", label: "Trailing P/E", kind: "number", unit: "x", description: "", operators: ["lte"] },
    ]);
    expect(field?.label).toBe("滚动市盈率");
    expect(field?.keywords).toContain("Trailing P/E");
    expect(field?.value).toBe("trailingPE");
    const technology = buildSectorOptions([]).find((option) => option.label === "科技");
    expect(technology?.value).toBe("Technology");
    const sector: ScreenCriterion = { field: "sector", op: "in", value: ["Technology"] };
    expect(formatCriterion(sector, screenText)).toBe("板块 属于 科技");
    expect(criterionText(sector)).toBe("Sector in Technology");
    expect(formatCriterion({ field: "symbol", op: "in", value: ["VALUE"] }, screenText)).toContain("VALUE");
    setLanguage("en");
    expect(formatCriterion(sector, screenText)).toBe(criterionText(sector));
  } finally {
    setLanguage(previous);
  }
});
