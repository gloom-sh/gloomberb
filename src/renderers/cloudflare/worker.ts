import { BOUND_WEB_API_PATH, canonicalWebApiPath } from "../../api-client/base-url";
import { handleHttpProxy } from "./http-proxy";
import { anonymousRateKey, createProxySessionGate } from "./proxy-session";
import {
  classifyWorkerRequest,
  hasSameOriginContext,
  hasSessionCookie,
  isAuthApiPath,
  isTopLevelApiPath,
  isWebSocketUpgrade,
} from "./request-guard";
import { HTTP_PROXY_PATH, WEB_DIRECT_HOSTS, WEB_DIRECT_WS_HOSTS } from "../../utils/plugin-proxy-hosts";
import {
  EXPECTED_SESSION_BINDING_HEADER,
  EXPECTED_SESSION_BINDING_QUERY,
  GUEST_SOCKET_BINDING_PREFIX,
  isAccountScopedApiPath,
  isValidSessionBinding,
  NO_SESSION_COOKIE,
  requiresExpectedSessionBinding,
  SESSION_BINDING_HEADER,
  SESSION_BINDING_META,
  SESSION_COOKIE_NAMES,
} from "../../api-client/session-cookie";
import { responseSessionCookieBinding, sessionCookieBinding } from "./session-binding";

interface StaticAssetsBinding {
  fetch(request: Request): Promise<Response>;
}

/** Cloudflare's rate limiting binding: counts per key, per location, across isolates. */
interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface WorkerEnv {
  ASSETS: StaticAssetsBinding;
  /** Signed-out plugin proxy calls per address (wrangler.jsonc `ratelimits`). */
  SIGNED_OUT_PROXY_PER_ADDRESS?: RateLimitBinding;
  /** Signed-out plugin proxy calls from everyone together. */
  SIGNED_OUT_PROXY_TOTAL?: RateLimitBinding;
  /** Signed-out `/api/*` calls per address (wrangler.jsonc `ratelimits`). */
  SIGNED_OUT_API_PER_ADDRESS?: RateLimitBinding;
  /** Signed-out `/api/*` calls from everyone together. */
  SIGNED_OUT_API_TOTAL?: RateLimitBinding;
}

function createSignedOutLimit(
  perAddress: RateLimitBinding | undefined,
  total: RateLimitBinding | undefined,
): ((request: Request) => Promise<boolean>) | undefined {
  if (!perAddress && !total) return undefined;
  return async (request) => {
    if (perAddress && !(await perAddress.limit({ key: anonymousRateKey(request) })).success) return false;
    return !total || (await total.limit({ key: "signed-out" })).success;
  };
}

/**
 * The isolate's own window can be dodged by landing on many isolates, so a
 * signed-out call also counts against Cloudflare's limits per address and
 * for every signed-out caller together. Either one spent refuses it.
 */
export function signedOutProxyLimit(env: WorkerEnv): ((request: Request) => Promise<boolean>) | undefined {
  return createSignedOutLimit(env.SIGNED_OUT_PROXY_PER_ADDRESS, env.SIGNED_OUT_PROXY_TOTAL);
}

export function signedOutApiLimit(env: WorkerEnv): ((request: Request) => Promise<boolean>) | undefined {
  return createSignedOutLimit(env.SIGNED_OUT_API_PER_ADDRESS, env.SIGNED_OUT_API_TOTAL);
}

const SHARE_PATH = /^\/s\/[a-f0-9]{32}\/?$/;
const LAYOUT_SHARE_PATH = /^\/l\/[a-f0-9]{32}\/?$/;
const API_PATH = /^\/api(?:\/|$)/;
const APPLE_APP_SITE_ASSOCIATION_PATH = "/.well-known/apple-app-site-association";
const ROBOTS_PATH = "/robots.txt";
/**
 * Files the web build names after their contents (`main-<hash>.js`, the launch frame, the bundled
 * plugins: `withContentHash` in scripts/build-web.ts, the first 16 hex digits of a SHA-256).
 */
