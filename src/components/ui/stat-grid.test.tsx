import { describe, expect, test } from "bun:test";
import { act } from "react";
import { createOpenTuiTestHarness, settleFrame } from "../../renderers/opentui/test-utils";
import { StatGrid, statGridRows, statGridWithin, type StatItem } from "./stat-grid";

const tui = createOpenTuiTestHarness({ width: 80, height: 14 });

/** The drawn rows, without the blank ones below the grid. */
async function lines(items: StatItem[], width: number, maxLines?: number, columns?: number): Promise<string[]> {
  await act(async () => { await tui.render(<StatGrid items={items} width={width} maxLines={maxLines} columns={columns} />, { width, height: 14 }); });
  await settleFrame(tui.setup(), 3);
  return tui.frame().split("\n").map((line) => line.trimEnd()).filter(Boolean);
}

const DIVIDEND: StatItem[] = [
  { id: "ttm", label: "TTM yield", value: "0.80%" },
  { id: "fwd", label: "Fwd yield", value: "0.84%", detail: "next distribution" },
  { id: "ttm-rate", label: "TTM/share", value: "$3.71" },
  { id: "payout", label: "Payout", value: "19.4%", detail: "TTM diluted EPS" },
  { id: "ex", label: "Next ex", value: "18 Feb 2027" },
  { id: "pay", label: "Next pay", value: "11 Mar 2027" },
];
const INSIDER: StatItem[] = [
  { id: "buys", label: "90d buys", value: "0 shares" },
  { id: "sales", label: "90d sales", value: "19.6k shares", detail: "$10.62M" },
  { id: "plan", label: "90d plan sales", value: "75%", detail: "of shares sold, 10b5-1 · trades since 27 Sep, 34 filings loaded",
    detailVariants: ["of shares sold, 10b5-1 · trades since 27 Sep", "of shares sold, 10b5-1"] },
];

/** Four short figures: in a pane under 34 cells the second of each row was laid out past its edge. */
const PAST_SCORES: StatItem[] = [
  { id: "close", label: "Prev close", value: "55" },
  { id: "week", label: "1 week ago", value: "100" },
  { id: "month", label: "1 month ago", value: "—" },
  { id: "year", label: "1 year ago", value: "78" },
];

describe("a grid whose pane sets no column count", () => {
  test("gives a long figure several columns, so the short ones share rows", async () => {
    const drawn = await lines(DIVIDEND, 78);
    expect(drawn).toHaveLength(3);
    expect(statGridRows(DIVIDEND, 78)).toBe(3);
    expect(drawn[0]).toContain("0.80%");
    expect(drawn[0]).toContain("0.84%  next distribution");
  });

  test("a figure never shows less of its note than it did on its own row", async () => {
    const drawn = await lines(INSIDER, 78);
    expect(drawn).toHaveLength(2);
    expect(drawn[0]).toContain("$10.62M");
    expect(drawn[1]).toContain("of shares sold, 10b5-1 · trades since 27 Sep");
  });

  test("a note too long for the whole row wraps as it does in one column", async () => {
    const items: StatItem[] = [...DIVIDEND.slice(2, 3), ...DIVIDEND.slice(4), { id: "note", label: "Trades", value: "22",
      detail: "from the filings loaded in this view · amended ones counted once, on their first day of filing" }];
    const packed = await lines(items, 78);
    const oneColumn = await lines(items, 78, undefined, 1);
    expect(packed.slice(-2)).toEqual(oneColumn.slice(-2));
    expect(packed.length).toBeLessThan(oneColumn.length);
  });

  test("the rows it counts are the rows it draws, with every value whole, at every width", async () => {
    for (const { items, from } of [{ items: DIVIDEND, from: 30 }, { items: INSIDER, from: 30 }, { items: PAST_SCORES, from: 17 }]) {
      for (let width = from; width <= 140; width += width < 45 ? 1 : 5) {
        const drawn = await lines(items, width);
        expect(drawn).toHaveLength(statGridRows(items, width));
        for (const item of items) expect(drawn.join("\n")).toContain(item.value);
      }
    }
  });

  test("keeps its leading figures within a band, and a set column count as given", () => {
    expect(statGridWithin(DIVIDEND, 78, 2).items.map((item) => item.id)).toEqual(["ttm", "fwd", "ttm-rate", "payout"]);
    expect(statGridRows(DIVIDEND, 78, 1)).toBe(6);
  });
});
