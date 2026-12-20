import { existsSync } from "fs";
import { makePrivateDirSync } from "../../../../utils/private-files";
import { homedir, hostname } from "os";
import { getGloomberbDirs } from "../../../../data/config/home";
import { resolveInitialAppConfig } from "../../../../app/app-bootstrap-state";
import type { AppServices } from "../../../../core/app-services";
import { prepareExtractedPluginSeed } from "../../../../cli/restore-plugins";
import { getPluginSeedProgress, type PluginSeedRecord } from "../../../../plugins/seed-progress";
import { logFailure } from "../../../../utils/log-failure";
import {
  getDataDir,
  initDataDir,
  saveConfig,
} from "../../../../data/config/store";
import type { AppConfig } from "../../../../types/config";
import { loadDesktopViewResources } from "./view-resources";
import {
  loadDesktopPluginState,
} from "./plugin-state";
import { createDesktopWorkspace } from "./workspace";
import {
  MAIN_WINDOW_RPC_KEY,
  paneIdFromDetachedRpcKey,
} from "../window/focus";
import type { DesktopBackendRequestPayload, ElectrobunBackendInit } from "../../shared/protocol";
import type { CapabilityRegistry } from "../../../../capabilities";
import { telemetryOptedOut } from "../../../../telemetry/crash-reports";
import { describeNodeOs, readOrCreateInstallId } from "../../../../telemetry/crash-reports-node";
import type { DesktopBackend, DesktopRpc } from "./backend";
import { readDesktopViewIds } from "./view-ids";
import { markStartupComplete } from "../../../../utils/main-thread-stall";

interface DesktopWindowTarget {
  kind: "main" | "detached";
  paneId?: string;
  /** A full window's id: the main window's, or an extra window's. */
  windowId?: string;
}

function normalizeInitWindowTarget(
  rpcKey: string | undefined,
  payload: DesktopBackendRequestPayload<"init">,
): DesktopWindowTarget {
  if (rpcKey === MAIN_WINDOW_RPC_KEY) return { kind: "main", windowId: MAIN_WINDOW_RPC_KEY };

  const detachedPaneId = paneIdFromDetachedRpcKey(rpcKey);
  if (detachedPaneId) {
    return {
      kind: "detached",
      paneId: detachedPaneId,
    };
  }
  // Every other window the backend opens is a full window with its own tabs.
  if (rpcKey) return { kind: "main", windowId: rpcKey };

  const kind = payload.kind === "detached" ? "detached" : "main";
  return {
    kind,
    paneId: kind === "detached" && typeof payload.paneId === "string" && payload.paneId.length > 0
      ? payload.paneId
      : undefined,
  };
}

export function desktopRendererCapabilityManifests(registry: CapabilityRegistry) {
  return registry.manifests({ rendererOnly: true, includeDisabled: true });
}

function buildInitializationPayload(
  backend: DesktopBackend,
  config: AppConfig,
  services: AppServices,
  windowTarget: DesktopWindowTarget,
  windowKey: string | undefined,
): ElectrobunBackendInit {
  const mainWindow = windowTarget.windowId === MAIN_WINDOW_RPC_KEY;
  // The main window brings in the plugins the launch restores as they land,
  // and says what it could not install; later changes follow as messages.
  const pluginSeed = mainWindow ? getPluginSeedProgress() : null;
  // Each full window draws its own tabs; a popped-out pane's draws the main window's.
  const projected = backend.workspace?.getWindowSnapshot(windowTarget.windowId ?? MAIN_WINDOW_RPC_KEY) ?? null;
  const desktopSnapshot = projected ? backend.stateBroadcaster.stamp(projected) : null;
  if (desktopSnapshot && windowKey) backend.workspace?.noteDelivered(windowKey, desktopSnapshot.stateSeq!, desktopSnapshot);
  return {
    config: desktopSnapshot?.config ?? config,
    sessionSnapshot: backend.getSessionSnapshot(),
    desktopSnapshot,
    desktopThemePreview: backend.stateBroadcaster.currentThemePreview,
    pluginState: loadDesktopPluginState(services.pluginRegistry),
    cloudSessionVersion: backend.cloudSessionState?.version ?? 0,
    savedResources: loadDesktopViewResources(services, config),
    capabilityManifests: desktopRendererCapabilityManifests(services.pluginRegistry.capabilities),
    desktopPlatform: process.platform,
    hostName: hostname(),
    windowKind: windowTarget.kind,
    paneId: windowTarget.paneId,
    ...(windowTarget.windowId ? { windowId: windowTarget.windowId, windows: backend.windowInfos() } : {}),
    ...(mainWindow ? { otherWindowTabs: backend.otherWindowTabsForInit() } : {}),
    ...(pluginSeed ? { pluginSeed } : {}),
    telemetry: {
      installId: readOrCreateInstallId(config.dataDir),
      os: describeNodeOs(),
      homeDir: homedir(),
      optedOut: telemetryOptedOut(process.env),
    },
    viewIds: readDesktopViewIds(config.dataDir),
  };
}

