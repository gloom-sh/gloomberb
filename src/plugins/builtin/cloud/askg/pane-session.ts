import { apiClient } from "../../../../api-client";
import type { ASKGConversationDetail } from "../../../../api-client/askg";
import { getVerifiedCloudSession, subscribeVerifiedCloudSession, type VerifiedCloudSession } from "../../../../api-client/verified-session";
import type { RemoteControlHandler } from "../../../../remote/app-host";
import type { AppAction, AppState } from "../../../../state/app/context";
import type { AppConfig } from "../../../../types/config";
import { clearPaneSessions } from "../../../../state/pane-session";
import { createListenerSet } from "../../../../utils/listeners";
import { getCurrentPluginTarget } from "../../../current-target";
import { getSharedRegistry } from "../../../registry";
import type { PluginRegistry } from "../../../registry";
import { placeablePanes } from "./answer-panes";
import { askHiddenBrokerScope } from "./broker-scope";
import type { ASKGPlaceablePane } from "./protocol";
import {
  ASKGSessionController,
  DETACHED_TOOL_DENIED_NOTE,
  type ASKGControllerManifest,
  type ASKGControllerOptions,
  type ASKGToolGuard,
  type ASKGToolGuardContext,
} from "./controller";
import { askgConversationListStore } from "./conversation-store";
import { createASKGRendererToolExecutor, loadASKGClientManifest } from "./host";
import { askgLiveRuns, type ASKGLiveConversation, type ASKGLiveRunRegistry } from "./live-runs";
import { activeTurn, isTurnRunning, type ASKGConversationState } from "./model";
import { attachedPaneContext, type ASKGAttachedPane } from "./pane-attachment";
import { askProfile } from "./profile";
import { ASKGUndoManager } from "./undo";
import { buildASKGUserData } from "./user-data";
import { ASK_FULL_VIEW_ID, ASKG_FULL_VIEW_PANE_ID, setAskFullViewAttention } from "./full-view";

const CLIENT_VERSION = "1";

subscribeVerifiedCloudSession(() => {
  clearPaneSessions("askg:");
  setAskFullViewAttention(false);
});

function clientKind(): "tui" | "desktop" | "web" {
  const target = getCurrentPluginTarget();
  return target === "web" || target === "desktop" ? target : "tui";
}

/** Whether this client draws panes inside an answer (answer-panes.ts): the desktop app and the web terminal, not the terminal. */
export function askgDrawsPanes(): boolean {
  return clientKind() !== "tui";
}

let placeableCache: { registry: PluginRegistry; panes: ASKGPlaceablePane[] } | null = null;
const fullViewGuards = new WeakMap<ASKGSessionController, ASKGToolGuard>();

/** The functions this client draws in an answer, listed once per registry. */
function drawablePanes(): ASKGPlaceablePane[] {
  const registry = getSharedRegistry();
  if (!registry || !askgDrawsPanes()) return [];
  if (placeableCache?.registry !== registry) placeableCache = { registry, panes: placeablePanes(registry) };
  return placeableCache.panes;
}

/** What the pane that is mounted now gives the session; the pane writes it on every render. */
export interface ASKGPaneBindings {
  config: AppConfig;
  remoteHandler: RemoteControlHandler | null;
  getAppState: () => AppState;
  /** The app's dispatch: an answer coming in is reported with it (`SET_PANE_BUSY`). */
  dispatch: (action: AppAction) => void;
  /** The ticker open beside the pane and the pane's own id, read when a question is sent. */
  context: { symbol: string | null; paneId: string };
}

