import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createElement, type Dispatch, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { appReducer, createInitialState, resolveTickerForPane, type AppAction, type AppState } from "../core/state/app/state";
import type { PluginRegistry } from "../plugins/registry";
import { createBlankLayout, createDefaultConfig, createPaneInstance } from "../types/config";
import type { TickerFinancials } from "../types/financials";
import type { HeadlessPaneDefinition, PaneDef, PaneTemplateDef } from "../types/plugin";
import { createAppRemoteController } from "./controller";
import type { CapturePane, PaneScreenshotRequest } from "./pane-screenshot";
import type { RemoteControlSchema, RemoteUiNodeSnapshot } from "./types";
import { createRemoteUiRegistry, type RemoteUiNodeRegistration, type RemoteUiRegistry } from "./semantic-tree";
import { readRenderedTableRows, semanticTableFor } from "../cli/rendered-table-rows";
import { CompanyLogo, CompanyLogoMark } from "../components/company-logo";
import { WebBox } from "../renderers/dom/host/box";
import { WebImageSurface } from "../renderers/dom/host/image-surface";
import { WebText } from "../renderers/dom/host/text";
import { UiHostProvider, type RendererHost, type UiHost } from "../ui/host";
import { SECURITY_DESCRIPTION_SEARCH } from "../core/state/app/command-bar-launch";

/** What custom views can read here: MOST (a list, no argument) and QQ (tickers, no flags). */
function createViewSources() {
  const loaded: Array<{ source: string; symbols: string[]; options: unknown }> = [];
  const pane = (id: string): PaneDef => ({ id, name: id, component: () => null, defaultPosition: "right" });
  const template = (prefix: string, label: string, headless: HeadlessPaneDefinition): PaneTemplateDef => ({
    id: `${prefix.toLowerCase()}-pane`,
    paneId: prefix.toLowerCase(),
    label,
    description: label,
    shortcut: { prefix, argPlaceholder: "", argKind: "ticker" },
    headless,
  });
  const most = template("MOST", "Market Movers", {
    shape: "rows",
    argument: { kind: "none" },
    options: [{
      key: "list",
      description: "Which list",
      type: "enum",
      values: [{ value: "gainers" }, { value: "losers" }],
      defaultValue: "gainers",
    }],
    load: async (args) => {
      loaded.push({ source: "MOST", symbols: args.symbols, options: args.options });
      return { rows: [{ symbol: "NVDA", change: 0.04 }] };
    },
  });
  const quotes = template("QQ", "Quote Monitor", {
    shape: "rows",
    argument: { kind: "tickers" },
    options: [],
    load: async (args) => {
      loaded.push({ source: "QQ", symbols: args.symbols, options: args.options });
      return { rows: args.symbols.map((symbol) => ({ symbol, price: 1 })) };
    },
  });
  return {
    loaded,
    panes: new Map([most, quotes].map((entry) => [entry.paneId, pane(entry.paneId)])),
    paneTemplates: new Map([most, quotes].map((entry) => [entry.id, entry])),
  };
}

function createRegistryHarness(options: {
  withFloatingPane?: boolean;
  withCustomView?: boolean;
  financials?: TickerFinancials;
  dialogOpen?: boolean;
  capturePane?: CapturePane;
  initialState?: AppState;
  paneDefs?: PaneDef[];
} = {}) {
  const config = {
    ...createDefaultConfig("/tmp/gloom-remote-controller"),
    onboardingComplete: true,
  };
  if (options.withCustomView) {
    config.layout = {
      ...config.layout,
      instances: [...config.layout.instances, {
        instanceId: "custom-view:test",
        paneId: "custom-view",
        binding: { kind: "none" as const },
        settings: { spec: JSON.stringify({ version: 1, source: { pane: "MOST" }, projection: {} }) },
      }],
      floating: [...config.layout.floating, { instanceId: "custom-view:test", x: 1, y: 1, width: 60, height: 20 }],
    };
  }
  if (options.withFloatingPane) {
    const instance = {
      instanceId: "help:test",
      paneId: "help",
      binding: { kind: "none" as const },
    };
    config.layout = {
      ...config.layout,
      instances: [...config.layout.instances, instance],
      floating: [{ instanceId: instance.instanceId, x: 8, y: 4, width: 60, height: 24 }],
    };
  }
  const createdFromTemplate: Array<{ templateId: string; options: unknown }> = [];
  const viewSources = createViewSources();
  for (const def of options.paneDefs ?? []) viewSources.panes.set(def.id, def);
  let state = options.initialState ?? createInitialState(config);
  const actions: AppAction[] = [];
  const dispatch: Dispatch<AppAction> = (action) => {
    actions.push(action);
    state = appReducer(state, action);
  };
  const invokedCapabilities: Array<{ capabilityId: string; operationId: string; payload: unknown }> = [];
  const marketDataQueries: Array<{ operation: string; input: unknown }> = [];
  const registry = {
    panes: viewSources.panes,
    paneTemplates: viewSources.paneTemplates,
    commands: new Map(),
    capabilities: {
      manifests: () => [],
      invoke: async (capabilityId: string, operationId: string, payload: unknown) => {
        invokedCapabilities.push({ capabilityId, operationId, payload });
        return { invoked: true, capabilityId, operationId, payload };
      },
    },
    marketData: {
      search: async (query: string) => {
        marketDataQueries.push({ operation: "search", input: { query } });
        return [{
          symbol: "NVDA",
          name: "NVIDIA Corporation",
          exchange: "NASDAQ",
          type: "Equity",
        }];
      },
      getQuote: async (symbol: string, exchange?: string) => {
        marketDataQueries.push({ operation: "quote", input: { symbol, exchange } });
        return { symbol, exchange, price: 180 };
      },
      getTickerFinancials: async (symbol: string, exchange?: string) => {
        marketDataQueries.push({ operation: "financials", input: { symbol, exchange } });
        return options.financials ?? { quote: { symbol, exchange, price: 180 }, annualStatements: [], quarterlyStatements: [] };
      },
    },
    resolvePaneSettings: () => null,
    showPane: () => {},
    focusPane: () => {},
    hidePane: () => {},
    createPaneFromTemplateAsync: async (templateId: string, options: unknown) => {
      createdFromTemplate.push({ templateId, options });
    },
    navigateTicker: () => {},
    pinTicker: () => {},
    selectTicker: () => {},
    switchTab: () => {},
    getTermSize: () => ({ width: 120, height: 40 }),
    updateLayout: (layout: AppState["config"]["layout"]) => {
      dispatch({ type: "UPDATE_LAYOUT", layout });
    },
    applyPaneSettingValue: async () => {},
    notify: () => {},
  } as unknown as PluginRegistry;
  let uiNodes: RemoteUiNodeSnapshot[] = [{ id: "ui:test", role: "button", label: "Test", actions: ["press"] }];
  const invokedUiActions: Array<{ nodeId: string; action: string; input?: unknown }> = [];
  const uiRegistry: RemoteUiRegistry = {
    register: () => {},
    unregister: () => {},
    snapshot: () => uiNodes,
    detail: (nodeId) => uiNodes.find((node) => node.id === nodeId) ?? null,
    invoke: async (nodeId, action, input) => {
      invokedUiActions.push({ nodeId, action, input });
      return { nodeId, action, input };
    },
  };
  let dialogOpen = options.dialogOpen === true;
  const controller = createAppRemoteController({
    dispatch,
    getState: () => state,
    pluginRegistry: registry,
    uiRegistry,
    capturePane: options.capturePane,
    isDialogOpen: () => dialogOpen,
    closeTopmostDialog: () => {
      const closed = dialogOpen;
      dialogOpen = false;
      return closed;
    },
  });
  return {
    actions,
    controller,
    createdFromTemplate,
    getState: () => state,
    invokedCapabilities,
    invokedUiActions,
    marketDataQueries,
    viewLoads: viewSources.loaded,
    setUiNodes: (nodes: RemoteUiNodeSnapshot[]) => {
      uiNodes = nodes;
    },
  };
}

