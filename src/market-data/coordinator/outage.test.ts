import { afterEach, describe, expect, it, jest } from "bun:test";
import { useRegularMarketSession } from "../../test-support/market-session";
import { quoteServedFromSavedCopy, savedCopyAt } from "../../data/saved-copies";
import { createTestDataProvider, createTestFinancials } from "../../test-support/data-provider";
import { createManualFrameDriver, DataFrameScheduler } from "../frame-scheduler";
import { buildChartKey, buildQuoteKey, buildSnapshotKey } from "../selectors";
import { createBaselineChartRequest } from "./chart";
import { MarketDataCoordinator } from "./index";
import type { QuoteSubscriptionTarget } from "../../types/data-provider";
import type { Quote } from "../../types/financials";
import { snapshotFailureKind } from "./financials";
import { entryRateLimit } from "./entries";
import { quoteFailureKind } from "./quotes";
import { OperationTimeoutError } from "../../utils/async-deadline";
import {
  createProviderMiss,
  isNoDataAnswer,
  isNotFoundProviderMiss,
  noProviderError,
  noteProviderMiss,
  type ProviderMissNote,
} from "../../sources/provider-errors";
import { DataServiceUnreachableError } from "../../utils/network-failure";
import { AssetDataRouter } from "../../sources/provider-router";
import { ApiRequestError } from "../../api-client/errors";

useRegularMarketSession();

afterEach(() => {
  jest.useRealTimers();
});

const settle = async () => {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
};

function quote(price: number, lastUpdated: number): Quote {
  return { symbol: "AMGN", providerId: "gloomberb-cloud", price, currency: "USD", change: 1, changePercent: 0.3, lastUpdated };
}

