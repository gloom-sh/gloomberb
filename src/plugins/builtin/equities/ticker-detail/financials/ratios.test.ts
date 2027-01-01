import { describe, expect, test } from "bun:test";
import type { FinancialStatement, PricePoint, SecEpsBasis, TickerFinancials } from "../../../../../types/financials";
import type { AssetDataProvider } from "../../../../../types/data-provider";
import { createTestFinancials, createTestQuote } from "../../../../../test-support/data-provider";
import { cashRunway } from "../../../../../utils/cash-runway";
import { createValuationCurrencyContext } from "../../../../../time-series/valuation-currency";
import { getLanguage, setLanguage } from "../../../../../i18n";
import { displayWidth } from "../../../../../utils/format";
import { overviewEpsNote, valuationEpsNote } from "../pe-basis";
import { ratioCurrencyNotes, ratioInputText, ratioValueCell } from "./ratio-display";
import { FINANCIAL_COL_W, FINANCIAL_LABEL_W } from "./model";
import { loadPeriodEndHistory } from "./period-end-history";
import {
  RATIO_TABS,
  buildRatioTableModel,
  evaluateRatio,
  latestRunwayPeriodEnd,
  periodEndClose,
  ratioCellText,
  ratioPeriodEnd,
  ratioPeriods,
  ratioTableForFinancials,
  resolveFinancialSectionKey,
  todaysRatioPricing,
  type RatioAmount,
  type RatioDef,
  type RatioPeriod,
} from "./ratios";

const ratio = (id: string): RatioDef => RATIO_TABS.flatMap((tab) => tab.ratios).find((def) => def.id === id)!;

function period(statement: FinancialStatement, opening?: FinancialStatement, extra: Partial<RatioPeriod> = {}): RatioPeriod {
  return { statement, opening, quarterly: false, price: "no-price", ...extra };
}

const day = (date: string, close: number): PricePoint => ({ date: new Date(`${date}T13:30:00Z`), close });

test("P/E notes distinguish the source of overview EPS from missing statement inputs", () => {
  const served = createTestFinancials({
    quote: createTestQuote({ price: 100, currency: "USD" }),
    fundamentals: { source: "gloom", trailingEpsSource: "served", eps: 5, trailingPE: 20 },
  });
  const note = (price: RatioAmount, eps: RatioAmount, financials = served) => valuationEpsNote({
    cells: new Map([["pe", [{ value: "not-reported", inputs: [price, eps] }]]]),
  }, financials);
  expect(overviewEpsNote(served)).toContain("Gloom Cloud");
  const unknownCurrency = { quote: createTestQuote({ currency: "HKD" }), financialCurrency: "USD",
    fundamentals: { ...served.fundamentals, notMeaningful: { trailingPE: "unverified" } } };
  expect(overviewEpsNote(unknownCurrency)).toContain("currency is unconfirmed");
  expect(overviewEpsNote({ ...unknownCurrency, fundamentals: { ...unknownCurrency.fundamentals, epsCurrency: "HKD" } }))
    .not.toContain("currency is unconfirmed");
  expect(overviewEpsNote({ fundamentals: { eps: 5 } })).toBeUndefined();
  expect(overviewEpsNote({ fundamentals: { eps: 5, trailingEpsSource: "filed-quarters", trailingEpsPeriodEnd: "2026-09-30" } }))
    .toContain("30 Sep 2026");
  expect(note(100, "not-reported")).toContain("diluted EPS");
  expect(note(100, "short-history")).toContain("full year");
  expect(note("no-price", 5)).toBeUndefined();
  expect(note(100, -1)).toBeUndefined();
  expect(note(100, "not-reported", { ...served, fundamentals: { ...served.fundamentals, notMeaningful: { trailingPE: "unverified" } } }))
    .toBeUndefined();
  const language = getLanguage();
  try {
    setLanguage("zh-CN");
    expect(overviewEpsNote(served)).toContain("滚动每股收益");
    expect(note(100, "not-reported")).toContain("稀释每股收益");
  } finally {
    setLanguage(language);
  }
});

test("quarterly profitability drill-downs show the annualized operands used in the ratio", () => {
  const balances = { totalEquity: 3_900e6, totalDebt: 100e6, totalAssets: 5_000e6 };
  const quarter = period({ date: "2026-07-31", operatingIncome: 250e6, pretaxIncome: 250e6, taxProvision: 35e6, netIncome: 215e6, ...balances },
    { date: "2026-04-30", ...balances }, { quarterly: true });
  const table = buildRatioTableModel(RATIO_TABS.find((tab) => tab.key === "profitability")!, [quarter], "all");
  for (const [id, label, value] of [["roic", "NOPAT", 0.215], ["roe", "Net Income", 860e6 / 3_900e6]] as const) {
    const row = table.rows.find((row) => row.id === `${id}:0`)!;
    const cell = table.cells.get(id)![0]!;
    expect(row.label).toContain(`${label} × 4`);
    expect(cell.inputs[0]).toBe(860e6);
    expect(ratioCellText(row, cell)).toBe("860.0");
    expect(cell.value as number).toBeCloseTo(value);
  }
});

test("Chinese ratio details scale each money input row independently and keep the ratio raw", () => {
  const opening = { date: "2024-12-31", totalEquity: 500_000_000_000, totalAssets: 2_000_000_000_000 };
  const closing = { date: "2025-12-31", netIncome: 1_500_000_000_000, totalEquity: 500_000_000_000, totalAssets: 2_000_000_000_000 };
  const table = buildRatioTableModel(
    RATIO_TABS.find((tab) => tab.key === "profitability")!,
    [period(closing, opening)],
    "all",
    undefined,
    undefined,
    "zh-CN",
    "CNY",
  );
  const cell = table.cells.get("roe")![0]!;
  const income = table.rows.find((row) => row.id === "roe:0")!;
  const equity = table.rows.find((row) => row.id === "roe:1")!;
  expect(income).toMatchObject({ kind: "input", unitLabel: "Net Income (CNY 万亿)", divisor: 1_000_000_000_000 });
  expect(equity).toMatchObject({ kind: "input", unitLabel: "÷ Avg Equity (CNY 亿)", divisor: 100_000_000 });
  expect(ratioCellText(income, cell, "zh-CN")).toBe("1.50");
  expect(ratioCellText(equity, cell, "zh-CN")).toBe("5,000.00");
  expect(cell.value).toBe(3);
  expect(ratioCellText(table.rows.find((row) => row.id === "roe")!, cell, "zh-CN")).toBe("300.0%");
});

/**
 * Fiscal years from the statements (USD) and the boundaries of the near-zero
 * equity rule: name, net income, opening and closing equity, and the ROE
 * percent shown, or null for N/M. No case carries total assets; the rule never
 * reads them. The screener's Annual ROE runs the same cases in the platform's
 * equity-screener research.test.ts; keep the two lists identical.
 */
