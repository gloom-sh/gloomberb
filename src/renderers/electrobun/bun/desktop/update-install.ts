import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from "fs";
import { chmod, copyFile, open, readdir, rm, stat } from "fs/promises";
import { homedir } from "os";
import { basename, dirname, join } from "path";
import type { UpdateChannel } from "../../../../types/config";
import { stagedUpdateFitsChannel } from "../../../../updater/channel";
import type { InstallAttempt } from "../../../../telemetry/update-failures";
import { classifyUpdateError, isInstallStep, type InstallStep, type InstallTrigger, type UpdateFailureCode } from "../../../../updater/failure";
import { isRecord } from "../../../../utils/guards";
import { logFailure } from "../../../../utils/log-failure";
import { measurePerfAsync } from "../../../../utils/perf-marks";
import { compareSemver } from "../../../../utils/semver";
import { appInUseElsewhere, assertReplaceable, exchangeFolders, removeWindowsSwapTask, replaceFolder, startWindowsSwap, windowsTool, type WindowsSwapRequest } from "./update-swap";

/**
 * Installs a downloaded desktop update. The download is unpacked in the app's
 * update folder and checked there while the app runs, so what is left for the
 * moment the app closes is to put one folder in the other's place:
 *
 * - macOS and Linux swap the two in one step as the last thing a quit does
 *   (under a millisecond), which leaves the old app or the new one and never
 *   neither, whatever stops the machine. An app this user may not write, such
 *   as one an administrator installed, can change places only within its own
 *   folder, so its update is unpacked there.
 * - Windows cannot move a folder a program runs from, nor swap two. A small
 *   program (native/windows-update-swap.cs) waits for the app to exit and moves
 *   both, and puts the old one back when the second move fails or the machine
 *   stopped between them. Shutting down gives the app no moment to start it, so
 *   an update still waiting is installed once more when the app opens, before
 *   its window does.
 */

/** Installs at quit that one update gets. After these it waits for the user's Restart, or for a newer release. */
const MAX_QUIT_TRIES = 3;
/** Installs at launch that one update gets: each costs the user a slower start. */
const MAX_LAUNCH_TRIES = 1;
/** How long a launch waits for the Windows helper before it opens the old version. */
const LAUNCH_ANSWER_TIMEOUT_MS = 8_000;
/** How long Restart does, with the header saying it installs: a busy machine can take a while to start a task. */
const RESTART_ANSWER_TIMEOUT_MS = 60_000;
/** Windows checks a new program as it first starts, which can take seconds. */
const FIRST_RUN_TIMEOUT_MS = 120_000;
/** An unpacked folder whose process still runs is being written, unless it is this old: its number went to another program. */
const ORPHAN_AGE_MS = 24 * 60 * 60 * 1000;

/** In the update folder, beside Electrobun's archives. An uninstall takes the folder with it. */
const RECORD_FILE = "gloom-update.json";
const LOG_FILE = "gloom-update.log";
const WINDOWS_HELPER = "gloom-swap.exe";
/** What an unpacked update is named: nothing that ends in `.app`, which macOS would take for an app to open. */
const STAGED_PREFIX = "update-";

/** What a bundle's version.json says it is. */
interface BundleIdentity {
  identifier: string;
  /** Electrobun's build channel, `stable` for every release and nightly. */
  channel: string;
  version: string;
  hash: string;
}

/** The installed app this process runs from. */
export interface DesktopInstall extends BundleIdentity {
  platform: string;
  /** The bundle or folder an update replaces. */
  app: string;
  /** Electrobun's `self-extraction` folder for this install, which holds its updates. */
  updates: string;
}

interface InstallRun {
  id: string;
  trigger: InstallTrigger;
  from: string;
  at: number;
  /** Missing on Windows until the helper's log is read, and after an interruption. A helper that starts and finds one leaves the app alone. */
  outcome?: "installed" | InstallStep;
}

/** An update that is unpacked, checked and waiting. */
export interface StagedUpdate {
  version: string;
  hash: string;
  channel: UpdateChannel;
  /** The app it is for, and the folder it is unpacked in. */
  app: string;
  folder: string;
  /** The process that has it ready, and installs it when it quits. */
  pid: number;
  tries: { quit: number; launch: number };
  /** The installs no launch has read the outcome of yet, oldest first. */
  runs: InstallRun[];
}

