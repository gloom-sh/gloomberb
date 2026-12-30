import { Box, Text, useUiCapabilities } from "../../ui";
import { t, tf } from "../../i18n";
import { EXTRACTED_PLUGINS, type ExtractedPlugin } from "../../plugins/extracted-plugin-catalog";
import { activateInstall, manualInstallRunning } from "../../plugins/marketplace/activation";
import { PLUGIN_PERMISSIONS } from "../../plugins/marketplace/model";
import { getMarketplaceHost, getPluginManager, type MarketplaceHost, type PluginManager } from "../../plugins/marketplace/store";
import type { PluginRegistry } from "../../plugins/registry";
import { useThemeColors } from "../../theme/theme-context";
import { debugLog } from "../../utils/debug-log";
import { RpcTimeoutError } from "../../utils/rpc-timeout-error";
import { errorMessage } from "../../utils/errors";
import { ToggleList } from "../toggle-list";
import { deferredPluginNotice, onboardingPluginCount, onboardingTemplate } from "./display";

const TERMINAL_PADDING_X = 2;
const log = debugLog.createLogger("onboarding-plugins");

/** Recommended official vertical packs offered preselected during first-run onboarding (parity with web-bundled packs). */
const RECOMMENDED_PLUGIN_SPECS = [
  { id: "world-map", description: "Global venues, shipping, energy" },
  { id: "bio", description: "Clinical trials and openFDA" },
  { id: "gov", description: "Federal awards and Congress" },
  { id: "alt-data-feeds", description: "Hiring, apps, buzz, stores" },
  { id: "power", description: "Grid queues, power and gas" },
  { id: "prediction-markets", description: "Polymarket and Kalshi odds" },
  { id: "polls", description: "Live polling averages" },
] as const satisfies ReadonlyArray<{ id: ExtractedPlugin["id"]; description: string }>;

export interface OnboardingRecommendedPlugin {
  id: ExtractedPlugin["id"];
  name: string;
  repo: string;
  directory: string;
  codes: readonly string[];
  description: string;
}

const EXTRACTED_BY_ID = new Map<string, ExtractedPlugin>(EXTRACTED_PLUGINS.map((entry) => [entry.id, entry]));

export const ONBOARDING_RECOMMENDED_PLUGINS: readonly OnboardingRecommendedPlugin[] = RECOMMENDED_PLUGIN_SPECS.map((spec) => {
  const entry = EXTRACTED_BY_ID.get(spec.id)!;
  return {
    id: entry.id,
    name: entry.name,
    repo: entry.repo,
    directory: entry.directory,
    codes: entry.codes,
    description: spec.description,
  };
});

const RECOMMENDED_BY_ID = new Map<string, OnboardingRecommendedPlugin>(
  ONBOARDING_RECOMMENDED_PLUGINS.map((entry) => [entry.id, entry]),
);

/** Tracks background onboarding installs in progress so navigating back never double-clones a repo. */
const installingPluginIds = new Set<string>();
let previousBatch = Promise.resolve();

/** Plugin IDs already installed (or currently installing) in this session. */
export function getInstalledOnboardingPluginIds(
  pluginRegistry: Pick<PluginRegistry, "allPlugins">,
  host: Pick<MarketplaceHost, "listInstalled"> | null = getMarketplaceHost(),
): Set<string> {
  const installed = new Set<string>(installingPluginIds);
  for (const id of pluginRegistry.allPlugins.keys()) installed.add(id);
  for (const entry of host?.listInstalled() ?? []) installed.add(entry.id);
  return installed;
}

/** Preselect every recommended plugin that is not yet installed so new users discover them out of the box. */
export function defaultSelectedOnboardingPlugins(installedIds: ReadonlySet<string>): string[] {
  return ONBOARDING_RECOMMENDED_PLUGINS
    .filter((plugin) => !installedIds.has(plugin.id))
    .map((plugin) => plugin.id);
}

