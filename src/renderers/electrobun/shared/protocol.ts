import type { AppSessionSnapshot } from "../../../core/state/session-persistence";
import type { AccountAction } from "../../../api-client/session-outcome";
import type { PersistedAuthUser, SessionOutcome } from "../../../api-client";
import type { PaneRuntimeState } from "../../../core/state/app/state";
import type {
  DesktopDockPreviewState,
  DesktopSharedStateSnapshot,
  DesktopThemePreviewState,
  DesktopWindowInfo,
  OtherWindowTab,
} from "../../../types/desktop-window";
import type { DesktopApplicationMenuCommand } from "../../../types/desktop-menu";
import type { AppConfig, UpdateChannel } from "../../../types/config";
import type { WarmResourceRecord } from "../../../data/memory-resource-store";
import type { ResourceSyncBatch } from "../../../data/durable-resources";
import type { StoredTickerKeys, TickerSaveExpectation } from "../../../data/ticker-writes";
import type { TickerRecord } from "../../../types/ticker";
import type { ReleaseInfo, UpdateCheckResult, UpdateProgress } from "../../../updater";
import type { CapabilityManifest } from "../../../capabilities";
import type { PluginOperationResult, PluginPin } from "../../../plugins/marketplace/store";
import type { PluginSeedProgress } from "../../../plugins/seed-progress";
import type { RemoteControlRequest, RemoteControlResponse } from "../../../remote/types";
import type { HttpProxyRequestEnvelope, HttpProxyResponseEnvelope } from "../../../utils/http-proxy-response";
import type { StallEvent } from "../../../utils/main-thread-stall";
import type { RpcClockSample } from "../../../utils/rpc-timeout-error";
import type { BootFrame } from "../../dom/boot-frame-page";

export const ELECTROBUN_CONTEXT_MENU_ACTION = "gloom.context-menu.select";

export interface ElectrobunBackendInit {
  config: AppConfig;
  sessionSnapshot: AppSessionSnapshot | null;
  desktopSnapshot: DesktopSharedStateSnapshot | null;
  desktopThemePreview: DesktopThemePreviewState;
  pluginState: Record<string, Record<string, unknown>>;
  /** Monotonic cloud auth session generation owned by the Bun backend. */
  cloudSessionVersion?: number;
  /** The cached resources the view's in-memory store starts from: its most recently read, and every broker account snapshot. */
  savedResources?: WarmResourceRecord[];
  capabilityManifests: CapabilityManifest[];
  desktopPlatform: string;
  /** The machine name, which a remote assistant sees this desktop app under. */
  hostName?: string;
  windowKind: "main" | "detached";
  paneId?: string;
  /** A full window's id: `main`, or an extra window's. Absent for a popped-out pane's window. */
  windowId?: string;
  /** Every full window, for moving a tab or pane between them. */
  windows?: DesktopWindowInfo[];
  /** The main window's: the tabs the other windows hold, for cloud sync. */
  otherWindowTabs?: OtherWindowTab[];
  /**
   * The main window's: the plugins the launch is restoring in the background, to bring into its session
   * as they land and to say what could not be installed.
   */
  pluginSeed?: PluginSeedProgress;
  /** What the view needs to send crash reports and usage counts the same way the Bun process would. */
  telemetry: ElectrobunTelemetryInit;
  /** The copy on disk of the ids the view keeps in its own storage (view/view-ids.ts). */
  viewIds: DesktopViewIds;
}

/** Ids the view keeps in its WebView storage, by storage key. */
export type DesktopViewIds = Record<string, string>;

interface ElectrobunTelemetryInit {
  /** Random per-install id from `<dataDir>/install-id`; null when the file could not be written. */
  installId: string | null;
  os: string;
  /** Replaced by `~` in reports; paths from the Bun process reach the view in plugin errors. */
  homeDir: string;
  /** `GLOOMBERB_NO_TELEMETRY` or `DO_NOT_TRACK` in the Bun process's environment. */
  optedOut: boolean;
}

export interface DesktopRestartMessage {
  reason?: string;
  source?: string;
}

export type DesktopWindowControlAction = "minimize" | "toggle-maximize" | "close";

