import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  collectDisabledPaneIds,
  resolveShellVisibleLayout,
  restoreShellHiddenPanes,
} from "../../components/layout/shell/visible-layout";
import { useCommandBarPaneActions } from "../../components/command-bar/pane-actions";
import { useCommandBarTickerSearchActions } from "../../components/command-bar/routes/ticker-search/actions";
import { JsonTickerRepository } from "../../data/json-ticker-repository";
import { addPaneFloating, applyDrop, findDockLeaf, removePane } from "../../layout/pane-manager";
import { getNodeAtPath } from "../../layout/pane-manager/dock-tree";
import { BROWSER_DATA_DIR, createBrowserConfigStore } from "../../renderers/browser/config-host";
import { appReducer, createInitialState, type AppAction, type AppState } from "../../state/app/context";
import { createLocalTickerSearchCandidates } from "../../tickers/search";
import { createTestDataProvider } from "../../test-support/data-provider";
import { createTestTicker } from "../../test-support/ticker";
import type { ChartSpec } from "../../time-series/types";
import type { DataProvider } from "../../types/data-provider";
import {
  createDefaultConfig,
  createPaneInstance,
  findPaneInstance,
  TICKER_RESEARCH_PANE_ID,
  type AppConfig,
  type LayoutConfig,
  type PaneInstanceConfig,
} from "../../types/config";
import type { PaneDef } from "../../types/plugin";
import type { TickerMetadata } from "../../types/ticker";
import type { BrokerContractRef, InstrumentSearchResult } from "../../types/instrument";
import { subscribeFormModalRequests, type FormModalRequest } from "../../components/form-modal/request";
import { externalPluginIcon } from "../../plugins/external-runtime";
import { chartComposerModule } from "../../plugins/builtin/equities/chart-composer";
import { CHART_SPEC_SETTING_KEY } from "../../plugins/builtin/equities/chart-composer/chart-spec";
import { buildComparisonChartPreset, buildPriceChartPreset } from "../../plugins/builtin/equities/chart-composer/presets";
import type { LoadedExternalPlugin } from "../../plugins/loader";
import type { HostPinTickerOptions } from "../../plugins/registry/host-actions";
import { getMarketplaceHost } from "../../plugins/marketplace/store";
import { resolveDesktopDeepLinkAction, tickerDeepLink } from "../runtime/deeplink-action";
import { handleDesktopDeepLink } from "../runtime/desktop-deeplink";
import { researchEntryFromSearch } from "../runtime/research-entry";
import { bindAppPanePluginRegistry } from "./plugin-bindings";
import { useAppTickerOpenRuntime } from "./ticker-open-runtime";

const paneDef: PaneDef = {
  id: "prediction-markets",
  name: "Prediction Markets",
  component: () => null,
  defaultPosition: "left",
  defaultMode: "floating",
};

function bindPortablePaneRuntime(disabledPlugins: string[] = [], options: { isDetachedWindow?: boolean } = {}) {
  const config = createDefaultConfig("/tmp/gloomberb-portable-pane-test");
  config.disabledPlugins = disabledPlugins;
  const state = createInitialState(config);
  const actions: any[] = [];
  const built: PaneInstanceConfig[] = [];
  const placed: Array<{ instance: PaneInstanceConfig; options: unknown }> = [];
  const notes: string[] = [];
  const shown: string[] = [];
  const pluginRegistry = {
    panes: new Map<string, PaneDef>([[paneDef.id, paneDef], ["brokers", { ...paneDef, id: "brokers", name: "Brokers" }]]),
    getDisabledPaneOwner: (_paneId: string, disabled: readonly string[]) => (
      disabled.includes("prediction-markets") ? { id: "prediction-markets", name: "Prediction Markets" } : null
    ),
    getTermSize: () => ({ width: 120, height: 40 }),
    commands: new Map([["set-alert", { id: "set-alert", label: "Add Alert", wizard: [{ key: "symbol", label: "Symbol" }] }]]),
    notify: (notification: { body?: string }) => notes.push(notification.body ?? ""),
    bindHost(actions: object) { Object.assign(this, actions); return () => {}; },
  } as any;

  bindAppPanePluginRegistry({
    activatePane() {},
    buildPaneInstance: (paneId, options) => {
      const instance = { paneId, ...options } as PaneInstanceConfig;
      built.push(instance);
      return instance;
    },
    createPaneFromTemplate: async () => {},
    dataProvider: createTestDataProvider(),
    detachedPaneId: null,
    dispatch: (action) => actions.push(action),
    focusVisiblePane() {},
    isDetachedWindow: options.isDetachedWindow ?? false,
    openPaneSettings: async () => {},
    openPinnedTicker: async () => {},
    persistLayout() {},
    placePaneInstance: (instance, _def, options) => placed.push({ instance, options }),
    placePinnedTickerTarget() {},
    pluginRegistry,
    publishTickerOpenTarget() {},
    resolveOpenTickerTarget: async () => null,
    resolvePaneTarget: () => null,
    selectTickerInPane() {},
    showPane: (paneId) => { shown.push(paneId); },
    state,
    stateRef: { current: state },
    switchTickerResearchTab() {},
    tickerRepository: {} as any,
  });

  return { actions, built, notes, placed, pluginRegistry, shown };
}

const portablePane = {
  schemaVersion: 2 as const,
  sourceConfigVersion: 13,
  layout: {
    dockRoot: null,
    instances: [{
      instanceId: "p1",
      paneId: "prediction-markets",
      title: "Fed Markets",
      binding: { kind: "none" as const },
      params: { query: "fed" },
      settings: { dense: true },
    }],
    floating: [{ instanceId: "p1", x: 0, y: 0, width: 100, height: 30 }],
    detached: [],
  },
  paneState: {
    p1: { pluginState: { "prediction-markets": { searchQuery: "fed" } } },
  },
};

describe("portable pane runtime", () => {
  test("creates a fresh floating pane and restores its complete state", async () => {
    const runtime = bindPortablePaneRuntime();

    await runtime.pluginRegistry.openPortablePaneShareAsync(portablePane);

    expect(runtime.built).toHaveLength(1);
    expect(runtime.built[0]).toMatchObject({
      paneId: "prediction-markets",
      title: "Fed Markets",
      binding: { kind: "none" },
      params: { query: "fed" },
      settings: { dense: true },
    });
    expect(runtime.built[0]!.instanceId).toMatch(/^prediction-markets:shared-/);
    expect(runtime.placed).toEqual([{
      instance: runtime.built[0],
      options: { placement: "floating" },
    }]);
    expect(runtime.actions).toContainEqual({
      type: "REPLACE_PANE_STATE",
      paneId: runtime.built[0]!.instanceId,
      state: portablePane.paneState.p1,
    });
    expect(runtime.actions.some((action) => action.type === "INSTALL_LAYOUT_COPY")).toBe(false);
  });

  test("rejects panes owned by a disabled plugin", async () => {
    const runtime = bindPortablePaneRuntime(["prediction-markets"]);
    await expect(runtime.pluginRegistry.openPortablePaneShareAsync(portablePane)).rejects.toThrow(
      "Turn on Prediction Markets to open this shared pane.",
    );
    expect(runtime.built).toHaveLength(0);
  });
});

