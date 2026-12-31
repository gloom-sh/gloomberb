import { expect, test } from "bun:test";
import { JsonTickerRepository } from "../data/json-ticker-repository";
import { publicListingTarget } from "../sources/listing-target";
import { createTestDataProvider, createTestQuote } from "../test-support/data-provider";
import { AmbiguousTickerError } from "./search";
import { resolveInlineTickerTarget } from "./inline-target";
import { resolveTickerOpenTarget } from "./open-target";
import { resolvedTickerOpenKey } from "./saved-listing";
import { upsertTickerFromSearchResult } from "./search/upsert";
import { createTestTicker } from "../test-support/ticker";
import { instrumentFromTicker } from "../market-data/request-types";
import type { TickerMetadata } from "../types/ticker";
import { parsePublicTickerKey, publicTickerKey } from "../utils/exchanges";

test("a named chart rejects another type or currency before persisting its target", async () => {
  for (const [type, currency] of [["EQUITY", "CNY"], ["INDEX", "USD"], ["", "CNY"], ["INDEX", ""]] as const) {
    const tickerRepository = new JsonTickerRepository();
    const target = await resolveTickerOpenTarget({
      query: "000001:SSE", tickerRepository, tickers: new Map(),
      expectedListing: { key: "000001:SSE", currency: "CNY", type: "INDEX", isCurrent: () => true },
      dataProvider: createTestDataProvider({
        search: async () => [{ providerId: "test", symbol: "000001", exchange: "SSE", name: "Index", type, currency }],
        getQuote: async () => createTestQuote({ symbol: "000001", exchangeName: "SSE", instrumentType: type, currency }),
      }),
    });
    expect(target).toBeNull();
    expect(await tickerRepository.loadAllTickers()).toHaveLength(0);
  }

  // Live index search omits currency while the index quote confirms currency, venue and type.
  const indexRepo = new JsonTickerRepository();
  const indexTarget = await resolveTickerOpenTarget({
    query: "000001:SSE", tickerRepository: indexRepo, tickers: new Map(),
    expectedListing: { key: "000001:SSE", currency: "CNY", type: "INDEX", isCurrent: () => true },
    dataProvider: createTestDataProvider({
      search: async () => [{ providerId: "test", symbol: "000001", exchange: "SSE", name: "SSE Composite Index", type: "INDEX" }],
      getQuote: async () => createTestQuote({ symbol: "000001:SSE", exchangeName: "SSE", instrumentType: "INDEX", currency: "CNY" }),
    }),
  });
  expect(indexTarget?.ticker.metadata).toMatchObject({ ticker: "000001:SSE", exchange: "SSE", currency: "CNY", assetCategory: "INDEX" });

  // Quote-only fallback also persists the verified type so it survives reload.
  const quoteRepo = new JsonTickerRepository();
  const quoteTarget = await resolveTickerOpenTarget({
    query: "000001:SSE", tickerRepository: quoteRepo, tickers: new Map(),
    expectedListing: { key: "000001:SSE", currency: "CNY", type: "INDEX", isCurrent: () => true },
    dataProvider: createTestDataProvider({
      search: async () => [],
      getQuote: async () => createTestQuote({ symbol: "000001:SSE", exchangeName: "SSE", instrumentType: "INDEX", currency: "CNY" }),
    }),
  });
  expect(quoteTarget?.ticker.metadata).toMatchObject({ ticker: "000001:SSE", exchange: "SSE", currency: "CNY", assetCategory: "INDEX" });
});

test("index cashtags quote and open the same index beside a saved ticker with those letters", async () => {
  const tickerRepository = new JsonTickerRepository();
  const saved = await tickerRepository.createTicker(createTestTicker("NDX", "Nordex", {
    exchange: "FWB2", watchlists: ["Equities"],
  }).metadata);
  const stock = { providerId: "cloud", symbol: "NDX", exchange: "FWB2", name: "Nordex", type: "EQUITY" };
  const index = { providerId: "cloud", symbol: "^NDX", exchange: "NASDAQ", name: "Nasdaq-100", type: "INDEX", searchAliases: ["NDX"] };
  const dataProvider = createTestDataProvider({ search: async (query) => query === "NDX" ? [stock, index] : [index] });
  const tickers = new Map([["NDX", saved]]);
  const before = await tickerRepository.loadTicker("NDX");
  const badge = await resolveInlineTickerTarget({ query: "NDX", tickers, dataProvider, tickerRepository });
  expect(instrumentFromTicker(badge?.ticker)).toMatchObject({ symbol: "^NDX", exchange: "NASDAQ" });
  expect(await tickerRepository.loadTicker("NDX")).toEqual(before);

  tickers.set(badge!.symbol, badge!.ticker);
  const opened = await resolveTickerOpenTarget({
    query: badge!.symbol, exchange: badge!.ticker.metadata.exchange, tickers, dataProvider, tickerRepository,
  });
  expect(opened?.ticker).toEqual(badge?.ticker);
});

