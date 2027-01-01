import { apiClient, setCloudApiFetchTransport, setCloudApiUploadTransport, type AuthUser, type PersistedAuthUser } from "../../api-client";
import { canonicalWebApiPath } from "../../api-client/base-url";
import { ApiRequestError } from "../../api-client/errors";
import type { CloudApiUploadRequest } from "../../api-client/request";
import { applyExternalAccountSession, refreshExternalAccountSession } from "../../account/session";
import { parseSessionOutcome, type SessionOutcome } from "../../api-client/session-outcome";
import { settleWithin, signalWithTimeout } from "../../utils/async-deadline";
import { setHttpFetchTransport } from "../../utils/http-transport";
import { createBrowserHttpProxyTransport } from "./http-proxy-transport";
import {
  EXPECTED_SESSION_BINDING_HEADER,
  GUEST_SOCKET_BINDING_PREFIX,
  hashSessionCookiePairs,
  isAccountScopedApiPath,
  isValidSessionBinding,
  NO_SESSION_COOKIE,
  requiresExpectedSessionBinding,
  SESSION_BINDING_HEADER,
  SESSION_BINDING_META,
  SESSION_COOKIE_NAMES,
} from "../../api-client/session-cookie";
import { logFailure } from "../../utils/log-failure";
import { readBrowserSessionUser, readStoredBrowserSessionRecord, rememberBrowserSessionUser } from "./session-cache";

const AUTH_SYNC_CHANNEL = "gloomberb.web.auth-sync.v1";
const AUTH_SYNC_STORAGE_KEY = "gloomberb.web.auth-sync.v1";
const AUTH_TRANSITION_CHANNEL = "gloomberb.web.auth-transition.v1";
const AUTH_TRANSITION_STORAGE_KEY = "gloomberb.web.auth-transition.v1";
const AUTH_TRANSITION_TAB_PREFIX = "gloomberb.web.auth-transition.tab.v1.";
const AUTH_TRANSITION_RETURN_TAB_KEY = "gloomberb.web.auth-transition.return-tab.v1";
const COOKIE_WRITER_LOCK = "gloomberb.web.cookie-writer.v1";
const COOKIE_DISPATCH_LOCK = "gloomberb.web.cookie-dispatch.v1";
const AUTH_TRANSITION_LEASE_MS = 30_000;
const AUTH_TRANSITION_RENEW_MS = 10_000;
const MAX_SEEN_SYNC_EVENTS = 32;

type BrowserAuthSyncEvent =
  | { id: string; type: "signed-out"; outcome?: SessionOutcome; epoch?: string }
  | { id: string; type: "signed-in"; userId: string; authKey: string; epoch?: string };

type BrowserAuthTransitionEvent =
  | { id: string; type: "session-changing"; tabId: string }
  | { id: string; type: "session-settled"; tabId: string };

type PeerSignedInEvent = Extract<BrowserAuthSyncEvent, { type: "signed-in" }>;

interface CrossTabAuthTransitionState {
  epoch: string | null;
  sequences: Map<string, number>;
  peerActive: boolean;
  localExpiresAt: number;
}

// A null id records a rejected HttpOnly cookie that remains in the jar.
// Its binding can guard a guest handshake but must never authorize an account.
let boundSession: { binding: string; id: string | null } | null = null;
// The navigation can precondition a login before discovery finishes. It
// never authorizes reads or mutations on behalf of a signed-in account.
let navigationBinding: string | null = null;
let pendingEstablishedBinding: { binding: string; epoch: string | null } | null = null;
let pendingSignOutBinding: string | null = null;
let reclaimedExternalLease = false;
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
let verifiedCrossTabEpoch: string | null = null;
let localTransitionOwnEpoch: string | null = null;
let localSequence = 0;
let localAuthTransitions = 0;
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
const SESSION_ESTABLISHING_ROUTES = new Set([
  "POST /api/auth/sign-in/email",
  "POST /api/auth/sign-up/email",
  "POST /api/auth/one-tap/callback",
  "POST /api/auth/change-password",
]);
const SESSION_READ_TIMEOUT_MS = 15_000;
const DEFAULT_SESSION_BOOT_BUDGET_MS = 5_000;