export const IMMUTABLE_ASSET_PATH = /^\/assets\/.+-[a-f0-9]{16}\.(?:js|css)$/;
const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
/** The icons and the install manifest keep their names from build to build. */
const DAILY_ASSET_PATH = /^\/(?:favicon\.(?:ico|svg)|manifest\.webmanifest|app-icon-\d+\.png)$/;
const DAILY_CACHE_CONTROL = "public, max-age=86400";
/**
 * HTML documents stay uncached (`no-store`) and carry `no-transform` so
 * Cloudflare skips auto-injecting its Web Analytics beacon script into the
 * document (which `script-src 'self'` refuses). JS and CSS assets omit
 * `no-transform` so edge compression still applies to the bundles.
 */
const HTML_CACHE_CONTROL = "no-store, no-transform";

const AI_ROBOTS_DISALLOW = [
  "GPTBot",
  "OAI-SearchBot",
  "ChatGPT-User",
  "ClaudeBot",
  "Claude-User",
  "Claude-SearchBot",
  "anthropic-ai",
  "PerplexityBot",
  "Perplexity-User",
  "Google-Extended",
  "CCBot",
  "Bytespider",
  "Amazonbot",
  "meta-externalagent",
  "meta-webindexer",
  "MistralAI-User",
  "DuckAssistBot",
  "Applebot-Extended",
  "Diffbot",
  "Cohere-ai",
] as const;

/**
 * Disallow known AI crawlers and automated fetchers while keeping `Allow: /`
 * under `*` so search engines can still read `x-robots-tag: noindex` on deep
 * links. `/api/` and `/http-proxy` are disallowed for every crawler.
 */
const ROBOTS_TXT = [
  ...AI_ROBOTS_DISALLOW.map((agent) => `User-agent: ${agent}\nDisallow: /\n`),
  "User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /http-proxy\n",
].join("\n");

/**
 * Lets the iOS app claim `https://term.gloom.sh/s/...` share links.
 *
 * Apple fetches this over HTTPS with its own client, so it has to be a direct
 * 200 with JSON content type: a redirect, an HTML error page, or a 404 all
 * silently disable universal links with no visible failure on device.
 *
 * The path list mirrors `SHARE_PATH` above. Only pane/content shares are
 * claimed. Layout permalinks stay in the browser so their page can preview the
 * workspace and hand it to the hosted terminal as an editable copy.
 *
 * `3XQML3UV65` is the Apple team id that prefixes the app id.
 */
const APPLE_APP_SITE_ASSOCIATION = {
  applinks: {
    details: [
      {
        appIDs: ["3XQML3UV65.sh.gloom.companion"],
        components: [{ "/": "/s/*", comment: "Public portfolio shares" }],
      },
    ],
  },
} as const;
const API_ORIGIN = "https://api.gloom.sh";
const API_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
type ApiFetch = (request: Request) => Promise<Response>;
/** Module scope, so every request this isolate serves shares one session cache. */
const proxySessions = createProxySessionGate({ sessionUrl: `${API_ORIGIN}/auth/get-session` });
const apiSessions = createProxySessionGate({
  sessionUrl: `${API_ORIGIN}/auth/get-session`,
  requestsPerWindow: 1200,
});
const FAILED_SESSION_CHECK_WINDOW_MS = 60_000;
const FAILED_SESSION_CHECK_LIMIT = 5;
const FAILED_SESSION_CHECK_MAX_ENTRIES = 1_000;
const failedSessionChecks = new Map<string, { startedAt: number; count: number }>();

function failedSessionCheckAllowed(key: string, at: number): boolean {
  const entry = failedSessionChecks.get(key);
  if (!entry) return true;
  if (at - entry.startedAt >= FAILED_SESSION_CHECK_WINDOW_MS) {
    failedSessionChecks.delete(key);
    return true;
  }
  return entry.count < FAILED_SESSION_CHECK_LIMIT;
}

function recordFailedSessionCheck(key: string, at: number): void {
  const entry = failedSessionChecks.get(key);
  if (entry && at - entry.startedAt < FAILED_SESSION_CHECK_WINDOW_MS) {
    entry.count += 1;
    return;
  }
  failedSessionChecks.delete(key);
  if (failedSessionChecks.size >= FAILED_SESSION_CHECK_MAX_ENTRIES) {
    for (const [otherKey, other] of failedSessionChecks) {
      if (at - other.startedAt >= FAILED_SESSION_CHECK_WINDOW_MS) failedSessionChecks.delete(otherKey);
    }
    while (failedSessionChecks.size >= FAILED_SESSION_CHECK_MAX_ENTRIES) {
      const oldest = failedSessionChecks.keys().next().value;
      if (oldest === undefined) break;
      failedSessionChecks.delete(oldest);
    }
  }
  failedSessionChecks.set(key, { startedAt: at, count: 1 });
}

