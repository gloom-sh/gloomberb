import { describe, expect, test } from "bun:test";
import type { PaneFunctionCatalog } from "../../../../cli/pane-functions/catalog";
import type { NextEarnings, Quote } from "../../../../types/financials";
import type { HeadlessPaneDefinition } from "../../../../types/headless";
import type { PaneDef, PaneTemplateDef } from "../../../../types/plugin";
import type { TickerRecord } from "../../../../types/ticker";
import { marketValuationHeadless } from "../../macro/market-valuation/headless";
import { artifactUrlDestination } from "./artifacts";
import { askgReducer, EMPTY_ASKG_CONVERSATION } from "./model";
import { createAnswerPaneReader, placeablePanes } from "./answer-panes";
import { answerSegments, withoutBlockTags } from "./placed-blocks";
import { signalGraphic } from "../../shared/signals/signal-graphic";
import { signalSummary } from "../../shared/signals/signal-summary";
import { askgFirstLookNames, askgNames, askgSignals } from "./signals";
import { feedRequestBody, isSignalCard, signalPrompt, type AskFeedCard } from "../../shared/signals/signal-feed";
import {
  ASKG_PROTOCOL_VERSION,
  TOOL_NAME_PATTERN,
  type ASKGSessionStartRequest,
  type ASKGSessionStartResponse,
  type ASKGSseEvent,
  type ClientToolManifest,
  type ToolResultPayload,
} from "./protocol";

test("optional artifacts are bounded and do not interrupt a turn when some content is unusable", () => {
  let state = askgReducer(EMPTY_ASKG_CONVERSATION, { type: "prompt", turnId: "sample", prompt: "Summarize", at: 0 });
  const artifact = { type: "artifact", turnId: "sample", toolCallId: "summary", name: "Summary" } as const;
  state = askgReducer(state, { type: "event", event: {
    ...artifact,
    seq: 1,
    charts: [{ id: "chart", title: "Sample", kind: "line", series: [null, { label: "Revenue", points: [null, { x: "2026-01-01", y: 1 }] }] }],
    excerpts: { items: [] },
    tables: [null, { id: "table", title: "Summary", columns: [{ key: "amount", label: "Amount" }], rows: [{ amount: { value: 10 } }] }],
    citation: { index: 1, title: "Report", source: "Sample publisher", url: "https://DATA.example:8443/report" },
  } as unknown as ASKGSseEvent });
  for (let seq = 2; seq <= 40; seq++) {
    state = askgReducer(state, { type: "event", event: { ...artifact, seq, kpis: [{ id: `item-${seq}`, label: "Revenue", value: "1".repeat(500) }] } });
  }
  state = askgReducer(state, { type: "event", event: { type: "text-delta", turnId: "sample", seq: 41, delta: "Summary ready." } });
  const turn = state.turns[0]!;
  expect(turn.answer).toBe("Summary ready.");
  expect(turn.artifacts?.charts[0]?.series[0]?.points).toEqual([{ x: "2026-01-01", y: 1 }]);
  expect(turn.artifacts?.tables[0]?.rows).toEqual([{ amount: null }]);
  expect(turn.artifacts?.excerpts).toEqual([]);
  expect(turn.artifacts?.kpis).toHaveLength(32);
  expect(turn.artifacts?.kpis[0]?.value).toHaveLength(256);
  expect(artifactUrlDestination(turn.artifacts?.citations[0]?.url)?.hostname).toBe("data.example");
});

