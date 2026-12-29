import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { act } from "react";
import type { PluginRegistry } from "../plugins/registry";
import { TestDialogProvider, createOpenTuiTestHarness, type TestKeyEvent } from "../renderers/opentui/test-utils";
import { createInitialState, type AppAction, type AppState } from "../state/app/context";
import { cloneLayout, createDefaultConfig, type KeybindingsConfig } from "../types/config";
import type { ReleaseInfo } from "../updater";
import { useAppGlobalShortcuts } from "./global-shortcuts";
import { resolveKeybindings } from "./keybindings";
import { ONE_SHOT_COOLDOWN_MS } from "../utils/one-shot";
import { KEY_GRACE_MS } from "../utils/keyboard";
import { ManualLotConflictDialogHost } from "../components/sync-conflict-dialog";
import { cloudSyncController } from "../sync/controller";
import type { ManualLotConflict } from "../sync/manual-lot-conflicts";

const tui = createOpenTuiTestHarness({ width: 40, height: 8 });

function createRegistry(
  shortcutExecute?: () => void,
  onShowPane?: (paneId: string) => void,
): PluginRegistry {
  return {
    shortcuts: new Map(shortcutExecute
      ? [["test-shortcut", { id: "test-shortcut", key: "x", execute: shortcutExecute }]]
      : []),
    panes: new Map([
      ["portfolio-list", {}],
      ["ticker-research", {}],
      ["chat", {}],
      ["help", {}],
    ]),
    commands: new Map(),
    paneTemplates: new Map(),
    getPluginPaneIds: () => [],
    getShortcutPluginId: () => null,
    showPane: onShowPane ?? (() => {}),
  } as unknown as PluginRegistry;
}

function ShortcutHarness({
  dispatch,
  focusedTickerSymbol = null,
  pluginRegistry,
  refreshTicker = () => {},
  restartToApplyUpdate = () => {},
  startUpdate = () => {},
  state,
}: {
  dispatch: (action: AppAction) => void;
  focusedTickerSymbol?: string | null;
  pluginRegistry: PluginRegistry;
  refreshTicker?: (symbol: string, exchange?: string, tickerOverride?: any, priority?: number) => void;
  restartToApplyUpdate?: () => void;
  startUpdate?: (release: ReleaseInfo) => void;
  state: AppState;
}) {
  useAppGlobalShortcuts({
    dispatch,
    focusedTickerSymbol,
    isDetachedWindow: false,
    keybindings: resolveKeybindings(state.config.keybindings),
    pluginRegistry,
    refreshTicker,
    restartToApplyUpdate,
    startUpdate,
    state,
  });
  return <text>ready</text>;
}

function stateWithKeybindings(suffix: string, keybindings: KeybindingsConfig, options: Partial<AppState> = {}): AppState {
  const config = createDefaultConfig(`/tmp/gloomberb-global-shortcuts-${suffix}`);
  config.keybindings = keybindings;
  return { ...createInitialState(config), ...options };
}

async function renderHarness(
  state: AppState,
  registry: PluginRegistry,
  dispatch: (action: AppAction) => void,
  options: {
    focusedTickerSymbol?: string | null;
    refreshTicker?: (symbol: string, exchange?: string, tickerOverride?: any, priority?: number) => void;
    restartToApplyUpdate?: () => void;
    startUpdate?: (release: ReleaseInfo) => void;
  } = {},
) {
  await tui.render(
    <TestDialogProvider>
      <ShortcutHarness
        dispatch={dispatch}
        focusedTickerSymbol={options.focusedTickerSymbol}
        pluginRegistry={registry}
        refreshTicker={options.refreshTicker}
        restartToApplyUpdate={options.restartToApplyUpdate}
        startUpdate={options.startUpdate}
        state={state}
      />
    </TestDialogProvider>,
  );
  await act(async () => {
    await tui.setup().renderOnce();
  });
}

