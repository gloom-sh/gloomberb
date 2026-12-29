import { describe, expect, test } from "bun:test";
import { appReducer, createInitialState, getFocusedTickerSymbol, resolveCollectionForPane, resolveTickerForPane, type AppState } from "./state";
import { paneSubject, resolvePaneTickerReadKey } from "./instrument";
import { cloneLayout, createBlankLayout, createDefaultConfig, createPaneInstance, findPaneInstance, removePaneInstances } from "../../../types/config";
import { getLanguage, setLanguage } from "../../../i18n";
import { withResearchWorkspace } from "../../../layout/research-workspace";
import { commandPromptTicker } from "../../../layout/selected-ticker";
import { holdsActiveTicker } from "../../../shares/pane-image";
import { panePersonalData } from "../../../shares/personal-pane";
import { collectionDisplayName, layoutDisplayName } from "../../../i18n/workspace-names";
import { createManualWatchlist } from "../../../portfolio/mutations";
import { RECENT_COMMANDS_LIMIT } from "./layout";
import { isPaneChoice, pluginChoiceKey, shownPaneChoice } from "./pane-choices";
import type { AppSessionSnapshot } from "../session-persistence";
import { addPaneFloating, layoutWindowCounts, removePane } from "../../../layout/pane-manager";
import { normalizeConfigForSave, normalizeLoadedConfig } from "../../../data/config/store/normalize";
import { describeArrangement } from "../../../layout-marketplace/model";
import type { AppConfig, DockLayoutNode, LayoutConfig, PaneBinding, SavedLayout } from "../../../types/config";
import type { TickerMetadata } from "../../../types/ticker";
import { EMBEDDED_PANE_ID_PREFIX, withoutEmbeddedPanes } from "../../../layout/embedded-pane-id";
import { createEmbeddedPaneStore } from "../../../state/app/embedded-pane-store";

/** A config as the app reads it back from disk: written as JSON, then parsed and normalized. */
const loadedConfig = (config: AppConfig): AppConfig => normalizeLoadedConfig(JSON.parse(JSON.stringify(config)), config.dataDir).config;
import { buildBrokerPortfolioId } from "../../../utils/broker-instances";
import { createTestFinancials } from "../../../test-support/data-provider";
import { createTestTicker } from "../../../test-support/ticker";

test("a ticker added to a watchlist the user put in order goes to its end, one taken off starts there if it comes back, and other lists stay as they are", () => {
  const config = createDefaultConfig("/tmp/gloomberb-test");
  const plain = config.watchlists[0]!;
  config.watchlists = [plain, { id: "mine", name: "Mine", order: ["MSFT", "AAPL"] }];
  const listed = (symbol: string, ...watchlists: string[]) => createTestTicker(symbol, symbol, { watchlists });
  const both = [plain.id, "mine"];
  let state = createInitialState(config);
  const launched = state.config;
  const run = (action: Parameters<typeof appReducer>[1]) => { state = appReducer(state, action); return state.config.watchlists; };
  // Loading the rows at launch is no change to the list.
  run({ type: "SET_TICKERS", tickers: new Map(["AAPL", "AMD", "MSFT"].map((symbol) => [symbol, listed(symbol, ...both)])) });
  expect(state.config).toBe(launched);

  expect(run({ type: "UPDATE_TICKER", ticker: listed("ZM", ...both) })[1]!.order).toEqual(["MSFT", "AAPL", "AMD", "ZM"]);
  expect(run({ type: "UPDATE_TICKER", ticker: listed("COIN", ...both) })[1]!.order).toEqual(["MSFT", "AAPL", "AMD", "ZM", "COIN"]);
  expect(run({ type: "UPDATE_TICKER", ticker: listed("MSFT", plain.id) })[1]!.order).toEqual(["AAPL", "AMD", "ZM", "COIN"]);
  expect(run({ type: "SET_TICKERS", tickers: new Map(state.tickers).set("MSFT", listed("MSFT", ...both)) })[1]!.order).toEqual(["AAPL", "AMD", "ZM", "COIN", "MSFT"]);
  expect(run({ type: "REMOVE_TICKER", symbol: "ZM" })).toEqual([plain, { id: "mine", name: "Mine", order: ["AAPL", "AMD", "COIN", "MSFT"] }]);
});

