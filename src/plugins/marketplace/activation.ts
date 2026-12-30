import { logFailure } from "../../utils/log-failure";
import type { MarketplaceHost, PluginManager, PluginPin } from "./store";
import { errorMessage } from "../../utils/errors";

export type PluginActivation =
  | { ok: true; pluginId: string; name: string; restart?: boolean }
  | { ok: false; error: string; name?: string };

// A manual install owns both its checkout and its activation. The wizard
// can reach the same plugin while either is still in progress.
const manualInstalls = new Set<{ repo: string }>();

export function manualInstallRunning(repo: string): boolean {
  return [...manualInstalls].some((entry) => entry.repo === repo);
}

export async function installFromMarketplace(
  repo: string,
  pin: PluginPin | undefined,
  host: MarketplaceHost,
  manager: PluginManager,
): Promise<{ ok: false; error: string } | { ok: true; activated: PluginActivation }> {
  const entry = { repo };
  manualInstalls.add(entry);
  try {
    const result = await manager.install(repo, pin);
    if (!result.ok) return result;
    return { ok: true, activated: await activateInstall(result, host, manager) };
  } finally {
    manualInstalls.delete(entry);
  }
}

/** Brings a freshly installed or updated checkout into this session. */
export async function activateInstalledPlugin(
  directory: string,
  host: MarketplaceHost,
  manager: PluginManager,
): Promise<PluginActivation> {
  const loaded = await manager.load(directory);
  if (!loaded) return { ok: false, error: "The plugin has no entry file." };
  const name = loaded.plugin.name;
  // Registering it here, or where data calls run, would mix the new files
  // with modules this process already imported; the host keeps what runs.
  if (loaded.needsRestart) {
    try {
      await host.activate(loaded);
      return { ok: true, pluginId: loaded.plugin.id, name, restart: true };
    } catch (error) {
      logFailure("plugin-activation", "Pending-restart plugin activation failed")(error);
      return { ok: false, error: errorMessage(error), name };
    }
  }
  if (loaded.error) {
    await host.activate(loaded).catch(logFailure("plugin-activation", "Failed plugin registration failed"));
    return { ok: false, error: loaded.error, name };
  }
  // Where data calls execute first, so a pane that renders can also fetch.
  if (manager.activate && !loaded.unsupportedTarget) {
    const backend = await manager.activate(directory);
    if (!backend.ok) {
      await host.activate({ ...loaded, error: backend.error }).catch(logFailure("plugin-activation", "Backend failure registration failed"));
      return { ok: false, error: backend.error, name };
    }
  }
  try {
    await host.activate(loaded);
    return { ok: true, pluginId: loaded.plugin.id, name };
  } catch (error) {
    return { ok: false, error: errorMessage(error), name };
  }
}

/**
 * Brings a fresh install into this session, the sibling plugins it brought along first: IBKR Gateway,
 * for one, registers against Interactive Brokers.
 */
export async function activateInstall(
  installed: { directory: string; peers?: readonly string[] },
  host: MarketplaceHost,
  manager: PluginManager,
): Promise<PluginActivation> {
  let restart = false;
  for (const peer of installed.peers ?? []) {
    const activated = await activateInstalledPlugin(peer, host, manager);
    if (activated.ok && activated.restart) restart = true;
  }
  const activated = await activateInstalledPlugin(installed.directory, host, manager);
  return activated.ok && restart ? { ...activated, restart: true } : activated;
}

/**
 * Brings plugins the automatic updater moved into this session, exactly as the pane does after an
 * update, and says so in one toast rather than one per plugin.
 */
export async function activateUpdatedPlugins(
  directories: readonly string[],
  host: MarketplaceHost,
  manager: PluginManager,
): Promise<void> {
  if (directories.length === 0) return;
  let restart = false;
  const failed: string[] = [];
  for (const directory of directories) {
    const activated = await activateInstalledPlugin(directory, host, manager);
    if (!activated.ok) failed.push(activated.name ?? directory);
    else if (activated.restart) restart = true;
  }
  if (restart) host.notify({ body: "Plugins updated. Restart to finish.", type: "info" });
  else if (failed.length > 0) host.notify({ body: `Plugins updated, but ${failed.join(", ")} did not load.`, type: "error" });
  else host.notify({ body: "Plugins updated.", type: "success" });
}
