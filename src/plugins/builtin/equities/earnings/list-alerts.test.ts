import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { AppPersistence } from "../../../../data/app-persistence";
import { TickerRepository } from "../../../../data/ticker-repository";
import { createTestDataProvider, createTestQuote } from "../../../../test-support/data-provider";
import { createTestTicker } from "../../../../test-support/ticker";
import type { EarningsReport } from "../../../../api-client/earnings";
import { createDefaultConfig } from "../../../../types/config";
import type { EarningsEvent } from "../../../../types/data-provider";
import type { AppNotificationRequest } from "../../../../types/plugin";
import { PluginRegistry } from "../../../registry";
import { alertsPlugin } from "../../app/alerts";
import { eventAlertWriter, type EventAlertAddResult } from "../../app/alerts/event-alert-writer";
import { EVENT_ALERTS_KEY, readEventAlertStores, updateEventAlerts, type EventAlertRule } from "../../app/alerts/events";
import { createResearchAlert, earningsResultsAlertValues } from "../../app/alerts/research-builder";
import { withFallbackHistoryMoves, withFallbackMarketCaps, type BoardReport } from "./board-model";
import { historyRows } from "./history-model";
import { resetEarningsCalendarPersistence } from "./data/cache";
import { noteReportedEarnings, reportedEarningsSnapshot, reportedFromBoard, reportedFromCalendar } from "./data/reported";
import { reportsSince } from "../../../../app/since-last-visit/model";
import { getLanguage, setLanguage } from "../../../../i18n";
import { listAlertNames, listAlertsConfirm, localizedListAlertRefusal, nothingToAddText, planListAlerts, saveListAlerts, type ListAlertName } from "./list-alerts";

const report = (symbol: string, date: string, marketCap: number | null = null) => ({ key: `${symbol}:${date}`, symbol, name: symbol, date, marketCap }) as BoardReport;
const results = (symbol: string, exchange?: string) => createResearchAlert("earnings_date", earningsResultsAlertValues(symbol, exchange));
/** Event alerts of another kind, which count toward the limit and nothing else. */
const others = (count: number) => Array.from({ length: count }, (_, index) => createResearchAlert("filing_type", { "filing_type:symbol": `F${index}` }));
const us = (...names: string[]): ListAlertName[] => names.map((name) => ({ name, listing: { symbol: name, exchange: "NASDAQ" } }));

test("a mixed list offers its US listings with a report to come, the soonest first, and names the lines abroad", () => {
  const records = [
    createTestTicker("AAPL", "Apple", { exchange: "NASDAQ" }),
    createTestTicker("AAPL:NASDAQ", "Apple"),
    createTestTicker("0700.HK", "Tencent", { exchange: "HKEX" }),
    // Kept as PF adds it; the board shows its report as SAP.
    createTestTicker("SAP", "SAP", { exchange: "XETRA" }),
    createTestTicker("9988", "Alibaba", { exchange: "HKEX" }),
    createTestTicker("BHP:ASX", "BHP", { exchange: "" }),
    createTestTicker("2318.HK", "Ping An", { exchange: "" }),
    createTestTicker("BRK.B", "Berkshire", { exchange: "NYSE" }),
    createTestTicker("CRWV", "CoreWeave", { exchange: "" }),
    // A fund reports nothing: it is never offered, nor named as left out.
    createTestTicker("SPY", "SPDR S&P 500", { exchange: "ARCA" }),
  ];
  const reports = [
    report("AAPL", "2026-12-03", 3e12), report("0700:HKEX", "2026-12-01"), report("SAP", "2026-12-03", 2e11),
    report("BHP:ASX", "2026-12-08"), report("9988:HKEX", "2026-12-08"), report("2318:HKEX", "2026-12-09"), report("BRK.B", "2026-12-03", 1e12), report("CRWV", "2026-12-02"),
  ];
  const names = listAlertNames(records, reports);
  expect(names).toEqual([
    { name: "0700:HKEX", listing: null },
    { name: "CRWV", listing: { symbol: "CRWV", exchange: "US" } },
    { name: "AAPL", listing: { symbol: "AAPL", exchange: "NASDAQ" } },
    { name: "AAPL:NASDAQ", listing: { symbol: "AAPL", exchange: "NASDAQ" } },
    { name: "BRK.B", listing: { symbol: "BRK.B", exchange: "NYSE" } },
    { name: "SAP:XETRA", listing: null },
    { name: "9988:HKEX", listing: null },
    { name: "BHP:ASX", listing: null },
    { name: "2318:HKEX", listing: null },
  ]);
  const plan = planListAlerts(names, []);
  // AAPL's two rows are one listing, so one alert.
  expect(plan.add.map(({ name, symbol, exchange }) => `${name}=${symbol}:${exchange}`)).toEqual(["CRWV=CRWV:US", "AAPL=AAPL:NASDAQ", "BRK.B=BRK.B:NYSE"]);
  expect(listAlertsConfirm(plan)).toEqual({
    title: "Set 3 earnings alerts?",
    body: ["When results are out: CRWV, AAPL, BRK.B", "Not US listings: 0700:HKEX, SAP:XETRA, 9988:HKEX, BHP:ASX, 2318:HKEX"],
    confirmLabel: "Set 3 alerts",
  });
});