describe("resolveTickerForPane", () => {
  test("uses a portfolio pane cursor for inspector follow panes", () => {
    const config = createDefaultConfig("/tmp/gloomberb-test");
    const state = createInitialState(config);

    state.paneState["portfolio-list:main"] = {
      collectionId: "main",
      cursorSymbol: "AAPL",
    };

    expect(resolveTickerForPane(state, "portfolio-list:main")).toBe("AAPL");
    expect(resolveTickerForPane(state, "ticker-detail:main")).toBe("AAPL");
  });

  test("follows cursor symbols from any ticker source pane", () => {
    const config = createDefaultConfig("/tmp/gloomberb-test");
    const source = createPaneInstance("ai-screener", {
      instanceId: "ai-screener:main",
      binding: { kind: "none" },
    });
    const follower = createPaneInstance("ticker-detail", {
      instanceId: "ticker-detail:screener",
      binding: { kind: "follow", sourceInstanceId: source.instanceId },
    });
    config.layout.instances.push(source, follower);
    config.layout.floating.push(
      { instanceId: source.instanceId, x: 0, y: 0, width: 40, height: 12 },
      { instanceId: follower.instanceId, x: 1, y: 1, width: 40, height: 12 },
    );

    const state = createInitialState(config);
    state.paneState[source.instanceId] = { cursorSymbol: "NVDA" };

    expect(resolveTickerForPane(state, source.instanceId)).toBe("NVDA");
    expect(resolveTickerForPane(state, follower.instanceId)).toBe("NVDA");
  });

  test("pins a follower to its last ticker when its source closes", () => {
    const config = createDefaultConfig("/tmp/gloomberb-test");
    const state = createInitialState(config);
    state.paneState["portfolio-list:main"] = { collectionId: "main", cursorSymbol: "AAPL" };

    const next = appReducer(state, {
      type: "UPDATE_LAYOUT",
      layout: removePane(state.config.layout, "portfolio-list:main"),
    });

    expect(findPaneInstance(next.config.layout, "ticker-detail:main")?.binding).toEqual({
      kind: "fixed",
      symbol: "AAPL",
    });
  });

  test("a follower whose source is in another desktop window keeps its link, and its last ticker when that source closes", () => {
    const config = createDefaultConfig("/tmp/gloomberb-test");
    const layout = removePane(config.layout, "portfolio-list:main");
    const follower = findPaneInstance(config.layout, "ticker-detail:main")!;
    const snapshot = (linkedTickers?: Record<string, string>) => ({
      config: { ...config, layout: { ...layout, instances: layout.instances.map((entry) => (entry.instanceId === follower.instanceId ? follower : entry)) } },
      paneState: {},
      focusedPaneId: null,
      statusBarVisible: true,
      ...(linkedTickers ? { linkedTickers } : {}),
    });

    const linked = appReducer(createInitialState(config), {
      type: "HYDRATE_DESKTOP_SNAPSHOT",
      snapshot: snapshot({ "portfolio-list:main": "AAPL" }),
    });
    expect(findPaneInstance(linked.config.layout, follower.instanceId)?.binding).toEqual(follower.binding);
    expect(resolveTickerForPane(linked, follower.instanceId)).toBe("AAPL");
    // A layout edit in this window does not cut it either.
    const edited = appReducer(linked, { type: "UPDATE_LAYOUT", layout: linked.config.layout });
    expect(findPaneInstance(edited.config.layout, follower.instanceId)?.binding).toEqual(follower.binding);

    const closed = appReducer(linked, { type: "HYDRATE_DESKTOP_SNAPSHOT", snapshot: snapshot() });
    expect(findPaneInstance(closed.config.layout, follower.instanceId)?.binding).toEqual({ kind: "fixed", symbol: "AAPL" });
    expect(closed.linkedTickers).toBeUndefined();
  });

  test("uses fixed ticker bindings for pinned panes", () => {
    const config = createDefaultConfig("/tmp/gloomberb-test");
    const instance = createPaneInstance("ticker-detail", {
      instanceId: "ticker-detail:msft",
      binding: { kind: "fixed", symbol: "MSFT" },
    });
    config.layout.instances.push(instance);
    config.layout.floating.push({
      instanceId: instance.instanceId,
      x: 0,
      y: 0,
      width: 40,
      height: 12,
    });

    const state = createInitialState(config);
    expect(resolveTickerForPane(state, instance.instanceId)).toBe("MSFT");
  });

  test("a pane is about the listing it is bound to or follows, and a list about none of its rows", () => {
    const state = createInitialState(createDefaultConfig("/tmp/gloomberb-test"));
    state.paneState["portfolio-list:main"] = { collectionId: "main", cursorSymbol: "7203.T" };
    expect(paneSubject(state, "portfolio-list:main")).toBeNull();
    const followed = paneSubject(state, "ticker-detail:main");
    expect(followed).toStartWith("7203");
    state.paneState["portfolio-list:main"] = { collectionId: "main", cursorSymbol: "MSFT" };
    expect(paneSubject(state, "ticker-detail:main")).toBe("MSFT");
  });

  describe("a pane whose layout and saved row spell one listing differently", () => {
    const lot = { portfolio: "main", shares: 100, avgCost: 10, currency: "CNY", broker: "manual" };
    const listing = { name: "Listing", exchange: "SSE", currency: "CNY", type: "Common Stock" };
    /** A row as someone saved it: held, with nothing said but what `overrides` adds. */
    const saved = (key: string, overrides: Partial<TickerMetadata> = {}) => createTestTicker(key, key, {
      exchange: "", currency: "", portfolios: ["main"], positions: [lot], ...overrides,
    });
    function restored(binding: Omit<Extract<PaneBinding, { kind: "fixed" }>, "kind">, ...rows: ReturnType<typeof saved>[]) {
      const config = createDefaultConfig("/tmp/gloomberb-test");
      const pane = findPaneInstance(config.layout, "ticker-detail:main")!;
      pane.binding = { kind: "fixed", ...binding };
      return {
        ...createInitialState(config),
        focusedPaneId: pane.instanceId,
        tickers: new Map(rows.map((row) => [row.metadata.ticker, row])),
      };
    }
    const reads = (...source: Parameters<typeof restored>) => resolvePaneTickerReadKey(restored(...source), "ticker-detail:main");

    test("reads that row, and what it does not say is no conflict", () => {
      for (const [bound, row] of [
        [{ symbol: "688825:XSHG" }, saved("688825:SSE")],
        [{ symbol: "688825:SSE" }, saved("688825:XSHG")],
        [{ symbol: "688825:XSHG", listing }, saved("688825:SSE", { exchange: "SSE", currency: "CNY" })],
        [{ symbol: "688825:XSHG", listing }, saved("688825:SSE", { assetCategory: "STK" })],
        [{ symbol: "510300:XSHG", listing: { ...listing, type: "ETF" } }, saved("510300:SSE", { assetCategory: "FUND" })],
        [{ symbol: "900901:XSHG" }, saved("900901:SSE", { currency: "USD", assetCategory: "EQUITY" })],
        [{ symbol: "0700:XHKG" }, saved("0700:HKEX", { isin: "kyg875721634" })],
        // A file import saves the bare code with its venue beside it.
        [{ symbol: "688825:XSHG" }, saved("688825", { exchange: "SSE" })],
        [{ symbol: "000001:XSHE" }, saved("000001", { exchange: "SZSE" })],
      ] as const) {
        expect([bound.symbol, reads(bound, row)]).toEqual([bound.symbol, row.metadata.ticker]);
      }
    });

    test("reads the row a vendor's suffix or another venue code names, on any venue", () => {
      const lse = { exchange: "LSE", currency: "GBP" };
      for (const [symbol, row] of [
        ["0700.HK", saved("0700:HKEX", { exchange: "HKEX", currency: "HKD" })],
        ["700.HK", saved("0700:HKEX")],
        ["688825.SS", saved("688825:SSE")],
        ["688825:SHA", saved("688825:SSE")],
        ["688825:SHH", saved("688825", { exchange: "SSE" })],
        ["VOD:LSE", saved("VOD", lse)],
        ["VOD:XLON", saved("VOD", lse)],
        ["VOD.L", saved("VOD", lse)],
        ["VOD:LSE", saved("VOD.L", lse)],
        ["SAP:XETR", saved("SAP:XETRA", { exchange: "XETRA", currency: "EUR" })],
        ["MSFT:XNAS", saved("MSFT", { exchange: "NASDAQ", currency: "USD" })],
      ] as const) {
        expect([symbol, reads({ symbol }, row)]).toEqual([symbol, row.metadata.ticker]);
      }
      for (const [symbol, row] of [
        // A bare symbol is the US line wherever it is bound, and VOD on Nasdaq is another listing than London's.
        ["VOD", saved("VOD:LSE", lse)],
        ["VOD:NASDAQ", saved("VOD", lse)],
        ["VOD:LSE", saved("VOD", { exchange: "NASDAQ", currency: "USD" })],
        ["VOD:LSE", saved("VOD", { ...lse, broker_contracts: [{ brokerId: "ibkr", conId: 7, symbol: "VOD" }] })],
        ["80700.HK", saved("0700:HKEX", { exchange: "HKEX", currency: "HKD" })],
      ] as const) {
        expect([symbol, reads({ symbol }, row)]).toEqual([symbol, symbol]);
      }
    });

    test("never reads a row that contradicts it, names another venue or counter, or holds a broker's lots", () => {
      for (const [bound, row] of [
        [{ symbol: "688825:XSHG", listing }, saved("688825:SSE", { assetCategory: "ETF" })],
        [{ symbol: "688825:XSHG", listing }, saved("688825:SSE", { currency: "USD" })],
        [{ symbol: "688825:XSHG" }, saved("688825:SSE", { exchange: "NASDAQ" })],
        // The Shanghai index and the Shenzhen bank share their six digits.
        [{ symbol: "000001:XSHG" }, saved("000001", { exchange: "SZSE" })],
        [{ symbol: "688825:XSHG" }, saved("688825")],
        [{ symbol: "0700:XHKG" }, saved("80700:HKEX", { currency: "CNY" })],
        [{ symbol: "80700:XHKG" }, saved("0700:HKEX", { currency: "HKD" })],
        [{ symbol: "0700:XHKG" }, saved("0700:HKEX", { currency: "CNY" })],
        [{ symbol: "80700:XHKG" }, saved("80700:HKEX", { currency: "HKD" })],
        [{ symbol: "0700:XHKG" }, saved("0700:HKEX", { currency: "HKD", isin: "US0378331005" })],
        [{ symbol: "000660:XSHE" }, saved("000660", { exchange: "SZSE", positions: [lot, { ...lot, broker: "ibkr", brokerInstanceId: "ibkr-1" }] })],
        [{ symbol: "688825:XSHG" }, saved("688825:SSE", { broker_contracts: [{ brokerId: "ibkr", conId: 7, symbol: "688825" }] })],
      ] as const) {
        expect([row.metadata.ticker, reads(bound, row)]).toEqual([row.metadata.ticker, bound.symbol]);
      }
      // With both spellings saved, each layout keeps its own row.
      const both = [saved("688825:SSE"), saved("688825:XSHG"), saved("688825", { exchange: "SSE" })];
      for (const symbol of ["688825:SSE", "688825:XSHG", "688825"]) expect(reads({ symbol }, ...both)).toBe(symbol);
    });

    test("prompts, forms and the sharing warning act on the row, from a follower in another window too", () => {
      const state = restored({ symbol: "688825:XSHG" }, saved("688825:SSE"));
      const pane = findPaneInstance(state.config.layout, "ticker-detail:main")!;
      expect(getFocusedTickerSymbol(state)).toBe("688825:SSE");
      expect(commandPromptTicker(state)).toEqual({ symbol: "688825:SSE", rootInstanceId: pane.instanceId });
      const def = { id: pane.paneId, name: "Research", component: () => null, defaultPosition: "right" as const,
        personalData: (context: Parameters<typeof holdsActiveTicker>[0]) => (holdsActiveTicker(context) ? "holdings" as const : null) };
      expect(panePersonalData({
        registry: { brokers: new Map(), getPanePluginId: () => null, getBrokerPluginId: () => null } as never,
        state, layout: state.config.layout, pane: { instance: pane, def },
      })).toBe("holdings");

      pane.binding = { kind: "follow", sourceInstanceId: "ticker-detail:elsewhere" };
      const elsewhere = { ...state, linkedTickers: { "ticker-detail:elsewhere": "688825:XSHG" } };
      expect(resolveTickerForPane(elsewhere, pane.instanceId)).toBe("688825:XSHG");
      expect(resolvePaneTickerReadKey(elsewhere, pane.instanceId)).toBe("688825:SSE");
    });
  });

  test("hydrates remembered pane-local tab and sort state from the previous session", () => {
    const config = createDefaultConfig("/tmp/gloomberb-test");
    const sessionSnapshot: AppSessionSnapshot = {
      paneState: {
        "portfolio-list:main": {
          collectionId: "watchlist",
          collectionSorts: {
            watchlist: { columnId: "change_pct", direction: "desc" },
          },
        },
        "ticker-detail:main": {
          activeTabId: "financials",
        },
      },
      focusedPaneId: "ticker-detail:main",
      statusBarVisible: true,
      openPaneIds: ["portfolio-list:main", "ticker-detail:main"],
      hydrationTargets: [],
      exchangeCurrencies: ["USD"],
      savedAt: Date.now(),
    };

    const state = createInitialState(config, sessionSnapshot);

    expect(state.paneState["portfolio-list:main"]).toEqual({
      collectionId: "watchlist",
      cursorSymbol: null,
      collectionSorts: {
        watchlist: { columnId: "change_pct", direction: "desc" },
      },
    });
    expect(state.paneState["ticker-detail:main"]).toEqual({
      activeTabId: "financials",
    });
    expect(state.focusedPaneId).toBe("ticker-detail:main");
  });

  test("raises the session-focused floating pane above stale saved z-order", () => {
    const config = createDefaultConfig("/tmp/gloomberb-test");
    config.layout = {
      ...config.layout,
      dockRoot: null,
      floating: [
        { instanceId: "ticker-detail:main", x: 4, y: 2, width: 60, height: 22, zIndex: 5 },
        { instanceId: "chat:main", x: 8, y: 4, width: 48, height: 18, zIndex: 20 },
      ],
    };
    config.layouts = config.layouts.map((entry, index) => (
      index === config.activeLayoutIndex ? { ...entry, layout: cloneLayout(config.layout) } : entry
    ));
    const sessionSnapshot: AppSessionSnapshot = {
      paneState: {},
      focusedPaneId: "ticker-detail:main",
      statusBarVisible: true,
      openPaneIds: ["ticker-detail:main", "chat:main"],
      hydrationTargets: [],
      exchangeCurrencies: ["USD"],
      savedAt: Date.now(),
    };

    const state = createInitialState(config, sessionSnapshot);
    const tickerEntry = state.config.layout.floating.find((entry) => entry.instanceId === "ticker-detail:main");
    const chatEntry = state.config.layout.floating.find((entry) => entry.instanceId === "chat:main");

    expect(tickerEntry?.zIndex).toBe(21);
    expect((tickerEntry?.zIndex ?? 0) > (chatEntry?.zIndex ?? 0)).toBe(true);
    expect(state.config.layouts[state.config.activeLayoutIndex]?.layout.floating.find(
      (entry) => entry.instanceId === "ticker-detail:main",
    )?.zIndex).toBe(21);
  });

  test("preserves broker portfolio selection until broker portfolios are restored", () => {
    const config = createDefaultConfig("/tmp/gloomberb-test");
    const brokerPortfolioId = buildBrokerPortfolioId("ibkr-live", "DU12345");
    const sessionSnapshot: AppSessionSnapshot = {
      paneState: {
        "portfolio-list:main": {
          collectionId: brokerPortfolioId,
          cursorSymbol: "AAPL",
        },
      },
      focusedPaneId: "portfolio-list:main",
      statusBarVisible: true,
      openPaneIds: ["portfolio-list:main", "ticker-detail:main"],
      hydrationTargets: [],
      exchangeCurrencies: ["USD"],
      savedAt: Date.now(),
    };

    const initial = createInitialState(config, sessionSnapshot);

    expect(initial.paneState["portfolio-list:main"]).toEqual({
      collectionId: brokerPortfolioId,
      cursorSymbol: "AAPL",
    });
    expect(resolveCollectionForPane(initial, "portfolio-list:main")).toBe(brokerPortfolioId);
    expect(resolveCollectionForPane(initial, "ticker-detail:main")).toBe(brokerPortfolioId);

    const nextConfig = {
      ...config,
      portfolios: [
        ...config.portfolios,
        {
          id: brokerPortfolioId,
          name: "IBKR DU12345",
          currency: "USD",
          brokerId: "ibkr",
          brokerInstanceId: "ibkr-live",
          brokerAccountId: "DU12345",
        },
      ],
    };

    const next = appReducer(initial, { type: "SET_CONFIG", config: nextConfig });

    expect(next.paneState["portfolio-list:main"]).toEqual({
      collectionId: brokerPortfolioId,
      cursorSymbol: "AAPL",
    });
    expect(resolveCollectionForPane(next, "portfolio-list:main")).toBe(brokerPortfolioId);
  });

  test("falls back for unknown non-broker collection ids", () => {
    const config = createDefaultConfig("/tmp/gloomberb-test");
    const sessionSnapshot: AppSessionSnapshot = {
      paneState: {
        "portfolio-list:main": {
          collectionId: "missing-collection",
        },
      },
      focusedPaneId: "portfolio-list:main",
      statusBarVisible: true,
      openPaneIds: ["portfolio-list:main", "ticker-detail:main"],
      hydrationTargets: [],
      exchangeCurrencies: ["USD"],
      savedAt: Date.now(),
    };

    const state = createInitialState(config, sessionSnapshot);

    expect(state.paneState["portfolio-list:main"]).toEqual({
      collectionId: "main",
      cursorSymbol: null,
    });
    expect(resolveCollectionForPane(state, "portfolio-list:main")).toBe("main");
  });
});

