import { describe, expect, test } from "bun:test";
import type { FinancialStatement, TickerFinancials } from "../types/financials";
import { alignTimeSeries } from "./alignment";
import { economicFigureDecimals, extractFredSeries, hasAvailabilityDates } from "./economic";
import {
  deriveQuarterlyStatements,
  extractFundamentalSeries,
  fundamentalSeriesUsesAvailabilityFallback,
  unreportedStatementPeriod,
} from "./fundamentals";
import type { ResolvedSeries, SecuritySeriesSource } from "./types";

function financials(
  quarterlyStatements: FinancialStatement[],
  annualStatements: FinancialStatement[],
  priceHistory: TickerFinancials["priceHistory"] = [],
): TickerFinancials {
  return {
    quarterlyStatements, annualStatements, priceHistory, financialCurrency: "USD",
    // Price metadata establishes historical USD units without adding a current observation.
    quote: { symbol: "TEST", currency: "USD", price: 0, change: 0, changePercent: 0, lastUpdated: 0 },
  };
}

function source(
  fieldId: string,
  period: SecuritySeriesSource["period"] = "quarterly",
): SecuritySeriesSource {
  return {
    kind: "security",
    instrument: { symbol: "TEST" },
    fieldId,
    period,
    timestampMode: "available-at",
  };
}

