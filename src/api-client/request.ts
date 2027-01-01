import { logFailure } from "../utils/log-failure";
import { debugLog } from "../utils/debug-log";
import { httpFetch, isHttpFetchStreaming } from "../utils/http-transport";
import { OperationTimeoutError } from "../utils/async-deadline";
import {
  ApiRequestError,
  parseApiErrorCode,
  parseApiErrorDetails,
  parseApiErrorMessage,
  parseRetryAfterMs,
  type RevisionConflictError,
} from "./errors";
import {
  connectionHealth,
  GLOOM_CLOUD_FRED_CONNECTION_ID,
  GLOOM_CLOUD_HTTP_CONNECTION_ID,
  type ConnectionHealthRegistry,
} from "../core/connection-health";
import { SESSION_COOKIE_NAMES } from "./session-cookie";
import { asDataServiceFailure, DataServiceUnreachableError, isDroppedConnection, isNetworkFailure, markUnanswered } from "../utils/network-failure";
import { listedFuturesSymbol } from "../market-data/futures-board";
import { kindFromListingSyntax } from "../tickers/instrument-kind";
import { BAR_INTERVAL_UNIT_MS, parseBarInterval } from "../time-series/resolution";
import { parsePublicTickerKey } from "../utils/exchanges";
import { futuresListingVenue } from "../utils/futures-generic";

import { DEFAULT_API_URL, getCloudApiBaseUrl } from "./base-url";
import { assertCloudOn, isCloudOff } from "./cloud-switch";

export { DEFAULT_API_URL, getCloudApiBaseUrl };

const requestLog = debugLog.createLogger("cloud-api");

/** Max wait with zero service response before treating the connection as hung/unreachable. */
export const MARKET_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_MARKET_READ_LIMIT_MS = 25_000;
/** Shorter answer deadline for interactive search; slow responses still get the full market read limit. */
const SEARCH_ANSWER_TIMEOUT_MS = 4_000;
/** Reduced answer deadline once the service is known unreachable, until any request succeeds. */
export const UNREACHABLE_REQUEST_TIMEOUT_MS = 3_000;
/** Hedged-read delay: resend repeatable reads on a fresh connection (capped at half the answer deadline). */
const READ_RESEND_AFTER_MS = 3_000;
/** Batch searches intentionally take many seconds; resending would double server work. */
const UNRESENT_READ_PATHS = new Set(["/market/search/batch"]);
const HISTORY_DAY_MS = 24 * 60 * 60_000;

function isIntradayHistoryInterval(interval: string | null): boolean {
  const parsed = parseBarInterval(interval);
  return parsed !== null && parsed.count * BAR_INTERVAL_UNIT_MS[parsed.unit] < HISTORY_DAY_MS;
}

/**
 * Classifies `/market/history` futures targets using existing listing/futures metadata:
 * continuous aliases (`ES=F`), dated contracts (`CLZ26.NYM`, `MGCZ26.CMX`), generics (`CL1`),
 * and listings on futures venues, while excluding non-futures indices such as `DX-Y.NYB`.
 */
function isFuturesHistoryTarget(rawSymbol: string, rawExchange: string): boolean {
  const parsed = parsePublicTickerKey(rawSymbol);
  const symbol = parsed.symbol;
  const exchange = parsed.exchange ?? rawExchange.trim();
  if (!symbol) return false;
  const kind = kindFromListingSyntax(symbol, exchange);
  if (kind === "future") return true;
  if (kind !== null) return false;
  if (symbol.startsWith("DX-Y.")) return false;
  if (futuresListingVenue(symbol, exchange) !== null) return true;
  if (exchange) return false;
  const dot = symbol.lastIndexOf(".");
  const listed = listedFuturesSymbol(dot > 0 ? symbol.slice(0, dot) : symbol);
  return listed !== null && (dot < 0 || listed === symbol);
}

/**
 * Intraday futures history can legitimately take several seconds upstream.
 * Suppress only the speculative hedge resend; real failure retries stay active in `sendRead`.
 */
function isUnhedgedIntradayFuturesHistory(path: string): boolean {
  const queryIndex = path.indexOf("?");
  if (queryIndex < 0) return false;
  if (path.slice(0, queryIndex) !== "/market/history") return false;
  const search = path.slice(queryIndex + 1).split("#")[0]!;
  const params = new URLSearchParams(search);
  if (!isIntradayHistoryInterval(params.get("interval"))) return false;
  return isFuturesHistoryTarget(params.get("symbol") ?? "", params.get("exchange") ?? "");
}
/** Fail-fast window for subsequent reads after a hung read; writes always attempt to send. */
const HUNG_FAIL_FAST_MS = 5_000;
const DEFAULT_RESEARCH_REQUEST_TIMEOUT_MS = 45_000;
const DEFAULT_SERVICE_REQUEST_LIMIT_MS = 120_000;
const UPLOAD_REQUEST_LIMIT_MS = 300_000;
const SERVICE_PROBE_TIMEOUT_MS = 3_000;
const SERVICE_PROBE_PATH = "/health";
/** Exponential backoff for background `/health` recovery probes while unreachable. */
const RECOVERY_PROBE_FIRST_MS = 2_000;
const RECOVERY_PROBE_MAX_MS = 15_000;
const RESEARCH_MARKET_PATHS = new Set([
  "/market/dividends", "/market/short-interest", "/market/movers", "/market/trending",
  "/market/heatmap", "/market/earnings-calendar", "/market/search/batch",
]);

function marketReadLimitMs(pathname: string): number {
  return RESEARCH_MARKET_PATHS.has(pathname) ? DEFAULT_RESEARCH_REQUEST_TIMEOUT_MS : DEFAULT_MARKET_READ_LIMIT_MS;
}

/** The server cuts these reads off at 30s; cap the client's wait here instead of the 2m service limit. */
const HIRING_APP_READ_ROOTS = ["/cloud/jobs", "/cloud/hiring", "/cloud/app-attention"];
const HIRING_APP_READ_LIMIT_MS = 30_000;

/** Total deadline for market, hiring and app reads; null falls back to `DEFAULT_SERVICE_REQUEST_LIMIT_MS`. */
export function readLimitMs(pathname: string): number | null {
  if (pathname.startsWith("/market/")) return marketReadLimitMs(pathname);
  return HIRING_APP_READ_ROOTS.some((root) => pathname === root || pathname.startsWith(`${root}/`)) ? HIRING_APP_READ_LIMIT_MS : null;
}

