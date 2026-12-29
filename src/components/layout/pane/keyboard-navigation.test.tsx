import { afterEach, describe, expect, jest, test } from "bun:test";
import { Window } from "happy-dom";
import { createRoot } from "react-dom/client";
import { act, useCallback, useEffect, useState, type ComponentType, type ReactNode } from "react";
import { KeybindingsProvider, resolveKeybindings } from "../../../app/keybindings";
import { AppPersistence } from "../../../data/app-persistence";
import { TickerRepository } from "../../../data/ticker-repository";
import { MarketDataCoordinator, setSharedMarketDataCoordinator } from "../../../market-data/coordinator";
import { createDemoBroker } from "../../../plugins/builtin/broker/broker-trading/test-fixture";
import { BrokerTicketView } from "../../../plugins/builtin/broker/broker-trading/ticket";
import { OptionsView } from "../../../plugins/builtin/derivatives/options/view";
import { NewsArticleStackView } from "../../../plugins/builtin/markets/news/wire/news/table";
import { PluginRegistry } from "../../../plugins/registry";
import { createOpenTuiTestHarness, TestDialogProvider } from "../../../renderers/opentui/test-utils";
import { FINANCIAL_SECTIONS } from "../../../plugins/builtin/equities/ticker-detail/financials/ratios";
import { ResolvedFinancialsTab } from "../../../plugins/builtin/equities/ticker-detail/financials/tab";
import { buildBrowserColumns, performanceColumnLayout, priorReturnColumns } from "../../../plugins/builtin/filings/thirteenf/model";
import { AppContext, appReducer, createInitialState, useAppDispatch, useAppSelector, type AppContextStoreValue } from "../../../state/app/context";
import { createStaticAppStore } from "../../../test-support/app-store";
import { createTestDataProvider } from "../../../test-support/data-provider";
import { createDefaultConfig } from "../../../types/config";
import type { FinancialStatement, OptionsChain, TickerFinancials } from "../../../types/financials";
import type { MarketNewsItem } from "../../../types/news-source";
import { getComposerCursorOffset, moveComposerCursorToOffset } from "../../../plugins/builtin/cloud/chat/content/composer-cursor";
import { WEB_CELL_HEIGHT, WEB_CELL_WIDTH } from "../../../theme/font-scale";
import type { InputRenderable, RendererHost, TextareaRenderable } from "../../../ui/host";
import { Box, Input, Text, Textarea } from "../../../ui";
import { formatExpDay } from "../../../utils/options";
import { CommandBar } from "../../command-bar/surface";
import { DataTableStackView } from "../../data-table/stack-view";
import { DataTableView } from "../../data-table/view";
import type { DataTableColumn } from "../../ui/data-table";
import { InputSearchBar } from "../../input-search-bar";
import { MultiSelectDialogContent } from "../../ui/multi-select/dialog";
import { QueryBar, useQueryBarSearch } from "../../ui/query-bar";
import { SegmentedControl } from "../../ui/toggle";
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

