import { describe, expect, test } from "bun:test";
import { createDefaultConfig } from "../../types/config";
import { createBrowserConfigStore, BROWSER_DATA_DIR } from "./config-host";
import { JsonPersistence } from "../../data/json-persistence";
import { BROWSER_STORAGE_KEYS, SafeJsonStorage, type StorageLike } from "../../data/json-storage";
import { JsonTickerRepository } from "../../data/json-ticker-repository";
import { createTestTicker } from "../../test-support/ticker";
import { createTestBrokerAdapter } from "../../test-support/broker";
import { createMarginAccount } from "../../test-support/margin-account";
import { isBrokerAccountSnapshotKey, loadPersistedBrokerAccounts, persistBrokerAccounts } from "../../brokers/account-cache";

class MemoryStorage implements StorageLike {
  readonly values = new Map<string, string>();
  failWrites = false;
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) {
    if (this.failWrites) throw new DOMException("full", "QuotaExceededError");
    this.values.set(key, value);
  }
  removeItem(key: string) { this.values.delete(key); }
}

describe("browser local persistence", () => {
  test("falls back safely for malformed JSON and quota failures", () => {
    const storage = new MemoryStorage();
    storage.values.set("key", "{");
    const data = new SafeJsonStorage(storage, "key", { count: 0 });
    expect(data.get()).toEqual({ count: 0 });
    storage.values.set("wrong-shape", "[]");
    const shaped = new SafeJsonStorage(storage, "wrong-shape", { ok: true }, (value): value is { ok: boolean } => !!value && typeof value === "object" && !Array.isArray(value));
    expect(shaped.get()).toEqual({ ok: true });
    storage.failWrites = true;
    data.set({ count: 2 });
    expect(data.get()).toEqual({ count: 2 });
  });

  const getState = () => ({ config: createDefaultConfig(":memory:") });
  const create = (key: string) => ({
    createOnly: "portfolio" as const, collectionId: "main",
    choice: { key, name: key }, quote: { currency: "HKD", instrumentType: "EQUITY" },
  });

  test("create-only saves read shared storage at write time so another tab keeps its holding", async () => {
    const storage = new MemoryStorage();
    const firstTab = new JsonTickerRepository(storage);
    const secondTab = new JsonTickerRepository(storage);
    const holding = createTestTicker("0700", "Tencent", {
      exchange: "HKEX", currency: "HKD", portfolios: ["main"],
      positions: [{ portfolio: "main", shares: 6, avgCost: 300, currency: "HKD", broker: "manual" }],
    });
    await secondTab.saveTicker(holding);
    const staleConfirmation = createTestTicker("0700", "Tencent", {
      exchange: "HKEX", currency: "HKD", watchlists: ["w1"],
    });
    await expect(firstTab.saveTicker(staleConfirmation, create("0700:HKEX"), getState))
      .rejects.toThrow(/already exists/i);
    const reloaded = new JsonTickerRepository(storage);
    expect((await reloaded.loadTicker("0700"))?.metadata).toMatchObject(holding.metadata);

    await firstTab.saveTicker(createTestTicker("AAPL", "Apple"));
    expect((await new JsonTickerRepository(storage).loadTicker("0700"))?.metadata).toMatchObject(holding.metadata);
  });

  test("create-only rejects an equivalent holding and snapshot saves preserve another tab's edits", async () => {
    const storage = new MemoryStorage();
    const firstTab = new JsonTickerRepository(storage);
    const otherTab = new JsonTickerRepository(storage);
    await otherTab.saveTicker(createTestTicker("0700.HK", "Tencent", {
      exchange: "HKEX", currency: "HKD", portfolios: ["main"],
      positions: [{ portfolio: "main", shares: 8, avgCost: 290, currency: "HKD", broker: "manual" }],
    }));
    await expect(firstTab.saveTicker(createTestTicker("0700", "Tencent", {
      exchange: "HKEX", currency: "HKD", portfolios: ["main"],
    }), create("0700:HKEX"), getState)).rejects.toThrow(/already exists/i);
    expect(await new JsonTickerRepository(storage).loadTicker("0700")).toBeNull();

    const initial = createTestTicker("600519", "Kweichow Moutai", {
      exchange: "SSE", currency: "CNY", watchlists: ["w1"],
    });
    await firstTab.saveTicker(initial);
    const base = (await firstTab.loadTicker("600519"))!;
    const newer = createTestTicker("600519", "Kweichow Moutai", {
      exchange: "SSE", currency: "CNY", isin: "CNE0000018R8", watchlists: ["w1"], portfolios: ["main"],
      positions: [{ portfolio: "main", shares: 7, avgCost: 120, currency: "CNY", broker: "manual" }],
    });
    await otherTab.saveTicker(newer);
    await firstTab.saveTicker({ metadata: { ...base.metadata, watchlists: ["w1", "w2"] } }, {
      kind: "watchlist", collectionId: "w2", base, choice: { key: "600519:SSE", name: "Moutai", savedSymbol: "600519", verify: { currency: "CNY" } },
      quote: { currency: "CNY", instrumentType: "EQUITY" },
    }, () => ({ config: { ...getState().config, watchlists: [{ id: "w2", name: "Two" }] } }));
    expect((await new JsonTickerRepository(storage).loadTicker("600519"))?.metadata).toMatchObject({
      ticker: "600519", isin: "CNE0000018R8", watchlists: ["w1", "w2"], portfolios: ["main"],
      positions: [expect.objectContaining({ portfolio: "main", shares: 7, avgCost: 120 })],
    });
  });

  test("ordinary quota failures keep local edits but cannot verify a listing", async () => {
    const storage = new MemoryStorage();
    const app = new JsonTickerRepository(storage);
    storage.failWrites = true;
    const ticker = createTestTicker("AAPL");
    await app.saveTicker(ticker);
    expect(await app.loadTicker("AAPL")).toMatchObject(ticker);
    await expect(app.loadAllTickers("snapshot", ["AAPL"])).rejects.toThrow("write failed");
    expect(await app.loadTicker("AAPL")).toMatchObject(ticker);
  });

  test("guarded ticker writes never fall back to a cached document or acknowledge a failed save", async () => {
    const storage = new MemoryStorage();
    const first = new JsonTickerRepository(storage);
    const second = new JsonTickerRepository(storage);
    await first.createTicker(createTestTicker("A").metadata);
    await second.saveTicker(createTestTicker("B"));
    await first.deleteTicker("A");
    expect((await second.loadAllTickers()).map(row => row.metadata.ticker)).toEqual(["B"]);
    storage.failWrites = true;
    await expect(second.saveTicker(createTestTicker("C", "C", { exchange: "HKEX" }), create("C:HKEX"), getState)).rejects.toThrow("full");
    expect(await second.loadTicker("C")).toBeNull();
    storage.failWrites = false;
    storage.setItem(BROWSER_STORAGE_KEYS.tickers, "{");
    await expect(first.saveTicker(createTestTicker("D"), create("D:HKEX"), getState)).rejects.toThrow();
    expect(storage.getItem(BROWSER_STORAGE_KEYS.tickers)).toBe("{");
  });

  test("starts the first visit Raised and keeps a switch to Flat across visits", async () => {
    const storage = new MemoryStorage();
    const store = createBrowserConfigStore(storage);
    const fresh = await store.loadConfig(BROWSER_DATA_DIR);
    expect(fresh.style).toBe("raised");
    await store.saveConfig({ ...fresh, style: "flat" });
    const next = await createBrowserConfigStore(storage).loadConfig(BROWSER_DATA_DIR);
    expect(next.style).toBeUndefined();
  });

  test("normalizes config and persists tickers, plugin state, and session state", async () => {
    const storage = new MemoryStorage();
    storage.values.set(BROWSER_STORAGE_KEYS.config, JSON.stringify({ theme: 42 }));
    const configStore = createBrowserConfigStore(storage);
    const config = await configStore.loadConfig(BROWSER_DATA_DIR);
    expect(config.theme).toBe(createDefaultConfig(BROWSER_DATA_DIR).theme);
    expect(config.onboardingComplete).toBe(true);
    config.baseCurrency = "EUR";
    await configStore.saveConfig(config);
    expect((await configStore.loadConfig(BROWSER_DATA_DIR)).baseCurrency).toBe("EUR");

    const tickers = new JsonTickerRepository(storage);
    await tickers.createTicker(createTestTicker("AAPL", "Apple Inc.").metadata);
    expect((await new JsonTickerRepository(storage).loadTicker("aapl"))?.metadata.ticker).toBe("AAPL");

    const persistence = new JsonPersistence(storage);
    persistence.pluginState.set("alerts", "draft", { enabled: true }, 2);
    persistence.sessions.set("app", { focusedPaneId: "portfolio-list:main" }, 1);
    const restored = new JsonPersistence(storage);
    expect(restored.pluginState.get("alerts", "draft", 2)?.value).toEqual({ enabled: true });
    expect(restored.pluginState.get("alerts", "draft", 1)).toBeNull();
    expect(restored.sessions.get("app", 1)?.value).toEqual({ focusedPaneId: "portfolio-list:main" });
  });

  test("keeps a broker account snapshot across a reload, as it keeps the positions", () => {
    const storage = new MemoryStorage();
    const instance = { id: "signed-in-test", brokerType: "signed-in", label: "Test broker", config: { broker: "test" }, enabled: true };
    const broker = createTestBrokerAdapter({ id: "signed-in", listAccounts: async () => [] });
    const account = createMarginAccount();
    const persistence = new JsonPersistence(storage, { keepResource: isBrokerAccountSnapshotKey });
    persistBrokerAccounts(persistence.resources, instance, broker, [account]);
    persistence.resources.set({ namespace: "plugin:signed-in", kind: "quote", entityKey: "AAA" }, { price: 1 }, {
      cachePolicy: { staleMs: 1_000, expireMs: 60_000 },
    });

    const reloaded = new JsonPersistence(storage, { keepResource: isBrokerAccountSnapshotKey });
    expect(loadPersistedBrokerAccounts(reloaded.resources, instance, broker)).toEqual([account]);
    expect(reloaded.resources.get({ namespace: "plugin:signed-in", kind: "quote", entityKey: "AAA" })).toBeNull();
  });
});
