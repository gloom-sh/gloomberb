import { expect, test } from "bun:test";
import { createElement, Fragment } from "react";
import { getPaneFooter, PaneFooterKeys, PaneFooterProvider } from "../../../../components/layout/pane/footer";
import { combinePaneFooterRegistrations } from "../../../../components/layout/pane/footer/model";
import { createOpenTuiTestHarness, emitKeypress } from "../../../../renderers/opentui/test-utils";
import { createInitialState } from "../../../../state/app/context";
import { TestPaneProvider } from "../../../../test-support/pane";
import { createTestPluginRuntime } from "../../../../test-support/plugin-runtime";
import { createDefaultConfig } from "../../../../types/config";
import { BrokerOrdersView } from "./orders";
import { openOrdersStatus } from "./orders-data";
import { createDemoBroker } from "./test-fixture";

const harness = createOpenTuiTestHarness({ width: 120, height: 24 });

test("the orders view can switch to activity and back without a pointer", async () => {
  const paneId = "broker-orders";
  const demo = createDemoBroker();
  const setup = await harness.render(createElement(TestPaneProvider, {
    state: createInitialState(createDefaultConfig(":memory:")), paneId, pluginId: "broker", runtime: createTestPluginRuntime(),
    children: createElement(PaneFooterProvider, { children: (footer) => createElement(Fragment, null,
      createElement(PaneFooterKeys, { paneId, footer, focused: true }),
      createElement(BrokerOrdersView, {
        broker: demo.adapter, instance: demo.instance, accounts: [], onAccountChange: () => {}, onModify: () => {},
        focused: true, width: 120, height: 24,
      }),
    ) }),
  }));
  expect(getPaneFooter(paneId)?.menu).toContainEqual(expect.objectContaining({ label: "Next Orders View", accelerator: "}" }));
  await emitKeypress(setup, { name: "pagedown", ctrl: true, alt: true }, { afterCommit: true });
  expect(setup.captureCharFrame()).toContain("{Activity}");
  await emitKeypress(setup, { name: "{" }, { afterCommit: true });
  expect(setup.captureCharFrame()).toContain("{Open orders}");
});

test("open orders that could not be read are said in the footer's row and never read as none", () => {
  const empty = "No open orders in this account.";
  const status = (feed: { loaded: boolean; failed: boolean }, listed = 0, reads = true) => {
    const { footer, ...rest } = openOrdersStatus(feed, { reads, listed, empty });
    // The empty list says its own words in the body, which the footer does not repeat: the row still has to say it.
    const { info } = combinePaneFooterRegistrations(new Map([["orders", { info: footer }], ["body", { said: [rest.empty] }]]));
    return { ...rest, row: info.map(({ parts }) => parts.map(({ text }) => text).join(" ")) };
  };
  const unreadable = "Open orders are unavailable. Refresh to try again.";
  // Failed before the first answer or after one: words, no icon that a reader mutes, and no claim that there are none.
  expect(status({ loaded: false, failed: true })).toEqual({ row: [unreadable], empty: "Open orders could not be read, so this list may be missing some.", loading: false });
  expect(status({ loaded: true, failed: true }, 2).row).toEqual(["Open orders could not be read. Showing the last known."]);
  // Only the broker's own answer is "none".
  expect(status({ loaded: false, failed: false })).toMatchObject({ row: [], loading: true });
  expect(status({ loaded: true, failed: false })).toEqual({ row: [], empty, loading: false });
  expect(status({ loaded: false, failed: false }, 0, false)).toEqual({ row: [], empty: "This broker does not report open orders.", loading: false });
});
