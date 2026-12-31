import { writeFile } from "fs/promises";
import { basename, join, resolve } from "path";
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, symlinkSync } from "fs";
import { execFile as execFileCallback, execFileSync, spawn } from "child_process";
import { promisify } from "util";
import { findAbsorbedPlugin, type AbsorbedPlugin } from "./absorbed";
import { checkPluginCompatibility, readPluginManifest } from "./compat";
import { logFailure } from "../utils/log-failure";
import { readBytesWithin } from "../utils/http-proxy-upstream";
import type { RegistryPlugin } from "./marketplace/model";
import type { PluginPin } from "./marketplace/store";
import { bunCommand, missingPluginDependencies, PLUGIN_DEPENDENCY_INSTALL_ARGS, recordDependencyInstall } from "./dependencies";
import { linkHostPackages, missingPeerPlugins } from "./host-link";
import { importSiblingsFromTheirFolders } from "./peer-imports";
import {
  findAbsorbedCheckout,
  getPluginsDir,
  isDirectoryOrLink,
  isPluginDirectory,
  parseGitHubOriginRepo,
  readPluginCommit,
  resolvePluginEntry,
} from "./loader";
import { currentPluginRepo, pluginDirectoryNames } from "./plugin-names";
import { gitInstallAdvice } from "./extracted-plugins";
import { pluginFromModule } from "./plugin-export";
import { classifyOfficialRegistryRows, isFullPluginCommit, isOfficialPluginRepo, reviewedPluginPin } from "./reviewed-pins";
import { INSTALL_TIMED_OUT, trackInstallCommand } from "./running-installs";
import type { GloomPlugin } from "../types/plugin";
import { cliStyles } from "../utils/cli-output";
import { compareSemver, requiredGloomberb } from "../utils/semver";
import { VERSION } from "../version";
import { fail } from "../cli/errors";
import { errorMessage } from "../utils/errors";

/** Installs, updates, links and removes plugins in the plugins folder. */

const PLUGINS_DIR = getPluginsDir();

const execFile = promisify(execFileCallback);

function ensurePluginsDir() {
  if (!existsSync(PLUGINS_DIR)) {
    mkdirSync(PLUGINS_DIR, { recursive: true });
  }
}

const GITHUB_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*(?![\s\S])/;
/**
 * A tag or branch name as git spells one: never starting with a dash, which git would read as an
 * option, and without `..`, `//`, `@{`, a trailing slash or dot, or `.lock` at the end.
 */
const PIN_REF_PATTERN = /^(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!.*\.lock$)(?!.*[./]$)[A-Za-z0-9][A-Za-z0-9._/@+-]*$/;

/** The registry pin's tag or branch, refused unless it is plainly one. */
export function validatePinRef(ref: string): string {
  if (ref.length > 200 || !PIN_REF_PATTERN.test(ref)) throw new Error(`Invalid ref in registry pin: ${JSON.stringify(ref)}.`);
  return ref;
}

/** The registry pin's commit, refused unless it is a whole one. */
export function validatePinCommit(commit: string): string {
  if (!isFullPluginCommit(commit)) throw new Error(`Invalid commit in registry pin: ${JSON.stringify(commit)}.`);
  return commit;
}

export function validatePluginDirectoryName(name: string): string {
  if (!GITHUB_SEGMENT_PATTERN.test(name)) {
    throw new Error(`Invalid plugin name: ${name}.`);
  }
  return name;
}

export interface ParsedGitHubRef {
  url: string;
  name: string;
  /** `owner/repo`, the registry's spelling. */
  repo: string;
}

export function parseGitHubRef(rawRef: string): ParsedGitHubRef {
  const ref = rawRef.startsWith("github:") ? rawRef.slice("github:".length) : rawRef;
  let segments: string[];
  if (ref.startsWith("https://")) {
    const parsed = new URL(ref);
    if (parsed.hostname !== "github.com" || parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new Error(`Invalid plugin reference: ${rawRef}. Use user/repo or a GitHub URL.`);
    }
    segments = parsed.pathname.split("/").filter(Boolean);
  } else if (!ref.includes("://")) {
    segments = ref.split("/");
  } else {
    segments = [];
  }
  const [owner, rawRepo] = segments;
  const repo = rawRepo?.replace(/\.git$/, "");
  if (segments.length === 2 && owner && GITHUB_SEGMENT_PATTERN.test(owner) && repo) {
    const name = validatePluginDirectoryName(repo);
    return { url: `https://github.com/${owner}/${name}.git`, name, repo: `${owner}/${name}` };
  }
  throw new Error(`Invalid plugin reference: ${ref}. Use user/repo or a GitHub URL.`);
}

export interface PluginInstallOptions {
  /**
   * Suppress child-process output and progress logging. The marketplace pane
   * installs while the terminal UI owns the screen, and git and bun writing to
   * stdout corrupts the rendered frame.
   */
  quiet?: boolean;
  pin?: PluginPin;
  /** Resolve a full official pin from the registry; never follow the remote's default branch. */
  reviewed?: boolean;
  /**
   * How long each git command, and the dependency install, may run before it
   * is stopped and the install fails with the code `INSTALL_TIMED_OUT`. No
   * limit when absent.
   */
  timeouts?: { gitMs: number; dependenciesMs: number };
  /**
   * Fail, leaving nothing installed, when the plugin's dependencies do not
   * all install, rather than keep a checkout that only loads once the loader
   * fetches them. For an install nobody is watching, which the next launch
   * retries.
   */
  requireDependencies?: boolean;
}

export interface PluginDirectoryInfo {
  directory: string;
  path: string;
  commit: string | null;
  plugin: Pick<GloomPlugin, "id" | "name" | "version"> | null;
  /** Sibling plugins installed along with it, by folder, each before the plugin that imports it. */
  peers?: string[];
}

