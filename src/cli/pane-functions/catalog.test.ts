import { expect, setSystemTime, spyOn, test } from "bun:test";
import { apiClient } from "../../api-client";
import { chatController } from "../../plugins/builtin/cloud/chat/controller";
import { askgQuestionHandoff } from "../../plugins/builtin/cloud/askg/pending-question";
import { askgLockNote } from "../../plugins/builtin/cloud/askg/lock-note";
import { asksForExport, exportCommandPointer } from "../known-gaps";
import { subscribeRequestedThesis } from "../../plugins/builtin/cloud/thesis/pane-request";
import { getLoadablePlugins } from "../../plugins/catalog";
import { createDefaultConfig } from "../../types/config";
import type { MarketContext } from "../types";
import type { PaneLock, PaneTemplateDef } from "../../types/plugin";
import {
  buildPaneCatalogEntries, buildPaneFunctionLookup, buildTemplateContext, catalogExampleCommands, correctCatalogQuery, filterPaneCatalogEntries, findFunctionCode, functionsForQuestion, limitationSentence,
  paneFunctionCode, renderPaneCatalogReport, suggestedFunctionCodes, type PaneFunctionCatalog,
} from "./catalog";
import { GLOSSARY, lookupGlossary, reportGlossary } from "../glossary";
import { buildPaneShortcutItems, buildPaneTemplateItem } from "../../components/command-bar/pane-templates/items";
import type { PluginRegistry } from "../../plugins/registry";
import { fuzzyFilter } from "../../utils/fuzzy-search";
import { createPaneCatalog } from "./discovery";
import { parsePaneCatalogArgs } from "./options";
import { parseCliGlobalArgs } from "../options";
import { parseViewSpec } from "../../plugins/builtin/app/custom-view/view-spec";
import { findPaneFunction, parsePaneFunctionArgsFor } from "./resolver";
import { doeSeriesOption } from "../../plugins/builtin/commodities/doe/model";
import { getHeadlessPaneDefinition, normalizeCapabilityOptions } from "./capabilities";
import { buildHeadlessPaneLoadArgs } from "./headless";
import { readCodeRegistry } from "./plugin-code";
import { tickerQuestion } from "./ticker-question";
import { EXTRACTED_PLUGINS } from "../../plugins/extracted-plugin-catalog";
import { AppPersistence } from "../../data/app-persistence";
import { createTempDbPath, removeTempDbFiles } from "../../test-support/temp-db";

