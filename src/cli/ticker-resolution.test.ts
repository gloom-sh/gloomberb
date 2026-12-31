import { addTickerToPortfolio, addTickerToWatchlist, setManualPortfolioPosition } from "../portfolio/mutations";
import { afterEach, expect, test } from "bun:test";
import { AppPersistence } from "../data/app-persistence";
import { TickerRepository } from "../data/ticker-repository";
import { createTestDataProvider, createTestQuote } from "../test-support/data-provider";
import { createTestTicker } from "../test-support/ticker";
import type { DataProvider, InstrumentSearchResult } from "../types/data-provider";
import type { Quote } from "../types/financials";
import type { TickerChanges } from "../types/ticker-changes";
import { ListingArgError, savedListingName, tradingBoardNote } from "./listing-arg";
import { connectionHealth, GLOOM_CLOUD_HTTP_CONNECTION_ID } from "../core/connection-health";
import { ApiRequestError, markAskedTwice } from "../api-client/errors";
import { createProviderMiss, ProviderBusyError, SEARCH_BUSY_MESSAGE } from "../sources/provider-errors";
import { ListingChoiceError, resolveCliTicker, resolveTickerForCli, resolveTickersForCli } from "./ticker-resolution";
import { addSymbol, addSymbols, resolveListTicker, failedReason, failedRow, summarizeSymbolRows, type SymbolRow } from "./symbol-rows";
import { resetBoardCoins } from "./board-coins";
import { listLookups, RequestAllowance } from "../tickers/batched-lookups";
import { resolveCompanyLogoSrc } from "../components/company-logo";
import { parsePublicTickerKey } from "../utils/exchanges";
import { tickerDisplayName } from "../portfolio/column-values";
import { resolveOptionsTarget } from "../utils/options";
import { setCloudApiFetchTransport } from "../api-client";
import { GloomberbCloudProvider } from "../sources/gloomberb-cloud";
import { AssetDataRouter } from "../sources/provider-router";
import { createCapabilityInvoker } from "../renderers/electrobun/view/remote/capability-invoker";
import { createTempDbPath, removeTempDbFiles } from "../test-support/temp-db";
import type { MarketDataRequestContext } from "../types/data-provider";

const persistences: AppPersistence[] = [];

test("logo lookups preserve a foreign listing's venue instead of routing through a bare symbol", () => {
  expect(resolveCompanyLogoSrc({ symbol: "9999", exchange: "JPX" })).toBe(resolveCompanyLogoSrc({ symbol: "9999:JPX" }));
  expect(resolveCompanyLogoSrc({ symbol: "BA", exchange: "LSE" })).not.toBe(resolveCompanyLogoSrc({ symbol: "BA", exchange: "NYSE" }));
});

afterEach(() => {
  setCloudApiFetchTransport(null);
  for (const persistence of persistences.splice(0)) persistence.close();
  removeTempDbFiles();
});

test("names a new listing from its own quote, not a catalogue row filed under another company", async () => {
  const quote = { symbol: "BA.L", price: 20.23, currency: "GBP", change: 0, changePercent: 0, lastUpdated: 1 };
  for (const [served, name] of [
    [{ ...quote, name: "BAE Systems plc", listingExchangeName: "LSE" }, "BAE Systems plc"],
    // Boeing's bare line, cached without a listing, must not rename the record.
    [{ ...quote, symbol: "BA", name: "Boeing Co/The", currency: "USD" }, "Boeing Co/The"],
  ] as const) {
    const persistence = new AppPersistence(":memory:");
    persistences.push(persistence);
    const store = new TickerRepository(persistence.tickers);
    const dataProvider = createTestDataProvider({
      search: async () => [
        { providerId: "test", symbol: "BA", name: "Boeing Co/The", exchange: "NYSE", currency: "USD", type: "Common Stock" },
        { providerId: "test", symbol: "BA", name: "Boeing Co/The", exchange: "LSE", currency: "GBp", type: "Common Stock" },
      ],
      getQuote: async (symbol, exchange) => {
        expect([symbol, exchange]).toEqual(["BA", "LSE"]);
        return served as Quote;
      },
    });

    const ticker = await resolveTickerForCli("BA:LSE", store, dataProvider);
    expect(ticker.metadata).toMatchObject({ exchange: "LSE", name });
    expect((await store.loadTicker(ticker.metadata.ticker))?.metadata.name).toBe(name);
  }
});

function tickerStore() {
  const persistence = new AppPersistence(":memory:");
  persistences.push(persistence);
  return new TickerRepository(persistence.tickers);
}

const failed = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error as ListingArgError);

test("a bare symbol no quote settles goes to the listing `quote` reads, and every listing a failure offers adds that listing", async () => {
  const row = { providerId: "test", currency: "EUR", type: "Common Stock" };
  const listings: Record<string, Array<{ name: string; exchange: string }>> = {
    "123": [{ name: "Sassy Gold Corp.", exchange: "FWB2" }, { name: "Sassy Gold Corp", exchange: "XSTU" }],
    "2222": [{ name: "Kotobuki Spirits Co., Ltd.", exchange: "JPX" }, { name: "Saudi Arabian Oil Co.", exchange: "TADAWUL" }],
  };
  const quoted = new Set(["123:XSTU", "123:FWB2", "2222:JPX", "2222:TADAWUL"]);
  const dataProvider = createTestDataProvider({
    search: async (query) => (listings[query.split(":")[0]!] ?? []).map((listing) => ({ ...row, symbol: query.split(":")[0]!, ...listing })),
    // Neither bare code has a quote of its own, as the service answers both.
    getQuote: async (symbol, exchange) => {
      if (!quoted.has(symbol) && !quoted.has(`${symbol}:${exchange}`)) throw new Error(`Not a ticker: ${symbol}.`);
      return createTestQuote({ symbol, currency: "EUR", listingExchangeName: exchange });
    },
  });
  const store = tickerStore();
  const retry = (key: string) => `gloom watchlist add Growth ${key}`;

  // One company: its first listing in search order with a quote, as `quote 123` reads it.
  const sassy = await resolveCliTicker("123", store, dataProvider, undefined, { retry });
  expect(sassy.ticker.metadata.exchange).toBe("FWB2");
  expect(sassy.notes).toEqual(["123 -> FWB2 (other listings: XSTU)"]);

  // Several companies: no listing is the answer, and each one offered is one the command takes.
  const choose = await failed(resolveCliTicker("2222", store, dataProvider, undefined, { retry }));
  expect(choose).toBeInstanceOf(ListingArgError);
  expect(choose?.message).toBe("Choose an exchange for 2222.");
  const offered = [...(choose?.details ?? "").matchAll(/try: gloom watchlist add Growth (\S+)\)/g)].map((match) => match[1]!);
  expect(offered).toEqual(["2222:JPX", "2222:TADAWUL"]);
  for (const key of offered) {
    expect(savedListingName((await resolveCliTicker(key, store, dataProvider)).ticker).key).toBe(key);
  }
});

test("a symbol search no longer lists says it stopped trading, and a venue it is not on names the ones it is", async () => {
  const twitter = createTestQuote({ symbol: "TWTR", price: 53.86, lastUpdated: Date.parse("2022-10-27T23:59:59.953Z"), stale: true });
  const fund = { providerId: "test", symbol: "IEO", name: "iShares U.S. Oil & Gas Exploration & Production ETF", currency: "USD", type: "ETF" };
  const dataProvider = createTestDataProvider({
    search: async (query) => query.startsWith("IEO") ? [{ ...fund, exchange: "BATS" }, { ...fund, exchange: "IEX" }] : [],
    getQuote: async (symbol, exchange) => symbol === "TWTR" ? twitter : createTestQuote({ symbol, listingExchangeName: exchange }),
  });
  const store = tickerStore();

  expect((await failed(resolveCliTicker("TWTR", store, dataProvider)))?.message)
    .toBe("TWTR: no longer trading since 2022-10-27 (last price $53.86).");
  // A quote that is merely behind is no reason to say so.
  expect((await failed(resolveCliTicker("TWTR", store, createTestDataProvider({
    getQuote: async () => ({ ...twitter, lastUpdated: Date.now() - 10 * 24 * 60 * 60_000 }),
  }))))?.message).toBe('No ticker match found for "TWTR".');

  const arca = await failed(resolveCliTicker("IEO:ARCA", store, dataProvider));
  expect(arca?.message).toBe("IEO does not trade on ARCA. IEO trades on: BATS, IEX.");
  for (const exchange of ["BATS", "IEX"]) {
    expect((await resolveCliTicker(`IEO:${exchange}`, store, dataProvider)).ticker.metadata.exchange).toBe(exchange);
  }
});