describe("MarketDataCoordinator after an outage", () => {
  // A chart whose history failed while the network was down stayed blank for
  // minutes after prices ticked again: the failure held the next load back,
  // and nothing asked again until the user moved to another ticker and back.
  it("asks again for what a pane shows that failed, and stops holding back what it left", async () => {
    let online = false;
    const asked: string[] = [];
    const provider = createTestDataProvider({
      getTickerFinancials: async (symbol) => {
        asked.push(`financials ${symbol}`);
        if (!online) throw new DataServiceUnreachableError(new Error("Unable to connect"));
        return createTestFinancials({ quote: quote(447, Date.now()) });
      },
      getPriceHistory: async (symbol) => {
        asked.push(`history ${symbol}`);
        if (!online) throw new DataServiceUnreachableError(new Error("Unable to connect"));
        return [{ date: new Date("2026-09-11"), close: 440 }, { date: new Date("2026-09-14"), close: 447 }];
      },
    });
    const coordinator = new MarketDataCoordinator(provider);
    const shown = { symbol: "AMGN", exchange: "NASDAQ" };
    const left = { symbol: "AMD", exchange: "NASDAQ" };
    const chart = createBaselineChartRequest(shown);
    // The pane shows AMGN; AMD was passed over during the outage.
    const stopWatching = coordinator.subscribeKeys([buildSnapshotKey(shown), buildChartKey(chart)], () => {});

    expect((await coordinator.loadSnapshot(shown)).phase).toBe("error");
    expect((await coordinator.loadChart(chart)).phase).toBe("error");
    expect((await coordinator.loadSnapshot(left)).phase).toBe("error");
    // A failure a moment ago holds an unforced load back.
    await coordinator.loadSnapshot(shown);
    expect(asked).toEqual(["financials AMGN", "history AMGN", "financials AMD"]);

    online = true;
    asked.length = 0;
    coordinator.reloadAfterOutage();
    await settle();
    expect(asked.sort()).toEqual(["financials AMGN", "history AMGN"]);
    expect(coordinator.getSnapshotEntry(shown).phase).toBe("ready");
    expect(coordinator.getChartEntry(chart).data?.length).toBe(2);

    // Moving back to a ticker that failed in the outage loads it at once.
    expect((await coordinator.loadSnapshot(left)).phase).toBe("ready");
    stopWatching();
  });

  // Each recovery asked again for every failed quote with its own request,
  // and every chart at once; a link that kept dropping did so at each flip.
  it("asks again for quotes in one batch and the rest a few at a time, once per window", async () => {
    jest.useFakeTimers();
    let online = false;
    const asked: string[] = [];
    let historiesOut = 0;
    let mostHistoriesOut = 0;
    const provider = createTestDataProvider({
      getQuote: async (symbol) => {
        asked.push(`quote ${symbol}`);
        if (!online) throw new DataServiceUnreachableError(new Error("Unable to connect"));
        return quote(447, Date.now());
      },
      getQuotesBatch: async (targets) => {
        asked.push(`quotes ${targets.map((target) => target.symbol).join(",")}`);
        return targets.map((target) => ({ target, quote: { ...quote(447, Date.now()), symbol: target.symbol } }));
      },
      getPriceHistory: async (symbol) => {
        asked.push(`history ${symbol}`);
        if (!online) throw new DataServiceUnreachableError(new Error("Unable to connect"));
        historiesOut += 1;
        mostHistoriesOut = Math.max(mostHistoriesOut, historiesOut);
        await Promise.resolve();
        historiesOut -= 1;
        return [{ date: new Date("2026-09-11"), close: 440 }, { date: new Date("2026-09-14"), close: 447 }];
      },
    });
    const coordinator = new MarketDataCoordinator(provider);
    const symbols = ["AMGN", "AMD", "AAPL", "MSFT", "NVDA", "TSLA", "META", "GOOG"];
    const instruments = symbols.map((symbol) => ({ symbol, exchange: "NASDAQ" }));
    const charts = instruments.map((instrument) => createBaselineChartRequest(instrument));
    const later = { symbol: "INTC", exchange: "NASDAQ" };
    const stopWatching = coordinator.subscribeKeys([
      buildQuoteKey(later),
      ...instruments.map((instrument) => buildQuoteKey(instrument)),
      ...charts.map((chart) => buildChartKey(chart)),
    ], () => {});
    try {
      await Promise.all(instruments.map((instrument) => coordinator.loadQuote(instrument)));
      await Promise.all(charts.map((chart) => coordinator.loadChart(chart)));
      expect(instruments.every((instrument) => coordinator.getQuoteEntry(instrument).phase === "error")).toBe(true);

      online = true;
      asked.length = 0;
      coordinator.reloadAfterOutage();
      await settle();
      expect(asked.filter((line) => line.startsWith("quote"))).toEqual([`quotes ${symbols.join(",")}`]);
      expect(asked.filter((line) => line.startsWith("history"))).toHaveLength(charts.length);
      expect(mostHistoriesOut).toBeLessThanOrEqual(4);
      expect(instruments.every((instrument) => coordinator.getQuoteEntry(instrument).phase === "ready")).toBe(true);

      // The link drops and comes back at once: what it failed is asked again at the end of the window, not now.
      online = false;
      expect((await coordinator.loadQuote(later)).phase).toBe("error");
      online = true;
      asked.length = 0;
      coordinator.reloadAfterOutage();
      coordinator.reloadAfterOutage();
      await settle();
      expect(asked).toEqual([]);
      jest.advanceTimersByTime(10_000);
      await settle();
      expect(asked).toEqual(["quotes INTC"]);
    } finally {
      stopWatching();
      coordinator.destroy();
    }
  });
});

