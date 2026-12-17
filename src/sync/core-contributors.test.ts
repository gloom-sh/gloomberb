import { hydrateTickerMetadata } from "../tickers/metadata";
import { getPortfolioPositionMetrics } from "../portfolio/position-metrics";
import { CloudSyncController } from "./controller";
import { sanitizePortfolio } from "./sanitize";
import { SyncRevisionConflictError, type SyncSnapshot, type SyncTransport } from "./types";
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
import { mergeSuffixedListings } from "../portfolio/suffixed-listings";
import { normalizeConfigForSave, normalizeLoadedConfig } from "../data/config/store/normalize";
import { removeTickerFromPortfolio, clearPortfolioCash, createManualWatchlist, setPortfolioCash } from "../portfolio/mutations";
import { portfolioCashBalances } from "../portfolio/cash-balances";
import {
  __syncContributorInternalsForTests,
  coreCollectionsSyncContributor,
  coreConfigSyncContributor,
} from "./core-contributors";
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
    };

    const state = createInitialState(config);
    const payload = await coreConfigSyncContributor.collect({ state });
    const serialized = JSON.stringify(payload);

    expect(serialized).not.toContain("/Users/ada/private-data");
    expect(serialized).not.toContain("/Users/ada/private-downloads");
    expect(serialized).not.toContain("secret-api-key");
    expect(serialized).not.toContain("secret-password");
    expect(serialized).not.toContain("secret-token");
    expect(serialized).toContain("Demo Broker");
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

    // A real edit here since that push still keeps the pull from overwriting it.
    const edited: AppConfig = {
      ...device,
      watchlists: [...device.watchlists, { id: "local", name: "Local" }],
      portfolios: [{ ...main, cash: { amount: 120, currency: "USD" } }, device.portfolios[1]!],
    };
    const kept = mergeConfigPayload(edited, newer, edited, older)!;
    expect(kept.watchlists).toEqual(edited.watchlists);
    expect(kept.portfolios).toEqual(edited.portfolios);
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

    /** The app's store as the sync controller sees it, with what each pull and edit writes to disk. */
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

    test("manual replays cannot hide behind broker holdings or alternate market spellings", async () => {
      for (const [alias, key, exchange, currency] of [
        ["0700.HK", "0700:XHKG", "HKEX", "HKD"], ["700", "00700:XHKG", "HKEX", "HKD"],
        ["HK.00700", "700:SEHK", "HKEX", "HKD"], ["000001.SZ", "000001:XSHE", "SZSE", "CNY"],
        ["600519.SH", "600519:XSHG", "SSE", "CNY"], ["SH600519", "600519.SS", "SSE", "CNY"],
        ["SZ.000001", "000001:XSHE", "SZSE", "CNY"],
      ] as const) {
        const lot = { ...mainPosition, shares: 12, currency };
        const legacy = createTestTicker(alias, alias, { exchange, currency, portfolios: ["main"], positions: [lot] });
        for (const broker of [
          { broker_contracts: [{ brokerId: "ibkr", symbol: key }] },
          { portfolios: ["main", signedInId], positions: [lot, signedInPosition(6)] },
        ]) {
          const holding = createTestTicker(key, key, { exchange, currency, portfolios: ["main"], positions: [lot], ...broker });
          for (const [local, remote] of [[legacy, holding], [holding, legacy]] as const) {
            const state = createInitialState(deviceConfig(200));
            state.tickers.set(local.metadata.ticker, local);
            const store = deviceStore(state);
            const payload = { tickers: [sanitizeTickerMetadata(remote.metadata)] };
            await expect(coreCollectionsSyncContributor.apply!(payload, store.context(null))).rejects.toThrow("overlap");
            expect(store.current).toBe(state);
            expect(store.saved).toEqual([]);
          }
        }
      }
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

    test("an alias conflict is visible in preflight before applying a newer broker sync timestamp", () => {
      const state = createInitialState(deviceConfig(200));
      const row = (ticker: string) => createTestTicker(ticker, "Tencent", {
        currency: "HKD", exchange: "HKEX", portfolios: ["main"], positions: [{ ...mainPosition, currency: "HKD" }],
      });
      state.tickers.set("0700:XHKG", row("0700:XHKG"));
      const store = deviceStore(state);
      const payload = { portfolios: deviceConfig(300).portfolios, tickers: [sanitizeTickerMetadata(row("HK.00700").metadata)] };
      expect(() => coreCollectionsSyncContributor.preflight!(payload, store.context(null))).toThrow("overlap");
      expect(store.current.config.portfolios.find((item) => item.id === signedInId)?.lastSyncedAt).toBe(200);
    });

    test.each([false, true])("a concurrent purchase requires review in both directions (replacement=%s)", async (replacement) => {
      const row = (shares: number[]) => createTestTicker("AAPL", "Apple", {
        portfolios: ["main"], positions: shares.map((shares) => ({ ...mainPosition, shares })),
      });
      const base = { tickers: [sanitizeTickerMetadata(row(replacement ? [4, 2] : [4]).metadata)] };
      const edit = row(replacement ? [7, 2] : [7]);
      const purchase = row([4, 3]);
      for (const [local, remote] of [[edit, purchase], [purchase, edit]] as const) {
        for (const baseline of [base, null]) {
          const state = createInitialState(deviceConfig(200));
          state.tickers.set("AAPL", local);
          const store = deviceStore(state);
          const payload = { tickers: [sanitizeTickerMetadata(remote.metadata)] };
          await expect(coreCollectionsSyncContributor.apply!(payload, store.context(baseline))).rejects.toThrow(/AAPL/);
          expect(store.current.tickers).toBe(state.tickers);
          expect(store.saved).toEqual([]);
        }
      }
    });

    test.each(["main", signedInId])("first manual purchases and watchlist additions in %s", async (portfolio) => {
      const row = (shares?: number) => createTestTicker("AAPL", "Apple", shares
        ? { portfolios: [portfolio], positions: [{ ...mainPosition, portfolio, shares }] }
        : { watchlists: ["watchlist"] });
      const base = { tickers: [] };
      for (const [here, there] of [[row(4), row()], [row(), row(4)], [row(4), row(4)]] as const) {
        const state = createInitialState(deviceConfig(200));
        state.tickers.set("AAPL", here);
        const remote = { tickers: [sanitizeTickerMetadata(there.metadata)] };
        const { state: after } = await pull(state, remote, base);
        const saved = after.tickers.get("AAPL")!.metadata;
        expect(saved.positions).toMatchObject([{ portfolio, shares: 4 }]);
        expect(saved.portfolios).toEqual([portfolio]);
        expect(saved.watchlists).toEqual([...here.metadata.watchlists, ...there.metadata.watchlists]);
      }
      for (const [here, there] of [[row(4), row(7)], [row(7), row(4)]] as const) {
        const state = createInitialState(deviceConfig(200));
        state.tickers.set("AAPL", here);
        const store = deviceStore(state);
        const remote = { tickers: [sanitizeTickerMetadata(there.metadata)] };
        await expect(coreCollectionsSyncContributor.apply!(remote, store.context(base))).rejects.toThrow("AAPL");
        expect(store.saved).toEqual([]);
      }
    });

    test.each([
      { side: "local", refreshHere: false },
      { side: "pulled", refreshHere: false },
      { side: "pulled", refreshHere: true },
    ] as const)("review before config writes and retry with the latest broker refresh (%j)", async ({ side, refreshHere }) => {
      const device = (stamp: number, imported: number, shares: number) => {
        const state = createInitialState(deviceConfig(stamp));
        state.tickers.set("AAPL", createTestTicker("AAPL", "Apple", {
          portfolios: [signedInId], positions: [signedInPosition(imported), { ...mainPosition, portfolio: signedInId, shares }],
        }));
        return state;
      };
      const contributors = [coreConfigSyncContributor, coreCollectionsSyncContributor];
      const collect = async (state: AppState) => Object.fromEntries(await Promise.all(contributors.map(async (contributor) =>
        [contributor.id, await contributor.collect({ state })] as const)));
      const base = await collect(device(200, 10, 4));
      const store = deviceStore(device(200, 10, 7));
      const stamp = () => store.current.config.portfolios.find((p) => p.id === signedInId)?.lastSyncedAt;
      const updatedAt = "2026-10-01T00:00:00.000Z";
      let remote = device(300, 30, 6);
      let refreshDuringPull = false;
      const pushes: SyncSnapshot[] = [];
      const transport: SyncTransport = {
        id: "cloud", isAvailable: () => true,
        pullSnapshot: async () => {
          const payloads = await collect(remote);
          if (refreshDuringPull) {
            refreshDuringPull = false;
            store.current = device(400, 40, 7);
            store.disk = new Map(store.current.tickers);
          }
          const snapshot: SyncSnapshot = {
            appId: "gloomberb", schemaVersion: 1, clientId: "other", createdAt: updatedAt,
            contributors: Object.fromEntries(Object.entries(payloads).map(([id, payload]) =>
              [id, { schemaVersion: 1, updatedAt, payload }])),
          };
          return { snapshot, revision: 3, updatedAt };
        },
        pushSnapshot: async (snapshot) => {
          pushes.push(snapshot);
          return { revision: 4, updatedAt };
        },
      };
      const controller = new CloudSyncController();
      const { getState, dispatch, tickerRepository } = store.context(null);
      const stop = controller.setRuntime({
        getState, dispatch, tickerRepository,
        getContributors: () => contributors.map((contributor) => ({ pluginId: "core", contributor })),
        getTransport: () => ({ pluginId: "core", transport }),
        baselineStore: { load: () => base, save: () => {} },
      });
      try {
        await controller.requestSync();
        await flushPendingPersistence();
        expect(controller.getStatus().error).toContain("AAPL");
        const first = controller.getManualLotConflict()!;
        expect(first.local.map((lot) => lot.shares)).toEqual([7]);
        expect(first.pulled.map((lot) => lot.shares)).toEqual([6]);
        expect(stamp()).toBe(200);
        expect(configSaves).toEqual([]);
        expect(store.saved).toEqual([]);
        expect(pushes).toEqual([]);

        // Neither a poll nor a decision made before another purchase can override the new lots.
        await controller.requestSync();
        expect(controller.getManualLotConflict()).toBe(first);
        remote = device(300, 30, 8);
        controller.resolveManualLots(first, side);
        await controller.whenIdle();
        const latest = controller.getManualLotConflict()!;
        expect(latest.pulled.map((lot) => lot.shares)).toEqual([8]);
        expect(stamp()).toBe(200);
        expect(store.saved).toEqual([]);
        expect(pushes).toEqual([]);

        refreshDuringPull = refreshHere;
        controller.resolveManualLots(latest, side);
        await controller.whenIdle();
        expect(controller.getManualLotConflict()).toBeNull();
        expect(controller.getStatus().phase).toBe("synced");
        expect(stamp()).toBe(refreshHere ? 400 : 300);
        const expected = [refreshHere ? 40 : 30, side === "local" ? 7 : 8];
        expect(store.disk.get("AAPL")!.metadata.positions.map((lot) => lot.shares)).toEqual(expected);
        // An identical cloud choice can finish without a push. Force a subsequent upload to verify both sides.
        if (!pushes.length) await controller.requestSync({ force: true });
        expect(pushes).toHaveLength(1);
        const payload = pushes[0]!.contributors["core.collections"]!.payload as { tickers: { positions: TickerPosition[] }[] };
        expect(payload.tickers[0]!.positions.map((lot) => lot.shares)).toEqual(expected);
      } finally {
        stop();
      }
    });

    function manualBook(...shares: number[]) {
      const state = createInitialState(deviceConfig(200));
      const row = createTestTicker("AAPL", "Apple", {
        portfolios: ["main"], positions: shares.map((shares) => ({ ...mainPosition, shares })),
      });
      state.tickers.set("AAPL", shares.length ? row : removeTickerFromPortfolio(row, "main").ticker);
      return state;
    }

    function brokerBook(stamp: number, imported: number, manual: number) {
      const state = createInitialState(deviceConfig(stamp));
      state.tickers.set("AAPL", createTestTicker("AAPL", "Apple", {
        portfolios: [signedInId], positions: [signedInPosition(imported), { ...mainPosition, portfolio: signedInId, shares: manual }],
      }));
      return state;
    }

    async function syncBooks(base: AppState, local: AppState, remote: AppState) {
      const contributors = [coreConfigSyncContributor, coreCollectionsSyncContributor];
      const collect = async (state: AppState) => Object.fromEntries(await Promise.all(contributors.map(async (contributor) =>
        [contributor.id, await contributor.collect({ state })] as const)));
      const store = deviceStore(local);
      const cloud = { remote, baseline: await collect(base), pushes: [] as SyncSnapshot[], onPush: () => {} };
      const updatedAt = "2026-10-01T00:00:00.000Z";
      let revision = 2;
      const transport: SyncTransport = {
        id: "cloud", isAvailable: () => true,
        pullSnapshot: async () => {
          const snapshot: SyncSnapshot = {
            appId: "gloomberb", schemaVersion: 1, clientId: "other", createdAt: updatedAt,
            contributors: Object.fromEntries(Object.entries(await collect(cloud.remote)).map(([id, payload]) =>
              [id, { schemaVersion: 1, updatedAt, payload }])),
          };
          return { snapshot, revision: ++revision, updatedAt };
        },
        pushSnapshot: async (snapshot) => {
          cloud.pushes.push(snapshot);
          cloud.onPush();
          return { revision: ++revision, updatedAt };
        },
      };
      const controller = new CloudSyncController();
      const { getState, dispatch, tickerRepository } = store.context(null);
      const stop = controller.setRuntime({
        getState, dispatch, tickerRepository,
        getContributors: () => contributors.map((contributor) => ({ pluginId: "core", contributor })),
        getTransport: () => ({ pluginId: "core", transport }),
        baselineStore: { load: () => cloud.baseline, save: (rows) => { cloud.baseline = rows; } },
      });
      const choose = async (side: "local" | "pulled") => {
        const conflict = controller.getManualLotConflict();
        if (!conflict) throw new Error("Expected a choice of manual lots");
        controller.resolveManualLots(conflict, side);
        await controller.whenIdle();
      };
      const disk = () => store.disk.get("AAPL")?.metadata.positions.map((lot) => lot.shares);
      const uploaded = () => {
        const payload = cloud.pushes.at(-1)!.contributors["core.collections"]!.payload as { tickers: TickerRecord["metadata"][] };
        return payload.tickers.find((ticker) => ticker.ticker === "AAPL")?.positions.map((lot) => lot.shares);
      };
      return { store, controller, cloud, stop, choose, disk, uploaded };
    }

    test.each(["local", "pulled"] as const)("removing a profile honors the %s choice on disk and upload", async (side) => {
      const remote = createInitialState(deviceConfig(300));
      remote.config.brokerInstances = [demo];
      remote.config.portfolios = remote.config.portfolios.filter((portfolio) => portfolio.id !== signedInId);
      const { controller, stop, cloud, store, disk, uploaded, choose } = await syncBooks(
        brokerBook(200, 10, 4), brokerBook(200, 10, 7), remote,
      );
      try {
        await controller.requestSync();
        expect(controller.getManualLotConflict()?.local.map((p) => p.shares)).toEqual([7]);
        expect(disk()).toEqual([10, 7]);
        await choose(side);
        expect(controller.getStatus().phase).toBe("synced");
        if (!cloud.pushes.length) await controller.requestSync({ force: true });
        const payload = cloud.pushes.at(-1)!.contributors["core.collections"]!.payload as { portfolios: AppConfig["portfolios"] };
        const home = (portfolios: AppConfig["portfolios"]) => portfolios.find((p) => p.id === signedInId);
        for (const portfolios of [store.current.config.portfolios, configSaves.at(-1)!.portfolios, payload.portfolios]) {
          const kept = home(portfolios);
          if (side === "local") {
            expect(kept?.name).toBe("ACC");
            expect(kept?.brokerId).toBeUndefined();
            expect(kept?.brokerInstanceId).toBeUndefined();
            expect(kept?.lastSyncedAt).toBeUndefined();
          } else expect(kept).toBeUndefined();
        }
        expect(disk()).toEqual(side === "local" ? [7] : undefined);
        expect(uploaded()).toEqual(side === "local" ? [7] : undefined);
      } finally {
        stop();
      }
    });

    test.each([200, undefined])("Keep local on a sanitized receiving device keeps newer imports (stamp %s)", async (stamp) => {
      const receiver = (manual: number) => {
        const state = brokerBook(200, 10, manual);
        const wire = sanitizeTickerMetadata(state.tickers.get("AAPL")!.metadata);
        state.tickers.set("AAPL", { metadata: hydrateTickerMetadata(wire) });
        state.config.portfolios = state.config.portfolios.map((portfolio) => portfolio.id === signedInId
          ? sanitizePortfolio({ ...portfolio, lastSyncedAt: stamp }) : portfolio);
        return state;
      };
      const { controller, stop, choose, disk, uploaded } = await syncBooks(receiver(4), receiver(7), brokerBook(300, 30, 8));
      try {
        await controller.requestSync();
        await choose("local");
        expect(disk()).toEqual([30, 7]);
        expect(uploaded()).toEqual([30, 7]);
      } finally {
        stop();
      }
    });

    test.each(["local", "pulled"] as const)("a deletion during review needs a fresh choice, keeping %s", async (side) => {
      const { controller, stop, cloud, choose, disk, uploaded } = await syncBooks(manualBook(4), manualBook(4, 3), manualBook(8));
      try {
        await controller.requestSync();
        cloud.remote = manualBook();
        await choose("pulled");
        expect(controller.getManualLotConflict()?.pulled).toEqual([]);
        expect(disk()).toEqual([4, 3]);
        expect(cloud.pushes).toEqual([]);
        await choose(side);
        expect(controller.getManualLotConflict()).toBeNull();
        expect(disk()).toEqual(side === "local" ? [4, 3] : []);
        if (!cloud.pushes.length) await controller.requestSync({ force: true });
        expect(uploaded()).toEqual(side === "local" ? [4, 3] : undefined);
      } finally {
        stop();
      }
    });

    test("only a complete collection with known lots establishes a deletion", async () => {
      const state = manualBook(4);
      const base = await coreCollectionsSyncContributor.collect({ state });
      const shares = async (payload: unknown, baseline: unknown) =>
        (await pull(state, payload, baseline)).state.tickers.get("AAPL")!.metadata.positions.map((lot) => lot.shares);
      expect(await shares({}, base)).toEqual([4]);
      expect(await shares({ tickers: [] }, null)).toEqual([4]);
      expect(await shares({ tickers: [] }, { tickers: [] })).toEqual([4]);
      expect(await shares({ tickers: [] }, base)).toEqual([]);
      const deleted = manualBook();
      const purchase = await coreCollectionsSyncContributor.collect({ state: manualBook(4, 3) });
      await expect(pull(deleted, purchase, base)).rejects.toThrow("AAPL");
    });

    test("a manual edit during profile cleanup cannot advance the broker stamp before review", async () => {
      const local = brokerBook(200, 10, 4);
      local.tickers.set("OLD", createTestTicker("OLD", "Old", {
        portfolios: [demoId], positions: [demoPosition(5)], watchlists: ["watchlist"],
      }));
      const remote = brokerBook(300, 30, 8);
      remote.config.brokerInstances = [signedIn];
      remote.config.portfolios = remote.config.portfolios.filter((p) => p.id !== demoId);
      const { store, controller, stop, choose, disk, uploaded, cloud } = await syncBooks(local, local, remote);
      const stamp = (config: AppConfig) => config.portfolios.find((p) => p.id === signedInId)?.lastSyncedAt;
      store.duringFirstWrite = () => {
        const edited = brokerBook(200, 10, 7).tickers.get("AAPL")!;
        store.current = { ...store.current, tickers: new Map(store.current.tickers).set("AAPL", edited) };
        store.disk.set("AAPL", edited);
      };
      try {
        await controller.requestSync();
        await flushPendingPersistence();
        expect(controller.getManualLotConflict()?.local.map((p) => p.shares)).toEqual([7]);
        expect(cloud.pushes).toEqual([]);
        expect(stamp(store.current.config)).toBe(200);
        expect(configSaves.some((config) => stamp(config) === 300)).toBe(false);
        await choose("local");
        expect(disk()).toEqual([30, 7]);
        expect(uploaded()).toEqual([30, 7]);
        expect(stamp(store.current.config)).toBe(300);
      } finally {
        stop();
      }
    });

    test.each([8, 4, 0])("a revision retry follows cloud 4 to 7 to %s without losing unsent work", async (next) => {
      const local = manualBook(4);
      local.tickers.get("AAPL")!.metadata.tags = ["local"];
      local.tickers.set("NEW", createTestTicker("NEW", "New", { portfolios: ["main"], positions: [mainPosition] }));
      const { controller, stop, cloud, disk, uploaded } = await syncBooks(manualBook(4), local, manualBook(7));
      cloud.onPush = () => {
        if (cloud.pushes.length > 1) return;
        cloud.remote = next ? manualBook(next) : manualBook();
        throw new SyncRevisionConflictError();
      };
      try {
        await controller.requestSync();
        expect(controller.getManualLotConflict()).toBeNull();
        expect(disk()).toEqual(next ? [next] : []);
        expect(uploaded()).toEqual(next ? [next] : undefined);
        expect(cloud.pushes).toHaveLength(2);
        const payload = cloud.pushes[1]!.contributors["core.collections"]!.payload as { tickers: TickerRecord["metadata"][] };
        expect(payload.tickers.some((row) => row.ticker === "NEW")).toBe(true);
        if (next) expect(payload.tickers.find((row) => row.ticker === "AAPL")?.tags).toEqual(["local"]);
      } finally {
        stop();
      }
    });

    test("a revision retry reuses Keep local only for the exact deletion reviewed", async () => {
      const { controller, stop, cloud, choose, disk, uploaded } = await syncBooks(manualBook(4), manualBook(4, 3), manualBook());
      cloud.onPush = () => {
        if (cloud.pushes.length === 1) {
          cloud.remote.tickers.set("MSFT", createTestTicker("MSFT", "Microsoft", { watchlists: ["watchlist"] }));
          throw new SyncRevisionConflictError();
        }
      };
      try {
        await controller.requestSync();
        await choose("local");
        expect(controller.getManualLotConflict()).toBeNull();
        expect(cloud.pushes).toHaveLength(2);
        expect(disk()).toEqual([4, 3]);
        expect(uploaded()).toEqual([4, 3]);
      } finally {
        stop();
      }
    });

    test("an unstamped import cannot override a manual choice on a device with no history", async () => {
      const local = brokerBook(200, 10, 7);
      const remote = brokerBook(300, 30, 8);
      for (const book of [local, remote]) {
        book.config.portfolios = book.config.portfolios.map((portfolio) => portfolio.id === signedInId
          ? sanitizePortfolio({ ...portfolio, lastSyncedAt: undefined }) : portfolio);
      }
      const { controller, stop, choose, cloud, disk, uploaded } = await syncBooks(local, local, remote);
      cloud.baseline = {};
      try {
        await controller.requestSync();
        await choose("local");
        expect(disk()).toEqual([30, 7]);
        expect(uploaded()).toEqual([30, 7]);
      } finally {
        stop();
      }
    });

    test.each([true, false])("an acknowledged alias replay counts purchases once on retry (addition %s)", async (addition) => {
      const legacy = createTestTicker("0700.HK", "Tencent", {
        portfolios: ["main"], exchange: "HKEX", currency: "HKD", positions: [{ ...mainPosition, currency: "HKD" }],
      });
      const migrated = mergeSuffixedListings([legacy])!.saves[0]!;
      const local = createInitialState(deviceConfig(200));
      local.tickers.set(migrated.metadata.ticker, migrated);
      const old = createInitialState(deviceConfig(200));
      if (addition) legacy.metadata.positions.push({ ...mainPosition, currency: "HKD", shares: 3 });
      old.tickers.set("0700.HK", legacy);
      const { controller, stop, store, cloud } = await syncBooks(local, local, old);
      cloud.onPush = () => {
        if (cloud.pushes.length === 1) throw new SyncRevisionConflictError();
      };
      try {
        await controller.requestSync();
        expect(controller.getStatus().phase).toBe("synced");
        expect(store.disk.get("0700:XHKG")?.metadata.positions).toEqual(legacy.metadata.positions);
        expect(store.disk.get("0700.HK")?.metadata.positions).toEqual([]);
        expect(cloud.pushes).toHaveLength(2);
        for (const snapshot of cloud.pushes) {
          const sent = snapshot.contributors["core.collections"]!.payload as { tickers: TickerRecord["metadata"][] };
          expect(sent.tickers.flatMap((ticker) => ticker.positions.map((p) => p.shares))).toEqual(addition ? [4, 3] : [4]);
        }
      } finally {
        stop();
      }
    });

    test.each(["local", "pulled"] as const)("ambiguous alias edits can resume with the %s lots", async (side) => {
      const legacy = createTestTicker("0700.HK", "Tencent", {
        portfolios: ["main"], exchange: "HKEX", currency: "HKD", positions: [{ ...mainPosition, currency: "HKD" }],
      });
      const migrated = mergeSuffixedListings([legacy])!.saves[0]!;
      const local = createInitialState(deviceConfig(200));
      local.tickers.set(migrated.metadata.ticker, migrated);
      const old = createInitialState(deviceConfig(200));
      legacy.metadata.positions = [{ ...mainPosition, currency: "HKD", shares: 7 }];
      old.tickers.set("0700.HK", legacy);
      const { controller, stop, store, cloud, choose } = await syncBooks(local, local, old);
      try {
        await controller.requestSync();
        expect(controller.getManualLotConflict()?.listings).toEqual(["0700:XHKG", "0700.HK"]);
        expect(store.saved).toEqual([]);
        expect(cloud.pushes).toEqual([]);
        await choose(side);
        expect(controller.getStatus().phase).toBe("synced");
        const shares = side === "local" ? 4 : 7;
        expect(store.disk.get("0700:XHKG")?.metadata.positions.map((p) => p.shares)).toEqual([shares]);
        const sent = cloud.pushes.at(-1)!.contributors["core.collections"]!.payload as { tickers: TickerRecord["metadata"][] };
        expect(sent.tickers.flatMap((ticker) => ticker.positions.map((p) => p.shares))).toEqual([shares]);
      } finally {
        stop();
      }
    });

    test("a failed broker row write is retried before acknowledging the refresh", async () => {
      const { controller, stop, store, cloud, disk } = await syncBooks(brokerBook(200, 10, 4), brokerBook(200, 10, 4), brokerBook(300, 30, 4));
      const stamp = () => store.current.config.portfolios.find((p) => p.id === signedInId)?.lastSyncedAt;
      try {
        store.beforeWrite = () => { throw new Error("write failed"); };
        await controller.requestSync();
        expect(controller.getStatus().phase).toBe("error");
        expect(cloud.pushes).toEqual([]);
        expect(stamp()).toBe(200);
        expect(disk()).toEqual([10, 4]);
        store.beforeWrite = undefined;
        await controller.requestSync();
        expect(disk()).toEqual([30, 4]);
        expect(stamp()).toBe(300);
      } finally {
        stop();
      }
    });

    test("a cloud deletion followed by a repurchase across revision retries is not a local sale", async () => {
      const local = manualBook(4);
      local.tickers.set("NEW", createTestTicker("NEW", "New", { portfolios: ["main"], positions: [mainPosition] }));
      const { controller, stop, cloud, disk, uploaded } = await syncBooks(manualBook(4), local, manualBook());
      cloud.onPush = () => {
        if (cloud.pushes.length === 3) return;
        cloud.remote = manualBook(cloud.pushes.length === 1 ? 4 : 9);
        throw new SyncRevisionConflictError();
      };
      try {
        await controller.requestSync();
        expect(controller.getStatus().phase).toBe("synced");
        expect(disk()).toEqual([9]);
        expect(uploaded()).toEqual([9]);
      } finally {
        stop();
      }
    });

    test("a concurrent edit to a locally removed ticker requires a choice even after the empty row is gone", async () => {
      const local = manualBook();
      local.tickers.clear();
      const { controller, stop, choose, disk, cloud } = await syncBooks(manualBook(4), local, manualBook(4, 3));
      try {
        await controller.requestSync();
        expect(controller.getManualLotConflict()?.local).toEqual([]);
        expect(cloud.pushes).toEqual([]);
        await choose("pulled");
        expect(disk()).toEqual([4, 3]);
      } finally {
        stop();
      }
    });

    test("a retry reviews a local revert during persistence against the dispatched lots", async () => {
      const { controller, stop, store, cloud, choose, disk, uploaded } = await syncBooks(manualBook(4), manualBook(4), manualBook(7));
      store.duringFirstWrite = () => {
        expect(disk()).toEqual([7]);
        store.current = manualBook(4);
        store.disk = new Map(store.current.tickers);
      };
      cloud.onPush = () => {
        if (cloud.pushes.length > 1) return;
        cloud.remote = manualBook(8);
        throw new SyncRevisionConflictError();
      };
      try {
        await controller.requestSync({ force: true });
        const history = cloud.baseline["core.collections"] as { tickers: TickerRecord["metadata"][] };
        expect(history.tickers[0]?.positions[0]?.shares).toBe(7);
        expect(controller.getManualLotConflict()?.local.map((p) => p.shares)).toEqual([4]);
        expect(controller.getManualLotConflict()?.pulled.map((p) => p.shares)).toEqual([8]);
        expect(disk()).toEqual([4]);
        await choose("local");
        expect(uploaded()).toEqual([4]);
      } finally {
        stop();
      }
    });

    test("a retry checkpoints only cloud lots and reviews a real edit during the push", async () => {
      const local = manualBook(4);
      local.tickers.get("AAPL")!.metadata.tags = ["unpublished"];
      const { controller, stop, store, cloud, choose, disk } = await syncBooks(manualBook(4), local, manualBook(7));
      cloud.onPush = () => {
        if (cloud.pushes.length > 1) return;
        cloud.remote = manualBook(8);
        store.current = manualBook(9);
        store.disk = new Map(store.current.tickers);
        throw new SyncRevisionConflictError();
      };
      try {
        await controller.requestSync();
        const history = cloud.baseline["core.collections"] as { tickers: TickerRecord["metadata"][] };
        expect(history.tickers[0]?.positions[0]?.shares).toBe(7);
        expect(history.tickers[0]?.tags).toEqual([]);
        expect(controller.getManualLotConflict()?.local.map((p) => p.shares)).toEqual([9]);
        expect(controller.getManualLotConflict()?.pulled.map((p) => p.shares)).toEqual([8]);
        await choose("local");
        expect(disk()).toEqual([9]);
      } finally {
        stop();
      }
    });

    test.each([true, false])("equal stamps preserve a bond unit on disk and upload (local basis %s)", async (here) => {
      const book = (basis: boolean) => {
        const state = brokerBook(300, 1000, 4);
        state.config.portfolios = state.config.portfolios.map(sanitizePortfolio);
        const row = state.tickers.get("AAPL")!;
        row.metadata.assetCategory = "BOND";
        row.metadata.positions = [{ ...signedInPosition(1000), avgCost: 98, currency: "USD",
          ...(basis ? { priceBasis: "percent-of-par" as const } : {}) }];
        state.tickers.set("AAPL", { metadata: hydrateTickerMetadata(sanitizeTickerMetadata(row.metadata)) });
        return state;
      };
      const { controller, stop, store, cloud } = await syncBooks(book(here), book(here), book(!here));
      try {
        await controller.requestSync({ force: true });
        expect(controller.getStatus().phase).toBe("synced");
        expect(getPortfolioPositionMetrics(store.disk.get("AAPL")!, signedInId, "USD").totalCost).toBe(980);
        const payload = cloud.pushes[0]!.contributors["core.collections"]!.payload as { tickers: TickerRecord["metadata"][] };
        expect(payload.tickers[0]?.positions[0]?.priceBasis).toBe("percent-of-par");
      } finally {
        stop();
      }
    });

    test("broker bond lots keep their price basis on fresh and legacy pulls", async () => {
      const sender = createInitialState(deviceConfig(300));
      const bond = createTestTicker("NOTE", "Treasury", {
        assetCategory: "BOND", exchange: "SMART", portfolios: [signedInId],
        positions: [{ ...signedInPosition(1000), avgCost: 98, priceBasis: "percent-of-par", currency: "USD" }],
      });
      sender.tickers.set("NOTE", bond);
      const payload = JSON.parse(JSON.stringify(await coreCollectionsSyncContributor.collect({ state: sender })));
      const fresh = await pull(createInitialState(deviceConfig(200)), payload, null);
      const cost = (state: AppState) => getPortfolioPositionMetrics(state.tickers.get("NOTE")!, signedInId, "USD").totalCost;
      expect(cost(fresh.state)).toBe(980);
      const legacy = structuredClone(payload);
      delete legacy.tickers[0].positions[0].priceBasis;
      legacy.tickers[0].tags = ["updated"];
      const restored = await pull(fresh.state, legacy, payload);
      expect(restored.state.tickers.get("NOTE")?.metadata.tags).toEqual(["updated"]);
      expect(cost(restored.state)).toBe(980);
      const changed = structuredClone(legacy);
      changed.tickers[0].positions[0].priceBasis = "per-unit";
      const explicit = await pull(restored.state, changed, legacy);
      expect(cost(explicit.state)).toBe(98000);
    });

    test("a newer broker sync keeps unsent purchases and respects removal of previously shared lots", async () => {
      const state = createInitialState(deviceConfig(200));
      const manual = { ...mainPosition, portfolio: signedInId };
      state.tickers = new Map(["AAA", "BBB", "CCC"].map((symbol) => [symbol, createTestTicker(symbol, symbol, {
        portfolios: [signedInId], positions: symbol === "BBB" ? [signedInPosition(3), manual] : [signedInPosition(3)],
      })]));
      const pushed = await coreCollectionsSyncContributor.collect({ state });
      for (const symbol of ["AAA", "CCC"]) {
        const row = state.tickers.get(symbol)!;
        state.tickers.set(symbol, { metadata: { ...row.metadata, positions: [...row.metadata.positions, manual] } });
      }
      const elsewhere = createInitialState(deviceConfig(300));
      elsewhere.tickers = new Map([["AAA", createTestTicker("AAA", "AAA", {
        portfolios: [signedInId], positions: [signedInPosition(8)],
      })]]);
      const pulled = await coreCollectionsSyncContributor.collect({ state: elsewhere });

      const { state: after } = await pull(state, pulled, pushed);

      expect(after.tickers.get("AAA")?.metadata).toMatchObject({ portfolios: [signedInId], positions: [signedInPosition(8), manual] });
      expect(after.tickers.get("BBB")?.metadata).toMatchObject({ portfolios: [], positions: [] });
      expect(after.tickers.get("CCC")?.metadata).toMatchObject({ portfolios: [signedInId], positions: [manual] });
    });

    test.each(["local", "pulled"] as const)("first broker pull reviews competing manual purchases, keeping %s", async (side) => {
      const local = brokerBook(200, 10, 7);
      const remote = brokerBook(300, 30, 4);
      remote.tickers.get("AAPL")!.metadata.positions.push({ ...mainPosition, portfolio: signedInId, shares: 3 });
      const { controller, stop, cloud, disk, uploaded, choose } = await syncBooks(local, local, remote);
      cloud.baseline = {};
      try {
        await controller.requestSync();
        expect(controller.getManualLotConflict()?.local.map((p) => p.shares)).toEqual([7]);
        expect(controller.getManualLotConflict()?.pulled.map((p) => p.shares)).toEqual([4, 3]);
        expect(disk()).toEqual([10, 7]);
        expect(cloud.pushes).toHaveLength(0);
        await choose(side);
        const expected = side === "local" ? [30, 7] : [30, 4, 3];
        expect(disk()).toEqual(expected);
        if (!cloud.pushes.length) await controller.requestSync({ force: true });
        expect(uploaded()).toEqual(expected);
      } finally {
        stop();
      }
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
        portfolios: [signedInId], positions: [signedInPosition(8), { ...manual, shares: symbol === "UNCHANGED" ? 6 : manual.shares }],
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

    test("divergent edits require a choice but independent portfolio edits still merge", async () => {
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
      await expect(pull(state, pulled, pushed)).rejects.toThrow("AAA");
      elsewhere.tickers.get("AAA")!.metadata.positions[0] = mainPosition;
      const independent = await coreCollectionsSyncContributor.collect({ state: elsewhere });
      const { state: after } = await pull(state, independent, pushed);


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
    const config = await coreConfigSyncContributor.collect({ state }) as any;
    const collections = await coreCollectionsSyncContributor.collect({ state, isLocalMarketData }) as any;

    expect(config.brokerInstances.map((instance: { id: string }) => instance.id)).toEqual(["ibkr-main"]);
    expect(config.portfolios.map((portfolio: { id: string }) => portfolio.id)).toEqual(["main", "broker:ibkr-main:U1"]);
    expect(JSON.stringify([config, collections])).not.toMatch(/aries|SIM1|217\.74/);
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
    // A bond-like lot: sync keeps no price basis, so the copy that comes back lacks it.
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
});