/** A step of getting an update ready that failed for a reason known where it was thrown. */
export class UpdateInstallError extends Error {
  constructor(message: string, readonly code: UpdateFailureCode) {
    super(message);
    this.name = "UpdateInstallError";
  }
}

function bundlePaths(platform: string, app: string) {
  const mac = platform === "darwin";
  const exe = platform === "win32" ? ".exe" : "";
  const resources = mac ? join(app, "Contents", "Resources") : join(app, "Resources");
  const bin = mac ? join(app, "Contents", "MacOS") : join(app, "bin");
  return { versionFile: join(resources, "version.json"), bin, launcher: join(bin, `launcher${exe}`), bun: join(bin, `bun${exe}`) };
}

function readIdentity(platform: string, app: string): BundleIdentity | null {
  try {
    const info: unknown = JSON.parse(readFileSync(bundlePaths(platform, app).versionFile, "utf8"));
    if (!isRecord(info)) return null;
    const { identifier, channel, version, hash } = info;
    return typeof identifier === "string" && typeof channel === "string" && typeof version === "string" && typeof hash === "string"
      ? { identifier, channel, version, hash }
      : null;
  } catch {
    // Intentional ignore: no readable version.json means no app there, the answer asked for.
    return null;
  }
}

/** The app `execPath` belongs to, or null for a development run, which has no install to replace. */
export function findDesktopInstall(
  execPath: string = process.execPath,
  platform: string = process.platform,
  homeDir: string = homedir(),
): DesktopInstall | null {
  const found = platform === "darwin"
    ? /^(.*?\.app)\/Contents\/MacOS\/[^/]+$/.exec(execPath)?.[1]
    : basename(dirname(execPath)) === "bin" ? dirname(dirname(execPath)) : undefined;
  if (!found || !existsSync(found)) return null;
  const app = platform === "win32" ? found : realpathSync(found);
  const identity = readIdentity(platform, app);
  if (!identity || identity.channel === "dev") return null;
  const root = platform === "darwin"
    ? join(homeDir, "Library", "Application Support", identity.identifier, identity.channel)
    : dirname(app);
  return { ...identity, platform, app, updates: join(root, "self-extraction") };
}

/** What an update is unpacked as beside the app, hidden, when it cannot change places with the app from the update folder. */
function besidePrefix(app: string): string {
  return `.${basename(app)}.${STAGED_PREFIX}`;
}

export type InstallDecision =
  | "install"
  | "nothing_staged"
  /** For another copy of the app. */
  | "other_copy"
  /** The running app is this version already, or a newer one. */
  | "outdated"
  /** The update channel no longer allows it. */
  | "channel"
  | "tries_spent";

/** Whether an update that is waiting is installed now. */
export function decideInstall(
  staged: StagedUpdate | null,
  install: Pick<DesktopInstall, "app" | "version" | "hash">,
  channel: UpdateChannel,
  trigger: InstallTrigger,
): InstallDecision {
  if (!staged) return "nothing_staged";
  if (staged.app !== install.app) return "other_copy";
  if (staged.hash === install.hash || (compareSemver(staged.version, install.version) ?? -1) <= 0) return "outdated";
  if (!stagedUpdateFitsChannel(staged, channel)) return "channel";
  if (trigger === "quit" && staged.tries.quit >= MAX_QUIT_TRIES) return "tries_spent";
  if (trigger === "launch" && staged.tries.launch >= MAX_LAUNCH_TRIES) return "tries_spent";
  return "install";
}

/** The step a failed exchange or move stopped at, from its system error. */
function installStep(error: unknown): InstallStep {
  const errno = isRecord(error) || error instanceof Error ? (error as { code?: unknown }).code : undefined;
  if (errno === "ENOTSUP" || errno === "EINVAL" || errno === "ENOSYS") return "no_exchange";
  if (errno === "ENOENT") return "staged_missing";
  const code = classifyUpdateError(error);
  return isInstallStep(code) ? code : "unknown";
}

/** What the Windows helper wrote for the install `id`: its own process once it started, and how it ended. */
function readSwapLog(log: string, id: string): { helper?: number; outcome?: "installed" | InstallStep } {
  let helper: number | undefined;
  let outcome: "installed" | InstallStep | undefined;
  for (const line of log.split(/\r?\n/)) {
    const [entry, word, detail] = line.split(" ");
    if (entry !== id) continue;
    if (word === "started") helper = Number(detail) || 0;
    else if (word === "installed") outcome = "installed";
    else if (word === "failed") outcome = isInstallStep(detail) ? detail : "unknown";
  }
  return { ...(helper === undefined ? {} : { helper }), ...(outcome ? { outcome } : {}) };
}