async function isConfirmedSignedInSession(request: Request, fetchApi: ApiFetch): Promise<boolean> {
  if (!hasSessionCookie(request)) return false;
  const rateKey = anonymousRateKey(request);
  const at = Date.now();
  if (!failedSessionCheckAllowed(rateKey, at)) return false;
  const admission = await apiSessions.admit(request, fetchApi);
  if (admission.ok && admission.signedIn) return true;
  if (admission.ok && !admission.signedIn) recordFailedSessionCheck(rateKey, at);
  return false;
}

/**
 * The desktop app's own links. Open in Desktop App hands one to the system
 * from a hidden frame (renderers/browser/ui-host.tsx), and a frame may only go
 * where `frame-src` says. The scheme loads no page: the browser asks before
 * it passes the link to the app, or does nothing when no app answers it.
 */
const DESKTOP_APP_LINKS = "gloomberb:";

/**
 * What the page may fetch: itself (the API and the plugin proxy are both
 * same-origin), the app's own hosts, and the plugin hosts the browser calls
 * directly. Every other plugin host goes through the proxy.
 */
const DIRECT_CONNECTIONS = [
  "https://api.github.com",
  "https://plugins.gloom.sh",
  "https://gloom.sh",
  ...WEB_DIRECT_HOSTS.map((host) => `https://${host}`),
  ...WEB_DIRECT_WS_HOSTS.map((host) => `wss://${host}`),
].join(" ");

// Already open documents have the old policy. New ones can only use the
// bound API, even for a direct fetch, an upload, or a socket without a query.
function documentConnections(origin: string): string {
  return [
    origin + BOUND_WEB_API_PATH + "/",
    origin.replace(/^http/, "ws") + BOUND_WEB_API_PATH + "/",
    origin + HTTP_PROXY_PATH,
    origin + "/assets/",
    DIRECT_CONNECTIONS,
  ].join(" ");
}

function contentSecurityPolicy(connections: string): string {
  return `default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; script-src 'self'; frame-src 'self' ${DESKTOP_APP_LINKS}; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; media-src 'self' https:; connect-src ${connections}; form-action 'none'; upgrade-insecure-requests`;
}

export const SECURITY_HEADERS = {
  "content-security-policy": contentSecurityPolicy(`'self' ${DIRECT_CONNECTIONS}`),
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
  "referrer-policy": "strict-origin-when-cross-origin",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
} as const;

