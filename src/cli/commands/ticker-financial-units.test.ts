import { expect, setSystemTime, test } from "bun:test";
import type { CorporateActionsData, TickerFinancials } from "../../types/financials";
import { fundamentalsReportTables, renderFundamentalsReport, selectRecentTickerNews } from "./ticker";
import { marketDataCliCommands } from "./market";
import { createTestCliContext } from "../../test-support/cli-context";
import { createTestDataProvider } from "../../test-support/data-provider";
import { renderReportCsv } from "../report-tables";

const quote = { symbol: "UNITTEST", price: 100, currency: "USD", change: 0, changePercent: 0, lastUpdated: Date.parse("2026-09-11"),
  listingExchangeName: "NYSE" };
const plainText = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, "").replace(/\u00a0/g, " ").replace(/ {2,}/g, " ");

test("ticker news leads with the newest story and keeps only pair headlines for FX", () => {
  const stories = [
    { title: "EUR/USD slips", publishedAt: new Date("2026-11-26") },
    { title: "Lam Research buyback: USD 25 billion; EUR 183 per share", publishedAt: new Date("2026-12-03") },
    { title: "USD/EUR rises ahead of the decision", publishedAt: new Date("2026-12-02") },
  ];
  expect(selectRecentTickerNews(stories)).toEqual([stories[1], stories[2], stories[0]]);
  expect(selectRecentTickerNews(stories, "EURUSD=X")).toEqual([stories[2], stories[0]]);
});

const exDate = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);
const dividendFinancials = { symbol: quote.symbol, exchange: "NYSE", quote, quarterlyStatements: [], annualStatements: [], priceHistory: [],
  fundamentals: { dividendYield: 0.02, dividendRate: 2, dividendYieldBasis: "forward" as const, exDividendDate: exDate } };
const dividendCases: [string, CorporateActionsData["declaredDividends"], string][] = [
  ["unconfirmed", undefined, "next distribution"],
  ["forecast", [{ exDate: "2099-12-01", amount: 0.50 }], "forecast distribution"],
  ["declared", [{ exDate, amount: 0.50 }], "declared $0.50"],
];

async function dividendReport(command: "valuation" | "fundamentals", format: "text" | "json", declaredDividends: CorporateActionsData["declaredDividends"]) {
  const dataProvider = createTestDataProvider({
    getTickerFinancials: async () => dividendFinancials,
    getCorporateActions: async (symbol, exchange) => ({ symbol, exchange, currency: "USD", dividends: [], splits: [], earnings: [], declaredDividends }),
  });
  const cli = createTestCliContext({ dataProvider }, { format });
  await marketDataCliCommands.find((entry) => entry.name === command)!.execute([`${quote.symbol}:NYSE`], cli.context);
  return cli.printed[0]!;
}

test.each(dividendCases)("valuation text shows the %s basis after reading corporate actions", async (_status, declaredDividends, basis) => {
  const report = await dividendReport("valuation", "text", declaredDividends);
  expect(plainText(report.options!.text!(report.result.data))).toContain(`annualized from the ${basis}, ex ${exDate}`);
});

test.each(dividendCases)("valuation and fundamentals JSON preserve the %s basis", async (status, declaredDividends) => {
  for (const command of ["valuation", "fundamentals"] as const) {
    const report = await dividendReport(command, "json", declaredDividends);
    expect(report.result.data.fundamentals).toMatchObject({ dividendDistributionStatus: status, exDividendDate: exDate, dividendYield: 0.02 });
  }
});

// COHR after the 2026-11-27 early close: Gloom Cloud's cap and EV bridge at the 225.25 after-hours print, the close 223.79.
test("the EV bridge adds the market cap the report shows, a held stale quote's included; a cap in another currency is named apart", () => {
  const shares = 196_958_669;
  const extendedCap = Math.round(225.25 * shares);
  const financials = (fields: Partial<TickerFinancials["quote"] & object> = {}) => ({ symbol: "COHR", exchange: "NYSE", quarterlyStatements: [], annualStatements: [], priceHistory: [],
    quote: { ...quote, symbol: "COHR", marketState: "POSTPOST" as const, regularClose: 223.79, price: 225.25,
      lastUpdated: Date.parse("2026-11-27T21:59:58.499Z"), changeSessionDate: "2026-11-27", regularCloseSessionDate: "2026-11-27", ...fields },
    fundamentals: { sharesOutstanding: shares, marketCap: extendedCap, marketCapCurrency: "USD", enterpriseValue: extendedCap + 4e9 - 1.75e9 + 331.72e6,
      enterpriseValueCheck: { status: "differs" as const, computed: extendedCap + 4e9 - 1.75e9, source: 51.14e9, balanceSheetDate: "2026-09-30",
        marketCap: extendedCap, currency: "USD", totalDebt: 4e9, cash: 1.75e9, minorityAndPreferred: 331.72e6 } } });
  const bridged = "EV 46.66B USD is market cap 44.08B + total debt 4B - cash 1.75B + minority interest and preferred equity 331.72M";
  for (const stale of [false, true]) {
    const text = plainText(renderFundamentalsReport(financials({ stale }), "fundamentals"));
    expect(text).toContain("Market Cap 44.08B USD");
    expect(text).toContain("Enterprise Value 46.66B USD");
    expect(text).toContain(bridged);
    const exported = renderReportCsv(fundamentalsReportTables(financials({ stale }), "fundamentals", { source: "Gloom Cloud", asOf: null, status: "unreported" }));
    expect(exported).toMatch(/Enterprise Value \(USD\),4665910053\d/);
  }
  const other = plainText(renderFundamentalsReport(financials({ currency: "CAD", marketCap: 70e9, stale: true }), "fundamentals"));
  expect(other).toContain("Market Cap 70B CAD");
  expect(other).toContain("EV 46.95B USD is market cap 44.36B + total debt 4B");
  expect(other).toContain("That market cap is in USD, not the 70B CAD the Market Cap row shows.");
});

