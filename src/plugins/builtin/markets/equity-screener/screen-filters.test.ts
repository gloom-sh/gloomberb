import { expect, test } from "bun:test";
import {
  CATEGORY_FIELDS,
  NUMERIC_FIELDS,
  type ScreenCheckPayload,
  type ScreenCriterion,
  type ScreenDefinition,
  type ScreenFieldDefinition,
} from "../../../../api-client/equity-screener";
import { getLanguage, setLanguage, tc } from "../../../../i18n";
import { displayWidth } from "../../../../utils/format";
import { screenText } from "./labels";
import { criterionText, formatCriterion, DEFAULT_SCREEN, parseCriterion, parseScreenDefinition, screenLabel, SHORT_LABELS } from "./model";
import { checkRows } from "./screen-check";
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
    expect(screenText("min")).toBe("最小值");
    expect(screenText("max")).toBe("最大值");

    // All 139 screener fields stay searchable in English and Chinese while keeping canonical field IDs.
    const allFields: ScreenFieldDefinition[] = [
      ...NUMERIC_FIELDS.map((id): ScreenFieldDefinition => ({ id, label: screenLabel(id), kind: "number", unit: "", description: "", operators: ["gte"] })),
      ...CATEGORY_FIELDS.map((id): ScreenFieldDefinition => ({ id, label: screenLabel(id), kind: "category", unit: "", description: "", operators: ["in"] })),
    ];
    expect(allFields).toHaveLength(139);
    const grouped = groupedFieldOptions(allFields);
    expect(grouped).toHaveLength(139);
    expect(new Set(grouped.map((option) => option.value))).toEqual(new Set(allFields.map((entry) => entry.id)));
    for (const option of grouped) {
      const english = screenLabel(option.value);
      expect(option.label, option.value).toBe(screenText(english));
      if (option.label !== english) expect(option.keywords, option.value).toContain(english);
    }

    // Compact EQS column headers stay concise in zh-CN so narrow tables fit multiple columns.
    for (const id of NUMERIC_FIELDS) {
      const heading = tc("eqs-column:", SHORT_LABELS[id]);
      expect(displayWidth(heading), `${id}: ${heading}`).toBeLessThanOrEqual(12);
    }

    // Ticker-check rows localize composite grades and sectors when given screenText, keeping raw export rows English.
    const payload: ScreenCheckPayload = {
      version: 1,
      status: "available",
      symbol: "AAPL",
      definition: DEFAULT_SCREEN,
      snapshot: { id: "snap-1", assembledAt: "2026-12-15T15:00:00Z", expiresAt: "2026-12-15T16:00:00Z", sourceOldestAt: null, sourceNewestAt: null },
      matches: true,
      row: { symbol: "AAPL", exchange: "NASDAQ", name: "Apple Inc.", currency: "USD", sector: "Technology", industry: "Consumer Electronics" },
      criteria: [
        { criterion: { field: "gradeComposite", op: "gte", value: 3 }, implicit: false, state: "available", value: 3.5, unit: "", passes: true, asOf: "2026-12-15", observedAt: null, reason: null },
        { criterion: { field: "sector", op: "in", value: ["Technology"] }, implicit: false, state: "available", value: "Technology", unit: "", passes: true, asOf: "2026-12-15", observedAt: null, reason: null },
      ],
      warnings: [],
    };
    const zhCheck = checkRows(payload, screenText);
    expect(zhCheck[0]?.value).toBe("3.50 较强");
    expect(zhCheck[1]?.value).toBe("科技");
    const rawCheck = checkRows(payload);
    expect(rawCheck[0]?.value).toBe("3.50 Strong");
    expect(rawCheck[1]?.value).toBe("Technology");

    setLanguage("en");
    expect(formatCriterion(sector, screenText)).toBe(criterionText(sector));
  } finally {
    setLanguage(previous);
  }
});