test("a symbol whose search the service refused is looked up again, never reported as not found", async () => {
  const nvda = { providerId: "test", symbol: "NVDA", name: "NVIDIA Corporation", exchange: "NASDAQ", currency: "USD", type: "Common Stock" };
  const lookUp = async (refusals: number) => {
    const persistence = new AppPersistence(":memory:");
    persistences.push(persistence);
    let refused = 0;
    const dataProvider = createTestDataProvider({
      // Search reads a refused request as no match; connection health is what saw it fail.
      search: async (query) => {
        if (query !== "NVDA") return [];
        if (refused < refusals) {
          refused += 1;
          connectionHealth.reportRequest(GLOOM_CLOUD_HTTP_CONNECTION_ID, {
            operation: "GET /market/search", success: false, latencyMs: refused, error: new Error("Anonymous market rate limit exceeded"),
          });
          return [];
        }
        return [nvda];
      },
    });
    const retries: number[] = [];
    const results = await resolveTickersForCli(["NVDA", "XXXXX"], new TickerRepository(persistence.tickers), dataProvider, undefined, {
      retryWaitsMs: [0, 0], onRetry: (count) => retries.push(count),
    });
    return { retries, outcomes: results.map((result) => result.ticker?.metadata.ticker ?? result.error?.message) };
  };

  expect(await lookUp(0)).toEqual({ retries: [], outcomes: ["NVDA", 'No ticker match found for "XXXXX".'] });
  expect(await lookUp(1)).toEqual({ retries: [2], outcomes: ["NVDA", 'No ticker match found for "XXXXX".'] });
  // Still refused after the last wait: neither symbol is called not found.
  const refusedThroughout = await lookUp(3);
  expect(refusedThroughout.retries).toEqual([2, 2]);
  expect(refusedThroughout.outcomes.every((outcome) => outcome?.startsWith("Could not look up"))).toBe(true);

  // A search no source answered in time is busy with no request failed yet: looked up again too.
  // 2 Nov 2026: seven symbols of a 300-name add ended "Search is busy" with no new look.
  const retries: number[] = [];
  const [entry] = await resolveTickersForCli(["NVDA"], tickerStore(), createTestDataProvider({
    search: async () => { if (retries.length === 0) throw new ProviderBusyError(SEARCH_BUSY_MESSAGE); return [nvda]; },
  }), undefined, { retryWaitsMs: [0, 0], onRetry: (count) => retries.push(count) });
  expect({ retries, ticker: entry?.ticker?.metadata.ticker }).toEqual({ retries: [1], ticker: "NVDA" });
});

test("a symbol the service answered nothing for stays not found while it refuses the others, never offered to try again", async () => {
  // 6 Nov 2026: a book's 46 refused symbols came back with "Try again in a minute", and that command returned the same 46.
  const looked: string[][] = [];
  const dataProvider = createTestDataProvider({
    search: async (query) => {
      connectionHealth.reportRequest(GLOOM_CLOUD_HTTP_CONNECTION_ID, {
        operation: "GET /market/search", success: false, latencyMs: looked.length, error: new Error("Anonymous market rate limit exceeded"),
      });
      return [];
    },
    getQuote: async (symbol) => { throw new Error(`Not a ticker: ${symbol}.`); },
  });
  // The batch answers XXXXX, found nothing; NVDA's search it leaves out, as a refused query.
  dataProvider.searchBatch = async (queries) => {
    looked.push([...queries]);
    return new Map(queries.filter((query) => query.startsWith("XXXXX")).map((query) => [query, []]));
  };
  dataProvider.getQuotesBatch = async (targets) => targets.map((target) => ({ target, quote: null, error: `Not a ticker: ${target.symbol}.` }));
  const retries: number[] = [];
  const results = await resolveTickersForCli(["NVDA", "XXXXX"], tickerStore(), dataProvider, undefined, {
    retryWaitsMs: [0, 0], onRetry: (count) => retries.push(count),
  });
  expect(retries).toEqual([1, 1]);
  expect(results.map((result) => result.error?.message)).toEqual([
    "Could not look up NVDA: Gloom Cloud did not answer. Try again in a minute.",
    'No ticker match found for "XXXXX".',
  ]);
});

test("what cannot be a symbol fails before any request, and never makes a list wait to look it up again", async () => {
  // Before, `$$$` and `N/A` were searched, failed with the refused requests around them, and were looked up
  // again after waits of 6, 15 and 30 s before being blamed on Gloom Cloud.
  const nvda = { providerId: "test", symbol: "NVDA", name: "NVIDIA Corporation", exchange: "NASDAQ", currency: "USD", type: "Common Stock" };
  const asked: string[] = [];
  const dataProvider = createTestDataProvider({
    search: async (query) => {
      asked.push(query);
      // Another request of the list was refused meanwhile, as when the service limits the rate.
      connectionHealth.reportRequest(GLOOM_CLOUD_HTTP_CONNECTION_ID, {
        operation: "GET /market/search", success: false, latencyMs: asked.length, error: new Error("Anonymous market rate limit exceeded"),
      });
      return query === "NVDA" ? [nvda] : [];
    },
    getQuote: async (symbol) => {
      asked.push(symbol);
      return createTestQuote({ symbol, listingExchangeName: "NASDAQ", exchangeName: "NASDAQ" });
    },
  });
  const retries: number[] = [];
  const junk = ["$$$", "N/A", "--", "-", "1.899", "2.582,52"];
  const results = await resolveTickersForCli([...junk, "NVDA"], tickerStore(), dataProvider, undefined, {
    retryWaitsMs: [60_000], onRetry: (count) => retries.push(count),
  });
  expect(retries).toEqual([]);
  // Only NVDA, in the spellings its search tries, was asked for.
  expect(asked.every((query) => query.replace(/[.-]/g, "") === "NVDA")).toBe(true);
  expect(results.map((result) => result.ticker?.metadata.ticker ?? result.error?.message)).toEqual([
    "$$$ is not a symbol.", "N/A is not a symbol.", "-- is not a symbol.", "- is not a symbol.",
    "1.899 is a number, not a symbol.", "2.582,52 is a number, not a symbol.", "NVDA",
  ]);
  expect(results.slice(0, junk.length).map((result) => failedRow(result.input, result.error!).status)).toEqual(junk.map(() => "not_a_symbol"));
});

test("batched answers that leave a symbol out, answer it with nothing, or come back out of order still give each symbol of a list its own listing", async () => {
  const row = (symbol: string) => ({ providerId: "test", symbol, name: `${symbol} Corp`, exchange: "NYSE", currency: "USD", type: "Common Stock" });
  const quote = (symbol: string) => createTestQuote({ symbol, name: `${symbol} Corp`, listingExchangeName: "NYSE", exchangeName: "NYSE", lastUpdated: Date.now() });
  const alone = { search: [] as string[], changes: [] as string[], quote: [] as string[] };
  const dataProvider = createTestDataProvider({
    // BBB is left out, CCC answered with no rows, and a query no symbol asked for is answered too.
    searchBatch: async () => new Map([["AAA", [row("AAA")]], ["CCC", []], ["DDD", [row("DDD")]], ["EEE", [row("EEE")]]]),
    search: async (query) => {
      alone.search.push(query);
      return [row(query)];
    },
    // AAA and BBB have nothing on record, CCC moved long ago, and DDD is left out.
    getTickerChangesBatch: async () => new Map<string, TickerChanges | null>([["AAA", null], ["BBB", null], ["CCC", {
      symbol: "CCC", moved: { symbol: "CCCX", name: "Old CCC Inc.", hops: [{ from: "CCC", to: "CCCX", date: "2015-01-02" }] },
      formerly: null, listedName: "CCC Corp", changes: [{ from: "CCC", to: "CCCX", date: "2015-01-02" }],
    }]]),
    getTickerChanges: async (symbol) => {
      alone.changes.push(symbol);
      return null;
    },
    // Answered in reverse, as copies of the targets; CCC left out and BBB answered with no quote.
    getQuotesBatch: async (targets) => targets.map(({ symbol, exchange }) => ({ target: { symbol, exchange }, quote: symbol === "BBB" ? null : quote(symbol) }))
      .filter(({ target }) => target.symbol !== "CCC").reverse(),
    getQuote: async (symbol) => {
      alone.quote.push(symbol);
      return quote(symbol);
    },
  });
  const results = await resolveTickersForCli(["AAA", "BBB", "CCC", "DDD"], tickerStore(), dataProvider, undefined, { retryWaitsMs: [] });
  expect(results.map((result) => [result.input, result.ticker?.metadata.ticker, result.ticker?.metadata.name])).toEqual([
    ["AAA", "AAA", "AAA Corp"], ["BBB", "BBB", "BBB Corp"], ["CCC", "CCC", "CCC Corp"], ["DDD", "DDD", "DDD Corp"],
  ]);
  expect(results.find((result) => result.input === "CCC")?.change).toMatchObject({ tradesAs: "CCCX" });
  // What a batch did not answer is asked one at a time, and only that.
  expect(alone.search.sort()).toEqual(["BBB", "CCC"]);
  expect(alone.changes).toEqual(["DDD"]);
  expect(alone.quote.sort()).toEqual(["BBB", "CCC"]);
});

