/** The host modules external plugins may import, and how the host serves them. */

export const PLUGIN_HOST_GLOBAL = "__GLOOM_PLUGIN_HOST__";

type HostModuleImporter = () => Promise<object>;

interface HostModule {
  load: HostModuleImporter;
  /**
   * Served to plugins running in the host's own Bun process, but never to a
   * browser renderer, so a renderer bundle that imports it fails to compile.
   */
  native?: true;
}

/** A CommonJS package's exports as an ES module's: each property of its `module.exports` a named export, beside `default`. */
async function importCommonJs(load: HostModuleImporter): Promise<object> {
  const namespace = (await load()) as Record<string, unknown>;
  const moduleExports = namespace.default;
  if (moduleExports === null || typeof moduleExports !== "object") return namespace;
  return { ...moduleExports, ...namespace };
}

/** Every specifier a plugin may import that must resolve to the host's copy. */
const HOST_MODULES: Readonly<Record<string, HostModule>> = {
  "react": { load: () => importCommonJs(() => import("react")) },
  "react/jsx-runtime": { load: () => importCommonJs(() => import("react/jsx-runtime")) },
  "react/jsx-dev-runtime": { load: () => importCommonJs(() => import("react/jsx-dev-runtime")) },
  "gloomberb/types/plugin": { load: () => import("../types/plugin") },
  "gloomberb/types/persistence": { load: () => import("../types/persistence") },
  // Type modules also export runtime values (`TICKER_RESEARCH_PANE_ID`, `resolvePaneInstance`, `DEFAULT_COLUMNS`) that plugins reach for.
  "gloomberb/types/broker": { load: () => import("../types/broker") },
  "gloomberb/types/config": { load: () => import("../types/config") },
  "gloomberb/types/data-provider": { load: () => import("../types/data-provider") },
  "gloomberb/types/financials": { load: () => import("../types/financials") },
  "gloomberb/types/instrument": { load: () => import("../types/instrument") },
  "gloomberb/types/ticker": { load: () => import("../types/ticker") },
  "gloomberb/types/trading": { load: () => import("../types/trading") },
  "gloomberb/ui": { load: () => import("../ui") },
  "gloomberb/components": { load: () => import("../components") },
  "gloomberb/theme": { load: () => import("../theme/colors") },
  "gloomberb/capabilities": { load: () => import("../capabilities") },
  "gloomberb/utils": { load: () => import("../public/utils") },
  "gloomberb/react": { load: () => import("../public/react") },
  // Modules below hold state or reach the host's services, so a bundled copy is worse than a missing one.
  "gloomberb/broker": { load: () => import("../public/broker") },
  "gloomberb/cloud": { load: () => import("../public/cloud") },
  "gloomberb/fundamentals": { load: () => import("../public/fundamentals") },
  "gloomberb/map": { load: () => import("../public/map") },
  "gloomberb/dialog": { load: () => import("../ui/dialog") },
  "gloomberb/market-data": { load: () => import("../public/market-data") },
  "gloomberb/time-series": { load: () => import("../public/time-series") },
  // Layout placement reads and rewrites the app's own layout rules.
  "gloomberb/layout": { load: () => import("../public/layout") },
  // Quote subscriptions live in host state; a bundled copy would open its own
  // feed and never see the host's updates.
  "gloomberb/quotes": { load: () => import("../public/quotes") },
  // The ticker repository and the event bus behind it belong to the running
  // app: a plugin writing into its own copy would save tickers nothing else
  // can see.
  "gloomberb/tickers": { load: () => import("../public/tickers") },
  // The selected language is host state, and a bundled copy of the tables
  // would answer in English no matter what the user picked.
  "gloomberb/i18n": { load: () => import("../public/i18n") },
  // Reads the data directory, so only the Bun process serves it.
  "gloomberb/remote": { load: () => import("../public/remote"), native: true },
};

/** The specifiers a compiled plugin reads from the host registry instead of bundling. */
export const SHARED_SPECIFIERS: readonly string[] = Object.keys(HOST_MODULES)
  .filter((specifier) => !HOST_MODULES[specifier]!.native);

/** Every specifier the Bun process can hand a plugin directly, shared and native alike. */
export const PLUGIN_HOST_RESOLVER_IMPORTERS: Readonly<Record<string, HostModuleImporter>> = Object.fromEntries(
  Object.entries(HOST_MODULES).map(([specifier, hostModule]) => [specifier, hostModule.load]),
);

/** Import one shared host module without depending on bare Gloomberb package resolution. */
export async function importPluginHostModule(specifier: string): Promise<object> {
  const hostModule = HOST_MODULES[specifier];
  if (!hostModule || hostModule.native) throw new Error(`Unknown plugin host module: ${specifier}`);
  return hostModule.load();
}

/**
 * Import the complete registry from the same table the bundler uses.
 * @knipignore Also imported by the script host-modules.test.ts compiles and runs.
 */
export async function importAllPluginHostModules(): Promise<Readonly<Record<string, object>>> {
  const entries = await Promise.all(
    SHARED_SPECIFIERS.map(async (specifier) => [specifier, await importPluginHostModule(specifier)] as const),
  );
  return Object.fromEntries(entries);
}

/**
 * Publishes the host's shared modules for compiled plugin bundles to read.
 *
 * Browser-context renderers load plugins as separate ES modules, so the bundler
 * rewrites their `react` and `gloomberb/*` imports to read from this registry
 * (see `bundle.ts`). This must run before any plugin bundle is imported, and
 * the modules here must be the same instances the app itself uses. Importing
 * them normally is what guarantees that.
 */
export async function installPluginHostModules(): Promise<void> {
  const globals = globalThis as Record<string, unknown>;
  if (globals[PLUGIN_HOST_GLOBAL]) return;

  const registry = await importAllPluginHostModules();

  for (const specifier of SHARED_SPECIFIERS) {
    if (!registry[specifier]) throw new Error(`Plugin host registry is missing "${specifier}"`);
  }

  globals[PLUGIN_HOST_GLOBAL] = registry;
}
