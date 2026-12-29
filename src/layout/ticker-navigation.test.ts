import { describe, expect, test } from "bun:test";
import { findTitleTicker } from "../components/layout/pane/title";
import {
  createPaneInstance,
  isTickerPaneId,
  TICKER_RESEARCH_PANE_ID,
  type LayoutConfig,
  type PaneInstanceConfig,
} from "../types/config";
import {
  findFixedTickerPaneForSymbol,
  findTickerResearchFollower,
  resolveTickerActivation,
  resolveTickerNavigationReplacementPane,
  shouldFocusTickerNavigationTarget,
} from "./ticker-navigation";
import { getLoadablePlugins } from "../plugins/catalog";
import { resolveTickerRetargetPane, retargetTickerPane } from "./ticker-retarget";

function createLayout(instances: PaneInstanceConfig[]): LayoutConfig {
  return {
    dockRoot: { kind: "pane", instanceId: instances[0]?.instanceId ?? "" },
    instances,
    floating: instances.slice(1).map((instance, index) => ({
      instanceId: instance.instanceId,
      x: 2 + index,
      y: 2 + index,
      width: 40,
      height: 12,
    })),
    detached: [],
  };
}

describe("ticker search from a pane title", () => {
  test.each([
    ["OMON", "SPCX:XNAS", "SPCX:NASDAQ"],
    ["DES", "2330.TW:TWSE", "2330:TWSE"],
    ["DES", "PETR4.SA:B3", "PETR4:B3"],
    ["FA", "BRK.B:XNYS", "BRK.B:NYSE"],
    ["FA", "0700:XHKG", "0700:HKEX"],
    ["OMON", "BTC-USD:CCC", "BTC-USD"],
    ["Chart:", "SPCX:XNAS", "SPCX:XNAS"],
    ["OMON", "SPY", "SPY"],
  ])("selects the whole displayed listing for %s %s", (command, key, label) => {
    const title = `${command} ${label}`;
    expect(findTitleTicker(title, key)).toEqual({ start: command.length + 1, end: title.length });
  });

  test("does not turn a partial ticker or a different listing into a control", () => {
    expect(findTitleTicker("OMON SPCX:NASDAQ", "SPCX")).toBeNull();
    expect(findTitleTicker("FA 0700:HKEX", "0700:XNAS")).toBeNull();
  });
});

describe("ticker search from a pane with no ticker", () => {
  const panes = new Map(getLoadablePlugins().flatMap((plugin) => plugin.panes ?? []).map((def) => [def.id, def]));
  const tickerPanes = [...panes.keys()].filter(isTickerPaneId);
  const unbound = (paneId: string) => createPaneInstance(paneId, { instanceId: `${paneId}:open`, title: "OMON", binding: { kind: "none" } });

  // Quote Monitor takes its tickers from its own list (Edit Tickers), and INS alone is the market's insider buying.
  test("fills every built-in ticker pane in place, except the two that take theirs elsewhere", () => {
    expect(tickerPanes.length).toBeGreaterThan(10);
    const elsewhere = tickerPanes.filter((paneId) => !resolveTickerRetargetPane(createLayout([unbound(paneId)]), `${paneId}:open`, panes));
    expect(elsewhere.sort()).toEqual(["insider", "quote-monitor"]);
  });

  test("pins the picked ticker, also for the panes that follow it", () => {
    const root = unbound("options");
    const follower = createPaneInstance("ticker-news", { instanceId: "ticker-news:open", binding: { kind: "follow", sourceInstanceId: root.instanceId } });
    const layout = createLayout([root, follower]);
    const target = resolveTickerRetargetPane(layout, follower.instanceId, panes)!;
    expect(target.instanceId).toBe(root.instanceId);
    const next = retargetTickerPane(layout, target, "MSFT", { previous: null });
    expect(next.instances).toEqual([
      { ...root, title: "OMON MSFT", binding: { kind: "fixed", symbol: "MSFT" } },
      follower,
    ]);
  });
});

