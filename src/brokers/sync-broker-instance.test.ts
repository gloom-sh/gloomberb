import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultConfig, type AppConfig, type BrokerInstanceConfig } from "../types/config";
import type { BrokerAdapter } from "../types/broker";
import type { Portfolio, TickerRecord } from "../types/ticker";
import type { BrokerAccount } from "../types/trading";
import { hydrateTickerMetadata } from "../tickers/metadata";
import { accountsShownFor, withoutExcludedAccountPortfolios } from "./broker-portfolio-sync";
import { AppPersistence } from "../data/app-persistence";
import { loadConfig } from "../data/config/store";
import { TickerRepository } from "../data/ticker-repository";
import { getColumnValue, getSortValue } from "../portfolio/column-values";
import { showCollection } from "../plugins/builtin/portfolio/portfolio-list/cli/render";
import { getCollectionEntries, getPortfolioPaneSettings, resolveScopedCollectionEntries } from "../plugins/builtin/portfolio/portfolio-list/settings";
import { createTestDataProvider, createTestQuote } from "../test-support/data-provider";
import { bindPluginRegistryRuntimeAccess } from "../app/runtime/plugin-bindings";
import { MemoryResourceStore } from "../data/memory-resource-store";
import type { PluginRegistry } from "../plugins/registry";
import { appReducer, createInitialState, type AppAction, type AppState } from "../state/app/context";
import { clearPersistedBrokerAccounts, getBrokerAccountCacheSourceKey, loadPersistedBrokerAccountMap, loadPersistedBrokerAccounts, peekPersistedBrokerAccounts, persistBrokerAccounts } from "./account-cache";
import { cloudDataScope, publicTicker } from "../sync/local-only";
import { buildASKGUserData } from "../plugins/builtin/cloud/askg/user-data";
import { signedInBrokerPortfolioId, visibleBrokerPortfolio, withVisibleBrokerHoldings, withVisibleBrokerPortfolios } from "./signed-in/portfolio-scope";
import { createSignedInBrokerAdapter as createAdapter, type SignedInBrokerAdapterDeps } from "./signed-in/adapter";
import { ApiRequestError } from "../api-client/errors";
import { apiClient } from "../api-client";
import { BrokerSyncCoordinator } from "./sync-coordinator";
import {
  restoreBrokerPortfoliosFromTickerPositions,
  syncBrokerInstance,
  syncBrokerInstances,
} from "./sync-broker-instance";
import { createTestTicker } from "../test-support/ticker";
import { JsonTickerRepository } from "../data/json-ticker-repository";
import { createTestCliContext } from "../test-support/cli-context";

function createSignedInBrokerAdapter(deps: Partial<SignedInBrokerAdapterDeps> = {}) {
  const { signal } = new AbortController();
  return createAdapter({ getSessionSignal: () => signal, ...deps });
}

function createBrokerInstance(): BrokerInstanceConfig {
  return {
    id: "demo-broker",
    brokerType: "demo",
    label: "Demo Broker",
    config: { apiKey: "demo-key" },
    enabled: true,
  };
}

function createBrokerInstanceWithId(id: string): BrokerInstanceConfig {
  return {
    id,
    brokerType: "demo",
    label: id,
    config: { apiKey: `${id}-key` },
    enabled: true,
  };
}

function createBrokerTicker(instanceId: string, accountId: string): TickerRecord {
  const portfolioId = `broker:${instanceId}:${accountId}`;
  return createTestTicker("AAPL", "Apple Inc.", {
    portfolios: [portfolioId],
    positions: [{
      portfolio: portfolioId,
      shares: 12,
      avgCost: 180,
      currency: "USD",
      broker: "demo",
      brokerInstanceId: instanceId,
      brokerAccountId: accountId,
    }],
    broker_contracts: [],
  });
}

function createDemoBroker(): BrokerAdapter {
  return {
    id: "demo",
    name: "Demo Broker",
    configSchema: [{ key: "apiKey", label: "API Key", type: "text", required: true }],
    validate: async () => true,
    listAccounts: async () => [{ accountId: "ACC-1", name: "Primary", currency: "USD" }],
    importPositions: async () => [{
      ticker: "AAPL",
      exchange: "NASDAQ",
      shares: 12,
      avgCost: 180,
      currency: "USD",
      accountId: "ACC-1",
      name: "Apple Inc.",
      assetCategory: "STK",
    }],
  };
}

test("signed-in broker snapshots and holdings restore only for the verified owner", async () => {
  const directory = await mkdtemp(join(tmpdir(), "broker-ownership-"));
  const path = join(directory, "resources.sqlite");
  const instance = { ...createBrokerInstance(), id: "signed-in-demo", brokerType: "signed-in" };
  const config = createDefaultConfig(directory);
  config.brokerInstances = [instance];
  config.portfolios.push({ id: `broker:${instance.id}:legacy`, name: "Unknown owner", currency: "USD", brokerInstanceId: instance.id });
  const demo = createDemoBroker();
  const broker = { ...demo, listAccounts: async () => [{ accountId: "ACC-1", name: "First owner", currency: "USD" }] };
  const brokers = new Map([[instance.brokerType, broker]]);
  const tickerRepository = new JsonTickerRepository();
  let persistence = new AppPersistence(path);
  try {
    const legacyAccounts = [{ accountId: "ACC-1", name: "Saved account", currency: "USD" }];
    persistence.resources.set({
      namespace: "plugin:signed-in", kind: "account-snapshot", entityKey: instance.id,
      sourceKey: getBrokerAccountCacheSourceKey(instance, broker),
    }, { accounts: legacyAccounts }, {
      schemaVersion: 1, cachePolicy: { staleMs: 60_000, expireMs: 60_000 },
    });
    expect(peekPersistedBrokerAccounts(persistence.resources, instance)).toEqual(legacyAccounts);
    expect(peekPersistedBrokerAccounts(persistence.resources, instance, "first")).toEqual(legacyAccounts);
    expect(loadPersistedBrokerAccountMap(persistence.resources, [instance], brokers, "first"))
      .toEqual({ [instance.id]: legacyAccounts });
    const sync = (cloudAccountId: string, currentConfig = config) => syncBrokerInstance({
      config: currentConfig, instanceId: instance.id, brokers, tickerRepository, resources: persistence.resources, cloudAccountId,
    });
    const first = await sync("first");
    expect(peekPersistedBrokerAccounts(persistence.resources, instance)).toBeNull();
    expect(loadPersistedBrokerAccountMap(persistence.resources, [instance], brokers, "second")).toEqual({});
    let live = appReducer(createInitialState(first.config), { type: "SET_SIGNED_IN_BROKER_ACCOUNTS", cloudAccountId: "first", accounts: { [instance.id]: first.brokerAccounts } });
    expect(live.brokerAccounts[instance.id]).toEqual(first.brokerAccounts);
    live = appReducer(live, { type: "SET_SIGNED_IN_BROKER_ACCOUNTS", accounts: {} });
    live = appReducer(live, { type: "SET_SIGNED_IN_BROKER_ACCOUNTS", cloudAccountId: "second", accounts: {} });
    live = appReducer(live, { type: "SET_BROKER_ACCOUNTS", instanceId: instance.id, cloudAccountId: "first", accounts: first.brokerAccounts });
    expect(live.brokerAccounts).toEqual({});
    expect(buildASKGUserData({ config: live.config, cloudAccountId: "second", brokerAccounts: live.brokerAccounts })).not.toHaveProperty("brokerAccounts");
    expect(buildASKGUserData({ config: live.config, cloudAccountId: "second" })?.portfolios?.map(({ id }) => id)).toEqual(["main"]);

    brokers.set(instance.brokerType, { ...broker, listAccounts: async () => [{ accountId: "ACC-1", name: "Second owner", currency: "USD" }] });
    const second = await sync("second", first.config);
    expect(second.portfolioIds[0]).not.toBe(first.portfolioIds[0]);
    persistence.close();
    persistence = new AppPersistence(path);
    expect(peekPersistedBrokerAccounts(persistence.resources, instance)).toBeNull();
    expect(peekPersistedBrokerAccounts(persistence.resources, instance, "unrelated")).toBeNull();
    expect(loadPersistedBrokerAccountMap(persistence.resources, [instance], brokers, "unrelated")).toEqual({});
    for (const [owner, result] of [["first", first], ["second", second]] as const) {
      const brokerAccounts = loadPersistedBrokerAccountMap(persistence.resources, [instance], brokers, owner);
      expect(brokerAccounts[instance.id]).toEqual(result.brokerAccounts);
      const savedConfig = JSON.parse(JSON.stringify(second.config)) as AppConfig;
      const userData = buildASKGUserData({ config: savedConfig, cloudAccountId: owner, brokerAccounts });
      expect(userData?.portfolios?.filter(({ kind }) => kind === "broker").map(({ id }) => id)).toEqual(result.portfolioIds);
      expect(userData?.brokerAccounts?.[0]?.portfolioId).toBe(result.portfolioIds[0]);
      const ticker = (await tickerRepository.loadTicker("AAPL"))!;
      const holdings = publicTicker(ticker, cloudDataScope(savedConfig, owner));
      expect(holdings.metadata.positions.map(({ portfolio }) => portfolio)).toEqual(result.portfolioIds);
      expect(withVisibleBrokerHoldings(ticker, visibleBrokerPortfolio(savedConfig, owner)).metadata.positions)
        .toEqual(holdings.metadata.positions);
    }
    clearPersistedBrokerAccounts(persistence.resources, instance, "second");
    expect(peekPersistedBrokerAccounts(persistence.resources, instance, "first")).toEqual(first.brokerAccounts);
  } finally {
    persistence.close();
    await rm(directory, { recursive: true, force: true });
  }
});

