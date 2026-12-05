import { EXTRACTED_PLUGIN_COMMITS } from "./extracted-plugin-catalog";
import type { RegistryPlugin } from "./marketplace/model";
import type { PluginPin } from "./marketplace/store";

export function isOfficialPluginRepo(repo: string | null | undefined): boolean {
  return typeof repo === "string" && repo.split("/")[0]?.toLowerCase() === "gloom-sh";
}

export function isFullPluginCommit(commit: unknown): commit is string {
  return typeof commit === "string" && /^[0-9a-f]{40}$/i.test(commit);
}

/** Official rows only, keyed by repository, not by the plugin's self-declared id. */
export function officialRegistryRows(plugins: readonly RegistryPlugin[]): Map<string, RegistryPlugin> {
  return new Map(plugins.flatMap((plugin) => (
    plugin.tier === "official" && typeof plugin.repo === "string" && isOfficialPluginRepo(plugin.repo)
      ? [[plugin.repo.toLowerCase(), plugin] as const] : []
  )));
}

export function reviewedPluginPin(listing: Pick<RegistryPlugin, "tier" | "repo" | "ref" | "commit"> | undefined): (PluginPin & { commit: string }) | undefined {
  if (listing?.tier !== "official" || !listing.repo || !isOfficialPluginRepo(listing.repo)) return undefined;
  const { ref, commit } = listing;
  if (isFullPluginCommit(commit)) return { commit, ...(ref ? { ref } : {}) };
  if (ref != null || commit != null) return undefined;
  const bundled = EXTRACTED_PLUGIN_COMMITS[listing.repo.toLowerCase()];
  return bundled ? { commit: bundled } : undefined;
}