test("bare index aliases yield only to an exact US stock and caret tags select the index", async () => {
  const stock = { providerId: "cloud", symbol: "CAC", exchange: "NASDAQ", name: "Camden National", type: "Common Stock" };
  const index = { providerId: "cloud", symbol: "^FCHI", exchange: "PAR", name: "CAC 40", type: "INDEX" };
  const otherStock = { ...stock, symbol: "SPX", exchange: "XETR" };
  const sp500 = { ...index, symbol: "^GSPC", exchange: "SNP", name: "S&P 500" };
  const preferred = { ...stock, symbol: "GSPC", exchange: "IEX", type: "Preferred Stock" };
  const dow = { ...index, symbol: "^DJI", exchange: "DJI", name: "Dow Jones Industrial Average" };
  const russell = { ...index, symbol: "^RUT", exchange: "WCB", name: "Russell 2000" };
  const rows = new Map([
    ["CAC", [index, stock]], ["^FCHI", [index]],
    ["SPX", [otherStock]], ["SPX:XETR", [otherStock]], ["^GSPC", [sp500]], ["GSPC", [preferred]],
    ["^DJI", [dow]], ["^RUT", [russell]],
  ]);
  const dataProvider = createTestDataProvider({ search: async (query) => rows.get(query) ?? [] });
  const tickerRepository = new JsonTickerRepository();
  const tickers = new Map();

  for (const [query, symbol] of [
    ["CAC", "CAC"], ["^FCHI", "^FCHI"],
    ["SPX", "^GSPC"], ["SPX:XETR", "SPX:XETR"], ["^GSPC", "^GSPC"], ["GSPC", "^GSPC"],
    ["DJI", "^DJI"], ["RUT", "^RUT"],
  ]) {
    const target = await resolveInlineTickerTarget({ query: query!, tickers, dataProvider, tickerRepository });
    expect([query, target?.symbol]).toEqual([query, symbol]);
  }
});

test("a resolved listing abroad opens under its venue's key, which its bare symbol would lose to the US listing", () => {
  expect(resolvedTickerOpenKey(createTestTicker("VOD", "Vodafone", { exchange: "LSE" }))).toBe("VOD:XLON");
  expect(resolvedTickerOpenKey(createTestTicker("AAPL"))).toBe("AAPL");
  // Bank Central Asia on Gloom Cloud's own venue name; bare, BBCA is a US fund.
  expect(resolvedTickerOpenKey(createTestTicker("BBCA", "Bank Central Asia", { exchange: "JAKARTA" }))).toBe("BBCA:JAKARTA");
});

test("a key that names its listing alone, or whose venue nobody reads, opens as it is saved", async () => {
  for (const [key, exchange] of [
    ["KALSHI:KXG-29", "KALSHI"], ["BTC-USD", "CCC"], ["^N225", "OSA"], ["^GDAXI", "XETRA"], ["ES=F", "CME"], ["ES1", "CME"], ["EURUSD=X", "CCY"],
    // Over the counter, as search, a quote and a broker name it.
    ["TCEHY", "OTC"], ["TCEHY", "OTC MARKETS OTCPK"], ["TCEHY", "PINK"],
    // A broker's code for Milan.
    ["ENI", "BVME"],
  ] as const) {
    expect([key, exchange, resolvedTickerOpenKey(createTestTicker(key, key, { exchange }))]).toEqual([key, exchange, key]);
  }
  // The market opened from its shared key is the saved one.
  const market = createTestTicker("KALSHI:KXG-29", "Greenland", { exchange: "KALSHI" });
  expect(await openTyped(resolvedTickerOpenKey(market), [["KALSHI:KXG-29", { exchange: "KALSHI" }]], { online: true }))
    .toEqual({ opened: ["KALSHI:KXG-29 10", "KALSHI:KXG-29 10"], added: [], kept: true });
});

test("opening validated venue links hydrates their exact key without changing another listing's holdings", async () => {
  for (const query of ["VOD:XLON", "VOD.L"]) {
    for (const savedExchange of [null, "NASDAQ", "LSE"]) {
      const tickerRepository = new JsonTickerRepository();
      const saved = savedExchange ? await tickerRepository.createTicker(createTestTicker("VOD", "Vodafone", {
        exchange: savedExchange,
        currency: savedExchange === "LSE" ? "GBP" : "USD",
        portfolios: ["retirement"],
        positions: [{ portfolio: "retirement", shares: 10, avgCost: 20, broker: "manual", currency: "USD" }],
      }).metadata) : null;
      const before = await tickerRepository.loadTicker("VOD");
      const target = await resolveTickerOpenTarget({
        query, tickerRepository, tickers: new Map(saved ? [["VOD", saved]] : []),
        dataProvider: createTestDataProvider({ search: async () => [{ providerId: "cloud", symbol: "VOD", exchange: "LSE", currency: "GBp", name: "Vodafone Group", type: "EQUITY" }] }),
      });
      if (savedExchange === "LSE") {
        // The bare row is that very listing, so it opens with its holding and no second row is saved.
        expect(target).toEqual({ symbol: "VOD", ticker: saved!, created: false });
        expect((await tickerRepository.loadAllTickers()).map((row) => row.metadata.ticker)).toEqual(["VOD"]);
      } else {
        expect(target?.symbol).toBe(query);
        expect(target?.ticker.metadata).toMatchObject({ ticker: query, exchange: "LSE", positions: [], portfolios: [] });
        expect(await tickerRepository.loadTicker(query)).not.toBeNull();
      }
      expect(await tickerRepository.loadTicker("VOD")).toEqual(before);
    }
  }
});

