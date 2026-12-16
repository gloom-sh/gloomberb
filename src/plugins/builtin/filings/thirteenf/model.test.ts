import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { getLanguage, setLanguage } from "../../../../i18n";
import { netFundChange, quarterFallbackFooter, quarterFallbackText } from "./signals";
import { apiClient } from "../../../../api-client";
import { deriveHeadlessFreshness } from "../../../../cli/pane-functions/freshness";
import { serializeHeadlessPaneResult } from "../../../../cli/pane-functions/headless";
import type { HeadlessPaneContext, HeadlessPaneLoadArgs } from "../../../../types/headless";
import { listTopThirteenFFunds, resetThirteenFApiPersistence } from "./api";
import { loadBrowserRows, type BrowserLoadResult } from "./data";
import { createThirteenFHeadless } from "./headless";
import {
  DEFAULT_BROWSER_SORT,
  browserSortFor,
  buildBrowserColumns,
  buildBrowserRows,
  isRankedByReportedValue,
  performanceColumnLayout,
  priorReturnColumns,
  sortBrowserRows,
} from "./model";

function makeReportedValueApiRows(count: number, options: { complete?: boolean } = {}) {
  const complete = options.complete ?? true;
  // Names run Z..A while values run high..low so alphabetical ordering is the reverse of value ordering.
  return Array.from({ length: count }, (_, index) => {
    const rank = index + 1;
    const prefix = String(count - index).padStart(3, "0");
    // Give ranks 10 and 11 an identical value to verify server rank tie-breaking.
    const value = rank === 11 ? (count - 10 + 1) * 1_000_000_000 : (count - index) * 1_000_000_000;
    const day = String(10 + (index % 15)).padStart(2, "0");
    return {
      cik: String(1_000_000 + rank).padStart(10, "0"),
      name: `Zeta ${prefix} Capital`,
      period_of_report: "2026-09-30",
      filed_as_of_date: `2026-11-${day}`,
      table_value_total: value,
      table_entry_total: 100 + rank,
      rank,
      ranking_basis: "reported_value",
      pnl: null,
      ranking_complete: complete,
      filings_through: "2026-12-04",
      source_as_of: "2026-12-04T21:21:04.876Z",
      basis: "edgar",
    };
  });
}

function headlessArgs(limit = 50): HeadlessPaneLoadArgs {
  return {
    rawArgument: "",
    argument: null,
    symbols: [],
    options: { view: "auto", limit },
  };
}

function headlessCtx(): HeadlessPaneContext {
  return {
    signal: new AbortController().signal,
  } as HeadlessPaneContext;
}

test("missing entry or exit counts cannot establish a zero net change", () => {
  expect(netFundChange({ newCount: null, exitCount: null })).toBeNull();
  expect(netFundChange({ newCount: 2, exitCount: null })).toBeNull();
  expect(netFundChange({ newCount: 0, exitCount: 0 })).toBe(0);
  expect(netFundChange({ newCount: 0, exitCount: 3 })).toBe(-3);
});

