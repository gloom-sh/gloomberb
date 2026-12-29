import { expect, test } from "bun:test";
import { unfittedTableColumns } from "../../../../components/ui/table-layout";
import { beatMissSeries } from "../../shared/beat-miss-chart";
import { quarterColumns } from "./earnings-columns";
import type { EarningsQuarter } from "./event-charts";

const quarter = (date: string, fields: Partial<EarningsQuarter> = {}): EarningsQuarter => ({
  id: date, rowId: date, date, period: "Q3 FY2026", axisLabel: "Q3 FY26", upcoming: false, detail: "",
  eps: 2.1, estimate: 2, basis: "street", estimateBasis: "unknown", ...fields,
});
const next = quarter("2027-02-24", { upcoming: true, eps: undefined, basis: undefined, estimateBasis: "adjusted" });
const unconfirmed = [next, quarter("2026-11-17"), quarter("2026-08-26")];
const ids = (width: number, quarters: EarningsQuarter[]) => quarterColumns(width, "USD", "USD", quarters).map((column) => column.id);

test("the quarter's name and revenue come before the basis of its EPS", () => {
  // The research pane beside the starter workspace, then a phone.
  expect(ids(71, unconfirmed)).toEqual(["date", "period", "eps", "basis", "estimate", "revenue"]);
  expect(ids(60, unconfirmed)).toEqual(["date", "period", "eps", "estimate", "revenue"]);
  expect(ids(46, unconfirmed)).toEqual(["date", "period", "eps", "estimate"]);
});

test("a known surprise outlasts every other optional column", () => {
  const known = [next, quarter("2026-11-17", { surprisePercent: 5, estimateBasis: "adjusted" }), quarter("2026-08-26")];
  expect(ids(200, known)).toEqual(["date", "period", "eps", "basis", "estimate", "estimateBasis", "surprise", "revenue", "detail"]);
  expect(ids(46, known)).toContain("surprise");
});

test("exports keep the columns the pane leaves out", () => {
  expect(unfittedTableColumns(quarterColumns(46, "USD", "USD", unconfirmed)).map((column) => column.id))
    .toEqual(["date", "period", "eps", "basis", "estimate", "estimateBasis", "surprise", "revenue", "detail"]);
});

test("the chart's legend names a beat or a miss only where a bar is one", () => {
  const read = { actual: (row: EarningsQuarter) => row.eps, estimate: (row: EarningsQuarter) => row.estimate };
  const legend = (rows: EarningsQuarter[], comparable: boolean) => beatMissSeries(rows, { ...read, comparable: () => comparable }).map((series) => series.id);
  expect(legend(unconfirmed, false)).toEqual(["estimate", "eps"]);
  expect(legend(unconfirmed, true)).toEqual(["estimate", "beat"]);
  expect(legend([...unconfirmed, quarter("2026-05-20", { eps: 1.5 })], true)).toEqual(["estimate", "beat", "miss"]);
});
