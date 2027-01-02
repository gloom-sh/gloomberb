import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createInitialState } from "../../state/app/context";
import { createDefaultConfig } from "../../types/config";
import type { CommandDef, PaneTemplateDef } from "../../types/plugin";
import { buildAssistResultItems } from "./assist/model";
import { commands } from "./commands/registry";
import type { CollectionCommandId } from "./helpers";
import type { ListScreenState, ResultItem } from "./list/model";
import { useCommandBarNavigationState } from "./routing/navigation-state";
import { buildRootShortcutItem } from "./routes/root/shortcut-items";
import { parseRootShortcutIntent } from "./routes/root/shortcuts";
import { useCommandBarSelectionRuntime } from "./selection-runtime";

type SelectionOptions = Parameters<typeof useCommandBarSelectionRuntime>[0];

const FOCUSED = "600519:SSE";
const NAMED = "80700:HKEX";
const COLLECTION_CODES = [
  ["AW", "add-watchlist", "ＡＷ"],
  ["AP", "add-portfolio", "ＡＰ"],
  ["RW", "remove-watchlist", "ＲＷ"],
  ["RP", "remove-portfolio", "ＲＰ"],
] as const;

function commandRow(id: string, action: ResultItem["action"]): ResultItem {
  return { id, label: id, kind: "command", category: "Test", detail: "", action };
}

