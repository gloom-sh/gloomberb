import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { apiClient } from "../../../../api-client";
import type { ASKGConversationSummary, ASKGTransport } from "../../../../api-client/askg";
import { getVerifiedCloudSession } from "../../../../api-client/verified-session";
import { askGloomQuestion, askgAttachmentHandoff, askgQuestionHandoff, requestASKGPaneAttachment } from "./pending-question";
import { installTestWebSocket, verifiedUser } from "../../../../test-support/cloud-api";
import { localOnlyScope } from "../../../../sync/local-only";
import { sanitizeUnknown } from "../../../../sync/sanitize";
import { keepsPaneLayer } from "../../../../components/layout/shell/fullscreen";
import { appReducer, createInitialState, type AppAction, type AppState } from "../../../../core/state/app/state";
import { findDockLeaf, insertAtRootEdge, isPaneDetached, removePane } from "../../../../layout/pane-manager";
import type { PluginRegistry } from "../../../registry";
import { createAppRemoteController } from "../../../../remote/controller";
import { MAIN_WINDOW_ID } from "../../../../renderers/desktop/screen-setup";
import { createDesktopWorkspace, type DesktopWorkspace } from "../../../../renderers/electrobun/bun/desktop/workspace";
import { holdInactivePaneSessions, holdPaneSession } from "../../../../state/pane-session";
import { holdPaneScroll, scrollBoxByPageKey } from "../../../../state/pane-scroll-registry";
import type { ScrollBoxRenderable } from "../../../../ui";
import {
  cloneLayout,
  createBlankLayout,
  createDefaultConfig,
  createPaneInstance,
  findPaneInstance,
  type AppConfig,
  type LayoutConfig,
} from "../../../../types/config";
import type { DesktopSharedStateSnapshot } from "../../../../types/desktop-window";
import { createASKGToolExecutor, type ASKGToolExecutor, type ASKGToolGate } from "./executor";
import { DETACHED_TOOL_DENIED_NOTE } from "./controller";
import { ASKG_FULL_VIEW_PANE_ID } from "./full-view";
import { askRailGroup } from "./full-view-layout";
import { followUpCompletionForDraft } from "./answer-follow-ups";
import { ASKGLiveRunRegistry, filterConversations, mergeConversationsWithLiveRuns } from "./live-runs";
import { askgReducer, EMPTY_ASKG_CONVERSATION } from "./model";
import { marketContextFromRegistry } from "./host";
import { createASKGPaneSession, disposeASKGPaneSession, type ASKGPaneSession } from "./pane-session";
import { askgConversationListStore } from "./conversation-store";
import { askProfile, ASK_PROFILE_CLOUD_PLUGIN_ID, ASK_PROFILE_SETTING, saveAskProfile } from "./profile";
import { askAccountTickers, askHiddenBrokerScope } from "./broker-scope";
import { feedRequestBody } from "../../shared/signals/signal-feed";
import { askgFirstLookNames, askgSignals, firstLookRequests } from "./signals";
import { askedInTitles, rememberAsked, storedAsked, turnSubjects } from "./asked";
import { ASK_MARKET_NAMES } from "./market-names";
import type { Quote } from "../../../../types/financials";
import type { TickerRecord } from "../../../../types/ticker";
import { attachPane, attachedPaneContext } from "./pane-attachment";
import { buildASKGUserData } from "./user-data";
import { loadPersistedBrokerAccountMap, persistBrokerAccounts } from "../../../../brokers/account-cache";
import { MemoryResourceStore } from "../../../../data/memory-resource-store";
import type { BrokerAdapter } from "../../../../types/broker";
import { setReaderClockZone } from "../../../../utils/utc-time";
import type { ASKGSessionStartResponse, ASKGSseEvent, ClientToolManifest, ToolResultPayload } from "./protocol";

/**
 * An Ask Gloom answer across every change that puts another layout on screen,
 * made by its own tools or by the person: the pane session, its controller on
 * a faked transport, the app reducer and the remote operations the tools run.
 * The shell is reduced to its one rule here: a pane it draws holds its
 * session, a pane it stops drawing lets go of it (`keepsPaneLayer` decides for
 * a pane under a fullscreen one). On the desktop, the desktop process's shared
 * state is the real one, and a popped-out window is open while the main
 * window's shown tab has its pane popped out, as the process keeps its windows.
 */

const ASKG = "askg:main";
const ASK_FULL_VIEW = "ask";
const SESSION_KEY = "askg:conversation";
/** Past the grace a pane session outlives its last view. */
const PAST_GRACE_MS = 2_500;

