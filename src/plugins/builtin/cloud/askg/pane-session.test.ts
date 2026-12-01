import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import type { ASKGTransport } from "../../../../api-client/askg";
import { appReducer, createInitialState, type AppAction, type AppState } from "../../../../core/state/app/state";
import { findDockLeaf, insertAtRootEdge, removePane } from "../../../../layout/pane-manager";
import type { PluginRegistry } from "../../../../plugins/registry";
import { createAppRemoteController } from "../../../../remote/controller";
import { holdPaneSession } from "../../../../state/pane-session";
import {
  cloneLayout,
  createBlankLayout,
  createDefaultConfig,
  createPaneInstance,
  findPaneInstance,
  type LayoutConfig,
} from "../../../../types/config";
import type { ASKGToolExecutor } from "./executor";
import { createASKGPaneSession, disposeASKGPaneSession, type ASKGPaneSession } from "./pane-session";
import type { ASKGSessionStartResponse, ASKGSseEvent, ClientToolManifest, ToolResultPayload } from "./protocol";

/**
 * An Ask Gloom answer across every change that puts another layout on screen,
 * made by its own tools or by the person: the pane session, its controller on
 * a faked transport, the app reducer and the remote operations the tools run.
 * The shell is reduced to its one rule here: a pane on screen holds its
 * session, a pane off screen lets go of it.
 */

const ASKG = "askg:main";
const SESSION_KEY = "askg:conversation";
/** Past the grace a pane session outlives its last view. */
const PAST_GRACE_MS = 2_500;

const TOOLS: ClientToolManifest[] = [
  "layout.switch",
  "layout.new",
  "layout.delete",
  "layout.undo",
  "layout.redo",
  "layout.closeFloating",
  "pane.createFromTemplate",
].map((name) => ({
  name,
  source: "remote-op",
  title: name,
  description: name,
  writeTier: "local-write",
  confirm: "never",
  timeoutMs: 30_000,
}));
const MANIFEST = { tools: TOOLS, manifestHash: "sha256:test" };

const SESSION: ASKGSessionStartResponse = {
  protocolVersion: 1,
  sessionId: "s1",
  manifestHash: MANIFEST.manifestHash,
  serverTools: [],
  acceptedTools: TOOLS.map((tool) => tool.name),
  rejectedTools: [],
  limits: {
    requestsPerMinute: 20,
    turnsPerDay: 100,
    turnsRemainingToday: 99,
    maxToolCallsPerTurn: 8,
    turnWallClockMs: 600_000,
    clientToolTimeoutMs: 30_000,
  },
  tier: "pro",
  model: "gloom-1",
  promptVersion: "v1",
  expiresAt: "2999-01-01T00:00:00.000Z",
};

/** Docked or floating in the layout on screen, so drawn. */
function onScreen(layout: LayoutConfig, paneId: string): boolean {
  return !!findDockLeaf(layout, paneId) || layout.floating.some((entry) => entry.instanceId === paneId);
}

async function settle(until: () => boolean): Promise<void> {
  for (let turn = 0; turn < 2_000 && !until(); turn += 1) await Promise.resolve();
  if (!until()) throw new Error("The answer never got there.");
}