function createMultiAccountDemoBroker(): BrokerAdapter {
  return {
    id: "demo",
    name: "Demo Broker",
    configSchema: [{ key: "apiKey", label: "API Key", type: "text", required: true }],
    validate: async () => true,
    listAccounts: async (instance) => [{
      accountId: instance.id === "demo-work" ? "WORK" : "PERSONAL",
      name: instance.id === "demo-work" ? "Work" : "Personal",
      currency: "USD",
    }],
    importPositions: async (instance) => [{
      ticker: instance.id === "demo-work" ? "AAPL" : "MSFT",
      exchange: "NASDAQ",
      shares: instance.id === "demo-work" ? 12 : 8,
      avgCost: instance.id === "demo-work" ? 180 : 310,
      currency: "USD",
      accountId: instance.id === "demo-work" ? "WORK" : "PERSONAL",
      name: instance.id === "demo-work" ? "Apple Inc." : "Microsoft Corp.",
      assetCategory: "STK",
    }],
  };
}

describe("syncBrokerInstance", () => {
  test("keeps what the broker resolved during any sync, so a spent setup token is not needed again", async () => {
    const adapter = createDemoBroker();
    let resolved: Record<string, unknown> | null = { apiKey: "", accessUrl: "https://user:pass@bridge.example/simplefin" };
    adapter.getPersistedConfigUpdate = () => {
      const update = resolved;
      resolved = null;
      return update;
    };
    const config = { ...createDefaultConfig("/unused-resolved-config"), portfolios: [], brokerInstances: [createBrokerInstance()] };
    const brokers = new Map([["demo", adapter]]);
    const first = await syncBrokerInstance({ config, instanceId: "demo-broker", brokers, tickerRepository: new JsonTickerRepository() });
    expect(first.config.brokerInstances[0]!.config).toEqual({ apiKey: "", accessUrl: "https://user:pass@bridge.example/simplefin" });

    // A later sync with nothing new to keep leaves the saved value alone.
    const second = await syncBrokerInstance({ config: first.config, instanceId: "demo-broker", brokers, tickerRepository: new JsonTickerRepository() });
    expect(second.config.brokerInstances[0]!.config.accessUrl).toBe("https://user:pass@bridge.example/simplefin");
  });

  test("preserves unavailable imported cost across serialization and replaces it only on source recovery", async () => {
    const repository = new JsonTickerRepository();
    let sourceCost: number | undefined;
    const adapter = createDemoBroker();
    adapter.importPositions = async () => [{ ticker: "AAPL", exchange: "NASDAQ", shares: 10,
      currency: "USD", accountId: "ACC-1", avgCost: sourceCost, unrealizedPnl: 200, marketValue: 1200 }];
    let config = { ...createDefaultConfig("/unused-import-cost"), portfolios: [], brokerInstances: [createBrokerInstance()] };
    for (const cost of [undefined, Number.NaN, Infinity, 0, 100, undefined]) {
      sourceCost = cost;
      const result = await syncBrokerInstance({ config, instanceId: "demo-broker", brokers: new Map([["demo", adapter]]), tickerRepository: repository });
      config = result.config as typeof config;
      const imported = result.tickers.get("AAPL")!;
      const reloaded = hydrateTickerMetadata(JSON.parse(JSON.stringify(imported.metadata)));
      expect(imported.metadata.positions[0]!.avgCost).toBe(Number.isFinite(cost) ? cost : undefined);
      expect(reloaded.positions[0]!.avgCost).toBe(Number.isFinite(cost) ? cost : undefined);
      expect(reloaded.positions[0]).toMatchObject({ shares: 10, unrealizedPnl: 200, marketValue: 1200 });
      expect(reloaded.positions).toHaveLength(1);
    }
  });

  test("retains supplied acquisition dates through resync, persistence, holding age and portfolio exports", async () => {
    const persistence = new AppPersistence(":memory:");
    const tickerRepository = new TickerRepository(persistence.tickers);
    const adapter = createDemoBroker();
    const portfolioId = "broker:demo-broker:ACC-1";
    const column = { id: "held", label: "HELD", width: 8, align: "right" as const };
    const now = Date.UTC(2026, 8, 12, 12);
    const context = { activeTab: portfolioId, baseCurrency: "USD", exchangeRates: new Map([["USD", 1]]), now };
    let config = { ...createDefaultConfig("/unused-acquisition-date"), portfolios: [], brokerInstances: [createBrokerInstance()] };
    try {
      for (const [shares, avgCost, dateAcquired, held] of [
        [10, 100, "2020-01-02", "6.7y"],
        [20, 50, "2020-01-02", "6.7y"],
        [20, 50, undefined, "—"],
        [20, 50, "not-a-date", "—"],
      ] as const) {
        adapter.importPositions = async () => [{ ticker: "AAPL", exchange: "NASDAQ", accountId: "ACC-1",
          shares, avgCost, currency: "USD", dateAcquired }];
        const synced = await syncBrokerInstance({ config, instanceId: "demo-broker", brokers: new Map([["demo", adapter]]), tickerRepository });
        config = synced.config as typeof config;
        const reloaded = (await tickerRepository.loadTicker("AAPL"))!;
        expect(reloaded.metadata.positions).toHaveLength(1);
        expect(reloaded.metadata.positions[0]).toMatchObject({ shares, avgCost });
        expect(reloaded.metadata.positions[0]!.dateAcquired).toBe(dateAcquired);
        expect(getColumnValue(column, reloaded, undefined, context).text).toBe(held);
        expect(getSortValue(column, reloaded, undefined, context)).toBe(held === "—" ? null : 2445);
        const cli = createTestCliContext({ config, store: tickerRepository,
          dataProvider: createTestDataProvider({ getQuote: async () => createTestQuote({ price: 60, previousClose: 60, lastUpdated: now }) }) }, { format: "json" });
        await showCollection(portfolioId, cli.context);
        expect((cli.printed[0]?.result.data as Array<{ dateAcquired: string | null }>)[0]!.dateAcquired).toBe(dateAcquired ?? null);
      }
    } finally {
      persistence.close();
    }
  });

  test("creates broker portfolios and imports positions into local tickers", async () => {
    const config = {
      ...createDefaultConfig("/tmp/gloomberb-sync-broker-instance"),
      portfolios: [],
      brokerInstances: [createBrokerInstance()],
    };
    const tickerRepository = new JsonTickerRepository();

    const result = await syncBrokerInstance({
      config,
      instanceId: "demo-broker",
      brokers: new Map([["demo", createDemoBroker()]]),
      tickerRepository,
    });

    expect(result.portfolioIds).toEqual(["broker:demo-broker:ACC-1"]);
    expect(result.config.portfolios).toEqual([
      {
        id: "broker:demo-broker:ACC-1",
        name: "Primary",
        currency: "USD",
        brokerId: "demo",
        brokerInstanceId: "demo-broker",
        brokerAccountId: "ACC-1",
        lastSyncedAt: expect.any(Number),
      },
    ]);
    expect(result.config.brokerInstances[0]?.lastSyncedAt).toEqual(expect.any(Number));
    expect(result.positions).toHaveLength(1);
    expect(result.addedTickers).toHaveLength(1);
    expect(result.tickers.get("AAPL")?.metadata.positions).toEqual([
      expect.objectContaining({
        portfolio: "broker:demo-broker:ACC-1",
        broker: "demo",
        shares: 12,
        brokerInstanceId: "demo-broker",
        brokerAccountId: "ACC-1",
      }),
    ]);
  });

  test("leaves an account linked through SnapTrade to the profile that holds it under its own number", async () => {
    const gateway: BrokerAdapter = {
      ...createDemoBroker(),
      listAccounts: async () => [{ accountId: "U1234567", name: "IBKR", currency: "USD" }],
      importPositions: async () => [{ ticker: "AAPL", exchange: "NASDAQ", shares: 12, avgCost: 180, currency: "USD", accountId: "U1234567" }],
    };
    const aggregator: BrokerAdapter = {
      ...createDemoBroker(),
      id: "aggregator",
      listAccounts: async () => [
        { accountId: "st-ibkr", name: "Interactive Brokers ····4567", currency: "USD", brokerageAccountId: "u1234567" },
        { accountId: "st-rh", name: "Robinhood ····8443", currency: "USD", brokerageAccountId: "5RH18443" },
      ],
      importPositions: async () => [
        { ticker: "AAPL", exchange: "NASDAQ", shares: 12, avgCost: 180, currency: "USD", accountId: "st-ibkr" },
        { ticker: "MSFT", exchange: "NASDAQ", shares: 3, avgCost: 300, currency: "USD", accountId: "st-rh" },
      ],
    };
    const brokers = new Map([["demo", gateway], ["aggregator", aggregator]]);
    const tickerRepository = new JsonTickerRepository();
    let config: AppConfig = {
      ...createDefaultConfig("/tmp/gloomberb-sync-own-number"),
      portfolios: [],
      brokerInstances: [
        { ...createBrokerInstance(), id: "gateway" },
        { id: "snaptrade", brokerType: "aggregator", label: "SnapTrade", config: { apiKey: "key" }, enabled: true },
      ],
    };
    const sync = async (instanceId: string) => {
      const result = await syncBrokerInstance({ config, instanceId, brokers, tickerRepository });
      config = result.config;
      return result;
    };

    // Synced before the gateway holds the account, then after.
    expect((await sync("snaptrade")).portfolioIds).toEqual(["broker:snaptrade:st-ibkr", "broker:snaptrade:st-rh"]);
    await sync("gateway");
    const result = await sync("snaptrade");

    expect(result.portfolioIds).toEqual(["broker:snaptrade:st-rh"]);
    expect(result.brokerAccounts.map((account) => account.accountId)).toEqual(["st-rh"]);
    expect(config.portfolios.map((portfolio) => portfolio.id).sort()).toEqual(["broker:gateway:U1234567", "broker:snaptrade:st-rh"]);
    expect(result.tickers.get("AAPL")?.metadata.positions.map((position) => position.portfolio)).toEqual(["broker:gateway:U1234567"]);
    // Wherever the profile's live accounts are listed (Brokers, the ticket), the same account is left out.
    const linked = config.brokerInstances.find((instance) => instance.id === "snaptrade")!;
    expect(accountsShownFor(config, linked, await aggregator.listAccounts!(linked)).map((account) => account.accountId)).toEqual(["st-rh"]);
  });

  test("fails cleanly when the broker account cache cannot be persisted", async () => {
    const config = {
      ...createDefaultConfig("/tmp/gloomberb-sync-broker-persistence-error"),
      portfolios: [],
      brokerInstances: [createBrokerInstance()],
    };
    const tickerRepository = new JsonTickerRepository();

    await expect(syncBrokerInstance({
      config,
      instanceId: "demo-broker",
      brokers: new Map([["demo", createDemoBroker()]]),
      tickerRepository,
      resources: {
        get: () => null,
        list: () => [],
        set: () => { throw new Error("disk full"); },
        delete: () => {},
      } as any,
    })).rejects.toThrow("disk full");

    expect(await tickerRepository.loadTicker("AAPL")).toBeNull();
  });

  test("imports account and position data from one broker portfolio snapshot", async () => {
    const instance = createBrokerInstance();
    const config = {
      ...createDefaultConfig("/tmp/gloomberb-sync-broker-snapshot"),
      portfolios: [],
      brokerInstances: [instance],
    };
    const tickerRepository = new JsonTickerRepository();
    const persistence = new AppPersistence(":memory:");
    let listAccountsCalled = false;
    let importPositionsCalled = false;
    const broker: BrokerAdapter = {
      ...createDemoBroker(),
      listAccounts: async () => {
        listAccountsCalled = true;
        return [];
      },
      importPositions: async () => {
        importPositionsCalled = true;
        return [];
      },
      importPortfolioSnapshot: async () => ({
        accounts: [{
          accountId: "ACC-1",
          name: "Snapshot Account",
          currency: "USD",
          netLiquidation: 125_000,
          grossPositionValue: 175_000,
          totalCashValue: -50_000,
        }],
        positions: [{
          ticker: "AAPL",
          exchange: "NASDAQ",
          shares: 12,
          avgCost: 180,
          currency: "USD",
          accountId: "ACC-1",
          name: "Apple Inc.",
          assetCategory: "STK",
        }],
      }),
    };

    try {
      const result = await syncBrokerInstance({
        config,
        instanceId: "demo-broker",
        brokers: new Map([["demo", broker]]),
        tickerRepository,
        resources: persistence.resources,
      });

      expect(listAccountsCalled).toBe(false);
      expect(importPositionsCalled).toBe(false);
      expect(result.brokerAccounts[0]?.netLiquidation).toBe(125_000);
      expect(result.positions).toHaveLength(1);
      expect(loadPersistedBrokerAccounts(persistence.resources, instance, broker)).toEqual(result.brokerAccounts);
    } finally {
      persistence.close();
    }
  });

  test("stages broker cache and ticker writes until a cancellation-safe commit", async () => {
    const instance = createBrokerInstance();
    const config = {
      ...createDefaultConfig("/tmp/gloomberb-sync-broker-cancel"),
      portfolios: [],
      brokerInstances: [instance],
    };
    const tickerRepository = new JsonTickerRepository();
    const persistence = new AppPersistence(":memory:");
    const abortController = new AbortController();

    try {
      const result = await syncBrokerInstance({
        config,
        instanceId: instance.id,
        brokers: new Map([["demo", createDemoBroker()]]),
        tickerRepository,
        resources: persistence.resources,
        signal: abortController.signal,
        deferPersistence: true,
      });

      expect(await tickerRepository.loadAllTickers()).toEqual([]);
      expect(loadPersistedBrokerAccounts(persistence.resources, instance, createDemoBroker())).toBeNull();

      abortController.abort();
      await expect(result.commit()).rejects.toThrow("Broker import was cancelled.");

      expect(await tickerRepository.loadAllTickers()).toEqual([]);
      expect(loadPersistedBrokerAccounts(persistence.resources, instance, createDemoBroker())).toBeNull();
    } finally {
      persistence.close();
    }
  });

  test("preserves the last account snapshot when a broker portfolio snapshot fails", async () => {
    const instance = createBrokerInstance();
    const config = {
      ...createDefaultConfig("/tmp/gloomberb-sync-broker-snapshot-failure"),
      portfolios: [],
      brokerInstances: [instance],
    };
    const tickerRepository = new JsonTickerRepository();
    const persistence = new AppPersistence(":memory:");
    const broker: BrokerAdapter = {
      ...createDemoBroker(),
      importPortfolioSnapshot: async () => {
        throw new Error("account snapshot unavailable");
      },
    };

    try {
      persistBrokerAccounts(persistence.resources, instance, broker, [{
        accountId: "ACC-1",
        name: "Stale Account",
        currency: "USD",
        netLiquidation: 99_000,
      }]);

      await expect(syncBrokerInstance({
        config,
        instanceId: "demo-broker",
        brokers: new Map([["demo", broker]]),
        tickerRepository,
        resources: persistence.resources,
      })).rejects.toThrow("account snapshot unavailable");

      expect(loadPersistedBrokerAccounts(persistence.resources, instance, broker)).toEqual([{
        accountId: "ACC-1",
        name: "Stale Account",
        currency: "USD",
        netLiquidation: 99_000,
      }]);
    } finally {
      persistence.close();
    }
  });

  test("preserves broker portfolios across sequential profile syncs", async () => {
    const config = {
      ...createDefaultConfig("/tmp/gloomberb-sync-broker-instances"),
      portfolios: [],
      brokerInstances: [
        createBrokerInstanceWithId("demo-work"),
        createBrokerInstanceWithId("demo-personal"),
      ],
    };
    const tickerRepository = new JsonTickerRepository();

    const result = await syncBrokerInstances({
      config,
      brokers: new Map([["demo", createMultiAccountDemoBroker()]]),
      tickerRepository,
      existingTickers: new Map(),
    });

    expect(result.errors).toEqual([]);
    expect(result.config.portfolios.map((portfolio) => portfolio.id)).toEqual([
      "broker:demo-work:WORK",
      "broker:demo-personal:PERSONAL",
    ]);
    expect(result.tickers.get("AAPL")?.metadata.positions[0]).toEqual(expect.objectContaining({
      portfolio: "broker:demo-work:WORK",
      brokerInstanceId: "demo-work",
      brokerAccountId: "WORK",
    }));
    expect(result.tickers.get("MSFT")?.metadata.positions[0]).toEqual(expect.objectContaining({
      portfolio: "broker:demo-personal:PERSONAL",
      brokerInstanceId: "demo-personal",
      brokerAccountId: "PERSONAL",
    }));
  });

  test("removes stale broker portfolios and positions for the same profile when account ids change", async () => {
    const stalePortfolioId = "broker:demo-broker:OLD-ALIAS";
    const currentPortfolioId = "broker:demo-broker:ACC-1";
    const config = {
      ...createDefaultConfig("/tmp/gloomberb-sync-broker-stale-account"),
      portfolios: [
        { id: stalePortfolioId, name: "OLD-ALIAS", currency: "USD", brokerId: "demo", brokerInstanceId: "demo-broker", brokerAccountId: "OLD-ALIAS" },
      ],
      brokerInstances: [createBrokerInstance()],
    };
    const tickerRepository = new JsonTickerRepository(undefined, [createTestTicker("AAPL", "Apple Inc.", {
      portfolios: [stalePortfolioId],
      positions: [{
        portfolio: stalePortfolioId,
        shares: 10,
        avgCost: 170,
        currency: "USD",
        broker: "demo",
        brokerInstanceId: "demo-broker",
        brokerAccountId: "OLD-ALIAS",
      }],
      broker_contracts: [{ brokerId: "demo", brokerInstanceId: "demo-broker", conId: 123, symbol: "AAPL" }],
    })]);

    const result = await syncBrokerInstance({
      config,
      instanceId: "demo-broker",
      brokers: new Map([["demo", createDemoBroker()]]),
      tickerRepository,
    });

    expect(result.config.portfolios.map((portfolio) => portfolio.id)).toEqual([currentPortfolioId]);
    expect(result.tickers.get("AAPL")?.metadata.portfolios).toEqual([currentPortfolioId]);
    expect(result.tickers.get("AAPL")?.metadata.positions).toEqual([
      expect.objectContaining({
        portfolio: currentPortfolioId,
        brokerInstanceId: "demo-broker",
        brokerAccountId: "ACC-1",
        shares: 12,
      }),
    ]);
    expect(result.tickers.get("AAPL")?.metadata.broker_contracts).toEqual([]);
  });

  test("reuses a broker account portfolio across Flex and Gateway profiles", async () => {
    const flexInstance: BrokerInstanceConfig = {
      ...createBrokerInstanceWithId("demo-flex"),
      connectionMode: "flex",
      config: { connectionMode: "flex", apiKey: "flex-key" },
    };
    const gatewayInstance: BrokerInstanceConfig = {
      ...createBrokerInstanceWithId("demo-gateway"),
      connectionMode: "gateway",
      config: { connectionMode: "gateway", apiKey: "gateway-key" },
    };
    const flexPortfolioId = "broker:demo-flex:ACC-1";
    const staleGatewayPortfolioId = "broker:demo-gateway:ACC-1";
    const config = {
      ...createDefaultConfig("/tmp/gloomberb-sync-broker-shared-account"),
      portfolios: [
        { id: flexPortfolioId, name: "Primary", currency: "USD", brokerId: "demo", brokerInstanceId: "demo-flex", brokerAccountId: "ACC-1" },
        { id: staleGatewayPortfolioId, name: "Primary", currency: "USD", brokerId: "demo", brokerInstanceId: "demo-gateway", brokerAccountId: "ACC-1" },
      ],
      brokerInstances: [flexInstance, gatewayInstance],
    };
    const tickerRepository = new JsonTickerRepository(undefined, [createTestTicker("AAPL", "Apple Inc.", {
      portfolios: [flexPortfolioId, staleGatewayPortfolioId],
      positions: [
        {
          portfolio: flexPortfolioId,
          shares: 10,
          avgCost: 170,
          currency: "USD",
          broker: "demo",
          brokerInstanceId: "demo-flex",
          brokerAccountId: "ACC-1",
        },
        {
          portfolio: staleGatewayPortfolioId,
          shares: 11,
          avgCost: 171,
          currency: "USD",
          broker: "demo",
          brokerInstanceId: "demo-gateway",
          brokerAccountId: "ACC-1",
        },
      ],
      broker_contracts: [],
    })]);

    const result = await syncBrokerInstance({
      config,
      instanceId: "demo-gateway",
      brokers: new Map([["demo", createDemoBroker()]]),
      tickerRepository,
    });

    expect(result.portfolioIds).toEqual([flexPortfolioId]);
    expect(result.config.portfolios).toEqual([{
      id: flexPortfolioId,
      name: "Primary",
      currency: "USD",
      brokerId: "demo",
      brokerInstanceId: "demo-gateway",
      brokerAccountId: "ACC-1",
      lastSyncedAt: expect.any(Number),
    }]);
    expect(result.config.brokerInstances.find((instance) => instance.id === "demo-gateway")?.lastSyncedAt)
      .toEqual(expect.any(Number));
    expect(result.tickers.get("AAPL")?.metadata.portfolios).toEqual([flexPortfolioId]);
    expect(result.tickers.get("AAPL")?.metadata.positions).toEqual([
      expect.objectContaining({
        portfolio: flexPortfolioId,
        shares: 12,
        brokerInstanceId: "demo-gateway",
        brokerAccountId: "ACC-1",
      }),
    ]);
  });

  test("Gateway taking over a Flex portfolio keeps what Flex imported there, and Flex still syncs into it", async () => {
    const flex: BrokerInstanceConfig = {
      ...createBrokerInstanceWithId("demo-flex"),
      connectionMode: "flex",
      config: { connectionMode: "flex", apiKey: "flex-key" },
    };
    const gateway: BrokerInstanceConfig = {
      ...createBrokerInstanceWithId("demo-gateway"),
      connectionMode: "gateway",
      config: { connectionMode: "gateway", apiKey: "gateway-key" },
    };
    const portfolioId = "broker:demo-flex:ACC-1";
    const flexPosition = (ticker: string, shares: number): TickerRecord => createTestTicker(ticker, ticker, {
      portfolios: [portfolioId],
      positions: [{ portfolio: portfolioId, shares, avgCost: 100, currency: "USD", broker: "demo", brokerInstanceId: "demo-flex", brokerAccountId: "ACC-1" }],
      broker_contracts: [],
    });
    const config = {
      ...createDefaultConfig("/tmp/gloomberb-sync-gateway-over-flex"),
      portfolios: [{ id: portfolioId, name: "Primary", currency: "USD", brokerId: "demo", brokerInstanceId: "demo-flex", brokerAccountId: "ACC-1" }],
      brokerInstances: [flex, gateway],
    };
    const tickerRepository = new JsonTickerRepository(undefined, [flexPosition("AAPL", 10), flexPosition("MSFT", 5)]);
    const flexBroker: BrokerAdapter = {
      ...createDemoBroker(),
      importPositions: async () => [
        { ticker: "AAPL", exchange: "NASDAQ", shares: 10, avgCost: 100, currency: "USD", accountId: "ACC-1" },
        { ticker: "MSFT", exchange: "NASDAQ", shares: 5, avgCost: 100, currency: "USD", accountId: "ACC-1" },
      ],
    };

    const gatewaySync = await syncBrokerInstance({
      config,
      instanceId: "demo-gateway",
      brokers: new Map([["demo", createDemoBroker()]]),
      tickerRepository,
    });

    expect(gatewaySync.config.portfolios).toEqual([expect.objectContaining({ id: portfolioId, brokerInstanceId: "demo-gateway" })]);
    expect(gatewaySync.tickers.get("AAPL")?.metadata.positions).toEqual([
      expect.objectContaining({ portfolio: portfolioId, shares: 12, brokerInstanceId: "demo-gateway" }),
    ]);
    // Gateway does not report MSFT; Flex's position stays, as it did before sign-in existed.
    expect(gatewaySync.tickers.get("MSFT")?.metadata.positions).toEqual([
      expect.objectContaining({ portfolio: portfolioId, shares: 5, brokerInstanceId: "demo-flex" }),
    ]);
    expect(gatewaySync.tickers.get("MSFT")?.metadata.portfolios).toEqual([portfolioId]);

    const flexSync = await syncBrokerInstance({
      config: gatewaySync.config,
      instanceId: "demo-flex",
      brokers: new Map([["demo", flexBroker]]),
      tickerRepository,
      existingTickers: gatewaySync.tickers,
    });

    expect(flexSync.portfolioIds).toEqual([portfolioId]);
    expect(flexSync.tickers.get("AAPL")?.metadata.positions).toEqual([
      expect.objectContaining({ portfolio: portfolioId, shares: 10, brokerInstanceId: "demo-flex" }),
    ]);
  });

  test("restores missing broker portfolios from existing ticker positions", () => {
    const config = {
      ...createDefaultConfig("/tmp/gloomberb-restore-broker-portfolios"),
      portfolios: [],
      brokerInstances: [createBrokerInstanceWithId("demo-work")],
    };

    const restored = restoreBrokerPortfoliosFromTickerPositions(config, [
      createBrokerTicker("demo-work", "WORK"),
    ]);

    expect(restored.portfolios).toEqual([{
      id: "broker:demo-work:WORK",
      name: "WORK",
      currency: "USD",
      brokerId: "demo",
      brokerInstanceId: "demo-work",
      brokerAccountId: "WORK",
    }]);
    expect(restoreBrokerPortfoliosFromTickerPositions(restored, [
      createBrokerTicker("demo-work", "WORK"),
    ])).toBe(restored);
  });
});

