import { useRegularMarketSession } from "../../test-support/market-session";
import { describe, expect, it } from "bun:test";
import { createManualFrameDriver, DataFrameScheduler } from "../frame-scheduler";
import { resolveHeaderMarket } from "../market/header-market";
import { resolveHeaderQuote } from "../../components/layout/market-summary";
import { MarketDataCoordinator, savedCopyEntryAt } from "./index";
import { ApiRequestError } from "../../api-client/errors";
import { MemoryResourceStore } from "../../data/memory-resource-store";
import { CachedQuery } from "../../data/cached-query";
import { setSavedCopyStore } from "../../data/pane-saved-copies";
import type { DataProvider, QuoteSubscriptionTarget } from "../../types/data-provider";
import type { InstrumentSearchResult } from "../../types/instrument";
import type { PricePoint, Quote } from "../../types/financials";
import { createTestDataProvider, createTestFinancials } from "../../test-support/data-provider";
import { SNAPSHOT_FAILURE_RETRY_MS } from "./entries";
import { AssetDataRouter } from "../../sources/provider-router";
import { perpetualQuote, streamedPerpetualQuote } from "../../sources/gloomberb-cloud/perpetuals";
import { perpetualListing } from "../../tickers/perpetual-listing";
import { perpRow } from "../../plugins/builtin/crypto/perps/test-fixture";

// Stream ticks apply on a data frame; these tests step that frame directly.
const streamClock = createManualFrameDriver(0);
const streamFrames = new DataFrameScheduler(streamClock.driver);

useRegularMarketSession();

function createProvider(overrides: Partial<DataProvider> = {}): DataProvider {
  return createTestDataProvider({
    id: "test-provider",
    getTickerFinancials: async () => createTestFinancials({
      quote: {
        symbol: "AAPL",
        price: 100,
        currency: "USD",
        change: 1,
        changePercent: 1,
        lastUpdated: Date.now(),
      },
      fundamentals: { marketCap: 1 } as any,
      profile: { sector: "Tech" },
    }),
    getQuote: async () => ({
      symbol: "AAPL",
      price: 100,
      currency: "USD",
      change: 1,
      changePercent: 1,
      lastUpdated: Date.now(),
    } satisfies Quote),
    search: async () => [] satisfies InstrumentSearchResult[],
    ...overrides,
  });
}

