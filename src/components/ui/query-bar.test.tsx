import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, createRef, useState } from "react";
import { createOpenTuiTestHarness, settleFrame, TestDialogProvider } from "../../renderers/opentui/test-utils";
import { RemoteUiRegistryProvider, useRemoteUiRegistry, type RemoteUiRegistry } from "../../remote/semantic-tree";
import { AppContext, PaneInstanceProvider, appReducer, createInitialState, useAppSelector, type AppAction, type AppState } from "../../state/app/context";
import { createDefaultConfig } from "../../types/config";
import { Box, Text } from "../../ui";
import { useDialog } from "../../ui/dialog";
import { Button } from "./button";
import { QueryBar, type QueryBarFilter } from "./query-bar";
import { Tabs } from "./tabs";
import type { SelectControl } from "./select-button";
import { OnboardingWizard } from "../onboarding/onboarding-wizard";
import { FormFieldRow } from "../form-modal/field-row";
import { PluginRegistry } from "../../plugins/registry";
import { getLanguage, setLanguage } from "../../i18n";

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

test("first click on unfocused pane transitions real focus and acts while keeping keyboard focus, dialogs, and floating windows isolated", async () => {
  const config = createDefaultConfig("/tmp/gloom-querybar-focus-test");
  config.layout = {
    dockRoot: {
      kind: "split",
      axis: "horizontal",
      ratio: 0.5,
      first: { kind: "pane", instanceId: "pane-left" },
      second: { kind: "pane", instanceId: "pane-chart" },
    },
    instances: [
      { instanceId: "pane-left", paneId: "ticker-detail" },
      { instanceId: "pane-chart", paneId: "chart" },
      { instanceId: "pane-float", paneId: "financials" },
      { instanceId: "pane-float-top", paneId: "news" },
    ],
    floating: [
      { instanceId: "pane-float", x: 10, y: 8, width: 32, height: 6, zIndex: 10 },
      { instanceId: "pane-float-top", x: 14, y: 10, width: 32, height: 6, zIndex: 20 },
    ],
    detached: [],
  };
  let state: AppState = appReducer(createInitialState(config), { type: "FOCUS_PANE", paneId: "pane-left" });
  expect(state.focusedPaneId).toBe("pane-left");
  const listeners = new Set<() => void>();
  const store = {
    dispatch: (action: AppAction) => {
      const next = appReducer(state, action);
      if (next === state) return;
      state = next;
      for (const listener of listeners) listener();
    },
    getState: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };

  const toggled: boolean[] = [];
  const leftTabsPicked: string[] = [];
  const chartTabsPicked: string[] = [];
  const dialogClicks: string[] = [];
  let floatRange = "FY";
  let openHostDialog: (() => void) | null = null;
  let openOverlay: (() => void) | null = null;

  function PaneLeft() {
    const focused = useAppSelector((s) => s.focusedPaneId === "pane-left");
    const [tab, setTab] = useState("l1");
    return (
      <PaneInstanceProvider paneId="pane-left">
        <Box flexDirection="column" width={60} height={2}>
          <Tabs
            tabs={[{ value: "l1", label: "LeftA" }, { value: "l2", label: "LeftB" }]}
            activeValue={tab}
            onSelect={(next) => { leftTabsPicked.push(next); setTab(next); }}
            focused={focused}
            scrollable={false}
          />
        </Box>
      </PaneInstanceProvider>
    );
  }

  function PaneChart() {
    const focused = useAppSelector((s) => s.focusedPaneId === "pane-chart");
    const [range, setRange] = useState("5Y");
    const [checked, setChecked] = useState(false);
    const [tab, setTab] = useState("a");
    return (
      <PaneInstanceProvider paneId="pane-chart">
        <Box flexDirection="column" width={60} height={3}>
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
            onSelect={(next) => { chartTabsPicked.push(next); setTab(next); }}
            focused={focused}
            scrollable={false}
          />
        </Box>
      </PaneInstanceProvider>
    );
  }

  function FloatingPane() {
    const [period, setPeriod] = useState(floatRange);
    return (
      <PaneInstanceProvider paneId="pane-float">
        <Box flexDirection="column" width={60} height={2}>
          <QueryBar
            width={60}
            filters={[
              { id: "period", label: "Period", value: period, options: [{ value: "FY", label: "FY" }, { value: "QTR", label: "QTR" }], onChange: (next) => { floatRange = next; setPeriod(next); } },
            ]}
          />
        </Box>
      </PaneInstanceProvider>
    );
  }

  function DialogLauncher() {
    const dialog = useDialog();
    openHostDialog = () => {
      void dialog.alert({
        content: ({ dismiss }) => (
          <Button label="HostDialogConfirm" stopPropagation onPress={() => { dialogClicks.push("host-dialog"); dismiss(); }} />
        ),
      });
    };
    return null;
  }

  function WorkspaceHarness() {
    const [overlayOpen, setOverlayOpen] = useState(false);
    openOverlay = () => setOverlayOpen(true);
    return (
      <AppContext.Provider value={store}>
        <TestDialogProvider>
          <DialogLauncher />
          <Box flexDirection="column" width={60} height={14}>
            <PaneLeft />
            <PaneChart />
            <FloatingPane />
            {overlayOpen ? (
              <Box flexDirection="row" width={60} height={1}>
                <Button label="DialogConfirm" stopPropagation onPress={() => { dialogClicks.push("overlay"); setOverlayOpen(false); }} />
              </Box>
            ) : null}
          </Box>
        </TestDialogProvider>
      </AppContext.Provider>
    );
  }

  const { root } = await tui.createRoot({ width: 60, height: 14 });
  await act(async () => { root.render(<WorkspaceHarness />); });
  await settleFrame(tui.setup(), 4);

  const findCoords = (needle: string): [number, number] => {
    const lines = tui.frame().split("\n");
    for (let y = 0; y < lines.length; y += 1) {
      const x = lines[y]!.indexOf(needle);
      if (x !== -1) return [x + 1, y];
    }
    throw new Error(`Could not find "${needle}" in frame:\n${tui.frame()}`);
  };

  // 1. Keyboard input while pane-left is focused affects pane-left only, never unfocused pane-chart.
  await tui.emitKeypress({ name: "right" });
  await settleFrame(tui.setup(), 4);
  expect(store.getState().focusedPaneId).toBe("pane-left");
  expect(leftTabsPicked).toEqual(["l2"]);
  expect(chartTabsPicked).toEqual([]);

  // 2. First click on SelectButton ("Range 5Y") in unfocused pane-chart transitions real focus AND opens menu in one click.
  const [rangeX, rangeY] = findCoords("Range");
  await act(async () => { await tui.setup().mockMouse.click(rangeX, rangeY); });
  await settleFrame(tui.setup(), 6);
  expect(store.getState().focusedPaneId).toBe("pane-chart");
  expect(tui.frame()).toContain("1Y");
  await tui.emitKeypress({ name: "escape" });
  await settleFrame(tui.setup(), 4);
  expect(store.getState().focusedPaneId).toBe("pane-chart");

  // 3. Return focus to pane-left; first click on Checkbox ("Extended") in pane-chart focuses pane-chart AND toggles in one click.
  await act(async () => { store.dispatch({ type: "FOCUS_PANE", paneId: "pane-left" }); });
  await settleFrame(tui.setup(), 4);
  expect(store.getState().focusedPaneId).toBe("pane-left");
  const [extX, extY] = findCoords("Extended");
  await act(async () => { await tui.setup().mockMouse.click(extX, extY); });
  await settleFrame(tui.setup(), 4);
  expect(store.getState().focusedPaneId).toBe("pane-chart");
  expect(toggled).toEqual([true]);

  // 4. Return focus to pane-left; first click on Tabs ("Chart") in pane-chart focuses pane-chart AND switches tab in one click.
  await act(async () => { store.dispatch({ type: "FOCUS_PANE", paneId: "pane-left" }); });
  await settleFrame(tui.setup(), 4);
  const [chartX, chartY] = findCoords("Chart");
  await act(async () => { await tui.setup().mockMouse.click(chartX, chartY); });
  await settleFrame(tui.setup(), 4);
  expect(store.getState().focusedPaneId).toBe("pane-chart");
  expect(chartTabsPicked).toEqual(["b"]);

  // 5. Keyboard navigation now targets pane-chart (the newly focused pane) and leaves pane-left untouched.
  leftTabsPicked.length = 0;
  await tui.emitKeypress({ name: "left" });
  await settleFrame(tui.setup(), 4);
  expect(chartTabsPicked).toEqual(["b", "a"]);
  expect(leftTabsPicked).toEqual([]);

  // 6. Both a real dialog opened via useDialog() and an in-tree non-pane overlay button act without altering focusedPaneId.
  await act(async () => { openHostDialog?.(); });
  await settleFrame(tui.setup(), 6);
  const [hostDlgX, hostDlgY] = findCoords("HostDialogConfirm");
  await act(async () => { await tui.setup().mockMouse.click(hostDlgX, hostDlgY); });
  await settleFrame(tui.setup(), 6);
  expect(dialogClicks).toEqual(["host-dialog"]);
  expect(store.getState().focusedPaneId).toBe("pane-chart");

  await act(async () => { openOverlay?.(); });
  await settleFrame(tui.setup(), 4);
  const [dlgX, dlgY] = findCoords("DialogConfirm");
  await act(async () => { await tui.setup().mockMouse.click(dlgX, dlgY); });
  await settleFrame(tui.setup(), 4);
  expect(dialogClicks).toEqual(["host-dialog", "overlay"]);
  expect(store.getState().focusedPaneId).toBe("pane-chart");

  // 7. First click on SelectButton inside an unfocused floating pane behind another floating pane focuses that floating pane,
  //    raises its zIndex above the other floating pane, acts immediately, and leaves tiled panes unfocused on keyboard input.
  const topFloatZ = store.getState().config.layout.floating.find((entry) => entry.instanceId === "pane-float-top")!.zIndex;
  const [periodX, periodY] = findCoords("Period");
  await act(async () => { await tui.setup().mockMouse.click(periodX, periodY); });
  await settleFrame(tui.setup(), 6);
  expect(store.getState().focusedPaneId).toBe("pane-float");
  const raisedFloatZ = store.getState().config.layout.floating.find((entry) => entry.instanceId === "pane-float")!.zIndex;
  expect(raisedFloatZ).toBeGreaterThan(topFloatZ);
  expect(tui.frame()).toContain("QTR");
  await tui.emitKeypress({ name: "escape" });
  await settleFrame(tui.setup(), 4);
  chartTabsPicked.length = 0;
  leftTabsPicked.length = 0;
  await tui.emitKeypress({ name: "right" });
  await settleFrame(tui.setup(), 4);
  expect(chartTabsPicked).toEqual([]);
  expect(leftTabsPicked).toEqual([]);
  expect(store.getState().focusedPaneId).toBe("pane-float");
});

