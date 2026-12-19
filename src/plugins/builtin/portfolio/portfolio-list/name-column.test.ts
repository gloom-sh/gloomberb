import { expect, test } from "bun:test";
import { DEFAULT_COLUMNS, DEFAULT_PORTFOLIO_COLUMN_IDS, createDefaultConfig } from "../../../../types/config";
import { createTestQuote } from "../../../../test-support/data-provider";
import { createTestTicker } from "../../../../test-support/ticker";
import { displayWidth } from "../../../../utils/format";
import {
  applyPortfolioPaneSetting,
  resolvePortfolioNameDisplay,
  withPortfolioNameColumn,
} from "./name-column";
import { portfolioRowSummary } from "./row-summary";
import { buildPortfolioPaneSettingsDef, getPortfolioPaneSettings, resolveVisibleColumns } from "./settings";

const watchlistDefault = DEFAULT_COLUMNS.map((column) => column.id);
const portfolioDefault = [...DEFAULT_PORTFOLIO_COLUMN_IDS];
const custom = ["ticker", "price", "shares", "pnl"];
const ids = (columns: ReadonlyArray<{ id: string }>) => columns.map((column) => column.id);

test("name display defaults only for absent or exact legacy column orders", () => {
  expect(resolvePortfolioNameDisplay(undefined, portfolioDefault)).toBe("auto");
  expect(resolvePortfolioNameDisplay({ columnIds: watchlistDefault }, watchlistDefault)).toBe("auto");
  expect(resolvePortfolioNameDisplay({ columnIds: portfolioDefault }, portfolioDefault)).toBe("auto");
  expect(resolvePortfolioNameDisplay({ columnIds: custom }, custom)).toBe("hidden");
  expect(resolvePortfolioNameDisplay({ columnIds: ["ticker", "name", "price"] }, ["ticker", "name", "price"])).toBe("always");
  expect(resolvePortfolioNameDisplay({ nameDisplay: "auto", columnIds: custom }, custom)).toBe("auto");
  expect(resolvePortfolioNameDisplay({ nameDisplay: "hidden", columnIds: ["ticker", "name"] }, ["ticker", "name"])).toBe("hidden");
});

test("the name preference keeps explicit columns, hides removed columns, and never stores autos in columnIds", () => {
  let settings: Record<string, unknown> = { columnIds: portfolioDefault };
  settings = applyPortfolioPaneSetting(settings, "nameDisplay", "always");
  expect(settings.nameDisplay).toBe("always");
  expect((settings.columnIds as string[]).slice(0, 2)).toEqual(["ticker", "name"]);
  expect((settings.columnIds as string[]).filter((id) => id === "name")).toHaveLength(1);

  settings = applyPortfolioPaneSetting(settings, "nameDisplay", "auto");
  expect(settings.nameDisplay).toBe("auto");
  expect(settings.columnIds).toBeUndefined();

  settings = applyPortfolioPaneSetting(settings, "columnIds", [...portfolioDefault, "name"]);
  expect(settings.nameDisplay).toBe("always");
  settings = applyPortfolioPaneSetting(settings, "columnIds", portfolioDefault);
  expect(settings.nameDisplay).toBe("hidden");
  settings = applyPortfolioPaneSetting(settings, "nameDisplay", "hidden");
  expect(settings.nameDisplay).toBe("hidden");
  expect(settings.columnIds).not.toContain("name");

  const reordered = applyPortfolioPaneSetting({ columnIds: portfolioDefault }, "columnIds", [...portfolioDefault].reverse());
  expect(reordered.nameDisplay).toBe("auto");
  expect(reordered.columnIds).not.toContain("name");
});

