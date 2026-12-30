import type { AppConfig, PluginSeedFailure } from "../types/config";
import { logFailure } from "../utils/log-failure";

/**
 * The plugins this launch is installing because they moved out of Gloom into their own repositories
 * (extracted-plugins.ts), as the app sees them.
 */

/** Sent across desktop RPC before the view has applied the user's language. */
export type PluginSeedNotice = "retry" | "git" | "git-windows";

export type PluginSeedRecord = Pick<AppConfig, "seededPlugins" | "pluginSeedFailure">;

/** What a seed's result leaves to record: the plugins it could not install, sorted, or nothing. */
export function pluginSeedFailure(failedIds: readonly string[], gitMissing: boolean): PluginSeedFailure | undefined {
  return failedIds.length > 0 ? { plugins: [...new Set(failedIds)].sort(), gitMissing } : undefined;
}

/** Queue only the choices the wizard will actually install. A checkout settles
 * the choice even if loading it fails or the user later removes its files. */
export function withPluginInstallState(
  config: AppConfig,
  ids: readonly string[],
  state: "pending" | "installed" | "failed" | "declined",
): AppConfig {
  const seeded = new Set(config.seededPlugins);
  const failures = new Set(config.pluginSeedFailure?.plugins);
  for (const id of ids) {
    if (state === "pending") seeded.delete(id);
    if (state === "installed" || state === "declined") seeded.add(id);
    if (state === "failed" && !seeded.has(id)) failures.add(id);
    else failures.delete(id);
  }
  return {
    ...config,
    seededPlugins: [...seeded],
    pluginSeedFailure: pluginSeedFailure([...failures], config.pluginSeedFailure?.gitMissing ?? false),
  };
}

/** Only change rows offered on this visit to setup. */
export function withOnboardingPluginChoices(config: AppConfig, selected: readonly string[], declined: readonly string[]): AppConfig {
  return withPluginInstallState(withPluginInstallState(config, declined, "declined"), selected, "pending");
}

export interface PluginSeedEntry {
  id: string;
  name: string;
  state: "installing" | "installed" | "failed" | "deferred";
  /** Its folder once installed, and the sibling plugins it brought along. */
  directory?: string;
  peers?: string[];
}

export interface PluginSeedProgress {
  /** Grows with every change, so a snapshot that arrives late is ignored. */
  seq: number;
  plugins: PluginSeedEntry[];
  /** Set once every install is over: what the config records, and what to tell the user. */
  outcome?: { record: PluginSeedRecord; notice: PluginSeedNotice | null };
}

/** Whether two recorded seed failures are the same: the same plugins, for the same reason. */
export function samePluginSeedFailure(a: PluginSeedFailure | undefined, b: PluginSeedFailure | undefined): boolean {
  return a?.gitMissing === b?.gitMissing && (a?.plugins ?? []).join() === (b?.plugins ?? []).join();
}

let progress: PluginSeedProgress | null = null;
const listeners = new Set<() => void>();

/** Adopts a snapshot unless an equal or newer one is already here. */
export function publishPluginSeedProgress(next: PluginSeedProgress): void {
  if (progress && next.seq <= progress.seq) return;
  progress = next;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch (error) {
      logFailure("plugin-seed", "A plugin restore progress listener failed")(error);
    }
  }
}

export function getPluginSeedProgress(): PluginSeedProgress | null {
  return progress;
}

export function subscribePluginSeed(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