export function withSecurityHeaders(response: Response, options: { origin?: string; share?: boolean; noindex?: boolean; keep?: "immutable" | "daily" } = {}): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  const html = (headers.get("content-type") ?? "").includes("text/html");
  if (html && options.origin) {
    headers.set("content-security-policy", contentSecurityPolicy(documentConnections(options.origin)));
  }
  if (options.share) headers.set("x-robots-tag", "noindex, nofollow, noarchive");
  else if (options.noindex && html) headers.set("x-robots-tag", "noindex");
  if (html) headers.set("cache-control", HTML_CACHE_CONTROL);
  else if (options.keep && (response.ok || response.status === 304)) {
    headers.set("cache-control", options.keep === "immutable" ? IMMUTABLE_CACHE_CONTROL : DAILY_CACHE_CONTROL);
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * Where a `/api/...` request goes: the API origin followed by the rest of the
 * path, which must start with exactly one slash. The path is appended, never
 * resolved against the origin, since `//host/x` (or `\host/x`, which the URL
 * parser reads as the same) resolves to another host. Anything that does not
 * end up on the API origin gets no upstream.
 */
function apiUpstreamUrl(url: URL): URL | null {
  const path = url.pathname.slice("/api".length) || "/";
  if (!path.startsWith("/") || /^\/[/\\]/.test(path)) return null;
  const upstream = new URL(`${API_ORIGIN}${path}${url.search}`);
  return upstream.origin === API_ORIGIN ? upstream : null;
}

/** The visitor's country, for the API; only this Worker sets it. */
const COUNTRY_HEADER = "x-gloom-country";

const AUTH_COOKIE_NAMES = new Set<string>([
  ...SESSION_COOKIE_NAMES,
  "gloomberb.session_data",
  "__Secure-gloomberb.session_data",
  "gloomberb.dont_remember",
  "__Secure-gloomberb.dont_remember",
]);

// A read can finish after a different login, including a top-level OAuth redirect.
// The browser applies Set-Cookie before the client can discard a stale response.
function withoutAuthCookies(response: Response): Response {
  if (!response.headers.has("set-cookie")) return response;
  const cookies = response.headers.getSetCookie();
  const retained = cookies.filter(cookie => !AUTH_COOKIE_NAMES.has(cookie.split("=", 1)[0]!.trim()));
  if (retained.length === cookies.length) return response;
  const filtered = new Response(response.body, response);
  filtered.headers.delete("set-cookie");
  for (const cookie of retained) filtered.headers.append("set-cookie", cookie);
  return filtered;
}

function responseSessionBindingMode(method: string, pathname: string): "session" | "share" | "response" | "set-cookie" | null {
  if (method === "GET" || method === "HEAD") {
    if (pathname === "/api/auth/get-session") return "session";
    if (/^\/api\/shares\/[^/]+\/?$/.test(pathname)) return "share";
  }
  if (method === "POST" && pathname === "/api/auth/change-password") return "response";
  if (
    method === "POST"
    && (
      pathname === "/api/auth/sign-in/email"
      || pathname === "/api/auth/sign-up/email"
      || pathname === "/api/auth/one-tap/callback"
    )
  ) return "set-cookie";
  return null;
}

function cookieFenceResponse(): Response {
  return withSecurityHeaders(Response.json(
    { error: "cookie_fence", message: "Your session changed in another tab. Refresh and try again." },
    { status: 409, headers: { "cache-control": "no-store" } },
  ));
}

function matchesFetchMetadata(request: Request, wsUpgrade: boolean): boolean {
  const destination = request.headers.get("sec-fetch-dest");
  if (destination !== null && destination !== "empty") return false;
  const mode = request.headers.get("sec-fetch-mode");
  if (wsUpgrade) return mode === null || mode === "websocket";
  // Forms and navigations can send the same Origin and Referer as a fetch.
  return mode === "cors" || mode === "same-origin";
}

// Pages opened before the bound API shipped cannot learn a new HTTP header
// or WebSocket URL on reconnect. Only their same-origin browser traffic can
// use the old path. Never retry a failed binding as an unbound request.
function legacyBrowserRequest(request: Request, url: URL): boolean {
  if (!hasSameOriginContext(request, url) || !hasSessionCookie(request)) return false;
  if (!isWebSocketUpgrade(request)) return matchesFetchMetadata(request, false);
  // Upgrade metadata was checked in proxyApi. Some browsers omit it on sockets.
  return url.pathname === "/api/cloud/ws" && request.headers.get("origin") === url.origin
    && (request.headers.has("sec-fetch-mode") || !!request.headers.get("sec-websocket-key"));
}

async function proxyApi(request: Request, env: WorkerEnv, fetchApi: ApiFetch): Promise<Response> {
  const url = new URL(request.url);
  const pathname = canonicalWebApiPath(url.pathname);
  const boundApi = pathname !== url.pathname;
  url.pathname = pathname;
  if (!API_METHODS.has(request.method)) {
    return Response.json({ error: "Method not allowed" }, {
      status: 405,
      headers: { Allow: [...API_METHODS].join(", ") },
    });
  }
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) {
    return Response.json({ error: "Origin not allowed" }, { status: 403 });
  }
  const read = request.method === "GET" || request.method === "HEAD";
  const topLevelApi = read && isTopLevelApiPath(url.pathname);
  if (!topLevelApi && !hasSameOriginContext(request, url)) {
    return withSecurityHeaders(
      Response.json({ error: "Same-origin request required" }, {
        status: 403,
        headers: { "cache-control": "no-store" },
      }),
    );
  }
  const upstreamUrl = apiUpstreamUrl(url);
  if (!upstreamUrl) return Response.json({ error: "Not found" }, { status: 404 });
  const wsUpgrade = isWebSocketUpgrade(request);
  if (wsUpgrade && !matchesFetchMetadata(request, true)) return cookieFenceResponse();
  const expectedBinding = request.headers.get(EXPECTED_SESSION_BINDING_HEADER);
  const socketBindings = url.searchParams.getAll(EXPECTED_SESSION_BINDING_QUERY);
  if (socketBindings.length > 1 || (wsUpgrade ? expectedBinding !== null : socketBindings.length > 0)) {
    return cookieFenceResponse();
  }
  const wsBinding = socketBindings[0] ?? null;
  if (wsUpgrade) upstreamUrl.searchParams.delete(EXPECTED_SESSION_BINDING_QUERY);
  const guestSocket = wsBinding?.startsWith(GUEST_SOCKET_BINDING_PREFIX);
  const write = !read && request.method !== "OPTIONS";
  const boundWrite = boundApi && write;
  // Old share pages have no way to prove which session owned the snapshot.
  // They must reload before publishing or deleting with an ambient cookie.
  const shareWrite = write && /^\/api\/shares(?:\/|$)/.test(url.pathname);
  const legacy = !boundApi && !shareWrite && expectedBinding === null && wsBinding === null && legacyBrowserRequest(request, url);
  // A bearer-only request does not rely on a browser session. An extra
  // Authorization header must never bypass the check on an ambient cookie.
  const bearerOnly = request.headers.has("authorization") && !hasSessionCookie(request);
  if (!legacy && (!bearerOnly || guestSocket || (boundWrite && expectedBinding !== null))) {
    if (wsUpgrade) {
      const actualBinding = await sessionCookieBinding(request);
      // WebSockets always carry same-origin cookies. A guest can discard a
      // rejected cookie only while it still matches the one seen at discovery.
      const allowed = guestSocket
        ? url.pathname === "/api/cloud/ws"
          && !request.headers.has("authorization")
          && !url.searchParams.has("token")
          && isValidSessionBinding(actualBinding)
          && wsBinding === GUEST_SOCKET_BINDING_PREFIX + actualBinding
        : (wsBinding ?? NO_SESSION_COOKIE) === actualBinding;
      if (!allowed) return cookieFenceResponse();
    } else {
      const requiresSignedInBinding = requiresExpectedSessionBinding(request.method, url.pathname);
      const accountScoped = isAccountScopedApiPath(url.pathname);
      // Guest-capable writes (including telemetry and analysis queries) may
      // proceed cookieless, but must not silently adopt another tab's cookie.
      if (expectedBinding !== null || requiresSignedInBinding || accountScoped || boundWrite) {
        const actualBinding = await sessionCookieBinding(request);
        const allowed = expectedBinding === null || expectedBinding === NO_SESSION_COOKIE
          ? !requiresSignedInBinding && actualBinding === NO_SESSION_COOKIE
          : isValidSessionBinding(expectedBinding) && actualBinding === expectedBinding;
        if (!allowed) return cookieFenceResponse();
      }
    }
  }
  // Guests must still be able to sign in after exhausting their API quota.
  const quotaExempt = topLevelApi || isAuthApiPath(pathname) || wsUpgrade;
  const signedOutLimit = signedOutApiLimit(env);
  if (signedOutLimit && !quotaExempt) {
    let withinLimit = true;
    try {
      withinLimit = await signedOutLimit(request);
    } catch {
      console.warn("[worker] Signed-out API rate limit check failed; allowing request");
    }
    if (!withinLimit && !(await isConfirmedSignedInSession(request, fetchApi))) {
      return withSecurityHeaders(
        Response.json(
          { error: "Too many requests right now. Try again in a minute." },
          {
            status: 429,
            headers: { "cache-control": "no-store", "retry-after": "60" },
          },
        ),
      );
    }
  }
  const upstream = new Request(upstreamUrl, request);
  upstream.headers.delete(EXPECTED_SESSION_BINDING_HEADER);
  if (guestSocket) upstream.headers.delete("cookie");
  // Where the visitor is, which the API cannot see from a Worker's request: it names their prices.
  const country = (request as Request & { cf?: { country?: string } }).cf?.country;
  if (country) upstream.headers.set(COUNTRY_HEADER, country);
  else upstream.headers.delete(COUNTRY_HEADER);
  const response = await fetchApi(upstream);
  const bindingMode = responseSessionBindingMode(request.method, url.pathname);
  const filtered = !topLevelApi && read ? withoutAuthCookies(response) : response;
  if (!bindingMode) return filtered;
  // Bind the owner flag to the cookie that produced it, even if another tab
  // changes the cookie before the user chooses to delete this share.
  const headers = new Headers(filtered.headers);
  if (bindingMode === "session") headers.delete("set-cookie");
  headers.delete(SESSION_BINDING_HEADER);
  headers.set("cache-control", "private, no-store");
  const sessionRejected = bindingMode === "session" && response.status === 401;
  if ((response.ok || sessionRejected) && !request.headers.has("authorization")) {
    const nextBinding = bindingMode === "session" || bindingMode === "share"
      ? await sessionCookieBinding(request)
      : await responseSessionCookieBinding(request, response, bindingMode === "set-cookie");
    if (nextBinding) headers.set(SESSION_BINDING_HEADER, nextBinding);
  }
  return new Response(filtered.body, { status: filtered.status, statusText: filtered.statusText, headers });
}

