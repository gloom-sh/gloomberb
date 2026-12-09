import { expect, test } from "bun:test";
import { act, createElement, Fragment, useState, type ReactNode } from "react";
import { KeybindingsProvider, resolveKeybindings } from "../../../../app/keybindings";
import { getPaneFooter, PaneFooterKeys, PaneFooterProvider, PaneFooterScope } from "../../../../components/layout/pane/footer";
import { NestedPaneTabs, usePaneTabs } from "../../../../components";
import { createOpenTuiTestHarness, emitKeypress } from "../../../../renderers/opentui/test-utils";
import { useShortcut } from "../../../../react/input";
import { createInitialState } from "../../../../state/app/context";
import { TestPaneProvider } from "../../../../test-support/pane";
import { createTestPluginRuntime } from "../../../../test-support/plugin-runtime";
import { createDefaultConfig } from "../../../../types/config";
import { useAuctionMarketShell } from "./market-shell";
import type { AuctionFilter } from "./model";

const harness = createOpenTuiTestHarness({ width: 120, height: 24 });
const paneId = "fixed-income";
const noop = () => {};

test.each([false, true])("Treasury maturity shows and responds to active third-level keys (custom: %s)", async (custom) => {
  const state = createInitialState(createDefaultConfig(":memory:"));
  const bindings = resolveKeybindings(custom ? { actions: { "navigate-next-subview": "Alt+End", "navigate-next-item": "Alt+Right" } } : undefined, { host: "terminal" });
  const runtime = createTestPluginRuntime();
  const selection = { filter: "all" as AuctionFilter };
  const sortSteps: number[] = [];
  let hideAuctions = noop;
  function Auctions() {
    const [filter, setFilter] = useState<AuctionFilter>("all");
    const shell = useAuctionMarketShell({
      focused: true, width: 120, height: 24,
      selectedStateKey: "selected", detailStateKey: "detail",
      stale: false, fetchedAt: null, loading: false, totalCount: 1, rows: [1], getId: String,
      filter, setFilter: (next) => { selection.filter = next; setFilter(next); },
      searchQuery: "", setSearchQuery: noop, searchPlaceholder: "Search",
      marketFilter: { id: "market", label: "Market", value: "us", options: [], onChange: noop },
      reload: noop, autoLoad: noop, cycleSort: (step) => sortSteps.push(step),
    });
    useShortcut(shell.handlePaneKey);
    return shell.tabs;
  }
  function Section({ children }: { children?: ReactNode }) {
    const { strip } = usePaneTabs({
      tabs: [{ value: "auctions", label: "Auctions" }, { value: "dealers", label: "Dealers" }],
      activeValue: "auctions", onSelect: noop, focused: true,
    });
    return createElement(Fragment, null, strip, children);
  }
  function Pane() {
    const [active, setActive] = useState(true);
    hideAuctions = () => setActive(false);
    return createElement(PaneFooterProvider, { children: (footer) => createElement(Fragment, null,
      createElement(PaneFooterKeys, { paneId, footer, focused: true }),
      createElement(NestedPaneTabs, { children: createElement(Section, null,
        createElement(PaneFooterScope, { active, children: createElement(NestedPaneTabs, { children: createElement(Auctions) }) }),
      ) }),
    ) });
  }
  const node = createElement(TestPaneProvider, {
    state, paneId, pluginId: "credit", runtime,
    children: createElement(KeybindingsProvider, { value: bindings, children: createElement(Pane) }),
  });
  const setup = await harness.render(node);
  expect(getPaneFooter(paneId)?.menu).toContainEqual(expect.objectContaining({ label: "Previous Maturity", accelerator: "( / Alt+PageUp" }));
  expect(getPaneFooter(paneId)?.menu).toContainEqual(expect.objectContaining({ label: "Next Maturity", accelerator: custom ? "Alt+End" : ") / Alt+PageDown" }));
  expect(getPaneFooter(paneId)?.menu).toContainEqual(expect.objectContaining({ label: "Next Sort Column", accelerator: custom ? "Alt+Right" : "] / Alt+Down" }));
  await emitKeypress(setup, { name: "down", alt: true });
  expect(sortSteps).toEqual(custom ? [] : [1]);
  await emitKeypress(setup, custom ? { name: "right", alt: true } : { name: "]" });
  await emitKeypress(setup, { name: "up", alt: true });
  expect(sortSteps).toEqual(custom ? [1, -1] : [1, 1, -1]);
  expect(selection.filter).toBe("all");
  await emitKeypress(setup, { name: ")", shift: true });
  if (custom) {
    await emitKeypress(setup, { name: "pagedown", alt: true });
    expect(selection.filter).toBe("all");
    await emitKeypress(setup, { name: "end", alt: true });
  }
  expect(selection.filter).toBe("bill");
  await emitKeypress(setup, { name: "(", shift: true });
  expect(selection.filter).toBe("all");
  await emitKeypress(setup, custom ? { name: "end", alt: true } : { name: "pagedown", alt: true });
  expect(selection.filter).toBe("bill");
  await act(async () => hideAuctions());
  await emitKeypress(setup, { name: "(", shift: true });
  expect(selection.filter).toBe("bill");
  expect(getPaneFooter(paneId)?.menu).not.toContainEqual(expect.objectContaining({ label: "Next Maturity" }));
});
