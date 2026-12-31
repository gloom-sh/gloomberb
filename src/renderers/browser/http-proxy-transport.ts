import {
  createProxyResponse,
  toRequestEnvelope,
  type HttpProxyResponseEnvelope,
} from "../../utils/http-proxy-response";
import type { HttpFetchTransport } from "../../utils/http-transport";
import { HTTP_PROXY_PATH, isProxiedHost, PROXY_ALLOWED_HOSTS } from "../../utils/plugin-proxy-hosts";

/** Thrown when the worker refuses or cannot complete a proxied request. */
class ProxyRefusedError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "ProxyRefusedError";
  }
}

const UNREACHABLE = "The data source could not be reached. Check your connection and try again.";
const UNREADABLE = "The data source's answer could not be read. Try again shortly.";
/** Longer than any sentence the worker writes; anything past it is not one of them. */
const MAX_REFUSAL_LENGTH = 160;

/** The sentence a pane shows for a refusal. */
async function refusalMessage(response: Response): Promise<string> {
  const body = await response.json().catch(() => {
    // Intentional ignore: a refusal body that is not JSON gets the sentence for its status below.
    return null;
  }) as { error?: unknown } | null;
  const error = typeof body?.error === "string" ? body.error.trim() : "";
  if (error && error.length <= MAX_REFUSAL_LENGTH && !/[{}<>\n]/.test(error)) return error;
  if (response.status === 429) return "Too many requests right now. Try again in a minute.";
  if (response.status >= 500) return "The data source could not be reached. Try again shortly.";
  return "This request could not be completed.";
}

function isEnvelope(value: unknown): value is HttpProxyResponseEnvelope {
  if (!value || typeof value !== "object") return false;
  const { status, headers, body } = value as Partial<HttpProxyResponseEnvelope>;
  return typeof status === "number" && !!headers && typeof headers === "object" && typeof body === "string";
}

/**
 * A request that never got an answer fails with the browser's own words ("Failed to fetch", "Load
 * failed"), which a pane would print as they are.
 */
async function answered(request: () => Promise<Response>, signal: AbortSignal | null | undefined): Promise<Response> {
  try {
    return await request();
  } catch (error) {
    const name = (error as { name?: unknown } | null)?.name;
    if (signal?.aborted || name === "AbortError" || name === "TimeoutError") throw error;
    throw new Error(UNREACHABLE, { cause: error });
  }
}

/** A browser owns `User-Agent`. */
function withoutUserAgent(init: RequestInit | undefined): RequestInit | undefined {
  if (!init?.headers) return init;
  const headers = new Headers(init.headers);
  if (!headers.has("user-agent")) return init;
  headers.delete("user-agent");
  return { ...init, headers };
}

function needsProxy(url: string, hosts: readonly string[]): boolean {
  try {
    const target = new URL(url, typeof location === "undefined" ? undefined : location.href);
    if (typeof location !== "undefined" && target.origin === location.origin) return false;
    return isProxiedHost(target.hostname, hosts);
  } catch {
    // Intentional ignore: a URL that does not parse is no proxied host, and the direct fetch reports it.
    return false;
  }
}

/** Client half of the plugin HTTP transport for the hosted web app. */
export function createBrowserHttpProxyTransport(
  send: typeof fetch = fetch,
  hosts: readonly string[] = PROXY_ALLOWED_HOSTS,
  credentials: RequestCredentials | (() => RequestCredentials) = "include",
  authScope?: () => string | number,
): HttpFetchTransport {
  return async function proxiedFetch(url: string, init?: RequestInit): Promise<Response> {
    if (!needsProxy(url, hosts)) return answered(() => send(url, withoutUserAgent(init)), init?.signal);

    const credentialsAtStart = typeof credentials === "function" ? credentials() : credentials;
    const scopeAtStart = authScope?.();
    const envelope = await toRequestEnvelope(url, init);
    const scopeChanged = authScope !== undefined && authScope() !== scopeAtStart;
    const resolvedCredentials = credentialsAtStart === "omit"
      || scopeChanged
      || (typeof credentials === "function" && credentials() === "omit")
      ? "omit"
      : credentialsAtStart;
    const proxied = await answered(() => send(HTTP_PROXY_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: resolvedCredentials,
      signal: init?.signal ?? null,
      body: JSON.stringify(envelope),
    }), init?.signal);

    if (!proxied.ok) throw new ProxyRefusedError(await refusalMessage(proxied), proxied.status);
    // A 200 that is not an envelope (an HTML page from a route that is not
    // the worker's) would otherwise surface as a JSON SyntaxError quoting it.
    const answer = await proxied.json().catch(() => {
      // Intentional ignore: an answer that is not JSON is no envelope, so the refusal below reports it.
      return null;
    });
    if (!isEnvelope(answer)) throw new ProxyRefusedError(UNREADABLE, proxied.status);
    try {
      return createProxyResponse(answer);
    } catch {
      throw new ProxyRefusedError(UNREADABLE, proxied.status);
    }
  };
}
