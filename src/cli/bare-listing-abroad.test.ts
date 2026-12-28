import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { apiClient } from "../api-client";
import type { ExchangeAnnouncementsPayload } from "../api-client/exchange-announcements";
import { AppPersistence } from "../data/app-persistence";
import { JsonTickerRepository } from "../data/json-ticker-repository";
import { TickerRepository } from "../data/ticker-repository";
import { getLoadablePlugins } from "../plugins/catalog";
import { readRecords } from "../portfolio/positions-import/cells";
import { latestFilingRows, localFilingRows, sharedFilingSource } from "../plugins/builtin/filings/sec/exchange-filings";
import { noProviderError } from "../sources/provider-errors";
import { resolveTickerOpenTarget } from "../tickers/open-target";
import { createDefaultConfig } from "../types/config";
import type { DataProvider } from "../types/data-provider";
import type { InstrumentSearchResult } from "../types/instrument";
import { formatExchangeReleaseDate } from "../utils/exchange-announcements";
import { createTestCliContext } from "../test-support/cli-context";
import { captureConsole } from "../test-support/console";
import { createTestDataProvider, createTestFinancials, createTestQuote } from "../test-support/data-provider";
import { createTestArticle } from "../test-support/news";
import { marketDataCliCommands } from "./commands/market";
import { ticker } from "./commands/ticker";
import * as paneShot from "./desktop-pane-shot";
import { resolveCliListing } from "./listing-arg";
import { moneyMarketReport } from "../plugins/builtin/macro/money-markets/headless";
import { runPaneFunction } from "./pane-functions";
import { DEFAULT_CLI_OPTIONS } from "./options";
import { splitCsvFooter } from "./report-tables";
import { serializeCliResult } from "./result";
import type { MarketContext } from "./types";
import { setReaderClockZone } from "../utils/utc-time";
import { paneStateMarkers } from "./desktop-pane-shot-state";

// The expected times are UTC's: every test reads them there, whatever the host's zone.
beforeEach(() => setReaderClockZone("UTC"));

/**
 * O8A is Pelican Aqua Holding, listed in Frankfurt alone: the data service answers "Not a ticker" for the bare code,
 * search lists O8A on FWB2, and that listing quotes. AAPL quotes as itself; 2222 is two companies' code.
 */
const LISTINGS: Record<string, Array<[string, string]>> = {
  O8A: [["FWB2", "Pelican Aqua Holding Plc"]],
  "2222": [["JPX", "Kotobuki Spirits Co., Ltd."], ["TADAWUL", "Saudi Arabian Oil Co."]],
};
const O8A = createTestQuote({ symbol: "O8A", name: "Pelican Aqua Holding Plc", price: 1.21, currency: "EUR", listingExchangeName: "FWB2", exchangeName: "FWB2" });
const AAPL = createTestQuote({ symbol: "AAPL", name: "Apple Inc.", listingExchangeName: "NASDAQ", exchangeName: "NASDAQ" });

const notATicker = (symbol: string) => new Error(`Not a ticker: ${symbol}.`);

/** The Frankfurt line, asked by its key or by the code with its venue, as the service answers both. */
const onFrankfurt = (symbol: string, exchange = "") => exchange === "FWB2" && (symbol === "O8A:FWB2" || symbol === "O8A");

function quoteOf(symbol: string, exchange = ""): ReturnType<DataProvider["getQuote"]> {
  if (symbol === "AAPL") return Promise.resolve(AAPL);
  if (onFrankfurt(symbol, exchange)) return Promise.resolve(O8A);
  return Promise.reject(notATicker(symbol));
}

/** Each request the provider was asked, as `method symbol exchange`. */
function frankfurtOnly(overrides: Partial<DataProvider> = {}) {
  const asked: string[] = [];
  const dataProvider = createTestDataProvider({
    search: async (query) => (LISTINGS[query.toUpperCase()] ?? []).map(([exchange, name]): InstrumentSearchResult => ({
      providerId: "test", symbol: query.toUpperCase(), name, exchange, type: "Common Stock", currency: "EUR",
    })),
    getQuote: async (symbol, exchange) => { asked.push(`quote ${symbol} ${exchange ?? ""}`.trim()); return quoteOf(symbol, exchange); },
    getTickerFinancials: async (symbol, exchange) => {
      asked.push(`financials ${symbol} ${exchange ?? ""}`.trim());
      if (!onFrankfurt(symbol, exchange)) throw notATicker(symbol);
      return createTestFinancials({ quote: O8A, profile: { description: "A maritime aqua-service company.", sector: "Consumer Defensive" } });
    },
    getNews: async (query) => {
      asked.push(`news ${query.ticker} ${query.exchange ?? ""}`.trim());
      return onFrankfurt(query.ticker ?? "", query.exchange) ? [createTestArticle("wellboats", { title: "Pelican Aqua orders two more wellboats", tickers: ["O8A"] })] : [];
    },
    ...overrides,
  });
  return { dataProvider, asked };
}

