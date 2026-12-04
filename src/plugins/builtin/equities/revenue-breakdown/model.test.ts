import { expect, test } from "bun:test";
import type { RevenueBreakdownPayload, RevenueBreakdownRow } from "../../../../api-client/revenue-breakdown";
import { getTableWidth } from "../../../../components/ui/table-layout";
import { mixLevels, revenueColumns, sortRevenueRows } from "./model";

const filing = { filed: "2026-08-12", url: "https://www1.hkexnews.hk/listedco/listconews/sehk/2026/0812/2026081200001.pdf", page: 30 };
const row = (label: string, share: number | null, latest: number | null = share === null ? null : share * 400e9): RevenueBreakdownRow =>
  ({ key: label, label, values: [latest === null ? null : latest * 1.9, latest], ttm: null, yoy: null, share });
/** A company that reports a year and a half-year, as Hong Kong listings do. */
function reported(rows: RevenueBreakdownRow[]): RevenueBreakdownPayload {
  return {
    symbol: "0700", currency: "CNY", view: "segment", views: ["segment"], total: [760e9, 400e9], rows, filed: "2026-08-12", access: "full", lockedRows: 0,
    periods: [
      { end: "2025-12-31", kind: "annual", label: "Year ended 31 December 2025", revenueLabel: "revenues", filing },
      { end: "2026-06-30", kind: "interim", label: "Six months ended 30 June 2026", revenueLabel: "revenues", filing },
    ],
  };
}
const quarterlyOf = (payload: RevenueBreakdownPayload): RevenueBreakdownPayload => ({
  ...payload,
  periods: [{ end: "2026-06-30", fiscalYear: 2026, fiscalQuarter: 3 }, { end: "2026-09-30", fiscalYear: 2026, fiscalQuarter: 4 }],
});
const segments = [row("VAS", 0.485), row("FinTech and Business Services", 0.299), row("Marketing Services", 0.204), row("Others", 0.012)];
const ids = (payload: RevenueBreakdownPayload, width?: number) => revenueColumns(payload, "trend", undefined, width).map((column) => column.id);

test("halves and years draw their mix as bars after the names, and the bars never cost a name its letters", () => {
  const payload = reported(segments);
  const longest = Math.max(...segments.map((segment) => segment.label.length));
  // Room for both: the names are set whole and no longer grow, the bars take the rest up to their cap.
  for (const width of [82, 110, 200]) {
    const columns = revenueColumns(payload, "trend", undefined, width);
    expect(columns.map((column) => column.id)).toEqual(["label", "mix", "q0", "revenue", "share"]);
    expect(columns[0]!.width).toBeGreaterThan(longest);
    expect(columns[0]!.flexGrow).toBeUndefined();
    expect(columns[1]!.width).toBeLessThanOrEqual(48);
    expect(getTableWidth(columns)).toBeLessThanOrEqual(width);
  }
  // A research pane on the first screen, a phone, or a caller that gives no width: names and figures, as before.
  for (const width of [72, 48, undefined]) {
    expect(ids(payload, width)).toEqual(["label", "q0", "revenue", "share"]);
    expect(revenueColumns(payload, "trend", undefined, width)[0]!.flexGrow).toBe(1);
  }
  // A name longer than the label column's cap is whole beside the bars, or the bars are not drawn.
  const xiaomi = reported([row("Smartphone × AIoT", 0.785), row("Smart EV, AI and other new initiatives", 0.215)]);
  expect(revenueColumns(xiaomi, "trend", undefined, 110)[0]!.width).toBeGreaterThan("Smart EV, AI and other new initiatives".length);
  expect(ids(xiaomi, 82)).toEqual(["label", "q0", "revenue", "share"]);
  // One line has nothing to compare: China Mobile's single operating segment stays a row of figures.
  expect(ids(reported([row("Single operating segment", 1)]), 160)).toEqual(["label", "q0", "revenue", "share"]);
  // The terminal's upgrade line needs its cells in the names column: the bars are fitted after it.
  const withLine = revenueColumns(payload, "trend", undefined, 82, 40);
  expect(withLine[0]!.width).toBe(40);
  expect(getTableWidth(withLine)).toBeLessThanOrEqual(82);
  expect(revenueColumns(quarterlyOf(payload), "trend", undefined, undefined, 40)[0]!.width).toBe(40);
  // The switch to Text is a US filer's; a saved Text mode does not take the bars from a reported table.
  expect(revenueColumns(payload, "text", undefined, 110).map((column) => column.id)).toContain("mix");

  // A US filer's quarters are untouched at any width.
  for (const width of [72, 200, undefined]) expect(ids(quarterlyOf(payload), width)).toEqual(["label", "trend", "revenue", "ttm", "share", "yoy"]);
});

test("a bar is measured against the largest row; eliminations and rows without a share draw none", () => {
  const rows = [...segments, row("Eliminations", -0.05), row("Unallocated", null)];
  const levels = mixLevels(rows);
  expect(levels.get("VAS")).toBe(1);
  expect(levels.get("Marketing Services")).toBeCloseTo(0.204 / 0.485, 6);
  expect(levels.get("Eliminations")).toBe(0);
  expect(levels.get("Unallocated")).toBeNull();
  // The bar's header sorts as the share it draws.
  expect(sortRevenueRows(rows, { column: "mix", direction: "desc" }).map((item) => item.label))
    .toEqual(sortRevenueRows(rows, { column: "share", direction: "desc" }).map((item) => item.label));
});
