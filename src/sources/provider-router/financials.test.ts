import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  dropUnusableProviderQuote,
  mergeFinancials,
  mergeMissingStatementArrays,
  mergeRefreshedFinancials,
  providerFinancialsMatchTarget,
  isProviderQuoteUsableForCurrentSession,
} from "./financials";
import { createTestFinancials, createTestQuote } from "../../test-support/data-provider";
import { createDailyNavQuote } from "../../test-support/daily-nav";
import { isQuoteStaleForCurrentSession } from "../../market-data/quotes/freshness";
import { mapCloudFinancials } from "../gloomberb-cloud/normalizers";
import { withFiledTrailingEps, withFiledTrailingIncome } from "../../time-series/filed-trailing-eps";
import { createValuationCurrencyContext } from "../../time-series/valuation-currency";
import { mayPredateSplit, statementTradingBasisNote, withStatementsOnTradingBasis } from "../../market-data/statement-split-basis";
import { withShareMultiples } from "../../utils/share-multiples";
import { exportedFundamentals } from "../../utils/price-earnings";
import { filedTrailingEpsBasis, reconcileDividendPayout } from "../../plugins/builtin/equities/dividend-yield/client";
import { regularSessionMarketCapitalization } from "../../market-data/quotes/regular-session-valuation";
import { buildOverviewStats, listingCapNote } from "../../plugins/builtin/equities/ticker-detail/overview/model";
import { noAnalystActionsText, noAnalystCoverageText } from "../../plugins/builtin/equities/research/client";

test("cross-listed cap notes describe only the share product the overview actually shows", () => {
  const quote = createTestQuote({ symbol: "1211", price: 59.9, currency: "HKD", marketCap: 599_000 });
  const record = { quote, fundamentals: { sharesOutstanding: 10_000 } };
  const cap = regularSessionMarketCapitalization(record);
  expect(listingCapNote(cap, record, true)).toContain("59.9 HKD × 10,000");
  expect(listingCapNote(cap, record, false)).toBeNull();
  expect(listingCapNote(null, record, true)).toBeNull();
  expect(listingCapNote(cap, { quote }, true)).toBeNull();
  expect(listingCapNote(cap, { ...record, quote: { ...quote, currency: "CNY" } }, true)).toBeNull();
  expect(listingCapNote(cap, { ...record, quote: { ...quote, isDepositaryReceipt: true } }, true)).toBeNull();
  expect(listingCapNote(cap, { quote, fundamentals: { ...record.fundamentals, shareBasis: "depositary_receipt" } }, true)).toBeNull();
  for (const marketCap of [550_000, 250_000]) {
    const different = { ...record, quote: { ...quote, marketCap } };
    expect(listingCapNote(regularSessionMarketCapitalization(different), different, true)).toBeNull();
  }
});

test("a preferred listing never inherits earnings or reprices a multiple from an older cache entry", () => {
  const row = { date: "2025-12-31", currency: "USD", totalRevenue: 100, netIncome: 20, availableAt: "2026-02-01" };
  const old = createTestFinancials({
    quote: createTestQuote({ price: 20, marketCap: 200 }),
    fundamentals: { eps: 2, trailingPE: 10, forwardPE: 8, forwardEps: 2.5, sharesOutstanding: 10 },
    annualStatements: [{ ...row, eps: 2, basicEps: 2, basicShares: 10 }],
  });
  const preferred = mapCloudFinancials({
    fundamentals: { commonShareFiguresUnavailable: true, dividendRate: 1, dividendYield: 0.05,
      unavailableFields: ["marketCap", "enterpriseValue", "enterpriseToRevenue"] },
    annualStatements: [row], quarterlyStatements: [], priceHistory: [],
  });
  for (const merged of [mergeFinancials(old, preferred)!, mergeFinancials(preferred, old)!,
    mergeRefreshedFinancials(old, preferred), mergeMissingStatementArrays(old, preferred)]) {
    const { fundamentals, quote, annualStatements } = withFiledTrailingEps(merged);
    expect(fundamentals?.dividendRate).toBe(1);
    expect(annualStatements[0]?.totalRevenue).toBe(100);
    expect(annualStatements[0]?.eps).toBeUndefined();
    expect(quote?.marketCap).toBeUndefined();
    for (const key of ["eps", "trailingPE", "forwardPE", "forwardEps", "sharesOutstanding"] as const)
      expect(fundamentals?.[key]).toBeUndefined();
    const stats = buildOverviewStats({ quote, fundamentals, financialCurrency: "USD", quoteCurrency: "USD",
      baseCurrency: "USD", toBase: (value) => value });
    expect(stats.filter(row => /P\/E|EPS/.test(row.label) && row.value !== "—")).toEqual([]);
  }
});

test("a filed predecessor series survives cloud normalization and cache merges without becoming the listed share's earnings", () => {
  const statementScope = { registrant: "0002128626", basis: "predecessor" as const, label: "Corteva consolidated (accounting predecessor)" };
  const quarter = { date: "2026-09-30", currency: "USD", totalRevenue: 2458e6, eps: -0.85, statementScope };
  const filed = mapCloudFinancials({ statementScope, quarterlyStatements: [quarter], annualStatements: [], priceHistory: [],
    financialCurrency: "USD", fundamentals: { marketCap: 40e9 } });
  const old = createTestFinancials({ quote: createTestQuote({ symbol: "VYLR", listingExchangeName: "NYSE" }),
    fundamentals: { trailingPE: 347.35 }, annualStatements: [{ date: "2025-12-31", totalRevenue: 10067e6 }],
    quarterlyStatements: [{ date: quarter.date, totalRevenue: 905e6, netIncome: -475e6 }] });
  expect(providerFinancialsMatchTarget(old, "VYLR", "NYSE")).toBe(false);
  expect(providerFinancialsMatchTarget(filed, "VYLR", "NYSE")).toBe(true);
  for (const result of [mergeFinancials(old, filed)!, mergeFinancials(filed, old)!, mergeRefreshedFinancials(old, filed), mergeMissingStatementArrays(old, filed)]) {
    expect(result.statementScope).toEqual(statementScope);
    expect(result.annualStatements).toEqual([]);
    expect(result.quarterlyStatements[0]?.totalRevenue).toBe(2458e6);
    expect(result.quarterlyStatements[0]?.netIncome).toBeUndefined();
    expect(withFiledTrailingEps(result).fundamentals?.trailingPE).toBeUndefined();
    expect(createValuationCurrencyContext(result).priceInStatementUnits(quarter, 70)).toBeNull();
  }
});

test("a reviewed standalone statement replaces historical caches atomically and can price only its own earnings", () => {
  const home = { registrant: "0002128626", basis: "standalone" as const, entity: "vylor-standalone", label: "Vylor standalone (as filed)" };
  const predecessor = { ...home, basis: "predecessor" as const, entity: "corteva-consolidated" };
  const year = { statementScope: home, date: "2027-12-31", availableAt: "2028-02-15", currency: "USD", eps: 3, totalRevenue: 120e6 };
  const book = mapCloudFinancials({ statementScope: home, statementReview: { status: "pending", reviewedThrough: "2028-02-15" },
    annualStatements: [year], quarterlyStatements: [], financialCurrency: "USD", priceHistory: [],
    fundamentals: { marketCap: 1000, trailingPeriodEnd: year.date, epsCurrency: "USD", eps: 3, trailingPE: 20 } });
  book.quote = createTestQuote({ symbol: "VYLR", currency: "USD", price: 60, listingExchangeName: "NYSE", lastUpdated: Date.parse("2028-02-16") });
  const old = createTestFinancials({ quarterlyStatements: [{ date: year.date, eps: 900 }], annualStatements: [] });
  for (const cached of [old, { ...old, statementScope: predecessor }]) {
    for (const result of [mergeFinancials(cached, book)!, mergeFinancials(book, cached)!, mergeMissingStatementArrays(cached, book), mergeRefreshedFinancials(book, cached)]) {
      expect(result.statementScope).toEqual(home);
      expect(result.statementReview).toEqual(book.statementReview);
      expect(result.quarterlyStatements).toEqual([]);
      expect(result.annualStatements).toEqual(book.annualStatements);
    }
  }
  const price = createValuationCurrencyContext(book);
  expect(price.priceInStatementUnits(year, 60)).toBe(60);
  expect(price.priceInStatementUnits({ ...year, statementScope: predecessor }, 60)).toBeNull();
  expect(price.priceInStatementUnits({ ...year, statementScope: undefined }, 60)).toBeNull();
  expect(withFiledTrailingEps(book, Date.parse("2028-02-16")).fundamentals?.trailingPE).toBe(20);
  expect(withFiledTrailingEps(book, Date.parse("2028-02-14")).fundamentals?.trailingPE).toBeUndefined();
  expect(withFiledTrailingEps({ ...book, quarterlyStatements: old.quarterlyStatements }, Date.parse("2028-02-16")).fundamentals?.trailingPE).toBeUndefined();
});

