import { execFileSync } from "child_process";
import { existsSync, lstatSync, mkdirSync, rmSync, symlinkSync } from "fs";
import { dirname, join, resolve } from "path";

import { loadRegistry } from "../src/plugins/marketplace/feed";
import type { RegistryPlugin } from "../src/plugins/marketplace/model";
import { reviewedPluginPin } from "../src/plugins/reviewed-pins";

/**
 * The registry's plugins as the two CI checks that read them see them
 * (check-registry-plugins.ts compiles them against this checkout,
 * check-packaged-registry-plugins.ts loads them in the terminal as it ships):
 * the same list, each plugin at the commit users get: the one the registry
 * reviewed, the one this checkout ships for an official repository the
 * registry pins nothing for, or else the ref `gloomberb install` would land.
 *
 * Anything that goes wrong here (the registry or GitHub unreachable, a
 * dependency of a plugin's own that does not install) is a warning. These
 * jobs judge the host, not the plugins.
 */

export function annotate(level: "error" | "warning", message: string): void {
  console.log(process.env.GITHUB_ACTIONS ? `::${level}::${message}` : `${level}: ${message}`);
}

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function runAsync(command: string, args: string[], cwd: string): Promise<string> {
  const proc = Bun.spawn([command, ...args], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed (exit ${code}): ${stderr.trim() || stdout.trim()}`);
  }
  return stdout.trim();
}

const FULL_COMMIT = /^[0-9a-f]{40}$/i;

/**
 * Puts `plugin` in `dir` (which must not exist yet) from `url`. With a
 * commit from the registry, that commit and nothing else: the checkout ends
 * on it or throws, and leaves nothing behind when it throws. The commit has
 * to be a full 40-character id, which git can fetch as it is; an abbreviated
 * one throws, as git cannot fetch it and the check would have to trust a ref
 * for it. Without a commit, the ref or the default branch.
 */
export function checkoutRegistryPlugin(
  plugin: Pick<RegistryPlugin, "ref" | "commit">,
  url: string,
  dir: string,
): void {
  if (!plugin.commit) {
    git(["clone", "--quiet", "--depth", "1", ...(plugin.ref ? ["--branch", plugin.ref] : []), "--", url, dir], dirname(dir));
    return;
  }
  if (!FULL_COMMIT.test(plugin.commit)) throw new Error(`the registry's commit "${plugin.commit}" is not a full 40-character commit id`);
  const commit = plugin.commit.toLowerCase();
  mkdirSync(dir);
  try {
    git(["init", "--quiet"], dir);
    git(["fetch", "--quiet", "--depth", "1", "--", url, commit], dir);
    git(["-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", "FETCH_HEAD"], dir);
    const head = git(["rev-parse", "HEAD"], dir);
    if (head !== commit) throw new Error(`checked out ${head.slice(0, 12)}, the registry reviewed ${plugin.commit}`);
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

async function checkoutRegistryPluginAsync(
  plugin: Pick<RegistryPlugin, "ref" | "commit">,
  url: string,
  dir: string,
): Promise<void> {
  if (!plugin.commit) {
    await runAsync("git", ["clone", "--quiet", "--depth", "1", ...(plugin.ref ? ["--branch", plugin.ref] : []), "--", url, dir], dirname(dir));
    return;
  }
  if (!FULL_COMMIT.test(plugin.commit)) throw new Error(`the registry's commit "${plugin.commit}" is not a full 40-character commit id`);
  const commit = plugin.commit.toLowerCase();
  mkdirSync(dir);
  try {
    await runAsync("git", ["init", "--quiet"], dir);
    await runAsync("git", ["fetch", "--quiet", "--depth", "1", "--", url, commit], dir);
    await runAsync("git", ["-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", "FETCH_HEAD"], dir);
    const head = await runAsync("git", ["rev-parse", "HEAD"], dir);
    if (head !== commit) throw new Error(`checked out ${head.slice(0, 12)}, the registry reviewed ${plugin.commit}`);
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

export async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const count = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (true) {
        const index = next++;
        if (index >= items.length) break;
        await worker(items[index]!);
      }
    }),
  );
}

export interface RegistryPluginCheckout {
  id: string;
  /** `owner/repo`, as the registry lists it. */
  repo: string;
  dir: string;
  /** The folder `gloom install` puts it in, its repository's name. */
  installName: string;
}

/**
 * The folder a registry plugin is checked out in: its owner and repository
 * (`owner__repo`), so two owners' plugins of one name never share one. An
 * owner's name has no underscore, so no two repositories meet in one name.
 */
export function registryCheckoutFolder(repo: string): string {
  const [owner = "", name = ""] = repo.split("/");
  return `${owner}__${name}`;
}

/**
 * Gives each checkout in `dir` the folder name `gloom install` gives it too,
 * as a link, so a plugin that builds on another (Gateway on IBKR) finds it
 * there as it does in an install. Of two plugins with one name the first
 * listed has it, the one the installer brings along as a sibling.
 */
export function linkInstallFolders(dir: string, checkouts: readonly RegistryPluginCheckout[]): void {
  for (const checkout of checkouts) {
    const link = join(dir, checkout.installName);
    if (lstatSync(link, { throwIfNoEntry: false })) continue;
    // A junction on Windows needs no Developer Mode; other platforms ignore the type.
    symlinkSync(resolve(checkout.dir), link, process.platform === "win32" ? "junction" : "dir");
  }
}

/**
 * Where a registry plugin is checked out: where onboarding, restore and
 * auto-update put it. An official repository the registry pins nothing for
 * lands on the commit this checkout ships for it (`EXTRACTED_PLUGIN_COMMITS`),
 * so a change to that table is checked before it reaches anyone.
 */
export function registryCheckoutTarget(plugin: RegistryPlugin): Pick<RegistryPlugin, "ref" | "commit"> {
  return reviewedPluginPin(plugin) ?? plugin;
}

/**
 * Clones every plugin the registry lists into `pluginsDir`, one folder each
 * by owner and repository, each linked under the name the installer gives it
 * (linkInstallFolders). The plugin's own dependencies are installed; the host
 * and sibling plugins, its peers, are not. Returns what was cloned; `listed`
 * is how many plugins the registry lists, 0 when it could not be read.
 */
export async function cloneRegistryPlugins(
  pluginsDir: string,
  options: { concurrency?: number; reuseExisting?: boolean } = {},
): Promise<{ cloned: RegistryPluginCheckout[]; listed: number }> {
  const feed = await loadRegistry();
  const listed = feed.plugins.filter((plugin) => plugin.repo && !plugin.bundled);
  if (listed.length === 0) {
    annotate("warning", `No registry plugins to check${feed.error ? `: ${feed.error}` : ""}.`);
    return { cloned: [], listed: 0 };
  }

  const concurrency = options.concurrency ?? 8;
  const clonedByIndex = new Array<RegistryPluginCheckout | undefined>(listed.length);

  await runWithConcurrency(listed.map((plugin, index) => ({ plugin, index })), concurrency, async ({ plugin, index }) => {
    const dir = join(pluginsDir, registryCheckoutFolder(plugin.repo!));
    const checkout = { id: plugin.id, repo: plugin.repo!, dir, installName: plugin.repo!.split("/")[1]! };
    if (options.reuseExisting && existsSync(dir)) {
      clonedByIndex[index] = checkout;
      return;
    }
    const target = registryCheckoutTarget(plugin);
    try {
      await checkoutRegistryPluginAsync(target, `https://github.com/${plugin.repo}.git`, dir);
      clonedByIndex[index] = checkout;
    } catch (error) {
      const at = target.commit ?? target.ref;
      annotate("warning", `${plugin.id}: could not check out ${plugin.repo}${at ? ` at ${at}` : ""}: ${error}`);
      return;
    }
    try {
      // Peers are the host and sibling plugins.
      await runAsync("bun", ["install", "--production", "--omit", "peer", "--ignore-scripts"], dir);
    } catch (error) {
      annotate("warning", `${plugin.id}: bun install failed: ${error}`);
    }
  });

  const cloned = clonedByIndex.filter((entry): entry is RegistryPluginCheckout => entry !== undefined);
  linkInstallFolders(pluginsDir, cloned);
  return { cloned, listed: listed.length };
}

/**
 * The error a call to something that is not there throws: a method the host's
 * API client no longer has, a field read off undefined. Run offline, a report
 * otherwise ends unreachable, locked or empty; one of these means its code
 * broke on this host, as `gloom fn POWER` did on 0.20.27 with
 * "client.getCloudPowerBoard is not a function".
 */
const CODE_FAULT = /\bis not a (?:function|constructor)\b|\bis not an object\b|\bCan't find variable\b|\bis not defined\b|\bCannot read propert(?:y|ies) of (?:undefined|null)\b/;

function jsonObject(text: string): Record<string, unknown> | null {
  const start = text.search(/^\{/m);
  if (start < 0) return null;
  try {
    const value: unknown = JSON.parse(text.slice(start));
    return value && typeof value === "object" ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** What broke in one `gloom --json fn <CODE>` run, when its code did; null when it answered or failed for any other reason. */
export function reportFault(run: { stdout: string; stderr: string }): string | null {
  const bodies = [jsonObject(run.stdout), jsonObject(run.stderr)];
  if (bodies.some((body) => body?.ok === true)) return null;
  for (const body of bodies) {
    const error = body?.error as { message?: unknown } | undefined;
    if (typeof error?.message === "string") return CODE_FAULT.test(error.message) ? error.message : null;
  }
  // No error report at all: what an uncaught error printed.
  return `${run.stderr}\n${run.stdout}`.split("\n").map((line) => line.trim()).find((line) => CODE_FAULT.test(line)) ?? null;
}
