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
import { asDataServiceFailure, DataServiceUnreachableError, isDroppedConnection, isNetworkFailure } from "../utils/network-failure";

/** Request failures with the endpoint they were for, which their messages leave out. */
const requestLog = debugLog.createLogger("cloud-api");

/** The public Gloom Cloud API, which the web app's same-origin `/api` path forwards to. */
export const DEFAULT_API_URL = "https://api.gloom.sh";
/**
 * How long a request waits for the service to answer at all. Nothing back by
 * then, and nothing else answered meanwhile, is a hung connection: the request
 * fails as the data service being unreachable, as a refused one does.
 */
export const MARKET_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_MARKET_READ_LIMIT_MS = 25_000;
/**
 * A search, which a command and a keystroke wait on, gives up on a connection
 * that sends nothing back sooner. A slow search on a service that answers
 * (some take five seconds) still gets the full market read limit.
 */
const SEARCH_ANSWER_TIMEOUT_MS = 4_000;
/**
 * Once a request went unanswered, later ones wait this long for an answer,
 * until any answer comes back: a hung connection is not waited out in full by
 * every request a command or a pane makes after it.
 */
export const UNREACHABLE_REQUEST_TIMEOUT_MS = 3_000;
/**
 * A read with nothing back from its own request this long is sent a second
 * time, on a fresh connection, beside the first (`sendRead`); at most half its
 * answer deadline, so the second has as long. Over a long network route a
 * request is now and then lost on the way: nothing ever comes back on it,
 * while the same read sent again is answered in well under a second. Reads
 * answer in a fraction of this, so only a lost one, or one the server is
 * still working on, is sent twice.
 */
const READ_RESEND_AFTER_MS = 3_000;
/**
 * A batched search runs a hundred searches and takes many seconds by design:
 * a second copy would only double the work. What it leaves unanswered is
 * looked up one symbol at a time.
 */
const UNRESENT_READ_PATHS = new Set(["/market/search/batch"]);
/**
 * Right after a read hung with nothing back (neither its second try, nor the
 * checks that the service answers, nor any other request), the reads that
 * follow it (a fallback, the next step of a command) fail at once rather than
 * each waiting out a connection that just proved dead. Past this they try
 * again. Writes are always sent: what a read went through says nothing of
 * whether a save gets through.
 */
const HUNG_FAIL_FAST_MS = 5_000;
const DEFAULT_RESEARCH_REQUEST_TIMEOUT_MS = 45_000;
/** Requests outside market reads (saves, uploads, drafts) may take the server this long once it is known to answer. */
const DEFAULT_SERVICE_REQUEST_LIMIT_MS = 120_000;
const UPLOAD_REQUEST_LIMIT_MS = 300_000;
/**
 * How long each check that the service answers at all waits. When the answer
 * deadline has room for two checks, one stuck connection isn't enough to
 * declare an outage.
 */
const SERVICE_PROBE_TIMEOUT_MS = 3_000;
const SERVICE_PROBE_PATH = "/health";
/**
 * While the service is unreachable it is asked whether it answers again, this
 * soon after the outage began and then twice as long after each check up to
 * the cap, so the app hears it is back without waiting for a pane to ask.
 */
const RECOVERY_PROBE_FIRST_MS = 2_000;
const RECOVERY_PROBE_MAX_MS = 15_000;
// Research may fill missing sections after a primary read; quote/history reads remain latency bounded.
// A batched search runs a hundred searches, a few at a time, and takes longer than one.
const RESEARCH_MARKET_PATHS = new Set([
  "/market/dividends", "/market/short-interest", "/market/movers", "/market/trending",
  "/market/heatmap", "/market/earnings-calendar", "/market/search/batch",
]);

export function marketReadLimitMs(pathname: string): number {
  return RESEARCH_MARKET_PATHS.has(pathname) ? DEFAULT_RESEARCH_REQUEST_TIMEOUT_MS : DEFAULT_MARKET_READ_LIMIT_MS;
}

