/**
 * The browser's way back from a broker that sends it only to an app on the
 * user's own device (Robinhood): a listener on `http://localhost:<port>`,
 * served on both loopback addresses, takes the broker's answer for Gloom
 * Cloud to finish. Cloud builds the redirect from the port alone, exchanges
 * the code, and keeps the connection in the account as for any signed-in
 * broker.
 *
 * Only the answer that carries this sign-in's `state` is taken, once, and
 * none before Gloom has named that state. The browser waits on it while Gloom
 * finishes, then goes on to the connect page, which shows how it ended. When
 * the browser cannot reach this device (Gloom over SSH, a browser on another
 * computer), the user pastes the address it ended on instead:
 * `parseSignInAddress` reads that.
 */
import { t } from "../../i18n";
import { logFailure } from "../../utils/log-failure";

/** What the broker sent the browser back with: a code or its error, and the state either way. */
export type BrokerSignInAnswer = { state: string; code: string } | { state: string; error: string };

/** Bounds a real answer fits in; anything past them is not one. */
const MAX_CODE = 2048;
const MAX_STATE = 512;
const ERROR_CODE = /^[A-Za-z0-9_.-]{1,64}$/;

/** The parameter's only value; null when it is missing, repeated, empty or too long. */
function one(params: URLSearchParams, key: string, max: number): string | null {
  const values = params.getAll(key);
  const value = values.length === 1 ? values[0]! : "";
  return value.length > 0 && value.length <= max ? value : null;
}

/**
 * The broker's answer in a redirect's query: one state, and a code or an
 * error but not both. Anything else the broker adds (`iss`, a description) is
 * left behind, so nothing but these reaches Gloom Cloud.
 */
export function readSignInAnswer(params: URLSearchParams): BrokerSignInAnswer | null {
  const state = one(params, "state", MAX_STATE);
  if (!state) return null;
  const code = params.has("code") ? one(params, "code", MAX_CODE) : null;
  const error = params.has("error") ? one(params, "error", 64) : null;
  if (code && !params.has("error")) return { state, code };
  if (error && !params.has("code") && ERROR_CODE.test(error)) return { state, error };
  return null;
}

export type PastedAddress =
  | { ok: true; answer: BrokerSignInAnswer }
  /** Not an address with a sign-in answer in it. */
  | { ok: false; reason: "unreadable" }
  /** An answer, but to another sign-in: an older link, or someone else's. */
  | { ok: false; reason: "other-sign-in" };

/**
 * Reads the address a browser ended on after the broker's sign-in, as the
 * user pasted it: the whole address, or just its query. Only the answer to
 * `expectedState` is taken.
 */
export function parseSignInAddress(text: string, expectedState: string): PastedAddress {
  const trimmed = text.trim().replace(/^<(.*)>$/, "$1").trim();
  if (!trimmed || trimmed.length > 8192) return { ok: false, reason: "unreadable" };
  let params: URLSearchParams;
  try {
    params = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
      ? new URL(trimmed).searchParams
      : new URLSearchParams(trimmed.slice(trimmed.indexOf("?") + 1));
  } catch {
    // Intentional ignore: text that is not an address is reported as unreadable below.
    return { ok: false, reason: "unreadable" };
  }
  const answer = readSignInAnswer(params);
  if (!answer) return { ok: false, reason: "unreadable" };
  return answer.state === expectedState ? { ok: true, answer } : { ok: false, reason: "other-sign-in" };
}

/** How long the browser waits on a taken answer before it is told to go back to Gloom. */
const HOLD_MS = 60_000;
/** A listener nobody closed (a view that went away) stops by itself after a link's lifetime. */
const LISTENER_LIFETIME_MS = 20 * 60_000;

/** One sign-in's listener. */
export interface BrokerLoopbackListener {
  port: number;
  /**
   * The answer for `state`, once, waiting up to `waitMs` for it; null until it
   * comes. An answer for another state, or any before the first take names
   * the state, is refused in the browser and dropped.
   */
  take(state: string, waitMs: number): Promise<BrokerSignInAnswer | null>;
  /** Sends the browser that brought the taken answer on to `url` (the connect page), or tells it to go back to Gloom. */
  release(url: string | null): void;
  close(): void;
}

