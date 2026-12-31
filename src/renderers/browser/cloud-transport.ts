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
const MAX_SEEN_SYNC_EVENTS = 32;

type BrowserAuthSyncEvent =
  | { id: string; type: "signed-out"; outcome?: SessionOutcome }
  | { id: string; type: "signed-in"; userId: string; authKey: string };

type PeerSignedInEvent = Extract<BrowserAuthSyncEvent, { type: "signed-in" }>;

let boundAccount: { binding: string; id: string } | null = null;
let sessionRead = 0;
let bootCheckSeq = 0;
let activeBootCheck: { seq: number; settled: Promise<void>; cancel: () => void } | null = null;
let pendingPeerRefresh: { event: BrowserAuthSyncEvent; resolve: () => void } | null = null;
let bootingSession = false;
let lastKnownAuthKey: string | null = null;
let expectedExternalAuthKey: string | null = null;
let lastPlantedSessionToken: string | null = null;
let authSyncEventSeq = 0;
let stopAuthSync: (() => void) | null = null;
const seenSyncEventIds: string[] = [];

const SESSION_MUTATIONS = new Set([
  "POST /api/auth/sign-in/email",
  "POST /api/auth/sign-up/email",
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
  if (record.type === "signed-out") return { id: record.id, type: "signed-out", outcome: parseSessionOutcome(record.outcome) };
  if (
    record.type === "signed-in"
    && typeof record.userId === "string"
    && record.userId.length > 0
    && typeof record.authKey === "string"
    && record.authKey.length > 0
  ) {
    return { id: record.id, type: "signed-in", userId: record.userId, authKey: record.authKey };
  }
  return null;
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

function isStaleSessionCookieHeader(pairs: readonly { name: string; value: string }[]): boolean {
  if (pairs.length === 0 || !apiClient.isCookieSessionMode()) return false;
  const activeToken = apiClient.getSessionToken();
  return !activeToken || pairs.some((pair) => pair.value !== activeToken);
}

function plantBrowserSessionCookies(pairs: readonly { name: string; value: string }[]): void {
  if (typeof document === "undefined") return;
  const secure = typeof location !== "undefined" && location.protocol === "https:";
  for (const { name, value } of pairs) {
    const useSecure = secure || name.startsWith("__Secure-");
    document.cookie = `${name}=${value}; Path=/; SameSite=Lax${useSecure ? "; Secure" : ""}`;
    lastPlantedSessionToken = value;
  }
}

function shouldOmitBrowserCredentials(): boolean {
  return apiClient.isCookieHandshakeBlocked()
    || apiClient.isCookieIdentityUnavailable()
    || apiClient.isChangingSession()
    || apiClient.isCookieIdentityUnresolved();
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
  const authRoute = pathname.startsWith("/api/auth/");
  const sessionRoute = pathname === "/api/auth/get-session" && method === "GET";
  const activeSessionAuthRoute = sessionRoute
    || (method === "POST" && (pathname === "/api/auth/sign-out" || pathname === "/api/auth/change-password"));
  if (SESSION_MUTATIONS.has(`${method} ${pathname}`)) sessionRead += 1;
  const request = sessionRoute ? ++sessionRead : sessionRead;
  const signal = sessionRoute ? signalWithTimeout(init.signal ?? undefined, SESSION_READ_TIMEOUT_MS) : init.signal;
  const sessionCookies = cookieHeader ? parseSessionCookiePairs(cookieHeader) : [];
  const staleSessionCookie = isStaleSessionCookieHeader(sessionCookies);
  const omitCredentials = staleSessionCookie || (!authRoute && shouldOmitBrowserCredentials());
  const allowCookiePlant = sessionCookies.length > 0
    && !staleSessionCookie
    && !signal?.aborted
    && (activeSessionAuthRoute || (!omitCredentials && !apiClient.isChangingSession()));
  if (allowCookiePlant) plantBrowserSessionCookies(sessionCookies);
  const credentials = omitCredentials ? "omit" : "include";
  const response = await fetch(url, { ...init, headers, signal, credentials, ...(read ? { cache: "no-store" as const } : {}) });
  const binding = response.headers.get(SESSION_BINDING_HEADER);
  if (sessionRoute && response.url === url && request === sessionRead && !signal?.aborted) {
    try {
      if (response.status === 401) {
        boundAccount = null;
        rememberBrowserSessionUser(localStorage, NO_SESSION_COOKIE, null);
      } else if (binding && response.ok) {
        const result = await response.clone().json() as { user?: AuthUser } | null;
        if (request === sessionRead && !signal?.aborted) {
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
  if (sessionCookies.length > 0) plantBrowserSessionCookies(sessionCookies);
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", request.url);
    xhr.withCredentials = true;
    request.headers.forEach((value, name) => {
      const lower = name.toLowerCase();
      if (lower === "cookie" || lower === "origin") return;
      xhr.setRequestHeader(name, value);
    });
    const abort = () => xhr.abort();
    request.signal?.addEventListener("abort", abort, { once: true });
    const settle = () => request.signal?.removeEventListener("abort", abort);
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
  });
}

function clearPendingPeerRefresh(): void {
  const deferred = pendingPeerRefresh;
  pendingPeerRefresh = null;
  deferred?.resolve();
}

function startPeerSignedInRefresh(event: PeerSignedInEvent): void {
  expectedExternalAuthKey = event.authKey;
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
  const refresh = refreshExternalAccountSession();
  void finishBootCheckWhenSettled(refresh, DEFAULT_SESSION_BOOT_BUDGET_MS)
    .catch(logFailure("web-session", "Could not verify the cookie state after cross-tab sign-out"));
}

function deferPeerSyncRefresh(event: BrowserAuthSyncEvent): void {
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

function handleBrowserAuthSyncEvent(event: BrowserAuthSyncEvent): void {
  if (!rememberSeenSyncEvent(event.id)) return;

  if (event.type === "signed-out") {
    const changing = apiClient.isChangingSession();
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
    applyExternalAccountSession(null, null, event.outcome, changing ? { pendingCookieIdentity: true } : undefined);
    if (changing) {
      if (!apiClient.isDisplayScopePending() && !apiClient.isSignedIn()) {
        apiClient.waitForCookieIdentity();
      }
      deferPeerSyncRefresh(event);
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
  bootingSession = false;
  lastKnownAuthKey = null;
  expectedExternalAuthKey = null;
  lastPlantedSessionToken = null;
  seenSyncEventIds.length = 0;

  apiClient.setCookieSessionMode(true);

  let channel: BroadcastChannel | null = null;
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
  }

  const onStorage = (event: StorageEvent) => {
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

  const stopUserSubscription = apiClient.subscribeCurrentUser(() => {
    if (!apiClient.getSessionToken()) lastPlantedSessionToken = null;
    const user = apiClient.getCurrentUser();
    const confirmed = apiClient.getConfirmedDisplayUser();
    const changing = apiClient.isChangingSession();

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
      if (confirmed) {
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

    if (
      bootingSession
      || changing
      || apiClient.isDisplayScopePending()
      || apiClient.isCookieIdentityUnavailable()
      || apiClient.isCookieIdentityUnresolved()
    ) return;

    if (!apiClient.isSignedIn()) {
      const wasSignedIn = lastKnownAuthKey !== null && lastKnownAuthKey !== "signed-out";
      lastKnownAuthKey = "signed-out";
      expectedExternalAuthKey = null;
      lastPlantedSessionToken = null;
      if (wasSignedIn) {
        publishAuthSyncEvent({ id: nextAuthSyncEventId(), type: "signed-out", outcome: apiClient.getSessionOutcome() ?? undefined });
      }
      return;
    }

    if (!confirmed) return;
    // Wait until browserCredentialedFetch has planted a raw device-auth token into document.cookie.
    const token = apiClient.getSessionToken();
    if (token && token !== lastPlantedSessionToken) return;

    const nextKey = browserAuthKey(confirmed);
    if (nextKey === lastKnownAuthKey) return;
    lastKnownAuthKey = nextKey;
    if (expectedExternalAuthKey === nextKey) {
      expectedExternalAuthKey = null;
      return;
    }
    expectedExternalAuthKey = null;
    publishAuthSyncEvent({ id: nextAuthSyncEventId(), type: "signed-in", userId: confirmed.id, authKey: nextKey });
  });

  const dispose = () => {
    cancelActiveBootCheck();
    clearPendingPeerRefresh();
    stopUserSubscription();
    if (hasWindowStorage) window.removeEventListener("storage", onStorage);
    if (channel) {
      try { channel.close(); } catch { /* Intentional ignore: channel already closed. */ }
      channel = null;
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