/**
 * The attention panes' reads: JOBS, HIRE, APPS and ATTN. The API cuts off a
 * request still unanswered at 30 s itself, so one of these with no answer by
 * then is not slow: it went out on a connection that died (a computer waking
 * from sleep, a network change), and nothing will come back on it. It fails
 * at this limit, into the pane's error and its Retry, instead of after the two
 * minutes a save is given, which left the Hiring list on its spinner.
 */
const ATTENTION_READ_ROOTS = ["/cloud/jobs", "/cloud/hiring", "/cloud/app-attention", "/cloud/attention"];
const ATTENTION_READ_LIMIT_MS = 30_000;

/**
 * How long a read of `pathname` may take in all, answered or not: a market
 * read's limit or an attention pane's. Null for anything else, which gets the
 * service's (DEFAULT_SERVICE_REQUEST_LIMIT_MS).
 */
export function readLimitMs(pathname: string): number | null {
  if (pathname.startsWith("/market/")) return marketReadLimitMs(pathname);
  return ATTENTION_READ_ROOTS.some((root) => pathname === root || pathname.startsWith(`${root}/`)) ? ATTENTION_READ_LIMIT_MS : null;
}

/**
 * A read cut off by a server restart is sent once more after a pause in this
 * range (`sendAgainIfCutOff`): the next connection reaches a server that
 * answers. Spread so the requests a restart dropped together are not all sent
 * again in the same instant.
 */
const DROPPED_RETRY_MIN_MS = 100;
const DROPPED_RETRY_SPREAD_MS = 400;

/**
 * The text of one SEC filing. The service answers it 503 with a Retry-After
 * of 2 to 600 seconds when the SEC turns it away or the service's own line
 * to the SEC stays busy for five seconds (`filingTextWaitMs`).
 */
const FILING_TEXT_PATH = "/cloud/sec/filing/content";
/**
 * The longest Retry-After a filing text read waits out before it is asked
 * once more. Four seconds lets a short SEC burst end as slower reads instead
 * of rows that say they were not read, while a report of 100 filings, read
 * four at a time, waits at most this long more for each round of reads the
 * burst holds up. A longer Retry-After is never cut short: the read is not
 * asked again, and fails as it did before.
 */
const FILING_TEXT_RETRY_MAX_MS = 4_000;

/**
 * Whether asking twice is harmless: a GET or HEAD, or a POST under the market
 * paths, which are batch reads. Writes are never sent twice: the first may
 * have reached the server before its connection dropped.
 */
function isRepeatableRead(method: string, path: string): boolean {
  return method === "GET" || method === "HEAD" || (method === "POST" && path.startsWith("/market/"));
}

/**
 * Set by the local relay a CLI capture's page reads the data service through
 * (`gloom fn`, `gloom shot`) on its answer for a read it could not get to the
 * service at all: the page reads it as the service being unreachable.
 */
export const SHOT_SERVICE_UNREACHABLE_HEADER = "X-Gloom-Service-Unreachable";

/** What the last request to the data service in this process came to: answered, or not reached at all. */
let lastServiceReach: "answered" | "unreachable" | null = null;
/** Counts the commands that forgot the state: a request sent before one began says nothing of it. */
let reachEpoch = 0;

/** The current command's count (forgetDataServiceReach), which a request takes when it is sent. */
export function dataServiceReachEpoch(): number {
  return reachEpoch;
}

/**
 * Whether the data service was unreachable when this process last asked it:
 * a request went unanswered (no connection, a refused proxy, a hung one) and
 * nothing has answered since. A command whose output came out empty then says
 * so, rather than that there is no data (`gloom fn`).
 */
export function dataServiceUnreachable(): boolean {
  return lastServiceReach === "unreachable";
}

/**
 * Records what a request came to: answered, or not reached. `epoch` is the
 * count it was sent under (dataServiceReachEpoch): one sent before the
 * current command began, still out when it did, records nothing.
 */
export function noteDataServiceReach(answered: boolean, epoch = reachEpoch): void {
  if (answered) serviceAnswers += 1;
  if (epoch !== reachEpoch) return;
  lastServiceReach = answered ? "answered" : "unreachable";
}

/** How many answers the data service gave this process, whichever command asked. */
let serviceAnswers = 0;

