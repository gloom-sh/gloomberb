import { expect, test } from "bun:test";
import type { FinancialStatement, PricePoint } from "../../../../types/financials";
import { createTestFinancials, createTestQuote } from "../../../../test-support/data-provider";
import { trailingEpsSteps, withFiledTrailingEps } from "../../../../time-series/filed-trailing-eps";
import { projectPeBand } from "./model";

// Gloom Cloud estimates EPS from net income to common over the average share count where none was reported (SAP on XETRA).
test("PEB marks what rests on an estimated EPS, and the headline trailing EPS stays the reported one", () => {
  const now = Date.parse("2026-12-01T12:00:00Z");
  const estimate = { perShareDerived: { fields: ["eps" as const, "basicEps" as const, "basicShares" as const] } };
  const year = (date: string, eps: number, availableAt: string, estimated: boolean): FinancialStatement => ({
    date, currency: "EUR", netIncomeCommonStockholders: eps * 1.167e9, eps, basicEps: eps, availableAt, ...(estimated ? estimate : {}),
  });
  const weeks: PricePoint[] = [];
  for (let time = Date.parse("2024-01-01T00:00:00Z"); time <= now - 86_400_000; time += 7 * 86_400_000) weeks.push({ date: new Date(time), close: 200 });
  const financials = (latestEstimated: boolean) => createTestFinancials({
    quote: createTestQuote({ symbol: "SAP", currency: "EUR", price: 200, listingExchangeName: "XETRA", lastUpdated: now }),
    fundamentals: { eps: 6.81, trailingPE: 200 / 6.81, epsCurrency: "EUR" },
    annualStatements: [
      year("2023-12-31", 5.23, "2024-02-20", false),
      year("2024-12-31", 2.68, "2025-02-20", true),
      year("2025-12-31", 6.14, "2026-02-20", latestEstimated),
    ],
    priceHistory: weeks,
  });

  // Each trailing figure says whether it is an estimate.
  expect(trailingEpsSteps(financials(true)).map(({ periodEnd, estimated }) => [periodEnd, estimated])).toEqual([
    ["2023-12-31", false], ["2024-12-31", true], ["2025-12-31", true],
  ]);
  const band = (latestEstimated: boolean) => projectPeBand(financials(latestEstimated), weeks, { symbol: "SAP", exchange: "XETRA", lookbackYears: 10, now });
  const estimated = band(true);
  expect(estimated.rows.map(({ periodEnd, estimated: rowEstimated }) => [periodEnd, rowEstimated])).toEqual([
    ["2025-12-31", true], ["2024-12-31", true], ["2023-12-31", false],
  ]);
  expect(estimated.current).toMatchObject({ eps: 6.14, step: { periodEnd: "2025-12-31", estimated: true } });
  expect(estimated.estimated).toEqual({ current: true, range: true, any: true });
  // A reported latest year: today's P/E is reported, the range still ranks weeks priced on the estimated year.
  expect(band(false).estimated).toEqual({ current: false, range: true, any: true });

  // The headline trailing EPS and P/E never take an estimate: Gloom Cloud's trailing figure stands, as it does with none.
  expect(withFiledTrailingEps(financials(true), now).fundamentals).toMatchObject({ eps: 6.81, trailingEpsSource: "served" });
  expect(withFiledTrailingEps(financials(false), now).fundamentals).toMatchObject({ eps: 6.14, trailingEpsSource: "filed-quarters" });
});