describe("provider-router financial quote usability", () => {
  let clock: ReturnType<typeof spyOn>;
  beforeEach(() => {
    clock = spyOn(Date, "now").mockReturnValue(Date.parse("2026-09-14T18:00:00Z"));
  });
  afterEach(() => clock.mockRestore());

  test("price and embedded financials keep the latest Nasdaq close on Thanksgiving without an active-session age bound", () => {
    clock.mockReturnValue(Date.parse("2026-11-26T15:00:00Z"));
    const quote = createTestQuote({ symbol: "NVDA", listingExchangeName: "NASDAQ", marketState: "CLOSED",
      stale: false, dataSource: "delayed", lastUpdated: Date.parse("2026-11-26T00:59:59.082Z") });
    expect(isProviderQuoteUsableForCurrentSession(quote, "NASDAQ", "NVDA")).toBe(true);
    const financials = { quote, annualStatements: [], quarterlyStatements: [], priceHistory: [] };
    expect(dropUnusableProviderQuote(financials, "NASDAQ").quote).toEqual(quote);
  });

  test.each([
    ["HKEX", "0700", "2026-10-01T03:00:00Z", "2026-09-30T08:08:00Z", "2026-09-29T08:08:00Z"],
    ["SSE", "600519", "2026-10-01T03:00:00Z", "2026-09-30T07:04:07Z", "2026-09-29T07:04:07Z"],
    ["SZSE", "301219", "2026-10-01T03:00:00Z", "2026-09-30T07:04:07Z", "2026-09-29T07:04:07Z"],
    ["JPX", "7203", "2026-11-03T02:00:00Z", "2026-11-02T06:30:00Z", "2026-10-30T06:30:00Z"],
    ["NSE", "RELIANCE", "2026-10-02T05:30:00Z", "2026-10-01T10:00:00Z", "2026-09-30T10:00:00Z"],
  ])("a carried REGULAR label does not reopen a published %s holiday", (venue, symbol, now, close, olderClose) => {
    clock.mockReturnValue(Date.parse(now));
    const latest = createTestQuote({ symbol, listingExchangeName: venue, marketState: "REGULAR",
      dataSource: "delayed", lastUpdated: Date.parse(close) });
    const older = { ...latest, lastUpdated: Date.parse(olderClose) };
    expect(isQuoteStaleForCurrentSession(latest)).toBe(false);
    expect(isQuoteStaleForCurrentSession(older)).toBe(true);
    expect(isProviderQuoteUsableForCurrentSession(latest, venue)).toBe(true);
    expect(isProviderQuoteUsableForCurrentSession(older, venue)).toBe(false);
  });

  test("accepts the dated daily NAV in quotes and embedded financials during regular hours", () => {
    clock.mockReturnValue(Date.parse("2026-10-07T15:00:00Z"));
    const quote = createDailyNavQuote();
    expect(isProviderQuoteUsableForCurrentSession(quote, "NASDAQ", "VFIAX")).toBe(true);
    const financials = { quote, annualStatements: [], quarterlyStatements: [], priceHistory: [] };
    expect(dropUnusableProviderQuote(financials, "NASDAQ").quote).toEqual(quote);
    expect(isProviderQuoteUsableForCurrentSession(quote, "NYSE", "VFIAX")).toBe(false);
    expect(isProviderQuoteUsableForCurrentSession(quote, "NASDAQ", "FXAIX")).toBe(false);
    expect(isProviderQuoteUsableForCurrentSession({ ...quote, listingExchangeName: undefined,
      exchangeName: undefined }, "NASDAQ", "VFIAX")).toBe(false);
    for (const invalid of [{ stale: true }, { changeSessionDate: "2026-10-05" }, { instrumentType: "ETF" }]) {
      expect(dropUnusableProviderQuote({ ...financials, quote: { ...quote, ...invalid } }, "NASDAQ").quote).toBeUndefined();
    }
    clock.mockReturnValue(Date.parse("2026-10-08T07:59:59.999Z"));
    expect(dropUnusableProviderQuote(financials, "NASDAQ").quote).toEqual(quote);
    clock.mockReturnValue(Date.parse("2026-10-08T08:00:00Z"));
    expect(dropUnusableProviderQuote(financials, "NASDAQ").quote).toBeUndefined();
  });

  test("rejects active-session labels without active-session prices", () => {
    clock.mockReturnValue(Date.parse("2026-09-14T11:00:00Z"));
    expect(isProviderQuoteUsableForCurrentSession(createTestQuote({
      listingExchangeName: "NASDAQ",
      marketState: "PRE",
      lastUpdated: Date.now(),
    }), "NASDAQ")).toBe(false);
  });

  test("keeps the previous close before any pre-market trade, but not an older one", () => {
    // Wednesday 05:30 New York; Tuesday's last print was the 16:00 close.
    clock.mockReturnValue(Date.parse("2026-09-23T09:30:00Z"));
    const close = createTestQuote({ listingExchangeName: "NYSE", marketState: "PRE", dataSource: "delayed",
      lastUpdated: Date.parse("2026-09-22T20:00:00Z") });
    expect(isProviderQuoteUsableForCurrentSession(close, "NYSE")).toBe(true);
    expect(isProviderQuoteUsableForCurrentSession({ ...close, preMarketPrice: 101 }, "NYSE")).toBe(true);
    expect(isProviderQuoteUsableForCurrentSession({ ...close, marketState: "CLOSED" }, "NYSE")).toBe(false);
    expect(isProviderQuoteUsableForCurrentSession({ ...close, lastUpdated: Date.parse("2026-09-21T20:00:00Z") }, "NYSE")).toBe(false);
    // Yesterday's own pre-market print is not a close.
    expect(isProviderQuoteUsableForCurrentSession({ ...close, preMarketPrice: 101,
      lastUpdated: Date.parse("2026-09-22T12:30:00Z") }, "NYSE")).toBe(false);
    // After the Labor Day closure, Friday is the previous session.
    clock.mockReturnValue(Date.parse("2026-09-08T09:30:00Z"));
    expect(isProviderQuoteUsableForCurrentSession({ ...close, lastUpdated: Date.parse("2026-09-04T20:00:00Z") }, "NYSE")).toBe(true);
  });

  test("keeps today's regular close before any after-hours trade, however old, but not an older one", () => {
    // Friday 2026-10-09: the 15:51 print is the last one, and nothing has traded since the 16:00 close.
    const close = createTestQuote({ listingExchangeName: "NYSE", marketState: "POST", dataSource: "delayed",
      lastUpdated: Date.parse("2026-10-09T19:51:00Z") });
    for (const now of ["2026-10-09T20:06:00Z", "2026-10-09T21:30:00Z", "2026-10-09T23:30:00Z"]) {
      clock.mockReturnValue(Date.parse(now));
      expect(isProviderQuoteUsableForCurrentSession(close, "NYSE"), now).toBe(true);
      expect(isProviderQuoteUsableForCurrentSession({ ...close, marketState: "CLOSED" }, "NYSE"), now).toBe(true);
      // With an after-hours price the print's own age counts again: 15 minutes old at 16:06, then too old.
      expect(isProviderQuoteUsableForCurrentSession({ ...close, postMarketPrice: 101 }, "NYSE"), now).toBe(now === "2026-10-09T20:06:00Z");
      expect(isProviderQuoteUsableForCurrentSession({ ...close, marketState: "REGULAR" }, "NYSE"), now).toBe(false);
      expect(isProviderQuoteUsableForCurrentSession({ ...close, stale: true }, "NYSE"), now).toBe(false);
      // Yesterday's close and this morning's pre-market print are not today's.
      expect(isProviderQuoteUsableForCurrentSession({ ...close, lastUpdated: Date.parse("2026-10-08T19:51:00Z") }, "NYSE"), now).toBe(false);
      expect(isProviderQuoteUsableForCurrentSession({ ...close, lastUpdated: Date.parse("2026-10-09T12:00:00Z") }, "NYSE"), now).toBe(false);
    }
  });

  test("keeps a Tokyo close through published exchange holidays", () => {
    const toyota = createTestQuote({ symbol: "7203.T", listingExchangeName: "JPX", marketState: "CLOSED",
      dataSource: "delayed", lastUpdated: Date.parse("2026-09-18T06:30:00Z") });
    // Sep 21-23 2026 are JPX holidays; Sep 24 trades again.
    for (const now of ["2026-09-23T02:00:00Z", "2026-09-23T23:30:00Z"]) {
      clock.mockReturnValue(Date.parse(now));
      expect(isProviderQuoteUsableForCurrentSession(toyota, "JPX")).toBe(true);
    }
    clock.mockReturnValue(Date.parse("2026-09-24T23:30:00Z"));
    expect(isProviderQuoteUsableForCurrentSession(toyota, "JPX")).toBe(false);
  });

  test("keeps an NSE close through a published holiday and the weekend after it", () => {
    const nifty = createTestQuote({ symbol: "^NSEI", listingExchangeName: "NSE", marketState: "CLOSED",
      dataSource: "delayed", lastUpdated: Date.parse("2026-10-01T10:00:00Z") });
    // Fri Oct 2 2026 (Gandhi Jayanti) is closed; Mon Oct 5 trades again.
    for (const now of ["2026-10-03T06:00:00Z", "2026-10-05T03:00:00Z"]) {
      clock.mockReturnValue(Date.parse(now));
      expect(isProviderQuoteUsableForCurrentSession(nifty, "NSE")).toBe(true);
    }
    clock.mockReturnValue(Date.parse("2026-10-06T02:00:00Z"));
    expect(isProviderQuoteUsableForCurrentSession(nifty, "NSE")).toBe(false);
  });

  test("keeps Chinese closes through National Day, but rejects older or unusable observations", () => {
    for (const [symbol, exchange] of [["601138.SS", "SSE"], ["301219.SZ", "SZSE"]]) {
      const close = createTestQuote({ symbol, listingExchangeName: exchange, marketState: "CLOSED",
        dataSource: "delayed", lastUpdated: Date.parse("2026-09-30T07:04:07Z") });
      // Oct 1-7 are closed; Oct 8 opens at 09:30 Shanghai.
      for (const now of ["2026-10-04T08:00:00Z", "2026-10-07T08:00:00Z", "2026-10-08T01:00:00Z"]) {
        clock.mockReturnValue(Date.parse(now));
        expect(isProviderQuoteUsableForCurrentSession(close, exchange)).toBe(true);
        expect(isProviderQuoteUsableForCurrentSession({ ...close, stale: true }, exchange)).toBe(false);
        for (const lastUpdated of [Date.parse("2026-09-29T07:04:07Z"), 0, NaN, Date.now() + 60 * 60_000]) {
          expect(isProviderQuoteUsableForCurrentSession({ ...close, lastUpdated }, exchange)).toBe(false);
        }
      }
      // Tuesday 09:35 Shanghai is still before the delayed feed's first session prints.
      clock.mockReturnValue(Date.parse("2026-10-13T01:35:00Z"));
      expect(isProviderQuoteUsableForCurrentSession({ ...close,
        lastUpdated: Date.parse("2026-10-12T07:00:00Z"),
      }, exchange)).toBe(true);
    }
  });

  test("rejects old active-session provider quotes", () => {
    expect(isProviderQuoteUsableForCurrentSession(createTestQuote({
      listingExchangeName: "FWB2",
      marketState: "REGULAR",
      lastUpdated: Date.now() - 20 * 60_000,
    }), "FWB2")).toBe(false);
  });

  test("accepts a streamed 15-minute delayed quote during the active session", () => {
    expect(
      isProviderQuoteUsableForCurrentSession(
        createTestQuote({
          dataSource: "delayed",
          listingExchangeName: "NASDAQ",
          marketState: "REGULAR",
          lastUpdated: Date.now() - 15 * 60_000,
        }),
        "NASDAQ",
      ),
    ).toBe(true);
  });

  test("keeps a delayed quote the server cache has aged past twenty minutes", () => {
    expect(isProviderQuoteUsableForCurrentSession(createTestQuote({
      dataSource: "delayed",
      listingExchangeName: "NASDAQ",
      marketState: "REGULAR",
      lastUpdated: Date.now() - 25 * 60_000,
    }), "NASDAQ")).toBe(true);
  });

  test("still rejects a delayed quote the provider stopped updating", () => {
    expect(isProviderQuoteUsableForCurrentSession(createTestQuote({
      dataSource: "delayed",
      listingExchangeName: "NASDAQ",
      marketState: "REGULAR",
      lastUpdated: Date.now() - 35 * 60_000,
    }), "NASDAQ")).toBe(false);
  });

  test("keeps a closed Asian index that Gloom still labels POST hours after the close", () => {
    expect(isProviderQuoteUsableForCurrentSession(createTestQuote({
      symbol: "^N225",
      dataSource: "delayed",
      listingExchangeName: "OSAKA",
      marketState: "POST",
      lastUpdated: Date.now() - 6 * 60 * 60_000,
    }), "OSAKA")).toBe(true);
  });

  test("keeps an OSAKA Nikkei pre-lunch print usable through Tokyo's break and reopen lag, then ages it out", () => {
    const nikkei = createTestQuote({
      symbol: "^N225",
      dataSource: "delayed",
      listingExchangeName: "OSAKA",
      exchangeName: "OSAKA",
      marketState: "REGULAR",
      lastUpdated: Date.parse("2026-12-07T02:30:00Z"),
    });
    clock.mockReturnValue(Date.parse("2026-12-07T03:34:00Z"));
    expect(isProviderQuoteUsableForCurrentSession(nikkei, "OSAKA", "^N225")).toBe(true);
    clock.mockReturnValue(Date.parse("2026-12-07T04:10:00Z"));
    expect(isProviderQuoteUsableForCurrentSession(nikkei, "OSAKA", "^N225")).toBe(false);
  });

  test("still ages out a US after-hours quote the provider stopped updating", () => {
    clock.mockReturnValue(Date.parse("2026-09-14T22:00:00Z"));
    expect(isProviderQuoteUsableForCurrentSession(createTestQuote({
      listingExchangeName: "NASDAQ",
      marketState: "POST",
      postMarketPrice: 101,
      lastUpdated: Date.now() - 15 * 60_000,
    }), "NASDAQ")).toBe(false);
  });

  test("retained US session labels stop the intraday age limit only outside active hours", () => {
    for (const marketState of ["PRE", "REGULAR", "POST"] as const) {
      const quote = createTestQuote({ listingExchangeName: "NASDAQGM", marketState, preMarketPrice: 101, postMarketPrice: 102,
        lastUpdated: Date.parse("2026-09-11T23:58:46Z"), dataSource: "delayed" });
      for (const time of ["2026-09-12T03:01:00Z", "2026-09-12T16:00:00Z", "2026-09-14T07:59:59Z"]) {
        clock.mockReturnValue(Date.parse(time));
        // A retained REGULAR label still follows its existing overnight date
        // policy; PRE/POST closing observations may survive the weekend.
        expect(isProviderQuoteUsableForCurrentSession(quote)).toBe(!(marketState === "REGULAR" && time === "2026-09-12T16:00:00Z"));
        expect(isProviderQuoteUsableForCurrentSession({ ...quote, stale: true })).toBe(false);
      }
      clock.mockReturnValue(Date.parse("2026-09-15T02:00:00Z"));
      expect(isProviderQuoteUsableForCurrentSession(quote)).toBe(false);
    }
    for (const [time, marketState] of [["2026-09-14T11:00:00Z", "PRE"], ["2026-09-14T18:00:00Z", "REGULAR"], ["2026-09-14T22:00:00Z", "POST"]] as const) {
      clock.mockReturnValue(Date.parse(time));
      const quote = createTestQuote({ listingExchangeName: "NASDAQGM", marketState, preMarketPrice: 101, postMarketPrice: 102,
        lastUpdated: Date.now() - 31 * 60_000, dataSource: "delayed" });
      expect(isProviderQuoteUsableForCurrentSession(quote)).toBe(false);
      expect(isProviderQuoteUsableForCurrentSession({ ...quote, lastUpdated: Date.now() - 16 * 60_000 })).toBe(true);
    }
  });

  test("rejects empty zero provider quotes", () => {
    expect(isProviderQuoteUsableForCurrentSession(createTestQuote({
      price: 0,
      change: 0,
      changePercent: 0,
      listingExchangeName: "SFB",
      lastUpdated: Date.now(),
    }), "SFB")).toBe(false);
  });

  test("strips unusable quotes while preserving non-quote financials", () => {
    const value = dropUnusableProviderQuote(createTestFinancials({
      profile: { sector: "Industrials" },
      quote: createTestQuote({
        price: 0,
        change: 0,
        changePercent: 0,
        listingExchangeName: "SFB",
      }),
    }), "SFB");

    expect(value.profile?.sector).toBe("Industrials");
    expect(value.quote).toBeUndefined();
  });
});


