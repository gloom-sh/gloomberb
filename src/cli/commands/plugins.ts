import { basename, join, resolve, sep } from "path";
import { existsSync, lstatSync, readFileSync, statSync } from "fs";
import {
  DEPRECATED_HOST_EXPORTS,
  REMOVED_HOST_EXPORTS,
  checkPluginCompatibility,
  explainPluginLoadError,
  findHostImports,
  pluginSourceFiles,
  readPluginManifest,
  type HostExportTable,
} from "../../plugins/compat";
import type { AbsorbedPlugin } from "../../plugins/absorbed";
import {
  findAbsorbedCheckout,
  getPluginsDir,
  readPluginCommit,
  resolvePluginBrowserEntry,
  resolvePluginEntry,
} from "../../plugins/loader";
import { linkHostPackages } from "../../plugins/host-link";
import {
  installedPluginDirectories,
  installedPluginDirectoriesNamed,
  installedPluginId,
  loadRegistryListings,
  readPluginRemote,
  readPluginRemoteHeads,
  updatePlugin,
  type RegistryListing,
} from "../../plugins/installer";
import { isReservedBuiltinPluginId } from "../../plugins/ownership";
import { isOfficialPluginRepo } from "../../plugins/reviewed-pins";
import { pluginFromModule, pluginSupportsTarget } from "../../plugins/plugin-export";
import { removeFolder } from "../../utils/remove-folder";
import { formatVersion, requiredGloomberb } from "../../utils/semver";
import { ALL_PLUGIN_TARGETS, type GloomPlugin, type PluginTarget } from "../../types/plugin";
import {
  cliStyles,
  renderStats,
  renderTable,
} from "../../utils/cli-output";
import type { CliCommandContext } from "../../types/plugin";
import { fail } from "../errors";
import { windowTextRows } from "../row-window";
import { VERSION } from "../../version";
import { errorMessage } from "../../utils/errors";

/** The `plugins`, `update` and `plugin doctor` commands. */

const PLUGINS_DIR = getPluginsDir();

/** For a leftover checkout of a plugin that is built in now. */
function absorbedNotice(absorbed: AbsorbedPlugin, directory: string | null): string {
  const built = `${absorbed.name} is built into Gloom now`;
  return directory ? `${built}; remove this copy with "gloom remove ${directory}".` : `${built}.`;
}

/**
 * The folder of the installed plugin a command names, by its id or by its
 * folder, a linked plugin's included; fails when none, or more than one,
 * answers to it.
 */
export function installedPluginArg(name: string): string {
  const matches = installedPluginDirectoriesNamed(name);
  if (matches.length > 1) fail(`"${name}" is the id of ${matches.length} installed plugins: ${matches.sort().join(", ")}.`, "Name one by its folder.");
  if (matches.length === 0) fail(`Plugin "${name}" was not found.`, PLUGINS_DIR);
  return matches[0]!;
}

function resolvePluginCheckout(nameOrPath: string): string {
  if (!nameOrPath.startsWith(".") && !nameOrPath.includes("/") && !nameOrPath.includes(sep)) {
    return join(PLUGINS_DIR, installedPluginArg(nameOrPath));
  }
  const path = resolve(nameOrPath);
  if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) fail(`No plugin directory at "${path}".`);
  return path;
}

export function readPluginInfo(nameOrPath: string) {
  const path = resolvePluginCheckout(nameOrPath);
  const directory = basename(path);
  const { id, name, ...metadata } = readPluginManifest(path);
  return { id: id ?? directory, name: name ?? directory, ...metadata, directory, path };
}

