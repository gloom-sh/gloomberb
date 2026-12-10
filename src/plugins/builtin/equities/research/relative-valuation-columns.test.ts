import { expect, setSystemTime, test } from "bun:test";
import type { CloudFinancialsPayload } from "../../../../api-client/types/ticker-data";
import { mapCloudFinancials } from "../../../../sources/gloomberb-cloud/normalizers";
import { createTestDataProvider } from "../../../../test-support/data-provider";
import type { FinancialStatement, TickerFinancials } from "../../../../types/financials";
import type { HeadlessPaneContext } from "../../../../types/headless";
import { loadExtraColumns } from "./relative-valuation-columns";
import { relativeValuationValues } from "./relative-valuation-model";

function listing(symbol: string, currency: string, price: number, statements: FinancialStatement[], fundamentals: CloudFinancialsPayload["fundamentals"], industry?: string): TickerFinancials {
  // An ADR's statements are in the company's currency, its quote and EV in dollars.
  const statementCurrency = statements[0]?.currency ?? currency;
  return mapCloudFinancials({
    annualStatements: [], quarterlyStatements: statements, priceHistory: [], financialCurrency: statementCurrency,
    quote: { symbol, price, change: 0, changePercent: 0, currency, lastUpdated: Date.parse("2026-11-06T21:00:00Z"), marketState: "CLOSED" },
    fundamentals: { financialCurrency: statementCurrency, marketCapCurrency: currency, ...fundamentals },
    ...industry ? { profile: { industry } } : {},
  } as unknown as CloudFinancialsPayload);
}

test("RV uses the same EV/sales at the same close and balance sheet across pre-market EV updates", () => {
  const cap = 1_510_233_280_390;
  const revenue = 89_104e6;
  const debt = 59_419e6;
  const cash = 23_975e6;
  const period = "2026-08-02";
  const read = (price: number, servedEv: number, time: string) => {
    const snapshot = listing("AVGO", "USD", price, [], { marketCap: cap, sharesOutstanding: cap / 316.37, revenue, trailingPeriodEnd: period,
      enterpriseValue: servedEv, enterpriseToRevenue: servedEv / revenue,
      enterpriseValueCheck: { status: "matches", currency: "USD", balanceSheetDate: period, marketCap: cap,
        totalDebt: debt, cash, computed: cap + debt - cash, source: servedEv } });
    snapshot.quote = { ...snapshot.quote!, marketCap: cap, listingExchangeName: "NASDAQ", exchangeName: "NASDAQ",
      marketState: "PRE", regularClose: 316.37, regularCloseSessionDate: "2026-12-09", regularChange: 1, regularChangePercent: 0.317,
      preMarketPrice: price, lastUpdated: Date.parse(time) };
    return relativeValuationValues(snapshot);
  };
  const first = read(321.22, 1_527_900e6, "2026-12-10T10:46:00Z");
  const later = read(322.01, 1_529_200e6, "2026-12-10T10:54:00Z");
  expect(first).toMatchObject({ evSales: (cap + debt - cash) / revenue, evSalesBasis: "computed", evSalesThrough: period });
  expect(first.evSalesAsOf).toContain("2026-12-09");
  expect(later.evSales).toBe(first.evSales);
  expect(later.evSalesAsOf).toBe(first.evSalesAsOf);
});

