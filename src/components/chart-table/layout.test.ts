import { expect, test } from "bun:test";
import { statCellLine } from "../ui/stat-grid";
import { chartTableLayout } from "./layout";

// An empty table still draws its header and a line saying why, a blank row either side; no table draws nothing.
test("an empty table keeps room for its message under the chart, and a chart with no table takes the whole body", () => {
  const chartOnly = chartTableLayout({ width: 100, height: 20, tableRows: 0, tableChromeRows: 0, chart: {} });
  expect(chartOnly).toMatchObject({ mode: "full", chartRows: 20 });

  const overEmptyTable = chartTableLayout({ width: 100, height: 20, tableRows: 0, tableChromeRows: 1, chart: {} });
  expect(overEmptyTable).toMatchObject({ mode: "full", chartRows: 16 });
  // The header, the blank row, the message and the blank row under it.
  expect(20 - overEmptyTable.chartRows).toBe(1 + 3);
});

// A stat cell's figure shows whole or not at all, at any width and on either renderer: a 720px capture at 2x drew
// `In CCASS 82.79% 16` for 16.48B shares.
test("a stat cell never cuts a figure short: its value stays whole and its detail shows whole, at a word, or not at all", () => {
  const cell = { label: "In CCASS", value: "82.79%", detail: "16.48B sh" };
  for (const nativePaneChrome of [false, true]) {
    for (let width = 8; width <= 40; width++) {
      const { value, detail } = statCellLine(cell, width, { labels: 13, widestValue: 6, nativePaneChrome });
      expect(value).toBe("82.79%");
      expect(["", "16.48B sh", "16.48B…"]).toContain(detail);
    }
  }
  // The shorter form a pane offers shows where the whole one does not fit; none at all where neither does.
  const shares = { ...cell, detailVariants: ["16.48B"] };
  expect(statCellLine(shares, 30, { labels: 13, widestValue: 6 }).detail).toBe("16.48B");
  expect(statCellLine(shares, 21, { labels: 13, widestValue: 6 }).detail).toBe("");
  expect(statCellLine(shares, 21, { labels: 13, widestValue: 6, nativePaneChrome: true }).detail).toBe("");
  // The desktop counts its room in its characters, narrower than its cells: CCASS's Top 10 keeps its Top 5 at 1280px.
  expect(statCellLine({ label: "Top 10", value: "74.96%", detail: "Top 5 66.81%" }, 30, { labels: 13, widestValue: 6, nativePaneChrome: true }).detail)
    .toBe("Top 5 66.81%");

  // A value wider than the label column leaves takes room from the label, which is cut, not the figure.
  const wide = statCellLine({ label: "Enterprise value", value: "12.34B HKD" }, 14, { labels: 16, widestValue: 10 });
  expect(wide).toMatchObject({ value: "12.34B HKD", labelYields: true, labelWidth: 4 });
  expect(statCellLine({ label: "Enterprise value", value: "12.34B HKD" }, 14, { labels: 16, widestValue: 10, nativePaneChrome: true }))
    .toMatchObject({ value: "12.34B HKD", labelYields: true });
});
