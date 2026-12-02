import { describe, expect, test } from "bun:test";
import { createDataTableCsv } from "../../../components/data-table/export";
import { getTableWidth, unfittedTableColumns, type TableWidthColumn } from "../../../components/ui/table-layout";
import { orderColumns } from "../../../components/ui/data-table/column-order";
import type { DataTableColumn } from "../../../components/ui/data-table/types";
import { QUOTE_EXPORT_IDENTITY_HEADERS, quoteExportIdentityCells } from "../../../market-data/quotes/export-identity";
import { createTestQuote } from "../../../test-support/data-provider";
import { catalystColumns } from "../catalysts/model";
import { letterColumns as secLetterColumns } from "../comment-letters/pane";
import { companyColumns, fitCompanyColumns } from "../company-kpis/model";
import { buildMemberColumns, buildMemberTradeColumns, buildTradeColumns } from "../congress-trades/model";
import { covenantColumns } from "../credit-documents/model";
import { buildDefiColumns } from "../crypto-board/defi";
import { buildCryptoColumns } from "../crypto-board/model";
import { calendarColumns } from "../earnings-calls/calendar";
import { secondHopLayout } from "../earnings-ripple/pane";
import { DEFAULT_SCREEN } from "../equity-screener/model";
import { resultColumns } from "../equity-screener/pane";
import { buildIpoColumns } from "../ipo-calendar/model";
import { changeColumns, memberColumns, stockFundColumns } from "../members/model";
import { recordColumns } from "../openfda/model";
import { fitPutColumns } from "../options-scenario/csp-screen-pane";
import { depthColumns, liquidationColumns, printColumns } from "../perps/cascade";
import { boardColumns, compareColumns, rankingColumns } from "../perps/model";
import { eligiblePortfolioColumns, fitPortfolioColumns } from "../portfolio-list/table";
import { liveScanColumns } from "../scanner/live-pane";
import { tableColumns as supplyChainColumns } from "../supply-chain/pane";
import { themeColumns } from "../themes/model";
import { buildHkColumns } from "../treasury-auctions/hk";
import { buildAuctionColumns } from "../treasury-auctions/model";
import { fitBoardColumns as volatilityColumns } from "../volatility/pane";
import { fitTickerColumn, TICKER_COLUMN_MAX, tickerCells } from "./column-fit";
import { withoutQuietColumns } from "./research-cells";

type Column = TableWidthColumn & { id: string };
const widths = (columns: readonly Column[]) => Object.fromEntries(columns.map((column) => [column.id, column.width]));
const table = (name: Partial<Column> = {}): Column[] => [
  { id: "ticker", label: "Ticker", width: 8, align: "left" },
  { id: "name", label: "Name", width: 30, align: "left", flexGrow: 1, ...name },
  { id: "price", label: "Price", width: 10, align: "right" },
  { id: "return", label: "1D", width: 9, align: "right" },
];

const portfolioColumns = [
  { id: "ticker", label: "Ticker", width: 10, align: "left" },
  { id: "mkt_value", label: "Value", width: 14, align: "right" },
  { id: "market_cap", label: "Market cap", width: 15, align: "right" },
  { id: "cost_basis", label: "Cost", width: 14, align: "right" },
  { id: "pe", label: "P/E", width: 8, align: "right" },
  { id: "forward_pe", label: "Forward P/E", width: 13, align: "right" },
] as const;
const portfolioRows = [{ cell: (column: DataTableColumn) => column.id === "pe" || column.id === "forward_pe" ? "—" : "52", settled: true }];

