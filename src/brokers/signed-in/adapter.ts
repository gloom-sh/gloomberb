/** The built-in adapter behind every signed-in broker profile. */
import { apiClient } from "../../api-client";
import { ApiRequestError } from "../../api-client/errors";
import { getVerifiedCloudSession } from "../../api-client/verified-session";
import { openUrl } from "../../components/ui/external-link";
import type { BrokerAdapter, BrokerConnectionStatus, BrokerPosition } from "../../types/broker";
import type { BrokerInstanceConfig } from "../../types/config";
import type { Quote } from "../../types/financials";
import type { PluginPersistence } from "../../types/plugin";
import type {
  BrokerAccount,
  BrokerExecution,
  BrokerOrder,
  BrokerOrderClass,
  BrokerOrderPreview,
  BrokerOrderRequest,
  BrokerPortfolioPerformance,
  BrokerTradingCapabilities,
} from "../../types/trading";
import { excludedAccountIds } from "../account-choice";
import {
  BROKER_RATE_LIMIT_MIN_MS,
  brokerRateLimitBackoffMs,
  isBrokerRateLimitedError,
} from "../rate-limit";
import { findSignedInBroker, refreshSignedInBrokersAndWait } from "./catalog";
import type { SignedInBroker, SignedInBrokerConnection } from "./client";
import { assertBrokerAccountOwner, SIGNED_IN_BROKER_TYPE, signedInBrokerId } from "./profile";

const METHOD = "Sign in";
/** Short client sharing for secondary snapshot reads (`listAccounts`, `importPositions`) after a snapshot lands. */
const SNAPSHOT_SHARE_MS = 10_000;
/** Short client sharing for executions across panes so Overview and Orders share one read. */
const EXECUTIONS_SHARE_MS = 15_000;

interface BrokerCooldown {
  until: number;
  message: string;
  streak: number;
}

interface CachedReadEntry {
  fetchedAt: number;
  value: unknown;
}

/** The message Gloom wrote for the client. */
function writtenMessage(error: ApiRequestError): string | null {
  const written = error.details?.message;
  if (typeof written === "string" && written.trim()) return written.trim();
  const { message, code } = error;
  const text = code && message.endsWith(` ${code}`) ? message.slice(0, -(code.length + 1)) : message;
  return text.trim() || null;
}

/**
 * Why the broker ended a sign-in, as Gloom stores it, without the OAuth code
 * in front: "invalid_grant: Authorization grant has expired" reads
 * "Authorization grant has expired".
 */
function brokerReason(lastError: string | null | undefined): string | null {
  const text = lastError?.trim();
  if (!text) return null;
  const described = /^[a-z_]+:\s*(\S[\s\S]*)$/.exec(text)?.[1] ?? text;
  return described.replace(/[\s.]+$/, "").slice(0, 200) || null;
}

/**
 * What a profile says once the broker ended its sign-in, and to connect again.
 * A broker that keeps one AI app per account (IBKR) ends Gloom's grant when
 * another app is connected to the account, and says only "Invalid
 * authorization status"; that one is said in plain words. A broker the app
 * does not know yet counts as one, since only IBKR says it.
 */
function signInEndedMessage(name: string, lastError: string | null | undefined, singleConnection = true): string {
  if (singleConnection && /invalid authorization status/i.test(lastError ?? "")) {
    return `${name} disconnected Gloom, most often because another AI app was connected to the same account, and ${name} allows one at a time. Press Connect in Brokers.`;
  }
  const reason = brokerReason(lastError);
  return reason
    ? `${name} needs you to sign in again: ${reason}. Press Connect in Brokers.`
    : `Press Connect in Brokers to sign in to ${name}.`;
}

/** Gloom holds no live sign-in for the broker: only connecting again helps. */
class SignInNeededError extends Error {}

/**
 * What to tell the user when Gloom answers a broker call with an error, and
 * whether only a new sign-in, to Gloom or the broker, gets the profile going.
 */
function describeSignedInBrokerError(error: unknown, brokerName: string): { message: string; needsSignIn: boolean } {
  const status = error instanceof ApiRequestError ? error.status : undefined;
  if (status === 401) return { message: `Sign in to Gloom first, then connect ${brokerName}.`, needsSignIn: true };
  const signInAgain = `${brokerName} needs you to sign in again. Press Connect in Brokers.`;
  // A sign-in the broker ended says why, in Gloom's words.
  if (status === 409) return { message: (error instanceof ApiRequestError && writtenMessage(error)) || signInAgain, needsSignIn: true };
  if (status === 404) return { message: signInAgain, needsSignIn: true };
  if (status === 502) return { message: `${brokerName} is not responding. Try again shortly.`, needsSignIn: false };
  // A refused order or a busy broker says why without its error code.
  if (error instanceof ApiRequestError && (status === 403 || status === 422 || status === 503)) {
    return { message: writtenMessage(error) ?? error.message, needsSignIn: false };
  }
  return {
    message: error instanceof Error && error.message ? error.message : String(error),
    needsSignIn: error instanceof SignInNeededError,
  };
}

/**
 * Gloom answered an order action and nothing was placed, changed or
 * cancelled: the broker refused it, its check lapsed, trading is not granted,
 * the broker was too busy to take it, or the sign-in has to be renewed. A
 * 502 or a lost answer may have reached the broker, so it is not one.
 */
