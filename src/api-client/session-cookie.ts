/** The cloud session cookie, under the `__Secure-` name the API sets over HTTPS and the plain one. */
export const SESSION_COOKIE_NAMES = ["__Secure-gloomberb.session_token", "gloomberb.session_token"] as const;

export const SESSION_BINDING_HEADER = "x-gloom-session-binding";
export const EXPECTED_SESSION_BINDING_HEADER = "x-gloom-expected-session-binding";
export const SESSION_BINDING_META = "gloom-session-binding";
export const NO_SESSION_COOKIE = "absent";

const SESSION_BINDING_HEX = /^[a-f0-9]{64}$/;

export function isValidSessionBinding(value: string | null | undefined): value is string {
  return typeof value === "string" && SESSION_BINDING_HEX.test(value);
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
