import { describe, expect, test } from "bun:test";
import { createInitialState, type AppState } from "../core/state/app/state";
import { createTestTicker } from "../test-support/ticker";
import { createDefaultConfig, TICKER_RESEARCH_PANE_ID, type PaneInstanceConfig } from "../types/config";
import type { TickerRecord } from "../types/ticker";
import { desktopAppOpensLinks } from "../utils/platform";
import { desktopHandoff } from "./desktop-handoff";
import { resolveDesktopDeepLinkAction } from "./runtime/deeplink-action";

const CHROME = "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
const SAFARI = "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15";

describe("where the web app offers the desktop app", () => {
  test("offers Mac and Windows desktops, excluding mobile devices, Linux and ChromeOS", () => {
    const opensLinks = (userAgent: string, platform: string, extra: { maxTouchPoints?: number; mobile?: boolean } = {}) => desktopAppOpensLinks({
      userAgent,
      platform,
      maxTouchPoints: extra.maxTouchPoints ?? 0,
      ...(extra.mobile === undefined ? {} : { userAgentData: { mobile: extra.mobile } }),
    });
    expect(opensLinks(`Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${CHROME}`, "MacIntel")).toBe(true);
    expect(opensLinks(`Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${SAFARI}`, "MacIntel")).toBe(true);
    expect(opensLinks("Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:143.0) Gecko/20100101 Firefox/143.0", "MacIntel")).toBe(true);
    expect(opensLinks(`Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${CHROME} Edg/141.0.0.0`, "Win32")).toBe(true);
    expect(opensLinks(`Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${CHROME}`, "Win32", { maxTouchPoints: 10 })).toBe(true);
    expect(opensLinks("Mozilla/5.0 (Windows Phone 10.0; ARM; Touch)", "Win32")).toBe(false);
    expect(desktopAppOpensLinks({ userAgentData: { platform: "Windows", mobile: true } })).toBe(false);

    expect(opensLinks("Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1", "iPhone", { maxTouchPoints: 5 })).toBe(false);
    expect(opensLinks("Mozilla/5.0 (iPad; CPU OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1", "iPad", { maxTouchPoints: 5 })).toBe(false);
    // An iPad asks for desktop sites as a Mac; only its touch screen says otherwise.
    expect(opensLinks(`Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${SAFARI}`, "MacIntel", { maxTouchPoints: 5 })).toBe(false);
    expect(opensLinks(`Mozilla/5.0 (Linux; Android 15; Pixel 9) ${CHROME.replace("Safari", "Mobile Safari")}`, "Linux armv81", { maxTouchPoints: 5, mobile: true })).toBe(false);
    expect(opensLinks(`Mozilla/5.0 (Linux; Android 15; SM-X910) ${CHROME}`, "Linux armv81", { maxTouchPoints: 5, mobile: false })).toBe(false);
    // An Android phone asking for desktop sites calls itself Linux.
    expect(opensLinks(`Mozilla/5.0 (X11; Linux x86_64) ${CHROME}`, "Linux armv81", { maxTouchPoints: 5, mobile: true })).toBe(false);
    expect(opensLinks(`Mozilla/5.0 (X11; Linux x86_64) ${CHROME}`, "Linux x86_64")).toBe(false);
    expect(opensLinks(`Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) ${CHROME}`, "Linux x86_64")).toBe(false);
    expect(desktopAppOpensLinks({})).toBe(false);
  });
});

