import { useEffect, useMemo, useState } from "react";
import type { PluginRegistry } from "../../../../plugins/registry";
import { getCurrentPluginTarget, runsExternalPlugins } from "../../../../plugins/current-target";
import { activateInstall } from "../../../../plugins/marketplace/activation";
import { loadRegistry, registryPluginUrl } from "../../../../plugins/marketplace/feed";
import { findOfferedShortcut, isRegistryPluginInstalled } from "../../../../plugins/marketplace/install-offer";
import {
  installConsent,
  registryPin,
  type RegistryPlugin,
  type RegistryPluginShortcut,
} from "../../../../plugins/marketplace/model";
import {
  getMarketplaceHost,
  getPluginManager,
  type MarketplaceHost,
  type PluginManager,
} from "../../../../plugins/marketplace/store";
import type { PluginTarget } from "../../../../types/plugin";
import { logFailure } from "../../../../utils/log-failure";
import { requiredGloomberb } from "../../../../utils/semver";
import { getCommandPrefixes, type Command } from "../../commands/registry";
import { paneTemplateShortcutPrefixes } from "../../pane-templates/items";
import type { ResultItem } from "../../list/model";
import type { OpenInlineConfirm } from "../../routing/confirm";
import { PLUGIN_INSTALL_CATEGORY } from "../../view-model";
import { openUrl } from "../../../ui/external-link";
import { useAppLanguage } from "../../../../i18n/react";
import {
  displayInstallConsent,
  pluginsTemplate,
  pluginsText,
} from "../../../../plugins/builtin/app/plugin-marketplace/display";

/** A typed code that belongs to an official plugin this app does not have. */
interface PluginInstallOffer {
  plugin: RegistryPlugin;
  shortcut: RegistryPluginShortcut;
  /** What followed the code, handed to the function once it opens. */
  argText: string;
}


/** Matches the code alone or as the first word, with a ticker or query after it, case-insensitively. */
function matchPluginInstallOffer({
  query,
  registry,
  isClaimed,
  isInstalled,
}: {
  query: string;
  registry: readonly RegistryPlugin[];
  isClaimed: (code: string) => boolean;
  isInstalled: (plugin: RegistryPlugin) => boolean;
}): PluginInstallOffer | null {
  const trimmed = query.trim();
  const firstWord = trimmed.split(/\s+/, 1)[0] ?? "";
  const code = firstWord.toUpperCase();
  const found = findOfferedShortcut(registry, code);
  if (!found) return null;
  // Asked only once a code matched: both walk everything the app has loaded.
  if (isClaimed(code) || isInstalled(found.plugin)) return null;
  return { ...found, argText: trimmed.slice(firstWord.length).trim() };
}

/**
 * Every code the app answers to right now: built-in commands, and the pane
 * templates and commands of every registered plugin, switched off or not.
 */
function collectClaimedShortcutCodes(
  commands: readonly Command[],
  pluginRegistry: Pick<PluginRegistry, "paneTemplates" | "commands">,
): Set<string> {
  const codes = new Set<string>();
  for (const command of commands) {
    for (const prefix of getCommandPrefixes(command)) codes.add(prefix);
  }
  for (const template of pluginRegistry.paneTemplates.values()) {
    for (const prefix of paneTemplateShortcutPrefixes(template)) codes.add(prefix.trim().toUpperCase());
  }
  for (const command of pluginRegistry.commands.values()) {
    const shortcut = command.shortcut?.trim().toUpperCase();
    if (shortcut) codes.add(shortcut);
  }
  return codes;
}

/** The registry as last read; empty until the first answer, and on failure. */
function useRegistryPlugins(active: boolean): readonly RegistryPlugin[] {
  const [plugins, setPlugins] = useState<readonly RegistryPlugin[] | null>(null);
  const load = active && plugins === null && getCurrentPluginTarget() !== "cli";
  useEffect(() => {
    if (!load) return;
    let cancelled = false;
    // A failed read answers an empty list; anything else is logged.
    loadRegistry().then((result) => {
      if (!cancelled) setPlugins(result.plugins);
    }, logFailure("command-bar.plugin-install", "Reading the plugin registry failed"));
    return () => {
      cancelled = true;
    };
  }, [load]);
  return plugins ?? NO_PLUGINS;
}

const NO_PLUGINS: readonly RegistryPlugin[] = [];

function targetsOf(plugin: RegistryPlugin): PluginTarget[] {
  return Array.isArray(plugin.targets) ? plugin.targets : [];
}

/** "the desktop app and the terminal", for a plugin that cannot be installed here. */
function whereItRuns(plugin: RegistryPlugin, language: ReturnType<typeof useAppLanguage>): string {
  const targets = targetsOf(plugin);
  const desktop = targets.includes("desktop");
  const terminal = targets.includes("tui") || targets.includes("cli");
  if (desktop && !terminal) return pluginsText("the desktop app", language);
  if (terminal && !desktop) return pluginsText("the terminal", language);
  return pluginsText("the desktop app and the terminal", language);
}

interface PluginInstallItemContext {
  target: PluginTarget;
  /** Null where this renderer cannot install plugins: the web app. */
  manager: PluginManager | null;
  host: MarketplaceHost | null;
  openInlineConfirm: OpenInlineConfirm;
  /** Submits the typed text again once the plugin is in, exactly as if typed and entered. */
  runQuery: (query: string) => void;
  notify: (body: string, type: "info" | "error") => void;
  openUrl: (url: string) => void;
  language: ReturnType<typeof useAppLanguage>;
}

