import { readdir, rm, stat } from "fs/promises";
import { existsSync } from "fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "path";

import type {
  DesktopExternalPluginBundle,
  DesktopPluginActivationResult,
} from "../shared/protocol";
import { bundleExternalPlugin, pluginBundleCacheDir } from "../../../plugins/bundle";
import {
  getPluginCacheDir,
  getPluginsDir,
  loadExternalPlugin,
  loadExternalPlugins,
  type LoadedExternalPlugin,
} from "../../../plugins/loader";
import { createNodePluginManager } from "../../../plugins/manager-node";
import { deactivatePluginForRemoval } from "../../../plugins/marketplace/deactivation";
import { readPluginIcon } from "../../../plugins/plugin-icon";
import type { PluginRegistry } from "../../../plugins/registry";
import { desktopRendererCapabilityManifests } from "./desktop/initialization";
import { reportCrash } from "../../../telemetry/crash-reports";
import { debugLog } from "../../../utils/debug-log";
import { errorMessage } from "../../../utils/errors";

const log = debugLog.createLogger("desktop-plugins");

/** Prepares external plugins for the desktop view. */

interface CacheEntry {
  mtimeMs: number;
  code: string;
}

const bundleCache = new Map<string, CacheEntry>();

async function newestMtime(dir: string): Promise<number> {
  let newest = 0;
  const walk = async (current: string, depth: number): Promise<void> => {
    if (depth > 6) return;
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
        continue;
      }
      const info = await stat(full);
      if (info.mtimeMs > newest) newest = info.mtimeMs;
    }
  };
  await walk(dir, 0);
  return newest;
}

async function bundlePluginDirectory(
  pluginDir: string,
  options: { fresh?: boolean } = {},
): Promise<DesktopExternalPluginBundle | null> {
  // The same load the terminal does, so the metadata, the commit and whether
  // the plugin runs on the desktop at all are decided in one place.
  const loaded = await loadExternalPlugin(pluginDir, "desktop", options);
  return loaded ? bundleLoadedPlugin(pluginDir, loaded, options) : null;
}

async function bundleLoadedPlugin(
  pluginDir: string,
  loaded: LoadedExternalPlugin,
  options: { fresh?: boolean } = {},
): Promise<DesktopExternalPluginBundle> {
  const { plugin } = loaded;
  const directory = basename(pluginDir);
  const icon = readPluginIcon(pluginDir);
  const base = {
    id: plugin.id,
    name: plugin.name,
    // Empty rather than a made-up number when the plugin could not be read.
    version: plugin.version ?? "",
    path: pluginDir,
    directory,
    ...(loaded.commit ? { commit: loaded.commit } : {}),
    ...(loaded.repo ? { repo: loaded.repo } : {}),
    ...(loaded.linked ? { linked: true } : {}),
    ...(loaded.duplicateOf ? { duplicateOf: loaded.duplicateOf } : {}),
    ...(icon ? { icon } : {}),
    ...(plugin.targets ? { targets: plugin.targets } : {}),
  };

  // The view could run a fresh bundle, but data calls land here, on the
  // modules this process imported first; both halves wait for the restart.
  if (loaded.needsRestart) return { ...base, needsRestart: true };

  if (loaded.error) {
    return { ...base, error: loaded.error, ...(loaded.needsGloomberb ? { needsGloomberb: loaded.needsGloomberb } : {}) };
  }

  // Skip compiling something the desktop cannot run anyway; the marketplace
  // still lists it, explaining why it is inert.
  if (loaded.unsupportedTarget) return { ...base, unsupportedTarget: "desktop" };

  try {
    const mtimeMs = await newestMtime(pluginDir);
    const cached = options.fresh ? undefined : bundleCache.get(pluginDir);
    if (cached && cached.mtimeMs === mtimeMs) {
      return { ...base, code: cached.code };
    }

    // The view is compiled for production, so its React only ships the production JSX runtime.
    const outDir = pluginBundleCacheDir(getPluginCacheDir());
    const result = await bundleExternalPlugin(pluginDir, join(outDir, directory), {
      define: { "process.env.NODE_ENV": "\"production\"" },
      pluginName: plugin.name || directory,
    });
    const code = await Bun.file(result.outputPath).text();
    bundleCache.set(pluginDir, { mtimeMs, code });
    log.info(`Bundled ${plugin.id} (${Math.round(code.length / 1024)}KB, shared: ${result.shared.join(", ")})`);
    return { ...base, code };
  } catch (error) {
    const message = errorMessage(error);
    log.error(`Bundling ${plugin.id} failed: ${message}`);
    reportCrash(error, { kind: "plugin", plugin: plugin.id });
    return { ...base, error: message };
  }
}

/**
 * Bundles used to be cached inside the plugins folder, where the CLI listed
 * `.cache` as an installed plugin and tried to `git pull` it. It is only a
 * cache, so the old copy is dropped rather than migrated.
 */
async function removeLegacyBundleCache(pluginsDir: string): Promise<void> {
  const legacy = join(pluginsDir, ".cache");
  if (!existsSync(legacy)) return;
  try {
    await rm(legacy, { recursive: true, force: true });
  } catch (error) {
    log.error(`Could not remove the legacy bundle cache: ${error}`);
  }
}

