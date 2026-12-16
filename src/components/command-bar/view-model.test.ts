import { describe, expect, test } from "bun:test";
import {
  buildSections,
  PLUGIN_INSTALL_CATEGORY,
  rankTickerSearchItems,
  resolveCommandBarMode,
} from "./view-model";
import { getLanguage, setLanguage } from "../../i18n";
import { createBlankLayout, createDefaultConfig } from "../../types/config";
import { createInitialState, type AppAction } from "../../state/app/context";
import { buildOwnedEntries, filterGalleryEntries } from "../../layout-marketplace/model";
import type { PluginRegistry } from "../../plugins/registry";
import { layoutManagerModule, setLayoutManagerDispatch } from "../../plugins/builtin/app/layout-manager";
import type { CommandDef, GloomPluginContext } from "../../types/plugin";
import { buildLayoutNameWorkflowRoute } from "./workflow/builtin";
import { buildLayoutResultItems } from "./layout-items";
import { commands } from "./commands/registry";

describe("command bar view model helpers", () => {
  test("layout search adds only distinct translations and keeps the saved name for sharing", () => {
    const previous = getLanguage();
    try {
      setLanguage("en");
      const config = createDefaultConfig(":memory:");
      config.layouts.push({ name: "Alpha", layout: createBlankLayout() });
      const state = createInitialState(config);
      const panes = new Map();
      const search = (query: string) => buildLayoutResultItems({
        query, state, getState: () => state, pluginRegistry: { panes } as PluginRegistry,
        dispatch: () => {}, closeAll: () => {}, duplicatePane: () => {}, openBuiltInWorkflow: () => {},
        openInlineConfirm: () => {}, persistLayoutChange: () => {}, pushRoute: () => {},
      }).filter((item) => item.id.startsWith("layout-switch:")).map((item) => item.label);
      const gallery = (query: string) => filterGalleryEntries(buildOwnedEntries(config.layouts, 0), query, panes);
      expect(search("alpha")).toEqual(["Alpha"]);
      expect(search("alphaalpha")).toEqual([]);
      expect(gallery("alphaalpha")).toEqual([]);
      setLanguage("zh-CN");
      for (const query of ["Home", "首页"]) {
        expect(search(query)).toContain("首页");
        expect(gallery(query)[0]).toMatchObject({ name: "Home", displayName: "首页" });
      }
    } finally {
      setLanguage(previous);
    }
  });

  test("a personal 首页 keeps its name and each delete confirmation identifies the right tab", async () => {
    const previous = getLanguage();
    try {
      setLanguage("zh-CN");
      const config = createDefaultConfig(":memory:");
      config.layouts = [config.layouts[0]!, { name: "首页", nameIsDefault: false, layout: createBlankLayout() }];
      const registered: CommandDef[] = [];
      const actions: AppAction[] = [];
      await layoutManagerModule.setup!({
        getConfig: () => config,
        registerCommand: (command) => { registered.push(command); },
        notify: () => {},
      } as GloomPluginContext);
      setLayoutManagerDispatch(
        (action) => actions.push(action),
        () => ({ layout: config.layout, termWidth: 120, termHeight: 40, focusedPaneId: null }),
        (layout) => layout,
      );
      const remove = registered.find((command) => command.id === "delete-layout")!;
      const entries = buildOwnedEntries(config.layouts, 0);
      for (const [index, name] of [[0, "Home"], [1, "首页"]] as const) {
        config.activeLayoutIndex = index;
        expect(entries[index]).toMatchObject({ index, name, displayName: name });
        expect(buildLayoutNameWorkflowRoute("rename-layout", config.layouts, index).values.name).toBe(name);
        const prompt = typeof remove.confirm === "function"
          ? remove.confirm({ config, layout: config.layout, activeTicker: null, activeCollectionId: null })
          : remove.confirm;
        expect(prompt?.body.join(" ")).toContain(name);
        await remove.execute();
        expect(actions.pop()).toEqual({ type: "DELETE_LAYOUT", index });
      }
    } finally {
      layoutManagerModule.dispose?.();
      setLanguage(previous);
    }
  });

  test("resolves prefix-driven modes", () => {
    expect(resolveCommandBarMode("")).toMatchObject({ kind: "default", badge: "BROWSE" });
    expect(resolveCommandBarMode("DES NVDA")).toMatchObject({ kind: "search", badge: "DES" });
    expect(resolveCommandBarMode("T NVDA")).toMatchObject({ kind: "search", badge: "T" });
    expect(resolveCommandBarMode("TH ")).toMatchObject({ kind: "themes", badge: "THEMES" });
    expect(resolveCommandBarMode("LAY")).toMatchObject({ kind: "direct-command", badge: "COMMAND" });
    expect(resolveCommandBarMode("LMA ")).toMatchObject({ kind: "layout", badge: "LAYOUT" });
    expect(resolveCommandBarMode("NP ")).toMatchObject({ kind: "default", badge: "FILTER" });
    expect(resolveCommandBarMode("PS")).toMatchObject({ kind: "direct-command", badge: "COMMAND" });
    expect(resolveCommandBarMode("AW")).toMatchObject({ kind: "direct-command", badge: "COMMAND" });
  });

  test("can resolve modes against a renderer-specific command list", () => {
    const desktopCommands = commands.filter((command) => command.id !== "cycle-chart-renderer");
    expect(resolveCommandBarMode("CR", desktopCommands)).toMatchObject({ kind: "default", badge: "FILTER" });
  });

  test("builds sections while preserving order", () => {
    const sections = buildSections([
      { id: "a", category: "Tickers" },
      { id: "b", category: "Commands" },
      { id: "c", category: "Tickers" },
    ]);

    expect(sections.map((section) => section.category)).toEqual(["Tickers", "Commands"]);
    expect(sections[0]?.items.map((item) => item.id)).toEqual(["a", "c"]);
  });

  test("moves danger and debug sections to the end", () => {
    const sections = buildSections([
      { id: "a", category: "Tickers" },
      { id: "b", category: "Danger" },
      { id: "c", category: "Debug" },
      { id: "d", category: "Config" },
    ]);

    expect(sections.map((section) => section.category)).toEqual(["Tickers", "Config", "Danger", "Debug"]);
  });

  test("drops an offer-only section below real matches whatever its category priority", () => {
    const sections = buildSections([
      { id: "exact", category: "Exact Match", disabled: true, defaultSelectable: false },
      { id: "holders", category: "Panes" },
    ]);

    expect(sections.map((section) => section.category)).toEqual(["Panes", "Exact Match"]);
    expect(sections[0]?.items[0]?.id).toBe("holders");
  });

  test("leads with an exact symbol, then the AI, then the async sections in arrival order", () => {
    // An exactly matching symbol is the most certain answer available, so it
    // outranks the AI's reading of the same query. Below it the AI leads even
    // though it answers last, since it turns the typed sentence into commands;
    // its placeholder holds the rows meanwhile. Symbol search and documents
    // arrive in that order under the local matches, so each only pushes rows
    // below itself. Documents come from a provider, which contributes its own
    // priority.
    const items = [
      { id: "doc", category: "Documents" },
      { id: "nvda-mx", category: "Instruments" },
      { id: "nvda", category: "Exact Match" },
      { id: "holders", category: "Panes" },
      { id: "help", category: "Commands" },
      { id: "quit", category: "Application" },
      { id: "plugin-row", category: "Portfolio" },
      { id: "assist:candidate:0", category: "Ask AI" },
    ];
    const categoryPriorities = new Map([["Documents", 200]]);

    for (const sectionOrder of ["default", "app-first"] as const) {
      const sections = buildSections(items, { sectionOrder, categoryPriorities });
      expect(sections.map((section) => section.category)).toEqual([
        "Exact Match",
        "Ask AI",
        "Panes",
        "Commands",
        "Application",
        "Portfolio",
        "Instruments",
        "Documents",
      ]);
    }
  });

  test("puts an uninstalled plugin's install row above the stock sharing its code", () => {
    // PM is Philip Morris and Prediction Markets' code: Enter installs what the
    // user named, and the stock stays one row down instead of disappearing.
    const items = [
      { id: "pm-nyse", category: "Exact Match" },
      { id: "assist:candidate:0", category: "Ask AI" },
      { id: "holders", category: "Panes" },
      { id: "plugin-install:prediction-markets:PM", category: PLUGIN_INSTALL_CATEGORY },
    ];

    for (const sectionOrder of ["default", "app-first"] as const) {
      expect(buildSections(items, { sectionOrder }).map((section) => section.category))
        .toEqual([PLUGIN_INSTALL_CATEGORY, "Exact Match", "Ask AI", "Panes"]);
    }
    // One that cannot be installed on this Gloomberb is an offer, not an answer.
    const disabled = items.map((item) => item.category === PLUGIN_INSTALL_CATEGORY ? { ...item, disabled: true } : item);
    expect(buildSections(disabled).map((section) => section.category).at(-1)).toBe(PLUGIN_INSTALL_CATEGORY);
  });

  test("drops the AI's sign-up offer under the async sections", () => {
    const sections = buildSections([
      { id: "assist:sign-up", category: "Ask AI", defaultSelectable: false },
      { id: "doc", category: "Documents" },
      { id: "nvda-mx", category: "Instruments" },
      { id: "holders", category: "Panes" },
    ], { categoryPriorities: new Map([["Documents", 200]]) });

    expect(sections.map((section) => section.category)).toEqual(["Panes", "Instruments", "Documents", "Ask AI"]);
  });

  test("lets a provider's contributed priority override the built-in band", () => {
    const sections = buildSections([
      { id: "nvda-mx", category: "Instruments" },
      { id: "doc", category: "Documents" },
    ], { categoryPriorities: new Map([["Documents", -200]]) });

    expect(sections.map((section) => section.category)).toEqual(["Documents", "Instruments"]);
  });

  test("keeps non-exact ticker suggestions behind app sections in app-first order", () => {
    const sections = buildSections([
      { id: "pane", category: "Panes" },
      { id: "primary", category: "Primary Listing" },
      { id: "other", category: "Other Listings" },
      { id: "fund", category: "Funds & Derivatives" },
      { id: "saved", category: "Saved" },
      { id: "exact", category: "Exact Match" },
    ], { sectionOrder: "app-first" });

    expect(sections.map((section) => section.category)).toEqual([
      "Exact Match",
      "Panes",
      "Saved",
      "Primary Listing",
      "Other Listings",
      "Funds & Derivatives",
    ]);
  });

  test("orders ticker sections by their best-ranked candidate", () => {
    const sections = buildSections([
      { id: "primary", category: "Primary Listing" },
      { id: "saved-alternate", category: "Saved" },
      { id: "other", category: "Other Listings" },
      { id: "saved-fallback", category: "Saved" },
      { id: "fund", category: "Funds & Derivatives" },
    ], { sectionOrder: "ranked" });

    expect(sections.map((section) => section.category)).toEqual([
      "Primary Listing",
      "Saved",
      "Other Listings",
      "Funds & Derivatives",
    ]);
    expect(sections.flatMap((section) => section.items.map((item) => item.id))).toEqual([
      "primary",
      "saved-alternate",
      "saved-fallback",
      "other",
      "fund",
    ]);
  });

  test("ranks ticker search matches by symbol relevance and hides duplicate open symbols", () => {
    const items = rankTickerSearchItems([
      {
        id: "search:IVSX",
        label: "IVSX",
        detail: "Invsivx Holdings | ETF",
        category: "Search Results",
        kind: "search",
        right: "NYSE",
      },
      {
        id: "goto:AAPL",
        label: "AAPL",
        detail: "Apple Inc.",
        category: "Open",
        kind: "ticker",
        right: "NASDAQ",
      },
      {
        id: "search:APP",
        label: "APP",
        detail: "AppLovin Corp | EQUITY",
        category: "Search Results",
        kind: "search",
        right: "NASDAQ",
      },
      {
        id: "search:AAPL",
        label: "AAPL",
        detail: "Apple Inc | EQUITY",
        category: "Search Results",
        kind: "search",
        right: "NASDAQ",
      },
    ], "appl");

    expect(items.map((item) => item.id)).toEqual([
      "goto:AAPL",
      "search:APP",
    ]);
  });
});
