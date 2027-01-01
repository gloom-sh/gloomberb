/**
 * The plugins the hosted web app compiles into its own build. The web app never
 * installs a plugin ("Where plugins run" in PLUGINS.md explains why), so
 * anything web-capable ships this way, with no install step.
 *
 * Each entry is the name of a devDependency pinned to a full commit in
 * package.json. To update one, change its SHA and run `bun install --ignore-scripts`,
 * then `bun run web:proxy-hosts` if its manifest's hosts changed.
 *
 * A plugin listed here must declare `"web"` in `targets`; the build fails
 * rather than shipping a pane that cannot reach its data. The rest of the
 * catalog stays installable on the desktop and in the terminal as before.
 */
export const WEB_BUNDLED_PLUGIN_PACKAGES = [
  "gloom-alt-data",
  "gloom-backtest",
  "gloom-bio",
  "gloom-buildout",
  "gloom-fear-greed-crypto",
  "gloom-gov",
  "gloom-growthepie",
  "gloom-hackernews",
  "gloom-map",
  "gloom-polls",
  "gloom-power",
  "gloom-prediction-markets",
  "gloom-reverse-dcf",
  "gloom-tradingview",
] as const;

/**
 * The repository each package above is installed from (`github:gloom-sh/<package>#<commit>`
 * in package.json). Published in `plugin-manifest.json`, so the plugin directory
 * can say which installable plugins the web app really carries: a plugin that
 * declares `"web"` but is not compiled in here does not run in the browser.
 */
export const WEB_BUNDLED_PLUGIN_REPOS: readonly string[] = WEB_BUNDLED_PLUGIN_PACKAGES.map((name) => `gloom-sh/${name}`);

/** One compiled plugin, as the build hands it to the browser. */
export interface WebBundledPluginDescriptor {
  id: string;
  name: string;
  version: string;
  panes: readonly string[];
  /** Origin-relative URL of the compiled ES module. */
  url: string;
}
