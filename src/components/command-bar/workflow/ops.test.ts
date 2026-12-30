import { describe, expect, setSystemTime, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { cloneLayout, createDefaultConfig, createPaneInstance, findPaneInstance, type LayoutConfig } from "../../../types/config";
import { AppContext, createInitialState, useFocusedTicker, usePaneTicker, type AppState } from "../../../state/app/context";
import { usePaneTickerIdentity, type PaneTickerIdentity } from "../../../state/hooks/pane-ticker";
import { createStaticAppStore } from "../../../test-support/app-store";
import { getLanguage, setLanguage } from "../../../i18n";
import { tickerDetailModule } from "../../../plugins/builtin/equities/ticker-detail";
import { buildQuoteMonitorSettingsDef, getQuoteMonitorPaneSettings } from "../../../plugins/builtin/equities/ticker-detail/settings";
import { buildPaneTemplateWorkflowRoute } from "../pane-templates/workflow-route";
import { useCommandBarPaneTemplateActions } from "../pane-templates/workflow";
import { buildTickerListingPicker } from "./ticker-listing-picker";
import { appendPaneTicker } from "../../../tickers/list";
import { boardKey } from "../../../plugins/builtin/equities/earnings/board-model";
import { earningsTitle, scopedSymbolsFromSettings } from "../../../plugins/builtin/equities/earnings/model";
import { PANE_LOCK_SETTING_KEY, updateTickerListPane } from "../../../pane-settings";
import { createTestDataProvider, createTestFinancials, createTestQuote } from "../../../test-support/data-provider";
import { applyPaneSettingFieldValue, createPaneTemplateOrThrow, prepareTickerListInput, resolveTickerInput, resolveTickerInputOrThrow, resolveTickerListInput } from "./ops";
import { reconcileBoundListing, tickerForInstrument } from "../../../core/state/app/instrument";
import { MarketDataCoordinator, setSharedMarketDataCoordinator } from "../../../market-data/coordinator";
import { createManualFrameDriver, DataFrameScheduler } from "../../../market-data/frame-scheduler";
import { buildQuoteKey } from "../../../market-data/selectors";
import type { TickerRecord } from "../../../types/ticker";
import { addPaneFloating, bringToFront } from "../../../layout/pane-manager/floating-actions";
import { JsonTickerRepository } from "../../../data/json-ticker-repository";
import { createTestTicker } from "../../../test-support/ticker";
import { sanitizeLayout } from "../../../data/config/layout";
import { AppPersistence } from "../../../data/app-persistence";
import { TickerRepository } from "../../../data/ticker-repository";
import { PluginRegistry } from "../../../plugins/registry";
import { PluginOffError } from "../../../plugins/plugin-off";
import { holdersModule } from "../../../plugins/builtin/filings/holders";
import { optionsPositioningModule } from "../../../plugins/builtin/derivatives/options-positioning";
import { buildRootShortcutFeedback } from "../routes/root/shortcut-feedback";
import { parseRootShortcutIntent } from "../routes/root/shortcuts";
import { CCASS_MARKET_PANE_ID, CCASS_MARKET_TEMPLATE_ID } from "../../../plugins/builtin/filings/holders/ccass-market-pane";
import { insiderModule } from "../../../plugins/builtin/filings/insider";
import { correlationModule } from "../../../plugins/builtin/quant/correlation";
import { RELATIONSHIP_GRAPH_PANE_ID } from "../../../plugins/builtin/quant/correlation/relationship/model";
import { chartComposerModule } from "../../../plugins/builtin/equities/chart-composer";
import { shortInterestModule } from "../../../plugins/builtin/filings/short-interest";
import { openTypedDescription } from "../commands/direct/runtime";

type TemplateDeps = Parameters<typeof createPaneTemplateOrThrow>[2];

/** The deps every workflow op takes, with just the registry members a test needs. */
function workflowDeps(state: AppState, registry: Record<string, unknown>) {
  return {
    dataProvider: createTestDataProvider({ id: "test" }),
    tickerRepository: new JsonTickerRepository(),
    dispatch: () => {},
    getState: () => state,
    pluginRegistry: registry as unknown as PluginRegistry,
  };
}

/** Deps for opening `template`, whose pane type is `pane`. */
function templateDeps(
  state: AppState,
  { template, pane, registry, ...deps }: {
    template: { id: string } & Record<string, unknown>;
    pane: { id: string } & Record<string, unknown>;
    registry?: Record<string, unknown>;
  } & Pick<TemplateDeps, "buildPaneInstance"> & Partial<TemplateDeps>,
): TemplateDeps {
  return {
    ...workflowDeps(state, {
      paneTemplates: new Map([[template.id, template]]),
      panes: new Map([[pane.id, pane]]),
      getPaneTemplatePluginId: () => undefined,
      getDisabledPaneTemplateOwner: () => null,
      events: { emit: () => {} },
      ...registry,
    }),
    placePaneInstance: () => {},
    ...deps,
  };
}

/** The command bar's pane commands with `activeTickerSymbol` in focus. An unexpected message or form fails the test. */
function templateActions(
  deps: TemplateDeps,
  activeTickerSymbol: string | null,
  options: Partial<Parameters<typeof useCommandBarPaneTemplateActions>[0]> = {},
) {
  const unexpected = (what: unknown) => { throw new Error(`Unexpected: ${JSON.stringify(what)}`); };
  let actions!: ReturnType<typeof useCommandBarPaneTemplateActions>;
  renderToStaticMarkup(createElement(() => {
    actions = useCommandBarPaneTemplateActions({
      env: { activeCollectionId: null, activeTickerSymbol, dispatch: () => {}, state: deps.getState() } as never,
      buildWorkflowDeps: () => deps,
      closeAll: () => {},
      executeCollectionCommand: () => {},
      notify: unexpected,
      openForm: unexpected,
      openModeRoute: unexpected,
      pluginRegistry: deps.pluginRegistry,
      ...options,
    });
    return null;
  }));
  return actions;
}

test("editing a pane ticker list keeps the scope, title and settings together", () => {
  const pane = createPaneInstance("earnings-calendar", { settings: { symbolsText: "aapl, msft", view: "table" } });
  const layout = { ...createDefaultConfig(":memory:").layout, instances: [pane] };
  const existing = scopedSymbolsFromSettings(pane.settings).symbols!;
  const symbols = appendPaneTicker(existing, "nvda")!;
  const edited = updateTickerListPane(layout, pane.instanceId, { symbols, title: earningsTitle(symbols) });
  expect(edited.instances[0]).toMatchObject({
    title: "ERN AAPL, MSFT, NVDA", settings: { symbols: ["AAPL", "MSFT", "NVDA"], symbolsText: "AAPL, MSFT, NVDA", view: "table" },
  });
  expect(scopedSymbolsFromSettings(edited.instances[0]?.settings).symbols).toEqual(symbols);
  const empty = updateTickerListPane(edited, pane.instanceId, { symbols: [], title: earningsTitle([]) });
  expect(empty.instances[0]).toMatchObject({ title: "Earnings Calendar", settings: { symbols: [], symbolsText: "", view: "table" } });
  expect(appendPaneTicker(scopedSymbolsFromSettings(empty.instances[0]?.settings).symbols!, "AMD")).toEqual(["AMD"]);
});

test("pane adds check the listing before the limit and keep distinct venues", () => {
  const symbols = ["AAPL", "0700.HK"];
  expect(appendPaneTicker(symbols, "aapl", 2, boardKey)).toBeNull();
  expect(appendPaneTicker(symbols, "0700:XHKG", 2, boardKey)).toBeNull();
  expect(() => appendPaneTicker(symbols, "MSFT", 2, boardKey)).toThrow("2 tickers");
  expect(appendPaneTicker(["SAN"], "SAN:EPA", 2, boardKey)).toEqual(["SAN", "SAN:EPA"]);
});

test("a list argument that names a watchlist, AI also a ticker, reads its symbols up to the function's maximum and says so", async () => {
  const state = createInitialState({ ...createDefaultConfig(":memory:"), watchlists: [{ id: "ai", name: "AI" }] });
  for (const symbol of ["NVDA", "AMD", "AVGO"]) state.tickers.set(symbol, createTestTicker(symbol, symbol, { watchlists: ["ai"] }));
  state.tickers.set("AI", createTestTicker("AI", "C3.ai"));
  const notes: string[] = [];
  expect(await resolveTickerListInput("ai", null, workflowDeps(state, {}), undefined, { minimum: 2, maximum: 2, notes })).toEqual(["NVDA", "AMD"]);
  expect(notes).toEqual(["Read ai as watchlist AI (3 symbols); the first 2 are read."]);
});

test("qualified command inputs persist each selected venue without copying existing holdings", async () => {
  for (const savedVenue of [null, "NASDAQ", "AMS"]) {
    const tickerRepository = new JsonTickerRepository();
    const state = createInitialState(createDefaultConfig(":memory:"));
    let saved: TickerRecord | undefined;
    if (savedVenue) {
      saved = await tickerRepository.createTicker(createTestTicker("ASML", "ASML Holding", {
        exchange: savedVenue,
        currency: savedVenue === "NASDAQ" ? "USD" : "EUR",
        portfolios: ["retirement"],
        positions: [{ portfolio: "retirement", shares: 10, avgCost: 500, broker: "manual", currency: savedVenue === "NASDAQ" ? "USD" : "EUR" }],
      }).metadata);
      state.tickers.set("ASML", saved);
    }
    const before = await tickerRepository.loadTicker("ASML");
    const deps = {
      getState: () => state,
      dispatch: (action: any) => { if (action.type === "UPDATE_TICKER") state.tickers.set(action.ticker.metadata.ticker, action.ticker); },
      pluginRegistry: { events: { emit: () => {} } } as any,
      tickerRepository,
      dataProvider: createTestDataProvider({ search: async () => ["NASDAQ", "AMS"].map(exchange => ({
        providerId: "cloud", symbol: "ASML", name: "ASML Holding", exchange,
        currency: exchange === "NASDAQ" ? "USD" : "EUR", type: "EQUITY",
      })) }),
    };
    // The listing the saved row is opens that row; the other venue's gets one of its own, holding nothing.
    const [nasdaq, amsterdam] = [savedVenue === "NASDAQ" ? "ASML" : "ASML:XNAS", savedVenue === "AMS" ? "ASML" : "ASML:XAMS"];
    const rowsBefore = await tickerRepository.loadAllTickers();
    for (const input of ["ASML:XNAS", "ASML:XNAS, asml:xnas", "ASML:NASDAQ, ASML:XNAS", "ASML:XNAS ASML:NASDAQ"]) {
      await expect(resolveTickerListInput(input, null, deps, undefined, { minimum: 2 })).rejects.toThrow("at least 2");
      expect(await tickerRepository.loadAllTickers()).toEqual(rowsBefore);
      expect(state.tickers.has("ASML:XNAS")).toBe(false);
    }
    // A list names the venue ASML's bare key leaves out on Amsterdam: alone it would read as the US line.
    expect(await resolveTickerListInput("ASML:XNAS ASML:XAMS ASML:NASDAQ", null, deps, undefined, { minimum: 2 }))
      .toEqual([nasdaq, "ASML:XAMS"]);
    for (const [typed, key, currency] of [["ASML:XNAS", nasdaq, "USD"], ["ASML:XAMS", amsterdam, "EUR"]] as const) {
      const selected = await resolveTickerInput(typed, null, null, deps, { preserveListingKey: true });
      expect(selected?.symbol).toBe(key);
      if (key === "ASML") expect(selected?.ticker).toBe(saved!);
      else expect(selected?.ticker.metadata).toMatchObject({ ticker: key, currency, positions: [], portfolios: [] });
    }
    expect((await tickerRepository.loadAllTickers()).map((row) => row.metadata.ticker).sort())
      .toEqual([nasdaq, amsterdam].sort());
    expect(await tickerRepository.loadTicker("ASML")).toEqual(before);
  }
});

test("a command given no symbol, a list or a code opens the rows saved for them, and adds none", async () => {
  const open = async (rows: Array<[key: string, exchange: string]>, run: (deps: Parameters<typeof resolveTickerInput>[3]) => Promise<unknown>) => {
    const tickerRepository = new JsonTickerRepository();
    const state = createInitialState(createDefaultConfig(":memory:"));
    for (const [key, exchange] of rows) state.tickers.set(key, await tickerRepository.createTicker(createTestTicker(key, key, { exchange, currency: "" }).metadata));
    const opened = await run({
      ...workflowDeps(state, { events: { emit: () => {} } }), tickerRepository,
      dataProvider: createTestDataProvider({ search: async (query) => (query.startsWith("600519")
        ? [{ providerId: "cloud", symbol: "600519", name: "Kweichow Moutai", exchange: "SSE", currency: "CNY", type: "EQUITY" }] : []) }),
    });
    return { opened, rows: (await tickerRepository.loadAllTickers()).map((row) => row.metadata.ticker).sort() };
  };
  const typed = (query: string | undefined, active: string | null = null) => async (deps: Parameters<typeof resolveTickerInput>[3]) => (
    (await resolveTickerInput(query, active, null, deps, { preserveListingKey: true }))?.symbol
  );
  for (const [key, exchange] of [["600519:SSE", "SSE"], ["600519", "SSE"], ["VOD", "LSE"], ["SAP:XETRA", "XETRA"], ["7203:TSE", "JPX"]] as const) {
    expect([key, await open([[key, exchange]], typed(undefined, key))]).toEqual([key, { opened: key, rows: [key] }]);
  }
  expect(await open([["600519:SSE", "SSE"]], typed("600519"))).toEqual({ opened: "600519:SSE", rows: ["600519:SSE"] });
  const both: Array<[string, string]> = [["600519:SSE", "SSE"], ["600519:XSHG", "SSE"]];
  for (const key of ["600519:SSE", "600519:XSHG"]) {
    expect(await open(both, typed(key))).toEqual({ opened: key, rows: ["600519:SSE", "600519:XSHG"] });
  }
  // QQ's list keeps the saved key, so its cards show the row's own holding.
  expect(await open([["600519:SSE", "SSE"], ["0700:HKEX", "HKEX"]], (deps) => resolveTickerListInput("600519:XSHG 0700.HK", null, deps)))
    .toEqual({ opened: ["600519:SSE", "0700:HKEX"], rows: ["0700:HKEX", "600519:SSE"] });
});

test("a counter a command row names is saved and published only once search, the quote and the saved rows agree", async () => {
  type Row = Partial<TickerRecord["metadata"]> & { ticker: string };
  type Step = "search" | "quote" | "rows" | "save";
  const run = async ({ rows = [], unread = [], search = "CNY", quote = "CNY", venue = "HKEX", staleAt, failsAt = [] }: {
    rows?: Row[]; unread?: Row[]; search?: string | null; quote?: string; venue?: string; staleAt?: Step; failsAt?: Step[];
  }) => {
    let current = true;
    let opening = false;
    const reach = (step: Step) => {
      if (step === staleAt) current = false;
      if (opening && failsAt.includes(step)) throw new Error(`${step} failed`);
    };
    class Store extends JsonTickerRepository {
      override async loadTickers(symbols: readonly string[]) { reach("rows"); return super.loadTickers(symbols); }
      override async createTicker(metadata: TickerRecord["metadata"]) { reach("save"); return super.createTicker(metadata); }
    }
    const tickerRepository = new Store();
    const state = createInitialState(createDefaultConfig(":memory:"));
    for (const [list, read] of [[rows, true], [unread, false]] as const) for (const { ticker, ...row } of list) {
      const saved = await tickerRepository.createTicker(createTestTicker(ticker, "Tencent", { exchange: "HKEX", currency: "CNY", ...row }).metadata);
      if (read) state.tickers.set(ticker, saved);
    }
    const before = await tickerRepository.loadAllTickers();
    const published: string[] = [];
    opening = true;
    const resolved = await resolveTickerInput("80700:HKEX", null, null, {
      ...workflowDeps(state, { events: { emit: (event: string) => { published.push(event); } } }),
      tickerRepository,
      dispatch: (action: { type: string }) => { published.push(action.type); },
      dataProvider: createTestDataProvider({
        search: async () => {
          reach("search");
          return search === null ? [] : [{ providerId: "test", symbol: "80700", exchange: venue, name: "Tencent", currency: search, type: "EQUITY" }];
        },
        getQuote: async () => { reach("quote"); return createTestQuote({ symbol: "80700", exchangeName: venue, currency: quote }); },
      }),
    }, { preserveListingKey: true, expectedListing: { key: "80700:HKEX", currency: "CNY", isCurrent: () => current } });
    const after = await tickerRepository.loadAllTickers();
    return { opened: resolved && [resolved.symbol, resolved.ticker.metadata.currency], published, changed: JSON.stringify(after) !== JSON.stringify(before) };
  };
  const nothing = { opened: null, published: [], changed: false };
  const added = { opened: ["80700:XHKG", "CNY"], published: ["UPDATE_TICKER", "ticker:added"], changed: true };
  const cnhContract = { brokerId: "test", symbol: "80700", currency: "CNH" };
  for (const [name, options, expected] of [
    ["search", {}, added], ["quote", { search: null }, added],
    // Brokers file these lines under CNH, and a blank says nothing.
    ["search in CNH", { search: "CNH" }, added], ["quote without a currency", { search: null, quote: "" }, added],
    ["saved in CNH", { rows: [{ ticker: "80700:HKEX", currency: "CNH", broker_contracts: [cnhContract] }] },
      { opened: ["80700:HKEX", "CNH"], published: ["UPDATE_TICKER"], changed: false }],
    ["saved under another spelling", { rows: [{ ticker: "80700.HK" }] }, { opened: ["80700.HK", "CNY"], published: ["UPDATE_TICKER"], changed: false }],
    ["search in HKD", { search: "HKD" }, nothing], ["quote in HKD", { search: null, quote: "HKD" }, nothing],
    ["search on another venue", { venue: "SGX" }, nothing], ["quote on another venue", { search: null, venue: "SGX" }, nothing],
    ["saved in HKD", { rows: [{ ticker: "80700:HKEX", currency: "HKD" }] }, nothing],
    ["saved on another venue", { rows: [{ ticker: "80700", exchange: "SGX" }] }, nothing],
    ["contract in HKD", { rows: [{ ticker: "80700", broker_contracts: [{ ...cnhContract, currency: "HKD" }] }] }, nothing],
    ["contract in HKD under another spelling", { rows: [{ ticker: "80700.HK", broker_contracts: [{ ...cnhContract, currency: "HKD" }] }] }, nothing],
    ["HKD row this app has not read", { unread: [{ ticker: "80700:HKEX", currency: "HKD" }] }, nothing],
    ["HKD row not read, by quote", { search: null, unread: [{ ticker: "80700", currency: "HKD" }] }, nothing],
    ["edited during search", { staleAt: "search" }, nothing], ["edited during the quote", { search: null, staleAt: "quote" }, nothing],
    // A failure anywhere is the same answer, which the caller words for the user.
    ["search and quote fail", { failsAt: ["search", "quote"] }, nothing], ["the saved rows cannot be read", { failsAt: ["rows"] }, nothing],
    ["the save fails", { failsAt: ["save"] }, nothing], ["the quote's save fails", { search: null, failsAt: ["save"] }, nothing],
    ["edited before the save", { staleAt: "rows" }, nothing], ["edited before the quote's save", { search: null, staleAt: "rows" }, nothing],
  ] as Array<[string, Parameters<typeof run>[0], unknown]>) {
    expect([name, await run(options)]).toEqual([name, expected]);
  }
});

test("command ticker resolution persists the verified future without switching to a saved equity", async () => {
  const state = createInitialState(createDefaultConfig(":memory:"));
  const equity: TickerRecord = createTestTicker("ESF", "Eurotech", { exchange: "MTA", currency: "EUR", portfolios: ["long-term"] });
  state.tickers.set("ESF", equity);
  const original = structuredClone(equity);
  const created: TickerRecord[] = [];
  const resolved = await resolveTickerInput(" es=f ", "ESF", null, {
    getState: () => state,
    dispatch: () => {},
    pluginRegistry: { events: { emit: () => {} } } as any,
    tickerRepository: {
      loadTicker: async (symbol: string) => state.tickers.get(symbol) ?? null,
      createTicker: async (metadata: TickerRecord["metadata"]) => {
        const ticker = { metadata };
        created.push(ticker);
        return ticker;
      },
    } as any,
    dataProvider: createTestDataProvider({
      search: async () => [{ providerId: "test", symbol: "ESF", name: "Eurotech", exchange: "MTA", type: "EQUITY" }],
      getQuote: async (symbol) => ({
        symbol, name: "S&P 500 Futures", exchangeName: "CME", currency: "USD",
        price: 6000, lastUpdated: Date.now(), change: 0, changePercent: 0,
      }),
    }),
  });
  expect(resolved).toMatchObject({ symbol: "ES=F", source: "provider", created: true });
  expect(created[0]?.metadata).toMatchObject({ ticker: "ES=F", assetCategory: "FUTURE", currency: "USD", exchange: "CME" });
  expect(equity).toEqual(original);
});

// `DES SOL-USD` and Enter while its search was out (held 6 s): the bar stayed open, took the next key into its query
// (`DES SOL-USDl`), and the pane opened under it, or not at all.
test("a typed DES closes the bar before its ticker resolves, then opens it, or its search when none resolves", async () => {
  const steps: string[] = [];
  const run = (answer: Promise<string | null>) => openTypedDescription({
    resolve: () => answer,
    close: () => steps.push("close"),
    progress: () => {
      steps.push("progress");
      return () => steps.push("clear progress");
    },
    open: (ticker) => steps.push(`open ${ticker}`),
    search: () => steps.push("search"),
  });
  let settle!: (ticker: string | null) => void;
  const held = run(new Promise((resolve) => { settle = resolve; }));
  expect(steps).toEqual(["progress", "close"]);
  settle("SOL-USD");
  await held;
  expect(steps).toEqual(["progress", "close", "clear progress", "open SOL-USD"]);
  steps.length = 0;
  await run(Promise.resolve(null));
  await run(Promise.reject(new Error("search unreachable")));
  expect(steps).toEqual(["progress", "close", "clear progress", "search", "progress", "close", "clear progress", "search"]);
});

describe("createPaneTemplateOrThrow", () => {
  // CHOKE belongs to one plugin and opens a chart, a pane of another: with
  // that one off, the chart would be added and then hidden.
  test("refuses a template whose pane belongs to a switched-off plugin, naming it", async () => {
    const persistence = new AppPersistence(":memory:");
    const registry = new PluginRegistry(createTestDataProvider(), new TickerRepository(persistence.tickers), persistence);
    try {
      const state = createInitialState({ ...createDefaultConfig(":memory:"), disabledPlugins: ["charts"] });
      registry.bindHost({ getConfig: () => state.config });
      await registry.register({
        id: "maps", name: "Maps", version: "1.0.0",
        paneTemplates: [{ id: "choke", paneId: "chart", label: "Chokepoints", description: "Chokepoints" }],
      });
      await registry.register({
        id: "charts", name: "Charts", version: "1.0.0",
        panes: [{ id: "chart", name: "Chart", component: () => null, defaultPosition: "right" }],
      });
      const built: string[] = [];
      const opening = createPaneTemplateOrThrow("choke", undefined, {
        ...workflowDeps(state, {}),
        pluginRegistry: registry,
        buildPaneInstance: (paneId) => { built.push(paneId); return null; },
        placePaneInstance: () => {},
      });
      await expect(opening).rejects.toBeInstanceOf(PluginOffError);
      await expect(opening).rejects.toMatchObject({ plugin: { id: "charts" }, message: "Turn on Charts to open Chokepoints." });
      expect(built).toEqual([]);
    } finally {
      registry.destroy();
      persistence.close();
    }
  });

  test("treats createInstance null as cancellation and does not create a pane", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-workflow-ops-test");
    const state = createInitialState(config);
    const buildCalls: unknown[] = [];
    const placeCalls: unknown[] = [];

    await createPaneTemplateOrThrow("cancelled-pane", undefined, templateDeps(state, {
      template: {
        id: "cancelled-pane",
        paneId: "test-pane",
        label: "Cancelled Pane",
        description: "Should cancel cleanly",
        createInstance: async () => null,
      },
      pane: { id: "test-pane", name: "Test Pane", component: () => null, defaultPosition: "right" },
      buildPaneInstance: (...args) => {
        buildCalls.push(args);
        return { instanceId: "test-pane:1", paneId: "test-pane", title: "Broken Pane" };
      },
      placePaneInstance: (...args) => {
        placeCalls.push(args);
      },
    }));

    expect(buildCalls).toHaveLength(0);
    expect(placeCalls).toHaveLength(0);
  });

  test("a comparison stages listings until the template accepts two distinct markets or counters", async () => {
    const state = createInitialState(createDefaultConfig(":memory:"));
    const tickerRepository = new JsonTickerRepository();
    const added: string[] = [];
    const updated: string[] = [];
    const placed: string[][] = [];
    let cancel = true;
    const template = {
      id: "comparison", paneId: "chart", label: "Comparison",
      shortcut: { prefix: "CMP", argPlaceholder: "tickers" },
      headless: { argument: { kind: "tickers", minimum: 2 } },
      createInstance: (_context: unknown, { symbols }: { symbols: string[] }) => cancel ? null : { settings: { symbols } },
    };
    for (const [symbol, exchange] of [["600519", "SSE"], ["688825", "SSE"], ["0700", "HKEX"], ["80700", "HKEX"]] as const) {
      const key = symbol + ":" + exchange;
      const row = await tickerRepository.createTicker(createTestTicker(key, symbol, {
        exchange, currency: symbol === "0700" ? "HKD" : "CNY",
      }).metadata);
      state.tickers.set(key, row);
    }
    const deps = templateDeps(state, {
      template, tickerRepository,
      pane: { id: "chart" },
      dispatch: action => { if (action.type === "UPDATE_TICKER") updated.push(action.ticker.metadata.ticker); },
      registry: { events: { emit: (_: string, data: { symbol: string }) => added.push(data.symbol) } },
      buildPaneInstance: (pane, options) => createPaneInstance(pane, options),
      placePaneInstance: pane => { placed.push(pane.settings?.symbols as string[]); },
    });
    const open = (tickers: string) => createPaneTemplateOrThrow(template.id, { values: { tickers } }, deps);
    for (const input of ["600519:SSE, 600519:XSHG", "６００５１９：ＸＳＨＧ，６００５１９：ＳＳＥ", "0700:HKEX, 0700:XHKG"]) {
      await expect(open(input)).rejects.toThrow("at least 2");
    }
    await expect(open("600519:SSE, TOPIX")).rejects.toThrow();
    await open("600519:SSE, 688825:SSE");
    expect(await tickerRepository.loadAllTickers()).toHaveLength(4);
    expect([added, updated, placed]).toEqual([[], [], []]);

    cancel = false;
    await open("0700:HKEX, 80700:HKEX");
    expect(placed).toEqual([["0700:HKEX", "80700:HKEX"]]);
    expect(await tickerRepository.loadAllTickers()).toHaveLength(4);
    expect([added, updated]).toEqual([[], []]);
  });

  test("a comparison keeps holdings saved while its tickers were looked up, and one it cannot save opens no pane", async () => {
    const state = createInitialState(createDefaultConfig(":memory:"));
    const tickerRepository = new JsonTickerRepository();
    const placed: unknown[] = [];
    const deps = templateDeps(state, {
      template: {
        id: "comparison", paneId: "chart", label: "Comparison",
        shortcut: { prefix: "CMP", argPlaceholder: "tickers" },
        headless: { argument: { kind: "tickers", minimum: 2 } },
        createInstance: () => ({}),
      },
      tickerRepository,
      pane: { id: "chart" },
      dispatch: action => { if (action.type === "UPDATE_TICKER") state.tickers.set(action.ticker.metadata.ticker, action.ticker); },
      dataProvider: createTestDataProvider({ search: async (query) => [{
        providerId: "test", symbol: query.split(":")[0]!, name: `${query} Inc`, type: "EQUITY",
        ...(query.startsWith("600519") ? { exchange: "SSE", currency: "CNY" } : { exchange: "NASDAQ", currency: "USD" }),
      }] }),
      buildPaneInstance: (pane, options) => createPaneInstance(pane, options),
      placePaneInstance: pane => { placed.push(pane); },
    });

    const list = await prepareTickerListInput("SPY:XNAS, VXX:XNAS", null, deps, undefined, { minimum: 2 });
    expect(await tickerRepository.loadAllTickers()).toEqual([]);
    const position = { portfolio: "main", shares: 10, avgCost: 500, broker: "manual", currency: "USD" };
    await tickerRepository.createTicker(createTestTicker("SPY:XNAS", "SPY", {
      exchange: "NASDAQ", portfolios: ["main"], positions: [position],
    }).metadata);
    await list.commit!();
    for (const row of [await tickerRepository.loadTicker("SPY:XNAS"), state.tickers.get("SPY:XNAS")]) {
      expect(row?.metadata).toMatchObject({ portfolios: ["main"], positions: [position] });
    }
    expect((await tickerRepository.loadTicker("VXX:XNAS"))?.metadata).toMatchObject({ portfolios: [], positions: [] });

    // A row found under another spelling of its key gets its missing currency, and keeps what it holds.
    await tickerRepository.createTicker(createTestTicker("600519:SSE", "Kweichow Moutai", {
      exchange: "SSE", currency: "", portfolios: ["main"], positions: [position],
    }).metadata);
    expect(await resolveTickerListInput("600519:XSHG, VXX:XNAS", null, deps, undefined, { minimum: 2 })).toEqual(["600519:SSE", "VXX:XNAS"]);
    expect((await tickerRepository.loadTicker("600519:SSE"))?.metadata).toMatchObject({ currency: "CNY", positions: [position] });
    expect(await tickerRepository.loadTicker("600519:XSHG")).toBeNull();

    // A row deleted meanwhile stays deleted, one the lookup filled in and one it only read. The new ticker is saved.
    await tickerRepository.createTicker(createTestTicker("600519:SSE", "Kweichow Moutai", { exchange: "SSE", currency: "" }).metadata);
    state.tickers.clear();
    const lateDelete = await prepareTickerListInput("600519:XSHG, VXX:XNAS, IWM:XNAS", null, deps, undefined, { minimum: 2 });
    for (const key of ["600519:SSE", "VXX:XNAS"]) await tickerRepository.deleteTicker(key);
    await lateDelete.commit!();
    expect((await tickerRepository.loadAllTickers()).map((ticker) => ticker.metadata.ticker).sort()).toEqual(["IWM:XNAS", "SPY:XNAS"]);
    expect([...state.tickers.keys()]).toEqual(["IWM:XNAS"]);

    tickerRepository.saveTicker = async () => { throw new Error("database or disk is full"); };
    await expect(createPaneTemplateOrThrow("comparison", { arg: "QQQ:XNAS, TQQQ:XNAS" }, deps)).rejects.toThrow("disk is full");
    expect([placed, state.tickers.has("QQQ:XNAS")]).toEqual([[], false]);
  });

  test("CORR alone opens its own matrix with a ticker in focus, and saves none", async () => {
    const template = correlationModule.paneTemplates!.find((entry) => entry.id === "correlation-pane")!;
    const opened = Promise.withResolvers<unknown>();
    const deps = templateDeps(createInitialState(createDefaultConfig(":memory:")), {
      template: template as never,
      pane: { id: template.paneId },
      registry: {
        allPlugins: new Map(),
        createPaneFromTemplateAsync: (id: string, options?: { symbols?: string[] }) => createPaneTemplateOrThrow(id, options, deps),
      },
      buildPaneInstance: (pane, options) => createPaneInstance(pane, options),
      placePaneInstance: pane => opened.resolve(pane.settings?.symbols),
    });
    templateActions(deps, "SPY", { openForm: () => opened.reject(new Error("asked for a ticker")) })
      .createPaneTemplateItem(template, { shortcutExecution: true }).action();
    expect(await opened.promise).toEqual(["AAPL", "MSFT", "NVDA", "AMD"]);
    expect(await deps.tickerRepository.loadAllTickers()).toEqual([]);
  });

  test("uses an explicit shared symbol instead of the recipient's active ticker", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-workflow-ops-test");
    const state = createInitialState(config);
    const msft: TickerRecord = createTestTicker("MSFT", "Microsoft", { broker_contracts: [] });
    state.tickers.set("MSFT", msft);
    let createdSymbol: string | null | undefined;

    await createPaneTemplateOrThrow("ticker-pane", { symbol: "MSFT" }, templateDeps(state, {
      template: {
        id: "ticker-pane",
        paneId: "ticker-view",
        label: "Ticker View",
        description: "Ticker View",
        shortcut: { prefix: "TV", argPlaceholder: "ticker", argKind: "ticker" },
        createInstance: (_context: unknown, options: { symbol?: string } | undefined) => {
          createdSymbol = options?.symbol;
          return { binding: { kind: "fixed", symbol: options?.symbol ?? "" } };
        },
      },
      pane: { id: "ticker-view", name: "Ticker View", component: () => null, defaultPosition: "right" },
      buildPaneInstance: () => ({ instanceId: "ticker-view:1", paneId: "ticker-view" }),
    }));

    expect(createdSymbol).toBe("MSFT");
  });

  test("HP alone opens the saved row in focus, and adds no second row under another spelling of its venue", async () => {
    const template = tickerDetailModule.paneTemplates!.find((entry) => entry.id === "historical-prices-pane")!;
    const config = createDefaultConfig("/tmp/gloomberb-workflow-ops-test");
    const layout = cloneLayout(config.layout);
    layout.instances = [{ instanceId: "research:1", paneId: "ticker-research", binding: { kind: "fixed", symbol: "600519:SSE" } }] as never;
    layout.dockRoot = { kind: "pane", instanceId: "research:1" };
    const state = createInitialState({ ...config, layout });
    state.focusedPaneId = "research:1";
    const tickerRepository = new JsonTickerRepository();
    const saved = await tickerRepository.createTicker(createTestTicker("600519:SSE", "Kweichow Moutai", {
      exchange: "SSE", currency: "CNY", portfolios: ["main"],
      positions: [{ portfolio: "main", shares: 10, avgCost: 1200, broker: "manual", currency: "CNY" }],
    }).metadata);
    state.tickers.set("600519:SSE", saved);
    const before = await tickerRepository.loadAllTickers();
    const bindings: unknown[] = [];
    const deps = templateDeps(state, {
      template: template as never,
      pane: { id: template.paneId, name: "Historical Prices", component: () => null, defaultPosition: "right" },
      registry: { getPaneTemplatePluginId: () => "ticker-core", allPlugins: new Map() },
      buildPaneInstance: (paneId: string, options?: { binding?: unknown }) => {
        bindings.push(options?.binding);
        return { instanceId: "hp:1", paneId };
      },
      tickerRepository,
    });
    const opened = Promise.withResolvers<void>();
    Object.assign(deps.pluginRegistry, {
      createPaneFromTemplateAsync: async (id: string, options?: Parameters<typeof createPaneTemplateOrThrow>[1]) => {
        const opening = createPaneTemplateOrThrow(id, options, deps);
        opened.resolve(opening);
        await opening;
      },
    });
    const actions = templateActions(deps, "600519:SSE", {
      notify: (body) => { opened.reject(new Error(body)); },
      openModeRoute: () => { opened.reject(new Error("asked for a ticker")); },
    });

    await actions.createPaneTemplateItem(template).action();
    await opened.promise;

    expect(bindings).toMatchObject([{ kind: "fixed", symbol: "600519:SSE" }]);
    expect(await tickerRepository.loadAllTickers()).toEqual(before);
  });

  // JOBS, CALLS and CDS open market-wide when nothing was named, so an empty
  // arg must neither fail to resolve nor quietly inherit the focused ticker.
  test("opens an optional-ticker template unbound, ignoring the focused ticker", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-workflow-ops-test");
    const layout = cloneLayout(config.layout);
    layout.instances = [{
      instanceId: "quote-monitor:1",
      paneId: "quote-monitor",
      binding: { kind: "fixed", symbol: "TSLA" },
    }] as never;
    const state = createInitialState({ ...config, layout });
    state.focusedPaneId = "quote-monitor:1";
    const tsla: TickerRecord = createTestTicker("TSLA", "Tesla", { broker_contracts: [] });
    state.tickers.set("TSLA", tsla);
    let createdOptions: { symbol?: string } | undefined | null = null;
    let createdBinding: unknown = "unset";

    await createPaneTemplateOrThrow("jobs-pane", undefined, templateDeps(state, {
      template: {
        id: "jobs-pane",
        paneId: "jobs",
        label: "Hiring",
        description: "Hiring",
        shortcut: { prefix: "JOBS", argPlaceholder: "ticker", argKind: "ticker", argOptional: true },
        createInstance: (_context: unknown, options: { symbol?: string } | undefined) => {
          createdOptions = options;
          return { instanceId: "jobs:home", title: "Hiring", placement: "floating" };
        },
      },
      pane: { id: "jobs", name: "Hiring", component: () => null, defaultPosition: "right" },
      buildPaneInstance: (_paneType: string, options?: { binding?: unknown }) => {
        createdBinding = options?.binding;
        return { instanceId: "jobs:home", paneId: "jobs" };
      },
    }));

    expect(createdOptions?.symbol).toBeUndefined();
    expect(createdBinding).toBeUndefined();
  });

  // INS alone with no ticker active opens the market's insider buying; with
  // one active it still opens on that ticker.
  test("opens INS without a ticker only when none is named or active", async () => {
    const template = insiderModule.paneTemplates![0]!;
    const open = async (focused: string | null) => {
      const config = createDefaultConfig("/tmp/gloomberb-workflow-ops-test");
      const layout = cloneLayout(config.layout);
      layout.instances = [{ instanceId: "quote-monitor:1", paneId: "quote-monitor", binding: { kind: "fixed", symbol: "TSLA" } }] as never;
      const state = createInitialState({ ...config, layout });
      state.focusedPaneId = focused;
      state.tickers.set("TSLA", createTestTicker("TSLA", "Tesla", { broker_contracts: [] }));
      const built: unknown[] = [];
      await createPaneTemplateOrThrow(template.id, undefined, templateDeps(state, {
        template: template as never,
        pane: { id: "insider", name: "Insider", component: () => null, defaultPosition: "right" },
        buildPaneInstance: (_paneType: string, options?: { binding?: unknown; title?: string }) => {
          built.push({ binding: options?.binding, title: options?.title });
          return { instanceId: "insider:1", paneId: "insider" };
        },
      }));
      return built;
    };

    // Bound to nothing, or the app would link it to the focused list.
    expect(await open(null)).toEqual([{ binding: { kind: "none" }, title: "Insider Activity" }]);
    expect(await open("quote-monitor:1")).toMatchObject([{ binding: { kind: "fixed", symbol: "TSLA" }, title: "INS TSLA" }]);
  });

  // A company function refused for an index or a fund says what the ticker is;
  // a refusal for any other reason keeps the generic line.
  test("names what an uncovered ticker is when a company-only template refuses it", async () => {
    const template = insiderModule.paneTemplates![0]!;
    const open = (symbol: string, canCreate?: () => boolean) => {
      const state = createInitialState(createDefaultConfig("/tmp/gloomberb-workflow-ops-test"));
      const assetCategory = { "^VIX": "IND", VOO: "ETF" }[symbol] ?? "STK";
      state.tickers.set(symbol, createTestTicker(symbol, symbol, { broker_contracts: [], assetCategory }));
      return createPaneTemplateOrThrow(template.id, { symbol }, templateDeps(state, {
        template: { ...template, ...(canCreate ? { canCreate } : {}) } as never,
        pane: { id: "insider", name: "Insider", component: () => null, defaultPosition: "right", instruments: ["equity"] },
        buildPaneInstance: () => ({ instanceId: "insider:1", paneId: "insider" }),
      }));
    };
    await expect(open("^VIX")).rejects.toThrow("INS covers companies only, and ^VIX is an index.");
    await expect(open("VOO")).rejects.toThrow("INS covers companies only, and VOO is an ETF.");
    await expect(open("AAPL", () => false)).rejects.toThrow("Can't create insider right now.");
  });

  test("reconciles an existing EQUITY pane binding once the listing quote reports ETF", async () => {
    const staleListing = { name: "Fullgoal CSI 300ETF", exchange: "SZSE", type: "EQUITY" };
    const savedStale = createTestTicker("159300:XSHE", "Fullgoal CSI 300ETF", {
      exchange: "SZSE",
      currency: "",
      assetCategory: "EQUITY",
      broker_contracts: [],
    });
    const etfQuote = {
      symbol: "159300",
      name: "Fullgoal CSI 300 Index ETF",
      listingExchangeName: "SZSE",
      exchangeName: "SHE",
      currency: "CNY",
      instrumentType: "ETF",
      price: 4.12,
      change: 0.04,
      changePercent: 0.98,
      lastUpdated: Date.now(),
    };

    // Quote overrides a stale EQUITY listing binding and fills missing currency.
    expect(tickerForInstrument(savedStale, null, staleListing, etfQuote)?.metadata).toMatchObject({
      exchange: "SZSE",
      currency: "CNY",
      assetCategory: "ETF",
    });
    expect(reconcileBoundListing(staleListing, savedStale, etfQuote)).toEqual({
      name: "Fullgoal CSI 300ETF",
      exchange: "SZSE",
      type: "ETF",
      currency: "CNY",
    });

    // A refreshed same-venue saved ticker also heals the stale listing without waiting for a quote.
    const savedRefreshed = createTestTicker("159300:XSHE", "Fullgoal CSI 300 Index ETF", {
      exchange: "SZSE",
      currency: "CNY",
      assetCategory: "ETF",
      broker_contracts: [],
    });
    expect(tickerForInstrument(savedRefreshed, null, staleListing)?.metadata).toMatchObject({
      exchange: "SZSE",
      currency: "CNY",
      assetCategory: "ETF",
    });

    // Cross-venue isolation: a NASDAQ saved ticker or quote must not leak onto an AMS binding.
    const savedNasdaq = createTestTicker("ASML", "ASML Holding", {
      exchange: "NASDAQ",
      currency: "USD",
      assetCategory: "ETF",
      broker_contracts: [],
    });
    const amsListing = { name: "ASML Holding", exchange: "AMS", type: "EQUITY" };
    expect(tickerForInstrument(savedNasdaq, null, amsListing, {
      listingExchangeName: "NASDAQ",
      currency: "USD",
      instrumentType: "ETF",
    })?.metadata).toMatchObject({
      exchange: "AMS",
      currency: "",
      assetCategory: "EQUITY",
    });

    // Stocks stay equities and already-known ETFs are never downgraded back to EQUITY.
    const stockQuote = { listingExchangeName: "SSE", currency: "CNY", instrumentType: "Common Stock" };
    const stockTicker = createTestTicker("600519:XSHG", "Kweichow Moutai", {
      exchange: "SSE",
      currency: "",
      assetCategory: "EQUITY",
      broker_contracts: [],
    });
    expect(tickerForInstrument(stockTicker, null, { name: "Kweichow Moutai", exchange: "SSE", type: "EQUITY" }, stockQuote)?.metadata).toMatchObject({
      currency: "CNY",
      assetCategory: "EQUITY",
    });
    expect(reconcileBoundListing(
      { name: "Fullgoal CSI 300 Index ETF", exchange: "SZSE", type: "ETF", currency: "CNY" },
      savedStale,
      { listingExchangeName: "SZSE", currency: "CNY", instrumentType: "EQUITY" },
    )).toMatchObject({ type: "ETF", currency: "CNY" });

    // A broker contract without secType on an empty or SMART-unresolved venue keeps the saved assetCategory.
    const savedSmartEtf = createTestTicker("SPY", "SPDR S&P 500 ETF", {
      exchange: "SMART",
      currency: "USD",
      assetCategory: "ETF",
      broker_contracts: [],
    });
    expect(tickerForInstrument(savedSmartEtf, {
      brokerId: "ibkr",
      symbol: "SPY",
      exchange: "SMART",
    })?.metadata).toMatchObject({
      exchange: "",
      currency: "USD",
      assetCategory: "ETF",
    });
    const savedNasdaqEtf = createTestTicker("QQQ", "Invesco QQQ Trust", {
      exchange: "NASDAQ",
      currency: "USD",
      assetCategory: "ETF",
      broker_contracts: [],
    });
    expect(tickerForInstrument(savedNasdaqEtf, {
      brokerId: "ibkr",
      symbol: "QQQ",
      exchange: "SMART",
      currency: "EUR",
    })?.metadata).toMatchObject({
      exchange: "",
      currency: "EUR",
      assetCategory: "ETF",
    });
    expect(tickerForInstrument(savedNasdaqEtf, {
      brokerId: "ibkr",
      symbol: "QQQ",
      exchange: "",
    })?.metadata).toMatchObject({
      exchange: "",
      currency: "USD",
      assetCategory: "ETF",
    });

    // End-to-end: from a pane already bound with EQUITY, once the coordinator holds the ETF quote,
    // company-only functions refuse it as an ETF, template guards see only assetCategory/currency
    // patched onto the saved record, and newly opened panes inherit the reconciled listing.
    const coordinator = new MarketDataCoordinator(createTestDataProvider({
      getQuote: async () => etfQuote,
    }));
    setSharedMarketDataCoordinator(coordinator);
    try {
      await coordinator.loadQuote({ symbol: "159300:XSHE", exchange: "SZSE", instrument: null });
      const savedContract = { brokerId: "ibkr", brokerInstanceId: "ibkr-1", conId: 101, symbol: "159300", exchange: "SZSE", currency: "CNY" };
      const savedPosition = { portfolio: "main", shares: 100, avgCost: 4, broker: "ibkr", brokerInstanceId: "ibkr-1", brokerContractId: 101, currency: "CNY" };
      const savedWithHoldings = createTestTicker("159300:XSHE", "Saved CSI 300 Name", {
        exchange: "SZSE",
        currency: "",
        assetCategory: "EQUITY",
        broker_contracts: [savedContract],
        positions: [savedPosition],
      });
      const config = createDefaultConfig("/tmp/gloomberb-workflow-ops-test");
      const layout = cloneLayout(config.layout);
      layout.instances = [{
        instanceId: "ticker-detail-pane:1",
        paneId: "ticker-detail-pane",
        binding: { kind: "fixed", symbol: "159300:XSHE", instrument: null, listing: staleListing },
      }] as never;
      const state = createInitialState({ ...config, layout });
      state.focusedPaneId = "ticker-detail-pane:1";
      state.tickers.set("159300:XSHE", savedWithHoldings);

      const insTemplate = insiderModule.paneTemplates![0]!;
      await expect(createPaneTemplateOrThrow(insTemplate.id, undefined, templateDeps(state, {
        template: insTemplate as never,
        pane: { id: "insider", name: "Insider", component: () => null, defaultPosition: "right", instruments: ["equity"] },
        buildPaneInstance: () => ({ instanceId: "insider:1", paneId: "insider" }),
      }))).rejects.toThrow("INS covers companies only, and 159300:XSHE is an ETF.");

      let createdBinding: unknown = null;
      let canCreateTicker: TickerRecord | undefined;
      let createInstanceTicker: TickerRecord | undefined;
      await createPaneTemplateOrThrow("chart-pane", undefined, templateDeps(state, {
        template: {
          id: "chart-pane",
          paneId: "chart",
          label: "Chart",
          description: "Chart",
          shortcut: { prefix: "CH", argPlaceholder: "ticker", argKind: "ticker" },
          canCreate: (_context: unknown, opts?: { ticker?: TickerRecord }) => {
            canCreateTicker = opts?.ticker;
            return true;
          },
          createInstance: (context: { activeTicker: string | null }, opts?: { ticker?: TickerRecord }) => {
            createInstanceTicker = opts?.ticker;
            return {
              binding: { kind: "fixed", symbol: context.activeTicker ?? "" },
            };
          },
        },
        pane: { id: "chart", name: "Chart", component: () => null, defaultPosition: "right" },
        buildPaneInstance: (_paneType: string, opts?: { binding?: unknown }) => {
          createdBinding = opts?.binding;
          return { instanceId: "chart:1", paneId: "chart" };
        },
      }));
      expect(canCreateTicker?.metadata).toMatchObject({
        name: "Saved CSI 300 Name",
        exchange: "SZSE",
        currency: "CNY",
        assetCategory: "ETF",
        broker_contracts: [savedContract],
        positions: [savedPosition],
      });
      expect(createInstanceTicker).toBe(canCreateTicker);
      expect(createdBinding).toEqual({
        kind: "fixed",
        symbol: "159300:XSHE",
        instrument: null,
        listing: { name: "Fullgoal CSI 300ETF", exchange: "SZSE", type: "ETF", currency: "CNY" },
      });
    } finally {
      setSharedMarketDataCoordinator(null);
      coordinator.destroy();
    }
  });

  test("usePaneTicker and useFocusedTicker keep stable object references across re-renders with stripped cached financials", async () => {
    const testWindow = new Window({ url: "https://gloom.test/" });
    const prev = {
      window: globalThis.window,
      document: globalThis.document,
      HTMLElement: globalThis.HTMLElement,
      Node: globalThis.Node,
      IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
    };
    Object.assign(globalThis, {
      window: testWindow,
      document: testWindow.document,
      HTMLElement: testWindow.HTMLElement,
      Node: testWindow.Node,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const container = testWindow.document.createElement("div");
    testWindow.document.body.appendChild(container);
    let root: Root | null = null;
    try {
      const checkStable = async (state: AppState, paneId: string, expectedError?: string) => {
        const store = createStaticAppStore(state);
        const paneSnapshots: Array<ReturnType<typeof usePaneTicker>> = [];
        const focusedSnapshots: Array<ReturnType<typeof useFocusedTicker>> = [];
        function Probe({ tick }: { tick: number }) {
          void tick;
          paneSnapshots.push(usePaneTicker(paneId));
          focusedSnapshots.push(useFocusedTicker());
          return null;
        }
        await act(async () => {
          root = createRoot(container as unknown as Element);
          root.render(createElement(AppContext.Provider, { value: store }, createElement(Probe, { tick: 0 })));
        });
        await act(async () => {
          root!.render(createElement(AppContext.Provider, { value: store }, createElement(Probe, { tick: 1 })));
        });
        expect(paneSnapshots.length).toBeGreaterThanOrEqual(2);
        const lastPane = paneSnapshots.at(-1)!;
        const prevPane = paneSnapshots.at(-2)!;
        const lastFocused = focusedSnapshots.at(-1)!;
        const prevFocused = focusedSnapshots.at(-2)!;
        expect(lastPane).toBe(prevPane);
        expect(lastPane.financials).toBe(prevPane.financials);
        expect(lastFocused).toBe(prevFocused);
        expect(lastFocused.financials).toBe(prevFocused.financials);
        expect(lastPane.error).toBe(expectedError);
        expect(lastPane.financials?.quote).toBeUndefined();
        expect(lastPane.financials?.priceHistory).toEqual([]);
        await act(async () => root!.unmount());
        root = null;
      };

      // Case 1: ambiguous broker contracts (contract === undefined, useTickerFinancials(null, null) is null).
      const ambiguousConfig = createDefaultConfig("/tmp/gloomberb-workflow-ops-test");
      const ambiguousLayout = cloneLayout(ambiguousConfig.layout);
      ambiguousLayout.instances = [{
        instanceId: "pane:ambiguous",
        paneId: "ticker-detail-pane",
        binding: { kind: "fixed", symbol: "DUAL" },
      }] as never;
      const ambiguousState = createInitialState({ ...ambiguousConfig, layout: ambiguousLayout });
      ambiguousState.focusedPaneId = "pane:ambiguous";
      ambiguousState.tickers.set("DUAL", createTestTicker("DUAL", "Dual Contract", {
        assetCategory: "FUT",
        broker_contracts: [
          { brokerId: "ibkr", brokerInstanceId: "same", conId: 101, symbol: "DUAL", secType: "FUT", lastTradeDateOrContractMonth: "20261218" },
          { brokerId: "ibkr", brokerInstanceId: "same", conId: 202, symbol: "DUAL", secType: "FUT", lastTradeDateOrContractMonth: "20270319" },
        ],
      }));
      ambiguousState.financials.set("DUAL", createTestFinancials({
        quote: { symbol: "DUAL", name: "Dual", price: 10, change: 0, changePercent: 0, lastUpdated: Date.now() },
        priceHistory: [{ date: new Date("2026-12-01T00:00:00Z"), open: 10, high: 10, low: 10, close: 10, volume: 1 }],
      }));
      await checkStable(ambiguousState, "pane:ambiguous", "Choose a contract in search.");

      // Case 2: broker-contract pane with cached financials before coordinator snapshot loads.
      const contractConfig = createDefaultConfig("/tmp/gloomberb-workflow-ops-test");
      const contractLayout = cloneLayout(contractConfig.layout);
      const brokerContract = { brokerId: "ibkr", brokerInstanceId: "same", conId: 101, symbol: "AAPL", exchange: "NASDAQ", currency: "USD" };
      contractLayout.instances = [{
        instanceId: "pane:contract",
        paneId: "ticker-detail-pane",
        binding: { kind: "fixed", symbol: "AAPL", instrument: brokerContract },
      }] as never;
      const contractState = createInitialState({ ...contractConfig, layout: contractLayout });
      contractState.focusedPaneId = "pane:contract";
      contractState.tickers.set("AAPL", createTestTicker("AAPL", "Apple Inc.", {
        exchange: "NASDAQ",
        currency: "USD",
        broker_contracts: [brokerContract],
      }));
      contractState.financials.set("AAPL", createTestFinancials({
        quote: { symbol: "AAPL", name: "Apple Inc.", price: 200, change: 1, changePercent: 0.5, lastUpdated: Date.now() },
        priceHistory: [{ date: new Date("2026-12-01T00:00:00Z"), open: 200, high: 200, low: 200, close: 200, volume: 1 }],
      }));
      await checkStable(contractState, "pane:contract", undefined);
    } finally {
      if (root) await act(async () => root!.unmount());
      await testWindow.happyDOM.close();
      Object.assign(globalThis, prev);
    }
  });

  test("usePaneTickerIdentity updates on quote identity changes without re-rendering on price-only ticks", async () => {
    const testWindow = new Window({ url: "https://gloom.test/" });
    const prev = {
      window: globalThis.window,
      document: globalThis.document,
      HTMLElement: globalThis.HTMLElement,
      Node: globalThis.Node,
      IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
    };
    Object.assign(globalThis, {
      window: testWindow,
      document: testWindow.document,
      HTMLElement: testWindow.HTMLElement,
      Node: testWindow.Node,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const container = testWindow.document.createElement("div");
    testWindow.document.body.appendChild(container);
    let root: Root | null = null;
    const baseTime = Date.now() - 10_000;
    let emitStreamQuote: ((quote: {
      symbol: string;
      name: string;
      listingExchangeName: string;
      exchangeName: string;
      currency?: string;
      instrumentType?: string;
      price: number;
      change: number;
      changePercent: number;
      lastUpdated: number;
    }) => void) | null = null;
    const baseQuote = {
      symbol: "159300:XSHE",
      name: "Fullgoal CSI 300 Index ETF",
      listingExchangeName: "SZSE",
      exchangeName: "SHE",
      currency: "CNY",
      price: 4.10,
      change: 0.02,
      changePercent: 0.49,
      lastUpdated: baseTime,
    };
    const clock = createManualFrameDriver(100);
    const coordinator = new MarketDataCoordinator(createTestDataProvider({
      subscribeQuotes: (targets, onQuote) => {
        const target = targets[0]!;
        emitStreamQuote = (quote) => onQuote(target, quote);
        return () => { emitStreamQuote = null; };
      },
    }), { frames: new DataFrameScheduler(clock.driver) });
    setSharedMarketDataCoordinator(coordinator);
    let unsubscribeQuotes: (() => void) | null = null;
    try {
      const config = createDefaultConfig("/tmp/gloomberb-workflow-ops-test");
      const layout = cloneLayout(config.layout);
      layout.instances = [{
        instanceId: "ticker-detail-pane:1",
        paneId: "ticker-detail-pane",
        binding: {
          kind: "fixed",
          symbol: "159300:XSHE",
          instrument: null,
          listing: { name: "Fullgoal CSI 300ETF", exchange: "SZSE", type: "EQUITY" },
        },
      }] as never;
      const state = createInitialState({ ...config, layout });
      state.focusedPaneId = "ticker-detail-pane:1";
      state.tickers.set("159300:XSHE", createTestTicker("159300:XSHE", "Fullgoal CSI 300ETF", {
        exchange: "SZSE",
        currency: "",
        assetCategory: "EQUITY",
        broker_contracts: [],
      }));
      const store = createStaticAppStore(state);
      let renderCount = 0;
      let latest: PaneTickerIdentity | null = null;
      function IdentityProbe() {
        renderCount += 1;
        latest = usePaneTickerIdentity("ticker-detail-pane:1");
        return null;
      }

      const ref = { symbol: "159300:XSHE", exchange: "SZSE", instrument: null };
      const quoteKey = buildQuoteKey(ref);
      unsubscribeQuotes = coordinator.subscribeQuotes([{
        instrument: ref,
        priority: { surface: "ticker-detail", visible: true, selected: true, weight: 100 },
      }]);

      await act(async () => {
        root = createRoot(container as unknown as Element);
        root.render(createElement(AppContext.Provider, { value: store }, createElement(IdentityProbe)));
      });
      expect(latest?.ticker?.metadata).toMatchObject({ assetCategory: "EQUITY", currency: "" });

      const pushStreamTick = async (quote: Parameters<NonNullable<typeof emitStreamQuote>>[0]) => {
        await act(async () => {
          emitStreamQuote?.(quote);
          clock.advance(1000);
          await Promise.resolve();
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
      };

      // First streamed quote fills missing currency.
      await pushStreamTick({ ...baseQuote, lastUpdated: baseTime + 1000 });
      expect(latest?.ticker?.metadata).toMatchObject({ assetCategory: "EQUITY", currency: "CNY" });
      const rendersAfterCurrency = renderCount;
      const versionAfterCurrency = coordinator.getKeyVersion(quoteKey);

      // Streamed price-only ticks advance the quote store without re-rendering usePaneTickerIdentity.
      await pushStreamTick({ ...baseQuote, price: 4.15, change: 0.07, lastUpdated: baseTime + 2000 });
      await pushStreamTick({ ...baseQuote, price: 4.22, change: 0.14, lastUpdated: baseTime + 3000 });
      expect(coordinator.getQuoteEntry(ref).data?.price).toBe(4.22);
      expect(coordinator.getKeyVersion(quoteKey)).toBeGreaterThan(versionAfterCurrency);
      expect(renderCount).toBe(rendersAfterCurrency);

      // A streamed quote carrying instrumentType: "ETF" triggers one update.
      await pushStreamTick({ ...baseQuote, instrumentType: "ETF", price: 4.25, change: 0.17, lastUpdated: baseTime + 4000 });
      expect(renderCount).toBe(rendersAfterCurrency + 1);
      expect(latest?.ticker?.metadata).toMatchObject({ assetCategory: "ETF", currency: "CNY" });
      const rendersAfterEtf = renderCount;
      const versionAfterEtf = coordinator.getKeyVersion(quoteKey);
      const tickerAfterEtf = latest?.ticker;

      // Subsequent streamed price-only ticks keep the exact ticker reference and cause zero re-renders.
      await pushStreamTick({ ...baseQuote, instrumentType: "ETF", price: 4.30, change: 0.22, lastUpdated: baseTime + 5000 });
      await pushStreamTick({ ...baseQuote, instrumentType: "ETF", price: 4.36, change: 0.28, lastUpdated: baseTime + 6000 });
      expect(coordinator.getQuoteEntry(ref).data?.price).toBe(4.36);
      expect(coordinator.getKeyVersion(quoteKey)).toBeGreaterThan(versionAfterEtf);
      expect(renderCount).toBe(rendersAfterEtf);
      expect(latest?.ticker).toBe(tickerAfterEtf);
    } finally {
      unsubscribeQuotes?.();
      if (root) await act(async () => root!.unmount());
      setSharedMarketDataCoordinator(null);
      coordinator.destroy();
      await testWindow.happyDOM.close();
      Object.assign(globalThis, prev);
    }
  });

  test("passes pane template instance ids through to pane creation", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-workflow-ops-test");
    const state = createInitialState(config);
    const buildCalls: unknown[] = [];

    await createPaneTemplateOrThrow("financial-analysis-pane", undefined, templateDeps(state, {
      template: {
        id: "financial-analysis-pane",
        paneId: "financial-analysis",
        label: "Financial Analysis",
        description: "Open financial statements",
        createInstance: () => ({
          instanceId: "financial-analysis:AAPL",
          title: "FA AAPL",
          binding: { kind: "fixed", symbol: "AAPL" },
          placement: "floating",
        }),
      },
      pane: { id: "financial-analysis", name: "Financials", component: () => null, defaultPosition: "right" },
      buildPaneInstance: (...args) => {
        buildCalls.push(args);
        return { instanceId: "financial-analysis:AAPL", paneId: "financial-analysis", title: "FA AAPL" };
      },
    }));

    expect(buildCalls[0]).toEqual([
      "financial-analysis",
      expect.objectContaining({ instanceId: "financial-analysis:AAPL" }),
    ]);
  });

  test.each([
    ["a new scanner", null],
    ["a saved scanner", "older-scanner:7"],
  ])("CCASSM keeps %s in one window as targets and timestamps change", async (_label, savedId) => {
    const config = createDefaultConfig(":memory:");
    const template = holdersModule.paneTemplates!.find((entry) => entry.id === CCASS_MARKET_TEMPLATE_ID)!;
    const pane = holdersModule.panes!.find((entry) => entry.id === CCASS_MARKET_PANE_ID)!;
    const empty: LayoutConfig = { dockRoot: null, instances: [], floating: [], detached: [] };
    const layout = savedId ? addPaneFloating(empty, createPaneInstance(pane.id, {
      instanceId: savedId,
      params: { tab: "southbound", tabAt: "42" },
    }), 160, 50, pane) : empty;
    const state = createInitialState({ ...config, layout });
    const deps = templateDeps(state, {
      template: { ...template },
      pane: { id: pane.id },
      registry: {
        updateLayout: (next: LayoutConfig) => { state.config.layout = next; },
        focusPane: (id: string, next?: LayoutConfig) => {
          state.config.layout = bringToFront(next ?? state.config.layout, id);
          state.focusedPaneId = id;
        },
      },
      buildPaneInstance: createPaneInstance,
      placePaneInstance: (instance) => {
        state.config.layout = addPaneFloating(state.config.layout, instance, 160, 50, pane);
      },
    });

    try {
      for (const [time, arg, params] of [
        [100, undefined, { tab: "changes" }],
        [101, undefined, { tab: "changes" }],
        [102, "deposits", { tab: "deposits" }],
        [103, "b01955", { tab: "broker", partId: "B01955" }],
        [104, "b01955", { tab: "broker", partId: "B01955" }],
      ] as const) {
        setSystemTime(new Date(time));
        await createPaneTemplateOrThrow(template.id, arg === undefined ? undefined : { arg }, deps);

        expect(state.config.layout.floating).toHaveLength(1);
        expect(state.config.layout.instances.map((instance) => instance.params)).toEqual([{ ...params, tabAt: String(time) }]);
      }
      expect(state.config.layout.floating[0]?.instanceId).toBe(savedId ?? CCASS_MARKET_PANE_ID);
      expect(state.focusedPaneId).toBe(savedId ?? CCASS_MARKET_PANE_ID);
    } finally {
      setSystemTime();
    }
  });

  // `PDUFA` and `runway` in the bar open the view `fn` opens for them: one preset is a
  // setting the pane reads, the other view state, which a window already open on the ticker takes.
  test("applies a word's preset options as settings or view state, as fn does", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-workflow-ops-preset");
    const layout = cloneLayout(config.layout);
    layout.instances = [{ instanceId: "fa:AAPL", paneId: "financial-analysis", title: "FA AAPL", binding: { kind: "fixed", symbol: "AAPL" } }] as never;
    const state = createInitialState({ ...config, layout });
    const actions: Array<{ type: string; paneId?: string; patch?: unknown }> = [];
    const created: Array<Record<string, unknown> | undefined> = [];
    const open = (id: string, paneId: string, spec: Record<string, unknown>, preset: Record<string, string>) => createPaneTemplateOrThrow(id, { preset }, templateDeps(state, {
      template: { id, paneId, label: id, description: id, createInstance: () => spec },
      pane: { id: paneId, name: paneId, component: () => null },
      registry: { focusPane: () => {}, updateLayout: () => {} },
      dispatch: (action) => { actions.push(action as never); },
      buildPaneInstance: (_type, options) => { created.push(options?.settings); return { instanceId: `${paneId}:new`, paneId }; },
    }));

    await open("catalysts-pane", "catalysts", { title: "Catalysts", settings: { symbol: "" } }, { type: "pdufa" });
    expect(created).toEqual([{ symbol: "", type: "pdufa" }]);
    expect(actions).toEqual([]);

    await open("financial-analysis-pane", "financial-analysis", { title: "FA AAPL", binding: { kind: "fixed", symbol: "AAPL" } }, { statement: "liquidity" });
    expect(created).toHaveLength(1);
    expect(actions).toEqual([{ type: "UPDATE_PANE_STATE", paneId: "fa:AAPL", patch: { activeTabId: "financials", financialSubTab: "liquidity" } }]);
  });
});

describe("createPaneTemplateOrThrow pane reuse", () => {
  async function runTemplate(
    spec: Record<string, unknown>,
    existing: Array<Record<string, unknown>>,
    batchedFloating = false,
  ): Promise<{
    focused: string[];
    created: number;
    createdWith: Record<string, unknown> | null;
    layouts: LayoutConfig[];
  }> {
    const config = createDefaultConfig("/tmp/gloomberb-workflow-ops-reuse");
    const layout = cloneLayout(config.layout);
    layout.instances = existing as never;
    if (batchedFloating) layout.floating = existing.map((instance, index) => ({
      instanceId: instance.instanceId as string, x: 0, y: 0, width: 80, height: 24, zIndex: index,
    }));
    const state = createInitialState({ ...config, layout });
    const focused: string[] = [];
    const layouts: LayoutConfig[] = [];
    let created = 0;
    let createdWith: Record<string, unknown> | null = null;

    await createPaneTemplateOrThrow("template", undefined, templateDeps(state, {
      template: { id: "template", paneId: "chat", label: "Chat", description: "Chat", createInstance: () => spec },
      pane: { id: "chat", name: "Chat", component: () => null },
      registry: {
        focusPane: (paneId: string, nextLayout?: LayoutConfig) => {
          focused.push(paneId);
          if (batchedFloating) layouts.push(bringToFront(nextLayout ?? state.config.layout, paneId));
        },
        updateLayout: (next: LayoutConfig) => {
          layouts.push(next);
          if (!batchedFloating) state.config.layout = next;
        },
      },
      buildPaneInstance: (_paneType: string, options?: Record<string, unknown>) => {
        created += 1;
        createdWith = options ?? null;
        return { instanceId: "chat:new", paneId: "chat" };
      },
    }));

    return { focused, created, createdWith, layouts };
  }

  // The pane rewrites its own channelId as the user switches channels inside it,
  // so reuse has to move it back onto the requested channel before focusing.
  test("retargets the instance a stable id owns when its persisted channel drifted", async () => {
    const result = await runTemplate(
      { instanceId: "chat:general", title: "#general", settings: { channelId: "general" } },
      [{
        instanceId: "chat:general",
        paneId: "chat",
        title: "#random",
        settings: { channelId: "random", fontScale: 2 },
      }],
    );

    expect(result.focused).toEqual(["chat:general"]);
    expect(result.created).toBe(0);
    expect(findPaneInstance(result.layouts[0]!, "chat:general")).toMatchObject({
      title: "#general",
      settings: { channelId: "general", fontScale: 2 },
    });
  });

  test("batched focus keeps a reused floating pane's newly requested settings and unrelated layout state", async () => {
    const result = await runTemplate(
      { instanceId: "chat:general", title: "#general", settings: { channelId: "general" } },
      [{ instanceId: "chat:general", paneId: "chat", settings: { channelId: "random", fontScale: 2 } },
        { instanceId: "chat:other", paneId: "chat", settings: { channelId: "other" } }],
      true,
    );
    const focusedLayout = result.layouts.at(-1)!;
    expect(findPaneInstance(focusedLayout, "chat:general")?.settings).toEqual({ channelId: "general", fontScale: 2 });
    expect(findPaneInstance(focusedLayout, "chat:other")?.settings).toEqual({ channelId: "other" });
    expect(focusedLayout.floating.find((entry) => entry.instanceId === "chat:general")!.zIndex)
      .toBeGreaterThan(focusedLayout.floating.find((entry) => entry.instanceId === "chat:other")!.zIndex);
    expect(result.created).toBe(0);
  });

  test("focuses a matching stable-id pane without rewriting the layout", async () => {
    const result = await runTemplate(
      { instanceId: "chat:general", title: "#general", settings: { channelId: "general" } },
      [{
        instanceId: "chat:general",
        paneId: "chat",
        title: "#general",
        settings: { channelId: "general" },
      }],
    );

    expect(result.focused).toEqual(["chat:general"]);
    expect(result.layouts).toEqual([]);
  });

  test("never focuses another pane type holding the same stable id", async () => {
    const result = await runTemplate(
      { instanceId: "chat:general", settings: { channelId: "general" } },
      [{ instanceId: "chat:general", paneId: "notes", settings: { channelId: "general" } }],
    );

    expect(result.focused).toEqual([]);
    expect(result.created).toBe(1);
    // Reusing the taken id would put two panes on one instance id.
    expect(result.createdWith).toMatchObject({ instanceId: undefined });
  });

  test("keeps a different stable id on its own pane", async () => {
    const result = await runTemplate(
      { instanceId: "chat:trading", settings: { channelId: "trading" } },
      [{ instanceId: "chat:general", paneId: "chat", settings: { channelId: "general" } }],
    );

    expect(result.focused).toEqual([]);
    expect(result.created).toBe(1);
  });

  // A ticker template's id names the ticker it opened on (`options:AAPL`). Once that pane is linked
  // to a list, or unlinked on another ticker, typing `OMON AAPL` must neither unlink nor take it
  // over, and typing it again must land on the same pinned pane even after it rewrote its settings.
  test("opens one pinned pane beside a stable-id ticker pane that shows another ticker", async () => {
    const spec = { instanceId: "chat:AAPL", title: "OMON AAPL", binding: { kind: "fixed", symbol: "AAPL" } };
    const linked = {
      instanceId: "chat:AAPL",
      paneId: "chat",
      title: "OMON",
      binding: { kind: "follow", sourceInstanceId: "portfolio-list:main" },
    };

    const first = await runTemplate(spec, [linked]);
    expect(first.focused).toEqual([]);
    expect(first.layouts).toEqual([]);
    expect(first.createdWith).toMatchObject({ instanceId: "chat:AAPL:pinned", binding: { kind: "fixed", symbol: "AAPL" } });

    const pinned = { ...spec, instanceId: "chat:AAPL:pinned", paneId: "chat", settings: { expirationTargetKey: "AAPL|AAPL" } };
    const again = await runTemplate(spec, [linked, pinned]);
    expect(again.focused).toEqual(["chat:AAPL:pinned"]);
    expect(again.created).toBe(0);

    const unlinked = await runTemplate(spec, [{ ...linked, title: "OMON MSFT", binding: { kind: "fixed", symbol: "MSFT" } }]);
    expect(unlinked.layouts).toEqual([]);
    expect(unlinked.createdWith).toMatchObject({ instanceId: "chat:AAPL:pinned" });

    // The pinned pane can be linked or moved on too; the next command takes the next id and keeps
    // landing there, instead of opening an unkeyed pane on every repeat.
    const pinnedLinked = { ...pinned, binding: linked.binding };
    const third = await runTemplate(spec, [linked, pinnedLinked]);
    expect(third.layouts).toEqual([]);
    expect(third.createdWith).toMatchObject({ instanceId: "chat:AAPL:pinned-2" });
    const fourth = await runTemplate(spec, [linked, pinnedLinked, { ...pinned, instanceId: "chat:AAPL:pinned-2" }]);
    expect(fourth.focused).toEqual(["chat:AAPL:pinned-2"]);
    expect(fourth.created).toBe(0);
  });

  test("reuses an unkeyed template only on an equivalent spec, ignoring settings key order", async () => {
    const existing = [{
      instanceId: "chat:stored",
      paneId: "chat",
      binding: { kind: "fixed", symbol: "AAPL" },
      settings: { limit: 10, channelId: "general" },
    }];

    const same = await runTemplate(
      { binding: { kind: "fixed", symbol: "AAPL" }, settings: { channelId: "general", limit: 10 } },
      existing,
    );
    expect(same.focused).toEqual(["chat:stored"]);
    expect(same.created).toBe(0);

    const different = await runTemplate(
      { binding: { kind: "fixed", symbol: "MSFT" }, settings: { channelId: "general", limit: 10 } },
      existing,
    );
    expect(different.focused).toEqual([]);
    expect(different.created).toBe(1);
  });
});

describe("ticker lists save their tickers late", () => {
  const searches: string[] = [];
  const listings = createTestDataProvider({ search: async (query) => {
    searches.push(query);
    return query.includes("NOPE") ? [] : [{
      providerId: "test", symbol: query.split(":")[0]!, name: `${query} Inc`, exchange: "NASDAQ", currency: "USD", type: "EQUITY",
    }];
  } });

  // GF names its argument `tickers`, SIW and INS open on a list of symbols, and INS on one symbol opens on its ticker.
  test.each([
    ["GF", chartComposerModule], ["SIW", shortInterestModule], ["INS", insiderModule],
  ] as const)("%s looks its list up once and saves it on opening, and nothing when it is refused or cannot be saved", async (code, module) => {
    const template = module.paneTemplates!.find((entry) => entry.shortcut?.prefix === code)!;
    const state = createInitialState(createDefaultConfig(":memory:"));
    const tickerRepository = new JsonTickerRepository();
    const added: string[] = [];
    let placed = 0;
    let pluginOff = false;
    let turnOn = () => {};
    let builds = true;
    let done = Promise.withResolvers<string>();
    const deps = templateDeps(state, {
      template: template as never,
      pane: { id: template.paneId },
      registry: {
        allPlugins: new Map(),
        getDisabledPaneTemplateOwner: () => pluginOff ? { id: "owner", name: "Owner" } : null,
        setPluginEnabled: () => { pluginOff = false; },
        notify: ({ body, action }: { body: string; action: { onClick: () => void } }) => {
          turnOn = action.onClick;
          done.resolve(body);
        },
        createPaneFromTemplateAsync: (id: string, options?: { symbols?: string[] }) => createPaneTemplateOrThrow(id, options, deps),
        events: { emit: (_: string, data: { symbol: string }) => added.push(data.symbol) },
      },
      dispatch: action => { if (action.type === "UPDATE_TICKER") state.tickers.set(action.ticker.metadata.ticker, action.ticker); },
      dataProvider: listings,
      tickerRepository,
      buildPaneInstance: (pane, options) => builds ? createPaneInstance(pane, options) : null,
      placePaneInstance: () => { placed += 1; },
    });
    const open = (arg: string) => {
      done = Promise.withResolvers<string>();
      templateActions(deps, null, {
        closeAll: () => done.resolve("opened"),
        notify: (body) => done.resolve(body),
        openForm: () => done.resolve("form"),
      }).createPaneTemplateItem(template, { shortcutExecution: true, createOptions: { arg } }).action();
      return done.promise;
    };
    const saved = async () => (await tickerRepository.loadAllTickers()).map((ticker) => ticker.metadata.ticker);

    expect([await open("AMD:XNAS, NOPE"), placed, await saved(), state.tickers.size]).toEqual(["form", 0, [], 0]);
    // A trailing separator asks for the next ticker, a Chinese keyboard's comma too.
    expect([await open("AMD:XNAS,"), await open("AMD:XNAS，")]).toEqual(["form", "form"]);

    for (const list of ["AMD:XNAS", "AMD:XNAS, NVDA:XNAS"]) {
      searches.length = 0;
      await prepareTickerListInput(list, null, deps);
      const once = searches.splice(0);
      [builds, pluginOff] = [false, false];
      expect([await open(list), searches]).toEqual(["Open a matching ticker or collection context first.", once]);
      [builds, pluginOff] = [true, true];
      expect(await open(list)).toStartWith("Turn on Owner to open");
      expect([placed, await saved(), state.tickers.size, added]).toEqual([0, [], 0, []]);
    }
    await open("AMD:XNAS，NVDA:XNAS");
    done = Promise.withResolvers<string>();
    turnOn();
    expect([await done.promise, placed, await saved()]).toEqual(["opened", 1, ["AMD:XNAS", "NVDA:XNAS"]]);
    expect([[...state.tickers.keys()], added]).toEqual([["AMD:XNAS", "NVDA:XNAS"], ["AMD:XNAS", "NVDA:XNAS"]]);
    tickerRepository.saveTicker = async () => { throw new Error("database or disk is full"); };
    expect([await open("SPY:XNAS, VXX:XNAS"), placed, await saved()])
      .toEqual(["database or disk is full", 1, ["AMD:XNAS", "NVDA:XNAS"]]);
    expect(state.tickers.has("SPY:XNAS")).toBe(false);
  });

  test("a pane changed while its tickers are saved keeps the change, and one closed meanwhile opens again", async () => {
    const pane = createPaneInstance("chart", { instanceId: "chart:compare", settings: { symbols: ["SPY"] } });
    const other = createPaneInstance("notes", { instanceId: "notes:1", settings: {} });
    const layoutOf = (...panes: (typeof pane)[]) => panes.reduce<LayoutConfig>(
      (layout, entry) => addPaneFloating(layout, entry, 120, 40), { dockRoot: null, floating: [], detached: [], instances: [] });
    const open = async (meanwhile: LayoutConfig) => {
      const state = createInitialState(createDefaultConfig(":memory:"));
      state.config.layout = layoutOf(pane);
      const tickerRepository = new JsonTickerRepository();
      const save = tickerRepository.saveTicker.bind(tickerRepository);
      tickerRepository.saveTicker = async (...args) => {
        state.config.layout = meanwhile;
        return await save(...args);
      };
      const layouts: LayoutConfig[] = [];
      const placed: string[] = [];
      await createPaneTemplateOrThrow("comparison", { arg: "AMD:XNAS, NVDA:XNAS" }, templateDeps(state, {
        template: {
          id: "comparison", paneId: "chart", label: "Comparison", shortcut: { prefix: "CMP", argPlaceholder: "tickers" },
          createInstance: (_context: unknown, { symbols }: { symbols: string[] }) => ({ instanceId: "chart:compare", settings: { symbols } }),
        },
        pane: { id: "chart" },
        registry: { updateLayout: (layout: LayoutConfig) => layouts.push(layout), focusPane: () => {} },
        dataProvider: listings,
        tickerRepository,
        buildPaneInstance: (paneId, options) => createPaneInstance(paneId, options),
        placePaneInstance: (instance) => { placed.push(instance.instanceId); },
      }));
      return { layouts, placed };
    };

    const added = await open(layoutOf(pane, other));
    expect([added.placed, added.layouts.map((layout) => layout.instances.map((entry) => [entry.instanceId, entry.settings]))]).toEqual([[], [[
      ["chart:compare", { symbols: ["AMD:XNAS", "NVDA:XNAS"] }], ["notes:1", {}],
    ]]]);
    expect(await open(layoutOf(other))).toEqual({ layouts: [], placed: ["chart:compare"] });
  });

  test("a pane setting saves its list only when it takes the whole of it", async () => {
    for (const [paneId, tooMany] of [["quote-monitor", "AMD:XNAS, NOPE"], [RELATIONSHIP_GRAPH_PANE_ID, "AMD:XNAS, NVDA:XNAS, SPY:XNAS"]] as const) {
      const state = createInitialState(createDefaultConfig(":memory:"));
      const pane = createPaneInstance(paneId, { settings: {} });
      state.config.layout = addPaneFloating({ dockRoot: null, floating: [], detached: [], instances: [] }, pane, 120, 40);
      const writes: LayoutConfig[] = [];
      const deps = {
        ...workflowDeps(state, {
          resolvePaneSettings: () => ({ pane, settingsDef: { fields: [] }, context: { settings: {}, activeCollectionId: null } }),
          events: { emit: () => {} },
        }),
        dataProvider: listings,
        persistLayout: (layout: LayoutConfig) => writes.push(layout),
      };
      const save = (value: string) => applyPaneSettingFieldValue(pane.instanceId, { key: "symbolsText", type: "text", label: "Tickers" }, value, deps);
      await expect(save(tooMany)).rejects.toThrow();
      expect([writes, await deps.tickerRepository.loadAllTickers()]).toEqual([[], []]);
      await save("AMD:XNAS, NVDA:XNAS");
      expect(writes.at(-1)!.instances[0]!.settings?.symbols).toEqual(["AMD:XNAS", "NVDA:XNAS"]);
      expect((await deps.tickerRepository.loadAllTickers()).map((ticker) => ticker.metadata.ticker)).toEqual(["AMD:XNAS", "NVDA:XNAS"]);
    }
  });
});

describe("Quote Monitor ticker lists", () => {
  const symbols = "AAPL MSFT NVDA AMD AMZN META GOOG TSLA NFLX IBM INTC ORCL CRM QCOM AVGO JPM V MA KO DIS CAT".split(" ");
  const template = tickerDetailModule.paneTemplates!.find((item) => item.id === "quote-monitor-pane")!;
  function board(settings: Record<string, unknown> = { chartPeriod: "1W" }) {
    const state = createInitialState({ ...createDefaultConfig(":memory:"), watchlists: [{ id: "board", name: "Board" }] });
    const pane = createPaneInstance("quote-monitor", { settings });
    state.config.layout = addPaneFloating({ dockRoot: null, floating: [], detached: [], instances: [] }, pane, 120, 40);
    for (const symbol of symbols) state.tickers.set(symbol, createTestTicker(symbol, symbol, { watchlists: ["board"] }));
    const writes: LayoutConfig[] = [];
    const notices: string[] = [];
    const deps = {
      ...workflowDeps(state, {
        resolvePaneSettings: () => {
          const settingsDef = buildQuoteMonitorSettingsDef(settings);
          return { pane, rawSettings: settings, settingsDef, context: { settings: { ...settings, ...settingsDef.values } } };
        },
        events: { emit: () => {} },
        notify: ({ body }: { body: string }) => notices.push(body),
      }),
      persistLayout: (layout: LayoutConfig) => writes.push(layout),
    };
    const save = (value: string, key = "symbolsText") =>
      applyPaneSettingFieldValue(pane.instanceId, { key, type: "text", label: "Tickers" }, value, deps);
    return { writes, notices, save, deps, pane };
  }

  test("both setting keys cap distinct input before writing and bind the first listing in the saved order", async () => {
    for (const key of ["symbol", "symbolsText"]) {
      const { save, writes, notices, deps } = board();
      await expect(save(" ", key)).rejects.toThrow("at least one ticker");
      await expect(save(symbols.join(" "), key)).rejects.toThrow("20 tickers");
      expect(writes).toHaveLength(0);
      for (const size of [10, 11, 20]) {
        const list = symbols.slice(0, size).reverse();
        await save(list.join(", ") + " aapl", key);
        const saved = writes.at(-1)!.instances[0]!;
        expect(saved.binding).toEqual({ kind: "fixed", symbol: list[0]! });
        expect(saved.settings).toMatchObject({ symbols: list, symbol: list[0], symbolsText: list.join(", "), chartPeriod: "1W" });
        expect(getQuoteMonitorPaneSettings(saved.settings).symbols).toEqual(list);
      }
      expect(writes).toHaveLength(3);
      expect(notices).toEqual([]);
    }
  });

  test("a full-width comma separates tickers, and stays part of a watchlist's name", async () => {
    const { save, writes, deps } = board();
    await save("aapl，MSFT");
    expect(writes.at(-1)!.instances[0]!.settings).toMatchObject({ symbols: ["AAPL", "MSFT"], symbolsText: "AAPL, MSFT" });
    expect(getQuoteMonitorPaneSettings({ symbolsText: "，" }).symbols).toEqual(getQuoteMonitorPaneSettings({ symbolsText: "," }).symbols);

    const state = deps.getState();
    state.config.watchlists = [{ id: "chips", name: "MSFT，AAPL" }];
    expect(await resolveTickerListInput("MSFT，AAPL", null, deps)).toEqual(["MSFT", "AAPL"]);
    state.tickers.set("NVDA", createTestTicker("NVDA", "NVDA", { watchlists: ["chips"] }));
    expect(await resolveTickerListInput("MSFT，AAPL", null, deps)).toEqual(["NVDA"]);
  });

  test("a generic ticker list still accepts ten and rejects eleven", async () => {
    const { deps } = board();
    const ten = symbols.slice(0, 10);
    expect(await resolveTickerListInput(ten.join(" "), null, deps)).toEqual(ten);
    await expect(resolveTickerListInput(symbols.slice(0, 11).join(" "), null, deps)).rejects.toThrow("10 tickers");
  });

  test("editing AAPL, MSFT to AAPL MSFT reads the populated watchlist before comparing ticker tokens", async () => {
    const name = "AAPL MSFT";
    const current = { symbols: ["AAPL", "MSFT"], symbolsText: "AAPL, MSFT" };
    const { save, writes, notices, deps } = board(current);
    const state = deps.getState();
    const order = [...symbols.slice(2), "COST", "PEP"].reverse();
    state.config.watchlists = [{ id: "picks", name, order }];

    // An empty list still reads as tickers, so only the separators have changed.
    await save(name);
    expect(writes).toHaveLength(0);
    for (const symbol of order.toReversed()) {
      state.tickers.set(symbol, createTestTicker(symbol, symbol, { watchlists: ["picks"] }));
    }
    await save(current.symbolsText);
    expect(writes).toHaveLength(0);
    await save(name);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.instances[0]).toMatchObject({
      binding: { kind: "fixed", symbol: order[0] },
      settings: { symbols: order.slice(0, 20), symbolsText: order.slice(0, 20).join(", ") },
    });
    expect(notices).toEqual(["Read AAPL MSFT as watchlist AAPL MSFT (21 symbols); the first 20 are read."]);

    // A previously saved space-separated field is unchanged, even when it now names a list.
    const unchanged = board({ ...current, symbolsText: name });
    unchanged.deps.getState().config.watchlists[0]!.name = name;
    await unchanged.save(name);
    expect(unchanged.writes).toHaveLength(0);
    expect(unchanged.notices).toEqual([]);
  });

  test("QQ reads a named watchlist in saved order and announces truncation once per entry point", async () => {
    const previous = getLanguage();
    try {
      for (const language of ["en", "zh-CN"] as const) {
        setLanguage(language);
        const { save, writes, notices, deps } = board();
        const state = deps.getState();
        const order = [...symbols].reverse();
        state.config.watchlists[0]!.order = [...order];
        const expected = language === "zh-CN" ? "自选列表“Board”共 21 只证券，已取前 20 只。"
          : "Read Board as watchlist Board (21 symbols); the first 20 are read.";
        await save("Board");
        expect(writes).toHaveLength(1);
        expect(writes[0]!.instances[0]!.settings?.symbols).toEqual(order.slice(0, 20));
        expect(notices.splice(0)).toEqual([expected]);

        const open = templateDeps(state, {
          template: { ...template }, pane: { id: template.paneId },
          registry: { notify: deps.pluginRegistry.notify },
          buildPaneInstance: createPaneInstance,
          placePaneInstance: (pane) => { expect(pane.settings?.symbols).toEqual(order.slice(0, 20)); },
        });
        const read = (paneId: string) => resolveTickerListInput("Board", null, deps, undefined, {
          maximum: template.headless!.argument.maximum, paneId, notes: notices,
        });
        const listed = await read(template.paneId);
        await createPaneTemplateOrThrow(template.id, { arg: "Board", symbols: listed }, open);
        expect(notices.splice(0)).toEqual([expected]);
        await createPaneTemplateOrThrow(template.id, { values: { tickers: "Board" } }, open);
        expect(notices.splice(0)).toEqual([expected]);
        expect(state.config.watchlists[0]!.order).toEqual(order);
        expect([...state.tickers.values()].filter((item) => item.metadata.watchlists.includes("board"))).toHaveLength(21);

        state.tickers.delete("AAPL");
        expect(await read(template.paneId)).toEqual(order.slice(0, 20));
        expect(notices.splice(0)).toEqual([language === "zh-CN" ? "已读取自选列表“Board”中的 20 只证券。"
          : "Read Board as watchlist Board (20 symbols)."]);
        await read("another-pane");
        expect(notices).toEqual(["Read Board as watchlist Board (20 symbols)."]);
      }
    } finally {
      setLanguage(previous);
    }
  });

  test("opening or accepting an oversized board preserves the original until its membership is edited", async () => {
    const text = symbols.join(", ");
    const shownText = symbols.slice(0, 20).join(", ");
    for (const settings of [
      { symbols, symbolsText: text }, { symbolsText: text }, { symbol: text }, { symbols },
      { symbols: symbols.slice(0, 20), symbolsText: shownText, symbol: text },
      { symbols: symbols.slice(0, 20), symbolsText: symbols.slice(0, 10).join(", ") },
    ]) {
      const original = structuredClone(settings);
      const { save, writes, deps, pane } = board(settings);
      const shown = buildQuoteMonitorSettingsDef(settings).values!.symbolsText;
      expect(shown).toBe(shownText);
      expect(getQuoteMonitorPaneSettings(settings).symbols).toEqual(symbols.slice(0, 20));
      await save(String(shown));
      await save(shownText.toLowerCase().replaceAll(",", ""), "symbol");
      expect(writes).toHaveLength(0);
      await applyPaneSettingFieldValue(pane.instanceId, { key: "chartPeriod", type: "select", options: [], label: "Period" }, "1Y", deps);
      const reloaded = sanitizeLayout(JSON.parse(JSON.stringify(writes[0])), createDefaultConfig(":memory:").layout);
      expect(findPaneInstance(reloaded, pane.instanceId)?.settings).toEqual({ ...original, chartPeriod: "1Y" });
      await save("IBM, AAPL");
      expect(writes[1]!.instances[0]!.settings?.symbols).toEqual(["IBM", "AAPL"]);
      expect(settings).toEqual(original);
    }
  });

  test("a listing choice rewrites just the ambiguous symbol up to the template's maximum", async () => {
    const { deps, writes, save } = board();
    deps.dataProvider = createTestDataProvider({ search: async () => [
      { providerId: "cloud", symbol: "COST", exchange: "NASDAQ", name: "Costco", type: "Common Stock" },
      { providerId: "cloud", symbol: "COST", exchange: "LSE", name: "Costain", type: "Common Stock" },
    ] });
    const error = await resolveTickerInputOrThrow("COST", null, null, deps).catch((reason: unknown) => reason);
    for (const size of [10, 11, 20, 21]) {
      const index = Math.min(12, size - 1);
      const list = symbols.slice(0, size).with(index, "COST");
      const arg = list.join(", ");
      const route = buildPaneTemplateWorkflowRoute({ template, activeTicker: null, arg });
      const picker = buildTickerListingPicker(route, error, () => arg);
      if (size === 20) {
        await save(picker!.options[1]!.id);
        expect(writes.pop()!.instances[0]!.settings?.symbols).toEqual(list.with(index, "COST:XLON"));
      }
      if (size <= 20) {
        expect(picker?.options.map((choice) => choice.id))
          .toEqual(["COST:XNAS", "COST:XLON"].map((key) => list.with(index, key).join(", ")));
      } else {
        expect(picker).toBeNull();
      }
      const generic = buildPaneTemplateWorkflowRoute({ template: { ...template, headless: undefined }, activeTicker: null, arg });
      expect(!!buildTickerListingPicker(generic, error, () => arg)).toBe(size <= 10);
    }
    expect(writes).toEqual([]);
  });
});

describe("applyPaneSettingFieldValue", () => {
  test("lets a pane map derived setting fields back to its canonical settings object", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-workflow-ops-test");
    const layout = cloneLayout(config.layout);
    const pane = findPaneInstance(layout, "portfolio-list:main");
    if (!pane) throw new Error("missing test pane");
    pane.paneId = "nested-settings";
    pane.settings = { canonical: { mode: "line" } };
    const state = createInitialState({ ...config, layout });
    const persisted: LayoutConfig[] = [];
    const applied: unknown[] = [];

    await applyPaneSettingFieldValue(pane.instanceId, {
      key: "mode",
      label: "Mode",
      type: "select",
      options: [],
    }, "area", {
      ...workflowDeps(state, {
        resolvePaneSettings: () => ({
          paneId: pane.instanceId,
          pane,
          paneDef: {
            id: "nested-settings",
            name: "Nested Settings",
            component: () => null,
            defaultPosition: "right",
          },
          rawSettings: pane.settings,
          settingsDef: {
            values: { mode: "line" },
            fields: [],
            applyValue: (settings: Record<string, unknown>, field: unknown, value: unknown) => {
              applied.push([settings, field, value]);
              return { canonical: { mode: value } };
            },
          },
          context: {
            config: state.config,
            layout: state.config.layout,
            paneId: pane.instanceId,
            paneType: "nested-settings",
            pane,
            settings: { ...pane.settings, mode: "line" },
            paneState: {},
            activeTicker: null,
            activeCollectionId: null,
          },
        }),
      }),
      persistLayout: (nextLayout) => { persisted.push(nextLayout); },
    });

    expect(applied).toHaveLength(1);
    expect(findPaneInstance(persisted[0]!, pane.instanceId)?.settings).toEqual({
      canonical: { mode: "area" },
    });
  });

  test("stores the pane lock on the instance instead of routing it through pane settings", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-workflow-ops-test");
    const layout = cloneLayout(config.layout);
    const pane = findPaneInstance(layout, "portfolio-list:main");
    if (!pane) throw new Error("missing test pane");
    pane.settings = { canonical: { mode: "line" } };
    const state = createInitialState({ ...config, layout });
    const persisted: LayoutConfig[] = [];
    const applied: unknown[] = [];

    await applyPaneSettingFieldValue(pane.instanceId, {
      key: PANE_LOCK_SETTING_KEY,
      label: "Lock Pane",
      type: "toggle",
    }, true, {
      ...workflowDeps(state, {
        resolvePaneSettings: () => ({
          paneId: pane.instanceId,
          pane,
          paneDef: {
            id: pane.paneId,
            name: "Portfolio List",
            component: () => null,
            defaultPosition: "left",
          },
          rawSettings: pane.settings,
          settingsDef: {
            fields: [],
            applyValue: (settings: Record<string, unknown>, field: unknown, value: unknown) => {
              applied.push([settings, field, value]);
              return { canonical: { mode: value } };
            },
          },
          context: {
            config: state.config,
            layout: state.config.layout,
            paneId: pane.instanceId,
            paneType: pane.paneId,
            pane,
            settings: { ...pane.settings },
            paneState: {},
            activeTicker: null,
            activeCollectionId: null,
          },
        }),
      }),
      persistLayout: (nextLayout) => { persisted.push(nextLayout); },
    });

    expect(applied).toHaveLength(0);
    const updated = findPaneInstance(persisted[0]!, pane.instanceId);
    expect(updated?.locked).toBe(true);
    expect(updated?.settings).toEqual({ canonical: { mode: "line" } });
  });

  test("atomically clears dependent plugin settings when a selector changes", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-workflow-ops-test");
    config.pluginConfig.ai = { defaultProviderId: "claude", defaultModelId: "opus" };
    const state = createInitialState(config);
    const updates: unknown[] = [];
    const pane = findPaneInstance(state.config.layout, "chat:main")!;

    await applyPaneSettingFieldValue("chat:main", {
      key: "defaultProviderId",
      label: "Default provider",
      type: "select",
      storage: "plugin",
      clearOnChange: ["defaultModelId"],
      options: [],
    }, "codex", {
      ...workflowDeps(state, {
        resolvePaneSettings: () => ({
          paneId: "chat:main",
          pluginId: "ai",
          pane,
          paneDef: { id: "chat", name: "Chat", component: () => null, defaultPosition: "right" },
          settingsDef: { fields: [] },
          rawSettings: {},
          context: {
            config: state.config,
            layout: state.config.layout,
            paneId: "chat:main",
            paneType: "chat",
            pane,
            settings: config.pluginConfig.ai,
            paneState: {},
            activeTicker: null,
            activeCollectionId: null,
          },
        }),
        setConfigStates: async (pluginId: string, values: Record<string, unknown>) => {
          updates.push({ pluginId, values });
        },
      }),
      persistLayout: () => {},
    });

    expect(updates).toEqual([{
      pluginId: "ai",
      values: { defaultModelId: "", defaultProviderId: "codex" },
    }]);
  });

  test("clears a pane model override in the same layout update as its provider", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-workflow-ops-test");
    const state = createInitialState(config);
    const pane = findPaneInstance(state.config.layout, "chat:main")!;
    pane.settings = { providerId: "claude", modelId: "opus" };
    const persisted: LayoutConfig[] = [];

    await applyPaneSettingFieldValue("chat:main", {
      key: "providerId",
      label: "Provider",
      type: "select",
      clearOnChange: ["modelId"],
      options: [],
    }, "codex", {
      ...workflowDeps(state, {
        resolvePaneSettings: () => ({
          paneId: "chat:main",
          pane,
          paneDef: { id: "chat", name: "Chat", component: () => null, defaultPosition: "right" },
          settingsDef: { fields: [] },
          rawSettings: pane.settings ?? {},
          context: {
            config: state.config,
            layout: state.config.layout,
            paneId: "chat:main",
            paneType: "chat",
            pane,
            settings: pane.settings ?? {},
            paneState: {},
            activeTicker: null,
            activeCollectionId: null,
          },
        }),
      }),
      persistLayout: (layout) => { persisted.push(layout); },
    });

    expect(findPaneInstance(persisted[0]!, "chat:main")?.settings).toMatchObject({
      providerId: "codex",
      modelId: "",
    });
  });

  test("keeps portfolio panes on their displayed collection when switching back to all collections", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-workflow-ops-test");
    const layout = cloneLayout(config.layout);
    const portfolioPane = findPaneInstance(layout, "portfolio-list:main");
    if (!portfolioPane) throw new Error("missing portfolio pane");
    portfolioPane.settings = {
      ...(portfolioPane.settings ?? {}),
      collectionScope: "watchlists",
      visibleCollectionIds: ["watchlist"],
      hideTabs: true,
      lockedCollectionId: "watchlist",
    };

    const state = createInitialState({ ...config, layout });
    state.paneState["portfolio-list:main"] = {
      collectionId: "main",
      cursorSymbol: null,
    };

    const persisted: LayoutConfig[] = [];
    const actions: unknown[] = [];

    await applyPaneSettingFieldValue("portfolio-list:main", {
      key: "collectionScope",
      label: "Collections",
      type: "select",
      options: [],
    }, "all", {
      ...workflowDeps(state, {
        resolvePaneSettings: () => ({
          paneId: "portfolio-list:main",
          pane: portfolioPane,
          paneDef: {
            id: "portfolio-list",
            name: "Portfolio",
            component: () => null,
            defaultPosition: "left",
          },
          settingsDef: { title: "Portfolio Pane Settings", fields: [] },
          context: {
            config: state.config,
            layout: state.config.layout,
            paneId: "portfolio-list:main",
            paneType: "portfolio-list",
            pane: portfolioPane,
            settings: portfolioPane.settings ?? {},
            paneState: state.paneState["portfolio-list:main"] ?? {},
            activeTicker: null,
            activeCollectionId: "main",
          },
        }),
      }),
      dispatch: (action) => { actions.push(action); },
      persistLayout: (nextLayout) => { persisted.push(nextLayout); },
    });

    const nextPane = findPaneInstance(persisted[0]!, "portfolio-list:main");
    expect(nextPane?.settings).toMatchObject({ collectionScope: "all" });
    expect("visibleCollectionIds" in (nextPane?.settings ?? {})).toBe(false);
    expect("hideTabs" in (nextPane?.settings ?? {})).toBe(false);
    expect("lockedCollectionId" in (nextPane?.settings ?? {})).toBe(false);
    expect(nextPane?.params?.collectionId).toBe("watchlist");
    expect(actions).toContainEqual({
      type: "UPDATE_PANE_STATE",
      paneId: "portfolio-list:main",
      patch: { collectionId: "watchlist" },
    });
  });
});