describe("broker account cache", () => {
  test("stores broker accounts by instance id", () => {
    const state = createInitialState(createDefaultConfig("/tmp/gloomberb-test"));
    const next = appReducer(state, {
      type: "SET_BROKER_ACCOUNTS",
      instanceId: "ibkr-flex",
      accounts: [{ accountId: "DU12345", name: "DU12345", totalCashValue: 10 }],
    });

    expect(next.brokerAccounts).toEqual({
      "ibkr-flex": [{ accountId: "DU12345", name: "DU12345", totalCashValue: 10 }],
    });
  });

  test("preserves cached broker accounts across unrelated config updates", () => {
    const config = createDefaultConfig("/tmp/gloomberb-test");
    config.brokerInstances.push({
      id: "ibkr-flex",
      brokerType: "ibkr",
      label: "Flex",
      connectionMode: "flex",
      config: { connectionMode: "flex", flex: { token: "t", queryId: "q" } },
      enabled: true,
    });
    const state = appReducer(createInitialState(config), {
      type: "SET_BROKER_ACCOUNTS",
      instanceId: "ibkr-flex",
      accounts: [{ accountId: "DU12345", name: "DU12345", totalCashValue: 10 }],
    });

    const next = appReducer(state, { type: "SET_CONFIG", config: { ...config, theme: "amber" } });

    expect(next.brokerAccounts).toEqual(state.brokerAccounts);
  });

  test("clears cached broker accounts when the broker instance is removed", () => {
    const config = createDefaultConfig("/tmp/gloomberb-test");
    config.brokerInstances.push({
      id: "ibkr-flex",
      brokerType: "ibkr",
      label: "Flex",
      connectionMode: "flex",
      config: { connectionMode: "flex", flex: { token: "t", queryId: "q" } },
      enabled: true,
    });
    const state = appReducer(createInitialState(config), {
      type: "SET_BROKER_ACCOUNTS",
      instanceId: "ibkr-flex",
      accounts: [{ accountId: "DU12345", name: "DU12345", totalCashValue: 10 }],
    });

    const next = appReducer(state, {
      type: "SET_CONFIG",
      config: { ...config, brokerInstances: [] },
    });

    expect(next.brokerAccounts).toEqual({});
  });
});

describe("pane state updates", () => {
  test("a no-op pane patch leaves pane state and config alone, and once its key is chosen returns the state object", () => {
    const initial = createInitialState(createDefaultConfig("/tmp/gloomberb-test"));
    initial.paneState["portfolio-list:main"] = {
      collectionId: "main",
      cursorSymbol: "AAPL",
    };
    const patch = { type: "UPDATE_PANE_STATE", paneId: "portfolio-list:main", patch: { cursorSymbol: "AAPL" } } as const;

    const marked = appReducer(initial, patch);
    expect(marked.paneState).toBe(initial.paneState);
    expect(marked.config).toBe(initial.config);
    expect(appReducer(marked, patch)).toBe(marked);
  });

  test("a value written in this session is chosen, by any write and even unchanged; one restored with a desk is not", () => {
    const config = createDefaultConfig("/tmp/gloomberb-test");
    const home = config.activeLayoutIndex;
    const away = home === 0 ? 1 : 0;
    config.layouts[home] = { ...config.layouts[home]!, paneState: { "ticker-detail:main": { activeTabId: "earnings-calls" } } };
    config.layouts[away] = { name: "Away", layout: cloneLayout(config.layouts[home]!.layout), paneState: { "ticker-detail:main": { activeTabId: "risk-factors" } } };
    let state = createInitialState(config);
    expect(state.paneState["ticker-detail:main"]?.activeTabId).toBe("earnings-calls");
    expect(isPaneChoice(state, "ticker-detail:main", "activeTabId")).toBe(false);

    // A command or link asking for the tab the pane already saved.
    state = appReducer(state, { type: "UPDATE_PANE_STATE", paneId: "ticker-detail:main", patch: { activeTabId: "earnings-calls" } });
    expect(isPaneChoice(state, "ticker-detail:main", "activeTabId")).toBe(true);
    expect(isPaneChoice(state, "ticker-detail:main", "cursorSymbol")).toBe(false);

    state = appReducer(state, { type: "UPDATE_PLUGIN_PANE_STATE", paneId: "market-movers:main", pluginId: "market-movers", key: "activeTab", value: "gaps" });
    expect(isPaneChoice(state, "market-movers:main", pluginChoiceKey("market-movers", "activeTab"))).toBe(true);
    state = appReducer(state, { type: "CHOOSE_PANE_STATE", paneId: "jobs:main", key: "view" });
    expect(isPaneChoice(state, "jobs:main", "view")).toBe(true);

    // A desk opens as saved, its panes' choices from an earlier session, even
    // a pane that shares an id with one chosen on the other desk.
    expect(JSON.stringify(state.config)).not.toContain("paneChoices");
    state = appReducer(state, { type: "SWITCH_LAYOUT", index: away });
    expect(state.paneState["ticker-detail:main"]?.activeTabId).toBe("risk-factors");
    expect(isPaneChoice(state, "ticker-detail:main", "activeTabId")).toBe(false);
    state = appReducer(state, { type: "SWITCH_LAYOUT", index: home });
    expect(state.paneState["ticker-detail:main"]?.activeTabId).toBe("earnings-calls");
    expect(isPaneChoice(state, "ticker-detail:main", "activeTabId")).toBe(false);
  });

  test("a value only Pro opens shows the free fallback when restored without Pro, and itself once chosen or with Pro", () => {
    const proOnly = (tab: string) => tab === "earnings-calls";
    const shown = (value: string, chosen: boolean, hasProAccess: boolean) => shownPaneChoice(value, { chosen, hasProAccess, proOnly, fallback: "overview" });
    expect(shown("earnings-calls", false, false)).toBe("overview");
    expect(shown("earnings-calls", true, false)).toBe("earnings-calls");
    expect(shown("earnings-calls", false, true)).toBe("earnings-calls");
    expect(shown("chart", false, false)).toBe("chart");
  });

  test("keeps pane runtime state scoped to each saved layout", () => {
    let state = createInitialState(createDefaultConfig("/tmp/gloomberb-test"));
    const originalLayoutIndex = state.config.activeLayoutIndex;

    state = appReducer(state, {
      type: "UPDATE_PANE_STATE",
      paneId: "ticker-detail:main",
      patch: { activeTabId: "chart" },
    });
    state = appReducer(state, { type: "DUPLICATE_LAYOUT", index: originalLayoutIndex });
    const duplicateLayoutIndex = state.config.activeLayoutIndex;

    state = appReducer(state, {
      type: "UPDATE_PANE_STATE",
      paneId: "ticker-detail:main",
      patch: { activeTabId: "financials" },
    });

    expect(state.config.layouts[duplicateLayoutIndex]?.paneState?.["ticker-detail:main"]?.activeTabId).toBe("financials");

    state = appReducer(state, { type: "SWITCH_LAYOUT", index: originalLayoutIndex });
    expect(state.paneState["ticker-detail:main"]?.activeTabId).toBe("chart");
    expect(state.config.layouts[originalLayoutIndex]?.paneState?.["ticker-detail:main"]?.activeTabId).toBe("chart");

    state = appReducer(state, { type: "SWITCH_LAYOUT", index: duplicateLayoutIndex });
    expect(state.paneState["ticker-detail:main"]?.activeTabId).toBe("financials");
  });

  test("switching layouts back and forth keeps no copy of pane state per switch", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-test");
    const home = config.activeLayoutIndex;
    const away = home === 0 ? 1 : 0;
    const articles = Array.from({ length: 50 }, (_, index) => ({ id: `a${index}`, tags: ["markets"] }));
    config.layouts[home] = {
      ...config.layouts[home]!,
      paneState: { "ticker-detail:main": { pluginState: { news: { articles } } } },
    };
    let state = createInitialState(config);
    // Built in a function so no copy stays on this frame's stack.
    const switchBackAndForth = (times: number) => {
      const copies: WeakRef<object>[] = [];
      for (let index = 0; index < times; index += 1) {
        state = appReducer(state, { type: "SWITCH_LAYOUT", index: away });
        state = appReducer(state, { type: "SWITCH_LAYOUT", index: home });
        const live = state.paneState["ticker-detail:main"]?.pluginState as { news: { articles: object } };
        copies.push(new WeakRef(live.news.articles));
      }
      return copies;
    };
    const copies = switchBackAndForth(40);
    await Bun.sleep(0);
    Bun.gc(true);

    expect(new Set(copies.map((copy) => copy.deref()).filter(Boolean)).size).toBeLessThanOrEqual(2);
    expect((state.paneState["ticker-detail:main"]?.pluginState as { news: { articles: unknown[] } }).news.articles).toHaveLength(50);
  });

  test("hydrates saved layout pane state before legacy session pane state", () => {
    const config = createDefaultConfig("/tmp/gloomberb-test");
    config.layouts[config.activeLayoutIndex] = {
      ...config.layouts[config.activeLayoutIndex]!,
      paneState: {
        "ticker-detail:main": { activeTabId: "chart" },
      },
      focusedPaneId: "ticker-detail:main",
    };
    const sessionSnapshot: AppSessionSnapshot = {
      paneState: {
        "ticker-detail:main": { activeTabId: "overview" },
      },
      focusedPaneId: "portfolio-list:main",
      statusBarVisible: true,
      openPaneIds: ["portfolio-list:main", "ticker-detail:main"],
      hydrationTargets: [],
      exchangeCurrencies: ["USD"],
      savedAt: Date.now(),
    };

    const state = createInitialState(config, sessionSnapshot);

    expect(state.paneState["ticker-detail:main"]?.activeTabId).toBe("chart");
    expect(state.focusedPaneId).toBe("ticker-detail:main");
  });
});