/** One row: the function's name and description, then what Enter does. */
function buildPluginInstallItem(
  offer: PluginInstallOffer,
  query: string,
  context: PluginInstallItemContext,
): ResultItem {
  const { plugin, shortcut } = offer;
  const { manager, host } = context;
  const repo = plugin.repo ?? "";
  const pageUrl = registryPluginUrl(plugin.id);
  const installable = !!manager && !!host && !!repo
    && runsExternalPlugins(context.target)
    && targetsOf(plugin).includes(context.target);
  const required = installable ? requiredGloomberb(plugin.minGloomberb) : null;

  const { language } = context;
  const actionLine = !installable
    ? pluginsTemplate("Get it in {where}: {url}", {
        where: whereItRuns(plugin, language),
        url: pageUrl.replace(/^https:\/\//, ""),
      }, language)
    : required
      ? pluginsTemplate("Needs Gloom {version}. Update Gloom first.", { version: required }, language)
      : pluginsTemplate("Install {name}", { name: plugin.name }, language);

  const install = () => {
    if (!manager || !host) return;
    const pin = registryPin({ availableVersion: plugin.ref, availableCommit: plugin.commit });
    const consent = displayInstallConsent(installConsent({
      name: plugin.name,
      tier: plugin.tier,
      hosts: Array.isArray(plugin.hosts) ? plugin.hosts : [],
      repo,
    }, pin), plugin.name, language);
    let opens = false;
    context.openInlineConfirm({
      confirmId: `install-plugin:${plugin.id}`,
      title: consent.title,
      body: consent.body,
      confirmLabel: pluginsText("Install", language),
      tone: "default",
      onConfirm: async () => {
        const result = await manager.install(repo, pin);
        if (!result.ok) throw new Error(pluginsTemplate("Could not install {name}: {error}", {
          name: plugin.name,
          error: result.error,
        }, language));
        const activated = await activateInstall(result, host, manager);
        if (!activated.ok) throw new Error(pluginsTemplate("{name} installed but did not load: {error}", {
          name: plugin.name,
          error: activated.error,
        }, language));
        if (activated.restart) {
          context.notify(pluginsTemplate("Restart to finish installing {name}.", { name: plugin.name }, language), "info");
          return;
        }
        opens = true;
      },
      // After the bar has closed, so the function opens through the same path
      // as typing its code with the plugin installed, argument and all.
      onSuccess: () => {
        if (opens) context.runQuery(query);
      },
    });
  };

  return {
    id: `plugin-install:${plugin.id}:${shortcut.code}`,
    label: shortcut.name,
    detail: shortcut.description,
    category: PLUGIN_INSTALL_CATEGORY,
    kind: "action",
    right: shortcut.code,
    searchText: [shortcut.code, shortcut.name, plugin.name].join(" "),
    lines: [
      ...(shortcut.description ? [{ segments: [{ text: shortcut.description, emphasis: "muted" as const }] }] : []),
      { segments: [{ text: actionLine, emphasis: required ? "muted" as const : "match" as const }] },
    ],
    disabled: !!required,
    action: installable ? install : () => context.openUrl(pageUrl),
  };
}

/**
 * The install row for the root query, or null. `enabled` is false whenever
 * something else already claimed the query or the bar shows a route (a ticker
 * search, a picker). The install confirm opens in the form modal with the bar
 * closed, so the bar's next visit re-reads what is installed.
 */
export function useRootPluginInstallItem({
  enabled,
  query,
  commands,
  pluginRegistry,
  openInlineConfirm,
  rerunQuery,
  closeBar,
}: {
  enabled: boolean;
  query: string;
  commands: readonly Command[];
  pluginRegistry: PluginRegistry;
  openInlineConfirm: OpenInlineConfirm;
  rerunQuery: (query: string) => void;
  closeBar: () => void;
}): ResultItem | null {
  const language = useAppLanguage();
  const registry = useRegistryPlugins(enabled && query.trim().length > 0);
  const offer = useMemo(() => {
    if (!enabled || registry.length === 0) return null;
    return matchPluginInstallOffer({
      query,
      registry,
      isClaimed: (code) => collectClaimedShortcutCodes(commands, pluginRegistry).has(code),
      isInstalled: (plugin) => isRegistryPluginInstalled(
        plugin,
        getMarketplaceHost()?.listInstalled() ?? [...pluginRegistry.allPlugins.keys()].map((id) => ({ id })),
      ),
    });
  }, [commands, enabled, pluginRegistry, query, registry]);

  return useMemo(() => offer
    ? buildPluginInstallItem(offer, query, {
      target: getCurrentPluginTarget(),
      manager: getPluginManager(),
      host: getMarketplaceHost(),
      openInlineConfirm,
      runQuery: rerunQuery,
      notify: (body, type) => pluginRegistry.notify({ body, type }),
      language,
      openUrl: (url) => {
        openUrl(url);
        closeBar();
      },
    })
    : null, [closeBar, language, offer, openInlineConfirm, pluginRegistry, query, rerunQuery]);
}