test("automatic names appear only after a verified Chinese personal-table row; explicit and hidden modes stay predictable", () => {
  const base = resolveVisibleColumns(portfolioDefault, false, {});
  const auto = withPortfolioNameColumn(base, { mode: "auto", language: "zh-CN", viewMode: "table", personalTable: true, verified: true });
  expect(ids(auto).slice(0, 2)).toEqual(["ticker", "name"]);
  expect(auto.find((column) => column.id === "name")?.showOnlyWhenItFits).toBe(true);
  expect(auto.find((column) => column.id === "name")?.displayOnly).toBe(true);
  expect(ids(withPortfolioNameColumn(base, { mode: "auto", language: "zh-CN", viewMode: "table", personalTable: true, verified: false }))).toEqual(ids(base));
  expect(ids(withPortfolioNameColumn(base, { mode: "auto", language: "en", viewMode: "table", personalTable: true, verified: true }))).toEqual(ids(base));
  expect(ids(withPortfolioNameColumn(base, { mode: "auto", language: "zh-CN", viewMode: "table", personalTable: false, verified: true }))).toEqual(ids(base));
  const always = withPortfolioNameColumn(base, { mode: "always", language: "en", viewMode: "table", personalTable: true, verified: false });
  expect(ids(always).slice(0, 2)).toEqual(["ticker", "name"]);
  expect(always.find((column) => column.id === "name")?.showOnlyWhenItFits).toBeUndefined();
  expect(always.find((column) => column.id === "name")?.displayOnly).toBeUndefined();

  const explicit = resolveVisibleColumns(["ticker", "name", "price"], false, {});
  expect(ids(withPortfolioNameColumn(explicit, { mode: "always", language: "zh-CN", viewMode: "table", personalTable: true, verified: true })))
    .toEqual(["ticker", "name", "price"]);
  expect(ids(withPortfolioNameColumn(explicit, { mode: "hidden", language: "zh-CN", viewMode: "table", personalTable: true, verified: true })))
    .toEqual(["ticker", "price"]);
});

test("selected-row summary uses the verified name, listed symbol and quote currency, then clips safely", () => {
  const tencent = createTestTicker("80700", "Tencent Holdings Limited", {
    exchange: "HKEX",
    currency: "HKD",
    positions: [{ portfolio: "main", broker: "manual", shares: 100, avgCost: 79, currency: "CNY" }],
  });
  const quote = createTestQuote({ symbol: "80700", exchangeName: "HKEX", currency: "CNY", name: "Tencent Holdings Limited" });
  const verified = portfolioRowSummary({
    ticker: tencent,
    quote,
    collectionName: () => "腾讯控股-R",
    homeMarket: "HKEX",
    width: 80,
  });
  expect(verified).toBe("腾讯控股-R · 80700 · CNY");
  expect(verified).not.toContain("HKD");

  expect(portfolioRowSummary({
    ticker: tencent,
    quote: undefined,
    collectionName: undefined,
    homeMarket: "HKEX",
    width: 80,
  })).toBe("Tencent Holdings Limited · 80700 · HKD");

  const bae = createTestTicker("BA", "BAE Systems", { exchange: "LSE", currency: "GBP" });
  expect(portfolioRowSummary({
    ticker: bae,
    quote: undefined,
    homeMarket: "US",
    width: 80,
  })).toBe("BAE Systems · BA:LSE · GBP");

  const clipped = portfolioRowSummary({
    ticker: tencent,
    quote,
    collectionName: () => "非常长的中文证券名称用于测试安全裁切",
    homeMarket: "HKEX",
    width: 14,
  })!;
  expect(displayWidth(clipped)).toBeLessThanOrEqual(12);
  expect(clipped.endsWith("…")).toBe(true);
});

test("pane settings expose the effective mode and apply the same transitions as the table", async () => {
  const parsed = getPortfolioPaneSettings({ columnIds: custom });
  expect(parsed.nameDisplay).toBe("hidden");
  const def = buildPortfolioPaneSettingsDef(createDefaultConfig("/tmp/49b1-test"), parsed, "main");
  const field = def.fields.find((entry) => entry.key === "nameDisplay");
  expect(field).toMatchObject({ type: "select", defaultValue: "hidden" });
  expect(def.values?.nameDisplay).toBe("hidden");
  expect(def.applyValue).toBeTypeOf("function");
  const next = await def.applyValue!({ columnIds: portfolioDefault }, field!, "always", {
    config: createDefaultConfig("/tmp/49b1-test"),
    layout: createDefaultConfig("/tmp/49b1-test").layout,
    paneId: "p",
    paneType: "portfolio-list",
    pane: { instanceId: "p", paneId: "portfolio-list", binding: { kind: "none" } },
    settings: {},
    paneState: {},
    activeTicker: null,
    activeCollectionId: "main",
  });
  expect(next.nameDisplay).toBe("always");
  expect((next.columnIds as string[]).slice(0, 2)).toEqual(["ticker", "name"]);
});
