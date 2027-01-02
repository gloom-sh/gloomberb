import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { apiClient } from "../../../../api-client";
import type { CommandDef, GloomPluginContext, PaneTemplateDef } from "../../../../types/plugin";
import type { PluginRegistry } from "../../../../plugins/registry";
import { registerCloudAuthCommands } from "../../../../plugins/builtin/cloud/auth-commands";
import { tickerDetailModule } from "../../../../plugins/builtin/equities/ticker-detail";
import { buildTickerResearchSettingsDef, getTickerResearchPaneSettings } from "../../../../plugins/builtin/equities/ticker-detail/settings";
import { buildPluginCommandItem } from "../../commands/plugin/items";
import { canExportTable, registerPaneTableExporter } from "../../../../state/pane-table-export-registry";
import { buildPaneExportItems, buildPaneSettingResultItems } from "../../pane-settings";
import { takeKeybindingCaptureRequest } from "../../../../app/keybindings";
import { commands, type Command } from "../../commands/registry";
import { createTestTicker } from "../../../../test-support/ticker";
import { createDefaultConfig } from "../../../../types/config";
import { resolveRowBadge } from "../../list/badge";
import { isDefaultSelectable, orderListResults, type ResultItem } from "../../list/model";
import { OTHER_VENUES_CATEGORY } from "../../../../tickers/search";
import { buildPaneShortcutItems, buildPaneTemplateItem } from "../../pane-templates/items";
import { activatePickerSelectionAction } from "../../picker-activation";
import { exactMatchAfterCommands, PLUGIN_INSTALL_CATEGORY } from "../../view-model";
import { mergePlainRootTickerResults, wordNamesCommand } from "../ticker-search/results";
import { getLanguage, setLanguage, t, type AppLanguage } from "../../../../i18n";
import { buildRootResultModel, type RootResultModelOptions } from "./results";
import { fuzzyFilter } from "../../../../utils/fuzzy-search";
import { joinPastedLines } from "../../../../utils/pasted-lines";
import { readListingNames } from "../../../../tickers/search/listing-names";
import { followLocalNames } from "../ticker-search/mainland";
import { buildImmediateRootSelection, requiresListingChoice, rootEnterSelection } from "./selection";
import { buildRootShortcutFeedback } from "./shortcut-feedback";
import { buildRootShortcutItem } from "./shortcut-items";
import { parseRootShortcutIntent } from "./shortcuts";

/** The AI's rows, as the assist model files them. */
const ASSIST_CATEGORY = "Ask AI";

test("AW localizes the destination while preserving literal names, the command and English fallback", () => {
  const previous = getLanguage();
  const command: Command = { id: "add-watchlist", prefix: "AW", label: "Add to Watchlist", description: "", hasArg: true,
    argPlaceholder: "ticker", category: "Portfolio" };
  const query = "AW 贵州茅台";
  const intent = parseRootShortcutIntent({ query, commands: [command], pluginCommands: [], paneTemplates: [], activeTicker: null });
  const options = rootOptions({ rootQuery: query, rootShortcutIntent: intent, availableCommands: [command] });
  const state = { ...options.state, tickers: new Map(), config: { ...options.state.config, watchlists: [{ id: "watchlist", name: "Watchlist" }] } };
  const item = () => buildRootShortcutItem({ ...options, state });
  const preview = () => buildRootShortcutFeedback({ ...options, currentRoute: null, state });
  try {
    setLanguage("zh-CN");
    expect(item()).toMatchObject({ label: "将 贵州茅台 添加到自选列表", detail: "目标“自选列表”", right: "AW" });
    expect(preview()).toContain("“自选列表”");
    state.config.watchlists = [{ id: "mine", name: "Settings" }];
    expect(preview()).toContain("“Settings”");
    expect(item()?.detail).toBe("目标“Settings”");
    setLanguage("en");
    expect(item()).toMatchObject({ label: "Add 贵州茅台 to Watchlist", detail: 'Target "Settings"' });
    expect(preview()).toBe('Shortcut: Add 贵州茅台 to "Settings"');
  } finally {
    setLanguage(previous);
  }
});

test("Enter runs a typed DES symbol while the listing search is in flight", async () => {
  const command: Command = {
    id: "security-description", prefix: "DES", label: "Security Description", description: "Find a listing",
    category: "Search", hasArg: true, argPlaceholder: "ticker",
  };
  const opened: string[] = [];
  const options = rootOptions({
    availableCommands: [command],
    runSecurityDescriptionShortcut: (symbol) => { if (symbol) opened.push(symbol); },
  });
  const submitWhileSearching = (query: string) => rootEnterSelection({
    query,
    renderedQuery: query,
    intent: parseRootShortcutIntent({ query, commands: [command], pluginCommands: [], paneTemplates: [], activeTicker: null }),
    navigated: false,
    searchPending: true,
    resolveTyped: (typedQuery) => buildImmediateRootSelection({
      ...options,
      query: typedQuery,
      getAvailablePluginCommands: () => [],
      openPaneTemplateWorkflow: () => {},
      setRootQuery: () => {},
      startThemePicker: () => {},
    }),
  });
  const symbol = submitWhileSearching("DES SOL-USD");
  expect(symbol).toMatchObject({ typed: true, wait: false });
  await symbol.selected?.action();
  expect(opened).toEqual(["SOL-USD"]);
  expect(submitWhileSearching("DES solana")).toMatchObject({ typed: false, wait: true });
});

test("settings can be found by their translated label and their original name after a language switch", () => {
  const previous = getLanguage();
  const command: Command = {
    id: "font-size-increase", prefix: "FONT+", label: "Increase Font Size", description: "Increase the app-wide font size", category: "Config",
  };
  const matches = (rootQuery: string) => buildRootResultModel(rootOptions({ rootQuery, availableCommands: [command] }))
    .items.some((item) => item.id === command.id);
  try {
    setLanguage("zh-CN");
    const translated = t(command.label);
    expect(translated).not.toBe(command.label);
    expect(matches(translated)).toBe(true);
    expect(matches(command.label)).toBe(true);
    expect(matches(t("Settings"))).toBe(true);
    setLanguage("en");
    expect(matches(translated)).toBe(false);
  } finally {
    setLanguage(previous);
  }
});

test("exact function codes still rank first in the command bar over translated matches in zh-CN", () => {
  const previous = getLanguage();
  const availableCommands: Command[] = [
    { id: "financial-analysis", prefix: "FA", label: "Financial Analysis", description: "Company statements", category: "Research", hasArg: true },
    { id: "equity-screener", prefix: "EQS", label: "Equity Screener", description: "Screen stocks with FA metrics", category: "Markets" },
    { id: "help", prefix: "HELP", label: "Help", description: "Support and shortcuts", category: "App" },
  ];
  try {
    setLanguage("zh-CN");
    for (const [code, expectedId] of [["FA", "financial-analysis"], ["EQS", "equity-screener"], ["HELP", "help"]] as const) {
      const ordered = orderListResults(buildRootResultModel(rootOptions({ rootQuery: code, availableCommands })).items);
      expect(ordered[0]?.id, code).toBe(expectedId);
    }
  } finally {
    setLanguage(previous);
  }
});

test("the lowercase word new names a creation command rather than the NEW listing", () => {
  const command: Command = {
    id: "new-portfolio", prefix: "", label: "New Portfolio", description: "Create a new portfolio", category: "Create",
  };
  const model = buildRootResultModel(rootOptions({ rootQuery: "new", availableCommands: [command] }));
  expect(wordNamesCommand("new", model.items)).toBe(true);
  expect(wordNamesCommand("NEW", model.items)).toBe(false);
});

test("pane export needs one active table and runs on the pane that opened the bar", async () => {
  const ran: string[] = [];
  const registry: Pick<PluginRegistry, "paneExportAction"> = {
    paneExportAction: (paneId, id) => id === "pane-export-csv" && canExportTable(paneId, { tableExport: true })
      ? { shortcut: "Alt+Y", run: async () => { ran.push(paneId); } } : undefined,
  };
  const items = (rootQuery: string) => buildRootResultModel(rootOptions({
    rootQuery, availableCommands: commands.filter(command => command.id === "export-config"),
    buildPaneSettingItems: () => buildPaneExportItems("history", registry, () => { ran.push("close"); }),
  })).items;
  const csv = (query: string) => items(query).find(item => item.id === "pane-export-csv");
  expect(csv("download")).toBeUndefined();
  const unregister = registerPaneTableExporter("history", async name => name);
  try {
    expect(canExportTable("history", {})).toBe(false);
    for (const word of ["download", "export", "csv", "excel", "download data", "download csv"]) {
      expect(csv(word)?.right, word).toBe("Alt+Y");
    }
    expect(items("export").some(item => item.id === "export-config")).toBe(true);
    expect(wordNamesCommand("CSV", items("CSV"))).toBe(false);
    for (const word of ["download app", "download update", "China export growth"]) expect(csv(word), word).toBeUndefined();
    const row = csv("download")!;
    await row.action();
    expect(ran).toEqual(["close", "history"]);
    const second = registerPaneTableExporter("history", async name => name);
    try {
      expect(csv("download")).toBeUndefined();
      await row.action();
      expect(ran).toEqual(["close", "history", "close"]);
    } finally {
      second();
    }
  } finally {
    unregister();
  }
});