const store = { loadTicker: async () => null, loadAllTickers: async () => [] };

test("quote, history stdin and CMP keep exchange suffixes attached to their listing", async () => {
  const inputs = ["vow3 de", "BMW.de ", "mbg-de"];
  const keys = ["VOW3:XETRA", "BMW:XETRA", "MBG:XETRA"];
  const lookups: string[] = [];
  const histories: string[] = [];
  const listingQuote = (symbol: string, exchange = "") => {
    const root = symbol.split(":")[0]!.replace(/\.DE$/, "");
    const venue = exchange || (symbol.endsWith(".DE") ? "XETRA" : "NYSE");
    if (keys.includes(`${root}:${venue}`) || root === "USB-PA" || root === "NESN" && venue === "SWX") {
      return createTestQuote({ symbol: root, exchangeName: venue, listingExchangeName: venue });
    }
    throw notATicker(symbol);
  };
  const history = async (symbol: string, exchange: string) => {
    const { symbol: root, exchangeName } = listingQuote(symbol, exchange);
    histories.push(`${root}:${exchangeName}`);
    return ["2026-09-01", "2026-09-02"].map((date, offset) => ({ date, open: 100, close: 100 + offset, high: 102, low: 98, volume: 1000 }));
  };
  const dataProvider = createTestDataProvider({
    search: async (query) => {
      lookups.push(query.toLowerCase());
      return /^nestl[eé]/i.test(query) ? [{ providerId: "test", symbol: "NESN", name: "Nestle SW", exchange: "SWX", type: "Common Stock", currency: "CHF" }] : [];
    },
    getQuote: async (symbol, exchange) => listingQuote(symbol, exchange),
    getQuotesBatch: async (targets) => targets.map((target) => {
      try { return { target, quote: listingQuote(target.symbol, target.exchange) }; }
      catch { return { target, quote: null, error: notATicker(target.symbol) }; }
    }),
    getPriceHistory: history,
    getPriceHistoryForResolution: history,
  });
  const run = async (name: string, args: string[]) => {
    const cli = createTestCliContext({ dataProvider }, { format: "json" });
    await marketDataCliCommands.find((command) => command.name === name)!.execute(args, cli.context);
    expect(cli.printed[0]!.result.failure).toBeUndefined();
    return cli.printed[0]!.result;
  };
  for (const [index, input] of inputs.entries()) {
    const quoted = await run("quote", [input]);
    expect(quoted.data[0].quote).toMatchObject({ symbol: keys[index]!.split(":")[0], listingExchangeName: "XETRA" });
  }
  expect((await run("quote", ["USB-PA"])).data[0].quote.symbol).toBe("USB-PA");
  expect((await run("quote", ["nestle sw"])).data[0].quote.symbol).toBe("NESN");
  expect(lookups).toContain("nestle sw");

  const stdin = spyOn(Bun.stdin, "text").mockResolvedValue([...inputs, "USB-PA", "nestle sw"].join("\n"));
  try {
    await run("history", ["--file", "-", "--from", "2026-09-01", "--to", "2026-09-02"]);
    expect([...new Set(histories)].sort()).toEqual([...keys, "USB-PA:NYSE", "NESN:SWX"].sort());
  } finally {
    stdin.mockRestore();
  }

  histories.length = 0;
  lookups.length = 0;
  const persistence = new AppPersistence(":memory:");
  const config = createDefaultConfig("/tmp/gloom-listing-suffix-test");
  const cli = createTestCliContext({ config, dataProvider, persistence, store: new TickerRepository(persistence.tickers) }, { format: "json" });
  cli.context.plugins = getLoadablePlugins();
  try {
    await captureConsole(() => runPaneFunction(["CMP", ...inputs, "USB-PA", "nestle sw", "--from", "2026-09-01", "--to", "2026-09-02"], cli.context));
    expect(cli.printed[0]!.result.failure).toBeUndefined();
    expect([...new Set(histories)].sort()).toEqual([...keys, "USB-PA:NYSE", "NESN:SWX"].sort());
    expect(lookups).toContain("nestle sw");
  } finally {
    persistence.close();
  }
});