function takeReturnTabId(): string | null {
  try {
    if (typeof sessionStorage === "undefined") return null;
    const id = sessionStorage.getItem(AUTH_TRANSITION_RETURN_TAB_KEY);
    if (id) sessionStorage.removeItem(AUTH_TRANSITION_RETURN_TAB_KEY);
    return id && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

function saveReturnTabId(id: string | null): void {
  try {
    if (typeof sessionStorage === "undefined") return;
    if (id) sessionStorage.setItem(AUTH_TRANSITION_RETURN_TAB_KEY, id);
    else sessionStorage.removeItem(AUTH_TRANSITION_RETURN_TAB_KEY);
  } catch {
    /* Intentional ignore: browser storage may be blocked. */
  }
}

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
  const epoch = typeof record.epoch === "string" ? record.epoch
    : typeof record.epoch === "number" && Number.isFinite(record.epoch) ? `legacy=${record.epoch}` : undefined;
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

function transitionEpoch(sequences: Map<string, number>): string {
  return Array.from(sequences, ([id, seq]) => `${encodeURIComponent(id)}=${seq}`).sort().join("&");
}

function readCrossTabTransitionState(now = Date.now()): CrossTabAuthTransitionState {
  const sequences = new Map<string, number>();
  let peerActive = false;
  let localExpiresAt = 0;
  try {
    const storage = localStorage;
    const length = storage.length;
    if (!Number.isSafeInteger(length) || typeof storage.key !== "function") throw cookieFenceError();
    // Older tabs still own the shared record. Never write it from this tab.
    const legacy = storage.getItem(AUTH_TRANSITION_STORAGE_KEY);
    if (legacy) {
      const { epoch, active } = JSON.parse(legacy);
      if (Number.isFinite(epoch)) sequences.set("legacy", epoch);
      peerActive = Object.values(active ?? {}).some((expiry) => typeof expiry === "number" && expiry > now);
    }
    for (let i = 0; i < length; i++) {
      const key = storage.key(i);
      if (!key?.startsWith(AUTH_TRANSITION_TAB_PREFIX)) continue;
      const id = key.slice(AUTH_TRANSITION_TAB_PREFIX.length);
      const raw = storage.getItem(key);
      if (!raw) continue;
      const { seq, expiresAt } = JSON.parse(raw);
      if (!Number.isSafeInteger(seq) || !Number.isFinite(expiresAt)) continue;
      sequences.set(id, seq);
      if (id === activeTabId) localExpiresAt = expiresAt;
      else if (expiresAt > now) peerActive = true;
    }
    // A key added or removed during enumeration can change the index order.
    const epoch = storage.length === length ? transitionEpoch(sequences) : null;
    return { epoch, sequences, peerActive, localExpiresAt };
  } catch {
    return { epoch: null, sequences, peerActive, localExpiresAt };
  }
}

function persistLocalLease(seq: number, expiresAt: number): boolean {
  try {
    const storage = localStorage;
    const key = AUTH_TRANSITION_TAB_PREFIX + activeTabId;
    const value = JSON.stringify({ seq, expiresAt, updatedAt: Date.now() });
    storage.setItem(key, value);
    return storage.getItem(key) === value;
  } catch {
    return false;
  }
}

function cookieFenceError(): ApiRequestError {
  return new ApiRequestError("Cannot verify browser session storage.", 409, undefined, "cookie_fence");
}

function hasActivePeerAuthTransition(state = readCrossTabTransitionState()): boolean {
  return state.peerActive;
}

function hasUnverifiedCrossTabEpochChange(state = readCrossTabTransitionState()): boolean {
  return stopAuthSync !== null && (state.epoch === null || state.epoch !== verifiedCrossTabEpoch);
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
    boundSession = null;
    pendingEstablishedBinding = null;
    pendingSignOutBinding = null;
    apiClient.invalidatePendingSessionCheck();
    startPeerCookieReconcile();
  }, 500);
  epochReconcileFallbackTimer.unref?.();
}

// Advance only our own entry in the captured snapshot. A concurrent peer write
// must remain unverified even when it lands between our read and write.
function advanceLocalLease(state: CrossTabAuthTransitionState, expiresAt: number): string | null {
  const seq = ++localSequence;
  if (!persistLocalLease(seq, expiresAt) || state.epoch === null) return null;
  state.sequences.set(activeTabId, seq);
  const epoch = transitionEpoch(state.sequences);
  if (verifiedCrossTabEpoch === state.epoch && !state.peerActive) verifiedCrossTabEpoch = epoch;
  if (pendingEstablishedBinding && pendingEstablishedBinding.epoch === state.epoch && !state.peerActive) {
    pendingEstablishedBinding = { ...pendingEstablishedBinding, epoch };
  }
  return epoch;
}

function peerTransitionError(): ApiRequestError {
  return new ApiRequestError("Your session is updating in another tab. Try again in a moment.", 409, undefined, "cookie_fence");
}

function checkTransitionState(state: CrossTabAuthTransitionState, expectedEpoch?: string | null): void {
  if (state.epoch === null) throw cookieFenceError();
  if (isCrossTabCookieFenced(state) || (expectedEpoch !== undefined && state.epoch !== expectedEpoch)) {
    if (stopAuthSync && !state.peerActive) scheduleEpochReconcileFallback();
    throw peerTransitionError();
  }
  if (localAuthTransitions > 0 && (
    state.epoch !== localTransitionOwnEpoch
    || state.sequences.get(activeTabId) !== localSequence
    || state.localExpiresAt <= Date.now()
  )) throw cookieFenceError();
}

function beginLocalAuthTransition(expectedEpoch?: string | null): () => void {
  const state = readCrossTabTransitionState();
  checkTransitionState(state, expectedEpoch);
  if (localAuthTransitions === 0) {
    const epoch = advanceLocalLease(state, Date.now() + AUTH_TRANSITION_LEASE_MS);
    if (epoch === null) throw cookieFenceError();
    localTransitionOwnEpoch = epoch;
    localTransitionRenewTimer = setInterval(() => {
      persistLocalLease(localSequence, Date.now() + AUTH_TRANSITION_LEASE_MS);
    }, AUTH_TRANSITION_RENEW_MS);
    localTransitionRenewTimer.unref?.();
  }
  const tabId = activeTabId;
  localAuthTransitions += 1;
  if (localAuthTransitions === 1) {
    publishTransitionEventRef?.({ id: nextAuthSyncEventId(), type: "session-changing", tabId });
  }
  // pagehide can precede Set-Cookie. Only settlement releases the lease.
  // If this page unloads, renewal stops and the last persisted lease expires.
  let released = false;
  return () => {
    if (released || tabId !== activeTabId || localAuthTransitions === 0) return;
    released = true;
    localAuthTransitions -= 1;
    if (localAuthTransitions > 0) return;
    clearLocalTransitionRenewTimer();
    localTransitionOwnEpoch = null;
    if (advanceLocalLease(readCrossTabTransitionState(), 0) === null) {
      verifiedCrossTabEpoch = null;
      scheduleEpochReconcileFallback();
      return;
    }
    if (!publishPendingAuthSyncIfReady()) {
      publishTransitionEventRef?.({ id: nextAuthSyncEventId(), type: "session-settled", tabId });
    }
  };
}