type Server = { port?: number; stop(closeActiveConnections?: boolean): unknown };
type Serve = (options: {
  hostname: string;
  port: number;
  idleTimeout: number;
  fetch(request: Request): Response | Promise<Response>;
}) => Server;

function page(status: number, text: string): Response {
  return new Response(text, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

function returnToGloom(): Response {
  return page(200, t("You can close this tab and return to Gloom."));
}

/** Only Gloom's own connect page, never an address that came from anywhere else. */
function redirectTo(url: string | null): Response {
  try {
    const target = url ? new URL(url) : null;
    if (target && (target.protocol === "https:" || target.protocol === "http:")) {
      return new Response(null, {
        status: 302,
        headers: { Location: target.toString(), "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
      });
    }
  } catch {
    // Intentional ignore: an unreadable connect page address falls back to the plain page below.
  }
  return returnToGloom();
}

function isAddressInUse(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "EADDRINUSE"
    || /in use/i.test(error instanceof Error ? error.message : "");
}

/** Ports tried before giving up when each one's `::1` side is already taken. */
const PORT_TRIES = 5;

/**
 * Listens on one port on both loopback addresses. The redirect names
 * `localhost`, which a browser may resolve to either, and a port held on one
 * of them only could hand the other to whatever else listens there. So a port
 * whose `::1` side another program holds is never kept: the listener tries
 * another, and throws when none is free on both.
 */
function listenOnLoopback(
  serve: Serve,
  fetch: (request: Request) => Promise<Response> | Response,
): { port: number; servers: Server[] } {
  // A held answer waits on Gloom Cloud's exchange; the default 10 s idle limit could cut it.
  const idleTimeout = Math.ceil(HOLD_MS / 1000) + 30;
  for (let attempt = 1; ; attempt += 1) {
    const ipv4 = serve({ hostname: "127.0.0.1", port: 0, idleTimeout, fetch });
    const port = ipv4.port;
    if (typeof port !== "number" || port <= 0) {
      ipv4.stop(true);
      throw new Error("The sign-in listener got no port.");
    }
    try {
      return { port, servers: [ipv4, serve({ hostname: "::1", port, idleTimeout, fetch })] };
    } catch (error) {
      // No IPv6 loopback on this machine: browsers then reach 127.0.0.1.
      if (!isAddressInUse(error)) return { port, servers: [ipv4] };
      ipv4.stop(true);
      if (attempt >= PORT_TRIES) {
        throw new Error(`No port was free on both loopback addresses after ${PORT_TRIES} tries.`, { cause: error });
      }
    }
  }
}

/**
 * Starts a listener for one sign-in. It answers only requests that carry a
 * sign-in answer: anything else (a favicon, someone opening the address by
 * hand) gets a 404 and changes nothing. The path is not checked: the state is
 * what ties an answer to this sign-in.
 */
export function startLoopbackListener(serve: Serve = (options) => Bun.serve(options)): BrokerLoopbackListener {
  let expected: string | null = null;
  let taken = false;
  let closed = false;
  /** The browser that brought the newest answer, waiting for it to be taken, then released. */
  let held: { answer: BrokerSignInAnswer; respond(response: Response): void } | null = null;
  const waiters = new Set<() => void>();

  const wake = () => {
    for (const waiter of waiters) waiter();
    waiters.clear();
  };

  const settleHeld = (response: Response) => {
    held?.respond(response);
    held = null;
  };

  const fetch = (request: Request): Response | Promise<Response> => {
    const params = new URL(request.url).searchParams;
    if (!params.has("code") && !params.has("error") && !params.has("state")) {
      return page(404, t("This address only takes a broker's sign-in answer for Gloom."));
    }
    if (taken || closed) return page(409, t("This sign-in has already finished. Return to Gloom."));
    const answer = readSignInAnswer(params);
    if (!answer) return page(400, t("This is not a sign-in answer Gloom can use. Start again from Gloom."));
    // Before the first take nothing says which state is this sign-in's, and
    // the link that brings it back has not been shown yet: no answer is held.
    if (expected === null || answer.state !== expected) {
      return page(400, t("This answer belongs to another sign-in. Use the newest link Gloom shows."));
    }
    const { promise, resolve } = Promise.withResolvers<Response>();
    // A newer answer replaces one nobody took yet: the browser's own retry.
    settleHeld(page(409, t("A newer answer replaced this one. Return to Gloom.")));
    let timer: ReturnType<typeof setTimeout> | undefined;
    held = {
      answer,
      respond(response) {
        clearTimeout(timer);
        resolve(response);
      },
    };
    const mine = held;
    timer = setTimeout(() => {
      if (held === mine) held = null;
      mine.respond(returnToGloom());
    }, HOLD_MS);
    wake();
    return promise;
  };

  const { port, servers } = listenOnLoopback(serve, fetch);
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(lifetime);
    settleHeld(returnToGloom());
    wake();
    // Not forced: a browser just released still gets its answer.
    for (const server of servers) server.stop();
  };
  const lifetime = setTimeout(close, LISTENER_LIFETIME_MS);
  (lifetime as { unref?: () => void }).unref?.();

  const claim = (state: string): BrokerSignInAnswer | null => {
    if (!held || taken) return null;
    if (held.answer.state !== state) {
      settleHeld(page(400, t("This answer belongs to another sign-in. Use the newest link Gloom shows.")));
      return null;
    }
    taken = true;
    return held.answer;
  };

  return {
    port,
    async take(state, waitMs) {
      expected = state;
      const now = claim(state);
      if (now || taken || closed) return now;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          waiters.delete(done);
          resolve();
        }, waitMs);
        const done = () => {
          clearTimeout(timer);
          resolve();
        };
        waiters.add(done);
      });
      return closed ? null : claim(state);
    },
    release(url) {
      if (taken) settleHeld(redirectTo(url));
    },
    close,
  };
}

