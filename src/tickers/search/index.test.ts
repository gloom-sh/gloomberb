import { stockNameSource, hoverStockDisplay, savedStockDisplay } from "./listing-index";
import { namesCounter, readListingNames } from "./listing-names";
import { decodeNames } from "./name-snapshot";
import counterPairs from "./hk-counter-pairs.json";
import { readEquityNames, readExchangeNames, readMainlandNames } from "./mainland-names";
import { instrumentTypeLabel } from "../instrument-kind";
import { describe, expect, jest, test } from "bun:test";
import type { DataProvider } from "../../types/data-provider";
import type { InstrumentSearchResult } from "../../types/instrument";
import type { TickerRecord } from "../../types/ticker";
import { createTestDataProvider, createTestFinancials, createTestQuote } from "../../test-support/data-provider";
import {
  AmbiguousTickerError,
  buildTickerSearchCandidates,
  findExactTickerSearchMatch,
  isOtherVenueItem,
  listingChoiceQuery,
  matchesExplicitVenue,
  OTHER_VENUES_CATEGORY,
  parseExplicitVenueQuery,
  rankTickerSearchItems,
  resolveTickerSearch,
  searchTickerCandidates,
  upsertTickerFromSearchResult,
} from "./index";
import { createTestTicker } from "../../test-support/ticker";
import { parsePublicTickerKey } from "../../utils/exchanges";
import { OperationTimeoutError } from "../../utils/async-deadline";
import { DataServiceUnreachableError } from "../../utils/network-failure";
import { createProviderMiss, ProviderBusyError } from "../../sources/provider-errors";
import { majorListings } from "./major-listings";
import { importChunk } from "./name-directories";

test("exact provider stock names exclude contracts, conflicting venues and non-stock instruments", () => {
  const row = makeSearchResult("600519", "Kweichow Moutai", { exchange: "SSE", currency: "CNY" });
  expect(stockNameSource(row)).toBe("provider");
  expect(stockNameSource({ ...row, providerId: " test " })).toBe("provider");
  for (const providerId of ["", "   ", "\t\n", "\u3000", "\u00a0", undefined, null, 0, 1, true, false, {}, [], ["api"]]) {
    const malformed = { ...row, providerId } as unknown as InstrumentSearchResult;
    const matches = buildTickerSearchCandidates({ query: "600519", tickers: new Map(), providerResults: [malformed] });
    expect(matches[0]?.result?.name).toBe(malformed.name);
    expect(malformed.providerId).toBe(providerId);
    expect(stockNameSource(malformed)).toBeUndefined();
  }
  expect(stockNameSource({ ...row, symbol: "80700", exchange: "HKEX", companyId: "isin:US0378331005" })).toBeUndefined();
  expect(stockNameSource({ ...row, symbol: "80700", exchange: "HKEX", companyId: "ISIN:US0378331005" })).toBeUndefined();
  expect(stockNameSource({ ...row, type: "Common Stock", primaryExchange: "XSHG" })).toBe("provider");
  for (const change of [{ brokerInstanceId: "broker" }, { brokerLabel: "broker" }, { type: "ETF" },
    { type: "INDEX" }, { symbol: "AAPL" }, { primaryExchange: "SZSE" }, { currency: "" }, { providerId: "" }]) {
    expect(stockNameSource({ ...row, ...change })).toBeUndefined();
  }
});

test("saved stock display requires independent name and listing evidence and keeps storage intact", () => {
  const source = makeSearchResult("600519", "Kweichow Moutai", { exchange: "SSE", currency: "CNY" });
  const { metadata } = createTestTicker("600519:XSHG", source.name, { exchange: "SSE", currency: "CNY", assetCategory: "STK" });
  const before = structuredClone(metadata);
  expect(savedStockDisplay(metadata, { ...source, providerId: " test " })?.symbol).toBe("600519");
  for (const providerId of ["", "   ", "\t\n", "\u3000", "\u00a0", undefined, null, 0, 1, true, false, {}, [], ["api"]]) {
    const malformed = { ...source, providerId } as unknown as InstrumentSearchResult;
    const matches = buildTickerSearchCandidates({ query: "600519", tickers: new Map(), providerResults: [malformed] });
    expect(matches[0]?.result?.name).toBe(malformed.name);
    expect(malformed.providerId).toBe(providerId);
    expect(savedStockDisplay(metadata, malformed)).toBeUndefined();
  }
  for (const ticker of ["600519:XSHG", "600519.SS", "600519"]) {
    expect(savedStockDisplay({ ...metadata, ticker }, source)).toMatchObject({ symbol: "600519", exchange: "SSE" });
  }
  for (const name of ["Research A", "我的研究股", "Kweichow Moutai Inc."]) {
    expect(savedStockDisplay({ ...metadata, name }, source)).toBeUndefined();
  }
  for (const change of [{ exchange: "SZSE" }, { currency: "HKD" }, { type: "ETF" }, { symbol: "000001" },
    { brokerLabel: "Broker" }, { primaryExchange: "HKEX" }]) {
    expect(savedStockDisplay(metadata, { ...source, ...change })).toBeUndefined();
  }
  expect(savedStockDisplay({ ...metadata, assetCategory: "OPT" }, source)).toBeUndefined();
  expect(savedStockDisplay({ ...metadata, isin: "OTHER" }, source)).toBeUndefined();
  const hk = { ...metadata, ticker: "80700.HK", exchange: "HKEX", currency: "CNH" };
  const counter = { ...source, symbol: "80700", exchange: "HKEX" };
  expect(savedStockDisplay(hk, counter)?.currency).toBe("CNY");
  expect(savedStockDisplay(hk, { ...counter, companyId: "isin:US0378331005" })).toBeUndefined();
  expect(savedStockDisplay(hk, { ...counter, companyId: "ISIN:US0378331005" })).toBeUndefined();
  expect(savedStockDisplay(hk, { ...counter, currency: "HKD" })).toBeUndefined();
  expect(metadata).toEqual(before);
});

test("hover names follow the saved stock and its own counter quote", () => {
  const key = "80700:HKEX";
  const { metadata } = createTestTicker(key, "Tencent Holdings-R", { exchange: "HKEX", currency: "CNH", assetCategory: "STK" });
  const quote = createTestQuote({ symbol: "80700", price: 382,
    name: metadata.name, providerId: "test", currency: "CNY", exchangeName: "HKEX", instrumentType: "EQUITY",
  });
  expect(hoverStockDisplay(key, metadata, quote)?.symbol).toBe("80700");
  expect(hoverStockDisplay(key, metadata, { ...quote, providerId: " test " })?.symbol).toBe("80700");
  for (const providerId of ["", "   ", "\t\n", "\u3000", "\u00a0", undefined, null, 0, 1, true, false, {}, [], ["api"]]) {
    expect(hoverStockDisplay(key, metadata, Object.assign({}, quote, { providerId }))).toBeUndefined();
  }
  expect(hoverStockDisplay("0700:HKEX", metadata, quote)).toBeUndefined();
  for (const change of [{ symbol: "0700" }, { listingExchangeName: "SSE" }, { currency: "HKD" }, { instrumentType: "ETF" }]) {
    expect(hoverStockDisplay(key, metadata, { ...quote, ...change })).toBeUndefined();
  }
  for (const name of ["我的研究股", "Research A"]) {
    expect(hoverStockDisplay(key, { ...metadata, name }, quote)).toBeUndefined();
  }
});

function makeSearchResult(
  symbol: string,
  name = symbol,
  overrides: Partial<InstrumentSearchResult> = {},
): InstrumentSearchResult {
  return {
    providerId: "test",
    symbol,
    name,
    exchange: "NASDAQ",
    type: "EQUITY",
    ...overrides,
  };
}

test("a numeric listing leads its issuer's other codes regardless of provider order or home venue", () => {
  const stock = makeSearchResult("002594", "BYD Company Limited", { exchange: "SZSE", currency: "CNY", homeListing: true });
  const other = makeSearchResult("1211", stock.name, { exchange: "HKEX", currency: "HKD", searchAliases: ["002594"] });
  for (const providerResults of [[stock, other], [other, stock]]) {
    for (const homeVenue of [undefined, "HKEX"]) {
      const options = { query: "002594", providerResults, homeVenue, tickers: new Map() };
      const items = buildTickerSearchCandidates(options);
      expect(items.map((item) => item.symbol)).toEqual(["002594", "1211"]);
      expect(items[0]?.category).toBe("Primary Listing");
      expect(buildTickerSearchCandidates({ ...options, totalLimit: 1 })[0]?.symbol).toBe("002594");
      expect(findExactTickerSearchMatch(items.slice(1), "002594")).toBeNull();
      expect(findExactTickerSearchMatch(items, "1211:HKEX")?.symbol).toBe("1211");
    }
  }
});

test("a zero-padded home listing still leads its bare code over another venue's same digits", () => {
  const regional = makeSearchResult("700", "Certara Inc.", { exchange: "XHAM", currency: "EUR" });
  const tencent = makeSearchResult("0700", "Tencent Holdings Limited", { exchange: "HKEX", currency: "HKD",
    homeListing: true, preferredNameMatch: true, searchAliases: ["700"] });
  for (const homeVenue of [undefined, "HKEX"]) {
    const items = buildTickerSearchCandidates({ query: "700", providerResults: [regional, tencent], homeVenue, tickers: new Map() });
    expect(items.map((item) => item.symbol)).toEqual(["0700", "700"]);
  }
});

test("a fresh exact coin-name search offers spot before tracker listings, without rewriting explicit searches", () => {
  const tracker = makeSearchResult("BITCOIN.XBT", "Bitcoin Tracker One XBT Provider", { exchange: "SFB", type: "ETF" });
  const spot = makeSearchResult("BTC-USD", "Bitcoin", { exchange: "CCC", type: "CRYPTOCURRENCY" });
  const search = (query: string, providerResults: InstrumentSearchResult[]) =>
    buildTickerSearchCandidates({ query, providerResults, tickers: new Map() }).map((row) => row.symbol);
  expect(search("bitcoin", [tracker])).toEqual(["BTC-USD", "BITCOIN.XBT"]);
  expect(search("Bitcoin", [tracker, spot])).toEqual(["BTC-USD", "BITCOIN.XBT"]);
  for (const query of ["Bitcoin Tracker One", "BITCOIN.XBT", "BTC"]) expect(search(query, [tracker])).not.toContain("BTC-USD");
});

function makeDataProvider(results: InstrumentSearchResult[]): DataProvider {
  return createTestDataProvider({
    id: "test",
    search: async () => results,
  });
}

test("a bare index code offers the verified index alongside existing listings without changing broker searches", async () => {
  const korean = makeSearchResult("000300", "Dhautonex", { exchange: "KRX" });
  const index = makeSearchResult("000300", "CSI 300", { exchange: "SSE", type: "INDEX" });
  const calls: string[] = [];
  const dataProvider = createTestDataProvider({
    search: async (query) => {
      calls.push(query);
      return query === "000300.SS" ? [makeSearchResult("510300"), index] : [korean];
    },
  });
  const options = { query: "000300", tickers: new Map(), dataProvider };
  const listings = await searchTickerCandidates(options);
  expect(listings.map((row) => row.exchangeLabel)).toEqual(["KRX", "SSE"]);
  calls.length = 0;
  await searchTickerCandidates({ ...options, query: "000300:KRX" });
  await searchTickerCandidates({ ...options, searchContext: { brokerId: "test" } });
  expect(calls).not.toContain("000300.SS");
});

test("a broker that answers after the catalogue leaves the rows search had added in the list", async () => {
  for (const [query, catalogue, added] of [
    ["000300", (asked: string) => asked === "000300.SS"
      ? [makeSearchResult("000300", "CSI 300", { exchange: "SSE", type: "INDEX" })] : [makeSearchResult("000300", "Dhautonex", { exchange: "KRX" })], "000300 SSE"],
    ["ELET3", (asked: string) => asked === "AXIA3"
      ? [makeSearchResult("AXIA3", "AXIA Energia S.A.", { exchange: "B3" })] : [makeSearchResult("ELET3", "Eletrobras", { exchange: "B3" })], "AXIA3 B3"],
    ["SPDR S&P 500", () => [makeSearchResult("SPY", "SPDR S&P 500 ETF Trust", { exchange: "ASX", type: "ETF" })], "SPY ARCA"],
  ] as const) {
    let answerBroker = () => {};
    const drawn: string[][] = [];
    const named = (rows: readonly TickerSearchCandidate[]) => rows.map((row) => `${row.symbol} ${row.exchangeLabel}`);
    const answer = named(await searchTickerCandidates({
      query, tickers: new Map(), onPartial: (rows) => drawn.push(named(rows)),
      dataProvider: createTestDataProvider({ search: async (asked, context) => {
        const rows = catalogue(asked);
        if (asked === query) answerBroker = () => context?.onPartial?.([...rows, makeSearchResult("BRKR", query, { exchange: "LSE" })]);
        return rows;
      } }),
    }));
    expect(answer).toContain(added);
    answerBroker();
    expect(drawn).toHaveLength(1);
    expect(drawn[0]).toContain("BRKR LSE");
    expect(drawn[0]!.filter((row) => row !== "BRKR LSE")).toEqual(answer);
  }
});

test("a text searched again keeps the answer on screen until the new one is whole", async () => {
  const [broker, catalogue] = [makeSearchResult("ZX7"), makeSearchResult("ZX7A")];
  const failure = new ProviderBusyError("busy");
  const search = async (shown: boolean, fails: boolean) => {
    const drawn: string[][] = [];
    const answer = await searchTickerCandidates({
      query: "ZX7", tickers: new Map(), shown, onIncomplete: () => {}, onPartial: (rows) => drawn.push(rows.map((row) => row.symbol)),
      dataProvider: createTestDataProvider({ search: async (_query, context) => {
        context?.onPartial?.([broker]);
        if (fails) context?.onIncomplete?.(failure);
        return fails ? [broker] : [broker, catalogue];
      } }),
    }).then((rows) => rows.map((row) => row.symbol), (error) => error);
    return { drawn, answer };
  };
  expect(await search(false, false)).toEqual({ drawn: [["ZX7"]], answer: ["ZX7", "ZX7A"] });
  expect(await search(false, true)).toEqual({ drawn: [["ZX7"]], answer: ["ZX7"] });
  expect(await search(true, false)).toEqual({ drawn: [], answer: ["ZX7", "ZX7A"] });
  expect(await search(true, true)).toEqual({ drawn: [], answer: failure });
});