/** Jittered retry delay for reads dropped by a server restart. */
const DROPPED_RETRY_MIN_MS = 100;
const DROPPED_RETRY_SPREAD_MS = 400;

const FILING_TEXT_PATH = "/cloud/sec/filing/content";
/** Max Retry-After waited for a single SEC filing-text 503 retry; longer Retry-After fails immediately. */
const FILING_TEXT_RETRY_MAX_MS = 4_000;

/** True for idempotent reads (GET, HEAD, and batch-read POSTs under `/market/`). */
function isRepeatableRead(method: string, path: string): boolean {
  return method === "GET" || method === "HEAD" || (method === "POST" && path.startsWith("/market/"));
}

/** Header set by the local CLI capture relay when it cannot reach the data service. */
export const SHOT_SERVICE_UNREACHABLE_HEADER = "X-Gloom-Service-Unreachable";

let lastServiceReach: "answered" | "unreachable" | null = null;
let reachEpoch = 0;

export function dataServiceReachEpoch(): number {
  return reachEpoch;
}

/** True when the last request in the current epoch failed to reach the service and nothing answered since. */
export function dataServiceUnreachable(): boolean {
  return lastServiceReach === "unreachable";
}

/** Records reachability for `epoch`; ignores stale responses from an earlier command epoch. */
export function noteDataServiceReach(answered: boolean, epoch = reachEpoch): void {
  if (answered) serviceAnswers += 1;
  if (epoch !== reachEpoch) return;
  lastServiceReach = answered ? "answered" : "unreachable";
}

let serviceAnswers = 0;

/** Total service responses received in this process; growth distinguishes a slow server from a dead link. */
export function dataServiceAnswerCount(): number {
  return serviceAnswers;
}

/** Resets process reachability state at the start of a new CLI command (`gloom fn`, `gloom shot`). */
export function forgetDataServiceReach(): void {
  lastServiceReach = null;
  reachEpoch += 1;
}

const PROXY_REFUSAL_STATUSES = new Set([407, 502, 503, 504]);

type ProxyEnvironment = Readonly<Record<string, string | undefined>>;

function processEnvironment(): ProxyEnvironment | null {
  return typeof process === "undefined" ? null : process.env;
}

/** The proxy the runtime sends a request for `url` through, from the environment as Bun reads it; null for none. */
function environmentProxy(url: string, env: ProxyEnvironment | null): string | null {
  if (!env) return null;
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    // Intentional ignore: a URL that does not parse is sent through no proxy the environment names.
    return null;
  }
  const names = target.protocol === "https:" ? ["HTTPS_PROXY", "https_proxy"] : ["HTTP_PROXY", "http_proxy"];
  const proxy = [...names, "ALL_PROXY", "all_proxy"].map((name) => env[name]?.trim()).find(Boolean);
  if (!proxy) return null;
  const bypass = (env.NO_PROXY ?? env.no_proxy ?? "").split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  const host = target.hostname.toLowerCase();
  return bypass.some((entry) => entry === "*" || host === entry.replace(/^\./, "") || host.endsWith(entry.startsWith(".") ? entry : `.${entry}`))
    ? null : proxy;
}

/**
 * Detects proxy tunnel refusals (non-JSON 407/502/503/504 when a proxy env var applies, or the
 * local capture relay's unreachable header) so they report as unreachable rather than API errors.
 */
export function isProxyRefusal(
  url: string,
  response: Pick<Response, "status" | "headers">,
  env: ProxyEnvironment | null = processEnvironment(),
): boolean {
  if (!PROXY_REFUSAL_STATUSES.has(response.status)) return false;
  if (response.headers.get(SHOT_SERVICE_UNREACHABLE_HEADER) === "1") return true;
  if (!environmentProxy(url, env)) return false;
  return !/\bjson\b/i.test(response.headers.get("Content-Type") ?? "");
}