describe("form launches", () => {
  // Menus, panes and the status bar open forms straight in the modal; the
  // bar never mounts to relay them. Add Broker is the Brokers pane's.
  test("open the form modal without the command bar, and Add Broker in the Brokers pane", () => {
    const requests: FormModalRequest[] = [];
    const unsubscribe = subscribeFormModalRequests((request) => {
      requests.push(request);
      return true;
    });
    try {
      const runtime = bindPortablePaneRuntime();
      runtime.pluginRegistry.openBuiltInWorkflow("new-portfolio");
      runtime.pluginRegistry.openPluginCommandWorkflow("set-alert");
      runtime.pluginRegistry.openBuiltInWorkflow("add-broker-account");
      expect(requests).toEqual([
        { kind: "builtin", actionId: "new-portfolio" },
        { kind: "plugin-command", commandId: "set-alert" },
      ]);
      expect(runtime.shown).toEqual(["brokers"]);
      expect(runtime.actions.some((action) => action.type === "SET_COMMAND_BAR")).toBe(false);
    } finally {
      unsubscribe();
    }
  });

  // Forms submit through the main window's state, which a detached window lacks.
  test("say where to go from a detached window", () => {
    const requests: FormModalRequest[] = [];
    const unsubscribe = subscribeFormModalRequests((request) => {
      requests.push(request);
      return true;
    });
    try {
      const runtime = bindPortablePaneRuntime([], { isDetachedWindow: true });
      runtime.pluginRegistry.openBuiltInWorkflow("add-broker-account");
      runtime.pluginRegistry.openPluginCommandWorkflow("set-alert");
      expect(requests).toEqual([]);
      expect(runtime.notes).toEqual(["Open this from the main window.", "Open this from the main window."]);
    } finally {
      unsubscribe();
    }
  });
});


const PANES_BY_PLUGIN: Record<string, string[]> = {
  portfolio: ["portfolio-list"],
  "ticker-core": ["ticker-detail"],
  credit: ["cds"],
  "rates-macro": ["econ"],
  earnings: ["earnings-calendar"],
  "global-markets": ["world-venue-map"],
};

/** Docked panes, one stacked under the list, and a floating one, each with saved state. */
function toggleLayout(): LayoutConfig {
  return {
    dockRoot: {
      kind: "split",
      axis: "horizontal",
      ratio: 0.35,
      first: {
        kind: "split",
        axis: "vertical",
        ratio: 0.6,
        first: { kind: "pane", instanceId: "list" },
        second: { kind: "pane", instanceId: "cds" },
      },
      second: {
        kind: "split",
        axis: "vertical",
        ratio: 0.45,
        first: { kind: "pane", instanceId: "des" },
        second: { kind: "pane", instanceId: "map" },
      },
    },
    instances: [
      createPaneInstance("portfolio-list", { instanceId: "list" }),
      createPaneInstance("cds", { instanceId: "cds", binding: { kind: "fixed", symbol: "F" } }),
      createPaneInstance("ticker-detail", { instanceId: "des", binding: { kind: "fixed", symbol: "AAPL" } }),
      createPaneInstance("world-venue-map", { instanceId: "map" }),
      createPaneInstance("econ", { instanceId: "eco", params: { country: "JP" } }),
    ],
    floating: [{ instanceId: "eco", x: 50, y: 6, width: 60, height: 20, zIndex: 51 }],
    detached: [],
  };
}

function bindPluginToggleRuntime() {
  const config = createDefaultConfig("/tmp/gloomberb-plugin-toggle-test");
  config.layout = toggleLayout();
  config.layouts = [{ name: "Main", layout: toggleLayout(), focusedPaneId: "cds", paneState: {
    cds: { activeTabId: "curve" },
    eco: { activeTabId: "calendar", pluginState: { "rates-macro": { region: "asia" } } },
    map: { pluginState: { "global-markets": { zoom: 3 } } },
  } }];
  config.activeLayoutIndex = 0;
  const stateRef = { current: createInitialState(config) };
  const actions: any[] = [];
  const saves: AppConfig[] = [];
  const events: string[] = [];
  const pluginRegistry = {
    panes: new Map(Object.values(PANES_BY_PLUGIN).flat().map((id) => [id, { ...paneDef, id }])),
    getPluginPaneIds: (pluginId: string) => PANES_BY_PLUGIN[pluginId] ?? [],
    events: { emit: (name: string) => events.push(name) },
    getTermSize: () => ({ width: 120, height: 40 }),
    bindHost(actions: object) { Object.assign(this, actions); return () => {}; },
  } as any;
  bindAppPanePluginRegistry({
    activatePane() {},
    buildPaneInstance: () => null,
    createPaneFromTemplate: async () => {},
    dataProvider: createTestDataProvider(),
    detachedPaneId: null,
    dispatch: (action) => {
      actions.push(action);
      stateRef.current = appReducer(stateRef.current, action);
    },
    externalPlugins: [],
    focusVisiblePane() {},
    isDetachedWindow: false,
    openPaneSettings: async () => {},
    openPinnedTicker: async () => {},
    persistConfig: (next) => saves.push(next),
    persistLayout() {},
    placePaneInstance() {},
    placePinnedTickerTarget() {},
    pluginRegistry,
    publishTickerOpenTarget() {},
    resolveOpenTickerTarget: async () => null,
    resolvePaneTarget: () => null,
    selectTickerInPane() {},
    showPane() {},
    state: stateRef.current,
    stateRef,
    switchTickerResearchTab() {},
    tickerRepository: {} as any,
  });
  /** An edit made by the shell on what it shows, saved the way the shell saves it. */
  const editShownLayout = (edit: (shown: LayoutConfig) => LayoutConfig) => {
    const { config: current } = stateRef.current;
    const disabledPaneIds = collectDisabledPaneIds(pluginRegistry, current.disabledPlugins);
    const shown = resolveShellVisibleLayout(current.layout, disabledPaneIds, pluginRegistry.panes);
    const layout = restoreShellHiddenPanes(current.layout, edit(shown), disabledPaneIds, pluginRegistry.panes);
    stateRef.current = appReducer(stateRef.current, { type: "UPDATE_LAYOUT", layout });
  };
  return { actions, editShownLayout, events, pluginRegistry, saves, stateRef };
}