/** The conversation an Ask Gloom pane is in: the transcript on screen and the answer still coming in. */
export interface ASKGPaneSession {
  readonly controller: ASKGSessionController;
  bindings: ASKGPaneBindings;
  /** The pane the conversation on screen is about, read whenever a question goes. */
  attached: { current: ASKGAttachedPane | null };
  /** Whether this pane has already looked for the conversation it showed before. */
  restored: boolean;
  /** Whether the app was last told an answer is coming in (`SET_PANE_BUSY`). */
  busy: boolean;
  /** Subscribes to updates from whichever controller is currently active in this pane. */
  subscribe(listener: () => void): () => void;
  getState(): ASKGConversationState;
  /** Starts a new conversation, letting any running answer finish in the background. */
  startConversation(): void;
  /** Opens a stored conversation, letting any running answer finish in the background. */
  openConversation(conversation: ASKGConversationDetail): void;
  /** Re-attaches directly to a running or recently finished background conversation when present. */
  openLiveConversation(id: string): boolean;
  /** Refreshes the currently open idle transcript with a fresher copy from the server. */
  refreshOpenConversation(conversation: ASKGConversationDetail): void;
  /** Explicitly stops the currently displayed turn. */
  cancel(): void;
  /** Called when the full-window Ask tab is shown again, clearing any self-hidden turn allowance. */
  noteFullViewShown?(): void;
  /** Internal cleanup hook invoked by `disposeASKGPaneSession`. */
  dispose(): void;
}

/**
 * Denies UI-mutating, gated (`silent`/`ask`), non-read, or confirmation-requiring
 * tool calls while a conversation runs in the background (detached from every pane).
 * Read-only calls may continue so background answers can finish normally.
 */
function createDetachedToolGuard(isDetached: () => boolean): ASKGToolGuard {
  return {
    check(call, context?: ASKGToolGuardContext) {
      return isDetached() && !isPlainRead(call, context) ? DETACHED_TOOL_DENIED_NOTE : null;
    },
  };
}

/** A read that touches nothing on screen, waits for no other call and asks nobody. */
function isPlainRead(call: Parameters<ASKGToolGuard["check"]>[0], context: ASKGToolGuardContext | undefined): boolean {
  return call.writeTier === "read"
    && !!context
    && !context.takesTurns
    && context.manifestWriteTier === "read"
    && context.requiresConfirmation !== true
    && context.gate?.kind !== "silent"
    && context.gate?.kind !== "ask";
}

function composeToolGuards(guards: readonly (ASKGToolGuard | undefined)[]): ASKGToolGuard | undefined {
  const active = guards.filter((guard): guard is ASKGToolGuard => Boolean(guard));
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  return {
    check(call, context) {
      for (const guard of active) {
        const denied = guard.check(call, context);
        if (denied) return denied;
      }
      return null;
    },
    noteLayoutNavigation(call) {
      for (const guard of active) guard.noteLayoutNavigation?.(call);
    },
    reset() {
      for (const guard of active) guard.reset?.();
    },
  };
}

/**
 * Keeps a hidden full-window Ask tab from changing the layout someone is
 * looking at: only plain reads run, so an answer still finishes while its
 * reader looks at something else. A turn that hid the tab itself (for example
 * via `layout.switch`) may finish its work on the layout it switched to.
 */
function createFullViewToolGuard(bindings: ASKGPaneBindings, isAttachedToFullView: () => boolean): ASKGToolGuard {
  let selfHiddenTurnId: string | null = null;
  const isVisible = () => {
    const state = bindings.getAppState();
    return state.activeFullViewId === ASK_FULL_VIEW_ID
      && state.config.pluginConfig?.["gloomberb-cloud"]?.askFullView !== false;
  };
  return {
    check(call, context) {
      if (!isAttachedToFullView()) return null;
      if (isVisible()) {
        selfHiddenTurnId = null;
        return null;
      }
      if (selfHiddenTurnId === call.turnId || isPlainRead(call, context)) return null;
      return "The Ask tab is hidden, so this tool call did not run.";
    },
    noteLayoutNavigation(call) {
      if (isAttachedToFullView() && isVisible()) selfHiddenTurnId = call.turnId;
    },
    reset() {
      selfHiddenTurnId = null;
    },
  };
}

function reportBusy(session: ASKGPaneSession, busy: boolean): void {
  if (session.busy === busy) return;
  session.busy = busy;
  session.bindings.dispatch({ type: "SET_PANE_BUSY", paneId: session.bindings.context.paneId, busy });
}