describe("ticker source activation", () => {
  test("focuses a bound follower unless the caller asks for a new pane", () => {
    const layout = createLayout([
      createPaneInstance("portfolio-list", {
        instanceId: "portfolio-list:main",
        binding: { kind: "none" },
      }),
      createPaneInstance("ticker-detail", {
        instanceId: "ticker-detail:main",
        binding: { kind: "follow", sourceInstanceId: "portfolio-list:main" },
      }),
    ]);

    expect(findTickerResearchFollower(layout, "portfolio-list:main")?.instanceId).toBe("ticker-detail:main");
    expect(resolveTickerActivation(layout, "portfolio-list:main")).toEqual({
      kind: "focus",
      paneId: "ticker-detail:main",
    });
    expect(resolveTickerActivation(layout, "portfolio-list:main", { newPane: true })).toEqual({ kind: "open" });
  });
});

describe("resolveTickerNavigationReplacementPane", () => {
  test("only replaces the Ticker Research pane that opened ticker navigation", () => {
    const layout = createLayout([
      createPaneInstance("portfolio-list", {
        instanceId: "portfolio-list:main",
        binding: { kind: "none" },
      }),
      createPaneInstance("comparison-chart", {
        instanceId: "comparison-chart:main",
        binding: { kind: "none" },
      }),
      createPaneInstance("ticker-detail", {
        instanceId: "ticker-detail:portfolio",
        binding: { kind: "follow", sourceInstanceId: "portfolio-list:main" },
      }),
      createPaneInstance("ticker-detail", {
        instanceId: "ticker-detail:compare",
        binding: { kind: "follow", sourceInstanceId: "comparison-chart:main" },
      }),
    ]);

    expect(
      resolveTickerNavigationReplacementPane(layout, "comparison-chart:main")?.instanceId,
    ).toBeUndefined();
    expect(
      resolveTickerNavigationReplacementPane(layout, "ticker-detail:portfolio")?.instanceId,
    ).toBe("ticker-detail:portfolio");
  });
});

describe("findFixedTickerPaneForSymbol", () => {
  test("finds only a visible fixed pane for the requested symbol", () => {
    const layout = createLayout([
      createPaneInstance("portfolio-list", {
        instanceId: "portfolio-list:main",
        binding: { kind: "none" },
      }),
      createPaneInstance("ticker-detail", {
        instanceId: "ticker-detail:follow",
        binding: { kind: "follow", sourceInstanceId: "portfolio-list:main" },
      }),
      createPaneInstance("ticker-detail", {
        instanceId: "ticker-detail:aapl",
        binding: { kind: "fixed", symbol: "AAPL" },
      }),
      createPaneInstance("ticker-detail", {
        instanceId: "ticker-detail:msft",
        binding: { kind: "fixed", symbol: "MSFT" },
      }),
    ]);

    expect(findFixedTickerPaneForSymbol(layout, "ticker-detail", "AAPL")?.instanceId).toBe("ticker-detail:aapl");
    expect(findFixedTickerPaneForSymbol(layout, "ticker-detail", "NVDA")).toBeNull();
  });

  test("does not let standalone shortcut panes collide with full Ticker Research", () => {
    const layout = createLayout([
      createPaneInstance("portfolio-list", {
        instanceId: "portfolio-list:main",
        binding: { kind: "none" },
      }),
      createPaneInstance("financial-analysis", {
        instanceId: "financial-analysis:AAPL",
        binding: { kind: "fixed", symbol: "AAPL" },
      }),
    ]);

    expect(findFixedTickerPaneForSymbol(layout, TICKER_RESEARCH_PANE_ID, "AAPL")).toBeNull();
    expect(findFixedTickerPaneForSymbol(layout, "financial-analysis", "AAPL")?.instanceId).toBe("financial-analysis:AAPL");
  });
});

describe("shouldFocusTickerNavigationTarget", () => {
  test("does not focus stale async ticker navigation after the user moves to another pane", () => {
    expect(shouldFocusTickerNavigationTarget({
      sourcePaneId: "comparison-chart:main",
      currentFocusedPaneId: "portfolio-list:main",
      targetPaneId: "ticker-detail:compare",
    })).toBe(false);
  });

  test("keeps focusing when the source pane still owns the latest interaction", () => {
    expect(shouldFocusTickerNavigationTarget({
      sourcePaneId: "comparison-chart:main",
      currentFocusedPaneId: "comparison-chart:main",
      targetPaneId: "ticker-detail:compare",
    })).toBe(true);
  });
});
