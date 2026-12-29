import { describe, expect, test } from "bun:test";
import type { PaneRuntimeState } from "../core/state/app/types";
import type { PaneDef } from "../types/plugin";
import type { DockLayoutNode, LayoutConfig, LayoutOrigin, PaneBinding } from "../types/config";
import type { TickerRecord } from "../types/ticker";
import { createTestTicker } from "../test-support/ticker";
import { linkedLayoutStatus } from "../layout-marketplace/linked";
import { buildAskGloomPaneAttachment } from "../ask-gloom/pane-context";
import { buildDockStack } from "../layout/pane-manager/dock-stack";
import { getLanguage, setLanguage } from "../i18n";
import { buildOwnedEntries } from "../layout-marketplace/model";
import { buildPaneSharePayload } from "./pane";
import { paneShareItemFor } from "./pane-item";
import { resolveSharedTickerForPane } from "../core/state/app/instrument";
import { layoutContentFingerprint } from "../layout-marketplace/cloud";
import { findReusablePaneInstance } from "../components/command-bar/workflow/pane-reuse";
import { attachPane, attachedPaneContext } from "../plugins/builtin/cloud/askg/pane-attachment";
import { openPrivateResearchSearch, takePrivateResearchQuery } from "../plugins/builtin/equities/research-search/focus-handoff";
import { researchSearchPlugin } from "../plugins/builtin/equities/research-search";
import { portfolioListModule } from "../plugins/builtin/portfolio/portfolio-list";
import type { PluginRegistry } from "../plugins/registry";
import { createInitialState } from "../state/app/context";
import { createDefaultConfig, type PaneInstanceConfig } from "../types/config";
import {
  materializeMarketplaceLayout,
  parseMarketplaceLayoutEntry,
  parseMarketplaceLayoutList,
  publishableMarketplaceLayout,
  publishableMarketplacePane,
} from "./portable-layout";

const component = () => null;
const panes = new Map<string, PaneDef>([
  ["twitter-feed", {
    id: "twitter-feed",
    name: "X Feed",
    component,
    defaultPosition: "right",
  }],
  ["prediction-markets", {
    id: "prediction-markets",
    name: "Prediction Markets",
    component,
    defaultPosition: "right",
  }],
  ["portfolio-list", {
    id: "portfolio-list",
    name: "Portfolio",
    component,
    defaultPosition: "left",
    portableShare: {
      private: { title: true, params: true, settings: true, state: true },
    },
  }],
]);

function portableFixture() {
  const feedId = "twitter-feed:from:@private-user";
  const predictionId = "prediction-markets:fed-search";
  const portfolioId = "portfolio-list:private-account";
  const layout = {
    dockRoot: {
      kind: "split" as const,
      axis: "horizontal" as const,
      ratio: 0.6,
      first: { kind: "pane" as const, instanceId: feedId },
      second: {
        kind: "split" as const,
        axis: "vertical" as const,
        ratio: 0.5,
        first: { kind: "pane" as const, instanceId: predictionId },
        second: { kind: "pane" as const, instanceId: portfolioId },
      },
    },
    instances: [
      {
        instanceId: feedId,
        paneId: "twitter-feed",
        title: "Semiconductor X Feed",
        params: { query: "$NVDA OR $AMD", queryType: "Latest" },
        settings: { dense: true, accessToken: "must-not-leave-device" },
        binding: { kind: "none" as const },
        placementMemory: { floating: { x: 1, y: 2, width: 20, height: 8 } },
      },
      {
        instanceId: predictionId,
        paneId: "prediction-markets",
        params: { query: "fed", scope: "polymarket" },
        binding: { kind: "follow" as const, sourceInstanceId: feedId },
      },
      {
        instanceId: portfolioId,
        paneId: "portfolio-list",
        title: "Family account",
        params: { collectionId: "family" },
        settings: { visibleCollectionIds: ["family"] },
        binding: { kind: "none" as const },
      },
    ],
    floating: [],
    detached: [],
  };
  const paneState: Record<string, PaneRuntimeState> = {
    [feedId]: {
      pluginState: {
        "gloomberb-cloud": {
          feeds: {
            feeds: [{ id: "feed-1", query: "$NVDA OR $AMD", queryType: "Latest" }],
          },
          sessionToken: "must-not-leave-device",
        },
      },
    },
    [predictionId]: {
      pluginState: {
        "prediction-markets": {
          venueScope: "polymarket",
          searchQuery: "fed",
          browseTab: "top",
        },
      },
    },
    [portfolioId]: {
      collectionId: "family",
      pluginState: { portfolio: { currentValue: 1_000_000 } },
    },
  };
  return { layout, paneState };
}

function validEntry() {
  const fixture = portableFixture();
  const payload = publishableMarketplaceLayout(fixture.layout, fixture.paneState, panes);
  return {
    id: "0123456789abcdef0123456789abcdef",
    name: "Social Desk",
    ...payload,
    author: { username: "analyst", displayName: "Analyst" },
    publishedAt: "2026-08-26T00:00:00.000Z",
  };
}