class GitError extends Error {
  constructor(message: string, readonly stderr: string, readonly timedOut = false) {
    super(stderr.trim() ? `${message}: ${stderr.trim().split("\n").pop()}` : message);
    this.name = "GitError";
  }
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Stopped at its time limit. */
  timedOut?: boolean;
}

/** How long a command stopped at its time limit has to exit before it is killed. */
const KILL_GRACE_MS = 2_000;


function seconds(ms: number): string {
  return `${Math.round(ms / 1000)} s`;
}

/** Resolves git before a command changes into a plugin checkout. */
function gitExecutable(): string {
  const executable = Bun.which("git");
  if (!executable) throw Object.assign(new Error(gitMissingMessage()), { code: "ENOENT" });
  return executable;
}

/** Ends a Windows process and every process it started; `fallback` when taskkill cannot run. */
function stopWindowsTree(pid: number, fallback: () => void): void {
  const killer = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
  killer.once("error", () => {
    try {
      fallback();
    } catch {
      // Intentional ignore: it exited between the check and the signal.
    }
  });
  killer.unref();
}

/**
 * Runs a command without blocking the event loop: a fetch or `bun install`
 * takes seconds, and the terminal UI and the desktop's Bun process keep
 * serving the app while a plugin updates in the background. Rejects only
 * when the command cannot be started at all.
 *
 * With `timeoutMs`, a command still running then is stopped and the result
 * says so at once: a clone whose connection stalls would otherwise hold its
 * install for good. The helpers git starts for the transfer are stopped with
 * it: off Windows it runs in a process group of its own, and on Windows
 * `taskkill /T` ends its process tree, where a signal reaches only git.
 */
function run(
  command: string,
  args: string[],
  cwd: string,
  output: { stdout: "pipe" | "inherit"; stderr: "pipe" | "inherit" },
  env?: NodeJS.ProcessEnv,
  timeoutMs?: number,
): Promise<RunResult> {
  return new Promise((resolveRun, reject) => {
    const group = timeoutMs !== undefined && process.platform !== "win32";
    const child = spawn(command === "git" ? gitExecutable() : command, args, {
      cwd,
      env,
      stdio: ["ignore", output.stdout, output.stderr],
      ...(group ? { detached: true } : {}),
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const stop = (signal: NodeJS.Signals) => {
      try {
        if (group && child.pid) process.kill(-child.pid, signal);
        else if (timeoutMs !== undefined && process.platform === "win32" && child.pid) stopWindowsTree(child.pid, () => child.kill(signal));
        else child.kill(signal);
      } catch {
        // Intentional ignore: it exited between the check and the signal.
      }
    };
    // An install with a limit is one nobody waits on: quitting stops it.
    const forget = timeoutMs === undefined ? null : trackInstallCommand(() => stop("SIGKILL"));
    child.once("exit", () => forget?.());
    const timer = timeoutMs === undefined ? null : setTimeout(() => {
      if (settled) return;
      settled = true;
      stop("SIGTERM");
      // A command that ignores the request is not left running.
      setTimeout(() => stop("SIGKILL"), KILL_GRACE_MS).unref?.();
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolveRun({ code: null, stdout, stderr, timedOut: true });
    }, timeoutMs);
    child.stdout?.setEncoding("utf-8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr?.setEncoding("utf-8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", (error) => {
      if (timer) clearTimeout(timer);
      forget?.();
      if (settled) return;
      settled = true;
      reject(error);
    });
    child.once("close", (code) => {
      if (timer) clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolveRun({ code, stdout, stderr });
    });
  });
}

/** Whether a `git` command is on the PATH; plugins from GitHub need one to install or update. */
export function gitInstalled(): boolean {
  if (typeof Bun !== "undefined") return Bun.which("git") !== null;
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    // Intentional ignore: a git that does not start is the answer this asks for.
    return false;
  }
}

/** What a plugin install says when there is no git to run: what to install, then to try again. */
function gitMissingMessage(platform: string = process.platform): string {
  const advice = gitInstallAdvice(platform, true);
  return `Git is not installed. Plugins from GitHub need it: ${advice}, then try again.`;
}

/**
 * Runs git with its output kept off the terminal: progress, "Cloning into" and
 * the detached-HEAD advice a pinned checkout prints are chatter, and a failure
 * says what went wrong in its error, from git's last line.
 */
