import { dlopen } from "bun:ffi";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, rmdirSync, rmSync } from "fs";
import { constants, tmpdir } from "os";
import { basename, dirname, join } from "path";
import { logFailure } from "../utils/log-failure";
import { removeFolder } from "../utils/remove-folder";

/** The names of a capture's folders, before the six characters `mkdtemp` adds. */
export const SHOT_FOLDER = "gloom-pane-shot-";
export const SHOT_VIEW_FOLDER = "gloom-pane-shot-view-";
/** Chrome's profile, the one thing in a `SHOT_FOLDER`. */
export const SHOT_PROFILE = "chrome-profile";

/** What the captures under way must not leave behind if the command ends first. */
const folders = new Set<string>();
const browsers = new Set<{ kill(signal: NodeJS.Signals): void }>();

const END_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
/** How long a command that is ending waits for a folder's last files to be let go. */
const END_BUDGET_MS = 2_000;

/** Hands `use` a fresh folder under the system temp folder and removes it afterwards, also when a signal or an early exit ends the command. */
export async function withShotTempDir<T>(prefix: string, use: (dir: string) => Promise<T>): Promise<T> {
  // Before the folder is made, so there is no moment a signal would leave it.
  if (folders.size === 0) listenForEnd();
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), prefix));
    folders.add(dir);
    return await use(dir);
  } finally {
    if (dir) {
      removeChromeSocketFolder(dir);
      if (await removeFolder(dir) !== null) logFailure("cli.screenshot", "Could not remove a capture's temporary folder")(null);
      folders.delete(dir);
    }
    if (folders.size === 0) stopListeningForEnd();
  }
}

/** Kills `browser` if the command ends while it runs. */
export function endWithCommand(browser: Bun.Subprocess): void {
  browsers.add(browser);
  const forget = () => browsers.delete(browser);
  browser.exited.then(forget, forget);
}

function listenForEnd(): void {
  process.on("exit", clearNow);
  for (const signal of END_SIGNALS) if (!startedIgnoring(signal)) process.on(signal, endBySignal);
}

function stopListeningForEnd(): void {
  process.off("exit", clearNow);
  for (const signal of END_SIGNALS) process.off(signal, endBySignal);
}

/** Clears up, then lets the signal end the command as it does one that never listened, exit status included. */
function endBySignal(signal: NodeJS.Signals): void {
  clearNow();
  stopListeningForEnd();
  if (process.platform === "win32") exitAsInterrupted();
  process.kill(process.pid, signal);
}

/** Ends a Windows command with the status Ctrl-C gives one (STATUS_CONTROL_C_EXIT), which a signal of its own does not. */
function exitAsInterrupted(): void {
  try {
    dlopen("kernel32.dll", { ExitProcess: { args: ["u32"], returns: "void" } }).symbols.ExitProcess(0xc000013a);
  } catch (error) {
    logFailure("cli.screenshot", "Exit with the status of an interrupted command failed")(error);
  }
}

/** Synchronous: nothing else of the command runs again, so its capture neither fails aloud nor goes on. */
function clearNow(): void {
  for (const browser of browsers) browser.kill("SIGKILL");
  for (const dir of folders) {
    removeChromeSocketFolder(dir);
    const deadline = Date.now() + END_BUDGET_MS;
    while (existsSync(dir) && Date.now() < deadline) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Intentional ignore: Chrome's helpers go a moment after it, and write until then.
        Bun.sleepSync(20);
      }
    }
  }
}

/**
 * Whether the command was started with `signal` ignored, as `nohup` and a script's background jobs do.
 * Listening for it would undo that, and end a capture meant to go on.
 */
function startedIgnoring(signal: typeof END_SIGNALS[number]): boolean {
  const number = constants.signals[signal];
  try {
    if (process.platform === "linux") {
      const ignored = /^SigIgn:\s*([0-9a-f]+)$/m.exec(readFileSync("/proc/self/status", "utf8"))?.[1];
      return ((BigInt(`0x${ignored}`) >> BigInt(number - 1)) & 1n) === 1n;
    }
    if (process.platform === "darwin") {
      const { symbols, close } = dlopen("libSystem.B.dylib", { sigaction: { args: ["i32", "ptr", "ptr"], returns: "i32" } });
      // `struct sigaction`: the handler, whose value 1 is SIG_IGN, then a mask and flags.
      const current = new BigUint64Array(2);
      symbols.sigaction(number, null, current);
      close();
      return current[0] === 1n;
    }
  } catch (error) {
    logFailure("cli.screenshot", "Read the command's ignored signals failed")(error);
  }
  return false;
}

/** `com.google.Chrome.x0VrYT`, `.org.chromium.Chromium.x0VrYT`. */
const CHROME_SOCKET_FOLDER = /^\.?(?:com\.google\.Chrome|org\.chromium\.Chromium)(?:\.\w+)*\.[A-Za-z0-9]{6}$/;

/**
 * Removes the folder Chrome made for its lock's socket, beside the capture's own and named by a link in its profile.
 * Chrome takes it along only when it quits by itself, never when it is stopped.
 */
export function removeChromeSocketFolder(dir: string): void {
  try {
    const folder = dirname(readlinkSync(join(dir, SHOT_PROFILE, "SingletonSocket")));
    if (!CHROME_SOCKET_FOLDER.test(basename(folder)) || !lstatSync(folder).isDirectory()) return;
    for (const name of ["SingletonSocket", "SingletonCookie"]) rmSync(join(folder, name), { force: true });
    rmdirSync(folder);
  } catch {
    // Intentional ignore: there is none, or Chrome has taken it along.
  }
}
