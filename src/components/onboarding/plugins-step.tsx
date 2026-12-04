import { Box, useUiCapabilities } from "../../ui";
import { t } from "../../i18n";
import { EXTRACTED_PLUGINS, type ExtractedPlugin } from "../../plugins/extracted-plugin-catalog";
import { activateInstall } from "../../plugins/marketplace/activation";
import { loadRegistry } from "../../plugins/marketplace/feed";
import { registryPin } from "../../plugins/marketplace/model";
import { getMarketplaceHost, getPluginManager, type MarketplaceHost, type PluginManager, type PluginPin } from "../../plugins/marketplace/store";
import type { PluginRegistry } from "../../plugins/registry";
import { debugLog } from "../../utils/debug-log";
import { errorMessage } from "../../utils/errors";
import { ToggleList } from "../toggle-list";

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
  restart: boolean;
}

interface OnboardingPluginInstallDeps {
  manager?: PluginManager | null;
  host?: MarketplaceHost | null;
  loadPins?: () => Promise<Map<string, PluginPin>>;
}

async function loadRegistryPins(): Promise<Map<string, PluginPin>> {
  const pins = new Map<string, PluginPin>();
  const feed = await loadRegistry();
  for (const plugin of feed.plugins) {
    const pin = registryPin({ availableVersion: plugin.ref, availableCommit: plugin.commit });
    if (pin) pins.set(plugin.id, pin);
  }
  return pins;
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
  if (!manager || !host) return { installed: [], failed: [], restart: false };

  const alreadyInstalled = new Set(host.listInstalled().map((entry) => entry.id));
  const queue: OnboardingRecommendedPlugin[] = [];
  for (const id of pluginIds) {
    const entry = RECOMMENDED_BY_ID.get(id);
    if (!entry || alreadyInstalled.has(id) || installingPluginIds.has(id)) continue;
    if (queue.some((queued) => queued.id === id)) continue;
    queue.push(entry);
  }
  if (queue.length === 0) return { installed: [], failed: [], restart: false };

  for (const entry of queue) installingPluginIds.add(entry.id);
  const startLabel = queue.length === 1 ? queue[0]!.name : `${queue.length} plugins`;
  host.notify({ type: "info", body: `Installing ${startLabel} in the background...` });

  let pins = new Map<string, PluginPin>();
  try {
    pins = await (deps.loadPins ?? loadRegistryPins)();
  } catch (error) {
    log.warn("Could not load plugin registry pins for onboarding install", { error: errorMessage(error) });
  }

  const installed: string[] = [];
  const failed: string[] = [];
  let restart = false;

  try {
    for (const entry of queue) {
      try {
        const result = await manager.install(entry.repo, pins.get(entry.id));
        if (!result.ok) {
          log.warn("Onboarding plugin install failed", { id: entry.id, error: result.error });
          failed.push(entry.name);
          continue;
        }
        const activated = await activateInstall(result, host, manager);
        if (!activated.ok) {
          log.warn("Onboarding plugin activation failed", { id: entry.id, error: activated.error });
          failed.push(entry.name);
          continue;
        }
        installed.push(entry.name);
        if (activated.restart) restart = true;
      } catch (error) {
        log.warn("Onboarding plugin install threw", { id: entry.id, error: errorMessage(error) });
        failed.push(entry.name);
      } finally {
        installingPluginIds.delete(entry.id);
      }
    }
  } finally {
    for (const entry of queue) installingPluginIds.delete(entry.id);
  }

  const installedLabel = installed.length === 1 ? installed[0]! : `${installed.length} plugins`;
  if (failed.length === 0 && installed.length > 0) {
    host.notify({
      type: restart ? "info" : "success",
      body: restart ? `Installed ${installedLabel}. Restart to finish.` : `Installed ${installedLabel}.`,
    });
  } else if (installed.length > 0) {
    host.notify({
      type: "error",
      body: `Installed ${installedLabel}; ${failed.length} failed (${failed.join(", ")}). Install anytime from Plugins.`,
    });
  } else if (failed.length > 0) {
    host.notify({
      type: "error",
      body: `Could not install ${failed.length === 1 ? failed[0]! : `${failed.length} plugins`}. Install anytime from Plugins.`,
    });
  }

  return { installed, failed, restart };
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
      {desktop ? null : <Box height={1} />}
    </Box>
  );
}