/** The window edges the page pulls itself: the frame's own stop under its top. */
export type DesktopWindowResizeEdge = "top" | "top-left" | "top-right";

export type DesktopContextMenuItem =
  | { type: "divider" }
  | {
    type?: "normal";
    label?: string;
    tooltip?: string;
    action?: string;
    role?: string;
    data?: unknown;
    submenu?: DesktopContextMenuItem[];
    enabled?: boolean;
    checked?: boolean;
    hidden?: boolean;
    accelerator?: string;
  };

export interface DesktopPluginStateSetEntry {
  pluginId: string;
  key: string;
  value: unknown;
  schemaVersion?: number;
}

export interface DesktopCloudSession {
  sessionToken: string;
  user: PersistedAuthUser | null;
}

interface DesktopCloudSessionUpdate {
  session: DesktopCloudSession | null;
  version: number;
  /** How the session ended, as the window that ended it knows it. */
  outcome?: SessionOutcome;
}

export interface DesktopPluginStateMutationResult {
  cloudSessionVersion?: number;
  /** Present when a stale cloud session write or delete was rejected, carrying the authoritative state. */
  rejectedCloudSession?: DesktopCloudSessionUpdate;
}

/** A response the view must read while it arrives, such as the Ask Gloom turn stream. */
export interface DesktopHttpStreamOpenRequest extends HttpProxyRequestEnvelope {
  streamId: string;
}

/** The response head. Its body follows as `http.stream.chunk` messages. */
export type DesktopHttpStreamOpenResponse = Omit<HttpProxyResponseEnvelope, "body" | "bodyBase64">;

/** One slice of a streamed body. */
interface DesktopHttpStreamChunkMessage {
  streamId: string;
  chunk?: string;
  /** A slice of a body whose content type is not text, which `chunk` would mangle. */
  chunkBase64?: string;
  done?: boolean;
  error?: string;
}

interface DesktopCapabilityInvokeRequest {
  capabilityId: string;
  operationId: string;
  payload?: unknown;
  invocationId?: string;
}

export interface DesktopCapabilitySubscribeRequest extends DesktopCapabilityInvokeRequest {
  subscriptionId: string;
}

/** One external plugin, compiled for the view. */
export interface DesktopExternalPluginBundle {
  id: string;
  name: string;
  version: string;
  path: string;
  /** Folder name under the plugins directory. */
  directory: string;
  commit?: string;
  /** `owner/repo` of the checkout's GitHub origin. */
  repo?: string;
  linked?: boolean;
  /** The plugin's logo as a `data:` URL, read from the checkout by the Bun process. */
  icon?: string;
  /** ES module source, absent when `error` or `unsupportedTarget` is set. */
  code?: string;
  targets?: readonly ("cli" | "tui" | "desktop" | "web")[];
  error?: string;
  /** The Gloomberb the checkout declares it needs, when this one is older. */
  needsGloomberb?: string;
  /** The plugin loaded but declares it does not run on the desktop. */
  unsupportedTarget?: "desktop";
  /** The files changed under modules the Bun process already imported; no code is sent. */
  needsRestart?: boolean;
  /** The folder that loads in this one's place, which declares the same plugin id; `error` says so and no code is sent. */
  duplicateOf?: string;
}

/** Outcome of registering a plugin in the Bun process after startup. */
export type DesktopPluginActivationResult =
  | { ok: true; pluginId: string; capabilityManifests: CapabilityManifest[] }
  | { ok: false; error: string };

