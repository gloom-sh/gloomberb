import type { AppConfig } from "../types/config";
import { requiredGloomberb } from "../utils/semver";
import { VERSION } from "../version";
import { findAbsorbedPlugin } from "./absorbed";
import { applicationPluginMeta } from "./builtin/builtin-plugin-meta";
import type { RegistryPlugin } from "./marketplace/model";
import type { PluginOperationResult, PluginPin } from "./marketplace/store";
import { errorMessage } from "../utils/errors";
import { classifyOfficialRegistryRows, reviewedPluginPin } from "./reviewed-pins";

/** Keeps official plugins current without their users having to. */

/** The Plugins pane setting, kept in the config of the built-in plugin that owns the pane. */
export const PLUGIN_AUTO_UPDATE_SETTING = { pluginId: applicationPluginMeta.id, key: "autoUpdateOfficialPlugins" } as const;

export function pluginAutoUpdateEnabled(config: Pick<AppConfig, "pluginConfig"> | null | undefined): boolean {
  const { pluginId, key } = PLUGIN_AUTO_UPDATE_SETTING;
  return config?.pluginConfig?.[pluginId]?.[key] !== false;
}

/** An installed plugin folder, as it is on disk. */
export interface PluginCheckout {
  directory: string;
  /** The id its gloom.json declares, if it has one. */
  id: string | null;
  /** `owner/repo` of its origin remote; null for anything that is not a GitHub clone. */
  repo: string | null;
  commit: string | null;
  linked: boolean;
  /** The Gloomberb the checkout declares it needs, when this one is older. */
  needsGloomberb: string | null;
  /** Folders of the installed sibling plugins it declares as peers. */
  peers: string[];
  /** Declares runtime dependencies, which only `bun install` can fetch. */
  hasDependencies: boolean;
}

export interface PluginAutoUpdateDeps {
  checkouts(): Promise<PluginCheckout[]>;
  /** The registry's plugins, or null when it could not be read. */
  registry(): Promise<readonly RegistryPlugin[] | null>;
  hasLocalChanges(directory: string): Promise<boolean>;
  /** Whether `bun` is there to install a plugin's dependencies. */
  hasBun(): boolean;
  update(directory: string, pin: PluginPin): Promise<PluginOperationResult>;
  log(message: string): void;
  hostVersion?: string;
}

export interface PluginAutoUpdateResult {
  /** False when the registry could not be read, so nothing was decided. */
  checked: boolean;
  /** Folders whose checkout moved to the reviewed commit. */
  updated: string[];
}

interface Candidate {
  checkout: PluginCheckout;
  pin: PluginPin;
}

/** Peers before the plugins that declare them, so a dependent never lands ahead of the peer version it needs. */
function peersFirst(candidates: readonly Candidate[]): Candidate[] {
  const byDirectory = new Map(candidates.map((candidate) => [candidate.checkout.directory, candidate]));
  const ordered: Candidate[] = [];
  const seen = new Set<string>();
  const visit = (candidate: Candidate) => {
    if (seen.has(candidate.checkout.directory)) return;
    seen.add(candidate.checkout.directory);
    for (const peer of candidate.checkout.peers) {
      const dependency = byDirectory.get(peer);
      if (dependency) visit(dependency);
    }
    ordered.push(candidate);
  };
  candidates.forEach(visit);
  return ordered;
}

function findHeldPeer(checkout: PluginCheckout, checkouts: ReadonlyMap<string, PluginCheckout>, held: ReadonlySet<string>): string | undefined {
  if (held.size === 0) return undefined;
  const seen = new Set([checkout.directory]);
  const isHeld = (directory: string): boolean => {
    if (held.has(directory)) return true;
    if (seen.has(directory)) return false;
    seen.add(directory);
    return checkouts.get(directory)?.peers.some(isHeld) ?? false;
  };
  return checkout.peers.find(isHeld);
}

