import { mkdir } from "fs/promises";
import { join } from "path";
import { logFailure } from "../utils/log-failure";

/**
 * The headless Chrome a pane capture draws in (desktop-pane-shot.ts), driven
 * over the DevTools protocol.
 *
 * On macOS and Linux the protocol runs over a pipe to the browser alone
 * (`--remote-debugging-pipe`): no local port that another program on the
 * machine could connect to, and the page's address (which carries the capture
 * server's secret folder) is sent over that pipe, never on the command line,
 * where other accounts could read it. Bun cannot hand a browser those pipes
 * on Windows yet, so there the browser listens on a local port for its
 * DevTools, as before, and is still told the page over the protocol.
 *
 * Chrome keeps its sandbox, which holds a page that goes wrong inside its
 * renderer. It runs without one only where Chrome cannot have it: as root
 * on Linux, which Chrome refuses, or on a Linux machine whose kernel does not
 * let it build one (some containers), where Chrome says so as it fails to
 * start and the capture starts it again without.
 */

/** A DevTools command sent to the capture's page, and its result. */
export interface CdpPage {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

export interface ShotBrowser {
  page: CdpPage;
  /** Opens `url` in the page, resolving once it has loaded or once loading has run past its time. */
  open(url: string): Promise<void>;
  close(): Promise<void>;
}

interface ShotBrowserOptions { widthPx: number; heightPx: number; userDataDir: string; useStartupPage?: boolean }

export interface ShotBrowserProcess {
  newPage(signal?: AbortSignal, useStartupPage?: boolean): Promise<ShotBrowser>;
  close(): Promise<void>;
}

type ShotPageFactory = (options: ShotBrowserOptions) => Promise<ShotBrowser>;
let shotPageFactory: ShotPageFactory | undefined;

export function installShotPageFactory(factory: ShotPageFactory): void {
  shotPageFactory = factory;
}

export async function openShotPage(options: ShotBrowserOptions): Promise<ShotBrowser> {
  return shotPageFactory ? shotPageFactory(options) : launchShotBrowser(await findChromeExecutable(), options);
}

const CDP_CALL_TIMEOUT_MS = 10_000;
// Chrome gets 30 s to answer at all: 8 s was not enough on a busy machine.
const CHROME_START_TIMEOUT_MS = 30_000;
const PAGE_LOAD_TIMEOUT_MS = 45_000;
const CHROME_EXIT_TIMEOUT_MS = 5_000;
const GROUP_EXIT_TIMEOUT_MS = 2_000;

type CdpMessage = {
  id?: number;
  method?: string;
  sessionId?: string;
  result?: unknown;
  error?: { message?: string; data?: string };
};

type PendingCdpCall = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

/**
 * One DevTools connection to the browser. Commands carry an id and, for the
 * page, its session (flat sessions); replies settle them and events wake who
 * waits on them.
 */
class CdpConnection {
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<number, PendingCdpCall>();
  private readonly waiters = new Set<{ method: string; sessionId?: string; settle: (seen: boolean) => void }>();

  constructor(private readonly write: (text: string) => void) {}

  receive(text: string): void {
    let message: CdpMessage;
    try {
      message = JSON.parse(text) as CdpMessage;
    } catch (error) {
      logFailure("cli.screenshot", "Decode screenshot browser response failed")(error);
      return;
    }
    if (message.id === undefined) {
      for (const waiter of this.waiters) {
        if (waiter.method === message.method && waiter.sessionId === message.sessionId) waiter.settle(true);
      }
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    if (message.error) pending.reject(new Error([message.error.message, message.error.data].filter(Boolean).join("\n")));
    else pending.resolve(message.result);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) pending.reject(new Error("Chrome DevTools connection closed."));
    this.pending.clear();
    for (const waiter of this.waiters) waiter.settle(false);
  }

  send(method: string, params?: Record<string, unknown>, sessionId?: string, timeoutMs = CDP_CALL_TIMEOUT_MS, signal?: AbortSignal): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("Chrome DevTools connection closed."));
    if (signal?.aborted) return Promise.reject(signal.reason);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.get(id)?.reject(new Error(`Timed out waiting for Chrome DevTools method ${method}.`));
      }, timeoutMs);
      const aborted = () => this.pending.get(id)?.reject(signal!.reason);
      const settle = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", aborted);
        this.pending.delete(id);
      };
      signal?.addEventListener("abort", aborted, { once: true });
      this.pending.set(id, {
        resolve: (value) => {
          settle();
          resolve(value);
        },
        reject: (error) => {
          settle();
          reject(error);
        },
      });
      try {
        this.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch (error) {
        this.pending.get(id)?.reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** True once `method` arrives for the session, false when it has not within `timeoutMs` or the connection closed. */
  waitForEvent(method: string, sessionId: string | undefined, timeoutMs: number, signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      if (this.closed || signal.aborted) return resolve(false);
      const aborted = () => waiter.settle(false);
      const waiter = {
        method,
        sessionId,
        settle: (seen: boolean) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", aborted);
          this.waiters.delete(waiter);
          resolve(seen);
        },
      };
      const timer = setTimeout(() => waiter.settle(false), timeoutMs);
      this.waiters.add(waiter);
      signal.addEventListener("abort", aborted, { once: true });
    });
  }
}

