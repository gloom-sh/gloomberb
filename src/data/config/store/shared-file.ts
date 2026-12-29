import { constants, watch, type FSWatcher } from "fs";
import { open, readFile, rm, stat } from "fs/promises";
import { basename, dirname } from "path";
import { parseSharedConfig, SharedConfigChanges, type SharedConfigChange } from "./shared-changes";
import { debugLog } from "../../../utils/debug-log";
import { errorMessage } from "../../../utils/errors";

/**
 * config.json is shared: the app keeps it in memory and saves it as it goes, while a `gloom` command
 * run beside it (`alerts add`, `config set`, `watchlist create`) reads, changes and writes it too.
 */

const log = debugLog.createLogger("config");

/** A lock older than this was left by a program that stopped mid-write. */
const LOCK_STALE_MS = 10_000;
/** A lock held longer than this is waited out no longer: the write goes ahead. */
const LOCK_WAIT_MS = 2_000;
const LOCK_RETRY_MS = 15;
/** How soon a change event is read, so one write's several events read once. */
const CHECK_DELAY_MS = 50;
/** How often the file is looked at besides its change events, which some disks never send. */
const POLL_MS = 3_000;

interface SharedFileState {
  readonly shared: SharedConfigChanges;
  /** The save in flight or queued last; it never rejects. */
  queue: Promise<void>;
  stopWatching: (() => void) | null;
}

const states = new Map<string, SharedFileState>();

function stateFor(path: string): SharedFileState {
  let state = states.get(path);
  if (!state) {
    state = { shared: new SharedConfigChanges(), queue: Promise.resolve(), stopWatching: null };
    states.set(path, state);
  }
  return state;
}

/** What other programs changed in the file, and which copies hold it. */
export function sharedFileChanges(path: string): SharedConfigChanges {
  return stateFor(path).shared;
}

/** The file was read: its first read is what later reads and writes are compared with. */
export function noteSharedFileRead(path: string, contents: string): void {
  const { shared } = stateFor(path);
  if (shared.known === null) shared.known = contents;
}

/** The file is gone (a reset): the next write starts over. */
export function forgetSharedFile(path: string): void {
  stateFor(path).shared.known = null;
}

async function readIfPresent(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf-8");
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "ENOENT") return null;
    throw error;
  }
}

function enqueue(state: SharedFileState, job: () => Promise<void>): Promise<void> {
  const result = state.queue.then(job);
  state.queue = result.catch(() => { /* Intentional ignore: the caller receives result; the chain only keeps later jobs running. */ });
  return result;
}

/**
 * Writes `contents` (this program's copy, holding the first `held` changes) with every change it lacks
 * folded in, including one found just now.
 */
export function writeSharedFile(
  path: string,
  contents: string,
  held: number | null,
  write: (contents: string) => Promise<void>,
): Promise<void> {
  const state = stateFor(path);
  return enqueue(state, () => withFileLock(path, async () => {
    state.shared.note(await readIfPresent(path));
    const output = held === null ? contents : foldChanges(contents, state.shared, held);
    await write(output);
    state.shared.known = output;
  }));
}

function foldChanges(contents: string, shared: SharedConfigChanges, held: number): string {
  if (shared.count <= held) return contents;
  const mine = parseSharedConfig(contents);
  if (mine === undefined) return contents;
  const merged = shared.fold(mine, held);
  return merged === mine ? contents : JSON.stringify(merged, null, 2);
}

/** Reads the file now and hands any change another program made to the listeners. */
function checkSharedFile(path: string): Promise<void> {
  const state = stateFor(path);
  return enqueue(state, async () => {
    state.shared.note(await readIfPresent(path));
  });
}

/**
 * Calls `listener` with each change another program makes to the file, found by watching it, or at the
 * latest when this program next writes it.
 */
export function watchSharedFile(path: string, listener: (change: SharedConfigChange) => void): () => void {
  const state = stateFor(path);
  state.shared.listeners.add(listener);
  if (!state.stopWatching) state.stopWatching = startWatching(path);
  return () => {
    state.shared.listeners.delete(listener);
    if (state.shared.listeners.size === 0 && state.stopWatching) {
      state.stopWatching();
      state.stopWatching = null;
    }
  };
}

function startWatching(path: string): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastSeen: string | null = null;
  const check = () => {
    timer = null;
    checkSharedFile(path).catch((error: unknown) => {
      log.warn("config.check.failed", { error: errorMessage(error) });
    });
  };
  const soon = () => {
    if (timer) return;
    timer = setTimeout(check, CHECK_DELAY_MS);
    timer.unref?.();
  };
  let watcher: FSWatcher | null = null;
  try {
    // The folder, not the file: a save replaces the file, and a watch on the old one would see nothing after.
    // Some systems name only the temporary file a save renames into place (config.json.<n>.tmp).
    const name = basename(path);
    watcher = watch(dirname(path), { persistent: false }, (_event, filename) => {
      const changed = filename?.toString();
      if (!changed || changed === name || changed.startsWith(`${name}.`)) soon();
    });
    watcher.on("error", () => {
      watcher?.close();
      watcher = null;
    });
  } catch {
    // Intentional ignore: without change events the poll below still finds a change.
    watcher = null;
  }
  const poll = setInterval(() => {
    void stat(path).then((info) => {
      const seen = `${info.mtimeMs}:${info.size}`;
      if (lastSeen !== null && seen !== lastSeen) soon();
      lastSeen = seen;
    }, () => { /* Intentional ignore: a missing file is checked again on the next tick. */ });
  }, POLL_MS);
  poll.unref?.();
  return () => {
    if (timer) clearTimeout(timer);
    clearInterval(poll);
    watcher?.close();
  };
}

/**
 * Runs `task` holding `<path>.lock`, which every program writing the file
 * takes, so none reads the file while another is between its own read and
 * write. A lock left by a program that stopped is taken over once stale, and
 * one held too long is not waited on: a save never hangs on a lock.
 */
async function withFileLock<T>(path: string, task: () => Promise<T>): Promise<T> {
  const lockPath = `${path}.lock`;
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let held = false;
  for (;;) {
    try {
      const handle = await open(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
      try {
        await handle.writeFile(token, "utf-8");
      } finally {
        await handle.close();
      }
      held = true;
      break;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      // No folder yet, or one that refuses the lock: the write goes ahead and reports its own failure.
      if (code !== "EEXIST") break;
      if (await lockIsStale(lockPath)) {
        await rm(lockPath, { force: true }).catch(() => { /* Intentional ignore: another program may have taken it over first. */ });
        continue;
      }
      if (Date.now() >= deadline) {
        log.warn("config.lock.busy", { lockPath });
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
  }
  try {
    return await task();
  } finally {
    if (held) await releaseLock(lockPath, token);
  }
}

async function lockIsStale(lockPath: string): Promise<boolean> {
  try {
    return Date.now() - (await stat(lockPath)).mtimeMs > LOCK_STALE_MS;
  } catch {
    // Intentional ignore: a lock gone meanwhile is free; the next try takes it.
    return false;
  }
}

async function releaseLock(lockPath: string, token: string): Promise<void> {
  try {
    if (await readFile(lockPath, "utf-8") === token) await rm(lockPath, { force: true });
  } catch {
    // Intentional ignore: a lock already gone, or taken over as stale, is not this write's to remove.
  }
}
