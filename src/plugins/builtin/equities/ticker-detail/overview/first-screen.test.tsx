import { act } from "react";
import { describe, expect, test } from "bun:test";
import { createOpenTuiTestHarness, settleFrame } from "../../../../../renderers/opentui/test-utils";
import { WhatChanged, type ChangeRow } from "./changes";
import { QuoteFigures, quoteFigures } from "./company-figures";
import type { StatField } from "./types";

const tui = createOpenTuiTestHarness({ width: 80, height: 14 });
const FIELDS: StatField[] = [
  { label: "Market Cap", value: "HK$3.23T", detail: "$411.96B" },
  { label: "Revenue", value: "$361.81B" },
  { label: "P/E (TTM)", value: "15.2" },
  { label: "Fwd P/E FY28", value: "8.5" },
  { label: "EPS", value: "$9.31" },
  { label: "5Y CDS", value: "130bp", detail: ["-0.7bp 1W · 24 Dec", "-0.7bp 1W", "24 Dec"] },
];
const noop = () => {};

async function draw(node: React.ReactNode, width: number): Promise<string[]> {
  await act(async () => { await tui.render(node, { width, height: 14 }); });
  await settleFrame(tui.setup(), 3);
  return tui.frame().split("\n").map((line) => line.trimEnd()).filter(Boolean);
}

describe("valuation beside the price", () => {
  test("shows every valuation figure whole, one a row, and two a row where there is room", async () => {
    for (const width of [26, 33, 40, 55, 56, 80]) {
      const fields = quoteFigures(FIELDS, width, "equity");
      const drawn = await draw(<QuoteFigures fields={fields} width={width} kind="equity" onOpen={noop} />, width);
      expect(drawn).toHaveLength(width >= 56 ? 3 : 5);
      for (const text of ["Market cap", "HK$3.23T", "15.2×", "8.5×", "$9.31", "130bp"]) expect(drawn.join("\n")).toContain(text);
      expect(drawn.join("\n")).not.toContain("$361.81B");
      if (width === 33) expect(drawn.join("\n")).toContain("130bp -0.7bp 1W");
    }
  });

  test("leaves them in their own group where a value would be cut", () => {
    expect(quoteFigures(FIELDS, 14, "equity")).toEqual([]);
  });
});

test("a story in a pane of middling width takes two rows, its source after the headline", async () => {
  const story = (id: string, when: string, text: string): ChangeRow =>
    ({ id, when, source: "Gloom Wire", text, action: "Open", open: noop });
  const rows = [story("a", "05 Dec", "Rivian says vehicles will soon support Starbucks ordering from the dashboard"),
    story("b", "24 Dec", "Zones cuts verification time")].map((row) => ({ ...row, read: false }));
  const drawn = await draw(<WhatChanged width={70} cards={[]} openSignals={noop} news={{ rows, openAll: noop }} />, 70);
  expect(drawn).toHaveLength(4);
  expect(drawn[1]).toMatch(/^5 Dec +Rivian says vehicles/);
  expect(drawn.slice(1, 3).join(" ")).toContain("Gloom Wire");
  expect(drawn[3]).toMatch(/^24 Dec +Zones cuts verification time +Gloom Wire/);
});