/** Waits `ms`, or rejects with the signal's reason once it aborts. */
export function pause(ms: number, signal: AbortSignal | null | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface RequestDeadline {
  answerMs: number;
  limitMs: number;
  read: boolean;
  /** Delay before hedging a silent read on a fresh connection, or null to disable. */
  resendAfterMs: number | null;
}
/** Local status for "this runtime cannot stream", never returned by the server. */
export const STREAMING_UNSUPPORTED_STATUS = 0;

type CloudApiResponse = Pick<Response, "ok" | "status" | "headers" | "text">;
type CloudApiFetchTransport = (
  url: string,
  init?: RequestInit,
) => Promise<CloudApiResponse>;
type CloudApiStreamFetch = (
  url: string,
  init?: RequestInit,
) => Promise<Response>;
type SessionCookieName = (typeof SESSION_COOKIE_NAMES)[number];
/** Only deduplicate in-flight `/market/` and `/brokers/` GETs without explicit cache overrides (forced refreshes stay separate). */
function isSharedRead(path: string, options: RequestInit | undefined): boolean {
  return (path.startsWith("/market/") || path.startsWith("/brokers/")) && options?.cache === undefined;
}

/** True for mutating requests that invalidate in-flight shared reads (batch POSTs under market/cloud/telemetry/activity do not). */
function changesReads(method: string, path: string): boolean {
  if (method === "GET" || method === "HEAD") return false;
  if (path.startsWith("/cloud/auth/")) return true;
  return !/^\/(?:market|cloud|telemetry|activity)\//.test(path);
}

function headerLines(headers: Headers): string {
  const lines: string[] = [];
  headers.forEach((value, name) => { lines.push(`${name}:${value}`); });
  return lines.sort().join("\n");
}
/** Shared response handle; headers settle separately from body so session cookies apply immediately. */
interface CloudApiAnswer {
  response: CloudApiResponse;
  text: Promise<string>;
}
interface SharedRead {
  answer: Promise<CloudApiAnswer>;
  controller: AbortController;
  waiters: number;
}

export interface CloudApiFetchTransportOptions {
  /** True if the transport resolves on headers with a live `response.body` (false for buffered desktop RPC). */
  streaming?: boolean;
  /** Separate streaming transport used when the main fetch transport buffers responses. */
  streamFetch?: CloudApiStreamFetch;
}

export interface CloudApiUploadRequest {
  url: string;
  body: Blob | Uint8Array;
  headers: Headers;
  signal?: AbortSignal;
  onProgress?: (fraction: number) => void;
}
type CloudApiUploadTransport = (request: CloudApiUploadRequest) => Promise<CloudApiResponse>;

let cloudApiFetchTransport: CloudApiFetchTransport = httpFetch;
let cloudApiUploadTransport: CloudApiUploadTransport | null = null;
let cloudApiTransportInstalled = false;
/** Counts installed transports, so what a client learned of one connection is not applied to the next. */
let cloudApiTransportGeneration = 0;
let cloudApiFetchStreaming = true;
let cloudApiStreamFetch: CloudApiStreamFetch | null = null;

export function setCloudApiFetchTransport(
  transport: CloudApiFetchTransport | null,
  options: CloudApiFetchTransportOptions = {},
): void {
  cloudApiFetchTransport = transport ?? httpFetch;
  cloudApiTransportInstalled = !!transport;
  cloudApiTransportGeneration += 1;
  cloudApiFetchStreaming = transport ? (options.streaming ?? false) : true;
  cloudApiStreamFetch = transport ? options.streamFetch ?? null : null;
}

/** Installs the transport uploads go through; without one they use the fetch transport. */
export function setCloudApiUploadTransport(transport: CloudApiUploadTransport | null): void {
  cloudApiUploadTransport = transport;
}

/**
 * The fetch to use for a response that must be read while it arrives, or null
 * when the installed transport buffers whole responses.
 */
function getCloudApiStreamFetch(): CloudApiStreamFetch | null {
  if (cloudApiTransportInstalled) {
    if (cloudApiStreamFetch) return cloudApiStreamFetch;
    // A transport that declares streaming returns a real Response.
    return cloudApiFetchStreaming
      ? (cloudApiFetchTransport as CloudApiStreamFetch)
      : null;
  }
  return isHttpFetchStreaming() ? httpFetch : null;
}

/** How a sub-API calls the cloud: a path under the API base, resolving to the parsed body. */
export type CloudApiRequest = <T>(path: string, options?: RequestInit) => Promise<T>;

/**
 * PUTs `body` with the expected revision as If-Match. On a 412 it reads back
 * what the server holds now (null if that read fails too) and throws it as a
 * `conflict`, whose revision falls back to the one after the expected one.
 */
export async function putWithRevision<T, Current extends { revision: number }>(
  request: CloudApiRequest,
  path: string,
  body: unknown,
  revision: {
    expected: number | undefined;
    loadCurrent: () => Promise<Current | null>;
    conflict: new (message: string, current: Current | null, currentRevision: number) => RevisionConflictError<Current>;
  },
): Promise<T> {
  try {
    return await request<T>(path, {
      method: "PUT",
      headers: revision.expected ? { "if-match": String(revision.expected) } : {},
      body: JSON.stringify(body),
    });
  } catch (error) {
    if (!(error instanceof ApiRequestError) || error.status !== 412) throw error;
    const current = await revision.loadCurrent().catch(logFailure("cloud-request", "Current revision request failed", null));
    throw new revision.conflict(error.message, current, current?.revision ?? (revision.expected ?? 0) + 1);
  }
}

/**
 * Auxiliary/optional traffic excluded from connection-health tracking and outage detection
 * (telemetry blocked by ad blockers, optional capability probes that 404 on older servers, batch pre-fetches).
 */
function isBackgroundRequest(path: string): boolean {
  return path.startsWith("/telemetry/")
    || path === "/assist/searches"
    || path === "/cloud/geo/layers"
    || path.startsWith("/cloud/sec/13f/filer?")
    || path.startsWith("/market/ticker-changes?")
    || path.startsWith("/market/issuer-listings?")
    || path.startsWith("/market/stock-connect?")
    || path === "/market/ticker-changes/batch"
    || path === "/market/search/batch"
    || path === "/market/organization-tickers"
    || path === "/stripe/subscription/yearly";
}

function throwIfRequestAborted(signal: AbortSignal | null | undefined): void {
  if (!signal?.aborted) return;
  throw (
    signal.reason ??
    new DOMException("The operation was aborted.", "AbortError")
  );
}

/** Detects server shutdown/restart answers: non-JSON 502 from proxy, or 503 with Retry-After <= 1s. */
function isRestartAnswer(response: CloudApiResponse): boolean {
  if (response.status === 502) return !(response.headers.get("Content-Type") ?? "").includes("json");
  if (response.status !== 503) return false;
  const retryAfter = response.headers.get("Retry-After");
  return retryAfter != null && retryAfter.trim() !== "" && Number(retryAfter) <= 1;
}

/** Parses integer-second Retry-After (1s < wait <= `FILING_TEXT_RETRY_MAX_MS`) for SEC filing-text 503s. */
function filingTextWaitMs(path: string, response: CloudApiResponse): number | null {
  if (response.status !== 503 || path.split("?")[0] !== FILING_TEXT_PATH) return null;
  const retryAfter = response.headers.get("Retry-After")?.trim() ?? "";
  if (!/^\d+$/.test(retryAfter)) return null;
  const waitMs = Number(retryAfter) * 1000;
  return waitMs > 1000 && waitMs <= FILING_TEXT_RETRY_MAX_MS ? waitMs : null;
}

/** Sends one attempt; `fresh` disables keep-alive so Bun opens a new connection. */
type SendTry = (signal: AbortSignal | null | undefined, fresh: boolean) => Promise<CloudApiResponse>;
type ReadTry = { response: CloudApiResponse } | { error: unknown };
interface ReadTryInFlight {
  result: Promise<ReadTry>;
  controller: AbortController;
}

interface ReadResend {
  afterMs: number | null;
  unconnected: () => boolean;
  answered: () => void;
  canRetry: () => boolean;
}

function settledWithin<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const elapsed = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([work, elapsed]).finally(() => clearTimeout(timer));
}

/** Returns the first answered attempt and aborts the other; if both fail, throws the second error. */
async function firstAnswered(tries: ReadTryInFlight[]): Promise<CloudApiResponse> {
  try {
    const { attempt, response } = await Promise.any(tries.map((attempt) => attempt.result.then((result) => {
      if ("error" in result) throw result.error;
      return { attempt, response: result.response };
    })));
    for (const other of tries) {
      if (other !== attempt) other.controller.abort(new DOMException("Another try of this read was answered first.", "AbortError"));
    }
    return response;
  } catch (error) {
    throw error instanceof AggregateError ? error.errors.at(-1) : error;
  }
}