describe("fundamental series extraction", () => {
  test("labels issuer periods by their reported end instead of inferring fiscal quarters or years", () => {
    // MSFT June 2025 is fiscal Q4; Target's year ended February 2025 is fiscal 2024.
    const cases = [
      { period: "quarterly" as const, date: "2025-06-30", filed: "2025-07-30", value: 76_441_000_000, label: "Quarter ended 2025-06-30" },
      { period: "annual" as const, date: "2025-02-01", filed: "2025-03-12", value: 106_566_000_000, label: "Year ended 2025-02-01" },
    ];
    for (const entry of cases) {
      const row = { date: entry.date, availableAt: entry.filed, totalRevenue: entry.value };
      const snapshot = financials(entry.period === "quarterly" ? [row] : [], entry.period === "annual" ? [row] : []);
      const [point] = extractFundamentalSeries(snapshot, source("fundamental.totalRevenue", entry.period));
      expect(point).toMatchObject({ value: entry.value, periodLabel: entry.label, observedAt: new Date(entry.date), availableAt: new Date(entry.filed) });
      expect(point?.date).toEqual(new Date(entry.filed));
    }
  });

  test("names each period as FA's columns do, from the year end of the annual statements", () => {
    // A June year end: the September quarter opens the next fiscal year.
    const annualJune: FinancialStatement[] = [{ date: "2024-06-30", totalRevenue: 200 }, { date: "2025-06-30", totalRevenue: 240 }];
    const quarterlyJune: FinancialStatement[] = ["2025-03-31", "2025-06-30", "2025-09-30", "2025-12-31"]
      .map((date) => ({ date, totalRevenue: 60 }));
    const snapshot = financials(quarterlyJune, annualJune);
    const names = (period: SecuritySeriesSource["period"]) => extractFundamentalSeries(snapshot, source("fundamental.totalRevenue", period))
      .map((point) => point.fiscalPeriod);
    expect(names("annual")).toEqual(["FY2024", "FY2025"]);
    expect(names("quarterly")).toEqual(["Q3 FY25", "Q4 FY25", "Q1 FY26", "Q2 FY26"]);
    expect(names("ttm")).toEqual(["TTM Q2 FY26"]);
    // Without annual statements there is no fiscal calendar, so the period end stands in.
    expect(extractFundamentalSeries(financials(quarterlyJune, []), source("fundamental.totalRevenue"))[0]?.fiscalPeriod).toBe("2025-03-31");
  });

  test("a company with annual figures and no quarterly ones is told apart from one with neither", () => {
    // A semi-annual reporter's quarterly rows carry balance-sheet lines only.
    const semiAnnual = financials([{ date: "2026-06-30", shareIssued: 5 }], [{ date: "2025-12-31", totalRevenue: 100 }]);
    const revenue = (period: SecuritySeriesSource["period"]) => source("fundamental.totalRevenue", period);
    expect(extractFundamentalSeries(semiAnnual, revenue("quarterly"))).toEqual([]);
    expect(unreportedStatementPeriod(semiAnnual, revenue("quarterly"))).toBe("quarterly");
    expect(unreportedStatementPeriod(semiAnnual, revenue("annual"))).toBeNull();
    expect(unreportedStatementPeriod(semiAnnual, source("valuation.trailingPE", "quarterly"))).toBeNull();
    expect(unreportedStatementPeriod(financials([], []), revenue("quarterly"))).toBeNull();
  });

  const quarters: FinancialStatement[] = [
    { date: "2024-03-31", availableAt: "2024-05-01", totalRevenue: 10 },
    { date: "2024-06-30", availableAt: "2024-08-01", totalRevenue: 20 },
    { date: "2024-09-30", availableAt: "2024-11-01", totalRevenue: 30 },
  ];
  const annual: FinancialStatement[] = [{
    date: "2024-12-31",
    availableAt: "2025-02-15",
    fieldAvailability: { totalRevenue: "2025-02-15" },
    totalRevenue: 100,
  }];

  test("derives fiscal Q4 from the annual total and carries filing availability", () => {
    const derived = deriveQuarterlyStatements(quarters, annual);
    const q4 = derived.find((statement) => statement.date === "2024-12-31");
    expect(q4?.totalRevenue).toBe(40);
    expect(q4?.availableAt).toBe("2025-02-15");
    expect(q4?.fieldAvailability?.totalRevenue).toBe("2025-02-15");
  });

  // VYLR's carve-out year of 10.07B came beside nine months of 13.49B on its former parent's scope: no quarter is the difference.
  test("derives no fiscal Q4 flow from quarters that sum above their year, and keeps a reported loss quarter", () => {
    const other = [{ date: "2025-03-31", totalRevenue: 4_420, netIncome: 520 }, { date: "2025-06-30", totalRevenue: 6_450, netIncome: 1_200 },
      { date: "2025-09-30", totalRevenue: 2_621, netIncome: -320 }];
    const year = { date: "2025-12-31", totalRevenue: 10_067, netIncome: 376, totalAssets: 22_019 };
    const q4 = deriveQuarterlyStatements(other, [year]).find((statement) => statement.date === "2025-12-31");
    expect(q4).toMatchObject({ totalAssets: 22_019 });
    expect([q4?.totalRevenue, q4?.netIncome]).toEqual([undefined, undefined]);
    // Quarters of the year's own measure still give it, a loss included.
    const own = [{ date: "2025-03-31", totalRevenue: 2_700, netIncome: 400 }, { date: "2025-06-30", totalRevenue: 4_500, netIncome: 1_100 },
      { date: "2025-09-30", totalRevenue: 917, netIncome: -368 }];
    expect(deriveQuarterlyStatements(own, [year]).find((statement) => statement.date === "2025-12-31"))
      .toMatchObject({ totalRevenue: 1_950, netIncome: -756 });
  });

  test("a fourth quarter that reports the year less its quarters, below zero, still gets the flows it lacks", () => {
    // A year of 90 after quarters of 100: the fourth quarter's own -10 says the two are one measure.
    const quarters = [{ date: "2025-03-31", totalRevenue: 30, netIncome: 3 }, { date: "2025-06-30", totalRevenue: 30, netIncome: 3 },
      { date: "2025-09-30", totalRevenue: 40, netIncome: 4 }, { date: "2025-12-31", totalRevenue: -10 }];
    const year = { date: "2025-12-31", totalRevenue: 90, netIncome: 9 };
    expect(deriveQuarterlyStatements(quarters, [year]).find((statement) => statement.date === "2025-12-31"))
      .toMatchObject({ totalRevenue: -10, netIncome: -1 });
    // A fourth quarter that states another figure is still no difference of these.
    const other = deriveQuarterlyStatements([...quarters.slice(0, 3), { date: "2025-12-31", totalRevenue: 25 }], [year])
      .find((statement) => statement.date === "2025-12-31");
    expect([other?.totalRevenue, other?.netIncome]).toEqual([25, undefined]);
  });

  test("a quarter missing its revenue leaves the guard to the quarters derivation would take: the December before is not one", () => {
    // Q1's revenue is missing, so the three latest with revenue reach back to the last fiscal year's December.
    const quarters = [{ date: "2024-12-31", totalRevenue: 50, netIncome: 5 }, { date: "2025-03-31", netIncome: 2 },
      { date: "2025-06-30", totalRevenue: 30, netIncome: 3 }, { date: "2025-09-30", totalRevenue: 40, netIncome: 4 }];
    const q4 = deriveQuarterlyStatements(quarters, [{ date: "2025-12-31", totalRevenue: 100, netIncome: 12 }])
      .find((statement) => statement.date === "2025-12-31");
    expect(q4?.netIncome).toBe(3);
    expect(q4?.totalRevenue).toBeUndefined();
  });

  test("delays derived Q4 until a later amended input is available", () => {
    const derived = deriveQuarterlyStatements([
      {
        date: "2024-03-31",
        availableAt: "2025-04-01",
        fieldAvailability: { totalRevenue: "2025-04-01" },
        totalRevenue: 11,
      },
      { date: "2024-06-30", availableAt: "2024-08-01", totalRevenue: 20 },
      { date: "2024-09-30", availableAt: "2024-11-01", totalRevenue: 30 },
    ], annual);

    const q4 = derived.find((statement) => statement.date === "2024-12-31");
    expect(q4?.totalRevenue).toBe(39);
    expect(q4?.availableAt).toBe("2025-04-01");
    expect(q4?.fieldAvailability?.totalRevenue).toBe("2025-04-01");
  });

  test("timestamps reported values when they became available, not at period end", () => {
    const points = extractFundamentalSeries(financials(quarters, annual), source("fundamental.totalRevenue"));
    const q4 = points.find((point) => point.periodLabel === "Quarter ended 2024-12-31");
    expect(q4?.value).toBe(40);
    expect(q4?.observedAt.toISOString().slice(0, 10)).toBe("2024-12-31");
    expect(q4?.date.toISOString().slice(0, 10)).toBe("2025-02-15");
    expect(q4?.provenance?.quality).toBe("derived");
  });

  test("deduplicates fiscal and calendar rows for the same financial period", () => {
    const points = extractFundamentalSeries(
      financials([
        {
          date: "2025-06-28",
          availableAt: "2025-08-01",
          fieldAvailability: { totalRevenue: "2025-08-01" },
          totalRevenue: 94_036,
        },
        { date: "2025-06-30", totalRevenue: 94_036 },
        {
          date: "2025-09-27",
          availableAt: "2025-10-31",
          fieldAvailability: { totalRevenue: "2025-10-31" },
          totalRevenue: 102_466,
        },
        { date: "2025-09-30", totalRevenue: 102_466 },
      ], []),
      source("fundamental.totalRevenue"),
    );

    expect(points.map((point) => ({
      period: point.periodLabel,
      observedAt: point.observedAt.toISOString().slice(0, 10),
      availableAt: point.availableAt?.toISOString().slice(0, 10),
      value: point.value,
    }))).toEqual([
      {
        period: "Quarter ended 2025-06-28",
        observedAt: "2025-06-28",
        availableAt: "2025-08-01",
        value: 94_036,
      },
      {
        period: "Quarter ended 2025-09-27",
        observedAt: "2025-09-27",
        availableAt: "2025-10-31",
        value: 102_466,
      },
    ]);
  });

  test("preserves distinct periods that share one publication date", () => {
    const points = extractFundamentalSeries(
      financials([
        {
          date: "2025-03-29",
          availableAt: "2025-08-01",
          fieldAvailability: { totalRevenue: "2025-08-01" },
          totalRevenue: 95_359,
        },
        {
          date: "2025-06-28",
          availableAt: "2025-08-01",
          fieldAvailability: { totalRevenue: "2025-08-01" },
          totalRevenue: 94_036,
        },
      ], []),
      source("fundamental.totalRevenue"),
    );

    expect(points.map((point) => point.periodLabel)).toEqual(["Quarter ended 2025-03-29", "Quarter ended 2025-06-28"]);
  });

  test("preserves distinct irregular periods within one calendar quarter", () => {
    const points = extractFundamentalSeries(
      financials([
        { date: "2025-04-15", availableAt: "2025-05-01", totalRevenue: 10 },
        { date: "2025-06-30", availableAt: "2025-08-01", totalRevenue: 20 },
      ], []),
      source("fundamental.totalRevenue"),
    );

    expect(points.map((point) => ({
      observedAt: point.observedAt.toISOString().slice(0, 10),
      value: point.value,
    }))).toEqual([
      { observedAt: "2025-04-15", value: 10 },
      { observedAt: "2025-06-30", value: 20 },
    ]);
  });

  test("deduplicates provider period aliases before computing TTM values", () => {
    const points = extractFundamentalSeries(
      financials([
        { date: "2025-03-29", availableAt: "2025-05-02", totalRevenue: 10 },
        { date: "2025-03-31", totalRevenue: 10 },
        { date: "2025-06-28", availableAt: "2025-08-01", totalRevenue: 20 },
        { date: "2025-06-30", totalRevenue: 20 },
        { date: "2025-09-27", availableAt: "2025-10-31", totalRevenue: 30 },
        { date: "2025-09-30", totalRevenue: 30 },
        { date: "2025-12-27", availableAt: "2026-01-30", totalRevenue: 40 },
        { date: "2025-12-31", totalRevenue: 40 },
      ], []),
      source("fundamental.totalRevenue", "ttm"),
    );

    expect(points.map((point) => ({
      period: point.periodLabel,
      value: point.value,
    }))).toEqual([{ period: "TTM ended 2025-12-27", value: 100 }]);
  });

  test("retains a later disclosed value when a period is actually restated", () => {
    const points = extractFundamentalSeries(
      financials([
        { date: "2025-06-28", availableAt: "2025-08-01", totalRevenue: 94_036 },
        { date: "2025-06-30", availableAt: "2025-08-15", totalRevenue: 95_000 },
      ], []),
      source("fundamental.totalRevenue"),
    );

    expect(points).toHaveLength(1);
    expect(points[0]?.value).toBe(95_000);
    expect(points[0]?.availableAt?.toISOString().slice(0, 10)).toBe("2025-08-15");
  });

  test("retains a later restatement with the same period-end date", () => {
    const points = extractFundamentalSeries(
      financials([
        { date: "2025-06-30", availableAt: "2025-08-01", totalRevenue: 94_036 },
        { date: "2025-06-30", availableAt: "2025-08-15", totalRevenue: 95_000 },
      ], []),
      source("fundamental.totalRevenue"),
    );

    expect(points).toHaveLength(1);
    expect(points[0]?.value).toBe(95_000);
    expect(points[0]?.availableAt?.toISOString().slice(0, 10)).toBe("2025-08-15");
  });

  test("selects restatements by the changed field's own disclosure date", () => {
    const points = extractFundamentalSeries(
      financials([
        {
          date: "2025-06-28",
          fieldAvailability: {
            totalRevenue: "2025-08-01",
            netIncome: "2025-09-01",
          },
          totalRevenue: 94_036,
          netIncome: 20_000,
        },
        {
          date: "2025-06-30",
          fieldAvailability: {
            totalRevenue: "2025-08-15",
            netIncome: "2025-07-01",
          },
          totalRevenue: 95_000,
          netIncome: 20_000,
        },
      ], []),
      source("fundamental.totalRevenue"),
    );

    expect(points[0]?.value).toBe(95_000);
    expect(points[0]?.availableAt?.toISOString().slice(0, 10)).toBe("2025-08-15");
  });

  test("retains a restored value at its latest disclosure date", () => {
    const points = extractFundamentalSeries(
      financials([
        { date: "2025-06-28", availableAt: "2025-07-15", totalRevenue: 95_000 },
        { date: "2025-06-29", availableAt: "2025-06-15", totalRevenue: 96_000 },
        { date: "2025-06-30", availableAt: "2025-05-15", totalRevenue: 95_000 },
      ], []),
      source("fundamental.totalRevenue"),
    );

    expect(points[0]?.value).toBe(95_000);
    expect(points[0]?.availableAt?.toISOString().slice(0, 10)).toBe("2025-07-15");
  });

  test("keeps reported provenance when a derived period alias has the same value", () => {
    const points = extractFundamentalSeries(
      financials([
        { date: "2025-03-29", availableAt: "2025-05-02", totalRevenue: 10 },
        { date: "2025-06-28", availableAt: "2025-08-01", totalRevenue: 20 },
        { date: "2025-09-27", availableAt: "2025-10-31", totalRevenue: 30 },
        { date: "2025-12-27", availableAt: "2026-01-30", totalRevenue: 40 },
      ], [{
        date: "2025-12-31",
        availableAt: "2026-02-15",
        totalRevenue: 100,
      }]),
      source("fundamental.totalRevenue"),
    );

    expect(points.at(-1)).toMatchObject({
      value: 40,
      provenance: { quality: "reported" },
    });
  });

  test("builds TTM flow values from four discrete quarters", () => {
    const points = extractFundamentalSeries(
      financials(quarters, annual),
      source("fundamental.totalRevenue", "ttm"),
    );
    expect(points).toHaveLength(1);
    expect(points[0]?.value).toBe(100);
    expect(points[0]?.periodLabel).toBe("TTM ended 2024-12-31");
    expect(points[0]?.date.toISOString().slice(0, 10)).toBe("2025-02-15");
  });

  test("does not carry a newly derived quarter before its filing date", () => {
    const points = extractFundamentalSeries(financials(quarters, annual), source("fundamental.totalRevenue"));
    const series: ResolvedSeries = {
      id: "revenue",
      label: "Revenue",
      color: "#fff",
      unit: "currency",
      unitGroup: "currency-total",
      nativeFrequency: "quarterly",
      dataShape: "scalar",
      style: "step",
      transform: "raw",
      axis: "right",
      panelId: "main",
      interpolation: "step-after",
      points,
    };
    const rows = alignTimeSeries([series], {
      timeline: [new Date("2025-01-15T00:00:00Z"), new Date("2025-02-15T00:00:00Z")],
    });
    expect(rows[0]?.values.revenue?.value).toBe(30);
    expect(rows[0]?.values.revenue?.point.periodLabel).toBe("Quarter ended 2024-09-30");
    expect(rows[1]?.values.revenue?.value).toBe(40);
    expect(rows[1]?.values.revenue?.carried).toBe(false);
  });

  test("uses field availability without letting unrelated later row fields delay revenue", () => {
    const points = extractFundamentalSeries(
      financials([], [{
        date: "2024-12-31",
        availableAt: "2025-04-01",
        fieldAvailability: {
          totalRevenue: "2025-02-01",
          totalDebt: "2025-04-01",
        },
        totalRevenue: 100,
        totalDebt: 25,
      }]),
      source("fundamental.totalRevenue", "annual"),
    );

    expect(points[0]?.date.toISOString().slice(0, 10)).toBe("2025-02-01");
    expect(points[0]?.availableAt?.toISOString().slice(0, 10)).toBe("2025-02-01");
  });

  test("partial field maps cannot date unknown metrics or their derived dependencies", () => {
    const statement = { date: "2024-12-31", availableAt: "2025-04-01", grossProfit: 40, totalRevenue: 100 };
    for (const fieldAvailability of [{ grossProfit: "2025-02-01" }, {}, { grossProfit: "2025-02-01", totalRevenue: "invalid" }]) {
      for (const availableAt of [undefined, statement.availableAt]) {
        const snapshot = financials([], [{ ...statement, availableAt, fieldAvailability }]);
        for (const [field, value] of [["totalRevenue", 100], ["grossMargin", 40]] as const) {
          const definition = source(`fundamental.${field}`, "annual");
          const [point] = extractFundamentalSeries(snapshot, definition);
          expect(point?.value).toBe(value);
          expect(point?.availableAt).toBeUndefined();
          expect(point?.date.toISOString().slice(0, 10)).toBe(statement.date);
          expect(fundamentalSeriesUsesAvailabilityFallback(snapshot, definition)).toBe(true);
        }
      }
    }
    // Legacy rows with no per-field map still declare a date for the complete row.
    const [legacy] = extractFundamentalSeries(financials([], [statement]), source("fundamental.grossMargin", "annual"));
    expect(legacy?.value).toBe(40);
    expect(legacy?.availableAt?.toISOString().slice(0, 10)).toBe(statement.availableAt);
  });

  test("tracks only the EPS branch actually used by historical PE", () => {
    const points = extractFundamentalSeries(
      financials([], [{
        date: "2024-12-31",
        availableAt: "2025-04-01",
        fieldAvailability: {
          eps: "2025-02-01",
          netIncome: "2025-04-01",
          dilutedShares: "2025-04-01",
        },
        eps: 5,
        netIncome: 50,
        dilutedShares: 10,
      }], [{ date: new Date("2024-12-31T00:00:00Z"), close: 100 }]),
      source("valuation.trailingPE", "annual"),
    );

    expect(points[0]?.value).toBe(20);
    expect(points[0]?.date.toISOString().slice(0, 10)).toBe("2025-02-01");
  });

  test("a multiple names the period its earnings come from: the trailing quarters, or the fiscal year", () => {
    const quarterly = ["2024-03-31", "2024-06-30", "2024-09-30", "2024-12-31", "2025-03-31"]
      .map((date) => ({ date, availableAt: date, eps: 1 }));
    const annual = [{ date: "2024-06-30", availableAt: "2024-08-01", eps: 4 }];
    const history = [...quarterly.map(({ date }) => date), "2024-06-30"]
      .map((date) => ({ date: new Date(`${date}T00:00:00Z`), close: 100 }));
    const snapshot = financials(quarterly, annual, history);
    const names = (period: SecuritySeriesSource["period"]) => extractFundamentalSeries(snapshot, source("valuation.trailingPE", period))
      .map((point) => point.fiscalPeriod);
    expect(names("quarterly").at(-1)).toBe("TTM Q3 FY25");
    expect(names("annual")).toEqual(["FY2024"]);
  });

  test("deduplicates annual provider aliases before calculating valuation points", () => {
    const points = extractFundamentalSeries(
      financials([], [
        { date: "2024-12-28", availableAt: "2025-02-01", eps: 5 },
        { date: "2024-12-31", eps: 5 },
      ], [
        { date: new Date("2024-12-28T00:00:00Z"), close: 100 },
        { date: new Date("2024-12-31T00:00:00Z"), close: 101 },
      ]),
      source("valuation.trailingPE", "annual"),
    );

    expect(points).toHaveLength(1);
    expect(points[0]?.periodLabel).toBe("Year ended 2024-12-28");
    expect(points[0]?.value).toBe(20.2);
  });

  test("prices historical multiples when all of their inputs became public", () => {
    const statement: FinancialStatement = {
      date: "2024-12-31",
      availableAt: "2025-02-10",
      fieldAvailability: {
        eps: "2025-02-10",
        totalRevenue: "2025-02-10",
        ebitda: "2025-02-10",
        freeCashFlow: "2025-02-10",
        basicShares: "2025-02-10",
        totalDebt: "2025-02-10",
        cashAndCashEquivalents: "2025-02-10",
      },
      eps: 5,
      totalRevenue: 100,
      ebitda: 25,
      freeCashFlow: 20,
      basicShares: 10,
      totalDebt: 50,
      cashAndCashEquivalents: 20,
    };
    const snapshot = financials([], [statement], [
      { date: new Date("2024-12-31T00:00:00Z"), close: 100 },
      { date: new Date("2025-02-09T00:00:00Z"), close: 200 },
      // This close was not public yet at the midnight filing timestamp.
      { date: new Date("2025-02-10T16:00:00Z"), close: 300 },
    ]);
    const expected = new Map([
      ["valuation.trailingPE", 40],
      ["valuation.priceSales", 20],
      ["valuation.evSales", 20.3],
      ["valuation.evEbitda", 81.2],
      ["valuation.priceFcf", 100],
    ]);

    for (const [fieldId, value] of expected) {
      const [point] = extractFundamentalSeries(snapshot, source(fieldId, "annual"));
      expect(point?.value).toBeCloseTo(value, 10);
      expect(point?.date.toISOString()).toBe("2025-02-10T00:00:00.000Z");
    }
  });

  test("falls back to annual valuation inputs when no usable TTM denominator exists", () => {
    const quarterly = [
      ["2024-03-31", "2024-05-01"],
      ["2024-06-30", "2024-08-01"],
      ["2024-09-30", "2024-11-01"],
      ["2024-12-31", "2025-02-01"],
    ].map(([date, availableAt], index): FinancialStatement => ({
      date: date!,
      availableAt,
      totalRevenue: 100 + index,
      basicShares: 10,
    }));
    const snapshot: TickerFinancials = {
      ...financials(quarterly, [{
        date: "2024-12-31",
        availableAt: "2025-02-10",
        ebitda: 50,
        basicShares: 10,
        totalDebt: 50,
        cashAndCashEquivalents: 20,
      }], [{ date: new Date("2025-02-09T00:00:00Z"), close: 90 }]),
      quote: {
        symbol: "TEST",
        price: 100,
        currency: "USD",
        change: 0,
        changePercent: 0,
        lastUpdated: Date.parse("2025-03-01T16:00:00Z"),
      },
    };

    const points = extractFundamentalSeries(snapshot, source("valuation.evEbitda"));
    expect(points.at(-1)).toMatchObject({
      value: 20.6,
      periodLabel: "Current",
      provenance: { quality: "derived" },
    });
  });

  test("enterprise-value multiples require known debt and cash, while explicit zeros remain valid", () => {
    const statement: FinancialStatement = {
      date: "2024-12-31",
      availableAt: "2025-02-01",
      totalRevenue: 100,
      ebitda: 25,
      basicShares: 10,
      totalDebt: 0,
      cashAndCashEquivalents: 0,
    };
    const snapshot = (row: FinancialStatement): TickerFinancials => ({
      ...financials([], [row], [{ date: new Date("2025-01-31T00:00:00Z"), close: 100 }]),
      quote: { symbol: "TEST", price: 100, currency: "USD", change: 0, changePercent: 0,
        lastUpdated: Date.parse("2025-03-01T16:00:00Z") },
    });
    for (const [field, expected] of [["valuation.evSales", 10], ["valuation.evEbitda", 40]] as const) {
      const known = extractFundamentalSeries(snapshot(statement), source(field, "annual"));
      expect(known.map((point) => point.value)).toEqual([expected, expected]);
      for (const missing of ["totalDebt", "cashAndCashEquivalents"] as const) {
        expect(extractFundamentalSeries(snapshot({ ...statement, [missing]: undefined }), source(field, "annual"))).toEqual([]);
        expect(extractFundamentalSeries(snapshot({ ...statement, [missing]: Number.NaN }), source(field, "annual"))).toEqual([]);
      }
    }
    // Missing EV inputs must not disable a market-cap-based ratio.
    expect(extractFundamentalSeries(snapshot({ ...statement, totalDebt: undefined }), source("valuation.priceSales", "annual"))
      .map((point) => point.value)).toEqual([10, 10]);
  });

  test("tracks the selected share and cash alternatives for enterprise value", () => {
    const points = extractFundamentalSeries(
      financials([], [{
        date: "2024-12-31",
        availableAt: "2025-04-01",
        fieldAvailability: {
          totalRevenue: "2025-02-01",
          basicShares: "2025-02-10",
          totalDebt: "2025-02-20",
          cashCashEquivalentsAndShortTermInvestments: "2025-02-15",
          cashAndCashEquivalents: "2025-04-01",
          ordinarySharesNumber: "2025-04-01",
        },
        totalRevenue: 100,
        basicShares: 10,
        ordinarySharesNumber: 12,
        totalDebt: 50,
        cashCashEquivalentsAndShortTermInvestments: 20,
        cashAndCashEquivalents: 30,
      }], [{ date: new Date("2024-12-31T00:00:00Z"), close: 100 }]),
      source("valuation.evSales", "annual"),
    );

    expect(points[0]?.value).toBe(10.3);
    expect(points[0]?.date.toISOString().slice(0, 10)).toBe("2025-02-20");
  });
});