test("the ways to ask for an account find its command, ahead of a setting that only has the words apart", () => {
  const pluginCommands: CommandDef[] = [];
  registerCloudAuthCommands({ registerCommand: (command: CommandDef) => { pluginCommands.push(command); } } as unknown as GloomPluginContext);
  const pluginRegistry = {
    getCommandPluginId: () => undefined,
    resolvePaneSettings: () => ({
      paneId: "research", pane: { title: "NVDA" }, paneDef: {}, context: { settings: {} },
      settingsDef: buildTickerResearchSettingsDef(getTickerResearchPaneSettings(undefined)),
    }),
  } as unknown as PluginRegistry;
  const first = (rootQuery: string) => orderListResults(buildRootResultModel(rootOptions({
    rootQuery,
    pluginCommandItems: () => pluginCommands.filter((command) => !command.hidden?.())
      .map((command) => buildPluginCommandItem({ command, pluginRegistry, activeTicker: null } as Parameters<typeof buildPluginCommandItem>[0])),
    buildPaneSettingItems: (_paneId, query) => buildPaneSettingResultItems({ paneId: "research", query, pluginRegistry, openPaneSettings: () => {} }),
  })).items)[0]?.id;
  const signedIn = spyOn(apiClient, "isSignedIn").mockReturnValue(false);
  try {
    for (const query of ["log in", "login", "sign in", "signin"]) expect(first(query), query).toBe("auth-login");
    for (const query of ["sign up", "signup", "register", "create account"]) expect(first(query), query).toBe("auth-signup");
    expect(first("log in with qr")).toBe("auth-login-qr");
    expect(first("log scale")).toBe("pane-setting:overviewChartScale");
    signedIn.mockReturnValue(true);
    for (const query of ["log out", "logout", "sign out", "signout"]) expect(first(query), query).toBe("auth-logout");
  } finally {
    signedIn.mockRestore();
  }
});

test("a phrase counts from its first word that names something, and only where a word starts", () => {
  const first = (query: string, rows: string[]) => fuzzyFilter(rows, query, (row) => row, undefined, () => true)[0];
  const market = ["Earnings Days Reports due across the market", "Market Movers Gainers and losers"];
  expect(first("the market", market)).toBe(market[1]);
  expect(first("across the market", [...market].reverse())).toBe(market[0]);
  expect(first("rate cut", ["Corporate cut-offs", "Rates and cuts"])).toBe("Rates and cuts");
  expect(first("log in", ["Overview chart log scale, in the window", "Log In"])).toBe("Log In");
});

test.each(["search", "ticker"] as const)("Enter ignores a stale %s row even on the same exchange", (kind) => {
  const highlighted: ResultItem = {
    id: "hk", label: "3988", right: "HKEX", kind, category: "Instruments", detail: "Bank of China", action: () => {},
  };
  const renderedQuery = "中国银行:HKEX";
  const enter = (query: string, navigated: boolean, searchPending: boolean) => rootEnterSelection({
    query, renderedQuery, intent: { kind: "none" }, highlighted, navigated, searchPending, resolveTyped: () => null,
  });
  for (const navigated of [false, true]) {
    for (const query of ["腾讯控股-R:HKEX", "中国银行:NYSE"]) {
      const pending = enter(query, navigated, true);
      expect(pending.selected).toBeUndefined();
      expect(pending.wait).toBe(true);
      expect(enter(query, navigated, false).selected).toBeUndefined();
    }
    expect(enter(renderedQuery, navigated, false).selected).toBe(highlighted);
  }
});

test("weak functions yield to ambiguous names, but exact codes and unambiguous ticker-first shortcuts still run", async () => {
  const pane: ResultItem = {
    id: "cg", label: "Congress Trades", kind: "action", category: "Panes", shortcutQuery: "CG",
    searchText: "newly filed trades", detail: "", action: () => {},
  };
  const answered = async (query: string) => ({ matches: await readListingNames(query), state: "answered" as const });
  // Nothing has ruled the listings out yet, or ever will: the letters are inside "newly".
  for (const state of ["pending", "failed"] as const) {
    expect(requiresListingChoice("wly", [pane], { matches: null, state })).toBe(true);
    expect(requiresListingChoice("３００　ＥＴＦ", [pane], { matches: null, state })).toBe(true);
    for (const code of ["510300 ETF", "159919 ETF", "2800 ETF"]) {
      expect(requiresListingChoice(code, [pane], { matches: null, state })).toBe(false);
    }
    expect(requiresListingChoice("WLY", [{ ...pane, shortcutQuery: "WLY" }], { matches: null, state })).toBe(false);
  }
  const stocks = await answered("wly");
  expect(requiresListingChoice("ｗｌｙ", [pane], stocks)).toBe(true);
  expect(requiresListingChoice("WLY", [{ ...pane, shortcutQuery: "WLY" }], stocks)).toBe(false);
  expect(requiresListingChoice("gzmt", [pane], await answered("gzmt"))).toBe(false);
  // Several names share these letters too, and the function lists the whole word as its own.
  const rates = { ...pane, label: "Central Bank Rates", searchText: "ecb boj snb" };
  expect((await answered("snb")).matches?.listings.length).toBeGreaterThan(1);
  expect(requiresListingChoice("snb", [rates], await answered("snb"))).toBe(false);
  expect(requiresListingChoice("deli", [{ ...pane, label: "Fails to Deliver" }], await answered("deli"))).toBe(true);
  const funds = await answered("300 ETF");
  expect(requiresListingChoice("３００　ＥＴＦ", [], funds)).toBe(true);
  expect(requiresListingChoice("ETF 300", [], funds)).toBe(false);
  expect(requiresListingChoice("510300 ETF", [], await answered("510300 ETF"))).toBe(false);
  expect(requiresListingChoice("300 ETF", [], { ...funds, matches: { ...funds.matches!, fundCount: 1 } })).toBe(false);
});

test("only a function with the letters inside a word waits for the local names", () => {
  const row = (label: string, more: Partial<ResultItem>): ResultItem => ({
    id: label, label, kind: "search", category: "Instruments", detail: "", action: () => {}, ...more,
  });
  const pane = (label: string, searchText = "") => row(label, { kind: "action", category: "Panes", searchText });
  const theme = row("Change Theme", { kind: "command", category: "Config", detail: "Preview and apply themes" });
  const ask = row("vodafone · Ask Gloom", { kind: "action", category: "Ask AI" });
  for (const state of ["pending", "failed"] as const) {
    for (const [query, rows] of [
      ["aapl", [row("AAPL", { name: "Apple Inc.", category: "Exact Match" })]], ["bank", [pane("Central Bank Rates"), row("BANK", { category: "Exact Match" })]],
      ["vodaf", [ask, row("VOD", { name: "Vodafone Group" })]], ["tmobile", [row("TMUS", { name: "T-Mobile US" })]], ["microsft", [row("MSFT", { name: "Microsoft Corporation" })]],
      ["screener", [pane("Equity Screener")]], ["scree", [pane("Equity Screener")]], ["yields", [pane("Money Markets", "cash yields")]],
      // The bar reads these as asking for the row, or finds it by spelling, though the row does not have the word.
      ["config", [theme]], ["preferences", [theme]], ["screeners", [pane("Equity Screener")]], ["corrmat", [pane("Correlation Matrix")]],
    ] as const) {
      expect(requiresListingChoice(query, rows, { matches: null, state }), `${query} ${state}`).toBe(false);
    }
    expect(requiresListingChoice("WLY", [ask, pane("Congress Trades", "newly disclosed")], { matches: null, state })).toBe(true);
    // With nothing to run, Enter waits for a name that may still come.
    expect(requiresListingChoice("gzmt", [ask], { matches: null, state })).toBe(state === "pending");
  }
});

test("a name spelled in pinyin is never picked, unless search has a listing called just that", () => {
  const row = (label: string, name: string, more: Partial<ResultItem> = {}): ResultItem => ({
    id: label, label, name, kind: "search", category: "Instruments", detail: "", action: () => {}, ...more,
  });
  const listing = { name: "贵州茅台", key: "600519:SSE", code: "600519", exchange: "SSE" as const };
  const found = (pinyin: string) => [
    { state: "answered" as const, matches: { listings: [listing], exact: false, pinyin }, pinyin },
    ...(["pending", "failed"] as const).map((state) => ({ state, matches: null, pinyin })),
  ];
  const custody = row("Hong Kong CCASS Custody", "", { kind: "action", category: "Panes" });
  for (const [query, pinyin, rows, choice] of [
    ["mao tai", "mao tai", [row("600519", "Kweichow Moutai")], true],
    ["maotai:SSE", "maotai", [row("600519", "Kweichow Moutai")], true],
    ["zhaohang", "zhaohang", [row("Market", "", { kind: "action", searchText: "xzhaohangx" })], true],
    ["ping an", "ping an", [row("601318", "Ping An Insurance Group")], false],
    ["li ning:HKEX", "li ning", [row("2331", "Li Ning Company Limited"), row("LNN", "Lindsay")], false],
    // Only the row Enter would run counts, whether or not it is written with the spaces.
    ["li ning", "li ning", [row("LNN", "Lindsay"), row("2331", "Li Ning Company Limited")], true],
    ["hong kong", "hong kong", [row("H78", "Hongkong Land"), row("388", "Hong Kong Exchanges")], false],
    ["zhaohang", "zhaohang", [row("ZHAOHANG", "A real symbol")], false],
    ["hong kong", "hong kong", [custody], false],
  ] as const) {
    for (const names of found(pinyin)) expect(requiresListingChoice(query, rows, names), `${query} ${names.state}`).toBe(choice);
  }
  // A function the letters are only scattered in does not lead the listing they spell.
  const scattered = [row("Options Positioning", "", { kind: "action", detail: "sampling window, scaling" }), row("2331", "Li Ning Company Limited")];
  expect(found("li ning").map((names) => requiresListingChoice("li ning", scattered, names))).toEqual([true, false, false]);
  // Search found nothing of its own, so only a name still to come holds Enter.
  expect(found("gui zhou").map((names) => requiresListingChoice("gui zhou", [], names))).toEqual([true, true, false]);
});