async function git(args: string[], cwd: string, quiet: boolean, failure: string, timeoutMs?: number): Promise<string> {
  // Quiet means the app owns the screen, or there is no terminal at all: a
  // repository that wants credentials fails instead of prompting on it.
  const env = quiet ? { ...process.env, GIT_TERMINAL_PROMPT: "0" } : undefined;
  let result: RunResult;
  try {
    result = await run("git", ["-c", "advice.detachedHead=false", ...args], cwd, { stdout: "pipe", stderr: "pipe" }, env, timeoutMs);
  } catch (error) {
    // git could not start: almost always because it is not installed.
    const missing = (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
    throw new GitError(failure, missing ? gitMissingMessage() : String(error));
  }
  if (result.timedOut) throw new GitError(failure, `no answer within ${seconds(timeoutMs!)}`, true);
  if (result.code !== 0) throw new GitError(failure, result.stderr);
  return result.stdout.trim();
}

/** False on a detached HEAD, which a pinned install leaves. */
function isOnBranch(dir: string): Promise<boolean> {
  return gitSucceedsAsync(["symbolic-ref", "-q", "HEAD"], dir);
}

/** Whether the checkout is the commit the pin names; a pin without one (a ref alone) takes what the ref names. */
export function pinMatches(commit: string | null, expected: string | undefined): boolean {
  if (!expected) return true;
  return commit !== null && commit.toLowerCase() === expected.toLowerCase();
}

/**
 * Fetches the pinned commit without checking it out. With a ref, the commit
 * is what the ref names and the pinned commit (when known) only verifies it;
 * with a commit alone, that commit is fetched directly.
 */
async function fetchPin(targetDir: string, pin: PluginPin, quiet: boolean, timeoutMs?: number): Promise<string> {
  const wanted = pin.ref ?? pin.commit;
  if (!wanted) throw new Error("The registry pin names no ref or commit.");
  if (pin.ref) validatePinRef(pin.ref);
  if (pin.commit) validatePinCommit(pin.commit);
  await git(["fetch", "--depth", "1", "origin", "--", wanted], targetDir, quiet, `Could not fetch ${wanted}`, timeoutMs);
  const commit = await git(["rev-parse", "FETCH_HEAD^{commit}"], targetDir, quiet, `Could not read ${wanted}`, timeoutMs);
  if (!pinMatches(commit, pin.commit)) {
    throw new Error(`${pin.ref ?? "The pinned ref"} now points at ${commit.slice(0, 7)}, the registry reviewed ${pin.commit!.slice(0, 7)}.`);
  }
  return commit;
}

/** Leaves HEAD detached at one exact commit, which is the state `update` expects to find. */
async function checkoutCommit(targetDir: string, commit: string, quiet: boolean, options: { force?: boolean; timeoutMs?: number } = {}): Promise<void> {
  const flag = options.force === false ? "--no-overwrite-ignore" : "--force";
  await git(["checkout", "--detach", flag, commit], targetDir, quiet, `Could not check out ${commit.slice(0, 7)}`, options.timeoutMs);
}


/*
 * The update path runs in the app (the terminal, the desktop's Bun process),
 * where a sync git call holds the thread for the whole process start: tens of
 * milliseconds each on Windows, several per plugin. These never block it.
 */
async function gitSucceedsAsync(args: string[], cwd: string): Promise<boolean> {
  const result = await run("git", args, cwd, { stdout: "pipe", stderr: "pipe" })
    .catch(logFailure("plugin-installer", "Could not run git", null));
  return result?.code === 0;
}

/** Null when git fails: shallow or manifest-free checkouts may lack historical metadata. */
async function gitOutputAsync(args: string[], cwd: string): Promise<string | null> {
  const result = await run("git", args, cwd, { stdout: "pipe", stderr: "pipe" })
    .catch(logFailure("plugin-installer", "Could not run git", null));
  return result?.code === 0 ? result.stdout.trim() : null;
}

async function versionAt(dir: string, commit: string): Promise<string | null> {
  const text = await gitOutputAsync(["show", `${commit}:package.json`], dir);
  if (!text) return null;
  try {
    const version = JSON.parse(text).version;
    return typeof version === "string" ? version : null;
  } catch {
    // Intentional ignore: A malformed historical manifest supplies no version for comparison.
    return null;
  }
}

/**
 * Why checking out `candidate` would move the checkout at `installed`
 * backwards, or null when it would not. The registry pins a tag, which can
 * be older than a checkout that was installed from the default branch.
 * Installs are shallow, so history answers only when both commits are in
 * it; otherwise the versions the two commits declare decide, then, when
 * those match, their commit dates.
 */
export async function describeOlderCommit(dir: string, installed: string, candidate: string, label = candidate.slice(0, 7)): Promise<string | null> {
  if (installed === candidate || await gitSucceedsAsync(["merge-base", "--is-ancestor", installed, candidate], dir)) return null;
  const installedVersion = await versionAt(dir, installed);
  const byVersion = compareSemver(await versionAt(dir, candidate), installedVersion);
  const older = () => `the registry's ${label} is older than the installed ${byVersion ? installedVersion : installed.slice(0, 7)}`;
  if (await gitSucceedsAsync(["merge-base", "--is-ancestor", candidate, installed], dir)) return older();
  if (byVersion !== null && byVersion !== 0) return byVersion < 0 ? older() : null;
  const candidateTime = Number(await gitOutputAsync(["show", "-s", "--format=%ct", candidate], dir));
  const installedTime = Number(await gitOutputAsync(["show", "-s", "--format=%ct", installed], dir));
  return candidateTime > 0 && installedTime > 0 && candidateTime < installedTime ? older() : null;
}

/** Brings `targetDir` to the pinned commit. */
async function checkoutPin(targetDir: string, pin: PluginPin, quiet: boolean, timeoutMs?: number): Promise<void> {
  if (!pin.ref && !pin.commit) return;
  await checkoutCommit(targetDir, await fetchPin(targetDir, pin, quiet, timeoutMs), quiet, { timeoutMs });
}

/** Runs `bun install` in `targetDir` and links the host. */
async function installDependencies(targetDir: string, quiet: boolean, timeoutMs?: number, recordAs: string = targetDir): Promise<RunResult | null> {
  const pkgPath = join(targetDir, "package.json");
  if (!existsSync(pkgPath)) return null;
  if (!quiet) console.log(cliStyles.muted("Installing plugin dependencies..."));
  // --production: plugin repos depend on `gloomberb` as a devDependency so their own CI can typecheck against the real API.
  // --ignore-scripts: never run package postinstall hooks automatically during plugin installation.
  const bun = bunCommand();
  const result = bun
    ? await recordDependencyInstall(recordAs, () => run(bun.command, [...PLUGIN_DEPENDENCY_INSTALL_ARGS], targetDir, { stdout: "pipe", stderr: "pipe" }, bun.env, timeoutMs)
      .catch(logFailure("plugin-installer", "Plugin dependency installation failed", null)))
    : null;
  if (result?.code !== 0 && !quiet) {
    console.error(cliStyles.warning("Warning: failed to install plugin dependencies."));
    const output = result ? result.stderr.trim() || result.stdout.trim() : "";
    if (output) console.error(output);
  }

  // After `bun install`, which prunes links it does not know about.
  const link = linkHostPackages(targetDir);
  if (link.error && !quiet) {
    console.error(cliStyles.warning(`Warning: could not link the Gloom runtime (${link.error}).`));
    console.error(cliStyles.muted("The plugin's \"gloomberb/*\" imports will not resolve."));
  }
  return result;
}

async function readPluginExport(targetDir: string): Promise<Pick<GloomPlugin, "id" | "name" | "version"> | null> {
  // Not before the sibling plugins it imports are installed: the import
  // would fail, and Bun keeps that failure for the life of the process, so
  // loading the plugin once the sibling is there would fail the same way.
  if (missingPeerPlugins(targetDir).length > 0) return null;
  const entryFile = await resolvePluginEntry(targetDir);
  if (!entryFile) return null;
  // The siblings from their folders, as the loader imports them, so the
  // modules this caches are the ones a load in this process reuses.
  importSiblingsFromTheirFolders(targetDir);
  // Fresh so an update is validated against the new code, not the module Bun
  // cached when the previous version loaded.
  const plugin = pluginFromModule(await import(`${entryFile}?validate=${Date.now()}`));
  if (!plugin) return null;
  return { id: plugin.id, name: plugin.name, version: plugin.version || "0.0.0" };
}

/**
 * Refuses a plugin that is built into Gloomberb now (see absorbed.ts): the
 * loader would skip it, so installing or updating it only fetches code that
 * never runs.
 */
function refuseAbsorbed(absorbed: AbsorbedPlugin | null): void {
  if (absorbed) fail(`${absorbed.name} is built into Gloom now.`);
}

function describe(targetDir: string, directory: string, plugin: PluginDirectoryInfo["plugin"]): PluginDirectoryInfo {
  return { directory, path: targetDir, commit: readPluginCommit(targetDir), plugin };
}

const WORLD_MAP_REPO = "gloom-sh/gloom-map";
const PLUGIN_BUNDLE_BASE_URL = "https://downloads.gloom.sh/plugins";
const BUNDLE_TIMEOUT_MS = 10_000;

// Resolve the pin first, including the app's built-in default. An ambiguous
// listing must never let feed order decide which bundle to trust.
function worldMapBundle(plugins: RegistryPlugin[], commit: string): RegistryPlugin["gitBundle"] {
  const rows = plugins.filter(plugin => plugin.tier === "official"
    && typeof plugin.repo === "string" && plugin.repo.toLowerCase() === WORLD_MAP_REPO);
  const bundle = rows.length === 1 ? rows[0]?.gitBundle : undefined;
  if (!bundle || !isFullPluginCommit(bundle.commit) || !pinMatches(bundle.commit, commit)) return;
  if (typeof bundle.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(bundle.sha256)) return;
  return { commit, sha256: bundle.sha256.toLowerCase() };
}

/** The registry supplies the digest, never a download host or a new checkout target. */
async function installMapBundle(dir: string, commit: string, digest: string, quiet: boolean, timeoutMs?: number): Promise<boolean> {
  let bytes: Uint8Array | null;
  try {
    const response = await fetch(`${PLUGIN_BUNDLE_BASE_URL}/gloom-map/${commit}-${digest}.bundle`, {
      redirect: "error",
      signal: AbortSignal.timeout(BUNDLE_TIMEOUT_MS),
    });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      return false;
    }
    // The current self-contained World Map bundle is about 1 MB.
    bytes = await readBytesWithin(response.body, 8 * 1024 * 1024);
  } catch (error) {
    logFailure("plugin-installer", "World Map bundle unavailable, trying GitHub")(error);
    return false;
  }
  if (!bytes) throw new Error("World Map bundle exceeds the size limit.");
  if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== digest) {
    throw new Error("World Map bundle SHA-256 mismatch.");
  }

  const bundle = join(dir, ".git", "install.bundle");
  await writeFile(bundle, bytes, { flag: "wx", mode: 0o600 });
  try {
    // Import objects only. Keep the GitHub origin and never install bundle refs.
    const heads = await git(["bundle", "unbundle", bundle], dir, quiet, "Could not read World Map bundle", timeoutMs);
    if (heads !== `${commit} refs/heads/reviewed`) {
      throw new Error("World Map bundle does not advertise the reviewed commit.");
    }
  } finally {
    rmSync(bundle, { force: true });
  }
  await checkoutCommit(dir, commit, quiet, { timeoutMs });
  if (!pinMatches(readPluginCommit(dir), commit)) throw new Error("World Map checkout differs from the reviewed commit.");
  return true;
}