describe("quote merging", () => {
  test("does not overwrite live broker quotes with cloud updates", () => {
    const config = createDefaultConfig("/tmp/gloomberb-test");
    const initial = createInitialState(config);
    initial.financials.set("AAPL", createTestFinancials({
      quote: {
        symbol: "AAPL",
        providerId: "ibkr",
        price: 201,
        currency: "USD",
        change: 1,
        changePercent: 0.5,
        lastUpdated: Date.now(),
        dataSource: "live",
      },
    }));

    const next = appReducer(initial, {
      type: "MERGE_QUOTE",
      symbol: "AAPL",
      quote: {
        symbol: "AAPL",
        providerId: "gloomberb-cloud",
        price: 199,
        currency: "USD",
        change: -1,
        changePercent: -0.5,
        lastUpdated: Date.now(),
        dataSource: "live",
      },
    });

    expect(next.financials.get("AAPL")?.quote?.price).toBe(201);
    expect(next.financials.get("AAPL")?.quote?.providerId).toBe("ibkr");
  });

  test("merges cloud quotes into existing fundamentals without wiping them", () => {
    const config = createDefaultConfig("/tmp/gloomberb-test");
    const initial = createInitialState(config);
    initial.financials.set("AAPL", createTestFinancials({ profile: { description: "Apple" }, fundamentals: { trailingPE: 30 } }));

    const next = appReducer(initial, {
      type: "MERGE_QUOTE",
      symbol: "AAPL",
      quote: {
        symbol: "AAPL",
        providerId: "gloomberb-cloud",
        price: 200,
        currency: "USD",
        change: 2,
        changePercent: 1,
        lastUpdated: Date.now(),
        dataSource: "live",
      },
    });

    expect(next.financials.get("AAPL")?.profile?.description).toBe("Apple");
    expect(next.financials.get("AAPL")?.fundamentals?.trailingPE).toBe(30);
    expect(next.financials.get("AAPL")?.quote?.price).toBe(200);
  });

  test("preserves existing bid ask when a streaming quote only updates last price", () => {
    const config = createDefaultConfig("/tmp/gloomberb-test");
    const initial = createInitialState(config);
    initial.financials.set("AAPL", createTestFinancials({
      quote: {
        symbol: "AAPL",
        providerId: "gloomberb-cloud",
        price: 200,
        currency: "USD",
        change: 2,
        changePercent: 1,
        bid: 199.95,
        ask: 200.05,
        bidSize: 10,
        askSize: 12,
        lastUpdated: Date.now() - 1000,
        dataSource: "delayed",
      },
    }));

    const next = appReducer(initial, {
      type: "MERGE_QUOTE",
      symbol: "AAPL",
      quote: {
        symbol: "AAPL",
        providerId: "gloomberb-cloud",
        price: 201,
        currency: "USD",
        change: 3,
        changePercent: 1.5,
        lastUpdated: Date.now(),
        dataSource: "live",
      },
    });

    expect(next.financials.get("AAPL")?.quote?.price).toBe(201);
    expect(next.financials.get("AAPL")?.quote?.bid).toBe(199.95);
    expect(next.financials.get("AAPL")?.quote?.ask).toBe(200.05);
    expect(next.financials.get("AAPL")?.quote?.bidSize).toBe(10);
    expect(next.financials.get("AAPL")?.quote?.askSize).toBe(12);
  });

  test("ignores same-currency quotes that differ by a likely 100x unit mismatch", () => {
    const config = createDefaultConfig("/tmp/gloomberb-test");
    const initial = createInitialState(config);
    initial.financials.set("IQE", createTestFinancials({
      quote: {
        symbol: "IQE.L",
        providerId: "gloom",
        price: 0.245,
        currency: "GBP",
        change: -0.021,
        changePercent: -7.89,
        lastUpdated: Date.now() - 1000,
        dataSource: "delayed",
      },
    }));

    const next = appReducer(initial, {
      type: "MERGE_QUOTE",
      symbol: "IQE",
      quote: {
        symbol: "IQE",
        providerId: "gloomberb-cloud",
        price: 24.5,
        currency: "GBP",
        change: -2.1,
        changePercent: -7.89,
        lastUpdated: Date.now(),
        dataSource: "live",
      },
    });

    expect(next.financials.get("IQE")?.quote?.price).toBe(0.245);
    expect(next.financials.get("IQE")?.quote?.symbol).toBe("IQE.L");
    expect(next.financials.get("IQE")?.quote?.dataSource).toBe("delayed");
  });
});

describe("full view", () => {
  test("a full view has the window until a layout or one of its panes takes it back, and the session reopens it", () => {
    const config = createDefaultConfig("/tmp/gloomberb-test");
    const paneId = config.layout.instances[0]!.instanceId;
    const open = (state: AppState) => appReducer(state, { type: "OPEN_FULL_VIEW", id: "ask" });
    const base = createInitialState(config);
    expect(base.activeFullViewId).toBeNull();

    const opened = open(base);
    expect(opened.activeFullViewId).toBe("ask");
    // Opening it again, or closing it twice, changes nothing a view would redraw for.
    expect(open(opened)).toBe(opened);
    expect(appReducer(base, { type: "CLOSE_FULL_VIEW" })).toBe(base);
    expect(appReducer(opened, { type: "CLOSE_FULL_VIEW" }).activeFullViewId).toBeNull();

    // The layout under it is the one on screen already, and its key still leaves the full view.
    expect(appReducer(opened, { type: "SWITCH_LAYOUT", index: config.activeLayoutIndex }).activeFullViewId).toBeNull();
    expect(appReducer(opened, { type: "FOCUS_PANE", paneId }).activeFullViewId).toBeNull();
    // Its own pane is in no layout: focusing it leaves the layout's focus alone.
    expect(appReducer(opened, { type: "FOCUS_PANE", paneId: "askg:full-view" })).toBe(opened);
    // Anything else leaves it where it is.
    expect(appReducer(opened, { type: "SET_COMMAND_BAR", open: true, query: "" }).activeFullViewId).toBe("ask");

    const snapshot = { activeFullViewId: "ask" } as AppSessionSnapshot;
    expect(createInitialState(config, snapshot).activeFullViewId).toBe("ask");
  });
});

