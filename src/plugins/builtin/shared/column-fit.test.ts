import { describe, expect, test } from "bun:test";
import { getTableWidth, type TableWidthColumn } from "../../../components/ui/table-layout";
import { memberColumns, stockFundColumns } from "../members/model";
import { fitTickerColumn, TICKER_COLUMN_MAX, tickerCells } from "./column-fit";

type Column = TableWidthColumn & { id: string };
const widths = (columns: readonly Column[]) => Object.fromEntries(columns.map((column) => [column.id, column.width]));
const table = (name: Partial<Column> = {}): Column[] => [
  { id: "ticker", label: "Ticker", width: 8, align: "left" },
  { id: "name", label: "Name", width: 30, align: "left", flexGrow: 1, ...name },
  { id: "price", label: "Price", width: 10, align: "right" },
  { id: "return", label: "1D", width: 9, align: "right" },
];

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