export async function installPlugin(ref: string, options: PluginInstallOptions = {}): Promise<PluginDirectoryInfo> {
  return installCheckout(ref, options);
}

async function installCheckout(ref: string, options: PluginInstallOptions, bundleDigest?: string): Promise<PluginDirectoryInfo> {
  const quiet = options.quiet === true;
  const say = (message: string) => {
    if (!quiet) console.log(message);
  };
  const { url, name } = parseGitHubRef(ref);
  refuseAbsorbed(findAbsorbedPlugin({ directory: name }));
  ensurePluginsDir();
  const targetDir = join(PLUGINS_DIR, name);

  const alreadyInstalled = () => fail(`Plugin "${name}" already exists.`, `Use "gloom update ${name}" to refresh it.`);
  if (existsSync(targetDir)) alreadyInstalled();

  say(cliStyles.accent(`Installing ${name}`));
  say(cliStyles.muted(url));

  // Put together beside the plugins, under a dot name the loader and the
  // seeder pass over, and moved into place only once complete: an install
  // stopped half way (the app quit, a limit hit) never leaves a folder that
  // passes for the plugin.
  removeAbandonedInstalls();
  const stagingDir = join(PLUGINS_DIR, `${STAGING_PREFIX}${name}-${process.pid}-${++stagingCount}`);
  const timeoutMs = options.timeouts?.gitMs;
  const pin = options.pin ?? {};
  try {
    if (pin.commit) validatePinCommit(pin.commit);
    if (pin.commit && !pin.ref) {
      await git(["init", "--", stagingDir], PLUGINS_DIR, quiet, `Failed to initialize ${name}`, timeoutMs);
      await git(["remote", "add", "origin", url], stagingDir, quiet, `Failed to set the remote for ${name}`, timeoutMs);
      if (!bundleDigest || !await installMapBundle(stagingDir, pin.commit.toLowerCase(), bundleDigest, quiet, timeoutMs)) {
        await checkoutPin(stagingDir, pin, quiet, timeoutMs);
      }
    } else {
      const cloneArgs = ["clone", "--depth", "1"];
      if (pin.ref) cloneArgs.push(`--branch=${validatePinRef(pin.ref)}`);
      cloneArgs.push("--", url, stagingDir);
      await git(cloneArgs, PLUGINS_DIR, quiet, `Failed to clone ${url}`, timeoutMs);
      if (pin.commit) {
        const commit = readPluginCommit(stagingDir);
        if (!pinMatches(commit, pin.commit)) {
          throw new Error(`${pin.ref} now points at ${commit?.slice(0, 7) ?? "?"}, the registry reviewed ${pin.commit.slice(0, 7)}.`);
        }
      }
    }
    // A fork under another name says what it is in its gloom.json.
    refuseAbsorbed(findAbsorbedCheckout(stagingDir));

    if (pin.ref || pin.commit) say(cliStyles.muted(`Pinned to ${pin.ref ?? pin.commit}`));

    const dependenciesMs = options.timeouts?.dependenciesMs;
    const dependencies = await installDependencies(stagingDir, quiet, dependenciesMs, targetDir);
    if (dependencies?.timedOut) {
      throw Object.assign(new Error(`Installing ${name}'s dependencies took longer than ${seconds(dependenciesMs!)}.`), { timedOut: true });
    }
    if (options.requireDependencies) {
      const missing = missingPluginDependencies(stagingDir);
      if (missing.length > 0) throw new Error(`${name}'s dependencies did not install: ${missing.join(", ")}.`);
    }
  } catch (error) {
    removeStaging(stagingDir);
    const timedOut = (error as { timedOut?: unknown } | null)?.timedOut === true;
    fail(errorMessage(error), undefined, timedOut ? INSTALL_TIMED_OUT : undefined);
  }

  let moved = false;
  try {
    moved = await moveIntoPlace(stagingDir, targetDir);
  } catch (error) {
    removeStaging(stagingDir);
    fail(errorMessage(error));
  }
  if (!moved) {
    removeStaging(stagingDir);
    // Another install of it finished first: the app beside this one, or a second click.
    alreadyInstalled();
  }
  // The links were made from where it was put together.
  linkHostPackages(targetDir);

  const missing = missingPeerPlugins(targetDir);
  if (missing.length > 0) {
    say(cliStyles.muted(`Needs the ${missing.join(", ")} plugin.`));
    return describe(targetDir, name, null);
  }
  return validateInstall(targetDir, name, quiet);
}

