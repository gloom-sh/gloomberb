import type { ScannerCapture } from "../plugins/builtin/shared/scanner-capture";
import type { TapeCapture } from "../plugins/builtin/equities/time-sales/snapshot-client";
import { randomBytes, timingSafeEqual } from "crypto";
import { join } from "path";
import { clearShotLeftovers } from "./shot-leftovers";
import { SHOT_FOLDER, SHOT_PROFILE, withShotTempDir } from "./shot-temp-dir";
import { quoteFailureEvidence } from "../sources/provider-errors";
import { encodeQuoteBatch, encodeRpcValue } from "../renderers/electrobun/shared/rpc-codec";
import type { AppConfig } from "../types/config";
import type { ChartResolutionResult } from "../time-series/types";
import type { PricePoint, TickerFinancials } from "../types/financials";
import type { ManualChartResolution } from "../time-series/resolution";
import type { SnapshotMarketData } from "../market-data/snapshot-provider";
import type { InstrumentRef } from "../market-data/request-types";
import type { TickerRecord } from "../types/ticker";
import type { BrokerAccount } from "../types/trading";
import type { PaneRuntimeState } from "../core/state/app/state";
import type { DatedObservation } from "../plugins/builtin/macro/market-valuation/series";
import type { DesktopExternalPluginBundle } from "../renderers/electrobun/shared/protocol";
import type { HttpProxyRequestEnvelope, HttpProxyResponseEnvelope } from "../utils/http-proxy-response";
import { retrievedAtOf, savedCopyAt, savedCopyShownAt } from "../data/saved-copies";
import {
  SHOT_API_PROXY_PREFIX,
  SHOT_API_SOCKET_PATH,
  SHOT_HTTP_BRIDGE_PATH,
  SHOT_MARKET_BRIDGE_PATH,
  type ShotApiSocketRead,
  type ShotApiSocketReply,
  type ShotMarketSocketCall,
} from "./desktop-pane-shot-routes";
import { ApiRequestError } from "../api-client/errors";
import { renderElectrobunViewHtml } from "../renderers/dom/build-assets";
import { loadShotView, SHOT_VIEW_SCRIPT, SHOT_VIEW_STYLESHEET, type ShotViewFiles } from "./desktop-pane-shot-view";
import { errorMessage } from "../utils/errors";
import { logFailure } from "../utils/log-failure";
import { openShotPage } from "./desktop-pane-shot-browser";
import { type DesktopPaneShotApiProxy, proxyShotApiRequest } from "./desktop-pane-shot-api";
import { type ShotStatusLine, capturePageScreenshot } from "./desktop-pane-shot-capture";
import type { DesktopPaneShotRenderResult } from "./desktop-pane-shot-state";

export interface DesktopPaneShotIntradayHistory {
  target?: InstrumentRef;
  symbol: string;
  exchange: string;
  rangePreset: "1D" | "1W";
  resolution: ManualChartResolution;
  requestedSession: string | null;
  sessionDates: string[];
  points: PricePoint[];
  bufferedPoints?: PricePoint[];
  start: string | null;
  end: string | null;
  unavailableReason: string | null;
}

