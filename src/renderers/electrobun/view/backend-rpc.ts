import { reportAccountAction } from "../../../api-client/session-outcome";
import { Electroview } from "electrobun/view";
import {
  type DesktopCloudSession,
  type DesktopDeepLinkMessage,
  type DesktopBackendRequestArgs,
  type DesktopBackendRequestMethod,
  type DesktopBackendRequestPayload,
  type DesktopBackendRequestResponse,
  type DesktopRestartMessage,
  type ElectrobunBackendInit,
  type RemoteControlRequestMessage,
  type ElectrobunDesktopRpcSchema,
} from "../shared/protocol";
import { decodeRpcResponse, decodeRpcValue, encodeRpcValue } from "../shared/rpc-codec";
import { subscribeCapability, type CapabilitySubscriptionOptions } from "./capability-subscription";
import { connectionHealth, DESKTOP_BRIDGE_CONNECTION_ID } from "../../../core/connection-health";
import { createBridgeHealth, createHostRoute } from "./host-route";
import { createRpcTimeoutClockProbe, nameRpcTimeout, RPC_MAX_REQUEST_TIME_MS } from "./rpc-timeout";
import type { RemoteControlRequest, RemoteControlResponse } from "../../../remote/types";
import type { StallEvent } from "../../../utils/main-thread-stall";
import { publishPluginSeedProgress } from "../../../plugins/seed-progress";

type BackendMessages = ElectrobunDesktopRpcSchema["webview"]["messages"];
type BackendMessageName = keyof BackendMessages;
/** Messages addressed to one context menu, capability subscription or HTTP stream. */
type KeyedBackendMessageName = "context-menu.select" | "capability.event" | "http.stream.chunk";
type BackendMessageListener<K extends BackendMessageName> = (message: BackendMessages[K]) => void;
type RemoteControlRequestHandler = (request: RemoteControlRequest) => Promise<RemoteControlResponse>;

let initSnapshot: ElectrobunBackendInit | null = null;
let pendingCloudSession: { session: DesktopCloudSession | null; version: number } | null = null;
let remoteControlRequestHandler: RemoteControlRequestHandler | null = null;
const messageListeners = new Map<string, Set<(message: unknown) => void>>();
const pendingDesktopDeepLinks: DesktopDeepLinkMessage[] = [];

const CLOUD_PLUGIN_ID = "gloomberb-cloud";
const CLOUD_SESSION_KEYS = ["session", "resume:session"] as const;

function applyCloudSessionToInitSnapshot(session: DesktopCloudSession | null, version: number): void {
  if (!initSnapshot) {
    if (!pendingCloudSession || version > pendingCloudSession.version) {
      pendingCloudSession = { session, version };
    }
    return;
  }
  if (version <= (initSnapshot.cloudSessionVersion ?? 0)) return;
  const cloudState = { ...(initSnapshot.pluginState[CLOUD_PLUGIN_ID] ?? {}) };
  if (session) {
    for (const key of CLOUD_SESSION_KEYS) cloudState[key] = session;
    initSnapshot = {
      ...initSnapshot,
      cloudSessionVersion: version,
      pluginState: { ...initSnapshot.pluginState, [CLOUD_PLUGIN_ID]: cloudState },
    };
    return;
  }
  for (const key of CLOUD_SESSION_KEYS) delete cloudState[key];
  initSnapshot = {
    ...initSnapshot,
    cloudSessionVersion: version,
    pluginState: { ...initSnapshot.pluginState, [CLOUD_PLUGIN_ID]: cloudState },
  };
}

function listenerKey(name: BackendMessageName, key: string | undefined): string {
  return key === undefined ? name : `${name}\u0000${key}`;
}

/** Hands a decoded message to its listeners and returns how many there were. */
function emit<K extends BackendMessageName>(name: K, message: BackendMessages[K], key?: string): number {
  const listeners = messageListeners.get(listenerKey(name, key));
  for (const listener of listeners ?? []) {
    listener(message);
  }
  return listeners?.size ?? 0;
}

function decodeFieldEmitter<
  K extends BackendMessageName,
  F extends keyof BackendMessages[K],
>(name: K, field: F) {
  return (message: BackendMessages[K]) => {
    emit(name, { [field]: decodeRpcValue(message[field]) } as BackendMessages[K]);
  };
}