test("keeps incompatible and unverified reporting currencies out of merged valuation inputs", () => {
  const primary = createTestFinancials({ fundamentals: { financialCurrency: "USD", revenue: 100 } });
  const fallback = createTestFinancials({ fundamentals: { financialCurrency: "TWD", revenue: 3000, freeCashFlow: 500 } });
  expect(mergeFinancials(primary, fallback)?.fundamentals).toEqual({ financialCurrency: "USD", revenue: 100 });
  primary.fundamentals!.financialCurrency = undefined;
  expect(mergeFinancials(primary, fallback)?.fundamentals?.financialCurrency).toBeUndefined();
});

test("does not attach another observation's currency to merged free cash flow", () => {
  const valued = createTestFinancials({ fundamentals: { revenue: 450, financialCurrency: "CAD" } });
  const older = createTestFinancials({ fundamentals: { freeCashFlow: -70 } });
  expect(mergeFinancials(valued, older)?.fundamentals).toMatchObject({ freeCashFlow: -70, freeCashFlowCurrency: null });
  older.fundamentals!.freeCashFlowCurrency = "USD";
  expect(mergeFinancials(valued, older)?.fundamentals).toMatchObject({ freeCashFlow: -70, freeCashFlowCurrency: "USD" });
  valued.fundamentals!.freeCashFlow = -50;
  expect(mergeFinancials(valued, older)?.fundamentals).toMatchObject({ freeCashFlow: -50, freeCashFlowCurrency: "CAD" });
});

