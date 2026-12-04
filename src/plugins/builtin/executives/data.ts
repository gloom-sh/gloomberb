import {
  apiClient,
  type CloudProxyStatementListPayload,
  type CloudProxyStatementPayload,
} from "../../../api-client";
import { ApiRequestError, isPermanentClientError, isTransientFailure } from "../../../api-client/errors";
import { markSavedCopy } from "../../../data/saved-copies";
import type { IssuerListingParams } from "../../../api-client/paths";
import type { PluginPersistence } from "../../../types/plugin";
import { secListingKey } from "../../../utils/sec";

/**
 * Executive compensation comes from Gloom Cloud's open proxy-statement
 * reads. A proxy is filed once a year and the extraction does not change
 * after it is verified, so a statement is kept for a long time; the list
 * of years is refreshed more often, since a new filing adds one.
 *
 * An account without Pro is served the preview (`access: "preview"`): the
 * latest proxy whole, and the years of the earlier ones, which are Pro. A
 * kept answer is reused only for the plan it was served to, so a new Pro
 * account never sees its old preview and an account that lost Pro never
 * sees a kept earlier year.
 */

/** Pro's full statements, or the free preview. */
export type ProxyTier = "full" | "preview";

function tierOf(value: unknown): ProxyTier {
  return (value as { access?: unknown } | null)?.access === "preview" ? "preview" : "full";
}

const LIST_KIND = "proxies";
const STATEMENT_KIND = "proxy";
const CACHE_SOURCE = "executives";
// 2: the preview carries the whole latest proxy; a kept total-only preview is not reused.
const CACHE_SCHEMA_VERSION = 2;

const LIST_CACHE_POLICY = {
  staleMs: 6 * 60 * 60 * 1000,
  expireMs: 30 * 24 * 60 * 60 * 1000,
} as const;

const STATEMENT_CACHE_POLICY = {
  staleMs: 7 * 24 * 60 * 60 * 1000,
  expireMs: 365 * 24 * 60 * 60 * 1000,
} as const;

interface ProxyResult<T> {
  /** Null is an explicit 404, not a transient failure or access denial. */
  data: T | null;
  fetchedAt: number | null;
  /** Its refresh failed and the copy saved at this time (ms) answered instead. */
  savedAt?: number;
  refreshError?: string;
}
type ActiveRequest<T> = { store: PluginPersistence | null; promise: Promise<ProxyResult<T>> };
let persistence: PluginPersistence | null = null;
const activeListFetches = new Map<string, ActiveRequest<CloudProxyStatementListPayload>>();
const activeStatementFetches = new Map<string, ActiveRequest<CloudProxyStatementPayload>>();
const failedRefreshes = new Set<string>();

export function attachExecutivesPersistence(value: PluginPersistence): void {
  if (persistence !== value) resetExecutivesPersistence();
  persistence = value;
}

export function resetExecutivesPersistence(): void {
  persistence = null;
  activeListFetches.clear();
  activeStatementFetches.clear();
  failedRefreshes.clear();
}

