import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { getSharedRegistry, setSharedRegistryForTests, type PluginRegistry } from "../../../../registry";
import { createTestTicker } from "../../../../../test-support/ticker";
import { createTestDataProvider, createTestQuote } from "../../../../../test-support/data-provider";
import type { InstrumentSearchResult } from "../../../../../types/instrument";
import { AppPersistence } from "../../../../../data/app-persistence";
import { TickerRepository } from "../../../../../data/ticker-repository";
import { joinPastedLines } from "../../../../../utils/pasted-lines";
import {
  checkQuickAddList,
  mayBeQuickAddList,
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
  expect((await choices("ZGYH")).map(row => row.key)).toEqual(["601881:SSE", "601988:SSE"]);
  expect(await resolveQuickAddValidation({ ...collection, collectionKind: "watchlist", query: "GZMT:SZSE" }))
    .toEqual({ status: "choose", query: "GZMT:SZSE" });
  const all = await choices("ylgf");
  expect(all.length).toBeGreaterThan(8);
  expect(await choices("ylgf:SZSE")).toEqual(all.filter(row => row.key.endsWith(":SZSE")));
  expect(await resolveQuickAddValidation({ tickers: new Map(), financials: new Map(), collectionKind: "pane", query: "GZMT" })).toMatchObject({ status: "missing" });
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
      value, collectionId: "hy-300", collectionKind, dataProvider, tickerRepository, getTickers: () => new Map(),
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
