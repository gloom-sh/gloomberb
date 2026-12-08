import allowed from "./plugin-proxy-hosts.json";

/** Hosts the hosted web app is allowed to reach through the worker proxy. */
export const PROXY_ALLOWED_HOSTS: readonly string[] = allowed.hosts;

/**
 * Declared hosts the browser calls directly instead of through the proxy,
 * because they answer the terminal's origin with CORS headers and need no
 * header a browser cannot set. The worker lists them in `connect-src`, and
 * the generator leaves them off the proxy list, so a request to one never
 * costs a worker round trip or a slot in anyone's rate limit.
 *
 * Add a host here only after checking that it sends
 * `access-control-allow-origin` for https://term.gloom.sh on the requests the
 * plugin makes, and on their preflight when the plugin sends a header outside
 * the CORS-safelisted ones (`Authorization`, say). The browser transport
 * leaves `User-Agent` off these requests, so it never causes a preflight.
 */
export const WEB_DIRECT_HOSTS: readonly string[] = [
  "api.alternative.me",
  "api.fiscaldata.treasury.gov",
  // growthepie sends CORS headers, serves a ~3.5 MB fundamentals payload, and enforces a tight per-IP rate limit.
  "api.growthepie.com",
  // TheBuildout sends CORS headers (including Authorization preflight) and its world-map feed passes the proxy's 5 MB cap.
  "api.thebuildout.ai",
  // Polymarket's read APIs and Pascal's market feed send CORS headers and can pass the proxy's 5 MB cap.
  "clob.polymarket.com",
  "data-api.polymarket.com",
  "data.pascal.trade",
  "gamma-api.polymarket.com",
  // Hacker News sends CORS headers and loads one item per story (~50 requests per feed).
  "hacker-news.firebaseio.com",
];

/** Third-party WebSocket hosts bundled plugins open directly from the browser. */
export const WEB_DIRECT_WS_HOSTS: readonly string[] = [
  "ws-subscriptions-clob.polymarket.com",
];

/** The worker route the browser posts proxied requests to. */
export const HTTP_PROXY_PATH = "/http-proxy";

/** Matches a host exactly, or as a subdomain of an allowed parent. */
export function isProxiedHost(hostname: string, hosts: readonly string[] = PROXY_ALLOWED_HOSTS): boolean {
  const host = hostname.toLowerCase();
  return hosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}