describe("command bar selection runtime", () => {
  const originalGlobals = Object.fromEntries(
    ["window", "document", "HTMLElement", "Node", "IS_REACT_ACT_ENVIRONMENT"]
      .map((name) => [name, Reflect.get(globalThis, name)]),
  );
  let window: Window;
  let root: Root;
  let current: { runtime: ReturnType<typeof useCommandBarSelectionRuntime>; query: string };
  let collectionRuns: Array<{ command: CollectionCommandId; arg?: string; target: string | null }>;
  let paneRuns: Array<{ id: string; arg?: string }>;
  let pluginRuns: string[];

  beforeEach(() => {
    window = new Window();
    Object.assign(globalThis, {
      window, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    root = createRoot(window.document.createElement("div") as unknown as Element);
    collectionRuns = [];
    paneRuns = [];
    pluginRuns = [];
  });

  afterEach(async () => {
    try {
      await act(async () => root.unmount());
    } finally {
      await window.happyDOM.close();
      Object.assign(globalThis, originalGlobals);
    }
  });

  function mount(initialQuery: string, activeTickerSymbol: string | null) {
    const state = createInitialState(createDefaultConfig(""));
    const executeCollectionCommand = (command: CollectionCommandId, arg?: string) => {
      collectionRuns.push({ command, arg, target: arg ?? activeTickerSymbol });
    };
    const templates: PaneTemplateDef[] = [
      { id: "earnings", paneId: "earnings", label: "Earnings", description: "", shortcut: { prefix: "ERN" } },
      { id: "ask-gloom", paneId: "ask-gloom", label: "Ask Gloom", description: "",
        shortcut: { prefix: "ASKG", argKind: "text" } },
    ];
    const pluginCommands: CommandDef[] = [
      {
        id: "test-write", label: "Test Write", shortcut: "WRITE",
        execute: () => { if (activeTickerSymbol) pluginRuns.push(activeTickerSymbol); },
      },
    ];
    const actions = {
      createPaneTemplateItem: (template, { createOptions } = {}) =>
        commandRow(template.id, () => { paneRuns.push({ id: template.id, arg: createOptions?.arg }); }),
      createPluginCommandItem: (command) => commandRow(command.id, () => command.execute()),
      executeCollectionCommand,
      getAvailablePaneShortcutTemplates: () => templates,
      getAvailablePluginCommands: () => pluginCommands,
      pluginCommandResultItems: () => [],
      runSecurityDescriptionShortcut: () => {},
    } satisfies Partial<SelectionOptions["actions"]>;

    function Probe() {
      const dispatch = () => {};
      const nav = useCommandBarNavigationState({
        availableCommands: commands, dispatch, initialQuery, restoreThemePreview: () => {},
      });
      const stateRef = useRef(state);
      const visibleListStateRef = useRef<ListScreenState | null>(null);
      const rootThemeBaseIdRef = useRef<string | null>(null);
      const intent = parseRootShortcutIntent({
        query: nav.rootQuery, commands, activeTicker: activeTickerSymbol, paneTemplates: templates, pluginCommands,
      });
      const row = buildRootShortcutItem({
        ...actions, activeCollectionId: null, activeTickerSymbol, rootShortcutIntent: intent, state,
      });
      visibleListStateRef.current = {
        kind: "root", title: "", query: nav.rootQuery, selectedIdx: 0, hoveredIdx: null,
        results: row ? [row] : [], searching: false, emptyLabel: "", emptyDetail: "", footerLeft: "", footerRight: "",
      };
      const runtime = useCommandBarSelectionRuntime({
        env: { activeTickerSymbol, dispatch, state, stateRef, visibleListStateRef } as SelectionOptions["env"],
        actions: actions as SelectionOptions["actions"],
        nav,
        availableCommands: commands,
        clearThemePreview: () => {},
        closeAll: nav.closeAll,
        pluginRegistry: {} as SelectionOptions["pluginRegistry"],
        rootShortcutIntent: intent,
        rootThemeBaseIdRef,
        searchPending: false,
      });
      current = { runtime, query: nav.rootQuery };
      return null;
    }

    return act(async () => root.render(createElement(Probe)));
  }

  function runSuggestion(input: string, prefix: string) {
    const query = current.query;
    const rows = buildAssistResultItems({
      query,
      enabled: true,
      auto: true,
      state: { status: "answered", query, source: "auto", candidates: [{ input, prefix, title: "", confidence: 1 }] },
      onAsk: () => {},
      onSignUp: () => {},
      onRunCandidate: (candidate, fallbackPrefix) => current.runtime.runRootQuery(candidate, {
        source: "assist", fallbackPrefix,
      }),
    });
    return act(async () => { await rows[0]!.action(); });
  }

  for (const query of ["把茅台加入自选", "怎么添加自选", "add to my watchlist"]) {
    for (const activeTicker of [FOCUSED, null]) {
      for (const [code, command, fullWidth] of COLLECTION_CODES) {
        test.each([
          ["ASCII space", `${code} ${NAMED}`, NAMED],
          ["ideographic space", `${code}\u3000${NAMED}`, NAMED],
          ["nonbreaking space", `${code}\u00a0${NAMED}`, NAMED],
          ["bare code", code, null],
          ["full-width code and listing", `${fullWidth}\u3000８０７００：ＨＫＥＸ`, NAMED],
          ["bare full-width code", fullWidth, null],
        ] as const)(`${query}, focus ${activeTicker ?? "none"}: ${code} with %s`, async (_spelling, input, arg) => {
          await mount(query, activeTicker);
          await runSuggestion(input, code);
          expect(collectionRuns).toEqual(arg ? [{ command, arg, target: arg }] : []);
          expect(current.query).toBe(arg ? query : input);
        });
      }
    }
  }

  test("a prefix hint cannot supply a listing absent from the suggestion", async () => {
    await mount("add to my watchlist", FOCUSED);
    await runSuggestion("add a stock", `AW ${FOCUSED}`);
    expect(collectionRuns).toEqual([]);
    expect(current.query).toBe("add a stock");
  });

  test("a typed bare AW still uses the focused listing", async () => {
    await mount("AW", FOCUSED);
    await act(async () => current.runtime.activateListSelection());
    expect(collectionRuns).toEqual([{ command: "add-watchlist", arg: undefined, target: FOCUSED }]);
  });

  test("a programmatic bare AW still uses the focused listing", async () => {
    await mount("", FOCUSED);
    await act(async () => { current.runtime.runRootQuery("AW"); });
    expect(collectionRuns).toEqual([{ command: "add-watchlist", arg: undefined, target: FOCUSED }]);
  });

  test("AI fallback still opens an argless pane and ASKG keeps the question", async () => {
    await mount("earnings question", FOCUSED);
    await runSuggestion("ERN NVDA", "ERN");
    await runSuggestion("ASKG When do earnings come out?", "ASKG");
    expect(paneRuns).toEqual([
      { id: "earnings", arg: undefined },
      { id: "ask-gloom", arg: "When do earnings come out?" },
    ]);
  });

  test("a plugin cannot run against the focused listing after fallback drops its argument", async () => {
    await mount("plugin write", FOCUSED);
    await runSuggestion(`WRITE ${NAMED}`, "WRITE");
    expect(pluginRuns).toEqual([]);
    expect(current.query).toBe(`WRITE ${NAMED}`);
  });
});