const ROE_CASES: [string, number, number, number, number | null][] = [
  ["AbbVie FY2025, equity turns negative", 4_226e6, 3_325e6, -3_270e6, null],
  ["Boeing FY2025, equity turns positive", 2_235e6, -3_908e6, 5_454e6, null],
  ["Seagate FY2026, equity turns positive", 3_184e6, -453e6, 2_167e6, null],
  ["McDonald's FY2025, negative both ends", 8_563e6, -3_796e6, -1_790e6, null],
  ["Colgate FY2025, 1,603%", 2_132e6, 212e6, 54e6, null],
  ["Home Depot FY2023, 1,162%", 15_143e6, 1_562e6, 1_044e6, null],
  ["Home Depot FY2024", 14_806e6, 1_044e6, 6_640e6, 385.4],
  ["Apple FY2025", 112_010e6, 56_950e6, 73_733e6, 171.4],
  // Equity is 1.3% of its 3.2tn total assets: leverage alone is no reason.
  ["Freddie Mac FY2023", 10_538e6, 37_018e6, 47_722e6, 24.9],
  ["just under +500%", 499, 100, 100, 499],
  ["just over +500%", 501, 100, 100, null],
  ["a loss just under -500%", -499, 100, 100, -499],
  ["a loss just over -500%", -501, 100, 100, null],
  ["zero equity at the opening", 10, 0, 200, null],
];

