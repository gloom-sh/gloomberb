/**
 * Server half of the plugin HTTP transport for the hosted web app.
 *
 * The terminal reaches third-party APIs directly, and the desktop forwards
 * them to its Bun process (`http.fetch`). The web build has neither: it runs
 * on a real origin, so a plugin's request is subject to CORS, and it cannot
 * set `Cookie` because browsers own that header. This route is the web's
 * equivalent of the desktop backend, using the same envelope so the client
 * side of both transports behaves identically.
 *
 * The desktop version deliberately has no allowlist: it runs on the user's own
 * machine, reaching only what that machine could already reach. This one is
 * on the public internet, so an unrestricted copy would be an open proxy
 * running on our bandwidth and our IP reputation. Everything below exists to
 * keep that from happening.
 */
import {
  encodeResponseBody,
  readRequestInit,
  toResponseHead,
  type HttpProxyResponseEnvelope,
} from "../../utils/http-proxy-response";
import { isProxiedHost, PROXY_ALLOWED_HOSTS } from "../../utils/plugin-proxy-hosts";
import { fetchCheckingRedirects, readBytesWithin, type ProxyUpstreamResult } from "../../utils/http-proxy-upstream";
import type { ProxySessionGate } from "./proxy-session";

const PROXY_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);

/** Requests a caller without a confirmed session may send to one host. */
export interface SignedOutRoute {
  methods: readonly ("GET" | "HEAD" | "POST")[];
  /** A path and anything under it; one ending in a slash covers only what is under it. */
  path: string;
}

const READ = ["GET", "HEAD"] as const;

/**
 * What a caller without a confirmed session may send, host by host: the
 * reads the plugins that work signed out make, and nothing else. The Origin
 * check is no barrier to a script, so anonymous use stays a read-only proxy
 * to those endpoints (a POST carries a search, as FINRA's tape does), never
 * to the rest of an exchange's API. Every proxied host is listed, with no
 * routes when it needs a sign-in; a test holds the two lists together.
 */
export const SIGNED_OUT_ROUTES: Readonly<Record<string, readonly SignedOutRoute[]>> = {
  "api.crypto.com": [{ methods: READ, path: "/dcm/v1/public/" }],
  "api.elections.kalshi.com": [
    { methods: READ, path: "/trade-api/v2/" },
    { methods: READ, path: "/v1/search/series" },
  ],
  "api.fda.gov": [{ methods: READ, path: "/" }],
  "api.gemini.com": [{ methods: READ, path: "/v1/prediction-markets/" }],
  "api.limitless.exchange": [{ methods: READ, path: "/markets/" }],
  "api.votehub.com": [{ methods: READ, path: "/polls" }],
  "clinicaltrials.gov": [{ methods: READ, path: "/api/v2/" }],
  "efts.sec.gov": [{ methods: READ, path: "/LATEST/search-index" }],
  "forms13f.com": [{ methods: READ, path: "/api/v1/" }],
  "gateway.polymarket.us": [{ methods: READ, path: "/v1/markets" }],
  "markets.newyorkfed.org": [{ methods: READ, path: "/api/" }],
  "nasdaqtrader.com": [{ methods: READ, path: "/rss.aspx" }],
  "production.dataviz.cnn.io": [{ methods: READ, path: "/index/fearandgreed/" }],
  // GET opens FINRA's XSRF-TOKEN cookie session; POST submits the search query.
  "services-dynarep.ddwa.finra.org": [
    { methods: ["GET", "POST"], path: "/public/reporting/v2/data/group/FixedIncomeMarket/name/corporateAndAgencySecurities" },
  ],
  "www.treasurydirect.gov": [{ methods: READ, path: "/TA_WS/securities/search" }],
};