/**
 * The count of the data service's answers (`noteDataServiceReach`): a read
 * with nothing back while the count moved is slow, not cut off, as the
 * client's own deadlines read it.
 */
export function dataServiceAnswerCount(): number {
  return serviceAnswers;
}

/** Forgets what the last request came to, so a command reads only its own (`gloom fn` and `shot` start with it). */
export function forgetDataServiceReach(): void {
  lastServiceReach = null;
  reachEpoch += 1;
}

/** The statuses a proxy answers with when it will not, or cannot, reach the server for a request. */
const PROXY_REFUSAL_STATUSES = new Set([407, 502, 503, 504]);

/** The variables a proxy is read from: the process's, or a test's own. */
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
 * Whether an answer is a proxy's own, not the service's: what Bun 1.3 hands
 * back when the proxy in HTTPS_PROXY refuses to open a tunnel (a 502 with
 * "Bad Gateway" from the proxy; later Bun throws ERR_PROXY_TUNNEL instead).
 * The data service was never reached, so it reads as unreachable, never as
 * the service being busy ("Search is busy"). Told by a proxy being set for the
 * URL, a status a proxy refuses with, and a body that is not the JSON every
 * answer of the service carries.
 */
export function isProxyRefusal(
  url: string,
  response: Pick<Response, "status" | "headers">,
  env: ProxyEnvironment | null = processEnvironment(),
): boolean {
  if (!PROXY_REFUSAL_STATUSES.has(response.status)) return false;
  // A capture's relay that could not reach the service either.
  if (response.headers.get(SHOT_SERVICE_UNREACHABLE_HEADER) === "1") return true;
  if (!environmentProxy(url, env)) return false;
  return !/\bjson\b/i.test(response.headers.get("Content-Type") ?? "");
}

