import { pluginDirectoryNames } from "./plugin-names";

/** Plugins that moved out into their own repositories and are built into Gloomberb again, under the same id. */
const ABSORBED_PLUGINS = [
  { id: "market-heatmap", name: "Market Heatmap", repo: "gloom-sh/gloom-market-heatmap", directory: "gloom-market-heatmap" },
  { id: "market-halts", name: "Market Halts", repo: "gloom-sh/gloom-market-halts", directory: "gloom-market-halts" },
  { id: "fear-greed", name: "Fear & Greed", repo: "gloom-sh/gloom-fear-greed", directory: "gloom-fear-greed" },
  { id: "ipo-calendar", name: "IPO Calendar", repo: "gloom-sh/gloom-ipo-calendar", directory: "gloom-ipo-calendar" },
] as const;

export type AbsorbedPlugin = (typeof ABSORBED_PLUGINS)[number];

/** The built-in a plugin folder or gloom.json id belongs to now, or null. */
export function findAbsorbedPlugin(checkout: { directory?: string | null; id?: string | null }): AbsorbedPlugin | null {
  const directory = checkout.directory?.toLowerCase();
  return ABSORBED_PLUGINS.find((plugin) => (
    plugin.id === checkout.id
    || (!!directory && pluginDirectoryNames(plugin.directory).includes(directory))
  )) ?? null;
}
