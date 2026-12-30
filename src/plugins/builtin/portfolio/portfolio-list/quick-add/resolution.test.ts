import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { getSharedRegistry, setSharedRegistryForTests, type PluginRegistry } from "../../../../registry";
import { createTestTicker } from "../../../../../test-support/ticker";
import { createTestDataProvider, createTestQuote } from "../../../../../test-support/data-provider";
import type { InstrumentSearchResult } from "../../../../../types/instrument";
import { AppPersistence } from "../../../../../data/app-persistence";
import { TickerRepository } from "../../../../../data/ticker-repository";
import { createDefaultConfig } from "../../../../../types/config";
import type { Quote } from "../../../../../types/financials";
import { AssetDataRouter } from "../../../../../sources/provider-router";
import { resolveCounterAdd } from "../../../../../cli/counter-add";
import { namedListings, verifiedAddWithChoice } from "../../../../../cli/named-listings";
import { useRegularMarketSession } from "../../../../../test-support/market-session";
import { joinPastedLines } from "../../../../../utils/pasted-lines";
import {
  checkQuickAddList,
  mayBeQuickAddList,
  isSpacedListingName,
  normalizeQuickAddQuery,
  QUICK_ADD_REFUSAL,
  resolveQuickAddValidation,
} from "./resolution";

const collection = { collectionId: "collection", tickers: new Map(), financials: new Map() };
const listings = [
  { symbol: "600519", exchange: "SSE", name: "Kweichow Moutai", searchAliases: ["贵州茅台"] },
  { symbol: "0700", exchange: "HKEX", name: "Tencent Holdings", searchAliases: ["腾讯控股"] },
  { symbol: "7974", exchange: "JPX", name: "Nintendo" },
  { symbol: "005930", exchange: "KRX", name: "Samsung Electronics", searchAliases: ["삼성전자"] },
  { symbol: "GAZP", exchange: "MOEX", name: "Газпром" },
  { symbol: "NESN", exchange: "SIX", name: "Nestle S.A." },
  { symbol: "AAPL", exchange: "NASDAQ", name: "Apple Inc." },
];

const search = mock(async (query: string): Promise<InstrumentSearchResult[]> => listings
  .filter(({ symbol, exchange, name, searchAliases }) => [symbol, `${symbol}:${exchange}`, name.split(" ")[0], ...searchAliases ?? []].includes(query))
  .map((listing) => ({ ...listing, providerId: "test", type: "stock" })));
const getQuote = mock(async (symbol: string, exchange?: string) => createTestQuote({ symbol, exchangeName: exchange }));
const marketData = createTestDataProvider({ search, getQuote });
let previousRegistry: PluginRegistry | undefined;

beforeEach(() => {
  previousRegistry = getSharedRegistry();
  setSharedRegistryForTests({ marketData } as PluginRegistry);
  search.mockClear();
  getQuote.mockClear();
});

afterEach(() => setSharedRegistryForTests(previousRegistry));

test.each([
  ["任天堂", "7974", "JPX"],
  ["삼성전자", "005930", "KRX"],
  ["Газпром", "GAZP", "MOEX"],
  ["Nestle\u0301", "NESN", "SIX"],
  ["＄ＡＡＰＬ", "AAPL", "NASDAQ"],
  ["６００５１９", "600519", "SSE"],
])("quick-add resolves %s as %s on %s", async (typed, symbol, exchange) => {
  expect(mayBeQuickAddList(typed)).toBe(false);
  const query = normalizeQuickAddQuery(typed);
  for (const collectionKind of ["watchlist", "portfolio"] as const) {
    expect(await resolveQuickAddValidation({ ...collection, collectionKind, query })).toMatchObject({
      status: "ready",
      symbol,
      resolved: { kind: "provider", result: { exchange } },
    });
  }
});

async function choices(query: string) {
  const result = await resolveQuickAddValidation({ ...collection, collectionKind: "watchlist", query: normalizeQuickAddQuery(query) });
  if (result.status !== "choose" || !result.listings) throw new Error("Expected a choice for " + query);
  return result.listings;
}