export interface DesktopPaneShotPayload {
  config: AppConfig;
  deviceState?: Array<{ pluginId: string; key: string; value: unknown }>;
  /** Identity of the host provider serving bridged market requests. */
  marketDataProviderId?: string;
  paneId: string;
  widthCells: number;
  heightCells: number;
  widthPx: number;
  heightPx: number;
  /** Chrome device scale factor; 2 keeps text crisp, higher values zoom the layout. */
  deviceScaleFactor?: number;
  /** Label drawn at the right edge of the pane title bar; null draws nothing. */
  watermark?: string | null;
  /** The pane footer keeps a row for the capture's dated status line, filled once the pane has loaded. */
  statusLine?: boolean;
  /** A DES overview report tracks its deferred snapshot explicitly, rather than settling like a screenshot. */
  readTickerReport?: boolean;
  /** The zone every time reads in: a picture's the zone the reader set, else UTC; a report's the CLI's (readerClockZone). */
  readerClockZone?: string;
  /**
   * A report reads every column of a table, the ones past its right edge too: no table leaves a column
   * out for width, as a picture's does (`DataTableProps.columnDropOrder`).
   */
  everyColumn?: boolean;
  /**
   * The tallest the capture may grow, in cells, to show every row its tables scroll past or all the text
   * its reader scrolls past.
   */
  maxHeightCells?: number;
  /** The `data-gloom-role`s of the scrolling boxes the capture grows to fit; the tables' bodies when absent. */
  fitRoles?: string[];
  /**
   * The tallest the capture may grow, in cells, to show a chart the bottom edge of a scrolling body cuts
   * (growToShowCutCharts).
   */
  fitChartsHeightCells?: number;
  tickers: TickerRecord[];
  /** Broker accounts as last synced, by profile, so a broker portfolio shows its equity and cash. */
  brokerAccounts?: Record<string, BrokerAccount[]>;
  financials: Array<[string, TickerFinancials]>;
  valuationFx?: Array<{ currency: string; first: string; asOf: string; closes: Array<[string, number]> }>;
  instrumentFinancials?: SnapshotMarketData["instrumentFinancials"];
  historyVariants?: SnapshotMarketData["historyVariants"];
  intradayHistories: DesktopPaneShotIntradayHistory[];
  optionsChains: NonNullable<SnapshotMarketData["optionsChains"]>;
  tapeSnapshots?: TapeCapture[];
  /** What each scanner pane's feed answered the capture process, which the page replays since its own socket cannot ask. */
  scannerSnapshots?: ScannerCapture[];
  /** Rows of a list whose read failed: shown without figures, and named on the capture's status line. */
  unreadRows?: string[];
  /** Why each of `unreadRows` did not load, as the source answered. */
  unreadReasons?: Record<string, string>;
  valuationSeries: Array<[string, DatedObservation[]]>;
  statSeries: Array<[string, DatedObservation[]]>;
  chartModel?: ChartResolutionResult;
  paneState: Record<string, PaneRuntimeState>;
  /** Installed plugins compiled for the browser, the same way the desktop view receives them. */
  externalPlugins?: DesktopExternalPluginBundle[];
}

/** The page renders panes that fetch their own data. */
export interface DesktopPaneShotBridge {
  marketData(operation: string, args: unknown[]): Promise<unknown>;
  /** `signal` ends the read when the page gives up on it (its own deadline), so it holds nothing past that. */
  httpFetch(request: HttpProxyRequestEnvelope, signal?: AbortSignal): Promise<HttpProxyResponseEnvelope>;
}

const SHOT_MODE_CSS = [
  "[data-gloom-role='composite-chart-toolbar']",
  "[data-gloom-role='chart-series-quick-add']",
  "[data-gloom-role='pane-close']",
  "[data-gloom-role='resize-handle']",
].join(", ") + " { display: none !important; }\n"
  // The pane fills the viewport and has rounded corners.
  + "html, body, #root { background: transparent !important; }\n"
  + "[data-gloom-role='pane-window'][data-floating='true'] { box-shadow: none !important; }\n"
  // Sits where the hidden close button was: one cell high, right-aligned in the title bar.
  + "[data-gloom-role='shot-watermark'] { position: fixed; top: 1px; right: 10px; height: var(--cell-h);"
  + " line-height: var(--cell-h); font-size: 12px; letter-spacing: 0.02em; color: var(--gloom-text-dim, #888);"
  + " pointer-events: none; z-index: 1000; }";

const DEFAULT_DEVICE_SCALE_FACTOR = 2;

/**
 * Starts building the capture's page while its data is read: the build is the same for every capture,
 * and `renderDesktopPaneScreenshot` waits on it.
 */
export function prepareDesktopPaneShotView(): void {
  loadShotView().catch(() => { /* Intentional ignore: the render loads the view again and reports its failure. */ });
}