/** Waits `ms`, or rejects with the signal's reason once it aborts. */
function pause(ms: number, signal: AbortSignal | null | undefined): Promise<void> {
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

/** When a request gives up: without any answer from the service, and in all. */
interface RequestDeadline {
  answerMs: number;
  limitMs: number;
  /** Whether asking twice is harmless (`isRepeatableRead`). */
  read: boolean;
  /**
   * When a read with nothing back is sent once more beside the first
   * (`sendRead`): null for a write, a batched search, or while the service is
   * known to be unreachable, when a request fails as fast as before.
   */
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
/**
 * Whether a GET may join an identical one still out (`readShared`): market
 * data reads, which panes opening together ask for at once, and only when the
 * caller did not ask the HTTP cache for a fresh copy. Elsewhere a read asked
 * after another is often asked because the first may be stale (a forced
 * refresh), and joining it would hand back the older answer.
 */
function isSharedRead(path: string, options: RequestInit | undefined): boolean {
  return path.startsWith("/market/") && options?.cache === undefined;
}

/**
 * Whether a request can change what a later read answers. POSTs under the
 * market and cloud data paths are batch reads (quotes, histories, perps,
 * exposure), and telemetry and research activity reports change nothing a
 * read returns; everything else that is not a GET is taken as a write.
 */
function changesReads(method: string, path: string): boolean {
  if (method === "GET" || method === "HEAD") return false;
  if (path.startsWith("/cloud/auth/")) return true;
  return !/^\/(?:market|cloud|telemetry|activity)\//.test(path);
}

/** A request's headers in a fixed order, so two identical requests compare equal. */
function headerLines(headers: Headers): string {
  const lines: string[] = [];
  headers.forEach((value, name) => { lines.push(`${name}:${value}`); });
  return lines.sort().join("\n");
}
/**
 * A response and the read of its body, which several callers can each parse.
 * The body is read apart from the headers: a caller takes the session cookie
 * from the headers even when the body never arrives.
 */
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
  /**
   * Whether the transport resolves once headers arrive and exposes a live
   * `response.body`. The desktop transport proxies over RPC and returns the
   * whole payload as a string, so it must stay false: a caller that waits for
   * server-sent events on it would never see a first token.
   */
  streaming?: boolean;
  /**
   * A second transport for responses that must be read as they arrive, used
   * when the main one buffers. The desktop has exactly this shape: JSON goes
   * through a buffered RPC call, and a live body is forwarded chunk by chunk.
   */
  streamFetch?: CloudApiStreamFetch;
}

/**
 * One upload with its bytes and the headers the client built. A transport that
 * can watch the body go out (a browser XMLHttpRequest) reports `onProgress`
 * with the fraction sent; others never call it.
 */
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

declare const __GLOOMBERB_API_URL__: string | undefined;

export function getCloudApiBaseUrl(): string {
  // Browser bundles have no `process`; the build replaces this with a literal.
  const bundled =
    typeof __GLOOMBERB_API_URL__ === "string" ? __GLOOMBERB_API_URL__ : "";
  if (bundled) {
    return typeof location !== "undefined" && bundled === location.origin
      ? `${bundled}/api`
      : bundled;
  }
  if (typeof process === "undefined") {
    return DEFAULT_API_URL;
  }
  return process.env.GLOOMBERB_API_URL ?? DEFAULT_API_URL;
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
 * Background traffic. Crash reports, usage counts and command-search reports:
 * a rate-limited, timed-out or missing one must not show up as a Cloud outage
 * in the connections pane, and one that never got out (an ad blocker refuses
 * `/telemetry/` in a browser that reaches everything else) says nothing of
 * whether the data service answers. Nor must the map's probe for geo layers,
 * which a server without them answers with 404, or a ticker change lookup: a
 * note beside a quote, never one of the refused market requests a lookup of
 * many symbols waits out and retries. Nor the tickers beside a list of
 * organization names, which say so in place, or a 13F filer's EDGAR filing
 * list, whose report says it went unchecked, or a company's other listings,
 * beside a list check that still answers for the listing itself. Nor the
 * batched searches and ticker changes a list of symbols starts with: a service
 * without them answers 404, and whatever they leave unanswered is looked up
 * one symbol at a time, which is tracked. Nor the Pro tab's yearly billing
 * status: a server without it answers 404 and the tab shows no yearly row.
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

/**
 * Whether an answer says the server that took the request is going away: the
 * proxy in front could not get an answer from it (a 502 that is not the
 * API's own JSON), or the server refused new work while it stops (503 with a
 * Retry-After of at most a second). The API's other 502s and 503s say what an
 * upstream or the service does not have, and stand.
 */
function isRestartAnswer(response: CloudApiResponse): boolean {
  if (response.status === 502) return !(response.headers.get("Content-Type") ?? "").includes("json");
  if (response.status !== 503) return false;
  const retryAfter = response.headers.get("Retry-After");
  return retryAfter != null && retryAfter.trim() !== "" && Number(retryAfter) <= 1;
}

/**
 * How long a filing text read waits before it is asked once more: the
 * Retry-After of its 503, in whole seconds, when that is over a second (a
 * second or less is a server going away, `isRestartAnswer`) and at most
 * FILING_TEXT_RETRY_MAX_MS. Null for any other answer, a longer wait, or a
 * Retry-After that is no number of seconds (a date reads against this
 * machine's clock, which may be off).
 */
function filingTextWaitMs(path: string, response: CloudApiResponse): number | null {
  if (response.status !== 503 || path.split("?")[0] !== FILING_TEXT_PATH) return null;
  const retryAfter = response.headers.get("Retry-After")?.trim() ?? "";
  if (!/^\d+$/.test(retryAfter)) return null;
  const waitMs = Number(retryAfter) * 1000;
  return waitMs > 1000 && waitMs <= FILING_TEXT_RETRY_MAX_MS ? waitMs : null;
}

/**
 * Sends one try of a request. `fresh` asks for a connection of its own: Bun
 * then opens a new one rather than take one kept open from an earlier
 * request, which may be the one that went quiet. A browser picks its
 * connections itself, and `keepalive: false` is its default.
 */
type SendTry = (signal: AbortSignal | null | undefined, fresh: boolean) => Promise<CloudApiResponse>;
/** What one try of a read came to: never a rejection, so two can be raced. */
type ReadTry = { response: CloudApiResponse } | { error: unknown };
interface ReadTryInFlight {
  result: Promise<ReadTry>;
  controller: AbortController;
}

/** How a read is sent again (`sendRead`). */
interface ReadResend {
  /** How long the first try waits for its own answer before the second goes out beside it; null never. */
  afterMs: number | null;
  /** Whether a try that could not connect at all is sent again: not while the service is known to be unreachable. */
  unconnected: () => boolean;
  /** Hears that an answer came which the read then waits out (a filing text's Retry-After). */
  answered: () => void;
}

/** What `work` came to if it settles within `ms`, or null; the timer is cleared either way. */
function settledWithin<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const elapsed = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([work, elapsed]).finally(() => clearTimeout(timer));
}

/**
 * The first of two tries that is answered, with any status; the other is
 * aborted. While one has failed the other is waited for; when both fail, the
 * second's failure stands.
 */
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
 * Sends a read, and a second time, on a fresh connection, when the first:
 *
 * - has nothing back after `resend.afterMs`. The second goes out beside the
 *   first, which keeps running, and whichever is answered first is the
 *   answer: a request lost on the way is answered by the second, and a read
 *   the server is still working on is not given up.
 * - could not connect at all (`isNetworkFailure`), at once, unless the service
 *   is already known to be unreachable: then the read fails as fast as before.
 * - lost its connection before the answer began (`isDroppedConnection`), or
 *   was answered by a server going away (`isRestartAnswer`), after a short
 *   pause; or, for a filing text read told to come back shortly, after the
 *   wait it was told (`filingTextWaitMs`).
 *
 * Only once in all: a second failure is the service's state, and is reported
 * as before. `resend.answered` hears that the first answer came, so a request
 * waiting out its Retry-After is not taken for one that hung.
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
  if (!settled) return firstAnswered([first, send(true)]);
  if ("error" in settled) {
    const { error } = settled;
    if (signal?.aborted) throw error;
    if (isDroppedConnection(error)) {
      await pause(DROPPED_RETRY_MIN_MS + Math.random() * DROPPED_RETRY_SPREAD_MS, signal);
    } else if (!isNetworkFailure(error) || !resend.unconnected()) {
      throw error;
    }
    return answerOf(await send(true).result);
  }
  const answer = settled.response;
  let waitMs: number | null;
  if (isRestartAnswer(answer)) {
    waitMs = DROPPED_RETRY_MIN_MS + Math.random() * DROPPED_RETRY_SPREAD_MS;
  } else {
    waitMs = filingTextWaitMs(path, answer);
    if (waitMs == null) return answer;
    resend.answered();
  }
  // Read and drop the replaced answer's body, so its connection is released.
  answer.text().catch(() => { /* Intentional ignore: this answer is replaced by the next. */ });
  await pause(waitMs, signal);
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
    } = {},
  ) {
    this.fetchTransport = options.fetchTransport ?? null;
    this.proxyEnvironment = options.proxyEnvironment;
    this.marketRequestTimeoutMs = options.marketRequestTimeoutMs ?? MARKET_REQUEST_TIMEOUT_MS;
    this.marketReadLimitOverride = options.marketRequestTimeoutMs;
    this.connectionHealth = options.connectionHealth ?? connectionHealth;
    this.onCredentialChange = options.onCredentialChange ?? null;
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

  /**
   * Moves on each time the session credential is replaced: a token installed, changed or cleared, a new one taken
   * from a response's headers before its body is in, or the cookie mode switched. A non-secret count, for answers
   * that must not outlive the credential they were sent with; the same credential again does not move it.
   */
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

  /**
   * The one place the session token changes: installed (`setSessionToken`) or taken from a response's headers
   * (`extractSessionCookie`), so the two cannot disagree on what a new credential is. A new value is a new
   * credential (`credentialReplaced`); the same value again only records the cookie name it came under.
   */
  private replaceSessionToken(token: string | null, cookieName: SessionCookieName | null): void {
    const changed = this.sessionToken !== token;
    this.sessionToken = token;
    this.sessionCookieName = cookieName;
    if (!token) this.websocketToken = null;
    if (changed) this.credentialReplaced();
  }

  /** No later read joins one sent with the credential before, its generation moves on, and the client is told, once. */
  private credentialReplaced(): void {
    this.forgetSharedReads();
    this.credentialGeneration += 1;
    this.onCredentialChange?.();
  }

  setWebSocketToken(token: string | null): void {
    this.websocketToken = token;
  }

  /**
   * Stops later GETs from joining the ones still out (`readShared`); callers
   * already waiting keep their answer. A write, or another account signing
   * in, can change what a read answers, and in cookie mode a request's
   * headers do not say whose session it carries.
   */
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
    }, canApplySession ?? (() => true), undefined, !canApplySession && isSharedRead(path, options), deadline.resendAfterMs));
  }

  /**
   * With nothing back from the service, a request gives up at ten seconds, a
   * search at four, and any request at three once the service is unreachable.
   * A read with nothing back from its own request by three seconds (a search
   * by two) is sent once more beside it, on a fresh connection, unless the
   * service is unreachable. An unanswered request checks the service, twice if
   * there's time. With an answer, a market read may take up to 25 seconds in
   * all and an attention pane's read 30; research and requests outside market
   * data get longer.
   */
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
      resendAfterMs: read && !this.unreachable && !UNRESENT_READ_PATHS.has(pathname)
        ? Math.min(READ_RESEND_AFTER_MS, Math.floor(answerMs / 2))
        : null,
    };
  }

  /**
   * Runs one request under its deadline. Without an answer from the service by
   * `answerMs` (from this request or its second try, any other request, or the
   * check that the service answers at all), the connection is taken as hung:
   * the request is aborted and fails as the data service being unreachable,
   * as a refused connection does. A service that answers but is slow gets
   * until `limitMs`, then the request times out. A caller's abort stays an
   * abort.
   */
  private async withDeadline<T>(
    path: string,
    deadline: RequestDeadline,
    callerSignal: AbortSignal | null | undefined,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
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
      return new OperationTimeoutError(message);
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

  /**
   * Sends one request, saying the same thing whichever fetch failed to connect
   * (Bun's "Unable to connect", a browser's "Failed to fetch", a refused proxy):
   * every command, pane and status line then reads "Gloom couldn't reach its
   * data service", and code that falls back to a saved copy can tell it apart.
   * A caller's abort stays an abort. An answer of any status says the
   * connection works, for the deadlines of the requests beside it.
   */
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
      // The proxy's refusal to reach the service, which Bun 1.3 gives back as an answer, is none of the service's.
      if (isProxyRefusal(url, response, this.proxyEnvironment ?? processEnvironment())) {
        throw new DataServiceUnreachableError(new Error(`Proxy refused to open a tunnel: ${response.status}`));
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      const failure = asDataServiceFailure(error);
      // Background traffic that never got out says nothing of the service (`isBackgroundRequest`).
      if (failure instanceof DataServiceUnreachableError && !background) this.recordNoAnswer(generation, false, epoch);
      throw failure;
    }
    this.recordAnswer(epoch);
    return response;
  }

  /** A new transport installed is a new connection: what failed on the last one says nothing about it. */
  private forgetOtherTransport(): void {
    if (this.fetchTransport || this.connectionGeneration === cloudApiTransportGeneration) return;
    this.connectionGeneration = cloudApiTransportGeneration;
    this.markReachable();
  }

  /** Something came back from the service: the connection works. */
  private recordAnswer(epoch?: number): void {
    noteDataServiceReach(true, epoch);
    this.answers += 1;
    this.markReachable();
  }

  /**
   * The service answered on another channel (the quote stream opened, or sent
   * a frame). That alone does not end an outage: a stream can run while
   * requests still fail (a proxy that lets one through and not the other),
   * and ending the outage on each frame would start it again at the stream's
   * tick rate. While the service is unreachable this checks over HTTP at once
   * instead (`runRecoveryCheck`), one check at a time and at most one per
   * RECOVERY_PROBE_FIRST_MS. It does not count toward the deadlines of
   * requests in flight, which wait for an answer over this transport.
   */
  noteServiceAnswered(): void {
    if (!this.unreachable || this.recoveryProbe) return;
    if (Date.now() - this.lastRecoveryProbeAt < RECOVERY_PROBE_FIRST_MS) return;
    this.stopRecoveryChecks();
    this.runRecoveryCheck();
  }

  /**
   * Ends an outage: requests stop failing fast, and the connections registry
   * hears the service answers again, which asks again for what failed meanwhile.
   */
  private markReachable(): void {
    this.hungAt = null;
    if (!this.unreachable) return;
    this.unreachable = false;
    this.stopRecoveryChecks();
    this.connectionHealth.reportReachability(GLOOM_CLOUD_HTTP_CONNECTION_ID, true);
  }

  /**
   * A request sent on the transport installed as `generation` got no answer:
   * refused, or `hung` with nothing back by its deadline. Once another
   * transport is installed, what one sent on the last says nothing of it.
   */
  private recordNoAnswer(generation: number, hung: boolean, epoch?: number): void {
    if (!this.fetchTransport && generation !== cloudApiTransportGeneration) return;
    noteDataServiceReach(false, epoch);
    if (hung) this.hungAt = Date.now();
    if (this.unreachable) {
      // A chain of checks stopped by `dispose` starts again.
      this.scheduleRecoveryCheck();
      return;
    }
    this.unreachable = true;
    this.connectionHealth.reportReachability(GLOOM_CLOUD_HTTP_CONNECTION_ID, false);
    this.recoveryDelayMs = RECOVERY_PROBE_FIRST_MS;
    this.scheduleRecoveryCheck();
  }

  /**
   * Checks again later whether the unreachable service answers: nothing else
   * may be asking (no stream, no pane refreshing), and what failed in the
   * outage is asked again only once something answers. The timer never holds
   * a command's process open.
   */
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
    if (!this.unreachable || this.recoveryProbe) return;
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

  /**
   * Asks the service for anything at all, once at a time, so a request that
   * is slow can tell a slow server (which answers this) from a dead
   * connection (which does not). Any status counts as an answer. It stops
   * when nothing waits on it any more.
   */
  private checkServiceAnswers(): void {
    if (this.probe && this.probe.expiresAt > Date.now()) return;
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

  /**
   * POSTs raw bytes, such as an image, and parses the JSON answer like
   * `request`. Progress is reported where the installed upload transport can
   * see the body go out.
   */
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
    /**
     * Whether an identical GET already out can answer this one (`readShared`,
     * `isSharedRead`). Never for a request tied to a session check: a newer
     * check must reach the server rather than take an answer about an older
     * credential.
     */
    shareable = false,
    /** When a read with nothing back is sent once more beside the first (`RequestDeadline.resendAfterMs`). */
    resendAfterMs: number | null = null,
  ): Promise<T> {
    throwIfRequestAborted(options?.signal);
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
    headers.set("Origin", this.baseUrl);

    const operation = `${options?.method ?? "GET"} ${path.split("?")[0]}`;
    const url = `${this.baseUrl}${path}`;
    const repeatable = !send && isRepeatableRead(method, path);
    const read = async (signal: AbortSignal | null | undefined): Promise<CloudApiAnswer> => {
      const sendTry: SendTry = (trySignal, fresh) => (send ?? this.fetchTransport ?? cloudApiFetchTransport)(url, {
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
        ? await this.readShared(`${url}\n${headerLines(headers)}`, options?.signal, read)
        : await read(options?.signal);
      throwIfRequestAborted(options?.signal);
      const ownsCredential = canApplySession() && this.sessionToken === sessionTokenAtRequestStart;
      if (ownsCredential) this.extractSessionCookie(res);
      const sessionTokenAfterHeaders = this.sessionToken;
      const text = await body;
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
      if (ownsCredential && canApplySession() && this.sessionToken === sessionTokenAfterHeaders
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

  /**
   * Identical GETs (same URL and headers, so the same credential) asked while
   * one is still out share it: each caller gets the same answer and parses its
   * own copy. Panes that open together ask for the same quote or history from
   * several places at once, and the browser would otherwise send each one and
   * queue them behind each other. A caller that gives up leaves the request
   * running for the others; the last one to give up cancels it.
   */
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
