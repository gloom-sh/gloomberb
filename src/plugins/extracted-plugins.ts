import { existsSync } from "fs";
import { join } from "path";

import type { AppConfig, PluginSeedFailure } from "../types/config";
import { debugLog } from "../utils/debug-log";
import { EXTRACTED_PLUGINS, type ExtractedPlugin } from "./extracted-plugin-catalog";
import { getPluginsDir } from "./loader";
import { encodeBuiltinDisabledPluginIds } from "./ownership";
import { pluginDirectoryNames } from "./plugin-names";
import { INSTALL_TIMED_OUT } from "./running-installs";
import { samePluginSeedFailure, type PluginSeedNotice } from "./seed-progress";
import { errorMessage } from "../utils/errors";

export { EXTRACTED_PLUGINS };

const log = debugLog.createLogger("plugin-seed");

/** Where an install landed: its folder, and the sibling plugins it brought along. */
interface SeedInstall {
  directory: string;
  peers?: string[];
}

export interface SeedResult {
  installed: string[];
  failed: string[];
  /** Ids to record as seeded, whether or not this launch installed them. */
  seeded: string[];
}

/**
 * Checks both product names, because a plugin installed before its repository was renamed sits in a
 * directory under the old one.
 */
function installedDirectory(directory: string, pluginsDir: string): string | null {
  return pluginDirectoryNames(directory).find((name) => existsSync(join(pluginsDir, name))) ?? null;
}

/** The pane types in any saved layout, the one on screen included. */
function savedPaneIds(config: AppConfig): Set<string> {
  return new Set([config.layout, ...config.layouts.map((saved) => saved.layout)]
    .flatMap((layout) => layout.instances.map((instance) => instance.paneId)));
}

/**
 * The plugins left to install, each neither recorded as seeded, installed already, nor switched off
 * before the move, and the ids to record as seeded without installing them. One that comes back only
 * for its pane (`whenPaneIds`) is in neither list while no saved layout has it.
 */
export function classifyExtractedPlugins(config: AppConfig, pluginsDir: string = getPluginsDir()): { pending: ExtractedPlugin[]; settled: string[] } {
  const alreadySeeded = new Set(config.seededPlugins ?? []);
  // A previous owner that is now a group of built-ins counts as off only while
  // all of them are, which is when its id is saved.
  const disabled = new Set([
    ...config.disabledPlugins ?? [],
    ...encodeBuiltinDisabledPluginIds(config.disabledPlugins ?? []),
  ]);
  const paneIds = savedPaneIds(config);
  const pending: ExtractedPlugin[] = [];
  const settled: string[] = [];
  for (const entry of EXTRACTED_PLUGINS) {
    if (alreadySeeded.has(entry.id)) continue;
    // Present already (installed by hand, or seeded before this record
    // existed), or turned off before the move, which restoring it would
    // override: recorded so we stop looking.
    if (installedDirectory(entry.directory, pluginsDir)
      || disabled.has(entry.id)
      || ("previousOwnerIds" in entry && entry.previousOwnerIds.some((id) => disabled.has(id)))
      || ("previousAllOwnerIds" in entry && entry.previousAllOwnerIds.every((id) => disabled.has(id)))) {
      settled.push(entry.id);
      continue;
    }
    if ("whenPaneIds" in entry && !entry.whenPaneIds.some((id) => paneIds.has(id))) continue;
    pending.push(entry);
  }
  return { pending, settled };
}

/**
 * Installs any extracted plugin the user has not seen yet, one at a time, and reports each as it
 * settles (`onSettled`, with where it landed when it did).
 */