interface DesktopBackendRequestMap {
  init: {
    request: { kind?: "main" | "detached"; paneId?: string };
    response: ElectrobunBackendInit;
  };
  "account.action": { request: AccountAction; response: null };
  "http.fetch": { request: HttpProxyRequestEnvelope; response: HttpProxyResponseEnvelope };
  "http.stream.open": {
    request: DesktopHttpStreamOpenRequest;
    response: DesktopHttpStreamOpenResponse;
  };
  "http.stream.cancel": { request: { streamId: string }; response: null };
  "capability.invoke": { request: DesktopCapabilityInvokeRequest; response: unknown };
  "capability.cancel": { request: { invocationId: string }; response: null };
  "capability.subscribe": { request: DesktopCapabilitySubscribeRequest; response: null };
  "capability.unsubscribe": { request: { subscriptionId: string }; response: null };
  /** A full window's whole state. `baseSeq` names the last state it took from here; null, its own last sync. */
  "desktop.syncMainState": { request: { snapshot: DesktopSharedStateSnapshot; baseSeq?: number | null }; response: null };
  "desktop.setThemePreview": { request: { preview: DesktopThemePreviewState }; response: null };
  "desktop.replaceDetachedPaneState": {
    request: { paneId: string; paneState: PaneRuntimeState };
    response: null;
  };
  /** From a popped-out pane's window: whether its pane is at work, so it keeps the window across tab changes. */
  "desktop.setPaneBusy": { request: { busy: boolean }; response: null };
  "desktop.popOutPane": { request: { paneId: string }; response: null };
  "desktop.dockDetachedPane": {
    request: { paneId: string; edge?: "left" | "right" | "top" | "bottom" };
    response: null;
  };
  "desktop.closeDetachedPane": { request: { paneId: string }; response: null };
  "desktop.focusDetachedPane": { request: { paneId: string }; response: null };
  "desktop.openWindow": { request: null; response: null };
  /** `windowId` null moves it to a new window. False when it cannot go. */
  "desktop.moveLayoutToWindow": { request: { layoutId: string; windowId: string | null }; response: boolean };
  "desktop.movePaneToWindow": { request: { paneId: string; windowId: string | null }; response: boolean };
  "desktop.focusWindow": { request: { windowId: string }; response: null };
  /** Brings forward the full window that shows a pane, on its tab, with the pane focused. False when no window has it. */
  "desktop.focusPane": { request: { paneId: string }; response: boolean };
  "pluginState.setMany": {
    request: { entries: DesktopPluginStateSetEntry[]; cloudSessionVersion?: number; immediate?: boolean };
    response: DesktopPluginStateMutationResult | null;
  };
  "pluginState.delete": {
    request: { pluginId: string; key: string; cloudSessionVersion?: number; sessionOutcome?: SessionOutcome };
    response: DesktopPluginStateMutationResult | null;
  };
  "plugins.listExternal": { request: null; response: DesktopExternalPluginBundle[] };
  "plugins.install": { request: { ref: string; pin?: PluginPin; reviewed?: boolean }; response: PluginOperationResult };
  "plugins.update": { request: { directory: string; pin?: PluginPin }; response: PluginOperationResult };
  "plugins.remove": { request: { directory: string }; response: PluginOperationResult };
  /** Remote default-branch heads by folder, for plugins the registry does not pin. */
  "plugins.remoteHeads": { request: { directories: string[] }; response: Record<string, string> };
  /** Compiles one plugin directory, fresh, for activation in the view. */
  "plugins.bundle": { request: { directory: string }; response: DesktopExternalPluginBundle | null };
  /** Loads and registers the plugin in the Bun process, where capabilities and brokers execute. */
  "plugins.activate": { request: { directory: string }; response: DesktopPluginActivationResult };
  "plugins.deactivate": { request: { pluginId: string }; response: { capabilityManifests: CapabilityManifest[] } };
  "host.exit": { request: null; response: null };
  "host.windowControl": { request: { action: DesktopWindowControlAction }; response: null };
  "host.windowFullscreen": { request: null; response: boolean };
  "host.windowMaximized": { request: null; response: boolean };
  /** Windows: moves the window with the pointer through the system's own move loop. */
  "host.startWindowDrag": { request: null; response: null };
  /** Windows: resizes the window from its top edge through the system's own size loop. */
  "host.startWindowResize": { request: { edge: DesktopWindowResizeEdge }; response: null };
  "host.openExternal": { request: { url: string }; response: boolean };
  "host.copyText": { request: { text: string }; response: null };
  "host.focusWindow": { request: null; response: null };
  "host.copyPngImage": { request: { pngBase64: string }; response: null };
  "host.readText": { request: null; response: string };
  "host.saveTextFile": {
    request: { name: string; text: string; mimeType: string };
    response: string;
  };
  "host.notify": {
    request: { title?: string; body?: string; subtitle?: string; sound?: string };
    response: null;
  };
  "host.showContextMenu": { request: { menu: DesktopContextMenuItem[] }; response: boolean };
  /** The layout the main window draws at the next launch before its script loads (dom/boot-frame.ts). Only the main window's is kept. */
  "host.saveBootFrame": { request: { frame: BootFrame }; response: null };
  /** The ids the view keeps in its storage, for the copy on disk. Only the main window's are kept. */
  "host.saveViewIds": { request: { ids: DesktopViewIds }; response: null };
  /** The unread count for the Dock icon badge: `""` (none), `"1"` to `"99"` or `"99+"`. Only the main window's is applied. */
  "host.setAppBadge": { request: { label: string }; response: null };
  /** `channel` absent (an older view) means stable. */
  "update.check": { request: { currentVersion: string; channel?: UpdateChannel }; response: UpdateCheckResult };
  /** Downloads and stages the update. It ends in `ready` and never relaunches the app. */
  "update.start": { request: { release: ReleaseInfo }; response: null };
  /** Installs the staged update and relaunches. Sent only when the user presses Restart. */
  "update.apply": { request: null; response: null };
  "ticker.loadAll": { request: "snapshot" | { keys: readonly string[] } | null; response: TickerRecord[] };
  /** Changes when another program commits to the database (`TickerStore.changesElsewhere`). */
  "ticker.changesElsewhere": { request: null; response: number | null };
  /** The rows another program deleted that the backend held (`TickerRepository.takeRowsDeletedElsewhere`). */
  "ticker.takeDeletedElsewhere": { request: null; response: string[] };
  "ticker.stored": { request: null; response: StoredTickerKeys };
  "ticker.load": { request: { symbol: string }; response: TickerRecord | null };
  "ticker.loadMany": { request: { symbols: readonly string[] }; response: TickerRecord[] };
  "ticker.save": { request: { ticker: TickerRecord; snapshot?: TickerSaveExpectation }; response: TickerRecord | null };
  "ticker.delete": { request: { symbol: string }; response: null };
  "config.save": { request: { config: AppConfig; replaceWorkspace?: boolean }; response: null };
  "config.claimReleaseNotes": { request: { version: string }; response: boolean };
  "config.resetAllData": { request: { dataDir: string }; response: null };
  "config.export": { request: { config: AppConfig; destPath: string }; response: null };
  "config.import": { request: { dataDir: string; srcPath: string }; response: AppConfig };
  "session.set": {
    request: { sessionId: string; value: unknown; schemaVersion?: number };
    response: null;
  };
  "session.delete": { request: { sessionId: string }; response: null };
  /** What the view's plugin and pane caches saved, dropped and read since its last batch. */
  "resources.sync": { request: ResourceSyncBatch; response: null };
}