describe("leaving an account out of a profile", () => {
  const profile: BrokerInstanceConfig = {
    id: "snaptrade", brokerType: "signed-in", label: "SnapTrade", connectionMode: "snaptrade", config: {}, enabled: true,
  };
  const individualId = "broker:snaptrade:ST-IND";
  const iraId = "broker:snaptrade:ST-IRA";
  const withChoice = (config: AppConfig, excludedAccounts: BrokerInstanceConfig["excludedAccounts"]): AppConfig => ({
    ...config,
    brokerInstances: config.brokerInstances.map((instance) => instance.id === profile.id ? { ...instance, excludedAccounts } : instance),
  });

  test("drops the account's portfolio and positions, keeps what was entered by hand, and brings it back when taken back", async () => {
    // A server that predates the choice reads and returns every account, whatever the app asks.
    const paths: string[] = [];
    const brokers = new Map<string, BrokerAdapter>([["signed-in", createSignedInBrokerAdapter({
      request: async <T,>(_broker: string, path: string) => {
        paths.push(path);
        return {
          accounts: [
            { accountId: "ST-IND", name: "Individual ····4410", currency: "USD", source: "cloud" },
            { accountId: "ST-IRA", name: "Roth IRA ····2207", currency: "USD", source: "cloud" },
          ],
          positions: [
            { ticker: "AAPL", exchange: "NASDAQ", shares: 10, avgCost: 150, currency: "USD", accountId: "ST-IND" },
            { ticker: "AAPL", exchange: "NASDAQ", shares: 4, avgCost: 160, currency: "USD", accountId: "ST-IRA" },
            { ticker: "VTI", exchange: "NYSEARCA", shares: 20, avgCost: 200, currency: "USD", accountId: "ST-IRA" },
          ],
        } as T;
      },
      findBroker: () => null,
    })]]);
    const manual = { portfolio: "main", shares: 3, avgCost: 90, currency: "USD", broker: "manual" };
    const tickerRepository = new JsonTickerRepository(undefined, [
      createTestTicker("AAPL", "Apple Inc.", { portfolios: ["main"], positions: [manual] }),
    ]);
    let config: AppConfig = {
      ...createDefaultConfig("/tmp/gloomberb-left-out-account"),
      portfolios: [{ id: "main", name: "Main", currency: "USD" }],
      brokerInstances: [profile],
    };
    const sync = async () => {
      const result = await syncBrokerInstance({ config, instanceId: profile.id, brokers, tickerRepository });
      config = result.config;
      return result;
    };
    const positionsOf = async (symbol: string) => (await tickerRepository.loadTicker(symbol))?.metadata.positions ?? [];

    await sync();
    expect(config.portfolios.map((portfolio) => portfolio.id)).toEqual(["main", individualId, iraId]);
    // A position typed into the IRA's portfolio, and a copy of its sync another device pushed.
    const handEntered = { portfolio: iraId, shares: 1, avgCost: 100, currency: "USD", broker: "manual" };
    const aapl = (await tickerRepository.loadTicker("AAPL"))!;
    await tickerRepository.saveTicker({ ...aapl, metadata: { ...aapl.metadata, positions: [...aapl.metadata.positions, handEntered, { portfolio: iraId, shares: 4, broker: "signed-in" }] } });

    // Saved in Brokers: the portfolio goes at once, and nothing brings it back before the sync.
    config = withoutExcludedAccountPortfolios(withChoice(config, [{ accountId: "ST-IRA", name: "Roth IRA ····2207" }]), profile.id);
    expect(config.portfolios.map((portfolio) => portfolio.id)).toEqual(["main", individualId]);
    expect(restoreBrokerPortfoliosFromTickerPositions(config, [(await tickerRepository.loadTicker("AAPL"))!])).toBe(config);

    const leftOut = await sync();
    expect(paths.at(-1)).toBe("/snapshot?exclude=ST-IRA");
    expect(leftOut.portfolioIds).toEqual([individualId]);
    expect(leftOut.brokerAccounts.map((account) => account.accountId)).toEqual(["ST-IND"]);
    expect(config.portfolios.map((portfolio) => portfolio.id)).toEqual(["main", individualId]);
    expect(await positionsOf("AAPL")).toEqual([manual, handEntered, expect.objectContaining({ portfolio: individualId, shares: 10 })]);
    expect((await tickerRepository.loadTicker("AAPL"))!.metadata.portfolios).toEqual(["main", iraId, individualId]);
    expect(await positionsOf("VTI")).toEqual([]);
    // The app never lists it, whoever read it.
    const active = appReducer(createInitialState(config), { type: "SET_SIGNED_IN_BROKER_ACCOUNTS", cloudAccountId: "owner", accounts: {} });
    const state = appReducer(active, { type: "SET_BROKER_ACCOUNTS", cloudAccountId: "owner", instanceId: profile.id, accounts: (await brokers.get("signed-in")!.listAccounts!(profile)) });
    expect(state.brokerAccounts[profile.id]!.map((account) => account.accountId)).toEqual(["ST-IND"]);

    config = withChoice(config, []);
    const takenBack = await sync();
    expect(paths.at(-1)).toBe("/snapshot");
    expect(takenBack.portfolioIds).toEqual([individualId, iraId]);
    expect(config.portfolios.map((portfolio) => portfolio.id)).toEqual(["main", individualId, iraId]);
    expect(await positionsOf("AAPL")).toEqual([
      manual,
      handEntered,
      expect.objectContaining({ portfolio: individualId, shares: 10 }),
      expect.objectContaining({ portfolio: iraId, shares: 4, brokerInstanceId: profile.id }),
    ]);
    expect(await positionsOf("VTI")).toEqual([expect.objectContaining({ portfolio: iraId, shares: 20 })]);
  });
});

