import { beforeEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { apiClient } from "../../api-client";
import type { CatalystEvent, CatalystResponse } from "../../api-client/catalysts";
import type { EarningsHistoryPayload } from "../../api-client/earnings";
import { ApiRequestError } from "../../api-client/errors";
import type { FundMembersPayload } from "../../api-client/members";
import { THEME_PERIODS } from "../../api-client/themes";
import { getLoadablePlugins } from "../../plugins/catalog";
import { buildEventRows, buildNextUp, nextCatalystOf, nextCatalystQuery } from "../../plugins/builtin/equities/research/event-model";
import { dividendYears, earningsChartCurrency, earningsQuarters } from "../../plugins/builtin/equities/research/event-charts";
import { QUARTER_TEXT_COLUMNS, loadEventSources, quarterTextRows, supplementEventEarnings } from "../../plugins/builtin/equities/research/event-sources";
import { loadCorporateActions } from "../../plugins/builtin/equities/research/client";
import { createProviderMiss } from "../../sources/provider-errors";
import { historyRows } from "../../plugins/builtin/equities/earnings/history-model";
import { earningsCalendarHeadless } from "../../plugins/builtin/equities/earnings/headless";
import { filedPeriodText, filingGapText } from "../../plugins/builtin/filings/thirteenf/report-notes";
import { resetThirteenFApiPersistence } from "../../plugins/builtin/filings/thirteenf/api";
import { loadBrowserRows, sliceLatestFilingsPage } from "../../plugins/builtin/filings/thirteenf/data";
import { buildBrowserRows } from "../../plugins/builtin/filings/thirteenf/model";
import type { ThirteenFFormSummary } from "../../plugins/builtin/filings/thirteenf/types";
import { onboardingCoachRows } from "../../components/onboarding/onboarding-frame";
import { getLanguage, setLanguage } from "../../i18n";
import { createDataTableCsv } from "../../components/data-table/export";
import { boardReport, type BoardRow } from "../../plugins/builtin/equities/earnings/board-model";
import { boardColumns, renderBoardCell } from "../../plugins/builtin/equities/earnings/board-table";
import { loadNoEarningsText } from "../../plugins/builtin/equities/earnings/no-earnings";
import { historyColumns, renderHistoryCell } from "../../plugins/builtin/equities/earnings/history-table";
import { fetchCatalysts } from "../../plugins/builtin/filings/catalysts/client";
import { catalystDateBasis } from "../../plugins/builtin/filings/catalysts/model";
import { centralBankRatesModule } from "../../plugins/builtin/macro/central-bank-rates";
import { countriesNotInCalendar } from "../../plugins/builtin/macro/econ/calendar-model";
import { resolveSparklineHistory } from "../../components/price-sparkline/model";
import { futuresCurveModule } from "../../plugins/builtin/commodities/futures-curve";
import { fxMatrixHeadless } from "../../plugins/builtin/markets/fx-matrix/headless";
import { membersHeadless } from "../../plugins/builtin/markets/members/headless";
import { alertsHeadless } from "../../plugins/builtin/app/alerts/headless";
import { cryptoBoardModule } from "../../plugins/builtin/crypto/crypto-board";
import { volatilityModule } from "../../plugins/builtin/macro/volatility";
import { chartComposerModule } from "../../plugins/builtin/equities/chart-composer";
import { creditBoardsModule } from "../../plugins/builtin/credit/credit-boards";
import { ivHistoryModule } from "../../plugins/builtin/derivatives/iv-history";
import { volSurfaceModule } from "../../plugins/builtin/derivatives/vol-surface";
import { earningsCallsHeadless } from "../../plugins/builtin/equities/earnings-calls/headless";
import { ipoCalendarPlugin } from "../../plugins/builtin/markets/ipo-calendar";
import { ratePathModule } from "../../plugins/builtin/macro/rate-path";
import { ratePathHeadless } from "../../plugins/builtin/macro/rate-path/headless";
import { ratePathDateRange, ratePathMixedDatesNotice } from "../../plugins/builtin/macro/rate-path/model";
import { assessPaneScreenshot, chartNodePlottedCount, shotExitCode } from "./screenshot-assessment";
import { chartEvidenceMismatchesFor } from "./screenshot-chart-evidence";
import { servedSeriesInterval } from "../../plugins/builtin/equities/chart-composer/semantic";
import { buildDesktopShotPayload } from "./screenshot-payload";
import { tickerNewsQuery } from "../../plugins/builtin/markets/news/ticker-news";
import { getLanguage, setLanguage } from "../../i18n";
import { findCollection } from "../../plugins/builtin/portfolio/portfolio-list/cli/render";
import { getCollectionEntries } from "../../plugins/builtin/portfolio/portfolio-list/settings";
import { portfolioListModule } from "../../plugins/builtin/portfolio/portfolio-list";
import { createTestTicker } from "../../test-support/ticker";
import { buildDomPaneReportFromRender } from "./dom";
import { CLI_EXIT_CODES } from "../exit-codes";
import { themesHeadless } from "../../plugins/builtin/markets/themes/headless";
import { marketMoversModule } from "../../plugins/builtin/markets/market-movers";
import { buildSessionMoverColumns, renderSessionMoverCell } from "../../plugins/builtin/markets/market-movers/session-table";
import { buildMarketMoverColumns, renderMarketMoverCell } from "../../plugins/builtin/markets/market-movers/table";
import { getTableWidth } from "../../components/ui/table-layout";
import type { MarketMoverRow } from "../../plugins/builtin/markets/market-movers/model";
import type { CloudSessionMoverItem } from "../../api-client/market-movers";
import { dataTableDisplayColumns } from "../../components/ui/data-table/display-columns";
import { paneSchemas } from "../../plugins/builtin/equities/chart-composer/headless-schema";
import { createDefaultConfig } from "../../types/config";
import { createTestCliContext } from "../../test-support/cli-context";
import { createTestDataProvider, createTestFinancials, createTestQuote } from "../../test-support/data-provider";
import type { CorporateActionsData } from "../../types/financials";
import type { HeadlessPaneDefinition, PaneDef, PaneTemplateDef } from "../../types/plugin";
import type { PerpBoardPayload, PerpBoardRow } from "../../api-client/perps";
import { perpsHeadless } from "../../plugins/builtin/crypto/perps/headless";
import type { MarketContext } from "../types";
import { buildPaneCatalogEntries, findFunctionCode, type PaneFunctionCatalog } from "./catalog";
import { createPaneCatalog } from "./discovery";
import { buildFunctionReport } from "./report";
import { reportFailure, runPaneFunction } from "./index";
import { serializeCliResult } from "../result";
import { renderReportCsv } from "../report-tables";
import { DEFAULT_CLI_OPTIONS, type CliGlobalOptions } from "../options";
import { setCliColorEnabledOverride, setCliPlainOverride } from "../../utils/cli-output";
import { buildCreateOptions, parsePaneFunctionArgs } from "./options";
import { deriveHeadlessFreshness } from "./freshness";
import { cotHeadless } from "../../plugins/builtin/commodities/cot/headless";
import type { CotBoardPayload, CotContractPayload } from "../../api-client/cot";
import { buildHeadlessFunctionReport, headlessReportTables, reportCoverage, reportGaps } from "./headless";
import { applyListingArgument, findPaneFunction, parsePaneFunctionArgsFor, resolvePaneFunction, UnknownPaneFunctionError, withRenamedTickers, withTickerList } from "./resolver";
import { appCommandPointer } from "../known-gaps";
import { createMovedSymbolsProvider } from "../../test-support/moved-symbols";
import type { CliListing } from "../listing-arg";
import { getHeadlessPaneDefinition } from "./capabilities";
import { tickerDetailModule } from "../../plugins/builtin/equities/ticker-detail";
import { catalystsModule } from "../../plugins/builtin/filings/catalysts";
import { earningsModule } from "../../plugins/builtin/equities/earnings";
import { researchModule } from "../../plugins/builtin/equities/research";
import { dividendYieldModule } from "../../plugins/builtin/equities/dividend-yield";
import { portfolioRiskHeadless } from "../../plugins/builtin/portfolio/analytics/risk-headless";
import { capabilityPluginState } from "./capabilities";
import { tickerNewsEmptyCopy } from "../../plugins/builtin/markets/news";
import { newsWireModule } from "../../plugins/builtin/markets/news/wire";
import { holdersHeadless } from "../../plugins/builtin/filings/holders/headless";
import { holdersModule } from "../../plugins/builtin/filings/holders";
import { optionsPositioningModule } from "../../plugins/builtin/derivatives/options-positioning";
import type { HkCcassStockPayload } from "../../api-client/hk-ccass";
import { shortStoryId, storyIdMatches } from "../../news/story-id";
import { storyPageExtras } from "../../plugins/builtin/markets/news/wire/news/story-evidence";
import type { SeriesSource } from "../series-search";
import { setReaderClockZone } from "../../utils/utc-time";
import { paneStateMarkers } from "../desktop-pane-shot-state";

// The expected times are UTC's: every test reads them there, whatever the host's zone.
beforeEach(() => setReaderClockZone("UTC"));

test("FXC converts amounts at unrounded rates and surfaces ARS official wholesale notice", async () => {
  const report = await fxMatrixHeadless.load({ argument: "2500000 EUR/USD", options: { currencies: "EUR,USD" } } as Parameters<typeof fxMatrixHeadless.load>[0], {
    marketData: createTestDataProvider({ getExchangeRate: async () => 1.0841284 }),
    signal: new AbortController().signal,
  } as Parameters<typeof fxMatrixHeadless.load>[1]);
  const row = report.rows.find(({ pair }) => pair === "EUR/USD")!;
  expect(row).toMatchObject({ rate: 1.0841284, converted: 2_710_321 });
  expect(fxMatrixHeadless.compact!(report).rows.find(({ pair }) => pair === "EUR/USD")).toMatchObject({ rate: 1.08413, converted: 2_710_321 });

  const arsReport = await fxMatrixHeadless.load({ argument: "5000 USD", options: { currencies: "USD,ARS" } } as Parameters<typeof fxMatrixHeadless.load>[0], {
    marketData: createTestDataProvider({ getExchangeRate: async (code) => (code === "ARS" ? 1 / 1622.292 : 1) }),
    signal: new AbortController().signal,
  } as Parameters<typeof fxMatrixHeadless.load>[1]);
  const arsRow = arsReport.rows.find(({ pair }) => pair === "USD/ARS")!;
  expect(arsRow.converted).toBeCloseTo(8_111_460, 2);
  expect(arsReport.metadata?.notices).toContain("ARS rate is the official wholesale rate.");
});

test("fn ALRT shows Cur column beside Symbol and surfaces ARS official wholesale notice", async () => {
  const saved = [
    { id: "a1", symbol: "GGAL:BYMA", exchange: "BYMA", condition: "above", targetPrice: 6000, status: "active", createdAt: 1, lastQuoteCurrency: "ARS", lastCheckedPrice: 4805 },
    { id: "a2", symbol: "GGALC:BYMA", exchange: "BYMA", condition: "above", targetPrice: 4.5, status: "active", createdAt: 2, lastQuoteCurrency: "USD", lastCheckedPrice: 3.7 },
    { id: "a3", symbol: "USDARS=X", condition: "above", targetPrice: 1650, status: "active", createdAt: 3, lastQuoteCurrency: "ARS", lastCheckedPrice: 1622.45 },
  ];
  const result = await alertsHeadless.load({ symbols: [], options: { tab: "prices" } } as Parameters<typeof alertsHeadless.load>[0], {
    config: { ...createDefaultConfig("/tmp/gloomberb-alrt-test"), pluginConfig: { alerts: { alerts: JSON.stringify(saved) } } },
    apiClient: {},
  } as unknown as Parameters<typeof alertsHeadless.load>[1]);
  const textKeys = (result.textColumns ?? []).map((col) => col.key);
  expect(textKeys.slice(0, 3)).toEqual(["status", "symbol", "currency"]);
  expect(result.rows.map((row) => [row.symbol, row.currency])).toEqual([
    ["GGAL:BYMA", "ARS"],
    ["GGALC:BYMA", "USD"],
    ["USDARS=X", "ARS"],
  ]);
  expect(result.notes).toContain("ARS rate is the official wholesale rate.");
});

const pane = (id: string): PaneDef => ({ id, name: id, component: () => null, defaultPosition: "right" });
const template = (prefix: string, paneId: string, headless: HeadlessPaneDefinition): PaneTemplateDef => ({
  id: `${paneId}-pane`, paneId, label: prefix, description: prefix, shortcut: { prefix, argPlaceholder: "", argKind: "ticker" }, headless,
});
const indices: HeadlessPaneDefinition<"bundle"> = {
  shape: "bundle", argument: { kind: "none" }, options: [], load: () => ({ sections: [] }),
};
const intraday: HeadlessPaneDefinition<"series"> = {
  shape: "series", ...paneSchemas["graph-intraday-price-pane"], load: () => ({ series: [] }),
};
const registry: PaneFunctionCatalog = {
  panes: new Map([["world-indices", pane("world-indices")], ["earnings-calls", pane("earnings-calls")], ["chart", pane("chart")], ["analytics", pane("analytics")]]),
  paneTemplates: new Map([
    ["world-indices-pane", template("WEI", "world-indices", indices)],
    ["earnings-calls-pane", template("CALLS", "earnings-calls", earningsCallsHeadless)],
    ["chart-pane", template("GIP", "chart", intraday)],
    ["analytics-pane", template("MARS", "analytics", portfolioRiskHeadless)],
  ]),
  destroy: () => {},
};
const context = { config: createDefaultConfig("/tmp/gloomberb-resolver-test") } as MarketContext;
const fn = (args: string[], tableSection = true) => resolvePaneFunction(
  registry, context, parsePaneFunctionArgs(args), { strictHeadlessOptions: true, tableSection },
);

test("fund events open with the latest payout year even for oldest-first payments", () => {
  const years = dividendYears([{ exDate: "2023-03-10", amount: 1 }, { exDate: "2026-03-10", amount: 2 }], "2026-12-01");
  expect(years[0]?.year).toBe(2026);
});

test("earnings label mixed EPS figures independently and preserve revenue without a matched statement", () => {
  const rows = buildEventRows({ symbol: "VEEV", splits: [], dividends: [], earnings: [
    { date: "2027-03-10", dateStatus: "projected", fiscalPeriod: "2027-01", epsEstimate: 2.31, epsAnalysts: 24, epsBasis: "adjusted", currency: "USD" },
    { date: "2026-12-03", dateType: "announcement", dateStatus: "reported", fiscalPeriod: "2026-10", epsActual: 1.79, epsEstimate: 1.68,
      epsBasis: "street", currency: "USD", reportedRevenue: { amount: 953_436_000, currency: "USD", source: "press-release", periodKind: "quarter", fiscalPeriod: "2026-10" } },
    { date: "2026-08-26", dateStatus: "reported", fiscalPeriod: "2026-07", epsActual: 2.05, epsEstimate: 2.01,
      epsBasis: "adjusted", epsActualSource: "press-release", currency: "USD" },
    { date: "2026-06-03", dateStatus: "reported", fiscalPeriod: "2026-04", epsActual: 1.59, epsEstimate: 1.55, currency: "USD" },
  ] }, null, null, "USD");
  const quarters = earningsQuarters(rows, "2026-12-04");
  expect(earningsChartCurrency(quarters)).toBe("USD");
  expect(earningsChartCurrency([{ ...quarters[0]!, epsCurrency: "MXN" }, ...quarters.slice(1)])).toBeUndefined();
  const report = quarterTextRows(quarters);
  expect(QUARTER_TEXT_COLUMNS.find((column) => column.key === "eps")?.header).toBe("EPS");
  expect(report).toMatchObject([
    { basis: "", estimateBasis: "adjusted" },
    { basis: "street", estimateBasis: "unknown", revenue: "953.44M USD" },
    { basis: "adjusted", estimateBasis: "adjusted" },
    { basis: "unknown", estimateBasis: "unknown" },
  ]);
});

test("filed EPS keeps the same quarter's Street estimate without inferring a surprise", () => {
  const today = "2027-01-02";
  const filed = { date: "2026-11-03", fiscalPeriod: "2026-09", epsActual: 2.09, epsActualSource: "filing",
    epsBasis: "company-adjusted", currency: "USD", dateStatus: "reported",
    streetEps: { actual: 1.84, estimate: 1.68, analysts: 13, actualBasis: "street" } } as const;
  const rows = buildEventRows({ symbol: "AMD", dividends: [], splits: [], earnings: [
    filed,
    { ...filed, date: "2026-08-04", fiscalPeriod: "2026-06", epsEstimate: 0, epsAnalysts: 4 },
    { ...filed, date: "2026-05-05", fiscalPeriod: "2026-03", epsBasis: "gaap", streetEps: { ...filed.streetEps, estimate: 0, analysts: null } },
    { ...filed, date: "2026-02-03", fiscalPeriod: "2025-12", streetEps: { ...filed.streetEps, estimate: null } },
  ] }, null, null, "USD");
  const quarters = earningsQuarters(rows, today);
  expect(quarters[0]).toMatchObject({ eps: 2.09, basis: "company-adjusted", estimate: 1.68, estimateBasis: "unknown" });
  expect(quarters[0]?.withoutConsensus).toBeUndefined();
  expect(quarters[0]?.surprisePercent).toBeUndefined();
  expect(quarters[0]?.surpriseNotMeaningful).toBeUndefined();
  expect(rows[0]).toMatchObject({ epsAnalysts: 13, streetEps: filed.streetEps });
  expect(rows[0]?.epsDifference).toBeUndefined();
  expect(rows[1]).toMatchObject({ epsEstimate: 0, epsAnalysts: 4 });
  expect(quarters[2]).toMatchObject({ estimate: 0, basis: "GAAP", estimateBasis: "unknown" });
  expect(quarters[3]?.withoutConsensus).toBe(true);

  const report = { ...filed, symbol: "AMD", name: null, timing: null, timingSource: null, reportedAt: null, marketCap: null,
    epsEstimate: null, epsAnalysts: null, revenueActual: null, revenueEstimate: null, revenueAnalysts: null, implied: null, realized: null };
  const [history] = historyRows({ symbol: "AMD", name: null, asOf: today, reports: [report] }, today, null);
  const board = boardReport({ ...report, averageMove: null, averageReports: 0 }, new Map());
  for (const row of [history, board]) {
    expect(row).toMatchObject({ epsActual: 2.09, epsBasis: "company-adjusted", epsEstimate: 1.68, epsAnalysts: 13, epsSurprise: null });
  }
});

test("reported quarters past the pending window show EPS unavailable instead of Pending", () => {
  setSystemTime(new Date("2026-12-09T12:00:00Z"));
  try {
    const rows = buildEventRows({ symbol: "F", splits: [], dividends: [], earnings: [
      { date: "2027-02-10", dateStatus: "projected", fiscalPeriod: "2026-12", time: "After Hours", epsEstimate: 0.35, epsAnalysts: 12, epsBasis: "adjusted", currency: "USD" },
      { date: "2026-12-08", dateStatus: "reported", fiscalPeriod: "2026-09", time: "After Hours", currency: "USD" },
      { date: "2026-02-10", dateStatus: "reported", fiscalPeriod: "2025-12", time: "After Hours", epsEstimate: 0.17, epsAnalysts: 7, currency: "USD" },
      { date: "2025-10-23", dateStatus: "reported", fiscalPeriod: "2025-09", time: "After Hours", currency: "USD" },
    ] }, null, {
      financialCurrency: "USD",
      quarterlyStatements: [{ date: "2025-12-31", totalRevenue: 45_890_000_000, currency: "USD" }],
    }, "USD");
    const byDate = new Map(rows.map((row) => [row.date, row]));
    expect(byDate.get("2027-02-10")).toMatchObject({ earningsState: "pending", detail: "projected, After Hours, 12 analysts" });
    expect(byDate.get("2026-12-08")).toMatchObject({ earningsState: "reported", detail: "pending, After Hours" });
    expect(byDate.get("2026-02-10")).toMatchObject({ earningsState: "reported", detail: "EPS unavailable, 7 analysts" });
    expect(byDate.get("2025-10-23")).toMatchObject({ earningsState: "reported", detail: "EPS unavailable" });

    const quarters = quarterTextRows(earningsQuarters(rows, "2026-12-09"));
    const qByDate = new Map(quarters.map((row) => [row.date, row]));
    expect(qByDate.get("2026-02-10")?.detail).toBe("EPS unavailable, 7 analysts");
    expect(qByDate.get("2025-10-23")?.detail).toBe("EPS unavailable");
    expect(qByDate.get("2026-12-08")?.detail).toBe("pending, After Hours");
    expect(qByDate.get("2027-02-10")?.detail).toBe("projected, After Hours, 12 analysts");
  } finally {
    setSystemTime();
  }
});

test("the earnings board CSV keeps analyst counts when translated headers take more room", () => {
  const report = boardReport({
    symbol: "AAPL", name: "Apple", date: "2027-03-10", dateStatus: "projected", fiscalPeriod: "2027-01", timing: "amc",
    timingSource: "history", reportedAt: null, marketCap: null, epsEstimate: 2.31, epsAnalysts: 24, epsActual: null,
    revenueEstimate: null, revenueAnalysts: null, revenueActual: null, implied: null, realized: null, averageMove: 0.03, averageReports: 8,
  }, new Map());
  const items: BoardRow[] = [{ kind: "report", key: report.key, report, showDay: true }];
  const csv = () => createDataTableCsv({
    columns: boardColumns(140, { kind: "upcoming" }), items, renderCell: (row, column) => renderBoardCell(row, column),
  });
  const language = getLanguage();
  try {
    setLanguage("en");
    const english = csv();
    expect(english).toContain(",ESTS,");
    expect(english).toContain(",24,");
    setLanguage("zh-CN");
    expect(csv()).toBe(english);
  } finally {
    setLanguage(language);
  }
});

test("ERN explains an ETF in the pane language and keeps the command-line hint in English", async () => {
  const provider = { getQuote: async () => createTestQuote({ symbol: "SPY", instrumentType: "ETF" }) };
  const language = getLanguage();
  try {
    setLanguage("zh-CN");
    expect(await loadNoEarningsText(provider, "SPY", "pane")).toBe("SPY 是 ETF，不发布财报。请试试 ERN AAPL。");
    expect(await loadNoEarningsText(provider, "SPY", "cli")).toBe("SPY is an ETF; ETFs have no earnings. Try `fn ERN AAPL`.");
  } finally {
    setLanguage(language);
  }
});

test("ERN, DES and EVT use the same upcoming EPS basis even when quarter revenue is already available", async () => {
  const ticker = "BASIS";
  const today = "2026-12-04";
  const next = "2027-03-10";
  const actions: CorporateActionsData = { providerId: "gloomberb-cloud", symbol: ticker, dividends: [], splits: [], earnings: [
    { date: next, dateStatus: "projected", fiscalPeriod: "2027-01", epsEstimate: 2.31, epsAnalysts: 24, currency: "USD" },
    { date: "2026-12-03", dateType: "announcement", dateStatus: "reported", fiscalPeriod: "2026-10", epsActual: 1.79,
      epsBasis: "street", currency: "USD", reportedRevenue: { amount: 953_436_000, currency: "USD", source: "press-release", periodKind: "quarter", fiscalPeriod: "2026-10" } },
  ] };
  const payload: EarningsHistoryPayload = { symbol: ticker, name: null, asOf: `${today}T16:00:00Z`, consensusBasis: "adjusted", reports: [
    { symbol: ticker, name: null, date: next, dateStatus: "projected", fiscalPeriod: "2027-01", timing: "amc", timingSource: "history",
      reportedAt: null, marketCap: null, epsEstimate: 2.31, epsAnalysts: 24, epsActual: null, revenueEstimate: null, revenueAnalysts: null,
      revenueActual: null, implied: null, realized: null },
  ] };
  const quote = createTestQuote({ symbol: ticker, listingExchangeName: "NYSE" });
  const provider = createTestDataProvider({ getQuote: async () => quote, getTickerFinancials: async () => createTestFinancials({ quote }),
    getCorporateActions: async () => actions, getEarningsCalendar: async () => [] });
  const market = { config: context.config, dataProvider: provider, store: { loadTicker: async () => null } } as unknown as MarketContext;
  const modules = [researchModule, earningsModule];
  const catalog: PaneFunctionCatalog = {
    panes: new Map(modules.flatMap((module) => module.panes ?? []).map((entry) => [entry.id, entry])),
    paneTemplates: new Map(modules.flatMap((module) => module.paneTemplates ?? []).map((entry) => [entry.id, entry])),
    destroy: () => {},
  };
  const history = spyOn(apiClient, "getCloudEarningsHistory").mockResolvedValue(payload);
  const catalysts = spyOn(apiClient, "getCloudCatalysts").mockRejectedValue(new ApiRequestError("Sign in required", 401));
  setSystemTime(new Date(payload.asOf));
  try {
    const sources = await loadEventSources(provider, ticker, today);
    expect(sources.actions?.earnings[1]?.reportedRevenue?.amount).toBe(953_436_000);
    expect(earningsQuarters(buildEventRows(sources.actions, null, sources.financials, "USD"), today)[0]).toMatchObject({ date: next, estimateBasis: "adjusted" });
    const otherEstimate = { ...actions, earnings: [{ ...actions.earnings[0]!, epsAnalysts: 25 }, actions.earnings[1]!] };
    expect(supplementEventEarnings(otherEstimate, payload, today, null).earnings[0]?.epsBasis).toBeUndefined();
    const rows = historyRows(payload, today, null);
    const basis = historyColumns(160, rows).find((column) => column.id === "basis")!;
    expect(renderHistoryCell(rows[0]!, basis)).toMatchObject({ text: "Adjusted", reportText: "–/adj" });
    const historyCsv = () => createDataTableCsv({
      columns: historyColumns(240, rows), items: rows, renderCell: (row, column) => renderHistoryCell(row, column),
    });
    const language = getLanguage();
    const original = historyCsv();
    try {
      setLanguage("zh-CN");
      expect(renderHistoryCell(rows[0]!, basis).text).not.toBe("–/adj");
      expect(historyCsv()).toBe(original);
    } finally {
      setLanguage(language);
    }
    for (const args of [["ERN", ticker], ["EVT", ticker]]) {
      const resolved = await resolvePaneFunction(catalog, market, parsePaneFunctionArgs(args), { command: "fn" });
      const report = await buildFunctionReport(resolved, market, ticker, catalog);
      const json = JSON.parse(JSON.stringify(report.data));
      expect(json.rows.find((row: { date: string }) => row.date === next)?.epsEstimateBasis, args[0]).toBe("adjusted");
      const csv = renderReportCsv(report.tables!, report.data.freshness).split("\n");
      const basisIndex = csv.find((line) => line.includes("Est basis"))!.split(",").indexOf("Est basis");
      expect(basisIndex).toBeGreaterThan(0);
      expect(csv.find((line) => line.startsWith(`${next},`))?.split(",")[basisIndex], args[0]).toBe("adjusted");
    }
    // A plan's refusal of the catalyst calendar leaves the figure out; any other failure is said.
    const events = await resolvePaneFunction(catalog, market, parsePaneFunctionArgs(["EVT", ticker]), { command: "fn" });
    const said = async (error: Error) => {
      catalysts.mockRejectedValue(error);
      return JSON.stringify((await buildFunctionReport(events, market, ticker, catalog)).data).includes("Catalysts unavailable");
    };
    expect(await said(new ApiRequestError("This research requires Gloom Pro.", 403, undefined, "pro_required"))).toBe(false);
    expect(await said(new ApiRequestError("Forbidden", 403))).toBe(true);
  } finally {
    history.mockRestore();
    catalysts.mockRestore();
    setSystemTime();
  }
});

test("catalyst date basis distinguishes the opening of applications from a comment deadline", () => {
  const event = { type: "tariff", source: "federal_register", effectiveDate: "2026-12-08", metadata: { effectiveDateMeaning: "Applications open" } } as CatalystEvent;
  expect(catalystDateBasis(event)).toBe("Applications open");
  expect(catalystDateBasis({ ...event, deadlineDate: "2027-01-19", metadata: { ...event.metadata, deadlineMeaning: "Public comment deadline" } })).toBe("Comments");
});

test.each([undefined, 400, 422])("next catalyst excludes collaborators when the server ignores or rejects sponsoredClinical (%s)", async (status) => {
  const ticker = "VEEV";
  const today = "2026-12-04";
  const event = (id: string, date: string, role: string) => ({
    id, revisionId: `${id}:1`, title: id, type: "clinical", status: "scheduled", deadlineDate: date, announcedDate: null,
    effectiveDate: null, observedAt: `${today}T16:00:00Z`, datePrecision: { deadline: "day" }, changes: [],
    sourceUrl: "https://clinicaltrials.gov/", confidence: 1, parties: [{ name: ticker, ticker, role },
      { name: "Other issuer", ticker: "OTHER", role: "lead sponsor" }],
  }) as CatalystEvent;
  const response = {
    events: [event("Collaborator only", "2026-12-08", "collaborator"), event("Issuer-sponsored trial", "2026-12-09", "lead sponsor")],
    total: 2, limit: 20, offset: 0, filters: { symbol: ticker, upcoming: true },
    facets: { types: [], agencies: [], countries: [], sectors: [], statuses: [] },
  } as CatalystResponse;
  const requested: Array<boolean | undefined> = [];
  const result = await fetchCatalysts(nextCatalystQuery(ticker), { async getCloudCatalysts(query) {
    requested.push(query?.sponsoredClinical);
    if (status && query?.sponsoredClinical) throw new ApiRequestError("Unknown query parameter", status);
    return response;
  } });
  expect(requested).toEqual(status ? [true, undefined] : [true]);
  expect(nextCatalystOf(result, today, ticker)).toEqual({ date: "2026-12-09", label: "Issuer-sponsored trial" });
  expect(nextCatalystOf({ ...result, events: result.events.slice(0, 1) }, today, ticker)).toBeNull();
});

test.each([
  { view: "afterhours", sessionDate: "2026-11-27", usable: true },
  { view: "afterhours", sessionDate: "2026-11-25", usable: false },
  { view: "afterhours", sessionDate: null, usable: false },
  { view: "premarket", sessionDate: "2026-11-27", usable: false },
] as const)("strict MOST $view on $sessionDate accepts blank RVOL: $usable", async ({ view, sessionDate, usable }) => {
  const movers = marketMoversModule.panes![0]!;
  const moverTemplate = marketMoversModule.paneTemplates![0]!;
  const catalog: PaneFunctionCatalog = {
    panes: new Map([[movers.id, movers]]),
    paneTemplates: new Map([[moverTemplate.id, moverTemplate]]),
    destroy: () => {},
  };
  const resolved = await resolvePaneFunction(catalog, context, parsePaneFunctionArgs(["MOST", "--list", view]), { command: "shot" });
  const columns = buildSessionMoverColumns(view, 100, { sessionDate });
  const items = ["AAPL", "MSFT", "NVDA"].map((symbol, index): CloudSessionMoverItem => ({
    rank: index + 1, symbol, name: symbol, exchange: "NASDAQ", currency: "USD",
    price: 102, referenceClose: 100, change: 2, changePercent: 2,
    volume: 240_000, relativeVolume: null, floatShares: 1_000_000, catalysts: [],
    gapPercent: null, open: null, vwap: null, vwapPercent: null, lastUpdated: Date.parse("2026-11-28T00:00:00Z"),
  }));
  const renderCell = (item: CloudSessionMoverItem, column: typeof columns[number]) => renderSessionMoverCell(item, column, false);
  const shown = dataTableDisplayColumns({ columns, items, renderCell, isSelected: () => false });
  expect(shown.some((column) => column.id === "relativeVolume")).toBe(!usable);
  expect(columns.some((column) => column.id === "relativeVolume")).toBe(true);
  const rows = items.map((item, rowIndex) => ({
    tableIndex: 0, rowIndex, selected: false,
    cells: shown.flatMap((column) => {
      const { text } = renderCell(item, column);
      return text ? [{ columnId: column.id, columnLabel: column.label, text }] : [];
    }),
  }));
  const shot = assessPaneScreenshot(resolved, {
    config: context.config, paneId: movers.id, widthCells: 100, heightCells: 24, widthPx: 800, heightPx: 480,
    tickers: [], financials: [], intradayHistories: [], optionsChains: {}, valuationSeries: [], statSeries: [], paneState: {},
  }, {
    visibleText: rows.flatMap((row) => row.cells.map((cell) => cell.text)).join(" "), rows,
    semanticUi: [], truncated: false, truncationReasons: [], loadingStateDetected: false,
    errorStateDetected: false, errorStateMarkers: [], emptyStateDetected: false, emptyStateMarkers: [],
  }, "", "most.png");
  expect(shot.usable).toBe(usable);
  expect(shot.unusableReason).toBe(usable ? null : "The RVOL column is blank in every row.");
});

test.each([
  ["verified and shown", "+20.00%", "+20.00%", "1.00", true],
  ["verified but missing", "+20.00%", "—", "1.00", false],
  ["verified but omitted", "+20.00%", null, "1.00", false],
  ["verified but wrong", "+20.00%", "+25.00%", "1.00", false],
  ["verified non-meaningful", "N/M", "N/M", "-1.00", true],
  ["not comparable", null, "—", "1.00", true],
  ["no consensus", null, "—", null, true],
] as const)("strict EVT quarter comparison: %s", async (_case, expected, surprise, estimate, usable) => {
  const catalog: PaneFunctionCatalog = {
    panes: new Map(researchModule.panes!.map((entry) => [entry.id, entry])),
    paneTemplates: new Map(researchModule.paneTemplates!.map((entry) => [entry.id, entry])),
    destroy: () => {},
  };
  const resolved = await resolvePaneFunction(catalog, context, parsePaneFunctionArgs(["EVT", "DWSN"]), { command: "shot" });
  const key = "earn:2026-02-13";
  const shot = assessPaneScreenshot(resolved, {
    config: context.config, paneId: resolved.instance.instanceId, widthCells: 80, heightCells: 24, widthPx: 720, heightPx: 480,
    tickers: [], financials: [], intradayHistories: [], optionsChains: [], valuationSeries: [], statSeries: [], paneState: {},
  }, {
    visibleText: `DWSN Q4 FY2025 1.20 ${estimate ?? "no consensus"} ${surprise ?? ""}`,
    rows: [{ tableIndex: 0, rowIndex: 0, key, selected: false, cells: [
      { columnId: "period", columnLabel: "QUARTER", text: "Q4 FY2025" },
      { columnId: "eps", columnLabel: "EPS", text: "1.20" },
      { columnId: "estimate", columnLabel: "EST", text: estimate ?? "—", ...(estimate == null ? { mayBeBlank: true } : {}) },
      ...(surprise == null ? [] : [{ columnId: "surprise", columnLabel: "SURPRISE", text: surprise, ...(expected == null ? { mayBeBlank: true as const } : {}) }]),
    ] }],
    semanticUi: [{ id: "comparisons", role: "earnings-quarter-comparisons", actions: [], metadata: { surprises: expected == null ? {} : { [key]: expected } } }],
    truncated: false, truncationReasons: [], loadingStateDetected: false,
    errorStateDetected: false, errorStateMarkers: [], emptyStateDetected: false, emptyStateMarkers: [],
  }, "DWSN", "evt.png");
  expect(shot.usable).toBe(usable);
  expect(shot.semanticMismatch).toBe(!usable);
});

test("THEM explains a partial basket without treating its published return as missing", async () => {
  const definition = themesHeadless;
  const asOf = "2026-12-02T15:00:00Z";
  const args = { rawArgument: "", argument: null, options: {}, symbols: [] };
  for (const covered of [7, 8]) {
    const aggregate = { value: 2, covered: 8, total: 8 };
    const result = await definition.load(args, {
      config: context.config, marketData: createTestDataProvider(), signal: new AbortController().signal,
      apiClient: { getCloudThemes: async () => ({ asOf, snapshotId: "fixture", stale: false, themes: [{
        id: "example", name: "Example", description: "Fixture", keywords: [], memberCount: 8, present: 8, stale: false,
        returns: { ...Object.fromEntries(THEME_PERIODS.map((period) => [period, aggregate])), changePercent: { ...aggregate, covered } },
        breadth: aggregate, best: null, worst: null,
      }] }) } as Parameters<typeof definition.load>[1]["apiClient"],
    });
    const loaded = { definition, args, result };
    expect(reportCoverage(loaded).complete).toBe(covered === 8);
    const gap = reportGaps(loaded, deriveHeadlessFreshness(definition, result, Date.parse(asOf)));
    if (covered === 7) expect(gap).toContain("7 of 8 members");
    else expect(gap).toBeNull();
  }
});

test("positioning reports date observations by the report, never by its ingestion", async () => {
  const asOf = "2026-11-24";
  const publishedAt = "2026-11-30T20:30:00.000Z";
  const observedAt = "2026-11-30T21:01:44.358Z";
  const contract: CotContractPayload & { observedAt: string } = {
    source: "CFTC", scope: "futures-only", reportFamily: "disaggregated", asOf, publishedAt, observedAt,
    fetchedAt: observedAt, generatedAt: "2026-12-03T12:00:00Z", status: "available", gaps: [], classes: [],
    contract: null, sourceUrl: null, openInterest: 200, positions: [], history: [{ reportDate: asOf, openInterest: 200, positions: [] }],
  };
  const result = await cotHeadless.load({ rawArgument: "ZC", argument: "ZC", options: { report: "disaggregated" }, symbols: [] }, {
    config: context.config, marketData: createTestDataProvider(), signal: new AbortController().signal,
    apiClient: { getCloudCotContract: async () => contract } as Parameters<typeof cotHeadless.load>[1]["apiClient"],
  });
  expect(deriveHeadlessFreshness(cotHeadless, result, Date.parse(contract.generatedAt))).toMatchObject({ asOf, publishedAt });
});

test("fn COT reads a CFTC market beside a weekly ICE one, with each one's cadence and only the server's releases", async () => {
  const rank = { value: 50, rank: 1, sampleCount: 1, windowStart: "2025-12-22", windowEnd: "2026-12-22", historyStart: null, historyEnd: null,
    completeWindow: false, min: null, max: null, mean: null };
  const position = (net: number, weeklyChange: number, previousReportDate: string) => ({ id: "managed-money" as const, label: "Managed Money",
    long: 500_000, short: 500_000 - net, spreading: 0, net, netPercentOfOpenInterest: 1, weeklyChange, previousReportDate, percentile1Y: rank, percentile3Y: rank });
  const market = (contractCode: string, marketName: string, reportDate: string, row: ReturnType<typeof position>) => ({ contractCode, marketName,
    exchangeCode: "X", commodityCode: "X", reportDate, openInterest: 1_000_000, position: row, status: "available" as const });
  const base = { scope: "futures-only" as const, reportFamily: "disaggregated" as const, generatedAt: "2026-12-30T12:00:00Z", fetchedAt: null,
    publishedAt: null, status: "available" as const, gaps: [], classes: [] };
  const board: CotBoardPayload = { ...base, source: "CFTC / ICE Futures Europe", asOf: "2026-12-22", traderClass: "managed-money", rows: [
    market("067651", "WTI-PHYSICAL - NEW YORK MERCANTILE EXCHANGE", "2026-12-21", position(9_680, 10_325, "2026-12-16")),
    market("ICE00B", "ICE Brent Crude Futures - ICE Futures Europe", "2026-12-22", position(146_805, 57_488, "2026-12-15")),
  ] };
  const week = (reportDate: string, publishedAt?: string) => ({ reportDate, ...publishedAt ? { publishedAt } : {}, openInterest: 1, positions: [] });
  const contract: CotContractPayload = { ...base, source: "CFTC", asOf: "2026-12-16", contract: null, sourceUrl: null, openInterest: 1, positions: [],
    history: [week("2026-12-08", "2026-12-11T20:30:00.000Z"), week("2026-12-14", "2026-12-16T20:30:00.000Z"), week("2026-12-16")] };
  const cot: HeadlessPaneDefinition<"bundle"> = { ...cotHeadless, load: (args, ctx) => cotHeadless.load(args, { ...ctx,
    apiClient: { getCloudCotBoard: async () => board, getCloudCotContract: async () => contract } as unknown as typeof ctx.apiClient }) };
  const catalog: PaneFunctionCatalog = { ...registry, panes: new Map([["cot", pane("cot")]]), paneTemplates: new Map([["cot-pane", template("COT", "cot", cot)]]) };
  const report = async (args: string[], market = "") => buildFunctionReport(
    await resolvePaneFunction(catalog, context, parsePaneFunctionArgs(args), { strictHeadlessOptions: true }), context, market);
  const exported = ({ tables, data }: Awaited<ReturnType<typeof report>>, section: number) => {
    const [header, ...rows] = renderReportCsv({ ...tables!, tables: [tables!.tables[section]!] }, data.freshness).split("\n")
      .filter((line) => line && !line.startsWith("#")).map((line) => line.split(","));
    return (name: string) => rows.map((row) => row[header!.indexOf(name)]);
  };

  const both = await report(["COT", "--report", "disaggregated"]);
  // The text says what the change is from; exports keep the column scripts read.
  expect(both.text).toContain("Chg");
  expect(both.text).not.toContain("1W");
  expect(both.text).toContain("twice-weekly and weekly reports");
  const boardColumn = exported(both, 0);
  expect(boardColumn("1W Δ")).toEqual(["10325", "57488"]);
  expect(boardColumn("interval")).toEqual(["twice weekly", "weekly"]);

  const history = exported(await report(["COT", "CL", "--report", "disaggregated"], "CL"), 1);
  // A report the server dates no release for has none, whatever its weekday.
  expect(history("Released")).toEqual(["", "2026-12-16T20:30:00.000Z", "2026-12-11T20:30:00.000Z"]);
  expect(history("interval")).toEqual(["twice weekly", "twice weekly", "weekly"]);
});

test("--section picks a report table, unless the function has a section option of its own", async () => {
  const board = await fn(["WEI", "--section", "Europe"]);
  expect(board.tableSection).toBe("Europe");
  expect(board.options).not.toHaveProperty("section");
  // CALLS reads --section as the transcript part, as before.
  const transcript = await fn(["CALLS", "NVDA", "--section", "q&a"]);
  expect(transcript.tableSection).toBeUndefined();
  expect(transcript.options.section).toBe("qa");
  await expect(fn(["CALLS", "NVDA", "--section", "bogus"])).rejects.toThrow("Invalid --section value");
  // Screenshots have no tables to pick from.
  await expect(fn(["WEI", "--section", "Europe"], false)).rejects.toThrow("WEI does not support --section");
});

test("fn PERP's board and comparison head Observed with the reader's zone over its times, and export the UTC instant", async () => {
  // Long % is counted in an hourly bucket the note names on the reader's clock, whatever the host's zone.
  const longShortRatio = { venue: "binance", definition: "accounts_all", definitionText: "All accounts", period: "1h", longShare: 0.6, shortShare: 0.4,
    ratio: 1.5, derived: false, bucketAt: "2026-12-04T20:00:00.000Z", observedAt: "2026-12-04T20:00:30.000Z", stale: false };
  const row = {
    marketId: "binance:BTCUSDT", venue: "binance", dex: "", symbol: "BTCUSDT", baseAsset: "BTC", displayName: "BTC-USDT", assetClass: "crypto",
    underlyingSymbol: null, underlyingCurrency: null, quoteCurrency: "USDT", marginCurrency: "USDT", contractType: "linear", priceMultiplier: 1,
    markPrice: 86_000, oraclePrice: 86_010, lastPrice: 86_000, previousDayPrice: 85_000, priceChange24h: 0.0118, premium: -0.0001, venuePremium: null,
    fundingRate: 0.0001, fundingIntervalHours: 8, fundingKind: "current", fundingRate8h: 0.0001, fundingApr: 0.1095, predictedFundingRate: null,
    predictedFundingIntervalHours: null, nextFundingAt: null, openInterestBase: 90_000, openInterestUsd: 7.7e9, volume24hUsd: 2e10, maxLeverage: 125,
    isolatedOnly: false, delisted: false, observedAt: "2026-12-04T20:00:00.000Z", sourceAsOf: "2026-12-04T20:00:00.000Z",
    sourceUrl: "https://www.binance.com/en/futures/BTCUSDT", confidence: "high", qualityFlags: [], stale: false, oiChange1h: null, oiChange24h: 0.02,
    oiUsdChange1h: null, oiUsdChange24h: null, underlying: null, underlyingPremium: null, closedMarketPremium: null, longShortRatio,
  } as unknown as PerpBoardRow;
  const payload: PerpBoardPayload = { status: "ok", asOf: "2026-12-04T20:00:30.000Z", rows: [row], total: 1, locked: 0, access: "pro" };
  const perps: HeadlessPaneDefinition = { ...perpsHeadless, load: (args, ctx) => perpsHeadless.load(args, { ...ctx,
    apiClient: { getCloudPerpsBoard: async () => payload, getCloudPerpsCompare: async () => payload } as unknown as typeof ctx.apiClient }) };
  const catalog: PaneFunctionCatalog = { ...registry, panes: new Map([["perps", pane("perps")]]),
    paneTemplates: new Map([["perps-pane", template("PRP", "perps", perps)]]) };
  setReaderClockZone("Asia/Singapore");
  // A host off UTC, where a time read without its zone moves by the host's offset (the note read "from 04 Dec 20:00 SGT").
  const hostZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  process.env.TZ = "America/Los_Angeles";
  try {
    for (const args of [["PRP"], ["PRP", "BTC", "--tab", "compare"]]) {
      const report = await buildFunctionReport(await resolvePaneFunction(catalog, context, parsePaneFunctionArgs(args), { strictHeadlessOptions: true }), context, "");
      // The text reads the observation on the reader's clock and its header says so (it said "Observed UTC" over SGT times).
      expect(report.text).toContain("Observed SGT");
      expect(report.text).not.toContain("Observed UTC");
      expect(report.text).toContain("05 Dec 04:00");
      expect(report.text).toContain("hourly account bucket from 05 Dec 04:00 SGT");
      // The export keeps the UTC header and the instant.
      const table = report.tables.tables[0]!;
      expect(table.rows[0]![table.columns.indexOf("Observed UTC")]).toBe("2026-12-04T20:00:00Z");
    }
  } finally {
    process.env.TZ = hostZone;
  }
});

test("--limit and --tail pick the report's rows of a function with no such option, and stay refused by shot", async () => {
  const contracts = Array.from({ length: 10 }, (_, index) => ({ contract: `CL${index}`, settle: 80 - index }));
  const curve: HeadlessPaneDefinition<"bundle"> = {
    shape: "bundle", argument: { kind: "none" }, options: [],
    load: () => ({ sections: [{ title: "Contracts", rows: contracts }, { title: "Terms", entries: [{ label: "Unit", value: "USD / barrel" }] }] }),
  };
  const catalog: PaneFunctionCatalog = { ...registry, panes: new Map([["curve", pane("curve")]]),
    paneTemplates: new Map([["curve-pane", template("CRV", "curve", curve)]]) };
  const withWindow = (args: string[], globals: { limit?: number; tail?: number }) => resolvePaneFunction(
    catalog, context, parsePaneFunctionArgs(args, globals), { strictHeadlessOptions: true, tableSection: true, rowWindow: true });
  const limited = await withWindow(["CRV"], { limit: 3 });
  expect(limited.rowWindow).toEqual({ limit: 3 });
  expect(limited.options).not.toHaveProperty("limit");
  const report = await buildFunctionReport(limited, context, "");
  expect(report.tables.tables[0]!.rows.map((row) => row[0])).toEqual(["CL0", "CL1", "CL2"]);
  expect(report.text).toContain("first 3 of 10 rows (--limit 3)");
  const tail = await buildFunctionReport(await withWindow(["CRV"], { tail: 2 }), context, "");
  expect(tail.tables.tables[0]!.rows.map((row) => row[0])).toEqual(["CL8", "CL9"]);
  // A capture draws the pane, which lists every row: it still refuses an option the pane does not draw.
  await expect(resolvePaneFunction(catalog, context, parsePaneFunctionArgs(["CRV"], { limit: 3 }), { strictHeadlessOptions: true, command: "shot" }))
    .rejects.toThrow("CRV does not support --limit");
});

test("a finished fn report keeps its styles and prints external values as text", async () => {
  const sample = "Sample\u001b[35m name\u0084";
  const curve: HeadlessPaneDefinition<"bundle"> = {
    shape: "bundle", argument: { kind: "none" }, options: [],
    load: () => ({ sections: [{ title: "Contracts", rows: [{ name: sample }] }, { title: "Terms", entries: [{ label: "Unit", value: sample }] }] }),
  };
  const printReport = async (format: CliGlobalOptions["format"]) => {
    const cli = createTestCliContext({ config: context.config, dataProvider: createTestDataProvider(),
      persistence: { close: () => {}, pluginState: { get: () => null } } }, { format });
    cli.context.plugins = [{ id: "sample-cli", name: "Sample CLI", version: "0.0.0", panes: [pane("curve")],
      paneTemplates: [template("SAMPLECLI", "curve", curve)] }];
    await runPaneFunction(["SAMPLECLI"], cli.context);
    const { result, options } = cli.printed[0]!;
    return serializeCliResult(result, cli.context.cliOptions, options);
  };
  setCliColorEnabledOverride(true);
  setCliPlainOverride(false);
  try {
    const text = await printReport("text");
    expect(text).toContain("\u001b[1;33mContracts\u001b[0m");
    expect(text).toContain("\u001b[1mName\u001b[0m");
    expect(text).toMatch(/\u001b\[90mUnit *\u001b\[0m +Sample\[35m name/);
    expect(text.match(/Sample\[35m name/g)).toHaveLength(2);
    expect(text).not.toMatch(/\u001b\[35m|\u0084/);

    const json = await printReport("json");
    expect(JSON.parse(json).data.sections[0].rows[0].name).toBe(sample);
    expect(await printReport("csv")).toContain(sample);
    expect(await printReport("ndjson")).toContain(JSON.stringify(sample));
  } finally {
    setCliColorEnabledOverride(null);
    setCliPlainOverride(null);
  }
});

test.each(["daily", "nport"] as const)("MEMB exports %s holding weights in percent in both JSON and CSV", async (basis) => {
  const fund: FundMembersPayload["fund"] = {
    ticker: basis === "daily" ? "SPY" : "BOTZ", name: "Example ETF", aliases: [], changes: "none", basis,
  };
  const weight = 0.09641;
  const asOf = "2026-06-30";
  const payload: FundMembersPayload = {
    fund, basis, asOf, fetchedAt: asOf, excludedDerivatives: 0, stale: false,
    quotesUnavailable: false, snapshotAsOf: asOf, fundDailyAsOf: asOf, quoteCap: 1,
    members: [{
      id: "NVDA", symbol: "NVDA", name: "Nvidia", sector: null, weight, shares: 100, holdingPrice: 100,
      marketValue: 10_000, price: 100, priceAsOf: asOf, changePercent: 1, dailyAsOf: asOf,
      return1WPercent: null, return1MPercent: null, returnYtdPercent: null, contribution: 0.09641, stale: false,
    }],
    aggregate: {
      sum: 0.09641, fundReturn: 0.09641, residual: 0, tolerancePp: 0.01, withinTolerance: true,
      covered: 1, total: 1, coveredWeight: weight, holdingsWeight: weight, fresh1D: 1,
    },
  };
  const funds = spyOn(apiClient, "getMemberFunds").mockResolvedValue({ funds: [{ ...fund, asOf }] });
  const members = spyOn(apiClient, "getFundMembers").mockResolvedValue(payload);
  const reverse = spyOn(apiClient, "getStockFunds").mockResolvedValue({
    symbol: "NVDA", coverage: { daily: 1, nport: 1 },
    funds: [{ ticker: fund.ticker, name: fund.name, basis, weight, shares: 100, marketValue: 10_000, holdingName: "Nvidia", asOf, filedOn: null }],
  });
  try {
    const catalog: PaneFunctionCatalog = { ...registry, panes: new Map([["members", pane("members")]]),
      paneTemplates: new Map([["members-pane", template("MEMB", "members", membersHeadless)]]) };
    const report = async (args: string[]) => buildFunctionReport(
      await resolvePaneFunction(catalog, context, parsePaneFunctionArgs(["MEMB", ...args]), { strictHeadlessOptions: true }), context, args[0]!);
    for (const [args, symbol] of [
      [[fund.ticker], "NVDA"], [[fund.ticker, "--tab", "movers"], "NVDA"], [["NVDA"], fund.ticker],
    ] as const) {
      const { data, tables } = await report([...args]);
      const json = serializeCliResult({ data }, { ...DEFAULT_CLI_OPTIONS, format: "json" });
      const [header, row] = renderReportCsv(tables).split("\n");
      const weightIndex = header!.split(",").indexOf("Weight %");
      expect(row!.split(",")[0]).toBe(symbol);
      const csvWeight = Number(row!.split(",")[weightIndex]);
      expect(csvWeight).toBe(9.641);
      expect(JSON.parse(json).data.rows[0].weight).toBe(csvWeight);
    }
  } finally {
    reverse.mockRestore();
    members.mockRestore();
    funds.mockRestore();
  }
});

test("a pair option reads the words after its flag, and a refused option is named as it was typed", async () => {
  const args = ["MARS", "book", "--view", "stress", "--fx-shift", "TRY", "-20,", "EUR", "5", "--asset-shift", "BTC-USD", "-30"];
  const parsed = parsePaneFunctionArgsFor(registry, args);
  expect(parsed.arg).toBe("book");
  const resolved = await resolvePaneFunction(registry, context, parsed, { strictHeadlessOptions: true });
  expect(resolved.options).toMatchObject({ view: "stress", "fx-shift": "TRY -20, EUR 5", "asset-shift": "BTC-USD -30" });
  // A decimal comma ends the value like any number: the next word is the argument.
  const decimal = parsePaneFunctionArgsFor(registry, ["MARS", "--fx-shift", "TRY", "-2,5", "book"]);
  expect([decimal.arg, decimal.options.fxShift]).toEqual(["book", "TRY -2,5"]);
  // A function without pair options reads the word after the value as its argument, as before.
  expect(parsePaneFunctionArgsFor(registry, ["WEI", "--fx-shift", "TRY", "-20"]).arg).toBe("-20");
  // A refused flag reads as typed, not as the parser keys it (--fxShift), and the supported ones read as people type them.
  const refused = await resolvePaneFunction(registry, context, parsePaneFunctionArgsFor(registry, ["WEI", "--fx-shift", "TRY"]), { strictHeadlessOptions: true })
    .catch((error: Error) => error.message);
  expect(refused).toBe("WEI does not support --fx-shift. It has no options.");
  await expect(fn(["MARS", "book", "--fx-shfit", "TRY"])).rejects.toThrow(
    "MARS does not support --fx-shfit. Did you mean --fx-shift? Supported options: --view, --since, --weights, --evidence, --equity-shift, --rate-shift, --vol-shift, --fx-shift, --asset-shift.",
  );
  await expect(resolvePaneFunction(registry, context, parsePaneFunctionArgsFor(registry, ["MARS", "--fx-shift", "USD", "10"]), { strictHeadlessOptions: true }))
    .rejects.toThrow("--fx-shift moves a currency against USD");
});

test("an option or argument a function refuses names the function code, never its template or pane id", async () => {
  const refused = await fn(["WEI", "--range", "1Y"], false).catch((error: Error) => error.message);
  expect(refused).toBe("WEI does not support --range. It has no options.");
  expect(refused).not.toContain("world-indices");
  const strict = await resolvePaneFunction(
    registry, context, { ...parsePaneFunctionArgs(["CALLS"]), requireBotSafe: true }, { strictHeadlessOptions: true },
  ).catch((error: Error) => error.message);
  expect(strict).toBe("CALLS requires exactly one ticker.");
});

test("a rendered view that takes only its declared options refuses any other, and opens on the tab asked for", async () => {
  // FUT's shape: --tab is read from pane state, which the workspace opens on, and from a setting that sizes a shot.
  const board: PaneDef = { ...pane("board"), reportOptionsOnly: true, reportOptions: [{ key: "tab", type: "enum", description: "Board",
    values: [{ value: "markets" }, { value: "inventories" }], settingKey: "workspaceTab", pluginState: { pluginId: "board-state", key: "board:tab" } }] };
  const catalog: PaneFunctionCatalog = {
    panes: new Map([["board", board]]),
    paneTemplates: new Map([["board-pane", { id: "board-pane", paneId: "board", label: "FUT", description: "FUT", shortcut: { prefix: "FUT", argPlaceholder: "" } }]]),
    destroy: () => {},
  };
  const open = (args: string[]) => resolvePaneFunction(catalog, context, parsePaneFunctionArgs(args));
  await expect(open(["FUT", "--bogus", "1"])).rejects.toThrow("FUT does not support --bogus. Supported options: --tab.");
  await expect(open(["FUT", "--tab", "curve"])).rejects.toThrow('Invalid --tab value "curve"');
  const inventories = await open(["FUT", "--tab", "inventories"]);
  expect(inventories.instance.settings).toEqual({ workspaceTab: "inventories" });
  expect(capabilityPluginState(inventories.capability, inventories.options)).toEqual({ "board-state": { "board:tab": "inventories" } });
});

test("fn refuses a flag a rendered view neither declares nor has a setting for, naming the option it is a slip from", async () => {
  // OMON's shape: declared options, one with an alias, and a settings dialog.
  const chain: PaneDef = { ...pane("chain"), reportOptions: [
    { key: "expiration", aliases: ["expiry"], type: "string", description: "Expiry", settingKey: "expiration" },
    { key: "strikes", aliases: ["delta"], type: "string", description: "Strikes" },
  ], settings: () => ({ title: "Chain", fields: [{ key: "chainRefreshMinutes", label: "Refresh", type: "select", options: [] }] }) };
  const catalog: PaneFunctionCatalog = {
    panes: new Map([["chain", chain]]),
    paneTemplates: new Map([["chain-pane", { id: "chain-pane", paneId: "chain", label: "OMON", description: "OMON", shortcut: { prefix: "OMON", argPlaceholder: "ticker", argKind: "ticker" } }]]),
    destroy: () => {},
  };
  const open = (args: string[]) => resolvePaneFunction(catalog, context, parsePaneFunctionArgs(args), { strictHeadlessOptions: true, strictRenderedOptions: true });
  await expect(open(["OMON", "FXY", "--foo", "bar"])).rejects
    .toThrow("OMON does not support --foo. Supported options: --expiration, --strikes. Pane state can be set with --state.<key> value.");
  await expect(open(["OMON", "FXY", "--expirtion", "2026-12-18"])).rejects.toThrow("OMON does not support --expirtion. Did you mean --expiration?");
  // The alias reads as the option; typed beside it, it is the same option given twice.
  expect((await open(["OMON", "FXY", "--expiry", "2026-12-18"])).instance.settings).toMatchObject({ expiration: "2026-12-18" });
  await expect(open(["OMON", "FXY", "--expiry", "2026-12-18", "--expiration", "2027-01-15"])).rejects.toThrow("--expiry is --expiration; give one of them.");
  // Its own settings and raw pane state stay flags it takes; a capture still takes any pane setting.
  expect((await open(["OMON", "FXY", "--chainRefreshMinutes", "5", "--state.view", "puts"])).instance.settings).toMatchObject({ chainRefreshMinutes: 5 });
  expect((await resolvePaneFunction(catalog, context, parsePaneFunctionArgs(["OMON", "FXY", "--foo", "bar"]), { command: "shot" })).instance.settings)
    .toMatchObject({ foo: "bar" });
});

test("a bar size under a minute points at GIP's 1-minute bars for the ticker asked about", async () => {
  const pointer = "No second or tick bars; 1-minute bars: fn GIP RMS.AX; trades exist for US listings only.";
  for (const value of ["1s", "30s", "tick", "500ms"]) {
    await expect(fn(["GIP", "RMS.AX", "--chartResolution", value])).rejects
      .toThrow(`Invalid --chart-resolution value "${value}". ${pointer} Use one of: auto, 1m, 5m, 15m, 1h.`);
  }
  await expect(fn(["GIP", "RMS.AX", "--resolution", "1s"])).rejects.toThrow(pointer);
  // Another interval it does not serve is only refused.
  await expect(fn(["GIP", "RMS.AX", "--chartResolution", "2m"])).rejects
    .toThrow('Invalid --chart-resolution value "2m". Use one of: auto, 1m, 5m, 15m, 1h.');
});

test("a name that opens nothing lists the closest functions and where to search, never an alphabetical list", async () => {
  const surface: PaneTemplateDef = {
    ...template("OVDV", "vol-surface", indices),
    label: "Volatility Surface",
    description: "Implied volatility surface and smiles.",
  };
  const withSurface: PaneFunctionCatalog = {
    ...registry,
    panes: new Map([...registry.panes, ["vol-surface", pane("vol-surface")]]),
    paneTemplates: new Map([...registry.paneTemplates, ["vol-surface-pane", surface]]),
  };
  const unknown = (name: string) => resolvePaneFunction(withSurface, context, parsePaneFunctionArgs([name, "SPY"]))
    .then(() => null, (error: unknown) => error as UnknownPaneFunctionError);

  const close = await unknown("volsurf");
  expect(close).toBeInstanceOf(UnknownPaneFunctionError);
  expect(close?.message).toBe('Unknown function or pane "volsurf".');
  expect(close?.details).toBe("Closest matches:\n  OVDV  Volatility Surface\nSearch the catalog: gloom catalog volsurf");
  // Near no code and found by no search: said plainly, with the whole catalog to look in.
  expect((await unknown("zzqxvb"))?.details).toBe("No function code is close to zzqxvb. List every function: gloom catalog");
  // A word that names data no function is near points at the series the catalog finds for it.
  const nikkei = { series: [
    { id: "nkd", name: "Nikkei 225 (USD)", unit: "points", frequency: "daily", expression: "FUT:NKD", tags: ["nikkei"] },
    { id: "niy", name: "Nikkei 225 (Yen)", unit: "points", frequency: "daily", expression: "FUT:NIY", tags: ["nikkei"] },
  ] } as unknown as SeriesSource;
  const named = await resolvePaneFunction(withSurface, context, parsePaneFunctionArgs(["nikkei"]), { seriesSources: [nikkei] })
    .then(() => null, (error: unknown) => error as UnknownPaneFunctionError);
  expect(named?.details).toBe("Series the catalog finds:\n  FUT:NKD  Nikkei 225 (USD)\n  FUT:NIY  Nikkei 225 (Yen)\n"
    + "Chart one: gloom fn G FUT:NKD\nSearch the catalog: gloom catalog nikkei");
});

test("a code one slip from a function's (swapped, missing or extra letter) names it and the command that runs it", async () => {
  const dcf: PaneTemplateDef = { ...template("RDCF", "reverse-dcf", indices), label: "Reverse DCF" };
  const withDcf: PaneFunctionCatalog = {
    ...registry,
    panes: new Map([...registry.panes, ["reverse-dcf", pane("reverse-dcf")]]),
    paneTemplates: new Map([...registry.paneTemplates, ["reverse-dcf-pane", dcf]]),
  };
  const unknown = (args: string[]) => resolvePaneFunction(withDcf, context, parsePaneFunctionArgs(args))
    .then(() => null, (error: unknown) => error as UnknownPaneFunctionError);
  for (const typed of ["RCDF", "rdc", "RDCFF"]) {
    const error = await unknown([typed, "PLTR"]);
    expect(error?.message).toBe(`Unknown function or pane "${typed}". Did you mean RDCF (Reverse DCF)?`);
    expect(error?.details).toBe("Run: gloom fn RDCF PLTR");
  }
  // Two letters off, or a name too short to tell, is no suggestion.
  expect((await unknown(["RDXX", "PLTR"]))?.message).toBe('Unknown function or pane "RDXX".');
  expect((await unknown(["WE", "PLTR"]))?.message).toBe('Unknown function or pane "WE".');
});

test("a bank figure typed as a function (NIM, one slip from NI) is pointed at the Bank section and EQS, not at NI", async () => {
  const news: PaneTemplateDef = { ...template("NI", "topic-news", indices), label: "Topic News" };
  const withNews: PaneFunctionCatalog = {
    ...registry,
    panes: new Map([...registry.panes, ["topic-news", pane("topic-news")]]),
    paneTemplates: new Map([...registry.paneTemplates, ["topic-news-pane", news]]),
  };
  for (const name of ["NIM", "deposits", "CRE"]) {
    const error = await resolvePaneFunction(withNews, context, parsePaneFunctionArgs([name, "jpm"])).then(() => null, (failure: unknown) => failure as UnknownPaneFunctionError);
    expect(error?.message, name).toBe(`${name} is not a function: a bank's figures are in the Bank section of fundamentals.`);
    expect(error?.details.split("\n"), name).toEqual([
      "Deposits, uninsured share, CRE / capital and the lead bank: gloom fundamentals JPM",
      "Net interest margin (Pro): gloom fn EQS --metric kpiNimPercent --definition "
        + `'{"version":1,"currency":null,"criteria":[{"field":"symbol","op":"in","value":["JPM"]}],"sort":{"field":"symbol","direction":"asc"}}'`,
    ]);
  }
  expect((await resolvePaneFunction(withNews, context, parsePaneFunctionArgs(["NIX", "JPM"])).catch((failure: Error) => failure))?.message)
    .toBe('Unknown function or pane "NIX". Did you mean NI (Topic News)?');
});

test("an app command's code (MCP, one slip from CMP) says where the app opens it and where its setup is, not CMP", async () => {
  const compare: PaneTemplateDef = { ...template("CMP", "comparison", indices), label: "Comparison Chart" };
  const withCompare: PaneFunctionCatalog = {
    ...registry,
    panes: new Map([...registry.panes, ["comparison", pane("comparison")]]),
    paneTemplates: new Map([...registry.paneTemplates, ["comparison-pane", compare]]),
  };
  const error = await resolvePaneFunction(withCompare, context, parsePaneFunctionArgs(["mcp"]), { command: "shot" })
    .then(() => null, (failure: unknown) => failure as UnknownPaneFunctionError);
  expect(error?.message).toBe("MCP opens Connect an AI assistant (MCP) in the app; it is not a function the command line runs.");
  expect(error?.details.split("\n")).toEqual(["Open it: run gloom and type MCP in the command bar (Ctrl+P).",
    "Read its setup and the command for each client: gloom fn DOCS MCP"]);
  expect(appCommandPointer("MCP")).toContain("gloom fn DOCS MCP");
  expect((await resolvePaneFunction(withCompare, context, parsePaneFunctionArgs(["CPM", "NVDA"])).catch((failure: Error) => failure))?.message)
    .toBe('Unknown function or pane "CPM". Did you mean CMP (Comparison Chart)?');
});

test("shot hands CDX, SOVR (or its alias WCDS) and IPO their argument as the params their pane opens on, never as a ticker", async () => {
  const templates = [...creditBoardsModule.paneTemplates ?? [], ...ipoCalendarPlugin.paneTemplates ?? []];
  const boards: PaneFunctionCatalog = {
    panes: new Map(["fixed-income", "ipo-calendar"].map((id) => [id, pane(id)])),
    paneTemplates: new Map(templates.map((entry) => [entry.id, entry])),
    destroy: () => {},
  };
  const shot = async (target: string, arg: string) => {
    const resolved = await resolvePaneFunction(boards, context, parsePaneFunctionArgs([target, arg]), { command: "shot" });
    return { params: resolved.instance.params, binding: resolved.instance.binding };
  };
  expect(await shot("CDX", "HY")).toEqual({ params: expect.objectContaining({ tab: "credit", view: "index", index: "HY" }), binding: { kind: "none" } });
  // WCDS is SOVR's alias, and the country keeps the spelling it was typed in.
  expect(await shot("WCDS", "Ivory Coast")).toEqual({ params: expect.objectContaining({ tab: "credit", view: "sovereign", country: "Ivory Coast" }), binding: { kind: "none" } });
  expect(await shot("IPO", "pending")).toEqual({ params: expect.objectContaining({ search: "pending" }), binding: { kind: "none" } });
});

/** `fn news-story-pane 2ef88dae-…` said "Not a ticker: 2EF88DAE-…": the story pane's argument is a story id, as `news` prints it. */
test("the story pane opens on the story id typed, whole or short, never read as a ticker", async () => {
  const stories: PaneFunctionCatalog = {
    panes: new Map((newsWireModule.panes ?? []).map((entry) => [entry.id, entry])),
    paneTemplates: new Map((newsWireModule.paneTemplates ?? []).map((entry) => [entry.id, entry])),
    destroy: () => {},
  };
  const open = async (id: string) => (await resolvePaneFunction(stories, context, parsePaneFunctionArgs(["news-story-pane", id]), { command: "shot" })).instance;
  const id = "6067684e-2e13-41c5-a7cf-5052b3cefc07";
  expect(await open(id)).toMatchObject({ params: { articleId: id }, binding: { kind: "none" } });
  // The short id `news` prints opens the story it starts.
  expect(shortStoryId(id)).toBe("6067684e");
  expect(await open("6067684e")).toMatchObject({ params: { articleId: "6067684e" }, binding: { kind: "none" } });
  expect(storyIdMatches(id, "6067684E")).toBe(true);
  expect(storyIdMatches(id, "6067684")).toBe(false);
  // An id from another source is printed and matched whole.
  expect(shortStoryId("rss:abc123")).toBe("rss:abc123");
  expect(storyIdMatches("rss:abc123", "rss:abc")).toBe(false);
  // Opened by id the pane is titled Story, not with the headline a list titles it with: `fn story 6067684e --plain`
  // printed neither the headline nor where the story is published, which only the title bar and the footer held.
  const story = { title: "Google Plans $17 Billion Investment in New Georgia Data Center", url: "https://example.com/google-georgia" };
  expect(storyPageExtras(story, (await open(id)).title)).toEqual({ headline: true, link: "URL: https://example.com/google-georgia" });
  expect(storyPageExtras({ ...story, url: " " }, ` ${story.title} `)).toEqual({ headline: false, link: null });
});

test("an implied-vol word that is no code (IVOL, OVOL, IV) names HIVG and OVDV and runs each on the argument", async () => {
  const modules = [ivHistoryModule, volSurfaceModule];
  const vol: PaneFunctionCatalog = {
    panes: new Map(modules.flatMap((module) => module.panes ?? []).map((entry) => [entry.id, entry])),
    paneTemplates: new Map(modules.flatMap((module) => module.paneTemplates ?? []).map((entry) => [entry.id, entry])),
    destroy: () => {},
  };
  const unknown = (args: string[]) => resolvePaneFunction(vol, context, parsePaneFunctionArgs(args))
    .then(() => null, (error: unknown) => error as UnknownPaneFunctionError);
  for (const word of ["IVOL", "ovol", "IV"]) {
    const error = await unknown([word, "SPY"]);
    expect(error?.message).toBe(`Unknown function or pane "${word}". Did you mean HIVG (Implied Volatility History) or OVDV (Volatility Surface)?`);
    expect(error?.details.split("\n").slice(0, 2)).toEqual(["Run: gloom fn HIVG SPY", "     gloom fn OVDV SPY"]);
  }
  // With no argument, the one each takes.
  expect((await unknown(["IVOL"]))?.details).toBe("Run: gloom fn HIVG <ticker>\n     gloom fn OVDV <ticker>");
});

test("VX and vix futures open CTM VIX, and VVIX, a keyword of VIX's, says it opened VIX", async () => {
  const modules = [futuresCurveModule, volatilityModule];
  const vol: PaneFunctionCatalog = {
    panes: new Map(modules.flatMap((module) => module.panes ?? []).map((entry) => [entry.id, entry])),
    paneTemplates: new Map(modules.flatMap((module) => module.paneTemplates ?? []).map((entry) => [entry.id, entry])),
    destroy: () => {},
  };
  for (const word of ["VX", "vx", "vix futures"]) {
    const parsed = parsePaneFunctionArgsFor(vol, [word]);
    expect(parsed).toMatchObject({ target: "CTM", arg: "VIX", listingNotes: [`${word} opened CTM VIX, Futures Curve.`] });
    expect((await resolvePaneFunction(vol, context, parsed)).token).toBe("CTM");
  }
  // A root typed after it is kept.
  expect(parsePaneFunctionArgsFor(vol, ["VX", "CL"])).toMatchObject({ target: "CTM", arg: "CL" });
  expect(parsePaneFunctionArgsFor(vol, ["VVIX"])).toMatchObject({ target: "VVIX", listingNotes: ["VVIX opened VIX, VIX Curve."] });
  expect((await resolvePaneFunction(vol, context, parsePaneFunctionArgsFor(vol, ["VVIX"]))).token).toBe("VIX");
  // A function's own code or name says nothing.
  for (const word of ["VIX", "CTM", "VOLS", "Futures Curve"]) expect(parsePaneFunctionArgsFor(vol, [word]).listingNotes).toBeUndefined();
});

test("TVL and stablecoins open CRYP on those lists though both are also its keywords", () => {
  const crypto: PaneFunctionCatalog = {
    panes: new Map(cryptoBoardModule.panes!.map((entry) => [entry.id, entry])),
    paneTemplates: new Map(cryptoBoardModule.paneTemplates!.map((entry) => [entry.id, entry])),
    destroy: () => {},
  };
  expect(parsePaneFunctionArgsFor(crypto, ["TVL"])).toMatchObject({ target: "CRYP", arg: "defi", listingNotes: ["TVL opened CRYP defi, Crypto."] });
  expect(parsePaneFunctionArgsFor(crypto, ["stablecoins"])).toMatchObject({ target: "CRYP", arg: "stablecoin" });
  // CRYP itself, and a keyword that names no list, open the board as typed.
  expect(parsePaneFunctionArgsFor(crypto, ["CRYP", "tvl"])).toMatchObject({ target: "CRYP", arg: "tvl" });
  expect(parsePaneFunctionArgsFor(crypto, ["bitcoin"])).toMatchObject({ target: "bitcoin", listingNotes: ["bitcoin opened CRYP, Crypto."] });
});

// `fn PDUFA` opened every catalyst and `fn runway VKTX` the T pane, though each word names one view of another function.
test("PDUFA opens CATL on PDUFA dates and runway opens FA's liquidity, an option typed after the word keeping its own value", () => {
  const modules = [catalystsModule, tickerDetailModule];
  const registry: PaneFunctionCatalog = {
    panes: new Map(modules.flatMap((module) => module.panes ?? []).map((entry) => [entry.id, entry])),
    paneTemplates: new Map(modules.flatMap((module) => module.paneTemplates ?? []).map((entry) => [entry.id, entry])),
    destroy: () => {},
  };
  expect(parsePaneFunctionArgsFor(registry, ["PDUFA"])).toMatchObject({ target: "CATL", arg: "", options: { type: "pdufa" },
    listingNotes: ["PDUFA opened CATL --type pdufa, Catalysts."] });
  expect(parsePaneFunctionArgsFor(registry, ["runway", "VKTX"])).toMatchObject({ target: "FA", arg: "VKTX", options: { statement: "liquidity" },
    listingNotes: ["runway opened FA VKTX --statement liquidity, Financial Analysis."] });
  expect(parsePaneFunctionArgsFor(registry, ["runway", "VKTX", "--statement", "cashflow"])).toMatchObject({ target: "FA", options: { statement: "cashflow" } });
  // `cash` with a ticker opens FA liquidity, while bare `cash` leaves DTS free to own it.
  expect(parsePaneFunctionArgsFor(registry, ["cash", "MLYS"])).toMatchObject({ target: "FA", arg: "MLYS", options: { statement: "liquidity" } });
  expect(parsePaneFunctionArgsFor(registry, ["cash"])).toMatchObject({ target: "cash", arg: "" });
});

test("a central bank's name or short form typed as a function points to CBR, and a function that owns the word keeps it", async () => {
  const modules = [centralBankRatesModule, ratePathModule];
  const banks: PaneFunctionCatalog = {
    panes: new Map(modules.flatMap((module) => module.panes ?? []).map((entry) => [entry.id, entry])),
    paneTemplates: new Map(modules.flatMap((module) => module.paneTemplates ?? []).map((entry) => [entry.id, entry])),
    destroy: () => {},
  };
  const resolve = (args: string[]) => resolvePaneFunction(banks, context, parsePaneFunctionArgs(args));
  for (const word of ["ECB", "BOJ", "boe", "RBA", "BoC", "SNB", "Bank of Japan", "Federal Reserve"]) {
    const error = await resolve([word]).then(() => null, (failure: unknown) => failure as UnknownPaneFunctionError);
    expect(error?.message).toBe(`Unknown function or pane "${word}". Did you mean CBR (Central Bank Rates)?`);
    expect(error?.details.split("\n")[0]).toBe("Run: gloom fn CBR");
  }
  // FOMC is one of WIRP's own words, so it opens the rate path as before.
  expect((await resolve(["FOMC"])).token).toBe("WIRP");
});

test("a pane no template opens goes by its command-bar code, in the error that sends its reader to shot too", async () => {
  const layouts: PaneFunctionCatalog = { panes: new Map([["layout-marketplace", pane("layout-marketplace")]]), paneTemplates: new Map(), destroy: () => {} };
  for (const word of ["LAY", "layout-marketplace"]) {
    const resolved = await resolvePaneFunction(layouts, context, parsePaneFunctionArgs([word]));
    expect(resolved.token).toBe("LAY");
    await expect(buildFunctionReport(resolved, context, "")).rejects.toThrow("LAY is an interactive pane with no data report; run `gloom shot LAY` to see it.");
  }
});

test("a function with no report is pointed at the command that works, by fn and by its code typed as a command alike", async () => {
  const catalog: PaneFunctionCatalog = {
    panes: new Map([["data-catalog", pane("data-catalog")]]),
    paneTemplates: new Map([["data-catalog-pane", { id: "data-catalog-pane", paneId: "data-catalog", label: "Data Catalog", description: "Data Catalog",
      shortcut: { prefix: "CAT", argPlaceholder: "query", argKind: "text" } }]]),
    destroy: () => {},
  };
  // `cat pmi` names `gloom catalog pmi`, never a `gloom fn CAT` that only says to run it.
  expect(findFunctionCode(catalog, "cat")!.noReport("CAT", "pmi")).toEqual({
    command: "gloom catalog pmi",
    message: "CAT is the in-app data catalog, so it has no report. Search it from the terminal with `gloom catalog pmi`.",
  });
  const resolved = await resolvePaneFunction(catalog, context, parsePaneFunctionArgs(["CAT", "pmi"]));
  await expect(buildFunctionReport(resolved, context, "pmi")).rejects.toThrow("Search it from the terminal with `gloom catalog pmi`.");
  // A function with a report runs under fn.
  expect(findFunctionCode(registry, "WEI")!.noReport("WEI", "")).toBeNull();
});

test("CMP of one ticker says it needs two or more and how to ask, before any chart is built", async () => {
  const charts: PaneFunctionCatalog = {
    panes: new Map((chartComposerModule.panes ?? []).map((entry) => [entry.id, entry])),
    paneTemplates: new Map((chartComposerModule.paneTemplates ?? []).map((entry) => [entry.id, entry])),
    destroy: () => {},
  };
  const refusal = (command: "fn" | "shot", args: string[]) => resolvePaneFunction(charts, context, parsePaneFunctionArgs(args), { command })
    .then(() => null, (error: Error) => error.message);
  expect(await refusal("fn", ["CMP", "SPY"])).toBe("CMP needs two or more tickers: fn CMP SPY,QQQ");
  expect(await refusal("shot", ["CMP", "aapl"])).toBe("CMP needs two or more tickers: shot CMP AAPL,SPY");
  expect(await refusal("fn", ["CMP", "SPY,QQQ"])).toBeNull();
});

test("a list typed as words is a company search names, the tickers it holds, or a name nothing lists, which asks for tickers", async () => {
  const watch: HeadlessPaneDefinition<"bundle"> = { shape: "bundle", argument: { kind: "symbol-list" }, options: [], load: () => ({ sections: [] }) };
  const lists: PaneFunctionCatalog = { panes: new Map([["watch", pane("watch")]]), paneTemplates: new Map([["watch-pane", template("SIW", "watch", watch)]]), destroy: () => {} };
  const beyond = { providerId: "test", symbol: "BYND", name: "Beyond Meat, Inc.", exchange: "NASDAQ", currency: "USD", type: "Common Stock" };
  const market = {
    config: context.config,
    store: { loadTicker: async () => null, loadAllTickers: async () => [] },
    dataProvider: createTestDataProvider({
      search: async (query) => /beyond meat/i.test(query) ? [beyond] : [],
      // MEAT and BEYOND are tickers too: "Beyond Meat" read word by word was two other companies.
      getQuote: async (symbol) => {
        if (["GME", "AMC", "BYND", "BEYOND", "MEAT"].includes(symbol)) return createTestQuote({ symbol });
        throw new Error(`Not a ticker: ${symbol}.`);
      },
    }),
  } as unknown as MarketContext;
  const read = (arg: string) => applyListingArgument(lists, market, parsePaneFunctionArgs(["SIW", arg]));
  expect((await read("Beyond Meat")).arg).toBe("BYND:NASDAQ");
  expect((await read("GME AMC")).arg).toBe("GME, AMC");
  expect(await read("Foo Barbazqux").catch((error: Error & { details?: string }) => `${error.message}\n${error.details}`)).toBe(
    'No company found for "Foo Barbazqux"; type tickers.\nSuch as gloom fn SIW GME,AMC. Find a company\'s ticker with gloom search "Foo Barbazqux".',
  );
  // In a list, a name nothing lists is left out with the same answer, in any script.
  const partial = await read("任天堂 ソニー, Foo Barbazqux, AMC");
  expect(partial.arg).toBe("AMC");
  expect(partial.listingNotes).toContain('No company found for "任天堂 ソニー", "Foo Barbazqux"; type tickers, such as GME,AMC.');
});

test("every function the catalog lists with no argument refuses one, a rendered view (HALT) as a report (CBR) does", async () => {
  // Catalog discovery starts chat and instantiates the map's chart templates.
  spyOn(apiClient, "getChannels").mockResolvedValue([]);
  spyOn(apiClient, "geo").mockResolvedValue({ series: [] });
  const catalog = await createPaneCatalog(context, getLoadablePlugins());
  try {
    const entries = await buildPaneCatalogEntries(catalog, context);
    const none = entries.filter((entry) => !entry.argPlaceholder && (!entry.argKind || entry.argKind === "none"));
    expect(none.map((entry) => entry.token)).toEqual(expect.arrayContaining(["CBR", "HALT", "HELP", "FI"]));
    for (const entry of none) {
      const refusal = await resolvePaneFunction(catalog, context, parsePaneFunctionArgs([entry.token, "DHI"]))
        .then(() => null, (error: Error) => error.message);
      expect(refusal, entry.token).toContain("does not accept an argument.");
    }
    expect(await resolvePaneFunction(catalog, context, parsePaneFunctionArgs(["HALT", "DHI"])).catch((error: Error) => error.message))
      .toBe("HALT does not accept an argument. Run: gloom fn HALT");
    // A pane opened by its id stands for its templates, which take a ticker: it is not one of the catalog's functions.
    const byPaneId = await resolvePaneFunction(catalog, context, parsePaneFunctionArgs(["realized-vol", "DHI"]));
    expect(byPaneId.instance.binding).toEqual({ kind: "fixed", symbol: "DHI" });
  } finally {
    catalog.destroy();
    mock.restore();
  }
});

test("only a template that opens on a list takes one as symbols: shot DVD KO JNJ ranks both, while DES, ADR and EVTS keep their symbol and arg", async () => {
  const modules = [tickerDetailModule, earningsModule, dividendYieldModule];
  const catalog: PaneFunctionCatalog = {
    panes: new Map(modules.flatMap((module) => module.panes ?? []).map((entry) => [entry.id, entry])),
    paneTemplates: new Map(modules.flatMap((module) => module.paneTemplates ?? []).map((entry) => [entry.id, entry])),
    destroy: () => {},
  };
  for (const code of ["DES", "ADR", "EVTS"]) {
    const found = findPaneFunction(catalog, code)!;
    const before = buildCreateOptions(found.template, "KO, JNJ");
    expect(withTickerList(found.template, before, getHeadlessPaneDefinition(found.template, found.pane!), "KO, JNJ"), code).toBe(before);
    expect(before?.symbols, code).toBeUndefined();
  }
  // A report that takes a list does not make its one-ticker pane open on one.
  const listReport: HeadlessPaneDefinition<"bundle"> = { shape: "bundle", argument: { kind: "tickers" }, options: [], load: () => ({ sections: [] }) };
  const oneTicker = template("ONE", "one", listReport);
  const typed = buildCreateOptions(oneTicker, "KO, JNJ");
  expect(withTickerList(oneTicker, typed, listReport, "KO, JNJ")).toBe(typed);
  const dvd = await resolvePaneFunction(catalog, context, parsePaneFunctionArgs(["DVD", "KO, JNJ"]), { command: "shot" });
  expect(dvd.createOptions).toMatchObject({ symbol: "KO", arg: "KO,JNJ", symbols: ["KO", "JNJ"] });
  expect(dvd.instance.settings).toMatchObject({ rankSymbols: ["KO", "JNJ"] });
  // One ticker opens its own pane, and past fn's 25 the list is refused as fn refuses it.
  expect((await resolvePaneFunction(catalog, context, parsePaneFunctionArgs(["DVD", "KO"]), { command: "shot" })).createOptions?.symbols).toBeUndefined();
  const many = Array.from({ length: 26 }, (_, index) => `T${index}`).join(",");
  await expect(resolvePaneFunction(catalog, context, parsePaneFunctionArgs(["DVD", many]), { command: "shot" })).rejects.toThrow("DVD accepts at most 25 symbols.");
});

test("shot opens EE on its Reported view and ERN or EVTS on the board's Reported view, and fn takes the same flags", async () => {
  const modules = [researchModule, earningsModule];
  const catalog: PaneFunctionCatalog = {
    panes: new Map(modules.flatMap((module) => module.panes ?? []).map((entry) => [entry.id, entry])),
    paneTemplates: new Map(modules.flatMap((module) => module.paneTemplates ?? []).map((entry) => [entry.id, entry])),
    destroy: () => {},
  };
  const shot = (args: string[]) => resolvePaneFunction(catalog, context, parsePaneFunctionArgs(args), { command: "shot" });
  expect((await shot(["EE", "AAPL", "--view", "reported"])).instance.settings).toMatchObject({ view: "reported" });
  expect((await shot(["ERN", "--week", "this", "--kind", "reported"])).instance.settings).toMatchObject({ week: "this", kind: "reported" });
  expect((await shot(["EVTS", "--kind", "upcoming"])).instance.settings).toMatchObject({ kind: "upcoming" });
  // EE's --kind filters the rows and is no view; a view neither pane has is refused by name.
  await expect(shot(["EE", "AAPL", "--view", "upcoming"])).rejects.toThrow('Invalid --view value "upcoming"');
  await expect(shot(["ERN", "--kind", "estimates"])).rejects.toThrow('Invalid --kind value "estimates"');
  // fn, which refuses a flag its report does not declare, takes both.
  const report = (args: string[]) => resolvePaneFunction(catalog, context, parsePaneFunctionArgs(args), { strictHeadlessOptions: true });
  expect((await report(["EE", "AAPL", "--view", "reported"])).options).toMatchObject({ view: "reported" });
  expect((await report(["ERN", "--kind", "reported"])).options).toMatchObject({ kind: "reported" });
});

test("a moved ticker whose new symbol cannot be resolved is read by that symbol alone, never on the old symbol's listing", async () => {
  // DINO has no quote here, so it resolves to no listing; HFC's listing must not ride along under it.
  const context = { config: createDefaultConfig("/tmp/gloom-renamed-ticker-fixture"), dataProvider: createMovedSymbolsProvider() } as unknown as MarketContext;
  const hfc = { key: "HFC", symbol: "HFC", request: { symbol: "HFC", exchange: "" } } as unknown as CliListing;
  const args = { ...parsePaneFunctionArgs(["QQ", "HFC"]), listing: hfc };
  const renamed = await withRenamedTickers(context, args, { headless: { argument: { kind: "ticker" } } } as never, false);
  expect(renamed).toMatchObject({ arg: "DINO", listingNotes: ["HFC became DINO on 2022-03-15; showing DINO."] });
  expect(renamed).not.toHaveProperty("listing");
});

test("HDS on an HKEX line no 13F filing reports answers with its CCASS custody, and --view ccass asks for it outright", async () => {
  // `fn HDS 0017:HKEX` exited 1 on "No holders on record" while `fn CCASS 0017:HKEX` listed 27 Nov's custody.
  const holding = (partId: string, name: string, bucket: HkCcassStockPayload["holdings"][number]["bucket"], shares: number, pct: number, deltaShares: number, deltaPct: number) => (
    { partId, ccassId: partId, name, bucket, shares, pct, prevShares: shares - deltaShares, deltaShares, deltaPct, lastChanged: "2026-11-27" });
  const payload = {
    code: "0017", symbol: "0017.HK", stockName: "NEW WORLD DEVELOPMENT CO LTD", asOfDate: "2026-11-27", ccassPct: 64.89, totalHoldings: 3,
    holdings: [
      holding("C00010", "CITIBANK N.A.", "foreign_custodian", 201_700_000, 8.01, 12_240_000, 0.49),
      holding("C00019", "THE HONGKONG AND SHANGHAI BANKING", "foreign_custodian", 406_160_000, 16.14, 5_520_000, 0.22),
      holding("B01451", "GOLDMAN SACHS (ASIA) SECURITIES LTD", "foreign_broker", 108_670_000, 4.32, -931_000, -0.04),
    ],
  } as HkCcassStockPayload;
  const custody = spyOn(apiClient, "getHkCcassStock").mockResolvedValue(payload);
  try {
    const dataProvider = createTestDataProvider({
      getHolders: async () => { throw new Error("NO_DATA"); },
      getQuote: async () => createTestQuote({ symbol: "0017", currency: "HKD", price: 1.835, exchangeName: "HKEX", listingExchangeName: "HKEX", instrumentType: "EQUITY" }),
    });
    const hk = { ...context, dataProvider } as MarketContext;
    const catalog: PaneFunctionCatalog = { ...registry, panes: new Map([["holders", pane("holders")]]),
      paneTemplates: new Map([["holders-pane", template("HDS", "holders", holdersHeadless)]]) };
    const run = async (args: string[]) => buildFunctionReport(
      await resolvePaneFunction(catalog, hk, parsePaneFunctionArgs(args), { strictHeadlessOptions: true, tableSection: true }), hk, args[1]!);
    const report = await run(["HDS", "0017:HKEX"]);
    expect(report.text).toContain("No SEC 13F filing reports 0017:HKEX. Its CCASS custody follows");
    expect(report.tables.tables[0]!.rows.map((row) => row.slice(0, 4))).toEqual([
      ["C00019", "THE HONGKONG AND SHANGHAI BANKING", "Custodian", 406_160_000],
      ["C00010", "CITIBANK N.A.", "Custodian", 201_700_000],
      ["B01451", "GOLDMAN SACHS (ASIA) SECURITIES LTD", "Global PB", 108_670_000],
    ]);
    expect(report.text).toMatch(/C00010 +CITIBANK N\.A\. +Custodian +201\.70M +8\.01% +\+12\.24M +\+0\.49% +27 Nov 2026/);
    expect(report.unavailableSymbols ?? []).toEqual([]);
    expect(custody).toHaveBeenCalledWith("0017", expect.objectContaining({ limit: 25 }));
    const asked = await run(["HDS", "0017:HKEX", "--view", "ccass", "--limit", "1"]);
    expect(asked.text).not.toContain("No SEC 13F filing");
    expect(asked.tables.tables[0]!.rows.map((row) => row[0])).toEqual(["C00019"]);
    await expect(run(["HDS", "AAPL", "--view", "ccass"])).rejects.toThrow("CCASS custody covers HKEX listings");
  } finally {
    custody.mockRestore();
  }
});

test("FA quarterly CSV drops heading-only section rows while text keeps them, and TUI Buzz states indices are not covered by CN", async () => {
  const statements = [
    { date: "2026-09-30", period: "Q3", currency: "EUR", totalRevenue: 75.28e9, grossProfit: 10.2e9, operatingIncome: -5.86e9, netIncome: -4.41e9, eps: -8.8, dilutedShares: 501_295_263 },
    { date: "2026-06-30", period: "Q2", currency: "EUR", totalRevenue: 80.60e9, grossProfit: 12.1e9, operatingIncome: 2.95e9, netIncome: 1.34e9, eps: 2.6, dilutedShares: 501_295_263 },
  ];
  const dataProvider = createTestDataProvider({
    getTickerFinancials: async () => ({
      symbol: "VOW3", exchange: "XETRA",
      quote: createTestQuote({ symbol: "VOW3", currency: "EUR", exchangeName: "XETRA", listingExchangeName: "XETRA" }),
      quarterlyStatements: statements, annualStatements: [], priceHistory: [],
      fundamentals: { financialCurrency: "EUR" },
    }),
  });
  const catalog: PaneFunctionCatalog = {
    panes: new Map((tickerDetailModule.panes ?? []).map((entry) => [entry.id, entry])),
    paneTemplates: new Map((tickerDetailModule.paneTemplates ?? []).map((entry) => [entry.id, entry])),
    destroy: () => {},
  };
  const ctx = { ...context, dataProvider, store: { loadTicker: async () => null } } as unknown as MarketContext;
  const resolved = await resolvePaneFunction(catalog, ctx, parsePaneFunctionArgs(["FA", "VOW3:XETRA", "--period", "quarterly"]), { strictHeadlessOptions: true, tableSection: true });
  const report = await buildFunctionReport(resolved, ctx, "VOW3:XETRA");
  expect(report.text).toContain("Margins");
  expect(report.text).toContain("Per Share");
  const exportedLines = report.tables.tables[0]!.rows.map((row) => row[0]);
  expect(exportedLines).not.toContain("Margins");
  expect(exportedLines).not.toContain("Per Share");
  expect(exportedLines).toContain("Gross Margin (%)");
  expect(exportedLines).toContain("Avg Diluted Shares (mn)");

  // Index Buzz empty state displays the public symbol and uses the same language as equities.
  const daxCopy = tickerNewsEmptyCopy(
    { metadata: { ticker: "^GDAXI:XETRA", exchange: "XETRA", assetCategory: "INDEX" } as never },
    "", 0, 0,
  );
  expect(daxCopy).toEqual({ title: "No news for ^GDAXI", hint: "Stories appear as sources publish them." });
  const stockCopy = tickerNewsEmptyCopy(
    { metadata: { ticker: "VOW3:XETRA", exchange: "XETRA", assetCategory: "EQUITY" } as never },
    "", 0, 0,
  );
  expect(stockCopy).toEqual({ title: "No news for VOW3:XETRA", hint: "Stories appear as sources publish them." });
});

test("WIRP surfaces mixed estimate dates in headline range, notes, freshness, and meeting table priority", async () => {
  const payload = {
    asOf: "2026-12-03",
    fetchedAt: "2026-12-05T01:06:31.505Z",
    stale: false,
    status: "available" as const,
    probabilityAssumption: "Conditional two-outcome",
    current: {
      effr: { value: 3.89, asOf: "2026-12-03", percentile: 98, samples: 251, source: "nyfed", stale: false },
      targetLower: { value: 3.75, asOf: "2026-12-04", percentile: 88, samples: 366, source: "fred", stale: false },
      targetUpper: { value: 4.0, asOf: "2026-12-04", percentile: 88, samples: 366, source: "fred", stale: false },
    },
    meetings: [
      { date: "2026-12-09", impliedRate: 4.14, targetMidpoint: 4.125, changeBps: 25, percentile: 95, samples: 251, asOf: "2026-12-03", probabilities: [], method: "ff", reason: null },
      { date: "2027-01-27", impliedRate: 4.14, targetMidpoint: 4.125, changeBps: 25, percentile: 95, samples: 251, asOf: "2026-12-04T22:00:00.000Z", probabilities: [], method: "ff", reason: null },
    ],
    fedFunds: [
      { symbol: "ZQZ26", month: "2026-12", price: 95.86, impliedRate: 4.14, percentile: 95, samples: 251, asOf: "2026-12-04T22:00:00.000Z", status: "available" as const, stale: false },
    ],
    sofr: [],
    slope: { valueBps: 0, percentile: 50, asOf: "2026-12-04" },
    dotPlot: { asOf: "2026-09-16", points: [] },
    schedule: { source: "fomc", meetings: ["2026-12-09", "2027-01-27"] },
    ghosts: [],
    gaps: [],
  };

  expect(ratePathDateRange(payload)).toEqual({
    newest: "2026-12-04T22:00:00.000Z",
    oldest: "2026-12-03",
    mixed: true,
  });
  expect(ratePathMixedDatesNotice(payload)).toContain("09 Dec 2026");
  expect(ratePathMixedDatesNotice(payload)).toContain("03 Dec 2026");
  expect(ratePathMixedDatesNotice(payload)).toContain("rest as of 04 Dec 2026 22:00");

  // When a contract also lags (Dec 2 contract, Dec 3 next meeting, Dec 4 later meetings),
  // report the full date range rather than misdating the Dec 2 contract as Dec 4.
  const laggingContractNotice = ratePathMixedDatesNotice({
    ...payload,
    fedFunds: [
      { symbol: "ZQF27", month: "2027-01", price: 95.86, impliedRate: 4.14, percentile: 95, samples: 251, asOf: "2026-12-02", status: "available" as const, stale: false },
      ...payload.fedFunds,
    ],
  });
  expect(laggingContractNotice).toBe("Mixed estimate dates: estimates span 02 Dec 2026 to 04 Dec 2026 22:00 UTC.");
  expect(laggingContractNotice).not.toContain("rest as of");

  // When remaining same-day observations disagree at displayed timestamp precision (18:00 vs 22:00),
  // report the range instead of attributing the 18:00 observation to 22:00.
  const mixedSameDayTimesNotice = ratePathMixedDatesNotice({
    ...payload,
    meetings: [
      payload.meetings[0]!,
      { ...payload.meetings[1]!, asOf: "2026-12-04T18:00:00.000Z" },
      { ...payload.meetings[1]!, date: "2027-03-17", asOf: "2026-12-04T22:00:00.000Z" },
    ],
  });
  expect(mixedSameDayTimesNotice).toBe("Mixed estimate dates: estimates span 03 Dec 2026 to 04 Dec 2026 22:00 UTC.");
  expect(mixedSameDayTimesNotice).not.toContain("rest as of");

  const loaded = await ratePathHeadless.load(
    { argument: "", options: {} },
    {
      refresh: true,
      apiClient: { getCloudRatePath: async () => payload } as never,
    } as never,
  );
  expect(loaded.notes?.some((note) => note.includes("03 Dec 2026"))).toBe(true);
  expect(loaded.freshness?.observations?.some((obs) => obs.asOf === "2026-12-03")).toBe(true);
  const freshness = { source: "CME futures", status: "delayed" as const, asOf: payload.asOf, retrievedAt: payload.fetchedAt };
  const tables = headlessReportTables(ratePathHeadless, loaded, { argument: null, rawArgument: "", symbols: [], options: {} },
    "WIRP", freshness, { complete: true, unavailableSymbols: [] });
  const csv = renderReportCsv(tables, freshness).split("\n").filter((line) => line && !line.startsWith("#"));
  const source = csv[0]!.split(",").indexOf("source");
  expect(csv.slice(1, 4).map((line) => line.split(",")[source])).toEqual(["New York Fed", "FRED", "FRED"]);
  expect(csv.find((line) => line.startsWith("ZQZ26,"))).toContain(",CME futures,");
  const meetingsSection = loaded.sections.find((section) => section.title === "FOMC meetings");
  const asOfCol = meetingsSection?.columns.find((col) => col.key === "asOf");
  expect(asOfCol?.stackPriority).toBe(1);
  expect(asOfCol?.stackRows).toBeUndefined();
});

test("empty charts exit non-zero via shot and fn paths while populated standalone and mixed-content chart panes exit 0", async () => {
  expect(chartNodePlottedCount({
    role: "chart-data",
    label: "Chart",
    metadata: { kind: "chart-composer", ready: true, projectedPointCount: 261 },
  } as never)).toBe(261);
  expect(chartNodePlottedCount({
    role: "chart-data",
    label: "Chart",
    metadata: { kind: "chart-composer", ready: true, projectedPointCount: 0 },
  } as never)).toBe(0);
  expect(chartNodePlottedCount({
    role: "chart-data",
    label: "Chart",
    metadata: { baseSeries: [{ pointCount: 120 }] },
  } as never)).toBe(120);

  const resolvedChart = {
    token: "DES",
    label: "Ticker Detail",
    pane: { id: "new-ticker-detail-pane", name: "Ticker Detail" },
    template: { id: "new-ticker-detail-pane", paneId: "new-ticker-detail-pane", label: "Ticker Detail" },
    capability: { id: "new-ticker-detail-pane", screenshotReadiness: "live-dom" },
    instance: { instanceId: "des-1", paneId: "new-ticker-detail-pane", settings: { activeTabId: "chart" } },
    options: { tab: "chart" },
  } as never;
  const payload = { financials: [], options: { tab: "chart" } } as never;
  const baseRender = {
    rows: [],
    visibleKeyValues: [],
    visibleText: "^VIX 1Y 21.67",
    truncated: false,
    truncationReasons: [],
    loadingStateDetected: false,
    errorStateDetected: false,
    errorStateMarkers: [],
    emptyStateDetected: false,
    emptyStateMarkers: [],
    accessGate: null,
    partnerLock: null,
    surfaces: [],
  };

  // 1. Populated standalone chart pane exits 0 for both `shot` and `fn`.
  const populated = assessPaneScreenshot(
    resolvedChart,
    payload,
    { ...baseRender, semanticUi: [{ role: "chart-data", label: "Chart", metadata: { kind: "chart-composer", ready: true, projectedPointCount: 261 } }] } as never,
    "^VIX",
    "/tmp/out.png",
  );
  expect(populated.rowCount).toBe(261);
  expect(populated.empty).toBe(false);
  expect(populated.usable).toBe(true);
  expect(shotExitCode(populated, false)).toBe(CLI_EXIT_CODES.ok);
  const populatedReport = await buildDomPaneReportFromRender(resolvedChart, populated);
  expect(populatedReport.data.empty).toBe(false);
  expect(reportFailure(populatedReport.data, "fn DES ^VIX", { tables: populatedReport.tables })).toBeNull();

  // 2. Empty standalone chart exits non-zero (actual exit status 1) via BOTH `shot` (default & --strict) and `fn`.
  const emptyChartText = "Add a series to start the chart";
  const emptyMarkers = paneStateMarkers(emptyChartText, []);
  expect(emptyMarkers.empty).toEqual([emptyChartText]);
  const emptyShot = assessPaneScreenshot(
    resolvedChart,
    payload,
    {
      ...baseRender,
      visibleText: emptyChartText,
      emptyStateDetected: true,
      emptyStateMarkers: emptyMarkers.empty,
      semanticUi: [{ role: "chart-data", label: "Chart", metadata: { kind: "chart-composer", ready: true, projectedPointCount: 0 } }],
    } as never,
    "^VIX",
    "/tmp/empty.png",
  );
  expect(emptyShot.rowCount).toBe(0);
  expect(emptyShot.empty).toBe(true);
  expect(emptyShot.usable).toBe(false);
  expect(shotExitCode(emptyShot, false)).toBe(CLI_EXIT_CODES.error);
  expect(shotExitCode(emptyShot, true)).toBe(CLI_EXIT_CODES.unusableShot);
  const emptyReport = await buildDomPaneReportFromRender(resolvedChart, emptyShot);
  expect(emptyReport.data.empty).toBe(true);
  expect(String(emptyReport.data.reason)).toContain(emptyChartText);
  const emptyFailure = reportFailure(emptyReport.data, "fn DES ^VIX", { tables: emptyReport.tables });
  expect(emptyFailure).not.toBeNull();
  expect(emptyFailure?.code).toBe("no_data");

  // 3. Mixed-content pane (populated table rows beside an empty secondary chart) ignores the secondary
  // chart empty message and exits 0 for both `shot` and `fn`.
  const mixedText = "Tenor IV 1W chg 30D 21.67 +1.42 No observations in this range";
  expect(paneStateMarkers(mixedText, ["No observations in this range"]).empty).toEqual([]);
  const mixedRows = [{
    tableIndex: 0,
    rowIndex: 0,
    key: "vix",
    selected: true,
    cells: [
      { columnId: "tenor", columnLabel: "Tenor", text: "30D" },
      { columnId: "value", columnLabel: "IV", text: "21.67" },
    ],
  }];
  const mixedResolved = {
    token: "VIX",
    label: "Volatility",
    pane: { id: "volatility-pane", name: "Volatility" },
    template: { id: "volatility-pane", paneId: "volatility-pane", label: "Volatility" },
    capability: { id: "volatility-pane", screenshotReadiness: "live-dom" },
    instance: { instanceId: "vix-1", paneId: "volatility-pane", settings: {} },
    options: {},
  } as never;
  const mixedShot = assessPaneScreenshot(
    mixedResolved,
    { financials: [], options: {} } as never,
    {
      ...baseRender,
      visibleText: mixedText,
      rows: mixedRows,
      reportRows: mixedRows,
      emptyStateDetected: false,
      emptyStateMarkers: [],
      semanticUi: [],
    } as never,
    "",
    "/tmp/vix.png",
  );
  expect(mixedShot.rowCount).toBe(1);
  expect(mixedShot.empty).toBe(false);
  expect(mixedShot.usable).toBe(true);
  expect(shotExitCode(mixedShot, false)).toBe(CLI_EXIT_CODES.ok);
  const mixedReport = await buildDomPaneReportFromRender(mixedResolved, mixedShot);
  expect(mixedReport.data.empty).toBe(false);
  expect(reportFailure(mixedReport.data, "fn VIX", { tables: mixedReport.tables })).toBeNull();
});

test("a strict capture asked for the bars a published series already observes at accepts the chart left on Auto", () => {
  // A chart of FRED series alone has no bars to size, so the pane keeps Auto and draws each series as it observes.
  const points = (stepDays: number) => Array.from({ length: 12 }, (_, index) => (
    { date: new Date(Date.UTC(2026, 8, 2 + index * stepDays)) }
  ));
  const weekly = servedSeriesInterval({ nativeFrequency: "auto", points: points(7) });
  expect(weekly).toBe("weekly");
  expect(servedSeriesInterval({ nativeFrequency: "auto", points: points(30) })).toBe("monthly");
  // A market series says the bars it was served in, whatever its points are spaced at.
  expect(servedSeriesInterval({ nativeFrequency: "auto", historyResolution: "1d", points: points(7) })).toBe("1d");

  const series = (id: string, interval: string | undefined) => ({
    id, sourceKind: "economic" as const, economicSeriesId: id, style: "step", transform: "raw", panelId: "main", visible: true,
    pointCount: 12, interval: interval ?? null,
  });
  const mismatches = (asked: string, drawn: string, intervals: Array<string | undefined>) => {
    const baseSeries = intervals.map((interval, index) => series(`S${index}`, interval));
    return chartEvidenceMismatchesFor(
      [{ role: "chart-data", label: "Chart", metadata: {
        kind: "chart-composer", symbols: [], rangePreset: "5Y", resolution: drawn, projectedPointCount: 24, baseSeries,
      } }] as never,
      { kind: "chart-composer", symbols: [], rangePreset: "5Y", resolution: asked,
        baseSeries: baseSeries.map(({ pointCount: _count, interval: _interval, ...expected }) => expected) },
    );
  };
  expect(mismatches("1wk", "auto", [weekly, weekly])).toEqual([]);
  expect(mismatches("1mo", "auto", ["monthly"])).toEqual([]);
  expect(mismatches("auto", "auto", [weekly])).toEqual([]);
  // Weekly points are not the monthly or daily bars a capture asked for, and one weekly series does not speak for a monthly one.
  expect(mismatches("1mo", "auto", [weekly])).toEqual(["rendered chart resolution does not match"]);
  expect(mismatches("1d", "auto", [weekly])).toEqual(["rendered chart resolution does not match"]);
  expect(mismatches("1wk", "auto", [weekly, "monthly"])).toEqual(["rendered chart resolution does not match"]);
  expect(mismatches("1wk", "auto", [undefined])).toEqual(["rendered chart resolution does not match"]);
  // A chart that took another bar size is still caught, whatever its series observe at.
  expect(mismatches("1wk", "1d", [weekly])).toEqual(["rendered chart resolution does not match"]);
});

test("ERN history suppresses BMO/AMC on weekend releases and respects --limit", async () => {
  const weekendRows = historyRows({
    symbol: "BRK.B",
    name: "Berkshire Hathaway Inc.",
    asOf: "2026-12-05T12:00:00Z",
    fiscalAnchor: null,
    consensusBasis: null,
    reports: [
      {
        date: "2026-11-07",
        timing: "bmo",
        timingSource: "company",
        fiscalPeriod: "2026-09",
        dateStatus: "reported",
        epsEstimate: null,
        epsAnalysts: null,
        epsActual: 5.94,
        epsBasis: "street",
        revenueEstimate: null,
        revenueActual: 117_590_000_000,
        implied: null,
        realized: { move: 0.008 },
      },
    ],
  }, "2026-12-05", null);
  expect(weekendRows[0]?.date).toBe("2026-11-07");
  expect(weekendRows[0]?.timing).toBeNull();

  const historyPayload: EarningsHistoryPayload = {
    symbol: "OXY",
    name: "Occidental Petroleum Corporation",
    asOf: "2026-12-05T12:00:00Z",
    fiscalAnchor: null,
    consensusBasis: "adjusted",
    reports: Array.from({ length: 8 }, (_, index) => ({
      symbol: "OXY",
      name: "Occidental Petroleum Corporation",
      date: `202${6 - Math.floor(index / 4)}-${String(11 - (index % 4) * 3).padStart(2, "0")}-05`,
      timing: "amc" as const,
      timingSource: "company" as const,
      fiscalPeriod: null,
      dateStatus: "reported" as const,
      marketCap: null,
      epsEstimate: 1.0,
      epsAnalysts: 10,
      epsActual: 1.2,
      epsBasis: "adjusted" as const,
      revenueEstimate: 6e9,
      revenueActual: 6.2e9,
      implied: null,
      realized: null,
    })),
  };
  const result = await earningsCalendarHeadless.load(
    { rawArgument: "OXY", argument: "OXY", options: { limit: 4 }, symbols: ["OXY"] },
    {
      config: context.config,
      marketData: createTestDataProvider(),
      signal: new AbortController().signal,
      apiClient: { getCloudEarningsHistory: async () => historyPayload } as Parameters<typeof earningsCalendarHeadless.load>[1]["apiClient"],
    },
  );
  expect(result.rows).toHaveLength(4);
  expect(result.metadata).toMatchObject({ total: 8, returned: 4, truncated: true });

  const mixedPayload: EarningsHistoryPayload = {
    ...historyPayload,
    reports: [
      {
        ...historyPayload.reports[0]!,
        date: "2027-02-15",
        dateStatus: "projected",
        epsActual: null,
        revenueActual: null,
      },
      ...historyPayload.reports.slice(0, 3),
    ],
  };
  const mixedCtx = {
    config: context.config,
    marketData: createTestDataProvider(),
    signal: new AbortController().signal,
    apiClient: { getCloudEarningsHistory: async () => mixedPayload } as unknown as Parameters<typeof earningsCalendarHeadless.load>[1]["apiClient"],
  };
  const upcomingOnly = await earningsCalendarHeadless.load(
    { rawArgument: "OXY", argument: "OXY", options: { kind: "upcoming" }, symbols: ["OXY"] },
    mixedCtx,
  );
  expect(upcomingOnly.rows).toHaveLength(1);
  expect(upcomingOnly.rows[0]?.upcoming).toBe(true);
  expect(upcomingOnly.metadata).toMatchObject({ kind: "upcoming", total: 1, returned: 1, truncated: false });

  const reportedOnly = await earningsCalendarHeadless.load(
    { rawArgument: "OXY", argument: "OXY", options: { kind: "reported", limit: 2 }, symbols: ["OXY"] },
    mixedCtx,
  );
  expect(reportedOnly.rows).toHaveLength(2);
  expect(reportedOnly.rows.every((row) => row.upcoming === false)).toBe(true);
  expect(reportedOnly.metadata).toMatchObject({ kind: "reported", total: 3, returned: 2, truncated: true });

  const noneUpcoming = await earningsCalendarHeadless.load(
    { rawArgument: "OXY", argument: "OXY", options: { kind: "upcoming" }, symbols: ["OXY"] },
    {
      config: context.config,
      marketData: createTestDataProvider(),
      signal: new AbortController().signal,
      apiClient: { getCloudEarningsHistory: async () => historyPayload } as unknown as Parameters<typeof earningsCalendarHeadless.load>[1]["apiClient"],
    },
  );
  expect(noneUpcoming.rows).toHaveLength(0);
  expect(noneUpcoming.empty).toBe("No upcoming earnings reports on record for OXY.");
  expect(noneUpcoming.metadata).toMatchObject({ kind: "upcoming", total: 0, returned: 0, truncated: false });
});

test("13F period subtitles and 13F-NT banners always include the year, and onboarding coach reserves top-band rows", () => {
  expect(filedPeriodText("2026-09-30", "2026-11-16", "2026-06-30"))
    .toBe("Period 30 Sep 2026 · filed 16 Nov 2026 (47 days after quarter end) | QoQ vs 30 Jun 2026");
  expect(filingGapText({
    period: "2026-09-30",
    due: "2026-11-16",
    checked: true,
    filing: {
      form: "13F-NT",
      filed: "2026-11-16",
      periodOfReport: "2026-09-30",
      accessionNumber: "0001336528-26-000010",
      otherManagers: [{ name: "PERSHING SQUARE INC.", cik: "0002026053" }],
    },
  }, { command: false })).toBe("13F-NT for Q3 2026, filed 16 Nov 2026; holdings reported by PERSHING SQUARE INC. (CIK 0002026053)");
  expect(onboardingCoachRows(38)).toBe(2);
  expect(onboardingCoachRows(24)).toBe(2);
  expect(onboardingCoachRows(14)).toBe(1);
});

test("13F Latest pagination tracks raw offsets before filtering across consecutive loadBrowserRows calls", async () => {
  // Strict helper fixture check: 200 distinct managers across 440 valid filings (with raw indexes).
  const validForms: ThirteenFFormSummary[] = Array.from({ length: 200 }, (_, managerIdx) => {
    const cik = String(1_000_000 + managerIdx).padStart(10, "0");
    const count = managerIdx % 5 === 0 ? 3 : 2;
    return Array.from({ length: count }, (__, filingIdx): ThirteenFFormSummary => ({
      url: `https://www.sec.gov/Archives/edgar/data/${1_000_000 + managerIdx}/${cik}-26-${String(filingIdx + 1).padStart(6, "0")}.txt`,
      accessionNumber: `${cik}-26-${String(filingIdx + 1).padStart(6, "0")}`,
      submissionType: "13F-HR",
      cik,
      companyName: `Manager ${managerIdx}`,
      periodOfReport: `2026-0${9 - filingIdx * 3}-30`,
      filedAsOfDate: "2026-12-04",
      isAmendment: false,
      amendmentType: undefined,
      tableValueTotal: 1_000_000 * (managerIdx + 1),
      tableEntryTotal: 10,
    }));
  }).flat();
  expect(validForms.length).toBe(440);

  const indexed = validForms.map((form, rawIndex) => ({ rawIndex, form }));
  const slice1 = sliceLatestFilingsPage(indexed, validForms.length, 120);
  const sliceRows1 = buildBrowserRows({ latestFilings: slice1.consumed, source: "latest" });
  expect(sliceRows1).toHaveLength(120);
  expect(slice1.hasRemaining).toBe(true);
  expect(slice1.consumedRawCount).toBeLessThan(validForms.length);

  const rest = validForms.slice(slice1.consumedRawCount).map((form, rawIndex) => ({ rawIndex, form }));
  const slice2 = sliceLatestFilingsPage(rest, rest.length, 120);
  const sliceRows2 = buildBrowserRows({ latestFilings: slice2.consumed, source: "latest" });
  expect(sliceRows2).toHaveLength(80);
  expect(slice2.hasRemaining).toBe(false);
  expect(slice1.consumedRawCount + slice2.consumedRawCount).toBe(validForms.length);
  expect(new Set([...sliceRows1, ...sliceRows2].map((row) => row.cik)).size).toBe(200);

  // Full end-to-end loadBrowserRows("latest") paging with dropped malformed rows in a full 200-row response.
  const rawUpstream: Array<Record<string, unknown>> = [];
  // First 200 raw rows: 1 malformed row (missing accession_number) + 99 managers with 2 rows each + 1 extra row = 200 raw rows (< 120 managers).
  for (let m = 0; m < 99; m += 1) {
    const cik = String(2_000_000 + m).padStart(10, "0");
    rawUpstream.push({
      url: `https://www.sec.gov/Archives/edgar/data/${2_000_000 + m}/${cik}-26-000001.txt`,
      accession_number: `${cik}-26-000001`,
      submission_type: "13F-HR",
      cik,
      company_name: `Early Manager ${m}`,
      period_of_report: "2026-09-30",
      filed_as_of_date: "2026-12-04",
      is_amendment: false,
      table_value_total: 100_000_000,
      table_entry_total: 10,
    });
    rawUpstream.push({
      url: `https://www.sec.gov/Archives/edgar/data/${2_000_000 + m}/${cik}-26-000002.txt`,
      accession_number: `${cik}-26-000002`,
      submission_type: "13F-HR",
      cik,
      company_name: `Early Manager ${m}`,
      period_of_report: "2026-06-30",
      filed_as_of_date: "2026-12-04",
      is_amendment: false,
      table_value_total: 95_000_000,
      table_entry_total: 10,
    });
    if (m === 49) {
      // Malformed row dropped by mapForm: must still count toward rawCount and nextOffset.
      rawUpstream.push({
        cik: "0002999999",
        company_name: "Broken Filing Without Accession",
        period_of_report: "2026-09-30",
        filed_as_of_date: "2026-12-04",
      });
    }
  }
  // Row 199 (200th raw row): manager 99.
  rawUpstream.push({
    url: "https://www.sec.gov/Archives/edgar/data/2000099/0002000099-26-000001.txt",
    accession_number: "0002000099-26-000001",
    submission_type: "13F-HR",
    cik: "0002000099",
    company_name: "Early Manager 99",
    period_of_report: "2026-09-30",
    filed_as_of_date: "2026-12-04",
    is_amendment: false,
    table_value_total: 100_000_000,
    table_entry_total: 10,
  });
  // Rows 200..215: 15 more managers (with a malformed row at raw index 205) on page 2.
  for (let m = 100; m < 115; m += 1) {
    if (m === 105) {
      rawUpstream.push({ cik: "", accession_number: "0000000000-26-000001", period_of_report: "2026-09-30" });
    }
    const cik = String(2_000_000 + m).padStart(10, "0");
    rawUpstream.push({
      url: `https://www.sec.gov/Archives/edgar/data/${2_000_000 + m}/${cik}-26-000001.txt`,
      accession_number: `${cik}-26-000001`,
      submission_type: "13F-HR",
      cik,
      company_name: `Later Manager ${m}`,
      period_of_report: "2026-09-30",
      filed_as_of_date: "2026-12-04",
      is_amendment: false,
      table_value_total: 100_000_000,
      table_entry_total: 10,
    });
  }

  resetThirteenFApiPersistence();
  const seenOffsets: number[] = [];
  const spy = spyOn(apiClient, "getCloudSec13F").mockImplementation(async (path, params) => {
    expect(path).toBe("/filings");
    const offset = Number(params?.offset ?? 0);
    const limit = Number(params?.limit ?? 200);
    seenOffsets.push(offset);
    return rawUpstream.slice(offset, offset + limit);
  });
  try {
    // Page 1 asks for 120 distinct managers: gets full 200-row response with 1 dropped row and only 100 managers.
    // Must stay hasMore: true and advance nextOffset to raw offset 200 (not 199).
    const page1 = await loadBrowserRows("latest", "", undefined, { offset: 0, limit: 120, forceRefresh: true });
    expect(page1.rows).toHaveLength(100);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextOffset).toBe(200);

    // Page 2 resumes at raw offset 200 and reaches all remaining 15 managers (skipping the dropped row cleanly).
    const page2 = await loadBrowserRows("latest", "", undefined, { offset: page1.nextOffset, limit: 120, forceRefresh: true });
    expect(page2.rows).toHaveLength(15);
    expect(page2.hasMore).toBe(false);
    expect(page2.nextOffset).toBe(rawUpstream.length);
    expect(seenOffsets).toEqual([0, 200]);
    expect(new Set([...page1.rows, ...page2.rows].map((row) => row.cik)).size).toBe(115);

    // Smaller manager limit (10) across a raw window with a malformed row inside the consumed slice.
    const smallPage1 = await loadBrowserRows("latest", "", undefined, { offset: 200, limit: 10, forceRefresh: true });
    expect(smallPage1.rows).toHaveLength(10);
    expect(smallPage1.hasMore).toBe(true);
    // 10 valid managers + 1 dropped malformed row at index 205 => next unconsumed manager is at raw offset 211.
    expect(smallPage1.nextOffset).toBe(211);
    const smallPage2 = await loadBrowserRows("latest", "", undefined, { offset: smallPage1.nextOffset, limit: 10, forceRefresh: true });
    expect(smallPage2.rows).toHaveLength(5);
    expect(smallPage2.hasMore).toBe(false);
    expect(new Set([...smallPage1.rows, ...smallPage2.rows].map((row) => row.cik)).size).toBe(15);
  } finally {
    spy.mockRestore();
    resetThirteenFApiPersistence();
  }
});

test("explicitly complete zero-row headless reports (such as 0% 13F overlap) exit 0 with their message", async () => {
  const zeroOverlapDef: HeadlessPaneDefinition<"rows"> = {
    shape: "rows",
    argument: { kind: "free-text", placeholder: "cik", description: "CIK" },
    describe: () => "13F Overlap",
    freshness: { status: "not-a-feed", basis: "13F filings" },
    columns: [{ key: "ticker", header: "Ticker" }],
    load: async () => ({
      columns: [{ key: "ticker", header: "Ticker" }],
      rows: [],
      empty: "Overlap 0.0%, 0 shared positions",
      complete: true,
      unavailableSymbols: [],
      metadata: { overlap: 0 },
    }),
  };
  const pane: PaneDef = { id: "overlap-test-pane", name: "Overlap Test", component: () => null, headless: zeroOverlapDef };
  const template: PaneTemplateDef = { id: "overlap-test-pane", paneId: "overlap-test-pane", label: "Overlap Test", shortcut: { prefix: "OVL" } };
  const catalog: PaneFunctionCatalog = {
    panes: new Map([[pane.id, pane]]),
    paneTemplates: new Map([[template.id, template]]),
    destroy: () => {},
  };
  const resolved = await resolvePaneFunction(catalog, context, parsePaneFunctionArgs(["OVL", "0001067983"]));
  const report = await buildHeadlessFunctionReport({ ...resolved, headless: zeroOverlapDef }, context, "0001067983");
  expect(report.data.empty).toBe(false);
  expect(report.data.complete).toBe(true);
  expect(report.text).toContain("Overlap 0.0%, 0 shared positions");
  expect(reportFailure(report.data, "fn OVL 0001067983", { tables: report.tables })).toBeNull();
});

test("rendered company news only qualifies listings actually requested or saved", async () => {
  const catalog: PaneFunctionCatalog = {
    panes: new Map(tickerDetailModule.panes!.map((entry) => [entry.id, entry])),
    paneTemplates: new Map(tickerDetailModule.paneTemplates!.map((entry) => [entry.id, entry])),
    destroy: () => {},
  };
  const ticker = createTestTicker("ABC", "Example Company", { exchange: "NYSE" });
  const dataProvider = createTestDataProvider({
    getTickerFinancials: async (symbol) => createTestFinancials({
      quote: createTestQuote({ symbol, exchangeName: "NASDAQ", listingExchangeName: "NASDAQ" }),
    }),
  });
  for (const [symbol, saved, exchange] of [
    ["ABC", null, ""], ["ABC:NYSE", null, "NYSE"], ["ABC", ticker, "NYSE"],
  ] as const) {
    const ctx = { ...context, dataProvider, store: { loadTicker: async () => saved } } as unknown as MarketContext;
    const resolved = await resolvePaneFunction(catalog, ctx, parsePaneFunctionArgs(["DES", symbol, "--tab", "news"]));
    const payload = await buildDesktopShotPayload(resolved, ctx, symbol, {}, 1200, 720, null, 1, null);
    expect(tickerNewsQuery(payload.tickers[0])?.exchange).toBe(exchange);
  }
});

test("PF uses translated defaults only after stored names, IDs and unambiguous prefixes", async () => {
  const previous = getLanguage();
  try {
    setLanguage("zh-CN");
    const config = createDefaultConfig(":memory:");
    const template = portfolioListModule.paneTemplates!.find((item) => item.shortcut?.prefix === "PF")!;
    const context = { config, layout: config.layout, focusedPaneId: null, activeTicker: null, activeCollectionId: null };
    const arg = "自选列表";
    const open = async () => (await template.createInstance!(context, { arg }))?.params?.collectionId;
    expect(findCollection(config, arg, { prefix: true })).toMatchObject({ id: "watchlist", name: "Watchlist" });
    expect(await open()).toBe("watchlist");
    config.watchlists.push({ id: "one", name: "自选列表一" });
    expect(await open()).toBe("one");
    config.watchlists.push({ id: "two", name: "自选列表二" });
    expect(findCollection(config, arg, { prefix: true })).toBeNull();
    expect(template.shortcut!.argError!(arg, context)?.message).toContain("starts more than one");
    config.watchlists.push({ id: arg, name: "Ideas" });
    expect(await open()).toBe(arg);
    config.watchlists.pop();
    config.watchlists.push({ id: "personal", name: arg });
    expect(await open()).toBe("personal");
    expect(template.shortcut!.argError!(arg, context)).toBeNull();
    expect(getCollectionEntries(config).filter((entry) => entry.kind === "watchlist").map((entry) => entry.displayName))
      .toEqual(["Watchlist", "自选列表一", "自选列表二", arg]);
  } finally {
    setLanguage(previous);
  }
});

test("bare shot PF targets the first non-empty portfolio when default is empty and confirms empty when none hold tickers", async () => {
  const pfPane = portfolioListModule.panes![0]!;
  const pfTemplate = portfolioListModule.paneTemplates!.find((template) => template.shortcut?.prefix === "PF")!;
  const catalog: PaneFunctionCatalog = {
    panes: new Map([[pfPane.id, pfPane]]),
    paneTemplates: new Map([[pfTemplate.id, pfTemplate]]),
    destroy: () => {},
  };
  const baseConfig = createDefaultConfig("/tmp/gloomberb-pf-shot-test");
  const config = {
    ...baseConfig,
    portfolios: [
      { id: "main", name: "Main Portfolio", currency: "USD" },
      { id: "latam-book", name: "latam-book", currency: "USD" },
    ],
    watchlists: [{ id: "watch", name: "Watchlist" }],
  };
  const vale = createTestTicker("VALE", "Vale S.A.", {
    exchange: "NYSE",
    currency: "USD",
    portfolios: ["latam-book"],
    positions: [{ portfolio: "latam-book", shares: 100, avgCost: 11, broker: "manual", currency: "USD" }],
  });
  const watchOnly = createTestTicker("AAPL", "Apple Inc.", {
    exchange: "NASDAQ",
    currency: "USD",
    watchlists: ["watch"],
  });
  const provider = createTestDataProvider({
    getTickerFinancials: async (symbol) => createTestFinancials({
      quote: createTestQuote({ symbol, price: 12.5, currency: "USD" }),
    }),
  });
  const makeContext = (storedTickers: typeof vale[]): MarketContext => ({
    config,
    dataProvider: provider,
    store: {
      loadAllTickers: async () => storedTickers,
      loadTicker: async (symbol: string) => storedTickers.find((t) => t.metadata.ticker === symbol) ?? null,
    },
  }) as unknown as MarketContext;

  // Bare `shot PF` when Main Portfolio is empty and latam-book holds VALE: targets latam-book and loads only its holding.
  const populatedCtx = makeContext([vale, watchOnly]);
  const resolvedPopulated = await resolvePaneFunction(catalog, populatedCtx, parsePaneFunctionArgs(["PF"]));
  const populatedPayload = await buildDesktopShotPayload(resolvedPopulated, populatedCtx, "", {}, 1200, 720, null, 1, null);
  expect(populatedPayload.config.layout.instances[0]?.params?.collectionId).toBe("latam-book");
  expect(populatedPayload.tickers.map((t) => t.metadata.ticker)).toEqual(["VALE"]);

  // Bare `shot PF` when every portfolio is empty (even if a watchlist has tickers): loads no symbols and empty render exits 0.
  const emptyCtx = makeContext([watchOnly]);
  const resolvedEmpty = await resolvePaneFunction(catalog, emptyCtx, parsePaneFunctionArgs(["PF"]));
  const emptyPayload = await buildDesktopShotPayload(resolvedEmpty, emptyCtx, "", {}, 1200, 720, null, 1, null);
  expect(emptyPayload.config.layout.instances[0]?.params?.collectionId).toBe("main");
  expect(emptyPayload.tickers).toEqual([]);
  const assessment = assessPaneScreenshot(
    resolvedEmpty,
    emptyPayload,
    {
      pngBytes: new Uint8Array(),
      visibleText: "Main Portfolio No tickers",
      rows: [],
      loadingStateDetected: false,
      errorStateDetected: false,
      emptyStateDetected: true,
      semanticUi: [{ role: "pane-empty-result", label: "No tickers" }],
    } as Parameters<typeof assessPaneScreenshot>[2],
    "",
    "/tmp/pf-empty.png",
  );
  expect(assessment.usable).toBe(true);
  expect(shotExitCode(assessment, false)).toBe(CLI_EXIT_CODES.ok);
});

test("fund events label scheduled dates without cash until the distribution is declared", () => {
  const exDate = "2099-12-18";
  const actions: CorporateActionsData = {
    symbol: "TEST", splits: [], dividends: [], earnings: [],
    scheduledDividends: [{ kind: "scheduled", exDate, recordDate: exDate, payDate: "2100-01-29" }],
  };
  const rows = () => buildEventRows(actions, null, null, "USD");
  expect(rows()).toMatchObject([{ date: exDate, scheduled: true, recordDate: exDate, payDate: "2100-01-29", value: "—" }]);
  expect(buildNextUp(rows(), { today: "2099-12-10", fund: true }).map(({ label, detail }) => [label, detail])).toEqual([
    ["Next ex", "Scheduled by fund sponsor"], ["Record date", "Scheduled by fund sponsor"], ["Next pay", "Scheduled by fund sponsor"],
  ]);
  actions.declaredDividends = [{ exDate, amount: 1.25 }];
  expect(rows()).toMatchObject([{ date: exDate, declared: true }]);
});

test("NG and EG are recognized economic calendar countries, sparkline survives trailing gap, and confirmed-empty charts exit 0", async () => {
  expect(countriesNotInCalendar("NG", [])).toEqual([]);
  expect(countriesNotInCalendar("EG", [])).toEqual([]);

  // Trailing reporting lag (15 days between BIS last observation and a single latest bank-site point)
  // must not collapse a 1Y daily policy-rate sparkline to 1 point (which rendered blank for IN/SA).
  const dailyWithLag = [
    ...Array.from({ length: 250 }, (_, idx) => ({
      date: new Date(Date.UTC(2026, 2, 25 + idx)),
      close: 5.5,
    })),
    { date: new Date("2026-12-15T00:00:00Z"), close: 6.0 },
  ];
  const resolvedSpark = resolveSparklineHistory(dailyWithLag, "1Y");
  expect(resolvedSpark.length).toBeGreaterThan(200);
  expect(resolvedSpark[0]?.close).toBe(5.5);
  expect(resolvedSpark.at(-1)?.close).toBe(6.0);

  // A chart whose configured series resolved without error but returned no bars reports its empty state cleanly (exit 0).
  const resolvedChart = {
    token: "DES",
    label: "Ticker Detail",
    pane: { id: "new-ticker-detail-pane", name: "Ticker Detail" },
    template: { id: "new-ticker-detail-pane", paneId: "new-ticker-detail-pane", label: "Ticker Detail" },
    capability: { id: "new-ticker-detail-pane", screenshotReadiness: "live-dom" },
    instance: { instanceId: "des-1", paneId: "new-ticker-detail-pane", settings: { activeTabId: "chart" } },
    options: { tab: "chart" },
  } as never;
  const emptyChartText = "No observations in this range";
  const markers = paneStateMarkers(emptyChartText, []);
  const shot = assessPaneScreenshot(
    resolvedChart,
    { financials: [], options: { tab: "chart" } } as never,
    {
      pngBytes: new Uint8Array(),
      visibleText: emptyChartText,
      rows: [],
      reportRows: [],
      visibleKeyValues: [],
      truncationReasons: [],
      truncated: false,
      loadingStateDetected: false,
      errorStateDetected: false,
      errorStateMarkers: [],
      emptyStateDetected: true,
      emptyStateMarkers: markers.empty,
      emptyStateText: [emptyChartText],
      accessGate: null,
      partnerLock: null,
      surfaces: [],
      semanticUi: [
        { role: "chart-data", label: "Chart", metadata: { kind: "chart-composer", symbols: ["DANGCEM:NGX"], rangePreset: "5Y", resolution: "auto", ready: true, projectedPointCount: 0, baseSeries: [] } },
        { role: "report-empty-answer", label: "Chart", metadata: { text: emptyChartText } },
        { role: "pane-empty-result", label: "Chart" },
      ],
    } as never,
    "DANGCEM:NGX",
    "/tmp/dangcem-chart.png",
  );
  expect(shot.usable).toBe(true);
  expect(shotExitCode(shot, false)).toBe(CLI_EXIT_CODES.ok);
  const report = await buildDomPaneReportFromRender(resolvedChart, shot);
  expect(report.data.empty).toBe(false);
  expect(reportFailure(report.data, "fn DES DANGCEM --tab chart", { tables: report.tables })).toBeNull();

  // Corporate actions NO_DATA returns an empty available structure, while NOT_FOUND still fails.
  const emptyActionsProvider = createTestDataProvider({
    getCorporateActions: async () => { throw createProviderMiss("NO_DATA"); },
  });
  expect(await loadCorporateActions(emptyActionsProvider, "DANGCEM", "NGX")).toEqual({
    symbol: "DANGCEM",
    exchange: "NGX",
    dividends: [],
    splits: [],
    earnings: [],
    coverage: { dividends: "available", splits: "available", earnings: "available" },
  });
  const missingActionsProvider = createTestDataProvider({
    getCorporateActions: async () => { throw createProviderMiss("Not a ticker: NOPE.", undefined, { notFound: true }); },
  });
  await expect(loadCorporateActions(missingActionsProvider, "NOPE", "NGX")).rejects.toThrow(/Not a ticker/);
});

test("HK-only functions qualify bare numeric codes to HKEX without breaking multi-market HDS or non-numeric symbols", async () => {
  const registry: PaneFunctionCatalog = {
    panes: new Map([
      ...(holdersModule.panes ?? []).map((pane) => [pane.id, pane] as const),
      ...(optionsPositioningModule.panes ?? []).map((pane) => [pane.id, pane] as const),
    ]),
    paneTemplates: new Map([
      ...(holdersModule.paneTemplates ?? []).map((template) => [template.id, template] as const),
      ...(optionsPositioningModule.paneTemplates ?? []).map((template) => [template.id, template] as const),
    ]),
  };
  const shared3317 = [
    { providerId: "test", symbol: "3317", name: "Powerlong Commercial Management", exchange: "HKEX", currency: "HKD", type: "Common Stock" },
    { providerId: "test", symbol: "3317", name: "Niko Semiconductor Co., Ltd.", exchange: "TPEX", currency: "TWD", type: "Common Stock" },
    { providerId: "test", symbol: "3317", name: "Flying Garden Co., Ltd.", exchange: "JPX", currency: "JPY", type: "Common Stock" },
  ];
  const dataProvider = createTestDataProvider({
    search: async (query) => {
      if (query.startsWith("3317")) return shared3317;
      if (query.startsWith("0700") || query === "700") {
        return [{ providerId: "test", symbol: "0700", name: "Tencent Holdings Limited", exchange: "HKEX", currency: "HKD", type: "Common Stock" }];
      }
      if (query.startsWith("BABA")) {
        return [{ providerId: "test", symbol: "BABA", name: "Alibaba Group Holding Limited", exchange: "NYSE", currency: "USD", type: "ADR" }];
      }
      if (query === "HSI" || query === "^HSI") {
        return [{ providerId: "test", symbol: "^HSI", name: "Hang Seng Index", exchange: "HKEX", currency: "HKD", type: "INDEX" }];
      }
      return [];
    },
    getQuote: async (symbol, exchange) => {
      if (symbol === "BABA" || symbol === "HSI") return createTestQuote({ symbol, listingExchangeName: exchange || "NYSE" });
      if (exchange === "HKEX") return createTestQuote({ symbol, listingExchangeName: "HKEX", exchangeName: "HKEX", currency: "HKD" });
      if (exchange === "JPX") return createTestQuote({ symbol, listingExchangeName: "JPX", exchangeName: "JPX", currency: "JPY" });
      throw createProviderMiss(`Not a ticker: ${symbol}.`, undefined, { notFound: true });
    },
  });
  const context: MarketContext = {
    store: { loadTicker: async () => null, loadAllTickers: async () => [] },
    dataProvider,
    config: createDefaultConfig(":memory:"),
  } as unknown as MarketContext;

  const ccass3317 = await applyListingArgument(registry, context, parsePaneFunctionArgs(["CCASS", "3317"]));
  expect(ccass3317.arg).toBe("3317:HKEX");

  const ccass0700 = await applyListingArgument(registry, context, parsePaneFunctionArgs(["CCASS", "0700"]));
  expect(ccass0700.arg).toBe("0700:HKEX");

  const ccass700 = await applyListingArgument(registry, context, parsePaneFunctionArgs(["CCASS", "700"]));
  expect(ccass700.arg).toBe("0700:HKEX");

  const ccassBaba = await applyListingArgument(registry, context, parsePaneFunctionArgs(["CCASS", "BABA"]));
  expect(ccassBaba.arg).toBe("BABA");

  const ccassExplicit = await applyListingArgument(registry, context, parsePaneFunctionArgs(["CCASS", "3317", "--exchange", "JPX"]));
  expect(ccassExplicit.arg).toBe("3317:JPX");

  const cbbc3317 = await applyListingArgument(registry, context, parsePaneFunctionArgs(["CBBC", "3317"]));
  expect(cbbc3317.arg).toBe("3317:HKEX");

  const cbbcHsi = await applyListingArgument(registry, context, parsePaneFunctionArgs(["CBBC", "HSI"]));
  expect(cbbcHsi.arg).toBe("HSI");

  const hdsCcass3317 = await applyListingArgument(registry, context, parsePaneFunctionArgs(["HDS", "3317", "--view", "ccass"]));
  expect(hdsCcass3317.arg).toBe("3317:HKEX");

  // Multi-market HDS without --view ccass leaves bare 3317 unqualified so the caller asks which venue.
  const hds3317 = await applyListingArgument(registry, context, parsePaneFunctionArgs(["HDS", "3317"]));
  expect(hds3317.arg).toBe("3317");
});

test("the movers list gives a name the cells its figures leave, never past the pane, and exports keep the full name", () => {
  const row = { rank: 1, symbol: "DFLI", name: "Dragonfly Energy Holdings Corp", exchange: "NASDAQ", currency: "USD", price: 4, change: 2.5, changePercent: 173.97,
    volume: 133_700_000, volumeRatio: 6.8, marketCap: 343_440_000 } as MarketMoverRow;
  const nameWidth = (rows?: MarketMoverRow[]) => buildMarketMoverColumns(100, ["POST"], { rows }).find((column) => column.id === "name")!.width;
  expect(nameWidth([row])).toBeGreaterThan(nameWidth());
  for (const width of [66, 82, 100, 125]) expect(getTableWidth(buildMarketMoverColumns(width, ["POST"], { rows: [row] }))).toBeLessThanOrEqual(width);
  const name = buildMarketMoverColumns(100).find((column) => column.id === "name")!;
  expect(renderMarketMoverCell(row, name)).toMatchObject({ text: "Dragonfly Energy Holdings", reportText: "Dragonfly Energy Holdings Corp" });
});
