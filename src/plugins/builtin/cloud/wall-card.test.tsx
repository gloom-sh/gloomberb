import { expect, test } from "bun:test";
import { act } from "react";
import { createOpenTuiTestHarness, settleFrame } from "../../../renderers/opentui/test-utils";
import { Button } from "../../../components";
import { WallCard } from "./auth-actions";

const tui = createOpenTuiTestHarness({ width: 80, height: 24 });

const HIRING = "Open roles over time, hiring by function and location, new roles, and pay ranges.";

function wall(width: number, height: number) {
  return (
    <WallCard
      gate="pro" plan="Pro" width={width} height={height}
      title="Sign in to see who is hiring."
      message={HIRING}
      hint="Free: EVT lists earnings dates."
      actions={<>
        <Button label="Sign up free" variant="primary" onPress={() => {}} />
        <Button label="Log in" onPress={() => {}} />
      </>}
    />
  );
}

/** Draws the wall in a pane of that size: the rows that hold anything, with the columns they start at. */
async function draw(width: number, height: number): Promise<Array<{ row: number; column: number; text: string }>> {
  await act(async () => { await tui.render(wall(width, height), { width, height }); });
  await act(async () => { await settleFrame(tui.setup(), 4); });
  return tui.frame().split("\n").flatMap((line, row) => (line.trim() ? [{ row, column: line.search(/\S/), text: line.trim() }] : []));
}

test("a wall is one card in the middle of its pane: the plan, the title, what is behind it, then the buttons", async () => {
  const rows = await draw(80, 24);
  expect(rows.map((row) => row.text.replace(/\s+/g, " "))).toEqual([
    expect.stringContaining("Gloom Pro"),
    "Sign in to see who is hiring.",
    "Open roles over time, hiring by function and location, new",
    "roles, and pay ranges.",
    "Free: EVT lists earnings dates.",
    expect.stringMatching(/Sign up free.*Log in/),
  ]);
  // Every line of text starts at the card's left edge (a filled button pads its label by a cell),
  // and the card has as much pane above it as below.
  expect(new Set(rows.slice(0, -1).map((row) => row.column))).toEqual(new Set([10]));
  const above = rows[0]!.row;
  const below = 23 - rows.at(-1)!.row;
  expect(Math.abs(above - below)).toBeLessThanOrEqual(1);
});

test("a short pane keeps the card at its top, and a narrow one wraps it", async () => {
  const rows = await draw(34, 10);
  expect(rows[0]!.row).toBe(1);
  expect(rows[0]!.text).toContain("Gloom Pro");
  expect(rows.every((row) => row.column + row.text.length <= 33)).toBe(true);
});

test("a tall pane keeps the card near where the pane was opened", async () => {
  const rows = await draw(60, 70);
  expect(rows.at(-1)!.row).toBeLessThan(28);
});