export type DesktopBackendRequestMethod = keyof DesktopBackendRequestMap;
export type DesktopBackendRequestPayload<K extends DesktopBackendRequestMethod> =
  DesktopBackendRequestMap[K]["request"];
export type DesktopBackendRequestResponse<K extends DesktopBackendRequestMethod> =
  DesktopBackendRequestMap[K]["response"];
type DesktopBackendRequestFor<K extends DesktopBackendRequestMethod> = {
  [Method in K]: {
    method: Method;
    payload: DesktopBackendRequestPayload<Method>;
  };
}[K];
export type DesktopBackendRequest = DesktopBackendRequestFor<DesktopBackendRequestMethod>;
export type DesktopBackendRequestArgs<K extends DesktopBackendRequestMethod> =
  null extends DesktopBackendRequestPayload<K>
    ? [payload?: DesktopBackendRequestPayload<K>]
    : [payload: DesktopBackendRequestPayload<K>];

export type DesktopCapabilityRequest = DesktopBackendRequestFor<Extract<DesktopBackendRequestMethod, `capability.${string}`>>;
export type DesktopHttpStreamRequest = DesktopBackendRequestFor<Extract<DesktopBackendRequestMethod, `http.stream.${string}`>>;
export type DesktopWorkspaceRequest = DesktopBackendRequestFor<Extract<DesktopBackendRequestMethod, `desktop.${string}`>>;
export type DesktopPluginStateRequest = DesktopBackendRequestFor<Extract<DesktopBackendRequestMethod, `pluginState.${string}`>>;
export type DesktopHostRequest = DesktopBackendRequestFor<Extract<DesktopBackendRequestMethod, `host.${string}`>>;
export type DesktopCoreRequest = DesktopBackendRequestFor<
  Extract<
    DesktopBackendRequestMethod,
    `update.${string}` | `ticker.${string}` | `config.${string}` | `session.${string}`
  >