test("a US line over the counter is offered on OTC, as Add Event Alert takes it, not left out as abroad", () => {
  const names = listAlertNames([
    // An ADR's venue as its quote names it, and an OTC Markets tier's code.
    createTestTicker("TCEHY", "Tencent ADR", { exchange: "OTC MARKETS OTCPK" }),
    createTestTicker("NTDOY", "Nintendo ADR", { exchange: "PNK" }),
    createTestTicker("0700.HK", "Tencent", { exchange: "HKEX" }),
  ], [report("TCEHY", "2026-12-03"), report("NTDOY", "2026-12-04"), report("0700:HKEX", "2026-12-03")]);
  expect(names).toEqual([
    { name: "0700:HKEX", listing: null },
    { name: "TCEHY", listing: { symbol: "TCEHY", exchange: "OTC" } },
    { name: "NTDOY", listing: { symbol: "NTDOY", exchange: "OTC" } },
  ]);
  expect(listAlertsConfirm(planListAlerts(names, []))?.body).toEqual(["When results are out: TCEHY, NTDOY", "Not a US listing: 0700:HKEX"]);
});

test("a listing a results alert already follows is left out whatever venue the rule names, and a days-before alert is not one", () => {
  const paused = { ...results("META"), status: "paused" } satisfies EventAlertRule;
  const before = createResearchAlert("earnings_date", { "earnings_date:symbol": "NVDA", "earnings_date:when": "before", "earnings_date:leadDays": "3" });
  // ERN's own row form saves AAPL on US; the list keeps it on NASDAQ.
  const plan = planListAlerts(us("AAPL", "META", "NVDA", "MSFT"), [results("AAPL", "US"), paused, before, results("MSFT", "NASDAQ")]);
  expect(plan.add.map(({ name }) => name)).toEqual(["NVDA"]);
  expect(plan.already).toEqual(["AAPL", "META", "MSFT"]);
  expect(listAlertsConfirm(plan)?.body).toEqual(["When results are out: NVDA", "Already alerted: AAPL, META, MSFT"]);
});

test.each<{ saved: number; added: string[]; over: string[] }>([
  { saved: 36, added: ["A", "B", "C", "D"], over: [] },
  { saved: 37, added: ["A", "B", "C"], over: ["D"] },
  { saved: 39, added: ["A"], over: ["B", "C", "D"] },
  { saved: 40, added: [], over: ["A", "B", "C", "D"] },
])("with $saved event alerts saved, the limit of 40 leaves room for $added.length", ({ saved, added, over }) => {
  // An alerted name takes no room.
  const rules = [results("ALRT"), ...others(saved - 1)];
  const plan = planListAlerts(us("A", "ALRT", "B", "C", "D"), rules);
  expect(plan.add.map(({ name }) => name)).toEqual(added);
  expect(plan.overLimit).toEqual(over);
  if (added.length > 0) expect(listAlertsConfirm(plan)?.body.at(-1)).toBe(over.length ? `Past the 40 event alert limit: ${over.join(", ")}` : "Already alerted: ALRT");
  else {
    expect(listAlertsConfirm(plan)).toBeNull();
    expect(nothingToAddText(plan)).toBe("No earnings alerts to set. Already alerted: ALRT. Past the 40 event alert limit: A, B, C, D.");
  }
});