afterEach(() => {
  process.exitCode = 0;
});

test("only a repeated publisher can head an exchange filing list", () => {
  const page = Array.from({ length: 50 }, () => ({ source: "HKEXnews" }));
  expect(sharedFilingSource(page, 0)).toBe("HKEXnews");
  expect(sharedFilingSource(page, 1)).toBeUndefined();
  expect(sharedFilingSource([...page, { source: "SGX" }], 0)).toBeUndefined();
  expect(sharedFilingSource(page.slice(0, 1), 0)).toBeUndefined();
  expect(sharedFilingSource([], 0)).toBeUndefined();
});

test("exchange filings keep the publisher's date or instant across text, exports and the pane", async () => {
  const day = "2026-11-27";
  const url = "https://static.cninfo.com.cn/finalpage/2026-11-27/123.pdf";
  const instant = "2026-11-27T00:00:00.000Z";
  const filing = { headline: "Quarterly report", types: ["Filing"], priceSensitive: null, fileSize: null };
  const payload: ExchangeAnnouncementsPayload = {
    symbol: "000001", exchange: "SZSE", name: "Ping An Bank", page: "https://www.cninfo.com.cn/new/index", total: 3, retrievedAt: instant,
    announcements: [
      { ...filing, date: instant, headline: "Timed notice", documentKey: "timed", url: url.replace("123", "124") },
      { ...filing, date: "2026-11-26T16:00:00.000Z", releaseDay: day, documentKey: "day", url },
      { ...filing, date: "2026-11-25", dateBasis: "catalogue", headline: "Investor material", documentKey: "catalogue", url: url.replace("123", "125") },
    ],
  };
  const request = spyOn(apiClient, "getCloudExchangeAnnouncements").mockResolvedValue(payload);
  try {
    const dataProvider = createTestDataProvider({
      getQuote: async () => createTestQuote({ symbol: payload.symbol, name: payload.name!, listingExchangeName: "SZSE", exchangeName: "SZSE" }),
      getSecFilings: async () => [],
    });
    const cli = createTestCliContext({ dataProvider });
    await marketDataCliCommands.find(command => command.name === "filings")!.execute(["000001:SZSE"], cli.context);
    const { result, options } = cli.printed[0]!;
    const print = (format: "text" | "json" | "csv" | "ndjson") => serializeCliResult(result, { ...DEFAULT_CLI_OPTIONS, format, color: false }, options);
    const pane = localFilingRows(payload, false);
    expect(pane.map(row => formatExchangeReleaseDate(row.releasedAt))).toEqual(["27 Nov 2026 00:00 UTC", "27 Nov 2026", "25 Nov 2026"]);
    expect(pane[1]?.filedAt).toBe("2026-11-26T16:00:00.000Z");
    const sec = { filedAt: "2026-11-26T21:00:00.000Z", accessionNumber: "fixture" };
    expect(latestFilingRows([sec], pane, 4).map(row => row.filedAt)).toEqual([instant, sec.filedAt, day, "2026-11-25"]);
    expect(print("text").split("\n").find(line => line.includes("Quarterly report"))).toMatch(/^27 Nov 2026\s+Quarterly report/);
    expect(print("text")).toContain("27 Nov 2026 00:00 UTC");
    expect(print("text")).not.toContain("16:00 UTC");
    expect(result.data.map((row: { date: string; url: string }) => [row.date, row.url])).toEqual([
      [instant, payload.announcements[0]!.url], [day, url], ["2026-11-25", payload.announcements[2]!.url],
    ]);
    const csv = print("csv");
    expect(csv).toContain(`${day},Quarterly report`);
    expect(csv).toContain(`${instant},Timed notice`);
    for (const format of ["json", "ndjson"] as const) {
      expect(print(format)).toContain(`"${day}"`);
      expect(print(format)).toContain(`"${instant}"`);
      expect(print(format)).not.toContain("2026-11-26T16:00:00.000Z");
    }
  } finally {
    request.mockRestore();
  }
});

