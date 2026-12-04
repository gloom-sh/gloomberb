import { PLUGIN_HOST_RESOLVER_IMPORTERS } from "./host-modules";
import { jsxDevFromJsx } from "../react/jsx-dev-fallback";

/**
 * Serves `gloomberb/*` and `react` to external plugins from inside the process when there is no
 * Gloomberb package on disk to symlink.
 */

const RESOLVER_NAME = "gloomberb-plugin-host";
const JSX_DEV_RUNTIME = "react/jsx-dev-runtime";
const JSX_RUNTIME = "react/jsx-runtime";

let installed = false;

type JsxFactory = Parameters<typeof jsxDevFromJsx>[0];

/**
 * A packaged host is built with `--production`, so its React is the production build, whose
 * `react/jsx-dev-runtime` exports `jsxDEV` as undefined.
 */
async function jsxDevRuntimeExports(): Promise<Record<string, unknown>> {
  const dev = { ...(await PLUGIN_HOST_RESOLVER_IMPORTERS[JSX_DEV_RUNTIME]!()) } as Record<string, unknown>;
  if (typeof dev.jsxDEV === "function") return dev;
  const prod = (await PLUGIN_HOST_RESOLVER_IMPORTERS[JSX_RUNTIME]!()) as { jsx: JsxFactory };
  return { ...dev, jsxDEV: jsxDevFromJsx(prod.jsx) };
}

/** True when this process can register runtime resolvers. */
function hasBunRuntimePlugins(): boolean {
  return typeof Bun !== "undefined" && typeof Bun.plugin === "function";
}

/** Registers the resolver. */
export function installPluginHostResolver(): boolean {
  if (installed) return true;
  if (!hasBunRuntimePlugins()) return false;

  const resolving = new Set<string>();

  Bun.plugin({
    name: RESOLVER_NAME,
    setup(build) {
      for (const [specifier, importer] of Object.entries(PLUGIN_HOST_RESOLVER_IMPORTERS)) {
        build.module(specifier, async () => {
          // A host that still resolves this name from the filesystem would
          // re-enter here and hang; fail loudly instead.
          if (resolving.has(specifier)) {
            throw new Error(`The plugin host resolver was asked for "${specifier}" while loading it.`);
          }
          resolving.add(specifier);
          try {
            // Spread the namespace: `loader: "object"` reads own enumerable properties, and a module namespace's live bindings are exactly that.
            const exports = specifier === JSX_DEV_RUNTIME
              ? await jsxDevRuntimeExports()
              : { ...(await importer()) };
            return { exports, loader: "object" };
          } finally {
            resolving.delete(specifier);
          }
        });
      }
    },
  });

  installed = true;
  return true;
}

/**
 * Whether the resolver is serving host modules in this process.
 * @knipignore Imported by the script host-resolver.test.ts compiles and runs.
 */
export function isPluginHostResolverInstalled(): boolean {
  return installed;
}