test("zh-CN list alert confirmations and empty summaries keep names and counts while English stays intact", () => {
  const previous = getLanguage();
  setLanguage("zh-CN");
  try {
    const names: ListAlertName[] = [
      ...us("AAPL", "MSFT"),
      { name: "0700:HKEX", listing: null },
    ];
    const plan = planListAlerts(names, []);
    expect(listAlertsConfirm(plan)).toEqual({
      title: "设置 2 个财报提醒？",
      body: ["财报公布时：AAPL, MSFT", "非美股上市标的：0700:HKEX"],
      confirmLabel: "设置 2 个提醒",
    });
    expect(listAlertsConfirm(planListAlerts([
      { name: "AAPL", listing: { symbol: "AAPL", exchange: "NASDAQ" } },
      { name: "0700:HKEX", listing: null },
    ], []))).toEqual({
      title: "设置 1 个财报提醒？",
      body: ["财报公布时：AAPL", "非美股上市标的：0700:HKEX"],
      confirmLabel: "设置提醒",
    });
    expect(nothingToAddText({
      add: [],
      already: ["AAPL", "MSFT"],
      abroad: ["0700:HKEX"],
      overLimit: ["TSLA"],
    })).toBe("没有可设置的财报提醒。已设置提醒：AAPL, MSFT；非美股上市标的：0700:HKEX；超过 40 个事件提醒上限：TSLA。");
    expect(nothingToAddText({ add: [], already: [], abroad: [], overLimit: [] })).toBe("该列表暂无待公布财报。");
    expect(listAlertsConfirm(planListAlerts(us("A", "B", "C", "D", "E", "F", "G", "H"), []))?.body[0])
      .toBe("财报公布时：A, B, C, D, E, F…另有 2 项");
  } finally {
    setLanguage(previous);
  }
});

let registries: PluginRegistry[] = [];
let pluginConfig: Map<string, unknown>;
let notified: AppNotificationRequest[];

beforeEach(() => {
  setSystemTime(new Date("2026-11-20T15:00:00Z"));
  resetEarningsCalendarPersistence();
  pluginConfig = new Map();
  notified = [];
});
afterEach(() => {
  for (const registry of registries) registry.destroy();
  registries = [];
  setSystemTime();
  resetEarningsCalendarPersistence();
});

async function startAlerts(saved: EventAlertRule[]) {
  const persistence = new AppPersistence(":memory:");
  const provider = createTestDataProvider({
    getEarningsCalendar: async (symbols) => symbols.map((symbol) => ({
      symbol, name: symbol, earningsDate: new Date("2026-12-03T21:00:00Z"), epsEstimate: 1, epsActual: null,
      revenueEstimate: null, revenueActual: null, surprise: null, timing: "AMC" as const,
    })),
    // D05, saved with no venue, is DBS on SGX.
    getQuote: async (symbol) => createTestQuote({ symbol, exchangeName: symbol === "D05" ? "SGX" : "NASDAQ", currency: symbol === "D05" ? "SGD" : "USD" }),
  });
  const registry = new PluginRegistry(provider, new TickerRepository(persistence.tickers), persistence, { runtime: "command" });
  registries.push(registry);
  const key = (pluginId: string, name: string) => `${pluginId}\0${name}`;
  registry.bindHost({
    getConfig: () => createDefaultConfig("/tmp/gloomberb-list-alerts-test"),
    getPluginConfigValue: <T,>(pluginId: string, name: string) => (pluginConfig.get(key(pluginId, name)) as T | undefined) ?? null,
    setPluginConfigValue: async (pluginId, name, value) => { pluginConfig.set(key(pluginId, name), value); },
    notify: (notification) => { notified.push(notification); },
  });
  const store = (rules: readonly EventAlertRule[]) => pluginConfig.set(key("alerts", EVENT_ALERTS_KEY), updateEventAlerts(null, () => [...rules]));
  store(saved);
  await registry.register(alertsPlugin);
  const stored = () => readEventAlertStores((name) => pluginConfig.get(key("alerts", name))).rules;
  return { writer: eventAlertWriter(registry)!, stored, store, registry };
}