describe("switching plugins", () => {
  test("switches two plugins in one change, leaves the layout alone, and moves focus off a pane that went hidden", () => {
    const runtime = bindPluginToggleRuntime();
    const before = runtime.stateRef.current;

    runtime.pluginRegistry.setPluginsEnabled({ credit: false, "rates-macro": false });

    expect(runtime.actions).toEqual([{
      type: "SET_DISABLED_PLUGINS",
      disabledPlugins: [...before.config.disabledPlugins, "credit", "rates-macro"],
      focusedPaneId: "list",
    }]);
    expect(runtime.saves).toHaveLength(1);
    expect(runtime.events).toEqual(["config:changed"]);
    expect(runtime.stateRef.current.config.layout).toEqual(before.config.layout);
    expect(runtime.stateRef.current.paneState).toEqual(before.paneState);

    // Setting, not flipping: a repeat is a no-op, and the retired group id switches all of Macro.
    runtime.pluginRegistry.setPluginsEnabled({ credit: false });
    expect(runtime.actions).toHaveLength(1);
    runtime.pluginRegistry.setPluginEnabled("macro", true);
    expect(runtime.stateRef.current.config.disabledPlugins).toEqual(before.config.disabledPlugins);
  });

  test("off, other panes closed and moved, then on: hidden panes come back where they were with their state", () => {
    const runtime = bindPluginToggleRuntime();
    const before = runtime.stateRef.current;

    runtime.pluginRegistry.setPluginsEnabled({ credit: false, "rates-macro": false });
    runtime.editShownLayout((shown) => removePane(shown, "des"));
    runtime.editShownLayout((shown) => applyDrop(shown, "map", { kind: "frame", edge: "left" }));
    runtime.pluginRegistry.setPluginsEnabled({ credit: true, "rates-macro": true });

    const after = runtime.stateRef.current;
    for (const instanceId of ["cds", "eco"]) {
      expect(findPaneInstance(after.config.layout, instanceId)).toEqual(findPaneInstance(before.config.layout, instanceId));
      expect(after.paneState[instanceId]).toEqual(before.paneState[instanceId]!);
    }
    expect(after.config.layout.floating).toContainEqual(before.config.layout.floating[0]!);
    // Still stacked under the list, at the same share.
    const stack = getNodeAtPath(after.config.layout.dockRoot, findDockLeaf(after.config.layout, "cds")!.path.slice(0, -1));
    expect(stack).toMatchObject({ axis: "vertical", ratio: 0.6, first: { instanceId: "list" }, second: { instanceId: "cds" } });
    expect(after.config.layout.instances.filter((instance) => instance.paneId === "cds")).toHaveLength(1);
  });
});

describe("activating an installed plugin", () => {
  /** The registry's listeners redraw while a plugin registers: what they read of its entry then is what shows. */
  function bindActivationRuntime(externalPlugins: LoadedExternalPlugin[], cleanupFails = false, registryExtras: object = {}) {
    const iconDuringRegister: Array<string | null> = [];
    const allPlugins = new Map<string, unknown>(externalPlugins.filter((entry) => !entry.duplicateOf).map((entry) => [entry.plugin.id, entry.plugin]));
    const pluginRegistry = {
      panes: new Map(),
      allPlugins,
      getTermSize: () => ({ width: 120, height: 40 }),
      unregister: (pluginId: string) => {
        allPlugins.delete(pluginId);
        if (cleanupFails) throw new Error("Cleanup failed after unregistering");
      },
      getPluginPaneIds: () => [],
      isPluginConfigured: () => true,
      register: async (plugin: { id: string }) => {
        iconDuringRegister.push(externalPluginIcon(plugin.id));
        allPlugins.set(plugin.id, plugin);
      },
      bindHost(actions: object) { Object.assign(this, actions); return () => {}; },
      ...registryExtras,
    } as any;
    const state = createInitialState(createDefaultConfig("/tmp/gloomberb-plugin-activation-test"));
    bindAppPanePluginRegistry({
      activatePane() {},
      buildPaneInstance: () => null,
      createPaneFromTemplate: async () => {},
      dataProvider: createTestDataProvider(),
      detachedPaneId: null,
      dispatch() {},
      externalPlugins,
      focusVisiblePane() {},
      isDetachedWindow: false,
      openPaneSettings: async () => {},
      openPinnedTicker: async () => {},
      persistLayout() {},
      placePaneInstance() {},
      placePinnedTickerTarget() {},
      pluginRegistry,
      publishTickerOpenTarget() {},
      resolveOpenTickerTarget: async () => null,
      resolvePaneTarget: () => null,
      selectTickerInPane() {},
      showPane() {},
      state,
      stateRef: { current: state },
      switchTickerResearchTab() {},
      tickerRepository: {} as any,
    });
    return { host: getMarketplaceHost()!, iconDuringRegister };
  }

  const aries = (icon: string): LoadedExternalPlugin => ({
    plugin: { id: "aries", name: "Aries", version: "1.0.0" },
    path: "/plugins/gloom-aries",
    directory: "gloom-aries",
    icon,
  } as LoadedExternalPlugin);

  test("a broker plugin's logo is there while it registers, on install and on update", async () => {
    const fresh = bindActivationRuntime([]);
    await fresh.host.activate(aries("data:image/webp;base64,new"));
    expect(fresh.iconDuringRegister).toEqual(["data:image/webp;base64,new"]);

    const updated = bindActivationRuntime([aries("data:image/webp;base64,old")]);
    await updated.host.activate(aries("data:image/webp;base64,newer"));
    expect(updated.iconDuringRegister).toEqual(["data:image/webp;base64,newer"]);
  });

  test("a skipped duplicate folder is listed beside the copy that loads, even when named after the plugin's id", () => {
    const loads = { plugin: { id: "aries", name: "Aries", version: "1.2.0" }, path: "/plugins/aries-download", directory: "aries-download" } as LoadedExternalPlugin;
    const skipped = {
      plugin: { id: "aries", name: "Aries", version: "1.0.0" },
      path: "/plugins/aries",
      directory: "aries",
      error: "The aries-download folder has the same plugin id (aries) and loads instead.",
      duplicateOf: "aries-download",
    } as LoadedExternalPlugin;
    const { host } = bindActivationRuntime([loads, skipped]);

    expect(host.listInstalled()).toMatchObject([
      { id: "aries", directory: "aries-download", version: "1.2.0" },
      { id: "aries (duplicate)", directory: "aries", toggleable: false, duplicateOf: "aries-download", loadError: skipped.error },
    ]);
    expect(host.listInstalled()[0]).not.toHaveProperty("loadError");
  });

  test("the contributions list skips an entry stored without an id and falls back to the id for a missing label", () => {
    const { host } = bindActivationRuntime([aries("data:image/webp;base64,icon")], false, {
      commands: new Map<unknown, unknown>([
        ["aries:run", { id: "aries:run", label: "Run" }],
        [undefined, { label: "Stored without an id" }],
        ["aries:setup", { id: "aries:setup", label: "Set up" }],
        ["aries:unlabelled", { id: "aries:unlabelled" }],
      ]),
      paneTemplates: new Map(),
      getPluginPaneTemplateIds: () => [],
      getCommandPluginId: () => "aries",
      capabilities: { manifests: () => [] },
      brokers: new Map(),
    });

    expect(host.contributions("aries").commands).toEqual([
      { id: "aries:run", label: "Run" },
      { id: "aries:unlabelled", label: "aries:unlabelled" },
    ]);
  });

  test("failed view cleanup retains the installed entry as needing restart and refuses a no-op retry", async () => {
    const { host } = bindActivationRuntime([aries("data:image/webp;base64/kept")], true);
    await expect(host.deactivate("aries", "gloom-aries")).rejects.toThrow("Restart before removing it.");
    expect(host.listInstalled()).toMatchObject([{ id: "aries", directory: "gloom-aries", needsRestart: true }]);
    await expect(host.deactivate("aries", "gloom-aries")).rejects.toThrow("Restart before removing it.");
    expect(host.listInstalled()).toHaveLength(1);
  });
});