describe("a pane drawn inside another", () => {
  test("what it sets of itself stays with it: the app's state and every saved config are left without it", () => {
    const config = createDefaultConfig("/tmp/gloomberb-test");
    let state = createInitialState(config);
    let dispatched = 0;
    const outer = {
      getState: () => state,
      dispatch: (action: Parameters<typeof appReducer>[1]) => {
        dispatched += 1;
        state = appReducer(state, action);
      },
      subscribe: () => () => {},
    };
    const id = `${EMBEDDED_PANE_ID_PREFIX}ticker-detail:turn:1`;
    const instance = createPaneInstance("ticker-detail", { instanceId: id, binding: { kind: "fixed", symbol: "NVDA" }, settings: { range: "1Y" } });
    const store = createEmbeddedPaneStore(outer, "askg:main", instance, {});
    expect(store.ephemeral).toBe(true);

    // The pane finds itself in the layout it reads, as a pane in a layout does.
    const seen = store.getState().config;
    expect(findPaneInstance(seen.layout, id)).toBe(instance);
    expect(findPaneInstance(state.config.layout, id)).toBeUndefined();

    // A setting it changes, its place and its view state are its own.
    const moved = { ...seen.layout, instances: seen.layout.instances.map((entry) => (entry.instanceId === id ? { ...entry, settings: { range: "3M" } } : entry)) };
    store.dispatch({ type: "SET_CONFIG", config: { ...seen, layout: moved } });
    store.dispatch({ type: "UPDATE_LAYOUT", layout: moved });
    store.dispatch({ type: "UPDATE_PANE_STATE", paneId: id, patch: { activeTabId: "financials" } });
    expect(store.getInstance().settings).toEqual({ range: "3M" });
    expect(store.getPaneState()).toMatchObject({ activeTabId: "financials" });
    expect(dispatched).toBe(0);
    expect(state.paneState[id]).toBeUndefined();

    // A press in it gives the keyboard to the pane that holds it; anything about another pane goes on to the app.
    store.dispatch({ type: "FOCUS_PANE", paneId: id });
    store.dispatch({ type: "UPDATE_PANE_STATE", paneId: "portfolio-list:main", patch: { cursorSymbol: "AAPL" } });
    expect(dispatched).toBe(2);
    expect(state.paneState["portfolio-list:main"]).toMatchObject({ cursorSymbol: "AAPL" });

    // Whatever reads a config through it and saves it saves no trace of the pane.
    const held = store.getState().config;
    const withSaved = { ...held, layouts: held.layouts.map((saved) => ({ ...saved, layout: held.layout, paneState: { [id]: { activeTabId: "financials" } } })) };
    const saved = withoutEmbeddedPanes(withSaved);
    expect(JSON.stringify(saved)).not.toContain(EMBEDDED_PANE_ID_PREFIX);
    expect(saved.layout.instances).toHaveLength(config.layout.instances.length);
    expect(withoutEmbeddedPanes(config)).toBe(config);
  });
});

describe("layout focus fallback", () => {
  test("switching to an old layout without focused metadata uses that layout's top floating pane", () => {
    const config = createDefaultConfig("/tmp/gloomberb-test");
    const targetLayout = {
      ...cloneLayout(config.layout),
      dockRoot: null,
      floating: [
        { instanceId: "chat:main", x: 4, y: 2, width: 36, height: 10, zIndex: 70 },
        { instanceId: "ticker-detail:main", x: 12, y: 4, width: 36, height: 10, zIndex: 95 },
      ],
    };
    config.layouts = [
      { name: "Current", layout: cloneLayout(config.layout), paneState: {} },
      { name: "Floating", layout: cloneLayout(targetLayout), paneState: {} },
    ];
    config.activeLayoutIndex = 0;

    let state = createInitialState(config);
    state = appReducer(state, { type: "FOCUS_PANE", paneId: "chat:main" });
    state = appReducer(state, { type: "SWITCH_LAYOUT", index: 1 });

    const chatEntry = state.config.layout.floating.find((entry) => entry.instanceId === "chat:main");
    const tickerEntry = state.config.layout.floating.find((entry) => entry.instanceId === "ticker-detail:main");
    expect(state.focusedPaneId).toBe("ticker-detail:main");
    expect((tickerEntry?.zIndex ?? 0) > (chatEntry?.zIndex ?? 0)).toBe(true);
  });

  test("starts with the top floating pane focused when no session pane is active", () => {
    const config = createDefaultConfig("/tmp/gloomberb-test");
    const layout = {
      ...cloneLayout(config.layout),
      dockRoot: { kind: "pane" as const, instanceId: "portfolio-list:main" },
      floating: [
        { instanceId: "chat:main", x: 4, y: 2, width: 36, height: 10, zIndex: 70 },
        { instanceId: "ticker-detail:main", x: 12, y: 4, width: 36, height: 10, zIndex: 95 },
      ],
    };

    const state = createInitialState({
      ...config,
      layout,
      layouts: [{ name: "Default", layout: cloneLayout(layout) }],
    });

    expect(state.focusedPaneId).toBe("ticker-detail:main");
  });

  test("focuses the highest remaining floating pane when the focused floating pane closes", () => {
    const config = createDefaultConfig("/tmp/gloomberb-test");
    const backgroundPane = createPaneInstance("chat", {
      instanceId: "chat:background",
      binding: { kind: "none" },
    });
    const topPane = createPaneInstance("help", {
      instanceId: "help:top",
      binding: { kind: "none" },
    });
    const layout = {
      ...cloneLayout(config.layout),
      instances: [...config.layout.instances, backgroundPane, topPane],
      floating: [
        { instanceId: "chat:background", x: 4, y: 2, width: 36, height: 10, zIndex: 70 },
        { instanceId: "help:top", x: 12, y: 4, width: 36, height: 10, zIndex: 95 },
      ],
    };
    const state = createInitialState({
      ...config,
      layout,
      layouts: [{ name: "Default", layout: cloneLayout(layout) }],
    });
    state.focusedPaneId = "help:top";

    const nextLayout = {
      ...cloneLayout(layout),
      instances: layout.instances.filter((instance) => instance.instanceId !== "help:top"),
      floating: layout.floating.filter((entry) => entry.instanceId !== "help:top"),
    };
    const next = appReducer(state, { type: "UPDATE_LAYOUT", layout: nextLayout });

    expect(next.focusedPaneId).toBe("chat:background");
  });
});

describe("layout history", () => {
  test("tracks layout undo and redo history", () => {
    const initial = createInitialState(createDefaultConfig("/tmp/gloomberb-test"));
    const defaultRatio = initial.config.layout.dockRoot && initial.config.layout.dockRoot.kind === "split"
      ? initial.config.layout.dockRoot.ratio
      : null;
    const changedLayout = cloneLayout(initial.config.layout);
    if (!changedLayout.dockRoot || changedLayout.dockRoot.kind !== "split") {
      throw new Error("expected split dock root");
    }
    changedLayout.dockRoot.ratio = 0.5;

    const withHistory = appReducer(initial, { type: "PUSH_LAYOUT_HISTORY" });
    const changed = appReducer(withHistory, { type: "UPDATE_LAYOUT", layout: changedLayout });

    expect(changed.layoutHistory[0]?.past).toHaveLength(1);
    expect(changed.config.layout.dockRoot && changed.config.layout.dockRoot.kind === "split"
      ? changed.config.layout.dockRoot.ratio
      : null).toBe(0.5);

    const undone = appReducer(changed, { type: "UNDO_LAYOUT" });
    expect(undone.config.layout.dockRoot && undone.config.layout.dockRoot.kind === "split"
      ? undone.config.layout.dockRoot.ratio
      : null).toBe(defaultRatio);
    expect(undone.layoutHistory[0]?.future).toHaveLength(1);

    const redone = appReducer(undone, { type: "REDO_LAYOUT" });
    expect(redone.config.layout.dockRoot && redone.config.layout.dockRoot.kind === "split"
      ? redone.config.layout.dockRoot.ratio
      : null).toBe(0.5);
    expect(redone.layoutHistory[0]?.past).toHaveLength(1);
  });

  test("keeps layout history isolated per saved layout", () => {
    const initial = createInitialState(createDefaultConfig("/tmp/gloomberb-test"));
    const defaultRatio = initial.config.layout.dockRoot && initial.config.layout.dockRoot.kind === "split"
      ? initial.config.layout.dockRoot.ratio
      : null;
    const newLayoutIndex = initial.config.layouts.length;

    const firstLayout = cloneLayout(initial.config.layout);
    if (!firstLayout.dockRoot || firstLayout.dockRoot.kind !== "split") {
      throw new Error("expected split dock root");
    }
    firstLayout.dockRoot.ratio = 0.45;
    let state = appReducer(initial, { type: "PUSH_LAYOUT_HISTORY" });
    state = appReducer(state, { type: "UPDATE_LAYOUT", layout: firstLayout });
    state = appReducer(state, { type: "NEW_LAYOUT", name: "Research" });

    const noUndoOnFreshLayout = appReducer(state, { type: "UNDO_LAYOUT" });
    expect(noUndoOnFreshLayout.config.activeLayoutIndex).toBe(newLayoutIndex);
    expect(noUndoOnFreshLayout.config.layout).toEqual(createBlankLayout());
    expect(noUndoOnFreshLayout.focusedPaneId).toBeNull();

    const secondLayout = cloneLayout(initial.config.layout);
    if (!secondLayout.dockRoot || secondLayout.dockRoot.kind !== "split") {
      throw new Error("expected split dock root");
    }
    secondLayout.dockRoot.ratio = 0.55;
    state = appReducer(noUndoOnFreshLayout, { type: "PUSH_LAYOUT_HISTORY" });
    state = appReducer(state, { type: "UPDATE_LAYOUT", layout: secondLayout });

    const backToFirst = appReducer(state, { type: "SWITCH_LAYOUT", index: 0 });
    const firstUndone = appReducer(backToFirst, { type: "UNDO_LAYOUT" });
    expect(firstUndone.config.activeLayoutIndex).toBe(0);
    expect(firstUndone.config.layout.dockRoot && firstUndone.config.layout.dockRoot.kind === "split"
      ? firstUndone.config.layout.dockRoot.ratio
      : null).toBe(defaultRatio);

    const backToSecond = appReducer(firstUndone, { type: "SWITCH_LAYOUT", index: newLayoutIndex });
    const secondUndone = appReducer(backToSecond, { type: "UNDO_LAYOUT" });
    expect(secondUndone.config.activeLayoutIndex).toBe(newLayoutIndex);
    expect(secondUndone.config.layout).toEqual(createBlankLayout());
  });
});