/** The helper of the install `id` has started and not ended: it waits for the app to go. */
function helperAtWork(log: string, id: string): boolean {
  const { helper, outcome } = readSwapLog(log, id);
  return helper !== undefined && !outcome && isRunning(helper);
}

function readRun(value: unknown): InstallRun | undefined {
  if (!isRecord(value)) return undefined;
  const { id, trigger, from, at, outcome } = value;
  if (typeof id !== "string" || typeof from !== "string" || typeof at !== "number") return undefined;
  if (trigger !== "restart" && trigger !== "quit" && trigger !== "launch") return undefined;
  return { id, trigger, from, at, ...(outcome === "installed" || isInstallStep(outcome) ? { outcome } : {}) };
}

function readStaged(path: string): StagedUpdate | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(value) || !isRecord(value.tries)) return null;
    const { version, hash, channel, app, folder, pid, tries } = value;
    if (typeof version !== "string" || typeof hash !== "string" || typeof app !== "string" || typeof folder !== "string") return null;
    return {
      version, hash, app, folder,
      channel: channel === "nightly" ? "nightly" : "stable",
      pid: typeof pid === "number" ? pid : 0,
      tries: { quit: Number(tries.quit) || 0, launch: Number(tries.launch) || 0 },
      runs: Array.isArray(value.runs) ? value.runs.flatMap((run) => readRun(run) ?? []) : [],
    };
  } catch {
    // Intentional ignore: no record, or one that does not read, means nothing is waiting.
    return null;
  }
}

/** What an install does to the system, apart from its own files. */
export interface InstallHost {
  now(): number;
  /** Unpacks the archive's app into `folder`; rejects with the unpacker's own words. */
  unpack(archive: string, folder: string): Promise<void>;
  runTool(command: string[]): Promise<{ code: number; output: string }>;
  startBun(command: string[], cwd: string): Promise<number>;
  sameDisk(left: string, right: string): boolean;
  /** Throws, with the system error, when this user cannot replace the app at all. */
  assertReplaceable(app: string): void;
  /** Whether this user may write the app's bundle, and whether it is theirs. */
  bundleAccess(app: string): { writable: boolean; own: boolean };
  exchange(left: string, right: string): void;
  replace(app: string, folder: string): void;
  inUseElsewhere(app: string): boolean;
  startWindowsSwap(request: WindowsSwapRequest): void;
  removeWindowsSwapTask(id: string): void;
}

async function runTool(command: string[]): Promise<{ code: number; output: string }> {
  const child = Bun.spawn(command, { stdio: ["ignore", "pipe", "pipe"] });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, output: `${stdout}${stderr}`.trim() };
}

/** The unpackers still running, which a quit ends: what they were writing is unpacked again. */
const unpacking = new Set<{ kill(): void }>();