const outcome = (results: readonly EventAlertAddResult[]) => results.map((result) => "error" in result ? result.error : result.rule.value);

test("a confirmed list saves through Add Event Alert's checks, planned again from the alerts as they are when confirmed", async () => {
  const { writer, stored, store } = await startAlerts([results("AAPL", "NASDAQ"), ...others(35)]);
  // The command's own checks, whatever a plan left out: AAPL is followed, D05 (no venue saved) is on SGX.
  expect(outcome(await writer.add([earningsResultsAlertValues("AAPL", "NASDAQ"), earningsResultsAlertValues("D05", "US")]))).toEqual([
    "This event is already followed.",
    "Earnings alerts follow US listings, such as CRWV or AAPL:NASDAQ. D05:SGX is not one.",
  ]);
  const names = us("AAPL", "MSFT", "NVDA", "AMZN", "TSLA");
  expect(planListAlerts(names, writer.read().rules).add.map(({ name }) => name)).toEqual(["MSFT", "NVDA", "AMZN", "TSLA"]);
  // While the confirm was open another device synced an alert: confirmed, the list leaves out the one past the limit.
  store([...stored(), ...others(1)]);
  expect(await saveListAlerts(names, writer)).toEqual({ body: "3 earnings alerts saved.", type: "success" });
  // Each the form's own rule, dated by the calendar, and none told apart in a toast of its own: the board says it once.
  expect(stored().filter((rule) => rule.kind === "earnings_date").map((rule) => [rule.value, rule.eventDate ?? null])).toEqual([
    [results("AAPL", "NASDAQ").value, null],
    [results("MSFT", "NASDAQ").value, "2026-12-03"],
    [results("NVDA", "NASDAQ").value, "2026-12-03"],
    [results("AMZN", "NASDAQ").value, "2026-12-03"],
  ]);
  expect(notified).toEqual([]);
  // The command holds the limit too, and a second confirm adds nothing, so its dialog stays open and says why.
  expect(outcome(await writer.add([earningsResultsAlertValues("TSLA", "NASDAQ")]))).toEqual(["Keep at most 40 event alerts."]);
  await expect(saveListAlerts(names, writer)).rejects.toThrow("No earnings alerts to set. Already alerted: AAPL, MSFT, NVDA, AMZN. Past the 40 event alert limit: TSLA.");
  await expect(saveListAlerts(names, null)).rejects.toThrow("Alerts are off.");
});

test("Add Event Alert saves a list's over-the-counter lines it was offered on OTC", async () => {
  const { writer, stored } = await startAlerts([]);
  const names = listAlertNames([createTestTicker("TCEHY", "Tencent ADR", { exchange: "OTC MARKETS OTCPK" })], [report("TCEHY", "2026-12-03")]);
  expect(await saveListAlerts(names, writer)).toEqual({ body: "1 earnings alert saved.", type: "success" });
  expect(stored().map((rule) => rule.value)).toEqual([results("TCEHY", "OTC").value]);
});