const CHROME_ARGS = [
  "--headless=new",
  "--disable-gpu",
  // Software WebGL for GPU-drawn panes (the 3D volatility surface).
  "--use-angle=swiftshader",
  "--enable-unsafe-swiftshader",
  "--disable-dev-shm-usage",
  "--disable-background-networking",
  "--disable-default-apps",
  "--disable-extensions",
  "--disable-popup-blocking",
  "--mute-audio",
  // The profile is throwaway: on macOS Chrome's first start would otherwise store a key in the keychain, and with none to hold it that opens a dialog.
  "--use-mock-keychain",
  "--no-first-run",
  "--no-default-browser-check",
  "--allow-file-access-from-files",
];

const NO_SANDBOX = "--no-sandbox";
/** What Chrome prints when it cannot start with its sandbox: run as root, or no kernel support for one. */
const SANDBOX_REFUSED = /No usable sandbox|Running as root without --no-sandbox/;
/** How much of Chrome's stderr a failed start keeps to tell why. */
const STDERR_KEPT_BYTES = 16_384;

/** Whether Chrome starts without its sandbox from the outset: as root on Linux, where it refuses one. */
function startsWithoutSandbox(platform: NodeJS.Platform, uid: number | undefined): boolean {
  return platform === "linux" && uid === 0;
}

/** Whether a Chrome that failed to start said it was for want of its sandbox. */
function chromeSandboxRefused(stderr: string): boolean {
  return SANDBOX_REFUSED.test(stderr);
}

interface LaunchedChrome {
  connection: CdpConnection;
  stop(): Promise<void>;
  /** The start of what the browser wrote to stderr, once it has exited. */
  stderr(): Promise<string>;
}

/** Hands `onText` what `stream` carries, as text, until it ends; a read that fails ends it too. */
async function drain(stream: ReadableStream<Uint8Array>, onText: (text: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      onText(decoder.decode(value, { stream: true }));
    }
  } catch {
    // Intentional ignore: a read that fails says the browser has gone, as the end of the stream does.
  }
}

async function stopChromeGroup(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 1) throw new Error("Invalid screenshot browser process group.");
  const signalGroup = (signal: NodeJS.Signals | 0) => {
    try {
      process.kill(-pid, signal);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return false;
      if (signal === 0 && code === "EPERM") return true;
      throw error;
    }
  };
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (!signalGroup(signal)) return;
    const deadline = performance.now() + GROUP_EXIT_TIMEOUT_MS;
    for (;;) {
      if (!signalGroup(0)) return;
      if (performance.now() >= deadline) break;
      await Bun.sleep(25);
    }
  }
  throw new Error("The screenshot browser process group did not exit.");
}

/**
 * Chrome with DevTools on fds 3 (to the browser) and 4 (from it): messages are JSON, each ended by a NUL.
 *
 * The pipes are the browser's stdin and stdout, which `sh` moves to fds 3 and 4 and replaces with /dev/null, so
 * the browser is started by `Bun.spawn` like every other child. Handed to it through `node:child_process`
 * (`stdio: [..., "pipe", "pipe"]`), Bun closes those descriptors more than once as the browser exits, and goes on
 * to use them. By then another child's pipes can hold the same numbers, and that child sees its own pipes closed
 * under it: a stdout that cannot be registered (EBADF), a read that never ends, or a second browser start that
 * finds its connection closed. `exec` keeps the browser's pid the child's. Only the sweep uses `detached`, so
 * its directly spawned PID also names a new POSIX process group that can be stopped after the leader exits.
 */