test("an answer that places its blocks reads as text and blocks in the order written", () => {
  const send = (state: typeof EMPTY_ASKG_CONVERSATION, event: unknown) => (
    askgReducer(state, { type: "event", event: event as ASKGSseEvent })
  );
  let state = askgReducer(EMPTY_ASKG_CONVERSATION, { type: "prompt", turnId: "sample", prompt: "Revenue?", at: 0 });
  state = send(state, { type: "session", seq: 1, sessionId: "s", turnId: "sample", model: "m", promptVersion: "askg-v18-scripts+progress1+blocks1+sources" });
  state = send(state, { type: "progress", seq: 2, turnId: "sample", id: "t1", stage: "thinking", body: "Weighing the segments", elapsedMs: 1 });
  state = send(state, { type: "progress", seq: 3, turnId: "sample", id: "t2", stage: "thinking", body: "Reading the filing", elapsedMs: 2 });
  state = send(state, { type: "progress", seq: 4, turnId: "sample", id: "p1", stage: "opening", headline: "Revenue by segment", body: "Checking the last eight quarters.", elapsedMs: 3 });
  state = send(state, { type: "progress", seq: 5, turnId: "sample", id: "p1", stage: "opening", body: "Sent twice.", elapsedMs: 4 });
  state = send(state, {
    type: "artifact",
    seq: 6,
    turnId: "sample",
    toolCallId: "read",
    name: "Revenue",
    // The server names a chart's drawing `chartType`.
    charts: [{ id: "chart_1", title: "Revenue", chartType: "multi_line", series: [{ label: "Revenue", points: [{ x: "2026-01-01", y: 1 }] }] }],
    tables: [{ id: "table_1", title: "Segments", columns: [{ key: "segment", label: "Segment" }], rows: [{ segment: "Cloud" }] }],
  });
  expect(state.turns[0]).toMatchObject({ numbered: true, placed: true });
  expect(state.turns[0]?.progress).toEqual({
    thinking: "Reading the filing",
    notes: [{ id: "p1", stage: "opening", headline: "Revenue by segment", body: "Checking the last eight quarters." }],
  });

  const answer = "Revenue grew [1].\n[[chart:chart_1]]\n\nBy segment:\n[[table:table_1, table_9]]\nAgain [[chart:chart_1]] and [[kpi:kpi_1]] done.";
  state = send(state, { type: "text-delta", seq: 7, turnId: "sample", delta: `${answer}\n[[chart:cha` });
  // Once the answer is being written, a late note is dropped.
  state = send(state, { type: "progress", seq: 8, turnId: "sample", id: "p2", stage: "finding", body: "Late.", elapsedMs: 5 });
  const turn = state.turns[0]!;
  expect(turn.progress?.notes).toHaveLength(1);
  expect(turn.artifacts?.charts[0]?.kind).toBe("line");

  // A ref no read returned, a block placed twice and a tag still arriving draw nothing.
  expect(answerSegments(turn.answer, turn.artifacts, true).map((segment) => (
    segment.kind === "text" ? segment.text : segment.kind
  ))).toEqual(["Revenue grew [1].", "charts", "By segment:", "table", "Again and done."]);
  expect(withoutBlockTags(answer)).toBe("Revenue grew [1].\n\nBy segment:\nAgain and done.");
});

