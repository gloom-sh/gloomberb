/** The cloud session cookie, under the `__Secure-` name the API sets over HTTPS and the plain one. */
export const SESSION_COOKIE_NAMES = ["__Secure-gloomberb.session_token", "gloomberb.session_token"] as const;

export const SESSION_BINDING_HEADER = "x-gloom-session-binding";
export const EXPECTED_SESSION_BINDING_HEADER = "x-gloom-expected-session-binding";
export const EXPECTED_SESSION_BINDING_QUERY = "sessionBinding";
/** A guest socket must match this cookie at the Worker and reach the API without it. */
export const GUEST_SOCKET_BINDING_PREFIX = "guest:";
export const SESSION_BINDING_META = "gloom-session-binding";
export const NO_SESSION_COOKIE = "absent";

const SESSION_BINDING_HEX = /^[a-f0-9]{64}$/;

export function isValidSessionBinding(value: string | null | undefined): value is string {
  return typeof value === "string" && SESSION_BINDING_HEX.test(value);
}

const ACCOUNT_SCOPED_API_PREFIXES = [
  "/api/account",
  "/api/activity",
  "/api/askg",
  "/api/assist",
  "/api/brokers",
  "/api/chat",
  "/api/cloud/app-attention",
  "/api/cloud/auth/send-verification",
  "/api/cloud/equity-screener/saved",
  "/api/cloud/search/saved",
  "/api/feedback",
  "/api/layouts",
  "/api/mobile/alerts",
  "/api/notes",
  "/api/roadmap",
  "/api/sync",
  "/api/teams",
  "/api/theses",
  "/api/views",
] as const;

function matchesApiPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/**
 * `/api/*` paths that read or mutate account-scoped / private data and must
 * never cross accounts on an ambient browser session cookie.
 */
export function isAccountScopedApiPath(pathname: string): boolean {
  if (ACCOUNT_SCOPED_API_PREFIXES.some((prefix) => matchesApiPrefix(pathname, prefix))) {
    return true;
  }
  if (matchesApiPrefix(pathname, "/api/stripe")) {
    return !matchesApiPrefix(pathname, "/api/stripe/cloud/guest-checkout")
      && !matchesApiPrefix(pathname, "/api/stripe/cloud/trial-check");
  }
  return false;
}

/**
 * Routes that mutate account/session state and require an explicit signed-in
 * `X-Gloom-Expected-Session-Binding` precondition matching the ambient cookie.
 *
 * Guests can report activity and feedback without a cookie. With
 * a cookie these requests still need a matching binding for attribution.
 */
export function requiresExpectedSessionBinding(method: string, pathname: string): boolean {
  const upper = method.toUpperCase();
  if (upper === "POST" && (pathname === "/api/activity/research" || pathname === "/api/feedback")) {
    return false;
  }
  if (upper === "GET" || upper === "HEAD" || upper === "OPTIONS") return false;
  // Share reads are public, including the ownership check and open redirect.
  if (matchesApiPrefix(pathname, "/api/shares") || isAccountScopedApiPath(pathname)) return true;
  if (upper === "POST" && (pathname === "/api/auth/change-password" || pathname === "/api/auth/sign-out")) {
    return true;
  }
  return false;
}

/**
 * Computes a deterministic, non-secret SHA-256 binding for the active session
 * cookie pairs in canonical `SESSION_COOKIE_NAMES` order.
 */
export async function hashSessionCookiePairs(
  pairs: readonly { name: string; value: string }[],
): Promise<string> {
  const byName = new Map<string, string[]>();
  for (const { name, value } of pairs) {
    if (!(SESSION_COOKIE_NAMES as readonly string[]).includes(name) || !value) continue;
    const list = byName.get(name);
    if (list) list.push(value);
    else byName.set(name, [value]);
  }
  const ordered: string[] = [];
  for (const name of SESSION_COOKIE_NAMES) {
    const values = byName.get(name);
    if (!values) continue;
    for (const value of values) ordered.push(`${name}=${value}`);
  }
  if (ordered.length === 0) return NO_SESSION_COOKIE;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`gloom-display-session-v1\n${ordered.join(";")}`),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