describe("ticker-search utilities", () => {
  test.each([
    ["BYD", "Boyd Gaming Corporation", "1211", "HKEX", "BYD Company Limited", "HKD", 500e9, 0.128, 5e9],
    ["CATL", "Catalyst Acquisition Corp.", "300750", "SZSE", "Contemporary Amperex Technology Co. Ltd.", "CNY", 900e9, 0.14, 260e6],
    ["BOC", "Boston Omaha Corporation", "2388", "HKEX", "BOC Hong Kong (Holdings) Limited", "HKD", 460e9, 0.128, 400e6],
  ] as const)("shows the larger name match for %s without changing the opened company", async (
    query, exactName, symbol, venue, name, currency, marketCap, rate, exactCap,
  ) => {
    const exact = makeSearchResult(query, exactName, { exchange: "NYSE", currency: "USD" });
    const alternate = makeSearchResult(symbol, name, { exchange: venue, currency, searchAliases: [query], homeListing: true });
    const exactQuote = createTestQuote({ symbol: query, listingExchangeName: "NYSE", name: exactName });
    const dataProvider = createTestDataProvider({
      search: async () => [exact, { ...exact, exchange: "IEX" }, alternate],
      getQuote: async (key) => key.startsWith(`${symbol}:`)
        ? createTestQuote({ symbol, listingExchangeName: venue, currency, marketCap }) : exactQuote,
      getTickerFinancials: async () => createTestFinancials({ quote: { ...exactQuote, marketCap: exactCap } }),
      getExchangeRate: async () => rate,
    });
    const tickers = new Map<string, TickerRecord>();
    const search = await searchTickerCandidates({ query, tickers, dataProvider, totalLimit: 2 });
    expect(search.map((row) => row.symbol)).toEqual([query, symbol]);
    const hint = search[0]?.nameCollisionHint;
    expect(hint).toContain(`${symbol}:${venue}`);
    expect(await resolveTickerSearch({ query, activeTicker: null, tickers, dataProvider, includeNameCollisionHint: true }))
      .toMatchObject({ kind: "provider", symbol: query, result: { exchange: "NYSE", name: exactName }, nameCollisionHint: hint });

    const saved = createTestTicker(query, exactName, { exchange: "NYSE", currency: "USD", assetCategory: "STK" });
    expect(await resolveTickerSearch({ query, activeTicker: null, tickers: new Map([[query, saved]]), dataProvider, includeNameCollisionHint: true }))
      .toMatchObject({ kind: "local", symbol: query, ticker: saved, nameCollisionHint: hint });
  });

  test("a larger local-currency number is not enough to promote an exact name match", async () => {
    const dataProvider = createTestDataProvider({
      search: async () => [makeSearchResult("BYD", "Boyd Gaming", { exchange: "NYSE" }),
        makeSearchResult("1211", "BYD Company Limited", { exchange: "HKEX", searchAliases: ["BYD"] })],
      getQuote: async (key) => key.startsWith("1211:")
        ? createTestQuote({ symbol: "1211", listingExchangeName: "HKEX", currency: "HKD", marketCap: 75e9 })
        : createTestQuote({ symbol: "BYD", listingExchangeName: "NYSE", marketCap: 5e9 }),
      getExchangeRate: async () => 0.128,
    });
    const tickers = new Map<string, TickerRecord>();
    const result = await resolveTickerSearch({ query: "BYD", activeTicker: null, tickers, dataProvider, includeNameCollisionHint: true });
    expect(result?.symbol).toBe("BYD");
    expect(result?.nameCollisionHint).toBeUndefined();
    expect((await searchTickerCandidates({ query: "BYD:NYSE", tickers, dataProvider })).some((row) => row.category === "Name Match")).toBe(false);
  });

  test("one symbol's companies follow the search order, a saved one first", () => {
    // /market/search?q=NET and q=GLD order, captured 2026-10-08.
    const netcall = makeSearchResult("NET", "Netcall Plc", { exchange: "LSE", currency: "GBp" });
    const cloudflare = makeSearchResult("NET", "Cloudflare, Inc. Class A Common Stock", { exchange: "NYSE", currency: "USD" });
    const venues = (query: string, results: InstrumentSearchResult[], tickers = new Map<string, TickerRecord>()) =>
      buildTickerSearchCandidates({ query, tickers, providerResults: results, totalLimit: 12 })
        .filter((item) => parsePublicTickerKey(item.symbol).symbol === query)
        .map((item) => item.exchangeLabel);
    // "Netcall" starts with NET, which used to put London first. Cloudflare's copy in Mexico follows Netcall,
    // which it would crowd out of a short list.
    expect(venues("NET", [cloudflare, { ...cloudflare, exchange: "BMV" }, netcall])).toEqual(["NYSE", "LSE", "BMV"]);
    // The stock boost used to put a penny miner above the gold ETF; the ETF's copy in Buenos Aires follows the miner.
    expect(venues("GLD", [
      makeSearchResult("GLD", "SPDR Gold Shares", { exchange: "ARCA", type: "ETF" }),
      makeSearchResult("GLD", "SPDR Gold Shares", { exchange: "BYMA", type: "ETF" }),
      makeSearchResult("GLD", "Gold Finder Resources Ltd.", { exchange: "TSXV", type: "Common Stock" }),
    ])).toEqual(["ARCA", "TSXV", "BYMA"]);
    const saved = createTestTicker("NET", "Netcall Plc", { exchange: "LSE", currency: "GBP" });
    expect(venues("NET", [cloudflare, netcall], new Map([["NET", saved]]))).toEqual(["LSE", "NYSE"]);
  });

  test("a saved listing keeps the rank search gives its own row: saving the primary listing never moves it down", () => {
    // /market/search?q=popmart and q=pop mart, captured 2026-11-11: the service names 9992 on HKEX for both.
    const popMart = makeSearchResult("9992", "Pop Mart International Group Limited", { exchange: "HKEX", currency: "HKD", type: "Common Stock",
      homeListing: true });
    const set = (symbol: string) => makeSearchResult(symbol, symbol, { exchange: "SET", currency: "THB", type: "Common Stock" });
    const receipt = makeSearchResult("POPMART80", "Pop Mart International Group Ltd. - Depositary Receipt", { exchange: "SET", type: "Depositary Receipt" });
    const otc = makeSearchResult("POPMF", "Pop Mart International Group Limited", { exchange: "OTC", type: "Common Stock" });
    const queries = {
      popmart: [{ ...popMart, searchAliases: ["popmart"] }, receipt, set("POPMART11"), set("POPMART23")],
      "pop mart": [{ ...popMart, searchAliases: ["pop mart"] }, makeSearchResult("PMRTY", "Pop Mart International Group Inc.", { exchange: "OTC" }), otc],
    };
    // Saved from the bar (under its listing key) or from the CLI (the bare code with its venue).
    for (const saved of [createTestTicker("9992:XHKG", "Pop Mart International Group Limited", { exchange: "HKEX", currency: "HKD" }),
      createTestTicker("9992", "Pop Mart International Group Limited", { exchange: "HKEX", currency: "HKD" })]) {
      for (const [query, rows] of Object.entries(queries)) {
        const first = buildTickerSearchCandidates({ query, tickers: new Map([[saved.metadata.ticker, saved]]), providerResults: rows, totalLimit: 12 })[0];
        expect(first).toMatchObject({ label: saved.metadata.ticker, saved: true, kind: "ticker" });
      }
    }
  });

  test("saving a US listing leaves search's order as it was, the saved row in the place of its own", () => {
    const apple = makeSearchResult("AAPL", "Apple Inc.", { exchange: "NASDAQ", currency: "USD", type: "Common Stock", homeListing: true });
    const rows = [apple, makeSearchResult("AMAT", "Applied Materials, Inc."), makeSearchResult("APLD", "Applied Digital Corporation"),
      makeSearchResult("AAPL", "Apple Inc.", { exchange: "BMV", currency: "MXN", type: "Common Stock" })];
    const order = (query: string, saved?: TickerRecord) => buildTickerSearchCandidates({ query, providerResults: rows, totalLimit: 12,
      tickers: new Map(saved ? [[saved.metadata.ticker, saved]] : []) }).map((candidate) => `${candidate.label}${candidate.saved ? " (saved)" : ""}`);
    const aapl = createTestTicker("AAPL", "Apple Inc.", { exchange: "NASDAQ", currency: "USD" });
    for (const query of ["apple", "aapl", "appl"]) expect(order(query, aapl)).toEqual(order(query).map((label, index) => index === 0 ? `${label} (saved)` : label));
    // A saved name further down stays where search put it.
    expect(order("apple", createTestTicker("AMAT", "Applied Materials, Inc.", { exchange: "NASDAQ", currency: "USD" })))
      .toEqual(["AAPL", "AAPL", "AMAT (saved)", "APLD"]);
  });

  test("a trailing colon lists every venue, even under a saved symbol", async () => {
    const netcall = makeSearchResult("NET", "Netcall", { exchange: "LSE", currency: "GBP" });
    const cloudflare = makeSearchResult("NET", "Cloudflare", { exchange: "NYSE", currency: "USD" });
    let quoteCalls = 0;
    const dataProvider = createTestDataProvider({
      search: async () => [cloudflare, netcall],
      getQuote: async () => { quoteCalls++; throw new Error("no quote needed"); },
    });
    const saved = createTestTicker("NET", "Netcall", { exchange: "LSE", currency: "GBP" });
    const tickers = new Map([[saved.metadata.ticker, saved]]);
    const error = await resolveTickerSearch({ query: "net:", activeTicker: null, tickers, dataProvider }).catch((caught) => caught);
    expect(error).toBeInstanceOf(AmbiguousTickerError);
    expect(error.query).toBe("NET:");
    expect(error.listings).toEqual(["NET:XNYS", "NET:XLON"]);
    // A bare symbol is its US listing, whatever listing abroad is saved under it.
    expect(await resolveTickerSearch({ query: "NET", activeTicker: null, tickers, dataProvider }))
      .toMatchObject({ kind: "provider", result: { name: "Cloudflare", exchange: "NYSE" } });
    expect(await resolveTickerSearch({ query: "NET:XNYS", activeTicker: null, tickers, dataProvider }))
      .toMatchObject({ kind: "provider", result: { name: "Cloudflare", exchange: "NYSE" } });
    expect(quoteCalls).toBe(0);
    expect(listingChoiceQuery("net:n")).toEqual({ symbol: "NET", suffix: "N" });
    expect(listingChoiceQuery("ES=F:")).toBeNull();
  });

  test("the line the service marks as a company's home leads a symbol's choices, before another company's lines abroad", async () => {
    // /market/search?q=YAR on 2026-10-30: `quote YAR` offered Americold's four German lines first and Yara's own line last.
    const dataProvider = createTestDataProvider({
      search: async () => [
        makeSearchResult("YAR", "Americold Realty Trust, Inc.", { exchange: "MUNICH" }),
        makeSearchResult("YAR", "Americold Realty Trust Inc.", { exchange: "HANOVER" }),
        makeSearchResult("YAR", "Yari Minerals Limited", { exchange: "ASX" }),
        { ...makeSearchResult("YAR", "Yara International ASA", { exchange: "OSL", currency: "NOK" }), homeListing: true },
      ],
      getQuote: async () => { throw new Error("NOT_FOUND"); },
    });
    const error = await resolveTickerSearch({ query: "YAR", activeTicker: null, tickers: new Map(), dataProvider }).catch((caught) => caught);
    expect(error).toBeInstanceOf(AmbiguousTickerError);
    expect(error.listings[0]).toMatch(/^YAR:(OSL|XOSL)$/);
    expect(error.listings).toHaveLength(4);
  });

  test("a bare symbol whose own line stopped trading is the company's home line that still trades, saved abroad or not", async () => {
    // /market/search?q=SOL on 2026-11-21: the bare quote is Emeren's NYSE receipt, last traded 12 Dec 2025.
    const delisting = { status: "inactive" as const, lastTradeDate: "2025-12-12", historyStart: "2016-01-04" };
    const emeren = makeSearchResult("SOL", "Emeren Group Ltd American Depositary Shares", { exchange: "NYSE", currency: "USD", delisting });
    const soul = makeSearchResult("SOL", "Washington H. Soul Pattinson and Company Limited", { exchange: "ASX", currency: "AUD", homeListing: true });
    const solvay = makeSearchResult("SOL", "Solvay SA", { exchange: "XETRA", currency: "EUR" });
    const resolve = (rows: InstrumentSearchResult[], tickers = new Map<string, TickerRecord>()) => resolveTickerSearch({
      query: "SOL", activeTicker: null, tickers,
      dataProvider: createTestDataProvider({ search: async () => rows,
        getQuote: async () => createTestQuote({ symbol: "SOL", listingExchangeName: "NYSE", currency: "USD", delisting }) }),
    });
    // The command bar leads with Soul Pattinson once search answers; Enter before it does, and every command, agree.
    expect(await resolve([emeren, solvay, soul])).toMatchObject({ kind: "provider", result: { exchange: "ASX" } });
    // A row saved abroad under the bare key stands: the US line that stopped never takes the symbol from it.
    const saved = createTestTicker("SOL", soul.name, { exchange: "ASX", currency: "AUD" });
    expect(await resolve([emeren, solvay, soul], new Map([["SOL", saved]]))).toMatchObject({ kind: "local", ticker: saved });
    // With no home line that trades (HFC's Hampton Financial is no company's marked home), the stopped line stays the
    // symbol's, so `quote HFC` can say it became DINO.
    expect(await resolve([emeren, solvay, { ...soul, homeListing: false }])).toMatchObject({ kind: "provider", result: { exchange: "NYSE" } });
  });

  test("ambiguous symbols require venue, currency and exact quote evidence", async () => {
    const results = [makeSearchResult("GLD", "SPDR", { exchange: "BYMA", currency: "ARS" }),
      makeSearchResult("GLD", "SPDR", { exchange: "NYSE", currency: "USD" })];
    const quote = { symbol: "GLD", listingExchangeName: "NYSE", currency: "USD", price: 400, lastUpdated: 1, change: 0, changePercent: 0 };
    for (const invalid of [null, { ...quote, listingExchangeName: undefined }, { ...quote, currency: "ARS" },
      { ...quote, symbol: "GLDM" }, { ...quote, price: Number.NaN }, { ...quote, lastUpdated: 0 }]) {
      await expect(resolveTickerSearch({ query: "GLD", activeTicker: null, tickers: new Map(),
        dataProvider: createTestDataProvider({ search: async () => results, getQuote: async () => {
          if (!invalid) throw new Error("Quote unavailable");
          return invalid;
        } }),
      })).rejects.toBeInstanceOf(AmbiguousTickerError);
    }
  });

  test("a bare symbol's quote on a US exchange is its one US listing, whichever venue the feed labels it with", async () => {
    // /market/search?q=ET and the bare quotes, captured 2026-10-11: the feed labels ET's NYSE line
    // NYSE American, and Cboe BZX funds BTS.
    const quote = (listingExchangeName: string) => ({ symbol: "ET", listingExchangeName, currency: "USD", price: 20.41, lastUpdated: 1, change: 0, changePercent: 0 });
    const resolve = (results: InstrumentSearchResult[], listingExchangeName: string) => resolveTickerSearch({ query: "ET", activeTicker: null,
      tickers: new Map(), dataProvider: createTestDataProvider({ search: async () => results, getQuote: async () => quote(listingExchangeName) }) });
    const energyTransfer = [makeSearchResult("ET", "Energy Transfer LP", { exchange: "NYSE", currency: "USD" }),
      makeSearchResult("ET", "Energy Transfer LP", { exchange: "IEX", currency: "USD" }),
      makeSearchResult("ET", "Evertz Technologies Ltd.", { exchange: "TSX", currency: "CAD" })];
    expect(await resolve(energyTransfer, "AMEX"))
      .toMatchObject({ kind: "provider", result: { exchange: "NYSE" }, otherListings: ["ET:IEX", "ET:XTSE"] });
    expect(await resolve([makeSearchResult("ET", "Fund", { exchange: "BATS", currency: "USD" }),
      makeSearchResult("ET", "Fund", { exchange: "IEX", currency: "USD" })], "BTS"))
      .toMatchObject({ result: { exchange: "BATS" }, otherListings: ["ET:IEX"] });
    // A US quote is no evidence for a listing abroad, nor between two US lines search disagrees on.
    await expect(resolve(energyTransfer.slice(1), "NYSE")).rejects.toBeInstanceOf(AmbiguousTickerError);
    await expect(resolve([...energyTransfer, makeSearchResult("ET", "Energy Transfer LP", { exchange: "ARCA", currency: "USD" })], "AMEX"))
      .rejects.toBeInstanceOf(AmbiguousTickerError);
  });

  test("explicit venues and saved identities bypass default quote disambiguation", async () => {
    const results = [makeSearchResult("VOD", "Vodacom", { exchange: "JSE", currency: "ZAR" }),
      makeSearchResult("VOD", "Vodafone", { exchange: "LSE", currency: "GBP" }),
      makeSearchResult("VOD", "Vodafone ADR", { exchange: "NASDAQ", currency: "USD" })];
    let quoteCalls = 0;
    const dataProvider = createTestDataProvider({ search: async () => results, getQuote: async () => {
      quoteCalls++; throw new Error("Quote unavailable");
    } });
    for (const [query, exchange] of [["VOD:XLON", "LSE"], ["VOD:LSE", "LSE"], ["VOD:JSE", "JSE"], ["VOD:NASDAQ", "NASDAQ"]]) {
      expect(await resolveTickerSearch({ query, activeTicker: null, tickers: new Map(), dataProvider }))
        .toMatchObject({ kind: "provider", result: { exchange } });
    }
    const resolveSaved = (...saved: ReturnType<typeof createTestTicker>[]) => resolveTickerSearch({
      query: "VOD", activeTicker: null, tickers: new Map(saved.map((ticker) => [ticker.metadata.ticker, ticker])), dataProvider,
    });
    const london = createTestTicker("VOD", "Saved Vodafone", { exchange: "LSE", currency: "GBP" });
    const newYork = createTestTicker("VOD:XNAS", "Saved Vodafone ADR", { exchange: "NASDAQ", currency: "USD" });
    // A listing abroad saved under the bare key gives way to the US one: saved beside it, else search's.
    expect(await resolveSaved(london, newYork)).toMatchObject({ kind: "local", ticker: newYork });
    expect(await resolveSaved(london)).toMatchObject({ kind: "provider", result: { name: "Vodafone ADR", exchange: "NASDAQ" } });
    expect(quoteCalls).toBe(0);
    // With no US listing, the saved one abroad is the symbol's.
    const vodacom = createTestTicker("VOD", "Saved Vodacom", { exchange: "JSE", currency: "ZAR" });
    expect(await resolveTickerSearch({ query: "VOD", activeTicker: null, tickers: new Map([["VOD", vodacom]]),
      dataProvider: createTestDataProvider({ search: async () => results.slice(0, 2) }) })).toMatchObject({ kind: "local", ticker: vodacom });
  });

  test("verifies omitted crypto symbols before selecting a punctuation alias on another venue", async () => {
    const alias = makeSearchResult("SHIB/USD", "SHIBA INU US Dollar", { type: "Digital Currency", exchange: "COINBASE PRO" });
    const quote = { symbol: "SHIB-USD", instrumentType: "CRYPTOCURRENCY", price: 0.00000509, currency: "USD", lastUpdated: 1789077420000,
      change: 0, changePercent: 0, listingExchangeName: "CCC" };
    const dataProvider = createTestDataProvider({ search: async () => [alias], getQuote: async () => quote });
    const savedAlias = createTestTicker("SHIB/USD", "SHIBA INU US Dollar", { exchange: "COINBASE PRO", assetCategory: "Digital Currency" });
    const tickers = new Map([["SHIB/USD", savedAlias]]);
    expect(await resolveTickerSearch({ query: "SHIB-USD", activeTicker: null, tickers, dataProvider }))
      .toMatchObject({ kind: "provider", symbol: "SHIB-USD", result: { exchange: "CCC", currency: "USD", type: "CRYPTOCURRENCY" } });
    const candidates = await searchTickerCandidates({ query: "SHIB-USD", tickers, dataProvider });
    expect(candidates[0]?.symbol).toBe("SHIB-USD");
    expect(findExactTickerSearchMatch(candidates, "SHIB-USD")?.symbol).toBe("SHIB-USD");
    expect(await resolveTickerSearch({ query: "SHIB-USD:CCC", activeTicker: null, tickers, dataProvider }))
      .toMatchObject({ kind: "provider", result: { exchange: "CCC" } });
    expect(await resolveTickerSearch({ query: "SHIB-USD:COINBASE PRO", activeTicker: null, tickers, dataProvider })).toBeNull();
    // A hyphen alone cannot establish an instrument's type or its identity.
    for (const invalid of [{ instrumentType: "EQUITY" }, { symbol: "OTHER-USD" }, { price: 0 }, { price: -1 }, { instrumentType: undefined }]) {
      expect(await resolveTickerSearch({ query: "SHIB-USD", activeTicker: null, tickers: new Map(),
        dataProvider: createTestDataProvider({ search: async () => [alias], getQuote: async () => ({ ...quote, ...invalid }) }) })).toBeNull();
    }
  });

  test("preserves futures, FX and index identity across saved and provider search matches", async () => {
    for (const symbol of ["ES=F", "6J=F", "JPY=X", "EURUSD=X", "EUR/USD", "^GSPC"]) {
      const lookalike = symbol.replace(/[^A-Z0-9]/g, "");
      const tickers = new Map([[lookalike, createTestTicker(lookalike)]]);
      const queries: string[] = [];
      const dataProvider = createTestDataProvider({
        search: async (query) => {
          queries.push(query);
          return [makeSearchResult(lookalike), makeSearchResult(symbol)];
        },
      });
      const resolved = await resolveTickerSearch({ query: symbol, activeTicker: null, tickers, dataProvider });
      expect(resolved).toMatchObject({ kind: "provider", symbol });
      expect(queries).not.toContain(lookalike);
      const candidates = await searchTickerCandidates({ query: symbol, tickers, dataProvider });
      expect(candidates[0]?.symbol).toBe(symbol);
      expect(candidates.some((candidate) => candidate.symbol === lookalike)).toBe(false);
      expect(findExactTickerSearchMatch([{ label: lookalike }], symbol)).toBeNull();
      expect(findExactTickerSearchMatch([{ label: symbol }], lookalike)).toBeNull();
    }
    expect(findExactTickerSearchMatch([{ label: "EURUSD=X" }], "EUR/USD")?.label).toBe("EURUSD=X");
    expect(findExactTickerSearchMatch([{ label: "USD/JPY" }], "JPY=X")?.label).toBe("USD/JPY");
    expect(findExactTickerSearchMatch([{ label: "JPY/USD" }], "JPY=X")).toBeNull();
  });

  test("a fund's indicative value and a crypto venue's token or perpetual on a fund are other matches, never the primary listing", () => {
    const row = (symbol: string, name: string, exchange: string, type: string) => makeSearchResult(symbol, name, { exchange, type });
    const categories = (query: string, rows: InstrumentSearchResult[]) =>
      buildTickerSearchCandidates({ query, tickers: new Map(), providerResults: rows, totalLimit: 30 })
        .map((candidate) => [candidate.label, candidate.category]);
    // As the service lists ARK Innovation: the fund's lines, then its indicative value under the fund's name.
    expect(categories("ARK Innovation", [row("ARKK", "ARK Innovation ETF", "BATS", "ETF"), row("^ARKK-IV", "ARK Innovation ETF", "AMEX", "INDEX")]))
      .toEqual([["ARKK", "Funds & Derivatives"], ["^ARKK-IV", "Other Matches"]]);
    expect(categories("Global X Robotics", [
      row("BOTZ", "Global X Robotics & Artificial Intelligence ETF", "NASDAQ", "ETF"),
      row("BOTZ39512-USD", "Global X Robotics and Artificial Intelligence ETF (Derivatives)", "CCC", "CRYPTOCURRENCY"),
      row("BOTZON-USD", "Global X Robotics & Artificial Intelligence Tokenized ETF (Ondo)", "CCC", "Tokenized product"),
    ])).toEqual([["BOTZ", "Funds & Derivatives"], ["BOTZ39512-USD", "Other Matches"], ["BOTZON-USD", "Other Matches"]]);
    // A perpetual on a commodity is what a query for it names: it stays a listing.
    expect(categories("natgas", [row("NATGAS-USD", "Natural Gas (Derivatives) USD", "CCC", "CRYPTOCURRENCY")]))
      .toEqual([["NATGAS-USD", "Primary Listing"]]);
    expect(instrumentTypeLabel("INDEX", "ARK Innovation ETF", { symbol: "^ARKK-IV" })).toBe("Indicative value");
    expect(instrumentTypeLabel("CRYPTOCURRENCY", "Global X Robotics & Artificial Intelligence Tokenized ETF (Ondo)")).toBe("Tokenized product");
    // A fund whose own name says tokenized is a listing, not a token on one.
    expect(categories("tokenized assets", [row("TKNZ", "Tokenized Assets ETF", "ARCA", "ETF"),
      row("TKNZON-USD", "Tokenized Assets ETF Tokenized (Ondo)", "CCC", "CRYPTOCURRENCY")]))
      .toEqual([["TKNZ", "Funds & Derivatives"], ["TKNZON-USD", "Other Matches"]]);
  });

  describe("a commodity typed by its name", () => {
    // /market/search, captured 2026-10-17: the server leads with the benchmark future and tags it with the names it answers to.
    const future = (symbol: string, name: string, exchange: string, searchAliases: string[]) =>
      makeSearchResult(symbol, name, { exchange, type: "FUTURE", currency: "USD", searchAliases });
    const stock = (symbol: string, name: string, exchange: string, type = "Common Stock") => makeSearchResult(symbol, name, { exchange, type });
    const gold = future("GC=F", "Gold", "CMX", ["Gold"]);
    const wti = future("CL=F", "WTI Crude Oil", "NYM", ["WTI Crude Oil", "WTI", "WTI Crude", "Crude Oil", "Crude", "Oil"]);
    const brent = future("BZ=F", "Brent Crude Oil", "NYM", ["Brent Crude Oil", "Brent", "Brent Crude", "Crude Oil", "Crude", "Oil"]);
    const build = (query: string, providerResults: InstrumentSearchResult[], totalLimit = 30) =>
      buildTickerSearchCandidates({ query, tickers: new Map(), providerResults, totalLimit });
    const order = (query: string, providerResults: InstrumentSearchResult[]) =>
      build(query, providerResults).map((candidate) => `${candidate.label}:${candidate.exchangeLabel}`);

    test("the benchmark future is the first result, ahead of the ETCs, warrants and companies sharing the word", () => {
      const bz = future("BZ=F", "Brent Crude Oil", "NYM", ["Brent Crude Oil", "Brent", "Brent Crude", "Crude Oil", "Crude", "Oil"]);
      const brentRows = [bz,
        stock("BRENT", "CoreShares Brent Oil ETC", "BIT", "ETF"), stock("BRENT", "Leonteq Brent Crude Oil ETP", "SWX", "ETF"),
        stock("F96878", "Brent Crude Oil Future", "BIT", "Warrant"), stock("F96879", "Brent Crude Oil Future Call Warrant", "BIT", "Warrant")];
      expect(order("brent", brentRows)[0]).toBe("BZ=F:NYM");
      // Wherever the server put it.
      expect(order("brent", [...brentRows.slice(1), bz])[0]).toBe("BZ=F:NYM");

      const wtiRows = [wti, stock("WTI", "WTI Oil Exchange Traded Commodity", "LSE", "ETF"), stock("WTI", "W&T Offshore Inc", "NYSE"),
        stock("WTII", "Water Technologies International,Inc.", "OTC")];
      // The exact tickers follow, the company listed in the US first, as `quote WTI` reads the symbol.
      expect(order("wti", wtiRows).slice(0, 3)).toEqual(["CL=F:NYM", "WTI:NYSE", "WTI:LSE"]);

      const goldRows = [gold, stock("GOLD", "Gold.com, Inc.", "NYSE"), stock("GOLD", "GoldMining Inc.", "TSX"),
        stock("GOLD", "Amundi Physical Gold ETC", "AMS", "ETF")];
      expect(order("gold", goldRows).slice(0, 2)).toEqual(["GC=F:CMX", "GOLD:NYSE"]);
      // The category says what it is: a derivative, listed first, and the company stays its listing.
      expect(build("gold", goldRows).map((candidate) => [candidate.label, candidate.category]).slice(0, 2))
        .toEqual([["GC=F", "Funds & Derivatives"], ["GOLD", "Primary Listing"]]);

      const silverRows = [future("SI=F", "Silver", "CMX", ["Silver"]), stock("SILVER", "Aditya Birla Sun Life Silver ETF", "NSE", "ETF"),
        stock("SLV", "iShares Silver Trust", "ARCA", "ETF")];
      expect(order("silver", silverRows)[0]).toBe("SI=F:CMX");

      const gasRows = [future("NG=F", "Natural Gas", "NYM", ["Natural Gas", "NatGas", "Nat Gas"]),
        stock("NGS", "Natural Gas Services Group, Inc.", "NYSE"), stock("BNQ9", "Natural Gas ETC BNP Paribas", "XETRA", "ETF")];
      for (const query of ["natural gas", "Natural Gas", "natgas", "nat gas"]) expect(order(query, gasRows)[0], query).toBe("NG=F:NYM");
    });

    test("oil and crude lead with WTI, then Brent, in the order the server sent them", () => {
      const rows = [wti, brent, stock("OIL", "Oil India Limited", "BSE"), stock("OIL", "Onyx Spot Return Crude Oil", "LSE", "ETF")];
      for (const query of ["oil", "OIL", "crude", "Crude Oil", "crude oil futures"]) {
        expect(order(query, rows).slice(0, 2), query).toEqual(["CL=F:NYM", "BZ=F:NYM"]);
        expect(order(query, [brent, wti, ...rows.slice(2)]).slice(0, 2), query).toEqual(["BZ=F:NYM", "CL=F:NYM"]);
      }
      expect(order("oil", rows).slice(2)).toEqual(expect.arrayContaining(["OIL:BSE"]));
    });

    test("an exact ticker keeps its company: AAPL is not a commodity, and GOLD still lists Gold.com right behind the metal", () => {
      const apple = [stock("AAPL", "Apple Inc.", "NASDAQ"), stock("APLE", "Apple Hospitality REIT, Inc.", "NYSE")];
      expect(order("AAPL", apple)).toEqual(["AAPL:NASDAQ"]);
      expect(order("apple", [...apple, gold])).toEqual(["AAPL:NASDAQ", "APLE:NYSE"]);
      const goldRows = [gold, stock("GOLD", "Gold.com, Inc.", "NYSE"), stock("GOLD", "GoldMining Inc.", "TSX")];
      const candidates = build("GOLD", goldRows);
      expect(candidates.map((candidate) => candidate.label).slice(0, 2)).toEqual(["GC=F", "GOLD"]);
      expect(candidates.find((candidate) => candidate.label === "GOLD")).toMatchObject({ detail: expect.stringContaining("Gold.com"), category: "Primary Listing" });
    });

    test("only the name itself asks for the future: not another word, another kind of row, or a future typed by its symbol", () => {
      const rows = [stock("GDX", "VanEck Gold Miners ETF", "ARCA", "ETF"), stock("GOLD", "Gold.com, Inc.", "NYSE"), gold];
      for (const query of ["gold miners", "gold etf", "gold stock", "gol"]) {
        expect(order(query, rows)[0], query).not.toBe("GC=F:CMX");
      }
      expect(order("GC=F", rows)).toEqual(["GC=F:CMX"]);
      expect(order("gold futures", rows)[0]).toBe("GC=F:CMX");
      expect(order("gold FUT", rows)).toEqual(["GC=F:CMX"]);
      // A fund sent with the same name is not a future, and a server that sends no names changes nothing.
      const mislabeled = makeSearchResult("GLD", "SPDR Gold Shares", { exchange: "ARCA", type: "ETF", searchAliases: ["Gold"] });
      expect(order("gold", [mislabeled, stock("GOLD", "Gold.com, Inc.", "NYSE")])[0]).toBe("GOLD:NYSE");
      const older = makeSearchResult("GC=F", "Gold", { exchange: "CMX", type: "FUTURE" });
      expect(order("gold", [stock("GOLD", "Gold.com, Inc.", "NYSE"), older])).toEqual(["GOLD:NYSE", "GC=F:CMX"]);
    });
  });

  describe("an index, rate, volatility or crypto market typed with futures", () => {
    // /market/search with the server change: the full-size future leads and carries the names it answers to.
    const future = (symbol: string, name: string, exchange: string, searchAliases?: string[]) =>
      makeSearchResult(symbol, name, { exchange, type: "FUTURE", currency: "USD", searchAliases });
    const row = (symbol: string, name: string, exchange: string, type: string) => makeSearchResult(symbol, name, { exchange, type });
    const order = (query: string, providerResults: InstrumentSearchResult[]) =>
      buildTickerSearchCandidates({ query, tickers: new Map(), providerResults, totalLimit: 30 }).map((candidate) => `${candidate.label}:${candidate.exchangeLabel}`);
    const es = future("ES=F", "E-Mini S&P 500", "CME", ["E-Mini S&P 500", "S&P 500", "S&P", "SPX", "SP500"]);
    const nq = future("NQ=F", "Nasdaq 100 Dec 26", "CME", ["E-Mini Nasdaq 100", "Nasdaq 100", "Nasdaq", "NDX"]);
    const vx = future("VX1", "VIX Futures 1st generic", "CFE", ["VIX Futures", "VIX"]);

    test("the full-size future is the first result, ahead of the index, the funds and the mini and micro contracts", () => {
      const spRows = [es, row("^SPXFPE", "S&P 500 Futures Index (0930-160", "SNP", "INDEX"), row("^SP500FER", "S&P 500 Futures Index ER", "SNP", "INDEX"),
        future("NES=F", "E-nano S&P 500 Futures,Dec-2026", "CME"), future("MES=F", "Micro E-Mini S&P 500", "CME")];
      for (const query of ["s&p 500 futures", "S&P Futures", "spx futures"]) expect(order(query, spRows)[0], query).toBe("ES=F:CME");
      // "nasdaq" is a venue and "futures" a type to the ranking: no text is left for the future's name to match.
      const nasdaqRows = [nq, row("304940", "Samsung Kodex Us Nasdaq 100 Futures Etf(H)", "KRX", "ETF"), future("MNQ=F", "Micro E-Mini Nasdaq 100", "CME")];
      expect(order("nasdaq futures", nasdaqRows)[0]).toBe("NQ=F:CME");
      expect(order("nasdaq futures", [...nasdaqRows.slice(1), nq])[0]).toBe("NQ=F:CME");
      // VIX has no continuous symbol: the front generic leads, and the volatility index and its ETFs follow.
      const vixRows = [vx, row("^LONGVOL", "Long VIX Futures Index", "WCB", "INDEX"), row("UVIX", "2x Long VIX Futures ETF", "BTS", "ETF")];
      expect(order("vix futures", vixRows)).toEqual(["VX1:CFE", "^LONGVOL:WCB", "UVIX:BTS"]);
      const ten = future("ZN=F", "10-Year T-Note", "CBT", ["10-Year T-Note", "10 Year Note", "10 Year Treasury Note", "10 Year Treasury", "Treasury Note", "T-Note", "Treasury", "Treasuries"]);
      expect(order("10 year note futures", [row("304660", "Samsung Kodex Ultra Treasury Bond Futures(H) ETF", "KRX", "ETF"), ten])[0]).toBe("ZN=F:CBT");
    });

    test("a bare name, a fund and a stock sent with the same word keep the rank they had", () => {
      const index = row("^GSPC", "S&P 500", "SNP", "INDEX");
      const fund = row("SPY", "SPDR S&P 500 ETF Trust", "ARCA", "ETF");
      expect(order("s&p 500", [index, fund, future("ES=F", "E-Mini S&P 500", "CME")]).slice(0, 3)).toEqual(["^GSPC:SNP", "SPY:ARCA", "ES=F:CME"]);
      // The server names no future for a bare "vix", whose alias list is the index's own.
      const vixIndex = makeSearchResult("^VIX", "CBOE Volatility Index", { exchange: "WCB", type: "INDEX", searchAliases: ["VIX", "VIX Index"] });
      expect(order("vix", [vixIndex, row("VIXY", "ProShares VIX Short-Term Futures ETF", "BATS", "ETF")])[0]).toBe("^VIX:WCB");
      // A stock coded like a generic is no future: it does not share the lead, wherever the server put it.
      const stock = makeSearchResult("ABC1", "ABC One Inc.", { exchange: "NYSE", type: "Common Stock", searchAliases: ["VIX"] });
      expect(order("vix futures", [stock, vx])[0]).toBe("VX1:CFE");
    });
  });

  describe("an index typed by its code", () => {
    // /market/search?q=IBOV, captured 2026-10-12: the server leads with the index and tags it with the codes it answers to.
    const ibovespa = makeSearchResult("^BVSP", "Ibovespa", { exchange: "B3", type: "INDEX", searchAliases: ["IBOV", "IBOV Index"] });
    const ibovResults = [
      ibovespa,
      makeSearchResult("IBOV11", "IBOV11 Fund", { exchange: "B3", type: "Common Stock" }),
      makeSearchResult("159100", "ChinaAMC Bradesco Brazil IBOV ETF (QDII)", { exchange: "SZSE", type: "ETF" }),
      makeSearchResult("SPVT11", "Safra ETF IBOV EP Fi - RL", { exchange: "B3", type: "ETF" }),
      makeSearchResult("BOVA11", "iShares Ibovespa Fundo de Indice", { exchange: "B3", type: "ETF" }),
    ];
    const build = (query: string, providerResults: InstrumentSearchResult[]) =>
      buildTickerSearchCandidates({ query, tickers: new Map(), providerResults, totalLimit: 12 });

    test("leads as the primary listing ahead of the funds and the fund named for it", () => {
      for (const query of ["IBOV", "ibov", " Ibov ", "IBOV Index", "ibov  index"]) {
        const candidates = build(query, ibovResults);
        expect(candidates[0], query).toMatchObject({ label: "^BVSP", category: "Primary Listing" });
        expect(candidates.filter((candidate) => candidate.category === "Primary Listing"), query).toHaveLength(1);
      }
    });

    test("only an index answers to its codes; a row of another type sent with the same aliases does not lead", () => {
      const asStock = ibovResults.map((result) => result === ibovespa ? { ...result, type: "EQUITY" } : result);
      expect(build("IBOV", asStock)[0]?.label).not.toBe("^BVSP");
    });

    test("a real ticker spelled as the code keeps the lead, the index follows it", () => {
      // /market/search?q=SPX, captured 2026-10-12: the S&P 500 comes after the companies that use SPX.
      const results = [
        makeSearchResult("SPX", "Space Exploration Technologies Corp.", { exchange: "XETRA", type: "Common Stock" }),
        makeSearchResult("SPX", "Spenda Limited", { exchange: "CXA", type: "Common Stock" }),
        makeSearchResult("SPXC", "SPX Technologies, Inc.", { exchange: "NYSE", type: "Common Stock" }),
        makeSearchResult("^GSPC", "S&P 500", { exchange: "SNP", type: "INDEX", searchAliases: ["SPX", "SPX Index"] }),
      ];
      const candidates = build("SPX", results);
      expect(candidates.map((candidate) => [candidate.label, candidate.category])).toEqual([
        ["SPX", "Primary Listing"],
        ["SPX", "Other Listings"],
        ["^GSPC", "Other Listings"],
        ["SPXC", "Other Listings"],
      ]);
    });

    test("every other query keeps the order it had", () => {
      // The index's codes move it only for a query that equals one: the same list answered these the same way before.
      const results = [
        makeSearchResult("AAPL", "Apple Inc.", { type: "Common Stock" }),
        makeSearchResult("AAPL", "Apple Inc.", { exchange: "BMV", type: "Common Stock" }),
        makeSearchResult("APLE", "Apple Hospitality REIT, Inc.", { exchange: "NYSE", type: "Common Stock" }),
        makeSearchResult("BRK.B", "Berkshire Hathaway Inc. Class B", { exchange: "NYSE", type: "Common Stock", searchAliases: ["BRK.B", "BRK B", "BRKB"] }),
        makeSearchResult("F", "Ford Motor Company", { exchange: "NYSE", type: "Common Stock" }),
        makeSearchResult("7203", "Toyota Motor Corporation", { exchange: "TSE", type: "Common Stock" }),
        makeSearchResult("^GSPC", "S&P 500", { exchange: "SNP", type: "INDEX", searchAliases: ["SPX", "SPX Index"] }),
        ibovespa,
        makeSearchResult("BOVA11", "iShares Ibovespa Fundo de Indice", { exchange: "B3", type: "ETF" }),
        makeSearchResult("IBOV11", "IBOV11 Fund", { exchange: "B3", type: "Common Stock" }),
        makeSearchResult("SPY", "SPDR S&P 500 ETF Trust", { exchange: "ARCA", type: "ETF" }),
      ];
      const order = (query: string) => build(query, results).map((candidate) => `${candidate.label}:${candidate.exchangeLabel}`);
      expect(order("AAPL")).toEqual(["AAPL:NASDAQ", "AAPL:BMV"]);
      expect(order("apple")).toEqual(["AAPL:NASDAQ", "AAPL:BMV", "APLE:NYSE"]);
      expect(order("BOVA11")).toEqual(["BOVA11:B3"]);
      expect(order("ibovespa")).toEqual(["^BVSP:B3", "BOVA11:B3"]);
      expect(order("IBO")).toEqual(["IBOV11:B3", "^BVSP:B3", "BOVA11:B3", "BRK.B:NYSE"]);
      expect(order("BRK.B")).toEqual(["BRK.B:NYSE"]);
      expect(order("BRKB")).toEqual(["BRK.B:NYSE"]);
      expect(order("7203")).toEqual(["7203:TSE"]);
      expect(order("F")).toEqual(["F:NYSE", "IBOV11:B3", "SPY:ARCA", "BOVA11:B3"]);
      expect(order("S&P 500")).toEqual(["^GSPC:SNP", "SPY:ARCA"]);
    });
  });

  test("a pair named on its currency venue opens the pair search lists there", async () => {
    for (const [query, symbol] of [["EURUSD:CCY", "EURUSD=X"], ["EURUSD:FX", "EURUSD=X"], ["USDJPY:FX", "JPY=X"], ["EURGBP:CCY", "EURGBP=X"]]) {
      const dataProvider = makeDataProvider([
        makeSearchResult(symbol!, "Currency Pair", { exchange: "CCY", type: "CURRENCY" }),
        makeSearchResult(query!.split(":")[0]!, "Lookalike Fund", { exchange: "LSE", type: "ETF" }),
      ]);
      expect(await resolveTickerSearch({ query, activeTicker: null, tickers: new Map(), dataProvider }), query)
        .toMatchObject({ kind: "provider", symbol, result: { exchange: "CCY" } });
    }
  });

  test("retains the quote currency of FX catalogue rows and reuses saved qualified futures", async () => {
    for (const symbol of ["JPY=X", "USDJPY=X", "USD/JPY", "EUR/JPY"]) {
      expect(await resolveTickerSearch({
        query: symbol, activeTicker: null, tickers: new Map(),
        dataProvider: makeDataProvider([makeSearchResult(symbol, "Currency Pair", { type: "Physical Currency" })]),
      })).toMatchObject({ kind: "provider", result: { symbol, currency: "JPY" } });
    }
    const future = createTestTicker("ES=F:CME", "S&P 500 Futures", { exchange: "CME", assetCategory: "FUTURE" });
    for (const query of ["ES=F", "ES=F:CME"]) {
      expect(await resolveTickerSearch({
        query, activeTicker: null, tickers: new Map([[future.metadata.ticker, future]]),
        dataProvider: createTestDataProvider({ search: async () => { throw new Error("saved future should resolve locally"); } }),
      })).toMatchObject({ kind: "local", symbol: "ES=F:CME" });
    }
    expect(findExactTickerSearchMatch([{ label: "ES=F:CME" }], "ES=F:NYMEX")).toBeNull();
  });

  test("a futures board code finds its future first where no security uses the code, and right after the security otherwise", async () => {
    const asked: string[] = [];
    const dataProvider = createTestDataProvider({
      search: async (query) => {
        asked.push(query);
        if (query.endsWith("=F")) return [makeSearchResult(query, `${query} future`, { exchange: "NYM", type: "FUTURE" })];
        if (query === "TTF") return [makeSearchResult("TTFL", "Trident Texofab Ltd.", { exchange: "BSE", type: "Common Stock" })];
        return ["AMEX", "TSX", "NEO", "IEX"].map((exchange) => makeSearchResult("NG", "NovaGold Resources Inc.", { exchange, type: "Common Stock" }));
      },
    });
    const search = (query: string) => searchTickerCandidates({ query, tickers: new Map(), dataProvider });
    expect((await search("TTF")).map((item) => item.symbol)).toEqual(["TTF=F", "TTFL"]);
    expect(asked).toEqual(expect.arrayContaining(["TTF", "TTF=F"]));
    expect((await search("NG")).map((item) => `${item.symbol} ${item.result?.exchange}`).slice(0, 3)).toEqual(["NG AMEX", "NG=F NYM", "NG TSX"]);
    // Typed alone, TTF opens the future.
    expect(await resolveTickerSearch({ query: "ttf", activeTicker: null, tickers: new Map(), dataProvider })).toMatchObject({ kind: "provider", symbol: "TTF=F" });
  });

  test("a listing's old name and symbol lead to the one it trades as now, saying what it was, without the stale row", async () => {
    // Search on 7 Nov 2026: "eletrobras" listed nothing, and "AXIA3" listed a stale ELET3 B3 row under the new name.
    const dataProvider = createTestDataProvider({
      search: async (query) => query === "AXIA3"
        ? [makeSearchResult("AXIA3", "AXIA Energia S.A.", { exchange: "B3", type: "EQUITY" })]
        : query.startsWith("ELET3") ? [makeSearchResult("ELET3", "AXIA Energia S.A.", { exchange: "B3", type: "EQUITY" })] : [],
    });
    for (const query of ["eletrobras", "ELET3", "ELET3.SA"]) {
      const candidates = await searchTickerCandidates({ query, tickers: new Map(), dataProvider });
      expect(candidates.map((item) => `${item.symbol}:${item.result?.exchange}`), query).toEqual(["AXIA3:B3"]);
      expect(candidates[0]!.result?.formerName).toBe("Eletrobras (ELET3)");
    }
    // A preferred class converted into the common shares leads there, and says when.
    const converted = await searchTickerCandidates({ query: "ELET6", tickers: new Map(), dataProvider });
    expect(converted.map((item) => `${item.symbol}:${item.result?.exchange}`)).toEqual(["AXIA3:B3"]);
    expect(converted[0]!.result?.formerName).toBe("Eletrobras (ELET6, converted 5 Jun 2026)");
  });

  test("a trailing class code keeps that class and also asks for its market spelling", async () => {
    const asked: string[] = [];
    const dataProvider = createTestDataProvider({
      search: async (query) => {
        asked.push(query);
        if (query === "ES=F") return [makeSearchResult("ES=F", "E-Mini S&P 500 Dec 26", { exchange: "CME", type: "FUTURE" })];
        return [
          makeSearchResult("ES", "Eversource Energy", { exchange: "NYSE", type: "Common Stock" }),
          makeSearchResult("ESR=F", "Euro Short-Term Rate Futures", { exchange: "CME", type: "FUTURE" }),
        ];
      },
    });
    const candidates = await searchTickerCandidates({ query: "ES FUT", tickers: new Map(), dataProvider, includeOptionContracts: false });
    expect(asked).toContain("ES=F");
    expect(asked).not.toContain("ES FUT");
    expect(candidates.map((item) => item.symbol).sort()).toEqual(["ES=F", "ESR=F"]);

    // The word ranking alone puts coins named "... BTC USD" ahead of BTC-USD.
    // CRYP keeps coins, and CUR keeps them too.
    const coinResults = [
      makeSearchResult("PBTC-USD", "pTokens BTC USD", { exchange: "CCC", type: "CRYPTOCURRENCY" }),
      makeSearchResult("BTC", "Grayscale Bitcoin Mini Trust ETF", { exchange: "ARCA", type: "ETF" }),
      makeSearchResult("BTC-USD", "Bitcoin USD", { exchange: "CCC", type: "CRYPTOCURRENCY" }),
    ];
    for (const query of ["BTC CRYP", "BTC CUR"]) {
      expect(buildTickerSearchCandidates({ query, tickers: new Map(), providerResults: coinResults })
        .map((item) => item.symbol)).toEqual(["BTC-USD", "PBTC-USD"]);
    }
    expect(buildTickerSearchCandidates({
      query: "EUR CRYP",
      tickers: new Map(),
      providerResults: [makeSearchResult("EURUSD=X", "EUR/USD", { type: "CURRENCY" })],
    })).toEqual([]);

    asked.length = 0;
    await searchTickerCandidates({
      query: "BTC CRYP",
      tickers: new Map(),
      dataProvider: createTestDataProvider({ search: async (query) => { asked.push(query); return []; } }),
    });
    expect(asked).toContain("BTC-USD");
    expect(asked).not.toContain("BTC CRYP");
  });

  test.each(["CL", "ES", "GC", "NG", "SI"])("%s keeps the stock first and the exact future above prefix matches", async (root) => {
    const future = `${root}=F`;
    const verified: string[] = [];
    let listed = false;
    const dataProvider = createTestDataProvider({
      search: async (query) => query === future ? listed ? [makeSearchResult(future, `${root} continuous`, { exchange: "CME", type: "FUTURE" })] : [] : [
        makeSearchResult(root, `${root} stock`, { exchange: "NYSE" }),
        ...Array.from({ length: 26 }, (_, index) => makeSearchResult(`${root}${index}`, `${root} prefix ${index}`)),
      ],
      getQuote: async (symbol) => {
        verified.push(symbol);
        return createTestQuote({ symbol, name: `${root} continuous`, exchangeName: "CME", instrumentType: "FUTURE" });
      },
    });
    const lookup = (query: string) => searchTickerCandidates({ query, tickers: new Map(), dataProvider, includeOptionContracts: false, totalLimit: 2 });
    for (listed of [false, true]) {
      expect((await lookup(root)).map((row) => row.symbol)).toEqual([root, future]);
      expect((await lookup(`${root} FUT`)).map((row) => row.symbol)).toEqual([future]);
    }
    expect(verified).toEqual([future, future]);
  });

  test("a name ending in Fund keeps every fund, and ETF only exchange-traded ones", () => {
    // Full fund names end in "Fund" whether or not they trade on an exchange.
    const providerResults = [
      makeSearchResult("XLK", "Technology Select Sector SPDR Fund", { exchange: "ARCA", type: "ETF" }),
      makeSearchResult("VWELX", "Vanguard Wellington Fund Investor Shares", { exchange: "NASDAQ", type: "Mutual Fund" }),
      makeSearchResult("PDI", "PIMCO Dynamic Income Fund", { exchange: "NYSE", type: "Closed-end Fund" }),
      makeSearchResult("FUNDX", "Fund Holdings Inc", { exchange: "NYSE", type: "Common Stock" }),
    ];
    const symbols = (query: string) => buildTickerSearchCandidates({ query, tickers: new Map(), providerResults })
      .map((item) => item.symbol).sort();
    expect(symbols("Technology Select Sector SPDR Fund")).toEqual(["XLK"]);
    expect(symbols("Fund FUND")).toEqual(["PDI", "VWELX", "XLK"]);
    expect(symbols("Fund ETF")).toEqual(["XLK"]);
  });

  test("words before ETF also ask the whole query, whose funds of that kind lead in the server's order", async () => {
    const asked: string[] = [];
    const fund = (symbol: string, name: string, exchange: string, keyword?: string) => makeSearchResult(symbol, name, {
      exchange, type: "ETF", ...(keyword ? { searchKeywords: [keyword] } : {}),
    });
    // The whole query answers slower than the name: its rows still lead.
    const dataProvider = createTestDataProvider({
      search: async (query) => {
        asked.push(query);
        if (query === "spot bitcoin ETF") {
          await Bun.sleep(5);
          return [
            fund("IBIT", "iShares Bitcoin Trust ETF", "NASDAQ", "spot bitcoin etf"),
            fund("FBTC", "Fidelity Wise Origin Bitcoin Fund", "BATS", "spot bitcoin etf"),
            fund("3042", "ChinaAMC Bitcoin ETF (HKD counter)", "HKEX", "spot bitcoin etf"),
            fund("BTCK", "Spot Bitcoin", "ARCA"),
          ];
        }
        return [fund("BTCK", "Spot Bitcoin", "ARCA"), makeSearchResult("SPOT", "Spotify Technology", { exchange: "NYSE" })];
      },
    });
    const candidates = await searchTickerCandidates({
      query: "spot bitcoin ETF", tickers: new Map(), dataProvider, includeOptionContracts: false, totalLimit: 10,
    });
    expect(asked[0]).toBe("spot bitcoin ETF");
    expect(asked).toContain("spot bitcoin");
    // The funds of the words before ETF are the whole query's answer: asked once, not again as a theme.
    expect(asked.filter((query) => query.toLowerCase() === "spot bitcoin etf")).toHaveLength(1);
    expect(candidates.map((item) => item.symbol)).toEqual(["IBIT", "FBTC", "3042", "BTCK"]);

    // A symbol before ETF still finds itself first; a code with no words before it asks nothing whole.
    asked.length = 0;
    await searchTickerCandidates({ query: "ES FUT", tickers: new Map(), dataProvider, includeOptionContracts: false });
    expect(asked).not.toContain("ES FUT");
  });

  test.each(["ETF", "FUND"])("untagged whole-query rows cannot reorder exact IBIT listings with %s", async (suffix) => {
    const fund = (symbol: string, exchange: string) => makeSearchResult(symbol, "iShares Bitcoin Trust ETF", { exchange, type: "ETF" });
    const primary = fund("IBIT", "NASDAQ");
    const foreign = fund("IBIT", "ASX");
    const dataProvider = createTestDataProvider({
      search: async (query) => query.toUpperCase() === `IBIT ${suffix}`
        ? [fund("IBIT.XA", "CXA"), foreign]
        : [primary, foreign, fund("IBIT", "NEO")],
    });
    const found = await searchTickerCandidates({ query: `ibit ${suffix}`, tickers: new Map(), dataProvider, totalLimit: 20 });
    expect(found[0]?.result).toMatchObject({ symbol: "IBIT", exchange: "NASDAQ" });
    expect(found.filter((item) => item.symbol === "IBIT").map((item) => item.exchangeLabel)).toEqual(["NASDAQ", "ASX", "NEO"]);
  });

  test.each([['spy', 'ARCA', 'YSPY'], ['QQQ', 'NASDAQ', 'TQQY'], ['QQQ', 'NASDAQ', 'QBIG']])(
    "loose %s ETF matches such as %s %s follow its exact listing", async (symbol, exchange, other) => {
      const dataProvider = createTestDataProvider({ search: async (query) => query.toLowerCase().endsWith(" etf")
        ? [makeSearchResult(other, `${symbol} ETF strategy`, { exchange: "NASDAQ", type: "ETF" })]
        : [makeSearchResult(symbol.toUpperCase(), `${symbol} fund`, { exchange, type: "ETF" })],
      });
      const found = await searchTickerCandidates({ query: `${symbol} ETF`, tickers: new Map(), dataProvider });
      expect(found[0]?.result).toMatchObject({ symbol: symbol.toUpperCase(), exchange });
    },
  );

  test("resolves catalogue omissions through a quote for the exact market symbol only", async () => {
    const lookalike = makeSearchResult("ESF", "Eurotech", { exchange: "MTA" });
    const quoteCalls: string[] = [];
    const dataProvider = createTestDataProvider({
      search: async () => [lookalike],
      getQuote: async (symbol) => {
        quoteCalls.push(symbol);
        return {
          symbol, providerId: "market-data", name: "S&P 500 Futures", price: 6000,
          currency: "USD", lastUpdated: Date.now(), change: 10, changePercent: 0.1,
          exchangeName: "CME",
        };
      },
    });
    const candidates = await searchTickerCandidates({ query: "ES=F", tickers: new Map(), dataProvider });
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ symbol: "ES=F", instrumentClass: "derivative", result: { currency: "USD", exchange: "CME", type: "FUTURE" } });
    expect(quoteCalls).toEqual(["ES=F"]);

    for (const invalidQuote of [
      { symbol: "ESF", price: 6000 },
      { symbol: "ES=F", price: NaN },
      { symbol: "ES=F", price: 0 },
    ]) {
      expect(await resolveTickerSearch({
        query: "ES=F", activeTicker: null, tickers: new Map(),
        dataProvider: createTestDataProvider({
          search: async () => [lookalike],
          getQuote: async () => ({ ...invalidQuote, currency: "USD", lastUpdated: Date.now(), change: 0, changePercent: 0 }),
        }),
      })).toBeNull();
    }
  });

  test("a suffixed listing search does not carry resolves through its own quote, as quote reads it", async () => {
    const quote = (symbol: string, overrides: Record<string, unknown> = {}) => ({
      symbol, name: "CEZ, a. s.", listingExchangeName: "PSE", currency: "CZK", price: 1365, instrumentType: "EQUITY",
      lastUpdated: 1, change: 0, changePercent: 0, ...overrides,
    });
    const resolve = (query: string, answer: ReturnType<typeof quote>) => resolveTickerSearch({ query, activeTicker: null, tickers: new Map(),
      dataProvider: createTestDataProvider({ search: async () => [], getQuote: async () => answer }) });
    // The quote comes with it, so the add row does not ask for it again.
    expect(await resolve("CEZ.PR", quote("CEZ.PR"))).toMatchObject({
      kind: "provider", symbol: "CEZ.PR", result: { symbol: "CEZ.PR", exchange: "PSE", currency: "CZK", name: "CEZ, a. s.", type: "EQUITY" },
      quote: { symbol: "CEZ.PR", price: 1365 },
    });
    // The quote has to answer for that key, price it, and sit on a venue the suffix belongs to.
    expect(await resolve("CEZ.PR", quote("CEZ"))).toBeNull();
    expect(await resolve("CEZ.PR", quote("CEZ.PR", { price: 0 }))).toBeNull();
    expect(await resolve("OMV.VI", quote("OMV.VI", { listingExchangeName: "LSE" }))).toBeNull();
    // A bare symbol is search's to resolve; its quote is never read as a listing.
    expect(await resolve("CEZ", quote("CEZ"))).toBeNull();
  });

  test("a failed spelling keeps its cause and usable rows, while an optional miss cannot invalidate an empty answer", async () => {
    const timeout = new OperationTimeoutError("deadline");
    const busy = new ProviderBusyError("busy", { cause: timeout });
    const lookup = (search: DataProvider["search"], onIncomplete?: (cause: Error) => void) =>
      searchTickerCandidates({ query: "ZXQB", tickers: new Map(), dataProvider: createTestDataProvider({ search }), onIncomplete });
    const failures: Error[] = [];
    const report = (error: Error) => { failures.push(error); };
    for (const error of [timeout, busy, new Error("unknown")]) {
      await expect(lookup(async query => {
        if (query === "ZXQB") throw error;
        return [];
      }, report)).rejects.toBe(error);
    }
    for (const miss of [createProviderMiss("missing", undefined, { notFound: true }), createProviderMiss("missing"), new Error("No data found")]) {
      expect(await lookup(async () => { throw miss; }, report)).toEqual([]);
    }
    expect(await lookup(async query => {
      if (query !== "ZXQB") throw timeout;
      return [];
    }, report)).toEqual([]);
    expect(failures).toEqual([]);
    const rows = await lookup(async query => {
      if (query === "ZXQB") throw busy;
      return [makeSearchResult("ZXQ.B")];
    }, report);
    expect(rows[0]?.symbol).toBe("ZXQ.B");
    expect(failures).toEqual([busy]);
  });

  test("another spelling that goes unanswered does not mark the rows the typed text found, but none found is still no miss", async () => {
    const busy = new ProviderBusyError("busy", { cause: new OperationTimeoutError("deadline") });
    const failures: Error[] = [];
    const lookup = (rows: InstrumentSearchResult[]) => searchTickerCandidates({
      query: "ZXR.B", tickers: new Map(), onIncomplete: (error) => failures.push(error),
      dataProvider: createTestDataProvider({ search: async (query) => {
        if (query === "ZXR-B") throw busy;
        return rows;
      } }),
    });
    await expect(lookup([])).rejects.toBe(busy);
    expect((await lookup([makeSearchResult("ZXR.B")]))[0]?.symbol).toBe("ZXR.B");
    expect(failures).toEqual([]);
  });

  test("a caller that cannot show an incomplete answer hears only of a busy or unreachable service, and of neither busy nor slow for a name in another script", async () => {
    const lookup = (query: string, error: Error) => searchTickerCandidates({
      query, tickers: new Map(), dataProvider: createTestDataProvider({ search: async () => { throw error; } }),
    });
    const busy = new ProviderBusyError("busy", { cause: new OperationTimeoutError("deadline") });
    const offline = new DataServiceUnreachableError(new Error("refused"));
    await expect(lookup("ZXQB", busy)).rejects.toBeInstanceOf(ProviderBusyError);
    await expect(lookup("ZXQB", offline)).rejects.toBe(offline);
    await expect(lookup("任天堂", offline)).rejects.toBe(offline);
    expect(await lookup("任天堂", busy)).toEqual([]);
    expect(await lookup("ZXQB", new Error("refused session"))).toEqual([]);
  });

  test("a lookup search was too busy to answer is no miss: it says so, unless a saved ticker or the listing's own quote settles it", async () => {
    const busy = async (): Promise<InstrumentSearchResult[]> => { throw new ProviderBusyError(); };
    const resolve = (query: string, search: () => Promise<InstrumentSearchResult[]>, tickers = new Map<string, TickerRecord>()) => resolveTickerSearch({
      query, activeTicker: null, tickers,
      dataProvider: createTestDataProvider({ search, getQuote: async () => ({ symbol: "CEZ.PR", name: "CEZ, a. s.", listingExchangeName: "PSE",
        currency: "CZK", price: 1365, instrumentType: "EQUITY", lastUpdated: 1, change: 0, changePercent: 0 }) }),
    });
    await expect(resolve("SBLK", busy)).rejects.toBeInstanceOf(ProviderBusyError);
    // Only a search that answered with nothing is a miss.
    expect(await resolve("SBLK", async () => [])).toBeNull();
    const saved = createTestTicker("SBLK", "Star Bulk Carriers", { exchange: "NASDAQ" });
    expect(await resolve("SBLK", busy, new Map([["SBLK", saved]]))).toMatchObject({ kind: "local", ticker: saved });
    // The busy literal lookup does not cut the fallbacks short.
    expect(await resolve("CEZ.PR", busy)).toMatchObject({ kind: "provider", symbol: "CEZ.PR", result: { exchange: "PSE" } });
  });

  test("a suffixed listing whose quote never answers reads as unmatched, without waiting on it", async () => {
    jest.useFakeTimers();
    try {
      let asked!: () => void;
      const quoteAsked = new Promise<void>((resolve) => { asked = resolve; });
      const resolved = resolveTickerSearch({ query: "CEZ.PR", activeTicker: null, tickers: new Map(),
        dataProvider: createTestDataProvider({ search: async () => [], getQuote: () => { asked(); return new Promise(() => {}); } }) });
      await quoteAsked;
      jest.advanceTimersByTime(5_000);
      expect(await resolved).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  test("resolves explicit venues ahead of punctuation lookalikes and saved foreign listings", async () => {
    const tickers = new Map([["VOD", createTestTicker("VOD", "Vodafone ADR", { exchange: "NASDAQ" })]]);
    const dataProvider = makeDataProvider([
      makeSearchResult("VODL", "Vodafone", { exchange: "CBOE" }),
      makeSearchResult("VOD", "Vodacom", { exchange: "JSE" }),
      makeSearchResult("VOD", "Vodafone", { exchange: "LSE" }),
    ]);
    for (const query of ["VOD.L", "VOD:XLON"]) {
      const results = await searchTickerCandidates({ query, tickers, dataProvider });
      expect(results[0]).toMatchObject({ symbol: "VOD", exchangeLabel: "LSE" });
      expect(findExactTickerSearchMatch(results, query)?.exchangeLabel).toBe("LSE");
      expect(await resolveTickerSearch({ query, activeTicker: null, tickers, dataProvider }))
        .toMatchObject({ kind: "provider", result: { symbol: "VOD", exchange: "LSE" } });
    }
    expect(findExactTickerSearchMatch([{ label: "VODL", right: "CBOE" }], "VOD.L")).toBeNull();
  });

  test("respects provider suffixes in Europe and numeric Asian listings", async () => {
    for (const [query, symbol, exchange] of [
      ["SAP.DE", "SAP", "XETRA"], ["AIR.PA", "AIR", "PAR"],
      ["ASML.AS", "ASML", "AMS"], ["7203.T", "7203", "JPX"], ["0700.HK", "700", "HKG"],
    ]) {
      const results = await searchTickerCandidates({
        query: query!, tickers: new Map(),
        dataProvider: makeDataProvider([makeSearchResult(symbol!, "Issuer", { exchange: exchange! })]),
      });
      expect(findExactTickerSearchMatch(results, query!)?.symbol).toBe(symbol!);
    }
  });

  test("a venue code after the dot resolves like the listing suffix once the literal symbol finds nothing", async () => {
    const queried: string[] = [];
    const dataProvider = createTestDataProvider({
      id: "test",
      search: async (query: string) => {
        queried.push(query);
        if (query === "TTALO.HE") return [makeSearchResult("TTALO", "Terveystalo Oyj", { exchange: "HEL", currency: "EUR" })];
        if (query === "ABC.LON") return [makeSearchResult("ABC.LON", "Literal Co")];
        return [];
      },
    });
    const resolve = (query: string) => resolveTickerSearch({ query, activeTicker: null, tickers: new Map(), dataProvider });

    for (const query of ["TTALO.HEL", "TTALO.XHEL"]) {
      expect(await resolve(query)).toMatchObject({ kind: "provider", symbol: "TTALO", result: { exchange: "HEL", currency: "EUR" } });
    }
    // A literal match wins; the rewrite is only a fallback.
    queried.length = 0;
    expect(await resolve("ABC.LON")).toMatchObject({ symbol: "ABC.LON" });
    expect(queried.filter((query) => query === "ABC.L" || query === "ABC:LON")).toEqual([]);
  });

  test("uses provider metadata to keep stale saved tickers intuitive in search results", async () => {
    const tickers = new Map<string, TickerRecord>([["AAPL", createTestTicker("AAPL", "AAPL")]]);
    const results = await searchTickerCandidates({
      query: "apple",
      tickers,
      dataProvider: makeDataProvider([
        makeSearchResult("AAPL", "Apple Inc"),
        makeSearchResult("APLE", "Apple Hospitality REIT, Inc."),
      ]),
    });

    expect(results.map((item) => item.id)).toEqual(["goto:AAPL", "search:APLE:NASDAQ:TEST"]);
    expect(results[0]).toMatchObject({
      id: "goto:AAPL",
      detail: "Apple Inc",
      category: "Saved",
    });
    expect(findExactTickerSearchMatch(results, "AAPL")?.id).toBe("goto:AAPL");
  });

  test("enriches duplicate provider symbols from the saved listing's exchange", () => {
    const results = buildTickerSearchCandidates({
      query: "Apple NASDAQ",
      tickers: new Map<string, TickerRecord>([
        ["APC", createTestTicker("APC", "Apple Inc.", { exchange: "XETRA", assetCategory: "STK" })],
        ["AAPL", createTestTicker("AAPL", "Apple Inc.", { exchange: "NASDAQ", assetCategory: "STK" })],
      ]),
      providerResults: [
        makeSearchResult("APC", "Apple Inc.", { exchange: "XETRA" }),
        makeSearchResult("AAPL", "Apple Inc. CEDEAR", {
          exchange: "BYMA",
          primaryExchange: "BYMA",
          currency: "ARS",
        }),
        makeSearchResult("AAPL", "Apple Inc.", {
          exchange: "SMART",
          brokerContract: {
            brokerId: "test",
            symbol: "AAPL",
            exchange: "NASDAQ",
          },
        }),
      ],
    });

    expect(results[0]).toMatchObject({
      id: "goto:AAPL",
      right: "NASDAQ",
      exchangeLabel: "NASDAQ",
    });
  });

  test("does not apply a conflicting provider primary exchange to a saved listing", () => {
    const results = buildTickerSearchCandidates({
      query: "Apple BUE",
      tickers: new Map<string, TickerRecord>([[
        "AAPL",
        createTestTicker("AAPL", "Apple Inc.", { exchange: "NASDAQ", assetCategory: "STK" }),
      ]]),
      providerResults: [
        makeSearchResult("AAPL", "Apple Inc.", {
          exchange: "SMART",
          primaryExchange: "BUE",
        }),
        makeSearchResult("AAPLC.BA", "Apple Inc.", { exchange: "BUE" }),
      ],
    });

    expect(results.find((item) => item.id === "goto:AAPL")?.primaryExchangeLabel).toBeUndefined();
    expect(results.find((item) => item.kind === "search" && item.symbol === "AAPL")?.primaryExchangeLabel).toBe("BUE");
  });

  test("a saved listing keeps its own venue and type when only another venue's line matches", () => {
    const results = buildTickerSearchCandidates({
      query: "Microsoft",
      tickers: new Map([["MSFT", createTestTicker("MSFT", "Microsoft Corporation", { exchange: "NASDAQ", assetCategory: "STK" })]]),
      providerResults: [makeSearchResult("MSFT", "Microsoft Corporation", {
        exchange: "BYMA", primaryExchange: "BYMA", currency: "ARS", type: "Depositary Receipt",
      })],
    });
    const saved = results.find((item) => item.id === "goto:MSFT")!;
    // Selecting it must not bind the BYMA receipt, and the row must not say so.
    expect(saved.result).toBeUndefined();
    expect(saved).toMatchObject({ right: "NASDAQ", instrumentType: "STK" });
  });

  for (const savedSymbol of ["SHOP", "SHOP:XNAS"]) {
    test(`saved ${savedSymbol} deduplicates venue aliases while retaining the unsaved TSX listing`, () => {
      const results = buildTickerSearchCandidates({
        query: "Shopify",
        tickers: new Map([[savedSymbol, createTestTicker(savedSymbol, "Shopify Inc.", { exchange: "NASDAQ" })]]),
        providerResults: [
          makeSearchResult("SHOP", "Shopify Inc.", { exchange: "XNAS", currency: "USD" }),
          makeSearchResult("SHOP", "Shopify Inc.", { exchange: "NASDAQ", currency: "USD" }),
          makeSearchResult("SHOP", "Shopify Inc.", { exchange: "TSX", currency: "CAD" }),
          makeSearchResult("SHOP", "Shopify Inc.", { exchange: "SMART", primaryExchange: "XTSE", currency: "CAD" }),
        ],
      });
      expect(results).toHaveLength(2);
      expect(results.find((item) => item.kind === "ticker")?.id).toBe(`goto:${savedSymbol}`);
      const foreign = results.find((item) => item.kind === "search")!;
      expect(foreign.saved).toBe(false);
      expect(foreign.category).not.toBe("Saved");
      expect(foreign.result?.currency).toBe("CAD");
    });
  }

  test("a saved second listing keeps its venue's place among the issuer's listings", () => {
    const venues = ["NYSE", "XETRA", "XSTU", "FWB2", "VIE", "SWX", "MUNICH", "HANOVER", "BUD"];
    const results = buildTickerSearchCandidates({
      query: "SAP",
      tickers: new Map([
        ["SAP", createTestTicker("SAP", "SAP SE", { exchange: "NYSE", assetCategory: "EQUITY" })],
        ["SAP:XETR", createTestTicker("SAP:XETR", "SAP SE", { exchange: "XETRA", assetCategory: "Common Stock" })],
      ]),
      providerResults: venues.map((exchange) => makeSearchResult("SAP", "SAP SE", { exchange, type: "Common Stock" })),
    });

    expect(results.slice(0, 3).map((item) => [item.label, item.exchangeLabel, item.kind])).toEqual([
      ["SAP", "NYSE", "ticker"],
      ["SAP:XETR", "XETRA", "ticker"],
      ["SAP", "XSTU", "search"],
    ]);
  });

  test("uses provider ordering to prefer the canonical saved listing for company-name queries", () => {
    const tickers = new Map<string, TickerRecord>([
      ["APC", createTestTicker("APC", "Apple Inc.", {
        exchange: "XETRA",
        currency: "EUR",
        assetCategory: "STK",
      })],
      ["AAPL", createTestTicker("AAPL", "Apple Inc.", {
        exchange: "NASDAQ",
        currency: "USD",
        assetCategory: "STK",
      })],
    ]);

    const results = buildTickerSearchCandidates({
      query: "Apple",
      tickers,
      providerResults: [
        makeSearchResult("AAPL", "Apple Inc.", {
          exchange: "NASDAQ",
          primaryExchange: "NASDAQ",
          currency: "USD",
        }),
        makeSearchResult("APC", "Apple Inc.", {
          exchange: "XETRA",
          primaryExchange: "XETRA",
          currency: "EUR",
        }),
      ],
    });

    expect(results.slice(0, 2).map((item) => item.id)).toEqual([
      "goto:AAPL",
      "goto:APC",
    ]);
    expect(results.slice(0, 2).map((item) => item.category)).toEqual([
      "Saved",
      "Saved",
    ]);
  });

  test("keeps explicit symbol, exchange, and asset-class intent ahead of provider ordering", () => {
    const tickers = new Map<string, TickerRecord>([
      ["APC", createTestTicker("APC", "Apple Inc.", {
        exchange: "XETRA",
        currency: "EUR",
        assetCategory: "STK",
      })],
      ["AAPL", createTestTicker("AAPL", "Apple Inc.", {
        exchange: "NASDAQ",
        currency: "USD",
        assetCategory: "STK",
      })],
    ]);
    const providerResults = [
      makeSearchResult("AAPL", "Apple Inc.", { exchange: "NASDAQ" }),
      makeSearchResult("APC", "Apple Inc.", { exchange: "XETRA", currency: "EUR" }),
      makeSearchResult("APLY", "Yield Strategy Linked to Apple ETF", { exchange: "NYSE Arca", type: "ETF" }),
      makeSearchResult("APP", "AppLovin Corporation", { exchange: "NASDAQ" }),
    ];
    const firstSymbolFor = (query: string) => buildTickerSearchCandidates({
      query,
      tickers,
      providerResults,
    })[0]?.symbol;

    expect(firstSymbolFor("APC")).toBe("APC");
    expect(firstSymbolFor("APP")).toBe("APP");
    expect(firstSymbolFor("Apple XETRA")).toBe("APC");
    expect(firstSymbolFor("Apple NASDAQ")).toBe("AAPL");
    expect(firstSymbolFor("Apple ETF")).toBe("APLY");
  });

  test("uses provider ordering without assuming the canonical listing is on a US exchange", () => {
    const results = buildTickerSearchCandidates({
      query: "Toyota",
      tickers: new Map<string, TickerRecord>([[
        "TM",
        createTestTicker("TM", "Toyota Motor Corporation", {
          exchange: "NYSE",
          currency: "USD",
          assetCategory: "STK",
        }),
      ]]),
      providerResults: [
        makeSearchResult("7203", "Toyota Motor Corp", {
          exchange: "Tokyo Stock Exchange",
          primaryExchange: "Tokyo Stock Exchange",
          currency: "JPY",
        }),
        makeSearchResult("TM", "Toyota Motor Corporation", {
          exchange: "NYSE",
          primaryExchange: "NYSE",
          currency: "USD",
        }),
        makeSearchResult("TOYOTA80.BK", "TOYOTA80 DR", {
          exchange: "SET",
          currency: "THB",
        }),
      ],
    });

    expect(results.slice(0, 2).map((item) => [item.symbol, item.category])).toEqual([
      ["7203", "Primary Listing"],
      ["TM", "Saved"],
    ]);
  });

  test("does not let provider order or an accidental symbol prefix overwhelm a closer company match", () => {
    const results = buildTickerSearchCandidates({
      query: "Apple",
      tickers: new Map<string, TickerRecord>(),
      providerResults: [
        makeSearchResult("APLE", "Apple Hospitality REIT, Inc.", { exchange: "NYSE" }),
        makeSearchResult("AAPL", "Apple Inc.", { exchange: "NASDAQ" }),
        makeSearchResult("APPLE80.BK", "APPLE80 DR", { exchange: "SET", currency: "THB" }),
      ],
    });

    expect(results[0]?.symbol).toBe("AAPL");
    expect(results.some((item) => item.symbol === "APPLE80.BK")).toBe(true);
  });

  test("orders companies matched by name alone by provider popularity, not name length", () => {
    const rank = (query: string, providerResults: InstrumentSearchResult[]) => buildTickerSearchCandidates({
      query,
      tickers: new Map<string, TickerRecord>(),
      providerResults,
    }).map((item) => item.symbol);

    expect(rank("Siemens", [
      makeSearchResult("SIE", "Siemens Aktiengesellschaft", { exchange: "XETRA" }),
      makeSearchResult("SHL", "Siemens Healthineers AG", { exchange: "XETRA", type: "Common Stock" }),
    ])).toEqual(["SIE", "SHL"]);
    // Accented names stay whole words, so the unaccented query still matches them.
    expect(rank("nestle", [
      makeSearchResult("NESTLEIND", "Nestle India Ltd.", { exchange: "NSE" }),
      makeSearchResult("NESN", "Nestlé S.A.", { exchange: "SWX" }),
    ])).toEqual(["NESN", "NESTLEIND"]);
  });

  describe("trade-name aliases", () => {
    const build = (query: string, providerResults: InstrumentSearchResult[]) => buildTickerSearchCandidates({
      query,
      tickers: new Map<string, TickerRecord>(),
      providerResults,
      totalLimit: 10,
    }).map((item) => `${item.symbol}:${item.exchangeLabel}`);

    test("a row filed under a trade name matches it and leads; without the alias its legal name is dropped", () => {
      const home = makeSearchResult("2222", "Saudi Arabian Oil Co.", { exchange: "TADAWUL", type: "Common Stock" });
      const subsidiary = makeSearchResult("2223", "Saudi Aramco Base Oil Company", { exchange: "TADAWUL", type: "Common Stock" });
      expect(build("Aramco", [subsidiary, { ...home, searchAliases: ["Aramco", "Saudi Aramco"] }]))
        .toEqual(["2222:TADAWUL", "2223:TADAWUL"]);
      // Older servers send no aliases: only the namesake subsidiary matches.
      expect(build("Aramco", [subsidiary, home])).toEqual(["2223:TADAWUL"]);
    });

    test("rows sharing a trade name keep the server's order, ahead of lookalike names", () => {
      const alphabet = (symbol: string, share: string) => makeSearchResult(symbol, `Alphabet Inc. Class ${share} Common Stock`,
        { searchAliases: ["Google"] });
      const rows = [
        alphabet("GOOGL", "A"),
        alphabet("GOOG", "C"),
        makeSearchResult("GOOGL", "Google Inc.", { exchange: "BYMA", type: "Depositary Receipt" }),
      ];
      expect(build("Google", rows)).toEqual(["GOOGL:NASDAQ", "GOOG:NASDAQ", "GOOGL:BYMA"]);
    });

    test("companies the server sent for a name being typed keep its order, largest first, ahead of the ticker that is the word", () => {
      // The service's answer to "micro": Microsoft, Micron and Microchip marked with the word, then Micro Leasing in Bangkok.
      const named = (symbol: string, name: string) => makeSearchResult(symbol, name, { type: "Common Stock", searchAliases: ["micro"] });
      const rows = [
        named("MSFT", "Microsoft Corporation Common Stock"),
        named("MU", "Micron Technology Inc."),
        named("MCHP", "Microchip Technology Inc."),
        makeSearchResult("MICRO", "Micro Leasing Public Company Limited", { exchange: "SET", type: "Common Stock", currency: "THB" }),
        makeSearchResult("IAUM", "iShares Gold Trust Micro", { exchange: "ARCA", type: "ETF" }),
      ];
      expect(build("micro", rows).slice(0, 4)).toEqual(["MSFT:NASDAQ", "MU:NASDAQ", "MCHP:NASDAQ", "MICRO:SET"]);
    });

    test("a US ticker that is also a company's short name leads, then that company, then the ticker's other companies before its venue copies", () => {
      const row = (symbol: string, name: string, exchange: string, overrides: Partial<InstrumentSearchResult> = {}) =>
        makeSearchResult(symbol, name, { exchange, type: "Common Stock", ...overrides });
      // The service's answer to "byd": Boyd Gaming's ticker, then BYD Company's lines marked with the word.
      const byd = [
        row("BYD", "Boyd Gaming Corporation", "NYSE"),
        row("002594", "BYD Company Limited", "SZSE", { searchAliases: ["byd"], homeListing: true }),
        row("1211", "BYD Company Limited", "HKEX", { searchAliases: ["byd"] }),
        row("BYD", "Boyd Gaming Corporation", "IEX"),
        row("BYD", "Boyd Group Services Inc.", "TSX"),
        row("BYD", "Boyd Group Services Inc.", "NEO"),
        row("BYD", "Beyond Securities Public Company Limited", "SET"),
      ];
      expect(build("byd", byd)).toEqual([
        "BYD:NYSE", "002594:SZSE", "1211:HKEX", "BYD:TSX", "BYD:SET", "BYD:IEX", "BYD:NEO",
      ]);
      // "hsbc": the receipt in New York, its home in London, then Hong Kong's 0005 before the receipt's copies.
      const hsbc = [
        row("HSBA", "HSBC Holdings plc", "LSE", { searchAliases: ["hsbc"], homeListing: true }),
        row("HSBC", "HSBC Holdings, plc.", "NYSE", { type: "American Depositary Receipt" }),
        row("0005", "HSBC Holdings plc", "HKEX", { searchAliases: ["hsbc"] }),
        row("HSBC", "HSBC Holdings Plc CEDEAR", "BYMA", { type: "Depositary Receipt" }),
        row("HSBC", "HSBC Holdings, plc.", "IEX", { type: "American Depositary Receipt" }),
      ];
      expect(build("hsbc", hsbc).slice(0, 3)).toEqual(["HSBC:NYSE", "HSBA:LSE", "0005:HKEX"]);
      // A name written as one, or a venue typed, asks for something else.
      expect(build("BYD:NYSE", byd)[0]).toBe("BYD:NYSE");
      expect(build("Byd", byd).indexOf("1211:HKEX")).toBeGreaterThan(build("byd", byd).indexOf("1211:HKEX"));
    });

    test("a desk whose market is Hong Kong gets the Hong Kong line of the company a word names first", () => {
      const row = (symbol: string, name: string, exchange: string, overrides: Partial<InstrumentSearchResult> = {}) =>
        makeSearchResult(symbol, name, { exchange, type: "Common Stock", ...overrides });
      const inHongKong = (query: string, rows: InstrumentSearchResult[], homeVenue: string | null = "HKEX") =>
        buildTickerSearchCandidates({ query, tickers: new Map<string, TickerRecord>(), providerResults: rows, totalLimit: 10, homeVenue })
          .map((item) => `${item.symbol}:${item.exchangeLabel}`);
      // The service's answers of 17 Nov 2026: an ETF, an unrelated trust and a receipt under the word.
      const aia = [
        row("AIA", "iShares Asia 50 ETF", "NASDAQ", { type: "ETF" }),
        row("1299", "AIA Group Limited", "HKEX", { searchAliases: ["AIA"], homeListing: true }),
        row("AIA", "Auckland International Airport Limited", "NZX"),
        row("AAGIY", "AIA Group Limited", "PNK", { type: "Depositary Receipt" }),
      ];
      const mtr = [
        row("MTR", "Mesa Royalty Trust", "NYSE", { type: "Trust" }),
        row("0066", "MTR Corporation Limited", "HKEX", { searchAliases: ["MTR"], homeListing: true }),
        row("MTR", "Mothercare plc", "FWB2"),
      ];
      const hsbc = [
        row("HSBA", "HSBC Holdings plc", "LSE", { searchAliases: ["HSBC"], homeListing: true }),
        row("HSBC", "HSBC Holdings, plc.", "NYSE", { type: "American Depositary Receipt" }),
        row("0005", "HSBC Holdings plc", "HKEX", { searchAliases: ["HSBC"] }),
      ];
      expect(inHongKong("AIA", aia)[0]).toBe("1299:HKEX");
      expect(inHongKong("MTR", mtr)[0]).toBe("0066:HKEX");
      expect(inHongKong("HSBC", hsbc).slice(0, 3)).toEqual(["0005:HKEX", "HSBC:NYSE", "HSBA:LSE"]);
      // A desk in New York, or none, keeps the US ticker first; a venue typed asks for that line.
      expect(inHongKong("AIA", aia, "NYSE")[0]).toBe("AIA:NASDAQ");
      expect(inHongKong("AIA", aia, null)[0]).toBe("AIA:NASDAQ");
      expect(inHongKong("AIA:NASDAQ", aia)[0]).toBe("AIA:NASDAQ");
      // A receipt or a line quoting shares listed elsewhere never leads for the market: only the company's own shares.
      expect(inHongKong("AIA", [row("AIA", "iShares Asia 50 ETF", "NASDAQ", { type: "ETF" }),
        row("AAGIY", "AIA Group Limited", "HKEX", { type: "Depositary Receipt", searchAliases: ["AIA"] })])[0]).toBe("AIA:NASDAQ");
    });
  });

  describe("a renamed company's old name", () => {
    const build = (query: string, providerResults: InstrumentSearchResult[]) => buildTickerSearchCandidates({
      query,
      tickers: new Map<string, TickerRecord>(),
      providerResults,
      totalLimit: 10,
    }).map((item) => `${item.symbol}:${item.category}`);
    // The service's answer to "cassava", 2026-10-25: the company's own line first, carrying the old name, then
    // the German lines that still list it so, and a namesake.
    const answer = [
      makeSearchResult("FLNA", "Filana Therapeutics, Inc.", { type: "Common Stock", currency: "USD", searchAliases: ["CASSAVA SCIENCES INC"] }),
      ...[["PX91.MU", "MUNICH", 20010], ["PX91.DU", "XDUS", 20005], ["PX91.SG", "XSTU", 20002], ["PX91.HM", "XHAM", 20001]]
        .map(([symbol, exchange, popularity]) => makeSearchResult(symbol as string, "Cassava Sciences Inc", { exchange: exchange as string, popularity: popularity as number })),
      makeSearchResult("0841", "Asia Cassava Resources Holdings Limited", { exchange: "HKEX", popularity: 20001 }),
    ];

    test("the company's own line leads, its old name matched, and the venues that still list the old name follow it", () => {
      expect(build("cassava", answer)).toEqual([
        "FLNA:Primary Listing", "PX91.MU:Other Listings", "PX91.DU:Other Listings", "PX91.SG:Other Listings", "PX91.HM:Other Listings",
        "0841:Other Listings",
      ]);
      expect(build("Cassava Sciences", answer).slice(0, 2)).toEqual(["FLNA:Primary Listing", "PX91.MU:Other Listings"]);
    });

    test("another company's name still leads its own query, and a row sent without the alias keeps its place", () => {
      expect(build("asia cassava", answer)[0]).toBe("0841:Primary Listing");
      const withoutAlias = answer.map(({ searchAliases: _aliases, ...row }) => row);
      expect(build("cassava", withoutAlias)[0]).toBe("PX91.MU:Primary Listing");
    });
  });

  describe("themes and several words", () => {
    const build = (query: string, providerResults: InstrumentSearchResult[]) => buildTickerSearchCandidates({
      query,
      tickers: new Map<string, TickerRecord>(),
      providerResults,
      totalLimit: 10,
    }).map((item) => `${item.symbol}:${item.category}`);
    const lithium = { searchKeywords: ["lithium"] };
    const rows = [
      makeSearchResult("LAC", "Lithium Americas Corp.", { exchange: "NYSE", type: "EQUITY" }),
      makeSearchResult("ALB", "Albemarle Corporation", { exchange: "NYSE", type: "EQUITY", ...lithium }),
      makeSearchResult("LIT", "Global X Lithium & Battery Tech ETF", { exchange: "ARCA", type: "ETF", ...lithium }),
      makeSearchResult("SQM", "Sociedad Química y Minera de Chile S.A.", { exchange: "NYSE", type: "EQUITY", ...lithium }),
      makeSearchResult("COPX", "Global X Copper Miners ETF", { exchange: "ARCA", type: "ETF" }),
    ];

    test("a company's name lists its listings before the mutual funds named after it", () => {
      const banorte = [
        makeSearchResult("XXINTEAB2P06", "Banorte Multi De Prev 1 Generali Siefore Fund", { exchange: "BMV", type: "MUTUALFUND" }),
        makeSearchResult("XXINTEBB2P09", "Banorte Multi De Prev 2 Generali Siefore Fund", { exchange: "BMV", type: "MUTUALFUND" }),
        makeSearchResult("GFNORTEO", "Grupo Financiero Banorte, S.A.B. de C.V.", { exchange: "BMV", type: "EQUITY" }),
        makeSearchResult("GBOOY", "Grupo Financiero Banorte, S.A.B. de C.V.", { exchange: "OTC", type: "EQUITY" }),
      ];
      expect(build("banorte", banorte)).toEqual([
        "GFNORTEO:Primary Listing", "GBOOY:Other Listings", "XXINTEAB2P06:Funds & Derivatives", "XXINTEBB2P09:Funds & Derivatives",
      ]);
      // A fund that is not named after the company keeps its place.
      expect(build("generali", banorte)[0]).toBe("XXINTEAB2P06:Funds & Derivatives");
      // Another company's listing with the word in its name stays behind the funds.
      const bank = makeSearchResult("SEGBNRT", "Seguros y Pensiones Banorte Generali, S.A. de C.V.", { exchange: "OTC", type: "EQUITY" });
      expect(build("banorte", [...banorte, bank])).toEqual([
        "GFNORTEO:Primary Listing", "GBOOY:Other Listings", "XXINTEAB2P06:Funds & Derivatives", "XXINTEBB2P09:Funds & Derivatives",
        "SEGBNRT:Other Listings",
      ]);
    });

    test("fidelity keeps its funds first: an ETF among them is what the word names", () => {
      // /market/search?q=fidelity on 7 Nov 2026: Fidelity's ETFs and a mutual fund, then FIS on three venues.
      const fidelity = [
        makeSearchResult("FTEC", "Fidelity MSCI Information Technology Index ETF", { exchange: "ARCA", type: "ETF" }),
        makeSearchResult("FDVV", "Fidelity High Dividend ETF", { exchange: "ARCA", type: "ETF" }),
        makeSearchResult("SPHIX", "Fidelity High Income Fund", { exchange: "NASDAQ", type: "Mutual Fund" }),
        makeSearchResult("FIS", "Fidelity National Information Services, Inc.", { exchange: "NYSE", type: "Common Stock" }),
        makeSearchResult("FIS", "Fidelity National Information Services, Inc.", { exchange: "BMV", type: "Common Stock" }),
        makeSearchResult("FNF", "Fidelity National Financial, Inc.", { exchange: "NYSE", type: "Common Stock" }),
      ];
      expect(build("fidelity", fidelity).slice(0, 3)).toEqual([
        "FTEC:Funds & Derivatives", "FDVV:Funds & Derivatives", "SPHIX:Funds & Derivatives",
      ]);
      // Mutual funds alone ahead: FIS and its own lines lead, Fidelity National Financial stays behind the funds.
      expect(build("fidelity", fidelity.slice(2))).toEqual([
        "FIS:Primary Listing", "FIS:Other Listings", "SPHIX:Funds & Derivatives", "FNF:Other Listings",
      ]);
    });

    test("the companies sent with a theme follow its funds, as related, before the names; older servers' rows are dropped", () => {
      expect(build("lithium", rows)).toEqual([
        "LIT:Funds & Derivatives", "ALB:Related", "SQM:Related", "LAC:Primary Listing",
      ]);
      expect(build("lithium etf", rows)).toEqual(["LIT:Funds & Derivatives"]);
      expect(build("lithium", rows.map(({ searchKeywords: _keywords, ...row }) => row))).toEqual([
        "LAC:Primary Listing", "LIT:Funds & Derivatives",
      ]);
    });

    test("a sector word lists its funds, in the server's order, before the small companies named for it", async () => {
      // /market/search?q=defense and q=defense ETF, recorded 2026-10-11: the name search lists a TSXV explorer
      // and OTC names first and tags a few funds last; the ETF search lists the large ones by size.
      const defense = { searchKeywords: ["defense"] };
      const names = [
        makeSearchResult("DEFN", "Defense Metals Corp.", { exchange: "TSXV", type: "Common Stock" }),
        makeSearchResult("DTII", "Defense Technologies International Corp.", { exchange: "OTC", type: "Common Stock" }),
        makeSearchResult("KTOS", "Kratos Defense & Security Solutions, Inc.", { exchange: "NASDAQ", type: "Common Stock" }),
        makeSearchResult("PPA", "Invesco Aerospace & Defense ETF", { exchange: "ARCA", type: "ETF", ...defense }),
        makeSearchResult("LMT", "Lockheed Martin Corporation", { exchange: "NYSE", type: "EQUITY", ...defense }),
      ];
      const funds = [
        ...["ITA", "XAR", "PPA", "EUAD", "MISL", "NATO"].map((symbol) => makeSearchResult(symbol, `${symbol} Aerospace & Defense ETF`, { exchange: "ARCA", type: "ETF" })),
        makeSearchResult("512710", "FG CSI Aerospace & Defense ETF", { exchange: "SSE", type: "ETF" }),
        makeSearchResult("ITA", "iShares U.S. Aerospace & Defense ETF", { exchange: "BMV", type: "ETF" }),
      ];
      const calls: string[] = [];
      const dataProvider = createTestDataProvider({
        id: "test",
        // The server's search ignores case: "defense etf" is "defense ETF".
        search: async (query) => { calls.push(query); return query === "defense" ? names : query.toLowerCase() === "defense etf" ? funds : []; },
      });
      const listed = await searchTickerCandidates({ query: "defense", tickers: new Map(), dataProvider, totalLimit: 10 });
      // Five US-listed funds in the server's order lead, then the companies sent with the word; the sixth fund and other
      // venues' lines follow the names.
      expect(listed.slice(0, 8).map((item) => `${item.symbol}:${item.exchangeLabel}`)).toEqual([
        "ITA:ARCA", "XAR:ARCA", "PPA:ARCA", "EUAD:ARCA", "MISL:ARCA", "LMT:NYSE", "DEFN:TSXV", "DTII:OTC",
      ]);
      expect(calls.filter((call) => call.endsWith(" ETF"))).toEqual(["defense ETF"]);
      // "defense etf" asks for the funds by name: the name search alone holds only the tagged PPA, so the ETF search's
      // funds lead in its order, ITA first. The query asked whole is that search: asked once.
      calls.length = 0;
      const etfs = await searchTickerCandidates({ query: "defense etf", tickers: new Map(), dataProvider, totalLimit: 10 });
      expect(etfs.slice(0, 5).map((item) => `${item.symbol}:${item.exchangeLabel}`)).toEqual(["ITA:ARCA", "XAR:ARCA", "PPA:ARCA", "EUAD:ARCA", "MISL:ARCA"]);
      expect(calls.filter((call) => / etf$/i.test(call))).toEqual(["defense etf"]);
      // So does a phrase no symbol is; a word no row is tagged with is a name or a symbol: no second search.
      calls.length = 0;
      await searchTickerCandidates({ query: "aerospace defense etf", tickers: new Map(), dataProvider, totalLimit: 10 });
      expect(calls.filter((call) => / etf$/i.test(call))).toEqual(["aerospace defense etf"]);
      calls.length = 0;
      await searchTickerCandidates({ query: "kratos", tickers: new Map(), dataProvider, totalLimit: 10 });
      await searchTickerCandidates({ query: "kratos etf", tickers: new Map(), dataProvider, totalLimit: 10 });
      expect(calls.some((call) => call.endsWith(" ETF"))).toBe(false);
    });

    test("a sector's leaders the server tags make the first ten past the juniors named for it", async () => {
      // /market/search?q=lithium and q=lithium ETF, recorded 2026-10-16: the names first, the tagged rows last.
      const named = [["LAC", "Lithium Americas Corp.", "NYSE"], ["LAR", "Lithium Argentina AG", "NYSE"], ["LAC", "Lithium Americas Corp.", "TSX"],
        ["SLI", "Standard Lithium Ltd.", "AMEX"], ["ATLX", "Atlas Lithium Corporation", "NASDAQ"], ["SGML", "Sigma Lithium Corporation", "NASDAQ"]]
        .map(([symbol, name, exchange]) => makeSearchResult(symbol!, name!, { exchange, type: "EQUITY" }));
      const tagged = [["LIT", "Global X Lithium & Battery Tech ETF", "ARCA", "ETF"], ["BATT", "Amplify Lithium & Battery Technology ETF", "ARCA", "ETF"],
        ["ALB", "Albemarle Corporation", "NYSE", "EQUITY"], ["SQM", "Sociedad Química y Minera de Chile S.A.", "NYSE", "EQUITY"],
        ["PLS", "PLS Group Limited", "ASX", "EQUITY"], ["LTR", "Liontown Limited", "ASX", "EQUITY"]]
        .map(([symbol, name, exchange, type]) => makeSearchResult(symbol!, name!, { exchange, type, searchKeywords: ["lithium"] }));
      const future = makeSearchResult("LTH=F", "Lithium Hydroxide CIF CJK (Fast", { exchange: "CMX", type: "FUTURE" });
      const funds = ["ASX", "CXA"].map((exchange) => makeSearchResult("ACDC", "Global X Battery Tech & Lithium ETF", { exchange, type: "ETF" }));
      const dataProvider = createTestDataProvider({ id: "test", search: async (query) =>
        query === "lithium" ? [...named.slice(0, 3), future, ...named.slice(3), ...tagged] : query === "lithium ETF" ? [...funds, ...tagged.slice(0, 2)] : [] });
      const listed = await searchTickerCandidates({ query: "lithium", tickers: new Map(), dataProvider, totalLimit: 10 });
      expect(listed.slice(0, 6).map((item) => item.symbol)).toEqual(["LIT", "BATT", "ALB", "SQM", "PLS", "LTR"]);
    });

    test("an exact name or symbol still leads a sector word's funds", () => {
      const fund = makeSearchResult("TSLY", "YieldMax TSLA Option Income Strategy ETF", { exchange: "ARCA", type: "ETF", searchKeywords: ["tesla"] });
      expect(build("tesla", [fund, makeSearchResult("TSLA", "Tesla, Inc.", { searchKeywords: ["tesla"] })]))
        .toEqual(["TSLA:Primary Listing", "TSLY:Funds & Derivatives"]);
      const gold = makeSearchResult("GOLD", "Gold.com Inc.", { exchange: "NYSE", type: "Common Stock" });
      const physical = makeSearchResult("PHAU", "WisdomTree Physical Gold ETC", { exchange: "LSE", type: "ETF", searchKeywords: ["gold"] });
      expect(build("gold", [physical, gold])[0]).toBe("GOLD:Primary Listing");
    });

    test("several words match on all of them in any order, never on some", () => {
      expect(build("miners copper", rows)).toEqual(["COPX:Funds & Derivatives"]);
      expect(build("copper lithium", rows)).toEqual([]);
    });
  });

  describe("provider popularity", () => {
    // Cloud responses with recorded search scores on 2026-09-23.
    const listing = (symbol: string, name: string, exchange: string, popularity?: number, type = "EQUITY") =>
      makeSearchResult(symbol, name, { exchange, type, ...(popularity == null ? {} : { popularity }) });
    const build = (query: string, providerResults: InstrumentSearchResult[]) => buildTickerSearchCandidates({
      query,
      tickers: new Map<string, TickerRecord>(),
      providerResults,
      totalLimit: 10,
    });
    const symbols = (query: string, providerResults: InstrumentSearchResult[]) =>
      build(query, providerResults).map((item) => item.symbol);
    const primary = (query: string, providerResults: InstrumentSearchResult[]) =>
      build(query, providerResults).find((item) => item.category === "Primary Listing")?.symbol;
    const withoutPopularity = (results: InstrumentSearchResult[]) =>
      results.map(({ popularity: _popularity, ...result }) => result);

    const taiwan = [
      listing("TSM", "Taiwan Semiconductor Manufacturing Company Limited", "NYSE", 94661),
      listing("2330", "Taiwan Semiconductor Manufacturing Company Limited", "TWSE", 22037),
      listing("TSMC34", "Taiwan Semiconductor Manufacturing Co., Ltd.", "B3", 20945, "Depositary Receipt"),
      listing("5425", "Taiwan Semiconductor Co., Ltd.", "TWSE", 20052),
      listing("057782", "Fubon Warrant on Taiwan Semiconductor", "TWSE", undefined, "Warrant"),
    ];

    test("a far more popular company outranks a small namesake typed exactly", () => {
      expect(symbols("Taiwan Semiconductor", taiwan)).toEqual(["TSM", "2330", "TSMC34", "5425", "057782"]);
      expect(primary("Taiwan Semiconductor", taiwan)).toBe("TSM");
      // Older servers send no popularity, so the exact name still leads there.
      expect(primary("Taiwan Semiconductor", withoutPopularity(taiwan))).toBe("5425");
    });

    test("comparable popularity keeps the exactly named company first", () => {
      const siemens = [
        listing("ENR", "Siemens Energy AG", "XETRA", 21317),
        listing("SIE", "Siemens Aktiengesellschaft", "XETRA", 20993),
        listing("SIEGY", "Siemens Aktiengesellschaft", "PNK", 20451),
        listing("SMERY", "Siemens Energy AG", "OQX", 20257),
        listing("SHL", "Siemens Healthineers AG", "XETRA", 20245),
      ];
      expect(symbols("Siemens", siemens)).toEqual(["SIE", "SIEGY", "ENR", "SMERY", "SHL"]);

      const nestle = [
        listing("NESN", "Nestlé S.A.", "SIX", 21186),
        listing("NSRGY", "Nestlé S.A.", "OID", 20886),
        listing("NESTLEIND", "Nestlé India Limited", "NSE", 20247),
      ];
      expect(symbols("nestle", nestle)).toEqual(["NESN", "NSRGY", "NESTLEIND"]);

      const apple = [
        listing("AAPL", "Apple Inc.", "NASDAQ", 235768),
        listing("APLE", "Apple Hospitality REIT, Inc.", "NYSE", 21233),
      ];
      for (const results of [apple, [...apple].reverse(), withoutPopularity([...apple].reverse())]) {
        expect(symbols("Apple", results)).toEqual(["AAPL", "APLE"]);
      }
    });

    test("a line of another business its name is in never takes the lead from the company's own line", () => {
      // Sony Financial Group trades in Tokyo beside Sony Group, so it is another business; its search score
      // took the lead from Sony Group's unscored home line.
      const sony = [
        listing("SONY", "Sony Group Corporation ADR", "NYSE", undefined, "American Depositary Receipt"),
        listing("8729", "Sony Financial Group Inc.", "JPX", 20053),
        listing("6758", "Sony Group Corp.", "JPX"),
      ];
      expect(primary("Sony Group", sony)).toBe("6758");
      // Siemens Energy beside Siemens AG on XETRA, searched twice as often.
      const siemens = [listing("SIE", "Siemens AG", "XETRA"), listing("ENR", "Siemens Energy AG", "XETRA", 42000), listing("ENR", "Siemens Energy AG", "VIE")];
      expect(primary("Siemens AG", siemens)).toBe("SIE");
      // A fuller name on no venue the company's own name trades on is still the company: Deutsche Lufthansa for LUFTHANSA.
      const lufthansa = [listing("LUFTH", "LUFTHANSA", "BUD"), listing("LHA", "Deutsche Lufthansa AG", "XETRA", 20933)];
      expect(primary("lufthansa", lufthansa)).toBe("LHA");
    });

    test("the row the service marks with the word is the company it means, ahead of a line abroad whose symbol is the word", () => {
      // /market/search?q=siemens on 2026-10-29: SIEMENS is Siemens Ltd. in India; the service marks SIE with "siemens".
      const home = (result: InstrumentSearchResult) => ({ ...result, homeListing: true });
      const siemens = [
        home(listing("SIEMENS", "Siemens Ltd.", "NSE")),
        home({ ...listing("SIE", "Siemens Aktiengesellschaft", "XETRA", 21467), searchAliases: ["siemens"] }),
        home(listing("ENR", "Siemens Energy AG", "XETRA", 24343)),
      ];
      expect(primary("siemens", siemens)).toBe("SIE");
      // Unmarked, the symbol keeps its lead.
      expect(primary("siemens", siemens.map(({ searchAliases: _aliases, ...result }) => result))).toBe("SIEMENS");
    });

    test("a typed depositary receipt yields to its issuer's home listing; an untyped ADR keeps popularity order", () => {
      const toyota = [
        listing("TM", "Toyota Motor Corporation", "NYSE", 23125),
        listing("7203", "Toyota Motor Corporation", "JPX", 20228),
        listing("TOYOF", "Toyota Motor Corporation", "PNK", 20069),
        listing("8015", "Toyota Tsusho Corporation", "JPX", 20033),
        listing("TOM", "Toyota Motor Corp.", "XHAN"),
      ];
      // The catalogue files TM as plain NYSE equity, exactly like a second home line.
      expect(symbols("Toyota", toyota)).toEqual(["TM", "7203", "TOYOF", "TOM", "8015"]);
      const typed = toyota.map((result) => result.symbol === "TM" ? { ...result, type: "Depositary Receipt" } : result);
      expect(symbols("Toyota", typed)).toEqual(["7203", "TOYOF", "TOM", "TM", "8015"]);
      expect(primary("Toyota", typed)).toBe("7203");
      // The receipt's own ticker is the receipt, as `quote TM` reads it, the company's own shares right under it.
      expect(symbols("TM", typed).slice(0, 2)).toEqual(["TM", "7203"]);
      expect(symbols("TM", typed.filter((result) => result.exchange !== "JPX"))[0]).toBe("TM");
    });

    test("the line the service marks as the company's home leads its receipts, whatever matched the query", () => {
      const home = (result: InstrumentSearchResult) => ({ ...result, homeListing: true });
      // An untyped receipt the provider ranks first.
      const toyota = [
        listing("TM", "Toyota Motor Corporation", "NYSE", 25280),
        home(listing("7203", "Toyota Motor Corporation", "JPX", 20489)),
        listing("8015", "Toyota Tsusho Corporation", "JPX", 20033),
      ];
      expect(symbols("Toyota", toyota)).toEqual(["7203", "TM", "8015"]);
      expect(symbols("Taiwan Semiconductor", taiwan.map((result) => result.symbol === "2330" ? home(result) : result))[0]).toBe("2330");
      // "Sony", written as a name, is also the receipts' ticker; the home line of the same company, not Sony
      // Financial's, takes the lead. In capitals it is the ticker, its NYSE line first and the home line next.
      const sony = [
        listing("SONY", "Sony Group Corporation ADR", "NYSE", 13830500, "American Depositary Receipt"),
        listing("SONY", "Sony Group Corporation", "NEO", undefined, "Depositary Receipt"),
        home(listing("8729", "Sony Financial Group Inc.", "JPX", 20053)),
        home(listing("6758", "Sony Group Corp.", "JPX", 20772)),
      ];
      expect(symbols("Sony", sony).slice(0, 3)).toEqual(["6758", "SONY", "SONY"]);
      expect(symbols("SONY", sony).slice(0, 3)).toEqual(["SONY", "6758", "SONY"]);
      // A venue named asks for that line.
      expect(symbols("SONY:NYSE", sony)[0]).toBe("SONY");
      // Without the mark (older servers), a receipt in the lead gives way to the company's own shares.
      const lvmh = [
        listing("LVMH", "LVMH Moët Hennessy Louis Vuitton, Société Européenne – Depositary Receipt (underlying: LVMH Moët Hennessy Louis Vuitton SE, Euronext Paris)", "TSX", undefined, "Depositary Receipt"),
        listing("MC", "LVMH Moët Hennessy Louis Vuitton SE", "EPA", 23408, "Common Stock"),
        listing("4MC", "LVMH", "BIT", undefined, "Common Stock"),
      ];
      expect(primary("LVMH", lvmh)).toBe("MC");
      expect(symbols("LVMH", lvmh).slice(0, 2)).toEqual(["MC", "LVMH"]);
    });

    test("a symbol's home listing leads another company's German regional line of it", () => {
      // /market/search?q=YAR on 2026-10-30: Americold's lines in Germany came first, Yara's home line on Oslo seventh.
      const yar = [
        listing("YAR", "Americold Realty Trust, Inc.", "MUNICH", undefined, "REIT"),
        listing("YAR", "Americold Realty Trust, Inc.", "FWB2", undefined, "REIT"),
        listing("YAR", "Americold Realty Trust Inc.", "HANOVER", undefined, "Common Stock"),
        listing("YAR", "Yari Minerals Limited", "ASX", undefined, "Common Stock"),
        { ...listing("YAR", "Yara International ASA", "OSL", undefined, "Common Stock"), homeListing: true },
      ];
      const ranked = build("YAR", yar);
      expect(ranked.find((item) => item.category === "Primary Listing")?.result?.exchange).toBe("OSL");
      // It leads another company's line on that company's own exchange too: Yari Minerals has no home line.
      const yari = [yar[3]!, yar[4]!];
      expect(build("YAR", yari)[0]?.result?.exchange).toBe("OSL");
    });
  });

  test("keeps same-issuer provider ordering transitive across ambiguous company matches", () => {
    const candidates = [
      {
        id: "big-apple-primary",
        label: "ZZZ",
        symbol: "ZZZ",
        detail: "Big Apple",
        right: "NYSE",
        category: "Other Listings",
        kind: "search" as const,
        instrumentClass: "equity" as const,
        providerRank: 1,
      },
      {
        id: "big-apple-alternate",
        label: "APPLEB",
        symbol: "APPLEB",
        detail: "Big Apple",
        right: "NASDAQ",
        category: "Other Listings",
        kind: "search" as const,
        instrumentClass: "equity" as const,
        providerRank: 2,
      },
      {
        id: "unrelated-apple",
        label: "XAPL",
        symbol: "XAPL",
        detail: "X Apple",
        right: "NYSE",
        category: "Other Listings",
        kind: "search" as const,
        instrumentClass: "equity" as const,
        providerRank: 0,
      },
    ];

    const expected = ["ZZZ", "APPLEB", "XAPL"];
    expect(rankTickerSearchItems(candidates, "Apple").map((item) => item.symbol)).toEqual(expected);
    expect(rankTickerSearchItems([...candidates].reverse(), "Apple").map((item) => item.symbol)).toEqual(expected);
  });

  test("ranks the primary listing above leveraged and depositary look-alikes", () => {
    const make = (symbol: string, right: string, providerRank: number) => ({
      id: symbol,
      label: symbol,
      symbol,
      detail: "NVIDIA Corporation",
      right,
      category: "Other Listings",
      kind: "search" as const,
      instrumentClass: "equity" as const,
      providerRank,
    });
    // Provider order puts the Milan 4x product first; every text signal ties.
    const candidates = [make("4NVDA", "MTA", 0), make("NVDA", "NASDAQ", 1), make("NVDC34", "BOVESPA", 2)];

    expect(rankTickerSearchItems(candidates, "nvidia").map((item) => item.symbol))
      .toEqual(["NVDA", "4NVDA", "NVDC34"]);

    // All-digit symbols are Tokyo, Shanghai and Hong Kong primaries, not look-alikes.
    const toyota = [
      { ...make("7203", "TSE", 0), detail: "Toyota Motor Corporation" },
      { ...make("TM", "NYSE", 1), detail: "Toyota Motor Corporation" },
    ];
    expect(rankTickerSearchItems(toyota, "toyota").map((item) => item.symbol)).toEqual(["7203", "TM"]);
  });

  test("normalizes punctuated legal suffixes before applying same-issuer provider order", () => {
    const results = buildTickerSearchCandidates({
      query: "Acme",
      tickers: new Map<string, TickerRecord>(),
      providerResults: [
        makeSearchResult("AMS.MC", "Acme S.A.", { exchange: "BME" }),
        makeSearchResult("ACM", "Acme SA", { exchange: "NYSE" }),
      ],
    });

    expect(results.slice(0, 2).map((item) => item.symbol)).toEqual(["AMS.MC", "ACM"]);
  });

  test("preserves exchange-qualified symbols and groups provider listings intuitively", () => {
    const results = buildTickerSearchCandidates({
      query: "apple",
      tickers: new Map<string, TickerRecord>(),
      providerResults: [
        makeSearchResult("AAPL", "Apple Inc"),
        { ...makeSearchResult("AAPL.BA", "Apple Inc"), exchange: "Buenos Aires" },
        { ...makeSearchResult("APLY.NE", "Apple Yield Shares Purpose ETF"), exchange: "NEO", type: "ETF" },
      ],
      localLimit: 6,
      totalLimit: 8,
    });

    expect(results.map((item) => [item.label, item.category])).toEqual([
      ["AAPL", "Primary Listing"],
      ["AAPL.BA", "Other Listings"],
      ["APLY.NE", "Funds & Derivatives"],
    ]);
  });

  test("tries canonical symbol aliases before raw lowercase provider searches", async () => {
    const queries: string[] = [];
    const results = await searchTickerCandidates({
      query: "nvda",
      tickers: new Map<string, TickerRecord>(),
      dataProvider: createTestDataProvider({
        id: "test",
        search: async (query) => {
          queries.push(query);
          return query === "NVDA"
            ? [makeSearchResult("NVDA", "NVIDIA Corporation")]
            : [{ ...makeSearchResult("NVD", "GraniteShares 2x Short NVDA Daily ETF"), exchange: "NYSEArca", type: "ETF" }];
        },
      }),
      totalLimit: 5,
      includeOptionContracts: false,
    });

    expect(queries[0]).toBe("NVDA");
    expect(results[0]).toMatchObject({
      label: "NVDA",
      category: "Primary Listing",
    });
  });

  test("guesses a share class beside the symbol's own search, and not at all for a symbol known to be a US stock", async () => {
    const lookup = (query: string, rows: Record<string, InstrumentSearchResult[]>, knownUsStock?: (symbol: string) => boolean) => {
      const queries: string[] = [];
      let release: () => void = () => {};
      const answered = new Promise<void>((resolve) => { release = resolve; });
      const done = searchTickerCandidates({
        query,
        tickers: new Map<string, TickerRecord>(),
        dataProvider: createTestDataProvider({
          id: "test",
          search: async (asked) => { queries.push(asked); await answered; return rows[asked.toUpperCase()] ?? []; },
          ...knownUsStock ? { knownUsStock } : {},
        }),
        totalLimit: 5,
        includeOptionContracts: false,
      });
      // What was asked before any answer came back.
      const askedTogether = () => new Promise<string[]>((resolve) => setTimeout(() => resolve([...queries]), 0));
      return { askedTogether, finish: async () => { release(); await done; return queries; } };
    };
    const nvidia = { NVDA: [makeSearchResult("NVDA", "NVIDIA Corporation")] };
    // A symbol a command line knows to be a US stock: NVD-A and NVD.A are not asked for.
    const known = lookup("NVDA", nvidia, (symbol) => symbol === "NVDA");
    expect(await known.askedTogether()).toEqual(["NVDA"]);
    expect(await known.finish()).toEqual(["NVDA"]);
    // Any other symbol is asked as it was before: the guesses go out with its own search, not after its answer.
    const unknown = lookup("NVDA", nvidia);
    expect(await unknown.askedTogether()).toEqual(expect.arrayContaining(["NVDA", "NVD-A", "NVD.A"]));
    expect((await unknown.askedTogether()).length).toBe(3);
    await unknown.finish();
    // A code only a venue abroad lists is tried as a US share class at once, whether or not another symbol is known.
    const abroad = lookup("BRKB", { BRKB: [makeSearchResult("BRKB", "Berkshire Hathaway", { exchange: "BMV" })] }, (symbol) => symbol === "NVDA");
    expect(await abroad.askedTogether()).toEqual(expect.arrayContaining(["BRKB", "BRK-B", "BRK.B"]));
    expect((await abroad.askedTogether()).length).toBe(3);
    await abroad.finish();
  });

  test("a crypto exchange's line of a coin pair is saved as the crypto venue's listing, in the pair's currency", async () => {
    // Search offered these lines without a currency; no source quotes them, and the row read as dollars.
    const picks = [
      ["BTC/GBP", "COINBASE PRO", "BTC-GBP", "GBP"],
      ["DOGE/GBP", "KRAKEN", "DOGE-GBP", "GBP"],
      ["ETH/EUR", "KRAKEN", "ETH-EUR", "EUR"],
      ["LINK/EUR", "BINANCE", "LINK-EUR", "EUR"],
      ["LINK/ETH", "UPBIT", "LINK-ETH", "ETH"],
    ] as const;
    for (const [symbol, exchange, listing, currency] of picks) {
      for (const tickerSymbol of [undefined, `${symbol}:${exchange}`]) {
        const loaded: string[] = [];
        const repository = {
          loadTicker: async (key: string) => { loaded.push(key); return null; },
          createTicker: async (metadata: TickerRecord["metadata"]) => ({ metadata }),
          saveTicker: async () => {},
        };
        const pick = makeSearchResult(symbol, `${symbol} pair`, { exchange, type: "Digital Currency", currency: "" });
        const { ticker } = await upsertTickerFromSearchResult(repository as any, pick, { tickerSymbol });
        expect(ticker.metadata, `${symbol} ${tickerSymbol ?? ""}`).toMatchObject({ exchange: "CCC", currency });
        expect(parsePublicTickerKey(ticker.metadata.ticker).symbol).toBe(listing);
        expect(loaded.some((key) => key.includes("/"))).toBe(false);
      }
    }
    // The venue's own row names its currency too; a share class on a stock exchange is not a coin, and is saved
    // under its dotted spelling, the one row BRK.B, BRK-B and BRK/B share.
    const repository = { loadTicker: async () => null, createTicker: async (metadata: TickerRecord["metadata"]) => ({ metadata }), saveTicker: async () => {} };
    expect((await upsertTickerFromSearchResult(repository as any, makeSearchResult("BTC-GBP", "Bitcoin GBP", { exchange: "CCC" }))).ticker.metadata)
      .toMatchObject({ ticker: "BTC-GBP", exchange: "CCC", currency: "GBP" });
    expect((await upsertTickerFromSearchResult(repository as any, makeSearchResult("BRK/B", "Berkshire", { exchange: "NYSE" }))).ticker.metadata)
      .toMatchObject({ ticker: "BRK.B", exchange: "NYSE", currency: "" });
  });

  test("a coin pair typed with a slash resolves to the crypto venue's listing", async () => {
    const searched: string[] = [];
    const dataProvider = createTestDataProvider({
      search: async (query: string) => {
        searched.push(query);
        return query === "BTC-GBP" ? [makeSearchResult("BTC-GBP", "Bitcoin GBP", { exchange: "CCC", type: "CRYPTOCURRENCY" })] : [];
      },
    });
    for (const query of ["btc/gbp", "BTC/GBP:KRAKEN"]) {
      expect(await resolveTickerSearch({ query, activeTicker: null, tickers: new Map(), dataProvider }))
        .toMatchObject({ kind: "provider", symbol: "BTC-GBP", result: { exchange: "CCC" } });
    }
    expect(searched[0]).toBe("BTC-GBP");
    expect(searched.some((query) => query.includes("/"))).toBe(false);
    // Typed in the search bar, BTC/GBP looks like a currency pair's spelling, which keeps only market symbols.
    const rows = [makeSearchResult("BTC-GBP", "Bitcoin GBP", { exchange: "CCC", type: "CRYPTOCURRENCY" }),
      makeSearchResult("EURUSD=X", "EUR/USD", { exchange: "CCY", type: "CURRENCY" })];
    expect(buildTickerSearchCandidates({ query: "btc/gbp", tickers: new Map(), providerResults: rows }).map((item) => item.symbol)).toEqual(["BTC-GBP"]);
    expect(buildTickerSearchCandidates({ query: "EUR/USD", tickers: new Map(), providerResults: rows }).map((item) => item.symbol)).toEqual(["EURUSD=X"]);
  });

  test("a spot commodity or a currency typed or picked with a slash is never read as a coin", async () => {
    // GAU-USD is a token (Gamer Arena); GAU/USD is gold by the gram, WTI/USD and XBR/USD spot crude.
    const searched: string[] = [];
    const spot = (symbol: string, exchange: string) => makeSearchResult(symbol, symbol, { exchange, type: exchange === "CCY" ? "CURRENCY" : "COMMODITY" });
    const rows: Record<string, ReturnType<typeof spot>[]> = {
      "WTI/USD": [spot("WTI/USD", "COMMODITY")], "GAU/USD:COMMODITY": [spot("GAU/USD", "COMMODITY")],
      "XBR/USD": [spot("XBR/USD", "COMMODITY")], "RUBUSD=X": [spot("RUBUSD=X", "CCY")],
    };
    const dataProvider = createTestDataProvider({
      search: async (query: string) => { searched.push(query); return rows[query] ?? []; },
    });
    for (const [query, symbol, exchange] of [["wti/usd", "WTI/USD", "COMMODITY"], ["GAU/USD:COMMODITY", "GAU/USD", "COMMODITY"],
      ["xbr/usd", "XBR/USD", "COMMODITY"], ["RUB/USD:CCY", "RUBUSD=X", "CCY"]] as const) {
      expect(await resolveTickerSearch({ query, activeTicker: null, tickers: new Map(), dataProvider }), query)
        .toMatchObject({ kind: "provider", symbol, result: { exchange } });
    }
    expect(searched.filter((query) => query.includes("-"))).toEqual([]);
    // A pick of one is saved as it is.
    const repository = { loadTicker: async () => null, createTicker: async (metadata: TickerRecord["metadata"]) => ({ metadata }), saveTicker: async () => {} };
    for (const [symbol, exchange] of [["GAU/USD", "COMMODITY"], ["WTI/USD", "COMMODITY"], ["RUB/USD", "CCY"]] as const) {
      const pick = makeSearchResult(symbol, symbol, { exchange, type: "Digital Currency" });
      expect((await upsertTickerFromSearchResult(repository as any, pick)).ticker.metadata.exchange, symbol).toBe(exchange);
    }
  });

  test("refreshes low-quality saved metadata when opening a provider-backed result", async () => {
    const existing = createTestTicker("AAPL", "AAPL");
    const saved: TickerRecord[] = [];
    const repository = {
      loadTicker: async () => existing,
      createTicker: async (metadata: TickerRecord["metadata"]) => ({ metadata }),
      saveTicker: async (ticker: TickerRecord) => {
        saved.push(ticker);
      },
    };

    const { ticker, created } = await upsertTickerFromSearchResult(repository as any, {
      providerId: "test",
      symbol: "AAPL",
      name: "Apple Inc.",
      exchange: "NASDAQ",
      type: "EQUITY",
      currency: "USD",
    });

    expect(created).toBe(false);
    expect(ticker.metadata.name).toBe("Apple Inc.");
    expect(saved).toHaveLength(1);
  });

  test("keeps holdings intact when opening a second listing with the same symbol", async () => {
    const existing = createTestTicker("AAPL", "Apple Inc.");
    existing.metadata.exchange = "NASDAQ";
    existing.metadata.currency = "USD";
    existing.metadata.portfolios = ["Core"];
    existing.metadata.positions = [{ portfolio: "Core", quantity: 10, costBasis: 200, currency: "USD" }] as any;
    const original = structuredClone(existing);
    const records = new Map([["AAPL", existing]]);
    const saved: TickerRecord[] = [];
    const repository = {
      loadTicker: async (symbol: string) => records.get(symbol) ?? null,
      createTicker: async (metadata: TickerRecord["metadata"]) => {
        const ticker = { metadata };
        records.set(metadata.ticker, ticker);
        return ticker;
      },
      saveTicker: async (ticker: TickerRecord) => {
        saved.push(ticker);
      },
    };

    const result: InstrumentSearchResult = {
      providerId: "test",
      symbol: "AAPL",
      name: "Apple Inc.",
      exchange: "BYMA",
      type: "EQUITY",
      currency: "ARS",
    };
    const { ticker, created } = await upsertTickerFromSearchResult(repository as any, result);

    expect(created).toBe(true);
    expect(ticker.metadata.ticker).toBe("AAPL:BYMA");
    expect(ticker.metadata.exchange).toBe("BYMA");
    expect(ticker.metadata.currency).toBe("ARS");
    expect(ticker.metadata.positions).toEqual([]);
    expect(existing).toEqual(original);
    expect(saved).toHaveLength(0);
    expect(await upsertTickerFromSearchResult(repository as any, result)).toMatchObject({ created: false, ticker });
  });

  test("upsertTickerFromSearchResult coordinates competing keys without blocking unrelated symbols or retries", async () => {
    const store = new Map<string, TickerRecord>();
    let releaseAbcLoad!: () => void;
    const abcLoadGate = new Promise<void>((resolve) => { releaseAbcLoad = resolve; });
    let abcLoadEntered!: () => void;
    const abcEnteredPromise = new Promise<void>((resolve) => { abcLoadEntered = resolve; });
    let gatedOnce = false;
    let failOnce = true;

    const repository = {
      loadTicker: async (symbol: string) => {
        if (symbol === "ABC" && !gatedOnce) {
          gatedOnce = true;
          abcLoadEntered();
          await abcLoadGate;
        }
        if (symbol === "RETRY" && failOnce) {
          failOnce = false;
          throw new Error("transient load failure");
        }
        return store.get(symbol) ?? null;
      },
      createTicker: async (metadata: TickerRecord["metadata"]) => {
        const record: TickerRecord = { metadata };
        store.set(metadata.ticker, record);
        return record;
      },
      saveTicker: async (ticker: TickerRecord) => {
        store.set(ticker.metadata.ticker, ticker);
      },
    };

    // 1. Start ABC on HKEX (pauses inside loadTicker) and ABC on SGX concurrently.
    const abcHk = upsertTickerFromSearchResult(
      repository as any,
      makeSearchResult("ABC", "ABC HK", { exchange: "HKEX", currency: "HKD" }),
    );
    await abcEnteredPromise;
    const abcSg = upsertTickerFromSearchResult(
      repository as any,
      makeSearchResult("ABC", "ABC SG", { exchange: "SGX", currency: "SGD" }),
    );

    // 2. Unrelated symbol completes immediately while ABC is still paused.
    const msft = await upsertTickerFromSearchResult(
      repository as any,
      makeSearchResult("MSFT", "Microsoft", { exchange: "NASDAQ", currency: "USD" }),
    );
    expect(msft.created).toBe(true);
    expect(msft.ticker.metadata).toMatchObject({ ticker: "MSFT", exchange: "NASDAQ" });

    // Release ABC gate and verify both venues preserve distinct keys.
    releaseAbcLoad();
    const [hkResult, sgResult] = await Promise.all([abcHk, abcSg]);
    expect(hkResult.ticker.metadata).toMatchObject({ ticker: "ABC", exchange: "HKEX" });
    expect(sgResult.ticker.metadata).toMatchObject({ ticker: "ABC:XSES", exchange: "SGX" });
    expect([...store.keys()].sort()).toEqual(["ABC", "ABC:XSES", "MSFT"]);

    // 3. Rejection on one call does not block a queued waiter or subsequent retry on the same key.
    const firstFail = upsertTickerFromSearchResult(
      repository as any,
      makeSearchResult("RETRY", "Retry HK", { exchange: "HKEX", currency: "HKD" }),
    );
    const queuedAfterFail = upsertTickerFromSearchResult(
      repository as any,
      makeSearchResult("RETRY", "Retry SG", { exchange: "SGX", currency: "SGD" }),
    );
    await expect(firstFail).rejects.toThrow(/transient load failure/);
    const queued = await queuedAfterFail;
    expect(queued.ticker.metadata).toMatchObject({ ticker: "RETRY", exchange: "SGX" });
    const retried = await upsertTickerFromSearchResult(
      repository as any,
      makeSearchResult("RETRY", "Retry HK", { exchange: "HKEX", currency: "HKD" }),
    );
    expect(retried.ticker.metadata).toMatchObject({ ticker: "RETRY:XHKG", exchange: "HKEX" });
  });

  test("saving D05:SGX never demotes the Singapore home listing or promotes DBSDF OTC to Primary Listing", async () => {
    const providerResults = [
      makeSearchResult("D05", "DBS Group Holdings Ltd", { exchange: "SGX", currency: "SGD", type: "Common Stock" }),
      makeSearchResult("DBSDF", "DBS Group Holdings Ltd", { exchange: "OTC", currency: "USD", type: "Common Stock" }),
      makeSearchResult("DBSDY", "DBS Group Holdings Ltd", { exchange: "OTC", currency: "USD", type: "ADR" }),
    ];
    // Unsaved baseline: D05:SGX is Primary Listing at index 0.
    const unsaved = buildTickerSearchCandidates({ query: "DBS Group", tickers: new Map(), providerResults, totalLimit: 12 });
    expect(unsaved[0]).toMatchObject({ symbol: "D05", exchangeLabel: "SGX", category: "Primary Listing" });

    // Once D05:SGX is saved (whether stored under D05 or D05:SGX), it stays first and DBSDF never becomes Primary Listing.
    for (const savedKey of ["D05", "D05:SGX"]) {
      const saved = createTestTicker(savedKey, "DBS Group Holdings Ltd", { exchange: "SGX", currency: "SGD", assetCategory: "Common Stock" });
      const tickers = new Map([[savedKey, saved]]);
      for (const order of [providerResults, [providerResults[1]!, providerResults[0]!, providerResults[2]!]]) {
        const candidates = buildTickerSearchCandidates({ query: "DBS Group", tickers, providerResults: order, totalLimit: 12 });
        expect(candidates[0], savedKey).toMatchObject({ kind: "ticker", symbol: savedKey, exchangeLabel: "SGX" });
        const dbsdf = candidates.find((candidate) => candidate.symbol === "DBSDF");
        expect(dbsdf?.category, savedKey).not.toBe("Primary Listing");
      }
      const resolved = await resolveTickerSearch({
        query: "D05",
        activeTicker: null,
        tickers,
        dataProvider: makeDataProvider(providerResults),
      });
      expect(resolved?.symbol, savedKey).toBe(savedKey === "D05" ? "D05" : "D05");
      expect(resolved?.kind === "local" ? resolved.ticker.metadata.exchange : resolved?.result.exchange, savedKey).toBe("SGX");
    }
  });

  test("explicit OCC option contract queries bypass includeOptionContracts: false while stock queries still filter them out", async () => {
    const occRow = makeSearchResult("AAPL261218C00300000", "AAPL Dec 2026 300.000 call", { exchange: "OPR", type: "OPTION" });
    const uncategorizedProviderOcc = makeSearchResult("AAPL261218C00310000:OPTIONS", "AAPL Dec 2026 310.000 call", { exchange: "OPTIONS", type: "" });
    const stockRow = makeSearchResult("AAPL", "Apple Inc.", { exchange: "NASDAQ", type: "EQUITY" });
    const dataProvider = makeDataProvider([stockRow, occRow, uncategorizedProviderOcc]);
    const savedUncategorizedOcc = createTestTicker("AAPL261218C00300000:OPTIONS", "AAPL 18 Dec '26 $300 Call", {
      exchange: "OPTIONS",
      assetCategory: undefined,
    });
    const savedTickers = new Map([[savedUncategorizedOcc.metadata.ticker, savedUncategorizedOcc]]);

    const stockResults = await searchTickerCandidates({
      query: "AAPL",
      tickers: savedTickers,
      dataProvider,
      includeOptionContracts: false,
    });
    expect(stockResults.map((item) => item.symbol)).toEqual(["AAPL"]);

    for (const query of ["AAPL261218C00300000", "aapl261218c00300000", "AAPL261218C00300000:OPTIONS"]) {
      const optionResults = await searchTickerCandidates({
        query,
        tickers: savedTickers,
        dataProvider: makeDataProvider([stockRow]),
        includeOptionContracts: false,
      });
      expect(optionResults.map((item) => item.symbol), query).toEqual(["AAPL261218C00300000:OPTIONS"]);
    }

    for (const query of ["AAPL261218C00300000", "aapl261218c00300000"]) {
      const optionResults = await searchTickerCandidates({
        query,
        tickers: new Map(),
        dataProvider,
        includeOptionContracts: false,
      });
      expect(optionResults.map((item) => item.symbol), query).toEqual(["AAPL261218C00300000"]);
    }
  });

  test("resolves and ranks explicit CME futures contracts across bare, suffixed, and single-digit spellings", async () => {
    const esDec = makeSearchResult("ESZ26.CME", "E-Mini S&P 500 Dec 2026 Future", {
      exchange: "CME",
      type: "FUTURE",
      currency: "USD",
      searchAliases: ["ESZ26", "ESZ26.CME", "ESZ6"],
    });
    const dataProvider = makeDataProvider([esDec]);
    for (const query of ["ESZ26", "ESZ26.CME", "ESZ6", "ESZ26:CME"]) {
      const resolved = await resolveTickerSearch({
        query,
        activeTicker: null,
        tickers: new Map(),
        dataProvider,
      });
      expect(resolved, query).toMatchObject({ kind: "provider", symbol: "ESZ26.CME", result: { exchange: "CME" } });
      const candidates = await searchTickerCandidates({
        query,
        tickers: new Map(),
        dataProvider,
      });
      expect(candidates[0]?.symbol, query).toBe("ESZ26.CME");
    }
  });

  test("constrains explicit-venue queries to the named venue and labels off-venue listings under Other Venues", async () => {
    const usListingVenues = ["NYSE", "NASDAQ", "AMEX", "ARCA", "BATS"];
    expect(parseExplicitVenueQuery("腾讯控股:NYSE")).toMatchObject({
      baseQuery: "腾讯控股",
      venueLabel: "NYSE",
      exactVenue: "NYSE",
      venues: usListingVenues,
    });
    expect(parseExplicitVenueQuery("腾讯控股：NYSE")).toMatchObject({
      baseQuery: "腾讯控股",
      venueLabel: "NYSE",
      exactVenue: "NYSE",
      venues: usListingVenues,
    });
    expect(parseExplicitVenueQuery("SPY:AMEX")).toMatchObject({
      baseQuery: "SPY",
      venueLabel: "AMEX",
      exactVenue: "AMEX",
    });
    expect(parseExplicitVenueQuery("SPY:AMEX")?.venues).toEqual(expect.arrayContaining(usListingVenues));
    expect(parseExplicitVenueQuery("SPY:NYSE AMERICAN")).toMatchObject({
      baseQuery: "SPY",
      venueLabel: "AMEX",
      exactVenue: "AMEX",
    });
    expect(parseExplicitVenueQuery("TCEHY:OTC")).toMatchObject({
      baseQuery: "TCEHY",
      venueLabel: "OTC",
      exactVenue: "OTC",
      venues: ["OTC"],
    });
    expect(parseExplicitVenueQuery("7203:TSE")).toMatchObject({ baseQuery: "7203", venueLabel: "TSE", venues: ["TSX", "JPX"] });
    for (const nonVenue of ["腾讯控股", "NET:", "NET:N", "FRED:DFII10", "KALSHI:KXBTC"]) {
      expect(parseExplicitVenueQuery(nonVenue), nonVenue).toBeNull();
    }

    const tencent = makeSearchResult("0700", "Tencent Holdings Limited", {
      exchange: "HKEX",
      currency: "HKD",
      homeListing: true,
      searchAliases: ["腾讯控股", "腾讯"],
    });
    const tencentOtc = makeSearchResult("TCEHY", "Tencent Holdings Limited", {
      exchange: "OTC",
      currency: "USD",
      searchAliases: ["腾讯控股", "Tencent"],
    });
    const tencentPnk = makeSearchResult("TCEHY", "Tencent Holdings Limited", {
      exchange: "PNK",
      currency: "USD",
      searchAliases: ["Tencent"],
    });
    const spyArca = makeSearchResult("SPY", "SPDR S&P 500 ETF Trust", { exchange: "ARCA", type: "ETF", currency: "USD" });
    const spyAsx = makeSearchResult("SPY", "SPDR S&P 500 ETF Trust", { exchange: "ASX", type: "ETF", currency: "AUD" });
    const qqqNasdaq = makeSearchResult("QQQ", "Invesco QQQ Trust", { exchange: "NASDAQ", type: "ETF", currency: "USD" });
    const qqqByma = makeSearchResult("QQQ", "Invesco QQQ Trust", { exchange: "BYMA", type: "ETF", currency: "ARS" });
    const arkkBats = makeSearchResult("ARKK", "ARK Innovation ETF", { exchange: "BATS", type: "ETF", currency: "USD" });
    const arkkKuwait = makeSearchResult("ARKK", "Arkan Al-Kuwait Real Estate", { exchange: "KUWAIT", type: "Common Stock", currency: "KWD" });
    const brkNyse = makeSearchResult("BRK.B", "Berkshire Hathaway Inc.", { exchange: "NYSE", type: "Common Stock", currency: "USD", homeListing: true });
    const brkcArca = makeSearchResult("BRKC", "Direxion Daily BRKB Bull 2X ETF", { exchange: "ARCA", type: "ETF", currency: "USD" });
    const bocHk = makeSearchResult("3988", "Bank of China Limited", {
      exchange: "HKEX",
      currency: "HKD",
      searchAliases: ["中国银行"],
    });
    const bocSh = makeSearchResult("601988", "Bank of China Limited", {
      exchange: "SSE",
      currency: "CNY",
      homeListing: true,
      searchAliases: ["中国银行", "中国银行:HKEX", "中国银行:NYSE"],
    });
    const csi300 = makeSearchResult("510300", "Huatai-PB CSI 300 ETF", {
      exchange: "SSE",
      type: "ETF",
      currency: "CNY",
    });
    const appleUs = makeSearchResult("AAPL", "Apple Inc.", {
      exchange: "NASDAQ",
      currency: "USD",
      homeListing: true,
      popularity: 1000,
    });
    const appleLse = makeSearchResult("0R2V", "Apple Inc.", {
      exchange: "LSE",
      currency: "USD",
      popularity: 10,
    });
    const toyota = makeSearchResult("7203", "Toyota Motor Corporation", { exchange: "JPX", currency: "JPY", homeListing: true });
    const rbc = makeSearchResult("RY", "Royal Bank of Canada", { exchange: "TSX", currency: "CAD", homeListing: true });
    const rbcUs = makeSearchResult("RY", "Royal Bank of Canada", { exchange: "NYSE", currency: "USD" });
    const roche = makeSearchResult("ROP", "Roche Holding AG", { exchange: "SWX", currency: "CHF", searchAliases: ["ROG"] });
    const eurusd = makeSearchResult("EURUSD=X", "EUR/USD", { exchange: "CCY", type: "CURRENCY", currency: "USD" });

    const dataProvider = createTestDataProvider({
      search: async (query) => {
        const q = query.trim();
        if (q.includes("腾讯控股")) return [tencent, tencentOtc];
        if (q.toLowerCase().startsWith("tencent")) return [tencent, tencentOtc];
        if (q.toUpperCase().startsWith("TCEHY")) return [tencentPnk];
        if (q.toUpperCase().startsWith("SPY")) return [spyArca, spyAsx];
        if (q.toUpperCase().startsWith("QQQ")) return [qqqNasdaq, qqqByma];
        if (q.toUpperCase().startsWith("ARKK")) return [arkkKuwait, arkkBats];
        if (q.toUpperCase().startsWith("BRK.B")) return [brkcArca, brkNyse];
        if (q.includes("中国银行")) return [bocSh, bocHk];
        if (q.includes("510300")) return [csi300];
        if (q.toLowerCase().includes("apple")) return [appleUs, appleLse];
        if (q.startsWith("7203")) return [toyota];
        if (q.toUpperCase().startsWith("RY")) return [rbcUs, rbc];
        if (q.toUpperCase().startsWith("ROG") || q.toUpperCase().startsWith("ROP")) return [roche];
        if (q.toUpperCase().startsWith("EURUSD")) return [eurusd];
        return [];
      },
    });

    const savedTencent = new Map([["0700:HKEX", createTestTicker("0700:HKEX", "Tencent Holdings Limited", { exchange: "HKEX", currency: "HKD" })]]);
    for (const query of ["腾讯控股:NYSE", "腾讯控股：NYSE", "Tencent:NYSE"]) {
      const candidates = await searchTickerCandidates({ query, tickers: savedTencent, dataProvider });
      expect(candidates.every((item) => item.category === OTHER_VENUES_CATEGORY && item.otherVenue === true), query).toBe(true);
      expect(candidates.map((item) => item.exchangeLabel), query).toEqual(expect.arrayContaining(["HKEX", "OTC"]));
      expect(await resolveTickerSearch({ query, activeTicker: null, tickers: savedTencent, dataProvider }), query).toBeNull();
    }

    // US primary listing venues (NYSE, NASDAQ, AMEX/NYSE American, ARCA, BATS) act as one market, while OTC stays excluded.
    for (const [query, symbol, exchange, otherExchange] of [
      ["SPY:NYSE", "SPY", "ARCA", "ASX"],
      ["SPY:AMEX", "SPY", "ARCA", "ASX"],
      ["SPY:NYSE AMERICAN", "SPY", "ARCA", "ASX"],
      ["QQQ:NYSE", "QQQ", "NASDAQ", "BYMA"],
      ["ARKK:NYSE", "ARKK", "BATS", "KUWAIT"],
      ["BRK.B:NYSE", "BRK.B", "NYSE", null],
    ] as const) {
      const candidates = await searchTickerCandidates({ query, tickers: new Map(), dataProvider });
      expect(candidates[0], query).toMatchObject({ symbol, exchangeLabel: exchange });
      expect(candidates[0]?.otherVenue, query).toBeUndefined();
      if (otherExchange) {
        expect(candidates.find((item) => item.exchangeLabel === otherExchange), query).toMatchObject({
          category: OTHER_VENUES_CATEGORY,
          otherVenue: true,
        });
      }
      expect(await resolveTickerSearch({ query, activeTicker: null, tickers: new Map(), dataProvider, allowPeerUsListingVenues: true }), query)
        .toMatchObject({ kind: "provider", symbol, result: { exchange } });
    }
    expect(await resolveTickerSearch({ query: "TCEHY:OTC", activeTicker: null, tickers: new Map(), dataProvider }))
      .toMatchObject({ kind: "provider", symbol: "TCEHY", result: { exchange: "PNK" } });

    // A SMART-routed broker row without primaryExchange still resolves its venue from `right`.
    const smartBrokerRow = { label: "0700", symbol: "0700", exchangeLabel: "SMART", right: "HKEX" };
    expect(matchesExplicitVenue(smartBrokerRow, parseExplicitVenueQuery("腾讯控股:HKEX")!)).toBe(true);
    expect(matchesExplicitVenue(smartBrokerRow, parseExplicitVenueQuery("腾讯控股:NYSE")!)).toBe(false);
    expect(matchesExplicitVenue({ label: "0700", symbol: "0700", exchangeLabel: "SMART", right: "SMART" }, parseExplicitVenueQuery("腾讯控股:HKEX")!)).toBe(false);
    expect(isOtherVenueItem({ otherVenue: true })).toBe(true);
    expect(isOtherVenueItem({ category: OTHER_VENUES_CATEGORY })).toBe(true);
    expect(isOtherVenueItem({ category: "Primary Listing" })).toBe(false);

    const bocCandidates = await searchTickerCandidates({ query: "中国银行:HKEX", tickers: new Map(), dataProvider });
    expect(bocCandidates.map((item) => [item.symbol, item.exchangeLabel, item.category, item.otherVenue])).toEqual([
      ["3988", "HKEX", "Primary Listing", undefined],
      ["601988", "SSE", OTHER_VENUES_CATEGORY, true],
    ]);
    expect(await resolveTickerSearch({ query: "中国银行:HKEX", activeTicker: null, tickers: new Map(), dataProvider }))
      .toMatchObject({ kind: "provider", symbol: "3988", result: { exchange: "HKEX" } });

    const csiOffVenue = await searchTickerCandidates({ query: "510300:HKEX", tickers: new Map(), dataProvider });
    expect(csiOffVenue.map((item) => [item.symbol, item.category, item.otherVenue])).toEqual([
      ["510300", OTHER_VENUES_CATEGORY, true],
    ]);
    expect(await resolveTickerSearch({ query: "510300:HKEX", activeTicker: null, tickers: new Map(), dataProvider })).toBeNull();
    expect(await resolveTickerSearch({ query: "510300:SSE", activeTicker: null, tickers: new Map(), dataProvider }))
      .toMatchObject({ kind: "provider", symbol: "510300", result: { exchange: "SSE" } });

    const bareTencent = await searchTickerCandidates({ query: "腾讯控股", tickers: new Map(), dataProvider });
    expect(bareTencent[0]).toMatchObject({ symbol: "0700", exchangeLabel: "HKEX", category: "Primary Listing" });
    expect(bareTencent[0]?.otherVenue).toBeUndefined();

    const appleLondon = await searchTickerCandidates({ query: "Apple:LSE", tickers: new Map(), dataProvider });
    expect(appleLondon.map((item) => [item.symbol, item.exchangeLabel, item.category, item.otherVenue])).toEqual([
      ["0R2V", "LSE", "Primary Listing", undefined],
      ["AAPL", "NASDAQ", OTHER_VENUES_CATEGORY, true],
    ]);

    expect(await resolveTickerSearch({ query: "ROG:SWX", activeTicker: null, tickers: new Map(), dataProvider }))
      .toMatchObject({ kind: "provider", symbol: "ROP", result: { exchange: "SWX" } });
    expect(await resolveTickerSearch({ query: "EURUSD:CCY", activeTicker: null, tickers: new Map(), dataProvider }))
      .toMatchObject({ kind: "provider", symbol: "EURUSD=X", result: { exchange: "CCY" } });
    expect(await resolveTickerSearch({ query: "7203:TSE", activeTicker: null, tickers: new Map(), dataProvider }))
      .toMatchObject({ kind: "provider", symbol: "7203", result: { exchange: "JPX" } });
    expect(await resolveTickerSearch({ query: "RY:TSE", activeTicker: null, tickers: new Map(), dataProvider }))
      .toMatchObject({ kind: "provider", symbol: "RY", result: { exchange: "TSX" } });
  });
});

test("old A-share snapshots retain aliases and new rows carry their own listing identity", async () => {
  const legacy = { source: ["fixture"], asOf: "2026-01-01", fetchedAt: "2026-01-01T00:00:00Z",
    names: [["000001", "平安银行", "ping an yin hang"], ["600887", "XD伊利股", "yi li gu fen", "伊利股份"]] };
  expect(decodeNames(legacy)).toMatchObject([
    { code: "000001", exchange: "SZSE", type: "EQUITY", currency: "CNY" },
    { code: "600887", exchange: "SSE", alias: "伊利股份" },
  ]);
  expect(() => decodeNames({ ...legacy, version: 3 })).toThrow();
  expect(() => decodeNames({ ...legacy, version: 2, names: [["510300", "SSE", "CNY", "ETF", "300ETF", "3 0 0 e t f"]] })).toThrow();
  const directory = await readExchangeNames();
  expect(directory.version).toBe(2);
  expect(Date.parse(directory.fetchedAt)).toBeGreaterThan(0);
  expect(directory.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(new Set(directory.source.filter((s) => s.startsWith("https:")).map((s) => new URL(s).hostname)))
    .toEqual(new Set(["www.hkex.com.hk", "query.sse.com.cn", "www.szse.cn"]));
  const byKey = new Map(directory.names.map((row) => [row.code + ":" + row.exchange, row]));
  expect(byKey.size).toBe(directory.names.length);
  expect(counterPairs.asOf).toBe(directory.sourceDates.HKEX);
  const published = directory.names.filter(row => row.exchange === "HKEX" && row.currency === "CNY");
  expect(counterPairs.pairs.map(([hkd, cny]) => [hkd, cny]).sort())
    .toEqual(published.map(row => [row.hkdCounter, row.code]).sort());
  expect(new Set(counterPairs.pairs.flatMap(([hkd, cny]) => [hkd, cny])).size).toBe(2 * published.length);
  for (const [hkd, , isin] of counterPairs.pairs) {
    expect(byKey.get(hkd + ":HKEX")).toMatchObject({ currency: "HKD", type: "EQUITY" });
    expect(isin).toMatch(/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/);
  }
  expect(byKey.get("0700:HKEX")).toMatchObject({ type: "EQUITY", currency: "HKD", reading: "teng xun kong gu" });
  expect(byKey.get("80700:HKEX")).toMatchObject({ type: "EQUITY", currency: "CNY", reading: "teng xun kong gu" });
  expect(byKey.get("3988:HKEX")?.reading).toBe("zhong guo yin hang");
  expect(byKey.get("1810:HKEX")?.reading).toBe("xiao mi ji tuan");
  expect(structuredClone(byKey.get("510300:SSE"))).toMatchObject({
    type: "ETF", currency: "CNY", shortName: "300ETF", name: "沪深300ETF华泰柏瑞", manager: "华泰柏瑞基金管理有限公司",
    former: { name: "沪深300ETF", notice: expect.stringMatching(/^https:\/\/www\.sse\.com\.cn\/disclosure\//) },
  });
  expect(byKey.get("159919:SZSE")).toMatchObject({ type: "ETF", name: "沪深300ETF嘉实", manager: "嘉实基金管理有限公司" });
  expect(byKey.has("000300:SSE")).toBe(false);
  expect(byKey.has("2800:HKEX")).toBe(false);
});

test("a name directory that failed to load is asked for again, and the answer is kept", async () => {
  let asked = 0;
  // The runtime answers a failed import from memory, so the same address keeps failing.
  const remembered = async (): Promise<typeof import("./exchange-names.chunk.js")> => { asked += 1; throw new Error("offline"); };
  await expect(importChunk("./no-such-directory.chunk.js", remembered)).rejects.toThrow("offline");
  await expect(importChunk("./no-such-directory.chunk.js", remembered)).rejects.toThrow("offline");
  expect(asked).toBe(2);
  const directory = await importChunk("./exchange-names.chunk.js", remembered);
  expect(directory.findHongKongNames("腾讯控股", true)?.listings.length).toBe(2);
  expect(await importChunk("./exchange-names.chunk.js", remembered)).toBe(directory);
  expect(asked).toBe(3);
});

test("compact RMB spellings require a unique published counter pair and stay search-only", async () => {
  const { names } = await readExchangeNames();
  for (const row of names) {
    if (row.exchange !== "HKEX" || !row.hkdCounter) continue;
    const compact = row.name.normalize("NFKC").replace(/-(SWR|WR|R)$/i, "$1");
    const result = await readListingNames(compact);
    expect(result, compact).toMatchObject({
      exact: false, compactCounter: true,
      listings: [{ key: row.code + ":HKEX", name: row.name, currency: "CNY" }],
      otherCounters: new Set([row.hkdCounter + ":HKEX"]),
    });
  }
  for (const query of ["腾讯控股R", "腾讯控股r", "騰訊控股Ｒ：ＨＫＥＸ", "腾讯控股R.HK", "腾讯控股R : XHKG"]) {
    expect((await readListingNames(query))?.listings.map(row => row.key), query).toEqual(["80700:HKEX"]);
  }
  expect((await readListingNames("小米集团R"))?.listings[0]?.key).toBe("81810:HKEX");
  for (const query of ["腾讯控股_R", "腾讯控股--R", "腾讯控股-RR", "腾讯控股 R", "腾讯控股WR",
    "腾讯控股R:SSE", "腾讯控股-R:SSE", "腾讯控股R:HKEX:SSE", "未知R", "京东集团WR"]) {
    expect(await readListingNames(query), query).toBeNull();
  }
  for (const query of ["腾讯控股R", "騰訊控股Ｒ：ＨＫＥＸ", "腾讯控股R:SSE", "腾讯控股 R", "腾讯控股_R", "腾讯控股WR", "京东集团WR", "未知-R"]) {
    expect(await namesCounter(query), query).toBe(true);
  }
  // Another name can end in the same letters. Without a listed RMB line it keeps its usual lookup.
  for (const query of ["合成科技R", "合成科技WR:HKEX", "腾讯控股", "招商银行", "300ETF", "AAPL"]) {
    expect(await namesCounter(query), query).toBe(false);
  }
});

test("exchange spellings keep punctuation and take precedence over character folding", async () => {
  for (const [name, key] of [
    ["香港小輪（集團）", "0050:HKEX"],
    ["Ｈ＆Ｈ國際控股", "1112:HKEX"],
    ["Ｋ ＣＡＳＨ集團", "2483:HKEX"],
    ["昇兴股份", "002752:SZSE"],
    ["乾照光电", "300102:SZSE"],
    ["昇辉科技", "300423:SZSE"],
  ] as const) {
    const result = await readListingNames(name);
    expect(result?.listings.map((row) => row.key), name).toContain(key);
  }
});

test("read-only local search accepts repeated equivalent venues but rejects conflicting qualifiers", async () => {
  const keys = async (query: string) => (await readListingNames(query))?.listings.map((row) => row.key) ?? [];
  expect(await keys("中国银行:HKEX:XHKG")).toEqual(["3988:HKEX"]);
  expect(await keys("510300:SSE:SSE")).toEqual(["510300:SSE"]);
  expect(await keys("300ETF:SSE:XSHG")).toEqual(await keys("300ETF:SSE"));
  expect(await keys("TXKG:HKEX:NYSE")).toEqual([]);
  expect(await keys("300ETF:HKEX:SSE")).toEqual([]);
});

test("exchange ETF lookup preserves identifiers, official names and independent index rows", async () => {
  const search = async (query: string) => (await readListingNames(query))?.listings ?? [];
  const short = await search("300ETF");
  expect(await search("HS300")).toMatchObject([{ key: "515390:SSE", shortName: "HS300" }]);
  expect(short[0]).toMatchObject({ key: "510300:SSE", type: "ETF", shortName: "300ETF" });
  expect(await search("３００ ＥＴＦ")).toEqual(short);
  expect(short.some((listing) => listing.key === "159919:SZSE")).toBe(true);
  expect(new Set(short.map((listing) => listing.key)).size).toBe(short.length);
  expect((await search("沪深 300 ETF"))[0]).toMatchObject({
    key: "510300:SSE", former: { name: "沪深300ETF" },
  });
  expect(await search("沪深300ETF嘉实")).toMatchObject([{ key: "159919:SZSE", manager: "嘉实基金管理有限公司" }]);
  expect(await search("１５９９１５．ＳＺ")).toMatchObject([{ name: "创业板ETF易方达", type: "ETF" }]);
  expect((await search("沪深300"))[0]).toMatchObject({ key: "000300:SSE", type: "INDEX" });
  expect((await search("300ETF:SZSE")).every((row) => row.exchange === "SZSE")).toBe(true);
  for (const query of ["510300:HKEX", "159915:SSE", "300ETF:NYSE", "510300.SZ"]) expect(await search(query)).toEqual([]);
  const mixed = await search("银行");
  expect(mixed.some((listing) => listing.key === "3988:HKEX")).toBe(true);
  expect(mixed.some((listing) => listing.key === "515290:SSE")).toBe(true);
});

test("mainland index aliases survive empty fund results only on their own venue", async () => {
  for (const [name, key] of [
    ["上证综合指数", "000001:SSE"],
    ["沪深３００指数:XSHG", "000300:SSE"],
    ["深证成份指数.SZ", "399001:SZSE"],
    ["创业板指", "399006:SZSE"],
  ] as const) {
    expect(await readListingNames(name), name).toMatchObject({
      exact: false, fundCount: 0, listings: [{ key, type: "INDEX" }],
    });
  }
  expect(await readListingNames("创业板指:SSE")).toBeNull();
  expect(await readListingNames("上证综合指数:SZSE")).toBeNull();
});

test("ETF manager-first suggestions retain the published listing and respect venue constraints", async () => {
  for (const [query, key, name] of [
    ["华泰柏瑞沪深300ETF", "510300:SSE", "沪深300ETF华泰柏瑞"],
    ["华夏 沪深３００ｅｔｆ.SH", "510330:SSE", "沪深300ETF华夏"],
    ["易方达沪深300ETF:XSHG", "510310:SSE", "沪深300ETF易方达"],
    ["华夏科创50ETF", "588000:SSE", "科创50ETF华夏"],
    ["嘉实沪深300ETF:SZSE", "159919:SZSE", "沪深300ETF嘉实"],
  ] as const) {
    const result = await readListingNames(query);
    expect(result, query).toMatchObject({ exact: false, fundCount: 1 });
    expect(result?.listings).toEqual((await readListingNames(name))?.listings);
    expect(result?.listings[0]).toMatchObject({ key, name, type: "ETF" });
  }
  for (const query of ["华泰沪深300ETF", "华夏沪深300ET", "华夏沪深300ETF.SZ", "嘉实沪深300ETF:SSE",
    "华夏沪深300ETF:HKEX", "华夏沪深300ETF:SSE:SZSE", "华夏沪深300ETF联接"]) {
    expect(await readListingNames(query), query).toBeNull();
  }
});

test("manager-first suggestions preserve both venues and never shadow published names", async () => {
  const matches = await readListingNames("华夏恒生ETF");
  expect(matches?.exact).toBe(false);
  expect(matches?.listings.map((row) => row.key)).toEqual(["513660:SSE", "159920:SZSE"]);
  expect(await readListingNames("华夏恒生ETF.SZ")).toMatchObject({
    exact: false, fundCount: 1, listings: [{ key: "159920:SZSE" }],
  });
  expect(await readListingNames("易方达货币ETF")).toMatchObject({
    exact: true, fundCount: 1, listings: [{ key: "511800:SSE" }],
  });
  expect(await readListingNames("易方达货币ETF.SZ")).toBeNull();
  expect(await readListingNames("货币ETF易方达")).toMatchObject({ exact: true, listings: [{ key: "159001:SZSE" }] });
  expect(await readListingNames("中银证券中证500ETF")).toBeNull();
});

test("read-only equity names combine scripts, venue limits and separate Hong Kong counters", async () => {
  const keys = async (query: string) => (await readEquityNames(query))?.listings.map((row) => row.key) ?? [];
  for (const query of ["TXKG", "tengxunkonggu", "腾讯控股", "騰訊控股", "ＴＸＫＧ：ＨＫＥＸ", "txkg.HK", "txkg:XHKG"]) {
    expect(await keys(query)).toEqual(["0700:HKEX", "80700:HKEX"]);
  }
  expect(await keys("騰訊控股－Ｒ")).toEqual(["80700:HKEX"]);
  expect(await keys("小米集团-R")).toEqual(["81810:HKEX"]);
  expect((await readEquityNames("小米集團－ＷＲ"))?.otherCounters).toEqual(new Set(["1810:HKEX"]));
  expect(await keys("xmjt")).toEqual(["1810:HKEX", "81810:HKEX"]);
  expect(await keys("小米集团")).toEqual(await keys("小米集團"));
  expect(await keys("銀行")).toContain("3988:HKEX");
  expect(await keys("銀行")).toEqual(await keys("银行"));
  expect(await keys("集團")).toContain("1810:HKEX");
  expect(await keys("中國銀行")).toEqual(["601988:SSE", "3988:HKEX"]);
  expect(await keys("中国银行:HKEX")).toEqual(["3988:HKEX"]);
  expect(await keys("中國銀行:SSE")).toEqual(["601988:SSE"]);
  for (const query of ["TX:NYSE", "TXKG:NYSE", "腾讯控股:NYSE", "510300:HKEX", "HKEX:TXKG", "HELP", "TX"]) {
    expect(await keys(query)).toEqual([]);
  }
  expect(await readMainlandNames("TXKG")).toBeNull();
  expect(await keys("沪深300ETF")).not.toContain("510300:SSE");
});

test("mainland readings fold full-width input, disambiguate words and preserve homophones", async () => {
  const keys = async (query: string) => (await readMainlandNames(query))?.listings.map((listing) => listing.key) ?? [];
  for (const query of ["贵州茅台", "ＧＺＭＴ", "guizhoumaotai", "gzmt:SSE", "GZMT.SH"]) {
    expect(await keys(query)).toEqual(["600519:SSE"]);
  }
  expect(await keys("pinganyinhang")).toContain("000001:SZSE");
  expect(await keys("chongqingyinhang")).toContain("601963:SSE");
  expect(await keys("zhongqingyinxing")).not.toContain("601963:SSE");
  expect(await keys("zhonghekeji")).toEqual(expect.arrayContaining(["000777:SZSE", "000925:SZSE"]));
  expect(await keys("ZGYH")).toEqual(expect.arrayContaining(["601881:SSE", "601988:SSE"]));
  expect(await keys("yunlügufen")).toContain("000807:SZSE");
  expect(await keys("yunlvgufen")).toContain("000807:SZSE");
  expect(await keys("wan ke a")).toEqual([]);
  expect(await keys("wankea")).toContain("000002:SZSE");
  expect(await keys("mokea")).toContain("000002:SZSE");
  expect(await keys("BYD")).toEqual(["002594:SZSE"]);
  expect((await keys("ylgf")).length).toBeGreaterThan(5);
  for (const query of ["gz", "000001", "GZMT:SZSE", "GZMT:NYSE", "PAYH:HKEX", "AW GZMT", "BYD ETF"]) {
    expect(await keys(query)).toEqual([]);
  }
});

test("Taiwan explicit TWSE queries match TPEx listings without matching TWSE listings on TPEX, and bundled major listings carry TPEX", async () => {
  const phison = { label: "8299", symbol: "8299", exchangeLabel: "TPEX", primaryExchangeLabel: "TPEX", right: "TPEX" };
  const tsmc = { label: "2330", symbol: "2330", exchangeLabel: "TWSE", primaryExchangeLabel: "TWSE", right: "TWSE" };
  const twseQuery = parseExplicitVenueQuery("8299:TWSE")!;
  const tpexQuery = parseExplicitVenueQuery("2330:TPEX")!;
  expect(matchesExplicitVenue(phison, twseQuery)).toBe(true);
  expect(matchesExplicitVenue(tsmc, twseQuery)).toBe(true);
  expect(matchesExplicitVenue(tsmc, tpexQuery)).toBe(false);
  expect(matchesExplicitVenue(phison, tpexQuery)).toBe(true);

  const shipped = await majorListings();
  const expectedTpexIssuers: ReadonlyArray<[string, string]> = [
    ["3067", "PNC International Inc."],
    ["7832", "Intelligene Inc."],
    ["6690", "Acer Cyber Security Inc."],
    ["6146", "Sporton International Inc."],
    ["6758", "A-SPINE Asia Co., Ltd."],
  ];
  for (const [code, expectedName] of expectedTpexIssuers) {
    const rows = shipped.filter((row) => row[0] === code && (row[2] === "TWSE" || row[2] === "TPEX"));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.[2]).toBe("TPEX");
    expect(rows[0]?.[1]).toBe(expectedName);
  }
  const tw3067 = shipped.find((row) => row[0] === "3067" && row[2] === "TPEX");
  const tw7832 = shipped.find((row) => row[0] === "7832" && row[2] === "TPEX");
  expect(tw3067?.[1]).not.toMatch(/Hang Seng|iShares/i);
  expect(tw7832?.[1]).not.toMatch(/Bandai Namco/i);
});
