import { expect, test } from "bun:test";
import { act, createElement, Fragment, useState, type ReactNode } from "react";
import { KeybindingsProvider, resolveKeybindings } from "../../../../app/keybindings";
import { getPaneFooter, PaneFooterKeys, PaneFooterProvider, PaneFooterScope } from "../../../../components/layout/pane/footer";
import { NestedPaneTabs, usePaneTabs } from "../../../../components";
import { createOpenTuiTestHarness, emitKeypress } from "../../../../renderers/opentui/test-utils";
import { createInitialState } from "../../../../state/app/context";
import { TestPaneProvider } from "../../../../test-support/pane";
import { createTestPluginRuntime } from "../../../../test-support/plugin-runtime";
import { createDefaultConfig } from "../../../../types/config";
import { useAuctionMarketShell } from "./market-shell";
import type { AuctionFilter } from "./model";

const harness = createOpenTuiTestHarness({ width: 120, height: 24 });
const paneId = "fixed-income";
const noop = () => {};

test("Treasury maturity under Fixed Income responds to the configured third-level key only while visible", async () => {
  const state = createInitialState(createDefaultConfig(":memory:"));
  const bindings = resolveKeybindings({ actions: { "navigate-next-subview": "Alt+End" } }, { host: "terminal" });
  const runtime = createTestPluginRuntime();
  const selection = { filter: "all" as AuctionFilter };
  let hideAuctions = noop;
  function Auctions() {
    const shell = useAuctionMarketShell({
      focused: true, width: 120, height: 24,
      selectedStateKey: "selected", detailStateKey: "detail",
      stale: false, fetchedAt: null, loading: false, totalCount: 0, rows: [], getId: String,
      filter: "all", setFilter: (filter) => { selection.filter = filter; },
      searchQuery: "", setSearchQuery: noop, searchPlaceholder: "Search",
      marketFilter: { id: "market", label: "Market", value: "us", options: [], onChange: noop },
      reload: noop, autoLoad: noop, cycleSort: noop,
    });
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
  expect(getPaneFooter(paneId)?.menu).toContainEqual(expect.objectContaining({ label: "Next Maturity", accelerator: "Alt+End" }));
  await emitKeypress(setup, { name: "pagedown", alt: true });
  expect(selection.filter).toBe("all");
  await emitKeypress(setup, { name: "end", alt: true });
  expect(selection.filter).toBe("bill");
  await act(async () => hideAuctions());
  await emitKeypress(setup, { name: "pageup", alt: true });
  expect(selection.filter).toBe("bill");
  expect(getPaneFooter(paneId)?.menu).not.toContainEqual(expect.objectContaining({ label: "Next Maturity" }));
});