test("all exact readings are offered before choosing, restricted to the requested exchange", async () => {
  for (const input of ["贵州茅台", "贵州茅台:SSE", "GZMT", "guizhoumaotai", "gzmt.sh"]) {
    expect(await choices(input)).toMatchObject([{ key: "600519:SSE", name: "贵州茅台" }]);
  }
  expect(await choices("*ST美丽")).toMatchObject([{ key: "000010:SZSE", name: "*ST美丽" }]);
  expect((await choices("zhonghekeji")).map(row => row.key)).toEqual(["000777:SZSE", "000925:SZSE"]);
  expect((await choices("ZGYH")).map(row => row.key)).toEqual(["601881:SSE", "601988:SSE", "3988:HKEX", "6881:HKEX"]);
  expect(await resolveQuickAddValidation({ ...collection, collectionKind: "watchlist", query: "GZMT:SZSE" }))
    .toEqual({ status: "choose", query: "GZMT:SZSE" });
  const all = await choices("ylgf");
  expect(all.length).toBeGreaterThan(8);
  expect(await choices("ylgf:SZSE")).toEqual(all.filter(row => row.key.endsWith(":SZSE")));
  expect(await resolveQuickAddValidation({ tickers: new Map(), financials: new Map(), collectionKind: "pane", query: "GZMT" })).toMatchObject({ status: "missing" });
});

test("quick-add keeps all counters and fund choices, including exchange-qualified and spaced names", async () => {
  for (const name of ["腾讯控股", "騰訊控股", "TXKG", "tengxunkonggu", "TXKG:HKEX", "TXKG.HK"]) {
    expect((await choices(name)).map((row) => row.key)).toEqual(["0700:HKEX", "80700:HKEX"]);
  }
  expect((await choices("腾讯控股-R")).map((row) => row.key)).toEqual(["80700:HKEX"]);
  expect((await choices("小米集团-R")).map((row) => row.key)).toEqual(["81810:HKEX"]);
  expect((await choices("中国银行:HKEX")).map((row) => row.key)).toEqual(["3988:HKEX"]);
  expect((await choices("中国银行")).map((row) => row.key)).toEqual(["601988:SSE", "3988:HKEX"]);
  expect((await choices("香港小輪（集團）"))[0]?.key).toBe("0050:HKEX");
  const funds = await choices("３００ＥＴＦ");
  expect(funds.length).toBeGreaterThan(12);
  expect(funds).toContainEqual(expect.objectContaining({ key: "159919:SZSE", description: "嘉实基金管理有限公司" }));
  expect((await choices("300ETF:SZSE")).map((row) => row.key)).toEqual(funds.filter((row) => row.key.endsWith(":SZSE")).map((row) => row.key));
  expect((await choices("沪深300"))[0]).toMatchObject({ key: "000300:SSE", verify: { type: "INDEX" } });
  for (const query of ["Ｋ ＣＡＳＨ集團", "沪深 300 ETF", "３００ ＥＴＦ"]) expect(await isSpacedListingName(query)).toBe(true);
  for (const query of ["AAPL MSFT", "300\tETF", "TXKG, XMJT", "腾讯控股\n中国银行"]) expect(await isSpacedListingName(query)).toBe(false);
});

test.each(["watchlist", "portfolio"] as const)("a %s choice requires the same code, venue, currency and product on a fresh quote", async (collectionKind) => {
  for (const [query, symbol, exchange, currency, type] of [
    ["腾讯控股-R", "80700", "HKEX", "CNY", "EQUITY"],
    ["腾讯控股", "0700", "HKEX", "HKD", "EQUITY"],
    ["沪深300ETF嘉实", "159919", "SZSE", "CNY", "ETF"],
    ["创业板ETF易方达", "159915", "SZSE", "CNY", "ETF"],
    ["沪深300", "000300", "SSE", "CNY", "INDEX"],
  ] as const) {
    const selected = (await choices(query)).find((item) => item.key === symbol + ":" + exchange)!;
    expect(selected).toBeDefined();
    const row = { providerId: "fixture", symbol, name: "Live", type, currency: type === "INDEX" ? undefined : currency, exchange };
    const quote = createTestQuote({ symbol: selected.key, exchangeName: exchange, currency, instrumentType: type });
    const validate = async (change = {}, tickers = new Map<string, ReturnType<typeof createTestTicker>>()) => {
      search.mockResolvedValueOnce([row]);
      getQuote.mockResolvedValueOnce({ ...quote, ...change });
      return resolveQuickAddValidation({ ...collection, collectionKind, tickers, query: selected.key, selected });
    };
    expect(await validate()).toMatchObject({ status: "ready", symbol, resolved: { result: { symbol, exchange, currency } } });
    for (const change of [{ currency: "USD" }, { exchangeName: "NYSE" }, { symbol: symbol + ":NYSE" }, { stale: true },
      { instrumentType: type === "ETF" ? "EQUITY" : "ETF" }]) expect((await validate(change)).status).toBe("error");
    search.mockResolvedValueOnce([{ ...row, type: type === "ETF" ? "EQUITY" : "ETF" }]);
    getQuote.mockResolvedValueOnce(quote);
    expect((await resolveQuickAddValidation({ ...collection, collectionKind, query: selected.key, selected })).status).toBe("error");
    const saved = createTestTicker(symbol, "Custom", { exchange, currency, assetCategory: type });
    saved.metadata.watchlists.push(collection.collectionId);
    saved.metadata.portfolios.push(collection.collectionId);
    expect(await validate({}, new Map([[symbol, saved]]))).toMatchObject({ status: "duplicate", ticker: saved });
    expect(saved.metadata.name).toBe("Custom");
  }
});

