import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { printCliResult, serializeCliError, serializeCliResult, type CliResultRenderOptions } from "./result";
import { windowTextRows } from "./row-window";
import { printCliError } from "./errors";
import { reportFailure } from "./pane-functions";
import { captureConsole } from "../test-support/console";
import { cliPlainLabel, cliStyles, renderTable, setCliColorEnabledOverride, setCliPlainOverride, setCliWidthOverride } from "../utils/cli-output";
import { withoutControlCharacters } from "../utils/untrusted-text";
import { buildDomPaneReportFromRender, headingRows } from "./pane-functions/dom";
import type { CliGlobalOptions } from "./options";
import { venueMarketLine, captureStatusLine, footerDateText, formatFreshnessLine, paneFooterDelay, paneFooterLineVariants, type ReportFreshness } from "./pane-functions/freshness";
import { inferCadence, trailingPayments } from "../utils/trailing-dividend";
import { fitStatusLine, statusLineCuts, statusLineShortenings, statusLineWithin, wordCuts } from "../utils/status-line-fit";
import { quotesFreshness, valuationFreshness } from "./freshness";
import { atLivePriceEarnings, liveDividendYield } from "../market-data/quotes/live-valuation";
import { quoteHeadlineTime, quoteSessionLabel } from "../market-data/market/status";
import { displayWidth, formatCompact, formatCurrency, formatFixed, formatPercentileRank, formatTradeSize, formatWithDivisor } from "../utils/format";
import { formatCarryPercent } from "../plugins/builtin/derivatives/options/carry";
import { formatScreenValue } from "../plugins/builtin/markets/equity-screener/model";
import { formatFractionPercentCell, roundedPercent } from "./helpers";
import { assessPaneScreenshot, shotExitCode } from "./pane-functions/screenshot-assessment";
import { CLI_EXIT_CODES } from "./exit-codes";
import { freshnessFooterSegment, quoteSourceFooterSegment, reportFooterInfo } from "../plugins/builtin/shared/source-footer";
import { quarterFallbackFooter } from "../plugins/builtin/filings/thirteenf/signals";
import { econStatisticsHeadless } from "../plugins/builtin/macro/econ-statistics/headless";
import { statValueText } from "../plugins/builtin/macro/econ-statistics/defs";
import { STATS } from "../plugins/builtin/macro/econ-statistics/stats";
import type { HeadlessPaneContext } from "../types/plugin";
import { createTestDataProvider, createTestQuote } from "../test-support/data-provider";
import type { PaneFooterSegment } from "../components/layout/pane/footer";
import { combinePaneFooterRegistrations, delayedFooterSegment, fitPaneFooterInfo, footerTimeText, PANE_WARNINGS_ID, savedCopyFooterInfo, savedCopyFooterSegment, totalHintsWidth, paneWarnings, type PaneFooterRegistration } from "../components/layout/pane/footer/model";
import { captureStampFooter } from "../components/layout/pane/capture-stamp";
import { staleFooterSegment } from "../components/layout/pane/status-footer";
import { arePaneNoticesSeen, attachSeenPaneNotices, markPaneNoticesSeen, noticeSubject, resetSeenPaneNoticesForTest } from "../components/pane-notice-seen";
import { planPrompt } from "../components/layout/pane/footer/plan-prompt";
import { tickerQuoteFooterInfo } from "../plugins/builtin/equities/ticker-detail/quote-footer";
import { tapeConnection } from "../plugins/builtin/equities/time-sales/model";
import { buildPortfolioFooterSegments } from "../plugins/builtin/portfolio/portfolio-list/summary";
import { markSavedCopyRefreshing, quoteServedFromSavedCopy } from "../data/saved-copies";
import type { TickerFinancials } from "../types/financials";
import type { TickerRecord } from "../types/ticker";
import { loadingErrorFooterInfo } from "../components/data-table/table-pane";
import { formatReaderSpan, formatReaderTime, parseInstant, pictureClockZone, readerClockZone, readerColumnZoneLabel, resetReaderClockHostZoneForTests, setReaderClockZone, subscribeReaderClockZone, withCellZoneLabel } from "../utils/utc-time";
import { formatClockTime, formatDetailDate, formatDetailTime, formatShortDate, formatWeekdayDay } from "../utils/datetime-format";
import { formatDayTime } from "../utils/day-format";
import { newsTimeCell, newsTimeZoneLabel } from "../plugins/builtin/markets/news/wire/news/row";
import { quoteMonitorRow } from "../plugins/builtin/equities/ticker-detail/quote-monitor/rows";
import { gpuSameDay, gpuTime } from "../plugins/builtin/alt-data/gpu/model";
import { gpuHeadless } from "../plugins/builtin/alt-data/gpu/headless";
import { tickerNewsOrder } from "../plugins/builtin/markets/news";
import { buildNewsColumns, newsTableRows, type NewsColumnId } from "../plugins/builtin/markets/news/wire/news/table";
import { getTableWidth } from "../components/ui/table-layout";
import { formatUpdatedAt } from "../plugins/builtin/markets/fear-greed/format";
import { returnTimeHeader } from "../plugins/builtin/equities/ticker-detail/data-panes/returns-model";
import { returnTableColumns, returnTimeCell } from "../plugins/builtin/equities/ticker-detail/data-panes/returns-pane";
import { checkDataTableUtcHeaders, reportedRows, resolveDataTableClockColumns, resolveDataTableReportedProps } from "../components/ui/data-table";
import { createDataTableCsv } from "../components/data-table/export";
import { renderHeadlessPaneText } from "./pane-functions/headless";
import { getLanguage, setLanguage } from "../i18n";

test("mixed quotes name the venue for each calendar reopen, including the first to reopen", () => {
  const fixtures = [["CL=F", "NYM"], ["GC=F", "CMX"], ["LMT", "NYSE"], ["TLT", "NASDAQ"], ["0883", "HKEX"]] as const;
  const quotes = fixtures.map(([symbol, listingExchangeName]) => createTestQuote({ symbol, listingExchangeName,
    marketState: "CLOSED", lastUpdated: Date.parse("2026-11-27T19:44:59Z") }));
  const now = Date.parse("2026-11-29T06:04:00Z");
  const mixed = quotesFreshness(quotes, { datesEachVenue: true }, now)!;
  expect(mixed.markets?.map(({ market, reopensAt }) => [market, reopensAt])).toEqual([
    ["NYM", "2026-11-29T23:00:00.000Z"], ["CMX", "2026-11-29T23:00:00.000Z"],
    ["US", "2026-11-30T14:30:00.000Z"], ["HKEX", "2026-11-30T01:30:00.000Z"],
  ]);
  expect(formatFreshnessLine(mixed)).toContain("NYM reopens 23:00 UTC");
  const cash = quotesFreshness(quotes.slice(2), { datesEachVenue: true }, now)!;
  expect(formatFreshnessLine(cash)).toContain("HKEX opens Mon 01:30 UTC");
});

test("Shanghai, Shenzhen and Hong Kong reports resume at 13:00 without dating lunch as a close", () => {
  const at = (time: string) => Date.parse(`2026-07-06T${time}+08:00`);
  const listings = [["600519", "SSE"], ["000001", "SZSE"], ["0700", "HKEX"]] as const;
  const quotes = listings.map(([symbol, listingExchangeName]) => createTestQuote({
    symbol, listingExchangeName, marketState: "REGULAR", lastUpdated: at("11:30:00"),
  }));
  for (const quote of quotes) {
    const venue = quote.listingExchangeName!;
    const hk = venue === "HKEX";
    expect(venueMarketLine(venue, at(hk ? "11:59:59" : "11:29:59"))?.state).toBe("open");
    for (const now of [at(hk ? "12:00:00" : "11:30:00"), at("12:59:59")]) {
      const report = quotesFreshness([quote], undefined, now)!;
      expect(report.market).toEqual({ state: "lunch", reopensAt: "2026-07-06T05:00:00.000Z",
        reopensOn: "2026-07-06", reopensTimeZone: hk ? "Asia/Hong_Kong" : "Asia/Shanghai" });
      expect(report.asOfClose).toBeUndefined();
      expect(formatFreshnessLine(report)).toContain("lunch · reopens 05:00 UTC, 13:00");
    }
    expect(venueMarketLine(venue, at("13:00:00"))?.state).toBe("open");
  }
  const mixed = quotesFreshness(quotes, { datesEachVenue: true }, at("11:45:00"))!;
  expect(mixed.markets?.map(m => m.state)).toEqual(["lunch", "lunch", "open"]);
  expect(formatFreshnessLine(mixed)).toContain("HKEX open");
  expect(formatFreshnessLine(mixed)).toContain("SSE lunch · reopens");
  expect(venueMarketLine("HKEX", Date.parse("2026-12-24T12:09:59+08:00"))?.state).toBe("open");
  expect(venueMarketLine("HKEX", Date.parse("2026-12-24T12:10:00+08:00"))?.state).toBe("closed");
  expect(venueMarketLine("SSE", Date.parse("2026-10-01T12:00:00+08:00"))?.state).toBe("closed");
});

test("Tokyo reports lunch from 11:30 to 12:30 on its trading days only, the Nikkei's feed included", () => {
  const at = (time: string, date = "2027-01-12") => Date.parse(`${date}T${time}+09:00`);
  const listings = [["7203", "JPX"], ["^N225", "OSAKA"]] as const;
  const quotes = listings.map(([symbol, listingExchangeName]) => createTestQuote({
    symbol, listingExchangeName, marketState: "REGULAR", lastUpdated: at("11:30:00"),
  }));
  expect(venueMarketLine("JPX", at("11:29:59"))?.state).toBe("open");
  for (const quote of quotes) {
    for (const now of [at("11:30:00"), at("12:29:59")]) {
      expect(quotesFreshness([quote], undefined, now)!.market).toEqual({ state: "lunch",
        reopensAt: "2027-01-12T03:30:00.000Z", reopensOn: "2027-01-12", reopensTimeZone: "Asia/Tokyo" });
    }
  }
  expect(venueMarketLine("JPX", at("12:30:00"))?.state).toBe("open");
  // Mon 11 Jan 2027 is Coming of Age Day.
  expect(venueMarketLine("JPX", at("12:00:00", "2027-01-11"))?.state).toBe("closed");
});

test("Singapore, Kuala Lumpur and Jakarta reports pause at midday, the last two only on a day they printed", () => {
  const breaks = [
    ["SGX", "2027-01-12T12:00:00+08:00", "2027-01-12T05:00:00.000Z"],
    ["BURSAMY", "2027-01-12T13:00:00+08:00", "2027-01-12T06:30:00.000Z"],
    ["JAKARTA", "2027-01-12T12:30:00+07:00", "2027-01-12T06:30:00.000Z"],
  ] as const;
  for (const [listingExchangeName, time, reopensAt] of breaks) {
    const now = Date.parse(time);
    const quote = createTestQuote({ symbol: "1155", listingExchangeName, marketState: "REGULAR", lastUpdated: now - 90 * 60_000 });
    expect(quotesFreshness([quote], undefined, now)!.market).toMatchObject({ state: "lunch", reopensAt });
  }
  // No holidays are listed for Kuala Lumpur: with nothing printed today, the report does not claim a lunch.
  const quiet = createTestQuote({ symbol: "1155", listingExchangeName: "BURSAMY", marketState: "CLOSED",
    lastUpdated: Date.parse("2027-01-11T17:00:00+08:00") });
  expect(quotesFreshness([quiet], undefined, Date.parse("2027-01-12T13:00:00+08:00"))!.market).toBeUndefined();
});

test("Shanghai and Shenzhen quote reports keep the regular close during eligible fixed-price trading", () => {
  const at = (time: string) => Date.parse(`2026-09-30T${time}+08:00`);
  const equity = createTestQuote({ symbol: "600519", listingExchangeName: "SSE", currency: "CNY", instrumentType: "EQUITY",
    marketState: "CLOSED", lastUpdated: at("15:00:00") });
  const etf = { ...equity, symbol: "159919", listingExchangeName: "SZSE", instrumentType: "ETF" };
  const bShare = { ...equity, symbol: "900901", currency: "USD" };
  const index = { ...equity, symbol: "000001", instrumentType: "INDEX" };
  const unknown = { ...equity, instrumentType: undefined };
  for (const quote of [equity, etf]) {
    const report = (time: string) => quotesFreshness([quote], undefined, at(time))!;
    const between = report("15:04:59");
    expect(between.market).toMatchObject({ state: "closed", fixedPriceOpensAt: "2026-09-30T07:05:00.000Z" });
    expect(formatFreshnessLine(between)).toContain("fixed-price trading starts 07:05 UTC, 15:05 Shanghai");
    const post = report("15:05:00");
    expect(post.market?.state).toBe("after-hours");
    expect(post.asOfClose).toBe("2026-09-30");
    expect(formatFreshnessLine(post)).toContain("after-hours fixed-price trading");
    expect(report("15:30:00").market?.state).toBe("closed");
    const later = quotesFreshness([{ ...quote, lastUpdated: at("15:10:00") }], undefined, at("15:31:00"))!;
    expect(later.asOfClose).toBeUndefined();
    expect(later.asOf).toBe("2026-09-30T07:10:00.000Z");
  }
  for (const quote of [bShare, index, unknown]) {
    expect(quotesFreshness([quote], undefined, at("15:15:00"))?.market?.state).toBe("closed");
  }
  const szseIndex = { ...index, symbol: "399001", listingExchangeName: "SZSE" };
  for (const quotes of [[index, equity, szseIndex], [equity, index, szseIndex]]) {
    const report = quotesFreshness(quotes, { datesEachVenue: true }, at("15:15:00"))!;
    expect(report.markets?.find(({ market }) => market === "SSE")).toMatchObject({ state: "after-hours", fixedPrice: true });
  }
});

test("a mixed quote footer does not date all rows with the newest print", () => {
  const now = Date.parse("2026-12-05T05:00:00Z");
  const tokyo = createTestQuote({ symbol: "4502", exchangeName: "JPX", marketState: "CLOSED", dataSource: "delayed", lastUpdated: Date.parse("2026-12-04T06:30:00Z") });
  const london = createTestQuote({ symbol: "VOD", exchangeName: "LSE", marketState: "CLOSED", dataSource: "delayed", lastUpdated: Date.parse("2026-12-04T16:40:00Z") });
  const mixed = quotesFreshness([tokyo, london], undefined, now)!;
  expect(mixed.asOfLabel).toBe("newest observation");
  expect(quoteSourceFooterSegment([tokyo, london], { now })?.parts).toEqual([]);
  expect(quotesFreshness([tokyo], undefined, now)?.asOf).toBe("2026-12-04T06:30:00.000Z");
  expect([tokyo, london].map((quote) => quoteMonitorRow(quote.symbol, quote, now).updatedAt)).toEqual([
    Date.parse("2026-12-04T06:30:00Z"), Date.parse("2026-12-04T16:40:00Z"),
  ]);
});
import type { MarketNewsItem } from "../types/news-source";
import type { Quote } from "../types/financials";
import { AppPersistence } from "../data/app-persistence";
import { TickerRepository } from "../data/ticker-repository";
import { getLoadablePlugins } from "../plugins/catalog";
import { createDefaultConfig } from "../types/config";
import { createTestCliContext } from "../test-support/cli-context";
import { runPaneFunction } from "./pane-functions";
import { DEFAULT_CLI_OPTIONS } from "./options";
import { formatDistributionAmount } from "../utils/format";
import { forwardDividendBasis } from "../utils/forward-dividend";
import { dividendYearAmounts } from "../plugins/builtin/equities/research/event-charts";
import { atRegularSessionPrice, withBridgeAtMarketCap } from "../market-data/quotes/regular-session-valuation";
import { enterpriseValueReconciliationNote } from "../utils/fundamentals";
import { buildDividendMetrics, fetchDividendData, toDividendPayment } from "../plugins/builtin/equities/dividend-yield/client";
import { dividendYieldHeadless, projectDividendYieldHeadless } from "../plugins/builtin/equities/dividend-yield/headless";
import { themesHeadless } from "../plugins/builtin/markets/themes/headless";
import { exportRowsTable, exportTextTable, renderReportCsv, renderReportNdjson } from "./report-tables";
import { chartHeadless } from "../plugins/builtin/equities/chart-composer/headless";
import { serializeHeadlessPaneResult } from "./pane-functions/headless";
import { THEME_PERIODS, type ThemeSummary } from "../api-client/themes";

// The expected times are UTC's: every test reads them there, whatever the host's zone.
beforeEach(() => setReaderClockZone("UTC"));

test("a localized reopen keeps each clock on its own day and leaves report labels intact", () => {
  const now = Date.parse("2026-12-19T12:00:00Z");
  const labels = new Map([["Mon", "周一"], ["Tue", "周二"], ["ET", "美东时间"]]);
  setReaderClockZone("Pacific/Auckland");
  try {
    const line = venueMarketLine("NYSE", now, (label) => labels.get(label) ?? label);
    expect(line?.reopens).toBe("周二 03:30 NZT, 周一 09:30 美东时间");
    expect(line?.reopensShort).toBe("周二 03:30 NZT");
    expect(venueMarketLine("NYSE", now)?.reopens).toBe("Tue 03:30 NZT, Mon 09:30 ET");
  } finally {
    setReaderClockZone("UTC");
  }
});

test("a computed EV moves only by the change in its displayed equity value", () => {
  const quote = createTestQuote({ currency: "USD", price: 99, regularClose: 100, regularChange: 1, listingExchangeName: "NASDAQ",
    regularChangePercent: 1, regularCloseSessionDate: "2026-12-11", marketState: "POST", lastUpdated: Date.parse("2026-12-11T22:00:00Z") });
  const result = atRegularSessionPrice({ quote, fundamentals: {
    marketCapCurrency: "USD", marketCap: 1_000_000, sharesOutstanding: 10_000, enterpriseValue: 1_100_000,
    enterpriseValueCheck: { status: "differs", currency: "USD", computed: 1_100_000, source: 900_000,
      marketCap: 1_000_000, totalDebt: 200_000, cash: 100_000 },
  } });
  expect(result.fundamentals.enterpriseValue).toBe(1_100_000);
  expect(result.fundamentals.enterpriseValueCheck.computed).toBe(result.fundamentals.marketCap + 100_000);
});

test("the enterprise value note reconciles to the same yen cap as the grid", () => {
  const cap = { value: 13.42e12, currency: "JPY", provenance: { kind: "quote" as const } };
  const fundamentals = { marketCapCurrency: "JPY", enterpriseValue: 16.89e12, enterpriseValueCheck: {
    status: "differs" as const, currency: "JPY", computed: 16.57e12, source: 20.06e12, marketCap: 13.38e12,
    totalDebt: 5.75e12, cash: 2.56e12, minorityAndPreferred: 0.32e12,
  } };
  const moved = withBridgeAtMarketCap(fundamentals, cap);
  expect(moved?.enterpriseValue).toBe(16.93e12);
  expect(enterpriseValueReconciliationNote(moved)).toContain("EV 16.93T JPY is market cap 13.42T");
});

test("yen distributions keep fractional split adjustments without giving every row their precision", () => {
  expect(formatDistributionAmount(117, "JPY")).toBe("¥117");
  expect(formatDistributionAmount(16.666668, "JPY")).toBe("¥16.6667");
  const yen = dividendYearAmounts([{ total: 117 }, { total: 16.666668 }], "JPY");
  expect([yen.total(117), yen.amount(117), yen.total(16.666668), yen.amount(16.666668)])
    .toEqual(["117", "¥117", "16.6667", "¥16.6667"]);
  const dollars = dividendYearAmounts([{ total: 1.94 }, { total: 2.0425 }, { total: 1234.5 }], "USD");
  expect([dollars.total(1.94), dollars.total(2.0425), dollars.total(1234.5), dollars.amount(1.94)])
    .toEqual(["1.9400", "2.0425", "1234.5000", "$1.9400"]);
});

test("DVD keeps the issuer notice with its own cash or special payment on a shared ex-date", async () => {
  const regular = "https://www1.hkexnews.hk/listedco/listconews/sehk/2026/0310/2026031000049.pdf";
  const special = "https://www1.hkexnews.hk/listedco/listconews/sehk/2026/0310/2026031000051.pdf";
  const source = { publisher: "HKEXnews", url: regular, scheduleUrl: "https://www1.hkexnews.hk/schedule.pdf" };
  const part = (amount: number, special: boolean, url: string) => ({
    amount, special, type: special ? "Other Special Dividend" : "Final", form: { url, publishedOn: "2026-03-10" },
  });
  const cash = part(2.468, false, regular);
  const extra = part(5.415, true, special);
  const history = async (parts: typeof cash[], amount = 7.883, withSource = false) => fetchDividendData("3750", null, "HKEX", undefined, {
    history: Promise.resolve({ status: "success", data: { summary: null, quote: null, actions: {
      providerId: "gloomberb-cloud", symbol: "3750", currency: "HKD", splits: [], earnings: [],
      dividends: [{ exDate: "2026-04-10", amount, parts, ...(withSource ? { source } : {}) }],
    } } }),
  });
  const data = await history([extra, cash]);
  for (const [type, amount, url] of [["cash", 2.468, regular], ["special", 5.415, special]] as const) {
    const report = projectDividendYieldHeadless(data, { rawArgument: "3750", argument: "3750", symbols: ["3750"], options: { type } });
    expect(report.sections[1]?.rows).toMatchObject([{ type, amount, source: "HKEXnews", sourceUrl: url }]);
  }
  const reversed = await history([cash, extra], 7.883, true);
  expect(reversed.payments.map(row => row.source)).toEqual([source, { publisher: "HKEXnews", url: special }]);

  for (const url of ["javascript:alert(1)", "https://www1.hkexnews.hk.example.com/a", "invalid", ""]) {
    const partial = await history([cash, part(5.415, true, url)], 7.883, true);
    expect(partial.payments.map(row => row.source)).toEqual([source, undefined]);
  }
  expect((await history([part(2.468, false, "")], 2.468, true)).payments[0]?.source).toEqual(source);
  expect((await history([extra, cash], 8, true)).payments).toMatchObject([{ amount: 8, source }]);
});