describe("AAPL's quarterly trailing multiples across fiscal year ends", () => {
  // AAPL as served: 10-Q quarters dated by their filings. No 10-K has stated
  // a quarter since 2021, so the fiscal Q4 rows carry no EPS, except
  // FY2025's, which another source reports without a publication date.
  const quarter = (date: string, eps: number, dilutedShares: number, filed: string): FinancialStatement => ({
    date, eps, dilutedShares, fieldAvailability: { eps: filed, dilutedShares: filed },
  });
  const quarterly: FinancialStatement[] = [
    quarter("2022-12-31", 1.88, 15_955_718_000, "2023-02-03"),
    quarter("2023-04-01", 1.52, 15_847_050_000, "2023-05-05"),
    quarter("2023-07-01", 1.26, 15_775_021_000, "2023-08-04"),
    { date: "2023-09-30", operatingCashFlow: 21_598_000_000, fieldAvailability: { operatingCashFlow: "2023-11-03" } },
    quarter("2023-12-30", 2.18, 15_576_641_000, "2024-02-02"),
    quarter("2024-03-30", 1.53, 15_464_709_000, "2024-05-03"),
    quarter("2024-06-29", 1.4, 15_348_175_000, "2024-08-02"),
    { date: "2024-09-28", operatingCashFlow: 26_811_000_000, fieldAvailability: { operatingCashFlow: "2024-11-01" } },
    quarter("2024-12-28", 2.4, 15_150_865_000, "2025-01-31"),
    quarter("2025-03-29", 1.65, 15_056_133_000, "2025-05-02"),
    quarter("2025-06-28", 1.57, 14_948_179_000, "2025-08-01"),
    { date: "2025-09-27", eps: 1.85, dilutedShares: 14_863_609_000, fieldAvailability: { operatingCashFlow: "2025-10-31" } },
    quarter("2025-12-27", 2.84, 14_810_356_000, "2026-01-30"),
    quarter("2026-03-28", 2.01, 14_725_873_000, "2026-05-01"),
    quarter("2026-06-27", 2.02, 14_714_676_000, "2026-07-31"),
  ];
  const annual = [
    quarter("2023-09-30", 6.13, 15_812_547_000, "2023-11-03"),
    quarter("2024-09-28", 6.08, 15_408_095_000, "2024-11-01"),
    quarter("2025-09-27", 7.46, 15_004_697_000, "2025-10-31"),
  ];
  const prices = Array.from({ length: 1_400 }, (_, day) => ({ date: new Date(Date.UTC(2022, 11, 1) + day * 86_400_000), close: 100 }));
  const day = (date: Date | undefined) => date?.toISOString().slice(0, 10);

  test("across a fourth quarter without EPS the trailing year is the year's EPS plus the quarters since, less the same quarters a year earlier", () => {
    const definition = source("valuation.trailingPE", "quarterly");
    const datedFourth = quarterly.map((row) => row.date === "2025-09-27"
      ? { ...row, fieldAvailability: { eps: "2025-10-30", dilutedShares: "2025-10-30" } } : row);
    const dated = financials(datedFourth, annual, prices);
    // AAPL's own trailing EPS: 6.43 to December 2023 is 6.13 + 2.18 - 1.88, known with the newest quarter's filing.
    // FY2025's fourth quarter is reported, so its four quarters sum to 7.47 beside the year's 7.46.
    expect(extractFundamentalSeries(dated, source("fundamental.eps", "ttm"))
      .map((point) => [day(point.observedAt), day(point.date), Number(point.value!.toFixed(2))])).toEqual([
      ["2023-09-30", "2023-11-03", 6.13], ["2023-12-30", "2024-02-02", 6.43], ["2024-03-30", "2024-05-03", 6.44],
      ["2024-06-29", "2024-08-02", 6.58], ["2024-09-28", "2024-11-01", 6.08], ["2024-12-28", "2025-01-31", 6.3],
      ["2025-03-29", "2025-05-02", 6.42], ["2025-06-28", "2025-08-01", 6.59], ["2025-09-27", "2025-10-30", 7.47],
      ["2025-12-27", "2026-01-30", 7.91], ["2026-03-28", "2026-05-01", 8.27], ["2026-06-27", "2026-07-31", 8.72],
    ]);
    expect(extractFundamentalSeries(dated, definition).filter((point) => point.periodLabel !== "Current").every((point) => point.value !== null))
      .toBe(true);
    expect(fundamentalSeriesUsesAvailabilityFallback(dated, definition)).toBe(false);
    // As served, FY2025's fourth quarter has no publication date, so the four
    // multiples it is in are placed at their period ends.
    expect(fundamentalSeriesUsesAvailabilityFallback(financials(quarterly, annual, prices), definition)).toBe(true);
  });
});

