import { describe, expect, test } from "bun:test";
import type { CompositeAxisDomain } from "../../../../components/chart/composite/types";
import {
  exchangeAxisValue,
  exchangeChartSeries,
  exchangeChartValue,
  exchangeRowDate,
  jpxDisclosedTotals,
  type ExchangeReportRow,
  type ExchangeReportVenue,
} from "./exchange-chart";

const PALETTE = { warning: "#warning", text: "#text" };
const row = (day: string, fields: Record<string, number | string | null>): ExchangeReportRow => ({ day, sourceUrl: `https://example.test/${day}`, ...fields });
/** Rows as the service lists them: newest first. */
const daily = (fields: (index: number) => Record<string, number | string | null>, count = 4) =>
  Array.from({ length: count }, (_, index) => row(`2026-11-${String(20 - index).padStart(2, "0")}`, fields(index)));
const plotted = (venue: ExchangeReportVenue, rows: ExchangeReportRow[]) => exchangeChartSeries(venue, rows, PALETTE)
  .map((series) => ({ label: series.label, style: series.style, axis: series.axis, color: series.color, values: series.points.map((point) => point.value) }));

/** One seller's disclosure: disclosed on `day`, position counted on `calculated`. */
const disclosure = (day: string, calculated: string, seller: string, percent: number, prior: [string, number] | null = null, extra: Record<string, number | string | null> = {}) =>
  row(day, { calculated, line: 10, seller, contractor: null, fund: null, shares: Math.round(percent * 1e6), percent, priorDate: prior?.[0] ?? null, priorPercent: prior?.[1] ?? null, ...extra });