/** Updates official checkouts to their reviewed commits, or only the folders in `only`. */
export async function runPluginAutoUpdate(
  deps: PluginAutoUpdateDeps,
  only?: readonly string[],
): Promise<PluginAutoUpdateResult> {
  const registry = await deps.registry();
  if (!registry) {
    deps.log("Skipped the plugin update check: the plugin registry is unreachable.");
    return { checked: false, updated: [] };
  }
  const { rows: listings, conflictingRepos } = classifyOfficialRegistryRows(registry);
  const checkouts = await deps.checkouts();
  const byDirectory = new Map(checkouts.map((checkout) => [checkout.directory, checkout]));
  const hostVersion = deps.hostVersion ?? VERSION;
  const candidates: Candidate[] = [];
  // Could not move to a reviewed commit, so plugins built on it wait too.
  const held = new Set<string>();
  const skip = (directory: string, reason: string) => {
    held.add(directory);
    deps.log(`Not updating ${directory}: ${reason}.`);
  };

  for (const checkout of checkouts) {
    const { directory } = checkout;
    const repo = checkout.repo?.toLowerCase();
    if (repo && conflictingRepos.has(repo)) {
      skip(directory, "its official listings conflict");
      continue;
    }
    if (only && !only.includes(directory)) continue;
    const absorbed = findAbsorbedPlugin(checkout);
    if (absorbed) {
      deps.log(`Not updating ${directory}: ${absorbed.name} is built into Gloom now.`);
      continue;
    }
    const listing = repo ? listings.get(repo) : undefined;
    // Third-party and unlisted plugins are their users' to update.
    if (!listing) continue;
    if (checkout.linked) {
      deps.log(`Not updating ${directory}: it is linked to a local checkout.`);
      continue;
    }
    const required = requiredGloomberb(listing.minGloomberb, hostVersion) ?? checkout.needsGloomberb;
    if (required) {
      deps.log(`Not updating ${directory}: it needs Gloom ${required}, this is ${hostVersion}.`);
      continue;
    }
    const pin = reviewedPluginPin(listing);
    if (!pin) {
      skip(directory, "no reviewed commit is available");
      continue;
    }
    if (pin.commit.toLowerCase() === checkout.commit?.toLowerCase()) continue;
    if (await deps.hasLocalChanges(directory)) {
      skip(directory, "it has local changes");
      continue;
    }
    if (checkout.hasDependencies && !deps.hasBun()) {
      skip(directory, "bun is not on PATH to install its dependencies");
      continue;
    }
    candidates.push({ checkout, pin });
  }

  const updated: string[] = [];
  for (const { checkout, pin } of peersFirst(candidates)) {
    const { directory } = checkout;
    const heldPeer = findHeldPeer(checkout, byDirectory, held);
    if (heldPeer) {
      skip(directory, `its peer ${heldPeer} was not updated`);
      continue;
    }
    const result = await deps.update(directory, pin);
    if (!result.ok) {
      held.add(directory);
      deps.log(`Updating ${directory} failed: ${result.error}`);
    } else if (result.kept) {
      deps.log(`Kept ${directory}: ${result.kept}.`);
    } else if (result.changed !== false) {
      deps.log(`Updated ${directory}.`);
      updated.push(directory);
    }
  }
  return { checked: true, updated };
}

const DAY_MS = 24 * 60 * 60_000;

/** What the last full check left behind, so the schedule holds across launches. */
export interface PluginAutoUpdateState {
  /** When it last read the registry. */
  checkedAt: number;
  /** The Gloomberb that ran it. */
  hostVersion: string;
}

/** A full check is due once on every new Gloomberb version, and then once a day. */
function pluginAutoUpdateDue(
  state: PluginAutoUpdateState | null,
  now: number,
  hostVersion: string = VERSION,
): boolean {
  if (!state || state.hostVersion !== hostVersion) return true;
  return now - state.checkedAt >= DAY_MS;
}

export interface PluginAutoUpdateSchedule {
  isEnabled(): boolean | Promise<boolean>;
  run(only?: readonly string[]): Promise<PluginAutoUpdateResult>;
  /** Plugin folders that failed to load on a missing host export this session. */
  missingHostExports(): readonly string[];
  readState(): PluginAutoUpdateState | null;
  writeState(state: PluginAutoUpdateState): void;
  onUpdated(directories: string[]): void | Promise<void>;
  log(message: string): void;
  now?(): number;
  hostVersion?: string;
}

/**
 * One pass of the schedule. A full check runs when one is due; at startup,
 * plugins that failed on a missing host export are checked even when it is
 * not, since a newer version is what would fix them. Passes never overlap.
 */
function createPluginAutoUpdateScheduler(schedule: PluginAutoUpdateSchedule): { tick(startup: boolean): Promise<void> } {
  let running = false;
  return {
    async tick(startup) {
      if (running) return;
      running = true;
      try {
        if (!(await schedule.isEnabled())) return;
        const now = schedule.now?.() ?? Date.now();
        const hostVersion = schedule.hostVersion ?? VERSION;
        const due = pluginAutoUpdateDue(schedule.readState(), now, hostVersion);
        const only = due ? undefined : startup ? schedule.missingHostExports() : [];
        if (only && only.length === 0) return;
        const result = await schedule.run(only);
        // Offline is not a check: the next pass tries again.
        if (due && result.checked) schedule.writeState({ checkedAt: now, hostVersion });
        if (result.updated.length > 0) await schedule.onUpdated(result.updated);
      } catch (error) {
        schedule.log(`The plugin update check failed: ${errorMessage(error)}`);
      } finally {
        running = false;
      }
    },
  };
}

/** Well after the first frame and the startup data loads. */
const STARTUP_DELAY_MS = 15_000;
/** How often to look whether a day has passed; the check itself runs daily. */
const POLL_INTERVAL_MS = 60 * 60_000;

/** Runs the schedule until the returned function is called. The timers never keep a process alive. */
export function startPluginAutoUpdates(schedule: PluginAutoUpdateSchedule): () => void {
  const scheduler = createPluginAutoUpdateScheduler(schedule);
  const startup = setTimeout(() => { void scheduler.tick(true); }, STARTUP_DELAY_MS);
  const interval = setInterval(() => { void scheduler.tick(false); }, POLL_INTERVAL_MS);
  startup.unref?.();
  interval.unref?.();
  return () => {
    clearTimeout(startup);
    clearInterval(interval);
  };
}