test("interactive ambiguous ticker input returns to the picker without mutating research or holdings", async () => {
  const state = createInitialState(createDefaultConfig(":memory:"));
  let writes = 0;
  const resolved = await resolveTickerInput("GLD", null, null, {
    getState: () => state, dispatch: () => { writes++; }, pluginRegistry: {} as any,
    tickerRepository: { createTicker: async () => { writes++; throw new Error("Must not create ticker"); } } as any,
    dataProvider: createTestDataProvider({ search: async () => ["BYMA", "NYSE"].map((exchange) => ({ providerId: "cloud", symbol: "GLD", exchange, name: "SPDR", type: "ETF" })) }),
  });
  expect(resolved).toBeNull();
  expect(writes).toBe(0);
});

test("form ticker resolution preserves competing listing identities instead of claiming no match", async () => {
  const state = createInitialState(createDefaultConfig(":memory:"));
  let writes = 0;
  const deps = {
    getState: () => state, dispatch: () => { writes++; }, pluginRegistry: {} as any,
    tickerRepository: { createTicker: async () => { writes++; throw new Error("Must not create ticker"); } } as any,
    dataProvider: createTestDataProvider({ search: async () => [
      { providerId: "cloud", symbol: "COST", exchange: "NASDAQ", name: "Costco Wholesale", type: "Common Stock" },
      { providerId: "cloud", symbol: "COST", exchange: "LSE", name: "Costain Group", type: "Common Stock" },
    ] }),
  };
  const error = await resolveTickerInputOrThrow("COST", null, null, deps).catch((error) => error);
  expect(error.name).toBe("AmbiguousTickerError");
  expect(error.listings).toEqual(["COST:XNAS", "COST:XLON"]);
  expect(error.listingNames).toEqual({ "COST:XNAS": "Costco Wholesale", "COST:XLON": "Costain Group" });
  expect(writes).toBe(0);
});

