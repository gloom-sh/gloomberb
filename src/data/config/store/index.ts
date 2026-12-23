import { logFailure } from "../../../utils/log-failure";
import type { AppConfig } from "../../../types/config";
import { applyCloudSwitch } from "../../../api-client/cloud-switch";

export { sanitizeLayout } from "../layout";

/** Another program's change to config.json, to fold into this program's copy. */
export interface ExternalConfigChange {
  /** `config` with the change folded in, or the same object when it already holds it. */
  apply(config: AppConfig): AppConfig;
}

interface ConfigSaveOptions {
  replaceWorkspace?: boolean;
  /** A caller waiting for the write must know if the host skipped or refused it. */
  requirePersistence?: boolean;
}

export interface ConfigStoreHost {
  getDataDir(): Promise<string | null>;
  loadConfig(dataDir: string): Promise<AppConfig>;
  saveConfig(config: AppConfig, options?: ConfigSaveOptions): Promise<void>;
  /** A shared browser workspace may have been replaced while a sync was in flight. */
  isWorkspaceCurrent?(config: AppConfig): boolean;
  /** Resolves when this copy of the app may replace the workspace, where another open one may do it instead. */
  turnToReplaceWorkspace?(): Promise<void> | undefined;
  /** `config` is what the app goes on with since the workspace was replaced: a save made from an older one is refused. */
  workspaceReplaced?(config: AppConfig): void;
  /** Keeps what this copy of the app saves from here on in memory, and leaves storage as it is; false when it cannot. */
  keepWorkspaceInMemory?(): boolean;
  claimReleaseNotes?(dataDir: string, version: string): Promise<boolean>;
  initDataDir(dataDir: string): Promise<AppConfig>;
  resetAllData(dataDir: string): Promise<void>;
  exportConfig(config: AppConfig, destPath: string): Promise<void>;
  importConfig(dataDir: string, srcPath: string): Promise<AppConfig>;
  /** Reports each change another program makes to the config while this one runs (a `gloom` command run beside the app). */
  watchExternalChanges?(dataDir: string, listener: (change: ExternalConfigChange) => void): () => void;
}

let configuredHost: ConfigStoreHost | null = null;
let nodeHostPromise: Promise<ConfigStoreHost> | null = null;

export function setConfigStoreHost(host: ConfigStoreHost | null): void {
  configuredHost = host;
}

async function loadNodeHost(): Promise<ConfigStoreHost> {
  if (!nodeHostPromise) {
    nodeHostPromise = import("./node") as Promise<ConfigStoreHost>;
  }
  return nodeHostPromise;
}

async function getHost(): Promise<ConfigStoreHost> {
  if (configuredHost) return configuredHost;
  if (typeof Bun === "undefined") {
    throw new Error("Config store host is not configured for this renderer.");
  }
  return loadNodeHost();
}

export async function getDataDir(): Promise<string | null> {
  return (await getHost()).getDataDir();
}

/** A config the process is about to run on: what reaches Gloom Cloud follows its plugin switch. */
function followed(config: AppConfig): AppConfig {
  applyCloudSwitch(config);
  return config;
}

export async function loadConfig(dataDir: string): Promise<AppConfig> {
  return followed(await (await getHost()).loadConfig(dataDir));
}

export async function saveConfig(config: AppConfig, options?: ConfigSaveOptions): Promise<void> {
  applyCloudSwitch(config);
  return (await getHost()).saveConfig(config, options);
}

/** What the configured host has to say about replacing the workspace. */
export function workspaceHost(): Pick<ConfigStoreHost, "isWorkspaceCurrent" | "turnToReplaceWorkspace" | "workspaceReplaced" | "keepWorkspaceInMemory"> {
  return configuredHost ?? {};
}

/** `config` with what another open copy of the app has saved since, whether or not this one watches for that now. */
export function withExternalConfigChanges(config: AppConfig): AppConfig {
  let latest = config;
  configuredHost?.watchExternalChanges?.(config.dataDir, (change) => { latest = change.apply(latest); })();
  return latest;
}

/** Only a known prior claim suppresses the automatic open. */
export async function claimReleaseNotes(dataDir: string, version: string): Promise<boolean> {
  try {
    const host = await getHost();
    return await (host.claimReleaseNotes?.(dataDir, version) ?? true);
  } catch (error) {
    return logFailure("config", "Claiming the automatic release notes failed", true)(error);
  }
}

export async function initDataDir(dataDir: string): Promise<AppConfig> {
  return followed(await (await getHost()).initDataDir(dataDir));
}

export async function resetAllData(dataDir: string): Promise<void> {
  return (await getHost()).resetAllData(dataDir);
}

export async function exportConfig(config: AppConfig, destPath: string): Promise<void> {
  return (await getHost()).exportConfig(config, destPath);
}

export async function importConfig(dataDir: string, srcPath: string): Promise<AppConfig> {
  return (await getHost()).importConfig(dataDir, srcPath);
}

/** Calls `listener` with each change another program makes to the config of `dataDir` while this one runs. */
export function watchExternalConfigChanges(dataDir: string, listener: (change: ExternalConfigChange) => void): () => void {
  let stop: (() => void) | null = null;
  let stopped = false;
  void getHost().then((host) => {
    if (stopped || !host.watchExternalChanges) return;
    stop = host.watchExternalChanges(dataDir, listener);
  }, () => { /* Intentional ignore: a renderer without a config store has no file to watch. */ });
  return () => {
    stopped = true;
    stop?.();
    stop = null;
  };
}
