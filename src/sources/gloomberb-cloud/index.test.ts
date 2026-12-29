import { afterEach, describe, expect, jest, test } from "bun:test";
import { createGloomberbCloudCapabilities, GloomberbCloudProvider } from "./index";
import type { NewsCapability } from "../../capabilities";
import { apiClient, setCloudApiFetchTransport, type CloudNewsPayload } from "../../api-client";
import { cloudNewsParams } from "./news";
import type { QuoteSubscriptionTarget } from "../../types/data-provider";
import { ProviderBusyError, ProviderMissError, providerMissReason } from "../provider-errors";
import { verifiedUser } from "../../test-support/cloud-api";
import { providerQuoteMatchesTarget } from "../provider-router/financials";
import { totalReturnSeries } from "../../time-series/total-return";
import { createTestResolvedSeries } from "../../test-support/time-series";

const originalEnsureVerifiedSession = apiClient.ensureVerifiedSession.bind(apiClient);
const originalGetCloudSecFilings = apiClient.getCloudSecFilings.bind(apiClient);
const originalGetCloudHistory = apiClient.getCloudHistory.bind(apiClient);
const originalGetCloudQuote = apiClient.getCloudQuote.bind(apiClient);
const originalGetCloudFinancials = apiClient.getCloudFinancials.bind(apiClient);
const originalGetCloudQuotesBatch = apiClient.getCloudQuotesBatch.bind(apiClient);
const originalGetCloudFinancialsBatch = apiClient.getCloudFinancialsBatch.bind(apiClient);
const originalGetCloudExchangeRate = apiClient.getCloudExchangeRate.bind(apiClient);
const originalGetCloudOptionsChain = apiClient.getCloudOptionsChain.bind(apiClient);
const originalGetCloudAnalystResearch = apiClient.getCloudAnalystResearch.bind(apiClient);
const originalGetCloudHolders = apiClient.getCloudHolders.bind(apiClient);
const originalGetCloudCorporateActions = apiClient.getCloudCorporateActions.bind(apiClient);
const originalGetMarketEarningsCalendar = apiClient.getMarketEarningsCalendar.bind(apiClient);
const originalGetCloudArticleSummary = apiClient.getCloudArticleSummary.bind(apiClient);
const originalGetCloudNews = apiClient.getCloudNews.bind(apiClient);
const originalGetCloudNewsStory = apiClient.getCloudNewsStory.bind(apiClient);
const originalSubscribeQuotes = apiClient.subscribeQuotes.bind(apiClient);

test("news lookup shares the canonical listing across qualified and suffix-based listing aliases", () => {
  for (const ticker of ["VOD:XLON", "VOD.L"]) {
    expect(cloudNewsParams({ scope: "ticker", ticker, exchange: "LSE" }))
      .toMatchObject({ ticker: "VOD", exchange: "XLON" });
  }
  expect(cloudNewsParams({ scope: "ticker", ticker: "BRK.B", exchange: "NYSE" }))
    .toMatchObject({ ticker: "BRK.B", exchange: "XNYS" });
  expect(cloudNewsParams({ scope: "ticker", ticker: "VOD.L", exchange: "NASDAQ" }))
    .toMatchObject({ ticker: "VOD.L", exchange: "XNAS" });
});

function makeCloudNewsPayload(overrides: Partial<CloudNewsPayload> = {}): CloudNewsPayload {
  return {
    id: "story-1",
    headline: "Apple raises guidance",
    summary: "Apple lifted its outlook after stronger iPhone demand.",
    topic: "guidance",
    topics: ["guidance"],
    category: "guidance",
    sentiment: "positive",
    sectors: ["information_technology"],
    firstPublishedAt: "2026-04-01T10:00:00.000Z",
    lastPublishedAt: "2026-04-01T10:05:00.000Z",
    firstSeenAt: "2026-04-01T10:00:10.000Z",
    lastSeenAt: "2026-04-01T10:05:10.000Z",
    primaryUrl: "https://example.com/aapl-guidance",
    primarySource: "example-wire",
    scores: {
      importance: 91,
      urgency: 74,
      marketImpact: 88,
      novelty: 86,
      confidence: 95,
    },
    flags: {
      breaking: true,
      developing: false,
      stale: false,
    },
    variantCount: 1,
    sourceCount: 1,
    sources: ["example-wire"],
    entities: [],
    tickerLinks: [{
      symbol: "AAPL",
      exchange: "XNAS",
      canonicalTicker: "AAPL:XNAS",
      relationType: "direct",
      displayTier: "primary",
      confidence: 0.98,
      relevanceScore: 95,
      impactScore: 93,
      sentiment: "positive",
    }],
    ...overrides,
  };
}

afterEach(() => {
  apiClient.ensureVerifiedSession = originalEnsureVerifiedSession;
  apiClient.getCloudSecFilings = originalGetCloudSecFilings;
  apiClient.getCloudHistory = originalGetCloudHistory;
  apiClient.getCloudQuote = originalGetCloudQuote;
  apiClient.getCloudFinancials = originalGetCloudFinancials;
  apiClient.getCloudQuotesBatch = originalGetCloudQuotesBatch;
  apiClient.getCloudFinancialsBatch = originalGetCloudFinancialsBatch;
  apiClient.getCloudExchangeRate = originalGetCloudExchangeRate;
  apiClient.getCloudOptionsChain = originalGetCloudOptionsChain;
  apiClient.getCloudAnalystResearch = originalGetCloudAnalystResearch;
  apiClient.getCloudHolders = originalGetCloudHolders;
  apiClient.getCloudCorporateActions = originalGetCloudCorporateActions;
  apiClient.getCloudNews = originalGetCloudNews;
  apiClient.getMarketEarningsCalendar = originalGetMarketEarningsCalendar;
  apiClient.getCloudArticleSummary = originalGetCloudArticleSummary;
  apiClient.getCloudNewsStory = originalGetCloudNewsStory;
  apiClient.subscribeQuotes = originalSubscribeQuotes;
});