test("NVDA's split-restated EPS prices its P/E from the filing that first reported it", () => {
  // FY2023 and FY2024 EPS restated for the June 2024 10-for-1 split carry the
  // date of the 10-Q that evidenced it; the weekly closes are split-adjusted.
  const restated = (date: string, eps: number, originalValue: number, originalFiled: string): FinancialStatement => ({
    date, eps, fieldAvailability: { eps: "2024-08-28" },
    epsBasis: { status: "split-adjusted", source: "sec", originalValue, originalFiled, basisDate: "2024-06-30", factor: 10, evidence: [] },
  });
  const annual = [
    restated("2023-01-29", 0.174, 1.74, "2023-02-24"),
    restated("2024-01-28", 1.193, 11.93, "2024-02-21"),
    { date: "2025-01-26", eps: 2.94, fieldAvailability: { eps: "2025-02-26" } },
  ];
  const weeks = [["2023-02-20", 23.286], ["2024-02-19", 78.817], ["2024-08-26", 119.37], ["2025-02-24", 124.92]] as const;
  const snapshot = financials([], annual, weeks.map(([date, close]) => ({ date: new Date(`${date}T00:00:00Z`), close })));
  const points = extractFundamentalSeries(snapshot, source("valuation.trailingPE", "annual"));
  // Not 686x and 100x, both on 2024-08-28.
  expect(points.map((point) => [point.date.toISOString().slice(0, 10), Number(point.value!.toFixed(1))])).toEqual([
    ["2023-02-24", 133.8], ["2024-02-21", 66.1], ["2025-02-26", 42.5],
  ]);
});