test("local names that hang or fail stop holding the text, and a late answer still shows", async () => {
  const listing = { listings: [{ name: "五粮液", key: "000858:SZSE", code: "000858", exchange: "SZSE" as const }], exact: true };
  const follow = async (read: typeof readListingNames, { cancel = false } = {}) => {
    const shown: string[] = [];
    const stop = followLocalNames("wly", ({ matches, state }) => shown.push(state + ":" + (matches?.listings.length ?? 0)), { read, wait: 20 });
    // No await before this: on a busy machine even a 0ms sleep can end after the 20ms timeout.
    if (cancel) stop();
    await Bun.sleep(60);
    return shown;
  };
  expect(await follow(async () => listing)).toEqual(["answered:1"]);
  expect(await follow(() => new Promise(() => {}))).toEqual(["failed:0"]);
  expect(await follow(async () => { await Bun.sleep(40); return listing; })).toEqual(["failed:0", "answered:1"]);
  // One directory failed: the other one's rows show, and the text stays unsettled.
  expect(await follow(async (_query, options) => { if (options?.required) throw new Error("no file"); return listing; })).toEqual(["failed:1"]);
  // Stopped before the timeout and the answer: neither shows.
  expect(await follow(async () => { await Bun.sleep(40); return listing; }, { cancel: true })).toEqual([]);
});

test("Enter waits on edits and only runs a manually selected ambiguous fund shortcut", () => {
  const highlighted: ResultItem = {
    id: "etf", label: "Fund Profile", kind: "action", category: "Panes", detail: "", action: () => {}, defaultSelectable: false,
  };
  const enter = (query: string, renderedQuery: string, navigated: boolean) => rootEnterSelection({
    query, renderedQuery, navigated, highlighted, searchPending: false,
    intent: {
      kind: "complete", source: "pane-template", prefix: "ETF", label: "Fund Profile", description: "",
      argKind: "ticker", argText: "300", completionQuery: null, template: { id: "etf" } as PaneTemplateDef,
    },
    resolveTyped: (typed) => typed === "wly" ? null : highlighted,
  });
  expect(enter("300 ETF", "ETF 300", true).wait).toBe(true);
  expect(enter("wly", "ETF 300", true).selected).toBeUndefined();
  expect(enter("300 ETF", "300 ETF", false).selected).toBeUndefined();
  expect(enter("300 ETF", "300 ETF", true).selected).toBe(highlighted);
});

test.each(["CAT", "GE", "mt", "ｍｔ", "ＭＴ：ＮＹＳＥ"])("Enter on %s waits for the current result list", (query) => {
  const result = rootEnterSelection({
    query, renderedQuery: query.slice(0, -1), intent: { kind: "none" }, navigated: false, searchPending: false,
    resolveTyped: () => { throw new Error("must wait for the exact ticker check"); },
  });
  expect(result).toMatchObject({ typed: false, wait: true });
  expect(result.selected).toBeUndefined();
});

function rootOptions(overrides: Partial<RootResultModelOptions>): RootResultModelOptions {
  const empty = () => [] as ResultItem[];
  return {
    activeCollectionId: null,
    activeTickerData: null,
    activeTickerSymbol: null,
    assist: null,
    availableCommands: [],
    buildLayoutItems: empty,
    buildPaneSettingItems: empty,
    buildWindowModeItems: empty,
    createPaneTemplateItem: () => ({
      id: "template",
      label: "Template",
      detail: "",
      category: "Panes",
      kind: "action",
      action: () => {},
    }),
    createPluginCommandItem: () => ({
      id: "plugin-command",
      label: "Plugin Command",
      detail: "",
      category: "Commands",
      kind: "command",
      action: () => {},
    }),
    currentRoute: null,
    executeCollectionCommand: () => {},
    getAvailablePaneShortcutTemplates: () => [],
    hasPaneSettings: () => false,
    localTickerSearchResultItems: empty,
    nonShortcutPaneTemplateItems: empty,
    openModeRoute: () => {},
    paneShortcutItems: empty,
    pluginCommandItems: empty,
    pluginCommandResultItems: empty,
    rootQuery: "",
    rootShortcutIntent: { kind: "none" },
    runDirectCommand: () => {},
    runSecurityDescriptionShortcut: () => {},
    state: {
      config: { watchlists: [], portfolios: [] },
      focusedPaneId: null,
    } as unknown as RootResultModelOptions["state"],
    tickerActionItems: empty,
    ...overrides,
  };
}