export async function collectExternalPluginBundles(): Promise<DesktopExternalPluginBundle[]> {
  const pluginsDir = getPluginsDir();
  if (!existsSync(pluginsDir)) return [];

  await removeLegacyBundleCache(pluginsDir);
  const bundles: DesktopExternalPluginBundle[] = [];

  // Links every folder before reading any: a plugin that imports a sibling
  // needs the sibling linked too, whichever of them is read first. Compiled
  // only once every folder is read, so a plugin id that two folders declare
  // is settled the way the backend's registry settles it, and the copy that
  // is not loaded is not compiled.
  for (const loaded of await loadExternalPlugins("desktop", pluginsDir)) {
    bundles.push(await bundleLoadedPlugin(loaded.path, loaded));
  }

  return bundles;
}

let prefetchedBundles: Promise<DesktopExternalPluginBundle[]> | null = null;

/**
 * Starts compiling every plugin for the view before it asks. The bundle cache
 * above lives in memory, so the first window of a launch always compiles;
 * started at launch, that runs while the view loads its own bundle.
 */
export function prefetchExternalPluginBundles(): void {
  if (prefetchedBundles) return;
  const bundles = collectExternalPluginBundles();
  // The view's request reports a failure; this one only must not go unhandled.
  bundles.catch(() => {
    // Intentional ignore: the window that takes these bundles reports the failure.
  });
  prefetchedBundles = bundles;
}

/**
 * The bundles for a window: the launch's prefetch once, then a new collection,
 * which the mtime cache keeps cheap, so a later window sees plugins installed since.
 */
export function takeExternalPluginBundles(): Promise<DesktopExternalPluginBundle[]> {
  const prefetched = prefetchedBundles;
  prefetchedBundles = null;
  return prefetched ?? collectExternalPluginBundles();
}

/** Resolves a single external plugin folder name strictly inside the plugins directory. */
export function resolveExternalPluginDirectory(directory: string, pluginsDir = getPluginsDir()): string {
  if (
    typeof directory !== "string"
    || !directory
    || directory === "."
    || directory === ".."
    || /[/\\\0]/.test(directory)
    || /^[A-Za-z]:/.test(directory)
  ) {
    throw new Error(`Invalid plugin directory: ${JSON.stringify(directory)}.`);
  }
  const root = resolve(pluginsDir);
  const target = resolve(root, directory);
  const rel = relative(root, target);
  if (
    !rel
    || rel !== directory
    || rel === ".."
    || rel.startsWith(`..${sep}`)
    || rel.includes("/")
    || rel.includes("\\")
    || isAbsolute(rel)
  ) {
    throw new Error(`Plugin directory ${JSON.stringify(directory)} must stay inside the plugins directory.`);
  }
  return target;
}

/** One plugin, compiled fresh, so the view can activate what was just installed or updated. */
export function bundleExternalPluginDirectory(directory: string): Promise<DesktopExternalPluginBundle | null> {
  return bundlePluginDirectory(resolveExternalPluginDirectory(directory), { fresh: true });
}

/**
 * Runs git and bun on behalf of the desktop view, which cannot do so itself,
 * and drops the cached bundle of whatever changed so the next compile reads
 * the new files.
 */
export const desktopPluginManager = createNodePluginManager("desktop", {
  onChanged: (pluginDir) => bundleCache.delete(pluginDir),
});

/**
 * Registers a plugin in this process after startup.
 *
 * The view registers the same plugin for its panes and commands, but a
 * capability or broker call from the view is forwarded here, to the registry
 * built when the app launched. Without this step a plugin installed from the
 * marketplace would render its panes and fail on its first data request until
 * a relaunch. An update replaces the running registration; the module is
 * imported fresh so the new code is what registers.
 */
export async function activateExternalPlugin(
  registry: PluginRegistry,
  directory: string,
): Promise<DesktopPluginActivationResult> {
  let pluginDir: string;
  try {
    pluginDir = resolveExternalPluginDirectory(directory);
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
  const loaded = await loadExternalPlugin(pluginDir, "desktop", { fresh: true });
  if (!loaded) return { ok: false, error: "The plugin has no entry file." };
  if (loaded.error) return { ok: false, error: loaded.error };
  if (loaded.unsupportedTarget) return { ok: false, error: `${loaded.plugin.name} does not run on the desktop.` };

  const pluginId = loaded.plugin.id;
  try {
    if (registry.allPlugins.has(pluginId)) registry.unregister(pluginId);
    await registry.register(loaded.plugin);
    log.info(`Activated ${pluginId} v${loaded.plugin.version ?? "?"} in the Bun process`);
    return { ok: true, pluginId, capabilityManifests: desktopRendererCapabilityManifests(registry.capabilities) };
  } catch (error) {
    const message = errorMessage(error);
    log.error(`Activating ${pluginId} failed: ${message}`);
    reportCrash(error, { kind: "plugin", plugin: pluginId });
    return { ok: false, error: message };
  }
}

export function deactivateExternalPlugin(
  registry: PluginRegistry,
  pluginId: string,
): { capabilityManifests: ReturnType<typeof desktopRendererCapabilityManifests> } {
  deactivatePluginForRemoval(registry, pluginId);
  return { capabilityManifests: desktopRendererCapabilityManifests(registry.capabilities) };
}