test("offline discovery can offer a local name but cannot authorize a write", async () => {
  const offline = async (): Promise<never> => { throw Object.assign(new Error("fetch failed"), { code: "ENOTFOUND" }); };
  setSharedRegistryForTests({ marketData: createTestDataProvider({ search: offline, getQuote: offline }) } as PluginRegistry);
  for (const query of ["TXKG", "300ETF", "中国银行"]) {
    const [selected] = await choices(query);
    expect(selected?.verify).toBeDefined();
    const result = await resolveQuickAddValidation({ ...collection, collectionKind: "watchlist", query: selected!.key, selected });
    expect(result.status).toBe("error");
  }
});

test("literal foreign tickers stay selectable ahead of mainland names, including a dual listing", async () => {
  const rows = [
    { symbol: "PAYH", exchange: "BATS", name: "Income ETF", type: "ETF" },
    { symbol: "PAYH", exchange: "TSX", name: "Other listing", type: "stock" },
    { symbol: "BYD", exchange: "NYSE", name: "Boyd Gaming", type: "stock" },
    { symbol: "002594", exchange: "SZSE", name: "BYD", type: "stock", searchAliases: ["BYD"] },
    { symbol: "1211", exchange: "HKEX", name: "BYD", type: "stock", searchAliases: ["BYD"] },
  ].map(row => ({ ...row, providerId: "test" }));
  const provider = createTestDataProvider({
    search: async () => rows,
    getQuote: async () => createTestQuote({ symbol: "PAYH", exchangeName: "BATS", instrumentType: "ETF" }),
  });
  setSharedRegistryForTests({ marketData: provider } as PluginRegistry);
  const payh = await choices("PAYH");
  expect(payh.map(row => row.key)).toEqual(["PAYH:BATS", "000001:SZSE"]);
  expect(await resolveQuickAddValidation({
    ...collection, collectionKind: "watchlist", query: payh[0]!.key, selected: payh[0],
  })).toMatchObject({ status: "ready", symbol: "PAYH" });
  const byd = await choices("BYD");
  expect(byd[0]?.key).toBe("BYD:NYSE");
  expect(byd.map(row => row.key).sort()).toEqual(["002594:SZSE", "1211:HKEX", "BYD:NYSE"]);
  expect((await choices("BYD:SZSE")).map(row => row.key)).toEqual(["002594:SZSE"]);
});