describe("a ticker pane whose source is gone", () => {
  const LIST = "portfolio-list:main";
  const pane = (paneId: string, instanceId: string, binding: PaneBinding, title?: string) => (
    createPaneInstance(paneId, { instanceId, binding, title })
  );
  const follow = (sourceInstanceId: string): PaneBinding => ({ kind: "follow", sourceInstanceId });
  /** A list, a quote monitor and research following it, options following the quote monitor, and floating news. */
  const desk = (): LayoutConfig => ({
    dockRoot: {
      kind: "split", axis: "horizontal", ratio: 0.3,
      first: { kind: "pane", instanceId: LIST },
      second: {
        kind: "split", axis: "vertical", ratio: 0.4,
        first: { kind: "pane", instanceId: "quote-monitor:q" },
        second: {
          kind: "split", axis: "horizontal", ratio: 0.5,
          first: { kind: "pane", instanceId: "options:o" },
          second: { kind: "pane", instanceId: "ticker-research:r" },
        },
      },
    },
    instances: [
      createPaneInstance("portfolio-list", { instanceId: LIST, binding: { kind: "none" }, params: { collectionId: "main" } }),
      pane("quote-monitor", "quote-monitor:q", follow(LIST)),
      pane("options", "options:o", follow("quote-monitor:q")),
      pane("ticker-research", "ticker-research:r", follow(LIST)),
      pane("ticker-news", "ticker-news:n", follow(LIST), "CN AAPL"),
    ],
    floating: [{ instanceId: "ticker-news:n", x: 20, y: 6, width: 60, height: 14 }],
    detached: [],
  });
  const deskState = (layouts: Array<Partial<SavedLayout> & { layout: LayoutConfig }>, cursorSymbol?: string): AppState => {
    const config = createDefaultConfig("/tmp/gloomberb-orphan-test");
    config.layout = cloneLayout(layouts[0]!.layout);
    config.layouts = layouts.map((entry, index) => ({ name: `Desk ${index + 1}`, ...entry }));
    config.activeLayoutIndex = 0;
    const state = createInitialState(config);
    return cursorSymbol ? { ...state, paneState: { ...state.paneState, [LIST]: { ...state.paneState[LIST], cursorSymbol } } } : state;
  };
  const closeList = (state: AppState): AppState => (
    appReducer(state, { type: "UPDATE_LAYOUT", layout: removePane(state.config.layout, LIST) })
  );
  const bindings = (layout: LayoutConfig) => Object.fromEntries(layout.instances.map((entry) => [entry.instanceId, entry.binding]));
  const followersInPlace = (layout: LayoutConfig) => {
    const root = desk().dockRoot;
    expect(layout.dockRoot).toEqual(root?.kind === "split" ? root.second : null);
    expect(layout.floating).toEqual([expect.objectContaining({ instanceId: "ticker-news:n", x: 20, y: 6, width: 60, height: 14 })]);
  };
  const unlinked = {
    "quote-monitor:q": { kind: "none" },
    "options:o": follow("quote-monitor:q"),
    "ticker-research:r": { kind: "none" },
    "ticker-news:n": { kind: "none" },
  };

  test("stays where it was when the list closed had nothing selected, through a reload, and undo links it again", () => {
    const open = appReducer(deskState([{ layout: desk() }]), { type: "PUSH_LAYOUT_HISTORY" });
    const closed = closeList(open);
    expect(bindings(closed.config.layout)).toEqual(unlinked);
    followersInPlace(closed.config.layout);
    // It names no ticker it no longer shows.
    expect(findPaneInstance(closed.config.layout, "ticker-news:n")).toMatchObject({
      title: "CN",
      unlinkedFrom: { instanceId: LIST, paneId: "portfolio-list", auto: true },
    });

    const reloaded = loadedConfig(normalizeConfigForSave(closed.config));
    expect(bindings(reloaded.layout)).toEqual(unlinked);
    expect(bindings(reloaded.layouts[0]!.layout)).toEqual(unlinked);
    followersInPlace(reloaded.layout);

    const undone = appReducer(closed, { type: "UNDO_LAYOUT" });
    expect(undone.config.layout.dockRoot).toEqual(desk().dockRoot);
    expect(undone.config.layout.instances.map(({ instanceId, binding, title, unlinkedFrom }) => ({ instanceId, binding, title, unlinkedFrom })))
      .toEqual(desk().instances.map(({ instanceId, binding, title }) => ({ instanceId, binding, title, unlinkedFrom: undefined })));
  });

  test("is pinned on the list's ticker when it had one", () => {
    expect(bindings(closeList(deskState([{ layout: desk() }], "NVDA")).config.layout)).toEqual({
      "quote-monitor:q": { kind: "fixed", symbol: "NVDA" },
      "options:o": follow("quote-monitor:q"),
      "ticker-research:r": { kind: "fixed", symbol: "NVDA" },
      "ticker-news:n": { kind: "fixed", symbol: "NVDA" },
    });
  });

  test("stays unlinked on reload beside another list, where a pane saved without a link joins that list", () => {
    const layout = desk();
    layout.instances.push(createPaneInstance("portfolio-list", { instanceId: "portfolio-list:other", binding: { kind: "none" }, params: { collectionId: "main" } }));
    layout.floating.push({ instanceId: "portfolio-list:other", x: 0, y: 0, width: 40, height: 12 });
    const closed = closeList(deskState([{ layout }]));
    const saved = normalizeConfigForSave(closed.config);
    expect(bindings(loadedConfig(saved).layout)).toMatchObject(unlinked);
    const old = structuredClone(saved);
    for (const entry of old.layouts[0]!.layout.instances) delete entry.unlinkedFrom;
    expect(bindings(loadedConfig(old).layouts[0]!.layout)).toMatchObject({
      "quote-monitor:q": follow("portfolio-list:other"),
      "ticker-news:n": follow("portfolio-list:other"),
    });
  });

  // A layout copied from another keeps its pane ids, so the tab just left can hold the same ids on other tickers.
  test("opening a saved layout whose source is missing takes the ticker from that layout, never from the one before it", () => {
    const orphaned = desk();
    orphaned.dockRoot = desk().dockRoot?.kind === "split" ? (desk().dockRoot as Extract<DockLayoutNode, { kind: "split" }>).second : null;
    orphaned.instances = orphaned.instances.filter((entry) => entry.instanceId !== LIST);
    const target = { layout: orphaned, paneState: { "ticker-news:n": { cursorSymbol: "MSFT" } } };
    const expected = { ...unlinked, "ticker-news:n": { kind: "fixed", symbol: "MSFT" } };

    const before = deskState([{ layout: desk() }, target], "NVDA");
    const switched = appReducer(before, { type: "SWITCH_LAYOUT", index: 1 });
    expect(bindings(switched.config.layout)).toEqual(expected);
    followersInPlace(switched.config.layout);
    // The saved copy says the same, and coming back finds the first tab untouched.
    expect(bindings(switched.config.layouts[1]!.layout)).toEqual(expected);
    const back = appReducer(switched, { type: "SWITCH_LAYOUT", index: 0 });
    expect(bindings(back.config.layout)).toEqual(bindings(desk()));

    const opened = [
      appReducer(before, { type: "DUPLICATE_LAYOUT", index: 1 }),
      appReducer(before, { type: "DELETE_LAYOUT", index: 0 }),
      appReducer(before, { type: "INSTALL_LAYOUT_COPY", name: "Shared", ...target }),
      appReducer(before, { type: "REPLACE_LAYOUT_CONTENT", index: 0, ...target }),
    ];
    for (const state of opened) expect(bindings(state.config.layout)).toEqual(expected);
  });

  test("a damaged pane in a saved layout loads as an empty one", () => {
    const config = deskState([{ layout: desk() }]).config;
    const saved = JSON.parse(JSON.stringify(normalizeConfigForSave(config)));
    const { layout } = saved.layouts[0];
    layout.instances = [
      ...[null, "options", {}, { instanceId: "holders:no-type" }],
      { instanceId: "quote-monitor:q", paneId: "quote-monitor", binding: { kind: "fixed", symbol: 7 }, settings: "x", params: 3 },
      { instanceId: "options:o", paneId: "options", binding: { kind: "follow" }, title: 4, placementMemory: "x", unlinkedFrom: [] },
      { instanceId: "ticker-research:r", paneId: "ticker-research", binding: "AAPL" },
      { instanceId: "ticker-news:n", paneId: "ticker-news", binding: { kind: "fixed", symbol: "  " } },
    ];
    saved.layout = layout;
    const state = createInitialState(loadedConfig(saved));
    expect(bindings(state.config.layout)).toEqual({
      "quote-monitor:q": { kind: "none" }, "options:o": { kind: "none" }, "ticker-research:r": { kind: "none" }, "ticker-news:n": { kind: "none" },
    });
    followersInPlace(state.config.layout);
  });

  test("a config from another device keeps panes whose source it no longer has", () => {
    const state = deskState([{ layout: desk() }]);
    const layout = removePaneInstances(desk(), [LIST]);
    const adopted = appReducer(state, {
      type: "SET_CONFIG",
      config: { ...state.config, layout, layouts: [{ ...state.config.layouts[0]!, layout }] },
    });
    expect(bindings(adopted.config.layout)).toEqual(unlinked);
    followersInPlace(adopted.config.layout);
  });
});

