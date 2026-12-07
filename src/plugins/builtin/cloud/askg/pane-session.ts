import { apiClient } from "../../../../api-client";
import { getVerifiedCloudSession, subscribeVerifiedCloudSession, type VerifiedCloudSession } from "../../../../api-client/verified-session";
import type { RemoteControlHandler } from "../../../../remote/app-host";
import type { AppAction, AppState } from "../../../../state/app/context";
import type { AppConfig } from "../../../../types/config";
import { clearPaneSessions } from "../../../../state/pane-session";
import { cloudDataScope } from "../../../../sync/local-only";
import { isSignedInBrokerProfile } from "../../../../brokers/signed-in/profile";
import { getCurrentPluginTarget } from "../../../current-target";
import { getSharedRegistry } from "../../../registry";
import type { PluginRegistry } from "../../../registry";
import { placeablePanes } from "./answer-panes";
import type { ASKGPlaceablePane } from "./protocol";
import { ASKGSessionController, type ASKGControllerManifest, type ASKGControllerOptions } from "./controller";
import { createASKGRendererToolExecutor, loadASKGClientManifest } from "./host";
import { isTurnRunning } from "./model";
import { attachedPaneContext, type ASKGAttachedPane } from "./pane-attachment";
import { askProfile } from "./profile";
import { ASKGUndoManager } from "./undo";
import { buildASKGUserData } from "./user-data";
import { setAskFullViewAttention } from "./full-view";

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
  inView?: boolean;
}

/** The conversation an Ask Gloom pane is in: the transcript on screen and the answer still coming in. */
export interface ASKGPaneSession {
  controller: ASKGSessionController;
  bindings: ASKGPaneBindings;
  /** The pane the conversation on screen is about, read whenever a question goes. */
  attached: { current: ASKGAttachedPane | null };
  /** Whether this pane has already looked for the conversation it showed before. */
  restored: boolean;
  /** Whether the app was last told an answer is coming in (`SET_PANE_BUSY`). */
  busy: boolean;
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
): ASKGPaneSession {
  const bindings = { ...initial };
  const attached: ASKGPaneSession["attached"] = { current: null };
  // Each call and each undo gets a fresh executor, so the tokens live here:
  // an executor's own manager would forget them as soon as its call returned.
  const undoManager = new ASKGUndoManager((request) => {
    const handler = bindings.remoteHandler;
    if (!handler) return Promise.reject(new Error("This window cannot undo tool calls."));
    return handler(request);
  });
  const controller = new ASKGSessionController({
    transport: apiClient.askg,
    accountSignal: cloudSession?.signal,
    canAsk: () => !!cloudSession && !cloudSession.signal.aborted,
    isInView: () => bindings.inView !== false,
    loadManifest: () => loadASKGClientManifest(),
    getExecutor: (manifest: ASKGControllerManifest) => {
      const handler = bindings.remoteHandler;
      if (!handler) return null;
      return createASKGRendererToolExecutor({
        config: bindings.config,
        getConfig: () => bindings.getAppState().config,
        cloudAccountId: cloudSession?.accountId,
        remoteHandler: handler,
        manifest: {
          tools: manifest.tools,
          manifestHash: manifest.manifestHash,
          skipped: [],
        },
        undoManager,
      });
    },
    client: { kind: clientKind(), version: CLIENT_VERSION },
    ...(askgDrawsPanes() ? { capabilities: { panes: 1 as const } } : {}),
    getContext: () => {
      const state = bindings.getAppState();
      const cloudAccountId = cloudSession?.accountId;
      const brokerAccounts = cloudAccountId && state.brokerCloudAccountId === cloudAccountId
        ? state.brokerAccounts
        : Object.fromEntries(state.config.brokerInstances.filter((instance) => !isSignedInBrokerProfile(instance)).map((instance) => (
          [instance.id, state.brokerAccounts[instance.id] ?? []]
        )));
      const userData = buildASKGUserData({
        config: state.config,
        cloudAccountId,
        brokerAccounts,
        tickers: state.tickers.values(),
      });
      const profile = askProfile(state.config, cloudSession?.accountId);
      const panes = drawablePanes();
      // Who is asking, and what this app draws in an answer, go with every question, whatever it is about.
      const person = {
        ...(userData ? { userData } : {}),
        ...(profile ? { profile } : {}),
        ...(panes.length > 0 ? { panes } : {}),
      };
      const pane = attached.current;
      // An attached pane is what the question is about: its function, its
      // symbol and, once that may go, what it shows.
      if (pane) return { ...attachedPaneContext(pane, cloudDataScope(state.config, cloudAccountId)), ...person };
      return {
        ...(bindings.context.symbol ? { symbol: bindings.context.symbol } : {}),
        paneId: bindings.context.paneId,
        ...person,
      };
    },
    ...controllerOptions,
  });
  const session: ASKGPaneSession = { controller, bindings, attached, restored: false, busy: false };
  // While an answer comes in the pane is at work: a layout change takes it
  // along rather than leaving it to be released with the answer in it.
  controller.subscribe(() => reportBusy(session, isTurnRunning(controller.getState())));
  return session;
}

/** The pane was closed: the answer coming in stops with it. */
export function disposeASKGPaneSession(session: ASKGPaneSession): void {
  session.attached.current = null;
  session.controller.dispose();
  reportBusy(session, false);
}
