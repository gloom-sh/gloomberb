import { appendFileSync } from "fs";
import { mkdir, rename } from "fs/promises";
import { join } from "path";
import type { PaneInstanceConfig } from "../../src/types/config";
import { createMarketBatchReplay } from "./market-batch-replay";
import { testAppEnv } from "../test-app-env";
import { evaluate, frames, sleep, waitFor, type Cdp } from "./browser";

/**
 * The real web build in headless Chrome, signed out, for the sweeps that open
 * every function: the layout sweep (layout-sweep.ts) and the UI audit
 * (ui-audit.ts).
 *
 * The page reads Gloom Cloud through a local stand-in for the web app's
 * worker: GETs and the market batch reads go to the public API and are kept
 * under a replay folder for the next run, and every page runs on the first
 * run's clock so the next run asks for the same dates; every write, the live
 * socket and telemetry are refused.
 *
 * An offline replay never reaches upstream: a read it did not keep is
 * answered 503, so a run on a kept snapshot draws the same views every time
 * (the CI checks), and one with no snapshot draws every pane's offline state.
 */

const UPSTREAM = "https://api.gloom.sh";
/** POSTs that only read: the market batches, and a live scan (its watchlist would not fit a URL). */
const READ_POSTS = /^\/api\/market\/(?:[a-z-]+\/batch|scanner\/live)$/;
const REFUSED = /telemetry|crash|usage|analytics|research-activity|\/events|collect|beacon|track|posthog|sentry/i;

export interface CatalogEntry { token: string; paneId: string; argKind?: string | null; argPlaceholder?: string | null; defaultSettings?: Record<string, unknown> }
interface Answer { status: number; type: string; bytes: Uint8Array<ArrayBuffer> }

function keyOf(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 40);
}

async function upstream(url: string, init: RequestInit = {}): Promise<Answer> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(45_000) });
  const type = response.headers.get("content-type") ?? "";
  if (type.includes("event-stream")) return { status: 503, type: "text/plain", bytes: new TextEncoder().encode("No streams") };
  return { status: response.status, type, bytes: new Uint8Array(await response.arrayBuffer()) };
}

interface Replay {
  /** A read the page made before, from disk; otherwise from upstream, kept when it worked. */
  read(label: string, load: () => Promise<Answer>): Promise<Answer>;
  /** Whether `text` came in an answer as it is: raw, or escaped in a JSON string. */
  arrived(text: string): boolean;
  /** The time every page starts at: the first run's, kept with the reads. */
  clock(): Promise<number>;
}

/** The clock of an offline run with no snapshot: a fixed weekday morning, so dated panes ask for the same dates. */
const OFFLINE_CLOCK_MS = Date.UTC(2026, 0, 6, 14, 30);

/** Answered for a read an offline replay did not keep, as the worker answers when Gloom Cloud is down. */
const NOT_KEPT: Answer = { status: 503, type: "text/plain", bytes: new TextEncoder().encode("Not in the replay") };

/**
 * A read as a client asked it before it asked for a payload version
 * (`/api/cloud/debt-maturities?symbol=AAPL&version=2` was
 * `?symbol=AAPL`), or null when it asks for none. A snapshot recorded before
 * the client sent the parameter kept the read without it, and the server it
 * recorded, which predates the version, answered the parameter by ignoring
 * it: the kept answer is the one that server gives. The other parameters
 * keep their order and encoding, so the label is the one the client wrote.
 */
function unversionedRead(label: string): string | null {
  const end = label.indexOf("\n");
  const line = end < 0 ? label : label.slice(0, end);
  const query = line.indexOf("?");
  if (query < 0) return null;
  const params = line.slice(query + 1).split("&");
  const kept = params.filter((param) => !/^version=\d+$/.test(param));
  if (kept.length === params.length) return null;
  return `${line.slice(0, query)}${kept.length ? `?${kept.join("&")}` : ""}${end < 0 ? "" : label.slice(end)}`;
}

