import { expect, test } from "bun:test";
import { createElement, Fragment } from "react";
import { getPaneFooter, PaneFooterKeys, PaneFooterProvider } from "../../../../components/layout/pane/footer";
import { createOpenTuiTestHarness, emitKeypress } from "../../../../renderers/opentui/test-utils";
import { createInitialState } from "../../../../state/app/context";
import { TestPaneProvider } from "../../../../test-support/pane";
import { createTestPluginRuntime } from "../../../../test-support/plugin-runtime";
import { createDefaultConfig } from "../../../../types/config";
import { BrokerOrdersView } from "./orders";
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
  expect(getPaneFooter(paneId)?.menu).toContainEqual(expect.objectContaining({ label: "Next Orders View", accelerator: "} / Ctrl+Alt+PageDown" }));
  await emitKeypress(setup, { name: "pagedown", ctrl: true, alt: true }, { afterCommit: true });
  expect(setup.captureCharFrame()).toContain("[Activity]");
  await emitKeypress(setup, { name: "{" }, { afterCommit: true });
  expect(setup.captureCharFrame()).toContain("[Open orders]");
});