describe("13F top-funds ranking bases", () => {
  let cloudSpy: ReturnType<typeof spyOn> | null = null;

  afterEach(() => {
    cloudSpy?.mockRestore();
    cloudSpy = null;
    resetThirteenFApiPersistence();
  });

  test("listTopThirteenFFunds opts into reported_value and maps both ranking bases", async () => {
    const calls: Array<{ path: string; params: Record<string, string | number | undefined> }> = [];
    cloudSpy = spyOn(apiClient, "getCloudSec13F").mockImplementation(async (path, params = {}) => {
      calls.push({ path, params });
      if (params.quarter === "2026Q2") {
        return [
          { cik: "0001067983", name: "BERKSHIRE HATHAWAY INC", period_of_report: "2026-06-30", pnl: 14.25 },
        ];
      }
      return makeReportedValueApiRows(2);
    });

    const reported = await listTopThirteenFFunds("2026Q3", 50);
    expect(calls[0]).toEqual({
      path: "/topfunds",
      params: { quarter: "2026Q3", limit: 50, offset: 0, ranking_basis: "reported_value" },
    });
    expect(reported).toEqual([
      {
        cik: "0001000001",
        name: "Zeta 002 Capital",
        periodOfReport: "2026-09-30",
        pnl: null,
        reportedValue: {
          value: 2_000_000_000,
          entries: 101,
          filed: "2026-11-10",
          through: "2026-12-04",
          complete: true,
          rank: 1,
          sourceAsOf: "2026-12-04T21:21:04.876Z",
        },
      },
      {
        cik: "0001000002",
        name: "Zeta 001 Capital",
        periodOfReport: "2026-09-30",
        pnl: null,
        reportedValue: {
          value: 1_000_000_000,
          entries: 102,
          filed: "2026-11-11",
          through: "2026-12-04",
          complete: true,
          rank: 2,
          sourceAsOf: "2026-12-04T21:21:04.876Z",
        },
      },
    ]);

    const returns = await listTopThirteenFFunds("2026Q2", 50);
    expect(returns).toEqual([
      { cik: "0001067983", name: "BERKSHIRE HATHAWAY INC", periodOfReport: "2026-06-30", pnl: 14.25 },
    ]);
  });

  test("reported_value ranks more than 35 funds by value without /forms enrichment", async () => {
    const requestedPaths: string[] = [];
    // Send rows out of order from the server to prove client sorting uses reported value, not name or arrival order.
    const apiRows = makeReportedValueApiRows(50);
    const shuffled = [...apiRows.slice(25), ...apiRows.slice(0, 25)];
    cloudSpy = spyOn(apiClient, "getCloudSec13F").mockImplementation(async (path) => {
      requestedPaths.push(path);
      if (path === "/topfunds") return shuffled;
      throw new Error(`Unexpected 13F request: ${path}`);
    });

    const loaded = await loadBrowserRows("performance", "", undefined, { limit: 50 });
    expect(requestedPaths).toEqual(["/topfunds"]);
    expect(loaded.rows).toHaveLength(50);
    expect(loaded.warning).toBeUndefined();
    expect(loaded.reportedValue).toEqual({
      through: "2026-12-04",
      complete: true,
      sourceAsOf: "2026-12-04T21:21:04.876Z",
    });
    expect(isRankedByReportedValue(loaded.rows)).toBe(true);
    expect(loaded.rows.every((row) => row.estQuarterReturn === null)).toBe(true);
    expect(loaded.rows.every((row) => row.tableValueTotal != null && row.tableEntryTotal != null && !!row.filedAsOfDate)).toBe(true);

    const sort = browserSortFor(DEFAULT_BROWSER_SORT, "performance", true);
    expect(sort).toEqual({ columnId: "value", direction: "desc" });
    expect(browserSortFor({ columnId: "return1", direction: "desc" }, "performance", true)).toEqual({ columnId: "value", direction: "desc" });
    expect(browserSortFor({ columnId: "fund", direction: "asc" }, "performance", true)).toEqual({ columnId: "fund", direction: "asc" });

    const sorted = sortBrowserRows(loaded.rows, sort);
    expect(sorted[0]).toMatchObject({ cik: "0001000001", tableValueTotal: 50_000_000_000, reportedValueRank: 1 });
    // Tied values at ranks 10 and 11 keep rank order instead of flipping alphabetically.
    expect(sorted[9]).toMatchObject({ cik: "0001000010", reportedValueRank: 10 });
    expect(sorted[10]).toMatchObject({ cik: "0001000011", reportedValueRank: 11 });
    // Funds beyond the 35-fund enrichment cap still rank with full value, entries and filing date.
    expect(sorted[35]).toMatchObject({ cik: "0001000036", tableValueTotal: 15_000_000_000, tableEntryTotal: 136, filedAsOfDate: "2026-11-15" });
    expect(sorted[49]).toMatchObject({ cik: "0001000050", tableValueTotal: 1_000_000_000, tableEntryTotal: 150 });

    const columns = buildBrowserColumns({ withEstimate: false, rankedByReportedValue: true });
    expect(columns.some((column) => column.id === "estQuarterReturn")).toBe(false);
    expect(columns.find((column) => column.id === "value")?.label).toBe("REPORTED VALUE");
  });

  test("returns basis keeps estimated return sort, columns and prior quarters unchanged", async () => {
    cloudSpy = spyOn(apiClient, "getCloudSec13F").mockImplementation(async (path, params = {}) => {
      if (path === "/topfunds") {
        if (params.limit === 50) {
          return [
            { cik: "0000000001", name: "Alpha Fund", period_of_report: "2026-09-30", pnl: 12.5 },
            { cik: "0000000002", name: "Zeta Fund", period_of_report: "2026-09-30", pnl: 45.2 },
          ];
        }
        return [
          { cik: "0000000002", name: "Zeta Fund", period_of_report: "2026-06-30", pnl: 18.0 },
        ];
      }
      if (path === "/forms") {
        const cik = String(params.cik);
        return [
          {
            cik,
            accession_number: `${cik}-26-000001`,
            submission_type: "13F-HR",
            period_of_report: "2026-09-30",
            filed_as_of_date: "2026-11-14",
            company_name: cik === "0000000001" ? "Alpha Fund" : "Zeta Fund",
            table_value_total: cik === "0000000001" ? 900_000_000 : 100_000_000,
            table_entry_total: 42,
            is_amendment: false,
          },
        ];
      }
      return [];
    });

    const loaded = await loadBrowserRows("performance", "", undefined, { limit: 50 });
    await loaded.reportsLoaded;
    expect(loaded.reportedValue).toBeUndefined();
    expect(isRankedByReportedValue(loaded.rows)).toBe(false);

    const sort = browserSortFor(DEFAULT_BROWSER_SORT, "performance", false);
    expect(sort).toEqual({ columnId: "estQuarterReturn", direction: "desc" });
    const sorted = sortBrowserRows(loaded.rows, sort);
    expect(sorted.map((row) => [row.name, row.estQuarterReturn, row.tableValueTotal])).toEqual([
      ["Zeta Fund", 45.2, 100_000_000],
      ["Alpha Fund", 12.5, 900_000_000],
    ]);

    const columns = buildBrowserColumns();
    expect(columns.find((column) => column.id === "estQuarterReturn")?.label).toBe("EST 13F");
    expect(columns.find((column) => column.id === "value")?.label).toBe("VALUE");
  });

  test("fund search rows do not claim reported-value performance ranking", () => {
    const topFunds = [
      {
        cik: "0002012383",
        name: "BlackRock, Inc.",
        periodOfReport: "2026-09-30",
        pnl: null,
        reportedValue: { value: 6_791_591_104_981, entries: 50_911, filed: "2026-11-13", through: "2026-12-04", complete: true, rank: 1 },
      },
    ];
    const rows = buildBrowserRows({
      funds: [{ cik: "0002012383", name: "BlackRock, Inc." }],
      topFunds,
      source: "funds",
    });
    expect(rows[0]).toMatchObject({ tableValueTotal: 6_791_591_104_981, filedAsOfDate: "2026-11-13" });
    expect(rows[0]?.rankedByReportedValue).toBeUndefined();
  });

  test("headless fn 13F and Ask Gloom serialization handle reported_value (>35 funds) and returns bases", async () => {
    const reportedTopFunds = makeReportedValueApiRows(50).map((row) => ({
      cik: row.cik,
      name: row.name,
      periodOfReport: row.period_of_report,
      pnl: null,
      reportedValue: {
        value: row.table_value_total,
        entries: row.table_entry_total,
        filed: row.filed_as_of_date,
        through: row.filings_through,
        complete: row.ranking_complete,
        rank: row.rank,
        sourceAsOf: row.source_as_of,
      },
    }));
    const reportedBrowserResult: BrowserLoadResult = {
      rows: buildBrowserRows({ topFunds: [...reportedTopFunds.slice(20), ...reportedTopFunds.slice(0, 20)], source: "performance" }),
      quarter: "2026Q3",
      period: "2026-09-30",
      reportedValue: { through: "2026-12-04", complete: true, sourceAsOf: "2026-12-04T21:21:04.876Z" },
      hasMore: true,
      nextOffset: 50,
    };

    const reportedDef = createThirteenFHeadless({
      loadBrowser: async () => reportedBrowserResult,
    });
    const args = headlessArgs(50);
    const reportedResult = await reportedDef.load(args, headlessCtx());

    expect(typeof reportedDef.describe === "function" ? reportedDef.describe(args, reportedResult) : "").toBe("13F Funds by Reported Value");
    expect(reportedResult.errors).toBeUndefined();
    expect(reportedResult.columns?.map((column) => [column.key, column.header])).toEqual([
      ["name", "Fund"],
      ["cik", "CIK"],
      ["periodOfReport", "Period"],
      ["tableValueTotal", "Reported value (USD)"],
      ["tableEntryTotal", "Rows"],
      ["filedAsOfDate", "Filed"],
    ]);
    expect(reportedResult.rows).toHaveLength(50);
    expect(reportedResult.rows[0]).toMatchObject({ cik: "0001000001", tableValueTotal: 50_000_000_000, estQuarterReturn: null });
    expect(reportedResult.rows[39]).toMatchObject({ cik: "0001000040", tableValueTotal: 11_000_000_000, estQuarterReturn: null });
    expect(reportedResult.rows[49]).toMatchObject({ cik: "0001000050", tableValueTotal: 1_000_000_000, estQuarterReturn: null });
    expect(reportedResult.metadata).toMatchObject({
      view: "performance",
      rankingBasis: "reported_value",
      filingsThrough: "2026-12-04",
      rankingComplete: true,
    });
    expect(reportedResult.metadata?.notices).toContain("Ranked by reported 13F value (estimated returns unavailable) | filings through 4 Dec 2026");

    // Ask Gloom consumes serializeHeadlessPaneResult directly.
    const serialized = serializeHeadlessPaneResult(reportedDef, reportedResult) as {
      columns: Array<{ key: string; header: string }>;
      rows: Array<{ cik: string; tableValueTotal: number; estQuarterReturn: number | null }>;
      metadata: Record<string, unknown>;
      errors?: string[];
    };
    expect(serialized.errors).toBeUndefined();
    expect(serialized.columns.some((column) => column.key === "estQuarterReturn")).toBe(false);
    expect(serialized.columns.find((column) => column.key === "tableValueTotal")?.header).toBe("Reported value (USD)");
    expect(serialized.rows).toHaveLength(50);
    expect(serialized.rows[0]!.tableValueTotal).toBeGreaterThan(serialized.rows[35]!.tableValueTotal);
    expect(serialized.rows[35]!.tableValueTotal).toBeGreaterThan(serialized.rows[49]!.tableValueTotal);
    expect(serialized.metadata.rankingBasis).toBe("reported_value");

    const freshness = deriveHeadlessFreshness(reportedDef, reportedResult, Date.parse("2026-12-05T12:00:00Z"));
    expect(freshness.asOf).toBe("2026-11-24");
    expect(freshness.savedAt).toBeUndefined();

    // Incomplete EDGAR index surfaces a clear warning.
    const incompleteDef = createThirteenFHeadless({
      loadBrowser: async () => ({
        ...reportedBrowserResult,
        reportedValue: { through: "2026-12-04", complete: false },
      }),
    });
    const incompleteResult = await incompleteDef.load(args, headlessCtx());
    expect(incompleteResult.errors).toEqual(["SEC filing index still updating; reported-value ranking may be incomplete."]);
    expect(incompleteResult.metadata?.rankingComplete).toBe(false);

    // Returns basis keeps title, Est 13F column, Value (USD) header, and return ordering intact.
    const returnsDef = createThirteenFHeadless({
      loadBrowser: async () => ({
        rows: [
          {
            id: "performance:0000000001",
            cik: "0000000001",
            name: "Alpha Fund",
            periodOfReport: "2026-09-30",
            filedAsOfDate: "2026-11-14",
            tableValueTotal: 900_000_000,
            tableEntryTotal: 42,
            estQuarterReturn: 12.5,
            priorReturns: [{ quarter: "2026Q2", value: 9.1 }],
            source: "performance",
          },
          {
            id: "performance:0000000002",
            cik: "0000000002",
            name: "Zeta Fund",
            periodOfReport: "2026-09-30",
            filedAsOfDate: "2026-11-14",
            tableValueTotal: 100_000_000,
            tableEntryTotal: 10,
            estQuarterReturn: 45.2,
            priorReturns: [{ quarter: "2026Q2", value: 21.3 }],
            source: "performance",
          },
        ],
        quarter: "2026Q3",
        period: "2026-09-30",
      }),
    });
    const returnsResult = await returnsDef.load(args, headlessCtx());
    expect(typeof returnsDef.describe === "function" ? returnsDef.describe(args, returnsResult) : "").toBe("13F Performance");
    expect(returnsResult.columns?.map((column) => [column.key, column.header])).toEqual([
      ["name", "Fund"],
      ["cik", "CIK"],
      ["periodOfReport", "Period"],
      ["estQuarterReturn", "Est 13F"],
      ["tableValueTotal", "Value (USD)"],
      ["return1", "2026Q2"],
    ]);
    expect(returnsResult.rows.map((row) => row.cik)).toEqual(["0000000002", "0000000001"]);
    expect(returnsResult.metadata?.rankingBasis).toBe("estimated_return");
  });

  test("the performance list's earlier quarters run newest first, or oldest first with the newest on the right, each reading its own quarter", async () => {
    const priorReturns = [
      { quarter: "2026Q2", value: 9.1 },
      { quarter: "2026Q1", value: -3.4 },
      { quarter: "2025Q4", value: 5.6 },
    ];
    const def = createThirteenFHeadless({
      loadBrowser: async () => ({
        rows: [{
          id: "performance:0000000001",
          cik: "0000000001",
          name: "Alpha Fund",
          periodOfReport: "2026-09-30",
          filedAsOfDate: "2026-11-14",
          tableValueTotal: 900_000_000,
          tableEntryTotal: 42,
          estQuarterReturn: 12.5,
          priorReturns,
          source: "performance",
        }],
        quarter: "2026Q3",
        period: "2026-09-30",
      }),
    });
    for (const [newestRight, quarters] of [
      [false, ["2026Q2", "2026Q1", "2025Q4"]],
      [true, ["2025Q4", "2026Q1", "2026Q2"]],
    ] as const) {
      // The pane: a column's id names the place newest first its cell reads (return1 is the newest).
      const columns = priorReturnColumns(priorReturns, newestRight);
      expect(columns.map((column) => column.label)).toEqual([...quarters]);
      for (const column of columns) {
        expect(priorReturns[Number(column.id.at(-1)) - 1]!.quarter).toBe(column.label);
      }
      // With the newest on the right it opens on the newest quarter; too narrow on the desktop, the oldest leaves first,
      // then the fund's own columns from the right, as they do with the newest first.
      const table = [...buildBrowserColumns().filter((column) => column.id !== "rows" && column.id !== "filed"), ...columns];
      expect(performanceColumnLayout(table, newestRight)).toEqual(newestRight
        ? { openAtEnd: true, columnDropOrder: ["return3", "return2", "return1", "value", "estQuarterReturn", "period", "cik"] }
        : { openAtEnd: false });

      // fn 13F's text and CSV table follow the same order, each column over its own quarter's return.
      const result = await def.load(headlessArgs(), { ...headlessCtx(), config: { newestPeriod: newestRight ? "right" : undefined } } as HeadlessPaneContext);
      const returnColumns = result.columns!.filter((column) => column.key.startsWith("return"));
      expect(returnColumns.map((column) => column.header)).toEqual([...quarters]);
      for (const column of returnColumns) {
        expect(result.rows[0]![column.key]).toBe(priorReturns.find((point) => point.quarter === column.header)!.value);
      }
    }
  });
});

test("quarter fallback notices translate every footer length while reports stay in English", () => {
  const language = getLanguage();
  const data = { period: "2026-06-30", fallbackFromPeriod: "2026-09-30" };
  try {
    setLanguage("zh-CN");
    for (const [day, expected] of [["2026-11-10", "13Fs due 16 Nov"], ["2026-12-05", "still being indexed"]] as const) {
      const now = new Date(day);
      const [footer] = quarterFallbackFooter(data, now);
      expect(footer!.parts[0]!.text).toContain("06-30");
      for (const parts of [footer!.parts, ...footer!.variants!]) {
        expect(parts[0]!.text).toMatch(/09-30.*(索引|收录)/);
      }
      expect(quarterFallbackText(data, now)).toContain(expected);
    }
  } finally {
    setLanguage(language);
  }
});
