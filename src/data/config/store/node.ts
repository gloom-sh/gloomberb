import { logFailure } from "../../../utils/log-failure";
import { existsSync, readdirSync, type Dirent } from "fs";
import { readFile, rm, writeFile } from "fs/promises";
import { dirname, join, resolve } from "path";
import { expandUserHome, getGloomberbDirs } from "../home";
import type { AppConfig, UpdateChannel } from "../../../types/config";
import { createDefaultConfig } from "../../../types/config";
import { debugLog } from "../../../utils/debug-log";
import { isRecord } from "../../../utils/guards";
import { findAbsorbedCheckout, isDirectoryOrLink, isPluginDirectory } from "../../../plugins/loader";
import { EXTRACTED_PLUGINS } from "../../../plugins/extracted-plugins";
import { makePrivateDir, writePrivateFile } from "../../../utils/private-files";
import { sanitizeUpdatesConfig } from "../../../updater/channel";
import { renameIntoPlace } from "../../../utils/replace-file";
import { tightenProfilePermissions } from "../../profile-permissions";
import type { ExternalConfigChange } from "./index";
import type { ConfigMigrationHost } from "./migrations";
import {
  normalizeConfigForSave,
  normalizeLoadedConfig,
} from "./normalize";
import {
  forgetSharedFile,
  noteSharedFileRead,
  sharedFileChanges,
  watchSharedFile,
  writeSharedFile,
} from "./shared-file";

const configLog = debugLog.createLogger("config");
const IN_MEMORY_DATA_DIR = ":memory:";

/**
 * The config.json for a data directory: the file inside it, except that the default data directory of
 * the XDG layout keeps its config in the config directory.
 */
function configFileFor(dataDir: string): string {
  const dirs = getGloomberbDirs();
  if (dirs.kind === "xdg" && resolve(dataDir) === resolve(dirs.data)) return dirs.configFile;
  return join(dataDir, "config.json");
}

const expandHomePath = expandUserHome;

/** The data directory the global config records, or null on a first run. */
export async function getDataDir(): Promise<string | null> {
  try {
    const dirs = getGloomberbDirs();
    const raw = await readFile(dirs.configFile, "utf-8");
    const config = JSON.parse(raw) as { dataDir?: string };
    const recorded = config.dataDir || null;
    if (recorded && dirs.kind !== "home" && !existsSync(recorded)) return dirs.data;
    return recorded;
  } catch (error) {
    // An absent optional file or directory is expected.
    if ((error as { code?: unknown } | null)?.code !== "ENOENT") logFailure("data.config.store.node", "Reading the configured data directory failed")(error);
    return null;
  }
}

/**
 * Whether the plugins folder holds a copy of a plugin that is built in now, under its own folder name
 * or another whose gloom.json claims the id.
 */
function hasAbsorbedPluginCheckout(pluginId: string): boolean {
  const pluginsDir = getGloomberbDirs().plugins;
  let entries: Dirent[];
  try {
    entries = readdirSync(pluginsDir, { withFileTypes: true });
  } catch (error) {
    // An absent optional file or directory is expected.
    if ((error as { code?: unknown } | null)?.code !== "ENOENT") logFailure("data.config.store.node", "Reading installed plugins for migration failed")(error);
    return false;
  }
  return entries.some((entry) => {
    const pluginDir = join(pluginsDir, entry.name);
    return isPluginDirectory(entry.name)
      && isDirectoryOrLink(entry, pluginDir)
      && findAbsorbedCheckout(pluginDir)?.id === pluginId;
  });
}

const migrationHost: ConfigMigrationHost = { hasPluginCheckout: hasAbsorbedPluginCheckout };

export async function loadConfig(dataDir: string): Promise<AppConfig> {
  const { config } = await loadConfigState(dataDir);
  return config;
}

async function loadConfigState(dataDir: string): Promise<{ config: AppConfig; needsSave: boolean }> {
  const configPath = configFileFor(dataDir);

  try {
    const raw = await readFile(configPath, "utf-8");
    const saved = JSON.parse(raw) as Record<string, unknown>;
    const state = normalizeLoadedConfig(saved, dataDir, migrationHost);
    noteSharedFileRead(configPath, raw);
    // A config.json that names a different directory than the one it belongs to came along with a moved folder.
    const recorded = typeof saved.dataDir === "string" ? saved.dataDir : null;
    return {
      config: sharedFileChanges(configPath).mark(state.config),
      needsSave: state.needsSave || (recorded !== null && recorded !== dataDir),
    };
  } catch {
    // Fresh installs have no former built-in plugins to restore. Record the
    // current baseline so onboarding never waits for plugin network installs.
    return {
      config: sharedFileChanges(configFileFor(dataDir)).mark({ ...createDefaultConfig(dataDir), seededPlugins: EXTRACTED_PLUGINS.map((plugin) => plugin.id) }),
      needsSave: true,
    };
  }
}