describe("layout marketplace payloads", () => {
  test("switching display language leaves shared layout and collection pane data unchanged", () => {
    const previous = getLanguage();
    try {
      const config = createDefaultConfig(":memory:");
      const def = portfolioListModule.panes![0]!;
      const registry = { panes: new Map([[def.id, def]]), paneTemplates: new Map() };
      const share = () => {
        const [home] = buildOwnedEntries(config.layouts, 0);
        const pane = home!.layout.instances.find((instance) => instance.paneId === def.id)!;
        return {
          name: home!.name,
          layout: publishableMarketplaceLayout(home!.layout, {}, registry.panes, { config }),
          pane: buildPaneSharePayload(registry, pane, {}, null, { config }),
        };
      };
      setLanguage("en");
      const original = share();
      expect(original.name).toBe("Home");
      expect(original.pane?.data.title).toBe("Portfolio");
      setLanguage("zh-CN");
      expect(share()).toEqual(original);
    } finally {
      setLanguage(previous);
    }
  });

  test("projects one pane through the same privacy contract", () => {
    const pane = publishableMarketplacePane({
      instanceId: "twitter-feed:private-source",
      paneId: "twitter-feed",
      title: "Semiconductor X Feed",
      params: { query: "$NVDA OR $AMD" },
      settings: { dense: true, accessToken: "secret" },
      binding: { kind: "follow", sourceInstanceId: "portfolio-list:private" },
    }, {
      pluginState: {
        "gloomberb-cloud": {
          feeds: { feeds: [{ query: "$NVDA OR $AMD" }] },
          sessionToken: "secret",
        },
      },
    }, panes, "NVDA");

    expect(pane.layout.instances).toEqual([{
      instanceId: "p1",
      paneId: "twitter-feed",
      title: "Semiconductor X Feed",
      params: { query: "$NVDA OR $AMD" },
      settings: { dense: true },
      binding: { kind: "fixed", symbol: "NVDA" },
    }]);
    expect(pane.paneState.p1).toMatchObject({
      pluginState: {
        "gloomberb-cloud": {
          feeds: { feeds: [{ query: "$NVDA OR $AMD" }] },
        },
      },
    });
    expect(JSON.stringify(pane)).not.toContain("private-source");
    expect(JSON.stringify(pane)).not.toContain("secret");
  });

  test("drops cache-sized pane state instead of failing the share", () => {
    const pane = publishableMarketplacePane({
      instanceId: "news-top:main",
      paneId: "prediction-markets",
      binding: { kind: "none" },
    }, {
      sort: { columnId: "time", direction: "desc" },
      "news-top:articles": Array.from({ length: 400 }, (_, index) => ({
        id: `article-${index}`,
        title: "x".repeat(200),
        publishedAt: "2026-08-26T00:00:00.000Z",
      })),
    }, panes);

    expect(pane.paneState.p1).toEqual({ sort: { columnId: "time", direction: "desc" } });
  });

  test("drops an oversized plugin-state key without taking the pane's open item with it", () => {
    const pane = publishableMarketplacePane({
      instanceId: "news-top:main",
      paneId: "prediction-markets",
      binding: { kind: "none" },
    }, {
      pluginState: {
        news: {
          "news-top:openArticleId": "article-7",
          "news-top:articles": Array.from({ length: 400 }, (_, index) => ({
            id: `article-${index}`,
            title: "x".repeat(200),
            publishedAt: "2026-08-26T00:00:00.000Z",
          })),
        },
      },
    }, panes);

    expect(pane.paneState.p1).toEqual({
      pluginState: { news: { "news-top:openArticleId": "article-7" } },
    });
  });

  test("pins a fixed binding to its public listing key and leaves the broker contract behind", () => {
    const listed = publishableMarketplacePane({
      instanceId: "chart:1",
      paneId: "twitter-feed",
      binding: { kind: "fixed", symbol: "SHEL", listing: { exchange: "LSE", name: "Shell", currency: "GBp", type: "Common Stock" } },
    }, {}, panes);
    expect(listed.layout.instances[0]?.binding).toEqual({ kind: "fixed", symbol: "SHEL:XLON" });

    const brokered = publishableMarketplacePane({
      instanceId: "chart:2",
      paneId: "twitter-feed",
      binding: {
        kind: "fixed",
        symbol: "aapl",
        instrument: { brokerId: "ibkr", brokerInstanceId: "ibkr:1", conId: 265598, symbol: "AAPL", exchange: "SMART" } as never,
      },
    }, {}, panes);
    expect(brokered.layout.instances[0]?.binding).toEqual({ kind: "fixed", symbol: "AAPL" });
    expect(JSON.stringify(brokered)).not.toContain("265598");
  });

  // A bare VOD saved on LSE is London's line here and the US one in the app of whoever gets the share.
  test("names a ticker saved abroad under a bare key by its listing, in a pane, a list and a linked layout", () => {
    const tickers = new Map<string, TickerRecord>([
      ["VOD", createTestTicker("VOD", "Vodafone", { exchange: "LSE", currency: "GBP" })],
      ["7203:TSE", createTestTicker("7203:TSE", "Toyota", { exchange: "JPX", currency: "JPY" })],
      ["600519:SSE", createTestTicker("600519:SSE", "Kweichow Moutai", { exchange: "SSE", currency: "CNY" })],
      ["MSFT", createTestTicker("MSFT", "Microsoft", { exchange: "NASDAQ", currency: "USD" })],
    ]);
    const share = (instance: Omit<PaneInstanceConfig, "instanceId" | "paneId">, saved = tickers) => (
      publishableMarketplacePane({ instanceId: "pane:1", paneId: "twitter-feed", ...instance }, {}, panes, null, { tickers: saved }).layout.instances[0]
    );
    for (const [saved, shared] of [["VOD", "VOD:XLON"], ["7203:TSE", "7203:JPX"], ["600519:SSE", "600519:SSE"], ["MSFT", "MSFT"], ["NVDA", "NVDA"]] as const) {
      const own: PaneBinding = { kind: "fixed", symbol: saved };
      expect(share({ binding: own })?.binding).toEqual({ kind: "fixed", symbol: shared });
      expect(own.symbol).toBe(saved);
    }
    expect(share({ settings: { symbols: ["VOD", "MSFT"], symbolsText: "VOD, msft", symbol: "VOD" } })?.settings)
      .toEqual({ symbols: ["VOD:XLON", "MSFT"], symbolsText: "VOD:XLON, msft", symbol: "VOD:XLON" });

    for (const [bound, context, named] of [
      // A layout published before its tickers were named for others.
      [{}, {}, "VOD"],
      [{ instrument: { brokerId: "ibkr", symbol: "VOD", exchange: "LSE" } }, {}, "VOD"],
      [{ listing: { name: "Vodafone ADR", exchange: "NASDAQ", type: "ADR" } }, {}, "VOD:XNAS"],
      [{}, { tickers }, "VOD:XLON"],
      [{ instrument: { brokerId: "ibkr", symbol: "VOD", exchange: "LSE" } }, { tickers }, "VOD:XLON"],
      [{ listing: { name: "Vodafone ADR", exchange: "NASDAQ", type: "ADR" } }, { tickers }, "VOD:XNAS"],
    ] as const) {
      const layout: LayoutConfig = { dockRoot: { kind: "pane", instanceId: "pane:1" }, floating: [], detached: [],
        instances: [{ instanceId: "pane:1", paneId: "twitter-feed", binding: { kind: "fixed", symbol: "VOD", ...bound } }] };
      // Published from here, before or after its tickers were named for others, it holds no edit of its own.
      const published = publishableMarketplaceLayout(layout, {}, panes, context);
      expect(published.layout.instances[0]?.binding).toEqual({ kind: "fixed", symbol: named });
      const contentHash = layoutContentFingerprint(published);
      const origin = { layoutId: "layout-1", revision: 1, contentHash } as LayoutOrigin;
      expect(linkedLayoutStatus({ layout, paneState: {}, origin }, panes, 1, { tickers })?.dirty).toBe(false);
      const edited = { ...layout, instances: [{ ...layout.instances[0]!, binding: { kind: "fixed" as const, symbol: "MSFT" } }] };
      expect(linkedLayoutStatus({ layout: edited, paneState: {}, origin }, panes, 1, { tickers })?.dirty).toBe(true);
    }
  });

  // A broker's sync files a holding in whatever row has the bare symbol: NYSE's Shell in the row saved for London's.
  test("shares a pane on a broker's contract or another listing by that one's venue, never the row's, in a layout, a pane and Ask Gloom", () => {
    const contract = (symbol: string, exchange: string, currency?: string, primaryExchange?: string) => (
      { brokerId: "ibkr", brokerInstanceId: "ibkr:1", conId: 900001, symbol, exchange, currency, ...(primaryExchange ? { primaryExchange } : {}) }
    );
    const shell = contract("SHEL", "NYSE", "USD"), santander = contract("SAN", "SMART", "USD", "NYSE"), london = contract("VOD", "LSE", "GBP");
    // Contracts that name no venue: in London's currency, in none, and in dollars.
    const pounds = contract("VOD", "SMART", "GBP"), unpriced = contract("SHEL", "SMART"), dollars = contract("SHEL", "", "USD");
    const row = (symbol: string, name: string, exchange: string, currency: string, held?: typeof shell) => createTestTicker(symbol, name, { exchange, currency,
      ...(held ? { broker_contracts: [held], positions: [{ portfolio: "ibkr:1:U1234567", shares: 5, broker: "ibkr", brokerInstanceId: "ibkr:1", brokerAccountId: "U1234567", brokerContractId: held.conId }] } : {}) });
    const def: PaneDef = { ...panes.get("twitter-feed")!, tickerFollower: true, shareItem: { ticker: true } };
    const registry = { panes: new Map([[def.id, def]]), paneTemplates: new Map(), brokers: new Map(), getPanePluginId: () => "ticker-core", getBrokerPluginId: () => null } as unknown as PluginRegistry;
    for (const [saved, binding, named, venue] of [
      [row("SHEL", "Shell", "LSE", "GBP", shell), { symbol: "SHEL", instrument: shell }, "SHEL", "NYSE"],
      [row("SHEL", "Shell", "LSE", "GBP", shell), { symbol: "SHEL" }, "SHEL", "NYSE"],
      [row("SAN", "Sanofi", "EPA", "EUR", santander), { symbol: "SAN", instrument: santander }, "SAN", "NYSE"],
      [row("VOD", "Vodafone", "NASDAQ", "USD"), { symbol: "VOD", instrument: london }, "VOD:XLON", "LSE"],
      [row("VOD", "Vodafone", "LSE", "GBP", london), { symbol: "VOD" }, "VOD:XLON", "LSE"],
      [row("VOD", "Vodafone", "LSE", "GBP"), { symbol: "VOD" }, "VOD:XLON", "LSE"],
      [row("VOD", "Vodafone", "LSE", "GBP"), { symbol: "VOD", listing: { name: "Vodafone ADR", exchange: "NASDAQ", type: "ADR" } }, "VOD", "NASDAQ"],
      [row("VOD", "Vodafone", "LSE", "GBP", pounds), { symbol: "VOD", instrument: pounds }, "VOD:XLON", "LSE"],
      [row("VOD", "Vodafone", "LSE", "GBP", pounds), { symbol: "VOD" }, "VOD:XLON", "LSE"],
      // Nothing says these are London's: they may be New York's.
      [row("SHEL", "Shell", "LSE", "GBP", unpriced), { symbol: "SHEL", instrument: unpriced }, "SHEL", undefined],
      [row("SHEL", "Shell", "LSE", "GBP", unpriced), { symbol: "SHEL" }, "SHEL", undefined],
      [row("SHEL", "Shell", "LSE", "USD", dollars), { symbol: "SHEL", instrument: dollars }, "SHEL", undefined],
      [row("SHEL", "Shell", "LSE", "", dollars), { symbol: "SHEL", instrument: dollars }, "SHEL", undefined],
    ] as const) {
      const instance: PaneInstanceConfig = { instanceId: "pane:1", paneId: def.id, binding: { kind: "fixed", ...binding } };
      const follower: PaneInstanceConfig = { instanceId: "pane:2", paneId: def.id, binding: { kind: "follow", sourceInstanceId: "pane:1" } };
      const config = createDefaultConfig("/gloom");
      config.layout = { dockRoot: null, instances: [instance, follower], detached: [], floating: [instance, follower].map(({ instanceId }) => ({ instanceId, x: 0, y: 0, width: 80, height: 24 })) };
      const state = { ...createInitialState(config), tickers: new Map([[saved.metadata.ticker, saved]]) };
      const share = (pane: PaneInstanceConfig) => buildPaneSharePayload(registry, pane, {}, resolveSharedTickerForPane(state, pane.instanceId), { tickers: state.tickers },
        paneShareItemFor({ pane: { instance: pane, def } as never, state, registry, personal: false }))!;
      const sharedKey = (layout: LayoutConfig) => layout.instances.map((pane) => (pane.binding?.kind === "fixed" ? pane.binding.symbol : null))[0];
      const layout = publishableMarketplaceLayout(config.layout, {}, registry.panes, { tickers: state.tickers });
      const attached = buildAskGloomPaneAttachment({ registry, pane: { instance, def }, state, layout: config.layout, title: "DES", visibleText: "" });
      // A layout names a listing picked from search by its venue's code, a US one too.
      const own = "listing" in binding ? "VOD:XNAS" : named;
      expect([sharedKey(layout.layout), sharedKey(share(instance).data.layout!.layout), sharedKey(share(follower).data.layout!.layout), attached?.symbol])
        .toEqual([own, own, named, named]);
      expect(share(instance).item?.excerpt).toBe(venue);
      expect(share(instance).item?.title).not.toContain("Sanofi");
      if (!venue) expect(share(instance).item?.title).toBe(named);
      expect(JSON.stringify([layout, share(instance), share(follower), attached])).not.toMatch(/ibkr|U1234567|900001/);
    }
  });

  test("a share says a company and a venue only where its key names that listing, as a bare key for a row that holds two does not", () => {
    const def: PaneDef = { ...panes.get("twitter-feed")!, tickerFollower: true, shareItem: { ticker: true } };
    const registry = { paneTemplates: new Map(), getPanePluginId: () => "ticker-core" } as unknown as PluginRegistry;
    const lines = { london: { exchange: "LSE", currency: "GBP" }, adr: { exchange: "NASDAQ", currency: "USD" } };
    const lots = { london: 900001, adr: 900002 };
    for (const [saved, held, portfolio, key, title, venue] of [
      [lines.london, ["london", "adr"], null, "VOD", "VOD", undefined],
      // The pane draws the first one, which here is the US listing a bare key reads as.
      [lines.london, ["adr", "london"], null, "VOD", "VOD", "NASDAQ"],
      // A list that holds one of them, as its follower shows it.
      [lines.london, ["london", "adr"], "london", "VOD", "VOD", undefined],
      [lines.london, ["london", "adr"], "adr", "VOD", "VOD", "NASDAQ"],
      // The bare key is the row's own listing, but not the one held in the second row.
      [lines.adr, ["adr", "london"], null, "VOD", "Vodafone (VOD)", "NASDAQ"],
      [lines.adr, ["london"], null, "VOD", "VOD", undefined],
      [lines.london, ["london"], null, "VOD:XLON", "Vodafone (VOD)", "LSE"],
    ] as const) {
      const ticker = createTestTicker("VOD", "Vodafone", { ...saved, portfolios: [...held],
        broker_contracts: held.map((line) => ({ brokerId: "ibkr", brokerInstanceId: "ibkr:1", conId: lots[line], symbol: "VOD", ...lines[line] })),
        positions: held.map((line) => ({ portfolio: line, shares: 5, broker: "ibkr", brokerInstanceId: "ibkr:1", brokerContractId: lots[line] })) });
      const instance: PaneInstanceConfig = { instanceId: "pane:1", paneId: def.id,
        binding: portfolio ? { kind: "follow", sourceInstanceId: "portfolio-list:main" } : { kind: "fixed", symbol: "VOD" } };
      const config = createDefaultConfig("/gloom");
      config.portfolios = held.map((id) => ({ id, name: id, currency: "USD" }));
      config.layout = { ...config.layout, instances: [...config.layout.instances, instance] };
      const state = { ...createInitialState(config), tickers: new Map([["VOD", ticker]]) };
      state.paneState["portfolio-list:main"] = { collectionId: portfolio ?? "london", cursorSymbol: "VOD" };
      const item = paneShareItemFor({ pane: { instance, def } as never, state, registry, personal: false });
      expect([resolveSharedTickerForPane(state, "pane:1"), item?.title, item?.excerpt]).toEqual([key, title, venue]);
    }
  });

  test("lets a pane pin what it resolved locally before it leaves the device", () => {
    const prepared = publishableMarketplacePane({
      instanceId: "chart:1",
      paneId: "pinning",
      settings: { symbol: "SHEL" },
    }, {}, new Map([["pinning", {
      id: "pinning",
      name: "Pinning",
      component,
      defaultPosition: "right",
      portableShare: {
        prepare: (pane, { tickers }) => ({
          ...pane,
          settings: { ...pane.settings, exchange: tickers.get(String(pane.settings?.symbol))?.metadata.exchange },
        }),
      },
    }]]), null, {
      tickers: new Map([["SHEL", { metadata: { ticker: "SHEL", exchange: "LSE" } } as never]]),
    });
    expect(prepared.layout.instances[0]?.settings).toEqual({ symbol: "SHEL", exchange: "LSE" });
  });

  // Ask Gloom is told a pane's arguments, its state among them; what the pane
  // keeps on the device when shared stays out of them too.
  test("a pane attached to Ask Gloom drops from its arguments what its prepare and prepareState drop from a share", () => {
    const portableShare = {
      prepare: (pane: PaneInstanceConfig): PaneInstanceConfig => {
        const { place: _place, ...settings } = pane.settings ?? {};
        return { ...pane, settings };
      },
      prepareState: ({ scope, ...rest }: Readonly<Record<string, unknown>>) => (typeof scope === "string" && scope.startsWith("list:") ? rest : { scope, ...rest }),
    };
    const def: PaneDef = { id: "names-board", name: "Names", component, defaultPosition: "right", portableShare };
    const instance: PaneInstanceConfig = {
      instanceId: "names-board:1",
      paneId: "names-board",
      binding: { kind: "none" },
      settings: { place: "Lyon", layer: "rail" },
    };
    const config = createDefaultConfig("/gloom");
    config.layout = { ...config.layout, instances: [...config.layout.instances, instance] };
    const initial = createInitialState(config);
    const registry = {
      paneTemplates: new Map(),
      brokers: new Map(),
      getPanePluginId: () => "names",
      getBrokerPluginId: () => null,
    } as unknown as PluginRegistry;
    const attach = (paneState: Record<string, unknown>, paneDef = def) => {
      const state = { ...initial, paneState: { ...initial.paneState, [instance.instanceId]: paneState } };
      return buildAskGloomPaneAttachment({ registry, pane: { instance, def: paneDef }, state, layout: state.config.layout, title: "Names", visibleText: "Names board" });
    };

    expect(attach({ scope: "list:family", window: "week" })?.args).toEqual({ layer: "rail", window: "week" });
    expect(attach({ scope: "sector:energy", window: "week" })?.args).toEqual({ layer: "rail", scope: "sector:energy", window: "week" });
    const shared = publishableMarketplacePane(instance, { scope: "list:family", window: "week" }, new Map([[def.id, def]]));
    expect(shared.layout.instances[0]?.settings).toEqual({ layer: "rail" });
    expect(shared.paneState.p1).toEqual({ window: "week" });

    // A rewrite that throws leaves out what it rewrites, and the pane still goes.
    const failing = () => {
      throw new Error("broken plugin");
    };
    const setupFails = attach({ scope: "sector:energy" }, { ...def, portableShare: { ...portableShare, prepare: failing } });
    expect(setupFails?.args).toEqual({ scope: "sector:energy" });
    expect(setupFails?.visibleText).toBe("Names board");
    const stateFails = attach({ scope: "list:family", window: "week" }, { ...def, portableShare: { ...portableShare, prepareState: failing } });
    expect(stateFails?.args).toEqual({ layer: "rail" });
    expect(stateFails?.title).toBe("Names");
  });

  // It reads a bare VOD as the US stock, so a list of tickers goes to it as it goes to a published layout.
  test("a pane attached to Ask Gloom names the tickers in its arguments as a published layout does", () => {
    const def: PaneDef = { id: "board", name: "Board", component, defaultPosition: "right", portableShare: { private: { settings: ["note"] } } };
    const contract = { brokerId: "ibkr", brokerInstanceId: "ibkr:1", conId: 900001, symbol: "SHEL", exchange: "NYSE", currency: "USD" };
    const tickers = new Map([
      createTestTicker("VOD", "Vodafone", { exchange: "LSE", currency: "GBP" }),
      createTestTicker("SHEL", "Shell", { exchange: "LSE", currency: "GBP", broker_contracts: [contract] }),
      createTestTicker("7203:TSE", "Toyota", { exchange: "JPX", currency: "JPY" }),
      createTestTicker("ES=F", "S&P 500 future", { exchange: "CME", currency: "USD" }),
    ].map((ticker) => [ticker.metadata.ticker, ticker]));
    const registry = { paneTemplates: new Map(), brokers: new Map(), getPanePluginId: () => "board", getBrokerPluginId: () => null } as unknown as PluginRegistry;
    const send = (settings: Record<string, unknown>, binding: PaneBinding = { kind: "none" }) => {
      const instance: PaneInstanceConfig = { instanceId: "board:1", paneId: "board", binding, settings };
      const config = createDefaultConfig("/gloom");
      config.layout = { ...config.layout, instances: [...config.layout.instances, instance] };
      const before = structuredClone(instance);
      const state = { ...createInitialState(config), tickers };
      const attached = buildAskGloomPaneAttachment({ registry, pane: { instance, def }, state, layout: config.layout, title: "Board", visibleText: "" });
      const published = publishableMarketplacePane(instance, {}, new Map([[def.id, def]]), null, { tickers }).layout.instances[0]?.settings;
      expect(instance).toEqual(before);
      expect(JSON.stringify([attached, published])).not.toMatch(/ibkr|900001/);
      return { args: attached?.args, published };
    };
    const named = { symbol: "VOD:XLON", symbolsText: "VOD:XLON, SHEL, 7203:JPX, ES=F, MSFT", range: "1Y" };
    expect(send({ symbol: "VOD", symbolsText: "VOD, SHEL, 7203:TSE, ES=F, MSFT", symbols: ["VOD", "MSFT"], range: "1Y", note: "mine" }))
      .toEqual({ args: named, published: { ...named, symbols: ["VOD:XLON", "MSFT"] } });
    // The pane's own ticker is said once.
    expect(send({ symbol: "VOD", range: "1Y" }, { kind: "fixed", symbol: "VOD" }).args).toEqual({ range: "1Y" });
  });

  test("Ask Gloom checks the original portfolio pane scope before attaching it", () => {
    const config = createDefaultConfig("/gloom");
    config.brokerInstances = [{ id: "local-broker", brokerType: "ibkr", label: "Broker", localOnly: true, config: {} }];
    config.portfolios = [
      { id: "local-portfolio", name: "Holdings", currency: "USD", brokerInstanceId: "local-broker" },
      { id: "manual-portfolio", name: "Holdings", currency: "USD" },
    ];
    const def = portfolioListModule.panes![0]!;
    const template = portfolioListModule.paneTemplates![0]!;
    const registry = {
      paneTemplates: new Map([[template.id, template]]), brokers: new Map(), getPanePluginId: () => null, getBrokerPluginId: () => null,
    };
    const build = (portfolioId: string) => {
      const instance: PaneInstanceConfig = {
        instanceId: "portfolio-list:1", paneId: def.id, binding: { kind: "none" },
        settings: { collectionScope: "custom", visibleCollectionIds: [portfolioId] },
      };
      const layout = { ...config.layout, instances: [instance] };
      return buildAskGloomPaneAttachment({
        registry, pane: { instance, def }, state: createInitialState({ ...config, layout }), layout,
        title: "PF Holdings", visibleText: "Holdings table",
      });
    };

    expect(build("local-portfolio")).toBeNull();
    const attached = attachPane(build("manual-portfolio")!);
    expect(attached.consent).toBe("pending");
    expect(attachedPaneContext({ ...attached, consent: "granted" })).toMatchObject({
      layout: { attachedPane: { title: "PF Holdings", shows: "Holdings table" } },
    });
  });

  test("a map without its plugin keeps its legacy home place out of shares and Ask Gloom", () => {
    const config = createDefaultConfig("/gloom");
    config.pluginConfig["market-overview"] = { mapHomeArea: " Hong Kong " };
    const home: PaneInstanceConfig = {
      instanceId: "world-venue-map:1", paneId: "world-venue-map", title: "Map · Ships · Hong Kong",
      settings: { place: "hong kong", layer: "ships" },
    };
    const away: PaneInstanceConfig = {
      ...home, instanceId: "world-venue-map:2", title: "Map · Ships · Singapore",
      settings: { place: "Singapore", layer: "ships" },
    };
    config.layout = {
      dockRoot: null, instances: [home, away], detached: [],
      floating: [home, away].map(({ instanceId }) => ({ instanceId, x: 0, y: 0, width: 80, height: 24 })),
    };
    const shared = publishableMarketplaceLayout(config.layout, {}, new Map(), { config });
    expect(shared.layout.instances[0]).toMatchObject({ title: "Map · Ships", settings: { layer: "ships" } });
    expect(shared.layout.instances[0]?.settings).not.toHaveProperty("place");
    expect(shared.layout.instances[1]).toMatchObject({ title: away.title, settings: away.settings });

    const def: PaneDef = { id: home.paneId, name: home.paneId, component, defaultPosition: "right", personalData: () => null };
    const attachment = buildAskGloomPaneAttachment({
      registry: { paneTemplates: new Map(), brokers: new Map(), getPanePluginId: () => null, getBrokerPluginId: () => null },
      pane: { instance: home, def }, state: createInitialState(config), layout: config.layout,
      title: home.title!, visibleText: null,
    });
    expect(attachment?.args).toEqual({ layer: "ships" });
    expect(attachment?.title).toBe("Map · Ships");
    expect(attachedPaneContext(attachPane(attachment!)).layout).toEqual({
      attachedPane: { title: "Map · Ships", arguments: { layer: "ships" } },
    });
  });

  test("a team search keeps its query out of the pane definition, shares, and default Ask Gloom context", async () => {
    const def = researchSearchPlugin.panes![0]!;
    const template = researchSearchPlugin.paneTemplates![0]!;
    const templates = new Map([[template.id, template]]);
    const query = "Sample orchard";
    const calls: Array<Parameters<NonNullable<typeof template.createInstance>>> = [];
    openPrivateResearchSearch((_id, options) => { calls.push([{} as never, options]); }, query);
    expect(takePrivateResearchQuery()).toBe(query);
    expect(takePrivateResearchQuery()).toBeNull();
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls)).not.toContain(query);
    const spec = (await template.createInstance!(...calls[0]!))!;
    const ordinary = { ...spec, instanceId: "ordinary-search", settings: { query: "Sample market" } };
    const binding = { kind: "none" } as const;
    expect(findReusablePaneInstance([{ ...ordinary, paneId: def.id, binding }], template, templates, spec, { paneDef: def })).toBeNull();
    const instance = { ...spec, instanceId: spec.instanceId!, paneId: def.id, binding };
    const config = createDefaultConfig("/gloom");
    config.layout = { ...config.layout, instances: [instance] };
    const registry = {
      paneTemplates: templates, brokers: new Map(), getPanePluginId: () => def.id, getBrokerPluginId: () => null,
    } as unknown as PluginRegistry;
    const attached = attachPane(buildAskGloomPaneAttachment({
      registry, pane: { instance, def }, state: createInitialState(config), layout: config.layout,
      title: instance.title!, visibleText: `Search: ${query}`,
    })!);
    expect(attached.consent).toBe("pending");
    expect(JSON.stringify(attachedPaneContext(attached))).not.toContain(query);
    expect(JSON.stringify(publishableMarketplacePane(instance, {}, new Map([[def.id, def]])))).not.toContain(query);
  });

  test("shares portable pane setup and state while redacting private data", () => {
    const fixture = portableFixture();
    const payload = publishableMarketplaceLayout(fixture.layout, fixture.paneState, panes);

    expect(payload.schemaVersion).toBe(2);
    expect(payload.layout.instances.map((instance) => instance.instanceId)).toEqual(["p1", "p2", "p3"]);
    expect(payload.layout.instances[0]).toEqual({
      instanceId: "p1",
      paneId: "twitter-feed",
      title: "Semiconductor X Feed",
      params: { query: "$NVDA OR $AMD", queryType: "Latest" },
      settings: { dense: true },
      binding: { kind: "none" },
    });
    expect(payload.layout.instances[1]?.binding).toEqual({ kind: "follow", sourceInstanceId: "p1" });
    expect(payload.layout.instances[2]).toEqual({
      instanceId: "p3",
      paneId: "portfolio-list",
      binding: { kind: "none" },
    });
    expect(payload.paneState.p1).toMatchObject({
      pluginState: {
        "gloomberb-cloud": {
          feeds: { feeds: [{ query: "$NVDA OR $AMD", queryType: "Latest" }] },
        },
      },
    });
    expect(payload.paneState.p2).toMatchObject({
      pluginState: { "prediction-markets": { searchQuery: "fed" } },
    });
    expect(payload.paneState.p3).toBeUndefined();
    expect(JSON.stringify(payload)).not.toContain("must-not-leave-device");
    expect(JSON.stringify(payload)).not.toContain("family");
    expect(JSON.stringify(payload)).not.toContain("private-user");
    expect(JSON.stringify(payload)).not.toContain("placementMemory");
  });

  test("keeps the config of a pane whose plugin is not installed here", () => {
    const payload = publishableMarketplaceLayout({
      dockRoot: { kind: "pane", instanceId: "tv:1" },
      instances: [{
        instanceId: "tv:1",
        paneId: "gloomberb-tv:screener",
        title: "Movers",
        params: { universe: "sp500" },
        settings: { dense: true, apiKey: "leak" },
      }],
      floating: [],
      detached: [],
    }, { "tv:1": { cursorSymbol: "NVDA", password: "no" } }, panes);
    expect(payload.layout.instances[0]).toEqual({
      instanceId: "p1",
      paneId: "gloomberb-tv:screener",
      title: "Movers",
      params: { universe: "sp500" },
      settings: { dense: true },
    });
    expect(payload.paneState.p1).toEqual({ cursorSymbol: "NVDA" });
    expect(JSON.stringify(payload)).not.toContain("leak");
    expect(JSON.stringify(payload)).not.toContain("password");
  });

  test("keeps team-scoped collection references and drops personal ones", () => {
    const layout = {
      dockRoot: { kind: "pane" as const, instanceId: "pl:1" },
      instances: [{
        instanceId: "pl:1",
        paneId: "portfolio-list",
        params: { collectionId: "team:org-1:abc" },
        settings: { collectionId: "team:org-1:abc", visibleCollectionIds: ["team:org-1:abc", "team:org-1:def"] },
      }],
      floating: [],
      detached: [],
    };
    // The real portfolio pane marks the collection fields private by name.
    const portfolioPanes = new Map<string, PaneDef>([["portfolio-list", {
      id: "portfolio-list",
      name: "Portfolio",
      component,
      defaultPosition: "left",
      portableShare: {
        private: {
          params: ["collectionId"],
          settings: ["collectionId", "visibleCollectionIds"],
          state: ["collectionId", "collectionSorts"],
        },
      },
    }]]);
    const team = publishableMarketplaceLayout(layout, { "pl:1": { collectionId: "team:org-1:abc" } }, portfolioPanes);
    expect(team.layout.instances[0]?.params).toEqual({ collectionId: "team:org-1:abc" });
    expect(team.layout.instances[0]?.settings).toEqual({
      collectionId: "team:org-1:abc",
      visibleCollectionIds: ["team:org-1:abc", "team:org-1:def"],
    });
    expect(team.paneState.p1).toEqual({ collectionId: "team:org-1:abc" });

    const personal = publishableMarketplaceLayout({
      ...layout,
      instances: [{ ...layout.instances[0]!, params: { collectionId: "main" }, settings: { collectionId: "broker:ibkr:x", visibleCollectionIds: ["team:org-1:abc", "main"] } }],
    }, { "pl:1": { collectionId: "main" } }, portfolioPanes);
    expect(personal.layout.instances[0]?.params).toBeUndefined();
    expect(personal.layout.instances[0]?.settings).toBeUndefined();
    expect(personal.paneState.p1).toBeUndefined();
  });

  test("round-trips a custom view spec through publish and materialize unchanged", () => {
    const spec = JSON.stringify({
      version: 1,
      source: { kind: "inline", pane: "SCR", argument: "sp500", options: { limit: 50 } },
      projection: { columns: [{ key: "symbol" }, { key: "change", transform: "percent" }], filters: [{ key: "change", op: "gt", value: 0.02 }], sort: { by: "change", direction: "desc" } },
      presentation: { title: "Movers", symbolKey: "symbol" },
    });
    const viewPanes = new Map<string, PaneDef>([["custom-view", { id: "custom-view", name: "View", component, defaultPosition: "right" }]]);
    const layout = {
      dockRoot: { kind: "pane" as const, instanceId: "view:1" },
      instances: [{ instanceId: "view:1", paneId: "custom-view", title: "Movers", settings: { spec } }],
      floating: [],
      detached: [],
    };
    const payload = publishableMarketplaceLayout(layout, {}, viewPanes);
    expect(payload.layout.instances[0]?.settings).toEqual({ spec });
    const materialized = materializeMarketplaceLayout(payload);
    expect(materialized.layout.instances[0]?.settings).toEqual({ spec });
    const shared = publishableMarketplacePane(layout.instances[0]!, {}, viewPanes);
    expect(shared.layout.instances[0]?.settings).toEqual({ spec });
  });

  test("materializes independent pane ids and rewrites state and follow bindings", () => {
    const entry = validEntry();
    const materialized = materializeMarketplaceLayout(
      entry,
      (paneId, index) => `${paneId}:copy-${index + 1}`,
    );

    expect(materialized.layout.instances.map((instance) => instance.instanceId)).toEqual([
      "twitter-feed:copy-1",
      "prediction-markets:copy-2",
      "portfolio-list:copy-3",
    ]);
    expect(materialized.layout.instances[1]?.binding).toEqual({
      kind: "follow",
      sourceInstanceId: "twitter-feed:copy-1",
    });
    expect(materialized.paneState["twitter-feed:copy-1"]).toEqual(entry.paneState.p1);
    expect(materialized.paneState.p1).toBeUndefined();
  });

  test("a stack travels side by side, which an older app opens, and comes back a stack here", () => {
    const list = (instanceId: string) => ({ instanceId, paneId: "prediction-markets" });
    const stackIds = Array.from({ length: 25 }, (_, index) => `tab-${index}`);
    const layout: LayoutConfig = {
      dockRoot: { kind: "split", axis: "horizontal", ratio: 0.3, first: { kind: "pane", instanceId: "feed" }, second: buildDockStack(stackIds, "tab-3")! },
      instances: [{ instanceId: "feed", paneId: "twitter-feed" }, ...stackIds.map(list)],
      floating: [],
      detached: [],
    };
    const paneState: Record<string, PaneRuntimeState> = { "tab-0": { pluginState: { keep: true } } } as Record<string, PaneRuntimeState>;
    const payload = publishableMarketplaceLayout(layout, paneState, panes);

    // No split carries tabs, the one key an older app or the gallery would refuse,
    // and 25 tabs side by side stay well within the depth a share allows.
    const depth = (node: DockLayoutNode | null): number => (node?.kind === "split" ? 1 + Math.max(depth(node.first), depth(node.second)) : 0);
    expect(JSON.stringify(payload.layout.dockRoot)).not.toContain("tabs");
    expect(depth(payload.layout.dockRoot)).toBeLessThanOrEqual(6);
    expect(payload.paneState.p2).toEqual({ pluginState: { keep: true }, dockStack: { tabs: stackIds.map((_, index) => `p${index + 2}`), shown: "p5" } });

    const opened = materializeMarketplaceLayout(payload, (paneId, index) => `${paneId}:copy-${index}`);
    const copy = (id: string) => `prediction-markets:copy-${stackIds.indexOf(id) + 1}`;
    expect(opened.layout.dockRoot).toEqual({
      kind: "split", axis: "horizontal", ratio: 0.3,
      first: { kind: "pane", instanceId: "twitter-feed:copy-0" },
      second: buildDockStack(stackIds.map(copy), copy("tab-3"))!,
    });
    expect(opened.paneState[copy("tab-0")]).toEqual({ pluginState: { keep: true } });

    // Which tab shows is no edit of a linked layout, as the rest of the arrangement is not.
    const otherTab = publishableMarketplaceLayout({ ...layout, dockRoot: { ...layout.dockRoot!, second: buildDockStack(stackIds, "tab-9")! } as DockLayoutNode }, paneState, panes);
    expect(layoutContentFingerprint(otherTab)).toBe(layoutContentFingerprint(payload));
    expect(layoutContentFingerprint(payload)).not.toBe(layoutContentFingerprint({ ...payload, paneState: {} }));
  });

  test("a split marked with tabs is no share the gallery or an older app takes", () => {
    const entry = validEntry();
    const dockRoot = entry.layout.dockRoot as Extract<DockLayoutNode, { kind: "split" }>;
    expect(parseMarketplaceLayoutEntry({ ...entry, layout: { ...entry.layout, dockRoot: { ...dockRoot, tabs: { active: "p1" } } } })).toBeNull();
  });

  test("opens a share made before the fold on the pane and tab that replaced it", () => {
    const volume = materializeMarketplaceLayout({
      layout: {
        dockRoot: null,
        instances: [{ instanceId: "short-volume:AAPL", paneId: "short-volume", binding: { kind: "fixed", symbol: "AAPL" } }],
        floating: [{ instanceId: "short-volume:AAPL", x: 0, y: 0, width: 92, height: 28 }],
        detached: [],
      },
      paneState: { "short-volume:AAPL": { pluginState: { keep: true } } },
    }, (paneId) => `${paneId}:copy`);
    expect(volume.layout.instances).toEqual([{
      instanceId: "short-interest:copy",
      paneId: "short-interest",
      binding: { kind: "fixed", symbol: "AAPL" },
      params: { tab: "volume" },
    }]);
    expect(volume.layout.floating[0]?.instanceId).toBe("short-interest:copy");
    expect(volume.paneState).toEqual({ "short-interest:copy": { pluginState: { keep: true } } });

    const credit = materializeMarketplaceLayout({
      layout: {
        dockRoot: {
          kind: "split", axis: "horizontal", ratio: 0.5,
          first: { kind: "pane", instanceId: "cdx" },
          second: { kind: "pane", instanceId: "sovr" },
        },
        instances: [
          { instanceId: "cdx", paneId: "cdx-board" },
          { instanceId: "sovr", paneId: "sovr-board" },
        ],
        floating: [],
        detached: [],
      },
      paneState: { sovr: { pluginState: {} } },
    }, (paneId) => `${paneId}:copy`);
    expect(credit.layout.instances.map((instance) => instance.paneId)).toEqual(["cdx-board"]);
    expect(credit.layout.dockRoot).toEqual({ kind: "pane", instanceId: "cdx-board:copy" });
    expect(credit.paneState).toEqual({});
  });

  test("accepts old structural entries and rejects malformed or private v2 responses", () => {
    const entry = validEntry();
    expect(parseMarketplaceLayoutList({ items: [entry] })).toEqual([entry]);

    const legacy = {
      ...entry,
      schemaVersion: 1,
      layout: {
        dockRoot: { kind: "pane", instanceId: "legacy:query-is-visible" },
        instances: [{ instanceId: "legacy:query-is-visible", paneId: "twitter-feed" }],
        floating: [],
        detached: [],
      },
    } as Record<string, unknown>;
    delete legacy.paneState;
    expect(parseMarketplaceLayoutEntry(legacy)).toMatchObject({ schemaVersion: 1, paneState: {} });

    const privateResponse = structuredClone(entry);
    privateResponse.layout.instances[0]!.settings = { sessionToken: "secret" };
    expect(parseMarketplaceLayoutEntry(privateResponse)).toBeNull();

    const rawIds = structuredClone(entry);
    rawIds.layout.instances[0]!.instanceId = "twitter-feed:raw-query";
    expect(parseMarketplaceLayoutEntry(rawIds)).toBeNull();

    const dangling = structuredClone(entry);
    dangling.layout.dockRoot = { kind: "pane", instanceId: "p99" };
    expect(parseMarketplaceLayoutEntry(dangling)).toBeNull();
  });
});