export function createReplay(dir: string, { offline = false, stableMarketBatches = false }: { offline?: boolean; stableMarketBatches?: boolean } = {}): Replay {
  const marketBatch = offline && stableMarketBatches ? createMarketBatchReplay(dir) : null;
  /** The text of every answer served this run: a cut string found here arrived cut, the page did not cut it. */
  const served = new Set<string>();
  const remember = (answer: Answer): Answer => {
    if (/json|text|xml/.test(answer.type) && answer.bytes.length < 8_000_000) served.add(new TextDecoder().decode(answer.bytes));
    return answer;
  };
  return {
    async read(label, load) {
      const batch = await marketBatch?.(label);
      if (batch) return remember(batch);
      const kept = async (key: string): Promise<Answer | null> => {
        const file = join(dir, keyOf(key));
        if (!await Bun.file(`${file}.json`).exists()) return null;
        const meta = await Bun.file(`${file}.json`).json();
        return remember({ status: meta.status, type: meta.type, bytes: new Uint8Array(await Bun.file(`${file}.body`).arrayBuffer()) });
      };
      const file = join(dir, keyOf(label));
      const answer = await kept(label);
      if (answer) return answer;
      if (offline) {
        const older = unversionedRead(label);
        return (older && await kept(older)) || NOT_KEPT;
      }
      const fresh = remember(await load().catch((error) => ({ status: 502, type: "text/plain", bytes: new TextEncoder().encode(String(error)) })));
      if (fresh.status < 500 && fresh.status !== 429) {
        await mkdir(dir, { recursive: true });
        // Whole files or none: another page or process may read the same answer while this one keeps it.
        await writeWhole(`${file}.body`, fresh.bytes);
        await writeWhole(`${file}.json`, JSON.stringify({ status: fresh.status, type: fresh.type, label }));
      }
      return fresh;
    },
    arrived(text) {
      if (text.length < 8) return false;
      const escaped = JSON.stringify(text).slice(1, -1);
      for (const body of served) if (body.includes(text) || body.includes(escaped)) return true;
      return false;
    },
    // A pane asks for dates from the clock (an options chain's expiries, a
    // week's calendar), so on a later day a replay would ask for dates it
    // never kept and draw an empty state instead of the pane.
    async clock() {
      const file = Bun.file(join(dir, "clock.json"));
      if (await file.exists()) return (await file.json()).ms;
      // With nothing kept, an offline run still needs one clock for every page: a fixed one.
      if (offline) return OFFLINE_CLOCK_MS;
      const ms = Date.now();
      await mkdir(dir, { recursive: true });
      await Bun.write(file, JSON.stringify({ ms, iso: new Date(ms).toISOString() }));
      return ms;
    },
  };
}

async function writeWhole(path: string, data: string | Uint8Array): Promise<void> {
  const partial = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.partial`;
  await Bun.write(partial, data);
  await rename(partial, path);
}

/**
 * What answers the page's live socket (`/api/cloud/ws`) when a run wants
 * quotes streaming: Gloom Cloud's own, or frames kept from it. Without one
 * the socket is refused.
 */
export interface SocketStandIn {
  open(socket: PageSocket): void;
  message(socket: PageSocket, text: string): void;
  close(socket: PageSocket): void;
}

/** The page's end of the live socket, as a stand-in sees it. */
interface PageSocket {
  send(text: string): void;
  close(): void;
  data: Record<string, unknown>;
}

/** The web build in `dist`, with /api and the plugin proxy answered as the worker would for a signed-out visitor. */
export function serveWebApp(dist: string, replay: Replay, { socket }: { socket?: SocketStandIn } = {}): { url: string; stop(): void } {
  const server = Bun.serve<Record<string, unknown>, never>({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 120,
    websocket: {
      open: (ws) => socket?.open(ws as unknown as PageSocket),
      message: (ws, message) => socket?.message(ws as unknown as PageSocket, typeof message === "string" ? message : new TextDecoder().decode(message)),
      close: (ws) => socket?.close(ws as unknown as PageSocket),
    },
    async fetch(request, bun) {
      const url = new URL(request.url);
      const target = `${url.pathname}${url.search}`;
      if (socket && url.pathname === "/api/cloud/ws") {
        if (bun.upgrade(request, { data: {} })) return undefined;
        return new Response("Expected a websocket", { status: 400 });
      }
      if (url.pathname.startsWith("/api/")) {
        const body = request.method === "POST" ? await request.text() : "";
        const isRead = request.method === "GET" || (request.method === "POST" && READ_POSTS.test(url.pathname));
        if (!isRead || REFUSED.test(url.pathname) || url.pathname === "/api/cloud/ws") return new Response("Refused in the sweep", { status: 503 });
        const answer = await replay.read(`${request.method} ${target}\n${body}`, () => upstream(`${UPSTREAM}${target.slice(4)}`, {
          method: request.method,
          headers: body ? { "content-type": "application/json" } : {},
          body: body || undefined,
        }));
        return new Response(answer.status === 204 ? null : answer.bytes, { status: answer.status, headers: answer.type ? { "content-type": answer.type } : {} });
      }
      if (url.pathname === "/http-proxy") {
        const envelope = await request.json().catch(() => null) as { url?: string; init?: { method?: string } } | null;
        if (!envelope?.url || (envelope.init?.method ?? "GET").toUpperCase() !== "GET" || REFUSED.test(envelope.url)) {
          return Response.json({ error: "Refused in the sweep" }, { status: 403 });
        }
        const answer = await replay.read(`PROXY ${envelope.url}`, async () => {
          const response = await fetch(envelope.url!, { signal: AbortSignal.timeout(45_000) });
          const headers: Record<string, string> = {};
          response.headers.forEach((value, name) => { if (name !== "set-cookie") headers[name] = value; });
          const wrapped = { status: response.status, statusText: response.statusText, headers, body: await response.text() };
          return { status: 200, type: "application/json", bytes: new TextEncoder().encode(JSON.stringify(wrapped)) };
        });
        return new Response(answer.bytes, { status: answer.status, headers: { "content-type": answer.type } });
      }
      const file = Bun.file(join(dist, url.pathname.slice(1)));
      if (!url.pathname.includes("..") && url.pathname !== "/" && await file.exists()) return new Response(file);
      return new Response(Bun.file(join(dist, "index.html")), { headers: { "content-type": "text/html; charset=utf-8" } });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/`, stop: () => server.stop(true) };
}

