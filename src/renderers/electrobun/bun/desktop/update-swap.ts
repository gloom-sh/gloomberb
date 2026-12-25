import { dlopen, FFIType, ptr, read, type Pointer } from "bun:ffi";
import { accessSync, constants, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, win32 } from "path";
import type { InstallTrigger } from "../../../../updater/failure";

/** The system calls and programs an update install needs: one folder exchanged for another, and who still runs from the old one. */

const RENAME_EXCHANGE = 2;
const AT_FDCWD = -100;

/** The error numbers an exchange can answer with, by name; the rest keep their number. */
const ERRNO_NAMES: Record<string, Record<number, string>> = {
  common: { 1: "EPERM", 2: "ENOENT", 5: "EIO", 13: "EACCES", 16: "EBUSY", 17: "EEXIST", 18: "EXDEV", 20: "ENOTDIR", 22: "EINVAL", 28: "ENOSPC", 30: "EROFS" },
  darwin: { 45: "ENOTSUP", 78: "ENOSYS" },
  linux: { 38: "ENOSYS", 95: "ENOTSUP" },
};

function systemError(what: string, errno: number): Error & { code: string } {
  const code = ERRNO_NAMES[process.platform]?.[errno] ?? ERRNO_NAMES.common![errno] ?? `errno ${errno}`;
  return Object.assign(new Error(`${what}: ${code}`), { code });
}

/** macOS's `access` mode for "may this be moved away or deleted" (`_DELETE_OK`). */
const DELETE_OK = 1 << 12;

/**
 * Throws, with the system error's `code`, when this user cannot put another
 * folder in `app`'s place whatever they do: its folder takes no changes (a disk
 * image, another user's folder), or macOS protects the app itself (locked in
 * Finder, or a rule against deleting it).
 */
export function assertReplaceable(app: string): void {
  accessSync(dirname(app), constants.W_OK);
  if (process.platform !== "darwin") return;
  const { symbols } = dlopen("libSystem.B.dylib", {
    access: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    __error: { args: [], returns: FFIType.ptr },
  });
  if (symbols.access(ptr(Buffer.from(`${app}\0`)), DELETE_OK) !== 0) throw systemError("the app may not be replaced", read.i32(symbols.__error() as Pointer));
}

function openExchange(): (left: Buffer, right: Buffer) => number {
  if (process.platform === "darwin") {
    const { symbols } = dlopen("libSystem.B.dylib", {
      renamex_np: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
      __error: { args: [], returns: FFIType.ptr },
    });
    return (left, right) => symbols.renamex_np(ptr(left), ptr(right), RENAME_EXCHANGE) === 0 ? 0 : read.i32(symbols.__error() as Pointer);
  }
  const { symbols } = dlopen("libc.so.6", {
    renameat2: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    __errno_location: { args: [], returns: FFIType.ptr },
  });
  return (left, right) => symbols.renameat2(AT_FDCWD, ptr(left), AT_FDCWD, ptr(right), RENAME_EXCHANGE) === 0 ? 0 : read.i32(symbols.__errno_location() as Pointer);
}

/**
 * Swaps two folders on a Mac or Linux disk in one step: whatever stops the
 * machine, `left` holds one whole folder or the other. Throws with the system
 * error's `code`; `ENOTSUP`, `EINVAL` or `ENOSYS` where the disk or the system
 * has no such step.
 */
export function exchangeFolders(left: string, right: string): void {
  let exchange: (left: Buffer, right: Buffer) => number;
  try {
    exchange = openExchange();
  } catch (error) {
    // A C library without the call, as before glibc 2.28.
    throw Object.assign(new Error("this system cannot exchange two folders", { cause: error }), { code: "ENOSYS" });
  }
  const errno = exchange(Buffer.from(`${left}\0`), Buffer.from(`${right}\0`));
  if (errno !== 0) throw systemError("could not exchange the folders", errno);
}

/** Puts `folder` in `app`'s place in two moves, taking the first back when the second fails. */
export function replaceFolder(app: string, folder: string): void {
  const aside = `${folder}-old`;
  renameSync(app, aside);
  try {
    renameSync(folder, app);
  } catch (error) {
    renameSync(aside, app);
    throw error;
  }
  renameSync(aside, folder);
}

interface RunningProcess {
  pid: number;
  parent: number;
  path: string;
}

function macProcesses(): RunningProcess[] {
  const listed = Bun.spawnSync(["/bin/ps", "-axo", "pid=,ppid=,comm="], { stdio: ["ignore", "pipe", "ignore"] });
  return listed.stdout.toString().split("\n").flatMap((line) => {
    const [, pid, parent, path] = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line) ?? [];
    return pid && parent && path ? [{ pid: Number(pid), parent: Number(parent), path }] : [];
  });
}

