import { expect, test } from "bun:test";
import { act, createElement } from "react";
import { Tabs } from "../../components/ui/tabs";
import { isDialogOpen } from "../../ui/dialog-stack";
import { ContextMenuProvider, useContextMenu } from "../../ui/context-menu";
import { createOpenTuiTestHarness } from "./test-utils";

const tui = createOpenTuiTestHarness();

test("Ghostty SGR right press opens the tab menu and motion and release do not activate it", async () => {
  let actionCount = 0;
  let tabSelections = 0;
  function TabStrip() {
    const { showContextMenu } = useContextMenu();
    return createElement(Tabs, {
      tabs: [{
        value: "layout",
        label: "Layout",
        onContextMenu: (_value, event) => {
          void showContextMenu({ kind: "app" }, [{
            id: "rename",
            label: "Rename",
            onSelect: () => { actionCount += 1; },
          }], event);
        },
      }],
      activeValue: "layout",
      scrollable: false,
      onSelect: () => { tabSelections += 1; },
    });
  }

  await tui.render(createElement(ContextMenuProvider, { children: createElement(TabStrip) }));
  const frame = await tui.waitForFrameToContain("[Layout]");
  const lines = frame.split("\n");
  const tabRow = lines.findIndex((line) => line.includes("[Layout]"));
  const tabCol = lines[tabRow]!.indexOf("[Layout]") + 2;
  const wireRow = tabRow + 1;
  const { renderer } = tui.setup();
  const writeInput = async (input: string) => {
    await act(async () => { renderer.stdin.emit("data", Buffer.from(input)); });
    await tui.renderFrames(1);
  };

  await writeInput(`\x1b[<39;${tabCol};${wireRow}M`);
  expect(isDialogOpen()).toBe(false);
  await writeInput(`\x1b[<2;${tabCol};${wireRow}M`);
  expect(isDialogOpen()).toBe(true);
  await writeInput(`\x1b[<34;${tabCol + 1};${wireRow}M\x1b[<2;${tabCol + 1};${wireRow}m`);
  expect(isDialogOpen()).toBe(true);
  expect(actionCount).toBe(0);
  expect(tabSelections).toBe(0);
  await writeInput("\r");
  expect(actionCount).toBe(1);
  expect(isDialogOpen()).toBe(false);
});