/**
 * The page's live socket joined to Gloom Cloud's, signed out, as the web app
 * has it: quotes stream at the market's pace. With `record`, every frame
 * Gloom Cloud sends is kept there, one JSON line each with when it came, for
 * `replaySocket`.
 */
export function liveSocket(record?: string): SocketStandIn {
  const upstreams = new Map<PageSocket, { socket: WebSocket; pending: string[] }>();
  return {
    open(page) {
      const socket = new WebSocket(`${UPSTREAM.replace(/^http/, "ws")}/cloud/ws`, { headers: { origin: "https://term.gloom.sh" } } as unknown as string[]);
      const link = { socket, pending: [] as string[] };
      upstreams.set(page, link);
      socket.onopen = () => { for (const text of link.pending.splice(0)) socket.send(text); };
      socket.onmessage = (event) => {
        const text = String(event.data);
        page.send(text);
        if (record) appendFileSync(record, `${JSON.stringify({ t: Date.now(), frame: text })}\n`);
      };
      socket.onclose = () => page.close();
    },
    message(page, text) {
      const link = upstreams.get(page);
      if (!link) return;
      if (link.socket.readyState === WebSocket.OPEN) link.socket.send(text);
      else link.pending.push(text);
    },
    close(page) {
      upstreams.get(page)?.socket.close();
      upstreams.delete(page);
    },
  };
}

/**
 * Plays frames `liveSocket` kept to each page that connects, at the pace they
 * came, from the start and again once they run out: the market's flow, the
 * same for every checkout. A ping is answered.
 */
export async function replaySocket(file: string): Promise<SocketStandIn> {
  const kept = (await Bun.file(file).text()).trim().split("\n").map((line) => JSON.parse(line) as { t: number; frame: string });
  const ready = kept.find((entry) => entry.frame.includes('"type":"ready"'));
  const stream = kept.filter((entry) => /"type":"market\.quotes?"/.test(entry.frame));
  if (!ready || stream.length === 0) throw new Error(`${file} has no ready frame or no quotes`);
  const first = stream[0]!.t;
  const span = stream[stream.length - 1]!.t - first + 1_000;
  const timers = new Map<PageSocket, ReturnType<typeof setTimeout>>();
  return {
    open(page) {
      page.send(ready.frame);
      const began = performance.now();
      let index = 0;
      let loop = 0;
      const next = () => {
        const entry = stream[index]!;
        timers.set(page, setTimeout(() => {
          page.send(entry.frame);
          index += 1;
          if (index === stream.length) {
            index = 0;
            loop += 1;
          }
          next();
        }, Math.max(0, began + loop * span + entry.t - first - performance.now())));
      };
      next();
    },
    message(page, text) {
      if (text.includes('"type":"ping"')) page.send(JSON.stringify({ type: "pong" }));
    },
    close(page) {
      clearTimeout(timers.get(page));
      timers.delete(page);
    },
  };
}