describe("economic vintage extraction", () => {
  test("uses a vintage availability date while retaining the observation period", () => {
    const [point] = extractFredSeries([{
      date: "2024-01-01",
      value: "123.4",
      realtime_start: "2024-02-10",
    }]);
    expect(point?.observedAt.toISOString().slice(0, 10)).toBe("2024-01-01");
    expect(point?.availableAt?.toISOString().slice(0, 10)).toBe("2024-02-10");
    expect(point?.date.toISOString().slice(0, 10)).toBe("2024-02-10");
    expect(point?.value).toBe(123.4);
  });

  test("the day a served value became available dates the observation without moving it", () => {
    const [dated, undated] = extractFredSeries([
      { date: "2026-12-09", value: 5723.7547, availableOn: "2026-12-18" },
      { date: "2026-12-16", value: 5730.1, availableOn: null },
    ]);
    expect(dated?.date.toISOString().slice(0, 10)).toBe("2026-12-09");
    expect([dated?.availableOn, dated?.availableAt]).toEqual(["2026-12-18", undefined]);
    expect(undated?.availableOn).toBeUndefined();
    expect(hasAvailabilityDates([undated!])).toBe(false);
    expect(hasAvailabilityDates([undated!, dated!])).toBe(true);
  });

  test("figures print at the decimals their publisher writes, within what their size needs", () => {
    const decimals = (...values: number[]) => economicFigureDecimals(values.map((value) => ({ value })));
    // Billions written to four decimals read to the cent of a billion; a count has none.
    expect(decimals(5005.3582, 5723.7547)).toBe(2);
    expect(decimals(159_209, 159_150)).toBe(0);
    expect(decimals(337.196, 336.9)).toBe(3);
    expect(decimals(102.2902)).toBe(3);
    // A rate keeps the decimal it is published at, whatever a round figure among them looks like.
    expect(decimals(3.9, 4, 4.1)).toBe(1);
    expect(decimals(4.25, 4.3)).toBe(2);
    expect(decimals(5.7299, 5.7443)).toBe(4);
    // Averages and medians carried to a float's length were never rounded for publication.
    expect(decimals(13108.5580952381, 14507.9736363636)).toBe(2);
    expect(decimals(3.489596768, 2.8081575376)).toBe(2);
    expect(decimals(-0.51694312, 0.2243871)).toBe(3);
    expect(decimals()).toBe(0);
  });
});