test("a pane an answer names is drawn only as a listed function, on an argument, with options that function declares", () => {
  const chart: HeadlessPaneDefinition<"rows"> = {
    shape: "rows",
    argument: { kind: "ticker" },
    options: [
      { key: "range", aliases: ["rangePreset"], description: "Range", type: "enum", values: [{ value: "1M" }, { value: "1Y", aliases: ["year"] }] },
      { key: "extendedHours", description: "Extended hours", type: "boolean", defaultValue: false },
    ],
    load: () => ({ rows: [] }),
  };
  const quotes: HeadlessPaneDefinition<"rows"> = {
    shape: "rows",
    argument: { kind: "tickers" },
    options: [],
    load: () => ({ rows: [] }),
  };
  const insider: HeadlessPaneDefinition<"rows"> = {
    shape: "rows",
    argument: { kind: "ticker" },
    options: [{ key: "watchlist", description: "Watchlist", type: "string" }],
    load: () => ({ rows: [] }),
  };
  const none: HeadlessPaneDefinition<"rows"> = { shape: "rows", argument: { kind: "none" }, options: [], load: () => ({ rows: [] }) };
  const pane = (id: string): PaneDef => ({ id, name: id, component: () => null, defaultPosition: "left" });
  const template = (prefix: string, paneId: string, headless: HeadlessPaneDefinition): PaneTemplateDef => (
    { id: `${paneId}-pane`, paneId, label: prefix, description: prefix, shortcut: { prefix }, headless }
  );
  const catalog: PaneFunctionCatalog = {
    panes: new Map([
      ["chart", pane("chart")],
      ["quotes", pane("quotes")],
      ["insider", pane("insider")],
      ["calendar", pane("calendar")],
      ["notes", pane("notes")],
      ["portfolio", pane("portfolio")],
    ]),
    // NOTE and PORT are app functions outside the inline answer-pane allowlist.
    paneTemplates: new Map([
      template("GP", "chart", chart),
      template("QQ", "quotes", quotes),
      template("INS", "insider", insider),
      template("ECO", "calendar", none),
      template("NOTE", "notes", chart),
      template("PORT", "portfolio", insider),
    ].map((entry) => [entry.id, entry])),
    destroy() {},
  };

  // What the server is told this app draws: the listed functions it has, with the values their options take.
  expect(placeablePanes(catalog)).toEqual([
    { code: "GP", arg: "ticker", shows: "price chart", options: { range: ["1M", "1Y"] } },
    { code: "QQ", arg: "tickers", shows: "live quote cards for up to four names" },
    { code: "INS", arg: "ticker", shows: "insider trades" },
    { code: "ECO", arg: "none", shows: "economic calendar" },
  ]);

  const read = createAnswerPaneReader(catalog);
  expect(read("GP NVDA --range 1Y")).toEqual({ command: { code: "GP", arg: "NVDA", options: { range: "1Y" } }, rows: 18 });
  expect(read("gp NVDA --range=1y")?.command).toEqual({ code: "GP", arg: "NVDA", options: { range: "1Y" } });
  expect(read("QQ NVDA AMD")?.command).toEqual({ code: "QQ", arg: "NVDA,AMD", options: {} });
  expect(read("QQ NVDA,AMD")?.command).toEqual({ code: "QQ", arg: "NVDA,AMD", options: {} });
  expect(read("INS NVDA")?.command).toEqual({ code: "INS", arg: "NVDA", options: {} });
  expect(read("ECO")?.command).toEqual({ code: "ECO", arg: "", options: {} });
  for (const words of [
    "GP",
    "GP NVDA AMD",
    "GP NVDA,AMD",
    "GP ,NVDA",
    "GP NVDA --range 10Y",
    "GP NVDA --range=year",
    "GP NVDA --rangePreset 1Y",
    "GP NVDA --extendedHours true",
    "GP NVDA --theme dark",
    "GP NVDA --range",
    "GP NVDA --__proto__ 1Y",
    "GP NVDA --range 10Y --range 1Y",
    "INS NVDA --watchlist personal",
    "QQ ,",
    "ECO NVDA",
    "ECO ,",
    "NOTE NVDA",
    "PORT main",
    "XX NVDA",
    "",
  ]) {
    expect(read(words)).toBeNull();
  }
  expect(createAnswerPaneReader(null)("GP NVDA")).toBeNull();

  // In the answer a pane's tag is a block of its own: once, never while it is still arriving, and gone from a copy of the text.
  const answer = "Down on the week [1].\n[[pane:GP NVDA --range 1Y]]\nAgain [[pane:GP NVDA --range 1Y]] and [[chart:chart_9]] done.";
  expect(answerSegments(`${answer}\n[[pane:GP AM`, undefined, true)).toEqual([
    { kind: "text", text: "Down on the week [1]." },
    { kind: "pane", words: "GP NVDA --range 1Y" },
    { kind: "text", text: "Again and done." },
  ]);
  expect(withoutBlockTags(answer)).toBe("Down on the week [1].\nAgain and done.");
});