/** Reads the web app makes straight from another site (the release feed) go through the same replay. */
export async function routeDirectReads(cdp: Cdp, replay: Pick<Replay, "read">): Promise<void> {
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "https://*" }] });
  cdp.on("Fetch.requestPaused", async (event: any) => {
    const { requestId, request } = event;
    if (request.method === "OPTIONS") {
      await cdp.send("Fetch.fulfillRequest", { requestId, responseCode: 204, responseHeaders: [{ name: "access-control-allow-origin", value: "*" }, { name: "access-control-allow-headers", value: "*" }] }).catch(() => {});
      return;
    }
    if (request.method !== "GET" || REFUSED.test(request.url)) {
      await cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(() => {});
      return;
    }
    const answer = await replay.read(`DIRECT ${request.url}`, () => upstream(request.url, { headers: { accept: request.headers?.Accept ?? "*/*" } }))
      .catch(() => NOT_KEPT);
    await cdp.send("Fetch.fulfillRequest", {
      requestId,
      responseCode: answer.status,
      responseHeaders: [{ name: "content-type", value: answer.type || "application/octet-stream" }, { name: "access-control-allow-origin", value: "*" }],
      body: Buffer.from(answer.bytes).toString("base64"),
    }).catch(() => {});
  });
}

/** Saved settings a sweep can give the page beyond its layout: the theme, or onboarding left to run. */
/** A ticker a seeded workspace holds: its listing, and the watchlists it is on. */
interface SeedTicker { ticker: string; exchange: string; currency: string; name: string; assetCategory?: string; watchlists?: string[] }

export interface SeedOptions {
  theme?: string;
  onboardingComplete?: boolean;
  /** Use the recording instant for numerical valuation, without freezing timers or animation frames. */
  fixedClock?: boolean;
  /** Connections measures the replay, not the recorded upstream service's latency. Use an instantaneous replay clock there. */
  instantaneousReplay?: boolean;
  /** Clear the saved market-data database as well as local storage before an independent picture. */
  freshResources?: boolean;
  /** The tickers the workspace holds instead of the starter watchlist; each is on the default watchlist unless it says. */
  tickers?: SeedTicker[];
}

/** A fresh workspace each load: one layout, onboarding done, usage and crash reports off, and the sweep's clock. */
export function seedScript(layout: object, clockMs: number, focused?: string, options: SeedOptions = {}): string {
  const config = {
    layouts: [{ name: "Sweep", layout, ...(focused ? { focusedPaneId: focused } : {}) }],
    activeLayoutIndex: 0,
    layout,
    onboardingComplete: options.onboardingComplete ?? true,
    telemetry: { crashReports: false, usage: false },
    ...(options.theme ? { theme: options.theme } : {}),
  };
  return `(() => {
  const RealDate = Date, startedAt = RealDate.now(), now = () => ${clockMs}${options.fixedClock ? "" : " + (RealDate.now() - startedAt)"};
  globalThis.Date = class extends RealDate { constructor(...args) { if (args.length === 0) super(now()); else super(...args); } static now() { return now(); } };
})();${options.instantaneousReplay ? "\nperformance.now = () => 0;" : ""}
localStorage.clear(); localStorage.setItem("gloomberb.web.config.v1", ${JSON.stringify(JSON.stringify(config))});${
  options.tickers ? ` localStorage.setItem("gloomberb.web.tickers.v1", ${JSON.stringify(JSON.stringify(seededTickers(options.tickers)))});` : ""}`;
}

/** Seeded tickers as the web app keeps them (BROWSER_STORAGE_KEYS.tickers): their metadata by symbol. */
function seededTickers(tickers: SeedTicker[]): Record<string, object> {
  return Object.fromEntries(tickers.map(({ watchlists = ["watchlist"], ...listing }) => [listing.ticker.toUpperCase(), {
    ...listing, portfolios: [], watchlists, positions: [], broker_contracts: [], custom: {}, tags: [],
  }]));
}

export async function loadLayout(cdp: Cdp, url: string, replay: Replay, layout: object, focused?: string, options?: SeedOptions): Promise<void> {
  if (options?.freshResources) {
    const blank = cdp.once("Page.loadEventFired");
    await cdp.send("Page.navigate", { url: "about:blank" });
    await blank;
    await cdp.send("Storage.clearDataForOrigin", { origin: new URL(url).origin, storageTypes: "indexeddb" });
  }
  const { identifier } = await cdp.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", { source: seedScript(layout, await replay.clock(), focused, options) });
  const loaded = cdp.once("Page.loadEventFired", 60_000);
  await cdp.send("Page.navigate", { url });
  await loaded;
  await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
}

