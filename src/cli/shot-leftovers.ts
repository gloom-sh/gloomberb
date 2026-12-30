import { randomBytes } from "crypto";
import { lstat, readdir, readFile, readlink, realpath, rename } from "fs/promises";
import { homedir, tmpdir } from "os";
import { basename, join, sep } from "path";
import { logFailure } from "../utils/log-failure";
import { removeFolder } from "../utils/remove-folder";
import { SHOT_VIEW_SCRIPT, SHOT_VIEW_STYLESHEET } from "./desktop-pane-shot-view";
import { removeChromeSocketFolder, SHOT_FOLDER, SHOT_PROFILE, SHOT_VIEW_FOLDER } from "./shot-temp-dir";

const LEFTOVER_AGE_MS = 24 * 60 * 60_000;
/** How long a look at the running processes may be old when a folder is removed on its word. */
const USE_FRESH_MS = 1_000;
const PROCESS_LIST_TIMEOUT_MS = 10_000;
/** How often, and how far apart, a process that hides its files is looked at before it counts as running on: a large one takes tens of milliseconds to end. */
const HIDDEN_LOOKS = 10;
const HIDDEN_LOOK_WAIT_MS = 50;

const SHOT_FOLDER_NAME = new RegExp(`^(?:${SHOT_VIEW_FOLDER}|${SHOT_FOLDER})[A-Za-z0-9]{6}$`);
const SHOT_FOLDER_MENTION = new RegExp(`(?:${SHOT_VIEW_FOLDER}|${SHOT_FOLDER})[A-Za-z0-9]{6}(?![A-Za-z0-9])`, "g");

interface RunningProcess {
  pid: number;
  parent: number;
  /** Run by this user; the rest are listed to name a process's parent. */
  own: boolean;
  command: string;
}

/** The running processes, and the ones that name, sit in or hold a file of each capture folder. */
interface FolderUse {
  at: number;
  processes: Map<number, RunningProcess>;
  users: Map<string, Set<number>>;
}

/**
 * Clears what captures that were killed outright (SIGKILL, a power cut) left in the system temp folder, where nothing
 * of theirs ran to do it: only this tool's own folders, a day old, that no process uses. Stops at `signal`. A folder
 * it cannot be sure of stays.
 */
export async function clearShotLeftovers(signal: AbortSignal, root = tmpdir()): Promise<void> {
  const names: string[] = [];
  for (const name of await readdir(root)) {
    if (signal.aborted) return;
    if (SHOT_FOLDER_NAME.test(name) && await isLeftover(root, name)) names.push(name);
  }
  if (names.length === 0 || !await holdsOwnFolders(root)) return;
  let use = await stopAbandonedChromes(names, signal);
  for (const name of names) {
    if (use && Date.now() - use.at > USE_FRESH_MS) use = await readFolderUse(signal);
    if (!use || signal.aborted) return;
    if (!use.users.has(name) && await isLeftover(root, name)) await removeLeftover(root, name);
  }
}

/** Whether `name` is a real folder of this user's, made over a day ago, with nothing in it a capture does not write. */
async function isLeftover(root: string, name: string): Promise<boolean> {
  try {
    const folder = join(root, name);
    const info = await lstat(folder);
    // Its own time, set as its one entry was made: a Chrome still running in the profile never renews it.
    if (!info.isDirectory() || Date.now() - info.mtimeMs < LEFTOVER_AGE_MS) return false;
    // `mkdtemp` makes a folder no other account can open, so only this user's processes can be using it.
    if (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0)) return false;
    return await (name.startsWith(SHOT_VIEW_FOLDER) ? holdsOnlyViewFiles(folder) : holdsOnlyProfile(folder));
  } catch {
    // Intentional ignore: another capture has cleared it, or it cannot be read and stays.
    return false;
  }
}

async function holdsOnlyProfile(folder: string): Promise<boolean> {
  return (await readdir(folder, { withFileTypes: true })).every((entry) => entry.isDirectory() && entry.name === SHOT_PROFILE);
}