test("a signal in the person's names is one a ticker, from a price of the session it names, holdings first", () => {
  const now = Date.parse("2026-12-05T10:00:00Z");
  const friday = Date.parse("2026-12-04T21:00:00Z");
  const ticker = (symbol: string, held: boolean, assetCategory = "STK") => ({
    metadata: {
      ticker: symbol, exchange: "NASDAQ", currency: "USD", name: `${symbol} Holdings, Inc.`, assetCategory,
      portfolios: held ? ["main"] : [], watchlists: held ? [] : ["tech"], positions: held ? [{ portfolio: "main", shares: 10, broker: "manual" }] : [],
      broker_contracts: [], custom: {}, tags: [],
    },
  }) as unknown as TickerRecord;
  const quote = (changePercent: number, more: Partial<Quote> = {}): Quote => ({
    symbol: "X", price: 100, currency: "USD", change: changePercent, changePercent, lastUpdated: friday, marketState: "CLOSED",
    exchangeName: "NASDAQ", high52w: 200, low52w: 50, ...more,
  }) as Quote;
  const quotes: Record<string, Quote | null> = {
    HELD: quote(-4.2),
    QUIET: quote(0.4),
    LOW: quote(-6, { price: 50.1 }),
    // Prices that are no ground for a signal: one of no session in particular, one too old to be this session's.
    NOMINAL: quote(-9, { nominalPrice: { session: "2026-12-04", lastTraded: null } }),
    OLD: quote(-9, { lastUpdated: Date.parse("2026-11-20T21:00:00Z") }),
    OPTION: quote(-30),
    SOON: quote(0.1),
  };
  const signals = askgSignals({
    names: askgFirstLookNames({
      account: [ticker("LOW", false), ticker("QUIET", true), ticker("HELD", true), ticker("NOMINAL", true), ticker("OLD", true), ticker("OPTION", true, "OPT"), ticker("SOON", false)],
      now,
    }),
    quoteOf: (entry) => quotes[entry.metadata.ticker] ?? null,
    nextEarningsOf: (entry) => (entry.metadata.ticker === "SOON" || entry.metadata.ticker === "LOW" ? { date: "2026-12-09", timing: "amc" } as NextEarnings : null),
    now,
  });
  expect(signals.map((signal) => [signal.symbol, signal.kind, signal.line])).toEqual([
    // At its low and reporting on Wednesday: one card, for the stronger of the two. A watched name's 52-week low is
    // said before a holding's day.
    ["LOW", "low", "Near 52-week low at $50.10, down 6% on Friday"],
    // Friday's move read on a Saturday is said to be Friday's.
    ["HELD", "move", "Down 4.2% on Friday, at $100.00"],
    ["SOON", "earnings", "Reports on Wednesday after the close"],
  ]);
  expect(signals[1]).toMatchObject({ name: "HELD Holdings", direction: "down", tie: "held", question: "Why did HELD fall 4.2% on Friday?" });

  // The signals from Gloom's data are asked with tickers and nothing else: no share count, portfolio or watchlist.
  const names = [ticker("HELD", true), ticker("QUIET", true), ticker("LOW", false), ticker("HELD", true)];
  expect(JSON.parse(feedRequestBody(names)!)).toEqual({
    tickers: [{ symbol: "HELD", exchange: "NASDAQ" }, { symbol: "QUIET", exchange: "NASDAQ" }, { symbol: "LOW", exchange: "NASDAQ" }],
  });
  expect(feedRequestBody([])).toBeNull();
  const card = (symbol: string, rank: number, more: Partial<AskFeedCard> = {}): AskFeedCard => ({
    id: `s${rank}`, symbol, exchange: "NASDAQ", about: null, relation: "direct", direction: "up", line: `${symbol} insiders bought.`,
    question: `What are ${symbol} insiders buying?`, locked: false, plan: "free", rank, day: "2026-12-04", ...more,
  });
  // Large saved positions can lead without a fresh quote. The same kind of
  // news can matter twice, and unknown FX must not inflate a holding.
  const position = (symbol: string, value: number, currency = "USD") => {
    const item = ticker(symbol, true);
    item.metadata.positions[0] = { portfolio: "main", shares: 1, broker: "manual", currency, marketValue: value };
    return item;
  };
  const closed = position("SOLD", 200_000);
  closed.metadata.positions[0]!.shares = 0;
  const account = [ticker("WATCH", false), position("SMALL", 250), position("UNPRICED", 100_000, "KRW"), closed,
    position("YEN", 90_000, "JPY"), position("LARGE", -4_000)];
  const saved = askgFirstLookNames({ account, rates: new Map([["JPY", 1 / 150]]), now });
  expect(askgNames(saved).map((listing) => listing.symbol)).toEqual(["LARGE", "YEN", "SMALL", "UNPRICED", "WATCH"]);
  const selected = askgSignals({
    names: saved, now, limit: 2, nextEarningsOf: () => null, quoteOf: () => null,
    feed: [card("WATCH", 85), card("YEN", 79), card("LARGE", 75), card("SOLD", 100), card("SMALL", 78)],
  });
  expect(selected.map((s) => s.symbol)).toEqual(["LARGE", "YEN"]);
  expect(JSON.stringify(selected)).not.toMatch(/4000|holdingBonus|marketValue/);
  // Only an explicit question and its fixed public context can enter the conversation.
  const dated = card("HELD", 95, {
    id: "f17", plan: "pro", research: {
      family: "Hiring", observed: "2026-12-03", expiresAt: "2026-12-11T00:00:00Z",
      context: "Board · 2026-12-03. Postings rose from 11 to 22.", source: "Careers",
      evidence: [{ label: "Roles", value: "private breakdown" }],
      history: [{ label: "Example", value: "private job title" }],
      action: { plan: "pro", kind: "jobs", label: "See roles", params: { city: "private filter" } },
    },
  });
  expect(isSignalCard(dated)).toBe(true);
  expect(isSignalCard({ ...dated, research: { ...dated.research, evidence: [{}] } })).toBe(false);
  expect(isSignalCard({ ...dated, research: { ...dated.research, action: { plan: "unknown" } } })).toBe(false);
  expect(signalPrompt(dated)).toBe(dated.question + "\n\n" + dated.research!.context);
  expect(signalPrompt(dated)).not.toContain("private");
  const hk = ticker("9988", true, "STK");
  hk.metadata.exchange = "HKEX";
  const listings = askgFirstLookNames({ account: [hk], now });
  const series = card("9988", 80, {
    exchange: "HKEX", line: "Daily short turnover rose from 14% to 35%.",
    research: {
      ...dated.research!, action: { plan: "pro", kind: "series", label: "History" },
      evidence: [{ label: "2026-12-04", value: "35%" }, { label: "2026-12-03", value: "14%" }],
    },
  });
  const listing = { symbol: "9988", exchange: "HKEX", assetCategory: "STK" };
  expect(askgNames(listings)[0]).toMatchObject(listing);
  expect(askgSignals({ names: listings, quoteOf: () => null, nextEarningsOf: () => null, feed: [series], now })[0]).toMatchObject(listing);
  // Series start with the latest point. Guidance starts with the target instead.
  expect(signalSummary(series)).toMatchObject({ figure: "35%" });
  expect(signalSummary({ ...series, research: { ...series.research!, evidence: series.research!.evidence.toReversed() } })).toBeUndefined();
  expect(signalSummary({ ...series, locked: true })).toBeUndefined();
  expect(signalSummary({ ...series, about: { symbol: "X", name: "Supplier", exchange: "LSE" } })).toBeUndefined();
  const guidance = card("HELD", 70, {
    line: "Q1 revenue was $18bn, below guidance of $20bn to $21bn.",
    research: {
      ...dated.research!, action: { plan: "pro", kind: "guidance", label: "Guidance" },
      evidence: [{ label: "Guidance", value: "$20bn to $21bn" }, { label: "Reported", value: "$18bn" }],
    },
  });
  expect(signalSummary(guidance)).toMatchObject({ figure: "$18bn", comparison: expect.stringContaining("$20bn to $21bn") });
  expect(signalSummary(dated)).toBeUndefined();

  const sales = {
    ...dated, line: "November 2026 sales were up 39% on the year, the smallest rise on the year since 30 Nov 2025.",
    research: { ...dated.research!, action: { plan: "free" as const, kind: "monthly", label: "Sales" },
      evidence: [{ label: "Sales", value: "up 39% on the year" }, { label: "History", value: "the smallest rise on the year since 30 Nov 2025" }] },
  };
  expect(signalSummary(sales)).toMatchObject({ figure: "+39%", comparison: "Slowest growth since 30 Nov 2025" });
  expect(signalSummary({ ...sales, line: sales.line.replace("39%", "93%") })).toBeUndefined();
  const divergence = { ...sales, line: "November 2026 sales were up 39% on the year. Shares were down 17% over 1 month to 11 Dec." };
  expect(signalSummary(divergence)).toBeUndefined();
  expect(signalSummary({ ...divergence, research: { ...sales.research, evidence: [
    ...sales.research.evidence, { label: "Share price · 1 month to 2026-12-11", value: "down 17%" },
  ] } })).toMatchObject({ figure: "+39%", comparison: "Shares down 17% over 1 month to 11 Dec" });
  const graphic = (item: AskFeedCard) => signalGraphic(item, signalSummary(item));
  // A CDS spread: the move or the level, in the server's own words, with the levels on one scale.
  const cds = (moved: string, rarity: string, shares?: [move: string, day: string, said: string]): AskFeedCard => ({
    ...dated, direction: "down",
    line: `5Y CDS spread ${moved}, ${rarity}.` + (shares ? ` Shares were ${shares[0]} over 1 month to ${shares[2]}.` : ""),
    research: { ...dated.research!, family: "Credit",
      action: { plan: "free", kind: "cds", label: "Inspect 5Y CDS spread", params: { issuer: "CCO Holdings, LLC" } },
      evidence: [{ label: "5Y CDS spread", value: moved }, { label: "History", value: rarity },
        ...(shares ? [{ label: `Share price · 1 month to ${shares[1]}`, value: shares[0] }] : [])] },
  });
  const wider = cds("widened 42.3bp in 1 week to 210bp from 168bp", "the largest widening since 3 Mar 2026");
  expect(isSignalCard(wider)).toBe(true);
  expect(signalSummary(wider)).toEqual({
    topic: "5Y CDS spread · 1 week", figure: "+42.3bp", comparison: "to 210bp, largest widening since 3 Mar 2026",
  });
  expect(graphic(wider)).toMatchObject({
    kind: "bars", figure: "+42.3bp", caption: "largest widening since 3 Mar 2026",
    prior: { value: "168bp", ratio: 0.8 }, latest: { value: "210bp", ratio: 1 },
  });
  const against = cds("tightened 8.8bp in 4 weeks to 53bp from 61.8bp", "the largest tightening in the 1.9 years on record",
    ["down 17%", "2026-12-07", "7 Dec"]);
  expect(signalSummary(against)).toMatchObject({ figure: "−8.8bp", comparison: "to 53bp. Shares down 17% over 1 month to 07 Dec" });
  expect(graphic(against)).toMatchObject({ kind: "bars", caption: "Shares down 17% over 1 month to 07 Dec" });
  const level = cds("stands at 239bp", "the tightest in the 16 months on record");
  expect(signalSummary(level)).toEqual({ topic: "5Y CDS spread", figure: "239bp", comparison: "at its tightest in the 16 months on record" });
  expect(graphic(level)).toBeUndefined();
  // A line that says more, or other, than its evidence keeps its own words.
  for (const line of [wider.line.replace("210bp", "211bp"), wider.line + " Shares were up 9% over 1 month to 7 Dec."]) {
    expect(signalSummary({ ...wider, line })).toBeUndefined();
  }
  expect(signalSummary(cds("widened 42.3bp in 1 week to 210bp from 168bp", "the largest tightening since 3 Mar 2026"))).toBeUndefined();
  expect(graphic(series)).toMatchObject({
    kind: "bars", prior: { ratio: 0.4 }, latest: { ratio: 1 }, figure: "+21 pp",
  });
  expect(graphic({ ...series, locked: true })).toBeUndefined();
  expect(graphic({ ...series, relation: "supplier_of" })).toBeUndefined();
  // A revised forecast can cross zero, change its display scale, or both.
  const forecast = (before: string, after: string, direction: "up" | "down", line = `Full-year outlook · ${before} → ${after}`): AskFeedCard => ({
    ...series, direction, line,
    research: { ...series.research!, family: "Guidance revision", evidence: [
      { label: "Previous forecast", value: before }, { label: "New forecast", value: after },
    ] },
  });
  const loss = forecast("¥165m operating profit", "¥283m operating loss", "down");
  expect(graphic(loss)).toMatchObject({
    kind: "revision", zero: 283 / 448, rows: [
      { ratio: 165 / 448, value: "¥165m profit" }, { ratio: -283 / 448, value: "¥283m loss" },
    ],
  });
  const recovery = graphic(forecast("¥1.5bn net loss", "¥500m net profit", "up"));
  expect(recovery).toMatchObject({ zero: 0.75, rows: [{ ratio: -0.75 }, { ratio: 0.25 }] });
  expect(graphic(forecast("¥500m net loss", "break-even", "up"))).toMatchObject({ zero: 1, rows: [{ ratio: -1 }, { ratio: 0 }] });
  expect(graphic(forecast("¥250m", "¥1bn", "up", "Full-year revenue forecast rose from ¥250m to ¥1bn.")))
    .toMatchObject({ zero: 0, rows: [{ ratio: 0.25 }, { ratio: 1 }] });
  expect(graphic(forecast("¥3bn net profit", "¥1bn operating loss", "down"))).toBeUndefined();
  expect(graphic(forecast("¥3bn net profit", "$1bn net loss", "down"))).toBeUndefined();
  expect(graphic({ ...loss, direction: "up" })).toBeUndefined();
  expect(graphic({ ...loss, line: loss.line.replace("283m", "238m") })).toBeUndefined();
  const below = graphic(guidance);
  expect(below?.kind).toBe("target");
  if (below?.kind === "target") {
    expect(below.actual).toBeLessThan(below.low);
    expect(below.edge).toBe(below.low);
  }
  const reported = (value: string): AskFeedCard => ({
    ...guidance, line: `Q1 revenue was ${value}, above guidance of $20bn to $21bn.`,
    research: { ...guidance.research!, evidence: [guidance.research!.evidence[0]!, { label: "Reported", value }] },
  });
  const above = graphic(reported("$22bn"));
  expect(above?.kind).toBe("target");
  if (above?.kind === "target") {
    expect(above.actual).toBeGreaterThan(above.high);
    expect(above.edge).toBe(above.high);
  }
  // No plausible-looking comparison if the scale, currency or stated direction disagrees.
  for (const value of ["$22m", "€22bn", "$20.5bn", "$19bn", "$-22bn"]) expect(graphic(reported(value))).toBeUndefined();
  const posts = {
    ...dated, line: "New research job postings in Seoul, Korea fell from 12 to 3 across consecutive 14-day periods.",
    research: { ...dated.research!, evidence: [{ label: "Prior 14 days", value: "12" }, { label: "Latest 14 days", value: "3" }] },
  };
  expect(graphic(posts)).toMatchObject({ kind: "bars", figure: "−9", prior: { ratio: 1 }, latest: { ratio: 0.25 } });
  expect(graphic({ ...posts, line: posts.line.replace("14-day", "30-day") })).toBeUndefined();

  const withData = askgSignals({
    names: askgFirstLookNames({ account: names.slice(0, 3), now }),
    quoteOf: (entry) => quotes[entry.metadata.ticker] ?? null,
    nextEarningsOf: () => null,
    now,
    feed: [
      card("HELD", 70),
      card("QUIET", 66, { locked: true, plan: "pro", line: "Buybacks while shares fall." }),
      card("LOW", 60, { relation: "supplier_of", about: { name: "Acme", symbol: "ACME", exchange: "NASDAQ" }, line: "Sales up." }),
      card("GONE", 99),
    ],
  });
  expect(withData.map((signal) => [signal.symbol, signal.kind, signal.line, signal.locked])).toEqual([
    // A reading rarer than the day's move takes the ticker's card.
    ["HELD", "data", "HELD insiders bought.", undefined],
    // A 52-week low outranks a weaker story about a supplier, and a card for a ticker no longer held is not shown.
    ["LOW", "low", "Near 52-week low at $50.10, down 6% on Friday", undefined],
    // A locked card says the plan that shows its figures.
    ["QUIET", "data", "Buybacks while shares fall.", "pro"],
  ]);

  // The market's names come after the person's own and keep room for two: only what is news to everybody, a day's move
  // of note or a reading about the name itself, never its supplier's, and asked about by name.
  const market = (symbol: string, name: string) => ({ metadata: { ...ticker(symbol, false).metadata, name, exchange: "CME", watchlists: [] } }) as TickerRecord;
  const marketQuotes: Record<string, Quote> = { "ES=F": quote(-3.5), "GC=F": quote(0.2), CALM: quote(1), SUPPLIED: quote(0.1) };
  const mixed = askgSignals({
    names: askgFirstLookNames({
      account: names.slice(0, 3),
      market: [market("ES=F", "S&P 500 futures"), market("GC=F", "Gold"), market("CALM", "Calm"), market("SUPPLIED", "Supplied"), market("HELD", "Held twice")],
      now,
    }),
    quoteOf: (entry) => marketQuotes[entry.metadata.ticker] ?? quotes[entry.metadata.ticker] ?? null,
    nextEarningsOf: () => null,
    now,
    limit: 2,
    feed: [
      card("GC=F", 65, { exchange: "CME", line: "Managed money is net long.", question: "How has positioning in gold changed?" }),
      card("SUPPLIED", 90, { exchange: "CME", relation: "supplier_of", about: { name: "Acme", symbol: "ACME", exchange: "NASDAQ" } }),
    ],
  });
  expect(mixed.map((signal) => [signal.symbol, signal.tie, signal.question])).toEqual([
    ["LOW", "watched", "LOW is near a 52-week low. What went wrong, and is anything changing?"],
    ["HELD", "held", "Why did HELD fall 4.2% on Friday?"],
    ["GC=F", "market", "How has positioning in gold changed?"],
    ["ES=F", "market", "Why did S&P 500 futures fall 3.5% on Friday?"],
  ]);
});

