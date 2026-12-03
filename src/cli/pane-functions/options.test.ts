import { describe, expect, test } from "bun:test";
import type { PaneTemplateDef } from "../../types/plugin";
import {
  buildCreateOptions,
  optionPaneState,
  parseArgumentsOption,
  parsePaneFunctionArgs,
} from "./options";
import { shotSizeWarnings } from "./screenshot-payload";
import { chartRowsAboveEdge, MIN_CAPTURE_CHART_ROWS } from "../scroll-truncation";

describe("pane function CLI args", () => {
  test("inline options do not consume the next positional instrument", () => {
    expect(parsePaneFunctionArgs(["GP", "--range=1M", "ES=F"])).toMatchObject({
      target: "GP", arg: "ES=F", options: { range: "1M" },
    });
  });

  test("parses target, argument, output, size, and pane options", () => {
    const parsed = parsePaneFunctionArgs([
      "FA",
      "$NVDA",
      "--period",
      "quarterly",
      "--statement=balance",
      "--output",
      "/tmp/fa-nvda.png",
      "--width",
      "900",
      "--height=700",
    ]);

    expect(parsed.target).toBe("FA");
    expect(parsed.arg).toBe("$NVDA");
    expect(parsed.outputPath).toBe("/tmp/fa-nvda.png");
    expect(parsed.width).toBe(900);
    expect(parsed.height).toBe(700);
    expect(parsed.requireBotSafe).toBe(false);
    expect(parsed.options).toEqual({
      period: "quarterly",
      statement: "balance",
    });
  });

  test("a shot size outside the limits is drawn at the nearest one, and the warning names the PNG it wrote", () => {
    const narrow = parsePaneFunctionArgs(["AUCT", "--width", "80", "--height=9000"]);
    expect(narrow).toMatchObject({ width: 720, height: 1800 });
    expect(shotSizeWarnings(narrow.clamped, narrow)).toEqual([
      "--width 80 is below the 720 minimum, so the capture used 720 and the PNG is 1440 px wide.",
      "--height 9000 is above the 1800 maximum, so the capture used 1800 and the PNG is 3600 px tall.",
    ]);
    // --scale trades cells for glyph size, so the PNG snaps to whole cells at the same output size.
    const scaled = parsePaneFunctionArgs(["GC", "--width", "40", "--scale", "1.5"]);
    expect(shotSizeWarnings(scaled.clamped, scaled)).toEqual([
      "--width 40 is below the 720 minimum, so the capture used 720 and the PNG is 1440 px wide.",
    ]);
    expect(shotSizeWarnings(parsePaneFunctionArgs(["GC", "--width", "1280"]).clamped, { width: 1280, height: 720 })).toEqual([]);
    expect(() => parsePaneFunctionArgs(["GC", "--width", "wide"])).toThrow('--width takes a size in pixels from 720 to 2400, got "wide".');
  });

  test("a chart the bottom edge of a set-height capture cuts is drawn in the whole rows above the edge, or left out", () => {
    // `shot DES MSFT --width 900 --height 540 --scale 1.5` lays out 20 rows of 18px: the overview's 10-row chart ran
    // 13px past them, and the capture left it out with the whole body under it.
    expect(chartRowsAboveEdge(180, 13, 18, MIN_CAPTURE_CHART_ROWS)).toBe(9);
    // Six rows are a legend, four plot rows and a time axis; with fewer above the edge the chart stays out.
    expect(chartRowsAboveEdge(180, 72, 18, MIN_CAPTURE_CHART_ROWS)).toBe(6);
    expect(chartRowsAboveEdge(180, 74, 18, MIN_CAPTURE_CHART_ROWS)).toBeNull();
    expect(chartRowsAboveEdge(180, 130, 18, MIN_CAPTURE_CHART_ROWS)).toBeNull();
    // A pixel past the edge is subpixel layout, and a chart that fits is not drawn again.
    expect(chartRowsAboveEdge(180, 0.6, 18, MIN_CAPTURE_CHART_ROWS)).toBeNull();
    expect(chartRowsAboveEdge(180, 0, 18, MIN_CAPTURE_CHART_ROWS)).toBeNull();
  });

  test("a comma where --scale reads a number is refused, with the dotted number to type", () => {
    expect(() => parsePaneFunctionArgs(["GC", "--scale", "2,5"])).toThrow('--scale must be a number between 0.5 and 4, got "2,5"; use a dot: 2.5');
    expect(() => parsePaneFunctionArgs(["GC", "--scale", "9"])).toThrow('--scale must be a number between 0.5 and 4, got "9".');
  });

  test("a ticker list past the pane's limit keeps every symbol, split as a pasted list is", () => {
    const list = { id: "list", paneId: "list", label: "List", description: "List", shortcut: { prefix: "LST", argPlaceholder: "tickers", argKind: "ticker-list" } } as PaneTemplateDef;
    const symbols = Array.from({ length: 12 }, (_, index) => `S${index + 1}`);
    expect(buildCreateOptions(list, symbols.join(", "))?.symbols).toEqual(symbols);
    expect(buildCreateOptions(list, symbols.map((symbol) => symbol.toLowerCase()).join("\n"))?.symbols).toEqual(symbols);
  });

  test("--explain is a switch, so the token after it stays the function's argument", () => {
    expect(parsePaneFunctionArgs(["AUCT", "--explain", "bill"])).toMatchObject({ target: "AUCT", arg: "bill", explain: true, options: {} });
  });

  test("--strict is a switch, so the token after it stays the function's argument", () => {
    expect(parsePaneFunctionArgs(["OVDV", "--strict", "SPY", "--tab", "term"])).toMatchObject({
      target: "OVDV", arg: "SPY", strict: true, options: { tab: "term" },
    });
    expect(parsePaneFunctionArgs(["OVDV", "SPY"]).strict).toBeUndefined();
  });

  test("expands --arguments key-value pairs", () => {
    expect(parseArgumentsOption("range-preset=1Y, axis_mode=percent")).toEqual({
      rangePreset: "1Y",
      axisMode: "percent",
    });
  });

  test("maps generic screenshot options into pane runtime state", () => {
    expect(optionPaneState({
      activeTab: "chart",
      state: "cursorSymbol=NVDA,customFlag=true",
    })).toEqual({
      activeTabId: "chart",
      cursorSymbol: "NVDA",
      customFlag: true,
    });
  });

  test("maps financial statement options into reusable pane state, on the financials tab they belong to", () => {
    expect(optionPaneState({
      statement: "balance sheet",
      period: "quarterly",
    })).toEqual({
      activeTabId: "financials",
      financialSubTab: "balance",
      financialPeriod: "quarterly",
    });
    // `fn DES ARCC --tab financials --statement income --period quarterly` once opened the overview: the tab was dropped.
    expect(optionPaneState({ tab: "financials", statement: "income", period: "quarterly" }))
      .toEqual({ activeTabId: "financials", financialSubTab: "income", financialPeriod: "quarterly" });
    expect(optionPaneState({ tab: "cf" })).toEqual({ activeTabId: "financials", financialSubTab: "cashflow" });
    expect(optionPaneState({ period: "q" })).toEqual({ activeTabId: "financials", financialPeriod: "quarterly" });
    expect(optionPaneState({ tab: "risk-factors" })).toEqual({ activeTabId: "risk-factors" });
  });
});
