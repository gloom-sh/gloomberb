import { describe, expect, test } from "bun:test";
import type { CommandDef, PaneTemplateDef } from "../../../../types/plugin";
import { functionLinkPlan, resolveDesktopDeepLinkAction } from "../../../../app/runtime/deeplink-action";
import { attachCommandBarPromptInput, commandBarPromptBlurred } from "../../panel/prompt-binding";
import { commandShortcutQuery, isBareCapitalCode, leadingShortcutCode, parseRootShortcutIntent, shortcutArgument } from "./shortcuts";

function tickerTemplate(id: string, prefix: string): PaneTemplateDef {
  return {
    id,
    paneId: "ticker-detail",
    label: prefix,
    description: `${prefix} shortcut`,
    shortcut: { prefix, argPlaceholder: "ticker", argKind: "ticker" },
  };
}

const paneTemplates: PaneTemplateDef[] = [
  tickerTemplate("financial-analysis-pane", "FA"),
  tickerTemplate("graph-price-pane", "GP"),
  tickerTemplate("graph-intraday-price-pane", "GIP"),
  tickerTemplate("historical-prices-pane", "HP"),
  {
    id: "fundamental-graph-pane",
    paneId: "fundamental-graph",
    label: "Fundamental Graph",
    description: "GF shortcut",
    shortcut: { prefix: "GF", argPlaceholder: "tickers", argKind: "ticker-list" },
  },
  {
    id: "valuation-graph-pane",
    paneId: "fundamental-graph",
    label: "Valuation Graph",
    description: "GE shortcut",
    shortcut: { prefix: "GE", argPlaceholder: "tickers", argKind: "ticker-list" },
  },
  {
    id: "relationship-graph-pane",
    paneId: "relationship-graph",
    label: "Relationship Graph",
    description: "GR shortcut",
    shortcut: { prefix: "GR", argPlaceholder: "tickers", argKind: "ticker-list" },
  },
  tickerTemplate("earnings-estimates-pane", "EE"),
  {
    id: "research-search-pane",
    paneId: "research-search",
    label: "Research Search",
    description: "Full-text document search",
    shortcut: { prefix: "SRCH", argPlaceholder: "query", argKind: "text", argOptional: true },
  },
  {
    id: "jobs-pane",
    paneId: "jobs",
    label: "Job Postings",
    description: "JOBS shortcut",
    shortcut: { prefix: "JOBS", argPlaceholder: "ticker", argKind: "ticker", argOptional: true },
  },
  {
    id: "cds-pane",
    paneId: "cds",
    label: "Single-Name CDS",
    description: "CDS shortcut",
    shortcut: { prefix: "CDS", aliases: ["CDSW"], argPlaceholder: "ticker", argKind: "ticker", argOptional: true, focusedIssuer: true },
  },
  {
    id: "trace-bonds-pane",
    paneId: "trace-bonds",
    label: "Corporate Bond Tape",
    description: "TRACE shortcut",
    shortcut: { prefix: "TRACE", argKind: "text", argOptional: true, focusedIssuer: true, argPlaceholder: "issuer, symbol or CUSIP" },
  },
];

const pluginCommands: CommandDef[] = [{
  id: "earnings-monitor-shortcut",
  label: "Earnings Monitor",
  keywords: ["earnings", "monitor"],
  shortcut: "EM",
  shortcutArg: { placeholder: "tickers", kind: "text" },
  category: "data",
  execute: () => {},
}];

function parse(query: string, activeTicker: string | null = null) {
  return parseRootShortcutIntent({
    query,
    commands: [],
    pluginCommands,
    paneTemplates,
    activeTicker,
  });
}

test("Enter stays with the bar after a press on its results, and goes to another text field that took the keyboard", () => {
  const page = globalThis as { document?: unknown };
  const before = page.document;
  const input = { focused: false };
  const detach = attachCommandBarPromptInput({ current: input as never });
  const blurred = (activeElement: unknown) => {
    page.document = { activeElement };
    return commandBarPromptBlurred();
  };
  try {
    expect([{ tagName: "BODY" }, { tagName: "DIV" }, null].map(blurred)).toEqual([false, false, false]);
    expect([{ tagName: "INPUT" }, { tagName: "TEXTAREA" }, { tagName: "DIV", isContentEditable: true }].map(blurred)).toEqual([true, true, true]);
    input.focused = true;
    expect(blurred({ tagName: "INPUT" })).toBe(false);
  } finally {
    detach();
    if (before === undefined) delete page.document;
    else page.document = before;
  }
});