test("dividend empty messages are local to the requesting view and never relabel a provider failure", async () => {
  const history = Promise.resolve({ status: "success" as const, data: { actions: null, quote: null, summary: null } });
  const noDataMessage = "暂无 80700:HKEX 的分红数据。";
  await expect(fetchDividendData("80700", null, "HKEX", undefined, { history, noDataMessage })).rejects.toThrow(noDataMessage);
  await expect(fetchDividendData("80700", null, "HKEX", undefined, { history })).rejects.toThrow("No dividend data found for 80700");
  const failure = new Error("No dividend data found for 80700");
  await expect(fetchDividendData("80700", null, "HKEX", undefined, {
    history: Promise.reject(failure), noDataMessage,
  })).rejects.toBe(failure);
});

test("dividend exports date each observation and keep cash at its stored precision", () => {
  const asOf = "2026-12-02T21:00:00Z";
  const now = new Date(asOf);
  for (const { dates, prior, latest, count } of [
    { dates: ["2026-11-30", "2026-10-30", "2026-09-30", "2026-08-31"], prior: 0.2715, latest: 0.274, count: 12 },
    { dates: ["2026-12-01", "2026-09-01", "2026-06-02", "2026-03-03"], prior: 1.86, latest: 1.93, count: 4 },
  ]) {
    const payments = dates.map((date, index) => toDividendPayment(date, index === 0 ? latest : prior, "USD")!);
    const estimated = { declaredCurrency: "CAD", basis: "Cash conversion not fixed" };
    payments[1]!.cashEstimate = estimated;
    const summary = {
      trailingAnnualDividendRate: null, trailingAnnualDividendYield: null, forwardAnnualDividendRate: prior * count,
      forwardRateAsOf: dates[0], payoutRatio: 0.5, payoutPeriodEnd: "2026-09-30", exDividendDate: null, dividendDate: null, currency: "USD",
    };
    const metrics = buildDividendMetrics(payments, summary, 60, { now });
    const scheduled = { kind: "scheduled" as const, exDate: "2026-12-18", recordDate: "2026-12-18", payDate: "2027-01-29" };
    const dated = buildDividendMetrics(payments, summary, 60, { now, scheduled });
    expect(dated).toEqual({ ...metrics, scheduled, nextExDividendDate: new Date(scheduled.exDate), nextPayDate: new Date(scheduled.payDate) });
    expect(metrics.forwardRate).toBeCloseTo(latest * count, 10);
    expect(metrics).toMatchObject({ forwardRateAsOf: dates[0], payoutPeriodEnd: "2026-09-30" });
    expect(metrics.forwardYield).toBeCloseTo(latest * count / 60, 10);
    expect(buildDividendMetrics(payments, { ...summary, forwardRateAsOf: "2026-12-31" }, 60, { now }).forwardRate).toBe(prior * count);
    const report = projectDividendYieldHeadless({ metrics, payments, price: 60, priceAsOf: asOf, currency: "USD" },
      { rawArgument: "TEST", argument: "TEST", symbols: ["TEST"], options: {} });
    const [summarySection, history] = report.sections;
    expect(summarySection?.entries?.find((entry) => entry.label === "Payout (TTM diluted EPS)"))
      .toMatchObject({ asOf: "2026-09-30", period: "2026-09-30" });
    expect(history?.rows?.map((row) => row[history.rowAsOfKey!])).toEqual(dates);
    const csv = exportRowsTable(history!.title, history!.columns ?? [], history!.rows ?? [], { rowUnitKey: "currency" });
    expect(csv.rows[1]).toContain(prior);
    expect(csv.rows[1]?.[csv.columns.indexOf("Cash estimate")]).toBe(estimated.basis);
    expect(serializeHeadlessPaneResult(dividendYieldHeadless, report)).toMatchObject({ sections: [
      { entries: expect.arrayContaining([expect.objectContaining({ label: "Payout (TTM diluted EPS)", asOf: "2026-09-30" })]) },
      { rows: expect.arrayContaining([expect.objectContaining({ exDate: dates[1], amount: prior })]) },
    ] });
  }
});

test("thematic exports require a genuine match and identify the basket and price unit", async () => {
  const aggregate = { value: 1, total: 1, covered: 1 };
  const theme: ThemeSummary = { id: "crypto-equities", name: "Crypto-linked equities", description: "", keywords: ["crypto miners"],
    memberCount: 1, present: 1, best: null, worst: null, breadth: aggregate, stale: false,
    returns: Object.fromEntries(THEME_PERIODS.map((period) => [period, aggregate])) as ThemeSummary["returns"] };
  const snapshot = { asOf: "2026-12-02T21:00:00Z", snapshotId: "fixture", stale: false };
  let memberReads = 0;
  const context = { apiClient: {
    getCloudThemes: async () => ({ ...snapshot, themes: [theme] }),
    getCloudThemeMembers: async () => {
      memberReads += 1;
      return { ...snapshot, theme, members: [{ symbol: "TEST", name: "Test Inc", price: 10, present: true, stale: false, exchange: "NYSE",
        changePercent: 1, return1WPercent: 1, return1MPercent: 1, return3MPercent: 1, returnYtdPercent: 1,
        asOf: { price: "2026-12-02" }, extendedSession: "POST", extendedPrice: 11, extendedChangePercent: 10 }] };
    },
  } } as unknown as HeadlessPaneContext;
  const load = (argument: string) => themesHeadless.load({ rawArgument: argument, argument, symbols: [], options: {} }, context);
  await expect(load("REITs")).rejects.toThrow('No thematic basket matches "REITs".');
  await expect(load("minerz")).rejects.toThrow("Close matches: Crypto-linked equities.");
  expect(memberReads).toBe(0);
  for (const query of [theme.id, theme.name, "miners"]) {
    const result = await load(query);
    const csv = exportRowsTable("Theme", result.columns ?? [], result.rows);
    expect(csv.columns).toContain("After Hours (USD)");
    expect(csv.rows[0]?.[csv.columns.indexOf("Theme")]).toBe(theme.name);
    expect(csv.rows[0]?.[csv.columns.indexOf("After Hours (USD)")]).toBe(11);
    expect(serializeHeadlessPaneResult(themesHeadless, result)).toMatchObject({ rows: [{ theme: theme.name }] });
  }
});

test("a future dividend date is not a declaration on its own", () => {
  const asOf = "2027-03-30";
  const options = { currency: "JPY", now: new Date("2026-12-02") };
  expect(forwardDividendBasis(asOf, options)).toBe("annualized from the next distribution, ex 2027-03-30");
  expect(forwardDividendBasis(asOf, { ...options, declared: [] })).toBe("annualized from the forecast distribution, ex 2027-03-30");
  expect(forwardDividendBasis(asOf, { ...options, declared: [{ exDate: asOf, amount: 70, payDate: "2027-06-08" }] }))
    .toBe("annualized from the declared ¥70 payable 2027-06-08, ex 2027-03-30");
  expect(forwardDividendBasis("2026-09-29", options)).toBe("latest distribution annualized, as of 2026-09-29");
});

describe("pane warnings", () => {
  const footerOf = (...registrations: PaneFooterRegistration[]) => (
    combinePaneFooterRegistrations(new Map(registrations.map((registration, index) => [`part-${index}`, registration])))
  );
  const words = (info: readonly PaneFooterSegment[]) => info.map((segment) => segment.parts.map((part) => part.text).join(" "));
  const warnings = (footer: ReturnType<typeof footerOf>) => footer.info.filter((segment) => segment.icon === "warning");
  const toned = (id: string, text: string, more: Partial<PaneFooterSegment> = {}): PaneFooterSegment => (
    { id, parts: [{ text, tone: "warning" }], ...more });
  const noticeRegistration = (...notes: string[]): PaneFooterRegistration => ({
    order: -10, info: [{ id: "notices", icon: "warning", label: "Data warnings", notes, parts: [{ text: "⚠", tone: "warning" }] }] });

  test("every registration's warnings fold into one icon at the end of the row, each said once", () => {
    const footer = footerOf(
      noticeRegistration("Volume is the primary listing's only.", "Price history is out of date."),
      { info: [{ id: "source", parts: [{ text: "ICE", tone: "muted" }] }, toned("history", "stale history")] },
      { info: [staleFooterSegment("Price history is out of date."), toned("gap", "3 of 12 unavailable", { notice: "3 of 12 quotes could not be loaded." })],
        hints: [{ id: "r", key: "r", label: "efresh" }] },
    );
    expect(words(footer.info)).toEqual(["ICE", "⚠"]);
    expect(footer.info.at(-1)).toMatchObject({ id: PANE_WARNINGS_ID, icon: "warning", shortcut: "!" });
    expect(footer.info.at(-1)!.notes).toEqual([
      "Volume is the primary listing's only.", "Price history is out of date.", "3 of 12 quotes could not be loaded."]);
    expect(footer.hints).toHaveLength(1);
  });

  test("a warning's words never reach the row unless the segment says why they stay", () => {
    // Every word in a warning's tone, from a built-in or an external plugin, is a sentence behind the icon.
    for (const tone of ["warning", "negative"] as const) {
      for (const text of ["stale", "partial", "cached", "refresh failed", "UPSTREAM_ERROR", "4 funds not read"]) {
        const footer = footerOf({ info: [{ id: "x", parts: [{ text, tone }] }] });
        expect(words(footer.info)).toEqual(["⚠"]);
        const [note = ""] = warnings(footer)[0]!.notes!;
        expect(note).toMatch(/^[A-Z0-9].* .*\.$/);
        expect(note).not.toMatch(/[A-Z]{3,}_/);
      }
    }
    // The data's date stays, in the row's own tone; what is wrong with it does not.
    const dated = footerOf({ info: [toned("as-of", "as of 2026-10-16", { asOf: true })] });
    expect(dated.info[0]!.parts).toEqual([{ text: "as of 16 Oct 2026", tone: "muted" }]);
    expect(warnings(dated)[0]!.notes).toEqual(["This pane's data is out of date: as of 16 Oct 2026."]);
    // The reader must act, or typed something: those keep their words, beside the icon of any other warning.
    const footer = footerOf({ info: [
      toned("account", "Accounts unavailable: sign in again", { inWords: "act-now" }),
      toned("lookup", "ZZZZ not found", { inWords: "answer" }),
      toned("stale", "stale"),
    ] });
    expect(words(footer.info)).toEqual(["Accounts unavailable: sign in again", "ZZZZ not found", "⚠"]);
    expect(warnings(footer)[0]!.notes).toEqual(["This pane's data is out of date."]);
  });

  test("upgrade prompts, Pro locks and the delay clock are left as they are", () => {
    const upgrade = () => {};
    const info: PaneFooterSegment[] = [
      delayedFooterSegment({ id: "delay", detail: "Prices are 15 minutes delayed", delay: "15m", onPress: upgrade }),
      toned("more", "12 more with Pro", { inWords: "plan", onPress: upgrade }),
      toned("preview", "Pro preview", { onPress: upgrade }),
    ];
    const footer = footerOf({ info });
    expect(footer.info).toEqual(info);
    expect(footer.pictureInfo).toBeUndefined();
    // A request refused for its plan: the code that ends its message is for a machine.
    const refused = footerOf({ info: loadingErrorFooterInfo(false, "This research requires Gloom Pro. pro_required") }, { info });
    expect(words(refused.info)).toEqual(["This research requires Gloom Pro.", ...words(info)]);
  });

  test("a sentence that asks for a sign-in or a plan leaves the asking part in the row, once", () => {
    const cut = "Signed out, Gloom Cloud sends a filing's first 1,000 lines: 30 Sep 2026 is 1,000 of 3,856, in the filing's order, not the largest. Sign in for the whole book.";
    const short = [{ text: "First 1,000 lines · Sign in for all", tone: "warning" as const }];
    const notices = noticeRegistration(cut, cut.replace("30 Sep", "30 Jun"), "2 lines could not be matched.");
    notices.info![0]!.row = { parts: short, variants: [[{ text: "Sign in for all", tone: "warning" }]] };
    const fund = footerOf(notices);
    expect(fund.info[0]).toMatchObject({ inWords: "plan", parts: short });
    expect(words(fund.info)).toEqual(["First 1,000 lines · Sign in for all", "⚠"]);
    // The whole sentence is a note, after what is wrong.
    expect(fund.info.at(-1)!.notes).toEqual(["2 lines could not be matched.", cut, cut.replace("30 Sep", "30 Jun")]);
    expect(fund.info.at(-1)!.explains).toHaveLength(2);
    // Whoever wrote it: a notice without a short form, a server's refusal, a warning segment, another language.
    for (const [sentence, row] of [
      ["Newest 5 of 40 sessions bought. Gloom Pro shows every one since 3 Mar.", "Gloom Pro shows every one since 3 Mar"],
      ["Pro preview: depth 2. Upgrade for four hops and the full graph.", "Upgrade for four hops and the full graph"],
      ["Too many 13F reads without signing in: try again in 30 s, or sign in to lift the limit", "sign in to lift the limit"],
      ["2026年9月30日 按申报顺序显示前 1,000 条。未登录时每份申报最多显示 1,000 条，登录后可查看全部持仓。", "登录后可查看全部持仓"],
    ] as const) {
      for (const registration of [noticeRegistration(sentence), { info: loadingErrorFooterInfo(false, sentence) }]) {
        const footer = footerOf(registration);
        expect(footer.info[0]).toMatchObject({ inWords: "plan", parts: [{ text: row, tone: "warning" }] });
        expect(footer.info.at(-1)!.explains).toEqual(footer.info.at(-1)!.notes);
      }
    }
    // The pane already asks: the row does not ask again.
    expect(words(footerOf(noticeRegistration("Filing cutoff needs Gloom Pro; showing the latest disclosures."),
      { info: [toned("preview", "Pro preview", { inWords: "plan" })] }).info)).toEqual(["Pro preview", "⚠"]);
    // A session that ended is for the reader to mend, so it still warns; an analyst's upgrade asks for nothing.
    const session = footerOf(noticeRegistration("Schwab needs you to sign in again. Reconnect it in Gloom."));
    expect(session.info[0]).toMatchObject({ inWords: "act-now" });
    expect(session.info.at(-1)!.parts[0]!.tone).toBe("warning");
    expect(words(footerOf(noticeRegistration("One analyst upgrade to Buy has no date.")).info)).toEqual(["⚠"]);
  });

  test("a prompt the row does not say is behind the icon, whatever else the row asks", () => {
    const venues = "Sign in to see every venue.";
    const asking = footerOf({ info: [toned("preview", "Pro preview", { inWords: "plan" })] }, noticeRegistration(venues));
    expect(words(asking.info)).toEqual(["Pro preview", "⚠"]);
    expect(asking.info.at(-1)).toMatchObject({ notes: [venues], explains: [venues], parts: [{ tone: "muted" }] });
    // A lock in two words asks as a sentence does.
    expect(words(footerOf({ info: [toned("lock", "partial list")] }, noticeRegistration(venues)).info)).toEqual(["partial list", "⚠"]);
    // Two that say different things: the first in the row, the other in the icon.
    const two = footerOf(noticeRegistration(venues, "Upgrade to Pro for four hops."));
    expect(words(two.info)).toEqual([venues, "⚠"]);
    expect(two.info.at(-1)!.notes).toEqual(["Upgrade to Pro for four hops."]);
    // Words kept beside a plan's data that ask for nothing do not stand in for a prompt.
    for (const segment of [
      delayedFooterSegment({ id: "delay", detail: "15m delayed", delay: "15m", showLabel: true }),
      toned("tile", "Delayed 15m", { inWords: "plan" }),
      toned("quota", "3 of 5 questions left today", { inWords: "plan" }),
    ]) {
      expect(words(footerOf({ info: [segment] }, noticeRegistration(venues)).info)).toEqual([venues, ...words([segment])]);
    }
  });

  test("a name or a rating that reads like a plan asks for nothing", () => {
    for (const sentence of [
      "The filing's pro forma revenue is missing.", "Compared with Pro forma revenue, two quarters are missing.",
      "Earnings on Pro Medicus are out of date.", "The merger with Pro-Dex has no price.", "Coverage with Plus Therapeutics ended.",
      "Two analysts upgrade to Buy without a date.", "Upgrade to Overweight on 3 Mar has no source.",
    ]) {
      expect(planPrompt(sentence)).toBeNull();
      const footer = footerOf(noticeRegistration(sentence));
      expect(words(footer.info)).toEqual(["⚠"]);
      expect(footer.info[0]!.parts[0]!.tone).toBe("warning");
    }
    for (const sentence of ["Upgrade to Pro for the full history.", "Every venue needs Plus or Pro.", "With Gloom Pro the list is complete.",
      "Older sessions come with Pro.", "Upgrade for four hops.", "Sign in to see every venue."]) {
      expect(planPrompt(sentence)?.reason).toBe("plan");
    }
  });

  test("rows that are out of date light the icon though a source line says them in plain words", () => {
    const line = (freshness: Partial<ReportFreshness>) => footerOf({ info: [
      freshnessFooterSegment({ source: "BIS", asOf: null, ...freshness } as ReportFreshness),
    ] }).info.at(-1)!;
    const stale = line({ status: "stale", staleCount: 13, observationCount: 22 });
    expect(stale).toMatchObject({ notes: ["Out of date rows: 13 of 22."], label: "Data warnings", parts: [{ tone: "warning" }] });
    expect(stale.explains).toBeUndefined();
    const nominal = line({ status: "delayed", nominalCount: 2, observationCount: 22 });
    expect(nominal).toMatchObject({ label: "Notes", parts: [{ tone: "muted" }] });
  });

  test("what explains the pane follows the warnings and never turns the icon yellow", () => {
    const method: PaneFooterSegment = { id: "method", notice: "~ marks a volatility worked out from the bid and ask.", parts: [{ text: "~ IV filled", tone: "muted" }] };
    const notes = footerOf({ info: [method] });
    expect(words(notes.info)).toEqual(["⚠"]);
    expect(notes.info[0]).toMatchObject({ label: "Notes", parts: [{ tone: "muted" }], explains: notes.info[0]!.notes! });
    // One that the pane sent among its notices, and a warning beside them.
    const given = noticeRegistration("Returns exclude cash distributions.", "Price history is out of date.");
    given.info![0]!.explains = ["Returns exclude cash distributions."];
    const both = footerOf({ info: [method] }, given).info[0]!;
    expect(both).toMatchObject({ label: "Data warnings", parts: [{ tone: "warning" }] });
    expect(both.notes).toEqual(["Price history is out of date.", ...both.explains!]);
    expect(new Set(both.explains)).toEqual(new Set(["Returns exclude cash distributions.", method.notice!]));
    // Reading the warnings is enough: a note, there or new, leaves the icon as it is.
    markPaneNoticesSeen(paneWarnings(both));
    const later = footerOf({ info: [method, { ...method, id: "dash", notice: "A dash means that no forecast was published." }] }, given).info[0]!;
    expect(later.notes).toHaveLength(4);
    expect(arePaneNoticesSeen(paneWarnings(later))).toBe(true);
    expect(arePaneNoticesSeen(later.notes!)).toBe(false);
    // The same words with a warning's tone anywhere are a warning.
    expect(footerOf({ info: [method, toned("method-failed", "~ IV filled", { notice: method.notice })] }).info[0]!.explains).toBeUndefined();
  });

  test("a saved copy warns only once its refresh has failed", () => {
    const at = Date.parse("2026-12-28T15:00:00Z");
    const opening = footerOf({ info: savedCopyFooterInfo([at], true) }).info.at(-1)!;
    expect(opening.parts[0]!.tone).toBe("muted");
    expect(opening.notes![0]).toMatch(/^This pane shows a saved copy from .* until it has refreshed\.$/);
    const failed = footerOf({ info: savedCopyFooterInfo([at], false) }).info.at(-1)!;
    expect(failed.parts[0]!.tone).toBe("warning");
    expect(failed.notes![0]).toMatch(/^This pane could not refresh, so it shows a saved copy from /);
    // A pane that only says it is stale says less than a failed refresh, and more than one still on its way.
    expect(footerOf({ info: [staleFooterSegment()] }, { info: savedCopyFooterInfo([at], false) }).info.at(-1)!.notes).toEqual(failed.notes!);
    const waiting = footerOf({ info: [staleFooterSegment()] }, { info: savedCopyFooterInfo([at], true) }).info.at(-1)!;
    expect(waiting).toMatchObject({ notes: ["This pane's data is out of date.", ...opening.notes!], parts: [{ tone: "warning" }] });
    // Two copies are one sentence: the failed one, however old the other is.
    const two = footerOf({ info: savedCopyFooterInfo([at - 3_600_000], true) }, { info: savedCopyFooterInfo([at], false) }).info.at(-1)!;
    expect(two.notes).toEqual(failed.notes!);
  });

  test("a watchlist's saved quotes warn once their refresh has failed, and say nothing once they are fresh", () => {
    const savedAt = Date.parse("2026-12-28T15:00:00Z");
    const copy = quoteServedFromSavedCopy(createTestQuote({ symbol: "AAPL" }), savedAt);
    const listed = (...quotes: ReturnType<typeof createTestQuote>[]) => footerOf({ info: buildPortfolioFooterSegments({
      accountState: null, isPortfolioTab: false, refreshingSize: 0,
      financialsMap: new Map(quotes.map((quote) => [quote.symbol, { quote } as TickerFinancials])),
      sortedTickers: quotes.map((quote) => ({ metadata: { ticker: quote.symbol } }) as TickerRecord),
      totals: { hasPositions: false, watchlistCount: quotes.length } as Parameters<typeof buildPortfolioFooterSegments>[0]["totals"],
    }) }).info.at(-1);
    expect(listed(markSavedCopyRefreshing(copy))).toMatchObject({ icon: "warning", parts: [{ tone: "muted" }] });
    expect(listed(copy)).toMatchObject({ parts: [{ tone: "warning" }], notes: [expect.stringMatching(/^This pane could not refresh, so it shows a saved copy from /)] });
    // One that failed among others still on their way is enough.
    expect(listed(markSavedCopyRefreshing(copy), { ...copy, symbol: "MSFT" })?.parts[0]!.tone).toBe("warning");
    expect(listed(createTestQuote())?.icon).toBeUndefined();
  });

  test("a tape says in words that it dropped only when it was live and its market trades", () => {
    const tape = (state: Partial<Parameters<typeof tapeConnection>[0]>) => tapeConnection({
      connected: true, interrupted: false, wasLive: true, trading: true, snapshotOnly: false, ...state });
    expect(tape({})).toBe("live");
    expect(tape({ connected: false })).toBe("dropped");
    expect(tape({ interrupted: true })).toBe("dropped");
    // The market closed, a tape that was never live, a still picture: there is nothing to act on.
    expect(tape({ connected: false, trading: false })).toBe("snapshot");
    expect(tape({ connected: false, wasLive: false })).toBe("snapshot");
    expect(tape({ interrupted: true, wasLive: false })).toBe("live");
    expect(tape({ connected: false, snapshotOnly: true })).toBe("snapshot");
  });

  const memoryStore = () => {
    const saved = new Map<string, unknown>();
    return {
      get: (owner: string, key: string) => (saved.has(`${owner}/${key}`) ? { value: saved.get(`${owner}/${key}`) } : null),
      set: (owner: string, key: string, value: unknown) => { saved.set(`${owner}/${key}`, JSON.parse(JSON.stringify(value))); },
    } as unknown as Parameters<typeof attachSeenPaneNotices>[0];
  };

  test("what is wrong with one listing's quote is read for that listing alone, and a limit of every listing once", () => {
    const store = memoryStore();
    resetSeenPaneNoticesForTest();
    attachSeenPaneNotices(store);
    const old = Date.parse("2026-12-22T21:00:00Z");
    const delisting = { status: "delisted" as const, lastTradeDate: "2026-12-22", historyStart: "2010-01-04" };
    const limit = "No surprise shown: EPS and estimate may differ in basis.";
    for (const state of [{}, { delisting }]) {
      resetSeenPaneNoticesForTest();
      attachSeenPaneNotices(memoryStore());
      const icon = (symbol: string) => footerOf(
        { info: tickerQuoteFooterInfo(createTestQuote({ symbol, exchangeName: "NASDAQ", lastUpdated: old, ...state }), null) }).info.at(-1)!;
      // Two bare symbols that say the same words.
      expect(icon("AAPL").notes).toEqual(icon("MSFT").notes!);
      expect(arePaneNoticesSeen(paneWarnings(icon("AAPL")))).toBe(false);
      markPaneNoticesSeen(paneWarnings(icon("AAPL")));
      expect(arePaneNoticesSeen(paneWarnings(icon("AAPL")))).toBe(true);
      expect(arePaneNoticesSeen(paneWarnings(icon("MSFT")))).toBe(false);
    }
    // The pane names its listing for every other warning, and a hook's notice says which of them are its data's state.
    const pane = (about: string, history = "Price history is out of date.") => {
      const notices = noticeRegistration(limit, history);
      notices.info![0]!.states = [history];
      return paneWarnings(footerOf(notices, { about, info: [toned("fundamentals", "stale fundamentals")] }).info.at(-1));
    };
    markPaneNoticesSeen(pane("AAPL"));
    const other = pane("MSFT");
    expect(other.map((warning) => arePaneNoticesSeen([warning]))).toEqual([true, false, false]);
    // Back on the first, after a restart too, it stays read.
    resetSeenPaneNoticesForTest();
    attachSeenPaneNotices(store);
    markPaneNoticesSeen(pane("AAPL"));
    resetSeenPaneNoticesForTest();
    attachSeenPaneNotices(store);
    expect(arePaneNoticesSeen(pane("AAPL"))).toBe(true);
    expect(arePaneNoticesSeen(pane("MSFT"))).toBe(false);
  });

  test("two listings never share what was read of them, while a count or a date may move", () => {
    const listings = ["MAR", "MAY", "SUN", "0700", "7203", "CAT", "CATS", "2020", "1928", "BRK.A", "BRK.B", "0700:HKEX", "7203.T", "600519", "A:NYSE"];
    for (const sentence of ["{} history is out of date.", "The quote for {} is out of date.", "{}: no quote.", "2 of 12 quotes failed: {}"]) {
      expect(new Set(listings.map((code) => noticeSubject(sentence.replace("{}", code)))).size).toBe(listings.length);
    }
    for (const [one, other] of [
      ["1 quote is out of date.", "3 quotes are out of date."], ["Sources close at 4:00 PM.", "Sources close at 9:30 AM."],
      ["3 ETFs are left out.", "1 ETF is left out."], ["Out of date since 16 Oct 2026.", "Out of date since 2 May 2025."],
      ["No filings since 2019.", "No filings since 2021."], ["1200 of 5000 rows are missing.", "900 of 5000 rows are missing."],
      ["Last read on Sun 27 Dec.", "Last read on Tue 29 Dec."], ["$4,500 is not converted.", "$12.5K is not converted."],
    ] as const) {
      expect(noticeSubject(one)).toBe(noticeSubject(other));
    }
  });

  test("a warning read once stays read through a restart and a moved count, and a new one does not", () => {
    const store = memoryStore();
    resetSeenPaneNoticesForTest();
    const read = ["3 of 12 quotes could not be loaded.", "The options chain is an old snapshot, from 16 Oct.", "The quote for 0700:HKEX is out of date."];
    attachSeenPaneNotices(store);
    expect(arePaneNoticesSeen(read)).toBe(false);
    markPaneNoticesSeen(read);
    resetSeenPaneNoticesForTest();
    expect(arePaneNoticesSeen(read)).toBe(false);
    attachSeenPaneNotices(store);
    expect(arePaneNoticesSeen(read)).toBe(true);
    expect(arePaneNoticesSeen(["1 of 12 quotes could not be loaded.", "The options chain is an old snapshot, from 2 Nov."])).toBe(true);
    expect(arePaneNoticesSeen(["1 quote is out of date."])).toBe(false);
    markPaneNoticesSeen(["1 quote is out of date."]);
    expect(arePaneNoticesSeen(["4 quotes are out of date."])).toBe(true);
    // Another listing, or one new warning among read ones, asks again.
    expect(arePaneNoticesSeen(["The quote for 0005:HKEX is out of date."])).toBe(false);
    expect(arePaneNoticesSeen([...read, "Price history is out of date."])).toBe(false);
  });

  test("pictures and reports of a pane keep each warning in words", () => {
    const footer = footerOf({ info: [
      { id: "source", parts: [{ text: "ICE", tone: "muted" }] },
      toned("gap", "3 of 12 unavailable", { notice: "3 of 12 quotes could not be loaded." }),
    ] }, noticeRegistration("Volume is the primary listing's only."));
    const picture = captureStampFooter(footer, "29 Dec 2026 14:00");
    expect(words(picture.info)).toEqual(["ICE", "3 of 12 unavailable", "29 Dec 2026 14:00", "⚠"]);
    expect(picture.info.at(-1)!.notes).toEqual(["Volume is the primary listing's only."]);
    expect(paneFooterLineVariants({ source: "ICE", status: "stale", asOf: "2026-12-02T18:00:00Z", retrievedAt: "2026-12-29T08:00:00Z" })[0])
      .toContain("stale");
  });
});