/** The files `buildShotView` writes: the page's script, its stylesheet, and chunks, some in folders. */
async function holdsOnlyViewFiles(folder: string): Promise<boolean> {
  return (await readdir(folder, { recursive: true, withFileTypes: true })).every((entry) => entry.isDirectory()
    || (entry.isFile() && (entry.name === SHOT_VIEW_SCRIPT || entry.name === SHOT_VIEW_STYLESHEET || entry.name.endsWith(".chunk.js"))));
}

/** Windows gives no owner to compare: there, only a temp folder inside the user's own is known to be theirs. */
async function holdsOwnFolders(root: string): Promise<boolean> {
  if (process.platform !== "win32") return true;
  const [temp, home] = await Promise.all([realpath(root), realpath(homedir())]);
  return temp.toLowerCase().startsWith(`${home.toLowerCase()}${sep}`);
}

async function removeLeftover(root: string, name: string): Promise<void> {
  let folder = join(root, name);
  if (process.platform === "win32") {
    // Windows renames no folder that a process sits in or holds a file of, which the process list does not tell.
    const claimed = join(root, `${name.slice(0, -6)}${randomBytes(3).toString("hex")}`);
    try {
      await rename(folder, claimed);
    } catch {
      // Intentional ignore: it is in use, or another capture is clearing it.
      return;
    }
    folder = claimed;
  }
  removeChromeSocketFolder(folder);
  if (await removeFolder(folder, { budgetMs: 500 }) !== null) logFailure("cli.screenshot", "Could not remove an earlier capture's temporary folder")(null);
}

/**
 * Kills the Chromes that killed commands left running in `names`, which would keep those folders for good, and says
 * who uses the folders then. No other process is ever stopped: one that is there keeps its folder.
 */
async function stopAbandonedChromes(names: string[], signal: AbortSignal): Promise<FolderUse | null> {
  let use = await readFolderUse(signal);
  const stopped: string[] = [];
  for (const name of names) {
    const chrome = use && !signal.aborted && abandonedChrome(name, use);
    if (!chrome) continue;
    try {
      process.kill(chrome.pid, "SIGKILL");
    } catch {
      // Intentional ignore: it has ended, or another capture has stopped it.
    }
    stopped.push(name);
  }
  // Their helpers follow them within moments.
  for (let looks = 0; looks < 5 && stopped.some((name) => use?.users.has(name)); looks += 1) {
    await Bun.sleep(100);
    use = await readFolderUse(signal);
  }
  return use;
}

/** The main process of a capture's Chrome in `name` whose command is gone, if one runs. */
function abandonedChrome(name: string, { processes, users }: FolderUse): RunningProcess | undefined {
  // Exactly as a capture starts it: the flags of `openShotPage`, which Chrome's own helpers do not get.
  const shotChrome = new RegExp(`^(?!.* --type=).* --headless=new\\b.* --user-data-dir=.*/${name}/${SHOT_PROFILE} --window-size=\\d+,\\d+`
    + "(?: --no-sandbox)? --remote-debugging-(?:pipe|port=0) about:blank$");
  return [...users.get(name) ?? []].map((pid) => processes.get(pid)).find((process) => process?.own
    && shotChrome.test(process.command.replaceAll('"', "").replaceAll("\\", "/"))
    && commandIsGone(process, processes));
}

const INIT_PROCESS = /^(?:launchd|systemd|init|tini|docker-init|dumb-init)$/;

/** Whether the command that started `child` has ended: the system's first process, or the user's, has taken the child over. */
function commandIsGone(child: RunningProcess, processes: Map<number, RunningProcess>): boolean {
  const parent = processes.get(child.parent);
  // Windows hands a child to nobody: its parent is only missing.
  if (process.platform === "win32") return !parent;
  return !!parent && INIT_PROCESS.test(basename(parent.command.split(" ")[0]!));
}

