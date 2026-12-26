import type { LoadedExternalPlugin } from "./loader";
import { isOfficialPluginRepo } from "./reviewed-pins";

/** The external plugins this process knows about, as a list that can change after startup. */

let entries: LoadedExternalPlugin[] = [];
let seeded: readonly LoadedExternalPlugin[] | null = null;

/** Adopts the startup list once; later calls with the same array are no-ops. */
export function setExternalPlugins(initial: readonly LoadedExternalPlugin[] | undefined): void {
  if (!initial || seeded === initial) return;
  seeded = initial;
  entries = [...initial];
}

export function listExternalPlugins(): readonly LoadedExternalPlugin[] {
  return entries;
}

/**
 * Whether someone else wrote this plugin. Gloom's own plugins load from a folder too, or come with the web
 * app (no folder), and the dictionaries hold their words as they hold a built-in's.
 */
export function isThirdPartyPlugin(pluginId: string | undefined): boolean {
  return !!pluginId && entries.some((entry) => (
    entry.plugin.id === pluginId && !entry.duplicateOf && entry.directory !== undefined && !isOfficialPluginRepo(entry.repo)
  ));
}

/** The logo of a plugin loaded here, as a `data:` URL; null for a built-in or a plugin without one. */
export function externalPluginIcon(pluginId: string): string | null {
  return entries.find((entry) => entry.plugin.id === pluginId)?.icon ?? null;
}

/** Replaces the entry for the same plugin id or directory, or appends. */
export function upsertExternalPlugin(entry: LoadedExternalPlugin): void {
  const index = entries.findIndex((existing) => (
    existing.plugin.id === entry.plugin.id
    || (!!entry.directory && existing.directory === entry.directory)
    || existing.path === entry.path
  ));
  if (index >= 0) entries = [...entries.slice(0, index), entry, ...entries.slice(index + 1)];
  else entries = [...entries, entry];
}

/**
 * Drops the entry for a plugin id, or for a folder: a plugin that failed to import only has its folder
 * to be addressed by, and the id the marketplace knows it under is the registry's.
 */
export function removeExternalPlugin(pluginId: string, directory?: string): void {
  const next = entries.filter((entry) => (
    entry.plugin.id !== pluginId && (!directory || entry.directory !== directory)
  ));
  if (next.length === entries.length) return;
  entries = next;
}
