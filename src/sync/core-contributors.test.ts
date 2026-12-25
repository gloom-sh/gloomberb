import { getPortfolioPositionMetrics } from "../portfolio/position-metrics";
import { sanitizePortfolio } from "./sanitize";
import { hydrateTickerMetadata } from "../tickers/metadata";
import { mergePulledTicker } from "./ticker-merge";
import { sanitizeTickerMetadata } from "./ticker-payload";
import { knownBrokerHoldings } from "../brokers/broker-portfolio-sync";
import { describe, expect, spyOn, test } from "bun:test";
import { firstRunWatchlist } from "../components/onboarding/first-run-workspace";
import { createInitialState } from "../core/state/app/state";
import { MarketDataCoordinator, setSharedMarketDataCoordinator } from "../market-data/coordinator";
import { createTestDataProvider } from "../test-support/data-provider";
import { createDefaultConfig, createPaneInstance, type AppConfig, type BrokerExcludedAccount, type BrokerInstanceConfig, type TelemetryConfig } from "../types/config";
import { removePane, removeUnavailablePaneTypes, restoreHiddenPanes } from "../layout/pane-manager";
import type { PricePoint } from "../types/financials";
import type { TickerPosition, TickerRecord } from "../types/ticker";
import { mergeSavedSuffixedListings, mergeSuffixedListings } from "../portfolio/suffixed-listings";
import { normalizeConfigForSave, normalizeLoadedConfig } from "../data/config/store/normalize";
import { clearPortfolioCash, createManualWatchlist, setPortfolioCash } from "../portfolio/mutations";
import { addWatchlistFormulas, removeWatchlistFormulas } from "../portfolio/watchlist-formulas";
import { portfolioCashBalances } from "../portfolio/cash-balances";
import {
  __syncContributorInternalsForTests,
  coreCollectionsSyncContributor,
  coreConfigSyncContributor,
  portfolioSymbolWeightsSyncContributor,
} from "./core-contributors";
import { localOnlyScope, publicTickers } from "./local-only";
import { setSyncedProfileAnalytics } from "./profile-analytics";
import { captureConfigSaves } from "../test-support/config-store";
import { createTestTicker } from "../test-support/ticker";
import { createTestFinancials } from "../test-support/data-provider";
import { runTickerWrite } from "../data/ticker-writes";
import { flushPendingPersistence } from "../state/persist-scheduler";
import * as configStore from "../data/config/store";
import type { TeamCollection } from "../api-client";
import { reconcileConfigCollections } from "../team/collections";