describe("MarketDataCoordinator", () => {
  it("replaces a quote opened from disk on the first refresh without waiting for the saved quote to expire", async () => {
    const previous = setSavedCopyStore(new MemoryResourceStore());
    const instrument = { symbol: "AAPL", exchange: "NASDAQ" };
    const initial = new MarketDataCoordinator(createProvider());
    const refreshed = Promise.withResolvers<Quote>();
    let requests = 0;
    const reopened = new MarketDataCoordinator(createProvider({ getQuote: () => { requests++; return refreshed.promise; } }));
    try {
      const first = await initial.loadQuote(instrument);
      const saved = reopened.getQuoteEntry(instrument);
      expect(saved.data?.price).toBe(100);
      expect(savedCopyEntryAt(saved)).toBe(first.fetchedAt);
      const load = reopened.loadQuote(instrument);
      expect(reopened.getQuoteEntry(instrument).lastGoodData?.price).toBe(100);
      refreshed.resolve({ ...first.data!, price: 102, lastUpdated: first.data!.lastUpdated + 1 });
      await load;
      expect(requests).toBe(1);
      expect(reopened.getQuoteEntry(instrument).data?.price).toBe(102);
      expect(savedCopyEntryAt(reopened.getQuoteEntry(instrument))).toBeNull();
    } finally {
      initial.destroy();
      reopened.destroy();
      setSavedCopyStore(previous);
    }
  });

  it("builds a ticker snapshot from the centralized stores", async () => {
    const provider = createProvider({
      getTickerFinancials: async () => createTestFinancials({
        quote: {
          symbol: "AAPL",
          providerId: "gloomberb-cloud",
          price: 189.12,
          currency: "USD",
          change: 2.1,
          changePercent: 1.12,
          lastUpdated: 1_700_000_000_000,
        },
        fundamentals: { trailingPE: 28.1 },
        profile: { sector: "Technology", industry: "Consumer Electronics" },
        annualStatements: [{ date: "2024-09-30", totalRevenue: 1 }],
        quarterlyStatements: [{ date: "2024-12-31", totalRevenue: 1 }],
      }),
    });
    const coordinator = new MarketDataCoordinator(provider);
    const instrument = { symbol: "AAPL", exchange: "NASDAQ" };

    await coordinator.loadSnapshot(instrument);

    expect(coordinator.getQuoteEntry(instrument).data?.price).toBe(189.12);
    expect(coordinator.getTickerFinancialsSync(instrument)?.fundamentals?.trailingPE).toBe(28.1);
    expect(coordinator.getTickerFinancialsSync(instrument)?.profile?.industry).toBe("Consumer Electronics");
  });

  it("keeps last good chart data when a refresh returns empty", async () => {
    const histories: PricePoint[][] = [
      [
        { date: new Date("2024-01-01"), close: 100 },
        { date: new Date("2024-01-02"), close: 101 },
      ],
      [],
    ];
    const provider = createProvider({
      getPriceHistory: async () => histories.shift() ?? [],
    });
    const coordinator = new MarketDataCoordinator(provider);
    const request = {
      instrument: { symbol: "AAPL", exchange: "NASDAQ" },
      bufferRange: "1Y" as const,
      granularity: "range" as const,
    };

    const first = await coordinator.loadChart(request);
    expect(first.data?.length).toBe(2);

    const second = await coordinator.loadChart(request, { forceRefresh: true });
    expect(second.data).toBeNull();
    expect(second.lastGoodData?.length).toBe(2);
  });

  it("reuses fresh snapshots instead of refetching on every pane rerender", async () => {
    let calls = 0;
    const provider = createProvider({
      getTickerFinancials: async () => {
        calls += 1;
        return createTestFinancials({
          quote: {
            symbol: "AAPL",
            price: 100 + calls,
            currency: "USD",
            change: 1,
            changePercent: 1,
            lastUpdated: Date.now(),
          },
          fundamentals: { marketCap: calls } as any,
        });
      },
    });
    const coordinator = new MarketDataCoordinator(provider);
    const instrument = { symbol: "AAPL", exchange: "NASDAQ" };

    const first = await coordinator.loadSnapshot(instrument);
    const second = await coordinator.loadSnapshot(instrument);
    const refreshed = await coordinator.loadSnapshot(instrument, { forceRefresh: true });

    expect(first.data?.quote?.price).toBe(101);
    expect(second.data?.quote?.price).toBe(101);
    expect(refreshed.data?.quote?.price).toBe(102);
    expect(calls).toBe(2);
  });

  it("does not ask again for financials that just failed until the retry window passes, unless forced", async () => {
    let calls = 0;
    const provider = createProvider({
      getTickerFinancials: async () => {
        calls += 1;
        throw new Error("No provider available for ^SPX");
      },
    });
    const coordinator = new MarketDataCoordinator(provider);
    const instrument = { symbol: "^SPX", exchange: "CHICAGO BOARD OPTIONS EXCHANGE" };
    const realNow = Date.now;
    const start = realNow();
    try {
      Date.now = () => start;
      expect((await coordinator.loadSnapshot(instrument)).phase).toBe("error");
      Date.now = () => start + 60_000;
      await coordinator.loadSnapshot(instrument);
      await coordinator.loadSnapshotsBatch([instrument]);
      expect(calls).toBe(1);

      await coordinator.loadSnapshot(instrument, { forceRefresh: true });
      expect(calls).toBe(2);

      Date.now = () => start + 60_000 + SNAPSHOT_FAILURE_RETRY_MS;
      await coordinator.loadSnapshot(instrument);
      expect(calls).toBe(3);
    } finally {
      Date.now = realNow;
    }
  });

  it("serves USD exchange rates without hitting the provider", async () => {
    let calls = 0;
    const provider = createProvider({
      getExchangeRate: async () => {
        calls += 1;
        return 1;
      },
    });
    const coordinator = new MarketDataCoordinator(provider);

    const entry = await coordinator.loadFxRate("usd");

    expect(entry.data).toBe(1);
    expect(entry.source).toBe("static");
    expect(calls).toBe(0);
  });

  it("retries a recently retrieved stale FX rate without changing its source time on failure", async () => {
    const now = Date.now();
    let calls = 0;
    const provider = createProvider({
      getExchangeRateSnapshot: async () => {
        if (++calls > 1) throw new Error("rate provider offline");
        return { fromCurrency: "EUR", toCurrency: "USD", rate: 1.16, source: "gloom",
          asOf: new Date(now - 7_200_000).toISOString(), fetchedAt: new Date(now).toISOString(),
          staleAt: new Date(now - 3_600_000).toISOString(), stale: true };
      },
    });
    const coordinator = new MarketDataCoordinator(provider);
    const first = await coordinator.loadFxRate("EUR");
    const retry = await coordinator.loadFxRate("EUR");
    expect(calls).toBe(2);
    expect(first.asOf).toBe(now - 7_200_000);
    expect(retry.lastGoodData).toBe(1.16);
    expect(retry.asOf).toBe(first.asOf);
    expect(retry.fetchedAt).toBe(first.fetchedAt);
    expect(retry.error?.message).toContain("offline");
  });

  it("reuses fresh empty tab query results instead of refetching on reopen", async () => {
    let optionsCalls = 0;
    const provider = createProvider({
      getOptionsChain: async () => {
        optionsCalls += 1;
        return {
          underlyingSymbol: "AAPL",
          expirationDates: [],
          calls: [],
          puts: [],
        };
      },
    });
    const coordinator = new MarketDataCoordinator(provider);
    const instrument = { symbol: "AAPL", exchange: "NASDAQ" };

    const firstOptions = await coordinator.loadOptions({ instrument });
    const secondOptions = await coordinator.loadOptions({ instrument });

    expect(firstOptions.error?.reasonCode).toBe("NO_DATA");
    expect(secondOptions.error?.reasonCode).toBe("NO_DATA");
    expect(optionsCalls).toBe(1);
  });

  it("a caller that values a chain waits for a stale stored copy's refresh, joining the one the app started", async () => {
    // The app revalidates in the background: a stored chain past its stale time answers at once while it is read again.
    const stale = { underlyingSymbol: "AVGO", expirationDates: [1_798_675_200], calls: [], puts: [], asOf: "2026-11-27T18:15:00.000Z" };
    const fresh = { ...stale, asOf: "2026-11-30T15:00:00.000Z" };
    let fetches = 0;
    let release: () => void = () => {};
    const query = new CachedQuery({
      read: () => ({ value: stale, fetchedAt: 1, staleAt: 2, expiresAt: Number.MAX_SAFE_INTEGER, source: "test" }),
      fetch: async () => {
        fetches += 1;
        await new Promise<void>((resolve) => { release = resolve; });
        return { value: fresh, fetchedAt: Date.now(), staleAt: Number.MAX_SAFE_INTEGER, expiresAt: Number.MAX_SAFE_INTEGER, source: "test" };
      },
    });
    const provider = { ...createProvider(), revalidatesInBackground: true, getCachedQuery: () => query } as unknown as DataProvider;
    const coordinator = new MarketDataCoordinator(provider);
    const request = { instrument: { symbol: "AVGO", exchange: "NASDAQ" } };

    const shown = await coordinator.loadOptions(request);
    expect(shown.data?.asOf).toBe(stale.asOf);
    expect(shown.staleAt).toBe(2);
    const valued = coordinator.loadOptions(request, { current: true });
    for (let tick = 0; tick < 50 && fetches === 0; tick += 1) await Promise.resolve();
    release();
    const current = await valued;
    expect(current.data?.asOf).toBe(fresh.asOf);
    expect(current.staleAt).toBe(Number.MAX_SAFE_INTEGER);
    // One read: the valued load joined the refresh the shown one started.
    expect(fetches).toBe(1);
    coordinator.destroy();
  });

  it("force refreshes an options chain for periodic Greeks and IV updates", async () => {
    let optionsCalls = 0;
    const modes: Array<string | undefined> = [];
    const provider = createProvider({
      getOptionsChain: async (_symbol, _exchange, _expiration, context) => {
        optionsCalls += 1;
        modes.push(context?.cacheMode);
        return {
          underlyingSymbol: "AAPL",
          expirationDates: [1_800_000_000],
          calls: [],
          puts: [],
        };
      },
    });
    const coordinator = new MarketDataCoordinator(provider);
    const request = {
      instrument: { symbol: "AAPL", exchange: "NASDAQ" },
      expirationDate: 1_800_000_000,
    };

    await coordinator.loadOptions(request);
    await coordinator.loadOptions(request);
    await coordinator.loadOptions(request, { forceRefresh: true });

    expect(optionsCalls).toBe(2);
    // Without a handle on the provider's cache, a refresh must reach the source and a stale stored chain is refetched.
    expect(modes).toEqual(["current", "refresh"]);
  });

  it("a chain kept through a timeout, no connection, 429 or 5xx is a saved copy, as on every pane; a refusal is not", async () => {
    let failure: unknown = null;
    const provider = createProvider({
      getOptionsChain: async () => {
        if (failure) throw failure;
        return { underlyingSymbol: "SPY", expirationDates: [1_800_000_000], calls: [], puts: [] };
      },
    });
    const coordinator = new MarketDataCoordinator(provider);
    const request = { instrument: { symbol: "SPY", exchange: "NYSEARCA" }, expirationDate: 1_800_000_000 };
    const fetchedAt = (await coordinator.loadOptions(request)).fetchedAt;
    const savedAfter = async (error: unknown) => {
      failure = error;
      return savedCopyEntryAt(await coordinator.loadOptions(request, { forceRefresh: true }));
    };
    expect(fetchedAt).not.toBeNull();
    // A 503 that says "unavailable" is an outage, not an answer that there is nothing.
    for (const error of [new ApiRequestError("Too many requests", 429), new ApiRequestError("Service unavailable", 503),
      new ApiRequestError("Upstream timed out", 504), Object.assign(new Error("The operation timed out."), { name: "TimeoutError" })]) {
      expect(await savedAfter(error)).toBe(fetchedAt);
    }
    expect(await savedAfter(new ApiRequestError("Real-time options need Gloom Pro", 403))).toBeNull();
    coordinator.destroy();
  });

  it("uses cached chart data while a wider range request is loading", async () => {
    const oneYearHistory = [
      { date: new Date("2024-01-01"), close: 100 },
      { date: new Date("2024-01-02"), close: 101 },
    ];
    const fiveYearHistory = [
      { date: new Date("2020-01-01"), close: 80 },
      ...oneYearHistory,
    ];
    let requestedFiveYear = false;
    let resolveFiveYear: (history: PricePoint[] | PromiseLike<PricePoint[]>) => void = (_history) => {
      throw new Error("expected pending 5Y request");
    };
    const provider = createProvider({
      getPriceHistory: async (_symbol, _exchange, range) => {
        if (range === "5Y") {
          return new Promise<PricePoint[]>((resolve) => {
            requestedFiveYear = true;
            resolveFiveYear = resolve;
          });
        }
        return oneYearHistory;
      },
    });
    const coordinator = new MarketDataCoordinator(provider);
    const instrument = { symbol: "AAPL", exchange: "NASDAQ" };

    await coordinator.loadChart({
      instrument,
      bufferRange: "1Y",
      granularity: "range",
    });
    const pending = coordinator.loadChart({
      instrument,
      bufferRange: "5Y",
      granularity: "range",
    });

    const loadingEntry = coordinator.getChartEntry({
      instrument,
      bufferRange: "5Y",
      granularity: "range",
    });
    expect(loadingEntry.phase).toBe("refreshing");
    expect(loadingEntry.data?.map((point) => point.close)).toEqual([100, 101]);

    expect(requestedFiveYear).toBe(true);
    resolveFiveYear(fiveYearHistory);
    const readyEntry = await pending;
    expect(readyEntry.phase).toBe("ready");
    expect(readyEntry.data?.map((point) => point.close)).toEqual([80, 100, 101]);
  });

  it("uses cached manual-resolution data while a wider resolution range is loading", async () => {
    const oneYearHistory = [
      { date: new Date("2024-01-01"), close: 100 },
      { date: new Date("2024-01-02"), close: 101 },
    ];
    const fiveYearHistory = [
      { date: new Date("2020-01-01"), close: 80 },
      ...oneYearHistory,
    ];
    let requestedFiveYear = false;
    let resolveFiveYear: (history: PricePoint[] | PromiseLike<PricePoint[]>) => void = (_history) => {
      throw new Error("expected pending 5Y request");
    };
    const provider = createProvider({
      getPriceHistoryForResolution: async (_symbol, _exchange, range) => {
        if (range === "5Y") {
          return new Promise<PricePoint[]>((resolve) => {
            requestedFiveYear = true;
            resolveFiveYear = resolve;
          });
        }
        return oneYearHistory;
      },
    });
    const coordinator = new MarketDataCoordinator(provider);
    const instrument = { symbol: "AAPL", exchange: "NASDAQ" };

    await coordinator.loadChart({
      instrument,
      bufferRange: "1Y",
      granularity: "resolution",
      resolution: "1d",
    });
    const pending = coordinator.loadChart({
      instrument,
      bufferRange: "5Y",
      granularity: "resolution",
      resolution: "1d",
    });

    const loadingEntry = coordinator.getChartEntry({
      instrument,
      bufferRange: "5Y",
      granularity: "resolution",
      resolution: "1d",
    });
    expect(loadingEntry.phase).toBe("refreshing");
    expect(loadingEntry.data?.map((point) => point.close)).toEqual([100, 101]);

    expect(requestedFiveYear).toBe(true);
    resolveFiveYear(fiveYearHistory);
    const readyEntry = await pending;
    expect(readyEntry.phase).toBe("ready");
    expect(readyEntry.data?.map((point) => point.close)).toEqual([80, 100, 101]);
  });

  it("normalizes descending chart history before storing it", async () => {
    const provider = createProvider({
      getPriceHistory: async () => [
        { date: new Date("2024-01-03"), close: 103 },
        { date: new Date("2024-01-01"), close: 101 },
        { date: new Date("2024-01-02"), close: 102 },
      ],
    });
    const coordinator = new MarketDataCoordinator(provider);
    const request = {
      instrument: { symbol: "AAPL", exchange: "NASDAQ" },
      bufferRange: "1Y" as const,
      granularity: "range" as const,
    };

    const entry = await coordinator.loadChart(request);

    expect(entry.data?.map((point) => point.close)).toEqual([101, 102, 103]);
  });

  it("updates the quote store from streaming events", () => {
    let streamed: ((target: QuoteSubscriptionTarget, quote: Quote) => void) | null = null;
    const provider = createProvider({
      subscribeQuotes: (_targets, onQuote) => {
        streamed = onQuote as typeof streamed;
        return () => {};
      },
    });
    const coordinator = new MarketDataCoordinator(provider, { frames: streamFrames });
    const instrument = { symbol: "MSFT", exchange: "NASDAQ" };

    coordinator.subscribeQuotes([{ instrument }]);
    const onStreamed = streamed as ((target: QuoteSubscriptionTarget, quote: Quote) => void) | null;
    if (!onStreamed) throw new Error("expected streaming callback");
    onStreamed(
      { symbol: "MSFT", exchange: "NASDAQ" },
      {
        symbol: "MSFT",
        providerId: "gloomberb-cloud",
        price: 412.5,
        currency: "USD",
        change: 3.2,
        changePercent: 0.8,
        lastUpdated: Date.now(),
      },
    );

    streamClock.advance(0);
    expect(coordinator.getQuoteEntry(instrument).data?.price).toBe(412.5);
  });

  it("lets a perpetual's streamed reading replace a stale fetched one, its market row with it", async () => {
    // As Gloom Cloud quotes BTC on Hyperliquid: a fetched read the venue had stopped answering, then the venue's socket.
    const listing = perpetualListing("BTC:HYPERLIQUID", "HYPERLIQUID")!;
    const row = (markPrice: number, fundingRate8h: number, observedAt: string, stale = false) => perpRow({
      marketId: "hyperliquid:default:BTC", venue: "hyperliquid", dex: "default", symbol: "BTC", baseAsset: "BTC", quoteCurrency: "USDC",
      markPrice, fundingRate8h, observedAt, stale,
    });
    const fetched = perpetualQuote(row(81_595, 0.0001, new Date(Date.now() - 7 * 60_000).toISOString(), true), listing)!;
    let streamed: ((target: QuoteSubscriptionTarget, quote: Quote) => void) | null = null;
    const provider = createProvider({
      getTickerFinancials: async () => createTestFinancials({ quote: fetched }),
      subscribeQuotes: (_targets, onQuote) => {
        streamed = onQuote as typeof streamed;
        return () => {};
      },
    });
    const coordinator = new MarketDataCoordinator(provider, { frames: streamFrames });
    const instrument = { symbol: "BTC:HYPERLIQUID", exchange: "HYPERLIQUID" };
    coordinator.subscribeQuotes([{ instrument }]);
    await coordinator.loadSnapshot(instrument);
    const onStreamed = streamed as ((target: QuoteSubscriptionTarget, quote: Quote) => void) | null;
    if (!onStreamed) throw new Error("expected streaming callback");
    // The socket says nothing of staleness for a fresh row; merged over the stale read it must not inherit it.
    const tick = streamedPerpetualQuote({ perpetual: row(81_710, 0.0002, new Date(Date.now()).toISOString()), dataSource: "live", delivery: "stream" }, listing)!;
    onStreamed({ symbol: "BTC:HYPERLIQUID", exchange: "HYPERLIQUID" }, tick);
    streamClock.advance(10_000);
    const quote = coordinator.getQuoteEntry(instrument).data;
    expect(quote).toMatchObject({ price: 81_710, stale: false, dataSource: "live" });
    expect(quote?.perpetual).toMatchObject({ markPrice: 81_710, fundingRate8h: 0.0002 });
  });

  it("reconciles stream quotes with cached provider day references before a snapshot loads", () => {
    let streamed: ((target: QuoteSubscriptionTarget, quote: Quote) => void) | null = null;
    const provider = createProvider({
      getCachedFinancialsForTargets: () => new Map([[
        "VICR",
        createTestFinancials({
          quote: {
            symbol: "VICR",
            providerId: "gloomberb-cloud",
            price: 292.83,
            currency: "USD",
            previousClose: 282.95,
            change: 9.88,
            changePercent: 3.49,
            lastUpdated: Date.parse("2026-07-06T16:54:30Z"),
            marketState: "REGULAR",
            dataSource: "live",
          },
          quoteContributions: {
            "gloomberb-cloud": {
              symbol: "VICR",
              providerId: "gloomberb-cloud",
              price: 292.83,
              currency: "USD",
              previousClose: 380.07,
              change: -87.24,
              changePercent: -22.95,
              lastUpdated: Date.parse("2026-07-06T16:54:30Z"),
              marketState: "REGULAR",
              dataSource: "live",
            },
            gloom: {
              symbol: "VICR",
              providerId: "gloom",
              price: 294.39,
              currency: "USD",
              previousClose: 282.95,
              change: 11.44,
              changePercent: 4.04,
              lastUpdated: Date.parse("2026-07-06T16:45:37Z"),
              marketState: "REGULAR",
              dataSource: "delayed",
            },
          },
        }),
      ]]),
      subscribeQuotes: (_targets, onQuote) => {
        streamed = onQuote as typeof streamed;
        return () => {};
      },
    });
    const coordinator = new MarketDataCoordinator(provider, { frames: streamFrames });
    const instrument = {
      symbol: "VICR",
      exchange: "NASDAQ",
      brokerId: "ibkr",
      brokerInstanceId: "ibkr-work",
      instrument: {
        brokerId: "ibkr",
        brokerInstanceId: "ibkr-work",
        conId: 275759,
        symbol: "VICR",
      },
    };

    coordinator.subscribeQuotes([{ instrument }]);
    const onStreamed = streamed as ((target: QuoteSubscriptionTarget, quote: Quote) => void) | null;
    if (!onStreamed) throw new Error("expected streaming callback");
    onStreamed(
      {
        symbol: "VICR",
        exchange: "NASDAQ",
        context: {
          brokerId: "ibkr",
          brokerInstanceId: "ibkr-work",
          instrument: instrument.instrument,
        },
      },
      {
        symbol: "VICR",
        providerId: "gloomberb-cloud",
        price: 293.07,
        currency: "USD",
        previousClose: 380.07,
        change: -87,
        changePercent: -22.89,
        lastUpdated: Date.parse("2026-07-06T17:17:00Z"),
        marketState: "REGULAR",
        dataSource: "live",
      },
    );

    streamClock.advance(0);
    const quote = coordinator.getQuoteEntry(instrument).data;
    expect(quote?.price).toBe(293.07);
    expect(quote?.previousClose).toBe(282.95);
    expect(quote?.changePercent).toBeCloseTo(((293.07 - 282.95) / 282.95) * 100, 10);
    expect(quote?.provenance?.fields?.previousClose?.providerId).toBe("gloom");
  });

  // Reading the cache costs a query, a parse and a sanitize of the whole
  // financial record. Paying that per tick, for every symbol in a batch, is
  // what made a burst of quotes hold the main thread for seconds.
  it("reads the cached day reference once for a burst of stream quotes", async () => {
    let streamed: ((target: QuoteSubscriptionTarget, quote: Quote) => void) | null = null;
    let cacheReads = 0;
    const provider = createProvider({
      getCachedFinancialsForTargets: () => {
        cacheReads += 1;
        return new Map([[
          "VICR",
          createTestFinancials({
            quote: {
              symbol: "VICR",
              providerId: "gloomberb-cloud",
              price: 292.83,
              currency: "USD",
              previousClose: 282.95,
              change: 9.88,
              changePercent: 3.49,
              lastUpdated: Date.parse("2026-07-06T16:54:30Z"),
              marketState: "REGULAR",
              dataSource: "live",
            },
          }),
        ]]);
      },
      subscribeQuotes: (_targets, onQuote) => {
        streamed = onQuote as typeof streamed;
        return () => {};
      },
    });
    const coordinator = new MarketDataCoordinator(provider);
    const instrument = { symbol: "VICR", exchange: "NASDAQ" };

    coordinator.subscribeQuotes([{ instrument }]);
    const onStreamed = streamed as ((target: QuoteSubscriptionTarget, quote: Quote) => void) | null;
    if (!onStreamed) throw new Error("expected streaming callback");
    // Separate flushes: batching already collapses ticks that arrive together,
    // so the reads under test are the ones a stream produces over time.
    for (let tick = 0; tick < 3; tick += 1) {
      onStreamed({ symbol: "VICR", exchange: "NASDAQ" }, {
        symbol: "VICR",
        providerId: "gloomberb-cloud",
        price: 293 + tick / 100,
        currency: "USD",
        lastUpdated: Date.parse("2026-07-06T17:17:00Z") + tick * 1000,
        marketState: "REGULAR",
        dataSource: "live",
      });
      await Bun.sleep(20);
    }

    expect(cacheReads).toBe(1);
    // The day reference the cache supplied still reaches the resolved quote.
    expect(coordinator.getQuoteEntry(instrument).data?.previousClose).toBe(282.95);
    // On the app's own frame clock, a tick held for its interval would stay queued into the next test.
    coordinator.destroy();
  });

  it("reconciles batch quote loads with cached provider day references before a snapshot loads", async () => {
    const provider = createProvider({
      getCachedFinancialsForTargets: () => new Map([[
        "VICR",
        createTestFinancials({
          quote: {
            symbol: "VICR",
            providerId: "gloomberb-cloud",
            price: 292.83,
            currency: "USD",
            previousClose: 282.95,
            change: 9.88,
            changePercent: 3.49,
            lastUpdated: Date.parse("2026-07-06T16:54:30Z"),
            marketState: "REGULAR",
            dataSource: "live",
          },
          quoteContributions: {
            "gloomberb-cloud": {
              symbol: "VICR",
              providerId: "gloomberb-cloud",
              price: 292.83,
              currency: "USD",
              previousClose: 380.07,
              change: -87.24,
              changePercent: -22.95,
              lastUpdated: Date.parse("2026-07-06T16:54:30Z"),
              marketState: "REGULAR",
              dataSource: "live",
            },
            gloom: {
              symbol: "VICR",
              providerId: "gloom",
              price: 294.39,
              currency: "USD",
              previousClose: 282.95,
              change: 11.44,
              changePercent: 4.04,
              lastUpdated: Date.parse("2026-07-06T16:45:37Z"),
              marketState: "REGULAR",
              dataSource: "delayed",
            },
          },
        }),
      ]]),
      getQuotesBatch: async (targets) => targets.map((target) => ({
        target,
        quote: {
          symbol: target.symbol,
          providerId: "gloomberb-cloud",
          price: 293.07,
          currency: "USD",
          previousClose: 380.07,
          change: -87,
          changePercent: -22.89,
          lastUpdated: Date.parse("2026-07-06T17:17:00Z"),
          marketState: "REGULAR",
          dataSource: "live",
        },
      })),
    });
    const coordinator = new MarketDataCoordinator(provider);
    const instrument = {
      symbol: "VICR",
      exchange: "NASDAQ",
      brokerId: "ibkr",
      brokerInstanceId: "ibkr-work",
      instrument: {
        brokerId: "ibkr",
        brokerInstanceId: "ibkr-work",
        conId: 275759,
        symbol: "VICR",
      },
    };

    await coordinator.loadQuotesBatch([instrument], { forceRefresh: true });

    const quote = coordinator.getQuoteEntry(instrument).data;
    expect(quote?.price).toBe(293.07);
    expect(quote?.previousClose).toBe(282.95);
    expect(quote?.changePercent).toBeCloseTo(((293.07 - 282.95) / 282.95) * 100, 10);
    expect(quote?.provenance?.fields?.previousClose?.providerId).toBe("gloom");
  });

  it("preserves requested quote stream routes", () => {
    let subscribedTargets: QuoteSubscriptionTarget[] = [];
    const provider = createProvider({
      subscribeQuotes: (targets) => {
        subscribedTargets = targets;
        return () => {};
      },
    });
    const coordinator = new MarketDataCoordinator(provider);

    coordinator.subscribeQuotes([{
      instrument: {
        symbol: "AAPL",
        exchange: "NASDAQ",
        brokerId: "ibkr",
        brokerInstanceId: "ibkr-work",
      },
      priority: { route: "provider", surface: "portfolio", visible: true },
    }]);

    expect(subscribedTargets).toEqual([{
      symbol: "AAPL",
      exchange: "NASDAQ",
      route: "provider",
      context: {
        brokerId: "ibkr",
        brokerInstanceId: "ibkr-work",
        instrument: null,
      },
      surface: "portfolio",
      visible: true,
    }]);
  });

  it("routes manual-resolution chart requests through the resolution-aware provider path", async () => {
    let requested: { range: string; resolution: string } | null = null;
    const provider = createProvider({
      getPriceHistoryForResolution: async (_symbol, _exchange, range, resolution) => {
        requested = { range, resolution };
        return [
          { date: new Date("2024-01-01"), close: 100 },
          { date: new Date("2024-01-02"), close: 101 },
        ];
      },
    });
    const coordinator = new MarketDataCoordinator(provider);

    const entry = await coordinator.loadChart({
      instrument: { symbol: "AAPL", exchange: "NASDAQ" },
      bufferRange: "1Y",
      granularity: "resolution",
      resolution: "1d",
    });

    expect(requested as { range: string; resolution: string } | null).toEqual({ range: "1Y", resolution: "1d" });
    expect(entry.data?.length).toBe(2);
  });

  it("reuses a fresh whole-history chart entry for newestBars requests without calling the provider", async () => {
    let calls = 0;
    const provider = createProvider({
      getPriceHistoryForResolution: async () => {
        calls += 1;
        return [
          { date: new Date("2000-01-03T00:00:00Z"), close: 10 },
          { date: new Date("2026-01-03T00:00:00Z"), close: 200 },
        ];
      },
    });
    const coordinator = new MarketDataCoordinator(provider);
    const instrument = { symbol: "AAPL", exchange: "NASDAQ" };

    const whole = await coordinator.loadChart({ instrument, bufferRange: "ALL", granularity: "resolution", resolution: "1d" });
    expect(calls).toBe(1);
    expect(whole.data?.length).toBe(2);

    const newest = await coordinator.loadChart({ instrument, bufferRange: "ALL", granularity: "resolution", resolution: "1d", newestBars: true });
    expect(calls).toBe(1);
    expect(newest.data).toBe(whole.data);
  });

  it("projects live quote updates into premarket display fields when the stream lacks explicit ext-hours fields", async () => {
    let streamed: ((target: QuoteSubscriptionTarget, quote: Quote) => void) | null = null;
    const provider = createProvider({
      getTickerFinancials: async () => createTestFinancials({
        quote: {
          symbol: "AAPL",
          price: 100,
          currency: "USD",
          change: -1,
          changePercent: -1,
          lastUpdated: 1_700_000_000_000,
          marketState: "PRE",
          preMarketPrice: 101,
          preMarketChange: 0,
          preMarketChangePercent: 0,
        },
      }),
      subscribeQuotes: (_targets, onQuote) => {
        streamed = onQuote as typeof streamed;
        return () => {};
      },
    });
    const coordinator = new MarketDataCoordinator(provider, { frames: streamFrames });
    const instrument = { symbol: "AAPL", exchange: "NASDAQ", brokerId: "ibkr", brokerInstanceId: "ibkr-live" };

    await coordinator.loadSnapshot(instrument);
    coordinator.subscribeQuotes([{ instrument }]);
    const onStreamed = streamed as ((target: QuoteSubscriptionTarget, quote: Quote) => void) | null;
    if (!onStreamed) throw new Error("expected streaming callback");
    onStreamed(
      {
        symbol: "AAPL",
        exchange: "NASDAQ",
        context: {
          brokerId: "ibkr",
          brokerInstanceId: "ibkr-live",
          instrument: null,
        },
      },
      {
        symbol: "AAPL",
        providerId: "gloomberb-cloud",
        price: 103.5,
        currency: "USD",
        change: 2.5,
        changePercent: 2.48,
        lastUpdated: Date.now(),
        dataSource: "live",
      },
    );

    streamClock.advance(0);
    const quote = coordinator.getTickerFinancialsSync(instrument)?.quote;
    expect(quote?.marketState).toBe("PRE");
    expect(quote?.preMarketPrice).toBe(103.5);
    expect(quote?.preMarketChange).toBe(2.5);
    expect(quote?.preMarketChangePercent).toBe(2.48);
  });

  it("keeps the snapshot quote when a quote-only refresh is off by a likely 100x unit mismatch", async () => {
    const provider = createProvider({
      getTickerFinancials: async () => createTestFinancials({
        quote: {
          symbol: "IQE.L",
          price: 0.245,
          currency: "GBP",
          change: -0.021,
          changePercent: -7.89,
          lastUpdated: Date.now() - 1000,
          dataSource: "delayed",
        },
      }),
      getQuote: async () => ({
        symbol: "IQE",
        providerId: "gloomberb-cloud",
        price: 24.5,
        currency: "GBP",
        change: -2.1,
        changePercent: -7.89,
        lastUpdated: Date.now(),
        dataSource: "live",
      }),
    });
    const coordinator = new MarketDataCoordinator(provider);
    const instrument = { symbol: "IQE", exchange: "LSE" };

    await coordinator.loadSnapshot(instrument);
    await coordinator.loadQuote(instrument, { forceRefresh: true });

    expect(coordinator.getQuoteEntry(instrument).data?.price).toBe(24.5);
    expect(coordinator.getTickerFinancialsSync(instrument)?.quote?.price).toBe(0.245);
    expect(coordinator.getTickerFinancialsSync(instrument)?.quote?.symbol).toBe("IQE.L");
  });

  it("keeps the snapshot quote when a streaming update is off by a likely 100x unit mismatch", async () => {
    let streamed: ((target: QuoteSubscriptionTarget, quote: Quote) => void) | null = null;
    const provider = createProvider({
      getTickerFinancials: async () => createTestFinancials({
        quote: {
          symbol: "IQE.L",
          price: 0.245,
          currency: "GBP",
          change: -0.021,
          changePercent: -7.89,
          lastUpdated: Date.now() - 1000,
          dataSource: "delayed",
        },
      }),
      subscribeQuotes: (_targets, onQuote) => {
        streamed = onQuote as typeof streamed;
        return () => {};
      },
    });
    const coordinator = new MarketDataCoordinator(provider, { frames: streamFrames });
    const instrument = { symbol: "IQE", exchange: "LSE" };

    await coordinator.loadSnapshot(instrument);
    coordinator.subscribeQuotes([{ instrument }]);
    const onStreamed = streamed as ((target: QuoteSubscriptionTarget, quote: Quote) => void) | null;
    if (!onStreamed) throw new Error("expected streaming callback");
    onStreamed(
      { symbol: "IQE", exchange: "LSE" },
      {
        symbol: "IQE",
        providerId: "gloomberb-cloud",
        price: 24.5,
        currency: "GBP",
        change: -2.1,
        changePercent: -7.89,
        lastUpdated: Date.now(),
        dataSource: "live",
      },
    );

    streamClock.advance(0);
    expect(coordinator.getQuoteEntry(instrument).data?.price).toBe(24.5);
    expect(coordinator.getTickerFinancialsSync(instrument)?.quote?.price).toBe(0.245);
  });

  it("keeps the fresh snapshot quote when a stale cloud stream update arrives later", async () => {
    const fixedNow = Date.parse("2026-04-08T10:30:00Z");
    const realDateNow = Date.now;
    Date.now = () => fixedNow;
    try {
      let streamed: ((target: QuoteSubscriptionTarget, quote: Quote) => void) | null = null;
      const provider = createProvider({
        getTickerFinancials: async () => createTestFinancials({
          quote: {
            symbol: "HY9H",
            providerId: "gloom",
            dataSource: "delayed",
            price: 598,
            currency: "EUR",
            change: 6,
            changePercent: 1.01,
            lastUpdated: Date.parse("2026-04-08T10:25:00Z"),
            listingExchangeName: "FWB2",
            marketState: "REGULAR",
            sessionConfidence: "derived",
          },
        }),
        subscribeQuotes: (_targets, onQuote) => {
          streamed = onQuote as typeof streamed;
          return () => {};
        },
      });
      const coordinator = new MarketDataCoordinator(provider);
      const instrument = { symbol: "HY9H", exchange: "FWB2" };

      await coordinator.loadSnapshot(instrument);
      coordinator.subscribeQuotes([{ instrument }]);
      const onStreamed = streamed as ((target: QuoteSubscriptionTarget, quote: Quote) => void) | null;
      if (!onStreamed) throw new Error("expected streaming callback");
      onStreamed(
        { symbol: "HY9H", exchange: "FWB2" },
        {
          symbol: "HY9H",
          providerId: "gloomberb-cloud",
          dataSource: "delayed",
          price: 528,
          currency: "EUR",
          change: 4,
          changePercent: 0.76,
          lastUpdated: Date.parse("2026-04-07T17:55:00Z"),
          listingExchangeName: "FWB2",
          marketState: "REGULAR",
          sessionConfidence: "explicit",
        },
      );

      expect(coordinator.getQuoteEntry(instrument).data?.price).toBe(598);
      expect(coordinator.getQuoteEntry(instrument).data?.providerId).toBe("gloom");
      expect(coordinator.getTickerFinancialsSync(instrument)?.quote?.price).toBe(598);
      expect(coordinator.getTickerFinancialsSync(instrument)?.quote?.providerId).toBe("gloom");
    } finally {
      Date.now = realDateNow;
    }
  });

  it("drops a stale stream quote when there is no fresh quote to preserve", () => {
    const fixedNow = Date.parse("2026-05-13T21:00:00Z");
    const realDateNow = Date.now;
    Date.now = () => fixedNow;
    try {
      let streamed: ((target: QuoteSubscriptionTarget, quote: Quote) => void) | null = null;
      const provider = createProvider({
        subscribeQuotes: (_targets, onQuote) => {
          streamed = onQuote as typeof streamed;
          return () => {};
        },
      });
      const coordinator = new MarketDataCoordinator(provider);
      const instrument = { symbol: "2337", exchange: "TWSE" };

      coordinator.subscribeQuotes([{ instrument }]);
      const onStreamed = streamed as ((target: QuoteSubscriptionTarget, quote: Quote) => void) | null;
      if (!onStreamed) throw new Error("expected streaming callback");
      onStreamed(
        { symbol: "2337", exchange: "TWSE" },
        {
          symbol: "2337",
          providerId: "gloomberb-cloud",
          dataSource: "delayed",
          price: 150,
          currency: "TWD",
          change: 0,
          changePercent: 0,
          lastUpdated: Date.parse("2026-05-08T06:00:00Z"),
          listingExchangeName: "TWSE",
          marketState: "CLOSED",
          sessionConfidence: "explicit",
        },
      );

      const entry = coordinator.getQuoteEntry(instrument);
      expect(entry.data).toBeNull();
      expect(entry.lastGoodData).toBeNull();
      expect(coordinator.getTickerFinancialsSync(instrument)?.quote).toBeUndefined();
    } finally {
      Date.now = realDateNow;
    }
  });

  it("keeps the header benchmark and its stale marker across stream frames until a current price arrives", async () => {
    Date.now = () => Date.parse("2026-12-27T12:00Z");
    const target = resolveHeaderMarket({ benchmark: "sp500" }, null);
    const instrument = { symbol: target.symbol, exchange: target.exchange };
    const stale: Quote = {
      symbol: instrument.symbol, instrumentType: "INDEX", marketState: "CLOSED", listingExchangeName: "SNP",
      price: 6000, currency: "USD", change: 5, changePercent: 0.08, stale: true, lastUpdated: Date.parse("2026-12-24T21:00Z"),
    };
    let send!: (target: QuoteSubscriptionTarget, quote: Quote) => void;
    const provider = createProvider({
      getQuote: async () => stale,
      subscribeQuotes: (_targets, onQuote) => { send = onQuote; return () => {}; },
    });
    const coordinator = new MarketDataCoordinator(provider, { frames: streamFrames });
    const stop = coordinator.subscribeQuotes([{ instrument, priority: { visible: true, surface: "monitor", weight: 20 } }]);
    const fallback = { ...coordinator.getQuoteEntry(target.fallback!), phase: "ready" as const,
      data: { ...stale, symbol: "SPY", instrumentType: "ETF", price: 600, stale: false } };
    const primary = coordinator.getQuoteEntry(instrument);
    // A retry still follows the benchmark and shows the available listing until the benchmark answers.
    expect(resolveHeaderQuote(target, { ...primary, phase: "error" }, fallback)).toMatchObject({ quoteLabel: "SPY", fallingBack: true });
    expect(resolveHeaderQuote(target, { ...primary, phase: "loading" }, fallback)).toMatchObject({
      quoteLabel: "SPY", quote: { price: 600 }, fallingBack: false, followedQuote: null,
    });
    const header = () => resolveHeaderQuote(target, coordinator.getQuoteEntry(instrument), fallback);
    await coordinator.loadQuote(instrument);
    send(instrument, { ...stale, price: 5999 });
    streamClock.advance(250);
    expect(header()).toMatchObject({ quoteLabel: "S&P 500", fallingBack: false, quote: { price: 6000, stale: true } });
    expect(coordinator.getQuoteEntry(instrument).data).toMatchObject({ price: 6000, stale: true });
    const close = { ...stale, price: 6001, stale: false, lastUpdated: Date.parse("2026-12-24T18:41:06Z") };
    send(instrument, close);
    streamClock.advance(250);
    expect(header().quote).toMatchObject({ price: 6001, stale: false });
    await coordinator.loadQuote(instrument, { forceRefresh: true });
    expect(coordinator.getQuoteEntry(instrument).data).toMatchObject({ price: 6001, stale: false });
    expect(coordinator.getTickerFinancialsSync(instrument)?.quote?.price).toBe(6001);
    stop();
  });

  it("shows the last known price, flagged stale, when no source has a current quote", async () => {
    const fixedNow = Date.parse("2026-10-12T14:00:00Z");
    const realDateNow = Date.now;
    Date.now = () => fixedNow;
    try {
      // The service flags Thursday's close stale (a venue it still reads as trading).
      const thursday: Quote = {
        symbol: "2222", providerId: "gloomberb-cloud", dataSource: "delayed", price: 25.74, currency: "SAR",
        change: -0.1, changePercent: -0.39, lastUpdated: Date.parse("2026-10-08T12:19:54Z"),
        listingExchangeName: "TADAWUL", marketState: "CLOSED", sessionConfidence: "explicit", stale: true,
      };
      let answer: Quote = thursday;
      const provider = createTestDataProvider({ id: "gloomberb-cloud", getQuote: async () => answer });
      const coordinator = new MarketDataCoordinator(new AssetDataRouter(provider, []));
      const instrument = { symbol: "2222", exchange: "TADAWUL" };

      const loaded = await coordinator.loadQuote(instrument);
      expect(loaded.error).toBeNull();
      expect(loaded.data).toMatchObject({ price: 25.74, lastUpdated: thursday.lastUpdated, stale: true });
      const [batched] = await coordinator.loadQuotesBatch([instrument], { forceRefresh: true });
      expect(batched?.data).toMatchObject({ price: 25.74, stale: true });

      // A current quote takes over.
      answer = { ...thursday, price: 26.1, lastUpdated: fixedNow - 60_000, marketState: "REGULAR", stale: false };
      const current = await coordinator.loadQuote(instrument, { forceRefresh: true });
      expect(current.data).toMatchObject({ price: 26.1, stale: false });
    } finally {
      Date.now = realDateNow;
    }
  });

  it("hydrates ticker financials synchronously from primed cached data", () => {
    const coordinator = new MarketDataCoordinator(createProvider());
    const instrument = { symbol: "AAPL", exchange: "NASDAQ" };

    coordinator.primeCachedFinancials([{
      instrument,
      financials: createTestFinancials({
        quote: {
          symbol: "AAPL",
          price: 246.63,
          currency: "USD",
          change: -2.17,
          changePercent: -0.87,
          marketCap: 3_640_775_908_600,
          lastUpdated: 1_700_000_000_000,
        },
        fundamentals: {
          trailingPE: 31.4,
          forwardPE: 27.8,
        },
        profile: {
          sector: "Technology",
        },
        priceHistory: [{ date: new Date("2026-03-28T00:00:00Z"), close: 248.8 }],
      }),
    }]);

    const financials = coordinator.getTickerFinancialsSync(instrument);
    expect(financials?.quote?.marketCap).toBe(3_640_775_908_600);
    expect(financials?.fundamentals?.trailingPE).toBe(31.4);
    expect(financials?.priceHistory[0]?.close).toBe(248.8);
  });

  it("merges live quote data with primed cached financials during resume", async () => {
    const provider = createProvider({
      getQuote: async () => ({
        symbol: "AAPL",
        price: 246.63,
        currency: "USD",
        change: -2.17,
        changePercent: -0.87,
        lastUpdated: 1_700_000_001_000,
      }),
    });
    const coordinator = new MarketDataCoordinator(provider);
    const instrument = { symbol: "AAPL", exchange: "NASDAQ" };

    coordinator.primeCachedFinancials([{
      instrument,
      financials: createTestFinancials({
        quote: {
          symbol: "AAPL",
          price: 248.8,
          currency: "USD",
          change: 0,
          changePercent: 0,
          marketCap: 3_640_775_908_600,
          lastUpdated: 1_700_000_000_000,
        },
        fundamentals: {
          trailingPE: 31.4,
        },
        profile: {
          sector: "Technology",
        },
      }),
    }]);
    await coordinator.loadQuote(instrument);

    const financials = coordinator.getTickerFinancialsSync(instrument);
    expect(financials?.quote?.price).toBe(246.63);
    expect(financials?.quote?.marketCap).toBe(3_640_775_908_600);
    expect(financials?.fundamentals?.trailingPE).toBe(31.4);
  });

  it("batch loads only missing quotes when fresh quote data is already stored", async () => {
    const batchTargets: QuoteSubscriptionTarget[][] = [];
    const provider = createProvider({
      getQuote: async () => ({
        symbol: "AAPL",
        price: 100,
        currency: "USD",
        change: 0,
        changePercent: 0,
        lastUpdated: Date.now(),
      }),
      getQuotesBatch: async (targets) => {
        batchTargets.push(targets);
        return targets.map((target) => ({
          target,
          quote: {
            symbol: target.symbol,
            price: target.symbol === "MSFT" ? 200 : 300,
            currency: "USD",
            change: 0,
            changePercent: 0,
            lastUpdated: Date.now(),
          },
        }));
      },
    });
    const coordinator = new MarketDataCoordinator(provider);
    const aapl = { symbol: "AAPL", exchange: "NASDAQ" };
    const msft = { symbol: "MSFT", exchange: "NASDAQ" };

    await coordinator.loadQuote(aapl);
    await coordinator.loadQuotesBatch([aapl, msft]);

    expect(batchTargets).toHaveLength(1);
    expect(batchTargets[0]?.map((target) => target.symbol)).toEqual(["MSFT"]);
    expect(coordinator.getQuoteEntry(aapl).data?.price).toBe(100);
    expect(coordinator.getQuoteEntry(msft).data?.price).toBe(200);
  });

  it("refreshes primed quote cache when the quote is stale for the current session", async () => {
    const fixedNow = Date.parse("2026-05-13T21:00:00Z");
    const realDateNow = Date.now;
    Date.now = () => fixedNow;
    try {
      const batchTargets: QuoteSubscriptionTarget[][] = [];
      const provider = createProvider({
        getQuotesBatch: async (targets) => {
          batchTargets.push(targets);
          return targets.map((target) => ({
            target,
            quote: {
              symbol: target.symbol,
              price: 6970,
              currency: "JPY",
              change: 370,
              changePercent: 5.61,
              lastUpdated: Date.parse("2026-05-13T06:24:00Z"),
              marketState: "CLOSED",
              listingExchangeName: "JPX",
              providerId: "gloom",
            },
          }));
        },
      });
      const coordinator = new MarketDataCoordinator(provider);
      const instrument = { symbol: "6324.T", exchange: "JPX" };

      coordinator.primeCachedFinancials([{
        instrument,
        financials: createTestFinancials({
          quote: {
            symbol: "6324.T",
            price: 6230,
            currency: "JPY",
            change: 520,
            changePercent: 9.11,
            lastUpdated: Date.parse("2026-05-08T06:24:00Z"),
            marketState: "CLOSED",
            listingExchangeName: "JPX",
            providerId: "gloomberb-cloud",
          },
        }),
      }]);

      await coordinator.loadQuotesBatch([instrument]);

      expect(batchTargets).toHaveLength(1);
      expect(batchTargets[0]?.map((target) => target.symbol)).toEqual(["6324.T"]);
      expect(coordinator.getQuoteEntry(instrument).data?.price).toBe(6970);
      expect(coordinator.getQuoteEntry(instrument).data?.changePercent).toBe(5.61);
    } finally {
      Date.now = realDateNow;
    }
  });

  it("batch loads snapshots through provider batch support", async () => {
    const batchSymbols: string[][] = [];
    const provider = createProvider({
      getTickerFinancialsBatch: async (targets) => {
        batchSymbols.push(targets.map((target) => target.symbol));
        return targets.map((target) => ({
          target,
          financials: createTestFinancials({
            quote: {
              symbol: target.symbol,
              price: target.symbol === "AAPL" ? 150 : 250,
              currency: "USD",
              change: 0,
              changePercent: 0,
              lastUpdated: 1_700_000_000_000,
            },
            fundamentals: { trailingPE: target.symbol === "AAPL" ? 20 : 30 },
          }),
        }));
      },
    });
    const coordinator = new MarketDataCoordinator(provider);

    await coordinator.loadSnapshotsBatch([
      { symbol: "AAPL", exchange: "NASDAQ" },
      { symbol: "MSFT", exchange: "NASDAQ" },
    ]);

    expect(batchSymbols).toEqual([["AAPL", "MSFT"]]);
    expect(coordinator.getTickerFinancialsSync({ symbol: "AAPL", exchange: "NASDAQ" })?.quote?.price).toBe(150);
    expect(coordinator.getTickerFinancialsSync({ symbol: "MSFT", exchange: "NASDAQ" })?.fundamentals?.trailingPE).toBe(30);
  });

  it("shows every batched price while the rows a batch left incomplete are still asked for alone", async () => {
    const price = (symbol: string, value: number) =>
      ({ symbol, price: value, currency: "USD", change: 0, changePercent: 0, lastUpdated: Date.now(), marketState: "REGULAR" as const, sessionConfidence: "explicit" as const });
    const financialsOf = (symbol: string, value: number) => createTestFinancials({ quote: price(symbol, value), fundamentals: { trailingPE: value } });
    type Listing = { symbol: string; exchange: string };
    const single = Promise.withResolvers<void>();
    const batched = (symbol: string) => ({ AAPL: 150, SPY: 600, GONE: 5 })[symbol]!;
    const provider = createProvider({
      getTickerFinancialsBatch: async (targets, options) => targets.map((target) => ({
        target,
        financials: financialsOf(target.symbol, batched(target.symbol)),
        ...(target.symbol !== "AAPL" && options?.deferFollowUps ? { followUp: "default" as const } : {}),
      })),
      getTickerFinancials: async (symbol) => {
        await single.promise;
        if (symbol === "GONE") throw new Error("unavailable");
        return financialsOf(symbol, 601);
      },
    });
    const coordinator = new MarketDataCoordinator(provider);
    const [aapl, spy, gone] = ["AAPL", "SPY", "GONE"].map((symbol) => ({ symbol, exchange: "NASDAQ" })) as [Listing, Listing, Listing];
    const loading = coordinator.loadSnapshotsBatch([aapl, spy, gone]);
    await Bun.sleep(0);
    expect([aapl, spy, gone].map((instrument) => coordinator.getQuoteEntry(instrument).data?.price)).toEqual([150, 600, 5]);

    single.resolve();
    const entries = await loading;
    // The row's own read completes it; one that brings nothing leaves what the batch held.
    expect(entries.map((entry) => entry.data?.fundamentals?.trailingPE)).toEqual([150, 601, 5]);
    expect(coordinator.getQuoteEntry(gone).data?.price).toBe(5);
  });

  it("does not repeat one by one a snapshot the provider batch reported failing", async () => {
    const batchSymbols: string[][] = [];
    let singleCalls = 0;
    const provider = createProvider({
      getTickerFinancials: async () => {
        singleCalls += 1;
        throw new Error("unexpected single request");
      },
      getTickerFinancialsBatch: async (targets) => {
        batchSymbols.push(targets.map((target) => target.symbol));
        return targets.map((target) => target.symbol === "VWCE.DE"
          ? { target, financials: createTestFinancials({ profile: { description: "All-world fund" } }) }
          : { target, financials: null, error: new Error(`Cloud financials are unavailable for ${target.symbol}`) });
      },
    });
    const coordinator = new MarketDataCoordinator(provider);
    const instruments = [{ symbol: "VWCE.DE", exchange: "XETRA" }, { symbol: "HYPE32196-USD", exchange: "CCC" }];

    const [fund, crypto] = await coordinator.loadSnapshotsBatch(instruments, { forceRefresh: true });
    await coordinator.loadSnapshotsBatch(instruments);

    expect(fund?.data?.profile?.description).toBe("All-world fund");
    expect(crypto?.phase).toBe("error");
    expect(singleCalls).toBe(0);
    expect(batchSymbols).toEqual([["VWCE.DE", "HYPE32196-USD"]]);
  });

  it("does not repeat one by one a quote the router's batch already tried one by one", async () => {
    let singleCalls = 0;
    // The batch source is down, so the router asks for each symbol on its own,
    // and each of those fails too.
    const provider = createTestDataProvider({
      id: "cloud",
      getQuote: async (symbol) => {
        singleCalls += 1;
        throw new Error(`Quote unavailable for ${symbol}`);
      },
      getQuotesBatch: async () => {
        throw new Error("Cloud is unreachable");
      },
    });
    const coordinator = new MarketDataCoordinator(new AssetDataRouter(provider, []));
    const instruments = Array.from({ length: 50 }, (_, index) => ({ symbol: `SYM${index}`, exchange: "NASDAQ" }));

    const entries = await coordinator.loadQuotesBatch(instruments, { forceRefresh: true });

    expect(singleCalls).toBe(50);
    expect(entries.every((entry) => entry?.phase === "error")).toBe(true);
  });

  it("still asks one by one for a quote the provider's batch left out without a reason", async () => {
    const singleSymbols: string[] = [];
    const provider = createProvider({
      getQuote: async (symbol) => {
        singleSymbols.push(symbol);
        return { symbol, price: 10, currency: "USD", change: 0, changePercent: 0, lastUpdated: Date.now() };
      },
      getQuotesBatch: async (targets) => targets.map((target) => ({ target, quote: null })),
    });
    const coordinator = new MarketDataCoordinator(provider);

    const [entry] = await coordinator.loadQuotesBatch([{ symbol: "MSFT", exchange: "NASDAQ" }]);

    expect(singleSymbols).toEqual(["MSFT"]);
    expect(entry?.data?.price).toBe(10);
  });
});