/** The app's state, tickers and layout with the real open of a ticker over them. */
async function tickerOpenSession(
  { config, tickerRepository, dataProvider, panes = [] }: {
    config: AppConfig; tickerRepository: JsonTickerRepository; dataProvider: DataProvider; panes?: PaneDef[];
  },
  earlier?: AppState,
) {
  const stored = await tickerRepository.loadAllTickers();
  const stateRef = { current: {
    ...createInitialState(config),
    tickers: new Map(stored.map((ticker) => [ticker.metadata.ticker, ticker])),
    ...(earlier ? { paneState: earlier.paneState } : {}),
  } };
  const dispatch = (action: AppAction) => { stateRef.current = appReducer(stateRef.current, action); };
  const persistLayout = (layout: LayoutConfig) => dispatch({ type: "UPDATE_LAYOUT", layout });
  const notes: string[] = [];
  const pluginRegistry = {
    panes: new Map([{ ...paneDef, id: TICKER_RESEARCH_PANE_ID }, ...panes].map((pane) => [pane.id, pane])),
    getDisabledPaneOwner: () => null,
    getTermSize: () => ({ width: 160, height: 50 }),
    notify: (note: { body: string }) => notes.push(note.body),
    events: { emit() {} },
    updateLayout: persistLayout,
    pinTicker: (symbol: string, options?: HostPinTickerOptions) => { void runtime.openPinnedTicker(symbol, options); },
  } as any;
  let runtime!: ReturnType<typeof useAppTickerOpenRuntime>;
  renderToStaticMarkup(createElement(() => {
    runtime = useAppTickerOpenRuntime({
      activatePane: (paneId) => dispatch({ type: "FOCUS_PANE", paneId }),
      buildPaneInstance: (paneId, options) => createPaneInstance(paneId, options),
      dataProvider,
      dispatch,
      focusVisiblePane: (paneId) => dispatch({ type: "FOCUS_PANE", paneId }),
      persistLayout,
      pluginRegistry,
      stateRef,
      tickerRepository,
    });
    return null;
  }));
  return { dispatch, notes, pluginRegistry, runtime, stateRef };
}

describe("a link to a listing", () => {
  // Search answers as the service does: a bare symbol with its venue beside it.
  const listings: Array<Omit<InstrumentSearchResult, "providerId" | "type">> = [
    { symbol: "0700", exchange: "HKEX", currency: "HKD", name: "Tencent Holdings" },
    { symbol: "7203", exchange: "JPX", currency: "JPY", name: "Toyota Motor" },
    { symbol: "D05.SI", exchange: "SGX", currency: "SGD", name: "DBS Group" },
  ];

  /** A visit of the web app on `search`, over what an earlier visit left, up to where its ticker link has opened. */
  async function visit(search: string, earlier?: { state: AppState; tickerRepository: JsonTickerRepository }) {
    const saved = new Map<string, string>();
    const config = earlier?.state.config ?? await createBrowserConfigStore({
      getItem: (key) => saved.get(key) ?? null,
      setItem: (key, value) => { saved.set(key, value); },
      removeItem: (key) => { saved.delete(key); },
    }, search).loadConfig(BROWSER_DATA_DIR);
    const tickerRepository = earlier?.tickerRepository ?? new JsonTickerRepository();
    const { notes, runtime, stateRef } = await tickerOpenSession({
      config,
      tickerRepository,
      dataProvider: createTestDataProvider({
        search: async (query) => listings.filter((listing) => query.startsWith(listing.symbol))
          .map((listing) => ({ providerId: "cloud", type: "Common Stock", ...listing })),
        getQuote: async () => { throw new Error("no quote"); },
      }),
    }, earlier?.state);

    // The link as the address carries it, opened the way the deep-link runtime opens a ticker link.
    const entry = researchEntryFromSearch(search)!;
    const action = resolveDesktopDeepLinkAction(tickerDeepLink(entry.symbol, entry.tab));
    if (action.type !== "open-ticker") throw new Error(action.message);
    await runtime.openPinnedTicker(action.symbol, { floating: true, paneType: TICKER_RESEARCH_PANE_ID, tabId: action.tabId! });

    const state = stateRef.current;
    const panes = state.config.layout.instances.filter((pane) => pane.paneId === TICKER_RESEARCH_PANE_ID)
      .map((pane) => ({
        key: pane.binding?.kind === "fixed" ? pane.binding.symbol : null,
        tab: state.paneState[pane.instanceId]?.activeTabId,
      }));
    return { state, tickerRepository, panes, notes, floating: state.config.layout.floating.length };
  }

  test("fills the first visit's research pane with the listing found, and finds it there again", async () => {
    for (const [link, key] of [
      ["0700.HK", "0700:HKEX"],
      ["700.HK", "0700:HKEX"],
      ["7203:TSE", "7203:JPX"],
      ["D05.SI", "D05.SI"],
    ] as const) {
      const first = await visit(`?ticker=${link}&tab=financials`);
      expect(first).toMatchObject({ panes: [{ key, tab: "financials" }], floating: 0 });

      const again = await visit(`?ticker=${link}&tab=chart`, first);
      expect(again).toMatchObject({ panes: [{ key, tab: "chart" }], floating: 0 });
    }
  });

  test("that names nothing leaves the first visit's one pane and says so", async () => {
    const result = await visit("?ticker=ZZZZ.HK&tab=financials");
    expect(result).toMatchObject({ panes: [{ key: "ZZZZ.HK" }], floating: 0 });
    expect(result.notes).toEqual(["Could not open ZZZZ.HK: no quote or listing found."]);
  });
});