test("a directory-selected counter rejects stale or conflicting search and quote evidence before saving", async () => {
  for (const evidence of ["search", "quote", "stale", "verified"]) {
    const tickerRepository = new JsonTickerRepository();
    let current = true;
    const target = await resolveTickerOpenTarget({
      query: "80700:HKEX", tickerRepository, tickers: new Map(),
      expectedListing: { key: "80700:HKEX", currency: "CNY", isCurrent: () => current },
      dataProvider: createTestDataProvider({
        search: async () => {
          if (evidence === "stale") current = false;
          if (evidence === "quote" || evidence === "verified") return [];
          return [{ providerId: "test", symbol: "80700", exchange: "HKEX", name: "Tencent",
            currency: evidence === "search" ? "HKD" : "CNY", type: "EQUITY" }];
        },
        getQuote: async () => createTestQuote({
          symbol: "80700", exchangeName: "HKEX", currency: evidence === "verified" ? "CNY" : "HKD",
        }),
      }),
    });
    if (evidence === "verified") {
      expect(target?.ticker.metadata).toMatchObject({ currency: "CNY", exchange: "HKEX" });
    } else {
      expect(target, evidence).toBeNull();
      expect(await tickerRepository.loadAllTickers()).toHaveLength(0);
    }
  }
  // A public open takes the row it is shown, or search's when no quote answers. Neither stands in for the counter.
  for (const shown of [false, true]) {
    const tickerRepository = new JsonTickerRepository();
    const saved = createTestTicker("80700:HKEX", "Tencent", { exchange: "HKEX", currency: "HKD" });
    expect(await resolveTickerOpenTarget({
      query: "80700:HKEX", exchange: "HKEX", publicOnly: true, tickerRepository, tickers: new Map(shown ? [["80700:HKEX", saved]] : []),
      expectedListing: { key: "80700:HKEX", currency: "CNY", isCurrent: () => true },
      dataProvider: createTestDataProvider({
        search: async () => [{ providerId: "test", symbol: "80700", exchange: "HKEX", name: "Tencent", currency: "HKD", type: "EQUITY" }],
        getQuote: async () => { throw new Error("no quote"); },
      }),
    })).toBeNull();
    expect(await tickerRepository.loadAllTickers()).toHaveLength(0);
  }
});

test("a chosen nickname keeps the stock and currency on its venue", async () => {
  for (const [currency, type] of [["CNY", "EQUITY"], ["HKD", "INDEX"], ["HKD", "EQUITY"]] as const) {
    const tickerRepository = new JsonTickerRepository();
    const target = await resolveTickerOpenTarget({
      query: "0941:HKEX", tickerRepository, tickers: new Map(),
      expectedListing: { key: "0941:HKEX", currency: "HKD", requireStock: true, isCurrent: () => true },
      dataProvider: createTestDataProvider({
        search: async () => [{ providerId: "test", symbol: "0941", exchange: "HKEX", name: "China Mobile", currency, type }],
      }),
    });
    const matches = currency === "HKD" && type === "EQUITY";
    expect(!!target).toBe(matches);
    expect(await tickerRepository.loadAllTickers()).toHaveLength(matches ? 1 : 0);
  }
});