test("a bare code no source quotes is the listing quote reads it on, named; a code that quotes, or several companies list, stays as typed", async () => {
  const { dataProvider, asked } = frankfurtOnly();
  const o8a = await resolveCliListing("O8A", undefined, { store, dataProvider });
  expect(o8a).toMatchObject({ symbol: "O8A", exchange: "FWB2", key: "O8A:FWB2", request: { symbol: "O8A:FWB2", exchange: "FWB2" }, readAs: "O8A -> FWB2" });

  // A US code keeps its own listing; one the shipped listings know asks nothing at all.
  expect((await resolveCliListing("AAPL", undefined, { store, dataProvider })).key).toBe("AAPL");
  asked.length = 0;
  const known = frankfurtOnly({ knownUsStock: (symbol) => symbol === "AAPL" });
  expect((await resolveCliListing("AAPL", undefined, { store, dataProvider: known.dataProvider })).key).toBe("AAPL");
  expect(known.asked).toEqual([]);
  // Two companies' code goes to neither: the command asks which once its own request fails, as `quote` does.
  expect((await resolveCliListing("2222", undefined, { store, dataProvider })).key).toBe("2222");
  // A source that failed says nothing of the code: no search is made of an outage.
  let searched = 0;
  const outage = frankfurtOnly({
    getQuote: async (symbol) => { throw noProviderError(`No quote provider available for ${symbol}`, { failure: new Error("timed out") }, symbol); },
    search: async () => { searched += 1; return []; },
  });
  expect((await resolveCliListing("O8A", undefined, { store, dataProvider: outage.dataProvider })).key).toBe("O8A");
  expect(searched).toBe(0);
  // `quote` reads the code itself after its own request, so it gets it as typed.
  expect((await resolveCliListing("O8A", undefined, { store, dataProvider }, { listingAbroad: false })).key).toBe("O8A");
});

const config = createDefaultConfig("/tmp/gloom-bare-listing-abroad");

test("ticker and news read a bare code listed abroad alone on that listing, and name it, as quote does", async () => {
  const { dataProvider, asked } = frankfurtOnly();

  let report: any;
  let warnings: string[] = [];
  await ticker("O8A", {
    listingIpo: async () => null,
    initMarketData: async () => ({ config, dataDir: "/tmp/gloom-bare-listing-abroad", store, persistence: { close: () => {} }, dataProvider }) as unknown as MarketContext,
    fail: (message) => { throw new Error(message); },
    printResult: (result) => { report = result.data; warnings = result.warnings ?? []; },
  });
  expect(asked).toContain("financials O8A:FWB2 FWB2");
  expect(asked).not.toContain("financials O8A");
  expect(report).toMatchObject({ symbol: "O8A:FWB2", listing: { exchange: "FWB2", name: "Pelican Aqua Holding Plc" } });
  expect(warnings).toContain("O8A -> FWB2");

  const cli = createTestCliContext({ dataProvider });
  await marketDataCliCommands.find((command) => command.name === "news")!.execute(["O8A"], cli.context);
  const news = cli.printed[0]!;
  expect(news.result.metadata).toMatchObject({ ticker: "O8A:FWB2" });
  expect(news.result.warnings).toEqual(["O8A -> FWB2"]);
  expect(serializeCliResult(news.result, { ...DEFAULT_CLI_OPTIONS, color: false }, news.options)).toContain("Pelican Aqua orders two more wellboats");
});

async function runFrankfurtDes(config: ReturnType<typeof createDefaultConfig>) {
  return (await runFrankfurtDesPrinted(config)).result;
}

async function runFrankfurtDesPrinted(config: ReturnType<typeof createDefaultConfig>) {
  const { dataProvider } = frankfurtOnly();
  const persistence = new AppPersistence(":memory:");
  const fn = createTestCliContext({ config, dataProvider, persistence, store: new TickerRepository(persistence.tickers) });
  fn.context.plugins = getLoadablePlugins();
  try {
    await captureConsole(() => runPaneFunction(["DES", "O8A"], fn.context));
    return fn.printed[0]!;
  } finally {
    persistence.close();
  }
}