/**
 * Where listeners run. The terminal and the desktop's Bun process listen
 * themselves; the desktop view goes through its Bun process. Listeners are
 * named by an id so a view can hold one across calls.
 */
export interface BrokerLoopbackHost {
  listen(): Promise<{ id: string; port: number }>;
  take(id: string, state: string, waitMs: number): Promise<BrokerSignInAnswer | null>;
  release(id: string, url: string | null): Promise<void>;
  close(id: string): Promise<void>;
}

/** Listeners in this process, by id. */
function createLocalLoopbackHost(start: () => BrokerLoopbackListener = () => startLoopbackListener()): BrokerLoopbackHost {
  const listeners = new Map<string, BrokerLoopbackListener>();
  let next = 0;
  const find = (id: string) => listeners.get(id) ?? null;
  return {
    async listen() {
      const listener = start();
      const id = `listener-${++next}`;
      listeners.set(id, listener);
      return { id, port: listener.port };
    },
    async take(id, state, waitMs) {
      return await find(id)?.take(state, Math.max(0, Math.min(waitMs, 30_000))) ?? null;
    },
    async release(id, url) {
      find(id)?.release(url);
    },
    async close(id) {
      find(id)?.close();
      listeners.delete(id);
    },
  };
}

/** The same calls, run elsewhere: the desktop view sends them to its Bun process. */
export function remoteLoopbackHost(
  invoke: (operationId: keyof BrokerLoopbackHost, payload: Record<string, unknown>) => Promise<unknown>,
): BrokerLoopbackHost {
  return {
    listen: async () => await invoke("listen", {}) as { id: string; port: number },
    take: async (id, state, waitMs) => await invoke("take", { id, state, waitMs }) as BrokerSignInAnswer | null,
    release: async (id, url) => { await invoke("release", { id, url }); },
    close: async (id) => { await invoke("close", { id }); },
  };
}

let installedHost: BrokerLoopbackHost | null = null;
let localHost: BrokerLoopbackHost | null = null;

/** A renderer that cannot listen itself installs how to at startup, as the desktop view does. */
export function setBrokerLoopbackHost(host: BrokerLoopbackHost | null): void {
  installedHost = host;
}

/** Listeners in this process; only under Bun, which can listen. */
export function localBrokerLoopbackHost(): BrokerLoopbackHost | null {
  if (typeof Bun === "undefined") return null;
  localHost ??= createLocalLoopbackHost();
  return localHost;
}

/** Where this renderer's listeners run, or null where none can (the web app). */
export function getBrokerLoopbackHost(): BrokerLoopbackHost | null {
  return installedHost ?? localBrokerLoopbackHost();
}

/** Closes a listener, best effort: it also stops by itself after a link's lifetime. */
export function closeLoopbackListener(host: BrokerLoopbackHost, id: string): void {
  host.close(id).catch(logFailure("broker-signin", "Closing the sign-in listener failed"));
}