/** Null when a process's use of the folders cannot be told, which every folder is then left for. */
async function readFolderUse(signal: AbortSignal): Promise<FolderUse | null> {
  const listed = process.platform === "linux" ? await linuxProcesses(signal)
    : process.platform === "darwin" ? await macProcesses(signal)
      : process.platform === "win32" ? await windowsProcesses(signal) : null;
  if (!listed) return null;
  const users = new Map<string, Set<number>>();
  const mention = (pid: number, text: string) => {
    for (const [name] of text.matchAll(SHOT_FOLDER_MENTION)) users.set(name, (users.get(name) ?? new Set()).add(pid));
  };
  for (const { pid, command } of listed.processes) mention(pid, command);
  for (const [pid, path] of listed.held) mention(pid, path);
  return { at: Date.now(), processes: new Map(listed.processes.map((process) => [process.pid, process])), users };
}

interface ListedProcesses {
  processes: RunningProcess[];
  /** The working directory and open files of this user's processes. */
  held: Array<[pid: number, path: string]>;
}

/** A program's output, or null when it cannot be run, is stopped, or runs too long. */
async function outputOf(command: string[], signal: AbortSignal): Promise<string | null> {
  try {
    const child = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "ignore", signal, timeout: PROCESS_LIST_TIMEOUT_MS, windowsHide: true });
    const output = await new Response(child.stdout).text();
    await child.exited;
    return child.signalCode || signal.aborted ? null : output;
  } catch {
    // Intentional ignore: without the list no folder is known to be unused, and all are left.
    return null;
  }
}

async function macProcesses(signal: AbortSignal): Promise<ListedProcesses | null> {
  const uid = process.getuid!();
  const listed = await outputOf(["/bin/ps", "-axww", "-o", "pid=,ppid=,uid=,command="], signal);
  const files = listed && await outputOf(["/usr/sbin/lsof", "-nPlbw", "-u", String(uid), "-Fn"], signal);
  if (!listed || !files) return null;
  const held: ListedProcesses["held"] = [];
  const read = new Set<number>();
  let pid = 0;
  for (const line of files.split("\n")) {
    if (line.startsWith("p")) read.add(pid = Number(line.slice(1)));
    else if (line.startsWith("n")) held.push([pid, line.slice(1)]);
  }
  const processes: RunningProcess[] = [];
  const unread: number[] = [];
  for (const line of listed.split("\n")) {
    const [, id, parent, owner, command] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? [];
    if (!id) continue;
    const process = { pid: Number(id), parent: Number(parent), own: Number(owner) === uid, command: command!.trimEnd() };
    processes.push(process);
    if (process.own && !read.has(process.pid)) unread.push(process.pid);
  }
  if (unread.length > 0) {
    // `lsof` gives nothing for a process that ended before it got there: one that still runs keeps its files to itself.
    const states = await outputOf(["/bin/ps", "-o", "stat=", "-p", unread.join(",")], signal);
    if (states === null || states.split("\n").some((state) => state.trim() && !/[ZE]/.test(state))) return null;
  }
  return { processes, held };
}

const HIDDEN_HELPER = /^(?:systemd|\(sd-pam\)|ssh-agent|gpg-agent|gnome-keyring-d|gnome-shell|kwin_wayland)$/;
/** `sshd: user@pts/0`, and `sshd-session: user@pts/0` since OpenSSH 9.8. */
const SSH_SESSION = /^sshd(?:-session)?$/;
const SANDBOXED_CHROMIUM = / --type=/;

/**
 * Whether a process that Linux hides from its own user, for the secrets or the privileges it holds, is known to have
 * no capture's folder open: the session's manager, key agents, compositor and SSH connections, and Chromium's
 * sandboxed processes, which can open no file. Any other that hides what it has open could be using one.
 */
export function isHiddenHelper(name: string, command: string): boolean {
  return HIDDEN_HELPER.test(name) || (SSH_SESSION.test(name) && command.startsWith(`${name}: `)) || SANDBOXED_CHROMIUM.test(command);
}

function isHidden(error: unknown): boolean {
  const { code } = error as NodeJS.ErrnoException;
  return code === "EACCES" || code === "EPERM";
}

/** One look at a process that has not ended. */
interface ProcessLook {
  process: RunningProcess;
  /** Its working directory and open files, or null when Linux hides them. */
  files: string[] | null;
}