test("a TTM conversion stays with the currency it describes, from a cached snapshot or a fresh one", () => {
  const ttmConversion = { from: "EUR", rate: 1.12571, asOf: "2026-10-09", eps: "report_date" as const };
  const converted = createTestFinancials({ fundamentals: { financialCurrency: "USD", revenue: 54.63e9, ttmConversion } });
  // A quote-only refresh keeps the cached block's unit and its conversion.
  expect(mergeFinancials(createTestFinancials({ fundamentals: { beta: 0.94 } }), converted)?.fundamentals)
    .toMatchObject({ financialCurrency: "USD", ttmConversion });
  // A fresh block in its own currency, or one without a unit, does not inherit an older conversion.
  const sameUnit = createTestFinancials({ fundamentals: { financialCurrency: "USD", revenue: 55e9 } });
  expect(mergeFinancials(sameUnit, converted)?.fundamentals?.ttmConversion).toBeUndefined();
  const unlabelled = createTestFinancials({ fundamentals: { revenue: 55e9 } });
  expect(mergeFinancials(unlabelled, converted)?.fundamentals).not.toHaveProperty("ttmConversion");
});

test("an EPS currency stays with its block, and a P/E's EPS rate with that P/E", () => {
  // CCU: CLP amounts, USD EPS. LIN on XETRA: a EUR P/E on USD EPS.
  const ccu = createTestFinancials({ fundamentals: { financialCurrency: "CLP", epsCurrency: "USD", eps: 0.61, revenue: 2.91e12 } });
  expect(mergeFinancials(createTestFinancials({ fundamentals: { beta: 0.26 } }), ccu)?.fundamentals)
    .toMatchObject({ financialCurrency: "CLP", epsCurrency: "USD" });
  const unlabelled = createTestFinancials({ fundamentals: { eps: 0.6, revenue: 2.9e12 } });
  expect(mergeFinancials(unlabelled, ccu)?.fundamentals).not.toHaveProperty("epsCurrency");
  const trailingPEConversion = { from: "USD", rate: 0.8924 };
  const lin = createTestFinancials({ fundamentals: { financialCurrency: "USD", eps: 14.61, trailingPE: 33.16, trailingPEConversion } });
  expect(mergeFinancials(createTestFinancials({ fundamentals: { beta: 0.9 } }), lin)?.fundamentals)
    .toMatchObject({ trailingPE: 33.16, trailingPEConversion });
  const repriced = createTestFinancials({ fundamentals: { financialCurrency: "USD", eps: 14.61, trailingPE: 30 } });
  expect(mergeFinancials(repriced, lin)?.fundamentals).not.toHaveProperty("trailingPEConversion");
});

test("fallback reporting currency does not label unknown primary statement units", () => {
  const primary = createTestFinancials({ annualStatements: [{ date: "2025-12-31", totalRevenue: 100 }] });
  const fallback = createTestFinancials({ financialCurrency: "TWD", annualStatements: [{ date: "2024-12-31", currency: "TWD", totalRevenue: 3000 }] });
  expect(mergeMissingStatementArrays(primary, fallback).financialCurrency).toBeUndefined();
  expect(mergeFinancials(primary, fallback)?.financialCurrency).toBeUndefined();
});

test("yield basis and source stay attached to the selected yield observation", () => {
  const forward = createTestFinancials({ fundamentals: { dividendYield: 0.0399, dividendYieldBasis: "forward", dividendYieldSource: "gloom" } });
  const trailing = createTestFinancials({ fundamentals: { dividendYield: 0.03, dividendYieldBasis: "trailing", dividendYieldSource: "gloom", revenue: 100 } });
  expect(mergeFinancials(forward, trailing)?.fundamentals).toMatchObject({ dividendYield: 0.0399, dividendYieldBasis: "forward", dividendYieldSource: "gloom", revenue: 100 });
  const unknown = createTestFinancials({ fundamentals: { dividendYield: 0.16 } });
  expect(mergeFinancials(unknown, forward)?.fundamentals?.dividendYieldBasis).toBeUndefined();
  expect(mergeFinancials(unknown, forward)?.fundamentals?.dividendYieldSource).toBeUndefined();
  expect(mergeFinancials(createTestFinancials({ fundamentals: { revenue: 200 } }), forward)?.fundamentals).toMatchObject({ dividendYield: 0.0399, dividendYieldBasis: "forward", dividendYieldSource: "gloom" });
});

test("per-share bases that reprice a multiple stay with that multiple's observation", () => {
  // The fresh block withdrew its bases; an older fallback's must not pair with the new multiple and yield.
  const fresh = createTestFinancials({ fundamentals: { forwardPE: 30, dividendYield: 0.01 } });
  const older = createTestFinancials({ fundamentals: { forwardPE: 20, forwardEps: 5, dividendYield: 0.02, dividendRate: 2, revenue: 100 } });
  const merged = mergeFinancials(fresh, older)?.fundamentals;
  expect(merged).toMatchObject({ forwardPE: 30, dividendYield: 0.01, revenue: 100 });
  expect(merged?.forwardEps).toBeUndefined();
  expect(merged?.dividendRate).toBeUndefined();
  expect(mergeFinancials(createTestFinancials({ fundamentals: { revenue: 200 } }), older)?.fundamentals)
    .toMatchObject({ forwardPE: 20, forwardEps: 5, dividendYield: 0.02, dividendRate: 2 });
  // Enrichment keeps the cached multiple and yield, but a base the same source withdrew stops repricing them.
  const enriched = mergeRefreshedFinancials(older, fresh).fundamentals;
  expect(enriched).toMatchObject({ forwardPE: 20, dividendYield: 0.02, revenue: 100 });
  expect(enriched?.forwardEps).toBeUndefined();
  expect(enriched?.dividendRate).toBeUndefined();
  // A response without the multiple or yield withdrew nothing.
  expect(mergeRefreshedFinancials(older, createTestFinancials({ fundamentals: { revenue: 200 } })).fundamentals)
    .toMatchObject({ forwardEps: 5, dividendRate: 2 });
});

