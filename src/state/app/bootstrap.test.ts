import { afterEach, describe, expect, test } from "bun:test";
import { AppPersistence } from "../../data/app-persistence";
import { TickerRepository } from "../../data/ticker-repository";
import { createDefaultConfig, type BrokerInstanceConfig } from "../../types/config";
import type { AppAction } from "./context";
import { initializeAppState } from "./bootstrap";
import type { InstrumentRef } from "../../market-data/request-types";
import { reconcileAppSessionSnapshot, type AppSessionSnapshot } from "../../core/state/session-persistence";
import { createTestQuote } from "../../test-support/data-provider";
import { createTestTicker } from "../../test-support/ticker";
import { createTempDbPath, removeTempDbFiles } from "../../test-support/temp-db";
import { verifiedEtfKey } from "../../tickers/collection-names";
import { hydrateTickerMetadata } from "../../tickers/metadata";
import { trackedListings } from "../../app/since-last-visit/model";
import { resolveInstrumentForPane, resolvePaneTickerReadKey, savedChinaListingKey, tickerForInstrument } from "../../core/state/app/instrument";
import { getPortfolioPositionMetrics, hasUnknownOptionMultiplier } from "../../portfolio/position-metrics";
import { collectCoreCollectionsPayload } from "../../sync/collections-contributor";

afterEach(removeTempDbFiles);