test("QueryBar expands terminal search width into unused row space so placeholders are not truncated", async () => {
  const initialState = createInitialState(createDefaultConfig("/tmp/gloom-querybar-search-test"));
  const store = {
    dispatch: () => {},
    getState: () => initialState,
    subscribe: () => () => {},
  };
  const { root } = await tui.createRoot({ width: 90, height: 4 });
  await act(async () => {
    root.render(
      <AppContext.Provider value={store}>
        <QueryBar
          width={90}
          search={{
            value: "",
            onChange: () => {},
            placeholder: "fund, ticker, CIK, or latest",
            focused: true,
            active: false,
            onActiveChange: () => {},
          }}
          view={{
            value: "performance",
            options: [
              { value: "performance", label: "Top" },
              { value: "latest", label: "Latest" },
            ],
            onChange: () => {},
          }}
        />
      </AppContext.Provider>,
    );
  });
  await settleFrame(tui.setup(), 4);
  expect(tui.frame()).toContain("Fund, ticker, CIK, or latest");
});

for (const { width, height, expectDescription } of [
  { width: 80, height: 24, expectDescription: false },
  { width: 132, height: 38, expectDescription: true },
] as const) {
  test(`OnboardingWizard research coach renders in-flow without covering pane content and dismisses on Escape at ${width}x${height}`, async () => {
    const dataDir = mkdtempSync(join(tmpdir(), `gloom-coach-render-${width}x${height}-`));
    try {
      const config = createDefaultConfig(dataDir);
      config.onboardingComplete = false;
      config.onboardingProgress = {
        version: 1,
        stage: "research",
        tickerSymbol: "BRK.B",
        desks: ["equities"],
        positionsImported: 2,
      };
      let state: AppState = createInitialState(config);
      const listeners = new Set<() => void>();
      const store = {
        dispatch: (action: AppAction) => {
          const next = appReducer(state, action);
          if (next === state) return;
          state = next;
          for (const listener of listeners) listener();
        },
        getState: () => state,
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      };
      const registry = new PluginRegistry();
      const reportedCoachRows: number[] = [];
      let completed = 0;
      let resolveComplete: (() => void) | null = null;
      const donePromise = new Promise<void>((resolve) => { resolveComplete = resolve; });

      function WorkspaceWithCoach() {
        const [showOnboarding, setShowOnboarding] = useState(true);
        const [coachRows, setCoachRows] = useState(0);
        return (
          <Box flexDirection="column" width="100%" height="100%">
            {showOnboarding ? (
              <OnboardingWizard
                pluginRegistry={registry}
                importBrokerPositions={async () => ({ imported: 0, skipped: 0, errors: [], totalImported: 0 })}
                onCoachRowsChange={(rows) => {
                  reportedCoachRows.push(rows);
                  setCoachRows(rows);
                }}
                onComplete={() => {
                  completed += 1;
                  setShowOnboarding(false);
                  resolveComplete?.();
                }}
              />
            ) : null}
            <Box flexDirection="column" flexGrow={1} height={height - (showOnboarding ? coachRows : 0)}>
              <Text>HOME CHART HEADER</Text>
              <Box flexGrow={1}><Text>HOME CHART SERIES</Text></Box>
              <Text>HOME CHART FOOTER</Text>
            </Box>
          </Box>
        );
      }

      const { root } = await tui.createRoot({ width, height });
      await act(async () => {
        root.render(
          <AppContext.Provider value={store}>
            <TestDialogProvider>
              <WorkspaceWithCoach />
            </TestDialogProvider>
          </AppContext.Provider>,
        );
      });
      await settleFrame(tui.setup(), 6);

      const beforeLines = tui.frame().split("\n");
      expect(reportedCoachRows.at(-1)).toBe(2);
      expect(beforeLines[0]).toContain("YOUR WORKSPACE");
      expect(beforeLines[0]).toContain("Built around BRK.B");
      if (expectDescription) {
        expect(beforeLines[0]).toContain("Keep exploring");
        expect(beforeLines[1]).toContain("BRK.B charted");
      } else {
        expect(beforeLines[1]).toContain("Keep exploring");
      }
      const headerRowBefore = beforeLines.findIndex((line) => line.includes("HOME CHART HEADER"));
      const seriesRowBefore = beforeLines.findIndex((line) => line.includes("HOME CHART SERIES"));
      const footerRowBefore = beforeLines.findIndex((line) => line.includes("HOME CHART FOOTER"));
      expect(headerRowBefore).toBe(2);
      expect(seriesRowBefore).toBeGreaterThan(headerRowBefore);
      expect(footerRowBefore).toBe(height - 1);

      // Dismiss via Escape: coach disappears, coachRows resets to 0, and workspace reclaims rows 0..1.
      await act(async () => {
        await tui.emitKeypress({ name: "escape" });
        await Promise.race([
          donePromise,
          new Promise((_, reject) => setTimeout(() => reject(new Error("OnboardingWizard Escape dismissal timed out")), 3_000)),
        ]);
      });
      await settleFrame(tui.setup(), 6);

      const afterLines = tui.frame().split("\n");
      expect(completed).toBe(1);
      expect(reportedCoachRows.at(-1)).toBe(0);
      expect(tui.frame()).not.toContain("YOUR WORKSPACE");
      expect(afterLines[0]).toContain("HOME CHART HEADER");
      expect(afterLines[height - 1]).toContain("HOME CHART FOOTER");
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
}

test("FormFieldRow number fields accept leading minus only when allowNegative is set", async () => {
  for (const allowNegative of [false, true]) {
    let latest = "";
    const field = { id: "shares", label: "Shares", type: "number" as const, ...(allowNegative ? { allowNegative: true } : {}) };
    function Harness() {
      const [value, setValue] = useState("");
      return (
        <FormFieldRow
          field={field}
          shown={field}
          value={value}
          active
          inputFocused
          focusRequest={0}
          pending={false}
          desktop={false}
          isLast
          rowId="row-shares"
          textareaRevision={0}
          onFocus={() => {}}
          onOpen={() => {}}
          onChange={(next) => {
            const text = String(next);
            latest = text;
            setValue(text);
          }}
          onSubmitField={() => {}}
          onPicked={() => {}}
          onSelectRef={() => {}}
          remote={{ setValue: () => {}, submit: () => {} }}
        />
      );
    }
    const { root } = await tui.createRoot({ width: 50, height: 8 });
    await act(async () => {
      root.render(
        <RemoteUiRegistryProvider>
          <TestDialogProvider><Harness /></TestDialogProvider>
        </RemoteUiRegistryProvider>,
      );
    });
    await settleFrame(tui.setup(), 4);
    await act(async () => {
      await tui.setup().mockInput.typeText("-10");
    });
    await settleFrame(tui.setup(), 4);
    expect(latest).toBe(allowNegative ? "-10" : "10");
  }
});

test("QueryBar translates multi-select emptyLabel and measures CJK filter widths before omitting behind +N", async () => {
  const previous = getLanguage();
  let registry: RemoteUiRegistry | null = null;
  function Registry() {
    registry = useRemoteUiRegistry();
    return null;
  }
  const filters: QueryBarFilter[] = [
    {
      kind: "multi",
      id: "exchange",
      label: "交易所",
      values: [],
      emptyLabel: "All",
      options: [{ value: "NYSE", label: "NYSE" }],
      onChange: () => {},
    },
    {
      kind: "multi",
      id: "sector",
      label: "行业",
      values: [],
      emptyLabel: "All",
      options: [{ value: "Tech", label: "科技" }],
      onChange: () => {},
    },
  ];
  try {
    setLanguage("zh-CN");
    const wide = await tui.createRoot({ width: 40, height: 6 });
    await act(async () => {
      wide.root.render(
        <RemoteUiRegistryProvider>
          <Registry />
          <TestDialogProvider><QueryBar width={40} filters={filters} /></TestDialogProvider>
        </RemoteUiRegistryProvider>,
      );
    });
    await settleFrame(tui.setup(), 4);
    expect(tui.frame()).toContain("交易所: 全部");
    expect(tui.frame()).toContain("行业: 全部");
    expect(tui.frame()).not.toContain("+1");

    // 14 cells for " 交易所: 全部 " + 12 cells for " 行业: 全部 " + chrome > 24 cells, so the second filter collapses to +1.
    const narrow = await tui.createRoot({ width: 24, height: 6 });
    await act(async () => {
      narrow.root.render(
        <RemoteUiRegistryProvider>
          <Registry />
          <TestDialogProvider><QueryBar width={24} filters={filters} /></TestDialogProvider>
        </RemoteUiRegistryProvider>,
      );
    });
    await settleFrame(tui.setup(), 4);
    expect(tui.frame()).toContain("交易所: 全部");
    expect(tui.frame()).toContain("+1");
    expect(tui.frame()).not.toContain("行业: 全部");
    const more = registry!.snapshot().find((node) => node.role === "button" && node.label === "另有 1 个筛选项：行业");
    expect(more?.actions).toEqual(["press"]);
  } finally {
    await act(async () => {
      setLanguage(previous);
    });
  }
});