/** The OpenTUI input host derives `targetEditable` from the focused editor. */
function focusEditor() {
  Object.defineProperty(tui.setup().renderer, "currentFocusedEditor", {
    configurable: true,
    get: () => ({}),
  });
}

const emitKeypress = (event: TestKeyEvent) => tui.emitKeypress(event, { trackPropagation: true });

describe("useAppGlobalShortcuts", () => {
  // The open bar moves its selection on Ctrl+P, so that chord must reach it.
  test("leaves Ctrl-P to the open command bar and still closes it with Ctrl-K", async () => {
    const actions: AppAction[] = [];
    const state = { ...createInitialState(createDefaultConfig("/tmp/gloomberb-global-shortcuts-open-bar")), commandBarOpen: true };
    await renderHarness(state, createRegistry(), (action) => actions.push(action));

    const up = await emitKeypress({ name: "p", ctrl: true });
    expect(actions).toEqual([]);
    expect(up.defaultPrevented).toBe(false);

    await emitKeypress({ name: "k", ctrl: true });
    expect(actions).toEqual([{ type: "TOGGLE_COMMAND_BAR" }]);
  });

  test("U retries a failed self-update", async () => {
    const started: string[] = [];
    const release = { version: "9.9.9", updateAction: { kind: "self" } } as unknown as ReleaseInfo;
    const failed = {
      ...createInitialState(createDefaultConfig("/tmp/gloomberb-global-shortcuts-update")),
      updateAvailable: release,
      updateProgress: { phase: "error" as const, error: "network" },
    };
    await renderHarness(failed, createRegistry(), () => {}, { startUpdate: (next) => started.push(next.version) });

    const retry = await emitKeypress({ name: "u" });
    expect(started).toEqual(["9.9.9"]);
    expect(retry.defaultPrevented).toBe(true);
  });

  test("U restarts into a downloaded desktop update, and does nothing for a terminal one", async () => {
    let restarts = 0;
    const config = createDefaultConfig("/tmp/gloomberb-global-shortcuts-restart");
    const desktopReady = { ...createInitialState(config), updateProgress: { phase: "ready" as const, canRestart: true } };
    await renderHarness(desktopReady, createRegistry(), () => {}, { restartToApplyUpdate: () => { restarts += 1; } });

    const restart = await emitKeypress({ name: "u" });
    expect(restarts).toBe(1);
    expect(restart.defaultPrevented).toBe(true);

    // The terminal binary is swapped in already: nothing to press.
    const terminalReady = { ...createInitialState(config), updateProgress: { phase: "ready" as const } };
    await renderHarness(terminalReady, createRegistry(), () => {}, { restartToApplyUpdate: () => { restarts += 1; } });
    const ignored = await emitKeypress({ name: "u" });
    expect(restarts).toBe(1);
    expect(ignored.defaultPrevented).toBe(false);
  });

  test("a rebound action answers to its new key and not the old one", async () => {
    const actions: AppAction[] = [];
    const state = stateWithKeybindings("rebound", {
      actions: { "ticker-search": "Ctrl+Shift+S", "command-bar": "Ctrl+Shift+P", help: null },
    });
    const openedPanes: string[] = [];
    await renderHarness(state, createRegistry(undefined, (paneId) => openedPanes.push(paneId)), (action) => actions.push(action));

    const oldKey = await emitKeypress({ name: "`" });
    expect(actions).toEqual([]);
    expect(oldKey.defaultPrevented).toBe(false);

    await emitKeypress({ name: "s", ctrl: true, shift: true });
    expect(actions).toEqual([{
      type: "SET_COMMAND_BAR",
      open: true,
      query: "",
      launch: { kind: "ticker-search", query: "" },
    }]);

    await emitKeypress({ name: "p", ctrl: true });
    expect(actions).toHaveLength(1);
    await emitKeypress({ name: "p", ctrl: true, shift: true });
    expect(actions[1]).toEqual({ type: "TOGGLE_COMMAND_BAR" });

    const help = await emitKeypress({ name: "?", shift: true });
    expect(openedPanes).toEqual([]);
    expect(help.defaultPrevented).toBe(false);
  });

  test("a command binding opens the bar with the text to run, unless the bar or a dialog owns the keyboard", async () => {
    const actions: AppAction[] = [];
    const state = stateWithKeybindings("command", { commands: { "Alt+1": "DES AAPL" } });
    await renderHarness(state, createRegistry(), (action) => actions.push(action));

    const event = await emitKeypress({ name: "1", alt: true });

    expect(actions).toEqual([{
      type: "SET_COMMAND_BAR",
      open: true,
      query: "DES AAPL",
      launch: { kind: "run-query", query: "DES AAPL" },
    }]);
    expect(event.defaultPrevented).toBe(true);
    expect(event.propagationStopped).toBe(true);
  });

  test("a Control command binding yields to the editor while text is being typed", async () => {
    const actions: AppAction[] = [];
    const state = stateWithKeybindings("command-typing", { commands: { "Ctrl+N": "NEWS", F5: "NEWS" } }, { inputCaptured: true });
    await renderHarness(state, createRegistry(), (action) => actions.push(action));

    const ctrl = await emitKeypress({ name: "n", ctrl: true });
    expect(actions).toEqual([]);
    expect(ctrl.defaultPrevented).toBe(false);

    await emitKeypress({ name: "f5" });
    expect(actions).toEqual([{
      type: "SET_COMMAND_BAR",
      open: true,
      query: "NEWS",
      launch: { kind: "run-query", query: "NEWS" },
    }]);
  });

  test("Ctrl+Z and Ctrl+Shift+Z restore and redo the layout, except while text is being typed", async () => {
    const actions: AppAction[] = [];
    await renderHarness(stateWithKeybindings("layout-undo", {}), createRegistry(), (action) => actions.push(action));

    const undo = await emitKeypress({ name: "z", ctrl: true });
    await emitKeypress({ name: "z", ctrl: true, shift: true });
    expect(actions).toEqual([{ type: "UNDO_LAYOUT" }, { type: "REDO_LAYOUT" }]);
    expect(undo.defaultPrevented).toBe(true);
  });

  test("Ctrl+Z stays with the editor while a field has the keyboard", async () => {
    const actions: AppAction[] = [];
    await renderHarness(
      stateWithKeybindings("layout-undo-typing", {}, { inputCaptured: true }),
      createRegistry(),
      (action) => actions.push(action),
    );

    const event = await emitKeypress({ name: "z", ctrl: true });
    expect(actions).toEqual([]);
    expect(event.defaultPrevented).toBe(false);
  });

  test("a plugin shortcut honours its override", async () => {
    let executed = 0;
    const state = stateWithKeybindings("plugin-override", { actions: { "plugin:test-shortcut": "Alt+X" } });
    await renderHarness(state, createRegistry(() => { executed += 1; }), () => {});

    await emitKeypress({ name: "x" });
    expect(executed).toBe(0);
    await emitKeypress({ name: "x", alt: true });
    expect(executed).toBe(1);
  });

  function baseState(options: Partial<AppState> = {}): AppState {
    return { ...createInitialState(createDefaultConfig("/tmp/gloomberb-global-shortcuts")), ...options };
  }

  function layoutState(options: Partial<AppState> = {}): AppState {
    const config = createDefaultConfig("/tmp/gloomberb-global-shortcuts-layouts");
    config.layouts = [
      { name: "One", layout: cloneLayout(config.layout) },
      { name: "Two", layout: cloneLayout(config.layout) },
      { name: "Three", layout: cloneLayout(config.layout) },
    ];
    config.activeLayoutIndex = 0;
    return { ...createInitialState(config), ...options };
  }

  test.each(['"', '«', '»', '(', ')'])("a direct layout binding accepts the Bépo symbol %s", async (symbol) => {
    const symbols = ['"', '«', '»', '(', ')'];
    const index = symbols.indexOf(symbol);
    const state = layoutState();
    while (state.config.layouts.length < 5) state.config.layouts.push({ name: `Layout ${state.config.layouts.length + 1}`, layout: cloneLayout(state.config.layout) });
    state.config.activeLayoutIndex = (index + 1) % 5;
    state.config.keybindings = { actions: { [`switch-layout-${index + 1}`]: `Ctrl+${symbol}` } };
    const actions: AppAction[] = [];
    await renderHarness(state, createRegistry(), (action) => actions.push(action));
    await emitKeypress({ name: symbol, sequence: symbol, ctrl: true });
    expect(actions).toEqual([{ type: "SWITCH_LAYOUT", index }]);
  });

  // A Bépo layout key with no modifier is a character the form types.
  test("a direct layout key a form could type stays with it, and one with Ctrl switches from it", async () => {
    const state = layoutState({ inputCaptured: true });
    state.config.keybindings = { actions: { "switch-layout-2": "«", "switch-layout-3": "Ctrl+»" } };
    const actions: AppAction[] = [];
    await renderHarness(state, createRegistry(), (action) => actions.push(action));
    const typed = await emitKeypress({ name: "«", sequence: "«" });
    expect(actions).toEqual([]);
    expect(typed.defaultPrevented).toBe(false);
    await emitKeypress({ name: "»", sequence: "»", ctrl: true });
    expect(actions).toEqual([{ type: "SWITCH_LAYOUT", index: 2 }]);
  });

  test("the original layout digit chords still switch layouts during app input capture", async () => {
    const actions: AppAction[] = [];
    await renderHarness(layoutState({ inputCaptured: true }), createRegistry(), (action) => actions.push(action));
    await emitKeypress({ name: "2", ctrl: true });
    await emitKeypress({ name: "2", super: true });
    await emitKeypress({ name: "2", alt: true });
    expect(actions).toEqual(Array.from({ length: 3 }, () => ({ type: "SWITCH_LAYOUT", index: 1 })));
  });

  function stateWithTicker(): AppState {
    const state = baseState();
    state.tickers.set("AAPL", {
      metadata: { ticker: "AAPL", exchange: "NASDAQ" },
    } as any);
    return state;
  }

  interface SingleKeyCase {
    name: string;
    state?: () => AppState;
    editorFocused?: boolean;
    key: TestKeyEvent;
    actions?: AppAction[];
    openedPanes?: string[];
    /** Whether the shortcut layer claims the key (default prevented and propagation stopped). */
    consumed: boolean;
  }

  const singleKeyCases: SingleKeyCase[] = [
    {
      name: "toggles the command bar with Ctrl-P",
      key: { name: "p", ctrl: true },
      actions: [{ type: "TOGGLE_COMMAND_BAR" }],
      consumed: true,
    },
    {
      name: "toggles the command bar with Ctrl-K",
      key: { name: "k", ctrl: true },
      actions: [{ type: "TOGGLE_COMMAND_BAR" }],
      consumed: true,
    },
    {
      name: "opens ticker search with backtick",
      key: { name: "`" },
      actions: [{ type: "SET_COMMAND_BAR", open: true, query: "", launch: { kind: "ticker-search", query: "" } }],
      consumed: true,
    },
    {
      name: "switches saved layouts with Ctrl-number",
      state: () => layoutState(),
      key: { name: "2", ctrl: true },
      actions: [{ type: "SWITCH_LAYOUT", index: 1 }],
      consumed: true,
    },
    // Browsers and the desktop webview report Cmd as meta; the OpenTUI host maps
    // the kitty `super` modifier onto the same field.
    {
      name: "switches saved layouts with the Cmd-number reported by web and kitty hosts",
      state: () => layoutState(),
      key: { name: "3", super: true },
      actions: [{ type: "SWITCH_LAYOUT", index: 2 }],
      consumed: true,
    },
    // A terminal without the kitty protocol never sends Ctrl with a digit, so Alt switches layouts too.
    {
      name: "switches layouts with Alt-number",
      state: () => layoutState(),
      key: { name: "2", alt: true },
      actions: [{ type: "SWITCH_LAYOUT", index: 1 }],
      consumed: true,
    },
    // The bar closes, as its own layout rows close it. Leaving the digit
    // unclaimed lets the desktop webview treat Cmd-digit as its own browser tab
    // shortcut, which navigates the app away.
    {
      name: "closes the command bar and switches layouts with a layout number",
      state: () => layoutState({ commandBarOpen: true }),
      key: { name: "2", ctrl: true },
      actions: [{ type: "SET_COMMAND_BAR", open: false }, { type: "SWITCH_LAYOUT", index: 1 }],
      consumed: true,
    },
    {
      name: "consumes primary-modifier numbers with only one layout",
      state: () => baseState({ commandBarOpen: true }),
      key: { name: "1", super: true },
      consumed: true,
    },
    // A field types nothing with Cmd or Ctrl and a digit, nor, in a terminal,
    // with Alt and a digit, so chat or a search keeps the layout keys working.
    {
      name: "switches layouts with Cmd-number from a focused text field",
      state: () => layoutState(),
      editorFocused: true,
      key: { name: "2", super: true },
      actions: [{ type: "SWITCH_LAYOUT", index: 1 }],
      consumed: true,
    },
    {
      name: "switches layouts with Alt-number from a focused terminal text field",
      state: () => layoutState(),
      editorFocused: true,
      key: { name: "3", alt: true },
      actions: [{ type: "SWITCH_LAYOUT", index: 2 }],
      consumed: true,
    },
    {
      name: "leaves a plain digit to a focused text field",
      state: () => layoutState(),
      editorFocused: true,
      key: { name: "2", sequence: "2" },
      consumed: false,
    },
    // Terminal fields move by word with Alt and a letter.
    {
      name: "leaves an Alt-letter command binding to a focused terminal text field",
      state: () => stateWithKeybindings("alt-letter-field", { commands: { "Alt+B": "NEWS" } }),
      editorFocused: true,
      key: { name: "b", alt: true },
      consumed: false,
    },
    // A function key types nothing.
    {
      name: "opens Help with F1 from a focused text field",
      editorFocused: true,
      key: { name: "f1" },
      openedPanes: ["help"],
      consumed: true,
    },
    {
      name: "does not run plain plugin shortcuts while input is captured",
      state: () => baseState({ inputCaptured: true }),
      key: { name: "x" },
      consumed: false,
    },
    {
      name: "opens Help with question mark after the command bar is closed",
      key: { name: "?", shift: true },
      openedPanes: ["help"],
      consumed: true,
    },
    {
      name: "does not open Help with question mark while using the command bar",
      state: () => baseState({ commandBarOpen: true }),
      key: { name: "?", shift: true },
      consumed: false,
    },
    {
      name: "does not open Help with question mark while typing",
      state: () => baseState({ inputCaptured: true }),
      key: { name: "?", shift: true },
      consumed: false,
    },
    {
      name: "cycles panes with Tab while input is captured",
      state: () => baseState({ inputCaptured: true }),
      key: { name: "tab" },
      actions: [{ type: "FOCUS_NEXT", paneOrder: ["portfolio-list:main", "chat:main", "ticker-detail:main"] }],
      consumed: true,
    },
    {
      name: "does not treat modified Shift-R as force refresh",
      state: stateWithTicker,
      key: { name: "r", ctrl: true, shift: true },
      consumed: false,
    },
  ];

  test.each(singleKeyCases)("$name", async (testCase) => {
    const actions: AppAction[] = [];
    const openedPanes: string[] = [];
    // Plugin shortcut runs and ticker refreshes; no single-key case expects either.
    const sideEffects: string[] = [];
    await renderHarness(
      testCase.state?.() ?? baseState(),
      createRegistry(() => sideEffects.push("plugin-shortcut"), (paneId) => openedPanes.push(paneId)),
      (action) => actions.push(action),
      { refreshTicker: (symbol) => sideEffects.push(`refresh:${symbol}`) },
    );
    if (testCase.editorFocused) focusEditor();

    const event = await emitKeypress(testCase.key);

    expect(actions).toEqual(testCase.actions ?? []);
    expect(openedPanes).toEqual(testCase.openedPanes ?? []);
    expect(sideEffects).toEqual([]);
    expect(event.defaultPrevented).toBe(testCase.consumed);
    expect(event.propagationStopped).toBe(testCase.consumed);
  });
});

