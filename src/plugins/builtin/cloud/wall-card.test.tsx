import { expect, test } from "bun:test";
import { act } from "react";
import { createOpenTuiTestHarness, settleFrame } from "../../../renderers/opentui/test-utils";
import { Button } from "../../../components";
import { WallCard, nextWallFit, wallFitForRows } from "./auth-actions";

const tui = createOpenTuiTestHarness({ width: 80, height: 24 });

const HIRING = "Open roles over time, hiring by function and location, new roles, and pay ranges.";

function wall(width: number | undefined, height: number | undefined, message = HIRING) {
  return (
    <WallCard
      gate="pro" plan="Pro" width={width} height={height}
      title="Sign in to see who is hiring."
      message={message}
      hint="Free: EVT lists earnings dates."
      actions={<>
        <Button label="Sign up free" variant="primary" onPress={() => {}} />
        <Button label="Log in" onPress={() => {}} />
      </>}
    />
  );
}

/** Draws the wall in a pane of that size: the rows that hold anything, with the columns they start at. */
async function draw(width: number, height: number, message?: string): Promise<Array<{ row: number; column: number; text: string }>> {
  await act(async () => { await tui.render(wall(width, height, message), { width, height }); });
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

test("a wall that is not told its pane's size puts the card where one that is told does", async () => {
  const told = await draw(60, 70);
  await act(async () => { await tui.render(wall(undefined, undefined), { width: 60, height: 70 }); });
  await act(async () => { await settleFrame(tui.setup(), 4); });
  const untold = tui.frame().split("\n").flatMap((line, row) => (line.trim() ? [{ row, column: line.search(/\S/), text: line.trim() }] : []));
  expect(untold).toEqual(told);
});

test("a wall that is not told its pane's size stays inside a pane narrower and shorter than the card", async () => {
  for (const [width, height] of [[40, 14], [40, 5], [20, 4]] as const) {
    await act(async () => { await tui.render(wall(undefined, undefined), { width, height }); });
    await act(async () => { await settleFrame(tui.setup(), 4); });
    const lines = tui.frame().split("\n");
    // Nothing runs to the pane's last column, as a card wider than its pane does on both sides.
    expect(lines.every((line) => line.trimEnd().length < width)).toBe(true);
    expect(lines.some((line) => line.includes("Sign in"))).toBe(true);
    if (height >= 14) expect(lines.some((line) => /Sign up free.*Log in/.test(line))).toBe(true);
  }
});

test("a pane too short for the whole card gives up the free line, then what the pane holds, and keeps the buttons", async () => {
  // At 34 by 10 the whole card fits: the plan, the title, three lines of what the pane holds, the free line, the buttons.
  expect((await draw(34, 10)).map((row) => row.text)).toContainEqual(expect.stringContaining("Free: EVT"));
  const withoutFree = (await draw(34, 9)).map((row) => row.text);
  expect(withoutFree.some((text) => text.includes("Free: EVT"))).toBe(false);
  expect(withoutFree).toContainEqual("roles, and pay ranges.");
  expect(withoutFree.at(-1)).toMatch(/Sign up free.*Log in/);
  const least = (await draw(34, 8)).map((row) => row.text.replace(/\s+/g, " "));
  expect(least).toEqual([expect.stringContaining("Gloom Pro"), "Sign in to see who is hiring.", expect.stringMatching(/Sign up free.*Log in/)]);
});

test("a line that fills the card does not start the next one with the space it broke at", async () => {
  // "Gloom reads ... daily:" is 60 cells, the card's width.
  const rows = await draw(100, 24, "Gloom reads every listed company's own careers system daily: open roles over time, hiring by function and location, new roles, and pay ranges.");
  expect(rows.map((row) => row.text)).toContain("Gloom reads every listed company's own careers system daily:");
  expect(new Set(rows.slice(0, -1).map((row) => row.column))).toEqual(new Set([20]));
});

test("the rows a terminal pane has for the card decide what it leaves out", () => {
  const rows = { plan: 1, title: 1, message: 3, hint: 2 };
  expect(wallFitForRows(rows, undefined)).toBe(0);
  expect(wallFitForRows(rows, 9)).toBe(0);
  expect(wallFitForRows(rows, 8)).toBe(1);
  expect(wallFitForRows(rows, 7)).toBe(1);
  expect(wallFitForRows(rows, 6)).toBe(2);
  expect(wallFitForRows(rows, 1)).toBe(2);
});

test("on the desktop the card gives a part up while it is taller than its room and takes it back once that part fits", () => {
  // The whole card is 14 rows in a room of 12: the free line goes; still too tall at 12.4, so what the pane holds goes too.
  expect(nextWallFit(0, 14, 12, undefined)).toBe(1);
  expect(nextWallFit(1, 12.4, 12, 14)).toBe(2);
  // The least the card can be stays, however short the room.
  expect(nextWallFit(2, 7, 5, 12.4)).toBe(2);
  // It fits and the step before would not: nothing moves.
  expect(nextWallFit(1, 11.5, 12, 14)).toBe(1);
  // The room grows to what the step before was seen to need: that step comes back, one at a time.
  expect(nextWallFit(2, 7, 12.4, 12.4)).toBe(1);
  expect(nextWallFit(1, 12.4, 14, 14)).toBe(0);
  // At a new width nothing is known of the step before: it stays until the whole card is tried again.
  expect(nextWallFit(1, 9, 30, undefined)).toBe(1);
});