test("a block that read next year's consensus stands whole: a forecast loss or none never takes an older multiple", () => {
  const vendor = createTestFinancials({ fundamentals: { forwardPE: 1.67, revenue: 100 } });
  const none = createTestFinancials({ fundamentals: { forwardEpsPeriodEnd: null, eps: -329 } });
  const merged = mergeFinancials(none, vendor)?.fundamentals;
  expect(merged).toMatchObject({ forwardEpsPeriodEnd: null, revenue: 100 });
  expect(merged?.forwardPE).toBeUndefined();
  const loss = createTestFinancials({ fundamentals: { forwardEps: -4.19, forwardEpsPeriodEnd: "2026-12-31", forwardEpsCurrency: "USD" } });
  expect(mergeFinancials(loss, vendor)?.fundamentals).toMatchObject({ forwardEps: -4.19, forwardEpsPeriodEnd: "2026-12-31" });
  expect(mergeFinancials(loss, vendor)?.fundamentals?.forwardPE).toBeUndefined();
  // A refresh that read consensus replaces a cached one's year, figure and multiple together.
  const cached = createTestFinancials({ fundamentals: { forwardPE: 2.4, forwardEps: 2.08, forwardEpsPeriodEnd: "2027-12-31", forwardEpsCurrency: "USD" } });
  const refreshed = mergeRefreshedFinancials(cached, none).fundamentals;
  expect(refreshed).toMatchObject({ forwardEpsPeriodEnd: null });
  expect(refreshed?.forwardPE).toBeUndefined();
  expect(refreshed?.forwardEps).toBeUndefined();
});

// SMSN on the LSE: Gloom Cloud withholds a GDR's cap that was its price x Samsung's ordinaries (27.34T USD).
test("a withheld market cap stays withheld over an older cached one, until a fresh observation serves a cap", () => {
  const withheld = createTestFinancials({ fundamentals: {
    unavailableFields: ["marketCap", "enterpriseValue", "enterpriseToRevenue"], marketCapUnavailable: "receipt-priced-as-ordinary",
  } });
  const cached = createTestFinancials({ fundamentals: { marketCap: 27_342_862_889_112, marketCapCurrency: "USD", revenue: 100 } });
  for (const merged of [mergeFinancials(withheld, cached)?.fundamentals, mergeRefreshedFinancials(cached, withheld).fundamentals]) {
    expect(merged?.marketCap).toBeUndefined();
    expect(merged).toMatchObject({ marketCapUnavailable: "receipt-priced-as-ordinary", revenue: 100 });
  }
  // A fresh cap ends the withholding and its reason.
  const priced = mergeFinancials(createTestFinancials({ fundamentals: { marketCap: 995_900_000_000, marketCapCurrency: "USD" } }), withheld)
    ?.fundamentals;
  expect(priced).toMatchObject({ marketCap: 995_900_000_000 });
  expect(priced?.unavailableFields).not.toContain("marketCap");
  expect(priced?.marketCapUnavailable).toBeUndefined();
});

// SMSN on the LSE on 2026-12-01, served before the service checked statements with no income averages: 3,685.90 USD
// x Samsung's 6.51bn ordinaries, 24T.
test("a receipt's cap on the company's ordinary shares is withheld as it is read, whichever record it is on", () => {
  const served = (overrides: { adrRatio?: number; marketCap?: number }) => mapCloudFinancials({
    quote: { symbol: "SMSN", price: 3685.9, currency: "USD", isDepositaryReceipt: true, marketCap: overrides.marketCap ?? 24_002_263_364_547,
      ...overrides.adrRatio ? { adrRatio: overrides.adrRatio } : {} },
    fundamentals: { marketCap: overrides.marketCap ?? 24_002_263_364_547, marketCapCurrency: "USD", sharesOutstanding: 6_511_922_712,
      enterpriseValue: 23_863_099_058_030, isDepositaryReceipt: true },
    annualStatements: [],
    quarterlyStatements: [{ date: "2026-09-30", ordinarySharesNumber: 6_511_922_712 }],
    priceHistory: [],
  } as never);
  const withheld = served({});
  expect(withheld.quote?.marketCap).toBeUndefined();
  expect(withheld.fundamentals?.marketCap).toBeUndefined();
  expect(withheld.fundamentals?.enterpriseValue).toBeUndefined();
  expect(withheld.fundamentals).toMatchObject({
    marketCapUnavailable: "receipt-priced-as-ordinary",
    unavailableFields: expect.arrayContaining(["marketCap", "enterpriseValue"]),
    sharesOutstanding: 6_511_922_712,
  });
  // A receipt known to be one share keeps it, and so does a cap on the receipts (6.51bn / 25).
  expect(served({ adrRatio: 1 }).fundamentals?.marketCap).toBe(24_002_263_364_547);
  expect(served({ marketCap: 960_090_000_000 }).fundamentals?.marketCap).toBe(960_090_000_000);
});

// Sandisk's 8-for-1 of 20 Nov 2026 went ex after its 10-Q of 30 Oct: prices and the served count are on the new basis,
// the filings on the old one.
test("statement EPS and share counts move onto a split no filing reflects yet, and are withheld where the counts cannot place them", () => {
  const split = { date: "2026-11-20", fromFactor: 1, toFactor: 8 };
  // Four back-to-back quarters of pre-split EPS (124.6) against a served trailing EPS on the new basis.
  const quarters = [["2026-10-02", 52.6, "2026-10-30"], ["2026-07-03", 43.97, "2026-08-21"], ["2026-04-03", 23.03, "2026-05-01"],
    ["2026-01-02", 5, "2026-02-05"]].map(([date, eps, filed]) => ({ date: date as string, eps: eps as number, basicShares: 146.5e6, availableAt: filed as string }));
  const sandisk = (sharesOutstanding: number, fundamentals: Record<string, unknown> = {}) => createTestFinancials({
    fundamentals: { sharesOutstanding, ...fundamentals },
    annualStatements: [{ date: "2026-07-03", eps: 73.76, dilutedShares: 146e6, availableAt: "2026-08-21" }],
    quarterlyStatements: quarters,
  });
  const moved = withStatementsOnTradingBasis(sandisk(1_172e6), [split], "2026-12-01");
  expect(moved.annualStatements[0]).toMatchObject({ eps: 9.22, dilutedShares: 1_168e6 });
  expect(moved.quarterlyStatements[0]!.eps).toBeCloseTo(52.6 / 8, 10);
  expect(statementTradingBasisNote(moved.annualStatements))
    .toBe("EPS and share counts are moved onto the basis of the 8-for-1 split of 2026-11-20, which no filing on file reflects yet.");
  // The server's word that it moved the listing's count across the split stands in for a split history not read in time.
  const marked = sandisk(1_172e6, { splitShareBasis: { exDate: "2026-11-20", priceFactor: 0.125, method: "filing", reportedShares: 146e6 } });
  expect(withStatementsOnTradingBasis(marked, null, "2026-12-01").annualStatements[0]!.eps).toBe(9.22);
  // Counts that already sit on the served basis beside filings from before the ex-date: the EPS cannot be on it, so none.
  const unplaced = withStatementsOnTradingBasis(sandisk(146e6), [split], "2026-12-01");
  expect(unplaced.annualStatements[0]!.eps).toBeUndefined();
  expect(unplaced.annualStatements[0]!.unavailableEarnings).toContain("eps");
  // A split not yet ex, or one the filings already restate, moves nothing.
  expect(withStatementsOnTradingBasis(sandisk(1_172e6), [split], "2026-11-19").annualStatements[0]!.eps).toBe(73.76);
  expect(withStatementsOnTradingBasis(sandisk(1_172e6), [{ ...split, date: "2026-10-01" }], "2026-12-01").annualStatements[0]!.eps).toBe(73.76);
  // With no split history, 8x apart is withheld only when the EPS is 8x from the served one too; on its basis it stands.
  expect(withStatementsOnTradingBasis(sandisk(1_172e6, { eps: 15.6 }), null, "2026-12-01").annualStatements[0]!.eps).toBeUndefined();
  expect(withStatementsOnTradingBasis(sandisk(1_172e6, { eps: 124 }), null, "2026-12-01").annualStatements[0]!.eps).toBe(73.76);
  expect(withStatementsOnTradingBasis(sandisk(1_172e6), null, "2026-12-01").annualStatements[0]!.eps).toBe(73.76);
});