test("a signed-out list asks a query its batch found nothing for alone after that, never in another batch, and says how long it waits for the allowance", async () => {
  // A 300-symbol paste asked 14 such queries in a second batch, which spent the list allowance's last units and held
  // the command a minute after its report.
  const batches: string[][] = [];
  const alone: string[] = [];
  const dataProvider = createTestDataProvider({
    searchBatch: async (queries) => {
      batches.push([...queries]);
      return new Map(queries.map((query) => [query, []]));
    },
    search: async (query) => {
      alone.push(query);
      return [];
    },
  });
  let clock = 0;
  const waits: number[] = [];
  const allowance = (units: number) => new RequestAllowance(units, 60_000, () => clock, async (ms) => { clock += ms; }, (ms) => waits.push(ms));
  const lookups = listLookups(dataProvider, { allowances: { shared: allowance(10), listLookups: allowance(1) } })!;
  expect(await lookups.search("ZZZZ")).toEqual([]);
  expect(await lookups.search("ZZZZ")).toEqual([]);
  expect({ batches, alone, waits }).toEqual({ batches: [["ZZZZ"]], alone: ["ZZZZ", "ZZZZ"], waits: [] });
  // The list allowance is spent: the next batch waits out the window and the trip's margin, told before it starts.
  await lookups.searchBatch!(["YYYY"]);
  expect(waits).toEqual([61_000]);
});

test("an add names the rows a bare symbol landed off the list's main venues, never one typed with the venue it went to", () => {
  // A US and London paste's DANGCEM:NGX and DANGCEM.LG were named as "landed outside the list's main venues".
  const row = (input: string, symbol: string, exchange: string): SymbolRow => ({
    input, status: "added", listing: `${symbol}:${exchange}`, symbol, exchange, name: null, message: null, notes: null, hint: null,
  });
  const rows = [
    ...["AAPL", "MSFT", "NVDA", "AMZN", "META", "GOOG", "JPM", "XOM", "KO", "PEP", "WMT", "V", "MA", "HD", "CVX", "PG"]
      .map((symbol) => row(symbol, symbol, "NASDAQ")),
    ...["SHEL", "BP", "HSBA", "AZN"].map((symbol) => row(`${symbol}:LSE`, symbol, "LSE")),
    row("DANGCEM:NGX", "DANGCEM", "NGX"), row("MTNN.LG", "MTNN", "NGX"), row("SAP", "SAP", "XETRA"),
  ];
  expect(summarizeSymbolRows(rows, "add", 0)).toBe("23 added; 1 landed outside the list's main venues (US, LSE): SAP as SAP:XETRA.");
});

test("a list of US terminal codes asks its searches and changes in the first batches, not a small request per code", async () => {
  // Rows of a pasted 300-name sheet: each code's search and change went out alone as its lookup reached it, about
  // fifty change requests of one to four symbols that spent a signed-out caller's list allowance before the list did.
  const codes = ["GT US Equity", "OPTU US Equity", "DISH US Equity", "PSKY US Equity", "SPR US Equity", "JWN US Equity"];
  const symbols = codes.map((code) => code.split(" ")[0]!);
  const row = (symbol: string) => ({ providerId: "test", symbol, name: `${symbol} Inc.`, exchange: "NYSE", currency: "USD", type: "Common Stock" });
  const quote = (symbol: string) => createTestQuote({ symbol, name: `${symbol} Inc.`, listingExchangeName: "NYSE", exchangeName: "NYSE", lastUpdated: Date.now() });
  const batches = { search: [] as string[][], changes: [] as string[][] };
  const alone = { search: [] as string[], changes: [] as string[] };
  const dataProvider = createTestDataProvider({
    searchBatch: async (queries) => {
      batches.search.push([...queries]);
      return new Map(queries.map((query) => [query.toUpperCase(), symbols.includes(query.toUpperCase()) ? [row(query.toUpperCase())] : []]));
    },
    search: async (query) => {
      alone.search.push(query);
      return symbols.includes(query.toUpperCase()) ? [row(query.toUpperCase())] : [];
    },
    getTickerChangesBatch: async (asked) => {
      batches.changes.push([...asked]);
      return new Map(asked.map((symbol) => [symbol, null]));
    },
    getTickerChanges: async (symbol) => {
      alone.changes.push(symbol);
      return null;
    },
    getQuotesBatch: async (targets) => targets.map((target) => ({ target, quote: quote(target.symbol) })),
    getQuote: async (symbol) => quote(symbol),
  });
  const results = await resolveTickersForCli(codes, tickerStore(), dataProvider, undefined, { retryWaitsMs: [] });
  expect(results.map((result) => result.ticker?.metadata.ticker ?? result.error?.message)).toEqual(symbols);
  expect(batches.changes).toEqual([symbols]);
  expect(batches.search[0]).toEqual(expect.arrayContaining(symbols));
  expect(alone).toEqual({ search: [], changes: [] });
});

test("a symbol whose company moved says where it trades now, as watchlist and portfolio adds print it; the symbol renamed into prints nothing", async () => {
  const fund = { providerId: "test", symbol: "FB", name: "ProShares S&P 500 Dynamic Daily Buffer ETF", exchange: "BATS", currency: "USD", type: "ETF" };
  const changes: Record<string, TickerChanges> = {
    FB: {
      symbol: "FB",
      moved: { symbol: "META", name: "Meta Platforms, Inc.", hops: [{ from: "FB", to: "META", date: "2022-06-09" }] },
      formerly: null,
      listedName: null,
      changes: [{ from: "FB", to: "META", date: "2022-06-09" }],
    },
    TRCH: {
      symbol: "TRCH",
      moved: { symbol: "MMATQ", name: null, hops: [{ from: "TRCH", to: "MMAT", date: "2021-07-06" }, { from: "MMAT", to: "MMATQ", date: "2024-08-21" }] },
      formerly: null,
      listedName: null,
      changes: [{ from: "TRCH", to: "MMAT", date: "2021-07-06" }],
    },
  };
  const provider = (getTickerChanges: DataProvider["getTickerChanges"]) => createTestDataProvider({
    search: async (query) => query === "FB" ? [fund] : [],
    getQuote: async (symbol) => {
      if (symbol !== "FB") throw new Error(`Not a ticker: ${symbol}.`);
      return createTestQuote({ symbol, name: fund.name, listingExchangeName: "BATS", lastUpdated: Date.now() });
    },
    getTickerChanges,
  });
  const online = provider(async (symbol) => changes[symbol] ?? null);

  const fb = await resolveCliTicker("FB", tickerStore(), online);
  expect(fb.notes).toEqual(["FB now lists ProShares S&P 500 Dynamic Daily Buffer ETF; FB was Meta Platforms before, now META (changed 2022-06-09)"]);
  expect(fb.change).toMatchObject({ kind: "moved", tradesAs: "META", listed: "ProShares S&P 500 Dynamic Daily Buffer ETF" });
  // Nothing lists the old symbol any more: the failure says where it went.
  expect((await failed(resolveCliTicker("TRCH", tickerStore(), online)))?.message)
    .toBe('No ticker match found for "TRCH". TRCH became MMAT on 2021-07-06, then MMATQ on 2024-08-21.');

  // A symbol with no change, or an offline service, adds nothing and fails nothing.
  const offline = provider(async () => { throw new Error("fetch failed"); });
  for (const dataProvider of [offline, provider(async () => null)]) {
    expect(await resolveCliTicker("FB", tickerStore(), dataProvider)).toMatchObject({ notes: [], change: null });
  }
  // The symbol a company renamed into is what was typed: the change is data, not a line.
  const renamedInto = provider(async () => ({ ...changes.FB!, moved: null, formerly: [{ from: "OLDFB", to: "FB", date: "2022-06-09" }] }));
  expect(await resolveCliTicker("FB", tickerStore(), renamedInto)).toMatchObject({ notes: [], change: { kind: "formerly" } });
});

