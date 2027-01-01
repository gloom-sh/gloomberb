import { hashSessionCookiePairs, SESSION_COOKIE_NAMES } from "../../api-client/session-cookie";

function extractRequestSessionCookies(cookieHeader: string | null): Map<string, string[]> {
  const byName = new Map<string, string[]>();
  if (!cookieHeader) return byName;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1);
    if (!(SESSION_COOKIE_NAMES as readonly string[]).includes(name) || !value) continue;
    const list = byName.get(name);
    if (list) list.push(value);
    else byName.set(name, [value]);
  }
  return byName;
}

function readSetCookieHeaders(headers: Headers): string[] {
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

function cookieMapToPairs(byName: ReadonlyMap<string, string[]>): Array<{ name: string; value: string }> {
  const pairs: Array<{ name: string; value: string }> = [];
  for (const name of SESSION_COOKIE_NAMES) {
    const values = byName.get(name);
    if (!values) continue;
    for (const value of values) pairs.push({ name, value });
  }
  return pairs;
}

export async function sessionCookieBinding(request: Request): Promise<string> {
  return hashSessionCookiePairs(cookieMapToPairs(extractRequestSessionCookies(request.headers.get("cookie"))));
}

/**
 * Computes the effective session cookie binding after applying any session
 * `Set-Cookie` headers emitted by `response`. When `requireSetCookie` is true,
 * returns null if `response` did not write a session cookie.
 */
export async function responseSessionCookieBinding(
  request: Request,
  response: Response,
  requireSetCookie = false,
): Promise<string | null> {
  const cookies = extractRequestSessionCookies(request.headers.get("cookie"));
  const isHttps = new URL(request.url).protocol === "https:";
  let updated = false;
  for (const raw of readSetCookieHeaders(response.headers)) {
    const parts = raw.split(";");
    const first = parts[0]?.trim() ?? "";
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (!(SESSION_COOKIE_NAMES as readonly string[]).includes(name)) continue;
    let secure = false;
    let expired = value.length === 0;
    for (const attribute of parts.slice(1)) {
      const trimmed = attribute.trim();
      const attrEq = trimmed.indexOf("=");
      const key = (attrEq < 0 ? trimmed : trimmed.slice(0, attrEq)).trim().toLowerCase();
      const attrValue = attrEq < 0 ? "" : trimmed.slice(attrEq + 1).trim();
      if (key === "secure") secure = true;
      else if (key === "max-age") {
        const maxAge = Number(attrValue);
        if (Number.isFinite(maxAge) && maxAge <= 0) expired = true;
      } else if (key === "expires") {
        const timestamp = Date.parse(attrValue);
        if (Number.isFinite(timestamp) && timestamp <= Date.now()) expired = true;
      }
    }
    if ((secure || name.startsWith("__Secure-")) && !isHttps) continue;
    if (expired) {
      cookies.delete(name);
    } else {
      cookies.set(name, [value]);
    }
    updated = true;
  }
  if (requireSetCookie && !updated) return null;
  return hashSessionCookiePairs(cookieMapToPairs(cookies));
}