const fittedTables: [string, (width: number) => readonly DataTableColumn[]][] = [
  ["Catalysts", (width) => catalystColumns(width, false, false)],
  ["Company KPIs", (width) => fitCompanyColumns(companyColumns(true, false, true), width, true)],
  ["Congress trades", (width) => buildTradeColumns(width, false)],
  ["Congress trades for one ticker", (width) => buildTradeColumns(width, true)],
  ["Congress member trades", buildMemberTradeColumns],
  ["Congress members", buildMemberColumns],
  ["Credit documents", covenantColumns],
  ["Crypto board", buildCryptoColumns],
  ["DeFi board", (width) => buildDefiColumns(width, "chain")],
  ["Earnings calls", (width) => calendarColumns(width, { localClock: true })],
  ["Earnings ripple", (width) => secondHopLayout(width, []).columns],
  ["Equity screener", (width) => resultColumns(width, DEFAULT_SCREEN, "changePercent", true)],
  ["Fund members", memberColumns],
  ["Funds holding a stock", stockFundColumns],
  ["Fund changes", changeColumns],
  ["IPO calendar", buildIpoColumns],
  ["Options screener", fitPutColumns],
  ["OpenFDA drug events", (width) => recordColumns("drug", width)],
  ["OpenFDA device events", (width) => recordColumns("device", width)],
  ["OpenFDA recalls", (width) => recordColumns("recall", width)],
  ["Perps board", boardColumns],
  ["Perps compare", compareColumns],
  ["Perps ranking", rankingColumns],
  ["Perps liquidations", liquidationColumns],
  ["Perps prints", (width) => printColumns(width, "BTC")],
  ["Perps depth", depthColumns],
  ["Portfolio", (width) => fitPortfolioColumns(eligiblePortfolioColumns(portfolioColumns, portfolioRows), width)],
  ["Scanner", (width) => liveScanColumns(width, [], true)],
  ["SEC comment letters", (width) => secLetterColumns(width, false)],
  ["Supply chain", (width) => supplyChainColumns(width, false, false, 10, [[24, 13]])],
  ["Themes", (width) => themeColumns(width, [])],
  ["Treasury auctions", (width) => buildAuctionColumns({ width })],
  ["Hong Kong tenders", (width) => buildHkColumns({ width })],
  ["Volatility", volatilityColumns],
];

describe("CSV from pane-fitted tables", () => {
  test.each(fittedTables)("%s retains the wide table's CSV when columns stop fitting", (_name, fit) => {
    const narrow = fit(32);
    const wide = fit(320);
    expect(narrow.length).toBeLessThan(wide.length);
    const csv = (columns: readonly DataTableColumn[]) => createDataTableCsv({
      columns, items: [1], renderCell: (row, column) => ({ text: `${column.id}-${row}` }),
    });
    expect(csv(narrow).split(/\r?\n/)[1]).toBe(csv(wide).split(/\r?\n/)[1]);
  });

  test("a book writes configured figures in reader order and keeps listing identity while snapshots settle", () => {
    const configured = portfolioColumns.filter(({ id }) => id !== "forward_pe");
    const settled = eligiblePortfolioColumns(configured, portfolioRows);
    const pending = eligiblePortfolioColumns(configured, [...portfolioRows, { cell: () => "—", settled: false }], new Set(["pe"]));
    const saved = ["ticker", "cost_basis", "market_cap", "mkt_value"];
    const asOf = "2026-03-16T20:01:00.000Z";
    const quote = createTestQuote({ lastUpdated: Date.parse(asOf) });
    const identity = ["Long book", ...quoteExportIdentityCells("AAPL:NASDAQ", quote, Date.parse(asOf), undefined, asOf)];
    const headers = ["Group", ...QUOTE_EXPORT_IDENTITY_HEADERS];
    const csv = (columns: DataTableColumn[]) => createDataTableCsv({
      columns, unfittedColumns: orderColumns(unfittedTableColumns(columns), saved, 1), items: [1],
      renderCell: (_, column) => ({ text: column.id }),
      exportIdentity: { headers, cells: () => identity },
    });
    const wide = csv(fitPortfolioColumns(settled, 320));
    expect(wide).toBe(`\uFEFFTicker,Cost,Market cap,Value,${headers.join(",")}\n${[...saved, ...identity].join(",")}`);
    expect(csv(fitPortfolioColumns(pending, 32))).toBe(wide);
  });

  test("OpenFDA retains width-hidden columns without restoring an empty labeler column", () => {
    const fit = (width: number) => withoutQuietColumns(recordColumns("drug", width), [null], () => "—", { labeler: ["—"] });
    const csv = (width: number) => createDataTableCsv({ columns: fit(width), items: [1], renderCell: (_, column) => ({ text: column.id }) });
    expect(csv(32)).toBe(csv(320));
    expect(csv(32)).not.toContain("labeler");
  });
});