test("a symbol several companies list names their listings and, when its own company moved, where it went, on its own and in a list", async () => {
  const row = { providerId: "test", symbol: "NEP", currency: "EUR", type: "Common Stock" };
  const dataProvider = createTestDataProvider({
    // Search no longer lists the US NEP, only two other companies' lines; its own quote stopped when it became XIFR.
    search: async (query) => query.startsWith("NEP")
      ? [{ ...row, name: "Nep Realty & Industry Public Company Ltd.", exchange: "SET" }, { ...row, name: "Sloman Neptun Schiffahrts-AG", exchange: "XHAM" }]
      : [],
    getQuote: async (symbol, exchange) => createTestQuote({
      symbol, name: "NextEra Energy Partners, LP", listingExchangeName: exchange || "NYSE", price: 10.47, stale: true,
      lastUpdated: Date.parse("2025-02-01T00:16:00Z"),
    }),
    getTickerChanges: async (symbol) => symbol === "NEP" ? {
      symbol: "NEP",
      moved: { symbol: "XIFR", name: "XPLR Infrastructure, LP", hops: [{ from: "NEP", to: "XIFR", date: "2025-02-03" }] },
      formerly: null,
      listedName: null,
      changes: [{ from: "NEP", to: "XIFR", date: "2025-02-03" }],
    } : null,
  });
  const retry = (key: string) => `gloom watchlist add Growth ${key}`;

  const alone = await failed(resolveCliTicker("NEP", tickerStore(), dataProvider, undefined, { retry }));
  expect(alone).toBeInstanceOf(ListingChoiceError);
  expect(alone?.message).toBe("Choose an exchange for NEP.");
  expect(alone?.details?.split("\n").at(-1)).toBe("NEP became XIFR on 2025-02-03: `gloom watchlist add Growth XIFR`");

  // A list's line says the same in one line, also past the length that skips change lookups for the rest.
  for (const symbols of [["NEP", "ZZ"], ["NEP", ...Array.from({ length: 10 }, (_, index) => `ZZ${index}`)]]) {
    const [nep] = await resolveTickersForCli(symbols, tickerStore(), dataProvider, undefined, { retry, retryWaitsMs: [] });
    const failure = failedRow("NEP", nep!.error!);
    expect(failure.choices?.map((choice) => choice.key)).toEqual(["NEP:SET", "NEP:XHAM"]);
    expect(failedReason(failure, "NEP")).toBe("Choose an exchange for NEP: NEP:SET, NEP:XHAM; NEP became XIFR on 2025-02-03");
  }
});

test("a bare symbol whose line stopped trading as its company moved needs a choice, and one whose quote was refused is looked at again before it counts as trading", async () => {
  const day = 24 * 60 * 60_000;
  // Rite Aid's old line: search's bare US row names no venue, and neither does the quote that says it stopped.
  const rad = { providerId: "test", symbol: "RAD", name: "RAD", exchange: "", currency: "USD", type: "Common Stock" };
  const oldco = { ...rad, symbol: "OLDCO", name: "Oldco Inc.", exchange: "NYSE" };
  const changes: Record<string, TickerChanges> = {
    RAD: { symbol: "RAD", moved: { symbol: "RADCQ", name: null, hops: [{ from: "RAD", to: "RADCQ", date: "2023-10-17" }] },
      formerly: null, listedName: null, changes: [{ from: "RAD", to: "RADCQ", date: "2023-10-17" }] },
  };
  const ended = (symbol: string, exchange?: string) => createTestQuote({
    symbol, price: 0.65, lastUpdated: Date.now() - 1_000 * day, stale: true,
    ...exchange ? { listingExchangeName: exchange, exchangeName: exchange } : {},
    delisting: { status: "inactive", lastTradeDate: "2023-10-13", historyStart: "2019-04-22" },
  });
  /** A source that refuses OLDCO's quote this many times while it limits the rate, as connection health sees it. */
  const source = (refusals: number) => {
    let refused = 0;
    return createTestDataProvider({
      search: async (query) => query === "RAD" ? [rad] : query === "OLDCO" ? [oldco] : [],
      getQuote: async (symbol, exchange) => {
        if (symbol === "RAD") return ended("RAD");
        if (refused < refusals) {
          refused += 1;
          connectionHealth.reportRequest(GLOOM_CLOUD_HTTP_CONNECTION_ID, {
            operation: "POST /market/quotes", success: false, latencyMs: refused, error: new Error("Anonymous market rate limit exceeded"),
          });
          throw new Error("Anonymous market rate limit exceeded");
        }
        return ended("OLDCO", exchange || "NYSE");
      },
      getTickerChanges: async (symbol) => changes[symbol] ?? null,
    });
  };

  // A listing named in a feed's capitals reads as a name: Chesapeake Energy, never CHESAPEAKE ENERGY CORP or its successor's.
  const chk = { ...rad, symbol: "CHK", name: "CHESAPEAKE ENERGY CORP" };
  const chesapeake = createTestDataProvider({
    search: async (query) => query === "CHK" ? [chk] : [],
    getQuote: async () => ({ ...ended("CHK"), name: "CHESAPEAKE ENERGY CORP" }),
    getTickerChanges: async () => ({ symbol: "CHK", moved: { symbol: "EXE", name: "EXPAND ENERGY CORP", hops: [{ from: "CHK", to: "EXE", date: "2024-10-02" }] },
      formerly: null, listedName: null, changes: [{ from: "CHK", to: "EXE", date: "2024-10-02" }] }),
  });
  const [renamed] = await addSymbols({ symbols: ["CHK"], store: tickerStore(), dataProvider: chesapeake, add: (ticker) => ({ ticker, changed: true }) });
  expect(renamed?.message).toBe("Chesapeake Energy (CHK) stopped trading 2024-10-02, now EXE");

  const rows = await addSymbols({ symbols: ["RAD", "OLDCO"], store: tickerStore(), dataProvider: source(0), add: (ticker) => ({ ticker, changed: true }) });
  expect(rows.map((row) => [row.status, row.message ?? null, row.tradesAs ?? null])).toEqual([
    ["needs_choice", "RAD stopped trading 2023-10-17, now RADCQ", "RADCQ"],
    ["needs_choice", "OLDCO:NYSE (Oldco Inc.): Last traded 13 Oct 2023 (last price $0.65)", null],
  ]);
  // Saved already, as an add before this check left it, its old line is no listing under the symbol now.
  const saved = tickerStore();
  await saved.saveTicker(createTestTicker("RAD", "RAD", { exchange: "" }));
  const again = await addSymbols({ symbols: ["RAD", "OLDCO"], store: saved, dataProvider: source(0), add: (ticker) => ({ ticker, changed: true }) });
  expect(again[0]).toMatchObject({ status: "needs_choice", message: "RAD stopped trading 2023-10-17, now RADCQ" });

  const lookUp = async (refusals: number) => {
    const retries: number[] = [];
    const [, entry] = await resolveTickersForCli(["RAD", "OLDCO"], tickerStore(), source(refusals), undefined, {
      retryWaitsMs: [0, 0], onRetry: (count) => retries.push(count),
    });
    return { retries, ended: entry?.ended ?? null, error: entry?.error?.message ?? null };
  };
  // Refused through the first look (its own quote, then the match's): looked at again, and checked as a first look checks it.
  expect(await lookUp(2)).toEqual({ retries: [1], ended: "OLDCO:NYSE (Oldco Inc.): Last traded 13 Oct 2023 (last price $0.65)", error: null });
  // Refused throughout: not looked up, never taken as trading.
  expect(await lookUp(10)).toEqual({ retries: [1, 1], ended: null, error: "Could not look up OLDCO: Gloom Cloud did not answer. Try again in a minute." });
  // A quote the service fails for the listing itself, on every look, while other requests are refused: no wait, and the
  // match stands (review: it cost both waits and ended as "did not answer").
  for (const own of [createProviderMiss("Cloud quotes are unavailable for OLDCO"), markAskedTwice(new ApiRequestError("Quote source failed", 500))]) {
    const retries: number[] = [];
    const failing = createTestDataProvider({
      search: async (query) => query === "OLDCO" ? [oldco] : [],
      getQuote: async () => {
        connectionHealth.reportRequest(GLOOM_CLOUD_HTTP_CONNECTION_ID, {
          operation: "POST /market/quotes", success: false, latencyMs: retries.length + Math.random(), error: own,
        });
        throw own;
      },
    });
    const [entry] = await resolveTickersForCli(["OLDCO"], tickerStore(), failing, undefined, { retryWaitsMs: [0, 0], onRetry: (count) => retries.push(count) });
    expect({ retries, ticker: entry?.ticker?.metadata.ticker ?? null, error: entry?.error?.message ?? null }, own.message)
      .toEqual({ retries: [], ticker: "OLDCO", error: null });
  }
});

