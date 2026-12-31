import { apiClient, setCloudApiFetchTransport, setCloudApiUploadTransport, type AuthUser, type PersistedAuthUser } from "../../api-client";
import { ApiRequestError } from "../../api-client/errors";
import type { CloudApiUploadRequest } from "../../api-client/request";
import { applyExternalAccountSession, refreshExternalAccountSession } from "../../account/session";
import { parseSessionOutcome, type SessionOutcome } from "../../api-client/session-outcome";
import { settleWithin, signalWithTimeout } from "../../utils/async-deadline";
import { setHttpFetchTransport } from "../../utils/http-transport";
import { createBrowserHttpProxyTransport } from "./http-proxy-transport";
import { NO_SESSION_COOKIE, SESSION_BINDING_HEADER, SESSION_BINDING_META, SESSION_COOKIE_NAMES } from "../../api-client/session-cookie";
import { logFailure } from "../../utils/log-failure";
import { readBrowserSessionUser, rememberBrowserSessionUser } from "./session-cache";

const AUTH_SYNC_CHANNEL = "gloomberb.web.auth-sync.v1";
const AUTH_SYNC_STORAGE_KEY = "gloomberb.web.auth-sync.v1";
const AUTH_TRANSITION_CHANNEL = "gloomberb.web.auth-transition.v1";
const AUTH_TRANSITION_STORAGE_KEY = "gloomberb.web.auth-transition.v1";
const AUTH_TRANSITION_LEASE_MS = 30_000;
const AUTH_TRANSITION_RENEW_MS = 10_000;
const MAX_SEEN_SYNC_EVENTS = 32;

type BrowserAuthSyncEvent =
  | { id: string; type: "signed-out"; outcome?: SessionOutcome; epoch?: number }
  | { id: string; type: "signed-in"; userId: string; authKey: string; epoch?: number };

type BrowserAuthTransitionEvent =
  | { id: string; type: "session-changing"; tabId: string }
  | { id: string; type: "session-settled"; tabId: string };

type PeerSignedInEvent = Extract<BrowserAuthSyncEvent, { type: "signed-in" }>;

interface CrossTabAuthTransitionState {
  epoch: number;
  active: Record<string, number>;
}