test("HK-only pane templates resolve bare numeric codes to HKEX in command-bar open and feedback", async () => {
  const ccassTemplate = holdersModule.paneTemplates!.find((template) => template.id === "ccass-pane")!;
  const holdersPane = holdersModule.panes!.find((pane) => pane.id === "holders")!;
  const cbbcTemplate = optionsPositioningModule.paneTemplates!.find((template) => template.id === "options-positioning-cbbc")!;
  const optionsPane = optionsPositioningModule.panes!.find((pane) => pane.id === "options-positioning")!;

  const shared3317 = [
    { providerId: "cloud", symbol: "3317", exchange: "HKEX", name: "Powerlong Commercial Management", currency: "HKD", type: "Common Stock" },
    { providerId: "cloud", symbol: "3317", exchange: "TPEX", name: "Niko Semiconductor Co., Ltd.", currency: "TWD", type: "Common Stock" },
    { providerId: "cloud", symbol: "3317", exchange: "JPX", name: "Flying Garden Co., Ltd.", currency: "JPY", type: "Common Stock" },
  ];

  for (const [template, pane, prefix] of [
    [ccassTemplate, holdersPane, "CCASS"],
    [cbbcTemplate, optionsPane, "CBBC"],
  ] as const) {
    const state = createInitialState(createDefaultConfig(":memory:"));
    const placed: Array<{ binding?: unknown; title?: string }> = [];
    await createPaneTemplateOrThrow(template.id, { arg: "3317" }, templateDeps(state, {
      template,
      pane,
      dataProvider: createTestDataProvider({
        search: async () => shared3317,
      }),
      buildPaneInstance: (paneType, opts) => createPaneInstance(paneType, opts),
      placePaneInstance: (instance) => { placed.push({ binding: instance.binding, title: instance.title }); },
    }));
    expect(placed).toHaveLength(1);
    expect(placed[0]?.binding).toMatchObject({ kind: "fixed", symbol: "3317:XHKG" });

    const intent = parseRootShortcutIntent({
      query: `${prefix} 3317`,
      commands: [],
      paneTemplates: [template],
      activeTicker: null,
    });
    const feedback = buildRootShortcutFeedback({
      activeCollectionId: null,
      activeTickerSymbol: null,
      currentRoute: null,
      rootShortcutIntent: intent,
      state,
    });
    expect(feedback).toContain("3317:HKEX");
  }
});