/**
 * Sends a repeatable read with at most one fresh-connection retry:
 * hedges after `resend.afterMs`, retries dropped/restart/transient network failures,
 * or waits out a short SEC filing-text 503 Retry-After (`resend.answered` keeps deadlines alive).
 */
async function sendRead(
  sendTry: SendTry,
  signal: AbortSignal | null | undefined,
  path: string,
  resend: ReadResend,
): Promise<CloudApiResponse> {
  throwIfRequestAborted(signal);
  const tries: ReadTryInFlight[] = [];
  // Kept for as long as the request's signal lives: aborting it also stops a body still arriving after the headers.
  signal?.addEventListener("abort", () => {
    for (const { controller } of tries) controller.abort(signal.reason);
  }, { once: true });
  const send = (fresh: boolean): ReadTryInFlight => {
    const controller = new AbortController();
    if (signal?.aborted) controller.abort(signal.reason);
    let sent: Promise<CloudApiResponse>;
    try {
      // A transport that hands back its answer as is, not in a promise, is answered all the same.
      sent = Promise.resolve(sendTry(controller.signal, fresh));
    } catch (error) {
      sent = Promise.reject(error);
    }
    const attempt = { controller, result: sent.then((response): ReadTry => ({ response }), (error: unknown): ReadTry => ({ error })) };
    tries.push(attempt);
    return attempt;
  };
  const answerOf = (result: ReadTry): CloudApiResponse => {
    if ("error" in result) throw result.error;
    return result.response;
  };
  const first = send(false);
  const settled = resend.afterMs == null ? await first.result : await settledWithin(first.result, resend.afterMs);
  if (!settled) {
    if (!resend.canRetry()) return answerOf(await first.result);
    return firstAnswered([first, send(true)]);
  }
  if ("error" in settled) {
    const { error } = settled;
    if (signal?.aborted || !resend.canRetry()) throw error;
    if (isDroppedConnection(error)) {
      await pause(DROPPED_RETRY_MIN_MS + Math.random() * DROPPED_RETRY_SPREAD_MS, signal);
    } else if (!isNetworkFailure(error) || !resend.unconnected()) {
      throw error;
    }
    if (!resend.canRetry()) throw error;
    return answerOf(await send(true).result);
  }
  const answer = settled.response;
  let waitMs: number | null;
  if (isRestartAnswer(answer)) {
    if (!resend.canRetry()) return answer;
    waitMs = DROPPED_RETRY_MIN_MS + Math.random() * DROPPED_RETRY_SPREAD_MS;
  } else {
    waitMs = filingTextWaitMs(path, answer);
    if (waitMs == null || !resend.canRetry()) return answer;
    resend.answered();
  }
  try {
    await pause(waitMs, signal);
  } catch (error) {
    // Read and drop the replaced answer's body, so its connection is released.
    answer.text().catch(() => { /* Intentional ignore: aborted wait discards the replaced answer. */ });
    throw error;
  }
  if (!resend.canRetry()) return answer;
  // Read and drop the replaced answer's body, so its connection is released.
  answer.text().catch(() => { /* Intentional ignore: this answer is replaced by the next. */ });
  return answerOf(await send(true).result);
}

export class CloudApiRequestTransport {
  private sessionToken: string | null = null;
  private sessionCookieName: SessionCookieName | null = null;
  private websocketToken: string | null = null;
  private cookieSessionMode = false;
  private readonly fetchTransport: CloudApiFetchTransport | null;
  private readonly proxyEnvironment: ProxyEnvironment | undefined;
  private readonly marketRequestTimeoutMs: number;
  private readonly marketReadLimitOverride?: number;
  private readonly connectionHealth: ConnectionHealthRegistry;
  /** Answers received from the service, by any request: a request that sees this grow knows the connection works. */
  private answers = 0;
  /** The last request went unanswered (refused or hung) and nothing has answered since. */
  private unreachable = false;
  /** When a request last hung with nothing back, while nothing has answered since. */
  private hungAt: number | null = null;
  /** The installed transport the two above were learned on. */
  private connectionGeneration = cloudApiTransportGeneration;
  /** Requests waiting under a deadline: the check that the service answers runs only while one is. */
  private pending = 0;
  private probe: { controller: AbortController; expiresAt: number } | null = null;
  /** The next check whether an unreachable service answers again, and how long after it the one after waits. */
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private recoveryDelayMs = RECOVERY_PROBE_FIRST_MS;
  /** Bumped by `dispose`, so a check still out does not schedule the next one. */
  private recoveryGeneration = 0;
  /** The check whether an unreachable service answers again, while it is out, and when the last one went out. */
  private recoveryProbe: AbortController | null = null;
  private lastRecoveryProbeAt = Number.NEGATIVE_INFINITY;
  /** GETs still out, by URL and headers, that an identical GET joins instead of sending its own (`readShared`). */
  private readonly sharedReads = new Map<string, SharedRead>();
  /** How many times the session credential was replaced (`getCredentialGeneration`): a count, never the credential. */
  private credentialGeneration = 0;
  private readonly onCredentialChange: (() => void) | null;
  private readonly getRequestAuthScope: () => string;

  readonly baseUrl = getCloudApiBaseUrl();

  constructor(
    options: {
      fetchTransport?: CloudApiFetchTransport;
      marketRequestTimeoutMs?: number;
      connectionHealth?: ConnectionHealthRegistry;
      /** The variables the proxy is read from (isProxyRefusal); the process's by default. */
      proxyEnvironment?: ProxyEnvironment;
      /** Told each time the session credential is replaced (`replaceSessionToken`), whichever way it was. */
      onCredentialChange?: () => void;
      /** Returns the active session/fence scope so read coalescing and retries stay within one logical session. */
      getRequestAuthScope?: () => string;
    } = {},
  ) {
    this.fetchTransport = options.fetchTransport ?? null;
    this.proxyEnvironment = options.proxyEnvironment;
    this.marketRequestTimeoutMs = options.marketRequestTimeoutMs ?? MARKET_REQUEST_TIMEOUT_MS;
    this.marketReadLimitOverride = options.marketRequestTimeoutMs;
    this.connectionHealth = options.connectionHealth ?? connectionHealth;
    this.onCredentialChange = options.onCredentialChange ?? null;
    this.getRequestAuthScope = options.getRequestAuthScope ?? (() => String(this.credentialGeneration));
  }