describe("saved layouts", () => {
  test("the Layouts window is never saved into a layout, and LAY and `gloom layout` count the same windows", () => {
    // LAY, New, "Metals Macro", quit, relaunch, Alt+1: Default reopened with the Layouts window on top,
    // and `gloom layout` said 7 panes, 3 floating where LAY listed "4 docked · 2 floating".
    const initial = createInitialState(createDefaultConfig("/tmp/gloomberb-transient-layout-test"));
    const lay = createPaneInstance("layout-marketplace");
    const withLay = addPaneFloating(initial.config.layout, lay, 160, 48);
    let state = appReducer(initial, { type: "UPDATE_LAYOUT", layout: withLay });
    state = appReducer(state, { type: "FOCUS_PANE", paneId: lay.instanceId });
    // Open, it is on screen and saved nowhere.
    expect(state.config.layout.floating.some((entry) => entry.instanceId === lay.instanceId)).toBe(true);
    expect(state.config.layouts[0]!.layout.instances.some((instance) => instance.paneId === "layout-marketplace")).toBe(false);
    expect(state.config.layouts[0]!.focusedPaneId).toBeNull();
    state = appReducer(state, { type: "NEW_LAYOUT", name: "Metals Macro" });
    // The config written at quit, read back at relaunch: Default reopens as it was before LAY.
    const relaunched = createInitialState(loadedConfig(normalizeConfigForSave(state.config)));
    const back = appReducer(relaunched, { type: "SWITCH_LAYOUT", index: 0 });
    expect(back.config.layout.instances.map((instance) => instance.paneId)).toEqual(initial.config.layout.instances.map((instance) => instance.paneId));
    // A layout saved with it before this fix is read without it.
    const stale = { ...state.config, layouts: state.config.layouts.map((entry, index) => index === 0 ? { ...entry, layout: withLay } : entry) };
    expect(loadedConfig(normalizeConfigForSave(stale)).layouts[0]!.layout.instances.some((instance) => instance.paneId === "layout-marketplace")).toBe(false);
    // One count for both: the Layouts window is not one of a layout's windows.
    const counts = layoutWindowCounts(withLay);
    expect(describeArrangement(withLay)).toBe(`${counts.docked} docked${counts.floating ? ` · ${counts.floating} floating` : ""}`);
    expect(counts).toEqual(layoutWindowCounts(initial.config.layout));
  });

  test("reorders saved layouts without changing the active workspace", () => {
    const config = createDefaultConfig("/tmp/gloomberb-layout-reorder-test");
    const baseLayout = cloneLayout(config.layout);
    config.layouts = [
      { name: "Home", layout: cloneLayout(baseLayout) },
      { name: "Research", layout: cloneLayout(baseLayout) },
      { name: "News", layout: cloneLayout(baseLayout) },
    ];
    config.activeLayoutIndex = 1;
    config.layout = cloneLayout(config.layouts[1]!.layout);

    const historyLayout = (ratio: number) => {
      const layout = cloneLayout(baseLayout);
      if (!layout.dockRoot || layout.dockRoot.kind !== "split") {
        throw new Error("expected split dock root");
      }
      layout.dockRoot.ratio = ratio;
      return layout;
    };

    const state = {
      ...createInitialState(config),
      paneState: {
        "ticker-detail:main": { activeTabId: "financials" },
      },
      focusedPaneId: "ticker-detail:main",
      layoutHistory: {
        0: { past: [historyLayout(0.41)], future: [] },
        1: { past: [historyLayout(0.52)], future: [] },
        2: { past: [historyLayout(0.63)], future: [] },
      },
    };

    const next = appReducer(state, { type: "REORDER_LAYOUT", fromIndex: 0, toIndex: 2 });

    expect(next.config.layouts.map((layout) => layout.name)).toEqual(["Research", "News", "Home"]);
    expect(next.config.activeLayoutIndex).toBe(0);
    expect(next.config.layout).toEqual(state.config.layout);
    expect(next.paneState).toEqual(state.paneState);
    expect(next.config.layouts[0]?.paneState?.["ticker-detail:main"]?.activeTabId).toBe("financials");
    expect(next.layoutHistory[0]?.past[0]?.dockRoot).toMatchObject({ kind: "split", ratio: 0.52 });
    expect(next.layoutHistory[1]?.past[0]?.dockRoot).toMatchObject({ kind: "split", ratio: 0.63 });
    expect(next.layoutHistory[2]?.past[0]?.dockRoot).toMatchObject({ kind: "split", ratio: 0.41 });
  });

  test("default labels follow the language, but a renamed tab and a recreated list stay literal after reload", () => {
    const previous = getLanguage();
    try {
      setLanguage("zh-CN");
      const config = createDefaultConfig("/tmp/gloomberb-labels");
      const home = config.layouts[0]!;
      // The Home that shipped before tabs were marked also had Gloom Trending.
      const legacy = { name: home.name, layout: { ...home.layout, instances: [...home.layout.instances,
        createPaneInstance("attention-trending", { instanceId: "attention-trending:home", binding: { kind: "none" } })] } };
      expect(layoutDisplayName(legacy, config.layouts)).not.toBe(home.name);
      expect(layoutDisplayName({ ...legacy, layout: createBlankLayout() }, config.layouts)).toBe(home.name);
      expect(layoutDisplayName({ ...legacy, id: "onboarding:desk:options", name: "Options" }, config.layouts)).not.toBe("Options");

      const research = withResearchWorkspace(config).layouts[0]!;
      expect(layoutDisplayName(research, [research])).toBe("研究");
      const oldResearch = { name: research.name, layout: research.layout };
      expect(layoutDisplayName(oldResearch, [oldResearch])).toBe("研究");
      expect(layoutDisplayName({ ...research, nameIsDefault: false }, [research])).toBe("Research");
      expect(layoutDisplayName(oldResearch, [oldResearch, { ...home, name: "研究" }])).toBe("Research");

      const monitor = { name: "Monitor", layout: cloneLayout(config.layouts[1]!.layout) };
      expect(layoutDisplayName(monitor, config.layouts)).toBe("市场监控");
      // A renamed copy can still have both news-top:main and market-movers:main.
      monitor.layout.instances.find((pane) => pane.instanceId === "world-indices:main")!.paneId = "chat";
      expect(layoutDisplayName(monitor, config.layouts)).toBe("Monitor");

      let state = createInitialState(config);
      state = appReducer(state, { type: "RENAME_LAYOUT", index: 0, name: "Options" });
      state = appReducer(state, { type: "REORDER_LAYOUT", fromIndex: 0, toIndex: 1 });
      const saved = loadedConfig({ ...state.config, watchlists: [createManualWatchlist("Watchlist")] });
      expect(layoutDisplayName(saved.layouts[1]!, saved.layouts)).toBe("Options");
      expect(layoutDisplayName(saved.layouts[0]!, saved.layouts)).not.toBe(saved.layouts[0]!.name);
      expect(collectionDisplayName(saved.watchlists[0]!, saved)).toBe("Watchlist");
      expect(collectionDisplayName(config.watchlists[0]!, config)).not.toBe("Watchlist");
      setLanguage("en");
      expect(layoutDisplayName(saved.layouts[0]!, saved.layouts)).toBe("Monitor");
      expect(collectionDisplayName(config.watchlists[0]!, config)).toBe("Watchlist");
    } finally {
      setLanguage(previous);
    }
  });

  test("keeps saved layout operations coherent after a reorder", () => {
    const config = createDefaultConfig("/tmp/gloomberb-layout-operations-test");
    const baseLayout = cloneLayout(config.layout);
    config.layouts = [
      { name: "Home", layout: cloneLayout(baseLayout) },
      { name: "Research", layout: cloneLayout(baseLayout) },
      { name: "News", layout: cloneLayout(baseLayout) },
    ];
    config.activeLayoutIndex = 1;
    config.layout = cloneLayout(config.layouts[1]!.layout);

    let state = createInitialState(config);
    state = appReducer(state, { type: "REORDER_LAYOUT", fromIndex: 0, toIndex: 2 });
    expect(state.config.layouts.map((layout) => layout.name)).toEqual(["Research", "News", "Home"]);
    expect(state.config.activeLayoutIndex).toBe(0);

    state = appReducer(state, { type: "RENAME_LAYOUT", index: 0, name: "Overview" });
    expect(state.config.layouts.map((layout) => layout.name)).toEqual(["Overview", "News", "Home"]);

    state = appReducer(state, { type: "DUPLICATE_LAYOUT", index: 0 });
    expect(state.config.layouts.map((layout) => layout.name)).toEqual([
      "Overview",
      "News",
      "Home",
      "Overview Copy",
    ]);
    expect(state.config.activeLayoutIndex).toBe(3);
    expect(state.config.layouts.at(-1)?.nameIsDefault).toBe(false);

    state = appReducer(state, { type: "SWITCH_LAYOUT", index: 1 });
    expect(state.config.activeLayoutIndex).toBe(1);
    expect(state.config.layouts[state.config.activeLayoutIndex]?.name).toBe("News");

    state = appReducer(state, { type: "NEW_LAYOUT", name: "Scratch" });
    expect(state.config.layouts.at(-1)).toMatchObject({ name: "Scratch", nameIsDefault: false });
    expect(state.config.activeLayoutIndex).toBe(4);
    expect(state.config.layout).toEqual(createBlankLayout());

    state = appReducer(state, { type: "DELETE_LAYOUT", index: 4 });
    expect(state.config.layouts.map((layout) => layout.name)).toEqual([
      "Overview",
      "News",
      "Home",
      "Overview Copy",
    ]);
    expect(state.config.activeLayoutIndex).toBe(3);

    state = appReducer(state, { type: "DELETE_LAYOUT", index: 1 });
    expect(state.config.layouts.map((layout) => layout.name)).toEqual([
      "Overview",
      "Home",
      "Overview Copy",
    ]);
    expect(state.config.activeLayoutIndex).toBe(2);
    expect(state.config.layouts[state.config.activeLayoutIndex]?.name).toBe("Overview Copy");
  });

  test("installs marketplace layouts as independent editable copies", () => {
    const config = createDefaultConfig("/tmp/gloomberb-marketplace-install-test");
    config.layouts.push(
      { name: "Research", layout: cloneLayout(config.layout) },
      { name: "Research (2)", layout: cloneLayout(config.layout) },
    );
    const marketplaceLayout = cloneLayout(config.layout);
    if (!marketplaceLayout.dockRoot || marketplaceLayout.dockRoot.kind !== "split") {
      throw new Error("expected split dock root");
    }
    marketplaceLayout.dockRoot.ratio = 0.72;

    const installed = appReducer(createInitialState(config), {
      type: "INSTALL_LAYOUT_COPY",
      name: "Research",
      layout: marketplaceLayout,
      paneState: {
        "ticker-detail:main": {
          pluginState: { "prediction-markets": { searchQuery: "fed" } },
        },
      },
    });

    expect(installed.config.layouts.at(-1)).toMatchObject({ name: "Research (3)", nameIsDefault: false });
    expect(installed.config.activeLayoutIndex).toBe(installed.config.layouts.length - 1);
    expect(installed.config.layout.dockRoot).toMatchObject({ kind: "split", ratio: 0.72 });
    expect(installed.paneState["ticker-detail:main"]).toMatchObject({
      pluginState: { "prediction-markets": { searchQuery: "fed" } },
    });

    marketplaceLayout.dockRoot.ratio = 0.2;
    expect(installed.config.layout.dockRoot).toMatchObject({ kind: "split", ratio: 0.72 });
  });

  test("links, replaces, and unlinks a tab that follows a team layout", () => {
    const config = createDefaultConfig("/tmp/gloomberb-linked-layout-test");
    const origin = {
      kind: "team" as const,
      teamId: "org-1",
      layoutId: "a".repeat(32),
      revision: 1,
      contentHash: "1-deadbeef",
      syncedAt: "2026-09-14T12:00:00.000Z",
    };
    let state = appReducer(createInitialState(config), {
      type: "INSTALL_LAYOUT_COPY",
      name: "Morning",
      layout: cloneLayout(config.layout),
      paneState: {},
      origin,
    });
    const index = state.config.layouts.length - 1;
    expect(state.config.layouts[index]?.origin).toEqual(origin);
    expect(state.config.activeLayoutIndex).toBe(index);

    // A pulled revision replaces content and bumps the origin, even for the active tab.
    const pulled = cloneLayout(config.layout);
    if (!pulled.dockRoot || pulled.dockRoot.kind !== "split") throw new Error("expected split dock root");
    pulled.dockRoot.ratio = 0.31;
    state = appReducer(state, {
      type: "REPLACE_LAYOUT_CONTENT",
      index,
      layout: pulled,
      paneState: { "ticker-detail:main": { activeTabId: "news" } },
      origin: { ...origin, revision: 2, contentHash: "1-cafebabe" },
      name: "Morning v2",
    });
    expect(state.config.layouts[index]).toMatchObject({ name: "Morning v2", origin: { revision: 2 } });
    expect(state.config.layout.dockRoot).toMatchObject({ ratio: 0.31 });
    expect(state.paneState["ticker-detail:main"]).toEqual({ activeTabId: "news" });
    expect(state.layoutHistory[index]).toEqual({ past: [], future: [] });

    // Replacing an inactive tab leaves the live layout alone.
    state = appReducer(state, { type: "SWITCH_LAYOUT", index: 0 });
    state = appReducer(state, {
      type: "REPLACE_LAYOUT_CONTENT",
      index,
      layout: cloneLayout(config.layout),
      paneState: {},
      origin: { ...origin, revision: 3, contentHash: "x" },
    });
    expect(state.config.layouts[index]?.origin?.revision).toBe(3);
    expect(state.config.activeLayoutIndex).toBe(0);

    state = appReducer(state, { type: "SET_LAYOUT_ORIGIN", index, origin: null });
    expect(state.config.layouts[index]?.origin).toBeUndefined();
    expect(state.config.layouts[index]?.name).toBe("Morning v2");
    expect(appReducer(state, { type: "SET_LAYOUT_ORIGIN", index: 99, origin })).toBe(state);
  });
});