describe("command bar width variants", () => {
  test("a mixed code and an explicit venue resolve in either order without inferring the focused ticker", () => {
    const query = "ＦA　６００５１９：ＳＳＥ";
    expect(leadingShortcutCode({ query, commands: [], paneTemplates })).toBe("FA");
    expect(isBareCapitalCode("QＱ")).toBe(true);
    expect(isBareCapitalCode("Ｑｑ")).toBe(false);
    expect(parse(query, "AAPL")).toEqual(parse("FA 600519:SSE", "AAPL"));
    expect(parse("６００５１９：ＳＳＥ ＦＡ")).toEqual(parse("600519:SSE FA"));
    const intent = parseRootShortcutIntent({
      query: "ＤＥＳ　６００５１９：ＳＳＥ", activeTicker: "AAPL", paneTemplates: [],
      commands: [{ id: "security-description", prefix: "DES", label: "Description", description: "", category: "Search", argPlaceholder: "ticker" }],
    });
    expect(commandShortcutQuery("ＤＥＳ　６００５１９：ＳＳＥ", intent)).toBe("DES 600519:SSE");
  });

  test("a watchlist shortcut keeps its code and the spelling of its list", () => {
    const qq = { ...tickerTemplate("watchlist", "QQ"), shortcut: { prefix: "QQ", argKind: "ticker-list" as const } };
    const read = (query: string) => parseRootShortcutIntent({ query, commands: [], paneTemplates: [qq], activeTicker: null });
    expect(read("ＱＱ")).toEqual(read("QQ"));
    expect(read("ＱＱ　ＭＴ")).toMatchObject({ prefix: "QQ", argText: "ＭＴ" });
  });

  test("collection names, URLs, compatibility characters and plugin arguments stay literal", () => {
    for (const argText of ['"ＡＢ　① ㍿"', "https://example.invalid/Ａ：Ｂ?q=ａ", "ＡＢＣ", "腾讯控股－Ｒ"]) {
      expect(parse(`ＥＭ　${argText}`)).toMatchObject({ source: "plugin-command", argText });
      expect(parse(`ＳＲＣＨ　${argText}`)).toMatchObject({ prefix: "SRCH", argText });
      expect(parse(`ＧＦ　${argText}`)).toMatchObject({ prefix: "GF", argText });
    }
    expect(parse("ＦＡ？")).toEqual({ kind: "none" });
    expect(parse("ＦＡＢＣ not a code")).toEqual({ kind: "none" });
  });
});