export async function renderDesktopPaneScreenshot(
  payload: DesktopPaneShotPayload,
  apiProxy: DesktopPaneShotApiProxy,
  options: { captureImage?: boolean; bridge?: DesktopPaneShotBridge; statusLine?: ShotStatusLine } = {},
): Promise<DesktopPaneShotRenderResult & { image?: Uint8Array }> {
  const captureImage = options.captureImage !== false;
  // Beside the capture, which it neither delays nor outlives: what it has not reached is left to the next one.
  const clearing = new AbortController();
  clearShotLeftovers(clearing.signal).catch(logFailure("cli.screenshot", "Clear earlier captures' temporary folders failed"));
  return withShotTempDir(SHOT_FOLDER, async (tempDir) => {
    const view = loadShotView();
    if (captureImage) await view;
    const opening = openShotPage({
      widthPx: payload.widthPx,
      heightPx: payload.heightPx,
      userDataDir: join(tempDir, SHOT_PROFILE),
    });
    const [prepared, opened] = await Promise.allSettled([view, opening]);
    if (opened.status === "rejected") throw prepared.status === "rejected" ? prepared.reason : opened.reason;
    const browser = opened.value;
    try {
      if (prepared.status === "rejected") throw prepared.reason;
      const files = prepared.value;
      const server = serveShotPage(files, shotPageHtml(files, payload), apiProxy, options.bridge ?? null);
      try {
        return await capturePageScreenshot(browser, {
          url: server.url,
          widthPx: payload.widthPx,
          heightPx: payload.heightPx,
          heightCells: payload.heightCells,
          deviceScaleFactor: payload.deviceScaleFactor ?? DEFAULT_DEVICE_SCALE_FACTOR,
          captureImage,
          readTickerReport: payload.readTickerReport,
          statusLine: payload.statusLine ? options.statusLine : undefined,
          ...(payload.maxHeightCells ? {
            fitRows: {
              heightCells: payload.heightCells,
              maxHeightCells: payload.maxHeightCells,
              roles: payload.fitRoles ?? ["data-table-body-scroll"],
            },
          } : {}),
          ...(payload.fitChartsHeightCells ? { fitCharts: { heightCells: payload.heightCells, maxHeightCells: payload.fitChartsHeightCells } } : {}),
        });
      } finally {
        server.stop();
      }
    } finally {
      await browser.close();
    }
  }).finally(() => clearing.abort());
}

/** The page for one capture: the shared view, with this capture's pane and data in its bootstrap script. */
function shotPageHtml(view: ShotViewFiles, payload: DesktopPaneShotPayload): string {
  const payloadJson = JSON.stringify(encodeRpcValue(payload)).replace(/</g, "\\u003c");
  return renderElectrobunViewHtml({
    stylesheet: view.get(SHOT_VIEW_STYLESHEET) ?? "",
    entrySrc: `./${SHOT_VIEW_SCRIPT}`,
    title: "Gloom Pane Shot",
    loadingText: "Rendering pane...",
    bootstrapScript: `
      window.__GLOOM_CLI_SHOT_PAYLOAD__ = ${payloadJson};
      (() => {
        // A screenshot cannot be interacted with, so drawing tools, the
        // quick-add input and the close button only add noise to the image.
        const style = document.createElement("style");
        style.textContent = ${JSON.stringify(SHOT_MODE_CSS)};
        document.head.appendChild(style);
        // Same brand mark charts show for in-app pane captures and OS screenshots.
        document.documentElement.setAttribute("data-gloom-screenshot", "true");
        const watermark = ${JSON.stringify(payload.watermark ?? null)};
        if (watermark) {
          const mark = document.createElement("div");
          mark.setAttribute("data-gloom-role", "shot-watermark");
          mark.textContent = watermark;
          document.addEventListener("DOMContentLoaded", () => document.body.appendChild(mark));
        }
      })();
      window.addEventListener("error", (event) => {
        window.__GLOOM_CLI_SHOT_ERROR__ = event.error && event.error.stack ? event.error.stack : String(event.error || event.message);
      });
      window.addEventListener("unhandledrejection", (event) => {
        window.__GLOOM_CLI_SHOT_ERROR__ = event.reason && event.reason.stack ? event.reason.stack : String(event.reason);
      });
`,
  });
}

/** Set once a capture ended with bridged reads still running (`shotLeftReadsBehind`). */
let readsLeftBehind = false;

/**
 * Whether a capture in this process ended while reads its page had stopped
 * waiting for still ran (the quotes a pane streams, past their wait): the
 * command exits once its report is out rather than when the last of them
 * answers, which held a slow `fn OMON` open long after it printed.
 */
export function shotLeftReadsBehind(): boolean {
  return readsLeftBehind;
}

/** A capture's page server: `url` is the page Chrome opens, the only way in. */
export interface ShotServer {
  url: string;
  stop(): void;
}

/**
 * The route a request to the shot server asks for, or null when it is not
 * the capture's own page asking. Any program on this machine and any website
 * open in the user's browser can reach the port, and behind it are the
 * capture's data, reads made with the user's session and fetches made from
 * this machine. So every request must name the server as `127.0.0.1:<port>`
 * (a website that rebinds its own name to this address sends its own name),
 * come from no other origin, and start its path with the secret folder the
 * page was opened at, which nothing but Chrome is given.
 */