describe("a ticker address over a workspace that already shows the listing", () => {
  /** What the address does: brings a pane forward, or opens the ticker. */
  function follow(address: string, options: {
    bound: Record<string, string>;
    rows: Array<[key: string, exchange: string]>;
    focused?: string;
    restoring?: boolean;
  }) {
    const config = createDefaultConfig("/tmp/gloomberb-address-test");
    const panes = Object.entries(options.bound).map(([instanceId, symbol]) => createPaneInstance(TICKER_RESEARCH_PANE_ID, {
      instanceId, binding: { kind: "fixed", symbol },
    }));
    config.layout = {
      dockRoot: null, instances: panes, detached: [],
      floating: panes.map(({ instanceId }) => ({ instanceId, x: 0, y: 0, width: 40, height: 12 })),
    };
    const state: AppState = {
      ...createInitialState(config),
      focusedPaneId: options.focused ?? null,
      tickers: new Map(options.rows.map(([key, exchange]) => [key, createTestTicker(key, key, { exchange, currency: "" })])),
    };
    const did: unknown[] = [];
    handleDesktopDeepLink(tickerDeepLink(researchEntryFromSearch(address)!.symbol), {
      dispatch: () => {},
      stateRef: { current: state },
      pluginRegistry: {
        panes: new Map([[TICKER_RESEARCH_PANE_ID, paneDef]]),
        getTickerResearchTabPluginId: () => "ticker-research",
        notify: () => {},
        focusPane: (paneId: string) => did.push(["focus", paneId]),
        pinTicker: (symbol: string, { exchange }: { exchange?: string }) => did.push(["open", symbol, exchange]),
      } as any,
    }, options.restoring ?? true);
    return did;
  }

  test("a reload keeps the pane whose saved row wrote it, however each spells the listing", () => {
    for (const [address, bound, key, exchange] of [
      ["?ticker=688825:SSE", "688825:XSHG", "688825:SSE", "SSE"],
      // A bare row's address carries its venue: neither its own pane nor a restored one opens a second listing.
      ["?ticker=688825&exchange=SSE", "688825:XSHG", "688825", "SSE"],
      ["?ticker=688825&exchange=SSE", "688825", "688825", "SSE"],
      ["?ticker=MSFT&exchange=NASDAQ", "MSFT", "MSFT", "NASDAQ"],
    ] as const) {
      const workspace = { bound: { research: bound, other: "NVDA" }, rows: [[key, exchange], ["NVDA", "NASDAQ"]] as Array<[string, string]> };
      expect(follow(address, { ...workspace, focused: "research" })).toEqual([]);
      // Back to it from another ticker's address: that pane comes forward.
      expect(follow(address, { ...workspace, focused: "other" })).toEqual([["focus", "research"]]);
    }
  });

  test("a reload opens a listing no pane shows, and finds the pane bound to the address's own key", () => {
    const rows: Array<[string, string]> = [["688825:SSE", "SSE"], ["0700:HKEX", "HKEX"]];
    expect(follow("?ticker=688825:SSE", { bound: { research: "0700:XHKG" }, rows })).toEqual([["open", "688825:SSE", "SSE"]]);
    expect(follow("?ticker=80700:HKEX", { bound: { research: "0700:XHKG" }, rows })).toEqual([["open", "80700:HKEX", "HKEX"]]);
    expect(follow("?ticker=688825:SSE", { bound: { restored: "688825:XSHG", linked: "688825:SSE" }, rows, focused: "linked" }))
      .toEqual([["open", "688825:SSE", "SSE"]]);
  });

  test("a link someone arrived on always opens, with the venue that finds the row saved for it", () => {
    for (const address of ["?ticker=688825:SSE", "?ticker=688825:XSHG"]) {
      expect(follow(address, { bound: { research: "688825:XSHG" }, rows: [["688825:SSE", "SSE"]], focused: "research", restoring: false }))
        .toEqual([["open", address.slice("?ticker=".length), "SSE"]]);
    }
    expect(follow("?ticker=MSFT:XNAS", { bound: { research: "MSFT" }, rows: [["MSFT", "NASDAQ"]], restoring: false }))
      .toEqual([["open", "MSFT:XNAS", "NASDAQ"]]);
    expect(follow("?ticker=MSFT", { bound: {}, rows: [["MSFT", "NASDAQ"]], restoring: false })).toEqual([["open", "MSFT", undefined]]);
  });

  test("a link whose code names several venues picks none of them, even with a row saved on the first", () => {
    for (const [address, link, saved, venue] of [
      ["?ticker=SAN:EURONEXT", "SAN:EURONEXT", "SAN", "AMS"],
      ["?ticker=SAN&exchange=EURONEXT", "SAN:EURONEXT", "SAN", "AMS"],
      ["?ticker=7203:TSE", "7203:TSE", "7203", "TSX"],
      ["?ticker=005930:KRX", "005930:KRX", "005930", "KRX"],
    ] as const) {
      expect(follow(address, { bound: { research: saved }, rows: [[saved, venue]], restoring: false })).toEqual([["open", link, undefined]]);
    }
  });
});