// An interim dated 30 Jun, published in August after a 1-for-1 bonus issue went ex on 10 Jul: the filer restated EPS
// and the weighted shares (IAS 33.64), never the period-end count, and the row names no filing date.
test("an undated row's EPS moves only on its own weighted counts, never on the balance sheet's count", () => {
  const bonus = { date: "2026-07-10", fromFactor: 1, toFactor: 2 };
  const interim = (row: Record<string, number>) => createTestFinancials({
    fundamentals: { sharesOutstanding: 2_000e6 },
    annualStatements: [],
    quarterlyStatements: [{ date: "2026-06-30", ordinarySharesNumber: 1_000e6, ...row }],
  });
  // The period-end count alone asks for the split history of an undated row.
  expect(mayPredateSplit(interim({ eps: 0.5, dilutedShares: 2_000e6, basicShares: 1_990e6 }))).toBe(true);
  const restated = withStatementsOnTradingBasis(interim({ eps: 0.5, dilutedShares: 2_000e6, basicShares: 1_990e6 }), [bonus], "2026-12-01");
  expect(restated.quarterlyStatements[0]).toMatchObject({ eps: 0.5, dilutedShares: 2_000e6, basicShares: 1_990e6, ordinarySharesNumber: 2_000e6 });
  expect(statementTradingBasisNote(restated.quarterlyStatements)).toBe("Period-end share counts are moved onto the basis of the 2-for-1 split"
    + " of 2026-07-10, which came after their period end; EPS already reflects it.");
  // No weighted counts to say which basis the EPS is on: withheld, never halved on the period end alone.
  const unknown = withStatementsOnTradingBasis(interim({ eps: 0.5 }), [bonus], "2026-12-01").quarterlyStatements[0]!;
  expect(unknown.eps).toBeUndefined();
  expect(unknown.ordinarySharesNumber).toBe(2_000e6);
});

// Berkshire: the balance sheet counts its 1.42M A shares, the weighted counts and the served count its B equivalents.
test("a class counted apart on the balance sheet never withholds EPS, whether or not the split history is read", () => {
  const berkshire = createTestFinancials({
    fundamentals: { sharesOutstanding: 2_132_610_673, eps: 35.73 },
    annualStatements: [],
    quarterlyStatements: [{ date: "2026-09-30", eps: 10.33, basicShares: 2_139_556_930, dilutedShares: 2_139_556_930, ordinarySharesNumber: 1_418_900,
      availableAt: "2026-11-09" }],
  });
  // Its filed weighted counts are on the served basis: no split history is read for it, and none read changes it.
  expect(mayPredateSplit(berkshire)).toBe(false);
  for (const splits of [null, []]) {
    const read = withStatementsOnTradingBasis(berkshire, splits, "2026-12-01").quarterlyStatements[0]!;
    expect(read).toMatchObject({ eps: 10.33, ordinarySharesNumber: 1_418_900 });
  }
});

test("partial class financials never fill missing listing EPS from a different share basis", () => {
  for (const symbol of ["BRK.B", "BRK-B"]) {
    const book = createTestFinancials({
      quote: createTestQuote({ symbol, listingExchangeName: "NYSE", price: 560.72, currency: "USD" }),
      financialCurrency: "USD", fundamentals: { netIncome: 77e9, sharesOutstanding: 2.18e9, pegRatio: 1.34 },
      quarterlyStatements: ["2025-12-31", "2026-03-31", "2026-06-30", "2026-09-30"].map((date) =>
        ({ date, currency: "USD", eps: 54327 / 4, availableAt: "2026-11-09" })),
    });
    const now = Date.parse("2026-12-11");
    for (const fundamentals of [{}, { netIncome: 77e9 }, { sharesOutstanding: 2.18e9 }]) {
      const partial = withShareMultiples(withFiledTrailingEps({ ...book, fundamentals }, now)).fundamentals;
      expect(partial?.eps).toBeUndefined();
      expect(partial?.trailingPE).toBeUndefined();
    }
    expect(withShareMultiples(withFiledTrailingEps(book, now)).fundamentals).toEqual(book.fundamentals);
  }
});

test("withShareMultiples withdraws bad EPS alongside trailingPE when EPS is >10x off net income per share", () => {
  const brkbBadEps = createTestFinancials({
    quote: createTestQuote({ symbol: "BRK.B", price: 581.95, currency: "USD" }),
    fundamentals: {
      eps: 54326.6,
      trailingPE: 0.01,
      netIncome: 77_080_000_000,
      sharesOutstanding: 2_090_000_000,
      financialCurrency: "USD",
    },
  });
  const checked = withShareMultiples(brkbBadEps);
  expect(checked.fundamentals?.trailingPE).toBeUndefined();
  expect(checked.fundamentals?.eps).toBeUndefined();
  expect(checked.fundamentals?.notMeaningful?.trailingPE).toContain("more than 10 times off");
  expect(checked.fundamentals?.notMeaningful?.eps).toBe(checked.fundamentals?.notMeaningful?.trailingPE);
  // Applying withShareMultiples a second time must be idempotent and preserve both withdrawal reasons.
  const checkedTwice = withShareMultiples(checked);
  expect(checkedTwice.fundamentals?.trailingPE).toBeUndefined();
  expect(checkedTwice.fundamentals?.eps).toBeUndefined();
  expect(checkedTwice.fundamentals?.notMeaningful?.trailingPE).toBe(checked.fundamentals?.notMeaningful?.trailingPE);
  expect(checkedTwice.fundamentals?.notMeaningful?.eps).toBe(checked.fundamentals?.notMeaningful?.eps);
  // Once a valid replacement EPS arrives, the withdrawal clears and both EPS and trailingPE stand.
  const replaced = withShareMultiples({
    ...checkedTwice,
    fundamentals: { ...checkedTwice.fundamentals, eps: 36.87, trailingPE: 15.78 },
  });
  expect(replaced.fundamentals?.eps).toBe(36.87);
  expect(replaced.fundamentals?.trailingPE).toBe(15.78);
  expect(replaced.fundamentals?.notMeaningful).toBeUndefined();
  const exported = exportedFundamentals(checkedTwice.fundamentals);
  expect(exported?.eps).toBeNull();
  expect(exported?.trailingPE).toBeNull();
  expect(exported?.notMeaningful?.eps).toContain("more than 10 times off");
});

test("DVD payout reconciles to DES/FA filed-quarters TTM diluted EPS", () => {
  const avgo = createTestFinancials({
    quote: createTestQuote({ symbol: "AVGO", currency: "USD", price: 317.18 }),
    financialCurrency: "USD",
    fundamentals: {
      eps: 7.83,
      epsCurrency: "USD",
      trailingEpsSource: "filed-quarters",
      trailingEpsPeriodEnd: "2026-08-02",
    },
  });
  const basis = filedTrailingEpsBasis(avgo);
  expect(basis).toEqual({ eps: 7.83, currency: "USD", periodEnd: "2026-08-02" });
  const metrics = {
    trailingRate: 2.6,
    payoutRatio: 0.3152,
    payoutPeriodEnd: "2026-07-31",
    payoutNotMeaningful: false,
  } as Parameters<typeof reconcileDividendPayout>[0];
  const reconciled = reconcileDividendPayout(metrics, basis, "USD");
  expect(reconciled.payoutRatio).toBeCloseTo(2.6 / 7.83, 6);
  expect(reconciled.payoutPeriodEnd).toBe("2026-08-02");
  expect(reconciled.payoutNotMeaningful).toBe(false);

  // Negative trailing EPS makes payout not meaningful instead of a negative ratio.
  const loss = reconcileDividendPayout(metrics, { eps: -1.5, currency: "USD", periodEnd: "2026-08-02" }, "USD");
  expect(loss.payoutRatio).toBeNull();
  expect(loss.payoutNotMeaningful).toBe(true);
});

