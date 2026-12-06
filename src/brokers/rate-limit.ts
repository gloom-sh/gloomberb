import { ApiRequestError } from "../api-client/errors";

/** Minimum hold-off on broker rate limits (>= 2s, above the 1s restart-retry threshold). */
export const BROKER_RATE_LIMIT_MIN_MS = 2_000;
/** Default backoff when a broker rate limit omits Retry-After. */
const BROKER_RATE_LIMIT_DEFAULT_MS = 15_000;
/** Upper bound on a single broker rate-limit backoff window. */
const BROKER_RATE_LIMIT_MAX_MS = 120_000;

function clampBrokerRateLimitMs(ms: number): number {
  return Math.min(BROKER_RATE_LIMIT_MAX_MS, Math.max(BROKER_RATE_LIMIT_MIN_MS, Math.ceil(ms)));
}

/** Whether `error` indicates an upstream broker rate limit (HTTP 429 or coded `rate_limited`). */
export function isBrokerRateLimitedError(error: unknown): boolean {
  if (!(error instanceof ApiRequestError)) return false;
  return error.status === 429 || error.code === "rate_limited";
}

/** Server-provided hold-off in ms for a broker rate limit, clamped to safe bounds. */
function brokerRateLimitRetryAfterMs(error: unknown): number | undefined {
  if (!isBrokerRateLimitedError(error) || !(error instanceof ApiRequestError)) return undefined;
  const retryAfterMs = error.retryAfterMs;
  if (typeof retryAfterMs !== "number" || !Number.isFinite(retryAfterMs) || retryAfterMs <= 0) return undefined;
  return clampBrokerRateLimitMs(retryAfterMs);
}

/** Hold-off duration for `attempt` (1-indexed), honoring Retry-After or falling back to exponential backoff. */
export function brokerRateLimitBackoffMs(attempt: number, error?: unknown): number {
  const retryAfterMs = brokerRateLimitRetryAfterMs(error);
  if (retryAfterMs !== undefined) return retryAfterMs;
  const exponent = Math.max(0, Math.floor(attempt) - 1);
  return clampBrokerRateLimitMs(BROKER_RATE_LIMIT_DEFAULT_MS * 2 ** exponent);
}