describe("fitTickerColumn", () => {
  test("a ticker column grows to its longest listing, and never narrows", () => {
    expect(tickerCells(["SIE:XETRA", null, "MUV2:XETRA", undefined, "ALV"])).toBe(10);
    expect(tickerCells(["A-VERY-LONG-SYMBOL:VENUE"])).toBe(TICKER_COLUMN_MAX);
    const columns = table();
    // Tickers that fit leave the pane's own array as it was.
    expect(fitTickerColumn(columns, tickerCells(["AAPL", "BRK.B"]), 100)).toBe(columns);
    expect(fitTickerColumn(columns, 10, 100, "symbol")).toBe(columns);
  });

  test("the pane's spare cells go first, then the name's, and the figures keep theirs", () => {
    const columns = table();
    const set = getTableWidth(columns);
    // One spare cell past the set widths: the ticker takes it, and the second from the name.
    expect(widths(fitTickerColumn(columns, 10, set + 1))).toEqual({ ticker: 10, name: 29, price: 10, return: 9 });
    // No spare cell: both from the name, and the table is as wide as it was.
    const exact = fitTickerColumn(columns, 10, set);
    expect(widths(exact)).toEqual({ ticker: 10, name: 28, price: 10, return: 9 });
    expect(getTableWidth(exact)).toBe(set);
    // The name stops at the floor a fit narrows it to (half its width, never under 12): the ticker gets what is above it.
    expect(widths(fitTickerColumn(table({ width: 14 }), 14, getTableWidth(table({ width: 14 }))))).toEqual({ ticker: 10, name: 12, price: 10, return: 9 });
  });

  test("a pane too narrow for the table leaves every column to the existing drop order", () => {
    const columns = table();
    // The name's 15 cells above its floor are what an overflow of 15 already costs it.
    expect(fitTickerColumn(columns, 10, getTableWidth(columns) - 15)).toBe(columns);
    expect(widths(fitTickerColumn(columns, 10, getTableWidth(columns) - 14))).toEqual({ ticker: 9, name: 29, price: 10, return: 9 });
  });

  test("only text gives way: a growing figure column does not, a named column does", () => {
    const figures = table({ flexGrow: 0 }).map((column) => column.id === "price" ? { ...column, flexGrow: 1 } : column);
    expect(fitTickerColumn(figures, 10, getTableWidth(figures))).toBe(figures);
    expect(widths(fitTickerColumn(figures, 10, getTableWidth(figures), "ticker", "name"))).toEqual({ ticker: 10, name: 28, price: 10, return: 9 });
  });
});

describe("MEMB columns", () => {
  test("a venue-qualified ticker shows whole at every width, and no other column moves or leaves", () => {
    for (let width = 30; width <= 240; width += 1) {
      for (const movers of [false, true]) {
        const before = memberColumns(width, movers);
        const after = memberColumns(width, movers, tickerCells(["SIE:XETRA", "MUV2:XETRA"]));
        const others = (columns: typeof before) => columns.filter((column) => column.id !== "symbol" && column.id !== "name").map((column) => [column.id, column.width]);
        expect(others(after)).toEqual(others(before));
        expect(getTableWidth(after)).toBe(getTableWidth(before));
        const name = after.find((column) => column.id === "name");
        // While the pane keeps a name column, the ticker has its ten cells and the name still grows.
        if (name) {
          expect(after.find((column) => column.id === "symbol")!.width).toBe(10);
          expect(name.flexGrow).toBe(1);
          expect(name.width).toBeGreaterThanOrEqual(12);
        }
      }
      const funds = stockFundColumns(width, tickerCells(["XDAX:XETRA"]));
      expect(funds.filter((column) => column.id !== "ticker" && column.id !== "name")).toEqual(stockFundColumns(width).filter((column) => column.id !== "ticker" && column.id !== "name"));
    }
    // US tickers: the table is what it always was.
    expect(memberColumns(187, false, tickerCells(["AAPL", "BRK.B"]))).toEqual(memberColumns(187));
  });
});
