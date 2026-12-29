/** What every surface says when a request to Gloom's data service never got an answer. */
export const DATA_SERVICE_UNREACHABLE_MESSAGE = "Gloom couldn't reach its data service";

/**
 * A request that never reached the data service: no connection, a proxy that refused it, a name that
 * did not resolve, or a connection that hung with nothing coming back before the request's deadline.
 */
export class DataServiceUnreachableError extends Error {
  readonly code?: string;

  constructor(cause: unknown) {
    super(DATA_SERVICE_UNREACHABLE_MESSAGE, { cause });
    this.name = "DataServiceUnreachableError";
    const code = (cause as { code?: unknown } | null)?.code;
    if (typeof code === "string") this.code = code;
  }
}

/** Codes a fetch fails with when it never connected: Bun's, then Node's and the system's. */
const NO_CONNECTION_CODES = new Set([
  "ConnectionRefused",
  "FailedToOpenSocket",
  // Bun 1.4's refusal of a proxy to open a tunnel to the server (Bun 1.3 hands back the proxy's 502 instead).
  "ERR_PROXY_TUNNEL",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENETDOWN",
]);

/**
 * The same failure in each fetch's exact words, so a server's or a broker's sentence that merely
 * starts the same way ("Failed to fetch quote from upstream", "Unable to connect to IB Gateway") is not one: Bun's, which the desktop relays from its Bun process as a plain message, then a browser's (Chrome, Safari, Firefox).
 */
const NO_CONNECTION_MESSAGES = new Set([
  "Unable to connect. Is the computer able to access the url?",
  "Failed to fetch",
  "Load failed",
  "NetworkError when attempting to fetch resource.",
]);

/** An answer came back: an HTTP status, or an error the server wrote. Its code is the server's, not a socket's. */
function cameFromServer(error: object): boolean {
  const { name, status, statusCode } = error as { name?: unknown; status?: unknown; statusCode?: unknown };
  return typeof status === "number" || typeof statusCode === "number" || name === "ApiRequestError";
}

/** Whether a request failed before any answer came back. */
export function isNetworkFailure(error: unknown): boolean {
  if (typeof error === "string") return NO_CONNECTION_MESSAGES.has(error.trim());
  for (let current = error, depth = 0; current && typeof current === "object" && depth < 4; depth += 1) {
    if (current instanceof DataServiceUnreachableError) return true;
    if (cameFromServer(current)) return false;
    const { name, code, message } = current as { name?: unknown; code?: unknown; message?: unknown };
    if (name === "AbortError" || name === "TimeoutError") return false;
    if (typeof code === "string" && NO_CONNECTION_CODES.has(code)) return true;
    if (typeof message === "string" && NO_CONNECTION_MESSAGES.has(message.trim())) return true;
    // Node's fetch says only "fetch failed" and puts the socket's error in `cause`.
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** Codes of a connection that closed under a request: Node's and the system's, then Bun's. */
const DROPPED_CODES = new Set(["ECONNRESET", "ECONNABORTED", "EPIPE", "ConnectionClosed"]);

/**
 * Whether a request failed because its connection closed under it (Bun's "The socket connection was
 * closed unexpectedly"): what a server restarting, or a proxy moving to new servers, does to the requests caught on it, and asking again moments later reaches a server that answers.
 */
export function isDroppedConnection(error: unknown): boolean {
  if (error instanceof DataServiceUnreachableError) return false;
  for (let current = error, depth = 0; current && typeof current === "object" && depth < 4; depth += 1) {
    if (cameFromServer(current)) return false;
    const { name, code } = current as { name?: unknown; code?: unknown };
    if (name === "AbortError" || name === "TimeoutError") return false;
    if (typeof code === "string" && DROPPED_CODES.has(code)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

// Registered, so a mark set by another copy of this module is still read.
const UNANSWERED = Symbol.for("gloomberb.requestUnanswered");

/** Marks the failure of a request that got no answer, whatever its transport calls it: the desktop's bridge keeps no code, only words. */
export function markUnanswered<T>(error: T): T {
  if (error && typeof error === "object" && Object.isExtensible(error) && !wasUnanswered(error)) {
    Object.defineProperty(error, UNANSWERED, { value: true });
  }
  return error;
}

/** Whether a request to the data service failed without an answer (`markUnanswered`): its message is the connection's, not the server's. */
export function wasUnanswered(error: unknown): boolean {
  return error instanceof DataServiceUnreachableError
    || (!!error && typeof error === "object" && (error as Record<symbol, unknown>)[UNANSWERED] === true);
}

/** A network failure as `DataServiceUnreachableError`; anything else as it was. */
export function asDataServiceFailure(error: unknown): unknown {
  return isNetworkFailure(error) && !(error instanceof DataServiceUnreachableError)
    ? new DataServiceUnreachableError(error)
    : error;
}