/** Where an install is put together: `.installing-<name>-<pid>-<n>` in the plugins folder. */
const STAGING_PREFIX = ".installing-";
const STAGING_NAME = /^\.installing-.+-(\d+)-\d+$/;
let stagingCount = 0;

function processRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it runs, as another user.
    return (error as NodeJS.ErrnoException | null)?.code === "EPERM";
  }
}

/**
 * Removes an install's staging folder. A folder that will not go (a git
 * helper that outlived its stop still holds it on Windows, a read-only file)
 * never replaces the reason the install failed: it carries a name the loader
 * passes over, and a later install clears it once its process has ended.
 */
function removeStaging(stagingDir: string): void {
  try {
    rmSync(stagingDir, { recursive: true, force: true });
  } catch (error) {
    logFailure("plugin-installer", "Could not remove an unfinished plugin install")(error);
  }
}

/**
 * Drops what installs left behind when their process ended mid-way. Best
 * effort: one that cannot be removed stays, and never stops this install.
 */
function removeAbandonedInstalls(): void {
  let entries: string[];
  try {
    entries = readdirSync(PLUGINS_DIR);
  } catch (error) {
    logFailure("plugin-installer", "Could not list the plugins folder for unfinished installs")(error);
    return;
  }
  for (const entry of entries) {
    const pid = Number(STAGING_NAME.exec(entry)?.[1]);
    if (!pid || pid === process.pid || processRunning(pid)) continue;
    removeStaging(join(PLUGINS_DIR, entry));
  }
}

/**
 * Renames the finished install into place. False when the folder is taken.
 * Windows refuses a rename while a scanner still holds a file just written,
 * so a refusal there is tried again for a moment.
 */