describe("ticker data root shortcuts", () => {
  test.each([
    ["NVDA chart", "GP", "NVDA"], ["chart for nvidia", "GP", "NVDA"],
    ["apple earnings", "ERN", "AAPL"], ["AAPL vs MSFT", "RV", "AAPL,MSFT"],
    ["compare msft and amzn", "RV", "MSFT,AMZN"], ["what moved today?", "MOST", ""],
    ["Toyota financials", "FA", "7203:JPX"], ["BRK.B chart", "GP", "BRK.B"],
    ["APPLE earnings", "ERN", "AAPL"], ["$APPLE earnings", "ERN", "APPLE"],
    ["show me a chart of Apple", "GP", "AAPL"], ["Apple vs Google", "RV", "AAPL,GOOGL"],
    ["news for Tesla", "CN", "TSLA"], ["Nvidia returns", "RETURN", "NVDA"],
    ["dividend yield for JPM", "DVD", "JPM"], ["OPEN chart", "GP", "OPEN"],
  ])("%s resolves locally through the available shortcut", (query, prefix, argText) => {
    const templates = [...paneTemplates, tickerTemplate("earnings", "ERN"), tickerTemplate("relative", "RV"),
      tickerTemplate("news", "CN"), tickerTemplate("returns", "RETURN"), tickerTemplate("dividends", "DVD"),
      { ...tickerTemplate("market-movers", "MOST"), shortcut: { prefix: "MOST" } }];
    expect(parseRootShortcutIntent({ query, commands: [], paneTemplates: templates, activeTicker: null }))
      .toMatchObject({ prefix, argText, source: "pane-template" });
  });

  test("price file requests open HP on the current ticker or prompt for one", () => {
    for (const query of ["download prices", "price history csv", "download price history", "export historical prices to Excel"]) {
      expect(parse(query, "AAPL"), query).toMatchObject({ prefix: "HP", argText: "", completionQuery: "HP AAPL" });
      expect(parse(query), query).toMatchObject({ prefix: "HP", kind: "partial" });
    }
    for (const query of ["HP CSV", "CSV price history", "price history $CSV"]) {
      expect(parse(query, "AAPL"), query).toMatchObject({ prefix: "HP", argText: "CSV" });
    }
    for (const query of ["CSV", "download app", "download update", "China export growth"]) {
      expect(parse(query).kind, query).toBe("none");
    }
  });

  test("market categories and incomplete queries are not searches for companies", () => {
    for (const query of ["market news", "show me a chart", "price chart", "latest news", "my returns", "news about"]) {
      expect(parseRootShortcutIntent({ query, commands: [], paneTemplates: [...paneTemplates,
        tickerTemplate("news", "CN"), tickerTemplate("returns", "RETURN"), tickerTemplate("price", "DES")],
        activeTicker: null }).kind).toBe("none");
    }
  });

  test("questions and unavailable shortcuts stay in search", () => {
    for (const query of ["apple earnings", "how do I read a chart", "show chart", "chart for", "price history data", "financials date", "why did NVDA beat earnings?"]) {
      expect(parse(query).kind).toBe("none");
    }
  });

  test.each([
    ["FA AAPL", "financial-analysis-pane"],
    ["GP AAPL", "graph-price-pane"],
    ["GIP AAPL", "graph-intraday-price-pane"],
    ["HP AAPL", "historical-prices-pane"],
    ["GF AAPL", "fundamental-graph-pane"],
    ["GE AAPL", "valuation-graph-pane"],
    ["GR AAPL", "relationship-graph-pane"],
    ["EE AAPL", "earnings-estimates-pane"],
  ])("%s resolves to its ticker pane template", (query, templateId) => {
    const intent = parse(query);
    expect(intent.kind).toBe("complete");
    if (intent.kind === "none") throw new Error("Expected shortcut intent");
    expect(intent.source).toBe("pane-template");
    if (intent.source === "pane-template") {
      expect(intent.template.id).toBe(templateId);
      expect(intent.argText).toBe("AAPL");
    }
  });

  test("ticker pane shortcuts can infer the active ticker", () => {
    const intent = parse("GP", "MSFT");
    expect(intent.kind).toBe("inferred-complete");
    if (intent.kind === "none") throw new Error("Expected shortcut intent");
    expect(intent.completionQuery).toBe("GP MSFT");
  });

  test("a required ticker pane uses the prompt ticker when the focused pane has none", () => {
    const intent = parseRootShortcutIntent({
      query: "SEG",
      commands: [],
      paneTemplates: [tickerTemplate("revenue-breakdown-seg", "SEG")],
      activeTicker: null,
      promptTicker: "FLUT",
    });
    expect(intent.kind).toBe("inferred-complete");
    if (intent.kind === "none") throw new Error("Expected shortcut intent");
    expect(intent.completionQuery).toBe("SEG FLUT");
  });

  test("an optional ticker pane does not take the prompt ticker", () => {
    const intent = parseRootShortcutIntent({
      query: "JOBS",
      commands: [],
      paneTemplates,
      activeTicker: null,
      promptTicker: "FLUT",
    });
    expect(intent.kind).toBe("partial");
    if (intent.kind === "none") throw new Error("Expected shortcut intent");
    expect(intent.completionQuery).toBeNull();
  });

  test("GF accepts multiple tickers", () => {
    const intent = parse("GF AMD,NVDA");
    expect(intent.kind).toBe("complete");
    if (intent.kind === "none") throw new Error("Expected shortcut intent");
    expect(intent.source).toBe("pane-template");
    expect(intent.argText).toBe("AMD,NVDA");
  });

  test("GR accepts a ticker pair", () => {
    const intent = parse("GR AMD,NVDA");
    expect(intent.kind).toBe("complete");
    if (intent.kind === "none") throw new Error("Expected shortcut intent");
    expect(intent.source).toBe("pane-template");
    expect(intent.argText).toBe("AMD,NVDA");
  });

  test("SRCH keeps its text query instead of resolving a ticker", () => {
    const intent = parse("SRCH apple inc", "AAPL");
    expect(intent.kind).toBe("complete");
    if (intent.kind === "none") throw new Error("Expected shortcut intent");
    expect(intent.source).toBe("pane-template");
    if (intent.source === "pane-template") {
      expect(intent.template.id).toBe("research-search-pane");
      expect(intent.argText).toBe("apple inc");
      expect(intent.completionQuery).toBeNull();
    }
  });

  test("SRCH without a query remains a document search shortcut", () => {
    const intent = parse("SRCH");
    expect(intent.kind).toBe("partial");
    if (intent.kind === "none") throw new Error("Expected shortcut intent");
    expect(intent.source).toBe("pane-template");
    if (intent.source === "pane-template") {
      expect(intent.template.id).toBe("research-search-pane");
      expect(intent.argText).toBe("");
    }
  });

  test("optional ticker shortcuts do not infer the active ticker", () => {
    const bare = parse("JOBS", "MSFT");
    expect(bare.kind).toBe("partial");
    if (bare.kind === "none") throw new Error("Expected shortcut intent");
    expect(bare.completionQuery).toBeNull();

    const scoped = parse("JOBS ORCL", "MSFT");
    expect(scoped.kind).toBe("complete");
    if (scoped.kind === "none") throw new Error("Expected shortcut intent");
    expect(scoped.argText).toBe("ORCL");
  });

  test("EM accepts optional text tickers without active ticker inference", () => {
    const bare = parse("EM", "AAPL");
    expect(bare.kind).toBe("partial");
    if (bare.kind === "none") throw new Error("Expected shortcut intent");
    expect(bare.source).toBe("plugin-command");
    expect(bare.completionQuery).toBeNull();

    const scoped = parse("EM AAPL,MSFT");
    expect(scoped.kind).toBe("complete");
    if (scoped.kind === "none") throw new Error("Expected shortcut intent");
    expect(scoped.source).toBe("plugin-command");
    expect(scoped.argText).toBe("AAPL,MSFT");
  });
});

