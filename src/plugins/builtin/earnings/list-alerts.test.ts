import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { AppPersistence } from "../../../data/app-persistence";
import { TickerRepository } from "../../../data/ticker-repository";
import { createTestDataProvider, createTestQuote } from "../../../test-support/data-provider";
import { createTestTicker } from "../../../test-support/ticker";
import { createDefaultConfig } from "../../../types/config";
import type { AppNotificationRequest } from "../../../types/plugin";
import { PluginRegistry } from "../../registry";
import { alertsPlugin } from "../alerts";
import { eventAlertWriter, type EventAlertAddResult } from "../alerts/event-alert-writer";
import { EVENT_ALERTS_KEY, readEventAlertStores, updateEventAlerts, type EventAlertRule } from "../alerts/events";
import { createResearchAlert, earningsResultsAlertValues } from "../alerts/research-builder";
import type { BoardReport } from "./board-model";
import { resetEarningsCalendarPersistence } from "./data/cache";
import { listAlertNames, listAlertsConfirm, nothingToAddText, planListAlerts, saveListAlerts, type ListAlertName } from "./list-alerts";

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

let registry: PluginRegistry | null = null;
let pluginConfig: Map<string, unknown>;
let notified: AppNotificationRequest[];

beforeEach(() => {
  setSystemTime(new Date("2026-11-20T15:00:00Z"));
  resetEarningsCalendarPersistence();
  pluginConfig = new Map();
  notified = [];
});
afterEach(() => {
  registry?.destroy();
  registry = null;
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
  registry = new PluginRegistry(provider, new TickerRepository(persistence.tickers), persistence, { runtime: "command" });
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
  return { writer: eventAlertWriter()!, stored, store };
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
