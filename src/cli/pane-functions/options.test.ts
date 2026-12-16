import { describe, expect, test } from "bun:test";
import type { PaneTemplateDef } from "../../types/plugin";
import {
  buildCreateOptions,
  optionPaneState,
  parseArgumentsOption,
  parsePaneFunctionArgs,
} from "./options";
import { knownResearchTabs, setDiscoveredResearchTabs } from "../../plugins/registry/shared";
import { shotSizeWarnings } from "./screenshot-payload";
import { Window } from "happy-dom";
import { bottomEdgeCuts, chartRowsAboveEdge, MIN_CAPTURE_CHART_ROWS } from "../scroll-truncation";
import { readReaderLines } from "../reader-lines";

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

  test("a capture reads a column grid by its cells: the edge hides a cut row's cells, a header names each figure", async () => {
    const view = new Window();
    const doc = view.document;
    const prev = { HTMLElement: globalThis.HTMLElement, getComputedStyle: globalThis.getComputedStyle };
    Object.assign(globalThis, { HTMLElement: view.HTMLElement, getComputedStyle: view.getComputedStyle.bind(view) });
    try {
      const at = (element: Element, top: number, height: number, left = 0, width = 300) => {
        (element as HTMLElement).getBoundingClientRect = () => ({ top, bottom: top + height, left, right: left + width, width, height } as DOMRect);
        return element;
      };
      const grid = (rows: string[][]) => {
        const node = doc.createElement("div");
        node.setAttribute("data-gloom-ui", "column-grid");
        node.setAttribute("data-gloom-header", "first-row");
        rows.forEach((cells, index) => {
          const row = doc.createElement("div");
          row.setAttribute("data-gloom-ui", "column-grid-row");
          row.style.display = "contents";
          cells.forEach((text, column) => {
            const cell = at(doc.createElement("div"), 180 + index * 20, 20, column * 100, 100) as HTMLElement;
            cell.setAttribute("data-gloom-column", String(column));
            cell.style.lineHeight = "20px";
            cell.textContent = text;
            row.appendChild(cell);
          });
          node.appendChild(row);
        });
        return node;
      };
      // `shot DES NOVO-B.CO --scale 1.5`: the edge at 200 ran through the fundamentals' second row, whose row box is
      // `display: contents` and measures as nothing, so its cells were drawn sliced in half.
      const box = at(doc.createElement("div"), 0, 200) as HTMLElement;
      box.setAttribute("data-gloom-scrollbar-y", "");
      Object.defineProperties(box, { scrollHeight: { value: 400 }, clientHeight: { value: 200 } });
      const table = grid([["Revenue", "FCF"], ["DKK 290.4B", "DKK 71.2B"]]);
      at(table, 180, 40);
      for (const cell of Array.from(table.children[1]!.children)) at(cell, 190, 20, 0, 100);
      box.appendChild(table);
      doc.body.appendChild(box);
      const cuts = bottomEdgeCuts(doc.body);
      expect(cuts.map((cut) => [cut.element.textContent, cut.keep])).toEqual([["DKK 290.4B", 0], ["DKK 71.2B", 0]]);

      // DES's perps rows read as `Venue: Hyperliquid, Mark: 149.57 USDC`, not one run of words under a header line.
      const perps = grid([["Venue", "Mark", "Premium"], ["Hyperliquid", "149.57 USDC", "-0.66%"]]);
      doc.body.replaceChildren(perps);
      expect(readReaderLines(doc.body as unknown as HTMLElement)).toEqual(["Venue: Hyperliquid, Mark: 149.57 USDC, Premium: -0.66%"]);
    } finally {
      Object.assign(globalThis, prev);
      await view.happyDOM.close();
    }
  });

  test("scale accepts a decimal comma and checks the full number", () => {
    expect(parsePaneFunctionArgs(["GC", "--scale", "2,5"]).scale).toBe(2.5);
    expect(() => parsePaneFunctionArgs(["GC", "--scale", "2oops"])).toThrow("--scale");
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

  test("research tab ids and labels win over ratio aliases without changing --statement", () => {
    const saved = knownResearchTabs();
    try {
      setDiscoveredResearchTabs([{ id: "returns", name: "Returns" }, { id: "analyst-research", name: "Coverage" }]);
      for (const tab of ["returns", "Returns", "Coverage"]) {
        expect(optionPaneState({ tab })).toEqual({ activeTabId: tab });
      }
      expect(optionPaneState({ statement: "returns" })).toEqual({ activeTabId: "financials", financialSubTab: "profitability" });
      expect(optionPaneState({ tab: "profit" })).toEqual({ activeTabId: "financials", financialSubTab: "profitability" });
    } finally {
      setDiscoveredResearchTabs(saved);
    }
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