test("fundamentals aligns trailing Net Income and Profit Margin with the trailing four quarterly statements", () => {
  // Trailing statements total 316.62B revenue and 1.694B net income (~0.54% margin), while headline netIncome was common-only (1.076B).
  const quarterlyStatements = [
    { date: "2026-09-30", period: "Q3", currency: "EUR", totalRevenue: 75.28e9, netIncome: -4.41e9 },
    { date: "2026-06-30", period: "Q2", currency: "EUR", totalRevenue: 80.60e9, operatingIncome: 2.95e9, netIncome: 1.342e9 },
    { date: "2026-03-31", period: "Q1", currency: "EUR", totalRevenue: 77.50e9, operatingIncome: 2.98e9, netIncome: 1.443e9 },
    { date: "2025-12-31", period: "Q4", currency: "EUR", totalRevenue: 83.24e9, operatingIncome: 3.49e9, netIncome: 3.319e9 },
  ];
  const vw: TickerFinancials = {
    symbol: "VOW3", exchange: "XETRA",
    quote: { ...quote, symbol: "VOW3", currency: "EUR", listingExchangeName: "XETRA" },
    quarterlyStatements, annualStatements: [], priceHistory: [],
    fundamentals: {
      financialCurrency: "EUR", revenue: 316.62e9, netIncome: 1.076e9,
      operatingMargin: 0.0112, profitMargin: 0.00535,
      operatingCashFlow: 12e9, freeCashFlow: 5e9,
      // Provider dated an older window while statements run through 2026-09-30: note must date the substituted window.
      trailingPeriodEnd: "2026-06-30",
    },
  };
  const text = plainText(renderFundamentalsReport(vw, "fundamentals"));
  expect(text).toContain("Revenue (TTM) 316.62B EUR");
  expect(text).toContain("Net Income (TTM) 1.69B EUR");
  expect(text).toContain("Profit Margin 0.54%");
  expect(text).toContain("TTM figures: the twelve months to 2026-09-30.");
  expect(text).not.toContain("2026-06-30");
  expect(text).not.toContain("1.08B");
  expect(text).not.toContain("1.12%");
  expect(text).not.toContain("12B EUR");
  expect(text).not.toContain("5B EUR");

  const samePeriod = { ...vw, fundamentals: { ...vw.fundamentals!, trailingPeriodEnd: "2026-09-30" } };
  const samePeriodText = plainText(renderFundamentalsReport(samePeriod, "fundamentals"));
  expect(samePeriodText).toContain("Operating Margin 1.12%");
  expect(samePeriodText).toContain("Operating Cash Flow (TTM) 12B EUR");
  expect(samePeriodText).toContain("Free Cash Flow (TTM) 5B EUR");
});

test("multi-symbol monthly history keeps forming-bar period-to-date freshness like single-symbol history", async () => {
  setSystemTime(new Date("2026-12-04T12:00:00Z"));
  try {
    const bars = [
      { date: "2026-11-01", open: 70, high: 75, low: 69, close: 74, volume: 1000 },
      { date: "2026-12-01", open: 74, high: 76, low: 73, close: 75.5, volume: 500 },
    ];
    const dataProvider = createTestDataProvider({
      getPriceHistory: async () => bars,
      getQuote: async (symbol) => ({ ...quote, symbol, currency: "EUR", listingExchangeName: "XETRA", exchangeName: "XETRA", lastUpdated: Date.parse("2026-12-04T11:30:00Z") }),
    });
    const cli = createTestCliContext({ dataProvider }, { format: "json" });
    await marketDataCliCommands.find((entry) => entry.name === "history")!.execute(["BMW:XETRA", "MBG:XETRA", "--range", "ALL"], cli.context);
    const printed = cli.printed[0]!;
    expect(printed.result.freshness).toMatchObject({
      periodToDate: { period: "month", through: "2026-12-04" },
    });
  } finally {
    setSystemTime();
  }
});
