import { afterEach, expect, test } from "bun:test";
import { act, useCallback, useState, type ReactNode } from "react";
import { AppPersistence } from "../../../data/app-persistence";
import { TickerRepository } from "../../../data/ticker-repository";
import { MarketDataCoordinator, setSharedMarketDataCoordinator } from "../../../market-data/coordinator";
import { createDemoBroker } from "../../../plugins/builtin/broker/broker-trading/test-fixture";
import { BrokerTicketView } from "../../../plugins/builtin/broker/broker-trading/ticket";
import { OptionsView } from "../../../plugins/builtin/derivatives/options/view";
import { PluginRegistry } from "../../../plugins/registry";
import { createOpenTuiTestHarness, TestDialogProvider } from "../../../renderers/opentui/test-utils";
import { AppContext, appReducer, createInitialState, useAppDispatch, useAppSelector, type AppContextStoreValue } from "../../../state/app/context";
import { createTestDataProvider } from "../../../test-support/data-provider";
import { createDefaultConfig } from "../../../types/config";
import type { OptionsChain } from "../../../types/financials";
import { Box, Text } from "../../../ui";
import { formatExpDate } from "../../../utils/options";
import { CommandBar } from "../../command-bar/surface";
import { InputSearchBar } from "../../input-search-bar";
import { MultiSelectDialogContent } from "../../ui/multi-select/dialog";
import { QueryBar, useQueryBarSearch } from "../../ui/query-bar";
import { Header } from "../header";
import { Shell } from "../shell";
import { getPaneFooter } from "./footer";
import { NestedPaneTabs } from "./header-tabs";
import { usePaneTabs } from "./pane-tabs";

const tui = createOpenTuiTestHarness({ width: 120, height: 36 });
const editorKeys = "()hl{}";
const tabChoices = [{ value: "overview", label: "Overview" }, { value: "history", label: "History" }];
const nestedChoices = [{ value: "results", label: "Results" }, { value: "calendar", label: "Calendar" }];
const maturityChoices = [{ value: "all", label: "All" }, { value: "bills", label: "Bills" }];
const broker = createDemoBroker({ mode: "live" });
const noop = () => {};
let cleanup = noop;
afterEach(() => {
  cleanup();
  cleanup = noop;
});

async function press(...keys: string[]) {
  await act(async () => {
    await tui.setup().mockInput.pressKeys(keys);
    await tui.setup().renderOnce();
  });
  await tui.renderFrames(2);
}

function ViewStrip({ choices, focused, onSelect, keyboardNavigation, children }: {
  choices: typeof tabChoices; focused: boolean; onSelect(value: string): void;
  keyboardNavigation?: boolean; children?: ReactNode;
}) {
  const [value, setValue] = useState(choices[0]!.value);
  const { strip } = usePaneTabs({ tabs: choices, activeValue: value, focused, keyboardNavigation,
    onSelect: (next) => { setValue(next); onSelect(next); },
  });
  return <>{strip}{children}</>;
}

function OrderTicket({ focused, numeric }: { focused: boolean; numeric: boolean }) {
  const [confirmation, setConfirmation] = useState("");
  const dispatch = useAppDispatch();
  const capture = useCallback((captured: boolean) => dispatch({ type: "SET_INPUT_CAPTURED", captured }), [dispatch]);
  return <BrokerTicketView width={110} height={26} focused={focused}
    model={{ brokerName: "Demo", symbol: "AAPL", accounts: broker.accounts(), accountId: broker.draft.accountId,
      phase: numeric ? "editing" : "review", draft: broker.draft, warnings: [], connected: true,
      tradingEnabled: true, typedConfirmation: confirmation, initialFocus: numeric ? "quantity" : undefined,
    }}
    onEdit={(field, value) => { if (field === "typedConfirmation") setConfirmation(String(value)); }}
    onCapture={capture}
    onAction={noop} onAccountChange={noop} />;
}

