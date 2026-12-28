import { describe, expect, test } from "bun:test";
import { placeWatchlistRows, setWatchlistOrder } from "../../../portfolio/watchlist-order";
import { createTestTicker } from "../../../test-support/ticker";
import { createDefaultConfig } from "../../../types/config";
import { columnDropIndex, columnMoveIndex, moveColumnId } from "./column-order";
import { rowDropBoundary, rowMove, rowPressMoves, rowSectionAt, withRowMoved } from "./row-order";

describe("moving a table's row", () => {
  // A list in two groups, each under a header that stays put.
  const rows = ["#Big", "MSFT", "AAPL", "NVDA", "#Small", "AMD"];
  const sectionOf = (row: string, index: number) => (row.startsWith("#") ? null : index < 4 ? "big" : "small");

  test("a row moves among its group's rows and a header not at all", () => {
    expect(rows.map((_, index) => rowSectionAt(rows, index, sectionOf))).toEqual([
      null, { start: 1, end: 4 }, { start: 1, end: 4 }, { start: 1, end: 4 }, null, { start: 5, end: 6 },
    ]);
    // A dragged row that has left the table meanwhile.
    expect(rowSectionAt(rows, -1, sectionOf)).toBeNull();
    expect(rowSectionAt(rows, rows.length, sectionOf)).toBeNull();
  });

  test("wherever it is dropped, the row lands on the drop line, in the pane and in the saved list alike", () => {
    const base = createDefaultConfig("/tmp/gloomberb-row-order");
    const listId = base.watchlists[0]!.id;
    const symbols = ["TSLA", "AAPL", "MSFT", "AMD"];
    const config = setWatchlistOrder(base, listId, symbols);
    const tickers = symbols.map((symbol) => createTestTicker(symbol, symbol, { watchlists: [listId] }));
    for (let from = 0; from < symbols.length; from += 1) {
      for (let to = 0; to < symbols.length; to += 1) {
        const label = `${from} to ${to}`;
        const move = rowMove(symbols, from, to, (symbol) => symbol);
        const boundary = rowDropBoundary(from, to);
        if (from === to) {
          expect([move, boundary], label).toEqual([null, null]);
          continue;
        }
        // The terminal draws the line from the row under the pointer, the desktop finds the row from the line.
        expect(columnDropIndex(from, boundary!), label).toBe(to);
        const [symbol, anchor, side] = move!;
        const shown = withRowMoved(symbols, from, to);
        expect(shown.indexOf(symbol), label).toBe(to);
        expect(placeWatchlistRows(config, listId, tickers, [symbol], { anchor, side }).watchlists[0]!.order, label).toEqual(shown);
      }
    }
  });

  test("a press that stayed on its row, or crossed its edge for a moment, is a click and not a move", () => {
    expect(rowPressMoves(0, 60)).toBe(false);
    expect(rowPressMoves(0, 5_000)).toBe(false);
    expect(rowPressMoves(1, 60)).toBe(false);
    expect(rowPressMoves(1, 400)).toBe(true);
    expect(rowPressMoves(2, 60)).toBe(true);
  });
});

test("a column moves after the chosen id even when a display column appears or disappears", () => {
  for (const extra of [[], ["name"]]) {
    const ids = ["ticker", ...extra, "m1", "m2", "b1", "b2"];
    const columns = ids.map((id) => ({ id }));
    const to = columnMoveIndex(columns, "m2", "b2", 1);
    expect(moveColumnId(ids, "m2", to!, 1)).toEqual(["ticker", ...extra, "m1", "b1", "b2", "m2"]);
    expect(columnMoveIndex(columns, "b2", "m1", 1)).toBe(2 + extra.length);
    expect(columnMoveIndex(columns, "b2", "missing", 1)).toBeNull();
    expect(columnMoveIndex(columns, "missing", "b2", 1)).toBeNull();
    expect(columnMoveIndex(columns, "ticker", "b2", 1)).toBeNull();
    expect(columnMoveIndex(columns, "b2", undefined, 0)).toBe(0);
  }
});