test("capture footers keep the delay clock without reciting each exchange or naming our feed", () => {
  const freshness: ReportFreshness = { source: "Gloom Cloud", status: "delayed", delayMinutes: 15,
    retrievedAt: "2026-12-03T08:00:00Z", asOf: "2026-12-02T18:00:00Z", venueSessions: [
      { market: "JPX", date: "2026-12-02", close: true },
      { market: "LSE", date: "2026-12-02", close: true },
    ] };
  expect(paneFooterLineVariants(freshness)).toEqual(["Wed 2 Dec 2026"]);
  expect(paneFooterLineVariants(freshness, { includeDefaultSource: true })).toEqual(["Gloom Cloud · Wed 2 Dec 2026", "Wed 2 Dec 2026"]);
  expect(paneFooterLineVariants({ ...freshness, asOf: "2026-12-03T07:00:00Z" })).toEqual([]);
  expect(paneFooterLineVariants({ ...freshness, asOf: "2026-12-03T07:00:00Z" }, { includeDefaultSource: true })).toEqual(["Gloom Cloud"]);
  expect(paneFooterLineVariants({ ...freshness, venueSessions: undefined, asOf: "2026-12-03T07:00:00Z" },
    { includeDefaultSource: true })[0]).toContain("Thu 3 Dec 2026 07:00 UTC");
  expect(paneFooterDelay(freshness)?.delay).toBe("15m");
  // A labelled timestamp (newest story) stays visible on the retrieval date too.
  const newsFreshness: ReportFreshness = {
    source: "Gloom Cloud",
    status: "delayed",
    delayMinutes: 720,
    asOfLabel: "newest story",
    asOf: "2026-12-03T01:30:00Z",
    retrievedAt: "2026-12-03T08:00:00Z",
  };
  expect(footerDateText(newsFreshness)).toContain("newest story");
  expect(paneFooterDelay(newsFreshness)?.detail).toBe("12 h delayed");
});

test("an extra payment weeks after an annual dividend does not misclassify the payer as semi-annual", () => {
  const payments = [
    { exDate: new Date("2021-05-03T00:00:00Z"), amount: 1.946 },
    { exDate: new Date("2022-05-04T00:00:00Z"), amount: 1.747 },
    { exDate: new Date("2022-05-26T00:00:00Z"), amount: 0.297 },
    { exDate: new Date("2023-05-30T00:00:00Z"), amount: 1.903 },
    { exDate: new Date("2024-05-07T00:00:00Z"), amount: 2.037 },
    { exDate: new Date("2025-05-05T00:00:00Z"), amount: 2.212 },
    { exDate: new Date("2026-05-04T00:00:00Z"), amount: 2.422 },
  ];
  const asOf2023 = new Date("2023-12-06T00:00:00Z");
  expect(inferCadence(payments, asOf2023)).toBe("annual");
  const trailing = trailingPayments(payments, asOf2023);
  expect(trailing.cadence).toBe("annual");
  expect(trailing.perYear).toBe(1);
  expect(trailing.counted).toHaveLength(1);
});

const baseOptions: CliGlobalOptions = {
  format: "text",
  quiet: false,
  color: null,
  plain: null,
  refresh: false,
  dryRun: false,
  yes: false,
};

