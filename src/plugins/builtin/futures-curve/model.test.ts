import { expect, test } from "bun:test";
import { curvePrice, curveRootForTicker, curveSettleBehind, normalizeCurveRoot } from "./model";

test("routes curve-only contracts without making a bare security ticker a future", () => {
  const roots = ["NES", "NNQ", "MBT"];
  expect(roots.map((root) => normalizeCurveRoot(` ${root.toLowerCase()}=f `))).toEqual(roots);
  expect(roots.map((root) => curveRootForTicker(`${root}=F`))).toEqual(roots);
  expect(roots.map(curveRootForTicker)).toEqual([null, null, null]);
  expect(curveRootForTicker("BTC-USD")).toBe("BTC");
  expect([curvePrice(7198.5, "NES"), curvePrice(26094.5, "NNQ"), curvePrice(60340, "MBT")]).toEqual([
    "7198.50",
    "26094.50",
    "60340.00",
  ]);
});

test("a Treasury future's price written to four or five decimals reads on its eighth-of-a-32nd tick; one off the grid keeps decimals", () => {
  // ZT's settle 102.15234 is 102-04⅞, its last 101.87891 is 101-28⅛, and the move between them (-0.27343) is -0-08¾.
  expect([curvePrice(102.15234, "ZT"), curvePrice(101.87891, "ZT"), curvePrice(-0.27343, "ZT"), curvePrice(102.0117, "ZT")])
    .toEqual(["102-04⅞", "101-28⅛", "-0-08¾", "102-00⅜"]);
  // Exact ticks as before, a hair either side of nothing unsigned, and an adjusted generic 0.0004 off a tick stays off it.
  expect([curvePrice(104.484375, "ZN"), curvePrice(-0.000004, "ZT"), curvePrice(104.4801, "ZN")]).toEqual(["104-15½", "0-00", "104-15.36"]);
});

test("a Change dates the settlement it runs from when sessions since are missing, but not across a weekend or holiday", () => {
  const curve = (settlementDate: string, asOf: string) => ({ root: "SOL", source: "gloom" as const, settlementDate,
    contracts: [{ asOf }, { asOf: "2026-11-20T15:00:00.000Z" }] });
  // Tue 1 Dec's session against Wed 25 Nov's settle: 27 and 30 Nov settled since (26 Nov is a CME holiday).
  expect(curveSettleBehind(curve("2026-11-25", "2026-12-01T20:07:00.000Z"))).toBe("2026-11-25");
  expect(curveSettleBehind(curve("2026-11-30", "2026-12-01T20:07:00.000Z"))).toBeNull();
  // Fri 27 Nov's session follows the Thanksgiving holiday; Monday's opens Sunday 18:00 New York, after Friday's settle.
  expect(curveSettleBehind(curve("2026-11-25", "2026-11-27T15:00:00.000Z"))).toBeNull();
  expect(curveSettleBehind(curve("2026-11-27", "2026-11-29T23:30:00.000Z"))).toBeNull();
  expect(curveSettleBehind(curve("2026-11-25", "2026-11-29T23:30:00.000Z"))).toBe("2026-11-25");
});
