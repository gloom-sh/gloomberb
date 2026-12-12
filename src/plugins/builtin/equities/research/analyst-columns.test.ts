import { expect, test } from "bun:test";
import { fitColumnsToWidth } from "../../../../components/ui/table-layout";
import type { AnalystRatingRecord } from "../../../../types/financials";
import { buildRatingColumns, fitRatingColumns, RATING_COLUMN_DROP_ORDER } from "./analyst-model";

function action(firm: string, overrides: Partial<AnalystRatingRecord> = {}): AnalystRatingRecord {
  return {
    date: "2026-12-10", firm, action: "Lowers", current: "Overweight", prior: "Overweight",
    currentPriceTarget: 250, priorPriceTarget: 300, ...overrides,
  } as AnalystRatingRecord;
}

/** The columns a pane `cells` wide draws, as the web and desktop table fits them. */
function drawn(rows: AnalystRatingRecord[], cells: number) {
  const columns = fitRatingColumns(buildRatingColumns(rows, "USD"), cells);
  return fitColumnsToWidth(columns, cells, { dropOrder: RATING_COLUMN_DROP_ORDER, identifier: ["date"], sorted: "date" });
}

const ROWS = [
  action("Rosenblatt"),
  action("Cantor Fitzgerald", { action: "Maintains", reason: { text: "a step toward normalcy", url: "https://example.com/a" } }),
  action("Evercore ISI Group", { action: "Upgrade", current: "Outperform", prior: "In Line" }),
];

test("a narrow analyst table keeps each firm's price target and gives up the columns around it", () => {
  // The research pane beside the starter workspace, then a phone.
  expect(drawn(ROWS, 71).map((column) => column.id)).toEqual(["date", "firm", "action", "current", "target"]);
  expect(drawn(ROWS, 60).map((column) => column.id)).toEqual(["date", "firm", "current", "target"]);
  expect(drawn(ROWS, 46).map((column) => column.id)).toEqual(["date", "firm", "target"]);
  // Four-figure targets on a phone: the firm's name gives the cells, the target stays whole.
  const dear = ROWS.map((row) => ({ ...row, currentPriceTarget: 5250.5, priorPriceTarget: 5300 }));
  const phone = drawn(dear, 46);
  expect(phone.map((column) => column.id)).toEqual(["date", "firm", "target"]);
  expect(phone.find((column) => column.id === "target")?.width).toBe(buildRatingColumns(dear, "USD").find((column) => column.id === "target")?.width);
});

test("analyst text columns are as wide as their longest value, never past their set width", () => {
  const widths = (rows: AnalystRatingRecord[]) => Object.fromEntries(buildRatingColumns(rows, "USD").map((column) => [column.id, column.width]));
  expect(widths(ROWS)).toMatchObject({ date: 11, firm: 18, action: 9, current: 10, prior: 10 });
  expect(widths([...ROWS, action("Keefe, Bruyette & Woods Research", { current: "Sector Outperform" })])).toMatchObject({ firm: 20, current: 13 });
  // No actions yet: the table it always had.
  expect(widths([])).toMatchObject({ firm: 20, action: 10, current: 13, target: 13, prior: 13 });
});
