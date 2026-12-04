import { mkdir } from "fs/promises";
import { basename, join } from "path";

import { explainPluginLoadError } from "./compat";
import { hostPublicModules } from "./host-link";
import { resolvePluginBrowserEntry, resolvePluginEntry } from "./loader";
import { siblingImportsBundlerPlugin } from "./peer-imports";
import { PLUGIN_HOST_GLOBAL, SHARED_SPECIFIERS, importPluginHostModule } from "./host-modules";
import {
  PLUGIN_PROCESS_IDENTIFIER,
  pluginProcessDeclaration,
  pluginProcessModuleSource,
} from "./plugin-process";
import { buildLazyChunks, lazyChunkPlugin } from "../renderers/dom/build-assets";

/**
 * Compiles an external plugin for a renderer that cannot read the filesystem.
 *
 * The terminal renderer runs in Bun and can `import()` a plugin directly from
 * the plugins folder. The desktop view and the hosted browser app cannot:
 * they are browser contexts running a sealed bundle, so plugin source has to be
 * compiled to an ES module they can fetch.
 *
 * The hard part is not compiling, it is *sharing*. A plugin bundle that carries
 * its own React would give the process a second React instance and throw on the
 * first hook, and it has no way to reach the host's `gloomberb/*` modules at
 * all. So those specifiers are not bundled — they are rewritten to read from a
 * registry the host publishes on `globalThis` before it loads any plugin. One
 * instance of every shared module, exactly as on the terminal side where the
 * host is symlinked in.
 */

/**
 * Source for a module that re-exports one shared specifier from the host
 * registry. Named exports have to be listed statically — `export *` cannot
 * forward from a runtime object — so the caller passes the names it found by
 * importing the real module.
 */
export function buildSharedModuleSource(specifier: string, exportNames: readonly string[]): string {
  const lines = [
    `const mod = globalThis[${JSON.stringify(PLUGIN_HOST_GLOBAL)}]?.[${JSON.stringify(specifier)}];`,
    `if (!mod) throw new Error(${JSON.stringify(`Gloom host module "${specifier}" is unavailable. The plugin host was not installed before this plugin loaded.`)});`,
    "export default mod;",
  ];
  for (const name of exportNames) {
    if (name === "default") continue;
    // Copied once, when the plugin loads. Shared modules keep anything that
    // changes (the theme behind `colors`, the locale) behind a stable object or
    // function, so the copy stays current.
    lines.push(`export const ${name} = mod[${JSON.stringify(name)}];`);
  }
  return lines.join("\n");
}

/**
 * Resolves a `gloomberb/*` specifier that is not shared to the host's own file.
 *
 * Those get bundled into the plugin, which is the intent: anything holding host
 * state is in `SHARED_SPECIFIERS`, so a second copy of the rest costs nothing.
 * Finding them is the problem. A plugin installed in the plugins folder
 * has a symlinked `node_modules/gloomberb` (see host-link.ts), but one compiled
 * straight out of this repo's `node_modules` has none, and linking it there
 * would point a nested `node_modules` back at the repo root. Reading the host's
 * own export map resolves both without writing anything to disk.
 */
function hostModulePath(specifier: string): string | null {
  return hostPublicModules().get(specifier) ?? null;
}

/**
 * A plugin that did not compile. The message says which host export is
 * missing when that is the reason; `causes` keeps Bun's own messages for a
 * caller that classifies them, such as the registry check.
 */
export class PluginBundleError extends Error {
  constructor(readonly causes: readonly string[]) {
    super(causes.map((cause) => explainPluginLoadError(cause)).join("\n"));
    this.name = "PluginBundleError";
  }
}

export interface BundlePluginResult {
  /** Absolute path of the emitted ES module. */
  outputPath: string;
  /** Shared specifiers this plugin actually imported. */
  shared: string[];
  warnings: string[];
}

/**
 * Bun plugin that redirects the shared specifiers to generated modules.
 *
 * `exportNamesFor` is injected so this stays testable and so the caller decides
 * how names are discovered — the bundler runs in Bun and can simply import the
 * real module, but a test should not have to.
 */
function createSharedModuleResolver(
  exportNamesFor: (specifier: string) => Promise<readonly string[]>,
  onShared?: (specifier: string) => void,
  options: { providesProcess?: boolean } = {},
): import("bun").BunPlugin {
  const namespace = "gloom-host";
  const shared = new Set<string>(SHARED_SPECIFIERS);

  // Only the specifiers this plugin handles. A catch-all filter hands every
  // import in the plugin's dependencies through the hook, and Bun then drops
  // namespace imports it should have kept (zod's `util` inside the MCP SDK
  // evaluated as `util3 is not defined`).
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const filter = new RegExp(`^(?:${[...shared].map(escape).join("|")}|gloomberb(?:/.*)?)$`);

  return {
    name: "gloomberb-host-modules",
    setup(build) {
      build.onResolve({ filter }, (args) => {
        if (shared.has(args.path)) {
          onShared?.(args.path);
          return { path: args.path, namespace };
        }
        if (!args.path.startsWith("gloomberb/") && args.path !== "gloomberb") return undefined;
        const hostPath = hostModulePath(args.path);
        return hostPath ? { path: hostPath } : undefined;
      });

      build.onLoad({ filter: /.*/, namespace }, async (args) => ({
        contents: buildSharedModuleSource(args.path, await exportNamesFor(args.path)),
        loader: "js",
      }));

      if (!options.providesProcess) return;
      // `import process from "node:process"` reads the same shim as the bare
      // global. Bun's own browser stand-in has no default export, so without
      // this such a plugin did not compile for the desktop at all.
      build.onResolve({ filter: /^(?:node:)?process$/ }, () => ({
        path: "process",
        namespace: "gloom-process",
      }));
      build.onLoad({ filter: /.*/, namespace: "gloom-process" }, () => ({
        contents: pluginProcessModuleSource(),
        loader: "js",
      }));
    },
  };
}