export async function updatePlugins(name?: string) {
  const dirs = name ? [installedPluginArg(name)] : installedPluginDirectories();

  if (dirs.length === 0) {
    console.log(cliStyles.muted("No plugins installed."));
    return;
  }

  const listings = await loadRegistryListings();
  for (const dir of dirs) {
    const targetDir = join(PLUGINS_DIR, dir);
    const absorbed = findAbsorbedCheckout(targetDir);
    if (absorbed) {
      console.log(cliStyles.muted(`Skipping ${dir} (${absorbed.name} is built into Gloom now)`));
      continue;
    }
    if (lstatSync(targetDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
      console.log(cliStyles.muted(`Skipping ${dir} (linked to a local checkout)`));
      continue;
    }
    if (!existsSync(join(targetDir, ".git"))) {
      console.log(cliStyles.warning(`Skipping ${dir} (not a git repo)`));
      continue;
    }
    const remote = readPluginRemote(targetDir);
    const listing = remote && !isOfficialPluginRepo(remote) ? listings.get(remote.toLowerCase()) : undefined;
    const required = requiredGloomberb(listing?.minGloomberb);
    if (required) {
      console.log(cliStyles.warning(`Skipping ${dir} (needs Gloom ${required}, this is ${VERSION})`));
      continue;
    }
    try {
      await updatePlugin(dir, { pin: listing?.pin ?? undefined });
    } catch (error) {
      console.error(cliStyles.danger(`Failed to update ${dir}: ${errorMessage(error)}`));
    }
  }
}

type PluginCheckStatus = "ok" | "warn" | "fail";

interface PluginCheck {
  id: string;
  status: PluginCheckStatus;
  message: string;
}

export interface PluginDoctorReport {
  directory: string;
  path: string;
  id: string | null;
  name: string | null;
  version: string | null;
  linked: boolean;
  commit: string | null;
  checks: PluginCheck[];
  /** Worst status across the checks. */
  status: PluginCheckStatus;
}

const HOST_LITERAL_PATTERN = /https?:\/\/([a-z0-9][a-z0-9.-]*\.[a-z]{2,})/gi;

const IGNORED_HOST_PATTERN = /(^|\.)(example\.(com|org|net)|localhost|github\.com|gloom\.sh)$/i;

function hostCovered(host: string, declared: readonly string[]): boolean {
  return declared.some((entry) => host === entry || host.endsWith(`.${entry}`));
}

/**
 * The `hosts` rows of `plugin doctor`. A plugin declares its hosts twice: in
 * its export, which is what the web reads (the worker proxies exactly the
 * exported `hosts` of the plugins in its build, see
 * scripts/generate-web-proxy-hosts.ts), and in gloom.json, which is what the
 * plugin directory shows. Terminal and desktop reach any host, so a host
 * missing from the export works there and fails only on the web.
 *
 * Hosts are found by a regex over the source, so a page the plugin only opens
 * as a link is found too; gloom.json `linkHosts` names those.
 */
function pluginHostChecks(
  sources: readonly string[],
  exported: readonly string[],
  manifest: { hosts: readonly string[] | null; linkHosts: readonly string[] },
): Array<{ status: PluginCheckStatus; message: string }> {
  const declared = exported.map((host) => host.toLowerCase());
  const listed = manifest.hosts ?? [];
  const seen = new Set<string>();
  for (const text of sources) {
    for (const match of text.matchAll(HOST_LITERAL_PATTERN)) {
      const host = match[1]!.toLowerCase();
      if (!IGNORED_HOST_PATTERN.test(host)) seen.add(host);
    }
  }
  const known = [...declared, ...listed, ...manifest.linkHosts];
  const undeclared = [...seen].filter((host) => !hostCovered(host, known)).sort();
  const notExported = listed.filter((host) => !hostCovered(host, declared));
  const notListed = manifest.hosts ? declared.filter((host) => !hostCovered(host, listed)) : [];

  const checks: Array<{ status: PluginCheckStatus; message: string }> = [];
  if (undeclared.length > 0) {
    checks.push({ status: "warn", message: `In source but not declared: ${undeclared.join(", ")}. A host it fetches goes in hosts, in the plugin and in gloom.json; a page it only opens goes in linkHosts in gloom.json.` });
  }
  if (notExported.length > 0) {
    checks.push({ status: "warn", message: `In gloom.json but not in the plugin's hosts: ${notExported.join(", ")}. The web proxies only the hosts the plugin exports.` });
  }
  if (notListed.length > 0) {
    checks.push({ status: "warn", message: `In the plugin's hosts but not in gloom.json: ${notListed.join(", ")}. The plugin directory shows gloom.json's.` });
  }
  if (checks.length === 0) {
    checks.push({ status: "ok", message: declared.length ? declared.join(", ") : "no third-party hosts found" });
  }
  return checks;
}

/** Host imports the compat tables list, as `name from gloomberb/x (...)` lines. */
function listedHostImports<T>(
  sources: readonly string[],
  table: HostExportTable<T>,
  describeEntry: (entry: T) => string,
): string[] {
  const found = new Set<string>();
  for (const source of sources) {
    for (const { specifier, name } of findHostImports(source)) {
      const entry = table[specifier]?.[name];
      if (entry) found.add(`${name} from ${specifier} (${describeEntry(entry)})`);
    }
  }
  return [...found].sort();
}

/**
 * Everything that makes a plugin show up as `failed` or as a broken pane
 * later, checked before the author publishes: the entry resolves, the
 * Gloomberb it declares is this one or older, it imports nothing removed or
 * deprecated, the module evaluates, the export is a plugin, the id is free,
 * the targets are real, the hosts it reaches are declared, and the browser
 * build the desktop and web app need actually compiles.
 */
async function doctorPlugin(nameOrPath: string): Promise<PluginDoctorReport> {
  const candidate = resolvePluginCheckout(nameOrPath);
  const directory = basename(candidate);
  const linked = lstatSync(candidate).isSymbolicLink();
  const checks: PluginCheck[] = [];
  const report: PluginDoctorReport = {
    directory,
    path: candidate,
    id: null,
    name: null,
    version: null,
    linked,
    commit: readPluginCommit(candidate),
    checks,
    status: "ok",
  };
  const add = (id: string, status: PluginCheckStatus, message: string) => {
    checks.push({ id, status, message });
    if (status === "fail" || (status === "warn" && report.status === "ok")) report.status = status;
  };

  // Not broken, and not worth importing: the loader skips it for the built-in.
  const absorbed = findAbsorbedCheckout(candidate);
  if (absorbed) {
    const installed = candidate === join(PLUGINS_DIR, directory);
    add("built-in", "warn", `Not loaded: ${absorbedNotice(absorbed, installed ? directory : null)}`);
    return report;
  }

  const entryFile = await resolvePluginEntry(candidate);
  if (!entryFile) {
    add("entry", "fail", "No entry file: add index.ts or a package.json \"main\".");
    return report;
  }
  add("entry", "ok", basename(entryFile));

  const link = linkHostPackages(candidate);
  if (link.error) add("host-link", "fail", `Gloom runtime is not linked: ${link.error}`);
  else if (link.provider === "process") add("host-link", "ok", "served by the host process");
  else add("host-link", "ok", `linked ${link.linked.join(", ")}`);

  const incompatible = checkPluginCompatibility(candidate);
  const manifest = readPluginManifest(candidate);
  const declaredMin = manifest.minGloomberb;
  // The loader skips this check for a linked checkout, so it only warns there.
  if (incompatible) add("gloom", linked ? "warn" : "fail", incompatible.error);
  else if (declaredMin) add("gloom", "ok", `${formatVersion(declaredMin)} or newer`);
  else add("gloom", "warn", "Declares no minimum Gloom: set minGloom in gloom.json.");

  // Before the import: a removed export is exactly what makes it fail.
  const sources = pluginSourceFiles(candidate).map((file) => readFileSync(file, "utf-8"));
  const removed = listedHostImports(sources, REMOVED_HOST_EXPORTS, (entry) => `removed in ${entry.removedIn}; use ${entry.use}`);
  const deprecated = listedHostImports(sources, DEPRECATED_HOST_EXPORTS, (entry) => `deprecated in ${entry.deprecatedIn}; use ${entry.use}`);
  if (removed.length > 0) add("host-api", "fail", `Imports removed APIs: ${removed.join(", ")}`);
  if (deprecated.length > 0) add("host-api", "warn", `Imports deprecated APIs: ${deprecated.join(", ")}`);
  if (removed.length === 0 && deprecated.length === 0) add("host-api", "ok", "no removed or deprecated imports");

  let plugin: GloomPlugin | null = null;
  try {
    plugin = pluginFromModule(await import(`${entryFile}?doctor=${Date.now()}`));
    if (!plugin) {
      add("export", "fail", "Module evaluated, but the default export is not a GloomPlugin (id and name are required).");
      return report;
    }
    report.id = plugin.id;
    report.name = plugin.name;
    report.version = plugin.version ?? null;
    add("export", "ok", `${plugin.name} v${plugin.version ?? "0.0.0"}`);
  } catch (error) {
    add("export", "fail", `Import failed: ${explainPluginLoadError(errorMessage(error))}`);
    return report;
  }

  if (!plugin.version) add("version", "warn", "No version; the marketplace cannot tell when an update is available.");
  if (isReservedBuiltinPluginId(plugin.id)) add("id", "fail", `"${plugin.id}" is reserved by a built-in module.`);
  // gloom plugins and the plugin directory read gloom.json's; plugin enable takes the export's.
  else if (manifest.id && manifest.id !== plugin.id) add("id", "warn", `gloom.json says "${manifest.id}" and the plugin exports "${plugin.id}": make them the same.`);
  else add("id", "ok", plugin.id);

  const badTargets = (plugin.targets ?? []).filter((target) => !ALL_PLUGIN_TARGETS.includes(target as PluginTarget));
  if (badTargets.length > 0) add("targets", "fail", `Unknown targets: ${badTargets.join(", ")}`);
  else add("targets", "ok", plugin.targets?.length ? plugin.targets.join(", ") : "all renderers");

  if (plugin.configSchema) {
    const missingKeys = plugin.configSchema.filter((field) => !field.key || !field.label);
    if (missingKeys.length > 0) add("config-schema", "fail", "Every configSchema field needs a key and a label.");
    else add("config-schema", "ok", `${plugin.configSchema.length} setting${plugin.configSchema.length === 1 ? "" : "s"}`);
  }

  for (const check of pluginHostChecks(sources, plugin.hosts ?? [], manifest)) add("hosts", check.status, check.message);

  const rendersInBrowser = pluginSupportsTarget(plugin, "desktop") || pluginSupportsTarget(plugin, "web");
  if (rendersInBrowser) {
    const browserEntry = await resolvePluginBrowserEntry(candidate);
    try {
      const { bundleExternalPlugin } = await import("../../plugins/bundle");
      const { getPluginCacheDir } = await import("../../plugins/loader");
      const outDir = join(getPluginCacheDir(), "doctor", directory);
      const result = await bundleExternalPlugin(candidate, outDir, { define: { "process.env.NODE_ENV": "\"production\"" } });
      const size = Math.round(Bun.file(result.outputPath).size / 1024);
      add("browser-build", "ok", `${basename(browserEntry ?? entryFile)} compiles for the desktop view (${size}KB)`);
      await removeFolder(outDir);
    } catch (error) {
      const message = errorMessage(error);
      add("browser-build", "fail", `Desktop build failed: ${message.split("\n")[0]}. Ship an index.browser.ts without node:* imports, or set targets to ["cli", "tui"].`);
    }
  } else {
    add("browser-build", "ok", "skipped, terminal only");
  }

  return report;
}

export async function doctorPlugins(nameOrPath?: string): Promise<PluginDoctorReport[]> {
  if (nameOrPath) return [await doctorPlugin(nameOrPath)];
  const reports: PluginDoctorReport[] = [];
  for (const dir of installedPluginDirectories()) reports.push(await doctorPlugin(dir));
  return reports;
}

export interface InstalledPluginRow {
  /** What `plugin info|enable|disable` take; every other plugin command takes it too. */
  id: string;
  /** The folder under the plugins directory, which every plugin command also takes. */
  name: string;
  version: string;
  commit: string;
  /** Set only with --check: "up to date", the commit waiting, or "" for a linked checkout. */
  update?: string;
  description: string;
  linked: boolean;
  /**
   * Why the loader skips it without importing it: it needs a newer Gloomberb,
   * the checkout is known to break, or the plugin is built in now.
   */
  blocked?: string;
}

async function readInstalledPlugins(options: { check?: boolean }): Promise<InstalledPluginRow[]> {
  const entries = installedPluginDirectories();
  if (entries.length === 0) return [];

  const absorbed = new Map(entries.map((name) => [name, findAbsorbedCheckout(join(PLUGINS_DIR, name))]));
  const updatable = entries.filter((name) => !absorbed.get(name));
  // Off by default: this is a local listing, and asking every remote turns it
  // into a network call that can hang behind a credential prompt.
  const listings = options.check ? await loadRegistryListings() : new Map<string, RegistryListing>();
  const reviewedListings = options.check ? await loadRegistryListings({ reviewed: true }) : new Map<string, RegistryListing>();
  const remotes = new Map(updatable.map((name) => [name, options.check ? readPluginRemote(join(PLUGINS_DIR, name))?.toLowerCase() : undefined]));
  const unpinned = updatable.filter((name) => !isOfficialPluginRepo(remotes.get(name)));
  const heads = options.check && unpinned.length > 0 ? await readPluginRemoteHeads(unpinned) : {};

  return entries.map((name) => {
    const dir = join(PLUGINS_DIR, name);
    const builtIn = absorbed.get(name);
    let version = "";
    let description = "";
    const pkgPath = join(dir, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
        version = pkg.version || "";
        description = pkg.description || "";
      } catch {
        // Intentional ignore: The installed-plugin row reports the unreadable manifest.
        description = "Unreadable package.json";
      }
    }
    const linked = lstatSync(dir).isSymbolicLink();
    const commit = readPluginCommit(dir);
    const blocked = builtIn ? absorbedNotice(builtIn, name) : linked ? null : checkPluginCompatibility(dir)?.error;
    const row: InstalledPluginRow = {
      id: installedPluginId(name),
      name,
      version,
      commit: linked ? "linked" : commit ? commit.slice(0, 7) : "",
      description,
      linked,
      ...(blocked ? { blocked } : {}),
    };
    if (!options.check) return row;
    // `update` skips it, so nothing is waiting.
    if (builtIn) return { ...row, update: "" };
    const remote = remotes.get(name);
    // A registry-listed plugin moves between reviewed commits, so what its
    // branch holds today says nothing about whether an update is waiting.
    const official = isOfficialPluginRepo(remote);
    const reviewed = remote ? (official ? reviewedListings : listings).get(remote)?.pin?.commit : undefined;
    const target = official ? reviewed : reviewed ?? heads[name];
    const behind = !linked && !!target && !!commit && commit.toLowerCase() !== target.toLowerCase();
    return { ...row, update: linked ? "" : behind ? target!.slice(0, 7) : "up to date" };
  });
}