function createTickerLinkHarness(externalSource?: string) {
  const config = createDefaultConfig("/tmp/gloom-remote-controller");
  const instances = [
    createPaneInstance("chart", { instanceId: "chart:main", title: "CHART AAPL", binding: externalSource
      ? { kind: "follow", sourceInstanceId: externalSource }
      : { kind: "fixed", symbol: "AAPL" } }),
    createPaneInstance("chart", { instanceId: "chart:source", binding: { kind: "fixed", symbol: "AMD" } }),
    createPaneInstance("chart", { instanceId: "chart:dependent", binding: { kind: "follow", sourceInstanceId: "chart:main" } }),
    createPaneInstance("chart", { instanceId: "chart:empty" }),
    createPaneInstance("watchlist", { instanceId: "watchlist:main", title: "Watchlist" }),
    createPaneInstance("scanner", { instanceId: "scanner:main" }),
    createPaneInstance("watchlist", { instanceId: "watchlist:hidden" }),
  ];
  const layout = {
    ...createBlankLayout(),
    instances,
    floating: instances.filter((instance) => instance.instanceId !== "watchlist:hidden").map(({ instanceId }) => ({
      instanceId, x: 0, y: 0, width: 40, height: 12,
    })),
  };
  const initialState = createInitialState({ ...config, layout });
  initialState.paneState["watchlist:main"] = { cursorSymbol: "NVDA" };
  initialState.paneState["scanner:main"] = { cursorSymbol: "TSLA" };
  if (externalSource) initialState.linkedTickers = { [externalSource]: "MSFT" };
  const paneDefs: PaneDef[] = [
    { id: "chart", name: "Chart", defaultPosition: "right", component: () => null, tickerFollower: true },
    { id: "watchlist", name: "Watchlist", defaultPosition: "left", component: () => null, tickerSource: true },
    { id: "scanner", name: "Scanner", defaultPosition: "left", component: () => null, tickerSource: true },
  ];
  return createRegistryHarness({ initialState, paneDefs });
}