function markLocalTransitionCookieEstablished(): void {
  const state = readCrossTabTransitionState();
  if (
    localTransitionOwnEpoch !== null
    && !state.peerActive
    && state.epoch === localTransitionOwnEpoch
  ) {
    verifiedCrossTabEpoch = state.epoch;
    fencedByPeerTransition = false;
    clearPeerTransitionFallbackTimer();
    clearEpochReconcileFallbackTimer();
  }
}

function markCrossTabEpochVerified(epoch: string): void {
  const state = readCrossTabTransitionState();
  if (state.peerActive || state.epoch !== epoch) return;
  verifiedCrossTabEpoch = epoch;
  fencedByPeerTransition = false;
  clearPeerTransitionFallbackTimer();
  clearEpochReconcileFallbackTimer();
}

function publishPendingAuthSyncIfReady(): boolean {
  if (
    verifiedCrossTabEpoch === null
    || bootingSession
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
        // Peers need their own rejected-cookie binding before opening guest sockets.
        ...(!rejectedCookieBinding() ? { epoch: verifiedCrossTabEpoch } : {}),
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
    epoch: verifiedCrossTabEpoch,
  });
  return true;
}

function noteExternalAuthNavigation(): () => void {
  const tabId = activeTabId;
  const state = readCrossTabTransitionState();
  saveReturnTabId(tabId);
  if (state.epoch !== null) {
    const epoch = advanceLocalLease(state, Date.now() + AUTH_TRANSITION_LEASE_MS);
    if (epoch !== null && localAuthTransitions === 0) {
      localTransitionOwnEpoch = epoch;
    }
  }
  publishTransitionEventRef?.({ id: nextAuthSyncEventId(), type: "session-changing", tabId });
  let released = false;
  return () => {
    if (released || tabId !== activeTabId) return;
    released = true;
    saveReturnTabId(null);
    if (localAuthTransitions > 0) return;
    localTransitionOwnEpoch = null;
    if (advanceLocalLease(readCrossTabTransitionState(), 0) === null) {
      verifiedCrossTabEpoch = null;
      scheduleEpochReconcileFallback();
      return;
    }
    publishTransitionEventRef?.({ id: nextAuthSyncEventId(), type: "session-settled", tabId });
  };
}