function jsonRoundTrip<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function projectHeadlessDefinition(
  definition: HeadlessPaneDefinition,
): ClientToolManifest {
  const options = definition.options.map(({ settingKey: _settingKey, pluginState: _pluginState, ...option }) => option);
  const columns = definition.columns?.map(({ format: _format, ...column }) => column);
  return {
    name: "market.valuation",
    source: "headless",
    title: "Market valuation",
    description: "Compare whole-market valuation ratios with their history.",
    writeTier: "read",
    shape: definition.shape,
    argument: definition.argument,
    options,
    ...(columns ? { columns } : {}),
    confirm: "never",
    timeoutMs: 30_000,
  };
}

describe("ASKG protocol", () => {
  test("round-trips session negotiation, a manifest, every event, and a tool result", () => {
    const manifest: ClientToolManifest = {
      name: "layout.place_pane",
      source: "remote-op",
      title: "Place pane",
      description: "Move a pane to a layout region.",
      writeTier: "ui-write",
      inputSchema: {
        type: "object",
        properties: {
          paneId: { type: "string" },
          region: { type: "string", enum: ["left", "right", "floating"] },
        },
        required: ["paneId", "region"],
        additionalProperties: false,
      },
      confirm: "never",
      timeoutMs: 10_000,
    };
    const sessionRequest: ASKGSessionStartRequest = {
      protocolVersion: ASKG_PROTOCOL_VERSION,
      client: { kind: "tui", version: "0.8.0" },
      context: {
        query: "Compare NVDA valuation",
        symbol: "NVDA",
        paneId: "ticker:main",
        layout: { id: "layout-1" },
      },
      tools: [manifest],
      manifestHash: "sha256:manifest-1",
    };
    const sessionResponse: ASKGSessionStartResponse = {
      protocolVersion: ASKG_PROTOCOL_VERSION,
      sessionId: "session-1",
      manifestHash: sessionRequest.manifestHash,
      serverTools: [],
      acceptedTools: [manifest.name],
      rejectedTools: [{ name: "invalid.tool", reason: "Unknown source" }],
      limits: {
        requestsPerMinute: 20,
        turnsPerDay: 300,
        turnsRemainingToday: 299,
        maxToolCallsPerTurn: 25,
        turnWallClockMs: 90_000,
        clientToolTimeoutMs: 10_000,
      },
      tier: "pro",
      model: "gpt-5.6-luna",
      promptVersion: "2026-09-04",
      expiresAt: "2026-09-04T21:30:00.000Z",
    };
    const events: ASKGSseEvent[] = [
      {
        type: "session",
        seq: 1,
        sessionId: "session-1",
        turnId: "turn-1",
        model: "gpt-5.6-luna",
        promptVersion: "2026-09-04",
      },
      { type: "text-delta", seq: 2, turnId: "turn-1", delta: "NVDA" },
      {
        type: "tool-call",
        seq: 3,
        turnId: "turn-1",
        toolCallId: "call-1",
        name: manifest.name,
        args: { paneId: "chart:main", region: "right" },
        writeTier: "ui-write",
        requiresConfirmation: false,
        preview: { paneId: "chart:main", region: "right", dryRun: true },
        timeoutMs: 10_000,
        expiresAt: "2026-09-04T21:00:10.000Z",
      },
      {
        type: "tool-executed",
        seq: 4,
        turnId: "turn-1",
        toolCallId: "call-server-1",
        name: "market.quote",
        source: "server",
        status: "ok",
        summary: {
          rowCount: 1,
          elapsedMs: 24,
          truncated: false,
          note: "Fresh quote",
          sample: { symbol: "NVDA", price: 180 },
        },
        args: { symbols: ["NVDA"] },
      },
      { type: "tool-result-ack", seq: 5, turnId: "turn-1", toolCallId: "call-1" },
      {
        type: "error",
        seq: 6,
        turnId: "turn-1",
        code: "rate_limited",
        message: "Try again shortly.",
        retryable: true,
        retryAfterMs: 1_000,
      },
      {
        type: "usage",
        seq: 7,
        turnId: "turn-1",
        inputTokens: 120,
        outputTokens: 30,
        totalTokens: 150,
        estimated: false,
      },
      { type: "done", seq: 8, turnId: "turn-1", reason: "complete" },
    ];
    const result: ToolResultPayload = {
      turnId: "turn-1",
      toolCallId: "call-1",
      status: "ok",
      result: { moved: true },
      rowCount: 1,
      truncated: false,
      elapsedMs: 12,
      rev: "rev-2",
      undoToken: "undo-1",
    };

    expect(new RegExp(TOOL_NAME_PATTERN).test(manifest.name)).toBe(true);
    expect(jsonRoundTrip(manifest)).toEqual(manifest);
    expect(jsonRoundTrip(sessionRequest)).toEqual(sessionRequest);
    expect(jsonRoundTrip(sessionResponse)).toEqual(sessionResponse);
    expect(events.map(jsonRoundTrip)).toEqual(events);
    expect(jsonRoundTrip(result)).toEqual(result);
  });

  test("projects a migrated headless definition without executable fields", () => {
    const manifest = projectHeadlessDefinition(marketValuationHeadless);
    const serialized = JSON.stringify(manifest);

    expect(new RegExp(TOOL_NAME_PATTERN).test(manifest.name)).toBe(true);
    expect(manifest).toMatchObject({
      source: "headless",
      writeTier: "read",
      shape: marketValuationHeadless.shape,
      argument: marketValuationHeadless.argument,
      confirm: "never",
    });
    expect(manifest.options).toHaveLength(marketValuationHeadless.options.length);
    expect(serialized).not.toContain("load");
    expect(serialized).not.toContain("settingKey");
    expect(serialized).not.toContain("pluginState");
    expect(serialized).not.toContain("format");
    expect(jsonRoundTrip(manifest)).toEqual(manifest);
  });
});