describe("what Enter runs for text that matches a removal row", () => {
  const stocks = {
    AAPL: ["Apple Inc.", "NASDAQ", "USD"],
    PRAA: ["Portfolio Recovery Associates", "NASDAQ", "USD"],
    RMC: ["Remove Capital", "NASDAQ", "USD"],
    DLT: ["Delete Holdings", "NASDAQ", "USD"],
    REM: ["iShares Mortgage Real Estate ETF", "BATS", "USD"],
    "000001:SZSE": ["平安银行", "SZSE", "CNY"],
    "600941:SSE": ["中国移动", "SSE", "CNY"],
    "600061:SSE": ["国投资本", "SSE", "CNY"],
    "300999:SZSE": ["移除科技", "SZSE", "CNY"],
  } as const;
  const RW = "remove-watchlist", RP = "remove-portfolio", DW = "delete-watchlist", DP = "delete-portfolio";
  const savedIn = { watchlist: [true, false], portfolio: [false, true], both: [true, true] } as const;

  function optionsFor(language: AppLanguage, symbol: keyof typeof stocks, saved: keyof typeof savedIn, rootQuery: string) {
    setLanguage(language);
    const [watched, held] = savedIn[saved];
    const [name, exchange, currency] = stocks[symbol];
    const options = rootOptions({
      activeCollectionId: "watchlist",
      activeTickerSymbol: symbol,
      activeTickerData: createTestTicker(symbol, name, {
        exchange, currency, watchlists: watched ? ["watchlist"] : [], portfolios: held ? ["main"] : [],
        positions: held ? [{ portfolio: "main", shares: 100, avgCost: 10, currency, broker: "manual" }] : [],
      }),
      availableCommands: commands,
      rootQuery,
      rootShortcutIntent: parseRootShortcutIntent({ query: rootQuery, commands, pluginCommands: [], paneTemplates: [], activeTicker: symbol }),
    });
    options.state = { ...options.state, config: createDefaultConfig("/test"), paneState: {}, tickers: new Map() };
    return options;
  }
  const rows = (...args: Parameters<typeof optionsFor>) => buildRootResultModel(optionsFor(...args)).items;
  const defaults = (...args: Parameters<typeof rows>) => rows(...args).filter(isDefaultSelectable).map((row) => row.id);

  const previous = getLanguage();
  afterEach(() => setLanguage(previous));

  test("ambiguous removal text cannot select a fuzzy layout, plugin, or danger command", () => {
    for (const [language, query, expected, visible] of [
      ["en", "remove IN", undefined, ["remove-pane", "layout-close-all-floating"]],
      ["en", "remove A", undefined, ["layout-close-pane"]],
      ["en", "remove F", undefined, ["layout-close-pane", "layout-close-all-floating"]],
      ["en", "remove PAN", undefined, ["remove-pane", "layout-close-pane"]],
      ["en", "remove L", undefined, ["delete-layout", "layout-close-pane"]],
      ["en", "remove B", undefined, ["disconnect-broker-account"]],
      ["en", "Remove Pane", "remove-pane", ["remove-pane"]],
      ["en", "remove pane", "remove-pane", ["remove-pane"]],
      ["en", "Close Pane", "layout-close-pane", ["layout-close-pane"]],
      ["en", "Close All Floating Panes", "layout-close-all-floating", ["layout-close-all-floating"]],
      ["en", "remove", RP, [RP, "remove-pane", "layout-close-pane"]],
      ["en", "remove AAPL", RP, [RP]],
      ["en", "RP AAPL", `shortcut:${RP}:AAPL`, [`shortcut:${RP}:AAPL`]],
      ["zh-CN", "移除 F", undefined, ["layout-close-pane", "layout-close-all-floating"]],
      ["zh-CN", "移除面板", "remove-pane", ["remove-pane"]],
    ] as const) {
      const options = optionsFor(language, "AAPL", "portfolio", query);
      options.state.config.brokerInstances = [{ id: "ibkr-1", brokerId: "ibkr", label: "IBKR" }] as typeof options.state.config.brokerInstances;
      options.pluginCommandItems = () => [
        { id: "remove-pane", label: "Remove Pane", category: "Application", kind: "command", detail: "Remove a pane from the layout", searchText: "移除面板 remove pane close hide panel", action() {} },
        { id: "delete-layout", label: "Delete Layout", category: "Application", kind: "command", detail: "Delete the current layout preset", searchText: "delete remove layout preset", action() {} },
      ];
      options.buildLayoutItems = () => [
        { id: "layout-close-pane", label: "Close Pane", category: "Focused Pane", kind: "action", detail: "Remove the focused pane from the layout", searchText: "移除 关闭面板", action() {} },
        { id: "layout-close-all-floating", label: "Close All Floating Panes", category: "Current Layout", kind: "action", detail: "Remove 1 floating pane from the current layout", searchText: "移除 关闭所有浮动面板", action() {} },
      ];
      const matches = orderListResults(buildRootResultModel(options).items);
      for (const id of visible) {
        expect(matches.some((item) => item.id === id), `${language}:${query}:${id}`).toBe(true);
      }
      const highlighted = matches.find(isDefaultSelectable);
      expect(highlighted?.id, `${language}:${query}`).toBe(expected);
      if (expected === undefined) {
        const plainEnter = rootEnterSelection({
          query, renderedQuery: query, searchPending: false, intent: options.rootShortcutIntent,
          navigated: false, highlighted, resolveTyped: () => undefined,
        });
        expect(plainEnter.selected, `${language}:${query}:enter`).toBeUndefined();
        const chosen = matches.find((item) => item.id === visible[0]);
        const manualEnter = rootEnterSelection({
          query, renderedQuery: query, searchPending: false, intent: options.rootShortcutIntent,
          navigated: true, highlighted: chosen, resolveTyped: () => undefined,
        });
        expect(manualEnter.selected?.id, `${language}:${query}:manual`).toBe(visible[0]);
      }
    }
  });

  test.each([
    ["en", "AAPL", ["aapl", "AAPL", "apple"]],
    ["en", "PRAA", ["praa", "portfolio recovery", "recovery"]],
    ["en", "REM", ["rem", "REM"]],
    ["en", "RMC", ["remove", "Remove Capital"]],
    ["en", "DLT", ["delete", "Delete Holdings"]],
    ["es", "AAPL", ["aapl"]],
    ["ja", "AAPL", ["aapl"]],
    ["ko", "AAPL", ["aapl"]],
    ["zh-TW", "AAPL", ["aapl"]],
    ["zh-CN", "AAPL", ["aapl"]],
    ["zh-CN", "000001:SZSE", ["平安", "平安银行", "银行", "000001", "000001:SZSE", "000001:SZSE · 平安银行"]],
    ["zh-CN", "600941:SSE", ["移", "移动", "中国移动"]],
    ["zh-CN", "600061:SSE", ["资本", "国投资本"]],
    ["zh-CN", "300999:SZSE", ["移除科技", "移除", "科技"]],
  ] as const)("%s: the name, part of it or the symbol of %s runs nothing", (language, symbol, queries) => {
    for (const saved of ["watchlist", "portfolio", "both"] as const) {
      for (const query of queries) expect(defaults(language, symbol, saved, query), `${saved}: ${query}`).toEqual([]);
    }
  });

  test.each([
    // Expected defaults for watchlist only, portfolio only, then both. A missing removal must never become a deletion.
    ["en", "AAPL", "remove from watchlist", RW, undefined, RW],
    ["en", "AAPL", "remove from portfolio", undefined, RP, RP],
    ["en", "AAPL", "remove", RW, RP, RW],
    ["en", "AAPL", "remove aapl", RW, RP, RW],
    ["en", "AAPL", "remove watchlist", RW, undefined, RW],
    ["en", "AAPL", "remove AAPL from watchlist", RW, undefined, RW],
    ["en", "AAPL", "remove AAPL from portfolio", undefined, RP, RP],
    ["en", "PRAA", "remove from portfolio", undefined, RP, RP],
    ["en", "REM", "remove", RW, RP, RW],
    ["en", "RMC", "remove from watchlist", RW, undefined, RW],
    ["en", "DLT", "delete portfolio", DP, DP, DP],
    ["zh-CN", "000001:SZSE", "remove from watchlist", RW, undefined, RW],
    ["zh-CN", "000001:SZSE", "remove from portfolio", undefined, RP, RP],
    ["zh-CN", "000001:SZSE", "remove", RW, RP, RW],
    ["zh-CN", "000001:SZSE", "移除", RW, RP, RW],
    ["zh-CN", "000001:SZSE", "移除 平安银行", RW, RP, RW],
    ["zh-CN", "000001:SZSE", "移除 000001", RW, RP, RW],
    ["zh-CN", "000001:SZSE", "移除 000001 自选列表", RW, undefined, RW],
    ["zh-CN", "000001:SZSE", "移除 000001 投资组合", undefined, RP, RP],
    ["zh-CN", "000001:SZSE", "移除 自选列表", RW, undefined, RW],
    ["zh-CN", "000001:SZSE", "移除 投资组合", undefined, RP, RP],
    ["zh-CN", "000001:SZSE", "从自选列表移除", RW, undefined, RW],
    ["zh-CN", "000001:SZSE", "将 000001:SZSE · 平安银行 从自选列表移除", RW, undefined, RW],
    ["zh-CN", "000001:SZSE", "将 000001:SZSE · 平安银行 从投资组合移除", undefined, RP, RP],
    ["zh-CN", "600941:SSE", "移除", RW, RP, RW],
    ["zh-CN", "600061:SSE", "从投资组合移除", undefined, RP, RP],
    ["zh-CN", "300999:SZSE", "从自选列表移除", RW, undefined, RW],
    // Naming the list is not asking to remove the stock from it.
    ["en", "AAPL", "aapl watchlist", undefined, "add-watchlist", undefined],
    ["zh-CN", "300999:SZSE", "移除科技 自选", undefined, undefined, undefined],
    ["zh-CN", "000001:SZSE", "平安银行 自选", undefined, undefined, undefined],
    ["en", "AAPL", "delete watchlist", DW, DW, DW],
    ["en", "AAPL", "delete portfolio", DP, DP, DP],
    ["en", "PRAA", "delete portfolio", DP, DP, DP],
    ["zh-CN", "000001:SZSE", "delete watchlist", DW, DW, DW],
    ["zh-CN", "000001:SZSE", "delete portfolio", DP, DP, DP],
    ["zh-CN", "000001:SZSE", "删除自选列表", DW, DW, DW],
    ["zh-CN", "000001:SZSE", "删除投资组合", DP, DP, DP],
  ] as const)("%s: with %s, \"%s\" runs the command it names", (language, symbol, query, watchlist, portfolio, both) => {
    for (const saved of ["watchlist", "portfolio", "both"] as const) {
      const expected = { watchlist, portfolio, both }[saved];
      const matches = rows(language, symbol, saved, query);
      expect(matches.find(isDefaultSelectable)?.id, saved).toBe(expected);
      expect(orderListResults(matches).find(isDefaultSelectable)?.id, saved).toBe(expected);
    }
  });

  test.each([
    ["en", "AAPL", "portfolio", "My Watchlist", "remove from watchlist"],
    ["en", "AAPL", "watchlist", "My Portfolio", "remove from portfolio"],
    ["en", "AAPL", "portfolio", "MSFT", "remove MSFT from portfolio"],
    ["en", "AAPL", "watchlist", "MSFT", "remove MSFT"],
    ["en", "AAPL", "portfolio", "Remove Capital", "Remove Capital"],
    ["en", "AAPL", "portfolio", "Income", "remove IN"],
    ["en", "AAPL", "watchlist", "Tech", "remove AAP"],
    ["zh-CN", "000001:SZSE", "portfolio", "My Watchlist", "remove from watchlist"],
    ["zh-CN", "000001:SZSE", "watchlist", "My Portfolio", "remove from portfolio"],
    ["zh-CN", "000001:SZSE", "portfolio", "我的自选列表", "移除 自选列表"],
    ["zh-CN", "000001:SZSE", "watchlist", "我的投资组合", "移除 投资组合"],
    ["zh-CN", "000001:SZSE", "portfolio", "600000:SSE", "移除 600000:SSE"],
    ["zh-CN", "000001:SZSE", "watchlist", "浦发银行", "移除 浦发银行"],
  ] as const)("%s: %s in a %s called %s cannot be removed by '%s'", async (lang, symbol, saved, name, query) => {
    const options = optionsFor(lang, symbol, saved, query);
    const { portfolios, watchlists } = options.state.config;
    const collection = saved === "portfolio" ? portfolios[0]! : watchlists[0]!;
    collection.name = name;
    options.activeCollectionId = collection.id;
    await expectNoRemoval(options, saved);
  });

  test.each([
    ["en", "AAPL", "portfolio", "AAPL", "remove from portfolio AAPL"],
    ["en", "AAPL", "watchlist", "AAPL", "remove from watchlist AAPL"],
    ["en", "AAPL", "portfolio", "AAPL", "remove portfolio AAPL"],
    ["zh-CN", "000001:SZSE", "portfolio", "000001", "移除 投资组合 000001"],
    ["zh-CN", "000001:SZSE", "watchlist", "000001", "移除 自选列表 000001"],
    ["zh-CN", "000001:SZSE", "portfolio", "平安银行", "从投资组合移除 平安银行"],
  ] as const)("%s: %s in Main and a second %s called %s stays in both for '%s'", async (lang, symbol, saved, name, query) => {
    const options = optionsFor(lang, symbol, saved, query);
    const { portfolios, watchlists } = options.state.config;
    const ticker = options.activeTickerData!.metadata;
    const focused = saved === "portfolio" ? portfolios[0]! : watchlists[0]!;
    focused.name = "Main";
    options.activeCollectionId = focused.id;
    if (saved === "portfolio") {
      portfolios.push({ id: "other", name, currency: ticker.currency });
      ticker.portfolios.push("other");
      ticker.positions.push({ ...ticker.positions[0]!, portfolio: "other", shares: 40 });
    } else {
      watchlists.push({ id: "other", name });
      ticker.watchlists.push("other");
    }
    await expectNoRemoval(options, saved);
  });

  async function expectNoRemoval(options: RootResultModelOptions, saved: "watchlist" | "portfolio") {
    const query = options.rootQuery;
    const ran: string[] = [];
    options.runDirectCommand = (command) => { ran.push(command.id); };
    const matches = orderListResults(buildRootResultModel(options).items);
    expect(matches.some((item) => item.id === (saved === "portfolio" ? RP : RW))).toBe(true);

    // Enter can arrive while the previous query is still on screen, while
    // providers are answering, or once the results have settled.
    const earlier = buildRootResultModel({ ...options, rootQuery: "remove" }).items.find(isDefaultSelectable);
    expect(earlier?.id).toBe(saved === "portfolio" ? RP : RW);
    const highlighted = matches.find(isDefaultSelectable);
    const waits: boolean[] = [];
    for (const [renderedQuery, searchPending] of [["remove", true], [query, true], [query, false]] as const) {
      const result = rootEnterSelection({
        query, renderedQuery, searchPending, intent: options.rootShortcutIntent, navigated: false,
        highlighted: renderedQuery === query ? highlighted : earlier,
        resolveTyped: (text) => buildImmediateRootSelection({
          ...options, query: text, getAvailablePluginCommands: () => [], openPaneTemplateWorkflow() {},
          setRootQuery() {}, startThemePicker() {},
        }),
      });
      await result.selected?.action();
      waits.push(result.wait);
    }
    expect(ran).toEqual([]);
    expect(waits).toEqual([true, true, false]);
  }

  test.each([["en", "AAPL"], ["zh-CN", "000001:SZSE"]] as const)(
    "%s: explicit removal shortcuts still use their own rows for %s", (language, symbol) => {
      for (const saved of ["watchlist", "portfolio", "both"] as const) {
        for (const [code, command] of [["RW", RW], ["RP", RP]]) {
          for (const query of [code, `${code} ${symbol}`]) {
            expect(defaults(language, symbol, saved, query)[0], query).toBe(`shortcut:${command}:${symbol}`);
          }
        }
      }
    },
  );

  test("a removal row the text does not run is still listed for the arrows and the mouse", () => {
    const results = rows("zh-CN", "000001:SZSE", "both", "平安银行");
    const stock: ResultItem = {
      id: "stock", label: "000001:SZSE", detail: "平安银行", kind: "ticker", category: "Saved", action() {},
    };
    expect(orderListResults([...results, stock], { sectionOrder: "app-first" }).find(isDefaultSelectable)).toBe(stock);
    const listed = results.filter((row) => row.id === RW || row.id === RP);
    expect(listed).toHaveLength(2);
    for (const highlighted of listed) {
      const select = (navigated: boolean) => rootEnterSelection({
        query: "平安银行", renderedQuery: "平安银行", intent: { kind: "none" }, highlighted, navigated, searchPending: false, resolveTyped: () => null,
      }).selected;
      expect([select(false), select(true)]).toEqual([undefined, highlighted]);
    }
  });
});