function launchOverPipe(chrome: string, args: string[], { privatePipe: detached, env }: { privatePipe?: boolean; env?: NodeJS.ProcessEnv }): LaunchedChrome {
  const child = Bun.spawn(
    ["sh", "-c", 'exec "$0" "$@" 3<&0 4>&1 </dev/null >/dev/null', chrome, ...args, "--remote-debugging-pipe", "about:blank"],
    { stdin: "pipe", stdout: "pipe", stderr: "pipe", env, detached },
  );
  // Read to the end, so a chatty browser never blocks on a full pipe; only the start is kept.
  let stderrText = "";
  const stderrDone = drain(child.stderr, (text) => {
    if (stderrText.length < STDERR_KEPT_BYTES) stderrText += text.slice(0, STDERR_KEPT_BYTES - stderrText.length);
  });
  const connection = new CdpConnection((text) => {
    child.stdin.write(`${text}\0`);
    // Writes after the browser has gone fail; the connection already says it closed.
    Promise.resolve(child.stdin.flush()).catch(() => connection.close());
  });
  const closed = () => connection.close();
  let buffered = "";
  void drain(child.stdout, (text) => {
    buffered += text;
    for (let end = buffered.indexOf("\0"); end >= 0; end = buffered.indexOf("\0")) {
      const message = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      connection.receive(message);
    }
  }).then(closed);
  const exited = (async () => {
    try {
      await child.exited;
    } catch {
      // Intentional ignore: a browser that cannot be waited for has gone, and the connection says so.
    }
  })();
  let stopping: Promise<void> | undefined;
  const stop = () => stopping ??= (async () => {
    connection.close();
    if (detached) {
      await stopChromeGroup(child.pid);
      await exited;
      return;
    }
    child.kill();
    const timer = setTimeout(() => child.kill("SIGKILL"), CHROME_EXIT_TIMEOUT_MS);
    await exited;
    clearTimeout(timer);
  })();
  void exited.then(() => {
    closed();
    if (detached) return stop();
  }).catch(logFailure("cli.screenshot", "Stop screenshot browser group failed"));
  return {
    connection,
    stop,
    stderr: async () => {
      await exited;
      await Promise.race([stderrDone, new Promise((resolve) => setTimeout(resolve, 1_000))]);
      return stderrText;
    },
  };
}

/** Chrome with DevTools on a local port it picks and writes to DevToolsActivePort in its profile. */
async function launchOverPort(chrome: string, args: string[], userDataDir: string): Promise<LaunchedChrome> {
  // A port picked here can be one Windows has reserved, where Chrome runs on
  // without DevTools until the wait below times out; Chrome's own pick is free.
  const proc = Bun.spawn([chrome, ...args, "--remote-debugging-port=0", "about:blank"], { stdout: "ignore", stderr: "ignore" });
  const stop = async () => {
    proc.kill();
    await proc.exited.catch(() => { /* Intentional ignore: the capture browser was killed during cleanup; the capture result stands. */ });
  };
  try {
    const endpoint = await waitForBrowserEndpoint(userDataDir);
    const socket = new WebSocket(endpoint);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error("Could not connect to Chrome DevTools.")), { once: true });
    });
    const connection = new CdpConnection((text) => socket.send(text));
    socket.addEventListener("message", (event) => {
      void messageText(event.data).then((text) => connection.receive(text));
    });
    socket.addEventListener("close", () => connection.close());
    return {
      connection,
      stop: async () => {
        connection.close();
        socket.close();
        await stop();
      },
      // Windows gives Chrome its sandbox without kernel support to miss.
      stderr: async () => "",
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** The browser's DevTools socket, from the port and path Chrome writes to DevToolsActivePort once it listens. */
async function waitForBrowserEndpoint(userDataDir: string): Promise<string> {
  const deadline = Date.now() + CHROME_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const [port, path] = (await Bun.file(join(userDataDir, "DevToolsActivePort")).text()).split("\n");
      if (port && Number(port) > 0 && path?.startsWith("/devtools/browser/")) return `ws://127.0.0.1:${Number(port)}${path.trim()}`;
    } catch {
      // Intentional ignore: Chrome has not written the file yet; the deadline reports a browser that never does.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Timed out waiting for Chrome DevTools.");
}

async function messageText(data: unknown): Promise<string> {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data as Uint8Array);
  if (typeof Blob !== "undefined" && data instanceof Blob) return data.text();
  return String(data);
}

class ChromeSandboxRefusedError extends Error {}

/**
 * Starts the capture browser with one blank page of `widthPx` by `heightPx`,
 * its profile in `userDataDir`. Nothing is loaded until `open`.
 */
async function launchShotBrowser(
  chrome: string,
  options: ShotBrowserOptions,
): Promise<ShotBrowser> {
  const browser = await launchShotBrowserProcess(chrome, options);
  const page = await browser.newPage(undefined, options.useStartupPage);
  return { ...page, close: () => browser.close() };
}