async function moveIntoPlace(stagingDir: string, targetDir: string): Promise<boolean> {
  for (let attempt = 0; ; attempt += 1) {
    if (existsSync(targetDir)) return false;
    try {
      renameSync(stagingDir, targetDir);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (existsSync(targetDir)) return false;
      if (attempt >= 10 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
      await Bun.sleep(200);
    }
  }
}

/** Reads the export of a checkout that was just installed, and says what it is. */
async function validateInstall(targetDir: string, name: string, quiet: boolean): Promise<PluginDirectoryInfo> {
  const say = (message: string) => {
    if (!quiet) console.log(message);
  };
  try {
    const plugin = await readPluginExport(targetDir);
    if (plugin) {
      say(cliStyles.success(`Installed ${plugin.name} v${plugin.version}`));
      return describe(targetDir, name, plugin);
    }
    say(cliStyles.warning("Installed files, but no valid GloomPlugin export was found."));
  } catch (err) {
    say(cliStyles.warning(`Plugin validation failed: ${err}`));
  }
  return describe(targetDir, name, null);
}

export async function removePlugin(name: string, options: PluginInstallOptions = {}): Promise<void> {
  const targetDir = join(PLUGINS_DIR, validatePluginDirectoryName(name));
  if (!existsSync(targetDir) && !lstatSync(targetDir, { throwIfNoEntry: false })) {
    fail(`Plugin "${name}" was not found.`, PLUGINS_DIR);
  }
  // A linked plugin is a symlink to the developer's checkout; removing the
  // link must not delete their working copy.
  if (lstatSync(targetDir).isSymbolicLink()) rmSync(targetDir, { force: true });
  else rmSync(targetDir, { recursive: true, force: true });
  if (!options.quiet) console.log(cliStyles.success(`Removed plugin "${name}".`));
}

export interface PluginUpdateResult extends PluginDirectoryInfo {
  before: string | null;
  changed: boolean;
  /** Why the checkout was left where it was: the registry's commit is older. */
  kept?: string;
}

function githubRepoFromUrl(url: string): string | null {
  const repo = parseGitHubOriginRepo(url);
  return repo && currentPluginRepo(repo);
}

/** `owner/repo` from the checkout's origin remote, as the registry spells it now, or null for anything that is not a GitHub clone. */
export function readPluginRemote(pluginDir: string): string | null {
  try {
    return githubRepoFromUrl(execFileSync(gitExecutable(), ["config", "--get", "remote.origin.url"], { cwd: pluginDir, stdio: ["ignore", "pipe", "ignore"] })
      .toString("utf-8"));
  } catch {
    // Intentional ignore: Hand-copied plugins and local repositories may have no origin remote.
    return null;
  }
}

/** `readPluginRemote` without holding the thread, for the app's own update check. */
export async function readPluginRemoteAsync(pluginDir: string): Promise<string | null> {
  // No origin remote (a hand-copied plugin, a local repository) is a failed git, and no repo.
  const url = await gitOutputAsync(["config", "--get", "remote.origin.url"], pluginDir);
  return url ? githubRepoFromUrl(url) : null;
}

/** The sha from `git ls-remote origin HEAD`; null when the answer is not one. */
export function parseRemoteHead(output: string): string | null {
  const sha = output.trim().split(/\s+/)[0] ?? "";
  return isFullPluginCommit(sha) ? sha : null;
}

/** A slow remote is a missing answer, not a hung pane. */
const REMOTE_HEAD_TIMEOUT_MS = 8_000;

/**
 * Where the remote's default branch is now.
 *
 * This is the only way to answer "is there an update" for a plugin the
 * registry does not list: there is no reviewed commit to compare against, and
 * `update` lands exactly here. Network, so it never runs on a startup path,
 * and a private repository without credentials must fail rather than sit on a
 * credential prompt, hence `GIT_TERMINAL_PROMPT=0`.
 */
export async function readPluginRemoteHead(name: string): Promise<string | null> {
  const dir = join(PLUGINS_DIR, validatePluginDirectoryName(name));
  if (!existsSync(join(dir, ".git"))) return null;
  if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
  try {
    const { stdout } = await execFile(gitExecutable(), ["ls-remote", "origin", "HEAD"], {
      cwd: dir,
      timeout: REMOTE_HEAD_TIMEOUT_MS,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "echo" },
    });
    return parseRemoteHead(stdout.toString());
  } catch (error) {
    logFailure("plugin-installer", "Plugin remote update check failed")(error);
    return null;
  }
}

/**
 * Remote heads for the given plugin folders, or every installed clone. Folders
 * that are linked, not git, or unreachable are simply absent from the result.
 */
export async function readPluginRemoteHeads(names?: readonly string[]): Promise<Record<string, string>> {
  const dirs = names?.length ? [...names] : installedPluginDirectories();
  const heads: Record<string, string> = {};
  await Promise.all(dirs.map(async (dir) => {
    try {
      const head = await readPluginRemoteHead(dir);
      if (head) heads[dir] = head;
    } catch (error) {
      logFailure("plugin-installer", "Plugin remote check failed")(error);
      // An invalid folder name is not worth failing the whole check over.
    }
  }));
  return heads;
}

/**
 * Whether the checkout has edits to tracked files. Untracked files, such as a
 * lockfile `bun install` wrote, do not count. When git cannot answer, the
 * checkout counts as changed.
 */
export async function hasLocalChanges(dir: string): Promise<boolean> {
  const result = await run("git", ["status", "--porcelain", "--untracked-files=no"], dir, { stdout: "pipe", stderr: "pipe" })
    .catch(logFailure("plugin-installer", "Plugin local-change check failed", null));
  return result?.code !== 0 || result.stdout.trim().length > 0;
}

