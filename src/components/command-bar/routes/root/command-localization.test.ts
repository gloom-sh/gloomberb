import { describe, expect, test } from "bun:test";
import { getLanguage, setLanguage, t } from "../../../../i18n";
import type { AppState } from "../../../../state/app/context";
import type { Command } from "../../commands/registry";
import type { PluginRegistry } from "../../../../plugins/registry";
import { getRowPresentation } from "../../view-model";
import { getScreenFooterLeft, getScreenFooterRight } from "../../helpers";
import { createRootCommandItemBuilder } from "./command-items";
import { buildWindowModeResultItems } from "../../layout-items/window-mode";
import { buildRootShortcutItem, overviewResult } from "./shortcut-items";
import { parseRootShortcutIntent } from "./shortcuts";
import { buildListRows, type ListScreenState } from "../../list/model";

function state(): AppState {
  return {
    focusedPaneId: null,
    config: {
      watchlists: [{ id: "watchlist", name: "Watchlist" }],
      portfolios: [{ id: "main", name: "Main Portfolio", currency: "USD" }],
      brokerInstances: [],
      headerMarket: "spx",
      baseCurrency: "USD",
      fontSize: 12,
      valueFlashingEnabled: true,
      presentationMode: false,
      sinceLastVisit: true,
      newestPeriod: "right",
      rowHeight: "roomy",
      telemetry: { crashReports: true, usage: true },
      updates: { channel: "stable" },
      layouts: [],
      layout: { dockRoot: null, instances: [], floating: [], detached: [] },
    },
    updateAvailable: null,
    updateProgress: null,
    updateCheckInProgress: false,
    tickers: new Map(),
  } as unknown as AppState;
}

