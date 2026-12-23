import { describe, expect, test } from "bun:test";
import { isLayoutScroll, resolveDataTableScrollTop, scrollRequestDue } from "./visible-range";

describe("a pane's scroll request", () => {
  test("puts the row on the middle of the body, and stops at the ends of the list", () => {
    const rowOf = (index: number, rows: number, count = 91) => index - resolveDataTableScrollTop(index, 0, rows, count, "center") + 1;
    expect(rowOf(48, 30)).toBe(16);
    expect(rowOf(48, 9)).toBe(5);
    expect(rowOf(3, 30)).toBe(4);
    expect(rowOf(88, 30)).toBe(28);
    expect(rowOf(10, 30, 21)).toBe(11);
  });

  test("is placed again when the body shows another number of rows, until the reader scrolls", () => {
    expect(scrollRequestDue(null, "48:center:1", 10)).toBe(true);
    const placed = { key: "48:center:1", viewportRows: 10, released: false };
    expect(scrollRequestDue(placed, "48:center:1", 10)).toBe(false);
    expect(scrollRequestDue(placed, "48:center:1", 33)).toBe(true);
    const released = { ...placed, released: true };
    expect(scrollRequestDue(released, "48:center:1", 33)).toBe(false);
    // Asked for anew (Go to ATM Strike), it is a request like the first.
    expect(scrollRequestDue(released, "48:center:2", 33)).toBe(true);
  });

  test("a body moved by its own layout is not the reader's scroll", () => {
    // The body grew, or lost rows, and its old offset is past the new end.
    expect(isLayoutScroll(60, 48, 48)).toBe(true);
    expect(isLayoutScroll(60, 0, 0)).toBe(true);
    // The reader scrolls up, down, and up from the end.
    expect(isLayoutScroll(40, 30, 61)).toBe(false);
    expect(isLayoutScroll(40, 61, 61)).toBe(false);
    expect(isLayoutScroll(61, 58, 61)).toBe(false);
  });
});
