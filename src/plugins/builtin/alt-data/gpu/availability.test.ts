import { expect, test } from "bun:test";
import { studyAvailability } from "./availability";
import type { GpuBoardRow, GpuTerm } from "../../../../api-client/gpu";
import { gpuIndexLine } from "./price-index";
import { gpuTermSheet } from "./terms";

test("availability studies count unique observed hours and score without seeing the target", () => {
  const point = (day: number, availability: string | null, minute = 5) => ({
    availability, pricePerGpuHr: 1.5, observedAt: new Date(Date.UTC(2026, 11, day, 9, minute)).toISOString(),
  });
  const result = studyAvailability([
    point(4, "unavailable"), point(4, "available", 1), point(1, "available"), point(2, "available"), point(3, "available"),
    point(5, "unavailable"), point(6, null), point(7, "pooled: Low"), { ...point(8, "available"), provenance: "archive" },
  ]);
  expect(result.checks).toBe(5);
  expect(result.trials).toBe(1);
  expect(result.brier).toBe(1);
  expect(result.rows[0]?.weekends).toBe(0);
  expect(result.rows[0]?.weekdays).toBe(75);
  expect(studyAvailability([point(1, null)]).available).toBeNull();
});

const quote = (provider: string, basis: GpuBoardRow["basis"], pricePerGpuHr: number, term?: GpuTerm) => ({
  id: `${provider}:${basis}:${term ?? ""}`, source: provider, skuKey: `${provider}:${basis}:${term ?? ""}`, provider, providerClass: "neocloud",
  gpuModel: "H100", formFactor: "SXM", memoryGb: 80, basis, pricePerGpuHr, ...(term ? { term } : {}),
}) as GpuBoardRow;

test("a commitment discount is a provider's own, and one provider is no middle", () => {
  const sheet = gpuTermSheet([
    quote("Dear", "list", 10), quote("Dear", "reserved", 8, "1y"), quote("Dear", "reserved", 5, "3y"),
    quote("Cheap", "list", 2), quote("Cheap", "reserved", 1.2, "1y"),
    // A rate without an on-demand price beside it has nothing to be a discount to.
    quote("Alone", "reserved", 1, "1y"),
  ], "H100");
  expect(sheet.terms).toEqual(["1y", "3y"]);
  expect(sheet.typical).toEqual({ "1y": expect.closeTo(-30, 6) });
  expect(sheet.rows.map((row) => [row.provider, row.deepest && Math.round(row.deepest)])).toEqual([["Alone", null], ["Cheap", -40], ["Dear", -50]]);
});

test("the index line moves by the level, not by who is quoted, and keeps the prices already published", () => {
  const day = (date: string, level: number, pricePerGpuHr: number | null) => ({ seriesId: "h100:sxm:on-demand", date, level, pricePerGpuHr, providers: 3, reconstructed: true, calculatedAt: date });
  const points = [day("2026-12-03", 110, 3), day("2026-12-01", 100, 4), day("2026-12-02", 100, 3.2)];
  expect(gpuIndexLine({ pricePerGpuHr: 3, level: 110 }, points).map((point) => point.value)).toEqual([300 / 110, 300 / 110, 3].map((value) => expect.closeTo(value, 9)));
  expect(gpuIndexLine({ pricePerGpuHr: null, level: 110 }, points).map((point) => point.value)).toEqual([100, 100, 110]);
  // A cheap provider joined on the last day: the average fell, the published days did not move.
  const fixed = points.map((point) => ({ ...point, indexPricePerGpuHr: point.level * 0.04 }));
  expect(gpuIndexLine({ pricePerGpuHr: 3, indexPricePerGpuHr: 4.4, level: 110 }, fixed).map((point) => point.value)).toEqual([4, 4, 4.4].map((value) => expect.closeTo(value, 9)));
});