async function unpackArchive(archive: string, folder: string): Promise<void> {
  const windows = process.platform === "win32";
  const tar = windows ? windowsTool("tar.exe") : Bun.which("tar", { PATH: "/usr/bin:/bin" }) ?? "tar";
  const child = Bun.spawn([tar, windows ? "-xf" : "-xpf", archive, "--strip-components", "1", "-C", folder], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  unpacking.add(child);
  try {
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    if (code !== 0) throw new Error(stderr.trim() || `tar exited with ${code}`);
  } finally {
    unpacking.delete(child);
  }
}

async function codesign(host: InstallHost, ...args: string[]) {
  try {
    return await host.runTool(["/usr/bin/codesign", ...args]);
  } catch {
    throw new UpdateInstallError("Could not run codesign to check the app's signature.", "unknown");
  }
}

/** Only an explicitly unsigned or ad-hoc local build can update without a signing team. */
async function signingTeam(app: string, host: InstallHost): Promise<string | null> {
  const { code, output } = await codesign(host, "-d", "--verbose=2", app);
  // codesign reports an unsigned bundle as an error.
  if (code === 1 && output === `${app}: code object is not signed at all`) return null;
  const teams = output.match(/^TeamIdentifier=.*$/gm) ?? [];
  if (code === 0 && teams.length <= 1) {
    const team = teams[0]?.slice("TeamIdentifier=".length);
    if (/^Signature=adhoc$/m.test(output)) {
      if (team === undefined || team === "not set") return null;
    } else if (team && /^[0-9A-Z]{10}$/.test(team)) return team;
  }
  throw new UpdateInstallError("Could not determine the installed app's signing team with codesign.", "unknown");
}

async function checkUnpackedApp(folder: string, install: DesktopInstall, host: InstallHost): Promise<void> {
  const team = install.platform === "darwin" ? await signingTeam(install.app, host) : null;
  if (team !== null) {
    const signed = await codesign(host, "--verify", "--deep", "--strict", "-R", `=anchor apple generic and certificate leaf[subject.OU] = "${team}"`, folder);
    if (signed.code !== 0) throw new UpdateInstallError("The downloaded app's signature does not match.", "corrupt");
  }
  const { bin, bun } = bundlePaths(install.platform, folder);
  // Windows scans a new program inside the call that starts it. `cmd` waits that out instead of the app's own thread.
  const command = install.platform === "win32" ? [windowsTool("cmd.exe"), "/d", "/c", ".\\bun.exe", "--version"] : [bun, "--version"];
  if (await host.startBun(command, bin) !== 0) throw new UpdateInstallError("The downloaded app does not start.", "corrupt");
}

function bundleAccess(app: string): { writable: boolean; own: boolean } {
  const own = statSync(app).uid === process.getuid?.();
  try {
    accessSync(app, constants.W_OK);
    return { writable: true, own };
  } catch {
    // Intentional ignore: not writable, the answer asked for.
    return { writable: false, own };
  }
}

const systemHost: InstallHost = {
  now: () => Date.now(),
  unpack: unpackArchive,
  runTool,
  startBun: (command, cwd) => Bun.spawn(command, { cwd, stdio: ["ignore", "ignore", "ignore"], windowsHide: true, timeout: FIRST_RUN_TIMEOUT_MS }).exited,
  sameDisk: (left, right) => statSync(left).dev === statSync(right).dev,
  assertReplaceable,
  bundleAccess,
  exchange: exchangeFolders,
  replace: replaceFolder,
  inUseElsewhere: appInUseElsewhere,
  startWindowsSwap,
  removeWindowsSwapTask,
};

/** Writes every file under `folder` through to the disk: a swap that survives a power loss needs contents that do. */
async function flushFolder(folder: string, platform: string): Promise<void> {
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    // Windows flushes only a file opened for writing, and its virus scanner can hold a new one. It writes that one out by itself, only later.
    const file = platform === "win32"
      ? await open(join(entry.parentPath, entry.name), "r+").catch(logFailure("desktop-update", "Could not flush a file of the update", null))
      : await open(join(entry.parentPath, entry.name), "r");
    if (!file) continue;
    try {
      await file.sync();
    } finally {
      await file.close();
    }
  }
}

/** Makes the folders under `path` writable, which emptying them takes. Throws where they are another user's. */
async function openFolders(path: string): Promise<void> {
  await chmod(path, 0o700);
  for (const entry of await readdir(path, { withFileTypes: true })) if (entry.isDirectory()) await openFolders(join(path, entry.name));
}

/** Removes a copy of the app, also one whose folders its owner may not write. */
async function removeCopy(path: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true });
  } catch (error) {
    if (classifyUpdateError(error) !== "permission_denied") throw error;
    await openFolders(path);
    await rm(path, { recursive: true, force: true });
  }
}

/** Whether `folder` holds the whole app `staged` names, as far as a quit has time to look. */
function holdsUpdate(platform: string, staged: Pick<StagedUpdate, "hash" | "version" | "folder">): boolean {
  const { launcher, bun } = bundlePaths(platform, staged.folder);
  const identity = readIdentity(platform, staged.folder);
  return identity?.hash === staged.hash && identity.version === staged.version && existsSync(launcher) && existsSync(bun);
}

