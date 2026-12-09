import { existsSync } from "fs";
import { basename, join, relative } from "path";

import { bundleExternalPlugin } from "../src/plugins/bundle";
import { WEB_BUNDLED_PLUGIN_PACKAGES } from "../src/plugins/web-bundled";
import { isRecord } from "../src/utils/guards";

/**
 * Compiles the plugins that ship inside the hosted web app.
 *
 * Each one is a devDependency installed from its own repository, so it is
 * compiled the same way the desktop compiles a plugin from disk: `gloomberb/*`
 * and `react` are rewritten to read the host's instances at runtime, and
 * everything else the plugin owns is bundled in (see `plugins/bundle.ts`).
 *
 * Build-time metadata comes from gloom.json and package.json. The plugin
 * module only runs in the renderer that loads the bundle.
 */

interface WebPluginMetadata {
  id: string;
  name: string;
  version: string;
  hosts: string[];
  panes: string[];
}

export interface CompiledWebPlugin {
  plugin: WebPluginMetadata;
  /** Emitted module, relative to the directory it was compiled into. */
  file: string;
}

function pluginPackageDir(packageName: string): string {
  const dir = join(process.cwd(), "node_modules", packageName);
  if (!existsSync(join(dir, "package.json"))) {
    throw new Error(
      `${packageName} is not installed. It is a devDependency of the web build; run "bun install".`,
    );
  }
  return dir;
}

async function readWebPluginMetadata(dir: string, packageName: string, requireWeb: boolean): Promise<WebPluginMetadata> {
  let manifest: unknown;
  let pkg: unknown;
  try {
    const manifestFile = Bun.file(join(dir, "gloom.json"));
    [manifest, pkg] = await Promise.all([
      requireWeb || await manifestFile.exists() ? manifestFile.json() : {},
      Bun.file(join(dir, "package.json")).json(),
    ]);
  } catch (error) {
    throw new Error(`${packageName} could not read gloom.json or package.json: ${error}`);
  }
  if (!isRecord(manifest) || !isRecord(pkg)) throw new Error(`${packageName} has invalid plugin metadata.`);
  const { targets } = manifest;
  const id = manifest.id ?? (!requireWeb ? pkg.name : undefined);
  const name = manifest.name ?? (!requireWeb ? pkg.name : undefined);
  const version = manifest.version ?? pkg.version;
  const hosts = manifest.hosts ?? [];
  const panes = (isRecord(manifest.contributes) ? manifest.contributes.panes : undefined) ?? [];
  if (typeof id !== "string" || !id.trim() || typeof name !== "string" || !name.trim()
    || typeof version !== "string" || !version.trim()
    || !Array.isArray(hosts) || !hosts.every((host) => typeof host === "string" && host.trim())) {
    throw new Error(`${packageName} must declare a plugin id, name, version and valid hosts.`);
  }
  if (requireWeb && (!Array.isArray(targets) || !targets.includes("web"))) {
    throw new Error(
      `${packageName} does not declare the "web" target, so it cannot ship in the web build. `
        + "Remove it from WEB_BUNDLED_PLUGIN_PACKAGES.",
    );
  }
  if (!Array.isArray(panes) || !panes.every((pane) => typeof pane === "string" && pane.trim())) {
    throw new Error(`${packageName} must list pane IDs in contributes.panes.`);
  }
  return { id, name, version, hosts, panes };
}

export function readWebBundledPluginMetadata() {
  return Promise.all(WEB_BUNDLED_PLUGIN_PACKAGES.map((name) => readWebPluginMetadata(pluginPackageDir(name), name, true)));
}

/**
 * Compiles every web-bundled plugin into `outDir`, one directory per package.
 *
 * The per-package directory keeps the entry name the plugin chose, so nothing
 * here has to guess whether it compiled `index.tsx` or something else.
 * `minify: false` keeps the components' names for the UI audit.
 */
export async function compileWebBundledPlugins(outDir: string, { minify = true }: { minify?: boolean } = {}): Promise<CompiledWebPlugin[]> {
  const compiled: CompiledWebPlugin[] = [];
  for (const packageName of WEB_BUNDLED_PLUGIN_PACKAGES) {
    compiled.push(await compileOne(pluginPackageDir(packageName), outDir, packageName, minify, true));
  }
  return compiled;
}

/**
 * Compiles plugins checked out elsewhere (the registry's, for the UI audit) the
 * same way, without holding them to the web target: the audit draws every
 * plugin's panes, and one that cannot run in a browser shows that. One that
 * does not compile is left out with a warning.
 */
export async function compileExtraWebPlugins(outDir: string, dirs: readonly string[], { minify = true }: { minify?: boolean } = {}): Promise<CompiledWebPlugin[]> {
  const compiled: CompiledWebPlugin[] = [];
  for (const dir of dirs) {
    try {
      compiled.push(await compileOne(dir, outDir, basename(dir), minify, false));
    } catch (error) {
      console.warn(`Left out ${basename(dir)}: ${error instanceof Error ? error.message.split("\n")[0] : error}`);
    }
  }
  return compiled;
}

async function compileOne(dir: string, outDir: string, packageName: string, minify: boolean, requireWeb: boolean): Promise<CompiledWebPlugin> {
  const plugin = await readWebPluginMetadata(dir, packageName, requireWeb);
  const result = await bundleExternalPlugin(dir, join(outDir, packageName), {
    minify,
    lazyChunks: true,
    define: { "process.env.NODE_ENV": '"production"' },
  });
  return {
    plugin,
    file: relative(outDir, result.outputPath).replaceAll("\\", "/"),
  };
}