test("withFiledTrailingIncome aligns undated headline revenue and profit margin with fresh 4-quarter filed TTM", () => {
  const now = Date.parse("2026-12-05T12:00:00Z");
  const dbs = createTestFinancials({
    quote: createTestQuote({ symbol: "D05", listingExchangeName: "SGX", currency: "SGD", price: 54.68 }),
    financialCurrency: "SGD",
    fundamentals: {
      revenue: 22.53e9,
      netIncome: 11.044e9,
      profitMargin: 0.4902,
      financialCurrency: "SGD",
    },
    quarterlyStatements: [
      { date: "2026-09-30", currency: "SGD", totalRevenue: 5.93e9, netIncome: 2.95e9 },
      { date: "2026-06-30", currency: "SGD", totalRevenue: 5.73e9, netIncome: 2.82e9 },
      { date: "2026-03-31", currency: "SGD", totalRevenue: 5.91e9, netIncome: 2.90e9 },
      { date: "2025-12-31", currency: "SGD", totalRevenue: 5.65e9, netIncome: 2.41e9 },
    ],
  });
  const aligned = withFiledTrailingIncome(dbs, now);
  expect(aligned.fundamentals?.revenue).toBeCloseTo(23.22e9, -6);
  expect(aligned.fundamentals?.netIncome).toBeCloseTo(11.08e9, -6);
  expect(aligned.fundamentals?.profitMargin).toBeCloseTo(11.08 / 23.22, 4);
  expect(aligned.fundamentals?.trailingPeriodEnd).toBe("2026-09-30");

  // Analyst empty-state text displays the public listing exchange (SGX), never the raw MIC (XSES).
  expect(noAnalystCoverageText("D05:XSES")).toContain("D05:SGX");
  expect(noAnalystCoverageText("D05:XSES")).not.toContain("XSES");
  expect(noAnalystActionsText("D05:XSES", "SGX")).toContain("D05:SGX");
  expect(noAnalystActionsText("D05:XSES", "SGX")).not.toContain("XSES");

  // US-listed ADR (YPF) reconciles company totals with 4 filed 6-K/20-F quarters in USD
  // even when the vendor headline already carries the same trailingPeriodEnd (2026-09-30).
  const ypf = createTestFinancials({
    quote: createTestQuote({ symbol: "YPF", listingExchangeName: "NYSE", currency: "USD", price: 33.25, isDepositaryReceipt: true, adrRatio: 10 }),
    financialCurrency: "USD",
    fundamentals: {
      revenue: 20.33841594e9,
      netIncome: 1.984839802e9,
      profitMargin: 0.09759,
      trailingPeriodEnd: "2026-09-30",
      isDepositaryReceipt: true,
      adrRatio: 10,
    },
    quarterlyStatements: [
      { date: "2026-09-30", currency: "USD", totalRevenue: 6.557e9, netIncome: 1.181e9 },
      { date: "2026-06-30", currency: "USD", totalRevenue: 6.574e9, netIncome: 1.201e9 },
      { date: "2026-03-31", currency: "USD", totalRevenue: 4.943e9, netIncome: 0.404e9 },
      { date: "2025-12-31", currency: "USD", totalRevenue: 4.544e9, netIncome: -0.654e9 },
    ],
  });
  const ypfAligned = withFiledTrailingIncome(ypf, now);
  expect(ypfAligned.fundamentals?.revenue).toBeCloseTo(22.618e9, -6);
  expect(ypfAligned.fundamentals?.netIncome).toBeCloseTo(2.132e9, -6);
  expect(ypfAligned.fundamentals?.profitMargin).toBeCloseTo(2.132 / 22.618, 4);
  expect(ypfAligned.fundamentals?.trailingPeriodEnd).toBe("2026-09-30");

  // Foreign local bank with wider gross/net revenue divergence (GGAL:BYMA, ~1.68x) aligns and dates TTM,
  // and its cross-currency USD ADR aligns at ttmConversion.rate so Overview and Financials share one margin.
  const ggalQuarters = [
    { date: "2026-06-30", currency: "ARS", totalRevenue: 2_766_777e6, netIncome: 258_322e6 },
    { date: "2026-03-31", currency: "ARS", totalRevenue: 2_555_338e6, netIncome: 66_488e6 },
    { date: "2025-12-31", currency: "ARS", totalRevenue: 2_649_239.712e6, netIncome: -34_982.491e6 },
    { date: "2025-09-30", currency: "ARS", totalRevenue: 1_972_491e6, netIncome: -87_710e6 },
  ];
  const ggal = createTestFinancials({
    quote: createTestQuote({ symbol: "GGAL", listingExchangeName: "BYMA", currency: "ARS", price: 4805 }),
    financialCurrency: "ARS",
    fundamentals: {
      revenue: 5.896084e12,
      netIncome: 427.8198e9,
      netIncomeBasis: "common",
      trailingPeriodEnd: "2026-06-30",
    },
    quarterlyStatements: ggalQuarters,
  });
  const ggalAligned = withFiledTrailingIncome(ggal, now);
  expect(ggalAligned.fundamentals?.revenue).toBeCloseTo(9.943845712e12, -6);
  expect(ggalAligned.fundamentals?.netIncome).toBeCloseTo(202.117509e9, -5);
  expect(ggalAligned.fundamentals?.netIncomeBasis).toBeUndefined();
  expect(ggalAligned.fundamentals?.trailingPeriodEnd).toBe("2026-06-30");

  const ggalAdr = createTestFinancials({
    quote: createTestQuote({ symbol: "GGAL", listingExchangeName: "NASDAQ", currency: "USD", price: 29.6, isDepositaryReceipt: true, adrRatio: 10 }),
    financialCurrency: "ARS",
    fundamentals: {
      revenue: 3_649_499_192,
      netIncome: 264_807_638,
      netIncomeBasis: "common",
      financialCurrency: "USD",
      trailingPeriodEnd: "2026-06-30",
      ttmConversion: { from: "ARS", rate: 0.00061897, asOf: "2026-12-07" },
    },
    quarterlyStatements: ggalQuarters,
  });
  const ggalAdrAligned = withFiledTrailingIncome(ggalAdr, now);
  expect(ggalAdrAligned.fundamentals?.revenue).toBeCloseTo(9.943845712e12 * 0.00061897, -5);
  expect(ggalAdrAligned.fundamentals?.netIncome).toBeCloseTo(202.117509e9 * 0.00061897, -4);
  expect(ggalAdrAligned.fundamentals?.profitMargin).toBeCloseTo(202.117509 / 9943.845712, 4);

  // Controls: never backdate a strictly newer headline, never clobber common-shareholder net income when revenue matches,
  // and never overwrite from pending-filing statements.
  const newerHeadline = createTestFinancials({
    quote: createTestQuote({ symbol: "GGAL", listingExchangeName: "BYMA", currency: "ARS", price: 4805 }),
    financialCurrency: "ARS",
    fundamentals: { revenue: 11e12, netIncome: 300e9, trailingPeriodEnd: "2026-09-30" },
    quarterlyStatements: ggalQuarters,
  });
  expect(withFiledTrailingIncome(newerHeadline, now)).toBe(newerHeadline);

  const commonBasisMatch = createTestFinancials({
    quote: createTestQuote({ symbol: "FMX", listingExchangeName: "NYSE", currency: "USD", price: 129, isDepositaryReceipt: true, adrRatio: 10 }),
    financialCurrency: "MXN",
    fundamentals: {
      revenue: 45_266_029_837,
      netIncome: 1_685_976_052,
      netIncomeBasis: "common",
      financialCurrency: "USD",
      trailingPeriodEnd: "2026-09-30",
      ttmConversion: { from: "MXN", rate: 0.050592, asOf: "2026-12-06" },
    },
    quarterlyStatements: [
      { date: "2026-09-30", currency: "MXN", totalRevenue: 235.609e9, netIncome: 6.811e9 },
      { date: "2026-06-30", currency: "MXN", totalRevenue: 231.002e9, netIncome: 5.535e9 },
      { date: "2026-03-31", currency: "MXN", totalRevenue: 207.784e9, netIncome: 14.826e9 },
      { date: "2025-12-31", currency: "MXN", totalRevenue: 220.104e9, netIncome: 8.511e9 },
    ],
  });
  expect(withFiledTrailingIncome(commonBasisMatch, now)).toBe(commonBasisMatch);

  const pendingFilings = { ...ypf, filedStatementsPending: true };
  expect(withFiledTrailingIncome(pendingFilings, now)).toBe(pendingFilings);
});

