import { executeCollectionCommandAction } from "../commands/collection";
import { createTestDataProvider, createTestQuote } from "../../../test-support/data-provider";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createTempDbPath, removeTempDbFiles } from "../../../test-support/temp-db";
import { JsonTickerRepository } from "../../../data/json-ticker-repository";
import { BROWSER_STORAGE_KEYS, type StorageLike } from "../../../data/json-storage";
import { AppPersistence } from "../../../data/app-persistence";
import { TickerRepository } from "../../../data/ticker-repository";
import { tickerWriteRevision } from "../../../data/ticker-writes";
import { apiClient } from "../../../api-client";
import { getPortfolioPositionMetrics, resolvePortfolioPositionPnl } from "../../../portfolio/position-metrics";
import { convertCurrency } from "../../../utils/format";
import type { Dispatch } from "react";
import { appReducer, createInitialState, type AppAction, type AppState } from "../../../state/app/context";
import { createDefaultConfig, type AppConfig } from "../../../types/config";
import type { DataProvider } from "../../../types/data-provider";
import type { TickerPosition, TickerRecord } from "../../../types/ticker";
import { resolveChineseListingIdentity } from "../../../tickers/chinese-listing-identity";
import { parseChineseWriteRequest, resolveChineseWriteRequest } from "../routes/root/chinese-request";
import { buildChineseWriteActionItems, chineseListingChoice, chineseWriteTargetPreview } from "../routes/root/chinese-write-items";
import { resolveCollectionTicker } from "./collection-ticker";
import { matchesListingChoice, savedChoice, type QuickAddListing } from "../../../tickers/collection-listings";
import { EventBus } from "../../../plugins/event-bus";
import type { PluginRegistry } from "../../../plugins/registry";
import { createCommandBarCollectionWorkflowActions } from "./collection-actions";
import { createTestTicker } from "../../../test-support/ticker";
import {
  buildAddToPortfolioWorkflow,
  buildSetPortfolioPositionWorkflow,
  openedListingMeta,
  readOpenedListingChoice,
  readOpenedListingKey,
  readOpenedListingTicker,
  readPositionFormOrigin,
  readPositionSource,
} from "./portfolio-position";
import { getLanguage, setLanguage } from "../../../i18n";
import type { ConfirmModalOptions } from "../../form-modal";
import { runDirectCommandAction } from "../commands/direct";
import { commands } from "../commands/registry";
import { activatePickerSelectionAction } from "../picker-activation";
import { buildPickerListState } from "../routing/list-state";
import { getRowPresentation } from "../view-model";
import type { CommandBarRoute, CommandBarWorkflowRoute } from "./types";
import { submitCommandBarWorkflow } from "./submit";
import { buildLayoutNameWorkflowRoute, buildSetPortfolioPositionRoute } from "./builtin";
import { buildAddToPortfolioFormRoute } from "../../form-modal/routes";
import { createFormCollectionActions, createLiveCollectionActions } from "../../form-modal/deps";
import { resolveFormRequest } from "../../form-modal/host";
import { applyFormValue } from "../../form-modal/model";
import { sanitizeNumberInput } from "../../ui/fields";
import { loadFuturesContractTermsCached } from "../../../market-data/futures-contract";
import { activeUsExtendedHoursSession } from "../../../market-data/market/freshness";

function nasdaqQuote(symbol: string, instrumentType = "EQUITY", price = 100) {
  const lastUpdated = Date.now();
  const session = activeUsExtendedHoursSession(lastUpdated, "NASDAQ");
  return createTestQuote({
    symbol, exchangeName: "NASDAQ", listingExchangeName: "NASDAQ", currency: "USD", instrumentType, price, lastUpdated,
    ...(session === "POST" ? { marketState: session, postMarketPrice: price }
      : session === "PRE" ? { marketState: session, preMarketPrice: price } : {}),
  });
}

function ticker(symbol: string, portfolios: string[] = []): TickerRecord {
  return createTestTicker(symbol, symbol, { portfolios });
}

function createHarness(
  initialTicker: TickerRecord,
  options: { config?: AppConfig; dataProvider?: Partial<DataProvider>; others?: TickerRecord[] } = {},
) {
  const state: AppState = {
    ...createInitialState(options.config ?? createDefaultConfig(":memory:")),
    tickers: new Map([initialTicker, ...options.others ?? []].map((record) => [record.metadata.ticker, record])),
  };
  const order: string[] = [];
  const saved: TickerRecord[] = [];
  const payloads: Array<{ symbol: string; portfolioId: string }> = [];
  const events = new EventBus();
  const pluginRegistry = { events } as PluginRegistry;
  events.on("host:portfolio-ticker-saved", (payload) => {
    order.push("event");
    payloads.push(payload);
  });

  const actions = createCommandBarCollectionWorkflowActions({
    activeCollectionId: "main",
    activeTickerSymbol: initialTicker.metadata.ticker,
    dataProvider: (options.dataProvider ?? {}) as DataProvider,
    dispatch: ((action: AppAction) => {
      expect(action.type).toBe("UPDATE_TICKER");
      order.push("dispatch");
    }) as Dispatch<AppAction>,
    getState: () => state,
    notify: () => {},
    persistConfig: () => {},
    pluginRegistry,
    setActiveCollection: () => {},
    tickerRepository: {
      loadAllTickers: async () => [initialTicker, ...options.others ?? []],
      loadTicker: async () => null,
      saveTicker: async (record) => {
        saved.push(record);
        order.push("save:start");
        await Promise.resolve();
        order.push("save:end");
      },
      createTicker: async () => initialTicker,
      deleteTicker: async () => {},
    },
  });

  return { actions, order, payloads, saved, pluginRegistry, state };
}

test("submitting the displayed layout name unchanged keeps its canonical name", async () => {
  const previous = getLanguage();
  try {
    setLanguage("zh-CN");
    let state = createInitialState(createDefaultConfig(":memory:"));
    const { actions, pluginRegistry } = createHarness(ticker("AAPL"), { config: state.config });
    const route = buildLayoutNameWorkflowRoute("rename-layout", state.config.layouts, 0);
    expect(route.values.name).toBe("首页");
    await submitCommandBarWorkflow({
      route, visibleFields: route.fields, activeLayoutIndex: 0,
      dispatch: (action) => { state = appReducer(state, action); },
      pluginRegistry, collectionWorkflowActions: actions,
      extractBrokerWorkflowValues: () => ({}), getFieldStringValue: (_, value) => String(value), notify: () => {},
    });
    expect(state.config.layouts[0]).toMatchObject({ name: "Home", nameIsDefault: true });
  } finally {
    setLanguage(previous);
  }
});