/** Whether a caller without a confirmed session may send `method` to `url`. */
export function signedOutRouteAllows(
  url: URL,
  method: string,
  routes: Readonly<Record<string, readonly SignedOutRoute[]>> = SIGNED_OUT_ROUTES,
): boolean {
  const host = url.hostname.toLowerCase();
  const entry = Object.entries(routes).find(([allowed]) => host === allowed || host.endsWith(`.${allowed}`));
  return !!entry?.[1].some((route) => (route.methods as readonly string[]).includes(method) && (
    route.path.endsWith("/")
      ? url.pathname.startsWith(route.path)
      : url.pathname === route.path || url.pathname.startsWith(`${route.path}/`)
  ));
}
const MAX_BODY_BYTES = 5 * 1024 * 1024;
/** Plugin request bodies are small JSON; anything near this is not one. */
const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_TIMEOUT_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 20_000;

/**
 * Rejects anything that is not a plain https host on the allowlist.
 *
 * IP literals are refused outright rather than range-checked: no allowlisted
 * host needs one, and it removes the entire class of "does this address point
 * somewhere internal" bugs, including the decimal and IPv6-mapped spellings
 * that defeat naive checks.
 */
export function validateProxyTarget(
  rawUrl: unknown,
  hosts: readonly string[] = PROXY_ALLOWED_HOSTS,
): { url: URL } | { error: string; status: number } {
  if (typeof rawUrl !== "string" || rawUrl.length > 2_048) {
    return { error: "A target URL is required.", status: 400 };
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    // Intentional ignore: an unparsable target URL is the caller's input error, answered with a 400 here.
    return { error: "The target URL is not valid.", status: 400 };
  }
  if (url.protocol !== "https:") {
    return { error: "Only https targets are allowed.", status: 400 };
  }
  if (url.username || url.password) {
    return { error: "Credentials in the URL are not allowed.", status: 400 };
  }
  if (url.port && url.port !== "443") {
    return { error: "Only the default https port is allowed.", status: 400 };
  }
  if (/^\d|^\[|:/.test(url.hostname) || url.hostname === "localhost") {
    return { error: "The target host is not allowed.", status: 403 };
  }
  if (!isProxiedHost(url.hostname, hosts)) {
    return { error: "The target host is not on the plugin allowlist.", status: 403 };
  }
  return { url };
}

function proxyError(message: string, status: number, headers: Record<string, string> = {}): Response {
  return Response.json({ error: message }, { status, headers: { "cache-control": "no-store", ...headers } });
}

/** The pane shows `error` as is, so it says what happened in plain words. */
function upstreamFailure(error: unknown): Response {
  const timedOut = error instanceof Error && error.name === "TimeoutError";
  return proxyError(timedOut ? "The data source timed out. Try again shortly." : "The data source could not be reached. Try again shortly.", 504);
}

export interface HttpProxyOptions {
  /** Rate limits the caller, by user when signed in. One per isolate, so its cache is shared. */
  sessions: ProxySessionGate;
  /**
   * The limit on signed-out calls across isolates (Cloudflare's rate limiting
   * binding): false once the caller's address, or signed-out callers as a
   * whole, have had their share. Absent where there is none, as in tests.
   */
  signedOutLimit?: (request: Request) => Promise<boolean>;
  signedOutRoutes?: Readonly<Record<string, readonly SignedOutRoute[]>>;
  /** Reaches the Gloomberb API for that check. */
  fetchApi: (request: Request) => Promise<Response>;
  /** Reaches the plugin's target. */
  fetchUpstream?: typeof fetch;
  hosts?: readonly string[];
}

/**
 * Note the upstream request is built only from the envelope. Forwarding the
 * incoming request's headers would hand the caller's Gloomberb session cookie
 * to a third party, which is the opposite of what this exists to do.
 */
export async function handleHttpProxy(request: Request, options: HttpProxyOptions): Promise<Response> {
  const { sessions, fetchApi, fetchUpstream = fetch, hosts = PROXY_ALLOWED_HOSTS, signedOutRoutes = SIGNED_OUT_ROUTES } = options;
  if (request.method !== "POST") {
    return proxyError("Method not allowed", 405);
  }
  // Browsers send Origin on every POST, same-origin included, and the web app
  // is the only caller. A request without one did not come from the terminal.
  if (request.headers.get("origin") !== new URL(request.url).origin) {
    return proxyError("Origin not allowed", 403);
  }
  const admission = await sessions.admit(request, fetchApi);
  if (!admission.ok) {
    const headers: Record<string, string> = admission.retryAfterSeconds
      ? { "retry-after": String(admission.retryAfterSeconds) }
      : {};
    return proxyError(admission.error, admission.status, headers);
  }

  const declaredLength = Number(request.headers.get("content-length") ?? 0);
  const raw = declaredLength > MAX_REQUEST_BYTES ? null : await readBytesWithin(request.body, MAX_REQUEST_BYTES);
  if (raw === null) {
    return proxyError("The plugin request is too large.", 413);
  }
  let payload: { url?: unknown; init?: unknown };
  try {
    payload = JSON.parse(new TextDecoder().decode(raw)) as { url?: unknown; init?: unknown };
  } catch {
    return proxyError("The request body is not valid JSON.", 400);
  }
  if (!payload || typeof payload !== "object") {
    return proxyError("The request body is not valid JSON.", 400);
  }

  const target = validateProxyTarget(payload.url, hosts);
  if ("error" in target) return proxyError(target.error, target.status);

  const init = readRequestInit(payload.init);
  if (!PROXY_METHODS.has(init.method)) {
    return proxyError("Method not allowed", 405);
  }
  if (!admission.signedIn) {
    if (!signedOutRouteAllows(target.url, init.method, signedOutRoutes)) {
      return proxyError("Sign in to Gloom to send this request.", 401);
    }
    if (options.signedOutLimit && !(await options.signedOutLimit(request).catch(() => {
      console.warn("[http-proxy] Could not check the signed-out rate limit; the request went ahead");
      return true;
    }))) {
      return proxyError("Too many requests right now. Sign in to Gloom, or try again in a minute.", 429, { "retry-after": "60" });
    }
  }

  const signal = AbortSignal.timeout(Math.min(init.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS));
  let result: ProxyUpstreamResult;
  try {
    result = await fetchCheckingRedirects(target.url, init, {
      fetch: fetchUpstream,
      // Every hop passes the checks the first URL passed: a signed-out caller
      // is held to the signed-out routes wherever a redirect points.
      check: (url, method) => {
        const hop = validateProxyTarget(url, hosts);
        if ("error" in hop || admission.signedIn || signedOutRouteAllows(hop.url, method, signedOutRoutes)) return hop;
        return { error: "Sign in to Gloom to follow it.", status: 401 };
      },
      signal,
    });
  } catch (error) {
    return upstreamFailure(error);
  }
  if ("error" in result) return proxyError(result.error, result.status);
  const { response } = result;

  // Refused before reading when the upstream says up front it is too big. The
  // streamed cap below still applies, since the header can be absent or wrong.
  // A binary body costs a third more as base64, and the envelope is built in
  // memory, so the cap also keeps one response well inside an isolate's memory.
  const tooLarge = `The upstream response is larger than ${MAX_BODY_BYTES / (1024 * 1024)} MB.`;
  if (init.method !== "HEAD" && Number(response.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
    await response.body?.cancel().catch(() => {
      // Intentional ignore: the refused body is dropped either way, and the 502 below answers the caller.
    });
    return proxyError(tooLarge, 502);
  }
  let body: Uint8Array | null;
  try {
    body = await readBytesWithin(response.body, MAX_BODY_BYTES);
  } catch (error) {
    return upstreamFailure(error);
  }
  if (body === null) return proxyError(tooLarge, 502);

  // `set-cookie` comes back in `setCookie`, never as a header, so a third party
  // cannot set cookies on the Gloomberb origin.
  const envelope: HttpProxyResponseEnvelope = { ...toResponseHead(response), ...encodeResponseBody(body) };
  return Response.json(envelope, { headers: { "cache-control": "no-store" } });
}