test("fn DES routes the bare code to Frankfurt and names the listing in a warning", async () => {
  const prepare = spyOn(paneShot, "prepareDesktopPaneShotView").mockImplementation(() => {});
  const render = spyOn(paneShot, "renderDesktopPaneScreenshot").mockResolvedValue({
    visibleText: "Company overview", rows: [], truncated: false, truncationReasons: [], loadingStateDetected: false,
    errorStateDetected: false, errorStateMarkers: [], emptyStateDetected: false, emptyStateMarkers: [], semanticUi: [],
  });
  try {
    const result = await runFrankfurtDes(config);
    expect(render).toHaveBeenCalledTimes(1);
    expect(result.warnings).toContain("O8A -> FWB2");
    expect(result.data.symbols).toEqual(["O8A:FWB2"]);
    expect(result.failure).toBeUndefined();
  } finally {
    render.mockRestore();
    prepare.mockRestore();
  }
});

test("a rendered table keeps the figures, notices and source beside it, and an empty part the view calls its answer is one", async () => {
  const prepare = spyOn(paneShot, "prepareDesktopPaneShotView").mockImplementation(() => {});
  const shown = { truncated: false, truncationReasons: [], loadingStateDetected: false, errorStateDetected: false, errorStateMarkers: [], emptyStateMarkers: [] };
  const render = spyOn(paneShot, "renderDesktopPaneScreenshot").mockResolvedValueOnce({
    ...shown, visibleText: "Period 30 Jun 2026 FUND VALUE JANE STREET GROUP, LLC $90.44M", emptyStateDetected: false,
    rows: [{ tableIndex: 0, rowIndex: 0, selected: false, cells: [{ columnLabel: "FUND", text: "JANE STREET GROUP, LLC" }, { columnLabel: "VALUE", text: "$90.44M" }] }],
    visibleKeyValues: [{ label: "Period", text: "Period 30 Jun 2026", value: "30 Jun 2026" },
      { label: "Net funds", text: "Net funds -31 63 new, 94 exited", value: "-31", detail: "63 new, 94 exited" }],
    semanticUi: [
      { id: "ui:1", role: "report-notice", label: "13F quarter", actions: [], metadata: { text: "30 Sep holders still being indexed; showing 30 Jun" } },
      { id: "ui:2", role: "report-freshness", label: "13F holders", actions: [], metadata: { source: "SEC EDGAR", status: "not-a-feed", basis: "13F filings", asOf: "2026-06-30" } },
    ],
  }).mockResolvedValueOnce({
    ...shown, visibleText: "TTM yield 0.00% EX-DATE AMOUNT No cash distributions reported.", rows: [], emptyStateDetected: true,
    semanticUi: [{ id: "ui:3", role: "report-empty-answer", label: "Cash distributions", actions: [], metadata: { text: "No cash distributions reported." } }],
    visibleKeyValues: [{ label: "TTM yield", text: "TTM yield 0.00%", value: "0.00%" }, { label: "Fwd yield", text: "Fwd yield —", value: "—" }],
  }).mockResolvedValueOnce({
    // A Period and a count of 0 beside an empty state, which the view does not call its answer, are a view with no data.
    ...shown, visibleText: "Period 30 Sep 2026 Holders 0 No holders reported.", rows: [], semanticUi: [], emptyStateDetected: true,
    visibleKeyValues: [{ label: "Period", text: "Period 30 Sep 2026", value: "30 Sep 2026" }, { label: "Holders", text: "Holders 0", value: "0" }],
  });
  try {
    const held = await runFrankfurtDesPrinted(config);
    const text = serializeCliResult(held.result, DEFAULT_CLI_OPTIONS, held.options);
    expect(text).toContain("30 Sep holders still being indexed; showing 30 Jun\n\nPeriod: 30 Jun 2026\nNet funds: -31 · 63 new, 94 exited");
    expect(held.result.data.freshness).toMatchObject({ source: "SEC EDGAR", asOf: "2026-06-30", status: "not-a-feed" });
    expect(held.result.failure).toBeUndefined();
    const explained = await runFrankfurtDes(config);
    expect(explained.data).toMatchObject({ empty: false, unavailableSymbols: [] });
    expect(explained.failure).toBeUndefined();
    const unexplained = await runFrankfurtDes(config);
    expect(unexplained.failure).toBeDefined();
    expect(paneStateMarkers("Range 1Y Add a series to start the chart").empty).toContain("Add a series to start the chart");
  } finally {
    render.mockRestore();
    prepare.mockRestore();
  }
});