describe("Bloomberg word order and the issuer in focus", () => {
  const opened = (query: string, activeTicker: string | null = null) => {
    const intent = parse(query, activeTicker);
    if (intent.kind === "none") return null;
    return { prefix: intent.prefix, kind: intent.kind, arg: shortcutArgument(intent) };
  };

  test("a ticker before a function code opens the function on it, a terminal code included", () => {
    // 2 Nov 2026: `NFE CDS` and `NFE US Equity CDS` offered only Ask AI.
    expect(opened("NFE CDS")).toEqual({ prefix: "CDS", kind: "complete", arg: "NFE" });
    expect(opened("nfe us equity cds")).toEqual({ prefix: "CDS", kind: "complete", arg: "NFE" });
    expect(opened("NFE US Equity CDSW")).toEqual({ prefix: "CDSW", kind: "complete", arg: "NFE" });
    expect(opened("VOD LN GP")).toEqual({ prefix: "GP", kind: "complete", arg: "VOD:LSE" });
    expect(opened("NFE TRACE")).toEqual({ prefix: "TRACE", kind: "complete", arg: "NFE" });
    // An index, a currency pair and a future in their listing syntax, as the code typed first takes them.
    for (const [query, arg] of [["^GSPC HP", "^GSPC"], ["^vix GP", "^VIX"], ["USDJPY=X HP", "USDJPY=X"], ["usdchf=x GP", "USDCHF=X"],
      ["ES=F GIP", "ES=F"], ["BTC-USD HP", "BTC-USD"], ["^GSPC:SNP HP", "^GSPC:SNP"]] as const) {
      expect(opened(query), query).toEqual({ prefix: query.split(" ")[1]!, kind: "complete", arg });
    }
    // Strings in no listing syntax stay a search.
    for (const query of ["^ HP", "^^VIX HP", "=X HP", "USDJPY=Y HP", "USD=JPY HP", "^GSPC=X HP"]) expect(opened(query), query).toBeNull();
    // A listing's code whose market code is also a function's stays that listing: AMD in Frankfurt, SAP on Xetra.
    for (const query of ["AMD GF", "SAP GR", "BMW GR", "LHA GF", "600519 CG"]) expect(opened(query), query).toBeNull();
    // A name, a search's text argument or a code alone stays as typed.
    expect(opened("new fortress cds")).toBeNull();
    expect(opened("apple SRCH")).toBeNull();
    expect(opened("CDS NFE")).toEqual({ prefix: "CDS", kind: "complete", arg: "NFE" });
  });

  test("an issuer's function opens on the ticker in focus, and market-wide with none", () => {
    expect(opened("CDS", "NFE")).toEqual({ prefix: "CDS", kind: "inferred-complete", arg: "NFE" });
    expect(opened("TRACE", "NFE")).toEqual({ prefix: "TRACE", kind: "inferred-complete", arg: "NFE" });
    expect(opened("CDS")).toEqual({ prefix: "CDS", kind: "partial", arg: "" });
    // An index, a currency pair, a coin or a future in focus is no issuer: market-wide, never an empty pane.
    for (const focused of ["^VIX", "EURUSD=X", "EUR/USD", "BTC-USD", "BTC:CCC", "CL=F"]) {
      expect(opened("CDS", focused), focused).toEqual({ prefix: "CDS", kind: "partial", arg: "" });
      expect(opened("TRACE", focused), focused).toEqual({ prefix: "TRACE", kind: "partial", arg: "" });
    }
    expect(opened("JOBS", "NFE")).toEqual({ prefix: "JOBS", kind: "partial", arg: "" });
  });
});

