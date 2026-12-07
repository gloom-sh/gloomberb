import { useRegularMarketSession } from "../../test-support/market-session";
import { afterEach, describe, expect, test } from "bun:test";
import { AppPersistence } from "../../data/app-persistence";
import type { DataProvider } from "../../types/data-provider";
import { AssetDataRouter } from "./index";
import { createTestFinancials, createTestQuote, fallbackProvider } from "../../test-support/data-provider";
import { createTempDbPath, removeTempDbFiles } from "../../test-support/temp-db";

const originalConsoleError = console.error;
const originalDateNow = Date.now;

useRegularMarketSession();

afterEach(() => {
  console.error = originalConsoleError;
  Date.now = originalDateNow;
  removeTempDbFiles();
});

describe("AssetDataRouter chart history", () => {
  test("uses requested bar cadence for fetched and cached charts and infers generic daily data", async () => {
    const originalNow = Date.now;
    Date.now = () => Date.parse("2026-09-10T19:39:09Z");
    const persistence = new AppPersistence(createTempDbPath("bar-cadence-freshness"));
    const intraday = ["2026-09-10T18:45:00Z", "2026-09-10T19:00:00Z"].map((date) => ({ date: new Date(date), close: 709 }));
    const daily = ["2026-09-04T00:00:00Z", "2026-09-08T00:00:00Z", "2026-09-09T00:00:00Z"].map((date) => ({ date: new Date(date), close: 716.31 }));
    const weekly = [{ date: new Date("2026-09-07T00:00:00Z"), close: 716.31 }];
    const calls = { generic: 0, resolution: 0, detailed: 0 };
    const router = new AssetDataRouter({
      ...fallbackProvider,
      async getPriceHistory() { calls.generic++; return daily; },
      async getPriceHistoryForResolution() { calls.resolution++; return intraday; },
      async getDetailedPriceHistory(_ticker, _exchange, _start, _end, barSize) {
        calls.detailed++;
        return barSize === "1wk" ? weekly : intraday;
      },
    }, [], persistence.resources);
    const start = new Date("2026-08-10T19:39:09Z");
    const end = new Date(Date.now());
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        // Persistence serializes Date labels; values and timestamps must survive.
        expect(JSON.stringify(await router.getPriceHistory("QQQ", "NASDAQ", "1M"))).toBe(JSON.stringify(daily));
        expect(JSON.stringify(await router.getPriceHistoryForResolution("QQQ", "NASDAQ", "1M", "15m"))).toBe(JSON.stringify(intraday));
        expect(JSON.stringify(await router.getDetailedPriceHistory("QQQ", "NASDAQ", start, end, "15m"))).toBe(JSON.stringify(intraday));
        expect(JSON.stringify(await router.getDetailedPriceHistory("QQQ", "NASDAQ", start, end, "1wk"))).toBe(JSON.stringify(weekly));
      }
      expect(calls).toEqual({ generic: 1, resolution: 1, detailed: 2 });
      // Its one-minute bars stopped 39 minutes ago: behind, which is said, not that no source has them.
      await expect(router.getPriceHistoryForResolution("QQQ", "NASDAQ", "1M", "1m")).rejects.toThrow("Latest history for QQQ is behind");
      // A day later the source still answers the same bars, which are behind
      // Friday's session: the saved copy answers rather than nothing.
      Date.now = () => Date.parse("2026-09-11T19:39:09Z");
      expect(JSON.stringify(await router.getPriceHistoryForResolution("QQQ", "NASDAQ", "1M", "15m"))).toBe(JSON.stringify(intraday));
    } finally {
      persistence.close();
      Date.now = originalNow;
    }
  });

  test("an option contract's chart answers mid-session however long since its last trade", async () => {
    // 13:00 New York; the put traded at the open and not since.
    Date.now = () => Date.parse("2026-09-10T17:00:00Z");
    const persistence = new AppPersistence(createTempDbPath("quiet-option-history"));
    const opening = ["2026-09-10T13:30:00Z", "2026-09-10T13:31:00Z"].map((date) => ({ date: new Date(date), close: 2.45 }));
    const router = new AssetDataRouter({ ...fallbackProvider, async getPriceHistory() { return opening; } }, [], persistence.resources);
    try {
      expect((await router.getPriceHistory("BRZE261120P00047500", "", "1D")).map((point) => point.close)).toEqual([2.45, 2.45]);
      // The same bars for a share are a source behind the market, and say so.
      await expect(router.getPriceHistory("BRZE", "NASDAQ", "1D")).rejects.toThrow("Latest history for BRZE is behind");
    } finally {
      persistence.close();
    }
  });

  test("does not log expected provider misses for missing chart data", async () => {
    const noisyProvider: DataProvider = {
      ...fallbackProvider,
      id: "gloom",
      name: "Gloom",
      async getPriceHistory() {
        throw new Error('[404] {"chart":{"result":null,"error":{"code":"Not Found","description":"No data found, symbol may be delisted"}}}');
      },
    };
    const router = new AssetDataRouter(fallbackProvider, [noisyProvider]);
    const logged: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      logged.push(args);
    };

    const history = await router.getPriceHistory("BAD", "NASDAQ", "1Y");

    expect(history).toEqual([]);
    expect(logged).toHaveLength(0);
  });

  test("falls back to later providers when the preferred chart source is empty", async () => {
    const dbPath = createTempDbPath("chart-fallback");
    const persistence = new AppPersistence(dbPath);

    const cloudProvider: DataProvider = {
      ...fallbackProvider,
      id: "cloud",
      name: "Cloud",
      priority: 100,
      async getPriceHistory() {
        return [];
      },
    };
    const gloomProvider: DataProvider = {
      ...fallbackProvider,
      id: "gloom",
      name: "Gloom",
      priority: 1000,
      async getPriceHistory() {
        return [{ date: new Date("2026-03-28T00:00:00Z"), close: 101 }];
      },
    };

    const seedRouter = new AssetDataRouter(gloomProvider, [cloudProvider], persistence.resources);
    const seeded = await seedRouter.getPriceHistory("AAPL", "NASDAQ", "1Y");
    expect(seeded[0]?.close).toBe(101);

    const cachedRouter = new AssetDataRouter(gloomProvider, [cloudProvider], persistence.resources);
    const cached = await cachedRouter.getPriceHistory("AAPL", "NASDAQ", "1Y");
    expect(cached[0]?.close).toBe(101);

    persistence.close();
  });

  test("a broader cached range answers a narrower one only at that range's bar size", async () => {
    const persistence = new AppPersistence(createTempDbPath("range-bar-size-cache"));
    const DAY = 86_400_000, now = Date.now(), today = now - (now % DAY);
    const bars = (count: number, step: number) => Array.from({ length: count }, (_, index) =>
      ({ date: new Date(today - (count - 1 - index) * step), close: 100 + index }));
    const calls: string[] = [];
    const provider: DataProvider = { ...fallbackProvider, id: "gloomberb-cloud", name: "Cloud",
      async getPriceHistory(_symbol, _exchange, range) {
        calls.push(range);
        return range === "5Y" ? bars(12, 7 * DAY) : bars(60, DAY);
      } };
    try {
      const router = new AssetDataRouter(provider, [], persistence.resources);
      await router.getPriceHistory("AAPL", "NASDAQ", "5Y");
      // Weekly bars clipped to 1M would hide the current week.
      expect((await router.getPriceHistory("AAPL", "NASDAQ", "1M")).length).toBeGreaterThan(12);
      expect(calls).toEqual(["5Y", "1M"]);
      // Daily bars from a broader range still answer 1M without a fetch.
      await router.getPriceHistory("MSFT", "NASDAQ", "3M");
      expect((await router.getPriceHistory("MSFT", "NASDAQ", "1M")).length).toBeGreaterThan(20);
      expect(calls).toEqual(["5Y", "1M", "3M"]);
    } finally { persistence.close(); }
  });

  test("a 1D answer from a broader cached range keeps only the latest session", async () => {
    Date.now = () => Date.parse("2026-09-15T14:00:00Z");
    const persistence = new AppPersistence(createTempDbPath("latest-session-cache"));
    const FIVE_MIN = 300_000;
    const session = (open: string, count: number) => Array.from({ length: count }, (_, index) =>
      ({ date: new Date(Date.parse(open) + index * FIVE_MIN), close: 100 + index, volume: 1_000 }));
    const calls: string[] = [];
    const provider: DataProvider = { ...fallbackProvider, id: "gloomberb-cloud", name: "Cloud",
      async getPriceHistory(_symbol, _exchange, range) {
        calls.push(range);
        return [...session("2026-09-14T13:30:00Z", 78), ...session("2026-09-15T13:30:00Z", 6)];
      } };
    try {
      const router = new AssetDataRouter(provider, [], persistence.resources);
      await router.getPriceHistory("QQQ", "", "1W");
      const day = await router.getPriceHistory("QQQ", "", "1D");
      expect(calls).toEqual(["1W"]);
      expect(day.map((point) => new Date(point.date).toISOString().slice(0, 10))).toEqual(Array(6).fill("2026-09-15"));
    } finally { persistence.close(); }
  });

  test("a thin listing's quiet hours within one session are not a session break", async () => {
    Date.now = () => Date.parse("2026-09-15T18:00:00Z");
    const persistence = new AppPersistence(createTempDbPath("quiet-session-cache"));
    const FIVE_MIN = 300_000;
    const bars = (open: string, count: number) => Array.from({ length: count }, (_, index) =>
      ({ date: new Date(Date.parse(open) + index * FIVE_MIN), close: 1 + index / 100, volume: 100 }));
    // Nothing trades between 09:40 and 13:00 New York time.
    const today = [...bars("2026-09-15T13:30:00Z", 2), ...bars("2026-09-15T17:00:00Z", 12)];
    const provider: DataProvider = { ...fallbackProvider, id: "gloomberb-cloud", name: "Cloud",
      async getPriceHistory() { return [...bars("2026-09-14T13:30:00Z", 78), ...today]; } };
    try {
      const router = new AssetDataRouter(provider, [], persistence.resources);
      await router.getPriceHistory("THIN", "NASDAQ", "1W");
      const day = await router.getPriceHistory("THIN", "NASDAQ", "1D");
      expect(day.map((point) => new Date(point.date).toISOString())).toEqual(today.map((bar) => bar.date.toISOString()));
    } finally { persistence.close(); }
  });

  test("sorts reversed chart history into chronological order", async () => {
    const router = new AssetDataRouter({
      ...fallbackProvider,
      id: "cloud",
      name: "Cloud",
      async getPriceHistory() {
        return [
          { date: new Date("2026-03-29T00:00:00Z"), close: 103 },
          { date: new Date("2026-03-27T00:00:00Z"), close: 101 },
          { date: new Date("2026-03-28T00:00:00Z"), close: 102 },
        ];
      },
    });

    const history = await router.getPriceHistory("AAPL", "NASDAQ", "1Y");

    expect(history.map((point) => point.close)).toEqual([101, 102, 103]);
  });

  test("ignores poisoned cached chart history and refetches clean data", async () => {
    const dbPath = createTempDbPath("poisoned-chart-cache");
    const persistence = new AppPersistence(dbPath);

    persistence.resources.set(
      {
        namespace: "market",
        kind: "price-history",
        entityKey: "AAPL",
        variantKey: "exchange=NASDAQ;range=1Y",
        sourceKey: "provider:gloom",
      },
      [
        { date: null, close: 101 },
        { date: null, close: 102 },
      ],
      {
        cachePolicy: { staleMs: 60_000, expireMs: 60_000 },
      },
    );

    let providerCalls = 0;
    const router = new AssetDataRouter({
      ...fallbackProvider,
      id: "gloom",
      name: "Gloom",
      async getPriceHistory() {
        providerCalls += 1;
        return [
          { date: new Date("2026-03-27T00:00:00Z"), close: 201 },
          { date: new Date("2026-03-28T00:00:00Z"), close: 202 },
        ];
      },
    }, [], persistence.resources);

    const history = await router.getPriceHistory("AAPL", "NASDAQ", "1Y");

    expect(providerCalls).toBe(1);
    expect(history.map((point) => point.close)).toEqual([201, 202]);

    persistence.close();
  });

  test("a weekly series unadjusted across its recorded split is shown but never kept, and a saved one answers only when no source does", async () => {
    // NFE's ALL weekly closes once went 1.17 to 55.50 (47.44x) nine months before its 1:50 reverse split, where the
    // source's stretch of unadjusted closes met its adjusted ones, and the saved copy kept DES on that cliff; the
    // source's next answer read 58.50 to 55.50. Here the stretches meet ten weeks before the split.
    const originalNow = Date.now;
    Date.now = () => Date.parse("2026-09-10T19:39:09Z");
    const persistence = new AppPersistence(createTempDbPath("split-cliff-history"));
    const weeks = (closes: number[]) => closes.map((close, index) => ({ date: new Date(Date.parse("2026-06-22T00:00:00Z") + index * 7 * 86_400_000), close }));
    const tail = [56.1, 54.2, 57, 55.8, 53.9, 55, 52.4, 51.8, 50.9];
    const cliff = weeks([1.21, 1.17, 55.5, ...tail]);
    const adjusted = weeks([60.5, 58.5, 55.5, ...tail]);
    const answers: Array<typeof cliff | Error> = [cliff, new Error("source down"), cliff, adjusted];
    let calls = 0;
    const provider = {
      ...fallbackProvider,
      async getDetailedPriceHistory() {
        calls++;
        const answer = answers.shift() ?? adjusted;
        if (answer instanceof Error) throw answer;
        return answer;
      },
    };
    const start = new Date("2026-06-15T00:00:00Z");
    const end = new Date(Date.now());
    const closes = async (router: AssetDataRouter) => (await router.getDetailedPriceHistory("NFE", "NASDAQ", start, end, "1wk")).map((point) => point.close).slice(0, 3);
    try {
      // Before its split is on record the cliff reads as a move, and is kept.
      expect(await closes(new AssetDataRouter(provider, [], persistence.resources))).toEqual([1.21, 1.17, 55.5]);
      const router = new AssetDataRouter({
        ...provider,
        async getCorporateActions() { return { symbol: "NFE", dividends: [], earnings: [], splits: [{ date: "2026-09-14", fromFactor: 50, toFactor: 1 }] }; },
      }, [], persistence.resources);
      // With the split on record the saved copy does not answer while a source can; with the source down it does.
      expect(await closes(router)).toEqual([1.21, 1.17, 55.5]);
      expect(calls).toBe(2);
      // The source's own unadjusted answer is shown, not kept: the next read asks again and keeps the adjusted one.
      expect(await closes(router)).toEqual([1.21, 1.17, 55.5]);
      expect(await closes(router)).toEqual([60.5, 58.5, 55.5]);
      expect(await closes(router)).toEqual([60.5, 58.5, 55.5]);
      expect(calls).toBe(4);
    } finally {
      persistence.close();
      Date.now = originalNow;
    }
  });

  test("a real fivefold move, a crash in a day or a coin's week, is kept and answers when the source fails", async () => {
    const originalNow = Date.now;
    Date.now = () => Date.parse("2026-09-10T19:39:09Z");
    const persistence = new AppPersistence(createTempDbPath("real-move-history"));
    const days = ["2026-09-04", "2026-09-08", "2026-09-09", "2026-09-10"];
    // An 85% fall in one session, as a bankruptcy filing leaves a share; a coin up sixfold in a week.
    const crash = days.map((day, index) => ({ date: new Date(`${day}T00:00:00Z`), close: [10, 10.2, 1.53, 1.4][index]! }));
    const coinWeeks = [0.05, 0.051, 0.31, 0.3].map((close, index) => ({ date: new Date(Date.parse("2026-08-17T00:00:00Z") + index * 7 * 86_400_000), close }));
    let down = false;
    const actionReads: string[] = [];
    const router = new AssetDataRouter({
      ...fallbackProvider,
      async getPriceHistory() {
        if (down) throw new Error("source down");
        return crash;
      },
      async getDetailedPriceHistory() {
        if (down) throw new Error("source down");
        return coinWeeks;
      },
      async getCorporateActions(ticker) {
        actionReads.push(ticker);
        return { symbol: ticker, dividends: [], earnings: [], splits: [{ date: "2019-06-03", fromFactor: 10, toFactor: 1 }] };
      },
    }, [], persistence.resources);
    const start = new Date("2026-08-10T00:00:00Z");
    const end = new Date(Date.now());
    try {
      expect((await router.getPriceHistory("CRSH", "NASDAQ", "1Y")).map((point) => point.close)).toEqual([10, 10.2, 1.53, 1.4]);
      expect((await router.getDetailedPriceHistory("DOGE-USD", "CCC", start, end, "1wk")).map((point) => point.close)).toEqual([0.05, 0.051, 0.31, 0.3]);
      down = true;
      const refresh = { cacheMode: "refresh" as const };
      expect((await router.getPriceHistory("CRSH", "NASDAQ", "1Y", refresh)).map((point) => point.close)).toEqual([10, 10.2, 1.53, 1.4]);
      expect((await router.getDetailedPriceHistory("DOGE-USD", "CCC", start, end, "1wk", refresh)).map((point) => point.close)).toEqual([0.05, 0.051, 0.31, 0.3]);
      // Only the share's jump asked for its splits; a coin has none.
      expect(new Set(actionReads)).toEqual(new Set(["CRSH"]));
    } finally {
      persistence.close();
      Date.now = originalNow;
    }
  });

  test("ignores the previous chart history cache generation", async () => {
    const dbPath = createTempDbPath("previous-chart-cache-generation");
    const persistence = new AppPersistence(dbPath);
    const latestDate = new Date(Date.now() - 60_000);
    const previousDate = new Date(latestDate.getTime() - 5 * 60_000);

    persistence.resources.set(
      {
        namespace: "market",
        kind: "price-history",
        entityKey: "META",
        variantKey: "exchange=NASDAQ;range=1M;resolution=5m;version=7",
        sourceKey: "provider:gloomberb-cloud",
      },
      [
        { date: previousDate, close: 620 },
        { date: latestDate, close: 680 },
      ],
      {
        cachePolicy: { staleMs: 60_000, expireMs: 60_000 },
      },
    );

    let providerCalls = 0;
    const router = new AssetDataRouter({
      ...fallbackProvider,
      id: "gloomberb-cloud",
      name: "Gloomberb Cloud",
      async getPriceHistoryForResolution() {
        providerCalls += 1;
        return [
          { date: previousDate, close: 620 },
          { date: latestDate, close: 560 },
        ];
      },
    }, [], persistence.resources);

    const history = await router.getPriceHistoryForResolution("META", "NASDAQ", "1M", "5m");

    expect(providerCalls).toBe(1);
    expect(history.map((point) => point.close)).toEqual([620, 560]);

    const cachedRows = persistence.database.connection
      .query("SELECT variant_key FROM resource_cache WHERE namespace = ? AND kind = ? AND entity_key = ? ORDER BY variant_key")
      .all("market", "price-history", "META") as Array<{ variant_key: string }>;
    expect(cachedRows.map((row) => row.variant_key)).toEqual([
      "exchange=NASDAQ;range=1M;resolution=5m;version=7",
      "exchange=NASDAQ;range=1M;resolution=5m;version=8",
    ]);

    persistence.close();
  });

  test("ignores legacy unversioned sub-unit chart history caches", async () => {
    const dbPath = createTempDbPath("subunit-chart-cache");
    const persistence = new AppPersistence(dbPath);

    persistence.resources.set(
      {
        namespace: "market",
        kind: "price-history",
        entityKey: "FTC",
        variantKey: "exchange=LSE;range=ALL;resolution=1wk",
        sourceKey: "provider:gloomberb-cloud",
      },
      [
        { date: new Date("2026-05-21T00:00:00Z"), close: 405 },
        { date: new Date("2026-05-22T00:00:00Z"), close: 379 },
      ],
      {
        cachePolicy: { staleMs: 60_000, expireMs: 60_000 },
      },
    );

    let providerCalls = 0;
    const router = new AssetDataRouter({
      ...fallbackProvider,
      id: "gloomberb-cloud",
      name: "Gloomberb Cloud",
      async getPriceHistoryForResolution() {
        providerCalls += 1;
        return [
          { date: new Date("2026-05-21T00:00:00Z"), close: 4.05 },
          { date: new Date("2026-05-22T00:00:00Z"), close: 3.79 },
        ];
      },
    }, [], persistence.resources);

    const history = await router.getPriceHistoryForResolution("FTC", "LSE", "ALL", "1wk");

    expect(providerCalls).toBe(1);
    expect(history.map((point) => point.close)).toEqual([4.05, 3.79]);

    const cachedRows = persistence.database.connection
      .query("SELECT variant_key FROM resource_cache WHERE namespace = ? AND kind = ? AND entity_key = ? ORDER BY variant_key")
      .all("market", "price-history", "FTC") as Array<{ variant_key: string }>;
    expect(cachedRows.map((row) => row.variant_key)).toEqual([
      "exchange=LSE;range=ALL;resolution=1wk",
      "exchange=LSE;range=ALL;resolution=1wk;version=8;unit=GBP",
    ]);

    persistence.close();
  });

  test("bypasses cached financials on explicit refresh requests", async () => {
    const dbPath = createTempDbPath("forced-financial-refresh");
    const persistence = new AppPersistence(dbPath);

    const seedRouter = new AssetDataRouter({
      ...fallbackProvider,
      async getTickerFinancials() {
        return createTestFinancials({
          priceHistory: [{ date: new Date("2026-03-27T00:00:00Z"), close: 101 }],
          quote: createTestQuote({
            price: 101,
            change: 1,
            changePercent: 1,
          }),
        });
      },
    }, [], persistence.resources);
    await seedRouter.getTickerFinancials("AAPL", "NASDAQ");

    let providerCalls = 0;
    const refreshRouter = new AssetDataRouter({
      ...fallbackProvider,
      async getTickerFinancials() {
        providerCalls += 1;
        return createTestFinancials({
          priceHistory: [{ date: new Date("2026-03-28T00:00:00Z"), close: 202 }],
          quote: createTestQuote({
            price: 202,
            change: 2,
            changePercent: 1,
          }),
        });
      },
    }, [], persistence.resources);

    const refreshed = await refreshRouter.getTickerFinancials("AAPL", "NASDAQ", { cacheMode: "refresh" });

    expect(providerCalls).toBe(1);
    expect(refreshed.quote?.price).toBe(202);
    expect(refreshed.priceHistory[0]?.close).toBe(202);

    persistence.close();
  });

  test("returns stale unexpired chart history immediately and refreshes in the background", async () => {
    const dbPath = createTempDbPath("stale-chart-hit");
    const persistence = new AppPersistence(dbPath);

    const seedRouter = new AssetDataRouter({
      ...fallbackProvider,
      async getPriceHistory() {
        return [{ date: new Date("2026-03-27T00:00:00Z"), close: 101 }];
      },
    }, [], persistence.resources);
    await seedRouter.getPriceHistory("AAPL", "NASDAQ", "1Y");

    persistence.database.connection
      .query("UPDATE resource_cache SET stale_at = ? WHERE namespace = ? AND kind = ? AND entity_key = ?")
      .run(Date.now() - 1, "market", "price-history", "AAPL");

    let resolveFresh!: (points: Array<{ date: Date; close: number }>) => void;
    const freshHistory = new Promise<Array<{ date: Date; close: number }>>((resolve) => {
      resolveFresh = resolve;
    });
    let providerCalls = 0;
    const refreshRouter = new AssetDataRouter({
      ...fallbackProvider,
      async getPriceHistory() {
        providerCalls += 1;
        return freshHistory;
      },
    }, [], persistence.resources);

    const history = await refreshRouter.getPriceHistory("AAPL", "NASDAQ", "1Y");

    expect(history[0]?.close).toBe(101);
    await Promise.resolve();
    expect(providerCalls).toBe(1);

    resolveFresh([{ date: new Date("2026-03-28T00:00:00Z"), close: 202 }]);
    await freshHistory;
    await new Promise((resolve) => setTimeout(resolve, 20));

    const refreshed = await refreshRouter.getPriceHistory("AAPL", "NASDAQ", "1Y");
    expect(refreshed[0]?.close).toBe(202);

    persistence.close();
  });

  test("clips a shorter resolution range from a wider cached series", async () => {
    const dbPath = createTempDbPath("clip-wider-chart-cache");
    const persistence = new AppPersistence(dbPath);
    const now = Date.parse("2026-03-28T00:00:00Z");
    const sixYearsAgo = new Date(now - 6 * 365 * 24 * 60 * 60_000);
    const twoYearsAgo = new Date(now - 2 * 365 * 24 * 60 * 60_000);
    const latest = new Date(now);

    const seedRouter = new AssetDataRouter({
      ...fallbackProvider,
      async getPriceHistoryForResolution() {
        return [
          { date: sixYearsAgo, close: 50 },
          { date: twoYearsAgo, close: 101 },
          { date: latest, close: 110 },
        ];
      },
    }, [], persistence.resources);
    await seedRouter.getPriceHistoryForResolution("AAPL", "NASDAQ", "ALL", "1wk");

    let providerCalls = 0;
    const clipRouter = new AssetDataRouter({
      ...fallbackProvider,
      async getPriceHistoryForResolution() {
        providerCalls += 1;
        return [{ date: latest, close: 999 }];
      },
    }, [], persistence.resources);

    const history = await clipRouter.getPriceHistoryForResolution("AAPL", "NASDAQ", "5Y", "1wk");

    expect(providerCalls).toBe(0);
    expect(history.map((point) => point.close)).toEqual([101, 110]);

    persistence.close();
  });

  test("cached whole history answers newestBars without refetching, while newestBars does not answer whole history", async () => {
    const persistence = new AppPersistence(createTempDbPath("whole-answers-newest"));
    const latest = new Date();
    const older = new Date(latest.getTime() - 400 * 86_400_000);
    try {
      let newestCalls = 0;
      let wholeCalls = 0;
      const provider = {
        ...fallbackProvider,
        async getPriceHistoryForResolution(_symbol: string, _exchange: string, _range: string, _resolution: string, context?: { newestBars?: boolean }) {
          if (context?.newestBars) {
            newestCalls += 1;
            return [{ date: latest, close: 200 }];
          }
          wholeCalls += 1;
          return [{ date: older, close: 100 }, { date: latest, close: 200 }];
        },
      };
      const router = new AssetDataRouter(provider, [], persistence.resources);
      // 1. Seed newestBars first: whole history must NOT reuse newestBars.
      await router.getPriceHistoryForResolution("AAPL", "NASDAQ", "ALL", "1d", { newestBars: true });
      expect(newestCalls).toBe(1);
      expect(wholeCalls).toBe(0);

      const whole = await router.getPriceHistoryForResolution("AAPL", "NASDAQ", "ALL", "1d");
      expect(wholeCalls).toBe(1);
      expect(whole).toHaveLength(2);

      // 2. When only whole history is cached, newestBars reuses it with zero provider calls.
      await router.getPriceHistoryForResolution("MSFT", "NASDAQ", "ALL", "1d");
      expect(wholeCalls).toBe(2);
      const warmRouter = new AssetDataRouter(provider, [], persistence.resources);
      const newestFromWhole = await warmRouter.getPriceHistoryForResolution("MSFT", "NASDAQ", "ALL", "1d", { newestBars: true });
      expect(newestCalls).toBe(1);
      expect(newestFromWhole).toHaveLength(2);
    } finally {
      persistence.close();
    }
  });

  test("revalidates a stale wider cache once for concurrent shorter requests and persists the correction", async () => {
    const persistence = new AppPersistence(createTempDbPath("stale-wider-chart-cache"));
    const date = new Date(Date.now() - 24 * 60 * 60_000);
    const stalePoint = { date, open: 764.08, high: 758.555, low: 757.57, close: 758.15 };
    const correctedPoint = { date, open: 758.03, high: 760.11, low: 756.64, close: 757.83 };
    let resolveFresh!: (points: typeof stalePoint[]) => void;
    const fresh = new Promise<typeof stalePoint[]>((resolve) => { resolveFresh = resolve; });
    let calls = 0;
    const provider = {
      ...fallbackProvider,
      async getPriceHistoryForResolution(_symbol: string, _exchange: string, range: string) {
        if (range === "5Y") return [stalePoint];
        calls += 1;
        return fresh;
      },
    };
    try {
      await new AssetDataRouter(provider, [], persistence.resources)
        .getPriceHistoryForResolution("SPY", "NYSEARCA", "5Y", "1d");
      persistence.database.connection.query("UPDATE resource_cache SET stale_at = ?").run(Date.now() - 1);
      const router = new AssetDataRouter(provider, [], persistence.resources);
      const initial = await Promise.all(Array.from({ length: 2 }, () =>
        router.getPriceHistoryForResolution("SPY", "NYSEARCA", "1M", "1d")));
      expect(initial.map((points) => points[0]?.close)).toEqual([758.15, 758.15]);
      await Promise.resolve();
      expect(calls).toBe(1);
      resolveFresh([correctedPoint]);
      await fresh;
      await new Promise((resolve) => setTimeout(resolve, 20));
      const reloaded = await new AssetDataRouter(provider, [], persistence.resources)
        .getPriceHistoryForResolution("SPY", "NYSEARCA", "1M", "1d");
      expect(reloaded.map(({ date: _date, ...point }) => point)).toEqual([
        { open: 758.03, high: 760.11, low: 756.64, close: 757.83 },
      ]);
      expect(calls).toBe(1);
    } finally {
      resolveFresh?.([]);
      await fresh;
      persistence.close();
    }
  });

  test("falls back to later providers for fixed-resolution chart history", async () => {
    const cloudProvider: DataProvider = {
      ...fallbackProvider,
      id: "cloud",
      name: "Cloud",
      priority: 100,
      async getPriceHistoryForResolution() {
        return [];
      },
    };
    const gloomProvider: DataProvider = {
      ...fallbackProvider,
      id: "gloom",
      name: "Gloom",
      priority: 1000,
      async getPriceHistoryForResolution() {
        return [{ date: new Date("2026-03-28T00:00:00Z"), close: 102 }];
      },
    };

    const router = new AssetDataRouter(gloomProvider, [cloudProvider]);
    const history = await router.getPriceHistoryForResolution("AAPL", "NASDAQ", "1Y", "1d");

    expect(history[0]?.close).toBe(102);
  });

  test("accepts previous-session history without persisted exchange metadata while closed", async () => {
    const originalDateNow = Date.now;
    Date.now = () => Date.parse("2026-05-17T12:00:00Z");

    try {
      const cloudProvider: DataProvider = {
        ...fallbackProvider,
        id: "cloud",
        name: "Cloud",
        priority: 100,
        async getPriceHistoryForResolution() {
          return [];
        },
      };
      const gloomProvider: DataProvider = {
        ...fallbackProvider,
        id: "gloom",
        name: "Gloom",
        priority: 1000,
        async getPriceHistoryForResolution() {
          return [
            { date: new Date("2026-05-15T15:15:00Z"), close: 101 },
            { date: new Date("2026-05-15T15:30:00Z"), close: 102 },
          ];
        },
      };

      const router = new AssetDataRouter(gloomProvider, [cloudProvider]);
      const history = await router.getPriceHistoryForResolution("AAPL", "", "1M", "15m");

      expect(history.map((point) => point.close)).toEqual([101, 102]);
    } finally {
      Date.now = originalDateNow;
    }
  });

  test("returns normalized manual chart resolution capabilities", async () => {
    const cloudProvider: DataProvider = {
      ...fallbackProvider,
      id: "cloud",
      name: "Cloud",
      priority: 100,
      async getChartResolutionCapabilities() {
        return [];
      },
    };
    const gloomProvider: DataProvider = {
      ...fallbackProvider,
      id: "gloom",
      name: "Gloom",
      priority: 1000,
      async getChartResolutionCapabilities() {
        return ["1wk", "auto", "1d", "bogus"] as any;
      },
    };

    const router = new AssetDataRouter(gloomProvider, [cloudProvider]);
    expect(await router.getChartResolutionCapabilities("AAPL", "NASDAQ")).toEqual(["1d", "1wk"]);
  });

  test("skips unavailable providers when resolving chart resolution support", async () => {
    let cloudSupportCalls = 0;
    const cloudProvider: DataProvider = {
      ...fallbackProvider,
      id: "cloud",
      name: "Cloud",
      priority: 100,
      async canProvide() {
        return false;
      },
      getChartResolutionSupport() {
        cloudSupportCalls += 1;
        return [{ resolution: "1m", maxRange: "1W" }];
      },
    };
    const gloomProvider: DataProvider = {
      ...fallbackProvider,
      id: "gloom",
      name: "Gloom",
      priority: 1000,
      getChartResolutionSupport() {
        return [{ resolution: "1d", maxRange: "5Y" }];
      },
    };

    const router = new AssetDataRouter(gloomProvider, [cloudProvider]);

    expect(await router.getChartResolutionSupport("AAPL", "NASDAQ")).toEqual([
      { resolution: "1d", maxRange: "5Y" },
    ]);
    expect(cloudSupportCalls).toBe(0);
  });

  test("refreshes each history request type before falling back to its cached value", async () => {
    const dbPath = createTempDbPath("forced-history-refresh");
    const persistence = new AppPersistence(dbPath);
    const startDate = new Date("2026-03-28T09:30:00Z");
    const endDate = new Date("2026-03-28T16:00:00Z");
    const seedProvider: DataProvider = {
      ...fallbackProvider,
      async getPriceHistory() {
        return [{ date: endDate, close: 101 }];
      },
      async getPriceHistoryForResolution() {
        return [{ date: endDate, close: 102 }];
      },
      async getDetailedPriceHistory() {
        return [{ date: endDate, close: 103 }];
      },
    };
    const seedRouter = new AssetDataRouter(seedProvider, [], persistence.resources);
    await seedRouter.getPriceHistory("AAPL", "NASDAQ", "1Y");
    await seedRouter.getPriceHistoryForResolution("AAPL", "NASDAQ", "1Y", "1d");
    await seedRouter.getDetailedPriceHistory("AAPL", "NASDAQ", startDate, endDate, "15m");

    const calls = { range: 0, resolution: 0, detailed: 0 };
    const refreshProvider: DataProvider = {
      ...fallbackProvider,
      async getPriceHistory() {
        calls.range += 1;
        return [];
      },
      async getPriceHistoryForResolution() {
        calls.resolution += 1;
        return [];
      },
      async getDetailedPriceHistory() {
        calls.detailed += 1;
        return [];
      },
    };
    const refreshRouter = new AssetDataRouter(refreshProvider, [], persistence.resources);

    const range = await refreshRouter.getPriceHistory("AAPL", "NASDAQ", "1Y", { cacheMode: "refresh" });
    const resolution = await refreshRouter.getPriceHistoryForResolution(
      "AAPL",
      "NASDAQ",
      "1Y",
      "1d",
      { cacheMode: "refresh" },
    );
    const detailed = await refreshRouter.getDetailedPriceHistory(
      "AAPL",
      "NASDAQ",
      startDate,
      endDate,
      "15m",
      { cacheMode: "refresh" },
    );

    expect(calls).toEqual({ range: 1, resolution: 1, detailed: 1 });
    expect([range[0]?.close, resolution[0]?.close, detailed[0]?.close]).toEqual([101, 102, 103]);

    persistence.close();
  });

  test("preserves each history request type's missing-provider result", async () => {
    const router = new AssetDataRouter(null);
    const startDate = new Date("2026-03-28T09:30:00Z");
    const endDate = new Date("2026-03-28T16:00:00Z");

    await expect(router.getPriceHistory("AAPL", "NASDAQ", "1Y"))
      .rejects.toThrow("No history provider available for AAPL");
    await expect(router.getPriceHistoryForResolution("AAPL", "NASDAQ", "1Y", "1d"))
      .rejects.toThrow("No resolution-aware history provider available for AAPL");
    await expect(router.getDetailedPriceHistory("AAPL", "NASDAQ", startDate, endDate, "15m"))
      .resolves.toEqual([]);
  });

  test("falls back to later providers when detailed chart history is empty", async () => {
    const cloudProvider: DataProvider = {
      ...fallbackProvider,
      id: "cloud",
      name: "Cloud",
      priority: 100,
      async getDetailedPriceHistory() {
        return [];
      },
    };
    const gloomProvider: DataProvider = {
      ...fallbackProvider,
      id: "gloom",
      name: "Gloom",
      priority: 1000,
      async getDetailedPriceHistory() {
        return [{ date: new Date("2026-03-28T10:00:00Z"), close: 102 }];
      },
    };

    const router = new AssetDataRouter(gloomProvider, [cloudProvider]);
    const history = await router.getDetailedPriceHistory(
      "AAPL",
      "NASDAQ",
      new Date("2026-03-28T09:30:00Z"),
      new Date("2026-03-28T16:00:00Z"),
      "15m",
    );

    expect(history[0]?.close).toBe(102);
  });
});
