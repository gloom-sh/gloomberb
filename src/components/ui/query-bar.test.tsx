import { expect, test } from "bun:test";
import { act, createRef, useState } from "react";
import { createOpenTuiTestHarness, settleFrame, TestDialogProvider } from "../../renderers/opentui/test-utils";
import { RemoteUiRegistryProvider, useRemoteUiRegistry, type RemoteUiRegistry } from "../../remote/semantic-tree";
import { QueryBar, type QueryBarFilter } from "./query-bar";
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