describe("useAppGlobalShortcuts with a key held down", () => {
  afterEach(() => setSystemTime());

  /** Holds the key for 1.5 s at the keyboard's repeat rate. */
  async function hold(key: TestKeyEvent, flagRepeats: boolean) {
    setSystemTime(new Date("2026-03-02T10:00:00Z"));
    await emitKeypress(key);
    for (let elapsed = 0; elapsed < 1_500; elapsed += 33) {
      setSystemTime(new Date(Date.now() + 33));
      await emitKeypress({ ...key, repeated: flagRepeats });
    }
  }

  const cases: Array<{
    name: string;
    key: TestKeyEvent;
    state?: () => AppState;
    run: (outcome: { actions: AppAction[]; openedPanes: string[]; refreshed: string[] }) => unknown;
    once: unknown;
  }> = [
    { name: "toggling the command bar", key: { name: "k", ctrl: true }, run: (o) => o.actions.length, once: 1 },
    { name: "ticker search", key: { name: "`" }, run: (o) => o.actions.length, once: 1 },
    { name: "Help", key: { name: "?", shift: true }, run: (o) => o.openedPanes.length, once: 1 },
    {
      name: "refreshing the focused ticker",
      key: { name: "r" },
      state: () => {
        const state = { ...createInitialState(createDefaultConfig("/tmp/gloomberb-global-shortcuts-held")) };
        state.tickers.set("AAPL", { metadata: { ticker: "AAPL", exchange: "NASDAQ" } } as any);
        return state;
      },
      run: (o) => o.refreshed.length,
      once: 1,
    },
  ];

  for (const flagRepeats of [true, false]) {
    for (const testCase of cases) {
      test(`${testCase.name} runs once ${flagRepeats ? "for flagged repeats" : "when the terminal cannot flag them"}, and again after a pause`, async () => {
        const outcome = { actions: [] as AppAction[], openedPanes: [] as string[], refreshed: [] as string[] };
        const state = testCase.state?.() ?? { ...createInitialState(createDefaultConfig("/tmp/gloomberb-global-shortcuts-held")) };
        await renderHarness(
          state,
          createRegistry(undefined, (paneId) => outcome.openedPanes.push(paneId)),
          (action) => outcome.actions.push(action),
          { focusedTickerSymbol: state.tickers.size > 0 ? "AAPL" : null, refreshTicker: (symbol) => outcome.refreshed.push(symbol) },
        );

        await hold(testCase.key, flagRepeats);
        expect(testCase.run(outcome)).toBe(testCase.once);

        setSystemTime(new Date(Date.now() + ONE_SHOT_COOLDOWN_MS + 1));
        await emitKeypress(testCase.key);
        expect(testCase.run(outcome)).toBe(2);
      });
    }
  }

  test("Help held past a slow repeat delay opens once", async () => {
    setSystemTime(new Date("2026-03-02T10:00:00Z"));
    const openedPanes: string[] = [];
    const state = { ...createInitialState(createDefaultConfig("/tmp/gloomberb-global-shortcuts-slow")) };
    await renderHarness(state, createRegistry(undefined, (paneId) => openedPanes.push(paneId)), () => {});

    await emitKeypress({ name: "?", shift: true });
    setSystemTime(new Date(Date.now() + 1_800));
    await emitKeypress({ name: "?", shift: true, repeated: true });
    await emitKeypress({ name: "?", shift: true, repeated: true });

    expect(openedPanes).toEqual(["help"]);
  });

  test("a held Tab keeps moving focus", async () => {
    setSystemTime(new Date("2026-03-02T10:00:00Z"));
    const actions: AppAction[] = [];
    const state = { ...createInitialState(createDefaultConfig("/tmp/gloomberb-global-shortcuts-tab")) };
    await renderHarness(state, createRegistry(), (action) => actions.push(action));

    for (let index = 0; index < 5; index += 1) {
      await emitKeypress({ name: "tab", repeated: index > 0 });
      setSystemTime(new Date(Date.now() + 33));
    }

    expect(actions.filter((action) => action.type === "FOCUS_NEXT")).toHaveLength(5);
  });

  // R refreshes through the shell but is also a pane's own key, so a refused
  // refresh leaves the key to the pane instead of swallowing it.
  test("a refused refresh does not take R from the focused pane", async () => {
    setSystemTime(new Date("2026-03-02T10:00:00Z"));
    await renderHarness({ ...createInitialState(createDefaultConfig("/tmp/gloomberb-global-shortcuts-r")) }, createRegistry(), () => {});

    await emitKeypress({ name: "r" });
    const second = await emitKeypress({ name: "r" });

    expect(second.defaultPrevented).toBe(false);
    expect(second.propagationStopped).toBe(false);
  });
});