export async function handleRequest(request: Request, env: WorkerEnv, fetchApi: ApiFetch = fetch): Promise<Response> {
  const url = new URL(request.url);
  const guard = classifyWorkerRequest(request, url);
  if (!guard.allowed) {
    return withSecurityHeaders(
      Response.json({ error: "Forbidden" }, { status: 403, headers: { "cache-control": "no-store" } }),
    );
  }
  if (API_PATH.test(url.pathname)) return proxyApi(request, env, fetchApi);
  // Before the GET/HEAD gate below, since plugin requests arrive as POST.
  if (url.pathname === HTTP_PROXY_PATH) {
    if (!hasSameOriginContext(request, url)) {
      return withSecurityHeaders(
        Response.json({ error: "Same-origin request required" }, { status: 403, headers: { "cache-control": "no-store" } }),
      );
    }
    return withSecurityHeaders(await handleHttpProxy(request, {
      sessions: proxySessions,
      fetchApi,
      signedOutLimit: signedOutProxyLimit(env),
    }));
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return withSecurityHeaders(Response.json({ error: "Method not allowed" }, {
      status: 405,
      headers: { Allow: "GET, HEAD" },
    }));
  }

  if (url.pathname === "/health") {
    return withSecurityHeaders(Response.json({ status: "ok" }));
  }

  // Served before the asset handler so it cannot be shadowed by a static file
  // or the SPA fallback, either of which would hand Apple HTML and quietly
  // break universal links.
  if (url.pathname === APPLE_APP_SITE_ASSOCIATION_PATH) {
    return withSecurityHeaders(
      Response.json(APPLE_APP_SITE_ASSOCIATION, {
        headers: { "cache-control": "public, max-age=3600" },
      }),
    );
  }
  // Without this the SPA fallback answers with the app's HTML.
  if (url.pathname === ROBOTS_PATH) {
    return withSecurityHeaders(new Response(ROBOTS_TXT, {
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=3600" },
    }));
  }
  const socialShare = SHARE_PATH.test(url.pathname) || LAYOUT_SHARE_PATH.test(url.pathname);
  if (socialShare) {
    const assetUrl = new URL("/share.html", url.origin);
    const assetRequest = new Request(assetUrl, { method: request.method, headers: request.headers });
    return withSecurityHeaders(await env.ASSETS.fetch(assetRequest), { share: true, origin: url.origin });
  }
  const requested = await env.ASSETS.fetch(request);
  if (requested.status === 404 && url.pathname.startsWith("/assets/")) {
    return withSecurityHeaders(new Response(null, { status: 404, headers: { "cache-control": "no-store" } }));
  }
  const response = requested.status === 404 && url.pathname !== "/"
    ? await env.ASSETS.fetch(new Request(new URL("/", url), request))
    : requested;
  // Deep links get the same Gloom shell, so links such as
  // `/?ticker=GPC&tab=executives` would be indexed as thin duplicates. Only the
  // bare root stays indexable.
  const deepLink = url.pathname !== "/" || url.search !== "";
  const keep = IMMUTABLE_ASSET_PATH.test(url.pathname) ? "immutable" : DAILY_ASSET_PATH.test(url.pathname) ? "daily" : undefined;
  const asset = withSecurityHeaders(response, { noindex: deepLink, keep, origin: url.origin });
  if (request.method !== "GET" || !asset.ok || !asset.headers.get("content-type")?.includes("text/html")) return asset;
  const binding = await sessionCookieBinding(request);
  return new HTMLRewriter().on("head", {
    element(head) { head.prepend(`<meta name="${SESSION_BINDING_META}" content="${binding}">`, { html: true }); },
  }).transform(asset);
}

export default {
  fetch(request: Request, env: WorkerEnv): Promise<Response> {
    return handleRequest(request, env);
  },
};