test("a chosen nickname opens its saved row unless the row records another stock, currency or venue", async () => {
  const cases: Array<[string, string, Partial<TickerMetadata>, boolean]> = [
    ["600519:SSE", "CNY", { currency: "CNY", assetCategory: undefined }, true],
    ["600519:SSE", "CNY", { currency: "CNH", assetCategory: "STK" }, true],
    ["600519:SSE", "CNY", { currency: "", assetCategory: "STK" }, true],
    ["0941:HKEX", "HKD", { currency: "HKD", assetCategory: undefined }, true],
    ["600519:SSE", "CNY", { currency: "HKD", assetCategory: "STK" }, false],
    ["600519:SSE", "CNY", { currency: "CNY", assetCategory: "INDEX" }, false],
    ["0941:HKEX", "HKD", { currency: "CNY", assetCategory: "STK" }, false],
    ["0941:HKEX", "HKD", { currency: "HKD", assetCategory: "STK", exchange: "NYSE" }, false],
  ];
  for (const [key, currency, saved, opens] of cases) {
    const tickerRepository = new JsonTickerRepository();
    const row = await tickerRepository.createTicker({
      ...createTestTicker(key, key, { exchange: parsePublicTickerKey(key).exchange }).metadata, ...saved,
    });
    const target = await resolveTickerOpenTarget({
      query: key, tickerRepository, tickers: new Map([[key, row]]), dataProvider: createTestDataProvider({}),
      expectedListing: { key, currency, requireStock: true, isCurrent: () => true },
    });
    expect([key, saved, target?.symbol]).toEqual([key, saved, opens ? key : undefined]);
    const chart = await resolveTickerOpenTarget({
      query: key, tickerRepository, tickers: new Map([[key, row]]), dataProvider: createTestDataProvider({}),
      expectedListing: { key, currency, type: "EQUITY", isCurrent: () => true },
    });
    expect([key, saved, chart?.symbol]).toEqual([key, saved, opens ? key : undefined]);
  }
});

test("opening an ordinary query keeps the provider ticker instead of persisting search text", async () => {
  const tickerRepository = new JsonTickerRepository();
  const target = await resolveTickerOpenTarget({
    query: "brkb", tickerRepository, tickers: new Map(),
    dataProvider: createTestDataProvider({ search: async () => [{ providerId: "cloud", symbol: "BRK.B", exchange: "NYSE", currency: "USD", name: "Berkshire Hathaway", type: "EQUITY" }] }),
  });
  expect(target?.symbol).toBe("BRK.B");
  expect(await tickerRepository.loadTicker("BRKB")).toBeNull();
});

test("a US preferred share and a voting class open from their own search row, not as a listing on the venue their last letters name", async () => {
  const row = (symbol: string, type: string, name: string) => ({ providerId: "cloud", symbol, exchange: "NYSE", currency: "USD", name, type });
  const rows = [
    row("MKC", "Common Stock", "McCormick"), row("MKC.V", "Common Stock", "McCormick Voting"),
    row("BAC", "Common Stock", "Bank of America"), row("BAC.PR.L", "Preferred Stock", "Bank of America"),
    row("MET.PR.F", "Preferred Stock", "MetLife"), row("PSA.PR.H", "Preferred Stock", "Public Storage"),
    row("TY", "Common Stock", "Tri-Continental"), row("TY.PR.", "Preferred Stock", "Tri-Continental"),
  ];
  // Search writes a preferred without a series with a last dot; people type it without one.
  for (const [symbol, listed] of [["MKC.V"], ["BAC.PR.L"], ["MET.PR.F"], ["PSA.PR.H"], ["TY.PR."], ["TY.PR", "TY.PR."]] as const) {
    for (const query of [symbol, `${symbol}:NYSE`, `${symbol}:XNYS`]) {
      const target = await resolveTickerOpenTarget({
        query, tickerRepository: new JsonTickerRepository(), tickers: new Map(),
        dataProvider: createTestDataProvider({ search: async () => rows }),
      });
      const metadata = target!.ticker.metadata;
      expect([query, metadata.name]).toEqual([query, rows.find((entry) => entry.symbol === (listed ?? symbol))!.name]);
      // What the pane asks its quote and chart for.
      const asked = publicListingTarget(target!.symbol, metadata.exchange);
      expect([query, asked]).toEqual([query, { symbol: query === symbol ? listed ?? symbol : symbol, exchange: "NYSE" }]);
    }
  }
});

/** Every case at once: `typed` over `saved` rows (each with its own count), with no source answering and with one, twice each. */
async function openTyped(typed: string, saved: Array<[key: string, metadata: Partial<TickerMetadata>]>, options: { online?: boolean } = {}) {
  const tickerRepository = new JsonTickerRepository();
  for (const [index, [key, metadata]] of saved.entries()) {
    await tickerRepository.createTicker(createTestTicker(key, key, {
      currency: "", portfolios: ["main"], positions: [{ portfolio: "main", shares: 10 * (index + 1), avgCost: 1, broker: "manual" }], ...metadata,
    }).metadata);
  }
  const kept = structuredClone(await tickerRepository.loadAllTickers());
  const venues = [["VOD", "NASDAQ"], ["VOD", "LSE"], ["600519", "SSE"], ["0700", "HKEX"], ["80700", "HKEX"], ["SAP", "XETRA"], ["7203", "JPX"]] as const;
  const dataProvider = createTestDataProvider(options.online ? {
    search: async (query) => venues.filter(([symbol]) => query === symbol || query.startsWith(`${symbol}:`))
      .map(([symbol, exchange]) => ({ providerId: "cloud", symbol, exchange, name: symbol, type: "EQUITY" })),
    // A bare symbol's own quote is its US listing's.
    getQuote: async (symbol) => {
      if (symbol !== "VOD") throw new Error("unavailable");
      return { symbol, exchangeName: "NASDAQ", currency: "USD", price: 10, change: 0, changePercent: 0, lastUpdated: Date.now() };
    },
  } : {});
  const opened: Array<string | null> = [];
  for (let again = 0; again < 2; again++) {
    const tickers = new Map((await tickerRepository.loadAllTickers()).map((row) => [row.metadata.ticker, row]));
    const target = await resolveTickerOpenTarget({ query: typed, tickers, tickerRepository, dataProvider });
    opened.push(target && `${target.symbol} ${target.ticker.metadata.positions[0]?.shares ?? 0}`);
  }
  const rows = await tickerRepository.loadAllTickers();
  return { opened, added: rows.map((row) => row.metadata.ticker).filter((key) => !saved.some(([own]) => own === key)),
    kept: kept.every((row) => rows.some((other) => Bun.deepEquals(other, row))) };
}