async function renderWorkspace(editor?: "pane search" | "query bar" | "order ticket" | "order quantity", nestedArrows?: boolean, chain?: OptionsChain, navPane?: ComponentType<{ focused: boolean; width: number }>,
  { actions, sideBySide }: { actions?: Record<string, string>; sideBySide?: boolean } = {}) {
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
        <ViewStrip choices={nestedChoices} focused={focused && !active} onSelect={record} keyboardNavigation={nestedArrows}>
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
    dockRoot: { kind: "split", axis: "horizontal", ratio: 0.5, ...(sideBySide ? {} : { tabs: { active: "nav" } }),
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
      : { id: "navigation", name: "Navigation", component: navPane ?? Pane, defaultPosition: "right" },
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
  const bindings = resolveKeybindings(actions ? { actions } : undefined, { host: "terminal" });
  await tui.render(<AppContext value={store}><KeybindingsProvider value={bindings}>
    <TestDialogProvider><Workspace /></TestDialogProvider>
  </KeybindingsProvider></AppContext>);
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

test("a letter and Enter the command bar gets before it can redraw run the row highlighted for the new text", async () => {
  let typeAhead: (keys: string) => void = noop;
  // Keys sent from an effect: the bar only draws the letter after it has the Enter too.
  function Typist() {
    const [keys, setKeys] = useState("");
    typeAhead = setKeys;
    useEffect(() => { if (keys) tui.setup().renderer.stdin.emit("data", Buffer.from(keys)); }, [keys]);
    return null;
  }
  const { store } = await renderWorkspace(undefined, undefined, undefined, Typist);
  const { fontSize } = store.getState().config;
  act(() => store.dispatch({ type: "SET_COMMAND_BAR", open: true, query: "" }));
  await tui.renderFrames();
  // The highlight moves to Decrease Font Size, the second row. "font" leads with Increase Font Size again.
  await press("f", "o", "n", "\x1b[B");
  await act(async () => typeAhead("t\r"));
  await tui.renderFrames();
  expect(store.getState().commandBarOpen).toBe(false);
  expect(store.getState().config.fontSize).toBeGreaterThan(fontSize);
});

describe("the marker on a strip's open option", () => {
  const sourceChoices = [{ value: "live", label: "Live" }, { value: "delayed", label: "Delayed" }];
  /** The main tabs, two nested strips, and two the pairs do not reach: a third nested one and a form field. */
  let openDetail = noop;
  function MarkedPane({ focused }: { focused: boolean }) {
    const [detailOpen, setDetailOpen] = useState(false);
    openDetail = () => setDetailOpen(true);
    return <Box flexDirection="column">
      <ViewStrip choices={tabChoices} focused={focused} onSelect={noop} />
      <NestedPaneTabs>
        <ViewStrip choices={nestedChoices} focused={focused} onSelect={noop}>
          <NestedPaneTabs>
            <ViewStrip choices={maturityChoices} focused={focused && !detailOpen} onSelect={noop} />
            <QueryBar width={50} view={{ value: "live", options: sourceChoices, onChange: noop }} />
          </NestedPaneTabs>
        </ViewStrip>
      </NestedPaneTabs>
      <SegmentedControl options={[{ value: "buy", label: "Buy" }, { value: "sell", label: "Sell" }]} value="buy" onChange={noop} />
    </Box>;
  }
  const open = () => tui.frame().match(/[[{(<](?:Overview|History|Results|Calendar|All|Bills|Live|Delayed|Buy|Sell)[\]})>]/g);

  test("names the pair that moves each strip, and holds still as the focus leaves and returns", async () => {
    const { store } = await renderWorkspace(undefined, undefined, undefined, MarkedPane, { sideBySide: true });
    const focus = async (paneId: string) => {
      act(() => store.dispatch({ type: "FOCUS_PANE", paneId }));
      await tui.renderFrames();
    };
    expect(open()).toEqual(["[Overview]", "{Results}", "(All)", "[Live]", "[Buy]"]);
    const cells = tui.frame().split("\n").find((line) => line.includes("Results"))!.indexOf("Calendar");
    await press("}");
    expect(open()).toEqual(["[Overview]", "{Calendar}", "(All)", "[Live]", "[Buy]"]);
    expect(tui.frame().split("\n").find((line) => line.includes("Results"))!.indexOf("Calendar")).toBe(cells);
    await press(")");
    const moved = ["[Overview]", "{Calendar}", "(Bills)", "[Live]", "[Buy]"];
    expect(open()).toEqual(moved);
    await focus("second");
    expect(open()).toEqual(moved);
    // The marker stays; the keys went with the focus.
    await press("}", ")");
    expect(open()).toEqual(moved);
    await focus("nav");
    expect(open()).toEqual(moved);
    await press("}");
    expect(open()).toEqual(["[Overview]", "{Results}", "(Bills)", "[Live]", "[Buy]"]);
    // A detail the pane opens over a strip takes its pair, which goes to the next one, focused or not.
    await act(async () => openDetail());
    await tui.renderFrames();
    const detail = ["[Overview]", "{Results}", "[Bills]", "(Live)", "[Buy]"];
    expect(open()).toEqual(detail);
    await focus("second");
    expect(open()).toEqual(detail);
  });

  test.each([
    ["swapped pairs", { "navigate-prev-view": "(", "navigate-next-view": ")", "navigate-prev-subview": "{", "navigate-next-subview": "}" }, ")", "(Calendar)", "{All}"],
    ["another bracket pair", { "navigate-prev-view": "<", "navigate-next-view": ">" }, ">", "<Calendar>", "(All)"],
    ["keys that are no brackets", { "navigate-prev-view": "Alt+B", "navigate-next-view": "Alt+N" }, "\x1bn", "[Calendar]", "(All)"],
    ["a broken pair", { "navigate-next-subview": "]" }, "}", "{Calendar}", "[All]"],
  ])("follows %s", async (_name, actions, key, nested, third) => {
    await renderWorkspace(undefined, undefined, undefined, MarkedPane, { actions });
    await press(key);
    expect(open()).toEqual(["[Overview]", nested, third, "[Live]", "[Buy]"]);
  });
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
  // A strip's marker holds still while the field has the keys.
  if (editor !== "command bar") expect(tui.frame()).toContain("{Results}");
});

test("reopening a query with wide characters places the caret at the end", async () => {
  await renderWorkspace("query bar");
  await press("/");
  await press("A", "股", "B");
  const field = () => tui.setup().renderer.currentFocusedEditor;
  expect(field()?.editBuffer.getText()).toBe("A股B");
  await press("\r");
  await press("/");
  await press("\x15"); // Ctrl+U deletes through the caret.
  expect(field()?.editBuffer.getText()).toBe("");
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
  await tui.waitForFrameToContain(formatExpDay(next));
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

test("news listed by day steps over its day headers, opens stories only, and shows the first header again at the top", async () => {
  const articles = [
    ["tue-b", "2026-12-22T17:00:00Z"], ["tue-a", "2026-12-22T09:00:00Z"], ["mon-b", "2026-12-21T17:00:00Z"], ["mon-a", "2026-12-21T09:00:00Z"],
  ].map(([id, at]) => ({ id, title: `Story ${id}`, source: "Wire", publishedAt: new Date(at!), tickers: [], topics: [], categories: [], importance: 1 }) as unknown as MarketNewsItem);
  const opened: string[] = [];
  function News({ focused, width }: { focused: boolean; width: number }) {
    const [selectedArticleId, setSelectedArticleId] = useState<string | null>(null);
    return <Box height={5} width={width}>
      <NewsArticleStackView articles={articles} groupByDay focused={focused} width={width} columns={["time", "source", "title"]}
        selectedArticleId={selectedArticleId} setSelectedArticleId={setSelectedArticleId}
        sortPreference={{ columnId: "time", direction: "desc" }} setSortPreference={noop}
        onOpenArticle={(article) => opened.push(article.id)} detailOpen={false} detailContent={null} onBack={noop} emptyStateTitle="No news" />
    </Box>;
  }
  await renderWorkspace(undefined, undefined, undefined, News);
  await tui.waitForFrameToContain("Tue 22 Dec 2026");
  const [down, up, enter] = ["\x1b[B", "\x1b[A", "\r"];
  await press(enter);
  for (const key of [down, down, enter, down, down, enter]) await press(key);
  expect(opened).toEqual(["tue-b", "mon-b", "mon-a"]);
  await tui.waitForFrameToContain("Story mon-a");
  expect(tui.frame()).not.toContain("Tue 22 Dec 2026");
  for (const key of [up, up, up, up, enter]) await press(key);
  expect(opened.at(-1)).toBe("tue-b");
  await tui.waitForFrameToContain("Tue 22 Dec 2026");
});

describe("periods with the newest on the right", () => {
  const shiftLeft = "\x1b[1;2D";
  const shiftRight = "\x1b[1;2C";
  // The header's hints, at their shortest.
  const EARLIER = "⇧←";
  const LATER = "⇧→";
  const quarterEnds = ["2024-09-30", "2024-12-31", "2025-03-31", "2025-06-30", "2025-09-30", "2025-12-31", "2026-03-31", "2026-06-30"];
  const quarterly = (count: number) => ({
    annualStatements: [],
    quarterlyStatements: quarterEnds.slice(-count).map((date, index): FinancialStatement => ({
      date, currency: "USD", totalRevenue: (100 + index * 10) * 1e6, grossProfit: (40 + index * 5) * 1e6,
      operatingIncome: (20 + index * 3) * 1e6, netIncome: (10 + index * 2) * 1e6,
    })),
    priceHistory: [],
  }) as TickerFinancials;
  // 90 columns hold four of the six quarters the pane shows.
  const financialsPane = (financials: TickerFinancials) => ({ focused }: { focused: boolean; width: number }) => (
    <Box width={90} flexGrow={1}><ResolvedFinancialsTab focused={focused} width={90} financials={financials} /></Box>
  );
  const setSide = (store: AppContextStoreValue, side: "left" | "right") => {
    const { newestPeriod: _, ...config } = store.getState().config;
    act(() => store.dispatch({ type: "SET_CONFIG", config: side === "right" ? { ...config, newestPeriod: "right" } : config }));
  };
  const subTab = (store: AppContextStoreValue) => store.getState().paneState.nav?.financialSubTab ?? FINANCIAL_SECTIONS[0]!.key;

  test("FA keeps Shift+arrows on its statements with the newest first, steps its quarters with them on the right, and opens on its first column back on the left", async () => {
    const { store } = await renderWorkspace(undefined, undefined, undefined, financialsPane(quarterly(8)));
    await tui.waitForFrameToContain(LATER);
    // Newest first, as before the setting: Shift with an arrow steps the statements, whatever the table holds.
    await press(shiftRight);
    expect(subTab(store)).toBe(FINANCIAL_SECTIONS[1]!.key);
    await press(shiftLeft);
    expect(subTab(store)).toBe(FINANCIAL_SECTIONS[0]!.key);

    setSide(store, "right");
    await tui.waitForFrameToContain(EARLIER);
    expect(tui.frame()).not.toContain(LATER);
    await press(shiftLeft);
    expect(subTab(store)).toBe(FINANCIAL_SECTIONS[0]!.key);
    expect(tui.frame()).toContain(LATER);
    await press(shiftRight);
    await press(shiftRight);
    expect(tui.frame()).not.toContain(LATER);

    // Back on the left from its end, it opens on its first column, the newest period, not past it.
    setSide(store, "left");
    await tui.waitForFrameToContain(LATER);
    expect(tui.frame()).not.toContain(EARLIER);
    expect(subTab(store)).toBe(FINANCIAL_SECTIONS[0]!.key);
  });

  test("FA with the newest on the right steps its statements on Shift+arrows when every quarter fits", async () => {
    const { store } = await renderWorkspace(undefined, undefined, undefined, financialsPane(quarterly(2)));
    setSide(store, "right");
    await tui.renderFrames();
    expect(tui.frame()).not.toContain(EARLIER);
    await press(shiftRight);
    expect(subTab(store)).toBe(FINANCIAL_SECTIONS[1]!.key);
  });

  test("13F's performance list opens on its newest quarter in a narrow terminal and steps back to older ones", async () => {
    const history = ["Q4 2025", "Q3 2025", "Q2 2025", "Q1 2025", "Q4 2024", "Q3 2024", "Q2 2024", "Q1 2024"].map((quarter) => ({ quarter }));
    const funds = [{ id: "a", name: "ALPHA FUND" }, { id: "b", name: "BETA FUND" }];
    function Performance({ focused, width }: { focused: boolean; width: number }) {
      const columns = [...buildBrowserColumns().filter((column) => column.id !== "rows" && column.id !== "filed"), ...priorReturnColumns(history, true)];
      const layout = performanceColumnLayout(columns, true);
      return <DataTableStackView focused={focused} detailOpen={false} onBack={noop} detailContent={null} rootWidth={width}
        columns={columns} openAtEnd={layout.openAtEnd} columnDropOrder={layout.columnDropOrder} columnReorder={false}
        items={funds} getItemKey={(row) => row.id} selection={{ kind: "index", selectedIndex: 0, onChange: noop }}
        renderCell={(row, column) => ({ text: column.id === "fund" ? row.name : column.id.startsWith("return") ? "1.0%" : row.id })} />;
    }
    jest.useFakeTimers();
    try {
      await renderWorkspace(undefined, undefined, undefined, Performance);
      await tui.waitForFrameToContain("Q4 2025");
      expect(tui.frame()).toContain(EARLIER);
      expect(tui.frame()).toContain("ALPHA FUND");
      expect(tui.frame()).not.toContain("CIK");
      await press(shiftLeft);
      expect(tui.frame()).toContain(LATER);
      await act(async () => { jest.advanceTimersByTime(450); });
      await tui.renderFrames();
      expect(tui.frame()).toContain(LATER);
    } finally {
      jest.useRealTimers();
    }
  });

  test("on the desktop, Shift+Left draws the periods its fit left out, Shift+Right from where its steps stop fits it again, and back on the left it opens on its first column", async () => {
    // A 24-cell label and six 12-cell periods in a 77-cell body: past the frozen label the steps stop at 26 cells, one
    // short of how far the body scrolls.
    const viewportCells = 77;
    const columns: DataTableColumn[] = [
      { id: "metric", label: "Metric", width: 24, align: "left" },
      ...["Q1", "Q2", "Q3", "Q4", "Q5", "Q6"].map((label) => ({ id: label, label, width: 12, align: "right" as const })),
    ];
    const page = new Window({ width: 1200, height: 800 });
    const globals = ["window", "document", "HTMLElement", "Element", "Node", "navigator", "KeyboardEvent", "getComputedStyle",
      "requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT"] as const;
    const saved = Object.fromEntries(globals.map((key) => [key, (globalThis as Record<string, unknown>)[key]]));
    // No layout in happy-dom: the body is `viewportCells` wide, its content as wide as the table sets it, and a scroll
    // stops at its far edge, as a browser's does.
    const isBody = (element: HTMLElement) => element.getAttribute("data-gloom-role") === "data-table-body-scroll";
    const contentWidth = (element: HTMLElement) => parseFloat(element.querySelector<HTMLElement>('[data-gloom-role="data-table-scroll-content"]')?.style.width ?? "") || 0;
    const lefts = new WeakMap<HTMLElement, number>();
    Object.defineProperties(page.HTMLElement.prototype, {
      clientWidth: { configurable: true, get(this: HTMLElement) { return isBody(this) ? viewportCells * WEB_CELL_WIDTH : 0; } },
      clientHeight: { configurable: true, get(this: HTMLElement) { return isBody(this) ? 12 * WEB_CELL_HEIGHT : 0; } },
      scrollWidth: { configurable: true, get(this: HTMLElement) { return isBody(this) ? Math.max(this.clientWidth, contentWidth(this)) : 0; } },
      scrollLeft: { configurable: true, get(this: HTMLElement) { return lefts.get(this) ?? 0; },
        set(this: HTMLElement, value: number) { lefts.set(this, Math.max(0, Math.min(value, this.scrollWidth - this.clientWidth))); } },
    });
    Object.assign(globalThis, {
      window: page, document: page.document, HTMLElement: page.HTMLElement, Element: page.Element, Node: page.Node,
      navigator: page.navigator, KeyboardEvent: page.KeyboardEvent, getComputedStyle: page.getComputedStyle.bind(page),
      requestAnimationFrame: (run: FrameRequestCallback) => setTimeout(() => run(0), 0),
      cancelAnimationFrame: (id: number) => clearTimeout(id),
      ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    // The DOM host listens on the page's window as it loads.
    const { createDomUiHost } = await import("../../../renderers/dom/dom-ui-host");
    const { DomHostProviders } = await import("../../../renderers/dom/dom-host-providers");
    const container = page.document.createElement("div");
    page.document.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);
    cleanup = () => {
      act(() => root.unmount());
      Object.assign(globalThis, saved);
      void page.happyDOM.close();
    };
    const renderer = { requestExit: noop, openExternal: async () => {}, copyText: async () => {}, readText: async () => "", notify: noop } as RendererHost;
    const store = createStaticAppStore(createInitialState(createDefaultConfig(":memory:")));
    const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    const draw = async (openAtEnd: boolean) => {
      act(() => root.render(<DomHostProviders ui={createDomUiHost("darwin")} renderer={renderer}>
        <AppContext value={store}>
          <DataTableView<{ id: string }> focused openAtEnd={openAtEnd} showHorizontalScrollbar columns={columns}
            items={[{ id: "Revenue" }, { id: "Net income" }]} getItemKey={(row) => row.id}
            selection={{ kind: "index", selectedIndex: 0, onChange: noop }}
            renderCell={(row, column) => ({ text: column.id === "metric" ? row.id : "1.0" })} />
        </AppContext>
      </DomHostProviders>));
      await settle();
    };
    const pressKey = async (key: string) => {
      act(() => { page.dispatchEvent(new page.KeyboardEvent("keydown", { key, shiftKey: true, bubbles: true })); });
      await settle();
    };
    const headers = () => [...page.document.querySelectorAll('[data-gloom-role="data-table-header-cell"]')].map((cell) => cell.textContent);
    const body = () => page.document.querySelector('[data-gloom-role="data-table-body-scroll"]') as unknown as HTMLElement;
    const scrolledCells = () => body().scrollLeft / WEB_CELL_WIDTH;

    const fitted = ["METRIC", "Q4", "Q5", "Q6"];
    await draw(true);
    expect(headers()).toEqual(fitted);
    await pressKey("ArrowLeft");
    expect(headers()).toEqual(["METRIC", "Q1", "Q2", "Q3", "Q4", "Q5", "Q6"]);
    // Shift+Right takes it to where its steps stop beside the frozen label, short of the far edge.
    for (let press = 0; press < 3 && scrolledCells() !== 26; press += 1) await pressKey("ArrowRight");
    expect(scrolledCells()).toBe(26);
    expect((body().scrollWidth - body().clientWidth) / WEB_CELL_WIDTH).toBeGreaterThan(26);
    // Back on the left, it opens on its first column, not where its end left it.
    await draw(false);
    expect(scrolledCells()).toBe(0);
    await draw(true);
    expect(scrolledCells()).toBe(26);
    // From there, the next Shift+Right fits it again.
    await pressKey("ArrowRight");
    expect(headers()).toEqual(fitted);
  });
});

// A terminal edit buffer counts its caret in cells, two for a wide character, so a string index is not an offset.
test("the command bar cuts at the caret after wide characters", async () => {
  await renderWorkspace();
  await tui.clickFrameText("Search or run a command");
  await tui.renderFrames();
  const field = () => tui.setup().renderer.currentFocusedEditor!;
  await press("股", "市", "行", "情");
  await press("\x1b[D"); // Left
  await press("\x15"); // Ctrl+U deletes up to the caret.
  expect(field().editBuffer.getText()).toBe("情");
  expect(field().cursorOffset).toBe(0);
});

test("a prefilled field and a composer draft put the caret after the same wide characters", async () => {
  let input = null as InputRenderable | null;
  let composer = null as TextareaRenderable | null;
  const fields = (value: string) => <Box flexDirection="column">
    <Input ref={(node: InputRenderable | null) => { input = node; }} value={value} />
    <Textarea ref={(node: TextareaRenderable | null) => { composer = node; }} />
  </Box>;
  await tui.render(fields("股市"));
  await tui.renderFrames();
  expect(input!.cursorOffset).toBe(4);
  await act(async () => tui.render(fields("股市行情")));
  await tui.renderFrames();
  expect(input!.cursorOffset).toBe(8);

  const draft = "股市\n行情 @al 再";
  composer!.setText!(draft);
  moveComposerCursorToOffset(composer!, draft, draft.indexOf(" 再"));
  expect(composer!.cursorOffset).toBe(13); // four cells, a line break, four cells, then " @al"
  expect(getComposerCursorOffset(composer!, draft)).toBe(draft.indexOf(" 再"));
});