describe("serializeCliResult", () => {
  test("localized report cells export raw numeric values and ignore display language", () => {
    const previous = getLanguage();
    try {
      const rows = [{ value: 4_780_000_000_000, shares: 14_532_000_000, money: 4_780_000_000_000, tiny: 0.000123456789 }];
      const columns = [
        { key: "value", header: "Value", format: (value: unknown) => formatCompact(Number(value), { locale: getLanguage() }) },
        { key: "shares", header: "Shares", format: (value: unknown) => formatCompact(Number(value), { locale: getLanguage() }) },
        { key: "money", header: "Money", format: (value: unknown) => `${formatCompact(Number(value), { locale: getLanguage() })} USD` },
        { key: "tiny", header: "Tiny" },
      ];
      const encoded: Record<string, { csv: string; ndjson: string }> = {};
      for (const language of ["en", "zh-CN", "zh-TW"] as const) {
        setLanguage(language);
        expect(columns[0]!.format(rows[0]!.value)).toBe(language === "en" ? "4.78T" : language === "zh-CN" ? "4.78万亿" : "4.78萬億");
        const table = exportRowsTable("Localized", columns, rows);
        expect(table.rows).toEqual([[4_780_000_000_000, 14_532_000_000, 4_780_000_000_000, 0.000123456789]]);
        encoded[language] = {
          csv: renderReportCsv({ tables: [table], footer: [] }),
          ndjson: renderReportNdjson({ tables: [table], footer: [] }),
        };
      }
      expect(encoded["zh-CN"]).toEqual(encoded.en);
      expect(encoded["zh-TW"]).toEqual(encoded.en);
      expect(encoded.en!.csv).toContain("4780000000000,14532000000,4780000000000,0.000123456789");
      expect(encoded.en!.ndjson).toContain('"Value":4780000000000');
      expect(encoded.en!.ndjson).toContain('"Shares":14532000000');

      setLanguage("zh-CN");
      const rendered = exportTextTable("Rendered", ["Value", "Other"], [[
        { text: "4.78万亿", value: 4_780_000_000_000 },
        { text: "1.01萬億", value: 1_010_000_000_000 },
      ]]);
      expect(rendered.rows).toEqual([[4_780_000_000_000, 1_010_000_000_000]]);
    } finally {
      setLanguage(previous);
    }
  });

  test("machine envelopes, report parameters and precision stay identical across display languages", () => {
    const previous = getLanguage();
    try {
      const data = [{ symbol: "AAPL", at: "2026-12-31T23:59:00Z", amount: 4_780_000_000_000, precision: 123456.789123, ratio: 0.000123456789 }];
      const metadata = { report: "valuation", range: "1Y", interval: "1d", limit: 50, sort: "amount", adjusted: true, filters: ["US", "USD"] };
      const columns = [
        { key: "symbol", header: "Symbol" },
        { key: "at", header: "Time UTC", format: (value: unknown) => formatDayTime(String(value), "Asia/Hong_Kong") },
        { key: "amount", header: "Amount", format: (value: unknown) => formatCompact(Number(value), { locale: getLanguage() }) },
        { key: "precision", header: "Precision" },
        { key: "ratio", header: "Ratio" },
      ];
      const outputs: Record<string, { json: string; csv: string; ndjson: string }> = {};
      for (const language of ["en", "zh-CN", "zh-TW"] as const) {
        setLanguage(language);
        const result = { data, metadata };
        const options = { ...baseOptions, format: "json" as const };
        outputs[language] = {
          json: serializeCliResult(result, options, { columns }),
          csv: serializeCliResult(result, { ...baseOptions, format: "csv" }, { columns }),
          ndjson: serializeCliResult(result, { ...baseOptions, format: "ndjson" }, { columns }),
        };
      }
      expect(outputs["zh-CN"]).toEqual(outputs.en);
      expect(outputs["zh-TW"]).toEqual(outputs.en);
      const envelope = JSON.parse(outputs.en!.json);
      expect(envelope.metadata).toEqual(metadata);
      expect(envelope.data[0]).toEqual(data[0]);
      expect(envelope.columns.map((column: { key: string }) => column.key)).toEqual(["symbol", "at", "amount", "precision", "ratio"]);
      expect(outputs.en!.csv).toContain("2026-12-31T23:59:00Z");
      expect(outputs.en!.csv).toContain("123456.789123,0.000123456789");
      expect(outputs.en!.ndjson).toContain('"precision":123456.789123,"ratio":0.000123456789');
    } finally {
      setLanguage(previous);
    }
  });

  test("printable text drops control characters without changing structured data", () => {
    const headline = "Sample\u0000\u0007\u0084 story";
    const heading = "Daily\u000b report";
    const result = { data: [{ headline }] };
    const text = serializeCliResult(result, baseOptions, { heading, details: () => "First\n\tsecond\u009f\u007f" });
    expect(text).toContain("Daily report");
    expect(text).toContain("Sample story");
    expect(text).toContain("First\n\tsecond");
    expect(text).not.toMatch(/[\u0000-\u0008\u000b-\u001a\u001c-\u001f\u007f-\u009f]/);
    const json = serializeCliResult(result, { ...baseOptions, format: "json" });
    expect(JSON.parse(json).data).toEqual([{ headline }]);
    for (const format of ["csv", "ndjson"] as const) {
      expect(serializeCliResult(result, { ...baseOptions, format })).toContain("\u0084");
    }
    expect(serializeCliError({ code: "sample", message: "Try\u0007 again", details: "Line\n\tnote\u0084" }, baseOptions))
      .toBe("Try again\nLine\n\tnote");
  });

  test("--limit keeps the first rows and says when they are a series' oldest; --tail keeps the newest in printed order", () => {
    const ascending = [{ date: "2026-10-05" }, { date: "2026-10-06" }, { date: "2026-10-07" }, { date: "2026-10-08" }];
    const descending = [...ascending].reverse();
    const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, "");
    const dates = (data: unknown[], options: Partial<CliGlobalOptions>, render: CliResultRenderOptions = { dateKey: "date" }) => {
      const envelope = JSON.parse(serializeCliResult({ data }, { ...baseOptions, format: "json", ...options }, render));
      return { dates: envelope.data.map((row: { date: string }) => row.date), rows: envelope.metadata?.rows };
    };

    const note = "showing the oldest 2 of 4 rows; --tail 2 for the latest";
    expect(dates(ascending, { limit: 2 })).toEqual({
      dates: ["2026-10-05", "2026-10-06"], rows: { shown: 2, total: 4, kept: "oldest", note },
    });
    expect(plain(serializeCliResult({ data: ascending }, { ...baseOptions, limit: 2 }, { dateKey: "date" })).split("\n").at(-1)).toBe(note);
    expect(dates(ascending, { tail: 2 })).toEqual({ dates: ["2026-10-07", "2026-10-08"], rows: { shown: 2, total: 4, kept: "newest" } });
    // Newest first, the newest are the first rows: --tail and --limit agree, and nothing needs saying.
    expect(dates(descending, { tail: 2 })).toEqual({ dates: ["2026-10-08", "2026-10-07"], rows: { shown: 2, total: 4, kept: "newest" } });
    expect(dates(descending, { limit: 2 }).dates).toEqual(["2026-10-08", "2026-10-07"]);
    expect(serializeCliResult({ data: descending }, { ...baseOptions, limit: 2 }, { dateKey: "date" })).not.toContain("--tail");
    // A list with no dates: the last rows, and a command's own default cut.
    expect(dates(ascending, { tail: 1 }, {}).dates).toEqual(["2026-10-08"]);
    expect(dates(ascending, {}, { dateKey: "date", defaultLimit: 3 }).rows).toMatchObject({ shown: 3, total: 4, kept: "oldest" });
    expect(dates(ascending, {}).rows).toBeUndefined();
  });

  // `watchlist show Tokyo --limit 2` printed all 212 rows, and a list's cut said nothing of the rest.
  test("a text list cut by --limit or --tail says of how many rows, as a command drawing its own table says it", () => {
    const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, "");
    const symbols = ["8058", "8001", "8002", "8053"].map((symbol) => ({ symbol }));
    const text = (options: Partial<CliGlobalOptions>, render: CliResultRenderOptions = {}) =>
      plain(serializeCliResult({ data: symbols }, { ...baseOptions, ...options }, render)).split("\n");
    expect(text({ limit: 2 }).slice(2)).toEqual(["8058", "8001", "first 2 of 4 rows (--limit 2)"]);
    expect(text({ tail: 1 }).at(-1)).toBe("last 1 of 4 rows (--tail 1)");
    expect(text({ limit: 4 }).at(-1)).toBe("8053");
    // A command's own cap says what it does in its own words.
    expect(text({}, { defaultLimit: 2 }).at(-1)).toBe("8001");
    expect(windowTextRows(symbols, { limit: 3 })).toEqual({ rows: symbols.slice(0, 3), note: "first 3 of 4 rows (--limit 3)" });
    expect(windowTextRows(symbols, {})).toEqual({ rows: symbols, note: null });
  });

  test("prints one record as aligned label/value lines while CSV and JSON keep raw keys and every real digit, float noise dropped", () => {
    const data = { dataDir: "/tmp/gloom", changePercent: 0.9499999999999886, enabled: true, tags: [] };

    const text = serializeCliResult({ data }, baseOptions);
    expect(text.split("\n")).toEqual([
      "Data Dir        /tmp/gloom",
      "Change Percent  0.95",
      "Enabled         yes",
      "Tags            none",
    ]);
    expect(serializeCliResult({ data }, { ...baseOptions, format: "csv" }))
      .toBe("dataDir,changePercent,enabled,tags\n/tmp/gloom,0.95,true,[]");
    // A change from a subtraction loses its noise; a sub-penny price, an FX rate and a coin holding keep every digit.
    const figures = { change: 342.37 - 344.17, price: 0.00001234, rate: 1.083456, holding: 12345.67890123, cap: 4974636099999.9995 };
    expect(JSON.parse(serializeCliResult({ data: figures }, { ...baseOptions, format: "json" })).data)
      .toEqual({ change: -1.8, price: 0.00001234, rate: 1.083456, holding: 12345.67890123, cap: 4974636100000 });
  });

  test("text-only columns reshape the table but leave CSV on the data keys", () => {
    const data = [{ left: "AAPL", right: "MSFT", correlation: 0.1234, empty: "" }];
    const options = {
      textColumns: [
        { key: "left", header: "Symbols", value: (row: Record<string, unknown>) => `${row.left} / ${row.right}` },
        { key: "correlation", header: "Correlation" },
        { key: "empty", header: "Empty" },
      ],
    };

    expect(serializeCliResult({ data }, baseOptions, options).split("\n")[0]).toBe("Symbols      Correlation");
    expect(serializeCliResult({ data }, { ...baseOptions, format: "csv" }, options))
      .toBe("left,right,correlation,empty\nAAPL,MSFT,0.1234,");
  });

  test("shows an empty-state message instead of an empty table", () => {
    expect(serializeCliResult({ data: [] }, baseOptions, { empty: "No alerts." })).toBe("No alerts.");
  });

  // A spreadsheet reads every cell of a figure column as a number, and every row says why it has none.
  test("exports write a figure that is no number empty, with the reason in a status column that is there with rows or without", () => {
    const columns = [{ key: "symbol", header: "Symbol" }, { key: "last", header: "Last" }, { key: "move", header: "Chg%" }];
    const render: CliResultRenderOptions = { columns, exportStatus: (row) => typeof row.error === "string" ? row.error : null };
    const rows = [
      { symbol: "AAPL", last: 349.8, move: 0.45 },
      { symbol: "STALE", last: 12, move: Number.NaN },
      { symbol: "ZZZZQQ", last: null, move: null, error: "Not a ticker: ZZZZQQ." },
    ];
    const csv = serializeCliResult({ data: rows }, { ...baseOptions, format: "csv" }, render);
    expect(csv).toBe("Symbol,Last,Chg%,status\nAAPL,349.8,0.45,\nSTALE,12,,Chg%: not available\nZZZZQQ,,,Not a ticker: ZZZZQQ.");
    expect(serializeCliResult({ data: [] }, { ...baseOptions, format: "csv" }, render)).toBe("Symbol,Last,Chg%,status");
    const ndjson = serializeCliResult({ data: rows }, { ...baseOptions, format: "ndjson" }, render).split("\n").map((line) => JSON.parse(line));
    expect(ndjson.map((row) => [row.move, row.status])).toEqual([[0.45, null], [null, "move: not available"], [null, "Not a ticker: ZZZZQQ."]]);
  });

  test("an infinity is written empty like NaN, and a table with a Status column of its own gets value_status", () => {
    const render: CliResultRenderOptions = {
      columns: [{ key: "symbol", header: "Symbol" }, { key: "status", header: "Status" }, { key: "ratio", header: "Ratio" }],
      exportStatus: () => null,
    };
    const rows = [{ symbol: "A", status: "open", ratio: 1.5 }, { symbol: "B", status: "closed", ratio: Infinity }, { symbol: "C", status: "open", ratio: -Infinity }];
    expect(serializeCliResult({ data: rows }, { ...baseOptions, format: "csv" }, render))
      .toBe("Symbol,Status,Ratio,value_status\nA,open,1.5,\nB,closed,,Ratio: not available\nC,open,,Ratio: not available");
    const ndjson = serializeCliResult({ data: rows }, { ...baseOptions, format: "ndjson" }, render).split("\n").map((line) => JSON.parse(line));
    // The row's own status stays beside the reason, which is under the other name.
    expect(ndjson.map((row) => [row.status, row.ratio, row.value_status])).toEqual([["open", 1.5, null], ["closed", null, "ratio: not available"], ["open", null, "ratio: not available"]]);
  });

  test("--tail and --limit keep each series' own rows when rows of several symbols share one table", () => {
    const bars = ["AAPL", "MSFT"].flatMap((symbol) => ["2026-10-21", "2026-10-22", "2026-10-23"].map((date) => ({ symbol, date })));
    const kept = (options: Partial<CliGlobalOptions>) => JSON.parse(serializeCliResult({ data: bars }, { ...baseOptions, format: "json", ...options },
      { dateKey: "date", seriesKey: "symbol" }));
    expect(kept({ tail: 1 }).data).toEqual([{ symbol: "AAPL", date: "2026-10-23" }, { symbol: "MSFT", date: "2026-10-23" }]);
    expect(kept({ limit: 1 })).toMatchObject({
      data: [{ symbol: "AAPL", date: "2026-10-21" }, { symbol: "MSFT", date: "2026-10-21" }],
      metadata: { rows: { shown: 2, total: 6, kept: "oldest", note: "showing the oldest 1 row of each symbol; --tail 1 for the latest" } },
    });
  });

  test("ends text with the source line, CSV with the export footer, cites it in JSON and keeps NDJSON to rows", () => {
    const freshness: ReportFreshness = {
      source: "Gloom Cloud", asOf: "2026-10-09T13:22:00.000Z", status: "delayed", delayMinutes: 15,
      retrievedAt: "2026-10-09T13:30:00.000Z",
    };
    const result = { data: [{ symbol: "AAPL" }], metadata: { range: "1Y" }, freshness };
    const line = "Source: Gloom Cloud · Fri 9 Oct 2026 13:22 UTC · 15 min delayed";
    const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, "");
    expect(plain(serializeCliResult(result, baseOptions)).split("\n").slice(-2)).toEqual(["", line]);
    expect(plain(serializeCliResult(result, baseOptions, { text: () => "Report" }))).toBe(`Report\n\n${line}`);
    const source = {
      name: "Gloom Cloud", publisher: null, observationDate: "2026-10-09T13:22:00.000Z", publicationTime: null,
      retrievalTime: "2026-10-09T13:30:00.000Z",
    };
    const json = JSON.parse(serializeCliResult(result, { ...baseOptions, format: "json" }));
    expect(json.metadata).toEqual({ range: "1Y", freshness });
    expect(json.source).toEqual(source);
    // Every row ends with what it is: the symbol it carries, and the source and as-of the footer cites.
    expect(serializeCliResult(result, { ...baseOptions, format: "csv" }).split("\n")).toEqual([
      "symbol,symbol_or_series,currency_or_unit,interval,source,as_of,retrieved_at",
      "AAPL,AAPL,,,Gloom Cloud,2026-10-09T13:22:00.000Z,2026-10-09T13:30:00.000Z",
      "", `# ${line}`, "# Publisher: not published", "# Observation date: 2026-10-09T13:22:00.000Z",
      "# Publication time: not published", "# Retrieval time: 2026-10-09T13:30:00.000Z",
    ]);
    expect(JSON.parse(serializeCliResult(result, { ...baseOptions, format: "ndjson" }))).toEqual({
      symbol: "AAPL", symbol_or_series: "AAPL", currency_or_unit: null, interval: null, source: "Gloom Cloud", as_of: "2026-10-09T13:22:00.000Z",
      retrieved_at: "2026-10-09T13:30:00.000Z",
    });
    // A command's own identity wins over the row's fields, and its notes close the CSV.
    const declared = serializeCliResult(result, { ...baseOptions, format: "csv" }, {
      exportIdentity: { symbolOrSeries: "DEXSFUS", currencyOrUnit: "bp", interval: "daily" },
      exportNotes: ["Series begins 1980-01-02."],
    }).split("\n");
    expect(declared[1]).toBe("AAPL,DEXSFUS,bp,daily,Gloom Cloud,2026-10-09T13:22:00.000Z,2026-10-09T13:30:00.000Z");
    expect(declared.at(-1)).toBe("# note: Series begins 1980-01-02.");
    // Data that states its own freshness (an `fn` report) is cited in JSON without a second copy in metadata or text.
    const cited = { data: { rows: [] }, exportFreshness: freshness };
    expect(JSON.parse(serializeCliResult(cited, { ...baseOptions, format: "json" }))).toEqual({ ok: true, data: { rows: [] }, source });
    expect(serializeCliResult(cited, baseOptions, { text: () => "Report" })).toBe("Report");
  });

  test("a saved copy's time reads on the clock the reader set, with its day when that clock was on another", () => {
    const now = Date.parse("2026-11-29T15:40:00Z");
    try {
      // A host eight hours ahead printed "saved copy from 23:16" to a reader who set Los Angeles.
      setReaderClockZone("America/Los_Angeles");
      expect(savedCopyFooterSegment("saved", Date.parse("2026-11-29T15:16:00Z"), now).parts[0]?.text).toBe("saved copy from 07:16 PT");
      expect(footerTimeText(Date.parse("2026-11-29T07:00:00Z"), now)).toBe("28 Nov 23:00 PT");
      // In Tokyo both are already the 30th: one day, no date.
      setReaderClockZone("Asia/Tokyo");
      expect(footerTimeText(Date.parse("2026-11-29T15:16:00Z"), now)).toBe("00:16 JST");
      expect(footerTimeText(Date.parse("2025-11-29T15:16:00Z"), now)).toBe("30 Nov 2025 00:16 JST");
    } finally {
      setReaderClockZone(null);
    }
  });

  test("news times read on the reader's clock in every list, which names that zone, never the host's unnamed", () => {
    const now = Date.parse("2026-11-30T15:40:00Z");
    const story = (at: string) => ({ publishedAt: new Date(at) }) as MarketNewsItem;
    // CN NVDA's stories of 28 Nov at 19:01 and 12:00 UTC.
    const times = () => ["2026-11-28T19:01:00Z", "2026-11-28T12:00:00Z"].map((at) => newsTimeCell(story(at), now).text);
    try {
      // A Hong Kong host's DES overview printed these with no zone, under quote rows in UTC; now under "News · HKT".
      setReaderClockZone("Asia/Hong_Kong");
      expect(times()).toEqual(["Sun 03:01", "Sat 20:00"]);
      expect(newsTimeZoneLabel(now)).toBe("HKT");
      // A reader who set Los Angeles reads them on that clock, whatever the host's.
      setReaderClockZone("America/Los_Angeles");
      expect(times()).toEqual(["Sat 11:01", "Sat 04:00"]);
      expect(newsTimeZoneLabel(now)).toBe("PT");
      // Its days are counted there too: today's time alone, the weekday within the week, the date before it.
      expect(newsTimeCell(story("2026-11-30T09:00:00Z"), now).text).toBe("01:00");
      expect(newsTimeCell(story("2026-11-30T07:00:00Z"), now).text).toBe("Sun 23:00");
      expect(newsTimeCell(story("2026-11-20T12:00:00Z"), now).text).toBe("20 Nov");
      // Last December's reads without its year in January; about a year back, the day gives way to the year.
      expect(newsTimeCell(story("2026-12-20T12:00:00Z"), Date.parse("2027-01-05T15:40:00Z")).text).toBe("20 Dec");
      expect(newsTimeCell(story("2025-11-20T12:00:00Z"), now).text).toBe("Nov '25");
      // A reader who set UTC reads UTC.
      setReaderClockZone("UTC");
      expect([...times(), newsTimeZoneLabel(now)]).toEqual(["Sat 19:01", "Sat 12:00", "UTC"]);
      // With no zone set, the host's is the reader's (UTC under test).
      setReaderClockZone(null);
      expect(readerClockZone()).toBe(new Intl.DateTimeFormat().resolvedOptions().timeZone);
      // A Hong Kong host's TUI headed Top News "TIME HKT" for a reader who set Istanbul: an open list hears the
      // setting change (the app applies it, and `config set timezone` run beside it), once for each new zone.
      let heard = 0;
      const stop = subscribeReaderClockZone(() => { heard += 1; });
      setReaderClockZone("Europe/Istanbul");
      setReaderClockZone("europe/istanbul");
      stop();
      setReaderClockZone("Asia/Tokyo");
      expect(heard).toBe(1);
      setReaderClockZone("Europe/Istanbul");
      expect([...times(), newsTimeZoneLabel(now)]).toEqual(["Sat 22:01", "Sat 15:00", "Istanbul"]);
      // A picture follows the same clock as a text report.
      expect(pictureClockZone()).toBe("Europe/Istanbul");
      setReaderClockZone("utc");
      expect(pictureClockZone()).toBe("UTC");
      setReaderClockZone(null);
      expect(pictureClockZone()).toBe(readerClockZone());
    } finally {
      setReaderClockZone(null);
    }
  });

  test.each([
    ["Etc/Unknown", "UTC", "12:00 UTC"],
    ["", "UTC", "12:00 UTC"],
    ["Asia/Hong_Kong", "Asia/Hong_Kong", "20:00 HKT"],
    ["America/New_York", "America/New_York", "07:00 ET"],
  ])("formats the reader's clock when the host reports %j", (reportedZone, expectedZone, expectedClock) => {
    setReaderClockZone(null);
    const options = { ...Intl.DateTimeFormat().resolvedOptions(), timeZone: reportedZone };
    const resolvedOptions = spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValueOnce(options);
    resetReaderClockHostZoneForTests();
    try {
      expect(formatReaderTime("2026-01-15T12:00:00Z")).toBe(`2026-01-15 ${expectedClock}`);
      expect(readerClockZone()).toBe(expectedZone);
    } finally {
      resolvedOptions.mockRestore();
      resetReaderClockHostZoneForTests();
    }
  });

  test("a date and time that names no zone is UTC on the reader's clock, never the host's, or is printed as it is", () => {
    // fn PERP's Long % note cut its bucket to `2026-12-04T20:00` and read it on the host's clock: "04 Dec 20:00 SGT" on a Singapore host.
    const hostZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    const instant = Date.parse("2026-12-04T20:00:00Z");
    process.env.TZ = "America/Los_Angeles";
    try {
      setReaderClockZone("Asia/Singapore");
      for (const text of ["2026-12-04T20:00", "2026-12-04T20:00:00", "2026-12-04 20:00:00.000", " 2026-12-04T20:00 "]) {
        expect(parseInstant(text)).toBe(instant);
        expect(formatDayTime(text)).toBe("05 Dec 2026 04:00");
        expect(formatClockTime(text)).toBe("04:00");
        expect(formatShortDate(text, { year: false })).toBe("5 Dec");
        expect(formatDetailDate(text)).toBe("5 Dec 2026, 04:00 SGT");
        // The report formatters, which also tell a time from other text, leave it as written rather than guess its clock.
        expect(formatReaderTime(text)).toBe(text);
      }
      // A zone or offset it names is kept, and a date alone is that day's UTC midnight, as before.
      expect(parseInstant("2026-12-05T04:00:00+08:00")).toBe(instant);
      expect(parseInstant("2026-12-04T20:00:00.000Z")).toBe(instant);
      expect(parseInstant("2026-12-04")).toBe(Date.parse("2026-12-04T00:00:00Z"));
      expect(parseInstant("not a time")).toBeNaN();
    } finally {
      process.env.TZ = hostZone;
      setReaderClockZone(null);
    }
  });

  test("ECST keeps country rates in percent and reports the period separately from release day", async () => {
    const apiClient = {
      getCloudMacroSeries: async (id: string) => ({
        id, unit: "%", points: [
          { date: "2026-01-01", value: 8.1 },
          { date: "2026-04-01", value: 8.3 },
          { date: "2026-07-01", value: 8.2, releasedOn: "2026-11-10" },
        ],
      }),
    } as unknown as HeadlessPaneContext["apiClient"];
    const report = await econStatisticsHeadless.load({
      rawArgument: "unemployment", argument: "unemployment", symbols: [], options: { country: "FR", range: "ALL" },
    }, {
      signal: new AbortController().signal, config: {} as HeadlessPaneContext["config"], marketData: createTestDataProvider(), apiClient,
    });
    expect(report.sections![0]!.rows![0]).toMatchObject({
      seriesId: "macro:fr-unemployment", source: "INSEE", latest: 8.2, previous: 8.3,
      asOf: "2026-07-01", releasedOn: "2026-11-10", interval: "quarterly",
    });
  });

  test("ECST's board names its publishers, marks each row it counts stale, and reads a spread in bp in the pane as in the report", async () => {
    const day = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
    // CPI through February 2026, long stale; 2s10s through yesterday, the Treasury's own print ahead of FRED.
    const months = Array.from({ length: 26 }, (_, index) => ({ date: `${2024 + Math.floor(index / 12)}-${String(index % 12 + 1).padStart(2, "0")}-01`, value: 300 + index }));
    const series: Record<string, Array<{ date: string; value: number; publisher?: string; publishedAt?: string }>> = {
      CPIAUCNS: months,
      T10Y2Y: [{ date: day(3), value: 0.25 }, { date: day(2), value: 0.22 }, { date: day(1), value: 0.19, publisher: "U.S. Treasury", publishedAt: day(1) }],
    };
    const apiClient = {
      getCloudFredSeries: async (id: string) => {
        if (!series[id]) throw new Error("not in this test");
        return { observations: [...series[id]!].reverse() };
      },
    } as unknown as HeadlessPaneContext["apiClient"];
    const report = await econStatisticsHeadless.load({ rawArgument: "", argument: null, symbols: [], options: { range: "ALL" } }, {
      signal: new AbortController().signal, config: {} as HeadlessPaneContext["config"], marketData: createTestDataProvider(), apiClient,
    });
    // Not the selected CPI's "Bureau of Labor Statistics via FRED" over every row.
    expect(report.freshness?.source).toBe("2 publishers via FRED and U.S. Treasury");
    const rows = report.sections!.flatMap((section) => (section.rows ?? []).map((row) => ({ row, section })));
    const period = (id: string) => {
      const { row, section } = rows.find(({ row }) => row.id === id)!;
      const column = section.textColumns!.find((entry) => entry.key === "asOf")!;
      return column.format!(row.asOf, row);
    };
    // The status line's "1 of 2 stale" is the row that says it.
    expect(period("cpi-yoy")).toBe("Feb 2026 stale");
    expect(period("curve-spread")).not.toContain("stale");
    // The pane's cells and chart read the figure the report prints: +19bp, never 0.19%.
    const spread = STATS.find((stat) => stat.id === "curve-spread")!;
    expect(rows.find(({ row }) => row.id === "curve-spread")!.row.formattedLatest).toBe("+19bp");
    expect(statValueText(spread)(0.19)).toBe("+19bp");
  });

  test("a narrow status line gives up what names its date before the date, and never cuts a date or a negation", async () => {
    const retrievedAt = "2026-11-30T19:03:00.000Z";
    const variants = (freshness: ReportFreshness) => captureStatusLine({ selfDated: false, quoted: freshness, rendered: () => freshness }).variants;
    // DES 9988:HKEX at 720 px and twice the text: the venue's trading day goes, the date and the delay stay.
    const hk = variants({ source: "Gloom Cloud", asOf: "2026-11-30T08:08:00.000Z", asOfClose: "2026-11-30", tradingDayMarket: "HKEX",
      status: "delayed", delayMinutes: 15, retrievedAt, market: { state: "closed" } });
    expect(hk[0]).toStartWith("HKEX trading day Mon 30 Nov 2026 close · 15 min delayed · markets closed");
    expect(hk).toContain("Mon 30 Nov 2026 close · 15 min delayed");
    expect(hk.at(-1)).toBe("30 Nov 2026 close · 15 min delayed");
    // WEI: each session's markets go, its date stays.
    const sessions = ["ASX", "BSE", "EPA", "FTSE INDEX"].map((market) => ({ market, date: "2026-11-30", close: true }));
    const board = variants({ source: "Gloom Cloud", asOf: "2026-11-30T18:48:00.000Z", status: "delayed", delayMinutes: 20, minDelayMinutes: 15,
      retrievedAt, venueSessions: [...sessions, { market: "DJI", date: "2026-11-30", close: false }] });
    expect(board).toContain("Mon 30 Nov 2026 · 15-20 min delayed");
    // MAP's reference data: what it is goes, the date and that it is no live feed stay.
    const reference = variants({ source: "Gloom Cloud", status: "not-a-feed", basis: "reference data", retrievedAt });
    expect(reference).toContain("Retrieved Mon 30 Nov 2026 · not a live feed");
    // Narrower still, a line is cut by whole segments: never `Mon … close` or `… feed`, and never without its delay or negation.
    for (const line of [...hk, ...board, ...reference]) {
      const qualifier = line.match(/\d+(?:-\d+)? min delayed|not a live feed/)?.[0];
      for (const cut of statusLineCuts(line)) {
        expect(cut).toMatch(/\b30 Nov 2026\b/);
        expect(cut).not.toMatch(/…|(?<!not a live )feed/);
        if (qualifier) expect(cut).toContain(qualifier);
      }
    }
    // The weekday goes, then the time, then the other dated parts; the delay and the negation stay with the date.
    expect(statusLineCuts("HKEX trading day Mon 30 Nov 2026 close · 15 min delayed · markets closed · regular session opens Tue 01:30 UTC, 09:30 HKT")).toEqual([
      "Mon 30 Nov 2026 close · 15 min delayed · markets closed · regular session opens Tue 01:30 UTC, 09:30 HKT",
      "Mon 30 Nov 2026 close · 15 min delayed · regular session opens Tue 01:30 UTC, 09:30 HKT",
      "30 Nov 2026 close · 15 min delayed · regular session opens Tue 01:30 UTC, 09:30 HKT",
      "30 Nov 2026 close · 15 min delayed",
      "30 Nov 2026 · 15 min delayed",
    ]);
    expect(statusLineCuts("Retrieved Mon 30 Nov 2026 19:03 UTC · not a live feed"))
      .toEqual(["Retrieved 30 Nov 2026 19:03 UTC · not a live feed", "Retrieved 30 Nov 2026 · not a live feed", "30 Nov 2026 · not a live feed"]);
    expect(statusLineCuts("Source: IMF PortWatch · Sun 22 Nov 2026 · not a live feed (daily data)"))
      .toEqual(["Source: IMF PortWatch · Sun 22 Nov 2026 · not a live feed", "Sun 22 Nov 2026 · not a live feed", "22 Nov 2026 · not a live feed"]);
    // Stale rows and a saved copy qualify the data as a delay does: they stay with the date to the last cut.
    expect(statusLineCuts("Mon 30 Nov 2026 close · markets closed · 2 of 16 stale").at(-1)).toBe("30 Nov 2026 · 2 of 16 stale");
    expect(statusLineCuts("Fri 27 Nov 2026 close · 15 min delayed, SMH stale · markets closed").at(-1)).toBe("27 Nov 2026 · 15 min delayed, SMH stale");
    expect(statusLineCuts("Source: BIS · Sun 22 Nov 2026 · couldn't refresh; saved copy from 21:49 UTC · regular session opens Mon 13:30 UTC"))
      .toEqual(["Sun 22 Nov 2026 · couldn't refresh; saved copy from 21:49 UTC · regular session opens Mon 13:30 UTC",
        "22 Nov 2026 · couldn't refresh; saved copy from 21:49 UTC · regular session opens Mon 13:30 UTC",
        "22 Nov 2026 · couldn't refresh; saved copy from 21:49 UTC"]);
    // A dataset's lag is a delay: it stays beside the date with what else qualifies it.
    expect(statusLineCuts("Sun 22 Nov 2026 · lag 2 days · stale")).toEqual(["22 Nov 2026 · lag 2 days · stale"]);
    expect(statusLineCuts("Source: DTCC · observed Sun 4 Oct · lag 6d · markets closed").at(-1)).toBe("4 Oct · lag 6d");
    // An aside goes only where it says what the data is: a delay or a negation in one stays.
    expect(statusLineCuts("Sun 22 Nov 2026 close (15 min delayed) · markets closed").at(-1)).toBe("22 Nov 2026 close (15 min delayed)");
    expect(statusLineCuts("Retrieved Sun 22 Nov 2026 · quotes (not live) · prices (daily data)"))
      .toEqual(["Retrieved Sun 22 Nov 2026 · quotes (not live) · prices", "Retrieved Sun 22 Nov 2026 · quotes (not live)",
        "Retrieved 22 Nov 2026 · quotes (not live)", "22 Nov 2026 · quotes (not live)"]);

    // Too narrow for the date beside what qualifies it, the line is cut after a whole word of that, never left to overflow.
    const hkLine = "HKEX trading day Mon 30 Nov 2026 close · 15 min delayed";
    expect(statusLineWithin([hkLine], 28)).toBe("30 Nov 2026 · 15 min delayed");
    expect(statusLineWithin([hkLine], 14)).toBe("30 Nov 2026…");
    // A capture's footer measures what it draws: the same forms, the first it does not overflow.
    const drawn: string[] = [];
    let shown = "";
    const captured = await fitStatusLine([hkLine], async (text) => {
      drawn.push(text);
      shown = text;
    }, () => shown.length > 14);
    expect(captured).toBe("30 Nov 2026…");
    expect(drawn.at(-2)).toBe("30 Nov 2026 · 15 min delayed");

    // A two-cell character needs both cells or the terminal wraps the action below the one-line footer.
    expect(totalHintsWidth([{ key: "e", label: " 盈利预估" }])).toBe(12);
    // A footer status cut beside the hints keeps its date and gives up the words before it, never the date.
    const text = (segments: PaneFooterSegment[]) => segments.map((segment) => segment.parts.map((part) => part.text).join(" ")).join(" ");
    const footer = fitPaneFooterInfo([{ id: "count", parts: [{ text: "429 names" }] }, { id: "source", parts: [{ text: "IMF PortWatch · Sun 22 Nov" }] }], 30);
    expect(text(footer)).toBe("429 names Sun 22 Nov");
    // The status the row keeps first takes its shorter form too, where the row would otherwise clip it mid-date.
    const source = { id: "source", parts: [{ text: "Source: IMF PortWatch · Sun 22 Nov 2026 · not a live feed", tone: "muted" as const }] };
    expect(text(fitPaneFooterInfo([source], 30))).toBe("22 Nov 2026 · not a live feed");
    expect(text(fitPaneFooterInfo([source], 30, { terminal: true }))).toBe("22 Nov 2026 · not a live feed");
    expect(fitPaneFooterInfo([source], 30)[0]!.title).toBe(source.parts[0]!.text);
    // A board's stale rows stay with the date; text that states no date or qualifier still shows half or goes.
    const staleBoard = fitPaneFooterInfo([{ id: "count", parts: [{ text: "16 names" }] }, { id: "source", parts: [{ text: "BIS, FRED and central banks · Mon 9 Nov · 2 of 16 stale" }] }], 34);
    expect(text(staleBoard)).toBe("16 names 9 Nov · 2 of 16 stale");
    expect(text(fitPaneFooterInfo([{ id: "count", parts: [{ text: "429 names" }] }, { id: "hint", parts: [{ text: "sorted by market value" }] }], 30)))
      .toBe("429 names sorted by market…");
    // A hint whose only kept words are a negation (`3 not shown`) is no status: no `3…` stub, it shows half or goes.
    const hidden = (width: number) => text(fitPaneFooterInfo([{ id: "count", parts: [{ text: "429 names" }] }, { id: "hidden", parts: [{ text: "3 not shown" }] }], width));
    expect(hidden(17)).toBe("429 names");
    expect(hidden(24)).toBe("429 names 3 not shown");
    // A warning holds its place: it takes its shorter forms, each a whole statement, and one with none ends after a
    // whole word behind an ellipsis in the terminal, where the row cut it mid-sentence (DES Ownership at 100
    // columns: `30 Sep holders not`).
    const now = new Date("2026-12-05T00:00:00Z");
    const quarter = quarterFallbackFooter({ period: "2026-06-30" }, now);
    const asOf = { id: "as-of", parts: [{ text: "as of 30 Jun", tone: "muted" as const }] };
    const ownership = (width: number, info = [...quarter, asOf]) => text(fitPaneFooterInfo(info, width, { terminal: true }));
    expect(ownership(81)).toBe("30 Sep holders still being indexed; showing 30 Jun as of 30 Jun");
    expect(ownership(49, quarter)).toBe("30 Sep still indexing; showing 30 Jun");
    expect(ownership(34, quarter)).toBe("30 Sep indexing; showing 30 Jun");
    expect(ownership(25, quarter)).toBe("30 Sep indexing; 30 Jun");
    expect(ownership(25)).toBe("30 Sep indexing 30 Jun");
    expect(ownership(18, quarter)).toBe("30 Sep indexing");
    const before = quarterFallbackFooter({ period: "2026-06-30", fallbackFromPeriod: "2026-09-30" }, new Date("2026-11-17T04:59:59Z"));
    expect(ownership(81, before)).toContain("13Fs due 16 Nov");
    expect(quarterFallbackFooter({ period: "2026-09-30" }, now)).toEqual([]);
    const plain = fitPaneFooterInfo([{ ...quarter[0]!, variants: undefined }, asOf], 25, { terminal: true });
    expect(text(plain)).toBe("30 Sep holders still…");
    expect(plain[0]!.title).toBe("30 Sep holders still being indexed; showing 30 Jun");
    expect(statusLineWithin(["3 not shown"], 4)).toBe("3 not shown");
  });

  test("Chinese dates stay whole in narrow status lines and source footers", async () => {
    const previousLanguage = getLanguage();
    const previousZone = readerClockZone();
    try {
      setLanguage("zh-CN");
      setReaderClockZone("Asia/Shanghai");
      const at = "2026-12-18T12:00:00.000Z";
      const date = formatShortDate(at);
      const weekday = formatWeekdayDay(at, { year: true });
      const time = formatDetailTime(at);
      const detail = formatDetailDate(at);
      const line = `Fixture · ${weekday} ${time}`;

      expect({ date, weekday, time, detail }).toEqual({
        date: "2026年12月18日",
        weekday: "周五 2026年12月18日",
        time: "20:00 上海",
        detail: "2026年12月18日, 20:00 上海",
      });
      // The date and its weekday, time and zone are kept together; the source, weekday, clock and then zone give way first.
      expect(statusLineCuts(line)).toEqual([
        "周五 2026年12月18日 20:00 上海",
        "2026年12月18日 20:00 上海",
        "2026年12月18日 上海",
        "2026年12月18日",
      ]);
      expect(statusLineShortenings(line)).toEqual(statusLineCuts(line));
      expect(wordCuts(weekday, true)).toEqual([]);
      expect(statusLineWithin([line], 30)).toBe(`${weekday} ${time}`);
      expect(statusLineWithin([line], 28)).toBe(`${date} ${time}`);
      expect(statusLineWithin([line], 24)).toBe(`${date} 上海`);
      expect(statusLineWithin([line], 18)).toBe(date);
      expect(statusLineWithin([line], 14)).toBe(date);
      const drawn: string[] = [];
      let shown = "";
      const captured = await fitStatusLine(
        [line],
        async (text) => {
          drawn.push(text);
          shown = text;
        },
        () => displayWidth(shown) > 18,
      );
      expect(captured).toBe(date);
      expect(drawn).toEqual([
        line,
        `${weekday} ${time}`,
        `${date} ${time}`,
        `${date} 上海`,
        date,
      ]);

      const shortLine = `${formatWeekdayDay(at)} ${time}`;
      expect(shortLine).toBe("周五 12月18日 20:00 上海");
      expect(statusLineCuts(shortLine)).toEqual([
        "12月18日 20:00 上海",
        "12月18日 上海",
        "12月18日",
      ]);
      expect(statusLineCuts(detail)).toEqual(["2026年12月18日 上海", "2026年12月18日"]);
      // A qualifier stays beside the full Chinese date, as it does beside an English date.
      expect(statusLineCuts(`Fixture · ${weekday} ${time} · 2 stale`).at(-1))
        .toBe(`${date} · 2 stale`);

      // Real zh-CN source-footer output: the narrow date gives up source, weekday, clock and zone, never the date itself.
      const footer = reportFooterInfo(
        { shape: "rows", freshness: { source: "Fixture", asOf: at } },
        { rows: [] },
        { now: Date.parse("2026-12-24T00:00:00.000Z") },
      );
      const footerText = (width: number) => fitPaneFooterInfo(footer, width, { terminal: true })
        .flatMap((segment) => segment.parts.map((part) => part.text)).join(" ");
      expect(footerText(40)).toBe(line);
      expect(footerText(30)).toBe(`${weekday} ${time}`);
      expect(footerText(25)).toBe(`${date} 上海`);
      expect(footerText(18)).toBe(date);
      for (let width = 15; width <= 40; width += 1) {
        const shown = footerText(width);
        expect(shown, `width ${width}`).toContain(date);
        expect(shown, `width ${width}`).not.toContain("周五…");
      }

      // Non-date text keeps the existing whole-word trimming.
      expect(wordCuts("Fixture status text", true)).toEqual(["Fixture status…", "Fixture…"]);
      expect(statusLineCuts("Fixture · markets closed")).toEqual(["Fixture"]);

      // Existing English and other-language status-line behavior is unchanged.
      setLanguage("en");
      const englishLine = "Fixture · Fri 18 Dec 2026 20:00 Shanghai";
      expect(formatWeekdayDay(at, { year: true })).toBe("Fri 18 Dec 2026");
      expect(statusLineCuts(englishLine)).toEqual([
        "Fri 18 Dec 2026 20:00 Shanghai",
        "18 Dec 2026 20:00 Shanghai",
        "18 Dec 2026 Shanghai",
        "18 Dec 2026",
      ]);
      expect(statusLineWithin([englishLine], 28)).toBe("18 Dec 2026 20:00 Shanghai");
      for (const language of ["es", "ja", "ko"] as const) {
        setLanguage(language);
        expect(formatWeekdayDay(at, { year: true })).toBe("Fri 18 Dec 2026");
        expect(statusLineWithin([englishLine], 28)).toBe("18 Dec 2026 20:00 Shanghai");
      }
      setLanguage("zh-TW");
      expect(formatWeekdayDay(at, { year: true })).toBe("週五 2026年12月18日");
      expect(statusLineCuts(`Fixture · ${formatWeekdayDay(at, { year: true })} ${formatDetailTime(at)}`)).toEqual([
        "週五 2026年12月18日 20:00 上海",
        "2026年12月18日 20:00 上海",
        "2026年12月18日 上海",
        "2026年12月18日",
      ]);
      // A UTC clock goes with its zone, and a two-digit year stays with its day.
      setReaderClockZone("UTC");
      expect(statusLineCuts(formatDetailDate(at))).toEqual(["2026年12月18日"]);
      expect(statusLineCuts(`News ${formatShortDate("2025-03-03T12:00:00.000Z", { year: "2-digit" })}`)).toEqual(["25年3月3日"]);
    } finally {
      setLanguage(previousLanguage);
      setReaderClockZone(previousZone);
    }
  });

  // `history SIE:XETRA BMW:XETRA --csv` dates every bar by its symbol's bars, yet said each row's as_of was its own.
  test("rows dated by what they are of: the observation date says each row's as_of is that, not the row's own", () => {
    const freshness: ReportFreshness = { source: "Gloom Cloud", asOf: "2026-11-24T15:46:33.000Z", status: "delayed", retrievedAt: "2026-11-24T16:00:00.000Z" };
    const asOf: Record<string, string> = { "SIE:XETRA": "2026-11-24T15:46:33.000Z", "BMW:XETRA": "2026-11-24T15:45:10.000Z" };
    const rows = [{ symbol: "SIE:XETRA", date: "2025-11-24" }, { symbol: "BMW:XETRA", date: "2025-11-24" }];
    const csv = serializeCliResult({ data: rows, freshness }, { ...baseOptions, format: "csv" }, {
      exportIdentity: (row: Record<string, unknown>) => ({ symbolOrSeries: String(row.symbol), asOf: asOf[String(row.symbol)] }),
      exportAsOfOf: "symbol",
    });
    expect(csv).toContain("\n# Observation date: 2026-11-24T15:46:33.000Z (the newest symbol's; each row's as_of is its symbol's, not the row's own date)\n");
    expect(csv).not.toContain("is its own");
  });
});