describe("a saved ticker picked in the command bar", () => {
  // Rows by the key they were saved under. 600519:SSE beside 600519:XSHG is one listing saved twice, each with its own holding.
  const profiles: Array<Array<[key: string, exchange: string]>> = [
    [["VOD", "LSE"]],
    // The US listing of the same symbol is saved too.
    [["VOD", "LSE"], ["VOD:NASDAQ", "NASDAQ"]],
    [["VOD.L", "LSE"]],
    [["600519:SSE", "SSE"], ["600519:XSHG", "SSE"]],
    [["600519:SSE", "SSE"]],
    [["600519:SZSE", "SZSE"], ["600519:XSHE", "SZSE"]],
    [["0700:HKEX", "HKEX"], ["0700:XHKG", "HKEX"]],
    [["7203:TSE", "JPX"]],
    [["VOD:LSE:LSE", "LSE"]],
    [["0011.HK", "HKEX"]],
    [["KALSHI:KXG-29", "KALSHI"]],
    // Its venue disagrees with its key, or is missing.
    [["VOD:LSE", "NASDAQ"]],
    [["VOD:LSE", ""]],
    [["AAPL", "NASDAQ"]],
  ];
  const listings = ([
    ["VOD", "NASDAQ"], ["VOD", "LSE"], ["600519", "SSE"], ["0700", "HKEX"], ["7203", "JPX"], ["0011", "HKEX"], ["AAPL", "NASDAQ"],
  ] as const).map(([symbol, exchange]): InstrumentSearchResult => (
    { providerId: "cloud", symbol, exchange, name: `${symbol} on ${exchange}`, type: "Common Stock", currency: "USD" }
  ));
  const chartPane = chartComposerModule.panes!.find((pane) => pane.id === "chart-composer")!;

  /** Picks the saved row `key` with a chart of MSFT or a research pane on it focused, and says what opened. */
  async function pick(rows: Array<[key: string, exchange: string, contract?: BrokerContractRef, currency?: string]>, key: string, { source, from, how, chart }: {
    /** No source answers, one does, or search also found the row's own listing. */
    source: "offline" | "online" | "found"; from: "chart-composer" | typeof TICKER_RESEARCH_PANE_ID; how: "des" | "pane";
    /** A chart of several series that follows one of the saved rows, in place of MSFT's. */
    chart?: { follows: string; series: string[] };
  }) {
    const tickerRepository = new JsonTickerRepository();
    for (const [index, [ticker, exchange, contract, currency]] of rows.entries()) {
      await tickerRepository.createTicker(createTestTicker(ticker, ticker, {
        exchange, ...(currency ? { currency } : {}), portfolios: ["main"], broker_contracts: contract ? [contract] : [],
        positions: [{ portfolio: "main", shares: 37 + index, avgCost: 10, broker: "manual" }],
      }).metadata);
    }
    const saved = structuredClone((await tickerRepository.loadAllTickers()).map((ticker) => ticker.metadata));
    const shownFirst = chart?.follows ?? "MSFT";
    const pane = createPaneInstance(from, {
      binding: { kind: "fixed", symbol: shownFirst },
      settings: from === "chart-composer" ? { [CHART_SPEC_SETTING_KEY]: chart ? buildComparisonChartPreset(chart.series) : buildPriceChartPreset("MSFT") } : {},
    });
    const config = createDefaultConfig("/tmp/gloomberb-saved-pick-test");
    config.layout = addPaneFloating({ dockRoot: null, instances: [], floating: [], detached: [] }, pane, 160, 50, chartPane);
    const matches = (query: string) => listings.filter((listing) => query.startsWith(listing.symbol));
    const dataProvider = createTestDataProvider(source !== "offline" ? {
      search: async (query) => matches(query),
      getQuote: async (symbol) => ({
        symbol, exchangeName: matches(symbol)[0]!.exchange, currency: "USD", price: 50, lastUpdated: 1, change: 0, changePercent: 0,
      }),
    } : {
      search: async () => { throw new Error("offline"); },
      getQuote: async () => { throw new Error("offline"); },
    });
    const { dispatch, notes, pluginRegistry, stateRef } = await tickerOpenSession({ config, tickerRepository, dataProvider, panes: [chartPane] });
    dispatch({ type: "FOCUS_PANE", paneId: pane.instanceId });

    let actions!: ReturnType<typeof useCommandBarTickerSearchActions>;
    renderToStaticMarkup(createElement(() => {
      const panes = useCommandBarPaneActions({ dataProvider, dispatch, pluginRegistry, stateRef, tickerRepository });
      actions = useCommandBarTickerSearchActions({
        ...panes, closeAll() {}, dispatch, pluginRegistry, tickerRepository, tickers: stateRef.current.tickers,
      });
      return null;
    }));
    const row = stateRef.current.tickers.get(key)!;
    const own = source === "found" ? matches(key).find((listing) => listing.exchange === row.metadata.exchange) : undefined;
    const [candidate] = createLocalTickerSearchCandidates([row], new Map(own ? [[key, own]] : []));
    actions.mapTickerSearchCandidateToResultItem(candidate!).pickTicker!(how);
    const shownPane = () => findPaneInstance(stateRef.current.config.layout, stateRef.current.focusedPaneId!)!;
    const boundTo = (shown: PaneInstanceConfig) => (shown.binding?.kind === "fixed" ? shown.binding.symbol : null);
    // The pick returns before its pane settles: on a ticker, or with a note that none opened.
    for (let turn = 0; turn < 500 && boundTo(shownPane()) === shownFirst && notes.length === 0; turn++) await Bun.sleep(1);

    const state = stateRef.current;
    const shown = shownPane();
    const symbol = boundTo(shown);
    const series = ((shown.settings?.[CHART_SPEC_SETTING_KEY] as ChartSpec | undefined)?.series ?? [])
      .map(({ source: line }) => (line.kind === "security" ? line.instrument : null));
    return {
      pane: shown.paneId,
      symbol,
      shares: state.tickers.get(symbol ?? "")?.metadata.positions[0]?.shares,
      rowsKept: Bun.deepEquals((await tickerRepository.loadAllTickers()).map((ticker) => ticker.metadata), saved),
      charted: chart ? series : series[0] ?? null,
    };
  }

  test.each(profiles.map((rows) => [rows.map(([key, exchange]) => `${key} on ${exchange || "no venue"}`).join(" beside "), rows] as const))(
    "opens the picked row with its holdings and saves no other: %s",
    async (_label, rows) => {
      for (const [index, [key]] of rows.entries()) {
        for (const source of ["offline", "online", "found"] as const) {
          for (const [from, how, pane] of [
            ["chart-composer", "des", TICKER_RESEARCH_PANE_ID],
            [TICKER_RESEARCH_PANE_ID, "des", TICKER_RESEARCH_PANE_ID],
            ["chart-composer", "pane", "chart-composer"],
          ] as const) {
            const { charted: _, ...opened } = await pick(rows, key, { source, from, how });
            expect({ key, source, from, how, ...opened })
              .toEqual({ key, source, from, how, pane, symbol: key, shares: 37 + index, rowsKept: true });
          }
        }
      }
    },
  );

  test("moves a chart to the row's listing, which its key alone need not name", async () => {
    for (const [key, exchange, charted] of [
      ["VOD", "LSE", { symbol: "VOD", exchange: "LSE" }],
      ["VOD:LSE:LSE", "LSE", { symbol: "VOD", exchange: "LSE" }],
      ["KALSHI:KXG-29", "KALSHI", { symbol: "KXG-29", exchange: "KALSHI" }],
      ["AAPL", "NASDAQ", { symbol: "AAPL" }],
      // TSE is Toronto's code and Tokyo's: the row says which.
      ["7203:TSE", "JPX", { symbol: "7203", exchange: "JPX" }],
    ] as const) {
      expect(await pick([[key, exchange]], key, { source: "offline", from: "chart-composer", how: "pane" })).toMatchObject({ symbol: key, charted });
    }
  });

  test("moves a chart to and from the contract a row holds, not the listing the row is saved for", async () => {
    // A broker's sync filed New York's Shell in the row of London's.
    const contract: BrokerContractRef = { brokerId: "ibkr", conId: 7, symbol: "SHEL", exchange: "SMART", primaryExchange: "NYSE", currency: "USD" };
    const rows: Parameters<typeof pick>[0] = [["SHEL", "LSE", contract], ["AAPL", "NASDAQ"]];
    const from = "chart-composer", how = "pane", source = "offline";
    expect((await pick(rows, "SHEL", { source, from, how })).charted).toMatchObject({ symbol: "SHEL", exchange: "NYSE", instrument: contract });
    expect((await pick(rows, "AAPL", { source, from, how, chart: { follows: "SHEL", series: ["SHEL:LSE", "SHEL:NYSE"] } })).charted)
      .toMatchObject([{ symbol: "SHEL", exchange: "LSE" }, { symbol: "AAPL" }]);
    // A contract that names no venue is the row's listing when its currency says so.
    const routed: BrokerContractRef = { brokerId: "ibkr", conId: 8, symbol: "VOD", exchange: "SMART", currency: "GBP" };
    for (const exchange of ["SMART", "", undefined]) {
      expect((await pick([["VOD", "LSE", { ...routed, exchange }, "GBP"]], "VOD", { source, from, how })).charted)
        .toMatchObject({ symbol: "VOD", exchange: "LSE", instrument: { conId: 8 } });
    }
    // Without one it may be New York's, and the chart moves away from its line, not London's.
    const unproven: Parameters<typeof pick>[0] = [["VOD", "LSE", { ...routed, currency: undefined }, "GBP"], ["AAPL", "NASDAQ"]];
    expect((await pick(unproven, "VOD", { source, from, how })).charted).toMatchObject({ symbol: "VOD", instrument: { conId: 8 } });
    expect((await pick(unproven, "VOD", { source, from, how })).charted).not.toHaveProperty("exchange", "LSE");
    expect((await pick(unproven, "AAPL", { source, from, how, chart: { follows: "VOD", series: ["VOD:LSE", "VOD"] } })).charted)
      .toMatchObject([{ symbol: "VOD", exchange: "LSE" }, { symbol: "AAPL" }]);
    // A venue only a quote names is no part of a series' key.
    expect((await pick([["TCEHY", "OTC MARKETS OTCPK"]], "TCEHY", { source, from, how })).charted).toEqual({ symbol: "TCEHY" });
  });

  test("moves the series the chart follows, not another venue's line of the same symbol", async () => {
    const nasdaq = { symbol: "VOD", exchange: "NASDAQ" }, london = { symbol: "VOD", exchange: "LSE" };
    for (const [follows, exchange, series, moved] of [
      ["VOD", "LSE", ["VOD:NASDAQ", "VOD:LSE"], [nasdaq, { symbol: "AAPL" }]],
      ["VOD:LSE", "LSE", ["VOD:NASDAQ", "VOD:LSE"], [nasdaq, { symbol: "AAPL" }]],
      ["VOD", "NASDAQ", ["VOD:LSE", "VOD:NASDAQ"], [london, { symbol: "AAPL" }]],
      ["VOD", "NASDAQ", ["VOD:LSE", "VOD"], [london, { symbol: "AAPL" }]],
      ["7203:TSE", "JPX", ["7203:TSX", "7203:JPX"], [{ symbol: "7203", exchange: "TSX" }, { symbol: "AAPL" }]],
    ] as const) {
      expect([follows, exchange, (await pick([[follows, exchange], ["AAPL", "NASDAQ"]], "AAPL", {
        source: "offline", from: "chart-composer", how: "pane", chart: { follows, series: [...series] },
      })).charted]).toEqual([follows, exchange, [...moved]]);
    }
  });
});