// A bank paste stored ZION:IEX, FRC:BMV and SBNY as if they quoted, and BRK.B beside BRK-B.
test("a list add never stores a listing that cannot quote or stopped trading silently, and one share class is one row", async () => {
  const day = 24 * 60 * 60_000;
  const row = (symbol: string, exchange: string, name: string) => ({ providerId: "test", symbol, name, exchange, currency: "USD", type: "Common Stock" });
  const rows: Record<string, InstrumentSearchResult[]> = {
    // Search lists a quote-less IEX line first; the symbol's own quote names its NASDAQ listing.
    QLES: [row("QLES", "IEX", "Quoteless Bancorp")],
    "ZION:IEX": [row("ZION", "IEX", "Zions Bancorporation N.A.")],
    "0011:HKEX": [{ ...row("0011", "HKEX", "Hang Seng Bank Limited"), currency: "HKD", withdrawal: { on: "2026-01-27", reason: null } }],
    ZION: [row("ZION", "IEX", "Zions Bancorporation N.A.")],
    // A failed bank: search still lists its old NASDAQ line, while the symbol's own quote is an OTC line that stopped.
    DEADB: [row("DEADB", "NASDAQ", "Dead Bank-New York NY")],
    // Merged away: search answers its old name with the company it went to.
    COMERICA: [{ ...row("FITB", "NASDAQ", "Fifth Third Bancorp"), searchAliases: ["COMERICA INC"],
      formerIssuer: { symbol: "CMA", name: "COMERICA INC", until: "2026-02-02", successor: { symbol: "FITB", name: "Fifth Third Bancorp" } } }],
  };
  const quotes: Record<string, Quote> = {
    "DEADB|": createTestQuote({ symbol: "DEADB", price: 0.95, lastUpdated: Date.now() - 270 * day, stale: true, listingExchangeName: "OTC", exchangeName: "OTC" }),
    "DEADB|NASDAQ": createTestQuote({ symbol: "DEADB", price: 0.18, listingExchangeName: "NASDAQ", exchangeName: "NASDAQ" }),
    "BRK.B|": createTestQuote({ symbol: "BRK.B", name: "Berkshire Hathaway Inc.", listingExchangeName: "NYSE", exchangeName: "NYSE" }),
    "BRK-B|": createTestQuote({ symbol: "BRK-B", name: "Berkshire Hathaway Inc.", listingExchangeName: "NYSE", exchangeName: "NYSE" }),
  };
  const dataProvider = createTestDataProvider({
    search: async (query) => rows[query.toUpperCase()] ?? [],
    getQuote: async (symbol, exchange = "") => {
      const quote = quotes[`${symbol}|${exchange}`];
      if (!quote) throw createProviderMiss(`No quote provider available for ${symbol}`);
      return quote;
    },
  });
  const store = tickerStore();
  const listed = new Set<string>();
  const added = await addSymbols({
    symbols: ["QLES", "ZION:IEX", "0011.HK", "DEADB", "Comerica", "BRK.B", "BRK-B"], store, dataProvider,
    add: (ticker) => ({ ticker, changed: !listed.has(ticker.metadata.ticker) && !!listed.add(ticker.metadata.ticker) }),
  });
  expect(added.map((entry) => [entry.input, entry.status, entry.message ?? null, entry.tradesAs ?? null])).toEqual([
    ["QLES", "needs_choice", "QLES:IEX (Quoteless Bancorp) has no quote", null],
    // A listing named on purpose is kept, its row saying it has no quote.
    ["ZION:IEX", "added", "no quote", null],
    ["0011.HK", "needs_choice", expect.stringContaining("Delisted"), null],
    ["DEADB", "needs_choice", expect.stringMatching(/^DEADB: no longer trading since \d{4}-\d{2}-\d{2} \(last price \$0\.95\)$/), null],
    ["Comerica", "needs_choice", 'No ticker match found for "COMERICA". CMA was COMERICA until 2026, now Fifth Third Bancorp: FITB.', "FITB"],
    ["BRK.B", "added", null, null],
    ["BRK-B", "already_listed", null, null],
  ]);
  // Nothing that needs a choice is stored; BRK-B is BRK.B's row.
  expect((await store.loadAllTickers()).map(({ metadata }) => `${metadata.ticker}:${metadata.exchange}`).sort()).toEqual(["BRK.B:NYSE", "ZION:IEX"]);
  const [confirmed] = await addSymbols({
    symbols: ["0011:HKEX"], store, dataProvider, add: (ticker) => ({ ticker, changed: true }),
  });
  expect(confirmed).toMatchObject({ status: "added", message: expect.stringContaining("Delisted") });
});

test("a list's one-word company name no listing trades as is read as quote reads it; a word that names none stays not found", async () => {
  const listed = (symbol: string, name: string, exchange: string) => ({ providerId: "test", symbol, name, exchange, type: "Common Stock", currency: "JPY" });
  const dataProvider = createTestDataProvider({
    search: async (query) => /^(canon|7751)\b/i.test(query) ? [listed("7751", "Canon Inc.", "JPX")] : [],
    getQuote: async (symbol, exchange) => {
      if (exchange === "JPX") return createTestQuote({ symbol, exchange: "JPX", currency: "JPY" });
      throw new Error(`Not a ticker: ${symbol}.`);
    },
  });
  // The crypto board, read before a word is taken as a company, lists no Canon (and is never fetched here).
  resetBoardCoins([]);
  const results = await resolveTickersForCli(["Canon", "Zorblaxx"], tickerStore(), dataProvider, undefined, { retryWaitsMs: [] }).finally(() => resetBoardCoins());
  expect(results.map((result) => result.ticker ? `${result.ticker.metadata.ticker}:${result.ticker.metadata.exchange}` : result.error?.message))
    .toEqual(["7751:JPX", 'No ticker match found for "ZORBLAXX".']);
  expect(results[0]?.readAs).toBe('Read "Canon" as 7751:JPX (Canon Inc.).');
});

test("watchlist adds keep one resolved share class across spellings without merging venues", async () => {
  const store = tickerStore();
  const dataProvider = createTestDataProvider({
    getQuote: async (key, exchange) => createTestQuote({ symbol: parsePublicTickerKey(key).symbol, exchangeName: exchange, listingExchangeName: exchange, name: "Company plc" }),
    search: async (key) => {
      const { symbol, exchange } = parsePublicTickerKey(key);
      return exchange ? [{ symbol, exchange, name: "Company plc", type: "Common Stock", providerId: "test" }] : [];
    },
  });
  const member = (ticker: ReturnType<typeof createTestTicker>) => ticker.metadata.watchlists.includes("mine");
  const add = (ticker: ReturnType<typeof createTestTicker>) => ({
    changed: !member(ticker), ticker: { ...ticker, metadata: { ...ticker.metadata, watchlists: ["mine"] } },
  });
  const results = await addSymbols({ symbols: ["BT-A:LSE", "BT.A:LSE", "BT.A:NYSE"], store, dataProvider, add, member });
  expect(results.map(({ status }) => status)).toEqual(["added", "already_listed", "added"]);
  const later = await addSymbol("BT.A:LSE", { exchange: undefined, store, dataProvider, add, member });
  expect(later.row.status).toBe("already_listed");
  expect((await store.loadAllTickers()).filter(member)).toHaveLength(2);
});