function shotRequestRoute(request: Request, port: number | undefined, secret: string): URL | null {
  if (port === undefined) return null;
  const origin = `http://127.0.0.1:${port}`;
  if (request.headers.get("host") !== `127.0.0.1:${port}`) return null;
  const sentFrom = request.headers.get("origin");
  if (sentFrom !== null && sentFrom !== origin) return null;
  const url = new URL(request.url);
  const folder = `/${secret}/`;
  const given = Buffer.from(url.pathname.slice(0, folder.length));
  const expected = Buffer.from(folder);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const route = new URL(url);
  route.pathname = url.pathname.slice(folder.length - 1);
  return route;
}

/**
 * Serves one capture's page under a secret folder made for this run (see
 * `shotRequestRoute`). The page reaches its API proxy, socket and bridges by
 * paths relative to that folder.
 */
export function serveShotPage(
  view: ShotViewFiles,
  html: string,
  apiProxy: DesktopPaneShotApiProxy,
  bridge: DesktopPaneShotBridge | null,
): ShotServer {
  const secret = randomBytes(32).toString("hex");
  // Every read the page has the proxy make ends when the capture does, answered or not: a read through a proxy that
  // never answers must not hold the command's process open after its report is printed.
  const upstream = new AbortController();
  // The bridge's reads run here, and go on when the page stops waiting for one: counted, so the end of the capture knows.
  let bridging = 0;
  const counted: DesktopPaneShotBridge | null = bridge && {
    marketData: (operation, args) => {
      bridging += 1;
      return bridge.marketData(operation, args).finally(() => { bridging -= 1; });
    },
    httpFetch: (request, signal) => bridge.httpFetch(request, signal),
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    fetch(request, server) {
      const url = shotRequestRoute(request, server.port, secret);
      if (!url) return new Response("Forbidden", { status: 403 });
      if (url.pathname === SHOT_API_SOCKET_PATH) {
        // A browser always sends a socket's origin; only the page's own gets here.
        if (request.headers.get("origin") === null) return new Response("Forbidden", { status: 403 });
        return server.upgrade(request, { data: undefined }) ? undefined : new Response("Expected a WebSocket upgrade", { status: 426 });
      }
      if (url.pathname.startsWith(`${SHOT_API_PROXY_PREFIX}/`)) {
        // Also given up when the page stops waiting for it.
        return proxyShotApiRequest(request, url, apiProxy, AbortSignal.any([request.signal, upstream.signal]));
      }
      if (url.pathname === SHOT_MARKET_BRIDGE_PATH || url.pathname === SHOT_HTTP_BRIDGE_PATH) {
        if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
        return url.pathname === SHOT_MARKET_BRIDGE_PATH ? runShotMarketBridge(request, counted) : runShotHttpBridge(request, counted);
      }
      if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
      return serveShotAsset(url, view, html);
    },
    websocket: {
      message(socket, message) {
        void answerShotApiCall(String(message), apiProxy, counted, upstream.signal).then((reply) => replyOverShotSocket(socket, reply));
      },
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/${secret}/`,
    stop: () => {
      if (bridging > 0) readsLeftBehind = true;
      upstream.abort();
      return server.stop(true);
    },
  };
}

/**
 * Sends a call's reply to the page. A socket that drops it (Bun's send gives
 * 0: the socket closed, or its buffer is past the limit) is closed, so the
 * read waiting for it, and every read after it, is made over HTTP instead of
 * holding the capture until it times out.
 */
export function replyOverShotSocket(socket: { send(data: string): number; close(): void }, reply: string): void {
  if (socket.send(reply) === 0) socket.close();
}

/**
 * One call the page sent over its API socket (`SHOT_API_SOCKET_PATH`): a read made as the proxy makes
 * it, with the session the page never holds, or an asset-data operation answered as the market bridge answers it.
 */
export async function answerShotApiCall(
  message: string,
  apiProxy: DesktopPaneShotApiProxy,
  bridge: DesktopPaneShotBridge | null = null,
  signal?: AbortSignal,
): Promise<string> {
  let id = 0;
  try {
    const call = JSON.parse(message) as Partial<ShotApiSocketRead & ShotMarketSocketCall>;
    id = typeof call.id === "number" ? call.id : 0;
    let response: Response;
    if (call.market && typeof call.market === "object") {
      response = await answerShotMarketCall(call.market, bridge);
    } else {
      if (typeof call.path !== "string" || !call.path.startsWith("/") || call.path.startsWith("//")) throw new Error("Not an API path.");
      const url = new URL(`${SHOT_API_PROXY_PREFIX}${call.path}`, "http://127.0.0.1");
      const sent = new Headers(Array.isArray(call.headers) ? call.headers : []);
      response = await proxyShotApiRequest(new Request(url, { headers: sent }), url, apiProxy, signal);
    }
    const body = Buffer.from(await response.arrayBuffer()).toString("base64");
    const headers: Array<[string, string]> = [];
    response.headers.forEach((value, name) => headers.push([name, value]));
    const reply: ShotApiSocketReply = { id, status: response.status, statusText: response.statusText, headers, body };
    return JSON.stringify(reply);
  } catch (error) {
    const reply: ShotApiSocketReply = { id, error: errorMessage(error) };
    return JSON.stringify(reply);
  }
}

async function runShotMarketBridge(
  request: Request,
  bridge: DesktopPaneShotBridge | null,
): Promise<Response> {
  if (!bridge) return Response.json({ ok: false, error: "No market bridge" }, { status: 404 });
  let payload: { operation?: unknown; args?: unknown };
  try {
    payload = await request.json() as typeof payload;
  } catch (error) {
    return Response.json({ ok: false, error: errorMessage(error) });
  }
  return answerShotMarketCall(payload, bridge);
}

/** One asset-data operation run through the bridge, posted (`SHOT_MARKET_BRIDGE_PATH`) or sent over the socket. */
async function answerShotMarketCall(
  payload: { operation?: unknown; args?: unknown },
  bridge: DesktopPaneShotBridge | null,
): Promise<Response> {
  if (!bridge) return Response.json({ ok: false, error: "No market bridge" }, { status: 404 });
  try {
    const operation = typeof payload.operation === "string" ? payload.operation : "";
    const args = Array.isArray(payload.args) ? payload.args : [];
    const data = await bridge.marketData(operation, args);
    // JSON drops the marks of a copy served again: the page is told when it was saved or read, and marks it back.
    const savedAt = savedCopyAt(data) ?? savedCopyShownAt(data);
    const retrievedAt = savedAt == null ? retrievedAtOf(data) : null;
    const quoteFailures = operation === "getQuotesBatch" ? encodeQuoteBatch(data) : undefined;
    return Response.json({ ok: true, data, quoteFailures, ...(savedAt != null ? { savedAt } : {}), ...(retrievedAt != null ? { retrievedAt } : {}) });
  } catch (error) {
    // The service's status goes with its message, as the desktop's bridge sends it: the page tells a 404 (nothing
    // under the key) from a 503 or an auth wall the way the terminal does.
    const answer = error instanceof ApiRequestError && error.status != null ? { status: error.status, retryAfterMs: error.retryAfterMs } : {};
    const evidence = payload.operation === "getQuote" ? quoteFailureEvidence(error) : undefined;
    return Response.json({ ok: false, error: errorMessage(error), ...answer, evidence });
  }
}

async function runShotHttpBridge(
  request: Request,
  bridge: DesktopPaneShotBridge | null,
): Promise<Response> {
  if (!bridge) return Response.json({ ok: false, error: "No HTTP bridge" }, { status: 404 });
  try {
    const payload = await request.json() as HttpProxyRequestEnvelope;
    const data = await bridge.httpFetch(payload, request.signal);
    return Response.json({ ok: true, data });
  } catch (error) {
    return Response.json({ ok: false, error: errorMessage(error) });
  }
}

function serveShotAsset(url: URL, view: ShotViewFiles, html: string): Response {
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return new Response("Bad request", { status: 400 });
  }
  if (pathname === "/" || pathname === "/index.html") {
    return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }
  const path = pathname.replace(/^\/+/, "");
  const body = view.get(path);
  if (body === undefined) return new Response("Not found", { status: 404 });
  // A module script is only run when served as JavaScript.
  const type = path.endsWith(".js") ? "text/javascript" : path.endsWith(".css") ? "text/css" : "text/plain";
  return new Response(body, { headers: { "Content-Type": `${type}; charset=utf-8` } });
}