function createApp(options: { macroFloating?: boolean } = {}) {
  const base = createDefaultConfig("/tmp/gloom-askg-busy-pane");
  const askg = createPaneInstance("askg", { instanceId: ASKG, binding: { kind: "none" } });
  const note = createPaneInstance("help", { instanceId: "help:note", binding: { kind: "none" } });
  const main: LayoutConfig = {
    ...cloneLayout(base.layout),
    instances: [...base.layout.instances, askg, note],
    floating: [
      { instanceId: note.instanceId, x: 2, y: 2, width: 40, height: 12 },
      { instanceId: ASKG, x: 10, y: 4, width: 96, height: 32 },
    ],
  };
  const chart = createPaneInstance("help", { instanceId: "help:macro", binding: { kind: "none" } });
  const macro: LayoutConfig = {
    ...createBlankLayout(),
    dockRoot: { kind: "pane", instanceId: chart.instanceId },
    instances: [chart],
  };
  let state: AppState = createInitialState({
    ...base,
    layout: main,
    layouts: [{ name: "Main", layout: cloneLayout(main) }, { name: "Macro", layout: macro }],
    activeLayoutIndex: 0,
  });
  state = appReducer(state, { type: "FOCUS_PANE", paneId: ASKG });

  // The shell: Ask Gloom on screen holds its session, off screen it lets go.
  let view: { session: ASKGPaneSession; release: () => void } | null = null;
  let sessionsMade = 0;
  const draw = () => {
    const shown = onScreen(state.config.layout, ASKG);
    if (!shown && view) {
      view.release();
      view = null;
    } else if (shown && !view) {
      const held = holdPaneSession(ASKG, SESSION_KEY, () => {
        sessionsMade += 1;
        return createASKGPaneSession({
          config: state.config,
          remoteHandler: null,
          getAppState: () => state,
          dispatch,
          context: { symbol: null, paneId: ASKG },
        }, {
          transport,
          loadManifest: async () => MANIFEST,
          getExecutor: () => executor,
          createId: () => "turn-1",
        });
      }, disposeASKGPaneSession);
      view = { session: held.value, release: held.release };
    }
  };
  function dispatch(action: AppAction): void {
    state = appReducer(state, action);
    draw();
  }

  // The remote operations Ask Gloom's tools call, as the app runs them.
  const registry = {
    panes: new Map(),
    paneTemplates: new Map(),
    commands: new Map(),
    capabilities: { manifests: () => [], invoke: async () => null },
    getTermSize: () => ({ width: 160, height: 48 }),
    updateLayout: (layout: LayoutConfig) => dispatch({ type: "UPDATE_LAYOUT", layout }),
    // Builds a pane in the layout on screen.
    createPaneFromTemplateAsync: async (templateId: string) => {
      const instance = createPaneInstance("help", { instanceId: `help:${templateId}`, binding: { kind: "none" } });
      const layout = state.config.layout;
      dispatch({
        type: "UPDATE_LAYOUT",
        layout: insertAtRootEdge({ ...layout, instances: [...layout.instances, instance] }, instance.instanceId, "right"),
      });
    },
    notify: () => {},
  } as unknown as PluginRegistry;
  const remote = createAppRemoteController({
    dispatch,
    getState: () => state,
    pluginRegistry: registry,
    uiRegistry: null,
    isDialogOpen: () => false,
  });
  const executor: ASKGToolExecutor = {
    gate: async () => null,
    undo: async () => ({ status: "error", elapsedMs: 0 }),
    async execute(call) {
      const response = await remote.handle({ type: "call", operation: call.name, input: call.args });
      return {
        turnId: call.turnId,
        toolCallId: call.toolCallId,
        status: response.ok ? "ok" : "error",
        truncated: false,
        elapsedMs: 0,
        ...(response.ok ? {} : { note: response.error.message }),
      };
    },
  };

  const posted: ToolResultPayload[] = [];
  let stream: { emit: (event: ASKGSseEvent) => void; finish: () => void; signal: AbortSignal } | null = null;
  const transport: ASKGTransport = {
    isStreamingSupported: () => true,
    startSession: async () => SESSION,
    async streamTurn(_sessionId, _request, streamOptions) {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const signal = streamOptions.signal!;
      signal.addEventListener("abort", () => reject(new Error("The stream was aborted.")));
      stream = { emit: (event) => streamOptions.onEvent(event), finish: resolve, signal };
      await promise;
      return "complete";
    },
    postToolResult: async (_sessionId, payload) => {
      posted.push(payload);
      return "accepted";
    },
    cancelTurn: async () => {},
    listConversations: async () => [],
    loadConversation: async () => null,
    renameConversation: async () => null,
    deleteConversation: async () => false,
    sendFeedback: async () => null,
  };

  draw();
  let seq = 0;
  let asked: Promise<void> | null = null;
  const app = {
    get state() {
      return state;
    },
    get session() {
      return view?.session ?? null;
    },
    get stream() {
      return stream;
    },
    get sessionsMade() {
      return sessionsMade;
    },
    posted,
    dispatch,
    async ask(question: string) {
      asked = view!.session.controller.ask(question);
      await settle(() => !!stream);
    },
    /** Gloom calls one of the app's tools and waits for its result. */
    async tool(name: string, args: Record<string, string | number> = {}) {
      seq += 1;
      const count = posted.length;
      stream!.emit({
        seq,
        type: "tool-call",
        turnId: "turn-1",
        toolCallId: `call-${seq}`,
        name,
        args,
        writeTier: "local-write",
        requiresConfirmation: false,
        preview: { operation: name },
        timeoutMs: 30_000,
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      });
      await settle(() => posted.length > count);
    },
    async finish() {
      seq += 1;
      stream!.emit({ seq, type: "done", turnId: "turn-1", reason: "complete" });
      stream!.finish();
      await asked;
    },
    /** Time passes beyond the grace a pane session outlives its last view. */
    async wait() {
      jest.advanceTimersByTime(PAST_GRACE_MS);
      await settle(() => true);
    },
    /** The window goes away with the test. */
    unmount() {
      view?.release();
      view = null;
    },
  };
  apps.push(app);
  return app;
}

const apps: Array<{ unmount(): void }> = [];

/** Whether the pane's conversation was released: a view now would start a new one. */
function released(): boolean {
  const probe = holdPaneSession<unknown>(ASKG, SESSION_KEY, () => null);
  probe.release();
  jest.advanceTimersByTime(PAST_GRACE_MS);
  return probe.value === null;
}

type App = ReturnType<typeof createApp>;

/** The layouts Ask Gloom's pane is in, saved or on screen. */
function layoutsHolding(app: App, paneId: string): string[] {
  return app.state.config.layouts
    .filter((saved, index) => !!findPaneInstance(index === app.state.config.activeLayoutIndex ? app.state.config.layout : saved.layout, paneId))
    .map((saved) => saved.name);
}