async function linuxProcesses(signal: AbortSignal): Promise<ListedProcesses | null> {
  const looks: ProcessLook[] = [];
  const hidden: number[] = [];
  for (const entry of await readdir("/proc")) {
    if (signal.aborted) return null;
    if (!/^\d+$/.test(entry)) continue;
    const look = await lookAtLinuxProcess(Number(entry));
    if (look?.files) looks.push(look);
    else if (look) hidden.push(look.process.pid);
  }
  const settled = await settleHidden(hidden, lookAtLinuxProcess, signal);
  if (!settled) return null;
  looks.push(...settled);
  return {
    processes: looks.map((look) => look.process),
    held: looks.flatMap((look) => look.files!.map((path): [number, string] => [look.process.pid, path])),
  };
}

/**
 * Looks again at the processes that hid their files, as Linux makes any process do for the moment between its memory
 * going and its end. Those that have ended are left out, and those that show their files by now are given as they are.
 * Null when one runs on and hides them still.
 */
export async function settleHidden(
  hidden: readonly number[],
  look: (pid: number) => Promise<ProcessLook | null>,
  signal: AbortSignal,
  waitMs = HIDDEN_LOOK_WAIT_MS,
): Promise<ProcessLook[] | null> {
  const settled: ProcessLook[] = [];
  let waiting = hidden;
  for (let looks = 1; waiting.length > 0; looks += 1) {
    const still: number[] = [];
    for (const pid of waiting) {
      const seen = await look(pid);
      if (seen?.files) settled.push(seen);
      else if (seen) still.push(pid);
    }
    waiting = still;
    if (signal.aborted || (waiting.length > 0 && looks === HIDDEN_LOOKS)) return null;
    if (waiting.length > 0) await Bun.sleep(waitMs);
  }
  return settled;
}

/** Null when the process has ended. */
async function lookAtLinuxProcess(pid: number): Promise<ProcessLook | null> {
  let status: string;
  let command: string;
  try {
    status = await readFile(`/proc/${pid}/status`, "utf8");
    command = (await readFile(`/proc/${pid}/cmdline`, "utf8")).replaceAll("\0", " ").trimEnd();
  } catch {
    // Intentional ignore: it is gone.
    return null;
  }
  const field = (name: string) => new RegExp(`^${name}:\\s*(.+)$`, "m").exec(status)?.[1]!.split("\t") ?? [];
  // Ended, and only not yet collected by its parent. With more threads, it is the first that ended and the rest run on.
  if (/^[ZX]/.test(field("State")[0] ?? "") && Number(field("Threads")[0]) <= 1) return null;
  // The effective user, after the real one.
  const own = Number(field("Uid")[1]) === process.getuid!();
  const seen: ProcessLook = { process: { pid, parent: Number(field("PPid")[0]), own, command }, files: [] };
  if (!own) return seen;
  try {
    const links = ["cwd", ...(await readdir(`/proc/${pid}/fd`)).map((fd) => `fd/${fd}`)];
    const paths = await Promise.all(links.map((link) => readlink(`/proc/${pid}/${link}`).catch((error: unknown) => {
      if (isHidden(error)) throw error;
      // Closed since it was listed.
      return null;
    })));
    seen.files = paths.filter((path) => path !== null);
  } catch (error) {
    if (isHidden(error) && !isHiddenHelper(field("Name")[0] ?? "", command)) seen.files = null;
  }
  return seen;
}

async function windowsProcesses(signal: AbortSignal): Promise<ListedProcesses | null> {
  const listed = await outputOf(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8; "
    + "Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, CommandLine | ConvertTo-Json -Compress"], signal);
  if (!listed) return null;
  const rows = JSON.parse(listed) as Array<{ ProcessId: number; ParentProcessId: number; CommandLine: string | null }>;
  // Which files they hold, `removeLeftover` finds out.
  return { processes: rows.map((row) => ({ pid: row.ProcessId, parent: row.ParentProcessId, own: true, command: row.CommandLine ?? "" })), held: [] };
}