test.each(["portfolio", "watchlist"] as const)("a %s selection needs live confirmation and keeps the saved owner", async (collectionKind) => {
  const selected = (await choices("GZMT"))[0]!;
  const quote = createTestQuote({ symbol: "600519", currency: "CNY", exchangeName: "SSE", instrumentType: "EQUITY" });
  const saved = createTestTicker("600519.SS", "My custom name", { exchange: "SSE", currency: "CNY", assetCategory: "STK" });
  const tickers = new Map([[saved.metadata.ticker, saved]]);
  const validate = () => resolveQuickAddValidation({
    ...collection, collectionKind, query: selected.key, selected, tickers, financials: new Map([[saved.metadata.ticker, { quote }]]),
  });
  getQuote.mockResolvedValueOnce(quote);
  expect(await validate()).toMatchObject({ status: "ready", resolved: { kind: "local", ticker: saved } });
  saved.metadata.portfolios.push(collection.collectionId);
  saved.metadata.watchlists.push(collection.collectionId);
  getQuote.mockResolvedValueOnce(quote);
  expect(await validate()).toMatchObject({ status: "duplicate", symbol: saved.metadata.ticker });
  for (const change of [{ stale: true }, { symbol: "600518" }, { exchangeName: "SZSE" }, { instrumentType: "ETF" }, { currency: "USD" }]) {
    getQuote.mockResolvedValueOnce({ ...quote, ...change });
    expect((await validate()).status).toBe("error");
  }
  getQuote.mockRejectedValueOnce(new Error("offline"));
  expect((await validate()).status).toBe("error");
  search.mockResolvedValueOnce([]);
  expect((await validate()).status).toBe("error");
  saved.metadata.broker_contracts = [{ brokerId: "test", symbol: "600519", secType: "OPT", exchange: "SSE" }];
  getQuote.mockResolvedValueOnce(quote);
  expect((await validate()).status).toBe("error");
  expect(saved.metadata.name).toBe("My custom name");
  tickers.clear();
  const other = createTestTicker("600519", "Different venue");
  tickers.set("600519", other);
  getQuote.mockResolvedValueOnce(quote);
  expect(await validate()).toMatchObject({ status: "ready", ticker: null, resolved: { kind: "provider" } });
  expect(other.metadata.name).toBe("Different venue");
});

test("a pane picks a listing without relying on watchlist membership or a stored exchange", async () => {
  const pick = (query: string) => resolveQuickAddValidation({ query, collectionKind: "pane", tickers: new Map(), financials: new Map() });
  expect(await pick("AAPL")).toMatchObject({ status: "ready", symbol: "AAPL" });
  expect(await pick("腾讯控股")).toMatchObject({ status: "ready", symbol: "0700:XHKG" });
});

test("an ambiguous Japanese name offers the matching listings without trying to quote the name", async () => {
  const result = await resolveQuickAddValidation({ ...collection, collectionKind: "watchlist", query: "トヨタ" });
  expect(result).toMatchObject({ status: "choose", listings: expect.arrayContaining([{ key: "7203:JPX", name: "トヨタ自動車" }]) });
  expect(getQuote).not.toHaveBeenCalled();
});

test.each(["watchlist", "portfolio"] as const)("a %s paste of a sheet's column is read whole and decided as `watchlist add` decides it", async (collectionKind) => {
  // Rows of a 300-line paste, as the add row's field joins them. The row read the first 50 of what the field kept,
  // added JWN and SPR bare from their last quotes, and the CLI left them for a choice.
  const value = joinPastedLines([
    "  GT US Equity  ", "OPTU US Equity", "JWN US Equity", "SPR US Equity", "N/A", "--", "#REF!", "1.234,50", "Subtotal",
  ].join("\n"), "list");
  const day = 24 * 60 * 60_000;
  const live = { GT: "Goodyear Tire & Rubber Company", OPTU: "Optimum Communications, Inc." } as Record<string, string>;
  const ended = { JWN: ["Nordstrom, Inc.", 24.66, "2025-05-20"], SPR: ["Spirit Aerosystems Holdings, Inc.", 39.5, "2025-12-05"] } as Record<string, [string, number, string]>;
  const row = (symbol: string, name: string) => ({ providerId: "test", symbol, name, exchange: symbol === "GT" || symbol === "OPTU" ? "NASDAQ" : "NYSE", currency: "USD", type: "Common Stock" });
  const dataProvider = createTestDataProvider({
    search: async (query) => {
      const symbol = query.toUpperCase();
      return live[symbol] ? [row(symbol, live[symbol]!)] : ended[symbol] ? [row(symbol, ended[symbol]![0])] : [];
    },
    getQuote: async (symbol) => {
      if (live[symbol]) return createTestQuote({ symbol, name: live[symbol], listingExchangeName: "NASDAQ", exchangeName: "NASDAQ", lastUpdated: Date.now() });
      const [name, price, until] = ended[symbol] ?? [];
      if (!name) throw new Error(`No quote provider available for ${symbol}`);
      return createTestQuote({ symbol, name, price, changePercent: null as unknown as number, stale: true, lastUpdated: Date.parse(until!) || Date.now() - 270 * day,
        listingExchangeName: "NYSE", exchangeName: "NYSE" });
    },
  });
  const persistence = new AppPersistence(":memory:");
  const tickerRepository = new TickerRepository(persistence.tickers);
  try {
    const checked = await checkQuickAddList({
      value, collectionId: "hy-300", collectionKind, config: createDefaultConfig(":memory:"), dataProvider, tickerRepository, getTickers: () => new Map(),
    });
    if ("entry" in checked) throw new Error("read as one entry");
    expect(checked.rows.map((entry) => [entry.input, entry.status])).toEqual([
      ["GT US Equity", "added"],
      ["OPTU US Equity", "added"],
      ["JWN US Equity", "needs_choice"],
      ["SPR US Equity", "needs_choice"],
      ["N/A", "not_a_symbol"],
      ["--", "not_a_symbol"],
      ["#REF!", "not_a_symbol"],
      ["Subtotal", "not_found"],
    ]);
    expect(checked.list.notes).toEqual([expect.stringContaining("1.234,50")]);
    // A check saves nothing.
    expect(await tickerRepository.loadAllTickers()).toEqual([]);
  } finally {
    persistence.close();
  }
});

