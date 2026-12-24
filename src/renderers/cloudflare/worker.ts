import { handleHttpProxy } from "./http-proxy";
import { anonymousRateKey, createProxySessionGate } from "./proxy-session";
import { HTTP_PROXY_PATH, WEB_DIRECT_HOSTS, WEB_DIRECT_WS_HOSTS } from "../../utils/plugin-proxy-hosts";
import { SESSION_BINDING_HEADER, SESSION_BINDING_META } from "../../api-client/session-cookie";
import { sessionCookieBinding } from "./session-binding";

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
}

/**
 * The isolate's own window can be dodged by landing on many isolates, so a
 * signed-out call also counts against Cloudflare's limits per address and
 * for every signed-out caller together. Either one spent refuses it.
 */
export function signedOutProxyLimit(env: WorkerEnv): ((request: Request) => Promise<boolean>) | undefined {
  const { SIGNED_OUT_PROXY_PER_ADDRESS: perAddress, SIGNED_OUT_PROXY_TOTAL: total } = env;
  if (!perAddress && !total) return undefined;
  return async (request) => {
    if (perAddress && !(await perAddress.limit({ key: anonymousRateKey(request) })).success) return false;
    return !total || (await total.limit({ key: "signed-out" })).success;
  };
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

/** Crawling stays allowed on purpose. */
const ROBOTS_TXT = "User-agent: *\nAllow: /\n";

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
const CONNECT_SRC = [
  "'self'",
  "https://api.github.com",
  "https://plugins.gloom.sh",
  "https://gloom.sh",
  ...WEB_DIRECT_HOSTS.map((host) => `https://${host}`),
  ...WEB_DIRECT_WS_HOSTS.map((host) => `wss://${host}`),
].join(" ");

export const SECURITY_HEADERS = {
  "content-security-policy": `default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; script-src 'self'; frame-src 'self' ${DESKTOP_APP_LINKS}; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; media-src 'self' https:; connect-src ${CONNECT_SRC}; form-action 'self'; upgrade-insecure-requests`,
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
  "referrer-policy": "strict-origin-when-cross-origin",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
} as const;

export function withSecurityHeaders(response: Response, options: { share?: boolean; noindex?: boolean; keep?: "immutable" | "daily" } = {}): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  const html = (headers.get("content-type") ?? "").includes("text/html");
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

async function proxyApi(request: Request, fetchApi: ApiFetch): Promise<Response> {
  const url = new URL(request.url);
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
  const upstreamUrl = apiUpstreamUrl(url);
  if (!upstreamUrl) return Response.json({ error: "Not found" }, { status: 404 });
  const response = await fetchApi(new Request(upstreamUrl, request));
  if (url.pathname !== "/api/auth/get-session" || request.method !== "GET") return response;
  const headers = new Headers(response.headers);
  headers.delete(SESSION_BINDING_HEADER);
  headers.set("cache-control", "private, no-store");
  if (response.ok && !request.headers.has("authorization")) {
    headers.set(SESSION_BINDING_HEADER, await sessionCookieBinding(request));
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export async function handleRequest(request: Request, env: WorkerEnv, fetchApi: ApiFetch = fetch): Promise<Response> {
  const url = new URL(request.url);
  if (API_PATH.test(url.pathname)) return proxyApi(request, fetchApi);
  // Before the GET/HEAD gate below, since plugin requests arrive as POST.
  if (url.pathname === HTTP_PROXY_PATH) {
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
    return withSecurityHeaders(await env.ASSETS.fetch(assetRequest), { share: true });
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
  const asset = withSecurityHeaders(response, { noindex: deepLink, keep });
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
