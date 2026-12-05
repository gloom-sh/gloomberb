import { EXTRACTED_PLUGIN_COMMITS } from "./extracted-plugin-catalog";
import type { RegistryPlugin } from "./marketplace/model";
import type { PluginPin } from "./marketplace/store";

export function isOfficialPluginRepo(repo: string | null | undefined): boolean {
  return typeof repo === "string" && repo.split("/")[0]?.toLowerCase() === "gloom-sh";
}

export function isFullPluginCommit(commit: unknown): commit is string {
  return typeof commit === "string" && /^[0-9a-f]{40}$/i.test(commit);
}

/** Official rows and conflicts, keyed by repository, not by the plugin's self-declared id. */
export function classifyOfficialRegistryRows(plugins: readonly RegistryPlugin[]) {
  const rows = new Map<string, RegistryPlugin>();
  const conflictingRepos = new Set<string>();
  const commitKey = (commit: unknown) => isFullPluginCommit(commit) ? commit.toLowerCase() : commit;
  const refKey = ({ ref, commit }: RegistryPlugin) => isFullPluginCommit(commit) ? (ref || null) : (ref ?? null);
  for (const plugin of plugins) {
    if (plugin.tier !== "official" || typeof plugin.repo !== "string" || !isOfficialPluginRepo(plugin.repo)) continue;
    const repo = plugin.repo.toLowerCase();
    if (conflictingRepos.has(repo)) continue;
    const previous = rows.get(repo);
    if (previous && (
      commitKey(previous.commit) !== commitKey(plugin.commit)
      || refKey(previous) !== refKey(plugin)
      || (previous.minGloomberb ?? null) !== (plugin.minGloomberb ?? null)
    )) {
      rows.delete(repo);
      conflictingRepos.add(repo);
    } else if (!previous) {
      rows.set(repo, plugin);
    }
  }
  return { rows, conflictingRepos };
}

export function reviewedPluginPin(listing: Pick<RegistryPlugin, "tier" | "repo" | "ref" | "commit"> | undefined): (PluginPin & { commit: string }) | undefined {
  if (listing?.tier !== "official" || !listing.repo || !isOfficialPluginRepo(listing.repo)) return undefined;
  const { ref, commit } = listing;
  if (isFullPluginCommit(commit)) return { commit, ...(ref ? { ref } : {}) };
  if (ref != null || commit != null) return undefined;
  const bundled = EXTRACTED_PLUGIN_COMMITS[listing.repo.toLowerCase()];
  return bundled ? { commit: bundled } : undefined;
}
