import { expect, test } from "bun:test";
import { fitShareBars, type ShareBarRow } from "./model";

const bar = (key: string, count: number, share: number): ShareBarRow => ({ key, label: key, count, share, ratio: count / 40, delta: null });
const rows = [bar("a", 40, 0.4), bar("b", 30, 0.3), bar("c", 20, 0.2), bar("d", 6, 0.06), bar("e", 4, 0.04)];
const rest = (hidden: number) => `${hidden} more`;

test("bars that fit their box are kept as they are", () => {
  expect(fitShareBars(rows, 5, rest)).toEqual(rows);
  expect(fitShareBars(rows, 9, rest)).toEqual(rows);
});

test("bars past the box end in one rest row that sums what it leaves out, and the bars scale to the tallest shown", () => {
  const fitted = fitShareBars(rows, 3, rest);
  expect(fitted.map((row) => row.key)).toEqual(["a", "b", "rest"]);
  const last = fitted[2]!;
  expect(last).toMatchObject({ label: "3 more", count: 30, delta: null });
  expect(last.share).toBeCloseTo(0.3, 10);
  expect(fitted.map((row) => row.ratio)).toEqual([1, 0.75, 0.75]);

  // The rest outgrows every bar kept: it is the one drawn full.
  const tight = fitShareBars(rows, 2, rest);
  expect(tight.map((row) => [row.key, row.count])).toEqual([["a", 40], ["rest", 60]]);
  expect(tight.map((row) => row.ratio)).toEqual([40 / 60, 1]);
  expect(tight.reduce((sum, row) => sum + row.count, 0)).toBe(100);
});