test("zh-CN list alerts localize saved counts and known refusals but keep writer text it does not know", async () => {
  const previous = getLanguage();
  setLanguage("zh-CN");
  try {
    const names = us("MSFT", "NVDA", "AMZN");
    const writer = {
      read: () => ({ rules: [], error: null }),
      add: async (): Promise<EventAlertAddResult[]> => [
        { rule: results("MSFT", "NASDAQ") },
        { error: "Keep at most 40 event alerts." },
        { error: "Writer refused for provider reasons." },
      ],
    };
    expect(await saveListAlerts(names, writer)).toEqual({
      body: "已保存 1 个财报提醒。未保存：NVDA：最多保留 40 个事件提醒；AMZN：Writer refused for provider reasons.",
      type: "info",
    });
    const successWriter = {
      read: () => ({ rules: [], error: null }),
      add: async (): Promise<EventAlertAddResult[]> => [{ rule: results("MSFT", "NASDAQ") }],
    };
    expect(await saveListAlerts(us("MSFT"), successWriter)).toEqual({
      body: "已保存 1 个财报提醒。",
      type: "success",
    });
    await expect(saveListAlerts(names, null)).rejects.toThrow("提醒功能已关闭。");
    await expect(saveListAlerts(us("MSFT"), {
      read: () => ({ rules: [], error: "Saved event alerts could not be read." }),
      add: async () => [],
    })).rejects.toThrow("无法读取已保存的事件提醒。");
    await expect(saveListAlerts(us("AAPL", "MSFT"), {
      read: () => ({ rules: [], error: null }),
      add: async () => [
        { error: "Custom upstream refusal" },
        { error: "Custom upstream refusal" },
      ],
    })).rejects.toThrow("未保存任何财报提醒。AAPL, MSFT：Custom upstream refusal。");
  } finally {
    setLanguage(previous);
  }
});

test("every refusal Add Event Alert gives a list reads in zh-CN as it is really worded", async () => {
  const { writer, store } = await startAlerts([results("AAPL", "NASDAQ"), ...others(37)]);
  const refused = async (symbol: string, exchange: string) => outcome(await writer.add([earningsResultsAlertValues(symbol, exchange)]))[0] as string;
  const refusals = [await refused("AAPL", "NASDAQ"), await refused("D05", "US")];
  store(others(40));
  refusals.push(await refused("TSLA", "NASDAQ"));
  pluginConfig.set(`alerts\0${EVENT_ALERTS_KEY}`, "{not json");
  refusals.push(writer.read().error!);
  expect(refusals).toEqual([
    "This event is already followed.",
    "Earnings alerts follow US listings, such as CRWV or AAPL:NASDAQ. D05:SGX is not one.",
    "Keep at most 40 event alerts.",
    "Saved event alerts could not be read.",
  ]);
  const previous = getLanguage();
  setLanguage("zh-CN");
  try {
    expect(refusals.map(localizedListAlertRefusal)).toEqual([
      "此事件已有提醒。",
      "财报提醒仅支持美股上市标的，例如 CRWV 或 AAPL:NASDAQ；D05:SGX 不在支持范围内。",
      "最多保留 40 个事件提醒。",
      "无法读取已保存的事件提醒。",
    ]);
    expect(localizedListAlertRefusal("Enter a symbol.")).toBe("Enter a symbol.");
  } finally {
    setLanguage(previous);
  }
});

test("each registry's Add Event Alert brings its own writer, which leaves with it and with nothing else", async () => {
  const first = await startAlerts([]);
  const second = await startAlerts([]);
  expect(second.writer).not.toBe(first.writer);
  first.registry.destroy();
  registries = registries.filter((registry) => registry !== first.registry);
  // The registry that went first takes only its own writer: the other's alerts still set a list's.
  expect(eventAlertWriter(first.registry)).toBeNull();
  expect(eventAlertWriter(second.registry)).toBe(second.writer);
  expect(await saveListAlerts(us("MSFT"), eventAlertWriter(second.registry))).toEqual({ body: "1 earnings alert saved.", type: "success" });
  second.registry.destroy();
  registries = [];
  expect(eventAlertWriter(second.registry)).toBeNull();
});