test("consistent TTM period across fundamentals label, DES EPS/PE, and DVD payout", () => {
  const now = Date.parse("2026-12-08T01:00:00Z");

  // 1. Cross-currency listing (0700.HK): served Q3 revenue & net income match 4-quarter CNY statements,
  // but trailingPeriodEnd lagged on Q2 (2026-06-30). Period label advances to 2026-09-30 and DVD payout
  // reconciles against the same served HKD TTM EPS.
  const tencent = createTestFinancials({
    quote: createTestQuote({ symbol: "0700", listingExchangeName: "HKEX", currency: "HKD", price: 339.2 }),
    financialCurrency: "CNY",
    fundamentals: {
      revenue: 943.52e9,
      netIncome: 277.3e9,
      eps: 30.12,
      epsCurrency: "HKD",
      financialCurrency: "HKD",
      trailingPeriodEnd: "2026-06-30",
      trailingEpsSource: "served",
      ttmConversion: { from: "CNY", rate: 1.17507, asOf: "2026-12-07" },
    },
    quarterlyStatements: [
      { date: "2026-09-30", currency: "CNY", totalRevenue: 207.336e9, netIncome: 63.612e9 },
      { date: "2026-06-30", currency: "CNY", totalRevenue: 204.785e9, netIncome: 56.022e9 },
      { date: "2025-06-30", currency: "CNY", totalRevenue: 184.504e9, netIncome: 55.628e9 },
    ],
    trailingStatement: {
      date: "2026-09-30",
      currency: "CNY",
      totalRevenue: 802.950e9,
      netIncome: 235.987e9,
      trailing: { method: "annual-plus-interim", annual: "2025-12-31", interim: { end: "2026-09-30", months: 9 }, priorInterim: { end: "2025-09-30", months: 9 }, basis: "FY25 + 9M26 - 9M25" },
    },
  });
  const tencentAligned = withFiledTrailingIncome(tencent, now);
  expect(tencentAligned.fundamentals?.trailingPeriodEnd).toBe("2026-09-30");

  const tencentEps = filedTrailingEpsBasis(tencentAligned);
  expect(tencentEps).toEqual({ eps: 30.12, currency: "HKD", periodEnd: "2026-09-30" });
  const tencentDvd = reconcileDividendPayout(
    { trailingRate: 5.3, payoutRatio: 0.1883, payoutPeriodEnd: "2026-06-30", payoutNotMeaningful: false } as Parameters<typeof reconcileDividendPayout>[0],
    tencentEps,
    "HKD",
  );
  expect(tencentDvd.payoutRatio).toBeCloseTo(5.3 / 30.12, 5);
  expect(tencentDvd.payoutPeriodEnd).toBe("2026-09-30");

  // Cross-currency regression: EUR fundamentals with a GBP quote and no explicit epsCurrency.
  // DVD must resolve EPS currency via DES's fundamentalsEpsCurrency ("EUR") and leave GBP payout unreconciled
  // instead of dividing GBP dividends by EUR earnings.
  const eurFundGbpQuote = createTestFinancials({
    quote: createTestQuote({ symbol: "CROSS", listingExchangeName: "LSE", currency: "GBP", price: 20 }),
    financialCurrency: "EUR",
    fundamentals: {
      eps: 2.0,
      financialCurrency: "EUR",
      trailingEpsSource: "served",
      trailingPeriodEnd: "2026-09-30",
    },
  });
  expect(filedTrailingEpsBasis(eurFundGbpQuote)).toEqual({ eps: 2.0, currency: "EUR", periodEnd: "2026-09-30" });
  const gbpMetrics = {
    trailingRate: 1.0,
    payoutRatio: 0.58,
    payoutPeriodEnd: "2026-06-30",
    payoutNotMeaningful: false,
  } as Parameters<typeof reconcileDividendPayout>[0];
  expect(reconcileDividendPayout(gbpMetrics, filedTrailingEpsBasis(eurFundGbpQuote), "GBP")).toBe(gbpMetrics);

  // 2. Issuer whose newest quarter landed in headline statistics (Q3 FY27 ended 2026-10-25) before
  // quarterly statements caught up (through Q2 2026-07-26): never backdate EPS or P/E to Q2.
  const nvda = createTestFinancials({
    quote: createTestQuote({ symbol: "NVDA", listingExchangeName: "NASDAQ", currency: "USD", price: 130.87 }),
    financialCurrency: "USD",
    fundamentals: {
      revenue: 361.807e9,
      netIncome: 226.256e9,
      eps: 9.31,
      trailingPE: 130.87 / 9.31,
      operatingMargin: 0.6608,
      financialCurrency: "USD",
      trailingPeriodEnd: "2026-10-25",
    },
    quarterlyStatements: [
      { date: "2026-07-26", currency: "USD", totalRevenue: 96.221e9, netIncome: 59.688e9, eps: 2.46, availableAt: "2026-08-27" },
      { date: "2026-04-26", currency: "USD", totalRevenue: 81.615e9, netIncome: 58.321e9, eps: 2.39, availableAt: "2026-05-28" },
      { date: "2026-01-25", currency: "USD", totalRevenue: 68.127e9, netIncome: 42.960e9, eps: 1.76, availableAt: "2026-02-25" },
      { date: "2025-10-26", currency: "USD", totalRevenue: 57.006e9, netIncome: 31.910e9, eps: 1.30, availableAt: "2025-11-19" },
    ],
  });
  const nvdaChecked = withFiledTrailingEps(nvda, now);
  expect(nvdaChecked.fundamentals?.eps).toBe(9.31);
  expect(nvdaChecked.fundamentals?.trailingPE).toBeCloseTo(130.87 / 9.31, 4);
  expect(nvdaChecked.fundamentals?.trailingEpsSource).toBe("served");
  expect(nvdaChecked.fundamentals?.trailingEpsPeriodEnd).toBeUndefined();

  // 3. Same-month real fiscal end replaces a calendar month-end label (e.g. 12-week quarter ending Sep 5 vs Sep 30).
  const pep = createTestFinancials({
    quote: createTestQuote({ symbol: "PEP", listingExchangeName: "NASDAQ", currency: "USD", price: 150 }),
    financialCurrency: "USD",
    fundamentals: { revenue: 98.24e9, netIncome: 10.90e9, financialCurrency: "USD", trailingPeriodEnd: "2026-09-30" },
    quarterlyStatements: [
      { date: "2026-09-05", currency: "USD", totalRevenue: 24.5e9, netIncome: 2.75e9 },
      { date: "2026-06-13", currency: "USD", totalRevenue: 24.6e9, netIncome: 2.75e9 },
      { date: "2026-03-21", currency: "USD", totalRevenue: 21.0e9, netIncome: 2.40e9 },
      { date: "2025-12-27", currency: "USD", totalRevenue: 28.14e9, netIncome: 3.00e9 },
    ],
  });
  expect(withFiledTrailingIncome(pep, now).fundamentals?.trailingPeriodEnd).toBe("2026-09-05");

  // 4. When served EPS is missing and filed statements supply a prior quarter's EPS beside newer revenue,
  // DES dates P/E and EPS explicitly to their own TTM period instead of silently mixing periods.
  const withoutServedEps = withFiledTrailingEps({
    ...nvda,
    fundamentals: { ...nvda.fundamentals, eps: undefined, trailingPE: undefined },
  }, now);
  expect(withoutServedEps.fundamentals?.trailingEpsPeriodEnd).toBe("2026-07-26");
  const stats = buildOverviewStats({
    quote: withoutServedEps.quote,
    fundamentals: withoutServedEps.fundamentals,
    financialCurrency: "USD",
    quoteCurrency: "USD",
    baseCurrency: "USD",
    toBase: (value) => value,
  });
  const peStat = stats.find((row) => row.label === "P/E (TTM)");
  const epsStat = stats.find((row) => row.label === "EPS");
  expect(peStat?.detail).toContain("TTM to 26 Jul 2026");
  expect(epsStat?.detail).toContain("TTM to 26 Jul 2026");
});