function fenceForPeerTransition(): void {
  sessionRead += 1;
  navigationBinding = null;
  boundSession = null;
  pendingEstablishedBinding = null;
  pendingSignOutBinding = null;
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
function plantBrowserSessionCookies(applicable: readonly { name: string; value: string }[]): boolean {
  if (typeof document === "undefined" || applicable.length === 0) return false;
  const secure = typeof location !== "undefined" && location.protocol === "https:";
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
  return true;
}

function ensureBrowserSessionCookies(
  applicable: readonly { name: string; value: string }[],
  needsPlant: boolean,
): void {
  if (!applicable.length || (needsPlant && !plantBrowserSessionCookies(applicable))) {
    throw new ApiRequestError(
      "This browser already holds a protected session cookie that cannot be replaced by the active token. Sign out of the browser session first.",
      409,
      undefined,
      "cookie_fence",
    );
  }
  lastPlantedSessionToken = applicable[0]!.value;
}

function beginAdoptedTokenCookieCheck(token: string | null): (() => void) | null {
  if (!token || isCrossTabCookieFenced()) return null;
  const pairs = SESSION_COOKIE_NAMES.map((name) => ({ name, value: token }));
  const applicable = resolveApplicableSessionCookies(pairs);
  if (applicable.length === 0 || browserSessionCookiesAlreadyMatch(applicable)) return null;
  return beginLocalAuthTransition();
}

function shouldOmitBrowserCredentials(): boolean {
  return apiClient.isCookieHandshakeBlocked()
    || apiClient.isCookieIdentityUnavailable()
    || apiClient.isChangingSession()
    || apiClient.isCookieIdentityUnresolved()
    || isCrossTabCookieFenced();
}

// A lease makes a pending change visible synchronously. Web Locks also
// exclude a competing writer while the browser selects cookies and processes
// Set-Cookie. Writers fail fast against another writer, wait out in-flight
// shared requests, and never queue an old request behind a replacement session.
async function withCookieDispatchLock(
  mode: LockMode,
  dispatch: () => Promise<Response>,
  signal?: AbortSignal | null,
): Promise<Response> {
  if (mode === "shared") {
    let entered = false;
    try {
      return await navigator.locks.request(COOKIE_DISPATCH_LOCK, { mode: "shared", ifAvailable: true }, (lock) => {
        entered = true;
        if (!lock) throw peerTransitionError();
        return dispatch();
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      if (!entered) throw cookieFenceError();
      throw error;
    }
  }
  let enteredWriter = false;
  try {
    return await navigator.locks.request(COOKIE_WRITER_LOCK, { mode: "exclusive", ifAvailable: true }, (writer) => {
      enteredWriter = true;
      if (!writer) throw peerTransitionError();
      let enteredDispatch = false;
      const options: LockOptions = signal ? { mode: "exclusive", signal } : { mode: "exclusive" };
      return navigator.locks.request(COOKIE_DISPATCH_LOCK, options, (lock) => {
        enteredDispatch = true;
        if (!lock) throw peerTransitionError();
        return dispatch();
      }).catch((error) => {
        if (signal?.aborted) throw error;
        if (!enteredDispatch) throw cookieFenceError();
        throw error;
      });
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    if (!enteredWriter) throw cookieFenceError();
    throw error;
  }
}

function cookieDispatchGuard(expectedEpoch: string | null, signal?: AbortSignal | null): () => void {
  const credential = apiClient.getCredentialGeneration();
  return () => {
    signal?.throwIfAborted();
    if (credential !== apiClient.getCredentialGeneration()) throw cookieFenceError();
    checkTransitionState(readCrossTabTransitionState(), expectedEpoch);
  };
}

function promotePendingEstablishedBinding(persistDisplayCache: boolean): void {
  if (!pendingEstablishedBinding) return;
  const confirmed = apiClient.getConfirmedDisplayUser();
  const currentState = readCrossTabTransitionState();
  if (
    confirmed?.id
    && !apiClient.isChangingSession()
    && !currentState.peerActive
    && currentState.epoch === pendingEstablishedBinding.epoch
  ) {
    boundSession = { binding: pendingEstablishedBinding.binding, id: confirmed.id };
    pendingEstablishedBinding = null;
    pendingSignOutBinding = null;
    if (persistDisplayCache) {
      try {
        rememberBrowserSessionUser(localStorage, boundSession.binding, confirmed);
      } catch { /* Intentional ignore: browser display storage may be unavailable. */ }
    }
  } else if (!apiClient.isChangingSession()) {
    pendingEstablishedBinding = null;
  }
}

function currentAccountBinding(): string | null {
  const activeUserId = apiClient.getCurrentUser()?.id;
  if (!boundSession?.id || (activeUserId && boundSession.id !== activeUserId)) return null;
  return boundSession.binding;
}

function rejectedCookieBinding(): string | null {
  return boundSession?.id === null ? boundSession.binding : null;
}

function documentSessionBinding(): string | null {
  if (typeof document === "undefined") return null;
  return document.querySelector<HTMLMetaElement>(`meta[name="${SESSION_BINDING_META}"]`)?.content ?? null;
}

function loginSessionBinding(epoch: string | null): string {
  // A queued login can follow another login before its user is confirmed.
  if (pendingEstablishedBinding?.epoch === epoch) return pendingEstablishedBinding.binding;
  return currentAccountBinding() ?? rejectedCookieBinding() ?? navigationBinding ?? NO_SESSION_COOKIE;
}

function getSocketSessionBinding(): string | null {
  promotePendingEstablishedBinding(false);
  if (shouldOmitBrowserCredentials()) return null;
  if (apiClient.isSignedIn()) return currentAccountBinding();
  const rejected = rejectedCookieBinding();
  return rejected ? GUEST_SOCKET_BINDING_PREFIX + rejected : NO_SESSION_COOKIE;
}

function handleSocketHandshakeFailed(): void {
  if (
    apiClient.isChangingSession()
    || apiClient.isCookieIdentityUnresolved()
    || isCrossTabCookieFenced()
  ) return;
  void refreshExternalAccountSession()
    .catch(logFailure("web-session", "Could not verify the session after a socket handshake failed"));
}

function handleSocketIdentityMismatch(): void {
  boundSession = null;
  pendingEstablishedBinding = null;
  pendingSignOutBinding = null;
  sessionRead += 1;
  apiClient.invalidatePendingSessionCheck();
  if (!apiClient.isChangingSession()) {
    lastPlantedSessionToken = null;
    apiClient.retireAdoptedCookieToken(true);
    apiClient.waitForCookieIdentity();
    startPeerCookieReconcile();
  } else {
    deferPeerSyncRefresh({
      id: nextAuthSyncEventId(),
      type: "session-settled",
      tabId: "worker-cookie-fence",
    });
  }
}

async function resolveExpectedSessionBinding(
  applicableSessionCookies: readonly { name: string; value: string }[],
  signOutRoute: boolean,
  authRoute: boolean,
): Promise<string | null> {
  promotePendingEstablishedBinding(false);
  if (applicableSessionCookies.length > 0) {
    const binding = await hashSessionCookiePairs(applicableSessionCookies);
    return isValidSessionBinding(binding) ? binding : null;
  }
  if (apiClient.getSessionToken() !== null) return null;
  if (signOutRoute) {
    return currentAccountBinding() ?? pendingSignOutBinding;
  }
  if (apiClient.isSignedIn()) return currentAccountBinding();
  return authRoute ? null : NO_SESSION_COOKIE;
}

async function handleWorkerCookieFenceResponse(
  response: Pick<Response, "status" | "clone" | "text">,
  signal?: AbortSignal | null,
): Promise<void> {
  if (response.status !== 409 || signal?.aborted) return;
  try {
    const text = typeof response.clone === "function" ? await response.clone().text() : await response.text();
    const parsed = text ? JSON.parse(text) as { error?: unknown; code?: unknown } : null;
    if (parsed?.error !== "cookie_fence" && parsed?.code !== "cookie_fence") return;
  } catch {
    return;
  }
  boundSession = null;
  pendingEstablishedBinding = null;
  pendingSignOutBinding = null;
  sessionRead += 1;
  apiClient.invalidatePendingSessionCheck();
  if (!apiClient.isChangingSession()) {
    lastPlantedSessionToken = null;
    apiClient.retireAdoptedCookieToken(true);
    apiClient.waitForCookieIdentity();
    startPeerCookieReconcile();
  } else {
    deferPeerSyncRefresh({
      id: nextAuthSyncEventId(),
      type: "session-settled",
      tabId: "worker-cookie-fence",
    });
  }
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
    ? canonicalWebApiPath(new URL(url).pathname) : "";
  const routeKey = `${method} ${pathname}`;
  const authRoute = pathname.startsWith("/api/auth/");
  const sessionRoute = pathname === "/api/auth/get-session" && method === "GET";
  const signOutRoute = method === "POST" && pathname === "/api/auth/sign-out";
  const deleteAccountRoute = routeKey === "DELETE /api/account";
  const isSessionEstablishingRoute = SESSION_ESTABLISHING_ROUTES.has(routeKey);
  const activeSessionAuthRoute = sessionRoute
    || deleteAccountRoute
    || signOutRoute
    || (method === "POST" && pathname === "/api/auth/change-password");
  const sessionCookies = cookieHeader ? parseSessionCookiePairs(cookieHeader) : [];
  const isSessionMutation = SESSION_MUTATIONS.has(routeKey);
  const transitionStateAtStart = readCrossTabTransitionState();
  if (transitionStateAtStart.epoch === null && (isSessionMutation || sessionCookies.length > 0)) {
    throw cookieFenceError();
  }
  const peerActiveAtStart = hasActivePeerAuthTransition(transitionStateAtStart);
  const peerEpochChanged = hasUnverifiedCrossTabEpochChange(transitionStateAtStart);
  const peerFenced = peerActiveAtStart || peerEpochChanged || fencedByPeerTransition;
  if (peerActiveAtStart && !fencedByPeerTransition && !apiClient.isChangingSession()) {
    fenceForPeerTransition();
  } else if (peerEpochChanged && !peerActiveAtStart && !apiClient.isChangingSession() && !sessionRoute) {
    apiClient.syncSocket();
    scheduleEpochReconcileFallback();
  }
  if ((peerActiveAtStart && sessionRoute) || (peerFenced && isSessionMutation)) throw peerTransitionError();
  if (deleteAccountRoute && (
    !apiClient.consumeAccountDeletionAuthorization(init)
    || (apiClient.getSessionToken() !== null && sessionCookies.length === 0)
  )) {
    throw new ApiRequestError("Cannot delete the account outside its confirmed session.", 409, undefined, "cookie_fence");
  }
  const signal = sessionRoute ? signalWithTimeout(init.signal ?? undefined, SESSION_READ_TIMEOUT_MS) : init.signal;
  if (signOutRoute && !apiClient.canSendCookieSignOut(init, sessionCookies.length > 0)) {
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
  const rawOmitCredentials = (!sessionRoute && staleSessionCookie) || (!authRoute && !deleteAccountRoute && shouldOmitBrowserCredentials());
  const allowCookiePlant = sessionCookies.length > 0
    && !staleSessionCookie
    && !signal?.aborted
    && !peerFenced
    && (activeSessionAuthRoute || (!rawOmitCredentials && !apiClient.isChangingSession()));
  const applicableSessionCookies = allowCookiePlant ? resolveApplicableSessionCookies(sessionCookies) : [];
  const hasAuthorization = headers.has("authorization");
  const isNewSessionRoute = isSessionEstablishingRoute && routeKey !== "POST /api/auth/change-password";
  const requiresBinding = !rawOmitCredentials && !hasAuthorization && requiresExpectedSessionBinding(method, pathname);
  const shouldAttachBinding = !rawOmitCredentials && !hasAuthorization && !sessionRoute && pathname.startsWith("/api/");
  const expectedBinding = !shouldAttachBinding ? null
    : isNewSessionRoute ? loginSessionBinding(transitionStateAtStart.epoch)
    : await resolveExpectedSessionBinding(applicableSessionCookies, signOutRoute, authRoute);
  if (requiresBinding && !isValidSessionBinding(expectedBinding)) {
    throw new ApiRequestError(
      "Cannot verify the active browser session binding. Refresh and try again.",
      409,
      undefined,
      "cookie_fence",
    );
  }
  const omitCredentials = rawOmitCredentials
    || (expectedBinding === NO_SESSION_COOKIE && rejectedCookieBinding() !== null)
    || (shouldAttachBinding && !expectedBinding);
  const willChangeSharedCookie = !omitCredentials
    && applicableSessionCookies.length > 0
    && !browserSessionCookiesAlreadyMatch(applicableSessionCookies);
  const credentials = omitCredentials ? "omit" : "include";
  if (!omitCredentials && expectedBinding) {
    headers.set(EXPECTED_SESSION_BINDING_HEADER, expectedBinding);
  } else {
    headers.delete(EXPECTED_SESSION_BINDING_HEADER);
  }
  const hadOuterTransition = localAuthTransitions > 0;
  const release = !omitCredentials && !signal?.aborted && (isSessionMutation || willChangeSharedCookie)
    ? beginLocalAuthTransition(transitionStateAtStart.epoch)
    : null;
  if (isValidSessionBinding(expectedBinding) && signOutRoute && applicableSessionCookies.length === 0) {
    pendingSignOutBinding = expectedBinding;
  }
  if (isSessionMutation) sessionRead += 1;
  const request = sessionRoute ? ++sessionRead : sessionRead;
  const expectedSessionEpoch = release ? localTransitionOwnEpoch : transitionStateAtStart.epoch;
  const sessionEpochStable = () => {
    const current = readCrossTabTransitionState();
    return !peerActiveAtStart && !hasActivePeerAuthTransition(current) && current.epoch === expectedSessionEpoch;
  };
  let deferredTransitionRelease = false;
  let response: Response;
  try {
    const options: RequestInit = { ...init, headers, signal, credentials, ...(read ? { cache: "no-store" } : {}) };
    const protectedRequest = release || (!omitCredentials && (
      allowCookiePlant || (method !== "GET" && method !== "HEAD") || isAccountScopedApiPath(pathname)
    ));
    if (protectedRequest) {
      const check = cookieDispatchGuard(expectedSessionEpoch, signal);
      response = await withCookieDispatchLock(release ? "exclusive" : "shared", () => {
        check();
        if (allowCookiePlant) {
          ensureBrowserSessionCookies(applicableSessionCookies, willChangeSharedCookie);
          check();
        }
        return fetch(url, options);
      }, signal);
    } else {
      response = await fetch(url, options);
    }
    if (isSessionMutation && response.ok) navigationBinding = null;
    if (isSessionEstablishingRoute && response.ok && !signal?.aborted && sessionEpochStable()) {
      const establishedBinding = response.headers.get(SESSION_BINDING_HEADER);
      if (isValidSessionBinding(establishedBinding)) {
        if (routeKey === "POST /api/auth/change-password") {
          const currentUser = apiClient.getCurrentUser();
          if (currentUser?.id) {
            boundSession = { binding: establishedBinding, id: currentUser.id };
            pendingEstablishedBinding = null;
            pendingSignOutBinding = null;
            try {
              rememberBrowserSessionUser(localStorage, establishedBinding, currentUser);
            } catch {
              // Intentional ignore: an unavailable display cache must not affect authentication.
            }
          } else {
            pendingEstablishedBinding = { binding: establishedBinding, epoch: expectedSessionEpoch };
          }
        } else {
          // Record the binding immediately without blocking streaming response bodies;
          // subscribeCurrentUser / resolveExpectedSessionBinding promote it once confirmed.
          pendingEstablishedBinding = { binding: establishedBinding, epoch: expectedSessionEpoch };
          pendingSignOutBinding = null;
        }
      } else if (routeKey !== "POST /api/auth/change-password") {
        boundSession = null;
        pendingEstablishedBinding = null;
        pendingSignOutBinding = null;
      }
    }
    if (
      release
      && !hadOuterTransition
      && !apiClient.isChangingSession()
      && (isSessionMutation || sessionRoute)
      && typeof response.clone === "function"
    ) {
      void response.clone().text().then(release, release);
      deferredTransitionRelease = true;
    }
  } finally {
    if (!deferredTransitionRelease) release?.();
  }
  if (!omitCredentials && expectedBinding && response.status === 409) {
    await handleWorkerCookieFenceResponse(response, signal);
  }
  if (signOutRoute && response.ok) {
    boundSession = null;
    pendingEstablishedBinding = null;
    pendingSignOutBinding = null;
  }
  const binding = response.headers.get(SESSION_BINDING_HEADER);
  if (sessionRoute && response.url === url && request === sessionRead && !signal?.aborted && sessionEpochStable()) {
    try {
      if (response.status === 401 || (binding && response.ok)) {
        const result = response.status === 401 ? null : await response.clone().json() as { user?: AuthUser } | null;
        if (request === sessionRead && !signal?.aborted && sessionEpochStable()) {
          const user = result?.user ?? null;
          navigationBinding = null;
          boundSession = isValidSessionBinding(binding) ? { binding, id: user?.id ?? null } : null;
          pendingEstablishedBinding = null;
          if (boundSession || response.status === 401) pendingSignOutBinding = null;
          if (pendingPeerRefresh?.event.type === "session-settled" && pendingPeerRefresh.event.tabId === "worker-cookie-fence") {
            clearPendingPeerRefresh();
          }
          rememberBrowserSessionUser(localStorage, binding ?? NO_SESSION_COOKIE, user);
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
async function browserXhrUpload(request: CloudApiUploadRequest): Promise<Response> {
  if (request.signal?.aborted) {
    throw request.signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
  }
  const cookieHeader = request.headers.get("Cookie");
  const sessionCookies = cookieHeader ? parseSessionCookiePairs(cookieHeader) : [];
  const initialState = readCrossTabTransitionState();
  if (initialState.epoch === null) throw cookieFenceError();
  if (shouldOmitBrowserCredentials() || isStaleSessionCookieHeader(sessionCookies)) {
    throw new ApiRequestError("Your session is updating. Try uploading again in a moment.", 401);
  }
  const applicableSessionCookies = resolveApplicableSessionCookies(sessionCookies);
  const willChangeSharedCookie = applicableSessionCookies.length > 0
    && !browserSessionCookiesAlreadyMatch(applicableSessionCookies);
  const uploadHeaders = new Headers(request.headers);
  const expectedBinding = !uploadHeaders.has("authorization")
    ? await resolveExpectedSessionBinding(applicableSessionCookies, false, false)
    : null;
  if (!uploadHeaders.has("authorization") && !isValidSessionBinding(expectedBinding)) {
    throw new ApiRequestError(
      "Cannot verify the active browser session binding. Refresh and try again.",
      409,
      undefined,
      "cookie_fence",
    );
  }
  if (expectedBinding) uploadHeaders.set(EXPECTED_SESSION_BINDING_HEADER, expectedBinding);
  else uploadHeaders.delete(EXPECTED_SESSION_BINDING_HEADER);
  const uploadRequest = expectedBinding ? { ...request, headers: uploadHeaders } : request;
  const release = willChangeSharedCookie ? beginLocalAuthTransition(initialState.epoch) : null;
  let response: Response;
  try {
    const check = cookieDispatchGuard(release ? localTransitionOwnEpoch : initialState.epoch, request.signal);
    response = await withCookieDispatchLock(release ? "exclusive" : "shared", () => {
      check();
      if (sessionCookies.length) ensureBrowserSessionCookies(applicableSessionCookies, willChangeSharedCookie);
      return sendBrowserUpload(uploadRequest, check);
    }, request.signal);
  } finally {
    release?.();
  }
  if (expectedBinding && response.status === 409) {
    await handleWorkerCookieFenceResponse(response, request.signal);
  }
  return response;
}

function sendBrowserUpload(request: CloudApiUploadRequest, check: () => void): Promise<Response> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    const settle = () => request.signal?.removeEventListener("abort", abort);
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
      check();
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
    boundSession = null;
    pendingEstablishedBinding = null;
    pendingSignOutBinding = null;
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
  const peerActive = hasActivePeerAuthTransition(state);
  if (event.epoch !== undefined && event.epoch !== state.epoch) {
    if (event.type === "signed-out" && !peerActive && !apiClient.isChangingSession()) startPeerCookieReconcile();
    return;
  }
  if (peerActive) {
    fenceForPeerTransition();
    return;
  }
  fencedByPeerTransition = false;
  clearPeerTransitionFallbackTimer();
  clearEpochReconcileFallbackTimer();

  if (event.type === "signed-out") {
    navigationBinding = null;
    const changing = apiClient.isChangingSession();
    const canTrustSignedOut = !changing
      && event.epoch !== undefined
      && event.epoch === state.epoch;
    sessionRead += 1;
    if (!changing) {
      cancelActiveBootCheck();
      clearPendingPeerRefresh();
    }
    boundSession = null;
    pendingEstablishedBinding = null;
    pendingSignOutBinding = null;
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
    } else {
      startPeerCookieReconcile();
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
    boundSession = null;
    pendingEstablishedBinding = null;
    pendingSignOutBinding = null;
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
  const binding = documentSessionBinding();
  navigationBinding = isValidSessionBinding(binding) ? binding : null;
  boundSession = null;
  pendingEstablishedBinding = null;
  pendingSignOutBinding = null;
  reclaimedExternalLease = false;
  cancelActiveBootCheck();
  clearPendingPeerRefresh();
  clearLocalTransitionRenewTimer();
  clearPeerTransitionFallbackTimer();
  clearEpochReconcileFallbackTimer();
  bootingSession = false;
  lastKnownAuthKey = null;
  expectedExternalAuthKey = null;
  lastPlantedSessionToken = null;
  const returnedTabId = takeReturnTabId();
  if (returnedTabId) {
    activeTabId = returnedTabId;
    localSequence = 0;
    try {
      const raw = localStorage.getItem(AUTH_TRANSITION_TAB_PREFIX + returnedTabId);
      if (raw) {
        const parsed = JSON.parse(raw) as { seq?: unknown; expiresAt?: unknown };
        if (typeof parsed.seq === "number" && Number.isSafeInteger(parsed.seq)) localSequence = parsed.seq;
        if (typeof parsed.expiresAt === "number" && Number.isFinite(parsed.expiresAt) && parsed.expiresAt > Date.now()) {
          reclaimedExternalLease = true;
        }
      }
    } catch {
      /* Intentional ignore: browser storage may be blocked. */
    }
  } else {
    activeTabId = `tab-${nextAuthSyncEventId()}`;
    localSequence = 0;
  }
  const initialState = readCrossTabTransitionState();
  verifiedCrossTabEpoch = initialState.peerActive ? null : initialState.epoch;
  localTransitionOwnEpoch = null;
  localAuthTransitions = 0;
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
    beginSessionTransition: beginLocalAuthTransition,
    beginAdoptedTokenCheck: beginAdoptedTokenCookieCheck,
    noteExternalNavigation: noteExternalAuthNavigation,
    getSocketSessionBinding,
    onSocketHandshakeFailed: handleSocketHandshakeFailed,
    onSocketIdentityMismatch: handleSocketIdentityMismatch,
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
    if (
      event.key === null
      || event.key === AUTH_TRANSITION_STORAGE_KEY
      || event.key.startsWith(AUTH_TRANSITION_TAB_PREFIX)
    ) {
      if (event.key === null) {
        verifiedCrossTabEpoch = null;
        if (localAuthTransitions > 0) persistLocalLease(localSequence, Date.now() + AUTH_TRANSITION_LEASE_MS);
      }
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

  const stopUserSubscription = apiClient.subscribeCurrentUser(() => {
    if (!apiClient.getSessionToken()) lastPlantedSessionToken = null;
    const user = apiClient.getCurrentUser();
    const confirmed = apiClient.getConfirmedDisplayUser();
    const changing = apiClient.isChangingSession();

    promotePendingEstablishedBinding(true);

    if (boundSession?.id) {
      const matchingUser = user?.id === boundSession.id ? user : null;
      if (!matchingUser || confirmed) {
        try {
          rememberBrowserSessionUser(localStorage, boundSession.binding, matchingUser);
        } catch { /* Intentional ignore: browser display storage may be unavailable. */ }
        if (!matchingUser) boundSession = null;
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
        rememberBrowserSessionUser(localStorage, rejectedCookieBinding() ?? NO_SESSION_COOKIE, null);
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

    publishPendingAuthSyncIfReady();
  });

  const dispose = () => {
    cancelActiveBootCheck();
    clearPendingPeerRefresh();
    clearLocalTransitionRenewTimer();
    clearPeerTransitionFallbackTimer();
    clearEpochReconcileFallbackTimer();
    localAuthTransitions = 0;
    localTransitionOwnEpoch = null;
    fencedByPeerTransition = false;
    verifiedCrossTabEpoch = null;
    publishAuthSyncEventRef = null;
    publishTransitionEventRef = null;
    apiClient.setBrowserCookieFence(null);
    stopUserSubscription();
    if (hasWindowStorage) {
      window.removeEventListener("storage", onStorage);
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
  if (initialState.peerActive) fenceForPeerTransition();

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
      () => (shouldOmitBrowserCredentials() || rejectedCookieBinding() !== null ? "omit" : "include"),
      () => apiClient.getRequestAuthScope(),
    ),
    { streaming: true },
  );
  return dispose;
}

export async function restoreBrowserCloudSession(
  { budgetMs = DEFAULT_SESSION_BOOT_BUDGET_MS, firstVisit = false, providerReturn = false }: {
    budgetMs?: number;
    firstVisit?: boolean;
    providerReturn?: boolean;
  } = {},
): Promise<void> {
  bootingSession = true;
  let previousStored: { binding: string; user: PersistedAuthUser } | null = null;
  try {
    previousStored = readStoredBrowserSessionRecord(localStorage);
  } catch { /* Intentional ignore: browser storage may be blocked. */ }
  let releasedReclaimedLease = false;
  const releaseReclaimedLease = (notifySettled: boolean): void => {
    if (!reclaimedExternalLease || releasedReclaimedLease) return;
    releasedReclaimedLease = true;
    reclaimedExternalLease = false;
    if (localAuthTransitions > 0) return;
    const nextEpoch = advanceLocalLease(readCrossTabTransitionState(), 0);
    if (nextEpoch !== null) verifiedCrossTabEpoch = nextEpoch;
    if (notifySettled) {
      publishTransitionEventRef?.({ id: nextAuthSyncEventId(), type: "session-settled", tabId: activeTabId });
    }
  };
  try {
    const binding = documentSessionBinding();
    // The Worker saw no session cookie on this navigation. Draw the starter
    // workspace while checking, but keep account-scoped data pending until
    // the check settles. Another tab may have signed in since navigation.
    const background = firstVisit && !providerReturn && binding === NO_SESSION_COOKIE && !apiClient.isSignedIn()
      && !apiClient.isChangingSession() && !expectedExternalAuthKey;
    apiClient.waitForCookieIdentity();
    let cachedUser = null;
    if (!providerReturn) {
      try { cachedUser = readBrowserSessionUser(localStorage, binding); } catch { /* Intentional ignore: browser storage may be blocked. */ }
    }
    if (cachedUser) {
      lastKnownAuthKey = browserAuthKey(cachedUser);
      apiClient.restoreCachedUser(cachedUser, false);
      void finishBootCheckWhenSettled(apiClient.getSession(), budgetMs)
        .catch(logFailure("web-session", "Could not verify the restored session"));
      return;
    }
    const checked = finishBootCheckWhenSettled(apiClient.getSession(), budgetMs);
    if (background) {
      lastKnownAuthKey = previousStored ? browserAuthKey(previousStored.user) : "signed-out";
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
    const previousAuthKey = previousStored ? browserAuthKey(previousStored.user) : null;
    if (confirmed) {
      const confirmedKey = browserAuthKey(confirmed);
      const changedFromStored = previousStored !== null
        && (boundSession?.binding !== previousStored.binding || confirmedKey !== previousAuthKey);
      lastKnownAuthKey = confirmedKey;
      if (expectedExternalAuthKey === confirmedKey) expectedExternalAuthKey = null;
      if ((providerReturn || changedFromStored) && !isCrossTabCookieFenced()) {
        if (reclaimedExternalLease) {
          releaseReclaimedLease(false);
        } else {
          const nextEpoch = advanceLocalLease(readCrossTabTransitionState(), 0);
          if (nextEpoch !== null) verifiedCrossTabEpoch = nextEpoch;
        }
        publishAuthSyncEventRef?.({
          id: nextAuthSyncEventId(),
          type: "signed-in",
          userId: confirmed.id,
          authKey: confirmedKey,
          ...(verifiedCrossTabEpoch !== null ? { epoch: verifiedCrossTabEpoch } : {}),
        });
      }
    } else if (!expectedExternalAuthKey) {
      lastKnownAuthKey = "signed-out";
      const confirmedSignedOut = !apiClient.isSignedIn()
        && !apiClient.isDisplayScopePending()
        && !apiClient.isCookieIdentityUnavailable()
        && !apiClient.isCookieIdentityUnresolved()
        && !isCrossTabCookieFenced();
      if (previousStored !== null && confirmedSignedOut) {
        if (reclaimedExternalLease) {
          releaseReclaimedLease(false);
        } else {
          const nextEpoch = advanceLocalLease(readCrossTabTransitionState(), 0);
          if (nextEpoch !== null) verifiedCrossTabEpoch = nextEpoch;
        }
        publishAuthSyncEventRef?.({
          id: nextAuthSyncEventId(),
          type: "signed-out",
          outcome: apiClient.getSessionOutcome() ?? "ended",
          ...(verifiedCrossTabEpoch !== null && !rejectedCookieBinding() ? { epoch: verifiedCrossTabEpoch } : {}),
        });
      }
    }
  } finally {
    releaseReclaimedLease(true);
    bootingSession = false;
  }
}
