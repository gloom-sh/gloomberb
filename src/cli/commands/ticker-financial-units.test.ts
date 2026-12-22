import { expect, setSystemTime, spyOn, test } from "bun:test";
import { runPaneFunction } from "../pane-functions";
import { reverseDcfModule } from "../../plugins/builtin/equities/reverse-dcf";
import { createDefaultConfig } from "../../types/config";
import type { DeclaredDividendAction, CorporateActionsData, TickerFinancials } from "../../types/financials";
import { fundamentalsReportTables, renderFundamentalsReport, selectRecentTickerNews } from "./ticker";
import { marketDataCliCommands } from "./market";
import { createTestCliContext } from "../../test-support/cli-context";
import { createTestDataProvider } from "../../test-support/data-provider";
import { renderReportCsv } from "../report-tables";
import { serializeCliResult } from "../result";
import { DEFAULT_CLI_OPTIONS } from "../options";
import { buildEventRows, buildNextUp } from "../../plugins/builtin/equities/research/event-model";
import { buildDividendColumns } from "../../plugins/builtin/equities/dividend-yield/model";
import { declaredDividendRow, formatDeclaredAmount, formatDividendRowAmount } from "../../plugins/builtin/equities/dividend-yield/view";
import { declaredDividendCash } from "../../utils/declared-dividends";
import { withheldMarketCap } from "../../utils/market-capitalization";
import { sharesOutstandingInReceipts } from "../../utils/depositary-receipt";
import { getLanguage, setLanguage } from "../../i18n";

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

