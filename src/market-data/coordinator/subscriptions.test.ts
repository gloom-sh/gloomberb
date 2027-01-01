import { describe, expect, jest, setSystemTime, test } from "bun:test";
import { MarketDataCoordinator } from "./index";
import { quoteBooks } from "./entries";
import { isQuoteStaleForCurrentSession } from "../quotes/freshness";
import { midpointCutoff } from "../quotes/overnight-order";
import { resolveCanonicalQuote } from "../quotes/resolution";
import { resolveCoordinatorQuote } from "./financials";
import { QuoteEventBatcher, unpackQuoteEvents } from "../../renderers/electrobun/shared/quote-event-batch";
import { foldStreamTick, originalTickListing, readStreamTickRange, type StreamTickRange } from "../quotes/tick-range";
import { alertQuoteError } from "../quotes/alert-listing";
import { buildQuoteKey } from "../selectors";
import { createManualFrameDriver, DataFrameScheduler } from "../frame-scheduler";
import { createTestDataProvider, createTestFinancials, createTestQuote } from "../../test-support/data-provider";
import { sessionQuotes } from "../../test-support/test-fixture-session-quotes";
import { getActiveQuoteDisplay } from "../market/status";
import type { Quote } from "../../types/financials";
import type { DataProvider, QuoteSubscriptionTarget } from "../../types/data-provider";
import { MemoryResourceStore } from "../../data/memory-resource-store";
import { setSavedCopyStore } from "../../data/pane-saved-copies";
import { oldestSavedCopyAt, quoteServedFromSavedCopy, savedCopiesRefreshing } from "../../data/saved-copies";
import {
  QUOTE_SUBSCRIPTION_PRIORITY_UPDATE_DELAY_MS,
  QUOTE_SUBSCRIPTION_REMOVE_GRACE_MS,
  type QuoteSubscriptionRequest,
} from "./quotes";

function createProvider(): {
  provider: DataProvider;
  emitQuote: (target: QuoteSubscriptionTarget, quote: Quote) => void;
} {
  let onQuote: ((target: QuoteSubscriptionTarget, quote: Quote) => void) | null = null;
  const provider = createTestDataProvider({
    id: "test-provider",
    subscribeQuotes: (_targets, handler) => {
      onQuote = handler;
      return () => {};
    },
  });
  return {
    provider,
    emitQuote(target, quote) {
      if (!onQuote) throw new Error("subscription was not registered");
      onQuote(target, quote);
    },
  };
}

function quote(symbol: string, price: number, overrides: Partial<Quote> = {}): Quote {
  return createTestQuote({ symbol, price, ...overrides });
}