describe("MarketDataCoordinator while the quote stream is down", () => {
  // A half-open link froze prices for over a minute while the pane still read as live.
  it("reads a streamed price as stale, never handing it back to an older snapshot's, and live again once the stream runs", async () => {
    const clock = createManualFrameDriver(0);
    let streamed: ((target: QuoteSubscriptionTarget, quote: Quote) => void) | null = null;
    const opened = Date.now() - 30 * 60_000;
    const provider = createTestDataProvider({
      getTickerFinancials: async () => createTestFinancials({ quote: quote(440, opened) }),
      subscribeQuotes: (_targets, onQuote) => {
        streamed = onQuote;
        return () => {};
      },
    });
    const coordinator = new MarketDataCoordinator(provider, { frames: new DataFrameScheduler(clock.driver) });
    const instrument = { symbol: "AMGN", exchange: "NASDAQ" };
    await coordinator.loadSnapshot(instrument);
    const stopStreaming = coordinator.subscribeQuotes([{ instrument }]);
    streamed!({ symbol: "AMGN", exchange: "NASDAQ" }, quote(447.3, Date.now()));
    clock.advance(0);
    expect(coordinator.getTickerFinancialsSync(instrument)?.quote?.price).toBe(447.3);

    coordinator.setQuoteStreamDown(Date.now());
    const frozen = coordinator.getTickerFinancialsSync(instrument)?.quote;
    expect(frozen?.price).toBe(447.3);
    expect(frozen?.stale).toBe(true);
    expect(coordinator.getQuoteEntry(instrument).data?.stale).toBe(true);
    // One identity per entry while nothing moves, for readers that memoize on it.
    expect(coordinator.getQuoteEntry(instrument)).toBe(coordinator.getQuoteEntry(instrument));

    coordinator.setQuoteStreamDown(null);
    expect(coordinator.getTickerFinancialsSync(instrument)?.quote?.stale).toBeUndefined();
    expect(coordinator.getQuoteEntry(instrument).data?.stale).toBeUndefined();
    stopStreaming();
  });

  // Signed out at 07:16 UTC on a Wednesday, a dropped stream read every closed market's price as stale.
  it("keeps a closed market's streamed price current, and reads it stale once the market could print", async () => {
    const clock = createManualFrameDriver(0);
    let now = Date.parse("2026-11-11T07:16:00Z");
    Date.now = () => now;
    let streamed: ((target: QuoteSubscriptionTarget, quote: Quote) => void) | null = null;
    const provider = createTestDataProvider({
      getTickerFinancials: async () => createTestFinancials(),
      subscribeQuotes: (_targets, onQuote) => {
        streamed = onQuote;
        return () => {};
      },
    });
    const coordinator = new MarketDataCoordinator(provider, { frames: new DataFrameScheduler(clock.driver) });
    const instrument = { symbol: "NVDA", exchange: "NASDAQ" };
    await coordinator.loadSnapshot(instrument);
    const stopStreaming = coordinator.subscribeQuotes([{ instrument }]);
    streamed!({ symbol: "NVDA", exchange: "NASDAQ" }, {
      ...quote(170.48, Date.parse("2026-11-11T00:59:59Z")),
      symbol: "NVDA", listingExchangeName: "NASDAQ", exchangeName: "NASDAQ", marketState: "PREPRE", dataSource: "delayed",
    });
    clock.advance(0);

    coordinator.setQuoteStreamDown(now);
    expect(coordinator.getTickerFinancialsSync(instrument)?.quote?.stale).toBeUndefined();
    expect(coordinator.getQuoteEntry(instrument).data?.stale).toBeUndefined();

    // Still down at 04:25 New York: the delayed feed has been in the pre-market for ten minutes, and nothing brought its prints.
    now = Date.parse("2026-11-11T09:25:00Z");
    expect(coordinator.getTickerFinancialsSync(instrument)?.quote?.stale).toBe(true);
    expect(coordinator.getQuoteEntry(instrument).data?.stale).toBe(true);
    stopStreaming();
    coordinator.destroy();
  });

  // In the pre-market, signed out, a dropped stream read NVDA's 09:25 print as stale at 09:40: it was as current as the feed gets.
  it.each([
    ["pre-market", "2026-11-11T09:40:00Z", {
      marketState: "PRE", preMarketPrice: 174.43, preMarketChange: 5.54, preMarketChangePercent: 3.28,
    }],
    ["after hours", "2026-11-11T22:40:00Z", {
      marketState: "POST", postMarketPrice: 175.1, postMarketChange: 0.6, postMarketChangePercent: 0.34,
    }],
  ] as const)("keeps a delayed %s print current for a few minutes after the drop, then reads it frozen", async (_session, dropAt, fields) => {
    jest.useFakeTimers();
    let now = Date.parse(dropAt);
    Date.now = () => now;
    const advance = (ms: number) => {
      now += ms;
      jest.advanceTimersByTime(ms);
    };
    const clock = createManualFrameDriver(0);
    let streamed: ((target: QuoteSubscriptionTarget, quote: Quote) => void) | null = null;
    const provider = createTestDataProvider({
      getTickerFinancials: async () => createTestFinancials(),
      subscribeQuotes: (_targets, onQuote) => {
        streamed = onQuote;
        return () => {};
      },
    });
    const coordinator = new MarketDataCoordinator(provider, { frames: new DataFrameScheduler(clock.driver) });
    const instrument = { symbol: "NVDA", exchange: "NASDAQ" };
    await coordinator.loadSnapshot(instrument);
    const stopStreaming = coordinator.subscribeQuotes([{ instrument }]);
    // The tick as the free feed sends it: fifteen minutes behind, with its extended-session fields.
    streamed!({ symbol: "NVDA", exchange: "NASDAQ" }, {
      ...quote(174.43, now - 15 * 60_000),
      symbol: "NVDA", listingExchangeName: "NASDAQ", exchangeName: "NASDAQ", dataSource: "delayed", extendedSessionPrint: true,
      previousClose: 168.89, regularClose: 168.89, ...fields,
    });
    clock.advance(0);
    const heard: string[] = [];
    const stopListening = coordinator.subscribeKeys([buildQuoteKey(instrument)], () => heard.push("bump"));

    coordinator.setQuoteStreamDown(Date.now());
    const stale = () => [coordinator.getTickerFinancialsSync(instrument)?.quote?.stale, coordinator.getQuoteEntry(instrument).data?.stale];
    expect(stale()).toEqual([undefined, undefined]);
    advance(4 * 60_000);
    expect(stale()).toEqual([undefined, undefined]);

    // Frozen past the grace: readers are told, and the price reads stale.
    heard.length = 0;
    advance(2 * 60_000);
    clock.advance(0);
    expect(heard.length).toBeGreaterThan(0);
    expect(stale()).toEqual([true, true]);
    stopListening();
    stopStreaming();
    coordinator.destroy();
  });
});