describe("a Quote Monitor card", () => {
  const listings: Array<[symbol: string, exchange: string, currency: string]> = [
    ["688825", "SSE", "CNY"], ["000001", "SZSE", "CNY"], ["510300", "SSE", "CNY"],
    ["0700", "HKEX", "HKD"], ["80700", "HKEX", "CNY"], ["AAPL", "NASDAQ", "USD"], ["VOD", "LSE", "GBP"], ["VOD", "NASDAQ", "USD"],
    ["SAP", "XETRA", "EUR"],
  ];
  type Saved = [key: string, metadata: Partial<TickerMetadata>];

  /** Opens the card for `card` over the saved rows, each holding its own share count, and says what the research panes show. */
  async function openCard(card: string, rows: Saved[], restored?: string, how: "card" | "pin" = "card") {
    const tickerRepository = new JsonTickerRepository();
    for (const [index, [key, metadata]] of rows.entries()) {
      await tickerRepository.createTicker(createTestTicker(key, key, {
        currency: "", portfolios: ["main"], watchlists: ["watchlist"],
        positions: [{ portfolio: "main", shares: 37 + index, avgCost: 10, broker: "manual" }], ...metadata,
      }).metadata);
    }
    const saved = async () => (await tickerRepository.loadAllTickers()).map((ticker) => structuredClone(ticker.metadata));
    const before = await saved();
    const config = createDefaultConfig("/tmp/gloomberb-quote-monitor-card-test");
    const empty: LayoutConfig = { dockRoot: null, instances: [], floating: [], detached: [] };
    config.layout = restored ? addPaneFloating(empty, createPaneInstance(TICKER_RESEARCH_PANE_ID, {
      title: restored, binding: { kind: "fixed", symbol: restored },
    }), 160, 50) : empty;
    const matches = (query: string) => listings.filter(([symbol]) => query === symbol || query.startsWith(`${symbol}:`) || query.startsWith(`${symbol}.`));
    const { runtime, stateRef } = await tickerOpenSession({
      config, tickerRepository,
      dataProvider: createTestDataProvider({
        search: async (query) => matches(query).map(([symbol, exchange, currency]) => (
          { providerId: "cloud", symbol, exchange, currency, name: `${symbol} on ${exchange}`, type: "Common Stock" }
        )),
        // A feed calls every listing a stock, a fund too.
        getQuote: async (symbol) => {
          const [, exchangeName, currency] = matches(symbol)[0]!;
          return { symbol, exchangeName, currency: currency!, instrumentType: "EQUITY", price: 50, lastUpdated: 1, change: 0, changePercent: 0 };
        },
      }),
    });
    await runtime.openPinnedTicker(card, { paneType: TICKER_RESEARCH_PANE_ID, floating: true, ...(how === "card" ? { savedListing: true } : {}) });

    const after = await saved();
    return {
      panes: stateRef.current.config.layout.instances.map(({ binding }) => (binding?.kind === "fixed" ? binding.symbol : null)),
      shares: stateRef.current.tickers.get(stateRef.current.recentTickers[0] ?? "")?.metadata.positions[0]?.shares,
      added: after.filter(({ ticker }) => !before.some((row) => row.ticker === ticker)).map(({ ticker }) => ticker),
      kept: before.every((row) => after.some((other) => Bun.deepEquals(other, row))),
    };
  }
  const opens = (symbol: string, shares: number) => ({ panes: [symbol], shares, added: [], kept: true });

  test("opens the row saved for its listing under another spelling, and saves no second one", async () => {
    const pairs: Array<[left: string, right: string, exchange: string, type?: string]> = [
      ["688825:SSE", "688825:XSHG", "SSE"], ["000001:SZSE", "000001:XSHE", "SZSE"], ["510300:SSE", "510300:XSHG", "SSE", "ETF"],
      ["0700:HKEX", "0700:XHKG", "HKEX"], ["80700:HKEX", "80700:XHKG", "HKEX"],
    ];
    for (const [left, right, exchange, assetCategory] of pairs) {
      const bare = left.split(":")[0]!;
      for (const [card, row] of [[left, right], [right, left], [left, bare], [right, bare]] as const) {
        expect([card, row, await openCard(card, [[row, { exchange, assetCategory }]])]).toEqual([card, row, opens(row, 37)]);
      }
      // Its own row wins, whatever else is saved.
      const both: Saved[] = [[left, { exchange, assetCategory }], [right, { exchange, assetCategory }], [bare, { exchange, assetCategory }]];
      expect([await openCard(left, both), await openCard(right, both)]).toEqual([opens(left, 37), opens(right, 38)]);
    }
    // Neither a venue, a currency nor a type on the row.
    expect(await openCard("688825:SSE", [["688825:XSHG", { exchange: "" }]])).toEqual(opens("688825:XSHG", 37));
    // A pane restored on the card's spelling shows that row already: it comes forward, and no second pane opens.
    expect(await openCard("688825:SSE", [["688825:XSHG", { exchange: "SSE" }]], "688825:SSE")).toEqual(opens("688825:XSHG", 37));
  });

  test("opens the saved row of a key written with a vendor's suffix or another venue code, abroad too", async () => {
    const sse = { exchange: "SSE", currency: "CNY" }, hk = { exchange: "HKEX", currency: "HKD" }, lse = { exchange: "LSE", currency: "GBP" };
    for (const [card, row, metadata] of [
      ["688825.SS", "688825:SSE", sse], ["688825:SHA", "688825:SSE", sse], ["688825:SHA", "688825", sse],
      ["0700.HK", "0700:HKEX", hk], ["700.HK", "0700:HKEX", hk],
      ["VOD:LSE", "VOD", lse], ["VOD.L", "VOD", lse], ["VOD.L", "VOD:XLON", lse], ["VOD:XLON", "VOD:LSE", lse],
      ["SAP:XETR", "SAP:XETRA", { exchange: "XETRA", currency: "EUR" }], ["AAPL:XNAS", "AAPL", { exchange: "NASDAQ", currency: "USD" }],
    ] as const) {
      // So does the key opened by name: remote control, a link, a plugin.
      for (const how of ["card", "pin"] as const) {
        expect([card, row, how, await openCard(card, [[row, metadata]], undefined, how)]).toEqual([card, row, how, opens(row, 37)]);
      }
    }
    // Two listings of one symbol stay two.
    expect(await openCard("VOD:NASDAQ", [["VOD", lse]])).toEqual({ panes: ["VOD:NASDAQ"], shares: undefined, added: ["VOD:NASDAQ"], kept: true });
    expect((await openCard("80700.HK", [["0700:HKEX", hk]])).added).toHaveLength(1);
  });

  test("never opens another listing's row, or one that does not prove what it holds", async () => {
    const hkd: Saved = ["0700:XHKG", { exchange: "HKEX", currency: "HKD" }];
    const rmb: Saved = ["80700:XHKG", { exchange: "HKEX", currency: "CNY" }];
    expect(await openCard("0700:HKEX", [hkd, rmb])).toEqual(opens("0700:XHKG", 37));
    expect(await openCard("80700:HKEX", [hkd, rmb])).toEqual(opens("80700:XHKG", 38));
    const own = (symbol: string) => ({ panes: [symbol], shares: undefined, added: [symbol], kept: true });
    expect(await openCard("80700:HKEX", [hkd])).toEqual(own("80700:HKEX"));
    expect(await openCard("0700:HKEX", [rmb])).toEqual(own("0700:HKEX"));
    const synced = { portfolio: "main", shares: 200, avgCost: 9, broker: "ibkr", brokerInstanceId: "ibkr-1" };
    expect(await openCard("688825:SSE", [["688825:XSHG", { exchange: "SSE", positions: [synced] }]])).toEqual(own("688825:SSE"));
  });

  test("opens any other card as it always did", async () => {
    expect(await openCard("688825:SSE", [])).toEqual({ panes: ["688825:SSE"], shares: undefined, added: ["688825:SSE"], kept: true });
    expect(await openCard("AAPL", [["AAPL", { exchange: "NASDAQ" }]])).toEqual(opens("AAPL", 37));
    // A bare VOD is the US line, even with the London one saved under it.
    expect(await openCard("VOD", [["VOD", { exchange: "LSE" }]])).toEqual({ panes: ["VOD:XNAS"], shares: undefined, added: ["VOD:XNAS"], kept: true });
  });
});