describe("GloomberbCloudProvider", () => {
  test("discovers an unqualified venue without merging unresolved suffixes or ambiguous listings", async () => {
    const provider = new GloomberbCloudProvider();
    const quote = { symbol: "SPY", price: 1, currency: "USD", change: 0, changePercent: 0, lastUpdated: 1 };
    const spy = { symbol: "SPY" };
    let items = [{ symbol: "SPY", exchange: "ARCA", status: "success" as const, data: quote }];
    apiClient.getCloudQuotesBatch = async () => ({ status: "success", data: { items } });
    apiClient.ensureVerifiedSession = async () => null;
    apiClient.subscribeQuotes = (_targets, onQuote) => {
      for (const item of items) onQuote(item, item.data);
      return () => {};
    };
    expect((await provider.getQuotesBatch([spy]))[0]).toMatchObject({ target: spy, quote: { symbol: "SPY" } });
    const seen: QuoteSubscriptionTarget[] = [];
    provider.subscribeQuotes([spy], (target) => seen.push(target))();
    expect(seen).toEqual([spy]);
    items = [...items, { ...items[0]!, exchange: "NYSE" }];
    expect((await provider.getQuotesBatch([spy]))[0]?.quote).toBeNull();
    for (const targets of [[spy, { symbol: "SPY:XNAS" }], [{ symbol: "AIR.NZ" }, { symbol: "AIR.VI" }]]) {
      items = [{ symbol: targets[0]!.symbol === "SPY" ? "SPY" : "AIR", exchange: "ARCA", status: "success", data: quote }];
      const results = await provider.getQuotesBatch(targets);
      expect(results).toHaveLength(2);
      expect(results.every((result) => result.quote === null && result.error instanceof ProviderMissError)).toBe(true);
      provider.subscribeQuotes(targets, () => { throw new Error("ambiguous listing delivered"); })();
    }
  });

  test("a search the service could not run is busy, which a search that found nothing is not", async () => {
    const provider = new GloomberbCloudProvider();
    let answer = () => Response.json({ status: "retryable_error", data: null, reasonCode: "UPSTREAM_RATE_LIMIT" });
    setCloudApiFetchTransport(async (url) => new URL(url).pathname === "/market/search" ? answer() : Response.json({ status: "empty", data: null }));
    try {
      await expect(provider.search("Eagle Bulk")).rejects.toBeInstanceOf(ProviderBusyError);
      answer = () => Response.json({ error: "rate_limited" }, { status: 429 });
      await expect(provider.search("Eagle Bulk")).rejects.toBeInstanceOf(ProviderBusyError);
      answer = () => Response.json({ status: "empty", data: null, reasonCode: "NO_DATA" });
      expect(await provider.search("zzqqxv")).toEqual([]);
    } finally {
      setCloudApiFetchTransport(null);
    }
  });

  test("a search box's keystroke asks plainly, and any other search (the CLI's) waits for a venue's own site", async () => {
    const provider = new GloomberbCloudProvider();
    const asked: string[] = [];
    setCloudApiFetchTransport(async (url) => {
      const { pathname, search } = new URL(url);
      if (pathname === "/market/search") asked.push(search);
      return Response.json({ status: "empty", data: null });
    });
    try {
      await provider.search("siemens health", { interactive: true, limit: 30 });
      await provider.search("siemens health");
      expect(asked).toEqual(["?q=siemens+health&limit=30", "?q=siemens+health&limit=10&deep=1"]);
    } finally {
      setCloudApiFetchTransport(null);
    }
  });

  test("an empty answer carries the service's reason into the provider miss, cleaned, or none when it gave none", async () => {
    const provider = new GloomberbCloudProvider();
    const sentence = "Spot gold is not quoted; GC=F is the front-month future.";
    const fixtures: Array<[string, unknown, string | undefined]> = [
      ["present", sentence, sentence],
      ["absent", undefined, undefined],
      ["blank", "  \n ", undefined],
      ["multi-line", `  ${sentence}\r\nSecond line\u001b[31m.\n`, `${sentence} Second line.`],
      ["over-long", `${sentence} ${"More detail. ".repeat(40)}`, `${sentence} ${"More detail. ".repeat(40)}`.slice(0, 199).trimEnd() + "…"],
    ];
    for (const [name, message, expected] of fixtures) {
      const empty = { status: "empty" as const, data: null, reasonCode: "NOT_FOUND", ...(message === undefined ? {} : { message: message as string }) };
      apiClient.getCloudQuote = async () => empty;
      apiClient.getCloudExchangeRate = async () => empty;
      apiClient.getCloudQuotesBatch = async () => ({ status: "partial", data: { items: [{ symbol: "XAU/USD", exchange: "", ...empty }] } });
      apiClient.getCloudFinancialsBatch = apiClient.getCloudQuotesBatch as unknown as typeof apiClient.getCloudFinancialsBatch;
      const misses = [
        await provider.getQuote("XAU/USD").catch((error) => error),
        await provider.getExchangeRateSnapshot("XAU").catch((error) => error),
        (await provider.getQuotesBatch([{ symbol: "XAU/USD" }]))[0]!.error,
        (await provider.getTickerFinancialsBatch([{ symbol: "XAU/USD" }]))[0]!.error,
      ];
      for (const miss of misses) {
        expect([name, miss instanceof ProviderMissError]).toEqual([name, true]);
        expect([name, providerMissReason(miss)]).toEqual([name, expected]);
      }
    }
    // An error status is a failure, not an empty answer: its text is not offered as a reason.
    apiClient.getCloudQuote = async () => ({ status: "error", data: null, reasonCode: "UPSTREAM", message: sentence });
    const failure = await provider.getQuote("XAU/USD").catch((error) => error);
    expect(failure).not.toBeInstanceOf(ProviderMissError);
    expect(failure.message).toBe("UPSTREAM");
  });

  test("only the NOT_FOUND reason code marks a miss as a symbol no listing carries", async () => {
    const provider = new GloomberbCloudProvider();
    const answer = (reasonCode: string, status: "empty" | "unsupported" = "empty") => ({ status, data: null, reasonCode });
    for (const [reasonCode, notFound] of [["NOT_FOUND", true], ["NO_DATA", false], ["UNSUPPORTED_RANGE", false]] as const) {
      const empty = answer(reasonCode);
      apiClient.getCloudQuote = async () => empty;
      apiClient.getCloudQuotesBatch = async () => ({ status: "partial", data: { items: [{ symbol: "APPLE", exchange: "", ...empty }] } });
      const misses = [
        await provider.getQuote("APPLE").catch((error) => error),
        (await provider.getQuotesBatch([{ symbol: "APPLE" }]))[0]!.error,
      ];
      for (const miss of misses) expect([reasonCode, (miss as ProviderMissError).notFound]).toEqual([reasonCode, notFound]);
    }
  });

  test("uses host venue aliases at the cloud boundary without losing suffix or non-equity identity", async () => {
    const requests: Array<[string, string | undefined]> = [];
    apiClient.getCloudQuote = async (symbol, exchange) => {
      requests.push([symbol, exchange]);
      return { status: "success", data: { symbol, price: 1, currency: "USD", change: 0, changePercent: 0, lastUpdated: 1 } };
    };
    const cases = [
      ["RY", "TSE", "RY", "TSX"], ["RY:TSE", "", "RY", "TSX"],
      ["7203", "TSEJ", "7203", "JPX"], ["7203.T:JPX", "NASDAQ", "7203.T", "JPX"],
      ["7203.T:TSEJ", "", "7203.T", "JPX"], ["RY.TO:XTSE", "", "RY.TO", "TSX"],
      ["NVDA", "XNAS", "NVDA", "NASDAQ"], ["SPY:ARCX", "", "SPY", "ARCA"],
      ["VOD.L:XLON", "", "VOD.L", "LSE"], ["AIR.NZ:XNZE", "", "AIR.NZ", "NZX"],
      ["OMV.VI:XWBO", "", "OMV.VI", "VIE"], ["WALMEX.MX:XMEX", "", "WALMEX.MX", "BMV"],
      ["ABC.V:XTSX", "", "ABC.V", "TSXV"], ["EQNR.OL:XOSL", "", "EQNR.OL", "OSL"],
      ["CEZ.PR:XPRA", "", "CEZ.PR", "PSE"], ["AC.PS", "", "AC.PS", ""],
      ["BRK.B:XNYS", "", "BRK.B", "NYSE"], ["BTC-USD", "CCC", "BTC-USD", "CCC"],
      // A preferred share's and a voting class's own last letters are no venue suffix (.L, .F, .PR and .V are).
      ["BAC.PR.L", "NYSE", "BAC.PR.L", "NYSE"], ["MET.PR.F:XNYS", "", "MET.PR.F", "NYSE"], ["PSA.PR.H", "NYSE", "PSA.PR.H", "NYSE"],
      ["TY.PR.", "NYSE", "TY.PR.", "NYSE"], ["TY.PR:NYSE", "", "TY.PR", "NYSE"], ["MKC.V", "NYSE", "MKC.V", "NYSE"], ["MKC.V", "", "MKC.V", ""],
      ["EURUSD=X", "CCY", "EURUSD=X", "CCY"], ["ES=F", "CME", "ES=F", "CME"],
      // A bare suffix remains authoritative over generic/stale exchange metadata.
      ["7203.T", "NASDAQ", "7203.T", "JPX"], ["AIR.NZ:UNKNOWN", "", "AIR.NZ", "UNKNOWN"],
    ];
    const provider = new GloomberbCloudProvider();
    for (const [symbol, exchange, requestSymbol, requestExchange] of cases) {
      expect((await provider.getQuote(symbol!, exchange)).symbol).toBe(symbol!);
      expect(requests.at(-1)).toEqual([requestSymbol, requestExchange]);
    }
  });

  test("asks for a Hong Kong listing by its four-digit code, as brokers report it without the zeros and the exchange with one more", async () => {
    // IBKR reports Tencent as 700 on SEHK and the exchange as 00700; Cloud names it 0700.
    const requests: Array<[string, string, string | undefined]> = [];
    const quote = (symbol: string) => ({ symbol, price: 424.8, currency: "HKD", change: 0, changePercent: 0, lastUpdated: 1, listingExchangeName: "HKEX" });
    apiClient.getCloudQuote = async (symbol, exchange) => {
      requests.push(["quote", symbol, exchange]);
      return { status: "success", data: quote(symbol) };
    };
    apiClient.getCloudQuotesBatch = async (targets) => {
      for (const target of targets) requests.push(["batch", target.symbol, target.exchange]);
      return { status: "success", data: { items: targets.map((target) => ({ ...target, status: "success" as const,
        data: { ...quote(target.symbol), listingExchangeName: target.exchange } })) } };
    };
    apiClient.getCloudHistory = async (symbol, exchange) => {
      requests.push(["history", symbol, exchange]);
      return { status: "success", data: [{ date: "2026-10-09", close: 424.8 }] };
    };
    const provider = new GloomberbCloudProvider();
    expect((await provider.getQuote("700", "SEHK")).price).toBe(424.8);
    expect(await provider.getQuote("00700", "HKEX")).toMatchObject({ price: 424.8, currency: "HKD" });
    const targets = [{ symbol: "700", exchange: "SEHK" }, { symbol: "1211", exchange: "HKEX" }, { symbol: "7203", exchange: "TSEJ" }, { symbol: "09988", exchange: "HKEX" }];
    const batch = await provider.getQuotesBatch(targets);
    // The four-digit answer still lands on the target that asked for 700.
    expect(batch.find((result) => result.target === targets[0])?.quote?.price).toBe(424.8);
    expect(batch.every((result) => result.quote)).toBe(true);
    expect(await provider.getPriceHistory("5", "SEHK", "1M")).toHaveLength(1);
    expect(requests).toEqual([
      ["quote", "0700", "HKEX"], ["quote", "0700", "HKEX"],
      ["batch", "0700", "HKEX"], ["batch", "1211", "HKEX"], ["batch", "7203", "JPX"], ["batch", "9988", "HKEX"],
      ["history", "0005", "HKEX"],
    ]);
  });

  test("a quote for another listing than the one asked for is no answer: BHP on Cboe Australia is never the NYSE receipt", async () => {
    // Asked for BHP on CXA, the service answered with BHP on NYSE at 81.81 USD.
    const nyse = { symbol: "BHP", price: 81.81, currency: "USD", change: 0, changePercent: 0, lastUpdated: 1, listingExchangeName: "NYSE" };
    const answers: Record<string, typeof nyse> = { ASX: { ...nyse, price: 58.04, currency: "AUD", listingExchangeName: "ASX" } };
    apiClient.getCloudQuote = async (_symbol, exchange) => ({ status: "success", data: answers[exchange ?? ""] ?? nyse });
    apiClient.getCloudQuotesBatch = async (targets) => ({ status: "success", data: { items: targets.map((target) => ({
      ...target, exchange: target.exchange ?? "", status: "success" as const, data: answers[target.exchange ?? ""] ?? nyse,
    })) } });
    const provider = new GloomberbCloudProvider();
    for (const [symbol, exchange] of [["BHP", "CXA"], ["BHP:CXA", ""]] as const) {
      const error = await provider.getQuote(symbol, exchange).catch((caught: unknown) => caught);
      expect(error, symbol).toBeInstanceOf(ProviderMissError);
    }
    expect(await provider.getQuote("BHP", "ASX")).toMatchObject({ price: 58.04, currency: "AUD" });
    expect(await provider.getQuote("BHP", "NYSE")).toMatchObject({ price: 81.81, currency: "USD" });
    const targets = [{ symbol: "BHP", exchange: "CXA" }, { symbol: "BHP", exchange: "ASX" }];
    const batch = await provider.getQuotesBatch(targets);
    expect(batch.find((result) => result.target === targets[0])).toMatchObject({ quote: null, error: expect.any(ProviderMissError) });
    expect(batch.find((result) => result.target === targets[1])?.quote).toMatchObject({ price: 58.04, currency: "AUD" });
  });

  test("a crypto exchange's line of a coin pair is quoted as the crypto venue's listing, in the pair's currency", async () => {
    // Search offered BTC/GBP on COINBASE PRO; no source quotes that line, and the row read as dollars.
    const venue: Record<string, [number, string]> = {
      "BTC-GBP": [61268.49, "GBP"], "DOGE-GBP": [0.06056, "GBP"], "ETH-EUR": [2126.33, "EUR"], "LINK-EUR": [10.65453, "EUR"],
    };
    const quote = (symbol: string) => ({ symbol, price: venue[symbol]![0], currency: venue[symbol]![1], change: 0, changePercent: 0,
      lastUpdated: 1, listingExchangeName: "CCC", instrumentType: "CRYPTOCURRENCY" });
    const requests: string[] = [];
    apiClient.getCloudQuote = async (symbol, exchange) => {
      requests.push(`${symbol}:${exchange}`);
      return { status: "success", data: quote(symbol) };
    };
    apiClient.getCloudQuotesBatch = async (targets) => {
      requests.push(...targets.map((target) => `${target.symbol}:${target.exchange}`));
      return { status: "success", data: { items: targets.map((target) => ({ symbol: target.symbol, exchange: target.exchange ?? "",
        status: "success" as const, data: quote(target.symbol) })) } };
    };
    const lines = [["BTC/GBP", "COINBASE PRO", "BTC-GBP"], ["DOGE/GBP", "KRAKEN", "DOGE-GBP"],
      ["ETH/EUR", "KRAKEN", "ETH-EUR"], ["LINK/EUR", "BINANCE", "LINK-EUR"]] as const;
    const provider = new GloomberbCloudProvider();
    for (const [symbol, exchange, listing] of lines) {
      for (const [ticker, saved] of [[symbol, exchange], [`${symbol}:${exchange}`, ""]] as const) {
        const answer = await provider.getQuote(ticker, saved);
        expect(answer, ticker).toMatchObject({ price: venue[listing]![0], currency: venue[listing]![1] });
        // The row it is saved as keeps it.
        expect(providerQuoteMatchesTarget(answer, ticker, saved), ticker).toBe(true);
      }
    }
    const targets = lines.map(([symbol, exchange]) => ({ symbol, exchange }));
    const batch = await provider.getQuotesBatch(targets);
    expect(targets.map((target) => batch.find((result) => result.target === target)?.quote?.currency)).toEqual(["GBP", "GBP", "EUR", "EUR"]);
    expect(requests.every((request) => request.endsWith(":CCC") && !request.includes("/"))).toBe(true);
    // Search offers the pair once, as that listing; a line in a currency the venue has no coin in stays as it is.
    const line = (symbol: string, exchange: string, type = "Digital Currency") => ({ symbol, name: symbol, exchange, type });
    setCloudApiFetchTransport(async (url) => new URL(url).pathname === "/market/search"
      ? Response.json({ status: "success", data: [line("ETH/EUR", "KRAKEN"), line("ETH/EUR", "COINBASE PRO"),
        line("ETH/USDT", "BINANCE"), line("BRK/B", "NYSE", "Common Stock")] })
      : Response.json({ status: "empty", data: null }));
    try {
      expect((await provider.search("eth/eur")).map((row) => [row.symbol, row.exchange, row.currency ?? ""])).toEqual([
        ["ETH-EUR", "CCC", "EUR"], ["ETH/USDT", "BINANCE", ""], ["BRK/B", "NYSE", ""],
      ]);
    } finally {
      setCloudApiFetchTransport(null);
    }
  });

  test("a spot commodity or a currency written with a slash is asked for as it is, never as a coin", async () => {
    // GAU-USD on the crypto venue is a token (Gamer Arena) at 0.000014; GAU/USD is gold by the gram.
    const spot: Record<string, [number, string]> = {
      "GAU/USD:COMMODITY": [134.2, "COMMODITY"], "WTI/USD:COMMODITY": [61.3, "COMMODITY"], "XBR/USD:": [65.1, ""], "RUB/USD:CCY": [0.0123, "CCY"],
    };
    const requests: string[] = [];
    apiClient.getCloudQuote = async (symbol, exchange) => {
      requests.push(`${symbol}:${exchange ?? ""}`);
      const [price, listingExchangeName] = spot[`${symbol}:${exchange ?? ""}`] ?? [0.000014, "CCC"];
      return { status: "success", data: { symbol, price, currency: "USD", change: 0, changePercent: 0, lastUpdated: 1, listingExchangeName } };
    };
    const provider = new GloomberbCloudProvider();
    for (const key of Object.keys(spot)) {
      const [symbol, exchange] = key.split(":") as [string, string];
      const answer = await provider.getQuote(symbol, exchange);
      expect(answer.price, key).toBe(spot[key]![0]);
      expect(providerQuoteMatchesTarget(answer, symbol, exchange), key).toBe(true);
    }
    expect(requests).toEqual(Object.keys(spot));
    // A coin-typed row on the commodity venue is not a coin either.
    setCloudApiFetchTransport(async (url) => new URL(url).pathname === "/market/search"
      ? Response.json({ status: "success", data: [{ symbol: "GAU/USD", name: "Gold gram", exchange: "COMMODITY", type: "Digital Currency" },
        { symbol: "GAU/USD", name: "Gamer Arena", exchange: "KRAKEN", type: "Digital Currency" }] })
      : Response.json({ status: "empty", data: null }));
    try {
      expect((await provider.search("gau/usd")).map((row) => `${row.symbol}:${row.exchange}`)).toEqual(["GAU/USD:COMMODITY", "GAU/USD:KRAKEN"]);
    } finally {
      setCloudApiFetchTransport(null);
    }
  });

  test("rejects contradictory qualified listings before quote, research, history or auth transport", async () => {
    let calls = 0;
    apiClient.ensureVerifiedSession = async () => { calls++; return verifiedUser; };
    const forbidden = async () => { calls++; throw new Error("unexpected transport"); };
    apiClient.getCloudQuote = forbidden;
    apiClient.getCloudFinancials = forbidden;
    apiClient.getCloudHistory = forbidden;
    apiClient.getCloudOptionsChain = forbidden;
    const provider = new GloomberbCloudProvider();
    for (const symbol of ["7203.T:TSE", "RY.TO:JPX", "VOD.L:XNAS"]) {
      for (const run of [
        () => provider.getQuote(symbol), () => provider.getQuoteMetadata(symbol),
        () => provider.getTickerFinancials(symbol), () => provider.getHolders(symbol),
        () => provider.getAnalystResearch(symbol), () => provider.getCorporateActions(symbol),
        () => provider.getPriceHistory(symbol, "", "1M"),
        () => provider.getPriceHistoryForResolution(symbol, "", "1M", "1d"),
        () => provider.getDetailedPriceHistory(symbol, "", new Date("2026-01-01"), new Date("2026-09-01"), "1d"),
        () => provider.getOptionsChain(symbol),
      ]) await expect(run()).rejects.toBeInstanceOf(ProviderMissError);
    }
    expect(calls).toBe(0);
  });

  test("isolates a conflicting listing in reordered batches and preserves valid stream target context", async () => {
    const targets: QuoteSubscriptionTarget[] = [
      { symbol: "7203.T:TSE", exchange: "JPX" },
      { symbol: "RY", exchange: "TSE", route: "broker", surface: "portfolio", visible: true,
        context: { brokerId: "ibkr", instrument: { brokerId: "ibkr", symbol: "RY", conId: 123, primaryExchange: "TSE", currency: "CAD" } } },
      { symbol: "7203.T", exchange: "TSE", surface: "detail", selected: true, weight: 9 },
    ];
    const requests = [{ symbol: "RY", exchange: "TSX" }, { symbol: "7203.T", exchange: "JPX" }];
    const quote = { symbol: "RY", price: 1, currency: "CAD", change: 0, changePercent: 0, lastUpdated: 1 };
    const items = [
      { symbol: "7203", exchange: "JPX", status: "success" as const, data: { ...quote, symbol: "7203", currency: "JPY" } },
      { symbol: "RY", exchange: "TSX", status: "success" as const, data: quote },
    ];
    let batchCalls = 0, streamCalls = 0, authCalls = 0;
    apiClient.getCloudQuotesBatch = async (submitted, mode) => {
      batchCalls++; expect(submitted).toEqual(requests); expect(mode).toBe("refresh");
      return { status: "success", data: { items } };
    };
    apiClient.getCloudFinancialsBatch = async (submitted, mode) => {
      batchCalls++; expect(submitted).toEqual(requests); expect(mode).toBe("refresh");
      return { status: "success", data: { items: items.map((item) => ({ ...item,
        data: { quote: item.data, annualStatements: [], quarterlyStatements: [], priceHistory: [] } })) } };
    };
    apiClient.ensureVerifiedSession = async () => { authCalls++; return verifiedUser; };
    apiClient.subscribeQuotes = (submitted, onQuote) => {
      streamCalls++;
      expect(submitted).toEqual(requests.map((request, i) => ({ ...request,
        surface: targets[i + 1]!.surface, visible: targets[i + 1]!.visible,
        selected: targets[i + 1]!.selected, weight: targets[i + 1]!.weight })));
      for (const item of items) onQuote(item, item.data);
      return () => {};
    };
    const provider = new GloomberbCloudProvider();
    for (const batch of [await provider.getQuotesBatch(targets, { forceRefresh: true }),
      await provider.getTickerFinancialsBatch(targets, { forceRefresh: true })]) {
      expect(batch[0]!.target).toBe(targets[0]!);
      expect(batch[0]!.error).toBeInstanceOf(ProviderMissError);
      expect(batch[1]!.target).toBe(targets[2]!);
      expect(batch[2]!.target).toBe(targets[1]!);
    }
    const seen: QuoteSubscriptionTarget[] = [];
    provider.subscribeQuotes(targets, (target, value) => {
      seen.push(target); expect(value.symbol).toBe(target.symbol);
    })();
    expect(seen[0]).toBe(targets[2]!);
    expect(seen[1]).toBe(targets[1]!);
    for (const batch of [await provider.getQuotesBatch([targets[0]!]),
      await provider.getTickerFinancialsBatch([targets[0]!])]) {
      expect(batch).toHaveLength(1); expect(batch[0]!.error).toBeInstanceOf(ProviderMissError);
    }
    provider.subscribeQuotes([targets[0]!], () => { throw new Error("invalid target delivered"); })();
    expect([batchCalls, streamCalls, authCalls]).toEqual([2, 1, 1]);
  });

  test("stale items in a successful quote batch and a stale single quote cannot pass as current", async () => {
    const targets = [{ symbol: "VOD", exchange: "NASDAQ" }, { symbol: "VOD:XLON", exchange: "LSE" }];
    const quote = { symbol: "VOD", price: 118, currency: "GBp", change: 1, changePercent: 0.85, lastUpdated: 1, stale: false };
    for (const status of ["success", "partial"] as const) {
      apiClient.getCloudQuotesBatch = async () => ({ status: "success", stale: false, data: { items: [
        { symbol: "VOD", exchange: "LSE", status, stale: true, data: quote },
        { symbol: "VOD", exchange: "NASDAQ", status: "success", stale: false, data: { ...quote, price: 15, currency: "USD" } },
      ] } });
      apiClient.getCloudQuote = async () => ({ status, stale: true, data: quote });
      const provider = new GloomberbCloudProvider();
      const results = await provider.getQuotesBatch(targets);
      // A stale answer, in a batch or alone, comes back as the last price the service has, flagged stale.
      expect(results[0]?.target).toBe(targets[1]!);
      expect(results[0]?.quote).toMatchObject({ symbol: "VOD:XLON", price: 1.18, stale: true });
      expect(results[0]?.error).toBeUndefined();
      expect(results[1]?.target).toBe(targets[0]!);
      expect(results[1]?.quote).toMatchObject({ symbol: "VOD", currency: "USD", price: 15 });
      expect(results[1]?.quote?.stale).not.toBe(true);
      expect(await provider.getQuote("VOD:XLON", "LSE")).toMatchObject({ price: 1.18, stale: true });
    }
  });

  test("splits saved listing keys for cloud requests while preserving returned ticker identity", async () => {
    const calls: Array<[string, string, string | undefined]> = [];
    const quote = { symbol: "VOD", price: 118, currency: "GBp", change: 1, changePercent: 0.85, lastUpdated: 1 };
    apiClient.getCloudQuote = async (symbol, exchange) => {
      calls.push(["quote", symbol, exchange]);
      return { status: "success", data: quote };
    };
    apiClient.getCloudFinancials = async (symbol, exchange) => {
      calls.push(["financials", symbol, exchange]);
      return { status: "success", data: { quote, annualStatements: [{ date: "2025-03-31", currency: "EUR", totalRevenue: 10 }], quarterlyStatements: [], priceHistory: [] } };
    };
    apiClient.getCloudHistory = async (symbol, exchange) => {
      calls.push(["history", symbol, exchange]);
      return { status: "success", currency: "GBp", data: [{ date: "2026-09-10 10:00:00", close: 118 }] };
    };
    const provider = new GloomberbCloudProvider();
    expect(await provider.getQuote("VOD:XLON", "NASDAQ")).toMatchObject({ symbol: "VOD:XLON", currency: "GBP", price: 1.18 });
    const financials = await provider.getTickerFinancials("VOD:XLON", "NASDAQ");
    expect(financials.quote?.symbol).toBe("VOD:XLON");
    expect(financials.annualStatements).toHaveLength(1);
    const history = await provider.getPriceHistory("VOD:XLON", "NASDAQ", "1M");
    expect(history[0]?.close).toBe(1.18);
    expect(history[0]?.date.toISOString()).toBe("2026-09-10T09:00:00.000Z");
    await provider.getPriceHistoryForResolution("VOD:XLON", "NASDAQ", "1M", "1d");
    await provider.getDetailedPriceHistory("VOD:XLON", "NASDAQ", new Date("2026-09-01"), new Date("2026-09-10"), "1d");
    expect(calls).toEqual(["quote", "financials", "history", "history", "history"].map((kind) => [kind, "VOD", "LSE"]));
  });

  test("share-class financials use one listing across spellings without collapsing classes or foreign listings", async () => {
    const data = (symbol: string) => ({ quote: { symbol, price: 560.72, currency: "USD", change: 0, changePercent: 0, lastUpdated: 1 },
      fundamentals: { eps: symbol === "BRK-B" ? 35.29 : 54327 }, annualStatements: [], quarterlyStatements: [], priceHistory: [] });
    apiClient.getCloudFinancials = async (symbol) => ({ status: "success", data: data(symbol) });
    apiClient.getCloudFinancialsBatch = async (requests) => ({ status: "success", data: { items:
      requests.map(({ symbol, exchange }) => ({ symbol, exchange, status: "success" as const, data: data(symbol) })) } });
    const provider = new GloomberbCloudProvider();
    const targets = ["BRK.B", "BRK-B", "BRK.A"].map((symbol) => ({ symbol, exchange: "NYSE" }));
    const batch = await provider.getTickerFinancialsBatch(targets);
    for (const target of targets) {
      const expected = { quote: { symbol: target.symbol }, fundamentals: { eps: target.symbol === "BRK.A" ? 54327 : 35.29 } };
      expect(await provider.getTickerFinancials(target.symbol, target.exchange)).toMatchObject(expected);
      expect(batch.find((item) => item.target === target)?.financials).toMatchObject(expected);
    }
    expect((await provider.getTickerFinancials("RCI.B", "TSX")).quote?.symbol).toBe("RCI.B");
  });

  test("keeps US and UK saved listings distinct through reordered cloud batches and quote streams", async () => {
    const targets = [{ symbol: "VOD", exchange: "NASDAQ" }, { symbol: "VOD:XLON", exchange: "LSE" }];
    const quote = { symbol: "VOD", price: 118, currency: "GBp", change: 1, changePercent: 0.85, lastUpdated: 1 };
    const expectedRequests = [{ symbol: "VOD", exchange: "NASDAQ" }, { symbol: "VOD", exchange: "LSE" }];
    apiClient.getCloudQuotesBatch = async (requests) => {
      expect(requests).toEqual(expectedRequests);
      return { status: "success", data: { items: [
        { symbol: "VOD", exchange: "LSE", status: "success", data: quote },
        { symbol: "VOD", exchange: "NASDAQ", status: "success", data: { ...quote, price: 15, currency: "USD" } },
      ] } };
    };
    apiClient.getCloudFinancialsBatch = async (requests) => {
      expect(requests).toEqual(expectedRequests);
      return { status: "success", data: { items: [{ symbol: "VOD", exchange: "LSE", status: "success", data: { quote, annualStatements: [], quarterlyStatements: [], priceHistory: [] } }] } };
    };
    apiClient.ensureVerifiedSession = async () => verifiedUser;
    apiClient.subscribeQuotes = (requests, onQuote) => {
      expect(requests.map(({ symbol, exchange }) => ({ symbol, exchange }))).toEqual(expectedRequests);
      onQuote({ symbol: "VOD", exchange: "LSE" }, quote);
      return () => {};
    };
    const provider = new GloomberbCloudProvider();
    const quotes = await provider.getQuotesBatch(targets);
    expect(quotes[0]?.target).toBe(targets[1]!);
    expect(quotes[0]?.quote).toMatchObject({ symbol: "VOD:XLON", currency: "GBP", price: 1.18 });
    expect(quotes[1]?.target).toBe(targets[0]!);
    expect(quotes[1]?.quote).toMatchObject({ symbol: "VOD", currency: "USD", price: 15 });
    const financials = await provider.getTickerFinancialsBatch(targets);
    expect(financials[0]?.target).toBe(targets[1]!);
    expect(financials[0]?.financials?.quote?.symbol).toBe("VOD:XLON");
    const seen: string[] = [];
    const unsubscribe = provider.subscribeQuotes(targets, (target, streamed) => {
      expect(target).toBe(targets[1]!);
      expect(streamed.symbol).toBe("VOD:XLON");
      seen.push(target.symbol);
    });
    expect(seen).toEqual(["VOD:XLON"]);
    unsubscribe();
  });

  test("uses market data and research routes without requiring a session", async () => {
    let sessionChecks = 0;
    apiClient.ensureVerifiedSession = async () => {
      sessionChecks += 1;
      return null;
    };
    apiClient.getCloudQuote = async () => ({
      status: "success",
      data: {
        symbol: "AAPL",
        providerId: "gloomberb-cloud",
        price: 200,
        currency: "USD",
        change: 1,
        changePercent: 0.5,
        lastUpdated: Date.now(),
        dataSource: "delayed",
      },
    });
    apiClient.getCloudHistory = async () => ({
      status: "success",
      providerMeta: { provider: "gloom" },
      data: [{ date: "2026-08-21", close: 200 }],
    });
    apiClient.getCloudOptionsChain = async () => ({
      status: "success",
      data: {
        providerId: "gloomberb-cloud",
        underlyingSymbol: "AAPL",
        expirationDates: [1_800_000_000],
        calls: [],
        puts: [],
        dataSource: "delayed",
        feed: "gloom",
        delayMinutes: 15,
        realtimeEligible: false,
        asOf: "2026-08-21T20:00:00.000Z",
      },
    });
    apiClient.getCloudExchangeRate = async () => ({
      status: "success",
      data: { rate: 1.25 },
    });

    const provider = new GloomberbCloudProvider();
    expect(await provider.canProvide()).toBe(true);
    expect((await provider.getQuote("AAPL", "NASDAQ")).price).toBe(200);
    expect(await provider.getPriceHistory("AAPL", "NASDAQ", "1M")).toHaveLength(1);
    expect((await provider.getOptionsChain("AAPL", "NASDAQ")).feed).toBe("gloom");
    expect(await provider.getExchangeRate("GBP")).toBe(1.25);
    expect(sessionChecks).toBe(0);

    apiClient.getCloudAnalystResearch = async () => ({ status: "success", data: {
      symbol: "AAPL", recommendations: [], ratings: [], earningsEstimates: [], revenueEstimates: [],
    } });
    apiClient.getCloudHolders = async () => ({ status: "success", data: { symbol: "AAPL", holders: [] } });
    apiClient.getCloudCorporateActions = async () => ({ status: "success", data: {
      symbol: "AAPL", dividends: [], splits: [], earnings: [],
    } });
    expect((await provider.getAnalystResearch("AAPL", "NASDAQ")).symbol).toBe("AAPL");
    expect((await provider.getHolders("AAPL", "NASDAQ")).symbol).toBe("AAPL");
    expect((await provider.getCorporateActions("AAPL", "NASDAQ")).symbol).toBe("AAPL");
    expect(sessionChecks).toBe(0);
  });

  test("an India-listed ETF's empty payouts do not become a zero-distribution total return", async () => {
    const split = { date: "2019-12-19", ratio: 10 };
    const paid = { exDate: "2015-02-18", recordDate: "2015-02-20", amount: 8 };
    const provider = new GloomberbCloudProvider();
    const serve = (dividends: typeof paid[]) => {
      apiClient.getCloudCorporateActions = async () => ({ status: "success", data: {
        symbol: "NIFTYBEES", exchange: "NSE", name: "Nippon India ETF Nifty BeES", currency: "INR",
        coverage: { dividends: "available", splits: "available", earnings: "available" },
        dividends, splits: [split], earnings: [{ date: "2026-06-26", epsActual: 0.05 }],
      } });
    };
    serve([]);
    const load = () => provider.getCorporateActions("NIFTYBEES.NS");
    expect(await load()).toMatchObject({ coverage: { dividends: "unavailable", splits: "available" }, splits: [split], earnings: [] });
    const series = createTestResolvedSeries({ id: "fund", label: "Fund Close", unit: "INR", points: [] });
    expect(await totalReturnSeries(series, load, "INR", new Date("2026-11-25"))).toMatchObject({
      series: { returnBasis: "price" }, notice: "distribution history unavailable; showing the price return.",
    });
    serve([paid]);
    expect(await load()).toMatchObject({ coverage: { dividends: "available" }, dividends: [paid], splits: [split], earnings: [] });
  });

  test("fetches detailed intraday chart history with cloud intervals", async () => {
    apiClient.ensureVerifiedSession = async () => verifiedUser;

    const requestArgs: { current: { symbol: string; exchange: string; params: Record<string, string | number | undefined> } | null } = { current: null };
    apiClient.getCloudHistory = async (symbol, exchange, params = {}) => {
      requestArgs.current = { symbol, exchange, params };
      return {
        status: "success",
        data: [{
          date: "2026-03-27 10:15:00",
          close: 250.12,
        }],
      };
    };

    const provider = new GloomberbCloudProvider();
    const history = await provider.getDetailedPriceHistory(
      "AAPL",
      "NASDAQ",
      new Date("2026-03-27T14:00:00Z"),
      new Date("2026-03-27T16:00:00Z"),
      "15m",
    );

    expect(requestArgs.current).toEqual({
      symbol: "AAPL",
      exchange: "NASDAQ",
      params: {
        interval: "15min",
        startDate: "2026-03-27 10:00:00",
        endDate: "2026-03-27 12:00:00",
      },
    });
    expect(history).toHaveLength(1);
    expect(history[0]?.close).toBe(250.12);
    expect(history[0]?.date.toISOString()).toBe("2026-03-27T14:15:00.000Z");
  });

  test("rejects isolated cloud OHLC spikes so another history source can be used", async () => {
    apiClient.ensureVerifiedSession = async () => verifiedUser;
    apiClient.getCloudHistory = async () => ({
      status: "success",
      data: [
        {
          date: "2026-07-29T20:46:00Z",
          open: 728.4,
          high: 728.7,
          low: 728.3,
          close: 728.5,
          volume: 0,
        },
        {
          date: "2026-07-29T20:47:00Z",
          open: 686.98,
          high: 728.67,
          low: 686.98,
          close: 728.6,
          volume: 0,
        },
        {
          date: "2026-07-29T20:48:00Z",
          open: 728.6,
          high: 728.7,
          low: 728.1,
          close: 728.3,
          volume: 0,
        },
      ],
    });

    const provider = new GloomberbCloudProvider();

    await expect(
      provider.getPriceHistoryForResolution("SPY", "NYSEARCA", "1W", "1m"),
    ).rejects.toThrow("failed OHLC validation");
  });

  test("validates an outlier after normalizing descending cloud history", async () => {
    apiClient.ensureVerifiedSession = async () => verifiedUser;
    apiClient.getCloudHistory = async () => ({
      status: "success",
      data: [
        {
          date: "2026-07-29T20:48:00Z",
          open: 728.6,
          high: 728.7,
          low: 728.1,
          close: 728.3,
          volume: 0,
        },
        {
          date: "2026-07-29T20:47:00Z",
          open: 686.98,
          high: 728.67,
          low: 686.98,
          close: 728.6,
          volume: 0,
        },
        {
          date: "2026-07-29T20:46:00Z",
          open: 728.4,
          high: 728.7,
          low: 728.3,
          close: 728.5,
          volume: 0,
        },
      ],
    });

    const provider = new GloomberbCloudProvider();

    await expect(
      provider.getPriceHistoryForResolution("SPY", "NYSEARCA", "1W", "1m"),
    ).rejects.toThrow("failed OHLC validation");
  });

  test("preserves a wide cloud bar during a continuing price move", async () => {
    apiClient.ensureVerifiedSession = async () => verifiedUser;
    apiClient.getCloudHistory = async () => ({
      status: "success",
      data: [
        {
          date: "2026-07-29T20:10:00Z",
          open: 561.1,
          high: 561.3,
          low: 560.7,
          close: 560.8994,
        },
        {
          date: "2026-07-29T20:15:00Z",
          open: 560.11,
          high: 585.61,
          low: 553.41,
          close: 555.4,
        },
        {
          date: "2026-07-29T20:20:00Z",
          open: 555.2,
          high: 556,
          low: 548.9,
          close: 549.01,
        },
      ],
    });

    const provider = new GloomberbCloudProvider();
    const history = await provider.getPriceHistoryForResolution(
      "META",
      "NASDAQ",
      "1W",
      "5m",
    );

    expect(history).toHaveLength(3);
  });

  test("keeps a traded wick on a thin listing rather than rejecting its minute history", async () => {
    apiClient.ensureVerifiedSession = async () => verifiedUser;
    apiClient.getCloudHistory = async () => ({
      status: "success",
      data: [
        { date: "2026-11-17T15:16:00Z", close: 1.72 },
        { date: "2026-11-17T15:17:00Z", open: 1.72, high: 1.79, low: 1.72, close: 1.72, volume: 936 },
        { date: "2026-11-17T15:18:00Z", close: 1.71 },
      ],
    });

    const history = await new GloomberbCloudProvider().getPriceHistoryForResolution("DWSN", "NASDAQ", "1W", "1m");
    expect(history).toHaveLength(3);
    expect(history[1]).toMatchObject({ high: 1.79, close: 1.72, volume: 936 });
  });

  test("generic managed attribution cannot bypass malformed intraday history validation", async () => {
    apiClient.ensureVerifiedSession = async () => verifiedUser;
    apiClient.getCloudHistory = async () => ({
      status: "success",
      providerMeta: { provider: "gloom" },
      data: [
        { date: "2026-07-29T20:46:00Z", close: 728.5 },
        {
          date: "2026-07-29T20:47:00Z",
          open: 686.98,
          high: 728.67,
          low: 686.98,
          close: 728.6,
          volume: 0,
        },
        { date: "2026-07-29T20:48:00Z", close: 728.3 },
      ],
    });

    const provider = new GloomberbCloudProvider();
    await expect(provider.getPriceHistoryForResolution(
      "SPY",
      "NYSEARCA",
      "1W",
      "1m",
    )).rejects.toThrow("failed OHLC validation");
  });

  test("normalizes daily detailed history requests to 1day", async () => {
    apiClient.ensureVerifiedSession = async () => verifiedUser;

    const requestArgs: { current: Record<string, string | number | undefined> | null } = { current: null };
    apiClient.getCloudHistory = async (_symbol, _exchange, params = {}) => {
      requestArgs.current = params;
      return {
        status: "success",
        data: [],
      };
    };

    const provider = new GloomberbCloudProvider();
    await provider.getDetailedPriceHistory(
      "AAPL",
      "NASDAQ",
      // Daily requests name UTC days, as their callers build them.
      new Date(Date.UTC(2026, 0, 1)),
      new Date(Date.UTC(2026, 2, 27)),
      "1d",
    );

    expect(requestArgs.current).toEqual({
      interval: "1day",
      startDate: "2026-01-01",
      endDate: "2026-03-27",
    });
  });

  test("monthly requests use calendar dates even near a US timezone boundary", async () => {
    const requests: Array<Record<string, string | number | undefined>> = [];
    apiClient.getCloudHistory = async (_symbol, _exchange, params = {}) => {
      requests.push(params);
      return { status: "success", data: [{ date: "2026-08-01", close: 710 }] };
    };
    const provider = new GloomberbCloudProvider();
    const rows = await provider.getDetailedPriceHistory("QQQ", "NASDAQ", new Date("2026-01-01T00:00:00Z"), new Date("2026-09-01T00:00:00Z"), "1mo");
    expect(requests[0]).toEqual({ interval: "1month", startDate: "2026-01-01", endDate: "2026-09-01" });
    expect(rows[0]?.close).toBe(710);
    await provider.getPriceHistoryForResolution("QQQ", "NASDAQ", "ALL", "1mo");
    expect(requests[1]?.interval).toBe("1month");
    expect(requests[1]?.startDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(requests[1]?.endDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test("fetches fixed-resolution chart history with the requested interval", async () => {
    apiClient.ensureVerifiedSession = async () => verifiedUser;

    const requestArgs: { current: Record<string, string | number | undefined> | null } = { current: null };
    apiClient.getCloudHistory = async (_symbol, _exchange, params = {}) => {
      requestArgs.current = params;
      return {
        status: "success",
        data: [{
          date: "2026-03-27",
          close: 250.12,
        }],
      };
    };

    const provider = new GloomberbCloudProvider();
    const history = await provider.getPriceHistoryForResolution("AAPL", "NASDAQ", "1Y", "1wk");

    expect(requestArgs.current?.interval).toBe("1week");
    expect(requestArgs.current?.startDate).toBeDefined();
    expect(requestArgs.current?.endDate).toBeDefined();
    expect(history[0]?.close).toBe(250.12);
  });

  test("normalizes sub-unit cloud quotes to their main currency", async () => {
    apiClient.ensureVerifiedSession = async () => verifiedUser;
    apiClient.getCloudQuote = async () => ({
      status: "success",
      data: {
        symbol: "IQE",
        providerId: "gloomberb-cloud",
        price: 23.1,
        currency: "GBp",
        change: -1.4,
        changePercent: -5.71,
        previousClose: 24.5,
        lastUpdated: Date.now(),
        dataSource: "delayed",
      },
    });

    const provider = new GloomberbCloudProvider();
    const quote = await provider.getQuote("IQE", "LSE");

    expect(quote.currency).toBe("GBP");
    expect(quote.price).toBeCloseTo(0.231, 8);
    expect(quote.change).toBeCloseTo(-0.014, 8);
    expect(quote.previousClose).toBeCloseTo(0.245, 8);
  });

  test("normalizes sub-unit cloud history using the response currency metadata", async () => {
    apiClient.ensureVerifiedSession = async () => verifiedUser;
    apiClient.getCloudHistory = async () => ({
      status: "success",
      providerMeta: {
        currency: "GBp",
      },
      data: [{
        date: "2026-03-27 10:15:00",
        open: 22.55,
        high: 23.4,
        low: 22.1,
        close: 23.1,
      }],
    });

    const provider = new GloomberbCloudProvider();
    const history = await provider.getPriceHistory("IQE", "LSE", "1Y");

    expect(history[0]?.open).toBeCloseTo(0.2255, 8);
    expect(history[0]?.high).toBeCloseTo(0.234, 8);
    expect(history[0]?.low).toBeCloseTo(0.221, 8);
    expect(history[0]?.close).toBeCloseTo(0.231, 8);
  });

  test("preserves normalized LSE cloud history when currency metadata is missing or uses a major unit", async () => {
    const provider = new GloomberbCloudProvider();
    for (const currency of [undefined, "GBP", "USD"]) {
      apiClient.getCloudHistory = async () => ({
        status: "success",
        ...(currency ? { currency } : {}),
        data: [{ date: "2026-08-31T00:00:00.000Z", open: 1.241, high: 1.285, low: 1.198, close: 1.256, volume: 123 }],
      });
      const history = await provider.getPriceHistory("VOD:XLON", "LSE", "ALL");
      expect(history[0]).toMatchObject({ open: 1.241, high: 1.285, low: 1.198, close: 1.256, volume: 123 });
    }
  });

  test("reuses a fresh newestBars resolution read when escalating to whole history without refetching the newest chunk", async () => {
    const provider = new GloomberbCloudProvider();
    const calls: Array<{ startDate?: string; endDate?: string }> = [];
    // 5,000 daily bars starting 2007-01-23 so cappedAnswerStart triggers older-chunk reads.
    const newestStart = Date.UTC(2007, 0, 23);
    const newestBars = Array.from({ length: 5_000 }, (_, index) => ({
      date: new Date(newestStart + index * 86_400_000).toISOString(),
      open: 10, high: 11, low: 9, close: 10 + index * 0.01, volume: 100,
    }));
    const olderBar = { date: "2000-01-03T00:00:00.000Z", open: 2, high: 2.5, low: 1.9, close: 2.1, volume: 50 };
    apiClient.getCloudHistory = async (_symbol, _exchange, params) => {
      calls.push({ startDate: params?.startDate, endDate: params?.endDate });
      if (params?.endDate === "2007-01-23") {
        return { status: "success", data: [olderBar] };
      }
      if (params?.endDate && params.endDate < "2007-01-23") {
        return { status: "empty", data: [] };
      }
      return { status: "success", data: newestBars };
    };

    const newest = await provider.getPriceHistoryForResolution("AAPL", "NASDAQ", "ALL", "1d", { newestBars: true });
    expect(newest).toHaveLength(5_000);
    expect(calls).toHaveLength(1);
    const initialWindow = calls[0]!;

    // Escalate to whole history: must reuse the newest 5,000-bar chunk and only request older chunks.
    const whole = await provider.getPriceHistoryForResolution("AAPL", "NASDAQ", "ALL", "1d");
    expect(whole).toHaveLength(5_001);
    expect(whole[0]?.close).toBe(2.1);
    const repeatInitialCalls = calls.slice(1).filter(
      (call) => call.startDate === initialWindow.startDate && call.endDate === initialWindow.endDate,
    );
    expect(repeatInitialCalls).toHaveLength(0);

    // Explicit refresh bypasses the seed and fetches the initial window again.
    const callsBeforeRefresh = calls.length;
    await provider.getPriceHistoryForResolution("AAPL", "NASDAQ", "ALL", "1d", { cacheMode: "refresh" });
    expect(calls[callsBeforeRefresh]).toEqual(initialWindow);
  });

  test("preserves exact intraday futures resolution bounds and newest bar across bucket boundaries, plus explicit and delisted bounds", async () => {
    const calls: Array<{ symbol: string; exchange: string; params: Record<string, string | number | undefined> }> = [];
    const boundaryBar = { date: "2026-10-16T14:05:00Z", open: 5900, high: 5902, low: 5899.5, close: 5901.25, volume: 420 };
    const previousBar = { date: "2026-10-16T14:00:00Z", open: 5898, high: 5900.5, low: 5897.5, close: 5900, volume: 380 };
    apiClient.getCloudHistory = async (symbol, exchange, params = {}) => {
      calls.push({ symbol, exchange, params: { ...params } });
      return {
        status: "success",
        data: [previousBar, boundaryBar],
      };
    };

    const provider = new GloomberbCloudProvider();
    jest.useFakeTimers();
    try {
      // Exact 5-minute bucket boundary: rolling start/end stay unrounded and the newest boundary bar stays visible.
      jest.setSystemTime(new Date("2026-10-16T14:05:00.000Z"));
      const aliasAtBoundary = await provider.getPriceHistoryForResolutionWithMetadata("ES=F", "", "1W", "5m");
      expect(calls.at(-1)).toEqual({
        symbol: "ES=F",
        exchange: "",
        params: {
          interval: "5min",
          startDate: "2026-10-09T14:05:00Z",
          endDate: "2026-10-16T14:05:00Z",
        },
      });
      expect(aliasAtBoundary.points.map((point) => point.date.toISOString())).toEqual([
        "2026-10-16T14:00:00.000Z",
        "2026-10-16T14:05:00.000Z",
      ]);

      // Mid-bucket timestamp on a dated contract: exact moving start and end are preserved without truncating the newest bar.
      jest.setSystemTime(new Date("2026-10-16T14:05:37.000Z"));
      const datedMidBucket = await provider.getPriceHistoryForResolutionWithMetadata("CLZ26.NYM", "", "1D", "5m");
      expect(calls.at(-1)).toEqual({
        symbol: "CLZ26.NYM",
        exchange: "",
        params: {
          interval: "5min",
          startDate: "2026-10-15T14:05:37Z",
          endDate: "2026-10-16T14:05:37Z",
        },
      });
      expect(datedMidBucket.points.at(-1)?.date.toISOString()).toBe("2026-10-16T14:05:00.000Z");

      // Explicit detailed bounds stay exact.
      await provider.getDetailedPriceHistoryWithMetadata(
        "CLZ26.NYM",
        "",
        new Date("2026-10-15T13:17:29.000Z"),
        new Date("2026-10-16T14:05:11.000Z"),
        "5m",
      );
      expect(calls.at(-1)).toEqual({
        symbol: "CLZ26.NYM",
        exchange: "",
        params: {
          interval: "5min",
          startDate: "2026-10-15T13:17:29Z",
          endDate: "2026-10-16T14:05:11Z",
        },
      });

      // History recovery bounds stay exact and match the validated retention window.
      const recoveryAt = Date.parse("2026-10-16T14:05:37Z");
      const recoveryStart = new Date("2026-10-12T14:05:37Z");
      const recoveryEnd = new Date("2026-10-16T14:05:37Z");
      await provider.getDetailedPriceHistoryWithMetadata(
        "ES=F",
        "",
        recoveryStart,
        recoveryEnd,
        "5m",
        {
          historyRecovery: {
            sourceKey: "provider:gloomberb-cloud",
            request: {
              symbol: "ES=F",
              exchange: "",
              entityKey: "ES=F",
              interval: "5min",
              requestedStart: Date.parse("2026-10-09T14:05:37Z"),
              requestedEnd: recoveryEnd.getTime(),
            },
            retention: {
              version: 1,
              source: "gloom",
              symbol: "ES=F",
              exchange: "",
              interval: "5min",
              requestedStart: Date.parse("2026-10-09T14:05:37Z"),
              requestedEnd: recoveryEnd.getTime(),
              observedAt: recoveryAt,
              availableStart: Date.parse("2026-10-11T14:05:37Z"),
            },
          },
        },
      );
      expect(calls.at(-1)).toMatchObject({
        symbol: "ES=F",
        exchange: "",
        params: {
          interval: "5min",
          startDate: "2026-10-12T14:05:37Z",
          endDate: "2026-10-16T14:05:37Z",
        },
      });
      expect(calls.at(-1)?.params.historyRecovery).toBeDefined();

      // Delisted listings keep their last-session end bound on follow-up rolling reads.
      const delistedCalls: Array<{ startDate?: string; endDate?: string }> = [];
      apiClient.getCloudHistory = async (_symbol, _exchange, params = {}) => {
        delistedCalls.push({ startDate: params.startDate, endDate: params.endDate });
        return {
          status: "success",
          delisting: { status: "delisted", historyStart: "2020-01-02", lastTradeDate: "2026-09-30" },
          data: [{ date: "2026-09-30T14:00:00Z", close: 72.5 }],
        };
      };
      await provider.getPriceHistoryForResolutionWithMetadata("CLV26.NYM", "", "1W", "5m");
      expect(delistedCalls).toEqual([
        { startDate: "2026-10-09T14:05:37Z", endDate: "2026-10-16T14:05:37Z" },
        { startDate: "2026-09-24T00:00:00Z", endDate: "2026-10-01T00:00:00Z" },
      ]);
      delistedCalls.length = 0;
      jest.setSystemTime(new Date("2026-10-16T14:09:42.000Z"));
      await provider.getPriceHistoryForResolutionWithMetadata("CLV26.NYM", "", "1W", "5m");
      expect(delistedCalls).toEqual([
        { startDate: "2026-09-24T00:00:00Z", endDate: "2026-10-01T00:00:00Z" },
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  test("fetches options chains from the cloud market endpoint", async () => {
    apiClient.ensureVerifiedSession = async () => verifiedUser;

    const requestArgs: { current: { symbol: string; exchange?: string; expirationDate?: number } | null } = { current: null };
    apiClient.getCloudOptionsChain = async (symbol, exchange, expirationDate) => {
      requestArgs.current = { symbol, exchange, expirationDate };
      return {
        status: "success",
        data: {
          providerId: "gloomberb-cloud",
          underlyingSymbol: "AMD",
          expirationDates: [1_800_000_000],
          dataSource: "live",
          feed: "opra",
          delayMinutes: 0,
          realtimeEligible: true,
          asOf: "2027-01-15T14:30:00.000Z",
          calls: [{
            contractSymbol: "AMD270917C00230000",
            strike: 230,
            currency: "USD",
            lastPrice: 11,
            change: 1,
            percentChange: 10,
            volume: 10,
            openInterest: 20,
            bid: 10,
            ask: 12,
            impliedVolatility: 0.4,
            inTheMoney: false,
            expiration: 1_800_000_000,
            lastTradeDate: 1_799_000_000,
          }],
          puts: [],
        },
      };
    };

    const provider = new GloomberbCloudProvider();
    const chain = await provider.getOptionsChain("AMD", "NASDAQ", 1_800_000_000);

    expect(requestArgs.current).toEqual({
      symbol: "AMD",
      exchange: "NASDAQ",
      expirationDate: 1_800_000_000,
    });
    expect(chain.underlyingSymbol).toBe("AMD");
    expect(chain.calls[0]?.contractSymbol).toBe("AMD270917C00230000");
    expect(chain).toMatchObject({
      providerId: "gloomberb-cloud",
      dataSource: "live",
      feed: "opra",
      delayMinutes: 0,
      realtimeEligible: true,
      asOf: "2027-01-15T14:30:00.000Z",
    });
  });

  test("a chain is its standard contracts; a numbered root's are listed only when asked for", async () => {
    apiClient.ensureVerifiedSession = async () => verifiedUser;
    const contract = (contractSymbol: string, adjusted?: { root: string; deliverable: string | null }) => ({
      contractSymbol, strike: 9, currency: "USD", lastPrice: 0, change: 0, percentChange: 0, bid: 1, ask: 1.2,
      impliedVolatility: 0, inTheMoney: true, expiration: 1_793_923_200, lastTradeDate: 0, ...(adjusted ? { adjusted } : {}),
    });
    let asked: { adjusted?: boolean } | undefined;
    apiClient.getCloudOptionsChain = async (_symbol, _exchange, _expiration, options) => {
      asked = options;
      // A server that does not filter sends both; one that does tags the adjusted ones it lists on request.
      return { status: "success", data: { providerId: "gloomberb-cloud", underlyingSymbol: "ETHA", expirationDates: [1_793_923_200],
        calls: [contract("ETHA261106C00009000"), contract("ETHA1261106C00009000", options?.adjusted ? { root: "ETHA1", deliverable: "15 ETHA" } : undefined)],
        puts: [contract("ETHA1261106P00009000")] } };
    };
    const provider = new GloomberbCloudProvider();
    const standard = await provider.getOptionsChain("ETHA", "NASDAQ", 1_793_923_200);
    expect([...standard.calls, ...standard.puts].map((entry) => entry.contractSymbol)).toEqual(["ETHA261106C00009000"]);
    expect(asked?.adjusted).toBe(false);
    const adjusted = await provider.getOptionsChain("ETHA", "NASDAQ", 1_793_923_200, { adjustedOptions: true });
    expect(asked?.adjusted).toBe(true);
    // The untagged one is tagged by its root, its deliverable unstated.
    expect([...adjusted.calls, ...adjusted.puts].map((entry) => [entry.contractSymbol, entry.adjusted]))
      .toEqual([["ETHA1261106C00009000", { root: "ETHA1", deliverable: "15 ETHA" }], ["ETHA1261106P00009000", { root: "ETHA1", deliverable: null }]]);
  });

  test("preserves original target context when streaming quotes", () => {
    let unsubscribeCalled = false;
    const seenQuotes: Array<{ price: number; currency: string }> = [];
    apiClient.subscribeQuotes = (_targets, onQuote) => {
      onQuote(
        { symbol: "AAPL", exchange: "NASDAQ" },
        {
          symbol: "AAPL",
          providerId: "gloomberb-cloud",
          price: 23.1,
          currency: "GBp",
          change: -1.4,
          changePercent: 0.5,
          lastUpdated: Date.now(),
          dataSource: "live",
        },
      );
      return () => {
        unsubscribeCalled = true;
      };
    };

    const provider = new GloomberbCloudProvider();
    const seenTargets: Array<{ brokerId?: string; brokerInstanceId?: string }> = [];
    const unsubscribe = provider.subscribeQuotes([{
      symbol: "AAPL",
      exchange: "NASDAQ",
      context: {
        brokerId: "ibkr",
        brokerInstanceId: "ibkr-live",
      },
    }], (target, quote) => {
      seenTargets.push({
        brokerId: target.context?.brokerId,
        brokerInstanceId: target.context?.brokerInstanceId,
      });
      seenQuotes.push({
        price: quote.price,
        currency: quote.currency,
      });
    });

    expect(seenTargets).toEqual([{
      brokerId: "ibkr",
      brokerInstanceId: "ibkr-live",
    }]);
    expect(seenQuotes).toEqual([{
      price: 0.231,
      currency: "GBP",
    }]);

    unsubscribe();
    expect(unsubscribeCalled).toBe(true);
  });

  test("maps news ticker labels from validated story links only", async () => {
    apiClient.getCloudNews = async () => ({
      items: [{
        id: "story-1",
        headline: "Sanofi reports vaccine update",
        summary: "Sanofi and Moderna shared new vaccine data.",
        topic: "product_approval",
        topics: ["product_approval"],
        category: "product_approval",
        sentiment: "positive",
        sectors: ["health_care"],
        firstPublishedAt: "2026-04-01T10:00:00.000Z",
        lastPublishedAt: "2026-04-01T10:05:00.000Z",
        firstSeenAt: "2026-04-01T10:00:10.000Z",
        lastSeenAt: "2026-04-01T10:05:10.000Z",
        primaryUrl: "https://example.com/sny-vaccine",
        primarySource: "example-wire",
        scores: {
          importance: 77,
          urgency: 66,
          marketImpact: 82,
          novelty: 71,
          confidence: 93,
        },
        flags: {
          breaking: false,
          developing: false,
          stale: false,
        },
        variantCount: 1,
        sourceCount: 1,
        sources: ["example-wire"],
        entities: [{
          id: "entity-1",
          entityType: "company",
          name: "Sanofi",
          symbol: "SNY",
          exchange: "NASDAQ",
          canonicalTicker: "SNY:NASDAQ",
          role: null,
          confidence: 0.95,
        }, {
          id: "entity-2",
          entityType: "company",
          name: "Noise Corp",
          symbol: "NOISE",
          exchange: "OTC",
          canonicalTicker: "NOISE:OTC",
          role: null,
          confidence: 0.6,
        }],
        tickerLinks: [{
          symbol: "SNY",
          exchange: "NASDAQ",
          canonicalTicker: "SNY:NASDAQ",
          relationType: "direct",
          displayTier: "primary",
          confidence: 0.98,
          relevanceScore: 95,
          impactScore: 88,
          sentiment: "positive",
        }, {
          symbol: "SNY",
          exchange: "NASDAQ",
          canonicalTicker: "SNY:NASDAQ",
          relationType: "direct",
          displayTier: "primary",
          confidence: 0.98,
          relevanceScore: 95,
          impactScore: 88,
          sentiment: "positive",
        }, {
          symbol: "MRNA",
          exchange: "NASDAQ",
          canonicalTicker: "MRNA:NASDAQ",
          relationType: "competitor",
          displayTier: "related",
          confidence: 0.8,
          relevanceScore: 65,
          impactScore: 54,
          sentiment: "neutral",
        }],
      }],
      nextCursor: null,
    });

    const source = createGloomberbCloudCapabilities().find((capability) => capability.kind === "news") as NewsCapability;
    const news = await source.provider.fetchNews({ feed: "top", ticker: "SNY" });

    expect(news[0]?.tickers).toEqual(["SNY", "MRNA"]);
    expect(news[0]?.importance).toBe(77);
    expect(news[0]?.scores).toEqual({
      importance: 77,
      urgency: 66,
      marketImpact: 82,
      novelty: 71,
      confidence: 93,
    });
  });

  test("fetches story detail with ordered source items", async () => {
    let requestedStoryId = "";
    apiClient.getCloudNewsStory = async (storyId) => {
      requestedStoryId = storyId;
      return makeCloudNewsPayload({
        id: storyId,
        items: [{
          id: "item-2",
          sourceKey: "wire-b",
          sourceName: "Wire B",
          title: "Follow-up",
          summary: "More details emerged.",
          url: "https://example.com/follow-up",
          publishedAt: "2026-04-01T10:05:00.000Z",
          hasArticleText: true,
        }, {
          id: "item-1",
          sourceKey: "wire-a",
          sourceName: "Wire A",
          title: "Original",
          summary: "The first report.",
          url: "https://example.com/original",
          publishedAt: "2026-04-01T10:00:00.000Z",
          hasArticleText: false,
        }],
      });
    };

    const source = createGloomberbCloudCapabilities().find((capability) => capability.kind === "news") as NewsCapability;
    const story = await source.provider.fetchNewsStory?.("story-1");

    expect(requestedStoryId).toBe("story-1");
    expect(story?.items?.map((item) => item.id)).toEqual(["item-2", "item-1"]);
    expect(story?.items?.[0]?.publishedAt).toEqual(new Date("2026-04-01T10:05:00.000Z"));
  });

  test("preserves Gloom Wire publisher label and keyFacts bullets from cloud news responses", async () => {
    apiClient.getCloudNewsStory = async () => makeCloudNewsPayload({
      primarySource: "gloom-wire",
      primaryPublisher: "Gloom Wire",
      keyFacts: ["Revenue guidance lifted to $95B", "  ", "Gross margin guided to 47.5%"],
      items: [{
        id: "item-1",
        sourceKey: "gloom-wire",
        sourceName: "Bloomberg",
        title: "Apple Lifts Outlook on iPhone Demand",
        url: "https://www.bloomberg.com/news/articles/aapl-outlook",
        publishedAt: "2026-04-01T10:00:00.000Z",
      }],
    });

    const source = createGloomberbCloudCapabilities().find((capability) => capability.kind === "news") as NewsCapability;
    const story = await source.provider.fetchNewsStory?.("story-1");

    expect(story?.source).toBe("Gloom Wire");
    expect(story?.keyFacts).toEqual(["Revenue guidance lifted to $95B", "Gross margin guided to 47.5%"]);
    expect(story?.items?.[0]?.sourceName).toBe("Bloomberg");
  });
});

test("cloud SEC acceptance keeps timezone-free source values without using the machine timezone", async () => {
  apiClient.ensureVerifiedSession = async () => verifiedUser;
  const values = ["2025-03-20T20:10:11.000Z", "2025-03-20T16:10:11", "20250320161011"];
  apiClient.getCloudSecFilings = async () => ({ filings: values.map((acceptedAt, index) => ({
    accessionNumber: String(index), form: "8-K", filingDate: "2025-03-20", acceptedAt,
    cik: "0001048911", filingUrl: "https://www.sec.gov/filing",
  })) });
  const rows = await new GloomberbCloudProvider().getSecFilings("FDX");
  expect(rows.map((row) => row.acceptedAtRaw)).toEqual(values);
  expect(rows.map((row) => row.acceptedAt?.toISOString())).toEqual([values[0], undefined, undefined]);
});


test("anonymous earnings retain estimate units and deserialize report dates across bounded batches", async () => {
  apiClient.ensureVerifiedSession = async () => { throw new Error("Must not require a session"); };
  const batches: string[][] = [];
  apiClient.getMarketEarningsCalendar = async (symbols) => {
    batches.push(symbols);
    return { status: "success", data: symbols.map(symbol => ({ symbol, name: symbol,
      earningsDate: "2026-11-05T21:00:00Z", earningsCallDate: "2026-11-05T22:00:00Z",
      epsEstimate: 1.5, epsActual: null, revenueEstimate: 100, revenueActual: null, surprise: null, timing: "AMC",
      estimateBasis: { epsEstimate: { source: "earningsTrend", sourceValue: 150, currency: "GBP", sourceCurrency: "GBp", period: "0q", periodEndDate: "2026-09-30" } },
    })) };
  };
  const provider = new GloomberbCloudProvider();
  const events = await provider.getEarningsCalendar([...Array.from({ length: 101 }, (_, i) => `S${i}`), " s0 "]);
  expect(batches.map(batch => batch.length)).toEqual([100, 1]);
  expect(events).toHaveLength(101);
  expect(events[0]?.earningsDate).toEqual(new Date("2026-11-05T21:00:00Z"));
  expect(events[0]?.earningsCallDate).toEqual(new Date("2026-11-05T22:00:00Z"));
  expect(events[0]?.estimateBasis?.epsEstimate).toMatchObject({ currency: "GBP", sourceValue: 150, periodEndDate: "2026-09-30" });
  apiClient.getCloudArticleSummary = async url => ({ summary: url === "https://example.com/story" ? "Story summary" : null });
  expect(await provider.getArticleSummary("https://example.com/story")).toBe("Story summary");
});

describe("Taiwan board alias fallback (saved TWSE keys for TPEx stocks)", () => {
  test("gates TWSE->TPEX fallback on positive TPEx membership across quote, metadata, batch, and financials without double-requesting TWSE or unknown codes", async () => {
    const provider = new GloomberbCloudProvider();
    const quoteCalls: Array<[string, string | undefined]> = [];
    apiClient.getCloudQuote = async (symbol, exchange) => {
      quoteCalls.push([symbol, exchange]);
      if (symbol === "8299" && exchange === "TPEX") {
        return {
          status: "success",
          data: {
            symbol: "8299",
            name: "Phison Electronics Corporation",
            price: 520,
            currency: "TWD",
            change: 10,
            changePercent: 1.96,
            lastUpdated: Date.now(),
            listingExchangeName: "TPEX",
            exchangeName: "TPEX",
          },
        };
      }
      return { status: "empty", reasonCode: "NOT_FOUND", message: "Not found", data: null };
    };

    // Confirmed TPEx code saved under TWSE falls back to TPEX.
    const phison = await provider.getQuote("8299:TWSE", "TWSE");
    expect(phison).toMatchObject({
      symbol: "8299:TWSE",
      price: 520,
      listingExchangeName: "TWSE",
      exchangeName: "TWSE",
      tradingExchangeName: "TPEX",
    });
    expect(providerQuoteMatchesTarget(phison, "8299:TWSE", "TWSE")).toBe(true);

    // TWSE controls (2330, 2317), unknown codes (9999), and prefix/pattern non-members (8299ZZ, 70000Z) make NO TPEX call on NOT_FOUND.
    for (const nonMember of ["2330", "2317", "9999", "8299ZZ", "70000Z"]) {
      await expect(provider.getQuote(`${nonMember}:TWSE`, "TWSE")).rejects.toBeInstanceOf(ProviderMissError);
    }
    expect(quoteCalls).toEqual([
      ["8299", "TWSE"],
      ["8299", "TPEX"],
      ["2330", "TWSE"],
      ["2317", "TWSE"],
      ["9999", "TWSE"],
      ["8299ZZ", "TWSE"],
      ["70000Z", "TWSE"],
    ]);

    // Same exact-membership gating applies to getQuoteMetadata.
    quoteCalls.length = 0;
    const meta = await provider.getQuoteMetadata("8299:TWSE", "TWSE");
    expect(meta).toMatchObject({ listingExchangeName: "TWSE" });
    for (const nonMember of ["2330", "9999", "8299ZZ", "70000Z"]) {
      await expect(provider.getQuoteMetadata(`${nonMember}:TWSE`, "TWSE")).rejects.toBeInstanceOf(ProviderMissError);
    }
    expect(quoteCalls).toEqual([
      ["8299", "TWSE"],
      ["8299", "TPEX"],
      ["2330", "TWSE"],
      ["9999", "TWSE"],
      ["8299ZZ", "TWSE"],
      ["70000Z", "TWSE"],
    ]);

    // Batch quote fallback retries ONLY confirmed exact TPEx codes (never 2330, 2317, 9999, 8299ZZ, or 70000Z).
    const batchCalls: Array<Array<{ symbol: string; exchange?: string }>> = [];
    apiClient.getCloudQuotesBatch = async (targets) => {
      batchCalls.push(targets);
      return {
        status: "success",
        data: {
          items: targets.map((target) => {
            if (target.symbol === "8299" && target.exchange === "TPEX") {
              return {
                symbol: "8299",
                exchange: "TPEX",
                status: "success" as const,
                data: {
                  symbol: "8299",
                  name: "Phison Electronics",
                  price: 520,
                  currency: "TWD",
                  change: 0,
                  changePercent: 0,
                  lastUpdated: Date.now(),
                  listingExchangeName: "TPEX",
                  exchangeName: "TPEX",
                },
              };
            }
            return {
              symbol: target.symbol,
              exchange: target.exchange,
              status: "empty" as const,
              reasonCode: "NOT_FOUND",
              data: null,
            };
          }),
        },
      };
    };

    const batch = await provider.getQuotesBatch([
      { symbol: "8299:TWSE", exchange: "TWSE" },
      { symbol: "2330:TWSE", exchange: "TWSE" },
      { symbol: "2317:TWSE", exchange: "TWSE" },
      { symbol: "9999:TWSE", exchange: "TWSE" },
      { symbol: "8299ZZ:TWSE", exchange: "TWSE" },
      { symbol: "70000Z:TWSE", exchange: "TWSE" },
    ]);
    expect(batchCalls).toEqual([
      [
        { symbol: "8299", exchange: "TWSE" },
        { symbol: "2330", exchange: "TWSE" },
        { symbol: "2317", exchange: "TWSE" },
        { symbol: "9999", exchange: "TWSE" },
        { symbol: "8299ZZ", exchange: "TWSE" },
        { symbol: "70000Z", exchange: "TWSE" },
      ],
      [{ symbol: "8299", exchange: "TPEX" }],
    ]);
    expect(batch.find((entry) => entry.target.symbol === "8299:TWSE")?.quote).toMatchObject({
      symbol: "8299:TWSE",
      price: 520,
      listingExchangeName: "TWSE",
      tradingExchangeName: "TPEX",
    });
    for (const nonMember of ["2330:TWSE", "9999:TWSE", "8299ZZ:TWSE", "70000Z:TWSE"]) {
      expect(batch.find((entry) => entry.target.symbol === nonMember)?.quote).toBeNull();
    }

    // A batch with only prefix/pattern non-members makes a single TWSE call and zero TPEX calls.
    batchCalls.length = 0;
    await provider.getQuotesBatch([
      { symbol: "8299ZZ:TWSE", exchange: "TWSE" },
      { symbol: "70000Z:TWSE", exchange: "TWSE" },
    ]);
    expect(batchCalls).toEqual([[
      { symbol: "8299ZZ", exchange: "TWSE" },
      { symbol: "70000Z", exchange: "TWSE" },
    ]]);

    // Financials also require exact TPEx membership without retrying 2330, 9999, 8299ZZ, or 70000Z.
    const finCalls: Array<[string, string | undefined]> = [];
    apiClient.getCloudFinancials = async (symbol, exchange) => {
      finCalls.push([symbol, exchange]);
      if (symbol === "8299" && exchange === "TPEX") {
        return {
          status: "success",
          data: {
            quote: {
              symbol: "8299",
              name: "Phison Electronics",
              price: 520,
              currency: "TWD",
              change: 0,
              changePercent: 0,
              lastUpdated: Date.now(),
              listingExchangeName: "TPEX",
              exchangeName: "TPEX",
            },
            annualStatements: [],
            quarterlyStatements: [],
            priceHistory: [],
          },
        };
      }
      return { status: "empty", reasonCode: "NOT_FOUND", data: null };
    };

    const financials = await provider.getTickerFinancials("8299:TWSE", "TWSE");
    expect(financials.quote).toMatchObject({
      symbol: "8299:TWSE",
      price: 520,
      listingExchangeName: "TWSE",
      tradingExchangeName: "TPEX",
    });
    for (const nonMember of ["2330", "9999", "8299ZZ", "70000Z"]) {
      await expect(provider.getTickerFinancials(`${nonMember}:TWSE`, "TWSE")).rejects.toBeInstanceOf(ProviderMissError);
    }
    expect(finCalls).toEqual([
      ["8299", "TWSE"],
      ["8299", "TPEX"],
      ["2330", "TWSE"],
      ["9999", "TWSE"],
      ["8299ZZ", "TWSE"],
      ["70000Z", "TWSE"],
    ]);
  });

  test("rejects mismatched-issuer or unnamed TPEX fallback answers in getTickerFinancials and getQuote", async () => {
    const provider = new GloomberbCloudProvider();

    for (const mismatchedQuote of [
      { symbol: "3317", name: "Powerlong Commercial", price: 3.1, currency: "HKD", change: 0, changePercent: 0, lastUpdated: Date.now(), listingExchangeName: "HKEX", exchangeName: "HKEX" },
      { symbol: "3317", name: "Flying Garden", price: 2400, currency: "JPY", change: 0, changePercent: 0, lastUpdated: Date.now(), listingExchangeName: "JPX", exchangeName: "JPX" },
      { symbol: "3317", name: "Unnamed Issuer", price: 40, currency: "TWD", change: 0, changePercent: 0, lastUpdated: Date.now() },
      { symbol: "8299", name: "Wrong Code", price: 520, currency: "TWD", change: 0, changePercent: 0, lastUpdated: Date.now(), listingExchangeName: "TPEX", exchangeName: "TPEX" },
      undefined,
    ]) {
      apiClient.getCloudFinancials = async (_symbol, exchange) => {
        if (exchange === "TWSE") return { status: "empty", reasonCode: "NOT_FOUND", data: null };
        return {
          status: "success",
          data: {
            ...(mismatchedQuote ? { quote: mismatchedQuote } : {}),
            annualStatements: [{ date: "2025-12-31", totalRevenue: 999 }],
            quarterlyStatements: [],
            priceHistory: [],
          } as any,
        };
      };
      await expect(provider.getTickerFinancials("3317:TWSE", "TWSE")).rejects.toBeInstanceOf(ProviderMissError);
    }

    // Unnamed quote on TPEX fallback is also rejected by getQuote.
    apiClient.getCloudQuote = async (_symbol, exchange) => {
      if (exchange === "TWSE") return { status: "empty", reasonCode: "NOT_FOUND", data: null };
      return {
        status: "success",
        data: { symbol: "3317", name: "Unnamed", price: 40, currency: "TWD", change: 0, changePercent: 0, lastUpdated: Date.now() },
      };
    };
    await expect(provider.getQuote("3317:TWSE", "TWSE")).rejects.toBeInstanceOf(ProviderMissError);
  });
});