export async function updatePlugin(name: string, options: PluginInstallOptions = {}): Promise<PluginUpdateResult> {
  const quiet = options.quiet === true;
  const targetDir = join(PLUGINS_DIR, validatePluginDirectoryName(name));
  if (!existsSync(targetDir)) fail(`Plugin "${name}" was not found.`, PLUGINS_DIR);
  refuseAbsorbed(findAbsorbedCheckout(targetDir));
  if (lstatSync(targetDir).isSymbolicLink()) {
    fail(`"${name}" is linked to a local checkout; pull it there instead.`);
  }
  if (!existsSync(join(targetDir, ".git"))) fail(`"${name}" is not a git checkout and cannot be updated.`);

  const before = readPluginCommit(targetDir);
  if (!quiet) console.log(cliStyles.accent(`Updating ${name}...`));

  const remote = (await readPluginRemoteAsync(targetDir))?.toLowerCase();
  const official = isOfficialPluginRepo(remote);
  let pin = options.pin;
  if (official && remote) {
    const listings = await loadRegistryListings({ reviewed: true });
    if (listings.size === 0) fail("The plugin directory did not answer. Check your connection, then try again.");
    const listing = listings.get(remote);
    pin = listing?.pin ?? undefined;
    if (!pin) fail(`The plugin directory lists no reviewed version of ${remote}.`);
    if (pinMatches(before, pin.commit)) {
      if (!quiet) console.log(cliStyles.muted(`${name} is already up to date.`));
      return { directory: name, path: targetDir, commit: before, plugin: null, before, changed: false };
    }
    const required = requiredGloomberb(listing?.minGloomberb);
    if (required) fail(`${remote} needs Gloom ${required}, this is ${VERSION}.`, "Update Gloom first.");
    if (await hasLocalChanges(targetDir)) {
      fail(`"${name}" has local changes. Commit or stash them before updating.`);
    }
  }
  if (pin?.ref || pin?.commit) {
    const commit = await fetchPin(targetDir, pin, quiet);
    const kept = !official && before ? await describeOlderCommit(targetDir, before, commit, pin.ref ?? commit.slice(0, 7)) : null;
    if (kept) {
      if (!quiet) console.log(cliStyles.muted(`Kept ${name}: ${kept}.`));
      return { ...describe(targetDir, name, null), before, changed: false, kept };
    }
    await checkoutCommit(targetDir, commit, quiet, { force: !official });
  } else {
    // Not in the registry, so there is nothing reviewed to land on: follow the
    // remote's default branch, whether the checkout is on a branch or detached
    // from an earlier pin.
    if (await isOnBranch(targetDir)) {
      await git(["pull", "--ff-only"], targetDir, quiet, `Failed to update ${name}`);
    } else {
      await git(["fetch", "--depth", "1", "origin", "HEAD"], targetDir, quiet, `Failed to fetch ${name}`);
      await git(["checkout", "--detach", "--force", "FETCH_HEAD"], targetDir, quiet, `Failed to update ${name}`);
    }
  }

  await installDependencies(targetDir, quiet);
  const after = readPluginCommit(targetDir);
  let plugin: PluginDirectoryInfo["plugin"] = null;
  try {
    plugin = await readPluginExport(targetDir);
  } catch (error) {
    if (!quiet) console.log(cliStyles.warning(`Plugin validation failed: ${error}`));
  }
  const changed = before !== after;
  if (!quiet) {
    console.log(changed
      ? cliStyles.success(`Updated ${plugin?.name ?? name} to ${plugin?.version ?? after?.slice(0, 7) ?? "?"}`)
      : cliStyles.muted(`${plugin?.name ?? name} is already up to date.`));
  }
  return { ...describe(targetDir, name, plugin), before, changed };
}

export interface RegistryListing {
  /** The reviewed commit to land on; null when the registry follows the remote. */
  pin: PluginPin | null;
  gitBundle?: RegistryPlugin["gitBundle"];
  /** Oldest Gloomberb the listed code runs on. */
  minGloomberb?: string;
}

/**
 * Looks each installed plugin up in the registry so an update lands on the
 * reviewed commit, and is not taken at all on a Gloomberb too old to run it.
 * Manual installs can use a cached listing or follow an unlisted remote. Default
 * installs and official updates ask only for reviewed listings from a healthy feed.
 */
export async function loadRegistryListings(options: { reviewed?: boolean } = {}): Promise<Map<string, RegistryListing>> {
  const listings = new Map<string, RegistryListing>();
  try {
    const { loadRegistry } = await import("./marketplace/feed");
    const feed = await loadRegistry();
    if (options.reviewed) {
      if (feed.error) throw new Error(feed.error);
      const { rows } = classifyOfficialRegistryRows(feed.plugins);
      for (const [repo, row] of rows) {
        const pin = reviewedPluginPin(row);
        if (!pin) continue;
        const gitBundle = repo === WORLD_MAP_REPO && !pin.ref
          ? worldMapBundle(feed.plugins, pin.commit) : undefined;
        listings.set(repo, { pin, minGloomberb: row.minGloomberb, ...(gitBundle ? { gitBundle } : {}) });
      }
      return listings;
    }
    for (const plugin of feed.plugins) {
      if (typeof plugin.repo !== "string") continue;
      listings.set(plugin.repo.toLowerCase(), {
        pin: plugin.ref || plugin.commit
          ? { ...(plugin.ref ? { ref: plugin.ref } : {}), ...(plugin.commit ? { commit: plugin.commit } : {}) }
          : null,
        ...(plugin.minGloomberb ? { minGloomberb: plugin.minGloomberb } : {}),
      });
    }
  } catch (error) {
    logFailure("plugin-installer", "Plugin registry listing load failed")(error);
  }
  return listings;
}

/**
 * Installs a plugin the way the marketplace does: a listed one at the commit
 * the registry reviewed (or at `options.pin`, the one the user was shown), and
 * not at all on a Gloomberb too old to run it. An unlisted repository follows
 * its default branch. A caller installing several passes `listings` so the
 * registry is read once.
 */