describe("command bar Simplified Chinese dynamic display", () => {
  test("root rows localize dynamic labels, details and trailing states at render time", () => {
    const previous = getLanguage();
    try {
      const testState = state();
      const ticker = {
        metadata: {
          ticker: "AAPL",
          name: "Apple Inc.",
          exchange: "NASDAQ",
          currency: "USD",
          assetCategory: "STK",
          portfolios: [],
          watchlists: [],
          positions: [],
        },
      };
      const builder = createRootCommandItemBuilder({
        activeCollectionId: "watchlist",
        activeTickerData: ticker as never,
        activeTickerSymbol: "AAPL",
        hasPaneSettings: () => false,
        runDirectCommand: () => {},
        state: testState,
      });
      const addCommand: Command = {
        id: "add-watchlist",
        prefix: "AW",
        label: "Add to Watchlist",
        description: "Add a ticker to a watchlist",
        hasArg: true,
        category: "Portfolio",
      };
      const rowHeightCommand: Command = {
        id: "toggle-row-height",
        prefix: "RH",
        label: "Row Height",
        description: "Give every row more room at the same text size",
        category: "Config",
      };
      setLanguage("zh-CN");
      const add = builder(addCommand);
      expect(add).toMatchObject({ label: "将 AAPL 添加到自选列表", detail: "在“自选列表”中", right: "AW" });
      const rowHeight = builder(rowHeightCommand);
      expect(rowHeight).toMatchObject({
        label: "Row Height",
        detail: "当前为宽松模式：切换回去可容纳更多行",
        right: "roomy",
      });
      const shown = getRowPresentation(rowHeight as never, true, true);
      expect(shown).toMatchObject({ label: "行高", trailing: "宽松" });
      setLanguage("en");
      expect(builder(addCommand)).toMatchObject({ label: "Add AAPL to Watchlist", detail: 'in "Watchlist"' });
      expect(getRowPresentation(builder(rowHeightCommand) as never, true, true))
        .toMatchObject({ label: "Row Height", trailing: "roomy" });
    } finally {
      setLanguage(previous);
    }
  });

  test("command bar key hints and window-mode rows preserve key names and glyphs", () => {
    const previous = getLanguage();
    try {
      setLanguage("zh-CN");
      expect(getScreenFooterLeft(null)).toBe("↑↓ 移动  Enter 选择");
      expect(getScreenFooterRight(null)).toBe("Esc 取消");
      expect(getScreenFooterRight({ query: "abc" } as never)).toBe("Backspace 删除  Esc 返回");
      const opened: string[] = [];
      const registry = {
        openWindowMode: (_paneId: string | undefined, mode: string) => { opened.push(mode); },
      } as unknown as PluginRegistry;
      const rows = buildWindowModeResultItems({
        arg: "",
        closeAll: () => {},
        focusedPaneId: "pane-1",
        pluginRegistry: registry,
      });
      expect(rows.map((row) => row.label)).toEqual(["移动窗口", "调整窗口大小"]);
      expect(rows[0]?.right).toBe("WIN move");
      setLanguage("en");
      expect(getScreenFooterLeft(null)).toBe("up/down move  enter select");
      expect(buildWindowModeResultItems({
        arg: "",
        closeAll: () => {},
        focusedPaneId: "pane-1",
        pluginRegistry: registry,
      }).map((row) => row.label)).toEqual(["Move Window", "Resize Window"]);
    } finally {
      setLanguage(previous);
    }
  });

  test("shortcut rows, overview rows and lookup hints localize without changing non-zh output", () => {
    const previous = getLanguage();
    try {
      const commands: Command[] = [
        { id: "remove-watchlist", prefix: "RW", label: "Remove from Watchlist", description: "", hasArg: true, category: "Portfolio" },
        { id: "add-portfolio", prefix: "AP", label: "Add to Portfolio", description: "", hasArg: true, category: "Portfolio" },
        { id: "remove-portfolio", prefix: "RP", label: "Remove from Portfolio", description: "", hasArg: true, category: "Portfolio" },
      ];
      const testState = state();
      const item = (command: Command) => buildRootShortcutItem({
        activeCollectionId: null,
        activeTickerSymbol: "AAPL",
        createPaneTemplateItem: () => { throw new Error("unused"); },
        createPluginCommandItem: () => { throw new Error("unused"); },
        executeCollectionCommand: () => {},
        rootShortcutIntent: parseRootShortcutIntent({
          query: `${command.prefix} AAPL`,
          commands,
          pluginCommands: [],
          paneTemplates: [],
          activeTicker: "AAPL",
        }),
        runSecurityDescriptionShortcut: () => {},
        state: testState,
      });
      setLanguage("zh-CN");
      expect(item(commands[0]!)).toMatchObject({ label: "将 AAPL 从自选列表移除" });
      expect(item(commands[1]!)).toMatchObject({ label: "将 AAPL 添加到投资组合", detail: "目标“主投资组合”" });
      expect(item(commands[2]!)).toMatchObject({ label: "将 AAPL 从投资组合移除" });
      expect(overviewResult("AAPL", () => {})).toMatchObject({ label: "Apple 概览", detail: "为 AAPL 打开概览" });

      const lookup = (results: ReturnType<typeof overviewResult>[]): ListScreenState => ({
        kind: "root", title: "", query: "", selectedIdx: 0, hoveredIdx: null, results,
        searching: false, emptyLabel: "", emptyDetail: "", footerLeft: "", footerRight: "",
      });
      const two = buildListRows(lookup([overviewResult("AAPL", () => {}), overviewResult("MSFT", () => {})]));
      expect(two.find((row) => row.kind === "message")).toMatchObject({ label: "↑↓ Choose   ·   ⇧↵ New pane" });
      expect(t((two.find((row) => row.kind === "message") as { label: string }).label)).toBe("↑↓ 选择   ·   ⇧↵ 新建面板");
      const oneShift = buildListRows(lookup([{
        ...overviewResult("AAPL", () => {}),
        secondaryAction: () => {},
      }]));
      expect(t((oneShift.find((row) => row.kind === "message") as { label: string }).label)).toBe("⇧↵ 新建面板");
      const onePlain = buildListRows(lookup([{
        ...overviewResult("AAPL", () => {}),
        secondaryAction: undefined,
      }]));
      expect(t((onePlain.find((row) => row.kind === "message") as { label: string }).label)).toBe("↵ 打开");

      setLanguage("en");
      expect(item(commands[2]!)).toMatchObject({ label: "Remove AAPL from Portfolio" });
      expect(overviewResult("AAPL", () => {})).toMatchObject({ label: "Apple overview", detail: "Open Overview for AAPL" });
      expect(t("↑↓ Choose   ·   ⇧↵ New pane")).toBe("↑↓ Choose   ·   ⇧↵ New pane");
    } finally {
      setLanguage(previous);
    }
  });

  test("workflow and shared accessibility copy has zh-CN coverage", () => {
    const previous = getLanguage();
    try {
      setLanguage("zh-CN");
      for (const text of [
        "Me", "Owner", "Only you see it", "Every member sees and edits it",
        "Create Layout", "Renaming layout…", "Creating layout…",
        "Create Watchlist", "Creating watchlist…", "Saving position…", "Adding to portfolio…",
        "Theme picker", "Narrow Sidebar", "Widen Sidebar", "Return to Main Window",
        "Load failed", "No results", "Pane", "Data",
      ]) {
        expect(t(text)).not.toBe(text);
      }
    } finally {
      setLanguage(previous);
    }
  });
});