describe("createAppRemoteController", () => {
  test("exposes schema, app snapshot, and semantic UI tree", async () => {
    const { controller } = createRegistryHarness();

    const schema = await controller.handle({ type: "schema" });
    expect(schema.ok).toBe(true);
    if (schema.ok) {
      const data = schema.data as RemoteControlSchema;
      expect(data.resources.some((resource) => resource.uri === "ui://tree")).toBe(true);
      expect(data.operations.some((operation) => operation.id === "ui.invoke")).toBe(true);
      expect(data.help).toMatchObject({
        title: "Gloom remote control guide",
      });
    }

    const help = await controller.handle({ type: "help" });
    expect(help.ok).toBe(true);
    if (help.ok) {
      expect(help.data).toMatchObject({
        batching: expect.any(Object),
      });
    }

    const snapshot = await controller.handle({ type: "get", resource: "app://snapshot" });
    expect(snapshot.ok).toBe(true);
    if (snapshot.ok) {
      const data = snapshot.data as { ui: unknown[] };
      expect(data.ui).toEqual([{ id: "ui:test", role: "button", label: "Test", actions: ["press"] }]);
      expect(typeof snapshot.rev).toBe("string");
    }
  });

  test("queries configured market data without dispatching app-control actions", async () => {
    const { actions, controller, marketDataQueries } = createRegistryHarness();

    const search = await controller.handle({
      type: "data",
      operation: "search",
      query: "NVIDIA",
    });
    const quote = await controller.handle({
      type: "data",
      operation: "quote",
      symbol: "nvda",
      exchange: "nasdaq",
    });

    expect(search).toMatchObject({
      ok: true,
      data: [{ symbol: "NVDA", exchange: "NASDAQ" }],
    });
    expect(quote).toMatchObject({
      ok: true,
      data: { symbol: "NVDA", exchange: "NASDAQ", price: 180 },
    });
    expect(marketDataQueries).toEqual([
      { operation: "search", input: { query: "NVIDIA" } },
      { operation: "quote", input: { symbol: "NVDA", exchange: "NASDAQ" } },
    ]);
    expect(actions).toEqual([]);

    const appControlAttempt = await controller.handle({
      type: "data",
      operation: "app.openCommandBar",
      query: "NVDA",
    } as never);
    expect(appControlAttempt).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("Unknown market data operation") },
    });
    expect(actions).toEqual([]);
  });

  test("financials tools retain reporting currency and coverage independently of the listing quote", async () => {
    const financials: TickerFinancials = {
      financialCurrency: "JPY",
      quote: { symbol: "ACME", price: 30, currency: "USD", change: 0, changePercent: 0, lastUpdated: 1_789_200_000_000 },
      statementHistory: { mode: "extended", source: "sec", status: "retryable-failure", fetchedAt: "2026-09-12T12:00:00Z", reason: "Extended history unavailable" },
      annualStatements: Array.from({ length: 6 }, (_, index) => ({ date: `${2026 - index}-03-31`, totalRevenue: 10_000_000_000 })),
      quarterlyStatements: [], priceHistory: [],
    };
    const { controller, actions, marketDataQueries } = createRegistryHarness({ financials });
    const result = await controller.handle({ type: "data", operation: "financials", symbol: "acme", exchange: "nyse" });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error.message);
    const data = JSON.parse(JSON.stringify(result.data));
    expect(data.financialCurrency).toBe("JPY");
    expect(data.quote.currency).toBe("USD");
    expect(data.annualStatements[0]).toEqual({ date: "2026-03-31", totalRevenue: 10_000_000_000 });
    expect(data.annualStatements).toHaveLength(5);
    expect(data.statementHistory).toEqual(financials.statementHistory);
    expect(marketDataQueries).toEqual([{ operation: "financials", input: { symbol: "ACME", exchange: "NYSE" } }]);
    expect(actions).toEqual([]);
  });

  test("financials tools retain metadata-only observations without inventing a quote or statement currency", async () => {
    const financials: TickerFinancials = {
      quoteMetadata: { symbol: "ACME", currency: "USD", instrumentType: "EQUITY", source: { providerId: "cloud", stale: true, lastUpdated: 1_789_200_000_000 } },
      annualStatements: [{ date: "2026-03-31", totalRevenue: 10_000_000_000 }],
      quarterlyStatements: [], priceHistory: [],
    };
    const { controller } = createRegistryHarness({ financials });
    const result = await controller.handle({ type: "data", operation: "financials", symbol: "ACME" });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error.message);
    const data = JSON.parse(JSON.stringify(result.data));
    expect(data.quoteMetadata).toEqual(financials.quoteMetadata);
    expect(data).not.toHaveProperty("quote");
    expect(data).not.toHaveProperty("financialCurrency");
    expect(data).not.toHaveProperty("statementHistory");
    expect(data.annualStatements[0]).not.toHaveProperty("currency");
  });

  test("dispatches semantic app operations", async () => {
    const { actions, controller, getState } = createRegistryHarness();

    const response = await controller.handle({
      type: "call",
      operation: "app.openCommandBar",
      input: { query: "NVDA" },
    });

    expect(response.ok).toBe(true);
    expect(actions).toContainEqual({ type: "SET_COMMAND_BAR", open: true, query: "NVDA" });
    expect(getState().commandBarOpen).toBe(true);
    expect(getState().commandBarQuery).toBe("NVDA");
    if (response.ok) {
      expect(response.state?.commandBar).toMatchObject({
        open: true,
        stateQuery: "NVDA",
      });
    }
  });

  test("opens ticker search without requiring command-bar prefix syntax", async () => {
    const { actions, controller, getState } = createRegistryHarness();

    const response = await controller.handle({
      type: "call",
      operation: "app.search",
      input: { mode: "ticker", query: "google" },
    });

    expect(response.ok).toBe(true);
    // DES's search: a remote pick opens the ticker rather than changing the focused pane's.
    expect(actions).toContainEqual({
      type: "SET_COMMAND_BAR",
      open: true,
      launch: { kind: "ticker-search", query: "google", payload: SECURITY_DESCRIPTION_SEARCH },
    });
    expect(getState().commandBarOpen).toBe(true);
    expect(getState().commandBarLaunchRequest).toMatchObject({
      kind: "ticker-search",
      query: "google",
    });
  });

  test("leaves the bar shut while a dialog is open, and says so until app.closeDialog closes it", async () => {
    const { actions, controller } = createRegistryHarness({ dialogOpen: true });

    // Pane settings: a dialog that is not a form.
    expect(await controller.handle({ type: "get", resource: "app://form" }))
      .toMatchObject({ ok: true, data: { open: false, otherDialogOpen: true } });
    for (const operation of ["app.openCommandBar", "app.search"]) {
      const response = await controller.handle({ type: "call", operation, input: { query: "NVDA" } });
      expect(response).toMatchObject({ ok: false, error: { message: "A dialog is open. Close it first with app.closeDialog." } });
    }
    expect(actions).toEqual([]);

    const closed = await controller.handle({ type: "call", operation: "app.closeDialog", input: {} });
    expect(closed.ok && closed.state?.form).toEqual({ open: false });
    expect(await controller.handle({ type: "call", operation: "app.closeDialog", input: {} }))
      .toMatchObject({ ok: false, error: { message: "No dialog is open." } });
    expect((await controller.handle({ type: "call", operation: "app.search", input: { query: "NVDA" } })).ok).toBe(true);
  });

  test("with the setup dialog over the app, the bar stays shut and a change made behind it says so", async () => {
    const { controller, getState, setUiNodes } = createRegistryHarness();
    const paneId = getState().config.layout.instances[0]!.instanceId;
    setUiNodes([
      { id: "ui:pane-row", role: "button", label: "NVDA", paneId, actions: ["press"] },
      { id: "ui:skip", role: "button", label: "Skip", actions: ["press"], metadata: { scope: "form" } },
      { id: "ui:setup", role: "form", label: "What do you hold?", actions: ["submit"], metadata: { scope: "form", kind: "setup", title: "What do you hold?" } },
    ]);
    const behind = 'The setup dialog "What do you hold?" covers the app, so this change is behind it until setup is finished or skipped. app://form lists its fields and buttons.';

    const batch = await controller.handle({
      type: "batch",
      requests: [
        { type: "call", operation: "app.search", input: { mode: "ticker", query: "nvidia" } },
        { type: "call", operation: "commandBar.activateResult", input: { index: 0 } },
      ],
    });
    expect(batch).toMatchObject({
      ok: true,
      data: { ok: false, haltedAt: 0, responses: [{ ok: false, error: { message: expect.stringContaining("the command bar would open behind it") } }] },
    });
    expect(getState().commandBarOpen).toBe(false);

    // A pane change, or a press on a pane's control, lands behind it; the setup's own controls do not.
    expect(await controller.handle({ type: "call", operation: "pane.focus", input: { paneId } }))
      .toMatchObject({ ok: true, warnings: [behind] });
    expect(await controller.handle({ type: "call", operation: "ui.invoke", input: { nodeId: "ui:pane-row" } }))
      .toMatchObject({ ok: true, warnings: [behind] });
    expect((await controller.handle({ type: "call", operation: "ui.invokeMatching", input: { role: "button", label: "Skip" } })).warnings)
      .toBeUndefined();
    // What a settings dialog edits is not behind it.
    expect((await controller.handle({ type: "call", operation: "pane.setState", input: { paneId, patch: { tab: 1 } } })).warnings)
      .toBeUndefined();
    expect(await controller.handle({ type: "batch", requests: [{ type: "call", operation: "layout.undo", input: {} }] }))
      .toMatchObject({ ok: true, warnings: [behind] });

    // It is not a dialog of the stack: app.closeDialog says how it is left instead.
    expect(await controller.handle({ type: "call", operation: "app.closeDialog", input: {} }))
      .toMatchObject({ ok: false, error: { message: expect.stringContaining("cannot skip the whole setup") } });
  });

  test("the snapshot leaves out the schema, the guide and what panes loaded, and names where they are; /full keeps them", async () => {
    const { controller, getState } = createRegistryHarness();
    const paneId = getState().config.layout.instances[0]!.instanceId;
    await controller.handle({ type: "call", operation: "pane.setState", input: { paneId, patch: { stories: ["a", "b"] } } });

    const lean = await controller.handle({ type: "get", resource: "app://snapshot" });
    const full = await controller.handle({ type: "get", resource: "app://snapshot/full" });
    if (!lean.ok || !full.ok) throw new Error("snapshot read failed");
    const leanData = lean.data as Record<string, unknown> & { panes: Array<Record<string, unknown>> };
    const fullData = full.data as Record<string, unknown> & { panes: Array<Record<string, unknown>> };
    expect(Object.keys(leanData)).toEqual(["rev", "app", "config", "panes", "commandBar", "form", "ui", "references"]);
    expect(leanData.panes.find((pane) => pane.instanceId === paneId)).not.toHaveProperty("runtimeState");
    expect(Object.keys(fullData)).toEqual(["rev", "app", "config", "panes", "commandBar", "form", "ui", "schema", "help"]);
    expect(fullData.panes.find((pane) => pane.instanceId === paneId)?.runtimeState).toEqual({ stories: ["a", "b"] });
    expect(JSON.stringify(leanData).length).toBeLessThan(JSON.stringify(fullData).length / 2);
  });

  test("exposes and activates semantic command-bar results", async () => {
    const { controller, invokedUiActions, setUiNodes } = createRegistryHarness();
    setUiNodes([
      {
        id: "ui:input",
        role: "input",
        actions: ["setValue"],
        metadata: { value: "T google", focused: true },
      },
      {
        id: "ui:goog",
        role: "command-bar-result",
        label: "GOOG",
        actions: ["activate"],
        metadata: {
          index: 1,
          selected: false,
          item: {
            id: "ticker:GOOG",
            label: "GOOG",
            detail: "Alphabet Inc.",
            category: "Primary Listing",
            kind: "ticker",
            right: "Equity NASDAQ",
          },
        },
      },
    ]);

    const results = await controller.handle({ type: "get", resource: "app://command-bar/results" });
    expect(results.ok).toBe(true);
    if (results.ok) {
      expect(results.data).toMatchObject([
        {
          nodeId: "ui:goog",
          index: 1,
          label: "GOOG",
          kind: "ticker",
          right: "Equity NASDAQ",
        },
      ]);
    }

    const activated = await controller.handle({
      type: "call",
      operation: "commandBar.activateResult",
      input: { index: 1 },
    });
    expect(activated.ok).toBe(true);
    expect(invokedUiActions).toContainEqual({ nodeId: "ui:goog", action: "activate", input: undefined });
  });

  test("scopes command-bar query reads to the command-bar input", async () => {
    const { controller, setUiNodes } = createRegistryHarness();
    setUiNodes([
      {
        id: "ui:pane-input",
        role: "input",
        actions: ["setValue"],
        metadata: { value: "pane search", focused: true },
      },
      {
        id: "ui:command-input",
        role: "input",
        actions: ["setValue"],
        metadata: { value: "theme", focused: true, scope: "command-bar" },
      },
    ]);

    const response = await controller.handle({ type: "get", resource: "app://command-bar" });
    expect(response.ok).toBe(true);
    if (response.ok) {
      expect((response.data as { query: string }).query).toBe("theme");
    }
  });

  test("exposes shared list items as command-bar results", async () => {
    const { controller, invokedUiActions, setUiNodes } = createRegistryHarness();
    setUiNodes([
      {
        id: "ui:theme-list",
        role: "list",
        label: "Theme picker",
        actions: ["activate", "select"],
        metadata: {
          scope: "command-bar",
          selectedIndex: 1,
          itemKind: "theme",
          items: [
            { index: 0, id: "github-dark", label: "GitHub Dark", kind: "theme", category: "Themes" },
            { index: 1, id: "github-light", label: "GitHub Light", kind: "theme", category: "Themes", current: true },
          ],
        },
      },
    ]);

    const results = await controller.handle({ type: "get", resource: "app://command-bar/results" });
    expect(results.ok).toBe(true);
    if (results.ok) {
      expect(results.data).toMatchObject([
        { nodeId: "ui:theme-list", index: 0, label: "GitHub Dark", kind: "theme", itemId: "github-dark" },
        { nodeId: "ui:theme-list", index: 1, label: "GitHub Light", kind: "theme", itemId: "github-light", selected: true },
      ]);
    }

    const activated = await controller.handle({
      type: "call",
      operation: "commandBar.activateResult",
      input: { label: "GitHub Light" },
    });
    expect(activated.ok).toBe(true);
    expect(invokedUiActions).toContainEqual({
      nodeId: "ui:theme-list",
      action: "activate",
      input: { index: 1, id: "github-light", label: "GitHub Light" },
    });
  });

  test("invokes semantic UI nodes by selector", async () => {
    const { controller, invokedUiActions, setUiNodes } = createRegistryHarness();
    setUiNodes([
      { id: "ui:cancel", role: "button", label: "Cancel", actions: ["press"] },
      { id: "ui:done", role: "button", label: "Done", actions: ["press"], metadata: { scope: "command-bar" } },
    ]);

    const response = await controller.handle({
      type: "call",
      operation: "ui.invokeMatching",
      input: { role: "button", label: "Done", action: "press" },
    });

    expect(response.ok).toBe(true);
    expect(invokedUiActions).toContainEqual({ nodeId: "ui:done", action: "press", input: undefined });

    // An open form covers the panes: its Cancel is pressed, not a pane's
    // registered earlier, and every call reports the form.
    setUiNodes([
      { id: "ui:pane-cancel", role: "button", label: "Cancel", actions: ["press"] },
      { id: "ui:form-cancel", role: "button", label: "Cancel", actions: ["press"], metadata: { scope: "form" } },
      { id: "ui:form", role: "form", label: "New Watchlist", actions: ["cancel", "submit"], metadata: { scope: "form", kind: "form", title: "New Watchlist" } },
    ]);
    const formResponse = await controller.handle({
      type: "call",
      operation: "ui.invokeMatching",
      input: { role: "button", label: "Cancel" },
    });
    expect(invokedUiActions.at(-1)).toMatchObject({ nodeId: "ui:form-cancel", action: "press" });
    expect(formResponse.ok && formResponse.state?.form).toEqual({
      open: true,
      nodeId: "ui:form",
      actions: ["cancel", "submit"],
      kind: "form",
      title: "New Watchlist",
    });

    // A listing picker over the form: the form's controls are out of reach.
    setUiNodes([
      { id: "ui:form-cancel", role: "button", label: "Cancel", actions: ["press"], metadata: { scope: "form" } },
      { id: "ui:form", role: "form", label: "Compare", actions: ["cancel", "submit"], metadata: { scope: "form", kind: "form", covered: true } },
    ]);
    const covered = await controller.handle({
      type: "call",
      operation: "ui.invokeMatching",
      input: { role: "button", label: "Cancel" },
    });
    expect(covered).toMatchObject({ ok: false, error: { message: "No matching semantic UI node is visible." } });
    expect((await controller.handle({ type: "get", resource: "app://form" })))
      .toMatchObject({ ok: true, data: { open: true, kind: "form", covered: true } });

    const directResponse = await controller.handle({
      type: "call",
      operation: "ui.invoke",
      input: { nodeId: "ui:done", action: "press" },
    });
    expect(directResponse.ok).toBe(true);
    if (directResponse.ok) {
      expect(directResponse.data).toMatchObject({
        ok: true,
        result: { nodeId: "ui:done", action: "press" },
      });
    }
  });

  test("forwards plugin capability operations without narrowing their payload", async () => {
    const { controller, invokedCapabilities } = createRegistryHarness();
    const payload = {
      instanceId: "broker-main",
      operation: "placeOrder",
      args: [{ symbol: "NVDA", side: "BUY", quantity: 5 }],
    };

    const response = await controller.handle({
      type: "call",
      operation: "capability.invoke",
      input: {
        capabilityId: "desktop.broker",
        operationId: "invoke",
        payload,
      },
    });

    expect(response.ok).toBe(true);
    expect(invokedCapabilities).toEqual([{
      capabilityId: "desktop.broker",
      operationId: "invoke",
      payload,
    }]);
    if (response.ok) {
      expect(response.data).toEqual({
        invoked: true,
        capabilityId: "desktop.broker",
        operationId: "invoke",
        payload,
      });
    }
  });

  test("runs sequential batches with halt-on-error and final state", async () => {
    const { controller } = createRegistryHarness();

    const response = await controller.handle({
      type: "batch",
      include: ["commandBar"],
      requests: [
        { type: "call", operation: "app.openCommandBar", input: { query: "theme" } },
        { type: "call", operation: "missing.operation", input: {} },
        { type: "call", operation: "app.closeCommandBar", input: {} },
      ],
    });

    expect(response.ok).toBe(true);
    if (response.ok) {
      expect(response.data).toMatchObject({
        ok: false,
        haltedAt: 1,
      });
      expect((response.data as { responses: unknown[] }).responses).toHaveLength(2);
      expect(response.state?.commandBar).toMatchObject({
        open: true,
      });
    }
  });

  test("patches pane runtime state with replace semantics", async () => {
    const { controller, getState } = createRegistryHarness();
    const paneId = getState().config.layout.instances[0]!.instanceId;
    await controller.handle({
      type: "call",
      operation: "pane.setState",
      input: { paneId, patch: { cursorSymbol: "NVDA", stale: true } },
    });

    const response = await controller.handle({
      type: "patch",
      resource: `app://pane-state/${encodeURIComponent(paneId)}`,
      patch: [{ op: "remove", path: "/stale" }],
    });

    expect(response.ok).toBe(true);
    expect(getState().paneState[paneId]).toMatchObject({ cursorSymbol: "NVDA" });
    expect(getState().paneState[paneId]?.stale).toBeUndefined();
  });

  test("links a ticker pane to lists, scanners and peers, reports the binding, and pins its live ticker on unlink", async () => {
    const { controller, getState } = createTickerLinkHarness();
    const paneId = "chart:main";
    for (const [sourcePaneId, ticker] of [["scanner:main", "TSLA"], ["chart:source", "AMD"], ["watchlist:main", "NVDA"]] as const) {
      const linked = await controller.handle({ type: "call", operation: "pane.link", input: { paneId, sourcePaneId } });
      expect(linked.ok).toBe(true);
      expect(resolveTickerForPane(getState(), paneId)).toBe(ticker);
    }
    const snapshot = await controller.handle({ type: "get", resource: "app://snapshot" });
    expect(snapshot).toMatchObject({
      ok: true,
      data: { panes: expect.arrayContaining([expect.objectContaining({
        instanceId: paneId, title: "CHART", binding: { kind: "follow", sourceInstanceId: "watchlist:main" },
      })]) },
    });
    await controller.handle({ type: "call", operation: "pane.setState", input: {
      paneId: "watchlist:main", patch: { cursorSymbol: "MSFT" },
    } });
    expect(await controller.handle({ type: "call", operation: "pane.unlink", input: { paneId } })).toMatchObject({ ok: true });
    expect(await controller.handle({ type: "get", resource: "app://panes" })).toMatchObject({
      ok: true,
      data: expect.arrayContaining([expect.objectContaining({
        instanceId: paneId, binding: { kind: "fixed", symbol: "MSFT" },
        unlinkedFrom: { instanceId: "watchlist:main", paneId: "watchlist" },
      })]),
    });
  });

  test("refuses unavailable pane-menu actions and leaves the layout unchanged, even in a dry run", async () => {
    const { controller, getState } = createTickerLinkHarness();
    const paneId = "chart:main";
    const layout = getState().config.layout;
    for (const sourcePaneId of [paneId, "chart:dependent", "chart:empty", "watchlist:hidden", "missing"]) {
      expect(await controller.handle({ type: "call", operation: "pane.link", input: { paneId, sourcePaneId } }))
        .toMatchObject({ ok: false, error: { message: expect.stringContaining("cannot link") } });
    }
    expect(await controller.handle({ type: "call", operation: "pane.link", dryRun: true, input: {
      paneId: "watchlist:main", sourcePaneId: "scanner:main",
    } })).toMatchObject({ ok: false, error: { message: expect.stringContaining("cannot link") } });
    expect(await controller.handle({ type: "call", operation: "pane.link", dryRun: true, input: {
      paneId, sourcePaneId: "scanner:main",
    } })).toMatchObject({ ok: true, data: { dryRun: true } });
    expect(await controller.handle({ type: "call", operation: "pane.unlink", input: { paneId } }))
      .toMatchObject({ ok: false, error: { message: expect.stringContaining("not linked") } });
    expect(getState().config.layout).toBe(layout);

    await controller.handle({ type: "call", operation: "pane.setState", input: {
      paneId: "scanner:main", patch: { cursorSymbol: null },
    } });
    expect(await controller.handle({ type: "call", operation: "pane.link", input: { paneId, sourcePaneId: "scanner:main" } }))
      .toMatchObject({ ok: true });
    expect(await controller.handle({ type: "call", operation: "pane.unlink", input: { paneId } }))
      .toMatchObject({ ok: false, error: { message: expect.stringContaining("current ticker") } });
  });

  test("cuts a link to a source outside the layout using the ticker published by its window", async () => {
    const sourcePaneId = "watchlist:other-window";
    const { controller, getState } = createTickerLinkHarness(sourcePaneId);
    expect(await controller.handle({ type: "call", operation: "pane.link", input: { paneId: "chart:source", sourcePaneId } }))
      .toMatchObject({ ok: false });
    expect(await controller.handle({ type: "call", operation: "pane.unlink", input: { paneId: "chart:main" } }))
      .toMatchObject({ ok: true });
    expect(resolveTickerForPane(getState(), "chart:main")).toBe("MSFT");
    expect(getState().config.layout.instances[0]?.binding).toEqual({ kind: "fixed", symbol: "MSFT" });
  });

  test("closes floating panes and grids visible panes through layout helpers", async () => {
    const { controller, getState } = createRegistryHarness({ withFloatingPane: true });
    expect(getState().config.layout.floating.length).toBeGreaterThan(0);

    const closeResponse = await controller.handle({
      type: "call",
      operation: "layout.closeFloating",
      input: {},
    });
    expect(closeResponse.ok).toBe(true);
    expect(getState().config.layout.floating).toEqual([]);

    const paneIds = getState().config.layout.instances.slice(0, 4).map((pane) => pane.instanceId);
    const gridResponse = await controller.handle({
      type: "call",
      operation: "layout.setGrid",
      input: { paneIds, columns: 2 },
    });
    expect(gridResponse.ok).toBe(true);
    expect(getState().config.layout.dockRoot).toMatchObject({
      kind: "split",
      axis: "vertical",
    });
  });

  test("pane.screenshot paints the focused pane or the one asked for, within the size bounds; the TUI answers unsupported", async () => {
    const requests: PaneScreenshotRequest[] = [];
    const capturePane: CapturePane = async (request) => {
      requests.push(request);
      return { pngBase64: "iVBORw0KGgo=", width: 800, height: 600, bytes: 9, screen: { width: 400, height: 300 }, reduced: false };
    };
    const { controller, getState } = createRegistryHarness({ withFloatingPane: true, capturePane });
    const call = (input: Record<string, unknown>) => controller.handle({ type: "call", operation: "pane.screenshot", input });

    const focused = await call({});
    expect(focused.ok).toBe(true);
    expect(requests[0]!.instanceId).toBe(getState().focusedPaneId!);
    // A read: the answer carries no layout or command-bar state.
    if (focused.ok) expect(focused.state).toBeUndefined();

    const asked = await call({ paneId: "help" });
    expect(asked.ok && asked.data).toMatchObject({
      pane: { instanceId: "help:test", paneId: "help" },
      image: { mimeType: "image/png", data: "iVBORw0KGgo=", width: 800, height: 600, bytes: 9 },
      screen: { width: 400, height: 300 },
    });
    // Twice the screen size by default, the long edge within 1600 px, and width honoured up to 3x.
    const scale = requests[1]!.scaleFor;
    expect(scale({ width: 400, height: 300 })).toBe(2);
    expect(scale({ width: 1200, height: 900 })).toBeCloseTo(1600 / 1200);
    expect(scale({ width: 300, height: 2000 })).toBeCloseTo(0.8);
    await call({ paneId: "help:test", width: 1600 });
    expect(requests[2]!.scaleFor({ width: 400, height: 300 })).toBe(3);
    expect(requests[2]!.maxBytes).toBe(512 * 1024);

    for (const input of [{ width: 199 }, { width: 1601 }, { width: 640.5 }, { paneId: "nope" }]) {
      const refused = await call(input);
      expect(refused.ok).toBe(false);
    }
    expect(requests).toHaveLength(3);

    const tui = await createRegistryHarness().controller.handle({ type: "call", operation: "pane.screenshot", input: {} });
    expect(tui.ok).toBe(false);
    if (!tui.ok) {
      expect(tui.error.code).toBe("unsupported");
      expect(tui.error.message).toContain("desktop app");
    }
  });
});