const rpc = Electroview.defineRPC<ElectrobunDesktopRpcSchema>({
  maxRequestTime: RPC_MAX_REQUEST_TIME_MS,
  handlers: {
    requests: {
      "account.action": async (action) => {
        await reportAccountAction(action);
        return null;
      },
      "remote.request": async (message: RemoteControlRequestMessage) => {
        if (!remoteControlRequestHandler) {
          return {
            ok: false,
            error: {
              code: "remote_unavailable",
              message: "The desktop app has not installed a remote control handler yet.",
            },
          };
        }
        const decoded = decodeRpcValue<RemoteControlRequest>(message.request);
        return encodeRpcValue(await remoteControlRequestHandler(decoded)) as RemoteControlResponse;
      },
    },
    messages: {
      "context-menu.select": (message) => {
        emit("context-menu.select", message, message.requestId);
      },
      "application-menu.select": decodeFieldEmitter("application-menu.select", "command"),
      "desktop.deepLink": (message) => {
        if (typeof message.url !== "string" || !message.url) return;
        const deepLink = { url: message.url };
        if (emit("desktop.deepLink", deepLink) > 0) return;
        pendingDesktopDeepLinks.push(deepLink);
        if (pendingDesktopDeepLinks.length > 20) pendingDesktopDeepLinks.shift();
      },
      "desktop.state": decodeFieldEmitter("desktop.state", "snapshot"),
      "desktop.cloudSession": (message) => {
        const session = decodeRpcValue<DesktopCloudSession | null>(message?.session ?? null);
        const version = typeof message?.version === "number" ? message.version : 0;
        applyCloudSessionToInitSnapshot(session, version);
        emit("desktop.cloudSession", { session, version, outcome: message?.outcome });
      },
      "desktop.dockPreview": decodeFieldEmitter("desktop.dockPreview", "preview"),
      "desktop.themePreview": decodeFieldEmitter("desktop.themePreview", "preview"),
      "desktop.windows": (message) => {
        if (!Array.isArray(message?.windows)) return;
        emit("desktop.windows", { windows: message.windows });
      },
      "desktop.otherWindowTabs": (message) => {
        const tabs = decodeRpcValue<unknown>(message?.tabs);
        if (Array.isArray(tabs)) emit("desktop.otherWindowTabs", { tabs });
      },
      "desktop.focusPane": (message) => {
        if (typeof message?.paneId !== "string" || !message.paneId) return;
        emit("desktop.focusPane", { paneId: message.paneId });
      },
      "desktop.windowVisibility": (message) => {
        emit("desktop.windowVisibility", { visible: message?.visible !== false });
      },
      "desktop.saveFailed": () => {
        emit("desktop.saveFailed", {});
      },
      "update.progress": decodeFieldEmitter("update.progress", "progress"),
      "plugins.updated": (message) => {
        if (!Array.isArray(message?.directories)) return;
        const directories = message.directories.filter((directory): directory is string => typeof directory === "string");
        emit("plugins.updated", { directories });
      },
      // Kept, not handed to a listener: it can arrive before the app is up,
      // and the app reads the latest whenever it looks.
      "plugins.seedProgress": (message) => {
        if (typeof message?.seed?.seq !== "number" || !Array.isArray(message.seed.plugins)) return;
        publishPluginSeedProgress(message.seed);
      },
      "capability.event": (message) => {
        emit("capability.event", {
          subscriptionId: message.subscriptionId,
          event: decodeRpcValue(message.event),
        }, message.subscriptionId);
      },
      "http.stream.chunk": (message) => {
        if (typeof message?.streamId !== "string") return;
        emit("http.stream.chunk", message, message.streamId);
      },
    },
  },
});

const electroview = new Electroview({ rpc });

// The socket is the fast way to the Bun process, not the only one: a request
// goes whenever Electroview can deliver it (see `createHostRoute`).
const hostRoute = createHostRoute({
  socket: () => electroview.hostSocket,
  nativeBridge: () => !!window.__electrobunHostBridge,
});
// What failed for want of an answer is asked again once the bridge answers.
const bridgeHealth = createBridgeHealth(() => connectionHealth.reportRecovery(DESKTOP_BRIDGE_CONNECTION_ID));
const timeoutClock = globalThis.navigator?.platform?.startsWith("Win")
  ? createRpcTimeoutClockProbe(() => rpc.request["runtime.clock"]({}))
  : undefined;