describe("switching an account to sign-in", () => {
  test.each(["unowned Flex", "same-owner Flex", "pre-upgrade signed-in"])("reuses the %s portfolio without changing a saved pane's scope", async (source) => {
    const flex: BrokerInstanceConfig = {
      id: "ibkr-flex", brokerType: "ibkr", label: "IBKR Flex", connectionMode: "flex", config: { connectionMode: "flex" }, enabled: true,
    };
    const signedIn: BrokerInstanceConfig = {
      id: "signed-in-ibkr", brokerType: "signed-in", label: "Interactive Brokers", connectionMode: "ibkr", config: {}, enabled: true,
    };
    const cloudAccountId = "test-owner";
    const portfolioId = source === "same-owner Flex" ? signedInBrokerPortfolioId(flex.id, cloudAccountId, "U123") : "broker:ibkr-flex:U123";
    const previousInstance = source === "pre-upgrade signed-in" ? signedIn : flex;
    const previousTicker = (ticker: string, shares: number): TickerRecord => ({
      metadata: {
        ticker, exchange: "NASDAQ", currency: "USD", name: ticker, portfolios: [portfolioId], watchlists: [],
        positions: [{ portfolio: portfolioId, shares, avgCost: 100, currency: "USD", broker: previousInstance.brokerType, brokerInstanceId: previousInstance.id, brokerAccountId: "U123" }],
        broker_contracts: [], custom: {}, tags: [],
      },
    });
    // Removing a profile saves the config, so it gets a directory of its own.
    const dataDir = await mkdtemp(join(tmpdir(), "gloomberb-signed-in-reuse-"));
    const defaults = createDefaultConfig(dataDir);
    const layout = { ...defaults.layout, instances: defaults.layout.instances.map((pane) => pane.paneId === "portfolio-list"
      ? { ...pane, settings: { ...pane.settings, collectionScope: "custom", visibleCollectionIds: [portfolioId] } }
      : pane) };
    const preferences = { name: "Retirement", cash: { amount: 125, currency: "USD" }, targetWeights: { AAPL: 75, CASH: 25 } };
    const config = {
      ...defaults,
      layout,
      layouts: defaults.layouts.map((entry, index) => index === defaults.activeLayoutIndex ? { ...entry, layout } : entry),
      portfolios: [...defaults.portfolios, { id: portfolioId, ...preferences, currency: "USD", brokerId: "ibkr", brokerInstanceId: previousInstance.id, brokerAccountId: "U123" }],
      brokerInstances: [flex, signedIn],
    };
    const signedInAdapter = createSignedInBrokerAdapter({
      request: async <T,>() => ({
        accounts: [{ accountId: "U123", name: "U123", currency: "USD", source: "cloud" }],
        positions: [{ ticker: "AAPL", exchange: "NASDAQ", shares: 12, avgCost: 180, currency: "USD", accountId: "U123" }],
      }) as T,
      findBroker: () => null,
    });
    const brokers = new Map<string, BrokerAdapter>([["ibkr", createDemoBroker()], ["signed-in", signedInAdapter]]);
    const tickerRepository = new JsonTickerRepository(undefined, [previousTicker("AAPL", 10), previousTicker("MSFT", 5)]);
    const originalSettings = getPortfolioPaneSettings(layout.instances.find(({ paneId }) => paneId === "portfolio-list")?.settings);
    expect(resolveScopedCollectionEntries(getCollectionEntries(config, cloudAccountId), originalSettings).map(({ id }) => id))
      .toEqual([portfolioId]);

    const result = await syncBrokerInstance({ config, instanceId: signedIn.id, brokers, tickerRepository, cloudAccountId });

    expect(result.portfolioIds).toEqual([portfolioId]);
    expect(result.config.portfolios).toEqual([...defaults.portfolios, expect.objectContaining({
      id: portfolioId, ...preferences, brokerId: "ibkr", brokerInstanceId: "signed-in-ibkr", brokerAccountId: "U123",
      ...(source !== "same-owner Flex" ? { brokerCloudAccountId: cloudAccountId } : {}),
    })]);
    expect(withVisibleBrokerPortfolios(result.config, cloudAccountId).portfolios).toEqual(result.config.portfolios);
    expect(withVisibleBrokerPortfolios(result.config, "another-owner").portfolios).toEqual(defaults.portfolios);
    expect(result.tickers.get("AAPL")?.metadata.positions).toEqual([
      expect.objectContaining({ portfolio: portfolioId, shares: 12, brokerInstanceId: "signed-in-ibkr" }),
    ]);
    expect(result.tickers.get("AAPL")?.metadata.portfolios).toEqual([portfolioId]);
    expect(result.tickers.get("MSFT")?.metadata).toMatchObject({ positions: [], portfolios: [] });

    const stateRef: { current: AppState } = { current: { ...createInitialState(result.config), tickers: result.tickers } };
    const pluginRegistry = {
      brokers,
      persistence: { resources: new MemoryResourceStore() },
      events: { emit() {} },
      bindHost(actions: object) { Object.assign(this, actions); return () => {}; },
    } as unknown as PluginRegistry;
    bindPluginRegistryRuntimeAccess({
      dataProvider: createTestDataProvider(),
      dispatch: (action: AppAction) => { stateRef.current = appReducer(stateRef.current, action); },
      importBrokerPositions: async () => {},
      marketData: {} as any,
      pluginRegistry,
      stateRef,
      tickerRepository: tickerRepository as any,
    });
    try {
      await pluginRegistry.removeBrokerInstance("ibkr-flex");
      const saved = await loadConfig(dataDir);
      const pane = saved.layout.instances.find(({ paneId }) => paneId === "portfolio-list");
      const settings = getPortfolioPaneSettings(pane?.settings);
      expect(settings).toEqual(originalSettings);
      expect(saved.portfolios.find(({ id }) => id === portfolioId)).toMatchObject(preferences);
      expect(resolveScopedCollectionEntries(getCollectionEntries(saved, cloudAccountId), settings))
        .toEqual([{ id: portfolioId, name: "Retirement", kind: "portfolio" }]);
      expect(resolveScopedCollectionEntries(getCollectionEntries(saved, "another-owner"), settings).map(({ id }) => id))
        .toEqual(["main"]);
      const ticker = stateRef.current.tickers.get("AAPL")!;
      expect(withVisibleBrokerHoldings(ticker, visibleBrokerPortfolio(saved, "another-owner")).metadata)
        .toMatchObject({ positions: [], portfolios: [] });
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }

    expect(stateRef.current.config.brokerInstances.map((instance) => instance.id)).toEqual(["signed-in-ibkr"]);
    expect(stateRef.current.config.portfolios.map((portfolio) => portfolio.id)).toEqual(["main", portfolioId]);
    expect(stateRef.current.tickers.get("AAPL")?.metadata.positions).toHaveLength(1);
  });

  test("a Flex sync after the switch leaves the signed-in portfolio alone", async () => {
    const flex: BrokerInstanceConfig = {
      id: "ibkr-flex", brokerType: "ibkr", label: "IBKR Flex", connectionMode: "flex", config: { connectionMode: "flex" }, enabled: true,
    };
    const signedIn: BrokerInstanceConfig = {
      id: "signed-in-ibkr", brokerType: "signed-in", label: "Interactive Brokers", connectionMode: "ibkr", config: {}, enabled: true,
    };
    const portfolioId = "broker:ibkr-flex:U123";
    const portfolio = {
      id: portfolioId, name: "U123", currency: "USD", brokerId: "ibkr", brokerInstanceId: "signed-in-ibkr", brokerAccountId: "U123", lastSyncedAt: 5,
    };
    const config = {
      ...createDefaultConfig("/tmp/gloomberb-signed-in-flex-resync"),
      portfolios: [portfolio],
      brokerInstances: [flex, signedIn],
    };
    const signedInTicker = createTestTicker("AAPL", "Apple Inc.", {
      portfolios: [portfolioId],
      positions: [{ portfolio: portfolioId, shares: 12, avgCost: 180, currency: "USD", broker: "signed-in", brokerInstanceId: "signed-in-ibkr", brokerAccountId: "U123" }],
      broker_contracts: [],
    });
    // The Flex statement is a day behind: fewer AAPL, and MSFT that has since been sold.
    const flexBroker: BrokerAdapter = {
      id: "ibkr",
      name: "IBKR",
      configSchema: [],
      validate: async () => true,
      listAccounts: async () => [{ accountId: "U123", name: "U123", currency: "USD" }],
      importPositions: async () => [
        { ticker: "AAPL", exchange: "NASDAQ", shares: 10, avgCost: 170, currency: "USD", accountId: "U123" },
        { ticker: "MSFT", exchange: "NASDAQ", shares: 5, avgCost: 300, currency: "USD", accountId: "U123" },
      ],
    };
    const tickerRepository = new JsonTickerRepository(undefined, [signedInTicker]);

    const result = await syncBrokerInstance({
      config,
      instanceId: "ibkr-flex",
      brokers: new Map<string, BrokerAdapter>([["ibkr", flexBroker], ["signed-in", createSignedInBrokerAdapter()]]),
      tickerRepository,
    });

    expect(result.portfolioIds).toEqual([]);
    expect(result.config.portfolios).toEqual([portfolio]);
    expect(result.tickers.get("AAPL")?.metadata.positions).toEqual([
      expect.objectContaining({ portfolio: portfolioId, shares: 12, brokerInstanceId: "signed-in-ibkr" }),
    ]);
    expect(result.tickers.has("MSFT")).toBe(false);
    expect((await tickerRepository.loadTicker("AAPL"))?.metadata.positions).toHaveLength(1);
  });
});