test("plain text keeps every column with a dash in the empty cells, and JSON, CSV and NDJSON are the same bytes plain or not", () => {
  // Two econ queries: the second fills no Forecast, which a decorated table leaves out.
  const columns = [
    { key: "event", header: "Event" },
    { key: "forecast", header: "Forecast" },
    { key: "prior", header: "Prior" },
  ];
  const rows = [{ event: "Banxico Interest Rate Decision", forecast: null, prior: "6.50%" }];
  const render = { columns, rows: (data: typeof rows) => data };
  const result = { data: rows, freshness: { source: "Gloom Cloud", asOf: "2026-10-23T15:48:00Z", status: "not-a-feed", basis: "calendar" } as ReportFreshness };
  const print = (plain: boolean, format: CliGlobalOptions["format"]) => {
    setCliPlainOverride(plain);
    setCliColorEnabledOverride(false);
    try {
      return serializeCliResult(result, { ...baseOptions, format }, render);
    } finally {
      setCliPlainOverride(null);
      setCliColorEnabledOverride(null);
    }
  };
  expect(print(false, "text").split("\n").slice(0, 3)).toEqual([
    "Event                           Prior",
    "──────────────────────────────  ─────",
    "Banxico Interest Rate Decision  6.50%",
  ]);
  expect(print(true, "text").split("\n").slice(0, 2)).toEqual([
    "Event                           Forecast  Prior",
    "Banxico Interest Rate Decision  —         6.50%",
  ]);
  for (const format of ["json", "csv", "ndjson"] as const) expect(print(true, format)).toBe(print(false, format));

  // A narrow table leaves a `stackRows: 0` and an `optional` column out: it names them under itself, and plain prints them under every row.
  const protocols = [{ name: "Aave", tvl: "26.1B", fees: "1.13M", chain: "Ethereum" }, { name: "Lido", tvl: "24.0B", fees: "2.40M", chain: "Multi" }];
  const narrow = {
    columns: [
      { key: "name", header: "Protocol" },
      { key: "tvl", header: "TVL USD", align: "right" as const },
      { key: "fees", header: "Fees 24h USD", align: "right" as const, stackRows: 0 },
      { key: "chain", header: "Chain", optional: true },
    ],
    rows: (data: typeof protocols) => data,
  };
  const printNarrow = (plain: boolean) => {
    setCliPlainOverride(plain);
    setCliColorEnabledOverride(false);
    setCliWidthOverride(24);
    try {
      return serializeCliResult({ data: protocols }, baseOptions, narrow).split("\n");
    } finally {
      setCliPlainOverride(null);
      setCliColorEnabledOverride(null);
      setCliWidthOverride(null);
    }
  };
  expect(printNarrow(false)).toEqual([
    "Protocol  TVL USD",
    "────────  ───────",
    "Aave        26.1B",
    "Lido        24.0B",
    "Not shown at this width:",
    "Fees 24h USD, Chain",
    "(--plain lists every",
    "column)",
  ]);
  const plainLines = printNarrow(true);
  expect(plainLines.filter((line) => line.includes("Fees 24h USD"))).toHaveLength(2);
  expect(plainLines.filter((line) => line.includes("Chain"))).toHaveLength(2);
  expect(plainLines.join("\n")).not.toContain("Not shown");

  // A drawn row with its name alone heads the rows under it: `fn DES MSFT --tab financials --plain` printed
  // `Margins  —  —  —`, as if every period's were missing. Its cells stay blank; a line's missing value keeps its dash.
  const statementColumns = [{ key: "metric", header: "USD bn" }, { key: "fy26", header: "FY2026" }, { key: "fy25", header: "FY2025" }];
  const statement = [
    new Map([["metric", "Net Income"], ["fy26", "133.7"], ["fy25", "101.8"]]),
    new Map([["metric", "Margins"]]),
    new Map([["metric", "Gross Margin"], ["fy26", "67.9%"]]),
    new Map([["fy26", "1.0"]]),
  ];
  const headings = headingRows(statementColumns, statement);
  expect([...headings]).toEqual([1]);
  expect(headingRows([statementColumns[0]!], statement).size).toBe(0);
  setCliPlainOverride(true);
  setCliColorEnabledOverride(false);
  try {
    const cells = statement.map((row) => statementColumns.map((column) => row.get(column.key) ?? ""));
    expect(renderTable(statementColumns, cells, { maxWidth: null, headings }).split("\n")).toEqual([
      "USD bn        FY2026  FY2025",
      "Net Income    133.7   101.8",
      "Margins",
      "Gross Margin  67.9%   —",
      "—             1.0     —",
    ]);
    // Moved under their rows at a narrow width, a heading's periods are still not listed.
    const narrowLines = renderTable(statementColumns, cells, { maxWidth: 16, headings }).split("\n");
    expect(narrowLines[narrowLines.indexOf("Margins") + 1]).toStartWith("Gross Margin");
  } finally {
    setCliPlainOverride(null);
    setCliColorEnabledOverride(null);
  }
});