export function backendRequest<T = unknown>(
  method: "capability.invoke",
  payload: DesktopBackendRequestPayload<"capability.invoke">,
): Promise<T>;
export function backendRequest<K extends Exclude<DesktopBackendRequestMethod, "capability.invoke">>(
  method: K,
  ...args: DesktopBackendRequestArgs<K>
): Promise<DesktopBackendRequestResponse<K>>;
export async function backendRequest(
  method: DesktopBackendRequestMethod,
  payload: unknown = null,
): Promise<unknown> {
  const encoded = encodeRpcValue(payload);
  const result = await bridgeHealth.track(async () => {
    await hostRoute.ready(method);
    return nameRpcTimeout(method, payload, (options) => rpc.request["backend.request"]({ method, payload: encoded }, options), timeoutClock);
  });
  return decodeRpcResponse(result);
}

export async function initElectrobunBackend(payload?: { kind?: "main" | "detached"; paneId?: string }): Promise<ElectrobunBackendInit> {
  initSnapshot = await backendRequest("init", payload ?? {});
  if (pendingCloudSession) {
    const { session, version } = pendingCloudSession;
    pendingCloudSession = null;
    applyCloudSessionToInitSnapshot(session, version);
  }
  return initSnapshot;
}

export function requestElectrobunRestart(message: DesktopRestartMessage = {}): void {
  rpc.send["host.restart"](message);
}

/** The Bun process keeps the stall log and sends its report. */
export function sendElectrobunStall(event: StallEvent): void {
  rpc.send["runtime.stall"](event);
}

export function getElectrobunBackendInitSnapshot(): ElectrobunBackendInit | null {
  return initSnapshot;
}

/**
 * The registry reads capability manifests from the init snapshot, which is
 * what the Bun process had at launch. A plugin activated there afterwards
 * hands back the new set, and this is how the view adopts it.
 */
export function replaceElectrobunCapabilityManifests(manifests: ElectrobunBackendInit["capabilityManifests"]): void {
  if (!initSnapshot) return;
  initSnapshot = { ...initSnapshot, capabilityManifests: manifests };
}

export function setElectrobunRemoteRequestHandler(handler: RemoteControlRequestHandler | null): () => void {
  remoteControlRequestHandler = handler;
  return () => {
    if (remoteControlRequestHandler === handler) {
      remoteControlRequestHandler = null;
    }
  };
}

/**
 * Listens for a message the Bun process sends this window. Keyed messages
 * belong to one context menu request, capability subscription or HTTP stream,
 * and only reach the listeners registered under that id. A deep link that
 * arrived before anyone listened is replayed to the first listener.
 */
export function onBackendMessage<K extends Exclude<BackendMessageName, KeyedBackendMessageName>>(
  name: K,
  listener: BackendMessageListener<K>,
): () => void;
export function onBackendMessage<K extends KeyedBackendMessageName>(
  name: K,
  key: string,
  listener: BackendMessageListener<K>,
): () => void;
export function onBackendMessage(
  name: BackendMessageName,
  keyOrListener: string | ((message: never) => void),
  keyedListener?: (message: never) => void,
): () => void {
  const key = typeof keyOrListener === "string" ? keyOrListener : undefined;
  const listener = (keyedListener ?? keyOrListener) as (message: unknown) => void;
  const bucketKey = listenerKey(name, key);
  let listeners = messageListeners.get(bucketKey);
  if (!listeners) {
    listeners = new Set();
    messageListeners.set(bucketKey, listeners);
  }
  listeners.add(listener);
  if (name === "desktop.deepLink") {
    for (const message of pendingDesktopDeepLinks.splice(0)) {
      listener(message);
    }
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && messageListeners.get(bucketKey) === listeners) {
      messageListeners.delete(bucketKey);
    }
  };
}

export function subscribeBackendCapability(options: CapabilitySubscriptionOptions): () => void {
  return subscribeCapability({
    subscribe: (request) => backendRequest("capability.subscribe", request),
    unsubscribe: (subscriptionId) => backendRequest("capability.unsubscribe", { subscriptionId }),
    onEvent: (subscriptionId, listener) => onBackendMessage("capability.event", subscriptionId, (message) => {
      listener(message.event);
    }),
  }, options);
}