function loadCached<T>(
  kind: string,
  key: string,
  tier: ProxyTier,
  active: Map<string, ActiveRequest<T>>,
  policy: { staleMs: number; expireMs: number },
  force: boolean,
  fetch: () => Promise<T>,
): Promise<ProxyResult<T>> {
  const store = persistence;
  const options = { sourceKey: CACHE_SOURCE, schemaVersion: CACHE_SCHEMA_VERSION };
  const failedKey = `${kind}:${key}`;
  const activeKey = `${key}|${tier}`;
  const hit = store?.getResource<T>(kind, key, options);
  if (!force && !failedRefreshes.has(failedKey) && hit && !hit.stale && tierOf(hit.value) === tier) {
    return Promise.resolve({ data: hit.value, fetchedAt: hit.fetchedAt });
  }
  const existing = active.get(activeKey);
  if (!force && existing?.store === store) return existing.promise;
  const request: ActiveRequest<T> = { store, promise: null! };
  const current = () => persistence === store && active.get(activeKey) === request;
  request.promise = Promise.resolve().then(fetch).then((data) => {
    let saved: ReturnType<PluginPersistence["setResource"]> | undefined;
    if (current()) {
      failedRefreshes.delete(failedKey);
      saved = store?.setResource(kind, key, data, { ...options, cachePolicy: policy });
    }
    // The saved copy's own time, so the reply and a later read of the copy agree to the millisecond.
    return { data, fetchedAt: saved?.fetchedAt ?? Date.now() };
  }).catch((error: unknown) => {
    // A failed forced refresh must be retried on reopen even before the old TTL.
    if (current()) failedRefreshes.add(failedKey);
    // Removed or denied research must not be replaced by previously cached data.
    if (isPermanentClientError(error)) {
      if (current()) store?.deleteResource(kind, key, { sourceKey: CACHE_SOURCE });
      if (error instanceof ApiRequestError && error.status === 404) {
        return { data: null, fetchedAt: null };
      }
      throw error;
    }
    // A saved copy answers only for a failure asking again may get past, not for a reply that fails validation.
    if (!isTransientFailure(error)) throw error;
    const fallback = store?.getResource<T>(kind, key, { ...options, allowExpired: true });
    if (!fallback || tierOf(fallback.value) !== tier) throw error;
    return {
      data: fallback.value,
      fetchedAt: fallback.fetchedAt,
      savedAt: fallback.fetchedAt,
      refreshError: (error instanceof Error ? error.message : String(error)).trim() || "Request failed",
    };
  }).finally(() => { if (active.get(activeKey) === request) active.delete(activeKey); });
  active.set(activeKey, request);
  return request.promise;
}

interface ProxyLoadOptions {
  force?: boolean;
  /** The listing's venue and company, for a listing outside the US. */
  listing?: IssuerListingParams;
  /** What the account's plan is served: `full` unless it has no Pro. */
  tier?: ProxyTier;
  displayIdentity?: readonly unknown[];
}

function proxyKey(ticker: string, year: number | null, options?: ProxyLoadOptions): string {
  const listing = secListingKey(ticker.toUpperCase(), options?.listing?.exchange);
  const key = year === null ? listing : `${listing}:${year}`;
  return options?.displayIdentity
    ? JSON.stringify([key, options.listing?.name, options.tier, options.displayIdentity])
    : key;
}

function readProxy<T>(kind: string, ticker: string, year: number | null, options: ProxyLoadOptions): ProxyResult<T> | null {
  if (!options.displayIdentity) return null;
  const hit = persistence?.getResource<T>(kind, proxyKey(ticker, year, options), {
    sourceKey: CACHE_SOURCE, schemaVersion: CACHE_SCHEMA_VERSION, allowExpired: true,
  });
  if (!hit || tierOf(hit.value) !== options.tier) return null;
  return markSavedCopy({ data: hit.value, fetchedAt: hit.fetchedAt }, hit.fetchedAt);
}

export function readProxyStatements(ticker: string, options: ProxyLoadOptions) {
  return readProxy<CloudProxyStatementListPayload>(LIST_KIND, ticker, null, options);
}

export function readProxyStatement(ticker: string, year: number, options: ProxyLoadOptions) {
  return readProxy<CloudProxyStatementPayload>(STATEMENT_KIND, ticker, year, options);
}

export async function loadProxyStatements(
  ticker: string,
  options?: ProxyLoadOptions,
): Promise<ProxyResult<CloudProxyStatementListPayload>> {
  const symbol = ticker.toUpperCase();
  // SAN in Paris is not SAN in New York: a listing abroad is cached under its venue.
  const key = proxyKey(symbol, null, options);
  return loadCached(LIST_KIND, key, options?.tier ?? "full", activeListFetches, LIST_CACHE_POLICY, options?.force ?? false,
    () => apiClient.getProxyStatements(symbol, options?.listing));
}

export async function loadProxyStatement(
  ticker: string,
  year: number,
  options?: ProxyLoadOptions,
): Promise<ProxyResult<CloudProxyStatementPayload>> {
  const symbol = ticker.toUpperCase();
  const key = proxyKey(symbol, year, options);
  return loadCached(STATEMENT_KIND, key, options?.tier ?? "full", activeStatementFetches, STATEMENT_CACHE_POLICY, options?.force ?? false,
    () => apiClient.getProxyStatement(symbol, year, options?.listing));
}