const TOOLS: ClientToolManifest[] = [
  "app.get_resource",
  "layout.switch",
  "layout.new",
  "layout.rename",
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
  writeTier: name === "app.get_resource" ? "read" : "ui-write",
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

/** Two layouts: Main with Ask Gloom floating (or popped out) and a floating note, and Macro. */
function createConfig(options: { popOut?: true } = {}): AppConfig {
  const base = createDefaultConfig("/tmp/gloom-askg-busy-pane");
  const askg = createPaneInstance("askg", { instanceId: ASKG, binding: { kind: "none" } });
  const note = createPaneInstance("help", { instanceId: "help:note", binding: { kind: "none" } });
  const main: LayoutConfig = {
    ...cloneLayout(base.layout),
    instances: [...base.layout.instances, askg, note],
    floating: [
      { instanceId: note.instanceId, x: 2, y: 2, width: 40, height: 12 },
      ...(options.popOut ? [] : [{ instanceId: ASKG, x: 10, y: 4, width: 96, height: 32 }]),
    ],
    detached: options.popOut ? [{ instanceId: ASKG, x: 300, y: 200, width: 720, height: 480 }] : [],
  };
  const chart = createPaneInstance("help", { instanceId: "help:macro", binding: { kind: "none" } });
  const macro: LayoutConfig = {
    ...createBlankLayout(),
    dockRoot: { kind: "pane", instanceId: chart.instanceId },
    instances: [chart],
  };
  return {
    ...base,
    layout: main,
    layouts: [{ name: "Main", layout: cloneLayout(main) }, { name: "Macro", layout: macro }],
    activeLayoutIndex: 0,
  };
}

interface AppWindow {
  fullView?: true;
  afterMutation?: () => Promise<void>;
  /** The state the desktop process sent this window first. */
  snapshot?: DesktopSharedStateSnapshot;
  /** Whether the window draws Ask Gloom; the shell's rule by default. */
  draws?: (state: AppState) => boolean;
  /** Its JS goes with it when it stops drawing Ask Gloom: a popped-out window that closed. */
  closes?: true;
  /** After each change, what the window tells the desktop process. */
  tell?: (state: AppState) => void;
}

function createApp(window: AppWindow = {}, config: AppConfig = createConfig()) {
  let state: AppState = createInitialState(config);
  if (window.snapshot) state = appReducer(state, { type: "HYDRATE_DESKTOP_SNAPSHOT", snapshot: window.snapshot });
  const paneId = window.fullView ? ASKG_FULL_VIEW_PANE_ID : ASKG;
  state = appReducer(state, window.fullView ? { type: "OPEN_FULL_VIEW", id: ASK_FULL_VIEW } : { type: "FOCUS_PANE", paneId });

  // The shell: Ask Gloom drawn holds its session, not drawn it lets go.
  let fullscreenPaneId: string | null = null;
  const draws = window.draws
    ?? ((current: AppState) => onScreen(current.config.layout, ASKG) && keepsPaneLayer(ASKG, fullscreenPaneId, current.busyPaneIds));
  let view: { session: ASKGPaneSession; release: () => void } | null = null;
  let sessionsMade = 0;
  let turnCount = 0;
  let activeTurnId = "turn-1";
  let releaseInactive: (() => void) | undefined;
  const draw = () => {
    if (!window.closes) {
      releaseInactive?.();
      releaseInactive = holdInactivePaneSessions(state.config.layouts, state.config.activeLayoutIndex);
    }
    const mounted = window.fullView || draws(state);
    if (!mounted && view) {
      view.release();
      view = null;
      if (window.closes) jest.advanceTimersByTime(PAST_GRACE_MS);
    } else if (mounted && !view) {
      const held = holdPaneSession(paneId, SESSION_KEY, () => {
        sessionsMade += 1;
        return createASKGPaneSession({
          config: state.config,
          remoteHandler: null,
          getAppState: () => state,
          dispatch,
          context: { symbol: null, paneId },
        }, {
          transport,
          loadManifest: async () => MANIFEST,
          getExecutor: () => createExecutor(),
          createId: () => {
            turnCount += 1;
            activeTurnId = `turn-${turnCount}`;
            return activeTurnId;
          },
          canAsk: () => true,
        });
      }, disposeASKGPaneSession);
      view = { session: held.value, release: held.release };
    }
  };
  function dispatch(action: AppAction): void {
    state = appReducer(state, action);
    window.tell?.(state);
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
    afterMutation: window.afterMutation,
  });
  const createExecutor = (): ASKGToolExecutor => window.fullView ? createASKGToolExecutor({
    manifests: TOOLS,
    registry,
    context: marketContextFromRegistry(registry, state.config),
    remoteHandler: remote.handle,
    brokerAccounts: state.brokerAccounts,
    accountId: getVerifiedCloudSession()?.accountId,
  }) : {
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
    draw,
    /** The person makes a pane fullscreen, or leaves fullscreen with null. */
    fullscreen(paneId: string | null) {
      fullscreenPaneId = paneId;
      if (paneId) dispatch({ type: "FOCUS_PANE", paneId });
      draw();
    },
    async ask(question: string) {
      stream = null;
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
        turnId: activeTurnId,
        toolCallId: `call-${seq}`,
        name,
        args,
        writeTier: TOOLS.find((tool) => tool.name === name)?.writeTier ?? "ui-write",
        requiresConfirmation: false,
        preview: { operation: name },
        timeoutMs: 30_000,
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      });
      await settle(() => posted.length > count);
    },
    async finish() {
      seq += 1;
      stream!.emit({ seq, type: "done", turnId: activeTurnId, reason: "complete" });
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
      releaseInactive?.();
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

test("a signed-out Ask handoff survives verification and is retired when its account leaves", () => {
  const socket = globalThis.WebSocket;
  installTestWebSocket();
  const pane = {
    paneId: "chart", paneType: "chart", title: "Chart", code: "GP", symbol: "AAPL", args: {}, visibleText: "Chart data", personal: false,
  };
  try {
    apiClient.setSessionToken(null);
    const seen: string[] = [];
    const stop = askgQuestionHandoff.subscribe(() => seen.push(askgQuestionHandoff.getSnapshot()?.value ?? ""));
    askGloomQuestion("What moved today?");
    requestASKGPaneAttachment(pane);
    const observed = askgQuestionHandoff.getSnapshot()!;
    stop();

    apiClient.setSessionToken("token-a");
    apiClient.restoreCachedUser({ ...verifiedUser, id: "account-a" });
    const accountA = getVerifiedCloudSession()!;
    expect(askgQuestionHandoff.getSnapshot()).toBe(observed);
    expect(askgQuestionHandoff.take(observed, accountA)).toBe(true);
    expect(askgQuestionHandoff.take(observed, accountA)).toBe(false);
    const attachment = askgAttachmentHandoff.getSnapshot()!;
    expect(attachment.value).toBe(pane);
    expect(askgAttachmentHandoff.take(attachment, accountA)).toBe(true);

    askGloomQuestion("Follow up from the first account");
    requestASKGPaneAttachment(pane);
    const retired = askgQuestionHandoff.getSnapshot()!;
    apiClient.setSessionToken(null);
    expect(askgQuestionHandoff.getSnapshot()).toBeNull();
    expect(askgAttachmentHandoff.getSnapshot()).toBeNull();
    apiClient.setSessionToken("token-b");
    apiClient.restoreCachedUser({ ...verifiedUser, id: "account-b" });
    expect(askgQuestionHandoff.take(retired, getVerifiedCloudSession()!)).toBe(false);
    expect(askgAttachmentHandoff.getSnapshot()).toBeNull();
    expect(seen).toEqual(["What moved today?"]);
  } finally {
    askgQuestionHandoff.request(null);
    askgAttachmentHandoff.request(null);
    apiClient.setSessionToken(null);
    apiClient.dispose();
    globalThis.WebSocket = socket;
  }
});

test("switching Cloud accounts retires the Ask pane, list, profile and pending work", async () => {
  const socket = globalThis.WebSocket;
  installTestWebSocket();
  try {
    apiClient.setSessionToken("token-a");
    apiClient.restoreCachedUser({ ...verifiedUser, id: "account-a" });
    const accountA = getVerifiedCloudSession()!;
    const oldList = Promise.withResolvers<ASKGConversationSummary[]>();
    const oldStream = Promise.withResolvers<null>();
    const row = { id: "thread-a", title: "First question", messageCount: 1, lastMessageAt: "", createdAt: "", updatedAt: "" };
    const contexts: unknown[] = [];
    const streams: Parameters<ASKGTransport["streamTurn"]>[2][] = [];
    const transport: ASKGTransport = {
      isStreamingSupported: () => true,
      startSession: async (request) => { contexts.push(request.context); return SESSION; },
      streamTurn: async (_id, _request, options) => { streams.push(options); return await oldStream.promise; },
      postToolResult: async () => "accepted",
      cancelTurn: async () => {},
      listConversations: () => oldList.promise,
      loadConversation: async () => null,
      renameConversation: async () => null,
      deleteConversation: async () => false,
      sendFeedback: async () => null,
    };
    const config = createDefaultConfig("/tmp/gloom-askg-session");
    config.pluginConfig[ASK_PROFILE_CLOUD_PLUGIN_ID] = {
      askProfile: "Unowned legacy text",
      [ASK_PROFILE_SETTING]: saveAskProfile(config, accountA.accountId, "Account A profile"),
    };
    const state = createInitialState(config);
    const holdConversation = () => holdPaneSession(ASKG, SESSION_KEY, () => createASKGPaneSession({
      config, remoteHandler: null, getAppState: () => state, dispatch: () => {}, context: { paneId: ASKG, symbol: null },
    }, { transport, loadManifest: async () => MANIFEST }), disposeASKGPaneSession);
    const viewA = holdConversation();
    const draftA = holdPaneSession(ASKG, "askg:draft", () => "Draft from account A");
    viewA.value.attached.current = attachPane({
      paneId: "chart", paneType: "chart", title: "Chart", code: "GP", symbol: "AAPL", args: {}, visibleText: "Chart data", personal: false,
    });
    askgConversationListStore.setSession(transport, accountA.signal);
    askgConversationListStore.note(row.id, row.title);
    askgConversationListStore.rememberOpen(row.id);
    const pendingList = askgConversationListStore.refreshAndWait();
    const pendingTurn = viewA.value.controller.ask("Ask one question");
    await settle(() => streams.length === 1);
    expect(contexts[0]).toMatchObject({ profile: "Account A profile", paneId: "chart" });

    apiClient.setSessionToken(null);
    expect(viewA.value.attached.current).toBeNull();
    expect(viewA.value.controller.getState().turns).toEqual([]);
    expect(streams[0]?.signal?.aborted).toBe(true);
    expect(askgConversationListStore.getSnapshot().conversations).toEqual([]);
    expect(askgConversationListStore.rememberedOpen()).toBeNull();

    apiClient.setSessionToken("token-b");
    apiClient.restoreCachedUser({ ...verifiedUser, id: "account-b" });
    const accountB = getVerifiedCloudSession()!;
    const viewB = holdConversation();
    const draftB = holdPaneSession(ASKG, "askg:draft", () => "");
    expect(viewB.value).not.toBe(viewA.value);
    expect(draftB.value).toBe("");
    expect(askProfile(config, accountB.accountId)).toBe("");
    expect(askProfile(config, accountA.accountId)).toBe("Account A profile");
    expect(sanitizeUnknown(config.pluginConfig[ASK_PROFILE_CLOUD_PLUGIN_ID])).toEqual({});

    askgConversationListStore.setSession({ ...transport, listConversations: async () => [{ ...row, id: "thread-b", title: "New question" }] }, accountB.signal);
    askgConversationListStore.ensureLoaded();
    await askgConversationListStore.refreshAndWait();
    streams[0]!.onEvent({ seq: 1, type: "done", turnId: "retired-turn", reason: "complete" });
    oldList.resolve([row]);
    oldStream.resolve(null);
    await Promise.all([pendingList, pendingTurn]);
    expect(askgConversationListStore.getSnapshot().conversations.map(({ id }) => id)).toEqual(["thread-b"]);
    expect(viewB.value.controller.getState().turns).toEqual([]);
    await viewB.value.controller.ask("Ask another question");
    expect(contexts[1]).not.toHaveProperty("profile");
    expect(contexts[1]).not.toHaveProperty("layout");
    for (const held of [viewA, viewB, draftA, draftB]) held.release();
  } finally {
    apiClient.setSessionToken(null);
    apiClient.dispose();
    globalThis.WebSocket = socket;
  }
});

const DEVICE_ONLY_ACCOUNT = { accountId: "local-account", name: "Private account", currency: "USD" };

test("keeps device-only accounts, portfolios and attachments out of Ask context by id", () => {
  const config = createDefaultConfig("/tmp/gloom-askg-broker-context");
  config.brokerInstances = [
    { id: "local", brokerType: "ibkr", label: "Local broker", localOnly: true, config: {} },
    { id: "shared", brokerType: "ibkr", label: "Shared broker", config: {} },
  ];
  config.portfolios = [
    { id: "local-positions", name: DEVICE_ONLY_ACCOUNT.name, currency: "USD", brokerInstanceId: "local", cloudAccountId: "owner" },
    { id: "broker:local:account", name: "Saved broker portfolio", currency: "USD" },
    { id: "shared-positions", name: "Shared positions", currency: "USD", brokerInstanceId: "shared", brokerAccountId: "shared-account", cloudAccountId: "owner" },
    { id: "manual-positions", name: DEVICE_ONLY_ACCOUNT.name, currency: "USD" },
    { id: "other-positions", name: "Other account", currency: "USD", cloudAccountId: "other" },
    { id: "manager", name: "A manager's filing", currency: "USD", importedFrom: { kind: "13f", cik: "1", name: "Manager", period: "2026-09-30", filed: "2026-11-14", weights: {} } },
  ];
  config.watchlists = [{ id: "watchlist", name: "Profile list" }];
  const context = buildASKGUserData({ config, accountId: "owner", brokerAccounts: {
    local: [DEVICE_ONLY_ACCOUNT],
    shared: [{ accountId: "shared-account", name: "Shared account", currency: "USD", cloudAccountId: "owner" }],
  } });
  expect(context?.portfolios).toMatchObject([
    { id: "shared-positions", kind: "broker" },
  ]);
  expect(context?.watchlists).toBeUndefined();
  expect(context?.brokerAccounts).toMatchObject([{ id: "shared-account", portfolioId: "shared-positions" }]);
  const attachment = (portfolio: string) => ({
    ...attachPane({
      paneId: "portfolio", paneType: "portfolio", title: DEVICE_ONLY_ACCOUNT.name, code: "PORT", symbol: null,
      args: { portfolio }, visibleText: "Holdings", personal: true,
    }),
    consent: "granted" as const,
  });
  const scope = localOnlyScope(config);
  expect(attachedPaneContext(attachment("local-positions"), scope)).toEqual({});
  expect(attachedPaneContext(attachment("manual-positions"), scope)).toMatchObject({
    layout: { attachedPane: { title: DEVICE_ONLY_ACCOUNT.name, arguments: { portfolio: "manual-positions" }, shows: "Holdings" } },
  });

  const ticker = (symbol: string, positions: TickerRecord["metadata"]["positions"], watchlists: string[] = []): TickerRecord => ({
    metadata: {
      ticker: symbol, exchange: "NASDAQ", currency: "USD", name: symbol, assetCategory: "STK",
      portfolios: positions.map((position) => position.portfolio), watchlists, positions, custom: {}, tags: [],
    },
  });
  const deviceOnly = { portfolio: "local-positions", shares: 10, broker: "ibkr", brokerInstanceId: "local", brokerAccountId: DEVICE_ONLY_ACCOUNT.accountId };
  const tickers = [
    ticker("PRIV", [deviceOnly]),
    ticker("BOTH", [deviceOnly], ["watchlist"]),
    ticker("LEGACY", [{ portfolio: "manual-positions", shares: 5, broker: "manual" }]),
    ticker("OTHER", [{ portfolio: "other-positions", shares: 5, broker: "manual" }]),
    ticker("WATCHED", [], ["watchlist"]),
    ticker("MINE", [{ portfolio: "shared-positions", shares: 5, broker: "ibkr" }]),
    ticker("FILED", [{ portfolio: "manager", shares: 5, broker: "manual" }]),
  ];
  const now = Date.UTC(2026, 11, 10);
  const read = (account: TickerRecord[], more: Partial<Parameters<typeof askgFirstLookNames>[0]> = {}) => askgFirstLookNames({ account, now, ...more });
  const sent = (names: ReturnType<typeof read>) => firstLookRequests(true, names)?.instruments.map((instrument) => instrument.symbol);
  // A device nobody's account has taken, or another account's: only what carries this account's name.
  const visible = askAccountTickers(tickers, config, { accountId: "owner" });
  expect(firstLookRequests(false, read(visible))).toBeNull();
  const lookups = firstLookRequests(true, read(visible))!;
  expect(lookups.instruments).toEqual([{ symbol: "MINE", exchange: "NASDAQ" }]);
  expect(JSON.parse(lookups.feedBody!)).toEqual({
    tickers: [{ symbol: "MINE", exchange: "NASDAQ" }],
  });
  expect(askAccountTickers(tickers, config, {})).toEqual([]);
  expect(askAccountTickers(tickers, config, { workspaceOwner: "owner" })).toEqual([]);
  expect(sent(read(askAccountTickers(tickers, config, { accountId: "other" })))).toEqual(["OTHER"]);
  expect(sent(read(askAccountTickers(tickers, config, { accountId: "owner", workspaceOwner: "other" })))).toEqual(["MINE"]);
  // A personal pick still on the starter list is read once, ahead of the other starters.
  expect(read([ticker("MSFT", [], ["watchlist"]), ticker("AAPL", [], ["watchlist", "following"])])
    .map((item) => item.ticker.metadata.ticker)).toEqual(["AAPL", "MSFT"]);

  // On a device whose workspace is this account's, a manual portfolio and a watchlist are the account's too: holdings
  // first, then watched names. A device-only account's holdings, another account's and a manager's filing stay out.
  const mine = askAccountTickers(tickers, config, { accountId: "owner", workspaceOwner: "owner" });
  expect(sent(read(mine))).toEqual(["BOTH", "LEGACY", "MINE", "WATCHED"]);
  expect(mine.find((entry) => entry.metadata.ticker === "BOTH")?.metadata.positions).toEqual([]);
  // What was asked about comes after holdings, for a month; what was opened after watched names; the market's names
  // last, and never one the person already has. Off, nothing is asked for.
  const full = read(mine, {
    asked: [{ symbol: "ASKED", at: now - 86_400_000 }, { symbol: "MINE", at: now }, { symbol: "STALE", at: now - 40 * 86_400_000 }],
    recent: ["OPENED", "WATCHED", "UNKNOWN"],
    recordOf: (symbol) => (symbol === "OPENED" ? ticker("OPENED", [deviceOnly]) : undefined),
    market: [ticker("NVDA", []), ticker("mine", [])],
  });
  expect(full.map((name) => [name.ticker.metadata.ticker, name.tie])).toEqual([
    ["LEGACY", "held"], ["MINE", "held"], ["ASKED", "asked"], ["BOTH", "watched"], ["WATCHED", "watched"], ["OPENED", "recent"], ["NVDA", "market"],
  ]);
  expect(full.find((name) => name.tie === "recent")?.ticker.metadata.positions).toEqual([]);
  expect(firstLookRequests(false, full, ASK_MARKET_NAMES)).toBeNull();
  // The market's names are asked about in a request of their own, the same whatever the person has; theirs names no other.
  const both = firstLookRequests(true, read(mine, { market: ASK_MARKET_NAMES, asked: [{ symbol: "NVDA", at: now }] }), ASK_MARKET_NAMES)!;
  expect(JSON.parse(both.feedBody!).tickers.map((entry: { symbol: string }) => entry.symbol)).toEqual(["BOTH", "LEGACY", "MINE", "NVDA", "WATCHED"]);
  expect(both.marketBody).toBe(firstLookRequests(true, read([]), ASK_MARKET_NAMES)!.marketBody);
  expect(JSON.parse(both.marketBody!).tickers.slice(0, 2)).toEqual([{ symbol: "ES=F", exchange: "CME" }, { symbol: "NQ=F", exchange: "CME" }]);
  expect(both.instruments.map((instrument) => instrument.symbol)).toEqual(expect.arrayContaining(["LEGACY", "MINE", "NVDA", "BOTH", "WATCHED", "ES=F"]));
  expect(both.moreBody).toBeNull();
  // One bounded overflow page. A late, large holding survives both cutoffs.
  const lots = Array.from({ length: 205 }, (_, i) => ticker("T" + i, [{ portfolio: "manual-positions", broker: "manual", shares: 1, currency: "USD", marketValue: i + 1 }]));
  const many = firstLookRequests(true, read(lots))!;
  const first = JSON.parse(many.feedBody!).tickers;
  const rest = JSON.parse(many.moreBody!).tickers;
  expect(first).toHaveLength(24);
  expect(first).toContainEqual({ symbol: "T204", exchange: "NASDAQ" });
  expect(rest).toHaveLength(176);
  expect(new Set([...first, ...rest].map((t) => t.symbol)).size).toBe(200);
  expect(many.instruments).toHaveLength(60);
  expect(many.instruments).toContainEqual({ symbol: "T204", exchange: "NASDAQ" });
  expect(JSON.stringify(many)).not.toMatch(/shares|positions|marketValue|manual|holdingBonus/);
  expect(firstLookRequests(true, read([]), ASK_MARKET_NAMES)!.feedBody).toBeNull();
});

test("the names Ask remembers are the ones a finished answer read, and a title's only when written as one", () => {
  const now = Date.UTC(2026, 11, 10);
  const tool = (args: Record<string, unknown>) => ({ toolCallId: "t", name: "quote", argumentSummary: "", args, writeTier: "read", origin: "server", status: "complete", requiresConfirmation: false });
  const turn = (prompt: string, tools: ReturnType<typeof tool>[], status = "complete") => ({ prompt, tools, status }) as unknown as Parameters<typeof turnSubjects>[0];
  expect(turnSubjects(turn("How is nvda against AMD?", [
    tool({ symbol: "amd", range: "1Y" }), tool({ symbols: ["NVDA", "AMD", "TSM"] }), tool({ tickers: [{ symbol: "0700", exchange: "hkex" }] }),
    tool({ symbol: "NVDA  270115C00150000" }), tool({ query: "MSFT" }),
  ]))).toEqual([{ symbol: "AMD" }, { symbol: "NVDA" }, { symbol: "TSM" }, { symbol: "0700", exchange: "HKEX" }]);
  // An answer still coming in adds nothing, and one that read a whole list adds only the names its question names.
  expect(turnSubjects(turn("NVDA?", [tool({ symbol: "NVDA" })], "streaming"))).toEqual([]);
  const list = ["A1", "B1", "C1", "D1", "E1", "F1", "G1", "H1", "NVDA"];
  expect(turnSubjects(turn("How is my portfolio doing, and NVDA?", [tool({ symbols: list })]))).toEqual([{ symbol: "NVDA" }]);

  const kept = rememberAsked([{ symbol: "AMD", at: now - 5 * 86_400_000 }, { symbol: "OLD", at: now - 31 * 86_400_000 }], [{ symbol: "NVDA" }, { symbol: "AMD" }], now);
  expect(kept).toEqual([{ symbol: "NVDA", at: now }, { symbol: "AMD", at: now }]);
  expect(storedAsked([{ symbol: "nvda", at: now }, { symbol: "TSM" }, "AMD", null, { symbol: "MSFT", exchange: "NASDAQ", at: now - 1 }], now))
    .toEqual([{ symbol: "MSFT", exchange: "NASDAQ", at: now - 1 }]);

  const record = (symbol: string, name: string): TickerRecord => ({
    metadata: { ticker: symbol, exchange: "NASDAQ", currency: "USD", name, portfolios: [], watchlists: [], positions: [], custom: {}, tags: [] },
  });
  const known = [record("NVDA", "NVIDIA Corporation"), record("IT", "Gartner, Inc."), record("ALL", "Allstate"), record("SQ", "Block, Inc."), record("PLTR", "Palantir Technologies Inc.")];
  const at = new Date(now - 86_400_000).toISOString();
  const titled = (title: string, lastMessageAt = at) => ({ title, lastMessageAt });
  expect(askedInTitles([
    titled("Is IT spending slowing for ALL the big US banks, and is it a block for $SQ?"),
    titled("what moved nvidia and palantir technologies this week"),
    titled("Why is NVDA down?", new Date(now - 40 * 86_400_000).toISOString()),
    titled("nvda vs amd"),
  ], known, known, now).map((entry) => entry.symbol).sort()).toEqual(["NVDA", "PLTR", "SQ"]);
});

test("the Ask tab's signals name each holding for what it is, and a price move for the session it belongs to", () => {
  const held = (symbol: string, exchange: string, metadata: Partial<TickerRecord["metadata"]> = {}): TickerRecord => ({
    metadata: {
      ticker: symbol, exchange, currency: "USD", name: symbol, assetCategory: "STK", portfolios: ["book"], watchlists: [],
      positions: [{ portfolio: "book", shares: 1, broker: "manual" }], custom: {}, tags: [], ...metadata,
    },
  });
  const option = held("IBIT  281215C00030000", "", { assetCategory: "OPT" });
  // The feed is told a symbol and an exchange: a broker's bare SOL is a coin and not the company with that ticker, an
  // option is the fund under it, and a listing named only by its routing is sent as nothing it may not be.
  expect(JSON.parse(feedRequestBody([
    held("SOL", "", { assetCategory: "CRYPTO" }),
    held("BTC-USD", "CCC", { assetCategory: "CRYPTOCURRENCY" }),
    option,
    held("ESZ6 C5000", "CME", { assetCategory: "FOP" }),
    held("AAPL", "SMART"),
    held("MC", "SMART", { currency: "EUR" }),
    held("SAP", "SMART", { currency: "EUR", broker_contracts: [{ brokerId: "ibkr", symbol: "SAP", exchange: "SMART", primaryExchange: "IBIS", currency: "EUR" }] }),
  ])!).tickers).toEqual([
    { symbol: "SOL-USD", exchange: "CCC" }, { symbol: "BTC-USD", exchange: "CCC" }, { symbol: "IBIT", exchange: "" },
    { symbol: "AAPL", exchange: "" }, { symbol: "SAP", exchange: "IBIS" },
  ]);

  // Before the open on Wednesday 9 December 2026: Tuesday's close and its move, and a print made since.
  const now = Date.UTC(2026, 11, 9, 12, 45);
  const quote = (close: number, sessionPercent: number, printed: number): Quote => ({
    symbol: "X", currency: "USD", exchangeName: "NYSE", listingExchangeName: "NYSE", marketState: "PRE", extendedSessionPrint: true,
    price: printed, change: printed - close, changePercent: (printed / close - 1) * 100,
    previousClose: close, previousCloseDate: "2026-12-08", changeSessionDate: "2026-12-09",
    regularClose: close, regularCloseSessionDate: "2026-12-08", regularChange: close - close / (1 + sessionPercent / 100), regularChangePercent: sessionPercent,
    preMarketPrice: printed, preMarketChange: printed - close, preMarketChangePercent: (printed / close - 1) * 100,
    low52w: 100, high52w: 500, lastUpdated: now - 240_000,
  });
  const quotes: Record<string, Quote> = { FELL: quote(376, 3.8, 356.87), ROSE: quote(476.88, 4, 464), CALM: quote(200, 0.4, 201) };
  const card = { id: "s1", symbol: "IBIT", exchange: "", about: null, relation: "direct", direction: "down", line: "Funds had a net outflow.", question: "How have flows changed?", locked: false, plan: "free", rank: 82, day: "2026-12-09" } as const;
  expect(askgSignals({
    names: askgFirstLookNames({ account: [option, held("FELL", "NYSE"), held("ROSE", "NYSE"), held("CALM", "NYSE")], now }),
    quoteOf: (ticker) => quotes[ticker.metadata.ticker] ?? null, nextEarningsOf: () => null, now, feed: [card],
  }).map((signal) => [signal.symbol, signal.kind, signal.line])).toEqual([
    ["IBIT", "data", "Funds had a net outflow."],
    ["FELL", "extended", "Down 5.1% before the open, at $356.87"],
    ["ROSE", "move", "Up 4% on Tuesday, at $476.88"],
  ]);
});

test("the Ask tab finds a layout named like a device-only account and continues after switching", async () => {
  const config = createConfig();
  config.brokerInstances = [{ id: "local-only-ibkr", brokerType: "ibkr", label: "Personal Connection", localOnly: true, config: {} }];
  config.portfolios = [
    { id: "private-holdings", name: DEVICE_ONLY_ACCOUNT.name, currency: "USD", brokerInstanceId: "local-only-ibkr", brokerAccountId: DEVICE_ONLY_ACCOUNT.accountId },
    { id: "manual-holdings", name: DEVICE_ONLY_ACCOUNT.name, currency: "USD" },
  ];
  const layout = config.layouts[1]!;
  layout.name = DEVICE_ONLY_ACCOUNT.name;
  const portfolio = createPaneInstance("portfolio-list", { instanceId: "macro:portfolio", binding: { kind: "none" } });
  portfolio.title = DEVICE_ONLY_ACCOUNT.name;
  portfolio.settings = { visibleCollectionIds: ["manual-holdings"] };
  layout.layout.instances.push(portfolio);
  const app = createApp({ fullView: true }, config);
  app.dispatch({ type: "SET_BROKER_ACCOUNTS", instanceId: "local-only-ibkr", accounts: [DEVICE_ONLY_ACCOUNT] });
  const session = app.session!;
  expect(app.state.activeFullViewId).toBe(ASK_FULL_VIEW);
  await app.ask(`Switch to ${layout.name} and then create a Rates layout`);

  await app.tool("app.get_resource", { resource: "app://layouts" });
  expect(app.posted[0]).toMatchObject({ status: "ok", result: [
    { name: "Main" },
    { name: layout.name, layout: { instances: [expect.anything(), {
      instanceId: portfolio.instanceId, title: portfolio.title, settings: portfolio.settings,
    }] } },
  ] });
  const layouts = app.posted[0]?.result as Array<{ name: string }>;
  await app.tool("layout.switch", { index: layouts.findIndex(({ name }) => name === layout.name) });
  expect(app.state.activeFullViewId).toBeNull();
  expect(app.state.config.activeLayoutIndex).toBe(1);
  expect(app.posted[1]).toMatchObject({ status: "ok", result: { activeLayoutIndex: 1, activeLayoutName: layout.name } });

  await app.tool("layout.new", { name: "Rates" });
  expect(app.session).toBe(session);
  expect(app.posted[2]).toMatchObject({ status: "ok", result: { activeLayoutName: "Rates" } });
  await app.finish();
  expect(session.controller.getState().turns[0]?.status).toBe("complete");
});

test("two Cloud accounts on one local profile only see their own signed-in broker records plus shared local and legacy ones in Ask", async () => {
  const socket = globalThis.WebSocket;
  installTestWebSocket();
  try {
    const config = createConfig();
    const signedInProfile = {
      id: "signed-in-ibkr",
      brokerType: "signed-in",
      label: "Interactive Brokers",
      connectionMode: "ibkr",
      config: {},
      enabled: true,
    };
    config.brokerInstances = [signedInProfile];
    config.portfolios = [
      { id: "manual-shared", name: "Shared Manual", currency: "USD" },
      { id: "broker:signed-in-ibkr:LEGACY-1", name: "Legacy Core", currency: "USD", brokerId: "ibkr", brokerInstanceId: "signed-in-ibkr", brokerAccountId: "LEGACY-1" },
      { id: "broker:signed-in-ibkr:ACCT-A", name: "Account A Margin", currency: "USD", brokerId: "ibkr", brokerInstanceId: "signed-in-ibkr", brokerAccountId: "ACCT-A", cloudAccountId: "account-a" },
      { id: "broker:signed-in-ibkr:ACCT-B", name: "Account B Roth", currency: "USD", brokerId: "ibkr", brokerInstanceId: "signed-in-ibkr", brokerAccountId: "ACCT-B", cloudAccountId: "account-b" },
    ];
    const pfPane = createPaneInstance("portfolio-list", {
      instanceId: "macro:pf",
      binding: { kind: "none" },
      params: { portfolioId: "broker:signed-in-ibkr:ACCT-A" },
    });
    pfPane.settings = { visibleCollectionIds: ["manual-shared", "broker:signed-in-ibkr:ACCT-A", "broker:signed-in-ibkr:ACCT-B"] };
    config.layouts[1]!.layout.instances.push(pfPane);

    // Round-trip persisted snapshots through account-cache as a shared local profile does across restarts/account switches.
    const resources = new MemoryResourceStore();
    const fakeSignedInAdapter = {
      id: "signed-in",
      name: "Signed-in",
      configSchema: [],
      validate: async () => true,
      listAccounts: async () => [],
    } as unknown as BrokerAdapter;
    persistBrokerAccounts(resources, signedInProfile, fakeSignedInAdapter, [
      { accountId: "LEGACY-1", name: "Legacy Core", currency: "USD", source: "cloud" },
      { accountId: "ACCT-A", name: "Account A Margin", currency: "USD", source: "cloud", cloudAccountId: "account-a" },
      { accountId: "ACCT-B", name: "Account B Roth", currency: "USD", source: "cloud", cloudAccountId: "account-b" },
    ]);
    const loadedAccounts = loadPersistedBrokerAccountMap(
      resources,
      config.brokerInstances,
      new Map([["signed-in", fakeSignedInAdapter]]),
    );

    const dataForA = buildASKGUserData({ config, brokerAccounts: loadedAccounts, accountId: "account-a" });
    expect(dataForA?.portfolios?.map((entry) => entry.id)).toEqual([
      "broker:signed-in-ibkr:ACCT-A",
    ]);
    expect(dataForA?.brokerAccounts?.map((entry) => entry.id)).toEqual(["ACCT-A"]);

    const dataForB = buildASKGUserData({ config, brokerAccounts: loadedAccounts, accountId: "account-b" });
    expect(dataForB?.portfolios?.map((entry) => entry.id)).toEqual([
      "broker:signed-in-ibkr:ACCT-B",
    ]);
    expect(dataForB?.brokerAccounts?.map((entry) => entry.id)).toEqual(["ACCT-B"]);

    // Pane attachments for another Cloud account's portfolio or account id are kept local.
    const attachment = (portfolio: string) => ({
      ...attachPane({
        paneId: "portfolio", paneType: "portfolio", title: "Portfolio", code: "PORT", symbol: null,
        args: { portfolio }, visibleText: "Holdings", personal: true,
      }),
      consent: "granted" as const,
    });
    const scopeB = askHiddenBrokerScope(config, { brokerAccounts: loadedAccounts, accountId: "account-b" });
    expect(attachedPaneContext(attachment("broker:signed-in-ibkr:ACCT-A"), scopeB)).toEqual({});
    expect(attachedPaneContext(attachment("ACCT-A"), scopeB)).toEqual({});
    expect(attachedPaneContext(attachment("broker:signed-in-ibkr:ACCT-B"), scopeB)).toMatchObject({
      layout: { attachedPane: { arguments: { portfolio: "broker:signed-in-ibkr:ACCT-B" } } },
    });
    expect(attachedPaneContext(attachment("broker:signed-in-ibkr:LEGACY-1"), scopeB)).toMatchObject({
      layout: { attachedPane: { arguments: { portfolio: "broker:signed-in-ibkr:LEGACY-1" } } },
    });

    // Account B reading resources through the Ask tab never sees Account A's portfolios, snapshots, or layout refs.
    apiClient.setSessionToken("token-b");
    apiClient.restoreCachedUser({ ...verifiedUser, id: "account-b" });
    const app = createApp({ fullView: true }, config);
    app.dispatch({ type: "SET_BROKER_ACCOUNTS", instanceId: signedInProfile.id, accounts: loadedAccounts[signedInProfile.id]! });
    await app.ask("Inspect my portfolios and accounts");
    await app.tool("app.get_resource", { resource: "app://config" });
    await app.tool("app.get_resource", { resource: "app://accounts" });
    await app.tool("app.get_resource", { resource: "app://layouts" });

    expect((app.posted[0]?.result as unknown as AppConfig).portfolios.map((entry) => entry.id)).toEqual([
      "manual-shared",
      "broker:signed-in-ibkr:LEGACY-1",
      "broker:signed-in-ibkr:ACCT-B",
    ]);
    expect(app.posted[1]?.result).toEqual([
      expect.objectContaining({
        brokerInstanceId: "signed-in-ibkr",
        portfolioIds: ["broker:signed-in-ibkr:LEGACY-1", "broker:signed-in-ibkr:ACCT-B"],
        accounts: [
          expect.objectContaining({ accountId: "LEGACY-1" }),
          expect.objectContaining({ accountId: "ACCT-B" }),
        ],
      }),
    ]);
    const macroLayout = (app.posted[2]?.result as Array<Record<string, any>>)[1]!;
    const macroPf = macroLayout.layout.instances.find((pane: Record<string, any>) => pane.instanceId === "macro:pf");
    expect(macroPf.params).not.toHaveProperty("portfolioId");
    expect(macroPf.settings).toEqual({ visibleCollectionIds: ["manual-shared", "broker:signed-in-ibkr:ACCT-B"] });
    await app.finish();
  } finally {
    apiClient.setSessionToken(null);
    apiClient.dispose();
    globalThis.WebSocket = socket;
  }
});

test("omits signed-in excludedAccounts from Ask config, snapshot and layouts across Cloud accounts even when absent from portfolios and persisted snapshots", async () => {
  const socket = globalThis.WebSocket;
  installTestWebSocket();
  try {
    const excludedName = "Roth IRA ····2207";
    const config = createConfig();
    const signedInProfile = {
      id: "signed-in-snaptrade",
      brokerType: "signed-in",
      label: "SnapTrade",
      connectionMode: "snaptrade",
      config: {},
      enabled: true,
      // Account A excluded ST-IRA and ST-TRUST: their portfolios were removed and sync filtered them out before persisting the snapshot.
      excludedAccounts: [
        { accountId: "ST-IRA", name: excludedName },
        { accountId: "ST-TRUST", name: "Account A Family Trust" },
      ],
    };
    config.brokerInstances = [signedInProfile];
    config.portfolios = [
      // Same display name as the excluded account, but a local manual portfolio: kept by id provenance.
      { id: "manual-roth", name: excludedName, currency: "USD" },
      { id: "broker:signed-in-snaptrade:ST-IND", name: "Account A Individual", currency: "USD", brokerId: "snaptrade", brokerInstanceId: "signed-in-snaptrade", brokerAccountId: "ST-IND", cloudAccountId: "account-a" },
      { id: "broker:signed-in-snaptrade:ACCT-B", name: "Account B Core", currency: "USD", brokerId: "snaptrade", brokerInstanceId: "signed-in-snaptrade", brokerAccountId: "ACCT-B", cloudAccountId: "account-b" },
    ];
    // Layout named identically to the excluded account, with a pane holding a stale reference to the excluded portfolio id.
    config.layouts[1]!.name = excludedName;
    const pfPane = createPaneInstance("portfolio-list", {
      instanceId: "macro:excluded-pf",
      binding: { kind: "none" },
      params: { portfolioId: "broker:signed-in-snaptrade:ST-IRA", accountId: "ST-IRA" },
    });
    pfPane.title = excludedName;
    pfPane.settings = { visibleCollectionIds: ["manual-roth", "broker:signed-in-snaptrade:ST-IRA", "broker:signed-in-snaptrade:ACCT-B"] };
    config.layouts[1]!.layout.instances.push(pfPane);

    // Persisted snapshot contains neither ST-IRA nor any owner-tagged row for ST-IRA.
    const resources = new MemoryResourceStore();
    const fakeSignedInAdapter = {
      id: "signed-in",
      name: "Signed-in",
      configSchema: [],
      validate: async () => true,
      listAccounts: async () => [],
    } as unknown as BrokerAdapter;
    persistBrokerAccounts(resources, signedInProfile, fakeSignedInAdapter, [
      { accountId: "ST-IND", name: "Account A Individual", currency: "USD", source: "cloud", cloudAccountId: "account-a" },
      { accountId: "ACCT-B", name: "Account B Core", currency: "USD", source: "cloud", cloudAccountId: "account-b" },
    ]);
    const loadedAccounts = loadPersistedBrokerAccountMap(
      resources,
      config.brokerInstances,
      new Map([["signed-in", fakeSignedInAdapter]]),
    );

    // Switch to Account B on the same local profile and read app://config, app://snapshot, app://layouts and app://accounts.
    apiClient.setSessionToken("token-b");
    apiClient.restoreCachedUser({ ...verifiedUser, id: "account-b" });
    const app = createApp({ fullView: true }, config);
    app.dispatch({ type: "SET_BROKER_ACCOUNTS", instanceId: signedInProfile.id, accounts: loadedAccounts[signedInProfile.id]! });
    await app.ask("Inspect config, snapshot, layouts and accounts");
    await app.tool("app.get_resource", { resource: "app://config" });
    await app.tool("app.get_resource", { resource: "app://snapshot" });
    await app.tool("app.get_resource", { resource: "app://layouts" });
    await app.tool("app.get_resource", { resource: "app://accounts" });

    expect(app.posted[0]).toMatchObject({ status: "ok" });
    const returnedConfig = app.posted[0]?.result as unknown as AppConfig;
    expect(returnedConfig.brokerInstances).toHaveLength(1);
    expect(returnedConfig.brokerInstances[0]?.id).toBe("signed-in-snaptrade");
    expect(returnedConfig.brokerInstances[0]).not.toHaveProperty("excludedAccounts");
    expect(returnedConfig.portfolios.map((entry) => entry.id)).toEqual([
      "manual-roth",
      "broker:signed-in-snaptrade:ACCT-B",
    ]);
    expect(JSON.stringify(returnedConfig)).not.toContain("ST-IRA");
    expect(JSON.stringify(returnedConfig)).not.toContain("ST-TRUST");
    expect(JSON.stringify(returnedConfig)).not.toContain("Account A Family Trust");

    expect(app.posted[1]).toMatchObject({ status: "ok" });
    const snapshot = app.posted[1]?.result as unknown as { config: AppConfig };
    expect(snapshot.config.brokerInstances[0]).not.toHaveProperty("excludedAccounts");
    expect(snapshot.config.portfolios.map((entry) => entry.id)).toEqual([
      "manual-roth",
      "broker:signed-in-snaptrade:ACCT-B",
    ]);
    expect(JSON.stringify(snapshot)).not.toContain("ST-IRA");
    expect(JSON.stringify(snapshot)).not.toContain("ST-TRUST");
    expect(JSON.stringify(snapshot)).not.toContain("Account A Family Trust");

    expect(app.posted[2]).toMatchObject({ status: "ok" });
    const layouts = app.posted[2]?.result as Array<Record<string, any>>;
    expect(layouts[1]!.name).toBe(excludedName);
    const filteredPane = layouts[1]!.layout.instances.find((pane: Record<string, any>) => pane.instanceId === "macro:excluded-pf");
    expect(filteredPane.title).toBe(excludedName);
    expect(filteredPane.params).not.toHaveProperty("portfolioId");
    expect(filteredPane.params).not.toHaveProperty("accountId");
    expect(filteredPane.settings).toEqual({ visibleCollectionIds: ["manual-roth", "broker:signed-in-snaptrade:ACCT-B"] });
    expect(JSON.stringify(layouts)).not.toContain("ST-IRA");

    expect(app.posted[3]).toMatchObject({
      status: "ok",
      result: [expect.objectContaining({
        brokerInstanceId: "signed-in-snaptrade",
        portfolioIds: ["broker:signed-in-snaptrade:ACCT-B"],
        accounts: [expect.objectContaining({ accountId: "ACCT-B" })],
      })],
    });
    await app.finish();
  } finally {
    apiClient.setSessionToken(null);
    apiClient.dispose();
    globalThis.WebSocket = socket;
  }
});

test("a hidden full-window Ask tab gates tool frames without breaking layout.switch from the Ask tab", async () => {
  const app = createApp({ fullView: true });
  expect(app.state.activeFullViewId).toBe(ASK_FULL_VIEW);
  await app.ask("Work while hidden, then switch layouts");

  // User hides the Ask tab manually: a read still runs, so the answer finishes; nothing changes what they look at.
  app.dispatch({ type: "CLOSE_FULL_VIEW" });
  expect(app.state.activeFullViewId).toBeNull();
  await app.tool("app.get_resource", { resource: "app://layouts" });
  await app.tool("layout.new", { name: "Should Not Exist" });
  await app.tool("layout.switch", { index: 1 });
  expect(app.posted[0]).toMatchObject({ status: "ok" });
  expect(app.posted[1]).toMatchObject({ status: "denied" });
  expect(app.posted[2]).toMatchObject({ status: "denied" });
  expect(app.state.config.layouts.map((entry) => entry.name)).toEqual(["Main", "Macro"]);
  expect(app.state.config.activeLayoutIndex).toBe(0);

  // Returning to the Ask tab allows tools again, and layout.switch from Ask still continues its turn.
  app.dispatch({ type: "OPEN_FULL_VIEW", id: ASK_FULL_VIEW });
  app.session?.noteFullViewShown?.();
  await app.tool("app.get_resource", { resource: "app://layouts" });
  expect(app.posted[3]).toMatchObject({ status: "ok" });

  await app.tool("layout.switch", { index: 1 });
  expect(app.posted[4]).toMatchObject({ status: "ok", result: { activeLayoutIndex: 1, activeLayoutName: "Macro" } });
  expect(app.state.activeFullViewId).toBeNull();

  await app.tool("layout.new", { name: "Rates" });
  expect(app.posted[5]).toMatchObject({ status: "ok", result: { activeLayoutName: "Rates" } });
  await app.finish();

  // After the turn ends, a new turn while the Ask tab is still hidden cannot change the layout.
  await app.ask("Run another tool while still hidden");
  await app.tool("layout.new", { name: "Should Not Exist" });
  expect(app.posted[6]).toMatchObject({ status: "denied" });
  await app.finish();
});

test("hiding Ask while a write settles does not let later tools in that turn run", async () => {
  const settling = Promise.withResolvers<void>();
  const app = createApp({ fullView: true, afterMutation: () => settling.promise });
  await app.ask("Rename Main and inspect the layouts");
  const writing = app.tool("layout.rename", { index: 0, name: "Renamed" });
  await settle(() => app.state.config.layouts[0]?.name === "Renamed");
  app.dispatch({ type: "CLOSE_FULL_VIEW" });
  settling.resolve();
  await writing;
  await app.tool("layout.new", { name: "Should Not Exist" });
  expect(app.posted.map((result) => result.status)).toEqual(["ok", "denied"]);
  await app.finish();
});

test("app://config, app://layouts and app://accounts filter device-only broker ids without refusing resources", async () => {
  const config = createConfig();
  config.brokerInstances = [
    { id: "local-only-ibkr", brokerType: "ibkr", label: DEVICE_ONLY_ACCOUNT.name, localOnly: true, config: {} },
    { id: "shared-ibkr", brokerType: "ibkr", label: "Shared IBKR", config: {} },
  ];
  config.portfolios = [
    { id: "private-holdings", name: DEVICE_ONLY_ACCOUNT.name, currency: "USD", brokerInstanceId: "local-only-ibkr", brokerAccountId: DEVICE_ONLY_ACCOUNT.accountId },
    { id: "shared-holdings", name: "Shared Holdings", currency: "USD", brokerInstanceId: "shared-ibkr", brokerAccountId: "shared-acc" },
    { id: "manual-holdings", name: DEVICE_ONLY_ACCOUNT.name, currency: "USD" },
  ];
  const layout = config.layouts[1]!;
  layout.name = DEVICE_ONLY_ACCOUNT.name;
  const portfolio = createPaneInstance("portfolio-list", {
    instanceId: "macro:portfolio",
    binding: { kind: "none" },
    params: { collectionId: "private-holdings" },
  });
  portfolio.title = DEVICE_ONLY_ACCOUNT.name;
  portfolio.settings = { visibleCollectionIds: ["private-holdings", "manual-holdings"] };
  layout.layout.instances.push(portfolio);
  layout.paneState = {
    "macro:portfolio": {
      collectionId: "private-holdings",
      portfolioSourceId: "private-holdings",
      collectionSorts: {
        "private-holdings": { key: "value", dir: "desc" },
        "manual-holdings": { key: "symbol", dir: "asc" },
      },
    },
  };

  const app = createApp({ fullView: true }, config);
  app.dispatch({ type: "SET_BROKER_ACCOUNTS", instanceId: "local-only-ibkr", accounts: [DEVICE_ONLY_ACCOUNT] });
  app.dispatch({ type: "SET_BROKER_ACCOUNTS", instanceId: "shared-ibkr", accounts: [{ accountId: "shared-acc", name: "Shared Account", currency: "USD" }] });
  await app.ask("Check config, layouts and accounts");

  await app.tool("app.get_resource", { resource: "app://config" });
  await app.tool("app.get_resource", { resource: "app://layouts" });
  await app.tool("app.get_resource", { resource: "app://accounts" });

  expect(app.posted[0]).toMatchObject({ status: "ok" });
  expect((app.posted[0]?.result as unknown as AppConfig).brokerInstances.map((entry) => entry.id)).toEqual(["shared-ibkr"]);
  expect((app.posted[0]?.result as unknown as AppConfig).portfolios.map((entry) => entry.id)).toEqual(["shared-holdings", "manual-holdings"]);

  expect(app.posted[1]).toMatchObject({ status: "ok" });
  const macroLayout = (app.posted[1]?.result as Array<Record<string, any>>)[1]!;
  expect(macroLayout.name).toBe(DEVICE_ONLY_ACCOUNT.name);
  const filteredPane = macroLayout.layout.instances.find((pane: Record<string, any>) => pane.instanceId === "macro:portfolio");
  expect(filteredPane.title).toBe(DEVICE_ONLY_ACCOUNT.name);
  expect(filteredPane.params).not.toHaveProperty("collectionId");
  expect(filteredPane.settings).toEqual({ visibleCollectionIds: ["manual-holdings"] });
  expect(macroLayout.paneState["macro:portfolio"]).toEqual({
    collectionSorts: { "manual-holdings": { key: "symbol", dir: "asc" } },
  });

  expect(app.posted[2]).toMatchObject({
    status: "ok",
    result: [expect.objectContaining({ brokerInstanceId: "shared-ibkr", portfolioIds: ["shared-holdings"] })],
  });
  await app.finish();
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

  test("closing Ask Gloom stops its answer and releases it", async () => {
    const app = createApp();
    await app.ask("Make a clean macro tracking screen");
    const session = app.session!;
    app.dispatch({ type: "UPDATE_LAYOUT", layout: removePane(app.state.config.layout, ASKG) });
    // Gone from the screen, and not brought back by a layout change in the grace before it is released.
    app.dispatch({ type: "SWITCH_LAYOUT", index: 1 });
    await app.wait();

    expect(app.stream!.signal.aborted).toBe(true);
    expect(session.controller.getState().turns).toEqual([]);
    expect(app.state.busyPaneIds).toBeUndefined();
    expect(layoutsHolding(app, ASKG)).toEqual([]);
    expect(released()).toBe(true);
  });

  test("an idle conversation, selection and reading position survive a layout switch until deletion", async () => {
    const app = createApp();
    await app.ask("Review the latest results");
    await app.finish();
    const session = app.session;
    const selection = holdPaneSession(ASKG, "askg:selected", () => "answer:turn-1");
    const box: ScrollBoxRenderable = {
      scrollTop: 0, scrollHeight: 100, viewport: { height: 12, width: 80 },
      scrollTo(target) { if (typeof target === "number") this.scrollTop = target; },
    };
    const scroll = holdPaneScroll(ASKG, "askg:scroll", "turn-1", box, "end");
    scroll.restore();
    expect(box.scrollTop).toBe(88);
    scrollBoxByPageKey(box, "home");
    expect(box.scrollTop).toBe(0);
    scrollBoxByPageKey(box, "pagedown");
    expect(box.scrollTop).toBe(11);
    app.dispatch({ type: "SWITCH_LAYOUT", index: 1 });
    scroll.release();
    selection.release();
    await app.wait();
    expect(app.session).toBeNull();
    expect(layoutsHolding(app, ASKG)).toEqual(["Main"]);
    app.dispatch({ type: "SWITCH_LAYOUT", index: 0 });
    expect(app.session).toBe(session);
    const restored = holdPaneSession<string | null>(ASKG, "askg:selected", () => null);
    expect(restored.value).toBe("answer:turn-1");
    restored.release();
    box.scrollTop = 0;
    box.scrollHeight = 0;
    const remount = holdPaneScroll(ASKG, "askg:scroll", "turn-1", box, "end");
    remount.restore();
    box.scrollHeight = 100;
    remount.restore();
    expect(box.scrollTop).toBe(11);
    scrollBoxByPageKey(box, "end");
    expect(box.scrollTop).toBe(88);
    scrollBoxByPageKey(box, "pageup");
    expect(box.scrollTop).toBe(77);
    remount.restore();
    expect(box.scrollTop).toBe(77);
    remount.release();
    app.dispatch({ type: "SWITCH_LAYOUT", index: 1 });
    app.dispatch({ type: "DELETE_LAYOUT", index: 0 });
    await app.wait();
    expect(released()).toBe(true);
  });

  test("a desktop conversation remembers exact pixels but not across conversations", () => {
    const box: ScrollBoxRenderable = {
      scrollTop: 0, scrollHeight: 60, viewport: { height: 10, width: 80 },
      scrollTopPx: 0, scrollHeightPx: 1205, viewportPx: { height: 200, width: 800 },
      scrollTo() {},
      scrollToPixels(target) { if (typeof target === "number") this.scrollTopPx = target; },
    };
    const first = holdPaneScroll(ASKG, "askg:scroll", "first", box, "end");
    first.restore();
    expect(box.scrollTopPx).toBe(1005);
    box.scrollTopPx = 123.5;
    first.release();
    box.scrollTopPx = 0;
    const same = holdPaneScroll(ASKG, "askg:scroll", "first", box, "end");
    same.restore();
    expect(box.scrollTopPx).toBe(123.5);
    same.release();
    const other = holdPaneScroll(ASKG, "askg:scroll", "other", box, "end");
    other.restore();
    expect(box.scrollTopPx).toBe(1005);
    other.release();
  });
});

describe("an Ask Gloom answer out of sight", () => {
  test("the person makes another pane fullscreen: the answer goes on under it, and an idle Ask Gloom there is let go", async () => {
    const app = createApp();
    await app.ask("Make a clean macro tracking screen");
    const session = app.session!;

    app.fullscreen("help:note");
    await app.wait();

    expect(app.stream!.signal.aborted).toBe(false);
    expect(session.controller.getState().turns[0]!.status).toBe("streaming");
    expect(app.session).toBe(session);
    await app.tool("pane.createFromTemplate", { templateId: "rates" });
    expect(onScreen(app.state.config.layout, "help:rates")).toBe(true);
    app.fullscreen(null);
    await app.finish();

    expect(session.controller.getState().turns[0]!.status).toBe("complete");
    expect(app.posted.map((payload) => payload.status)).toEqual(["ok"]);
    expect(app.sessionsMade).toBe(1);
    expect(layoutsHolding(app, ASKG)).toEqual(["Main"]);
    // Done, it unmounts under a fullscreen pane like any other.
    app.fullscreen("help:note");
    await app.wait();
    expect(released()).toBe(true);
  });
});

/** What a full window sends the desktop process: its whole state. */
function sent(state: AppState, revision: number): DesktopSharedStateSnapshot {
  return {
    config: state.config,
    paneState: state.paneState,
    focusedPaneId: state.focusedPaneId,
    statusBarVisible: state.statusBarVisible,
    brokerSyncErrors: state.brokerSyncErrors,
    mainStateRevision: revision,
  };
}

function tabId(workspace: DesktopWorkspace, name: string): string {
  return workspace.getSnapshot().config.layouts.find((tab) => tab.name === name)!.id!;
}

/** The tabs holding a pane, as the desktop process keeps them. */
function tabsHolding(workspace: DesktopWorkspace, paneId: string): string[] {
  return workspace.getSnapshot().config.layouts.filter((tab) => !!findPaneInstance(tab.layout, paneId)).map((tab) => tab.name);
}

function shownTab(workspace: DesktopWorkspace): string {
  const { config } = workspace.getSnapshot();
  return config.layouts[config.activeLayoutIndex]!.name;
}

/**
 * The desktop app with Ask Gloom popped out of the Main tab: the desktop
 * process's shared state, the main window, and the popped-out window running
 * the answer. That window says when its pane is at work and saves its config,
 * as the app does, and is open while the main window's shown tab has Ask Gloom
 * popped out.
 */
function poppedOutDesktop() {
  const config = createConfig({ popOut: true });
  const workspace = createDesktopWorkspace(config, null);
  const shared = () => workspace.getWindowSnapshot(MAIN_WINDOW_ID)!;
  let main = appReducer(createInitialState(config), { type: "HYDRATE_DESKTOP_SNAPSHOT", snapshot: shared() });
  let revision = 0;
  let busy = false;
  let told: AppConfig | null = null;
  const desktop = {
    workspace,
    get main() {
      return main;
    },
    /** The main window takes what the desktop process changed, and the process keeps its windows. */
    takeState() {
      main = appReducer(main, { type: "HYDRATE_DESKTOP_SNAPSHOT", snapshot: shared() });
      popOut.draw();
    },
    /** The main window changes and sends its state; `take: false` sends again before taking the reply. */
    mainDoes(action: AppAction, options: { take?: false } = {}) {
      main = appReducer(main, action);
      workspace.syncMainState(sent(main, ++revision));
      popOut.draw();
      if (options.take !== false) desktop.takeState();
    },
  };
  const popOut = createApp({
    snapshot: shared(),
    draws: (state) => isPaneDetached(workspace.getSnapshot().config.layout, ASKG) && !!findPaneInstance(state.config.layout, ASKG),
    closes: true,
    tell: (state) => {
      const nowBusy = !!state.busyPaneIds?.has(ASKG);
      if (nowBusy !== busy) {
        busy = nowBusy;
        workspace.setPaneBusy(ASKG, busy);
      }
      if (state.config === told) return;
      told = state.config;
      workspace.replaceConfigFromDetachedPane(ASKG, state.config);
      desktop.takeState();
    },
  }, config);
  return Object.assign(desktop, { popOut });
}

type Desktop = ReturnType<typeof poppedOutDesktop>;

describe("an Ask Gloom answer on the desktop", () => {
  test("another window shows a pane on another tab of this one: the answer goes along", async () => {
    const config = createConfig();
    const workspace = createDesktopWorkspace(config, null);
    const app = createApp({ snapshot: workspace.getWindowSnapshot(MAIN_WINDOW_ID)! }, config);
    await app.ask("Make a clean macro tracking screen");
    const session = app.session!;

    // desktop.focusPane from another window: the desktop process shows the
    // Macro tab here; this window takes that state and sends its own back.
    workspace.activateLayout(MAIN_WINDOW_ID, tabId(workspace, "Macro"));
    app.dispatch({ type: "HYDRATE_DESKTOP_SNAPSHOT", snapshot: workspace.getWindowSnapshot(MAIN_WINDOW_ID)! });
    workspace.syncMainState(sent(app.state, 1));
    await app.wait();

    expect(app.stream!.signal.aborted).toBe(false);
    expect(session.controller.getState().turns[0]!.status).toBe("streaming");
    expect(app.state.config.layouts[app.state.config.activeLayoutIndex]!.name).toBe("Macro");
    expect(onScreen(app.state.config.layout, ASKG)).toBe(true);
    expect(layoutsHolding(app, ASKG)).toEqual(["Macro"]);
    expect(tabsHolding(workspace, ASKG)).toEqual(["Macro"]);
    expect(app.session).toBe(session);
    await app.tool("pane.createFromTemplate", { templateId: "rates" });
    expect(onScreen(app.state.config.layout, "help:rates")).toBe(true);
    await app.finish();
    expect(session.controller.getState().turns[0]!.status).toBe("complete");
    expect(app.posted.map((payload) => payload.status)).toEqual(["ok"]);

    app.dispatch({ type: "UPDATE_LAYOUT", layout: removePane(app.state.config.layout, ASKG) });
    await app.wait();
    expect(released()).toBe(true);
  });

  const popOutPaths: Array<{ name: string; change: (desktop: Desktop) => Promise<void> | void; byGloom?: true }> = [
    { name: "the person switches the main window's tab", change: (desktop) => desktop.mainDoes({ type: "SWITCH_LAYOUT", index: 1 }) },
    {
      name: "the main window sends a state built before it took the switch back",
      change: (desktop) => {
        desktop.mainDoes({ type: "SWITCH_LAYOUT", index: 1 }, { take: false });
        desktop.mainDoes({ type: "UPDATE_PANE_STATE", paneId: "help:macro", patch: { cursorSymbol: "SPY" } });
      },
    },
    { name: "Ask Gloom switches layout from its window", change: (desktop) => desktop.popOut.tool("layout.switch", { index: 1 }), byGloom: true },
    {
      name: "another window shows a pane on the Macro tab",
      change: (desktop) => {
        desktop.workspace.activateLayout(MAIN_WINDOW_ID, tabId(desktop.workspace, "Macro"));
        desktop.takeState();
      },
    },
    { name: "the main window deletes the tab it popped out of", change: (desktop) => desktop.mainDoes({ type: "DELETE_LAYOUT", index: 0 }) },
  ];

  for (const path of popOutPaths) {
    test(`popped out, ${path.name}: its window and the answer stay, in the tab shown`, async () => {
      const desktop = poppedOutDesktop();
      const { popOut } = desktop;
      await popOut.ask("Make a clean macro tracking screen");
      const session = popOut.session!;

      await path.change(desktop);
      await popOut.wait();

      expect(popOut.stream!.signal.aborted).toBe(false);
      expect(session.controller.getState().turns[0]!.status).toBe("streaming");
      // The window stayed open: popped out of the tab shown now, and in that tab only.
      expect(shownTab(desktop.workspace)).toBe("Macro");
      expect(isPaneDetached(desktop.workspace.getSnapshot().config.layout, ASKG)).toBe(true);
      expect(tabsHolding(desktop.workspace, ASKG)).toEqual(["Macro"]);
      expect(isPaneDetached(desktop.main.config.layout, ASKG)).toBe(true);
      expect(popOut.session).toBe(session);
      await popOut.finish();

      const turn = session.controller.getState().turns[0]!;
      expect(turn.status).toBe("complete");
      expect(turn.tools.map((row) => row.status)).toEqual(path.byGloom ? ["ok"] : []);
    });
  }

  test("closing the popped-out window stops its answer and lets it go; an idle one stays with its tab", async () => {
    const desktop = poppedOutDesktop();
    await desktop.popOut.ask("Make a clean macro tracking screen");
    // The person closes the window: the desktop process closes its pane.
    desktop.workspace.closeDetachedPane(ASKG);
    desktop.takeState();
    desktop.mainDoes({ type: "SWITCH_LAYOUT", index: 1 });

    expect(desktop.popOut.stream!.signal.aborted).toBe(true);
    expect(tabsHolding(desktop.workspace, ASKG)).toEqual([]);
    expect(released()).toBe(true);

    const idle = poppedOutDesktop();
    idle.mainDoes({ type: "SWITCH_LAYOUT", index: 1 });
    expect(tabsHolding(idle.workspace, ASKG)).toEqual(["Main"]);
    expect(idle.popOut.session).toBeNull();
    expect(released()).toBe(true);
  });

  test("askRailGroup buckets conversations by the reader's configured zone across day boundaries", () => {
    // 2026-12-06T02:00Z is Sat 21:00 in America/New_York and Sun 10:00 in Asia/Singapore.
    const now = Date.parse("2026-12-06T02:00:00Z");
    const conv = (updatedAt: string) => ({ updatedAt, lastMessageAt: updatedAt });
    try {
      // 2026-12-05T15:00Z is Sat 10:00 NY (Today) and Sat 23:00 SGT (Yesterday).
      // 2026-12-05T20:00Z is Sat 15:00 NY (Today) and Sun 04:00 SGT (Today).
      // 2026-12-04T20:00Z is Fri 15:00 NY (Yesterday) and Sat 04:00 SGT (Yesterday).
      // 2026-12-04T06:00Z is Fri 01:00 NY (Yesterday) and Fri 14:00 SGT (This week).
      setReaderClockZone("America/New_York");
      expect(askRailGroup(conv("2026-12-05T15:00:00Z"), now)).toBe("Today");
      expect(askRailGroup(conv("2026-12-05T20:00:00Z"), now)).toBe("Today");
      expect(askRailGroup(conv("2026-12-04T06:00:00Z"), now)).toBe("Yesterday");
      expect(askRailGroup(conv("2026-11-29T06:00:00Z"), now)).toBe("This week");
      expect(askRailGroup(conv("2026-11-27T06:00:00Z"), now)).toBe("Earlier");

      setReaderClockZone("Asia/Singapore");
      expect(askRailGroup(conv("2026-12-05T20:00:00Z"), now)).toBe("Today");
      expect(askRailGroup(conv("2026-12-05T15:00:00Z"), now)).toBe("Yesterday");
      expect(askRailGroup(conv("2026-12-04T06:00:00Z"), now)).toBe("This week");
      expect(askRailGroup(conv("2026-11-28T06:00:00Z"), now)).toBe("Earlier");
    } finally {
      setReaderClockZone(null);
    }
  });
});

describe("Ask Gloom background answers, concurrent panes, search, and follow-up completion", () => {
  function makeMultiStreamTransport() {
    const streams = new Map<string, {
      request: { input: string; conversationId?: string };
      emit: (event: ASKGSseEvent) => void;
      finish: () => void;
      signal: AbortSignal;
    }>();
    const cancelled: string[] = [];
    const posted: ToolResultPayload[] = [];
    let sessionSeq = 0;
    const transport: ASKGTransport = {
      isStreamingSupported: () => true,
      startSession: async () => ({ ...SESSION, sessionId: `s-${++sessionSeq}` }),
      async streamTurn(_sessionId, request, streamOptions) {
        const { promise, resolve, reject } = Promise.withResolvers<void>();
        const signal = streamOptions.signal!;
        signal.addEventListener("abort", () => reject(new Error("aborted")));
        streams.set(request.turnId, {
          request: { input: request.input, conversationId: request.conversationId },
          emit: (event) => streamOptions.onEvent(event),
          finish: resolve,
          signal,
        });
        await promise;
        return "complete";
      },
      postToolResult: async (_sessionId, payload) => {
        posted.push(payload);
        return "accepted";
      },
      cancelTurn: async (_sessionId, turnId) => {
        cancelled.push(turnId);
      },
      listConversations: async () => [],
      loadConversation: async () => null,
      renameConversation: async () => null,
      deleteConversation: async () => false,
      sendFeedback: async () => null,
    };
    return { transport, streams, cancelled, posted };
  }

  test("switching to a new or existing conversation lets a streaming answer finish in the background and saves it", async () => {
    const { transport, streams, cancelled } = makeMultiStreamTransport();
    const runs = new ASKGLiveRunRegistry();
    const state = createInitialState(createConfig());
    let turnSeq = 0;
    const session = createASKGPaneSession(
      {
        config: state.config,
        remoteHandler: null,
        getAppState: () => state,
        dispatch: () => {},
        context: { symbol: null, paneId: "askg:main" },
      },
      {
        transport,
        loadManifest: async () => MANIFEST,
        getExecutor: () => null,
        createId: () => `turn-${++turnSeq}`,
        canAsk: () => true,
      },
      null,
      runs,
    );

    try {
      // 1) Ask a question, then start a new conversation BEFORE any server frame arrives.
      const ask1 = session.controller.ask("Why is 0700:HKEX moving?");
      await settle(() => streams.has("turn-1"));
      const firstStream = streams.get("turn-1")!;
      session.startConversation();

      // The in-flight turn was NOT aborted or cancelled.
      expect(firstStream.signal.aborted).toBe(false);
      expect(cancelled).toEqual([]);
      expect(session.getState().turns).toEqual([]);

      // The conversation list already shows it as answering under its question title.
      let list = mergeConversationsWithLiveRuns([], runs.getSnapshot());
      expect(list).toHaveLength(1);
      expect(list[0]?.title).toBe("Why is 0700:HKEX moving?");
      expect(list[0]?.runStatus).toBe("answering");

      // 2) Server announces conversationId while running in the background; alias resolves cleanly.
      firstStream.emit({
        seq: 1,
        type: "session",
        sessionId: "s-1",
        turnId: "turn-1",
        conversationId: "conv-bg-1",
        model: "gloom-1",
        promptVersion: "v1",
      });
      firstStream.emit({ seq: 2, type: "text-delta", turnId: "turn-1", delta: "Gaming revenue beat." });

      // Refreshing with a stale server list (without conv-bg-1 yet) keeps it in the sidebar.
      list = mergeConversationsWithLiveRuns([
        { id: "conv-old", title: "Old thread", messageCount: 2, lastMessageAt: "2026-12-01T00:00:00Z", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" },
      ], runs.getSnapshot());
      expect(list.map((c) => [c.id, c.runStatus])).toEqual([
        ["conv-bg-1", "answering"],
        ["conv-old", undefined],
      ]);

      // 3) Meanwhile, ask a second question in the new foreground conversation, then open a stored one.
      const ask2 = session.controller.ask("Compare NVDA and AMD");
      await settle(() => streams.has("turn-2"));
      session.openConversation({
        id: "conv-old",
        title: "Old thread",
        messageCount: 2,
        lastMessageAt: "2026-12-01T00:00:00Z",
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-01T00:00:00Z",
        messages: [
          { seq: 1, role: "user", text: "Old question", tools: [], turnId: "old-1", createdAt: "2026-12-01T00:00:00Z" },
          { seq: 2, role: "assistant", text: "Old answer", tools: [], turnId: "old-1", createdAt: "2026-12-01T00:00:00Z" },
        ],
      });
      expect(streams.get("turn-2")!.signal.aborted).toBe(false);
      expect(cancelled).toEqual([]);

      // 4) First background turn finishes -> marked as "done" in the list.
      firstStream.emit({ seq: 3, type: "done", turnId: "turn-1", reason: "complete" });
      firstStream.finish();
      await ask1;
      list = mergeConversationsWithLiveRuns([
        { id: "conv-bg-1", title: "Why is 0700:HKEX moving?", messageCount: 2, lastMessageAt: "2026-12-06T00:00:00Z", createdAt: "2026-12-06T00:00:00Z", updatedAt: "2026-12-06T00:00:00Z" },
      ], runs.getSnapshot());
      expect(list.find((c) => c.id === "conv-bg-1")?.runStatus).toBe("done");

      // 5) Opening conv-bg-1 re-attaches with its full answer and clears the unread "done" mark.
      expect(session.openLiveConversation("conv-bg-1")).toBe(true);
      expect(session.getState().turns[0]?.answer).toBe("Gaming revenue beat.");
      list = mergeConversationsWithLiveRuns([
        { id: "conv-bg-1", title: "Why is 0700:HKEX moving?", messageCount: 2, lastMessageAt: "2026-12-06T00:00:00Z", createdAt: "2026-12-06T00:00:00Z", updatedAt: "2026-12-06T00:00:00Z" },
      ], runs.getSnapshot());
      expect(list.find((c) => c.id === "conv-bg-1")?.runStatus).toBeUndefined();

      // Finish second background turn cleanly.
      const secondStream = streams.get("turn-2")!;
      secondStream.emit({ seq: 1, type: "text-delta", turnId: "turn-2", delta: "NVDA leads on margin." });
      secondStream.emit({ seq: 2, type: "done", turnId: "turn-2", reason: "complete" });
      secondStream.finish();
      await ask2;
    } finally {
      disposeASKGPaneSession(session);
      runs.clear();
    }
  });

  test("explicitly stopped turn before output stays visible and reopens as cancelled", () => {
    const opened = askgReducer(EMPTY_ASKG_CONVERSATION, {
      type: "conversation-opened",
      conversation: {
        id: "conv-stopped",
        title: "Check BOJ rate path",
        messageCount: 2,
        lastMessageAt: "2026-12-06T00:00:00Z",
        createdAt: "2026-12-06T00:00:00Z",
        updatedAt: "2026-12-06T00:00:00Z",
        messages: [
          { seq: 1, role: "user", text: "Check BOJ rate path", tools: [], turnId: "t-stop", createdAt: "2026-12-06T00:00:00Z" },
          { seq: 2, role: "assistant", text: "", tools: [], turnId: "t-stop", createdAt: "2026-12-06T00:00:00Z" },
        ],
      },
    });
    expect(opened.turns).toHaveLength(1);
    expect(opened.turns[0]?.prompt).toBe("Check BOJ rate path");
    expect(opened.turns[0]?.status).toBe("cancelled");
  });

  test("two Ask Gloom panes run questions concurrently without interfering", async () => {
    const { transport, streams } = makeMultiStreamTransport();
    const runs = new ASKGLiveRunRegistry();
    const state = createInitialState(createConfig());
    let turnSeq = 0;
    const makeSession = (paneId: string) => createASKGPaneSession(
      {
        config: state.config,
        remoteHandler: null,
        getAppState: () => state,
        dispatch: () => {},
        context: { symbol: null, paneId },
      },
      {
        transport,
        loadManifest: async () => MANIFEST,
        getExecutor: () => null,
        createId: () => `turn-${++turnSeq}`,
        canAsk: () => true,
      },
      null,
      runs,
    );
    const paneA = makeSession("askg:main");
    const paneB = makeSession("askg:second");
    try {
      const p1 = paneA.controller.ask("Summarize AAPL earnings");
      const p2 = paneB.controller.ask("Summarize MSFT cloud growth");
      await settle(() => streams.has("turn-1") && streams.has("turn-2"));

      const s1 = streams.get("turn-1")!;
      const s2 = streams.get("turn-2")!;
      s1.emit({ seq: 1, type: "session", sessionId: "s-1", turnId: "turn-1", conversationId: "c-a", model: "gloom-1", promptVersion: "v1" });
      s2.emit({ seq: 1, type: "session", sessionId: "s-2", turnId: "turn-2", conversationId: "c-b", model: "gloom-1", promptVersion: "v1" });

      expect(runs.isOpenInOtherPane("c-a", "askg:second")).toBe(true);
      expect(runs.isOpenInOtherPane("c-a", "askg:main")).toBe(false);

      const list = mergeConversationsWithLiveRuns([], runs.getSnapshot());
      expect(list.map((item) => [item.id, item.runStatus]).sort()).toEqual([
        ["c-a", "answering"],
        ["c-b", "answering"],
      ]);

      s1.emit({ seq: 2, type: "text-delta", turnId: "turn-1", delta: "Services grew 14%." });
      s2.emit({ seq: 2, type: "text-delta", turnId: "turn-2", delta: "Azure grew 33%." });
      s1.emit({ seq: 3, type: "done", turnId: "turn-1", reason: "complete" });
      s2.emit({ seq: 3, type: "done", turnId: "turn-2", reason: "complete" });
      s1.finish();
      s2.finish();
      await Promise.all([p1, p2]);

      expect(paneA.getState().turns[0]?.answer).toBe("Services grew 14%.");
      expect(paneB.getState().turns[0]?.answer).toBe("Azure grew 33%.");
    } finally {
      disposeASKGPaneSession(paneA);
      disposeASKGPaneSession(paneB);
      runs.clear();
    }
  });

  test("conversation list search filters titles and cached/live message text", () => {
    const items = [
      { id: "c1", title: "Nvidia Q3 earnings", messageCount: 2, lastMessageAt: "2026-12-06T02:00:00Z", createdAt: "2026-12-06T02:00:00Z", updatedAt: "2026-12-06T02:00:00Z" },
      { id: "c2", title: "Japan rates", messageCount: 2, lastMessageAt: "2026-12-06T01:00:00Z", createdAt: "2026-12-06T01:00:00Z", updatedAt: "2026-12-06T01:00:00Z" },
    ];
    const transcripts: Record<string, string> = {
      c1: "Blackwell supply ramped sharply with 74.8% gross margin.",
      c2: "BOJ held short-term policy rate unchanged at 0.50%.",
    };
    expect(filterConversations(items, "nvidia").map((c) => c.id)).toEqual(["c1"]);
    expect(filterConversations(items, "blackwell margin", (id) => transcripts[id] ?? "").map((c) => c.id)).toEqual(["c1"]);
    expect(filterConversations(items, "boj 0.50%", (id) => transcripts[id] ?? "").map((c) => c.id)).toEqual(["c2"]);
    expect(filterConversations(items, "nonexistent", (id) => transcripts[id] ?? "")).toEqual([]);
  });

  test("composer follow-up completion triggers only for a bare follow-up digit when idle", () => {
    const followUps = [
      "Compare gross margins with AMD",
      "Break down data center revenue by quarter",
      "Check upcoming earnings dates",
    ];
    expect(followUpCompletionForDraft("", followUps, false)).toBeNull();
    expect(followUpCompletionForDraft("1", followUps, false)).toEqual({
      key: "1",
      question: "Compare gross margins with AMD",
    });
    expect(followUpCompletionForDraft("3", followUps, false)).toEqual({
      key: "3",
      question: "Check upcoming earnings dates",
    });
    // Out-of-range digit or any extra text stays normal composer input.
    expect(followUpCompletionForDraft("4", followUps, false)).toBeNull();
    expect(followUpCompletionForDraft("10", followUps, false)).toBeNull();
    expect(followUpCompletionForDraft("1 ", followUps, false)).toBeNull();
    expect(followUpCompletionForDraft("10-K filing", followUps, false)).toBeNull();
    expect(followUpCompletionForDraft("1", followUps, true)).toBeNull();
    expect(followUpCompletionForDraft("1", [], false)).toBeNull();
  });

  test("a detached run denies ui-write, gated, and confirmation calls without invoking the executor, allows reads, and runs writes again after openLiveConversation", async () => {
    const { transport, streams, posted } = makeMultiStreamTransport();
    const runs = new ASKGLiveRunRegistry();
    const state = createInitialState(createConfig());
    const extraTools: ClientToolManifest[] = [
      ...TOOLS,
      {
        name: "watchlist.add",
        source: "remote-op",
        title: "Add to watchlist",
        description: "Add symbol to watchlist",
        writeTier: "user-data",
        confirm: "always",
        timeoutMs: 30_000,
      },
    ];
    const manifest = { tools: extraTools, manifestHash: "sha256:guard-test" };
    const acceptedTransport: ASKGTransport = {
      ...transport,
      startSession: async () => ({
        ...SESSION,
        sessionId: "s-guard",
        manifestHash: manifest.manifestHash,
        acceptedTools: extraTools.map((tool) => tool.name),
      }),
    };

    let getExecutorCalls = 0;
    const gateCalls: string[] = [];
    const executeCalls: string[] = [];
    let nextGate: ASKGToolGate | null = null;
    const executor: ASKGToolExecutor = {
      async gate(call) {
        gateCalls.push(call.name);
        return nextGate;
      },
      async execute(call) {
        executeCalls.push(call.name);
        return {
          turnId: call.turnId,
          toolCallId: call.toolCallId,
          status: "ok",
          result: { ran: call.name },
          truncated: false,
          elapsedMs: 1,
        };
      },
      async undo() {
        return { status: "ok", elapsedMs: 0 };
      },
    };

    let turnSeq = 0;
    const session = createASKGPaneSession(
      {
        config: state.config,
        remoteHandler: null,
        getAppState: () => state,
        dispatch: () => {},
        context: { symbol: null, paneId: "askg:main" },
      },
      {
        transport: acceptedTransport,
        loadManifest: async () => manifest,
        getExecutor: () => {
          getExecutorCalls += 1;
          return executor;
        },
        createId: () => `turn-${++turnSeq}`,
        canAsk: () => true,
      },
      null,
      runs,
    );

    let seq = 0;
    const emitTool = async (
      stream: { emit: (event: ASKGSseEvent) => void },
      turnId: string,
      name: string,
      writeTier: "read" | "ui-write" | "user-data",
      requiresConfirmation = false,
    ) => {
      seq += 1;
      const before = posted.length;
      stream.emit({
        seq,
        type: "tool-call",
        turnId,
        toolCallId: `tc-${seq}`,
        name,
        args: {},
        writeTier,
        requiresConfirmation,
        preview: { operation: name },
        timeoutMs: 30_000,
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      });
      await settle(() => posted.length > before);
      return posted[posted.length - 1]!;
    };

    try {
      const askPromise = session.controller.ask("Switch layouts and summarize NVDA");
      await settle(() => streams.has("turn-1"));
      const stream = streams.get("turn-1")!;
      stream.emit({
        seq: ++seq,
        type: "session",
        sessionId: "s-guard",
        turnId: "turn-1",
        conversationId: "conv-bg-guard",
        model: "gloom-1",
        promptVersion: "v1",
      });

      // Detach into the background by starting a new conversation.
      session.startConversation();
      expect(runs.find("conv-bg-guard")?.attachedPaneIds.size).toBe(0);

      // 1) ui-write call while detached: executor is never invoked, denied result is posted.
      const uiWrite = await emitTool(stream, "turn-1", "layout.switch", "ui-write");
      expect(uiWrite).toMatchObject({ status: "denied", note: DETACHED_TOOL_DENIED_NOTE });
      expect(getExecutorCalls).toBe(0);
      expect(gateCalls).toEqual([]);
      expect(executeCalls).toEqual([]);

      // 2) Confirmation-requiring user-data call while detached: denied immediately, executor never invoked.
      const confirmWrite = await emitTool(stream, "turn-1", "watchlist.add", "user-data", true);
      expect(confirmWrite).toMatchObject({ status: "denied", note: DETACHED_TOOL_DENIED_NOTE });
      expect(getExecutorCalls).toBe(0);
      expect(executeCalls).toEqual([]);

      // 3) Read call whose gate returns "silent" while detached: denied, execute never invoked.
      nextGate = { kind: "silent", recheck: async () => null };
      const silentGated = await emitTool(stream, "turn-1", "app.get_resource", "read");
      expect(silentGated).toMatchObject({ status: "denied", note: DETACHED_TOOL_DENIED_NOTE });
      expect(executeCalls).toEqual([]);

      // 4) Read call whose gate returns "ask" while detached: denied immediately without waiting for approval.
      nextGate = { kind: "ask", title: "Approve action", lines: [], recheck: async () => null };
      const askGated = await emitTool(stream, "turn-1", "app.get_resource", "read");
      expect(askGated).toMatchObject({ status: "denied", note: DETACHED_TOOL_DENIED_NOTE });
      expect(executeCalls).toEqual([]);

      // 5) Pure read call while detached: continues normally.
      nextGate = null;
      const readRes = await emitTool(stream, "turn-1", "app.get_resource", "read");
      expect(readRes).toMatchObject({ status: "ok", result: { ran: "app.get_resource" } });
      expect(executeCalls).toEqual(["app.get_resource"]);

      // 6) Reattach the same run via openLiveConversation -> ui-write runs normally again.
      expect(session.openLiveConversation("conv-bg-guard")).toBe(true);
      expect(runs.find("conv-bg-guard")?.attachedPaneIds.size).toBe(1);
      const reattachedWrite = await emitTool(stream, "turn-1", "layout.switch", "ui-write");
      expect(reattachedWrite).toMatchObject({ status: "ok", result: { ran: "layout.switch" } });
      expect(executeCalls).toEqual(["app.get_resource", "layout.switch"]);

      stream.emit({ seq: ++seq, type: "done", turnId: "turn-1", reason: "complete" });
      stream.finish();
      await askPromise;
    } finally {
      disposeASKGPaneSession(session);
      runs.clear();
    }
  });

  test("detaching a run that already has an open confirmation prompt denies it immediately", async () => {
    const { transport, streams, posted } = makeMultiStreamTransport();
    const runs = new ASKGLiveRunRegistry();
    const state = createInitialState(createConfig());
    const confirmTools: ClientToolManifest[] = [
      {
        name: "watchlist.add",
        source: "remote-op",
        title: "Add to watchlist",
        description: "Add symbol to watchlist",
        writeTier: "user-data",
        confirm: "always",
        timeoutMs: 30_000,
      },
    ];
    const manifest = { tools: confirmTools, manifestHash: "sha256:confirm-bg" };
    const acceptedTransport: ASKGTransport = {
      ...transport,
      startSession: async () => ({
        ...SESSION,
        sessionId: "s-confirm",
        manifestHash: manifest.manifestHash,
        acceptedTools: ["watchlist.add"],
      }),
    };
    const executeCalls: string[] = [];
    const executor: ASKGToolExecutor = {
      gate: async () => null,
      preview: async () => ({ kind: "change", summary: "Add NVDA to Core", confirmKey: "k1" }),
      execute: async (call) => {
        executeCalls.push(call.name);
        return { turnId: call.turnId, toolCallId: call.toolCallId, status: "ok", truncated: false, elapsedMs: 1 };
      },
      undo: async () => ({ status: "ok", elapsedMs: 0 }),
    };

    let turnSeq = 0;
    const session = createASKGPaneSession(
      {
        config: state.config,
        remoteHandler: null,
        getAppState: () => state,
        dispatch: () => {},
        context: { symbol: null, paneId: "askg:main" },
      },
      {
        transport: acceptedTransport,
        loadManifest: async () => manifest,
        getExecutor: () => executor,
        createId: () => `turn-${++turnSeq}`,
        canAsk: () => true,
      },
      null,
      runs,
    );

    try {
      const askPromise = session.controller.ask("Add NVDA to my watchlist");
      await settle(() => streams.has("turn-1"));
      const stream = streams.get("turn-1")!;
      stream.emit({
        seq: 1,
        type: "tool-call",
        turnId: "turn-1",
        toolCallId: "tc-confirm",
        name: "watchlist.add",
        args: { symbol: "NVDA" },
        writeTier: "user-data",
        requiresConfirmation: true,
        preview: { operation: "watchlist.add" },
        timeoutMs: 30_000,
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      });
      await settle(() => session.getState().turns[0]?.tools[0]?.status === "awaiting-confirmation");

      // User starts a new conversation while the confirmation is open -> denied immediately, not left to time out.
      session.startConversation();
      await settle(() => posted.length === 1);
      expect(posted[0]).toMatchObject({ toolCallId: "tc-confirm", status: "denied", note: DETACHED_TOOL_DENIED_NOTE });
      expect(executeCalls).toEqual([]);

      stream.emit({ seq: 2, type: "done", turnId: "turn-1", reason: "complete" });
      stream.finish();
      await askPromise;
    } finally {
      disposeASKGPaneSession(session);
      runs.clear();
    }
  });

  test("deleting a pending run before conversationId cancels it server-side and two panes cannot share one live controller", async () => {
    const { transport, streams, cancelled } = makeMultiStreamTransport();
    const runs = new ASKGLiveRunRegistry();
    const state = createInitialState(createConfig());
    let turnSeq = 0;
    const makeSession = (paneId: string) => createASKGPaneSession(
      {
        config: state.config,
        remoteHandler: null,
        getAppState: () => state,
        dispatch: () => {},
        context: { symbol: null, paneId },
      },
      {
        transport,
        loadManifest: async () => MANIFEST,
        getExecutor: () => null,
        createId: () => `turn-${++turnSeq}`,
        canAsk: () => true,
      },
      null,
      runs,
    );

    const paneA = makeSession("askg:main");
    const paneB = makeSession("askg:second");
    try {
      // 1) Ask in paneA; streamTurn is in flight, before any session/conversationId frame arrives.
      const ask1 = paneA.controller.ask("Pending question");
      await settle(() => streams.has("turn-1"));
      const pendingRun = runs.getSnapshot()[0]!;
      expect(runs.isPendingId(pendingRun.id)).toBe(true);
      expect(runs.ownerPaneId(pendingRun.id)).toBe("askg:main");

      // 2) paneB cannot attach to paneA's active live controller, so cancel in paneB never stops paneA.
      expect(paneB.openLiveConversation(pendingRun.id)).toBe(false);
      paneB.cancel();
      expect(streams.get("turn-1")!.signal.aborted).toBe(false);
      expect(cancelled).toEqual([]);

      // 3) Deleting the pending run before conversationId still cancels turn-1 on the server.
      runs.cancelAndRemove(pendingRun.id);
      expect(streams.get("turn-1")!.signal.aborted).toBe(true);
      expect(cancelled).toEqual(["turn-1"]);
      await ask1;

      // 4) Once paneA detaches a live run, paneB can attach to it exclusively.
      const ask2 = paneA.controller.ask("Second question");
      await settle(() => streams.has("turn-2"));
      const s2 = streams.get("turn-2")!;
      s2.emit({ seq: 1, type: "session", sessionId: "s-2", turnId: "turn-2", conversationId: "conv-handoff", model: "gloom-1", promptVersion: "v1" });
      paneA.startConversation();
      expect(runs.ownerPaneId("conv-handoff")).toBeNull();
      expect(paneB.openLiveConversation("conv-handoff")).toBe(true);
      expect(runs.ownerPaneId("conv-handoff")).toBe("askg:second");
      expect(paneA.openLiveConversation("conv-handoff")).toBe(false);

      s2.emit({ seq: 2, type: "done", turnId: "turn-2", reason: "complete" });
      s2.finish();
      await ask2;
    } finally {
      disposeASKGPaneSession(paneA);
      disposeASKGPaneSession(paneB);
      runs.clear();
    }
  });
});
