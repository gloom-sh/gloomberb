import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { createDefaultConfig, createPaneInstance, type AppConfig, type BrokerInstanceConfig } from "../types/config";
import { addPaneFloating } from "../layout/pane-manager";
import type { BrokerAdapter } from "../types/broker";
import type { Portfolio, TickerPosition, TickerRecord } from "../types/ticker";
import type { BrokerAccount } from "../types/trading";
import { hydrateTickerMetadata } from "../tickers/metadata";
import { accountsShownFor, brokerRemovalOutcome, withoutExcludedAccountPortfolios } from "./broker-portfolio-sync";
import { brokerMethodTradeoff, buildBrokerDirectory } from "./directory";
import { AppPersistence } from "../data/app-persistence";
import { TickerRepository } from "../data/ticker-repository";
import { mergeLocalBrokerPortfolioIdentity } from "../sync/broker-identity";
import { localOnlyScope } from "../sync/local-only";
import { sanitizePortfolio } from "../sync/sanitize";
import { getColumnValue, getSortValue } from "../portfolio/column-values";
import { showCollection } from "../plugins/builtin/portfolio/portfolio-list/cli/render";
import { createTestDataProvider, createTestFinancials, createTestQuote } from "../test-support/data-provider";
import { useBrokerImportRuntime, type AppBrokerImportRuntime } from "../app/runtime/broker-import";
import { bindPluginRegistryRuntimeAccess } from "../app/runtime/plugin-bindings";
import { apiClient, setCloudApiFetchTransport } from "../api-client";
import { MemoryResourceStore } from "../data/memory-resource-store";
import type { PluginRegistry } from "../plugins/registry";
import { appReducer, createInitialState, type AppAction, type AppState } from "../state/app/context";
import { loadPersistedBrokerAccounts, persistBrokerAccounts } from "./account-cache";
import { createSignedInBrokerAdapter as createAdapter, type SignedInBrokerAdapterDeps } from "./signed-in/adapter";
import type { SignedInBroker, SignedInBrokerConnection } from "./signed-in/client";
import { readSignIn } from "./signed-in/ended";
import { brokerProfileRemovalConfirm, removeBrokerProfile } from "./remove-profile";
import { ApiRequestError } from "../api-client/errors";
import { BrokerSyncCoordinator } from "./sync-coordinator";
import {
  BrokerHoldingsKeptError,
  rebaseBrokerSyncConfig,
  restoreBrokerPortfoliosFromTickerPositions,
  syncBrokerInstance,
} from "./sync-broker-instance";
import { createOpenTuiTestHarness } from "../renderers/opentui/test-utils";
import { verifiedUser } from "../test-support/cloud-api";
import { createTestTicker } from "../test-support/ticker";
import { JsonTickerRepository } from "../data/json-ticker-repository";
import { createTestCliContext } from "../test-support/cli-context";
import { captureConfigSaves } from "../test-support/config-store";
import { createSharedCloud } from "../test-support/sync-cloud";
import { CloudSyncController } from "../sync/controller";
import { coreCollectionsSyncContributor, coreConfigSyncContributor, portfolioSymbolWeightsSyncContributor } from "../sync/core-contributors";
import { askHiddenBrokerScope } from "../plugins/builtin/cloud/askg/broker-scope";
import { RegistryContributions } from "../plugins/registry/contributions";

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
    expect(paths.filter((path) => path.startsWith("/snapshot")).at(-1)).toBe("/snapshot?exclude=ST-IRA");
    expect(leftOut.portfolioIds).toEqual([individualId]);
    expect(leftOut.brokerAccounts.map((account) => account.accountId)).toEqual(["ST-IND"]);
    expect(config.portfolios.map((portfolio) => portfolio.id)).toEqual(["main", individualId]);
    expect(await positionsOf("AAPL")).toEqual([manual, handEntered, expect.objectContaining({ portfolio: individualId, shares: 10 })]);
    expect((await tickerRepository.loadTicker("AAPL"))!.metadata.portfolios).toEqual(["main", iraId, individualId]);
    expect(await positionsOf("VTI")).toEqual([]);
    // The app never lists it, whoever read it.
    const state = appReducer(createInitialState(config), { type: "SET_BROKER_ACCOUNTS", instanceId: profile.id, accounts: (await brokers.get("signed-in")!.listAccounts!(profile)) });
    expect(state.brokerAccounts[profile.id]!.map((account) => account.accountId)).toEqual(["ST-IND"]);

    config = withChoice(config, []);
    const takenBack = await sync();
    expect(paths.filter((path) => path.startsWith("/snapshot")).at(-1)).toBe("/snapshot");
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
  test("reuses and re-points the Flex portfolio, drops what Flex imported there, and survives removing Flex", async () => {
    const flex: BrokerInstanceConfig = {
      id: "ibkr-flex", brokerType: "ibkr", label: "IBKR Flex", connectionMode: "flex", config: { connectionMode: "flex" }, enabled: true,
    };
    const signedIn: BrokerInstanceConfig = {
      id: "signed-in-ibkr", brokerType: "signed-in", label: "Interactive Brokers", connectionMode: "ibkr", config: {}, enabled: true,
    };
    const portfolioId = "broker:ibkr-flex:U123";
    const flexTicker = (ticker: string, shares: number): TickerRecord => ({
      metadata: {
        ticker, exchange: "NASDAQ", currency: "USD", name: ticker, portfolios: [portfolioId], watchlists: [],
        positions: [{ portfolio: portfolioId, shares, avgCost: 100, currency: "USD", broker: "ibkr", brokerInstanceId: "ibkr-flex", brokerAccountId: "U123" }],
        broker_contracts: [], custom: {}, tags: [],
      },
    });
    // Removing a profile saves the config, so it gets a directory of its own.
    const dataDir = await mkdtemp(join(tmpdir(), "gloomberb-signed-in-reuse-"));
    const config = {
      ...createDefaultConfig(dataDir),
      portfolios: [{ id: portfolioId, name: "U123", currency: "USD", brokerId: "ibkr", brokerInstanceId: "ibkr-flex", brokerAccountId: "U123" }],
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
    const tickerRepository = new JsonTickerRepository(undefined, [flexTicker("AAPL", 10), flexTicker("MSFT", 5)]);

    const result = await syncBrokerInstance({ config, instanceId: "signed-in-ibkr", brokers, tickerRepository: tickerRepository as any });

    expect(result.portfolioIds).toEqual([portfolioId]);
    expect(result.config.portfolios).toEqual([expect.objectContaining({
      id: portfolioId, brokerId: "ibkr", brokerInstanceId: "signed-in-ibkr", brokerAccountId: "U123",
    })]);
    expect(result.tickers.get("AAPL")?.metadata.positions).toEqual([
      expect.objectContaining({ portfolio: portfolioId, shares: 12, brokerInstanceId: "signed-in-ibkr" }),
    ]);
    // Flex reported MSFT; the signed-in account does not, so it no longer sits in the portfolio.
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
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }

    expect(stateRef.current.config.brokerInstances.map((instance) => instance.id)).toEqual(["signed-in-ibkr"]);
    expect(stateRef.current.config.portfolios.map((portfolio) => portfolio.id)).toEqual([portfolioId]);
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
      readSignIn: async () => ({ cloudAccountId: "gloom-a", ended: false, accountIds: ["U123"] }),
    });

    expect(result.portfolioIds).toEqual([]);
    expect(result.config.portfolios).toEqual([portfolio]);
    expect(result.tickers.get("AAPL")?.metadata.positions).toEqual([
      expect.objectContaining({ portfolio: portfolioId, shares: 12, brokerInstanceId: "signed-in-ibkr" }),
    ]);
    expect(result.tickers.has("MSFT")).toBe(false);
    expect((await tickerRepository.loadTicker("AAPL"))?.metadata.positions).toHaveLength(1);
  });

  test("reuses an unowned legacy portfolio with its id, settings and saved PF pane, tags signed-in owner, and clears owner on local takeover or removal", async () => {
    const signedIn: BrokerInstanceConfig = {
      id: "signed-in-ibkr", brokerType: "signed-in", label: "Interactive Brokers", connectionMode: "ibkr", config: {}, enabled: true,
    };
    const gateway: BrokerInstanceConfig = {
      id: "ibkr-gateway", brokerType: "ibkr", label: "IBKR Gateway", connectionMode: "gateway", config: { connectionMode: "gateway" }, enabled: true,
    };
    const legacyId = "broker:signed-in-ibkr:U999";
    const dataDir = await mkdtemp(join(tmpdir(), "gloomberb-legacy-owner-"));
    const base = createDefaultConfig(dataDir);
    const savedPfPane = createPaneInstance("portfolio-list", {
      instanceId: "pf:legacy",
      binding: { kind: "none" },
      params: { portfolioId: legacyId },
    });
    const layoutWithPf = { ...base.layout, instances: [...base.layout.instances, savedPfPane] };
    const config: AppConfig = {
      ...base,
      layout: layoutWithPf,
      layouts: [{ name: "Main", layout: layoutWithPf }],
      portfolios: [
        { id: "main", name: "Main", currency: "USD" },
        {
          id: legacyId,
          name: "Legacy Core",
          currency: "USD",
          brokerId: "ibkr",
          brokerInstanceId: "signed-in-ibkr",
          brokerAccountId: "U999",
          cash: { amount: 2500, currency: "USD" },
          targetWeights: { AAPL: 0.5 },
        },
      ],
      brokerInstances: [signedIn, gateway],
    };
    const persistence = new AppPersistence(":memory:");
    const tickerRepository = new JsonTickerRepository();
    // Account record has accountId and no brokerageAccountId.
    const signedInAdapter = createSignedInBrokerAdapter({
      getSessionAccountId: () => "account-a",
      request: async <T,>() => ({
        accounts: [{ accountId: "U999", name: "U999", currency: "USD", source: "cloud" }],
        positions: [{ ticker: "AAPL", exchange: "NASDAQ", shares: 15, avgCost: 185, currency: "USD", accountId: "U999" }],
      }) as T,
      findBroker: () => null,
    });
    const gatewayAdapter: BrokerAdapter = {
      ...createDemoBroker(),
      id: "ibkr",
      listAccounts: async () => [{ accountId: "U999", name: "U999", currency: "USD" }],
      importPositions: async () => [{ ticker: "AAPL", exchange: "NASDAQ", shares: 15, avgCost: 185, currency: "USD", accountId: "U999" }],
    };
    const brokers = new Map<string, BrokerAdapter>([["signed-in", signedInAdapter], ["ibkr", gatewayAdapter]]);

    try {
      await expect(syncBrokerInstance({ config, instanceId: "signed-in-ibkr", brokers, tickerRepository, cloudAccountId: "account-b" }))
        .rejects.toThrow("The broker returned accounts for a different session.");
      expect(await tickerRepository.loadAllTickers()).toEqual([]);
      const signedInSync = await syncBrokerInstance({
        config,
        instanceId: "signed-in-ibkr",
        brokers,
        tickerRepository,
        resources: persistence.resources,
        cloudAccountId: "account-a",
      });

      expect(signedInSync.portfolioIds).toEqual([legacyId]);
      const reused = signedInSync.config.portfolios.find((portfolio) => portfolio.id === legacyId)!;
      expect(reused).toMatchObject({
        id: legacyId,
        name: "Legacy Core",
        cash: { amount: 2500, currency: "USD" },
        targetWeights: { AAPL: 0.5 },
        brokerInstanceId: "signed-in-ibkr",
        brokerAccountId: "U999",
        cloudAccountId: "account-a",
      });
      // Saved PF pane keeps pointing at the reused portfolio id.
      expect(signedInSync.config.layout.instances.find((pane) => pane.instanceId === "pf:legacy")?.params).toEqual({
        portfolioId: legacyId,
      });
      // Persisted account snapshot carries the owner tag and sync sanitization strips it off the wire while preserving it on pull.
      expect(loadPersistedBrokerAccounts(persistence.resources, signedIn, signedInAdapter)).toEqual([
        expect.objectContaining({ accountId: "U999", cloudAccountId: "account-a" }),
      ]);
      const wirePortfolio = sanitizePortfolio(reused);
      expect(wirePortfolio).not.toHaveProperty("cloudAccountId");
      const pulled = mergeLocalBrokerPortfolioIdentity(signedInSync.config.portfolios, [wirePortfolio], signedInSync.config.brokerInstances);
      expect(pulled.find((portfolio) => portfolio.id === legacyId)?.cloudAccountId).toBe("account-a");

      // Gateway taking over the same account keeps the portfolio id and settings and clears the signed-in owner tag.
      const gatewaySync = await syncBrokerInstance({
        config: signedInSync.config,
        instanceId: "ibkr-gateway",
        brokers,
        tickerRepository,
        existingTickers: signedInSync.tickers,
        resources: persistence.resources,
      });
      const takenOver = gatewaySync.config.portfolios.find((portfolio) => portfolio.id === legacyId)!;
      expect(takenOver).toMatchObject({
        id: legacyId,
        name: "Legacy Core",
        cash: { amount: 2500, currency: "USD" },
        targetWeights: { AAPL: 0.5 },
        brokerInstanceId: "ibkr-gateway",
      });
      expect(takenOver.cloudAccountId).toBeUndefined();
      expect(loadPersistedBrokerAccounts(persistence.resources, gateway, gatewayAdapter)?.[0]?.cloudAccountId).toBeUndefined();

      // Removing a signed-in profile with no heir removes its portfolio, positions and persisted account snapshot.
      const soloConfig: AppConfig = {
        ...signedInSync.config,
        brokerInstances: [signedIn],
      };
      const stateRef: { current: AppState } = {
        current: {
          ...createInitialState(soloConfig),
          tickers: signedInSync.tickers,
          brokerAccounts: { "signed-in-ibkr": signedInSync.brokerAccounts },
        },
      };
      const pluginRegistry = {
        brokers,
        persistence: { resources: persistence.resources },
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
      await pluginRegistry.removeBrokerInstance("signed-in-ibkr");
      expect(stateRef.current.config.portfolios.map((portfolio) => portfolio.id)).toEqual(["main"]);
      expect(stateRef.current.tickers.has("AAPL")).toBe(false);
      expect(loadPersistedBrokerAccounts(persistence.resources, signedIn, signedInAdapter)).toBeNull();
    } finally {
      persistence.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("a Flex profile beside a sign-in that ends", () => {
  type Holding = [ticker: string, shares: number];
  type AccountFigures = Partial<BrokerAccount>;
  /** What Gloom answers about the sign-in, as which account. An error is a request that failed; without a session nobody asks. */
  type SignInAnswer = Partial<SignedInBrokerConnection> & { askedBy?: string } | Error | "signed out" | "email not verified" | "session not verified yet";

  const signedIn: BrokerInstanceConfig = {
    id: "signed-in-ibkr", brokerType: "signed-in", label: "Interactive Brokers", connectionMode: "ibkr", config: {}, enabled: true,
  };
  const flex: BrokerInstanceConfig = {
    id: "ibkr-flex", brokerType: "ibkr", label: "IBKR Flex", connectionMode: "flex", config: { connectionMode: "flex", token: "t", queryId: "1" }, enabled: true,
  };
  const session = { accountId: "gloom-a", signal: new AbortController().signal };
  const ended: SignInAnswer = { status: "reauth_required", accountIds: ["U1", "U2"] };
  const live: SignInAnswer = { status: "connected", accountIds: ["U1", "U2"] };
  const gone: SignInAnswer = { status: "not_connected", accountIds: [] };

  const held = (portfolioId: string, shares: number, broker = "signed-in") => ({
    portfolio: portfolioId, shares, avgCost: 100, currency: "USD", broker,
    ...(broker === "manual" ? {} : { brokerInstanceId: broker === "signed-in" ? signedIn.id : flex.id, brokerAccountId: portfolioId.split(":")[2] }),
  });
  const position = ([ticker, shares]: Holding, accountId: string) => ({ ticker, exchange: "NASDAQ", shares, avgCost: 100, currency: "USD", accountId });

  const readingSignIn = (answer: SignInAnswer) => {
    const asking = typeof answer === "string" ? null
      : { ...session, accountId: "askedBy" in answer && answer.askedBy ? answer.askedBy : session.accountId };
    return (brokerId: string) => readSignIn(brokerId, {
      getSession: () => asking,
      getSessionGap: () => (answer === "signed out" ? "signed-out" : answer === "email not verified" ? "unverified-email" : null),
      fetchConnection: async () => {
        if (answer instanceof Error) throw answer;
        return answer as SignedInBrokerConnection;
      },
    });
  };

  function adapters(accounts: Record<string, Holding[]>, figures: Record<string, AccountFigures> = {}) {
    const positions = () => Object.entries(accounts).flatMap(([accountId, holdings]) => holdings.map((holding) => position(holding, accountId)));
    const flexAdapter: BrokerAdapter = {
      ...createDemoBroker(),
      id: "ibkr",
      listAccounts: async () => Object.keys(accounts).map((accountId) => ({ accountId, name: accountId, currency: "USD", ...figures[accountId] })),
      importPositions: async () => positions(),
    };
    const signedInAdapter = createSignedInBrokerAdapter({
      getSessionAccountId: () => session.accountId,
      request: async <T,>() => ({
        accounts: Object.keys(accounts).map((accountId) => ({ accountId, name: accountId, currency: "USD", source: "cloud" })),
        positions: positions(),
      }) as T,
      findBroker: () => null,
    });
    return new Map<string, BrokerAdapter>([["ibkr", flexAdapter], ["signed-in", signedInAdapter]]);
  }

  /** The user's account as the sign-in last synced it: U1 named and annotated, open in a pane, and U2. */
  function startingPoint(profiles: BrokerInstanceConfig[] = [signedIn, flex]) {
    const base = createDefaultConfig("/tmp/gloomberb-flex-after-sign-in");
    const pane = createPaneInstance("portfolio-list", { instanceId: "pf:retirement", binding: { kind: "none" }, params: { portfolioId: "broker:signed-in-ibkr:U1" } });
    const layout = { ...base.layout, instances: [...base.layout.instances, pane] };
    const portfolio = (accountId: string, more: Partial<Portfolio> = {}): Portfolio => ({
      id: `broker:signed-in-ibkr:${accountId}`, name: accountId, currency: "USD", brokerId: "ibkr", brokerInstanceId: signedIn.id,
      brokerAccountId: accountId, cloudAccountId: session.accountId, lastSyncedAt: 5, ...more,
    });
    const config: AppConfig = {
      ...base,
      layout,
      layouts: [{ name: "Main", layout }],
      portfolios: [
        { id: "main", name: "Main", currency: "USD" },
        portfolio("U1", { name: "Retirement", description: "Long term", cash: { amount: 250, currency: "USD" }, targetWeights: { AAPL: 50 } }),
        portfolio("U2"),
      ],
      brokerInstances: profiles,
    };
    const tickers = [
      createTestTicker("AAPL", "AAPL", { portfolios: [u1, u2], positions: [held(u1, 12), held(u1, 1, "manual"), held(u2, 7)] }),
      createTestTicker("MSFT", "MSFT", { portfolios: [u1], positions: [held(u1, 5)] }),
    ];
    return { config, tickers: new Map(tickers.map((ticker) => [ticker.metadata.ticker, ticker])) };
  }
  const u1 = "broker:signed-in-ibkr:U1";
  const u2 = "broker:signed-in-ibkr:U2";

  /** Broker shares by ticker in one portfolio, every profile's counted; a ticker held twice adds up. */
  const sharesIn = (tickers: ReadonlyMap<string, TickerRecord>, portfolioId: string) => Object.fromEntries([...tickers.values()].flatMap(({ metadata }) => {
    const positions = metadata.positions.filter((entry) => entry.portfolio === portfolioId && entry.broker !== "manual");
    return positions.length ? [[metadata.ticker, positions.reduce((total, entry) => total + entry.shares, 0)]] : [];
  }));

  function sync(
    state: { config: AppConfig; tickers: Map<string, TickerRecord> },
    profile: BrokerInstanceConfig,
    accounts: Record<string, Holding[]>,
    answer: SignInAnswer = ended,
    { figures, ...args }: Partial<Parameters<typeof syncBrokerInstance>[0]> & { figures?: Record<string, AccountFigures> } = {},
  ) {
    return syncBrokerInstance({
      config: state.config, existingTickers: state.tickers, instanceId: profile.id, brokers: adapters(accounts, figures),
      tickerRepository: new JsonTickerRepository(undefined, [...state.tickers.values()]), cloudAccountId: session.accountId,
      readSignIn: readingSignIn(answer), ...args,
    });
  }

  test("the ended sign-in's portfolio goes to Flex whole, back to a renewed one, and to Flex again", async () => {
    const before = startingPoint();
    const taken = await sync(before, flex, { U1: [["AAPL", 10], ["VTI", 3]], U2: [["AAPL", 7]] });

    const [main, retirement, other] = before.config.portfolios as [Portfolio, Portfolio, Portfolio];
    const { cloudAccountId: _owner, ...kept } = retirement;
    expect(taken.config.portfolios).toEqual([
      main,
      { ...kept, brokerInstanceId: flex.id, lastSyncedAt: expect.any(Number) },
      expect.objectContaining({ id: other.id, name: "U2", brokerInstanceId: flex.id }),
    ]);
    expect(taken.config.layouts).toBe(before.config.layouts);
    expect(sharesIn(taken.tickers, u1)).toEqual({ AAPL: 10, VTI: 3 });
    expect(sharesIn(taken.tickers, u2)).toEqual({ AAPL: 7 });
    // MSFT was the sign-in's alone; the lot entered by hand is the user's.
    expect(taken.tickers.get("MSFT")!.metadata).toMatchObject({ positions: [], portfolios: [] });
    expect(taken.tickers.get("AAPL")!.metadata.positions).toContainEqual(held(u1, 1, "manual"));

    const renewed = await sync(taken, signedIn, { U1: [["AAPL", 13]], U2: [["AAPL", 7]] }, live);
    expect(renewed.config.portfolios[1]).toMatchObject({ id: u1, name: "Retirement", brokerInstanceId: signedIn.id, cloudAccountId: session.accountId });
    expect(sharesIn(renewed.tickers, u1)).toEqual({ AAPL: 13 });
    const flexAgain = { U1: [["AAPL", 10]], U2: [["AAPL", 7]] } satisfies Record<string, Holding[]>;
    expect(sharesIn((await sync(renewed, flex, flexAgain, live)).tickers, u1)).toEqual({ AAPL: 13 });

    const takenAgain = await sync(renewed, flex, flexAgain);
    expect(takenAgain.config.portfolios[1]).toMatchObject({ id: u1, name: "Retirement", brokerInstanceId: flex.id });
    expect(sharesIn(takenAgain.tickers, u1)).toEqual({ AAPL: 10 });
  });

  test("a sign-in that is live, or that nothing is known about, keeps its portfolio", async () => {
    const cases: Record<string, SignInAnswer> = {
      live,
      "past its date but not refused": { ...live, expiresAt: "2020-01-01T00:00:00.000Z", expiresSoon: true },
      "request failed": new ApiRequestError("Could not reach Gloom.", { status: 503 }),
      "refused session": new ApiRequestError("Unauthorized", { status: 401 }),
      "session not verified yet": "session not verified yet",
    };
    for (const [name, answer] of Object.entries(cases)) {
      const before = startingPoint();
      const result = await sync(before, flex, { U1: [["AAPL", 10], ["VTI", 3]] }, answer);
      expect({ name, portfolios: result.config.portfolios, tickers: [...result.tickers] })
        .toEqual({ name, portfolios: before.config.portfolios, tickers: [...before.tickers] });
      expect({ name, keptReason: result.keptReason }).toEqual({ name, keptReason: null });
    }
  });

  test("one only the user can settle keeps its portfolio too, and the sync says so", async () => {
    const cases: Array<[answer: SignInAnswer, says: string]> = [
      ["signed out", "Sign in to Gloom"],
      ["email not verified", "Verify your email"],
      // Another Gloom account's sign-in may be live, whatever this one is told of its own.
      [{ ...ended, askedBy: "gloom-b" }, "not connected to this Gloom account"],
      [{ ...live, askedBy: "gloom-b" }, "not connected to this Gloom account"],
      [{ ...gone, askedBy: "gloom-b" }, "not connected to this Gloom account"],
    ];
    for (const [answer, says] of cases) {
      const before = startingPoint();
      const tickerRepository = new JsonTickerRepository(undefined, [...before.tickers.values()]);
      const saved = JSON.stringify(await tickerRepository.loadAllTickers());
      const failure = await sync(before, flex, { U1: [["AAPL", 10]] }, answer, { tickerRepository }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(BrokerHoldingsKeptError);
      expect((failure as BrokerHoldingsKeptError).message).toContain(says);
      // Known all the same, so the portfolio goes to Flex when the user removes the sign-in.
      expect((failure as BrokerHoldingsKeptError).accounts.map((account) => account.accountId)).toEqual(["U1"]);
      expect(JSON.stringify(await tickerRepository.loadAllTickers())).toBe(saved);
    }
  });

  test("a statement of two accounts says which one it could not write", async () => {
    // Flex holds both here; a sign-in on another device has since taken U1.
    const { config, tickers } = await sync(startingPoint(), flex, { U1: [["AAPL", 12]], U2: [["AAPL", 7]] });
    const { broker: _broker, brokerInstanceId: _profile, brokerAccountId: _account, ...pulledLot } = held(u1, 14);
    const lots = tickers.get("AAPL")!.metadata.positions.filter((entry) => entry.portfolio !== u1);
    const before = { config, tickers: new Map([["AAPL", createTestTicker("AAPL", "AAPL", { portfolios: [u1, u2], positions: [...lots, { ...pulledLot, broker: "signed-in" }] })]]) };
    for (const [answer, says] of [["signed out", "Retirement: A broker sign-in"], [gone, "Retirement: The broker sign-in"]] as const) {
      const result = await sync(before, flex, { U1: [["AAPL", 10]], U2: [["AAPL", 8]] }, answer);
      expect([sharesIn(result.tickers, u1), sharesIn(result.tickers, u2)]).toEqual([{ AAPL: 14 }, { AAPL: 8 }]);
      expect(result.keptReason).toStartWith(says);
    }
  });

  test("a statement that fails, is cancelled, or comes back empty changes nothing", async () => {
    const cancelled = new AbortController();
    const answering = adapters({ U1: [["AAPL", 10]] });
    answering.set("ibkr", { ...answering.get("ibkr")!, importPositions: async () => { cancelled.abort(); return [position(["AAPL", 10], "U1")]; } });
    const failing = adapters({});
    failing.set("ibkr", { ...failing.get("ibkr")!, importPositions: async () => { throw new Error("Statement generation in progress."); } });

    // Before the hand-over, and after it, when Flex holds the portfolio itself.
    const handedOver = await sync(startingPoint(), flex, { U1: [["AAPL", 10]], U2: [["AAPL", 7]] });
    for (const before of [startingPoint(), { config: handedOver.config, tickers: handedOver.tickers }]) {
      const tickerRepository = new JsonTickerRepository(undefined, [...before.tickers.values()]);
      const saved = JSON.stringify(await tickerRepository.loadAllTickers());
      await expect(sync(before, flex, {}, ended, { brokers: failing, tickerRepository })).rejects.toThrow("Statement generation");
      await expect(sync(before, flex, {}, ended, { brokers: answering, signal: cancelled.signal, tickerRepository })).rejects.toThrow("cancelled");
      await expect(sync(before, flex, {}, ended, { tickerRepository })).rejects.toThrow(BrokerHoldingsKeptError);
      expect(JSON.stringify(await tickerRepository.loadAllTickers())).toBe(saved);
    }

    // The account without positions: a query that leaves them out, unless its own figures say all is cash.
    await expect(sync(startingPoint(), flex, { U1: [] })).rejects.toThrow("lists no positions");
    await expect(sync(startingPoint(), flex, { U1: [] }, ended, { figures: { U1: { netLiquidation: 9_000, totalCashValue: 400 } } })).rejects.toThrow("lists no positions");
    // Positions that name no account, also when the figures read as cash (futures carry no value of their own).
    const unnamed = adapters({ U1: [] }, { U1: { netLiquidation: 9_000, totalCashValue: 9_000 } });
    unnamed.set("ibkr", { ...unnamed.get("ibkr")!, importPositions: async () => [{ ...position(["AAPL", 10], "U1"), accountId: undefined }] });
    await expect(sync(startingPoint(), flex, {}, ended, { brokers: unnamed })).rejects.toThrow("name no account");
    const soldOut = await sync(startingPoint(), flex, { U1: [] }, ended, { figures: { U1: { netLiquidation: 9_000, totalCashValue: 9_000 } } });
    expect(soldOut.config.portfolios[1]).toMatchObject({ id: u1, brokerInstanceId: flex.id });
    expect(sharesIn(soldOut.tickers, u1)).toEqual({});
  });

  test("only the account Flex reports moves", async () => {
    const before = startingPoint();
    const result = await sync(before, flex, { U1: [["AAPL", 10]] });
    expect(result.config.portfolios[1]).toMatchObject({ id: u1, brokerInstanceId: flex.id });
    expect(result.config.portfolios[2]).toEqual(before.config.portfolios[2]!);
    expect(sharesIn(result.tickers, u1)).toEqual({ AAPL: 10 });
    expect(sharesIn(result.tickers, u2)).toEqual({ AAPL: 7 });
  });

  test("a profile kept on this device takes over only what is kept here too", async () => {
    const localFlex = { ...flex, localOnly: true };
    const localSignIn = { ...signedIn, localOnly: true };
    await expect(sync(startingPoint([signedIn, localFlex]), flex, { U1: [["AAPL", 10]] })).rejects.toThrow("Account data");
    for (const profiles of [[localSignIn, localFlex], [localSignIn, flex]]) {
      const taken = await sync(startingPoint(profiles), flex, { U1: [["AAPL", 10]] });
      expect(taken.config.portfolios[1]).toMatchObject({ id: u1, brokerInstanceId: flex.id });
    }
  });

  describe("a portfolio pulled while a sign-in holds it", () => {
    const second = { ...flex, id: "ibkr-second" };
    // Who made it says nothing about who holds it now: another Flex profile, this one, or one since removed.
    const shapes: Record<string, { maker: string; link?: string }> = {
      "made by another Flex profile": { maker: flex.id },
      "made by this profile": { maker: second.id },
      "made by a profile that is gone": { maker: "ibkr-gone" },
      "still linked to another Flex profile here": { maker: flex.id, link: flex.id },
      "still linked to this profile": { maker: second.id, link: second.id },
    };
    const pulled = ({ maker, link }: { maker: string; link?: string }) => {
      const id = `broker:${maker}:U1`;
      const portfolio: Portfolio = {
        id, name: "Retirement", currency: "USD", brokerId: "ibkr", lastSyncedAt: 5, ...(link ? { brokerInstanceId: link, brokerAccountId: "U1" } : {}),
      };
      const row = (ticker: string, shares: number) => createTestTicker(ticker, ticker, {
        portfolios: [id], positions: [{ portfolio: id, shares, avgCost: 100, currency: "USD", broker: "signed-in" }],
      });
      const { config } = startingPoint([signedIn, flex, second]);
      return { id, config: { ...config, portfolios: [portfolio] }, tickers: new Map([["AAPL", row("AAPL", 12)], ["MSFT", row("MSFT", 5)]]) };
    };
    const older = { U1: [["AAPL", 10]] } satisfies Record<string, Holding[]>;

    for (const [name, shape] of Object.entries(shapes)) {
      for (const [state, answer] of Object.entries({
        live, "live, its accounts not named": { ...live, accountIds: [] }, "request failed": new Error("offline"), "session not verified yet": "session not verified yet" as const,
      })) {
        test(`${name}: kept without a word (${state})`, async () => {
          for (const statement of [older, { U1: [] }]) {
            const before = pulled(shape);
            const result = await sync(before, second, statement, answer);
            expect(result.config.portfolios).toEqual(before.config.portfolios);
            expect([...result.tickers]).toEqual([...before.tickers]);
            expect(result.keptReason).toBeNull();
          }
        });
      }

      for (const [state, answer, says] of [
        ["signed out", "signed out", "Sign in to Gloom"],
        ["not connected", gone, "not connected to this Gloom account"],
        ["live for other accounts", { ...live, accountIds: ["U2"] }, "not connected to this Gloom account"],
      ] as Array<[string, SignInAnswer, string]>) {
        test(`${name}: kept, and says what to do (${state}); Flex writes it once the sign-in is removed`, async () => {
          const before = pulled(shape);
          await expect(sync(before, second, older, answer)).rejects.toThrow(says);
          const without = { ...before, config: { ...before.config, brokerInstances: before.config.brokerInstances.filter((entry) => entry.id !== signedIn.id) } };
          const result = await sync(without, second, older, answer);
          expect(result.config.portfolios.map((portfolio) => [portfolio.id, portfolio.name])).toEqual([[before.id, "Retirement"]]);
          expect(sharesIn(result.tickers, before.id)).toEqual({ AAPL: 10 });
        });
      }

      test(`${name}: an ended one hands it over, but not to a statement without positions`, async () => {
        const before = pulled(shape);
        const taken = await sync(before, second, older);
        expect(taken.config.portfolios).toEqual([expect.objectContaining({ id: before.id, name: "Retirement", brokerInstanceId: second.id })]);
        expect(sharesIn(taken.tickers, before.id)).toEqual({ AAPL: 10 });
        await expect(sync(before, second, { U1: [] })).rejects.toThrow("lists no positions");
      });
    }
  });

  describe("a sign-in that syncs while the statement is on its way", () => {
    type State = { config: AppConfig; tickers: Map<string, TickerRecord> };
    const statement = { U1: [["AAPL", 10], ["VTI", 3]] } satisfies Record<string, Holding[]>;
    /** The Flex sync that read `read`, applied on `now` the way the app applies one. */
    const commitLate = async (read: State, now: State) => {
      const late = await sync(read, flex, statement, ended, { deferPersistence: true });
      late.rebase(now);
      return { portfolios: rebaseBrokerSyncConfig(now.config, read.config, late.config, flex.id).portfolios, tickers: late.tickers };
    };
    const renew = (read: State) => sync(read, signedIn, { U1: [["AAPL", 14]], U2: [["AAPL", 8]] }, live);
    const handedOver = () => sync(startingPoint(), flex, { U1: [["AAPL", 11]], U2: [["AAPL", 7]] });

    test("keeps a portfolio that was being handed over", async () => {
      const read = startingPoint();
      const renewed = await renew(read);
      const { portfolios, tickers } = await commitLate(read, renewed);
      expect(portfolios).toEqual(renewed.config.portfolios);
      expect([sharesIn(tickers, u1), sharesIn(tickers, u2)]).toEqual([{ AAPL: 14 }, { AAPL: 8 }]);
    });

    test("keeps one Flex held already, also where the statement no longer lists the account", async () => {
      const read = await handedOver();
      const renewed = await renew(read);
      const { portfolios, tickers } = await commitLate(read, renewed);
      expect(portfolios).toEqual(renewed.config.portfolios);
      expect([sharesIn(tickers, u1), sharesIn(tickers, u2)]).toEqual([{ AAPL: 14 }, { AAPL: 8 }]);
    });

    test("keeps what a pull brought from another device, where the link stays Flex's", async () => {
      const read = await handedOver();
      const now: State = {
        config: { ...read.config, portfolios: read.config.portfolios.map((entry) => (entry.id === u1 ? { ...entry, lastSyncedAt: entry.lastSyncedAt! + 1 } : entry)) },
        tickers: new Map([["AAPL", createTestTicker("AAPL", "AAPL", { portfolios: [u1], positions: [{ portfolio: u1, shares: 14, avgCost: 100, currency: "USD", broker: "signed-in" }] })]]),
      };
      const { portfolios, tickers } = await commitLate(read, now);
      expect(portfolios.find((entry) => entry.id === u1)).toEqual(now.config.portfolios[1]!);
      expect(sharesIn(tickers, u1)).toEqual({ AAPL: 14 });
    });

    test("keeps its place in the list, for a caller that takes the sync's own config", async () => {
      const { config, tickers } = await handedOver();
      const [main, ...accounts] = config.portfolios;
      const read = { config: { ...config, portfolios: [...accounts, main!] }, tickers };
      const renewed = await renew(read);
      const late = await sync(read, flex, statement, ended, { deferPersistence: true });
      late.rebase(renewed);
      expect(late.config.portfolios).toEqual(renewed.config.portfolios);
    });

    test("is not mistaken for an edit made meanwhile: the hand-over goes on", async () => {
      const read = startingPoint();
      const portfolios = read.config.portfolios.map((entry) => (entry.id === u1 ? { ...entry, name: "Pension" } : entry));
      const taken = await commitLate(read, { ...read, config: { ...read.config, portfolios } });
      expect(taken.portfolios[1]).toMatchObject({ name: "Pension", brokerInstanceId: flex.id });
      expect(sharesIn(taken.tickers, u1)).toEqual({ AAPL: 10, VTI: 3 });
    });
  });

  /** The app's own broker syncs and removals over its state, as the Brokers pane runs them. */
  const harness = createOpenTuiTestHarness();
  async function openApp(app: { readonly state: AppState; dispatch: (action: AppAction) => void; tickerRepository: JsonTickerRepository }) {
    let statement: Record<string, Holding[]> | Error = {};
    const answered = () => { if (statement instanceof Error) throw statement; return adapters(statement).get("ibkr")!; };
    const brokers = adapters({});
    brokers.set("ibkr", { ...brokers.get("ibkr")!, listAccounts: async (profile) => answered().listAccounts!(profile), importPositions: async (profile) => answered().importPositions(profile) });
    const pluginRegistry = {
      brokers, persistence: { resources: new MemoryResourceStore() }, events: { emit() {} },
      bindHost(actions: object) { Object.assign(this, actions); return () => {}; },
    } as unknown as PluginRegistry;
    const shared = { dispatch: app.dispatch, pluginRegistry, stateRef: { get current() { return app.state; } }, tickerRepository: app.tickerRepository as unknown as TickerRepository };
    let runtime!: AppBrokerImportRuntime;
    await harness.render(createElement(() => { runtime = useBrokerImportRuntime({ ...shared, refreshQuote: () => {} }); return null; }));
    const imports: Array<Promise<unknown>> = [];
    bindPluginRegistryRuntimeAccess({
      ...shared, dataProvider: createTestDataProvider(), marketData: {} as any,
      importBrokerPositions: (id) => { const run = runtime.importBrokerPositions(id); imports.push(run); return run; },
    });
    return {
      /** What Flex answers from now on. */
      answer: (next: typeof statement) => { statement = next; },
      sync: (profile: BrokerInstanceConfig) => pluginRegistry.syncBrokerInstance(profile.id),
      confirm: (profile: BrokerInstanceConfig) => brokerProfileRemovalConfirm(profile, profile.label, brokerRemovalOutcome(app.state, profile, brokers), async () => {}).body,
      remove: async (profile: BrokerInstanceConfig) => {
        await removeBrokerProfile(profile, profile.label, (id) => pluginRegistry.removeBrokerInstance(id));
        await Promise.allSettled(imports);
      },
    };
  }

  describe("removing the sign-in, as the row of a Flex profile it holds up advises", () => {
    captureConfigSaves();
    afterEach(() => {
      setCloudApiFetchTransport(null);
      apiClient.setSessionToken(null);
    });
    const signedInTo = (accountId: string | null) => {
      setCloudApiFetchTransport((async (_input: unknown, init?: RequestInit) => (
        init?.method === "DELETE" ? Response.json({ disconnected: true }) : Response.json({ broker: "ibkr", scopes: [], canTrade: false, ...gone })
      )) as unknown as typeof fetch);
      apiClient.setSessionToken(accountId && "token");
      if (accountId) apiClient.restoreCachedUser({ ...verifiedUser, id: accountId });
    };
    async function open(start: { config: AppConfig; tickers: Map<string, TickerRecord> }) {
      const app = {
        state: { ...createInitialState(start.config), tickers: start.tickers } as AppState,
        dispatch: (action: AppAction) => { app.state = appReducer(app.state, action); },
        tickerRepository: new JsonTickerRepository(undefined, [...start.tickers.values()]),
      };
      return Object.assign(await openApp(app), { app });
    }
    const removal = (...lines: string[]) => [
      'Remove "Interactive Brokers" and imported broker data?', ...lines, "This also disconnects Interactive Brokers from your other devices and agents.",
    ];
    const older = { U1: [["AAPL", 10], ["VTI", 3]] } satisfies Record<string, Holding[]>;

    for (const [session, accountId] of [["signed out", null], ["signed in", "gloom-b"]] as const) {
      test(`${session}: its portfolio is Flex's from then on, whole; one the statement does not list goes`, async () => {
        signedInTo(accountId);
        const { app, answer, sync: syncProfile, confirm, remove } = await open(startingPoint());
        answer(older);
        const failure = await syncProfile(flex).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(BrokerHoldingsKeptError);
        expect((failure as BrokerHoldingsKeptError).accounts.map((account) => account.accountId)).toEqual(["U1"]);
        expect(app.state.brokerSyncErrors[flex.id]).toContain("emove that sign-in in Brokers");
        expect(confirm(signedIn)).toEqual(removal("Retirement will be kept by IBKR Flex.", "U2 will be removed."));

        const [main, { cloudAccountId: _owner, ...retirement }] = app.state.config.portfolios as [Portfolio, Portfolio, Portfolio];
        // The broker refuses another statement so soon: the last holdings stay until it gives one.
        answer(new Error("Too many requests."));
        await remove(signedIn);
        expect(app.state.config.brokerInstances).toEqual([flex]);
        expect(app.state.config.portfolios).toEqual([main, { ...retirement, brokerInstanceId: flex.id }]);
        expect([sharesIn(app.state.tickers, u1), sharesIn(app.state.tickers, u2)]).toEqual([{ AAPL: 12, MSFT: 5 }, {}]);

        answer(older);
        await syncProfile(flex);
        expect(app.state.config.portfolios).toEqual([main, { ...retirement, brokerInstanceId: flex.id, lastSyncedAt: expect.any(Number) }]);
        const saved = new Map((await app.tickerRepository.loadAllTickers()).map((ticker) => [ticker.metadata.ticker, ticker]));
        for (const tickers of [app.state.tickers, saved]) {
          expect(sharesIn(tickers, u1)).toEqual({ AAPL: 10, VTI: 3 });
          expect(tickers.get("AAPL")!.metadata.positions).toContainEqual(held(u1, 1, "manual"));
        }
        expect(app.state.brokerSyncErrors[flex.id]).toBeUndefined();
      });
    }

    test("one pulled from another device goes to Flex too, linked here or not", async () => {
      signedInTo(null);
      for (const link of [undefined, flex.id]) {
        const start = startingPoint();
        const config = { ...start.config, portfolios: start.config.portfolios.slice(0, 2).map(({ brokerInstanceId: _profile, brokerAccountId: _account, cloudAccountId: _owner, ...portfolio }) => (
          portfolio.id === u1 && link ? { ...portfolio, brokerInstanceId: link, brokerAccountId: "U1" } : portfolio
        )) };
        const row = createTestTicker("AAPL", "AAPL", { portfolios: [u1], positions: [{ portfolio: u1, shares: 12, avgCost: 100, currency: "USD", broker: "signed-in" }] });
        const { app, answer, sync: syncProfile, confirm, remove } = await open({ config, tickers: new Map([["AAPL", row]]) });
        answer(older);
        await expect(syncProfile(flex)).rejects.toThrow("Sign in to Gloom");
        expect(confirm(signedIn)).toEqual(removal("Retirement will be kept by IBKR Flex."));
        await remove(signedIn);
        expect(app.state.config.portfolios.map(({ id, name, brokerInstanceId }) => [id, name, brokerInstanceId])).toEqual([["main", "Main", undefined], [u1, "Retirement", flex.id]]);
        expect(sharesIn(app.state.tickers, u1)).toEqual({ AAPL: 10, VTI: 3 });
      }
    });

    test("where Flex keeps its data elsewhere, the row and the confirm say what that does, and how to avoid it", async () => {
      signedInTo(null);
      const localFlex = { ...flex, localOnly: true };
      const localSignIn = { ...signedIn, localOnly: true };
      const avoid = "To avoid that, first change Account data in IBKR Flex.";
      const cases: Array<[profiles: BrokerInstanceConfig[], line: string, safe: boolean]> = [
        [[signedIn, flex], "Retirement will be kept by IBKR Flex.", true],
        [[localSignIn, localFlex], "Retirement will be kept by IBKR Flex.", true],
        [[signedIn, localFlex], `Retirement will be kept by IBKR Flex on this device only, and removed from your other devices. ${avoid}`, false],
        [[localSignIn, flex], `Retirement will be kept by IBKR Flex and uploaded to Gloom Cloud. ${avoid}`, false],
      ];
      for (const [profiles, line, safe] of cases) {
        const { app, answer, sync: syncProfile, confirm, remove } = await open(startingPoint(profiles));
        answer(older);
        await expect(syncProfile(flex)).rejects.toThrow(BrokerHoldingsKeptError);
        expect(app.state.brokerSyncErrors[flex.id]!.includes("If you remove it, first change Account data")).toBe(!safe);
        expect(confirm(signedIn)).toEqual(removal(line, "U2 will be removed."));
        // Following that advice leaves the portfolio where it is kept.
        const flipped = app.state.config.brokerInstances.map((entry) => (entry.id === flex.id ? { ...entry, localOnly: !entry.localOnly } : entry));
        const moved = brokerRemovalOutcome({ ...app.state, config: { ...app.state.config, brokerInstances: flipped } }, signedIn, adapters({}));
        expect(moved.kept.map((entry) => entry.placeChange === null)).toEqual([!safe]);
        await remove(signedIn);
        expect(app.state.config.portfolios[1]).toMatchObject({ id: u1, name: "Retirement", brokerInstanceId: flex.id });
        expect(localOnlyScope(app.state.config)?.portfolioIds.has(u1) ?? false).toBe(profiles[1]!.localOnly ?? false);
        expect(sharesIn(app.state.tickers, u1)).toEqual({ AAPL: 10, VTI: 3 });
      }

      // Flex took it over already, and only the sign-in it was made for keeps it on this device.
      const taken = await sync(startingPoint([localSignIn, flex]), flex, { U1: [["AAPL", 10]], U2: [["AAPL", 7]] });
      const { confirm } = await open({ config: taken.config, tickers: taken.tickers });
      expect(confirm(signedIn)).toEqual(removal(`Retirement, U2 will be kept by IBKR Flex and uploaded to Gloom Cloud. ${avoid}`));
    });

    test("a profile that leaves it where it is kept comes before one that does not", async () => {
      const second = { ...flex, id: "ibkr-second", label: "Second Flex" };
      const { app, confirm } = await open(startingPoint([signedIn, { ...flex, localOnly: true }, second]));
      for (const { id } of [flex, second]) app.dispatch({ type: "SET_BROKER_ACCOUNTS", instanceId: id, accounts: [{ accountId: "U1", name: "U1" }, { accountId: "U2", name: "U2" }] });
      expect(confirm(signedIn)).toEqual(removal("Retirement, U2 will be kept by Second Flex."));
    });

    test("without a profile to keep any, the confirm reads as before", async () => {
      const { app, confirm } = await open(startingPoint());
      const before = removal("Broker-managed portfolios, positions, and contracts will be removed.");
      expect(confirm(signedIn)).toEqual(before);
      app.dispatch({ type: "SET_BROKER_ACCOUNTS", instanceId: flex.id, accounts: [{ accountId: "U9", name: "U9" }] });
      expect(confirm(signedIn)).toEqual(before);
    });
  });

  describe("on synced devices", () => {
    captureConfigSaves();
    let clock = Date.UTC(2026, 11, 1);
    // Each step a minute after the last: the latest broker sync wins a merge.
    const later = () => setSystemTime(new Date(clock += 60_000));
    beforeEach(later);
    afterEach(() => { setSystemTime(); });

    function device(cloud: ReturnType<typeof createSharedCloud>, start: { config: AppConfig; tickers: Map<string, TickerRecord> }) {
      let state: AppState = { ...createInitialState(start.config), tickers: start.tickers };
      let baseline: Record<string, unknown> | null = null;
      const tickerRepository = new JsonTickerRepository(undefined, [...start.tickers.values()]);
      const dispatch = (action: AppAction) => { state = appReducer(state, action); };
      const transport = cloud.transport({ online: true });
      const controller = new CloudSyncController();
      controller.setRuntime({
        getState: () => state,
        dispatch,
        tickerRepository: tickerRepository as unknown as TickerRepository,
        baselineStore: { load: () => baseline, save: (payloads) => { baseline = payloads; } },
        getContributors: () => [coreConfigSyncContributor, coreCollectionsSyncContributor].map((contributor) => ({ pluginId: "test", contributor })),
        getTransport: () => ({ pluginId: "test", transport }),
      });
      return {
        dispatch,
        tickerRepository,
        get state() { return state; },
        get config() { return state.config; },
        shares: (portfolioId: string) => sharesIn(state.tickers, portfolioId),
        portfolios: () => state.config.portfolios.map((portfolio) => `${portfolio.id} ${portfolio.name}`),
        cloudSync: async () => { later(); await controller.requestSync({ reason: "state-change" }); },
        /** A broker sync, applied the way the app applies one. */
        brokerSync: async (profile: BrokerInstanceConfig, accounts: Record<string, Holding[]>, answer?: SignInAnswer) => {
          later();
          const base = state.config;
          const result = await sync({ config: base, tickers: new Map(state.tickers) }, profile, accounts, answer, { deferPersistence: true, tickerRepository });
          result.rebase(state);
          dispatch({ type: "SET_CONFIG", config: rebaseBrokerSyncConfig(state.config, base, result.config, profile.id) });
          for (const ticker of [...result.addedTickers, ...result.updatedTickers]) dispatch({ type: "UPDATE_TICKER", ticker });
          await result.commit();
        },
      };
    }
    const newDevice = (cloud: ReturnType<typeof createSharedCloud>) => device(cloud, {
      config: createDefaultConfig("/tmp/gloomberb-flex-after-sign-in-second"), tickers: new Map(),
    });
    const names = ["main Main", `${u1} Retirement`, `${u2} U2`];

    test("a hand-over on one reaches the others as the same portfolio, and none undoes it", async () => {
      const cloud = createSharedCloud();
      const laptop = device(cloud, startingPoint());
      await laptop.cloudSync();
      const phone = newDevice(cloud);
      // One that synced the sign-in itself, with Flex details of its own.
      const desktop = device(cloud, startingPoint());
      await phone.cloudSync();
      await desktop.cloudSync();

      await laptop.brokerSync(flex, { U1: [["AAPL", 10], ["VTI", 3]] });
      await laptop.cloudSync();
      for (const other of [phone, desktop]) {
        await other.cloudSync();
        expect(other.portfolios()).toEqual(names);
        expect(other.shares(u1)).toEqual({ AAPL: 10, VTI: 3 });
        expect(other.shares(u2)).toEqual({ AAPL: 7 });
      }
      // One that cannot tell, as an older app never does, writes nothing over it.
      await desktop.brokerSync(flex, { U1: [["AAPL", 1]] }, new Error("offline"));
      await desktop.cloudSync();
      await laptop.cloudSync();
      expect(laptop.portfolios()).toEqual(names);
      expect(laptop.shares(u1)).toEqual({ AAPL: 10, VTI: 3 });

      // Renewed on the desktop: the laptop's Flex leaves the pulled holdings alone until it ends again.
      await desktop.brokerSync(signedIn, { U1: [["AAPL", 14]], U2: [["AAPL", 7]] }, live);
      await desktop.cloudSync();
      await laptop.cloudSync();
      await laptop.brokerSync(flex, { U1: [["AAPL", 10]] }, live);
      expect(laptop.shares(u1)).toEqual({ AAPL: 14 });
      expect(laptop.portfolios()).toEqual(names);
      await laptop.brokerSync(flex, { U1: [["AAPL", 14], ["VTI", 1]] });
      await laptop.cloudSync();
      await desktop.cloudSync();
      expect(desktop.shares(u1)).toEqual({ AAPL: 14, VTI: 1 });
      expect(desktop.portfolios()).toEqual(names);
    });

    test("Flex details kept on a device that never synced the sign-in take over the pulled portfolio", async () => {
      const cloud = createSharedCloud();
      const laptop = device(cloud, startingPoint([signedIn]));
      await laptop.cloudSync();
      const desktop = newDevice(cloud);
      await desktop.cloudSync();
      const ownFlex = { ...flex, id: "ibkr-desktop" };
      desktop.dispatch({ type: "SET_CONFIG", config: { ...desktop.config, brokerInstances: [...desktop.config.brokerInstances, ownFlex] } });

      await desktop.brokerSync(ownFlex, { U1: [["AAPL", 9]] }, live);
      expect(desktop.portfolios()).toEqual(names);
      expect(desktop.shares(u1)).toEqual({ AAPL: 12, MSFT: 5 });
      await desktop.brokerSync(ownFlex, { U1: [["AAPL", 10]] });
      await desktop.cloudSync();
      await laptop.cloudSync();
      for (const each of [laptop, desktop]) {
        expect(each.portfolios()).toEqual(names);
        expect(each.shares(u1)).toEqual({ AAPL: 10 });
      }
    });

    test("removing the sign-in before Flex has answered leaves the last holdings on every device", async () => {
      const cloud = createSharedCloud();
      const laptop = device(cloud, startingPoint());
      await laptop.cloudSync();
      const desktop = device(cloud, startingPoint());
      const phone = newDevice(cloud);
      for (const other of [desktop, phone]) await other.cloudSync();

      laptop.dispatch({ type: "SET_BROKER_ACCOUNTS", instanceId: flex.id, accounts: [{ accountId: "U1", name: "U1" }, { accountId: "U2", name: "U2" }] });
      const app = await openApp(laptop);
      app.answer(new Error("Too many requests."));
      await app.remove(signedIn);
      for (let round = 0; round < 2; round += 1) for (const each of [laptop, desktop, phone]) await each.cloudSync();
      for (const each of [laptop, desktop, phone]) {
        expect(each.portfolios()).toEqual(names);
        expect(each.shares(u1)).toEqual({ AAPL: 12, MSFT: 5 });
        expect(each.shares(u2)).toEqual({ AAPL: 7 });
      }
      app.answer({ U1: [["AAPL", 10]], U2: [["AAPL", 7]] });
      later();
      await app.sync(flex);
      for (const each of [laptop, desktop, phone]) await each.cloudSync();
      for (const each of [laptop, desktop, phone]) expect([each.portfolios(), each.shares(u1)]).toEqual([names, { AAPL: 10 }]);
    });

    test("removing the ended profile after the hand-over leaves the holdings on a device that pulls both at once", async () => {
      const cloud = createSharedCloud();
      const laptop = device(cloud, startingPoint());
      await laptop.cloudSync();
      const desktop = device(cloud, startingPoint());
      await desktop.cloudSync();

      await laptop.brokerSync(flex, { U1: [["AAPL", 10]], U2: [["AAPL", 7]] });
      laptop.dispatch({ type: "SET_CONFIG", config: { ...laptop.config, brokerInstances: laptop.config.brokerInstances.filter((instance) => instance.id !== signedIn.id) } });
      await laptop.cloudSync();
      await desktop.cloudSync();
      await laptop.cloudSync();
      for (const each of [laptop, desktop]) {
        expect(each.portfolios()).toEqual(names);
        expect(each.shares(u1)).toEqual({ AAPL: 10 });
        expect(each.shares(u2)).toEqual({ AAPL: 7 });
      }
    });
  });
});

describe("choosing Flex or a sign-in", () => {
  const ibkr: BrokerAdapter = {
    ...createDemoBroker(),
    id: "ibkr",
    name: "Interactive Brokers",
    configSchema: [{
      key: "connectionMode", label: "Connection Mode", type: "select", required: true,
      options: [{ label: "Gateway / TWS", value: "gateway" }, { label: "Flex (read-only)", value: "flex" }],
    }],
  };
  const signIn = { ...createDemoBroker(), id: "signed-in", configSchema: [] };
  const signInBroker = { id: "ibkr", name: "Interactive Brokers", capabilities: { singleConnection: false } } as SignedInBroker;
  const tradeoffs = (broker: Partial<SignedInBroker>, adapter: BrokerAdapter) => {
    const [entry] = buildBrokerDirectory({ signedIn: [{ ...signInBroker, ...broker }], adapters: [signIn, adapter] });
    return entry!.methods.map((method) => brokerMethodTradeoff(entry!, method));
  };

  test("each method says what it costs once the server says how long a sign-in lasts, and nothing before", () => {
    const week = { signInLifetimeMs: 7 * 86_400_000 };
    expect(tradeoffs(week, ibkr)).toEqual(["Ends every 7 days", "Flex (read-only): daily data while its token lasts"]);
    // An older server, or a broker whose sign-in has no such limit.
    expect(tradeoffs({}, ibkr)).toEqual([null, null]);
    // An adapter that declares no Flex is not described as one.
    expect(tradeoffs(week, { ...createDemoBroker(), id: "ibkr" })).toEqual(["Ends every 7 days", null]);
  });

});

describe("Flex default portfolio membership", () => {
  const flex = { ...createBrokerInstance(), connectionMode: "flex" };
  const defaultId = `broker:${flex.id}:default`;
  const firstId = `broker:${flex.id}:ACC-1`;
  const fallback = { id: defaultId, name: "Other", currency: "USD" };
  const oldPosition = { portfolio: defaultId, shares: 23, broker: "demo", brokerInstanceId: flex.id };
  const affected = () => createTestTicker("AAPL", "Apple", { portfolios: [defaultId], positions: [oldPosition] });

  function setup(tickers: TickerRecord[], broker = createDemoBroker()) {
    const config = createDefaultConfig("/unused-flex");
    config.brokerInstances = [flex];
    return {
      config, instanceId: flex.id, brokers: new Map([["demo", broker]]),
      tickerRepository: new JsonTickerRepository(undefined, tickers),
    };
  }

  test("replaces an unowned default with just the named accounts on every sync", async () => {
    const args = setup([affected()], {
      ...createDemoBroker(),
      importPositions: async () => [
        { ticker: "AAPL", exchange: "NASDAQ", currency: "USD", accountId: "ACC-1", shares: 11 },
        { ticker: "AAPL", exchange: "NASDAQ", currency: "USD", accountId: "ACC-2", shares: 23 },
      ],
    });
    const secondId = `broker:${flex.id}:ACC-2`;
    const first = await syncBrokerInstance(args);
    const saved = await args.tickerRepository.loadTicker("AAPL");
    expect(saved?.metadata.portfolios).toEqual([firstId, secondId]);
    expect(saved?.metadata.positions.map(({ portfolio, shares }) => [portfolio, shares])).toEqual([[firstId, 11], [secondId, 23]]);

    await syncBrokerInstance({ ...args, config: first.config });
    expect(await args.tickerRepository.loadTicker("AAPL")).toEqual(saved);
  });

  test("removes stale links and sold positions while preserving notes, watchlists and manual holdings", async () => {
    const manual = { portfolio: "main", broker: "manual", shares: 4 };
    const personal = { portfolios: ["main"], positions: [manual], watchlists: ["ideas"], custom: { note: "Keep" } };
    const args = setup([
      createTestTicker("SOLD", "Sold", { ...personal, portfolios: [defaultId, "main"], positions: [oldPosition, manual] }),
      createTestTicker("LEFT", "Left", { portfolios: [defaultId] }),
      // Positions pulled from another device have no local profile ID.
      createTestTicker("PULLED", "Pulled", {
        portfolios: [defaultId], positions: [{ portfolio: defaultId, shares: 3, broker: "demo" }],
      }),
    ]);
    await syncBrokerInstance(args);
    expect((await args.tickerRepository.loadTicker("SOLD"))?.metadata).toMatchObject(personal);
    for (const symbol of ["LEFT", "PULLED"]) {
      expect((await args.tickerRepository.loadTicker(symbol))?.metadata).toMatchObject({ portfolios: [], positions: [] });
    }
  });

  test("keeps a known default, including one that arrived while the broker answered", async () => {
    const local = setup([affected()]);
    local.config.portfolios.push(fallback);
    await syncBrokerInstance(local);
    expect((await local.tickerRepository.loadTicker("AAPL"))?.metadata.portfolios).toEqual([defaultId, firstId]);

    const late = setup([affected()]);
    const result = await syncBrokerInstance({ ...late, deferPersistence: true });
    expect(result.tickers.get("AAPL")?.metadata.portfolios).toEqual([firstId]);
    const live = { ...late.config, portfolios: [...late.config.portfolios, fallback] };
    result.rebase({ config: live, tickers: new Map([["AAPL", affected()]]) });
    await result.commit();
    expect((await late.tickerRepository.loadTicker("AAPL"))?.metadata.portfolios).toEqual([defaultId, firstId]);
  });

  test("leaves a signed-in profile's holding and membership intact", async () => {
    const signedIn = { ...createBrokerInstanceWithId("login"), brokerType: "signed-in", connectionMode: "demo" };
    for (const local of [true, false]) {
      // A pull can bring a signed-in position before its portfolio, without the local profile ID.
      const holding = { portfolio: defaultId, broker: "signed-in", brokerInstanceId: local ? signedIn.id : undefined, shares: 7 };
      const saved = { portfolios: [defaultId], positions: [holding] };
      const args = setup([createTestTicker("OTHER", "Other", saved)]);
      args.config.brokerInstances.push(signedIn);
      if (local) args.config.portfolios.push({ ...fallback, brokerId: "demo", brokerInstanceId: signedIn.id });
      await syncBrokerInstance(args);
      expect((await args.tickerRepository.loadTicker("OTHER"))?.metadata).toMatchObject(saved);
    }
  });

  test("still saves unnamed positions under default with or without a named account", async () => {
    const unnamed = { ticker: "AAPL", exchange: "NASDAQ", currency: "USD", shares: 5 };
    for (const named of [false, true]) {
      const args = setup([affected()], {
        ...createDemoBroker(),
        listAccounts: async () => [],
        importPositions: async () => named ? [{ ...unnamed, accountId: "ACC-1", shares: 11 }, unnamed] : [unnamed],
      });
      await syncBrokerInstance(args);
      const saved = (await args.tickerRepository.loadTicker("AAPL"))!.metadata;
      expect(saved.portfolios).toContain(defaultId);
      expect(saved.positions.map(({ portfolio, shares }) => [portfolio, shares])).toEqual(
        named ? [[firstId, 11], [defaultId, 5]] : [[defaultId, 5]],
      );
    }
  });

  test("does not clean up the default of a non-Flex profile", async () => {
    const args = setup([affected()]);
    args.config.brokerInstances = [createBrokerInstance()];
    await syncBrokerInstance(args);
    expect((await args.tickerRepository.loadTicker("AAPL"))?.metadata.portfolios).toEqual([defaultId, firstId]);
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
    pinned?: string[];
  }) {
    // Removing a profile saves the config, so it gets a directory of its own.
    const dataDir = await mkdtemp(join(tmpdir(), "gloomberb-remove-profile-"));
    const config: AppConfig = { ...createDefaultConfig(dataDir), portfolios: [options.portfolio], brokerInstances: options.instances };
    for (const symbol of options.pinned ?? []) {
      const pane = createPaneInstance("options", { instanceId: `options:${symbol}`, binding: { kind: "fixed", symbol } });
      config.layout = addPaneFloating(config.layout, pane, 120, 40);
    }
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
    const aapl = position("AAPL", signedIn);
    const [{ brokerInstanceId: _profile, brokerAccountId: _account, ...last }] = aapl.metadata.positions as [TickerPosition];
    Object.assign(aapl.metadata.positions[0]!, { brokerContractId: 265598 });
    aapl.metadata.broker_contracts = [{ brokerId: "signed-in", brokerInstanceId: signedIn.id, symbol: "AAPL", conId: 265598 }];
    const { state, synced } = await remove({
      instances: [flex, signedIn],
      portfolio: { ...heldBy("signed-in-ibkr"), cloudAccountId: "account-a" },
      tickers: [aapl],
      brokerAccounts: { "ibkr-flex": [{ accountId: "U123", name: "U123", currency: "USD" }] },
      instanceId: "signed-in-ibkr",
    });

    expect(state.config.brokerInstances.map((instance) => instance.id)).toEqual(["ibkr-flex"]);
    expect(state.config.portfolios).toEqual([heldBy("ibkr-flex")]);
    expect(state.config.portfolios[0]?.cloudAccountId).toBeUndefined();
    // Its last position stays, no profile's own, until the Flex sync this starts replaces it.
    // Naming a contract that went with the profile would leave it without a price.
    expect(state.tickers.get("AAPL")?.metadata).toMatchObject({ portfolios: [portfolioId], broker_contracts: [] });
    expect(state.tickers.get("AAPL")?.metadata.positions).toStrictEqual([last]);
    expect(synced).toEqual(["ibkr-flex"]);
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

describe("a broker that keeps its account data on this device", () => {
  const saved = captureConfigSaves();

  function reporting(id: string, ticker: string, price: number, flags: Partial<BrokerAdapter>): BrokerAdapter {
    const accounts = [{ accountId: `${id}-1`, name: `${id} account`, currency: "USD", netLiquidation: price * 1000 }];
    return {
      id, name: id, configSchema: [], ...flags,
      validate: async () => true,
      listAccounts: async () => accounts,
      importPositions: async () => [
        { ticker, exchange: "NASDAQ", shares: 3, avgCost: price - 1, markPrice: price, marketValue: price * 3, unrealizedPnl: 3, currency: "USD", accountId: `${id}-1` },
      ],
    };
  }

  test("is local-only from the first write, and no account, position, mark or quote of it reaches Gloom Cloud whatever a saved profile says", async () => {
    // `desk` keeps only its market data here, as brokers could before: its accounts still sync.
    const contributions = new RegistryContributions({ wrapComponent: (_pluginId, component) => component });
    contributions.registerBroker("vault-plugin", reporting("vault", "VLT", 71.17, { localAccountData: true, localMarketData: true }));
    contributions.registerBroker("desk-plugin", reporting("desk", "DSK", 42.42, { localMarketData: true }));
    const brokers = contributions.brokersMap;
    const stateRef: { current: AppState } = { current: createInitialState({ ...createDefaultConfig("/tmp/gloom-local-account-data"), portfolios: [] }) };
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
      tickerRepository: new JsonTickerRepository() as any,
    });
    const localOnly = (config: AppConfig) => config.brokerInstances.map((instance) => [instance.brokerType, instance.localOnly]);

    const vault = await pluginRegistry.createBrokerInstance("vault", "Vault", { token: "vault-secret" });
    expect(localOnly(saved[0]!)).toEqual([["vault", true]]);
    const desk = await pluginRegistry.createBrokerInstance("desk", "Desk", {});
    for (const id of [vault.id, desk.id]) await pluginRegistry.updateBrokerInstance(id, {}, { localOnly: true });
    expect(localOnly(saved.at(-1)!)).toEqual([["vault", true], ["desk", true]]);
    for (const id of [vault.id, desk.id]) await pluginRegistry.updateBrokerInstance(id, {}, { localOnly: false });
    expect(localOnly(saved.at(-1)!)).toEqual([["vault", true], ["desk", undefined]]);

    // A profile that says it syncs, as one saved before its broker declared this. A sync corrects it.
    const saysSynced = (config: AppConfig): AppConfig => ({ ...config, brokerInstances: config.brokerInstances.map((instance) => ({ ...instance, localOnly: false })) });
    const tickerRepository = new JsonTickerRepository();
    let config = saysSynced(stateRef.current.config);
    const brokerAccounts: Record<string, BrokerAccount[]> = {};
    for (const { id } of [vault, desk]) {
      const result = await syncBrokerInstance({ config, instanceId: id, brokers, tickerRepository });
      config = result.config;
      brokerAccounts[id] = result.brokerAccounts;
    }
    expect(localOnly(config)).toEqual([["vault", true], ["desk", false]]);

    const quoted = (symbol: string, price: number, providerId: string) => createTestFinancials({ quote: createTestQuote({ symbol, price, providerId }) });
    const state: AppState = {
      ...createInitialState(saysSynced(config)),
      brokerAccounts,
      tickers: new Map((await tickerRepository.loadAllTickers()).map((ticker) => [ticker.metadata.ticker, ticker])),
      financials: new Map([["VLT", quoted("VLT", 71.23, "vault")], ["DSK", quoted("DSK", 42.57, "desk")]]),
    };
    expect(state.tickers.get("VLT")?.metadata.positions).toMatchObject([{ markPrice: 71.17, brokerInstanceId: vault.id }]);
    const payload = JSON.stringify([
      await coreConfigSyncContributor.collect({ state }),
      await portfolioSymbolWeightsSyncContributor.collect({ state }),
      await coreCollectionsSyncContributor.collect({ state, isLocalMarketData: (id) => brokers.get(id)?.localMarketData === true }),
    ]);
    expect(payload).not.toMatch(/vault|VLT|71\.|71170|213\.5/i);
    expect(payload).toContain("desk-1");
    expect(payload).toContain("42.42");
    expect(payload).not.toContain("42.57");
    expect([...askHiddenBrokerScope(state.config, { brokerAccounts })!.instanceIds]).toEqual([vault.id]);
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