test("a typed key opens the row saved for its listing under any spelling, with its holding, and saves no second one", async () => {
  const cn = { exchange: "SSE", currency: "CNY" }, hk = { exchange: "HKEX", currency: "HKD" }, rmb = { exchange: "HKEX", currency: "CNY" };
  const lse = { exchange: "LSE", currency: "GBP" }, us = { exchange: "NASDAQ", currency: "USD" };
  for (const [key, metadata, ...typed] of [
    ["600519:SSE", cn, "600519:SSE", "600519:XSHG", "600519:SHA", "600519.SS"],
    ["600519:XSHG", cn, "600519:XSHG", "600519:SSE", "600519.SS"],
    ["600519", cn, "600519:SSE", "600519:XSHG", "600519.SS"],
    ["002273:SZSE", { exchange: "SZSE", currency: "CNY" }, "002273:SZSE", "002273:XSHE", "002273.SZ"],
    ["510300:SSE", { ...cn, assetCategory: "ETF" }, "510300:SSE", "510300:XSHG"],
    ["0700:HKEX", hk, "0700:HKEX", "0700:XHKG", "0700.HK", "700.HK"],
    ["80700:HKEX", rmb, "80700:HKEX", "80700:XHKG", "80700.HK"],
    ["SAP:XETRA", { exchange: "XETRA", currency: "EUR" }, "SAP:XETRA", "SAP:XETR", "SAP.DE"],
    ["VOD:LSE", lse, "VOD:LSE", "VOD:XLON", "VOD.L"],
    ["VOD", lse, "VOD:LSE", "VOD:XLON", "VOD.L"],
    ["MSFT", us, "MSFT", "MSFT:NASDAQ", "MSFT:XNAS"],
    // The US venues share one namespace.
    ["BRK.B", { exchange: "NYSE", currency: "USD" }, "BRK.B:NYSE", "BRK-B:XNYS", "BRK.B:NASDAQ"],
    ["7203:TSE", { exchange: "JPX", currency: "JPY" }, "7203:TSE", "7203:JPX", "7203.T"],
  ] as Array<[string, Partial<TickerMetadata>, ...string[]]>) {
    for (const query of typed) {
      for (const online of [false, true]) {
        expect([query, online, await openTyped(query, [[key, metadata]], { online })])
          .toEqual([query, online, { opened: [`${key} 10`, `${key} 10`], added: [], kept: true }]);
      }
    }
  }
  // An exact saved key wins, in both directions; with neither saved, the row with a holding does.
  const both: Array<[string, Partial<TickerMetadata>]> = [["600519:SSE", cn], ["600519:XSHG", cn]];
  expect((await openTyped("600519:SSE", both)).opened).toEqual(["600519:SSE 10", "600519:SSE 10"]);
  expect((await openTyped("600519:XSHG", both)).opened).toEqual(["600519:XSHG 20", "600519:XSHG 20"]);
  expect((await openTyped("600519.SS", [["600519:SSE", { ...cn, positions: [] }], ["600519:SHA", cn]])).opened).toEqual(["600519:SHA 20", "600519:SHA 20"]);
  // A bare code keeps its meaning, and means the saved row when that is what it resolves to.
  expect(await openTyped("600519", [["600519:SSE", { ...cn, assetCategory: "EQUITY" }]], { online: true })).toEqual({ opened: ["600519:SSE 10", "600519:SSE 10"], added: [], kept: true });
});