test("a report is named since the last visit only where nothing read says it may have been out by then", () => {
  // The earliest a report can have come out, from each kind of source: it must never land after the release.
  const out = (symbol: string, fields: Partial<EarningsReport>) => ({
    symbol, date: "2026-12-01", timing: "amc", timingSource: "calendar", reportedAt: null, dateStatus: "reported", epsActual: null, ...fields,
  }) as EarningsReport;
  const earliest = (reports: ReturnType<typeof reportedFromBoard>) => reports.map(({ symbol, earliestAt }) => (
    [symbol, Number.isFinite(earliestAt) ? new Date(earliestAt).toISOString() : "any time"]
  ));
  expect(earliest(reportedFromBoard([
    // Only the company's own announcement sets a time or a session. The calendar's session can be wrong, one read
    // from a results filing is the latest the release can sit in, one from past reports is expected. A results filing
    // can follow its release by a day: with its time or not, the start of the day before in New York.
    out("MRVL", { reportedAt: "2026-12-02T13:00:00Z" }),
    out("NTAP", { timingSource: "filing", reportedAt: "2026-12-01T21:05:15Z" }),
    out("DCI", { date: "2026-12-02", timing: "bmo", timingSource: "filing", reportedAt: "2026-12-01T22:39:27Z" }),
    // Filed on a Monday, or listed for one abroad: out as early as the Friday before.
    out("GIS", { date: "2026-12-07", timing: "bmo", timingSource: "filing", reportedAt: "2026-12-07T12:30:00Z" }),
    out("0005:HKEX", { date: "2026-12-07" }),
    out("BRK.B", { date: "2026-12-05", timing: null, timingSource: "company", announcedAt: "2026-12-05T13:00:00Z" }),
    // Out before the time the company announced, by its filing: the close it announced it for.
    out("ADBE", { timingSource: "company", announcedAt: "2026-12-01T21:05:00Z", reportedAt: "2026-12-01T21:02:00Z" }),
    // Filed before even the day before its own began: nothing says how early it came out.
    out("DOCU", { date: "2026-12-03", reportedAt: "2026-12-01T22:00:00Z" }),
    // Its day alone, whatever session it is listed for: it can have come out the evening before, so the day before's
    // start, in New York for a US listing and anywhere in the world for one abroad.
    out("MDB", { timingSource: "history" }),
    out("OKTA", { timingSource: null }),
    out("SNOW", { timing: "bmo", announcedAt: "2026-12-01T13:00:00Z" }),
    out("ORCL", { timingSource: "company" }),
    out("0700:HKEX", { timingSource: "company" }),
    // Not out: a projected date gone by.
    out("PATH", { dateStatus: "projected" }),
  ]))).toEqual([
    ["MRVL", "2026-11-30T05:00:00.000Z"],
    ["NTAP", "2026-11-30T05:00:00.000Z"],
    ["DCI", "2026-12-01T05:00:00.000Z"],
    ["GIS", "2026-12-04T05:00:00.000Z"],
    ["0005:HKEX", "2026-12-03T10:00:00.000Z"],
    ["BRK.B", "2026-12-05T13:00:00.000Z"],
    ["ADBE", "2026-12-01T21:00:00.000Z"],
    ["DOCU", "any time"],
    ["MDB", "2026-11-30T05:00:00.000Z"],
    ["OKTA", "2026-11-30T05:00:00.000Z"],
    ["SNOW", "2026-11-30T05:00:00.000Z"],
    ["ORCL", "2026-11-30T05:00:00.000Z"],
    ["0700:HKEX", "2026-11-29T10:00:00.000Z"],
  ]);
  // The per-ticker calendar carries a day, its session from no one it names, and the company's time where it gave one.
  const event = (symbol: string, date = "2026-12-01", releaseAt?: string) => ({
    symbol, earningsDate: new Date(`${date}T00:00:00Z`), timing: "AMC", dateStatus: "reported", epsActual: null, revenueActual: null, releaseAt,
  }) as unknown as EarningsEvent;
  expect(earliest(reportedFromCalendar([event("MDB"), event("XYZ.ZZ"), event("0700.HK"), event("BRK.B", "2026-12-05", "2026-12-05T13:00:00Z")]))).toEqual([
    ["MDB", "2026-11-30T05:00:00.000Z"],
    ["XYZ.ZZ", "2026-11-29T10:00:00.000Z"],
    ["0700.HK", "2026-11-29T10:00:00.000Z"],
    ["BRK.B", "2026-12-05T13:00:00.000Z"],
  ]);

  // The strip, back on 2 Dec 12:00Z and reading for 30 seconds. Symbols no other test reads: the list is the session's.
  const returnedAt = Date.parse("2026-12-02T12:00:00Z");
  const readBy = returnedAt + 30_000;
  const rows = ["QFIL", "QTWO", "QDCI", "QDAY", "9911:HKEX"].map((symbol) => ({ key: symbol, symbol }));
  // Every report that qualifies, past the three the strip shows.
  const named = (seen: string) => reportsSince(reportedEarningsSnapshot(), rows, Date.parse(seen), returnedAt, readBy, 9).map((report) => report.symbol);
  noteReportedEarnings([
    ...reportedFromBoard([
      // An after-close report by its 8-K: named for a visit before the day before it began in New York, not for one since.
      out("QFIL", { timingSource: "filing", reportedAt: "2026-12-01T21:05:15Z" }),
      out("QTWO", { timingSource: "company", announcedAt: "2026-12-01T21:05:00Z" }),
      out("QDCI", { date: "2026-12-02", timing: "bmo", timingSource: "filing", reportedAt: "2026-12-01T22:39:27Z" }),
      out("9911:HKEX", { date: "2026-12-02", timingSource: "company" }),
    ]),
    // Listed for 2 Dec before the open with its day alone: out as early as 1 Dec in New York.
    ...reportedFromCalendar([event("QDAY", "2026-12-02")]),
  ], returnedAt + 1_000);
  // A visit the evening of 1 Dec in New York, when a report listed for the 2nd may already have been out.
  expect(named("2026-12-01T23:00:00Z")).toEqual([]);
  expect(named("2026-12-01T17:00:00Z")).toEqual(["QTWO"]);
  expect(named("2026-12-01T04:00:00Z")).toEqual(["QTWO", "QDAY", "QDCI"]);
  expect(named("2026-11-30T09:00:00Z")).toEqual(["QTWO", "QDAY", "QDCI", "9911:HKEX"]);
  expect(named("2026-11-30T04:00:00Z")).toEqual(["QTWO", "QDAY", "QDCI", "9911:HKEX", "QFIL"]);
  // Other reads of the same reports, past the 30 seconds: each is as early as its earliest read says, under whichever
  // name and day. The company's time gives way to a read with only the day; a day abroad to the day before it.
  noteReportedEarnings(reportedFromCalendar([event("QTWO"), event("QDCI", "2026-12-02"), event("9911.HK")]), readBy + 60_000);
  expect(named("2026-12-01T17:00:00Z")).toEqual([]);
  expect(named("2026-12-01T04:00:00Z")).toEqual(["QDAY", "QDCI"]);
  expect(named("2026-11-30T04:00:00Z")).toEqual(["QDAY", "QDCI", "QFIL", "QTWO"]);
  expect(named("2026-11-29T09:00:00Z")).toEqual(["QDAY", "QDCI", "QFIL", "QTWO", "9911:HKEX"]);
  const everyRow = Date.parse("2026-11-29T09:00:00Z");
  // A report first read after the 30 seconds is no news of the return.
  noteReportedEarnings(reportedFromBoard([out("QLATE", {})]), readBy + 60_000);
  expect(reportsSince(reportedEarningsSnapshot(), [{ key: "QLATE", symbol: "QLATE" }], everyRow, returnedAt, readBy)).toEqual([]);
  // Once reads of a day have been dropped to keep the list small, a report within a day of it may have lost its earliest: not named.
  const forgetting = (forgottenThrough: string) => reportsSince(
    { ...reportedEarningsSnapshot(), forgottenThrough }, rows, everyRow, returnedAt, readBy, 9,
  ).map((report) => report.symbol);
  expect(forgetting("2026-11-29")).toEqual(["QDAY", "QDCI", "QFIL", "QTWO", "9911:HKEX"]);
  expect(forgetting("2026-11-30")).toEqual(["QDAY", "QDCI"]);
});