export async function listPlugins(ctx: CliCommandContext, options: { check?: boolean } = {}) {
  const plugins = await readInstalledPlugins(options);
  // The folder `gloom install` names for the repository, where it is not the id.
  const folders = plugins.some((plugin) => plugin.name !== plugin.id);
  const columns = [
    { key: "id", header: "Plugin", shrink: false },
    ...(folders ? [{ key: "folder", header: "Folder", value: (row: Record<string, unknown>) => row.name }] : []),
    { key: "version", header: "Version" },
    { key: "commit", header: "Commit" },
    ...(options.check ? [{ key: "update", header: "Update" }] : []),
    { key: "description", header: "Description" },
  ];
  ctx.printResult({ data: plugins, metadata: { directory: PLUGINS_DIR } }, {
    columns,
    text: (rows) => {
      if (rows.length === 0) {
        return cliStyles.muted("No plugins installed. Install one with gloom install <user/repo>.");
      }
      const shown = windowTextRows(rows, ctx.cliOptions);
      return [
        renderTable(
          columns.map(({ header, shrink }) => ({ header, shrink })),
          shown.rows.map((row) => columns.map(({ key }) => {
            if (key === "folder") return row.name === row.id ? "" : cliStyles.muted(row.name);
            const value = String(row[key as keyof InstalledPluginRow] ?? "");
            return key === "update" && value && value !== "up to date" ? cliStyles.warning(value) : value;
          })),
        ),
        ...shown.note ? [cliStyles.muted(shown.note)] : [],
        ...rows.filter((row) => row.blocked).map((row) => cliStyles.warning(`${row.id} is not loaded: ${row.blocked}`)),
        "",
        renderStats([["Directory", cliStyles.muted(PLUGINS_DIR)]]),
      ].join("\n");
    },
  });
}