describe("shortcut aliases", () => {
  const aliased: PaneTemplateDef = { id: "rate-path-pane", paneId: "rate-path", label: "US Rate Path", description: "WIRP",
    shortcut: { prefix: "WIRP", aliases: ["FFIP"] } };
  const withTicker: PaneTemplateDef = { id: "estimate-revisions-em", paneId: "estimate-revisions", label: "Estimate Revisions",
    description: "EM", shortcut: { prefix: "EM", aliases: ["EEO"], argPlaceholder: "ticker", argKind: "ticker" } };

  test("an alias opens the same template as its primary mnemonic", () => {
    for (const query of ["WIRP", "FFIP", "ffip"]) {
      const intent = parseRootShortcutIntent({ query, commands: [], paneTemplates: [aliased], activeTicker: null });
      expect(intent.kind).not.toBe("none");
      if (intent.kind === "none" || intent.source !== "pane-template") throw new Error("Expected a pane-template intent");
      expect(intent.template.id).toBe("rate-path-pane");
    }
  });

  test("an alias carries its argument", () => {
    const intent = parseRootShortcutIntent({ query: "EEO AAPL", commands: [], paneTemplates: [withTicker], activeTicker: null });
    if (intent.kind === "none" || intent.source !== "pane-template") throw new Error("Expected a pane-template intent");
    expect(intent.template.id).toBe("estimate-revisions-em");
    expect(intent.argText).toBe("AAPL");
  });
});

// Any web page can open a gloomberb:// link, and the web terminal reads the
// same action from `?fn=ASKG&arg=...`. ASKG asks its argument as it opens, so
// free text must wait for a click on the toast; a ticker, a list of them or a
// value the function names opens at once.
describe("function links", () => {
  const linkTemplates: PaneTemplateDef[] = [
    ...paneTemplates,
    { id: "news-industry", paneId: "news", label: "Industry News", description: "NI",
      shortcut: { prefix: "NI", argKind: "text", argOptions: () => [{ value: "CRYPTO", label: "Crypto" }] } },
    { id: "perps-pane", paneId: "perps", label: "Perpetuals", description: "PERP",
      shortcut: { prefix: "PERP", aliases: ["FUND"], argKind: "text", argOnlySelects: true } },
    { id: "askg", paneId: "askg", label: "Ask Gloom", description: "ASKG", shortcut: { prefix: "ASKG", argPlaceholder: "question", argKind: "text" } },
  ];
  const plan = (link: string) => {
    const action = resolveDesktopDeepLinkAction(link);
    return action.type === "open-function" ? functionLinkPlan(linkTemplates, action) : action.type;
  };

  test("free text waits for a click, what names a view opens at once, and a code that opens no pane never runs", () => {
    expect(plan("gloomberb://fn/ASKG?arg=SELL_EVERYTHING")).toEqual({ kind: "ask", query: "ASKG SELL_EVERYTHING" });
    expect(plan("gloomberb://fn/NI?arg=HELLO")).toEqual({ kind: "ask", query: "NI HELLO" });
    // A search box's text is free text too, even where the function only reads it.
    expect(plan("gloomberb://fn/SRCH?arg=NVDA")).toEqual({ kind: "ask", query: "SRCH NVDA" });

    expect(plan("gloomberb://fn/gp?arg=nvda")).toEqual({ kind: "run", query: "GP NVDA" });
    expect(plan("gloomberb://fn/GF?arg=AAPL,MSFT")).toEqual({ kind: "run", query: "GF AAPL,MSFT" });
    expect(plan("gloomberb://fn/NI?arg=crypto")).toEqual({ kind: "run", query: "NI CRYPTO" });
    expect(plan("gloomberb://fn/fund?arg=BTC-USD")).toEqual({ kind: "run", query: "FUND BTC-USD" });
    expect(plan("gloomberb://fn/ASKG")).toEqual({ kind: "run", query: "ASKG" });

    expect(plan("gloomberb://fn/LOGOUT")).toEqual({ kind: "unknown" });
    // One word: a link never carries a second command.
    for (const link of ["gloomberb://fn/ASKG?arg=NVDA%20QUIT", "gloomberb://fn/ERN?arg=NVDA;QUIT", "gloomberb://fn/ERN%20NVDA", "gloomberb://command?query=profile"]) {
      expect(plan(link)).toBe("unsupported");
    }
  });
});