async function resolveDesktopDataDir(): Promise<string> {
  const dataDir = await getDataDir() ?? getGloomberbDirs().data;
  if (!existsSync(dataDir)) {
    makePrivateDirSync(dataDir);
  }
  return dataDir;
}

/** The launch work, in order. Injected so a test can watch the order without a data folder. */
export interface DesktopLaunchSteps {
  readConfig(): Promise<AppConfig>;
  saveConfig(config: AppConfig): Promise<void>;
  /**
   * Plans the restore of plugins that moved into their own repositories: the record to merge into the
   * config, and the installs to start once the services are up.
   */
  planPluginRestore(): Promise<{ record: PluginSeedRecord; start: (() => Promise<unknown>) | null } | null>;
  startServices(config: AppConfig): Promise<unknown>;
  /** Starts compiling the plugins for the view; not awaited. */
  prefetchPluginBundles(): void;
}

function desktopLaunchSteps(backend: DesktopBackend): DesktopLaunchSteps {
  return {
    readConfig: async () => initDataDir(await resolveDesktopDataDir()),
    saveConfig,
    // Restore plugins that moved into their own repositories, the same as the terminal does at startup.
    planPluginRestore: () => prepareExtractedPluginSeed(),
    startServices: (config) => backend.startServices(config),
    prefetchPluginBundles: () => backend.prefetchExternalPluginBundles(),
  };
}

const launches = new WeakMap<object, Promise<void>>();

/**
 * Opens the data folder and starts the services every window shares: the config, restored plugins, and
 * every plugin registered.
 */
export function startDesktopBackend(
  backend: DesktopBackend,
  steps: DesktopLaunchSteps = desktopLaunchSteps(backend),
): Promise<void> {
  const running = launches.get(backend);
  if (running) return running;
  if (backend.config && backend.services) return Promise.resolve();
  const launch = (async () => {
    // Plugin restore reads the profile again. Give it and every window the
    // same starting workspace, before services reconcile the saved session.
    const stored = await steps.readConfig();
    const initialConfig = resolveInitialAppConfig({ initialConfig: stored, hasDesktopWindowBridge: true });
    if (initialConfig !== stored) await steps.saveConfig(initialConfig);
    const seed = await steps.planPluginRestore();
    await steps.startServices(seed ? { ...initialConfig, ...seed.record } : initialConfig);
    steps.prefetchPluginBundles();
    // In the background: the window draws without them, and the main window brings each in as it lands.
    void seed?.start?.().catch(logFailure("plugin-seed", "Plugin restore failed"));
  })();
  launches.set(backend, launch);
  const settled = () => {
    if (launches.get(backend) === launch) launches.delete(backend);
  };
  // The caller that awaits the launch reports a failure; this only lets the next one start over.
  launch.then(settled, settled);
  return launch;
}

/**
 * Waits for a launch in flight, and starts none: for a request that wants what the launch makes but
 * must not start the services itself.
 */
export function joinDesktopBackendLaunch(backend: DesktopBackend): Promise<void> {
  const running = launches.get(backend);
  return running ? running.then(() => {}, () => {
    // Intentional ignore: a failed launch is for init to report; this only waits for it to settle.
  }) : Promise.resolve();
}

export async function initializeDesktopBackend(
  backend: DesktopBackend,
  rpc: DesktopRpc,
  payload: DesktopBackendRequestPayload<"init">,
): Promise<ElectrobunBackendInit> {
  const windowKey = backend.rpcs.getRpcWindowKey(rpc);
  const windowTarget = normalizeInitWindowTarget(windowKey, payload);
  backend.rpcs.markWindowRpcReady(rpc);
  backend.stateBroadcaster.forgetWindowState(rpc);
  // Its page loaded and runs: the next window waiting to open may.
  if (windowKey) backend.windowHost?.windowDrawn(windowKey);

  await startDesktopBackend(backend);
  const config = backend.requireConfig();
  const services = backend.requireServices();
  if (!backend.workspace) {
    backend.workspace = createDesktopWorkspace(config, backend.getSessionSnapshot(), backend.windowController?.screenSetup.windows);
    backend.reconcileWindows();
  }
  // A window that loads again starts from this state: nothing sent before counts.
  if (windowKey) backend.workspace.forgetWindow(windowKey);
  const init = buildInitializationPayload(backend, config, services, windowTarget, windowKey);
  // The main window has what it needs to draw: this process is up, and the
  // popped-out panes and extra windows open next.
  if (windowTarget.windowId === MAIN_WINDOW_RPC_KEY) {
    markStartupComplete();
    backend.openWindowsAfterMainWindow();
  }
  return init;
}