test("a CSV or NDJSON export a --limit cut says so: CSV in a closing note line, NDJSON on stderr, rows alone on stdout", async () => {
  const rows = [{ date: "2026-10-05" }, { date: "2026-10-06" }, { date: "2026-10-07" }];
  const note = "showing the oldest 2 of 3 rows; --tail 2 for the latest";
  const freshness = { source: "Gloom Cloud", asOf: "2026-10-23T15:48:00Z", status: "not-a-feed", basis: "calendar" } as ReportFreshness;
  const render: CliResultRenderOptions = { dateKey: "date", exportNotes: ["kept by the command"] };
  // With or without a cited source the note follows the rows, ahead of the command's own notes.
  const cited = serializeCliResult({ data: rows, freshness }, { ...baseOptions, format: "csv", limit: 2 }, render).split("\n");
  expect(cited.slice(0, 3)).toEqual(["date,symbol_or_series,currency_or_unit,interval,source,as_of", "2026-10-05,,,,Gloom Cloud,2026-10-23T15:48:00Z", "2026-10-06,,,,Gloom Cloud,2026-10-23T15:48:00Z"]);
  expect(cited.slice(-3)).toEqual([expect.stringContaining("# Retrieval time"), `# note: ${note}`, "# note: kept by the command"]);
  expect(serializeCliResult({ data: rows }, { ...baseOptions, format: "csv", limit: 2 }, { dateKey: "date" })).toBe(`date\n2026-10-05\n2026-10-06\n\n# note: ${note}`);
  // Rows that were all kept have nothing to say, and neither does a newest-first series' newest rows.
  expect(serializeCliResult({ data: rows }, { ...baseOptions, format: "csv", limit: 3 }, { dateKey: "date" })).not.toContain("note");
  expect(serializeCliResult({ data: [...rows].reverse() }, { ...baseOptions, format: "csv", limit: 2 }, { dateKey: "date" })).not.toContain("note");
  // NDJSON has no place for a line among its rows: they stay rows alone, and the note goes where warnings do.
  const printed = await captureConsole(() => printCliResult({ data: rows }, { ...baseOptions, format: "ndjson", limit: 2 }, { dateKey: "date" }));
  expect(printed.stdout).toBe('{"date":"2026-10-05"}\n{"date":"2026-10-06"}');
  expect(printed.stderr).toBe(`note: ${note}`);
  const whole = await captureConsole(() => printCliResult({ data: rows }, { ...baseOptions, format: "ndjson" }, { dateKey: "date" }));
  expect(whole.stderr).toBe("");
  // A command's own notes (where a stored calendar starts) follow the cut on stderr, as CSV closes with them; --quiet silences both.
  const noted = await captureConsole(() => printCliResult({ data: rows }, { ...baseOptions, format: "ndjson", limit: 2 }, { dateKey: "date", exportNotes: ["kept by the command", "and another"] }));
  expect(noted.stdout).toBe('{"date":"2026-10-05"}\n{"date":"2026-10-06"}');
  expect(noted.stderr).toBe(`note: ${note}\nnote: kept by the command\nnote: and another`);
  const quiet = await captureConsole(() => printCliResult({ data: rows }, { ...baseOptions, format: "ndjson", limit: 2, quiet: true }, { dateKey: "date", exportNotes: ["kept by the command"] }));
  expect(quiet.stderr).toBe("");
});

test("a printed CSV retains source and truncation notes in a rectangular export and on stderr", async () => {
  const rows = [{ date: "2026-10-05" }, { date: "2026-10-06" }, { date: "2026-10-07" }];
  const freshness = { source: "Gloom Cloud", asOf: "2026-10-23T15:48:00Z", status: "not-a-feed", basis: "calendar" } as ReportFreshness;
  const printed = await captureConsole(() => printCliResult({ data: rows, freshness }, { ...baseOptions, format: "csv", limit: 2 }, { dateKey: "date" }));
  expect(printed.stdout.split("\n")[0]).toBe("date,symbol_or_series,currency_or_unit,interval,source,as_of,export_notes");
  expect(printed.stdout).toContain('2026-10-05,,,,Gloom Cloud,2026-10-23T15:48:00Z,Source: Gloom Cloud');
  expect(printed.stdout).toContain('2026-10-06,,,,Gloom Cloud,2026-10-23T15:48:00Z,Source: Gloom Cloud');
  expect(printed.stdout.split("\n")).toHaveLength(3);
  expect(printed.stdout).toContain("note: showing the oldest 2 of 3 rows; --tail 2 for the latest");
  const notes = printed.stderr.split("\n");
  expect(notes[0]).toStartWith("Source: Gloom Cloud");
  expect(notes.at(-1)).toBe("note: showing the oldest 2 of 3 rows; --tail 2 for the latest");
  expect(notes.some((line) => line.startsWith("#"))).toBe(false);
  const sections = await captureConsole(() => printCliResult({ data: rows }, { ...baseOptions, format: "csv" }, {
    tables: { tables: [{ title: "A", columns: ["x"], rows: [[1]] }, { title: "B", columns: ["y"], rows: [[2]] }], footer: ["note: two tables"] },
  }));
  expect(sections.stdout).toBe("x,y,section,export_notes\n1,,A,note: two tables\n,2,B,note: two tables");
  expect(sections.stderr).toBe("note: two tables");
});

test("plain output words the arrows of its tables and the Greek notation of their headers, and nothing else: a note, an answer or an error prints as written", async () => {
  setCliPlainOverride(true);
  setCliColorEnabledOverride(false);
  try {
    const note = "margin ↑ → buy\n→ keep ←/→ in mind";
    const { stdout, stderr } = await captureConsole(() => {
      printCliResult({ data: { text: note }, warnings: ["Read as typed: a ↓ b"] }, baseOptions, { text: (data) => data.text });
      printCliResult({ data: [{ move: "+25bp ↑", text: "a → b" }] }, baseOptions);
      // A cell keeps its Greek letters, and so does a header naming a listing (`ΔΕΗ`): only a header's notation is worded.
      printCliResult({ data: [{ "C Δ": "0.52", "1σ": "+1.2σ", band: "Δ .70-.90", "ΔΕΗ": "Δέλτα" }] }, baseOptions);
      printCliError(new Error("Not found: x → y"), baseOptions);
    });
    expect(stdout.split("\n")).toEqual([
      "margin ↑ → buy", "→ keep ←/→ in mind", "Move      Text", "+25bp up  a to b",
      "C delta  1 sigma  Band       ΔΕΗ", "0.52     +1.2σ    Δ .70-.90  Δέλτα",
    ]);
    // A figure's label (OMON's `1σ fit`) is a header's kind of text; its value is not.
    expect([cliPlainLabel("1σ fit"), cliPlainLabel("1W Δ"), cliPlainLabel("Net ΔΕΗ")]).toEqual(["1 sigma fit", "1W delta", "Net ΔΕΗ"]);
    expect(stderr).toBe("warning: Read as typed: a ↓ b\nerror: Not found: x → y");
  } finally {
    setCliPlainOverride(null);
    setCliColorEnabledOverride(null);
  }
});

test("command-owned text keeps its colours while warnings and export notes drop controls", async () => {
  const content = "Late\u0007 data\u0084.";
  const clean = "Late data.";
  setCliColorEnabledOverride(true);
  try {
    const ownText = `${withoutControlCharacters(content)} \u001b[31mSample\u001b[0m ${cliStyles.danger("Review")}`;
    const text = await captureConsole(() => printCliResult(
      { data: { text: content }, warnings: [content] },
      baseOptions,
      { renderedText: ownText },
    ));
    expect(text.stdout).toBe(`${clean} \u001b[31mSample\u001b[0m \u001b[31mReview\u001b[0m`);
    expect(text.stderr).toBe(`\u001b[33mwarning:\u001b[0m ${clean}`);

    const csv = await captureConsole(() => printCliResult(
      { data: [], warnings: [content] },
      { ...baseOptions, format: "csv" },
      { tables: { tables: [{ title: "A", columns: ["x"], rows: [[1]] }], footer: [`note: ${content}`] } },
    ));
    expect(csv.stderr.split("\n")).toEqual([`\u001b[33mwarning:\u001b[0m ${clean}`, `note: ${clean}`]);
    expect(csv.stdout).toBe(`x,export_notes\n1,note: ${clean} | warning: ${clean}`);
    expect(csv.stdout).not.toContain("\u001b");
  } finally {
    setCliColorEnabledOverride(null);
  }
});

describe("fn's exit on a report with no data", () => {
  // `fn RRG ETH-USD,SOL-USD,DOGE-USD --benchmark BTC-USD` before a coin's week was read: every row its name and dashes.
  const rrg = {
    empty: false,
    rowCount: 3,
    symbols: ["ETH-USD", "SOL-USD", "DOGE-USD"],
    unavailableSymbols: ["ETH-USD", "SOL-USD", "DOGE-USD"],
    errors: ["Benchmark market calendar is outside published coverage."],
  };
  const table = (rows: (string | number)[][]) => ({
    footer: [],
    tables: [{ title: "Versus BTC-USD", columns: ["Symbol", "Name", "Quadrant", "Strength", "Pctl 1Y", "Momentum", "Pctl 1Y"], rows }],
  });

  test("fails a report whose every symbol is unavailable and whose rows hold names but no figure", () => {
    const blank = table([
      ["DOGE-USD", "DOGE-USD", "", "", "", "", ""],
      ["ETH-USD", "ETH-USD", "", "", "", "", ""],
      ["SOL-USD", "SOL-USD", "", "", "", "", ""],
    ]);
    expect(reportFailure(rrg, "fn RRG ETH-USD,SOL-USD,DOGE-USD", { tables: blank })).toEqual({
      code: "no_data",
      message: "fn RRG ETH-USD,SOL-USD,DOGE-USD: Benchmark market calendar is outside published coverage.",
    });
  });

  test("a count of nothing is no figure: CORR's 0 shared observations for two symbols it read no bars of", () => {
    const corr = {
      footer: [],
      tables: [{ title: "Correlation", columns: ["Pair", "Correlation", "Shared obs"], rows: [["QQQQX/ZZQZ", "", 0]] }],
    };
    const data = { empty: false, rowCount: 1, symbols: ["QQQQX", "ZZQZ"], unavailableSymbols: ["QQQQX", "ZZQZ"] };
    expect(reportFailure(data, "fn CORR QQQQX,ZZQZ", { tables: corr })?.code).toBe("no_data");
  });

  test("a report with a figure for a symbol it names unavailable is a result", () => {
    const read = table([["ETH-USD", "ETH-USD", "Lagging", 92.1, 16, 97.39, 33]]);
    expect(reportFailure({ ...rrg, rowCount: 1 }, "fn RRG ETH-USD", { tables: read })).toBeNull();
  });
});

describe("serializeCliError", () => {
  test("renders stable structured errors for JSON", () => {
    const output = serializeCliError(
      { code: "auth_required", message: "Sign in first.", retryable: true },
      { ...baseOptions, format: "json" },
    );
    expect(JSON.parse(output)).toEqual({
      ok: false,
      error: { code: "auth_required", message: "Sign in first.", retryable: true },
    });
  });
});

test("large research reports remain complete through a pipe after stdout initialization", async () => {
  const child = Bun.spawn([process.execPath, "-e", `
    import { printCliResult } from ${JSON.stringify(new URL("./result.ts", import.meta.url).pathname)};
    import { DEFAULT_CLI_OPTIONS } from ${JSON.stringify(new URL("./options.ts", import.meta.url).pathname)};
    // CLI color/terminal detection initializes the stream before reports print.
    void process.stdout;
    printCliResult({ data: { rows: Array.from({ length: 6000 }, (_, id) => ({ id, name: "東京 — research report" })) } },
      { ...DEFAULT_CLI_OPTIONS, format: "json" });
  `], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
  const report = JSON.parse(stdout);
  expect(report.data.rows).toHaveLength(6000);
  expect(report.data.rows.at(-1)).toEqual({ id: 5999, name: "東京 — research report" });
});

test("a narrow --width wraps a report's heading, summary, notes and warnings, keeping the gaps between its facts", async () => {
  const data = [{ date: "2026-10-29", close: 28.89 }, { date: "2026-10-30", close: 28.36 }];
  const heading = "Star Bulk Carriers Corp.  ·  NASDAQ\nCurrency USD  ·  daily bars  ·  2026-09-30 to 2026-10-30  ·  23 bars";
  const drawdown = "Max drawdown -9.9% (daily closes): peak 30.84 on 2026-10-05, trough 27.79 on 2026-10-16, not back to the peak by 2026-10-30";
  const warning = "GOGL = Corgi GOOGL 2x Daily ETF, Cboe BZX (a different company on the Warsaw Stock Exchange)";
  const render: CliResultRenderOptions = { heading: `${heading}\n${drawdown}`, footnote: drawdown, dateKey: "date" };
  setCliColorEnabledOverride(false);
  try {
    setCliWidthOverride(56);
    const { stderr } = await captureConsole(() => printCliResult({ data, warnings: [warning] }, baseOptions, render));
    const text = serializeCliResult({ data }, baseOptions, render);
    expect(text.split("\n").slice(0, 5)).toEqual([
      "Star Bulk Carriers Corp.  ·  NASDAQ",
      "Currency USD  ·  daily bars  ·  2026-09-30 to",
      "2026-10-30  ·  23 bars",
      "Max drawdown -9.9% (daily closes): peak 30.84 on",
      "2026-10-05, trough 27.79 on 2026-10-16, not back to the",
    ]);
    expect([...text.split("\n"), ...stderr.split("\n")].filter((line) => line.length > 56)).toEqual([]);
    expect(stderr.split("\n")).toEqual(["warning: GOGL = Corgi GOOGL 2x Daily ETF, Cboe BZX (a", "different company on the Warsaw Stock Exchange)"]);
    expect(serializeCliResult({ data }, { ...baseOptions, format: "json" }, render)).not.toContain("\\n2026-10-30");
    // Unfitted, every line prints whole.
    setCliWidthOverride(null);
    expect(serializeCliResult({ data }, baseOptions, render).split("\n").slice(0, 3)).toEqual(`${heading}\n${drawdown}`.split("\n"));
  } finally {
    setCliWidthOverride(null);
    setCliColorEnabledOverride(null);
  }
});

test("COLUMNS fits piped text to its width and never changes JSON, CSV or NDJSON", () => {
  const data = [
    { headline: "A long headline that runs well past the fifty-six columns of a narrow pager", source: "Wire", volume: 1200 },
    { headline: "Another story", source: "Filing", volume: 35 },
  ];
  const footer = "Source: Gloom Cloud · a closing line long enough to wrap at fifty-six columns if anything wrapped it";
  const tables = { tables: [{ title: "Stories", columns: ["Headline", "Source", "Volume"], rows: data.map((row) => [row.headline, row.source, row.volume]) }], footer: [footer] };
  const render = (format: CliGlobalOptions["format"]) => [
    serializeCliResult({ data }, { ...baseOptions, format }),
    ...format === "csv" || format === "ndjson" ? [serializeCliResult({ data }, { ...baseOptions, format }, { tables })] : [],
  ];
  const stdout = process.stdout as { isTTY?: boolean };
  const saved = { columns: process.env.COLUMNS, tty: stdout.isTTY };
  setCliColorEnabledOverride(false);
  try {
    // Piped, as `gloom ... | less` is.
    stdout.isTTY = false;
    delete process.env.COLUMNS;
    const whole = { json: render("json"), csv: render("csv"), ndjson: render("ndjson"), text: render("text") };
    process.env.COLUMNS = "56";
    const fitted = { json: render("json"), csv: render("csv"), ndjson: render("ndjson"), text: render("text") };
    expect(fitted.json).toEqual(whole.json);
    expect(fitted.csv).toEqual(whole.csv);
    expect(fitted.ndjson).toEqual(whole.ndjson);
    expect(fitted.text).not.toEqual(whole.text);
  } finally {
    stdout.isTTY = saved.tty;
    if (saved.columns === undefined) delete process.env.COLUMNS;
    else process.env.COLUMNS = saved.columns;
    setCliColorEnabledOverride(null);
  }
});

test("fn PF's CSV and NDJSON keep every column an earlier export had in its place, the cost's unit closing the row", async () => {
  // The Avg Cost unit column, added beside Avg Cost, moved Last and every column after it one place to the right; put
  // at the end, it still came before an extended session's print time, which closed the row before it.
  const config = createDefaultConfig("/tmp/gloom-pf-export-columns");
  config.portfolios = [{ id: "book", name: "Book", currency: "USD" }];
  const holding = (ticker: string, exchange: string, currency: string, shares: number, avgCost: number, held: string) => ({ metadata: {
    ticker, exchange, currency, name: ticker, portfolios: ["book"], watchlists: [], custom: {}, tags: [],
    positions: [{ portfolio: "book", shares, avgCost, currency: held, broker: "manual" }],
  } });
  const now = Date.now();
  const closed = createTestQuote({ symbol: "AAPL", price: 200, currency: "USD", listingExchangeName: "NASDAQ" });
  // A pre-market print over the last session's close, as the quote source sends it.
  const preMarket = createTestQuote({ symbol: "AAPL", price: 205, change: 5, changePercent: 2.5, currency: "USD", listingExchangeName: "NASDAQ",
    marketState: "PRE", previousClose: 200, regularClose: 200, regularChange: 1, regularChangePercent: 0.5,
    preMarketPrice: 205, preMarketChange: 5, preMarketChangePercent: 2.5, lastUpdated: now - 60_000 });
  const shel = createTestQuote({ symbol: "SHEL", price: 34.5, currency: "GBP", listingExchangeName: "LSE" });
  // Each run on its own store: the command closes the one it is given.
  const exported = async (format: "csv" | "ndjson", aapl: Quote) => {
    const dataProvider = createTestDataProvider({
      getQuote: async (symbol) => (symbol === "AAPL" ? aapl : shel),
      getExchangeRate: async (from: string) => (from === "GBP" ? 1.3 : 1),
    });
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      await store.saveTickers([holding("AAPL", "NASDAQ", "USD", 10, 150, "USD"), holding("SHEL", "LSE", "GBP", 100, 3450, "GBp")]);
      const fn = createTestCliContext({ config, dataProvider, persistence, store }, { format });
      fn.context.plugins = getLoadablePlugins();
      await captureConsole(() => runPaneFunction(["PF", "Book"], fn.context));
      const printed = fn.printed[0]!;
      return serializeCliResult(printed.result, { ...DEFAULT_CLI_OPTIONS, format, color: false }, printed.options).trim().split("\n");
    } finally {
      persistence.close();
    }
  };
  // The columns as the export wrote them before the unit column, unchanged, then the unit column as the very last one.
  const lead = ["Ticker", "Name", "Exchange", "Qty", "Avg Cost", "Last", "Ccy", "Regular %"];
  const book = ["Mkt Val (USD)", "P&L (USD)", "Weight (%)", "As of (UTC)", "Market-value FX", "status", "symbol_or_series", "currency_or_unit",
    "interval", "source", "as_of", "retrieved_at"];
  const before = new Map([[closed, [...lead, ...book]], [preMarket, [...lead, "Pre-Market", ...book, "Pre-Market Updated"]]]);
  for (const [aapl, columns] of before) {
    const expected = [...columns, "Avg Cost unit"];
    const [header, ...lines] = await exported("csv", aapl);
    expect(header!.split(",")).toEqual(expected);
    const rows = lines.filter((line) => /^(SHEL|AAPL),/.test(line)).map((line) => line.split(","));
    expect(rows.map((row) => [row[0], row[expected.indexOf("Avg Cost")], row.at(-1)])).toEqual([["SHEL", "3450", "GBp"], ["AAPL", "150", "USD"]]);
    const [first] = await exported("ndjson", aapl);
    expect(Object.keys(JSON.parse(first!))).toEqual(expected);
  }
});