describe("initializeAppState", () => {
  test("a monitor pick distinguishes an absent listing from a conflicting alias and prefers an exact row", () => {
    const symbol = "0700:HKEX";
    const other = "0700:XHKG";
    const ticker = createTestTicker(other, "Tencent", { exchange: "HKEX", currency: "HKD", assetCategory: "STK" });
    const rows = new Map([[other, ticker]]);
    const quote = createTestQuote({ symbol: "0700.HK", exchangeName: "HKEX", currency: "HKD", instrumentType: "EQUITY" });
    expect(savedChinaListingKey(rows, symbol, undefined, quote)).toBe(other);
    expect(savedChinaListingKey(rows, symbol, undefined, { ...quote, symbol: "00700.HK" })).toBe(other);
    expect(savedChinaListingKey(rows, "80700:HKEX")).toBe("80700:HKEX");
    for (const conflict of [{ symbol: "80700.HK" }, { currency: "CNY" }, { instrumentType: "ETF" }, { listingExchangeName: "SSE" }]) {
      expect(savedChinaListingKey(rows, symbol, undefined, { ...quote, ...conflict })).toBeNull();
    }
    ticker.metadata.currency = "USD";
    expect(savedChinaListingKey(rows, symbol)).toBeNull();
    rows.set(symbol, createTestTicker(symbol));
    expect(savedChinaListingKey(rows, symbol)).toBe(symbol);
  });

  test("a generic equity quote needs a matching exchange ETF entry", async () => {
    for (const [code, exchange, mic] of [["510300", "SSE", "XSHG"], ["159919", "SZSE", "XSHE"]] as const) {
      const key = `${code}:${exchange}`;
      const other = `${code}:${mic}`;
      const fund = createTestTicker(other, "ETF", { exchange, currency: "CNY", assetCategory: "ETF" });
      const rows = new Map([[other, fund]]);
      const quote = createTestQuote({ symbol: code, exchangeName: exchange, currency: "CNY", instrumentType: "EQUITY" });
      const verified = await verifiedEtfKey(fund);
      expect(verified).toBe(key);
      expect(savedChinaListingKey(rows, key, undefined, quote)).toBeNull();
      expect(savedChinaListingKey(rows, key, undefined, quote, verified)).toBe(other);
      for (const conflict of [{ instrumentType: "STK" }, { currency: "HKD" }, { symbol: "600519" }, { exchangeName: "HKEX" }]) {
        expect(savedChinaListingKey(rows, key, undefined, { ...quote, ...conflict }, verified)).toBeNull();
      }
    }
    const fake = createTestTicker("600519:XSHG", "ETF", { exchange: "SSE", currency: "CNY", assetCategory: "ETF" });
    expect(await verifiedEtfKey(fake)).toBeUndefined();
  });

  test("restored panes and followers read the saved listing without rewriting their binding", () => {
    const config = createDefaultConfig("/tmp/gloomberb-read-listing");
    const [source, follower] = config.layout.instances;
    const symbol = "0700:XHKG";
    const saved = "0700:HKEX";
    source!.binding = { kind: "fixed", symbol };
    follower!.binding = { kind: "follow", sourceInstanceId: source!.instanceId };
    source!.binding.listing = { name: "Tencent", exchange: "HKEX", currency: "HKD", type: "Common Stock" };
    const row = createTestTicker(saved, "Tencent", {
      exchange: "HKEX", currency: "HKD", assetCategory: "EQUITY", isin: "KYG875721634",
    });
    const tickers = new Map([[saved, row]]);
    const state = { config, tickers, paneState: {} };
    for (const pane of [source!, follower!]) {
      expect(resolvePaneTickerReadKey(state, pane.instanceId)).toBe(saved);
      expect(resolveInstrumentForPane(state, pane.instanceId)?.symbol).toBe(saved);
    }
    expect(source!.binding.symbol).toBe(symbol);
    expect([...tickers.keys()]).toEqual([saved]);
    const read = () => resolvePaneTickerReadKey(state, source!.instanceId);
    for (const type of ["Common Stock", "STK", "STOCK", "EQUITY"]) {
      row.metadata.assetCategory = type;
      expect(read()).toBe(saved);
    }
    source!.binding.listing.type = "ETF";
    expect(read()).toBe(symbol);
    source!.binding.listing.type = "Common Stock";
    tickers.set(symbol, createTestTicker(symbol));
    expect(read()).toBe(symbol);
    tickers.delete(symbol);
    row.metadata.currency = "CNY";
    expect(read()).toBe(symbol);
    row.metadata.currency = "HKD";
    row.metadata.isin = "wrong";
    expect(read()).toBe(symbol);
    row.metadata.isin = undefined;
    source!.binding.symbol = "80700:XHKG";
    expect(read()).toBe("80700:XHKG");
  });

  test("a damaged venue on the initial cursor leaves all saved rows available for startup and sync", async () => {
    const path = createTempDbPath("app-bootstrap-venues");
    const persistence = new AppPersistence(path);
    const config = createDefaultConfig(path);
    const option = "AVGO270319P00290000";
    config.recentTickers = ["AAPL", option, "MSFT"];
    const actions: AppAction[] = [];
    const venues = new Map<string, string | undefined>();
    const refresh = (symbol: string, exchange?: string) => { venues.set(symbol, exchange); };
    try {
      for (const [ticker, exchange] of [["AAPL", ["OPRA"]], [option, 42], ["MSFT", "NASDAQ"]] as const) {
        persistence.tickers.save(ticker, { ticker, exchange, currency: "USD", portfolios: ["main"], watchlists: ["watchlist"],
          positions: [{ portfolio: "main", broker: "manual", shares: 2, avgCost: 5 }] });
      }
      await initializeAppState({
        config, tickerRepository: new TickerRepository(persistence.tickers), dataProvider: {} as any,
        sessionSnapshot: reconcileAppSessionSnapshot(config, {
          paneState: {}, focusedPaneId: null, statusBarVisible: true, openPaneIds: [], exchangeCurrencies: [], savedAt: 1,
          hydrationTargets: [{ symbol: "AAPL", exchange: hydrateTickerMetadata({ exchange: ["OPRA"] }).exchange }],
        }),
        dispatch: action => { actions.push(action); }, refreshTicker: refresh, refreshQuote: refresh,
        autoImportBrokerPositions: async () => {},
      });
      expect(actions.some(action => action.type === "SET_INITIALIZED")).toBe(true);
      const { tickers } = actions.find(action => action.type === "SET_TICKERS")!;
      expect([...tickers.keys()].sort()).toEqual(["AAPL", option, "MSFT"]);
      expect(Object.fromEntries(venues)).toEqual({ AAPL: "", [option]: "", MSFT: "NASDAQ" });
      const payload = collectCoreCollectionsPayload(config, tickers, new Map(), new Map(), {});
      expect(Object.fromEntries(payload.tickers.map(row => [row.ticker, row.exchange])))
        .toEqual({ AAPL: ["OPRA"], [option]: 42, MSFT: "NASDAQ" });
      expect(JSON.parse(persistence.tickers.get(option)!).exchange).toBe(42);
    } finally { persistence.close(); }
  });

  test("visit tracking and a linked detail pane can follow an OCC row without assuming its contract size", () => {
    const config = createDefaultConfig("/tmp/gloomberb-visit");
    const symbol = "AVGO270319P00290000";
    const option = { metadata: hydrateTickerMetadata({ ticker: symbol, exchange: 42, currency: "USD", portfolios: ["main"],
      positions: [{ portfolio: "main", broker: "manual", shares: 2, avgCost: 5 }] }) };
    const tickers = new Map([[symbol, option]]);
    expect(trackedListings(config, tickers)).toMatchObject([{ symbol, instrument: { exchange: "" } }]);
    const list = config.layout.instances.find(pane => pane.paneId === "portfolio-list")!;
    const detail = config.layout.instances.find(pane => pane.binding?.kind === "follow" && pane.binding.sourceInstanceId === list.instanceId)!;
    const target = resolveInstrumentForPane({ config, tickers, paneState: { [list.instanceId]: { cursorSymbol: symbol } } }, detail.instanceId);
    expect(target).toMatchObject({ symbol, exchange: "" });
    const view = tickerForInstrument(option, target!.instrument)!;
    expect(view.metadata.exchange).toBe("");
    expect(getPortfolioPositionMetrics(view, "main", "USD")).toMatchObject({ isOption: true, totalCost: 10 });
    expect(hasUnknownOptionMultiplier(view, "main")).toBe(true);
    expect(option.metadata.exchange).toBe(42);
  });

  test("a first run gets the default listings, and an account's workspace with nothing in it yet does not", async () => {
    for (const [name, lists, seeded] of [["first", 1, true], ["account", 0, false]] as const) {
      const dbPath = createTempDbPath(`app-bootstrap-seed-${name}`);
      const persistence = new AppPersistence(dbPath);
      const repository = new TickerRepository(persistence.tickers);
      const config = createDefaultConfig(dbPath);
      config.watchlists = config.watchlists.slice(0, lists);
      try {
        await initializeAppState({ config, tickerRepository: repository, dataProvider: {} as any, dispatch: () => {},
          refreshTicker: () => {}, refreshQuote: () => {}, autoImportBrokerPositions: async () => {} });
        expect((await repository.loadAllTickers()).length > 0).toBe(seeded);
      } finally { persistence.close(); }
    }
  });

  test("a failed scoped cache read does not discard an independent target or stop startup", async () => {
    const dbPath = createTempDbPath("app-bootstrap-partial-cache");
    const persistence = new AppPersistence(dbPath);
    const repository = new TickerRepository(persistence.tickers);
    const config = createDefaultConfig(dbPath);
    config.recentTickers = [];
    config.layout = { instances: [], dockRoot: null, floating: [], detached: [] };
    const contracts = [101, 202].map((conId) => ({ brokerId: "ibkr", brokerInstanceId: "same", conId, symbol: "DUAL" }));
    await repository.createTicker(createTestTicker("DUAL", "Dual", { broker_contracts: contracts }).metadata);
    const targets: InstrumentRef[] = contracts.map((instrument) => ({ symbol: "DUAL", exchange: "NASDAQ", brokerId: "ibkr", brokerInstanceId: "same", instrument }));
    const primed: Array<[number | undefined, number | undefined]> = [];
    const warmups: InstrumentRef[] = [];
    const actions: AppAction[] = [];
    try {
      await initializeAppState({ config, tickerRepository: repository,
        sessionSnapshot: { paneState: {}, focusedPaneId: null, statusBarVisible: true, openPaneIds: [],
          hydrationTargets: targets, exchangeCurrencies: [], savedAt: Date.now() },
        dataProvider: { getCachedFinancialsForTargets: async ([target]: InstrumentRef[]) => {
          if (target!.instrument?.conId === 101) throw new Error("Controlled A cache read failure");
          return new Map([["DUAL", { quote: { symbol: "DUAL", price: 220 }, annualStatements: [], quarterlyStatements: [], priceHistory: [] }]]);
        } } as any,
        dispatch: (action) => { actions.push(action); },
        primeCachedFinancials: (entries) => { primed.push(...entries.map(({ instrument, financials }): [number | undefined, number | undefined] => [instrument.instrument?.conId, financials.quote?.price])); },
        refreshTickersBatch: (entries) => { warmups.push(...entries.map(({ instrument }) => instrument!)); },
        refreshTicker: () => {}, refreshQuote: () => {}, autoImportBrokerPositions: async () => {} });
      expect(primed).toEqual([[202, 220]]);
      expect(warmups).toEqual(targets);
      expect(actions.some(({ type }) => type === "SET_INITIALIZED")).toBe(true);
    } finally { persistence.close(); }
  });

  test("ambiguous symbol-only recents cannot add a guessed legacy contract beside explicit saved targets", async () => {
    const dbPath = createTempDbPath("app-bootstrap-ambiguous-recent");
    const persistence = new AppPersistence(dbPath);
    const repository = new TickerRepository(persistence.tickers);
    const config = createDefaultConfig(dbPath);
    config.recentTickers = ["DUAL", "PLAIN"];
    config.layout = { instances: [], dockRoot: null, floating: [], detached: [] };
    const contracts = ["202610", "202611"].map((lastTradeDateOrContractMonth) => ({ brokerId: "ibkr", brokerInstanceId: "same",
      symbol: "DUAL", localSymbol: "DUAL", secType: "FUT", currency: "USD", lastTradeDateOrContractMonth }));
    for (const ticker of ["DUAL", "PLAIN"]) await repository.createTicker(createTestTicker(ticker, ticker, { broker_contracts: ticker === "DUAL" ? contracts : [] }).metadata);
    const target: InstrumentRef = { symbol: "DUAL", exchange: "NASDAQ", brokerId: "ibkr", brokerInstanceId: "same", instrument: contracts[1] };
    try {
      for (const hydrationTargets of [[], [target]]) {
        const warmups: InstrumentRef[] = [];
        await initializeAppState({ config, tickerRepository: repository, dataProvider: {} as any,
          sessionSnapshot: { paneState: {}, focusedPaneId: null, statusBarVisible: true, openPaneIds: [],
            hydrationTargets, exchangeCurrencies: [], savedAt: Date.now() },
          dispatch: () => {}, refreshTicker: (_symbol, _exchange, _ticker, _priority, instrument) => { warmups.push(instrument!); },
          refreshQuote: (_symbol, _exchange, _ticker, _priority, instrument) => { warmups.push(instrument!); }, autoImportBrokerPositions: async () => {} });
        expect(warmups.map(({ symbol, instrument }) => [symbol, instrument?.lastTradeDateOrContractMonth ?? null]))
          .toEqual([...hydrationTargets.map(() => ["DUAL", "202611"]), ["PLAIN", null]]);
      }
    } finally { persistence.close(); }
  });

  test("keeps each reopened cached target through asynchronous symbol-keyed reads and startup warmup", async () => {
    const dbPath = createTempDbPath("app-bootstrap-contracts");
    let persistence = new AppPersistence(dbPath);
    const repository = new TickerRepository(persistence.tickers);
    const config = createDefaultConfig(dbPath);
    config.recentTickers = [];
    config.layout = { instances: [], dockRoot: null, floating: [], detached: [] };
    const contracts = [101, 202].map((conId) => ({ brokerId: "ibkr", brokerInstanceId: "same", conId, symbol: "DUAL" }));
    await repository.createTicker(createTestTicker("DUAL", "Dual", { broker_contracts: contracts }).metadata);
    const targets: InstrumentRef[] = contracts.map((instrument) => ({ symbol: "DUAL", exchange: "NASDAQ", brokerId: "ibkr", brokerInstanceId: "same", instrument }));
    targets.push({ symbol: "DUAL", exchange: "NASDAQ", instrument: null });
    persistence.sessions.set("app", { paneState: {}, focusedPaneId: null, statusBarVisible: true, openPaneIds: [],
      hydrationTargets: [...targets, targets[0]], exchangeCurrencies: [], savedAt: Date.now() });
    persistence.close();
    persistence = new AppPersistence(dbPath);
    const reads: InstrumentRef[][] = [];
    const primed: Array<{ instrument: InstrumentRef; price: number | undefined }> = [];
    const warmups: InstrumentRef[] = [];
    const events: string[] = [];
    await initializeAppState({ config, tickerRepository: new TickerRepository(persistence.tickers),
      sessionSnapshot: persistence.sessions.get<AppSessionSnapshot>("app")!.value,
      dataProvider: { id: "cached-fixture", name: "Cached fixture", getCachedFinancialsForTargets: async (requested: InstrumentRef[]) => {
        reads.push(requested);
        await new Promise((resolve) => setTimeout(resolve, requested[0]?.instrument?.conId === 101 ? 5 : 0));
        return new Map(requested.map((target) => [target.symbol, { quote: { symbol: target.symbol, price: target.instrument?.conId ?? 50 }, annualStatements: [], quarterlyStatements: [], priceHistory: [] }]));
      } } as any,
      dispatch: (action) => { events.push(action.type); },
      primeCachedFinancials: (entries) => { events.push("prime"); primed.push(...entries.map(({ instrument, financials }) => ({ instrument, price: financials.quote?.price }))); },
      refreshTickersBatch: (entries) => { warmups.push(...entries.map(({ instrument }) => instrument!)); },
      refreshTicker: () => {}, refreshQuote: () => {}, autoImportBrokerPositions: async () => {} });
    expect(reads.map((read) => read.length)).toEqual([1, 1, 1]);
    expect(primed.map(({ instrument, price }) => [instrument.instrument?.conId ?? null, price])).toEqual([[101, 101], [202, 202], [null, 50]]);
    expect(warmups).toEqual(targets);
    expect(events.indexOf("prime")).toBeLessThan(events.indexOf("SET_INITIALIZED"));
    persistence.close();
  });

  test("effective saved-layout collection wins over an older session during startup target selection", async () => {
    const dbPath = createTempDbPath("app-bootstrap-effective-collection");
    const persistence = new AppPersistence(dbPath);
    const repository = new TickerRepository(persistence.tickers);
    const config = createDefaultConfig(dbPath);
    config.recentTickers = [];
    config.portfolios = [{ id: "a", name: "A" }, { id: "b", name: "B" }];
    config.layout = { dockRoot: { kind: "pane", instanceId: "pf" }, floating: [], detached: [],
      instances: [{ instanceId: "pf", paneId: "portfolio-list", params: { collectionId: "a" }, settings: { columnIds: ["ticker", "price"] } }] };
    config.layouts = [{ name: "Saved B", layout: config.layout, paneState: { pf: { collectionId: "b" } } }];
    const contracts = [101, 202].map((conId) => ({ brokerId: "ibkr", brokerInstanceId: "same", conId, symbol: "DUAL" }));
    await repository.createTicker(createTestTicker("DUAL", "Dual", {
      portfolios: ["a", "b"],
      positions: contracts.map((c, i) => ({ portfolio: i ? "b" : "a", broker: "ibkr", brokerInstanceId: "same", brokerContractId: c.conId, shares: 1 })),
      broker_contracts: contracts,
    }).metadata);
    const sessionSnapshot: AppSessionSnapshot = { paneState: { pf: { collectionId: "a" } }, focusedPaneId: "pf",
      statusBarVisible: true, openPaneIds: ["pf"], hydrationTargets: [], exchangeCurrencies: [], savedAt: Date.now() };
    for (const [paneState, expected] of [[undefined, 202], [{ pf: { collectionId: "a" } }, 101]] as const) {
      const targets: InstrumentRef[] = [];
      await initializeAppState({ config, tickerRepository: repository, dataProvider: {} as any, sessionSnapshot, paneState,
        dispatch: () => {}, refreshTicker: () => {}, refreshQuote: (_symbol, _exchange, _ticker, _priority, instrument) => { targets.push(instrument!); },
        autoImportBrokerPositions: async () => {} });
      expect(targets.map(({ instrument }) => instrument?.conId)).toEqual([expected]);
    }
    persistence.close();
  });

  // Loading tickers and priming caches runs while the app is already on
  // screen, so the row a user picks during startup must outlive the seed that
  // was computed before they picked it.
  test("a cursor chosen during startup survives the pane-state seed", async () => {
    const dbPath = createTempDbPath("app-bootstrap-seed-race");
    const persistence = new AppPersistence(dbPath);
    const repository = new TickerRepository(persistence.tickers);
    const config = createDefaultConfig(dbPath);
    config.recentTickers = [];
    for (const ticker of ["AAPL", "NVDA"]) {
      await repository.createTicker(createTestTicker(ticker, ticker, { watchlists: [config.watchlists[0]?.id ?? "watchlist"], broker_contracts: [] }).metadata);
    }
    const seeded: Array<[string, unknown]> = [];
    // The user clicked NVDA while startup was still reading the ticker store.
    const livePaneState = { "portfolio-list:main": { cursorSymbol: "NVDA" } };

    try {
      await initializeAppState({
        config,
        tickerRepository: repository,
        dataProvider: {} as any,
        sessionSnapshot: null,
        paneState: {},
        getPaneState: () => livePaneState,
        dispatch: (action) => {
          if (action.type === "UPDATE_PANE_STATE") seeded.push([action.paneId, action.patch.cursorSymbol]);
        },
        refreshTicker: () => {},
        refreshQuote: () => {},
        autoImportBrokerPositions: async () => {},
      });

      expect(seeded).toEqual([]);
    } finally {
      persistence.close();
    }
  });

  test("hydrates persisted broker account snapshots into app state before broker sync", async () => {
    const dbPath = createTempDbPath("app-bootstrap");
    const persistence = new AppPersistence(dbPath);
    const tickerRepository = new TickerRepository(persistence.tickers);
    const brokerInstance: BrokerInstanceConfig = {
      id: "ibkr-live",
      brokerType: "ibkr",
      label: "Interactive Brokers",
      connectionMode: "gateway",
      config: { connectionMode: "gateway", gateway: { host: "127.0.0.1", port: 4002, clientId: 1 } },
      enabled: true,
    };
    const config = {
      ...createDefaultConfig(dbPath),
      brokerInstances: [brokerInstance],
    };

    const actions: AppAction[] = [];

    await initializeAppState({
      config,
      tickerRepository,
      dataProvider: {} as any,
      sessionSnapshot: null,
      dispatch: (action) => { actions.push(action); },
      refreshTicker: () => {},
      refreshQuote: () => {},
      autoImportBrokerPositions: async () => {},
      persistedBrokerAccounts: {
        "ibkr-live": [{
          accountId: "DU12345",
          name: "DU12345",
          currency: "USD",
          source: "gateway",
          updatedAt: 1_717_000_000_000,
          totalCashValue: 125000,
        }],
      },
    });

    expect(actions).toContainEqual({
      type: "SET_BROKER_ACCOUNTS",
      instanceId: "ibkr-live",
      accounts: [{
        accountId: "DU12345",
        name: "DU12345",
        currency: "USD",
        source: "gateway",
        updatedAt: 1_717_000_000_000,
        totalCashValue: 125000,
      }],
    });

    const initializedIndex = actions.findIndex((action) => action.type === "SET_INITIALIZED");
    const brokerAccountsIndex = actions.findIndex((action) =>
      action.type === "SET_BROKER_ACCOUNTS" && action.instanceId === "ibkr-live"
    );
    expect(brokerAccountsIndex).toBeGreaterThan(-1);
    expect(initializedIndex).toBeGreaterThan(brokerAccountsIndex);

    persistence.close();
  });

  test("uses quote warmup for quote-only collection panes and financial warmup for ticker panes", async () => {
    const dbPath = createTempDbPath("app-bootstrap-refresh-plan");
    const persistence = new AppPersistence(dbPath);
    const tickerRepository = new TickerRepository(persistence.tickers);
    const defaultConfig = createDefaultConfig(dbPath);
    const quoteOnlyConfig = {
      ...defaultConfig,
      layout: {
        ...defaultConfig.layout,
        dockRoot: { kind: "pane" as const, instanceId: "portfolio-list:main" },
        instances: defaultConfig.layout.instances
          .filter((instance) => instance.paneId === "portfolio-list")
          .map((instance) => ({
            ...instance,
            settings: {
              ...(instance.settings ?? {}),
              columnIds: ["ticker", "price", "change_pct", "latency"],
            },
          })),
      },
      layouts: defaultConfig.layouts.map((entry) => ({
        ...entry,
        layout: {
          ...entry.layout,
          dockRoot: { kind: "pane" as const, instanceId: "portfolio-list:main" },
          instances: entry.layout.instances
            .filter((instance) => instance.paneId === "portfolio-list")
            .map((instance) => ({
              ...instance,
              settings: {
                ...(instance.settings ?? {}),
                columnIds: ["ticker", "price", "change_pct", "latency"],
              },
            })),
        },
      })),
    };

    await tickerRepository.createTicker(createTestTicker("AAPL", "Apple Inc.", { watchlists: ["main"], broker_contracts: [] }).metadata);

    const quoteRefreshes: string[] = [];
    const financialRefreshes: string[] = [];

    await initializeAppState({
      config: quoteOnlyConfig,
      tickerRepository,
      dataProvider: {} as any,
      sessionSnapshot: null,
      dispatch: () => {},
      refreshTicker: (symbol) => { financialRefreshes.push(symbol); },
      refreshQuote: (symbol) => { quoteRefreshes.push(symbol); },
      autoImportBrokerPositions: async () => {},
    });

    expect(quoteRefreshes).toEqual(["AAPL"]);
    expect(financialRefreshes).toEqual([]);

    quoteRefreshes.length = 0;
    financialRefreshes.length = 0;

    await initializeAppState({
      config: defaultConfig,
      tickerRepository,
      dataProvider: {} as any,
      sessionSnapshot: null,
      dispatch: () => {},
      refreshTicker: (symbol) => { financialRefreshes.push(symbol); },
      refreshQuote: (symbol) => { quoteRefreshes.push(symbol); },
      autoImportBrokerPositions: async () => {},
    });

    expect(financialRefreshes).toEqual(["AAPL"]);
    expect(quoteRefreshes).toEqual([]);

    persistence.close();
  });

  test("uses financial warmup for collection panes that show fundamentals columns", async () => {
    const dbPath = createTempDbPath("app-bootstrap-financial-collection");
    const persistence = new AppPersistence(dbPath);
    const tickerRepository = new TickerRepository(persistence.tickers);
    const defaultConfig = createDefaultConfig(dbPath);
    const financialCollectionConfig = {
      ...defaultConfig,
      layout: {
        ...defaultConfig.layout,
        dockRoot: { kind: "pane" as const, instanceId: "portfolio-list:main" },
        instances: defaultConfig.layout.instances
          .filter((instance) => instance.paneId === "portfolio-list")
          .map((instance) => ({
            ...instance,
            settings: {
              ...(instance.settings ?? {}),
              columnIds: ["ticker", "market_cap", "pe", "forward_pe"],
            },
          })),
      },
      layouts: defaultConfig.layouts.map((entry) => ({
        ...entry,
        layout: {
          ...entry.layout,
          dockRoot: { kind: "pane" as const, instanceId: "portfolio-list:main" },
          instances: entry.layout.instances
            .filter((instance) => instance.paneId === "portfolio-list")
            .map((instance) => ({
              ...instance,
              settings: {
                ...(instance.settings ?? {}),
                columnIds: ["ticker", "market_cap", "pe", "forward_pe"],
              },
            })),
        },
      })),
    };

    await tickerRepository.createTicker(createTestTicker("AAPL", "Apple Inc.", { watchlists: ["main"], broker_contracts: [] }).metadata);

    const quoteRefreshes: string[] = [];
    const financialRefreshes: string[] = [];

    await initializeAppState({
      config: financialCollectionConfig,
      tickerRepository,
      dataProvider: {} as any,
      sessionSnapshot: null,
      dispatch: () => {},
      refreshTicker: (symbol) => { financialRefreshes.push(symbol); },
      refreshQuote: (symbol) => { quoteRefreshes.push(symbol); },
      autoImportBrokerPositions: async () => {},
    });

    expect(financialRefreshes).toEqual(["AAPL"]);
    expect(quoteRefreshes).toEqual([]);

    persistence.close();
  });

  test("restores background hydration targets even when another collection row is selected", async () => {
    const dbPath = createTempDbPath("app-bootstrap-hydration-targets");
    const persistence = new AppPersistence(dbPath);
    const tickerRepository = new TickerRepository(persistence.tickers);
    const defaultConfig = createDefaultConfig(dbPath);
    const quoteOnlyConfig = {
      ...defaultConfig,
      layout: {
        ...defaultConfig.layout,
        dockRoot: { kind: "pane" as const, instanceId: "portfolio-list:main" },
        instances: defaultConfig.layout.instances
          .filter((instance) => instance.paneId === "portfolio-list")
          .map((instance) => ({
            ...instance,
            settings: {
              ...(instance.settings ?? {}),
              columnIds: ["ticker", "price", "change_pct", "latency"],
            },
          })),
      },
      layouts: defaultConfig.layouts.map((entry) => ({
        ...entry,
        layout: {
          ...entry.layout,
          dockRoot: { kind: "pane" as const, instanceId: "portfolio-list:main" },
          instances: entry.layout.instances
            .filter((instance) => instance.paneId === "portfolio-list")
            .map((instance) => ({
              ...instance,
              settings: {
                ...(instance.settings ?? {}),
                columnIds: ["ticker", "price", "change_pct", "latency"],
              },
            })),
        },
      })),
    };

    await tickerRepository.createTicker(createTestTicker("AAPL", "Apple Inc.", { watchlists: ["main"], broker_contracts: [] }).metadata);
    await tickerRepository.createTicker(createTestTicker("NVDA", "NVIDIA Corporation", { watchlists: ["main"], broker_contracts: [] }).metadata);

    const quoteRefreshes: string[] = [];
    const financialRefreshes: string[] = [];

    await initializeAppState({
      config: quoteOnlyConfig,
      tickerRepository,
      dataProvider: {} as any,
      sessionSnapshot: {
        paneState: {
          "portfolio-list:main": {
            collectionId: "main",
            cursorSymbol: "NVDA",
          },
        },
        focusedPaneId: "portfolio-list:main",
        statusBarVisible: true,
        openPaneIds: ["portfolio-list:main"],
        hydrationTargets: [{
          symbol: "AAPL",
          exchange: "NASDAQ",
          instrument: null,
        }],
        exchangeCurrencies: [],
        savedAt: Date.now(),
      },
      dispatch: () => {},
      refreshTicker: (symbol) => { financialRefreshes.push(symbol); },
      refreshQuote: (symbol) => { quoteRefreshes.push(symbol); },
      autoImportBrokerPositions: async () => {},
    });

    expect(quoteRefreshes).toEqual(["NVDA"]);
    expect(financialRefreshes).toEqual(["AAPL"]);

    persistence.close();
  });

  test("primes cached financials for background hydration targets before initialization", async () => {
    const dbPath = createTempDbPath("app-bootstrap-prime-cached-financials");
    const persistence = new AppPersistence(dbPath);
    const tickerRepository = new TickerRepository(persistence.tickers);
    const defaultConfig = createDefaultConfig(dbPath);
    const quoteOnlyConfig = {
      ...defaultConfig,
      layout: {
        ...defaultConfig.layout,
        dockRoot: { kind: "pane" as const, instanceId: "portfolio-list:main" },
        instances: defaultConfig.layout.instances
          .filter((instance) => instance.paneId === "portfolio-list")
          .map((instance) => ({
            ...instance,
            settings: {
              ...(instance.settings ?? {}),
              columnIds: ["ticker", "price", "change_pct", "latency"],
            },
          })),
      },
      layouts: defaultConfig.layouts.map((entry) => ({
        ...entry,
        layout: {
          ...entry.layout,
          dockRoot: { kind: "pane" as const, instanceId: "portfolio-list:main" },
          instances: entry.layout.instances
            .filter((instance) => instance.paneId === "portfolio-list")
            .map((instance) => ({
              ...instance,
              settings: {
                ...(instance.settings ?? {}),
                columnIds: ["ticker", "price", "change_pct", "latency"],
              },
            })),
        },
      })),
    };

    await tickerRepository.createTicker(createTestTicker("AAPL", "Apple Inc.", { watchlists: ["main"], broker_contracts: [] }).metadata);
    await tickerRepository.createTicker(createTestTicker("NVDA", "NVIDIA Corporation", { watchlists: ["main"], broker_contracts: [] }).metadata);
    const hydrationSymbols = [
      "AAPL",
      ...Array.from({ length: 13 }, (_, index) => `T${String(index + 1).padStart(2, "0")}`),
    ];
    for (const symbol of hydrationSymbols.slice(1)) {
      await tickerRepository.createTicker(createTestTicker(symbol, symbol, { watchlists: ["main"], broker_contracts: [] }).metadata);
    }

    const events: string[] = [];
    const cachedTargetRequests: string[] = [];
    const financialRefreshes: string[] = [];

    await initializeAppState({
      config: quoteOnlyConfig,
      tickerRepository,
      dataProvider: {
        id: "test-provider",
        name: "Test Provider",
        getCachedFinancialsForTargets: (targets: Array<{ symbol: string }>) => {
          cachedTargetRequests.push(...targets.map((target) => target.symbol));
          return new Map(targets.map((target) => [target.symbol, {
            annualStatements: [],
            quarterlyStatements: [],
            priceHistory: [],
            quote: {
              symbol: target.symbol,
              price: 200,
              currency: "USD",
              change: 1,
              changePercent: 0.5,
              marketCap: 2_000_000_000,
              lastUpdated: Date.now(),
            },
            fundamentals: {
              trailingPE: 25,
            },
          }]));
        },
      } as any,
      sessionSnapshot: {
        paneState: {
          "portfolio-list:main": {
            collectionId: "main",
            cursorSymbol: "NVDA",
          },
        },
        focusedPaneId: "portfolio-list:main",
        statusBarVisible: true,
        openPaneIds: ["portfolio-list:main"],
        hydrationTargets: hydrationSymbols.map((symbol) => ({
          symbol,
          exchange: "NASDAQ",
          instrument: null,
        })),
        exchangeCurrencies: [],
        savedAt: Date.now(),
      },
      dispatch: (action) => { events.push(action.type); },
      primeCachedFinancials: (entries) => {
        events.push(`prime:${entries.map((entry) => entry.ticker.metadata.ticker).join(",")}`);
      },
      refreshTicker: (symbol) => { financialRefreshes.push(symbol); },
      refreshQuote: () => {},
      autoImportBrokerPositions: async () => {},
    });

    const primeEvent = events.find((event) => event.startsWith("prime:"));
    expect(primeEvent).toContain("AAPL");
    expect(primeEvent).toContain("T13");
    expect(cachedTargetRequests).toContain("T13");
    expect(financialRefreshes).not.toContain("T13");
    expect(events.indexOf(primeEvent!)).toBeLessThan(events.indexOf("SET_INITIALIZED"));

    persistence.close();
  });
});