test.skipIf(process.env.GLOOM_TEST_DES_RENDER !== "1")("renders DES in Chrome with fixture data", async () => {
  const profile = process.env.GLOOMBERB_HOME;
  if (!profile) throw new Error("Run this smoke check with bun --no-env-file scripts/smoke-des-render.ts.");
  const result = await runFrankfurtDes(createDefaultConfig(profile));
  expect(result.failure).toBeUndefined();
  expect(result.data).toMatchObject({ source: "dom", empty: false, symbols: ["O8A:FWB2"] });
  expect(result.data.visibleText).toContain("A maritime aqua-service company.");
}, 90_000);

test("the command bar and a $O8A link open the code on the listing search finds for it", async () => {
  const { dataProvider } = frankfurtOnly();
  // A board row or a link opens public listings only; the command bar searches first.
  for (const publicOnly of [false, true]) {
    const tickerRepository = new JsonTickerRepository();
    const target = await resolveTickerOpenTarget({ query: "O8A", tickers: new Map(), dataProvider, tickerRepository, publicOnly });
    expect(target?.ticker.metadata).toMatchObject({ ticker: "O8A", exchange: "FWB2", name: "Pelican Aqua Holding Plc" });
  }
});

// `quote AAPL aapl --json` printed one row, and D05.SI's repeat of D05:SGX could drop out of an export: every entry
// keeps its row, a repeat naming the entry it repeats, in JSON and in CSV.
test("quote exports a row for every repeated entry, naming the entry each repeats", async () => {
  // Exercise a quoted comma even on days without a holiday note.
  const D05 = createTestQuote({ symbol: "D05", name: "DBS Group Holdings, Ltd", price: 41.2, currency: "SGD", listingExchangeName: "SGX", exchangeName: "SGX" });
  const asked: string[] = [];
  const { dataProvider } = frankfurtOnly({
    getQuotesBatch: async (targets) => targets.map((target) => {
      asked.push(`${target.symbol} ${target.exchange ?? ""}`.trim());
      return { target, quote: target.symbol === "AAPL" ? AAPL : D05 };
    }),
  });
  const quote = marketDataCliCommands.find((command) => command.name === "quote")!;
  const run = async (format: "json" | "csv", args: string[]) => {
    const cli = createTestCliContext({ dataProvider }, { format });
    await quote.execute(args, cli.context);
    return cli.printed[0]!;
  };
  const json = await run("json", ["AAPL", "aapl"]);
  expect(json.result.data.map((row: { input?: string; duplicateOf?: string; quote: { price: number } | null }) => [row.input, row.duplicateOf ?? null, row.quote?.price]))
    .toEqual([["AAPL", null, AAPL.price], ["aapl", "AAPL", AAPL.price]]);

  const csv = await run("csv", ["D05:SGX", "D05.SI", "AAPL"]);
  expect(asked.slice(1)).toEqual(["D05:SGX SGX", "AAPL"]);
  const output = serializeCliResult(csv.result, { ...DEFAULT_CLI_OPTIONS, format: "csv", color: false }, csv.options);
  const [header, ...rows] = readRecords(splitCsvFooter(output).csv, ",");
  const input = header!.cells.indexOf("input");
  const duplicate = header!.cells.indexOf("duplicate_of");
  expect(input).toBeGreaterThan(-1);
  expect(duplicate).toBeGreaterThan(-1);
  expect(rows.map(({ cells }) => [cells[input], cells[duplicate]]))
    .toEqual([["D05:SGX", ""], ["D05.SI", "D05:SGX"], ["AAPL", ""]]);
});