export interface UpdateInstaller {
  /** Whether the update with build hash `hash` is unpacked and checked already, by this run or an earlier one. */
  isPrepared(hash: string | undefined): boolean;
  /** Unpacks `archive` and checks the app in it. Throws, with a code when the reason is known, and leaves nothing behind. */
  prepare(archive: string, update: { version: string; hash: string; channel: UpdateChannel }): Promise<void>;
  /** Forgets the update that waits: the channel no longer allows it. */
  discard(): void;
  /**
   * The user's Restart: the app may quit once this resolves, and the install
   * follows. On Windows the helper does it, and opens the app again; elsewhere
   * `installAtQuit` does, and `openAgain` arranges the opening.
   */
  beginRestart(channel: UpdateChannel, openAgain: (app: string) => Promise<void>): Promise<void>;
  /** The last thing a quit does. Synchronous: the process ends when it returns. */
  installAtQuit(channel: UpdateChannel): void;
  /** Whether `installAtLaunch` has anything to look at; costs one small file read. */
  mayInstallAtLaunch(): boolean;
  /** Windows, before any window opens: true when the update is being installed, and the process has to exit for it. */
  installAtLaunch(channel: UpdateChannel): Promise<boolean>;
  /** How the installs since the last call went, oldest first. After one that took, removes what it left. Never throws. */
  takeInstalls(): InstallAttempt[];
  /** Once after `takeInstalls`: the step the user's last Restart stopped at, when the old version came back from it. */
  takeFailedRestart(): InstallStep | null;
}

