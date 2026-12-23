/** Plugin repositories are renaming from `gloomberb-` to `gloom-`, one at a time, as the product name moves. */
const PLUGIN_NAME_PREFIXES = ["gloom-", "gloomberb-"] as const;

/** A plugin package name is one folder name: a prefix, then letters, digits, dots, dashes and underscores. */
const PLUGIN_PACKAGE_NAME = /^(?:gloom|gloomberb)-[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** True for a name that belongs to a plugin package under either product name. */
export function isPluginPackageName(name: string): boolean {
  return PLUGIN_PACKAGE_NAME.test(name);
}

/** `owner/name` under its current name: a checkout made before one of our repositories was renamed still has the old address. */
export function currentPluginRepo(repo: string): string {
  return repo.replace(/^(gloom-sh)\/gloomberb-/i, "$1/gloom-");
}

/** The directory names a plugin could be installed under, the given name first. */
export function pluginDirectoryNames(name: string): string[] {
  for (const prefix of PLUGIN_NAME_PREFIXES) {
    if (!name.startsWith(prefix)) continue;
    if (!isPluginPackageName(name)) return [];
    const other = PLUGIN_NAME_PREFIXES.find((candidate) => candidate !== prefix);
    return [name, `${other}${name.slice(prefix.length)}`];
  }
  return [name];
}
