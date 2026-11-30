import { expect, test } from "bun:test";
import { curvePrice, curveRootForTicker, normalizeCurveRoot } from "./model";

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
