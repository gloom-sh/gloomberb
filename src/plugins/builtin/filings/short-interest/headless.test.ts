import { expect, test } from "bun:test";
import { deriveHeadlessFreshness } from "../../../../cli/pane-functions/freshness";
import type { HeadlessPaneContext, HeadlessPaneOptionValues } from "../../../../types/headless";
import { createShortInterestHeadless } from "./headless";

const settlements = ["2026-10-30", "2025-12-15", "2026-11-13", "2026-10-15", "2024-11-29"];
const definition = createShortInterestHeadless({ loadRecords: async () => settlements.map((day) => ({
  settlementDate: new Date(day), sharesShort: 100, shortRatio: null, averageDailyVolume: null, shortPercentFloat: null,
})) });
const now = Date.parse("2026-11-28T15:20:00Z");

async function report(options: HeadlessPaneOptionValues) {
  const result = await definition.load({ rawArgument: "HCI", argument: "HCI", symbols: ["HCI"], options }, {} as HeadlessPaneContext);
  const freshness = deriveHeadlessFreshness(definition, result, now);
  return { days: result.rows.map((row) => row.settlementDate), result, freshness };
}

test("SI picks the latest published settlements before display ordering and dates that selection", async () => {
  const expected = ["2026-10-30", "2026-11-13"];
  for (const order of ["oldest", "newest", "original"]) {
    const { days, freshness } = await report({ order, tail: 2 });
    expect(days).toEqual(order === "newest" ? [...expected].reverse() : expected);
    expect(freshness).toMatchObject({ asOf: "2026-11-13", publishedAt: "2026-11-24" });
    expect(freshness.schedule).toContain("next settlement Mon 30 Nov");
  }
  const { days, freshness } = await report({ asOf: "2026-11-15", order: "original", tail: 2 });
  expect(days).toEqual(["2026-10-30", "2026-10-15"]);
  expect(freshness).toMatchObject({ asOf: "2026-10-30", publishedAt: "2026-11-10" });
});

test("SI historical limits date the rows shown and don't invent missing publication dates", async () => {
  const full = await report({ order: "oldest" });
  expect(full.days).toEqual([...settlements].sort());
  expect(full.result.rows[0]?.publishedDate).toBeNull();
  const limited = await report({ order: "oldest", limit: 2 });
  expect(limited.days).toEqual(["2024-11-29", "2025-12-15"]);
  expect(limited.freshness).toMatchObject({ asOf: "2025-12-15", publishedAt: "2025-12-24" });
  expect(limited.freshness.schedule).not.toContain("next settlement");
  const unknown = await report({ order: "oldest", limit: 1 });
  expect(unknown.freshness.publishedAt).toBeUndefined();
  expect((await report({ asOf: "2025-12-23" })).days).toEqual([]);
});