test("a typed key never opens another listing's row, nor one a broker's sync filed", async () => {
  const lse = { exchange: "LSE", currency: "GBP" }, hk = { exchange: "HKEX", currency: "HKD" };
  const lot = { portfolio: "main", shares: 10, avgCost: 1, broker: "ibkr", brokerInstanceId: "ibkr-1" };
  for (const [query, key, metadata, own] of [
    // Typed VOD is the US line, whatever row abroad has the bare key.
    ["VOD", "VOD", lse, "VOD:XNAS"],
    ["VOD", "VOD:LSE", lse, "VOD"],
    ["VOD:NASDAQ", "VOD", lse, "VOD:XNAS"],
    ["80700:HKEX", "0700:HKEX", hk, "80700:XHKG"],
    ["0700:HKEX", "80700:HKEX", { exchange: "HKEX", currency: "CNY" }, "0700:XHKG"],
    ["600519:SSE", "600519", { exchange: "SZSE", currency: "CNY" }, "600519:XSHG"],
    ["VOD:LSE", "VOD", { ...lse, positions: [lot] }, "VOD:XLON"],
    ["VOD:LSE", "VOD", { ...lse, broker_contracts: [{ brokerId: "ibkr", conId: 7, symbol: "VOD" }] }, "VOD:XLON"],
  ] as Array<[string, string, Partial<TickerMetadata>, string]>) {
    // As the command bar asks for it: a venue typed goes in by its key code.
    const asked = query.includes(":") ? publicTickerKey(query) : query;
    expect([query, key, await openTyped(asked, [[key, metadata]], { online: true })])
      .toEqual([query, key, { opened: [`${own} 0`, `${own} 0`], added: [own], kept: true }]);
  }
});

test("a search result opens the row saved for its listing, whatever its key, and saves no second one", async () => {
  const result = (symbol: string, exchange: string, currency: string) => ({ providerId: "cloud", symbol, exchange, currency, name: symbol, type: "Common Stock" });
  for (const [found, key, metadata, opens] of [
    [result("600519", "SSE", "CNY"), "600519:SSE", { exchange: "SSE", currency: "CNY" }, "600519:SSE"],
    [result("600519", "SSE", "CNY"), "600519.SS", { exchange: "SSE", currency: "CNY" }, "600519.SS"],
    [result("0700", "HKEX", "HKD"), "0700:HKEX", { exchange: "HKEX", currency: "HKD" }, "0700:HKEX"],
    [result("7203", "JPX", "JPY"), "7203:TSE", { exchange: "JPX", currency: "JPY" }, "7203:TSE"],
    // Quoted in pence, saved in pounds.
    [result("VOD", "LSE", "GBp"), "VOD:LSE", { exchange: "LSE", currency: "GBP" }, "VOD:LSE"],
    [result("VOD", "NASDAQ", "USD"), "VOD:LSE", { exchange: "LSE", currency: "GBP" }, "VOD"],
  ] as const) {
    const tickerRepository = new JsonTickerRepository();
    await tickerRepository.createTicker(createTestTicker(key, key, { ...metadata, assetCategory: "EQUITY" }).metadata);
    const saved = await tickerRepository.loadTicker(key);
    const { ticker, created } = await upsertTickerFromSearchResult(tickerRepository, found);
    expect([key, ticker.metadata.ticker, created]).toEqual([key, opens, opens !== key]);
    expect(await tickerRepository.loadTicker(key)).toEqual(saved);
  }
  // What the row left empty is filled, as in a row under the result's own key; what it says stays.
  for (const key of ["VOD:LSE", "VOD"]) {
    const tickerRepository = new JsonTickerRepository();
    await tickerRepository.createTicker(createTestTicker(key, "", { exchange: "LSE", currency: "", assetCategory: "STK" }).metadata);
    await upsertTickerFromSearchResult(tickerRepository, { ...result("VOD", "LSE", "GBP"), name: "Vodafone" });
    expect((await tickerRepository.loadTicker(key))?.metadata).toMatchObject({ name: "Vodafone", exchange: "LSE", currency: "GBP", assetCategory: "STK" });
    await upsertTickerFromSearchResult(tickerRepository, { ...result("VOD", "LSE", "GBp"), name: "Another name", type: "ADR" });
    expect((await tickerRepository.loadTicker(key))?.metadata).toMatchObject({ name: "Vodafone", currency: "GBP", assetCategory: "STK" });
  }
});

test("a Hong Kong suffix opens the qualified listing, and its own saved row under a bare key", async () => {
  const tickerRepository = new JsonTickerRepository();
  const saved = await tickerRepository.createTicker(createTestTicker("0011", "Hang Seng Bank", { exchange: "HKEX" }).metadata);
  const target = await resolveTickerOpenTarget({
    query: "0011.HK", tickerRepository, tickers: new Map([["0011", saved]]),
    dataProvider: createTestDataProvider({ search: async () => [{ providerId: "cloud", symbol: "0011", exchange: "HKEX", name: "Hang Seng Bank", type: "EQUITY" }] }),
  });
  // The row says the venue its key leaves out, so a withdrawn line is still asked for on it.
  expect(target).toEqual({ symbol: "0011", ticker: saved, created: false });
  expect(publicListingTarget(target!.symbol, target!.ticker.metadata.exchange)).toEqual({ symbol: "0011", exchange: "HKEX" });
  const unsaved = await resolveTickerOpenTarget({
    query: "0011.HK", tickerRepository: new JsonTickerRepository(), tickers: new Map(),
    dataProvider: createTestDataProvider({ search: async () => [{ providerId: "cloud", symbol: "0011", exchange: "HKEX", name: "Hang Seng Bank", type: "EQUITY" }] }),
  });
  expect(unsaved?.symbol).toBe("0011:HKEX");
});