test("Chinese function names promote only available built-ins and preserve a same-name plugin action", () => {
  const previous = getLanguage();
  const opened: string[] = [];
  const row = (id: string, label: string, right: string): ResultItem => ({
    id, label, right, kind: "command", category: "Alerts", detail: "",
    action: () => { opened.push(id); },
  });
  const custom = row("custom-alert", "创建提醒", "CUSTOM");
  const builtin = row("set-alert", "Add Alert", "SA");
  const search = (rootQuery: string, owner = "alerts", commands = [custom, builtin]) => buildRootResultModel(rootOptions({
    rootQuery,
    pluginRegistry: { getCommandPluginId: () => owner, getPaneTemplatePluginId: () => undefined },
    pushRoute: () => {},
    pluginCommandItems: () => commands,
  })).items;
  try {
    setLanguage("zh-CN");
    for (const phrase of ["创建提醒", "添加提醒", "设置提醒", "到价提醒"]) {
      expect(search(phrase)[0]?.id).toBe("set-alert");
    }
    const list = { ...row("pane-template:alerts-pane:", "Alerts", "ALRT"), kind: "action" as const };
    for (const rootQuery of ["查看提醒", "价格提醒", "涨跌提醒", "预警", "到价提醒"]) {
      const sameName = row("custom", rootQuery, "CUSTOM");
      const items = buildRootResultModel(rootOptions({
        rootQuery, activeTickerSymbol: "600519:SSE",
        pluginRegistry: { getCommandPluginId: () => "alerts", getPaneTemplatePluginId: () => "alerts" },
        pushRoute: () => {},
        pluginCommandItems: () => [sameName, list, builtin],
      })).items;
      expect(items[0]?.id).toBe(rootQuery === "到价提醒" ? builtin.id : list.id);
      if (rootQuery === "到价提醒") expect(items[0]?.name).toBe("600519:SSE");
      expect(items).toContain(sameName);
      const disabled = buildRootResultModel(rootOptions({
        rootQuery, activeTickerSymbol: "600519:SSE",
        pluginRegistry: { getCommandPluginId: () => "alerts", getPaneTemplatePluginId: () => "alerts" },
        pushRoute: () => {},
        pluginCommandItems: () => [sameName, list, builtin],
        state: { config: { watchlists: [], portfolios: [], disabledPlugins: ["alerts"] }, focusedPaneId: null } as unknown as RootResultModelOptions["state"],
      })).items;
      expect(disabled[0]?.id).toBe(sameName.id);
    }
    expect(search("创建提醒")).toEqual([builtin, custom]);
    expect(search("创建提醒", "external")).toEqual([custom]);
    expect(search("创建提醒", "alerts", [custom])).toEqual([custom]);
    expect(search("创建提醒 600519:SSE")).not.toContain(builtin);
    expect(opened).toEqual([]);
    void search("创建提醒")[1]!.action();
    expect(opened).toEqual(["custom-alert"]);
    for (const language of ["en", "zh-TW"] as const) {
      setLanguage(language);
      expect(search("创建提醒")).toEqual([custom]);
    }
  } finally {
    setLanguage(previous);
  }
});

test("Chinese price phrases prefer user names and available price templates over incidental descriptions", () => {
  const previous = getLanguage();
  const row = (id: string, label: string): ResultItem => ({
    id, label, category: "Panes", kind: "action", detail: "", action: () => {},
  });
  const price = row("pane-template:graph-price-pane:", "Graph Price");
  const dailyAlert = row("alerts", "日线提醒");
  const user = row("custom", "日线");
  const search = (items: ResultItem[], owner = "ticker-core") => buildRootResultModel(rootOptions({
    rootQuery: "日线",
    pluginRegistry: { getCommandPluginId: () => undefined, getPaneTemplatePluginId: () => owner },
    pushRoute: () => {},
    paneShortcutItems: () => items,
  })).items;
  try {
    setLanguage("zh-CN");
    expect(search([dailyAlert, price])[0]?.id).toBe(price.id);
    expect(search([dailyAlert, price, user])[0]?.id).toBe(user.id);
    expect(search([dailyAlert])[0]?.defaultSelectable).toBe(false);
    expect(search([dailyAlert, price], "external").some(item => item.id === price.id)).toBe(false);
    setLanguage("en");
    expect(search([dailyAlert, price])).toEqual([dailyAlert]);
  } finally {
    setLanguage(previous);
  }
});

test("自选股 opens the only watchlist, asks which of several by their own names, and makes the first of none", () => {
  const previous = getLanguage();
  const routes: unknown[] = [];
  let opened = 0;
  const pane: ResultItem = { id: "pane-template:new-watchlist-pane:", label: "Watchlist", detail: "", category: "Panes", kind: "action",
    action: () => { opened += 1; } };
  const create: Command = { id: "new-watchlist", prefix: "", label: "New Watchlist", description: "", category: "Create" };
  const search = (watchlists: { id: string; name: string }[], disabledPlugins: string[] = []) => buildRootResultModel(rootOptions({
    rootQuery: "自选股",
    availableCommands: [create],
    pluginRegistry: { getCommandPluginId: () => undefined, getPaneTemplatePluginId: () => "portfolio" },
    pushRoute: (route) => { routes.push(route); },
    // As the bar offers it: not without a watchlist, nor with its plugin off.
    nonShortcutPaneTemplateItems: () => watchlists.length && !disabledPlugins.length ? [pane] : [],
    state: { config: { watchlists, portfolios: [], disabledPlugins }, focusedPaneId: null } as unknown as RootResultModelOptions["state"],
  })).items[0];
  try {
    setLanguage("zh-CN");
    const lists = [{ id: "a", name: "Settings" }, { id: "b", name: "核心" }, { id: "c", name: "核心" }];
    // No code beside it: PF, the one this pane shares, opens the portfolio.
    expect(search(lists.slice(0, 1))).toEqual(pane);
    void search(lists.slice(0, 1))!.action();
    expect([opened, routes.length]).toEqual([1, 0]);
    void search(lists)!.action();
    expect(opened).toBe(1);
    expect(routes).toMatchObject([{ kind: "picker", pickerId: "open-watchlist",
      options: [{ id: "a", label: "Settings" }, { id: "b", label: "核心" }, { id: "c", label: "核心" }] }]);
    expect(search([])?.id).toBe("new-watchlist");
    expect(search([], ["portfolio"])).toBeUndefined();
    expect(search(lists, ["portfolio"])).toBeUndefined();
  } finally {
    setLanguage(previous);
  }
});

test("the watchlist picker opens the list picked by id, and nothing once that list is gone", async () => {
  const lists = [{ id: "b", name: "核心" }, { id: "c", name: "核心" }];
  const opened: unknown[] = [];
  let closed = 0;
  const pick = async (selectedId: string, watchlists = lists) => {
    activatePickerSelectionAction({
      route: { kind: "picker", pickerId: "open-watchlist", title: "", query: "", selectedIdx: 0, hoveredIdx: null,
        options: lists.map(({ id, name }) => ({ id, label: name })) },
      selectedId,
      closeAll: () => { closed += 1; },
      pluginRegistry: {
        getConfig: () => ({ watchlists }),
        getPaneTemplatePluginId: () => "portfolio",
        createPaneFromTemplateAsync: async (...args: unknown[]) => { opened.push(args); },
      },
    } as unknown as Parameters<typeof activatePickerSelectionAction>[0]);
    await Promise.resolve();
  };
  await pick("c", lists.slice(0, 1));
  expect([opened.length, closed]).toEqual([0, 0]);
  await pick("c");
  expect(opened).toEqual([["new-watchlist-pane", { values: { watchlistId: "c" } }]]);
  expect(closed).toBe(1);
});

test("a plain request opens Overview deliberately, while a typed code leaves the active tab alone", async () => {
  const commands: Command[] = [{ id: "security-description", prefix: "DES", label: "Description",
    description: "Find a listing", category: "Search", hasArg: true, argPlaceholder: "ticker" }];
  const paneTemplates: PaneTemplateDef[] = [{ id: "gp", paneId: "chart", label: "Price chart", description: "",
    shortcut: { prefix: "GP", argKind: "ticker" } }];
  const opened: unknown[] = [];
  const results = (rootQuery: string) => buildRootResultModel(rootOptions({
    availableCommands: commands, rootQuery,
    rootShortcutIntent: parseRootShortcutIntent({ query: rootQuery, commands, paneTemplates, activeTicker: "MSFT" }),
    runSecurityDescriptionShortcut: (symbol, options) => { opened.push([symbol, options]); },
  })).items;
  for (const query of ["NVDA chart", "chart for nvidia"]) {
    expect(results(query).map(({ label, right }) => [label, right])).toEqual([
      ["Chart NVIDIA", "GP NVDA"], ["NVIDIA overview", "DES NVDA"],
    ]);
  }
  expect(results("VOD:LSE chart")[1]!.label).toBe("VOD:LSE overview");
  await results("chart apple")[1]!.action();
  await results("price of Google")[0]!.secondaryAction!();
  expect(opened).toEqual([["AAPL", { tabId: "overview" }], ["GOOGL", { tabId: "overview", forceNewPane: true }]]);
  expect(results("GP AAPL")).toHaveLength(1);
});