export function createUpdateInstaller(install: DesktopInstall | null, host: InstallHost = systemHost): UpdateInstaller {
  const recordPath = install ? join(install.updates, RECORD_FILE) : "";
  const logPath = install ? join(install.updates, LOG_FILE) : "";
  /** The user's Restart is on its way to `installAtQuit`. */
  let restarting = false;
  /** An install began, or the helper has it: nothing starts another. */
  let handedOver = false;
  let failedRestart: InstallStep | null = null;

  const load = (): StagedUpdate | null => install ? readStaged(recordPath) : null;

  function save(staged: StagedUpdate): void {
    mkdirSync(dirname(recordPath), { recursive: true });
    const partial = `${recordPath}.partial`;
    writeFileSync(partial, JSON.stringify(staged));
    renameSync(partial, recordPath);
  }

  /** `save` where the install goes on without it: on a full disk it still can, and only its outcome is not told. */
  function note(staged: StagedUpdate): void {
    try {
      save(staged);
    } catch (error) {
      logFailure("desktop-update", "Could not write down how an install went")(error);
    }
  }

  function forget(staged: StagedUpdate): void {
    rmSync(recordPath, { force: true });
    for (const path of [staged.folder, logPath]) {
      removeCopy(path).catch(logFailure("desktop-update", "Could not remove what an update left"));
    }
  }

  /**
   * What the path of an unpacked update starts with. Throws when the app cannot
   * be replaced. Moving a folder to another one takes write permission on that
   * folder itself, and its own disk; beside the app neither matters. The Windows
   * helper only takes one from the update folder.
   */
  function stagingPrefix(): string {
    const { app, updates, platform } = install!;
    host.assertReplaceable(app);
    const beside = platform !== "win32" && !(host.sameDisk(dirname(app), updates) && host.bundleAccess(app).writable);
    return beside ? join(dirname(app), besidePrefix(app)) : join(updates, STAGED_PREFIX);
  }

  /**
   * An app that is another user's stays behind as a copy only an administrator
   * can delete. The version that takes its place is this user's, so there is
   * one at most, unless someone puts theirs back each time: then the app keeps
   * its version instead of leaving another.
   */
  async function assertLeavesNoSecondCopy(): Promise<void> {
    const { app, platform } = install!;
    const { writable, own } = platform === "win32" ? { writable: true, own: true } : host.bundleAccess(app);
    if (writable || own) return;
    await removeOrphanedCopies(install);
    const waiting = load()?.folder;
    const left = (await readdir(dirname(app))).some((entry) => entry.startsWith(besidePrefix(app)) && join(dirname(app), entry) !== waiting);
    if (left) throw new UpdateInstallError("The app is another user's, and so is a copy an earlier update left beside it.", "permission_denied");
  }

  const readLog = (): string => existsSync(logPath) ? readFileSync(logPath, "utf8") : "";

  /** `staged` with the outcome of every install the helper has written one for, or never will. */
  function settled(staged: StagedUpdate): StagedUpdate {
    if (staged.runs.every((run) => run.outcome)) return staged;
    const log = readLog();
    const tries = { ...staged.tries };
    const runs = staged.runs.map((run): InstallRun => {
      if (run.outcome) return run;
      let outcome: InstallRun["outcome"] = "interrupted";
      if (install!.platform === "win32") {
        const { helper, outcome: logged } = readSwapLog(log, run.id);
        // A helper still at work waits for this very process to go: the app was opened again first.
        outcome = logged ?? (helper === undefined ? "helper_not_started" : helperAtWork(log, run.id) ? "app_in_use" : "interrupted");
        // One that finishes removes its own task.
        if (outcome === "helper_not_started" || outcome === "interrupted") host.removeWindowsSwapTask(run.id);
      }
      // Someone had the app open: that says nothing about the next try.
      if (outcome === "app_in_use" && run.trigger !== "restart") tries[run.trigger] = Math.max(0, tries[run.trigger] - 1);
      return { ...run, outcome };
    });
    return { ...staged, tries, runs };
  }

  /** `staged` with one more install begun, counted against its tries. */
  function withRun(staged: StagedUpdate, trigger: InstallTrigger): { staged: StagedUpdate; id: string } {
    const at = host.now();
    const id = `${process.pid.toString(36)}-${at.toString(36)}`;
    const tries = { ...staged.tries };
    if (trigger !== "restart") tries[trigger] += 1;
    return { staged: { ...staged, tries, runs: [...staged.runs, { id, trigger, from: install!.version, at }] }, id };
  }

  function withOutcome(staged: StagedUpdate, id: string, outcome: "installed" | InstallStep): StagedUpdate {
    return { ...staged, runs: staged.runs.map((run) => (run.id === id ? { ...run, outcome } : run)) };
  }

  /** Starts the Windows helper on `staged`; the install's id, or null when it could not be started. */
  function startHelper(waiting: StagedUpdate, trigger: InstallTrigger): string | null {
    const { staged, id } = withRun(waiting, trigger);
    try {
      // The helper looks itself up in here.
      save(staged);
      host.startWindowsSwap({
        helper: join(install!.updates, WINDOWS_HELPER),
        id,
        trigger,
        pid: process.pid,
        app: staged.app,
        folder: staged.folder,
        log: logPath,
        record: recordPath,
        home: process.env.GLOOMBERB_HOME || undefined,
      });
      return id;
    } catch (error) {
      logFailure("desktop-update", "Could not start the update helper")(error);
      note(withOutcome(staged, id, "helper_not_started"));
      return null;
    }
  }

  /** Waits for the helper to say the app may exit. Otherwise it is called off, and the reason returned. */
  async function helperAnswer(id: string | null, timeoutMs: number): Promise<"started" | InstallStep> {
    if (!id) return "helper_not_started";
    const deadline = host.now() + timeoutMs;
    while (host.now() < deadline) {
      const { helper, outcome } = readSwapLog(readLog(), id);
      if (outcome && outcome !== "installed") return outcome;
      if (helper !== undefined) return "started";
      await Bun.sleep(50);
    }
    const staged = load();
    try {
      if (staged) save(withOutcome(staged, id, "helper_not_started"));
    } catch (error) {
      // Without a record it stays away as well.
      rmSync(recordPath, { force: true });
      throw error;
    } finally {
      host.removeWindowsSwapTask(id);
    }
    return "helper_not_started";
  }

  /** The update that is waiting, when an install by `trigger` may take it. One that never can be is forgotten. */
  function installable(channel: UpdateChannel, trigger: InstallTrigger): StagedUpdate | null {
    const staged = load();
    const decision = decideInstall(staged, install!, channel, trigger);
    if (!staged || decision === "nothing_staged" || decision === "other_copy" || decision === "tries_spent") return null;
    if (decision === "install" && holdsUpdate(install!.platform, staged)) return settled(staged);
    // What this version came from is read once more (`takeInstalls`) before it goes.
    if (staged.hash !== install!.hash) forget(staged);
    return null;
  }

  return {
    isPrepared(hash) {
      const staged = hash ? load() : null;
      if (!install || !staged || staged.hash !== hash || staged.app !== install.app || !holdsUpdate(install.platform, staged)) return false;
      try {
        // Unpacked where it can no longer change places with the app: it is unpacked again, or refused with the reason.
        if (!staged.folder.startsWith(stagingPrefix())) return false;
      } catch (error) {
        logFailure("desktop-update", "The app cannot be replaced any more")(error);
        return false;
      }
      if (staged.pid !== process.pid) note({ ...staged, pid: process.pid });
      return true;
    },

    async prepare(archive, update) {
      if (!install) throw new UpdateInstallError("This build cannot update itself.", "no_build");
      const folder = `${stagingPrefix()}${host.now().toString(36)}-${process.pid.toString(36)}`;
      await assertLeavesNoSecondCopy();
      try {
        const { bavail, bsize } = statfsSync(dirname(folder));
        // Unpacking to a full disk would take the space other programs still save to.
        if (bavail * bsize < (await stat(archive)).size) throw new UpdateInstallError("There is not enough disk space for the update.", "disk_full");
        mkdirSync(folder);
        await measurePerfAsync("desktop-update.unpack", () => host.unpack(archive, folder));
        const identity = readIdentity(install.platform, folder);
        if (identity?.identifier !== install.identifier || identity.channel !== install.channel || !holdsUpdate(install.platform, { ...update, folder })) {
          throw new UpdateInstallError("The downloaded update is not the app it should be.", "corrupt");
        }
        // Before the check: Windows can hold a program for a moment after it ran.
        await measurePerfAsync("desktop-update.flush", () => flushFolder(folder, install.platform));
        await measurePerfAsync("desktop-update.check", () => checkUnpackedApp(folder, install, host));
        // The helper runs from beside the app, whose folder it moves.
        if (install.platform === "win32") await placeHelper(install);
      } catch (error) {
        await removeCopy(folder).catch(logFailure("desktop-update", "Could not remove a partly unpacked update"));
        throw error;
      }
      const previous = load();
      // The same update unpacked once more has the tries it has left.
      const tries = previous?.hash === update.hash && previous.app === install.app ? previous.tries : { quit: 0, launch: 0 };
      save({ ...update, app: install.app, folder, pid: process.pid, tries, runs: [] });
      if (previous && previous.folder !== folder) await removeCopy(previous.folder).catch(logFailure("desktop-update", "Could not remove an earlier unpacked update"));
    },

    discard() {
      const staged = load();
      if (staged && !handedOver) forget(staged);
    },

    async beginRestart(channel, openAgain) {
      const staged = install ? installable(channel, "restart") : null;
      if (!install || !staged) throw new UpdateInstallError("The downloaded update is no longer available.", "staged_missing");
      if (install.platform !== "win32") {
        // Asked once more while the app is still open to say so: it may have been unpacked days ago.
        if (!staged.folder.startsWith(stagingPrefix())) throw new UpdateInstallError("The app can no longer be replaced from where the update is.", "permission_denied");
        await openAgain(install.app);
        restarting = true;
        return;
      }
      const answer = await helperAnswer(startHelper(staged, "restart"), RESTART_ANSWER_TIMEOUT_MS);
      if (answer !== "started") throw new UpdateInstallError("The update could not be installed.", `not_applied_${answer}`);
      handedOver = true;
    },

    installAtQuit(channel) {
      for (const child of unpacking) child.kill();
      if (!install || handedOver) return;
      const trigger = restarting ? "restart" : "quit";
      const waiting = installable(channel, trigger);
      if (!waiting) return;
      handedOver = true;
      if (install.platform === "win32") {
        startHelper(waiting, trigger);
        return;
      }
      const { staged, id } = withRun(waiting, trigger);
      // A terminal session that runs from the app's folder still has files of its version to load.
      if (trigger === "quit" && host.inUseElsewhere(install.app)) {
        note({ ...withOutcome(staged, id, "app_in_use"), tries: waiting.tries });
        return;
      }
      // Saved first: found again without an outcome, the install was cut off.
      note(staged);
      try {
        try {
          host.exchange(install.app, staged.folder);
        } catch (error) {
          // Two moves have an instant without an app, which only a Restart the user watches may take.
          if (trigger !== "restart" || installStep(error) !== "no_exchange") throw error;
          host.replace(install.app, staged.folder);
        }
        note(withOutcome(staged, id, "installed"));
      } catch (error) {
        const step = installStep(error);
        // The same disk answers the same next time.
        const tries = step === "no_exchange" ? { ...staged.tries, quit: MAX_QUIT_TRIES } : staged.tries;
        note({ ...withOutcome(staged, id, step), tries });
      }
    },

    mayInstallAtLaunch() {
      return install?.platform === "win32" && existsSync(recordPath);
    },

    async installAtLaunch(channel) {
      const staged = install?.platform === "win32" ? installable(channel, "launch") : null;
      // The copy that has it ready is open, and its quit installs it.
      if (!staged || isRunning(staged.pid)) return false;
      // The app was opened again while the quit's helper still waited, which gives up now that it runs.
      const last = staged.runs.at(-1);
      if (last && helperAtWork(readLog(), last.id)) return false;
      handedOver = await helperAnswer(startHelper(staged, "launch"), LAUNCH_ANSWER_TIMEOUT_MS) === "started";
      return handedOver;
    },

    takeInstalls() {
      try {
        const found = load();
        if (!install || !found) return [];
        const updated = found.hash === install.hash;
        if (!updated && !found.runs.length) return [];
        const staged = settled(found);
        const installs = staged.runs.map(({ trigger, from, at, outcome = "interrupted" }): InstallAttempt => ({
          trigger, from, at, to: staged.version, channel: staged.channel,
          outcome: outcome === "installed" && !updated ? (staged.app === install.app ? "unknown" : "other_copy") : outcome,
        }));
        if (updated) {
          // This is the new version, and the folder it was unpacked in holds the old one.
          forget(staged);
          removeOldArchives(install.updates, staged.hash).catch(logFailure("desktop-update", "Could not remove old update archives"));
          return installs;
        }
        // Told only once it is written down that they were, or a full disk would repeat them at every start.
        save({ ...staged, runs: [] });
        const restart = installs.findLast(({ trigger }) => trigger === "restart")?.outcome;
        failedRestart = restart && restart !== "installed" ? restart : null;
        return installs;
      } catch (error) {
        logFailure("desktop-update", "Could not read how the last installs went")(error);
        return [];
      }
    },

    takeFailedRestart() {
      const step = failedRestart;
      failedRestart = null;
      return step;
    },
  };
}