test("financial statements export identical raw JSON, CSV and NDJSON in every display language", async () => {
  const previous = getLanguage();
  setSystemTime(new Date("2026-12-19T00:00:00Z"));
  try {
    const financials: TickerFinancials = {
      symbol: "AAPL",
      exchange: "NASDAQ",
      quote: {
        ...quote, symbol: "AAPL", currency: "USD", listingExchangeName: "NASDAQ", exchangeName: "NASDAQ",
        price: 100, lastUpdated: Date.parse("2026-09-11"),
      },
      annualStatements: [{
        date: "2025-09-27", period: "FY", currency: "USD",
        totalRevenue: 4_780_000_000_000, grossProfit: 2_000_000_000_000,
        operatingIncome: 1_500_000_000_000, netIncome: 1_000_000_000_000, eps: 6.25,
      }],
      quarterlyStatements: [],
      priceHistory: [],
      fundamentals: {},
    };
    const encoded: Record<string, { json: string; csv: string; ndjson: string }> = {};
    for (const language of ["en", "zh-CN", "zh-TW"] as const) {
      setLanguage(language);
      encoded[language] = { json: "", csv: "", ndjson: "" };
      for (const format of ["json", "csv", "ndjson"] as const) {
        const cli = createTestCliContext(
          { dataProvider: createTestDataProvider({ getTickerFinancials: async () => financials }) },
          { format },
        );
        await marketDataCliCommands.find((entry) => entry.name === "financials")!.execute(["AAPL"], cli.context);
        const printed = cli.printed[0]!;
        encoded[language]![format] = serializeCliResult(
          printed.result,
          { ...DEFAULT_CLI_OPTIONS, format },
          printed.options,
        );
      }
    }
    expect(encoded["zh-CN"]).toEqual(encoded.en);
    expect(encoded["zh-TW"]).toEqual(encoded.en);
    expect(JSON.parse(encoded.en!.json).data.annualStatements).toMatchObject([{
      totalRevenue: 4_780_000_000_000, grossProfit: 2_000_000_000_000,
      operatingIncome: 1_500_000_000_000, netIncome: 1_000_000_000_000, eps: 6.25,
    }]);
    expect(encoded.en!.csv).toContain("2025-09-27,4780000000000,2000000000000,1500000000000,1000000000000,6.25,USD");
    expect(encoded.en!.ndjson).toContain('"revenue":4780000000000,"grossProfit":2000000000000,"operatingIncome":1500000000000,"netIncome":1000000000000,"eps":6.25');
    expect(encoded.en!.csv).not.toContain("万亿");
    expect(encoded.en!.ndjson).not.toContain("万亿");
  } finally {
    setLanguage(previous);
    setSystemTime();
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

test("fundamentals computes profit margin from the displayed trailing income to common shareholders", () => {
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
      financialCurrency: "EUR", revenue: 316.62e9, netIncome: 1.076e9, netIncomeBasis: "common",
      operatingMargin: 0.0112, profitMargin: 0.00535,
      operatingCashFlow: 12e9, freeCashFlow: 5e9,
      trailingPeriodEnd: "2026-06-30",
    },
  };
  const text = plainText(renderFundamentalsReport(vw, "fundamentals"));
  expect(text).toContain("Revenue (TTM) 316.62B EUR");
  expect(text).toContain("Income to Common Shareholders (TTM) 1.08B EUR");
  expect(text).toContain("Profit Margin 0.34%");
  expect(text).toContain("TTM figures: the twelve months to 2026-06-30.");
  expect(text).toContain("Operating Margin 1.12%");
  expect(text).toContain("Operating Cash Flow (TTM) 12B EUR");
  expect(text).toContain("Free Cash Flow (TTM) 5B EUR");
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

test("quote deduplicates bare-vs-explicit BYMA lines, aligns closed Updated labels, and labels ARS FX official wholesale", async () => {
  setSystemTime(new Date("2026-12-07T00:40:00Z"));
  try {
    const fridayClose = Date.parse("2026-12-04T21:00:00Z");
    const fridayAh = Date.parse("2026-12-05T00:59:00Z");
    const quotesByKey: Record<string, TickerFinancials["quote"]> = {
      YPFD: { symbol: "YPFD", name: "YPF S.A.", price: 5825, currency: "ARS", change: -50, changePercent: -0.85, listingExchangeName: "BYMA", exchangeName: "BYMA", marketState: "CLOSED", regularClose: 5825, changeSessionDate: "2026-12-04", regularCloseSessionDate: "2026-12-04", lastUpdated: fridayClose },
      "YPFD.BA": { symbol: "YPFD.BA", name: "YPF S.A.", price: 5825, currency: "ARS", change: -50, changePercent: -0.85, listingExchangeName: "BYMA", exchangeName: "BYMA", marketState: "CLOSED", regularClose: 5825, changeSessionDate: "2026-12-04", regularCloseSessionDate: "2026-12-04", lastUpdated: fridayClose },
      "USDARS=X": { symbol: "USDARS=X", name: "USD/ARS", price: 1622.292, currency: "ARS", change: 1.5, changePercent: 0.09, listingExchangeName: "CCY", exchangeName: "CCY", marketState: "REGULAR", lastUpdated: fridayClose },
      YPF: { symbol: "YPF", name: "YPF S.A.", price: 33.80, currency: "USD", regularClose: 33.25, regularChange: 0.77, regularChangePercent: 2.37, previousClose: 32.48, change: 1.32, changePercent: 4.05, postMarketPrice: 33.80, postMarketChange: 0.55, postMarketChangePercent: 1.65, listingExchangeName: "NYSE", exchangeName: "NYSE", marketState: "CLOSED", changeSessionDate: "2026-12-04", regularCloseSessionDate: "2026-12-04", lastUpdated: fridayAh },
      GGAL: { symbol: "GGAL", name: "Grupo Financiero Galicia", price: 48.10, currency: "USD", regularClose: 48.10, regularChange: 0.60, regularChangePercent: 1.26, previousClose: 47.50, change: 0.60, changePercent: 1.26, listingExchangeName: "NASDAQ", exchangeName: "NASDAQ", marketState: "CLOSED", changeSessionDate: "2026-12-04", regularCloseSessionDate: "2026-12-04", lastUpdated: fridayClose },
    };
    const dataProvider = createTestDataProvider({
      getQuotesBatch: async (targets) => targets.map((target) => ({ target, quote: quotesByKey[target.symbol] ?? quotesByKey[target.symbol.split(":")[0]!] ?? null })),
      getQuote: async (symbol) => quotesByKey[symbol] ?? quotesByKey[symbol.split(":")[0]!]!,
      search: async (query) => query === "YPFD" ? [{ providerId: "test", symbol: "YPFD", name: "YPF S.A.", exchange: "BYMA", currency: "ARS", type: "Common Stock" }] : [],
    });

    // Bare YPFD + YPFD.BA + YPFD:BYMA collapse to one row after quote resolution.
    const dupCli = createTestCliContext({ dataProvider }, { format: "text" });
    await marketDataCliCommands.find((entry) => entry.name === "quote")!.execute(["YPFD", "YPFD.BA", "YPFD:BYMA"], dupCli.context);
    const dupOut = dupCli.printed[0]!;
    expect(dupOut.result.data).toHaveLength(1);
    expect(dupOut.result.warnings?.join("\n")).toContain("quoted once");

    // Closed US stocks with and without AH prints share the same "Fri 4 Dec close" Updated basis, and ARS FX flags official wholesale.
    const usCli = createTestCliContext({ dataProvider }, { format: "text" });
    await marketDataCliCommands.find((entry) => entry.name === "quote")!.execute(["YPF", "GGAL", "USDARS=X"], usCli.context);
    const usOut = usCli.printed[0]!;
    const rows = usOut.options!.rows!(usOut.result.data) as Array<{ symbol: string; nominalLabel?: string }>;
    expect(rows.find((row) => row.symbol === "YPF")?.nominalLabel).toBe("Fri 4 Dec close");
    expect(rows.find((row) => row.symbol === "GGAL")?.nominalLabel).toBe("Fri 4 Dec close");
    expect(usOut.result.warnings).toContain("ARS rate is the official wholesale rate.");

    // Cross-currency ARS FX (fx SGD/ARS) labels the ARS official wholesale rate in text and JSON.
    const fxQuotes: Record<string, TickerFinancials["quote"]> = {
      "USDSGD=X": { symbol: "USDSGD=X", name: "USD/SGD", price: 1.34, currency: "SGD", change: 0, changePercent: 0, listingExchangeName: "CCY", exchangeName: "CCY", marketState: "REGULAR", lastUpdated: fridayClose },
      "USDARS=X": { symbol: "USDARS=X", name: "USD/ARS", price: 1622.292, currency: "ARS", change: 0, changePercent: 0, listingExchangeName: "CCY", exchangeName: "CCY", marketState: "REGULAR", lastUpdated: fridayClose },
    };
    const fxProvider = createTestDataProvider({
      getQuotesBatch: async (targets) => targets.map((target) => ({ target, quote: fxQuotes[target.symbol] ?? null })),
      getExchangeRate: async (code) => (code === "SGD" ? 1 / 1.34 : code === "ARS" ? 1 / 1622.292 : 1),
    });
    const fxCli = createTestCliContext({ dataProvider: fxProvider, config: { baseCurrency: "USD" } }, { format: "text" });
    await marketDataCliCommands.find((entry) => entry.name === "fx")!.execute(["SGD/ARS"], fxCli.context);
    const fxOut = fxCli.printed[0]!;
    expect(plainText(fxOut.options!.text!(fxOut.result.data))).toContain("ARS official wholesale rate");
    expect(fxOut.result.data[0]).toMatchObject({ spotKind: "official wholesale" });
  } finally {
    setSystemTime();
  }
});

test("fn RDCF localizes only text, including the filed-quarter and fiscal-year notes", async () => {
  const language = getLanguage();
  // The fn JSON envelope also records elapsed milliseconds on the monotonic clock.
  const clock = spyOn(performance, "now").mockReturnValue(0);
  setSystemTime(new Date("2026-12-19T00:00:00Z"));
  try {
    const financials: TickerFinancials = {
      quote, financialCurrency: "USD", priceHistory: [],
      fundamentals: {
        enterpriseValue: 3e12, marketCap: 3.5e12, financialCurrency: "USD", marketCapCurrency: "USD",
        enterpriseValueCheck: { status: "differs", source: 3e12, currency: "USD", marketCap: 3.5e12,
          totalDebt: 100e9, cash: 30e9, computed: 3.57e12 },
      },
      annualStatements: [{ date: "2025-12-31", currency: "USD", freeCashFlow: 40e9 }],
      quarterlyStatements: ["2025-09-30", "2025-12-31", "2026-03-31", "2026-06-30"].map((date) => ({
        date, currency: "USD", freeCashFlow: 30e9, totalRevenue: 75e9,
      })),
    };
    const dataProvider = createTestDataProvider({ getTickerFinancials: async () => financials });
    const english = new Map<string, string>();
    for (const locale of ["en", "zh-CN", "zh-TW"] as const) {
      setLanguage(locale);
      for (const format of ["text", "json", "csv", "ndjson"] as const) {
        const cli = createTestCliContext({
          config: createDefaultConfig(":memory:"), dataProvider,
          persistence: { close: () => {}, pluginState: { get: () => null } },
        }, { format });
        cli.context.plugins = [{ id: "test-dcf", name: "DCF", version: "1.0.0", ...reverseDcfModule }];
        await runPaneFunction(["RDCF", "UNITTEST:NYSE"], cli.context);
        const { result, options } = cli.printed[0]!;
        const output = serializeCliResult(result, cli.context.cliOptions, options);
        if (locale === "en") english.set(format, output);
        if (format === "text") {
          const unit = locale === "en" ? "B" : locale === "zh-CN" ? "亿" : "億";
          expect(output).toContain(locale === "en" ? "120B USD" : `1200${unit} USD`);
          expect(output).toContain(locale === "en" ? "40B USD" : `400${unit} USD`);
        } else {
          expect(output, format).toBe(english.get(format)!);
          if (format === "json") {
            expect(output).toContain("EV 3.57T USD is market cap");
            expect(output).toContain("120B USD: the four filed quarters");
            expect(output).toContain("3.0x that year's 40B USD");
          }
        }
      }
    }
  } finally {
    clock.mockRestore();
    setLanguage(language);
    setSystemTime();
  }
});

test("depositary receipt market-cap gap, ordinary share basis, and issuer-declared foreign dividend estimates render accurately alongside green paths", async () => {
  setSystemTime(new Date("2026-12-21T20:00:00Z"));
  try {
    // 1. Receipt with known adrRatio and ordinary-priced cap never prints "receipt, no ratio" or multiplies ordinary shares.
    const smsnFundamentals: NonNullable<TickerFinancials["fundamentals"]> = {
      isDepositaryReceipt: true,
      adrRatio: 25,
      sharesOutstanding: 6_520_979_017,
      unavailableFields: ["enterpriseValue", "enterpriseToRevenue", "marketCap"],
      marketCapUnavailable: "receipt-priced-as-ordinary",
      financialCurrency: "USD",
      revenue: 445_758_433_466,
      netIncome: 141_911_779_245,
      netIncomeBasis: "common",
      operatingCashFlow: 204_515_414_735,
      freeCashFlow: 149_486_070_805,
      eps: 544.059,
      trailingPE: 6.23,
      trailingPeriodEnd: "2026-09-30",
      ttmConversion: { from: "KRW", rate: 0.00074985, asOf: "2026-12-21" },
    };
    const smsnQuote = {
      ...quote,
      symbol: "SMSN",
      name: "Samsung Electronics Co., Ltd.",
      price: 3390,
      currency: "USD",
      listingExchangeName: "LSE",
      exchangeName: "LSE",
      isDepositaryReceipt: true,
      adrRatio: 25,
    };
    const withRatio = withheldMarketCap(smsnFundamentals);
    expect(withRatio).toEqual({
      gap: "cap on ordinaries",
      note: "No market cap: the source's cap is the receipt price x the company's ordinary shares.",
    });
    expect(withheldMarketCap({ unavailableFields: ["marketCap"], marketCapUnavailable: "receipt-priced-as-ordinary" })).toEqual({
      gap: "receipt, no ratio",
      note: "No market cap: a depositary receipt with no known ratio, whose source's cap is the receipt price x the company's ordinary shares.",
    });
    expect(sharesOutstandingInReceipts(smsnQuote, smsnFundamentals)).toBe(false);
    const smsnReport = plainText(renderFundamentalsReport({
      symbol: "SMSN",
      exchange: "LSE",
      quote: smsnQuote,
      fundamentals: smsnFundamentals,
      quarterlyStatements: [],
      annualStatements: [],
      priceHistory: [],
    }, "fundamentals")).replace(/\s+/g, " ");
    expect(smsnReport).toContain("6.52B (ordinary shares)");
    expect(smsnReport).toContain("No market cap: the source's cap is the receipt price x the company's ordinary shares.");
    expect(smsnReport).not.toContain("receipt, no ratio");
    expect(smsnReport).not.toContain("ADR equivalent");
    expect(smsnReport).not.toContain("163");

    // 2. Foreign-declared depositary receipt dividend (TSM: NT$9.00 per share, 5 shares/receipt, ~$1.37/receipt estimate).
    const tsmActions: CorporateActionsData = {
      symbol: "TSM",
      exchange: "NYSE",
      currency: "USD",
      dividends: [{ exDate: "2026-12-10", amount: 1.06, payDate: "2027-01-07", recordDate: "2026-12-10" }],
      declaredDividends: [{
        exDate: "2027-03-11",
        amount: 1.37,
        recordDate: "2027-03-11",
        payDate: "2027-04-08",
        cashEstimate: {
          declaredCurrency: "TWD",
          declaredAmount: 9,
          ordinarySharesPerReceipt: 5,
          basis: "5 underlying shares per receipt; delayed FX as of 2026-12-21, not final",
        },
      }],
      splits: [],
      earnings: [],
    };
    const cash = declaredDividendCash(tsmActions.declaredDividends![0]!, "USD");
    expect(cash.amount).toBe("NT$9.00 TWD/sh");
    expect(cash.estimate).toContain("NT$45.00 TWD/receipt");
    expect(cash.estimate).toContain("USD estimated $1.37/receipt");
    expect(cash.estimate).toContain("not final");
    expect(cash.shortEstimate).toBe("est. $1.37/receipt");

    const eventRows = buildEventRows(tsmActions, null, null, "USD");
    const figures = buildNextUp(eventRows, { today: "2026-12-21", fund: false });
    const nextEx = figures.find((figure) => figure.id === "next-ex");
    expect(nextEx?.detail).toContain("NT$9.00 TWD/sh");
    expect(nextEx?.detail).toContain("est. $1.37/receipt");
    const declaredRow = eventRows.find((row) => row.id === "div-declared:2027-03-11");
    expect(declaredRow?.value).toBe("NT$9.00 TWD/sh");
    expect(declaredRow?.detail).toContain("USD estimated $1.37/receipt");
    expect(declaredRow?.detail).toContain("payable 2027-04-08");

    const cli = createTestCliContext({
      dataProvider: createTestDataProvider({ getCorporateActions: async () => tsmActions }),
    }, { format: "text" });
    await marketDataCliCommands.find((entry) => entry.name === "events")!.execute(["TSM:NYSE"], cli.context);
    const eventsText = plainText(
      serializeCliResult(cli.printed[0]!.result, cli.context.cliOptions, cli.printed[0]!.options),
    ).replace(/\s+/g, " ");
    expect(eventsText).toContain("declared NT$9.00 TWD/sh");
    expect(eventsText).toContain("USD estimated $1.37/receipt");
    expect(eventsText).toContain("payable 2027-04-08");

    // No-FX path: declared TWD amount is still shown while USD/receipt is withheld (never printing a stale USD amount).
    const tsmNoFx: CorporateActionsData = {
      ...tsmActions,
      declaredDividends: [{
        exDate: "2027-03-11",
        recordDate: "2027-03-11",
        payDate: "2027-04-08",
        cashEstimate: {
          declaredCurrency: "TWD",
          declaredAmount: 9,
          ordinarySharesPerReceipt: 5,
          basis: "5 underlying shares per receipt; FX conversion unavailable",
        },
      }],
    };
    const noFxCash = declaredDividendCash(tsmNoFx.declaredDividends![0]!, "USD");
    expect(noFxCash).toEqual({
      amount: "NT$9.00 TWD/sh",
      estimate: "NT$45.00 TWD/receipt; USD/receipt withheld; 5 underlying shares per receipt; FX conversion unavailable",
    });
    const noFxRows = buildEventRows(tsmNoFx, null, null, "USD");
    const noFxNextEx = buildNextUp(noFxRows, { today: "2026-12-21", fund: false }).find((figure) => figure.id === "next-ex");
    expect(noFxNextEx?.detail).toContain("NT$9.00 TWD/sh");
    expect(noFxNextEx?.detail).not.toContain("est.");
    expect(noFxNextEx?.detail).not.toContain("1.079");
    const noFxCli = createTestCliContext({
      dataProvider: createTestDataProvider({ getCorporateActions: async () => tsmNoFx }),
    }, { format: "text" });
    await marketDataCliCommands.find((entry) => entry.name === "events")!.execute(["TSM:NYSE"], noFxCli.context);
    const noFxEventsText = plainText(
      serializeCliResult(noFxCli.printed[0]!.result, noFxCli.context.cliOptions, noFxCli.printed[0]!.options),
    ).replace(/\s+/g, " ");
    expect(noFxEventsText).toContain("declared NT$9.00 TWD/sh");
    expect(noFxEventsText).toContain("NT$45.00 TWD/receipt; USD/receipt withheld");
    expect(noFxEventsText).toContain("payable 2027-04-08");
    expect(noFxEventsText).not.toContain("1.079366");

    // GDR path: wording uses /receipt rather than /ADS for non-US depositary receipts.
    const gdrCash = declaredDividendCash({
      exDate: "2027-03-31",
      amount: 7.01,
      cashEstimate: {
        declaredCurrency: "KRW",
        declaredAmount: 374,
        ordinarySharesPerReceipt: 25,
        basis: "25 underlying shares per receipt; delayed FX, not final",
      },
    }, "USD");
    expect(gdrCash.amount).toBe("₩374.00 KRW/sh");
    expect(gdrCash.estimate).toContain("₩9,350.00 KRW/receipt; USD estimated $7.01/receipt");
    expect(gdrCash.shortEstimate).toBe("est. $7.01/receipt");
    expect(gdrCash.estimate).not.toContain("/ADS");

    // Green path: plain USD-declared dividend stays formatted directly in USD with no estimate qualifier.
    expect(declaredDividendCash({ exDate: "2027-03-11", amount: 0.4992 }, "USD")).toEqual({ amount: "$0.4992" });
  } finally {
    setSystemTime();
  }
});

test("a sourced dividend row keeps the issuer's amount beside an estimated or withheld conversion, and an estimate with no issuer amount says so", () => {
  const row = {
    exDate: "2027-03-11", amount: 1.37,
    cashEstimate: { declaredCurrency: "TWD", declaredAmount: 9, ordinarySharesPerReceipt: 5, basis: "5 underlying shares per receipt; not final" },
  };
  const shown = (dividend: DeclaredDividendAction) => {
    const built = declaredDividendRow(dividend, "USD");
    return { amount: formatDividendRowAmount(built), declared: built.declared ? formatDeclaredAmount(built.declared) : null,
      columns: buildDividendColumns([built]).map((column) => column.id) };
  };
  expect(shown(row)).toEqual({ amount: "estimated $1.37", declared: "NT$9.00/sh", columns: ["exDate", "amount", "declared"] });
  expect(shown({ ...row, amount: undefined })).toEqual({ amount: "withheld", declared: "NT$9.00/sh", columns: ["exDate", "amount", "declared"] });
  expect(shown({ exDate: "2027-03-11", amount: 0.5 })).toEqual({ amount: "$0.50", declared: null, columns: ["exDate", "amount"] });
  // A row from before the issuer's amount was served is still an estimate, never a declared $1.37.
  expect(declaredDividendCash({ ...row, cashEstimate: { declaredCurrency: "TWD", basis: "FX not fixed" } }, "USD"))
    .toEqual({ amount: "est. $1.37", estimate: "TWD amount unavailable; FX not fixed" });
});

test("history prints an intraday bar's missing volume as missing and a reported zero as 0", async () => {
  setSystemTime(new Date("2026-12-21T08:00:00Z"));
  try {
    const bar = { open: 185_600, high: 185_600, low: 185_600, close: 185_600 };
    const cli = createTestCliContext({
      dataProvider: createTestDataProvider({
        getQuote: async () => ({ ...quote, symbol: "005930", currency: "KRW", price: 185_600, listingExchangeName: "KRX", exchangeName: "KRX", marketState: "CLOSED" as const }),
        getPriceHistory: async () => [
          { ...bar, date: new Date("2026-12-21T05:30:00Z"), volume: 775_997 },
          { ...bar, date: new Date("2026-12-21T05:45:00Z"), volume: 0 },
          { ...bar, date: new Date("2026-12-21T06:00:00Z") },
        ],
      }),
    }, { format: "csv" });
    await marketDataCliCommands.find((entry) => entry.name === "history")!.execute(["005930:KRX", "--range", "1D"], cli.context);
    const printed = serializeCliResult(cli.printed[0]!.result, cli.context.cliOptions, cli.printed[0]!.options).trim().split(/\r?\n/);
    const volume = printed[0]!.split(",").findIndex((name) => /volume/i.test(name));
    expect(printed.slice(1).map((line) => line.split(",")[volume])).toEqual(["775997", "0", ""]);
  } finally {
    setSystemTime();
  }
});