/** Offer the onboarding plugins step only on hosts that can install external plugins and still have at least one left. */
export function hasInstallableOnboardingPlugins(installedIds: ReadonlySet<string>, canInstall: boolean): boolean {
  return canInstall && defaultSelectedOnboardingPlugins(installedIds).length > 0;
}

/** Toggles a recommended plugin choice while leaving already-installed plugins locked in place. */
export function toggleOnboardingPlugin(
  chosen: readonly string[],
  id: string,
  installedIds: ReadonlySet<string>,
): string[] {
  if (!RECOMMENDED_BY_ID.has(id) || installedIds.has(id)) return [...chosen];
  const next = new Set(chosen);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return ONBOARDING_RECOMMENDED_PLUGINS
    .filter((plugin) => next.has(plugin.id) && !installedIds.has(plugin.id))
    .map((plugin) => plugin.id);
}

export interface OnboardingPluginInstallSummary {
  installed: string[];
  failed: string[];
  deferred: string[];
  restart: boolean;
}

interface OnboardingPluginInstallDeps {
  manager?: PluginManager | null;
  host?: MarketplaceHost | null;
  /** Rows locked when the step was shown, even if a previous batch has since finished. */
  lockedIds?: ReadonlySet<string>;
  prepare?: (ids: readonly string[], declined: readonly string[]) => Promise<void>;
  isPending?: (id: string) => boolean;
  record?: (id: string, state: "installed" | "failed") => Promise<void>;
}

/**
 * Installs selected onboarding plugins sequentially in the background so the wizard advances
 * immediately, then reports one summary notification when the batch finishes.
 */
export async function installOnboardingPlugins(
  pluginIds: readonly string[],
  deps: OnboardingPluginInstallDeps = {},
): Promise<OnboardingPluginInstallSummary> {
  const manager = deps.manager === undefined ? getPluginManager() : deps.manager;
  const host = deps.host === undefined ? getMarketplaceHost() : deps.host;
  const empty = { installed: [], failed: [], deferred: [], restart: false };
  if (!manager || !host) {
    await deps.prepare?.([], []);
    return empty;
  }

  const alreadyInstalled = new Set(host.listInstalled().map((entry) => entry.id));
  for (const id of deps.lockedIds ?? []) alreadyInstalled.add(id);
  const queue: OnboardingRecommendedPlugin[] = [];
  for (const id of pluginIds) {
    const entry = RECOMMENDED_BY_ID.get(id);
    if (!entry || alreadyInstalled.has(id) || installingPluginIds.has(id)) continue;
    if (queue.some((queued) => queued.id === id)) continue;
    queue.push(entry);
  }

  const declined = defaultSelectedOnboardingPlugins(alreadyInstalled)
    .filter((id) => !pluginIds.includes(id) && !installingPluginIds.has(id));
  for (const entry of queue) installingPluginIds.add(entry.id);

  // Plugins can install and even be removed again from PL while Git is waiting.
  const pending = (entry: OnboardingRecommendedPlugin) => !manualInstallRunning(entry.repo) && (deps.isPending?.(entry.id) ?? true);
  const installed: string[] = [];
  const failed: string[] = [];
  const deferred: string[] = [];
  let restart = false;
  let release: (() => void) | undefined;

  try {
    // Persist the queue with the wizard step before starting any subprocess.
    await deps.prepare?.(queue.map((entry) => entry.id), declined);
    if (queue.length === 0) return empty;
    // Running setup again can add a second batch while the first is busy.
    const previous = previousBatch;
    previousBatch = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    const remaining = queue.filter(pending);
    if (!remaining.length) return empty;
    const startLabel = onboardingPluginCount(remaining.map((entry) => entry.name));
    host.notify({
      type: "info",
      body: onboardingTemplate("Installing {plugins} in the background...", { plugins: startLabel }),
    });
    for (const [index, entry] of remaining.entries()) {
      if (!pending(entry)) continue;
      try {
        const result = await manager.install(entry.repo, undefined, { reviewed: true });
        if (!result.ok) {
          log.warn("Onboarding plugin install failed", { id: entry.id, error: result.error });
          await deps.record?.(entry.id, "failed");
          failed.push(entry.name);
          if (result.timedOut) {
            deferred.push(...remaining.slice(index + 1).filter(pending).map((plugin) => plugin.name));
            break;
          }
          continue;
        }
        await deps.record?.(entry.id, "installed");
        const activated = await activateInstall(result, host, manager).catch((error: unknown) => ({
          ok: false as const, error: errorMessage(error),
        }));
        if (!activated.ok) {
          log.warn("Onboarding plugin activation failed", { id: entry.id, error: activated.error });
          failed.push(entry.name);
          continue;
        }
        installed.push(entry.name);
        if (activated.restart) restart = true;
      } catch (error) {
        // A lost response leaves even the current checkout undecided.
        if (error instanceof RpcTimeoutError) {
          deferred.push(...remaining.slice(index).filter(pending).map((plugin) => plugin.name));
          break;
        }
        log.warn("Onboarding plugin install threw", { id: entry.id, error: errorMessage(error) });
        await deps.record?.(entry.id, "failed");
        failed.push(entry.name);
      }
    }
  } finally {
    release?.();
    for (const entry of queue) installingPluginIds.delete(entry.id);
  }
  const deferredNotice = deferredPluginNotice(deferred);
  const installedLabel = onboardingPluginCount(installed);
  if (failed.length === 0 && installed.length > 0) {
    host.notify({
      type: restart ? "info" : "success",
      body: (restart
        ? onboardingTemplate("Installed {plugins}. Restart to finish.", { plugins: installedLabel })
        : onboardingTemplate("Installed {plugins}.", { plugins: installedLabel })) + deferredNotice,
    });
  } else if (installed.length > 0) {
    host.notify({
      type: "error",
      body: onboardingTemplate("Installed {installed}; {count} failed ({names}). Install anytime from Plugins.", {
        installed: installedLabel,
        count: failed.length,
        names: failed.join(", "),
      }) + deferredNotice,
    });
  } else if (failed.length > 0) {
    host.notify({
      type: "error",
      body: onboardingTemplate("Could not install {plugins}. Install anytime from Plugins.", {
        plugins: onboardingPluginCount(failed),
      }) + deferredNotice,
    });
  } else if (deferred.length) {
    host.notify({ type: "info", body: deferredNotice.trim() });
  }

  return { installed, failed, deferred, restart };
}