describe("focus restore", () => {
  test("restores an explicit focus target after a layout removes the focused pane", () => {
    const config = createDefaultConfig("/tmp/gloomberb-test-focus-restore");
    const nextLayout = removePane(config.layout, "ticker-detail:main");
    const state = {
      ...createInitialState(config),
      focusedPaneId: "ticker-detail:main",
      previousFocusedPaneId: "portfolio-list:main",
    };

    const next = appReducer(state, {
      type: "UPDATE_LAYOUT",
      layout: nextLayout,
      focusedPaneId: "portfolio-list:main",
    });

    expect(next.focusedPaneId).toBe("portfolio-list:main");
    expect(next.config.layouts[next.config.activeLayoutIndex]?.focusedPaneId).toBe("portfolio-list:main");
  });

  test("the deprecated SET_ACTIVE_PANEL focuses the pane at that edge", () => {
    const config = createDefaultConfig("/tmp/gloomberb-test-focus-activation");
    const state: AppState = {
      ...createInitialState(config),
      focusedPaneId: "portfolio-list:main",
      previousFocusedPaneId: null,
    };

    expect(appReducer(state, { type: "SET_ACTIVE_PANEL", panel: "right", preserveFocus: true })).toBe(state);

    const right = appReducer(state, { type: "SET_ACTIVE_PANEL", panel: "right" });
    expect(right.focusedPaneId).toBe("ticker-detail:main");
    expect(right.previousFocusedPaneId).toBe("portfolio-list:main");
    expect(appReducer(right, { type: "SET_ACTIVE_PANEL", panel: "left" }).focusedPaneId).toBe("portfolio-list:main");
  });
});

describe("update checks", () => {
  test("tracks manual update-check feedback", () => {
    const initial = createInitialState(createDefaultConfig("/tmp/gloomberb-test"));
    const checking = appReducer(initial, { type: "SET_UPDATE_CHECK_IN_PROGRESS", checking: true });
    const noticed = appReducer(checking, { type: "SET_UPDATE_NOTICE", notice: "Already on v0.3.1" });

    expect(checking.updateCheckInProgress).toBe(true);
    expect(noticed.updateNotice).toBe("Already on v0.3.1");
  });

  test("clears stale update notices when an update becomes available", () => {
    const initial = {
      ...createInitialState(createDefaultConfig("/tmp/gloomberb-test")),
      updateNotice: "Already on v0.3.1",
    };
    const next = appReducer(initial, {
      type: "SET_UPDATE_AVAILABLE",
      release: {
        version: "0.3.2",
        tagName: "v0.3.2",
        downloadUrl: "https://example.com/gloomberb.gz",
        publishedAt: "2026-04-03T00:00:00Z",
        updateAction: { kind: "self" },
        compressed: true,
      },
    });

    expect(next.updateAvailable?.version).toBe("0.3.2");
    expect(next.updateNotice).toBeNull();
  });
});

describe("recent commands ring", () => {
  // The ring lives in config: a pane run is followed by a layout save that
  // writes the config as it stands, and a list kept beside it was lost.
  test("records into config newest first, caps the ring, and promotes a repeat instead of duplicating it", () => {
    let next = createInitialState(createDefaultConfig("/tmp/gloomberb-test"));
    for (let index = 0; index < RECENT_COMMANDS_LIMIT + 2; index += 1) {
      next = appReducer(next, { type: "RECORD_COMMAND", id: `cmd-${index}`, label: `Command ${index}` });
    }
    expect(next.config.recentCommands).toHaveLength(RECENT_COMMANDS_LIMIT);
    expect(next.config.recentCommands[0]?.id).toBe(`cmd-${RECENT_COMMANDS_LIMIT + 1}`);
    expect(next.config.recentCommands.at(-1)?.id).toBe("cmd-2");

    next = appReducer(next, { type: "RECORD_COMMAND", id: "cmd-2", label: "Command 2" });
    expect(next.config.recentCommands[0]?.id).toBe("cmd-2");
    expect(next.config.recentCommands.filter((entry) => entry.id === "cmd-2")).toHaveLength(1);
  });

  test("keeps separate arguments for the same pane", () => {
    let next = createInitialState(createDefaultConfig("/tmp/gloomberb-test"));
    next = appReducer(next, {
      type: "RECORD_COMMAND",
      id: "pane-template:ticker-news-pane",
      label: "Ticker News",
      arg: "AAPL",
    });
    next = appReducer(next, {
      type: "RECORD_COMMAND",
      id: "pane-template:ticker-news-pane",
      label: "Ticker News",
      arg: "  MSFT  ",
    });
    expect(next.config.recentCommands.map((entry) => entry.arg)).toEqual(["MSFT", "AAPL"]);
  });
});