export async function launchShotBrowserProcess(
  chrome: string,
  options: ShotBrowserOptions & { privatePipe?: boolean; env?: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<ShotBrowserProcess> {
  if (options.privatePipe && process.platform === "win32") throw new Error("This sweep requires Chrome's private DevTools pipe, unavailable on Windows.");
  await mkdir(options.userDataDir, { recursive: true });
  const args = [...CHROME_ARGS, `--user-data-dir=${options.userDataDir}`, `--window-size=${options.widthPx},${options.heightPx}`];
  if (startsWithoutSandbox(process.platform, process.getuid?.())) return startShotBrowser(chrome, [...args, NO_SANDBOX], options);
  try {
    return await startShotBrowser(chrome, args, options);
  } catch (error) {
    if (options.privatePipe || !(error instanceof ChromeSandboxRefusedError)) throw error;
    logFailure("cli.screenshot", "Chrome has no sandbox on this machine; capturing without it")(error);
    return startShotBrowser(chrome, [...args, NO_SANDBOX], options);
  }
}

async function startShotBrowser(
  chrome: string,
  args: string[],
  options: { userDataDir: string; privatePipe?: boolean; env?: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<ShotBrowserProcess> {
  options.signal?.throwIfAborted();
  const launched = process.platform === "win32"
    ? await launchOverPort(chrome, args, options.userDataDir)
    : launchOverPipe(chrome, args, options);
  const { connection } = launched;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= launched.stop();
  try {
    await connection.send("Browser.getVersion", undefined, undefined, CHROME_START_TIMEOUT_MS, options.signal);
  } catch (error) {
    await close();
    if (!options.signal?.aborted && !args.includes(NO_SANDBOX) && chromeSandboxRefused(await launched.stderr())) {
      throw new ChromeSandboxRefusedError("Chrome could not start with its sandbox.", { cause: error });
    }
    throw error;
  }
  return {
    close,
    async newPage(signal, useStartupPage) {
      try {
        const send = (method: string, params: Record<string, unknown>) => connection.send(method, params, undefined, CDP_CALL_TIMEOUT_MS, signal);
        let targetId: string | undefined;
        let browserContextId: string | undefined;
        if (useStartupPage) {
          const { targetInfos } = await send("Target.getTargets", {}) as { targetInfos: Array<{ type: string; url: string; targetId: string }> };
          targetId = targetInfos.find((target) => target.type === "page" && target.url === "about:blank")?.targetId;
        }
        if (!targetId) {
          ({ browserContextId } = await send("Target.createBrowserContext", { disposeOnDetach: true }) as { browserContextId: string });
          ({ targetId } = await send("Target.createTarget", { url: "about:blank", browserContextId }) as { targetId: string });
        }
        const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true }) as { sessionId: string };
        const active = new AbortController();
        const page: CdpPage = { send: (method, params) => connection.send(method, params, sessionId, CDP_CALL_TIMEOUT_MS, active.signal) };
        return {
          page,
          async open(url) {
            await page.send("Page.enable");
            const loaded = connection.waitForEvent("Page.loadEventFired", sessionId, PAGE_LOAD_TIMEOUT_MS, active.signal);
            const { errorText } = await page.send("Page.navigate", { url }) as { errorText?: string };
            if (errorText) throw new Error(`Chrome could not open the capture page: ${errorText}`);
            await loaded;
          },
          async close() {
            active.abort(new Error("Capture page closed."));
            if (!browserContextId) return close();
            try {
              await connection.send("Target.disposeBrowserContext", { browserContextId }, undefined, 2_000);
            } catch (error) {
              await close();
              throw error;
            }
          },
        };
      } catch (error) {
        await close();
        throw error;
      }
    },
  };
}

/** The Chrome or Chromium a capture draws in: `CHROME_PATH`, or where each platform installs one. */
export async function findChromeExecutable(override = process.env.CHROME_PATH): Promise<string> {
  const candidates = [
    override,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    Bun.which("google-chrome"),
    Bun.which("google-chrome-stable"),
    Bun.which("chromium"),
    Bun.which("chromium-browser"),
    // Windows installs Chrome outside PATH, per machine or per user.
    ...["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"].map((name) => {
      const dir = process.env[name];
      return dir ? join(dir, "Google", "Chrome", "Application", "chrome.exe") : null;
    }),
  ].filter((value): value is string => !!value);

  for (const candidate of candidates) {
    const file = Bun.file(candidate);
    if (await file.exists()) return candidate;
  }
  throw new Error("Drawing a pane needs Google Chrome or Chromium, and neither was found. Install one, or set CHROME_PATH to its executable.");
}