export async function hostExportNames(specifier: string): Promise<readonly string[]> {
  const mod = await importPluginHostModule(specifier);
  return Object.keys(mod).sort();
}

/**
 * Bundles one plugin directory to `outDir`, returning the emitted module path.
 * Throws on a compile error so the caller can surface it against the plugin
 * rather than failing the whole renderer.
 */
export async function bundleExternalPlugin(
  pluginDir: string,
  outDir: string,
  options: {
    exportNamesFor?: (specifier: string) => Promise<readonly string[]>;
    /**
     * Production output. The desktop compiles on every launch and reads the
     * result straight from memory, so it stays unminified; the hosted web app
     * compiles once and serves it over the network, where size is what counts.
     */
    minify?: boolean;
    define?: Record<string, string>;
    /**
     * Named in the errors the browser's `process` stand-in throws. Defaults to
     * the plugin's folder name.
     */
    pluginName?: string;
    /**
     * `bun` compiles the native entry the terminal imports instead. Only the
     * registry check uses it, to cover the native half of a plugin that has
     * a separate browser entry.
     */
    target?: "browser" | "bun";
    /**
     * Emit `*.chunk.ts` dynamic imports as separate chunk files next to the
     * bundle instead of inlining them. Used by the hosted web build so large
     * map data stays lazy-loaded over HTTP.
     */
    lazyChunks?: boolean;
  } = {},
): Promise<BundlePluginResult> {
  // The browser entry when the plugin ships one, so a plugin with a native
  // half can still present its UI and metadata in the view.
  const entry = options.target === "bun"
    ? await resolvePluginEntry(pluginDir)
    : await resolvePluginBrowserEntry(pluginDir);
  if (!entry) throw new Error(`No plugin entry file in ${pluginDir}`);

  await mkdir(outDir, { recursive: true });

  // The browser has no `process`, which the terminal gives every plugin. Each
  // bundle gets its own stand-in (see plugin-process.ts); a bundle compiled
  // for Bun runs where the real one exists.
  const providesProcess = (options.target ?? "browser") === "browser";
  const pluginName = options.pluginName ?? basename(pluginDir);

  const shared = new Set<string>();
  const chunks = options.lazyChunks ? new Map<string, string>() : null;
  // A sibling plugin it imports is compiled from the sibling's folder, as
  // the loader imports it, not through the plugin's link (peer-imports.ts).
  const siblings = siblingImportsBundlerPlugin(pluginDir);
  const result = await Bun.build({
    entrypoints: [entry],
    outdir: outDir,
    target: options.target ?? "browser",
    format: "esm",
    splitting: false,
    minify: options.minify === true,
    sourcemap: "none",
    // Bun throws a bare "Bundle failed" by default, with the reason tucked in
    // `errors`. Returning it lets the check below report what actually broke,
    // such as an import this host version does not export.
    throw: false,
    // The more specific `process.env.NODE_ENV` a caller defines still wins,
    // so dead branches keyed on it stay dropped.
    define: {
      ...(providesProcess ? { process: PLUGIN_PROCESS_IDENTIFIER } : {}),
      ...options.define,
    },
    plugins: [
      createSharedModuleResolver(
        options.exportNamesFor ?? hostExportNames,
        (specifier) => shared.add(specifier),
        { providesProcess },
      ),
      ...(chunks ? [lazyChunkPlugin(outDir, outDir, chunks, pluginDir)] : []),
      ...(siblings ? [siblings] : []),
    ],
  });

  if (!result.success) throw new PluginBundleError(result.logs.map((log) => log.message));

  const output = result.outputs.find((entryOutput) => entryOutput.kind === "entry-point");
  if (!output) throw new Error(`Bundling ${pluginDir} produced no entry point`);

  if (chunks?.size) {
    await buildLazyChunks(outDir, chunks, `Failed to bundle lazy chunks for ${pluginName}`, {
      minify: options.minify === true,
      sourceRoot: pluginDir,
    });
  }

  // Only a bundle that reads `process` carries the stand-in, so the rest of
  // the plugins the web app serves stay as small as they were.
  if (providesProcess) {
    const code = await Bun.file(output.path).text();
    if (code.includes(PLUGIN_PROCESS_IDENTIFIER)) {
      await Bun.write(output.path, pluginProcessDeclaration(pluginName) + code);
    }
  }

  return {
    outputPath: output.path,
    shared: [...shared].sort(),
    warnings: result.logs.filter((log) => log.level === "warning").map((log) => log.message),
  };
}

export function pluginBundleCacheDir(baseDir: string): string {
  return join(baseDir, "bundles");
}