test("financial chart TTM rejects missing quarters and inconsistent reporting currencies", () => {
  for (const rows of [
    ["2024-09-30", "2025-03-31", "2025-06-30", "2025-09-30"].map((date) => ({ date, totalRevenue: 100 })),
    ["2025-03-31", "2025-06-30", "2025-09-30", "2025-12-31"].map((date, index) => ({ date, totalRevenue: 100, currency: index === 0 ? "USD" : "TWD" })),
  ]) {
    expect(extractFundamentalSeries(financials(rows, []), source("fundamental.totalRevenue", "ttm"))).toEqual([]);
  }
});

test("derived Q4 and TTM dates require every flow input while retaining dated balance snapshots", () => {
  const quarters: FinancialStatement[] = [
    { date: "2024-03-31", totalRevenue: 20, availableAt: "2024-05-01" },
    { date: "2024-06-30", totalRevenue: 20 },
    { date: "2024-09-30", totalRevenue: 20, availableAt: "2024-11-01" },
  ];
  const annual: FinancialStatement = {
    date: "2024-12-31", totalRevenue: 100, totalAssets: 200, availableAt: "2025-02-01",
  };
  const q4 = deriveQuarterlyStatements(quarters, [annual]).at(-1)!;
  expect(q4).toMatchObject({ totalRevenue: 40, totalAssets: 200, fieldAvailability: { totalAssets: "2025-02-01" } });
  expect(q4.availableAt).toBeUndefined();
  expect(q4.fieldAvailability?.totalRevenue).toBeUndefined();
  const snapshot = financials(quarters, [annual]);
  for (const [metric, value, availableAt] of [["totalRevenue", 100, undefined], ["totalAssets", 200, "2025-02-01"]] as const) {
    const [point] = extractFundamentalSeries(snapshot, source(`fundamental.${metric}`, "ttm"));
    expect(point?.value).toBe(value);
    expect(point?.availableAt?.toISOString().slice(0, 10)).toBe(availableAt);
  }
  const known = financials(quarters.map((row, index) => index === 1 ? { ...row, availableAt: "2025-04-01" } : row), [annual]);
  const [complete] = extractFundamentalSeries(known, source("fundamental.totalRevenue", "ttm"));
  expect(complete?.value).toBe(100);
  expect(complete?.availableAt?.toISOString().slice(0, 10)).toBe("2025-04-01");
});