function refusedOrderAction(error: unknown): boolean {
  if (!(error instanceof ApiRequestError)) return false;
  return error.status !== undefined && error.status >= 400 && error.status < 500 || error.status === 503;
}

/** A sign-in that ended or was never made, as opposed to a refused order: the profile's status says so. */
function signInLost(error: unknown): boolean {
  if (!(error instanceof ApiRequestError)) return false;
  return error.status === 401 || error.status === 404 || error.status === 409 && error.code === "reauth_required";
}

function refused(message: string): Error {
  return Object.assign(new Error(message), { refused: true });
}

function rateLimitedError(
  message: string,
  retryAfterMs: number,
  options: { status?: number; refused?: boolean } = {},
): ApiRequestError {
  const error = new ApiRequestError(
    message,
    options.status ?? 503,
    Math.max(BROKER_RATE_LIMIT_MIN_MS, Math.ceil(retryAfterMs)),
    "rate_limited",
  );
  return options.refused ? Object.assign(error, { refused: true }) : error;
}

/** The broker does not offer this. A broker tool that failed is also a 422, but a failure. */
function isUnsupported(error: unknown): boolean {
  return error instanceof ApiRequestError && error.status === 422 && error.code === "unsupported";
}

type BrokerRequest = <T>(
  broker: string,
  path: string,
  options?: { method?: "GET" | "POST" | "PUT" | "DELETE"; body?: unknown; signal?: AbortSignal },
) => Promise<T>;

export interface SignedInBrokerAdapterDeps {
  request: BrokerRequest;
  findBroker(brokerId: string): SignedInBroker | null;
  refreshBrokers(): Promise<void>;
  openUrl(url: string): void;
  now(): number;
  getSessionSignal(): AbortSignal | null;
  getSessionAccountId?(): string | null;
  optInPersistence?: Pick<PluginPersistence, "getState" | "setState">;
}

interface PortfolioSnapshot {
  accounts: BrokerAccount[];
  positions: BrokerPosition[];
  fetchedAt?: number;
}

/** Gloom's answer to a direct-mode order, before the user confirms it. */
interface DirectOrderPreview {
  status: "preview";
  previewId: string;
  expiresAt: string;
  impact: {
    source: "broker" | "unavailable";
    sourceLabel: string;
    currency?: string;
    estimatedCost?: number;
    cashBefore?: number;
    cashAfter?: number;
    commission?: number;
    fees?: number;
    disclosure: string;
  };
}

interface PlacedOrder { status: "placed"; order: BrokerOrder }

/** The quote a direct-mode broker gives the ticket. */
interface SignedInBrokerQuote {
  symbol: string;
  name?: string;
  currency?: string;
  price: number;
  bid?: number;
  ask?: number;
  bidSize?: number;
  askSize?: number;
  lastTradePrice?: number;
  lastUpdated: number;
  dataSource: "live" | "delayed";
}

/** The same order always keys the same, whatever order its fields arrive in. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value).filter(([, entry]) => entry !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** The ticket's fields, without the profile's own, as Gloom checks and places the order. */
function orderBody(request: BrokerOrderRequest): BrokerOrderRequest {
  const { brokerInstanceId: _profile, ...body } = request;
  const { brokerInstanceId: _contractProfile, ...contract } = body.contract;
  return { ...body, contract };
}

const DIRECT_TIF = ["DAY"];

/**
 * A read of the profile's accounts, without those the user left out of it:
 * Gloom then does not read their balances, positions or orders at all.
 */
function withAccountChoice(instance: BrokerInstanceConfig, path: string): string {
  const excluded = [...excludedAccountIds(instance)];
  if (excluded.length === 0) return path;
  return `${path}${path.includes("?") ? "&" : "?"}exclude=${excluded.map(encodeURIComponent).join(",")}`;
}