test("a list's word written as a name that went to another company's ticker is the company of that name, as quote reads it", async () => {
  const listed = (symbol: string, name: string, exchange: string, homeListing = false) =>
    ({ providerId: "test", symbol, name, exchange, type: "Common Stock", currency: "USD", ...homeListing ? { homeListing } : {} });
  const answer = [listed("AEON", "AEON Biopharma, Inc.", "AMEX"), listed("8267", "Aeon Co., Ltd.", "JPX", true)];
  const dataProvider = createTestDataProvider({
    search: async (query) => /^(aeon|8267)\b/i.test(query) ? answer : [],
    getQuote: async (symbol, exchange) => createTestQuote({
      symbol, exchange: exchange || "AMEX", name: exchange === "JPX" || symbol.startsWith("8267") ? "Aeon Co., Ltd." : "AEON Biopharma, Inc.",
    }),
  });
  resetBoardCoins([]);
  const results = await resolveTickersForCli(["Aeon", "AEON"], tickerStore(), dataProvider, undefined, { retryWaitsMs: [] }).finally(() => resetBoardCoins());
  expect(results.map((result) => result.ticker ? `${result.ticker.metadata.ticker}:${result.ticker.metadata.exchange}` : result.error?.message))
    .toEqual(["8267:JPX", "AEON:AMEX"]);
  expect(results[0]?.readAs).toBe('Read "Aeon" as 8267:JPX (Aeon Co., Ltd.); the ticker AEON is AEON Biopharma, Inc.');
});

test("a list's word the service marks as a company's name is that company, before a line abroad under the word, as quote reads it", async () => {
  // `search VISA` against the service, 2026-11-06, trimmed: VISA is a receipt on Toronto; the service marks Visa Inc.'s V with the word.
  const listed = (symbol: string, name: string, exchange: string, extra: Record<string, unknown> = {}) =>
    ({ providerId: "test", symbol, name, exchange, type: "Common Stock", currency: "USD", ...extra });
  const answer = [listed("VISA", "Visa Inc.", "TSX", { currency: "CAD" }), listed("V", "Visa Inc.", "NYSE", { homeListing: true, searchAliases: ["visa"] })];
  const dataProvider = createTestDataProvider({
    search: async (query) => /^(visa|v)\b/i.test(query) ? answer : [],
    getQuote: async (symbol, exchange) => {
      if (exchange) return createTestQuote({ symbol, exchange, name: "Visa Inc." });
      throw new Error(`No quote provider available for ${symbol}`);
    },
  });
  resetBoardCoins([]);
  const results = await resolveTickersForCli(["VISA"], tickerStore(), dataProvider, undefined, { retryWaitsMs: [] }).finally(() => resetBoardCoins());
  expect(results.map((result) => result.ticker ? `${result.ticker.metadata.ticker}:${result.ticker.metadata.exchange}` : result.error?.message)).toEqual(["V:NYSE"]);
  expect(results[0]?.readAs).toBe('Read "VISA" as V:NYSE (Visa Inc.).');
});

test("a code its venue renamed is the line the service sends with the code as its alias there, saying so", async () => {
  // The service's search for ROG:SWX once SIX renamed Roche's line ROP (17 Mar 2026), first rows: the old code on
  // SWX lists nothing, so ROG.SW was "not found" though NESN.SW resolved.
  const answer = [
    { providerId: "gloomberb-cloud", symbol: "ROP", name: "Roche Holding AG", exchange: "SWX", type: "Common Stock", currency: "CHF",
      primaryExchange: "SWX", homeListing: true, companyId: "isin:CH0012032113", searchAliases: ["ROG"] },
    { providerId: "gloomberb-cloud", symbol: "ROG", name: "Rogers Corporation", exchange: "NYSE", type: "Common Stock", currency: "USD",
      primaryExchange: "NYSE", companyId: "cik:84748" },
  ];
  const dataProvider = createTestDataProvider({
    search: async (query) => /^ROG\b/i.test(query) ? answer : [],
    getQuote: async (symbol, exchange) => {
      if (symbol.startsWith("ROP")) return createTestQuote({ symbol: "ROP", name: "Roche Holding AG", currency: "CHF", listingExchangeName: "SWX", exchangeName: "SWX" });
      throw createProviderMiss(`No quote provider available for ${symbol}:${exchange}`);
    },
  });
  resetBoardCoins([]);
  const results = await resolveTickersForCli(["ROG.SW", "ROG:SWX"], tickerStore(), dataProvider, undefined, { retryWaitsMs: [] }).finally(() => resetBoardCoins());
  expect(results.map((result) => result.ticker ? `${result.ticker.metadata.ticker}:${result.ticker.metadata.exchange}` : result.error?.message))
    .toEqual(["ROP:SWX", "ROP:SWX"]);
  expect(results.map((result) => result.readAs)).toEqual(["Read ROG.SW as ROP:SWX (Roche Holding AG).", "Read ROG:SWX as ROP:SWX (Roche Holding AG)."]);
});

test("an OCC option resolved from its own quote keeps option classification, readable contract name, and underlying target", async () => {
  const store = tickerStore();
  const dataProvider = createTestDataProvider({
    getQuote: async (symbol) => createTestQuote({
      symbol,
      name: symbol,
      price: 39,
      currency: "USD",
      listingExchangeName: "OPR",
      exchangeName: "OPR",
      instrumentType: undefined,
      lastUpdated: Date.now(),
    }),
  });
  const resolved = await resolveCliTicker("AAPL261218C00300000", store, dataProvider);
  expect(resolved.ticker.metadata).toMatchObject({
    ticker: "AAPL261218C00300000",
    assetCategory: "OPTION",
    name: "AAPL 18 Dec 2026 $300 Call",
    exchange: "OPR",
    currency: "USD",
  });
  expect(tickerDisplayName(resolved.ticker)).toBe("AAPL C $300 Dec'26");
  expect(tickerDisplayName(createTestTicker("AAPL261218C00300000:OPTIONS", "AAPL261218C00300000", { exchange: "OPTIONS" }))).toBe("AAPL C $300 Dec'26");
  expect(resolveOptionsTarget(resolved.ticker)).toMatchObject({
    isOptionTicker: true,
    effectiveTicker: "AAPL",
    effectiveExchange: "",
    parsedOption: { underlying: "AAPL", strike: 300, side: "C" },
  });
  expect(resolveOptionsTarget(createTestTicker("AAPL261218C00300000:OPTIONS", "AAPL261218C00300000", { exchange: "OPTIONS" }))).toMatchObject({
    isOptionTicker: true,
    effectiveTicker: "AAPL",
    parsedOption: { underlying: "AAPL", strike: 300, side: "C" },
  });
});

test("single exchange names require a unique listing and a current matching quote before saving", async () => {
  const store = tickerStore();
  const name = "沪深300ETF嘉实";
  const result = { symbol: "159919", exchange: "SZSE", name: "Harvest", currency: "CNY",
    providerId: "test", type: "ETF", searchAliases: [name, "300ETF"] };
  const quote = createTestQuote({ symbol: result.symbol, exchangeName: "SZSE", currency: "CNY", instrumentType: "ETF" });
  const options = {
    store, target: { kind: "watchlist" as const, id: "mine" }, exchange: undefined,
    add: (row: ReturnType<typeof createTestTicker>) => addTickerToWatchlist(row, "mine"),
    dataProvider: createTestDataProvider({ search: async () => [result], getQuote: async () => quote }),
  };
  for (const fault of [{ symbol: "159915" }, { exchangeName: "SSE" }, { currency: "HKD" },
    { instrumentType: "INDEX" }, { stale: true }, { lastUpdated: Date.now() - 90 * 86400000 }, { price: 0 }]) {
    const dataProvider = createTestDataProvider({ search: async () => [result], getQuote: async () => ({ ...quote, ...fault }) });
    expect((await addSymbol(name, { ...options, dataProvider })).row.status).toBe("failed");
  }
  expect((await addSymbol(name, { ...options, exchange: "SSE" })).row.status).toBe("failed");
  expect((await addSymbol("300ETF", options)).row.status).not.toBe("added");
  await addSymbol(name, { ...options, dryRun: true });
  expect(await store.loadAllTickers()).toHaveLength(0);
  expect((await addSymbol(name + ":SZSE", options)).row).toMatchObject({ status: "added", listing: "159919:SZSE" });
  expect((await store.loadTicker("159919"))?.metadata.watchlists).toEqual(["mine"]);
});