  getSessionToken(): string | null {
    return this.sessionToken;
  }

  getWebSocketToken(): string | null {
    return this.websocketToken;
  }

  hasSessionCredential(): boolean {
    return this.cookieSessionMode || !!this.sessionToken;
  }

  isCookieSessionMode(): boolean {
    return this.cookieSessionMode;
  }

  /** Non-secret counter incremented whenever the session token or cookie mode changes. */
  getCredentialGeneration(): number {
    return this.credentialGeneration;
  }

  setCookieSessionMode(enabled: boolean): void {
    if (this.cookieSessionMode === enabled) return;
    this.cookieSessionMode = enabled;
    this.credentialReplaced();
  }

  setSessionToken(token: string | null): void {
    this.replaceSessionToken(token, this.sessionToken === token ? this.sessionCookieName : null);
  }

  private replaceSessionToken(token: string | null, cookieName: SessionCookieName | null): void {
    const changed = this.sessionToken !== token;
    this.sessionToken = token;
    this.sessionCookieName = cookieName;
    if (!token) this.websocketToken = null;
    if (changed) this.credentialReplaced();
  }

  private credentialReplaced(): void {
    this.forgetSharedReads();
    this.credentialGeneration += 1;
    this.onCredentialChange?.();
  }

  setWebSocketToken(token: string | null): void {
    this.websocketToken = token;
  }

  /** Prevents later GETs from coalescing onto pre-write or pre-auth-change in-flight reads. */
  forgetSharedReads(): void {
    this.sharedReads.clear();
  }

  getSocketAuthToken(): string | null {
    return this.websocketToken || this.sessionToken;
  }

  clearWebSocketTokenForFallback(): boolean {
    if (!this.websocketToken || !this.sessionToken) return false;
    this.websocketToken = null;
    return true;
  }

  /** False when this transport buffers whole responses, e.g. the desktop view. */
  isStreamingSupported(): boolean {
    return !this.fetchTransport && !!getCloudApiStreamFetch();
  }

  /**
   * Opens a response that the caller reads incrementally. Unlike `request`,
   * nothing is buffered or JSON-parsed here, so the body stays a live stream.
   */
  async openStream(path: string, options: RequestInit = {}): Promise<Response> {
    assertCloudOn();
    throwIfRequestAborted(options.signal);
    const streamFetch = this.fetchTransport ? null : getCloudApiStreamFetch();
    if (!streamFetch) {
      throw new ApiRequestError(
        "This client cannot read streaming responses.",
        STREAMING_UNSUPPORTED_STATUS,
      );
    }
    const headers = new Headers(options.headers);
    if (
      !headers.has("Content-Type") &&
      options.method &&
      options.method !== "GET"
    ) {
      headers.set("Content-Type", "application/json");
    }
    if (!headers.has("Accept")) headers.set("Accept", "text/event-stream");
    this.setSessionCookieHeader(headers);
    headers.set("Origin", this.baseUrl);

    const operation = `${options.method ?? "GET"} ${path.split("?")[0]}`;
    return this.connectionHealth.track(
      GLOOM_CLOUD_HTTP_CONNECTION_ID,
      operation,
      async () => {
        const response = await this.reachService(`${this.baseUrl}${path}`, () => streamFetch(`${this.baseUrl}${path}`, {
          ...options,
          headers,
          credentials: "include",
        }), options.signal);
        throwIfRequestAborted(options.signal);
        if (!response.ok) {
          const text = await response.text().catch(logFailure("cloud-request", "Error response body read failed", ""));
          throw new ApiRequestError(
            parseApiErrorMessage(text),
            response.status,
            parseRetryAfterMs(response.headers.get("Retry-After")),
            parseApiErrorCode(text),
            parseApiErrorDetails(text),
          );
        }
        return response;
      },
    );
  }

  async request<T>(path: string, options?: RequestInit, canApplySession?: () => boolean): Promise<T> {
    const deadline = this.deadlineFor(path, (options?.method ?? "GET").toUpperCase());
    return this.withDeadline(path, deadline, options?.signal, (signal) => this.performRequest<T>(path, {
      ...options,
      signal,
    }, canApplySession ?? (() => true), undefined, !canApplySession && isSharedRead(path, options), deadline.resendAfterMs, !!canApplySession));
  }

  private requestUrl(path: string): string {
    if (!path.startsWith("/") || /^\/[\t\n\r]*[/\\]/.test(path)) {
      throw new Error("Expected a Gloom Cloud API path starting with one slash.");
    }
    const base = new URL(this.baseUrl);
    const url = new URL(path, base);
    if (url.origin !== base.origin) throw new Error("Gloom Cloud requests must stay on the API origin.");
    url.pathname = `${base.pathname.replace(/\/$/, "")}${url.pathname}`;
    return url.href;
  }

  /** Computes answer deadline, total limit, and hedged-read delay for `path` + `method`. */
  private deadlineFor(path: string, method: string, limitMs?: number): RequestDeadline {
    this.forgetOtherTransport();
    const pathname = path.split("?")[0]!;
    const market = pathname.startsWith("/market/");
    const read = isRepeatableRead(method, path);
    const limit = limitMs ?? (market ? this.marketReadLimitOverride ?? marketReadLimitMs(pathname)
      : (read && readLimitMs(pathname)) || DEFAULT_SERVICE_REQUEST_LIMIT_MS);
    let answerMs = pathname === "/market/search"
      ? Math.min(this.marketRequestTimeoutMs, SEARCH_ANSWER_TIMEOUT_MS)
      : this.marketRequestTimeoutMs;
    if (this.unreachable) answerMs = Math.min(answerMs, UNREACHABLE_REQUEST_TIMEOUT_MS);
    return {
      answerMs,
      limitMs: Math.max(limit, answerMs),
      read,
      // Broker reads hit external brokerages with tight per-account rate limits; never hedge them after 3s.
      // Intraday futures history can legitimately take several seconds; skip the speculative hedge while keeping real retries.
      resendAfterMs: read && !this.unreachable && !UNRESENT_READ_PATHS.has(pathname) && !pathname.startsWith("/brokers/")
        && !isUnhedgedIntradayFuturesHistory(path)
        ? Math.min(READ_RESEND_AFTER_MS, Math.floor(answerMs / 2))
        : null,
    };
  }