/**
 * Windows, before any window: installs an update that is still waiting. True
 * when this process quits for it. Whatever goes wrong here, the app opens.
 */
export async function installWaitingUpdate(
  installer: UpdateInstaller,
  savedChannel: () => Promise<UpdateChannel>,
  quit: () => boolean,
): Promise<boolean> {
  try {
    return installer.mayInstallAtLaunch() && await installer.installAtLaunch(await savedChannel()) && quit();
  } catch (error) {
    logFailure("desktop-update", "Could not install the waiting update")(error);
    return false;
  }
}

/** Puts the helper outside the app's folder, which it moves. One that still runs there from an earlier install does as well. */
async function placeHelper(install: DesktopInstall): Promise<void> {
  const helper = join(install.updates, WINDOWS_HELPER);
  await copyFile(join(bundlePaths(install.platform, install.app).bin, WINDOWS_HELPER), helper).catch((error: unknown) => {
    if (!existsSync(helper)) throw error;
    logFailure("desktop-update", "Kept the update helper of an earlier version")(error);
  });
}

/** The running app's installer. */
export const updateInstaller = createUpdateInstaller(findDesktopInstall());

function isRunning(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // Intentional ignore: no such process, the answer asked for.
    return false;
  }
}

/** Removes the archives of other versions than the running one's, which the next update may be patched from. */
async function removeOldArchives(folder: string, hash: string): Promise<void> {
  for (const entry of await readdir(folder)) {
    if (entry === `${hash}.tar` || !/\.tar(?:\.previous|\.zst)?$|\.partial$|^\.electrobun-prepared-update\.json/.test(entry)) continue;
    await rm(join(folder, entry), { force: true });
  }
}