/** The shard a function belongs to: by its token, so adding a function moves no other. */
export function shardOf(token: string, count: number): number {
  return Number.parseInt(new Bun.CryptoHasher("sha1").update(token).digest("hex").slice(0, 8), 16) % count;
}

/**
 * Until nothing in `scope` has changed for `quietMs`, at most `maxMs`.
 * Waits `minFrames` animation frames first so React layout effects flush, then
 * watches DOM mutations directly inside the page with a debounced timer to avoid
 * polling overshoot and repeated CDP roundtrips. While a loading spinner is
 * still visible inside `scope`, extends the quiet window to `loadingQuietMs` so
 * short retry backoffs (e.g. offline 503 retries) finish rendering before the
 * view is measured.
 */
export async function settle(
  cdp: Cdp,
  scope: string,
  quietMs = 800,
  maxMs = 9_000,
  { minFrames = 2, loadingQuietMs = Math.max(quietMs, 1_200) }: { minFrames?: number; loadingQuietMs?: number } = {},
): Promise<void> {
  await evaluate(
    cdp,
    `new Promise((resolve) => {
      let done = false;
      let quietTimer = null;
      let maxTimer = null;
      let root = null;
      const LOADING_SELECTOR = "[data-gloom-status=loading], [data-gloom-ui=spinner]";
      const finish = () => {
        if (done) return;
        done = true;
        if (quietTimer !== null) clearTimeout(quietTimer);
        if (maxTimer !== null) clearTimeout(maxTimer);
        window.__settle?.disconnect();
        window.__settle = null;
        resolve(true);
      };
      const arm = () => {
        if (quietTimer !== null) clearTimeout(quietTimer);
        const target = document.querySelector(${JSON.stringify(scope)}) ?? root ?? document.body;
        const loading = !!target?.querySelector(LOADING_SELECTOR);
        quietTimer = setTimeout(finish, loading ? ${loadingQuietMs} : ${quietMs});
      };
      const start = () => {
        window.__settle?.disconnect();
        root = document.querySelector(${JSON.stringify(scope)}) ?? document.body ?? document.documentElement;
        window.__settle = new MutationObserver(() => { arm(); });
        window.__settle.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
        maxTimer = setTimeout(finish, ${maxMs});
        arm();
      };
      let left = ${Math.max(0, Math.floor(minFrames))};
      const tick = () => (--left <= 0 ? start() : requestAnimationFrame(tick));
      if (left <= 0) start();
      else requestAnimationFrame(tick);
    })`,
    maxMs + 5_000,
  );
}

export async function key(cdp: Cdp, keyName: string, code: string, keyCode: number, modifiers = 0, text?: string): Promise<void> {
  await cdp.send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key: keyName, code, windowsVirtualKeyCode: keyCode, modifiers, ...(text ? { text } : {}) });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: keyName, code, windowsVirtualKeyCode: keyCode, modifiers });
}

/** Types `query` into the command bar (Ctrl+P) and runs it. */
export async function runCommand(
  cdp: Cdp,
  query: string,
  { submit = true, offline = false }: { submit?: boolean; offline?: boolean } = {},
): Promise<void> {
  await key(cdp, "p", "KeyP", 80, 2);
  await waitFor<boolean>(
    cdp,
    `(() => {
      const panel = document.querySelector("[data-gloom-role=command-bar-panel]");
      const active = document.activeElement;
      return !!panel && !!active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA");
    })()`,
    offline ? 1_500 : 3_000,
  );
  for (const char of query) await key(cdp, char, "", 0, 0, char);
  if (query.length > 0) {
    await waitFor<boolean>(
      cdp,
      `(() => {
        const active = document.activeElement;
        return !!active && "value" in active && active.value === ${JSON.stringify(query)};
      })()`,
      500,
    );
  }
  if (offline) {
    if (submit) {
      await settle(cdp, "[data-gloom-role=command-bar-panel]", 80, 1_000);
    } else {
      // Allow command-bar search provider and theme preview debounces to settle before measuring open results.
      await sleep(350);
      await settle(cdp, "[data-gloom-role=command-bar-panel]", 150, 1_500);
    }
  } else {
    await sleep(900);
  }
  if (submit) await key(cdp, "Enter", "Enter", 13);
}