>;
export type DesktopResourceRequest = DesktopBackendRequestFor<Extract<DesktopBackendRequestMethod, `resources.${string}`>>;

interface BackendRequestPayload {
  method: DesktopBackendRequestMethod;
  payload?: unknown;
}

export interface ContextMenuSelectMessage {
  requestId: string;
  itemId: string;
}

interface ApplicationMenuSelectMessage {
  command: DesktopApplicationMenuCommand;
}

interface DesktopStateMessage {
  snapshot: DesktopSharedStateSnapshot;
}

interface DesktopDockPreviewMessage {
  preview: DesktopDockPreviewState;
}

interface DesktopThemePreviewMessage {
  preview: DesktopThemePreviewState;
}

interface UpdateProgressMessage {
  progress: UpdateProgress;
}

interface CapabilityEventMessage {
  subscriptionId: string;
  event: unknown;
}

type HttpStreamChunkMessage = DesktopHttpStreamChunkMessage;

export interface DesktopDeepLinkMessage {
  url: string;
}

interface DesktopWindowsMessage {
  windows: DesktopWindowInfo[];
}

interface DesktopOtherWindowTabsMessage {
  /** `OtherWindowTab[]`, encoded as the shared state is. */
  tabs: unknown;
}

interface DesktopFocusPaneMessage {
  paneId: string;
}

/** The window was minimized or brought back; a page cannot always tell by itself. */
interface DesktopWindowVisibilityMessage {
  visible: boolean;
}

/** A window change no request waited on (a window closed, a pane docked) could not be saved; to the main window. */
type DesktopSaveFailedMessage = Record<string, never>;

/** Plugin folders the Bun process updated in the background, for the main window to bring into its session. */
interface PluginsUpdatedMessage {
  directories: string[];
}

/** The launch's restore of plugins that moved into their own repositories, after a change. */
interface PluginSeedProgressMessage {
  seed: PluginSeedProgress;
}

export interface RemoteControlRequestMessage {
  request: RemoteControlRequest;
}

export interface ElectrobunDesktopRpcSchema {
  bun: {
    requests: {
      "backend.request": {
        params: BackendRequestPayload;
        response: unknown;
      };
      "runtime.clock": { params: Record<string, never>; response: RpcClockSample | null };
    };
    messages: {
      "host.restart": DesktopRestartMessage;
      /** A window froze; the Bun process keeps the stall log and its report. */
      "runtime.stall": StallEvent;
    };
  };
  webview: {
    requests: {
      "account.action": { params: AccountAction; response: null };
      "remote.request": {
        params: RemoteControlRequestMessage;
        response: RemoteControlResponse;
      };
    };
    messages: {
      "context-menu.select": ContextMenuSelectMessage;
      "application-menu.select": ApplicationMenuSelectMessage;
      "desktop.state": DesktopStateMessage;
      "desktop.cloudSession": DesktopCloudSessionUpdate;
      "desktop.dockPreview": DesktopDockPreviewMessage;
      "desktop.themePreview": DesktopThemePreviewMessage;
      "desktop.deepLink": DesktopDeepLinkMessage;
      "desktop.windows": DesktopWindowsMessage;
      "desktop.otherWindowTabs": DesktopOtherWindowTabsMessage;
      "desktop.focusPane": DesktopFocusPaneMessage;
      "desktop.windowVisibility": DesktopWindowVisibilityMessage;
      "desktop.saveFailed": DesktopSaveFailedMessage;
      "plugins.updated": PluginsUpdatedMessage;
      "plugins.seedProgress": PluginSeedProgressMessage;
      "update.progress": UpdateProgressMessage;
      "capability.event": CapabilityEventMessage;
      "http.stream.chunk": HttpStreamChunkMessage;
    };
  };
}