  /**
   * Enforces two-stage deadlines: fails as `DataServiceUnreachableError` at `answerMs` if nothing
   * from the service answered (including `/health` probes), or extends to `limitMs` if the server is responsive.
   */
  private async withDeadline<T>(
    path: string,
    deadline: RequestDeadline,
    callerSignal: AbortSignal | null | undefined,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    assertCloudOn();
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort(callerSignal?.reason);
    if (callerSignal?.aborted) {
      abortFromCaller();
    } else {
      callerSignal?.addEventListener("abort", abortFromCaller, { once: true });
    }
    const answersAtStart = this.answers;
    const answered = () => this.answers > answersAtStart;
    const generation = cloudApiTransportGeneration;
    const epoch = reachEpoch;
    const what = path.startsWith("/market/") ? "Cloud market request" : "Cloud request";
    // The endpoint stays out of the message, which reports and panes print; the debug log's line names it.
    const endpoint = path.split("?")[0]!;
    const failed = (message: string) => {
      requestLog.warn(message, { endpoint });
      return markUnanswered(new OperationTimeoutError(message));
    };
    const timedOut = (ms: number) => failed(`${what} timed out after ${ms}ms`);
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    if (deadline.read && this.hungAt != null && Date.now() - this.hungAt < HUNG_FAIL_FAST_MS && !controller.signal.aborted) {
      callerSignal?.removeEventListener("abort", abortFromCaller);
      throw new DataServiceUnreachableError(failed(`${what} not sent: the last one got no answer`));
    }
    this.pending += 1;
    try {
      const work = run(controller.signal);
      return await new Promise<T>((resolve, reject) => {
        const fail = (error: Error) => {
          reject(error);
          controller.abort(error);
        };
        work.then(resolve, reject);
        for (const lead of [2 * SERVICE_PROBE_TIMEOUT_MS, SERVICE_PROBE_TIMEOUT_MS]) {
          if (deadline.answerMs < lead) continue;
          timers.push(setTimeout(() => {
            if (!answered()) this.checkServiceAnswers();
          }, deadline.answerMs - lead));
        }
        timers.push(setTimeout(() => {
          // The caller gave up first: its abort settles the request, and says nothing of the connection.
          if (callerSignal?.aborted) return;
          if (!answered()) {
            if (!isBackgroundRequest(path)) this.recordNoAnswer(generation, true, epoch);
            fail(new DataServiceUnreachableError(timedOut(deadline.answerMs)));
          } else if (deadline.limitMs > deadline.answerMs) {
            timers.push(setTimeout(() => fail(timedOut(deadline.limitMs)), deadline.limitMs - deadline.answerMs));
          } else {
            fail(timedOut(deadline.answerMs));
          }
        }, deadline.answerMs));
      });
    } finally {
      for (const timer of timers) clearTimeout(timer);
      callerSignal?.removeEventListener("abort", abortFromCaller);
      this.pending -= 1;
      // Nothing waits on the check any more: it must not hold a command's process open.
      if (this.pending === 0) this.probe?.controller.abort();
    }
  }