test("the lot review is answered by its plain keys alone, and leaves copying, Tab and Enter to the window", async () => {
  const lots = [1, 2, 3].map((shares) => ({ portfolio: "main", broker: "manual", shares, avgCost: 10, currency: "USD" }));
  const [localLots, cloudLots] = [[lots[0]!, lots[1]!], [lots[0]!, lots[2]!]];
  const review = {
    id: "review", dismissed: false,
    scopes: [{
      id: "scope", kind: "concurrent-edit", portfolioId: "main", portfolioName: "Main", ticker: "AAPL", localLots, cloudLots,
      resultLots: { "keep-local": localLots, "use-cloud": cloudLots, "keep-both": lots }, choices: ["keep-local", "use-cloud", "keep-both"],
    }],
  } as unknown as ManualLotConflict;
  const shown = spyOn(cloudSyncController, "getManualLotConflict").mockReturnValue(review);
  const resolved = spyOn(cloudSyncController, "resolveManualLotConflict").mockResolvedValue({ ok: true, status: "applied" });
  const deferred = spyOn(cloudSyncController, "dismissManualLotConflict").mockImplementation(() => {});
  const opened = Date.now();
  try {
    for (const [name, choice] of [["k", "keep-local"], ["c", "use-cloud"], ["b", "keep-both"]] as const) {
      setSystemTime(opened);
      resolved.mockClear();
      await tui.render(<ManualLotConflictDialogHost key={name} />, { width: 100, height: 30, exitOnCtrlC: false });
      await tui.waitForFrameToContain("Keep both");
      // It opens on its own: what was being typed is no answer.
      await emitKeypress({ name });
      setSystemTime(opened + KEY_GRACE_MS);
      for (const event of [
        { name: "c", meta: true }, { name: "c", ctrl: true }, { name: "k", ctrl: true }, { name: "k", super: true },
        { name: "b", meta: true }, { name: "k", alt: true }, { name: "tab" }, { name: "tab", shift: true }, { name: "return" },
      ]) {
        const sent = await emitKeypress(event);
        expect([event, sent.defaultPrevented, sent.propagationStopped]).toEqual([event, false, true]);
      }
      expect([resolved.mock.calls, deferred.mock.calls]).toEqual([[], []]);
      expect((await emitKeypress({ name })).defaultPrevented).toBe(true);
      expect(resolved.mock.calls).toEqual([["review", { scope: choice }]]);
    }
  } finally {
    setSystemTime();
    for (const spy of [shown, resolved, deferred]) spy.mockRestore();
  }
});