let tempFileCounter = 0;

async function writeConfigFile(configPath: string, contents: string): Promise<void> {
  await makePrivateDir(dirname(configPath));
  // Unique per call: a clock tick is not, and two saves can land in one.
  const tempPath = `${configPath}.${process.pid}.${Date.now()}.${tempFileCounter++}.tmp`;
  try {
    // Readable by the user alone: config.json holds broker credentials.
    await writePrivateFile(tempPath, contents);
    // Windows refuses this while a scanner still reads the file just written.
    await renameIntoPlace(tempPath, configPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => { /* Intentional ignore: Remove a partial temporary file while preserving the write error rethrown below. */ });
    throw error;
  }
}

/** The update channel the saved config names, for a start that has not loaded it yet: stable when it cannot be read. */
export async function readSavedUpdateChannel(): Promise<UpdateChannel> {
  const dataDir = await getDataDir();
  if (!dataDir) return "stable";
  try {
    const config: unknown = JSON.parse(await readFile(configFileFor(dataDir), "utf-8"));
    return (isRecord(config) ? sanitizeUpdatesConfig(config.updates)?.channel : undefined) ?? "stable";
  } catch (error) {
    logFailure("data.config.store.node", "Reading the saved update channel failed")(error);
    return "stable";
  }
}

/**
 * Saves to one file run one after another in call order, so the last call is
 * the one on disk and none is lost. A failed save rejects only its own caller
 * and the next one still runs. What another program wrote to the file since
 * this one last read or wrote it (a `gloom` command run beside the app) is
 * kept: see `shared-file.ts`.
 */
export async function saveConfig(config: AppConfig, options?: { replaceWorkspace?: boolean }): Promise<void> {
  // `:memory:` is the data directory of a config kept in memory (tests, as for
  // SQLite): there is no file, and writing one would land under the working directory.
  if (config.dataDir === IN_MEMORY_DATA_DIR) return;
  const configPath = configFileFor(config.dataDir);
  // Written as it was when called, however the caller's object changes while
  // earlier saves are still running.
  const contents = JSON.stringify(normalizeConfigForSave(config), null, 2);
  const held = options?.replaceWorkspace ? null : sharedFileChanges(configPath).held(config);
  return writeSharedFile(configPath, contents, held, (output) => writeConfigFile(configPath, output));
}

/**
 * Calls `listener` with each change another program makes to the config of
 * `dataDir` while this one runs, as soon as it is found. The listener folds
 * it into the app's state before anything more is written.
 */
export function watchExternalChanges(dataDir: string, listener: (change: ExternalConfigChange) => void): () => void {
  if (dataDir === IN_MEMORY_DATA_DIR) return () => {};
  const configPath = configFileFor(dataDir);
  return watchSharedFile(configPath, (change) => {
    listener({ apply: (config) => sharedFileChanges(configPath).foldConfig(config, change, migrationHost) });
  });
}

export async function claimReleaseNotes(dataDir: string, version: string): Promise<boolean> {
  if (dataDir === IN_MEMORY_DATA_DIR) return true;
  const marker = join(dataDir, `release-notes-${encodeURIComponent(version)}.seen`);
  try {
    await writeFile(marker, "", { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "EEXIST") return false;
    throw error;
  }
}

export async function initDataDir(dataDir: string): Promise<AppConfig> {
  configLog.info(`Initializing data directory: ${dataDir}`);
  await makePrivateDir(dataDir);
  const { config, needsSave } = await loadConfigState(dataDir);
  if (needsSave) {
    await saveConfig(config);
  }
  await tightenProfilePermissions(dataDir, [configFileFor(dataDir), getGloomberbDirs().configFile]);
  return config;
}

export async function resetAllData(dataDir: string): Promise<void> {
  await rm(dataDir, { recursive: true, force: true });
  // Settings outside the data directory (the XDG config file) go too, or the
  // next launch would skip the setup wizard the reset promises.
  await rm(configFileFor(dataDir), { force: true });
  forgetSharedFile(configFileFor(dataDir));
}

export async function exportConfig(config: AppConfig, destPath: string): Promise<void> {
  const { dataDir, ...rest } = config;
  // The export carries broker credentials as config.json does: readable by the
  // user alone, an existing file included, and never written through a link.
  await writePrivateFile(expandHomePath(destPath), JSON.stringify(rest, null, 2));
}

export async function importConfig(dataDir: string, srcPath: string): Promise<AppConfig> {
  const raw = await readFile(expandHomePath(srcPath), "utf-8");
  const saved = JSON.parse(raw) as Record<string, unknown>;
  const { config } = normalizeLoadedConfig(saved, dataDir, migrationHost);
  await saveConfig(config);
  return config;
}