test("quote ^vix reports points instead of USD, SPY:NYSE rejects invalid US venue, and BTMM cites FRED publishers", async () => {
  const VIX = createTestQuote({
    symbol: "^VIX", name: "CBOE Volatility Index", price: 21.67, currency: "USD",
    instrumentType: "INDEX", listingExchangeName: "CBOE INDICES", exchangeName: "CBOE INDICES",
  });
  const dataProvider = createTestDataProvider({
    search: async (query) => query.toUpperCase() === "SPY"
      ? [
        { providerId: "test", symbol: "SPY", name: "SPDR S&P 500 ETF Trust", exchange: "ARCA", type: "ETF", currency: "USD" },
        { providerId: "test", symbol: "SPY", name: "SPDR S&P 500 ETF Trust", exchange: "ASX", type: "ETF", currency: "AUD" },
      ]
      : [],
    getQuotesBatch: async (targets) => targets.map((target) => ({ target, quote: target.symbol === "^VIX" ? VIX : null })),
  });
  const quoteCmd = marketDataCliCommands.find((command) => command.name === "quote")!;
  const cli = createTestCliContext({ dataProvider }, { format: "text", color: false });
  await quoteCmd.execute(["^vix"], cli.context);
  const text = serializeCliResult(cli.printed[0]!.result, { ...DEFAULT_CLI_OPTIONS, format: "text", color: false }, cli.printed[0]!.options);
  expect(text).toContain("pts");
  expect(text).not.toContain("USD");

  const deps = { dataProvider, store: { loadTicker: async () => null, listTickers: async () => [] } as never };
  await expect(resolveCliListing("SPY:NYSE", "", deps)).rejects.toThrow(/SPY does not trade on NYSE/);

  const btmm = moneyMarketReport([
    {
      id: "sofr", group: "rates", label: "SOFR", value: 4.35, unit: "percent", change: 1, changeUnit: "basis-points",
      asOf: "2026-12-04", previousAsOf: "2026-12-03", status: "ok", frequency: "daily",
      sourceSeriesIds: ["SOFR"], sourceUrl: "https://fred.stlouisfed.org/series/SOFR",
      percentile: { value: 50, min: 4.1, max: 4.8 }, history: [],
    },
    {
      id: "iorb", group: "rates", label: "IORB", value: 4.40, unit: "percent", change: 0, changeUnit: "basis-points",
      asOf: "2026-12-04", previousAsOf: "2026-12-03", status: "ok", frequency: "daily",
      sourceSeriesIds: ["IORB"], sourceUrl: "https://fred.stlouisfed.org/series/IORB",
      percentile: { value: 50, min: 4.1, max: 4.8 }, history: [],
    },
  ] as never, false);
  expect(btmm.freshness).toMatchObject({
    source: "NY Fed and Federal Reserve Board via FRED",
    publisher: "NY Fed and Federal Reserve Board",
  });
});

test("bare 12-character ISINs and currency-counter listings resolve to their foreign venue", async () => {
  const quotes: Record<string, { symbol: string; name: string; price: number; currency: string; exchange: string }> = {
    "EGS60121C018:EGX": { symbol: "EGS60121C018", name: "Commercial International Bank (Egypt)", price: 123.74, currency: "EGP", exchange: "EGX" },
    "EGS3C251C013.EGP:EGX": { symbol: "EGS3C251C013.EGP", name: "Ezz Steel", price: 141.0, currency: "EGP", exchange: "EGX" },
  };
  const dataProvider = createTestDataProvider({
    search: async (query) => {
      const q = query.trim().toUpperCase();
      if (q === "EGS60121C018") {
        return [{ providerId: "test", symbol: "EGS60121C018", name: "Commercial International Bank (Egypt)", exchange: "EGX", type: "Common Stock", currency: "EGP" }];
      }
      if (q === "EGS3C251C013.EGP") {
        return [{ providerId: "test", symbol: "EGS3C251C013.EGP", name: "Ezz Steel", exchange: "EGX", type: "Common Stock", currency: "EGP" }];
      }
      return [];
    },
    getQuote: async (symbol, exchange) => {
      const key = exchange ? `${symbol.split(":")[0]}:${exchange}` : symbol;
      const row = quotes[key];
      if (!row) throw notATicker(symbol);
      return createTestQuote(row.symbol, {
        name: row.name,
        price: row.price,
        currency: row.currency,
        exchangeName: row.exchange,
        listingExchangeName: row.exchange,
      });
    },
  });
  const deps = { dataProvider, store: { loadTicker: async () => null, loadAllTickers: async () => [] } as never };
  const cib = await resolveCliListing("EGS60121C018", null, deps);
  expect(cib.key).toBe("EGS60121C018:EGX");
  expect(cib.exchange).toBe("EGX");
  const ezz = await resolveCliListing("EGS3C251C013.EGP", null, deps);
  expect(ezz.key).toBe("EGS3C251C013.EGP:EGX");
  expect(ezz.exchange).toBe("EGX");
});