test("GPU board daily observations follow date-only text and daily provenance while live 00:00Z keeps its clock time", async () => {
  try {
    for (const zone of ["America/New_York", "Asia/Singapore", "UTC"]) {
      setReaderClockZone(zone);
      // Date-only values and daily provenances stay on their calendar day across every reader zone.
      expect(gpuTime("2025-06-01")).toBe("1 Jun 2025");
      for (const provenance of ["reference", "archive", "official-history"] as const) {
        expect(gpuTime("2025-06-01T00:00:00Z", false, provenance)).toBe("1 Jun 2025");
        expect(gpuTime("2025-06-01T00:00:00.000Z", true, provenance)).toBe("1 Jun 2025");
        expect(gpuSameDay("2025-06-01T00:00:00Z", "2025-06-01T14:00:00Z", provenance)).toBe(false);
      }
    }
    // A live collector observation stamped at 00:00Z keeps its clock time on the reader's clock (never mistaken for a UTC day).
    setReaderClockZone("America/New_York");
    expect(gpuTime("2025-06-01T00:00:00Z", false, "live")).toBe("31 May 2025 20:00 ET");
    expect(gpuTime("2025-06-01T00:00:00Z", true, "live")).toBe("31 May 20:00");
    expect(gpuTime("2025-06-01T00:00:00Z")).toBe("31 May 2025 20:00 ET");
    expect(gpuSameDay("2025-06-01T00:00:00Z", "2025-05-31T14:00:00Z", "live")).toBe(true);
    expect(gpuTime("2025-06-01T14:30:00Z", false, "live")).toBe("1 Jun 2025 10:30 ET");
    expect(gpuSameDay("2025-06-01T14:30:00Z", "2025-06-01T20:00:00Z", "live")).toBe(true);

    setReaderClockZone("Asia/Singapore");
    expect(gpuTime("2025-06-01T00:00:00Z", false, "live")).toBe("1 Jun 2025 08:00 SGT");
    expect(gpuTime("2025-06-01T14:30:00Z", false, "live")).toBe("1 Jun 2025 22:30 SGT");
    expect(gpuTime("2025-06-01T18:30:00Z", false, "live")).toBe("2 Jun 2025 02:30 SGT");

    // Headless GPU history applies the same provenance rule: live 00:00Z prints clock time; reference 00:00Z prints date only.
    setReaderClockZone("America/New_York");
    const makeObs = (source: string, provenance: "live" | "reference") => ({
      source, skuKey: "h100-sxm", provider: provenance === "reference" ? "Reference index A, H100" : "Lambda",
      providerClass: provenance === "reference" ? "aggregate" as const : "neocloud" as const,
      region: "us", gpuModel: "H100", gpuCount: 8, formFactor: "SXM", memoryGb: 80,
      basis: provenance === "reference" ? "reference" as const : "list" as const,
      pricePerGpuHr: 3.1, priceNodeHr: 24.8, currency: "USD" as const, availability: null,
      observedAt: "2025-06-01T00:00:00.000Z", effectiveAt: null, provenance,
    });
    const boardRow = {
      ...makeObs("lambda", "live"),
      id: "lambda:h100-sxm", label: "H100 SXM", sourceLabel: "Lambda",
      change1d: null, change7d: null, change30d: null, stale: false, lastError: null,
    };
    const report = await gpuHeadless.load(
      { rawArgument: "", argument: null, symbols: [], options: { tab: "history" } },
      {
        signal: new AbortController().signal,
        config: {} as HeadlessPaneContext["config"],
        marketData: createTestDataProvider(),
        apiClient: {
          getCloudGpuBoard: async () => ({ generatedAt: "2025-06-01T00:00:00.000Z", status: "available", asOf: "2025-06-01T00:00:00.000Z", stale: false, gaps: [], rows: [boardRow] }),
          getCloudGpuHistory: async () => ({ generatedAt: "2025-06-01T00:00:00.000Z", points: [makeObs("lambda", "live"), makeObs("ref-a", "reference")], effectivePoints: [] }),
        } as unknown as HeadlessPaneContext["apiClient"],
      },
    );
    const section = report.sections[0]!;
    const asOfCol = section.columns!.find((col) => col.key === "observedAt")!;
    expect(asOfCol.format!(section.rows![0]!.observedAt, section.rows![0]!)).toBe("2025-05-31 20:00 ET");
    expect(asOfCol.format!(section.rows![1]!.observedAt, section.rows![1]!)).toBe("2025-06-01");
  } finally {
    setReaderClockZone(null);
  }
});