export function createSignedInBrokerAdapter(overrides: Partial<SignedInBrokerAdapterDeps> = {}): BrokerAdapter {
  const deps: SignedInBrokerAdapterDeps = {
    request: (broker, path, options) => apiClient.brokerRequest(broker, path, options),
    findBroker: findSignedInBroker,
    refreshBrokers: () => refreshSignedInBrokersAndWait(),
    openUrl,
    now: () => Date.now(),
    getSessionSignal: () => getVerifiedCloudSession()?.signal ?? null,
    getSessionAccountId: overrides.getSessionSignal ? () => null : () => getVerifiedCloudSession()?.accountId ?? null,
    ...overrides,
  };
  const statuses = new Map<string, BrokerConnectionStatus>();
  const listeners = new Map<string, Set<() => void>>();
  /** Whether each profile's sign-in granted trading, as last reported by `/brokers/<id>`. */
  const grants = new Map<string, { brokerId: string; connectedAt: string | null; allowed: boolean }>();
  const connections = new Map<string, AbortController>();
  const optInKey = (instanceId: string) => `trading-opt-in-revision:${instanceId}`;
  const persistence = deps.optInPersistence;
  const optInRevisions = persistence ? {
    get: (instanceId: string) => persistence.getState<string>(optInKey(instanceId)) ?? undefined,
    set: (instanceId: string, revision: string) => persistence.setState(optInKey(instanceId), revision),
  } : new Map<string, string>();
  /** Direct mode: the check the user is reviewing, per profile, by the exact order it was for. */
  const previews = new Map<string, { order: string; previewId: string; expiresAt: number }>();
  /** Direct mode: the broker's own id behind each order number the app holds, per profile. */
  const handles = new Map<string, Map<number, { accountId: string; brokerOrderId: string }>>();
  /** The brackets and OCO pairs each account's own brokerage runs, per profile, as its last snapshot named them. */
  const accountClasses = new Map<string, Map<string, BrokerOrderClass[]>>();
  /** Per-broker rate-limit cooldown so concurrent or repeated reads hold off instead of hammering the broker. */
  const cooldowns = new Map<string, BrokerCooldown>();
  /** In-flight GET reads keyed by profile + path so concurrent panes share one request. */
  const inFlightReads = new Map<string, Promise<unknown>>();
  /** Short-TTL completed read cache keyed by profile + path, cleared on order writes. */
  const sharedReads = new Map<string, CachedReadEntry>();
  /** Monotonic generation per profile bumped on order writes so stale in-flight reads cannot repopulate caches. */
  const readGenerations = new Map<string, number>();
  /** Monotonic sequence per cache key so an older in-flight read cannot overwrite a fresher read's cached value. */
  const readKeySeqs = new Map<string, number>();
  let observedSession: AbortSignal | null = null;
  let observedAccountId: string | null = null;

  const clearSession = () => {
    observedSession = null;
    observedAccountId = null;
    for (const connection of connections.values()) connection.abort();
    connections.clear();
    statuses.clear();
    grants.clear();
    previews.clear();
    handles.clear();
    accountClasses.clear();
    cooldowns.clear();
    inFlightReads.clear();
    sharedReads.clear();
    readGenerations.clear();
    readKeySeqs.clear();
    for (const set of listeners.values()) for (const listener of [...set]) listener();
  };

  const requireSession = (instance: BrokerInstanceConfig): AbortSignal => {
    const signal = deps.getSessionSignal();
    if (!signal || signal.aborted) throw new Error("Sign in to Gloom Cloud to read this broker.");
    const accountId = deps.getSessionAccountId?.() ?? null;
    if (observedSession !== signal || observedAccountId !== accountId) {
      if (observedSession) clearSession();
      observedSession = signal;
      observedAccountId = accountId;
      signal.addEventListener("abort", () => {
        if (observedSession === signal) clearSession();
      }, { once: true });
    }
    let connection = connections.get(instance.id);
    if (!connection) {
      connection = new AbortController();
      connections.set(instance.id, connection);
    }
    return AbortSignal.any([signal, connection.signal]);
  };

  const brokerName = (instance: BrokerInstanceConfig) =>
    deps.findBroker(signedInBrokerId(instance))?.name ?? instance.label;

  const readCacheKey = (instance: BrokerInstanceConfig, path: string) => `${instance.id}\u0000${path}`;

  const forgetInstanceReads = (instanceId: string) => {
    readGenerations.set(instanceId, (readGenerations.get(instanceId) ?? 0) + 1);
    const prefix = `${instanceId}\u0000`;
    for (const key of sharedReads.keys()) {
      if (key.startsWith(prefix)) sharedReads.delete(key);
    }
    for (const key of inFlightReads.keys()) {
      if (key.startsWith(prefix)) inFlightReads.delete(key);
    }
  };

  const clearGrant = (instance: BrokerInstanceConfig) => {
    grants.delete(instance.id);
    previews.delete(instance.id);
  };

  const resetConnection = (instance: BrokerInstanceConfig) => {
    connections.get(instance.id)?.abort();
    connections.delete(instance.id);
    clearGrant(instance);
    handles.delete(instance.id);
    accountClasses.delete(instance.id);
    forgetInstanceReads(instance.id);
    statuses.delete(instance.id);
    for (const listener of listeners.get(instance.id) ?? []) listener();
  };

  const currentGrant = (instance: BrokerInstanceConfig) => {
    const grant = grants.get(instance.id);
    return grant?.brokerId === signedInBrokerId(instance)
      && observedSession === deps.getSessionSignal() && !observedSession?.aborted
      && observedAccountId === (deps.getSessionAccountId?.() ?? null) ? grant : undefined;
  };

  const optInScope = (instance: BrokerInstanceConfig) => {
    const grant = currentGrant(instance);
    return observedAccountId && grant ? JSON.stringify([observedAccountId, instance.id, grant.brokerId, grant.connectedAt]) : null;
  };

  const hasOptedIn = (instance: BrokerInstanceConfig, scope: string | null | undefined, revision: string | undefined) => (
    instance.enabled !== false && !!scope && instance.config.tradingEnabled === true && instance.config.tradingOptInScope === scope
      && (instance.config.tradingOptInRevision ?? undefined) === revision
  );

  const requireTrading = (instance: BrokerInstanceConfig, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!currentGrant(instance)?.allowed) throw refused(`${brokerName(instance)} is not connected with trading permission.`);
    if (!hasOptedIn(instance, optInScope(instance), optInRevisions.get(instance.id))) throw refused("Trading is off for this profile.");
  };

  const activeCooldown = (instance: BrokerInstanceConfig): { remainingMs: number; message: string } | null => {
    const brokerId = signedInBrokerId(instance);
    const entry = cooldowns.get(brokerId);
    if (!entry) return null;
    const remainingMs = entry.until - deps.now();
    return remainingMs > 0 ? { remainingMs, message: entry.message } : null;
  };

  const clearCooldown = (instance: BrokerInstanceConfig) => {
    cooldowns.delete(signedInBrokerId(instance));
  };

  const recordCooldown = (instance: BrokerInstanceConfig, error: unknown, message: string): number => {
    const brokerId = signedInBrokerId(instance);
    const now = deps.now();
    const previous = cooldowns.get(brokerId);
    const streak = previous && previous.until > now
      ? previous.streak
      : previous && now - previous.until <= 5 * 60_000
        ? previous.streak + 1
        : 1;
    const waitMs = brokerRateLimitBackoffMs(streak, error);
    const until = Math.max(previous?.until ?? 0, now + waitMs);
    cooldowns.set(brokerId, { until, message, streak });
    return Math.max(BROKER_RATE_LIMIT_MIN_MS, until - now);
  };

  /** Rejects immediately without a network call when this broker is in a rate-limit cooldown. */
  const guardCooldown = (instance: BrokerInstanceConfig, options: { refused?: boolean } = {}) => {
    const active = activeCooldown(instance);
    if (active) throw rateLimitedError(active.message, active.remainingMs, options);
  };

  /** The broker's direct-mode orders, or null for one that keeps orders for review or takes none. */
  const directOrders = (instance: BrokerInstanceConfig) => {
    const orders = deps.findBroker(signedInBrokerId(instance))?.capabilities.orders;
    return orders && orders.mode === "direct" ? orders : null;
  };

  const setStatus = (instance: BrokerInstanceConfig, state: "connected" | "error", message?: string, needsSignIn = false) => {
    const granted = currentGrant(instance)?.allowed;
    const scope = optInScope(instance);
    const revision = optInRevisions.get(instance.id);
    statuses.set(instance.id, {
      state, message, mode: METHOD, updatedAt: deps.now(),
      ...(needsSignIn ? { needsSignIn } : {}),
      // A direct-mode broker says per quote whether it is real-time.
      ...(directOrders(instance) ? { quoteData: "realtime" as const } : {}),
      ...(granted !== undefined ? { canTrade: granted } : {}),
      ...(scope ? { tradingOptInScope: scope } : {}),
      ...(revision ? { tradingOptInRevision: revision } : {}),
    });
    for (const listener of listeners.get(instance.id) ?? []) listener();
  };

  /** Records the server's trading grant from a `/brokers/<id>` connection payload. */
  const applyConnection = (instance: BrokerInstanceConfig, connection: unknown) => {
    if (!connection || typeof connection !== "object") return;
    const record = connection as Partial<SignedInBrokerConnection>;
    if (typeof record.status !== "string") return;
    const grant = {
      brokerId: signedInBrokerId(instance),
      connectedAt: record.connectedAt ?? null,
      allowed: record.status === "connected" && record.canTrade === true,
    };
    const previous = grants.get(instance.id);
    if (!grant.allowed || previous?.connectedAt !== grant.connectedAt || previous?.brokerId !== grant.brokerId) {
      previews.delete(instance.id);
    }
    grants.set(instance.id, grant);
  };

  /** Runs one call and records how it went, so the Brokers pane shows the last result. */
  const track = async <T>(
    instance: BrokerInstanceConfig,
    run: () => Promise<T>,
    options: { upstreamRead?: boolean; signal?: AbortSignal } = {},
  ): Promise<T> => {
    try {
      const result = await run();
      options.signal?.throwIfAborted();
      if (options.upstreamRead) clearCooldown(instance);
      setStatus(instance, "connected");
      return result;
    } catch (error) {
      options.signal?.throwIfAborted();
      const { message, needsSignIn } = describeSignedInBrokerError(error, brokerName(instance));
      if (needsSignIn) clearGrant(instance);
      if (isBrokerRateLimitedError(error)) {
        const remainingMs = recordCooldown(instance, error, message);
        // Keep an already-connected profile connected during transient throttling so panes do not tear down and re-storm.
        if (statuses.get(instance.id)?.state !== "connected") {
          setStatus(instance, "error", message, false);
        }
        throw rateLimitedError(message, remainingMs, {
          status: error instanceof ApiRequestError ? error.status : 503,
        });
      }
      setStatus(instance, "error", message, needsSignIn);
      throw new Error(message);
    }
  };

  const get = async <T>(instance: BrokerInstanceConfig, path: string, signal: AbortSignal): Promise<T> => {
    signal.throwIfAborted();
    const result = await deps.request<T>(signedInBrokerId(instance), path, { signal });
    signal.throwIfAborted();
    return result;
  };

  /**
   * Reads Gloom's stored connection grant (`GET /brokers/<id>`) so the ticket reflects the server grant
   * after startup, add/sync, or renew without requiring a separate `connect()` call.
   */
  const refreshGrant = async (instance: BrokerInstanceConfig, signal: AbortSignal) => {
    try {
      const connection = await get<SignedInBrokerConnection>(instance, "", signal);
      signal.throwIfAborted();
      applyConnection(instance, connection);
    } catch (error) {
      signal.throwIfAborted();
      if (signInLost(error)) clearGrant(instance);
    }
  };

  const sharedRead = async <T>(
    instance: BrokerInstanceConfig,
    path: string,
    load: (signal: AbortSignal) => Promise<T>,
    options: { ttlMs?: number; writeCache?: boolean; joinInFlight?: boolean } = {},
  ): Promise<T> => {
    const signal = requireSession(instance);
    const key = readCacheKey(instance, path);
    const ttlMs = options.ttlMs ?? 0;
    if (ttlMs > 0) {
      const cached = sharedReads.get(key);
      if (cached && deps.now() - cached.fetchedAt < ttlMs) {
        await Promise.resolve();
        signal.throwIfAborted();
        return cached.value as T;
      }
    }
    if (options.joinInFlight !== false) {
      const existing = inFlightReads.get(key);
      if (existing) {
        const joined = await existing;
        signal.throwIfAborted();
        return joined as T;
      }
    }
    try {
      guardCooldown(instance);
    } catch (error) {
      return Promise.reject(error);
    }
    const generation = readGenerations.get(instance.id) ?? 0;
    const seq = (readKeySeqs.get(key) ?? 0) + 1;
    readKeySeqs.set(key, seq);
    const promise = load(signal).then((result) => {
      signal.throwIfAborted();
      if (
        (readGenerations.get(instance.id) ?? 0) === generation
        && readKeySeqs.get(key) === seq
        && (ttlMs > 0 || options.writeCache)
      ) {
        sharedReads.set(key, { fetchedAt: deps.now(), value: result });
      }
      return result;
    }).finally(() => {
      if (inFlightReads.get(key) === promise) inFlightReads.delete(key);
    });
    inFlightReads.set(key, promise);
    const result = await promise;
    signal.throwIfAborted();
    return result;
  };

  /** A route the broker does not offer is an empty answer, not a failure. */
  const getOptional = <T>(instance: BrokerInstanceConfig, path: string, fallback: T, ttlMs = 0) =>
    sharedRead(
      instance,
      path,
      (signal) => track(
        instance,
        () => get<T>(instance, path, signal).catch((error) => {
          if (isUnsupported(error)) return fallback;
          throw error;
        }),
        { upstreamRead: true, signal },
      ),
      { ttlMs },
    );

  const snapshot = (instance: BrokerInstanceConfig, ttlMs = 0, joinInFlight = true) => {
    const path = withAccountChoice(instance, "/snapshot");
    return sharedRead(
      instance,
      path,
      (signal) => track(
        instance,
        async () => {
          const ownerAccountId = deps.getSessionAccountId?.() ?? null;
          const read = await get<PortfolioSnapshot>(instance, path, signal);
          signal.throwIfAborted();
          const accounts = ownerAccountId
            ? read.accounts.map((account) => account.cloudAccountId == null ? { ...account, cloudAccountId: ownerAccountId } : account)
            : read.accounts;
          if (ownerAccountId) assertBrokerAccountOwner(accounts, ownerAccountId);
          await refreshGrant(instance, signal);
          accountClasses.set(instance.id, new Map(accounts.map((account) => [account.accountId, account.orderClasses ?? []])));
          return { ...read, accounts };
        },
        { upstreamRead: true, signal },
      ),
      { ttlMs, writeCache: true, joinInFlight },
    );
  };

  /**
   * Whether an account's own brokerage runs this bracket or OCO pair (an aggregator's accounts sit at different
   * brokerages). An account no snapshot has named yet is read once; a failed read sends nothing.
   */
  const accountTakes = async (instance: BrokerInstanceConfig, accountId: string | undefined, orderClass: BrokerOrderClass) => {
    if (!accountId) return false;
    if (!accountClasses.get(instance.id)?.has(accountId)) {
      await snapshot(instance).catch((error: unknown) => {
        throw refused(error instanceof Error && error.message ? error.message : `${brokerName(instance)} accounts could not be read.`);
      });
    }
    return accountClasses.get(instance.id)?.get(accountId)?.includes(orderClass) === true;
  };

  /**
   * An order as the app holds it: this profile's, under this adapter, and
   * remembered by its number so a change or cancel can name it to the broker.
   */
  const ownOrder = (instance: BrokerInstanceConfig, order: BrokerOrder): BrokerOrder => {
    if (order.brokerOrderId && order.accountId) {
      const known = handles.get(instance.id) ?? new Map();
      known.set(order.orderId, { accountId: order.accountId, brokerOrderId: order.brokerOrderId });
      handles.set(instance.id, known);
    }
    return { ...order, brokerInstanceId: instance.id, contract: { ...order.contract, brokerId: SIGNED_IN_BROKER_TYPE, brokerInstanceId: instance.id } };
  };

  /**
   * One order action. A refusal leaves the profile's status alone (the
   * broker is fine; the order is not) and is marked refused; a sign-in that
   * ended shows on the profile as any failed call does.
   */
  const orderAction = async <T>(
    instance: BrokerInstanceConfig,
    run: () => Promise<T>,
    options: { upstreamRead?: boolean; signal?: AbortSignal } = {},
  ): Promise<T> => {
    try {
      const result = await run();
      options.signal?.throwIfAborted();
      if (options.upstreamRead) clearCooldown(instance);
      setStatus(instance, "connected");
      return result;
    } catch (error) {
      options.signal?.throwIfAborted();
      const { message, needsSignIn } = describeSignedInBrokerError(error, brokerName(instance));
      if (signInLost(error)) {
        clearGrant(instance);
        setStatus(instance, "error", message, needsSignIn);
      }
      if (isBrokerRateLimitedError(error)) {
        const remainingMs = recordCooldown(instance, error, message);
        throw rateLimitedError(message, remainingMs, {
          status: error instanceof ApiRequestError ? error.status : 503,
          refused: true,
        });
      }
      throw refusedOrderAction(error) ? refused(message) : new Error(message);
    }
  };

  /** The broker's id for an order number; nothing is sent when it cannot be found. */
  const brokerOrderHandle = async (instance: BrokerInstanceConfig, orderId: number, signal: AbortSignal) => {
    signal.throwIfAborted();
    const known = handles.get(instance.id)?.get(orderId);
    if (known) return known;
    try {
      guardCooldown(instance, { refused: true });
      const orders = await get<BrokerOrder[]>(instance, withAccountChoice(instance, "/orders"), signal);
      signal.throwIfAborted();
      for (const order of orders) ownOrder(instance, order);
    } catch (error) {
      signal.throwIfAborted();
      const { message, needsSignIn } = describeSignedInBrokerError(error, brokerName(instance));
      if (signInLost(error)) {
        clearGrant(instance);
        setStatus(instance, "error", message, needsSignIn);
      }
      if (isBrokerRateLimitedError(error)) {
        const remainingMs = recordCooldown(instance, error, message);
        throw rateLimitedError(message, remainingMs, {
          status: error instanceof ApiRequestError ? error.status : 503,
          refused: true,
        });
      }
      throw refused(message);
    }
    const found = handles.get(instance.id)?.get(orderId);
    if (!found) throw refused("This order is no longer listed. Refresh your orders.");
    return found;
  };

  /** Checks an order against what the broker takes, before Gloom sees it: a failure sent nothing. */
  const checkOrder = async (instance: BrokerInstanceConfig, request: BrokerOrderRequest, signal: AbortSignal) => {
    const id = signedInBrokerId(instance);
    let broker = deps.findBroker(id);
    if (!broker) {
      await deps.refreshBrokers();
      signal.throwIfAborted();
      broker = deps.findBroker(id);
    }
    const name = broker?.name ?? instance.label;
    const orders = broker?.capabilities.orders;
    if (!orders) throw refused(`${name} does not take orders from Gloom.`);
    if (!orders.types.includes(request.orderType)) {
      throw refused(`${name} does not take ${request.orderType} orders from Gloom.`);
    }
    // A server that does not say it takes a bracket, an OCO pair or a trailing stop would drop its fields and place a bare
    // order: never send one it has not named.
    if (!request.orderClass && (request.takeProfitPrice !== undefined || request.stopLossPrice !== undefined)) {
      throw refused("A take profit or stop loss needs a bracket or OCO order.");
    }
    if (request.orderClass && !orders.orderClasses?.includes(request.orderClass) && !await accountTakes(instance, request.accountId, request.orderClass)) {
      throw refused(`${name} does not take ${request.orderClass === "oco" ? "OCO" : "bracket"} orders from Gloom${orders.orderClasses ? "" : " on this account"}.`);
    }
    if (request.orderType === "TRAIL" && !orders.trailing?.includes(request.trailingPercent !== undefined ? "percent" : "amount")) {
      throw refused(`${name} does not take this trailing stop from Gloom.`);
    }
    if (!(request.quantity > 0)) throw refused("Quantity must be positive.");
    const needsLimit = request.orderType === "LMT" || request.orderType === "STP LMT";
    if (needsLimit && !(typeof request.limitPrice === "number" && request.limitPrice > 0)) {
      throw refused("A limit order needs a limit price.");
    }
    return { name, mode: orders.mode };
  };

  return {
    id: SIGNED_IN_BROKER_TYPE,
    name: "Signed-in broker",
    configSchema: [],
    // A signed-in broker's quotes come through Gloom and count against the broker's allowance.
    ticketQuotesOnly: true,

    async validate() {
      return true;
    },

    // Nothing to save: the profile only names the broker. Onboarding asks every adapter.
    getPersistedConfigUpdate() {
      return null;
    },

    async importPortfolioSnapshot(instance) {
      const signal = requireSession(instance);
      const { accounts, positions } = await snapshot(instance, 0, false);
      signal.throwIfAborted();
      return { accounts, positions };
    },

    async importPositions(instance) {
      const signal = requireSession(instance);
      const result = await snapshot(instance, SNAPSHOT_SHARE_MS);
      signal.throwIfAborted();
      return result.positions;
    },

    async listAccounts(instance) {
      const signal = requireSession(instance);
      const result = await snapshot(instance, SNAPSHOT_SHARE_MS);
      signal.throwIfAborted();
      return result.accounts;
    },

    getPortfolioPerformance(instance, accountId) {
      return getOptional<BrokerPortfolioPerformance | null>(
        instance,
        `/performance?accountId=${encodeURIComponent(accountId)}`,
        null,
      );
    },

    listExecutions(instance) {
      return getOptional<BrokerExecution[]>(
        instance,
        withAccountChoice(instance, "/executions?period=DAYS_90"),
        [],
        EXECUTIONS_SHARE_MS,
      );
    },

    async listOpenOrders(instance) {
      const signal = requireSession(instance);
      const orders = await getOptional<BrokerOrder[]>(instance, withAccountChoice(instance, "/orders"), []);
      signal.throwIfAborted();
      return orders.map((order) => ownOrder(instance, order));
    },

    async previewOrder(instance, request) {
      const signal = requireSession(instance);
      requireTrading(instance, signal);
      const { name, mode } = await checkOrder(instance, request, signal);
      requireTrading(instance, signal);
      if (mode === "review") return { warningText: `${name} opens this order for you to review and submit.` };
      const answer = await orderAction(instance, () => deps.request<DirectOrderPreview>(
        signedInBrokerId(instance),
        "/orders",
        { method: "POST", body: orderBody(request), signal },
      ), { signal });
      requireTrading(instance, signal);
      previews.set(instance.id, { order: canonical(orderBody(request)), previewId: answer.previewId, expiresAt: Date.parse(answer.expiresAt) });
      const { impact } = answer;
      const preview: BrokerOrderPreview = {
        impactSource: impact.source,
        impactSourceLabel: impact.sourceLabel,
        disclosure: impact.disclosure,
        currency: impact.currency,
        estimatedCost: impact.estimatedCost,
        commission: impact.commission,
        commissionCurrency: impact.commission === undefined ? undefined : impact.currency,
        fees: impact.fees,
        cashBefore: impact.cashBefore,
        cashAfter: impact.cashAfter,
      };
      return Object.fromEntries(Object.entries(preview).filter(([, value]) => value !== undefined)) as BrokerOrderPreview;
    },

    async placeOrder(instance, request) {
      const signal = requireSession(instance);
      requireTrading(instance, signal);
      const { name, mode } = await checkOrder(instance, request, signal);
      requireTrading(instance, signal);
      if (mode === "direct") {
        // Only the order the user reviewed, while its check stands.
        const preview = previews.get(instance.id);
        if (!preview || preview.order !== canonical(orderBody(request)) || !(preview.expiresAt > deps.now())) {
          throw refused("Review this order again before placing it.");
        }
        try {
          const placed = await orderAction(instance, () => deps.request<PlacedOrder>(
            signedInBrokerId(instance),
            "/orders",
            { method: "POST", body: { ...orderBody(request), previewId: preview.previewId }, signal },
          ), { signal });
          signal.throwIfAborted();
          previews.delete(instance.id);
          return ownOrder(instance, placed.order);
        } finally {
          if (!signal.aborted) forgetInstanceReads(instance.id);
        }
      }
      let placed: { status: string; id: string; reviewUrl: string };
      try {
        placed = await track(instance, () => deps.request<{ status: string; id: string; reviewUrl: string }>(
          signedInBrokerId(instance),
          "/orders",
          { method: "POST", body: request, signal },
        ), { signal });
        signal.throwIfAborted();
      } finally {
        if (!signal.aborted) forgetInstanceReads(instance.id);
      }
      if (placed.reviewUrl) deps.openUrl(placed.reviewUrl);
      return {
        orderId: 0,
        brokerInstanceId: instance.id,
        accountId: request.accountId,
        status: "PendingReview",
        action: request.action,
        orderType: request.orderType,
        quantity: request.quantity,
        filled: 0,
        remaining: request.quantity,
        limitPrice: request.limitPrice,
        stopPrice: request.stopPrice,
        tif: request.tif,
        warningText: `Review and submit this order in ${name}.`,
        reviewUrl: placed.reviewUrl,
        updatedAt: deps.now(),
        contract: request.contract,
      };
    },

    async modifyOrder(instance, orderId, request) {
      const signal = requireSession(instance);
      requireTrading(instance, signal);
      const { name, mode } = await checkOrder(instance, request, signal);
      signal.throwIfAborted();
      if (mode !== "direct") throw refused(`Orders sent to ${name} are managed in ${name}.`);
      const handle = await brokerOrderHandle(instance, orderId, signal);
      requireTrading(instance, signal);
      try {
        const changed = await orderAction(instance, () => deps.request<PlacedOrder>(
          signedInBrokerId(instance),
          `/orders/${encodeURIComponent(handle.brokerOrderId)}`,
          { method: "PUT", body: { ...orderBody(request), accountId: handle.accountId }, signal },
        ), { signal });
        signal.throwIfAborted();
        return ownOrder(instance, changed.order);
      } finally {
        if (!signal.aborted) forgetInstanceReads(instance.id);
      }
    },

    async cancelOrder(instance, orderId) {
      const name = brokerName(instance);
      if (!directOrders(instance)) throw refused(`Orders sent to ${name} are managed in ${name}.`);
      const signal = requireSession(instance);
      requireTrading(instance, signal);
      const handle = await brokerOrderHandle(instance, orderId, signal);
      requireTrading(instance, signal);
      try {
        await orderAction(instance, () => deps.request<{ cancelled: boolean }>(
          signedInBrokerId(instance),
          `/orders/${encodeURIComponent(handle.brokerOrderId)}?accountId=${encodeURIComponent(handle.accountId)}`,
          { method: "DELETE", signal },
        ), { signal });
        signal.throwIfAborted();
      } finally {
        if (!signal.aborted) forgetInstanceReads(instance.id);
      }
    },

    /**
     * Direct mode only: what the ticket offers. Trading needs the profile
     * switched on and a sign-in that granted it; the broker's linked
     * account may still be read-only, which its check then says.
     */
    getTradingCapabilities(instance) {
      const name = brokerName(instance);
      const orders = directOrders(instance);
      if (!orders) {
        return { enabled: false, disabledReason: `${name} does not take orders from the ticket.`, orderTypes: [], tif: [] };
      }
      const status = (this as BrokerAdapter | undefined)?.getStatus?.(instance);
      const granted = status?.canTrade === true;
      const switchedOn = hasOptedIn(instance, status?.tradingOptInScope, status?.tradingOptInRevision);
      const capabilities: BrokerTradingCapabilities = {
        enabled: granted && switchedOn,
        orderTypes: [...orders.types],
        tif: orders.tif?.length ? [...orders.tif] : DIRECT_TIF,
        ...(orders.extendedHours === true ? { extendedHours: true } : {}),
        ...(orders.extendedHours === true && orders.extendedHoursTif?.length ? { extendedHoursTif: [...orders.extendedHoursTif] } : {}),
        ...(orders.orderClasses?.length ? { orderClasses: [...orders.orderClasses] } : {}),
        ...(orders.trailing?.length ? { trailing: [...orders.trailing] } : {}),
        ...(orders.linkedOrders ? { linkedOrders: orders.linkedOrders } : {}),
        minQuantity: 1,
        quantityStep: 1,
        modify: true,
        cancel: true,
        executionKind: "order-summaries",
      };
      if (!granted) capabilities.disabledReason = `${name} is connected read-only. Connect it again in Brokers to allow trading.`;
      else if (!switchedOn) capabilities.disabledReason = "Trading is off for this profile.";
      return capabilities;
    },

    getTradingConfigUpdate(instance, enabled) {
      const status = (this as BrokerAdapter | undefined)?.getStatus?.(instance);
      const scope = enabled ? status?.tradingOptInScope ?? null : null;
      if (enabled && !scope) throw new Error("Connect this profile before enabling trading.");
      return {
        tradingEnabled: enabled,
        tradingOptInScope: scope,
        tradingOptInRevision: enabled ? status?.tradingOptInRevision ?? null : null,
      };
    },

    // The ticket's quote. A symbol the broker cannot price, or its request
    // allowance spent, is the ticket's to say; only a lost sign-in is the profile's.
    async getQuote(ticker, instance) {
      if (!directOrders(instance)) throw new Error(`${brokerName(instance)} gives no quotes to the ticket.`);
      const signal = requireSession(instance);
      const id = signedInBrokerId(instance);
      guardCooldown(instance, { refused: true });
      const answer = await orderAction(instance, () => get<SignedInBrokerQuote>(
        instance,
        withAccountChoice(instance, `/quote?symbol=${encodeURIComponent(ticker.trim().toUpperCase())}`),
        signal,
      ), { upstreamRead: true, signal });
      signal.throwIfAborted();
      const quote: Quote = {
        symbol: answer.symbol,
        name: answer.name,
        price: answer.price,
        bid: answer.bid,
        ask: answer.ask,
        bidSize: answer.bidSize,
        askSize: answer.askSize,
        currency: answer.currency ?? "USD",
        // The broker gives no prior close: no change to show.
        change: Number.NaN,
        changePercent: Number.NaN,
        changeBasis: "none",
        lastUpdated: answer.lastUpdated,
        receivedAt: deps.now(),
        dataSource: answer.dataSource,
        delivery: "poll",
        providerId: id,
      };
      return quote;
    },

    async connect(instance) {
      resetConnection(instance);
      const signal = requireSession(instance);
      await track(instance, async () => {
        const connection = await get<SignedInBrokerConnection>(instance, "", signal);
        signal.throwIfAborted();
        applyConnection(instance, connection);
        if (connection.status !== "connected") {
          const singleConnection = deps.findBroker(signedInBrokerId(instance))?.capabilities.singleConnection;
          throw new SignInNeededError(signInEndedMessage(brokerName(instance), connection.lastError, singleConnection !== false));
        }
      }, { signal });
      signal.throwIfAborted();
    },

    async disconnect(instance) {
      try {
        optInRevisions.set(instance.id, crypto.randomUUID());
      } finally {
        resetConnection(instance);
      }
    },

    getStatus(instance) {
      return (observedSession === deps.getSessionSignal() && observedAccountId === (deps.getSessionAccountId?.() ?? null)
        ? statuses.get(instance.id) : undefined) ?? { state: "disconnected", mode: METHOD, updatedAt: 0 };
    },

    subscribeStatus(instance, listener) {
      const set = listeners.get(instance.id) ?? new Set();
      set.add(listener);
      listeners.set(instance.id, set);
      return () => {
        set.delete(listener);
        if (set.size === 0) listeners.delete(instance.id);
      };
    },

    canStreamQuotes() {
      return false;
    },

    // Renaming a profile keeps the broker it names.
    fromConfigValues(_values, previous) {
      return { ...(previous?.config ?? {}) };
    },

    describeInstance(instance) {
      return { brokerName: brokerName(instance), method: METHOD };
    },

    portfolioBrokerId(instance) {
      return signedInBrokerId(instance) || instance.brokerType;
    },
  };
}