describe("command-bar collection workflow actions", () => {
  test("AW and AP keep the target through listing selection and discard cancelled or invalid quotes", async () => {
    const { state, pluginRegistry, actions } = createHarness(ticker("AAPL"));
    state.config.watchlists.push({ id: "other", name: "Other" });
    state.config.portfolios.push({ id: "second", name: "Second", currency: "CNY" });
    const saved: TickerRecord[] = [];
    const opened: string[] = [];
    const routes: CommandBarRoute[] = [];
    let currency = "USD";
    let current = true;
    let duringQuote = () => {};
    let duringSearch = () => {};
    const dataProvider = createTestDataProvider({
      search: async () => {
        duringSearch();
        return [{ symbol: "159919", exchange: "SZSE", type: "ETF", currency: "CNY",
          providerId: "test", name: "Harvest", searchAliases: ["300ETF"] }];
      },
      getQuote: async () => {
        duringQuote();
        return createTestQuote({ symbol: "159919", exchangeName: "SZSE", currency, instrumentType: "ETF" });
      },
    });
    const run = (commandId: "add-watchlist" | "add-portfolio", explicitTargetId?: string, listingKey?: string, rawInput = "300ETF") =>
      executeCollectionCommandAction({
        commandId, rawInput, explicitTargetId, listingKey, isCurrent: () => current,
        activeCollectionId: "main", activeTickerSymbol: null, getState: () => state,
        buildWorkflowDeps: () => ({
          dataProvider, pluginRegistry, getState: () => state, dispatch: () => {},
          tickerRepository: {
            loadAllTickers: async () => [], loadTicker: async () => null,
            saveTicker: async row => { saved.push(row); },
            createTicker: async () => { throw new Error("unexpected create"); }, deleteTicker: async () => {},
          },
        }),
        openAddToPortfolioWorkflow: (row, id) => opened.push(row.metadata.ticker + "/" + id),
        pushRoute: route => routes.push(route), notify: () => {}, openModeRoute: () => {}, closeAll: () => {},
      });
    for (const command of ["add-portfolio", "add-watchlist"] as const) {
      const target = command === "add-portfolio" ? "second" : "other";
      await run(command, target);
      const route = routes.pop();
      if (route?.kind !== "picker") throw new Error("Expected listing picker");
      expect(route.payload).toMatchObject({ commandId: command, input: "300ETF", target });
      expect(route.options.length).toBeGreaterThan(1);
      let pending: Promise<void> | undefined;
      activatePickerSelectionAction({
        route, selectedId: "159919:SZSE", pluginRegistry, layout: state.config.layout,
        collectionWorkflowActions: actions, closeAll: () => {}, persistLayoutChange: () => {},
        setBaseCurrency: () => false, openInlineConfirm: () => {},
        executeCollectionCommand: (id, input, owner, _ticker, _direct, key) => {
          expect([id, input, owner, key]).toEqual([command, "300ETF", target, "159919:SZSE"]);
          return pending = run(command, target, key);
        },
      });
      expect(pending).toBeDefined();
      await pending;
    }
    currency = "CNY";
    for (const command of ["add-portfolio", "add-watchlist"] as const) {
      const target = command === "add-portfolio" ? "second" : "other";
      duringQuote = () => { current = false; };
      await run(command, target, "159919:SZSE");
      expect(current).toBe(false);
      current = true;
      const config = state.config;
      duringQuote = () => { state.config = { ...config, watchlists: [], portfolios: [] }; };
      await run(command, target, "159919:SZSE");
      state.config = config;
    }
    // Root commands have no explicit target. Removing the active collection
    // while resolving the name or quote must not redirect the add to the sole survivor.
    for (const command of ["add-portfolio", "add-watchlist"] as const) {
      const original = state.config;
      const a = { id: "main", name: "Active", currency: "CNY" };
      const b = { id: "other", name: "Other", currency: "CNY" };
      const field = command === "add-portfolio" ? "portfolios" : "watchlists";
      const both = { ...original, [field]: [a, b] };
      const removeActive = () => { state.config = { ...both, [field]: [b] }; };
      state.config = both;
      duringQuote = removeActive;
      await run(command, undefined, undefined, "沪深300ETF嘉实");
      expect(state.config[field]).toEqual([b]);
      expect(routes).toHaveLength(0);
      expect(saved).toHaveLength(0);
      expect(opened).toHaveLength(0);

      state.config = both;
      duringQuote = () => {};
      duringSearch = removeActive;
      await run(command);
      expect(state.config[field]).toEqual([b]);
      const picker = routes.pop();
      if (picker?.kind !== "picker") throw new Error("Expected listing picker");
      expect(picker.payload?.target).toBe("main");
      duringSearch = () => {};
      await run(command, String(picker.payload?.target), "159919:SZSE");
      expect(routes).toHaveLength(0);
      expect(saved).toHaveLength(0);
      expect(opened).toHaveLength(0);
      state.config = original;
    }
    duringQuote = () => {};
    await run("add-portfolio", "removed", "159919:SZSE");
    expect(saved).toHaveLength(0);
    expect(opened).toHaveLength(0);
    await run("add-watchlist", "other", "159919:SZSE");
    expect(saved[0]?.metadata.watchlists).toEqual(["other"]);
    await run("add-portfolio", "second", "159919:SZSE");
    expect(opened).toEqual(["159919/second"]);
  });

  test("AW and AP use the RMB listing even when a provider aliases its name to the HKD holding", async () => {
    const hkd = createTestTicker("0700", "My Tencent", { exchange: "HKEX", currency: "HKD", portfolios: ["main"] });
    const { state, pluginRegistry } = createHarness(hkd);
    const dataProvider = createTestDataProvider({
      search: async () => [{ symbol: "0700", exchange: "HKEX", currency: "HKD", name: "Tencent",
        providerId: "test", type: "Common Stock", searchAliases: ["腾讯控股-R"] }],
      getQuote: async (symbol, exchange) => createTestQuote({ symbol, exchangeName: exchange, currency: "CNY", instrumentType: "EQUITY" }),
    });
    const opened: TickerRecord[] = [];
    const saved = new Map(state.tickers);
    const deps = {
      getState: () => state, pluginRegistry, dataProvider,
      dispatch: (action: AppAction) => {
        if (action.type === "UPDATE_TICKER") state.tickers.set(action.ticker.metadata.ticker, action.ticker);
      },
      tickerRepository: {
        loadTicker: async (key: string) => saved.get(key) ?? null,
        loadAllTickers: async () => [...saved.values()],
        saveTicker: async (record: TickerRecord) => { saved.set(record.metadata.ticker, record); },
        createTicker: async () => { throw new Error("unexpected unverified write"); },
        deleteTicker: async () => {},
      },
    };
    const run = (commandId: "add-watchlist" | "add-portfolio", rawInput: string) => executeCollectionCommandAction({
      commandId, rawInput, activeCollectionId: null, activeTickerSymbol: "0700",
      explicitTargetId: commandId === "add-portfolio" ? "main" : state.config.watchlists[0]!.id,
      getState: deps.getState, buildWorkflowDeps: () => deps,
      openAddToPortfolioWorkflow: (row) => opened.push(row),
      openModeRoute: () => {}, notify: () => {}, pushRoute: () => {}, closeAll: () => {},
    });
    await run("add-portfolio", "腾讯控股-R:NYSE");
    expect(opened).toHaveLength(0);
    expect(saved.size).toBe(1);
    await run("add-portfolio", "騰訊控股－Ｒ");
    expect(opened[0]?.metadata).toMatchObject({ ticker: "80700", currency: "CNY", exchange: "HKEX" });
    expect(state.tickers.get("80700")?.metadata.portfolios).toEqual([]);
    await run("add-watchlist", "腾讯控股-R:HKEX");
    expect(saved.get("80700")?.metadata.watchlists).toEqual([state.config.watchlists[0]!.id]);
    expect(saved.get("0700")).toEqual(hkd);

    const form = createHarness(hkd, { dataProvider });
    await form.actions.addTickerMembershipFromWorkflow({ portfolioId: "main", ticker: "小米集团-R" });
    expect(form.saved[0]?.metadata).toMatchObject({ ticker: "81810", exchange: "HKEX", currency: "CNY", portfolios: ["main"] });
    await expect(form.actions.addTickerMembershipFromWorkflow({ portfolioId: "main", ticker: "未知-R" })).rejects.toThrow();
    expect(form.saved).toHaveLength(1);
  });

  test("Delete Watchlist displays and confirms the literal name for the ID it deletes", async () => {
    const previous = getLanguage();
    try {
      setLanguage("zh-CN");
      const config = createDefaultConfig(":memory:");
      // Settings has a general UI translation, so translating picker rows again would change it.
      config.watchlists.push({ id: "personal", name: "自选列表" }, { id: "settings", name: "Settings" });
      const { actions, pluginRegistry, state } = createHarness(ticker("AAPL"), { config });
      const routes: CommandBarRoute[] = [];
      const prompts: ConfirmModalOptions[] = [];
      const deleted: string[] = [];
      const openInlineConfirm = (prompt: ConfirmModalOptions) => { prompts.push(prompt); };
      const noop = () => {};
      runDirectCommandAction({
        command: commands.find((command) => command.id === "delete-watchlist")!,
        getState: () => state, pluginRegistry, pushRoute: (route) => routes.push(route), openInlineConfirm,
        activeCollectionId: null, activeTickerSymbol: null, arg: "", closeAll: noop, controlWindow: noop,
        dispatch: noop, executeCollectionCommand: noop, notify: noop, openBuiltInWorkflow: noop,
        openModeRoute: noop, openPaneSettings: noop, persistConfig: noop, quitApp: noop,
        runSecurityDescriptionShortcut: noop, setRootQuery: noop, setRootThemeBaseId: noop, cancelThemePreview: noop,
      });
      const route = routes[0];
      if (route?.kind !== "picker" || route.pickerId !== "delete-watchlist") throw new Error("Missing watchlist picker");
      const { results, selectedIdx } = buildPickerListState(route);
      const rows = results.map((item, index) => ({
        id: item.id, label: getRowPresentation(item, index === selectedIdx, false).label,
      }));
      expect(rows).toEqual([
        { id: "watchlist", label: "Watchlist" },
        { id: "personal", label: "自选列表" },
        { id: "settings", label: "Settings" },
      ]);
      for (const { id, label } of rows) {
        activatePickerSelectionAction({
          route, selectedId: id, pluginRegistry, layout: config.layout, openInlineConfirm,
          collectionWorkflowActions: { ...actions, deleteWatchlist: async (target) => { deleted.push(target); } },
          executeCollectionCommand: async () => {}, closeAll: noop, persistLayoutChange: noop, setBaseCurrency: () => false,
        });
        const prompt = prompts.pop()!;
        expect(prompt.body.join(" ")).toContain(label);
        await prompt.onConfirm();
        expect(deleted.pop()).toBe(id);
      }
    } finally {
      setLanguage(previous);
    }
  });

  test("rejects empty acquisition cost before persistence while accepting an explicit zero", async () => {
    const { actions, order } = createHarness(ticker("AAPL"));
    for (const avgCost of ["", "  "]) {
      await expect(actions.setPortfolioPositionFromWorkflow({ portfolioId: "main", ticker: "AAPL", shares: "10", avgCost }))
        .rejects.toThrow("Avg Cost must be a valid number");
      expect(order).toEqual([]);
    }
    await actions.setPortfolioPositionFromWorkflow({ portfolioId: "main", ticker: "AAPL", shares: "10", avgCost: "0" });
    expect(order).toEqual(["save:start", "save:end", "dispatch", "event"]);
  });

  test("saving the position form unchanged keeps the total shares and cost basis of several lots", async () => {
    const lot = (shares: number, avgCost: number, dateAcquired: string): TickerPosition =>
      ({ portfolio: "main", broker: "manual", shares, avgCost, currency: "USD", dateAcquired });
    const holding = createTestTicker("AAPL", "Apple", {
      portfolios: ["main"],
      positions: [lot(10, 150, "2024-01-02"), lot(5, 170, "2024-06-03")],
    });
    const config = createDefaultConfig(":memory:");
    for (const form of [
      buildSetPortfolioPositionWorkflow(config, { activeCollectionId: "main", activeTicker: holding }),
      buildAddToPortfolioWorkflow(config, { preferredPortfolioId: "main", ticker: holding }),
    ]) {
      const { actions, saved } = createHarness(holding);

      await actions.setPortfolioPositionFromWorkflow(form!.values);

      const positions = saved[0]!.metadata.positions;
      expect(positions).toHaveLength(1);
      expect(positions[0]).toMatchObject({ portfolio: "main", broker: "manual", shares: 15, currency: "USD" });
      expect(positions[0]!.shares * positions[0]!.avgCost!).toBeCloseTo(10 * 150 + 5 * 170, 9);
    }
  });

  test("a future saves in contracts of its size, a cost typed as it is quoted in cents counts cents, and zero names contracts", async () => {
    // The form reads a future's terms where the portfolio does: oats are 5,000 bushels, quoted in US cents.
    await loadFuturesContractTermsCached("ZO=F", async (symbol) => ({
      symbol, root: "ZO", name: "Oats", contract: "ZOZ26", contractSymbol: "ZOZ26", deliveryMonth: "2026-12",
      spec: { unit: "US cents / bushel", size: "5,000 bushels", pointValue: 50, tick: 0.25, tickValue: 12.5, settlement: "physical" },
      lastTrade: null, firstNotice: null, inDelivery: false, settlement: null,
    }));
    const oats = createTestTicker("ZO=F", "Oats Dec 26", { exchange: "CBT", assetCategory: "FUTURE" });
    const { actions, saved } = createHarness(oats);
    // As the AP form fills it: the quote's price as the cost, the currency left blank.
    const form = buildAddToPortfolioWorkflow(createDefaultConfig(":memory:"), { preferredPortfolioId: "main", ticker: oats, quoteCurrency: "USX", defaultAvgCost: 350 })!;
    await actions.setPortfolioPositionFromWorkflow({ ...form.values, shares: "-3" });
    expect(saved[0]!.metadata.positions).toEqual([{ portfolio: "main", shares: -3, avgCost: 350, currency: "USX", broker: "manual", multiplier: 5000 }]);
    await expect(actions.setPortfolioPositionFromWorkflow({ ...form.values, shares: "0" })).rejects.toThrow("Contracts cannot be 0");
  });

  test("a form opened on a listing saved abroad under its bare key saves to that listing, not the US one the key reads as typed", async () => {
    // AAA saved for the ASX fund, beside NYSE Arca's AAA: typed, AAA is the US listing.
    const fund = createTestTicker("AAA", "BetaShares Australian High Interest Cash ETF", { exchange: "ASX", currency: "AUD", portfolios: ["main"] });
    const us = createTestTicker("AAA:NYSEARCA", "Alternative Access First Priority CLO Bond ETF", { exchange: "NYSEARCA" });
    const defaults = createDefaultConfig(":memory:");
    // A book in the fund's currency, so the first position does not set it.
    const config = { ...defaults, portfolios: defaults.portfolios.map((portfolio) => ({ ...portfolio, currency: "AUD" })) };
    const opened = [
      buildSetPortfolioPositionRoute(config, { activeCollectionId: "main", activeTicker: fund })!,
      { values: buildAddToPortfolioWorkflow(config, { preferredPortfolioId: "main", ticker: fund })!.values, payloadMeta: openedListingMeta("AAA") },
    ];
    for (const form of opened) {
      const { actions, saved } = createHarness(fund, { config, others: [us] });
      const listingKey = readOpenedListingKey(form.payloadMeta);
      await actions.setPortfolioPositionFromWorkflow({ ...form.values, shares: "100", avgCost: "50" }, listingKey);
      await actions.addTickerMembershipFromWorkflow(form.values, listingKey);
      // Retyped, the Ticker is read as typed again.
      await actions.addTickerMembershipFromWorkflow({ ...form.values, ticker: "AAA:NYSEARCA" }, listingKey);
      expect(saved.map((record) => record.metadata.ticker)).toEqual(["AAA", "AAA:NYSEARCA"]);
      expect(saved[0]!.metadata.positions).toMatchObject([{ portfolio: "main", shares: 100, avgCost: 50, currency: "AUD" }]);
    }
  });

  test("emits portfolio membership after the ticker is saved and dispatched", async () => {
    const { actions, order, payloads } = createHarness(ticker("AAPL"));

    await actions.addTickerMembershipFromWorkflow({
      portfolioId: "main",
      ticker: "AAPL",
    });

    expect(order).toEqual(["save:start", "save:end", "dispatch", "event"]);
    expect(payloads).toEqual([{ symbol: "AAPL", portfolioId: "main" }]);
  });

  test("emits portfolio membership when a resumed AP finds it already durable", async () => {
    const { actions, order, payloads } = createHarness(ticker("AAPL", ["main"]));

    await actions.addTickerMembershipFromWorkflow({
      portfolioId: "main",
      ticker: "AAPL",
    });

    expect(order).toEqual(["event"]);
    expect(payloads).toEqual([{ symbol: "AAPL", portfolioId: "main" }]);
  });

  test("portfolio form rejects an opened listing whose identity changes before submit", async () => {
    const opened = createTestTicker("80700", "Tencent Holdings Ltd.", {
      exchange: "HKEX",
      currency: "CNY",
      assetCategory: "Common Stock",
    });
    const later = createTestTicker("80700", "Different Listing", {
      exchange: "HKEX",
      currency: "HKD",
      assetCategory: "Common Stock",
    });
    const dataProvider = createTestDataProvider({
      search: async () => [{
        providerId: "test",
        symbol: later.metadata.ticker,
        exchange: later.metadata.exchange,
        currency: later.metadata.currency,
        name: later.metadata.name,
        type: "Common Stock",
        companyId: "issuer:other",
      }],
      getQuote: async () => createTestQuote({
        symbol: later.metadata.ticker,
        exchangeName: later.metadata.exchange,
        currency: later.metadata.currency,
        instrumentType: "Common Stock",
      }),
    });
    const { state, actions, saved } = createHarness(ticker("AAPL"), { dataProvider });

    await expect(actions.addTickerMembershipFromWorkflow(
      { portfolioId: "main", ticker: "80700" },
      "80700",
      opened,
    )).rejects.toThrow("Could not verify listing");
    expect(saved).toHaveLength(0);
    expect(state.tickers.has("80700")).toBe(false);

    state.tickers.set("80700", later);
    await expect(actions.addTickerMembershipFromWorkflow(
      { portfolioId: "main", ticker: "80700" },
      "80700",
      opened,
    )).rejects.toThrow("Could not verify listing");
    await expect(actions.setPortfolioPositionFromWorkflow(
      { portfolioId: "main", ticker: "80700", shares: "10", avgCost: "100" },
      "80700",
      opened,
    )).rejects.toThrow("Could not verify listing");
    expect(saved).toHaveLength(0);
    expect(state.tickers.get("80700")?.metadata.portfolios).toEqual([]);
    expect(state.tickers.get("80700")?.metadata.positions).toEqual([]);
  });

  function chineseCollectionHarness(issuer: () => string | undefined, duringQuote = () => {}) {
    const config = createDefaultConfig(":memory:");
    config.portfolios = [{ id: "main", name: "Main", currency: "CNY" }];
    config.watchlists = [{ id: "w1", name: "One" }, { id: "w2", name: "Two" }];
    const state = createInitialState(config);
    const saved = new Map<string, TickerRecord>();
    const savedWrites: TickerRecord[] = [];

    const dataProvider = createTestDataProvider({
      search: async () => [{
        providerId: "test",
        symbol: "600519",
        exchange: "SSE",
        name: "Kweichow Moutai",
        type: "EQUITY",
        currency: "CNY",
        companyId: issuer(),
      }],
      getQuote: async (symbol, exchange) => {
        duringQuote();
        return createTestQuote({
          symbol,
          exchangeName: exchange ?? "SSE",
          currency: "CNY",
          instrumentType: "EQUITY",
        });
      },
    });
    const events = new EventBus();
    const pluginRegistry = { events } as PluginRegistry;
    const dispatch = (action: AppAction) => {
      if (action.type === "UPDATE_TICKER") state.tickers.set(action.ticker.metadata.ticker, action.ticker);
    };
    const workflowDeps = {
      dataProvider,
      pluginRegistry,
      getState: () => state,
      dispatch,
      tickerRepository: {
        loadTicker: async (symbol: string) => saved.get(symbol) ?? null,
        loadAllTickers: async () => [...saved.values()],
        saveTicker: async (record: TickerRecord) => {
          saved.set(record.metadata.ticker, record);
          savedWrites.push(record);
          state.tickers.set(record.metadata.ticker, record);
        },
        createTicker: async () => { throw new Error("unexpected unverified write"); },
        deleteTicker: async () => {},
      },
    };
    return { state, saved, savedWrites, workflowDeps, dispatch, pluginRegistry };
  }

  for (const activeCollectionId of ["w2", null]) {
    const target = activeCollectionId ?? "w1";
    const label = activeCollectionId ? "Two" : "One";
    for (const ambiguous of [false, true]) {
      test(`Chinese AW confirms the ${activeCollectionId ? "active" : "sole"} watchlist after ${ambiguous ? "dual-counter" : "single"} listing selection`, async () => {
        const persistence = new AppPersistence(":memory:");
        try {
          const app = new TickerRepository(persistence.tickers);
          const other = new TickerRepository(persistence.tickers);
          const { state, workflowDeps, pluginRegistry } = chineseCollectionHarness(() => "issuer:tencent");
          if (!activeCollectionId) state.config.watchlists = state.config.watchlists.slice(0, 1);
          const original = createTestTicker("80700", "Tencent RMB", {
            exchange: "HKEX", currency: "CNY", assetCategory: "EQUITY", tags: ["keep"],
          });
          // Exercise both a new listing and a saved one with metadata to preserve.
          if (ambiguous) await other.saveTicker(original);
          const row = await app.loadTicker("80700");
          if (row) state.tickers.set("80700", row);
          const dataProvider = createTestDataProvider({
            search: async () => [{ symbol: "80700", exchange: "HKEX", currency: "CNY", type: "EQUITY",
              name: "Tencent RMB", companyId: "issuer:tencent", providerId: "test" }],
            getQuote: async () => createTestQuote({
              symbol: "80700", exchangeName: "HKEX", currency: "CNY", instrumentType: "EQUITY",
            }),
          });
          const routes: CommandBarRoute[] = [];
          const executeCollectionCommand: Parameters<typeof activatePickerSelectionAction>[0]["executeCollectionCommand"] =
            (commandId, rawInput, explicitTargetId, selectedTicker, directMembership, listingKey, resolvedListing) =>
              executeCollectionCommandAction({
                commandId, rawInput, explicitTargetId, selectedTicker, directMembership, listingKey, resolvedListing,
                activeCollectionId, activeTickerSymbol: null, getState: () => state,
                buildWorkflowDeps: () => ({ ...workflowDeps, dataProvider, tickerRepository: app }),
                pushRoute: route => routes.push(route), openModeRoute: () => {}, openAddToPortfolioWorkflow: () => {},
                closeAll: () => {}, notify: () => {},
              });
          const request = parseChineseWriteRequest(ambiguous ? "添加自选 腾讯控股" : "添加自选 腾讯控股-R")!;
          const result = await resolveChineseWriteRequest(request, { search: async () => [] });
          if (result.kind !== "resolved") throw new Error("Expected Chinese watchlist request");
          const items = buildChineseWriteActionItems({
            request, listings: result.listings, executeCollectionCommand, isCurrent: () => true,
            targetPreview: listing => chineseWriteTargetPreview(state, activeCollectionId, "watchlist", listing),
          });
          expect(items).toHaveLength(ambiguous ? 2 : 1);
          const item = items.find(entry => entry.name === "80700:HKEX")!;
          expect(item.defaultSelectable).toBe(!ambiguous);
          expect(item.lines?.[0]?.segments[0]?.text).toBe(`80700:HKEX → ${label}`);
          expect(tickerWriteRevision(app, "80700")).toBe(0);
          // Dismiss the first picker, then select the listing again and confirm its displayed target.
          for (const confirm of [false, true]) {
            await item.action();
            expect(tickerWriteRevision(app, "80700")).toBe(0);
            expect(await other.loadTicker("80700")).toEqual(row);
            const route = routes.pop();
            if (route?.kind !== "picker") throw new Error("Expected watchlist confirmation");
            expect(route.pickerId).toBe("collection-target");
            expect(route.payload).toMatchObject({
              listingKey: "80700:HKEX", resolvedListing: { key: "80700:HKEX", verify: { companyId: "issuer:tencent" } },
            });
            expect(route.options).toMatchObject([{ id: target, label }]);
            expect(route.options).toHaveLength(1);
            if (!confirm) continue;
            let pending: Promise<void> | undefined;
            activatePickerSelectionAction({
              route, selectedId: route.options[0]!.id, pluginRegistry, layout: state.config.layout,
              executeCollectionCommand: (...args) => pending = executeCollectionCommand(...args),
              collectionWorkflowActions: {} as never, closeAll: () => {}, persistLayoutChange: () => {},
              openInlineConfirm: () => {}, setBaseCurrency: () => false,
            });
            await pending;
          }
          expect(tickerWriteRevision(app, "80700")).toBe(1);
          expect((await other.loadTicker("80700"))?.metadata).toMatchObject({
            ...row?.metadata, exchange: "HKEX", currency: "CNY", watchlists: [target],
          });
          expect(await other.loadTicker("0700")).toBeNull();
        } finally {
          persistence.close();
        }
      });
    }
  }

  for (const outcome of ["cancel", "reject"] as const) {
    test(`Chinese listing ${outcome} leaves the terminal's ordinary save baseline intact`, async () => {
      const persistence = new AppPersistence(":memory:");
      try {
        const app = new TickerRepository(persistence.tickers);
        const other = new TickerRepository(persistence.tickers);
        const { state, workflowDeps } = chineseCollectionHarness(() => "issuer:moutai");
        const deps = { ...workflowDeps, tickerRepository: app };
        await other.saveTicker(createTestTicker("AAA"));
        const held = (await app.loadTicker("AAA"))!;
        state.tickers.set("AAA", held);
        const symbol = "600519";
        const selected = createTestTicker(symbol, "贵州茅台", { exchange: "SSE", currency: "CNY" });
        if (outcome === "reject") {
          await other.saveTicker(selected);
          state.tickers.set(symbol, (await app.loadTicker(symbol))!);
        }
        const holding = {
          isin: "US0000000001", portfolios: ["main"],
          positions: [{ portfolio: "main", shares: 12, avgCost: 130, currency: "USD", broker: "manual" }],
        };
        await other.saveTicker({ metadata: { ...held.metadata, ...holding } });
        let opened: TickerRecord | undefined;
        let choice: QuickAddListing | undefined;
        await executeCollectionCommandAction({
          commandId: "add-portfolio", activeCollectionId: "main", activeTickerSymbol: null,
          resolvedListing: { key: "600519:SSE", name: "贵州茅台", verify: { currency: "CNY", type: "EQUITY" } },
          getState: () => state, buildWorkflowDeps: () => deps, notify: () => {}, closeAll: () => {},
          openModeRoute: () => {}, pushRoute: () => {},
          openAddToPortfolioWorkflow: (ticker, _id, listing) => { opened = ticker; choice = listing; },
        });
        if (!opened || !choice) throw new Error("Expected AP form");
        if (outcome === "reject") {
          const actions = createCommandBarCollectionWorkflowActions({
            ...deps, activeCollectionId: "main", activeTickerSymbol: null,
            notify: () => {}, persistConfig: () => {}, setActiveCollection: () => {},
          });
          await other.saveTicker({ metadata: { ...selected.metadata, ...holding, isin: "CNE0000018R8" } });
          await expect(actions.setPortfolioPositionFromWorkflow({
            ticker: symbol, portfolioId: "main", shares: "7", avgCost: "25", currency: "CNY",
          }, symbol, opened, choice)).rejects.toThrow("Could not verify listing");
        }
        expect(tickerWriteRevision(app, symbol)).toBe(0);
        // After dismissal, ordinary edits still start from the terminal's original copies.
        for (const row of state.tickers.values()) {
          const key = row.metadata.ticker;
          const before = (await other.loadTicker(key))!.metadata;
          await app.saveTicker({ metadata: { ...row.metadata, tags: ["ordinary edit"] } });
          expect((await other.loadTicker(key))!.metadata).toEqual({ ...before, tags: ["ordinary edit"] });
        }
        if (outcome === "cancel") expect(await other.loadTicker(symbol)).toBeNull();
      } finally {
        persistence.close();
      }
    });
  }

  test("cancelling a Chinese watchlist target preview leaves ordinary saves based on the terminal's copy", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const app = new TickerRepository(persistence.tickers);
      const other = new TickerRepository(persistence.tickers);
      const { state, workflowDeps } = chineseCollectionHarness(() => "issuer:moutai");
      state.config.watchlists = [
        { id: "w1", name: "One" },
        { id: "w2", name: "Two" },
        { id: "w3", name: "Three" },
      ];
      state.config.portfolios.push({ id: "other", name: "Other", currency: "CNY" });
      const initial = createTestTicker("600519", "贵州茅台", {
        exchange: "SSE", currency: "CNY", watchlists: ["w1"],
      });
      await other.saveTicker(initial);
      const live = (await app.loadTicker("600519"))!;
      state.tickers.set("600519", live);
      const durable = createTestTicker("600519", "贵州茅台", {
        exchange: "SSE", currency: "CNY", isin: "CNE0000018R8", watchlists: ["w1"],
        portfolios: ["other"],
        positions: [{ portfolio: "other", shares: 12, avgCost: 130, currency: "CNY", broker: "manual" }],
        tags: ["newer"],
      });
      await other.saveTicker(durable);
      const routes: CommandBarRoute[] = [];
      const deps = { ...workflowDeps, tickerRepository: app };
      await executeCollectionCommandAction({
        commandId: "add-watchlist",
        resolvedListing: { key: "600519:SSE", name: "贵州茅台", verify: { currency: "CNY", type: "EQUITY" } },
        activeCollectionId: null, activeTickerSymbol: null,
        getState: () => state, buildWorkflowDeps: () => deps, openModeRoute: () => {},
        openAddToPortfolioWorkflow: () => {}, pushRoute: (route) => { routes.push(route); },
        notify: () => {}, closeAll: () => {},
      });
      expect(routes.at(-1)).toMatchObject({ kind: "picker", pickerId: "collection-target" });
      expect(tickerWriteRevision(app, "600519")).toBe(0);

      // Dismiss the picker, then save an ordinary edit from the older terminal copy.
      await app.saveTicker({ metadata: { ...live.metadata, tags: ["ordinary edit"] } });
      const saved = (await other.loadTicker("600519"))!.metadata;
      expect(saved).toMatchObject({
        isin: "CNE0000018R8",
        watchlists: ["w1"],
        portfolios: ["other"],
        positions: [{ portfolio: "other", shares: 12, avgCost: 130, currency: "CNY", broker: "manual" }],
      });
      expect(saved.tags).toEqual(expect.arrayContaining(["ordinary edit", "newer"]));
    } finally {
      persistence.close();
    }
  });

  test("verified and live watchlists reuse the same owner across listing aliases", () => {
    for (const [symbol, alias, exchange, currency] of [
      ["0700", "700:XHKG:SEHK", "HKEX", "HKD"],
      ["VOD", "VOD.L", "LSE", "GBP"],
      ["7203", "7203.T", "JPX", "JPY"],
      ["0700", "700:SEHK", "HKEX", "HKD"],
      ["0700", "00700.HK", "HKEX", "HKD"],
      ["600519", "600519.SS", "SSE", "CNY"],
      ["600519", "600519:XSHG", "SSE", "CNY"],
      ["000001", "000001.SZ", "SZSE", "CNY"],
      ["000001", "000001:XSHE", "SZSE", "CNY"],
    ] as const) {
      const row = createTestTicker(symbol, symbol, { exchange, currency, assetCategory: "EQUITY" });
      const owner = createTestTicker(alias, symbol, { exchange, currency, assetCategory: "EQUITY", watchlists: ["w1"] });
      const choice = { key: symbol + ":" + exchange, name: symbol };
      const quote = createTestQuote({ symbol, exchangeName: exchange, currency, instrumentType: "EQUITY" });
      const rows = new Map([[symbol, row], [alias, owner]]);
      expect(resolveCollectionTicker(row, rows, "watchlist", "w1")).toBe(owner);
      expect(savedChoice(choice, rows, "watchlist", "w1", quote)).toBe(owner);
      // A qualified key or unique vendor suffix can also identify the venue on its own.
      owner.metadata.exchange = "";
      expect(resolveCollectionTicker(row, rows, "watchlist", "w1")).toBe(owner);
      expect(savedChoice(choice, rows, "watchlist", "w1", quote)).toBe(owner);
      // A missing optional field must not split an already verified group.
      row.metadata.currency = "";
      expect(savedChoice(choice, rows, "watchlist", "w1", quote)).toBe(owner);
    }
  });

  test("collection ownership recognizes a SMART broker holding by its primary exchange", () => {
    for (const [symbol, primaryExchange, exchange, key, currency] of [
      ["AAPL", "NASDAQ", "NASDAQ", "AAPL:NASDAQ", "USD"],
      ["700", "SEHK", "HKEX", "0700:HKEX", "HKD"],
      ["700:SMART", "XHKG", "HKEX", "0700:HKEX", "HKD"],
      ["700.HK", "HKG", "HKEX", "0700:HKEX", "HKD"],
      ["600519.SS", "XSHG", "SSE", "600519:SSE", "CNY"],
      ["000001", "XSHE", "SZSE", "000001:SZSE", "CNY"],
    ] as const) {
      const holding = createTestTicker(symbol, symbol, {
        exchange: "SMART", currency, assetCategory: "EQUITY", portfolios: ["main"],
        broker_contracts: [{
          brokerId: "ibkr", symbol, exchange: "SMART", primaryExchange, currency, secType: "STK",
        }],
      });
      const choice = { key, name: symbol, verify: { currency, type: "EQUITY" } };
      const quote = createTestQuote({
        symbol: key.split(":")[0]!,
        exchangeName: exchange, currency, instrumentType: "EQUITY",
      });
      const rows = new Map([[symbol, holding]]);
      const selected = createTestTicker(key, symbol, { exchange, currency, assetCategory: "EQUITY" });
      expect(resolveCollectionTicker(selected, rows, "portfolio", "main")).toBe(holding);
      expect(matchesListingChoice(holding, choice)).toBe(true);
      expect(savedChoice(choice, rows, "portfolio", "main", quote)).toBe(holding);
    }

    const mixed = createTestTicker("AAPL", "Apple", {
      exchange: "SMART", currency: "USD", assetCategory: "EQUITY", portfolios: ["main"],
      broker_contracts: [
        { brokerId: "ibkr", symbol: "AAPL", exchange: "SMART", primaryExchange: "NASDAQ", currency: "USD" },
        { brokerId: "ibkr", symbol: "AAPL", exchange: "SMART", primaryExchange: "NYSE", currency: "USD" },
      ],
    });
    const choice = { key: "AAPL:NASDAQ", name: "Apple", verify: { currency: "USD", type: "EQUITY" } };
    const quote = createTestQuote({ symbol: "AAPL", exchangeName: "NASDAQ", currency: "USD", instrumentType: "EQUITY" });
    expect(matchesListingChoice(mixed, choice)).toBe(false);
    // Returning null here would let verification stage a second record.
    expect(() => savedChoice(choice, new Map([["AAPL", mixed]]), "portfolio", "main", quote))
      .toThrow("Unknown or ambiguous saved venue");
  });

  test("a matching SMART venue cannot override conflicting listing evidence", () => {
    const contract = { brokerId: "ibkr", symbol: "700", exchange: "SMART", primaryExchange: "SEHK", currency: "HKD", secType: "STK" };
    const choice = { key: "0700:HKEX", name: "Tencent", verify: { type: "EQUITY", currency: "HKD", isin: "KYG875721634" } };
    const quote = createTestQuote({ symbol: "0700", exchangeName: "HKEX", currency: "HKD", instrumentType: "EQUITY" });
    for (const conflict of [
      { currency: "CNY" }, { isin: "KYG000000001" }, { assetCategory: "ETF" },
      { broker_contracts: [{ ...contract, currency: "USD" }] },
      { broker_contracts: [{ ...contract, secType: "OPT", conId: 123 }] },
    ]) {
      const row = createTestTicker("700", "Tencent", {
        exchange: "SMART", currency: "HKD", assetCategory: "STK", broker_contracts: [contract], ...conflict,
      });
      expect(matchesListingChoice(row, choice)).toBe(false);
      expect(() => savedChoice(choice, new Map([["700", row]]), "portfolio", "main", quote))
        .toThrow("Conflicting saved listing");
    }
  });

  test("numeric options, futures and bonds do not join an equity owner by padding", () => {
    const owner = createTestTicker("0700", "Tencent", {
      exchange: "HKEX", currency: "HKD", assetCategory: "EQUITY", portfolios: ["main"],
    });
    for (const assetCategory of ["OPT", "FUT", "BOND"]) {
      const contract = createTestTicker("700", "Contract", { exchange: "HKEX", currency: "HKD", assetCategory });
      const rows = new Map([["0700", owner], ["700", contract]]);
      expect(resolveCollectionTicker(contract, rows, "portfolio", "main")).toBe(contract);
    }
  });

  for (const [input, exchange, currency, expected] of [
    ["0700.HK", "HKEX", "HKD", "0700"],
    ["MKC.V", "NYSE", "USD", "MKC.V"],
  ] as const) {
    test(`ordinary AW and AP still resolve ${input} on ${exchange} as ${expected}`, async () => {
      const { state, workflowDeps, savedWrites } = chineseCollectionHarness(() => undefined);
      const alias = createTestTicker(input, input, { exchange, currency });
      state.tickers.set(input, alias);
      const opened: string[] = [];
      const run = (commandId: "add-watchlist" | "add-portfolio") => executeCollectionCommandAction({
        commandId, selectedTicker: alias, activeCollectionId: commandId === "add-watchlist" ? "w2" : "main",
        activeTickerSymbol: null, getState: () => state, buildWorkflowDeps: () => workflowDeps,
        openAddToPortfolioWorkflow: row => opened.push(row.metadata.ticker),
        pushRoute: () => { throw new Error("Unexpected picker"); },
        openModeRoute: () => {}, notify: () => {}, closeAll: () => {},
      });
      await run("add-portfolio");
      expect(opened).toEqual([expected]);
      expect(savedWrites).toHaveLength(0);
      await run("add-watchlist");
      expect(savedWrites.map(row => row.metadata.ticker)).toEqual([expected]);
      expect(savedWrites[0]?.metadata.watchlists).toEqual(["w2"]);
    });
  }

  const researchAliases = [
    ["0700", "0700.HK", "HKEX", "HKD"],
    ["600519", "600519.SS", "SSE", "CNY"],
    ["000001", "000001.SZ", "SZSE", "CNY"],
    ["VOD", "VOD.L", "LSE", "GBP"],
    ["7203", "7203.T", "JPX", "JPY"],
    ["EDP", "EDP.LS", "LIS", "EUR"],
  ] as const;

  const ordinaryAliases = [
    ...researchAliases,
    ["GARAN", "GARAN.IS", "BIST", "TRY"],
    ["0700", "700.HK", "HKEX", "HKD"],
  ] as const;

  async function ordinaryAP(persistence: AppPersistence | StorageLike, [symbol, alias, exchange, currency]: typeof ordinaryAliases[number]) {
    const repository = () => persistence instanceof AppPersistence
      ? new TickerRepository(persistence.tickers) : new JsonTickerRepository(persistence);
    const other = repository();
    const { state, workflowDeps, pluginRegistry, dispatch } = chineseCollectionHarness(() => "issuer:test");
    state.config.portfolios = [{ id: "main", name: "Main", currency }];
    const saved = createTestTicker(alias, symbol, {
      exchange, currency, assetCategory: "EQUITY", tags: ["keep"], isin: "KYG875721634",
    });
    await other.saveTicker(saved);
    const app = repository();
    const save = app.saveTicker.bind(app);
    const writes = spyOn(app, "saveTicker");
    state.tickers.set(alias, (await app.loadTicker(alias))!);
    const dataProvider = createTestDataProvider({
      search: async () => [{
        providerId: "test", symbol, exchange, currency,
        name: symbol, type: "Common Stock", companyId: "issuer:test",
      }],
      getQuote: async () => createTestQuote({
        symbol, exchangeName: exchange, listingExchangeName: exchange,
        currency, instrumentType: "Common Stock", price: 300, lastUpdated: Date.now(),
      }),
    });
    const effects: string[] = [];
    pluginRegistry.events.on("host:portfolio-ticker-saved", () => effects.push("event"));
    const deps = {
      ...workflowDeps, dataProvider, tickerRepository: app,
      dispatch: (action: AppAction) => { effects.push(action.type); dispatch(action); },
    };
    const actions = createCommandBarCollectionWorkflowActions({
      ...deps, activeCollectionId: "main", activeTickerSymbol: null,
      notify: () => effects.push("notice"), persistConfig: () => effects.push("persist"), setActiveCollection: () => {},
    });
    const routes: (CommandBarRoute | CommandBarWorkflowRoute)[] = [];
    const notices: string[] = [];
    const open = async (target = "main") => {
      await executeCollectionCommandAction({
        commandId: "add-portfolio", rawInput: alias, activeCollectionId: "main", activeTickerSymbol: null,
        explicitTargetId: target,
        getState: () => state, buildWorkflowDeps: () => deps,
        openModeRoute: () => {}, pushRoute: route => routes.push(route),
        notify: body => notices.push(body), closeAll: () => {},
        openAddToPortfolioWorkflow: (ticker, portfolioId) => {
          const form = buildAddToPortfolioFormRoute(ticker, portfolioId, state);
          if (form.kind !== "route") throw new Error("Expected position form");
          routes.push(form.route);
        },
      });
      expect(notices).toEqual([]);
      const route = routes.pop();
      if (route?.kind !== "workflow") throw new Error("Expected position form");
      return route;
    };
    const submit = (route: CommandBarWorkflowRoute) => submitCommandBarWorkflow({
      route, visibleFields: route.fields, activeLayoutIndex: 0, dispatch, pluginRegistry,
      collectionWorkflowActions: actions, extractBrokerWorkflowValues: () => ({}),
      getFieldStringValue: (_, value) => String(value), notify: () => {},
    });
    return { app, other, state, dataProvider, writes, save, effects, open, submit };
  }

  for (const listing of ordinaryAliases) {
    const [symbol, alias, exchange, currency] = listing;
    // .LS is shared by multiple venues and stays on the saved key.
    const destination = alias === "EDP.LS" ? alias : symbol;
    for (const withShares of [true, false]) {
      test(`ordinary AP shortcut submits a saved ${alias} ${withShares ? "with shares" : "with shares blank"}`, async () => {
        const persistence = new AppPersistence(":memory:");
        try {
          const { app, other, state, writes, open, submit } = await ordinaryAP(persistence, listing);
          const original = persistence.tickers.get(alias);
          await open(); // Dismiss the first form without submitting.
          const route = await open();
          expect(writes).not.toHaveBeenCalled();
          expect(await other.loadAllTickers()).toEqual([state.tickers.get(alias)!]);
          expect(route.values).toMatchObject({ ticker: destination, portfolioId: "main" });
          if (withShares) {
            route.values.shares = "6";
            route.values.avgCost = "300";
          } else {
            expect(route.values.shares).toBe("");
            expect(route.values.dateAcquired).toBe("");
            expect(route.values.costFx).toBe("");
          }
          await submit(route);
          const rows = await other.loadAllTickers();
          expect(writes).toHaveBeenCalledTimes(1);
          expect(rows.map(row => row.metadata.ticker).sort()).toEqual([...new Set([destination, alias])].sort());
          if (destination !== alias) {
            expect(persistence.tickers.get(alias)).toBe(original);
            expect(tickerWriteRevision(app, alias)).toBe(0);
          }
          expect((await other.loadTicker(destination))?.metadata).toMatchObject({
            ticker: destination, exchange, currency, tags: destination === alias ? ["keep"] : [], portfolios: ["main"],
            positions: withShares
              ? [expect.objectContaining({ portfolio: "main", shares: 6, avgCost: 300, currency, broker: "manual" })]
              : [],
          });
          expect(tickerWriteRevision(app, destination)).toBe(1);
        } finally {
          persistence.close();
        }
      });
    }
  }

  const concurrentListings = [
    ["0700", "HKEX", "HKD", true],
    ["700:HKEX", "HKEX", "HKD", true],
    ["700.HK", "BJSE", "HKD", true],
    ["80700", "HKEX", "CNY", false],
    ["700", "BJSE", "CNY", false],
  ] as const;

  function competingHolding(symbol: string, exchange: string, currency: string) {
    return createTestTicker(symbol, "Other client", {
      currency, exchange, assetCategory: "EQUITY", portfolios: ["main"], watchlists: ["w1"],
      positions: [{ portfolio: "main", shares: 12, avgCost: 130, currency, broker: "manual" }],
    });
  }

  for (const withShares of [false, true]) {
    for (const [symbol, venue, currency, conflict] of concurrentListings) {
      test(`browser AP ${withShares ? "position" : "membership"} with a late ${symbol} on ${venue}`, async () => {
        const values = new Map<string, string>();
        const storage = {
          getItem: (key: string) => values.get(key) ?? null,
          setItem: (key: string, value: string) => { values.set(key, value); },
          removeItem: (key: string) => { values.delete(key); },
        };
        const { state, other, open, submit, effects, save, writes } = await ordinaryAP(storage, researchAliases[0]);
        state.config.baseCurrency = "USD";
        state.config.portfolios[0]!.currency = "USD";
        const route = await open();
        if (withShares) Object.assign(route.values, { shares: "6", avgCost: "300", currency: "HKD" });
        const rival = competingHolding(symbol, venue, currency);
        const unrelated = createTestTicker("XYZ", "Unrelated", { watchlists: ["w2"] });
        let before: TickerRecord[] = [];
        writes.mockImplementation(async (...args) => {
          await other.saveTicker(unrelated);
          await other.saveTicker(rival);
          before = await new JsonTickerRepository(storage).loadAllTickers();
          return save(...args);
        });
        if (conflict) {
          await expect(submit(route)).rejects.toThrow(/already exists/i);
          expect(await new JsonTickerRepository(storage).loadAllTickers()).toEqual(before);
          expect(state.tickers.has("0700")).toBe(false);
          expect(state.config.portfolios[0]!.currency).toBe("USD");
          expect(effects).toEqual([]);
        } else {
          await submit(route);
          expect((await new JsonTickerRepository(storage).loadTicker("0700"))?.metadata).toMatchObject({
            currency: "HKD", portfolios: ["main"], positions: withShares ? [expect.objectContaining({ shares: 6 })] : [],
          });
          expect(effects).toEqual(["UPDATE_TICKER", ...(withShares ? ["SET_CONFIG", "persist"] : []), "event", "notice"]);
        }
        expect(writes).toHaveBeenCalledTimes(1);
        expect(before).toHaveLength(3);
        const stored = await new JsonTickerRepository(storage).loadAllTickers();
        expect(stored).toEqual(expect.arrayContaining(before));
        expect(stored).toHaveLength(conflict ? 3 : 4);
      });
    }
  }

  describe("ordinary AP waiting for a second SQLite writer", () => {
    afterEach(removeTempDbFiles);

    for (const withShares of [false, true]) {
      for (const [symbol, venue, currency, occupied] of [...concurrentListings, ["", "", "", false] as const]) {
        test(`${withShares ? "position" : "membership"} ${occupied ? "rejects a competing holding" : "publishes once after commit"} ${symbol} ${venue}`, async () => {
          const path = createTempDbPath("portfolio-create");
          const persistence = new AppPersistence(path, { interactive: true });
          const second = new AppPersistence(path);
          try {
            const { state, open, submit, effects, writes } = await ordinaryAP(persistence, researchAliases[0]);
            state.config.baseCurrency = "USD";
            state.config.portfolios[0]!.currency = "USD"; // A successful first position would adopt HKD.
            const route = await open();
            if (withShares) Object.assign(route.values, { shares: "6", avgCost: "300", currency: "HKD" });
            const alias = second.tickers.get("0700.HK");
            const other = new TickerRepository(second.tickers);
            const db = second.database.connection;
            db.exec("BEGIN IMMEDIATE");
            const { access } = persistence.database;
            const write = access.write.bind(access);
            const queued = Promise.withResolvers<boolean>();
            spyOn(access, "write").mockImplementation((...args) => {
              const immediate = write(...args);
              queued.resolve(!immediate);
              return immediate;
            });

            // The final snapshot saw a free key. Hold the lock until the app has queued its write.
            const pending = submit(route);
            expect(await Promise.race([queued.promise, pending])).toBe(true);
            expect(second.tickers.get("0700")).toBeNull();
            if (symbol) await other.saveTicker(competingHolding(symbol, venue, currency));
            db.exec("COMMIT");
            const before = second.tickers.getAll();
            const earlyEffects = [...effects];
            expect(access.flush()).toBe(true);
            if (occupied) {
              await expect(pending).rejects.toThrow(/already exists/i);
              expect(before).toHaveLength(2);
              expect(second.tickers.getAll()).toEqual(before);
              expect(persistence.tickers.getAll()).toEqual(before);
              expect(state.tickers.has("0700")).toBe(false);
              expect(state.config.portfolios[0]!.currency).toBe("USD");
              expect(effects).toEqual([]);
            } else {
              await pending;
              expect(second.tickers.getAll()).toEqual(expect.arrayContaining(before));
              expect(second.tickers.getAll()).toHaveLength(before.length + 1);
              expect((await other.loadTicker("0700"))?.metadata).toMatchObject({
                portfolios: ["main"], currency: "HKD",
                positions: withShares ? [expect.objectContaining({ shares: 6, avgCost: 300, portfolio: "main" })] : [],
              });
              expect(effects).toEqual(["UPDATE_TICKER", ...(withShares ? ["SET_CONFIG", "persist"] : []), "event", "notice"]);
            }
            expect(earlyEffects).toEqual([]);
            expect(writes).toHaveBeenCalledTimes(1);
            expect(second.tickers.get("0700.HK")).toBe(alias);
          } finally {
            second.close();
            persistence.close();
          }
        });
      }
    }

    for (const withShares of [false, true]) {
      test(`${withShares ? "position" : "membership"} rejects a competing holding under an equivalent symbol at write time`, async () => {
        const path = createTempDbPath("portfolio-create-equivalent");
        const persistence = new AppPersistence(path, { interactive: true });
        const second = new AppPersistence(path);
        try {
          const { state, open, submit, effects, writes } = await ordinaryAP(persistence, researchAliases[0]);
          state.config.baseCurrency = "USD";
          state.config.portfolios[0]!.currency = "USD";
          const route = await open();
          if (withShares) Object.assign(route.values, { shares: "6", avgCost: "300", currency: "HKD" });
          const other = new TickerRepository(second.tickers);
          const db = second.database.connection;
          db.exec("BEGIN IMMEDIATE");
          const { access } = persistence.database;
          const write = access.write.bind(access);
          const queued = Promise.withResolvers<boolean>();
          spyOn(access, "write").mockImplementation((...args) => {
            const immediate = write(...args);
            queued.resolve(!immediate);
            return immediate;
          });

          const pending = submit(route);
          expect(await Promise.race([queued.promise, pending])).toBe(true);
          // Another terminal enters the same listing under an equivalent stored symbol while this write waits.
          await other.saveTicker(createTestTicker("700:HKEX", "Other terminal", {
            currency: "HKD", exchange: "HKEX", isin: "KYG875721634", portfolios: ["main"],
            positions: [{ portfolio: "main", shares: 12, avgCost: 130, currency: "HKD", broker: "manual" }],
          }));
          db.exec("COMMIT");
          const equivalent = second.tickers.get("700:HKEX");
          const earlyEffects = [...effects];
          expect(access.flush()).toBe(true);
          await expect(pending).rejects.toThrow(/already exists/i);
          expect(second.tickers.get("0700")).toBeNull();
          expect(second.tickers.get("700:HKEX")).toBe(equivalent);
          expect(second.tickers.get("0700.HK")).toBeTruthy();
          expect(state.tickers.has("0700")).toBe(false);
          expect(state.config.portfolios[0]!.currency).toBe("USD");
          expect(earlyEffects).toEqual([]);
          expect(effects).toEqual([]);
          expect(writes).toHaveBeenCalledTimes(1);
        } finally {
          second.close();
          persistence.close();
        }
      });
    }
  });

  test("ordinary AP keeps the foreign bare row and adds the listing under its venue key", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const { state, other, writes, open, submit } = await ordinaryAP(persistence, researchAliases[0]);
      const foreign = createTestTicker("0700", "Other", { exchange: "BJSE", currency: "CNY" });
      await other.saveTicker(foreign);
      state.tickers.set("0700", foreign);
      state.config.portfolios.push({ id: "other", name: "Other", currency: "HKD" });
      const route = await open("other");
      expect(route.values).toMatchObject({ ticker: "0700:XHKG", portfolioId: "other" });
      expect(writes).not.toHaveBeenCalled();
      await submit(route);
      expect(writes).toHaveBeenCalledTimes(1);
      expect((await other.loadTicker("0700:XHKG"))?.metadata).toMatchObject({
        portfolios: ["other"], exchange: "HKEX", currency: "HKD", positions: [],
      });
      expect((await other.loadTicker("0700"))?.metadata).toMatchObject(foreign.metadata);
      expect(await other.loadTicker("0700.HK")).toEqual(state.tickers.get("0700.HK")!);
    } finally {
      persistence.close();
    }
  });

  for (const change of ["source takes ownership", "destination occupied", "new owner during FX", "issuer", "currency", "venue", "instrument"] as const) {
    test(`ordinary AP leaves a changed research listing untouched: ${change}`, async () => {
      const persistence = new AppPersistence(":memory:");
      try {
        const { state, other, dataProvider, writes, open, submit } = await ordinaryAP(persistence, researchAliases[0]);
        const duringFx = change === "new owner during FX";
        if (duringFx) state.config.portfolios = [{ id: "main", name: "Main", currency: "USD", fixedCurrency: true }];
        const route = await open();
        expect(route.values.ticker).toBe("0700");
        const source = (await other.loadTicker("0700.HK"))!;
        const rival = createTestTicker(duringFx ? "700:HKEX" : "0700", "Other", {
          exchange: "HKEX", currency: "HKD", assetCategory: "EQUITY", portfolios: ["main"],
          positions: [{ portfolio: "main", shares: 12, avgCost: 130, currency: "HKD", broker: "manual" }],
        });
        let before: TickerRecord[] = [];
        if (duringFx) {
          Object.assign(route.values, { shares: "6", avgCost: "300", costFx: "0.13" });
          dataProvider.getExchangeRate = async () => {
            await other.saveTicker(rival);
            before = await other.loadAllTickers();
            return 0.13;
          };
        } else {
          if (change === "source takes ownership") source.metadata.portfolios = ["main"];
          if (change === "issuer") source.metadata.isin = "CNE000000001";
          if (change === "currency") source.metadata.currency = "CNY";
          if (change === "venue") source.metadata.exchange = "BJSE";
          if (change === "instrument") source.metadata.assetCategory = "FUTURE";
          await other.saveTicker(change === "destination occupied" ? rival : source);
          before = await other.loadAllTickers();
        }
        await expect(submit(route)).rejects.toThrow("Could not verify listing");
        expect(writes).not.toHaveBeenCalled();
        expect(before.length).toBe(duringFx || change === "destination occupied" ? 2 : 1);
        expect(await other.loadAllTickers()).toEqual(before);
      } finally {
        persistence.close();
      }
    });
  }

  for (const [symbol, alias, exchange, currency] of researchAliases) {
    test(`a known suffix conflicts with an unmapped primary venue for ${alias}`, () => {
      const row = createTestTicker(alias, symbol, {
        exchange: "SMART", currency, assetCategory: "EQUITY", portfolios: ["main"],
        broker_contracts: [{ brokerId: "ibkr", symbol, exchange: "SMART", primaryExchange: "BJSE", currency, secType: "STK" }],
      });
      const choice = { key: symbol + ":" + exchange, name: symbol, verify: { currency, type: "EQUITY" } };
      const quote = createTestQuote({ symbol, exchangeName: exchange, currency, instrumentType: "EQUITY" });
      expect(() => savedChoice(choice, new Map([[alias, row]]), "portfolio", "main", quote))
        .toThrow("Unknown or ambiguous saved venue");
    });

    for (const commandId of ["add-watchlist", "add-portfolio"] as const) {
      test(`verified ${commandId} keeps the lone unowned ${alias} row through confirmation`, async () => {
        const persistence = new AppPersistence(":memory:");
        try {
          const app = new TickerRepository(persistence.tickers);
          const other = new TickerRepository(persistence.tickers);
          const { state, workflowDeps, pluginRegistry, dispatch } = chineseCollectionHarness(() => "issuer:test");
          const watch = commandId === "add-watchlist";
          const target = watch ? "w2" : "main";
          state.config.portfolios = [{ id: "main", name: "Main", currency }];
          const initial = createTestTicker(alias, symbol, { exchange, currency, assetCategory: "EQUITY", tags: ["keep"] });
          await other.saveTicker(initial);
          const original = persistence.tickers.get(alias);
          state.tickers.set(alias, (await app.loadTicker(alias))!);
          const dataProvider = createTestDataProvider({
            search: async () => [{ providerId: "test", symbol, exchange, currency, type: "EQUITY", name: symbol, companyId: "issuer:test" }],
            getQuote: async () => createTestQuote({ symbol, exchangeName: exchange, currency, instrumentType: "EQUITY" }),
          });
          const deps = { ...workflowDeps, dataProvider, tickerRepository: app };
          const actions = createCommandBarCollectionWorkflowActions({
            ...deps, activeCollectionId: target, activeTickerSymbol: null, notify: () => {},
            persistConfig: () => {}, setActiveCollection: () => {},
          });
          const choice = { key: symbol + ":" + exchange, name: symbol, verify: { currency, type: "EQUITY" } };
          const routes: (CommandBarRoute | CommandBarWorkflowRoute)[] = [];
          const execute: Parameters<typeof activatePickerSelectionAction>[0]["executeCollectionCommand"] =
            (id, rawInput, explicitTargetId, selectedTicker, directMembership, listingKey, resolvedListing) =>
              executeCollectionCommandAction({
                commandId: id, rawInput, explicitTargetId, selectedTicker, directMembership, listingKey, resolvedListing,
                activeCollectionId: target, activeTickerSymbol: null, getState: () => state, buildWorkflowDeps: () => deps,
                openModeRoute: () => {}, notify: () => {}, closeAll: () => {}, pushRoute: route => routes.push(route),
                openAddToPortfolioWorkflow: (row, portfolioId, listing) => {
                  const form = buildAddToPortfolioFormRoute(row, portfolioId, state, listing);
                  if (form.kind !== "route") throw new Error("Expected position form");
                  routes.push(form.route);
                },
              });
          // Dismiss the first confirmation. Reopen and submit through the actual picker or form.
          for (const confirm of [false, true]) {
            await execute(commandId, symbol, undefined, undefined, false, undefined, choice);
            expect(tickerWriteRevision(app, alias)).toBe(0);
            expect(persistence.tickers.get(alias)).toBe(original);
            expect(await other.loadTicker(symbol)).toBeNull();
            const route = routes.pop();
            expect(route?.kind).toBe(watch ? "picker" : "workflow");
            if (watch && route?.kind === "picker") {
              expect(route.payload?.resolvedListing).toMatchObject({ key: choice.key, savedSymbol: alias });
              if (!confirm) continue;
              let pending: Promise<void> | undefined;
              activatePickerSelectionAction({
                route, selectedId: target, pluginRegistry, layout: state.config.layout, collectionWorkflowActions: actions,
                executeCollectionCommand: (...args) => pending = execute(...args), closeAll: () => {},
                persistLayoutChange: () => {}, openInlineConfirm: () => {}, setBaseCurrency: () => false,
              });
              await pending;
            } else if (route?.kind === "workflow") {
              expect(readOpenedListingChoice(route.payloadMeta)).toMatchObject({ key: choice.key, savedSymbol: alias });
              expect(route.values.ticker).toBe(alias);
              if (!confirm) continue;
              route.values.shares = "7";
              route.values.avgCost = "25";
              await submitCommandBarWorkflow({
                route, visibleFields: route.fields, activeLayoutIndex: 0, dispatch, pluginRegistry,
                collectionWorkflowActions: actions, extractBrokerWorkflowValues: () => ({}),
                getFieldStringValue: (_, value) => String(value), notify: () => {},
              });
            }
          }
          expect(tickerWriteRevision(app, alias)).toBe(1);
          expect(tickerWriteRevision(app, symbol)).toBe(0);
          const saved = await other.loadAllTickers();
          expect(saved).toHaveLength(1);
          expect(saved[0]!.metadata).toMatchObject({
            ticker: alias, exchange, currency, tags: ["keep"], watchlists: watch ? [target] : [],
            portfolios: watch ? [] : [target], positions: watch ? [] : [{ portfolio: target, shares: 7, avgCost: 25 }],
          });
          expect([...state.tickers.keys()]).toEqual([alias]);
        } finally {
          persistence.close();
        }
      });
    }
  }

  for (const [symbol, alias, conflict, primaries] of [
    ["0700", "700", "changed owner"],
    ["0700", "700", "ambiguous owners"],
    ["700", "0700", "ambiguous owners"],
    ["0700", "700.HK", "changed owner"],
    ["0700", "700:XHKG", "changed owner"],
    ["00700", "0700:HKEX", "changed owner"],
    ["0700", "80700", "distinct counter"],
    ["0700", "700", "changed owner", ["SEHK"]],
    ["0700", "700", "ambiguous owners", ["XHKG", "SEHK"]],
    ["0700", "700:SMART", "changed owner", ["HKG"]],
    ["0700", "700.HK", "changed owner", ["HKEX"]],
    ["0700", "700", "missing venue", []],
    ["0700", "700", "unknown venue", ["UNKNOWN"]],
    ["0700", "700", "ambiguous venue", ["SEHK", "NYSE"]],
    ["0700", "700.HK", "conflicting suffix", ["NYSE"]],
    ["0700", "700.HK", "conflicting suffix", ["BJSE"]],
    ["0700.HK", "0700", "changed owner"],
    ["0700.HK", "700", "changed owner", ["SEHK"]],
    ["0700", "700", "different venue", ["BJSE"]],
    ["0700", "80700.HK", "distinct counter", ["SEHK"]],
    ["0700", "700:NYSE", "conflicting qualifier", ["SEHK"]],
    ["0700", "80700", "distinct counter", ["SEHK"]],
    ["0700", "700", "different venue", ["NYSE"]],
  ] as const) {
    const route = primaries ? " via SMART " + (primaries.join("/") || "(no primary)") : "";
    test(`AP resolves the full HKEX group after FX: ${symbol} and ${alias}${route}, ${conflict}`, async () => {
      const persistence = new AppPersistence(":memory:");
      try {
        const app = new TickerRepository(persistence.tickers);
        const other = new TickerRepository(persistence.tickers);
        const { state, workflowDeps } = chineseCollectionHarness(() => "issuer:tencent");
        state.config.portfolios = [{ id: "main", name: "Main", currency: "USD", fixedCurrency: true }];
        const hkd = createTestTicker(symbol, "Tencent", {
          exchange: "HKEX", currency: "HKD", assetCategory: "EQUITY", watchlists: ["w1"],
          portfolios: conflict === "ambiguous owners" ? ["main"] : [],
        });
        await other.saveTicker(hkd);
        const opened = (await app.loadTicker(symbol))!;
        state.tickers.set(symbol, opened);
        const currency = conflict === "distinct counter" ? "CNY" : "HKD";
        const added = createTestTicker(alias, "Tencent", {
          exchange: primaries ? "SMART" : "HKEX", currency, assetCategory: "EQUITY", portfolios: ["main"],
          ...(primaries && { broker_contracts: primaries.map(primaryExchange => ({
            brokerId: "ibkr", symbol: alias, exchange: "SMART", primaryExchange, currency, secType: "STK",
          })) }),
          positions: [{ portfolio: "main", shares: 12, avgCost: 130, currency, broker: "manual" }],
        });
        const original = persistence.tickers.get(symbol);
        let concurrent: string | null | undefined;
        const actions = createCommandBarCollectionWorkflowActions({
          ...workflowDeps, tickerRepository: app, activeCollectionId: "main", activeTickerSymbol: null,
          notify: () => {}, persistConfig: () => {}, setActiveCollection: () => {},
          dataProvider: createTestDataProvider({
            search: async () => [{
              symbol: "0700", exchange: "HKEX", currency: "HKD", type: "EQUITY",
              name: "Tencent", companyId: "issuer:tencent", providerId: "test",
            }],
            getQuote: async () => createTestQuote({
              symbol: "0700", exchangeName: "HKEX", currency: "HKD", instrumentType: "EQUITY",
            }),
            getExchangeRate: async () => {
              await other.saveTicker(added);
              concurrent = persistence.tickers.get(alias);
              return 0.13;
            },
          }),
        });
        const submit = actions.setPortfolioPositionFromWorkflow({
          ticker: symbol, portfolioId: "main", shares: "7", avgCost: "25", currency: "HKD", costFx: "0.13",
        }, symbol, opened, {
          key: "0700:HKEX", name: "腾讯控股", savedSymbol: symbol,
          verify: { currency: "HKD", type: "EQUITY", companyId: "issuer:tencent" },
        });
        if (conflict === "distinct counter" || conflict === "different venue") {
          await submit;
          expect(tickerWriteRevision(app, symbol)).toBe(1);
          expect((await other.loadTicker(symbol))?.metadata).toMatchObject({
            currency: "HKD", watchlists: ["w1"], portfolios: ["main"],
            positions: [{ portfolio: "main", shares: 7, avgCost: 25, currency: "HKD" }],
          });
        } else {
          await expect(submit).rejects.toThrow("Could not verify listing");
          expect(tickerWriteRevision(app, symbol)).toBe(0);
          expect(await other.loadTicker(symbol)).toEqual(opened);
          expect(persistence.tickers.get(symbol)).toBe(original);
        }
        expect(concurrent).toBeTruthy();
        expect(persistence.tickers.get(alias)).toBe(concurrent);
        expect(tickerWriteRevision(app, alias)).toBe(0);
        expect((await other.loadTicker(alias))?.metadata).toMatchObject(added.metadata);
      } finally {
        persistence.close();
      }
    });
  }

  test("Chinese AP keeps a 700 holding when 0700 is also saved while 80700 stays separate", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const app = new TickerRepository(persistence.tickers);
      const other = new TickerRepository(persistence.tickers);
      const { state, workflowDeps } = chineseCollectionHarness(() => "issuer:tencent");
      state.config.portfolios = [{ id: "main", name: "Main", currency: "HKD" }];
      state.config.watchlists = [{ id: "w1", name: "One" }];
      const holding = createTestTicker("700", "Tencent", {
        exchange: "HKEX", currency: "HKD", portfolios: ["main"],
        positions: [{ portfolio: "main", shares: 5, avgCost: 300, currency: "HKD", broker: "manual" }],
      });
      const plain = createTestTicker("0700", "Tencent", {
        exchange: "HKEX", currency: "HKD", watchlists: ["w1"],
      });
      await other.saveTicker(holding);
      await other.saveTicker(plain);
      state.tickers.set("700", (await app.loadTicker("700"))!);
      state.tickers.set("0700", (await app.loadTicker("0700"))!);
      const dataProvider = createTestDataProvider({
        search: async (query) => [query.includes("80700")
          ? { providerId: "test", symbol: "80700", exchange: "HKEX", currency: "CNY",
            name: "Tencent RMB", type: "Common Stock", companyId: "issuer:tencent" }
          : { providerId: "test", symbol: "0700", exchange: "HKEX", currency: "HKD",
            name: "Tencent", type: "Common Stock", companyId: "issuer:tencent" }],
        getQuote: async (symbol, exchange) => createTestQuote({
          symbol,
          exchangeName: exchange ?? "HKEX",
          listingExchangeName: "HKEX",
          currency: symbol === "80700" ? "CNY" : "HKD",
          instrumentType: "Common Stock",
          price: 100,
          lastUpdated: Date.now(),
        }),
      });
      const deps = { ...workflowDeps, dataProvider, tickerRepository: app };
      const open = async (key: "0700:HKEX" | "80700:HKEX") => {
        let opened: { ticker: TickerRecord; portfolioId?: string | null; choice?: QuickAddListing } | undefined;
        await executeCollectionCommandAction({
          commandId: "add-portfolio",
          rawInput: key === "80700:HKEX" ? "腾讯控股-R" : "腾讯控股",
          explicitTargetId: "main",
          activeCollectionId: "main",
          activeTickerSymbol: null,
          resolvedListing: {
            key,
            name: key === "80700:HKEX" ? "腾讯控股-R" : "腾讯控股",
            verify: { currency: key === "80700:HKEX" ? "CNY" : "HKD", type: "EQUITY", companyId: "issuer:tencent" },
          },
          getState: () => state,
          buildWorkflowDeps: () => deps,
          openModeRoute: () => {},
          openAddToPortfolioWorkflow: (ticker, portfolioId, choice) => {
            opened = { ticker, portfolioId, choice };
          },
          pushRoute: () => {},
          notify: () => {},
          closeAll: () => {},
        });
        return opened;
      };

      const hkd = await open("0700:HKEX");
      expect(hkd?.ticker.metadata.ticker).toBe("700");
      expect(hkd?.choice?.savedSymbol).toBe("700");
      const hkdForm = buildAddToPortfolioFormRoute(hkd!.ticker, hkd!.portfolioId, state, hkd!.choice);
      if (hkdForm.kind !== "route") throw new Error("Expected HKD add-to-portfolio form");
      expect(hkdForm.route.values).toMatchObject({ shares: "5", avgCost: "300" });

      const rmb = await open("80700:HKEX");
      expect(rmb?.ticker.metadata.ticker).toBe("80700");
      expect(rmb?.ticker.metadata.positions).toEqual([]);
      expect(rmb?.choice?.savedSymbol).toBeUndefined();
      const rmbForm = buildAddToPortfolioFormRoute(rmb!.ticker, rmb!.portfolioId, state, rmb!.choice);
      if (rmbForm.kind !== "route") throw new Error("Expected RMB add-to-portfolio form");
      expect(rmbForm.route.values.shares).toBe("");
      expect(tickerWriteRevision(app, "700")).toBe(0);
      expect(tickerWriteRevision(app, "80700")).toBe(0);
    } finally {
      persistence.close();
    }
  });

  for (const [label, metadata] of [
    ["HKEX", { exchange: "HKEX" }],
    ["empty exchange", { exchange: "" }],
    ["SMART primary HKG", {
      exchange: "SMART",
      broker_contracts: [{
        brokerId: "ibkr", symbol: "0700", exchange: "SMART",
        primaryExchange: "HKG", currency: "HKD", secType: "STK",
      }],
    }],
  ] as const) {
    test(`Chinese AP adds a valid saved 0700.HK (${label}) without creating another listing row`, async () => {
      const persistence = new AppPersistence(":memory:");
      try {
        const app = new TickerRepository(persistence.tickers);
        const other = new TickerRepository(persistence.tickers);
        const { state, workflowDeps } = chineseCollectionHarness(() => "issuer:tencent");
        state.config.portfolios = [{ id: "main", name: "Main", currency: "HKD" }];
        state.config.watchlists = [{ id: "w1", name: "One" }];
        const holding = createTestTicker("0700.HK", "Tencent", {
          ...metadata, currency: "HKD", assetCategory: "EQUITY", watchlists: ["w1"],
        });
        await other.saveTicker(holding);
        state.tickers.set("0700.HK", (await app.loadTicker("0700.HK"))!);
        const dataProvider = createTestDataProvider({
          search: async () => [{
            providerId: "test", symbol: "0700", exchange: "HKEX", currency: "HKD",
            name: "Tencent", type: "Common Stock", companyId: "issuer:tencent",
          }],
          getQuote: async () => createTestQuote({
            symbol: "0700", exchangeName: "HKEX", listingExchangeName: "HKEX",
            currency: "HKD", instrumentType: "Common Stock", price: 300, lastUpdated: Date.now(),
          }),
        });
        const deps = { ...workflowDeps, dataProvider, tickerRepository: app };
        let opened: { ticker: TickerRecord; portfolioId?: string | null; choice?: QuickAddListing } | undefined;
        const notices: string[] = [];
        await executeCollectionCommandAction({
          commandId: "add-portfolio", rawInput: "腾讯控股", explicitTargetId: "main",
          activeCollectionId: "main", activeTickerSymbol: null,
          resolvedListing: {
            key: "0700:HKEX", name: "腾讯控股",
            verify: { currency: "HKD", type: "EQUITY", companyId: "issuer:tencent" },
          },
          getState: () => state, buildWorkflowDeps: () => deps,
          openModeRoute: () => {}, pushRoute: () => {}, closeAll: () => {},
          notify: body => notices.push(body),
          openAddToPortfolioWorkflow: (ticker, portfolioId, choice) => { opened = { ticker, portfolioId, choice }; },
        });
        expect(notices).toEqual([]);
        expect(opened?.ticker.metadata.ticker).toBe("0700.HK");
        expect(opened?.choice?.savedSymbol).toBe("0700.HK");
        const actions = createCommandBarCollectionWorkflowActions({
          ...deps, activeCollectionId: "main", activeTickerSymbol: null,
          notify: () => {}, persistConfig: () => {}, setActiveCollection: () => {},
        });
        await actions.setPortfolioPositionFromWorkflow({
          ticker: "0700.HK", portfolioId: "main", shares: "6", avgCost: "300", currency: "HKD",
        }, "0700.HK", opened!.ticker, opened!.choice);
        const saved = await other.loadTicker("0700.HK");
        expect(saved?.metadata.portfolios).toEqual(["main"]);
        expect(saved?.metadata.positions).toContainEqual(expect.objectContaining({
          portfolio: "main", shares: 6, avgCost: 300, currency: "HKD", broker: "manual",
        }));
        expect(await other.loadTicker("0700")).toBeNull();
        expect(await other.loadTicker("0700:HKEX")).toBeNull();
        expect(tickerWriteRevision(app, "0700.HK")).toBe(1);
      } finally {
        persistence.close();
      }
    });
  }

  for (const exchange of ["HKEX", "SMART"]) {
    test(`Chinese AP stops when a saved 0700.HK ${exchange} holding conflicts with the broker primary exchange`, async () => {
      const persistence = new AppPersistence(":memory:");
      try {
        const app = new TickerRepository(persistence.tickers);
        const other = new TickerRepository(persistence.tickers);
        const { state, workflowDeps } = chineseCollectionHarness(() => "issuer:tencent");
        state.config.portfolios = [
          { id: "broker", name: "Broker", currency: "HKD", brokerId: "ibkr", brokerInstanceId: "ibkr-main" },
          { id: "main", name: "Main", currency: "HKD" },
        ];
        const contract = {
          brokerId: "ibkr", brokerInstanceId: "ibkr-main", symbol: "0700",
          exchange: "SMART", primaryExchange: "NYSE", currency: "HKD", secType: "STK",
        };
        const holding = createTestTicker("0700.HK", "Tencent", {
          exchange, currency: "HKD", assetCategory: "STK", portfolios: ["broker"],
          positions: [{ portfolio: "broker", shares: 5, avgCost: 300, currency: "HKD", broker: "ibkr", brokerInstanceId: "ibkr-main" }],
          broker_contracts: [contract],
        });
        await other.saveTicker(holding);
        state.tickers.set("0700.HK", (await app.loadTicker("0700.HK"))!);
        const deps = { ...workflowDeps, tickerRepository: app, dataProvider: createTestDataProvider({
          search: async () => [{
            providerId: "test", symbol: "0700", exchange: "HKEX", currency: "HKD",
            name: "Tencent", type: "Common Stock", companyId: "issuer:tencent",
          }],
          getQuote: async () => createTestQuote({
            symbol: "0700", exchangeName: "HKEX", listingExchangeName: "HKEX",
            currency: "HKD", instrumentType: "Common Stock", price: 300, lastUpdated: Date.now(),
          }),
        }) };
        let opened = false;
        const notices: string[] = [];
        await executeCollectionCommandAction({
          commandId: "add-portfolio", rawInput: "腾讯控股", explicitTargetId: "main",
          activeCollectionId: "main", activeTickerSymbol: null,
          resolvedListing: {
            key: "0700:HKEX", name: "腾讯控股",
            verify: { currency: "HKD", type: "EQUITY", companyId: "issuer:tencent" },
          },
          getState: () => state, buildWorkflowDeps: () => deps,
          openModeRoute: () => {}, pushRoute: () => {}, closeAll: () => {},
          notify: body => notices.push(body),
          openAddToPortfolioWorkflow: () => { opened = true; },
        });
        expect(opened).toBe(false);
        expect(notices).toEqual(["Could not verify listing · 腾讯控股"]);
        expect(tickerWriteRevision(app, "0700.HK")).toBe(0);
        expect((await other.loadTicker("0700.HK"))?.metadata).toEqual(holding.metadata);
        expect(await other.loadTicker("0700")).toBeNull();
        expect(await other.loadTicker("0700:HKEX")).toBeNull();
      } finally {
        persistence.close();
      }
    });

    test(`saved position confirmation stops when a 0700.HK ${exchange} holding conflicts with the broker primary exchange`, async () => {
      const persistence = new AppPersistence(":memory:");
      try {
        const app = new TickerRepository(persistence.tickers);
        const other = new TickerRepository(persistence.tickers);
        const { state, workflowDeps } = chineseCollectionHarness(() => "issuer:tencent");
        state.config.portfolios = [{ id: "main", name: "Main", currency: "HKD" }];
        const holding = createTestTicker("0700.HK", "Tencent", {
          exchange, currency: "HKD", assetCategory: "STK", portfolios: ["main"],
          positions: [{
            portfolio: "main", shares: 5, avgCost: 300, currency: "HKD",
            broker: "ibkr", brokerInstanceId: "ibkr-main",
          }],
          broker_contracts: [{
            brokerId: "ibkr", brokerInstanceId: "ibkr-main", symbol: "0700",
            exchange: "SMART", primaryExchange: "NYSE", currency: "HKD", secType: "STK",
          }],
        });
        await other.saveTicker(holding);
        state.tickers.set("0700.HK", (await app.loadTicker("0700.HK"))!);
        const actions = createCommandBarCollectionWorkflowActions({
          ...workflowDeps, tickerRepository: app, activeCollectionId: "main", activeTickerSymbol: null,
          notify: () => {}, persistConfig: () => {}, setActiveCollection: () => {},
        });
        await expect(actions.setPortfolioPositionFromWorkflow({
          ticker: "0700.HK", portfolioId: "main", shares: "7", avgCost: "300", currency: "HKD",
        }, "0700.HK", holding)).rejects.toThrow("Could not verify listing");
        expect(tickerWriteRevision(app, "0700.HK")).toBe(0);
        expect((await other.loadTicker("0700.HK"))?.metadata).toEqual(holding.metadata);
      } finally {
        persistence.close();
      }
    });
  }

  for (const savedBeforeOpen of [true, false]) {
    test(`Chinese AP ${savedBeforeOpen ? "reuses an existing" : "recognizes a newly confirmed"} SMART broker holding by its primary exchange`, async () => {
      const persistence = new AppPersistence(":memory:");
      try {
        const app = new TickerRepository(persistence.tickers);
        const other = new TickerRepository(persistence.tickers);
        const { state, workflowDeps } = chineseCollectionHarness(() => "issuer:apple");
        state.config.portfolios = [
          { id: "broker", name: "Broker", currency: "USD", brokerId: "ibkr", brokerInstanceId: "ibkr-main" },
          { id: "main", name: "Main", currency: "USD" },
        ];
        state.config.watchlists = [{ id: "w1", name: "One" }];
        const brokerContract = {
          brokerId: "ibkr", brokerInstanceId: "ibkr-main", conId: 265598,
          symbol: "AAPL", exchange: "SMART", primaryExchange: "NASDAQ",
          currency: "USD", secType: "STK",
        };
        const holding = createTestTicker("AAPL", "Apple", {
          exchange: "SMART", currency: "USD", assetCategory: "STK",
          portfolios: ["broker"],
          positions: [{
            portfolio: "broker", shares: 5, avgCost: 100, currency: "USD",
            broker: "ibkr", brokerInstanceId: "ibkr-main", brokerContractId: 265598,
          }],
          broker_contracts: [brokerContract],
        });
        if (savedBeforeOpen) {
          await other.saveTicker(holding);
          state.tickers.set("AAPL", (await app.loadTicker("AAPL"))!);
        }
        const dataProvider = createTestDataProvider({
          search: async () => [{
            providerId: "test", symbol: "AAPL", exchange: "NASDAQ", currency: "USD",
            name: "Apple", type: "Common Stock", companyId: "issuer:apple",
          }],
          getQuote: async () => nasdaqQuote("AAPL", "Common Stock", 200),
        });
        const deps = { ...workflowDeps, dataProvider, tickerRepository: app };
        let opened: { ticker: TickerRecord; portfolioId?: string | null; choice?: QuickAddListing } | undefined;
        const notices: string[] = [];
        await executeCollectionCommandAction({
          commandId: "add-portfolio", rawInput: "苹果", explicitTargetId: "main",
          activeCollectionId: "main", activeTickerSymbol: null,
          resolvedListing: {
            key: "AAPL:NASDAQ", name: "Apple",
            verify: { currency: "USD", type: "EQUITY", companyId: "issuer:apple" },
          },
          getState: () => state, buildWorkflowDeps: () => deps,
          openModeRoute: () => {}, pushRoute: () => {}, closeAll: () => {},
          notify: body => notices.push(body),
          openAddToPortfolioWorkflow: (ticker, portfolioId, choice) => { opened = { ticker, portfolioId, choice }; },
        });
        expect(notices).toEqual([]);
        expect(opened?.portfolioId).toBe("main");
        expect(opened?.ticker.metadata.ticker).toBe("AAPL");
        if (!savedBeforeOpen) {
          // Another client saves the broker-linked holding before the form confirms.
          await other.saveTicker(holding);
        } else {
          expect(opened?.ticker.metadata).toMatchObject({
            exchange: "SMART", portfolios: ["broker"], positions: holding.metadata.positions,
            broker_contracts: [brokerContract],
          });
        }
        const actions = createCommandBarCollectionWorkflowActions({
          ...deps, activeCollectionId: "main", activeTickerSymbol: null,
          notify: () => {}, persistConfig: () => {}, setActiveCollection: () => {},
        });
        await actions.setPortfolioPositionFromWorkflow({
          ticker: opened!.ticker.metadata.ticker, portfolioId: "main",
          shares: "6", avgCost: "101", currency: "USD",
        }, opened!.ticker.metadata.ticker, opened!.ticker, opened!.choice);
        const saved = await other.loadTicker("AAPL");
        expect(saved?.metadata.exchange).toBe("SMART");
        expect(saved?.metadata.broker_contracts).toEqual([brokerContract]);
        expect(saved?.metadata.portfolios).toEqual(["broker", "main"]);
        expect(saved?.metadata.positions).toHaveLength(2);
        expect(saved?.metadata.positions).toContainEqual(holding.metadata.positions[0]);
        expect(saved?.metadata.positions).toContainEqual(expect.objectContaining({
          portfolio: "main", shares: 6, avgCost: 101, currency: "USD", broker: "manual",
        }));
        expect(await other.loadTicker("AAPL:NASDAQ")).toBeNull();
        expect(tickerWriteRevision(app, "AAPL")).toBe(1);
      } finally {
        persistence.close();
      }
    });
  }

  for (const conflict of ["changed owner", "ambiguous owners", "new alias", "occupied key"] as const) {
    test(`AP rechecks durable listing ownership after FX: ${conflict}`, async () => {
      const persistence = new AppPersistence(":memory:");
      try {
        const app = new TickerRepository(persistence.tickers);
        const other = new TickerRepository(persistence.tickers);
        const { state, workflowDeps } = chineseCollectionHarness(() => "issuer:moutai");
        state.config.portfolios = [{ id: "main", name: "Main", currency: "USD", fixedCurrency: true }];
        const symbol = "600519";
        const alias = "600519:SSE";
        const row = createTestTicker(symbol, "贵州茅台", {
          exchange: "SSE", currency: "CNY", isin: "CNE0000018R8", portfolios: conflict === "ambiguous owners" ? ["main"] : [],
        });
        const saved = conflict === "changed owner" || conflict === "ambiguous owners";
        if (saved) await other.saveTicker(row);
        const opened = (await app.loadTicker(symbol)) ?? row;
        if (saved) state.tickers.set(symbol, opened);
        const key = conflict === "occupied key" ? symbol : alias;
        const added = createTestTicker(key, "贵州茅台", {
          ...row.metadata, ticker: key, exchange: conflict === "occupied key" ? "SZSE" : "SSE", portfolios: ["main"],
          positions: [{ portfolio: "main", shares: 12, avgCost: 130, currency: "CNY", broker: "manual" }],
        });
        workflowDeps.dataProvider.getExchangeRate = async () => {
          await other.saveTicker(added);
          return 0.14;
        };
        const actions = createCommandBarCollectionWorkflowActions({
          ...workflowDeps, tickerRepository: app, activeCollectionId: "main", activeTickerSymbol: null,
          notify: () => {}, persistConfig: () => {}, setActiveCollection: () => {},
        });
        await expect(actions.setPortfolioPositionFromWorkflow({
          ticker: symbol, portfolioId: "main", shares: "7", avgCost: "25", currency: "CNY", costFx: "0.14",
        }, symbol, opened, {
          key: alias, name: "贵州茅台", savedSymbol: saved ? symbol : undefined, verify: { currency: "CNY", type: "EQUITY", isin: row.metadata.isin },
        })).rejects.toThrow("Could not verify listing");
        expect(tickerWriteRevision(app, symbol)).toBe(0);
        expect(tickerWriteRevision(app, alias)).toBe(0);
        expect((await other.loadTicker(key))?.metadata).toMatchObject(added.metadata);
        if (key !== symbol) expect(await other.loadTicker(symbol)).toEqual(saved ? opened : null);
      } finally {
        persistence.close();
      }
    });
  }

  test("Chinese portfolio position confirmation stops when the exchange-qualified alias already exists at submit", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const app = new TickerRepository(persistence.tickers);
      const other = new TickerRepository(persistence.tickers);
      const { state, workflowDeps, dispatch, pluginRegistry } = chineseCollectionHarness(() => "issuer:moutai");
      const deps = { ...workflowDeps, tickerRepository: app };
      let opened: { ticker: TickerRecord; portfolioId?: string | null; choice?: QuickAddListing } | undefined;
      await executeCollectionCommandAction({
        commandId: "add-portfolio",
        rawInput: "贵州茅台",
        explicitTargetId: "main",
        activeCollectionId: "main",
        activeTickerSymbol: null,
        resolvedListing: {
          key: "600519:SSE", name: "贵州茅台",
          verify: { currency: "CNY", type: "EQUITY" },
        },
        getState: () => state,
        buildWorkflowDeps: () => deps,
        openModeRoute: () => {},
        openAddToPortfolioWorkflow: (ticker, portfolioId, choice) => {
          opened = { ticker, portfolioId, choice };
        },
        pushRoute: () => {},
        notify: () => {},
        closeAll: () => {},
      });
      expect(opened?.ticker.metadata.ticker).toBe("600519");
      expect(opened?.choice?.savedSymbol).toBeUndefined();
      const form = buildAddToPortfolioFormRoute(opened!.ticker, opened!.portfolioId, state, opened!.choice);
      if (form.kind !== "route") throw new Error("Expected add-to-portfolio form");
      form.route.values.shares = "7";
      form.route.values.avgCost = "120";

      await other.saveTicker(createTestTicker("600519:SSE", "贵州茅台", {
        exchange: "SSE", currency: "CNY", isin: "CNE0000018R8",
        watchlists: ["w1"], tags: ["other-terminal"],
      }));
      const before = (await other.loadTicker("600519:SSE"))!.metadata;
      const actions = createCommandBarCollectionWorkflowActions({
        activeCollectionId: "main", activeTickerSymbol: null, ...deps,
        isFormOpen: () => true,
        notify: () => {}, persistConfig: () => {}, setActiveCollection: () => {},
      });
      const submit = () => submitCommandBarWorkflow({
        route: form.route,
        visibleFields: form.route.fields,
        activeLayoutIndex: 0,
        dispatch,
        pluginRegistry,
        collectionWorkflowActions: actions,
        extractBrokerWorkflowValues: () => ({}),
        getFieldStringValue: (_, value) => String(value),
        notify: () => {},
      });
      await expect(submit()).rejects.toThrow("Could not verify listing");
      expect(await other.loadTicker("600519")).toBeNull();
      expect((await other.loadTicker("600519:SSE"))!.metadata).toEqual(before);
      expect(state.tickers.size).toBe(0);
      expect(tickerWriteRevision(app, "600519")).toBe(0);
      expect(tickerWriteRevision(app, "600519:SSE")).toBe(0);
    } finally {
      persistence.close();
    }
  });

  for (const action of ["AW", "AP membership", "AP position"] as const) {
    test.each(["600519", "600519:SSE"])(`staged Chinese ${action} cannot duplicate or replace a late %s holding`, async symbol => {
      const persistence = new AppPersistence(":memory:");
      try {
        const app = new TickerRepository(persistence.tickers);
        const other = new TickerRepository(persistence.tickers);
        const { state, workflowDeps, pluginRegistry } = chineseCollectionHarness(() => "issuer:moutai");
        const effects: string[] = [];
        pluginRegistry.events.on("host:portfolio-ticker-saved", () => effects.push("event"));
        pluginRegistry.events.on("ticker:added", () => effects.push("added"));
        const deps = { ...workflowDeps, tickerRepository: app, dispatch: (event: AppAction) => { effects.push(event.type); } };
        const notify = () => { effects.push("notice"); };
        const choice = { key: "600519:SSE", name: "贵州茅台", verify: { currency: "CNY", type: "EQUITY" } };
        const opened = createTestTicker("600519", choice.name, { exchange: "SSE", currency: "CNY", assetCategory: "EQUITY" });
        const holding = createTestTicker(symbol, choice.name, {
          ...opened.metadata, ticker: symbol, portfolios: ["main"], watchlists: ["w1"],
          positions: [{ portfolio: "main", shares: 12, avgCost: 130, currency: "CNY", broker: "manual" }],
        });
        const save = app.saveTicker.bind(app);
        spyOn(app, "saveTicker").mockImplementation(async (...args) => {
          await other.saveTicker(holding);
          return save(...args);
        });
        const actions = createCommandBarCollectionWorkflowActions({
          ...deps, activeCollectionId: "main", activeTickerSymbol: null, notify,
          persistConfig: () => { effects.push("config"); }, setActiveCollection: () => {},
        });
        const values = { ticker: "600519", portfolioId: "main", shares: "7", avgCost: "25", currency: "CNY" };
        const submit = action === "AW" ? executeCollectionCommandAction({
          commandId: "add-watchlist", explicitTargetId: "w2", resolvedListing: choice,
          getState: () => state, buildWorkflowDeps: () => deps, activeCollectionId: "w2", activeTickerSymbol: null,
          openModeRoute: () => {}, pushRoute: () => {}, openAddToPortfolioWorkflow: () => {}, closeAll: () => {}, notify,
        }) : action === "AP position" ? actions.setPortfolioPositionFromWorkflow(values, "600519", opened, choice)
          : actions.addTickerMembershipFromWorkflow(values, "600519", opened, choice);
        await expect(submit).rejects.toThrow(/already exists/i);
        expect(await other.loadAllTickers()).toMatchObject([holding]);
        expect(effects).toEqual([]);
      } finally {
        persistence.close();
      }
    });

    test(`${action} changes only the confirmed target on the latest durable listing`, async () => {
      const persistence = new AppPersistence(":memory:");
      try {
        const app = new TickerRepository(persistence.tickers);
        const other = new TickerRepository(persistence.tickers);
        const { state, workflowDeps } = chineseCollectionHarness(() => "issuer:moutai");
        state.config.watchlists.push({ id: "w3", name: "Three" });
        if (action === "AP position") state.config.portfolios[0] = { id: "main", name: "Main", currency: "USD", fixedCurrency: true };
        state.config.portfolios.push({ id: "other", name: "Other", currency: "CNY" });
        const deps = { ...workflowDeps, tickerRepository: app };
        const symbol = "600519";
        // The stale copy can still show a target that another client has since removed.
        const initial = createTestTicker(symbol, "贵州茅台", {
          exchange: "SSE", currency: "CNY", assetCategory: "EQUITY",
          watchlists: action === "AW" ? ["w2"] : [], portfolios: action === "AP membership" ? ["main"] : [],
        });
        await other.saveTicker(initial);
        const live = (await app.loadTicker(symbol))!;
        state.tickers.set(symbol, live);
        // A second client saves an ISIN and another holding before the terminal catches up.
        const durable = createTestTicker(symbol, "贵州茅台", {
          ...initial.metadata, isin: "CNE0000018R8", watchlists: ["w1"], portfolios: ["other"],
          positions: [{ portfolio: "other", shares: 12, avgCost: 130, currency: "CNY", broker: "manual" }],
          tags: ["keep"], custom: { note: "saved" },
        });
        await other.saveTicker(durable);
        let picked: QuickAddListing | undefined;
        let opened: TickerRecord | undefined;
        const run = (resolvedListing: QuickAddListing, explicitTargetId?: string) => executeCollectionCommandAction({
          commandId: action === "AW" ? "add-watchlist" : "add-portfolio",
          resolvedListing, explicitTargetId, activeCollectionId: null, activeTickerSymbol: null,
          getState: () => state, buildWorkflowDeps: () => deps, notify: () => {}, closeAll: () => {}, openModeRoute: () => {},
          openAddToPortfolioWorkflow: (ticker, _id, listing) => { opened = ticker; picked = listing; },
          pushRoute: route => {
            if (route.kind === "picker") picked = route.payload?.resolvedListing as QuickAddListing;
          },
        });
        await run({ key: "600519:SSE", name: "贵州茅台", verify: { currency: "CNY", type: "EQUITY" } },
          action === "AW" ? undefined : "main");
        if (!picked) throw new Error("Expected confirmation");
        expect(tickerWriteRevision(app, symbol)).toBe(0);
        const actions = createCommandBarCollectionWorkflowActions({
          ...deps, activeCollectionId: null, activeTickerSymbol: null,
          notify: () => {}, persistConfig: () => {}, setActiveCollection: () => {},
        });
        const values = {
          ticker: symbol, portfolioId: "main", shares: "7", avgCost: "25", currency: "CNY",
          costFx: action === "AP position" ? "0.14" : "",
        };
        const submit = () => action === "AW" ? run(picked!, "w2")
          : action === "AP position" ? actions.setPortfolioPositionFromWorkflow(values, symbol, opened, picked)
          : actions.addTickerMembershipFromWorkflow(values, symbol, opened, picked);

        // A missing owner must not be re-created from the terminal's stale copy.
        await other.deleteTicker(symbol);
        if (action === "AW") await submit();
        else await expect(submit()).rejects.toThrow("Could not verify listing");
        expect(tickerWriteRevision(app, symbol)).toBe(0);
        expect(await other.loadTicker(symbol)).toBeNull();

        if (action === "AP position") {
          // A position that arrived after opening was never shown for replacement.
          await other.saveTicker({ metadata: {
            ...durable.metadata, portfolios: ["other", "main"],
            positions: [...durable.metadata.positions, { portfolio: "main", shares: 9, avgCost: 30, currency: "CNY", broker: "manual" }],
          } });
          await expect(submit()).rejects.toThrow("Could not verify listing");
          expect(tickerWriteRevision(app, symbol)).toBe(0);
          expect((await other.loadTicker(symbol))?.metadata.positions[1]?.shares).toBe(9);
        }

        // A newer unrelated edit made while the picker or form is open must also survive.
        await other.saveTicker({ metadata: { ...durable.metadata, watchlists: ["w1", "w3"], sector: "updated" } });
        const before = (await other.loadTicker(symbol))!.metadata;
        if (action === "AP position") {
          // A background read during cost FX can advance the save baseline again.
          deps.dataProvider.getExchangeRate = async () => {
            await other.saveTicker({ metadata: { ...before, industry: "updated during FX" } });
            await app.loadTicker(symbol);
            return 0.14;
          };
        }
        expect(live.metadata.isin).toBeUndefined();
        expect(state.tickers.get(symbol)).toBe(live);
        await submit();
        expect(tickerWriteRevision(app, symbol)).toBe(1);
        const after = (await other.loadTicker(symbol))!.metadata;
        expect(after).toEqual({
          ...before,
          ...(action === "AP position" ? { industry: "updated during FX" } : {}),
          watchlists: action === "AW" ? ["w1", "w3", "w2"] : before.watchlists,
          portfolios: action === "AW" ? before.portfolios : ["other", "main"],
          positions: action === "AP position"
            ? [...before.positions, expect.objectContaining({ portfolio: "main", shares: 7, avgCost: 25 })]
            : before.positions,
        });
        expect(state.tickers.get(symbol)?.metadata.isin).toBe(before.isin);
      } finally {
        persistence.close();
      }
    });
  }

  describe("confirmed edits waiting for another writer", () => {
    afterEach(removeTempDbFiles);

    for (const backend of ["SQLite", "browser"] as const) {
      for (const action of ["AW", "AP membership", "AP position", "position form"] as const) {
        const position = action === "AP position" || action === "position form";
        const positionForm = action === "position form";
        const watch = action === "AW";
        const changes = ["deleted", "replacement", "alias owner", "membership", "unrelated",
          ...(position ? ["lots", "lots with IDs", "lot ID only", "first position taken"] : []),
          ...(positionForm ? ["blank venue lot", "broker primary changed", "option replaced", "option unrelated"] : [])];
        test.each(changes)(`${backend} ${action} rechecks %s at the write`, async change => {
          const values = new Map<string, string>();
          const storage: StorageLike = {
            getItem: key => values.get(key) ?? null,
            setItem: (key, value) => { values.set(key, value); },
            removeItem: key => { values.delete(key); },
          };
          const path = backend === "SQLite" ? createTempDbPath("confirmed-edit") : null;
          const first = path ? new AppPersistence(path, { interactive: true }) : null;
          const second = path ? new AppPersistence(path) : null;
          const previousLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
          try {
            const app = first ? new TickerRepository(first.tickers) : new JsonTickerRepository(storage);
            const other = second ? new TickerRepository(second.tickers) : new JsonTickerRepository(storage);
            const symbol = "600519";
            const { state, workflowDeps, pluginRegistry, dispatch } = chineseCollectionHarness(() => "issuer:moutai");
            const effects: string[] = [];
            const lot = {
              portfolio: "main", broker: "manual", shares: 3, avgCost: 50, currency: "CNY",
              ...(change === "lots" ? {} : { id: "original" }),
            };
            const firstPosition = change === "first position taken";
            if (firstPosition) state.config.portfolios[0]!.currency = "USD";
            const initial = createTestTicker(symbol, "贵州茅台", {
              exchange: "SSE", currency: "CNY", assetCategory: "EQUITY", isin: "CNE0000018R8",
              portfolios: position ? ["main"] : [], positions: position && !firstPosition ? [lot] : [], watchlists: ["w1"],
            });
            if (change === "blank venue lot" || change === "broker primary changed") initial.metadata.exchange = "";
            if (change === "broker primary changed" || change.startsWith("option")) {
              const option = change.startsWith("option");
              initial.metadata.assetCategory = option ? "OPT" : "STK";
              initial.metadata.broker_contracts = [{
                brokerId: "test", conId: 123, symbol, secType: option ? "OPT" : "STK", primaryExchange: "SSE",
                ...(option ? { lastTradeDateOrContractMonth: "20261218", strike: 50, right: "C" as const } : {}),
              }];
            }
            await other.saveTicker(initial);
            const opened = (await app.loadTicker(symbol))!;
            state.tickers.set(symbol, opened);
            const config = structuredClone(state.config);
            const deps = { ...workflowDeps, tickerRepository: app, dispatch: (event: AppAction) => {
              effects.push(event.type);
              dispatch(event);
            } };
            const notify = () => { effects.push("notice"); };
            pluginRegistry.events.on("host:portfolio-ticker-saved", () => effects.push("event"));
            pluginRegistry.events.on("ticker:added", () => effects.push("added"));
            const actions = createCommandBarCollectionWorkflowActions({
              ...deps, activeCollectionId: "main", activeTickerSymbol: null, notify,
              persistConfig: () => { effects.push("config"); }, setActiveCollection: () => {},
            });
            const choice = { key: "600519:SSE", name: initial.metadata.name, savedSymbol: symbol,
              verify: { currency: "CNY", type: "EQUITY", isin: initial.metadata.isin } };
            const form = { ticker: symbol, portfolioId: "main", shares: "7", avgCost: "25", currency: "CNY" };
            const waiting = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();
            if (first && second) {
              second.database.connection.exec("BEGIN IMMEDIATE");
              const access = first.database.access;
              const write = access.write.bind(access);
              spyOn(access, "write").mockImplementation((...args) => {
                const immediate = write(...args);
                if (!immediate) waiting.resolve();
                return immediate;
              });
            } else {
              // Hold the browser's write callback until the competing tab has committed.
              Object.defineProperty(navigator, "locks", { configurable: true, value: {
                request: async (_key: string, write: () => unknown) => {
                  Reflect.deleteProperty(navigator, "locks");
                  waiting.resolve();
                  await release.promise;
                  return write();
                },
              } });
            }
            const route = positionForm
              ? buildSetPortfolioPositionRoute(state.config, { activeCollectionId: "main", activeTicker: opened })!
              : null;
            if (route) {
              expect(readOpenedListingTicker(route.payloadMeta)).toEqual(opened);
              route.values.shares = "7";
              route.values.avgCost = "25";
              route.values.currency = "CNY";
            }
            const pending = route ? submitCommandBarWorkflow({
              route, visibleFields: route.fields, activeLayoutIndex: 0, dispatch: deps.dispatch,
              pluginRegistry, collectionWorkflowActions: actions, extractBrokerWorkflowValues: () => ({}),
              getFieldStringValue: (_field, value) => String(value ?? ""), notify,
            }) : watch ? executeCollectionCommandAction({
              commandId: "add-watchlist", explicitTargetId: "w2", resolvedListing: choice,
              getState: deps.getState, buildWorkflowDeps: () => deps, activeCollectionId: "w2", activeTickerSymbol: null,
              openModeRoute: () => {}, pushRoute: () => {}, openAddToPortfolioWorkflow: () => {}, closeAll: () => {}, notify,
            }) : position ? actions.setPortfolioPositionFromWorkflow(form, symbol, opened, choice)
              : actions.addTickerMembershipFromWorkflow(form, symbol, opened, choice);
            let settled = false;
            const outcome = pending.then(() => null, error => error).finally(() => { settled = true; });
            await Promise.race([waiting.promise, outcome]);
            await new Promise<void>(resolve => setImmediate(resolve));
            const early = { settled, effects: [...effects] };
            const updated = structuredClone(initial);
            const row = updated.metadata;
            if (change === "replacement") row.isin = "CNE000009999";
            if (change === "membership") {
              if (watch) row.watchlists.push("w2");
              else row.portfolios = position ? [] : ["main"];
            }
            if (firstPosition) row.positions.push(lot);
            if (change.startsWith("lots") || change === "blank venue lot") row.positions[0]!.shares = 91;
            if (change === "broker primary changed") row.broker_contracts![0]!.primaryExchange = "SZSE";
            if (change === "option replaced") row.broker_contracts![0]!.conId = 456;
            if (change === "lot ID only") Object.assign(row.positions[0]!, { id: "replacement" });
            if (change.endsWith("unrelated")) {
              row.tags.push("keep");
              row.watchlists.push("other");
              row.portfolios.push("another");
              row.positions.push({ ...lot, portfolio: "another", shares: 99 });
            }
            if (change === "deleted") await other.deleteTicker(symbol);
            else if (change === "alias owner") await other.saveTicker(createTestTicker("600519:SSE", row.name, {
              ...row, ticker: "600519:SSE", watchlists: ["w2"], portfolios: ["main"],
            }));
            else await other.saveTicker(updated);
            second?.database.connection.exec("COMMIT");
            const persisted = () => second ? second.tickers.getAll() : [...values];
            const before = persisted();
            release.resolve();
            if (first) expect(first.database.access.flush()).toBe(true);
            const error = await outcome;
            expect(early).toEqual({ settled: false, effects: [] });
            expect(state.config).toEqual(config);
            if (!change.endsWith("unrelated")) {
              expect(error).toBeInstanceOf(Error);
              expect(error.message).toContain("changed");
              expect(persisted()).toEqual(before);
              expect(state.tickers.get(symbol)).toBe(opened);
              expect(effects).toEqual([]);
            } else {
              expect(error).toBeNull();
              const stored = (await other.loadTicker(symbol))!;
              expect(state.tickers.get(symbol)).toEqual(stored);
              expect(stored.metadata).toMatchObject({
                tags: ["keep"], watchlists: watch ? ["w1", "other", "w2"] : ["w1", "other"],
                portfolios: watch ? ["another"] : position ? ["main", "another"] : ["another", "main"],
                positions: [expect.objectContaining({ portfolio: "another", shares: 99 }),
                  ...(position ? [expect.objectContaining({ portfolio: "main", shares: 7 })] : [])],
              });
              expect(effects).toEqual(watch ? ["UPDATE_TICKER", "notice"] : ["UPDATE_TICKER", "event", "notice"]);
            }
          } finally {
            if (backend === "browser") {
              if (previousLocks) Object.defineProperty(navigator, "locks", previousLocks);
              else Reflect.deleteProperty(navigator, "locks");
            }
            second?.close();
            first?.close();
          }
        });
      }
    }

    for (const backend of ["SQLite", "browser"] as const) {
      test.each([
        "unchanged", "dated", "unrelated", "deleted", "deleted and dropped", "blank venue", "broker primary",
        "option", "replaced option", "replaced definition", "retarget portfolio", "retarget ticker", "stale retarget", "stale ticker", "staged create", "stale staged create",
      ])(`${backend} ordinary position submit handles %s`, async scenario => {
        const values = new Map<string, string>();
        const storage: StorageLike = {
          getItem: key => values.get(key) ?? null,
          setItem: (key, value) => { values.set(key, value); },
          removeItem: key => { values.delete(key); },
        };
        const path = backend === "SQLite" ? createTempDbPath("ordinary-position") : null;
        const first = path ? new AppPersistence(path) : null;
        const second = path ? new AppPersistence(path) : null;
        try {
          const app = first ? new TickerRepository(first.tickers) : new JsonTickerRepository(storage);
          const other = second ? new TickerRepository(second.tickers) : new JsonTickerRepository(storage);
          const { state, workflowDeps, pluginRegistry, dispatch } = chineseCollectionHarness(() => "issuer:test");
          state.config.portfolios = [{ id: "main", name: "Main", currency: "USD" }, { id: "other", name: "Other", currency: "USD" }];
          const option = scenario.includes("option") || scenario === "replaced definition";
          const symbol = option ? "AAPL261218C00300000" : "AAPL";
          const contract = {
            brokerId: "test", symbol: "AAPL", primaryExchange: "NASDAQ", exchange: "SMART", currency: "USD",
            ...(scenario === "replaced definition" ? {} : { conId: 123 }),
            ...(option ? { secType: "OPT", right: "C" as const, strike: 300, lastTradeDateOrContractMonth: "20261218" } : { secType: "STK" }),
          };
          // The in-memory row created by a previous form need not have hydration's property order.
          const lot = { portfolio: "main", shares: 3, avgCost: 25, currency: "USD", broker: "manual",
            ...(scenario === "dated" ? { dateAcquired: "2024-01-02" } : {}) };
          const initial = createTestTicker(symbol, "Apple", {
            exchange: ["blank venue", "broker primary"].includes(scenario) ? "" : option ? "OPR" : "NASDAQ",
            assetCategory: option ? "OPT" : "EQUITY",
            broker_contracts: option || scenario === "broker primary" ? [contract] : [],
            portfolios: ["main", "other"], positions: [lot, { ...lot, portfolio: "other", shares: 6 }],
          });
          let route: CommandBarWorkflowRoute;
          if (scenario.endsWith("staged create")) {
            const staged = buildAddToPortfolioFormRoute(createTestTicker(symbol, "Apple", { assetCategory: "EQUITY" }), "main", state);
            if (staged.kind !== "route" || staged.route.kind !== "workflow") throw new Error("Missing staged form");
            route = staged.route;
            route.values.avgCost = "25";
            if (scenario === "stale staged create") await other.saveTicker(initial);
          } else {
            await other.saveTicker(initial);
            state.tickers.set(symbol, initial);
            route = buildSetPortfolioPositionRoute(state.config, { activeCollectionId: "main", activeTicker: initial })!;
          }
          const effects: string[] = [];
          const record = (event: AppAction) => { effects.push(event.type); dispatch(event); };
          const notify = () => { effects.push("notice"); };
          pluginRegistry.events.on("host:portfolio-ticker-saved", () => effects.push("event"));
          pluginRegistry.events.on("ticker:added", () => effects.push("added"));
          // A valid search and quote must never turn a deletion into a new holding.
          const dataProvider = createTestDataProvider({
            search: async () => [{ providerId: "test", symbol, name: "Apple", exchange: "NASDAQ", type: "EQUITY", currency: "USD" }],
            getQuote: async () => nasdaqQuote(symbol),
          });
          const actions = createCommandBarCollectionWorkflowActions({
            ...workflowDeps, dataProvider, activeCollectionId: "main", activeTickerSymbol: symbol, tickerRepository: app,
            dispatch: record, notify, persistConfig: () => { effects.push("config"); }, setActiveCollection: () => {},
          });
          const retarget = scenario === "retarget ticker" || scenario === "stale ticker";
          if (retarget) {
            const target = createTestTicker("MSFT", "Microsoft", { portfolios: ["main"], positions: [lot] });
            await other.saveTicker(target);
            state.tickers.set("MSFT", target);
            route = applyFormValue(route, "ticker", "MSFT");
            if (scenario === "stale ticker") {
              await other.saveTicker({ metadata: { ...target.metadata, positions: [{ ...lot, shares: 91 }] } });
            }
          }
          if (scenario === "retarget portfolio" || scenario === "stale retarget") route.values.portfolioId = "other";
          if (scenario !== "unchanged") route.values.shares = "8";
          const updated = structuredClone(initial);
          if (scenario.startsWith("deleted")) {
            await other.deleteTicker(symbol);
            if (scenario === "deleted and dropped") state.tickers.delete(symbol);
          } else if (scenario === "unrelated" || scenario === "stale retarget") {
            updated.metadata.positions[1]!.shares = 90;
            updated.metadata.tags.push("keep");
            await other.saveTicker(updated);
            state.tickers.set(symbol, updated);
          } else if (scenario.startsWith("replaced")) {
            if (scenario === "replaced option") updated.metadata.broker_contracts![0]!.conId = 456;
            else updated.metadata.broker_contracts![0]!.strike = 310;
            await other.saveTicker(updated);
          }
          const persisted = () => second ? second.tickers.getAll() : [...values];
          const before = persisted();
          const submit = submitCommandBarWorkflow({
            route, visibleFields: route.fields, activeLayoutIndex: 0, dispatch: record,
            pluginRegistry, collectionWorkflowActions: actions, extractBrokerWorkflowValues: () => ({}),
            getFieldStringValue: (_field, value) => String(value ?? ""), notify,
          });
          if (scenario.startsWith("deleted") || scenario.startsWith("replaced") || scenario.startsWith("stale")) {
            await expect(submit).rejects.toThrow(/changed/i);
            expect(persisted()).toEqual(before);
            expect(effects).toEqual([]);
          } else {
            await submit;
            const key = retarget ? "MSFT" : symbol;
            const saved = (await other.loadTicker(key))!;
            if (scenario === "staged create") {
              expect(saved.metadata.positions).toMatchObject([{ portfolio: "main", shares: 8, avgCost: 25 }]);
              expect(effects).toEqual(["UPDATE_TICKER", "event", "notice"]);
              return;
            }
            expect(state.tickers.get(key)).toEqual(saved);
            expect(saved.metadata.positions.find(row => row.portfolio === "main")).toMatchObject({
              shares: ["unchanged", "retarget portfolio"].includes(scenario) ? 3 : 8,
              ...(scenario === "dated" ? { dateAcquired: "2024-01-02" } : {}),
            });
            if (retarget) expect((await other.loadTicker(symbol))?.metadata.positions[0]?.shares).toBe(3);
            else expect(saved.metadata.positions.find(row => row.portfolio === "other")?.shares)
              .toBe(scenario === "unrelated" ? 90 : scenario === "retarget portfolio" ? 8 : 6);
            if (option) expect(saved.metadata.broker_contracts).toEqual([contract]);
            if (scenario === "unrelated") expect(saved.metadata.tags).toEqual(["keep"]);
            expect(effects).toEqual(["UPDATE_TICKER", "event", "notice"]);
          }
        } finally {
          second?.close();
          first?.close();
        }
      });
    }

    test("the position form conflicts when its holding changed after the form opened", async () => {
      const path = createTempDbPath("position-form-opened");
      const first = new AppPersistence(path, { interactive: true });
      const second = new AppPersistence(path);
      try {
        const app = new TickerRepository(first.tickers);
        const other = new TickerRepository(second.tickers);
        const initial = createTestTicker("AAPL", "Apple", {
          portfolios: ["main"],
          positions: [{ portfolio: "main", shares: 10, avgCost: 100, currency: "USD", broker: "manual" }],
        });
        await other.saveTicker(initial);
        const opened = (await app.loadTicker("AAPL"))!;
        const config = createDefaultConfig(":memory:");
        config.portfolios[0]!.currency = "USD";
        const state = createInitialState(config);
        state.tickers.set("AAPL", opened);
        const route = buildSetPortfolioPositionRoute(config, { activeCollectionId: "main", activeTicker: opened })!;
        route.values.shares = "12";
        route.values.avgCost = "110";
        route.values.currency = "USD";
        const newer = { metadata: {
          ...opened.metadata,
          positions: [{ ...opened.metadata.positions[0]!, shares: 91 }],
        } };
        await other.saveTicker(newer);
        state.tickers.set("AAPL", (await other.loadTicker("AAPL"))!);
        const effects: string[] = [];
        const pluginRegistry = { events: new EventBus() } as PluginRegistry;
        const actions = createCommandBarCollectionWorkflowActions({
          activeCollectionId: "main", activeTickerSymbol: "AAPL",
          dataProvider: createTestDataProvider(), dispatch: event => { effects.push(event.type); },
          getState: () => state, notify: () => { effects.push("notice"); }, persistConfig: () => {},
          pluginRegistry, setActiveCollection: () => {}, tickerRepository: app,
        });
        await expect(submitCommandBarWorkflow({
          route, visibleFields: route.fields, activeLayoutIndex: 0,
          dispatch: event => { effects.push(event.type); }, pluginRegistry, collectionWorkflowActions: actions,
          extractBrokerWorkflowValues: () => ({}), getFieldStringValue: (_field, value) => String(value ?? ""),
          notify: () => { effects.push("notice"); },
        })).rejects.toThrow(/changed/i);
        expect((await other.loadTicker("AAPL"))?.metadata.positions?.[0]?.shares).toBe(91);
        expect(effects).toEqual([]);
      } finally {
        second.close();
        first.close();
      }
    });
  });

  test("an indexed supplemental listing cannot open AP or AW under a different issuer", async () => {
    const result = await resolveChineseListingIdentity("甲公司", {
      readNames: async () => ({
        exact: true,
        listings: [{ key: "600001:SSE", code: "600001", exchange: "SSE", name: "甲公司" }],
      }),
      search: async () => [
        { key: "600001:SSE", code: "600001", exchange: "SSE", name: "Alpha", companyId: "issuer:alpha" },
        { key: "600519:SSE", code: "600519", exchange: "SSE", name: "Alpha", companyId: "issuer:alpha" },
      ],
    });
    if (result.kind !== "resolved") throw new Error("Expected supplemental listing");
    const listing = result.listings.find(row => row.key === "600519:SSE")!;
    expect(listing.name).toBe("贵州茅台");
    const { state, savedWrites, workflowDeps } = chineseCollectionHarness(() => "issuer:other");
    const opened: string[] = [];
    const notices: string[] = [];
    for (const commandId of ["add-portfolio", "add-watchlist"] as const) {
      await executeCollectionCommandAction({
        commandId, resolvedListing: chineseListingChoice(listing),
        activeCollectionId: null, activeTickerSymbol: null,
        getState: () => state, buildWorkflowDeps: () => workflowDeps,
        openModeRoute: () => {}, closeAll: () => {},
        openAddToPortfolioWorkflow: () => { opened.push("form"); },
        pushRoute: () => { opened.push("picker"); },
        notify: body => { notices.push(body); },
      });
    }
    expect(savedWrites).toHaveLength(0);
    expect(opened).toEqual([]);
    expect(notices.filter(body => body.includes("Could not verify listing"))).toHaveLength(2);
    expect(listing.companyId).toBe("issuer:alpha");
    const local = await resolveChineseListingIdentity("600519:SSE");
    expect(local.kind === "resolved" && local.listings[0]?.companyId).toBeUndefined();
  });

  for (const companyId of ["issuer:moutai", undefined]) {
    const source = companyId ? "saved" : "live";
    test(`AW retains the ${source} ISIN through target selection and revalidation`, async () => {
      const { state, saved, savedWrites, workflowDeps } = chineseCollectionHarness(() => companyId);
      const row = (isin?: string) => createTestTicker("600519", "贵州茅台", { exchange: "SSE", currency: "CNY", isin });
      const original = row("CNE0000018R8");
      saved.set("600519", source === "saved" ? original : row());
      state.tickers.set("600519", source === "live" ? original : row());
      let picked: QuickAddListing | undefined;
      const run = (resolvedListing: QuickAddListing, explicitTargetId?: string) => executeCollectionCommandAction({
        commandId: "add-watchlist", resolvedListing, explicitTargetId,
        activeCollectionId: null, activeTickerSymbol: null,
        getState: () => state, buildWorkflowDeps: () => workflowDeps,
        openModeRoute: () => {}, closeAll: () => {}, notify: () => {}, openAddToPortfolioWorkflow: () => {},
        pushRoute: route => {
          if (route.kind === "picker") picked = route.payload?.resolvedListing as QuickAddListing;
        },
      });
      await run({ key: "600519:SSE", name: "贵州茅台", verify: { currency: "CNY", type: "EQUITY" } });
      if (!picked) throw new Error("Expected AW picker");
      expect(savedWrites).toHaveLength(0);
      const changed = row("CNE000000001");
      state.tickers.set("600519", changed);
      await run(picked, "w2");
      expect(savedWrites).toHaveLength(0);
      expect(changed.metadata.watchlists).toEqual([]);
      state.tickers.set("600519", original);
      saved.set("600519", changed);
      await run(picked, "w2");
      expect(savedWrites).toHaveLength(0);
      saved.set("600519", original);
      await run(picked, "w2");
      expect(savedWrites).toHaveLength(1);
      expect(savedWrites[0]?.metadata.watchlists).toEqual(["w2"]);
    });

    test(`AP rejects a live ISIN change during verification with ${companyId ?? "no issuer ID"}`, async () => {
      const row = (isin?: string) => createTestTicker("600519", "贵州茅台", { exchange: "SSE", currency: "CNY", isin });
      const original = row("CNE0000018R8");
      const changed = row("CNE000000001");
      const { state, saved, savedWrites, workflowDeps } = chineseCollectionHarness(() => companyId, () => {
        state.tickers.set("600519", changed);
      });
      const actions = createCommandBarCollectionWorkflowActions({
        ...workflowDeps, activeCollectionId: "main", activeTickerSymbol: null,
        notify: () => {}, persistConfig: () => {}, setActiveCollection: () => {},
      });
      const choice = { key: "600519:SSE", name: "贵州茅台", verify: { currency: "CNY", type: "EQUITY", companyId } };
      const values = { portfolioId: "main", ticker: "600519" };
      // The ISIN may be known only from the opened row or only from the repository at submit.
      for (const opened of [original, row()]) {
        state.tickers.set("600519", opened);
        saved.set("600519", opened === original ? row() : original);
        await expect(actions.addTickerMembershipFromWorkflow(values, "600519", opened, choice))
          .rejects.toThrow("Could not verify listing");
        expect(savedWrites).toHaveLength(0);
        expect(changed.metadata.portfolios).toEqual([]);
      }
    });
  }

  test("Chinese portfolio form carries its verified choice and rejects a changed issuer at submit", async () => {
    let companyId = "issuer:moutai";
    let duringQuote = () => {};
    let formOpen = true;
    const { state, saved, savedWrites, workflowDeps, dispatch, pluginRegistry } =
      chineseCollectionHarness(() => companyId, () => duringQuote());
    const choice: QuickAddListing = {
      key: "600519:SSE",
      name: "贵州茅台",
      verify: { currency: "CNY", type: "EQUITY", companyId: "issuer:moutai" },
    };
    let opened: { ticker: TickerRecord; portfolioId?: string | null; choice?: QuickAddListing } | undefined;
    await executeCollectionCommandAction({
      commandId: "add-portfolio",
      rawInput: "贵州茅台",
      explicitTargetId: "main",
      activeCollectionId: "main",
      activeTickerSymbol: null,
      // A local directory choice may first learn its issuer during verification.
      resolvedListing: { ...choice, verify: { currency: "CNY", type: "EQUITY" } },
      getState: () => state,
      buildWorkflowDeps: () => workflowDeps,
      openModeRoute: () => {},
      openAddToPortfolioWorkflow: (ticker, portfolioId, openedListing) => {
        opened = { ticker, portfolioId, choice: openedListing };
      },
      pushRoute: () => {},
      notify: () => {},
      closeAll: () => {},
    });
    expect(opened?.choice).toEqual(choice);
    expect(savedWrites).toHaveLength(0);
    const form = buildAddToPortfolioFormRoute(opened!.ticker, opened!.portfolioId, state, opened!.choice);
    if (form.kind !== "route") throw new Error("Expected add-to-portfolio form");
    const route = form.route;
    expect(readOpenedListingKey(route.payloadMeta)).toBe("600519");
    expect(readOpenedListingChoice(route.payloadMeta)).toEqual(choice);
    const actions = createCommandBarCollectionWorkflowActions({
      activeCollectionId: "main",
      activeTickerSymbol: null,
      ...workflowDeps,
      isFormOpen: () => formOpen,
      notify: () => {},
      persistConfig: () => {},
      setActiveCollection: () => {},
    });
    const submit = () => submitCommandBarWorkflow({
      route,
      visibleFields: route.fields,
      activeLayoutIndex: 0,
      dispatch,
      pluginRegistry,
      collectionWorkflowActions: actions,
      extractBrokerWorkflowValues: () => ({}),
      getFieldStringValue: (_, value) => String(value),
      notify: () => {},
    });

    companyId = "issuer:other";
    await expect(submit()).rejects.toThrow("Could not verify listing");
    expect(savedWrites).toHaveLength(0);
    expect(state.tickers.has("600519")).toBe(false);

    companyId = "issuer:moutai";

    // Replacing the explicit ticker must never fall back to ordinary symbol entry.
    state.tickers.set("OTHER", ticker("OTHER"));
    route.values.ticker = "OTHER";
    await expect(submit()).rejects.toThrow("Could not verify listing");
    route.values.ticker = "600519";
    expect(state.tickers.get("OTHER")?.metadata.portfolios).toEqual([]);

    // A verification may outlive the form, target, or listing it started on.
    duringQuote = () => { formOpen = false; };
    await submit();
    expect(savedWrites).toHaveLength(0);
    formOpen = true;
    const portfolios = state.config.portfolios;
    duringQuote = () => { state.config.portfolios = []; };
    await expect(submit()).rejects.toThrow("Choose a manual portfolio");
    state.config.portfolios = portfolios;
    route.values.shares = "10";
    route.values.avgCost = "100";
    const replaced = createTestTicker("600519", "Other", { exchange: "SZSE", currency: "CNY" });
    duringQuote = () => { state.tickers.set("600519", replaced); };
    await expect(submit()).rejects.toThrow("Could not verify listing");
    expect(state.tickers.get("600519")).toBe(replaced);
    expect(replaced.metadata.positions).toEqual([]);
    expect(savedWrites).toHaveLength(0);

    state.tickers.delete("600519");
    duringQuote = () => {};
    await expect(submit()).resolves.toBe("close");
    expect(savedWrites).toHaveLength(1);
    expect(saved.get("600519")?.metadata).toMatchObject({
      exchange: "SSE",
      currency: "CNY",
      portfolios: ["main"],
    });
  });

  test("Chinese portfolio confirmation rejects a saved listing whose ISIN changes while its form is open", async () => {
    const { state, saved, savedWrites, workflowDeps, dispatch, pluginRegistry } =
      chineseCollectionHarness(() => "issuer:moutai");
    const original = createTestTicker("600519", "Kweichow Moutai", {
      exchange: "SSE",
      currency: "CNY",
      assetCategory: "EQUITY",
      isin: "CNE0000018R8",
    });
    saved.set("600519", original);
    state.tickers.set("600519", original);
    let opened: { ticker: TickerRecord; portfolioId?: string | null; choice?: QuickAddListing } | undefined;
    await executeCollectionCommandAction({
      commandId: "add-portfolio",
      rawInput: "贵州茅台",
      explicitTargetId: "main",
      activeCollectionId: "main",
      activeTickerSymbol: null,
      resolvedListing: {
        key: "600519:SSE",
        name: "贵州茅台",
        verify: { currency: "CNY", type: "EQUITY" },
      },
      getState: () => state,
      buildWorkflowDeps: () => workflowDeps,
      openModeRoute: () => {},
      openAddToPortfolioWorkflow: (ticker, portfolioId, openedListing) => {
        opened = { ticker, portfolioId, choice: openedListing };
      },
      pushRoute: () => {},
      notify: () => {},
      closeAll: () => {},
    });
    expect(opened).toBeDefined();
    expect(savedWrites).toHaveLength(0);
    const form = buildAddToPortfolioFormRoute(opened!.ticker, opened!.portfolioId, state, opened!.choice);
    if (form.kind !== "route") throw new Error("Expected add-to-portfolio form");
    const actions = createCommandBarCollectionWorkflowActions({
      activeCollectionId: "main",
      activeTickerSymbol: null,
      ...workflowDeps,
      isFormOpen: () => true,
      notify: () => {},
      persistConfig: () => {},
      setActiveCollection: () => {},
    });
    const submit = () => submitCommandBarWorkflow({
      route: form.route,
      visibleFields: form.route.fields,
      activeLayoutIndex: 0,
      dispatch,
      pluginRegistry,
      collectionWorkflowActions: actions,
      extractBrokerWorkflowValues: () => ({}),
      getFieldStringValue: (_, value) => String(value),
      notify: () => {},
    });

    const changed = createTestTicker("600519", "Kweichow Moutai", {
      exchange: "SSE",
      currency: "CNY",
      assetCategory: "EQUITY",
      isin: "CNE000000001",
    });
    saved.set("600519", changed);
    state.tickers.set("600519", changed);
    await expect(submit()).rejects.toThrow("Could not verify listing");
    expect(savedWrites).toHaveLength(0);
    expect(state.tickers.get("600519")).toBe(changed);
    expect(changed.metadata.portfolios).toEqual([]);
    expect(changed.metadata.positions).toEqual([]);

    saved.set("600519", original);
    state.tickers.set("600519", original);
    await expect(submit()).resolves.toBe("close");
    expect(savedWrites).toHaveLength(1);
    expect(savedWrites[0]?.metadata.portfolios).toEqual(["main"]);
  });

  test("Chinese watchlist confirmation writes a newer saved listing and keeps its holdings", async () => {
    const { state, saved, savedWrites, workflowDeps } = chineseCollectionHarness(() => "issuer:moutai");
    state.config.watchlists = [
      { id: "w1", name: "One" },
      { id: "w2", name: "Two" },
      { id: "w3", name: "Three" },
    ];
    state.config.portfolios.push({ id: "other", name: "Other", currency: "CNY" });
    const older = createTestTicker("600519", "Kweichow Moutai", {
      exchange: "SSE",
      currency: "CNY",
      watchlists: ["w1"],
      portfolios: ["other"],
      positions: [{ portfolio: "other", shares: 5, avgCost: 100, currency: "CNY", broker: "manual" }],
    });
    const newer = createTestTicker("600519", "Kweichow Moutai", {
      exchange: "SSE",
      currency: "CNY",
      isin: "CNE0000018R8",
      watchlists: ["w1", "w3"],
      portfolios: ["other"],
      positions: [{ portfolio: "other", shares: 7, avgCost: 120, currency: "CNY", broker: "manual" }],
      tags: ["newer"],
    });
    saved.set("600519", older);
    state.tickers.set("600519", older);
    const routes: CommandBarRoute[] = [];
    const run = (resolvedListing: QuickAddListing, explicitTargetId?: string) => executeCollectionCommandAction({
      commandId: "add-watchlist",
      activeCollectionId: null,
      activeTickerSymbol: null,
      explicitTargetId,
      resolvedListing,
      getState: () => state,
      buildWorkflowDeps: () => workflowDeps,
      openModeRoute: () => {},
      openAddToPortfolioWorkflow: () => {},
      pushRoute: (route) => { routes.push(route); },
      notify: () => {},
      closeAll: () => {},
    });
    await run({
      key: "600519:SSE",
      name: "贵州茅台",
      verify: { currency: "CNY", type: "EQUITY" },
    });
    const picker = routes.pop();
    if (picker?.kind !== "picker" || picker.pickerId !== "collection-target") {
      throw new Error("Expected watchlist target picker");
    }
    expect(savedWrites).toHaveLength(0);
    saved.set("600519", newer);
    await run(picker.payload?.resolvedListing as QuickAddListing, "w2");
    expect(savedWrites).toHaveLength(1);
    expect(saved.get("600519")?.metadata).toMatchObject({
      isin: "CNE0000018R8",
      watchlists: ["w1", "w3", "w2"],
      portfolios: ["other"],
      positions: [{ portfolio: "other", shares: 7, avgCost: 120, currency: "CNY", broker: "manual" }],
      tags: ["newer"],
    });
  });

  for (const mode of ["membership", "position"] as const) {
    test(`Chinese portfolio ${mode} confirmation writes a newer saved listing and keeps outside data`, async () => {
      const { state, saved, savedWrites, workflowDeps, dispatch, pluginRegistry } =
        chineseCollectionHarness(() => "issuer:moutai");
      state.config.portfolios.push({ id: "other", name: "Other", currency: "CNY" });
      const older = createTestTicker("600519", "Kweichow Moutai", {
        exchange: "SSE",
        currency: "CNY",
        watchlists: ["w1"],
        portfolios: ["other"],
        positions: [{ portfolio: "other", shares: 5, avgCost: 100, currency: "CNY", broker: "manual" }],
      });
      saved.set("600519", older);
      state.tickers.set("600519", older);
      let opened: { ticker: TickerRecord; portfolioId?: string | null; choice?: QuickAddListing } | undefined;
      await executeCollectionCommandAction({
        commandId: "add-portfolio",
        rawInput: "贵州茅台",
        explicitTargetId: "main",
        activeCollectionId: "main",
        activeTickerSymbol: null,
        resolvedListing: {
          key: "600519:SSE",
          name: "贵州茅台",
          verify: { currency: "CNY", type: "EQUITY" },
        },
        getState: () => state,
        buildWorkflowDeps: () => workflowDeps,
        openModeRoute: () => {},
        openAddToPortfolioWorkflow: (ticker, portfolioId, openedListing) => {
          opened = { ticker, portfolioId, choice: openedListing };
        },
        pushRoute: () => {},
        notify: () => {},
        closeAll: () => {},
      });
      expect(opened).toBeDefined();
      expect(savedWrites).toHaveLength(0);
      const form = buildAddToPortfolioFormRoute(opened!.ticker, opened!.portfolioId, state, opened!.choice);
      if (form.kind !== "route") throw new Error("Expected add-to-portfolio form");
      if (mode === "position") {
        form.route.values.shares = "10";
        form.route.values.avgCost = "100";
      }
      const newer = createTestTicker("600519", "Kweichow Moutai", {
        exchange: "SSE",
        currency: "CNY",
        isin: "CNE0000018R8",
        watchlists: ["w1", "w2"],
        portfolios: ["other"],
        positions: [{ portfolio: "other", shares: 7, avgCost: 120, currency: "CNY", broker: "manual" }],
        tags: ["newer"],
      });
      saved.set("600519", newer);
      const actions = createCommandBarCollectionWorkflowActions({
        activeCollectionId: "main",
        activeTickerSymbol: null,
        ...workflowDeps,
        isFormOpen: () => true,
        notify: () => {},
        persistConfig: () => {},
        setActiveCollection: () => {},
      });
      await submitCommandBarWorkflow({
        route: form.route,
        visibleFields: form.route.fields,
        activeLayoutIndex: 0,
        dispatch,
        pluginRegistry,
        collectionWorkflowActions: actions,
        extractBrokerWorkflowValues: () => ({}),
        getFieldStringValue: (_, value) => String(value),
        notify: () => {},
      });
      expect(savedWrites).toHaveLength(1);
      const written = saved.get("600519")?.metadata;
      expect(written?.isin).toBe("CNE0000018R8");
      expect(written?.watchlists).toEqual(["w1", "w2"]);
      expect([...(written?.portfolios ?? [])].sort()).toEqual(["main", "other"]);
      expect(written?.tags).toEqual(["newer"]);
      expect(written?.positions.filter((position) => position.portfolio === "other")).toEqual([
        { portfolio: "other", shares: 7, avgCost: 120, currency: "CNY", broker: "manual" },
      ]);
      expect(written?.positions.filter((position) => position.portfolio === "main")).toHaveLength(mode === "position" ? 1 : 0);
    });
  }

  describe("portfolio picker and tickerless saved position protection", () => {
    afterEach(removeTempDbFiles);

    const appleProvider = (symbol = "AAPL", onQuote?: () => void) => createTestDataProvider({
      search: async () => [{ providerId: "test", symbol, name: "Apple", exchange: "NASDAQ", type: "EQUITY", currency: "USD" }],
      getQuote: async () => {
        onQuote?.();
        return nasdaqQuote(symbol);
      },
    });

    function createPickerHarness(initial: TickerRecord, options: {
      baseCurrency?: string; dataProvider?: DataProvider; backend?: "SQLite" | "browser";
    } = {}) {
      const values = new Map<string, string>();
      const storage: StorageLike = {
        getItem: key => values.get(key) ?? null,
        setItem: (key, value) => { values.set(key, value); },
        removeItem: key => { values.delete(key); },
      };
      const path = options.backend === "browser" ? null : createTempDbPath("portfolio-picker");
      const first = path ? new AppPersistence(path, { interactive: true }) : null;
      const second = path ? new AppPersistence(path) : null;
      const persistence = { close() { second?.close(); first?.close(); } };
      let failReads = false;
      const app = first ? new TickerRepository(first.tickers) : new JsonTickerRepository({
        ...storage,
        getItem(key) {
          if (failReads) throw new Error("Cannot read ticker storage");
          return storage.getItem(key);
        },
      });
      const other = second ? new TickerRepository(second.tickers) : new JsonTickerRepository(storage);
      const config = createDefaultConfig(":memory:");
      config.baseCurrency = options.baseCurrency ?? "USD";
      config.portfolios = [
        { id: "main", name: "Main", currency: "USD" },
        { id: "second", name: "Second", currency: "USD" },
      ];
      const state = createInitialState(config);
      const events = new EventBus();
      const pluginRegistry = { events, brokers: new Map() } as PluginRegistry;
      const notices: string[] = [];
      const effects: string[] = [];
      const dispatch = (action: AppAction) => {
        effects.push(action.type);
        if (action.type === "UPDATE_TICKER") state.tickers.set(action.ticker.metadata.ticker, action.ticker);
        else if (action.type === "SET_CONFIG") state.config = action.config;
      };
      const dataProvider = options.dataProvider ?? createTestDataProvider({ getExchangeRate: async () => 1 });
      const deps = { dataProvider, tickerRepository: app, pluginRegistry, dispatch, getState: () => state };
      events.on("host:portfolio-ticker-saved", () => effects.push("event"));
      events.on("ticker:added", () => effects.push("added"));
      const notify = (body: string) => {
        effects.push("notice");
        notices.push(body);
      };
      const persisted: AppConfig[] = [];
      const actions = createLiveCollectionActions(() => deps, notify);
      let picker: Extract<CommandBarRoute, { kind: "picker" }> | undefined;
      let form: CommandBarWorkflowRoute | undefined;
      const openForm = (
        ticker: Parameters<typeof buildAddToPortfolioFormRoute>[0],
        portfolioId?: string | null,
        openedListing?: QuickAddListing,
        positionSource?: "saved" | "staged",
      ) => {
        const result = resolveFormRequest({
          kind: "add-to-portfolio", ticker, portfolioId, openedListing, positionSource,
        }, deps);
        if (result.kind === "route" && result.route.kind === "workflow") form = result.route;
        else if (result.kind === "notice") notices.push(result.message);
      };
      const run = (input: Pick<
        Parameters<typeof executeCollectionCommandAction>[0],
        "commandId" | "rawInput" | "explicitTargetId" | "selectedTicker" | "directMembership"
        | "listingKey" | "resolvedListing" | "positionOrigin" | "isCurrent"
      >) => executeCollectionCommandAction({
        ...input,
        activeCollectionId: null,
        activeTickerSymbol: null,
        getState: () => state,
        buildWorkflowDeps: () => deps,
        openModeRoute: () => {},
        openAddToPortfolioWorkflow: openForm,
        pushRoute: (route) => {
          if (route.kind === "picker") picker = route;
        },
        notify: (body) => notices.push(body),
        closeAll: () => {},
      });
      const openPicker = async (selectedTicker?: TickerRecord) => {
        picker = undefined;
        form = undefined;
        notices.length = 0;
        effects.length = 0;
        await run({ commandId: "add-portfolio", rawInput: initial.metadata.ticker, selectedTicker });
        return picker;
      };
      let current = true;
      const pick = async (portfolioId: string) => {
        if (!picker) throw new Error("Expected portfolio picker");
        let pending: Promise<void> | undefined;
        activatePickerSelectionAction({
          route: picker,
          selectedId: portfolioId,
          pluginRegistry,
          layout: state.config.layout,
          collectionWorkflowActions: actions,
          closeAll: () => {},
          persistLayoutChange: () => {},
          openInlineConfirm: () => {},
          setBaseCurrency: () => false,
          executeCollectionCommand: (
            commandId, rawInput, explicitTargetId, selectedTicker, directMembership,
            listingKey, resolvedListing, positionOrigin,
          ) => {
            pending = run({
              commandId, rawInput, explicitTargetId, selectedTicker, directMembership,
              listingKey, resolvedListing, positionOrigin, isCurrent: () => current,
            });
            return pending;
          },
        });
        if (!pending) throw new Error("Expected picker action");
        await pending;
        return form;
      };
      const submit = (route: CommandBarWorkflowRoute, modal = false, captureConfig = false) => submitCommandBarWorkflow({
        route,
        visibleFields: route.fields,
        activeLayoutIndex: 0,
        dispatch,
        pluginRegistry,
        collectionWorkflowActions: captureConfig ? createCommandBarCollectionWorkflowActions({
          ...deps, activeCollectionId: null, activeTickerSymbol: null, notify,
          persistConfig: next => persisted.push(next), setActiveCollection: () => {},
        }) : modal ? createFormCollectionActions(deps, notify, undefined, () => current) : actions,
        extractBrokerWorkflowValues: () => ({}),
        getFieldStringValue: (_field, value) => String(value ?? ""),
        notify,
      });
      const seed = async () => {
        await other.saveTicker(initial);
        state.tickers.set(initial.metadata.ticker, (await app.loadTicker(initial.metadata.ticker))!);
      };
      return {
        persistence, app, other, state, notices, effects, seed, openPicker, pick, submit, deps, run, persisted, storage,
        picker: () => picker, form: () => form, first, second, cancel: () => { current = false; }, failReads: (fail: boolean) => { failReads = fail; },
      };
    }

    const savedApple = () => createTestTicker("AAPL", "Apple", {
      exchange: "NASDAQ",
      currency: "USD",
      assetCategory: "EQUITY",
      portfolios: ["main"],
      positions: [{ portfolio: "main", shares: 4, avgCost: 100, currency: "USD", broker: "manual" }],
      broker_contracts: [{
        brokerId: "ibkr", symbol: "AAPL", exchange: "SMART", primaryExchange: "NASDAQ",
        currency: "USD", secType: "STK",
      }],
      tags: ["keep"],
    });

    const moutaiChoice = {
      key: "600519:SSE", name: "贵州茅台", verify: { currency: "CNY", type: "EQUITY", companyId: "issuer:moutai" },
    };
    const moutaiRow = () => createTestTicker("600519", "贵州茅台", {
      exchange: "SSE", currency: "CNY", assetCategory: "EQUITY", portfolios: ["main"],
    });

    for (const backend of ["SQLite", "browser"] as const) {
      test.each(["portfolio", "watchlist"])(`${backend} adds and removes an exact saved option in a %s`, async kind => {
        const symbol = "AAPL261218C00300000";
        const initial = createTestTicker(symbol, "Apple call", {
          exchange: "OPR", assetCategory: "OPTION", broker_contracts: [{
            brokerId: "ibkr", symbol: "AAPL", exchange: "OPR", primaryExchange: "NASDAQ", currency: "USD",
            secType: "OPT", conId: 456, lastTradeDateOrContractMonth: "20261218", strike: 300, right: "C",
          }],
        });
        const h = createPickerHarness(initial, { backend });
        try {
          await h.seed();
          const watch = kind === "watchlist";
          const explicitTargetId = watch ? h.state.config.watchlists[0]!.id : "main";
          const field = watch ? "watchlists" : "portfolios";
          await h.run({ commandId: watch ? "add-watchlist" : "add-portfolio", rawInput: symbol, explicitTargetId });
          if (!watch) {
            const form = h.form();
            if (!form) throw new Error(h.notices.join(" | "));
            await h.submit(form, true);
          }
          expect((await h.other.loadTicker(symbol))?.metadata[field], h.notices.join(" | ")).toEqual([explicitTargetId]);
          await h.run({ commandId: watch ? "remove-watchlist" : "remove-portfolio", rawInput: symbol, explicitTargetId });
          expect((await h.other.loadTicker(symbol))?.metadata[field], h.notices.join(" | ")).toEqual([]);
          expect((await h.other.loadTicker(symbol))?.metadata.broker_contracts).toEqual(initial.metadata.broker_contracts);
          expect(tickerWriteRevision(h.app, symbol)).toBe(2);
        } finally {
          h.persistence.close();
        }
      });

      test.each(["rename", "fixed", "other position"])(`${backend} applies first position currency to current settings: %s`, async change => {
        const initial = createTestTicker("BHP", "BHP", { currency: "AUD", exchange: "ASX" });
        const h = createPickerHarness(initial, { backend });
        const waiting = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const previous = Object.getOwnPropertyDescriptor(navigator, "locks");
        const db = h.second?.database.connection;
        try {
          await h.seed();
          await h.run({ commandId: "add-portfolio", selectedTicker: h.state.tickers.get("BHP")!, explicitTargetId: "main" });
          const form = h.form();
          if (!form) throw new Error(h.notices.join(" | "));
          Object.assign(form.values, { shares: "4", avgCost: "20", currency: "AUD" });
          if (db && h.first) {
            db.exec("BEGIN IMMEDIATE");
            const access = h.first.database.access;
            const write = access.write.bind(access);
            spyOn(access, "write").mockImplementation((...args) => {
              const immediate = write(...args);
              if (!immediate) waiting.resolve();
              return immediate;
            });
          } else {
            Object.defineProperty(navigator, "locks", { configurable: true, value: {
              request: async (_key: string, write: () => unknown) => {
                waiting.resolve();
                await release.promise;
                return write();
              },
            } });
          }
          const submitted = h.submit(form, false, true);
          await Promise.race([waiting.promise, submitted]);
          expect(h.effects).toEqual([]);
          const latest = structuredClone(h.state.config);
          latest.portfolios[0]!.name = "Renamed in another window";
          latest.watchlists[0]!.name = "New name";
          if (change === "fixed") Object.assign(latest.portfolios[0]!, { fixedCurrency: true, currency: "CAD" });
          if (change === "other position") h.state.tickers.set("AAPL", savedApple());
          h.state.config = latest;
          db?.exec("ROLLBACK");
          h.first?.database.access.flush();
          release.resolve();
          await submitted;
          const expected = structuredClone(latest);
          if (change === "rename") expected.portfolios[0]!.currency = "AUD";
          expect(h.state.config).toEqual(expected);
          expect(h.persisted).toEqual(change === "rename" ? [expected] : []);
          expect((await h.other.loadTicker("BHP"))?.metadata.positions[0]?.shares).toBe(4);
        } finally {
          release.resolve();
          if (db?.inTransaction) db.exec("ROLLBACK");
          if (previous) Object.defineProperty(navigator, "locks", previous);
          else Reflect.deleteProperty(navigator, "locks");
          h.persistence.close();
        }
      });

      test.each(["0700", "700.HK", "700:SEHK", "00700", "???", "80700"])(
        `${backend} checks an unreadable key %s at snapshot and write time`, async badKey => {
          const initial = createTestTicker("0700", "Tencent", { exchange: "HKEX", currency: "HKD", assetCategory: "EQUITY" });
          const h = createPickerHarness(initial, { backend });
          const storageKey = BROWSER_STORAGE_KEYS.tickers;
          const bad = () => h.second ? h.second.tickers.get(badKey) : JSON.parse(h.storage.getItem(storageKey)!)[badKey];
          try {
            if (h.second) {
              h.second.database.connection.query("INSERT INTO tickers (symbol, metadata, updated_at) VALUES (?, ?, 0)").run(badKey, "{");
            } else {
              h.storage.setItem(storageKey, JSON.stringify({ [badKey]: { ticker: badKey, positions: [null] } }));
            }
            const original = bad();
            const snapshot = h.app.loadAllTickers("snapshot", ["0700:HKEX"]);
            if (badKey === "80700") {
              expect(await snapshot).toEqual([]);
              await h.app.saveTicker(initial, "create-only");
            } else {
              await expect(snapshot).rejects.toThrow(/verify/i);
              await expect(h.app.saveTicker(initial, "create-only")).rejects.toThrow(/verify|exists/i);
              if (badKey !== "0700") await h.other.saveTicker(initial);
            }
            const edit = h.app.saveTicker({ metadata: { ...initial.metadata, portfolios: ["main"] } }, {
              kind: "saved-position", base: initial, collectionId: "main",
            });
            if (badKey === "80700") {
              await edit;
              expect((await h.other.loadTicker("0700"))?.metadata.portfolios).toEqual(["main"]);
            } else {
              await expect(edit).rejects.toThrow(/verify|changed/i);
              if (badKey !== "0700") expect((await h.other.loadTicker("0700"))?.metadata.portfolios).toEqual([]);
            }
            expect(bad()).toEqual(original);
          } finally {
            h.persistence.close();
          }
        },
      );

      test.each(["refresh", "changed lot", "bad alias"])(
        `${backend} verified AP checks the live holding during final verification: %s`, async scenario => {
          const initial = moutaiRow();
          const symbol = initial.metadata.ticker;
          const h = createPickerHarness(initial, {
            backend, dataProvider: chineseCollectionHarness(() => "issuer:moutai").workflowDeps.dataProvider,
          });
          try {
            await h.seed();
            h.state.config.portfolios[0]!.currency = "CNY";
            const config = structuredClone(h.state.config);
            await h.run({ commandId: "add-portfolio", resolvedListing: moutaiChoice, explicitTargetId: "main" });
            const form = h.form();
            if (!form) throw new Error(h.notices.join(" | "));
            Object.assign(form.values, { shares: "7", avgCost: "25", currency: "CNY" });
            const load = h.app.loadAllTickers.bind(h.app);
            let reads = 0;
            spyOn(h.app, "loadAllTickers").mockImplementation(async (...args) => {
              if (args[0] === "snapshot" && ++reads === 2) {
                const replacement = structuredClone(initial);
                replacement.metadata.tags = ["refreshed"];
                if (scenario === "changed lot") replacement.metadata.positions = savedApple().metadata.positions;
                if (scenario === "bad alias") {
                  const alias = "600519.SS";
                  const broken = { ticker: alias, positions: [null] };
                  if (h.second) h.second.tickers.save(alias, broken);
                  else {
                    const key = BROWSER_STORAGE_KEYS.tickers;
                    h.storage.setItem(key, JSON.stringify({ ...JSON.parse(h.storage.getItem(key)!), [alias]: broken }));
                  }
                }
                h.state.tickers.set(symbol, replacement);
              }
              return load(...args);
            });
            const submitted = h.submit(form, false, true);
            if (scenario === "refresh") {
              await submitted;
              expect(h.effects).toEqual(["UPDATE_TICKER", "event", "notice"]);
              expect((await h.other.loadTicker(symbol))?.metadata.positions[0]?.shares).toBe(7);
            } else {
              await expect(submitted).rejects.toThrow(/verify|changed/i);
              expect(h.effects).toEqual([]);
              expect(h.notices).toEqual([]);
              expect(tickerWriteRevision(h.app, symbol)).toBe(0);
              expect((await h.other.loadTicker(symbol))?.metadata.positions).toEqual([]);
            }
            expect(reads).toBe(2);
            expect(h.state.config).toEqual(config);
          } finally {
            h.persistence.close();
          }
        },
      );

      test.each(["ordinary AP", "verified AW", "verified AP", "verified edit"])(
        `${backend} ignores an unrelated unreadable ticker during %s`, async action => {
          const ordinary = action === "ordinary AP";
          const initial = ordinary ? savedApple() : moutaiRow();
          const symbol = initial.metadata.ticker;
          const h = createPickerHarness(initial, {
            backend, dataProvider: ordinary ? appleProvider() : chineseCollectionHarness(() => "issuer:moutai").workflowDeps.dataProvider,
          });
          try {
            if (ordinary || action === "verified edit") await h.seed();
            const broken = { ticker: "MSFT", positions: [null] };
            const key = BROWSER_STORAGE_KEYS.tickers;
            const db = h.second?.database.connection;
            if (db) {
              h.second!.tickers.save("MSFT", broken);
              db.exec("INSERT INTO tickers (symbol, metadata, updated_at) VALUES ('TSLA', '{', 0)");
            } else {
              h.storage.setItem(key, JSON.stringify({ ...JSON.parse(h.storage.getItem(key) ?? "{}"), MSFT: broken }));
            }
            const bad = () => h.second ? h.second.tickers.getAll().filter(row => row.symbol !== symbol)
              : JSON.parse(h.storage.getItem(key)!).MSFT;
            const before = bad();
            const watch = action === "verified AW" || action === "verified edit";
            const explicitTargetId = watch ? h.state.config.watchlists[0]!.id : "main";
            await h.run({
              commandId: watch ? "add-watchlist" : "add-portfolio", explicitTargetId,
              ...(ordinary ? { rawInput: symbol } : { resolvedListing: moutaiChoice }),
            });
            if (!watch) {
              const form = h.form();
              if (!form) throw new Error(h.notices.join(" | "));
              Object.assign(form.values, { shares: "7", avgCost: "25", currency: initial.metadata.currency });
              await h.submit(form, false, true);
            }
            const result = await h.other.loadTicker(symbol);
            expect(bad()).toEqual(before);
            if (watch) expect(result?.metadata.watchlists, h.notices.join(" | ")).toEqual([explicitTargetId]);
            else expect(result?.metadata.positions[0]?.shares).toBe(7);
            expect(tickerWriteRevision(h.app, symbol)).toBe(1);
          } finally {
            h.persistence.close();
          }
        },
      );
    }

    test.each(["pick", "cancel", "lost target", "lost row", "failed write", "timeout"])(
      "ordinary AW followed by AP waits for this terminal's SQLite insert: %s", async scenario => {
        const h = createPickerHarness(savedApple(), { dataProvider: appleProvider() });
        const db = h.second!.database.connection;
        try {
          const target = h.state.config.watchlists[0]!.id;
          if (scenario === "failed write") {
            db.exec("CREATE TRIGGER refuse BEFORE INSERT ON tickers BEGIN SELECT RAISE(ABORT, 'disk error'); END");
          }
          db.exec("BEGIN IMMEDIATE");
          await h.run({ commandId: "add-watchlist", rawInput: "AAPL", explicitTargetId: target });
          expect(h.first!.tickers.isQueued("AAPL")).toBe(true);
          expect(h.state.tickers.get("AAPL")?.metadata.watchlists).toContain(target);
          await h.openPicker();
          const revision = tickerWriteRevision(h.app, "AAPL");
          const pending = h.pick("main");
          await Bun.sleep(0);
          expect(h.form()).toBeUndefined();
          expect(h.notices).toEqual([]);
          expect(await h.other.loadTicker("AAPL")).toBeNull();
          if (scenario === "cancel") h.cancel();
          if (scenario === "lost target") h.state.config.portfolios.shift();
          if (scenario === "lost row") h.state.tickers.delete("AAPL");
          const config = structuredClone(h.state.config);
          if (scenario !== "timeout") {
            db.exec("ROLLBACK");
            expect(h.first!.database.access.flush()).toBe(true);
          }
          const form = await pending;
          expect(h.effects).toEqual([]);
          expect(h.state.config).toEqual(config);
          expect(tickerWriteRevision(h.app, "AAPL")).toBe(revision);
          if (scenario === "pick") {
            expect(form?.values.ticker).toBe("AAPL");
            expect(h.notices).toEqual([]);
            await h.submit(form!, true);
            expect(h.effects).toEqual(["UPDATE_TICKER", "event", "notice"]);
            expect((await h.other.loadTicker("AAPL"))?.metadata).toMatchObject({ portfolios: ["main"], watchlists: [target] });
          } else {
            expect(form).toBeUndefined();
            expect(h.notices).toEqual(scenario === "cancel" ? [] : [expect.stringMatching(/manual|changed|verify/i)]);
            expect((await h.other.loadTicker("AAPL"))?.metadata.portfolios ?? []).toEqual([]);
          }
        } finally {
          if (db.inTransaction) db.exec("ROLLBACK");
          h.persistence.close();
        }
      },
    );

    test.each(["remove before open", "remove before submit", "cancel", "failed write", "timeout", "verified AW"])(
      "verified commands await the terminal's queued SQLite changes: %s", async scenario => {
        const initial = moutaiRow();
        const { workflowDeps } = chineseCollectionHarness(() => "issuer:moutai");
        const h = createPickerHarness(initial, { dataProvider: workflowDeps.dataProvider });
        const db = h.second!.database.connection;
        const open = () => h.run({ commandId: "add-portfolio", resolvedListing: moutaiChoice, explicitTargetId: "main" });
        try {
          const symbol = initial.metadata.ticker;
          const watch = h.state.config.watchlists[0]!.id;
          const aw = scenario === "verified AW";
          if (!aw) await h.seed();
          if (!aw && scenario !== "remove before open") await open();
          if (scenario === "failed write") {
            db.exec("CREATE TRIGGER refuse BEFORE INSERT ON tickers BEGIN SELECT RAISE(ABORT, 'disk error'); END");
          }
          db.exec("BEGIN IMMEDIATE");
          if (aw || scenario === "cancel") await h.app.saveTicker(initial);
          else await h.run({ commandId: "remove-portfolio", rawInput: symbol, explicitTargetId: "main" });
          expect(h.first!.tickers.isQueued(symbol)).toBe(true);
          const revision = tickerWriteRevision(h.app, symbol);
          h.notices.length = h.effects.length = 0;
          const config = structuredClone(h.state.config);
          const pending = aw
            ? h.run({ commandId: "add-watchlist", resolvedListing: moutaiChoice, explicitTargetId: watch })
            : scenario === "remove before open" ? open() : h.submit(h.form()!, true);
          await Bun.sleep(0);
          expect(h.effects).toEqual([]);
          expect(h.notices).toEqual([]);
          expect(tickerWriteRevision(h.app, symbol)).toBe(revision);
          if (scenario === "remove before open") expect(h.form()).toBeUndefined();
          if (scenario === "cancel") h.cancel();
          if (scenario !== "timeout") {
            db.exec("ROLLBACK");
            expect(h.first!.database.access.flush()).toBe(true);
          }
          if (aw || scenario === "remove before open" || scenario === "cancel") await pending;
          else await expect(pending).rejects.toThrow(/verify|changed|write/i);
          expect(h.state.config).toEqual(config);
          if (aw) {
            expect(tickerWriteRevision(h.app, symbol)).toBe(revision + 1);
            expect((await h.other.loadTicker(symbol))?.metadata).toMatchObject({ portfolios: ["main"], watchlists: [watch] });
          } else {
            expect(h.effects).toEqual([]);
            expect(h.notices).toEqual([]);
            expect(tickerWriteRevision(h.app, symbol)).toBe(revision);
            expect((await h.other.loadTicker(symbol))?.metadata.portfolios).toEqual(scenario.startsWith("remove") ? [] : ["main"]);
            if (scenario === "remove before open") {
              expect(h.form()?.values.shares).toBe("");
              await h.submit(h.form()!, true);
              expect(h.effects).toEqual(["UPDATE_TICKER", "event", "notice"]);
              expect(h.notices[0]).toContain("Added");
              expect((await h.other.loadTicker(symbol))?.metadata.portfolios).toEqual(["main"]);
            }
          }
        } finally {
          if (db.inTransaction) db.exec("ROLLBACK");
          h.persistence.close();
        }
      },
    );

    test.each(["cancel", "lost target", "lost row", "unrelated"])(
      "ordinary position edits recheck the live form after a queued save: %s", async scenario => {
        const h = createPickerHarness(savedApple(), { dataProvider: appleProvider() });
        const db = h.second!.database.connection;
        try {
          await h.seed();
          await h.openPicker();
          const form = await h.pick("main");
          if (!form) throw new Error(h.notices.join(" | "));
          form.values.shares = "6";
          const pendingRow = savedApple();
          pendingRow.metadata.tags = ["unrelated"];
          db.exec("BEGIN IMMEDIATE");
          await h.app.saveTicker(pendingRow);
          const pending = h.submit(form, true);
          await Bun.sleep(0);
          expect(h.effects).toEqual([]);
          expect(tickerWriteRevision(h.app, "AAPL")).toBe(1);
          if (scenario === "cancel") h.cancel();
          if (scenario === "lost target") h.state.config.portfolios.shift();
          if (scenario === "lost row") h.state.tickers.delete("AAPL");
          const config = structuredClone(h.state.config);
          db.exec("ROLLBACK");
          expect(h.first!.database.access.flush()).toBe(true);
          if (scenario.startsWith("lost")) await expect(pending).rejects.toThrow(/changed|manual/i);
          else await pending;
          const changed = scenario === "unrelated";
          expect(h.effects).toEqual(changed ? ["UPDATE_TICKER", "event", "notice"] : []);
          expect(h.notices).toHaveLength(changed ? 1 : 0);
          expect(h.state.config).toEqual(config);
          expect(tickerWriteRevision(h.app, "AAPL")).toBe(changed ? 2 : 1);
          expect((await h.other.loadTicker("AAPL"))?.metadata).toMatchObject({
            tags: ["unrelated"], positions: [{ portfolio: "main", shares: changed ? 6 : 4 }],
          });
        } finally {
          if (db.inTransaction) db.exec("ROLLBACK");
          h.persistence.close();
        }
      },
    );

    test.each(["insert", "remove", "cancel", "failed write", "timeout"])(
      "browser AP waits for this tab's outstanding Web Lock request: %s", async scenario => {
        const insert = scenario === "insert";
        const initial = insert ? savedApple() : moutaiRow();
        const symbol = initial.metadata.ticker;
        const h = createPickerHarness(initial, {
          backend: "browser", dataProvider: insert ? appleProvider() : chineseCollectionHarness(() => "issuer:moutai").workflowDeps.dataProvider,
        });
        const gate = Promise.withResolvers<void>();
        const previous = Object.getOwnPropertyDescriptor(navigator, "locks");
        try {
          if (insert) {
            h.state.tickers.set(symbol, initial);
            await h.openPicker();
          } else {
            await h.seed();
            await h.run({ commandId: "add-portfolio", resolvedListing: moutaiChoice, explicitTargetId: "main" });
          }
          Object.defineProperty(navigator, "locks", { configurable: true, value: {
            request: (_key: string, write: () => void) => gate.promise.then(write),
          } });
          const write = h.app.saveTicker(insert || scenario === "cancel" ? initial : { metadata: { ...initial.metadata, portfolios: [] } });
          const config = structuredClone(h.state.config);
          const pending = (insert ? h.pick("main") : h.submit(h.form()!, true)).then(
            () => undefined, (error: Error) => error,
          );
          await Bun.sleep(0);
          expect(h.effects).toEqual([]);
          expect(h.notices).toEqual([]);
          expect(await h.other.loadAllTickers()).toHaveLength(insert ? 0 : 1);
          if (scenario === "cancel") h.cancel();
          if (scenario === "failed write") {
            gate.reject(new Error("Cannot write"));
            await expect(write).rejects.toThrow("Cannot write");
          } else if (scenario !== "timeout") {
            gate.resolve();
            await write;
          }
          const error = await pending;
          if (insert || scenario === "cancel") expect(error).toBeUndefined();
          else expect(error?.message).toMatch(/verify|changed|write/i);
          if (insert) expect(h.form()?.values.ticker).toBe(symbol);
          expect(h.effects).toEqual([]);
          expect(h.notices).toEqual([]);
          expect(h.state.config).toEqual(config);
          expect(tickerWriteRevision(h.app, symbol)).toBe(1);
          if (scenario === "timeout") {
            expect((await h.other.loadTicker(symbol))?.metadata.portfolios).toEqual(["main"]);
            gate.resolve();
            await write;
          }
          expect((await h.other.loadTicker(symbol))?.metadata.portfolios).toEqual(
            insert || scenario === "failed write" || scenario === "cancel" ? ["main"] : [],
          );
        } finally {
          gate.resolve();
          if (previous) Object.defineProperty(navigator, "locks", previous);
          else Reflect.deleteProperty(navigator, "locks");
          h.persistence.close();
        }
      },
    );

    for (const backend of ["SQLite", "browser"] as const) {
      test.each(["picker", "blank shares"])(`${backend} AP refuses uncommitted or unreadable evidence at %s`, async step => {
        const initial = savedApple();
        initial.metadata.positions = [];
        const h = createPickerHarness(initial, { backend, dataProvider: appleProvider() });
        const { first, second } = h;
        try {
          await h.seed();
          await h.openPicker();
          const form = step === "blank shares" ? await h.pick("main") : undefined;
          if (step === "blank shares") expect(form?.values.shares).toBe("");
          const config = structuredClone(h.state.config);
          const cached = await h.app.loadAllTickers();
          // The app still sees a membership that another client has removed.
          if (form) await h.other.saveTicker({ metadata: { ...initial.metadata, portfolios: [] } });
          else await h.other.deleteTicker("AAPL");
          const before = await h.other.loadAllTickers();
          if (first && second) {
            second.database.connection.exec("BEGIN IMMEDIATE");
            // Queue an ordinary write whose preview looks like the original row.
            await h.app.saveTicker(initial);
            expect(first.tickers.isQueued("AAPL")).toBe(true);
          } else {
            h.failReads(true);
          }
          // Ordinary reads retain the app's local preview or cached document.
          expect(await h.app.loadAllTickers()).toEqual(cached);
          const revision = tickerWriteRevision(h.app, "AAPL");
          const pending = form ? h.submit(form, true) : h.pick("main");
          if (first && second) {
            await Bun.sleep(0);
            expect(h.notices).toEqual([]);
            expect(h.effects).toEqual([]);
            second.database.connection.exec("ROLLBACK");
            expect(first.database.access.flush()).toBe(true);
          }
          if (form) {
            await expect(pending).rejects.toThrow(/changed|cannot read/i);
            expect(h.notices).toEqual([]);
          } else {
            expect(await pending).toBeUndefined();
            expect(h.notices).toEqual([expect.stringMatching(/changed|verify/i)]);
          }
          expect(h.effects).toEqual([]);
          expect(tickerWriteRevision(h.app, "AAPL")).toBe(revision);
          expect(await h.other.loadAllTickers()).toEqual(before);
          expect(h.state.config).toEqual(config);
          if (first && second) {
            expect(await h.app.loadAllTickers("snapshot")).toEqual(before);
          } else {
            await expect(h.app.loadAllTickers("snapshot")).rejects.toThrow("Cannot read ticker storage");
            h.failReads(false);
          }
          // With a readable, committed row the same selection can be acknowledged once.
          await h.other.saveTicker(initial);
          const restored = await h.other.loadAllTickers();
          expect(await h.app.loadAllTickers("snapshot")).toEqual(restored);
          h.notices.length = 0;
          const ready = form ?? await h.pick("main");
          if (!ready) throw new Error(h.notices.join(" | "));
          await h.submit(ready, true);
          expect(h.effects).toEqual(["event", "notice"]);
          expect(h.notices).toEqual([expect.stringContaining("already in")]);
          expect(tickerWriteRevision(h.app, "AAPL")).toBe(revision);
          expect(await h.other.loadAllTickers()).toEqual(restored);
          expect(h.state.config).toEqual(config);
        } finally {
          if (second?.database.connection.inTransaction) second.database.connection.exec("ROLLBACK");
          h.persistence.close();
        }
      });

      test.each(["deleted", "removed", "replaced", "new lot", "other owner", "unrelated"])(
        `${backend} AP verifies an already-held ticker before acknowledging blank shares: %s`, async change => {
          const initial = savedApple();
          initial.metadata.positions = [];
          const h = createPickerHarness(initial, { backend, dataProvider: appleProvider() });
          try {
            await h.seed();
            await h.openPicker();
            const form = await h.pick("main");
            if (!form) throw new Error(h.notices.join(" | "));
            expect(form.values.shares).toBe("");
            const config = structuredClone(h.state.config);
            const next = structuredClone(initial);
            if (change === "removed") next.metadata.portfolios = [];
            if (change === "replaced") next.metadata.broker_contracts![0]!.conId = 987;
            if (change === "new lot") next.metadata.positions = savedApple().metadata.positions;
            if (change === "other owner") {
              await h.other.saveTicker(createTestTicker("AAPL:NASDAQ", "Apple", {
                portfolios: ["main"], exchange: "NASDAQ", currency: "USD", assetCategory: "EQUITY",
              }));
            }
            if (change === "unrelated") next.metadata.watchlists.push("other");
            if (change === "deleted") await h.other.deleteTicker("AAPL");
            else await h.other.saveTicker(next);
            const before = await h.other.loadAllTickers();
            expect(h.effects).toEqual([]);
            const submit = h.submit(form, true);
            if (change === "unrelated") {
              await submit;
              expect(h.effects).toEqual(["event", "notice"]);
              expect(h.notices).toEqual([expect.stringContaining("already in")]);
            } else {
              await expect(submit).rejects.toThrow(/changed/i);
              expect(h.effects).toEqual([]);
              expect(h.notices).toEqual([]);
            }
            expect(tickerWriteRevision(h.app, "AAPL")).toBe(0);
            expect(await h.other.loadAllTickers()).toEqual(before);
            expect(h.state.config).toEqual(config);
          } finally {
            h.persistence.close();
          }
        },
      );

      test.each([
        "storage only", "deleted before pick", "dropped from UI", "forged flag", "forged origin",
        "removed", "removed with shares", "added with shares",
        "removed during FX", "unrelated", "unrelated with shares",
      ])(`${backend} Chinese AP keeps the verified opening membership: %s`, async change => {
        const symbol = "600519";
        const storageOnly = change === "storage only" || change === "deleted before pick";
        const member = !storageOnly && change !== "added with shares";
        const initial = createTestTicker(symbol, "贵州茅台", {
          exchange: "SSE", currency: "CNY", assetCategory: "EQUITY", isin: "CNE0000018R8",
          portfolios: member ? ["main"] : [],
        });
        const { workflowDeps } = chineseCollectionHarness(() => "issuer:moutai");
        const h = createPickerHarness(initial, { backend, dataProvider: workflowDeps.dataProvider });
        try {
          h.state.config.portfolios[0]!.fixedCurrency = true;
          if (storageOnly) await h.other.saveTicker(initial);
          else await h.seed();
          const config = structuredClone(h.state.config);
          const request = parseChineseWriteRequest("添加持仓 贵州茅台")!;
          const result = await resolveChineseWriteRequest(request, { search: async () => [] });
          if (result.kind !== "resolved") throw new Error("Missing Chinese AP listing");
          const [item] = buildChineseWriteActionItems({
            request, listings: result.listings, isCurrent: () => true,
            targetPreview: listing => chineseWriteTargetPreview(h.state, null, "portfolio", listing),
            executeCollectionCommand: (commandId, rawInput, explicitTargetId, selectedTicker, directMembership, listingKey, resolvedListing) =>
              h.run({ commandId, rawInput, explicitTargetId, selectedTicker, directMembership, listingKey, resolvedListing }),
          });
          await item!.action();
          expect(h.picker()?.pickerId).toBe("collection-target");
          const origin = readPositionFormOrigin(h.picker()?.payload?.positionOrigin);
          expect(origin?.openedListing?.savedSymbol).toBe(symbol);
          if (storageOnly) expect(h.state.tickers.has(symbol)).toBe(false);
          if (change === "deleted before pick") await h.other.deleteTicker(symbol);
          const dropped = change === "dropped from UI" || change.startsWith("forged");
          if (dropped) h.state.tickers.delete(symbol);
          const payload = h.picker()!.payload!;
          if (change === "forged flag") Object.assign(payload.positionOrigin as object, { storageOnly: true });
          if (change === "forged origin") payload.positionOrigin = { ...structuredClone(origin), storageOnly: true };
          const beforePick = await h.other.loadAllTickers();
          const route = await h.pick("main");
          expect(h.effects).toEqual([]);
          expect(tickerWriteRevision(h.app, symbol)).toBe(0);
          if (change === "deleted before pick" || dropped) {
            expect(route).toBeUndefined();
            expect(h.notices).toEqual([expect.stringMatching(/changed/i)]);
            expect(await h.other.loadAllTickers()).toEqual(beforePick);
            expect(h.state.config).toEqual(config);
            return;
          }
          if (!route) throw new Error(h.notices.join(" | "));
          expect(origin?.source).toBe("saved");
          expect(readPositionSource(route.payloadMeta)).toBe("saved");
          expect(route.values.shares).toBe("");
          const withShares = change.endsWith("with shares") || change === "removed during FX";
          if (withShares) Object.assign(route.values, { shares: "7", avgCost: "25", currency: "CNY" });
          const next = (await h.other.loadTicker(symbol))!;
          next.metadata.watchlists.push("other");
          next.metadata.tags.push("newer");
          if (change.startsWith("removed")) next.metadata.portfolios = [];
          if (change === "added with shares") next.metadata.portfolios.push("main");
          let duringFx = false;
          if (change === "removed during FX") {
            route.values.costFx = "0.14";
            h.deps.dataProvider.getExchangeRate = async () => {
              duringFx = true;
              await h.other.saveTicker(next);
              return 0.14;
            };
          } else await h.other.saveTicker(next);
          const submit = h.submit(route);
          if (change.startsWith("removed") || change.startsWith("added")) {
            await expect(submit).rejects.toThrow(/changed|verify/i);
            expect(duringFx).toBe(change === "removed during FX");
            expect(h.effects).toEqual([]);
            expect(h.notices).toEqual([]);
            expect(tickerWriteRevision(h.app, symbol)).toBe(0);
            expect(await h.other.loadAllTickers()).toEqual([next]);
          } else {
            await submit;
            const writes = member && !withShares ? 0 : 1;
            expect(tickerWriteRevision(h.app, symbol)).toBe(writes);
            expect(h.effects).toEqual([...(writes ? ["UPDATE_TICKER"] : []), "event", "notice"]);
            expect(await h.other.loadAllTickers()).toEqual([{ metadata: {
              ...next.metadata, portfolios: ["main"],
              positions: withShares ? [{ portfolio: "main", shares: 7, avgCost: 25, currency: "CNY", broker: "manual" }] : [],
            } }]);
          }
          expect(h.state.config).toEqual(config);
        } finally {
          h.persistence.close();
        }
      });

      test.each(["missing portfolio", "broker portfolio", "disappeared holding"])(
        `${backend} AP refuses a stale command before opening the form: %s`, async scenario => {
          const h = createPickerHarness(savedApple(), { backend, dataProvider: appleProvider() });
          try {
            if (scenario === "disappeared holding") await h.seed();
            if (scenario === "broker portfolio") h.state.config.portfolios[1]!.brokerId = "ibkr";
            if (scenario === "missing portfolio") h.state.config.portfolios.pop();
            const config = structuredClone(h.state.config);
            const pending = h.run({ commandId: "add-portfolio", rawInput: "AAPL", explicitTargetId: "second" });
            if (scenario === "disappeared holding") {
              h.state.tickers.delete("AAPL");
              await h.other.deleteTicker("AAPL");
            }
            await pending;
            expect(h.notices).toHaveLength(1);
            expect(h.form()).toBeUndefined();
            expect(h.effects).toEqual([]);
            expect(tickerWriteRevision(h.app, "AAPL")).toBe(0);
            expect(await h.other.loadAllTickers()).toEqual([]);
            expect(h.state.config).toEqual(config);
          } finally {
            h.persistence.close();
          }
        },
      );

      test.each(["broker primary", "option", "option replaced", "dropped", "deleted", "broker target", "membership deleted", "position deleted"])(
        `${backend} ordinary AP picker and live form handle %s`, async scenario => {
          const initial = savedApple();
          const option = scenario.startsWith("option");
          const symbol = option ? "AAPL261218C00300000" : "AAPL";
          if (option) {
            Object.assign(initial.metadata, { ticker: symbol, exchange: "OPR", assetCategory: "OPT" });
            Object.assign(initial.metadata.broker_contracts![0]!, {
              conId: 123, secType: "OPT", right: "C", strike: 300, lastTradeDateOrContractMonth: "20261218",
            });
          } else if (scenario === "broker primary") initial.metadata.exchange = "";
          const h = createPickerHarness(initial, { backend, dataProvider: appleProvider(symbol) });
          try {
            await h.seed();
            const picker = await h.openPicker();
            expect(picker?.pickerId, h.notices.join(" | ")).toBe("collection-target");
            expect(readPositionFormOrigin(picker?.payload?.positionOrigin)?.source).toBe("saved");
            if (scenario === "option replaced") {
              const replacement = structuredClone(initial);
              replacement.metadata.broker_contracts![0]!.conId = 456;
              await h.other.saveTicker(replacement);
            }
            if (scenario === "dropped") h.state.tickers.delete(symbol);
            if (scenario === "deleted") await h.other.deleteTicker(symbol);
            if (scenario === "broker target") h.state.config.portfolios[1]!.brokerId = "ibkr";
            const before = await h.other.loadAllTickers();
            const config = structuredClone(h.state.config);
            const route = await h.pick("second");
            expect(h.effects).toEqual([]);
            expect(tickerWriteRevision(h.app, symbol)).toBe(0);
            if (["option replaced", "dropped", "deleted", "broker target"].includes(scenario)) {
              expect(route).toBeUndefined();
              expect(h.notices).toHaveLength(1);
              expect(await h.other.loadAllTickers()).toEqual(before);
            } else {
              if (!route) throw new Error(h.notices.join(" | "));
              expect(readPositionSource(route.payloadMeta)).toBe("saved");
              if (scenario !== "membership deleted") Object.assign(route.values, { shares: "6", avgCost: "100" });
              if (scenario.endsWith("deleted")) {
                h.state.tickers.delete(symbol);
                await h.other.deleteTicker(symbol);
                await expect(h.submit(route)).rejects.toThrow(/changed/i);
                expect(await h.other.loadAllTickers()).toEqual([]);
                expect(tickerWriteRevision(h.app, symbol)).toBe(0);
                expect(h.effects).toEqual([]);
              } else {
                await h.submit(route);
                const row = await h.other.loadTicker(symbol);
                expect(row?.metadata.positions).toMatchObject([
                  { portfolio: "main", shares: 4 }, { portfolio: "second", shares: 6 },
                ]);
                expect(row?.metadata.broker_contracts).toEqual(initial.metadata.broker_contracts);
                expect(h.effects).toEqual(["UPDATE_TICKER", "event", "notice"]);
                expect(tickerWriteRevision(h.app, symbol)).toBe(1);
              }
            }
            expect(h.state.config).toEqual(config);
          } finally {
            h.persistence.close();
          }
        },
      );

      test.each(["membership", "position", "removed", "broker"])(
        `${backend} staged AP rechecks its explicit target after quote lookup: %s`, async scenario => {
          const initial = createTestTicker("AAPL", "Apple", { assetCategory: "EQUITY" });
          const h = createPickerHarness(initial, { backend, dataProvider: appleProvider("AAPL", () => {
            if (scenario === "removed") h.state.config.portfolios.pop();
            if (scenario === "broker") h.state.config.portfolios[1]!.brokerInstanceId = "linked";
          }) });
          try {
            await h.openPicker(initial);
            const route = await h.pick("second");
            if (!route) throw new Error(h.notices.join(" | "));
            expect(readPositionSource(route.payloadMeta)).toBe("staged");
            if (scenario === "position" || scenario === "broker") Object.assign(route.values, { shares: "6", avgCost: "100" });
            expect(h.effects).toEqual([]);
            const submit = h.submit(route);
            if (scenario === "removed" || scenario === "broker") {
              await expect(submit).rejects.toThrow("Choose a manual portfolio.");
              expect(h.effects).toEqual([]);
              expect(tickerWriteRevision(h.app, "AAPL")).toBe(0);
              expect(await h.other.loadAllTickers()).toEqual([]);
            } else {
              await submit;
              expect((await h.other.loadTicker("AAPL"))?.metadata).toMatchObject({
                portfolios: ["second"], positions: scenario === "position" ? [{ portfolio: "second", shares: 6 }] : [],
              });
              expect(h.effects).toEqual(["UPDATE_TICKER", "event", "notice"]);
              expect(tickerWriteRevision(h.app, "AAPL")).toBe(1);
            }
          } finally {
            h.persistence.close();
          }
        },
      );

      test.each(["unchanged", "changed", "deleted"])(`${backend} blank position modal with typed local symbol: %s`, async scenario => {
        const initial = savedApple();
        const h = createPickerHarness(initial, { backend });
        try {
          await h.seed();
          const result = resolveFormRequest({ kind: "builtin", actionId: "set-portfolio-position" }, h.deps);
          if (result.kind !== "route" || result.route.kind !== "workflow") throw new Error("Missing position form");
          expect(result.route.values.ticker).toBe("");
          expect(result.route.payloadMeta?.listingKey).toBeUndefined();
          const route = applyFormValue(result.route, "ticker", "AAPL");
          Object.assign(route.values, { shares: "6", avgCost: "100", currency: "USD" });
          if (scenario === "deleted") await h.other.deleteTicker("AAPL");
          if (scenario === "changed") {
            initial.metadata.positions[0]!.shares = 91;
            await h.other.saveTicker(initial);
          }
          const before = await h.other.loadAllTickers();
          const config = structuredClone(h.state.config);
          const save = spyOn(h.app, "saveTicker");
          const submit = h.submit(route, true);
          if (scenario === "unchanged") {
            await submit;
            expect((await h.other.loadTicker("AAPL"))?.metadata.positions).toMatchObject([{ portfolio: "main", shares: 6 }]);
            expect(h.effects).toEqual(["UPDATE_TICKER", "event", "notice"]);
            expect(save).toHaveBeenCalledWith(expect.anything(), {
              kind: "saved-position", collectionId: "main", base: expect.objectContaining({ metadata: expect.objectContaining({
                ticker: "AAPL", positions: [expect.objectContaining({ shares: 4 })],
              }) }),
            });
          } else {
            await expect(submit).rejects.toThrow(/changed/i);
            expect(save).not.toHaveBeenCalled();
            expect(h.effects).toEqual([]);
            expect(await h.other.loadAllTickers()).toEqual(before);
          }
          expect(h.state.config).toEqual(config);
        } finally {
          h.persistence.close();
        }
      });
    }

    test("portfolio picker keeps a saved holding and saves only the chosen portfolio", async () => {
      const original = savedApple();
      const harness = createPickerHarness(original);
      try {
        await harness.seed();
        const picker = await harness.openPicker();
        expect(readPositionFormOrigin(picker?.payload?.positionOrigin)).toMatchObject({
          source: "saved",
          ticker: { metadata: { ticker: "AAPL", portfolios: ["main"], positions: original.metadata.positions } },
        });
        expect(harness.effects).toEqual([]);
        expect(tickerWriteRevision(harness.app, "AAPL")).toBe(0);

        const form = await harness.pick("second");
        expect(form, harness.notices.join(" | ")).toBeDefined();
        expect(form?.values).toMatchObject({ portfolioId: "second", ticker: "AAPL", shares: "", avgCost: "" });
        expect(readPositionSource(form?.payloadMeta)).toBe("saved");
        expect(readOpenedListingTicker(form?.payloadMeta)?.metadata).toEqual(original.metadata);
        expect(readOpenedListingKey(form?.payloadMeta)).toBe("AAPL");
        expect(tickerWriteRevision(harness.app, "AAPL")).toBe(0);

        Object.assign(form!.values, { shares: "6", avgCost: "120", currency: "USD" });
        await harness.submit(form!);
        const saved = (await harness.other.loadTicker("AAPL"))!;
        expect(saved.metadata.positions).toEqual(expect.arrayContaining([
          expect.objectContaining({ portfolio: "main", shares: 4, avgCost: 100 }),
          expect.objectContaining({ portfolio: "second", shares: 6, avgCost: 120, broker: "manual" }),
        ]));
        expect(saved.metadata.broker_contracts).toEqual(original.metadata.broker_contracts);
        expect(saved.metadata.tags).toEqual(["keep"]);
        expect(tickerWriteRevision(harness.app, "AAPL")).toBe(1);
      } finally {
        harness.persistence.close();
      }
    });

    test("portfolio picker keeps an unchanged broker-contract holding intact", async () => {
      const original = savedApple();
      const harness = createPickerHarness(original);
      try {
        await harness.seed();
        await harness.openPicker();
        const form = await harness.pick("main");
        expect(form, harness.notices.join(" | ")).toBeDefined();
        expect(form?.values).toMatchObject({ shares: "4", avgCost: "100" });
        await harness.submit(form!);
        const saved = (await harness.other.loadTicker("AAPL"))!;
        expect(saved.metadata.positions).toEqual(original.metadata.positions);
        expect(saved.metadata.broker_contracts).toEqual(original.metadata.broker_contracts);
        expect(saved.metadata.tags).toEqual(["keep"]);
      } finally {
        harness.persistence.close();
      }
    });

    test("portfolio picker rejects a removed target instead of choosing another portfolio", async () => {
      const original = savedApple();
      const harness = createPickerHarness(original);
      try {
        await harness.seed();
        await harness.openPicker();
        harness.state.config.portfolios = harness.state.config.portfolios.filter((portfolio) => portfolio.id !== "second");
        const form = await harness.pick("second");
        expect(form).toBeUndefined();
        expect(harness.notices).toContain("Choose a manual portfolio.");
        expect((await harness.other.loadTicker("AAPL"))?.metadata).toEqual(original.metadata);
        expect(tickerWriteRevision(harness.app, "AAPL")).toBe(0);
      } finally {
        harness.persistence.close();
      }
    });

    test("an add-position form refuses a removed selected portfolio instead of falling back", () => {
      const harness = createPickerHarness(savedApple());
      try {
        expect(buildAddToPortfolioFormRoute(savedApple(), "removed", harness.state)).toEqual({
          kind: "notice",
          message: "Choose a manual portfolio.",
        });
      } finally {
        harness.persistence.close();
      }
    });

    test("portfolio picker rejects a saved row whose listing identity changed while open", async () => {
      const original = savedApple();
      const harness = createPickerHarness(original);
      try {
        await harness.seed();
        await harness.openPicker();
        const replaced = createTestTicker("AAPL", "Another listing", {
          exchange: "ASX",
          currency: "AUD",
          assetCategory: "EQUITY",
          portfolios: ["main"],
          positions: original.metadata.positions,
        });
        await harness.other.saveTicker(replaced);
        harness.state.tickers.set("AAPL", replaced);
        const form = await harness.pick("second");
        expect(form).toBeUndefined();
        expect(harness.notices).toContain("Could not verify listing");
        expect((await harness.other.loadTicker("AAPL"))?.metadata.exchange).toBe("ASX");
        expect(tickerWriteRevision(harness.app, "AAPL")).toBe(0);
      } finally {
        harness.persistence.close();
      }
    });

    test("a holding deleted after the portfolio-picked form opens cannot be recreated", async () => {
      const harness = createPickerHarness(savedApple());
      try {
        await harness.seed();
        await harness.openPicker();
        const form = await harness.pick("second");
        expect(form, harness.notices.join(" | ")).toBeDefined();
        harness.effects.length = 0;
        await harness.other.deleteTicker("AAPL");
        harness.state.tickers.delete("AAPL");
        Object.assign(form!.values, { shares: "6", avgCost: "120", currency: "USD" });
        await expect(harness.submit(form!)).rejects.toThrow(/changed/i);
        expect(await harness.other.loadTicker("AAPL")).toBeNull();
        expect(harness.state.tickers.has("AAPL")).toBe(false);
        expect(tickerWriteRevision(harness.app, "AAPL")).toBe(0);
        expect(harness.effects).toEqual([]);
      } finally {
        harness.persistence.close();
      }
    });

    test("removing the selected portfolio after the form opens rejects without falling back", async () => {
      const original = savedApple();
      const harness = createPickerHarness(original);
      try {
        await harness.seed();
        await harness.openPicker();
        const form = await harness.pick("second");
        expect(form, harness.notices.join(" | ")).toBeDefined();
        harness.effects.length = 0;
        harness.state.config.portfolios = harness.state.config.portfolios.filter((portfolio) => portfolio.id !== "second");
        Object.assign(form!.values, { shares: "6", avgCost: "120", currency: "USD" });
        await expect(harness.submit(form!)).rejects.toThrow("Choose a manual portfolio.");
        expect((await harness.other.loadTicker("AAPL"))?.metadata).toEqual(original.metadata);
        expect(tickerWriteRevision(harness.app, "AAPL")).toBe(0);
        expect(harness.effects).toEqual([]);
      } finally {
        harness.persistence.close();
      }
    });

    test("a tickerless position form uses the saved row when an existing symbol is typed", async () => {
      const original = savedApple();
      const harness = createPickerHarness(original);
      try {
        await harness.seed();
        const route = buildSetPortfolioPositionRoute(harness.state.config, {
          activeCollectionId: "main",
          activeTicker: null,
        })!;
        expect(route.values.ticker).toBe("");
        expect(readOpenedListingKey(route.payloadMeta)).toBeUndefined();
        expect(readOpenedListingTicker(route.payloadMeta)).toBeUndefined();
        const typed = applyFormValue(route, "ticker", "AAPL");
        Object.assign(typed.values, { shares: "4", avgCost: "100", currency: "USD" });
        await harness.submit(typed);
        const saved = (await harness.other.loadTicker("AAPL"))!;
        expect(saved.metadata.positions).toEqual(original.metadata.positions);
        expect(saved.metadata.broker_contracts).toEqual(original.metadata.broker_contracts);
        expect(saved.metadata.tags).toEqual(["keep"]);
      } finally {
        harness.persistence.close();
      }
    });

    for (const change of ["holding deleted", "holding changed", "portfolio deleted"] as const) {
      test(`a tickerless form rejects ${change} before writing`, async () => {
        const original = savedApple();
        let mutated = false;
        let harness!: ReturnType<typeof createPickerHarness>;
        const dataProvider = createTestDataProvider({
          getExchangeRate: async (code) => {
            if (!mutated) {
              mutated = true;
              if (change === "holding deleted") {
                await harness.other.deleteTicker("AAPL");
                harness.state.tickers.delete("AAPL");
              } else if (change === "holding changed") {
                const changed = structuredClone(original);
                changed.metadata.positions[0]!.shares = 91;
                await harness.other.saveTicker(changed);
                harness.state.tickers.set("AAPL", changed);
              } else {
                harness.state.config.portfolios = harness.state.config.portfolios.filter((portfolio) => portfolio.id !== "main");
              }
            }
            return code === "TRY" ? 1 / 41.37 : 1;
          },
        });
        harness = createPickerHarness(original, { baseCurrency: "TRY", dataProvider });
        try {
          await harness.seed();
          const route = buildSetPortfolioPositionRoute(harness.state.config, {
            activeCollectionId: "main",
            activeTicker: null,
          })!;
          const typed = applyFormValue(route, "ticker", "AAPL");
          Object.assign(typed.values, {
            shares: "12",
            avgCost: "32",
            currency: "USD",
            dateAcquired: "2024-03-01",
            costFx: "32",
          });
          harness.effects.length = 0;
          await expect(harness.submit(typed)).rejects.toThrow(
            change === "portfolio deleted" ? "Choose a manual portfolio." : /changed/i,
          );
          expect(mutated).toBe(true);
          expect(tickerWriteRevision(harness.app, "AAPL")).toBe(0);
          expect(harness.effects).toEqual([]);
          if (change === "holding deleted") {
            expect(await harness.other.loadTicker("AAPL")).toBeNull();
          } else if (change === "holding changed") {
            expect((await harness.other.loadTicker("AAPL"))?.metadata.positions[0]?.shares).toBe(91);
          } else {
            expect((await harness.other.loadTicker("AAPL"))?.metadata).toEqual(original.metadata);
          }
        } finally {
          harness.persistence.close();
        }
      });
    }
  });
});

