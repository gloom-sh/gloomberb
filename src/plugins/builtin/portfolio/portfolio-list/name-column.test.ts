import { expect, test } from "bun:test";
import { getLanguage, setLanguage } from "../../../../i18n";
import { withFoldedColumns } from "../../../../components/ui/data-table/column-order";
import { fitColumnsToWidth, getTableWidth } from "../../../../components/ui/table-layout";
import { createTestTicker } from "../../../../test-support/ticker";
import { collectionNames } from "../../../../tickers/collection-names";
import { fitPortfolioColumns, portfolioListingColumns, stacksListingNames } from "./table";
import { DEFAULT_COLUMNS, DEFAULT_PORTFOLIO_COLUMN_IDS, createDefaultConfig } from "../../../../types/config";
import { createTestQuote } from "../../../../test-support/data-provider";
import { displayWidth } from "../../../../utils/format";
import {
  applyPortfolioPaneSetting,
  clipListingName,
  inlineListingName,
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

test("automatic listing labels reject a sibling quote even when its issuer matches", async () => {
  const directory = await collectionNames("zh-CN", true, true);
  const ticker = createTestTicker("80700:HKEX", "Tencent", { exchange: "HKEX", currency: "CNY" });
  const other = createTestQuote({ symbol: "0700.HK", name: "Tencent", currency: "HKD", exchangeName: "HKEX" });
  expect(directory?.(ticker, other)).toBeUndefined();
  expect(directory?.(ticker)).toBe("腾讯控股-R");
  const fund = createTestTicker("159919:SZSE", "ETF", { exchange: "SZSE", currency: "CNY", assetCategory: "ETF" });
  expect(directory?.(fund)).toBe("沪深300ETF嘉实");
  expect(directory?.(fund, { ...other, symbol: "159919", currency: "CNY", exchangeName: "SSE" })).toBeUndefined();
});

test("a compact listing keeps its venue, risk markers and counter before clipping the name", () => {
  expect(inlineListingName("水晶光电", "002273:SZSE", 22)).toBe("水晶光电");
  expect(inlineListingName("长鑫科技", "688825:SSE", 21)).toBe("长鑫科技");
  expect(inlineListingName("腾讯控股-R", "80700:HKEX", 23)).toBe("腾讯控股-R");
  expect(inlineListingName("腾讯控股-R", "80700:HKEX", 20)).toBe("腾讯…-R");
  expect(inlineListingName("*ST测试公司-U", "688825:SSE", 19)).toBeNull();
  expect(inlineListingName("测试公司-W", "002475:SZSE", 12)).toBeNull();
  for (const name of ["*ST测试公司-U", "腾讯控股-R", "沪深300ETF华泰柏瑞"]) {
    for (let width = 1; width <= 42; width++) {
      const shown = inlineListingName(name, "688825:SSE", width);
      if (!shown) continue;
      expect(displayWidth(`● ${shown} 688825:SSE`)).toBeLessThanOrEqual(width);
      if (name.startsWith("*ST")) expect(shown).toMatch(/^\*ST.*-U$/);
      if (name.endsWith("-R")) expect(shown.endsWith("-R")).toBe(true);
    }
  }
});

test("only automatic names share the ticker column; mixed books retain their listing currency", () => {
  const base = resolveVisibleColumns(portfolioDefault, true, { otherCurrencies: true });
  for (const mode of ["auto", "always", "hidden"] as const) {
    const columns = withPortfolioNameColumn(base, { mode, language: "zh-CN", viewMode: "table", personalTable: true, verified: true });
    const narrow = fitPortfolioColumns(columns, 78, false, 22);
    expect(ids(narrow).includes("name")).toBe(mode === "always");
    if (mode === "auto") {
      expect(ids(narrow)).toContain("currency");
      expect(ids(narrow)).toContain("price");
      expect(narrow.find((column) => column.id === "ticker")?.width).toBe(22);
    } else {
      expect(narrow).toEqual(fitPortfolioColumns(columns, 78));
    }
    expect(ids(fitPortfolioColumns(columns, 320, false, 22))).toEqual(ids(columns));
  }
});

const chineseBook = (price = 10) => withPortfolioNameColumn(resolveVisibleColumns(portfolioDefault, true, { otherCurrencies: true }), {
  mode: "auto", language: "zh-CN", viewMode: "table", personalTable: true, verified: true,
}).map(column => {
  if (column.id === "ticker") return { ...column, width: 13 };
  if (column.id === "currency") return { ...column, label: "币种" };
  if (column.id === "price") return { ...column, displayLabel: "最新价", width: price };
  if (column.id === "mkt_value") return { ...column, label: "市值 (USD)" };
  if (column.id === "pnl") return { ...column, label: "盈亏 (USD)" };
  return column;
});
/** `● 贵州茅台 600519:SSE` for a name of 8 cells. */
const listingWidth = (name: number) => 2 + name + 1 + 10;
const fitBook = (width: number, names: number[], priceWidth = 8) => fitPortfolioColumns(chineseBook(), width, false,
  Math.min(32, listingWidth(Math.max(...names))), null,
  stacksListingNames(chineseBook(), width, names.map(listingWidth)) ? { nameWidth: Math.max(...names), priceWidth } : undefined);

test("a two-line holding keeps its listing, currency, price and book totals together", () => {
  const names = [8, 18];
  expect(fitBook(60, names)[0]).toMatchObject({ stacked: true, width: 18, foldedColumn: { id: "name" } });
  expect(ids(fitBook(60, names))).toEqual(["ticker", "price", "currency", "mkt_value", "pnl"]);
  expect(fitBook(80, names)[0]?.stacked).toBeUndefined();
  expect(fitBook(320, names)).toEqual(chineseBook());
  expect(fitBook(60, names).find(column => column.id === "pnl")?.label).toBe("盈亏 (USD)");
});

test("rows take two lines only where one line would show at most half of the names whole", () => {
  for (const names of [[8, 8, 8, 18], [8, 8, 18, 18], [8, 10, 12, 14, 16, 18, 21], [21, 21]]) {
    let changes = 0;
    for (let width = 40; width <= 320; width++) {
      const stacked = stacksListingNames(chineseBook(), width, names.map(listingWidth));
      if (width > 40 && stacked !== stacksListingNames(chineseBook(), width - 1, names.map(listingWidth))) changes++;
      const line = fitPortfolioColumns(chineseBook(), width, false, Math.min(32, listingWidth(Math.max(...names))))[0]!;
      const whole = line.foldedColumn ? names.filter((name) => listingWidth(name) <= line.width).length : 0;
      if (stacked) expect(whole * 2).toBeLessThanOrEqual(names.length);
      // A wider price is cut out of the name column, never out of the codes or the book's totals.
      if (stacked) for (const price of [8, 13]) expect(getTableWidth(fitBook(width, names, price)
        .map((column) => ({ ...column, label: column.displayLabel ?? column.label })))).toBeLessThanOrEqual(width);
    }
    // One line, two lines, one line: a pane dragged wider changes its rows once at each end.
    expect(changes).toBe(2);
  }
});

test("one long name does not decide how a whole list is drawn", () => {
  const stocks = Array<number>(20).fill(8);
  for (let width = 40; width <= 320; width++) {
    expect(stacksListingNames(chineseBook(), width, [...stocks, 28].map(listingWidth)))
      .toBe(stacksListingNames(chineseBook(), width, stocks.map(listingWidth)));
  }
  expect(fitBook(60, [...stocks, 28])[0]).toMatchObject({ stacked: true, width: 18 });
  expect(clipListingName("港股通信息技术ETF华安", 18)).toBe("港股通信息技术ETF…");
  expect(clipListingName("腾讯控股测试长名称公司-R", 18)).toBe("腾讯控股测试长…-R");
});

test("a book too narrow for names keeps its value and P&L on screen", () => {
  const columns = withPortfolioNameColumn(resolveVisibleColumns(portfolioDefault, true, { otherCurrencies: true }), {
    mode: "auto", language: "zh-CN", viewMode: "table", personalTable: true, verified: true,
  }).map((column) => ["mkt_value", "pnl"].includes(column.id) ? { ...column, width: 14 } : column);
  for (let width = 40; width <= 58; width++) {
    const shown = fitPortfolioColumns(columns, width, false, 32);
    expect(ids(shown)).toEqual(ids(fitPortfolioColumns(columns, width)));
    expect(ids(shown)).toEqual(expect.arrayContaining(["ticker", "mkt_value", "pnl"]));
  }
});

test("names beside a watchlist's codes leave its price, currency, day change and sorted column in view", () => {
  const base = resolveVisibleColumns(portfolioDefault, false, { otherCurrencies: true });
  const columns = withPortfolioNameColumn(base, { mode: "auto", language: "zh-CN", viewMode: "table", personalTable: true, verified: true });
  for (let width = 54; width <= 90; width++) {
    for (const sorted of [null, "market_cap"]) {
      if (sorted && width < 66) continue;
      const listed = fitPortfolioColumns(columns, width, false, 32, sorted);
      // The terminal scrolls a watchlist sideways: nothing leaves it, the sparkline included.
      expect(ids(listed)).toEqual(ids(base));
      expect(listed[0]!.width).toBeGreaterThanOrEqual(22);
      const kept = listed.filter((column) => ["ticker", "price", "currency", "change_pct", sorted].includes(column.id));
      expect(getTableWidth(kept)).toBeLessThanOrEqual(width - 1);
      // The Name column has no place of its own, and a copied row and "Sort by…" still have it.
      expect(ids(withFoldedColumns(listed))).toEqual(["ticker", "name", ...ids(base).slice(1)]);
    }
  }
});

test("a long ETF name gives up space before the book's price or currency", () => {
  const columns = withPortfolioNameColumn(resolveVisibleColumns(portfolioDefault, true, { otherCurrencies: true }), {
    mode: "auto", language: "zh-CN", viewMode: "table", personalTable: true, verified: true,
  }).map((column) => ["mkt_value", "pnl"].includes(column.id) ? { ...column, width: 15 } : column);
  for (const width of [78, 88, 108, 118]) {
    const shown = fitPortfolioColumns(columns, width, false, 32);
    for (const id of ["ticker", "price", "currency", "mkt_value", "pnl"]) expect(ids(shown)).toContain(id);
    expect(getTableWidth(shown)).toBeLessThanOrEqual(width);
  }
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
  expect(clipped).toBe("80700 · CNY");
});

test("selected-row summary keeps the listing key and currency before clipping a long name", () => {
  const longName = "中国工商银行股份有限公司超长中文证券名称";
  const ticker = createTestTicker("601398", "ICBC", { exchange: "SSE", currency: "CNY" });
  const quote = createTestQuote({ symbol: "601398", exchangeName: "SSE", currency: "CNY", name: "ICBC" });
  const identity = "601398 · CNY";
  const identityWidth = displayWidth(identity);
  for (let width = 1; width <= 80; width += 1) {
    const budget = Math.max(1, width - 2);
    const summary = portfolioRowSummary({
      ticker,
      quote,
      collectionName: () => longName,
      homeMarket: "SSE",
      width,
    })!;
    expect(displayWidth(summary)).toBeLessThanOrEqual(budget);
    if (budget >= identityWidth) {
      expect(summary.endsWith(identity)).toBe(true);
      expect(summary).toContain("601398");
      expect(summary).toContain("CNY");
    } else {
      expect(summary).not.toContain(longName[0]!);
    }
  }
  const exactWidth = identityWidth + 3 + displayWidth(longName) + 2;
  expect(portfolioRowSummary({ ticker, quote, collectionName: () => longName, homeMarket: "SSE", width: exactWidth }))
    .toBe(`${longName} · ${identity}`);
  const tightWidth = identityWidth + 3 + 8 + 2;
  const tight = portfolioRowSummary({ ticker, quote, collectionName: () => longName, homeMarket: "SSE", width: tightWidth })!;
  expect(tight.endsWith(` · ${identity}`)).toBe(true);
  expect(tight).toContain("…");
  expect(displayWidth(tight)).toBeLessThanOrEqual(tightWidth - 2);
  expect(portfolioRowSummary({ ticker, quote, collectionName: () => longName, homeMarket: "SSE", width: identityWidth + 2 }))
    .toBe(identity);

  const foreign = createTestTicker("BRK.B", "Berkshire Hathaway Inc. Class B", { exchange: "NYSE", currency: "USD" });
  const fallback = portfolioRowSummary({ ticker: foreign, quote: undefined, homeMarket: "US", width: 24 })!;
  expect(fallback.endsWith(" · BRK.B · USD")).toBe(true);
  expect(displayWidth(fallback)).toBeLessThanOrEqual(22);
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

test("watchlist summaries cannot borrow the other counter's name or currency", async () => {
  const collectionName = await collectionNames("zh-CN", false, true);
  const rmb = createTestTicker("80700:HKEX", "Tencent RMB", { exchange: "HKEX", currency: "CNY" });
  const hkd = createTestTicker("0700:HKEX", "Tencent HKD", { exchange: "HKEX", currency: "HKD" });
  for (const [ticker, sibling, name] of [[rmb, hkd, "腾讯控股-R"], [hkd, rmb, "腾讯控股"]] as const) {
    const quote = createTestQuote({
      symbol: sibling.metadata.ticker, name: sibling.metadata.name, currency: sibling.metadata.currency, exchangeName: "HKEX",
    });
    const identity = `${ticker.metadata.ticker} · ${ticker.metadata.currency}`;
    expect(portfolioRowSummary({ ticker, quote, collectionName, width: 43 })).toBe(`${name} · ${identity}`);
    expect(portfolioRowSummary({ ticker, quote, width: 43 })).toBe(`${ticker.metadata.name} · ${identity}`);
  }
});

test("the fallback keeps a mixed watchlist's exact option key even when the ticker cell abbreviates it", () => {
  const key = "NVDA  261218C00500000";
  const ticker = createTestTicker(key, "Call", { assetCategory: "OPT", currency: "USD" });
  expect(portfolioRowSummary({ ticker, homeMarket: "US", width: 43 })).toBe(`Call · ${key} · USD`);
});

test("the same watchlist order supplies fresh book labels without changing the column keys", () => {
  const previous = getLanguage();
  const order = ["ticker", "bid", "ask", "spread", "spread_pct", "bid_ask_size", "book_time"];
  const original = [...order];
  try {
    for (const language of ["zh-CN", "en", "zh-CN"] as const) {
      setLanguage(language);
      const columns = resolveVisibleColumns(order, false);
      expect(ids(columns)).toEqual(original);
      expect(columns.slice(1, 4).map((column) => column.label))
        .toEqual(language === "zh-CN" ? ["买价", "卖价", "价差"] : ["BID", "ASK", "SPREAD"]);
    }
    expect(order).toEqual(original);
  } finally {
    setLanguage(previous);
  }
});
