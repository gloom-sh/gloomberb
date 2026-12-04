import { expect, test } from "bun:test";
import { act, createRef, useState } from "react";
import { createOpenTuiTestHarness, settleFrame, TestDialogProvider } from "../../renderers/opentui/test-utils";
import { RemoteUiRegistryProvider, useRemoteUiRegistry, type RemoteUiRegistry } from "../../remote/semantic-tree";
import { AppContext, PaneInstanceProvider, createInitialState, type AppAction } from "../../state/app/context";
import { createDefaultConfig } from "../../types/config";
import { Box } from "../../ui";
import { QueryBar, type QueryBarFilter } from "./query-bar";
import { Tabs } from "./tabs";
import type { SelectControl } from "./select-button";

const tui = createOpenTuiTestHarness();

// A pane shortcut opens its filter through `controlRef`, and remote control sets it through its `select` node.
// At a width the bar leaves that filter out behind `+N`, its button is not drawn, and neither may stop working.
test("a filter a narrow bar leaves out behind +N still opens from its pane shortcut, and +N and the filter answer remote control", async () => {
  const statusControl = createRef<SelectControl>();
  const chosen: string[] = [];
  let registry: RemoteUiRegistry | null = null;
  let resize: (width: number) => void = () => {};
  function Registry() {
    registry = useRemoteUiRegistry();
    return null;
  }
  function Harness({ initialWidth }: { initialWidth: number }) {
    const [width, setWidth] = useState(initialWidth);
    resize = setWidth;
    const [status, setStatus] = useState("all");
    const filters: QueryBarFilter[] = [
      { id: "side", label: "Side", value: "all", options: [{ value: "all", label: "All" }, { value: "buy", label: "Buy" }], onChange: () => {} },
      { id: "status", label: "Status", value: status, defaultValue: "all", controlRef: statusControl,
        options: [{ value: "all", label: "All" }, { value: "expired", label: "Expired only" }],
        onChange: (value) => { chosen.push(value); setStatus(value); } },
    ];
    return <QueryBar width={width} filters={filters} />;
  }
  const { root } = await tui.createRoot({ width: 60, height: 12 });
  await act(async () => {
    root.render(
      <RemoteUiRegistryProvider>
        <Registry />
        <TestDialogProvider><Harness initialWidth={20} /></TestDialogProvider>
      </RemoteUiRegistryProvider>,
    );
  });
  const nodes = () => registry!.snapshot();

  await settleFrame(tui.setup(), 4);
  expect(tui.frame()).toContain("+1");
  expect(tui.frame()).not.toContain("Status");
  await act(async () => { statusControl.current!.open(); });
  await settleFrame(tui.setup(), 6);
  expect(tui.frame()).toContain("Expired only");
  await tui.emitKeypress({ name: "escape" });
  await settleFrame(tui.setup(), 4);

  const status = nodes().find((node) => node.role === "select" && node.label === "Status");
  expect(status?.actions).toEqual(["select"]);
  await act(async () => { await registry!.invoke(status!.id, "select", "expired"); });
  expect(chosen).toEqual(["expired"]);
  const more = nodes().find((node) => node.role === "button" && node.label?.startsWith("1 more filter"));
  expect(more?.actions).toEqual(["press"]);
  await act(async () => { await registry!.invoke(more!.id, "press"); });
  await settleFrame(tui.setup(), 6);
  expect(tui.frame()).toContain("Expired only");
  await tui.emitKeypress({ name: "escape" });

  // The drawn button takes the handle back when the bar widens, and gives it up again when it narrows.
  for (const width of [60, 20]) {
    await act(async () => { resize(width); });
    await settleFrame(tui.setup(), 4);
    expect(tui.frame().includes("+1")).toBe(width === 20);
    expect(statusControl.current?.open).toBeFunction();
  }
});

test("first click on SelectButton, Checkbox, and Tabs in an unfocused pane both focuses the pane and acts", async () => {
  const actions: AppAction[] = [];
  const state = createInitialState(createDefaultConfig("/tmp/gloom-querybar-focus-test"));
  const store = {
    dispatch: (action: AppAction) => { actions.push(action); },
    getState: () => state,
    subscribe: () => () => {},
  };
  const toggled: boolean[] = [];
  const tabsPicked: string[] = [];

  function UnfocusedPaneHarness() {
    const [range, setRange] = useState("5Y");
    const [checked, setChecked] = useState(false);
    const [tab, setTab] = useState("a");
    return (
      <AppContext.Provider value={store}>
        <TestDialogProvider>
          <PaneInstanceProvider paneId="pane-chart">
            <Box flexDirection="column" width={60} height={14}>
              <QueryBar
                width={60}
                filters={[
                  { id: "range", label: "Range", value: range, options: [{ value: "1Y", label: "1Y" }, { value: "5Y", label: "5Y" }], onChange: setRange },
                  { id: "ext", kind: "toggle", label: "Extended", value: checked, onChange: (next) => { toggled.push(next); setChecked(next); } },
                ]}
              />
              <Tabs
                tabs={[{ value: "a", label: "Overview" }, { value: "b", label: "Chart" }]}
                activeValue={tab}
                onSelect={(next) => { tabsPicked.push(next); setTab(next); }}
                focused={false}
                scrollable={false}
              />
            </Box>
          </PaneInstanceProvider>
        </TestDialogProvider>
      </AppContext.Provider>
    );
  }

  const { root } = await tui.createRoot({ width: 60, height: 14 });
  await act(async () => { root.render(<UnfocusedPaneHarness />); });
  await settleFrame(tui.setup(), 4);

  // 1. Click SelectButton ("Range 5Y") on unfocused pane -> focuses pane-chart AND opens Range dialog in one click.
  const line0 = tui.frame().split("\n")[0]!;
  const rangeCol = line0.indexOf("Range");
  await act(async () => { await tui.setup().mockMouse.click(rangeCol + 1, 0); });
  await settleFrame(tui.setup(), 6);
  expect(actions.at(-1)).toEqual({ type: "FOCUS_PANE", paneId: "pane-chart" });
  expect(tui.frame()).toContain("1Y");
  await tui.emitKeypress({ name: "escape" });
  await settleFrame(tui.setup(), 4);

  // 2. Click Checkbox ("Extended") on unfocused pane -> focuses pane-chart AND toggles in one click.
  actions.length = 0;
  const extCol = tui.frame().split("\n")[0]!.indexOf("Extended");
  await act(async () => { await tui.setup().mockMouse.click(extCol + 1, 0); });
  await settleFrame(tui.setup(), 4);
  expect(actions.at(-1)).toEqual({ type: "FOCUS_PANE", paneId: "pane-chart" });
  expect(toggled).toEqual([true]);

  // 3. Click Tabs ("Chart") on unfocused pane -> focuses pane-chart AND selects tab in one click.
  actions.length = 0;
  const line1 = tui.frame().split("\n")[1]!;
  const chartCol = line1.indexOf("Chart");
  await act(async () => { await tui.setup().mockMouse.click(chartCol + 1, 1); });
  await settleFrame(tui.setup(), 4);
  expect(actions.at(-1)).toEqual({ type: "FOCUS_PANE", paneId: "pane-chart" });
  expect(tabsPicked).toEqual(["b"]);
});