describe("the position form's Purchase Date and Cost FX, as position set --date and --cost-fx", () => {
  afterEach(() => { (apiClient.getCloudHistory as { mockRestore?: () => void }).mockRestore?.(); });
  /** A book valued in TRY, holding a lot in another stock, so the first position adopts nothing. */
  const lira = () => ({ ...createDefaultConfig(":memory:"), baseCurrency: "TRY" });
  // USD per unit, as the data provider gives a rate: 41.37 TRY per USD today.
  const rates = { getExchangeRate: async (code: string) => (code === "TRY" ? 1 / 41.37 : 1) };
  const aapl = (...positions: TickerPosition[]) => createTestTicker("AAPL", "Apple", { portfolios: ["main"], positions });
  const open = (record: TickerRecord, config = lira()) => buildSetPortfolioPositionWorkflow(config, { activeCollectionId: "main", activeTicker: record })!;
  const save = async (record: TickerRecord, values: Record<string, string>, config = lira()) => {
    const { actions, saved } = createHarness(record, { config, dataProvider: rates });
    await actions.setPortfolioPositionFromWorkflow({ ...open(record, config).values, ...values });
    return saved[0]!.metadata.positions.find((position) => position.portfolio === "main")!;
  };
  const buy = { shares: "10", avgCost: "410", currency: "USD" };

  test("a purchase date reads that day's FX close, a typed rate is checked against today's, and a rate needs a foreign holding", async () => {
    const history = spyOn(apiClient, "getCloudHistory").mockImplementation(async (symbol) => ({ status: "success",
      data: symbol === "TRY=X" ? [{ date: "2024-03-01T00:00:00.000Z", close: 31.3694 }] : [] }) as never);
    expect(await save(aapl(), { ...buy, dateAcquired: "1.3.2024" }))
      .toMatchObject({ dateAcquired: "2024-03-01", costFxRate: 31.3694, costFxCurrency: "TRY", costFxSource: "close", costFxDate: "2024-03-01" });
    expect(history).toHaveBeenCalled();
    // A typed rate is the one paid, read with either decimal mark, and wins over the date's close.
    expect(await save(aapl(), { ...buy, dateAcquired: "2024-03-01", costFx: "32,15" })).toMatchObject({ dateAcquired: "2024-03-01", costFxRate: 32.15, costFxSource: "manual" });
    await expect(save(aapl(), { ...buy, costFx: "0.0319" })).rejects.toThrow(
      "Cost FX 0.0319 looks inverted: it is the TRY paid for one USD, and today's is 41.37 TRY per USD. Or give the Purchase Date, and its daily FX close is used.");
    await expect(save(aapl(), { ...buy, currency: "TRY", avgCost: "17000", costFx: "32" }))
      .rejects.toThrow("Cost FX converts a cost in another currency; AAPL is held in TRY, the portfolio's currency.");
    await expect(save(aapl(), { ...buy, dateAcquired: "2099-01-01" })).rejects.toThrow("Purchase Date 2099-01-01 is after today");
    history.mockResolvedValue({ status: "success", data: [] } as never);
    await expect(save(aapl(), { ...buy, dateAcquired: "2024-03-01" })).rejects.toThrow(
      "No TRY FX close in the week up to 2024-03-01, so the USD cost cannot be converted at the rate of 2024-03-01. Give the rate it was bought at in Cost FX instead, in TRY per USD.");
  });

  test("the form opens on the lot's date and rate: saved unchanged it keeps them, emptied it clears them", async () => {
    const history = spyOn(apiClient, "getCloudHistory");
    // A cross rate as loadCostFxRate returns it, float noise included: shown rounded, kept exact.
    const rate = 31.370000000000005;
    const held = aapl({ portfolio: "main", shares: 10, avgCost: 410, currency: "USD", broker: "manual", dateAcquired: "2024-03-01", costFxRate: rate, costFxCurrency: "TRY" });
    expect(open(held).values).toMatchObject({ dateAcquired: "2024-03-01", costFx: "31.37" });
    expect(await save(held, { shares: "12" })).toMatchObject({ shares: 12, dateAcquired: "2024-03-01", costFxRate: rate });
    expect(history).not.toHaveBeenCalled();
    const cleared = await save(held, { costFx: "", dateAcquired: "" });
    expect(cleared.costFxRate).toBeUndefined();
    expect(cleared.dateAcquired).toBeUndefined();
  });

  test("lots bought at rates one position cannot keep are refused until the form gives its own", async () => {
    const lot = (shares: number, extra: Partial<TickerPosition> = {}): TickerPosition =>
      ({ portfolio: "main", shares, avgCost: 400, currency: "USD", broker: "manual", ...extra });
    const mixed = aapl(lot(10, { costFxRate: 31, costFxCurrency: "TRY" }), lot(20));
    expect(open(mixed).values.costFx).toBe("");
    await expect(save(mixed, {})).rejects.toThrow(
      "Of the 2 lots, 1 converts its cost at the FX rate it was bought at and 1 at today's, so one position cannot keep their rates. Give its Cost FX or Purchase Date.");
    expect(await save(mixed, { costFx: "33" })).toMatchObject({ shares: 30, costFxRate: 33 });
  });

  test("GBp round trip: a cost typed in pence is saved in pence, and its P&L divides it by 100", async () => {
    // GBp was upper-cased to GBP, and 1,000 VOD at 70p cost £70,000 instead of £700.
    const config = { ...createDefaultConfig(":memory:"), baseCurrency: "GBP" };
    const vod = createTestTicker("VOD", "Vodafone", { exchange: "LSE", currency: "GBp", portfolios: ["main"] });
    const { actions, saved } = createHarness(vod, { config });
    await actions.setPortfolioPositionFromWorkflow({ ...open(vod, config).values, shares: "1000", avgCost: "70", currency: "GBp" });
    const record = saved[0]!;
    expect(record.metadata.positions).toEqual([{ portfolio: "main", shares: 1000, avgCost: 70, currency: "GBp", broker: "manual" }]);
    // As the PF pane values it in pounds, the quote (in pounds) at 72.5p.
    const fx = new Map([["USD", 1], ["GBP", 1.27]]);
    const metrics = getPortfolioPositionMetrics(record, "main", "GBP", { currency: "GBP", convert: (value, currency) => convertCurrency(value, currency, "GBP", fx) });
    expect(metrics.totalCost).toBeCloseTo(700, 9);
    expect(resolvePortfolioPositionPnl(metrics, 0.725).value).toBeCloseTo(25, 9);
  });

  test("number fields preserve locale separators through position validation", async () => {
    const draft = (text: string) => [...text].reduce((raw, key) => sanitizeNumberInput(raw + key, true, true), "");
    for (const shares of ["1.234,5", "1,234.5", "-1.234,5"]) {
      expect(await save(aapl(), { ...buy, shares: draft(shares), avgCost: draft("21,80") }))
        .toMatchObject({ shares: shares.startsWith("-") ? -1234.5 : 1234.5, avgCost: 21.8 });
    }
    await expect(save(aapl(), { ...buy, shares: draft("1,234") })).rejects.toThrow();
    expect(sanitizeNumberInput("21,80", false, false)).toBe("21,80");
  });

  test("negative number sanitization and position forms accept shorts and OCC option contracts", async () => {
    expect(sanitizeNumberInput("-10.5", true, false)).toBe("10.5");
    expect(sanitizeNumberInput("-", true, false)).toBe("");
    expect(sanitizeNumberInput("-", true, true)).toBe("-");
    expect(sanitizeNumberInput("-10.5", true, true)).toBe("-10.5");
    expect(sanitizeNumberInput("--10-5", true, true)).toBe("-105");
    expect(sanitizeNumberInput("10-", true, true)).toBe("10");
    expect(sanitizeNumberInput("-10.5", false, true)).toBe("-10.5");

    const config = createDefaultConfig(":memory:");
    const stock = createTestTicker("TSLA", "Tesla, Inc.", { exchange: "NASDAQ" });
    for (const form of [
      buildSetPortfolioPositionWorkflow(config, { activeCollectionId: "main", activeTicker: stock })!,
      buildAddToPortfolioWorkflow(config, { preferredPortfolioId: "main", ticker: stock })!,
    ]) {
      const sharesField = form.fields.find((field) => field.id === "shares");
      const avgCostField = form.fields.find((field) => field.id === "avgCost");
      const costFxField = form.fields.find((field) => field.id === "costFx");
      expect(sharesField?.type === "number" && sharesField.allowNegative).toBe(true);
      expect(avgCostField?.type === "number" && avgCostField.allowNegative).toBeFalsy();
      expect(costFxField?.type === "number" && costFxField.allowNegative).toBeFalsy();
    }

    // Typing an OCC option symbol into Set Portfolio Position updates the quantity label to Contracts.
    const route = buildSetPortfolioPositionRoute(config, { activeCollectionId: "main", activeTicker: stock })!;
    expect(route.fields.find((field) => field.id === "shares")?.label).toBe("Shares");
    const withOption = applyFormValue(route, "ticker", "AAPL261218C00300000");
    expect(withOption.fields.find((field) => field.id === "shares")?.label).toBe("Contracts");
    const backToStock = applyFormValue(withOption, "ticker", "TSLA");
    expect(backToStock.fields.find((field) => field.id === "shares")?.label).toBe("Shares");

    // Short equity and long/short OCC option positions persist and value with the standard 100x option multiplier.
    const option = createTestTicker("AAPL261218C00300000", "AAPL Dec 2026 300.000 call", { exchange: "OPR", assetCategory: "OPTION" });
    const { actions, saved } = createHarness(stock, { config, others: [option] });
    await actions.setPortfolioPositionFromWorkflow({ portfolioId: "main", ticker: "TSLA", shares: "-10", avgCost: "250" });
    expect(saved[0]!.metadata.positions).toEqual([{ portfolio: "main", shares: -10, avgCost: 250, currency: "USD", broker: "manual" }]);

    await actions.setPortfolioPositionFromWorkflow({ portfolioId: "main", ticker: "AAPL261218C00300000", shares: "-2", avgCost: "5.5" });
    const optionRecord = saved[1]!;
    expect(optionRecord.metadata.positions).toEqual([{ portfolio: "main", shares: -2, avgCost: 5.5, currency: "USD", broker: "manual" }]);
    const optionMetrics = getPortfolioPositionMetrics(optionRecord, "main", "USD");
    expect(optionMetrics).toMatchObject({ isOption: true, hasShorts: true, totalShares: -2, multiplierHint: 100, signedCost: -1100 });
    await expect(actions.setPortfolioPositionFromWorkflow({ portfolioId: "main", ticker: "AAPL261218C00300000", shares: "0", avgCost: "5.5" }))
      .rejects.toThrow("Contracts cannot be 0");
  });

  test("Chinese resolved listings use quote verification, exact keys, target pickers, and AP forms safely", async () => {
    const config = createDefaultConfig(":memory:");
    config.watchlists = [{ id: "w1", name: "One" }, { id: "w2", name: "Two" }, { id: "w3", name: "Three" }];
    config.portfolios = [
      { id: "main", name: "Main", currency: "CNY" },
      { id: "other", name: "Other", currency: "CNY" },
    ];
    const state = createInitialState(config);
    const saved = new Map<string, TickerRecord>();
    const savedWrites: TickerRecord[] = [];
    const searchQueries: string[] = [];
    const quoteCalls: Array<{ symbol: string; exchange?: string }> = [];
    const routes: CommandBarRoute[] = [];
    const opened: TickerRecord[] = [];
    const notices: string[] = [];
    let quoteCurrency = "CNY";
    let quoteFailure: Error | null = null;
    let quoteGate: { wait: Promise<void>; release: () => void; started: () => void; startedPromise: Promise<void> } | null = null;

    const provider = createTestDataProvider({
      search: async (query) => {
        searchQueries.push(query);
        if (/600519/i.test(query)) {
          return [{ symbol: "600519", exchange: "SSE", name: "Kweichow Moutai", type: "EQUITY", currency: "CNY", providerId: "test", companyId: "issuer:600519" }];
        }
        if (/80700/i.test(query)) {
          return [{ symbol: "80700", exchange: "HKEX", name: "Tencent RMB", type: "EQUITY", currency: "CNY", providerId: "test", companyId: "issuer:tencent" }];
        }
        return [];
      },
      getQuote: async (symbol, exchange) => {
        quoteCalls.push({ symbol, ...(exchange ? { exchange } : {}) });
        if (quoteGate) {
          quoteGate.started();
          await quoteGate.wait;
        }
        if (quoteFailure) throw quoteFailure;
        return createTestQuote({
          symbol,
          exchangeName: exchange ?? (symbol === "600519" ? "SSE" : "HKEX"),
          currency: quoteCurrency,
          instrumentType: "EQUITY",
          price: 100,
          lastUpdated: Date.now(),
        });
      },
    });
    const events = new EventBus();
    const pluginRegistry = { events } as PluginRegistry;
    const dispatch = (action: AppAction) => {
      if (action.type === "UPDATE_TICKER") state.tickers.set(action.ticker.metadata.ticker, action.ticker);
    };
    const deps = {
      dataProvider: provider,
      pluginRegistry,
      getState: () => state,
      dispatch,
      tickerRepository: {
        loadTicker: async (symbol: string) => saved.get(symbol) ?? null,
        loadAllTickers: async () => [...saved.values()],
        saveTicker: async (record: TickerRecord) => {
          saved.set(record.metadata.ticker, record);
          savedWrites.push(record);
          state.tickers.set(record.metadata.ticker, record);
        },
        createTicker: async () => { throw new Error("unexpected createTicker"); },
        deleteTicker: async () => {},
      },
    };
    let current = true;
    const run = (options: {
      commandId: "add-watchlist" | "add-portfolio";
      rawInput?: string;
      explicitTargetId?: string | null;
      activeCollectionId?: string | null;
      selectedTicker?: TickerRecord;
      resolvedListing?: QuickAddListing;
    }) => executeCollectionCommandAction({
      commandId: options.commandId,
      rawInput: options.rawInput,
      explicitTargetId: options.explicitTargetId,
      activeCollectionId: options.activeCollectionId ?? null,
      activeTickerSymbol: null,
      selectedTicker: options.selectedTicker,
      resolvedListing: options.resolvedListing,
      getState: () => state,
      buildWorkflowDeps: () => deps,
      openModeRoute: () => {},
      openAddToPortfolioWorkflow: (row) => { opened.push(row); },
      pushRoute: (route) => { routes.push(route); },
      notify: (body) => { notices.push(body); },
      closeAll: () => {},
      isCurrent: () => current,
    });

    const kweichow = {
      key: "600519:SSE",
      name: "贵州茅台",
      verify: { currency: "CNY", type: "EQUITY", companyId: "issuer:600519" },
    };
    // Ordinary AW on a selected ticker still adds directly to an active or sole watchlist.
    const allLists = state.config.watchlists;
    for (const activeCollectionId of ["w2", null]) {
      state.config.watchlists = activeCollectionId ? allLists : allLists.slice(0, 1);
      await run({ commandId: "add-watchlist", activeCollectionId, selectedTicker: ticker("AAPL") });
      expect(savedWrites).toHaveLength(1);
      expect(saved.get("AAPL")?.metadata.watchlists).toEqual([activeCollectionId ?? "w1"]);
      expect(routes).toHaveLength(0);
      state.tickers.clear();
      saved.clear();
      savedWrites.length = 0;
    }
    await run({ commandId: "add-watchlist", explicitTargetId: "w2", resolvedListing: kweichow });
    expect(savedWrites).toHaveLength(0);
    expect(state.tickers.size).toBe(0);
    state.config.watchlists = allLists;

    // The live owner can differ from the repository snapshot even at the same key and currency.
    const changed = createTestTicker("600519", "Fund", { exchange: "SSE", currency: "CNY", assetCategory: "ETF" });
    state.tickers.set("600519", changed);
    await run({ commandId: "add-watchlist", explicitTargetId: "w1", resolvedListing: kweichow });
    expect(savedWrites).toHaveLength(0);
    expect(changed.metadata.watchlists).toEqual([]);
    state.tickers.clear();

    await run({ commandId: "add-watchlist", rawInput: "贵州茅台", explicitTargetId: "w1", resolvedListing: kweichow });
    expect(savedWrites).toHaveLength(1);
    expect(saved.get("600519")?.metadata).toMatchObject({ exchange: "SSE", currency: "CNY", watchlists: ["w1"] });
    expect(searchQueries.some((query) => /600519/.test(query))).toBe(true);
    expect(searchQueries.some((query) => query.includes("贵州茅台"))).toBe(false);

    // Re-running the same add re-verifies but performs no second membership write.
    await run({ commandId: "add-watchlist", rawInput: "贵州茅台", explicitTargetId: "w1", resolvedListing: kweichow });
    expect(savedWrites).toHaveLength(1);
    expect(saved.get("600519")?.metadata.watchlists).toEqual(["w1"]);

    // Multiple eligible watchlists: no target is assumed, and the picker resumes with the exact listing choice.
    const threeLists = [...allLists, { id: "w3", name: "Three" }];
    state.config.watchlists = threeLists;
    await run({ commandId: "add-watchlist", rawInput: "贵州茅台", resolvedListing: kweichow });
    expect(savedWrites).toHaveLength(1);
    const targetRoute = routes.pop();
    expect(targetRoute).toMatchObject({
      kind: "picker",
      pickerId: "collection-target",
      payload: { commandId: "add-watchlist", resolvedListing: kweichow },
    });
    if (!targetRoute || targetRoute.kind !== "picker") throw new Error("Expected target picker");
    let pending: Promise<void> | undefined;
    activatePickerSelectionAction({
      route: targetRoute,
      selectedId: "w2",
      closeAll: () => {},
      collectionWorkflowActions: {} as never,
      executeCollectionCommand: (commandId, rawInput, explicitTargetId, _ticker, _direct, _key, resolvedListing) => {
        expect(resolvedListing).toEqual({ ...kweichow, savedSymbol: "600519" });
        pending = run({
          commandId,
          rawInput,
          explicitTargetId,
          resolvedListing: resolvedListing!,
        });
        return pending;
      },
      layout: config.layout,
      openInlineConfirm: () => {},
      persistLayoutChange: () => {},
      pluginRegistry,
      setBaseCurrency: () => false,
    });
    await pending;
    expect(saved.get("600519")?.metadata.watchlists).toEqual(["w1", "w2"]);
    expect(savedWrites).toHaveLength(2);
    state.config.watchlists = allLists;

    // A changed query drops the late verification before any write.
    let release!: () => void;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });
    quoteGate = { wait: new Promise<void>((resolve) => { release = resolve; }), release: () => release(), started, startedPromise };
    const beforeStale = savedWrites.length;
    const stale = run({
      commandId: "add-portfolio",
      rawInput: "腾讯控股",
      explicitTargetId: "main",
      activeCollectionId: "main",
      resolvedListing: { key: "80700:HKEX", name: "腾讯控股-R", verify: { currency: "CNY", type: "EQUITY", companyId: "issuer:tencent" } },
    });
    await startedPromise;
    current = false;
    quoteGate.release();
    quoteGate = null;
    await stale;
    expect(savedWrites).toHaveLength(beforeStale);
    expect(opened).toHaveLength(0);
    current = true;

    // Offline verification and currency mismatches refuse the write with an explanation.
    quoteFailure = new Error("offline");
    const beforeOffline = savedWrites.length;
    await run({
      commandId: "add-watchlist",
      rawInput: "腾讯控股",
      explicitTargetId: "w1",
      resolvedListing: { key: "80700:HKEX", name: "腾讯控股-R", verify: { currency: "CNY", type: "EQUITY" } },
    });
    expect(savedWrites).toHaveLength(beforeOffline);
    expect(notices.at(-1)).toContain("Could not verify listing");
    quoteFailure = null;
    quoteCurrency = "HKD";
    await run({
      commandId: "add-watchlist",
      rawInput: "腾讯控股",
      explicitTargetId: "w1",
      resolvedListing: { key: "80700:HKEX", name: "腾讯控股-R", verify: { currency: "CNY", type: "EQUITY" } },
    });
    expect(savedWrites).toHaveLength(beforeOffline);
    quoteCurrency = "CNY";

    // AP opens the existing portfolio form after verification and adds no portfolio position itself.
    const tencentRmb = { key: "80700:HKEX", name: "腾讯控股-R", verify: { currency: "CNY", type: "EQUITY" } };
    const beforeAp = savedWrites.length;
    await run({
      commandId: "add-portfolio",
      rawInput: "腾讯控股",
      explicitTargetId: "main",
      activeCollectionId: "main",
      resolvedListing: tencentRmb,
    });
    expect(opened).toHaveLength(1);
    expect(opened[0]?.metadata).toMatchObject({ ticker: "80700", exchange: "HKEX", currency: "CNY" });
    // Opening and cancelling the form writes nothing.
    expect(savedWrites).toHaveLength(beforeAp);
    expect(saved.get("80700")).toBeUndefined();

    // Submitting the form uses the in-memory verified listing and writes membership in one step.
    const formActions = createCommandBarCollectionWorkflowActions({
      activeCollectionId: "main",
      activeTickerSymbol: null,
      dataProvider: provider,
      dispatch,
      getState: () => state,
      notify: () => {},
      persistConfig: () => {},
      pluginRegistry,
      setActiveCollection: () => {},
      tickerRepository: deps.tickerRepository,
    });
    await formActions.addTickerMembershipFromWorkflow({ portfolioId: "main", ticker: "80700" }, "80700", opened[0]);
    expect(saved.get("80700")?.metadata.portfolios).toEqual(["main"]);
    expect(savedWrites).toHaveLength(beforeAp + 1);
  });
});