let boundAccount: { binding: string; id: string } | null = null;
let sessionRead = 0;
let bootCheckSeq = 0;
let activeBootCheck: { seq: number; settled: Promise<void>; cancel: () => void } | null = null;
let pendingPeerRefresh: { event: BrowserAuthSyncEvent | BrowserAuthTransitionEvent; resolve: () => void } | null = null;
let bootingSession = false;
let lastKnownAuthKey: string | null = null;
let expectedExternalAuthKey: string | null = null;
let lastPlantedSessionToken: string | null = null;
let authSyncEventSeq = 0;
let activeTabId = `tab-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
let verifiedCrossTabEpoch = 0;
let localTransitionOwnEpoch: number | null = null;
let localAuthTransitions = 0;
let localApiClientChanging = false;
let localTransitionRenewTimer: ReturnType<typeof setInterval> | null = null;
let fencedByPeerTransition = false;
let peerTransitionFallbackTimer: ReturnType<typeof setTimeout> | null = null;
let epochReconcileFallbackTimer: ReturnType<typeof setTimeout> | null = null;
let publishAuthSyncEventRef: ((event: BrowserAuthSyncEvent) => void) | null = null;
let publishTransitionEventRef: ((event: BrowserAuthTransitionEvent) => void) | null = null;
let stopAuthSync: (() => void) | null = null;
const seenSyncEventIds: string[] = [];

const SESSION_MUTATIONS = new Set([
  "POST /api/auth/sign-in/email",
  "POST /api/auth/sign-up/email",
  "POST /api/auth/one-tap/callback",
  "POST /api/auth/sign-out",
  "POST /api/auth/change-password",
  "DELETE /api/account",
]);
const PEER_BLOCKED_SENSITIVE_MUTATIONS = new Set([
  "POST /api/auth/sign-out",
  "POST /api/auth/change-password",
  "DELETE /api/account",
]);
const SESSION_READ_TIMEOUT_MS = 15_000;
const DEFAULT_SESSION_BOOT_BUDGET_MS = 5_000;

function cancelActiveBootCheck(): void {
  bootCheckSeq += 1;
  const previous = activeBootCheck;
  activeBootCheck = null;
  previous?.cancel();
}

function finishBootCheckWhenSettled(check: Promise<unknown>, budgetMs: number): Promise<void> {
  cancelActiveBootCheck();
  const seq = bootCheckSeq;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let done = false;
  let resolveSettled!: () => void;
  const settled = new Promise<void>((resolve) => { resolveSettled = resolve; });
  const finish = (completeBoot: boolean) => {
    if (done) return;
    done = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (completeBoot && seq === bootCheckSeq) {
      if (activeBootCheck?.seq === seq) activeBootCheck = null;
      apiClient.finishCookieIdentityBoot();
    }
    resolveSettled();
  };
  timer = setTimeout(() => finish(true), budgetMs);
  check.then(() => finish(true), () => finish(true));
  activeBootCheck = { seq, settled, cancel: () => finish(false) };
  return settled;
}

function browserAuthKey(user: PersistedAuthUser | null): string {
  if (!user?.id) return "signed-out";
  return [
    user.id,
    user.emailVerified === true ? "1" : "0",
    user.plan ?? "",
    user.effectivePlan ?? "",
    user.tier ?? "",
    user.trialEndsAt ?? "",
  ].join(":");
}

function nextAuthSyncEventId(): string {
  authSyncEventSeq += 1;
  return `${Date.now()}-${authSyncEventSeq}-${Math.random().toString(36).slice(2, 10)}`;
}

function parseAuthSyncEvent(raw: unknown): BrowserAuthSyncEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.id !== "string" || record.id.length === 0) return null;
  const epoch = typeof record.epoch === "number" && Number.isFinite(record.epoch) ? record.epoch : undefined;
  if (record.type === "signed-out") {
    return {
      id: record.id,
      type: "signed-out",
      outcome: parseSessionOutcome(record.outcome),
      ...(epoch !== undefined ? { epoch } : {}),
    };
  }
  if (
    record.type === "signed-in"
    && typeof record.userId === "string"
    && record.userId.length > 0
    && typeof record.authKey === "string"
    && record.authKey.length > 0
  ) {
    return {
      id: record.id,
      type: "signed-in",
      userId: record.userId,
      authKey: record.authKey,
      ...(epoch !== undefined ? { epoch } : {}),
    };
  }
  return null;
}

function parseAuthTransitionEvent(raw: unknown): BrowserAuthTransitionEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.id !== "string" || record.id.length === 0) return null;
  if (
    (record.type === "session-changing" || record.type === "session-settled")
    && typeof record.tabId === "string"
    && record.tabId.length > 0
  ) {
    return { id: record.id, type: record.type, tabId: record.tabId };
  }
  return null;
}

function readCrossTabTransitionState(now = Date.now()): CrossTabAuthTransitionState {
  if (typeof localStorage === "undefined") return { epoch: 0, active: {} };
  try {
    const raw = localStorage.getItem(AUTH_TRANSITION_STORAGE_KEY);
    if (!raw) return { epoch: 0, active: {} };
    const parsed = JSON.parse(raw) as { epoch?: unknown; active?: unknown } | null;
    const epoch = typeof parsed?.epoch === "number" && Number.isFinite(parsed.epoch) ? parsed.epoch : 0;
    const active: Record<string, number> = {};
    if (parsed?.active && typeof parsed.active === "object") {
      for (const [tabId, expiresAt] of Object.entries(parsed.active as Record<string, unknown>)) {
        if (typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > now) {
          active[tabId] = expiresAt;
        }
      }
    }
    return { epoch, active };
  } catch {
    return { epoch: 0, active: {} };
  }
}

function updateCrossTabTransitionState(mutate: (state: CrossTabAuthTransitionState, now: number) => void): void {
  if (typeof localStorage === "undefined") return;
  try {
    const now = Date.now();
    const state = readCrossTabTransitionState(now);
    mutate(state, now);
    localStorage.setItem(AUTH_TRANSITION_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Intentional ignore: browser storage may be unavailable or full.
  }
}

function hasOtherActiveTab(active: Record<string, number>): boolean {
  return Object.keys(active).some((tabId) => tabId !== activeTabId);
}

function hasActivePeerAuthTransition(state = readCrossTabTransitionState()): boolean {
  return hasOtherActiveTab(state.active);
}

function hasUnverifiedCrossTabEpochChange(state = readCrossTabTransitionState()): boolean {
  return stopAuthSync !== null && state.epoch !== verifiedCrossTabEpoch;
}

function isCrossTabCookieFenced(state = readCrossTabTransitionState()): boolean {
  return fencedByPeerTransition || hasActivePeerAuthTransition(state) || hasUnverifiedCrossTabEpochChange(state);
}

function readCrossTabAuthScope(): string {
  const state = readCrossTabTransitionState();
  const peerActive = hasActivePeerAuthTransition(state);
  const staleEpoch = hasUnverifiedCrossTabEpochChange(state);
  return `${state.epoch}:${peerActive ? "peer-changing" : staleEpoch ? "epoch-unverified" : "idle"}`;
}

function clearLocalTransitionRenewTimer(): void {
  if (localTransitionRenewTimer !== null) {
    clearInterval(localTransitionRenewTimer);
    localTransitionRenewTimer = null;
  }
}

function clearPeerTransitionFallbackTimer(): void {
  if (peerTransitionFallbackTimer !== null) {
    clearTimeout(peerTransitionFallbackTimer);
    peerTransitionFallbackTimer = null;
  }
}

function clearEpochReconcileFallbackTimer(): void {
  if (epochReconcileFallbackTimer !== null) {
    clearTimeout(epochReconcileFallbackTimer);
    epochReconcileFallbackTimer = null;
  }
}

function scheduleEpochReconcileFallback(): void {
  if (epochReconcileFallbackTimer !== null) return;
  epochReconcileFallbackTimer = setTimeout(() => {
    epochReconcileFallbackTimer = null;
    if (hasActivePeerAuthTransition() || !hasUnverifiedCrossTabEpochChange() || apiClient.isChangingSession()) return;
    sessionRead += 1;
    boundAccount = null;
    apiClient.invalidatePendingSessionCheck();
    startPeerCookieReconcile();
  }, 500);
  epochReconcileFallbackTimer.unref?.();
}

function beginLocalAuthTransition(): void {
  localAuthTransitions += 1;
  if (localAuthTransitions > 1) return;
  updateCrossTabTransitionState((state, now) => {
    const prevEpoch = state.epoch;
    state.epoch += 1;
    state.active[activeTabId] = now + AUTH_TRANSITION_LEASE_MS;
    localTransitionOwnEpoch = state.epoch;
    if (verifiedCrossTabEpoch === prevEpoch && !hasOtherActiveTab(state.active)) {
      verifiedCrossTabEpoch = state.epoch;
    }
  });
  clearLocalTransitionRenewTimer();
  localTransitionRenewTimer = setInterval(() => {
    if (localAuthTransitions <= 0) {
      clearLocalTransitionRenewTimer();
      return;
    }
    updateCrossTabTransitionState((state, now) => {
      state.active[activeTabId] = now + AUTH_TRANSITION_LEASE_MS;
    });
  }, AUTH_TRANSITION_RENEW_MS);
  localTransitionRenewTimer.unref?.();
  publishTransitionEventRef?.({ id: nextAuthSyncEventId(), type: "session-changing", tabId: activeTabId });
}

function releaseLocalAuthTransitionLease(): boolean {
  if (localAuthTransitions <= 0) return false;
  localAuthTransitions -= 1;
  if (localAuthTransitions > 0) return false;
  clearLocalTransitionRenewTimer();
  localTransitionOwnEpoch = null;
  updateCrossTabTransitionState((state) => {
    const prevEpoch = state.epoch;
    delete state.active[activeTabId];
    state.epoch += 1;
    if (verifiedCrossTabEpoch === prevEpoch && !hasOtherActiveTab(state.active)) {
      verifiedCrossTabEpoch = state.epoch;
    }
  });
  return true;
}

function markLocalTransitionCookieEstablished(): void {
  const state = readCrossTabTransitionState();
  if (
    localTransitionOwnEpoch !== null
    && !hasOtherActiveTab(state.active)
    && state.epoch === localTransitionOwnEpoch
  ) {
    verifiedCrossTabEpoch = state.epoch;
    fencedByPeerTransition = false;
    clearPeerTransitionFallbackTimer();
    clearEpochReconcileFallbackTimer();
  }
}

function markCrossTabEpochVerified(epoch: number): void {
  const state = readCrossTabTransitionState();
  if (hasOtherActiveTab(state.active) || state.epoch !== epoch) return;
  verifiedCrossTabEpoch = epoch;
  fencedByPeerTransition = false;
  clearPeerTransitionFallbackTimer();
  clearEpochReconcileFallbackTimer();
}

function publishPendingAuthSyncIfReady(): boolean {
  if (
    bootingSession
    || apiClient.isChangingSession()
    || localAuthTransitions > 0
    || apiClient.isDisplayScopePending()
    || apiClient.isCookieIdentityUnavailable()
    || apiClient.isCookieIdentityUnresolved()
    || isCrossTabCookieFenced()
  ) return false;

  if (!apiClient.isSignedIn()) {
    const wasSignedIn = lastKnownAuthKey !== null && lastKnownAuthKey !== "signed-out";
    lastKnownAuthKey = "signed-out";
    expectedExternalAuthKey = null;
    lastPlantedSessionToken = null;
    if (wasSignedIn && publishAuthSyncEventRef) {
      publishAuthSyncEventRef({
        id: nextAuthSyncEventId(),
        type: "signed-out",
        outcome: apiClient.getSessionOutcome() ?? undefined,
        epoch: readCrossTabTransitionState().epoch,
      });
      return true;
    }
    return false;
  }

  const confirmed = apiClient.getConfirmedDisplayUser();
  if (!confirmed) return false;
  // Wait until browserCredentialedFetch has planted a raw device-auth token into document.cookie.
  const token = apiClient.getSessionToken();
  if (token && token !== lastPlantedSessionToken) return false;

  const nextKey = browserAuthKey(confirmed);
  if (nextKey === lastKnownAuthKey) return false;
  lastKnownAuthKey = nextKey;
  if (expectedExternalAuthKey === nextKey) {
    expectedExternalAuthKey = null;
    return false;
  }
  expectedExternalAuthKey = null;
  if (!publishAuthSyncEventRef) return false;
  publishAuthSyncEventRef({
    id: nextAuthSyncEventId(),
    type: "signed-in",
    userId: confirmed.id,
    authKey: nextKey,
    epoch: readCrossTabTransitionState().epoch,
  });
  return true;
}

function endLocalAuthTransition(suppressSettledEvent = false): void {
  const ended = releaseLocalAuthTransitionLease();
  if (!ended) return;
  const publishedSync = publishPendingAuthSyncIfReady();
  if (!publishedSync && !suppressSettledEvent) {
    publishTransitionEventRef?.({ id: nextAuthSyncEventId(), type: "session-settled", tabId: activeTabId });
  }
}

function fenceForPeerTransition(): void {
  sessionRead += 1;
  boundAccount = null;
  cancelActiveBootCheck();
  apiClient.invalidatePendingSessionCheck();
  fencedByPeerTransition = true;
  if (!apiClient.isChangingSession()) {
    lastPlantedSessionToken = null;
    apiClient.retireAdoptedCookieToken(true);
    apiClient.waitForCookieIdentity();
  }
  clearPeerTransitionFallbackTimer();
  peerTransitionFallbackTimer = setTimeout(() => {
    peerTransitionFallbackTimer = null;
    if (!fencedByPeerTransition) return;
    if (hasActivePeerAuthTransition()) {
      fenceForPeerTransition();
      return;
    }
    fencedByPeerTransition = false;
    if (!apiClient.isChangingSession()) {
      startPeerCookieReconcile();
    }
  }, AUTH_TRANSITION_LEASE_MS + 500);
  peerTransitionFallbackTimer.unref?.();
}

function rememberSeenSyncEvent(id: string): boolean {
  if (seenSyncEventIds.includes(id)) return false;
  seenSyncEventIds.push(id);
  if (seenSyncEventIds.length > MAX_SEEN_SYNC_EVENTS) seenSyncEventIds.shift();
  return true;
}

function parseSessionCookiePairs(cookieHeader: string): Array<{ name: string; value: string }> {
  const pairs: Array<{ name: string; value: string }> = [];
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1);
    if (!(SESSION_COOKIE_NAMES as readonly string[]).includes(name) || !value) continue;
    pairs.push({ name, value });
  }
  return pairs;
}

function isStaleSessionCookieHeader(
  pairs: readonly { name: string; value: string }[],
  allowPendingSignOutToken = false,
): boolean {
  if (pairs.length === 0 || !apiClient.isCookieSessionMode()) return false;
  const activeToken = apiClient.getSessionToken()
    ?? (allowPendingSignOutToken ? apiClient.getPendingCookieSignOutToken() : null);
  return !activeToken || pairs.some((pair) => pair.value !== activeToken);
}

function readDocumentCookieValues(name: string): string[] {
  if (typeof document === "undefined" || !document.cookie) return [];
  const values: string[] = [];
  for (const part of document.cookie.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) {
      values.push(part.slice(eq + 1).trim());
    }
  }
  return values;
}

function expireBrowserCookie(name: string, useSecure: boolean): void {
  if (typeof document === "undefined") return;
  document.cookie = `${name}=; Path=/; Max-Age=0; SameSite=Lax${useSecure ? "; Secure" : ""}`;
}

function resolveApplicableSessionCookies(
  pairs: readonly { name: string; value: string }[],
): Array<{ name: string; value: string }> {
  if (pairs.length === 0) return [];
  const secure = typeof location !== "undefined" && location.protocol === "https:";
  const applicable: Array<{ name: string; value: string }> = [];
  if (secure) {
    const secureName = SESSION_COOKIE_NAMES[0];
    const hasSecurePair = pairs.some(({ name }) => name === secureName);
    if (!hasSecurePair && pairs.every((pair) => pair.value === pairs[0]!.value)) {
      applicable.push({ name: secureName, value: pairs[0]!.value });
    }
    for (const pair of pairs) {
      if (pair.name === secureName) applicable.unshift(pair);
      else applicable.push(pair);
    }
  } else {
    for (const pair of pairs) {
      if (!pair.name.startsWith("__Secure-")) applicable.push(pair);
    }
  }
  return applicable;
}

function browserSessionCookiesAlreadyMatch(
  applicable: readonly { name: string; value: string }[],
): boolean {
  if (typeof document === "undefined" || applicable.length === 0) return false;
  return applicable.every(({ name, value }) => {
    const observed = readDocumentCookieValues(name);
    return observed.length > 0 && observed.every((candidate) => candidate === value);
  });
}

/**
 * Plants a raw adopted session token into `document.cookie` and verifies that
 * the browser actually accepted every applicable session cookie. In a real
 * browser, writing `document.cookie` silently fails when an existing HttpOnly
 * cookie already occupies the same name/domain/path.
 */
function plantBrowserSessionCookies(pairs: readonly { name: string; value: string }[]): boolean {
  if (typeof document === "undefined" || pairs.length === 0) return false;
  const secure = typeof location !== "undefined" && location.protocol === "https:";
  const applicable = resolveApplicableSessionCookies(pairs);
  if (applicable.length === 0) return false;
  const written: Array<{ name: string; useSecure: boolean }> = [];
  for (const { name, value } of applicable) {
    const useSecure = secure || name.startsWith("__Secure-");
    document.cookie = `${name}=${value}; Path=/; SameSite=Lax${useSecure ? "; Secure" : ""}`;
    const observed = readDocumentCookieValues(name);
    if (observed.length === 0 || !observed.every((candidate) => candidate === value)) {
      for (const prev of written) expireBrowserCookie(prev.name, prev.useSecure);
      if (lastPlantedSessionToken === value) lastPlantedSessionToken = null;
      return false;
    }
    written.push({ name, useSecure });
  }
  lastPlantedSessionToken = applicable[0]?.value ?? null;
  return true;
}

function beginAdoptedTokenCookieCheck(token: string | null): (() => void) | null {
  if (!token || isCrossTabCookieFenced()) return null;
  const pairs = SESSION_COOKIE_NAMES.map((name) => ({ name, value: token }));
  const applicable = resolveApplicableSessionCookies(pairs);
  if (applicable.length === 0 || browserSessionCookiesAlreadyMatch(applicable)) return null;
  beginLocalAuthTransition();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    endLocalAuthTransition(apiClient.isChangingSession());
  };
}

function shouldOmitBrowserCredentials(): boolean {
  return apiClient.isCookieHandshakeBlocked()
    || apiClient.isCookieIdentityUnavailable()
    || apiClient.isChangingSession()
    || apiClient.isCookieIdentityUnresolved()
    || isCrossTabCookieFenced();
}

export async function browserCredentialedFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const cookieHeader = headers.get("Cookie");
  // These are controlled by the browser. Desktop transports may set them, but
  // carrying them into fetch would either fail or misrepresent the web origin.
  headers.delete("Cookie");
  headers.delete("Origin");
  // Reads skip the HTTP cache. Chromium lets only one request per URL use the
  // cache at a time, so the same read from a second tab, or a second pane,
  // waits for the first to finish and then goes to the network anyway: three
  // tabs opened together waited seconds per request that way.
  const method = (init.method ?? "GET").toUpperCase();
  const read = method === "GET" && init.cache === undefined;
  const pathname = typeof location !== "undefined" && url.startsWith(`${location.origin}/`)
    ? new URL(url).pathname : "";
  const routeKey = `${method} ${pathname}`;
  const authRoute = pathname.startsWith("/api/auth/");
  const sessionRoute = pathname === "/api/auth/get-session" && method === "GET";
  const signOutRoute = method === "POST" && pathname === "/api/auth/sign-out";
  const activeSessionAuthRoute = sessionRoute
    || signOutRoute
    || (method === "POST" && pathname === "/api/auth/change-password");
  const transitionStateAtStart = readCrossTabTransitionState();
  const peerActiveAtStart = hasActivePeerAuthTransition(transitionStateAtStart);
  const peerEpochChanged = hasUnverifiedCrossTabEpochChange(transitionStateAtStart);
  const peerFenced = peerActiveAtStart || peerEpochChanged || fencedByPeerTransition;
  if (peerActiveAtStart && !fencedByPeerTransition && !apiClient.isChangingSession()) {
    fenceForPeerTransition();
  } else if (peerEpochChanged && !peerActiveAtStart && !apiClient.isChangingSession() && !sessionRoute) {
    apiClient.syncSocket();
    scheduleEpochReconcileFallback();
  }
  if (peerFenced && PEER_BLOCKED_SENSITIVE_MUTATIONS.has(routeKey)) {
    throw new ApiRequestError("Your session is updating in another tab. Try again in a moment.", 409, undefined, "cookie_fence");
  }
  const isSessionMutation = SESSION_MUTATIONS.has(routeKey);
  if (isSessionMutation) sessionRead += 1;
  const request = sessionRoute ? ++sessionRead : sessionRead;
  const signal = sessionRoute ? signalWithTimeout(init.signal ?? undefined, SESSION_READ_TIMEOUT_MS) : init.signal;
  const sessionCookies = cookieHeader ? parseSessionCookiePairs(cookieHeader) : [];
  if (signOutRoute && sessionCookies.length === 0 && !apiClient.canSendAmbientCookieSignOut()) {
    throw new ApiRequestError(
      "Cannot sign out with the browser cookie until the active session identity is verified.",
      409,
      undefined,
      "cookie_fence",
    );
  }
  const staleSessionCookie = isStaleSessionCookieHeader(sessionCookies, signOutRoute);
  if (staleSessionCookie && activeSessionAuthRoute && !sessionRoute) {
    throw new ApiRequestError(
      "Your session changed before this request could be sent. Try again in a moment.",
      409,
      undefined,
      "cookie_fence",
    );
  }
  const omitCredentials = (!sessionRoute && staleSessionCookie) || (!authRoute && shouldOmitBrowserCredentials());
  const allowCookiePlant = sessionCookies.length > 0
    && !staleSessionCookie
    && !signal?.aborted
    && !peerFenced
    && (activeSessionAuthRoute || (!omitCredentials && !apiClient.isChangingSession()));
  const applicableSessionCookies = allowCookiePlant ? resolveApplicableSessionCookies(sessionCookies) : [];
  const willChangeSharedCookie = applicableSessionCookies.length > 0
    && !browserSessionCookiesAlreadyMatch(applicableSessionCookies);
  const credentials = omitCredentials ? "omit" : "include";
  const hadOuterTransition = localAuthTransitions > 0;
  let startedFetchTransition = false;
  let deferredTransitionRelease = false;
  if (!omitCredentials && !signal?.aborted && (isSessionMutation || willChangeSharedCookie)) {
    beginLocalAuthTransition();
    startedFetchTransition = true;
  }
  const expectedSessionEpoch = startedFetchTransition
    ? readCrossTabTransitionState().epoch
    : transitionStateAtStart.epoch;
  let response: Response;
  try {
    if (allowCookiePlant && !plantBrowserSessionCookies(sessionCookies)) {
      throw new ApiRequestError(
        "This browser already holds a protected session cookie that cannot be replaced by the active token. Sign out of the browser session first.",
        409,
        undefined,
        "cookie_fence",
      );
    }
    response = await fetch(url, { ...init, headers, signal, credentials, ...(read ? { cache: "no-store" as const } : {}) });
    if (
      startedFetchTransition
      && !hadOuterTransition
      && !apiClient.isChangingSession()
      && (isSessionMutation || sessionRoute)
      && typeof response.clone === "function"
    ) {
      deferredTransitionRelease = true;
      void response.clone().text().then(
        () => endLocalAuthTransition(),
        () => endLocalAuthTransition(),
      );
    }
  } finally {
    if (startedFetchTransition && !deferredTransitionRelease) {
      endLocalAuthTransition(hadOuterTransition || apiClient.isChangingSession());
    }
  }
  const binding = response.headers.get(SESSION_BINDING_HEADER);
  const sessionEpochStable = () => {
    const current = readCrossTabTransitionState();
    return !peerActiveAtStart && !hasActivePeerAuthTransition(current) && current.epoch === expectedSessionEpoch;
  };
  if (sessionRoute && response.url === url && request === sessionRead && !signal?.aborted && sessionEpochStable()) {
    try {
      if (response.status === 401) {
        boundAccount = null;
        rememberBrowserSessionUser(localStorage, NO_SESSION_COOKIE, null);
      } else if (binding && response.ok) {
        const result = await response.clone().json() as { user?: AuthUser } | null;
        if (request === sessionRead && !signal?.aborted && sessionEpochStable()) {
          boundAccount = result?.user && binding !== NO_SESSION_COOKIE ? { binding, id: result.user.id } : null;
          rememberBrowserSessionUser(localStorage, binding, result?.user ?? null);
        }
      }
    } catch {
      // Intentional ignore: an unavailable display cache must not affect authentication.
    }
  }
  return response;
}

function parseResponseHeaders(raw: string): Headers {
  const headers = new Headers();
  for (const line of raw.trim().split(/[\r\n]+/)) {
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    try {
      headers.append(line.slice(0, separator).trim(), line.slice(separator + 1).trim());
    } catch {
      // Intentional ignore: a header the Headers class refuses is not one the client reads.
    }
  }
  return headers;
}

/**
 * Uploads through XMLHttpRequest, the one browser API that reports how much of
 * a request body has gone out, so an image upload can show its progress.
 *
 * `xhr.withCredentials = false` only suppresses cross-origin cookies, never
 * same-origin `/api` requests, so uploads fail closed before opening XHR while
 * browser cookie identity is unresolved or changing.
 */
function browserXhrUpload(request: CloudApiUploadRequest): Promise<Response> {
  if (request.signal?.aborted) {
    return Promise.reject(request.signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
  }
  const cookieHeader = request.headers.get("Cookie");
  const sessionCookies = cookieHeader ? parseSessionCookiePairs(cookieHeader) : [];
  if (shouldOmitBrowserCredentials() || isStaleSessionCookieHeader(sessionCookies)) {
    return Promise.reject(new ApiRequestError("Your session is updating. Try uploading again in a moment.", 401));
  }
  const applicableSessionCookies = resolveApplicableSessionCookies(sessionCookies);
  const willChangeSharedCookie = applicableSessionCookies.length > 0
    && !browserSessionCookiesAlreadyMatch(applicableSessionCookies);
  let startedUploadTransition = false;
  if (willChangeSharedCookie) {
    beginLocalAuthTransition();
    startedUploadTransition = true;
  }
  if (sessionCookies.length > 0 && !plantBrowserSessionCookies(sessionCookies)) {
    if (startedUploadTransition) endLocalAuthTransition(apiClient.isChangingSession());
    return Promise.reject(
      new ApiRequestError(
        "This browser already holds a protected session cookie that cannot be replaced by the active token. Sign out of the browser session first.",
        409,
      ),
    );
  }
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    const settle = () => {
      request.signal?.removeEventListener("abort", abort);
      if (startedUploadTransition) {
        startedUploadTransition = false;
        endLocalAuthTransition(apiClient.isChangingSession());
      }
    };
    try {
      xhr.open("POST", request.url);
      xhr.withCredentials = true;
      request.headers.forEach((value, name) => {
        const lower = name.toLowerCase();
        if (lower === "cookie" || lower === "origin") return;
        xhr.setRequestHeader(name, value);
      });
      request.signal?.addEventListener("abort", abort, { once: true });
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && event.total > 0) request.onProgress?.(event.loaded / event.total);
      };
      xhr.onload = () => {
        settle();
        const text = xhr.responseText;
        resolve({
          ok: xhr.status >= 200 && xhr.status < 300,
          status: xhr.status,
          statusText: xhr.statusText,
          headers: parseResponseHeaders(xhr.getAllResponseHeaders()),
          text: async () => text,
        } as Response);
      };
      xhr.onerror = () => {
        settle();
        reject(new TypeError("The upload could not reach the server."));
      };
      xhr.onabort = () => {
        settle();
        reject(new DOMException("The operation was aborted.", "AbortError"));
      };
      xhr.send(request.body as XMLHttpRequestBodyInit);
    } catch (error) {
      settle();
      reject(error);
    }
  });
}

function clearPendingPeerRefresh(): void {
  const deferred = pendingPeerRefresh;
  pendingPeerRefresh = null;
  deferred?.resolve();
}

function startPeerSignedInRefresh(event: PeerSignedInEvent): void {
  expectedExternalAuthKey = event.authKey;
  if (!apiClient.isChangingSession()) {
    lastPlantedSessionToken = null;
    apiClient.retireAdoptedCookieToken(true);
  }
  const refresh = refreshExternalAccountSession();
  if (apiClient.isDisplayScopePending() || bootingSession || activeBootCheck) {
    void finishBootCheckWhenSettled(refresh, DEFAULT_SESSION_BOOT_BUDGET_MS)
      .catch(logFailure("web-session", "Could not finish the synced session check"));
  } else {
    void refresh.catch(logFailure("web-session", "Could not sync session from another tab"));
  }
}

function startPeerCookieReconcile(): void {
  expectedExternalAuthKey = null;
  if (!apiClient.isChangingSession()) {
    lastPlantedSessionToken = null;
    apiClient.retireAdoptedCookieToken(true);
  }
  const refresh = refreshExternalAccountSession();
  void finishBootCheckWhenSettled(refresh, DEFAULT_SESSION_BOOT_BUDGET_MS)
    .catch(logFailure("web-session", "Could not verify the cookie state after cross-tab sign-out"));
}

function deferPeerSyncRefresh(event: BrowserAuthSyncEvent | BrowserAuthTransitionEvent): void {
  expectedExternalAuthKey = event.type === "signed-in" ? event.authKey : null;
  if (pendingPeerRefresh) {
    pendingPeerRefresh.event = event;
    return;
  }
  const deferred = Promise.withResolvers<void>();
  pendingPeerRefresh = { event, resolve: deferred.resolve };
  if (bootingSession) {
    void finishBootCheckWhenSettled(deferred.promise, DEFAULT_SESSION_BOOT_BUDGET_MS)
      .catch(logFailure("web-session", "Could not finish the deferred synced session check"));
  } else {
    cancelActiveBootCheck();
  }
}

function handleBrowserAuthTransitionEvent(event: BrowserAuthTransitionEvent): void {
  if (!rememberSeenSyncEvent(event.id)) return;
  if (event.tabId === activeTabId) return;

  if (event.type === "session-changing") {
    fenceForPeerTransition();
    return;
  }

  if (hasActivePeerAuthTransition()) return;
  const wasFenced = fencedByPeerTransition;
  const epochChanged = hasUnverifiedCrossTabEpochChange();
  fencedByPeerTransition = false;
  clearPeerTransitionFallbackTimer();
  clearEpochReconcileFallbackTimer();
  if (!wasFenced && !epochChanged && !apiClient.isCookieHandshakeBlocked() && !apiClient.isDisplayScopePending()) return;
  if (epochChanged) {
    sessionRead += 1;
    boundAccount = null;
    apiClient.invalidatePendingSessionCheck();
    if (!apiClient.isChangingSession()) {
      apiClient.waitForCookieIdentity();
    }
  }
  if (apiClient.isChangingSession()) {
    deferPeerSyncRefresh(event);
    return;
  }
  clearPendingPeerRefresh();
  startPeerCookieReconcile();
}

function handleBrowserAuthSyncEvent(event: BrowserAuthSyncEvent): void {
  if (!rememberSeenSyncEvent(event.id)) return;

  const state = readCrossTabTransitionState();
  if (typeof event.epoch === "number" && event.epoch !== state.epoch) return;

  const peerActive = hasActivePeerAuthTransition(state);
  if (!peerActive) {
    fencedByPeerTransition = false;
    clearPeerTransitionFallbackTimer();
    clearEpochReconcileFallbackTimer();
  }

  if (event.type === "signed-out") {
    const changing = apiClient.isChangingSession();
    const canTrustSignedOut = !changing
      && !peerActive
      && typeof event.epoch === "number"
      && event.epoch === state.epoch;
    sessionRead += 1;
    if (!changing) {
      cancelActiveBootCheck();
      clearPendingPeerRefresh();
    }
    boundAccount = null;
    lastPlantedSessionToken = null;
    lastKnownAuthKey = "signed-out";
    expectedExternalAuthKey = null;
    try {
      rememberBrowserSessionUser(localStorage, NO_SESSION_COOKIE, null);
    } catch { /* Intentional ignore: browser display storage may be unavailable. */ }
    apiClient.invalidatePendingSessionCheck();
    if (canTrustSignedOut) {
      verifiedCrossTabEpoch = state.epoch;
      applyExternalAccountSession(null, null, event.outcome);
      return;
    }
    applyExternalAccountSession(null, null, event.outcome, { pendingCookieIdentity: true });
    if (!apiClient.isDisplayScopePending() && !apiClient.isSignedIn()) {
      apiClient.waitForCookieIdentity();
    }
    if (changing) {
      deferPeerSyncRefresh(event);
    } else if (!peerActive) {
      startPeerCookieReconcile();
    } else {
      fenceForPeerTransition();
    }
    return;
  }

  const confirmed = apiClient.getConfirmedDisplayUser();
  if (confirmed && browserAuthKey(confirmed) === event.authKey) {
    lastKnownAuthKey = event.authKey;
    return;
  }
  const currentUser = apiClient.getCurrentUser();
  if (apiClient.isChangingSession() || (currentUser && currentUser.id !== event.userId) || (!currentUser && apiClient.isSignedIn())) {
    sessionRead += 1;
    boundAccount = null;
    lastPlantedSessionToken = null;
    lastKnownAuthKey = "signed-out";
    expectedExternalAuthKey = event.authKey;
    applyExternalAccountSession(null, null, "log-out", { pendingCookieIdentity: true });
  }
  if (!apiClient.isDisplayScopePending() && !apiClient.isSignedIn()) {
    apiClient.waitForCookieIdentity();
  }
  if (apiClient.isChangingSession()) {
    deferPeerSyncRefresh(event);
    return;
  }
  clearPendingPeerRefresh();
  startPeerSignedInRefresh(event);
}

export function installBrowserFetchTransports(): () => void {
  stopAuthSync?.();
  boundAccount = null;
  cancelActiveBootCheck();
  clearPendingPeerRefresh();
  clearLocalTransitionRenewTimer();
  clearPeerTransitionFallbackTimer();
  clearEpochReconcileFallbackTimer();
  bootingSession = false;
  lastKnownAuthKey = null;
  expectedExternalAuthKey = null;
  lastPlantedSessionToken = null;
  activeTabId = `tab-${nextAuthSyncEventId()}`;
  verifiedCrossTabEpoch = readCrossTabTransitionState().epoch;
  localTransitionOwnEpoch = null;
  localAuthTransitions = 0;
  localApiClientChanging = false;
  fencedByPeerTransition = false;
  publishAuthSyncEventRef = null;
  publishTransitionEventRef = null;
  seenSyncEventIds.length = 0;

  apiClient.setCookieSessionMode(true);
  apiClient.setBrowserCookieFence({
    isBlocked: () => isCrossTabCookieFenced(),
    isPeerTransitionActive: () => hasActivePeerAuthTransition(),
    getScope: () => readCrossTabAuthScope(),
    getEpoch: () => readCrossTabTransitionState().epoch,
    markEpochVerified: (epoch) => markCrossTabEpochVerified(epoch),
    markLocalTransitionEstablished: () => markLocalTransitionCookieEstablished(),
    beginAdoptedTokenCheck: (token) => beginAdoptedTokenCookieCheck(token),
  });

  let channel: BroadcastChannel | null = null;
  let transitionChannel: BroadcastChannel | null = null;
  if (typeof BroadcastChannel === "function") {
    try {
      channel = new BroadcastChannel(AUTH_SYNC_CHANNEL);
      channel.onmessage = (message: MessageEvent) => {
        const event = parseAuthSyncEvent(message.data);
        if (event) handleBrowserAuthSyncEvent(event);
      };
    } catch {
      // Intentional ignore: BroadcastChannel may be blocked in restricted contexts; storage events act as fallback.
      channel = null;
    }
    try {
      transitionChannel = new BroadcastChannel(AUTH_TRANSITION_CHANNEL);
      transitionChannel.onmessage = (message: MessageEvent) => {
        const event = parseAuthTransitionEvent(message.data);
        if (event) handleBrowserAuthTransitionEvent(event);
      };
    } catch {
      transitionChannel = null;
    }
  }

  const onStorage = (event: StorageEvent) => {
    if (event.key === AUTH_TRANSITION_STORAGE_KEY) {
      if (hasActivePeerAuthTransition()) {
        if (!fencedByPeerTransition) fenceForPeerTransition();
      } else if (fencedByPeerTransition || hasUnverifiedCrossTabEpochChange()) {
        handleBrowserAuthTransitionEvent({ id: nextAuthSyncEventId(), type: "session-settled", tabId: "peer-storage" });
      }
      return;
    }
    if (event.key !== AUTH_SYNC_STORAGE_KEY || typeof event.newValue !== "string") return;
    try {
      const parsed = parseAuthSyncEvent(JSON.parse(event.newValue));
      if (parsed) handleBrowserAuthSyncEvent(parsed);
    } catch {
      // Intentional ignore: malformed cross-tab storage records are ignored.
    }
  };
  const hasWindowStorage = typeof window !== "undefined" && typeof window.addEventListener === "function";
  if (hasWindowStorage) window.addEventListener("storage", onStorage);

  const publishAuthSyncEvent = (event: BrowserAuthSyncEvent): void => {
    rememberSeenSyncEvent(event.id);
    if (channel) {
      try {
        channel.postMessage(event);
      } catch {
        // Intentional ignore: closed or restricted channel falls through to storage signal.
      }
    }
    try {
      localStorage.setItem(AUTH_SYNC_STORAGE_KEY, JSON.stringify(event));
    } catch {
      // Intentional ignore: browser storage may be unavailable or full.
    }
  };

  publishAuthSyncEventRef = publishAuthSyncEvent;

  const publishAuthTransitionEvent = (event: BrowserAuthTransitionEvent): void => {
    rememberSeenSyncEvent(event.id);
    if (transitionChannel) {
      try {
        transitionChannel.postMessage(event);
      } catch {
        // Intentional ignore: storage state already carries the synchronous fence.
      }
    }
  };
  publishTransitionEventRef = publishAuthTransitionEvent;

  const onPageHide = () => {
    if (localAuthTransitions > 0) {
      localAuthTransitions = 1;
      endLocalAuthTransition();
    }
  };
  if (hasWindowStorage) window.addEventListener("pagehide", onPageHide);

  const stopUserSubscription = apiClient.subscribeCurrentUser(() => {
    if (!apiClient.getSessionToken()) lastPlantedSessionToken = null;
    const user = apiClient.getCurrentUser();
    const confirmed = apiClient.getConfirmedDisplayUser();
    const changing = apiClient.isChangingSession();

    let endedLocalApiTransition = false;
    let publishedSync = false;
    if (changing && !localApiClientChanging) {
      localApiClientChanging = true;
      beginLocalAuthTransition();
    } else if (!changing && localApiClientChanging) {
      localApiClientChanging = false;
      endedLocalApiTransition = releaseLocalAuthTransitionLease();
    }

    try {
      if (boundAccount) {
        const matchingUser = user?.id === boundAccount.id ? user : null;
        if (!matchingUser || confirmed) {
          try {
            rememberBrowserSessionUser(localStorage, boundAccount.binding, matchingUser);
          } catch { /* Intentional ignore: browser display storage may be unavailable. */ }
          if (!matchingUser) boundAccount = null;
        }
      } else if (
        !apiClient.isSignedIn()
        && !changing
        && !apiClient.isDisplayScopePending()
        && !apiClient.isCookieIdentityUnavailable()
        && !isCrossTabCookieFenced()
        && !pendingPeerRefresh
      ) {
        try {
          rememberBrowserSessionUser(localStorage, NO_SESSION_COOKIE, null);
        } catch { /* Intentional ignore: browser display storage may be unavailable. */ }
      }

      if (!changing && pendingPeerRefresh) {
        const deferred = pendingPeerRefresh;
        pendingPeerRefresh = null;
        if (deferred.event.type === "signed-in") {
          if (confirmed && browserAuthKey(confirmed) === deferred.event.authKey) {
            lastKnownAuthKey = deferred.event.authKey;
            if (expectedExternalAuthKey === deferred.event.authKey) expectedExternalAuthKey = null;
            deferred.resolve();
            return;
          }
          expectedExternalAuthKey = deferred.event.authKey;
          if (!apiClient.isDisplayScopePending() && !apiClient.isSignedIn()) {
            apiClient.waitForCookieIdentity();
          }
          startPeerSignedInRefresh(deferred.event);
          deferred.resolve();
          return;
        }
        expectedExternalAuthKey = null;
        if (deferred.event.type === "signed-out" && confirmed) {
          deferred.resolve();
        } else {
          if (!apiClient.isDisplayScopePending() && !apiClient.isSignedIn()) {
            apiClient.waitForCookieIdentity();
          }
          startPeerCookieReconcile();
          deferred.resolve();
          return;
        }
      }

      publishedSync = publishPendingAuthSyncIfReady();
    } finally {
      if (endedLocalApiTransition && !publishedSync && localAuthTransitions === 0) {
        publishAuthTransitionEvent({ id: nextAuthSyncEventId(), type: "session-settled", tabId: activeTabId });
      }
    }
  });

  const dispose = () => {
    cancelActiveBootCheck();
    clearPendingPeerRefresh();
    clearLocalTransitionRenewTimer();
    clearPeerTransitionFallbackTimer();
    clearEpochReconcileFallbackTimer();
    if (localAuthTransitions > 0) {
      localAuthTransitions = 0;
      localTransitionOwnEpoch = null;
      updateCrossTabTransitionState((state) => {
        delete state.active[activeTabId];
        state.epoch += 1;
      });
    }
    localApiClientChanging = false;
    fencedByPeerTransition = false;
    verifiedCrossTabEpoch = 0;
    publishAuthSyncEventRef = null;
    publishTransitionEventRef = null;
    apiClient.setBrowserCookieFence(null);
    stopUserSubscription();
    if (hasWindowStorage) {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("pagehide", onPageHide);
    }
    if (channel) {
      try { channel.close(); } catch { /* Intentional ignore: channel already closed. */ }
      channel = null;
    }
    if (transitionChannel) {
      try { transitionChannel.close(); } catch { /* Intentional ignore: channel already closed. */ }
      transitionChannel = null;
    }
    if (stopAuthSync === dispose) stopAuthSync = null;
  };
  stopAuthSync = dispose;

  // Native fetch, so a response body can be read while it arrives.
  setCloudApiFetchTransport(browserCredentialedFetch, { streaming: true });
  setCloudApiUploadTransport(browserXhrUpload);
  // Plugin requests to a host on the proxy allowlist go through the worker,
  // which can reach APIs that send no CORS headers. Those come back buffered,
  // but nothing on the allowlist streams; every other host is a direct fetch
  // exactly as before, and that path does.
  setHttpFetchTransport(
    createBrowserHttpProxyTransport(
      undefined,
      undefined,
      () => (shouldOmitBrowserCredentials() ? "omit" : "include"),
      () => apiClient.getRequestAuthScope(),
    ),
    { streaming: true },
  );
  return dispose;
}

export async function restoreBrowserCloudSession(
  { budgetMs = DEFAULT_SESSION_BOOT_BUDGET_MS, firstVisit = false }: { budgetMs?: number; firstVisit?: boolean } = {},
): Promise<void> {
  bootingSession = true;
  try {
    const binding = document.querySelector<HTMLMetaElement>(`meta[name="${SESSION_BINDING_META}"]`)?.content ?? null;
    // The Worker saw no session cookie on this navigation. Draw the starter
    // workspace while checking, but keep account-scoped data pending until
    // the check settles. Another tab may have signed in since navigation.
    const background = firstVisit && binding === NO_SESSION_COOKIE && !apiClient.isSignedIn()
      && !apiClient.isChangingSession() && !expectedExternalAuthKey;
    apiClient.waitForCookieIdentity();
    let cachedUser = null;
    try { cachedUser = readBrowserSessionUser(localStorage, binding); } catch { /* Intentional ignore: browser storage may be blocked. */ }
    if (cachedUser) {
      lastKnownAuthKey = browserAuthKey(cachedUser);
      apiClient.restoreCachedUser(cachedUser, false);
      void finishBootCheckWhenSettled(apiClient.getSession(), budgetMs)
        .catch(logFailure("web-session", "Could not verify the restored session"));
      return;
    }
    const checked = finishBootCheckWhenSettled(apiClient.getSession(), budgetMs);
    if (background) {
      lastKnownAuthKey = "signed-out";
      void checked.catch(logFailure("web-session", "Could not finish the guest session check"));
      return;
    }
    await settleWithin((async () => {
      while (activeBootCheck) {
        await activeBootCheck.settled;
      }
    })(), budgetMs);
    if (activeBootCheck) {
      cancelActiveBootCheck();
      apiClient.finishCookieIdentityBoot();
    }
    const confirmed = apiClient.getConfirmedDisplayUser();
    if (confirmed) {
      const confirmedKey = browserAuthKey(confirmed);
      lastKnownAuthKey = confirmedKey;
      if (expectedExternalAuthKey === confirmedKey) expectedExternalAuthKey = null;
    } else if (!expectedExternalAuthKey) {
      lastKnownAuthKey = "signed-out";
    }
  } finally {
    bootingSession = false;
  }
}