export async function installListedPlugin(
  ref: string,
  options: PluginInstallOptions = {},
  listings?: ReadonlyMap<string, RegistryListing>,
): Promise<PluginDirectoryInfo> {
  const { pin, ...shared } = options;
  const repo = parseGitHubRef(ref).repo.toLowerCase();
  const known = listings ?? await loadRegistryListings({ reviewed: shared.reviewed });
  const listing = known.get(repo);
  const required = requiredGloomberb(listing?.minGloomberb);
  if (required) fail(`${ref} needs Gloom ${required}, this is ${VERSION}.`, "Update Gloom first.");
  const reviewed = shared.reviewed ? listing?.pin : pin ?? listing?.pin;
  if (shared.reviewed && (!isOfficialPluginRepo(repo) || !isFullPluginCommit(reviewed?.commit))) {
    fail(`No reviewed commit available for ${repo}.`);
  }
  const bundle = shared.reviewed && repo === WORLD_MAP_REPO ? listing?.gitBundle : undefined;
  const installed = await installCheckout(ref, { ...shared, ...(reviewed ? { pin: reviewed } : {}) },
    bundle && bundle.commit === reviewed?.commit ? bundle.sha256 : undefined);
  const missing = missingPeerPlugins(installed.path);
  if (missing.length === 0) return installed;

  // A plugin that imports a sibling plugin (IBKR Gateway imports Interactive
  // Brokers) brings it along, from the same registry. One that cannot be
  // installed leaves the plugin waiting for it, never imported.
  const peers: string[] = [];
  const owner = repo.split("/")[0];
  for (const peer of missing) {
    const peerRepo = pluginDirectoryNames(peer.toLowerCase()).map((name) => `${owner}/${name}`).find((candidate) => known.has(candidate));
    if (!peerRepo) continue;
    try {
      const added = await installListedPlugin(peerRepo, shared, known);
      peers.push(...(added.peers ?? []), added.directory);
    } catch (error) {
      if (!shared.quiet) console.error(cliStyles.warning(`Could not install ${peer}: ${errorMessage(error)}`));
    }
  }
  const withPeers = peers.length > 0 ? { peers } : {};
  if (missingPeerPlugins(installed.path).length > 0) return { ...installed, ...withPeers };
  linkHostPackages(installed.path);
  return { ...await validateInstall(installed.path, installed.directory, shared.quiet === true), ...withPeers };
}

/** Folder names of every installed plugin, clones and links alike. */
export function installedPluginDirectories(): string[] {
  ensurePluginsDir();
  return readdirSync(PLUGINS_DIR, { withFileTypes: true })
    .filter((entry) => isPluginDirectory(entry.name) && isDirectoryOrLink(entry, join(PLUGINS_DIR, entry.name)))
    .map((entry) => entry.name);
}

/**
 * The id an installed plugin goes by: the one its gloom.json declares, which
 * every registry plugin has and which its export repeats, else its folder.
 * Read without importing the plugin.
 */
export function installedPluginId(directory: string): string {
  return readPluginManifest(join(PLUGINS_DIR, directory)).id ?? directory;
}

/**
 * The installed folders `name` names: the folder itself, or else every
 * folder whose plugin goes by that id. `gloom install` names the folder for
 * the repository (`gloom-hackernews`) while `gloom plugins` and `plugin
 * enable` use the id (`hackernews`), so every command takes either. Two
 * checkouts of one plugin, a clone and a linked copy, share an id.
 */
export function installedPluginDirectoriesNamed(name: string): string[] {
  const dirs = installedPluginDirectories();
  if (dirs.includes(name)) return [name];
  return dirs.filter((dir) => installedPluginId(dir) === name);
}

/**
 * The id the plugin in `directory` registers under, which is what the running
 * app keys it by. Read from gloom.json when it declares one, which the export
 * repeats (`plugin doctor` warns when it does not); otherwise from the export,
 * but only for a checkout the loader would import, so the import is the one
 * it already made. Null when neither answers.
 */
export async function installedPluginRegistryId(directory: string): Promise<string | null> {
  const dir = join(PLUGINS_DIR, directory);
  const declared = readPluginManifest(dir).id;
  if (declared) return declared;
  if (findAbsorbedCheckout(dir) || checkPluginCompatibility(dir)) return null;
  const entry = await resolvePluginEntry(dir);
  if (!entry) return null;
  try {
    return pluginFromModule(await import(entry))?.id ?? null;
  } catch (error) {
    logFailure("plugin-installer", "Installed plugin id read failed")(error);
    return null;
  }
}

/**
 * Makes a local checkout an installed plugin without cloning it. The link is
 * what the loader sees, so edits are live on the next reload or restart.
 */
export async function linkPlugin(sourcePath: string, options: PluginInstallOptions = {}): Promise<PluginDirectoryInfo> {
  const source = resolve(sourcePath);
  if (!existsSync(source)) fail(`No such directory: ${source}`);
  const entry = await resolvePluginEntry(source);
  if (!entry) fail(`${source} has no plugin entry (index.ts or package.json "main").`);
  refuseAbsorbed(findAbsorbedCheckout(source));
  ensurePluginsDir();
  const name = validatePluginDirectoryName(basename(source));
  const targetDir = join(PLUGINS_DIR, name);
  const existing = lstatSync(targetDir, { throwIfNoEntry: false });
  if (existing && !existing.isSymbolicLink()) {
    fail(`Plugin "${name}" is already installed.`, `Remove it first with "gloom remove ${name}".`);
  }
  if (existing) rmSync(targetDir, { force: true });
  symlinkSync(source, targetDir, "dir");
  linkHostPackages(source);
  const plugin = await readPluginExport(source).catch(logFailure("plugin-installer", "Linked plugin validation failed", null));
  if (!options.quiet) {
    console.log(cliStyles.success(`Linked ${plugin?.name ?? name} from ${source}`));
    // By the id it registers under, which every plugin command takes, as the folder is.
    console.log(cliStyles.muted(`Check it with "gloom plugin doctor ${plugin?.id ?? name}".`));
  }
  return describe(source, name, plugin);
}