const paneRow: ResultItem = {
  id: "pane-template:margin-monitor",
  label: "Margin Monitor",
  detail: "Track account margin",
  category: "Panes",
  kind: "action",
  action: () => {},
};

const documentRow: ResultItem = {
  id: "search-provider:research-search:documents:hit-1",
  label: "Q3 earnings call",
  detail: "CALL",
  category: "Documents",
  kind: "action",
  lines: [{ segments: [{ text: "margin pressure", emphasis: "match" }] }],
  action: () => {},
};

test("exact FA metrics lead the pane matches and open the named ratio tab", () => {
  const template = tickerDetailModule.paneTemplates!.find((entry) => entry.shortcut?.prefix === "FA")!;
  const registry = { getPaneTemplatePluginId: () => null, allPlugins: new Map(), panes: new Map() } as unknown as PluginRegistry;
  for (const [query, label, statement] of [
    ["interest coverage", "Leverage", "leverage"], ["coverage ratio", "Leverage", "leverage"],
    ["net debt/EBITDA", "Leverage", "leverage"], ["current ratio", "Liquidity", "liquidity"], ["quick ratio", "Liquidity", "liquidity"],
    ["ROE", "Profitability", "profitability"], ["margins", "Profitability", "profitability"], ["asset turnover", "Efficiency", "efficiency"],
    ["P/E", "Valuation", "valuation"], ["EV/EBITDA", "Valuation", "valuation"],
  ] as const) {
    const ran: unknown[] = [];
    const { items } = buildRootResultModel(rootOptions({
      rootQuery: query,
      paneShortcutItems: () => [
        { ...paneRow, label: query },
        ...buildPaneShortcutItems({
          templates: [template], searchedQuery: query, registry,
          createItem: (entry, options) => buildPaneTemplateItem({
            template: entry, pluginRegistry: registry, ...options,
            runPaneTemplateShortcut: (_template, arg, preset) => { ran.push([arg, preset]); },
            shouldOpenTemplateConfig: () => false, openPaneTemplateWorkflow: () => {}, openPaneTemplateDirect: () => {},
          }),
        }),
      ],
    }));
    const first = orderListResults(items)[0];
    expect(first, query).toMatchObject({ label: "Financial Analysis", name: label, right: "FA" });
    first!.action();
    expect(ran, query).toEqual([["", { statement }]]);
    if (query === "ROE") {
      const listing: ResultItem = { ...paneRow, id: "ticker:ROE", label: "ROE", kind: "ticker", category: "Exact Match", right: "NYSE ARCA" };
      const categoryPriorities = wordNamesCommand(query, items) ? exactMatchAfterCommands() : undefined;
      const results = orderListResults(mergePlainRootTickerResults(query, [listing], items), { sectionOrder: "app-first", categoryPriorities });
      expect(results[0]).toBe(first);
      expect(results.some((result) => result.id === listing.id)).toBe(true);
    }
  }
});

describe("provider rows in the root result model", () => {
  test("land after the local matches instead of displacing them", () => {
    const { items } = buildRootResultModel(rootOptions({
      rootQuery: "margin",
      paneShortcutItems: () => [paneRow],
      providerResultItems: [documentRow],
    }));

    expect(orderListResults(items).map((item) => item.id)).toEqual([paneRow.id, documentRow.id]);
  });

  test("leave the local matches alone when a provider contributes nothing", () => {
    const { items } = buildRootResultModel(rootOptions({
      rootQuery: "margin",
      paneShortcutItems: () => [paneRow],
      providerResultItems: [],
    }));

    expect(items.map((item) => item.id)).toEqual([paneRow.id]);
  });

  test("an exact ticker stays ahead of the News, Filings and Documents sections", () => {
    const tickerRow: ResultItem = {
      id: "ticker:AAPL",
      label: "AAPL",
      detail: "Apple Inc.",
      category: "Search Results",
      kind: "ticker",
      right: "NASDAQ",
      action: () => {},
    };
    const storyRow: ResultItem = {
      id: "search-provider:news:loaded-stories:story-1",
      label: "AAPL guides higher",
      detail: "Wire",
      category: "News",
      kind: "action",
      action: () => {},
    };
    const filingRow: ResultItem = {
      id: "search-provider:sec:filings:0000320193-25-000079",
      label: "Annual Report",
      detail: "Apple Inc.",
      badge: "10-K",
      category: "Filings",
      kind: "action",
      action: () => {},
    };
    const { items } = buildRootResultModel(rootOptions({
      rootQuery: "AAPL",
      providerResultItems: [documentRow, filingRow, storyRow],
    }));
    const ordered = orderListResults(mergePlainRootTickerResults("AAPL", [tickerRow], items), {
      sectionOrder: "app-first",
      categoryPriorities: new Map([["News", 190], ["Filings", 195], ["Documents", 200]]),
    });

    expect(ordered[0]).toMatchObject({ id: tickerRow.id, category: "Exact Match" });
    expect(ordered.map((item) => item.id)).toEqual([tickerRow.id, storyRow.id, filingRow.id, documentRow.id]);
  });

  test("a code's own rows lead, and only the rows asked to follow it come after", () => {
    const templateRow = { ...paneRow, id: "template", label: "New Chat Pane" };
    const { items } = buildRootResultModel(rootOptions({
      rootQuery: "chat",
      providerMatchItems: [chatRow("general", "#general")],
      createPaneTemplateItem: () => templateRow,
      rootShortcutIntent: {
        kind: "partial",
        source: "pane-template",
        prefix: "CHAT",
        label: "Chat",
        description: "",
        argKind: "text",
        argText: "",
        completionQuery: null,
        template: { id: "new-chat-pane" } as unknown as PaneTemplateDef,
      },
    }));

    expect(orderListResults(items).map((item) => item.id)).toEqual(["template", chatRow("general", "#general").id]);
  });

  test("a function's code typed alone that is a ticker too is offered as the ticker under the function", () => {
    // CATL is Catalysts and Contemporary Amperex Technology's own name for itself.
    const opened: Array<[string, string | undefined]> = [];
    const catalysts = { ...paneRow, id: "pane-template:catalysts", label: "Catalysts" };
    const intent = (argText: string) => ({
      kind: "partial" as const,
      source: "pane-template" as const,
      prefix: "CATL",
      label: "Catalysts",
      description: "",
      argKind: "ticker" as const,
      argText,
      completionQuery: null,
      template: { id: "catalysts" } as unknown as PaneTemplateDef,
    });
    const build = (rootQuery: string, commands: Command[]) => buildRootResultModel(rootOptions({
      rootQuery,
      availableCommands: commands,
      createPaneTemplateItem: () => catalysts,
      openModeRoute: (screen, query) => { opened.push([screen, query]); },
      rootShortcutIntent: intent(rootQuery.split(" ")[1] ?? ""),
    })).items;
    const des = { id: "security-description", prefix: "DES", name: "Security Description" } as Command;
    const items = build("CATL", [des]);
    expect(build("ＣＡＴＬ", [des]).map((item) => item.id)).toEqual(items.map((item) => item.id));
    expect(items.map((item) => item.id)).toEqual(["pane-template:catalysts", "ticker-code:CATL"]);
    items[1]!.action?.();
    expect(opened).toEqual([["ticker-search", "CATL"]]);
    // With a ticker after it, or no security search to open, the code is the function alone.
    expect(build("CATL 3750", [des]).map((item) => item.id)).toEqual(["pane-template:catalysts"]);
    expect(build("CATL", []).map((item) => item.id)).toEqual(["pane-template:catalysts"]);
  });
});

function chatRow(id: string, label: string, keywords: string[] = []): ResultItem {
  return {
    id: `search-provider:chat:conversations:${id}`,
    label,
    detail: "Channel",
    category: "Chat",
    kind: "action",
    searchText: [label, ...keywords].join(" "),
    action: () => {},
  };
}

describe("in-memory provider rows in the root result model", () => {
  const agentRow: ResultItem = {
    id: "pane-template:agents",
    label: "Agent Activity",
    detail: "Track what agents changed",
    category: "Panes",
    kind: "action",
    action: () => {},
  };
  const genRow: ResultItem = { ...agentRow, id: "command:gen", label: "GEN Monitor", category: "Commands" };

  test("rank as one block at the place of their best row, in the order the provider gave", () => {
    // The provider leads with the unread DM; the bar's own matcher would put #general first.
    const unreadDm = chatRow("dm", "@gena", ["gena"]);
    const general = chatRow("general", "#general", ["general"]);
    const { items } = buildRootResultModel(rootOptions({
      rootQuery: "gen",
      paneShortcutItems: () => [agentRow, genRow],
      providerMatchItems: [unreadDm, general],
    }));

    // Sections follow their best row: "GEN" is the text itself, "gena" starts
    // with it, and "agent" only holds it.
    expect(orderListResults(items).map((item) => item.id)).toEqual([
      genRow.id,
      unreadDm.id,
      general.id,
      agentRow.id,
    ]);
  });

  test("still show when the bar's own matcher finds none of them, after its matches", () => {
    const member = chatRow("group", "Macro desk");
    const { items } = buildRootResultModel(rootOptions({
      rootQuery: "gen",
      paneShortcutItems: () => [agentRow],
      providerMatchItems: [member],
    }));

    expect(items.map((item) => item.id)).toEqual([agentRow.id, member.id]);
  });

  test("sit under Suggested in the empty bar, ahead of the browse list", () => {
    const general = chatRow("general", "#general");
    const { items } = buildRootResultModel(rootOptions({
      rootQuery: "",
      buildRecentTickerItem: (symbol) => ({ ...paneRow, id: `ticker:${symbol}`, label: symbol, kind: "ticker" }),
      state: {
        config: { watchlists: [], portfolios: [], recentCommands: [] },
        recentTickers: ["AAPL"],
        focusedPaneId: null,
      } as unknown as RootResultModelOptions["state"],
      paneShortcutItems: () => [paneRow],
      providerMatchItems: [general],
    }));

    expect(orderListResults(items).map((item) => item.id)).toEqual(["ticker:AAPL", general.id, paneRow.id]);
  });
});