test("junk is refused locally, but an unknown name is checked", async () => {
  const validate = (query: string) => resolveQuickAddValidation({ ...collection, collectionKind: "watchlist", query });
  expect(await validate("贵州💥")).toMatchObject({ status: "missing", message: QUICK_ADD_REFUSAL });
  expect(search).not.toHaveBeenCalled();
  expect(await validate("不存在的公司")).toMatchObject({ status: "missing", message: "No exact ticker match" });
  expect(search).toHaveBeenCalled();
});

describe("an add is checked against the quote read for that confirmation", () => {
  useRegularMarketSession();
  afterEach(() => { console.error = consoleError; });
  const consoleError = console.error;

  type Check = (router: AssetDataRouter, store: TickerRepository) => Promise<boolean>;
  const moutai = { symbol: "600519", currency: "CNY", listingExchangeName: "SSE", instrumentType: "Common Stock" };
  const sites: Array<[string, Partial<Quote>, Check]> = [
    ["a command or form add", moutai, async (router, store) => {
      const [choice] = (await namedListings("贵州茅台", new Map(), router))!.choices;
      return !!await verifiedAddWithChoice(choice!, store, router, "watchlist", "collection");
    }],
    ["the add row", moutai, async (router) => {
      setSharedRegistryForTests({ marketData: router } as unknown as PluginRegistry);
      const [selected] = await choices("贵州茅台");
      const result = await resolveQuickAddValidation({ ...collection, collectionKind: "watchlist", query: selected!.key, selected });
      if (result.status === "error") expect(result.message).toBe("Could not verify listing");
      return result.status === "ready";
    }],
    ["an HKEX RMB counter", { symbol: "80700", currency: "CNY", listingExchangeName: "HKEX", instrumentType: "EQUITY" },
      async (router, store) => !(await resolveCounterAdd("腾讯控股-R", store, router)).error],
  ];

  test.each(sites)("%s passes only on that answer", async (_site, listed, check) => {
    console.error = () => {};
    const persistence = new AppPersistence(":memory:");
    const store = new TickerRepository(persistence.tickers);
    const quote = createTestQuote({ ...listed, price: 111 });
    let answer: () => Quote = () => quote;
    const router = new AssetDataRouter(null, [createTestDataProvider({
      search: async () => listings.map((listing) => ({ ...listing, providerId: "test", type: "stock" }))
        .filter((listing) => listing.symbol === "600519"),
      getQuote: async () => answer(),
    })], persistence.resources);
    // The preview leaves a current quote saved.
    expect(await check(router, store)).toBe(true);

    for (const [name, change] of [
      ["HTTP 503", null],
      ["another exchange", { listingExchangeName: "SZSE" }],
      ["another symbol", { symbol: "600520" }],
      ["another currency", { currency: "USD" }],
    ] as const) {
      answer = () => {
        if (!change) throw new Error("HTTP 503");
        return { ...quote, price: 222, ...change };
      };
      expect([name, await check(router, store)]).toEqual([name, false]);
    }
    expect(await store.loadAllTickers()).toEqual([]);

    answer = () => ({ ...quote, price: 222 });
    expect(await check(router, store)).toBe(true);

    // A Saturday: the answer carries Friday's close.
    Date.now = () => Date.parse("2026-09-19T12:00:00Z");
    answer = () => ({ ...quote, marketState: "CLOSED", lastUpdated: Date.parse("2026-09-18T08:00:00Z") });
    expect(await check(router, store)).toBe(true);
    persistence.close();
  });
});