test("quote-only hydration verifies the returned symbol and listing before preserving a qualified key", async () => {
  for (const query of ["VOD:XLON", "VOD.L"]) {
    for (const [symbol, exchange, valid] of [
      ["VOD", "NASDAQ", false],
      ["BARC", "LSE", false],
      ["VOD", undefined, false],
      ["VOD.L", "NASDAQ", false],
      ["VOD", "LSE", true],
      ["VOD.L", "LSE", true],
    ] as const) {
      const tickerRepository = new JsonTickerRepository();
      const target = await resolveTickerOpenTarget({
        query, tickerRepository, tickers: new Map(),
        dataProvider: createTestDataProvider({ getQuote: async () => ({
          symbol, exchangeName: exchange, price: 1.25, currency: "GBP", lastUpdated: 1, change: 0, changePercent: 0,
        }) }),
      });
      if (!valid) {
        expect(target).toBeNull();
        expect(await tickerRepository.loadAllTickers()).toEqual([]);
      } else {
        expect(target?.ticker.metadata).toMatchObject({ ticker: query, exchange: "LSE", currency: "GBP" });
      }
    }
  }
});


test("a list row's key opens the listing the row shows, a bare key saved abroad included; a typed bare symbol is still the US listing", async () => {
  // AAA is an ASX fund and a US fund: search leads with New York.
  const search = async () => [
    { providerId: "cloud", symbol: "AAA", exchange: "NYSEARCA", currency: "USD", name: "Alternative Access First Priority CLO Bond ETF", type: "ETF" },
    { providerId: "cloud", symbol: "AAA", exchange: "ASX", currency: "AUD", name: "Betashares Australian High Interest Cash ETF", type: "ETF" },
  ];
  for (const key of ["AAA", "AAA:ASX"]) {
    const tickerRepository = new JsonTickerRepository();
    const row = await tickerRepository.createTicker(createTestTicker(key, "Betashares Australian High Interest Cash ETF", {
      exchange: "ASX", currency: "AUD", portfolios: ["main"],
      positions: [{ portfolio: "main", shares: 100, avgCost: 50, broker: "manual", currency: "AUD" }],
    }).metadata);
    const tickers = new Map([[key, row]]);
    let lookups = 0;
    const dataProvider = createTestDataProvider({
      search: async () => { lookups++; return search(); },
      getQuote: async () => {
        lookups++;
        return { symbol: "AAA", exchangeName: "NYSEARCA", currency: "USD", price: 50, lastUpdated: 1, change: 0, changePercent: 0 };
      },
    });
    const open = (query: string, options: { exchange?: string; publicOnly?: boolean } = {}) =>
      resolveTickerOpenTarget({ query, tickers, dataProvider, tickerRepository, ...options });

    // Enter, a click, a context menu or a badge on the row: that row, every open the same, with no lookup.
    for (const publicOnly of [false, true]) {
      expect(await open(key, { exchange: "ASX", publicOnly })).toMatchObject({ symbol: key, ticker: row, created: false });
    }
    // A DES hand-off names the listing by venue (an alert on AAA:ASX): the row saved for it, under either key.
    expect(await open("AAA:ASX", { exchange: "ASX" })).toMatchObject({ symbol: key, ticker: row });
    expect(lookups).toBe(0);
    expect((await tickerRepository.loadAllTickers()).map((ticker) => ticker.metadata.ticker)).toEqual([key]);

    // Typed in the command bar, bare AAA is the US fund; a row on another venue under the key is not it.
    expect((await open("AAA"))?.ticker.metadata).toMatchObject({ exchange: "NYSEARCA", positions: [] });
    if (key === "AAA") {
      expect((await open("AAA", { exchange: "NYSEARCA" }))?.ticker.metadata).toMatchObject({ exchange: "NYSEARCA", positions: [] });
    }
  }
});

test("ambiguous search cannot fall through to an unqualified quote and create a ticker", async () => {
  const tickerRepository = new JsonTickerRepository();
  let quoteCalls = 0;
  await expect(resolveTickerOpenTarget({ query: "GLD", tickerRepository, tickers: new Map(),
    dataProvider: createTestDataProvider({
      search: async () => ["BYMA", "NYSE"].map((exchange) => ({ providerId: "cloud", symbol: "GLD", name: "SPDR", exchange, type: "ETF" })),
      getQuote: async () => { quoteCalls++; return { symbol: "GLD", currency: "USD", price: 400, lastUpdated: 1, change: 0, changePercent: 0 }; },
    }),
  })).rejects.toBeInstanceOf(AmbiguousTickerError);
  expect(quoteCalls).toBe(1);
  expect(await tickerRepository.loadAllTickers()).toEqual([]);
});