describe("assist rows in the root result model", () => {
  const assist = {
    enabled: true,
    auto: true,
    state: { status: "idle" as const },
    onAsk: () => {},
    onSignUp: () => {},
    onRunCandidate: () => {},
  };

  test("lead the list ahead of provider rows and keep the Thinking placeholder", () => {
    const { items } = buildRootResultModel(rootOptions({
      rootQuery: "margin",
      assist,
      paneShortcutItems: () => [paneRow],
      providerResultItems: [documentRow],
    }));

    expect(orderListResults(items, { categoryPriorities: new Map([["Documents", 200]]) }).map((item) => item.id))
      .toEqual(["assist:pending", paneRow.id, documentRow.id]);
  });

  test("the local matcher no longer drags in panes whose keywords scatter the letters", () => {
    const optionsRow: ResultItem = {
      id: "pane-template:options-calculator",
      label: "Options Calculator",
      detail: "Price options with the Black-Scholes model and view the Greeks",
      searchText: "options greeks implied volatility derivatives pricing",
      category: "Panes",
      kind: "action",
      action: () => {},
    };
    const { items } = buildRootResultModel(rootOptions({
      rootQuery: "nvidia",
      paneShortcutItems: () => [optionsRow],
    }));
    expect(items).toEqual([]);

    const { items: abbreviated } = buildRootResultModel(rootOptions({
      rootQuery: "opt calc",
      paneShortcutItems: () => [optionsRow],
    }));
    expect(abbreviated.map((item) => item.id)).toEqual([optionsRow.id]);
  });
});

describe("the plugin install row in the root result model", () => {
  const installRow: ResultItem = {
    id: "plugin-install:prediction-markets:PM",
    label: "Prediction Markets",
    detail: "Event markets",
    category: PLUGIN_INSTALL_CATEGORY,
    kind: "action",
    right: "PM",
    action: () => {},
  };

  test("leads without claiming the query, so the AI and provider rows stay below it", () => {
    const { items } = buildRootResultModel(rootOptions({
      rootQuery: "PM",
      assist: {
        enabled: true,
        auto: true,
        state: { status: "idle" as const },
        onAsk: () => {},
        onSignUp: () => {},
        onRunCandidate: () => {},
      },
      pluginInstallItem: installRow,
      providerResultItems: [documentRow],
    }));

    expect(orderListResults(items, { categoryPriorities: new Map([["Documents", 200]]) }).map((item) => item.id))
      .toEqual([installRow.id, "assist:pending", documentRow.id]);
  });
});

describe("recents in the root result model", () => {
  const newsTemplate = {
    id: "ticker-news-pane",
    paneId: "ticker-news",
    label: "Ticker News",
    description: "News for one ticker",
    shortcut: { prefix: "CN", argKind: "ticker" },
  } as PaneTemplateDef;
  const recentPanes = [
    { id: "pane-template:ticker-news-pane", label: "Ticker News", arg: "MSFT" },
    { id: "pane-template:ticker-news-pane", label: "Ticker News" },
  ];
  const stateWith = (recentTickers: string[], recentCommands: unknown[]) => ({
    focusedPaneId: null,
    config: { watchlists: [], portfolios: [], recentCommands },
    recentTickers,
  }) as unknown as RootResultModelOptions["state"];
  const recentState = stateWith(["AAPL"], recentPanes);
  const tickerRow = (symbol: string): ResultItem => ({
    id: `ticker:${symbol}`,
    label: symbol,
    detail: "",
    category: "Exact Match",
    kind: "ticker",
    action: () => {},
  });
  const templateRow = (template: PaneTemplateDef, options?: { createOptions?: { arg?: string } }): ResultItem => ({
    id: `pane-template:${template.id}`,
    label: template.label,
    detail: template.description ?? "",
    category: "Panes",
    kind: "action",
    right: template.shortcut?.prefix,
    action: () => created.push(options?.createOptions?.arg),
  });
  let created: Array<string | undefined> = [];

  test("an empty bar leads with recent tickers, then recent panes that run again with their ticker", () => {
    created = [];
    const { items } = buildRootResultModel(rootOptions({
      buildRecentTickerItem: tickerRow,
      createPaneTemplateItem: templateRow,
      getRecentPaneTemplate: (id) => (id === newsTemplate.id ? newsTemplate : undefined),
      state: recentState,
    }));

    const recentRows = items.filter((item) => item.category === "Suggested");
    expect(recentRows.map((item) => [item.id, item.label])).toEqual([
      ["ticker:AAPL", "AAPL"],
      ["recent:pane-template:ticker-news-pane:MSFT", "Ticker News MSFT"],
      ["recent:pane-template:ticker-news-pane", "Ticker News"],
    ]);
    expect(orderListResults(items)[0]?.id).toBe("ticker:AAPL");
    recentRows[1]?.action();
    expect(created).toEqual(["MSFT"]);
  });

  test("a typed query drops the recents, and a pane the bar no longer offers is skipped", () => {
    const { items } = buildRootResultModel(rootOptions({
      buildRecentTickerItem: tickerRow,
      createPaneTemplateItem: templateRow,
      rootQuery: "news",
      state: recentState,
    }));
    expect(items.filter((item) => item.category === "Suggested")).toEqual([]);

    // A disabled plugin's template, one that cannot open for the stored
    // ticker, and an entry that is not a pane template.
    const { items: emptyBar } = buildRootResultModel(rootOptions({
      createPaneTemplateItem: templateRow,
      getRecentPaneTemplate: () => undefined,
      state: stateWith([], [...recentPanes, { id: "reset-all-data", label: "Reset All Data" }]),
    }));
    expect(emptyBar.filter((item) => item.category === "Suggested")).toEqual([]);
  });

  test("keeps the section short", () => {
    const { items } = buildRootResultModel(rootOptions({
      buildRecentTickerItem: tickerRow,
      createPaneTemplateItem: templateRow,
      getRecentPaneTemplate: () => newsTemplate,
      state: stateWith(
        ["A", "B", "C", "D", "E", "F"],
        ["A", "B", "C", "D", "E", "F"].map((arg) => ({ id: "pane-template:ticker-news-pane", label: "Ticker News", arg })),
      ),
    }));
    expect(items.filter((item) => item.category === "Suggested").map((item) => item.label)).toEqual([
      "A", "B", "C", "D", "Ticker News A", "Ticker News B", "Ticker News C", "Ticker News D",
    ]);
  });
});

describe("Start Here in the empty bar", () => {
  const template = (id: string, prefix: string): PaneTemplateDef => ({
    id,
    paneId: id,
    label: id,
    description: "",
    shortcut: { prefix },
  }) as PaneTemplateDef;
  // No comparison chart and no portfolio pane here, as on a host without them.
  const templates = [template("graph-price", "GP"), template("relative-valuation", "RV"), template("economic-calendar", "ECO")];
  const describeCommand = {
    id: "security-description",
    prefix: "DES",
    label: "Description",
    description: "Open security details",
    category: "Search",
  } as Command;

  test("follows Suggested in plain words with the code in the badge column, each row running its code's own row", () => {
    const ran: string[] = [];
    const templateRow = (entry: PaneTemplateDef): ResultItem => ({
      id: `pane-template:${entry.id}:`,
      label: entry.label,
      detail: "",
      category: "Panes",
      kind: "action",
      right: entry.shortcut?.prefix,
      shortcutQuery: entry.shortcut?.prefix,
      action: () => { ran.push(entry.id); },
    });
    const { items } = buildRootResultModel(rootOptions({
      availableCommands: [describeCommand],
      buildRecentTickerItem: (symbol) => ({ ...paneRow, id: `ticker:${symbol}`, label: symbol, kind: "ticker" }),
      state: {
        config: { watchlists: [], portfolios: [], recentCommands: [], commandBarOpens: 1 },
        recentTickers: ["AAPL"],
        focusedPaneId: null,
      } as unknown as RootResultModelOptions["state"],
      getAvailablePaneShortcutTemplates: (query) => templates.filter((entry) => entry.shortcut?.prefix === query),
      createPaneTemplateItem: templateRow,
      paneShortcutItems: () => templates.map(templateRow),
      openModeRoute: (screen) => { ran.push(screen); },
    }));
    const ordered = orderListResults(items);

    expect(ordered[0]?.id).toBe("ticker:AAPL");
    const startHere = ordered.filter((item) => item.category === "Start Here");
    expect(ordered.slice(1, 1 + startHere.length)).toEqual(startHere);
    // The comparison chart is missing, so relative valuation answers "Compare stocks".
    expect(startHere.map((item) => [item.label, item.right])).toEqual([
      ["Look up a company", "DES"],
      ["Chart a stock", "GP"],
      ["Compare stocks", "RV"],
      ["Check the economy", "ECO"],
    ]);
    expect(startHere.map((item) => resolveRowBadge(item)?.text)).toEqual(["DES", "GP", "RV", "ECO"]);

    startHere[0]?.action();
    startHere[1]?.action();
    expect(ran).toEqual(["ticker-search", "graph-price"]);
  });

  /**
   * Review, 12 Nov 2026: a recent CHAT and PF were listed in Suggested and
   * again in Panes, and Start Here's PF again below it.
   */
  test("lists a function once, in the first group that runs it as its code does", () => {
    const chart = { ...template("graph-price", "GP"), shortcut: { prefix: "GP", argKind: "ticker" } } as PaneTemplateDef;
    const all = [chart, ...templates.slice(1), template("new-chat-pane", "CHAT"), template("new-collection-pane", "PF")];
    const templateRow = (entry: PaneTemplateDef): ResultItem => ({
      id: `pane-template:${entry.id}:`,
      label: entry.label,
      detail: "",
      category: "Panes",
      kind: "action",
      right: entry.shortcut?.prefix,
      shortcutQuery: entry.shortcut?.prefix,
      action: () => {},
    });
    const { items } = buildRootResultModel(rootOptions({
      availableCommands: [describeCommand],
      state: {
        config: {
          watchlists: [],
          portfolios: [],
          commandBarOpens: 1,
          recentCommands: [{ id: "pane-template:new-chat-pane" }, { id: "pane-template:graph-price", arg: "NVDA" }],
        },
        recentTickers: [],
        focusedPaneId: null,
      } as unknown as RootResultModelOptions["state"],
      getRecentPaneTemplate: (id) => all.find((entry) => entry.id === id),
      getAvailablePaneShortcutTemplates: (query) => all.filter((entry) => entry.shortcut?.prefix === query),
      createPaneTemplateItem: templateRow,
      paneShortcutItems: () => all.map(templateRow),
      openModeRoute: () => {},
    }));
    const codes = orderListResults(items).map((item) => `${item.category} ${item.shortcutQuery ?? item.id}`);

    expect(codes.filter((row) => row.endsWith(" CHAT"))).toEqual(["Suggested CHAT"]);
    expect(codes.filter((row) => row.endsWith(" PF"))).toEqual(["Start Here PF"]);
    expect(codes.filter((row) => row.endsWith(" DES"))).toEqual(["Start Here DES"]);
    // GP NVDA is a chart of NVDA, not what GP alone opens, so GP keeps its rows.
    expect(codes.filter((row) => row.endsWith(" GP"))).toEqual(["Suggested GP", "Start Here GP"]);
  });
});