// NVDA on 2026-11-28: its 8-K gave the quarter to 2026-10-31 an EPS, and its 10-Qs file the quarters to 2026-07-26.
test("a quarter an earnings release dated with EPS alone leaves RV's gross margin and EV/EBITDA on the filed twelve months before it", async () => {
  setSystemTime(new Date("2026-11-28T00:24:00Z"));
  try {
    const dates = ["2025-10-26", "2026-01-25", "2026-04-26", "2026-07-26"];
    const revenue = [57.006, 68.127, 81.615, 96.221];
    const gross = [41.849, 51.059, 61.157, 72.142];
    const operating = [36.010, 44.299, 53.536, 63.734];
    const depreciation = [.601, .997, .997, 1.127];
    const published = ["2025-11-19", "2026-02-25", "2026-05-20", "2026-08-26"];
    const filed = (currency = "USD") => dates.map((date, index): FinancialStatement => ({ date, currency, availableAt: published[index],
      totalRevenue: revenue[index]! * 1e9, grossProfit: gross[index]! * 1e9, operatingIncome: operating[index]! * 1e9,
      depreciationAndAmortization: depreciation[index]! * 1e9 }));
    const release = (currency = "USD"): FinancialStatement => ({ date: "2026-10-31", currency, eps: 2.5, fieldAvailability: { eps: "2026-11-17" } });
    const read = async (statements: FinancialStatement[], stale = false) => {
      const financials = listing("NVDA", "USD", 150.49, statements, { enterpriseValue: 3.55e12, revenue: 303e9 });
      financials.quote = { ...financials.quote!, lastUpdated: Date.parse("2026-11-27T21:59:58Z"), stale };
      const context = { signal: new AbortController().signal, marketData: createTestDataProvider({ getTickerFinancials: async () => financials }) } as HeadlessPaneContext;
      return (await loadExtraColumns(["grossMargin", "evEbitda"], ["NVDA"], new Map(), context)).fields.get("NVDA")!;
    };
    const ordinary = await read(filed());
    const replay = await read([...filed(), release()]);
    expect(replay).toMatchObject({ grossMarginAsOf: "2026-07-26", evEbitdaAsOf: "2026-07-26" });
    expect(replay.grossMarginPercent as number).toBeCloseTo(74.67, 1);
    expect(replay.grossMarginPercent).toBe(ordinary.grossMarginPercent);
    expect(replay.evEbitda as number).toBeCloseTo(3_550 / 201.3, 2);
    expect(replay.evEbitda).toBe(ordinary.evEbitda);
    // A stale quote prices no EV multiple; the margin, which needs no price, stays.
    expect(await read([...filed(), release()], true)).toMatchObject({ grossMarginAsOf: "2026-07-26", evEbitdaGap: "quote stale" });
    // Statements in another currency than the EV, with no rate to convert them at: the margin, not the multiple.
    expect(await read([...filed("EUR"), release("EUR")])).toMatchObject({ grossMarginAsOf: "2026-07-26", evEbitdaGap: "statements in EUR" });
    // Three filed quarters complete no twelve months: the cells name the period they lack.
    expect(await read([...filed().slice(1), release()])).toMatchObject({ grossMarginGap: "no complete TTM to 2026-10-31", evEbitdaGap: "no complete TTM to 2026-10-31" });
    // The EV is read at Friday's 13:00 close, not the 16:59 late print the quote was last updated at: twelve months
    // filed between the two came after that price, and twelve months filed before the close stand.
    const atClose = async (filedAt: string) => {
      const rows = filed().map((row, index) => index === 3 ? { ...row, availableAt: filedAt } : row);
      const financials = listing("NVDA", "USD", 149.80, [...rows, release()], { enterpriseValue: 3.55e12, revenue: 303e9 });
      financials.quote = { ...financials.quote!, listingExchangeName: "NASDAQ", exchangeName: "NASDAQ", marketState: "POSTPOST",
        regularClose: 150.49, regularCloseSessionDate: "2026-11-27", postMarketPrice: 149.80, lastUpdated: Date.parse("2026-11-27T21:59:58Z"), stale: false };
      const context = { signal: new AbortController().signal, marketData: createTestDataProvider({ getTickerFinancials: async () => financials }) } as HeadlessPaneContext;
      return (await loadExtraColumns(["grossMargin", "evEbitda"], ["NVDA"], new Map(), context)).fields.get("NVDA")!;
    };
    expect(await atClose("2026-11-27T20:00:00Z")).toMatchObject({ grossMarginAsOf: "2026-07-26", evEbitdaGap: "no complete TTM to 2026-10-31" });
    expect(await atClose("2026-11-27T17:30:00Z")).toMatchObject({ grossMarginAsOf: "2026-07-26", evEbitdaAsOf: "2026-07-26" });
    // One quarter with no filing time leaves the sum undated: no evidence it was out by the close, so no multiple.
    const undated = await read([...filed().map((row, index) => index === 1 ? { ...row, availableAt: undefined } : row), release()]);
    expect(undated).toMatchObject({ grossMarginAsOf: "2026-07-26", evEbitdaGap: "no filing date for TTM to 2026-07-26" });
    expect(undated.evEbitda).toBeUndefined();
  } finally { setSystemTime(); }
});

// CRWD on 30 Nov 2026: the source served 25.8% revenue growth (its quarter to July, 1,470.9M against 1,169.0M) beside
// statements through October, whose 10-Q filed 1,583.4M against 1,234.2M (28.3%). RV stamped 25.8% on October.
test("RV's quarter revenue growth and the quarter it names are one quarter's", () => {
  const quarters: Array<[string, number]> = [["2025-04-30", 1_103_434_000], ["2025-07-31", 1_168_952_000], ["2025-10-31", 1_234_244_000],
    ["2026-01-31", 1_305_375_000], ["2026-04-30", 1_385_629_000], ["2026-07-31", 1_470_897_000], ["2026-10-31", 1_583_419_000]];
  const rows = (through: number) => quarters.slice(0, through).map(([date, totalRevenue]): FinancialStatement => ({ date, currency: "USD", totalRevenue }));
  const values = (statements: FinancialStatement[]) => relativeValuationValues(listing("CRWD", "USD", 217.2, statements, { lastQuarterGrowth: 0.258, marketCap: 223.85e9 }));
  const filed = values(rows(7));
  expect(filed.revenueGrowth!).toBeCloseTo(1_583_419_000 / 1_234_244_000 - 1, 6);
  expect(filed.revenueGrowthQuarter).toBe("2026-10-31");
  // October's year-ago quarter is not on file: the served rate stands, dated by the filed quarter it is.
  const served = values(rows(7).filter((row) => row.date !== "2025-10-31"));
  expect(served).toMatchObject({ revenueGrowth: 0.258, revenueGrowthQuarter: "2026-07-31" });
  // A served rate no filed quarter gives is shown undated, never under the latest quarter.
  expect(values(rows(7).filter((row) => row.date !== "2025-10-31" && row.date !== "2025-07-31"))).toMatchObject({ revenueGrowth: 0.258, revenueGrowthQuarter: null });
});