function linuxProcesses(): RunningProcess[] {
  const processes: RunningProcess[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const path = readlinkSync(`/proc/${entry}/exe`);
      // `pid (name) state ppid ...`, where the name can hold spaces and brackets.
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      processes.push({ pid: Number(entry), parent: Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]), path });
    } catch {
      // Intentional ignore: the process has ended, or belongs to someone else.
    }
  }
  return processes;
}

/** Whether a program outside the process tree of `launcher` runs from inside `app`: a second copy, or a terminal session. */
export function othersRunFrom(app: string, launcher: number, processes: RunningProcess[]): boolean {
  const own = new Set([launcher]);
  // Parents are not listed before their children, so each pass adds a generation.
  for (let before = 0; before !== own.size;) {
    before = own.size;
    for (const { pid, parent } of processes) if (own.has(parent)) own.add(pid);
  }
  return processes.some(({ pid, path }) => !own.has(pid) && path.startsWith(`${app}/`));
}

/** `othersRunFrom` for the running Mac or Linux app, whose launcher started this process. */
export function appInUseElsewhere(app: string): boolean {
  const processes = process.platform === "darwin" ? macProcesses() : linuxProcesses();
  const launcher = processes.find(({ pid }) => pid === process.ppid);
  return othersRunFrom(app, launcher?.path.startsWith(`${app}/`) ? process.ppid : process.pid, processes);
}

/** One install by the Windows helper (native/windows-update-swap.cs). */
export interface WindowsSwapRequest {
  helper: string;
  id: string;
  trigger: InstallTrigger;
  /** The app's process, which it waits out. */
  pid: number;
  app: string;
  /** The unpacked update. */
  folder: string;
  /** Where it writes each step, a line starting with `id`. */
  log: string;
  /** The update's record. Without the install `id` in it, or with that one's outcome settled, the helper leaves the app as it is. */
  record: string;
  /** GLOOMBERB_HOME for the app it opens; a task has the user's environment, not the app's. */
  home?: string;
}

const xmlText = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * The scheduled task as XML, for what `schtasks /create` has no option for:
 * without these settings Windows does not start it on battery, and runs it
 * below normal priority. It has no trigger; the app starts it.
 */
export function windowsSwapTask(request: WindowsSwapRequest): string {
  const quoted = (value: string) => `"${value.replace(/\\+$/, "")}"`;
  const args = [
    "--install",
    "--id", request.id,
    "--trigger", request.trigger,
    "--pid", String(request.pid),
    "--app", quoted(request.app),
    "--folder", quoted(request.folder),
    "--log", quoted(request.log),
    "--record", quoted(request.record),
    ...(request.home ? ["--home", quoted(request.home)] : []),
  ].join(" ");
  return [
    `<?xml version="1.0" encoding="UTF-16"?>`,
    `<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">`,
    `<Settings><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT1H</ExecutionTimeLimit><Priority>4</Priority><Hidden>true</Hidden></Settings>`,
    `<Actions><Exec><Command>${xmlText(request.helper)}</Command><Arguments>${xmlText(args)}</Arguments></Exec></Actions>`,
    `</Task>`,
  ].join("\r\n");
}

function windowsTaskName(id: string): string {
  return `GloomUpdate-${id}`;
}

/** A program that comes with Windows, by its full path: PATH can hold another of the same name. */
export function windowsTool(name: string): string {
  return win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", name);
}

function schtasks(...args: string[]): void {
  const result = Bun.spawnSync([windowsTool("schtasks.exe"), ...args], { stdio: ["ignore", "ignore", "ignore"], windowsHide: true });
  if (!result.success) throw new Error(`schtasks ${args[0]} exited with ${result.exitCode}`);
}

/**
 * Starts the Windows helper from a scheduled task, which outlives the app: a
 * child of its process dies with it. The helper removes the task.
 */
export function startWindowsSwap(request: WindowsSwapRequest): void {
  const definition = join(tmpdir(), `gloom-update-${request.id}.xml`);
  writeFileSync(definition, Buffer.from(`\uFEFF${windowsSwapTask(request)}`, "utf16le"));
  try {
    schtasks("/create", "/tn", windowsTaskName(request.id), "/xml", definition, "/f");
    schtasks("/run", "/tn", windowsTaskName(request.id));
  } finally {
    rmSync(definition, { force: true });
  }
}

/** Removes the task of a helper that did not run, or was cut off before it removed it. */
export function removeWindowsSwapTask(id: string): void {
  try {
    schtasks("/delete", "/tn", windowsTaskName(id), "/f");
  } catch {
    // Intentional ignore: never made, or the helper removed it.
  }
}