/** Ask Gloom opened after this layout was kept, so going back to it would close the pane. */
function layoutBeforeAskGloom(app: App): LayoutConfig {
  return removePane(cloneLayout(app.state.config.layout), ASKG);
}

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  for (const app of apps.splice(0)) app.unmount();
  jest.advanceTimersByTime(PAST_GRACE_MS);
  jest.useRealTimers();
});

describe("an Ask Gloom answer and the layout on screen", () => {
  const paths: Array<{ name: string; change: (app: App) => Promise<void> | void; on: string; byPerson?: true }> = [
    { name: "Ask Gloom switches layout", change: (app) => app.tool("layout.switch", { index: 1 }), on: "Macro" },
    { name: "the person switches layout (key, command bar, tab)", change: (app) => app.dispatch({ type: "SWITCH_LAYOUT", index: 1 }), on: "Macro", byPerson: true },
    { name: "Ask Gloom makes a new layout", change: (app) => app.tool("layout.new", { name: "Macro board" }), on: "Macro board" },
    { name: "Ask Gloom deletes the layout on screen", change: (app) => app.tool("layout.delete", { index: 0 }), on: "Macro" },
    {
      name: "undo goes back to before Ask Gloom opened",
      change: (app) => {
        app.state.layoutHistory = { 0: { past: [layoutBeforeAskGloom(app)], future: [] } };
        return app.tool("layout.undo");
      },
      on: "Main",
    },
    {
      name: "redo goes to a layout without Ask Gloom",
      change: (app) => {
        app.state.layoutHistory = { 0: { past: [], future: [layoutBeforeAskGloom(app)] } };
        return app.tool("layout.redo");
      },
      on: "Main",
    },
    { name: "Ask Gloom closes the floating windows", change: (app) => app.tool("layout.closeFloating"), on: "Main" },
  ];

  for (const path of paths) {
    test(`${path.name}: the turn and its next tool calls go on, in the layout on screen`, async () => {
      const app = createApp();
      await app.ask("Make a clean macro tracking screen");
      const session = app.session!;

      await path.change(app);
      await app.wait();

      // The answer was not stopped.
      expect(app.stream!.signal.aborted).toBe(false);
      expect(session.controller.getState().turns[0]!.status).toBe("streaming");
      // The window came along, with the same conversation, and is in that one layout only.
      expect(app.state.config.layouts[app.state.config.activeLayoutIndex]!.name).toBe(path.on);
      expect(onScreen(app.state.config.layout, ASKG)).toBe(true);
      expect(layoutsHolding(app, ASKG)).toEqual([path.on]);
      expect(app.state.focusedPaneId).toBe(ASKG);
      expect(app.session).toBe(session);
      expect(app.sessionsMade).toBe(1);

      // Building the screen goes on, on the layout now on screen.
      await app.tool("pane.createFromTemplate", { templateId: "macro" });
      expect(onScreen(app.state.config.layout, "help:macro")).toBe(true);
      await app.finish();

      const turn = session.controller.getState().turns[0]!;
      expect(turn.status).toBe("complete");
      // The change, when Ask Gloom made it, and the pane it built.
      const calls = path.byPerson ? 1 : 2;
      expect(turn.tools.map((row) => row.status)).toEqual(Array(calls).fill("ok"));
      expect(app.posted.map((payload) => payload.status)).toEqual(Array(calls).fill("ok"));
      expect(app.state.busyPaneIds).toBeUndefined();
      if (path.name.includes("floating windows")) {
        expect(onScreen(app.state.config.layout, "help:note")).toBe(false);
      }

      // Done, the window stays where it went, and closing it releases the conversation.
      app.dispatch({ type: "UPDATE_LAYOUT", layout: removePane(app.state.config.layout, ASKG) });
      await app.wait();
      expect(released()).toBe(true);
    });
  }

  test("closing Ask Gloom stops its answer and releases it; an idle window stays in its layout", async () => {
    const app = createApp();
    await app.ask("Make a clean macro tracking screen");
    const session = app.session!;
    app.dispatch({ type: "UPDATE_LAYOUT", layout: removePane(app.state.config.layout, ASKG) });
    // Gone from the screen, and not brought back by a layout change in the grace before it is released.
    app.dispatch({ type: "SWITCH_LAYOUT", index: 1 });
    await app.wait();

    expect(app.stream!.signal.aborted).toBe(true);
    expect(session.controller.getState().turns[0]!.status).not.toBe("complete");
    expect(app.state.busyPaneIds).toBeUndefined();
    expect(layoutsHolding(app, ASKG)).toEqual([]);
    expect(released()).toBe(true);

    // An Ask Gloom with nothing coming in stays in its layout, and is released off screen.
    const idle = createApp();
    idle.dispatch({ type: "SWITCH_LAYOUT", index: 1 });
    await idle.wait();
    expect(layoutsHolding(idle, ASKG)).toEqual(["Main"]);
    expect(released()).toBe(true);
  });
});