test("CET/CEST columns label single-season cells by their instant and switch mixed-season columns to per-cell zones", () => {
  const summer = "2026-07-15T12:00:00Z";
  const winter = "2026-12-05T12:00:00Z";
  const dailySummer = "2026-07-15T00:00:00Z";
  try {
    setReaderClockZone("Europe/Paris");
    expect(readerColumnZoneLabel([Date.parse(summer)])).toEqual({ kind: "single", label: "CEST" });
    expect(readerColumnZoneLabel([Date.parse(winter)])).toEqual({ kind: "single", label: "CET" });
    expect(readerColumnZoneLabel([Date.parse(summer), Date.parse(winter)])).toEqual({ kind: "mixed" });

    // Spans crossing the October DST change name each endpoint's season.
    expect(formatReaderSpan(Date.parse("2026-10-25T00:30:00Z"), Date.parse("2026-10-25T01:30:00Z")))
      .toBe("2026-10-25 02:30 CEST–02:30 CET");
    expect(returnTimeHeader("1h", "Europe/Paris", [Date.parse(summer)])).toBe("TIME CEST");
    expect(returnTimeHeader("1h", "Europe/Paris", [Date.parse(summer), Date.parse(winter)])).toBe("TIME");

    // DataTable clockLabel: single summer column viewed from winter heads CEST; mixed drops season & widens; daily rows do not force mixed.
    const col = [{ id: "at", label: "Updated (UTC)", clockLabel: "Updated", displayLabel: "截至", width: 12, align: "left" as const }];
    const renderCell = (row: { at: string; text: string }) => ({ text: row.text, value: row.at });

    const summerOnly = resolveDataTableClockColumns(col, [{ at: summer, text: "15 Jul 14:00" }], renderCell, undefined, "Europe/Paris");
    expect(summerOnly.headerColumns[0]!.label).toBe("UPDATED CEST");
    expect(summerOnly.headerColumns[0]!.displayLabel).toBe("截至 CEST");
    expect(summerOnly.mixedClockIds.size).toBe(0);

    const winterWithDailySummer = resolveDataTableClockColumns(
      col,
      [{ at: winter, text: "5 Dec 13:00" }, { at: dailySummer, text: "15 Jul 2026" }],
      renderCell,
      undefined,
      "Europe/Paris",
    );
    expect(winterWithDailySummer.headerColumns[0]!.label).toBe("UPDATED CET");
    expect(winterWithDailySummer.mixedClockIds.size).toBe(0);

    const mixed = resolveDataTableClockColumns(
      col,
      [{ at: summer, text: "15 Jul 14:00" }, { at: winter, text: "5 Dec 13:00" }],
      renderCell,
      undefined,
      "Europe/Paris",
    );
    expect(mixed.headerColumns[0]!.label).toBe("UPDATED");
    expect(mixed.headerColumns[0]!.displayLabel).toBe("截至");
    expect(mixed.headerColumns[0]!.width).toBe(17);
    expect(mixed.mixedClockIds.has("at")).toBe(true);
    expect(withCellZoneLabel("15 Jul 14:00", Date.parse(summer))).toBe("15 Jul 14:00 CEST");
    expect(withCellZoneLabel("5 Dec 13:00", Date.parse(winter))).toBe("5 Dec 13:00 CET");
    expect(withCellZoneLabel("15 Jul 2026", Date.parse(dailySummer))).toBe("15 Jul 2026");

    // Headless text table: single summer row heads CEST; mixed summer+winter drops header zone and suffixes each clock cell.
    const renderHeadless = (rows: Array<{ at: string }>) => renderHeadlessPaneText(
      { shape: "rows", load: async () => ({ rows }) } as never,
      { rows, columns: [{ key: "at", header: "Updated (UTC)", clockHeader: "Updated", format: (v) => formatDayTime(String(v)) }] } as never,
      { rawArgument: "", argument: null, symbols: [], options: {} },
      "Clock",
    ).replace(/\u001b\[[0-9;]*m/g, "");
    expect(renderHeadless([{ at: summer }])).toContain("Updated CEST");
    const mixedText = renderHeadless([{ at: summer }, { at: winter }]);
    expect(mixedText).not.toContain("Updated CET");
    expect(mixedText).not.toContain("Updated CEST");
    expect(mixedText).toContain("15 Jul 2026 14:00 CEST");
    expect(mixedText).toContain("05 Dec 2026 13:00 CET");
  } finally {
    setReaderClockZone(null);
  }
});

test("cached per-zone formatUpdatedAt switches cleanly across reader zones", () => {
  const sample = new Date("2026-12-05T20:30:00Z");
  try {
    setReaderClockZone("America/New_York");
    expect(formatUpdatedAt(sample)).toBe("Last updated 5 Dec at 15:30 ET");
    setReaderClockZone("Asia/Singapore");
    expect(formatUpdatedAt(sample)).toBe("Last updated 6 Dec at 04:30 SGT");
    setReaderClockZone("Europe/Paris");
    expect(formatUpdatedAt(new Date("2026-07-15T12:30:00Z"))).toBe("Last updated 15 Jul at 14:30 CEST");
    expect(formatUpdatedAt(sample)).toBe("Last updated 5 Dec at 21:30 CET");
  } finally {
    setReaderClockZone(null);
  }
});

test("table CSV and rendered reports keep raw dates and reader-clock text across languages", () => {
  const language = getLanguage();
  const at = "2026-12-31T23:59:00.000Z";
  const columns = [{ id: "at", label: "Time", width: 20, align: "left" }] as const;
  try {
    for (const locale of ["zh-CN", "zh-TW", "en"] as const) {
      setLanguage(locale);
      const text = formatDayTime(at, "Asia/Hong_Kong");
      const items = [
        { text }, { text: `${formatDayTime(at, "UTC")} UTC` }, { text, value: at },
        { text: "12月31日", value: "2026-12-31" }, { text, value: "2026-12-31 23:59" },
        { text: "2027年2月29日 07:59" },
      ];
      const table = { columns, items, renderCell: (row: typeof items[number]) => row };
      const expected = ["2027-01-01 07:59", "2026-12-31 23:59 UTC", at, "2026-12-31", "2026-12-31 23:59", "2027年2月29日 07:59"];
      expect(createDataTableCsv(table).trim().split(/\r?\n/).slice(1)).toEqual(expected);
      const rows = reportedRows({ ...table, getItemKey: (_: unknown, i: number) => String(i), isSelected: () => false } as never);
      expect(rows[2]!.cells[0]).toMatchObject({ instant: at });
      expect(exportTextTable("Times", ["Time"], rows.map((row) => row.cells)).rows).toEqual(expected.map((value) => [value]));
    }
  } finally {
    setLanguage(language);
  }
});

test("DataTable UTC-header guard rejects reader-clock cells under a UTC header and allows clockLabel or UTC cells", () => {
  const rows = [{ at: "2026-12-05T20:30:00Z" }];
  const readerRender = (row: { at: string }) => ({ text: formatDayTime(row.at), value: row.at });
  const utcRender = (row: { at: string }) => ({ text: `${row.at.slice(0, 10)} ${row.at.slice(11, 16)}`, value: row.at });
  // A column headed "Time UTC" without clockLabel that draws the reader's clock fails the guard.
  expect(() => checkDataTableUtcHeaders(
    [{ id: "at", label: "Time UTC", width: 18, align: "left" }],
    rows,
    readerRender,
  )).toThrow(/Column "TIME UTC" names UTC/);
  // Adding clockLabel or rendering UTC cells passes.
  expect(() => checkDataTableUtcHeaders(
    [{ id: "at", label: "Time UTC", clockLabel: "Time", width: 18, align: "left" }],
    rows,
    readerRender,
  )).not.toThrow();
  expect(() => checkDataTableUtcHeaders(
    [{ id: "at", label: "Time UTC", width: 18, align: "left" }],
    rows,
    utcRender,
  )).not.toThrow();
});

test("1h crypto RETURN read through the report path under a non-UTC reader zone heads the column in that zone and keeps ISO UTC in CSV", async () => {
  const barIso = "2026-12-05T15:00:00.000Z";
  const rows = [{
    key: barIso,
    timestamp: Date.parse(barIso),
    price: 92_500,
    intervalChange: 500,
    intervalPercent: 0.0054,
    cumulativeChange: 500,
    cumulativePercent: 0.0054,
    roll: false,
    inconsistent: false,
  }];
  const renderCell = (row: (typeof rows)[number], column: { id: string }) =>
    column.id === "time"
      ? returnTimeCell(row, "1h", undefined)
      : { text: "92,500", value: row.price };

  try {
    for (const [zone, zoneLabel, expectedText] of [
      ["Asia/Singapore", "SGT", "2026-12-05 23:00 SGT"],
      ["America/New_York", "ET", "2026-12-05 10:00 ET"],
    ] as const) {
      setReaderClockZone(zone);
      const columns = returnTableColumns("1h", undefined, rows, "USD").slice(0, 2);
      // Drawn header resolves clockLabel to the reader's zone.
      const drawn = resolveDataTableClockColumns(columns, rows, renderCell, undefined, zone);
      expect(drawn.headerColumns[0]!.label).toBe(`TIME ${zoneLabel}`);

      // Pane CSV keeps ISO UTC from the Date cell value.
      const paneCsv = createDataTableCsv({
        columns,
        items: rows,
        renderCell,
        getItemKey: (row) => row.key,
        isSelected: () => false,
      } as never);
      expect(paneCsv).toContain(barIso);

      // Rendered-view fn report path: reportedRows emits `instant`, dom.ts rewrites "TIME UTC" -> "TIME <zone>",
      // prints reader-clock times in text, and keeps ISO UTC in CSV tables.
      const snapshotRows = reportedRows({
        columns,
        items: rows,
        renderCell,
        getItemKey: (row) => row.key,
        isSelected: () => false,
      } as never);
      expect(snapshotRows[0]!.cells[0]!.instant).toBe(barIso);

      const report = await buildDomPaneReportFromRender(
        {
          token: "RETURN",
          label: "Returns",
          capability: { id: "returns" },
          options: {},
          pane: {},
          instance: { settings: {} },
        } as never,
        {
          symbols: ["BTC-USD"],
          render: {
            rows: snapshotRows.map((row) => ({ ...row, tableIndex: 0 })),
            reportRows: snapshotRows.map((row) => ({ ...row, tableIndex: 0 })),
            truncationReasons: [],
            truncated: false,
            visibleText: "",
          },
        } as never,
      );
      const plain = report.text.replace(/\u001b\[[0-9;]*m/g, "");
      expect(plain).toContain(`TIME ${zoneLabel}`);
      expect(plain).not.toContain("TIME UTC");
      expect(plain).toContain(expectedText);
      const csvTable = report.tables!.tables[0]!;
      expect(csvTable.columns[0]).toBe(`TIME ${zoneLabel}`);
      expect(csvTable.rows[0]![0]).toBe(barIso);

      // A daily bar is a date: no instant, so a report prints the date the pane draws, never a reader-clock time.
      const daily = reportedRows({
        columns: returnTableColumns("1d", undefined, rows, "USD").slice(0, 2),
        items: rows,
        renderCell: (row: (typeof rows)[number], column: { id: string }) =>
          column.id === "time" ? returnTimeCell(row, "1d", undefined) : { text: "92,500", value: row.price },
        getItemKey: (row: (typeof rows)[number]) => row.key,
        isSelected: () => false,
      } as never);
      expect(daily[0]!.cells[0]!.instant).toBeUndefined();
    }
  } finally {
    setReaderClockZone(null);
  }
});

test("resolveDataTableClockColumns bounds cell renders on large seasonal lists without changing the picked header", () => {
  const cols = [{ id: "time", label: "TIME UTC", clockLabel: "TIME", width: 10, align: "left" as const }];
  const makeArticles = (now: number, count: number, spanDays: number): MarketNewsItem[] =>
    Array.from({ length: count }, (_, index) => ({
      id: `n-${index}`,
      title: `Headline ${index}`,
      source: "Wire",
      publishedAt: new Date(now - Math.round((index / Math.max(1, count - 1)) * spanDays * 86_400_000)),
      tickers: [],
      categories: [],
      importance: 50,
    } as unknown as MarketNewsItem));

  try {
    setReaderClockZone("Europe/Berlin");
    // 1. Large single-season list (2000 rows, winter CET): bounded probes, picks "TIME CET".
    const winterNow = Date.parse("2026-12-06T09:00:00Z");
    const winterItems = makeArticles(winterNow, 2000, 5);
    let winterCalls = 0;
    const winterRes = resolveDataTableClockColumns(
      cols,
      winterItems,
      (item) => { winterCalls += 1; return { ...newsTimeCell(item, winterNow), value: item.publishedAt }; },
      undefined,
      "Europe/Berlin",
    );
    expect(winterRes.headerColumns[0]!.label).toBe("TIME CET");
    expect(winterRes.headerColumns[0]!.width).toBe(10);
    expect(winterCalls).toBeLessThanOrEqual(32);

    // 2. Large mixed-season list crossing Oct DST (2000 rows, 5d): exits on first+last (2 probes), picks "TIME" + width 15.
    const dstNow = Date.parse("2026-10-27T09:00:00Z");
    const dstItems = makeArticles(dstNow, 2000, 5);
    let dstCalls = 0;
    const dstRes = resolveDataTableClockColumns(
      cols,
      dstItems,
      (item) => { dstCalls += 1; return { ...newsTimeCell(item, dstNow), value: item.publishedAt }; },
      undefined,
      "Europe/Berlin",
    );
    expect(dstRes.headerColumns[0]!.label).toBe("TIME");
    expect(dstRes.headerColumns[0]!.width).toBe(15);
    expect(dstRes.mixedClockIds.has("time")).toBe(true);
    expect(dstCalls).toBe(2);

    // 3. Large archive where only the newest ~27 rows draw clock times across Oct DST (trailing rows are date-only):
    // binary search finds the clock-prefix boundary in O(log N) probes and still picks "TIME" + width 15.
    const archiveItems = makeArticles(dstNow, 2000, 365);
    let archiveCalls = 0;
    const archiveRes = resolveDataTableClockColumns(
      cols,
      archiveItems,
      (item) => { archiveCalls += 1; return { ...newsTimeCell(item, dstNow), value: item.publishedAt }; },
      undefined,
      "Europe/Berlin",
    );
    expect(archiveRes.headerColumns[0]!.label).toBe("TIME");
    expect(archiveRes.headerColumns[0]!.width).toBe(15);
    expect(archiveCalls).toBeLessThanOrEqual(32);

    // 4. Non-chronological list with a lone summer row scrolled into the visible viewport: detected via visibleRange.
    const sortedByImportance = makeArticles(dstNow, 500, 1); // all CET (Oct 26-27)
    sortedByImportance[250] = {
      ...sortedByImportance[250]!,
      publishedAt: new Date("2026-10-23T12:00:00Z"), // CEST within 7d
    };
    let visibleCalls = 0;
    const visibleRes = resolveDataTableClockColumns(
      cols,
      sortedByImportance,
      (item) => { visibleCalls += 1; return { ...newsTimeCell(item, dstNow), value: item.publishedAt }; },
      undefined,
      "Europe/Berlin",
      { start: 240, end: 265 },
    );
    expect(visibleRes.headerColumns[0]!.label).toBe("TIME");
    expect(visibleRes.headerColumns[0]!.width).toBe(15);
    expect(visibleCalls).toBeLessThanOrEqual(48);
  } finally {
    setReaderClockZone(null);
  }
});

test("ticker news heads the reader's days in time order either way round, and never in another order", () => {
  const story = (id: string, at: string, source: string, importance: number): MarketNewsItem => ({
    id, title: `Story ${id}`, source, publishedAt: new Date(at), tickers: ["NVDA"], categories: ["Markets"], importance,
  } as unknown as MarketNewsItem);
  // The feed's own order, which is not by time. 03:30 UTC on the 22nd is the 21st in New York.
  const feed = [
    story("mon-late", "2026-12-22T03:30:00Z", "Wire B", 90),
    story("tue", "2026-12-22T17:13:00Z", "Wire A", 40),
    story("fri", "2026-12-18T21:49:00Z", "Wire C", 70),
    story("mon", "2026-12-21T11:05:00Z", "Wire A", 60),
  ];
  const listed = (columnId: NewsColumnId, direction: "asc" | "desc", groupByDay = true) =>
    newsTableRows(feed, { columnId, direction }, groupByDay).map((row) => row.kind === "item" ? row.key : row.kind === "section" ? `# ${row.label}` : "");
  try {
    setReaderClockZone("America/New_York");
    expect(listed("time", "desc")).toEqual(["# Tue 22 Dec 2026", "tue", "# Mon 21 Dec 2026", "mon-late", "mon", "# Fri 18 Dec 2026", "fri"]);
    expect(listed("time", "asc")).toEqual(["# Fri 18 Dec 2026", "fri", "# Mon 21 Dec 2026", "mon", "mon-late", "# Tue 22 Dec 2026", "tue"]);
    // The reader's clock names the day, not the host's or the feed's.
    setReaderClockZone("UTC");
    expect(listed("time", "desc")).toEqual(["# Tue 22 Dec 2026", "tue", "mon-late", "# Mon 21 Dec 2026", "mon", "# Fri 18 Dec 2026", "fri"]);

    for (const columnId of ["rank", "source", "title", "tickers", "categories", "sentiment", "score"] as const) {
      for (const direction of ["asc", "desc"] as const) {
        expect(listed(columnId, direction).filter((row) => row.startsWith("#"))).toEqual([]);
        expect(listed(columnId, direction)).toHaveLength(feed.length);
      }
    }
    // The other news tables sort by time with no day headers.
    expect(listed("time", "desc", false)).toEqual(["tue", "mon-late", "mon", "fri"]);

    // The control marks a choice only while the list is in that order.
    expect(tickerNewsOrder({ columnId: "time", direction: "desc" })).toBe("latest");
    expect(tickerNewsOrder({ columnId: "rank", direction: "desc" })).toBe("rank");
    expect(tickerNewsOrder({ columnId: "time", direction: "asc" })).toBe("");
    expect(tickerNewsOrder({ columnId: "source", direction: "desc" })).toBe("");
  } finally {
    setReaderClockZone(null);
  }

  // Under a day header a row gives its clock time alone, and the feed's own numbering has no place.
  const columns = (byDay: boolean) => buildNewsColumns(96, ["rank", "time", "title"], "UTC", feed, { byDay });
  expect(columns(false).map((column) => column.id)).toEqual(["rank", "time", "title"]);
  expect(columns(true).map((column) => column.id)).toEqual(["time", "title"]);
  expect(columns(true)[0]!.width).toBeLessThan(columns(false)[1]!.width);
});

test("buildNewsColumns reserves mixed-season time width so narrow news panes never clip the last column", () => {
  const dstNow = Date.parse("2026-10-27T09:00:00Z");
  const makeStory = (id: string, at: string): MarketNewsItem => ({
    id,
    title: "Market headline",
    source: "Wire",
    publishedAt: new Date(at),
    tickers: ["AAPL"],
    categories: ["Markets"],
    importance: 75,
  } as unknown as MarketNewsItem);
  const mixedArticles = [
    makeStory("cet", "2026-10-27T08:00:00Z"),
    makeStory("cest", "2026-10-23T12:00:00Z"),
  ];
  const singleArticles = [
    makeStory("cet-1", "2026-10-27T08:00:00Z"),
    makeStory("cet-2", "2026-10-26T12:00:00Z"),
  ];
  const requested: Parameters<typeof buildNewsColumns>[1] = ["rank", "time", "source", "title", "tickers"];

  try {
    setReaderClockZone("Europe/Berlin");
    for (const width of [72, 80, 96]) {
      const builtMixed = buildNewsColumns(width, requested, "Europe/Berlin", mixedArticles, { now: dstNow });
      const resolvedMixed = resolveDataTableClockColumns(
        builtMixed,
        mixedArticles,
        (item, col) => col.id === "time"
          ? { ...newsTimeCell(item, dstNow), value: item.publishedAt }
          : { text: item.title },
        undefined,
        "Europe/Berlin",
      );
      expect(resolvedMixed.headerColumns.find((col) => col.id === "time")).toMatchObject({ label: "TIME", width: 15 });
      expect(getTableWidth(resolvedMixed.headerColumns)).toBeLessThanOrEqual(width);

      // Single-season columns do not waste the 5 mixed-season cells.
      const builtSingle = buildNewsColumns(width, requested, "Europe/Berlin", singleArticles, { now: dstNow });
      const resolvedSingle = resolveDataTableClockColumns(
        builtSingle,
        singleArticles,
        (item, col) => col.id === "time"
          ? { ...newsTimeCell(item, dstNow), value: item.publishedAt }
          : { text: item.title },
        undefined,
        "Europe/Berlin",
      );
      expect(resolvedSingle.headerColumns.find((col) => col.id === "time")).toMatchObject({ label: "TIME CET", width: 10 });
      expect(getTableWidth(resolvedSingle.headerColumns)).toBeLessThanOrEqual(width);
      // When both keep identical non-time/non-title column budgets, mixed trims headline by the 5 extra time cells.
      const nonTitleBudget = (cols: typeof builtMixed) => cols.filter((col) => col.id !== "time" && col.id !== "title").map((col) => `${col.id}:${col.width}`).join(",");
      if (nonTitleBudget(builtMixed) === nonTitleBudget(builtSingle)) {
        const mixedTitle = builtMixed.find((col) => col.id === "title")!.width;
        const singleTitle = builtSingle.find((col) => col.id === "title")!.width;
        expect(singleTitle - mixedTitle).toBe(5);
      }
    }
  } finally {
    setReaderClockZone(null);
  }
});

test("resolveDataTableReportedProps scans all rows for seasonal clock headers so an off-screen CEST row never publishes under CET", () => {
  const cols = [
    { id: "title", label: "HEADLINE", width: 20, align: "left" as const },
    { id: "time", label: "TIME UTC", clockLabel: "TIME", width: 10, align: "left" as const },
  ];
  const dstNow = Date.parse("2026-10-27T09:00:00Z");
  const makeItems = (cestAtIndex: number | null): MarketNewsItem[] =>
    Array.from({ length: 120 }, (_, index) => ({
      id: `n-${index}`,
      title: `Story ${index}`,
      source: "Wire",
      publishedAt: new Date(index === cestAtIndex ? "2026-10-23T12:00:00Z" : "2026-10-27T08:00:00Z"),
      tickers: [],
      categories: [],
      importance: 50,
    } as unknown as MarketNewsItem));

  const renderCell = (item: MarketNewsItem, col: (typeof cols)[number]) =>
    col.id === "time"
      ? { ...newsTimeCell(item, dstNow), value: item.publishedAt }
      : { text: item.title };

  try {
    setReaderClockZone("Europe/Berlin");

    // 1. Off-screen CEST row at index 37 (outside bounded sample of a 120-row CET table):
    //    sampled display header picks "TIME CET", but reported columns & rows resolve across all 120 rows
    //    so header drops CET to "TIME" and every instant cell carries its own zone (CET vs CEST).
    const withOffscreenCest = makeItems(37);
    const sampled = resolveDataTableClockColumns(cols, withOffscreenCest, renderCell, undefined, "Europe/Berlin", { start: 0, end: 20 });
    expect(sampled.headerColumns[1]!.label).toBe("TIME CET");
    expect(sampled.mixedClockIds.size).toBe(0);

    const reportedMixed = resolveDataTableReportedProps(
      {
        columns: cols,
        items: withOffscreenCest,
        renderCell,
        getItemKey: (item: MarketNewsItem) => item.id,
        isSelected: () => false,
      } as never,
      cols,
      [],
      sampled.headerColumns,
      sampled.mixedClockIds,
      "Europe/Berlin",
    );
    expect(reportedMixed.columns.map((c) => c.label)).toEqual(["HEADLINE", "TIME"]);
    const rowsMixed = reportedRows(reportedMixed.reportProps);
    expect(rowsMixed[0]!.cells[1]).toEqual({
      columnId: "time",
      columnLabel: "TIME",
      text: "09:00 CET",
      instant: "2026-10-27T08:00:00.000Z",
    });
    expect(rowsMixed[37]!.cells[1]).toEqual({
      columnId: "time",
      columnLabel: "TIME",
      text: "Fri 14:00 CEST",
      instant: "2026-10-23T12:00:00.000Z",
    });

    // 2. Pure all-CET 120-row table keeps header "TIME CET" and clean per-cell times without redundant zone suffixes.
    const allCet = makeItems(null);
    const sampledCet = resolveDataTableClockColumns(cols, allCet, renderCell, undefined, "Europe/Berlin", { start: 0, end: 20 });
    const reportedCet = resolveDataTableReportedProps(
      {
        columns: cols,
        items: allCet,
        renderCell,
        getItemKey: (item: MarketNewsItem) => item.id,
        isSelected: () => false,
      } as never,
      cols,
      [],
      sampledCet.headerColumns,
      sampledCet.mixedClockIds,
      "Europe/Berlin",
    );
    expect(reportedCet.columns.map((c) => c.label)).toEqual(["HEADLINE", "TIME CET"]);
    const rowsCet = reportedRows(reportedCet.reportProps);
    expect(rowsCet[0]!.cells[1]).toEqual({
      columnId: "time",
      columnLabel: "TIME CET",
      text: "09:00",
      instant: "2026-10-27T08:00:00.000Z",
    });

    // 3. Live rowSource updates (mutated without changing `items` identity) are read through
    //    `props.renderCell` for both report cells and clock-header recomputation.
    const baseItems = allCet.slice(0, 3);
    const liveRows = new Map(baseItems.map((item) => [item.id, item]));
    const rowSource = {
      read: (item: MarketNewsItem) => liveRows.get(item.id) ?? item,
      subscribe: () => () => {},
    };
    const sourcedRenderCell = (item: MarketNewsItem, col: (typeof cols)[number]) =>
      renderCell(rowSource.read(item), col);
    const initialSourcedSample = resolveDataTableClockColumns(cols, baseItems, sourcedRenderCell, undefined, "Europe/Berlin");
    expect(initialSourcedSample.headerColumns[1]!.label).toBe("TIME CET");

    // Mutate row 0's headline and row 1's timestamp to CEST in the rowSource without changing `baseItems`.
    liveRows.set("n-0", { ...baseItems[0]!, title: "Updated Live Headline" });
    liveRows.set("n-1", { ...baseItems[1]!, publishedAt: new Date("2026-10-23T12:00:00Z") });
    const sourcedProps = {
      columns: cols,
      items: baseItems,
      rowSource,
      renderCell: sourcedRenderCell,
      getItemKey: (item: MarketNewsItem) => item.id,
      isSelected: () => false,
    } as never;
    const reportedAfterMutation = resolveDataTableReportedProps(
      sourcedProps,
      cols,
      [],
      initialSourcedSample.headerColumns,
      initialSourcedSample.mixedClockIds,
      "Europe/Berlin",
    );
    expect(reportedAfterMutation.columns.map((c) => c.label)).toEqual(["HEADLINE", "TIME"]);
    const rowsAfterMutation = reportedRows(reportedAfterMutation.reportProps);
    expect(rowsAfterMutation[0]!.cells[0]!.text).toBe("Updated Live Headline");
    expect(rowsAfterMutation[0]!.cells[1]).toEqual({
      columnId: "time",
      columnLabel: "TIME",
      text: "09:00 CET",
      instant: "2026-10-27T08:00:00.000Z",
    });
    expect(rowsAfterMutation[1]!.cells[1]).toEqual({
      columnId: "time",
      columnLabel: "TIME",
      text: "Fri 14:00 CEST",
      instant: "2026-10-23T12:00:00.000Z",
    });

    // Mutate row 1 back to CET: header returns to "TIME CET" without retaining stale mixedClockIds.
    liveRows.set("n-1", baseItems[1]!);
    const reportedBackToCet = resolveDataTableReportedProps(
      sourcedProps,
      cols,
      [],
      reportedAfterMutation.columns,
      new Set(["time"]),
      "Europe/Berlin",
    );
    expect(reportedBackToCet.columns.map((c) => c.label)).toEqual(["HEADLINE", "TIME CET"]);
    expect(reportedRows(reportedBackToCet.reportProps)[0]!.cells[1]).toEqual({
      columnId: "time",
      columnLabel: "TIME CET",
      text: "09:00",
      instant: "2026-10-27T08:00:00.000Z",
    });

    // 4. Non-seasonal zone (Asia/Hong_Kong) names "TIME HKT" in header and local time in cells.
    setReaderClockZone("Asia/Hong_Kong");
    const sampledHk = resolveDataTableClockColumns(cols, allCet.slice(0, 2), renderCell, undefined, "Asia/Hong_Kong");
    const reportedHk = resolveDataTableReportedProps(
      {
        columns: cols,
        items: allCet.slice(0, 2),
        renderCell,
        getItemKey: (item: MarketNewsItem) => item.id,
        isSelected: () => false,
      } as never,
      cols,
      [],
      sampledHk.headerColumns,
      sampledHk.mixedClockIds,
      "Asia/Hong_Kong",
    );
    expect(reportedHk.columns.map((c) => c.label)).toEqual(["HEADLINE", "TIME HKT"]);
    expect(reportedRows(reportedHk.reportProps)[0]!.cells[1]).toEqual({
      columnId: "time",
      columnLabel: "TIME HKT",
      text: "16:00",
      instant: "2026-10-27T08:00:00.000Z",
    });
  } finally {
    setReaderClockZone(null);
  }
});

test("intraday JSON dates a forming bar against the delayed feed", () => {
  const definition = chartHeadless("chart-composer-pane");
  const date = new Date("2026-12-14T00:00:00Z");
  const points = [{ date, barStart: date, availableAt: new Date("2026-12-14T00:05:00Z"), value: 1.07 }];
  const result = { series: [{ id: "spot", label: "Spot", points }] };
  const report = (retrievedAt: string) => serializeHeadlessPaneResult(definition, result,
    { source: "Quotes", status: "delayed", delayMinutes: 15, retrievedAt });
  expect(report("2026-12-14T00:16:00Z")).toMatchObject({ series: [{ points: [{ partial: true }] }] });
  expect(report("2026-12-14T00:20:00Z").series).toEqual(result.series);
});

test("forward dividend yield reprices uniformly at regular-session price and rejects mismatched declared labels", () => {
  const quote = createTestQuote({ symbol: "MRK", exchangeName: "NYSE", listingExchangeName: "NYSE", currency: "USD", price: 139.17, regularClose: 139.17 });
  const fundamentals = {
    marketCapCurrency: "USD",
    dividendRate: 3.52,
    dividendYield: 0.02537, // stale cached yield from an earlier price
    dividendYieldBasis: "forward" as const,
    exDividendDate: "2026-12-15",
  };
  const expected = 3.52 / 139.17;
  expect(liveDividendYield(quote, fundamentals)).toBeCloseTo(expected, 8);
  expect(atRegularSessionPrice({ quote, fundamentals }).fundamentals.dividendYield).toBeCloseTo(expected, 8);
  expect(atLivePriceEarnings({ quote, fundamentals }).fundamentals.dividendYield).toBeCloseTo(expected, 8);

  const declared = [{ exDate: "2026-12-15", amount: 0.88, payDate: "2027-01-08" }];
  const now = new Date("2026-12-14T11:00:00Z");
  expect(forwardDividendBasis("2026-12-15", { declared, currency: "USD", annualRate: 3.52, now }))
    .toBe("annualized from the declared $0.88 payable 2027-01-08, ex 2026-12-15");
  // A stale rate ($3.40) or a one-cent quarterly increase ($3.48 vs 4x$0.88 = $3.52) must never claim to be annualized from the declared $0.88.
  expect(forwardDividendBasis("2026-12-15", { declared, currency: "USD", annualRate: 3.4, now }))
    .toBe("latest distribution annualized");
  expect(forwardDividendBasis("2026-12-15", { declared, currency: "USD", annualRate: 3.48, now }))
    .toBe("latest distribution annualized");
  // A rounding-level match (e.g. 2x$0.088 = $0.176 stated as $0.18) stays labeled, while a stale $0.17 does not.
  const subCent = [{ exDate: "2026-12-15", amount: 0.088, payDate: "2027-01-08" }];
  expect(forwardDividendBasis("2026-12-15", { declared: subCent, currency: "USD", annualRate: 0.18, now }))
    .toContain("annualized from the declared");
  expect(forwardDividendBasis("2026-12-15", { declared: subCent, currency: "USD", annualRate: 0.17, now }))
    .toBe("latest distribution annualized");
});

test("reportFailure fails digit-named RRG/CORR blank tables and explicit failed bundles", () => {
  expect(reportFailure(
    { empty: false, rowCount: 2, symbols: ["0700:HKEX", "9988:HKEX"], unavailableSymbols: ["0700:HKEX", "9988:HKEX"], errors: ["Benchmark unavailable"] },
    "fn RRG 0700:HKEX,9988:HKEX",
    { tables: { footer: [], tables: [{ title: "RRG", columns: ["Symbol", "Name", "Quadrant", "Strength"], rows: [["0700:HKEX", "0700:HKEX", "", ""], ["9988:HKEX", "9988:HKEX", "", ""]] }] } },
  )?.code).toBe("no_data");
  expect(reportFailure(
    { empty: false, rowCount: 1, symbols: ["A", "B"], unavailableSymbols: ["A", "B"], errors: ["Insufficient shared return observations"], failed: true },
    "fn CORR A,B",
    { tables: { footer: [], tables: [{ title: "Correlation", columns: ["Pair", "Correlation", "Shared obs"], rows: [["A/B", "", 3]] }] } },
  )?.code).toBe("no_data");
});

test("shot --strict fails when a quote-monitor card clips its regular or extended price", () => {
  const resolved = {
    token: "QQ",
    label: "Quote Monitor",
    pane: { id: "quote-monitor", name: "Quote Monitor" },
    template: { id: "quote-monitor", paneId: "quote-monitor", label: "Quote Monitor" },
    capability: { id: "quote-monitor", botSafe: true, outputKind: "table", reportReadiness: "ready", screenshotReadiness: "live-dom" },
    instance: { instanceId: "qq-1", paneId: "quote-monitor", settings: {} },
    options: {},
  } as never;
  const shot = assessPaneScreenshot(
    resolved,
    { financials: [["XOM", {}]], options: {} } as never,
    {
      width: 1280,
      height: 720,
      visibleText: "XOM ExxonMobil Pre-Market $154.03 +0.98%",
      rows: [],
      reportRows: [],
      loadingStateDetected: false,
      errorStateDetected: false,
      emptyStateDetected: false,
      emptyStateMarkers: [],
      errorStateMarkers: [],
      semanticUi: [{
        id: "quote-monitor-card-clip",
        role: "figure-layout",
        label: "Quote Monitor",
        metadata: {
          figures: [{ label: "XOM price", value: "" }, { label: "XOM extended", value: "" }],
          omitted: ["XOM price", "XOM extended"],
        },
      }],
    } as never,
    "XOM",
    "/tmp/qq.png",
  );
  expect(shot.usable).toBe(false);
  expect(shotExitCode(shot, true)).toBe(CLI_EXIT_CODES.unusableShot);
});

test("QQ prints Fri close awaiting pre-market print, handles Sunday stamps, and footer newest observation includes extended prints", () => {
  const now = Date.parse("2026-12-14T11:05:00Z"); // Mon 06:05 ET = 19:05 HKT
  const friClose = Date.parse("2026-12-11T21:00:00Z");
  const monPm = Date.parse("2026-12-14T11:04:00Z"); // Mon 19:04 HKT
  const slb = createTestQuote({
    symbol: "SLB",
    exchangeName: "NYSE",
    listingExchangeName: "NYSE",
    marketState: "PRE",
    dataSource: "delayed",
    price: 44.11,
    regularClose: 44.11,
    regularChange: -2.47,
    regularChangePercent: -5.3,
    regularCloseSessionDate: "2026-12-11",
    changeSessionDate: "2026-12-14",
    extendedSessionPrint: false,
    lastUpdated: friClose,
  });
  const trowSunday = createTestQuote({
    symbol: "TROW",
    exchangeName: "NASDAQ",
    listingExchangeName: "NASDAQ",
    marketState: "PRE",
    dataSource: "delayed",
    price: 120.5,
    regularClose: 120.5,
    regularChange: -1.1,
    regularChangePercent: -0.9,
    regularCloseSessionDate: "2026-12-11",
    lastUpdated: Date.parse("2026-12-14T02:00:00Z"), // Sun 21:00 ET
  });
  const bp = createTestQuote({
    symbol: "BP",
    exchangeName: "NYSE",
    listingExchangeName: "NYSE",
    marketState: "PRE",
    dataSource: "delayed",
    price: 48.72,
    regularClose: 48.1,
    regularChange: -0.9,
    regularChangePercent: -1.84,
    regularCloseSessionDate: "2026-12-11",
    changeSessionDate: "2026-12-14",
    preMarketPrice: 48.72,
    preMarketChange: 0.62,
    preMarketChangePercent: 1.29,
    lastUpdated: monPm,
  });

  expect(quoteSessionLabel(slb, now)).toBe("Fri close");
  expect(quoteMonitorRow("SLB", slb, now).sessionLabel).toBe("Fri close");
  expect(quoteSessionLabel(trowSunday, now)).toBe("Fri close");
  expect(quoteHeadlineTime(trowSunday)).toBe(friClose);

  const mixed = quotesFreshness([slb, trowSunday, bp], undefined, now)!;
  expect(mixed.asOf).toBe(new Date(monPm).toISOString());
  expect(mixed.asOfLabel).toBe("newest observation");
  // Valuation freshness stays anchored to regular close rather than extended print.
  expect(valuationFreshness({ quote: bp, annualStatements: [], quarterlyStatements: [], priceHistory: [] }, now).asOf)
    .toBe(new Date(friClose).toISOString());
});

test("shared formatters never emit minus zero across carry percents, ratios, money, or helpers", () => {
  expect(formatFixed(-0.0003, 1)).toBe("0.0");
  expect(formatFixed(-0, 2)).toBe("0.00");
  expect(formatCurrency(-0.001, "USD")).toBe("$0.00");
  expect(formatTradeSize(-0)).toBe("0");
  expect(formatPercentileRank(-0.1)).toBe("0 pctl");
  expect(formatWithDivisor(-0.001, 1)).toBe("0.00");
  expect(formatCarryPercent(-0.0003137)).toBe("0.0%");
  expect(formatScreenValue("netDebtToEbitda", -0.004)).toBe("0.0x");
  expect(formatFractionPercentCell(-0.00001)).toBe("0.00%");
  expect(Object.is(roundedPercent(-0.001), 0)).toBe(true);
});

test("unpublished mainland weekdays require a current feed state and never project another open", () => {
  const now = Date.parse("2099-01-05T10:00:00+08:00");
  for (const exchange of ["SSE", "SZSE"]) {
    expect(venueMarketLine(exchange, now)).toBeNull();
    const quote = createTestQuote({ symbol: "000001", listingExchangeName: exchange, currency: "CNY",
      marketState: "REGULAR", lastUpdated: now });
    expect(quotesFreshness([quote], undefined, now)?.market).toEqual({ state: "open" });
    expect(quotesFreshness([{ ...quote, stale: true }], undefined, now)?.market).toBeUndefined();
    expect(quotesFreshness([{ ...quote, lastUpdated: now - 86400000 }], undefined, now)?.market).toBeUndefined();
    const closed = quotesFreshness([{ ...quote, marketState: "CLOSED" }], undefined, now);
    expect(closed?.market).toEqual({ state: "closed" });
    expect(closed?.asOfClose).toBeUndefined();
  }
});
