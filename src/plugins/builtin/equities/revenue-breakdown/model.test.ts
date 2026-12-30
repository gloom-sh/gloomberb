import { expect, test } from "bun:test";
import { ApiRequestError } from "../../../../api-client/errors";
import { reportedRevenueVenue, type RevenueBreakdownPayload, type RevenueBreakdownRow, type RevenueBreakdownView } from "../../../../api-client/revenue-breakdown";
import { getTableWidth } from "../../../../components/ui/table-layout";
import { canonicalExchange } from "../../../../utils/exchanges";
import { fetchRevenueBreakdown, NO_BREAKDOWN, NO_BREAKDOWN_YET } from "./client";
import { mixLevels, revenueColumns, revenuePeriodLabeler, sortRevenueRows } from "./model";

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

test("reported periods cover Asia and Europe, second boards included, and no US or Canadian venue", () => {
  for (const code of ["XHKG", "SSE", "SZSE", "TWSE", "TWO", "TYO", "KOSPI", "KOSDAQ", "XNSE", "BOM", "XLON", "XETR", "PAR", "XAMS", "BRU", "LIS", "ISE", "MIL", "MCE", "SIX", "STO", "CPH", "HEL", "OSL", "ICEX", "GPW", "BIST"]) {
    expect([code, reportedRevenueVenue(canonicalExchange(code))]).toEqual([code, true]);
  }
  for (const code of ["", "NASDAQ", "NYSE", "AMEX", "ARCA", "BATS", "OTC", "TSX", "ASX"]) {
    expect([code, reportedRevenueVenue(canonicalExchange(code))]).toEqual([code, false]);
  }
  expect(reportedRevenueVenue(undefined)).toBe(false);
});

test("quarters and halves in one table keep a label each, and a long or wide name its room", () => {
  const period = (end: string, kind: "quarter" | "interim") => ({ end, kind, label: end, revenueLabel: "Revenue", filing: { ...filing, page: null } });
  // A company whose year ends in March, two of whose halves fall in one calendar year.
  const periods = [period("2025-03-31", "interim"), period("2025-09-30", "interim"), period("2025-12-31", "quarter")];
  expect(periods.map(revenuePeriodLabeler(periods))).toEqual(["6M 2025-03", "6M 2025-09", "3M 2025-12"]);
  // Beside its full year a half is still the first one.
  const annual = reported(segments).periods;
  expect(annual.map(revenuePeriodLabeler(annual))).toEqual(["FY 2025", "H1 2026"]);

  const label = (name: string, width?: number) => revenueColumns({ ...reported([row(name, 1)]), periods, total: [1, 1, 1] }, "trend", undefined, width)[0]!.width;
  expect(label("歐洲、中東及非洲")).toBe(18);
  expect(label("Adjustment of revenue under fair value accounting", 160)).toBe(51);
  expect(label("Adjustment of revenue under fair value accounting", 72)).toBe(34);
});

test("a listing abroad reads the split its company reports, and one short sentence when there is none", async () => {
  const quarter = { end: "2026-09-30", kind: "quarter" as const, label: "Three months ended 30 September 2026", revenueLabel: "Revenue", filing: { filed: "2026-11-13", url: "https://example.com/report?id=1", page: null } };
  const answer: RevenueBreakdownPayload = { ...reported(segments), periods: [quarter], total: [400e9], rows: segments.map((item) => ({ ...item, values: [item.values[1]!] })) };
  const asked: (RevenueBreakdownView | undefined)[] = [];
  const read = (view: RevenueBreakdownView, exchange: string, answers: RevenueBreakdownView[], payload = answer) => {
    asked.length = 0;
    return fetchRevenueBreakdown("2330", view, { getCloudRevenueBreakdown: async (_symbol, given) => {
      asked.push(given);
      if (!answers.includes(given!)) throw new ApiRequestError("No SEC filer for 2330", 404);
      return payload;
    } }, { exchange });
  };
  expect((await read("region", "TWSE", ["product", "segment"])).periods).toEqual([quarter]);
  expect(asked).toEqual(["region", "product"]);
  await expect(read("region", "TWSE", [])).rejects.toThrow(NO_BREAKDOWN_YET);
  expect(NO_BREAKDOWN_YET).not.toMatch(/SEC|filing/i);
  // A US company is asked once, as before.
  await expect(read("region", "NASDAQ", ["product"])).rejects.toThrow(NO_BREAKDOWN);
  expect(asked).toEqual(["region"]);
  const undated = { ...quarter, filing: { ...quarter.filing, filed: null } };
  const withoutDate = { ...answer, filed: null, periods: [undated] };
  expect(await read("product", "JPX", ["product"], withoutDate)).toEqual(withoutDate);
  const invalid = { ...quarter, filing: { ...quarter.filing, filed: "unknown" } };
  await expect(read("product", "JPX", ["product"], { ...answer, periods: [invalid] })).rejects.toThrow("unreadable");
  // A filing link that is no web page is refused with the payload.
  const script = { ...answer, periods: [{ ...quarter, filing: { ...quarter.filing, url: "javascript:alert(1)" } }] };
  await expect(read("product", "JPX", ["product"], script)).rejects.toThrow("unreadable");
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
