import { expect, test } from "bun:test";
import { act } from "react";
import { createOpenTuiTestHarness, settleFrame } from "../../../../renderers/opentui/test-utils";
import { registerBuiltinCloudPromptUi } from "../../cloud/prompt-ui";
import { LockedPayMix } from "./pane";

const tui = createOpenTuiTestHarness({ width: 80, height: 10 });

async function draw(width: number, height: number): Promise<string[]> {
  registerBuiltinCloudPromptUi();
  await act(async () => { await tui.render(<LockedPayMix width={width} onUpgrade={() => {}} />, { width, height }); });
  await act(async () => { await settleFrame(tui.setup(), 4); });
  return tui.frame().split("\n").map((line) => line.trimEnd()).filter(Boolean);
}

test("a terminal draws the locked pay mix as one shaded bar over the upgrade label", async () => {
  const lines = await draw(80, 10);
  expect(lines).toHaveLength(2);
  expect(lines[0]).toBe("░".repeat(60));
  expect(lines[1]).toContain("Upgrade for the pay breakdown and earlier years");
});

test("the bar stays inside a narrow or short pane", async () => {
  for (const [width, height] of [[40, 14], [40, 5], [20, 4], [6, 4]] as const) {
    const lines = await draw(width, height);
    expect(lines[0]).toBe("░".repeat(width));
  }
});