async function flushCoordinator(): Promise<void> {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** A coordinator on a manual 100 ms frame clock, so frame tiers can be stepped exactly. */
function createFramedCoordinator() {
  const clock = createManualFrameDriver(100);
  const { provider, emitQuote } = createProvider();
  const coordinator = new MarketDataCoordinator(provider, { frames: new DataFrameScheduler(clock.driver) });
  return { clock, coordinator, emitQuote };
}

describe("MarketDataCoordinator key subscriptions", () => {
  test("subscribes active quote targets as one provider batch", () => {
    const subscriptions: QuoteSubscriptionTarget[][] = [];
    const provider = createTestDataProvider({
      id: "test-provider",
      subscribeQuotes: (targets) => {
        subscriptions.push(targets);
        return () => {};
      },
    });
    const coordinator = new MarketDataCoordinator(provider);

    coordinator.subscribeQuotes([
      {
        instrument: { symbol: "AAPL", exchange: "NASDAQ" },
        priority: { surface: "portfolio", visible: true, selected: true, weight: 100 },
      },
      { instrument: { symbol: "MSFT", exchange: "NASDAQ" } },
    ]);

    expect(subscriptions).toHaveLength(1);
    expect(subscriptions[0]?.map((target) => target.symbol).sort()).toEqual(["AAPL", "MSFT"]);
    expect(subscriptions[0]?.find((target) => target.symbol === "AAPL")).toMatchObject({
      surface: "portfolio",
      visible: true,
      selected: true,
      weight: 100,
    });
  });

  test("keeps the highest-priority target when duplicate surfaces subscribe", () => {
    jest.useFakeTimers();
    try {
      const subscriptions: QuoteSubscriptionTarget[][] = [];
      let disposals = 0;
      const provider = createTestDataProvider({
        id: "test-provider",
        subscribeQuotes: (targets) => {
          subscriptions.push(targets);
          return () => {
            disposals += 1;
          };
        },
      });
      const coordinator = new MarketDataCoordinator(provider);
      const instrument = { symbol: "AAPL", exchange: "NASDAQ" };

      const unsubscribeDetail = coordinator.subscribeQuotes([{
        instrument,
        priority: { surface: "detail", visible: true, selected: true, weight: 100 },
      }]);
      const unsubscribePortfolio = coordinator.subscribeQuotes([{
        instrument,
        priority: { surface: "portfolio", visible: false, selected: false, weight: 10 },
      }]);

      expect(subscriptions).toHaveLength(1);
      expect(subscriptions[0]?.[0]).toMatchObject({
        surface: "detail",
        visible: true,
        selected: true,
        weight: 100,
      });

      unsubscribeDetail();
      expect(subscriptions).toHaveLength(1);

      jest.advanceTimersByTime(QUOTE_SUBSCRIPTION_PRIORITY_UPDATE_DELAY_MS);
      expect(subscriptions).toHaveLength(2);
      expect(disposals).toBe(1);
      expect(subscriptions[1]?.[0]).toMatchObject({
        surface: "portfolio",
        visible: false,
        selected: false,
        weight: 10,
      });

      unsubscribePortfolio();
      jest.runAllTimers();
    } finally {
      jest.useRealTimers();
    }
  });

  test("coalesces priority updates and overlaps the upstream replacement", () => {
    jest.useFakeTimers();
    try {
      const events: string[] = [];
      const subscriptions: QuoteSubscriptionTarget[][] = [];
      const provider = createTestDataProvider({
        id: "test-provider",
        subscribeQuotes: (targets) => {
          const subscriptionId = subscriptions.length + 1;
          subscriptions.push(targets);
          events.push(`subscribe:${subscriptionId}`);
          return () => events.push(`dispose:${subscriptionId}`);
        },
      });
      const coordinator = new MarketDataCoordinator(provider);
      const instruments = ["AAPL", "MSFT", "NVDA"].map((symbol) => ({
        symbol,
        exchange: "NASDAQ",
      }));
      const requests = (
        selectedSymbol: string,
        selectedSurface: "portfolio" | "detail" = "portfolio",
      ): QuoteSubscriptionRequest[] => instruments.map((instrument) => ({
        instrument,
        priority: {
          surface: instrument.symbol === selectedSymbol ? selectedSurface : "portfolio",
          visible: instrument.symbol === selectedSymbol,
          selected: instrument.symbol === selectedSymbol,
          weight: instrument.symbol === selectedSymbol ? 100 : 10,
        },
      }));

      const subscription = coordinator.subscribeQuotes(requests("AAPL"));
      subscription.update(requests("MSFT"));
      subscription.update(requests("NVDA", "detail"));

      jest.advanceTimersByTime(QUOTE_SUBSCRIPTION_PRIORITY_UPDATE_DELAY_MS - 1);
      expect(subscriptions).toHaveLength(1);
      expect(events).toEqual(["subscribe:1"]);

      jest.advanceTimersByTime(1);
      expect(subscriptions).toHaveLength(2);
      expect(subscriptions[1]?.find((target) => target.symbol === "NVDA")).toMatchObject({
        surface: "detail",
        visible: true,
        selected: true,
        weight: 100,
      });
      expect(events).toEqual(["subscribe:1", "subscribe:2", "dispose:1"]);

      subscription();
      jest.runAllTimers();
    } finally {
      jest.useRealTimers();
    }
  });

  test("applies membership and routing changes immediately", () => {
    jest.useFakeTimers();
    try {
      const subscriptions: QuoteSubscriptionTarget[][] = [];
      let disposals = 0;
      const provider = createTestDataProvider({
        id: "test-provider",
        subscribeQuotes: (targets) => {
          subscriptions.push(targets);
          return () => { disposals += 1; };
        },
      });
      const coordinator = new MarketDataCoordinator(provider);
      const aapl = {
        symbol: "AAPL",
        exchange: "NASDAQ",
        brokerId: "ibkr",
        brokerInstanceId: "ibkr-work",
        instrument: {
          brokerId: "ibkr",
          brokerInstanceId: "ibkr-work",
          conId: 1001,
          symbol: "AAPL",
        },
      };
      const msft = { symbol: "MSFT", exchange: "NASDAQ" };
      const subscription = coordinator.subscribeQuotes([{
        instrument: aapl,
        priority: { route: "provider", surface: "portfolio" },
      }]);

      subscription.update([
        { instrument: aapl, priority: { route: "provider", surface: "portfolio" } },
        { instrument: msft, priority: { route: "provider", surface: "portfolio" } },
      ]);
      expect(subscriptions).toHaveLength(2);
      expect(disposals).toBe(1);
      expect(subscriptions[1]?.map((target) => target.symbol).sort()).toEqual(["AAPL", "MSFT"]);

      subscription.update([
        { instrument: aapl, priority: { route: "broker", surface: "detail" } },
        { instrument: msft, priority: { route: "provider", surface: "portfolio" } },
      ]);
      expect(subscriptions).toHaveLength(3);
      expect(disposals).toBe(2);
      expect(subscriptions[2]?.find((target) => target.symbol === "AAPL")).toMatchObject({
        route: "broker",
        surface: "detail",
        context: {
          brokerId: "ibkr",
          brokerInstanceId: "ibkr-work",
          instrument: { brokerId: "ibkr", conId: 1001, symbol: "AAPL" },
        },
      });

      subscription();
      jest.runAllTimers();
    } finally {
      jest.useRealTimers();
    }
  });

  test("keeps an updated handle callable and honors removal grace on dispose", () => {
    jest.useFakeTimers();
    try {
      const subscriptions: QuoteSubscriptionTarget[][] = [];
      let disposals = 0;
      const provider = createTestDataProvider({
        id: "test-provider",
        subscribeQuotes: (targets) => {
          subscriptions.push(targets);
          return () => { disposals += 1; };
        },
      });
      const coordinator = new MarketDataCoordinator(provider);
      const instrument = { symbol: "AAPL", exchange: "NASDAQ" };
      const subscription = coordinator.subscribeQuotes([{
        instrument,
        priority: { surface: "portfolio", selected: false, weight: 10 },
      }]);

      expect(typeof subscription).toBe("function");
      expect(typeof subscription.update).toBe("function");
      subscription.update([{
        instrument,
        priority: { surface: "detail", selected: true, weight: 100 },
      }]);
      jest.advanceTimersByTime(QUOTE_SUBSCRIPTION_PRIORITY_UPDATE_DELAY_MS);
      expect(subscriptions).toHaveLength(2);
      expect(disposals).toBe(1);

      subscription();
      subscription.update([{ instrument: { symbol: "MSFT", exchange: "NASDAQ" } }]);
      subscription();
      jest.advanceTimersByTime(QUOTE_SUBSCRIPTION_REMOVE_GRACE_MS - 1);
      expect(subscriptions).toHaveLength(2);
      expect(disposals).toBe(1);

      jest.advanceTimersByTime(1);
      expect(subscriptions).toHaveLength(2);
      expect(disposals).toBe(2);
    } finally {
      jest.useRealTimers();
    }
  });

  test("replaces a capped target window without retaining pending removals", () => {
    jest.useFakeTimers();
    try {
      const subscriptions: string[][] = [];
      let disposals = 0;
      const provider = createTestDataProvider({
        id: "test-provider",
        subscribeQuotes: (targets) => {
          subscriptions.push(targets.map((target) => target.symbol));
          return () => {
            disposals += 1;
          };
        },
      });
      const coordinator = new MarketDataCoordinator(provider);
      const oldTargets = Array.from({ length: 16 }, (_, index) => ({
        instrument: { symbol: `OPT${index}`, exchange: "OPTIONS" },
      }));
      const newTargets = Array.from({ length: 16 }, (_, index) => ({
        instrument: { symbol: `OPT${index + 2}`, exchange: "OPTIONS" },
      }));

      const unsubscribeOld = coordinator.subscribeQuotes(oldTargets);
      unsubscribeOld();
      const unsubscribeNew = coordinator.subscribeQuotes(newTargets);

      expect(disposals).toBe(1);
      expect(subscriptions).toHaveLength(2);
      expect(subscriptions[1]).toEqual(newTargets.map(({ instrument }) => instrument.symbol).sort());

      unsubscribeNew();
      jest.runAllTimers();
    } finally {
      jest.useRealTimers();
    }
  });

  test("notifies listeners for changed keys only", async () => {
    const { provider, emitQuote } = createProvider();
    const coordinator = new MarketDataCoordinator(provider);
    const aapl = { symbol: "AAPL", exchange: "NASDAQ" };
    const msft = { symbol: "MSFT", exchange: "NASDAQ" };
    let aaplCalls = 0;
    let msftCalls = 0;

    coordinator.subscribeKeys([buildQuoteKey(aapl)], () => { aaplCalls += 1; });
    coordinator.subscribeKeys([buildQuoteKey(msft)], () => { msftCalls += 1; });
    coordinator.subscribeQuotes([{ instrument: aapl }, { instrument: msft }]);

    emitQuote({ symbol: "AAPL", exchange: "NASDAQ" }, quote("AAPL", 100));
    await flushCoordinator();

    expect(aaplCalls).toBe(1);
    expect(msftCalls).toBe(0);
  });

  test("dedupes listeners subscribed to multiple changed keys", async () => {
    const { provider, emitQuote } = createProvider();
    const coordinator = new MarketDataCoordinator(provider);
    const aapl = { symbol: "AAPL", exchange: "NASDAQ" };
    const msft = { symbol: "MSFT", exchange: "NASDAQ" };
    let calls = 0;

    coordinator.subscribeKeys([buildQuoteKey(aapl), buildQuoteKey(msft)], () => { calls += 1; });
    coordinator.subscribeQuotes([{ instrument: aapl }, { instrument: msft }]);

    emitQuote({ symbol: "AAPL", exchange: "NASDAQ" }, quote("AAPL", 100));
    emitQuote({ symbol: "MSFT", exchange: "NASDAQ" }, quote("MSFT", 200));
    await flushCoordinator();

    expect(calls).toBe(1);
  });

  test("coalesces global notifications per microtask", async () => {
    const { provider, emitQuote } = createProvider();
    const coordinator = new MarketDataCoordinator(provider);
    const aapl = { symbol: "AAPL", exchange: "NASDAQ" };
    const msft = { symbol: "MSFT", exchange: "NASDAQ" };
    let calls = 0;

    coordinator.subscribe(() => { calls += 1; });
    coordinator.subscribeQuotes([{ instrument: aapl }, { instrument: msft }]);

    emitQuote({ symbol: "AAPL", exchange: "NASDAQ" }, quote("AAPL", 100));
    emitQuote({ symbol: "MSFT", exchange: "NASDAQ" }, quote("MSFT", 200));
    await flushCoordinator();

    expect(calls).toBe(1);
    expect(coordinator.getVersion()).toBe(1);
  });

  test("applies visible keys every frame and off-screen keys at most once a second, latest tick winning", () => {
    const { clock, coordinator, emitQuote } = createFramedCoordinator();
    const amd = { symbol: "AMD", exchange: "NASDAQ" };
    const msft = { symbol: "MSFT", exchange: "NASDAQ" };
    // The server paces a target without a visible or selected hint, so the client does too.
    const nvda = { symbol: "NVDA", exchange: "NASDAQ" };
    coordinator.subscribeQuotes([
      { instrument: amd, priority: { visible: true } },
      { instrument: msft, priority: { visible: false, weight: 10 } },
      { instrument: nvda },
    ]);
    const price = (instrument: typeof amd) => coordinator.getQuoteEntry(instrument).data?.price;

    emitQuote(amd, quote("AMD", 100));
    emitQuote(msft, quote("MSFT", 200));
    emitQuote(nvda, quote("NVDA", 300));
    expect(price(amd)).toBeUndefined();
    clock.advance(0);
    // First data for a key never waits, whatever its tier.
    expect(price(amd)).toBe(100);
    expect(price(msft)).toBe(200);

    for (let tick = 1; tick <= 5; tick += 1) {
      emitQuote(amd, quote("AMD", 100 + tick));
      emitQuote(msft, quote("MSFT", 200 + tick));
      emitQuote(nvda, quote("NVDA", 300 + tick));
      clock.advance(100);
      expect(price(amd)).toBe(100 + tick);
      expect([price(msft), price(nvda)]).toEqual([200, 300]);
    }

    // Due a second after the last apply, an off-screen key waits for a frame with visible quotes.
    clock.advance(500);
    expect([price(msft), price(nvda)]).toEqual([200, 300]);
    emitQuote(amd, quote("AMD", 106));
    clock.advance(0);
    expect([price(msft), price(nvda)]).toEqual([205, 305]);

    // A held-back tick shows on the next frame once its row scrolls into view.
    emitQuote(msft, quote("MSFT", 206));
    clock.advance(100);
    expect(price(msft)).toBe(205);
    coordinator.subscribeQuotes([{ instrument: msft, priority: { visible: true } }]);
    clock.advance(100);
    expect(price(msft)).toBe(206);
  });

  test("an off-screen tick comes with a frame that has visible quotes, or a moment after it is due, and never holds one back", () => {
    const { clock, coordinator, emitQuote } = createFramedCoordinator();
    const amd = { symbol: "AMD", exchange: "NASDAQ" };
    const msft = { symbol: "MSFT", exchange: "NASDAQ" };
    coordinator.subscribeQuotes([
      { instrument: amd, priority: { visible: true } },
      { instrument: msft, priority: { visible: false, weight: 10 } },
    ]);
    const price = (instrument: typeof amd) => coordinator.getQuoteEntry(instrument).data?.price;
    emitQuote(amd, quote("AMD", 100));
    emitQuote(msft, quote("MSFT", 200));
    clock.advance(0);

    // Due at 1,000 ms. A frame of its own there would space the next frame, and a visible tick just after it would wait out the interval.
    clock.advance(900);
    emitQuote(msft, quote("MSFT", 201));
    clock.advance(105);
    expect(price(msft)).toBe(200);
    emitQuote(amd, quote("AMD", 101));
    clock.advance(0);
    expect([price(amd), price(msft)]).toEqual([101, 201]);

    // With nothing visible ticking it still arrives, a quarter second after it falls due (at 2,005 ms).
    emitQuote(msft, quote("MSFT", 202));
    clock.advance(1_249);
    expect(price(msft)).toBe(201);
    clock.advance(1);
    expect(price(msft)).toBe(202);
  });

  test("applies a frame's quotes and notifies their readers in one pass", () => {
    const { clock, coordinator, emitQuote } = createFramedCoordinator();
    const aapl = { symbol: "AAPL", exchange: "NASDAQ" };
    const msft = { symbol: "MSFT", exchange: "NASDAQ" };
    const seen: Array<[number | undefined, number | undefined]> = [];
    coordinator.subscribeKeys([buildQuoteKey(aapl), buildQuoteKey(msft)], () => {
      seen.push([coordinator.getQuoteEntry(aapl).data?.price, coordinator.getQuoteEntry(msft).data?.price]);
    });
    coordinator.subscribeQuotes([{ instrument: aapl }, { instrument: msft }]);

    emitQuote(aapl, quote("AAPL", 100));
    emitQuote(msft, quote("MSFT", 200));
    emitQuote(aapl, quote("AAPL", 101));
    clock.advance(0);

    expect(seen).toEqual([[101, 200]]);
  });

  test("an expired receipt cannot replace a quote without tick followers, even if it expires in the queue", () => {
    const { clock, coordinator, emitQuote } = createFramedCoordinator();
    const instrument = { symbol: "AAPL", exchange: "NASDAQ" };
    const now = Date.parse("2026-11-20T15:00:00Z");
    try {
      setSystemTime(now);
      coordinator.subscribeQuotes([{ instrument }]);
      emitQuote(instrument, quote("AAPL", 190));
      clock.advance(2500);
      const before = coordinator.getQuoteEntry(instrument).data;
      expect(before?.price).toBe(190);
      for (const age of [100_000, 89_500]) {
        setSystemTime(now);
        emitQuote(instrument, quote("AAPL", 210, { receivedAt: now - age, delivery: "stream" }));
        setSystemTime(now + 1000);
        clock.advance(2500);
        expect(coordinator.getQuoteEntry(instrument).data).toBe(before);
      }
      // The expired arrival must not overwrite an eligible pending tick either.
      emitQuote(instrument, quote("AAPL", 191));
      emitQuote(instrument, quote("AAPL", 210, { receivedAt: now - 100_000 }));
      clock.advance(2500);
      expect(coordinator.getQuoteEntry(instrument).data?.price).toBe(191);
    } finally {
      coordinator.destroy();
      setSystemTime();
    }
  });

  test("a repeat that only moves the arrival time does not notify readers", () => {
    const realDateNow = Date.now;
    const { clock, coordinator, emitQuote } = createFramedCoordinator();
    const aapl = { symbol: "AAPL", exchange: "NASDAQ" };
    const firstTimestamp = 1_800_000_000_000;
    let calls = 0;
    try {
      coordinator.subscribeKeys([buildQuoteKey(aapl)], () => { calls += 1; });
      coordinator.subscribeQuotes([{ instrument: aapl }]);
      const tick = quote("AAPL", 100, { lastUpdated: firstTimestamp, change: Number.NaN, dataSource: "live", delivery: "stream" });

      Date.now = () => firstTimestamp;
      emitQuote(aapl, tick);
      clock.advance(100);
      expect(calls).toBe(1);

      Date.now = () => firstTimestamp + 1_000;
      emitQuote(aapl, { ...tick });
      clock.advance(100);
      expect(calls).toBe(1);
      expect(coordinator.getQuoteEntry(aapl).data?.receivedAt).toBe(firstTimestamp);
    } finally {
      Date.now = realDateNow;
    }
  });

  test("ticks held into an unchanged quote reach a tick follower alone: nothing is stored and no pane hears", () => {
    const realDateNow = Date.now;
    const { clock, coordinator, emitQuote } = createFramedCoordinator();
    const aapl = { symbol: "AAPL", exchange: "NASDAQ" };
    const key = buildQuoteKey(aapl);
    const at = 1_800_000_000_000;
    const heard = { key: 0, all: 0, ticks: 0 };
    try {
      Date.now = () => at;
      coordinator.subscribeKeys([key], () => { heard.key += 1; });
      coordinator.subscribe(() => { heard.all += 1; });
      const follow = coordinator.followStreamTicks([key], () => { heard.ticks += 1; });
      // Off screen: it applies a second apart.
      coordinator.subscribeQuotes([{ instrument: aapl }]);
      const tick = (price: number) => quote("AAPL", price, { lastUpdated: at, change: Number.NaN, dataSource: "live", delivery: "stream" });
      emitQuote(aapl, tick(100));
      clock.advance(0);
      // One price is the quote itself: nothing more to follow.
      expect(heard).toEqual({ key: 1, all: 1, ticks: 0 });
      const stored = coordinator.getQuoteEntry(aapl);

      emitQuote(aapl, tick(101));
      clock.advance(100);
      emitQuote(aapl, tick(99));
      clock.advance(100);
      emitQuote(aapl, tick(100));
      clock.advance(1_100);
      expect(coordinator.getQuoteEntry(aapl)).toBe(stored);
      expect(heard).toEqual({ key: 1, all: 1, ticks: 1 });
      expect(follow.take().get(key)).toMatchObject({ low: { price: 99 }, high: { price: 101 }, last: 100 });
      expect(follow.take().size).toBe(0);
    } finally {
      Date.now = realDateNow;
    }
  });

  test("after-hours ticks that name no session reach a tick follower at the prints the applied quote shows", async () => {
    const realDateNow = Date.now;
    // 17:00 in New York: after hours.
    const at = Date.parse("2026-11-20T22:00:00Z");
    try {
      Date.now = () => at;
      const clock = createManualFrameDriver(100);
      const { provider, emitQuote } = createProvider();
      const coordinator = new MarketDataCoordinator({
        ...provider,
        getTickerFinancials: async () => createTestFinancials({ quote: quote("AAPL", 100, {
          previousClose: 99, lastUpdated: at - 60_000, marketState: "POST", postMarketPrice: 100.5, dataSource: "live",
        }) }),
      }, { frames: new DataFrameScheduler(clock.driver) });
      const aapl = { symbol: "AAPL", exchange: "NASDAQ" };
      const key = buildQuoteKey(aapl);
      await coordinator.loadSnapshot(aapl);
      coordinator.subscribeQuotes([{ instrument: aapl, priority: { visible: true } }]);
      const follow = coordinator.followStreamTicks([key], () => {});
      // The stream's after-hours tick: its print, with the regular close as its price and no session named.
      const tick = (print: number) => emitQuote(aapl, quote("AAPL", 100, {
        postMarketPrice: print, change: 1, changePercent: 1.01, lastUpdated: at, dataSource: "live", delivery: "stream",
      }));
      tick(101);
      clock.advance(100);
      tick(103);
      tick(101.5);
      clock.advance(100);
      expect(getActiveQuoteDisplay(coordinator.getQuoteEntry(aapl).data)?.price).toBe(101.5);
      expect(follow.take().get(key)).toMatchObject({ low: { price: 101.5 }, high: { price: 103 }, last: 101.5, fellFromHigh: true });
    } finally {
      Date.now = realDateNow;
    }
  });

  test.each(["with receipt", "without receipt", "earlier print"])("a retained broker price keeps its venue and receipt (%s)", async (scenario) => {
    const { provider, emitQuote } = createProvider();
    const clock = createManualFrameDriver(100);
    const instrument = { symbol: "000001", exchange: "SSE" };
    const now = Date.now();
    const broker = quote(instrument.symbol, 3550, {
      providerId: "ibkr", dataSource: "live", exchangeName: "SZSE", currency: "CNY", marketState: "REGULAR",
      lastUpdated: now - 1000, receivedAt: scenario === "without receipt" ? undefined : now - 900, delivery: "stream",
    });
    const coordinator = new MarketDataCoordinator({
      ...provider, getTickerFinancials: async () => createTestFinancials(scenario === "earlier print" ? {
        quote: { ...broker, exchangeName: "SSE" },
        quoteContributions: { ibkr: { ...broker, providerId: "ibkr" } },
      } : { quote: broker }),
    }, { frames: new DataFrameScheduler(clock.driver) });
    try {
      await coordinator.loadSnapshot(instrument);
      coordinator.subscribeQuotes([{ instrument, priority: { visible: true } }]);
      const follow = coordinator.followStreamTicks([buildQuoteKey(instrument)], () => {});
      const print = { ...broker, exchangeName: "SSE", providerId: "gloomberb-cloud", price: 3200,
        lastUpdated: scenario === "earlier print" ? now - 2000 : now, receivedAt: now };
      emitQuote(instrument, print);
      clock.advance(100);
      const stored = coordinator.getQuoteEntry(instrument).data!;
      expect(stored).toMatchObject({ price: 3550, providerId: "ibkr" });
      expect(alertQuoteError(instrument, originalTickListing(stored))).toBe("Wrong venue: SZSE");
      expect(stored.receivedAt).toBe(broker.receivedAt);
      emitQuote(instrument, print);
      emitQuote(instrument, { ...print, price: 3550 });
      clock.advance(100);
      expect(follow.take().size).toBe(0);
      emitQuote(instrument, { ...print, providerId: "ibkr", lastUpdated: now });
      clock.advance(100);
      const fresh = coordinator.getQuoteEntry(instrument).data!;
      expect(fresh.price).toBe(3200);
      expect(alertQuoteError(instrument, originalTickListing(fresh))).toBeNull();
      expect(fresh.receivedAt).toBeGreaterThanOrEqual(now);
    } finally {
      coordinator.destroy();
    }
  });

  test("a prior session primary range is rejected with its store quote", () => {
    const { coordinator, clock, emitQuote } = createFramedCoordinator();
    const instrument = { symbol: "AAPL", exchange: "NASDAQ" };
    const key = buildQuoteKey(instrument);
    try {
      setSystemTime(new Date("2026-11-20T15:00:00Z"));
      coordinator.subscribeQuotes([{ instrument, priority: { visible: true } }]);
      const follow = coordinator.followStreamFrames([key], () => {});
      for (const price of [190, 210]) {
        emitQuote(instrument, quote("AAPL", price, {
          exchangeName: "NASDAQ", lastUpdated: Date.parse("2026-11-19T15:00:00Z"), marketState: "REGULAR", delivery: "stream",
        }));
      }
      clock.advance(100);
      expect(coordinator.getQuoteEntry(instrument).data).toBeNull();
      expect(follow.take().size).toBe(0);
    } finally {
      setSystemTime();
      coordinator.destroy();
    }
  });

  test("frame followers receive each store price once, including loads between stream frames", async () => {
    const { provider, emitQuote } = createProvider();
    const clock = createManualFrameDriver(100);
    const instrument = { symbol: "AAPL", exchange: "NASDAQ" };
    const key = buildQuoteKey(instrument);
    const now = Date.parse("2026-11-20T15:00:00Z");
    const tick = (price: number) => quote("AAPL", price, {
      exchangeName: "NASDAQ", lastUpdated: now, receivedAt: now, delivery: "stream", dataSource: "live",
    });
    const coordinator = new MarketDataCoordinator({ ...provider, getQuote: async () => tick(102) },
      { frames: new DataFrameScheduler(clock.driver) });
    try {
      setSystemTime(new Date(now));
      coordinator.subscribeQuotes([{ instrument, priority: { visible: true } }]);
      const follow = coordinator.followStreamFrames([key], () => {});
      emitQuote(instrument, tick(100));
      emitQuote(instrument, tick(101));
      clock.advance(100);
      await coordinator.loadQuote(instrument, { forceRefresh: true });
      emitQuote(instrument, tick(103));
      clock.advance(100);
      expect(coordinator.getQuoteEntry(instrument).data?.price).toBe(103);
      const frames = follow.take().get(key)!;
      expect(frames.map(frame => frame.quote?.price)).toEqual([101, 102, 103]);
      expect(frames[0]?.range?.low.price).toBe(100);
      expect(follow.take().size).toBe(0);
    } finally {
      setSystemTime();
      coordinator.destroy();
    }
  });

  test("a retained after-hours snapshot keeps earlier untagged prints at their own session prices", () => {
    const { coordinator, clock, emitQuote } = createFramedCoordinator();
    const instrument = { symbol: "AAPL", exchange: "NASDAQ" };
    const at = Date.parse("2026-11-20T22:00:00Z");
    setSystemTime(at + 3000);
    const tick = (postMarketPrice: number, offset: number) => quote("AAPL", 190, {
      postMarketPrice, previousClose: 189, lastUpdated: at + offset, dataSource: "live", delivery: "stream",
    });
    try {
      const financials = createTestFinancials({ quote: { ...tick(191, 0), marketState: "POST" }, profile: { sector: "Technology" } });
      coordinator.primeCachedFinancials([{ instrument, financials }]);
      const held = coordinator.getQuoteEntry(instrument);
      coordinator.subscribeQuotes([{ instrument, priority: { visible: true } }]);
      const key = buildQuoteKey(instrument);
      const follow = coordinator.followStreamFrames([key], () => {});
      emitQuote(instrument, tick(210, 2000));
      emitQuote(instrument, tick(230, -2000));
      emitQuote(instrument, tick(192, -1000));
      clock.advance(100);
      expect(coordinator.getQuoteEntry(instrument)).toBe(held);
      expect(follow.take().get(key)).toMatchObject([{ quote: null, range: { high: { price: 210 }, low: { price: 210 }, last: 210 } }]);
    } finally {
      coordinator.destroy();
      setSystemTime();
    }
  });

  test("unrelated retained prints stay out of another listing's frame range", () => {
    const { coordinator, clock, emitQuote } = createFramedCoordinator();
    const instrument = { symbol: "000001", exchange: "SSE" };
    const now = Date.now();
    const tick = (exchangeName: string, price: number, age: number) => quote(instrument.symbol, price, {
      exchangeName, currency: "CNY", lastUpdated: now - age, delivery: "stream", marketState: "REGULAR",
    });
    try {
      const financials = createTestFinancials({ quote: tick("SSE", 3200, 1000), profile: { sector: "Finance" } });
      coordinator.primeCachedFinancials([{ instrument, financials }]);
      const held = coordinator.getQuoteEntry(instrument);
      coordinator.subscribeQuotes([{ instrument, priority: { visible: true } }]);
      const key = buildQuoteKey(instrument);
      const follow = coordinator.followStreamTicks([key], () => {});
      emitQuote(instrument, tick("HKEX", 5000, 3000));
      emitQuote(instrument, tick("SSE", 3500, 100));
      emitQuote(instrument, tick("SSE", 3200, 0));
      emitQuote(instrument, tick("SZSE", 3100, 2000));
      clock.advance(100);
      const range = follow.take().get(key);
      expect(range).toMatchObject({ high: { price: 3500 }, low: { price: 3200 }, last: 3200, quote: { exchangeName: "SSE" } });
      expect(range?.others?.length ?? 0).toBe(0);
      expect(coordinator.getQuoteEntry(instrument)).toBe(held);
      emitQuote(instrument, tick("SSE", 3550, 3000));
      emitQuote(instrument, tick("SZSE", 3100, 2000));
      clock.advance(100);
      expect(follow.take().size).toBe(0);
    } finally {
      coordinator.destroy();
    }
  });

  test.each(["overnight", "snapshot"])("an older print cannot relabel the retained %s price or replay its range", async (source) => {
    const clock = createManualFrameDriver(100);
    const { provider, emitQuote } = createProvider();
    const instrument = { symbol: "000001", exchange: "SSE" };
    const now = Date.now();
    const tick = (exchangeName: string, price: number, age: number) => quote(instrument.symbol, price, {
      providerId: "test-provider", exchangeName, currency: "CNY", lastUpdated: now - age, delivery: "stream", dataSource: "live",
      ...(source === "overnight" ? { overnightPrice: price, overnightPriceKind: "trade" } : { marketState: "REGULAR" }),
    });
    const newer = tick("SZSE", 3550, 0);
    const coordinator = new MarketDataCoordinator({
      ...provider, getTickerFinancials: async () => createTestFinancials({ quote: newer }),
    }, { frames: new DataFrameScheduler(clock.driver) });
    try {
      if (source === "snapshot") await coordinator.loadSnapshot(instrument);
      coordinator.subscribeQuotes([{ instrument, priority: { visible: true } }]);
      const follow = coordinator.followStreamTicks([buildQuoteKey(instrument)], () => {});
      if (source === "overnight") {
        // Resolution shows the requested exchange, but the original print still names SZSE.
        emitQuote(instrument, { ...newer, listingExchangeName: "SSE" });
        clock.advance(100);
        expect(coordinator.getQuoteEntry(instrument).data?.exchangeName).toBe("SSE");
      }
      const older = tick("SSE", 3200, 1000);
      emitQuote(instrument, source === "snapshot" ? quoteServedFromSavedCopy(older, now - 1000) : older);
      clock.advance(100);
      const stored = coordinator.getQuoteEntry(instrument).data!;
      expect(oldestSavedCopyAt([stored])).toBeNull();
      const retained = originalTickListing(stored);
      expect(retained.price).toBe(3550);
      expect(alertQuoteError(instrument, retained)).toBe("Wrong venue: SZSE");
      emitQuote(instrument, tick("SSE", 3200, 900));
      emitQuote(instrument, tick("SSE", 3550, 800));
      clock.advance(100);
      expect(follow.take().size).toBe(0);
    } finally {
      coordinator.destroy();
    }
  });

  test("applies a tick stamped slightly ahead of the local clock", async () => {
    const { provider, emitQuote } = createProvider();
    const coordinator = new MarketDataCoordinator(provider);
    const aapl = { symbol: "AAPL", exchange: "NASDAQ" };
    coordinator.subscribeQuotes([{ instrument: aapl }]);

    emitQuote(aapl, quote("AAPL", 123, { lastUpdated: Date.now() + 300, dataSource: "live", delivery: "stream" }));
    await flushCoordinator();

    expect(coordinator.getQuoteEntry(aapl).data?.price).toBe(123);
  });

  test("a request that resolves after a newer streamed tick keeps the streamed quote", async () => {
    const now = Date.now();
    let resolveRest: ((quote: Quote) => void) | null = null;
    let onQuote: ((target: QuoteSubscriptionTarget, quote: Quote) => void) | null = null;
    const provider = createTestDataProvider({
      id: "test-provider",
      getQuote: () => new Promise<Quote>((resolve) => { resolveRest = resolve; }),
      subscribeQuotes: (_targets, handler) => {
        onQuote = handler;
        return () => {};
      },
    });
    const coordinator = new MarketDataCoordinator(provider);
    const aapl = { symbol: "AAPL", exchange: "NASDAQ" };
    coordinator.subscribeQuotes([{ instrument: aapl }]);

    const loading = coordinator.loadQuote(aapl, { forceRefresh: true });
    onQuote!(aapl, quote("AAPL", 101, { lastUpdated: now - 1_000, dataSource: "live", delivery: "stream" }));
    await flushCoordinator();
    resolveRest!(quote("AAPL", 99, { lastUpdated: now - 20_000, dataSource: "live" }));
    const entry = await loading;

    expect(entry.data?.price).toBe(101);
    expect(entry.phase).toBe("ready");
    expect(coordinator.getQuoteEntry(aapl).data?.price).toBe(101);
  });

  test("applies repeated stream quotes that refresh quote freshness", async () => {
    const realDateNow = Date.now;
    const { provider, emitQuote } = createProvider();
    const coordinator = new MarketDataCoordinator(provider);
    const aapl = { symbol: "AAPL", exchange: "NASDAQ" };
    let calls = 0;

    const firstTimestamp = 1_700_000_000_000;
    try {
      coordinator.subscribeKeys([buildQuoteKey(aapl)], () => { calls += 1; });
      coordinator.subscribeQuotes([{ instrument: aapl, priority: { visible: true } }]);

      Date.now = () => firstTimestamp;
      emitQuote({ symbol: "AAPL", exchange: "NASDAQ" }, quote("AAPL", 100, { lastUpdated: firstTimestamp }));
      await flushCoordinator();

      Date.now = () => firstTimestamp + 10_000;
      emitQuote({ symbol: "AAPL", exchange: "NASDAQ" }, quote("AAPL", 100, { lastUpdated: firstTimestamp + 10_000 }));
      await flushCoordinator();

      expect(calls).toBe(2);
      expect(coordinator.getQuoteEntry(aapl).data?.lastUpdated).toBe(firstTimestamp + 10_000);
      expect(coordinator.getQuoteEntry(aapl).data?.receivedAt).toBe(firstTimestamp + 10_000);

      Date.now = () => firstTimestamp + 20_000;
      emitQuote({ symbol: "AAPL", exchange: "NASDAQ" }, quote("AAPL", 101, { lastUpdated: firstTimestamp + 10_000 }));
      await flushCoordinator();

      expect(calls).toBe(3);
      expect(coordinator.getQuoteEntry(aapl).data?.price).toBe(101);
      expect(coordinator.getQuoteEntry(aapl).data?.lastUpdated).toBe(firstTimestamp + 10_000);
      expect(coordinator.getQuoteEntry(aapl).data?.receivedAt).toBe(firstTimestamp + 20_000);
    } finally {
      Date.now = realDateNow;
    }
  });

  test("the first stream tick replaces a saved quote even when the price and timestamp are unchanged", async () => {
    const previous = setSavedCopyStore(new MemoryResourceStore());
    const first = createProvider();
    const next = createProvider();
    const initial = new MarketDataCoordinator(first.provider);
    const reopened = new MarketDataCoordinator(next.provider);
    const instrument = { symbol: "AAPL", exchange: "NASDAQ" };
    const tick = quote("AAPL", 100, { lastUpdated: Date.now(), dataSource: "live", delivery: "stream" });
    try {
      initial.subscribeQuotes([{ instrument }]);
      first.emitQuote(instrument, tick);
      await flushCoordinator();
      expect(reopened.getQuoteEntry(instrument).savedCopyAt).toBeNumber();
      reopened.subscribeQuotes([{ instrument }]);
      next.emitQuote(instrument, tick);
      await flushCoordinator();
      expect(reopened.getQuoteEntry(instrument).data?.price).toBe(100);
      expect(reopened.getQuoteEntry(instrument).savedCopyAt).toBeUndefined();
    } finally {
      initial.destroy();
      reopened.destroy();
      setSavedCopyStore(previous);
    }
  });

  test("a saved quote is awaiting its refresh until a load of it has failed", async () => {
    const previous = setSavedCopyStore(new MemoryResourceStore());
    const first = createProvider();
    const initial = new MarketDataCoordinator(first.provider);
    let failure: Error | null = Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
    const reopened = new MarketDataCoordinator(createTestDataProvider({
      id: "test-provider",
      getQuote: async () => {
        if (failure) throw failure;
        return createTestQuote({ symbol: "AAPL", price: 101, lastUpdated: Date.now() });
      },
    }));
    const instrument = { symbol: "AAPL", exchange: "NASDAQ" };
    const shown = () => [reopened.getTickerFinancialsSync(instrument)?.quote];
    try {
      initial.subscribeQuotes([{ instrument }]);
      first.emitQuote(instrument, quote("AAPL", 100, { lastUpdated: Date.now(), dataSource: "live", delivery: "stream" }));
      await flushCoordinator();
      expect(oldestSavedCopyAt(shown())).toBeNumber();
      expect(savedCopiesRefreshing(shown())).toBe(true);
      const loading = reopened.loadQuote(instrument, { forceRefresh: true });
      expect(savedCopiesRefreshing(shown())).toBe(true);
      await loading;
      expect(oldestSavedCopyAt(shown())).toBeNumber();
      expect(savedCopiesRefreshing(shown())).toBe(false);
      // Asking again does not take the failure back until an answer comes.
      const again = reopened.loadQuote(instrument, { forceRefresh: true });
      expect(savedCopiesRefreshing(shown())).toBe(false);
      await again;
      failure = null;
      await reopened.loadQuote(instrument, { forceRefresh: true });
      expect(oldestSavedCopyAt(shown())).toBeNull();
    } finally {
      initial.destroy();
      reopened.destroy();
      setSavedCopyStore(previous);
    }
  });

  test("a saved quote no pane, snapshot or tick refreshes is asked for on its own, and says whether that worked", async () => {
    const previous = setSavedCopyStore(new MemoryResourceStore());
    const listing = (symbol: string) => ({ symbol, exchange: "NASDAQ" });
    const saved = ["AAPL", "MSFT", "NVDA"];
    const seed = createProvider();
    const initial = new MarketDataCoordinator(seed.provider);
    const lastUpdated = Date.now() - 60_000;
    const print = (symbol: string) => quote(symbol, 100, { lastUpdated, dataSource: "live", delivery: "stream" });
    let online = false;
    const asked: string[][] = [];
    const reopened = new MarketDataCoordinator(createTestDataProvider({
      id: "test-provider",
      // The snapshot answers from a cache with the print the saved copy holds: that is no refresh of it.
      getTickerFinancials: async (symbol) => createTestFinancials({ quote: print(symbol) }),
      getQuotesBatch: async (targets) => {
        asked.push(targets.map((target) => target.symbol));
        return targets.map((target) => online
          ? { target, quote: print(target.symbol) }
          : { target, quote: null, error: Object.assign(new Error("Unable to connect."), { code: "ConnectionRefused" }) });
      },
    }), { savedQuoteWaitMs: 200 });
    const shown = (symbols = saved) => symbols.map((symbol) => reopened.getTickerFinancialsSync(listing(symbol))?.quote);
    const settled = async (done: () => boolean) => {
      for (let turn = 0; turn < 200 && !done(); turn++) await new Promise((resolve) => setTimeout(resolve, 5));
    };
    try {
      initial.subscribeQuotes(saved.map((symbol) => ({ instrument: listing(symbol) })));
      for (const symbol of saved) seed.emitQuote(listing(symbol), print(symbol));
      await flushCoordinator();
      // Two rows of the watchlist on screen; NVDA was read once and is shown nowhere.
      reopened.subscribeKeys([buildQuoteKey(listing("AAPL")), buildQuoteKey(listing("MSFT"))], () => {});
      expect(oldestSavedCopyAt(shown())).toBeNumber();
      expect(savedCopiesRefreshing(shown())).toBe(true);
      await reopened.loadSnapshot(listing("AAPL"));
      expect(savedCopiesRefreshing(shown())).toBe(true);
      await settled(() => !savedCopiesRefreshing(shown(["AAPL", "MSFT"])));
      expect(asked).toEqual([["AAPL", "MSFT"]]);
      expect(savedCopiesRefreshing(shown(["AAPL"]))).toBe(false);
      expect(savedCopiesRefreshing(shown(["MSFT"]))).toBe(false);
      // A failure is left to its pane's own schedule and to the outage sweep.
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(asked).toHaveLength(1);
      online = true;
      reopened.reloadAfterOutage();
      await settled(() => oldestSavedCopyAt(shown(["AAPL", "MSFT"])) == null);
      expect(oldestSavedCopyAt(shown(["AAPL", "MSFT"]))).toBeNull();
    } finally {
      initial.destroy();
      reopened.destroy();
      setSavedCopyStore(previous);
    }
  });

  test("advances receipt freshness for an identical live stream heartbeat", async () => {
    const realDateNow = Date.now;
    const { provider, emitQuote } = createProvider();
    const coordinator = new MarketDataCoordinator(provider);
    const option = { symbol: "AAPL260731C00110000", exchange: "OPTIONS" };
    const firstTimestamp = 1_800_000_000_000;
    let calls = 0;

    try {
      coordinator.subscribeKeys([buildQuoteKey(option)], () => { calls += 1; });
      coordinator.subscribeQuotes([{ instrument: option, priority: { visible: true } }]);

      Date.now = () => firstTimestamp;
      const heartbeat = quote(option.symbol, 2.5, {
        lastUpdated: firstTimestamp,
        bid: 2.4,
        ask: 2.6,
        mark: 2.5,
        dataSource: "live",
        delivery: "stream",
        stale: false,
      });
      emitQuote(option, heartbeat);
      await flushCoordinator();

      Date.now = () => firstTimestamp + 60_000;
      emitQuote(option, heartbeat);
      await flushCoordinator();

      expect(calls).toBe(2);
      expect(coordinator.getQuoteEntry(option).data).toMatchObject({
        lastUpdated: firstTimestamp,
        receivedAt: firstTimestamp + 60_000,
      });
    } finally {
      Date.now = realDateNow;
    }
  });

  test("holds a tick that only restamps the quote within its minute until the next receipt refresh", async () => {
    const realDateNow = Date.now;
    const { provider, emitQuote } = createProvider();
    const coordinator = new MarketDataCoordinator(provider);
    const nvda = { symbol: "NVDA", exchange: "NASDAQ" };
    // Refresh the receipt just before the minute turns. The next bar arrives 100 ms later.
    const first = Date.parse("2026-09-14T18:00:53.900Z");
    const tick = (stamp: number) => quote("NVDA", 173.73, { lastUpdated: stamp, bid: 173.7, ask: 173.8, dataSource: "live", delivery: "stream" });
    let calls = 0;

    try {
      coordinator.subscribeKeys([buildQuoteKey(nvda)], () => { calls += 1; });
      coordinator.subscribeQuotes([{ instrument: nvda, priority: { visible: true } }]);

      Date.now = () => first;
      emitQuote(nvda, tick(first));
      await flushCoordinator();
      expect(calls).toBe(1);

      for (const offset of [200, 1_000, 3_500]) {
        Date.now = () => first + offset;
        emitQuote(nvda, tick(first + offset));
        await flushCoordinator();
      }
      expect(calls).toBe(1);
      expect(coordinator.getQuoteEntry(nvda).data).toMatchObject({ lastUpdated: first, receivedAt: first });

      // The receipt refresh stores it, with the stamp it carries.
      Date.now = () => first + 6_000;
      emitQuote(nvda, tick(first + 6_000));
      await flushCoordinator();
      expect(calls).toBe(2);
      expect(coordinator.getQuoteEntry(nvda).data).toMatchObject({ lastUpdated: first + 6_000, receivedAt: first + 6_000 });

      // A stamp in the next minute opens a bar, moves the as-of clock: stored at once, and so is any other change.
      Date.now = () => first + 6_100;
      emitQuote(nvda, tick(first + 6_100));
      await flushCoordinator();
      expect(calls).toBe(3);
      expect(coordinator.getQuoteEntry(nvda).data).toMatchObject({ lastUpdated: first + 6_100, receivedAt: first + 6_100 });
      Date.now = () => first + 6_200;
      emitQuote(nvda, { ...tick(first + 6_200), bid: 173.71 });
      await flushCoordinator();
      expect(calls).toBe(4);
      expect(coordinator.getQuoteEntry(nvda).data).toMatchObject({ lastUpdated: first + 6_200, bid: 173.71 });
    } finally {
      Date.now = realDateNow;
    }
  });

  test("does not refresh receipt time from an explicitly stale polled quote", async () => {
    const realDateNow = Date.now;
    const { provider, emitQuote } = createProvider();
    const coordinator = new MarketDataCoordinator(provider);
    const option = { symbol: "AAPL260731C00110000", exchange: "OPTIONS" };
    const firstTimestamp = 1_800_000_000_000;
    try {
      coordinator.subscribeQuotes([{ instrument: option, priority: { visible: true } }]);

      Date.now = () => firstTimestamp;
      emitQuote(
        option,
        quote(option.symbol, 2.5, {
          lastUpdated: firstTimestamp,
          dataSource: "live",
          delivery: "stream",
          stale: false,
        }),
      );
      await flushCoordinator();

      expect(coordinator.getQuoteEntry(option).data).toMatchObject({
        delivery: "stream",
        stale: false,
        receivedAt: firstTimestamp,
      });

      Date.now = () => firstTimestamp + 10_000;
      emitQuote(
        option,
        quote(option.symbol, 2.5, {
          lastUpdated: firstTimestamp,
          dataSource: "live",
          delivery: "poll",
          stale: true,
        }),
      );
      await flushCoordinator();

      const entry = coordinator.getQuoteEntry(option);
      expect(entry.data).toBe(entry.lastGoodData);
      expect(entry.data).toMatchObject({
        price: 2.5,
        lastUpdated: firstTimestamp,
        delivery: "stream",
        stale: false,
        receivedAt: firstTimestamp,
      });
    } finally {
      Date.now = realDateNow;
    }
  });
});

test.each([
  ["OPTIONS", "absent", undefined], ["OPTIONS", "true", true],
  ["ARCA", "absent", undefined], ["ARCA", "true", true],
] as const)("a cold load keeps a verified SPY option close on %s (stale %s)", async (exchange, _flag, stale) => {
  const printed = Date.parse("2026-12-04T21:15:00Z");
  const instrument = { symbol: "SPY261218C00600000", exchange };
  const quote = createTestQuote({
    symbol: instrument.symbol, exchangeName: instrument.exchange, instrumentType: "OPTION", price: 12.5,
    marketState: "CLOSED", lastUpdated: printed, bidAskTime: printed, stale,
  });
  const coordinator = new MarketDataCoordinator(createTestDataProvider({ getQuote: async () => quote }));
  try {
    setSystemTime(printed + 60_000);
    const loaded = await coordinator.loadQuote(instrument);
    expect(loaded.data).toMatchObject({ price: 12.5, lastUpdated: printed });
    expect(coordinator.getQuoteEntry(instrument).data?.price).toBe(12.5);
    expect(isQuoteStaleForCurrentSession(loaded.data)).toBe(false);
    if (!stale) expect(loaded.data?.stale).toBeUndefined();
    expect(quoteBooks(loaded)).toBeUndefined();
  } finally {
    coordinator.destroy();
    setSystemTime();
  }
});

describe("an overnight price the source takes back", () => {
  const xlk = { symbol: "XLK", exchange: "ARCA" };
  const { overnight, overnightMark, weekend } = sessionQuotes("XLK", { providerId: "gloomberb-cloud", dataSource: "live" });
  const at = (minute: number) => Date.parse("2026-10-12T00:30:00Z") + minute * 60_000;
  /** Nothing traded, and the bid and ask are close: priced between them. */
  const midpoint = (minute: number, price = 198.95): Quote => ({ ...overnightMark, price, change: price - 197.78, overnightPrice: price, mark: price,
    bid: price - 0.05, ask: price + 0.05, bidAskTime: at(minute), lastUpdated: at(minute) });
  /** Nothing traded, and the bid and ask are far apart: priced at Friday's last trade, with no overnight price or mark. */
  const unpriced = (minute: number): Quote => ({ ...weekend, bid: 150, ask: 260, bidAskTime: at(minute) });
  const trade: Quote = { ...overnight, mark: 198.95, bidAskTime: at(1), lastUpdated: at(1), lastTradeTime: at(1) };

  const withdrawal = (minute: number): Quote => ({ ...unpriced(minute), stale: true });
  const first = midpoint(1, 201);
  // A late observation can still describe an older book.
  const delayed = { ...midpoint(2, 240), lastUpdated: at(4) };
  const newer = midpoint(4, 199);

  const snapshot = createTestFinancials({
    profile: { sector: "Technology" }, quote: delayed,
    quoteContributions: { "gloomberb-cloud": { ...delayed, providerId: "gloomberb-cloud" } },
  });

  function overnightStream(transport: "coordinator" | "desktop", answer: () => Quote = () => delayed, follow = true) {
    const clock = createManualFrameDriver(100);
    let emit!: (quote: Quote, ticks?: StreamTickRange) => void;
    const coordinator = new MarketDataCoordinator(createTestDataProvider({
      getQuote: async () => answer(),
      getTickerFinancials: async () => {
        const quote = answer();
        return quote === delayed ? snapshot : createTestFinancials({ quote });
      },
      getQuotesBatch: async targets => targets.map(target => ({ target, quote: delayed })),
      getTickerFinancialsBatch: async targets => targets.map(target => ({ target, financials: snapshot })),
      subscribeQuotes: ([target], onQuote) => {
        emit = (quote, ticks) => onQuote(target!, quote, ticks);
        return () => {};
      },
    }), { frames: new DataFrameScheduler(clock.driver) });
    const key = buildQuoteKey(xlk);
    const stream = (quote: Quote): Quote => quote.delivery === "stream" ? quote
      : { ...quote, delivery: "stream", receivedAt: Date.now() };
    const batch = new QuoteEventBatcher(message => {
      const { events } = unpackQuoteEvents(JSON.parse(JSON.stringify(message)));
      for (const { quote, ticks } of events as { quote: Quote; ticks?: unknown }[]) {
        emit(quote, readStreamTickRange(ticks, quote));
      }
    });
    setSystemTime(at(0));
    const frames = follow ? coordinator.followStreamFrames([key], () => {}) : null;
    coordinator.subscribeQuotes([{ instrument: xlk }]);
    function drain(...groups: readonly (readonly Quote[])[]) {
      for (const group of groups) {
        if (group.length === 0) clock.advance(2000);
        for (const quote of group) {
          if (transport === "desktop") batch.push({ target: xlk, quote: stream(quote) });
          else emit(stream(quote));
        }
        batch.flush();
      }
      clock.advance(2000);
      return frames?.take().get(key) ?? [];
    }
    function dispose() {
      batch.dispose();
      coordinator.destroy();
      setSystemTime();
    }
    return { coordinator, emit, drain, dispose };
  }

  const wrong = { ...midpoint(4, 150), symbol: "XLF", providerId: "other" };
  const other = (minute: number, price = 200) => ({ ...midpoint(minute, price), providerId: "other" });
  const execution = { ...trade, bidAskTime: at(2), lastUpdated: at(2), lastTradeTime: at(2) };
  const late = { ...midpoint(2.5, 240), lastUpdated: at(4) };

  function timedBook(print: Quote, enriched: boolean) {
    const source = { ...print, providerId: "gloomberb-cloud", bid: undefined, ask: undefined,
      delivery: "stream" as const, receivedAt: at(4) };
    const display = { ...other(4), lastUpdated: source.lastUpdated - 1_000, stale: source.stale };
    const quoteContributions = { [source.providerId]: source, ...(enriched ? { other: display } : {}) };
    const quote = resolveCanonicalQuote(quoteContributions, at(4)).quote!;
    expect(quote.providerId).toBe(source.providerId);
    if (enriched) expect(quote).toMatchObject({ bid: display.bid, ask: display.ask, bidAskTime: at(4) });
    else expect(quote.bidAskTime).toBe(source.bidAskTime);
    return { quote, quoteContributions };
  }

  const observedLater = { ...first, lastUpdated: at(4) };
  const recovery = midpoint(3.5, 199);
  function cutoff(coordinator: MarketDataCoordinator) {
    return midpointCutoff(quoteBooks(coordinator.getQuoteEntry(xlk)), first);
  }

  test.each(["dispatch", "application"] as const)("a carried range keeps only fresh books on expiry at %s", stage => {
    const { coordinator, emit, drain, dispose } = overnightStream("coordinator");
    try {
      const now = at(4);
      setSystemTime(now);
      drain([withdrawal(3)]);
      const fresh = { ...newer, delivery: "stream" as const, receivedAt: now };
      const expired = { ...other(4, 250), delivery: "stream" as const, receivedAt: now - 89_000 };
      const ticks = foldStreamTick(foldStreamTick(null, fresh), expired)!;
      expect(ticks.others?.length).toBe(1);
      if (stage === "dispatch") setSystemTime(now + 2_000);
      emit(expired, readStreamTickRange(JSON.parse(JSON.stringify(ticks)), expired));
      setSystemTime(now + 2_000);
      expect(drain()).toMatchObject([{ quote: { price: 199 } }]);
      expect(coordinator.getQuoteEntry(xlk).data?.price).toBe(199);
      // Only the recovered book advances. The expired one cannot set a cutoff.
      expect(drain([midpoint(3.5, 240)])).toEqual([]);
      expect(drain([other(3, 205)])).toMatchObject([{ quote: { price: 205 } }]);
    } finally {
      dispose();
    }
  });

  test.each(["midpoint", "withdrawal"])("a cached %s keeps its source book time after JSON", kind => {
    const { coordinator, drain, dispose } = overnightStream("coordinator");
    try {
      setSystemTime(at(4));
      const withdrawn = kind === "withdrawal";
      const book = timedBook(withdrawn ? withdrawal(3) : observedLater, true);
      // A snapshot can carry the source time only on its contribution.
      const financials = createTestFinancials(JSON.parse(JSON.stringify(book)));
      delete financials.quote?.provenance?.priceBookTime;
      coordinator.primeCachedFinancials([{ instrument: xlk, financials }]);
      expect(cutoff(coordinator)).toEqual({ bookTime: at(withdrawn ? 3 : 1), withdrawn });
      if (!withdrawn) drain([withdrawal(3)]);
      expect(drain([delayed])).toEqual([]);
      expect(drain([recovery])).toMatchObject([{ quote: { price: 199 } }]);
    } finally {
      dispose();
    }
  });

  for (const [name, removed] of [["explicit", withdrawal(3)], ["implicit", unpriced(3)]] as const) {
    test.each(["prime", "snapshot", "batch", "follow-up"] as const)(
      `an ${name} withdrawal in snapshot contributions blocks a delayed snapshot after %s`, async route => {
        const displayed = other(2);
        const mixed = createTestFinancials(JSON.parse(JSON.stringify({
          quote: displayed,
          quoteContributions: { other: displayed, "gloomberb-cloud": removed },
        })));
        let answer = route === "snapshot" ? mixed : snapshot;
        const coordinator = new MarketDataCoordinator(createTestDataProvider({
          getTickerFinancials: async () => answer,
          getTickerFinancialsBatch: async targets => targets.map(target => ({
            target, financials: mixed, followUp: route === "follow-up" ? "refresh" : undefined,
          })),
        }));
        try {
          setSystemTime(at(4));
          if (route === "prime") coordinator.primeCachedFinancials([{ instrument: xlk, financials: mixed }]);
          else if (route === "snapshot") await coordinator.loadSnapshot(xlk, { forceRefresh: true });
          else await coordinator.loadSnapshotsBatch([xlk], { forceRefresh: true });
          expect(cutoff(coordinator)).toEqual({ bookTime: at(3), withdrawn: true });
          expect(coordinator.getQuoteEntry(xlk).data?.price).toBe(displayed.price);
          answer = snapshot;
          await coordinator.loadSnapshot(xlk, { forceRefresh: true });
          expect(coordinator.getQuoteEntry(xlk).data?.price).toBe(displayed.price);
          expect(coordinator.getTickerFinancialsSync(xlk)?.quote?.price).toBe(displayed.price);
          expect(coordinator.getSnapshotEntry(xlk).data?.quote).toBeUndefined();
          expect(cutoff(coordinator)).toEqual({ bookTime: at(3), withdrawn: true });
          answer = createTestFinancials({ quote: newer });
          await coordinator.loadSnapshot(xlk, { forceRefresh: true });
          expect(coordinator.getQuoteEntry(xlk).data?.price).toBe(199);
        } finally {
          coordinator.destroy();
          setSystemTime();
        }
      });
  }

  test("desktop flushes one withdrawal per book and keeps the original event", () => {
    const sent: unknown[] = [];
    const batch = new QuoteEventBatcher(message => sent.push(...unpackQuoteEvents(message).events));
    const event = (quote: Quote) => ({ kind: "quote", target: xlk, quote });
    const a = event(withdrawal(3));
    const b = event({ ...withdrawal(3), providerId: "other" });
    try {
      setSystemTime(at(4));
      for (const item of [event(first), event(other(1)), a, b, event(withdrawal(2)), event(delayed)]) batch.push(item);
      batch.flush();
      expect(sent.slice(1)).toEqual([a, b]);
      sent.length = 0;
      for (const item of [a, b, event(newer)]) batch.push(item);
      batch.flush();
      expect(sent).toEqual([event(newer), b]);
      sent.length = 0;
      for (const item of [a, b, a]) batch.push(item);
      batch.flush();
      expect(sent).toEqual([a, b]);
    } finally {
      batch.dispose();
      setSystemTime();
    }
  });

  for (const transport of ["coordinator", "desktop"] as const) {
    for (const enriched of [false, true]) {
      const display = enriched ? "another feed's bid and ask" : "no bid or ask";

      test(`${transport} orders a midpoint by its source book time with ${display}`, () => {
        const { coordinator, drain, dispose } = overnightStream(transport);
        try {
          setSystemTime(at(4));
          const { quote } = timedBook(observedLater, enriched);
          drain([quote]);
          expect(cutoff(coordinator)).toEqual({ bookTime: at(1), withdrawn: false });
          expect(foldStreamTick(null, quote)?.high.midpointTime).toBe(at(1));
          if (enriched) expect(coordinator.getQuoteEntry(xlk).data).toMatchObject({ bid: other(4).bid, bidAskTime: at(4) });
          expect(drain([withdrawal(3)])).toEqual([]);
          expect(cutoff(coordinator)).toEqual({ bookTime: at(3), withdrawn: true });
          expect(drain([delayed, midpoint(3, 240)])).toEqual([]);
          expect(drain([recovery])).toMatchObject([{ quote: { price: 199 } }]);
          expect(cutoff(coordinator)).toEqual({ bookTime: at(3.5), withdrawn: false });
        } finally {
          dispose();
        }
      });

      test(`${transport} keeps a withdrawal's source book time with ${display}`, () => {
        const { coordinator, drain, dispose } = overnightStream(transport);
        try {
          setSystemTime(at(4));
          drain([first]);
          expect(drain([timedBook(withdrawal(3), enriched).quote])).toEqual([]);
          expect(coordinator.getQuoteEntry(xlk).data?.stale).toBe(true);
          expect(cutoff(coordinator)).toEqual({ bookTime: at(3), withdrawn: true });
          expect(drain([delayed, midpoint(3, 240)])).toEqual([]);
          expect(drain([recovery])).toMatchObject([{ quote: { price: 199 } }]);
        } finally {
          dispose();
        }
      });
    }

    test(`${transport} advances the source book time for an unchanged midpoint within a minute`, () => {
      const { coordinator, drain, dispose } = overnightStream(transport);
      try {
        setSystemTime(at(4));
        const mark = { ...first, bid: undefined, ask: undefined, bidAskTime: undefined };
        drain([mark]);
        drain([{ ...mark, lastUpdated: at(1.5) }]);
        expect(cutoff(coordinator)?.bookTime).toBe(at(1.5));
        expect(drain([withdrawal(1.25)])).toEqual([]);
        expect(coordinator.getQuoteEntry(xlk).data?.price).toBe(first.price);
      } finally {
        dispose();
      }
    });

    test(`${transport} keeps the recovered source book time when a trade ends the range`, () => {
      const { coordinator, drain, dispose } = overnightStream(transport);
      try {
        setSystemTime(at(4));
        drain([withdrawal(3)]);
        const recovered = timedBook({ ...recovery, lastUpdated: at(4) }, true).quote;
        const [frame] = drain([recovered, timedBook(execution, true).quote]);
        expect(frame?.range?.prints?.[0]?.midpointTime).toBe(at(3.5));
        expect(cutoff(coordinator)).toEqual({ bookTime: at(3.5), withdrawn: false });
        expect(drain([midpoint(3.75, 205)])).toMatchObject([{ quote: { price: 205 } }]);
      } finally {
        dispose();
      }
    });

    test(`${transport} keeps a US midpoint when a stale Canadian book arrives`, () => {
      const { coordinator, drain, dispose } = overnightStream(transport);
      try {
        setSystemTime(at(4));
        drain([first]);
        const held = coordinator.getQuoteEntry(xlk).data;
        const canadian = { ...withdrawal(3), listingExchangeName: "TSX" };
        expect(drain([canadian])).toEqual([]);
        const current = coordinator.getQuoteEntry(xlk);
        expect(current.data).toBe(held);
        expect(midpointCutoff(quoteBooks(current), canadian)).toBeUndefined();
        expect(drain([delayed])).toMatchObject([{ quote: { price: 240 } }]);
      } finally {
        dispose();
      }
    });

    test.each([
      ["other venue", { listingExchangeName: "NYSE" }],
      ["other currency", { currency: "CAD" }],
      ["other source unit", { providerPriceDivisor: 100 }],
      ["other trading board", { tradingExchangeName: "TSX" }],
    ] as const)(`${transport} separates midpoint books on the same feed (%s)`, (_name, fields) => {
      const { coordinator, drain, dispose } = overnightStream(transport);
      try {
        setSystemTime(at(4));
        drain([first]);
        const held = coordinator.getQuoteEntry(xlk).data;
        expect(drain([{ ...withdrawal(3), ...fields }])).toEqual([]);
        expect(coordinator.getQuoteEntry(xlk).data).toBe(held);
        expect(drain([{ ...delayed, ...fields }])).toEqual([]);
        expect(drain([delayed])).toMatchObject([{ quote: { price: 240 } }]);
        drain([withdrawal(3)]);
        expect(coordinator.getQuoteEntry(xlk).data?.stale).toBe(true);
      } finally {
        dispose();
      }
    });

    test.each(["before", "after"] as const)(`${transport} matches the original book when enriched %s transport`, stage => {
      const { coordinator, drain, dispose } = overnightStream(transport);
      try {
        setSystemTime(at(4));
        const print: Quote = { ...first, exchangeName: "NYSE", delivery: "stream", receivedAt: Date.now() };
        drain([stage === "before" ? resolveCoordinatorQuote(null, print).quote : print]);
        const held = coordinator.getQuoteEntry(xlk).data!;
        expect(held.exchangeName).toBe("ARCA");
        expect(originalTickListing(held).exchangeName).toBe("NYSE");
        drain([{ ...withdrawal(3), exchangeName: "ARCA" }]);
        expect(coordinator.getQuoteEntry(xlk).data).toBe(held);
        drain([{ ...withdrawal(3), exchangeName: "NYSE" }]);
        expect(coordinator.getQuoteEntry(xlk).data?.stale).toBe(true);
        expect(drain([{ ...delayed, exchangeName: "NYSE" }])).toEqual([]);
      } finally {
        dispose();
      }
    });

    test.each([
      ["before a source switch", [[first], [], [unpriced(3)], [], [other(3.5)]]],
      ["after a source switch", [[first], [], [other(3.5)], [], [unpriced(3)]]],
      ["inside one batch", [[first, unpriced(3), other(3.5), delayed]]],
      ["between batches", [[first, unpriced(3)], [other(3.5), delayed]]],
      ["after a stale last trade", [[first], [], [{ ...unpriced(3), lastUpdated: Date.parse("2026-10-07T19:00:00Z") }], [], [other(3.5)]]],
      ["after another withdrawal", [[unpriced(1)], [], [unpriced(3)], [], [other(3.5)]]],
    ] as const)(`${transport} records an implicit withdrawal %s`, (_name, groups) => {
      const { coordinator, drain, dispose } = overnightStream(transport);
      try {
        setSystemTime(at(4));
        const frames = drain(...groups);
        expect(drain([delayed])).toEqual([]);
        expect(coordinator.getQuoteEntry(xlk).data?.price).toBe(200);
        expect(cutoff(coordinator)).toEqual({ bookTime: at(3), withdrawn: true });
        expect(frames.every(frame => frame.quote?.price === 201 || frame.quote?.price === 200)).toBe(true);
        expect(drain([midpoint(3, 240)])).toEqual([]);
        expect(drain([newer])).toMatchObject([{ quote: { price: 199 } }]);
      } finally {
        dispose();
      }
    });

    test.each(["REGULAR", "CLOSED"] as const)(`${transport} keeps a regular quote with a book out of withdrawal ordering (%s)`, marketState => {
      const { coordinator, drain, dispose } = overnightStream(transport);
      try {
        const { regular } = sessionQuotes("XLK", { providerId: "gloomberb-cloud", dataSource: "live" });
        setSystemTime(regular.lastUpdated);
        expect(drain([{ ...regular, marketState, bid: 198, ask: 200, bidAskTime: regular.lastUpdated }]))
          .toMatchObject([{ quote: { price: regular.price } }]);
        expect(cutoff(coordinator)).toBeUndefined();
      } finally {
        dispose();
      }
    });

    test(`${transport} requires a valid source book time for a withdrawal`, () => {
      const { coordinator, drain, dispose } = overnightStream(transport);
      try {
        setSystemTime(at(4));
        for (const bidAskTime of [undefined, Number.NaN, 0, -1, Number.MAX_VALUE, at(100)]) {
          drain([{ ...withdrawal(3), bidAskTime }]);
          expect(cutoff(coordinator)).toBeUndefined();
        }
        expect(drain([first])).toMatchObject([{ quote: { price: first.price } }]);
      } finally {
        dispose();
      }
    });

    test.each([
      ["switch after a midpoint", [[first, withdrawal(3), other(2)]], 200],
      ["switch after a withdrawal", [[withdrawal(3), other(2)]], 200],
      ["recovery followed by a switch", [[withdrawal(3), newer, other(2)]], 200],
      ["recovery followed by a trade", [[withdrawal(3), newer, execution]], execution.price],
      ["withdrawn sibling", [[first, other(1), withdrawal(3), other(2), delayed]], 200],
      ["older active book", [[first, other(1), withdrawal(3), other(0.5, 245)]], 200],
      ["withdrawal after a switch", [[other(1), withdrawal(3)]], 200],
      ["different delivery from one provider", [[withdrawal(3), { ...midpoint(2, 200), dataSource: "delayed" }]], 200],
      ["trade from a different source", [[{ ...execution, providerId: "other" }, withdrawal(3)]], execution.price],
      ["unrelated symbol", [[withdrawal(3), { ...midpoint(2, 200), symbol: "XLF" }]], 200],
      ["withdrawal after an execution", [[execution, withdrawal(3), late]], execution.price],
      ["separate desktop messages", [[first, other(1)], [withdrawal(3)], [other(2), delayed]], 200],
      ["source change after an empty withdrawal", [[withdrawal(3)], [], [other(2)]], 200],
      ["execution after an empty withdrawal", [[withdrawal(3)], [], [execution]], execution.price],
      ["withdrawal with another source held", [[other(1)], [], [withdrawal(3)]], 200],
      ["withdrawal with an execution held", [[execution], [], [withdrawal(3)]], execution.price],
    ] as const)(`${transport} preserves independent books (%s)`, (_name, groups, price) => {
      const { coordinator, drain, dispose } = overnightStream(transport);
      try {
        setSystemTime(at(4));
        const frames = drain(...groups);
        const held = coordinator.getQuoteEntry(xlk).data;
        expect(held?.price).toBe(price);
        expect(held?.stale).not.toBe(true);
        const highs = frames.flatMap(({ range }) => range ? [range, ...(range.others ?? [])].map(part => part.high.price) : []);
        expect(highs.every(value => value < 220)).toBe(true);
        expect(drain([late])).toEqual([]);
        expect(coordinator.getQuoteEntry(xlk).data).toBe(held);
        expect(drain([delayed, newer])).toMatchObject([{ quote: { price: 199 }, range: null }]);
        expect(coordinator.getQuoteEntry(xlk).data?.price).toBe(199);
      } finally {
        dispose();
      }
    });

    test(`${transport} keeps independent books without an alert follower`, () => {
      const { coordinator, drain, dispose } = overnightStream(transport, undefined, false);
      try {
        setSystemTime(at(4));
        drain([first, other(1), withdrawal(3), other(2)]);
        drain([late]);
        expect(coordinator.getQuoteEntry(xlk).data?.price).toBe(200);
        drain([newer]);
        expect(coordinator.getQuoteEntry(xlk).data?.price).toBe(199);
      } finally {
        dispose();
      }
    });

    test(`${transport} recovers one of two withdrawn books independently`, () => {
      const { coordinator, drain, dispose } = overnightStream(transport);
      try {
        setSystemTime(at(4));
        expect(drain([withdrawal(3), { ...withdrawal(3), providerId: "other" }])).toEqual([]);
        expect(drain([delayed, other(2, 245)])).toEqual([]);
        expect(coordinator.getQuoteEntry(xlk).data).toBeNull();
        drain([newer]);
        expect(drain([other(3, 245)])).toEqual([]);
        expect(coordinator.getQuoteEntry(xlk).data?.price).toBe(199);
        drain([other(4)]);
        expect(coordinator.getQuoteEntry(xlk).data?.price).toBe(200);
      } finally {
        dispose();
      }
    });

    test.each(["prime", "snapshot"] as const)(
      `${transport} records a %s withdrawal without displacing another feed`, async route => {
        const { coordinator, drain, dispose } = overnightStream(transport, () => withdrawal(3));
        try {
          setSystemTime(at(4));
          drain([other(2)]);
          if (route === "prime") coordinator.primeCachedFinancials([{ instrument: xlk, financials: createTestFinancials({ quote: withdrawal(3) }) }]);
          else await coordinator.loadSnapshot(xlk, { forceRefresh: true });
          expect(drain([late])).toEqual([]);
          expect(coordinator.getQuoteEntry(xlk).data?.price).toBe(200);
          expect(coordinator.getTickerFinancialsSync(xlk)?.quote?.price).toBe(200);
        } finally {
          dispose();
        }
      });

    test.each(["request", "snapshot", "prime", "failure"] as const)(
      `${transport} keeps independent books (%s transition)`, async route => {
        let answer: Quote | null = other(2);
        const { coordinator, drain, dispose } = overnightStream(transport, () => {
          if (!answer) throw new Error("Quote unavailable");
          return answer;
        });
        try {
          setSystemTime(at(4));
          drain([withdrawal(3)]);
          if (route === "prime") coordinator.primeCachedFinancials([{ instrument: xlk, financials: createTestFinancials({ quote: answer }) }]);
          else if (route === "snapshot") await coordinator.loadSnapshot(xlk, { forceRefresh: true });
          else await coordinator.loadQuote(xlk, { forceRefresh: true });
          if (route === "failure") {
            answer = null;
            expect((await coordinator.loadQuote(xlk, { forceRefresh: true })).error).toBeTruthy();
          }
          expect(coordinator.getQuoteEntry(xlk).data?.price).toBe(200);
          answer = delayed;
          await coordinator.loadQuote(xlk, { forceRefresh: true });
          expect(coordinator.getQuoteEntry(xlk).data?.price).toBe(200);
          await coordinator.loadSnapshot(xlk, { forceRefresh: true });
          expect(coordinator.getTickerFinancialsSync(xlk)?.quote?.price).toBe(200);
          expect(coordinator.getSnapshotEntry(xlk).data?.quote).toBeUndefined();
          expect(drain([late])).toEqual([]);
        } finally {
          dispose();
        }
      });

    test.each([
      ["stored withdrawal", [[withdrawal(3)], [], [delayed, newer, wrong]]],
      ["switch of source", [[withdrawal(3)], [], [delayed, newer, { ...wrong, symbol: "XLK" }]]],
      ["pending withdrawal", [[withdrawal(3)], [delayed, newer, wrong]]],
      ["pending withdrawal within a desktop batch", [[withdrawal(3), { ...wrong, symbol: "XLE" }, delayed, newer, wrong]]],
      ["pending withdrawal with multiple siblings", [[withdrawal(3)], [{ ...wrong, symbol: "XLE" }, delayed, newer, wrong]]],
      ["pending midpoint", [[midpoint(3, 198)], [delayed, newer, wrong]]],
      ["retained final quote", [[withdrawal(3), { ...withdrawal(3), providerId: "other" }], [], [delayed, newer, other(2)]]],
    ] as const)(`${transport} filters sibling midpoints after a %s`, (_name, groups) => {
      const { drain, dispose } = overnightStream(transport);
      try {
        drain([midpoint(0)]);
        setSystemTime(at(4));
        const parts = drain(...groups).flatMap(({ range }) => range ? [...(range.others ?? []), range] : []);
        const sibling = parts.find(part => part.quote?.symbol === xlk.symbol && part.quote.providerId === newer.providerId);
        expect(sibling).toMatchObject({ high: { price: 199 }, last: 199 });
      } finally {
        dispose();
      }
    });

    test(`${transport} filters sibling ticks before the first price`, () => {
      const { drain, dispose } = overnightStream(transport);
      try {
        setSystemTime(at(4));
        expect(drain([withdrawal(3)])).toEqual([]);
        const [frame] = drain([delayed, newer, wrong]);
        expect(frame?.range?.others?.[0]).toMatchObject({ high: { price: 199 }, last: 199 });
      } finally {
        dispose();
      }
    });

    test(`${transport} keeps eligible sibling ticks before a pending withdrawal`, () => {
      const { drain, dispose } = overnightStream(transport);
      try {
        setSystemTime(at(4));
        const frames = drain([first, withdrawal(3)], [delayed, newer, wrong]);
        expect(frames[0]?.range?.others?.[0]).toMatchObject({ high: { price: 201 }, last: 199 });
      } finally {
        dispose();
      }
    });

    // Each group crosses the desktop bridge separately. An empty group
    // drains the coordinator before the next batch arrives.
    test.each([
      ["single", [[midpoint(3, 199), withdrawal(3)]], 3, [[199]]],
      ["multiple", [[first, midpoint(3, 199), withdrawal(3)]], 3, [[201, 199]]],
      ["delayed midpoint", [[first, withdrawal(3), delayed]], 3, [[201]]],
      ["withdrawal first", [[withdrawal(3), delayed]], 3, []],
      ["same book", [[first, withdrawal(3), midpoint(3, 240)]], 3, [[201]]],
      ["older withdrawal last", [[first, withdrawal(3), withdrawal(2)]], 3, [[201]]],
      ["two withdrawals first", [[withdrawal(3), withdrawal(2), midpoint(2.5, 240)]], 3, []],
      ["later withdrawal", [[first, withdrawal(2), withdrawal(3)]], 3, [[201]]],
      ["newer midpoint", [[first, withdrawal(3), newer]], 4, [[201, 199]]],
      ["newer after delayed", [[first, withdrawal(3), delayed, newer]], 4, [[201, 199]]],
      ["delayed after recovery", [[first, withdrawal(3), newer, delayed]], 4, [[201, 199]]],
      ["withdrawal already stored", [[withdrawal(3)], [], [delayed, newer]], 4, [[199]]],
      ["older carried range", [[first, withdrawal(3)], [midpoint(1.5, 220), delayed]], 3, [[201]]],
      ["newer carried range", [[first, withdrawal(3)], [midpoint(3.5, 205), newer]], 4, [[201, 205, 199]]],
      ["carried range across withdrawal time", [[first, withdrawal(3)], [delayed, newer]], 4, [[201, 199]]],
      ["advancing withdrawals across frames", [[withdrawal(2)], [], [withdrawal(3)], [], [midpoint(2.5, 240)]], 3, []],
      ["older withdrawal across frames", [[withdrawal(3)], [], [withdrawal(2)], [], [midpoint(2.5, 240)]], 3, []],
      ["delayed midpoint after recovery across frames", [[withdrawal(3)], [], [newer], [], [delayed]], 4, [[199]]],
      ["older book with the same observation time", [[newer], [], [delayed]], 4, [[199]]],
      ["eligible ticks before successive withdrawals", [[first, withdrawal(2)], [], [withdrawal(3)], [], [delayed]], 3, [[201]]],
      ["stale mark cannot withdraw a live book", [[newer], [], [{ ...midpoint(4.1, 240), stale: true }]], 4, [[199]]],
      ["equal withdrawn book", [[withdrawal(3)], [], [midpoint(3, 240), newer]], 4, [[199]]],
      ["equal live book", [[midpoint(3.5, 205)], [], [midpoint(3.5, 210), newer]], 4, [[205], [210, 199]]],
      ["carried range after recovery", [[withdrawal(3)], [], [midpoint(3.5, 205)], [], [delayed, newer]], 4, [[205], [199]]],
      ["eligible high after recovery", [[withdrawal(3)], [], [midpoint(3.5, 205)], [], [delayed, midpoint(3.75, 210), newer]], 4, [[205], [210, 199]]],
      ["carried range after pending recovery", [[withdrawal(3)], [midpoint(3.5, 205)], [delayed, newer]], 4, [[205, 199]]],
    ] as const)(`${transport} orders midpoint ticks and withdrawals (%s)`, (_name, groups, book, expectedFrames) => {
      const { coordinator, drain, dispose } = overnightStream(transport);
      try {
        drain([midpoint(0)]);
        expect(coordinator.getQuoteEntry(xlk).data?.overnightPriceKind).toBe("mark");
        setSystemTime(at(4));
        const delivered = drain(...groups);
        const stored = coordinator.getQuoteEntry(xlk).data;
        expect(stored?.bidAskTime).toBe(at(book));
        if (book === 4) {
          expect(stored).toMatchObject({ price: 199, overnightPriceKind: "mark", mark: 199 });
          expect(stored?.stale).not.toBe(true);
        } else {
          expect(stored).toMatchObject({ stale: true, price: 198.8 });
          expect(stored?.overnightPrice).toBeUndefined();
          expect(stored?.mark).toBeUndefined();
        }
        expect(delivered).toHaveLength(expectedFrames.length);
        for (const [index, prices] of expectedFrames.entries()) {
          expect(delivered[index]?.quote?.price).toBe(prices.at(-1));
          if (prices.length === 1) expect(delivered[index]?.range).toBeNull();
          else expect(delivered[index]?.range).toMatchObject({
            high: { price: Math.max(...prices) }, low: { price: Math.min(...prices) }, last: prices.at(-1),
          });
        }
      } finally {
        dispose();
      }
    });

    test.each(["stream", "request", "snapshot", "cache", "quote batch", "snapshot batch"] as const)(
      `${transport} remembers withdrawals before the first price across a delayed %s`, async route => {
        const { coordinator, drain, dispose } = overnightStream(transport);
        try {
          setSystemTime(at(4));
          const expectEmpty = () => {
            expect(coordinator.getQuoteEntry(xlk)).toMatchObject({ data: null, lastGoodData: null });
            expect(coordinator.getTickerFinancialsSync(xlk)?.quote).toBeUndefined();
            expect(coordinator.getSnapshotEntry(xlk).data?.quote).toBeUndefined();
          };
          expect(drain([withdrawal(1)])).toEqual([]);
          expectEmpty();
          expect(drain([withdrawal(3)])).toEqual([]);
          expect(drain([withdrawal(2)])).toEqual([]);
          expectEmpty();
          if (route === "stream") expect(drain([delayed])).toEqual([]);
          if (route === "request") await coordinator.loadQuote(xlk, { forceRefresh: true });
          if (route === "quote batch") await coordinator.loadQuotesBatch([xlk], { forceRefresh: true });
          if (route === "snapshot batch") await coordinator.loadSnapshotsBatch([xlk], { forceRefresh: true });
          if (route === "snapshot") await coordinator.loadSnapshot(xlk, { forceRefresh: true });
          if (route === "cache") coordinator.primeCachedFinancials([{ instrument: xlk, financials: snapshot }]);
          expectEmpty();
          if (route === "snapshot" || route === "cache" || route === "snapshot batch") {
            expect(coordinator.getTickerFinancialsSync(xlk)?.profile?.sector).toBe("Technology");
          }
          expect(drain([midpoint(3, 240)])).toEqual([]);
          expect(drain([delayed, newer])).toMatchObject([{ quote: { price: 199 }, range: null }]);
          expect(coordinator.getTickerFinancialsSync(xlk)?.quote?.price).toBe(199);
        } finally {
          dispose();
        }
      });

    test(`${transport} accepts a cached midpoint from a strictly newer book`, () => {
      const { coordinator, drain, dispose } = overnightStream(transport);
      try {
        setSystemTime(at(4));
        expect(drain([withdrawal(3)])).toEqual([]);
        coordinator.primeCachedFinancials([{ instrument: xlk, financials: createTestFinancials({ quote: newer }) }]);
        expect(coordinator.getQuoteEntry(xlk).data?.price).toBe(199);
        expect(drain([delayed])).toEqual([]);
      } finally {
        dispose();
      }
    });

    test(`${transport} accepts the open session after an initial withdrawal`, () => {
      const { coordinator, drain, dispose } = overnightStream(transport);
      try {
        setSystemTime(at(4));
        expect(drain([withdrawal(3)])).toEqual([]);
        const { preMarket } = sessionQuotes("XLK", { providerId: "gloomberb-cloud", dataSource: "live" });
        setSystemTime(preMarket.lastUpdated);
        expect(drain([preMarket])).toMatchObject([{ quote: { price: preMarket.price } }]);
        expect(coordinator.getQuoteEntry(xlk).data?.price).toBe(preMarket.price);
      } finally {
        dispose();
      }
    });
  }

  type Route = "stream" | "request" | "snapshot";
  /** What the app shows after each quote, a minute apart, by the route each arrives on. */
  async function shownAfter(steps: [Route, Quote][], saved: Parameters<typeof setSavedCopyStore>[0] = new MemoryResourceStore()): Promise<(string | undefined)[]> {
    const previous = setSavedCopyStore(saved);
    const clock = createManualFrameDriver(100);
    let answer = steps[0]![1];
    let onQuote: ((target: QuoteSubscriptionTarget, quote: Quote) => void) | null = null;
    const coordinator = new MarketDataCoordinator(createTestDataProvider({
      id: "test-provider",
      getQuote: async () => answer,
      getTickerFinancials: async () => createTestFinancials({ quote: answer }),
      subscribeQuotes: (_targets, handler) => { onQuote = handler; return () => {}; },
    }), { frames: new DataFrameScheduler(clock.driver) });
    const read = (quote: Quote | null | undefined) => quote
      ? [`${quote.price} ${quote.change.toFixed(2)}`, quote.overnightPriceKind, quote.mark && `mark ${quote.mark}`, quote.stale && "stale"].filter(Boolean).join(", ") : undefined;
    try {
      coordinator.subscribeQuotes([{ instrument: xlk }]);
      const shown: (string | undefined)[] = [];
      for (const [index, [route, quote]] of steps.entries()) {
        setSystemTime(at(index + 1));
        answer = quote;
        if (route === "stream") onQuote!(xlk, quote);
        else if (route === "request") await coordinator.loadQuote(xlk, { forceRefresh: true });
        else await coordinator.loadSnapshot(xlk, { forceRefresh: true });
        clock.advance(2_000);
        await flushCoordinator();
        const entry = read(coordinator.getQuoteEntry(xlk).data);
        const snapshot = coordinator.getTickerFinancialsSync(xlk)?.quote;
        shown.push(snapshot && read(snapshot) !== entry ? `${entry}, not ${read(snapshot)}` : entry);
      }
      return shown;
    } finally {
      coordinator.destroy();
      setSavedCopyStore(previous);
      setSystemTime();
    }
  }
  const MIDPOINT = "198.95 1.17, mark, mark 198.95";
  const LAST_TRADE = "198.8 1.02";
  const TRADE = "198.95 1.17, trade, mark 198.95";

  for (const held of ["snapshot", "request", "stream"] as const) {
    for (const route of ["stream", "request", "snapshot"] as const) {
      test(`a midpoint from a ${held} goes with its mark when a ${route} withdraws it, and a new one comes back`, async () => {
        const later = midpoint(3, 198.7);
        expect(await shownAfter([[held, midpoint(1)], [route, unpriced(2)], [route, later], [route, unpriced(4)], [route, later]])).toEqual([
          MIDPOINT, LAST_TRADE, "198.7 0.92, mark, mark 198.7", LAST_TRADE, LAST_TRADE,
        ]);
        // The same bid and ask, read again, can say it: they were never a price.
        expect(await shownAfter([[held, midpoint(1)], [route, unpriced(1)]])).toEqual([MIDPOINT, LAST_TRADE]);
        // An answer from before the midpoint does not.
        expect(await shownAfter([[held, midpoint(1)], [route, unpriced(0)]])).toEqual([MIDPOINT, MIDPOINT]);
      });

      test(`a last trade of an earlier day takes back a midpoint from a ${held} by ${route} too, as the last known price`, async () => {
        const dormant = (minute: number): Quote => ({ ...unpriced(minute), price: 198.2, change: 0.42, lastUpdated: Date.parse("2026-10-07T19:00:00Z") });
        const shown = await shownAfter([[held, midpoint(1)], [route, dormant(2)], [route, midpoint(3)], [route, dormant(4)]]);
        expect(shown.map((quote) => quote?.replace(", stale", ""))).toEqual([MIDPOINT, "198.2 0.42", MIDPOINT, "198.2 0.42"]);
        expect(shown[2]).toBe(MIDPOINT);
      });

      test(`an overnight trade from a ${held} stays when a ${route} without it comes later`, async () => {
        expect(await shownAfter([[held, trade], [route, unpriced(2)]])).toEqual([TRADE, TRADE]);
      });
    }

    test(`a midpoint saved on the last run goes when a ${held} withdraws it, and a trade saved then stays`, async () => {
      for (const [quote, before, after] of [[midpoint(1), MIDPOINT, LAST_TRADE], [trade, TRADE, TRADE]] as const) {
        const saved = new MemoryResourceStore();
        expect(await shownAfter([["stream", quote]], saved)).toEqual([before]);
        expect(await shownAfter([[held, unpriced(1)]], saved)).toEqual([after]);
      }
    });
  }
});