describe("what the web app hands to the desktop app", () => {
  function workspace(options: {
    instances: PaneInstanceConfig[];
    focusedPaneId: string | null;
    paneState?: AppState["paneState"];
    tickers?: TickerRecord[];
  }): AppState {
    const config = createDefaultConfig("/unused");
    config.layout = { dockRoot: null, instances: options.instances, floating: [], detached: [] };
    return {
      ...createInitialState(config),
      focusedPaneId: options.focusedPaneId,
      paneState: options.paneState ?? {},
      tickers: new Map((options.tickers ?? [createTestTicker("NVDA")]).map((ticker) => [ticker.metadata.ticker, ticker])),
    };
  }
  const research = (instanceId: string, binding: PaneInstanceConfig["binding"], settings?: Record<string, unknown>): PaneInstanceConfig => ({
    instanceId,
    paneId: TICKER_RESEARCH_PANE_ID,
    binding,
    ...(settings ? { settings } : {}),
  });
  /** The link as the desktop app reads it. */
  const opened = (state: AppState) => {
    const handoff = desktopHandoff(state);
    return handoff ? resolveDesktopDeepLinkAction(handoff.link) : null;
  };

  test("the ticker in focus, on the tab its research pane shows", () => {
    // The research pane itself, on the tab picked in it.
    const focused = workspace({
      instances: [research("research", { kind: "fixed", symbol: "NVDA" })],
      focusedPaneId: "research",
      paneState: { research: { activeTabId: "financials" } },
    });
    expect(desktopHandoff(focused)?.link).toBe("gloomberb://ticker/NVDA%3AXNAS?tab=financials");
    expect(opened(focused)).toMatchObject({ type: "open-ticker", symbol: "NVDA:XNAS", tabId: "financials" });

    // A list in focus drives the research pane beside it: its row's ticker, that pane's tab.
    const list = workspace({
      instances: [
        { instanceId: "list", paneId: "portfolio-list", binding: { kind: "none" } },
        research("research", { kind: "follow", sourceInstanceId: "list" }),
      ],
      focusedPaneId: "list",
      paneState: { list: { cursorSymbol: "NVDA" }, research: { activeTabId: "options" } },
    });
    expect(opened(list)).toMatchObject({ type: "open-ticker", symbol: "NVDA:XNAS", tabId: "options" });

    // A pane pinned to one tab (FA) is on that tab, whatever was last picked in it.
    const pinned = workspace({
      instances: [research("fa", { kind: "fixed", symbol: "NVDA" }, { hideTabs: true, lockedTabId: "financials" })],
      focusedPaneId: "fa",
      paneState: { fa: { activeTabId: "overview" } },
    });
    expect(opened(pinned)).toMatchObject({ symbol: "NVDA:XNAS", tabId: "financials" });

    // A ticker no research pane shows opens on the desktop app's own tab.
    const chart = workspace({
      instances: [{ instanceId: "chart", paneId: "chart-composer", binding: { kind: "fixed", symbol: "NVDA" } }],
      focusedPaneId: "chart",
    });
    expect(desktopHandoff(chart)).toEqual({ ticker: "NVDA", symbol: "NVDA:XNAS", tab: null, link: "gloomberb://ticker/NVDA%3AXNAS" });

    // A pane with no ticker in focus (a calendar): the company on screen is the research pane's.
    const calendar = workspace({
      instances: [
        { instanceId: "calendar", paneId: "econ-calendar", binding: { kind: "none" } },
        research("research", { kind: "fixed", symbol: "NVDA" }),
      ],
      focusedPaneId: "calendar",
      paneState: { research: { activeTabId: "holders" } },
    });
    expect(opened(calendar)).toMatchObject({ type: "open-ticker", symbol: "NVDA:XNAS", tabId: "holders" });
  });

  test("a listing abroad and a pair keep their venue and their slash through the link", () => {
    const shown = (ticker: TickerRecord) => opened(workspace({
      instances: [research("research", { kind: "fixed", symbol: ticker.metadata.ticker })],
      focusedPaneId: "research",
      tickers: [ticker],
    }));
    // A research pane nothing was picked in is on its first tab.
    expect(shown(createTestTicker("0700", "Tencent", { exchange: "HKEX" }))).toMatchObject({ symbol: "0700:XHKG", tabId: "overview" });
    // TSE is Tokyo or Toronto: the code goes as it is, for the app to read as the venue the symbol trades on.
    expect(shown(createTestTicker("7203", "Toyota Motor", { exchange: "TSE" }))).toMatchObject({ symbol: "7203:TSE" });
    expect(shown(createTestTicker("EUR/USD", "Euro", { exchange: "" }))).toMatchObject({ type: "open-ticker", symbol: "EUR/USD" });
  });

  test("a restored pane hands over its saved row, on the tab of the research pane beside it", () => {
    const state = workspace({
      instances: [
        { instanceId: "chart", paneId: "chart-composer", binding: { kind: "fixed", symbol: "688825:XSHG" } },
        research("research", { kind: "fixed", symbol: "688825:SSE" }),
      ],
      focusedPaneId: "chart",
      paneState: { research: { activeTabId: "financials" } },
      tickers: [createTestTicker("688825:SSE", "Test Shanghai", { exchange: "SSE", currency: "CNY" })],
    });
    expect(desktopHandoff(state)).toMatchObject({ ticker: "688825:SSE", symbol: "688825:SSE", tab: "financials" });
  });

  test("nothing with no ticker on screen, for a broker's contract, or for a symbol no link carries", () => {
    expect(desktopHandoff(workspace({
      instances: [{ instanceId: "calendar", paneId: "econ-calendar", binding: { kind: "none" } }],
      focusedPaneId: "calendar",
    }))).toBeNull();
    expect(desktopHandoff(workspace({ instances: [], focusedPaneId: null }))).toBeNull();
    const shown = (ticker: TickerRecord) => desktopHandoff(workspace({
      instances: [research("research", { kind: "fixed", symbol: ticker.metadata.ticker })],
      focusedPaneId: "research",
      tickers: [ticker],
    }));
    expect(shown(createTestTicker("NVDA", "NVIDIA", {
      broker_contracts: [{ brokerId: "ibkr", brokerInstanceId: "ibkr-1", symbol: "NVDA", localSymbol: "NVDA", conId: 4815747 }],
    }))).toBeNull();
    expect(shown(createTestTicker("NVDA 270115C00200000"))).toBeNull();
  });
});