  /** Normalizes connect/proxy failures into `DataServiceUnreachableError` and records service reachability. */
  private async reachService<R extends Pick<Response, "status" | "headers">>(
    url: string,
    fetch: () => Promise<R>,
    signal: AbortSignal | null | undefined,
    background = false,
  ): Promise<R> {
    const generation = cloudApiTransportGeneration;
    const epoch = reachEpoch;
    let response: R;
    try {
      response = await fetch();
      if (isProxyRefusal(url, response, this.proxyEnvironment ?? processEnvironment())) {
        throw new DataServiceUnreachableError(new Error(`Proxy refused to open a tunnel: ${response.status}`));
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      const failure = asDataServiceFailure(error);
      if (failure instanceof DataServiceUnreachableError && !background) this.recordNoAnswer(generation, false, epoch);
      throw markUnanswered(failure);
    }
    this.recordAnswer(epoch);
    return response;
  }

  private forgetOtherTransport(): void {
    if (this.fetchTransport || this.connectionGeneration === cloudApiTransportGeneration) return;
    this.connectionGeneration = cloudApiTransportGeneration;
    this.markReachable();
  }

  private recordAnswer(epoch?: number): void {
    noteDataServiceReach(true, epoch);
    this.answers += 1;
    this.markReachable();
  }

  /**
   * Activity on another channel (e.g. WebSocket quote stream) triggers a throttled HTTP `/health`
   * recovery probe rather than clearing HTTP outage state directly (a proxy may pass WS but block HTTP).
   */
  noteServiceAnswered(): void {
    if (!this.unreachable || this.recoveryProbe) return;
    if (Date.now() - this.lastRecoveryProbeAt < RECOVERY_PROBE_FIRST_MS) return;
    this.stopRecoveryChecks();
    this.runRecoveryCheck();
  }

  private markReachable(): void {
    this.hungAt = null;
    if (!this.unreachable) return;
    this.unreachable = false;
    this.stopRecoveryChecks();
    this.connectionHealth.reportReachability(GLOOM_CLOUD_HTTP_CONNECTION_ID, true);
  }

  private recordNoAnswer(generation: number, hung: boolean, epoch?: number): void {
    if (!this.fetchTransport && generation !== cloudApiTransportGeneration) return;
    noteDataServiceReach(false, epoch);
    if (hung) this.hungAt = Date.now();
    if (this.unreachable) {
      this.scheduleRecoveryCheck();
      return;
    }
    this.unreachable = true;
    this.connectionHealth.reportReachability(GLOOM_CLOUD_HTTP_CONNECTION_ID, false);
    this.recoveryDelayMs = RECOVERY_PROBE_FIRST_MS;
    this.scheduleRecoveryCheck();
  }

  /** Schedules an unref'd `/health` recovery probe so CLI processes can still exit cleanly. */
  private scheduleRecoveryCheck(): void {
    if (this.recoveryTimer || this.recoveryProbe || !this.unreachable) return;
    const timer = setTimeout(() => {
      this.recoveryTimer = null;
      this.runRecoveryCheck();
    }, this.recoveryDelayMs);
    (timer as { unref?: () => void }).unref?.();
    this.recoveryTimer = timer;
  }

  /** Asks `/health` now whether the unreachable service answers; the next check is scheduled once this one is done. */
  private runRecoveryCheck(): void {
    if (!this.unreachable || this.recoveryProbe || isCloudOff()) return;
    const generation = this.recoveryGeneration;
    this.lastRecoveryProbeAt = Date.now();
    this.recoveryDelayMs = Math.min(this.recoveryDelayMs * 2, RECOVERY_PROBE_MAX_MS);
    const controller = new AbortController();
    this.recoveryProbe = controller;
    const giveUp = setTimeout(() => controller.abort(), SERVICE_PROBE_TIMEOUT_MS);
    (giveUp as { unref?: () => void }).unref?.();
    const url = `${this.baseUrl}${SERVICE_PROBE_PATH}`;
    // On a fresh connection (`SendTry`): one kept open that went quiet says nothing of the service.
    (this.fetchTransport ?? cloudApiFetchTransport)(url, { signal: controller.signal, keepalive: false })
      // A proxy that refuses to reach the service answers for it: still unreachable.
      .then((response) => { if (!isProxyRefusal(url, response, this.proxyEnvironment ?? processEnvironment())) this.recordAnswer(); }, () => {
        // Intentional ignore: still unreachable; the next check is scheduled below.
      })
      .finally(() => {
        clearTimeout(giveUp);
        if (this.recoveryProbe === controller) this.recoveryProbe = null;
        if (generation === this.recoveryGeneration) this.scheduleRecoveryCheck();
      });
  }

  private stopRecoveryChecks(): void {
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = null;
  }

  /** Stops checking whether an unreachable service answers again; a request that goes unanswered after starts the checks again. */
  dispose(): void {
    this.recoveryGeneration += 1;
    this.stopRecoveryChecks();
    this.recoveryProbe?.abort();
    this.recoveryProbe = null;
  }

  /** Probes `/health` on a fresh connection to distinguish a slow server from a dead connection. */
  private checkServiceAnswers(): void {
    if (isCloudOff() || (this.probe && this.probe.expiresAt > Date.now())) return;
    this.probe?.controller.abort();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SERVICE_PROBE_TIMEOUT_MS);
    const done = () => {
      clearTimeout(timer);
      if (this.probe?.controller === controller) this.probe = null;
    };
    // Done once given up on, even through a transport that ignores the abort.
    controller.signal.addEventListener("abort", done, { once: true });
    this.probe = { controller, expiresAt: Date.now() + SERVICE_PROBE_TIMEOUT_MS };
    const url = `${this.baseUrl}${SERVICE_PROBE_PATH}`;
    // On a fresh connection (`SendTry`): one kept open that went quiet says nothing of the service.
    (this.fetchTransport ?? cloudApiFetchTransport)(url, { signal: controller.signal, keepalive: false })
      .then((response) => { if (!isProxyRefusal(url, response, this.proxyEnvironment ?? processEnvironment())) this.recordAnswer(); }, () => {
        // Intentional ignore: an unanswered check only leaves the request it guards to its own deadline.
      })
      .finally(done);
  }

  /** POSTs raw bytes and parses the JSON response, reporting progress when supported. */
  async upload<T>(
    path: string,
    body: Blob | Uint8Array,
    options: {
      contentType: string;
      headers?: HeadersInit;
      signal?: AbortSignal;
      onProgress?: (fraction: number) => void;
    },
  ): Promise<T> {
    const headers = new Headers(options.headers);
    headers.set("Content-Type", options.contentType);
    const uploadTransport = this.fetchTransport ? null : cloudApiUploadTransport;
    const send: CloudApiFetchTransport | undefined = uploadTransport
      ? (url, init) => uploadTransport({
        url,
        body,
        headers: new Headers(init?.headers),
        signal: init?.signal ?? options.signal,
        onProgress: options.onProgress,
      })
      : undefined;
    return this.withDeadline(path, this.deadlineFor(path, "POST", UPLOAD_REQUEST_LIMIT_MS), options.signal, (signal) => this.performRequest<T>(path, {
      method: "POST",
      headers,
      // Typed arrays are valid fetch bodies; RequestInit's DOM typing lags behind.
      body: body as BodyInit,
      signal,
    }, () => true, send));
  }