describe("a pasted list in the root result model", () => {
  const assist = { enabled: true, auto: true, state: { status: "idle" as const }, onAsk: () => {}, onSignUp: () => {}, onRunCandidate: () => {} };

  test("a list the bar flattened leads with adding its symbols, Bloomberg's cells whole, and the AI is still offered", () => {
    // 2 Nov 2026: a pasted list offered Ask AI only.
    const added: Array<[string, string | undefined]> = [];
    const { items } = buildRootResultModel(rootOptions({
      rootQuery: "NFE US Equity RAD US Equity TUP US Equity CZR",
      assist,
      executeCollectionCommand: (commandId, rawInput) => { added.push([commandId, rawInput]); },
    }));
    const ordered = orderListResults(items);
    expect([ordered[0]?.label, ordered[0]?.detail]).toEqual(["Add 4 symbols to a watchlist", "NFE US Equity, RAD US Equity, TUP US Equity, CZR"]);
    expect(ordered.some((item) => item.category === ASSIST_CATEGORY)).toBe(true);
    ordered[0]!.action();
    expect(added).toEqual([["add-watchlist", "NFE US Equity, RAD US Equity, TUP US Equity, CZR"]]);
    for (const rootQuery of ["NFE, RAD", "Apple, Microsoft, Nvidia", "NFE RAD TUP", "0700 9988 1810"]) {
      const { items: rows } = buildRootResultModel(rootOptions({ rootQuery }));
      expect(rows.some((item) => item.id.startsWith("pasted-list:")), rootQuery).toBe(true);
    }
  });

  test("a sheet's noise among a pasted column is left out and named, never the reason the list is a search", () => {
    // Rows of a 300-line paste, as the bar joins them: one cell of its noise, a code with a venue suffix or a ticker
    // in lower case made the whole list a search for Ask AI.
    const lines = [
      "  GT US Equity  ", "OPTU US Equity", "KSS US Equity", "NAVI US Equity", "F US Equity", "0017.HK", "D05.SI", "VOD.L", "005930.KS",
      "GARAN.IS", "    gt    ", "oPtU ", " kss", "UNIT", "  MPW  ", "SLG", "OP", "OPI", "N/A", "--", "#REF!", "1.234,50", "Subtotal",
    ];
    const first = (rootQuery: string) => {
      const ordered = orderListResults(buildRootResultModel(rootOptions({ rootQuery, assist })).items);
      return [ordered[0]?.label, ordered[0]?.detail];
    };
    expect(first(joinPastedLines(lines.join("\n"), true))).toEqual([
      "Add 18 symbols to a watchlist",
      "GT US Equity, OPTU US Equity, KSS US Equity, NAVI US Equity, F US Equity, 0017.HK and 12 more · leaves out N/A -- #REF! 1.234,50 Subtotal",
    ]);
    expect(first(joinPastedLines(["  GT US Equity  ", "OPTU US Equity", "UNIT", "  MPW  ", "N/A", "#REF!", "1.234,50", "Subtotal"].join("\n"), "list"))).toEqual([
      "Add 4 symbols to a watchlist", "GT US Equity, OPTU US Equity, UNIT, MPW · leaves out N/A #REF! 1.234,50 Subtotal",
    ]);
  });

  test("a sentence with a comma or a name in capitals is no list, and the AI keeps its rows", () => {
    // Review of the first cut: these led with "Add N symbols" and the AI's rows were gone.
    for (const rootQuery of [
      "how did NVDA do today, and why?", "NEW FORTRESS ENERGY INC", "BANK OF AMERICA", "Hello, world",
      "palo alto networks", "AAPL MSFT", "what is NFE", "NFE US Equity", "SAP SE SIEMENS AG", "is NVDA up vs AMD and INTC",
    ]) {
      const { items: rows } = buildRootResultModel(rootOptions({ rootQuery, assist }));
      expect(rows.some((item) => item.id.startsWith("pasted-list:")), rootQuery).toBe(false);
      expect(rows.some((item) => item.category === ASSIST_CATEGORY), rootQuery).toBe(true);
    }
  });

  test("explicit-venue queries never auto-open off-venue rows on Enter and suppress Ask AI", () => {
    const offVenueRow: ResultItem = {
      id: "search:0700:hkex",
      label: "0700",
      detail: "Tencent Holdings Limited",
      category: OTHER_VENUES_CATEGORY,
      kind: "search",
      right: "HKEX",
      otherVenue: true,
      defaultSelectable: false,
      action: () => {},
    };
    const onVenueRow: ResultItem = {
      id: "search:3988:hkex",
      label: "3988",
      detail: "Bank of China Limited",
      category: "Exact Match",
      kind: "search",
      right: "HKEX",
      action: () => {},
    };

    const unnavigated = rootEnterSelection({
      query: "腾讯控股:NYSE",
      renderedQuery: "腾讯控股:NYSE",
      intent: { kind: "none" },
      highlighted: offVenueRow,
      navigated: false,
      searchPending: false,
      resolveTyped: () => null,
    });
    expect(unnavigated.selected).toBeUndefined();

    const navigated = rootEnterSelection({
      query: "腾讯控股:NYSE",
      renderedQuery: "腾讯控股:NYSE",
      intent: { kind: "none" },
      highlighted: offVenueRow,
      navigated: true,
      searchPending: false,
      resolveTyped: () => null,
    });
    expect(navigated.selected).toBe(offVenueRow);

    const onVenue = rootEnterSelection({
      query: "中国银行:HKEX",
      renderedQuery: "中国银行:HKEX",
      intent: { kind: "none" },
      highlighted: onVenueRow,
      navigated: false,
      searchPending: false,
      resolveTyped: () => null,
    });
    expect(onVenue.selected).toBe(onVenueRow);

    const { items } = buildRootResultModel(rootOptions({ rootQuery: "腾讯控股:NYSE", assist }));
    expect(items.some((item) => item.category === ASSIST_CATEGORY)).toBe(false);

    const gpRow: ResultItem = {
      id: "pane-template:gp",
      label: "Price Chart",
      detail: "Chart 3988:HKEX",
      category: "Panes",
      kind: "action",
      right: "GP 3988:HKEX",
      action: () => {},
    };
    const gpEnter = rootEnterSelection({
      query: "GP 3988:HKEX",
      renderedQuery: "GP 3988:HKEX",
      intent: {
        kind: "complete",
        source: "pane-template",
        prefix: "GP",
        label: "Price Chart",
        description: "",
        argKind: "ticker",
        argText: "3988:HKEX",
        completionQuery: null,
        template: { id: "gp" } as unknown as PaneTemplateDef,
      },
      highlighted: gpRow,
      navigated: false,
      searchPending: false,
      resolveTyped: () => gpRow,
    });
    expect(gpEnter.selected).toBe(gpRow);
  });
});

test("exact Chinese shortcut queries review bindings instead of opening pane lock settings", () => {
  const previous = getLanguage();
  const opened: string[] = [];
  const search = (rootQuery: string) => buildRootResultModel(rootOptions({
    rootQuery,
    availableCommands: commands.filter(command => command.id === "help"),
    runDirectCommand: command => { opened.push(command.id); },
    buildPaneSettingItems: () => [{
      id: "pane-setting:pane.locked", kind: "action", category: "Settings",
      label: "锁定面板", searchText: "关闭快捷键", detail: "", action: () => {},
    }],
  })).items;
  try {
    setLanguage("zh-CN");
    for (const query of ["快捷键", " 键盘快捷键 "]) {
      const rows = search(query);
      expect(rows.find(isDefaultSelectable)?.id).toBe("help:shortcuts");
      rows[0]!.action();
      expect(takeKeybindingCaptureRequest()).toEqual({ kind: "review" });
    }
    expect(opened).toEqual(["help", "help"]);
    expect(search("锁定面板")[0]?.id).toBe("pane-setting:pane.locked");
    setLanguage("en");
    expect(search("快捷键").some(row => row.id === "help:shortcuts")).toBe(false);
  } finally {
    takeKeybindingCaptureRequest();
    setLanguage(previous);
  }
});