test("an explicit Hong Kong RMB name binds the counter before adding one or a list", async () => {
  const store = tickerStore();
  const hkd = createTestTicker("0700", "My Tencent", { exchange: "HKEX", currency: "HKD", watchlists: ["mine"] });
  await store.saveTicker(hkd);
  const dataProvider = createTestDataProvider({
    search: async () => [{ symbol: "0700", name: "Tencent", exchange: "HKEX", type: "Common Stock",
      currency: "HKD", searchAliases: ["腾讯控股-R"], providerId: "test" }],
    getQuote: async (symbol, exchange) => createTestQuote({
      symbol, exchangeName: exchange, currency: "CNY", instrumentType: "EQUITY", name: "Tencent",
    }),
  });
  const member = (ticker: ReturnType<typeof createTestTicker>) => ticker.metadata.watchlists.includes("mine");
  const add = (ticker: ReturnType<typeof createTestTicker>) => addTickerToWatchlist(ticker, "mine");
  const options = { store, dataProvider, member, add, exchange: undefined };
  const before = await store.loadAllTickers();
  for (const query of ["腾讯控股R", "騰訊控股Ｒ：ＨＫＥＸ", "腾讯控股R:SSE"]) {
    expect((await addSymbol(query, options)).row.status).toBe("failed");
  }
  expect(await store.loadAllTickers()).toEqual(before);
  const one = await addSymbol("騰訊控股－Ｒ：ＨＫＥＸ", options);
  expect(one.row).toMatchObject({ status: "added", listing: "80700:HKEX" });
  const rows = await addSymbols({ ...options, symbols: ["腾讯控股-R", "小米集团-R", "小米集團－ＷＲ", "未知-R", "腾讯控股-R:NYSE"] });
  expect(rows.map((row) => row.status)).toEqual(["already_listed", "added", "already_listed", "failed", "failed"]);
  expect(rows[1]?.listing).toBe("81810:HKEX");
  expect((await store.loadTicker("0700"))?.metadata.name).toBe("My Tencent");
  expect((await store.loadAllTickers()).filter(member)).toHaveLength(3);
});

test("unverified RMB counters leave no records or memberships behind", async () => {
  const store = tickerStore();
  const add = (ticker: ReturnType<typeof createTestTicker>) => addTickerToWatchlist(ticker, "mine");
  const quote = createTestQuote({ symbol: "80700", listingExchangeName: "HKEX", instrumentType: "EQUITY", currency: "CNY" });
  for (const patch of [{ symbol: "0700" }, { currency: "HKD" }, { listingExchangeName: "NYSE" },
    { symbol: "80700:NYSE" }, { stale: true }, { instrumentType: "ETF" }, { price: 0 }, null]) {
    const dataProvider = createTestDataProvider({
      getQuote: async () => {
        if (!patch) throw new Error("offline");
        return { ...quote, ...patch };
      },
    });
    expect((await addSymbol("腾讯控股-R", { store, dataProvider, add, exchange: undefined })).row.status).toBe("failed");
  }
  expect(await store.loadAllTickers()).toHaveLength(0);
  await store.saveTicker(createTestTicker("80700", "Conflicting", { exchange: "HKEX", currency: "HKD" }));
  const dataProvider = createTestDataProvider({ getQuote: async () => quote });
  expect((await addSymbol("腾讯控股-R", { store, dataProvider, add, exchange: undefined })).row.status).toBe("failed");
  expect((await store.loadTicker("80700"))?.metadata).toMatchObject({ currency: "HKD", watchlists: [] });
});

/** An app over the real client, cloud source and router: search knows one listing and `quote` answers as the service. */
function cloudApp(symbol: string, exchange: string, name: string, quote: () => Promise<unknown> | unknown) {
  const sent: string[] = [];
  setCloudApiFetchTransport(async (url) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === "/market/search") {
      return Response.json({ status: "success", data: [{ symbol, exchange, name, type: "Common Stock", currency: "CNY", searchAliases: [name] }] });
    }
    if (pathname !== "/market/quote") return Response.json({ status: "empty", data: null });
    sent.push(searchParams.get("symbol")!);
    const answer = await quote();
    return answer instanceof Response ? answer : Response.json(answer);
  });
  const path = createTempDbPath("confirm-read");
  const open = () => {
    const persistence = new AppPersistence(path);
    persistences.push(persistence);
    return { store: new TickerRepository(persistence.tickers), router: new AssetDataRouter(new GloomberbCloudProvider(), [], persistence.resources) };
  };
  return { sent, open, reopen: () => { persistences.pop()!.close(); return open(); } };
}

const quoteAnswer = (symbol: string, exchange: string, price: number) => ({ status: "success", data: {
  symbol, price, currency: "CNY", change: 0, changePercent: 0, lastUpdated: Date.now(),
  listingExchangeName: exchange, exchangeName: exchange, instrumentType: "EQUITY",
} });

test.each([
  ["贵州茅台", "600519", "SSE", "watchlist"],
  ["贵州茅台", "600519", "SSE", "portfolio"],
  ["腾讯控股-R", "80700", "HKEX", "watchlist"],
  ["腾讯控股-R", "80700", "HKEX", "portfolio"],
] as const)("adding %s (%s on %s) to a %s asks for a quote of its own, not one already on its way", async (name, symbol, exchange, kind) => {
  let price = 111;
  let down = false;
  let held: ((response: unknown) => void) | null = null;
  let holdNext = false;
  const app = cloudApp(symbol, exchange, name, () => {
    if (holdNext) {
      holdNext = false;
      return new Promise((resolve) => { held = resolve; });
    }
    if (down) return Response.json({ error: "unavailable" }, { status: 503 });
    return quoteAnswer(symbol, exchange, price);
  });
  const options = ({ store, router }: ReturnType<typeof app.open>) => ({
    store, dataProvider: router, exchange: undefined, target: { kind, id: "mine" },
    add: (row: ReturnType<typeof createTestTicker>) => (kind === "watchlist" ? addTickerToWatchlist : addTickerToPortfolio)(row, "mine"),
  });
  const first = app.open();
  // The preview checks the listing and saves nothing.
  expect((await addSymbol(name, { ...options(first), dryRun: true })).row.status).toBe("added");

  const asked = Promise.withResolvers<void>();
  const getQuote = first.router.getQuote.bind(first.router);
  first.router.getQuote = (ticker, venue, context) => {
    const answer = getQuote(ticker, venue, context);
    if (context?.noFallback) asked.resolve();
    return answer;
  };
  // Two ordinary refreshes share one request, still unanswered when the add is confirmed.
  const sentBefore = app.sent.length;
  holdNext = true;
  const ordinary = [1, 2].map(() => first.router.getQuote(symbol, exchange, { cacheMode: "refresh" }));
  down = true;
  const confirmation = addSymbol(name, options(first));
  await asked.promise;
  await new Promise((resolve) => setTimeout(resolve, 0));
  held!(quoteAnswer(symbol, exchange, 123));

  expect((await confirmation).row.status).toBe("failed");
  expect((await Promise.all(ordinary)).map((quote) => quote.price)).toEqual([123, 123]);
  // The ordinary request, then the confirmation's own and the one more a failed listing read gets.
  expect(app.sent.length - sentBefore).toBe(3);
  const second = app.reopen();
  expect(await second.store.loadAllTickers()).toEqual([]);

  down = false;
  price = 124;
  expect((await addSymbol(name, options(second))).row.status).toBe("added");
  const [saved] = await app.reopen().store.loadAllTickers();
  expect(saved?.metadata).toMatchObject({ ticker: symbol, exchange });
  expect(kind === "watchlist" ? saved?.metadata.watchlists : saved?.metadata.portfolios).toEqual(["mine"]);
});

