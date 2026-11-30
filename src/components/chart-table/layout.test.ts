import { expect, test } from "bun:test";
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