test("uses operatingRevenue when totalRevenue is absent on non-US quarterly and half-year statements while honoring gaps", () => {
  // Non-US quarterly reporter (March FY end) whose upstream statements carry operatingRevenue without totalRevenue.
  const jpxAnnual: FinancialStatement[] = [
    { date: "2025-03-31", currency: "JPY", operatingRevenue: 48_036_704_000_000, grossProfit: 9_600_000_000_000, operatingIncome: 4_795_000_000_000 },
    { date: "2026-03-31", currency: "JPY", operatingRevenue: 50_684_952_000_000, grossProfit: 8_463_740_000_000, operatingIncome: 3_766_216_000_000 },
  ];
  const jpxQuarterly: FinancialStatement[] = [
    { date: "2025-12-31", currency: "JPY", operatingRevenue: 13_460_000_000_000, grossProfit: 2_390_000_000_000, operatingIncome: 1_190_000_000_000 },
    { date: "2026-03-31", currency: "JPY", operatingRevenue: 12_597_347_000_000, grossProfit: 1_910_000_000_000, operatingIncome: 569_000_000_000 },
    { date: "2026-06-30", currency: "JPY", operatingRevenue: 13_525_400_000_000, grossProfit: 2_440_000_000_000, operatingIncome: 1_060_000_000_000 },
    {
      date: "2026-09-30",
      currency: "JPY",
      operatingRevenue: 13_437_063_000_000,
      grossProfit: 2_232_249_000_000,
      operatingIncome: 1_127_651_000_000,
      fieldAvailability: { operatingRevenue: "2026-11-05", grossProfit: "2026-11-05" },
    },
  ];
  const jpx = financials(jpxQuarterly, jpxAnnual);
  const qRevenue = extractFundamentalSeries(jpx, source("fundamental.totalRevenue", "quarterly"));
  expect(qRevenue.at(-1)).toMatchObject({
    value: 13_437_063_000_000,
    fiscalPeriod: "Q2 FY27",
    availableAt: new Date("2026-11-05"),
  });
  const aRevenue = extractFundamentalSeries(jpx, source("fundamental.totalRevenue", "annual"));
  expect(aRevenue.map((point) => [point.fiscalPeriod, point.value])).toEqual([
    ["FY2025", 48_036_704_000_000],
    ["FY2026", 50_684_952_000_000],
  ]);
  const ttmRevenue = extractFundamentalSeries(jpx, source("fundamental.totalRevenue", "ttm"));
  expect(ttmRevenue.at(-1)?.value).toBe(53_019_810_000_000);
  const grossMargin = extractFundamentalSeries(jpx, source("fundamental.grossMargin", "quarterly"));
  expect(grossMargin.at(-1)?.value).toBeCloseTo((2_232_249_000_000 / 13_437_063_000_000) * 100, 6);

  // Half-year reporter: quarterly rows hold only balance-sheet lines (or filled 6-month halves) while annual rows carry operatingRevenue.
  const halfYearly = financials(
    [
      { date: "2025-06-30", currency: "EUR", shareIssued: 500_000_000 },
      {
        date: "2026-06-30",
        currency: "EUR",
        operatingRevenue: 40_000_000_000,
        filledFrom: {
          source: "results",
          fields: ["totalRevenue"],
          periodMonths: 6,
          documents: [{ source: "hkex", kind: "interim_results", title: "H1", url: "https://example.com", publishedAt: "2026-08-01T00:00:00Z" }],
          lines: {},
        },
      },
    ],
    [
      { date: "2024-12-31", currency: "EUR", operatingRevenue: 84_682_000_000 },
      { date: "2025-12-31", currency: "EUR", operatingRevenue: 80_807_000_000 },
    ],
  );
  expect(extractFundamentalSeries(halfYearly, source("fundamental.totalRevenue", "quarterly"))).toEqual([]);
  expect(unreportedStatementPeriod(halfYearly, source("fundamental.totalRevenue", "quarterly"))).toBe("quarterly");
  expect(extractFundamentalSeries(halfYearly, source("fundamental.totalRevenue", "annual")).map((point) => point.value)).toEqual([
    84_682_000_000,
    80_807_000_000,
  ]);

  // Existing totalRevenue always takes precedence (including zero), and gaps / omitted / pending statements never substitute operatingRevenue.
  const guarded = financials(
    [
      { date: "2025-03-31", currency: "USD", totalRevenue: 68_274_000_000, operatingRevenue: 71_020_000_000 },
      { date: "2025-06-30", currency: "USD", totalRevenue: 0, operatingRevenue: 500 },
      { date: "2025-09-30", currency: "USD", operatingRevenue: 1_000, unavailableFields: ["totalRevenue"] },
      {
        date: "2025-12-31",
        currency: "USD",
        operatingRevenue: 1_200,
        filledFrom: {
          source: "results",
          fields: ["netIncome"],
          omitted: ["totalRevenue"],
          documents: [{ source: "jpx", kind: "quarterly_results", title: "Q4", url: "https://example.com", publishedAt: "2026-02-01T00:00:00Z" }],
          lines: {},
        },
      },
    ],
    [],
  );
  expect(extractFundamentalSeries(guarded, source("fundamental.totalRevenue", "quarterly")).map((point) => point.value)).toEqual([
    68_274_000_000,
    0,
    null,
    null,
  ]);
  const pending: TickerFinancials = {
    ...financials([{ date: "2026-03-31", currency: "USD", operatingRevenue: 900 }], []),
    filedStatementsPending: true,
  };
  expect(extractFundamentalSeries(pending, source("fundamental.totalRevenue", "quarterly"))).toEqual([]);
});