test("fallback multi-ticker board rows enrich averageMove, impliedMove, and marketCap from history and financials", async () => {
  const base = {
    ...report("MRVL", "2027-03-04", null),
    dateStatus: "projected" as const,
    averageMove: null,
    impliedMove: null,
  };
  const enriched = await withFallbackHistoryMoves(
    [base],
    async () => ({
      symbol: "MRVL",
      name: "Marvell Technology",
      asOf: "2026-12-06T00:00:00Z",
      fiscalAnchor: null,
      consensusBasis: null,
      reports: [
        { date: "2027-03-04", implied: { move: 0.11, method: "quote-mid", expiry: "2027-03-05" }, realized: null, marketCap: 136.5e9 } as any,
        { date: "2026-12-01", realized: { move: -0.10 } } as any,
        { date: "2026-08-28", realized: { move: 0.14 } } as any,
        { date: "2026-05-29", realized: { move: -0.12 } } as any,
        { date: "2026-03-05", realized: { move: 0.16 } } as any,
      ],
    }),
    "2026-12-06",
  );
  expect(enriched[0]?.averageMove).toBeCloseTo(0.13, 6);
  expect(enriched[0]?.impliedMove).toBeCloseTo(0.11, 6);
  expect(enriched[0]?.marketCap).toBe(136.5e9);

  // Reported or non-matching-date rows never borrow another future event's implied move.
  const reportedRow = {
    ...report("MRVL", "2026-12-01", null),
    dateStatus: "reported" as const,
    averageMove: null,
    impliedMove: null,
  };
  const mismatchedUpcoming = {
    ...report("MRVL", "2027-03-11", null),
    dateStatus: "projected" as const,
    averageMove: null,
    impliedMove: null,
  };
  const noBorrow = await withFallbackHistoryMoves(
    [reportedRow, mismatchedUpcoming],
    async () => ({
      symbol: "MRVL",
      name: "Marvell Technology",
      asOf: "2026-12-06T00:00:00Z",
      fiscalAnchor: null,
      consensusBasis: null,
      reports: [
        { date: "2027-03-04", implied: { move: 0.11, method: "quote-mid", expiry: "2027-03-05" }, realized: null, marketCap: 136.5e9 } as any,
        { date: "2026-12-01", realized: { move: -0.10 } } as any,
        { date: "2026-08-28", realized: { move: 0.14 } } as any,
        { date: "2026-05-29", realized: { move: -0.12 } } as any,
        { date: "2026-03-05", realized: { move: 0.16 } } as any,
      ],
    }),
    "2026-12-06",
  );
  expect(noBorrow[0]?.impliedMove).toBeNull();
  expect(noBorrow[0]?.averageMove).toBeCloseTo(0.13, 6);
  expect(noBorrow[1]?.impliedMove).toBeNull();

  // When quote lacks marketCap, withFallbackMarketCaps falls back to getTickerFinancials.
  const withoutCap = { ...base, marketCap: null };
  const capEnriched = await withFallbackMarketCaps([withoutCap], {
    getQuote: async () => ({ symbol: "LITE", price: 577.87, currency: "USD" } as any),
    getTickerFinancials: async () => ({
      quote: { symbol: "LITE", price: 577.87, currency: "USD" },
      fundamentals: { marketCap: 42e9, marketCapCurrency: "USD" },
    } as any),
    getExchangeRate: async () => 1,
  });
  expect(capEnriched[0]?.marketCap).toBe(42e9);
});

test("historyRows preserves non-USD revenueEstimateCurrency on US ADR upcoming rows", () => {
  const upcoming: EarningsEvent = {
    symbol: "SNY",
    name: "Sanofi",
    earningsDate: new Date("2027-01-28T13:30:00Z"),
    isDateEstimate: true,
    dateStatus: "projected",
    epsEstimate: 0.86,
    epsAnalysts: 2,
    epsActual: null,
    revenueEstimate: 13.08e9,
    revenueAnalysts: 6,
    revenueActual: null,
    surprise: null,
    timing: "BMO",
    estimateBasis: {
      epsEstimate: { source: "earningsTrend", sourceValue: 0.86, period: "0q", periodEndDate: "2026-12-31", currency: "USD", sourceCurrency: "USD" },
      revenueEstimate: { source: "earningsTrend", sourceValue: 13.08e9, period: "0q", periodEndDate: "2026-12-31", currency: "EUR", sourceCurrency: "EUR" },
    },
  };
  const rows = historyRows(null, "2026-12-06", upcoming);
  expect(rows[0]?.revenueEstimate).toBe(13.08e9);
  expect(rows[0]?.revenueEstimateCurrency).toBe("EUR");
});