/**
 * Removes the copies of the app no record names any more: an update that was
 * cut off while unpacking, and what an install moved the old version to.
 */
export async function removeOrphanedCopies(install: DesktopInstall | null = findDesktopInstall(), now = Date.now()): Promise<void> {
  if (!install) return;
  const waiting = readStaged(join(install.updates, RECORD_FILE))?.folder;
  const places = [{ folder: install.updates, prefix: STAGED_PREFIX }, { folder: dirname(install.app), prefix: besidePrefix(install.app) }];
  for (const { folder, prefix } of places) {
    for (const entry of existsSync(folder) ? await readdir(folder) : []) {
      const path = join(folder, entry);
      if (path === waiting) continue;
      // The helper names what it moved after the install, which has ended: the app runs.
      const aside = install.platform === "win32" && folder === install.updates && /^previous-[0-9a-z]+-[0-9a-z]+$/.test(entry);
      const owner = entry.startsWith(prefix) ? /^[0-9a-z]+-([0-9a-z]+)(?:-old)?$/.exec(entry.slice(prefix.length))?.[1] : undefined;
      if (!aside && (!owner || isRunning(Number.parseInt(owner, 36)) && now - (await stat(path)).ctimeMs < ORPHAN_AGE_MS)) continue;
      // Another user's stays, and is tried again at the next start.
      await removeCopy(path).catch(logFailure("desktop-update", "Could not remove an old copy of the app"));
    }
  }
}