describe("financial ratios", () => {
  test("return ratios divide by the average of the opening and closing balance, annualizing a quarter", () => {
    const opening = { date: "2025-03-31", totalEquity: 80, totalAssets: 300 };
    const closing = { date: "2025-06-30", netIncome: 5, totalEquity: 120, totalAssets: 500 };
    expect(evaluateRatio(ratio("roe"), period(closing, opening))).toEqual({ value: 0.05, inputs: [5, 100] });
    expect(evaluateRatio(ratio("roe"), period(closing, opening, { quarterly: true }))).toEqual({ value: 0.2, inputs: [20, 100] });
    expect(evaluateRatio(ratio("roa"), period(closing, opening, { quarterly: true })).value).toBeCloseTo(0.05);
    // Both ends must use one definition: common equity at one end and total at the other is not an average.
    expect(evaluateRatio(ratio("roe"), period(closing, { date: "2025-03-31", commonStockEquity: 80 })).value).toBe("not-reported");
    // The oldest column, with no opening balance sheet loaded, says it needs the period before rather than "not reported".
    expect(evaluateRatio(ratio("roe"), period(closing)).value).toBe("no-opening");
  });

  test("ROE reads N/M when equity changes sign or is under a fifth of net income, keeping its inputs", () => {
    for (const [name, netIncome, opening, closing, roe] of ROE_CASES) {
      const cell = evaluateRatio(ratio("roe"), period(
        { date: "2025-12-31", netIncome, totalEquity: closing },
        { date: "2024-12-31", totalEquity: opening },
      ));
      // The input rows still show the numbers behind an N/M.
      expect(cell.inputs, name).toEqual([netIncome, (opening + closing) / 2]);
      if (roe === null) expect(cell.value, name).toBe("not-meaningful");
      else expect((cell.value as number) * 100, name).toBeCloseTo(roe, 1);
    }
    // The cap applies to the annualized return: a quarter's 130 on 100 is 520% a year.
    const quarter = (netIncome: number) => evaluateRatio(ratio("roe"), period(
      { date: "2025-06-30", netIncome, totalEquity: 100 },
      { date: "2025-03-31", totalEquity: 100 },
      { quarterly: true },
    ));
    expect(quarter(130)).toEqual({ value: "not-meaningful", inputs: [520, 100] });
    expect(quarter(120).value).toBeCloseTo(4.8);
    // The rule reads the same line at both ends: common equity when total equity is missing at one.
    expect(evaluateRatio(ratio("roe"), period(
      { date: "2025-12-31", netIncome: 30, totalEquity: 140, commonStockEquity: -10 },
      { date: "2024-12-31", commonStockEquity: 60 },
    )).value).toBe("not-meaningful");
  });

  test("working-capital days spread the flow per day and the cycle nets them", () => {
    const opening = { date: "2024-12-31", accountsReceivable: 30, inventory: 20, accountsPayable: 50 };
    const closing = { date: "2025-12-31", totalRevenue: 365, costOfRevenue: 182.5, accountsReceivable: 50, inventory: 30, accountsPayable: 70 };
    expect(evaluateRatio(ratio("dso"), period(closing, opening))).toEqual({ value: 40, inputs: [40, 1] });
    expect(evaluateRatio(ratio("dio"), period(closing, opening)).value).toBe(50);
    expect(evaluateRatio(ratio("dpo"), period(closing, opening)).value).toBe(120);
    expect(evaluateRatio(ratio("cash-conversion"), period(closing, opening))).toEqual({ value: -30, inputs: [40, 50, 120] });
    // A quarter spreads its revenue over a quarter of the year.
    expect(evaluateRatio(ratio("dso"), period(closing, opening, { quarterly: true })).value).toBe(10);
  });

  test("valuation uses the period-end close, period-end shares and net debt", () => {
    const statement = {
      date: "2025-12-31", eps: 2, ordinarySharesNumber: 10, totalDebt: 30, cashCashEquivalentsAndShortTermInvestments: 10,
      ebitda: 12, totalRevenue: 50, totalEquity: 40, freeCashFlow: 5,
    };
    const priced = period(statement, undefined, { price: 20 });
    expect(evaluateRatio(ratio("pe"), priced).value).toBe(10);
    expect(evaluateRatio(ratio("ev-ebitda"), priced)).toEqual({ value: 220 / 12, inputs: [220, 12] });
    expect(evaluateRatio(ratio("pb"), priced).value).toBe(5);
    // Book value is the common shareholders': 32 of the 40 once 8 of preferred stock is left out.
    expect(evaluateRatio(ratio("pb"), period({ ...statement, commonStockEquity: 32 }, undefined, { price: 20 })))
      .toEqual({ value: 6.25, inputs: [200, 32] });
    // A common equity line at or below zero beside a positive total keeps P/B on total equity, as before.
    expect(evaluateRatio(ratio("pb"), period({ ...statement, commonStockEquity: -3 }, undefined, { price: 20 })).value).toBe(5);
    expect(evaluateRatio(ratio("fcf-yield"), priced).value).toBe(0.025);
    // A quarterly column reads its trailing year, never the quarter's EPS times four.
    const quarter = { price: 20, quarterly: true };
    expect(evaluateRatio(ratio("pe"), period(statement, undefined, { ...quarter, trailing: { ...statement, eps: 4 } })).value).toBe(5);
    expect(evaluateRatio(ratio("pe"), period(statement, undefined, { ...quarter, trailing: null })).value).toBe("short-history");
    expect(evaluateRatio(ratio("pe"), period(statement, undefined, { price: "loading" })).value).toBe("loading");
    // An EPS estimated where none was reported makes the P/E on it an estimate, the trailing year's in a quarterly column.
    const estimated = { ...statement, perShareDerived: { fields: ["eps" as const] } };
    expect(evaluateRatio(ratio("pe"), period(estimated, undefined, { price: 20 })).estimated).toEqual({ inputs: [false, true], value: true });
    expect(evaluateRatio(ratio("pe"), period(statement, undefined, { ...quarter, trailing: { ...estimated, eps: 4 } })).estimated)
      .toEqual({ inputs: [false, true], value: true });
    expect(evaluateRatio(ratio("pe"), period(estimated, undefined, { price: "loading" })).estimated).toEqual({ inputs: [false, true], value: false });
    expect(evaluateRatio(ratio("pe"), priced).estimated).toBeUndefined();
  });

  test("the newest column is priced at today's quote and cap, the ones RV and the screener divide by", () => {
    // Dynatrace on 1 Dec 2026: 578.732M of trailing free cash flow, 46.675 a share, a 13,363,085,405 cap.
    const financials = createTestFinancials({ quote: createTestQuote({ price: 46.675, currency: "USD", marketCap: 13_363_085_405 }) });
    const ttm = { date: "TTM", currency: "USD", freeCashFlow: 578_732_000, eps: 1.3, ordinarySharesNumber: 300_000_000 } as never;
    const todays = todaysRatioPricing(financials, createValuationCurrencyContext(financials), ttm, "2026-12-01")!;
    expect(todays).toEqual({ price: 46.675, marketCap: 13_363_085_405 });
    const priced = period(ttm, undefined, todays);
    expect(evaluateRatio(ratio("fcf-yield"), priced).value).toBeCloseTo(578_732_000 / 13_363_085_405, 12);
    expect(evaluateRatio(ratio("pe"), priced).value).toBeCloseTo(46.675 / 1.3, 12);
    // Without a quote price the newest column keeps its period end's close.
    const unquoted = createTestFinancials({ quote: undefined });
    expect(todaysRatioPricing(unquoted, createValuationCurrencyContext(unquoted), ttm)).toBeUndefined();
  });

  test("the newest column is priced today only when its price and its cap both are, else wholly at its period end", () => {
    const newest = (financials: TickerFinancials, statement: FinancialStatement, periodEnd: RatioAmount, fx?: Parameters<typeof createValuationCurrencyContext>[1]) => {
      const currencies = createValuationCurrencyContext(financials, fx);
      return ratioPeriods([statement as never], new Map(), "annual", () => periodEnd, { annual: [], quarterly: [] },
        (row) => todaysRatioPricing(financials, currencies, row, "2026-12-01"))[0]!;
    };
    const read = (column: RatioPeriod) => ["pe", "ps", "fcf-yield"].map((id) => evaluateRatio(ratio(id), column).value);

    // A USD receipt of a TWD filer whose cap is served in TWD: the price converts at the day's close, the cap is read as it is.
    const twd = { date: "TTM", currency: "TWD", eps: 40, totalRevenue: 3_000e9, freeCashFlow: 900e9, ordinarySharesNumber: 26e9 } as FinancialStatement;
    const receipt = createTestFinancials({
      quote: createTestQuote({ symbol: "TSM", currency: "USD", price: 250 }),
      fundamentals: { marketCap: 32_000e9, marketCapCurrency: "TWD" },
      financialCurrency: "TWD",
    });
    const closes = { currency: "TWD", closes: new Map([["2026-11-30", 0.032]]), first: "2020-01-02", asOf: "2026-11-30" };
    const priced = newest(receipt, twd, "loading", new Map([["TWD", closes]]));
    expect(priced.price).toBeCloseTo(250 / 0.032, 9);
    expect(priced.marketCap).toBe(32_000e9);
    expect(read(priced)).toEqual([250 / 0.032 / 40, 32_000e9 / 3_000e9, 900e9 / 32_000e9]);
    // While the FX closes load, the whole column reads loading, never no price beside a priced P/E.
    expect(read(newest(receipt, twd, "loading"))).toEqual(["loading", "loading", "loading"]);

    // A quote in pence beside a cap in pounds: the price is scaled to the statement's pounds.
    const gbp = { date: "TTM", currency: "GBP", eps: 0.2, totalRevenue: 30e9, freeCashFlow: 1e9, ordinarySharesNumber: 5e9 } as FinancialStatement;
    const pence = createTestQuote({ symbol: "IAG", currency: "GBp", price: 250, marketCap: 12_500_000_000 });
    const london = newest(createTestFinancials({ quote: pence, fundamentals: { marketCap: 12.5e9, marketCapCurrency: "GBP" } }), gbp, 2);
    expect([london.price, london.marketCap]).toEqual([2.5, 12.5e9]);
    expect(read(london)).toEqual([2.5 / 0.2, 12.5e9 / 30e9, 1e9 / 12.5e9]);
    // The quote's own cap under GBp is no cap (selectMarketCapitalization), and one under GBX may be in pounds: period end.
    const periodEnd = [2 / 0.2, (2 * 5e9) / 30e9, 1e9 / (2 * 5e9)];
    expect(read(newest(createTestFinancials({ quote: pence }), gbp, 2))).toEqual(periodEnd);
    expect(read(newest(createTestFinancials({ quote: { ...pence, currency: "GBX" } }), gbp, 2))).toEqual(periodEnd);

    // No cap at all: the price alone is not taken, so P/E and P/S share the period end's close.
    const usd = { date: "TTM", currency: "USD", eps: 5, totalRevenue: 400, freeCashFlow: 40, ordinarySharesNumber: 10 } as FinancialStatement;
    const capless = newest(createTestFinancials({ quote: createTestQuote({ price: 120 }) }), usd, 90);
    expect([capless.price, capless.marketCap]).toEqual([90, undefined]);
    expect(read(capless)).toEqual([90 / 5, 900 / 400, 40 / 900]);
  });

  test("valuation notes follow the price actually selected, including a holiday FX close and period-end fallback", () => {
    const financials = createTestFinancials({
      quote: createTestQuote({ price: 60, marketCap: 600, currency: "HKD" }),
      financialCurrency: "CNY",
    });
    const row = { date: "2026-09-30", currency: "CNY", commonStockEquity: 100 } as FinancialStatement;
    const read = (dates: string[]) => {
      const rates = new Map(["HKD", "CNY"].map((currency) => [currency, {
        currency, first: dates[0]!, asOf: dates.at(-1)!,
        closes: new Map(dates.map((date) => [date, currency === "CNY" ? 0.15 : date === row.date ? 0.12 : 0.1275])),
      }]));
      const currencies = createValuationCurrencyContext(financials, rates);
      const columns = ratioPeriods([row], new Map(), "annual",
        (statement) => currencies.priceInStatementUnits(statement, 50) ?? "no-price",
        { annual: [], quarterly: [] }, (statement) => todaysRatioPricing(financials, currencies, statement, "2027-01-01"));
      return { column: columns[0]!, notes: ratioCurrencyNotes(columns, currencies).notices, currencies };
    };
    const current = read(["2026-12-31"]);
    expect(current.column.price).toBeCloseTo(51);
    expect(current.column.fx).toMatchObject({ from: "HKD", to: "CNY", date: "2026-12-31" });
    expect(current.notes).toHaveLength(1);
    expect(current.notes[0]).toContain("1 HKD = 0.85 CNY");
    expect(read([row.date, "2026-12-31"]).notes).toEqual(current.notes);

    const fallback = read([row.date]);
    expect(fallback.column.price).toBeCloseTo(40);
    expect(fallback.column.fx).toBeUndefined();
    expect(fallback.notes).toHaveLength(1);
    expect(fallback.notes[0]).toContain("Historical prices");
    expect(read(["2026-08-31"]).notes[0]).toContain("unavailable");
    const old = period({ date: "2025-12-31", currency: "CNY" });
    const mixed = ratioCurrencyNotes([current.column, old], current.currencies);
    expect(mixed.explains).toEqual(current.notes);
    expect(mixed.warning).toContain("unavailable");
    const language = getLanguage();
    try {
      setLanguage("zh-CN");
      const [note] = ratioCurrencyNotes([current.column], current.currencies).explains;
      expect(note).toContain("2026-12-31");
      expect(note).toContain("1 HKD = 0.85 CNY");
    } finally {
      setLanguage(language);
    }
  });

  test("a missing line reads not reported and a meaningless denominator reads N/M, never zero", () => {
    // Filers such as Apple stopped tagging interest expense after FY2023.
    const untagged = evaluateRatio(ratio("interest-coverage"), period({ date: "2024-09-28", operatingIncome: 123 }));
    expect(untagged).toEqual({ value: "not-reported", inputs: [123, "not-reported"] });
    expect(evaluateRatio(ratio("net-debt-ebitda"), period({ date: "2024-12-31", totalDebt: 10, ebitda: 5 })).value).toBe("not-reported");
    expect(evaluateRatio(ratio("debt-equity"), period({ date: "2024-12-31", totalDebt: 10, totalEquity: -4 })).value).toBe("not-meaningful");
    expect(evaluateRatio(ratio("pe"), period({ date: "2024-12-31", eps: -1 }, undefined, { price: 10 })).value).toBe("not-meaningful");
    // A statement gap or an unresolved split basis withholds EPS rather than reading a stale value.
    expect(evaluateRatio(ratio("pe"), period({ date: "2024-12-31", eps: 3, unavailableEarnings: ["eps"] }, undefined, { price: 10 })).value)
      .toBe("not-reported");
    // A reported zero stays a value.
    expect(evaluateRatio(ratio("net-debt-ebitda"), period({ date: "2024-12-31", totalDebt: 0, cashAndCashEquivalents: 0, ebitda: 5 })).value)
      .toBe(0);
    // A missing input outranks a missing close: the filer's gap explains more.
    expect(evaluateRatio(ratio("ev-ebitda"), period({ date: "2024-12-31", ordinarySharesNumber: 1 }, undefined, { price: "no-price" })).value)
      .toBe("not-reported");
  });

  test("a period-end price is a daily close on or up to a week before the period end", () => {
    const history = [day("2025-06-20", 90), day("2025-06-27", 100), day("2025-06-30", 101), day("2025-07-01", 120)];
    expect(periodEndClose(history, "2025-06-29")).toBe(100);
    expect(periodEndClose(history, "2025-06-30")).toBe(101);
    expect(periodEndClose(history, "2025-06-19")).toBeUndefined();
    expect(periodEndClose([day("2025-06-01", 100)], "2025-06-30")).toBeUndefined();
  });

  test("weekly bars never price a period end", async () => {
    const weekly = ["2025-06-02", "2025-06-09", "2025-06-16", "2025-06-23"].map((date) => day(date, 100));
    const provider = { getPriceHistory: async () => weekly } as unknown as AssetDataProvider;
    await expect(loadPeriodEndHistory(provider, "MSFT", "", "2025-06-30", undefined, Date.parse("2025-09-01"))).rejects.toThrow();
  });

  test("report tables keep the pane's columns and open every ratio", () => {
    const financials = createTestFinancials({
      annualStatements: [
        { date: "2024-12-31", netIncome: 10, totalRevenue: 100, totalEquity: 40 },
        { date: "2025-12-31", netIncome: 12, totalRevenue: 120, totalEquity: 60 },
      ],
      quarterlyStatements: [],
    });
    const table = ratioTableForFinancials(financials, RATIO_TABS.find((tab) => tab.key === "profitability")!, "annual");
    expect(table.periods.map(({ statement }) => statement.date)).toEqual(["2025-12-31", "2024-12-31"]);
    expect(table.cells.get("roe")!.map((cell) => cell.value)).toEqual([0.24, "no-opening"]);
    // Two inputs a ratio: ROE, ROA, ROIC, ROIC ex Cash and the three margins.
    expect(table.rows.filter((row) => row.kind === "input").length).toBe(14);
    // A year whose prior year is missing from the statements needs it too, mid-history, not only the oldest column.
    const gap = createTestFinancials({
      annualStatements: [
        { date: "2022-12-31", netIncome: 8, totalRevenue: 80, totalEquity: 30 },
        { date: "2024-12-31", netIncome: 10, totalRevenue: 100, totalEquity: 40 },
        { date: "2025-12-31", netIncome: 12, totalRevenue: 120, totalEquity: 60 },
      ],
      quarterlyStatements: [],
    });
    const gapped = ratioTableForFinancials(gap, RATIO_TABS.find((tab) => tab.key === "profitability")!, "annual");
    expect(gapped.cells.get("roe")!.map((cell) => cell.value)).toEqual([0.24, "no-opening", "no-opening"]);
  });

  test("quarterly leverage divides by the trailing year, not a quarter times four, and says when four quarters are not on file", () => {
    // Newmont's EBITDA by quarter to June 2026, in bn; its FY2025 is reported too.
    const quarter = (date: string, ebitda: number) => ({
      date, ebitda, operatingIncome: ebitda / 2, interestExpense: 0.04, freeCashFlow: 2, totalRevenue: 6,
      totalDebt: 5.08, cashCashEquivalentsAndShortTermInvestments: 9.01,
    });
    const financials = createTestFinancials({
      annualStatements: [{ date: "2025-12-31", ebitda: 14.09, operatingIncome: 11.02, interestExpense: 0.229, freeCashFlow: 7.3, totalRevenue: 22 }],
      quarterlyStatements: [
        quarter("2025-06-30", 3.80), quarter("2025-09-30", 3.20), quarter("2025-12-31", 3.94),
        quarter("2026-03-31", 5.25), quarter("2026-06-30", 3.64),
      ],
    });
    const leverage = RATIO_TABS.find((tab) => tab.key === "leverage")!;
    const table = ratioTableForFinancials(financials, leverage, "quarterly");
    expect(table.periods.map(({ statement }) => statement.date)).toEqual(["2026-06-30", "2026-03-31", "2025-12-31", "2025-09-30", "2025-06-30"]);
    const ebitda = table.cells.get("net-debt-ebitda")!.map((cell) => cell.inputs[1]);
    // Four quarters summed, then the fiscal year that ends with the quarter, then too few quarters.
    expect(ebitda[0]).toBeCloseTo(3.20 + 3.94 + 5.25 + 3.64);
    expect(ebitda[1]).toBeCloseTo(3.80 + 3.20 + 3.94 + 5.25);
    expect(ebitda.slice(2)).toEqual([14.09, "short-history", "short-history"]);
    expect(table.cells.get("net-debt-ebitda")![0]!.value).toBeCloseTo(-3.93 / 16.03);
    // Every leverage ratio that divides a flow reads it over the same year.
    expect(table.cells.get("interest-coverage")![0]!.value).toBeCloseTo(8.015 / 0.16);
    expect(table.cells.get("fcf-debt")!.map((cell) => cell.value)).toEqual([8 / 5.08, 8 / 5.08, 7.3 / 5.08, "short-history", "short-history"]);
    expect(table.rows.filter((row) => row.kind === "input").map((row) => row.label)).toEqual([
      "Net Debt", "÷ EBITDA TTM", "Total Debt", "÷ Equity", "EBIT TTM", "÷ Interest Exp TTM", "Free Cash Flow TTM", "÷ Total Debt",
    ]);
    // A year's column reads its own year, as before.
    const annual = ratioTableForFinancials(financials, leverage, "annual");
    expect(annual.rows.find((row) => row.id === "net-debt-ebitda:1")!.label).toBe("÷ EBITDA");
  });

  test("IFRS net debt and EV include the balance sheet's leases, a US GAAP filer's operating leases stay out, and a row says which", () => {
    // IAG's years in EUR: borrowings, IFRS 16 leases beside them, cash and short-term investments, EBITDA.
    const B = 1e9;
    const year = (date: string, debt: number, leases: number | undefined, cash: number, ebitda: number): FinancialStatement => ({
      date, currency: "EUR", dateSource: "provider", totalDebt: debt * B, longTermDebt: debt * 0.8 * B, currentDebt: debt * 0.2 * B,
      capitalLeaseObligations: leases === undefined ? undefined : leases * B, cashCashEquivalentsAndShortTermInvestments: cash * B,
      ebitda: ebitda * B, ordinarySharesNumber: 4.9 * B,
    });
    const annual = (...annualStatements: FinancialStatement[]) => createTestFinancials({
      quote: createTestQuote({ symbol: "IAG", currency: annualStatements[0]!.currency! }), annualStatements, quarterlyStatements: [],
    });
    const iag = annual(year("2023-12-31", 7.115, undefined, 6.806, 6.214), year("2024-12-31", 8.699, 8.646, 9.799, 6.829), year("2025-12-31", 7.272, 6.995, 8.29, 7.951));
    const leverage = RATIO_TABS.find((tab) => tab.key === "leverage")!;
    const table = ratioTableForFinancials(iag, leverage, "annual");
    const netDebt = table.cells.get("net-debt-ebitda")!;
    // -1.02bn and -0.13x without the leases.
    expect(netDebt[0]!.inputs[0] as number / B).toBeCloseTo(7.272 + 6.995 - 8.29);
    expect(netDebt[0]!.inputs[1]).toBe(6.995 * B);
    expect(netDebt[0]!.value).toBeCloseTo((7.272 + 6.995 - 8.29) / 7.951);
    // A balance sheet without its lease line has no net debt, never one without leases beside years with them.
    expect(netDebt[2]).toEqual({ value: "not-reported", inputs: ["not-reported", "not-reported", 6.214 * B] });
    expect(table.rows.filter((row) => row.kind === "input").slice(0, 3).map((row) => row.label)).toEqual(["Net Debt", "of which leases", "\u00f7 EBITDA"]);
    // A total that already holds the lease line counts the leases once.
    const held = annual({ ...year("2025-12-31", 7.272, 6.995, 8.29, 7.951), totalDebt: (7.272 + 6.995) * B });
    expect(ratioTableForFinancials(held, leverage, "annual").cells.get("net-debt-ebitda")![0]!.inputs[0] as number / B).toBeCloseTo(7.272 + 6.995 - 8.29);
    // Valuation's EV is market cap plus the same net debt.
    const valuation = ratioTableForFinancials(iag, RATIO_TABS.find((tab) => tab.key === "valuation")!, "annual", [day("2025-12-31", 4)]);
    expect(valuation.cells.get("ev-ebitda")![0]!.inputs[0] as number / B).toBeCloseTo(4 * 4.9 + 7.272 + 6.995 - 8.29);
    // Teradata's statements are dated by its 10-Q: its finance leases are its whole total debt (89M over no
    // borrowings), and the row under net debt names the 7M of operating leases left out, never the 96M lease line.
    const M = 1_000_000;
    const teradata = annual({
      date: "2026-09-30", currency: "USD", dateSource: "sec", totalDebt: 89 * M, longTermDebt: 0, currentDebt: 0,
      capitalLeaseObligations: 96 * M, longTermCapitalLeaseObligation: 48 * M, currentDebtAndCapitalLeaseObligation: 48 * M,
      cashCashEquivalentsAndShortTermInvestments: 432 * M, ebitda: 216 * M,
    });
    const gaap = ratioTableForFinancials(teradata, leverage, "annual");
    expect(gaap.cells.get("net-debt-ebitda")![0]).toEqual({ value: (89 - 432) / 216, inputs: [(89 - 432) * M, 7 * M, 216 * M] });
    expect(gaap.rows.find((row) => row.id === "net-debt-ebitda:1")!.label).toBe("leases not in debt");
    // Current and long-term debt may already include finance leases. Their sum cannot identify operating leases.
    const financed = { ...teradata.annualStatements[0]!, totalDebt: 14580 * M, currentDebt: 560 * M,
      longTermDebt: 14020 * M, capitalLeaseObligations: 2500 * M, financeLeaseLiabilities: 2500 * M };
    const reported = annual({ ...financed, operatingLeaseLiabilities: 775 * M });
    expect(ratioTableForFinancials(reported, leverage, "annual").cells.get("net-debt-ebitda")![0]!.inputs[1]).toBe(775 * M);
    expect(ratioTableForFinancials(annual(financed), leverage, "annual").cells.get("net-debt-ebitda")![0]!.inputs[1]).toBe("not-reported");
    // Without a borrowing line beside the total, or with only the non-current lease line, what it leaves out is unknown.
    const delta = annual({ date: "2026-09-30", currency: "USD", dateSource: "sec", totalDebt: 12.851 * B, capitalLeaseObligations: 5.984 * B,
      cashCashEquivalentsAndShortTermInvestments: 3.787 * B, ebitda: 9.3 * B });
    expect(ratioTableForFinancials(delta, leverage, "annual").cells.get("net-debt-ebitda")![0]!.inputs[1]).toBe("not-reported");
    const sandisk = annual({ date: "2026-07-03", currency: "USD", dateSource: "sec", totalDebt: 0, longTermDebt: 0, currentDebt: 0,
      capitalLeaseObligations: 177 * M, longTermCapitalLeaseObligation: 177 * M, cashCashEquivalentsAndShortTermInvestments: 1.5 * B, ebitda: 12.5 * B });
    expect(ratioTableForFinancials(sandisk, leverage, "annual").cells.get("net-debt-ebitda")![0]!.inputs[1]).toBe("not-reported");
    // The basis follows the standard the issuer reports in, not the form: Alibaba's 20-F is US GAAP, though no
    // 10-K or 10-Q dates its rows.
    const alibaba = annual({
      date: "2026-03-31", currency: "CNY", dateSource: "provider", accountingStandard: "us-gaap", totalDebt: 180 * B,
      capitalLeaseObligations: 21 * B, cashCashEquivalentsAndShortTermInvestments: 500 * B, ebitda: 190 * B,
    });
    expect(ratioTableForFinancials(alibaba, leverage, "annual").rows.find((row) => row.id === "net-debt-ebitda:1")!.label)
      .toBe("leases not in debt");
    // No lease line anywhere: no row about them.
    expect(ratioTableForFinancials(annual(year("2025-12-31", 7.272, undefined, 8.29, 7.951)), leverage, "annual")
      .rows.filter((row) => row.def.id === "net-debt-ebitda").map((row) => row.label)).toEqual(["Net Debt / EBITDA", "Net Debt", "\u00f7 EBITDA"]);
  });

  test("liquidity's runway reads the months ticker reads, at the quarter's burn and the trailing year's", () => {
    // A fiscal year to December, its last quarter's year on file, and an inflow quarter that turns the burn off.
    const quarter = (date: string, operatingCashFlow: number, cash: number): FinancialStatement => ({
      date, totalRevenue: 0, operatingCashFlow, capitalExpenditure: 0, cashCashEquivalentsAndShortTermInvestments: cash, currentLiabilities: 50,
    });
    const financials = createTestFinancials({
      annualStatements: [{ date: "2025-12-31", totalRevenue: 0, operatingCashFlow: -300, capitalExpenditure: 0, cashCashEquivalentsAndShortTermInvestments: 700 }],
      quarterlyStatements: [
        quarter("2025-09-30", -94, 715), quarter("2025-12-31", -85.3, 700), quarter("2026-03-31", 20, 603),
        quarter("2026-06-30", -125.17, 501.66),
      ],
    });
    const liquidity = RATIO_TABS.find((tab) => tab.key === "liquidity")!;
    const table = ratioTableForFinancials(financials, liquidity, "quarterly");
    const runway = cashRunway(financials)!;
    const months = (estimate: typeof runway.quarter): RatioAmount => estimate?.kind === "months" ? estimate.months : estimate?.kind ?? "not-reported";
    expect(table.cells.get("runway-quarter")!.map((cell) => cell.value)).toEqual([months(runway.quarter), "no-burn", 700 / (85.3 / 3), 715 / (94 / 3)]);
    expect(table.cells.get("runway-ttm")![0]!.value).toBe(months(runway.trailing));
    // The quarter ending with the fiscal year reads that year; one with fewer than four quarters says so.
    expect(table.cells.get("runway-ttm")!.slice(1).map((cell) => cell.value)).toEqual(["short-history", 700 / (300 / 12), "short-history"]);
    expect(table.rows.filter((row) => row.kind === "input" && row.def.format === "months").map((row) => row.label))
      .toEqual(["Cash + ST Inv", "\u00f7 Op Burn/Mo", "Cash + ST Inv", "\u00f7 Op Burn/Mo TTM"]);
    // A quarter missing the total reads not reported, not its cash alone, when other periods report it.
    const sparse = createTestFinancials({
      ...financials,
      quarterlyStatements: [{ date: "2025-09-30", totalRevenue: 0, operatingCashFlow: -94, cashAndCashEquivalents: 38, currentLiabilities: 50 }, ...financials.quarterlyStatements.slice(1)],
    });
    expect(ratioTableForFinancials(sparse, liquidity, "quarterly").cells.get("runway-quarter")!.at(-1)!.value).toBe("not-reported");
    // With no line the tab reads, the quarter is no column of it: a header over "not reported" alone.
    const bare = createTestFinancials({
      ...financials,
      quarterlyStatements: [{ date: "2025-09-30", totalRevenue: 0, operatingCashFlow: -94, cashAndCashEquivalents: 38 }, ...financials.quarterlyStatements.slice(1)],
    });
    expect(ratioTableForFinancials(bare, liquidity, "quarterly").periods.map(({ statement }) => statement.date)).toEqual(["2026-06-30", "2026-03-31", "2025-12-31"]);
    // Years have no quarter to read: the annual view keeps the trailing runway alone.
    const annual = ratioTableForFinancials(financials, liquidity, "annual");
    expect(annual.ratios.map((def) => def.id)).not.toContain("runway-quarter");
    expect(annual.cells.get("runway-ttm")!.map((cell) => cell.value)).toEqual([months(runway.trailing), 700 / (300 / 12)]);
  });

  test("the cash and quick ratios read cash + ST investments as the runway does, and receivables as short-term investments", () => {
    // Viking's June 2025 quarter carries only its cash (33.88M); its ST investments (773.84M) are reported in other quarters.
    const missing = period({ date: "2025-06-30", cashAndCashEquivalents: 33.88, currentLiabilities: 26 }, undefined, { shortTermTotalOnFile: true });
    expect(evaluateRatio(ratio("cash-ratio"), missing)).toEqual({ value: "not-reported", inputs: ["not-reported", 26] });
    expect(evaluateRatio(ratio("quick-ratio"), missing).value).toBe("not-reported");
    expect(evaluateRatio(ratio("net-debt-ebitda"), { ...missing, statement: { ...missing.statement, totalDebt: 10, ebitda: 5 } }).value).toBe("not-reported");
    // A balance sheet with no receivables line: the quick ratio is cash and investments over current liabilities.
    const noReceivables = period({ date: "2025-09-30", cashCashEquivalentsAndShortTermInvestments: 714.6, currentLiabilities: 26.07 }, undefined, { shortTermTotalOnFile: true });
    expect(evaluateRatio(ratio("quick-ratio"), noReceivables)).toEqual({ value: 714.6 / 26.07, inputs: [714.6, "not-reported", 26.07] });
    expect(evaluateRatio(ratio("quick-ratio"), { ...noReceivables, statement: { ...noReceivables.statement, accountsReceivable: 10 } }).value)
      .toBe(724.6 / 26.07);
    // A filer that reports receivables in other periods is missing them in this one: not reported, not cash alone.
    expect(evaluateRatio(ratio("quick-ratio"), { ...noReceivables, receivablesOnFile: true }).value).toBe("not-reported");
  });

  describe("quarterly valuation reads the trailing year", () => {
    // Six quarters to June 2026 and the calendar FY2025, whose reported figures differ slightly from its quarters' sum.
    const quarter = (date: string, eps: number, ebitda: number, totalRevenue: number, freeCashFlow: number): FinancialStatement => ({
      date, currency: "USD", eps, ebitda, totalRevenue, freeCashFlow, ordinarySharesNumber: 10, totalDebt: 50, cashCashEquivalentsAndShortTermInvestments: 20,
    });
    const quarters = (overrides: Partial<Record<string, Partial<FinancialStatement>>> = {}) => [
      quarter("2025-03-31", 2.0, 20, 90, 4), quarter("2025-06-30", 2.5, 25, 95, 6), quarter("2025-09-30", 2.5, 25, 100, 8),
      quarter("2025-12-31", 3.0, 30, 105, 10), quarter("2026-03-31", 3.0, 30, 110, 12), quarter("2026-06-30", 3.5, 35, 115, 14),
    ].map((row) => ({ ...row, ...overrides[row.date] }));
    const build = (rows = quarters()) => createTestFinancials({
      quote: createTestQuote({ symbol: "TEST", currency: "USD" }),
      annualStatements: [{ date: "2025-12-31", currency: "USD", eps: 10.2, ebitda: 101, totalRevenue: 392, freeCashFlow: 30, ordinarySharesNumber: 10, totalDebt: 50, cashCashEquivalentsAndShortTermInvestments: 20 }],
      quarterlyStatements: rows,
    });
    const closes = [day("2025-12-31", 102), day("2026-03-31", 110), day("2026-06-30", 120)];
    const valuation = RATIO_TABS.find((tab) => tab.key === "valuation")!;
    const IDS = ["pe", "ev-ebitda", "ps", "fcf-yield"] as const;
    const columns = (table: ReturnType<typeof ratioTableForFinancials>) => table.periods.map(({ statement }) => statement.date);

    test("a mid-year quarter sums four quarters, a fiscal year end reads the year, and a short history says so", () => {
      const table = ratioTableForFinancials(build(), valuation, "quarterly", closes);
      expect(columns(table)).toEqual(["2026-06-30", "2026-03-31", "2025-12-31", "2025-09-30", "2025-06-30", "2025-03-31"]);
      const cells = (id: string) => table.cells.get(id)!;
      // Q3 2025 to Q2 2026 summed: EPS 12, EBITDA 120, revenue 430, free cash flow 44; market cap 1,200 and EV 1,230.
      expect(cells("pe")[0]).toEqual({ value: 10, inputs: [120, 12] });
      expect(cells("ev-ebitda")[0]).toEqual({ value: 1230 / 120, inputs: [1230, 120] });
      expect(cells("ps")[0]).toEqual({ value: 1200 / 430, inputs: [1200, 430] });
      expect(cells("fcf-yield")[0]).toEqual({ value: 44 / 1200, inputs: [44, 1200] });
      // Q2 2025 to Q1 2026.
      expect(cells("pe")[1]!.inputs[1]).toBe(11);
      expect(cells("ev-ebitda")[1]!.inputs[1]).toBe(110);
      // The fiscal year that ends with the quarter, as reported, not the sum of its quarters (10, 100, 390, 28).
      expect(cells("pe")[2]).toEqual({ value: 102 / 10.2, inputs: [102, 10.2] });
      expect(cells("ev-ebitda")[2]!.inputs[1]).toBe(101);
      expect(cells("ps")[2]!.inputs[1]).toBe(392);
      expect(cells("fcf-yield")[2]!.inputs[0]).toBe(30);
      // Three quarters on file to September 2025 and one to March 2025: no year to read, and no annualizing.
      for (const id of IDS) expect(cells(id).slice(3).map((cell) => cell.value), id).toEqual(["short-history", "short-history", "short-history"]);
      expect(cells("pe")[3]!.inputs[1]).toBe("short-history");
    });

    test("the input rows say TTM, and a year's column keeps its plain labels", () => {
      const labels = (table: ReturnType<typeof ratioTableForFinancials>) => table.rows.filter((row) => row.kind === "input").map((row) => row.label);
      expect(labels(ratioTableForFinancials(build(), valuation, "quarterly", closes))).toEqual([
        "Price", "÷ Diluted EPS TTM", "Enterprise Value", "÷ EBITDA TTM", "Market Cap", "÷ Revenue TTM",
        "Market Cap", "÷ Common Equity", "Free Cash Flow TTM", "÷ Market Cap",
      ]);
      expect(labels(ratioTableForFinancials(build(), valuation, "annual", closes))).toEqual([
        "Price", "÷ Diluted EPS", "Enterprise Value", "÷ EBITDA", "Market Cap", "÷ Revenue",
        "Market Cap", "÷ Common Equity", "Free Cash Flow", "÷ Market Cap",
      ]);
      // Each label leaves room for its indent and a unit (" (mn)") in the label column.
      for (const label of labels(ratioTableForFinancials(build(), valuation, "quarterly", closes))) {
        expect(label.length + "    ".length + " (mn)".length, label).toBeLessThanOrEqual(FINANCIAL_LABEL_W);
      }
    });

    test("localized inputs keep their basis and units, and missing prices keep their export text", () => {
      const language = getLanguage();
      try {
        setLanguage("zh-CN");
        const table = ratioTableForFinancials(build(), valuation, "quarterly", []);
        const inputs = table.rows.filter((row) => row.kind === "input");
        expect(inputs.map(ratioInputText)).toContain("÷ 稀释每股收益 TTM");
        for (const input of inputs) {
          const label = ratioInputText(input);
          expect(label.endsWith(input.unitLabel.slice(input.label.length))).toBe(true);
          expect(displayWidth(label) + 4).toBeLessThanOrEqual(FINANCIAL_LABEL_W);
        }
        const price = inputs.find((row) => row.id === "pe:0")!;
        const gap = ratioValueCell(price, table.cells.get("pe")![0]!, FINANCIAL_COL_W);
        expect(gap.text.trim()).toBe("暂无股价");
        expect(gap.value?.trim()).toBe("no price");
        setLanguage("en");
        expect(inputs.map(ratioInputText)).toEqual(inputs.map((row) => row.unitLabel));
      } finally {
        setLanguage(language);
      }
    });

    test("a quarter's TTM ratios match the annual view's TTM column for the same quarter end", () => {
      const quarterly = ratioTableForFinancials(build(), valuation, "quarterly", closes);
      const annual = ratioTableForFinancials(build(), valuation, "annual", closes);
      expect(annual.periods[0]!.statement.date).toBe("TTM");
      expect(ratioPeriodEnd(annual.periods[0]!.statement)).toBe("2026-06-30");
      for (const id of IDS) expect(annual.cells.get(id)![0], id).toEqual(quarterly.cells.get(id)![0]!);
    });

    test("EPS from a quarter with a gap or an unresolved basis reads not reported in both views", () => {
      const unresolved: SecEpsBasis = { status: "unresolved", source: "sec", originalValue: 3.5, basisDate: "2026-06-30", evidence: [] };
      for (const withheld of [{ epsBasis: unresolved }, { unavailableEarnings: ["eps" as const] }]) {
        // The quarter still carries a number: the trailing sum must not include it.
        const financials = build(quarters({ "2026-06-30": withheld }));
        const quarterly = ratioTableForFinancials(financials, valuation, "quarterly", closes);
        const annual = ratioTableForFinancials(financials, valuation, "annual", closes);
        expect(quarterly.cells.get("pe")![0], JSON.stringify(withheld)).toEqual({ value: "not-reported", inputs: [120, "not-reported"] });
        expect(annual.cells.get("pe")![0]).toEqual(quarterly.cells.get("pe")![0]!);
        // Windows that do not include the quarter, and the other ratios, are untouched.
        expect(quarterly.cells.get("pe")![1]!.value).toBe(10);
        expect(quarterly.cells.get("ev-ebitda")![0]!.value).toBe(1230 / 120);
      }
    });

    test("a loss or a negative enterprise value over the trailing year stays N/M", () => {
      const loss = ratioTableForFinancials(build(quarters({ "2026-06-30": { eps: -20, ebitda: -200, freeCashFlow: -50 } })), valuation, "quarterly", closes);
      expect(loss.cells.get("pe")![0]!.value).toBe("not-meaningful");
      expect(loss.cells.get("ev-ebitda")![0]!.value).toBe("not-meaningful");
      expect(loss.cells.get("fcf-yield")![0]!.value).toBeCloseTo(-20 / 1200);
      const negativeEv = ratioTableForFinancials(build(quarters({ "2026-06-30": { totalDebt: 0 } })), valuation, "quarterly", [day("2026-06-30", 1)]);
      expect(negativeEv.cells.get("ev-ebitda")![0]).toEqual({ value: "not-meaningful", inputs: [-10, 120] });
    });

    test("a missing price keeps its place behind a missing trailing year", () => {
      const noClose = ratioTableForFinancials(build(), valuation, "quarterly", []);
      expect(noClose.cells.get("pe")!.map((cell) => cell.value)).toEqual(["no-price", "no-price", "no-price", "short-history", "short-history", "short-history"]);
    });
  });

  test("ratio tab options resolve by key, name and alias", () => {
    expect(resolveFinancialSectionKey("valuation")).toBe("valuation");
    expect(resolveFinancialSectionKey("Leverage")).toBe("leverage");
    expect(resolveFinancialSectionKey("working capital")).toBe("efficiency");
    expect(resolveFinancialSectionKey("ratios")).toBe("profitability");
    expect(resolveFinancialSectionKey("bs")).toBe("balance");
    expect(resolveFinancialSectionKey("unknown")).toBe("income");
  });

  test("liquidity runway keeps missing CapEx unreported while comparing offering notes against the newest column", () => {
    const liquidity = RATIO_TABS.find((tab) => tab.key === "liquidity")!;
    const quarterlyNoCapex: FinancialStatement[] = [
      { date: "2025-12-31", currency: "USD", totalRevenue: 0, operatingCashFlow: -37_888_000, capitalExpenditure: -15_000, cashCashEquivalentsAndShortTermInvestments: 656_600_000, currentLiabilities: 30_000_000 },
      { date: "2026-03-31", currency: "USD", totalRevenue: 0, operatingCashFlow: -39_471_000, cashCashEquivalentsAndShortTermInvestments: 620_000_000, currentLiabilities: 30_000_000 },
      { date: "2026-06-30", currency: "USD", totalRevenue: 0, operatingCashFlow: -32_556_000, cashCashEquivalentsAndShortTermInvestments: 670_000_000, currentLiabilities: 35_000_000 },
      { date: "2026-09-30", currency: "USD", totalRevenue: 0, operatingCashFlow: -43_096_000, cashCashEquivalentsAndShortTermInvestments: 624_672_000, currentLiabilities: 55_000_000 },
    ];
    const annual: FinancialStatement[] = [
      { date: "2025-12-31", currency: "USD", totalRevenue: 0, operatingCashFlow: -142_416_000, capitalExpenditure: -15_000, cashCashEquivalentsAndShortTermInvestments: 656_600_000, currentLiabilities: 30_000_000 },
    ];
    const tableMissingCapex = ratioTableForFinancials({ annualStatements: annual, quarterlyStatements: quarterlyNoCapex, financialsCurrency: "USD" } as never, liquidity, "quarterly", []);
    expect(tableMissingCapex.cells.get("runway-quarter")![0]!.value).toBe("not-reported");
    expect(tableMissingCapex.cells.get("runway-ttm")![0]!.value).toBe("not-reported");
    expect(typeof tableMissingCapex.cells.get("runway-quarter")![3]!.value).toBe("number");
    // Offering-after-balance-sheet notes still compare against the newest column (2026-09-30), not 2025-12-31.
    expect(latestRunwayPeriodEnd(tableMissingCapex)).toBe("2026-09-30");

    const quarterlyReportedCapex = quarterlyNoCapex.map((row) => ({ ...row, capitalExpenditure: row.capitalExpenditure ?? 0 }));
    const tableReported = ratioTableForFinancials({ annualStatements: annual, quarterlyStatements: quarterlyReportedCapex, financialsCurrency: "USD" } as never, liquidity, "annual", []);
    const ttmRunway = tableReported.cells.get("runway-ttm")![0]!.value;
    expect(typeof ttmRunway).toBe("number");
    expect(ttmRunway as number).toBeCloseTo(48.99, 1);
    expect(latestRunwayPeriodEnd(tableReported)).toBe("2026-09-30");
  });
});