describe("a signed-in import over rows other portfolios hold", () => {
  const signedIn: BrokerInstanceConfig = {
    id: "signed-in-ibkr", brokerType: "signed-in", label: "Interactive Brokers", connectionMode: "ibkr", config: {}, enabled: true,
  };
  const signedInId = "broker:signed-in-ibkr:ACC";
  const demoId = "broker:demo-work:WORK";
  // Profiles removed long ago: one left its positions here, one came back with a pull, without its profile.
  const goneId = "broker:ibkr-flex:ACC";
  const pulledGoneId = "broker:ibkr-gateway:ACC";
  const mainPosition = { portfolio: "main", shares: 4, avgCost: 50, currency: "USD", broker: "manual" };
  const demoPosition = { portfolio: demoId, shares: 7, avgCost: 20, currency: "USD", broker: "demo", brokerInstanceId: "demo-work", brokerAccountId: "WORK" };
  const config = (): AppConfig => ({
    ...createDefaultConfig("/tmp/gloomberb-signed-in-over-other-rows"),
    portfolios: [
      { id: "main", name: "Main", currency: "USD" },
      { id: signedInId, name: "ACC", currency: "USD", brokerId: "ibkr", brokerInstanceId: "signed-in-ibkr", brokerAccountId: "ACC", lastSyncedAt: 5 },
      { id: demoId, name: "WORK", currency: "USD", brokerId: "demo", brokerInstanceId: "demo-work", brokerAccountId: "WORK" },
    ],
    brokerInstances: [signedIn, createBrokerInstanceWithId("demo-work")],
  });
  const signedInBrokers = (positions: Array<{ ticker: string; shares: number }>) => new Map<string, BrokerAdapter>([
    ["demo", createDemoBroker()],
    ["signed-in", createSignedInBrokerAdapter({
      request: async <T,>() => ({
        accounts: [{ accountId: "ACC", name: "ACC", currency: "USD", source: "cloud" }],
        positions: positions.map((position) => ({ ...position, exchange: "NASDAQ", avgCost: 10, currency: "USD", accountId: "ACC", brokerContract: { conId: 1, symbol: position.ticker } })),
      }) as T,
      findBroker: () => null,
    })],
  ]);

  test("ends with what the account reports, clears what removed profiles left, and leaves live portfolios alone", async () => {
    const tickerRepository = new JsonTickerRepository(undefined, [
      createTestTicker("AAA", "AAA", {
        portfolios: [goneId, pulledGoneId, demoId, "main"],
        positions: [
          { portfolio: goneId, shares: 8, broker: "ibkr", brokerInstanceId: "ibkr-flex", brokerAccountId: "ACC" },
          { portfolio: pulledGoneId, shares: 9, broker: "ibkr" },
          demoPosition,
          mainPosition,
        ],
        broker_contracts: [{ brokerId: "ibkr", brokerInstanceId: "ibkr-flex", conId: 1, symbol: "AAA" }],
      }),
      // Pulled from another device's sync of this account, so without the profile; sold since.
      createTestTicker("CCC", "CCC", { portfolios: [signedInId], watchlists: ["watchlist"], positions: [{ portfolio: signedInId, shares: 5, broker: "signed-in" }] }),
    ]);

    const result = await syncBrokerInstance({ config: config(), instanceId: "signed-in-ibkr", brokers: signedInBrokers([{ ticker: "AAA", shares: 12 }, { ticker: "BBB", shares: 3 }]), tickerRepository });

    const aaa = (await tickerRepository.loadTicker("AAA"))!.metadata;
    expect(aaa.positions).toEqual([demoPosition, mainPosition, expect.objectContaining({ portfolio: signedInId, shares: 12, brokerInstanceId: "signed-in-ibkr" })]);
    expect(aaa.portfolios).toEqual([demoId, "main", signedInId]);
    expect(aaa.broker_contracts).toEqual([expect.objectContaining({ brokerInstanceId: "signed-in-ibkr" })]);
    expect((await tickerRepository.loadTicker("BBB"))!.metadata.positions).toEqual([expect.objectContaining({ portfolio: signedInId, shares: 3 })]);
    expect((await tickerRepository.loadTicker("CCC"))!.metadata).toMatchObject({ portfolios: [], positions: [], watchlists: ["watchlist"] });
    expect(result.config.portfolios.map((portfolio) => portfolio.id)).toEqual(["main", signedInId, demoId]);
  });

  test("keeps a position entered by hand in the account's portfolio, and what a disabled profile holds", async () => {
    const handEntered = { portfolio: signedInId, shares: 2, avgCost: 30, currency: "USD", broker: "manual" };
    const withDisabledDemo = { ...config(), brokerInstances: [signedIn, { ...createBrokerInstanceWithId("demo-work"), enabled: false }] };
    const tickerRepository = new JsonTickerRepository(undefined, [
      createTestTicker("AAA", "AAA", { portfolios: [signedInId, demoId], positions: [handEntered, demoPosition] }),
    ]);

    // The account no longer reports AAA.
    await syncBrokerInstance({ config: withDisabledDemo, instanceId: "signed-in-ibkr", brokers: signedInBrokers([{ ticker: "BBB", shares: 3 }]), tickerRepository });

    expect((await tickerRepository.loadTicker("AAA"))!.metadata).toMatchObject({ portfolios: [signedInId, demoId], positions: [handEntered, demoPosition] });
  });

  test("commits onto the tickers as they are by then, keeping what changed while the broker answered", async () => {
    const before = new Map([["AAA", createTestTicker("AAA", "AAA", { portfolios: [demoId], positions: [demoPosition] })]]);
    const tickerRepository = new JsonTickerRepository(undefined, [...before.values()]);

    const result = await syncBrokerInstance({
      config: config(),
      instanceId: "signed-in-ibkr",
      brokers: signedInBrokers([{ ticker: "AAA", shares: 12 }]),
      tickerRepository,
      existingTickers: before,
      deferPersistence: true,
    });
    // Meanwhile a pull brought a position in the manual portfolio.
    const live = new Map([["AAA", createTestTicker("AAA", "AAA", { portfolios: [demoId, "main"], positions: [demoPosition, mainPosition] })]]);
    result.rebase({ tickers: live, config: config() });
    await result.commit();

    const expected = [demoPosition, mainPosition, expect.objectContaining({ portfolio: signedInId, shares: 12 })];
    expect(result.tickers.get("AAA")?.metadata.positions).toEqual(expected);
    expect(result.updatedTickers.map((ticker) => ticker.metadata.positions)).toEqual([expected]);
    expect((await tickerRepository.loadTicker("AAA"))!.metadata.positions).toEqual(expected);
  });
});