test("explicit-venue company name opens only the matching venue under its real symbol key", async () => {
  const tickerRepository = new JsonTickerRepository();
  const dataProvider = createTestDataProvider({
    search: async (query) => {
      if (query.includes("腾讯控股")) {
        return [
          { providerId: "cloud", symbol: "0700", name: "Tencent Holdings Limited", exchange: "HKEX", currency: "HKD", type: "EQUITY", searchAliases: ["腾讯控股"] },
          { providerId: "cloud", symbol: "TCEHY", name: "Tencent Holdings Limited", exchange: "OTC", currency: "USD", type: "EQUITY", searchAliases: ["腾讯控股"] },
        ];
      }
      if (query.toUpperCase().startsWith("SPY")) {
        return [{ providerId: "cloud", symbol: "SPY", name: "SPDR S&P 500 ETF Trust", exchange: "ARCA", currency: "USD", type: "ETF" }];
      }
      if (query.toUpperCase().startsWith("QQQ")) {
        return [{ providerId: "cloud", symbol: "QQQ", name: "Invesco QQQ Trust", exchange: "NASDAQ", currency: "USD", type: "ETF" }];
      }
      if (query.toUpperCase().startsWith("ARKK")) {
        return [{ providerId: "cloud", symbol: "ARKK", name: "ARK Innovation ETF", exchange: "BATS", currency: "USD", type: "ETF" }];
      }
      if (query.toUpperCase().startsWith("BRK.B")) {
        return [{ providerId: "cloud", symbol: "BRK.B", name: "Berkshire Hathaway Inc.", exchange: "NYSE", currency: "USD", type: "EQUITY" }];
      }
      if (query.includes("中国银行")) {
        return [
          { providerId: "cloud", symbol: "601988", name: "Bank of China Limited", exchange: "SSE", currency: "CNY", type: "EQUITY", searchAliases: ["中国银行"] },
          { providerId: "cloud", symbol: "3988", name: "Bank of China Limited", exchange: "HKEX", currency: "HKD", type: "EQUITY", searchAliases: ["中国银行"] },
        ];
      }
      if (query.includes("510300")) {
        return [{ providerId: "cloud", symbol: "510300", name: "Huatai-PB CSI 300 ETF", exchange: "SSE", currency: "CNY", type: "ETF" }];
      }
      return [];
    },
  });

  expect(await resolveTickerOpenTarget({ query: "腾讯控股:NYSE", tickerRepository, tickers: new Map(), dataProvider })).toBeNull();
  expect(await resolveTickerOpenTarget({ query: "510300:HKEX", tickerRepository, tickers: new Map(), dataProvider })).toBeNull();
  expect(await tickerRepository.loadAllTickers()).toEqual([]);

  const boc = await resolveTickerOpenTarget({ query: "中国银行:HKEX", tickerRepository, tickers: new Map(), dataProvider });
  expect(boc?.symbol).toBe("3988:XHKG");
  expect(boc?.ticker.metadata).toMatchObject({ ticker: "3988:XHKG", exchange: "HKEX" });
  expect(await tickerRepository.loadTicker("中国银行:HKEX")).toBeNull();

  const csi = await resolveTickerOpenTarget({ query: "510300:SSE", tickerRepository, tickers: new Map(), dataProvider });
  expect(csi?.symbol).toBe("510300:SSE");

  // US primary listing venues act as one market without persisting mismatched venue keys (e.g. SPY:NYSE -> SPY on ARCA).
  for (const [query, expectedSymbol, expectedExchange] of [
    ["SPY:NYSE", "SPY", "ARCA"],
    ["SPY:AMEX", "SPY", "ARCA"],
    ["QQQ:NYSE", "QQQ", "NASDAQ"],
    ["ARKK:NYSE", "ARKK", "BATS"],
    ["BRK.B:NYSE", "BRK.B:NYSE", "NYSE"],
  ] as const) {
    const target = await resolveTickerOpenTarget({ query, tickerRepository, tickers: new Map(), dataProvider });
    expect(target?.symbol, query).toBe(expectedSymbol);
    expect(target?.ticker.metadata.exchange, query).toBe(expectedExchange);
  }
  expect(await tickerRepository.loadTicker("SPY:NYSE")).toBeNull();
  const savedSpy = (await tickerRepository.loadTicker("SPY"))!;
  const reusedSpy = await resolveTickerOpenTarget({ query: "SPY:NYSE", tickerRepository, tickers: new Map([["SPY", savedSpy]]), dataProvider });
  expect(reusedSpy).toMatchObject({ symbol: "SPY", created: false });
  expect(await tickerRepository.loadTicker("SPY:NYSE")).toBeNull();
});