// A retired listing's filings read answered 404 "Unknown ticker STPP": nothing on record, which the SEC pane says as
// such. An outage whose message reads alike, an auth wall or a timeout is a failure to answer and keeps its error.
describe("a failed read's answer", () => {
  it("distinguishes typed snapshot failures from matching provider text and clears them on recovery", async () => {
    const failure = new OperationTimeoutError("TIMEOUT");
    const faults = [failure, new Error(failure.message), new Error("Settings")];
    const coordinator = new MarketDataCoordinator(createTestDataProvider({
      getTickerFinancials: async () => {
        const next = faults.shift();
        if (next) throw next;
        return createTestFinancials();
      },
    }));
    try {
      const instrument = { symbol: "ABC", exchange: "NASDAQ" };
      for (const expected of ["TIMEOUT", undefined, undefined]) {
        const entry = await coordinator.loadSnapshot(instrument, { forceRefresh: true });
        expect(entry.error).not.toBeNull();
        expect(snapshotFailureKind(entry.error!)).toBe(expected);
        expect(snapshotFailureKind(JSON.parse(JSON.stringify(entry.error)))).toBeUndefined();
      }
      expect((await coordinator.loadSnapshot(instrument, { forceRefresh: true })).error).toBeNull();
    } finally {
      coordinator.destroy();
    }
  });

  it("retains a typed retry hint for quote and snapshot failures without trusting a copied message", async () => {
    const limited = new ApiRequestError("Too many requests", 429, 12500);
    const refusal = noProviderError("No quote provider available for ABC", { failure: limited }, "ABC");
    const coordinator = new MarketDataCoordinator(createTestDataProvider({
      getQuote: async () => { throw limited; },
      getTickerFinancials: async () => { throw refusal; },
      getQuotesBatch: async targets => targets.map(target => ({ target, quote: null, error: new Error(refusal.message) })),
    }));
    try {
      const instrument = { symbol: "ABC", exchange: "NASDAQ" };
      const single = await coordinator.loadQuote(instrument);
      const snapshot = await coordinator.loadSnapshot(instrument);
      const [external] = await coordinator.loadQuotesBatch([instrument], { forceRefresh: true });
      expect(entryRateLimit(single.error!)).toEqual({ retryAfterMs: 12500 });
      expect(entryRateLimit(snapshot.error!)).toEqual({ retryAfterMs: 12500 });
      expect(entryRateLimit(external!.error!)).toBeUndefined();
      expect(entryRateLimit(JSON.parse(JSON.stringify(snapshot.error)))).toBeUndefined();
    } finally {
      coordinator.destroy();
    }
  });

  it.each(["single", "batch"])("keeps the saved-copy mark with the winning price on a %s refresh", async mode => {
    const instrument = { symbol: "AMGN", exchange: "NASDAQ" };
    const now = Date.now();
    const savedAt = now - 100;
    let answer = quoteServedFromSavedCopy(quote(190, now - 2000), now - 1500);
    const coordinator = new MarketDataCoordinator(createTestDataProvider({
      getQuote: async () => answer,
      getQuotesBatch: async targets => targets.map(target => ({ target, quote: answer })),
    }));
    const refresh = async () => mode === "single"
      ? coordinator.loadQuote(instrument, { forceRefresh: true })
      : (await coordinator.loadQuotesBatch([instrument], { forceRefresh: true }))[0]!;
    try {
      const snapshot = createTestFinancials({ quote: quote(200, now - 1000), profile: { sector: "Healthcare" } });
      coordinator.primeCachedFinancials([{ instrument, financials: snapshot }]);
      const held = await refresh();
      expect(held.data?.price).toBe(200);
      expect(savedCopyAt(held.data)).toBeNull();
      answer = quoteServedFromSavedCopy(quote(210, now - 500), savedAt);
      const saved = await refresh();
      expect(saved.data?.price).toBe(210);
      expect(savedCopyAt(saved.data)).toBe(savedAt);
      expect(saved.savedCopyAt).toBe(savedAt);
    } finally {
      coordinator.destroy();
    }
  });

  it("keeps the origin of single and batched quote failures out of the serialized response", async () => {
    const offline = new DataServiceUnreachableError(new Error("offline"));
    const failures = [
      offline, new Error(offline.message), new OperationTimeoutError("Request timed out"), new Error("TIMEOUT"),
      createProviderMiss("Unknown symbol", undefined, { notFound: true }), new Error("503 Service unavailable"),
      noProviderError("No quote provider available for TEST6", {}), new Error("No quote provider available for TEST7"),
    ];
    const targets = failures.map((_, index) => ({ symbol: "TEST" + index, exchange: "NASDAQ" }));
    const coordinator = new MarketDataCoordinator(createTestDataProvider({
      getQuote: async () => { throw offline; },
      getQuotesBatch: async (targets) => targets.map((target, index) => ({ target, quote: null, error: failures[index] })),
    }));
    try {
      const single = await coordinator.loadQuote(targets[0]!);
      const batch = await coordinator.loadQuotesBatch(targets, { forceRefresh: true });
      expect(single.error).toEqual(batch[1]!.error);
      expect(quoteFailureKind(single.error!)).toBe("offline");
      expect(batch.map((entry) => quoteFailureKind(entry.error!))).toEqual([
        "offline", "provider", "TIMEOUT", "provider", "unknown-symbol", "provider", "empty", "provider",
      ]);
      expect(JSON.parse(JSON.stringify(single.error))).toEqual({ reasonCode: "UPSTREAM_ERROR", message: offline.message });
      for (const entry of batch) {
        expect(quoteFailureKind(JSON.parse(JSON.stringify(entry.error)))).toBe("provider");
      }
    } finally {
      coordinator.destroy();
    }
  });

  it("keeps a router-confirmed unknown symbol through a deferred quote read", async () => {
    const router = new AssetDataRouter(createTestDataProvider({
      getQuote: async () => { throw createProviderMiss("NOT_FOUND", undefined, { notFound: true }); },
    }));
    const coordinator = new MarketDataCoordinator(router);
    try {
      const target = { symbol: "AAPLL", exchange: "" };
      const [entry] = await coordinator.loadQuotesBatch([target]);
      expect(entry!.error?.message).toBe("Not a ticker: AAPLL.");
      expect(quoteFailureKind(entry!.error!)).toBe("unknown-symbol");
      // Non-deferred readers (including CLI commands) still get the same plain row.
      const rows = await router.getQuotesBatch([target]);
      expect(JSON.parse(JSON.stringify(rows))).toEqual([{ target, quote: null, error: "Not a ticker: AAPLL." }]);
    } finally {
      coordinator.destroy();
    }
  });

  it("reads a not-found answer worded by the service as unrecognized only where those words do", async () => {
    // What the router ends in when a source answers not found and explains itself.
    const worded = (symbol: string, words: string, notFound: boolean) => {
      const note: ProviderMissNote = {};
      noteProviderMiss(note, createProviderMiss("NOT_FOUND", words, { notFound }));
      return noProviderError("No quote provider available for " + symbol, note, symbol);
    };
    const answers = [
      worded("TEST1", "Unknown symbol TEST1.", true),
      worded("XAUUSD", "Spot gold is not quoted; GC=F is the front-month future.", true),
      // No answer that the listing is unknown, however the words read.
      worded("TEST2", "Unknown symbol TEST2.", false),
      new ApiRequestError("Symbol service unavailable", 503),
    ];
    const coordinator = new MarketDataCoordinator(createTestDataProvider({
      getQuotesBatch: async (targets) => targets.map((target, index) => ({ target, quote: null, error: answers[index] })),
    }));
    try {
      const entries = await coordinator.loadQuotesBatch(answers.map((_, index) => ({ symbol: "TEST" + index, exchange: "" })));
      expect(entries.map((entry) => quoteFailureKind(entry.error!))).toEqual(["unknown-symbol", "provider", "provider", "provider"]);
      // Only the Quote Monitor hears of it: the other readers of a miss see what they did.
      expect(isNotFoundProviderMiss(answers[0])).toBe(false);
      expect(isNoDataAnswer(answers[0])).toBe(true);
    } finally {
      coordinator.destroy();
    }
  });

  it("keeps the service's status, so a 404 is told from a 503 or an auth wall", async () => {
    const failures: Record<string, unknown> = {
      STPP: new ApiRequestError("Unknown ticker STPP", 404),
      DOWN: new ApiRequestError("Service unavailable", 503),
      WALL: new ApiRequestError("Gloom Cloud requires signup and email verification", 401),
      SLOW: Object.assign(new Error("Request timed out"), { name: "TimeoutError" }),
    };
    const coordinator = new MarketDataCoordinator(createTestDataProvider({
      getSecFilings: async (symbol) => {
        if (failures[symbol]) throw failures[symbol];
        return [];
      },
    }));
    const read = async (symbol: string) => {
      const entry = await coordinator.loadSecFilings({ instrument: { symbol, exchange: "NYSE" } });
      return [entry.error?.reasonCode, entry.error?.httpStatus, entry.attempts.at(-1)?.status];
    };
    expect(await read("STPP")).toEqual(["UPSTREAM_ERROR", 404, "fatal_error"]);
    expect(await read("DOWN")).toEqual(["NOT_FOUND", 503, "retryable_error"]);
    expect(await read("WALL")).toEqual(["UPSTREAM_ERROR", 401, "fatal_error"]);
    expect(await read("SLOW")).toEqual(["TIMEOUT", undefined, "retryable_error"]);
    expect((await read("NONE"))[0]).toBe("NO_DATA");
    coordinator.destroy();
  });
});