describe("removing one of an account's profiles", () => {
  const flex: BrokerInstanceConfig = {
    id: "ibkr-flex", brokerType: "ibkr", label: "IBKR Flex", connectionMode: "flex", config: { connectionMode: "flex" }, enabled: true,
  };
  const gateway: BrokerInstanceConfig = {
    id: "ibkr-gateway", brokerType: "ibkr", label: "IBKR Gateway", connectionMode: "gateway", config: { connectionMode: "gateway" }, enabled: true,
  };
  const signedIn: BrokerInstanceConfig = {
    id: "signed-in-ibkr", brokerType: "signed-in", label: "Interactive Brokers", connectionMode: "ibkr", config: {}, enabled: true,
  };
  const portfolioId = "broker:ibkr-flex:U123";
  const heldBy = (instanceId: string): Portfolio => ({
    id: portfolioId, name: "U123", currency: "USD", brokerId: "ibkr", brokerInstanceId: instanceId, brokerAccountId: "U123",
  });
  const position = (ticker: string, instance: BrokerInstanceConfig): TickerRecord => createTestTicker(ticker, ticker, {
    portfolios: [portfolioId],
    positions: [{
      portfolio: portfolioId, shares: 10, avgCost: 100, currency: "USD", broker: instance.brokerType, brokerInstanceId: instance.id, brokerAccountId: "U123",
    }],
    broker_contracts: [],
  });

  async function remove(options: {
    instances: BrokerInstanceConfig[];
    portfolio: Portfolio;
    tickers: TickerRecord[];
    brokerAccounts?: Record<string, BrokerAccount[]>;
    instanceId: string;
  }) {
    // Removing a profile saves the config, so it gets a directory of its own.
    const dataDir = await mkdtemp(join(tmpdir(), "gloomberb-remove-profile-"));
    const config: AppConfig = { ...createDefaultConfig(dataDir), portfolios: [options.portfolio], brokerInstances: options.instances };
    const tickers = new Map(options.tickers.map((ticker) => [ticker.metadata.ticker, ticker]));
    const stateRef: { current: AppState } = {
      current: { ...createInitialState(config), tickers, brokerAccounts: options.brokerAccounts ?? {} },
    };
    const pluginRegistry = {
      brokers: new Map<string, BrokerAdapter>([["ibkr", createDemoBroker()], ["signed-in", createSignedInBrokerAdapter()]]),
      persistence: { resources: new MemoryResourceStore() },
      events: { emit() {} },
      bindHost(actions: object) { Object.assign(this, actions); return () => {}; },
    } as unknown as PluginRegistry;
    const synced: string[] = [];
    bindPluginRegistryRuntimeAccess({
      dataProvider: createTestDataProvider(),
      dispatch: (action: AppAction) => { stateRef.current = appReducer(stateRef.current, action); },
      importBrokerPositions: async (instanceId) => { synced.push(instanceId); },
      marketData: {} as any,
      pluginRegistry,
      stateRef,
      tickerRepository: new JsonTickerRepository(undefined, options.tickers) as any,
    });
    try {
      await pluginRegistry.removeBrokerInstance(options.instanceId);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
    return { state: stateRef.current, synced };
  }

  test("removing the signed-in profile hands the portfolio back to Flex", async () => {
    const { state, synced } = await remove({
      instances: [flex, signedIn],
      portfolio: heldBy("signed-in-ibkr"),
      tickers: [position("AAPL", signedIn)],
      brokerAccounts: { "ibkr-flex": [{ accountId: "U123", name: "U123", currency: "USD" }] },
      instanceId: "signed-in-ibkr",
    });

    expect(state.config.brokerInstances.map((instance) => instance.id)).toEqual(["ibkr-flex"]);
    expect(state.config.portfolios).toEqual([heldBy("ibkr-flex")]);
    expect(state.tickers.has("AAPL")).toBe(false);
    expect(synced).toEqual(["ibkr-flex"]);
  });

  test("removing a shared signed-in profile preserves the other account's saved holdings", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "gloomberb-remove-profile-owner-"));
    const path = join(dataDir, "app.sqlite");
    const config = { ...createDefaultConfig(dataDir), brokerInstances: [{ ...signedIn, localOnly: true }] };
    const brokers = new Map([[signedIn.brokerType, createDemoBroker()]]);
    let persistence = new AppPersistence(path);
    try {
      const tickerRepository = new TickerRepository(persistence.tickers);
      const sync = (config: AppConfig, cloudAccountId: string) => syncBrokerInstance({
        config, instanceId: signedIn.id, brokers, tickerRepository, resources: persistence.resources, cloudAccountId,
      });
      const first = await sync(config, "account-a");
      const second = await sync(first.config, "account-b");
      const stateRef: { current: AppState } = { current: { ...createInitialState(second.config), tickers: second.tickers } };
      const pluginRegistry = {
        brokers,
        persistence,
        events: { emit() {} },
        bindHost(actions: object) { Object.assign(this, actions); return () => {}; },
      } as unknown as PluginRegistry;
      bindPluginRegistryRuntimeAccess({
        dataProvider: createTestDataProvider(),
        dispatch: (action: AppAction) => { stateRef.current = appReducer(stateRef.current, action); },
        importBrokerPositions: async () => {},
        marketData: {} as any,
        pluginRegistry,
        stateRef,
        tickerRepository,
      });
      apiClient.setSessionToken("test-broker-removal-session");
      apiClient.restoreCachedUser({ id: "account-b", username: "account-b", email: "b@example.invalid", emailVerified: true, image: null, createdAt: "", updatedAt: "" });
      await pluginRegistry.removeBrokerInstance(signedIn.id);

      persistence.close();
      persistence = new AppPersistence(path);
      const saved = await loadConfig(dataDir);
      expect(saved.brokerInstances).toEqual([]);
      const tickers = await new TickerRepository(persistence.tickers).loadAllTickers();
      const restored = restoreBrokerPortfoliosFromTickerPositions(saved, tickers, brokers);
      expect(withVisibleBrokerPortfolios(restored, "account-a").portfolios.map(({ id }) => id)).toEqual(first.config.portfolios.map(({ id }) => id));
      expect(restored.portfolios.some(({ id }) => second.portfolioIds.includes(id))).toBe(false);
      expect(tickers.flatMap(({ metadata }) => metadata.positions.map(({ portfolio }) => portfolio))).toEqual(first.portfolioIds);
      const scope = cloudDataScope(restored, "account-a");
      expect(tickers.flatMap((ticker) => publicTicker(ticker, scope).metadata.positions)).toEqual([]);
      expect(buildASKGUserData({ config: restored, cloudAccountId: "account-a" })?.portfolios?.some(({ kind }) => kind === "broker")).toBe(false);
      expect(peekPersistedBrokerAccounts(persistence.resources, signedIn, "account-a")).toEqual(first.brokerAccounts);
      expect(peekPersistedBrokerAccounts(persistence.resources, signedIn, "account-b")).toBeNull();
    } finally {
      apiClient.setSessionToken(null);
      persistence.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("removing Gateway hands the portfolio to the signed-in profile, keeping its positions", async () => {
    const { state, synced } = await remove({
      instances: [gateway, signedIn],
      portfolio: heldBy("ibkr-gateway"),
      tickers: [position("AAPL", gateway), position("MSFT", signedIn)],
      instanceId: "ibkr-gateway",
    });

    expect(state.config.portfolios).toEqual([heldBy("signed-in-ibkr")]);
    expect(state.tickers.has("AAPL")).toBe(false);
    expect(state.tickers.get("MSFT")?.metadata).toMatchObject({
      portfolios: [portfolioId],
      positions: [expect.objectContaining({ brokerInstanceId: "signed-in-ibkr" })],
    });
    expect(synced).toEqual(["signed-in-ibkr"]);
  });

  test("removing a profile clears positions it left without its id, from another device's pull", async () => {
    const pulled = createTestTicker("AAPL", "AAPL", {
      portfolios: [portfolioId, "main"],
      positions: [{ portfolio: portfolioId, shares: 10, broker: "signed-in" }, { portfolio: "main", shares: 1, broker: "manual" }],
      broker_contracts: [],
    });
    const { state } = await remove({ instances: [signedIn], portfolio: heldBy("signed-in-ibkr"), tickers: [pulled], instanceId: "signed-in-ibkr" });

    expect(state.config.portfolios).toEqual([]);
    expect(state.tickers.get("AAPL")?.metadata).toMatchObject({ portfolios: ["main"], positions: [{ portfolio: "main", shares: 1 }] });
  });

  test("without a signed-in profile, the portfolio still goes with the profile that held it", async () => {
    const { state, synced } = await remove({
      instances: [flex, gateway],
      portfolio: heldBy("ibkr-gateway"),
      tickers: [position("AAPL", gateway), position("MSFT", flex)],
      brokerAccounts: { "ibkr-flex": [{ accountId: "U123", name: "U123", currency: "USD" }] },
      instanceId: "ibkr-gateway",
    });

    expect(state.config.portfolios).toEqual([]);
    expect(state.tickers.has("AAPL")).toBe(false);
    expect(state.tickers.get("MSFT")?.metadata.portfolios).toEqual([]);
    expect(synced).toEqual([]);
  });
});

describe("BrokerSyncCoordinator", () => {
  test("ending the session retires its queued retry and prevents deferred import writes", async () => {
    const session = new AbortController();
    const coordinator = new BrokerSyncCoordinator({ sessionSignal: session.signal });
    const instance: BrokerInstanceConfig = { id: "broker-a", brokerType: "signed-in", label: "Broker", connectionMode: "snaptrade", config: {} };
    const repo = new JsonTickerRepository();
    const adapter = createSignedInBrokerAdapter({
      getSessionSignal: () => session.signal,
      request: async <T,>() => ({
        accounts: [{ accountId: "acct-a", currency: "USD" }],
        positions: [{ ticker: "AAPL", exchange: "NASDAQ", shares: 12, currency: "USD", accountId: "acct-a" }],
      }) as T,
    });
    const resources = new MemoryResourceStore();
    const imported = await syncBrokerInstance({
      config: { ...createDefaultConfig("/tmp/gloom-sync-session"), brokerInstances: [instance] },
      brokers: new Map([[instance.brokerType, adapter]]),
      instanceId: instance.id,
      tickerRepository: repo,
      resources,
      signal: session.signal,
      deferPersistence: true,
    });
    expect(imported.addedTickers).toHaveLength(1);
    await expect(coordinator.run(instance.id, async () => {
      throw new ApiRequestError("Broker is busy.", 503, 25_000, "rate_limited");
    }, { autoRetry: () => imported.commit() })).rejects.toMatchObject({ code: "rate_limited" });
    expect(coordinator.hasScheduledRetry(instance.id)).toBe(true);

    session.abort();
    expect(coordinator.hasScheduledRetry(instance.id)).toBe(false);
    await expect(imported.commit()).rejects.toThrow("Broker import was cancelled.");
    expect(await repo.loadTicker("AAPL")).toBeNull();
    expect(loadPersistedBrokerAccounts(resources, instance, adapter)).toBeNull();
  });
  test("keeps one sync in flight per profile, coalesces trailing requests, and isolates per-caller aborts", async () => {
    const coordinator = new BrokerSyncCoordinator({ jitterMs: () => 0 });
    let started = 0;
    const resolvers: Array<(value: string) => void> = [];
    const execute = () => {
      started += 1;
      return new Promise<string>((resolve) => { resolvers.push(resolve); });
    };

    const first = coordinator.run("snap-1", execute);
    const abort = new AbortController();
    const abortedCaller = coordinator.run("snap-1", execute, { signal: abort.signal });
    const third = coordinator.run("snap-1", execute);
    const fourth = coordinator.run("snap-1", execute);

    expect(started).toBe(1);
    expect(coordinator.isInFlight("snap-1")).toBe(true);

    abort.abort();
    await expect(abortedCaller).rejects.toThrow("Broker import was cancelled.");

    // Settling run 1 starts exactly one trailing run shared by the remaining queued callers.
    resolvers[0]!("run-1");
    expect(await first).toBe("run-1");
    expect(started).toBe(2);
    expect(coordinator.isInFlight("snap-1")).toBe(true);

    resolvers[1]!("run-2");
    expect(await third).toBe("run-2");
    expect(await fourth).toBe("run-2");
    expect(started).toBe(2);
    expect(coordinator.isInFlight("snap-1")).toBe(false);

    // If every queued caller aborts before the in-flight run settles, no orphaned trailing run starts.
    const active = coordinator.run("snap-1", execute);
    const abortQueued = new AbortController();
    const cancelledQueued = coordinator.run("snap-1", execute, { signal: abortQueued.signal });
    expect(started).toBe(3);
    abortQueued.abort();
    await expect(cancelledQueued).rejects.toThrow("Broker import was cancelled.");
    resolvers[2]!("run-3");
    expect(await active).toBe("run-3");
    expect(started).toBe(3);
    expect(coordinator.isInFlight("snap-1")).toBe(false);
    coordinator.dispose();
  });

  test("backs off on rate_limited and recovers automatically once the broker answers", async () => {
    const scheduled: Array<{ delay: number; fn: () => void; cleared: boolean }> = [];
    const coordinator = new BrokerSyncCoordinator({
      jitterMs: () => 0,
      retryBufferMs: 500,
      setTimeout: ((fn: () => void, delay: number) => {
        const entry = { delay, fn, cleared: false };
        scheduled.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      }) as unknown as typeof setTimeout,
      clearTimeout: ((handle: ReturnType<typeof setTimeout>) => {
        (handle as unknown as { cleared: boolean }).cleared = true;
      }) as typeof clearTimeout,
    });

    let calls = 0;
    const synced: number[] = [];
    const runSync = async () => {
      calls += 1;
      if (calls === 1) throw new ApiRequestError("SnapTrade is busy with this account.", 503, 25_000, "rate_limited");
      if (calls === 2) throw new ApiRequestError("SnapTrade is busy with this account.", 503, undefined, "rate_limited");
      synced.push(calls);
      return calls;
    };

    const scheduledDelays: number[] = [];
    await expect(coordinator.run("snap-1", runSync, {
      autoRetry: runSync,
      onRateLimitScheduled: (delayMs) => scheduledDelays.push(delayMs),
    })).rejects.toMatchObject({ code: "rate_limited" });

    // First failure honored server Retry-After (25_000 + 500ms buffer).
    expect(calls).toBe(1);
    expect(coordinator.hasScheduledRetry("snap-1")).toBe(true);
    expect(scheduledDelays).toEqual([25_500]);

    // Fire retry 1: gets rate_limited without Retry-After -> exponential backoff (attempt 2 => 30_000 + 500ms).
    scheduled[0]!.fn();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(2);
    expect(scheduledDelays).toEqual([25_500, 30_500]);

    // Fire retry 2: broker answers -> recovers cleanly and clears scheduled retries.
    scheduled[1]!.fn();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(3);
    expect(synced).toEqual([3]);
    expect(coordinator.hasScheduledRetry("snap-1")).toBe(false);

    // Non-rate-limit errors never schedule automatic retries, and disabled profiles stop retrying.
    let enabled = false;
    await expect(coordinator.run("snap-1", async () => {
      throw new ApiRequestError("SnapTrade is busy.", 503, 10_000, "rate_limited");
    }, {
      autoRetry: runSync,
      canRetry: () => enabled,
    })).rejects.toThrow();
    expect(coordinator.hasScheduledRetry("snap-1")).toBe(false);

    enabled = true;
    await expect(coordinator.run("snap-1", async () => {
      throw new Error("Sign in again.");
    }, {
      autoRetry: runSync,
      canRetry: () => enabled,
    })).rejects.toThrow();
    expect(coordinator.hasScheduledRetry("snap-1")).toBe(false);
    coordinator.dispose();
  });

  test("queues a trailing fresh sync when a fill lands mid-flight and commits post-fill holdings", async () => {
    const coordinator = new BrokerSyncCoordinator({ jitterMs: () => 0 });
    const profile: BrokerInstanceConfig = {
      id: "snaptrade",
      brokerType: "signed-in",
      label: "SnapTrade",
      connectionMode: "snaptrade",
      config: {},
      enabled: true,
    };
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let snapshotCalls = 0;
    let brokerShares = 10;

    const adapter = createSignedInBrokerAdapter({
      request: async <T,>(_broker: string, path: string) => {
        if (path === "/snapshot") {
          snapshotCalls += 1;
          const capturedShares = brokerShares;
          if (snapshotCalls === 1) {
            markFirstStarted();
            await firstGate;
          }
          return {
            accounts: [{ accountId: "ACC-1", name: "Primary", currency: "USD", source: "cloud" }],
            positions: [{
              ticker: "AAPL",
              exchange: "NASDAQ",
              shares: capturedShares,
              avgCost: 180,
              currency: "USD",
              accountId: "ACC-1",
            }],
          } as T;
        }
        return [] as T;
      },
      findBroker: () => null,
    });

    const brokers = new Map<string, BrokerAdapter>([["signed-in", adapter]]);
    const repo = new JsonTickerRepository();
    let liveConfig: AppConfig = {
      ...createDefaultConfig("/tmp/gloomberb-sync-overlap-fill"),
      portfolios: [],
      brokerInstances: [profile],
    };
    const syncNow = async () => {
      const result = await syncBrokerInstance({
        config: liveConfig,
        instanceId: profile.id,
        brokers,
        tickerRepository: repo,
      });
      liveConfig = result.config;
      return result;
    };

    // Hold Sync 1 open with pre-fill holdings (10 shares).
    const preFillSync = coordinator.run(profile.id, syncNow);
    await firstStarted;
    expect(snapshotCalls).toBe(1);

    // Deliver a fill (+5 shares -> 15 total) while Sync 1 is still in flight;
    // multiple sync requests coalesce into a single trailing read.
    brokerShares = 15;
    let postFillSettled = false;
    const postFillSync = coordinator.run(profile.id, syncNow).then((result) => {
      postFillSettled = true;
      return result;
    });
    const coalescedSync = coordinator.run(profile.id, syncNow);

    expect(snapshotCalls).toBe(1);
    expect(postFillSettled).toBe(false);

    // Release the old snapshot: Sync 1 finishes, then one trailing fresh read commits 15 shares.
    releaseFirst();
    const firstResult = await preFillSync;
    const [secondResult, thirdResult] = await Promise.all([postFillSync, coalescedSync]);

    expect(snapshotCalls).toBe(2);
    expect(firstResult.positions[0]?.shares).toBe(10);
    expect(secondResult.positions[0]?.shares).toBe(15);
    expect(thirdResult.positions[0]?.shares).toBe(15);
    expect((await repo.loadTicker("AAPL"))?.metadata.positions[0]?.shares).toBe(15);
    coordinator.dispose();
  });

  test("queues a fresh trailing sync when account exclusions change mid-flight instead of returning stale holdings", async () => {
    const coordinator = new BrokerSyncCoordinator({ jitterMs: () => 0 });
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let started = 0;

    const multiAdapter: BrokerAdapter = {
      id: "demo",
      name: "Demo Broker",
      configSchema: [{ key: "apiKey", label: "API Key", type: "text", required: true }],
      validate: async () => true,
      importPortfolioSnapshot: async (instance) => {
        started += 1;
        const call = started;
        if (call === 1) {
          markFirstStarted();
          await firstGate;
        }
        const excluded = new Set((instance.excludedAccounts ?? []).map((entry) => entry.accountId));
        const accounts: BrokerAccount[] = [
          { accountId: "ACC-1", name: "Primary", currency: "USD" },
          { accountId: "ACC-2", name: "Secondary", currency: "USD" },
        ].filter((account) => !excluded.has(account.accountId));
        const positions = [
          { ticker: "AAPL", exchange: "NASDAQ", shares: 10, avgCost: 180, currency: "USD", accountId: "ACC-1" },
          { ticker: "MSFT", exchange: "NASDAQ", shares: 5, avgCost: 300, currency: "USD", accountId: "ACC-2" },
        ].filter((position) => !excluded.has(position.accountId));
        return { accounts, positions };
      },
    };

    const brokers = new Map([["demo", multiAdapter]]);
    const repo = new JsonTickerRepository();
    let liveConfig: AppConfig = {
      ...createDefaultConfig("/tmp/gloomberb-sync-overlap-exclusions"),
      portfolios: [],
      brokerInstances: [createBrokerInstance()],
    };

    const runOne = () => {
      const snapshotConfig = liveConfig;
      return syncBrokerInstance({
        config: snapshotConfig,
        instanceId: "demo-broker",
        brokers,
        tickerRepository: repo,
      });
    };

    // Sync 1 starts with no exclusions and stays in flight inside importPortfolioSnapshot.
    const firstSync = coordinator.run("demo-broker", runOne);
    await firstStarted;
    expect(started).toBe(1);

    // User excludes ACC-2 while Sync 1 is still in flight and triggers a post-edit sync.
    liveConfig = {
      ...liveConfig,
      brokerInstances: [{
        ...liveConfig.brokerInstances[0]!,
        excludedAccounts: [{ accountId: "ACC-2", name: "Secondary" }],
      }],
    };
    let secondSettled = false;
    const secondSync = coordinator.run("demo-broker", runOne)
      .then((result) => { secondSettled = true; return result; });

    // Still strictly one sync in flight; the post-edit sync is queued, not skipped.
    expect(started).toBe(1);
    expect(secondSettled).toBe(false);

    releaseFirst();
    const firstResult = await firstSync;
    const secondResult = await secondSync;

    expect(started).toBe(2);
    expect(firstResult.brokerAccounts.map((account) => account.accountId)).toEqual(["ACC-1", "ACC-2"]);
    expect(secondResult.brokerAccounts.map((account) => account.accountId)).toEqual(["ACC-1"]);
    expect(secondResult.positions.map((position) => position.ticker)).toEqual(["AAPL"]);
    expect(secondResult.portfolioIds).toEqual(["broker:demo-broker:ACC-1"]);

    // Even if the in-flight sync fails, a queued trailing sync still runs next.
    let failFirst = true;
    let releaseFailing!: () => void;
    const failingGate = new Promise<void>((resolve) => { releaseFailing = resolve; });
    const failing = coordinator.run("demo-broker", async () => {
      await failingGate;
      if (failFirst) throw new Error("transient failure");
      return "unexpected";
    });
    const afterFailure = coordinator.run("demo-broker", async () => "updated");
    releaseFailing();
    await expect(failing).rejects.toThrow("transient failure");
    expect(await afterFailure).toBe("updated");
    coordinator.dispose();
  });
});
