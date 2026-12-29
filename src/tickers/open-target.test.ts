import { expect, test } from "bun:test";
import { JsonTickerRepository } from "../data/json-ticker-repository";
import { publicListingTarget } from "../sources/listing-target";
import { createTestDataProvider } from "../test-support/data-provider";
import { AmbiguousTickerError } from "./search";
import { resolveInlineTickerTarget } from "./inline-target";
import { resolvedTickerOpenKey, resolveTickerOpenTarget } from "./open-target";
import { createTestTicker } from "../test-support/ticker";
import { instrumentFromTicker } from "../market-data/request-types";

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
      expect(target?.symbol).toBe(query);
      expect(target?.ticker.metadata).toMatchObject({ ticker: query, exchange: "LSE", positions: [], portfolios: [] });
      expect(await tickerRepository.loadTicker(query)).not.toBeNull();
      expect(await tickerRepository.loadTicker("VOD")).toEqual(before);
    }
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

test("a Hong Kong suffix opens the qualified listing even if its saved row has a bare key", async () => {
  const tickerRepository = new JsonTickerRepository();
  const saved = await tickerRepository.createTicker(createTestTicker("0011", "Hang Seng Bank", { exchange: "HKEX" }).metadata);
  const target = await resolveTickerOpenTarget({
    query: "0011.HK", tickerRepository, tickers: new Map([["0011", saved]]),
    dataProvider: createTestDataProvider({ search: async () => [{ providerId: "cloud", symbol: "0011", exchange: "HKEX", name: "Hang Seng Bank", type: "EQUITY" }] }),
  });
  expect(target?.symbol).toBe("0011:HKEX");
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