describe("core sync contributors", () => {
  const configSaves = captureConfigSaves();

  function priceHistoryFromReturns(returns: number[]): PricePoint[] {
    let close = 100;
    return [
      { date: new Date("2026-06-01T20:00:00.000Z"), close },
      ...returns.map((value, index) => {
        close *= 1 + value;
        return {
          date: new Date(Date.UTC(2026, 5, index + 2, 20)),
          close,
        };
      }),
    ];
  }

  test("redacts local paths and credential-like config keys", async () => {
    const config = createDefaultConfig("/Users/ada/private-data");
    config.brokerInstances = [{
      id: "broker-1",
      brokerType: "demo",
      label: "Demo Broker",
      config: {
        apiKey: "secret-api-key",
        password: "secret-password",
      },
    }];
    config.pluginConfig = {
      "demo-plugin": {
        theme: "dark",
        token: "secret-token",
        downloadPath: "/Users/ada/private-downloads",
      },
      // UiPath's symbol reads as a secret's name too. What is kept by symbol goes out for it, and nothing else does.
      "ticker-research": {
        apiKey: "secret-research-key",
        priceLevels: { "PATH:NYSE": [{ id: "level", price: 12, color: "#f5a524", token: "secret-level-token" }], privateKey: "secret-level" },
      },
    };
    config.portfolios = [{ id: "main", name: "Main", currency: "USD", targetWeights: { PATH: 5, password: "secret-weight" as unknown as number } }];

    const state = createInitialState(config);
    const payload = await coreConfigSyncContributor.collect({ state });
    const serialized = JSON.stringify(payload);

    expect(serialized).not.toContain("/Users/ada/private-data");
    expect(serialized).not.toContain("/Users/ada/private-downloads");
    expect(serialized).not.toContain("secret-");
    expect(serialized).toContain("Demo Broker");
    expect(payload).toMatchObject({
      portfolioSymbolWeights: [{ id: "main", targets: [{ symbol: "PATH", weight: 5 }] }],
      pluginConfig: { "ticker-research": { priceLevelsByListing: [{ listing: "PATH:NYSE", levels: [{ id: "level", price: 12, color: "#f5a524" }] }] } },
    });
  });

  // The pushed payload drops every token, so applying a pull as-is deleted
  // them here: an alert added on the laptop logged every plugin out on the
  // desktop, and Gloom Social asked for its token again.
  test("a pulled plugin config keeps this device's tokens and paths", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-sync-secrets-test");
    config.pluginConfig = {
      "gloom-social": { apiUrl: "https://social.gloom.sh", token: "local-token" },
      "byok-ai": { apiKey: "local-key", accounts: { main: { model: "a", refreshToken: "local-refresh" } } },
      notes: { notesDirectory: "/Users/ada/notes" },
      alerts: { alerts: "[]" },
    };
    const lastSynced = await coreConfigSyncContributor.collect({ state: createInitialState(config) });

    const elsewhere = createDefaultConfig("/tmp/gloomberb-sync-secrets-elsewhere");
    elsewhere.pluginConfig = {
      "gloom-social": { apiUrl: "https://social.gloom.sh" },
      "byok-ai": { accounts: { main: { model: "b" } } },
      alerts: { alerts: "[{\"id\":\"a1\"}]" },
    };
    const pulled = await coreConfigSyncContributor.collect({ state: createInitialState(elsewhere) });

    const merged = __syncContributorInternalsForTests.mergeConfigPayload(config, pulled, config, lastSynced);

    expect(merged?.pluginConfig).toEqual({
      "gloom-social": { apiUrl: "https://social.gloom.sh", token: "local-token" },
      "byok-ai": { apiKey: "local-key", accounts: { main: { model: "b", refreshToken: "local-refresh" } } },
      notes: { notesDirectory: "/Users/ada/notes" },
      alerts: { alerts: "[{\"id\":\"a1\"}]" },
    });
  });

  test("normalizes legacy built-in ownership in pulled config", () => {
    const config = createDefaultConfig("/tmp/gloomberb-sync-test");
    const layouts = config.layouts.map((savedLayout) => savedLayout);

    const merged = __syncContributorInternalsForTests.mergeConfigPayload(config, {
      disabledPlugins: ["analytics", "kelly-sizer", "changelog"],
      pluginConfig: {
        analytics: { metric: "beta", shared: "legacy" },
        portfolio: { shared: "canonical" },
        help: { section: "shortcuts" },
      },
      layout: config.layout,
      layouts,
      activeLayoutIndex: config.activeLayoutIndex,
    });

    expect(merged?.disabledPlugins).toEqual(["portfolio"]);
    expect(merged?.pluginConfig).toEqual({
      portfolio: { metric: "beta", shared: "canonical" },
      application: { section: "shortcuts" },
    });
  });

  // Two signed-in clients used to hand each other their view on every poll:
  // the pull replaced live pane state with the other device's, the apply
  // pushed this device's back, and an open detail or a scrolled tab strip
  // reset every few seconds.
  test("a pulled layout keeps this device's session state", () => {
    const config = createDefaultConfig("/tmp/gloomberb-sync-session-state-test");
    const localPaneState = { "jobs:home": { pluginState: { jobs: { "jobs:open": "NVDA" } } } };
    config.layouts = [{
      ...config.layouts[0]!,
      paneState: localPaneState,
      focusedPaneId: "jobs:home",
    }];
    const remoteLayout = {
      ...config.layout,
      instances: [...config.layout.instances, {
        instanceId: "help:remote",
        paneId: "help",
        binding: { kind: "none" as const },
      }],
    };

    const merged = __syncContributorInternalsForTests.mergeConfigPayload(config, {
      layout: remoteLayout,
      layouts: [{
        ...config.layouts[0]!,
        layout: remoteLayout,
        paneState: { "jobs:home": { pluginState: { jobs: { "jobs:open": null } } } },
        focusedPaneId: "help:remote",
      }],
      activeLayoutIndex: 0,
    });

    expect(merged?.layout).toEqual(remoteLayout);
    expect(merged?.layouts[0]?.layout).toEqual(remoteLayout);
    expect(merged?.layouts[0]?.paneState).toBe(localPaneState);
    expect(merged?.layouts[0]?.focusedPaneId).toBe("jobs:home");
  });

  test("the synced config payload carries no session state", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-sync-session-payload-test");
    config.layouts = [{
      ...config.layouts[0]!,
      paneState: { "jobs:home": { cursorSymbol: "NVDA", pluginState: { jobs: { "jobs:open": "NVDA" } } } },
      focusedPaneId: "jobs:home",
      activePanel: "right",
    }];

    const payload = await coreConfigSyncContributor.collect({
      state: createInitialState(config),
    }) as any;

    expect(payload.layouts[0].layout).toBeDefined();
    expect(payload.layouts[0]).not.toHaveProperty("paneState");
    expect(payload.layouts[0]).not.toHaveProperty("focusedPaneId");
    expect(payload.layouts[0]).not.toHaveProperty("activePanel");
    expect(JSON.stringify(payload)).not.toContain("jobs:open");
  });

  test("emits legacy aliases for mixed-version config sync", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-sync-test");
    config.disabledPlugins = ["portfolio"];
    config.pluginConfig = {
      portfolio: { "commonAssumptions:v1": { kellyFraction: 0.5 } },
    };

    const payload = await coreConfigSyncContributor.collect({
      state: createInitialState(config),
    }) as any;

    expect(payload.disabledPlugins).toEqual([
      "portfolio",
      "portfolio-list",
      "analytics",
      "kelly-sizer",
    ]);
    for (const pluginId of ["portfolio", "portfolio-list", "analytics", "kelly-sizer"]) {
      expect(payload.pluginConfig[pluginId]).toEqual(config.pluginConfig.portfolio);
    }
  });

  test("Macro round-trips through sync with apps from before it was split", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-sync-group-test");
    const pull = (disabledPlugins: string[]) => (
      __syncContributorInternalsForTests.mergeConfigPayload(config, { disabledPlugins })?.disabledPlugins
    );
    const push = async (disabledPlugins: string[]) => (
      (await coreConfigSyncContributor.collect({ state: createInitialState({ ...config, disabledPlugins }) }) as any).disabledPlugins
    );
    const all = ["rates-macro", "credit", "earnings"];

    // An older app turns Macro off, under its own id or the one TV had inside it.
    expect(pull(["macro"])).toEqual(all);
    expect(pull(["macro-tv"])).toEqual(all);
    // A module that was once a plugin of its own stays with the successor holding it.
    expect(pull(["earnings-calendar"])).toEqual(["earnings"]);
    // Turning Macro off there over one successor already off here.
    expect(pull(["credit", "macro"])).toEqual(["credit", "rates-macro", "earnings"]);

    // All three off goes out as the one id the older app knows; fewer go out as themselves.
    expect(await push(all)).toEqual(["macro"]);
    expect(await push(["credit"])).toEqual(["credit"]);
    expect(await push(["credit", "earnings"])).toEqual(["credit", "earnings"]);
    // So turning Macro back on there drops `macro`, and all three come back.
    expect(pull((await push(all)).filter((pluginId: string) => pluginId !== "macro"))).toEqual([]);
  });

  test("Ticker Research round-trips through sync with apps from before it was split", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-sync-ticker-research-test");
    const pull = (disabledPlugins: string[]) => (
      __syncContributorInternalsForTests.mergeConfigPayload(config, { disabledPlugins })?.disabledPlugins
    );
    const push = async (disabledPlugins: string[]) => (
      (await coreConfigSyncContributor.collect({ state: createInitialState({ ...config, disabledPlugins }) }) as any).disabledPlugins
    );
    const all = ["ticker-core", "options-volatility", "ownership", "filings", "alt-data", "quant", "credit", "earnings"];
    const allButCredit = all.filter((pluginId) => pluginId !== "credit");

    // An older app turns Ticker Research off, or one of the modules it once had as plugins.
    expect(pull(["ticker-research"])).toEqual(all);
    expect(pull(["options", "holders", "sec"])).toEqual(["options-volatility", "ownership", "filings"]);
    expect(pull(["macro", "ticker-research"])).toEqual(["rates-macro", "credit", "earnings", ...all.slice(0, 6)]);
    expect(await push(all)).toEqual(["ticker-research"]);
    expect(await push(["ownership"])).toEqual(["ownership"]);
    // Credit & Bonds turned back on: the older app sees Ticker Research on, the rest stay off here.
    expect(await push(allButCredit)).toEqual(allButCredit);
    expect(pull(await push(allButCredit))).toEqual(allButCredit);
    // And turning Ticker Research back on there brings all eight back.
    expect(pull((await push([...all, "news"])).filter((pluginId: string) => pluginId !== "ticker-research"))).toEqual(["news"]);
  });

  test("Market Overview round-trips through sync with apps from before it was split", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-sync-market-overview-test");
    const pull = (disabledPlugins: string[]) => (
      __syncContributorInternalsForTests.mergeConfigPayload(config, { disabledPlugins })?.disabledPlugins
    );
    const push = async (disabledPlugins: string[]) => (
      (await coreConfigSyncContributor.collect({ state: createInitialState({ ...config, disabledPlugins }) }) as any).disabledPlugins
    );
    const all = ["global-markets", "screeners", "futures-commodities", "crypto", "alt-data", "quant"];

    expect(pull(["market-overview"])).toEqual(all);
    expect(pull(["world-indices", "market-movers"])).toEqual(["global-markets", "screeners"]);
    expect(pull(["quant", "market-overview"])).toEqual(["quant", ...all.slice(0, 5)]);
    expect(await push(all)).toEqual(["market-overview"]);
    expect(await push(["global-markets"])).toEqual(["global-markets"]);
    expect(pull((await push([...all, "news"])).filter((pluginId: string) => pluginId !== "market-overview"))).toEqual(["news"]);
  });

  test("plugins a pull switches off and back on keep their panes through a local edit in between", async () => {
    const hiddenTypes = new Set(["cds", "econ"]);
    const config = createDefaultConfig("/tmp/gloomberb-sync-plugin-panes-test");
    config.layout = {
      dockRoot: {
        kind: "split",
        axis: "horizontal",
        ratio: 0.4,
        first: { kind: "split", axis: "vertical", ratio: 0.6, first: { kind: "pane", instanceId: "list" }, second: { kind: "pane", instanceId: "cds" } },
        second: { kind: "pane", instanceId: "des" },
      },
      instances: [
        createPaneInstance("portfolio-list", { instanceId: "list" }),
        createPaneInstance("cds", { instanceId: "cds", binding: { kind: "fixed", symbol: "F" } }),
        createPaneInstance("ticker-detail", { instanceId: "des", binding: { kind: "fixed", symbol: "AAPL" } }),
        createPaneInstance("econ", { instanceId: "eco" }),
      ],
      floating: [{ instanceId: "eco", x: 40, y: 5, width: 50, height: 18, zIndex: 51 }],
      detached: [],
    };
    config.layouts = [{ name: "Main", layout: config.layout }];
    const local = createInitialState(config).config;
    // The other device sends its whole config: the same layout, with plugins switched.
    const pullFrom = async (remote: typeof local, disabledPlugins: string[]) => (
      __syncContributorInternalsForTests.mergeConfigPayload(
        remote,
        await coreConfigSyncContributor.collect({ state: createInitialState({ ...remote, disabledPlugins }) }),
      )!
    );

    const off = await pullFrom(local, ["credit", "rates-macro"]);
    expect(off.disabledPlugins).toEqual(["credit", "rates-macro"]);
    expect(off.layout).toEqual(local.layout);

    // Closing a pane here saves the layout the shell shows, with the hidden panes put back.
    const shown = removeUnavailablePaneTypes(off.layout, () => true, { disabledPaneIds: hiddenTypes });
    const edited = {
      ...off,
      layout: restoreHiddenPanes(off.layout, removePane(shown, "des"), (instance) => hiddenTypes.has(instance.paneId)),
    };

    const on = await pullFrom(edited, []);
    expect(on.disabledPlugins).toEqual([]);
    expect(on.layout.instances.map((instance) => instance.instanceId)).toEqual(["list", "cds", "eco"]);
    expect(on.layout.dockRoot).toMatchObject({ axis: "vertical", ratio: 0.6, first: { instanceId: "list" }, second: { instanceId: "cds" } });
    expect(on.layout.floating).toEqual(local.layout.floating);
  });

  test("the tab a stack shows is this device's, as stacking order is: switching tabs is no workspace edit", () => {
    const pane = (instanceId: string) => ({ kind: "pane" as const, instanceId });
    const stack = (active: string) => ({ kind: "split" as const, axis: "horizontal" as const, ratio: 0.5, first: pane("a"), second: pane("b"), tabs: { active } });
    const payload = (dockRoot: unknown) => {
      const layout = { dockRoot, instances: [], floating: [], detached: [] };
      return { layout, layouts: [{ name: "Main", layout }], activeLayoutIndex: 0 };
    };
    const { layoutIntent } = __syncContributorInternalsForTests;
    expect(layoutIntent(payload(stack("b")))).toBe(layoutIntent(payload(stack("a"))));
    // Unstacking the two is an edit.
    const { tabs: _tabs, ...split } = stack("a");
    expect(layoutIntent(payload(split))).not.toBe(layoutIntent(payload(stack("a"))));
  });

  test("preserves local broker identity when applying sanitized portfolios", () => {
    const config = createDefaultConfig("/tmp/gloomberb-sync-broker-identity-test");
    config.portfolios = [{
      id: "broker:demo-live:ACCOUNT-1",
      name: "Primary",
      currency: "USD",
      brokerId: "demo",
      brokerInstanceId: "demo-live",
      brokerAccountId: "ACCOUNT-1",
      lastSyncedAt: 100,
    }];

    const collected = __syncContributorInternalsForTests.collectCoreConfigPayload(config) as {
      portfolios: Array<Record<string, unknown>>;
    };
    expect(collected.portfolios[0]).not.toHaveProperty("brokerInstanceId");
    expect(collected.portfolios[0]).not.toHaveProperty("brokerAccountId");

    const merged = __syncContributorInternalsForTests.mergeConfigPayload(config, {
      portfolios: [{
        id: "broker:demo-live:ACCOUNT-1",
        name: "Primary",
        currency: "USD",
        brokerId: "demo",
        lastSyncedAt: 200,
      }],
    });

    expect(merged?.portfolios).toEqual([{
      id: "broker:demo-live:ACCOUNT-1",
      name: "Primary",
      currency: "USD",
      brokerId: "demo",
      brokerInstanceId: "demo-live",
      brokerAccountId: "ACCOUNT-1",
      lastSyncedAt: 200,
    }]);
  });

  // Cash and targets are entered on one device; a pull that dropped them
  // erased them on every other device.
  test("an exchange alias on a sync pull keeps the listing currency independently of the lot", () => {
    const local = hydrateTickerMetadata({
      ticker: "80700", exchange: "HKEX", currency: "CNY", portfolios: ["main"],
      positions: [{ portfolio: "main", shares: 8, currency: "USD", broker: "manual" }],
    });
    const baseline = sanitizeTickerMetadata(local);
    const merge = { brokerPortfolios: new Map(), known: knownBrokerHoldings(), localOnly: null,
      lastSyncedTickers: new Map([[local.ticker, baseline]]) };
    for (const exchange of ["XHKG", "SEHK", "NYSE"]) {
      const pulled = { ...baseline, exchange, currency: "" };
      const first = mergePulledTicker({ metadata: local }, pulled, merge);
      const again = mergePulledTicker(first, pulled, merge);
      for (const record of [first, again]) {
        expect(record.metadata.currency).toBe(exchange === "NYSE" ? "" : "CNY");
        expect(record.metadata.positions[0]?.currency).toBe("USD");
      }
    }
  });

  test("a legacy sync copy cannot erase a known listing currency or supply one across venues", () => {
    const legacy = { metadata: hydrateTickerMetadata({ ticker: "SAP", exchange: "XETRA", watchlists: ["main"] }) };
    const saved = sanitizeTickerMetadata(legacy.metadata);
    expect(saved.currency).toBe("");
    const merge = { brokerPortfolios: new Map(), known: knownBrokerHoldings(), localOnly: null, lastSyncedTickers: null };
    const known = { ...saved, currency: "EUR" };
    expect(mergePulledTicker({ metadata: known }, saved, merge).metadata.currency).toBe("EUR");
    expect(mergePulledTicker(legacy, known, { ...merge, lastSyncedTickers: new Map() }).metadata.currency).toBe("EUR");
    expect(mergePulledTicker({ metadata: known }, { ...saved, exchange: "NYSE" }, merge).metadata.currency).toBe("");
    const moved = { ticker: "SAP", exchange: "NYSE" };
    expect(mergePulledTicker({ metadata: known }, moved, merge).metadata).toMatchObject({ exchange: "NYSE", currency: "" });
    expect(mergePulledTicker({ metadata: known }, moved, { ...merge, lastSyncedTickers: new Map() }).metadata)
      .toMatchObject({ exchange: "XETRA", currency: "EUR" });
    expect(mergePulledTicker(undefined, saved, merge).metadata.currency).toBe("");
  });

  test("a pulled portfolio keeps its cash and target weights", async () => {
    const elsewhere = createDefaultConfig("/tmp/gloomberb-sync-cash-elsewhere");
    elsewhere.portfolios = [{ id: "main", name: "Main", currency: "USD", cash: { amount: 25_000, currency: "EUR" }, targetWeights: { VTI: 70, CASH: 30 } }];
    const pushed = await coreConfigSyncContributor.collect({ state: createInitialState(elsewhere) });

    const config = createDefaultConfig("/tmp/gloomberb-sync-cash-here");
    config.portfolios = [{ id: "main", name: "Main", currency: "USD" }];
    const merged = __syncContributorInternalsForTests.mergeConfigPayload(config, pushed);

    expect(merged?.portfolios).toEqual(elsewhere.portfolios);
  });

  test("an older device can update lists and reorder tabs without losing who named them", () => {
    const { collectCoreConfigPayload, mergeConfigPayload } = __syncContributorInternalsForTests;
    const config = createDefaultConfig("/tmp/gloomberb-sync");
    config.watchlists = [createManualWatchlist("Watchlist")];
    config.layouts[1] = { ...config.layouts[1]!, id: "personal", nameIsDefault: false };
    const pushed = collectCoreConfigPayload(config) as Pick<AppConfig, "watchlists" | "layouts">;
    expect(pushed.watchlists[0]?.nameIsDefault).toBe(false);
    expect(pushed.layouts.map((layout) => layout.nameIsDefault)).toEqual([true, false, true]);

    const { nameIsDefault: _marker, ...manual } = pushed.watchlists[0]!;
    const [home, monitor, macro] = pushed.layouts.map(({ nameIsDefault: _flag, ...layout }) => layout);
    const older = {
      ...pushed,
      watchlists: [manual, manual, { id: "ideas", name: "Ideas" }],
      layouts: [home, macro, monitor],
      activeLayoutIndex: 0,
    };
    const merged = mergeConfigPayload(config, older, config, pushed)!;
    const saved = JSON.parse(JSON.stringify(normalizeConfigForSave(merged)));
    const reloaded = normalizeLoadedConfig(saved, config.dataDir).config;
    expect(reloaded.watchlists).toEqual([config.watchlists[0]!, { id: "ideas", name: "Ideas" }]);
    expect(firstRunWatchlist(reloaded, new Map()).watchlistId).not.toBe("watchlist");
    expect(reloaded.layouts.map(({ name, nameIsDefault }) => [name, nameIsDefault])).toEqual([
      ["Home", true], ["Macro", true], ["Monitor", false],
    ]);
  });

  test("a watchlist's groups reach the account's other devices whatever they are named, and a list without them pushes as before", async () => {
    const elsewhere = createDefaultConfig("/tmp/gloomberb-sync-groups-elsewhere");
    // Names and symbols that read like secrets: keyed by them, the push would drop them.
    elsewhere.watchlists = [
      { id: "growth", name: "Growth", groups: [{ name: "Private equity", symbols: ["PATH", "KKR"] }, { name: "Session", symbols: ["SPY"] }] },
      { id: "plain", name: "Plain" },
    ];
    const pushed = await coreConfigSyncContributor.collect({ state: createInitialState(elsewhere) }) as { watchlists: Array<Record<string, unknown>> };
    expect(Object.keys(pushed.watchlists[1]!)).toEqual(["id", "name"]);

    const config = createDefaultConfig("/tmp/gloomberb-sync-groups-here");
    config.watchlists = [{ id: "growth", name: "Growth" }, { id: "plain", name: "Plain" }];
    const merged = __syncContributorInternalsForTests.mergeConfigPayload(config, pushed);

    expect(merged?.watchlists).toEqual(elsewhere.watchlists);
  });

  test("a team list synced between devices stays one tab, and the copies an older build sent fold into it", () => {
    const { collectCoreConfigPayload, mergeConfigPayload } = __syncContributorInternalsForTests;
    const teamList = { id: "team:org-1:c1", name: "Listed GPs", teamId: "org-1" };
    const paper = { id: "team:org-1:p1", name: "Paper book", currency: "USD", teamId: "org-1" };
    const server: TeamCollection[] = [
      { id: "c1", teamId: "org-1", kind: "watchlist", name: "Listed GPs", currency: null, createdBy: "u1", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", itemCount: 5 },
      { id: "p1", teamId: "org-1", kind: "portfolio", name: "Paper book", currency: "USD", createdBy: "u1", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", itemCount: 1 },
    ];
    const refresh = (config: AppConfig) => reconcileConfigCollections(config, ["org-1"], server);
    let here = createDefaultConfig("/tmp/gloomberb-sync-team-here");
    here = refresh({ ...here, watchlists: [{ id: "watchlist", name: "Watchlist" }] });
    let there = createDefaultConfig("/tmp/gloomberb-sync-team-there");
    expect(collectCoreConfigPayload(here)).toMatchObject({ watchlists: [{ id: "watchlist", name: "Watchlist" }, teamList] });
    // Each round one device pushes, the other pulls it, refreshes its team lists and pushes back.
    for (let round = 0; round < 3; round += 1) {
      there = refresh(mergeConfigPayload(there, collectCoreConfigPayload(here))!);
      here = refresh(mergeConfigPayload(here, collectCoreConfigPayload(there))!);
    }
    for (const config of [here, there]) {
      expect(config.watchlists).toEqual([{ id: "watchlist", name: "Watchlist" }, teamList]);
      expect(config.portfolios.filter((portfolio) => portfolio.teamId)).toEqual([paper]);
    }
    // An older build pushed the list without its team, once per sync it went through.
    const copy = { id: teamList.id, name: teamList.name };
    const older = { ...collectCoreConfigPayload(there) as Record<string, unknown>,
      watchlists: [{ id: "watchlist", name: "Watchlist" }, copy, copy, copy, copy, copy, copy, copy],
      portfolios: [...here.portfolios.filter((portfolio) => !portfolio.teamId), { ...paper, teamId: undefined }, { ...paper, teamId: undefined }] };
    const pulled = mergeConfigPayload(here, older)!;
    expect(pulled.watchlists).toEqual([{ id: "watchlist", name: "Watchlist" }, teamList]);
    expect(refresh(pulled).watchlists).toEqual([{ id: "watchlist", name: "Watchlist" }, teamList]);
    expect(refresh(pulled).portfolios.filter((portfolio) => portfolio.id === paper.id)).toEqual([paper]);
  });

  test("an upgrade alone is not an edit: a newer pull applies over the last push of a build that dropped team ids", () => {
    const { collectCoreConfigPayload, mergeConfigPayload } = __syncContributorInternalsForTests;
    const mine = { id: "mine", name: "Mine" };
    const main = { id: "main", name: "Main", currency: "USD", cash: { amount: 100, currency: "USD" } };
    const teamList = { id: "team:org-1:c1", name: "Listed GPs" };
    const paper = { id: "team:org-1:p1", name: "Paper book", currency: "USD" };
    const base = createDefaultConfig("/tmp/gloomberb-sync-upgrade");
    // The older build's last push: the team's entries without their team, its list once per sync it went through.
    const older = collectCoreConfigPayload({ ...base, watchlists: [mine, teamList, teamList], portfolios: [main, paper] }) as Record<string, unknown>;
    // This device after the upgrade, untouched: the same lists as this build loads them.
    const device: AppConfig = {
      ...base,
      watchlists: [mine, { ...teamList, teamId: "org-1" }],
      portfolios: [main, { ...paper, teamId: "org-1" }],
    };
    // Another device added a list and changed the cash since.
    const newer = collectCoreConfigPayload({
      ...device,
      watchlists: [...device.watchlists, { id: "ideas", name: "Ideas" }],
      portfolios: [{ ...main, cash: { amount: 250, currency: "USD" } }, device.portfolios[1]!],
    });
    const pulled = mergeConfigPayload(device, newer, device, older)!;
    expect(pulled.watchlists).toEqual([mine, { ...teamList, teamId: "org-1" }, { id: "ideas", name: "Ideas" }]);
    expect(pulled.portfolios[0]).toEqual({ ...main, cash: { amount: 250, currency: "USD" } });

    // A real edit here since that push stays, next to what the pull brings.
    const edited: AppConfig = {
      ...device,
      watchlists: [...device.watchlists, { id: "local", name: "Local" }],
      portfolios: [{ ...main, cash: { amount: 120, currency: "USD" } }, device.portfolios[1]!],
    };
    const kept = mergeConfigPayload(edited, newer, edited, older)!;
    expect(kept.watchlists).toEqual([...pulled.watchlists, { id: "local", name: "Local" }]);
    expect(kept.portfolios).toEqual(edited.portfolios);
  });

  test("lists merge one by one: a change beats a deletion, a deletion beats no change, and one changed on both keeps each part", () => {
    const { collectCoreConfigPayload, mergeConfigPayload } = __syncContributorInternalsForTests;
    const base = createDefaultConfig("/tmp/gloomberb-sync-lists");
    const list = (id: string, more: Partial<AppConfig["watchlists"][number]> = {}) => ({ id, name: id, ...more });
    const merged = (mine: AppConfig["watchlists"], pulled: AppConfig["watchlists"], synced: AppConfig["watchlists"]) => {
      const local = { ...base, watchlists: mine };
      return mergeConfigPayload(
        local, collectCoreConfigPayload({ ...base, watchlists: pulled }), local, collectCoreConfigPayload({ ...base, watchlists: synced }),
      )!.watchlists;
    };
    const [a, b, c] = [list("a"), list("b"), list("c")];
    expect(merged([a, b], [b, c], [a, b, c])).toEqual([b]);
    expect(merged([a, list("b", { name: "mine" })], [a], [a, b])).toEqual([a, list("b", { name: "mine" })]);
    expect(merged([a], [a, list("b", { name: "theirs" })], [a, b])).toEqual([a, list("b", { name: "theirs" })]);
    // Renamed on both: this device's name, which its push carries to the other. Parts only one side changed are its.
    expect(merged(
      [list("a", { name: "mine", groups: [{ name: "Big", symbols: ["AAPL", "MSFT"] }] })],
      [list("a", { name: "theirs", groups: [{ name: "Small", symbols: ["TSLA"] }, { name: "Big", symbols: ["AAPL"] }] })],
      [list("a", { groups: [{ name: "Big", symbols: ["AAPL"] }] })],
    )).toEqual([list("a", { name: "mine", groups: [{ name: "Big", symbols: ["AAPL", "MSFT"] }, { name: "Small", symbols: ["TSLA"] }] })]);
    // The order is the cloud's, unless only this device changed it.
    expect(merged([b, a], [a, b, c], [a, b])).toEqual([b, a, c]);
    expect(merged([a, b, c], [b, a], [a, b])).toEqual([b, a, c]);
  });

  test("a pulled portfolio listed twice keeps the cash of every currency and the target of every symbol, and copies that disagree stay apart", () => {
    const { collectCoreConfigPayload, mergeConfigPayload } = __syncContributorInternalsForTests;
    const base = createDefaultConfig("/tmp/gloomberb-sync-portfolio-copies");
    const book = { id: "book", name: "Book", currency: "USD" };
    const twin = { id: "twin", name: "Twin", currency: "USD" };
    const payload = {
      ...collectCoreConfigPayload(base) as Record<string, unknown>,
      portfolios: [
        { ...book, cash: { amount: 100, currency: "USD" }, targetWeights: { AAPL: 50 } },
        { ...twin, cash: { amount: 100, currency: "USD" } },
        { ...book, cash: { amount: 500, currency: "HKD" }, targetWeights: { MSFT: 30 } },
        { ...twin, cash: { amount: 200, currency: "USD" } },
      ],
    };
    const pulled = mergeConfigPayload(base, payload)!;
    expect(pulled.portfolios).toEqual([
      { ...book, cash: { amount: 100, currency: "USD" }, otherCash: [{ amount: 500, currency: "HKD" }], targetWeights: { AAPL: 50, MSFT: 30 } },
      { ...twin, cash: { amount: 100, currency: "USD" } },
      { ...twin, cash: { amount: 200, currency: "USD" } },
    ]);
  });

  test("a pull from a build that sends no groups keeps the groups here, which go back out marked; one that sends them can remove them", async () => {
    const { collectCoreConfigPayload, collectCoreCollectionsPayload, mergeConfigPayload } = __syncContributorInternalsForTests;
    const groups = [{ name: "Energy", symbols: ["XOM", "CVX"] }];
    const config = createDefaultConfig("/tmp/gloomberb-sync-groups-older");
    config.watchlists = [{ id: "growth", name: "Growth", groups }, { id: "plain", name: "Plain" }];
    const lastSynced = collectCoreConfigPayload(config);

    // An older build's push: its lists carry no groups and the payload no marker. It renamed one.
    const older = { ...lastSynced as Record<string, unknown>, watchlists: [{ id: "growth", name: "Growth stocks" }, { id: "plain", name: "Plain" }] };
    delete older.watchlistsCarryGroups;
    const kept = mergeConfigPayload(config, older, config, lastSynced);
    expect(kept?.watchlists).toEqual([{ id: "growth", name: "Growth stocks", groups }, { id: "plain", name: "Plain" }]);
    const pushedBack = collectCoreConfigPayload(kept!) as Record<string, unknown>;
    expect(pushedBack).toMatchObject({ watchlistsCarryGroups: true, watchlists: [{ id: "growth", name: "Growth stocks", groups }, { id: "plain", name: "Plain" }] });
    expect(collectCoreCollectionsPayload(kept!, new Map(), new Map(), new Map(), {})).toMatchObject({ watchlistsCarryGroups: true, watchlists: pushedBack.watchlists });

    // A build that sends groups and sends none: the list's last group was removed there.
    const removed = mergeConfigPayload(config, { ...older, watchlistsCarryGroups: true }, config, lastSynced);
    expect(removed?.watchlists).toEqual([{ id: "growth", name: "Growth stocks" }, { id: "plain", name: "Plain" }]);
  });

  test("a watchlist's order merges whole, tickers one side added or removed do not undo the other's order or reset, and a payload that says nothing of it keeps it", () => {
    const { collectCoreConfigPayload, collectCoreCollectionsPayload, mergeConfigPayload } = __syncContributorInternalsForTests;
    const base = createDefaultConfig("/tmp/gloomberb-sync-order");
    // An id that reads as a secret's name is still a list's.
    const groups = [{ name: "Big", symbols: ["B", "A"] }];
    const withOrder = (order?: string[], id = "tokens") => ({ ...base, watchlists: [{ id, name: "Tokens", groups, ...(order ? { order } : {}) }] });
    const payloadOf = (order?: string[]) => collectCoreConfigPayload(withOrder(order)) as Record<string, unknown>;
    const merged = (mine: string[] | undefined, pulled: string[] | undefined, synced: string[] | undefined) => {
      const local = withOrder(mine);
      const next = mergeConfigPayload(local, payloadOf(pulled), local, payloadOf(synced))!.watchlists;
      expect(next).toEqual([{ id: "tokens", name: "Tokens", groups, ...(next[0]!.order ? { order: next[0]!.order } : {}) }]);
      return next[0]!.order;
    };
    const synced = ["A", "B", "C"];
    expect(merged(synced, ["C", "A", "B"], synced)).toEqual(["C", "A", "B"]);
    expect(merged(synced, undefined, synced)).toBeUndefined();
    expect(merged(undefined, ["B", "A"], undefined)).toEqual(["B", "A"]);
    // Both rearranged: this device's, which its push carries on. A reset gives way to an order made since.
    expect(merged(["B", "C", "A"], ["C", "A", "B"], synced)).toEqual(["B", "C", "A"]);
    expect(merged(undefined, ["C", "A", "B"], synced)).toEqual(["C", "A", "B"]);
    // Adding or removing a ticker arranges nothing.
    expect(merged(["A", "C", "D"], ["C", "B", "A", "E"], synced)).toEqual(["C", "A", "E", "D"]);
    expect(merged(["C", "B", "A"], ["A", "B", "C", "D"], synced)).toEqual(["C", "B", "A"]);
    expect(merged([...synced, "D"], undefined, synced)).toBeUndefined();
    expect(merged(undefined, [...synced, "D"], synced)).toBeUndefined();

    // A build before orders sends its lists marked for groups alone.
    const local = withOrder(["C", "A", "B"]);
    const older = payloadOf();
    delete older.watchlistOrders;
    expect(mergeConfigPayload(local, older, local, payloadOf(["C", "A", "B"]))?.watchlists).toEqual(local.watchlists);
    // A list deleted here stays deleted: that its order is missing there is no edit of the list.
    const without = { ...base, watchlists: [] };
    expect(mergeConfigPayload(without, older, without, payloadOf(synced))?.watchlists).toEqual([]);

    const sent = { watchlistOrders: [{ id: "tokens", order: ["C", "A", "B"] }] };
    expect(payloadOf(["C", "A", "B"])).toMatchObject(sent);
    expect(collectCoreCollectionsPayload(local, new Map(), new Map(), new Map(), {})).toMatchObject(sent);
    // On the lists themselves an older build would strip it, and push the difference back on every pull.
    expect((payloadOf(["C", "A", "B"]).watchlists as object[])[0]).not.toHaveProperty("order");
  });

  test("a watchlist's ratios and spreads outlive a push from a build without them, join from two devices, and stay removed", () => {
    const { collectCoreConfigPayload, collectCoreCollectionsPayload, mergeConfigPayload } = __syncContributorInternalsForTests;
    const ratio = (over: string, under: string) => ({ expression: `${over}/${under}`, legs: [{ symbol: over, exchange: "ARCA" }, { symbol: under, exchange: "ARCA" }] });
    // UiPath's symbol reads as a secret's name; its row travels like any other.
    const [path, hyg, iwm] = ["PATH:ARCA/SPY:ARCA", "HYG:ARCA/LQD:ARCA", "IWM:ARCA/SPY:ARCA"] as const;
    const empty = createDefaultConfig("/tmp/gloomberb-sync-formulas");
    empty.watchlists = [{ id: "macro", name: "Macro", groups: [{ name: "Breadth", symbols: [path, "SPY"] }] }];
    const synced = addWatchlistFormulas(empty, "macro", { [path]: ratio("PATH", "SPY") }, []);
    const lastSynced = collectCoreConfigPayload(synced) as Record<string, unknown>;
    const pull = (here: AppConfig, payload: unknown) => mergeConfigPayload(here, payload, here, lastSynced)!;
    const [macro] = synced.watchlists;

    const sent = { watchlistFormulas: [{ id: "macro", formulas: [{ key: path, ...ratio("PATH", "SPY") }] }] };
    expect(lastSynced).toMatchObject(sent);
    expect(collectCoreCollectionsPayload(synced, new Map(), new Map(), new Map(), {})).toMatchObject(sent);
    // On the lists themselves an older build would strip them, and push the difference back on every pull.
    expect((lastSynced.watchlists as object[])[0]).not.toHaveProperty("formulas");

    // An older build renamed the list and put AAPL in its group. It pushes what it knows, which says nothing of the rows.
    const older: Record<string, unknown> = { ...lastSynced, watchlists: [{ id: "macro", name: "Macro ideas", groups: [{ name: "Breadth", symbols: [path, "SPY", "AAPL"] }] }] };
    delete older.watchlistFormulas;
    expect(pull(synced, older).watchlists).toEqual([{ ...macro!, name: "Macro ideas", groups: [{ name: "Breadth", symbols: [path, "SPY", "AAPL"] }] }]);
    // A list deleted here stays deleted: that its rows are missing there is no edit of it. One added there since is.
    const deleted = { ...synced, watchlists: [] };
    expect(pull(deleted, { ...older, watchlists: lastSynced.watchlists }).watchlists).toEqual([]);

    // A row added on each of two devices: both have both, however the pulls fall.
    const here = addWatchlistFormulas(synced, "macro", { [hyg]: ratio("HYG", "LQD") }, []);
    const there = addWatchlistFormulas(synced, "macro", { [iwm]: ratio("IWM", "SPY") }, []);
    expect(pull(deleted, collectCoreConfigPayload(there)).watchlists).toEqual(there.watchlists);
    const all = { [path]: ratio("PATH", "SPY"), [hyg]: ratio("HYG", "LQD"), [iwm]: ratio("IWM", "SPY") };
    expect(pull(here, collectCoreConfigPayload(there)).watchlists[0]!.formulas).toEqual(all);
    expect(pull(there, collectCoreConfigPayload(here)).watchlists[0]!.formulas).toEqual(all);

    // Removed on one, it is not brought back by the other's edit, and goes from the group too. The last one leaves none.
    const removed = removeWatchlistFormulas(synced, "macro", [path]);
    const ungrouped = { id: "macro", name: "Macro", groups: [{ name: "Breadth", symbols: ["SPY"] }] };
    expect(pull(here, collectCoreConfigPayload(removed)).watchlists).toEqual([{ ...ungrouped, formulas: { [hyg]: ratio("HYG", "LQD") } }]);
    expect(pull(removed, collectCoreConfigPayload(there)).watchlists[0]!.formulas).toEqual({ [iwm]: ratio("IWM", "SPY") });
    expect(pull(synced, collectCoreConfigPayload(removed)).watchlists).toEqual([ungrouped]);

    // A team's list lives on the server, which keeps listings only.
    const team = { ...synced, watchlists: [{ id: "team:org-1:macro", name: "Desk", teamId: "org-1" }] };
    expect(() => addWatchlistFormulas(team, "team:org-1:macro", { [path]: ratio("PATH", "SPY") }, [])).toThrow("team watchlist");
  });

  test("cash in several currencies reaches the account's other devices, and a balance cleared on one is cleared on the others", async () => {
    const { collectCoreConfigPayload, collectCoreCollectionsPayload, mergeConfigPayload } = __syncContributorInternalsForTests;
    let elsewhere = createDefaultConfig("/tmp/gloomberb-sync-other-cash-elsewhere");
    elsewhere.portfolios = [{ id: "hk", name: "HK Book", currency: "USD" }];
    elsewhere = setPortfolioCash(elsewhere, "hk", { amount: 390_000, currency: "HKD" }).config;
    elsewhere = setPortfolioCash(elsewhere, "hk", { amount: 1_200, currency: "USD" }).config;
    const pushed = collectCoreConfigPayload(elsewhere) as Record<string, unknown>;
    // The first balance stays where a build before several currencies reads it, and only there.
    expect(pushed).toMatchObject({
      portfoliosCarryOtherCash: true,
      portfolios: [{ id: "hk", cash: { amount: 390_000, currency: "HKD" }, otherCash: [{ amount: 1_200, currency: "USD" }] }],
    });
    expect(collectCoreCollectionsPayload(elsewhere, new Map(), new Map(), new Map(), {}))
      .toMatchObject({ portfoliosCarryOtherCash: true, portfolios: pushed.portfolios });

    // A device holding the book from before, in one currency, takes both.
    const config = createDefaultConfig("/tmp/gloomberb-sync-other-cash-here");
    config.portfolios = [{ id: "hk", name: "HK Book", currency: "USD", cash: { amount: 390_000, currency: "HKD" } }];
    const merged = mergeConfigPayload(config, pushed, config, collectCoreConfigPayload(config))!;
    expect(merged.portfolios).toEqual(elsewhere.portfolios);
    expect(portfolioCashBalances(merged.portfolios[0])).toEqual([{ amount: 390_000, currency: "HKD" }, { amount: 1_200, currency: "USD" }]);

    // Cleared there, one currency and then the rest: the pull clears them here, and nothing brings them back.
    const lastSynced = collectCoreConfigPayload(merged);
    const oneCleared = clearPortfolioCash(elsewhere, "hk", "USD").config;
    const afterOne = mergeConfigPayload(merged, collectCoreConfigPayload(oneCleared), merged, lastSynced)!;
    expect(afterOne.portfolios[0]).toEqual({ id: "hk", name: "HK Book", currency: "USD", cash: { amount: 390_000, currency: "HKD" } });
    const allCleared = clearPortfolioCash(elsewhere, "hk").config;
    const afterAll = mergeConfigPayload(merged, collectCoreConfigPayload(allCleared), merged, lastSynced)!;
    expect(afterAll.portfolios[0]).toEqual({ id: "hk", name: "HK Book", currency: "USD" });
  });

  test("a pull from a build that sends no other currencies keeps them here, and a balance it set in one of them counts once", async () => {
    const { collectCoreConfigPayload, mergeConfigPayload } = __syncContributorInternalsForTests;
    const config = createDefaultConfig("/tmp/gloomberb-sync-other-cash-older");
    config.portfolios = [{
      id: "hk", name: "HK Book", currency: "USD",
      cash: { amount: 390_000, currency: "HKD" },
      otherCash: [{ amount: 1_200, currency: "USD" }, { amount: 250_000, currency: "TRY" }],
    }];
    const lastSynced = collectCoreConfigPayload(config) as Record<string, unknown>;
    // What an older build pushes: its portfolios carry `cash` alone, and the payload no marker.
    const olderPush = (portfolio: Record<string, unknown>) => {
      const payload: Record<string, unknown> = { ...lastSynced, portfolios: [portfolio] };
      delete payload.portfoliosCarryOtherCash;
      return payload;
    };
    const base = { id: "hk", name: "HK Book", currency: "USD" };

    // It renamed the book: the HKD it saw and the two balances it never did all stay, and go back out marked.
    const renamed = mergeConfigPayload(config, olderPush({ ...base, name: "Hong Kong", cash: { amount: 390_000, currency: "HKD" } }), config, lastSynced)!;
    expect(portfolioCashBalances(renamed.portfolios[0]).map((balance) => balance.currency)).toEqual(["HKD", "USD", "TRY"]);
    expect(collectCoreConfigPayload(renamed)).toMatchObject({ portfoliosCarryOtherCash: true, portfolios: [{ name: "Hong Kong", otherCash: config.portfolios[0]!.otherCash }] });

    // It set its one balance to $5,000, replacing the HKD as that build does: USD is $5,000 once, not $5,000 and $1,200.
    const replaced = mergeConfigPayload(config, olderPush({ ...base, cash: { amount: 5_000, currency: "USD" } }), config, lastSynced)!;
    expect(portfolioCashBalances(replaced.portfolios[0])).toEqual([{ amount: 5_000, currency: "USD" }, { amount: 250_000, currency: "TRY" }]);
    expect(replaced.portfolios[0]).toMatchObject({ cash: { amount: 5_000, currency: "USD" }, otherCash: [{ amount: 250_000, currency: "TRY" }] });

    // It cleared the cash it saw: the HKD goes, and the first balance left takes its place.
    const cleared = mergeConfigPayload(config, olderPush(base), config, lastSynced)!;
    expect(cleared.portfolios[0]).toEqual({ ...base, cash: { amount: 1_200, currency: "USD" }, otherCash: [{ amount: 250_000, currency: "TRY" }] });

    // A portfolio saved before several currencies needs no migration: it reads its one balance as before.
    const fresh = createDefaultConfig("/tmp/gloomberb-sync-other-cash-fresh");
    const legacy = olderPush({ ...base, cash: { amount: 390_000, currency: "HKD" } });
    expect(mergeConfigPayload(fresh, legacy)!.portfolios).toEqual([{ ...base, cash: { amount: 390_000, currency: "HKD" } }]);
  });

  test("does not reintroduce older unlinked broker portfolios from cloud", () => {
    const config = createDefaultConfig("/tmp/gloomberb-sync-broker-identity-test");
    config.portfolios = [
      {
        id: "main",
        name: "Main",
        currency: "USD",
      },
      {
        id: "broker:demo-live:ACCOUNT-1",
        name: "Primary",
        currency: "USD",
        brokerId: "demo",
        brokerInstanceId: "demo-live",
        brokerAccountId: "ACCOUNT-1",
        lastSyncedAt: 200,
      },
      {
        id: "broker:demo-live:ACCOUNT-2",
        name: "Secondary",
        currency: "USD",
        brokerId: "demo",
        brokerInstanceId: "demo-live",
        brokerAccountId: "ACCOUNT-2",
        lastSyncedAt: 200,
      },
    ];

    const merged = __syncContributorInternalsForTests.mergeConfigPayload(config, {
      portfolios: [
        { id: "main", name: "Main", currency: "USD" },
        { id: "broker:demo-live:ACCOUNT-1", name: "Primary", currency: "USD", brokerId: "demo", lastSyncedAt: 200 },
        { id: "broker:demo-live:ACCOUNT-2", name: "Secondary", currency: "USD", brokerId: "demo", lastSyncedAt: 200 },
        { id: "broker:demo-old:ACCOUNT-1", name: "Primary", currency: "USD", brokerId: "demo", lastSyncedAt: 100 },
        { id: "broker:demo-old:ACCOUNT-2", name: "Secondary", currency: "USD", brokerId: "demo", lastSyncedAt: 100 },
        { id: "broker:demo-old:REMOVED", name: "Removed", currency: "USD", brokerId: "demo", lastSyncedAt: 100 },
        { id: "broker:demo-other:ACCOUNT-3", name: "Remote", currency: "USD", brokerId: "demo", lastSyncedAt: 300 },
      ],
    });

    expect(merged?.portfolios).toEqual([
      config.portfolios[0],
      config.portfolios[1],
      config.portfolios[2],
      {
        id: "broker:demo-other:ACCOUNT-3",
        name: "Remote",
        currency: "USD",
        brokerId: "demo",
        lastSyncedAt: 300,
      },
    ]);
  });

  describe("two devices linking different accounts at one broker", () => {
    const here = { id: "ibkr-here", brokerType: "ibkr", label: "IBKR here", config: {} };
    const elsewhere = { id: "ibkr-elsewhere", brokerType: "ibkr", label: "IBKR elsewhere", config: {} };
    const ownAccount = { id: "broker:ibkr-here:U1", name: "U1", currency: "USD", brokerId: "ibkr", brokerInstanceId: "ibkr-here", brokerAccountId: "U1" };
    const otherAccount = { id: "broker:ibkr-elsewhere:U2", name: "U2", currency: "USD", brokerId: "ibkr", lastSyncedAt: 100 };
    const ids = (portfolios: Array<{ id: string }> | undefined) => portfolios?.map((portfolio) => portfolio.id);

    test("an account linked only on the other device stays through a newer sync here, and goes out again with the next push", async () => {
      const config = createDefaultConfig("/tmp/gloomberb-sync-same-broker-test");
      config.brokerInstances = [{ ...here, config: { token: "secret" } }, elsewhere];
      config.portfolios = [...config.portfolios, { ...ownAccount, lastSyncedAt: 200 }];
      const pulled = {
        portfolios: [
          { id: "main", name: "Main Portfolio", currency: "USD" },
          otherAccount,
          // What a sync here outdates: an account its own connection stopped
          // reporting, and one of a profile no longer here (removed or relinked).
          { id: "broker:ibkr-here:U9", name: "U9", currency: "USD", brokerId: "ibkr", lastSyncedAt: 100 },
          { id: "broker:ibkr-old:U7", name: "U7", currency: "USD", brokerId: "ibkr", lastSyncedAt: 100 },
        ],
      };

      const merged = __syncContributorInternalsForTests.mergeConfigPayload(config, pulled);
      expect(ids(merged?.portfolios)).toEqual(["main", otherAccount.id, ownAccount.id]);

      // This device syncs its own account again and pushes: the other account goes with it.
      const synced = { ...merged!, portfolios: merged!.portfolios.map((portfolio) => portfolio.id === ownAccount.id ? { ...portfolio, lastSyncedAt: 300 } : portfolio) };
      const pushed = await coreConfigSyncContributor.collect({ state: createInitialState(synced) }) as { portfolios: Array<{ id: string }> };
      expect(ids(pushed.portfolios)).toEqual(["main", otherAccount.id, ownAccount.id]);
      expect(ids(__syncContributorInternalsForTests.mergeConfigPayload(synced, pushed)?.portfolios)).toEqual(["main", otherAccount.id, ownAccount.id]);
    });

    test("a device keeps its own account when a pull without it carries a newer sync of another account at that broker", () => {
      const config = createDefaultConfig("/tmp/gloomberb-sync-same-broker-test");
      config.brokerInstances = [here, { ...elsewhere, config: { token: "secret" } }];
      const linked = { ...otherAccount, brokerInstanceId: "ibkr-elsewhere", brokerAccountId: "U2" };
      config.portfolios = [...config.portfolios, linked];
      // As a build that dropped the other device's account pushes it.
      const pulled = {
        portfolios: [
          { id: "main", name: "Main Portfolio", currency: "USD" },
          { id: ownAccount.id, name: "U1", currency: "USD", brokerId: "ibkr", lastSyncedAt: 200 },
        ],
      };

      const merged = __syncContributorInternalsForTests.mergeConfigPayload(config, pulled);
      expect(merged?.portfolios).toEqual([...pulled.portfolios, linked]);
    });
  });

  test("merges broker profiles one by one once this device changed its own, so a removal on either side wins", () => {
    const config = createDefaultConfig("/tmp/gloomberb-sync-broker-merge-test");
    const flex = { id: "ibkr-flex", brokerType: "ibkr", label: "IBKR Flex", config: { token: "secret" }, lastSyncedAt: 100 };
    const signedIn = { id: "signed-in-ibkr", brokerType: "signed-in", label: "IBKR", connectionMode: "ibkr", config: {}, lastSyncedAt: 100 };
    const robinhood = { id: "robinhood", brokerType: "robinhood", label: "Robinhood", config: {}, lastSyncedAt: 100 };
    const signedInPortfolio = {
      id: "broker:signed-in-ibkr:U1",
      name: "U1",
      currency: "USD",
      brokerId: "signed-in",
      brokerInstanceId: "signed-in-ibkr",
      brokerAccountId: "U1",
      lastSyncedAt: 100,
    };
    config.brokerInstances = [flex, signedIn, robinhood];
    config.portfolios = [...config.portfolios, signedInPortfolio];
    const lastSynced = __syncContributorInternalsForTests.collectCoreConfigPayload(config);

    // Here: Robinhood removed, IBKR synced again. Elsewhere: IBKR removed with
    // its portfolio, Robinhood renamed, Schwab added.
    const local = {
      ...config,
      brokerInstances: [flex, { ...signedIn, lastSyncedAt: 200 }],
      portfolios: config.portfolios.map((portfolio) => portfolio.brokerInstanceId ? { ...portfolio, lastSyncedAt: 200 } : portfolio),
    };
    const pulled = __syncContributorInternalsForTests.collectCoreConfigPayload({
      ...config,
      brokerInstances: [flex, { ...robinhood, label: "Robinhood IRA" }, { id: "schwab", brokerType: "schwab", label: "Schwab", config: {} }],
      portfolios: config.portfolios.filter((portfolio) => !portfolio.brokerInstanceId),
    });

    const merged = __syncContributorInternalsForTests.mergeConfigPayload(local, pulled, local, lastSynced);

    expect(merged?.brokerInstances.map((instance) => instance.id)).toEqual(["ibkr-flex", "schwab"]);
    expect(merged?.brokerInstances[0]?.config).toEqual({ token: "secret" });
    expect(merged?.portfolios.map((portfolio) => portfolio.id)).toEqual(["main"]);

    // An older build that changed its own profiles pushes its whole list,
    // which lacks any profile added since it last pulled: it removes nothing.
    const { brokerInstancesMergedById: _mergedById, ...fromOlderBuild } = pulled as Record<string, unknown>;
    const kept = __syncContributorInternalsForTests.mergeConfigPayload(local, fromOlderBuild, local, lastSynced);
    expect(kept?.brokerInstances.map((instance) => instance.id)).toEqual(["ibkr-flex", "signed-in-ibkr", "schwab"]);
    expect(kept?.portfolios.map((portfolio) => portfolio.id)).toEqual(["main", "broker:signed-in-ibkr:U1"]);
  });

  test("the accounts a profile leaves out reach every device, one that changed its own profiles too, and a device that predates the choice erases nothing", () => {
    const { collectCoreConfigPayload: collect, mergeConfigPayload: merge } = __syncContributorInternalsForTests;
    const config = createDefaultConfig("/tmp/gloomberb-sync-account-choice-test");
    const profile: BrokerInstanceConfig = { id: "snaptrade", brokerType: "signed-in", label: "SnapTrade", connectionMode: "snaptrade", config: {}, lastSyncedAt: 100 };
    const ira = { accountId: "ST-IRA", name: "Roth IRA ····2207" };
    const hsa = { accountId: "ST-HSA", name: "HSA ····6604" };
    // The profile with these accounts left out, last synced with its broker at `lastSyncedAt`.
    const device = (excludedAccounts?: BrokerExcludedAccount[], lastSyncedAt = 100): AppConfig => ({
      ...config,
      brokerInstances: [{ ...profile, lastSyncedAt, ...(excludedAccounts ? { excludedAccounts } : {}) }],
    });
    const choiceAfterPull = (local: AppConfig, pulled: unknown, lastSynced: unknown) => (
      merge(local, pulled, local, lastSynced)?.brokerInstances[0]?.excludedAccounts
    );
    const pushedChoice = (merged: AppConfig | null) => (
      (collect(merged!).brokerInstances as Array<Partial<BrokerInstanceConfig>>)[0]?.excludedAccounts
    );
    // What a build from before the choice pushes: its profiles without it, merged as a whole list.
    const fromOlderBuild = (payload: unknown) => {
      const { brokerInstancesMergedById: _mergedById, brokerInstances, ...rest } = payload as Record<string, unknown>;
      return { ...rest, brokerInstances: (brokerInstances as Array<Record<string, unknown>>).map(({ excludedAccounts: _choice, ...entry }) => entry) };
    };

    // Another device leaves the IRA out.
    const syncedBefore = collect(device());
    const leftOut = collect(device([ira], 150));
    expect(choiceAfterPull(device(), leftOut, syncedBefore)).toEqual([ira]);
    // This device synced the profile since (its lastSyncedAt moved), so it keeps its own list: the
    // choice arrives all the same, and its next push carries it instead of dropping it.
    const busy = merge(device(undefined, 200), leftOut, device(undefined, 200), syncedBefore);
    expect(busy?.brokerInstances[0]).toMatchObject({ lastSyncedAt: 200, excludedAccounts: [ira] });
    expect(pushedChoice(busy)).toEqual([ira]);
    // A choice made here since the last sync wins over the pulled one, like any edit made here.
    expect(choiceAfterPull(device([hsa], 200), leftOut, syncedBefore)).toEqual([hsa]);

    // Once both have the IRA left out, an empty list taken back elsewhere takes it back here too.
    const syncedChoice = collect(device([ira]));
    const takenBack = collect(device([], 150));
    expect(choiceAfterPull(device([ira]), takenBack, syncedChoice)).toEqual([]);
    expect(choiceAfterPull(device([ira], 200), takenBack, syncedChoice)).toEqual([]);

    // A device that predates the choice pushes the profile without it: the choice stays here,
    // changed profiles or not, and goes back out with this device's next push.
    const older = fromOlderBuild(collect(device(undefined, 150)));
    expect(choiceAfterPull(device([ira]), older, syncedChoice)).toEqual([ira]);
    const kept = merge(device([ira], 200), older, device([ira], 200), syncedChoice);
    expect(kept?.brokerInstances[0]?.excludedAccounts).toEqual([ira]);
    expect(pushedChoice(kept)).toEqual([ira]);
  });

  test("a profile removed elsewhere takes its positions here, and the tickers it alone held", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-sync-broker-holdings-test");
    const signedIn = { id: "signed-in-ibkr", brokerType: "signed-in", label: "IBKR", connectionMode: "ibkr", config: {} };
    const account = { id: "broker:signed-in-ibkr:U1", name: "U1", currency: "USD", brokerId: "signed-in", brokerInstanceId: "signed-in-ibkr", brokerAccountId: "U1" };
    config.brokerInstances = [signedIn];
    config.portfolios = [...config.portfolios, account];
    // As another device's pull left them: the broker's identity stripped.
    const held = { portfolio: account.id, shares: 10, broker: "signed-in" };
    const state = createInitialState(config);
    state.tickers = new Map([
      ["AAPL", createTestTicker("AAPL", "Apple", { portfolios: [account.id], positions: [held] })],
      ["MSFT", createTestTicker("MSFT", "Microsoft", {
        portfolios: [account.id, "main"],
        positions: [{ ...held, brokerInstanceId: "signed-in-ibkr" }, { portfolio: "main", shares: 2, broker: "manual" }],
      })],
      ["NVDA", createTestTicker("NVDA", "NVIDIA", { portfolios: [account.id], watchlists: ["tech"], positions: [held] })],
    ]);
    const lastSynced = __syncContributorInternalsForTests.collectCoreConfigPayload(config);
    const pulled = __syncContributorInternalsForTests.collectCoreConfigPayload({
      ...config,
      brokerInstances: [],
      portfolios: config.portfolios.filter((portfolio) => portfolio.id !== account.id),
    });

    let current = state;
    const saved: string[] = [];
    const deleted: string[] = [];
    await coreConfigSyncContributor.apply?.(pulled, {
      baselinePayload: lastSynced,
      baselineState: state,
      state,
      getState: () => current,
      isCurrent: () => true,
      dispatch: (action: { type: string; config?: typeof config; tickers?: typeof state.tickers }) => {
        if (action.type === "SET_CONFIG") current = { ...current, config: action.config! };
        if (action.type === "SET_TICKERS") current = { ...current, tickers: action.tickers! };
      },
      tickerRepository: {
        saveTicker: async (record: TickerRecord) => { saved.push(record.metadata.ticker); },
        deleteTicker: async (symbol: string) => { deleted.push(symbol); },
      },
    } as unknown as Parameters<NonNullable<typeof coreConfigSyncContributor.apply>>[1]);

    expect(current.config.brokerInstances).toEqual([]);
    expect({ saved, deleted }).toEqual({ saved: ["MSFT", "NVDA"], deleted: ["AAPL"] });
    expect([...current.tickers.keys()]).toEqual(["MSFT", "NVDA"]);
    expect(current.tickers.get("MSFT")?.metadata).toMatchObject({ portfolios: ["main"], positions: [{ portfolio: "main", broker: "manual" }] });
    expect(current.tickers.get("NVDA")?.metadata).toMatchObject({ portfolios: [], positions: [], watchlists: ["tech"] });
  });

  describe("pulled broker positions", () => {
    const signedIn = { id: "signed-in-ibkr", brokerType: "signed-in", label: "IBKR", connectionMode: "ibkr", config: {} };
    const demo = { id: "demo-live", brokerType: "demo", label: "Demo", config: {} };
    const signedInId = "broker:signed-in-ibkr:ACC";
    const demoId = "broker:demo-live:WORK";
    // A profile removed long ago, as another device still pushes it: no portfolio, no profile.
    const goneId = "broker:ibkr-flex:ACC";
    const signedInPosition = (shares: number) => ({
      portfolio: signedInId, shares, broker: "signed-in", brokerInstanceId: "signed-in-ibkr", brokerAccountId: "ACC",
    });
    const demoPosition = (shares: number) => ({ portfolio: demoId, shares, broker: "demo", brokerInstanceId: "demo-live", brokerAccountId: "WORK" });
    const mainPosition = { portfolio: "main", shares: 4, avgCost: 50, currency: "USD", broker: "manual" };
    const gonePosition = (shares: number) => ({ portfolio: goneId, shares, broker: "ibkr" });

    function deviceConfig(signedInSyncedAt: number) {
      const config = createDefaultConfig("/tmp/gloomberb-sync-pulled-broker-positions");
      config.brokerInstances = [signedIn, demo];
      config.portfolios = [
        ...config.portfolios,
        { id: signedInId, name: "ACC", currency: "USD", brokerId: "ibkr", brokerInstanceId: "signed-in-ibkr", brokerAccountId: "ACC", lastSyncedAt: signedInSyncedAt },
        { id: demoId, name: "WORK", currency: "USD", brokerId: "demo", brokerInstanceId: "demo-live", brokerAccountId: "WORK", lastSyncedAt: 100 },
      ];
      return config;
    }

    type AppState = ReturnType<typeof createInitialState>;
    type ApplyContext = Parameters<NonNullable<typeof coreCollectionsSyncContributor.apply>>[1];

    test.each([false, true])("older clients strip distinct origins at the same rate (sale=%s)", async (sale) => {
      const state = createInitialState(createDefaultConfig(":memory:"));
      const terms = { portfolio: "main", broker: "manual", shares: 4, avgCost: 100, currency: "EUR",
        costFxRate: 1.1, costFxCurrency: "USD", dateAcquired: "2026-12-12" };
      const positions: TickerPosition[] = [
        { ...terms, costFxSource: "manual" },
        { ...terms, costFxSource: "close", costFxDate: "2026-12-11" },
      ];
      state.tickers.set("AAPL", createTestTicker("AAPL", "Apple", { portfolios: ["main"], positions }));
      const base = await coreCollectionsSyncContributor.collect({ state });
      const old = JSON.parse(JSON.stringify(base));
      old.tickers[0].tags = ["edited"];
      old.tickers[0].positions = sale ? [terms] : [terms, terms];
      const result = await pull(state, old, base);
      const saved = result.state.tickers.get("AAPL")!.metadata;
      expect(saved.tags).toEqual(["edited"]);
      expect(saved.positions).toEqual(sale ? [terms] : positions);
    });

    /** The app's store as the sync controller sees it, with what each pull and edit writes to disk. */
    test("a tag-only pull cannot undo an explicit FX origin or date edit on either device", async () => {
      const terms = { ...mainPosition, costFxRate: 7.1, costFxCurrency: "CNY" };
      const close = { ...terms, costFxSource: "close" as const, costFxDate: "2026-01-02" };
      const row = (position: typeof close | typeof terms) => createTestTicker("AAPL", "Apple", {
        portfolios: ["main"], positions: [position],
      });
      const base = { tickers: [sanitizeTickerMetadata(row(close).metadata)] };
      for (const edit of [{ ...terms, costFxSource: "manual" as const }, { ...close, costFxDate: "2026-01-01" }]) {
        for (const [here, there] of [[edit, close], [close, edit]] as const) {
          const state = createInitialState(deviceConfig(200));
          state.tickers.set("AAPL", row(here));
          const remote = { tickers: [{ ...sanitizeTickerMetadata(row(there).metadata), tags: ["updated"] }] };
          const result = await pull(state, remote, base);
          const saved = result.state.tickers.get("AAPL")!.metadata;
          expect(saved.tags).toEqual(["updated"]);
          expect(saved.positions).toEqual([edit]);
        }
      }
    });

    test.each([
      { scenario: "equivalent identifiers", incoming: { isin: " hk0001 ", exchange: "XHKG", assetCategory: "EQUITY" }, enrich: true },
      { scenario: "legacy metadata", incoming: { isin: undefined, currency: "", exchange: "SMART" }, enrich: true },
      { scenario: "different CUSIP", incoming: { cusip: "OTHER" }, enrich: false },
      { scenario: "different venue", incoming: { exchange: "NYSE" }, enrich: false },
      { scenario: "different ISIN", incoming: { isin: "HK0002" }, enrich: false },
      { scenario: "different currency", incoming: { currency: "CNY" }, enrich: false },
      { scenario: "different asset", incoming: { assetCategory: "BOND" }, enrich: false },
      { scenario: "warrant and CFD", savedCategory: "WAR", incoming: { assetCategory: "CFD" }, enrich: false },
      { scenario: "ETF and ETN", savedCategory: "ETF", incoming: { assetCategory: "ETN" }, enrich: false },
      { scenario: "malformed identifier", incoming: { isin: 42 }, enrich: false },
    ])("a migration receipt cannot transfer FX provenance across listings: $scenario", async ({ incoming, enrich, savedCategory = "STK" }) => {
      const lot = { ...mainPosition, currency: "HKD", costFxRate: 0.91, costFxCurrency: "CNY" };
      const alias = createTestTicker("0700.HK", "Tencent", {
        exchange: "HKEX", currency: "HKD", isin: "HK0001", cusip: "LOCAL", assetCategory: savedCategory, portfolios: ["main"], positions: [lot],
      });
      const migrated = mergeSuffixedListings([alias])!.saves[0]!;
      const state = createInitialState(deviceConfig(200));
      state.tickers.set(migrated.metadata.ticker, migrated);
      const dated = { ...lot, costFxSource: "close" as const, costFxDate: "2026-12-11" };
      const remote = { ...sanitizeTickerMetadata(alias.metadata), ...incoming, positions: [dated] };
      const after = await pull(state, { tickers: [remote] }, null);
      expect(after.state.tickers.get("0700:XHKG")!.metadata.positions).toEqual([enrich ? dated : lot]);
    });

    test("a replay distinguishes pounds from pence while accepting both pence codes", () => {
      const lot = { ...mainPosition, currency: "GBP", costFxRate: 1.25, costFxCurrency: "USD" };
      const alias = createTestTicker("VOD.L", "Vodafone", {
        exchange: "LSE", currency: "GBp", portfolios: ["main"], positions: [lot],
      });
      const migrated = mergeSuffixedListings([alias])!.saves[0]!;
      const manual = { ...lot, costFxSource: "manual" as const };
      for (const currency of ["GBP", "GBX"]) {
        const replay = { metadata: { ...alias.metadata, currency, positions: [manual] } };
        const merged = mergeSuffixedListings([migrated, replay])!;
        expect(merged.saves[0]!.metadata.positions).toEqual([currency === "GBP" ? lot : manual]);
      }
    });

    test("a migration replay fills a missing origin and leaves an explicit origin intact", async () => {
      const lot = { ...mainPosition, currency: "HKD", costFxRate: 0.85, costFxCurrency: "CNY" };
      const alias = createTestTicker("0700.HK", "Tencent", {
        exchange: "HKEX", currency: "HKD", portfolios: ["main"], positions: [lot],
      });
      const migrated = mergeSuffixedListings([alias])!.saves[0]!;
      const edited = { ...lot, costFxSource: "manual" as const };
      alias.metadata.positions = [edited];
      for (const [here, there] of [[alias, migrated], [migrated, alias]] as const) {
        const state = createInitialState(deviceConfig(200));
        state.tickers.set(here.metadata.ticker, here);
        const result = await pull(state, { tickers: [sanitizeTickerMetadata(there.metadata)] }, null);
        expect(result.state.tickers.get("0700:XHKG")!.metadata.positions).toEqual([edited]);
      }
      migrated.metadata.positions = [{ ...lot, costFxSource: "close", costFxDate: "2026-01-02" }];
      const state = createInitialState(deviceConfig(200));
      state.tickers.set(migrated.metadata.ticker, migrated);
      const after = await pull(state, { tickers: [sanitizeTickerMetadata(alias.metadata)] }, null);
      expect(after.state.tickers.get(migrated.metadata.ticker)!.metadata.positions).toEqual(migrated.metadata.positions);
    });

    test.each([0, 3, 4])("a stale alias cannot restore an edited or sold lot on load or pull (shares %d)", async (shares) => {
      const first = { ...mainPosition, currency: "HKD", shares: shares === 4 ? 8 : 4 };
      const alias = createTestTicker("0700.HK", "Tencent", {
        exchange: "HKEX", currency: "HKD", portfolios: ["main"], positions: [first],
      });
      const migrated = mergeSuffixedListings([alias])!.saves[0]!;
      const positions = shares ? [{ ...first, shares }] : [];
      migrated.metadata.positions = positions;
      const config = deviceConfig(200);
      const disk = new Map<string, TickerRecord>();
      const saved = await mergeSavedSuffixedListings([migrated, alias], config, {
        config: async () => {}, tickers: async (rows) => { for (const row of rows) disk.set(row.metadata.ticker, row); },
      });
      expect(saved!.tickers.flatMap((row) => row.metadata.positions)).toEqual(positions);
      expect(disk.get("0700.HK")!.metadata.positions).toEqual([]);
      const state = createInitialState(config);
      state.tickers.set(migrated.metadata.ticker, migrated);
      const other = createTestTicker("MSFT", "Microsoft", { portfolios: ["main"], tags: ["updated"] });
      const remote = { tickers: [alias, other].map((row) => sanitizeTickerMetadata(row.metadata)) };
      const store = deviceStore(state);
      for (let attempt = 0; attempt < 2; attempt++) {
        await coreCollectionsSyncContributor.apply!(remote, store.context(null));
        expect(store.disk.get("0700:XHKG")!.metadata.positions).toEqual(positions);
        expect(store.disk.get("0700.HK")!.metadata.positions).toEqual([]);
        expect(store.disk.get("MSFT")!.metadata.tags).toEqual(["updated"]);
      }
    });

    test("FX origin disagreements never block a first pull or an edit beside a legacy lot", async () => {
      const terms = { ...mainPosition, costFxRate: 0.85, costFxCurrency: "EUR" };
      const manual = { ...terms, costFxSource: "manual" as const };
      const close = { ...terms, costFxSource: "close" as const, costFxDate: "2026-01-02" };
      const row = (positions: TickerPosition[]) => createTestTicker("AAPL", "Apple", { portfolios: ["main"], positions });
      for (const rest of [[], [terms]]) {
        const state = createInitialState(deviceConfig(200));
        const local = row([manual, ...rest]);
        state.tickers.set("AAPL", local);
        const base = rest.length ? { tickers: [sanitizeTickerMetadata(local.metadata)] } : null;
        const remote = { tickers: [{ ...sanitizeTickerMetadata(row([close, ...rest]).metadata), tags: ["updated"] }] };
        const after = await pull(state, remote, base);
        expect(after.state.tickers.get("AAPL")!.metadata).toMatchObject({ positions: [close, ...rest], tags: ["updated"] });
      }
    });

    test.each(["isin", "exchange", "currency", "assetCategory"])("a malformed %s does not block a later correction or unrelated tickers", async (field) => {
      const apple = sanitizeTickerMetadata(createTestTicker("AAPL", "Apple", {
        exchange: "NASDAQ", currency: "USD", isin: "US0378331005", assetCategory: "STK", portfolios: ["main"],
      }).metadata);
      const other = sanitizeTickerMetadata(createTestTicker("MSFT", "Microsoft", { portfolios: ["main"] }).metadata);
      const first = await pull(createInitialState(deviceConfig(200)), { tickers: [{ ...apple, [field]: 123 }] }, null);
      expect(first.saved).toEqual(["AAPL"]);
      const baseline = await coreCollectionsSyncContributor.collect({ state: first.state });
      const corrected = await pull(first.state, { tickers: [apple, other] }, baseline);
      expect(corrected.saved).toEqual(["AAPL", "MSFT"]);
      expect(corrected.state.tickers.get("AAPL")!.metadata).toMatchObject({
        exchange: "NASDAQ", currency: "USD", isin: "US0378331005", assetCategory: "STK",
      });
    });

    test.each(["0700.HK", "0700", "0700:XHKG"])("a malformed exchange on %s defers migration until corrected", async (badKey) => {
      const destination = badKey === "0700" ? "0700" : "0700:XHKG";
      const holding = (ticker: string, shares: number) => sanitizeTickerMetadata(createTestTicker(ticker, "Tencent", {
        exchange: "HKEX", currency: "HKD", portfolios: ["main"], positions: [{ ...mainPosition, shares, currency: "HKD" }],
      }).metadata);
      const alias = holding("0700.HK", 5);
      const rows = [holding(destination, 10), alias];
      const other = createTestTicker("MSFT", "Microsoft", { portfolios: ["main"], tags: ["updated"] });
      const tickers = rows.map((row) => row.ticker === badKey ? { ...row, exchange: 42 } : row);
      const first = await pull(createInitialState(deviceConfig(200)), {
        tickers: [...tickers, sanitizeTickerMetadata(other.metadata)],
      }, null);
      expect(first.saved).toContain("MSFT");
      expect(first.state.tickers.get("MSFT")!.metadata.tags).toEqual(["updated"]);
      expect(first.state.tickers.get("0700.HK")!.metadata.positions[0]!.shares).toBe(5);
      expect(first.state.tickers.get(destination)!.metadata.positions[0]!.shares).toBe(10);
      expect(mergeSuffixedListings([...first.state.tickers.values()])).toBeNull();

      const baseline = await coreCollectionsSyncContributor.collect({ state: first.state });
      const fixed = await pull(first.state, { tickers: rows }, baseline);
      const replay = await pull(fixed.state, { tickers: [alias] }, null);
      for (const { state } of [fixed, replay]) {
        expect(state.tickers.get(destination)!.metadata.positions.map((lot) => lot.shares)).toEqual([10, 5]);
        expect(state.tickers.get("0700.HK")!.metadata.positions).toEqual([]);
      }
    });

    test("only a distinct qualified venue rules out a malformed destination", () => {
      const alias = createTestTicker("SHOP.TO", "Shopify", {
        exchange: "TSX", currency: "CAD", portfolios: ["main"], positions: [mainPosition],
      });
      const malformed = (ticker: string) => ({ metadata: hydrateTickerMetadata({ ticker, exchange: 42 }) });
      for (const key of ["SHOP", "SHOP:XTSE", "SHOP:TSX", "SHOP:TSE", "SHOP:UNKNOWN"]) {
        expect(mergeSuffixedListings([malformed(key), alias])).toBeNull();
      }
      const nasdaq = malformed("SHOP:XNAS");
      const original = structuredClone(nasdaq);
      const merged = mergeSuffixedListings([nasdaq, alias])!;
      expect(merged.moved.get("SHOP.TO")).toBe("SHOP:XTSE");
      expect(merged.saves.map(({ metadata }) => [metadata.ticker, metadata.positions])).toEqual([
        ["SHOP:XTSE", [mainPosition]], ["SHOP.TO", []],
      ]);
      expect(nasdaq).toEqual(original);
    });

    test("a malformed bare exchange does not hide a verified destination or block another migration", () => {
      const malformed = { metadata: hydrateTickerMetadata({ ticker: "0700", exchange: { code: "HKEX" } }) };
      const rows = ["0700:XHKG", "0700.HK", "3988.HK"].map((ticker) => createTestTicker(ticker, ticker, {
        exchange: "HKEX", currency: "HKD", portfolios: ["main"], positions: [mainPosition],
      }));
      const merged = mergeSuffixedListings([malformed, ...rows])!;
      expect(merged.moved.get("0700.HK")).toBe("0700:XHKG");
      expect(merged.moved.get("3988.HK")).toBe("3988:XHKG");
      expect(merged.saves.some((row) => row.metadata.ticker === "0700")).toBe(false);
    });

    test("a partially known venue never supplies a different bond's currency", async () => {
      const state = createInitialState(deviceConfig(200));
      state.tickers.set("NOTE", createTestTicker("NOTE", "Old", { exchange: "", currency: "CAD", isin: "OLD" }));
      const incoming = createTestTicker("NOTE", "New", {
        assetCategory: "BOND", exchange: "NYSE", currency: "", isin: "NEW", portfolios: ["main"],
        positions: [{ ...mainPosition, currency: undefined }],
      });
      const after = await pull(state, { tickers: [sanitizeTickerMetadata(incoming.metadata)] }, null);
      expect(after.state.tickers.get("NOTE")!.metadata.currency).toBe("");
    });

    test("a first broker pull keeps a shared manual purchase and its FX origin from either device", async () => {
      const rate = { ...mainPosition, portfolio: signedInId, costFxRate: 0.85, costFxCurrency: "EUR" };
      const close = { ...rate, costFxSource: "close" as const, costFxDate: "2026-01-02" };
      const book = (stamp: number, shares: number, manual: TickerPosition) => {
        const state = createInitialState(deviceConfig(stamp));
        state.tickers.set("AAPL", createTestTicker("AAPL", "Apple", {
          exchange: "NASDAQ", currency: "USD", portfolios: [signedInId], positions: [signedInPosition(shares), manual],
        }));
        return state;
      };
      for (const [here, there] of [[rate, close], [close, rate]] as const) {
        const payload = await coreCollectionsSyncContributor.collect({ state: book(300, 30, there) });
        const { state } = await pull(book(200, 10, here), payload, null);
        expect(state.tickers.get("AAPL")!.metadata.positions).toMatchObject([signedInPosition(30), close]);
        const sent = await coreCollectionsSyncContributor.collect({ state });
        expect(sent.tickers).toMatchObject([{ positions: [{ shares: 30 }, close] }]);
      }
    });

    test("old tag edits keep purchase origins on qualified and partially described listings", async () => {
      for (const [key, exchange] of [["0700:XHKG", ""], ["0700.HK", "SMART"], ["AAPL:XNAS", "US"], ["600519:XSHG", "CN"], ["AAPL", ""]] as const) {
        const state = createInitialState(deviceConfig(200));
        const lot = { ...mainPosition, costFxRate: 0.85, costFxCurrency: "EUR", costFxSource: "close" as const, costFxDate: "2026-01-02" };
        const here = createTestTicker(key, key, { exchange, portfolios: ["main"], positions: [lot] });
        state.tickers.set(key, here);
        const base = { tickers: [sanitizeTickerMetadata(here.metadata)] };
        const remote = structuredClone(base);
        const row = remote.tickers[0]!;
        row.tags = ["updated"];
        delete row.positions[0]!.costFxSource;
        delete row.positions[0]!.costFxDate;
        const result = await pull(state, remote, base);
        expect(result.state.tickers.get(key === "0700.HK" ? "0700:XHKG" : key)!.metadata).toMatchObject({ tags: ["updated"], positions: [lot] });
      }
    });

    test("older collections retain US lots and FX terms across an unrelated write and a later sale", async () => {
      const state = createInitialState(createDefaultConfig(":memory:"));
      const us = { portfolio: "main", broker: "manual", shares: 3, avgCost: 150, currency: "USD" };
      const foreign = { ...us, portfolio: "mixed", costFxRate: 7.01234567890123,
        costFxCurrency: "CNY", costFxSource: "close" as const, costFxDate: "2026-12-11", dateAcquired: "2026-12-12" };
      const ticker = createTestTicker("AAPL", "Apple", {
        portfolios: ["main", "mixed"], positions: [us, { ...us, shares: 4 }, foreign, { ...foreign }],
      });
      state.tickers.set("AAPL", ticker);
      const collect = async (state: AppState) => JSON.parse(JSON.stringify(await coreCollectionsSyncContributor.collect({ state })));
      const base = await collect(state);
      const old = structuredClone(base);
      old.tickers[0].tags = ["changed"];
      for (const lot of old.tickers[0].positions) {
        delete lot.costFxSource;
        delete lot.costFxDate;
      }
      const result = await pull(state, old, base);
      const roundTrip = await collect(result.state);
      expect(roundTrip.tickers[0].positions).toEqual(base.tickers[0].positions);
      expect(roundTrip.tickers[0].tags).toEqual(["changed"]);
      const sale = structuredClone(old);
      sale.tickers[0].positions.pop();
      const sold = await pull(result.state, sale, old);
      expect((await collect(sold.state)).tickers[0].positions).toEqual(sale.tickers[0].positions);
      const fresh = createInitialState(createDefaultConfig(":memory:"));
      const loaded = await pull(fresh, old, null);
      expect((await collect(loaded.state)).tickers[0].positions).toEqual(old.tickers[0].positions);
    });

    function deviceStore(state: AppState) {
      const store = {
        current: state,
        disk: new Map(state.tickers),
        saved: [] as string[],
        deleted: [] as string[],
        beforeWrite: undefined as ((kind: "save" | "delete", symbol: string, record?: TickerRecord) => void | Promise<void>) | undefined,
        /** Runs while the pull persists its first row, as an edit landing then would. */
        duringFirstWrite: undefined as (() => void) | undefined,
        repository: {
          saveTicker: (record: TickerRecord): Promise<void> => runTickerWrite(store.repository, record.metadata.ticker, async () => {
            if (store.beforeWrite) await store.beforeWrite("save", record.metadata.ticker, record);
            store.saved.push(record.metadata.ticker);
            store.disk.set(record.metadata.ticker, record);
            const edit = store.duringFirstWrite;
            store.duringFirstWrite = undefined;
            edit?.();
          }),
          deleteTicker: (symbol: string): Promise<void> => runTickerWrite(store.repository, symbol, async () => {
            if (store.beforeWrite) await store.beforeWrite("delete", symbol);
            store.deleted.push(symbol);
            store.disk.delete(symbol);
            const edit = store.duringFirstWrite;
            store.duringFirstWrite = undefined;
            edit?.();
          }),
        },
        context: (baselinePayload: unknown, snapshot?: unknown) => ({
          snapshot,
          baselinePayload,
          baselineState: state,
          state: store.current,
          getState: () => store.current,
          isCurrent: () => true,
          dispatch: (action: { type: string; config?: AppState["config"]; tickers?: AppState["tickers"] }) => {
            if (action.type === "SET_CONFIG") store.current = { ...store.current, config: action.config! };
            if (action.type === "SET_TICKERS") store.current = { ...store.current, tickers: action.tickers! };
          },
          tickerRepository: store.repository,
        }) as unknown as ApplyContext,
      };
      return store;
    }

    async function pull(state: AppState, pulled: unknown, baselinePayload: unknown) {
      const store = deviceStore(state);
      await coreCollectionsSyncContributor.apply?.(pulled, store.context(baselinePayload));
      return { state: store.current, saved: store.saved };
    }

    function bondBook(stamp: number, priceBasis?: TickerPosition["priceBasis"]) {
      const state = createInitialState(deviceConfig(stamp));
      state.tickers.set("NOTE", createTestTicker("NOTE", "Treasury", {
        assetCategory: "BOND", exchange: "SMART", portfolios: [signedInId],
        positions: [{ ...signedInPosition(1000), avgCost: 98, currency: "USD", priceBasis }],
      }));
      return state;
    }

    async function snapshotOf(state: AppState) {
      return JSON.parse(JSON.stringify(await coreCollectionsSyncContributor.collect({ state })));
    }

    test("a broker bond keeps its quoted unit and $980 cost through sync, including an older client", async () => {
      const payload = await snapshotOf(bondBook(300, "percent-of-par"));
      const lot = payload.tickers[0].positions[0];
      expect(lot.priceBasis).toBe("percent-of-par");
      expect(lot.brokerInstanceId).toBeUndefined();
      const receiver = createInitialState(deviceConfig(200));
      const fresh = await pull(receiver, payload, null);
      const cost = (state: AppState) => getPortfolioPositionMetrics(state.tickers.get("NOTE")!, signedInId, "USD").totalCost;
      expect(cost(fresh.state)).toBe(980);
      const legacy = await snapshotOf(bondBook(400));
      legacy.tickers[0].tags = ["updated"];
      legacy.tickers[0].positions[0].markPrice = 99;
      const restored = await pull(fresh.state, legacy, payload);
      expect(restored.state.tickers.get("NOTE")!.metadata).toMatchObject({
        tags: ["updated"], positions: [{ markPrice: 99, priceBasis: "percent-of-par" }],
      });
      expect(cost(restored.state)).toBe(980);
      const old = await pull(receiver, legacy, null);
      expect((await snapshotOf(old.state)).tickers[0].positions).toEqual(legacy.tickers[0].positions);
      expect(old.state.tickers.get("NOTE")!.metadata.positions[0]!.priceBasis).toBeUndefined();
    });

    test.each([true, false])("equal broker stamps retain the known basis on disk and upload (linked %s)", async (linked) => {
      for (const here of [true, false]) {
        const local = bondBook(300, here ? "percent-of-par" : undefined);
        if (!linked) {
          local.config.portfolios = local.config.portfolios.map(sanitizePortfolio);
          local.tickers.set("NOTE", { metadata: hydrateTickerMetadata((await snapshotOf(local)).tickers[0]) });
        }
        const payload = await snapshotOf(bondBook(300, here ? undefined : "percent-of-par"));
        const store = deviceStore(local);
        await coreCollectionsSyncContributor.apply!(payload, store.context(await snapshotOf(local)));
        expect(getPortfolioPositionMetrics(store.disk.get("NOTE")!, signedInId, "USD").totalCost).toBe(980);
        expect((await snapshotOf(store.current)).tickers[0].positions).toMatchObject([{ priceBasis: "percent-of-par" }]);
      }
    });

    test.each([true, false])("one known bond basis covers only one identical purchase (local wins %s)", async (localWins) => {
      const lot = { ...mainPosition, shares: 1000, avgCost: 98 };
      const priced = { ...lot, priceBasis: "percent-of-par" as const };
      const book = (positions: TickerPosition[]) => {
        const state = createInitialState(deviceConfig(200));
        state.tickers.set("NOTE", createTestTicker("NOTE", "Treasury", {
          assetCategory: "BOND", portfolios: ["main"], positions,
        }));
        return state;
      };
      const baseline = await snapshotOf(book([priced]));
      for (const pair of [[priced, lot], [lot, priced], [lot, lot]]) {
        const local = localWins ? book(pair) : book([priced]);
        const remote = localWins ? baseline : await snapshotOf(book(pair));
        const { state } = await pull(local, remote, baseline);
        const ticker = state.tickers.get("NOTE")!;
        expect(ticker.metadata.positions).toEqual(pair[1] === priced ? [lot, priced] : [priced, lot]);
        expect(getPortfolioPositionMetrics(ticker, "main", "USD").totalCost).toBeNaN();
      }
    });

    test("a first pull in a linked portfolio matches the priced manual bond before an unknown copy", async () => {
      const lot = { ...mainPosition, portfolio: signedInId, shares: 1000, avgCost: 98 };
      const priced = { ...lot, priceBasis: "percent-of-par" as const };
      for (const pair of [[lot, priced], [priced, lot]]) {
        const local = bondBook(200);
        local.tickers.get("NOTE")!.metadata.positions = [priced];
        const remote = bondBook(300);
        remote.tickers.get("NOTE")!.metadata.positions = pair;
        const { state } = await pull(local, await snapshotOf(remote), null);
        const ticker = state.tickers.get("NOTE")!;
        expect(ticker.metadata.positions).toEqual([priced, lot]);
        expect(getPortfolioPositionMetrics(ticker, signedInId, "USD").totalCost).toBeNaN();
      }
    });

    test("a missing unit alone cannot hide a later quantity change or duplicate a shared purchase", async () => {
      const local = bondBook(200);
      local.config.portfolios = local.config.portfolios.map(sanitizePortfolio);
      const baseline = await snapshotOf(bondBook(200, "percent-of-par"));
      const updated = await snapshotOf(bondBook(300, "percent-of-par"));
      updated.tickers[0].positions[0].shares = 900;
      const after = await pull(local, updated, baseline);
      expect(after.state.tickers.get("NOTE")!.metadata.positions).toMatchObject([{ shares: 900, priceBasis: "percent-of-par" }]);

      const linked = bondBook(200);
      linked.tickers.get("NOTE")!.metadata.positions = [{ ...mainPosition, portfolio: signedInId }];
      baseline.tickers[0].positions = [{ ...mainPosition, portfolio: signedInId, priceBasis: "percent-of-par" }];
      const first = await pull(linked, baseline, null);
      expect(first.state.tickers.get("NOTE")!.metadata.positions).toMatchObject([{ shares: 4, priceBasis: "percent-of-par" }]);
    });

    test("basis recovery respects changed purchases, listings and explicit units", async () => {
      const local = bondBook(200, "percent-of-par");
      const baseline = await snapshotOf(local);
      for (const change of [
        { shares: 900 }, { avgCost: 97 }, { currency: "EUR" },
        { priceBasis: "per-unit" }, { priceBasis: "points" }, { priceBasis: "thirty-seconds" },
      ]) {
        const remote = await snapshotOf(bondBook(300));
        Object.assign(remote.tickers[0].positions[0], change);
        const { state } = await pull(local, remote, baseline);
        expect((await snapshotOf(state)).tickers[0].positions).toEqual(remote.tickers[0].positions);
      }
      const remote = await snapshotOf(bondBook(300));
      remote.tickers[0].assetCategory = "STK";
      const { state } = await pull(local, remote, baseline);
      expect(state.tickers.get("NOTE")!.metadata.positions[0]!.priceBasis).toBeUndefined();
    });

    test.each(["save", "delete"])("profile cleanup keeps edits made during its first %s", async (firstWrite) => {
      const config = deviceConfig(200);
      const state = createInitialState(config);
      state.tickers = new Map(["AAA", "BBB", "CCC", "DDD"].map((symbol) => [symbol, createTestTicker(symbol, symbol, {
        portfolios: [signedInId],
        positions: [signedInPosition(3)],
        watchlists: symbol === "BBB" || (symbol === "AAA" && firstWrite === "save") ? ["watchlist"] : [],
      })]));
      const baseline = await coreConfigSyncContributor.collect({ state });
      const pulled = await coreConfigSyncContributor.collect({ state: createInitialState({
        ...config,
        brokerInstances: [demo],
        portfolios: config.portfolios.filter((portfolio) => portfolio.id !== signedInId),
      }) });
      const store = deviceStore(state);
      const edited = createTestTicker("BBB", "Edited", { portfolios: ["main"], positions: [mainPosition] });
      const recreated = createTestTicker("CCC", "Recreated", { watchlists: ["watchlist"] });
      const added = createTestTicker("NEW", "Added", { watchlists: ["watchlist"] });
      store.duringFirstWrite = () => {
        const tickers = new Map(store.current.tickers);
        for (const ticker of [edited, recreated, added]) {
          tickers.set(ticker.metadata.ticker, ticker);
          store.disk.set(ticker.metadata.ticker, ticker);
        }
        store.current = { ...store.current, tickers };
      };

      await coreConfigSyncContributor.apply?.(pulled, store.context(baseline));

      for (const ticker of [edited, recreated, added]) {
        expect(store.current.tickers.get(ticker.metadata.ticker)).toBe(ticker);
        expect(store.disk.get(ticker.metadata.ticker)).toBe(ticker);
      }
      expect(store.current.tickers.has("DDD")).toBe(false);
      expect(store.disk.has("DDD")).toBe(false);
      expect(store.current.config.brokerInstances).toEqual([demo]);
    });

    test("profile cleanup waits for a manual position save before reading its row", async () => {
      const config = deviceConfig(200);
      const state = createInitialState(config);
      const original = createTestTicker("AAA", "AAA", {
        portfolios: [signedInId], positions: [signedInPosition(3)],
      });
      state.tickers = new Map([["AAA", original]]);
      const baseline = await coreConfigSyncContributor.collect({ state });
      const pulled = await coreConfigSyncContributor.collect({ state: createInitialState({
        ...config, brokerInstances: [demo], portfolios: config.portfolios.filter((portfolio) => portfolio.id !== signedInId),
      }) });
      const store = deviceStore(state);
      const edited = { ...original, metadata: { ...original.metadata,
        portfolios: [signedInId, "main"], positions: [signedInPosition(3), mainPosition],
      } };
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      store.beforeWrite = async (_kind, _symbol, record) => {
        if (record !== edited) return;
        started.resolve();
        await release.promise;
      };
      // Position entry persists first and publishes the edited row only after acknowledgement.
      const editing = (async () => {
        await store.repository.saveTicker(edited);
        store.current = { ...store.current, tickers: new Map(store.current.tickers).set("AAA", edited) };
      })();
      await started.promise;
      const cleanup = coreConfigSyncContributor.apply!(pulled, store.context(baseline));
      const profilesBeforeAcknowledgement = store.current.config.brokerInstances;
      release.resolve();
      await Promise.all([editing, cleanup]);

      expect(profilesBeforeAcknowledgement).toEqual([signedIn, demo]);
      expect(store.current.config.brokerInstances).toEqual([demo]);
      expect(store.current.tickers.get("AAA")?.metadata).toMatchObject({ portfolios: ["main"], positions: [mainPosition] });
      expect(store.disk.get("AAA")?.metadata).toEqual(store.current.tickers.get("AAA")!.metadata);
    });

    test.each(["AAA", "NEW"])("profile cleanup rescans a saved %s row that arrives during its acknowledgement", async (symbol) => {
      const config = deviceConfig(200);
      const state = createInitialState(config);
      state.tickers = new Map([["AAA", createTestTicker("AAA", "AAA", {
        portfolios: [signedInId], positions: [signedInPosition(3)], watchlists: ["watchlist"],
      })]]);
      const baseline = await coreConfigSyncContributor.collect({ state });
      const pulled = await coreConfigSyncContributor.collect({ state: createInitialState({
        ...config, brokerInstances: [demo], portfolios: config.portfolios.filter((portfolio) => portfolio.id !== signedInId),
      }) });
      const store = deviceStore(state);
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let paused = false;
      store.beforeWrite = async () => {
        if (paused) return;
        paused = true;
        started.resolve();
        await release.promise;
      };
      const cleanup = coreConfigSyncContributor.apply!(pulled, store.context(baseline));
      await started.promise;
      const edited = createTestTicker(symbol, symbol, {
        portfolios: [signedInId, "main"], positions: [signedInPosition(3), mainPosition], watchlists: ["watchlist"],
      });
      const editing = (async () => {
        await store.repository.saveTicker(edited);
        store.current = { ...store.current, tickers: new Map(store.current.tickers).set(symbol, edited) };
      })();
      release.resolve();
      await Promise.all([editing, cleanup]);

      expect(store.current.config.brokerInstances).toEqual([demo]);
      expect(store.current.tickers.get(symbol)?.metadata).toMatchObject({ portfolios: ["main"], positions: [mainPosition] });
      for (const [tickerSymbol, ticker] of store.current.tickers) {
        expect(ticker.metadata.positions.some((position) => position.brokerInstanceId === signedIn.id)).toBe(false);
        expect(store.disk.get(tickerSymbol)?.metadata).toEqual(ticker.metadata);
      }
    });

    test.each(["save", "delete"])("profile cleanup retries a failed %s before committing the profile removal", async (failedWrite) => {
      const config = deviceConfig(200);
      const state = createInitialState(config);
      state.tickers = new Map(["AAA", "BBB"].map((symbol) => [symbol, createTestTicker(symbol, symbol, {
        portfolios: [signedInId], positions: [signedInPosition(3)],
        watchlists: symbol === "AAA" || failedWrite === "save" ? ["watchlist"] : [],
      })]));
      const originalB = state.tickers.get("BBB")!;
      const baseline = await coreConfigSyncContributor.collect({ state });
      const pulled = await coreConfigSyncContributor.collect({ state: createInitialState({
        ...config, brokerInstances: [demo], portfolios: config.portfolios.filter((portfolio) => portfolio.id !== signedInId),
      }) });
      const store = deviceStore(state);
      let failed = false;
      store.beforeWrite = (kind, symbol) => {
        if (failed || kind !== failedWrite || symbol !== "BBB") return;
        failed = true;
        throw new Error("Ticker write unavailable");
      };

      await expect(coreConfigSyncContributor.apply!(pulled, store.context(baseline))).rejects.toThrow("Ticker write unavailable");
      await flushPendingPersistence();
      expect(store.current.config.brokerInstances).toEqual([signedIn, demo]);
      expect(store.current.config.portfolios).toContainEqual(config.portfolios.find((portfolio) => portfolio.id === signedInId)!);
      expect(store.current.tickers.get("BBB")).toBe(originalB);
      expect(store.disk.get("BBB")).toBe(originalB);
      expect(configSaves.every((saved) => saved.brokerInstances.some((instance) => instance.id === signedIn.id))).toBe(true);

      // A failed pull has not advanced the baseline; retry the same removal against its live state.
      await coreConfigSyncContributor.apply!(pulled, store.context(baseline));
      await flushPendingPersistence();
      const reloaded = createInitialState(JSON.parse(JSON.stringify(configSaves.at(-1)!)));
      reloaded.tickers = new Map([...store.disk].map(([symbol, ticker]) => [symbol, JSON.parse(JSON.stringify(ticker)) as TickerRecord]));
      expect(reloaded.config.brokerInstances).toEqual([demo]);
      expect(reloaded.config.portfolios.some((portfolio) => portfolio.id === signedInId)).toBe(false);
      expect(reloaded.tickers.get("AAA")?.metadata).toMatchObject({ portfolios: [], positions: [], watchlists: ["watchlist"] });
      if (failedWrite === "save") expect(reloaded.tickers.get("BBB")?.metadata).toMatchObject({ portfolios: [], positions: [], watchlists: ["watchlist"] });
      else expect(reloaded.tickers.has("BBB")).toBe(false);
      expect([...reloaded.tickers]).toEqual(JSON.parse(JSON.stringify([...store.current.tickers])));
    });

    test.each(["AAA", "NEW"])("profile cleanup retries a late %s row after its config acknowledgement", async (symbol) => {
      const config = deviceConfig(200);
      const state = createInitialState(config);
      state.tickers = new Map([["AAA", createTestTicker("AAA", "AAA", {
        portfolios: [signedInId], positions: [signedInPosition(3)], watchlists: ["watchlist"],
      })]]);
      const baseline = await coreConfigSyncContributor.collect({ state });
      const pulled = await coreConfigSyncContributor.collect({ state: createInitialState({
        ...config, brokerInstances: [demo], portfolios: config.portfolios.filter((portfolio) => portfolio.id !== signedInId),
      }) });
      const store = deviceStore(state);
      const configStarted = Promise.withResolvers<void>();
      const releaseConfig = Promise.withResolvers<void>();
      spyOn(configStore, "saveConfig").mockImplementationOnce(async (saved) => {
        configSaves.push(saved);
        configStarted.resolve();
        await releaseConfig.promise;
      });
      const cleanup = coreConfigSyncContributor.apply!(pulled, store.context(baseline));
      await configStarted.promise;
      const edited = createTestTicker(symbol, symbol, {
        portfolios: [signedInId, "main"], positions: [signedInPosition(3), mainPosition], watchlists: ["watchlist"],
      });
      await store.repository.saveTicker(edited);
      store.current = { ...store.current, tickers: new Map(store.current.tickers).set(symbol, edited) };
      let failed = false;
      store.beforeWrite = (kind, writtenSymbol) => {
        if (failed || kind !== "save" || writtenSymbol !== symbol) return;
        failed = true;
        throw new Error("Late cleanup write unavailable");
      };
      releaseConfig.resolve();

      const error = await cleanup.then(() => null, (error: unknown) => error);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe("Late cleanup write unavailable");
      expect(store.current.config.brokerInstances).toEqual([signedIn, demo]);
      expect(store.current.tickers.get(symbol)).toBe(edited);
      expect(store.disk.get(symbol)).toBe(edited);

      await flushPendingPersistence();
      expect(configSaves.at(-1)?.brokerInstances).toEqual([signedIn, demo]);
      store.current = createInitialState(JSON.parse(JSON.stringify(configSaves.at(-1)!)));
      store.current.tickers = new Map([...store.disk].map(([tickerSymbol, ticker]) => [tickerSymbol, JSON.parse(JSON.stringify(ticker)) as TickerRecord]));

      await coreConfigSyncContributor.apply!(pulled, store.context(baseline));
      await flushPendingPersistence();
      const reloaded = createInitialState(JSON.parse(JSON.stringify(configSaves.at(-1)!)));
      reloaded.tickers = new Map([...store.disk].map(([tickerSymbol, ticker]) => [tickerSymbol, JSON.parse(JSON.stringify(ticker)) as TickerRecord]));
      expect(reloaded.config.brokerInstances).toEqual([demo]);
      expect(reloaded.config.portfolios.some((portfolio) => portfolio.id === signedInId)).toBe(false);
      expect(reloaded.tickers.get(symbol)?.metadata).toMatchObject({ portfolios: ["main"], positions: [mainPosition] });
      expect([...reloaded.tickers]).toEqual(JSON.parse(JSON.stringify([...store.current.tickers])));
    });

    test.each([true, false])("profile cleanup keeps config additions made during its write (profile merge marker %s)", async (mergedById) => {
      const config = deviceConfig(200);
      const state = createInitialState(config);
      state.tickers = new Map([["AAA", createTestTicker("AAA", "AAA", {
        portfolios: [signedInId], positions: [signedInPosition(3)], watchlists: ["watchlist"],
      })]]);
      const baseline = await coreConfigSyncContributor.collect({ state });
      const payload = await coreConfigSyncContributor.collect({ state: createInitialState({
        ...config, brokerInstances: [demo], portfolios: config.portfolios.filter((portfolio) => portfolio.id !== signedInId),
      }) }) as Record<string, unknown>;
      const { brokerInstancesMergedById: _mergeMarker, ...legacyPayload } = payload;
      const store = deviceStore(state);
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let paused = false;
      store.beforeWrite = async () => {
        if (paused) return;
        paused = true;
        started.resolve();
        await release.promise;
      };
      const cleanup = coreConfigSyncContributor.apply!(mergedById ? payload : legacyPayload, store.context(baseline));
      await started.promise;
      const addedProfile = { id: "new-demo", brokerType: "demo", label: "New account", config: {} };
      const addedWatchlist = { id: "new-list", name: "New list" };
      store.current = { ...store.current, config: { ...store.current.config,
        brokerInstances: [...store.current.config.brokerInstances, addedProfile],
        watchlists: [...store.current.config.watchlists, addedWatchlist],
        pluginConfig: { ...store.current.config.pluginConfig, example: { display: "compact" } },
      } };
      release.resolve();
      await cleanup;
      await flushPendingPersistence();

      expect(store.current.config.brokerInstances).toEqual([demo, addedProfile]);
      expect(store.current.config.portfolios.some((portfolio) => portfolio.id === signedInId)).toBe(false);
      expect(store.current.config.watchlists).toContainEqual(addedWatchlist);
      expect(store.current.config.pluginConfig.example).toEqual({ display: "compact" });
      expect(configSaves.at(-1)).toEqual(store.current.config);
      expect(store.disk.get("AAA")?.metadata).toEqual(store.current.tickers.get("AAA")!.metadata);
    });

    // The device that holds the signed-in account pulls what a device that was
    // away pushed: its own old copies of these rows, before sign-in, with the
    // positions of a profile removed since.
    test("a pull of an older copy leaves this device's broker positions alone and brings no leftovers of removed profiles", async () => {
      const config = deviceConfig(200);
      const state = createInitialState(config);
      state.tickers = new Map([
        ["AAA", createTestTicker("AAA", "AAA", { portfolios: [signedInId], positions: [signedInPosition(10)] })],
        ["BBB", createTestTicker("BBB", "BBB", {
          portfolios: [signedInId, demoId, "main"],
          positions: [signedInPosition(3), demoPosition(7), mainPosition],
        })],
        ["CCC", createTestTicker("CCC", "CCC", { portfolios: [signedInId], positions: [signedInPosition(5)] })],
        ["EEE", createTestTicker("EEE", "EEE", { portfolios: [goneId], watchlists: ["watchlist"], positions: [gonePosition(1)] })],
      ]);
      const pushed = await coreCollectionsSyncContributor.collect({ state });

      const away = createInitialState(deviceConfig(200));
      away.tickers = new Map([
        ["AAA", createTestTicker("AAA", "AAA", { portfolios: [goneId], positions: [gonePosition(8)] })],
        ["BBB", createTestTicker("BBB", "BBB", { portfolios: [goneId, demoId, "main"], positions: [gonePosition(2), demoPosition(7), mainPosition] })],
        ["CCC", state.tickers.get("CCC")!],
        ["DDD", createTestTicker("DDD", "DDD", { portfolios: [goneId], positions: [gonePosition(6)] })],
      ]);
      const pulled = await coreCollectionsSyncContributor.collect({ state: away });

      const { state: after, saved } = await pull(state, pulled, pushed);

      expect(after.tickers.get("AAA")?.metadata).toMatchObject({ portfolios: [signedInId], positions: [signedInPosition(10)] });
      expect(after.tickers.get("BBB")?.metadata).toMatchObject({
        portfolios: [signedInId, demoId, "main"],
        positions: [signedInPosition(3), demoPosition(7), mainPosition],
      });
      expect(after.tickers.has("DDD")).toBe(false);
      // Already here: the leftover goes, the ticker's own place in a watchlist stays.
      expect(after.tickers.get("EEE")?.metadata).toMatchObject({ portfolios: [], positions: [], watchlists: ["watchlist"] });
      expect(saved.sort()).toEqual(["EEE"]);
    });

    // The device that was away, started again, pulls what the signed-in one pushed.
    test("a device back from a while away takes the rows it never changed, and a newer broker sync replaces its positions", async () => {
      const elsewhere = createInitialState(deviceConfig(300));
      elsewhere.tickers = new Map([
        ["AAA", createTestTicker("AAA", "AAA", { portfolios: [signedInId], positions: [signedInPosition(10)] })],
        ["BBB", createTestTicker("BBB", "BBB", { portfolios: [signedInId, "main"], positions: [signedInPosition(3), mainPosition] })],
      ]);
      const pulled = await coreCollectionsSyncContributor.collect({ state: elsewhere });

      const state = createInitialState(deviceConfig(200));
      state.tickers = new Map([
        ["AAA", createTestTicker("AAA", "AAA", { portfolios: [goneId], positions: [gonePosition(8)] })],
        ["BBB", createTestTicker("BBB", "BBB", { portfolios: [signedInId, demoId, "main"], positions: [signedInPosition(3), demoPosition(7), mainPosition] })],
        // Sold since: the newer sync elsewhere no longer reports it.
        ["CCC", createTestTicker("CCC", "CCC", { portfolios: [signedInId], watchlists: ["watchlist"], positions: [signedInPosition(5)] })],
      ]);
      // What this device pushed before it closed, as read back from storage at launch.
      const pushed = JSON.parse(JSON.stringify(await coreCollectionsSyncContributor.collect({ state })));

      const { state: after } = await pull(state, pulled, pushed);

      // Without the profile: that never leaves the device that imported it.
      expect(after.tickers.get("AAA")?.metadata).toMatchObject({ portfolios: [signedInId], positions: [{ portfolio: signedInId, shares: 10, broker: "signed-in" }] });
      // Elsewhere does not hold this device's other broker portfolio: it stays.
      expect(after.tickers.get("BBB")?.metadata).toMatchObject({
        portfolios: [signedInId, demoId, "main"],
        positions: [signedInPosition(3), demoPosition(7), mainPosition],
      });
      expect(after.tickers.get("CCC")?.metadata).toMatchObject({ portfolios: [], positions: [], watchlists: ["watchlist"] });
    });

    test("a newer broker sync preserves hand-entered lots in pulled and omitted rows", async () => {
      const state = createInitialState(deviceConfig(200));
      const manual = { ...mainPosition, portfolio: signedInId };
      state.tickers = new Map(["AAA", "BBB"].map((symbol) => [symbol, createTestTicker(symbol, symbol, {
        portfolios: [signedInId], positions: symbol === "BBB" ? [signedInPosition(3), manual] : [signedInPosition(3)],
      })]));
      const pushed = await coreCollectionsSyncContributor.collect({ state });
      const aaa = state.tickers.get("AAA")!;
      state.tickers.set("AAA", { ...aaa, metadata: { ...aaa.metadata, positions: [...aaa.metadata.positions, manual] } });
      const elsewhere = createInitialState(deviceConfig(300));
      elsewhere.tickers = new Map([["AAA", createTestTicker("AAA", "AAA", {
        portfolios: [signedInId], positions: [signedInPosition(8)],
      })]]);
      const pulled = await coreCollectionsSyncContributor.collect({ state: elsewhere });

      const { state: after } = await pull(state, pulled, pushed);

      expect(after.tickers.get("AAA")?.metadata).toMatchObject({ portfolios: [signedInId], positions: [signedInPosition(8), manual] });
      expect(after.tickers.get("BBB")?.metadata).toMatchObject({ portfolios: [signedInId], positions: [manual] });
    });

    test("a first pull keeps manual lots from both devices without counting a shared lot twice", async () => {
      const manual = { ...mainPosition, portfolio: signedInId };
      const state = createInitialState(deviceConfig(200));
      state.tickers = new Map([["AAA", createTestTicker("AAA", "AAA", {
        portfolios: [signedInId], positions: [signedInPosition(3), manual, manual],
      })]]);
      const elsewhere = createInitialState(deviceConfig(300));
      elsewhere.tickers = new Map([["AAA", createTestTicker("AAA", "AAA", {
        portfolios: [signedInId], positions: [signedInPosition(8), manual, { ...manual, shares: 6 }],
      })]]);
      const pulled = await coreCollectionsSyncContributor.collect({ state: elsewhere });

      const { state: after } = await pull(state, pulled, null);

      expect(after.tickers.get("AAA")?.metadata.positions).toMatchObject([
        signedInPosition(8), manual, manual, { ...manual, shares: 6 },
      ]);
    });

    test.each([100, 300])("hand-entered lots merge independently of a broker sync at %d", async (remoteSyncedAt) => {
      const manual = { ...mainPosition, portfolio: signedInId };
      const state = createInitialState(deviceConfig(200));
      const symbols = ["UNCHANGED", "EDITED", "DELETED"];
      state.tickers = new Map(symbols.map((symbol) => [symbol, createTestTicker(symbol, symbol, {
        portfolios: [signedInId], positions: [signedInPosition(3), manual],
      })]));
      const pushed = await coreCollectionsSyncContributor.collect({ state });
      state.tickers = new Map([...state.tickers].map(([symbol, ticker]) => [symbol, {
        ...ticker, metadata: { ...ticker.metadata, positions: [signedInPosition(3),
          ...(symbol === "DELETED" ? [] : [{ ...manual, shares: symbol === "EDITED" ? 9 : manual.shares }]),
        ] },
      }]));
      const elsewhere = createInitialState(deviceConfig(remoteSyncedAt));
      elsewhere.tickers = new Map(symbols.map((symbol) => [symbol, createTestTicker(symbol, symbol, {
        portfolios: [signedInId], positions: [signedInPosition(8), { ...manual, shares: 6 }],
      })]));
      const pulled = await coreCollectionsSyncContributor.collect({ state: elsewhere });

      const { state: after } = await pull(state, pulled, pushed);

      for (const symbol of symbols) {
        expect(after.tickers.get(symbol)?.metadata.positions).toMatchObject([
          signedInPosition(remoteSyncedAt > 200 ? 8 : 3),
          ...(symbol === "DELETED" ? [] : [{ ...manual, shares: symbol === "EDITED" ? 9 : 6 }]),
        ]);
      }
    });

    test("a row edited while the pull writes its rows keeps the edit on disk", async () => {
      const config = deviceConfig(200);
      const state = createInitialState(config);
      state.tickers = new Map([
        ["AAA", createTestTicker("AAA", "AAA", { portfolios: ["main"], positions: [mainPosition] })],
        ["BBB", createTestTicker("BBB", "BBB", { portfolios: ["main"], positions: [mainPosition] })],
      ]);
      const pushed = await coreCollectionsSyncContributor.collect({ state });
      const elsewhere = createInitialState(config);
      elsewhere.tickers = new Map([
        ["AAA", createTestTicker("AAA", "AAA", { portfolios: ["main"], positions: [{ ...mainPosition, shares: 5 }] })],
        ["BBB", createTestTicker("BBB", "BBB", { portfolios: ["main"], positions: [{ ...mainPosition, shares: 6 }] })],
      ]);
      const pulled = await coreCollectionsSyncContributor.collect({ state: elsewhere });

      const store = deviceStore(state);
      const edited = createTestTicker("BBB", "BBB", { portfolios: ["main"], positions: [{ ...mainPosition, shares: 9 }] });
      store.duringFirstWrite = () => {
        store.current = { ...store.current, tickers: new Map(store.current.tickers).set("BBB", edited) };
        store.disk.set("BBB", edited);
      };
      await coreCollectionsSyncContributor.apply?.(pulled, store.context(pushed));

      expect(store.disk.get("AAA")?.metadata.positions).toMatchObject([{ shares: 5 }]);
      expect(store.disk.get("BBB")).toBe(edited);
      expect(store.current.tickers.get("BBB")).toBe(edited);
    });

    test("a pulled copy without its ticker list keeps this device's broker positions", async () => {
      const state = createInitialState(deviceConfig(200));
      state.tickers = new Map([["AAA", createTestTicker("AAA", "AAA", { portfolios: [signedInId], positions: [signedInPosition(10)] })]]);
      const pushed = await coreCollectionsSyncContributor.collect({ state });
      const { tickers: _tickers, ...withoutTickers } = await coreCollectionsSyncContributor.collect({ state: createInitialState(deviceConfig(300)) }) as Record<string, unknown>;

      const { state: after, saved } = await pull(state, withoutTickers, pushed);

      expect(after.tickers.get("AAA")?.metadata).toMatchObject({ portfolios: [signedInId], positions: [signedInPosition(10)] });
      expect(saved).toEqual([]);
    });

    // A holding changed on both sides since the last sync keeps this device's
    // copy, as whole rows did before (it is pushed next); a holding only the
    // other side changed comes in, where the whole pulled row used to be dropped.
    test("a position edited here and elsewhere keeps this device's edit, and takes what only the other side changed", async () => {
      const config = deviceConfig(200);
      config.portfolios = [...config.portfolios, { id: "growth", name: "Growth", currency: "USD" }];
      const growthPosition = { portfolio: "growth", shares: 1, avgCost: 70, currency: "USD", broker: "manual" };
      const synced = createInitialState(config);
      synced.tickers = new Map([["AAA", createTestTicker("AAA", "AAA", { portfolios: ["main", "growth"], positions: [mainPosition, growthPosition] })]]);
      const pushed = await coreCollectionsSyncContributor.collect({ state: synced });
      const elsewhere = createInitialState(config);
      elsewhere.tickers = new Map([["AAA", createTestTicker("AAA", "AAA", {
        portfolios: ["main", "growth"],
        positions: [{ ...mainPosition, shares: 6 }, { ...growthPosition, shares: 3 }],
      })]]);
      const pulled = await coreCollectionsSyncContributor.collect({ state: elsewhere });

      const state = createInitialState(config);
      state.tickers = new Map([["AAA", createTestTicker("AAA", "AAA", { portfolios: ["main", "growth"], positions: [{ ...mainPosition, shares: 5 }, growthPosition] })]]);
      const { state: after } = await pull(state, pulled, pushed);

      expect(after.tickers.get("AAA")?.metadata.positions).toMatchObject([{ portfolio: "main", shares: 5 }, { portfolio: "growth", shares: 3 }]);
    });

    test("an older pulled copy leaves what a disabled profile holds here", async () => {
      const config = deviceConfig(200);
      config.brokerInstances = [signedIn, { ...demo, enabled: false }];
      const state = createInitialState(config);
      state.tickers = new Map([["BBB", createTestTicker("BBB", "BBB", { portfolios: [demoId, "main"], positions: [demoPosition(7), mainPosition] })]]);
      const pushed = await coreCollectionsSyncContributor.collect({ state });
      const elsewhere = createInitialState({
        ...config,
        portfolios: config.portfolios.map((portfolio) => portfolio.id === demoId ? { ...portfolio, lastSyncedAt: 50 } : portfolio),
      });
      elsewhere.tickers = new Map([["BBB", createTestTicker("BBB", "BBB", { portfolios: ["main"], positions: [mainPosition] })]]);
      const pulled = await coreCollectionsSyncContributor.collect({ state: elsewhere });

      const { state: after } = await pull(state, pulled, pushed);

      expect(after.tickers.get("BBB")?.metadata).toMatchObject({ portfolios: [demoId, "main"], positions: [demoPosition(7), mainPosition] });
    });

    test("a full pull keeps the positions of a broker portfolio its config brings from elsewhere", async () => {
      const schwab = { id: "schwab-1", brokerType: "schwab", label: "Schwab", config: {} };
      const schwabId = "broker:schwab-1:S1";
      const local = deviceConfig(200);
      const elsewhereConfig = {
        ...local,
        brokerInstances: [...local.brokerInstances, schwab],
        portfolios: [...local.portfolios, { id: schwabId, name: "S1", currency: "USD", brokerId: "schwab", brokerInstanceId: "schwab-1", brokerAccountId: "S1", lastSyncedAt: 300 }],
      };
      const elsewhere = createInitialState(elsewhereConfig);
      elsewhere.tickers = new Map([["SSS", createTestTicker("SSS", "SSS", {
        portfolios: [schwabId],
        positions: [{ portfolio: schwabId, shares: 4, broker: "schwab", brokerInstanceId: "schwab-1", brokerAccountId: "S1" }],
      })]]);
      const pulledConfig = __syncContributorInternalsForTests.collectCoreConfigPayload(elsewhereConfig);
      const pulledCollections = await coreCollectionsSyncContributor.collect({ state: elsewhere });
      const snapshot = {
        contributors: {
          [coreConfigSyncContributor.id]: { schemaVersion: 1, updatedAt: "2026-10-01T00:00:00.000Z", payload: pulledConfig },
          [coreCollectionsSyncContributor.id]: { schemaVersion: 1, updatedAt: "2026-10-01T00:00:00.000Z", payload: pulledCollections },
        },
      };

      const state = createInitialState(local);
      const store = deviceStore(state);
      const lastSynced = __syncContributorInternalsForTests.collectCoreConfigPayload(local);
      await coreConfigSyncContributor.apply?.(pulledConfig, store.context(lastSynced, snapshot));
      await coreCollectionsSyncContributor.apply?.(pulledCollections, store.context(await coreCollectionsSyncContributor.collect({ state }), snapshot));

      expect(store.current.config.portfolios.map((portfolio) => portfolio.id)).toContain(schwabId);
      expect(store.current.tickers.get("SSS")?.metadata).toMatchObject({ portfolios: [schwabId], positions: [{ portfolio: schwabId, shares: 4 }] });
      expect(store.saved).toEqual(["SSS"]);
    });

    test("a portfolio without a sync stamp on one side merges as one never synced there", async () => {
      const config = deviceConfig(200);
      // Synced here but not stamped in the pull; stamped in the pull but never synced here.
      config.portfolios = config.portfolios.map((portfolio) => portfolio.id === demoId ? { ...portfolio, lastSyncedAt: undefined } : portfolio);
      const state = createInitialState(config);
      state.tickers = new Map([["AAA", createTestTicker("AAA", "AAA", { portfolios: [signedInId, demoId], positions: [signedInPosition(10), demoPosition(7)] })]]);
      const pushed = await coreCollectionsSyncContributor.collect({ state });
      const elsewhere = createInitialState({
        ...config,
        portfolios: config.portfolios.map((portfolio) => ({ ...portfolio, lastSyncedAt: portfolio.id === demoId ? 300 : undefined })),
      });
      elsewhere.tickers = new Map([["AAA", createTestTicker("AAA", "AAA", { portfolios: [signedInId, demoId], positions: [signedInPosition(1), demoPosition(2)] })]]);
      const pulled = await coreCollectionsSyncContributor.collect({ state: elsewhere });

      const { state: after } = await pull(state, pulled, pushed);

      expect(after.tickers.get("AAA")?.metadata.positions).toMatchObject([
        { portfolio: signedInId, shares: 10 },
        { portfolio: demoId, shares: 2 },
      ]);
    });
  });

  // Aries runs with Cloud on. Its accounts sync like any broker's, so roundups, alerts, mobile and
  // Ask Gloom see them, but the quotes and bars it supplies never leave the device (its terms). A
  // user can still keep one connection's data on the device.
  function ariesState(keepOnDevice?: boolean) {
    const config = createDefaultConfig("/tmp/gloomberb-sync-local-only-test");
    config.layouts.forEach((tab, i) => { tab.id = `tab-${i}`; });
    const aries = { id: "aries-sim", brokerType: "aries", label: "Aries", config: { clientSecret: "secret" }, enabled: true, lastSyncedAt: 1, ...(keepOnDevice ? { localOnly: true } : {}) };
    config.brokerInstances = [aries, { id: "ibkr-main", brokerType: "ibkr", label: "IBKR", connectionMode: "gateway", config: {}, enabled: true, lastSyncedAt: 1 }];
    const ariesAccount = { id: "broker:aries-sim:SIM1", name: "SIM1", currency: "USD", brokerId: "aries", brokerInstanceId: "aries-sim", brokerAccountId: "SIM1" };
    const ibkrAccount = { id: "broker:ibkr-main:U1", name: "U1", currency: "USD", brokerId: "ibkr", brokerInstanceId: "ibkr-main", brokerAccountId: "U1" };
    config.portfolios = [config.portfolios[0]!, ariesAccount, ibkrAccount];
    config.watchlists = [{ id: "tech", name: "Tech" }];
    const ariesHeld = (shares: number) => ({ portfolio: ariesAccount.id, shares, broker: "aries", brokerInstanceId: "aries-sim", brokerAccountId: "SIM1" });
    const state = createInitialState(config);
    state.tickers = new Map([
      ["NVDA", createTestTicker("NVDA", "NVIDIA", { portfolios: [ariesAccount.id], watchlists: ["tech"], positions: [ariesHeld(2)] })],
      ["SPY", createTestTicker("SPY", "SPDR S&P 500", { portfolios: [ariesAccount.id], positions: [ariesHeld(21)] })],
      ["AAPL", createTestTicker("AAPL", "Apple", {
        portfolios: [ariesAccount.id, ibkrAccount.id],
        positions: [ariesHeld(5), { portfolio: ibkrAccount.id, shares: 7, broker: "ibkr", brokerInstanceId: "ibkr-main" }],
      })],
    ]);
    const bars = [{ date: new Date("2026-10-13T20:00:00Z"), close: 700 }, { date: new Date("2026-10-19T20:00:00Z"), close: 760 }];
    const quoted = (symbol: string, price: number, providerId: string, priceHistorySourceKey?: string) => createTestFinancials({
      quote: { symbol, price, currency: "USD", change: 1, changePercent: 1, lastUpdated: Date.parse("2026-10-20T15:00:00Z"), providerId },
      priceHistory: bars, ...(priceHistorySourceKey ? { priceHistorySourceKey } : {}),
    });
    state.financials = new Map([
      ["NVDA", quoted("NVDA", 217.74, "aries")],
      // Cloud's quote over Aries's bars: the price goes up, the week's move from those bars does not.
      ["SPY", quoted("SPY", 771.45, "gloomberb-cloud", "broker:aries:aries-sim")],
      ["AAPL", quoted("AAPL", 342.97, "gloomberb-cloud", "provider:gloomberb-cloud")],
    ]);
    state.brokerAccounts = {
      "aries-sim": [{ accountId: "SIM1", name: "SIM1", currency: "USD", netLiquidation: 100_000 }],
      "ibkr-main": [{ accountId: "U1", name: "U1", currency: "USD", netLiquidation: 2_000 }],
    } as typeof state.brokerAccounts;
    return { config, state, ariesAccount };
  }
  const isLocalMarketData = (providerId: string) => providerId === "aries";
  const tickersOf = (collections: any) => new Map<string, any>(collections.tickers.map((ticker: { ticker: string }) => [ticker.ticker, ticker]));

  test("a broker's accounts sync like any other's, while the quotes and bars of one that keeps its market data local never do", async () => {
    const { state } = ariesState();
    const config = await coreConfigSyncContributor.collect({ state }) as any;
    const collections = await coreCollectionsSyncContributor.collect({ state, isLocalMarketData }) as any;

    expect(config.brokerInstances.map((instance: { id: string }) => instance.id)).toEqual(["aries-sim", "ibkr-main"]);
    expect(JSON.stringify(config)).not.toContain("secret");
    expect(collections.portfolios.map((portfolio: { id: string }) => portfolio.id)).toEqual(["main", "broker:aries-sim:SIM1", "broker:ibkr-main:U1"]);
    expect(Object.keys(collections.accountsByPortfolio)).toEqual(["broker:aries-sim:SIM1", "broker:ibkr-main:U1"]);
    const tickers = tickersOf(collections);
    expect(tickers.get("SPY")).toMatchObject({ positions: [{ shares: 21, broker: "aries" }] });
    expect(tickers.get("NVDA").quote).toBeUndefined();
    expect(JSON.stringify(collections)).not.toContain("217.74");
    expect(tickers.get("SPY").quote).toMatchObject({ price: 771.45 });
    expect(tickers.get("SPY").quote.weekReferencePrice).toBeUndefined();
    expect(tickers.get("AAPL").quote).toMatchObject({ price: 342.97, weekReferencePrice: 700 });
  });

  test("a connection the user keeps on this device stays off the push: its profile, accounts and positions", async () => {
    const { state } = ariesState(true);
    state.config.portfolios = state.config.portfolios.map((entry) => ({ ...entry, targetWeights: { PATH: 5 } }));
    const config = await coreConfigSyncContributor.collect({ state }) as any;
    const weights = await portfolioSymbolWeightsSyncContributor.collect({ state }) as any;
    const collections = await coreCollectionsSyncContributor.collect({ state, isLocalMarketData }) as any;

    expect(config.brokerInstances.map((instance: { id: string }) => instance.id)).toEqual(["ibkr-main"]);
    expect(config.portfolios.map((portfolio: { id: string }) => portfolio.id)).toEqual(["main", "broker:ibkr-main:U1"]);
    expect(JSON.stringify([config, collections, weights])).not.toMatch(/aries|SIM1|217\.74/);
    expect(weights.portfolioSymbolWeights.map((entry: { id: string }) => entry.id)).toEqual(["main", "broker:ibkr-main:U1"]);
    expect(collections.portfolios.map((portfolio: { id: string }) => portfolio.id)).toEqual(["main", "broker:ibkr-main:U1"]);
    expect(Object.keys(collections.accountsByPortfolio)).toEqual(["broker:ibkr-main:U1"]);
    // SPY was only ever held there; NVDA stays for its watchlist.
    const tickers = tickersOf(collections);
    expect([...tickers.keys()].sort()).toEqual(["AAPL", "NVDA"]);
    expect(tickers.get("NVDA")).toMatchObject({ portfolios: [], positions: [], watchlists: ["tech"] });
    expect(tickers.get("AAPL")).toMatchObject({ portfolios: ["broker:ibkr-main:U1"], positions: [{ shares: 7, broker: "ibkr" }], quote: { price: 342.97 } });
  });

  test("a pull from another device keeps a connection kept on this device, and its portfolio and positions, in place", async () => {
    const { config, state, ariesAccount } = ariesState(true);
    // As the wire and the baseline store hand them back.
    const pushedConfig = JSON.parse(JSON.stringify(await coreConfigSyncContributor.collect({ state })));
    const pushedCollections = await coreCollectionsSyncContributor.collect({ state, isLocalMarketData }) as any;
    let current = state;
    const saved: TickerRecord[] = [];
    const context = (baselinePayload: unknown) => ({
      snapshot: { contributors: {} },
      baselinePayload,
      baselineState: state,
      state,
      getState: () => current,
      isCurrent: () => true,
      dispatch: (action: { type: string; config?: typeof config; tickers?: typeof state.tickers }) => {
        if (action.type === "SET_CONFIG") current = { ...current, config: action.config! };
        if (action.type === "SET_TICKERS") current = { ...current, tickers: action.tickers! };
      },
      tickerRepository: { saveTicker: async (record: TickerRecord) => { saved.push(record); }, deleteTicker: async () => {} },
    }) as unknown as Parameters<NonNullable<typeof coreConfigSyncContributor.apply>>[1];

    // This device's own copy comes back: nothing changes.
    await coreConfigSyncContributor.apply?.(pushedConfig, context(pushedConfig));
    expect(current.config).toBe(state.config);

    // Another device renamed the IBKR account and holds 9 AAPL there; an older build there pushed an Aries portfolio too.
    const renamed = { ...pushedConfig, portfolios: pushedConfig.portfolios.map((portfolio: { id: string }) => (
      portfolio.id === "broker:ibkr-main:U1" ? { ...portfolio, name: "IBKR main" } : portfolio)).concat([{ id: "broker:aries-sim:OTHER", name: "Old", currency: "USD", brokerId: "aries" }]) };
    await coreConfigSyncContributor.apply?.(renamed, context(pushedConfig));
    expect(current.config.brokerInstances.map((instance) => instance.id)).toEqual(["aries-sim", "ibkr-main"]);
    expect(current.config.portfolios.map((portfolio) => [portfolio.id, portfolio.name])).toEqual([
      ["main", config.portfolios[0]!.name], [ariesAccount.id, "SIM1"], ["broker:ibkr-main:U1", "IBKR main"],
    ]);

    const pulledTickers = pushedCollections.tickers.map((ticker: { ticker: string; positions: unknown[] }) => (
      ticker.ticker === "AAPL" ? { ...ticker, positions: [{ portfolio: "broker:ibkr-main:U1", shares: 9, broker: "ibkr" }] } : ticker));
    await coreCollectionsSyncContributor.apply?.(JSON.parse(JSON.stringify({ ...pushedCollections, tickers: pulledTickers })), context(pushedCollections));
    const aapl = saved.find((record) => record.metadata.ticker === "AAPL")!.metadata;
    expect(aapl.portfolios).toEqual([ariesAccount.id, "broker:ibkr-main:U1"]);
    expect(aapl.positions.map((position) => [position.portfolio, position.shares])).toEqual([[ariesAccount.id, 5], ["broker:ibkr-main:U1", 9]]);
    // NVDA is held only there: the pull leaves it as it is.
    expect(current.tickers.get("NVDA")!.metadata.positions).toMatchObject([{ portfolio: ariesAccount.id, shares: 2 }]);
    // A first pull, with nothing synced before to compare with, keeps them too.
    current = state;
    await coreCollectionsSyncContributor.apply?.(JSON.parse(JSON.stringify({ ...pushedCollections, tickers: pulledTickers })), context(undefined));
    expect(current.tickers.get("AAPL")!.metadata.positions.map((position) => [position.portfolio, position.shares])).toEqual([[ariesAccount.id, 5], ["broker:ibkr-main:U1", 9]]);
  });

  test("a watchlist removed elsewhere leaves no id on tickers, pulled or local", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-sync-watchlist-removal-test");
    config.watchlists = [{ id: "watchlist", name: "Watchlist" }, { id: "tech", name: "Tech" }];
    const position = { portfolio: "main", shares: 3, avgCost: 200, currency: "USD", broker: "manual" };
    const state = createInitialState(config);
    state.tickers = new Map([
      ["AAPL", createTestTicker("AAPL", "Apple", { portfolios: ["main"], watchlists: ["tech", "watchlist"], positions: [position] })],
      ["MSFT", createTestTicker("MSFT", "Microsoft", { watchlists: ["tech", "team:t1:w1"] })],
      ["NVDA", createTestTicker("NVDA", "NVIDIA", { watchlists: ["watchlist"] })],
    ]);
    const pulledConfig = __syncContributorInternalsForTests.collectCoreConfigPayload({
      ...config,
      watchlists: [{ id: "watchlist", name: "Watchlist" }],
    });
    // An older build deleted the list without clearing its tickers.
    const pulledCollections = { tickers: [state.tickers.get("AAPL")!.metadata] };

    let current = state;
    const saved: string[] = [];
    const context = {
      baselineState: state,
      state,
      getState: () => current,
      isCurrent: () => true,
      dispatch: (action: { type: string; config?: typeof config; tickers?: typeof state.tickers }) => {
        if (action.type === "SET_CONFIG") current = { ...current, config: action.config! };
        if (action.type === "SET_TICKERS") current = { ...current, tickers: action.tickers! };
      },
      tickerRepository: { saveTicker: async (record: TickerRecord) => { saved.push(record.metadata.ticker); } },
    };
    type ApplyContext = Parameters<NonNullable<typeof coreConfigSyncContributor.apply>>[1];
    await coreConfigSyncContributor.apply?.(pulledConfig, {
      ...context,
      baselinePayload: __syncContributorInternalsForTests.collectCoreConfigPayload(config),
    } as unknown as ApplyContext);
    await coreCollectionsSyncContributor.apply?.(pulledCollections, {
      ...context,
      state: current,
      baselinePayload: null,
    } as unknown as ApplyContext);

    expect(current.config.watchlists.map((watchlist) => watchlist.id)).toEqual(["watchlist"]);
    expect(saved).toEqual(["AAPL", "MSFT"]);
    expect(current.tickers.get("AAPL")?.metadata).toMatchObject({ portfolios: ["main"], watchlists: ["watchlist"], positions: [position] });
    expect(current.tickers.get("MSFT")?.metadata.watchlists).toEqual(["team:t1:w1"]);
    expect(current.tickers.get("NVDA")?.metadata.watchlists).toEqual(["watchlist"]);
  });

  test("keeps resumable onboarding local until the guide is complete", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-sync-test");
    config.onboardingComplete = false;
    config.onboardingProgress = {
      version: 1,
      stage: "account",
      path: "manual",
      portfolioId: "main",
      tickerSymbol: "AAPL",
    };

    const payload = await coreConfigSyncContributor.collect({
      state: createInitialState(config),
    }) as Record<string, unknown>;
    expect(payload).not.toHaveProperty("onboardingComplete");

    const merged = __syncContributorInternalsForTests.mergeConfigPayload(config, {
      onboardingComplete: true,
    });
    expect(merged?.onboardingComplete).toBe(false);
    expect(merged?.onboardingProgress).toEqual(config.onboardingProgress);
  });

  test("treats synced onboarding completion as a one-way signal", async () => {
    const completedConfig = createDefaultConfig("/tmp/gloomberb-sync-test");
    completedConfig.onboardingComplete = true;
    const completedPayload = await coreConfigSyncContributor.collect({
      state: createInitialState(completedConfig),
    }) as Record<string, unknown>;
    expect(completedPayload.onboardingComplete).toBe(true);

    const staleMerge = __syncContributorInternalsForTests.mergeConfigPayload(completedConfig, {
      onboardingComplete: false,
    });
    expect(staleMerge?.onboardingComplete).toBe(true);

    const incompleteConfig = createDefaultConfig("/tmp/gloomberb-sync-test");
    incompleteConfig.onboardingComplete = false;
    const incompletePayload = await coreConfigSyncContributor.collect({
      state: createInitialState(incompleteConfig),
    }) as Record<string, unknown>;
    expect(incompletePayload).not.toHaveProperty("onboardingComplete");
  });

  test("ignores malformed synced layout collections", () => {
    const config = createDefaultConfig("/tmp/gloomberb-sync-test");
    const merged = __syncContributorInternalsForTests.mergeConfigPayload(config, {
      layout: config.layout,
      layouts: null,
      activeLayoutIndex: 0,
    });

    expect(merged?.layout).toBe(config.layout);
    expect(merged?.layouts).toBe(config.layouts);
    expect(merged?.activeLayoutIndex).toBe(config.activeLayoutIndex);
  });

  test("syncs collection memberships and sanitized positions", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-sync-test");
    config.portfolios = [{
      id: "main",
      name: "Main",
      currency: "USD",
      brokerAccountId: "account-id",
      brokerInstanceId: "broker-id",
    }];
    config.watchlists = [{ id: "ai", name: "AI" }];
    const ticker: TickerRecord = createTestTicker("NVDA", "NVIDIA", {
      portfolios: ["main"],
      watchlists: ["ai"],
      positions: [{
        portfolio: "main",
        shares: 10,
        avgCost: 100,
        broker: "manual",
        marketValue: 1500,
        brokerAccountId: "account-id",
        brokerInstanceId: "broker-id",
        brokerContractId: 42,
      }],
      custom: { secretToken: "hidden", note: "keep" },
      tags: ["semis"],
    });
    const state = createInitialState(config);
    state.tickers = new Map([["NVDA", ticker]]);
    state.financials = new Map([[
      "NVDA",
      createTestFinancials({
        quote: {
          symbol: "NVDA",
          price: 150,
          currency: "USD",
          change: 1,
          changePercent: 2,
          lastUpdated: 1,
        },
        fundamentals: { return1Y: 0.42 },
        priceHistory: [
          { date: new Date("2026-06-23T20:00:00.000Z"), close: 125 },
          { date: new Date("2026-06-30T20:00:00.000Z"), close: 149 },
        ],
      }),
    ]]);

    const payload = await coreCollectionsSyncContributor.collect({ state });
    const serialized = JSON.stringify(payload);

    expect(serialized).toContain("NVDA");
    expect(serialized).toContain("AI");
    expect(serialized).toContain("Main");
    expect(serialized).toContain("keep");
    expect(serialized).not.toContain("account-id");
    expect(serialized).not.toContain("broker-id");
    expect(serialized).not.toContain("hidden");
    expect(serialized).not.toContain("brokerContractId");
    expect((payload as any).baseCurrency).toBe("USD");
    expect((payload as any).exchangeRates).toEqual({ USD: 1 });
    expect((payload as any).tickers[0].quote.price).toBe(150);
    expect((payload as any).tickers[0].quote.weekReferencePrice).toBe(125);
    expect((payload as any).tickers[0].quote.weekChangePercent).toBe(20);
    expect((payload as any).analyticsByPortfolio.main.oneYearReturn).toBeNull();

    const saved: TickerRecord[] = [];
    const sanitizedTickerPayload = { tickers: (payload as any).tickers };
    let current = state;
    await coreCollectionsSyncContributor.apply?.(sanitizedTickerPayload, {
      baselinePayload: sanitizedTickerPayload,
      baselineState: state,
      state,
      getState: () => current,
      isCurrent: () => true,
      dispatch: (action: { type: string; tickers?: typeof state.tickers }) => {
        if (action.type === "SET_TICKERS") current = { ...current, tickers: action.tickers! };
      },
      tickerRepository: { saveTicker: async (record: TickerRecord) => { saved.push(record); } },
    } as unknown as Parameters<NonNullable<typeof coreCollectionsSyncContributor.apply>>[1]);

    expect(saved[0]?.metadata.positions[0]).toMatchObject({
      brokerInstanceId: "broker-id",
      brokerAccountId: "account-id",
      brokerContractId: 42,
    });
  });

  test("keeps a position written while the app was closed", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-sync-position-test");
    config.portfolios = [{ id: "main", name: "Main", currency: "USD" }];
    const withoutPosition: TickerRecord = createTestTicker("NVDA", "NVIDIA", { portfolios: ["main"] });
    const syncedState = createInitialState(config);
    syncedState.tickers = new Map([["NVDA", withoutPosition]]);
    const syncedPayload = await coreCollectionsSyncContributor.collect({ state: syncedState });

    // `gloom portfolio position set` wrote this straight to the database.
    const state = createInitialState(config);
    state.tickers = new Map([["NVDA", {
      metadata: {
        ...withoutPosition.metadata,
        positions: [{ portfolio: "main", shares: 10, avgCost: 100, broker: "manual", currency: "USD" }],
      },
    }]]);

    const saved: TickerRecord[] = [];
    await coreCollectionsSyncContributor.apply?.(syncedPayload, {
      baselinePayload: syncedPayload,
      baselineState: state,
      state,
      getState: () => state,
      isCurrent: () => true,
      dispatch: () => {},
      tickerRepository: { saveTicker: async (record: TickerRecord) => { saved.push(record); } },
    } as unknown as Parameters<NonNullable<typeof coreCollectionsSyncContributor.apply>>[1]);

    expect(saved).toHaveLength(0);
    expect(state.tickers.get("NVDA")?.metadata.positions).toHaveLength(1);
  });

  test("does not publish current holdings performance as account return or unsupported basket beta", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-sync-test");
    config.baseCurrency = "USD";
    config.portfolios = [
      { id: "main", name: "Main", currency: "USD" },
      {
        id: "broker:ibkr:U123",
        name: "U123",
        currency: "USD",
        brokerId: "ibkr",
        brokerInstanceId: "ibkr",
        brokerAccountId: "U123",
      },
    ];
    config.brokerInstances = [{
      id: "ibkr",
      brokerType: "ibkr",
      label: "IBKR",
      config: {},
      enabled: true,
    }];
    const ticker = (symbol: string, portfolio: string): TickerRecord => (createTestTicker(symbol, symbol, {
      exchange: "TSE",
      currency: "JPY",
      portfolios: [portfolio],
      positions: [{
        portfolio,
        shares: 10,
        avgCost: 900,
        broker: "manual",
        currency: "JPY",
      }],
    }));
    const state = createInitialState(config);
    state.tickers = new Map([
      ["7203.T", ticker("7203.T", "main")],
      ["6758.T", ticker("6758.T", "broker:ibkr:U123")],
    ]);
    state.financials = new Map([
      ["7203.T", createTestFinancials({
        quote: { symbol: "7203.T", price: 1000, currency: "JPY", change: 0, changePercent: 0, lastUpdated: 1 },
        fundamentals: { return1Y: 0.1 },
        priceHistory: priceHistoryFromReturns([0.015, -0.0045, 0.018, 0.009, -0.006, 0.012, 0.0045, -0.003, 0.0105, 0.006, -0.0015]),
      })],
      ["6758.T", createTestFinancials({
        quote: { symbol: "6758.T", price: 1000, currency: "JPY", change: 0, changePercent: 0, lastUpdated: 1 },
        fundamentals: { return1Y: 0.2 },
        priceHistory: priceHistoryFromReturns([0.03, -0.009, 0.036, 0.018, -0.012, 0.024, 0.009, -0.006, 0.021, 0.012, -0.003]),
      })],
      ["SPY", createTestFinancials({
        quote: { symbol: "SPY", price: 100, currency: "USD", change: 0, changePercent: 0, lastUpdated: 1 },
        priceHistory: priceHistoryFromReturns([0.01, -0.003, 0.012, 0.006, -0.004, 0.008, 0.003, -0.002, 0.007, 0.004, -0.001]),
      })],
    ]);
    state.brokerAccounts = {
      ibkr: [{
        accountId: "U123",
        name: "U123",
        currency: "USD",
        source: "flex",
        netLiquidation: 1_900_000,
        grossPositionValue: 2_320_000,
        dailyPnl: 12_345,
        unrealizedPnl: 456_789,
        updatedAt: 123,
      }],
    };

    const payload = await coreCollectionsSyncContributor.collect({ state }) as any;

    expect(payload.baseCurrency).toBe("USD");
    expect(payload.analyticsByPortfolio.main.oneYearReturn).toBeNull();
    expect(payload.analyticsByPortfolio.main.spyBeta).toBeNull();
    expect(payload.analyticsByPortfolio["broker:ibkr:U123"].oneYearReturn).toBeNull();
    expect(payload.analyticsByPortfolio["broker:ibkr:U123"].spyBeta).toBeNull();
    expect(payload.accountsByPortfolio).toEqual({
      "broker:ibkr:U123": {
        currency: "USD",
        netLiquidation: 1_900_000,
        dailyPnl: 12_345,
        unrealizedPnl: 456_789,
        updatedAt: 123,
      },
    });
    expect(payload.analyticsByPortfolio.main).not.toHaveProperty("marketValue");
    expect(payload.analyticsByPortfolio.main).not.toHaveProperty("holdingsCount");
    expect(payload.analyticsByPortfolio.main).not.toHaveProperty("currency");
    expect(payload.analyticsByPortfolio.main).not.toHaveProperty("sourceLabel");

    const mainTicker = state.tickers.get("7203.T")!;
    mainTicker.metadata.currency = "USD";
    mainTicker.metadata.positions[0]!.currency = "USD";
    state.financials.get("7203.T")!.quote!.currency = "USD";
    const supported = await coreCollectionsSyncContributor.collect({ state }) as any;
    expect(supported.analyticsByPortfolio.main.spyBeta).toBeCloseTo(1.5, 5);
    expect(supported.analyticsByPortfolio.main.oneYearReturn).toBeNull();

    const cleanBenchmark = state.financials.get("SPY")!.priceHistory!;
    const benchmarkEnd = cleanBenchmark.at(-1)!;
    state.financials.get("SPY")!.priceHistory = [...cleanBenchmark.slice(0, -1), { ...benchmarkEnd, high: benchmarkEnd.close - 1 }];
    setSyncedProfileAnalytics("main", { oneYearReturn: 0.25, spyBeta: 1.4 });
    const invalidBenchmark = await coreCollectionsSyncContributor.collect({ state }) as any;
    expect(invalidBenchmark.analyticsByPortfolio.main).toEqual({ oneYearReturn: 0.25, spyBeta: null, basis: "holdings" });
    state.financials.get("SPY")!.priceHistory = cleanBenchmark;
    const cleanHolding = state.financials.get("7203.T")!.priceHistory!;
    const holdingEnd = cleanHolding.at(-1)!;
    state.financials.get("7203.T")!.priceHistory = [...cleanHolding.slice(0, -1), { ...holdingEnd, low: holdingEnd.close + 1 }];
    const invalidHolding = await coreCollectionsSyncContributor.collect({ state }) as any;
    expect(invalidHolding.analyticsByPortfolio.main).toEqual({ oneYearReturn: null, spyBeta: null, basis: null });
    state.financials.get("7203.T")!.priceHistory = cleanHolding;
    setSyncedProfileAnalytics("main", null);
    const corrected = await coreCollectionsSyncContributor.collect({ state }) as any;
    expect(corrected.analyticsByPortfolio.main.spyBeta).toBeCloseTo(1.5, 5);

    mainTicker.metadata.positions[0]!.side = "short";
    const short = await coreCollectionsSyncContributor.collect({ state }) as any;
    expect(short.analyticsByPortfolio.main.spyBeta).toBeNull();
  });

  // Each sync reuses a holding's returns while its bars are the same array;
  // a bar revised or added in place must still reach the next one.
  test("a holding's bars revised or extended in place reach the next sync's beta", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-sync-test");
    config.portfolios = [{ id: "main", name: "Main", currency: "USD" }];
    const state = createInitialState(config);
    state.tickers = new Map([["AAPL", createTestTicker("AAPL", "Apple", {
      portfolios: ["main"],
      positions: [{ portfolio: "main", shares: 10, avgCost: 100, broker: "manual", currency: "USD" }],
    })]]);
    const holding = priceHistoryFromReturns([0.03, -0.009, 0.036, 0.018, -0.012, 0.024, 0.009, -0.006, 0.021, 0.012, -0.003]);
    const benchmark = priceHistoryFromReturns([0.01, -0.003, 0.012, 0.006, -0.004, 0.008, 0.003, -0.002, 0.007, 0.004, -0.001, 0.005]);
    const quote = { symbol: "AAPL", price: 100, currency: "USD", change: 0, changePercent: 0, lastUpdated: 1 };
    state.financials = new Map([
      ["AAPL", createTestFinancials({ quote, priceHistory: holding })],
      ["SPY", createTestFinancials({ priceHistory: benchmark })],
    ]);
    const beta = async () => ((await coreCollectionsSyncContributor.collect({ state })) as any).analyticsByPortfolio.main.spyBeta as number;

    // The holding moves three times the benchmark each day.
    expect(await beta()).toBeCloseTo(3, 5);
    const close = holding.at(-1)!.close;
    holding.at(-1)!.close = close * 1.05;
    expect(await beta()).not.toBeCloseTo(3, 2);
    holding.at(-1)!.close = close;
    expect(await beta()).toBeCloseTo(3, 5);
    // A day it moves five times the benchmark.
    holding.push({ date: new Date(Date.UTC(2026, 5, 13, 20)), close: close * 1.025 });
    expect(await beta()).not.toBeCloseTo(3, 2);
  });

  test("values holdings in a non-USD base currency with the loaded exchange rates", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-sync-test");
    config.baseCurrency = "EUR";
    config.portfolios = [{ id: "main", name: "Main", currency: "EUR" }];
    const state = createInitialState(config);
    state.tickers = new Map([["NVDA", {
      metadata: {
        ticker: "NVDA", exchange: "NASDAQ", currency: "USD", name: "NVIDIA",
        portfolios: ["main"], watchlists: [], custom: {}, tags: [],
        positions: [{ portfolio: "main", shares: 10, avgCost: 100, broker: "manual", currency: "USD" }],
      },
    }]]);
    const history = (returns: number[]) => ({
      quote: { symbol: "", price: 100, currency: "USD", change: 0, changePercent: 0, lastUpdated: 1 },
      priceHistory: priceHistoryFromReturns(returns), annualStatements: [], quarterlyStatements: [],
    });
    state.financials = new Map([
      ["NVDA", history([0.015, -0.0045, 0.018, 0.009, -0.006, 0.012, 0.0045, -0.003, 0.0105, 0.006, -0.0015])],
      ["SPY", history([0.01, -0.003, 0.012, 0.006, -0.004, 0.008, 0.003, -0.002, 0.007, 0.004, -0.001])],
    ]);
    const requested: string[] = [];
    setSharedMarketDataCoordinator(new MarketDataCoordinator(createTestDataProvider({
      getExchangeRate: async (currency) => { requested.push(currency); return 1.1; },
    })));
    try {
      const payload = await coreCollectionsSyncContributor.collect({ state }) as any;
      expect(payload.analyticsByPortfolio.main.spyBeta).toBeCloseTo(1.5, 5);
      expect(requested).toEqual(["EUR"]);
    } finally {
      setSharedMarketDataCoordinator(null);
    }
  });

  test("redaction removes nested credential-shaped fields", () => {
    const sanitized = __syncContributorInternalsForTests.sanitizeUnknown({
      nested: {
        refreshToken: "nope",
        publicValue: "ok",
      },
    });

    expect(sanitized).toEqual({ nested: { publicValue: "ok" } });
  });

  test("uses preview-computed profile analytics without exposing values", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-sync-test");
    config.portfolios = [{ id: "preview", name: "Preview", currency: "USD" }];
    const state = createInitialState(config);

    setSyncedProfileAnalytics("preview", { oneYearReturn: 0.25, spyBeta: 1.4 });
    const payload = await coreCollectionsSyncContributor.collect({ state }) as any;
    setSyncedProfileAnalytics("preview", null);

    expect(payload.analyticsByPortfolio.preview).toEqual({
      oneYearReturn: 0.25,
      spyBeta: 1.4,
      basis: "holdings",
    });
    expect(payload.analyticsByPortfolio.preview).not.toHaveProperty("marketValue");
  });

  test("preserves pulled profile analytics before local market data is ready", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-sync-test");
    config.portfolios = [{ id: "main", name: "Main", currency: "USD" }];
    const state = createInitialState(config);

    await coreCollectionsSyncContributor.apply?.({
      analyticsByPortfolio: {
        main: { oneYearReturn: 0.27, spyBeta: 1.1 },
      },
      tickers: [],
    }, {
      snapshot: {
        schemaVersion: 1,
        appId: "gloomberb",
        clientId: "test-client",
        createdAt: "2026-07-21T22:03:59.832Z",
        contributors: {},
      },
      baselineState: state,
      state,
      getState: () => state,
      isCurrent: () => true,
      dispatch: () => {},
      tickerRepository: {} as never,
    });

    const payload = await coreCollectionsSyncContributor.collect({ state }) as any;
    setSyncedProfileAnalytics("main", null);

    expect(payload.analyticsByPortfolio.main).toEqual({
      oneYearReturn: 0.27,
      spyBeta: 1.1,
      basis: "holdings",
    });
  });
  test("lots an older build pushes under a suffixed key again merge into the listing's row on the pull, each once, with the target that names them", async () => {
    const lot = (shares: number, avgCost: number, extra: Partial<TickerPosition> = {}): TickerPosition => ({
      portfolio: "savings", shares, avgCost, currency: "TRY", broker: "manual", ...extra,
    });
    // An older client sends back the bond lot without its price basis.
    const merged = lot(50, 98.5, { dateAcquired: "2025-03-01", priceBasis: "percent-of-par" });
    const bist = { exchange: "BIST", currency: "TRY", portfolios: ["savings"] };
    const config = createDefaultConfig(":memory:");
    config.portfolios = [{ id: "savings", name: "Savings", currency: "TRY", targetWeights: { "GARAN.IS:BIST": 10 } }];
    // This device merged GARAN.IS:BIST into GARAN at launch, and pushed GARAN.
    const launch = mergeSuffixedListings([
      createTestTicker("GARAN.IS:BIST", "Garanti", { ...bist, positions: [merged] }),
      createTestTicker("GARAN", "Garanti", { ...bist, positions: [lot(100, 120)] }),
    ])!;
    const state = createInitialState(config);
    state.tickers = new Map(launch.saves.map((row) => [row.metadata.ticker, row]));
    const pushed = await coreCollectionsSyncContributor.collect({ state });
    expect((pushed.tickers as Array<{ ticker: string; mergedLots?: unknown }>).map((row) => [row.ticker, !!row.mergedLots])).toEqual([["GARAN", true]]);

    // The older build there still holds the lot under GARAN.IS:BIST, took GARAN's copy of it, and bought another.
    const elsewhere = createInitialState(config);
    const { priceBasis: _basis, ...synced } = merged;
    elsewhere.tickers = new Map([
      ["GARAN", createTestTicker("GARAN", "Garanti", { ...bist, positions: [lot(100, 120), synced] })],
      ["GARAN.IS:BIST", createTestTicker("GARAN.IS:BIST", "Garanti", { ...bist, positions: [synced, lot(10, 130)] })],
    ]);
    const pulled = JSON.parse(JSON.stringify(await coreCollectionsSyncContributor.collect({ state: elsewhere })));

    let current = state;
    const saved: string[] = [];
    let configSavedFirst = false;
    await coreCollectionsSyncContributor.apply?.(pulled, {
      baselinePayload: JSON.parse(JSON.stringify(pushed)),
      baselineState: state,
      state,
      getState: () => current,
      isCurrent: () => true,
      dispatch: (action: { type: string; config?: typeof config; tickers?: typeof state.tickers }) => {
        if (action.type === "SET_CONFIG") current = { ...current, config: action.config! };
        if (action.type === "SET_TICKERS") current = { ...current, tickers: action.tickers! };
      },
      tickerRepository: {
        saveTicker: async (record: TickerRecord) => {
          if (saved.length === 0) configSavedFirst = configSaves.length > 0;
          saved.push(record.metadata.ticker);
        },
      },
    } as unknown as Parameters<NonNullable<typeof coreCollectionsSyncContributor.apply>>[1]);

    expect(current.tickers.get("GARAN")!.metadata.positions.map((position) => position.shares)).toEqual([100, 50, 10]);
    expect(current.tickers.get("GARAN.IS:BIST")!.metadata).toMatchObject({ portfolios: [], positions: [] });
    expect(saved.sort()).toEqual(["GARAN", "GARAN.IS:BIST"]);
    expect(current.config.portfolios[0]!.targetWeights).toEqual({ GARAN: 10 });
    expect(configSavedFirst).toBe(true);
  });

  test("mergedLots follows each portfolio's chosen lot side without leaking across portfolios or freezing peer purchases", () => {
    const lot = (portfolio: string, shares: number): TickerPosition => ({
      portfolio, shares, avgCost: 300, currency: "HKD", broker: "manual",
    });
    const hk = { exchange: "HKEX", currency: "HKD" };
    const baseRow = createTestTicker("0700:XHKG", "Tencent", {
      ...hk,
      portfolios: ["main", "ira"],
      positions: [lot("main", 10), lot("ira", 20)],
    });
    const aliasInBoth = createTestTicker("0700.HK", "Tencent", {
      ...hk,
      portfolios: ["main", "ira"],
      positions: [lot("main", 5), lot("ira", 8)],
    });
    const peerMerged = mergeSuffixedListings([baseRow, aliasInBoth])!.saves[0]!;
    const merge = {
      brokerPortfolios: new Map<string, "local" | "pulled">(),
      known: knownBrokerHoldings(),
      localOnly: null,
      lastSyncedTickers: new Map([["0700:XHKG", sanitizeTickerMetadata(baseRow.metadata)]]),
    };

    // Local edits main (adds 2 shares) while peer migrated 5 into main and 8 into ira:
    // main keeps local [10, 2] without absorbing peer's unapplied main receipt; ira takes [20, 8] with ira's receipt.
    const localMainEdited = createTestTicker("0700:XHKG", "Tencent", {
      ...hk,
      portfolios: ["main", "ira"],
      positions: [lot("main", 10), lot("main", 2), lot("ira", 20)],
      tags: ["local-tag"],
    });
    const mergedMulti = mergePulledTicker(localMainEdited, sanitizeTickerMetadata(peerMerged.metadata), merge);
    expect(mergedMulti.metadata.tags).toEqual(["local-tag"]);
    expect(mergedMulti.metadata.positions).toEqual([lot("main", 10), lot("main", 2), lot("ira", 20), lot("ira", 8)]);
    expect(mergedMulti.metadata.mergedLots?.["0700.HK"]).toHaveLength(1);
    expect(mergedMulti.metadata.mergedLots?.["0700.HK"]?.[0]).toContain("\"ira\"");

    // Local migrated and sold 5 offline (receipt-only change relative to baseline [10]);
    // peer bought 2 without receipts: peer's [10, 2] survives alongside local's sold-lot receipt.
    const localMigrated = mergeSuffixedListings([
      createTestTicker("0700:XHKG", "Tencent", { ...hk, portfolios: ["main"], positions: [lot("main", 10)] }),
      createTestTicker("0700.HK", "Tencent", { ...hk, portfolios: ["main"], positions: [lot("main", 5)] }),
    ])!.saves[0]!;
    const localMigratedAndSold: TickerRecord = {
      metadata: { ...localMigrated.metadata, positions: [lot("main", 10)] },
    };
    const singleBaseline = new Map([[
      "0700:XHKG",
      sanitizeTickerMetadata(createTestTicker("0700:XHKG", "Tencent", {
        ...hk, portfolios: ["main"], positions: [lot("main", 10)],
      }).metadata),
    ]]);
    const peerBoughtTwo = sanitizeTickerMetadata(createTestTicker("0700:XHKG", "Tencent", {
      ...hk, portfolios: ["main"], positions: [lot("main", 10), lot("main", 2)], tags: ["peer-tag"],
    }).metadata);
    const afterOfflineSale = mergePulledTicker(localMigratedAndSold, peerBoughtTwo, { ...merge, lastSyncedTickers: singleBaseline });
    expect(afterOfflineSale.metadata.positions).toEqual([lot("main", 10), lot("main", 2)]);
    expect(afterOfflineSale.metadata.tags).toEqual(["peer-tag"]);
    expect(afterOfflineSale.metadata.mergedLots).toEqual(localMigrated.metadata.mergedLots);

    // Unlinked portfolio with a prior receipt is not reattached on stale alias replay, while
    // normal watchlist and new-portfolio migrations still apply.
    const unlinkedListing: TickerRecord = {
      metadata: { ...localMigrated.metadata, portfolios: [], positions: [], watchlists: ["core"] },
    };
    const replayWithExtra = createTestTicker("0700.HK", "Tencent", {
      ...hk, portfolios: ["main", "research"], watchlists: ["ideas"], positions: [lot("main", 5)],
    });
    const afterUnlinkReplay = mergeSuffixedListings([unlinkedListing, replayWithExtra])!.saves[0]!;
    expect(afterUnlinkReplay.metadata.portfolios).toEqual(["research"]);
    expect(afterUnlinkReplay.metadata.positions).toEqual([]);
    expect(afterUnlinkReplay.metadata.watchlists).toEqual(["core", "ideas"]);
  });

  test("local-only outbound filtering strips local-only migration receipts while keeping shareable receipts and preserving them locally", async () => {
    const config = createDefaultConfig("/tmp/gloomberb-sync-local-only-receipts-test");
    config.brokerInstances = [{
      id: "local-conn", brokerType: "aries", label: "Local Conn", config: {}, enabled: true, localOnly: true, lastSyncedAt: 1,
    }];
    const localActiveId = "broker:local-conn:ACC1";
    const localSoldId = "broker:local-conn:ACC2";
    config.portfolios = [
      { id: "main", name: "Main", currency: "HKD" },
      { id: localActiveId, name: "ACC1", currency: "HKD", brokerId: "aries", brokerInstanceId: "local-conn", brokerAccountId: "ACC1" },
    ];
    config.watchlists = [{ id: "tech", name: "Tech" }];
    const scope = localOnlyScope(config)!;

    const lot = (portfolio: string, shares: number): TickerPosition => ({
      portfolio, shares, avgCost: 300, currency: "HKD", broker: "manual",
    });
    const hk = { exchange: "HKEX", currency: "HKD" };
    // Build a row with receipts for shareable "main", active local-only ACC1, and a sold/unlinked receipt-only ACC2.
    const consolidated = mergeSuffixedListings([
      createTestTicker("0700:XHKG", "Tencent", { ...hk, portfolios: ["main"], watchlists: ["tech"], positions: [lot("main", 10)] }),
      createTestTicker("0700.HK", "Tencent", {
        ...hk,
        portfolios: ["main", localActiveId, localSoldId],
        positions: [lot("main", 5), lot(localActiveId, 7), lot(localSoldId, 3)],
      }),
    ])!.saves[0]!;
    // Simulate ACC2 being completely sold and unlinked (receipt-only in mergedLots).
    const withSoldLocalReceipt: TickerRecord = {
      metadata: {
        ...consolidated.metadata,
        portfolios: consolidated.metadata.portfolios.filter((id) => id !== localSoldId),
        positions: consolidated.metadata.positions.filter((position) => position.portfolio !== localSoldId),
      },
    };
    // A watchlist-only ticker carrying only a sold local-only receipt.
    const watchOnlyConsolidated = mergeSuffixedListings([
      createTestTicker("600519:XSHG", "Moutai", { exchange: "SSE", currency: "CNY", watchlists: ["tech"] }),
      createTestTicker("600519.SS", "Moutai", {
        exchange: "SSE", currency: "CNY", portfolios: [localSoldId],
        positions: [{ portfolio: localSoldId, shares: 4, avgCost: 1500, currency: "CNY", broker: "manual" }],
      }),
    ])!.saves[0]!;
    const watchOnlySoldLocal: TickerRecord = {
      metadata: { ...watchOnlyConsolidated.metadata, portfolios: [], positions: [] },
    };

    const tickers = new Map<string, TickerRecord>([
      ["0700:XHKG", withSoldLocalReceipt],
      ["600519:XSHG", watchOnlySoldLocal],
    ]);
    const sanitized = publicTickers(tickers, scope);
    expect(sanitized.get("0700:XHKG")!.metadata.mergedLots?.["0700.HK"]).toHaveLength(1);
    expect(sanitized.get("0700:XHKG")!.metadata.mergedLots?.["0700.HK"]?.[0]).toContain("\"main\"");
    expect(JSON.stringify(sanitized.get("0700:XHKG"))).not.toMatch(/local-conn|ACC1|ACC2/);
    expect(sanitized.get("600519:XSHG")!.metadata.mergedLots).toBeUndefined();
    expect(JSON.stringify(sanitized.get("600519:XSHG"))).not.toMatch(/local-conn|ACC2/);

    const state = createInitialState(config);
    state.tickers = tickers;
    const outbound = await coreCollectionsSyncContributor.collect({ state }) as { tickers: Array<Record<string, unknown>> };
    expect(JSON.stringify(outbound)).not.toMatch(/local-conn|ACC1|ACC2/);
    const outbound0700 = outbound.tickers.find((row) => row.ticker === "0700:XHKG")!;
    expect((outbound0700.mergedLots as Record<string, string[]>)["0700.HK"]).toHaveLength(1);
    expect((outbound0700.mergedLots as Record<string, string[]>)["0700.HK"]?.[0]).toContain("\"main\"");
    expect(outbound.tickers.find((row) => row.ticker === "600519:XSHG")!.mergedLots).toBeUndefined();

    // Pulling the sanitized cloud payload back preserves local-only receipts (both active and receipt-only after sale) locally.
    const pulled0700 = { ...structuredClone(outbound0700), tags: ["remote-tag"] };
    const merged = mergePulledTicker(withSoldLocalReceipt, pulled0700, {
      lastSyncedTickers: new Map([["0700:XHKG", structuredClone(outbound0700)]]),
      brokerPortfolios: new Map(),
      known: knownBrokerHoldings(config),
      localOnly: scope,
    });
    expect(merged.metadata.tags).toEqual(["remote-tag"]);
    expect(merged.metadata.mergedLots?.["0700.HK"]).toHaveLength(3);
    expect(merged.metadata.mergedLots?.["0700.HK"]?.some((lot) => lot.includes("\"main\""))).toBe(true);
    expect(merged.metadata.mergedLots?.["0700.HK"]?.some((lot) => lot.includes(localActiveId))).toBe(true);
    expect(merged.metadata.mergedLots?.["0700.HK"]?.some((lot) => lot.includes(localSoldId))).toBe(true);
    expect(merged.metadata.positions.some((position) => position.portfolio === localActiveId && position.shares === 7)).toBe(true);
  });

  test("normalizes legacy broker-less and snake_case manual lots before partitioning and compares manual lots as multisets", () => {
    const brokerBook = "broker:flex-1:demo";
    const config = createDefaultConfig(":memory:");
    config.brokerInstances = [{ id: "flex-1", brokerType: "ibkr", label: "Flex", config: {} }];
    config.portfolios = [
      ...config.portfolios,
      { id: brokerBook, name: "Demo", currency: "USD", brokerId: "ibkr", brokerInstanceId: "flex-1", brokerAccountId: "demo", lastSyncedAt: 100 },
    ];
    const localZeroCost = createTestTicker("LOT", "LOT", {
      portfolios: [brokerBook],
      positions: [{ portfolio: brokerBook, shares: 7, avgCost: 0, currency: "USD", dateAcquired: "2026-03-04", broker: "manual" }],
    });
    const legacyZeroWire = {
      ticker: "LOT",
      exchange: "NASDAQ",
      currency: "USD",
      portfolios: [brokerBook],
      positions: [{ portfolio: brokerBook, shares: 7, avg_cost: 0, currency: "USD", date_acquired: "2026-03-04" }],
    };
    const mergedFirst = mergePulledTicker(localZeroCost, legacyZeroWire, {
      lastSyncedTickers: null,
      brokerPortfolios: new Map([[brokerBook, "pulled"]]),
      known: knownBrokerHoldings(config),
      localOnly: null,
    });
    expect(mergedFirst.metadata.positions).toHaveLength(1);
    expect(mergedFirst.metadata.positions[0]).toMatchObject({ broker: "manual", shares: 7, avgCost: 0, dateAcquired: "2026-03-04" });

    // Explicit 0 cost stays distinct from missing cost; reordered local lots match the baseline multiset.
    const lotA: TickerPosition = { portfolio: "main", shares: 10, avgCost: 0, currency: "USD", broker: "manual" };
    const lotB: TickerPosition = { portfolio: "main", shares: 10, currency: "USD", broker: "manual" };
    const editedA: TickerPosition = { ...lotA, shares: 25 };
    const baseline = {
      ticker: "LOT",
      exchange: "NASDAQ",
      currency: "USD",
      portfolios: ["main"],
      positions: [lotA, lotB],
    };
    const reorderedLocal = createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [lotB, lotA] });
    const peerEdited = { ...baseline, positions: [editedA, lotB] };
    const mergedReordered = mergePulledTicker(reorderedLocal, peerEdited, {
      lastSyncedTickers: new Map([["LOT", baseline]]),
      brokerPortfolios: new Map(),
      known: knownBrokerHoldings(config),
      localOnly: null,
    });
    expect(mergedReordered.metadata.positions.map((lot) => [lot.shares, lot.avgCost])).toEqual([[25, 0], [10, undefined]]);
  });
});
