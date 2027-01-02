import { personalCollectionNames } from "../../../../tickers/personal-collection-names";
import { expect, test } from "bun:test";
import { getLanguage, setLanguage } from "../../../../i18n";
import { withFoldedColumns } from "../../../../components/ui/data-table/column-order";
import { fitColumnsToWidth, getTableWidth } from "../../../../components/ui/table-layout";
import { createTestTicker } from "../../../../test-support/ticker";
import { collectionNames, numberCodedListing, numberCodedName } from "../../../../tickers/collection-names";
import { fitPortfolioColumns, portfolioListingColumns, quoteFreeColumn, stacksListingNames } from "./table";
import { DEFAULT_COLUMNS, DEFAULT_PORTFOLIO_COLUMN_IDS, createDefaultConfig } from "../../../../types/config";
import { createTestQuote } from "../../../../test-support/data-provider";
import { displayWidth } from "../../../../utils/format";
import { setReaderClockZone } from "../../../../utils/utc-time";
import {
  applyPortfolioPaneSetting,
  clipListingName,
  inlineListingName,
  resolvePortfolioNameDisplay,
  shortestListingWidth,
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

test("automatic names appear only in a personal table with a name for a number-coded row; explicit and hidden modes stay predictable", () => {
  const base = resolveVisibleColumns(portfolioDefault, false, {});
  const auto = withPortfolioNameColumn(base, { mode: "auto", viewMode: "table", personalTable: true, automatic: "column" });
  expect(ids(auto).slice(0, 2)).toEqual(["ticker", "name"]);
  expect(auto.find((column) => column.id === "name")?.showOnlyWhenItFits).toBe(true);
  expect(auto.find((column) => column.id === "name")?.displayOnly).toBe(true);
  expect(ids(withPortfolioNameColumn(base, { mode: "auto", viewMode: "table", personalTable: true, automatic: null }))).toEqual(ids(base));
  expect(ids(withPortfolioNameColumn(base, { mode: "auto", viewMode: "table", personalTable: false, automatic: "column" }))).toEqual(ids(base));
  const always = withPortfolioNameColumn(base, { mode: "always", viewMode: "table", personalTable: true, automatic: null });
  expect(ids(always).slice(0, 2)).toEqual(["ticker", "name"]);
  expect(always.find((column) => column.id === "name")?.showOnlyWhenItFits).toBeUndefined();
  expect(always.find((column) => column.id === "name")?.displayOnly).toBeUndefined();

  const explicit = resolveVisibleColumns(["ticker", "name", "price"], false, {});
  expect(ids(withPortfolioNameColumn(explicit, { mode: "always", viewMode: "table", personalTable: true, automatic: "column" })))
    .toEqual(["ticker", "name", "price"]);
  expect(ids(withPortfolioNameColumn(explicit, { mode: "hidden", viewMode: "table", personalTable: true, automatic: "column" })))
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

test("a row is number-coded by its venue, never by how its symbol starts", () => {
  for (const [symbol, exchange, key] of [
    ["0700", "HKEX", "0700:HKEX"], ["00700:HKEX", "HKEX", "0700:HKEX"], ["0700.HK", "SMART", "0700:HKEX"], ["80700", "XHKG", "80700:HKEX"],
    ["600519", "SSE", "600519:SSE"], ["300750:SZSE", "SZSE", "300750:SZSE"], ["920002", "BJSE", "920002:BJSE"],
    ["7203", "JPX", "7203:JPX"], ["285A:JPX", "JPX", "285A:JPX"], ["7203.T", "JPX", "7203:JPX"], ["25935", "TSEJ", "25935:JPX"],
    ["005930", "KRX", "005930:KRX"], ["02826K", "KRX", "02826K:KRX"], ["247540", "KOSDAQ", "247540:KRX"], ["247540:KRX", "KOSDAQ", "247540:KRX"],
    ["2330", "TWSE", "2330:TWSE"], ["00679B", "TPEX", "00679B:TWSE"], ["6488:TPEX", "TPEX", "6488:TWSE"], ["2881A", "TWSE", "2881A:TWSE"],
    ["1155", "BURSAMY", "1155:BURSAMY"], ["5235SS", "BURSAMY", "5235SS:BURSAMY"], ["2222", "TADAWUL", "2222:TADAWUL"], ["500325", "BSE", "500325:BSE"],
  ] as const) expect([symbol, exchange, numberCodedListing(symbol, exchange)]).toEqual([symbol, exchange, key]);
  for (const [symbol, exchange] of [
    ["3IN", "LSE"], ["1COV", "XETRA"], ["1COV.DE", ""], ["AAPL", "NASDAQ"], ["RELIANCE", "BSE"], ["7203", "NASDAQ"], ["7203", ""],
    // The row's symbol, its key and its saved venue have to agree.
    ["0700:HKEX", "TWSE"], ["0700.HK", "JPX"], ["9984.T", "HKEX"], ["005930", "HKEX"], ["D05", "SGX"], ["5E2", "SGX"],
  ] as const) expect([symbol, exchange, numberCodedListing(symbol, exchange)]).toEqual([symbol, exchange, null]);
});

test("personal tables and QQ keep custom labels and reject conflicting counter evidence", async () => {
  const name = (await personalCollectionNames("zh-CN", true, true))!;
  const stock = createTestTicker("80700:HKEX", "Tencent Holdings-R", { exchange: "HKEX", currency: "CNY", assetCategory: "EQUITY" });
  const quote = createTestQuote({ symbol: "80700", exchangeName: "HKEX", currency: "CNY", instrumentType: "EQUITY",
    name: "Tencent Holdings-R", providerId: "fixture" });
  expect(name(stock, quote)).toBe("腾讯控股-R");
  for (const change of [{ symbol: "0700" }, { currency: "HKD" }, { exchangeName: "SSE" }, { instrumentType: "ETF" }]) {
    expect(name(stock, { ...quote, ...change })).toBe("Tencent Holdings-R");
  }
  for (const label of ["Research RMB", "我的研究股"]) {
    const custom = { ...stock, metadata: { ...stock.metadata, name: label } };
    expect(name(custom, quote)).toBe(label);
    expect(name(custom)).toBe(label);
    expect(custom.metadata.name).toBe(label);
  }
  expect(await personalCollectionNames("en", true, true)).toBeUndefined();
});

test("a number-coded row takes its own listing's name, in Chinese the directory's first", async () => {
  const directory = await collectionNames("zh-CN", true, true);
  const toyota = createTestTicker("7203:JPX", "Toyota Motor Corporation", { exchange: "JPX", currency: "JPY" });
  const tencent = createTestTicker("0700:HKEX", "Tencent Holdings Limited", { exchange: "HKEX", currency: "HKD" });
  const quote = createTestQuote({ symbol: "7203", name: "Toyota Motor Corp.", currency: "JPY", exchangeName: "JPX" });
  for (const language of ["en", "ja", "ko", "es"]) {
    expect(numberCodedName(toyota, quote, language)).toBe("Toyota Motor");
    expect(numberCodedName(tencent, undefined, language)).toBe("Tencent Holdings");
  }
  expect(numberCodedName(tencent, undefined, "zh-CN", directory)).toBe("腾讯控股");
  expect(numberCodedName(toyota, quote, "zh-CN", directory)).toBe("Toyota Motor");
  expect(numberCodedName(createTestTicker("012330:KRX", "Hyundai Mobis Co.,Ltd", { exchange: "KRX", currency: "KRW" }), undefined, "ko")).toBe("Hyundai Mobis");
  // While the directory loads its rows show the code, not a name about to be replaced.
  expect(numberCodedName(tencent, undefined, "zh-CN")).toBeUndefined();

  // A quote or a saved record of another listing leaves the code alone.
  for (const other of [{ symbol: "7203", exchangeName: "TWSE" }, { symbol: "7267" }, { currency: "USD" }]) {
    expect(numberCodedName(toyota, { ...quote, ...other }, "en")).toBeUndefined();
  }
  const sibling = createTestQuote({ symbol: "80700", name: "Tencent Holdings Limited", currency: "CNY", exchangeName: "HKEX" });
  for (const language of ["en", "zh-CN"]) expect(numberCodedName(tencent, sibling, language, directory)).toBeUndefined();
  const moved = createTestTicker("0700:HKEX", "Tencent Holdings Limited", { exchange: "HKEX", currency: "HKD", isin: "other" });
  expect(numberCodedName(moved, undefined, "en")).toBeUndefined();

  // No name at all, or only the code as another source spells it; and a letter ticker never gets one here.
  expect(numberCodedName(createTestTicker("0700:HKEX", "0700.HK", { exchange: "HKEX" }), undefined, "en")).toBeUndefined();
  expect(numberCodedName(createTestTicker("AAPL", "Apple Inc.", { exchange: "NASDAQ" }), undefined, "en")).toBeUndefined();
});

test("a cut name still says which company it is", () => {
  expect(clipListingName("Taiwan Semiconductor Manufacturing", 18)).toBe("Taiwan Semiconduc…");
  expect(clipListingName("Samsung Electronics", 12)).toBe("Samsung Ele…");
  expect(clipListingName("Tencent", 7)).toBe("Tencent");
  expect(clipListingName("Bank of China", 13)).toBe("Bank of China");
  // An opening many companies share names none of them, nor do a few letters.
  for (const [name, room] of [["China Construction Bank", 8], ["Bank of Communications", 10], ["Hong Kong and China Gas", 18], ["Samsung Electronics", 4]] as const) {
    expect(clipListingName(name, room)).toBeNull();
  }
  expect(clipListingName("ソフトバンクグループ", 12)).toBe("ソフトバン…");
  // The narrowest cell that says so: its least width where that does, more past an opening others share.
  expect(shortestListingWidth("Tencent Holdings", "0700:HKEX", 22)).toBe(22);
  expect(shortestListingWidth("China Mobile", "0941:HKEX", 22)).toBe(23);
  expect(shortestListingWidth("AIA", "1299:HKEX", 22)).toBe(15);
  expect(shortestListingWidth("Tencent Holdings", "0700:HKEX", 0)).toBe(17);
  for (const name of ["Taiwan Semiconductor Manufacturing", "Tencent Holdings-R", "Coca-Cola Bottlers Japan"]) {
    for (let room = 0; room <= 40; room++) {
      const shown = clipListingName(name, room);
      if (!shown) continue;
      expect(displayWidth(shown)).toBeLessThanOrEqual(room);
      expect(shown).not.toMatch(/[\s,.&-]…/);
      if (name.endsWith("-R")) expect(shown.endsWith("-R")).toBe(true);
    }
  }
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

test("a narrow book gives up its weight, but never beside target weights", () => {
  const [ticker, ...rest] = resolveVisibleColumns(portfolioDefault, true, {});
  const percent = (id: string) => ({ id, label: id, width: 8, align: "right" as const });
  const book = [ticker!, percent("weight"), ...rest];
  const targeted = [ticker!, percent("weight"), percent("target_weight"), ...rest];
  expect(ids(fitPortfolioColumns(book, 40))).not.toContain("weight");
  expect(ids(fitPortfolioColumns(targeted, 48))).toEqual(expect.arrayContaining(["weight", "target_weight"]));
});

test("only automatic names share the ticker column; mixed books retain their listing currency", () => {
  const base = resolveVisibleColumns(portfolioDefault, true, { otherCurrencies: true });
  for (const mode of ["auto", "always", "hidden"] as const) {
    const columns = withPortfolioNameColumn(base, { mode, viewMode: "table", personalTable: true, automatic: "column" });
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

const chineseBook = (price = 10, listing = 13) => withPortfolioNameColumn(resolveVisibleColumns(portfolioDefault, true, { otherCurrencies: true }), {
  mode: "auto", viewMode: "table", personalTable: true, automatic: "column",
}).map(column => {
  if (column.id === "ticker") return { ...column, width: listing };
  if (column.id === "currency") return { ...column, label: "币种" };
  if (column.id === "price") return { ...column, displayLabel: "最新价", width: price };
  if (column.id === "mkt_value") return { ...column, label: "市值 (USD)" };
  if (column.id === "pnl") return { ...column, label: "盈亏 (USD)" };
  return column;
});
/** `● 贵州茅台 600519:SSE` for a name of 8 cells. */
const listingWidth = (name: number) => 2 + name + 1 + 10;
const fitBook = (width: number, names: number[], priceWidth = 8, listing = 13) => fitPortfolioColumns(chineseBook(10, listing), width, false,
  Math.min(32, listingWidth(Math.max(...names))), null,
  stacksListingNames(chineseBook(10, listing), width, names.map(listingWidth), names.length) ? { stacked: { nameWidth: Math.max(...names), priceWidth } } : undefined);

test("a two-line holding keeps its listing, currency, price and book totals together", () => {
  const names = [8, 18];
  expect(fitBook(60, names)[0]).toMatchObject({ stacked: true, width: 18, foldedColumn: { id: "name" } });
  expect(ids(fitBook(60, names))).toEqual(["ticker", "price", "currency", "mkt_value", "pnl"]);
  expect(fitBook(80, names)[0]?.stacked).toBeUndefined();
  expect(fitBook(320, names)).toEqual(chineseBook());
  expect(fitBook(60, names).find(column => column.id === "pnl")?.label).toBe("盈亏 (USD)");
  // A scrollbar that takes room narrows the table by a cell, or two in a small text size: the names give way first.
  // Beside an option's terms the codes leave them less to give.
  for (const listing of [13, 19]) {
    let stacked = 0;
    for (let width = 40; width <= 100; width++) {
      const shown = fitBook(width, names, 10, listing).map((column) => ({ ...column, label: column.displayLabel ?? column.label }));
      if (!shown[0]!.stacked) continue;
      stacked++;
      for (const view of [width - 2, width - 1, width, width + 1]) {
        const drawn = fitColumnsToWidth(shown, view, { identifier: ["ticker"] });
        expect(ids(drawn)).toEqual(ids(shown));
        expect(getTableWidth(drawn)).toBeLessThanOrEqual(view + 1);
        expect(drawn[0]!.width).toBeGreaterThanOrEqual(listing);
      }
    }
    expect(stacked).toBeGreaterThan(0);
  }
});

test("rows take two lines only where one line would show at most half of the names whole", () => {
  for (const names of [[8, 8, 8, 18], [8, 8, 18, 18], [8, 10, 12, 14, 16, 18, 21], [21, 21]]) {
    let changes = 0;
    for (let width = 40; width <= 320; width++) {
      const stacked = stacksListingNames(chineseBook(), width, names.map(listingWidth), names.length);
      if (width > 40 && stacked !== stacksListingNames(chineseBook(), width - 1, names.map(listingWidth), names.length)) changes++;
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

test("rows take two lines only where at least three quarters of the holdings have a name to draw", () => {
  const widths = Array.from({ length: 281 }, (_, index) => index + 40);
  const stacked = (named: number, holdings: number) => widths.filter((width) =>
    stacksListingNames(chineseBook(), width, Array<number>(named).fill(listingWidth(18)), holdings));
  const all = stacked(81, 81);
  expect(all.length).toBeGreaterThan(0);
  for (const [named, holdings] of [[61, 81], [60, 80], [7, 9], [3, 4]] as const) expect(stacked(named, holdings)).toEqual(all);
  for (const [named, holdings] of [[60, 81], [59, 80], [6, 9], [2, 3], [41, 81], [1, 81], [0, 81]] as const) expect(stacked(named, holdings)).toEqual([]);
});

test("a column that grows with its quotes cannot push price or currency out of a two-line book", () => {
  const book = (extra: string, width: number) => {
    const added = resolveVisibleColumns(["ticker", extra], true, {}).find((column) => column.id === extra)!;
    return [...chineseBook(), { ...added, width }];
  };
  for (const [extra, plain, widest] of [["book_time", 9, 29], ["range_52w", 7, 11]] as const) {
    let checked = 0;
    for (let width = 40; width <= 160; width++) {
      if (!stacksListingNames(book(extra, plain).map(quoteFreeColumn), width, [listingWidth(18), listingWidth(18)], 2)) continue;
      checked++;
      for (const grown of [plain, widest]) for (const priceWidth of [8, 13]) {
        const shown = fitPortfolioColumns(book(extra, grown), width, false, 32, null, { stacked: { nameWidth: 18, priceWidth } });
        expect(shown[0]).toMatchObject({ stacked: true });
        expect(shown[0]!.width).toBeGreaterThanOrEqual(13);
        expect(ids(shown)).toEqual(expect.arrayContaining(["ticker", "price", "currency", "mkt_value", "pnl", extra]));
        expect(getTableWidth(shown.map((column) => ({ ...column, label: column.displayLabel ?? column.label })))).toBeLessThanOrEqual(width);
      }
    }
    expect(checked).toBeGreaterThan(0);
  }
});

/** `● Tencent Holdings 0700:HKEX` in a list of tickers, whole, as its name needs and at the least. */
const FEW = { whole: 28, needed: 22, least: 17 };

/** The columns a list of tickers draws with the names of its few number-coded rows, against the ones it draws without. */
function fewNames(columnIds: string[], book: boolean, time: string, sorted: string | null = null, listing = 8) {
  const base = resolveVisibleColumns(columnIds, book, { otherCurrencies: true })
    .map((column) => column.id === "ticker" ? { ...column, width: listing } : column);
  const columns = withPortfolioNameColumn(base, { mode: "auto", viewMode: "table", personalTable: true, automatic: "few" });
  const drawn = (list: typeof columns, width: number) => fitColumnsToWidth(list, width, {
    dropOrder: list.filter((column) => column.leavesFirst).map((column) => column.id), identifier: [columnIds[0]!], sorted,
  });
  let named = 0;
  let timed = 0;
  for (let width = 30; width <= 320; width++) {
    const plain = fitPortfolioColumns(base, width, false, 0, sorted);
    const list = fitPortfolioColumns(columns, width, false, FEW.whole, sorted, { few: FEW });
    // A table's own width can round to one cell more than the pane's.
    const seen = drawn(plain, width + 1);
    const room = (shown: typeof columns) => listing + Math.max(0, width - 1 - getTableWidth(shown));
    const stays = time === sorted || time === columnIds[0];
    const untimed = room(seen.filter((column) => column.id !== time || stays));
    // The time of the prices goes only for a name that needs its room.
    const goes = ids(seen).includes(time) && room(seen) < FEW.needed && untimed >= FEW.needed;
    const cells = Math.max(listing, Math.min(FEW.whole, goes ? untimed : room(seen)));
    if (cells < FEW.least) expect(list).toEqual(plain);
    else {
      expect(list.find((column) => column.id === "ticker")).toMatchObject({ width: cells, foldedColumn: { id: "name" } });
      named++;
      if (goes) timed++;
    }
    // A scrollbar that takes room leaves the table a cell narrower, or two in a small text size.
    for (const view of [width - 2, width - 1, width, width + 1]) {
      const without = drawn(plain, view), shown = drawn(list, view);
      // Never a figure, and no scrolling sideways.
      expect(ids(without).filter((id) => !ids(shown).includes(id))).toEqual(goes && ids(without).includes(time) ? [time] : []);
      if (getTableWidth(without) <= view + 1) expect(getTableWidth(shown)).toBeLessThanOrEqual(view + 1);
    }
  }
  return { named, timed };
}

test("the names of a few rows cost a book of tickers no figure", () => {
  // AS OF names the reader's zone, so its width does too: AS OF ET is a cell narrower than AS OF UTC.
  try {
    for (const zone of ["UTC", "America/New_York", "Asia/Hong_Kong"]) {
      setReaderClockZone(zone);
      const { named, timed } = fewNames(portfolioDefault, true, "as_of");
      expect(named).toBeGreaterThan(230);
      expect(timed).toBeGreaterThan(0);
      expect(timed).toBeLessThan(named / 2);
      expect(fewNames(portfolioDefault, true, "as_of", "as_of").timed).toBe(0);
    }
  } finally {
    setReaderClockZone(null);
  }
});

test("the names of a few rows cost a watchlist of tickers no figure", () => {
  const { named, timed } = fewNames(watchlistDefault, false, "latency");
  expect(named).toBeGreaterThan(230);
  expect(timed).toBeGreaterThan(0);
  expect(fewNames(watchlistDefault, false, "latency", "latency").timed).toBe(0);
  expect(fewNames(portfolioDefault, false, "as_of").named).toBeGreaterThan(230);
  // A table never leaves out its first column.
  expect(fewNames(["latency", ...watchlistDefault.filter((id) => id !== "latency")], false, "latency").timed).toBe(0);
  // Beside an option's terms the ticker column is wide already: a name costs nothing there.
  expect(fewNames(watchlistDefault, false, "latency", null, FEW.needed)).toEqual({ named: 291, timed: 0 });
  // The terminal draws every column of a watchlist and scrolls: a name waits until all of them fit beside it.
  const columns = withPortfolioNameColumn(resolveVisibleColumns(watchlistDefault, false, { otherCurrencies: true }), {
    mode: "auto", viewMode: "table", personalTable: true, automatic: "few",
  });
  const all = ids(columns).filter((id) => id !== "name");
  for (let width = 30; width <= 160; width++) {
    const shown = fitPortfolioColumns(columns, width, false, FEW.whole, null, { few: FEW, scrolls: true });
    if (shown[0]!.foldedColumn) expect(getTableWidth(shown)).toBeLessThan(width);
    else expect(ids(shown)).toEqual(all);
    expect(all.filter((id) => !ids(shown).includes(id) && id !== "latency")).toEqual([]);
  }
});

test("one long name does not decide how a whole list is drawn", () => {
  const stocks = Array<number>(20).fill(8);
  for (let width = 40; width <= 320; width++) {
    expect(stacksListingNames(chineseBook(), width, [...stocks, 28].map(listingWidth), 21))
      .toBe(stacksListingNames(chineseBook(), width, stocks.map(listingWidth), 20));
  }
  expect(fitBook(60, [...stocks, 28])[0]).toMatchObject({ stacked: true, width: 18 });
  expect(clipListingName("港股通信息技术ETF华安", 18)).toBe("港股通信息技术ETF…");
  expect(clipListingName("腾讯控股测试长名称公司-R", 18)).toBe("腾讯控股测试长…-R");
});

test("a book too narrow for names keeps its value and P&L on screen", () => {
  const columns = withPortfolioNameColumn(resolveVisibleColumns(portfolioDefault, true, { otherCurrencies: true }), {
    mode: "auto", viewMode: "table", personalTable: true, automatic: "column",
  }).map((column) => ["mkt_value", "pnl"].includes(column.id) ? { ...column, width: 14 } : column);
  for (let width = 40; width <= 58; width++) {
    const shown = fitPortfolioColumns(columns, width, false, 32);
    expect(ids(shown)).toEqual(ids(fitPortfolioColumns(columns, width)));
    expect(ids(shown)).toEqual(expect.arrayContaining(["ticker", "mkt_value", "pnl"]));
  }
});

test("names beside a watchlist's codes leave its price, currency, day change and sorted column in view", () => {
  const base = resolveVisibleColumns(portfolioDefault, false, { otherCurrencies: true });
  const columns = withPortfolioNameColumn(base, { mode: "auto", viewMode: "table", personalTable: true, automatic: "column" });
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
    mode: "auto", viewMode: "table", personalTable: true, automatic: "column",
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
    mode, personalTable: true, viewMode: "table", automatic: names?.(listing) ? "column" : null,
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
