import { join } from "path";
import type { PluginManager, PluginOperationResult } from "./marketplace/store";
import { BACKGROUND_INSTALL_LIMITS, INSTALL_TIMED_OUT } from "./running-installs";
import { getPluginsDir, loadExternalPlugin } from "./loader";
import type { PluginTarget } from "../types/plugin";
import { errorMessage } from "../utils/errors";

/**
 * The plugin manager for a process that can run git and bun: the terminal, and the desktop's Bun side
 * on behalf of its view.
 */

/** A manager that can run git, so it always answers `remoteHeads`. */
export type NodePluginManager = PluginManager & Required<Pick<PluginManager, "remoteHeads">>;

export interface NodePluginManagerHooks {
  /** A plugin folder was installed, updated or removed. Receives its path. */
  onChanged?(pluginDir: string): void;
}

// Loaded on first use: nothing on the startup path installs anything.
const installer = () => import("./installer");

export function createNodePluginManager(target: PluginTarget, hooks: NodePluginManagerHooks = {}): NodePluginManager {
  async function attempt(
    run: () => Promise<{ directory: string; kept?: string; changed?: boolean; peers?: string[] }>,
  ): Promise<PluginOperationResult> {
    try {
      const { directory, kept, changed, peers } = await run();
      for (const changedDirectory of [...(peers ?? []), directory]) hooks.onChanged?.(join(getPluginsDir(), changedDirectory));
      return {
        ok: true,
        directory,
        ...(kept ? { kept } : {}),
        ...(changed !== undefined ? { changed } : {}),
        ...(peers?.length ? { peers } : {}),
      };
    } catch (error) {
      const timedOut = (error as { code?: unknown } | null)?.code === INSTALL_TIMED_OUT;
      return { ok: false, error: errorMessage(error), ...(timedOut ? { timedOut: true } : {}) };
    }
  }

  return {
    // Through the registry, like `gloom install`: a plugin that builds on
    // another brings it along instead of failing to load without it.
    install: (repo, pin, options) => attempt(async () => (await installer()).installListedPlugin(repo, {
      quiet: true,
      pin,
      reviewed: options?.reviewed,
      // Bound the background onboarding queue just like the next-launch restore.
      timeouts: options?.reviewed ? BACKGROUND_INSTALL_LIMITS : undefined,
    })),
    update: (directory, pin) => attempt(async () => (await installer()).updatePlugin(directory, { quiet: true, pin })),
    remove: (directory) => attempt(async () => {
      await (await installer()).removePlugin(directory, { quiet: true });
      return { directory };
    }),
    load: (directory) => loadExternalPlugin(join(getPluginsDir(), directory), target, { fresh: true }),
    remoteHeads: async (directories) => (await installer()).readPluginRemoteHeads(directories),
  };
}
