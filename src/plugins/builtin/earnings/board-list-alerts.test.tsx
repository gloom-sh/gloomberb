import { afterAll, afterEach, beforeAll, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { act, useCallback, useMemo, useState } from "react";
import { apiClient } from "../../../api-client";
import type { EarningsCalendarPayload, EarningsCalendarQuery, EarningsCalendarReport } from "../../../api-client/earnings";
import type { ConfirmModalOptions } from "../../../components/form-modal";
import { subscribeFormModalRequests } from "../../../components/form-modal/request";
import { PaneFooterBar, PaneFooterKeys, PaneFooterProvider, type CombinedPaneFooter } from "../../../components/layout/pane/footer";
import { createOpenTuiTestHarness, settleFrame } from "../../../renderers/opentui/test-utils";
import { appReducer, createInitialState, type AppAction, type AppState } from "../../../state/app/context";
import { createTestDataProvider } from "../../../test-support/data-provider";
import { createTestPaneConfig, TestPaneProvider } from "../../../test-support/pane";
import { createTestPluginRuntime } from "../../../test-support/plugin-runtime";
import { createTestTicker } from "../../../test-support/ticker";
import type { AppNotificationRequest } from "../../../types/plugin";
import { Box } from "../../../ui";
import { setSharedRegistryForTests } from "../../registry/shared";
import { provideEventAlertWriter, type EventAlertWriter } from "../alerts/event-alert-writer";
import type { EventAlertRule } from "../alerts/events";
import { createResearchAlert, earningsResultsAlertValues } from "../alerts/research-builder";
import { EarningsBoard } from "./board";
import { resetEarningsCloudCaches } from "./client";
import { resetEarningsCalendarPersistence } from "./data/cache";

const tui = createOpenTuiTestHarness();
const PANE = "earnings-calendar:test";
const MARKET: string[] = [];
const notified: AppNotificationRequest[] = [];
const provider = createTestDataProvider({ getEarningsCalendar: async () => [] });
const runtime = createTestPluginRuntime({
  getMarketData: () => provider,
  notify: (notification) => { notified.push(notification); },
});

const entry = (symbol: string, date: string, marketCap: number): EarningsCalendarReport => ({
  symbol, name: `${symbol} Inc.`, date, timing: "amc", timingSource: "filing", reportedAt: null, fiscalPeriod: "2026-09",
  marketCap, epsEstimate: 1, epsActual: null, epsAnalysts: null, revenueEstimate: null, revenueAnalysts: null,
  implied: null, realized: null, averageMove: null, averageReports: 0,
});
const REPORTS = [entry("NVDA", "2026-11-25", 4e12), entry("AAPL", "2026-12-03", 3e12), entry("MSFT", "2026-12-04", 3e12), entry("0700:HKEX", "2026-12-02", 6e11)];

const calendarRequests = spyOn(apiClient, "getCloudEarningsCalendar");
const historyRequests = spyOn(apiClient, "getCloudEarningsHistory");
const holdingsRequests = spyOn(apiClient, "getFundMembers").mockImplementation(async () => { throw new Error("Holdings are not served in this test."); });
let saved: EventAlertRule[] = [];
let batches: Array<ReadonlyArray<Record<string, string>>> = [];
const writer: EventAlertWriter = {
  read: () => ({ rules: saved, error: null }),
  add: async (batch) => {
    batches.push(batch);
    return batch.map((values) => ({ rule: createResearchAlert("earnings_date", values) }));
  },
};
let confirms: ConfirmModalOptions[] = [];
let unsubscribe = () => {};

beforeAll(() => {
  setSystemTime(new Date("2026-11-20T15:00:00Z"));
  setSharedRegistryForTests({ commands: new Map([["set-event-alert", {}]]), getCommandPluginId: () => "alerts" } as never);
});
afterAll(() => {
  setSystemTime();
  setSharedRegistryForTests(undefined);
  calendarRequests.mockRestore();
  historyRequests.mockRestore();
  holdingsRequests.mockRestore();
});
beforeEach(() => {
  resetEarningsCloudCaches();
  resetEarningsCalendarPersistence();
  calendarRequests.mockImplementation(async (query: EarningsCalendarQuery): Promise<EarningsCalendarPayload> => {
    const named = query.perDay === 0 ? new Set(query.symbols) : null;
    return {
      asOf: "2026-11-20T15:00:00Z", from: query.from, to: query.to,
      reports: REPORTS.filter((report) => report.date >= query.from && report.date <= query.to && (!named || named.has(report.symbol) || (report.symbol === "0700:HKEX" && named.has("0700.HK")))),
    };
  });
  historyRequests.mockImplementation(async (symbol) => ({ asOf: "2026-11-20T15:00:00Z", symbol, name: null, reports: [] }));
  provideEventAlertWriter(writer);
  saved = [createResearchAlert("earnings_date", earningsResultsAlertValues("MSFT", "US"))];
  batches = [];
  confirms = [];
  notified.length = 0;
  unsubscribe = subscribeFormModalRequests((request) => {
    if (request.kind !== "confirm") return false;
    confirms.push(request.confirm);
    return true;
  });
});
afterEach(() => {
  unsubscribe();
  provideEventAlertWriter(null);
});

let footer: CombinedPaneFooter;

function Board({ collection, scope, width, prepare }: { collection?: string; scope?: string; width: number; prepare?: (state: AppState) => void }) {
  // The board keeps its choices in pane state, as the app does: a Names choice made in the pane is `scope`.
  const [paneState, setPaneState] = useState<AppState["paneState"]>(() => (scope ? { [PANE]: { pluginState: { earnings: { scope } } } } : {}) as AppState["paneState"]);
  const base = useMemo(() => {
    const next = createInitialState(createTestPaneConfig("/tmp/gloomberb-ern-list-alerts", {
      paneId: "earnings-calendar", instanceId: PANE, settings: collection ? { collection } : {},
    }));
    next.focusedPaneId = PANE;
    next.tickers = new Map([
      ["NVDA", createTestTicker("NVDA", "NVIDIA", { portfolios: ["main"] })],
      ["AAPL", createTestTicker("AAPL", "Apple", { portfolios: ["main"] })],
      ["MSFT", createTestTicker("MSFT", "Microsoft", { portfolios: ["main"] })],
      ["0700.HK", createTestTicker("0700.HK", "Tencent", { exchange: "HKEX", portfolios: ["main"] })],
      // On the watchlist only, with no report to come.
      ["SPY", createTestTicker("SPY", "SPDR S&P 500", { exchange: "ARCA", watchlists: ["watchlist"] })],
    ]);
    prepare?.(next);
    return next;
  }, [collection, prepare]);
  const state = useMemo(() => ({ ...base, paneState }), [base, paneState]);
  const dispatch = useCallback((action: AppAction) => setPaneState((current) => appReducer({ ...base, paneState: current }, action).paneState), [base]);
  return (
    <TestPaneProvider state={state} dispatch={dispatch} paneId={PANE} pluginId="earnings" runtime={runtime}>
      <PaneFooterProvider>{(value) => {
        footer = value;
        return (
          <Box flexDirection="column" width={width} height={16}>
            <EarningsBoard focused scopedSymbols={MARKET} width={width} height={14} />
            <PaneFooterBar footer={value} focused width={width} />
            <PaneFooterKeys paneId={PANE} footer={value} focused />
          </Box>
        );
      }}</PaneFooterProvider>
    </TestPaneProvider>
  );
}

const listHint = () => footer.hints.find((hint) => hint.id === "list-alerts");

test("in a narrow pane the list's alerts are a key away, and the confirm names the count and every name left out", async () => {
  await act(async () => { await tui.render(<Board collection="portfolio:main" width={44} />, { width: 44, height: 16 }); });
  await settleFrame(tui.setup(), 30);
  expect(tui.frame()).toContain("AAPL");
  expect(listHint()?.disabled).toBe(false);
  // The row's own actions fill the footer first; the list's waits under More, and its key still answers.
  expect(tui.frame()).not.toContain("[s]et alerts");
  await tui.emitKeypress({ name: "s", sequence: "s" });
  expect(confirms.map(({ title, body, confirmLabel }) => ({ title, body, confirmLabel }))).toEqual([{
    title: "Set 2 earnings alerts?",
    body: ["When results are out: NVDA, AAPL", "Already alerted: MSFT", "Not a US listing: 0700:HKEX"],
    confirmLabel: "Set 2 alerts",
  }]);
  expect(batches).toEqual([]);

  // Confirmed after an alert on NVDA was added elsewhere: it reads the alerts again and sets AAPL's alone, saying so once.
  saved = [...saved, createResearchAlert("earnings_date", earningsResultsAlertValues("NVDA", "NASDAQ"))];
  await act(async () => { await confirms[0]!.onConfirm(); });
  expect(batches).toEqual([[earningsResultsAlertValues("AAPL", "NASDAQ")]]);
  expect(notified).toEqual([{ body: "1 earnings alert saved.", type: "success" }]);
});

test.each([
  ["the market", {}, "Names All"],
  ["a fund's holdings", { scope: "industry:SOXX" }, "Names SOXX"],
  ["a deleted list", { collection: "portfolio:gone" }, "This portfolio was deleted."],
  ["an empty list", { collection: "portfolio:main", prepare: (state: AppState) => { state.tickers = new Map(); } }, "No tickers in Main Portfolio."],
  ["the alerts plugin switched off", { collection: "portfolio:main", prepare: (state: AppState) => { state.config = { ...state.config, disabledPlugins: ["alerts"] }; } }, "AAPL"],
] as const)("no list alerts on %s", async (_label, props, shown) => {
  await act(async () => { await tui.render(<Board {...props} width={100} />, { width: 100, height: 16 }); });
  await settleFrame(tui.setup(), 30);
  expect(tui.frame()).toContain(shown);
  expect(listHint()).toBeUndefined();
});