/** What a function is opened on through the command bar: a company, two, or nothing. */
export function argument(entry: CatalogEntry): string {
  // A function on one company that also takes several (INS: its placeholder is a ticker) is pictured on one.
  if (entry.argKind === "ticker" || entry.argPlaceholder === "ticker") return "AAPL";
  if (entry.argKind === "tickers" || entry.argKind === "symbol-list") return "AAPL,MSFT";
  return "";
}

const EMPTY_LAYOUT = { dockRoot: null, instances: [], floating: [], detached: [] };

/** The pane a function opens through the command bar, as the app saves it. */
export async function discover(
  cdp: Cdp,
  url: string,
  replay: Replay,
  entry: CatalogEntry,
  { offline = false }: { offline?: boolean } = {},
): Promise<Record<string, unknown> | null> {
  await loadLayout(cdp, url, replay, EMPTY_LAYOUT);
  await waitFor<boolean>(
    cdp,
    `!!document.querySelector("[data-gloom-role=header-command-prompt]")`,
    offline ? 3_000 : 6_000,
  );
  await frames(cdp, 2);
  await runCommand(cdp, `${entry.token} ${argument(entry)}`.trim(), { offline });
  await waitFor<boolean>(
    cdp,
    `!!document.querySelector(${JSON.stringify(`[data-gloom-pane-id^="${entry.paneId}:"]`)}) || !!document.querySelector("[data-gloom-pane-id]")`,
    offline ? 1_200 : 2_000,
  );
  if (offline) await frames(cdp, 2);
  else await sleep(300);
  await evaluate(cdp, `window.dispatchEvent(new Event("pagehide"))`);
  await waitFor<boolean>(
    cdp,
    `(() => {
      try {
        const config = JSON.parse(localStorage.getItem("gloomberb.web.config.v1") ?? "{}");
        return (config.layouts?.[config.activeLayoutIndex ?? 0]?.layout?.instances?.length ?? 0) > 0;
      } catch {
        return false;
      }
    })()`,
    offline ? 300 : 600,
  );
  const config = JSON.parse(await evaluate<string>(cdp, `localStorage.getItem("gloomberb.web.config.v1")`) ?? "{}");
  const instances = (config.layouts?.[config.activeLayoutIndex ?? 0]?.layout?.instances ?? []) as Array<Record<string, unknown>>;
  const instance = instances.find((item) => item.paneId === entry.paneId) ?? instances[0];
  if (!instance) return null;
  const { placementMemory: _memory, ...rest } = instance;
  return rest;
}

/** The instance a function's pane opens as when the command bar did not open one. */
export function fallbackInstance(entry: CatalogEntry) {
  return {
    instanceId: `${entry.paneId}:sweep`,
    paneId: entry.paneId,
    binding: argument(entry) ? { kind: "fixed", symbol: "AAPL" } : { kind: "none" },
    ...(entry.defaultSettings ? { settings: entry.defaultSettings } : {}),
  } satisfies PaneInstanceConfig;
}

export async function shot(cdp: Cdp, scope: string | null, file: string, format: "jpeg" | "png" = "jpeg"): Promise<void> {
  const rect = scope ? await evaluate<{ x: number; y: number; width: number; height: number } | null>(cdp, `(() => { const r = document.querySelector(${JSON.stringify(scope)})?.getBoundingClientRect(); return r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null; })()`) : null;
  const { data } = await cdp.send<{ data: string }>("Page.captureScreenshot", { format, ...(format === "jpeg" ? { quality: 70 } : {}), ...(rect ? { clip: { ...rect, scale: 1 } } : {}) });
  await Bun.write(file, Buffer.from(data, "base64"));
}

/**
 * Every function in the catalog, from the CLI of the checkout at `root`. The variable adds the panes `catalog`
 * leaves out for a user (a team's page, the unread inbox) under their template ids, as an older checkout lists
 * them, so the audits keep picturing them and a base and a head compare them under one name; an older checkout
 * ignores it. A function `catalog` lists by a new name (`x-feed` for `twitter-feed-pane`) is pictured under it.
 */
export function readCatalog(root: string, home: string): CatalogEntry[] {
  const env = testAppEnv({ GLOOMBERB_HOME: home, GLOOMBERB_CATALOG_APP_PANES: "1" });
  const listed = Bun.spawnSync(["bun", "src/cli/entry.ts", "catalog", "--all", "--json"], { cwd: root, env });
  return JSON.parse(listed.stdout.toString()).data as CatalogEntry[];
}