test("an add asks for a quote the client was just told does not exist, while ordinary reads take that answer", async () => {
  // A listing no other test reads: the client remembers a not-found for a minute.
  let listed = false;
  const app = cloudApp("000858", "SZSE", "五粮液", () => listed ? quoteAnswer("000858", "SZSE", 111) : { status: "empty", reasonCode: "NOT_FOUND", data: null });
  const { store, router } = app.open();
  const read = () => router.getQuote("000858", "SZSE", { cacheMode: "refresh" });
  await expect(read()).rejects.toThrow();
  listed = true;
  await expect(read()).rejects.toThrow();
  expect(app.sent).toHaveLength(1);

  const added = await addSymbol("五粮液", {
    store, dataProvider: router, exchange: undefined, target: { kind: "watchlist", id: "mine" },
    add: (row) => addTickerToWatchlist(row, "mine"),
  });
  expect(added.row.status).toBe("added");
  expect(app.sent).toHaveLength(2);
});

// The desktop window reaches the router over a bridge that otherwise joins identical calls.
test("the desktop bridge sends every quote read that decides a save and joins identical ordinary ones", () => {
  const sent: unknown[] = [];
  const invoke = createCapabilityInvoker({
    request: <T>(_method: string, payload: unknown) => { sent.push(payload); return new Promise<T>(() => {}); },
    shouldApplyDeadline: () => false,
    timeoutMs: 1,
  });
  const read = (context: MarketDataRequestContext) =>
    void invoke("asset-data.asset-data-router", "getQuote", { ticker: "600519", exchange: "SSE", context });
  for (let turn = 0; turn < 2; turn += 1) read({ cacheMode: "refresh" });
  expect(sent).toHaveLength(1);
  for (let turn = 0; turn < 2; turn += 1) read({ cacheMode: "refresh", noFallback: true });
  expect(sent).toHaveLength(3);
  for (const isolated of [false, true]) {
    for (let turn = 0; turn < 2; turn += 1) {
      void invoke("asset-data.asset-data-router", "search", { query: "600519:SSE", context: { isolated } });
    }
    expect(sent).toHaveLength(isolated ? 6 : 4);
  }
});

test("setting a position by RMB name preserves the HKD lot and its acquisition rate", async () => {
  const store = tickerStore();
  const holding = createTestTicker("0700", "Tencent", {
    exchange: "HKEX", currency: "HKD", portfolios: ["fx"],
    positions: [{ portfolio: "fx", broker: "manual", shares: 12, avgCost: 301, currency: "HKD", costFxRate: 0.9057, costFxCurrency: "CNY" }],
  });
  await store.saveTicker(holding);
  const dataProvider = createTestDataProvider({
    search: async () => [{ symbol: "0700", exchange: "HKEX", name: "Tencent", type: "Common Stock",
      providerId: "test", currency: "HKD", searchAliases: ["腾讯控股-R"] }],
    getQuote: async (symbol, exchange) => createTestQuote({ symbol, exchangeName: exchange, currency: "CNY", instrumentType: "EQUITY" }),
  });
  const options = { store, dataProvider, exchange: undefined, member: (row: ReturnType<typeof createTestTicker>) => row.metadata.portfolios.includes("fx") };
  for (const query of ["腾讯控股-R", "騰訊控股－Ｒ：ＨＫＥＸ"]) {
    const { ticker } = await resolveListTicker(query, options);
    expect(ticker.metadata.ticker).toBe("80700");
    await store.saveTicker(setManualPortfolioPosition(ticker, "fx", { shares: 8, avgCost: 265, currency: "CNY" }).ticker);
  }
  await expect(resolveListTicker("腾讯控股-R", { ...options, exchange: "NYSE" })).rejects.toThrow();
  await expect(resolveListTicker("腾讯控股-R", { ...options, dataProvider: createTestDataProvider() })).rejects.toThrow();
  expect((await store.loadTicker("0700"))?.metadata.positions).toEqual(holding.metadata.positions);
  expect((await store.loadTicker("80700"))?.metadata.positions).toMatchObject([{ shares: 8, avgCost: 265, currency: "CNY" }]);
});

test("saved TWSE keys for TPEx stocks keep quoting while new adds resolve to TPEX and TWSE controls stay TWSE", async () => {
  const store = tickerStore();
  const saved = createTestTicker("8299:TWSE", "Phison Electronics", {
    exchange: "TWSE",
    currency: "TWD",
    watchlists: ["tw"],
  });
  await store.saveTicker(saved);

  const phisonQuote = createTestQuote({
    symbol: "8299:TWSE",
    name: "Phison Electronics Corporation",
    price: 520,
    currency: "TWD",
    listingExchangeName: "TWSE",
    exchangeName: "TWSE",
    tradingExchangeName: "TPEX",
    lastUpdated: Date.now(),
  });
  const tsmcQuote = createTestQuote({
    symbol: "2330:TWSE",
    name: "Taiwan Semiconductor Manufacturing",
    price: 1050,
    currency: "TWD",
    listingExchangeName: "TWSE",
    exchangeName: "TWSE",
    lastUpdated: Date.now(),
  });
  const dataProvider = createTestDataProvider({
    search: async (query) => {
      if (query.startsWith("8299") || query.toLowerCase().includes("phison")) {
        return [{ providerId: "test", symbol: "8299", name: "Phison Electronics Corporation", exchange: "TPEX", currency: "TWD", type: "Common Stock" }];
      }
      if (query.startsWith("6488")) {
        return [{ providerId: "test", symbol: "6488", name: "GlobalWafers Co., Ltd.", exchange: "TPEX", currency: "TWD", type: "Common Stock" }];
      }
      if (query.startsWith("2330")) {
        return [{ providerId: "test", symbol: "2330", name: "Taiwan Semiconductor Manufacturing", exchange: "TWSE", currency: "TWD", type: "Common Stock" }];
      }
      return [];
    },
    getQuote: async (symbol, exchange) => {
      const code = symbol.split(":")[0];
      if (code === "8299" && exchange === "TWSE") return phisonQuote;
      if (code === "8299" && exchange === "TPEX") return createTestQuote({ ...phisonQuote, symbol: "8299:TPEX", listingExchangeName: "TPEX", exchangeName: "TPEX", tradingExchangeName: undefined });
      if (code === "6488" && exchange === "TWSE") return createTestQuote({ symbol: "6488:TWSE", name: "GlobalWafers Co., Ltd.", price: 410, currency: "TWD", listingExchangeName: "TWSE", exchangeName: "TWSE", tradingExchangeName: "TPEX", lastUpdated: Date.now() });
      if (code === "6488" && exchange === "TPEX") return createTestQuote({ symbol: "6488:TPEX", name: "GlobalWafers Co., Ltd.", price: 410, currency: "TWD", listingExchangeName: "TPEX", exchangeName: "TPEX", lastUpdated: Date.now() });
      if (code === "2330" && exchange === "TWSE") return tsmcQuote;
      throw new Error(`Not a ticker: ${symbol}.`);
    },
  });

  // Saved 8299:TWSE watchlist row stays intact and resolves with its board note.
  const kept = await resolveCliTicker("8299:TWSE", store, dataProvider);
  expect(kept.ticker.metadata.ticker).toBe("8299:TWSE");
  expect(kept.ticker.metadata.exchange).toBe("TWSE");
  expect(kept.ticker.metadata.watchlists).toEqual(["tw"]);
  expect(tradingBoardNote({ symbol: "8299", request: { symbol: "8299:TWSE", exchange: "TWSE" } }, phisonQuote))
    .toBe("Read 8299:TWSE on TPEX, where 8299 trades.");

  // New add of a TPEx stock (even typed with legacy :TWSE) saves on TPEX.
  const added = await resolveCliTicker("6488:TWSE", store, dataProvider);
  expect(added.ticker.metadata.exchange).toBe("TPEX");

  // TWSE control stays TWSE.
  const control = await resolveCliTicker("2330:TWSE", store, dataProvider);
  expect(control.ticker.metadata.exchange).toBe("TWSE");

  // Non-TWSE->TPEX listings keep their listing exchange even when tradingExchangeName differs.
  const nonTaiwanProvider = createTestDataProvider({
    getQuote: async (symbol, exchange) => createTestQuote({
      symbol,
      name: "Example GDR",
      price: 25,
      currency: "USD",
      listingExchangeName: exchange || "LSE",
      exchangeName: exchange || "LSE",
      tradingExchangeName: "IOB",
      lastUpdated: Date.now(),
    }),
  });
  const lse = await resolveCliTicker("EXMP:LSE", store, nonTaiwanProvider);
  expect(lse.ticker.metadata.exchange).toBe("LSE");
});