describe("exchange short position charts", () => {
  test("each venue plots its position column, oldest first, named as the table names it", () => {
    expect(plotted("HKEX", daily((index) => ({ shares: 100 + index, valueHkd: 5_000 })))).toEqual([
      { label: "Reportable shares", style: "line", axis: "right", color: "#warning", values: [103, 102, 101, 100] },
    ]);
    expect(plotted("SSE", daily((index) => ({ outstanding: 200 + index, sold: 9 })))).toMatchObject([{ label: "Outstanding on loan", values: [203, 202, 201, 200] }]);
    expect(plotted("KOSDAQ", daily((index) => ({ netShort: 300 + index, percent: 0.1, valueKrw: 1, listedShares: 9 })))).toMatchObject([{ label: "Net short shares", values: [303, 302, 301, 300] }]);
    // SGX reports each day's sales, not a balance: columns, as a day's volume reads.
    expect(plotted("SGX", daily((index) => ({ shortVolume: 400 + index, shortValue: 1, currency: "SGD", security: "DBS" })))).toMatchObject([
      { label: "Shares sold short", style: "columns", values: [403, 402, 401, 400] },
    ]);
  });

  test("Taiwan's two balances share an axis until one is under a tenth of the other", () => {
    const near = plotted("TWSE", daily((index) => ({ marginBalance: 4_000 + index, sblBalance: 9_000 - index, marginSold: 1, sblSold: 1 })));
    expect(near.map(({ label, axis, color }) => ({ label, axis, color }))).toEqual([
      { label: "Margin short balance", axis: "right", color: "#warning" },
      { label: "SBL short balance", axis: "right", color: "#text" },
    ]);
    const apart = plotted("TPEX", daily((index) => ({ marginBalance: 600 + index, sblBalance: 80_000 - index, marginSold: 1, sblSold: 1 })));
    expect(apart.map(({ label, axis }) => ({ label, axis }))).toEqual([
      { label: "Margin short balance", axis: "left" },
      { label: "SBL short balance", axis: "right" },
    ]);
  });

  test("two points are not a trend, and a row without a figure leaves a gap", () => {
    expect(plotted("HKEX", daily(() => ({ shares: 5 }), 2))).toEqual([]);
    expect(plotted("HKEX", daily((index) => ({ shares: index === 1 ? null : 5 }), 3))).toEqual([]);
    expect(plotted("HKEX", daily((index) => ({ shares: index === 1 ? null : 5 }), 4))[0]?.values).toEqual([5, 5, null, 5]);
    expect(plotted("JPX", [disclosure("2026-11-04", "2026-11-02", "A", 1), disclosure("2026-11-05", "2026-11-03", "A", 1.1)])).toEqual([]);
  });

  test("JPX adds up each seller's latest disclosed position by position date", () => {
    const rows = [
      // Newest disclosures first, as the table lists them.
      disclosure("2026-11-12", "2026-11-10", "C", 0.8, ["2026-11-06", 0.7], { fund: "Fund II" }),
      disclosure("2026-11-11", "2026-11-09", "B", 0.33, ["2026-11-05", 0.9]),
      disclosure("2026-11-10", "2026-11-06", "C", 0.7, null, { fund: "Fund II" }),
      disclosure("2026-11-10", "2026-11-06", "C", 0.6, ["2026-10-20", 0.45]),
      disclosure("2026-11-09", "2026-11-05", "A", 2.5, ["2026-11-04", 2.2]),
      disclosure("2026-11-06", "2026-11-04", "A", 2.2, ["2026-10-01", 2]),
    ];
    expect(jpxDisclosedTotals(rows)).toEqual([
      // B is counted from its report before the first row here: 0.9 since 5 Nov, nothing known earlier.
      { day: "2026-11-04", percent: 2.2 },
      { day: "2026-11-05", percent: 3.4 },
      // C crosses 0.5% (its earlier 0.45% was never published) and reports a second fund apart.
      { day: "2026-11-06", percent: 4.7 },
      // B's last report is under 0.5%: it stops counting instead of carrying 0.33% forward.
      { day: "2026-11-09", percent: 3.8 },
      { day: "2026-11-10", percent: 3.9 },
    ]);
  });

  test("a later JPX disclosure of the same position date replaces the earlier one", () => {
    const rows = [
      disclosure("2026-11-12", "2026-11-06", "A", 1.4, ["2026-11-05", 1]),
      disclosure("2026-11-10", "2026-11-09", "A", 1.6, ["2026-11-06", 1.5]),
      disclosure("2026-11-09", "2026-11-06", "A", 1.5, ["2026-11-05", 1]),
      disclosure("2026-11-06", "2026-11-05", "A", 1, null),
    ];
    expect(jpxDisclosedTotals(rows)).toEqual([
      { day: "2026-11-05", percent: 1 },
      { day: "2026-11-06", percent: 1.4 },
      { day: "2026-11-09", percent: 1.6 },
    ]);
    const [series] = exchangeChartSeries("JPX", rows, PALETTE);
    expect({ label: series?.label, values: series?.points.map((point) => point.value) }).toEqual({ label: "Disclosed % outstanding", values: [1, 1.4, 1.6] });
    // A disclosure sits on the chart at the day its position was counted, not the day it was published.
    expect(exchangeRowDate("JPX", rows[0]!)?.toISOString()).toBe("2026-11-06T00:00:00.000Z");
    expect(exchangeRowDate("HKEX", rows[0]!)?.toISOString()).toBe("2026-11-12T00:00:00.000Z");
  });

  test("values read in the table's unit, and the cursor's tag stays in the axis's unit", () => {
    const shares = { min: 0, max: 5_400_000, unitGroup: "shares" } as CompositeAxisDomain;
    const percent = { min: 12, max: 13.6, unitGroup: "percent" } as CompositeAxisDomain;
    expect([exchangeChartValue(112_122_094, { unitGroup: "shares" }), exchangeChartValue(12.187, { unitGroup: "percent" })]).toEqual(["112.12M", "12.19%"]);
    expect([exchangeAxisValue(2_000_000, shares), exchangeAxisValue(0, shares), exchangeAxisValue.tag!(478_000, shares)]).toEqual(["2.0M", "0", "0.48M"]);
    expect([exchangeAxisValue(12.5, percent), exchangeAxisValue.tag!(12.187, percent)]).toEqual(["12.5%", "12.19%"]);
  });
});