test("catalog examples supply runnable arguments and use supported options across functions", async () => {
  const context = { config: createDefaultConfig("/synthetic/catalog-examples") } as MarketContext;
  const registry = await createPaneCatalog(context, getLoadablePlugins());
  try {
    const invalid: string[] = [];
    const entries = await buildPaneCatalogEntries(registry, context, { unlisted: true });
    for (const entry of entries) {
      const pane = registry.panes.get(entry.paneId);
      const template = entry.templateId ? registry.paneTemplates.get(entry.templateId) : undefined;
      const definition = pane ? getHeadlessPaneDefinition(template, pane) : undefined;
      for (const command of catalogExampleCommands(entry)) {
        const words = command.match(/(?:[^\s"'\\]+|\\.|"[^"]*"|'[^']*')+/g)!.map((word) =>
          word.replace(/'([^']*)'|"([^"]*)"|\\(.)/g, (_match, single, double, escaped) => single ?? double ?? escaped));
        try {
          const global = parseCliGlobalArgs(words.slice(1));
          const parsed = parsePaneFunctionArgsFor(registry, global.args.slice(1), global.options);
          const normalized = normalizeCapabilityOptions(entry.capability, parsed.options, { strict: true, code: parsed.target, argument: parsed.arg });
          if (definition && words[1] === "fn") buildHeadlessPaneLoadArgs(definition, parsed.target, parsed.arg, normalized);
          if (entry.token === "OSA" && !parsed.options.strategy && !parsed.options.legs) throw new Error("A position is required");
        } catch (error) {
          invalid.push(`${command}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    expect(catalogExampleCommands(entries.find((entry) => entry.token === "OSA")!)[0]).toBe("gloom fn OSA AAPL --strategy put");
    expect(invalid).toEqual([]);
  } finally {
    registry.destroy();
  }
});
import { appCommandPointer, appCommandStop, commandPointer, commandPointerLeads } from "../known-gaps";
import { getLanguage, setLanguage } from "../../i18n";
import { buildRegistryHelpIndex, parseHelpArgument } from "../../plugins/builtin/app/help/function-index";
import { resolveCommandShortcuts } from "../../plugins/builtin/app/help/shortcut-model";
import { matchesFunctionSearch } from "../../utils/function-search";

test("limitations read as sentences, so one does not run into the next", () => {
  const limitations = ["Daily medians of public DTCC prints on the on-the-run 5Y contract", "HY and EM quote in price"];
  expect(limitations.map(limitationSentence).join(" "))
    .toBe("Daily medians of public DTCC prints on the on-the-run 5Y contract. HY and EM quote in price.");
  // One that already ends a sentence keeps its own stop, inside a closing bracket or quote too.
  expect(["Covered.", "Is it covered?", "History starts 2024 (daily closes)", "Read \"as filed.\"", " Trailing space "].map(limitationSentence))
    .toEqual(["Covered.", "Is it covered?", "History starts 2024 (daily closes).", "Read \"as filed.\"", "Trailing space."]);
});

test("a function's code or alias is found in any case, with what it takes; a keyword or an ordinary word is not a code", () => {
  const template = (id: string, shortcut: Record<string, unknown>, keywords: string[] = []) => ({
    id, paneId: `${id}-pane`, label: id, description: "", keywords, shortcut,
  });
  const templates = [
    template("vol", { prefix: "OVDV", argKind: "ticker" }, ["volatility", "options"]),
    template("em", { prefix: "EM", aliases: ["EEO"], argKind: "ticker", argPlaceholder: "ticker" }),
    template("flow", { prefix: "FLOW" }, ["sweep"]),
    template("calendar", { prefix: "ERN", argKind: "ticker-list", argPlaceholder: "tickers" }),
  ];
  const registry = {
    panes: new Map(templates.map((entry) => [entry.paneId, { id: entry.paneId, name: entry.label }])),
    paneTemplates: new Map(templates.map((entry) => [entry.id, entry])),
    destroy() {},
  } as never;
  expect(findFunctionCode(registry, "OVDV")).toMatchObject({ argument: "<ticker>" });
  expect(findFunctionCode(registry, "ovdv")).toMatchObject({ argument: "<ticker>" });
  expect(findFunctionCode(registry, "eeo")).toMatchObject({ argument: "<ticker>" });
  expect(findFunctionCode(registry, "ern")).toMatchObject({ argument: "<tickers>" });
  expect(findFunctionCode(registry, "FLOW")).toMatchObject({ argument: "" });
  expect(findFunctionCode(registry, "volatility")).toBeNull();
  expect(findFunctionCode(registry, "OVDX")).toBeNull();
  expect(findFunctionCode(registry, "")).toBeNull();
});

test("built-in catalog discovery stays offline while opening chat and chokepoint panes still resolves live arguments", async () => {
  // Opening a chat pane fills the shared controller's channel list. Put it
  // back, so a Chat pane in a later test file is not moved to this channel.
  const chatChannels = (chatController as any).channelCatalog.channels;
  const channels = spyOn(apiClient, "getChannels").mockResolvedValue([
    { id: "startup-test-channel", name: "Startup test", created_at: "2026-01-01" },
  ]);
  const geo = spyOn(apiClient, "geo").mockResolvedValue({ series: [] });
  const fetch = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Discovery must stay offline"));
  const context = { config: createDefaultConfig("/synthetic/catalog-test") } as MarketContext;
  const registry = await createPaneCatalog(context, getLoadablePlugins());
  try {
    const entries = await buildPaneCatalogEntries(registry, context, { unlisted: true });
    expect(channels).not.toHaveBeenCalled();
    expect(geo).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(entries.find((entry) => entry.token === "CHAT")?.defaultSettings).toEqual({});
    expect(entries.find((entry) => entry.token === "CHOKE")?.defaultSettings).toEqual({});

    const chat = registry.paneTemplates.get("new-chat-pane")!;
    const openedChat = await chat.createInstance!(buildTemplateContext(context, null), { arg: "startup-test-channel" });
    expect(openedChat?.settings?.channelId).toBe("startup-test-channel");
    const byName = await chat.createInstance!(buildTemplateContext(context, null), { arg: "#Startup Test" });
    expect(byName?.settings?.channelId).toBe("startup-test-channel");
    expect(byName?.title).toBe("#Startup test");
    expect(channels).toHaveBeenCalledTimes(1);
    // `fn CHAT general` said only `Unknown chat channel "#general".`: it names the channels to type and, signed out, the sign-in chat needs.
    await expect(chat.createInstance!(buildTemplateContext(context, null), { arg: "general" })).rejects.toThrow('Unknown chat channel "#general". Channels: #startup-test-channel. Reading and posting in chat needs a free Gloom sign-in');

    const choke = registry.paneTemplates.get("chokepoint-chart-pane")!;
    const openedChart = await choke.createInstance!(buildTemplateContext(context, null), { arg: "suez" });
    expect(openedChart?.settings).toHaveProperty("chartSpec");
    expect(geo).toHaveBeenCalledTimes(1);
  } finally {
    (chatController as any).channelCatalog.channels = chatChannels;
    registry.destroy();
    channels.mockRestore();
    geo.mockRestore();
    fetch.mockRestore();
  }
});

// A name that opens no function builds the catalog in the running app too, and discovery must not run ASKG and THESIS on a sample: an open Ask Gloom pane would be asked "sample", and with none open the next one to mount would open on it.
test("building the catalog sends no request to an open pane and leaves none for the next pane to open on", async () => {
  const channels = spyOn(apiClient, "getChannels").mockResolvedValue([]);
  const geo = spyOn(apiClient, "geo").mockResolvedValue({ series: [] });
  const context = { config: createDefaultConfig("/synthetic/catalog-test") } as MarketContext;
  const registry = await createPaneCatalog(context, getLoadablePlugins());
  const received: unknown[] = [];
  const subscribeAll = () => [
    askgQuestionHandoff.subscribe(() => received.push(askgQuestionHandoff.getSnapshot())),
    subscribeRequestedThesis((request) => received.push(request)),
  ];
  let stops = subscribeAll();
  try {
    await buildPaneCatalogEntries(registry, context);
    expect(received).toEqual([]);
    // No pane open: a request would wait for the next one to subscribe.
    for (const stop of stops) stop();
    await buildPaneCatalogEntries(registry, context);
    stops = subscribeAll();
    expect(received).toEqual([]);
    expect(askgQuestionHandoff.getSnapshot()).toBeNull();
  } finally {
    for (const stop of stops) stop();
    registry.destroy();
    channels.mockRestore();
    geo.mockRestore();
  }
});

test("download requests get the CSV pointer without claiming app or trade searches", () => {
  const csv = commandPointer("csv");
  expect(csv).toContain("--csv");
  for (const query of ["download", "download data", "download csv"]) {
    expect(commandPointer(query), query).toBe(csv);
    expect(commandPointerLeads(query)).toBe(true);
  }
  expect(exportCommandPointer("download", ["csv"])).toBe(csv);
  expect(exportCommandPointer("download", ["app"])).toBeNull();
  for (const query of ["download the app", "download update", "China export growth"]) {
    expect(commandPointer(query), query).not.toBe(csv);
  }
});

// Signed out, "export my oil gold yen franc treasuries and Asian index view to a spreadsheet" was offered GC, CBR and ECO
// and nothing on exporting. A question that asks for a file is told how to write one; a trade question is not.
test("a question asked signed out that wants a file is told how to write one", async () => {
  const functionsFor = async () => [{ code: "GC", label: "Yield Curve", command: "gloom fn GC ust" }];
  const note = (argument: string) => askgLockNote({ argument, functionsFor } as PaneLock);
  const exporting = await note("export my oil gold yen franc treasuries and Asian index view to a spreadsheet with each row's timestamp");
  expect(exporting).toContain("gloom fn GC ust --csv --output view.csv");
  expect(exporting).toContain("gloom watchlist show <name> --csv");
  for (const question of ["How do I export the yield curve?", "yields as csv", "put it in Excel"]) expect(asksForExport(question), question).toBe(true);
  for (const question of ["China export growth and the yuan", "what did the DAX do yesterday?", "top exporters of LNG"]) {
    expect(asksForExport(question), question).toBe(false);
  }
  expect(await note("what did the DAX do yesterday?")).not.toContain("--csv");
});

// `catalog dax` found nothing, and signed out ASKG pointed at `gloom catalog <topic>` without running it.
test("the morning's European words lead to the index board, a question asked signed out to the functions its topic names, and VIEW to a spec that runs", async () => {
  const channels = spyOn(apiClient, "getChannels").mockResolvedValue([]);
  const geo = spyOn(apiClient, "geo").mockResolvedValue({ series: [] });
  const search = spyOn(apiClient, "searchInstrumentsBatch").mockImplementation(async (queries) => {
    const listings = [
      ["IAG", "XLON", "Common Stock"],
      ["LHA", "XETR", "Common Stock"],
      ["AF", "XPAR", "Common Stock"],
      ["MLYS", "XNAS", "Common Stock"],
      ["ROP", "XSWX", "Common Stock"],
      ["ROG", "XNYS", "Common Stock"],
      ["XBI", "ARCX", "ETF"],
    ];
    return new Map(queries.map((query) => [query, listings
      .filter(([symbol, exchange]) => `${symbol}:${exchange}` === query || symbol === query)
      .map(([symbol, exchange, type]) => ({ symbol: symbol!, exchange: exchange!, name: symbol!, type: type! }))]));
  });
  const context = { config: createDefaultConfig("/synthetic/catalog-test") } as MarketContext;
  const registry = await createPaneCatalog(context, getLoadablePlugins());
  try {
    const entries = await buildPaneCatalogEntries(registry, context);
    const codes = (query: string) => filterPaneCatalogEntries(entries, query).map((entry) => entry.token);
    for (const query of ["dax", "xetra", "stoxx", "germany", "european indices"]) expect(codes(query), query).toContain("WEI");
    expect(codes("germany")).toContain("GC");
    expect(codes("dax")).toContain("CMP");
    // Time and Sales lists each trade, the one view finer than a minute: "intraday" found the 1-minute bars and the quotes without it.
    for (const query of ["intraday", "seconds", "tick", "tick data", "prints"]) expect(codes(query), query).toContain("TAS");
    // The question's asking words ("what", "did", "do") name nothing: "do" found DOE and DOCS.
    const found = await functionsForQuestion(registry, "what did the DAX do yesterday?");
    expect(found.map((entry) => entry.code).sort()).toEqual(["CMP", "WEI"]);
    expect(found.find((entry) => entry.code === "CMP")?.command).toBe("gloom fn CMP <tickers>");
    expect(await functionsForQuestion(registry, "what did it do?")).toEqual([]);
    expect((await functionsForQuestion(registry, "Latest US ISM and S&P Global, euro area, UK, Japan and China PMIs plus the Atlanta Fed GDPNow nowcast?"))
      .map(({ command, input }) => [command, input])).toEqual([
      ["gloom fn ECO US,EU,GB,JP,CN --impact all --search PMI", "ECO US,EU,GB,JP,CN"], ["gloom fn ECST gdpnow", "ECST gdpnow"],
    ]);
    // A rates question was offered CBR, then MDAY and FIRST: it gets CBR, GC and ECO, run for the markets it names.
    expect((await functionsForQuestion(registry, "What did the BoJ and RBA do with policy rates and how did JGB yields react?"))
      .map((entry) => [entry.command, entry.input ?? null])).toEqual([
      ["gloom fn CBR", null], ["gloom fn GC jgb", "GC JGB"], ["gloom fn ECO JP,AU", "ECO JP,AU"],
    ]);
    // Signed out, "What moved DAL UAL and AAL from November 9 to November 13, 2026?" was offered 13F, ALRT and HDS.
    const ask = async (question: string) => (await functionsForQuestion(registry, question)).map((entry) => [entry.command, entry.input ?? null]);
    expect(await ask("Compare IAG:LSE, LHA:XETRA and AF:EPA earnings and price moves")).toEqual([
      ["gloom fn CMP IAG:LSE,LHA:XETRA,AF:EPA", "CMP IAG:LSE,LHA:XETRA,AF:EPA"],
      ["gloom fn CN IAG:LSE", "CN IAG:LSE"], ["gloom fn ANR IAG:LSE", "ANR IAG:LSE"],
    ]);
    expect(await ask("What moved DAL UAL and AAL from November 9 to November 13, 2026?")).toEqual([
      ["gloom fn CMP DAL,UAL,AAL --from 2026-11-09 --to 2026-11-13", "CMP DAL,UAL,AAL"], ["gloom fn CN DAL", "CN DAL"], ["gloom fn ANR DAL", "ANR DAL"],
    ]);
    // Earnings, guidance and a sector's move keep their functions, run for the tickers named; "cut" is no policy rate's.
    expect(await ask("When does NVDA report earnings?")).toContainEqual(["gloom fn ERN NVDA", "ERN NVDA"]);
    expect((await ask("Which holdings report earnings this week?")).map(([command]) => command)).toContain("gloom fn ERN <tickers>");
    expect(await ask("Did UAL raise or cut its guidance?")).toEqual([["gloom fn GUIDE UAL", "GUIDE UAL"]]);
    expect((await ask("How did the airline sector do last week?"))[0]).toEqual(["gloom fn BI", null]);
    expect(await ask("Tell me about DAL")).toEqual([["gloom fn DES DAL", "DES DAL"], ["gloom fn CN DAL", "CN DAL"], ["gloom fn ANR DAL", "ANR DAL"]]);
    // "implied" took HIVG, implied volatility's history, for MSFT alone: the growth a price implies is RDCF's, each ticker's, ranked in RV.
    const implied = "Rank MSFT and META on implied FCF growth";
    expect((await tickerQuestion(implied))?.functions.map(({ code, input }) => `${code} ${input}`)).toEqual(["RDCF MSFT", "RV MSFT,META", "RDCF META"]);
    // RDCF is a plugin's: without it the question keeps the function that is there.
    expect(await ask(implied)).toEqual([["gloom fn RV MSFT,META", "RV MSFT,META"]]);
    expect(await ask("Is NVDA expensive on P/E?")).toEqual([["gloom fn RV NVDA", "RV NVDA"]]);
    // A ranking by a price move stays the price functions'.
    expect((await ask("Rank DAL and UAL by returns this year"))[0]?.[0]).toStartWith("gloom fn CMP DAL,UAL");
    // A question no function answers gets none, not the closest noise (ECO, ATS and DOE; Time and Sales).
    expect(await ask("Why did airline stocks fall this week?")).toEqual([]);
    expect(await ask("Is now a good time to buy?")).toEqual([]);
    expect((await ask("altcoin rotation vs BTC last week")).map(([command]) => command)).toEqual(["gloom fn RRG <symbol-list>"]);
    // A bank, an index or an indicator in capitals took the price functions as a ticker; RSI took the one-ticker functions from NVDA.
    expect(await ask("How has the RBNZ cash rate moved?")).toEqual([["gloom fn CBR", null], ["gloom fn GC --tab world", null], ["gloom fn ECO NZ", "ECO NZ"]]);
    expect(await ask("How did DXY do?")).toEqual([["gloom fn WEI", null]]);
    // "rsi" names alerts, and is never read as a ticker beside NVDA.
    expect(await ask("What does the RSI of NVDA say?")).toEqual([["gloom fn ALRT", null]]);
    expect(await ask("What does the KST of NVDA say?")).toEqual([["gloom fn DES NVDA", "DES NVDA"], ["gloom fn CN NVDA", "CN NVDA"], ["gloom fn ANR NVDA", "ANR NVDA"]]);
    // "time" asks about nothing alone, but "time and sales" is the function's name.
    expect((await ask("time and sales"))[0]).toEqual(["gloom fn TAS <ticker>", null]);
    expect((await ask("Show me time & sales for AAPL"))[0]).toEqual(["gloom fn TAS AAPL", "TAS AAPL"]);
    // Signed-out catalog fallback respects ETF asset class and volatility/futures/options intents.
    const spySkew = (await ask("What is SPY's current price, implied volatility, and put skew?")).map(([cmd]) => cmd);
    expect(spySkew).toEqual(["gloom fn DES SPY", "gloom fn OVDV SPY", "gloom fn OMON SPY"]);
    const vixCurve = (await ask("Show VIX futures term structure and roll yield")).map(([cmd]) => cmd);
    expect(vixCurve).toEqual(["gloom fn CTM VX", "gloom fn VIX"]);
    const tltTreasury = (await ask("How does TLT's current yield and duration compare to the 10-year US Treasury?")).map(([cmd]) => cmd);
    expect(tltTreasury[0]).toBe("gloom fn DES TLT");
    expect(tltTreasury).toContain("gloom fn GC ust");
    expect(tltTreasury.some((cmd) => /\b(?:CN|ANR)\b/.test(cmd!))).toBe(false);
    const panic = (await ask("Is the market panicking right now? Show VIX, VIX futures, SPY put cost, and Fear & Greed")).map(([cmd]) => cmd);
    expect(panic.some((cmd) => /\b(?:CN|ANR)\b/.test(cmd!))).toBe(false);
    expect(panic).toEqual(["gloom fn FNG", "gloom fn VIX", "gloom fn OMON SPY"]);
    const panicFour = (await functionsForQuestion(registry, "Is the market panicking right now? Show VIX, VIX futures, SPY put cost, and Fear & Greed", 4)).map((entry) => entry.command);
    expect(panicFour).toContain("gloom fn CTM VX");
    // Biotech catalysts, cash runway, dividends, risk factors, currency qualifiers, and ROG:SWX -> ROP:SWX rename.
    expect((await ask("What is MLYS cash runway and upcoming FDA PDUFA date in CHF?")).map(([cmd]) => cmd)).toEqual([
      "gloom fn FA MLYS --statement liquidity",
      "gloom fn CATL MLYS --type pdufa",
      "gloom fn FXC CHF",
    ]);
    expect((await ask("Show upcoming FDA PDUFA dates, advisory committee meetings, and biotech cash runway")).map(([cmd]) => cmd)).toEqual([
      "gloom fn CATL --type pdufa",
      "gloom fn CATL --type advisory",
      "gloom fn FA <ticker> --statement liquidity",
    ]);
    expect((await ask("Compare ROG:SWX vs XBI risk factors and dividends in CHF")).map(([cmd]) => cmd)).toEqual([
      "gloom fn CMP ROP:SWX,XBI --currency CHF",
      "gloom fn RISK ROP:SWX",
      "gloom fn DVD ROP:SWX,XBI",
    ]);
    expect((await ask("Compare ROG.VX vs XBI in CHF"))[0]?.[0]).toBe("gloom fn CMP ROP:SWX,XBI --currency CHF");
    expect((await ask("Compare ROG:CH vs XBI in CHF"))[0]?.[0]).toBe("gloom fn CMP ROP:SWX,XBI --currency CHF");
    expect((await ask("Compare ROG vs XBI"))[0]?.[0]).toBe("gloom fn CMP ROG,XBI");
    expect((await ask("Compare MLYS, ROP:SWX, and XBI in CHF"))[0]?.[0]).toBe("gloom fn CMP MLYS,ROP:SWX,XBI --currency CHF");
    // `catalog pdufa` only advertises CATL, never LITI --type pdufa.
    expect(codes("pdufa")).toContain("CATL");
    expect(codes("pdufa")).not.toContain("LITI");
    // HIRE is owned by the optional alt-data plugin, never shadowed by JOBS keywords.
    expect(buildPaneFunctionLookup(registry).get("hire")).toBeUndefined();
    // OPTIONS resolves to OMON rather than CAT's keyword.
    expect(findFunctionCode(registry, "OPTIONS")?.argument).toBe("<ticker>");
    // VIEW's example is a spec that runs as typed, not only `<spec JSON or empty>`.
    const [example] = entries.find((entry) => entry.token === "VIEW")?.argExamples ?? [];
    expect(parseViewSpec(example!.replace(/^'|'$/g, ""))?.source).toEqual({ kind: "inline", pane: "WEI" });
  } finally {
    search.mockRestore();
    registry.destroy();
    channels.mockRestore();
    geo.mockRestore();
  }
});

test("a function's entry says Requires only for a sign-in or Pro, and names its other sources as Data", async () => {
  const channels = spyOn(apiClient, "getChannels").mockResolvedValue([]);
  const geo = spyOn(apiClient, "geo").mockResolvedValue({ series: [] });
  const context = { config: createDefaultConfig("/synthetic/catalog-test") } as MarketContext;
  const registry = await createPaneCatalog(context, getLoadablePlugins());
  try {
    const entries = await buildPaneCatalogEntries(registry, context);
    const entry = (code: string) => renderPaneCatalogReport(entries, parsePaneCatalogArgs([code])).replace(/\x1b\[[0-9;]*m/g, "");
    // These run signed out: their Gloom Cloud data is where it comes from, not something to sign in for.
    for (const code of ["COT", "CBR", "BTMM", "HIVG"]) {
      expect(entry(code), code).not.toContain("Requires");
      expect(entry(code), code).toMatch(/\nData +\S/);
    }
    // A sign-in stays a requirement, beside the data it opens.
    expect(entry("EM")).toContain("Requires     Verified Gloom sign-in\nData         Gloom Cloud analyst snapshots");
    // A number option says its range before a value is refused for it (`--days must be at least 30`).
    expect(entry("CDX")).toMatch(/--days <integer> +Days of a named index's daily levels\. From 30 to 1,100\. Default 365\./);
  } finally {
    registry.destroy();
    channels.mockRestore();
    geo.mockRestore();
  }
});

// `catalog --all` listed functions with no code by their internal ids (twitter-feed-pane, team-pane).
test("a function with no code is listed by its name when the command line runs it, and left out when it has nothing to run", async () => {
  const channels = spyOn(apiClient, "getChannels").mockResolvedValue([]);
  const geo = spyOn(apiClient, "geo").mockResolvedValue({ series: [] });
  const context = { config: createDefaultConfig("/synthetic/catalog-test") } as MarketContext;
  const registry = await createPaneCatalog(context, getLoadablePlugins());
  try {
    const uncoded = (await buildPaneCatalogEntries(registry, context)).filter((entry) => entry.templateId && !entry.shortcut);
    // Left out: New Portfolio Pane and New Watchlist Pane create what PF lists, Debug Log, Team and Unread are the app's.
    expect(uncoded.map((entry) => [entry.token, entry.templateId])).toEqual([
      ["story", "news-story-pane"],
    ]);
    for (const { token, templateId } of uncoded) expect(findPaneFunction(registry, token)?.template?.id).toBe(templateId);
    // The UI audits still picture the panes left out for a user, under the template ids an older catalog listed them by.
    const audited = (await buildPaneCatalogEntries(registry, context, { appPanes: true })).map((entry) => entry.token);
    expect(audited).toEqual(expect.arrayContaining(["team-pane", "unread-inbox-pane", "new-portfolio-pane"]));
    // A name another function answers to first opens that one, so it is no code for this one: the id is, in errors and the catalog alike.
    const twin = { id: "story-twin", paneId: "news-story", label: "Story", description: "Another story pane" } as PaneTemplateDef;
    const withTwin: PaneFunctionCatalog = { ...registry, paneTemplates: new Map([...registry.paneTemplates, [twin.id, twin]]), destroy: () => {} };
    expect(paneFunctionCode(twin, registry.panes.get("news-story")!, withTwin)).toBe("story-twin");
    expect(paneFunctionCode(registry.paneTemplates.get("news-story-pane"), registry.panes.get("news-story")!, withTwin)).toBe("story");
    const listed = await buildPaneCatalogEntries(withTwin, context);
    expect(listed.filter((entry) => entry.paneId === "news-story").map((entry) => entry.token)).toEqual(["story", "story-twin"]);
    // The whole list names a function under each code it answers to: DES among the D's, as well as T.
    const full = renderPaneCatalogReport(await buildPaneCatalogEntries(registry, context), parsePaneCatalogArgs(["--all"])).replace(/\x1b\[[0-9;]*m/g, "");
    expect(full).toMatch(/^DES +Ticker Research .*Same as T: /m);
    expect(full).toMatch(/^T +Ticker Research /m);
  } finally {
    registry.destroy();
    channels.mockRestore();
    geo.mockRestore();
  }
});

// `catalog managers` printed the ECO card as if ECO were the function for it, found through "purchasing managers' index".
test("a lone match found only through a word of its description is labelled the closest match; one named for the query is not", async () => {
  const channels = spyOn(apiClient, "getChannels").mockResolvedValue([]);
  const geo = spyOn(apiClient, "geo").mockResolvedValue({ series: [] });
  const context = { config: createDefaultConfig("/synthetic/catalog-test") } as MarketContext;
  const registry = await createPaneCatalog(context, getLoadablePlugins());
  try {
    const entries = await buildPaneCatalogEntries(registry, context);
    const searched = (query: string) => renderPaneCatalogReport(filterPaneCatalogEntries(entries, query), parsePaneCatalogArgs([query]))
      .replace(/\x1b\[[0-9;]*m/g, "");
    expect(searched("managers")).toStartWith('Closest match for "managers": no function is named for it. Try gloom fn ECO <countries, date>.\n\nECO  Economic Calendar');
    // One that takes a ticker leads with it: EVT lists spin-offs, the IPO calendar none.
    expect(searched("spin-off")).toStartWith('Closest match for "spin-off": no function is named for it. Try gloom fn EVT <ticker>.\n\nEVT  Corporate Actions');
    expect(searched("vix")).toStartWith("VIX  VIX Curve");
  } finally {
    registry.destroy();
    channels.mockRestore();
    geo.mockRestore();
  }
});

test("a perp venue's name finds PERP first, and a function only Pro opens is marked Pro where the catalog says its report is ready", async () => {
  const channels = spyOn(apiClient, "getChannels").mockResolvedValue([]);
  const geo = spyOn(apiClient, "geo").mockResolvedValue({ series: [] });
  const context = { config: createDefaultConfig("/synthetic/catalog-test") } as MarketContext;
  const registry = await createPaneCatalog(context, getLoadablePlugins());
  try {
    const entries = await buildPaneCatalogEntries(registry, context);
    for (const query of ["binance", "OKX", "bybit", "hyperliquid", "binance futures"]) {
      expect(filterPaneCatalogEntries(entries, query)[0]?.token, query).toBe("PERP");
    }
    // A crypto carry trade starts from these words.
    for (const query of ["crypto", "bitcoin", "btc", "carry", "basis trade"]) expect(filterPaneCatalogEntries(entries, query).map((entry) => entry.token), query).toContain("PERP");
    // One letter off is read as the word it is near; a word no function is near, or one already found, is kept.
    expect(correctCatalogQuery(entries, "fundng")).toBe("funding");
    expect(correctCatalogQuery(entries, "fudning")).toBe("funding");
    expect(correctCatalogQuery(entries, "funding")).toBeNull();
    expect(correctCatalogQuery(entries, "xqzvw")).toBeNull();
    // A short word, or one a first letter apart, is another word rather than a typo.
    expect(correctCatalogQuery(entries, "moat")).toBeNull();
    expect(correctCatalogQuery(entries, "libor")).not.toBe("hibor");
    const plain = (args: string[]) => renderPaneCatalogReport(entries, parsePaneCatalogArgs(args)).replace(/\x1b\[[0-9;]*m/g, "");
    expect(plain(["CALLS"])).toContain("Report       ready · Pro\n");
    for (const code of ["EM", "GUID"]) {
      expect(plain([code])).toContain("Report       ready · Sign-in\n");
      expect(plain([code])).toContain("Requires     Verified Gloom sign-in");
      expect(plain([code])).not.toContain("ready · Pro");
    }
    expect(plain(["earnings"])).toMatch(/\nCALLS +Earnings Calls +<ticker> +ready · Pro +Pro earnings/);
    // A free preview is no lock: PERP reads ready.
    expect(plain(["PERP"])).toContain("Report       ready\n");
    // SIV carries SGX short sales behind Gloom Cloud sign-in: the catalog marks Sign-in alongside its Requires line.
    expect(plain(["SIV"])).toContain("Report       ready · Sign-in\n");
    expect(plain(["SIV"])).toContain("Requires     Gloom Cloud sign-in for SGX daily short sale reports");
    // DOE lists valid series names (including crude) and accepts "crude" as shorthand for crude-commercial.
    expect(plain(["DOE"])).toContain("crude");
    expect(plain(["DOE"])).toContain("cushing");
    expect(plain(["DOE"])).toContain("gasoline");
    expect(doeSeriesOption("crude")?.value).toBe("crude-commercial");
    expect(doeSeriesOption("commercial crude")?.value).toBe("crude-commercial");
  } finally {
    registry.destroy();
    channels.mockRestore();
    geo.mockRestore();
  }
});

test("sizing a curve trade finds the bond calculator, a bond fund's DV01 and the Treasury futures under each word a trader searches", async () => {
  const channels = spyOn(apiClient, "getChannels").mockResolvedValue([]);
  const geo = spyOn(apiClient, "geo").mockResolvedValue({ series: [] });
  const context = { config: createDefaultConfig("/synthetic/catalog-test") } as MarketContext;
  const registry = await createPaneCatalog(context, getLoadablePlugins());
  try {
    const entries = await buildPaneCatalogEntries(registry, context);
    const codes = (query: string) => filterPaneCatalogEntries(entries, query).map((entry) => entry.token);
    for (const query of ["dv01", "hedge ratio", "steepener"]) expect(codes(query), query).toEqual(expect.arrayContaining(["YAS", "ETF", "CTM"]));
    // A variance swap's strike is what VIX squares: VIX and the VIX futures curve, not CDS's or GC's swaps.
    expect(codes("variance swap").slice(0, 2)).toEqual(["VIX", "CTM"]);
    expect(codes("duration")).toEqual(expect.arrayContaining(["YAS", "ETF"]));
    expect(codes("steepener")).toContain("GC");
  } finally {
    registry.destroy();
    channels.mockRestore();
    geo.mockRestore();
  }
});

// `catalog "when issued"` named PSD Crop Balances the closest match, for the "when" of "when a table is published".
test("the when-issued yield and the tail it measures find the auctions first, and the glossary's Tail beside When-issued", async () => {
  const channels = spyOn(apiClient, "getChannels").mockResolvedValue([]);
  const geo = spyOn(apiClient, "geo").mockResolvedValue({ series: [] });
  const context = { config: createDefaultConfig("/synthetic/catalog-test") } as MarketContext;
  const registry = await createPaneCatalog(context, getLoadablePlugins());
  try {
    const entries = await buildPaneCatalogEntries(registry, context);
    for (const query of ["when issued", "when-issued", "WI", "tail", "auction tail"]) expect(filterPaneCatalogEntries(entries, query)[0]?.token, query).toBe("AUCT");
    expect(lookupGlossary("when issued").exact.map((entry) => entry.term)).toEqual(["When-issued", "Tail"]);
    expect(lookupGlossary("WI").exact.map((entry) => entry.term)).toEqual(["When-issued", "Tail"]);
  } finally {
    registry.destroy();
    channels.mockRestore();
    geo.mockRestore();
  }
});

test("reading put skew finds the surface's skew tab first, ahead of the screen that ranks it", async () => {
  const channels = spyOn(apiClient, "getChannels").mockResolvedValue([]);
  const geo = spyOn(apiClient, "geo").mockResolvedValue({ series: [] });
  const context = { config: createDefaultConfig("/synthetic/catalog-test") } as MarketContext;
  const registry = await createPaneCatalog(context, getLoadablePlugins());
  try {
    const entries = await buildPaneCatalogEntries(registry, context);
    for (const query of ["put skew", "25d put", "risk reversal"]) expect(filterPaneCatalogEntries(entries, query)[0]?.token, query).toBe("OVDV");
  } finally {
    registry.destroy();
    channels.mockRestore();
    geo.mockRestore();
  }
});

test("a memo's figures find FA with the tab that shows them, and an option's value finds its function with the command", async () => {
  const channels = spyOn(apiClient, "getChannels").mockResolvedValue([]);
  const geo = spyOn(apiClient, "geo").mockResolvedValue({ series: [] });
  const context = { config: createDefaultConfig("/synthetic/catalog-test") } as MarketContext;
  const registry = await createPaneCatalog(context, getLoadablePlugins());
  try {
    const entries = await buildPaneCatalogEntries(registry, context);
    const searched = (query: string) => renderPaneCatalogReport(filterPaneCatalogEntries(entries, query), parsePaneCatalogArgs([query]))
      .replace(/\x1b\[[0-9;]*m/g, "");
    for (const query of ["roic", "return on invested capital", "operating margin", "capex", "free cash flow"]) {
      expect(filterPaneCatalogEntries(entries, query).slice(0, 3).map((entry) => entry.token), query).toContain("FA");
    }
    for (const [query, tab] of [
      ["interest coverage", "leverage"], ["coverage ratio", "leverage"], ["net debt/EBITDA", "leverage"],
      ["current ratio", "liquidity"], ["quick ratio", "liquidity"], ["ROE", "profitability"], ["margins", "profitability"],
      ["asset turnover", "efficiency"], ["EV/EBITDA", "valuation"], ["P/E", "valuation"],
    ] as const) {
      expect(filterPaneCatalogEntries(entries, query)[0]?.token, query).toBe("FA");
      expect(searched(query).replace(/\s+/g, " "), query).toContain(`gloom fn FA <ticker> --statement ${tab}`);
    }
    for (const [query, code] of [["short interest", "SI"], ["yield curve", "GC"]] as const) {
      expect(filterPaneCatalogEntries(entries, query)[0]?.token, query).toBe(code);
    }
    const fa = entries.find((entry) => entry.token === "FA")!;
    for (const alias of ["coverage", "credit"]) {
      expect(normalizeCapabilityOptions(fa.capability, { statement: alias }).statement).toBe("leverage");
    }
    expect(searched("FA").replace(/\s+/g, " ")).toContain("leverage (coverage, credit)");
    expect(() => normalizeCapabilityOptions(fa.capability, { statement: "invalid" })).toThrow("leverage (coverage, credit)");
    expect(searched("roic")).toStartWith('"roic": gloom fn FA <ticker> --statement profitability\n\nFA  Financial Analysis');
    expect(searched("capex")).toStartWith('"capex": gloom fn FA <ticker> --statement cashflow');
    // GF still answers a margin across companies, by the metric its option takes.
    expect(searched("operating margin").replace(/\s+/g, " ")).toContain("gloom fn GF <tickers> --metric operatingMargin");
    // An EQS preset is found by its value, which only the option's list named.
    expect(searched("compounders")).toStartWith('"compounders": gloom fn EQS --preset compounders\n\nEQS  Equity Screener');
  } finally {
    registry.destroy();
    channels.mockRestore();
    geo.mockRestore();
  }
});

// `fn VAR my` offered VAL, `catalog VAR` left MARS and PORT out and the command bar found nothing for "value at risk":
// the glossary knew VaR was PORT's, and nothing looked there.
test("a risk term a function shows reaches it from catalog, fn's hint and the command bar, as the glossary names it", async () => {
  const channels = spyOn(apiClient, "getChannels").mockResolvedValue([]);
  const geo = spyOn(apiClient, "geo").mockResolvedValue({ series: [] });
  const context = { config: createDefaultConfig("/synthetic/catalog-test") } as MarketContext;
  const registry = await createPaneCatalog(context, getLoadablePlugins());
  try {
    const entries = await buildPaneCatalogEntries(registry, context);
    // Every function a glossary term names is one the catalog lists or a plugin that left the app adds, so a term never points nowhere.
    const tokens = new Set<string>([...entries.flatMap((entry) => [entry.token, ...entry.aliases]), ...EXTRACTED_PLUGINS.flatMap((plugin) => plugin.codes)]);
    for (const entry of GLOSSARY) for (const code of entry.functions) expect(tokens.has(code), `${entry.term}: ${code}`).toBe(true);
    const leading = (query: string) => filterPaneCatalogEntries(entries, query).slice(0, 2).map((entry) => entry.token).sort();
    for (const query of ["VAR", "value at risk", "expected shortfall", "cvar", "stress test"]) expect(leading(query), query).toEqual(["MARS", "PORT"]);
    expect(filterPaneCatalogEntries(entries, "drawdown").map((entry) => entry.token)).toEqual(expect.arrayContaining(["MARS", "PORT"]));
    expect(suggestedFunctionCodes(registry, "VAR").map((entry) => entry.code)).toEqual(["MARS", "PORT"]);
    expect(suggestedFunctionCodes(registry, "drawdown").map((entry) => entry.code)).toEqual(["MARS", "PORT"]);
    // The command bar finds them for the same words, as one of the rows it ranks.
    const templates = [...registry.paneTemplates.values()].filter((template) => template.shortcut?.prefix);
    const pluginRegistry = { getPaneTemplatePluginId: () => null, allPlugins: new Map(), panes: registry.panes } as unknown as PluginRegistry;
    const found = (query: string) => fuzzyFilter(buildPaneShortcutItems({
      templates, searchedQuery: query, registry: pluginRegistry,
      createItem: (template, options) => buildPaneTemplateItem({
        template, pluginRegistry, ...options, runPaneTemplateShortcut: () => {}, shouldOpenTemplateConfig: () => false,
        openPaneTemplateWorkflow: () => {}, openPaneTemplateDirect: () => {},
      }),
    }), query, (row) => `${row.label} ${row.searchText ?? ""} ${row.detail} ${row.right ?? ""}`, (row) => row.label).map((row) => row.right);
    for (const query of ["var", "value at risk", "expected shortfall", "stress test"]) expect(found(query).slice(0, 2).sort(), query).toEqual(["MARS", "PORT"]);
    // HP and RETURN show a drawdown too.
    expect(found("drawdown")).toEqual(expect.arrayContaining(["MARS", "PORT"]));

    // A word of a common search, or a loose alias of a term (basis points, implied fx, close), names no function: these
    // list what they listed before the glossary counted.
    for (const query of ["fx", "earnings", "basis", "chart", "close", "exposure", "basis points", "implied fx", "beta", "trade"]) {
      expect(filterPaneCatalogEntries(entries, query).map((entry) => entry.token), query)
        .toEqual(filterPaneCatalogEntries(entries, query, { glossary: false }).map((entry) => entry.token));
    }
    // Nor do they send fn's hint to a function: only a term, its abbreviation or a name for its subject does.
    for (const query of ["fx", "earnings", "basis", "chart", "close", "exposure", "basis points"]) {
      expect(suggestedFunctionCodes(registry, query).filter((entry) => ["MARS", "PORT", "QQ", "GC"].includes(entry.code)), query).toEqual([]);
    }
  } finally {
    registry.destroy();
    channels.mockRestore();
    geo.mockRestore();
  }
});

// `fn RDCF MSFT --explain` said "RDCF shows no glossary terms."
test("RDCF's report explains its trailing base, the EV it solves against, FCF yield over EV and what a reverse DCF is", () => {
  const report = ["Reverse DCF", "Implied FCF growth, 10 years  23.0% at 10% discount, 2.5% terminal", "FCF yield                     1.6%",
    "Enterprise value              3.67T USD", "Free cash flow, TTM           59.96B USD"].join("\n");
  const terms = reportGlossary("RDCF", report);
  expect(terms.map((entry) => entry.term)).toEqual(["TTM", "Enterprise value", "Reverse DCF", "Free cash flow"]);
  // RV and the screener divide FCF by the market cap; RDCF by the EV, and says so.
  expect(terms.find((entry) => entry.term === "Free cash flow")?.definition).toContain("RDCF's FCF yield is over the enterprise value");
  for (const query of ["reverse dcf", "implied fcf growth", "priced-in growth"]) expect(lookupGlossary(query).exact[0]?.term, query).toBe("Reverse DCF");
});

test("HELP finds translated names and summaries without changing commands or their examples", () => {
  const previous = getLanguage();
  const index = buildRegistryHelpIndex({ commands: new Map(), paneTemplates: new Map([
    ["financials", { id: "financials", paneId: "financial-analysis", label: "Financial Analysis",
      description: "Company statements", shortcut: { prefix: "FA", argKind: "ticker" } }],
    ["screener", { id: "screener", paneId: "equity-screener", label: "Equity Screener",
      description: "Filter stocks; compare alongside FA and Financial Analysis", shortcut: { prefix: "EQS" } }],
  ]) });
  try {
    setLanguage("zh-CN");
    for (const query of ["财务分析", "资产负债表", "Financial Analysis", "季度 cash"]) {
      const request = parseHelpArgument(query, index);
      expect(request.kind === "search" && request.matches[0]?.code).toBe("FA");
    }
    // Exact function codes outrank translated summary/description matches, both alone and in multi-word searches.
    expect(parseHelpArgument("FA", index)).toMatchObject({ kind: "function", fn: { code: "FA" } });
    expect(parseHelpArgument("FA MSFT", index)).toMatchObject({ kind: "function", fn: { code: "FA", help: { usage: ["FA MSFT"] } } });
    const multiWord = parseHelpArgument("财务 FA", index);
    expect(multiWord.kind === "search" && multiWord.matches[0]?.code).toBe("FA");
    expect(parseHelpArgument("HELP", index).kind).toBe("support");
    expect(parseHelpArgument("help", index).kind).toBe("support");
    setLanguage("en");
    expect(parseHelpArgument("资产负债表", index)).toEqual({ kind: "search", query: "资产负债表", matches: [] });
  } finally {
    setLanguage(previous);
  }
});

test("font, text size, zoom and accessibility find the font size, FONT+ and FONT-, in catalog and in HELP", () => {
  const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
  const fontSize = commandPointer("font");
  expect(fontSize).toStartWith("Font size: in the app (gloom), run FONT+ for larger text or FONT- for smaller from the command bar (Ctrl+P)");
  for (const query of ["fonts", "font size", "text size", "accessibility", "a11y", "larger text", "increase font size"]) {
    expect([query, commandPointer(query)]).toEqual([query, fontSize]);
    expect(commandPointerLeads(query)).toBe(true);
  }
  // `catalog font` read "No functions match"; it now says where the setting is.
  const report = plain(renderPaneCatalogReport([], parsePaneCatalogArgs(["font"]), lookupGlossary("font"), null, [], fontSize, true));
  expect(report).toContain("FONT+");
  expect(report).not.toContain("No functions match");
  // "zoom" is the catalog's alone (appCommandPointer): in `search` it is Zoom Communications.
  expect(commandPointer("zoom")).toBeNull();
  expect(appCommandPointer("zoom")).toBe(fontSize);
  expect(appCommandPointer("zoom in")).toBe(fontSize);
  expect(appCommandPointer("chart zoom")).toBeNull();
  expect(commandPointer("text")).toBeNull();
  expect(commandPointer("position size")).toBeNull();

  // `HELP zoom` in the command bar, and the Help pane's search, list FONT+ and FONT-.
  const index = buildRegistryHelpIndex({ commands: new Map(), paneTemplates: new Map() });
  const rows = resolveCommandShortcuts(null as never);
  for (const query of ["font", "zoom", "accessibility", "text size"]) {
    const request = parseHelpArgument(query, index);
    expect([query, request.kind === "search" ? request.matches.map((fn) => fn.code) : []]).toEqual([query, expect.arrayContaining(["FONT+", "FONT-"])]);
    const listed = rows.filter((row) => matchesFunctionSearch(query, [...row.badges, row.description, ...row.searchFields ?? []]));
    expect([query, listed.map((row) => row.badges[0])]).toEqual([query, expect.arrayContaining(["FONT+", "FONT-"])]);
  }
});

test("the command bar's list commands setup names are answered by catalog, never by functions their letters start", () => {
  // Setup says "Later: Ctrl+P, then AP."; `catalog AP` listed APPS, CATL and DOCS as if AP were nothing.
  expect(appCommandPointer("AP")).toBe("Add to Portfolio: in the app, run it from the command bar (Ctrl+P, then AP <ticker>); from the shell, gloom portfolio add <portfolio> <ticker>.");
  expect(appCommandPointer("aw")).toContain("gloom watchlist add <watchlist> <ticker>");
  expect(appCommandPointer("APPS")).toBeNull();
  // VF acts at once in the app: the shell is told what it does and the setting that does the same.
  expect(appCommandStop("vf")?.message).toBe("VF turns quote flashing on or off in the app; it is not a function the command line runs.");
  expect(appCommandStop("VF")?.details).toContain("gloom config set valueFlashingEnabled false (or true)");
  // `fn AW AAPL` and `fn RP SPY` were unknown functions offering AWARDS and RIPL: they give the shell form on the ticker.
  expect(appCommandStop("AW", "AAPL")).toEqual({
    message: "AW (Add to Watchlist) is a command of the app's command bar; it is not a function the command line runs.",
    details: "From the shell: gloom watchlist add <watchlist> AAPL\nIn the app: run gloom, then Ctrl+P and AW <ticker>.",
  });
  expect(appCommandStop("rp", "SPY")?.details).toStartWith("From the shell: gloom portfolio remove <portfolio> SPY\n");
  expect(appCommandStop("AP")?.details).toStartWith("From the shell: gloom portfolio add <portfolio> <ticker>\n");
});

test("a search names the functions of a plugin Gloom publishes that is not installed, offline too, and never one installed", async () => {
  const { uninstalledFunctions } = await import("./plugin-code");
  const published = (id: string, name: string, repo: string, tagline: string, code: string) => ({
    id, name, tagline, repo, author: { name: "Gloom" }, categories: [], targets: ["tui", "desktop"], hosts: [],
    contributes: { panes: [], capabilities: [], broker: false, shortcuts: [{ code, name, description: tagline }] },
    tier: "official", bundled: false, stars: 0,
  }) as import("../../plugins/marketplace/model").RegistryPlugin;
  const registry = [
    published("world-map", "World Map", "gloom-sh/gloom-map", "Trading venues, shipping, chokepoints and ports", "MAP"),
    published("hackernews", "Hacker News", "gloom-sh/gloom-hackernews", "The front page", "HN"),
    { ...published("elsewhere", "Map Elsewhere", "someone/maps", "Maps", "MAPX"), tier: "community" as const },
  ];
  const sources = { idle: [], running: [], loadRegistry: async () => registry };
  const codes = async (query: string, over: Partial<typeof sources> = {}, known = new Set<string>()) => (
    (await uninstalledFunctions(query, { ...sources, ...over }, known)).map((entry) => entry.code)
  );
  for (const query of ["map", "world", "MAP", "world map", "chokepoints"]) expect(await codes(query), query).toEqual(["MAP"]);
  expect(await uninstalledFunctions("map", sources, new Set())).toEqual([
    { code: "MAP", name: "World Map", plugin: "World Map", install: "gloom install gloom-sh/gloom-map" },
  ]);
  expect(await codes("hacker news")).toEqual(["HN"]);
  expect(await codes("")).toEqual([]);
  // Installed, it is the catalog's own: loaded, switched off, or checked out under its folder.
  expect(await codes("map", { running: ["world-map"] })).toEqual([]);
  expect(await codes("map", { idle: [{ plugin: { id: "world-map", name: "World Map" } as GloomPluginStub, reason: "off" }] })).toEqual([]);
  expect(await codes("map", { idle: [{ plugin: { id: "maps", name: "Maps" } as GloomPluginStub, reason: "failed", directory: "gloom-map" }] })).toEqual([]);
  expect(await codes("map", {}, new Set(["MAP"]))).toEqual([]);
  // With the registry unread, the plugins that left the app still answer from the list it ships.
  expect(await codes("world map", { loadRegistry: async () => { throw new Error("offline"); } })).toEqual(["MAP"]);
});

// Offline, every catalog search and mistyped code waited 2.5 s on the registry; a miss now holds for ten minutes.
test("an unread plugin registry is asked again only ten minutes later, the profile's older copy answering meanwhile", async () => {
  const persistence = new AppPersistence(createTempDbPath("plugin-registry-miss"));
  let reads = 0;
  const offline = async () => { reads += 1; throw new Error("offline"); };
  try {
    setSystemTime(new Date("2026-12-05T10:00:00Z"));
    await expect(readCodeRegistry(persistence.resources, offline)).rejects.toThrow("offline");
    setSystemTime(new Date("2026-12-05T10:09:59Z"));
    await expect(readCodeRegistry(persistence.resources, offline)).rejects.toThrow("could not be read a few minutes ago");
    expect(reads).toBe(1);
    setSystemTime(new Date("2026-12-05T10:10:01Z"));
    await expect(readCodeRegistry(persistence.resources, offline)).rejects.toThrow("offline");
    expect(reads).toBe(2);
    // A copy read a day ago or more answers when the registry cannot be read, and while that miss holds.
    const copy = [{ id: "world-map" }] as unknown as import("../../plugins/marketplace/model").RegistryPlugin[];
    setSystemTime(new Date("2026-12-05T10:20:02Z"));
    expect(await readCodeRegistry(persistence.resources, async () => copy)).toBe(copy);
    setSystemTime(new Date("2026-12-06T11:00:00Z"));
    expect(await readCodeRegistry(persistence.resources, offline)).toEqual(copy);
    expect(reads).toBe(3);
    expect(await readCodeRegistry(persistence.resources, offline)).toEqual(copy);
    expect(reads).toBe(3);
  } finally {
    setSystemTime();
    persistence.close();
    removeTempDbFiles();
  }
});

type GloomPluginStub = import("../../types/plugin").GloomPlugin;