/** Preselected official plugins list shown during onboarding on desktop and terminal. */
export function PluginsStep({
  chosen,
  installedIds,
  cursor,
  onCursor,
  onToggle,
  width,
}: {
  chosen: readonly string[];
  installedIds: ReadonlySet<string>;
  cursor: number;
  onCursor: (index: number) => void;
  onToggle: (id: string) => void;
  /** The terminal card's content width in cells. */
  width?: number;
}) {
  const desktop = useUiCapabilities().nativePaneChrome === true;
  const colors = useThemeColors();
  return (
    <Box flexDirection="column" flexShrink={0} paddingX={desktop ? 0 : TERMINAL_PADDING_X} style={desktop ? { marginTop: 14 } : undefined}>
      <ToggleList
        items={ONBOARDING_RECOMMENDED_PLUGINS.map((plugin) => {
          const installed = installedIds.has(plugin.id);
          return {
            id: plugin.id,
            label: t(plugin.name),
            description: t(plugin.description),
            enabled: installed || chosen.includes(plugin.id),
            disabled: installed,
            detail: installed ? t("Installed") : plugin.codes.join(" "),
          };
        })}
        selectedIdx={cursor}
        onSelect={onCursor}
        onToggle={onToggle}
        showSelectedDescription={false}
        showDescriptions={desktop}
        surface={desktop ? "framed" : undefined}
        remoteLabel="Plugins"
        width={desktop || width == null ? undefined : width - 2 * TERMINAL_PADDING_X}
      />
      <Text fg={colors.textMuted} wrapText>{tf("Plugins from gloom-sh run {permissions}.", { permissions: t(PLUGIN_PERMISSIONS) })}</Text>
      {desktop ? null : <Box height={1} />}
    </Box>
  );
}