  private async performRequest<T>(
    path: string,
    options: RequestInit | undefined,
    canApplySession: () => boolean,
    send?: CloudApiFetchTransport,
    /** Coalesce with an identical in-flight GET (disabled for session-bound checks). */
    shareable = false,
    resendAfterMs: number | null = null,
    hasExplicitSessionGuard = false,
  ): Promise<T> {
    throwIfRequestAborted(options?.signal);
    const url = this.requestUrl(path);
    const method = (options?.method ?? "GET").toUpperCase();
    // A read asked during or after a write must not take an answer sent before it.
    const writes = changesReads(method, path);
    if (writes) this.forgetSharedReads();
    const headers = new Headers(options?.headers);
    if (
      !headers.has("Content-Type") &&
      options?.method &&
      options.method !== "GET"
    ) {
      headers.set("Content-Type", "application/json");
    }
    this.setSessionCookieHeader(headers);
    const sessionTokenAtRequestStart = this.sessionToken;
    const authScopeAtStart = this.getRequestAuthScope();
    headers.set("Origin", this.baseUrl);

    const operation = `${options?.method ?? "GET"} ${path.split("?")[0]}`;
    const repeatable = !send && isRepeatableRead(method, path);
    // A retry carries the original headers, including the session cookie.
    // Keep it on the transport that accepted the request, and never retry across a session/fence change.
    const fetch = send ?? this.fetchTransport ?? cloudApiFetchTransport;
    const read = async (signal: AbortSignal | null | undefined): Promise<CloudApiAnswer> => {
      const sendTry: SendTry = (trySignal, fresh) => fetch(url, {
        ...options,
        headers,
        credentials: "include",
        signal: trySignal,
        ...(fresh ? { keepalive: false } : {}),
      });
      const epoch = reachEpoch;
      // Inside the reach check: a read that gets through on its second try was answered, not an outage.
      const response = await this.reachService(
        url,
        () => (repeatable
          ? sendRead(sendTry, signal, path, {
            afterMs: resendAfterMs,
            unconnected: () => !this.unreachable,
            answered: () => this.recordAnswer(epoch),
            canRetry: () => this.getRequestAuthScope() === authScopeAtStart,
          })
          : sendTry(signal, false)),
        signal,
        isBackgroundRequest(path),
      );
      throwIfRequestAborted(signal);
      const text = response.text();
      text.catch(() => { /* Intentional ignore: every caller awaits this body after reading the headers. */ });
      return { response, text };
    };
    const answer = async () => {
      const shared = shareable && !send && method === "GET" && options?.body == null;
      const { response: res, text: body } = shared
        ? await this.readShared(`${authScopeAtStart}\n${url}\n${options?.redirect ?? ""}\n${headerLines(headers)}`, options?.signal, read)
        : await read(options?.signal);
      throwIfRequestAborted(options?.signal);
      const scopeMatchesAtHeaders = hasExplicitSessionGuard || this.getRequestAuthScope() === authScopeAtStart;
      const ownsCredential = canApplySession() && this.sessionToken === sessionTokenAtRequestStart && scopeMatchesAtHeaders;
      if (ownsCredential) this.extractSessionCookie(res);
      const sessionTokenAfterHeaders = this.sessionToken;
      const authScopeAfterHeaders = this.getRequestAuthScope();
      // An answer cut off on its way is none.
      const text = await body.catch((error: unknown) => { throw markUnanswered(error); });
      throwIfRequestAborted(options?.signal);

      if (!res.ok) {
        const msg = parseApiErrorMessage(text);
        throw new ApiRequestError(
          msg,
          res.status,
          parseRetryAfterMs(res.headers.get("Retry-After")),
          parseApiErrorCode(text),
          parseApiErrorDetails(text),
        );
      }

      if (!text) return undefined as T;
      const parsed = JSON.parse(text) as T & { token?: string };
      const scopeMatchesAtBody = hasExplicitSessionGuard || this.getRequestAuthScope() === authScopeAfterHeaders;
      if (ownsCredential && canApplySession() && this.sessionToken === sessionTokenAfterHeaders && scopeMatchesAtBody
        && typeof parsed?.token === "string" && parsed.token.length > 0) {
        this.websocketToken = parsed.token;
      }
      return parsed as T;
    };
    const request = async () => {
      try {
        return await answer();
      } finally {
        if (writes) this.forgetSharedReads();
      }
    };
    if (isBackgroundRequest(path)) return request();
    return this.connectionHealth.track(
      GLOOM_CLOUD_HTTP_CONNECTION_ID,
      operation,
      () =>
        path.startsWith("/cloud/econ/series/")
          ? this.connectionHealth.track(
              GLOOM_CLOUD_FRED_CONNECTION_ID,
              operation,
              request,
            )
          : request(),
    );
  }

  /** Coalesces identical in-flight GETs; cancels upstream only when the last waiter aborts. */
  private readShared(
    key: string,
    signal: AbortSignal | null | undefined,
    read: (signal: AbortSignal) => Promise<CloudApiAnswer>,
  ): Promise<CloudApiAnswer> {
    throwIfRequestAborted(signal);
    let flight = this.sharedReads.get(key);
    if (!flight) {
      const controller = new AbortController();
      // Joinable until its body is in, not only its headers, and not a moment
      // longer: a caller that has the body can ask again and must go out.
      const done = () => { if (this.sharedReads.get(key) === created) this.sharedReads.delete(key); };
      const answer = read(controller.signal).then((first) => {
        const text = first.text.finally(done);
        text.catch(() => { /* Intentional ignore: each waiter awaits this body and sees its failure. */ });
        return { response: first.response, text };
      }, (error: unknown) => {
        done();
        throw error;
      });
      const created: SharedRead = { answer, controller, waiters: 0 };
      this.sharedReads.set(key, created);
      flight = created;
    }
    const current = flight;
    current.waiters += 1;
    if (!signal) return current.answer;
    // A caller stays on the request until its body is in: giving up while the
    // body is still arriving counts as leaving, as it does before the headers.
    let leave = () => {};
    const left = new Promise<never>((_, reject) => {
      leave = () => {
        current.waiters -= 1;
        reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
        if (current.waiters > 0) return;
        if (this.sharedReads.get(key) === current) this.sharedReads.delete(key);
        current.controller.abort(signal.reason);
      };
    });
    left.catch(() => { /* Intentional ignore: the race below hands this abort to the caller. */ });
    signal.addEventListener("abort", leave, { once: true });
    const stop = () => signal.removeEventListener("abort", leave);
    void current.answer.then((answer) => answer.text).then(stop, stop);
    return Promise.race([current.answer, left]).then((answer) => {
      const text = Promise.race([answer.text, left]);
      text.catch(() => { /* Intentional ignore: the caller awaits this body and sees its failure. */ });
      return { response: answer.response, text };
    });
  }

  private extractSessionCookie(res: CloudApiResponse): void {
    const setCookie = res.headers.getSetCookie?.() ?? [];
    const fallbackHeader = res.headers.get("set-cookie");
    if (fallbackHeader) {
      setCookie.push(fallbackHeader);
    }
    for (const cookie of setCookie) {
      for (const cookieName of SESSION_COOKIE_NAMES) {
        const escapedCookieName = cookieName.replace(
          /[.*+?^${}()|[\]\\]/g,
          "\\$&",
        );
        const match = cookie.match(new RegExp(`${escapedCookieName}=([^;]+)`));
        if (!match) continue;
        // Here, at the headers, not once the body or the account it belongs to is read.
        this.replaceSessionToken(match[1] ?? null, cookieName);
        return;
      }
    }
  }

  private buildSessionCookieHeader(): string | null {
    if (!this.sessionToken) return null;
    const cookieNames = this.sessionCookieName
      ? [this.sessionCookieName]
      : SESSION_COOKIE_NAMES;
    return cookieNames
      .map((cookieName) => `${cookieName}=${this.sessionToken}`)
      .join("; ");
  }

  private setSessionCookieHeader(headers: Headers): void {
    const cookieHeader = this.buildSessionCookieHeader();
    if (cookieHeader) {
      headers.set("Cookie", cookieHeader);
    }
  }
}
