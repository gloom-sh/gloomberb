import { expect, test } from "bun:test";
import { adjacentPaneView, paneViewKeyOwners, type ViewKeyClaim } from "./view-navigation";

test("nested tabs keep precedence over segmented controls, independently of mount order", () => {
  const claims = new Map<string, ViewKeyClaim>([
    ["market", { kind: "selector", depth: 2, rank: 1 }],
    ["results", { kind: "view", depth: 2, rank: 2 }],
    ["maturity", { kind: "tabs", depth: 2, rank: 3 }],
    ["section", { kind: "tabs", depth: 1, rank: 4 }],
  ]);
  expect(paneViewKeyOwners(claims, true)).toEqual(["section", "maturity"]);
  claims.delete("maturity");
  expect(paneViewKeyOwners(claims, true)).toEqual(["section", "results"]);
  claims.delete("section");
  expect(paneViewKeyOwners(claims, false)).toEqual(["results"]);
});

test("view navigation wraps and skips disabled options in either direction", () => {
  const options = [{ value: "table" }, { value: "history", disabled: true }, { value: "chart" }];
  expect(adjacentPaneView(options, "chart", 1)).toBe("table");
  expect(adjacentPaneView(options, "chart", -1)).toBe("table");
  expect(adjacentPaneView(options, "table", 1)).toBe("chart");
  expect(adjacentPaneView(options, null, -1)).toBe("chart");
  expect(adjacentPaneView(options.slice(0, 2), "table", 1)).toBeUndefined();
});
