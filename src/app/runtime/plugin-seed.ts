import { deferredPluginNotice, onboardingTemplate } from "../../components/onboarding/display";
import { t } from "../../i18n";
import type { PluginActivation } from "../../plugins/marketplace/activation";
import {
  getPluginSeedProgress,
  pluginSeedFailure,
  samePluginSeedFailure,
  subscribePluginSeed,
  type PluginSeedNotice,
  type PluginSeedProgress,
  type PluginSeedRecord,
} from "../../plugins/seed-progress";
import type { AppConfig } from "../../types/config";
import { logFailure } from "../../utils/log-failure";

/**
 * Brings the plugins the launch restores (cli/restore-plugins.ts) into the running app as each lands,
 * the way the Plugins pane does after an install, then records the outcome in the config and says what could not be installed.
 */
export interface PluginSeedConsumer {
  /** Settles once the plugins the app started with have registered. */
  ready: Promise<unknown>;
  /** Brings an installed folder, and the siblings it brought along, into the session. Null when nothing can. */
  activate(install: { directory: string; peers: string[] }): Promise<PluginActivation | null>;
  /** Whether the plugin in this folder already runs in the session. */
  isRunning(directory: string): boolean;
  /** The broker types registered in the session now. */
  brokerTypes(): Iterable<string>;
  /** Syncs the saved broker profiles of these types. */
  syncBrokers(types: ReadonlySet<string>): void;
  record(record: PluginSeedRecord, plugins: PluginSeedProgress["plugins"]): void;
  notify(notice: { type: "info" | "error"; body: string }): void;
}

/** Folders being brought in, across consumers: a remounted app must not register one twice. */
const activating = new Set<string>();

/** `TV, Polls and Substack`. */
function nameList(names: readonly string[]): string {
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** Format in the view, where the language preference is available. */
export function displaySeedNotice(notice: PluginSeedNotice, plugins: PluginSeedProgress["plugins"]) {
  const failed = plugins.filter((plugin) => plugin.state === "failed").map((plugin) => t(plugin.name));
  const label = failed.length <= 2 ? failed.join(", ")
    : onboardingTemplate("{count} official plugins", { count: failed.length });
  if (notice !== "retry") {
    const body = notice === "git-windows"
      ? onboardingTemplate("To install {plugins}, install Git for Windows and restart Gloom.", { plugins: label })
      : onboardingTemplate("To install {plugins}, install Git and restart Gloom.", { plugins: label });
    return { type: "error" as const, body };
  }
  const deferred = plugins.filter((plugin) => plugin.state === "deferred").map((plugin) => t(plugin.name));
  const body = onboardingTemplate("Could not install {plugins}. Gloom will try again at the next launch.", { plugins: label });
  return { type: "info" as const, body: body + deferredPluginNotice(deferred) };
}

/** Follows the restore until it is over, or until the returned function is called. */
export function startPluginSeedConsumer(consumer: PluginSeedConsumer): () => void {
  const handled = new Set<string>();
  const unloaded: string[] = [];
  const restart: string[] = [];
  let finished = false;
  let disposed = false;
  // One at a time, in the order they landed: a sibling before what needs it.
  let chain: Promise<void> = consumer.ready.then(() => {}, () => {
    // Intentional ignore: a plugin that failed to register is reported where it registers.
  });

  const bringIn = async (name: string, directory: string, peers: string[]) => {
    if (disposed || activating.has(directory) || consumer.isRunning(directory)) return;
    activating.add(directory);
    try {
      const before = new Set(consumer.brokerTypes());
      const activated = await consumer.activate({ directory, peers: peers.filter((peer) => !consumer.isRunning(peer)) });
      // Nothing here can load it (no plugin manager): the next launch does.
      if (!activated || (activated.ok && activated.restart)) restart.push(name);
      else if (!activated.ok) unloaded.push(name);
      const added = new Set([...consumer.brokerTypes()].filter((type) => !before.has(type)));
      if (added.size > 0 && !disposed) consumer.syncBrokers(added);
    } finally {
      activating.delete(directory);
    }
  };

  const finish = (outcome: NonNullable<PluginSeedProgress["outcome"]>, plugins: PluginSeedProgress["plugins"]) => {
    if (disposed) return;
    consumer.record(outcome.record, plugins);
    if (outcome.notice) {
      consumer.notify(displaySeedNotice(outcome.notice, plugins));
    }
    if (unloaded.length > 0) consumer.notify({ type: "error", body: `${nameList(unloaded)} installed but did not load. Open Plugins to see why.` });
    else if (restart.length > 0) consumer.notify({ type: "info", body: `Restart Gloom to finish installing ${nameList(restart)}.` });
  };

  const step = () => {
    const progress = getPluginSeedProgress();
    if (!progress || disposed) return;
    for (const entry of progress.plugins) {
      if (entry.state !== "installed" || !entry.directory || handled.has(entry.id)) continue;
      handled.add(entry.id);
      const { name, directory } = entry;
      chain = chain.then(() => bringIn(name, directory, entry.peers ?? []))
        .catch(logFailure("plugin-seed", "Restored plugin activation failed"));
    }
    const { outcome } = progress;
    if (outcome && !finished) {
      finished = true;
      chain = chain.then(() => finish(outcome, progress.plugins)).catch(logFailure("plugin-seed", "Plugin restore record failed"));
    }
  };

  const unsubscribe = subscribePluginSeed(step);
  step();
  return () => {
    disposed = true;
    unsubscribe();
  };
}

/** Merge only the ids in this restore. Its startup snapshot can predate
 * onboarding choices and manual retries in the running app. */
export function withPluginSeedRecord(
  config: AppConfig,
  record: PluginSeedRecord,
  plugins: PluginSeedProgress["plugins"],
): AppConfig | null {
  const seeded = new Set(config.seededPlugins);
  const failures = new Set(config.pluginSeedFailure?.plugins.filter((id) => !seeded.has(id)));
  const previousSize = seeded.size;
  for (const plugin of plugins) {
    if (plugin.state === "installed") seeded.add(plugin.id);
    if (plugin.state === "failed" && !seeded.has(plugin.id)) failures.add(plugin.id);
    else failures.delete(plugin.id);
  }
  const failure = pluginSeedFailure([...failures], record.pluginSeedFailure?.gitMissing ?? false);
  if (seeded.size === previousSize && samePluginSeedFailure(config.pluginSeedFailure, failure)) return null;
  return { ...config, seededPlugins: [...seeded].sort(), pluginSeedFailure: failure };
}