async function renderWorkspace(editor?: "pane search" | "query bar" | "order ticket" | "order quantity", nestedArrows?: boolean, chain?: OptionsChain) {
  const switches: string[] = [];
  const record = (value: string) => switches.push(value);
  function Pane({ focused }: { focused: boolean }) {
    const [query, setQuery] = useState("");
    const search = useQueryBarSearch();
    const { active, inputRef, focusToken } = search.searchProps;
    const body = <>
      {editor === "pane search" && <InputSearchBar value={query} focused={focused} active={active}
        width={30} focusToken={focusToken} inputRef={inputRef} placeholder="Pane search" debounceMs={0}
        onFocus={search.focus} onBlur={search.blur} onQueryChange={setQuery} />}
      {editor === "query bar" && <QueryBar width={90} search={{ value: query, onChange: setQuery,
        placeholder: "Query search", focused, ...search.searchProps,
      }} />}
      {(editor === "order ticket" || editor === "order quantity") && <OrderTicket focused={focused} numeric={editor === "order quantity"} />}
    </>;
    return <Box flexDirection="column">
      {nestedArrows === undefined && <ViewStrip choices={tabChoices} focused={focused} onSelect={record} />}
      <NestedPaneTabs>
        <ViewStrip choices={nestedChoices} focused={focused} onSelect={record} keyboardNavigation={nestedArrows}>
          {nestedArrows === undefined && <NestedPaneTabs>
            <ViewStrip choices={maturityChoices} focused={focused} onSelect={record} />
          </NestedPaneTabs>}
        </ViewStrip>
      </NestedPaneTabs>
      {body}
    </Box>;
  }
  const config = createDefaultConfig(":memory:");
  config.layout = {
    dockRoot: { kind: "split", axis: "horizontal", ratio: 0.5, tabs: { active: "nav" },
      first: { kind: "pane", instanceId: "nav" }, second: { kind: "pane", instanceId: "second" } },
    instances: [chain ? { instanceId: "nav", paneId: "options-chain",
      binding: { kind: "fixed", symbol: chain.underlyingSymbol }, settings: { expiration: chain.expirationDates[0] } }
      : { instanceId: "nav", paneId: "navigation" }, { instanceId: "second", paneId: "other" }], floating: [], detached: [],
  };
  let state = appReducer(createInitialState(config), { type: "FOCUS_PANE", paneId: "nav" });
  const listeners = new Set<() => void>();
  const store: AppContextStoreValue = {
    getState: () => state,
    dispatch: (action) => {
      const next = appReducer(state, action);
      if (next === state) return;
      state = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  const persistence = new AppPersistence(":memory:");
  const dataProvider = createTestDataProvider(chain ? { getOptionsChain: async () => chain } : {});
  const marketData = chain ? new MarketDataCoordinator(dataProvider) : null;
  if (marketData) setSharedMarketDataCoordinator(marketData);
  const tickerRepository = new TickerRepository(persistence.tickers);
  const pluginRegistry = new PluginRegistry(dataProvider, tickerRepository, persistence);
  pluginRegistry.bindHost({ getConfig: () => store.getState().config });
  cleanup = () => {
    if (marketData) {
      setSharedMarketDataCoordinator(null);
      marketData.destroy();
    }
    pluginRegistry.destroy();
    persistence.close();
  };
  await pluginRegistry.register({ id: "navigation-test", name: "Navigation", version: "1.0.0", panes: [
    chain ? { id: "options-chain", name: "OMON", component: OptionsView, defaultPosition: "right" }
      : { id: "navigation", name: "Navigation", component: Pane, defaultPosition: "right" },
    { id: "other", name: "Other", component: () => <Text>Other pane</Text>, defaultPosition: "right" },
  ] });
  function Workspace() {
    const commandBarOpen = useAppSelector((current) => current.commandBarOpen);
    return <Box flexDirection="column" width="100%" height="100%">
      <Header />
      <Shell pluginRegistry={pluginRegistry} />
      {commandBarOpen && <CommandBar dataProvider={dataProvider} tickerRepository={tickerRepository}
        pluginRegistry={pluginRegistry} quitApp={noop} />}
    </Box>;
  }
  await tui.render(<AppContext value={store}><TestDialogProvider><Workspace /></TestDialogProvider></AppContext>);
  await tui.renderFrames();
  return { store, switches };
}

test("h/l switch primary tabs, braces switch the outer nested strip, and Ctrl+PageUp/Down switch stacked panes", async () => {
  const { store, switches } = await renderWorkspace();
  const nextTabs = getPaneFooter("nav")?.menu.filter((item) => item.type !== "divider" && item.label === "Next Tab");
  expect(nextTabs).toHaveLength(1);
  for (const key of ["l", "h", "}", "{", ")", "("]) await press(key);
  expect(switches).toEqual(["history", "overview", "calendar", "results", "bills", "all"]);
  await press("\x1b[6;5~");
  expect(store.getState().focusedPaneId).toBe("second");
  expect(tui.frame()).toContain("Other pane");
  await press("\x1b[5;5~");
  expect(store.getState().focusedPaneId).toBe("nav");
  expect(switches).toHaveLength(6);
});

test.each([true, false])("a nested tab strip respects keyboardNavigation=%s", async (keyboardNavigation) => {
  const { switches } = await renderWorkspace(undefined, keyboardNavigation);
  await press("l");
  expect(switches).toEqual(keyboardNavigation ? ["calendar"] : []);
});

test.each(["command bar", "pane search", "query bar", "order ticket"] as const)("navigation keys type normally in the %s", async (editor) => {
  const { switches } = await renderWorkspace(editor === "command bar" ? undefined : editor);
  if (editor === "command bar") {
    await tui.clickFrameText("Search or run a command");
    await tui.renderFrames();
  } else if (editor === "pane search") {
    await tui.clickFrameText("Pane search");
    await tui.renderFrames();
  } else {
    await press(editor === "query bar" ? "/" : "\t");
  }
  expect(tui.setup().renderer.currentFocusedEditor).not.toBeNull();
  for (const key of editorKeys) await press(key);
  expect(tui.setup().renderer.currentFocusedEditor?.editBuffer.getText()).toBe(editorKeys);
  expect(switches).toEqual([]);
});

test("the order quantity editor receives navigation keys without changing any view", async () => {
  const { switches } = await renderWorkspace("order quantity");
  const field = tui.setup().renderer.currentFocusedEditor;
  const quantity = String(broker.draft.quantity);
  expect(field?.editBuffer.getText()).toBe(quantity);
  for (const key of editorKeys) await press(key);
  expect(field?.editBuffer.getText()).toBe(quantity + editorKeys);
  expect(switches).toEqual([]);
});

test("the pane menu keeps Alt+Down from stepping the focused option chain's expiry", async () => {
  const first = Date.UTC(2035, 0, 19) / 1000;
  const next = Date.UTC(2035, 1, 16) / 1000;
  const { store } = await renderWorkspace(undefined, undefined, {
    underlyingSymbol: "AAPL", expirationDates: [first, next], calls: [], puts: [],
  });
  const expiry = () => store.getState().config.layout.instances.find((pane) => pane.instanceId === "nav")?.settings?.expiration;
  const altDown = "\x1b[1;3B";
  await tui.waitForFrameToContain(formatExpDate(next));
  await press(altDown);
  expect(expiry()).toBe(next);
  await press("[");
  expect(expiry()).toBe(first);
  await press(".");
  expect(tui.frame()).toContain("Next Expiry");
  expect(store.getState().focusedPaneId).toBe("nav");
  await press(altDown);
  expect(expiry()).toBe(first);
});

test("brackets reorder a searchable multi-select while its filter has focus", async () => {
  const changes: string[][] = [];
  await tui.render(<MultiSelectDialogContent title="Pick columns" ordered searchable dismiss={noop}
    options={[{ value: "alpha", label: "Alpha" }, { value: "beta", label: "Beta" }]}
    selectedValues={["alpha", "beta"]} onChange={(values) => { changes.push(values); }} />);
  await tui.renderFrames();
  const filter = tui.setup().renderer.currentFocusedEditor;
  await press("a");
  expect(filter?.editBuffer.getText()).toBe("a");
  await press("]");
  await press("[");
  expect(changes).toEqual([["beta", "alpha"], ["alpha", "beta"]]);
  expect(tui.setup().renderer.currentFocusedEditor).toBe(filter);
  expect(filter?.editBuffer.getText()).toBe("a");
});