/** `controllerOptions` stands in for the cloud transport, the tool manifest or the executor. */
export function createASKGPaneSession(
  initial: ASKGPaneBindings,
  controllerOptions: Partial<ASKGControllerOptions> = {},
  cloudSession: VerifiedCloudSession | null = getVerifiedCloudSession(),
  runRegistry: ASKGLiveRunRegistry = askgLiveRuns,
): ASKGPaneSession {
  const bindings = { ...initial };
  const attached: ASKGPaneSession["attached"] = { current: null };
  const listeners = createListenerSet();
  const { toolGuard: customToolGuard, ...restControllerOptions } = controllerOptions;

  // Each call and each undo gets a fresh executor, so the tokens live here:
  // an executor's own manager would forget them as soon as its call returned.
  const undoManager = new ASKGUndoManager((request) => {
    const handler = bindings.remoteHandler;
    if (!handler) return Promise.reject(new Error("This window cannot undo tool calls."));
    return handler(request);
  });

  const paneId = () => bindings.context.paneId;

  const createController = (): ASKGSessionController => {
    let controllerRef: ASKGSessionController | null = null;
    const isDetached = (): boolean => {
      if (!controllerRef) return false;
      if (runRegistry.hasController(controllerRef)) {
        return !runRegistry.isAttached(controllerRef);
      }
      return disposed || activeController !== controllerRef;
    };
    const isAttachedToFullView = (): boolean => {
      if (!controllerRef) return false;
      if (runRegistry.hasController(controllerRef)) {
        return runRegistry.isAttachedToPane(controllerRef, ASKG_FULL_VIEW_PANE_ID);
      }
      return !disposed && activeController === controllerRef && paneId() === ASKG_FULL_VIEW_PANE_ID;
    };
    const detachedGuard = createDetachedToolGuard(isDetached);
    const fullViewGuard = createFullViewToolGuard(bindings, isAttachedToFullView);
    const toolGuard = composeToolGuards([detachedGuard, fullViewGuard, customToolGuard]);
    const controller = new ASKGSessionController({
      transport: apiClient.askg,
      accountSignal: cloudSession?.signal,
      canAsk: () => !!cloudSession && !cloudSession.signal.aborted,
      loadManifest: () => loadASKGClientManifest(),
      getExecutor: (manifest: ASKGControllerManifest) => {
        const handler = bindings.remoteHandler;
        if (!handler) return null;
        const appState = bindings.getAppState();
        return createASKGRendererToolExecutor({
          config: appState.config,
          remoteHandler: handler,
          manifest: {
            tools: manifest.tools,
            manifestHash: manifest.manifestHash,
            skipped: [],
          },
          undoManager,
          brokerAccounts: appState.brokerAccounts,
          accountId: cloudSession?.accountId,
        });
      },
      client: { kind: clientKind(), version: CLIENT_VERSION },
      ...(askgDrawsPanes() ? { capabilities: { panes: 1 as const } } : {}),
      getContext: () => {
        const state = bindings.getAppState();
        const userData = buildASKGUserData({
          config: state.config,
          brokerAccounts: state.brokerAccounts,
          accountId: cloudSession?.accountId,
        });
        const profile = askProfile(state.config, cloudSession?.accountId);
        const panes = drawablePanes();
        // The turn being asked is already the last one; the questions on screen are under the one before.
        const suggested = controllerRef?.getState().turns.findLast((turn) => turn.status === "complete")?.followUps;
        // Who is asking, and what this app draws in an answer, go with every question, whatever it is about.
        const person = {
          ...(userData ? { userData } : {}),
          ...(profile ? { profile } : {}),
          ...(panes.length > 0 ? { panes } : {}),
          ...(suggested && suggested.length > 0 ? { suggested } : {}),
        };
        const pane = attached.current;
        // An attached pane is what the question is about: its function, its
        // symbol and, once that may go, what it shows.
        if (pane) {
          const hiddenScope = askHiddenBrokerScope(state.config, {
            brokerAccounts: state.brokerAccounts,
            accountId: cloudSession?.accountId,
          });
          return { ...attachedPaneContext(pane, hiddenScope), ...person };
        }
        return {
          ...(bindings.context.symbol ? { symbol: bindings.context.symbol } : {}),
          paneId: bindings.context.paneId,
          ...person,
        };
      },
      ...restControllerOptions,
      ...(toolGuard ? { toolGuard } : {}),
    });
    controllerRef = controller;
    fullViewGuards.set(controller, fullViewGuard);
    return controller;
  };

  const onRunFinished = (run: ASKGLiveConversation) => {
    if (cloudSession?.signal.aborted) return;
    if (run.conversationId) {
      askgConversationListStore.forgetTranscript(run.conversationId);
    }
    askgConversationListStore.refresh();
    if (paneId() === ASKG_FULL_VIEW_PANE_ID && run.attachedPaneIds.size === 0) {
      const appState = bindings.getAppState();
      if (appState.activeFullViewId !== ASK_FULL_VIEW_ID) {
        setAskFullViewAttention(true);
      }
    }
  };

  let activeController = createController();
  let unsubscribeActive: (() => void) | null = null;
  let disposed = false;

  const syncActiveState = () => {
    if (disposed) return;
    if (activeController.isDisposed()) {
      bindActive(createController());
      return;
    }
    const state = activeController.getState();
    const running = isTurnRunning(state);
    reportBusy(session, running);
    if (running) {
      runRegistry.track(activeController, {
        paneId: paneId(),
        onFinished: onRunFinished,
      });
    }
    runRegistry.setPaneOpenConversation(paneId(), state.conversationId);
  };

  const bindActive = (next: ASKGSessionController) => {
    unsubscribeActive?.();
    activeController = next;
    unsubscribeActive = activeController.subscribe(() => {
      syncActiveState();
      listeners.notify();
    });
    syncActiveState();
    listeners.notify();
  };

  /**
   * Detaches the current controller before switching conversations.
   * Returns true when the caller must bind a fresh controller rather than reusing the old one.
   */
  const detachCurrent = (): boolean => {
    fullViewGuards.get(activeController)?.reset?.();
    const state = activeController.getState();
    const running = isTurnRunning(state);
    const lastTurn = activeTurn(state);
    const keepDetached = running
      || lastTurn?.status === "error"
      || (!state.conversationId && state.turns.length > 0);
    if (keepDetached) {
      runRegistry.track(activeController, {
        paneId: paneId(),
        onFinished: onRunFinished,
      });
      runRegistry.detachFromPane(activeController, paneId());
      return true;
    }
    if (runRegistry.hasController(activeController)) {
      runRegistry.detachFromPane(activeController, paneId());
      return true;
    }
    return false;
  };

  const session: ASKGPaneSession = {
    get controller() {
      return activeController;
    },
    bindings,
    attached,
    restored: false,
    busy: false,
    subscribe(listener) {
      return listeners.subscribe(listener);
    },
    getState() {
      return activeController.getState();
    },
    startConversation() {
      if (disposed) return;
      if (detachCurrent()) {
        bindActive(createController());
        return;
      }
      activeController.startConversation();
    },
    openConversation(conversation) {
      if (disposed) return;
      if (detachCurrent()) {
        const fresh = createController();
        fresh.openConversation(conversation);
        bindActive(fresh);
        return;
      }
      activeController.openConversation(conversation);
    },
    openLiveConversation(id) {
      if (disposed) return false;
      const existing = runRegistry.find(id);
      if (!existing) return false;
      if (existing.controller === activeController) {
        runRegistry.markSeen(id);
        return true;
      }
      const owner = runRegistry.ownerPaneId(id);
      if (owner && owner !== paneId()) return false;
      detachCurrent();
      const attachedRun = runRegistry.attachToPane(id, paneId());
      if (!attachedRun) return false;
      bindActive(attachedRun.controller);
      return true;
    },
    refreshOpenConversation(conversation) {
      if (disposed) return;
      const state = activeController.getState();
      if (isTurnRunning(state) || state.conversationId !== conversation.id) return;
      activeController.openConversation(conversation);
    },
    cancel() {
      if (disposed) return;
      activeController.cancel();
    },
    ...(paneId() === ASKG_FULL_VIEW_PANE_ID
      ? {
        noteFullViewShown: () => {
          fullViewGuards.get(activeController)?.reset?.();
        },
      }
      : {}),
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribeActive?.();
      unsubscribeActive = null;
      fullViewGuards.get(activeController)?.reset?.();
      runRegistry.disposeForClosedPane(activeController, paneId());
      listeners.clear();
    },
  };

  // While an answer comes in the pane is at work: a layout change takes it
  // along rather than leaving it to be released with the answer in it.
  bindActive(activeController);
  return session;
}

/** The pane was closed: the answer coming in stops with it. */
export function disposeASKGPaneSession(session: ASKGPaneSession): void {
  session.attached.current = null;
  session.dispose();
  reportBusy(session, false);
}