export async function seedExtractedPlugins(
  config: AppConfig,
  installPlugin: (ref: string) => Promise<SeedInstall | void>,
  pluginsDir: string = getPluginsDir(),
  onSettled?: (id: string, installed: SeedInstall | null, deferred: boolean) => void,
  plan: { pending: readonly ExtractedPlugin[]; settled: readonly string[] } = classifyExtractedPlugins(config, pluginsDir),
): Promise<SeedResult> {
  const { pending, settled } = plan;
  const result: SeedResult = { installed: [], failed: [], seeded: [...config.seededPlugins ?? [], ...settled] };
  // A report that fails never changes what happened to the install it reports.
  const report = (id: string, installed: SeedInstall | null, deferred = false) => {
    try {
      onSettled?.(id, installed, deferred);
    } catch (error) {
      log.error(`Could not report ${id}: ${errorMessage(error)}`);
    }
  };

  let stalled = false;
  for (const entry of pending) {
    let installed: SeedInstall | null = null;
    const present = installedDirectory(entry.directory, pluginsDir);
    if (present) {
      installed = { directory: present };
    } else if (stalled) {
      // Leave the rest pending without recording a failure for an unattempted install.
      report(entry.id, null, true);
      continue;
    } else {
      try {
        log.info(`Restoring ${entry.id} from ${entry.repo}`);
        installed = await installPlugin(entry.repo) ?? { directory: entry.directory };
      } catch (error) {
        stalled = (error as { code?: unknown } | null)?.code === INSTALL_TIMED_OUT;
        const raced = installedDirectory(entry.directory, pluginsDir);
        if (raced) installed = { directory: raced };
        else log.error(`Could not restore ${entry.id}: ${errorMessage(error)}`);
      }
    }
    if (installed) {
      result.installed.push(entry.id);
      result.seeded.push(entry.id);
    } else {
      result.failed.push(entry.id);
    }
    report(entry.id, installed);
  }

  return result;
}

/** `TV, Polls and Substack`. */
function nameList(names: readonly string[]): string {
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** Where to get git: Git for Windows on Windows, with its download page when there is room for it. */
export function gitInstallAdvice(platform: string = process.platform, link = false): string {
  if (platform !== "win32") return "install git";
  return link ? "install Git for Windows (https://git-scm.com/download/win)" : "install Git for Windows";
}

function capitalize(text: string): string {
  return `${text[0]?.toUpperCase() ?? ""}${text.slice(1)}`;
}

/**
 * The one notice a launch shows when its seed left official plugins
 * uninstalled. A missing git, the usual cause on Windows, is an error said at
 * every launch until git is there, since nothing else installs them. Anything
 * else (offline, the registry unreadable) the next launch retries on its own,
 * so it is information, said once and not again while the same plugins keep
 * failing (`previous` is the failure the last launch recorded).
 */
export function pluginSeedNotice(
  failure: PluginSeedFailure | undefined,
  previous: PluginSeedFailure | undefined,
  platform: string = process.platform,
): PluginSeedNotice | null {
  const names = EXTRACTED_PLUGINS.filter((entry) => failure?.plugins.includes(entry.id)).map((entry) => entry.name);
  if (!failure || names.length === 0) return null;
  const what = names.length <= 2 ? nameList(names) : `${names.length} official plugins`;
  const one = names.length === 1;
  if (failure.gitMissing) {
    return { type: "error", body: `${what} ${one ? "needs" : "need"} Git and ${one ? "is" : "are"} not installed. ${capitalize(gitInstallAdvice(platform))}, then restart Gloom.` };
  }
  if (samePluginSeedFailure(failure, previous)) return null;
  return { type: "info", body: `${what} could not be installed. Gloom tries again at the next launch.` };
}

/**
 * `doctor`'s check of the official plugins the seed has not installed: which,
 * and what to do. A failure only once a launch tried and could not install
 * them; before any launch has (a terminal-only setup, a container, CI) a
 * warning, git missing or not. Null when none is missing.
 */
export function officialPluginsCheck(
  config: AppConfig,
  { gitMissing, pluginsDir = getPluginsDir(), platform = process.platform }: { gitMissing: () => boolean; pluginsDir?: string; platform?: string },
): { check: string; status: "error" | "warn"; detail: string } | null {
  const { pending } = classifyExtractedPlugins(config, pluginsDir);
  if (pending.length === 0) return null;
  const names = nameList(pending.map((entry) => entry.name));
  const git = gitMissing() ? gitInstallAdvice(platform, true) : null;
  const attempted = pending.filter((entry) => config.pluginSeedFailure?.plugins.includes(entry.id));
  if (attempted.length > 0) {
    const deferred = pending.filter((entry) => !attempted.includes(entry));
    const waiting = deferred.length ? ` Deferred: ${nameList(deferred.map((entry) => entry.name))}.` : "";
    return {
      check: "official plugins",
      status: "error",
      detail: git
        ? `Not installed: ${names}. They need Git: ${git}, then restart Gloom.`
        : `Gloom could not install ${nameList(attempted.map((entry) => entry.name))}.${waiting} Gloom retries missing plugins at the next launch.`,
    };
  }
  return {
    check: "official plugins",
    status: "warn",
    detail: git
      ? `Not installed yet: ${names}. Gloom installs them when the app starts, which needs Git: ${git}.`
      : `Not installed yet: ${names}. Gloom installs them when the app next starts.`,
  };
}