describe("view operations", () => {
  const spec = {
    source: { pane: "MOST", options: { list: "gainers" } },
    projection: { columns: ["symbol", { key: "change", transform: "percent" }], sort: { by: "change", direction: "desc" } },
    presentation: { title: "Movers" },
  };

  test("view.create loads the source, then opens the custom view template", async () => {
    const { controller, createdFromTemplate, viewLoads } = createRegistryHarness();
    const result = await controller.handle({ type: "call", operation: "view.create", input: { name: "Top movers", spec } });
    expect(result.ok).toBe(true);
    expect(viewLoads).toEqual([{ source: "MOST", symbols: [], options: { list: "gainers" } }]);
    expect(createdFromTemplate).toHaveLength(1);
    expect(createdFromTemplate[0]?.templateId).toBe("custom-view-pane");
    const options = createdFromTemplate[0]?.options as { values: { spec: string; title: string } };
    expect(options.values.title).toBe("Top movers");
    expect(JSON.parse(options.values.spec)).toMatchObject({
      version: 1,
      source: { kind: "inline", pane: "MOST", options: { list: "gainers" } },
      projection: { columns: [{ key: "symbol" }, { key: "change", transform: "percent" }] },
    });

    const invalid = await controller.handle({ type: "call", operation: "view.create", input: { spec: { source: { pane: "" } } } });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.error.message).toContain("source.pane");
    expect(createdFromTemplate).toHaveLength(1);
  });

  test("view.create answers a source that is not a function with the valid ones and opens nothing", async () => {
    const { controller, createdFromTemplate } = createRegistryHarness();
    const result = await controller.handle({
      type: "call",
      operation: "view.create",
      input: { spec: { source: { pane: "market_screener" }, projection: {} } },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain('Unknown source "market_screener"');
      expect(result.error.message).toContain("Closest: MOST (Market Movers)");
      expect(result.error.message).toContain("no argument: MOST; tickers: QQ");
    }
    expect(createdFromTemplate).toHaveLength(0);
  });

  test("view.create gives the source its own usage error, or an option's allowed values, and opens nothing", async () => {
    const { controller, createdFromTemplate } = createRegistryHarness();
    const create = (source: object) => controller.handle({ type: "call", operation: "view.create", input: { spec: { source, projection: {} } } });

    const noArgument = await create({ pane: "QQ" });
    expect(noArgument.ok).toBe(false);
    if (!noArgument.ok) expect(noArgument.error.message).toContain("Usage: gloom fn QQ <symbol>");

    const badOption = await create({ pane: "MOST", options: { list: "stale" } });
    expect(badOption.ok).toBe(false);
    if (!badOption.ok) expect(badOption.error.message).toContain("Use one of: gainers, losers.");
    expect(createdFromTemplate).toHaveLength(0);
  });

  test("a list argument reaches the function as the words typed after its code", async () => {
    const { controller, createdFromTemplate, viewLoads } = createRegistryHarness();
    const result = await controller.handle({
      type: "call",
      operation: "view.create",
      input: { spec: { source: { pane: "QQ", argument: ["CME", "AAPL"] }, projection: {} } },
    });
    expect(result.ok).toBe(true);
    expect(viewLoads).toEqual([{ source: "QQ", symbols: ["CME", "AAPL"], options: {} }]);
    const options = createdFromTemplate[0]?.options as { values: { spec: string } };
    expect(JSON.parse(options.values.spec).source.argument).toBe("CME AAPL");
  });

  test("view.update rewrites the spec of an existing custom view only", async () => {
    const { controller, getState } = createRegistryHarness({ withCustomView: true });
    const result = await controller.handle({
      type: "call",
      operation: "view.update",
      input: { paneId: "custom-view:test", spec: { ...spec, projection: { limit: 5 } }, name: "Five movers" },
    });
    expect(result.ok).toBe(true);
    const instance = getState().config.layout.instances.find((entry) => entry.instanceId === "custom-view:test");
    expect(instance?.title).toBe("Five movers");
    expect(JSON.parse(String(instance?.settings?.spec))).toMatchObject({ projection: { limit: 5 } });

    const notAView = await controller.handle({
      type: "call",
      operation: "view.update",
      input: { paneId: getState().config.layout.instances[0]!.instanceId, spec },
    });
    expect(notAView.ok).toBe(false);
    if (!notAView.ok) expect(notAView.error.message).toContain("not a custom view");
  });

  test("view.create and view.update refuse keys the source's rows never carry and name the keys they do", async () => {
    const { controller, createdFromTemplate, getState } = createRegistryHarness({ withCustomView: true });
    const asked = {
      source: { pane: "MOST" },
      projection: {
        columns: ["symbol", { key: "change1d", label: "1D" }, "low30d"],
        filters: [{ key: "venue", op: "eq", value: "kalshi" }],
        sort: { by: "change", direction: "desc" },
      },
    };
    const created = await controller.handle({ type: "call", operation: "view.create", input: { spec: asked } });
    expect(created.ok).toBe(false);
    if (!created.ok) {
      expect(created.error.message).toBe(
        "No view was created. Not in the Market Movers rows: columns change1d, low30d; filter key venue. "
          + "Its rows carry: symbol, change. Use only those keys, and say which of the asked-for columns this source does not have.",
      );
    }
    expect(createdFromTemplate).toHaveLength(0);

    // Keys the rows carry pass; a filter that drops every loaded row opens with a warning.
    const empty = await controller.handle({
      type: "call",
      operation: "view.create",
      input: { spec: { source: { pane: "MOST" }, projection: { columns: ["symbol"], filters: [{ key: "change", op: "lt", value: 0 }] } } },
    });
    expect(empty.ok && (empty.data as { warnings?: string[] }).warnings).toEqual([
      "The one row the source loaded does not pass the view's filters, so the view shows no rows.",
    ]);
    expect(createdFromTemplate).toHaveLength(1);

    const view = () => getState().config.layout.instances.find((entry) => entry.instanceId === "custom-view:test");
    const before = view()?.settings?.spec;
    const updated = await controller.handle({
      type: "call",
      operation: "view.update",
      input: { paneId: "custom-view:test", spec: { source: { pane: "MOST" }, projection: { sort: { by: "lastTrade", direction: "desc" } } }, name: "Broken" },
    });
    expect(updated.ok).toBe(false);
    if (!updated.ok) expect(updated.error.message).toStartWith("The view was left as it was. Not in the Market Movers rows: sort key lastTrade. Its rows carry: symbol, change.");
    expect(view()?.settings?.spec).toBe(before);
    expect(view()?.title).toBeUndefined();
  });

  test("view.update with a source that cannot load leaves the working spec as it was", async () => {
    const { controller, getState } = createRegistryHarness({ withCustomView: true });
    const before = getState().config.layout.instances.find((entry) => entry.instanceId === "custom-view:test")?.settings?.spec;
    const result = await controller.handle({
      type: "call",
      operation: "view.update",
      input: { paneId: "custom-view:test", spec: { source: { pane: "market_screener" }, projection: {} }, name: "Broken" },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain('Unknown source "market_screener"');
    const after = getState().config.layout.instances.find((entry) => entry.instanceId === "custom-view:test");
    expect(after?.settings?.spec).toBe(before);
    expect(after?.title).toBeUndefined();
  });
});

// `fn DES OPTU --statement leverage` on an empty profile: DES opened on Revenue while the statements loaded, then on
// Statements, and kept Revenue mounted behind it. The capture printed Revenue's headers and its Pro preview notice
// over the Leverage rows.
const REVENUE_COLUMNS = [
  { id: "label", label: "Product" },
  { id: "trend", label: "Q4 2023 – Q3 2026" },
  { id: "revenue", label: "Q3 2026" },
  { id: "ttm", label: "TTM" },
  { id: "share", label: "% Total" },
  { id: "yoy", label: "YoY" },
];
const LEVERAGE_COLUMNS = [
  { id: "label", label: "Ratio" },
  { id: "p0", label: "TTM Q3 FY26" },
  { id: "p1", label: "FY2025" },
  { id: "p2", label: "FY2024" },
  { id: "p3", label: "FY2023" },
  { id: "p4", label: "FY2022" },
];

function hiddenTabTable(columns: typeof REVENUE_COLUMNS, hidden = false): RemoteUiNodeRegistration {
  return { role: "table", label: "Data table", hidden, getMetadata: () => ({ columns, rowCount: 4 }) };
}

test("a rendered view reads the tab on screen, not one kept mounted behind it", () => {
  const registry = createRemoteUiRegistry();
  // Revenue registered first, as it mounted first.
  registry.register("ui:revenue-notice", {
    role: "report-notice",
    label: "Revenue preview",
    hidden: true,
    getMetadata: () => ({ text: "Preview: 5 rows held back (Gloom Pro).", key: "lockedRows", value: 5 }),
  });
  registry.register("ui:revenue-table", hiddenTabTable(REVENUE_COLUMNS, true));
  registry.register("ui:leverage-table", hiddenTabTable(LEVERAGE_COLUMNS));

  const tree = registry.snapshot();
  expect(tree.map((node) => node.id)).toEqual(["ui:leverage-table"]);
  expect(registry.snapshotRole?.("report-notice")).toEqual([]);
  expect(registry.detail("ui:revenue-table")).toBeNull();

  // Even with the hidden table in the tree, the drawn table reads its own node, never the one at its index.
  const everyTable = [
    { id: "ui:revenue-table", metadata: { columns: REVENUE_COLUMNS } },
    { id: "ui:leverage-table", metadata: { columns: LEVERAGE_COLUMNS } },
  ];
  expect(semanticTableFor("ui:leverage-table", 0, everyTable)?.metadata.columns.map((column) => column.label))
    .toEqual(["Ratio", "TTM Q3 FY26", "FY2025", "FY2024", "FY2023", "FY2022"]);
  // A drawn table whose node is not in the tree reads its own headers.
  expect(semanticTableFor("ui:gone", 0, everyTable)).toBeNull();
});

test("a rendered view reads a company's name as it is, without the initial its logo tile shows", () => {
  // The desktop and web host, down to what a logo tile is made of.
  const ui = { kind: "desktop-web", capabilities: { nativePaneChrome: true }, Box: WebBox, Text: WebText, ImageSurface: WebImageSurface } as unknown as UiHost;
  const drawn = (tile: ReactElement) => renderToStaticMarkup(createElement(UiHostProvider, { ui, renderer: {} as RendererHost }, tile));
  const name = "Apimeds Pharmaceuticals US, Inc.";
  // A name cell and a research header as drawn before the logo has loaded, and for a company with none: the tile shows the initial.
  const page = new Window().document;
  page.body.innerHTML = `
    <div data-gloom-role="data-table-row" data-gloom-row-key="APUS:XASE">
      <div data-gloom-role="data-table-cell">
        <span aria-hidden="true" data-gloom-role="data-table-leading">${drawn(createElement(CompanyLogoMark, { symbol: "APUS", name }))}</span>
        <span>${name}</span>
      </div>
    </div>
    <header>${drawn(createElement(CompanyLogo, { symbol: "APUS", name }))}</header>`;

  // As text, the letter was read as the start of the name (`A Apimeds Pharmaceuticals US, Inc.`), and a replay built from such a capture drew it twice.
  const { rows } = readRenderedTableRows(page.body as unknown as Element, 0, [{ id: "name", label: "NAME" }], () => true);
  expect(rows.map((row) => row.cells.map((cell) => cell.text))).toEqual([[name]]);
  expect(page.querySelector("header")?.textContent?.trim()).toBe("");
  // Both tiles did draw their initial: it is generated content, in none of the page's text.
  expect(Array.from(page.querySelectorAll('[data-gloom-role="logo-initial"]'), (letter) => letter.getAttribute("data-gloom-initial"))).toEqual(["A", "A"]);
});
