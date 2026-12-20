import { expect, test } from "bun:test";
import { fitColumnsToWidth, getTableWidth } from "../../../../components/ui/table-layout";
import { createTestTicker } from "../../../../test-support/ticker";
import { collectionNames } from "../../../../tickers/collection-names";
import { portfolioListingColumns } from "./table";
import { DEFAULT_COLUMNS, DEFAULT_PORTFOLIO_COLUMN_IDS, createDefaultConfig } from "../../../../types/config";
import {
  applyPortfolioPaneSetting,
  resolvePortfolioNameDisplay,
  withPortfolioNameColumn,
} from "./name-column";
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

test("toggling Name preserves a saved watchlist column order instead of replacing it with portfolio defaults", async () => {
  let settings = applyPortfolioPaneSetting({ columnIds: watchlistDefault }, "nameDisplay", "always");
  expect(settings.columnIds).toEqual(["ticker", "name", ...watchlistDefault.slice(1)]);
  settings = applyPortfolioPaneSetting(settings, "nameDisplay", "auto");
  expect(settings.nameDisplay).toBe("auto");
  expect(settings.columnIds).toEqual(watchlistDefault);
  const hidden = applyPortfolioPaneSetting(
    { columnIds: ["ticker", "name", ...watchlistDefault.slice(1)], nameDisplay: "always" },
    "nameDisplay",
    "hidden",
  );
  expect(hidden.nameDisplay).toBe("hidden");
  expect(hidden.columnIds).toEqual(watchlistDefault);

  const config = createDefaultConfig("/tmp/49b1-test");
  const explicit = { columnIds: ["ticker", "name", ...watchlistDefault.slice(1)], nameDisplay: "always" };
  const def = buildPortfolioPaneSettingsDef(config, getPortfolioPaneSettings(explicit), "watchlist");
  const field = def.fields.find((entry) => entry.key === "nameDisplay")!;
  const context = {
    config,
    layout: config.layout,
    paneId: "p",
    paneType: "portfolio-list",
    pane: { instanceId: "p", paneId: "portfolio-list", binding: { kind: "none" as const } },
    settings: {},
    paneState: {},
    activeTicker: null,
    activeCollectionId: "watchlist",
  };
  const auto = await def.applyValue!(explicit, field, "auto", context);
  expect(auto.nameDisplay).toBe("auto");
  expect(auto.columnIds).toEqual(watchlistDefault);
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

test("reordering another column cannot reactivate a stale hidden Name", () => {
  const saved = { nameDisplay: "hidden", columnIds: ["ticker", "name", "price", "shares"] };
  const moved = applyPortfolioPaneSetting(saved, "columnIds", ["ticker", "name", "shares", "price"]);
  expect(moved.nameDisplay).toBe("hidden");
  expect(moved.columnIds).toEqual(["ticker", "shares", "price"]);
});

test("a narrow mixed watchlist keeps its front contract note, bid and ask when automatic Name disappears", async () => {
  const listing = createTestTicker("600519:SSE", "Moutai", { exchange: "SSE", currency: "CNY" });
  const future = createTestTicker("GC=F", "Gold", { exchange: "CMX", assetCategory: "FUTURE" });
  const option = createTestTicker("NVDA  261218C00500000", "Call", { assetCategory: "OPT" });
  const terms = new Map([["GC=F", { front: { contract: "GCZ26", contractSymbol: "GCZ26" }, size: null, settlement: null }]]);
  const names = await collectionNames("zh-CN", true, false);
  expect(names?.(listing)).toBe("贵州茅台");
  const base = resolveVisibleColumns(["ticker", "bid", "ask"], false, {});
  const size = (mode: "hidden" | "auto" | "always") => portfolioListingColumns(withPortfolioNameColumn(base, {
    mode, language: "zh-CN", personalTable: true, viewMode: "table", verified: !!names?.(listing),
  }), [listing, future, option], "US", terms);
  const hidden = size("hidden");
  const auto = size("auto");
  expect(hidden.listingColumns[0]).toMatchObject({ width: 20, flexGrow: 1 });
  const width = getTableWidth(hidden.listingColumns) - 2;
  const fit = (layout: typeof hidden) => fitColumnsToWidth(layout.listingColumns, width, { identifier: ["ticker"], sorted: null });
  expect(ids(fit(hidden))).toEqual(["ticker", "bid", "ask"]);
  expect(fit(auto)).toEqual(fit(hidden));
  expect(auto.noteColumnId).toBe("ticker");
  expect(size("always").noteColumnId).toBe("name");
});
