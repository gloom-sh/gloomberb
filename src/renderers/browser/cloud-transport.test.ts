import { afterEach, expect, test } from "bun:test";
import { browserCredentialedFetch, installBrowserFetchTransports, restoreBrowserCloudSession } from "./cloud-transport";
import { hasSavedBrowserWorkspaceState } from "./config-host";
import { BROWSER_STORAGE_KEYS } from "../../data/json-storage";
import { readBrowserSessionUser, rememberBrowserSessionUser } from "./session-cache";
import {
  EXPECTED_SESSION_BINDING_HEADER,
  EXPECTED_SESSION_BINDING_QUERY,
  hashSessionCookiePairs,
  NO_SESSION_COOKIE,
  SESSION_BINDING_HEADER,
  SESSION_COOKIE_NAMES,
} from "../../api-client/session-cookie";
import { handleRequest, type WorkerEnv } from "../cloudflare/worker";
import { apiClient, setCloudApiFetchTransport, setCloudApiUploadTransport } from "../../api-client";
import { BOUND_WEB_API_PATH } from "../../api-client/base-url";
import { ApiRequestError } from "../../api-client/errors";
import { cloudDisplayScope } from "../../api-client/plan-access";
import { registerAccountSession } from "../../account/session";
import { deleteShare, getShare } from "../../shares/api";
import { ChatController, chatController } from "../../plugins/builtin/cloud/chat/controller";
import { installTestWebSocket, verifiedUser } from "../../test-support/cloud-api";
import { MemoryPluginPersistence } from "../../test-support/plugin-persistence";
import { withDeadline } from "../../utils/async-deadline";
import { httpFetch, setHttpFetchTransport } from "../../utils/http-transport";

test("a cached Pro user can only open under the cookie that established that user", () => {
  const records = new Map<string, string>();
  const storage = memoryStorage(records);
  const firstBinding = "a".repeat(64);
  const otherBinding = "b".repeat(64);
  const user = { id: "pro-user", plan: "pro", emailVerified: true, token: "never-store-this" } as const;
  rememberBrowserSessionUser(storage, firstBinding, user);
  expect(readBrowserSessionUser(storage, firstBinding)).toEqual({ id: user.id, plan: "pro", emailVerified: true });
  expect([...records.values()].join()).not.toContain(user.token);
  expect(readBrowserSessionUser(storage, otherBinding)).toBeNull();
  expect(readBrowserSessionUser(storage, NO_SESSION_COOKIE)).toBeNull();
  expect(readBrowserSessionUser(storage, null)).toBeNull();
  apiClient.setCookieSessionMode(true);
  try {
    apiClient.waitForCookieIdentity();
    expect(cloudDisplayScope()).toBeNull();
    apiClient.restoreCachedUser(readBrowserSessionUser(storage, firstBinding), false);
    expect(cloudDisplayScope()).toBe(JSON.stringify([user.id, true, true]));
    expect(apiClient.getVerifiedSessionIdentity()).toBeNull();
  } finally {
    apiClient.restoreCachedUser(null);
    apiClient.setCookieSessionMode(false);
  }
  rememberBrowserSessionUser(storage, firstBinding, { ...user, plan: "free" });
  expect(readBrowserSessionUser(storage, firstBinding)?.plan).toBe("free");
  rememberBrowserSessionUser(storage, firstBinding, null);
  expect(readBrowserSessionUser(storage, firstBinding)).toBeNull();
});

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

test("browser cloud transport uses host cookies without forwarding forbidden headers", async () => {
  let captured: RequestInit | undefined;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    captured = init;
    return new Response("{}", { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  await browserCredentialedFetch("https://api.gloom.sh/auth/get-session", {
    headers: { Cookie: "must-not-leak", Origin: "https://api.gloom.sh", Accept: "application/json" },
  });
  const headers = new Headers(captured?.headers);
  expect(captured?.credentials).toBe("include");
  expect(headers.has("Cookie")).toBe(false);
  expect(headers.has("Origin")).toBe(false);
  expect(headers.get("Accept")).toBe("application/json");
});

test("browser cloud transport plants session cookies before dropping the Cookie header", async () => {
  const planted: string[] = [];
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { locks: new TestLockManager() }, configurable: true });
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { value: memoryStorage(), configurable: true });
  const previousDocument = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: { cookie: string } }).document = {
    get cookie() {
      return planted.join("; ");
    },
    set cookie(value: string) {
      planted.push(value);
    },
  };
  const previousLocation = (globalThis as { location?: unknown }).location;
  (globalThis as { location?: { protocol: string } }).location = { protocol: "https:" };

  globalThis.fetch = (async () => {
    return new Response("{}", { headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    await browserCredentialedFetch("https://api.gloom.sh/auth/get-session", {
      headers: {
        Cookie: "__Secure-gloomberb.session_token=signed-token.value; gloomberb.session_token=signed-token.value",
      },
    });
    expect(planted).toEqual([
      "__Secure-gloomberb.session_token=signed-token.value; Path=/; SameSite=Lax; Secure",
      "gloomberb.session_token=signed-token.value; Path=/; SameSite=Lax; Secure",
    ]);
  } finally {
    if (previousNavigator) Object.defineProperty(globalThis, "navigator", previousNavigator);
    else Reflect.deleteProperty(globalThis, "navigator");
    if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
    if (previousDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = previousDocument;
    if (previousLocation === undefined) delete (globalThis as { location?: unknown }).location;
    else (globalThis as { location?: unknown }).location = previousLocation;
  }
});

const origin = "https://web-session.test";
const sessionUrl = `${origin}/api/auth/get-session`;
const sessionBinding = "c".repeat(64);
const proUser = { ...verifiedUser, plan: "pro" } as const;

function sessionResponse(user: typeof proUser | null, status = 200): Response {
  const response = Response.json(user ? { user } : null, { status, headers: user ? { [SESSION_BINDING_HEADER]: sessionBinding } : {} });
  Object.defineProperty(response, "url", { value: sessionUrl });
  return response;
}

const transitionPrefix = "gloomberb.web.auth-transition.tab.v1.";

function memoryStorage(values = new Map<string, string>()): Storage {
  return {
    get length() { return values.size; },
    key: (index: number) => [...values.keys()][index] ?? null,
    clear: () => values.clear(),
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

function tabLeases(storage: Storage) {
  const leases: { id: string; seq: number; expiresAt: number }[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key?.startsWith(transitionPrefix)) {
      leases.push({ id: key.slice(transitionPrefix.length), ...JSON.parse(storage.getItem(key)!) });
    }
  }
  return leases;
}

class TestLockManager {
  private readonly states = new Map<string, {
    exclusive: boolean;
    shared: number;
    waiters: Array<{ exclusive: boolean; grant: () => void }>;
  }>();
  beforeGrant?: (name: string) => void;

  private state(name: string) {
    let entry = this.states.get(name);
    if (!entry) {
      entry = { exclusive: false, shared: 0, waiters: [] };
      this.states.set(name, entry);
    }
    return entry;
  }

  private canGrant(entry: { exclusive: boolean; shared: number; waiters: unknown[] }, exclusive: boolean): boolean {
    if (entry.waiters.length > 0) return false;
    return exclusive ? !entry.exclusive && entry.shared === 0 : !entry.exclusive;
  }

  private drain(entry: { exclusive: boolean; shared: number; waiters: Array<{ exclusive: boolean; grant: () => void }> }): void {
    while (entry.waiters.length > 0) {
      const next = entry.waiters[0]!;
      const available = next.exclusive ? !entry.exclusive && entry.shared === 0 : !entry.exclusive;
      if (!available) break;
      entry.waiters.shift();
      if (next.exclusive) entry.exclusive = true;
      else entry.shared++;
      next.grant();
    }
  }

  async request<T>(
    name: string,
    options: { mode?: "shared" | "exclusive"; ifAvailable?: boolean; signal?: AbortSignal },
    run: (lock: { name: string } | null) => Promise<T>,
  ): Promise<T> {
    const entry = this.state(name);
    const exclusive = (options.mode ?? "exclusive") === "exclusive";
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new DOMException("The lock request is aborted.", "AbortError");
    }
    if (!this.canGrant(entry, exclusive)) {
      if (options.ifAvailable) return run(null);
      await new Promise<void>((resolve, reject) => {
        const waiter = {
          exclusive,
          grant: () => {
            options.signal?.removeEventListener("abort", onAbort);
            resolve();
          },
        };
        const onAbort = () => {
          const index = entry.waiters.indexOf(waiter);
          if (index >= 0) entry.waiters.splice(index, 1);
          this.drain(entry);
          reject(options.signal?.reason ?? new DOMException("The lock request is aborted.", "AbortError"));
        };
        options.signal?.addEventListener("abort", onAbort, { once: true });
        entry.waiters.push(waiter);
      });
    } else if (exclusive) {
      entry.exclusive = true;
    } else {
      entry.shared++;
    }
    try {
      this.beforeGrant?.(name);
      return await run({ name });
    } finally {
      if (exclusive) entry.exclusive = false;
      else entry.shared--;
      this.drain(entry);
    }
  }
}

async function withBrowserSession(
  run: (storage: Storage, locks: TestLockManager) => Promise<void>,
  binding: string | null = sessionBinding,
): Promise<void> {
  const storage = memoryStorage();
  const globals = { navigator: { locks: new TestLockManager() }, localStorage: storage, location: { origin }, document: { querySelector: () => binding === null ? null : { content: binding } } };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true });
  const socket = globalThis.WebSocket;
  installTestWebSocket();
  apiClient.setCookieSessionMode(true);
  setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));
  try {
    await run(storage, globals.navigator.locks);
  } finally {
    apiClient.dispose();
    apiClient.setSessionToken(null);
    apiClient.setWebSocketToken(null);
    apiClient.setCookieSessionMode(false);
    setCloudApiFetchTransport(null);
    globalThis.WebSocket = socket;
    for (const name of Object.keys(globals)) {
      const descriptor = previous[name as keyof typeof globalThis];
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

test("a first visit without a cookie opens while the session check is in flight", async () => {
  await withBrowserSession(async storage => {
    rememberBrowserSessionUser(storage, sessionBinding, proUser);
    const held = Promise.withResolvers<Response>();
    let reads = 0;
    globalThis.fetch = (async () => { reads++; return held.promise; }) as typeof fetch;
    try {
      await withDeadline(restoreBrowserCloudSession({ firstVisit: true }), 500, "Guest boot waited for the network");
      expect(apiClient.getCurrentUser()).toBeNull();
      expect(cloudDisplayScope()).toBeNull();
      expect(reads).toBe(1);
    } finally {
      held.resolve(sessionResponse(proUser));
    }
    await apiClient.getSession();
    expect(apiClient.getCurrentUser()?.id).toBe(proUser.id);
    expect(reads).toBe(1);
  }, NO_SESSION_COOKIE);
});

test("a stalled guest check releases the workspace without sending account cookies", async () => {
  await withBrowserSession(async () => {
    const held = Promise.withResolvers<Response>();
    const released = Promise.withResolvers<void>();
    const stop = apiClient.subscribeCurrentUser(() => {
      if (apiClient.isCookieIdentityUnavailable()) released.resolve();
    });
    let credentials: RequestCredentials | undefined;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      if (url === sessionUrl) return held.promise;
      credentials = init.credentials;
      return Response.json({});
    }) as typeof fetch;
    try {
      await restoreBrowserCloudSession({ firstVisit: true, budgetMs: 5 });
      await withDeadline(released.promise, 500, "Guest session check never released the workspace");
      await browserCredentialedFetch(`${origin}/api/market/quote`);
      expect(credentials).toBe("omit");
    } finally {
      stop();
      held.resolve(sessionResponse(null));
      await apiClient.getSession();
    }
    expect(apiClient.isCookieIdentityUnavailable()).toBe(false);
    expect(cloudDisplayScope()).toBe(JSON.stringify([null, false, false]));
  }, NO_SESSION_COOKIE);
});

test.each([
  ["unknown cookie state", null, true],
  ["a session cookie", sessionBinding, true],
  ["a returning visitor", NO_SESSION_COOKIE, false],
] as const)("boot still waits with %s", async (_, binding, firstVisit) => {
  await withBrowserSession(async () => {
    const held = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    globalThis.fetch = (async () => { started.resolve(); return held.promise; }) as typeof fetch;
    const boot = restoreBrowserCloudSession({ firstVisit });
    await started.promise;
    held.resolve(sessionResponse(proUser));
    await boot;
    expect(apiClient.getCurrentUser()?.id).toBe(proUser.id);
  }, binding);
});

test("a pending guest session check omits cookies on non-auth requests and defers the market socket", async () => {
  await withBrowserSession(async () => {
    const held = Promise.withResolvers<Response>();
    let nonAuthCredentials: RequestCredentials | undefined;
    let sessionCredentials: RequestCredentials | undefined;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      if (url === sessionUrl) {
        sessionCredentials = init.credentials;
        return held.promise;
      }
      nonAuthCredentials = init.credentials;
      return Response.json({});
    }) as typeof fetch;
    const sockets = installTestWebSocket();
    let unsubscribeQuotes: (() => void) | undefined;
    try {
      await withDeadline(restoreBrowserCloudSession({ firstVisit: true }), 500, "Guest boot waited for the network");
      unsubscribeQuotes = apiClient.subscribeQuotes([{ symbol: "NVDA", exchange: "NASDAQ" }], () => {});
      await browserCredentialedFetch(`${origin}/api/market/search?q=AAPL`);
      expect(sessionCredentials).toBe("include");
      expect(nonAuthCredentials).toBe("omit");
      expect(sockets).toHaveLength(0);
    } finally {
      held.resolve(sessionResponse(null));
      await apiClient.getSession();
    }
    expect(sockets.length).toBeGreaterThan(0);
    unsubscribeQuotes?.();
  }, NO_SESSION_COOKIE);
});

test("hasSavedBrowserWorkspaceState detects shared-install plugin state even without saved config", () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
  expect(hasSavedBrowserWorkspaceState(storage)).toBe(false);
  values.set(BROWSER_STORAGE_KEYS.pluginState, JSON.stringify({ "core.sync": { account: { value: { id: null } } } }));
  expect(hasSavedBrowserWorkspaceState(storage)).toBe(true);
});

test("cross-tab sign-in during a pending guest boot does not release panes on the invalidated check", async () => {
  FakeBroadcastChannel.peers.clear();
  const previousBroadcastChannel = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  Object.defineProperty(globalThis, "BroadcastChannel", { value: FakeBroadcastChannel, configurable: true });

  let disposeTransport: (() => void) | undefined;
  const peerChannel = new FakeBroadcastChannel("gloomberb.web.auth-sync.v1");
  const owner = new ChatController({ bindComposerToApiSession: true });

  try {
    await withBrowserSession(async () => {
      owner.attachPersistence(new MemoryPluginPersistence());
      registerAccountSession(owner);

      const firstStarted = Promise.withResolvers<void>();
      const secondStarted = Promise.withResolvers<void>();
      const firstResponse = Promise.withResolvers<Response>();
      const secondResponse = Promise.withResolvers<Response>();
      let sessionCalls = 0;
      globalThis.fetch = (async (url: string) => {
        if (new URL(url).pathname.endsWith("/auth/get-session")) {
          sessionCalls += 1;
          if (sessionCalls === 1) {
            firstStarted.resolve();
            return firstResponse.promise;
          }
          secondStarted.resolve();
          return secondResponse.promise;
        }
        return Response.json({});
      }) as typeof fetch;

      disposeTransport = installBrowserFetchTransports();
      setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));

      await withDeadline(restoreBrowserCloudSession({ firstVisit: true }), 500, "Guest boot waited for the network");
      await firstStarted.promise;
      expect(apiClient.isDisplayScopePending()).toBe(true);

      // Another tab signs in while the guest boot check is still in flight.
      peerChannel.postMessage({
        id: "peer-signin-during-boot",
        type: "signed-in",
        userId: proUser.id,
        authKey: `${proUser.id}:1:pro:pro:pro:`,
      });
      await secondStarted.promise;

      // The stale invalidated initial check answers first and must not flip cookie identity to unavailable.
      firstResponse.resolve(sessionResponse(null));
      await Promise.resolve();
      await Bun.sleep(20);
      expect(apiClient.isDisplayScopePending()).toBe(true);
      expect(apiClient.isCookieIdentityUnavailable()).toBe(false);

      // Once the synced session check finishes, the account is confirmed cleanly.
      const synced = apiClient.getSession();
      secondResponse.resolve(sessionResponse(proUser));
      await synced;
      expect(apiClient.getCurrentUser()?.id).toBe(proUser.id);
      expect(apiClient.isDisplayScopePending()).toBe(false);
      expect(apiClient.isCookieIdentityUnavailable()).toBe(false);
    }, NO_SESSION_COOKIE);
  } finally {
    owner.dispose();
    registerAccountSession(chatController);
    disposeTransport?.();
    peerChannel.close();
    setHttpFetchTransport(null);
    FakeBroadcastChannel.peers.clear();
    if (previousBroadcastChannel) Object.defineProperty(globalThis, "BroadcastChannel", previousBroadcastChannel);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
  }
});

test("cross-tab sign-in after initial null guest boot marks identity pending before mounting or fetching", async () => {
  FakeBroadcastChannel.peers.clear();
  const previousBroadcastChannel = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  Object.defineProperty(globalThis, "BroadcastChannel", { value: FakeBroadcastChannel, configurable: true });

  let disposeTransport: (() => void) | undefined;
  const peerChannel = new FakeBroadcastChannel("gloomberb.web.auth-sync.v1");
  const owner = new ChatController({ bindComposerToApiSession: true });

  try {
    await withBrowserSession(async () => {
      owner.attachPersistence(new MemoryPluginPersistence());
      registerAccountSession(owner);

      const firstStarted = Promise.withResolvers<void>();
      const secondStarted = Promise.withResolvers<void>();
      const firstResponse = Promise.withResolvers<Response>();
      const secondResponse = Promise.withResolvers<Response>();
      let sessionCalls = 0;
      const nonAuthCredentials: Array<RequestCredentials | undefined> = [];
      let secondSessionCredentials: RequestCredentials | undefined;
      globalThis.fetch = (async (url: string, init: RequestInit) => {
        if (new URL(url).pathname.endsWith("/auth/get-session")) {
          sessionCalls += 1;
          if (sessionCalls === 1) {
            firstStarted.resolve();
            return firstResponse.promise;
          }
          secondSessionCredentials = init.credentials;
          secondStarted.resolve();
          return secondResponse.promise;
        }
        nonAuthCredentials.push(init.credentials);
        return Response.json({});
      }) as typeof fetch;

      const sockets = installTestWebSocket();
      let unsubscribeQuotes: (() => void) | undefined;
      try {
        disposeTransport = installBrowserFetchTransports();
        setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));

        // First visit returns immediately so restoreBrowserCloudSession finishes before the initial check settles.
        await withDeadline(restoreBrowserCloudSession({ firstVisit: true }), 500, "Guest boot waited for the network");
        await firstStarted.promise;

        // Initial check confirms no user while the page is still waiting to mount or running as a guest.
        const initialReady = Promise.withResolvers<void>();
        const stopInitial = apiClient.subscribeCurrentUser(() => {
          if (!apiClient.isDisplayScopePending()) initialReady.resolve();
        });
        try {
          firstResponse.resolve(sessionResponse(null));
          await withDeadline(initialReady.promise, 500, "Initial null session check never settled");
        } finally {
          stopInitial();
        }
        expect(apiClient.isDisplayScopePending()).toBe(false);
        expect(apiClient.isCookieIdentityUnresolved()).toBe(false);

        // A peer tab signs in afterwards while the replacement session check is still held.
        peerChannel.postMessage({
          id: "peer-signin-after-null-boot",
          type: "signed-in",
          userId: proUser.id,
          authKey: `${proUser.id}:1:pro:pro:pro:`,
        });
        await secondStarted.promise;

        expect(apiClient.isDisplayScopePending()).toBe(true);
        expect(apiClient.isCookieIdentityUnresolved()).toBe(true);
        expect(secondSessionCredentials).toBe("include");

        // Workspace mount/requests while the replacement check is pending must omit cookies and defer the market socket.
        unsubscribeQuotes = apiClient.subscribeQuotes([{ symbol: "NVDA", exchange: "NASDAQ" }], () => {});
        await browserCredentialedFetch(`${origin}/api/market/search?q=AAPL`);
        expect(nonAuthCredentials).toEqual(["omit"]);
        expect(sockets).toHaveLength(0);

        // Confirming the peer session resolves identity, opens the socket, and sends cookies on subsequent fetches.
        const confirmed = Promise.withResolvers<void>();
        const stopConfirm = apiClient.subscribeCurrentUser(() => {
          if (apiClient.getConfirmedDisplayUser()?.id === proUser.id) confirmed.resolve();
        });
        try {
          secondResponse.resolve(sessionResponse(proUser));
          await withDeadline(confirmed.promise, 500, "Peer session check did not confirm the user");
        } finally {
          stopConfirm();
        }
        expect(apiClient.isDisplayScopePending()).toBe(false);
        expect(apiClient.isCookieIdentityUnavailable()).toBe(false);
        expect(sockets.length).toBeGreaterThan(0);
        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
        expect(nonAuthCredentials).toEqual(["omit", "include"]);
      } finally {
        unsubscribeQuotes?.();
      }
    }, NO_SESSION_COOKIE);
  } finally {
    owner.dispose();
    registerAccountSession(chatController);
    disposeTransport?.();
    peerChannel.close();
    setHttpFetchTransport(null);
    FakeBroadcastChannel.peers.clear();
    if (previousBroadcastChannel) Object.defineProperty(globalThis, "BroadcastChannel", previousBroadcastChannel);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
  }
});

test("cross-tab account switch (A -> B) marks identity pending atomically before notifying listeners or syncing the socket", async () => {
  FakeBroadcastChannel.peers.clear();
  const previousBroadcastChannel = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  Object.defineProperty(globalThis, "BroadcastChannel", { value: FakeBroadcastChannel, configurable: true });

  let disposeTransport: (() => void) | undefined;
  const peerChannel = new FakeBroadcastChannel("gloomberb.web.auth-sync.v1");
  const receivedByPeer: unknown[] = [];
  peerChannel.onmessage = (event) => { receivedByPeer.push(event.data); };
  const owner = new ChatController({ bindComposerToApiSession: true });

  try {
    await withBrowserSession(async () => {
      owner.attachPersistence(new MemoryPluginPersistence());
      registerAccountSession(owner);

      const userB = { ...proUser, id: "user-b", username: "bob", plan: "free" as const, effectivePlan: "free" as const, tier: "free" as const };
      const replacementStarted = Promise.withResolvers<void>();
      const replacementResponse = Promise.withResolvers<Response>();
      let sessionCalls = 0;
      const nonAuthCredentials: Array<RequestCredentials | undefined> = [];
      let replacementSessionCredentials: RequestCredentials | undefined;
      globalThis.fetch = (async (url: string, init: RequestInit) => {
        if (new URL(url).pathname.endsWith("/auth/get-session")) {
          sessionCalls += 1;
          if (sessionCalls === 1) return sessionResponse(proUser);
          replacementSessionCredentials = init.credentials;
          replacementStarted.resolve();
          return replacementResponse.promise;
        }
        nonAuthCredentials.push(init.credentials);
        return Response.json({});
      }) as typeof fetch;

      const sockets = installTestWebSocket();
      let unsubscribeQuotes: (() => void) | undefined;
      let stopListener: (() => void) | undefined;
      const listenerFetches: Array<Promise<Response>> = [];
      let listenerObserved: {
        pending: boolean;
        unresolved: boolean;
        socketCount: number;
        previousSocketClosed: boolean;
      } | null = null;
      try {
        disposeTransport = installBrowserFetchTransports();
        setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));

        // Boot confirmed as account A with an active quote stream socket.
        await withDeadline(restoreBrowserCloudSession(), 500, "Account A boot did not settle");
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);
        unsubscribeQuotes = apiClient.subscribeQuotes([{ symbol: "NVDA", exchange: "NASDAQ" }], () => {});
        expect(sockets).toHaveLength(1);
        expect(sockets[0]!.closeCalls).toBe(0);

        // Synchronous user-change listener reacts immediately when A is cleared, before handleBrowserAuthSyncEvent returns.
        stopListener = apiClient.subscribeCurrentUser(() => {
          if (apiClient.getCurrentUser() === null && listenerObserved === null) {
            listenerObserved = {
              pending: apiClient.isDisplayScopePending(),
              unresolved: apiClient.isCookieIdentityUnresolved(),
              socketCount: sockets.length,
              previousSocketClosed: sockets[0]!.closeCalls === 1,
            };
            listenerFetches.push(browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`));
          }
        });

        // Peer tab switches to account B; browser cookie now holds B while replacement get-session is held.
        peerChannel.postMessage({
          id: "peer-switch-a-to-b",
          type: "signed-in",
          userId: userB.id,
          authKey: `${userB.id}:1:free:free:free:`,
        });
        await replacementStarted.promise;
        await Promise.all(listenerFetches);

        expect(listenerObserved).toEqual({
          pending: true,
          unresolved: true,
          socketCount: 1,
          previousSocketClosed: true,
        });
        expect(replacementSessionCredentials).toBe("include");
        expect(apiClient.getCurrentUser()).toBeNull();
        expect(apiClient.isDisplayScopePending()).toBe(true);
        expect(apiClient.isCookieIdentityUnresolved()).toBe(true);
        expect(sockets).toHaveLength(1);
        expect(receivedByPeer).toEqual([]);

        // Any further non-auth request while B is still unconfirmed must also omit cookies and open no socket.
        await browserCredentialedFetch(`${origin}/api/market/search?q=AAPL`);
        expect(nonAuthCredentials).toEqual(["omit", "omit"]);
        expect(sockets).toHaveLength(1);

        // Once B's replacement session confirms, cookie identity resolves, the market socket reconnects, and cookies resume.
        const confirmedB = Promise.withResolvers<void>();
        const stopConfirm = apiClient.subscribeCurrentUser(() => {
          if (apiClient.getConfirmedDisplayUser()?.id === userB.id) confirmedB.resolve();
        });
        try {
          replacementResponse.resolve(sessionResponse(userB));
          await withDeadline(confirmedB.promise, 500, "Replacement session for B did not confirm");
        } finally {
          stopConfirm();
        }
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userB.id);
        expect(apiClient.isDisplayScopePending()).toBe(false);
        expect(apiClient.isCookieIdentityUnresolved()).toBe(false);
        expect(sockets).toHaveLength(2);
        expect(sockets[1]!.closeCalls).toBe(0);
        expect(receivedByPeer).toEqual([]);

        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
        expect(nonAuthCredentials).toEqual(["omit", "omit", "include"]);
      } finally {
        stopListener?.();
        unsubscribeQuotes?.();
      }
    });
  } finally {
    owner.dispose();
    registerAccountSession(chatController);
    disposeTransport?.();
    peerChannel.close();
    setHttpFetchTransport(null);
    FakeBroadcastChannel.peers.clear();
    if (previousBroadcastChannel) Object.defineProperty(globalThis, "BroadcastChannel", previousBroadcastChannel);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
  }
});

test("peer sign-in during a pending local sign-out drains after the body finishes and confirms B without leaking credentials early", async () => {
  FakeBroadcastChannel.peers.clear();
  const previousBroadcastChannel = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  Object.defineProperty(globalThis, "BroadcastChannel", { value: FakeBroadcastChannel, configurable: true });

  let disposeTransport: (() => void) | undefined;
  const peerChannel = new FakeBroadcastChannel("gloomberb.web.auth-sync.v1");
  const receivedByPeer: unknown[] = [];
  peerChannel.onmessage = (event) => { receivedByPeer.push(event.data); };
  const owner = new ChatController({ bindComposerToApiSession: true });

  try {
    await withBrowserSession(async () => {
      owner.attachPersistence(new MemoryPluginPersistence());
      registerAccountSession(owner);

      const userB = { ...proUser, id: "user-b", username: "bob", plan: "free" as const, effectivePlan: "free" as const, tier: "free" as const };
      const signOutBodyStarted = Promise.withResolvers<void>();
      let releaseSignOutBody: (() => void) | undefined;
      const replacementStarted = Promise.withResolvers<void>();
      const replacementResponse = Promise.withResolvers<Response>();
      let sessionCalls = 0;
      const nonAuthRequests: Array<{ path: string; credentials: RequestCredentials | undefined }> = [];
      let replacementSessionCredentials: RequestCredentials | undefined;

      globalThis.fetch = (async (url: string, init: RequestInit) => {
        const path = new URL(url).pathname;
        if (path.endsWith("/auth/get-session")) {
          sessionCalls += 1;
          if (sessionCalls === 1) return sessionResponse(proUser);
          replacementSessionCredentials = init.credentials;
          replacementStarted.resolve();
          return replacementResponse.promise;
        }
        if (path.endsWith("/auth/sign-out")) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              releaseSignOutBody = () => {
                releaseSignOutBody = undefined;
                controller.enqueue(new TextEncoder().encode("{}"));
                controller.close();
              };
              signOutBodyStarted.resolve();
            },
          });
          return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
        }
        nonAuthRequests.push({ path, credentials: init.credentials });
        return Response.json({});
      }) as typeof fetch;

      const sockets = installTestWebSocket();
      let unsubscribeQuotes: (() => void) | undefined;
      try {
        disposeTransport = installBrowserFetchTransports();
        setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));

        await withDeadline(restoreBrowserCloudSession(), 500, "Account A boot did not settle");
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);
        unsubscribeQuotes = apiClient.subscribeQuotes([{ symbol: "NVDA", exchange: "NASDAQ" }], () => {});
        expect(sockets).toHaveLength(1);
        expect(sockets[0]!.closeCalls).toBe(0);

        // Start A's local sign-out and hold its response body open.
        const pendingSignOut = apiClient.signOut();
        await signOutBodyStarted.promise;
        expect(apiClient.isChangingSession()).toBe(true);

        // Peer signs in as B while A's sign-out body is still in flight.
        peerChannel.postMessage({
          id: "peer-signin-b-during-signout",
          type: "signed-in",
          userId: userB.id,
          authKey: `${userB.id}:1:free:free:free:`,
        });

        expect(apiClient.getCurrentUser()).toBeNull();
        expect(apiClient.isDisplayScopePending()).toBe(true);
        expect(apiClient.isCookieIdentityUnresolved()).toBe(true);
        expect(sockets).toHaveLength(1);
        expect(sockets[0]!.closeCalls).toBe(1);
        expect(sessionCalls).toBe(1);

        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
        expect(nonAuthRequests).toEqual([{ path: "/api/market/quote", credentials: "omit" }]);
        expect(sockets).toHaveLength(1);

        // Release A's sign-out body: the local transition drains and automatically fires the deferred get-session for B.
        releaseSignOutBody?.();
        await expect(pendingSignOut).rejects.toThrow("Another sign-in replaced this request.");
        await withDeadline(replacementStarted.promise, 500, "Deferred peer session check did not start after sign-out drained");

        expect(sessionCalls).toBe(2);
        expect(replacementSessionCredentials).toBe("include");
        expect(apiClient.isChangingSession()).toBe(false);
        expect(apiClient.isDisplayScopePending()).toBe(true);
        expect(apiClient.isCookieIdentityUnresolved()).toBe(true);
        expect(sockets).toHaveLength(1);
        await browserCredentialedFetch(`${origin}/api/market/search?q=AAPL`);
        expect(nonAuthRequests).toEqual([
          { path: "/api/market/quote", credentials: "omit" },
          { path: "/api/market/search", credentials: "omit" },
        ]);
        expect(sockets).toHaveLength(1);

        // Once B's replacement session answers, B confirms automatically and credentials/sockets resume.
        const confirmedB = Promise.withResolvers<void>();
        const checkConfirmedB = () => {
          if (apiClient.getConfirmedDisplayUser()?.id === userB.id && owner.getSnapshot().user?.id === userB.id) {
            confirmedB.resolve();
          }
        };
        const stopApiConfirm = apiClient.subscribeCurrentUser(checkConfirmedB);
        const stopChatConfirm = owner.subscribe(checkConfirmedB);
        try {
          replacementResponse.resolve(sessionResponse(userB));
          await withDeadline(confirmedB.promise, 500, "Deferred replacement session for B did not confirm");
        } finally {
          stopApiConfirm();
          stopChatConfirm();
        }
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userB.id);
        expect(owner.getSnapshot().user?.id).toBe(userB.id);
        expect(apiClient.isDisplayScopePending()).toBe(false);
        expect(apiClient.isCookieIdentityUnresolved()).toBe(false);
        expect(apiClient.isCookieIdentityUnavailable()).toBe(false);
        expect(sockets).toHaveLength(2);
        expect(sockets[1]!.closeCalls).toBe(0);
        expect(receivedByPeer).toEqual([]);

        const postConfirmStart = nonAuthRequests.length;
        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
        expect(nonAuthRequests.slice(2).every((entry) => entry.credentials === "include")).toBe(true);
        expect(nonAuthRequests[postConfirmStart]).toEqual({ path: "/api/market/quote", credentials: "include" });
      } finally {
        releaseSignOutBody?.();
        unsubscribeQuotes?.();
      }
    });
  } finally {
    owner.dispose();
    registerAccountSession(chatController);
    disposeTransport?.();
    peerChannel.close();
    setHttpFetchTransport(null);
    FakeBroadcastChannel.peers.clear();
    if (previousBroadcastChannel) Object.defineProperty(globalThis, "BroadcastChannel", previousBroadcastChannel);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
  }
});

test.each(["settled", "pending"] as const)("peer sign-in during a pending local sign-in from signed-out fences A and gates credentials until B confirms (%s boot)", async (bootState) => {
  FakeBroadcastChannel.peers.clear();
  const previousBroadcastChannel = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  Object.defineProperty(globalThis, "BroadcastChannel", { value: FakeBroadcastChannel, configurable: true });

  let disposeTransport: (() => void) | undefined;
  const peerChannel = new FakeBroadcastChannel("gloomberb.web.auth-sync.v1");
  const receivedByPeer: unknown[] = [];
  peerChannel.onmessage = (event) => { receivedByPeer.push(event.data); };
  const owner = new ChatController({ bindComposerToApiSession: true });

  try {
    await withBrowserSession(async () => {
      owner.attachPersistence(new MemoryPluginPersistence());
      registerAccountSession(owner);

      const userB = { ...proUser, id: "user-b", username: "bob", plan: "free" as const, effectivePlan: "free" as const, tier: "free" as const };
      const initialSessionStarted = Promise.withResolvers<void>();
      const initialSessionResponse = Promise.withResolvers<Response>();
      const signInBodyStarted = Promise.withResolvers<void>();
      let releaseSignInBody: (() => void) | undefined;
      const replacementStarted = Promise.withResolvers<void>();
      const replacementResponse = Promise.withResolvers<Response>();
      let sessionCalls = 0;
      const nonAuthRequests: Array<{ path: string; credentials: RequestCredentials | undefined }> = [];
      let replacementSessionCredentials: RequestCredentials | undefined;

      globalThis.fetch = (async (url: string, init: RequestInit) => {
        const path = new URL(url).pathname;
        if (path.endsWith("/auth/get-session")) {
          sessionCalls += 1;
          if (sessionCalls === 1) {
            initialSessionStarted.resolve();
            return bootState === "settled" ? sessionResponse(null) : initialSessionResponse.promise;
          }
          replacementSessionCredentials = init.credentials;
          replacementStarted.resolve();
          return replacementResponse.promise;
        }
        if (path.endsWith("/auth/sign-in/email")) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              releaseSignInBody = () => {
                releaseSignInBody = undefined;
                controller.enqueue(new TextEncoder().encode(JSON.stringify({ user: proUser })));
                controller.close();
              };
              signInBodyStarted.resolve();
            },
          });
          return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
        }
        nonAuthRequests.push({ path, credentials: init.credentials });
        return Response.json({});
      }) as typeof fetch;

      const sockets = installTestWebSocket();
      const observedApiUserIds: Array<string | null> = [];
      const observedChatUserIds: Array<string | null> = [];
      let unsubscribeQuotes: (() => void) | undefined;
      let stopApiWatch: (() => void) | undefined;
      let stopChatWatch: (() => void) | undefined;
      try {
        disposeTransport = installBrowserFetchTransports();
        setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));

        if (bootState === "settled") {
          await withDeadline(restoreBrowserCloudSession({ firstVisit: false }), 500, "Signed-out boot did not settle");
          expect(apiClient.isDisplayScopePending()).toBe(false);
        } else {
          await withDeadline(restoreBrowserCloudSession({ firstVisit: true }), 500, "Guest boot waited for the network");
          await initialSessionStarted.promise;
          expect(apiClient.isDisplayScopePending()).toBe(true);
        }
        expect(apiClient.getCurrentUser()).toBeNull();
        expect(owner.getSnapshot().user).toBeNull();

        unsubscribeQuotes = apiClient.subscribeQuotes([{ symbol: "NVDA", exchange: "NASDAQ" }], () => {});
        const initialSocketCount = bootState === "settled" ? 1 : 0;
        expect(sockets).toHaveLength(initialSocketCount);

        stopApiWatch = apiClient.subscribeCurrentUser(() => {
          observedApiUserIds.push(apiClient.getCurrentUser()?.id ?? null);
        });
        stopChatWatch = owner.subscribe((snapshot) => {
          observedChatUserIds.push(snapshot.user?.id ?? null);
        });

        // Start A's local sign-in from signed-out and hold its response body after headers arrive.
        const pendingSignIn = apiClient.signIn("alice@example.invalid", "password123");
        await signInBodyStarted.promise;
        expect(apiClient.isChangingSession()).toBe(true);

        // Peer installs B's cookie and broadcasts signed-in while A's sign-in body is still in flight.
        peerChannel.postMessage({
          id: `peer-signin-b-during-local-signin-${bootState}`,
          type: "signed-in",
          userId: userB.id,
          authKey: `${userB.id}:1:free:free:free:`,
        });

        expect(apiClient.getCurrentUser()).toBeNull();
        expect(owner.getSnapshot().user).toBeNull();
        expect(apiClient.isDisplayScopePending()).toBe(true);
        expect(apiClient.isCookieIdentityUnresolved()).toBe(true);
        expect(sockets).toHaveLength(initialSocketCount);
        if (initialSocketCount === 1) expect(sockets[0]!.closeCalls).toBe(1);
        expect(sessionCalls).toBe(1);

        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
        expect(nonAuthRequests).toEqual([{ path: "/api/market/quote", credentials: "omit" }]);
        expect(sockets).toHaveLength(initialSocketCount);

        // Release A's sign-in body: A must be fenced (never installed) and B's replacement check must start.
        releaseSignInBody?.();
        await expect(pendingSignIn).rejects.toThrow("Another sign-in replaced this request.");
        if (bootState === "pending") initialSessionResponse.resolve(sessionResponse(null));
        await withDeadline(replacementStarted.promise, 500, "Deferred peer session check did not start after sign-in drained");

        expect(sessionCalls).toBe(2);
        expect(replacementSessionCredentials).toBe("include");
        expect(apiClient.isChangingSession()).toBe(false);
        expect(apiClient.getCurrentUser()).toBeNull();
        expect(owner.getSnapshot().user).toBeNull();
        expect(apiClient.isDisplayScopePending()).toBe(true);
        expect(apiClient.isCookieIdentityUnresolved()).toBe(true);
        expect(observedApiUserIds).not.toContain(proUser.id);
        expect(observedChatUserIds).not.toContain(proUser.id);
        expect(sockets).toHaveLength(initialSocketCount);

        await browserCredentialedFetch(`${origin}/api/market/search?q=AAPL`);
        expect(nonAuthRequests).toEqual([
          { path: "/api/market/quote", credentials: "omit" },
          { path: "/api/market/search", credentials: "omit" },
        ]);
        expect(sockets).toHaveLength(initialSocketCount);

        // Once B's replacement check resolves, B confirms in both apiClient and ChatController and sockets/cookies resume.
        const confirmedB = Promise.withResolvers<void>();
        const checkConfirmedB = () => {
          if (apiClient.getConfirmedDisplayUser()?.id === userB.id && owner.getSnapshot().user?.id === userB.id) {
            confirmedB.resolve();
          }
        };
        const stopApiConfirm = apiClient.subscribeCurrentUser(checkConfirmedB);
        const stopChatConfirm = owner.subscribe(checkConfirmedB);
        try {
          replacementResponse.resolve(sessionResponse(userB));
          await withDeadline(confirmedB.promise, 500, "Deferred replacement session for B did not confirm");
        } finally {
          stopApiConfirm();
          stopChatConfirm();
        }

        expect(observedApiUserIds).not.toContain(proUser.id);
        expect(observedChatUserIds).not.toContain(proUser.id);
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userB.id);
        expect(owner.getSnapshot().user?.id).toBe(userB.id);
        expect(apiClient.isDisplayScopePending()).toBe(false);
        expect(apiClient.isCookieIdentityUnresolved()).toBe(false);
        expect(apiClient.isCookieIdentityUnavailable()).toBe(false);
        expect(sockets).toHaveLength(initialSocketCount + 1);
        expect(sockets[initialSocketCount]!.closeCalls).toBe(0);
        expect(receivedByPeer).toEqual([]);

        const postConfirmStart = nonAuthRequests.length;
        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
        expect(nonAuthRequests.slice(2).every((entry) => entry.credentials === "include")).toBe(true);
        expect(nonAuthRequests[postConfirmStart]).toEqual({ path: "/api/market/quote", credentials: "include" });
      } finally {
        stopApiWatch?.();
        stopChatWatch?.();
        releaseSignInBody?.();
        initialSessionResponse.resolve(sessionResponse(null));
        unsubscribeQuotes?.();
      }
    }, NO_SESSION_COOKIE);
  } finally {
    owner.dispose();
    registerAccountSession(chatController);
    disposeTransport?.();
    peerChannel.close();
    setHttpFetchTransport(null);
    FakeBroadcastChannel.peers.clear();
    if (previousBroadcastChannel) Object.defineProperty(globalThis, "BroadcastChannel", previousBroadcastChannel);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
  }
});

test("peer sign-out during a pending local sign-in from signed-out fences A and reconciles cookie state", async () => {
  FakeBroadcastChannel.peers.clear();
  const previousBroadcastChannel = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  Object.defineProperty(globalThis, "BroadcastChannel", { value: FakeBroadcastChannel, configurable: true });

  let disposeTransport: (() => void) | undefined;
  const peerChannel = new FakeBroadcastChannel("gloomberb.web.auth-sync.v1");
  const owner = new ChatController({ bindComposerToApiSession: true });

  try {
    await withBrowserSession(async () => {
      owner.attachPersistence(new MemoryPluginPersistence());
      registerAccountSession(owner);

      const signInBodyStarted = Promise.withResolvers<void>();
      let releaseSignInBody: (() => void) | undefined;
      let signInSignal: AbortSignal | null | undefined;
      const reconcileStarted = Promise.withResolvers<void>();
      const reconcileResponse = Promise.withResolvers<Response>();
      let sessionCalls = 0;
      const nonAuthCredentials: Array<RequestCredentials | undefined> = [];
      globalThis.fetch = (async (url: string, init: RequestInit) => {
        const path = new URL(url).pathname;
        if (path.endsWith("/auth/get-session")) {
          sessionCalls += 1;
          if (sessionCalls === 1) return sessionResponse(null);
          reconcileStarted.resolve();
          return reconcileResponse.promise;
        }
        if (path.endsWith("/auth/sign-in/email")) {
          signInSignal = init.signal;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              releaseSignInBody = () => {
                releaseSignInBody = undefined;
                controller.enqueue(new TextEncoder().encode(JSON.stringify({ user: proUser })));
                controller.close();
              };
              signInBodyStarted.resolve();
            },
          });
          return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
        }
        nonAuthCredentials.push(init.credentials);
        return Response.json({});
      }) as typeof fetch;

      const observedApiUserIds: Array<string | null> = [];
      let stopApiWatch: (() => void) | undefined;
      try {
        disposeTransport = installBrowserFetchTransports();
        setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));
        await withDeadline(restoreBrowserCloudSession({ firstVisit: false }), 500, "Signed-out boot did not settle");

        stopApiWatch = apiClient.subscribeCurrentUser(() => {
          observedApiUserIds.push(apiClient.getCurrentUser()?.id ?? null);
        });

        const pendingSignIn = apiClient.signIn("alice@example.invalid", "password123");
        await signInBodyStarted.promise;

        peerChannel.postMessage({ id: "peer-signout-during-local-signin", type: "signed-out", outcome: "log-out" });
        expect(signInSignal?.aborted).toBe(true);
        expect(apiClient.isDisplayScopePending()).toBe(true);
        expect(apiClient.isCookieIdentityUnresolved()).toBe(true);

        releaseSignInBody?.();
        await expect(pendingSignIn).rejects.toThrow("Another sign-in replaced this request.");
        await withDeadline(reconcileStarted.promise, 500, "Reconciling session check did not start after peer sign-out");

        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
        expect(nonAuthCredentials).toEqual(["omit"]);

        const settled = Promise.withResolvers<void>();
        const stopSettled = apiClient.subscribeCurrentUser(() => {
          if (!apiClient.isDisplayScopePending() && !apiClient.isCookieIdentityUnresolved()) settled.resolve();
        });
        try {
          reconcileResponse.resolve(sessionResponse(null));
          await withDeadline(settled.promise, 500, "Reconciling session check did not settle");
        } finally {
          stopSettled();
        }
        expect(observedApiUserIds).not.toContain(proUser.id);
        expect(apiClient.getCurrentUser()).toBeNull();
        expect(owner.getSnapshot().user).toBeNull();
        expect(apiClient.isDisplayScopePending()).toBe(false);
        expect(apiClient.isCookieIdentityUnresolved()).toBe(false);
      } finally {
        stopApiWatch?.();
        releaseSignInBody?.();
        reconcileResponse.resolve(sessionResponse(null));
      }
    }, NO_SESSION_COOKIE);
  } finally {
    owner.dispose();
    registerAccountSession(chatController);
    disposeTransport?.();
    peerChannel.close();
    setHttpFetchTransport(null);
    FakeBroadcastChannel.peers.clear();
    if (previousBroadcastChannel) Object.defineProperty(globalThis, "BroadcastChannel", previousBroadcastChannel);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
  }
});

test.each(["aborted", "late-cookie"] as const)("peer sign-out before local sign-in headers cancels the request and never sends a late cookie while signed out (%s)", async (mode) => {
  FakeBroadcastChannel.peers.clear();
  const previousBroadcastChannel = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  Object.defineProperty(globalThis, "BroadcastChannel", { value: FakeBroadcastChannel, configurable: true });

  let disposeTransport: (() => void) | undefined;
  const peerChannel = new FakeBroadcastChannel("gloomberb.web.auth-sync.v1");
  const receivedByPeer: unknown[] = [];
  peerChannel.onmessage = (event) => { receivedByPeer.push(event.data); };
  const owner = new ChatController({ bindComposerToApiSession: true });

  try {
    await withBrowserSession(async () => {
      owner.attachPersistence(new MemoryPluginPersistence());
      registerAccountSession(owner);

      let browserCookieUser: AuthUser | null = null;
      const signInStarted = Promise.withResolvers<void>();
      const lateSignInResponse = Promise.withResolvers<Response>();
      let signInSignal: AbortSignal | null | undefined;
      const reconcileStarted = Promise.withResolvers<void>();
      const reconcileResponse = Promise.withResolvers<Response>();
      let sessionCalls = 0;
      const nonAuthLog: Array<{
        path: string;
        credentials: RequestCredentials | undefined;
        cookieUserSent: string | null;
        uiUser: string | null;
      }> = [];
      const socketOpens: Array<{ cookieUserSent: string | null; uiUser: string | null }> = [];

      globalThis.fetch = (async (url: string, init: RequestInit) => {
        const path = new URL(url).pathname;
        if (path.endsWith("/auth/get-session")) {
          sessionCalls += 1;
          if (sessionCalls === 1) return sessionResponse(browserCookieUser);
          reconcileStarted.resolve();
          return reconcileResponse.promise;
        }
        if (path.endsWith("/auth/sign-in/email")) {
          signInSignal = init.signal;
          signInStarted.resolve();
          if (mode === "aborted") {
            return new Promise<Response>((_, reject) => {
              const onAbort = () => reject(init.signal?.reason ?? new DOMException("The operation was aborted.", "AbortError"));
              if (init.signal?.aborted) onAbort();
              else init.signal?.addEventListener("abort", onAbort, { once: true });
            });
          }
          return lateSignInResponse.promise;
        }
        nonAuthLog.push({
          path,
          credentials: init.credentials,
          cookieUserSent: init.credentials === "include" ? (browserCookieUser?.id ?? null) : null,
          uiUser: apiClient.getCurrentUser()?.id ?? null,
        });
        return Response.json({});
      }) as typeof fetch;

      const sockets = installTestWebSocket();
      const BaseSocket = globalThis.WebSocket;
      class RecordingWebSocket extends BaseSocket {
        constructor(url: string) {
          super(url);
          socketOpens.push({
            cookieUserSent: browserCookieUser?.id ?? null,
            uiUser: apiClient.getCurrentUser()?.id ?? null,
          });
        }
      }
      globalThis.WebSocket = RecordingWebSocket as unknown as typeof WebSocket;

      let unsubscribeQuotes: (() => void) | undefined;
      try {
        disposeTransport = installBrowserFetchTransports();
        setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));

        await withDeadline(restoreBrowserCloudSession({ firstVisit: false }), 500, "Signed-out boot did not settle");
        unsubscribeQuotes = apiClient.subscribeQuotes([{ symbol: "NVDA", exchange: "NASDAQ" }], () => {});
        expect(sockets).toHaveLength(1);
        expect(sockets[0]!.closeCalls).toBe(0);

        // Start A's local sign-in and pause BEFORE response headers arrive.
        const pendingSignIn = apiClient.signIn("alice@example.invalid", "password123");
        await signInStarted.promise;
        expect(apiClient.isChangingSession()).toBe(true);
        expect(apiClient.isCookieIdentityUnresolved()).toBe(true);
        expect(sockets[0]!.closeCalls).toBe(1);

        // Peer broadcasts sign-out before A's headers arrive.
        peerChannel.postMessage({ id: `peer-signout-pre-headers-${mode}`, type: "signed-out", outcome: "log-out" });
        expect(signInSignal?.aborted).toBe(true);
        expect(apiClient.getCurrentUser()).toBeNull();
        expect(apiClient.isDisplayScopePending()).toBe(true);
        expect(apiClient.isCookieIdentityUnresolved()).toBe(true);
        expect(sockets).toHaveLength(1);

        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
        expect(nonAuthLog.at(-1)).toMatchObject({ path: "/api/market/quote", credentials: "omit", cookieUserSent: null });

        if (mode === "late-cookie") {
          // Model a late Set-Cookie landing in the browser jar despite the abort race.
          browserCookieUser = proUser;
          lateSignInResponse.resolve(Response.json({ user: proUser }));
        }

        await expect(pendingSignIn).rejects.toThrow("Another sign-in replaced this request.");
        await withDeadline(reconcileStarted.promise, 500, "Deferred cookie reconciliation did not start");

        // While cookie reconciliation is still in flight, the tab looks signed out and must NOT send any cookie.
        expect(apiClient.getCurrentUser()).toBeNull();
        expect(owner.getSnapshot().user).toBeNull();
        expect(apiClient.isDisplayScopePending()).toBe(true);
        expect(apiClient.isCookieIdentityUnresolved()).toBe(true);
        expect(sockets).toHaveLength(1);
        await browserCredentialedFetch(`${origin}/api/market/search?q=NVDA`);
        expect(nonAuthLog.at(-1)).toMatchObject({ path: "/api/market/search", credentials: "omit", cookieUserSent: null });
        expect(sockets).toHaveLength(1);

        const settled = Promise.withResolvers<void>();
        const checkSettled = () => {
          const expectedId = mode === "late-cookie" ? proUser.id : null;
          if (
            !apiClient.isDisplayScopePending()
            && !apiClient.isCookieIdentityUnresolved()
            && (apiClient.getCurrentUser()?.id ?? null) === expectedId
            && (owner.getSnapshot().user?.id ?? null) === expectedId
          ) {
            settled.resolve();
          }
        };
        const stopApi = apiClient.subscribeCurrentUser(checkSettled);
        const stopChat = owner.subscribe(checkSettled);
        try {
          reconcileResponse.resolve(sessionResponse(browserCookieUser));
          await withDeadline(settled.promise, 500, "Reconciling session check did not settle actual cookie state");
        } finally {
          stopApi();
          stopChat();
        }

        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
        expect(sockets).toHaveLength(2);
        if (mode === "aborted") {
          expect(apiClient.getCurrentUser()).toBeNull();
          expect(owner.getSnapshot().user).toBeNull();
          expect(nonAuthLog.at(-1)).toMatchObject({ credentials: "include", cookieUserSent: null, uiUser: null });
          expect(socketOpens.at(-1)).toEqual({ cookieUserSent: null, uiUser: null });
          expect(receivedByPeer).toEqual([]);
        } else {
          expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);
          expect(owner.getSnapshot().user?.id).toBe(proUser.id);
          expect(nonAuthLog.at(-1)).toMatchObject({ credentials: "include", cookieUserSent: proUser.id, uiUser: proUser.id });
          expect(socketOpens.at(-1)).toEqual({ cookieUserSent: proUser.id, uiUser: proUser.id });
          expect(receivedByPeer).toEqual([expect.objectContaining({ type: "signed-in", userId: proUser.id })]);
        }

        // Across the entire run, neither HTTP nor WebSocket ever carried a cookie under signed-out state.
        expect(nonAuthLog.filter((entry) => entry.cookieUserSent !== null && entry.uiUser === null)).toEqual([]);
        expect(socketOpens.filter((entry) => entry.cookieUserSent !== null && entry.uiUser === null)).toEqual([]);
      } finally {
        lateSignInResponse.resolve(Response.json({ user: proUser }));
        reconcileResponse.resolve(sessionResponse(browserCookieUser));
        unsubscribeQuotes?.();
      }
    }, NO_SESSION_COOKIE);
  } finally {
    owner.dispose();
    registerAccountSession(chatController);
    disposeTransport?.();
    peerChannel.close();
    setHttpFetchTransport(null);
    FakeBroadcastChannel.peers.clear();
    if (previousBroadcastChannel) Object.defineProperty(globalThis, "BroadcastChannel", previousBroadcastChannel);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
  }
});

test.each([sessionBinding, NO_SESSION_COOKIE])("blocking boot stays attached to a cross-tab replacement check until it settles (%s)", async (binding) => {
  FakeBroadcastChannel.peers.clear();
  const previousBroadcastChannel = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  Object.defineProperty(globalThis, "BroadcastChannel", { value: FakeBroadcastChannel, configurable: true });

  let disposeTransport: (() => void) | undefined;
  const peerChannel = new FakeBroadcastChannel("gloomberb.web.auth-sync.v1");
  const owner = new ChatController({ bindComposerToApiSession: true });

  try {
    await withBrowserSession(async () => {
      owner.attachPersistence(new MemoryPluginPersistence());
      registerAccountSession(owner);

      const firstStarted = Promise.withResolvers<void>();
      const secondStarted = Promise.withResolvers<void>();
      const firstResponse = Promise.withResolvers<Response>();
      const secondResponse = Promise.withResolvers<Response>();
      let sessionCalls = 0;
      globalThis.fetch = (async (url: string) => {
        if (new URL(url).pathname.endsWith("/auth/get-session")) {
          sessionCalls += 1;
          if (sessionCalls === 1) {
            firstStarted.resolve();
            return firstResponse.promise;
          }
          secondStarted.resolve();
          return secondResponse.promise;
        }
        return Response.json({});
      }) as typeof fetch;

      disposeTransport = installBrowserFetchTransports();
      setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));

      let bootResolved = false;
      const boot = restoreBrowserCloudSession({ firstVisit: false, budgetMs: 500 }).then(() => { bootResolved = true; });
      await firstStarted.promise;

      peerChannel.postMessage({
        id: `peer-signin-blocking-${binding}`,
        type: "signed-in",
        userId: proUser.id,
        authKey: `${proUser.id}:1:pro:pro:pro:`,
      });
      await secondStarted.promise;

      // The invalidated initial check answers while the replacement check is still held:
      // blocking boot must NOT return before the replacement check settles.
      firstResponse.resolve(sessionResponse(null));
      await Bun.sleep(25);
      expect(bootResolved).toBe(false);
      expect(apiClient.isDisplayScopePending()).toBe(true);
      expect(apiClient.isCookieIdentityUnavailable()).toBe(false);

      secondResponse.resolve(sessionResponse(proUser));
      await withDeadline(boot, 500, "Blocking boot did not finish after replacement check settled");
      expect(bootResolved).toBe(true);
      expect(apiClient.getCurrentUser()?.id).toBe(proUser.id);
      expect(apiClient.isDisplayScopePending()).toBe(false);
    }, binding);
  } finally {
    owner.dispose();
    registerAccountSession(chatController);
    disposeTransport?.();
    peerChannel.close();
    setHttpFetchTransport(null);
    FakeBroadcastChannel.peers.clear();
    if (previousBroadcastChannel) Object.defineProperty(globalThis, "BroadcastChannel", previousBroadcastChannel);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
  }
});

test("blocking boot respects its budget when a cross-tab replacement check stalls", async () => {
  FakeBroadcastChannel.peers.clear();
  const previousBroadcastChannel = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  Object.defineProperty(globalThis, "BroadcastChannel", { value: FakeBroadcastChannel, configurable: true });

  let disposeTransport: (() => void) | undefined;
  const peerChannel = new FakeBroadcastChannel("gloomberb.web.auth-sync.v1");
  const owner = new ChatController({ bindComposerToApiSession: true });

  try {
    await withBrowserSession(async () => {
      owner.attachPersistence(new MemoryPluginPersistence());
      registerAccountSession(owner);

      const firstStarted = Promise.withResolvers<void>();
      const secondStarted = Promise.withResolvers<void>();
      const firstResponse = Promise.withResolvers<Response>();
      const secondResponse = Promise.withResolvers<Response>();
      let sessionCalls = 0;
      let nonAuthCredentials: RequestCredentials | undefined;
      globalThis.fetch = (async (url: string, init: RequestInit) => {
        if (new URL(url).pathname.endsWith("/auth/get-session")) {
          sessionCalls += 1;
          if (sessionCalls === 1) {
            firstStarted.resolve();
            return firstResponse.promise;
          }
          secondStarted.resolve();
          return secondResponse.promise;
        }
        nonAuthCredentials = init.credentials;
        return Response.json({});
      }) as typeof fetch;

      disposeTransport = installBrowserFetchTransports();
      setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));

      const boot = restoreBrowserCloudSession({ firstVisit: false, budgetMs: 40 });
      await firstStarted.promise;

      peerChannel.postMessage({
        id: "peer-signin-blocking-timeout",
        type: "signed-in",
        userId: proUser.id,
        authKey: `${proUser.id}:1:pro:pro:pro:`,
      });
      await secondStarted.promise;
      firstResponse.resolve(sessionResponse(null));

      await withDeadline(boot, 500, "Blocking boot ignored its budget for a stalled replacement check");
      expect(apiClient.isCookieIdentityUnavailable()).toBe(true);
      await browserCredentialedFetch(`${origin}/api/market/quote`);
      expect(nonAuthCredentials).toBe("omit");

      secondResponse.resolve(sessionResponse(proUser));
      await withDeadline(new Promise<void>((resolve) => {
        if (apiClient.getCurrentUser()?.id === proUser.id) resolve();
        else {
          const stop = apiClient.subscribeCurrentUser(() => {
            if (apiClient.getCurrentUser()?.id === proUser.id) { stop(); resolve(); }
          });
        }
      }), 500, "Stalled replacement check never applied its user");
      expect(apiClient.isCookieIdentityUnavailable()).toBe(false);
    }, NO_SESSION_COOKIE);
  } finally {
    owner.dispose();
    registerAccountSession(chatController);
    disposeTransport?.();
    peerChannel.close();
    setHttpFetchTransport(null);
    FakeBroadcastChannel.peers.clear();
    if (previousBroadcastChannel) Object.defineProperty(globalThis, "BroadcastChannel", previousBroadcastChannel);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
  }
});

test.each(["succeeds", "fails"] as const)("an independent session refresh during pending local sign-in cannot mark cookie identity ready (%s)", async (outcome) => {
  await withBrowserSession(async () => {
    const bootSession = Promise.withResolvers<Response>();
    const signInStarted = Promise.withResolvers<void>();
    const signInResponse = Promise.withResolvers<Response>();
    let sessionCalls = 0;
    let nonAuthCredentials: RequestCredentials | undefined;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/auth/get-session")) {
        sessionCalls += 1;
        return sessionCalls === 1 ? bootSession.promise : sessionResponse(null);
      }
      if (path.endsWith("/auth/sign-in/email")) {
        signInStarted.resolve();
        return signInResponse.promise;
      }
      nonAuthCredentials = init.credentials;
      return Response.json({});
    }) as typeof fetch;

    const sockets = installTestWebSocket();
    let unsubscribeQuotes: (() => void) | undefined;
    try {
      await withDeadline(restoreBrowserCloudSession({ firstVisit: true }), 500, "Guest boot waited for the network");
      unsubscribeQuotes = apiClient.subscribeQuotes([{ symbol: "NVDA", exchange: "NASDAQ" }], () => {});
      expect(sockets).toHaveLength(0);

      const pendingSignIn = apiClient.signIn("alice@example.invalid", "password123");
      await signInStarted.promise;

      // Independent refresh during local sign-in must be fenced: no get-session call,
      // cookie identity stays unresolved, market sockets stay closed, non-auth fetches omit cookies.
      await expect(apiClient.getSession()).resolves.toBeNull();
      expect(sessionCalls).toBe(1);
      expect(apiClient.isDisplayScopePending()).toBe(true);
      expect(apiClient.isCookieIdentityUnresolved()).toBe(true);
      expect(sockets).toHaveLength(0);
      await browserCredentialedFetch(`${origin}/api/market/quote`);
      expect(nonAuthCredentials).toBe("omit");

      // The pre-sign-in boot check answering null also cannot open sockets early.
      bootSession.resolve(sessionResponse(null));
      await Promise.resolve();
      expect(apiClient.isCookieIdentityUnresolved()).toBe(true);
      expect(sockets).toHaveLength(0);

      if (outcome === "succeeds") {
        signInResponse.resolve(Response.json({ user: proUser }, { headers: { [SESSION_BINDING_HEADER]: sessionBinding } }));
        await pendingSignIn;
        expect(apiClient.getCurrentUser()?.id).toBe(proUser.id);
        expect(sessionCalls).toBe(1);
      } else {
        // Transition-owned failure recovery still runs /auth/get-session and settles cookie identity.
        signInResponse.resolve(Response.json({ message: "Invalid credentials" }, { status: 401 }));
        await expect(pendingSignIn).rejects.toThrow("Invalid credentials");
        expect(apiClient.getCurrentUser()).toBeNull();
        expect(sessionCalls).toBe(2);
      }

      expect(apiClient.isDisplayScopePending()).toBe(false);
      expect(apiClient.isCookieIdentityUnresolved()).toBe(false);
      expect(sockets.length).toBeGreaterThan(0);
      await browserCredentialedFetch(`${origin}/api/market/quote`);
      expect(nonAuthCredentials).toBe("include");
    } finally {
      unsubscribeQuotes?.();
    }
  }, NO_SESSION_COOKIE);
});

test.each(["device poll", "password reset email", "sign-out"] as const)("a pending get-session display write across %s", async (operation) => {
  await withBrowserSession(async (storage) => {
    const answer = Promise.withResolvers<Response>();
    globalThis.fetch = (async (url: string) => url === sessionUrl ? answer.promise : Response.json({ status: "pending" })) as typeof fetch;
    const pending = browserCredentialedFetch(sessionUrl);
    if (operation === "device poll") await apiClient.pollDeviceSignIn("synthetic-device-code");
    else if (operation === "password reset email") await apiClient.requestPasswordReset("test@example.invalid");
    else {
      apiClient.restoreCachedUser(proUser);
      await apiClient.signOut();
    }
    answer.resolve(sessionResponse(proUser));
    await pending;
    expect(readBrowserSessionUser(storage, sessionBinding)?.id).toBe(operation === "sign-out" ? undefined : proUser.id);
  });
});

test.each(["5xx", "offline", "timeout"] as const)("an inconclusive web boot (%s) releases panes and recovers the session", async (failure) => {
  const realSetTimeout = globalThis.setTimeout;
  // Compress the 1 s session-revalidation retry timer so all 3 failure modes verify recovery without sleeping 3 s.
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
    realSetTimeout(fn, typeof delay === "number" && delay >= 500 && delay <= 2_000 ? 20 : delay, ...args)) as typeof setTimeout;
  try {
    await withBrowserSession(async () => {
      let reads = 0;
      // Offline, the read that could not connect is sent again at once, and that fails too.
      const failedReads = failure === "offline" ? 2 : 1;
      const held = Promise.withResolvers<Response>();
      const recovered = Promise.withResolvers<void>();
      const stop = apiClient.subscribeCurrentUser(() => {
        if (apiClient.getCurrentUser()?.id === proUser.id) recovered.resolve();
      });
      globalThis.fetch = (async (url: string, init: RequestInit) => {
        if (url !== sessionUrl) {
          expect(init.credentials).toBe("omit");
          return Response.json({});
        }
        expect(init.credentials).toBe("include");
        reads += 1;
        if (reads > failedReads) return sessionResponse(proUser);
        if (failure === "timeout") return held.promise;
        if (failure === "offline") throw new TypeError("Failed to fetch");
        return sessionResponse(null, 500);
      }) as typeof fetch;
      try {
        await restoreBrowserCloudSession({ budgetMs: failure === "timeout" ? 1 : 500 });
        expect(apiClient.isDisplayScopePending()).toBe(false);
        expect(cloudDisplayScope()).toBe(JSON.stringify([null, false, false]));
        expect(reads).toBe(failedReads);
        await browserCredentialedFetch(`${origin}/api/market/quote`);
        if (failure === "timeout") held.resolve(sessionResponse(null, 500));
        await withDeadline(recovered.promise, 2_500, "Session did not retry");
        expect(reads).toBe(failedReads + 1);
        expect(apiClient.isCookieIdentityUnavailable()).toBe(false);
        expect(cloudDisplayScope()).toBe(JSON.stringify([proUser.id, true, true]));
      } finally {
        stop();
      }
    });
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test("a same-origin get-session 401 discards the cached user without a binding header", async () => {
  await withBrowserSession(async (storage) => {
    rememberBrowserSessionUser(storage, sessionBinding, proUser);
    globalThis.fetch = (async () => sessionResponse(null, 401)) as typeof fetch;
    await restoreBrowserCloudSession();
    await apiClient.getSession();
    expect(apiClient.getCurrentUser()).toBeNull();
    expect(readBrowserSessionUser(storage, sessionBinding)).toBeNull();
    expect(apiClient.isDisplayScopePending()).toBe(false);
  });
});

class FakeBroadcastChannel {
  static peers = new Map<string, Set<FakeBroadcastChannel>>();
  onmessage: ((event: MessageEvent) => void) | null = null;
  closed = false;

  constructor(readonly name: string) {
    let group = FakeBroadcastChannel.peers.get(name);
    if (!group) {
      group = new Set();
      FakeBroadcastChannel.peers.set(name, group);
    }
    group.add(this);
  }

  postMessage(data: unknown): void {
    if (this.closed) return;
    for (const peer of FakeBroadcastChannel.peers.get(this.name) ?? []) {
      if (peer === this || peer.closed) continue;
      peer.onmessage?.({ data } as MessageEvent);
    }
  }

  close(): void {
    this.closed = true;
    FakeBroadcastChannel.peers.get(this.name)?.delete(this);
  }
}

test("browser auth sync propagates sign-in and sign-out across tabs without echoing or leaking tokens", async () => {
  FakeBroadcastChannel.peers.clear();
  const storageListeners = new Set<(event: StorageEvent) => void>();
  const fakeWindow = {
    addEventListener: (type: string, listener: (event: StorageEvent) => void) => {
      if (type === "storage") storageListeners.add(listener);
    },
    removeEventListener: (type: string, listener: (event: StorageEvent) => void) => {
      if (type === "storage") storageListeners.delete(listener);
    },
  };
  const previousBroadcastChannel = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "BroadcastChannel", { value: FakeBroadcastChannel, configurable: true });
  Object.defineProperty(globalThis, "window", { value: fakeWindow, configurable: true });

  let disposeTransport: (() => void) | undefined;
  const peerChannel = new FakeBroadcastChannel("gloomberb.web.auth-sync.v1");
  const receivedByPeer: unknown[] = [];
  peerChannel.onmessage = (event) => { receivedByPeer.push(event.data); };

  try {
    await withBrowserSession(async (storage) => {
      let signedInOnServer = false;
      globalThis.fetch = (async (url: string) => {
        const path = new URL(url).pathname;
        if (path.endsWith("/auth/sign-in/email")) {
          signedInOnServer = true;
          return Response.json({ user: proUser });
        }
        if (path.endsWith("/auth/sign-out")) {
          signedInOnServer = false;
          return Response.json({ ok: true });
        }
        if (path.endsWith("/auth/get-session")) {
          return sessionResponse(signedInOnServer ? proUser : null);
        }
        return Response.json({});
      }) as typeof fetch;

      disposeTransport = installBrowserFetchTransports();
      setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));

      // Booting signed out emits no broadcast.
      await restoreBrowserCloudSession();
      expect(receivedByPeer).toEqual([]);

      // Signing in locally broadcasts signed-in (with no secret) to other tabs.
      await apiClient.signIn("alice@example.invalid", "password123");
      expect(receivedByPeer).toHaveLength(1);
      expect(receivedByPeer[0]).toMatchObject({ type: "signed-in", userId: proUser.id });
      expect(JSON.stringify(receivedByPeer[0])).not.toContain("session_token");

      // Receiving signed-out from another tab immediately signs out this tab without echoing back.
      peerChannel.postMessage({ id: "peer-logout-1", type: "signed-out" });
      expect(apiClient.isSignedIn()).toBe(false);
      // A tab of an earlier release does not say how, which is never taken for a session that ended by itself.
      expect(apiClient.getSessionOutcome()).toBe("log-out");
      expect(apiClient.getCurrentUser()).toBeNull();
      expect(readBrowserSessionUser(storage, sessionBinding)).toBeNull();
      expect(receivedByPeer).toHaveLength(1);

      // Receiving signed-in via storage event fallback refreshes from the shared cookie without echoing back.
      signedInOnServer = true;
      const signedInEvent = { id: "peer-login-2", type: "signed-in", userId: proUser.id, authKey: `${proUser.id}:1:pro:::` };
      const recovered = Promise.withResolvers<void>();
      const stopWatch = apiClient.subscribeCurrentUser(() => {
        if (apiClient.getConfirmedDisplayUser()?.id === proUser.id) recovered.resolve();
      });
      try {
        for (const listener of storageListeners) {
          listener({ key: "gloomberb.web.auth-sync.v1", newValue: JSON.stringify(signedInEvent) } as StorageEvent);
        }
        await withDeadline(recovered.promise, 2_000, "Tab did not pick up cross-tab sign-in");
      } finally {
        stopWatch();
      }
      expect(apiClient.getCurrentUser()?.id).toBe(proUser.id);
      expect(receivedByPeer).toHaveLength(1);

      // Signing out locally broadcasts signed-out to other tabs.
      await apiClient.signOut();
      expect(receivedByPeer).toHaveLength(2);
      expect(receivedByPeer[1]).toMatchObject({ type: "signed-out", outcome: "log-out" });

      // Booting a tab that is already signed in does not emit a redundant broadcast.
      signedInOnServer = true;
      await restoreBrowserCloudSession();
      expect(apiClient.getCurrentUser()?.id).toBe(proUser.id);
      expect(receivedByPeer).toHaveLength(2);

      // Switching accounts in another tab clears the old account immediately before the new session resolves.
      const otherUser = { ...proUser, id: "other-user", username: "bob", plan: "free" as const };
      const pendingBob = Promise.withResolvers<Response>();
      globalThis.fetch = (async () => pendingBob.promise) as typeof fetch;
      peerChannel.postMessage({
        id: "peer-switch-bob",
        type: "signed-in",
        userId: otherUser.id,
        authKey: `${otherUser.id}:1:free:::`,
      });
      expect(apiClient.isSignedIn()).toBe(false);
      expect(apiClient.getCurrentUser()).toBeNull();
      const switched = Promise.withResolvers<void>();
      const stopSwitch = apiClient.subscribeCurrentUser(() => {
        if (apiClient.getConfirmedDisplayUser()?.id === otherUser.id) switched.resolve();
      });
      try {
        pendingBob.resolve(sessionResponse(otherUser));
        await withDeadline(switched.promise, 2_000, "Tab did not switch to the new account");
      } finally {
        stopSwitch();
      }
      expect(apiClient.getCurrentUser()?.id).toBe(otherUser.id);
      expect(receivedByPeer).toHaveLength(2);

      // The tab that hears from the server that the session is gone tells the others so, and they take its word.
      globalThis.fetch = (async () => sessionResponse(null)) as typeof fetch;
      await apiClient.getSession();
      expect(receivedByPeer).toHaveLength(3);
      expect(receivedByPeer[2]).toMatchObject({ type: "signed-out", outcome: "ended" });
      globalThis.fetch = (async () => sessionResponse(otherUser)) as typeof fetch;
      await apiClient.getSession();
      expect(apiClient.getSessionOutcome()).toBe("signed-in");
      peerChannel.postMessage({ id: "peer-ended", type: "signed-out", outcome: "ended" });
      expect({ user: apiClient.getCurrentUser(), outcome: apiClient.getSessionOutcome() }).toEqual({ user: null, outcome: "ended" });
    });
  } finally {
    disposeTransport?.();
    peerChannel.close();
    setHttpFetchTransport(null);
    FakeBroadcastChannel.peers.clear();
    if (previousBroadcastChannel) Object.defineProperty(globalThis, "BroadcastChannel", previousBroadcastChannel);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test.each([sessionBinding, NO_SESSION_COOKIE])("cross-tab sign-out fences an in-flight session read with binding %s", async binding => {
  FakeBroadcastChannel.peers.clear();
  const previousBroadcastChannel = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  Object.defineProperty(globalThis, "BroadcastChannel", { value: FakeBroadcastChannel, configurable: true });

  let disposeTransport: (() => void) | undefined;
  const peerChannel = new FakeBroadcastChannel("gloomberb.web.auth-sync.v1");
  const receivedByPeer: unknown[] = [];
  peerChannel.onmessage = (event) => { receivedByPeer.push(event.data); };
  const owner = new ChatController({ bindComposerToApiSession: true });

  try {
    await withBrowserSession(async (storage) => {
      owner.attachPersistence(new MemoryPluginPersistence());
      registerAccountSession(owner);

      const sessionStarted = Promise.withResolvers<void>();
      const heldSessionResponse = Promise.withResolvers<Response>();
      globalThis.fetch = (async (url: string) => {
        if (new URL(url).pathname.endsWith("/auth/get-session")) {
          sessionStarted.resolve();
          return heldSessionResponse.promise;
        }
        return Response.json({});
      }) as typeof fetch;

      storage.setItem("gloomberb.web.auth-transition.v1", JSON.stringify({ epoch: 0, active: {} }));
      disposeTransport = installBrowserFetchTransports();
      setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));

      // Fresh tab with no cached user: both user and token are null while /auth/get-session is in flight.
      const boot = restoreBrowserCloudSession({ firstVisit: true });
      await sessionStarted.promise;
      expect(apiClient.getCurrentUser()).toBeNull();
      expect(apiClient.getSessionToken()).toBeNull();

      const checked = apiClient.getSession();

      // Another tab signs out before the pre-sign-out /auth/get-session answer comes back.
      peerChannel.postMessage({ id: "peer-logout-during-boot", type: "signed-out", epoch: 0 });

      // The stale pre-sign-out response arrives afterwards and must NOT revive the signed-out account.
      heldSessionResponse.resolve(sessionResponse(proUser));
      await Promise.all([boot, checked]);

      expect(apiClient.getCurrentUser()).toBeNull();
      expect(apiClient.isSignedIn()).toBe(false);
      expect(apiClient.isDisplayScopePending()).toBe(false);
      expect(apiClient.isCookieIdentityUnavailable()).toBe(false);
      expect(readBrowserSessionUser(storage, sessionBinding)).toBeNull();
      expect(owner.getSnapshot().user).toBeNull();
      expect(receivedByPeer).toEqual([]);
    }, binding);
  } finally {
    owner.dispose();
    registerAccountSession(chatController);
    disposeTransport?.();
    peerChannel.close();
    setHttpFetchTransport(null);
    FakeBroadcastChannel.peers.clear();
    if (previousBroadcastChannel) Object.defineProperty(globalThis, "BroadcastChannel", previousBroadcastChannel);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
  }
});

test("settled guest sign-in body failure plus inconclusive recovery keeps cookie unresolved and retries until confirmed", async () => {
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
    realSetTimeout(fn, typeof delay === "number" && delay >= 500 && delay <= 2_000 ? 20 : delay, ...args)) as typeof setTimeout;
  try {
    await withBrowserSession(async () => {
      let browserCookieUser: typeof proUser | null = null;
      let sessionCalls = 0;
      const nonAuthLog: Array<{
        path: string;
        credentials: RequestCredentials | undefined;
        cookieUserSent: string | null;
        uiUser: string | null;
      }> = [];
      const socketOpens: Array<{ cookieUserSent: string | null; uiUser: string | null }> = [];
      const retryReady = Promise.withResolvers<void>();
      let allowRetrySuccess = false;

      globalThis.fetch = (async (url: string, init: RequestInit) => {
        const path = new URL(url).pathname;
        if (path.endsWith("/auth/get-session")) {
          sessionCalls += 1;
          if (sessionCalls === 1) return sessionResponse(null);
          if (sessionCalls === 2) return sessionResponse(null, 500);
          if (!allowRetrySuccess) return sessionResponse(null, 500);
          retryReady.resolve();
          return sessionResponse(browserCookieUser);
        }
        if (path.endsWith("/auth/sign-in/email")) {
          // Response headers install Alice's cookie before the response body stream fails.
          browserCookieUser = proUser;
          const brokenBody = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.error(new TypeError("Truncated response body"));
            },
          });
          return new Response(brokenBody, { status: 200, headers: { "content-type": "application/json" } });
        }
        nonAuthLog.push({
          path,
          credentials: init.credentials,
          cookieUserSent: init.credentials === "include" ? (browserCookieUser?.id ?? null) : null,
          uiUser: apiClient.getCurrentUser()?.id ?? null,
        });
        return Response.json({});
      }) as typeof fetch;

      const sockets = installTestWebSocket();
      const BaseSocket = globalThis.WebSocket;
      class RecordingWebSocket extends BaseSocket {
        constructor(url: string) {
          super(url);
          socketOpens.push({
            cookieUserSent: browserCookieUser?.id ?? null,
            uiUser: apiClient.getCurrentUser()?.id ?? null,
          });
        }
      }
      globalThis.WebSocket = RecordingWebSocket as unknown as typeof WebSocket;

      let unsubscribeQuotes: (() => void) | undefined;
      try {
        await withDeadline(restoreBrowserCloudSession({ firstVisit: false }), 500, "Settled guest boot did not finish");
        expect(apiClient.isCookieIdentityUnresolved()).toBe(false);
        expect(apiClient.isCookieIdentityUnavailable()).toBe(false);

        unsubscribeQuotes = apiClient.subscribeQuotes([{ symbol: "NVDA", exchange: "NASDAQ" }], () => {});
        expect(sockets).toHaveLength(1);
        expect(sockets[0]!.closeCalls).toBe(0);

        // Sign-in installs cookie in headers, body fails, and immediate recovery /auth/get-session returns 500.
        await expect(apiClient.signIn("alice@example.invalid", "password123")).rejects.toThrow("Truncated response body");

        expect(apiClient.isChangingSession()).toBe(false);
        expect(apiClient.getCurrentUser()).toBeNull();
        expect(apiClient.isCookieIdentityUnavailable()).toBe(true);
        expect(apiClient.isCookieIdentityUnresolved()).toBe(true);
        expect(sessionCalls).toBeGreaterThanOrEqual(2);
        // Guest socket stays torn down and does not reopen with the unconfirmed cookie.
        expect(sockets).toHaveLength(1);
        expect(sockets[0]!.closeCalls).toBe(1);

        // Non-auth fetches must keep omitting cookies while recovery is inconclusive.
        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
        expect(nonAuthLog.at(-1)).toMatchObject({ path: "/api/market/quote", credentials: "omit", cookieUserSent: null });
        apiClient.syncSocket();
        expect(sockets).toHaveLength(1);

        // Once the scheduled revalidation retry succeeds, Alice confirms, socket opens, and cookies resume.
        const recovered = Promise.withResolvers<void>();
        const stopWatch = apiClient.subscribeCurrentUser(() => {
          if (apiClient.getConfirmedDisplayUser()?.id === proUser.id && !apiClient.isCookieIdentityUnresolved()) {
            recovered.resolve();
          }
        });
        try {
          allowRetrySuccess = true;
          await withDeadline(recovered.promise, 2_500, "Scheduled revalidation retry did not recover signed-in user");
        } finally {
          stopWatch();
        }

        await retryReady.promise;
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);
        expect(apiClient.isCookieIdentityUnavailable()).toBe(false);
        expect(apiClient.isCookieIdentityUnresolved()).toBe(false);
        expect(sockets).toHaveLength(2);
        expect(socketOpens.at(-1)).toEqual({ cookieUserSent: proUser.id, uiUser: proUser.id });

        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
        expect(nonAuthLog.at(-1)).toMatchObject({ credentials: "include", cookieUserSent: proUser.id, uiUser: proUser.id });
        expect(nonAuthLog.filter((entry) => entry.cookieUserSent !== null && entry.uiUser === null)).toEqual([]);
        expect(socketOpens.filter((entry) => entry.cookieUserSent !== null && entry.uiUser === null)).toEqual([]);
      } finally {
        unsubscribeQuotes?.();
      }
    }, NO_SESSION_COOKIE);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test.each(["succeeds", "inconclusive-recovery"] as const)("signed-in tab does not open a new WebSocket handshake under a replacement cookie during a held A -> B transition (%s)", async (mode) => {
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
    realSetTimeout(fn, typeof delay === "number" && delay >= 500 && delay <= 2_000 ? 20 : delay, ...args)) as typeof setTimeout;
  try {
    await withBrowserSession(async () => {
      const userB = { ...proUser, id: "user-b", username: "bob", plan: "free" as const, effectivePlan: "free" as const, tier: "free" as const };
      let browserCookieUser: typeof proUser = proUser;
      let sessionCalls = 0;
      let allowRetrySuccess = false;
      const signInHeadersReceived = Promise.withResolvers<void>();
      let releaseSignInBody: (() => void) | undefined;
      const nonAuthLog: Array<{ credentials: RequestCredentials | undefined; cookieUserSent: string | null; uiUser: string | null }> = [];
      const socketOpens: Array<{ cookieUserSent: string | null; uiUser: string | null }> = [];

      globalThis.fetch = (async (url: string, init: RequestInit) => {
        const path = new URL(url).pathname;
        if (path.endsWith("/auth/get-session")) {
          sessionCalls += 1;
          if (sessionCalls === 1) return sessionResponse(proUser);
          if (sessionCalls === 2) return sessionResponse(null, 500);
          if (!allowRetrySuccess) return sessionResponse(null, 500);
          return sessionResponse(browserCookieUser);
        }
        if (path.endsWith("/auth/sign-in/email")) {
          // Headers install B's cookie in the browser jar before the response body settles.
          browserCookieUser = userB;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              releaseSignInBody = () => {
                releaseSignInBody = undefined;
                if (mode === "succeeds") {
                  controller.enqueue(new TextEncoder().encode(JSON.stringify({ user: userB })));
                  controller.close();
                } else {
                  controller.error(new TypeError("Connection reset during body"));
                }
              };
              signInHeadersReceived.resolve();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "application/json", [SESSION_BINDING_HEADER]: sessionBinding },
          });
        }
        nonAuthLog.push({
          credentials: init.credentials,
          cookieUserSent: init.credentials === "include" ? browserCookieUser.id : null,
          uiUser: apiClient.getCurrentUser()?.id ?? null,
        });
        return Response.json({});
      }) as typeof fetch;

      const sockets = installTestWebSocket(0);
      const BaseSocket = globalThis.WebSocket;
      class RecordingWebSocket extends BaseSocket {
        constructor(url: string) {
          super(url);
          socketOpens.push({
            cookieUserSent: browserCookieUser.id,
            uiUser: apiClient.getCurrentUser()?.id ?? null,
          });
        }
      }
      globalThis.WebSocket = RecordingWebSocket as unknown as typeof WebSocket;

      let unsubscribeA: (() => void) | undefined;
      let unsubscribeExtra: (() => void) | undefined;
      try {
        await withDeadline(restoreBrowserCloudSession(), 500, "Account A boot did not finish");
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);

        unsubscribeA = apiClient.subscribeQuotes([{ symbol: "NVDA", exchange: "NASDAQ" }], () => {});
        expect(sockets).toHaveLength(1);
        sockets[0]!.open();
        expect(socketOpens).toEqual([{ cookieUserSent: proUser.id, uiUser: proUser.id }]);

        // Start switching A -> B and hold after response headers install B's cookie.
        const pendingSignIn = apiClient.signIn("bob@example.invalid", "password123");
        await signInHeadersReceived.promise;
        expect(apiClient.isChangingSession()).toBe(true);
        expect(apiClient.getCurrentUser()?.id).toBe(proUser.id);
        // Existing established A socket stays alive until disconnect.
        expect(sockets[0]!.closeCalls).toBe(0);

        // A's socket drops while B's cookie is already in the browser jar and B's body is still held.
        sockets[0]!.closeWith({ code: 1006, reason: "Abnormal closure" });
        await Bun.sleep(40);
        // No reconnect handshake may open under B's cookie while UI still holds A.
        expect(sockets).toHaveLength(1);

        // Adding another subscription or calling syncSocket during the transition also opens no socket.
        unsubscribeExtra = apiClient.subscribeQuotes([{ symbol: "AAPL", exchange: "NASDAQ" }], () => {});
        apiClient.syncSocket();
        expect(sockets).toHaveLength(1);

        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
        expect(nonAuthLog.at(-1)).toEqual({ credentials: "omit", cookieUserSent: null, uiUser: proUser.id });

        if (mode === "succeeds") {
          releaseSignInBody?.();
          await expect(pendingSignIn).resolves.toMatchObject({ id: userB.id });
        } else {
          releaseSignInBody?.();
          await expect(pendingSignIn).rejects.toThrow("Connection reset during body");
          // Recovery /auth/get-session also failed (500): cookie stays unavailable and reconnect remains blocked.
          expect(apiClient.isChangingSession()).toBe(false);
          expect(apiClient.isCookieIdentityUnavailable()).toBe(true);
          expect(sockets).toHaveLength(1);
          apiClient.syncSocket();
          expect(sockets).toHaveLength(1);
          await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
          expect(nonAuthLog.at(-1)).toEqual({ credentials: "omit", cookieUserSent: null, uiUser: proUser.id });

          const recoveredB = Promise.withResolvers<void>();
          const stopWatch = apiClient.subscribeCurrentUser(() => {
            if (apiClient.getConfirmedDisplayUser()?.id === userB.id && !apiClient.isCookieIdentityUnavailable()) {
              recoveredB.resolve();
            }
          });
          try {
            allowRetrySuccess = true;
            await withDeadline(recoveredB.promise, 2_500, "Retry recovery did not confirm B");
          } finally {
            stopWatch();
          }
        }

        // Once B is confirmed, a fresh WebSocket opens under B and non-auth fetches resume credentials.
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userB.id);
        expect(apiClient.isCookieIdentityUnavailable()).toBe(false);
        expect(sockets).toHaveLength(2);
        expect(socketOpens).toEqual([
          { cookieUserSent: proUser.id, uiUser: proUser.id },
          { cookieUserSent: userB.id, uiUser: userB.id },
        ]);

        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
        expect(nonAuthLog.at(-1)).toEqual({ credentials: "include", cookieUserSent: userB.id, uiUser: userB.id });
        expect(socketOpens.filter((entry) => entry.cookieUserSent !== entry.uiUser)).toEqual([]);
        expect(nonAuthLog.filter((entry) => entry.cookieUserSent !== null && entry.cookieUserSent !== entry.uiUser)).toEqual([]);
      } finally {
        releaseSignInBody?.();
        unsubscribeExtra?.();
        unsubscribeA?.();
      }
    });
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test.each(["retry-sign-out-succeeds", "get-session-confirms-cookie"] as const)(
  "failed browser sign-out before response headers fences fetch credentials and market sockets until server confirms cookie state (%s)",
  async (recovery) => {
    await withBrowserSession(async () => {
      const channels = new Map<string, Set<{ onmessage: ((event: MessageEvent) => void) | null }>>();
      const previousBroadcastChannel = globalThis.BroadcastChannel;
      class TestBroadcastChannel {
        onmessage: ((event: MessageEvent) => void) | null = null;
        constructor(private readonly name: string) {
          let peers = channels.get(name);
          if (!peers) {
            peers = new Set();
            channels.set(name, peers);
          }
          peers.add(this);
        }
        postMessage(data: unknown): void {
          for (const peer of channels.get(this.name) ?? []) {
            if (peer !== this) peer.onmessage?.({ data } as MessageEvent);
          }
        }
        close(): void {
          channels.get(this.name)?.delete(this);
        }
      }
      globalThis.BroadcastChannel = TestBroadcastChannel as unknown as typeof BroadcastChannel;

      let browserCookieUser: typeof proUser | null = proUser;
      let sessionCalls = 0;
      let failSignOut = true;
      const peerEvents: unknown[] = [];
      const nonAuthLog: Array<{ credentials: RequestCredentials | undefined; cookieUserSent: string | null; uiUser: string | null }> = [];
      const socketOpens: Array<{ cookieUserSent: string | null; uiUser: string | null }> = [];

      globalThis.fetch = (async (url: string, init: RequestInit) => {
        const path = new URL(url).pathname;
        if (path.endsWith("/auth/get-session")) {
          sessionCalls += 1;
          return sessionResponse(browserCookieUser);
        }
        if (path.endsWith("/auth/sign-out")) {
          if (failSignOut) {
            throw new TypeError("Failed to fetch");
          }
          browserCookieUser = null;
          return Response.json({ success: true });
        }
        nonAuthLog.push({
          credentials: init.credentials,
          cookieUserSent: init.credentials === "include" ? (browserCookieUser?.id ?? null) : null,
          uiUser: apiClient.getCurrentUser()?.id ?? null,
        });
        return Response.json({});
      }) as typeof fetch;

      const sockets = installTestWebSocket(0);
      const BaseSocket = globalThis.WebSocket;
      class RecordingWebSocket extends BaseSocket {
        constructor(url: string) {
          super(url);
          socketOpens.push({
            cookieUserSent: browserCookieUser?.id ?? null,
            uiUser: apiClient.getCurrentUser()?.id ?? null,
          });
        }
      }
      globalThis.WebSocket = RecordingWebSocket as unknown as typeof WebSocket;

      const peerChannel = new TestBroadcastChannel("gloomberb.web.auth-sync.v1");
      peerChannel.onmessage = (event) => {
        peerEvents.push(event.data);
      };

      let disposeTransport: (() => void) | undefined;
      let unsubscribeA: (() => void) | undefined;
      let unsubscribeExtra: (() => void) | undefined;
      try {
        disposeTransport = installBrowserFetchTransports();
        setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));

        await withDeadline(restoreBrowserCloudSession(), 500, "Account A boot did not finish");
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);
        expect(sessionCalls).toBe(1);

        unsubscribeA = apiClient.subscribeQuotes([{ symbol: "NVDA", exchange: "NASDAQ" }], () => {});
        expect(sockets).toHaveLength(1);
        sockets[0]!.open();
        expect(socketOpens).toEqual([{ cookieUserSent: proUser.id, uiUser: proUser.id }]);

        // Sign-out fails before response headers: browser still holds A's HttpOnly cookie.
        await expect(apiClient.signOut()).rejects.toThrow();
        expect(apiClient.getCurrentUser()).toBeNull();
        expect(apiClient.getVerifiedSessionIdentity()).toBeNull();
        expect(apiClient.isChangingSession()).toBe(false);
        expect(apiClient.isCookieIdentityUnresolved()).toBe(true);
        expect(sessionCalls).toBe(1);
        // Existing socket is torn down and no new guest socket opens under A's stale cookie.
        expect(sockets).toHaveLength(1);
        expect(sockets[0]!.closeCalls).toBe(1);
        expect(peerEvents).toEqual([]);

        // Non-auth fetches omit credentials and additional market subscriptions stay fenced.
        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
        expect(nonAuthLog.at(-1)).toEqual({ credentials: "omit", cookieUserSent: null, uiUser: null });
        unsubscribeExtra = apiClient.subscribeQuotes([{ symbol: "AAPL", exchange: "NASDAQ" }], () => {});
        apiClient.syncSocket();
        expect(sockets).toHaveLength(1);

        if (recovery === "retry-sign-out-succeeds") {
          failSignOut = false;
          await apiClient.signOut();
          expect(apiClient.getCurrentUser()).toBeNull();
          expect(apiClient.isCookieIdentityUnresolved()).toBe(false);
          expect(sockets).toHaveLength(2);
          expect(socketOpens.at(-1)).toEqual({ cookieUserSent: null, uiUser: null });
          expect(peerEvents).toEqual([expect.objectContaining({ type: "signed-out", outcome: "log-out" })]);

          await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
          expect(nonAuthLog.at(-1)).toEqual({ credentials: "include", cookieUserSent: null, uiUser: null });
        } else {
          await apiClient.getSession();
          expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);
          expect(apiClient.isCookieIdentityUnresolved()).toBe(false);
          expect(sockets).toHaveLength(2);
          expect(socketOpens.at(-1)).toEqual({ cookieUserSent: proUser.id, uiUser: proUser.id });

          await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
          expect(nonAuthLog.at(-1)).toEqual({ credentials: "include", cookieUserSent: proUser.id, uiUser: proUser.id });
        }

        expect(socketOpens.filter((entry) => entry.cookieUserSent !== entry.uiUser)).toEqual([]);
        expect(nonAuthLog.filter((entry) => entry.cookieUserSent !== null && entry.cookieUserSent !== entry.uiUser)).toEqual([]);
      } finally {
        unsubscribeExtra?.();
        unsubscribeA?.();
        disposeTransport?.();
        peerChannel.close();
        globalThis.BroadcastChannel = previousBroadcastChannel;
      }
    });
  },
);

test("connecting WebSocket handshake is retired when an A -> B cookie transition starts and ignores late open or messages", async () => {
  await withBrowserSession(async () => {
    const userB = { ...proUser, id: "user-b", username: "bob", plan: "free" as const, effectivePlan: "free" as const, tier: "free" as const };
    let browserCookieUser: typeof proUser = proUser;
    const signInHeadersReceived = Promise.withResolvers<void>();
    let releaseSignInBody: (() => void) | undefined;
    const socketOpens: Array<{ cookieUserSent: string | null; uiUser: string | null }> = [];
    const receivedQuotes: Array<{ symbol: string; price: number }> = [];

    globalThis.fetch = (async (url: string) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/auth/get-session")) return sessionResponse(browserCookieUser);
      if (path.endsWith("/auth/sign-in/email")) {
        browserCookieUser = userB;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            releaseSignInBody = () => {
              releaseSignInBody = undefined;
              controller.enqueue(new TextEncoder().encode(JSON.stringify({ user: userB })));
              controller.close();
            };
            signInHeadersReceived.resolve();
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
      }
      return Response.json({});
    }) as typeof fetch;

    const sockets = installTestWebSocket(0);
    const BaseSocket = globalThis.WebSocket;
    class RecordingWebSocket extends BaseSocket {
      constructor(url: string) {
        super(url);
        socketOpens.push({
          cookieUserSent: browserCookieUser.id,
          uiUser: apiClient.getCurrentUser()?.id ?? null,
        });
      }
    }
    globalThis.WebSocket = RecordingWebSocket as unknown as typeof WebSocket;

    let unsubscribeA: (() => void) | undefined;
    try {
      await withDeadline(restoreBrowserCloudSession(), 500, "Account A boot did not finish");
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);

      // Handshake starts while A is signed in, but stays CONNECTING (readyState 0).
      unsubscribeA = apiClient.subscribeQuotes([{ symbol: "NVDA", exchange: "NASDAQ" }], (target, quote) => {
        receivedQuotes.push({ symbol: target.symbol, price: quote.price });
      });
      expect(sockets).toHaveLength(1);
      expect(sockets[0]!.readyState).toBe(0);
      expect(sockets[0]!.closeCalls).toBe(0);

      // Start A -> B sign-in: the fence must immediately retire the CONNECTING handshake.
      const pendingSignIn = apiClient.signIn("bob@example.invalid", "password123");
      await signInHeadersReceived.promise;
      expect(apiClient.isChangingSession()).toBe(true);
      expect(apiClient.getCurrentUser()?.id).toBe(proUser.id);
      expect(sockets[0]!.closeCalls).toBe(1);

      // A late open or frame from the retired handshake after B's cookie landed must not replay or dispatch.
      sockets[0]!.open();
      sockets[0]!.receive({ type: "ready", user: userB, features: [] });
      sockets[0]!.receive({
        type: "market.quote",
        symbol: "NVDA",
        exchange: "NASDAQ",
        quote: { symbol: "NVDA", price: 999, change: 1, changePercent: 0.1 },
      });
      expect(sockets[0]!.sent).toEqual([]);
      expect(receivedQuotes).toEqual([]);
      expect(apiClient.getCurrentUser()?.id).toBe(proUser.id);
      expect(sockets).toHaveLength(1);

      // Once B confirms, a fresh socket opens under B, replays subscriptions, and delivers quotes.
      releaseSignInBody?.();
      await expect(pendingSignIn).resolves.toMatchObject({ id: userB.id });
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userB.id);
      expect(sockets).toHaveLength(2);
      expect(socketOpens).toEqual([
        { cookieUserSent: proUser.id, uiUser: proUser.id },
        { cookieUserSent: userB.id, uiUser: userB.id },
      ]);

      sockets[1]!.open();
      expect(sockets[1]!.sent).toContainEqual(expect.objectContaining({ type: "market.subscribe" }));
      sockets[1]!.receive({
        type: "market.quote",
        symbol: "NVDA",
        exchange: "NASDAQ",
        quote: { symbol: "NVDA", price: 150, change: 2, changePercent: 1.3 },
      });
      expect(receivedQuotes).toEqual([{ symbol: "NVDA", price: 150 }]);
    } finally {
      releaseSignInBody?.();
      unsubscribeA?.();
    }
  });
});

test("browser XHR uploads fail closed without hitting the wire after failed sign-out and during A -> B switches until confirmed", async () => {
  await withBrowserSession(async () => {
    const userB = { ...proUser, id: "user-b", username: "bob", plan: "free" as const, effectivePlan: "free" as const, tier: "free" as const };
    const channels = new Map<string, Set<{ onmessage: ((event: MessageEvent) => void) | null }>>();
    const previousBroadcastChannel = globalThis.BroadcastChannel;
    const previousXhr = (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
    class TestBroadcastChannel {
      onmessage: ((event: MessageEvent) => void) | null = null;
      constructor(private readonly name: string) {
        let peers = channels.get(name);
        if (!peers) {
          peers = new Set();
          channels.set(name, peers);
        }
        peers.add(this);
      }
      postMessage(data: unknown): void {
        for (const peer of channels.get(this.name) ?? []) {
          if (peer !== this) peer.onmessage?.({ data } as MessageEvent);
        }
      }
      close(): void {
        channels.get(this.name)?.delete(this);
      }
    }
    globalThis.BroadcastChannel = TestBroadcastChannel as unknown as typeof BroadcastChannel;

    let browserCookieUser: typeof proUser | null = proUser;
    let failSignOut = false;
    let holdReplacementSession: ReturnType<typeof Promise.withResolvers<Response>> | null = null;
    const signInHeadersReceived = Promise.withResolvers<void>();
    let releaseSignInBody: (() => void) | undefined;
    const proxyLog: Array<{ credentials: RequestCredentials | undefined; cookieUserSent: string | null }> = [];
    const xhrLog: Array<{
      url: string;
      withCredentials: boolean;
      cookieUserSent: string | null;
      uiUser: string | null;
    }> = [];

    // Models real browser same-origin XHR behavior: same-origin requests ALWAYS carry
    // the browser's HttpOnly cookie even when `withCredentials` is false.
    class RecordingXmlHttpRequest {
      withCredentials = false;
      status = 200;
      statusText = "OK";
      responseText = "";
      upload: { onprogress: ((event: ProgressEvent) => void) | null } = { onprogress: null };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      private url = "";
      open(_method: string, url: string): void {
        this.url = url;
      }
      setRequestHeader(_name: string, _value: string): void {}
      getAllResponseHeaders(): string {
        return "content-type: application/json\r\n";
      }
      abort(): void {
        this.onabort?.();
      }
      send(_body: unknown): void {
        xhrLog.push({
          url: this.url,
          withCredentials: this.withCredentials,
          cookieUserSent: browserCookieUser?.id ?? null,
          uiUser: apiClient.getCurrentUser()?.id ?? null,
        });
        this.responseText = JSON.stringify({
          id: `att-${xhrLog.length}`,
          url: `https://cdn.gloom.test/att-${xhrLog.length}.png`,
          contentType: "image/png",
          byteSize: 4,
          width: 1,
          height: 1,
        });
        queueMicrotask(() => this.onload?.());
      }
    }
    (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = RecordingXmlHttpRequest;

    globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
      if (url === "/http-proxy") {
        proxyLog.push({
          credentials: init.credentials,
          cookieUserSent: init.credentials === "include" ? (browserCookieUser?.id ?? null) : null,
        });
        return Response.json({ status: 200, headers: { "content-type": "application/json" }, body: btoa("{}") });
      }
      const path = new URL(url, origin).pathname;
      if (path.endsWith("/auth/get-session")) {
        if (holdReplacementSession) return holdReplacementSession.promise;
        return sessionResponse(browserCookieUser);
      }
      if (path.endsWith("/auth/sign-out")) {
        if (failSignOut) throw new TypeError("Failed to fetch");
        browserCookieUser = null;
        return Response.json({ success: true });
      }
      if (path.endsWith("/auth/sign-in/email")) {
        browserCookieUser = userB;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            releaseSignInBody = () => {
              releaseSignInBody = undefined;
              controller.enqueue(new TextEncoder().encode(JSON.stringify({ user: userB })));
              controller.close();
            };
            signInHeadersReceived.resolve();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "application/json", [SESSION_BINDING_HEADER]: sessionBinding },
        });
      }
      return Response.json({});
    }) as typeof fetch;

    const peerChannel = new TestBroadcastChannel("gloomberb.web.auth-sync.v1");
    const sampleUpload = { name: "chart.png", type: "image/png", data: new Uint8Array([1, 2, 3, 4]) };
    let disposeTransport: (() => void) | undefined;

    try {
      disposeTransport = installBrowserFetchTransports();
      setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));

      await withDeadline(restoreBrowserCloudSession(), 500, "Account A boot did not finish");
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);

      // Baseline: confirmed A can upload and /http-proxy includes credentials.
      await expect(apiClient.uploadChatAttachment("general", sampleUpload)).resolves.toMatchObject({ id: "att-1" });
      expect(xhrLog).toHaveLength(1);
      expect(xhrLog[0]).toMatchObject({ withCredentials: true, cookieUserSent: proUser.id, uiUser: proUser.id });
      await httpFetch("https://api.fda.gov/drug/event.json");
      expect(proxyLog.at(-1)).toEqual({ credentials: "include", cookieUserSent: proUser.id });

      // 1) Failed sign-out before headers leaves A's HttpOnly cookie in the browser while UI is cleared.
      failSignOut = true;
      await expect(apiClient.signOut()).rejects.toThrow();
      expect(apiClient.getCurrentUser()).toBeNull();
      expect(apiClient.isCookieIdentityUnresolved()).toBe(true);

      await expect(apiClient.uploadChatAttachment("general", sampleUpload)).rejects.toBeInstanceOf(ApiRequestError);
      expect(xhrLog).toHaveLength(1);
      await httpFetch("https://api.fda.gov/drug/event.json");
      expect(proxyLog.at(-1)).toEqual({ credentials: "omit", cookieUserSent: null });

      // Recovering A via getSession re-opens uploads under confirmed A.
      await apiClient.getSession();
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);
      await expect(apiClient.uploadChatAttachment("general", sampleUpload)).resolves.toMatchObject({ id: "att-2" });
      expect(xhrLog).toHaveLength(2);
      expect(xhrLog[1]).toMatchObject({ withCredentials: true, cookieUserSent: proUser.id, uiUser: proUser.id });

      // 2) Local A -> B sign-in whose response headers already replaced the browser cookie with B.
      const pendingSignIn = apiClient.signIn("bob@example.invalid", "password123");
      await signInHeadersReceived.promise;
      expect(apiClient.isChangingSession()).toBe(true);
      expect(apiClient.getCurrentUser()?.id).toBe(proUser.id);

      await expect(apiClient.uploadChatAttachment("general", sampleUpload)).rejects.toBeInstanceOf(ApiRequestError);
      expect(xhrLog).toHaveLength(2);
      await httpFetch("https://api.fda.gov/drug/event.json");
      expect(proxyLog.at(-1)).toEqual({ credentials: "omit", cookieUserSent: null });

      releaseSignInBody?.();
      await expect(pendingSignIn).resolves.toMatchObject({ id: userB.id });
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userB.id);
      await expect(apiClient.uploadChatAttachment("general", sampleUpload)).resolves.toMatchObject({ id: "att-3" });
      expect(xhrLog).toHaveLength(3);
      expect(xhrLog[2]).toMatchObject({ withCredentials: true, cookieUserSent: userB.id, uiUser: userB.id });

      // 3) Cross-tab B -> A peer switch: cookie is already A while this tab is still confirming A.
      browserCookieUser = proUser;
      holdReplacementSession = Promise.withResolvers<Response>();
      peerChannel.postMessage({
        id: "peer-switch-to-a",
        type: "signed-in",
        userId: proUser.id,
        authKey: `${proUser.id}:1:pro::pro:`,
      });
      expect(apiClient.getCurrentUser()).toBeNull();
      expect(apiClient.isCookieIdentityUnresolved()).toBe(true);

      await expect(apiClient.uploadChatAttachment("general", sampleUpload)).rejects.toBeInstanceOf(ApiRequestError);
      expect(xhrLog).toHaveLength(3);
      await httpFetch("https://api.fda.gov/drug/event.json");
      expect(proxyLog.at(-1)).toEqual({ credentials: "omit", cookieUserSent: null });

      const confirmed = Promise.withResolvers<void>();
      const stopConfirm = apiClient.subscribeCurrentUser(() => {
        if (apiClient.getConfirmedDisplayUser()?.id === proUser.id) confirmed.resolve();
      });
      try {
        holdReplacementSession.resolve(sessionResponse(proUser));
        holdReplacementSession = null;
        await withDeadline(confirmed.promise, 500, "Peer switch to A did not confirm");
      } finally {
        stopConfirm();
      }

      await expect(apiClient.uploadChatAttachment("general", sampleUpload)).resolves.toMatchObject({ id: "att-4" });
      expect(xhrLog).toHaveLength(4);
      expect(xhrLog[3]).toMatchObject({ withCredentials: true, cookieUserSent: proUser.id, uiUser: proUser.id });
      await httpFetch("https://api.fda.gov/drug/event.json");
      expect(proxyLog.at(-1)).toEqual({ credentials: "include", cookieUserSent: proUser.id });

      // No XHR or /http-proxy call ever sent a mismatched or unconfirmed cookie on the wire.
      expect(xhrLog.filter((entry) => entry.cookieUserSent !== entry.uiUser)).toEqual([]);
    } finally {
      releaseSignInBody?.();
      holdReplacementSession?.resolve(sessionResponse(browserCookieUser));
      disposeTransport?.();
      setCloudApiUploadTransport(null);
      setHttpFetchTransport(null);
      peerChannel.close();
      globalThis.BroadcastChannel = previousBroadcastChannel;
      if (previousXhr === undefined) Reflect.deleteProperty(globalThis, "XMLHttpRequest");
      else (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = previousXhr;
    }
  });
});

test("stale device-token retries cannot plant cookies or bypass pending/settled fences while intentional bootstrap still works", async () => {
  FakeBroadcastChannel.peers.clear();
  const previousBroadcastChannel = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  Object.defineProperty(globalThis, "BroadcastChannel", { value: FakeBroadcastChannel, configurable: true });

  const peerChannel = new FakeBroadcastChannel("gloomberb.web.auth-sync.v1");
  let disposeTransport: (() => void) | undefined;

  try {
    await withBrowserSession(async () => {
      const userB = { ...proUser, id: "user-b", username: "bob", plan: "free" as const, effectivePlan: "free" as const, tier: "free" as const };
      const userC = { ...proUser, id: "user-c", username: "cara", plan: "pro" as const, effectivePlan: "pro" as const, tier: "pro" as const };
      const plantedCookies: string[] = [];
      Object.defineProperty(document, "cookie", {
        configurable: true,
        get() { return plantedCookies.join("; "); },
        set(value: string) { plantedCookies.push(value); },
      });
      Object.defineProperty(location, "protocol", { value: "https:", configurable: true });

      let browserCookieUser: typeof proUser | null = proUser;
      let holdReplacementSession: ReturnType<typeof Promise.withResolvers<Response>> | null = null;
      const firstQuoteStarted = Promise.withResolvers<void>();
      const firstQuoteAttempt = Promise.withResolvers<Response>();
      const retryQuoteSent = Promise.withResolvers<void>();
      let quoteCalls = 0;
      const quoteLog: Array<{ fresh: boolean; credentials: RequestCredentials | undefined; cookieUserSent: string | null }> = [];
      const sessionLog: Array<{ credentials: RequestCredentials | undefined }> = [];

      globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
        const path = new URL(url, origin).pathname;
        if (path.endsWith("/auth/get-session")) {
          sessionLog.push({ credentials: init.credentials });
          if (holdReplacementSession) return holdReplacementSession.promise;
          return sessionResponse(browserCookieUser);
        }
        if (path.endsWith("/market/quote")) {
          quoteCalls += 1;
          quoteLog.push({
            fresh: init.keepalive === false,
            credentials: init.credentials,
            cookieUserSent: init.credentials === "include" ? (browserCookieUser?.id ?? null) : null,
          });
          if (quoteCalls === 1) {
            firstQuoteStarted.resolve();
            return firstQuoteAttempt.promise;
          }
          if (quoteCalls === 2) retryQuoteSent.resolve();
          return Response.json({ symbol: "NVDA", price: 120 });
        }
        return Response.json({});
      }) as typeof fetch;

      disposeTransport = installBrowserFetchTransports();
      setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));

      // Account A installs a device token and confirms via get-session.
      apiClient.setSessionToken("device-token-a");
      apiClient.restoreCachedUser(proUser);
      await apiClient.getSession();
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);
      expect(plantedCookies.some((entry) => entry.includes("device-token-a"))).toBe(true);

      // Start a repeatable GET under A (request headers capture Cookie: ...=device-token-a).
      const pendingRead = apiClient.requestJson<{ symbol: string; price: number }>("/market/quote?symbol=NVDA");
      await firstQuoteStarted.promise;
      expect(quoteCalls).toBe(1);

      // Peer tab switches to B, clearing A's token and leaving this tab in pending cookie identity.
      plantedCookies.length = 0;
      browserCookieUser = userB;
      holdReplacementSession = Promise.withResolvers<Response>();
      peerChannel.postMessage({
        id: "peer-switch-clears-device-token",
        type: "signed-in",
        userId: userB.id,
        authKey: `${userB.id}:1:free:free:free:`,
      });
      expect(apiClient.getSessionToken()).toBeNull();
      expect(apiClient.isCookieHandshakeBlocked()).toBe(true);

      // First try drops after the A -> B switch -> sendRead must NOT retry across session scopes or plant stale device-token-a.
      firstQuoteAttempt.reject(new TypeError("Failed to fetch"));
      await expect(pendingRead).rejects.toThrow();

      expect(quoteCalls).toBe(1);
      expect(plantedCookies).toEqual([]);
      expect(quoteLog).toHaveLength(1);

      // Even after B confirms and identity returns to ready, a stale device-token-a header must not plant or include B's cookie.
      const confirmedB = Promise.withResolvers<void>();
      const stopB = apiClient.subscribeCurrentUser(() => {
        if (apiClient.getConfirmedDisplayUser()?.id === userB.id) confirmedB.resolve();
      });
      try {
        holdReplacementSession.resolve(sessionResponse(userB));
        holdReplacementSession = null;
        await withDeadline(confirmedB.promise, 500, "Peer switch to B did not confirm");
      } finally {
        stopB();
      }
      expect(apiClient.isCookieHandshakeBlocked()).toBe(false);
      await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`, {
        headers: { Cookie: "__Secure-gloomberb.session_token=device-token-a; gloomberb.session_token=device-token-a" },
      });
      expect(plantedCookies).toEqual([]);
      expect(quoteLog.at(-1)).toEqual({ fresh: false, credentials: "omit", cookieUserSent: null });

      // Intentional device-token bootstrap while identity is pending: non-auth stays fenced, get-session plants and confirms.
      apiClient.setSessionToken(null, { cookieIdentity: "pending" });
      apiClient.setSessionToken("device-token-c");
      browserCookieUser = userC;
      expect(apiClient.isCookieHandshakeBlocked()).toBe(true);

      await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`, {
        headers: { Cookie: "__Secure-gloomberb.session_token=device-token-c; gloomberb.session_token=device-token-c" },
      });
      expect(plantedCookies).toEqual([]);
      expect(quoteLog.at(-1)).toEqual({ fresh: false, credentials: "omit", cookieUserSent: null });

      await apiClient.getSession();
      expect(plantedCookies.some((entry) => entry.includes("device-token-c"))).toBe(true);
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userC.id);
      expect(apiClient.isCookieHandshakeBlocked()).toBe(false);
      expect(sessionLog.at(-1)).toEqual({ credentials: "include" });
    });
  } finally {
    disposeTransport?.();
    setCloudApiUploadTransport(null);
    setHttpFetchTransport(null);
    peerChannel.close();
    FakeBroadcastChannel.peers.clear();
    if (previousBroadcastChannel) Object.defineProperty(globalThis, "BroadcastChannel", previousBroadcastChannel);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
  }
});

test("cached display user boot fences API fetch, /http-proxy, XHR, and WebSockets until get-session verifies the cookie", async () => {
  const previousXhr = (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
  let disposeTransport: (() => void) | undefined;

  try {
    await withBrowserSession(async (storage) => {
      const userB = { ...proUser, id: "user-b", username: "bob", plan: "free" as const, effectivePlan: "free" as const, tier: "free" as const };
      rememberBrowserSessionUser(storage, sessionBinding, proUser);

      // Browser cookie already belongs to B while this tab opens with A's cached display user.
      const browserCookieUser = userB;
      const heldSession = Promise.withResolvers<Response>();
      const apiLog: Array<{ credentials: RequestCredentials | undefined; cookieUserSent: string | null }> = [];
      const proxyLog: Array<{ credentials: RequestCredentials | undefined; cookieUserSent: string | null }> = [];
      const xhrLog: Array<{ cookieUserSent: string | null; uiUser: string | null }> = [];
      const socketOpens: Array<{ cookieUserSent: string | null; uiUser: string | null }> = [];
      let sessionCredentials: RequestCredentials | undefined;

      class RecordingXmlHttpRequest {
        withCredentials = false;
        status = 200;
        statusText = "OK";
        responseText = "";
        upload: { onprogress: ((event: ProgressEvent) => void) | null } = { onprogress: null };
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        onabort: (() => void) | null = null;
        open(): void {}
        setRequestHeader(): void {}
        getAllResponseHeaders(): string { return "content-type: application/json\r\n"; }
        abort(): void { this.onabort?.(); }
        send(): void {
          xhrLog.push({ cookieUserSent: browserCookieUser.id, uiUser: apiClient.getCurrentUser()?.id ?? null });
          this.responseText = JSON.stringify({
            id: `att-${xhrLog.length}`,
            url: `https://cdn.gloom.test/att-${xhrLog.length}.png`,
            contentType: "image/png",
            byteSize: 4,
            width: 1,
            height: 1,
          });
          queueMicrotask(() => this.onload?.());
        }
      }
      (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = RecordingXmlHttpRequest;

      globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
        if (url === "/http-proxy") {
          proxyLog.push({
            credentials: init.credentials,
            cookieUserSent: init.credentials === "include" ? browserCookieUser.id : null,
          });
          return Response.json({ status: 200, headers: { "content-type": "application/json" }, body: btoa("{}") });
        }
        const path = new URL(url, origin).pathname;
        if (path.endsWith("/auth/get-session")) {
          sessionCredentials = init.credentials;
          return heldSession.promise;
        }
        apiLog.push({
          credentials: init.credentials,
          cookieUserSent: init.credentials === "include" ? browserCookieUser.id : null,
        });
        return Response.json({});
      }) as typeof fetch;

      const sockets = installTestWebSocket(0);
      const BaseSocket = globalThis.WebSocket;
      class RecordingWebSocket extends BaseSocket {
        constructor(url: string) {
          super(url);
          socketOpens.push({ cookieUserSent: browserCookieUser.id, uiUser: apiClient.getCurrentUser()?.id ?? null });
        }
      }
      globalThis.WebSocket = RecordingWebSocket as unknown as typeof WebSocket;

      disposeTransport = installBrowserFetchTransports();
      setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));

      const sampleUpload = { name: "chart.png", type: "image/png", data: new Uint8Array([1, 2, 3, 4]) };
      let unsubscribeQuotes: (() => void) | undefined;
      try {
        await withDeadline(restoreBrowserCloudSession({ budgetMs: 500 }), 500, "Cached user boot blocked on network");
        expect(apiClient.getCurrentUser()?.id).toBe(proUser.id);
        expect(apiClient.getConfirmedDisplayUser()).toBeNull();
        expect(apiClient.isCookieHandshakeBlocked()).toBe(true);
        expect(sessionCredentials).toBe("include");

        // While unverified, every non-auth transport stays fenced and never sends B's cookie under A's cached UI.
        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
        expect(apiLog).toEqual([{ credentials: "omit", cookieUserSent: null }]);
        await httpFetch("https://api.fda.gov/drug/event.json");
        expect(proxyLog).toEqual([{ credentials: "omit", cookieUserSent: null }]);
        await expect(apiClient.uploadChatAttachment("general", sampleUpload)).rejects.toBeInstanceOf(ApiRequestError);
        expect(xhrLog).toEqual([]);
        unsubscribeQuotes = apiClient.subscribeQuotes([{ symbol: "NVDA", exchange: "NASDAQ" }], () => {});
        expect(sockets).toHaveLength(0);

        // Once get-session verifies B, all transports unlock under confirmed B.
        const confirmed = Promise.withResolvers<void>();
        const stopWatch = apiClient.subscribeCurrentUser(() => {
          if (apiClient.getConfirmedDisplayUser()?.id === userB.id) confirmed.resolve();
        });
        try {
          heldSession.resolve(sessionResponse(userB));
          await withDeadline(confirmed.promise, 500, "Cached boot never settled to verified user");
        } finally {
          stopWatch();
        }

        expect(apiClient.isCookieHandshakeBlocked()).toBe(false);
        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
        expect(apiLog.at(-1)).toEqual({ credentials: "include", cookieUserSent: userB.id });
        await httpFetch("https://api.fda.gov/drug/event.json");
        expect(proxyLog.at(-1)).toEqual({ credentials: "include", cookieUserSent: userB.id });
        await expect(apiClient.uploadChatAttachment("general", sampleUpload)).resolves.toMatchObject({ id: "att-1" });
        expect(xhrLog).toEqual([{ cookieUserSent: userB.id, uiUser: userB.id }]);
        expect(socketOpens).toEqual([{ cookieUserSent: userB.id, uiUser: userB.id }]);
      } finally {
        heldSession.resolve(sessionResponse(browserCookieUser));
        unsubscribeQuotes?.();
      }
    });
  } finally {
    disposeTransport?.();
    setCloudApiUploadTransport(null);
    setHttpFetchTransport(null);
    if (previousXhr === undefined) Reflect.deleteProperty(globalThis, "XMLHttpRequest");
    else (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = previousXhr;
  }
});

test("returning NO_SESSION_COOKIE boot exceeding budget fences fetch, /http-proxy, XHR, and WebSockets until revalidated", async () => {
  const realSetTimeout = globalThis.setTimeout;
  const previousXhr = (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
  let disposeTransport: (() => void) | undefined;
  // Compress the 1 s session-revalidation retry timer so recovery runs promptly in the test.
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
    realSetTimeout(fn, typeof delay === "number" && delay >= 500 && delay <= 2_000 ? 20 : delay, ...args)) as typeof setTimeout;

  try {
    await withBrowserSession(async () => {
      // Another tab signed in after this tab's HTML navigation reported NO_SESSION_COOKIE.
      const browserCookieUser = proUser;
      const heldFirstSession = Promise.withResolvers<Response>();
      let sessionReads = 0;
      const apiLog: Array<{ credentials: RequestCredentials | undefined; cookieUserSent: string | null }> = [];
      const proxyLog: Array<{ credentials: RequestCredentials | undefined; cookieUserSent: string | null }> = [];
      const xhrLog: Array<{ cookieUserSent: string | null; uiUser: string | null }> = [];
      const socketOpens: Array<{ cookieUserSent: string | null; uiUser: string | null }> = [];

      class RecordingXmlHttpRequest {
        withCredentials = false;
        status = 200;
        statusText = "OK";
        responseText = "";
        upload: { onprogress: ((event: ProgressEvent) => void) | null } = { onprogress: null };
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        onabort: (() => void) | null = null;
        open(): void {}
        setRequestHeader(): void {}
        getAllResponseHeaders(): string { return "content-type: application/json\r\n"; }
        abort(): void { this.onabort?.(); }
        send(): void {
          xhrLog.push({ cookieUserSent: browserCookieUser.id, uiUser: apiClient.getCurrentUser()?.id ?? null });
          this.responseText = JSON.stringify({
            id: `att-${xhrLog.length}`,
            url: `https://cdn.gloom.test/att-${xhrLog.length}.png`,
            contentType: "image/png",
            byteSize: 4,
            width: 1,
            height: 1,
          });
          queueMicrotask(() => this.onload?.());
        }
      }
      (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = RecordingXmlHttpRequest;

      globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
        if (url === "/http-proxy") {
          proxyLog.push({
            credentials: init.credentials,
            cookieUserSent: init.credentials === "include" ? browserCookieUser.id : null,
          });
          return Response.json({ status: 200, headers: { "content-type": "application/json" }, body: btoa("{}") });
        }
        const path = new URL(url, origin).pathname;
        if (path.endsWith("/auth/get-session")) {
          sessionReads += 1;
          if (sessionReads === 1) return heldFirstSession.promise;
          return sessionResponse(browserCookieUser);
        }
        apiLog.push({
          credentials: init.credentials,
          cookieUserSent: init.credentials === "include" ? browserCookieUser.id : null,
        });
        return Response.json({});
      }) as typeof fetch;

      const sockets = installTestWebSocket(0);
      const BaseSocket = globalThis.WebSocket;
      class RecordingWebSocket extends BaseSocket {
        constructor(url: string) {
          super(url);
          socketOpens.push({ cookieUserSent: browserCookieUser.id, uiUser: apiClient.getCurrentUser()?.id ?? null });
        }
      }
      globalThis.WebSocket = RecordingWebSocket as unknown as typeof WebSocket;

      disposeTransport = installBrowserFetchTransports();
      setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));

      const sampleUpload = { name: "chart.png", type: "image/png", data: new Uint8Array([1, 2, 3, 4]) };
      let unsubscribeQuotes: (() => void) | undefined;
      try {
        await restoreBrowserCloudSession({ firstVisit: false, budgetMs: 25 });
        expect(apiClient.getCurrentUser()).toBeNull();
        expect(apiClient.isDisplayScopePending()).toBe(false);
        expect(apiClient.isCookieIdentityUnavailable()).toBe(true);
        expect(apiClient.isCookieIdentityUnresolved()).toBe(true);
        expect(apiClient.isCookieHandshakeBlocked()).toBe(true);

        // Workspace opened signed out, so all transports must stay fenced rather than sending proUser's cookie.
        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
        expect(apiLog).toEqual([{ credentials: "omit", cookieUserSent: null }]);
        await httpFetch("https://api.fda.gov/drug/event.json");
        expect(proxyLog).toEqual([{ credentials: "omit", cookieUserSent: null }]);
        await expect(apiClient.uploadChatAttachment("general", sampleUpload)).rejects.toBeInstanceOf(ApiRequestError);
        expect(xhrLog).toEqual([]);
        unsubscribeQuotes = apiClient.subscribeQuotes([{ symbol: "NVDA", exchange: "NASDAQ" }], () => {});
        expect(sockets).toHaveLength(0);

        // Once the stalled check fails and scheduled revalidation confirms proUser, all transports unlock under proUser.
        const recovered = Promise.withResolvers<void>();
        const stopWatch = apiClient.subscribeCurrentUser(() => {
          if (apiClient.getConfirmedDisplayUser()?.id === proUser.id) recovered.resolve();
        });
        try {
          heldFirstSession.resolve(sessionResponse(null, 500));
          await withDeadline(recovered.promise, 2_500, "Returning NO_SESSION_COOKIE boot did not recover via revalidation");
        } finally {
          stopWatch();
        }

        expect(apiClient.isCookieIdentityUnavailable()).toBe(false);
        expect(apiClient.isCookieHandshakeBlocked()).toBe(false);
        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
        expect(apiLog.at(-1)).toEqual({ credentials: "include", cookieUserSent: proUser.id });
        await httpFetch("https://api.fda.gov/drug/event.json");
        expect(proxyLog.at(-1)).toEqual({ credentials: "include", cookieUserSent: proUser.id });
        await expect(apiClient.uploadChatAttachment("general", sampleUpload)).resolves.toMatchObject({ id: "att-1" });
        expect(xhrLog).toEqual([{ cookieUserSent: proUser.id, uiUser: proUser.id }]);
        expect(socketOpens).toEqual([{ cookieUserSent: proUser.id, uiUser: proUser.id }]);
      } finally {
        heldFirstSession.resolve(sessionResponse(null, 500));
        unsubscribeQuotes?.();
      }
    }, NO_SESSION_COOKIE);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    disposeTransport?.();
    setCloudApiUploadTransport(null);
    setHttpFetchTransport(null);
    if (previousXhr === undefined) Reflect.deleteProperty(globalThis, "XMLHttpRequest");
    else (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = previousXhr;
  }
});

test("local browser email sign-in retires a previously adopted device token across fetch, XHR, and WebSockets", async () => {
  const previousXhr = (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
  let disposeTransport: (() => void) | undefined;

  try {
    await withBrowserSession(async () => {
      const userB = { ...proUser, id: "user-b", username: "bob", email: "bob@example.invalid", plan: "free" as const, effectivePlan: "free" as const, tier: "free" as const };
      const plantedCookies: string[] = [];
      let browserCookieToken: string | null = null;
      const tokenToUser = (token: string | null) =>
        token === "device-token-a" ? proUser : token === "http-only-cookie-b" ? userB : null;

      Object.defineProperty(document, "cookie", {
        configurable: true,
        get() { return plantedCookies.join("; "); },
        set(value: string) {
          plantedCookies.push(value);
          const match = value.match(/session_token=([^;]+)/);
          if (match?.[1]) browserCookieToken = match[1];
        },
      });
      Object.defineProperty(location, "protocol", { value: "https:", configurable: true });

      const apiLog: Array<{ credentials: RequestCredentials | undefined; effectiveToken: string | null; effectiveUser: string | null }> = [];
      const xhrLog: Array<{ effectiveToken: string | null; effectiveUser: string | null; contentType: string | null; bytes: number[] | null }> = [];
      const socketUrls: string[] = [];

      class RecordingXmlHttpRequest {
        withCredentials = false;
        status = 200;
        statusText = "OK";
        responseText = "";
        upload: { onprogress: ((event: ProgressEvent) => void) | null } = { onprogress: null };
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        onabort: (() => void) | null = null;
        private requestHeaders = new Map<string, string>();
        open(): void {}
        setRequestHeader(name: string, value: string): void {
          this.requestHeaders.set(name.toLowerCase(), value);
        }
        getAllResponseHeaders(): string { return "content-type: application/json\r\n"; }
        send(body?: XMLHttpRequestBodyInit | null): void {
          const bytes = body instanceof Uint8Array ? Array.from(body) : null;
          xhrLog.push({
            effectiveToken: browserCookieToken,
            effectiveUser: tokenToUser(browserCookieToken)?.id ?? null,
            contentType: this.requestHeaders.get("content-type") ?? null,
            bytes,
          });
          this.responseText = JSON.stringify({
            id: "att-b",
            url: `${origin}/api/chat/attachments/att-b`,
            contentType: "image/png",
            bytes: 3,
            name: "shot.png",
          });
          queueMicrotask(() => this.onload?.());
        }
        abort(): void { queueMicrotask(() => this.onabort?.()); }
      }
      (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = RecordingXmlHttpRequest;

      const sockets = installTestWebSocket(1);
      const originalWs = globalThis.WebSocket;
      (globalThis as { WebSocket?: unknown }).WebSocket = class RecordingWs extends originalWs {
        constructor(url: string | URL) {
          super(url);
          socketUrls.push(String(url));
        }
      };

      globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
        const path = new URL(url, origin).pathname;
        if (path.endsWith("/auth/sign-in/email")) {
          // Real browsers store the new HttpOnly Set-Cookie without exposing it to Fetch JS.
          browserCookieToken = "http-only-cookie-b";
          return Response.json({ user: userB }, { headers: { [SESSION_BINDING_HEADER]: sessionBinding } });
        }
        if (path.endsWith("/auth/get-session")) {
          return sessionResponse(tokenToUser(browserCookieToken));
        }
        if (path.endsWith("/market/quote")) {
          const effectiveToken = init.credentials === "include" ? browserCookieToken : null;
          apiLog.push({
            credentials: init.credentials,
            effectiveToken,
            effectiveUser: tokenToUser(effectiveToken)?.id ?? null,
          });
          return Response.json({ symbol: "NVDA", userId: tokenToUser(effectiveToken)?.id ?? null });
        }
        return Response.json({});
      }) as typeof fetch;

      disposeTransport = installBrowserFetchTransports();
      setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));

      // Account A adopts a raw device token and confirms via get-session (planting device-token-a).
      apiClient.setSessionToken("device-token-a");
      apiClient.restoreCachedUser(proUser);
      await apiClient.getSession();
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);
      expect(browserCookieToken).toBe("device-token-a");

      const unsubscribeQuotes = apiClient.subscribeQuotes([{ symbol: "NVDA", exchange: "NASDAQ" }], () => {});
      try {
        expect(socketUrls.at(-1)).toContain("token=device-token-a");

        // Local email sign-in as B replaces the browser cookie (hidden from Fetch) and must retire device-token-a.
        plantedCookies.length = 0;
        await apiClient.signIn("bob@example.invalid", "password123");

        expect(apiClient.getSessionToken()).toBeNull();
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userB.id);
        expect(plantedCookies).toEqual([]);
        expect(browserCookieToken).toBe("http-only-cookie-b");

        // Subsequent API fetch, XHR upload, and WebSocket reconnect must use B's browser cookie and never replant device-token-a.
        const quote = await apiClient.requestJson<{ symbol: string; userId: string | null }>("/market/quote?symbol=NVDA");
        expect(quote).toEqual({ symbol: "NVDA", userId: userB.id });
        expect(apiLog.at(-1)).toEqual({
          credentials: "include",
          effectiveToken: "http-only-cookie-b",
          effectiveUser: userB.id,
        });

        await expect(apiClient.uploadChatAttachment("general", {
          data: new Uint8Array([1, 2, 3]),
          type: "image/png",
          name: "shot.png",
        })).resolves.toMatchObject({ id: "att-b" });
        expect(xhrLog).toEqual([{
          effectiveToken: "http-only-cookie-b",
          effectiveUser: userB.id,
          contentType: "image/png",
          bytes: [1, 2, 3],
        }]);

        expect(plantedCookies).toEqual([]);
        expect(browserCookieToken).toBe("http-only-cookie-b");
        expect(sockets.length).toBeGreaterThanOrEqual(2);
        expect(socketUrls.at(-1)).not.toContain("device-token-a");
        expect(socketUrls.at(-1)).not.toContain("token=");

        // Any lingering stale Cookie header carrying device-token-a is rejected and cannot replant A's token over B.
        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`, {
          headers: { Cookie: "__Secure-gloomberb.session_token=device-token-a; gloomberb.session_token=device-token-a" },
        });
        expect(plantedCookies).toEqual([]);
        expect(browserCookieToken).toBe("http-only-cookie-b");
        expect(apiLog.at(-1)).toEqual({ credentials: "omit", effectiveToken: null, effectiveUser: null });

        // Device-token A -> failed body-truncated email sign-in as B also retires device-token-a before revalidation.
        apiClient.setSessionToken("device-token-a");
        apiClient.restoreCachedUser(proUser);
        await apiClient.getSession();
        expect(browserCookieToken).toBe("device-token-a");
        plantedCookies.length = 0;

        const realFetch = globalThis.fetch;
        globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
          const path = new URL(url, origin).pathname;
          if (path.endsWith("/auth/sign-in/email")) {
            browserCookieToken = "http-only-cookie-b";
            return {
              ok: true,
              status: 200,
              url,
              headers: new Headers(),
              text: () => Promise.reject(new Error("Truncated body")),
              clone() { return this as unknown as Response; },
            } as unknown as Response;
          }
          return realFetch(url, init);
        }) as typeof fetch;

        await expect(apiClient.signIn("bob@example.invalid", "password123")).rejects.toThrow("Truncated body");
        expect(apiClient.getSessionToken()).toBeNull();
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userB.id);
        expect(plantedCookies).toEqual([]);
        expect(browserCookieToken).toBe("http-only-cookie-b");
      } finally {
        unsubscribeQuotes();
      }
    });
  } finally {
    disposeTransport?.();
    setCloudApiUploadTransport(null);
    setHttpFetchTransport(null);
    if (previousXhr === undefined) Reflect.deleteProperty(globalThis, "XMLHttpRequest");
    else (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = previousXhr;
  }
});

test("cookie-only repeatable reads do not retry across an A -> B switch after B confirms", async () => {
  FakeBroadcastChannel.peers.clear();
  const previousBroadcastChannel = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  Object.defineProperty(globalThis, "BroadcastChannel", { value: FakeBroadcastChannel, configurable: true });

  const peerChannel = new FakeBroadcastChannel("gloomberb.web.auth-sync.v1");
  let disposeTransport: (() => void) | undefined;

  try {
    await withBrowserSession(async () => {
      const userB = { ...proUser, id: "user-b", username: "bob", plan: "free" as const, effectivePlan: "free" as const, tier: "free" as const };
      let browserCookieUser: typeof proUser | null = proUser;
      const firstDropStarted = Promise.withResolvers<void>();
      const firstDropAttempt = Promise.withResolvers<Response>();
      const firstRestartStarted = Promise.withResolvers<void>();
      const firstRestartAttempt = Promise.withResolvers<Response>();
      const requestLog: Array<{ symbol: string; fresh: boolean; credentials: RequestCredentials | undefined; cookieUserSent: string | null }> = [];

      globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
        const parsed = new URL(url, origin);
        if (parsed.pathname.endsWith("/auth/get-session")) {
          return sessionResponse(browserCookieUser);
        }
        if (parsed.pathname.endsWith("/market/quote")) {
          const symbol = parsed.searchParams.get("symbol") ?? "";
          requestLog.push({
            symbol,
            fresh: init.keepalive === false,
            credentials: init.credentials,
            cookieUserSent: init.credentials === "include" ? (browserCookieUser?.id ?? null) : null,
          });
          if (symbol === "NVDA") {
            firstDropStarted.resolve();
            return firstDropAttempt.promise;
          }
          if (symbol === "AAPL") {
            firstRestartStarted.resolve();
            return firstRestartAttempt.promise;
          }
          return Response.json({ symbol, owner: browserCookieUser?.id ?? null });
        }
        return Response.json({});
      }) as typeof fetch;

      disposeTransport = installBrowserFetchTransports();
      setCloudApiFetchTransport((url, init) => {
        const parsed = new URL(url);
        return browserCredentialedFetch(`${origin}/api${parsed.pathname}${parsed.search}`, init);
      });

      // Confirm ordinary HttpOnly cookie session as A (no raw sessionToken).
      await apiClient.getSession();
      expect(apiClient.getSessionToken()).toBeNull();
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);

      // Start two repeatable reads under A (one will drop, one will get a restart 503).
      const dropRead = apiClient.requestJson<{ symbol: string; owner: string | null }>("/market/quote?symbol=NVDA");
      const restartRead = apiClient.requestJson<{ symbol: string; owner: string | null }>("/market/quote?symbol=AAPL");
      await Promise.all([firstDropStarted.promise, firstRestartStarted.promise]);
      expect(requestLog).toHaveLength(2);

      // Peer tab switches the browser cookie to B, and B fully confirms (cookieIdentity returns to "ready").
      browserCookieUser = userB;
      const confirmedB = Promise.withResolvers<void>();
      const stopB = apiClient.subscribeCurrentUser(() => {
        if (apiClient.getConfirmedDisplayUser()?.id === userB.id) confirmedB.resolve();
      });
      try {
        peerChannel.postMessage({
          id: "cookie-only-switch-to-b",
          type: "signed-in",
          userId: userB.id,
          authKey: `${userB.id}:1:free:free:free:`,
        });
        await withDeadline(confirmedB.promise, 1_000, "Peer switch to B did not confirm");
      } finally {
        stopB();
      }
      expect(apiClient.isCookieHandshakeBlocked()).toBe(false);
      expect(apiClient.getSessionToken()).toBeNull();

      // Now A's first attempts fail (network drop + restart 503): neither may retry under B's confirmed cookie.
      const dropOutcome = dropRead.then(() => null, (error: unknown) => error);
      const restartOutcome = restartRead.then(() => null, (error: unknown) => error);
      firstDropAttempt.reject(new TypeError("Failed to fetch"));
      firstRestartAttempt.resolve(new Response("restarting", { status: 503, headers: { "Retry-After": "0" } }));
      expect(await dropOutcome).toBeInstanceOf(Error);
      expect(await restartOutcome).toBeInstanceOf(ApiRequestError);

      // Zero retries were sent under B; both original callers failed rather than receiving B's data.
      expect(requestLog).toEqual([
        { symbol: "NVDA", fresh: false, credentials: "include", cookieUserSent: proUser.id },
        { symbol: "AAPL", fresh: false, credentials: "include", cookieUserSent: proUser.id },
      ]);
    });
  } finally {
    disposeTransport?.();
    setCloudApiUploadTransport(null);
    setHttpFetchTransport(null);
    peerChannel.close();
    FakeBroadcastChannel.peers.clear();
    if (previousBroadcastChannel) Object.defineProperty(globalThis, "BroadcastChannel", previousBroadcastChannel);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
  }
});

test("same-user cached boot confirming Pro does not coalesce onto a held anonymous read or retry it with Pro cookies", async () => {
  let disposeTransport: (() => void) | undefined;

  try {
    await withBrowserSession(async (storage) => {
      rememberBrowserSessionUser(storage, sessionBinding, proUser);
      const heldSession = Promise.withResolvers<Response>();
      const anonQuoteStarted = Promise.withResolvers<void>();
      const anonQuoteResponse = Promise.withResolvers<Response>();
      const anonDropStarted = Promise.withResolvers<void>();
      const anonDropAttempt = Promise.withResolvers<Response>();
      const quoteLog: Array<{ symbol: string; credentials: RequestCredentials | undefined; fresh: boolean }> = [];

      globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
        const parsed = new URL(url, origin);
        if (parsed.pathname.endsWith("/auth/get-session")) {
          return heldSession.promise;
        }
        if (parsed.pathname.endsWith("/market/quote")) {
          const symbol = parsed.searchParams.get("symbol") ?? "";
          quoteLog.push({ symbol, credentials: init.credentials, fresh: init.keepalive === false });
          if (symbol === "NVDA" && init.credentials === "omit") {
            anonQuoteStarted.resolve();
            return anonQuoteResponse.promise;
          }
          if (symbol === "MSFT" && init.credentials === "omit") {
            anonDropStarted.resolve();
            return anonDropAttempt.promise;
          }
          return Response.json({ symbol, tier: init.credentials === "include" ? "pro" : "anonymous" });
        }
        return Response.json({});
      }) as typeof fetch;

      disposeTransport = installBrowserFetchTransports();
      setCloudApiFetchTransport((url, init) => {
        const parsed = new URL(url);
        return browserCredentialedFetch(`${origin}/api${parsed.pathname}${parsed.search}`, init);
      });

      // Boot with cached proUser while get-session is still pending.
      await restoreBrowserCloudSession();
      expect(apiClient.getCurrentUser()?.id).toBe(proUser.id);
      expect(apiClient.getConfirmedDisplayUser()).toBeNull();
      expect(apiClient.isCookieHandshakeBlocked()).toBe(true);

      // Start two shareable reads while pending: both go out anonymous (credentials: "omit") and stay held.
      const heldAnonQuote = apiClient.requestJson<{ symbol: string; tier: string }>("/market/quote?symbol=NVDA");
      const heldAnonDrop = apiClient.requestJson<{ symbol: string; tier: string }>("/market/quote?symbol=MSFT");
      await Promise.all([anonQuoteStarted.promise, anonDropStarted.promise]);
      expect(quoteLog).toEqual([
        { symbol: "NVDA", credentials: "omit", fresh: false },
        { symbol: "MSFT", credentials: "omit", fresh: false },
      ]);

      // get-session confirms the SAME proUser (identical entitlement key!).
      const confirmed = Promise.withResolvers<void>();
      const stopWatch = apiClient.subscribeCurrentUser(() => {
        if (apiClient.getConfirmedDisplayUser()?.id === proUser.id) confirmed.resolve();
      });
      try {
        heldSession.resolve(sessionResponse(proUser));
        await withDeadline(confirmed.promise, 1_000, "Same-user cached boot did not confirm");
      } finally {
        stopWatch();
      }
      expect(apiClient.isCookieHandshakeBlocked()).toBe(false);

      // A confirmed Pro read for the same URL must NOT join the still-held anonymous read.
      const proQuote = await apiClient.requestJson<{ symbol: string; tier: string }>("/market/quote?symbol=NVDA");
      expect(proQuote).toEqual({ symbol: "NVDA", tier: "pro" });
      expect(quoteLog.at(-1)).toEqual({ symbol: "NVDA", credentials: "include", fresh: false });

      // Release the held anonymous read: it resolves to its own anonymous answer.
      anonQuoteResponse.resolve(Response.json({ symbol: "NVDA", tier: "anonymous" }));
      expect(await heldAnonQuote).toEqual({ symbol: "NVDA", tier: "anonymous" });

      // Dropping the other held anonymous read after Pro confirms must NOT retry with Pro cookies.
      anonDropAttempt.reject(new TypeError("Failed to fetch"));
      await expect(heldAnonDrop).rejects.toThrow();
      expect(quoteLog).toEqual([
        { symbol: "NVDA", credentials: "omit", fresh: false },
        { symbol: "MSFT", credentials: "omit", fresh: false },
        { symbol: "NVDA", credentials: "include", fresh: false },
      ]);
    });
  } finally {
    disposeTransport?.();
    setCloudApiUploadTransport(null);
    setHttpFetchTransport(null);
  }
});

test("browser http-proxy omits cookies when body serialization finishes after an A -> B switch confirms", async () => {
  FakeBroadcastChannel.peers.clear();
  const previousBroadcastChannel = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  Object.defineProperty(globalThis, "BroadcastChannel", { value: FakeBroadcastChannel, configurable: true });

  const peerChannel = new FakeBroadcastChannel("gloomberb.web.auth-sync.v1");
  let disposeTransport: (() => void) | undefined;

  try {
    await withBrowserSession(async () => {
      const userB = { ...proUser, id: "user-b", username: "bob", plan: "free" as const, effectivePlan: "free" as const, tier: "free" as const };
      let browserCookieUser: typeof proUser | null = proUser;
      const proxyLog: Array<{ targetUrl: string; credentials: RequestCredentials | undefined; cookieUserSent: string | null }> = [];

      globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
        const parsed = new URL(url, origin);
        if (parsed.pathname.endsWith("/auth/get-session")) {
          return sessionResponse(browserCookieUser);
        }
        if (parsed.pathname === "/http-proxy") {
          const envelope = JSON.parse(String(init.body ?? "{}")) as { url?: string };
          proxyLog.push({
            targetUrl: envelope.url ?? "",
            credentials: init.credentials,
            cookieUserSent: init.credentials === "include" ? (browserCookieUser?.id ?? null) : null,
          });
          return Response.json({
            status: 200,
            statusText: "OK",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ok: true }),
          });
        }
        return Response.json({});
      }) as typeof fetch;

      disposeTransport = installBrowserFetchTransports();
      setCloudApiFetchTransport((url, init) => {
        const parsed = new URL(url);
        return browserCredentialedFetch(`${origin}/api${parsed.pathname}${parsed.search}`, init);
      });

      // Confirm A first so credentials() is "include".
      await apiClient.getSession();
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);
      expect(apiClient.isCookieHandshakeBlocked()).toBe(false);

      // Start a proxied request under A whose ReadableStream body stays open until after B confirms.
      const releaseBody = Promise.withResolvers<void>();
      const bodyStarted = Promise.withResolvers<void>();
      const heldBody = new ReadableStream<Uint8Array>({
        async pull(controller) {
          bodyStarted.resolve();
          await releaseBody.promise;
          controller.enqueue(new TextEncoder().encode('{"query":"a"}'));
          controller.close();
        },
      });
      const requestFromA = httpFetch("https://api.fda.gov/drug/event.json?from=a", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: heldBody,
      });
      await bodyStarted.promise;
      expect(proxyLog).toEqual([]);

      // Peer tab switches browser cookie to B and B fully confirms (credentials() returns "include" again!).
      browserCookieUser = userB;
      const confirmedB = Promise.withResolvers<void>();
      const stopB = apiClient.subscribeCurrentUser(() => {
        if (apiClient.getConfirmedDisplayUser()?.id === userB.id) confirmedB.resolve();
      });
      try {
        peerChannel.postMessage({
          id: "proxy-switch-to-b",
          type: "signed-in",
          userId: userB.id,
          authKey: `${userB.id}:1:free:free:free:`,
        });
        await withDeadline(confirmedB.promise, 1_000, "Peer switch to B did not confirm");
      } finally {
        stopB();
      }
      expect(apiClient.isCookieHandshakeBlocked()).toBe(false);

      // Now finish serializing A's body: dispatch must omit credentials instead of attaching B's cookie.
      releaseBody.resolve();
      await requestFromA;

      // A new proxied request initiated under confirmed B still sends B's credentials.
      await httpFetch("https://api.fda.gov/drug/event.json?from=b");

      expect(proxyLog).toEqual([
        { targetUrl: "https://api.fda.gov/drug/event.json?from=a", credentials: "omit", cookieUserSent: null },
        { targetUrl: "https://api.fda.gov/drug/event.json?from=b", credentials: "include", cookieUserSent: userB.id },
      ]);
    });
  } finally {
    disposeTransport?.();
    setCloudApiUploadTransport(null);
    setHttpFetchTransport(null);
    peerChannel.close();
    FakeBroadcastChannel.peers.clear();
    if (previousBroadcastChannel) Object.defineProperty(globalThis, "BroadcastChannel", previousBroadcastChannel);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
  }
});

test("changePassword is fenced to the confirmed initiating session, retires adopted device tokens on inconclusive responses, and reconciles", async () => {
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
    realSetTimeout(fn, typeof delay === "number" && delay >= 500 && delay <= 2_000 ? 20 : delay, ...args)) as typeof setTimeout;
  let disposeTransport: (() => void) | undefined;

  try {
    await withBrowserSession(async () => {
      const userB = { ...proUser, id: "user-b", username: "bob", email: "bob@example.invalid", plan: "free" as const, effectivePlan: "free" as const, tier: "free" as const };
      const plantedCookies: string[] = [];
      let browserCookieToken: string | null = "cookie-a";
      const tokenToUser = (token: string | null) => {
        if (token === "cookie-a" || token === "device-token-a" || token === "device-token-a2" || token === "rotated-httponly-a" || token === "rotated-httponly-a2") {
          return proUser;
        }
        if (token === "cookie-b") return userB;
        return null;
      };

      Object.defineProperty(document, "cookie", {
        configurable: true,
        get() { return plantedCookies.join("; "); },
        set(value: string) {
          plantedCookies.push(value);
          const match = value.match(/session_token=([^;]+)/);
          if (match?.[1]) browserCookieToken = match[1];
        },
      });
      Object.defineProperty(location, "protocol", { value: "https:", configurable: true });

      const signInHeadersApplied = Promise.withResolvers<void>();
      const releaseSignInBody = Promise.withResolvers<void>();
      const passwordChangeCalls: Array<{ cookieToken: string | null; credentials: RequestCredentials | undefined }> = [];
      const apiLog: Array<{ credentials: RequestCredentials | undefined; cookieToken: string | null }> = [];
      let failNextChangePasswordBody = false;
      let nextChangePasswordCookie = "rotated-httponly-a";
      let failNextGetSessionCount = 0;

      globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
        const path = new URL(url, origin).pathname;
        if (path.endsWith("/auth/sign-in/email")) {
          // Headers install B's cookie while the body is still held (client UI still shows A).
          browserCookieToken = "cookie-b";
          signInHeadersApplied.resolve();
          return {
            ok: true,
            status: 200,
            url,
            headers: new Headers({ "content-type": "application/json" }),
            text: async () => {
              await releaseSignInBody.promise;
              return JSON.stringify({ user: userB });
            },
            clone() { return this as unknown as Response; },
          } as unknown as Response;
        }
        if (path.endsWith("/auth/change-password")) {
          const sentToken = init.credentials === "include" ? browserCookieToken : null;
          passwordChangeCalls.push({ cookieToken: sentToken, credentials: init.credentials });
          // Server rotates the HttpOnly cookie in response headers (hidden from Fetch JS).
          browserCookieToken = nextChangePasswordCookie;
          plantedCookies.length = 0;
          if (failNextChangePasswordBody) {
            failNextChangePasswordBody = false;
            return {
              ok: true,
              status: 200,
              url,
              headers: new Headers({ "content-type": "application/json" }),
              text: () => Promise.reject(new Error("Truncated password response")),
              clone() { return this as unknown as Response; },
            } as unknown as Response;
          }
          return Response.json({ token: null, user: tokenToUser(sentToken) });
        }
        if (path.endsWith("/auth/get-session")) {
          if (failNextGetSessionCount > 0) {
            failNextGetSessionCount -= 1;
            return sessionResponse(null, 500);
          }
          return sessionResponse(tokenToUser(browserCookieToken));
        }
        if (path.endsWith("/market/quote")) {
          apiLog.push({
            credentials: init.credentials,
            cookieToken: init.credentials === "include" ? browserCookieToken : null,
          });
          return Response.json({ symbol: "NVDA" });
        }
        return Response.json({});
      }) as typeof fetch;

      disposeTransport = installBrowserFetchTransports();
      setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));
      const sockets = installTestWebSocket(0);

      // 0. Unconfirmed cached-user boot must reject changePassword without hitting the wire.
      apiClient.waitForCookieIdentity();
      apiClient.restoreCachedUser(proUser, false);
      await expect(apiClient.changePassword("old-pw", "new-pw")).rejects.toThrow("session is updating");
      expect(passwordChangeCalls).toEqual([]);

      // 1. Confirm A, start an A -> B sign-in whose headers install B's cookie while body is held.
      await apiClient.getSession();
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);
      const pendingSignIn = apiClient.signIn("bob@example.invalid", "password123");
      await signInHeadersApplied.promise;
      expect(apiClient.getCurrentUser()?.id).toBe(proUser.id);
      expect(browserCookieToken).toBe("cookie-b");

      // Password change issued while A -> B sign-in body is held must reject without hitting the wire.
      await expect(apiClient.changePassword("old-pw", "new-pw")).rejects.toThrow("session is updating");
      expect(passwordChangeCalls).toEqual([]);
      releaseSignInBody.resolve();
      await pendingSignIn;
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userB.id);

      // 2. Adopted raw device token A -> inconclusive cookie-changing changePassword (body fails + immediate get-session 500).
      apiClient.setSessionToken("device-token-a");
      apiClient.restoreCachedUser(proUser);
      await apiClient.getSession();
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);
      expect(browserCookieToken).toBe("device-token-a");
      plantedCookies.length = 0;

      failNextChangePasswordBody = true;
      nextChangePasswordCookie = "rotated-httponly-a";
      failNextGetSessionCount = 1; // Immediate recovery fails; scheduled revalidation succeeds.

      const unsubscribeQuotes = apiClient.subscribeQuotes([{ symbol: "NVDA", exchange: "NASDAQ" }], () => {});
      try {
        await expect(apiClient.changePassword("old-pw", "new-pw")).rejects.toThrow("Truncated password response");

        // Old device token was retired immediately (before revalidation), cookie stays unavailable until confirmed.
        expect(apiClient.getSessionToken()).toBeNull();
        expect(plantedCookies).toEqual([]);
        expect(browserCookieToken).toBe("rotated-httponly-a");
        expect(apiClient.isCookieIdentityUnavailable()).toBe(true);
        expect(apiClient.isCookieHandshakeBlocked()).toBe(true);

        // Non-auth fetches omit credentials while unavailable.
        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
        expect(apiLog.at(-1)).toEqual({ credentials: "omit", cookieToken: null });
        const socketsBeforeRecovery = sockets.length;

        // Scheduled revalidation confirms A on the rotated HttpOnly cookie without replanting device-token-a.
        const recovered = Promise.withResolvers<void>();
        const stopWatch = apiClient.subscribeCurrentUser(() => {
          if (apiClient.getConfirmedDisplayUser()?.id === proUser.id) recovered.resolve();
        });
        try {
          await withDeadline(recovered.promise, 2_500, "Inconclusive changePassword did not recover via revalidation");
        } finally {
          stopWatch();
        }
        expect(apiClient.isCookieIdentityUnavailable()).toBe(false);
        expect(apiClient.getSessionToken()).toBeNull();
        expect(plantedCookies).toEqual([]);
        expect(browserCookieToken).toBe("rotated-httponly-a");
        expect(sockets.length).toBeGreaterThanOrEqual(socketsBeforeRecovery);

        // 3. Freshly adopted raw device token when no HttpOnly cookie blocks it -> plants, rotates, retires, and stays confirmed.
        browserCookieToken = null;
        plantedCookies.length = 0;
        apiClient.setSessionToken("device-token-a2");
        apiClient.restoreCachedUser(proUser);
        nextChangePasswordCookie = "rotated-httponly-a2";
        await apiClient.changePassword("new-pw", "newer-pw");
        expect(passwordChangeCalls.at(-1)).toEqual({ cookieToken: "device-token-a2", credentials: "include" });
        expect(apiClient.getSessionToken()).toBeNull();
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);
        expect(browserCookieToken).toBe("rotated-httponly-a2");
      } finally {
        unsubscribeQuotes();
      }
    });
  } finally {
    globalThis.setTimeout = realSetTimeout;
    disposeTransport?.();
    setCloudApiUploadTransport(null);
    setHttpFetchTransport(null);
  }
});

test("adopted-token signOut and changePassword fail closed when an HttpOnly cookie blocks planting, and work when no HttpOnly cookie is present", async () => {
  let disposeTransport: (() => void) | undefined;
  const previousXhr = (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;

  try {
    await withBrowserSession(async () => {
      // Model a real browser cookie jar: JavaScript cannot overwrite or read an existing HttpOnly cookie.
      const cookieJar = new Map<string, { value: string; httpOnly: boolean }>();
      const setServerHttpOnlyCookie = (token: string | null) => {
        if (token === null) {
          cookieJar.delete("__Secure-gloomberb.session_token");
          cookieJar.delete("gloomberb.session_token");
        } else {
          cookieJar.set("__Secure-gloomberb.session_token", { value: token, httpOnly: true });
        }
      };
      const effectiveBrowserToken = (): string | null =>
        cookieJar.get("__Secure-gloomberb.session_token")?.value
        ?? cookieJar.get("gloomberb.session_token")?.value
        ?? null;

      Object.defineProperty(document, "cookie", {
        configurable: true,
        get() {
          const visible: string[] = [];
          for (const [name, entry] of cookieJar) {
            if (!entry.httpOnly) visible.push(`${name}=${entry.value}`);
          }
          return visible.join("; ");
        },
        set(raw: string) {
          const parts = raw.split(";").map((part) => part.trim());
          const first = parts[0] ?? "";
          const eq = first.indexOf("=");
          if (eq <= 0) return;
          const name = first.slice(0, eq).trim();
          const value = first.slice(eq + 1).trim();
          const maxAgeZero = parts.some((part) => /^max-age=0$/i.test(part));
          const existing = cookieJar.get(name);
          // RFC 6265 §5.3 step 11.2: non-HTTP API cannot overwrite or delete an existing HttpOnly cookie.
          if (existing?.httpOnly) return;
          if (maxAgeZero) {
            cookieJar.delete(name);
            return;
          }
          cookieJar.set(name, { value, httpOnly: false });
        },
      });
      Object.defineProperty(location, "protocol", { value: "https:", configurable: true });

      const userB = { ...proUser, id: "user-b", username: "bob", email: "bob@example.invalid", plan: "free" as const, effectivePlan: "free" as const, tier: "free" as const };
      const revokedTokens: Array<string | null> = [];
      const passwordChangeTokens: Array<string | null> = [];
      const apiLog: Array<{ credentials: RequestCredentials | undefined; cookieToken: string | null }> = [];
      let xhrOpens = 0;
      let failFirstSignOut = false;

      class GuardedXmlHttpRequest {
        open(): void { xhrOpens += 1; }
        setRequestHeader(): void {}
        send(): void {}
        abort(): void {}
      }
      (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = GuardedXmlHttpRequest;

      globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
        const path = new URL(url, origin).pathname;
        const sentToken = init.credentials === "include" ? effectiveBrowserToken() : null;
        if (path.endsWith("/auth/sign-out")) {
          if (failFirstSignOut) {
            failFirstSignOut = false;
            return Response.json({ message: "Temporary outage" }, { status: 500 });
          }
          revokedTokens.push(sentToken);
          setServerHttpOnlyCookie(null);
          return Response.json({ ok: true });
        }
        if (path.endsWith("/auth/change-password")) {
          passwordChangeTokens.push(sentToken);
          setServerHttpOnlyCookie("rotated-httponly");
          return Response.json({ token: null, user: proUser });
        }
        if (path.endsWith("/auth/get-session")) {
          if (sentToken === "ambient-httponly-b") return sessionResponse(userB);
          if (sentToken === "newly-adopted-device-token" || sentToken === "newly-adopted-device-token-2") {
            return sessionResponse(proUser);
          }
          return sessionResponse(null);
        }
        if (path.endsWith("/market/quote")) {
          apiLog.push({ credentials: init.credentials, cookieToken: sentToken });
          return Response.json({ symbol: "NVDA" });
        }
        return Response.json({});
      }) as typeof fetch;

      disposeTransport = installBrowserFetchTransports();
      setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));

      // 1. Existing HttpOnly session cookie for B blocks planting adopted device token A.
      //    signOut, changePassword, getSession, and XHR uploads must all fail closed without hitting the wire or touching B.
      setServerHttpOnlyCookie("ambient-httponly-b");
      apiClient.setSessionToken("adopted-token-a");
      apiClient.restoreCachedUser(proUser);

      await expect(apiClient.changePassword("old-pw", "new-pw")).rejects.toThrow("protected session cookie");
      expect(passwordChangeTokens).toEqual([]);
      expect(effectiveBrowserToken()).toBe("ambient-httponly-b");
      // Revalidation after failed changePassword retired the unplantable adopted token and reconciled to the real HttpOnly account B.
      expect(apiClient.getSessionToken()).toBeNull();
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userB.id);

      // Re-adopt token A while B's HttpOnly cookie is still present -> signOut and upload also fail closed with zero wire calls.
      apiClient.setSessionToken("adopted-token-a");
      apiClient.restoreCachedUser(proUser);

      await expect(apiClient.uploadChatAttachment("general", {
        data: new Uint8Array([9, 8, 7]),
        type: "image/png",
        name: "blocked.png",
      })).rejects.toThrow("protected session cookie");
      expect(xhrOpens).toBe(0);

      await expect(apiClient.signOut()).rejects.toThrow("protected session cookie");
      expect(revokedTokens).toEqual([]);
      expect(effectiveBrowserToken()).toBe("ambient-httponly-b");
      expect(apiClient.getSessionToken()).toBeNull();
      expect(apiClient.isCookieIdentityUnresolved()).toBe(true);
      expect(apiClient.isCookieHandshakeBlocked()).toBe(true);

      // Retrying the rejected logout (both via apiClient.signOut() and a direct ambient POST /api/auth/sign-out)
      // must stay bound to adopted-token-a / fail closed and NEVER revoke B's ambient HttpOnly cookie.
      await expect(apiClient.signOut()).rejects.toThrow("protected session cookie");
      await expect(browserCredentialedFetch(`${origin}/api/auth/sign-out`, { method: "POST" }))
        .rejects.toThrow("active session identity is verified");
      expect(revokedTokens).toEqual([]);
      expect(effectiveBrowserToken()).toBe("ambient-httponly-b");
      expect(apiClient.isCookieIdentityUnresolved()).toBe(true);
      expect(apiClient.isCookieHandshakeBlocked()).toBe(true);

      // No non-auth fetch can leak B's HttpOnly cookie while unresolved.
      await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
      expect(apiLog).toEqual([{ credentials: "omit", cookieToken: null }]);

      // Once B's HttpOnly cookie is gone, retrying the bound logout plants and revokes adopted-token-a cleanly.
      setServerHttpOnlyCookie(null);
      await apiClient.signOut();
      expect(revokedTokens).toEqual(["adopted-token-a"]);
      expect(apiClient.isCookieIdentityUnresolved()).toBe(false);
      expect(apiClient.isCookieHandshakeBlocked()).toBe(false);

      // 2. When no HttpOnly cookie occupies the jar, adopting a raw device token plants and revokes that exact token before get-session.
      revokedTokens.length = 0;
      apiLog.length = 0;
      apiClient.setSessionToken("newly-adopted-device-token");
      apiClient.restoreCachedUser(proUser);
      expect(document.cookie).toBe("");

      await apiClient.signOut();

      expect(revokedTokens).toEqual(["newly-adopted-device-token"]);
      expect(apiClient.getSessionToken()).toBeNull();
      expect(apiClient.getCurrentUser()).toBeNull();
      expect(effectiveBrowserToken()).toBeNull();

      // 3. If immediate sign-out fails with 500 after planting, the retry stays bound to that token:
      //    if an HttpOnly cookie B appears before retry, the retry fails closed without revoking B;
      //    once B is absent, retrying revokes the original planted token.
      apiClient.setSessionToken("newly-adopted-device-token-2");
      apiClient.restoreCachedUser(proUser);
      failFirstSignOut = true;

      await expect(apiClient.signOut()).rejects.toThrow("Temporary outage");
      expect(apiClient.isCookieIdentityUnresolved()).toBe(true);
      expect(apiClient.isCookieHandshakeBlocked()).toBe(true);
      expect(effectiveBrowserToken()).toBe("newly-adopted-device-token-2");

      await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
      expect(apiLog).toEqual([{ credentials: "omit", cookieToken: null }]);

      setServerHttpOnlyCookie("ambient-httponly-b");
      await expect(apiClient.signOut()).rejects.toThrow("protected session cookie");
      expect(revokedTokens).toEqual(["newly-adopted-device-token"]);
      expect(effectiveBrowserToken()).toBe("ambient-httponly-b");

      setServerHttpOnlyCookie(null);
      await apiClient.signOut();
      expect(revokedTokens).toEqual(["newly-adopted-device-token", "newly-adopted-device-token-2"]);
      expect(apiClient.isCookieIdentityUnresolved()).toBe(false);
      expect(apiClient.isCookieHandshakeBlocked()).toBe(false);
      expect(effectiveBrowserToken()).toBeNull();
    });
  } finally {
    disposeTransport?.();
    setCloudApiUploadTransport(null);
    setHttpFetchTransport(null);
    if (previousXhr === undefined) Reflect.deleteProperty(globalThis, "XMLHttpRequest");
    else (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = previousXhr;
  }
});

test("peer tab fences account reads, account writes, proxy, XHR, and sockets while another tab holds B's sign-in body after Set-Cookie", async () => {
  FakeBroadcastChannel.peers.clear();
  const previousBroadcastChannel = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const previousXhr = (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
  let disposeTransport: (() => void) | undefined;

  try {
    await withBrowserSession(async (storage) => {
      Object.defineProperty(globalThis, "BroadcastChannel", { value: FakeBroadcastChannel, configurable: true });
      const storageListeners: Array<(event: StorageEvent) => void> = [];
      Object.defineProperty(globalThis, "window", {
        value: {
          addEventListener(type: string, listener: (event: StorageEvent) => void) {
            if (type === "storage") storageListeners.push(listener);
          },
          removeEventListener(type: string, listener: (event: StorageEvent) => void) {
            if (type === "storage") {
              const index = storageListeners.indexOf(listener);
              if (index >= 0) storageListeners.splice(index, 1);
            }
          },
        },
        configurable: true,
      });

      const userB = { ...proUser, id: "user-b", username: "bob", email: "bob@example.invalid", plan: "free" as const, effectivePlan: "free" as const, tier: "free" as const };
      let activeBrowserCookie: "cookie-a" | "cookie-b" = "cookie-a";
      const cookieToUser = (cookie: string | null) =>
        cookie === "cookie-a" ? proUser : cookie === "cookie-b" ? userB : null;

      const serverLog: Array<{
        method: string;
        path: string;
        credentials: RequestCredentials | undefined;
        cookieSeen: string | null;
        executedAs: string | null;
      }> = [];
      let xhrOpens = 0;

      class GuardedXmlHttpRequest {
        open(): void { xhrOpens += 1; }
        setRequestHeader(): void {}
        send(): void {}
        abort(): void {}
      }
      (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = GuardedXmlHttpRequest;

      globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
        const parsed = new URL(url, origin);
        const path = parsed.pathname;
        const method = (init.method ?? "GET").toUpperCase();
        const cookieSeen = init.credentials === "include" ? activeBrowserCookie : null;
        const executedAs = cookieToUser(cookieSeen)?.id ?? null;
        serverLog.push({ method, path, credentials: init.credentials, cookieSeen, executedAs });

        if (path.endsWith("/auth/get-session")) {
          return sessionResponse(cookieToUser(cookieSeen));
        }
        if (path.endsWith("/account/profile")) {
          if (!executedAs) return Response.json({ message: "Unauthorized" }, { status: 401 });
          return Response.json({ profile: cookieToUser(cookieSeen) });
        }
        if (path === "/http-proxy") {
          return Response.json({ status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ ok: true }) });
        }
        return Response.json({ symbol: "NVDA", executedAs });
      }) as typeof fetch;

      disposeTransport = installBrowserFetchTransports();
      setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));
      const sockets = installTestWebSocket(0);

      // Confirm this tab (Tab A) as Account A.
      await apiClient.getSession();
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);
      serverLog.length = 0;

      // Start a /http-proxy request under confirmed A whose body serialization pauses before send.
      const releaseProxyBody = Promise.withResolvers<void>();
      const slowBlob = new Blob(["proxy-body"]);
      slowBlob.arrayBuffer = async () => {
        await releaseProxyBody.promise;
        return new Uint8Array([1, 2, 3]).buffer;
      };
      const pendingProxy = httpFetch("https://api.fda.gov/drug/event.json?from=tab-a", { method: "POST", body: slowBlob });

      // Simulate Peer Tab 1 beginning POST /api/auth/sign-in/email as B:
      // 1) Peer Tab 1 synchronously marks its active transition in localStorage BEFORE Set-Cookie arrives.
      // 2) Server responds with Set-Cookie: cookie-b and HOLDS the body (no signed-in broadcast yet;
      //    even test BEFORE any BroadcastChannel event is delivered to Tab A!).
      storage.setItem("gloomberb.web.auth-transition.v1", JSON.stringify({
        epoch: 1,
        active: { "peer-tab-1": Date.now() + 30_000 },
      }));
      activeBrowserCookie = "cookie-b";

      // Immediately, even before BroadcastChannel delivers session-changing, Tab A sees the synchronous fence:
      expect(apiClient.isCookieHandshakeBlocked()).toBe(true);
      expect(apiClient.getConfirmedDisplayUser()).toBeNull();

      // A's in-flight /http-proxy body completes now and must omit B's cookie.
      releaseProxyBody.resolve();
      await pendingProxy;

      // A's account read (GET /account/profile) and market read omit B's cookie (cannot read B's data).
      await expect(apiClient.getAccountProfile()).rejects.toBeInstanceOf(ApiRequestError);
      await apiClient.requestJson("/market/quote?symbol=NVDA");

      // A's account writes (PATCH /account/profile, DELETE /account, changePassword, signOut) cannot execute as B.
      await expect(apiClient.updateAccountProfile({ name: "Stale Alice Edit" })).rejects.toBeInstanceOf(ApiRequestError);
      await expect(apiClient.deleteAccount()).rejects.toThrow("updating in another tab");
      await expect(apiClient.changePassword("old-pw", "new-pw")).rejects.toThrow("session is updating");
      await expect(apiClient.signOut()).rejects.toThrow("updating in another tab");

      // A's XHR uploads and new WebSocket handshakes are blocked.
      await expect(apiClient.uploadChatAttachment("general", {
        data: new Uint8Array([1, 2, 3]),
        type: "image/png",
        name: "held-body.png",
      })).rejects.toBeInstanceOf(ApiRequestError);
      expect(xhrOpens).toBe(0);

      const unsubscribeQuotes = apiClient.subscribeQuotes([{ symbol: "NVDA", exchange: "NASDAQ" }], () => {});
      try {
        expect(sockets).toHaveLength(0);

        // Zero requests hit the server with B's cookie or executed as B while Peer Tab 1 held B's sign-in body!
        expect(serverLog.some((entry) => entry.cookieSeen === "cookie-b" || entry.executedAs === userB.id)).toBe(false);
        expect(serverLog.filter((entry) => entry.path === "/http-proxy")).toEqual([
          { method: "POST", path: "/http-proxy", credentials: "omit", cookieSeen: null, executedAs: null },
        ]);
        expect(serverLog.some((entry) => entry.path.endsWith("/account") && entry.method === "DELETE")).toBe(false);
        expect(serverLog.some((entry) => entry.path.endsWith("/auth/change-password"))).toBe(false);
        expect(serverLog.some((entry) => entry.path.endsWith("/auth/sign-out"))).toBe(false);

        // Once Peer Tab 1's sign-in body completes, Peer Tab 1 clears its lease and publishes signed-in for B.
        // First test the window AFTER lease release ({ epoch: 2, active: {} }) and BEFORE any BroadcastChannel
        // or storage notification / reconciliation runs in Tab A: Tab A must remain fenced!
        storage.setItem("gloomberb.web.auth-transition.v1", JSON.stringify({ epoch: 2, active: {} }));
        serverLog.length = 0;

        expect(apiClient.isCookieHandshakeBlocked()).toBe(true);
        expect(apiClient.getConfirmedDisplayUser()).toBeNull();
        expect(apiClient.recentSession(60_000)).toBeUndefined();

        await expect(apiClient.getAccountProfile()).rejects.toBeInstanceOf(ApiRequestError);
        await expect(apiClient.updateAccountProfile({ name: "Post-Release Stale Edit" })).rejects.toBeInstanceOf(ApiRequestError);
        await apiClient.requestJson("/market/quote?symbol=NVDA");
        await httpFetch("https://api.fda.gov/drug/event.json?post-release=1");
        await expect(apiClient.deleteAccount()).rejects.toThrow("updating in another tab");
        await expect(apiClient.changePassword("old-pw", "new-pw")).rejects.toThrow("session is updating");
        await expect(apiClient.signOut()).rejects.toThrow("updating in another tab");
        await expect(apiClient.uploadChatAttachment("general", {
          data: new Uint8Array([4, 5, 6]),
          type: "image/png",
          name: "post-release.png",
        })).rejects.toBeInstanceOf(ApiRequestError);
        expect(xhrOpens).toBe(0);
        expect(sockets).toHaveLength(0);

        // Zero post-release requests carried B's cookie or executed as B before reconciliation.
        expect(serverLog.some((entry) => entry.cookieSeen === "cookie-b" || entry.executedAs === userB.id)).toBe(false);
        expect(serverLog.filter((entry) => entry.path === "/http-proxy")).toEqual([
          { method: "POST", path: "/http-proxy", credentials: "omit", cookieSeen: null, executedAs: null },
        ]);
        expect(serverLog.some((entry) => entry.path.endsWith("/account") && entry.method === "DELETE")).toBe(false);
        expect(serverLog.some((entry) => entry.path.endsWith("/auth/change-password"))).toBe(false);
        expect(serverLog.some((entry) => entry.path.endsWith("/auth/sign-out"))).toBe(false);

        // Delivering ONLY the post-release storage event (with an empty active lease map, even if Tab A never
        // observed the active lease) must reconcile Tab A to B and un-fence it.
        const confirmedB = Promise.withResolvers<void>();
        const stopWatch = apiClient.subscribeCurrentUser(() => {
          if (apiClient.getConfirmedDisplayUser()?.id === userB.id) confirmedB.resolve();
        });
        try {
          for (const listener of storageListeners) {
            listener({
              key: "gloomberb.web.auth-transition.v1",
              newValue: JSON.stringify({ epoch: 2, active: {} }),
            } as StorageEvent);
          }
          await withDeadline(confirmedB.promise, 2_000, "Peer tab did not reconcile from post-release storage event");
        } finally {
          stopWatch();
        }
        expect(apiClient.isCookieHandshakeBlocked()).toBe(false);
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userB.id);
        expect(sockets).toHaveLength(1);
      } finally {
        unsubscribeQuotes();
      }
    });
  } finally {
    disposeTransport?.();
    setCloudApiUploadTransport(null);
    setHttpFetchTransport(null);
    FakeBroadcastChannel.peers.clear();
    if (previousBroadcastChannel) Object.defineProperty(globalThis, "BroadcastChannel", previousBroadcastChannel);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
    if (previousXhr === undefined) Reflect.deleteProperty(globalThis, "XMLHttpRequest");
    else (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = previousXhr;
  }
});

test("tab that never observed an active peer lease stays fenced after peer release and reconciles on storage event", async () => {
  FakeBroadcastChannel.peers.clear();
  const previousBroadcastChannel = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const previousXhr = (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
  let disposeTransport: (() => void) | undefined;

  try {
    await withBrowserSession(async (storage) => {
      Object.defineProperty(globalThis, "BroadcastChannel", { value: FakeBroadcastChannel, configurable: true });
      const storageListeners: Array<(event: StorageEvent) => void> = [];
      Object.defineProperty(globalThis, "window", {
        value: {
          addEventListener(type: string, listener: (event: StorageEvent) => void) {
            if (type === "storage") storageListeners.push(listener);
          },
          removeEventListener(type: string, listener: (event: StorageEvent) => void) {
            if (type === "storage") {
              const index = storageListeners.indexOf(listener);
              if (index >= 0) storageListeners.splice(index, 1);
            }
          },
        },
        configurable: true,
      });

      const userB = { ...proUser, id: "user-b", username: "bob", email: "bob@example.invalid", plan: "free" as const, effectivePlan: "free" as const, tier: "free" as const };
      let activeBrowserCookie: "cookie-a" | "cookie-b" = "cookie-a";
      const cookieToUser = (cookie: string | null) =>
        cookie === "cookie-a" ? proUser : cookie === "cookie-b" ? userB : null;
      const serverLog: Array<{ method: string; path: string; credentials: RequestCredentials | undefined; executedAs: string | null }> = [];
      let xhrOpens = 0;

      class GuardedXmlHttpRequest {
        open(): void { xhrOpens += 1; }
        setRequestHeader(): void {}
        send(): void {}
        abort(): void {}
      }
      (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = GuardedXmlHttpRequest;

      globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
        const parsed = new URL(url, origin);
        const path = parsed.pathname;
        const method = (init.method ?? "GET").toUpperCase();
        const cookieSeen = init.credentials === "include" ? activeBrowserCookie : null;
        const executedAs = cookieToUser(cookieSeen)?.id ?? null;
        serverLog.push({ method, path, credentials: init.credentials, executedAs });
        if (path.endsWith("/auth/get-session")) return sessionResponse(cookieToUser(cookieSeen));
        if (path.endsWith("/account/profile")) {
          if (!executedAs) return Response.json({ message: "Unauthorized" }, { status: 401 });
          return Response.json({ profile: cookieToUser(cookieSeen) });
        }
        return Response.json({ ok: true, executedAs });
      }) as typeof fetch;

      disposeTransport = installBrowserFetchTransports();
      setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));
      const sockets = installTestWebSocket(0);

      // Confirm Tab A as Account A and open an active market socket for A.
      await apiClient.getSession();
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);
      const unsubscribeQuotes = apiClient.subscribeQuotes([{ symbol: "NVDA", exchange: "NASDAQ" }], () => {});
      try {
        expect(sockets).toHaveLength(1);
        expect(sockets[0]!.closeCalls).toBe(0);
        serverLog.length = 0;

        // Peer tab completes an entire A -> B transition and releases its lease WITHOUT Tab A ever observing
        // the active lease state (epoch jumps directly from 0 to 2 with active: {}).
        activeBrowserCookie = "cookie-b";
        storage.setItem("gloomberb.web.auth-transition.v1", JSON.stringify({ epoch: 2, active: {} }));

        // Before any BroadcastChannel or storage event is processed, Tab A is already fenced.
        expect(apiClient.isCookieHandshakeBlocked()).toBe(true);
        expect(apiClient.getConfirmedDisplayUser()).toBeNull();
        await expect(apiClient.getAccountProfile()).rejects.toBeInstanceOf(ApiRequestError);
        await expect(apiClient.deleteAccount()).rejects.toThrow("updating in another tab");
        await expect(apiClient.signOut()).rejects.toThrow("updating in another tab");
        await expect(apiClient.uploadChatAttachment("general", {
          data: new Uint8Array([7, 8, 9]),
          type: "image/png",
          name: "missed-lease.png",
        })).rejects.toBeInstanceOf(ApiRequestError);
        expect(xhrOpens).toBe(0);
        // Existing socket for A was torn down and no socket opened for B yet.
        expect(sockets[0]!.closeCalls).toBe(1);
        expect(sockets).toHaveLength(1);
        expect(serverLog.some((entry) => entry.executedAs === userB.id)).toBe(false);
        expect(serverLog.some((entry) => entry.path.endsWith("/account") && entry.method === "DELETE")).toBe(false);

        // Storage event arrives showing empty active leases at epoch 2: Tab A reconciles to B and opens B's socket.
        const confirmedB = Promise.withResolvers<void>();
        const stopWatch = apiClient.subscribeCurrentUser(() => {
          if (apiClient.getConfirmedDisplayUser()?.id === userB.id) confirmedB.resolve();
        });
        try {
          for (const listener of storageListeners) {
            listener({
              key: "gloomberb.web.auth-transition.v1",
              newValue: JSON.stringify({ epoch: 2, active: {} }),
            } as StorageEvent);
          }
          await withDeadline(confirmedB.promise, 2_000, "Tab that missed active lease did not reconcile from storage event");
        } finally {
          stopWatch();
        }
        expect(apiClient.isCookieHandshakeBlocked()).toBe(false);
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userB.id);
        expect(sockets).toHaveLength(2);
      } finally {
        unsubscribeQuotes();
      }
    });
  } finally {
    disposeTransport?.();
    setCloudApiUploadTransport(null);
    setHttpFetchTransport(null);
    FakeBroadcastChannel.peers.clear();
    if (previousBroadcastChannel) Object.defineProperty(globalThis, "BroadcastChannel", previousBroadcastChannel);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
    if (previousXhr === undefined) Reflect.deleteProperty(globalThis, "XMLHttpRequest");
    else (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = previousXhr;
  }
});

test.each(["guest", "cached-user"] as const)(
  "ambient cookie sign-out fails closed with zero wire requests during held boot check and after timeout (%s)",
  async (mode) => {
    let disposeTransport: (() => void) | undefined;
    try {
      await withBrowserSession(async (storage) => {
        if (mode === "cached-user") {
          rememberBrowserSessionUser(storage, sessionBinding, proUser);
        }
        const heldSession = Promise.withResolvers<Response>();
        let sessionFetches = 0;
        let signOutCalls = 0;
        let ambientSessionAlive = true;

        globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
          const path = new URL(url, origin).pathname;
          if (path.endsWith("/auth/get-session")) {
            sessionFetches += 1;
            if (sessionFetches === 1) return heldSession.promise;
            return sessionResponse(ambientSessionAlive ? proUser : null);
          }
          if (path.endsWith("/auth/sign-out")) {
            signOutCalls += 1;
            ambientSessionAlive = false;
            return Response.json({ success: true });
          }
          return Response.json({});
        }) as typeof fetch;

        disposeTransport = installBrowserFetchTransports();
        setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));

        await withDeadline(
          restoreBrowserCloudSession({ firstVisit: mode === "guest", budgetMs: 25 }),
          500,
          "Boot check did not yield immediately",
        );
        expect(sessionFetches).toBe(1);
        expect(apiClient.isCookieHandshakeBlocked()).toBe(true);

        // 1. While the boot check is still held (cookieIdentity === "pending"), both entry points fail closed.
        await expect(apiClient.signOut()).rejects.toThrow("verified");
        await expect(browserCredentialedFetch(`${origin}/api/auth/sign-out`, { method: "POST" }))
          .rejects.toThrow("verified");
        expect(signOutCalls).toBe(0);
        expect(ambientSessionAlive).toBe(true);

        // 2. After the boot budget times out ("unavailable" for guest, still "pending" for cached-user),
        //    both entry points still fail closed with zero wire logout requests.
        await Bun.sleep(40);
        if (mode === "guest") expect(apiClient.isCookieIdentityUnavailable()).toBe(true);
        expect(apiClient.isCookieHandshakeBlocked()).toBe(true);

        await expect(apiClient.signOut()).rejects.toThrow("verified");
        await expect(browserCredentialedFetch(`${origin}/api/auth/sign-out`, { method: "POST" }))
          .rejects.toThrow("verified");
        expect(signOutCalls).toBe(0);
        expect(ambientSessionAlive).toBe(true);

        // 3. Once get-session verifies the ambient cookie, apiClient.signOut() revokes it cleanly.
        heldSession.resolve(sessionResponse(proUser));
        const confirmed = Promise.withResolvers<void>();
        const stopWatch = apiClient.subscribeCurrentUser(() => {
          if (apiClient.getConfirmedDisplayUser()?.id === proUser.id) confirmed.resolve();
        });
        try {
          if (apiClient.getConfirmedDisplayUser()?.id !== proUser.id) {
            await withDeadline(confirmed.promise, 1_000, "Boot session did not confirm");
          }
        } finally {
          stopWatch();
        }
        await apiClient.signOut();
        expect(signOutCalls).toBe(1);
        expect(ambientSessionAlive).toBe(false);
      }, mode === "guest" ? NO_SESSION_COOKIE : sessionBinding);
    } finally {
      disposeTransport?.();
      setCloudApiUploadTransport(null);
      setHttpFetchTransport(null);
    }
  },
);

test("peer reconciliation with adopted token A reads ambient cookie without planting A on peer sign-out or peer HttpOnly B before auth-sync", async () => {
  FakeBroadcastChannel.peers.clear();
  const previousBroadcastChannel = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "BroadcastChannel", { value: FakeBroadcastChannel, configurable: true });
  let disposeTransport: (() => void) | undefined;

  try {
    await withBrowserSession(async (storage) => {
      const storageListeners: Array<(event: StorageEvent) => void> = [];
      Object.defineProperty(globalThis, "window", {
        value: {
          addEventListener(type: string, listener: (event: StorageEvent) => void) {
            if (type === "storage") storageListeners.push(listener);
          },
          removeEventListener(type: string, listener: (event: StorageEvent) => void) {
            if (type === "storage") {
              const index = storageListeners.indexOf(listener);
              if (index >= 0) storageListeners.splice(index, 1);
            }
          },
        },
        configurable: true,
      });

      const userB = { ...proUser, id: "user-b", username: "bob", email: "bob@example.invalid", plan: "free" as const, effectivePlan: "free" as const, tier: "free" as const };
      const jsCookies = new Map<string, string>();
      let httpOnlyCookie: string | null = null;
      const cookieWriteAttempts: string[] = [];

      Object.defineProperty(globalThis, "document", {
        value: {
          querySelector: () => ({ content: sessionBinding }),
          get cookie(): string {
            return [...jsCookies.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
          },
          set cookie(raw: string) {
            cookieWriteAttempts.push(raw);
            const parts = raw.split(";").map((part) => part.trim());
            const eq = parts[0]!.indexOf("=");
            if (eq <= 0) return;
            const name = parts[0]!.slice(0, eq).trim();
            const value = parts[0]!.slice(eq + 1).trim();
            const expire = parts.some((part) => /^max-age=0$/i.test(part));
            if (httpOnlyCookie !== null && name.endsWith("gloomberb.session_token")) {
              return;
            }
            if (expire) jsCookies.delete(name);
            else jsCookies.set(name, value);
          },
        },
        configurable: true,
      });
      Object.defineProperty(globalThis, "location", { value: { origin, protocol: "https:" }, configurable: true });

      const effectiveBrowserToken = (): string | null =>
        httpOnlyCookie ?? jsCookies.get("__Secure-gloomberb.session_token") ?? jsCookies.get("gloomberb.session_token") ?? null;
      const tokenToUser = (token: string | null) =>
        token === "adopted-token-a" || token === "adopted-token-a-2"
          ? proUser
          : token === "httponly-b"
            ? userB
            : null;
      const sessionLog: Array<{ credentials: RequestCredentials | undefined; tokenSeen: string | null }> = [];
      const nonAuthLog: Array<{ credentials: RequestCredentials | undefined; tokenSeen: string | null }> = [];

      globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
        const path = new URL(url, origin).pathname;
        const tokenSeen = init.credentials === "include" ? effectiveBrowserToken() : null;
        if (path.endsWith("/auth/get-session")) {
          sessionLog.push({ credentials: init.credentials, tokenSeen });
          return sessionResponse(tokenToUser(tokenSeen));
        }
        nonAuthLog.push({ credentials: init.credentials, tokenSeen });
        return Response.json({ ok: true, userId: tokenToUser(tokenSeen)?.id ?? null });
      }) as typeof fetch;

      disposeTransport = installBrowserFetchTransports();
      setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));
      const peerTransitionChannel = new FakeBroadcastChannel("gloomberb.web.auth-transition.v1");

      try {
        // Confirm Tab 1 with adopted raw device token A.
        apiClient.setSessionToken("adopted-token-a");
        await apiClient.getSession();
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);
        expect(apiClient.getSessionToken()).toBe("adopted-token-a");
        expect(effectiveBrowserToken()).toBe("adopted-token-a");

        // 1. Peer tab signs out (clears browser cookies) and releases lease (epoch +2), BEFORE any auth-sync event.
        jsCookies.clear();
        httpOnlyCookie = null;
        cookieWriteAttempts.length = 0;
        sessionLog.length = 0;
        const epochAfterAdopt1 = JSON.parse(storage.getItem("gloomberb.web.auth-transition.v1") ?? "{\"epoch\":0}").epoch as number;
        storage.setItem("gloomberb.web.auth-transition.v1", JSON.stringify({ epoch: epochAfterAdopt1 + 2, active: {} }));

        // Even a direct GET /api/auth/get-session carrying A's Cookie header while peer-fenced must NOT plant A.
        const directRes = await browserCredentialedFetch(sessionUrl, {
          headers: { Cookie: "__Secure-gloomberb.session_token=adopted-token-a; gloomberb.session_token=adopted-token-a" },
        });
        expect(await directRes.json()).toBeNull();
        expect(cookieWriteAttempts).toEqual([]);
        expect(effectiveBrowserToken()).toBeNull();

        // Peer release triggers reconciliation via session-settled (no auth-sync event delivered).
        const settledSignedOut = Promise.withResolvers<void>();
        const stopOutWatch = apiClient.subscribeCurrentUser(() => {
          if (!apiClient.isCookieHandshakeBlocked() && apiClient.getCurrentUser() === null) settledSignedOut.resolve();
        });
        try {
          peerTransitionChannel.postMessage({ id: "peer-release-signout", type: "session-settled", tabId: "peer-tab" });
          await withDeadline(settledSignedOut.promise, 2_000, "Peer sign-out reconciliation did not settle");
        } finally {
          stopOutWatch();
        }
        expect(cookieWriteAttempts).toEqual([]);
        expect(effectiveBrowserToken()).toBeNull();
        expect(apiClient.getSessionToken()).toBeNull();
        expect(apiClient.getCurrentUser()).toBeNull();
        expect(apiClient.isSignedIn()).toBe(false);
        expect(apiClient.isCookieHandshakeBlocked()).toBe(false);
        expect(sessionLog.every((entry) => entry.tokenSeen === null)).toBe(true);

        // 2. Re-adopt a raw token A, then peer tab installs an HttpOnly cookie for B and releases lease (epoch 2 -> 4),
        //    BEFORE any auth-sync event. Reconciliation must read B without attempting to plant A (no 409).
        apiClient.setSessionToken("adopted-token-a-2");
        await apiClient.getSession();
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);
        expect(apiClient.getSessionToken()).toBe("adopted-token-a-2");

        jsCookies.clear();
        httpOnlyCookie = "httponly-b";
        cookieWriteAttempts.length = 0;
        sessionLog.length = 0;
        const epochAfterAdopt2 = JSON.parse(storage.getItem("gloomberb.web.auth-transition.v1") ?? "{\"epoch\":0}").epoch as number;
        storage.setItem("gloomberb.web.auth-transition.v1", JSON.stringify({ epoch: epochAfterAdopt2 + 2, active: {} }));

        const settledUserB = Promise.withResolvers<void>();
        const stopBWatch = apiClient.subscribeCurrentUser(() => {
          if (apiClient.getConfirmedDisplayUser()?.id === userB.id) settledUserB.resolve();
        });
        try {
          peerTransitionChannel.postMessage({ id: "peer-release-httponly-b", type: "session-settled", tabId: "peer-tab" });
          await withDeadline(settledUserB.promise, 2_000, "Peer HttpOnly B reconciliation did not confirm B");
        } finally {
          stopBWatch();
        }
        expect(cookieWriteAttempts).toEqual([]);
        expect(apiClient.getSessionToken()).toBeNull();
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userB.id);
        expect(apiClient.isCookieHandshakeBlocked()).toBe(false);
        expect(sessionLog).toEqual([{ credentials: "include", tokenSeen: "httponly-b" }]);

        // Subsequent non-auth request succeeds with B's HttpOnly cookie cleanly.
        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
        expect(nonAuthLog.at(-1)).toEqual({ credentials: "include", tokenSeen: "httponly-b" });
      } finally {
        peerTransitionChannel.close();
      }
    });
  } finally {
    disposeTransport?.();
    setCloudApiUploadTransport(null);
    setHttpFetchTransport(null);
    FakeBroadcastChannel.peers.clear();
    if (previousBroadcastChannel) Object.defineProperty(globalThis, "BroadcastChannel", previousBroadcastChannel);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("delayed out-of-order signed-out event with mismatched epoch is rejected before mutating verified B or active peer fence", async () => {
  FakeBroadcastChannel.peers.clear();
  const previousBroadcastChannel = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "BroadcastChannel", { value: FakeBroadcastChannel, configurable: true });
  let disposeTransport: (() => void) | undefined;

  try {
    await withBrowserSession(async (storage) => {
      const storageListeners: Array<(event: StorageEvent) => void> = [];
      Object.defineProperty(globalThis, "window", {
        value: {
          addEventListener(type: string, listener: (event: StorageEvent) => void) {
            if (type === "storage") storageListeners.push(listener);
          },
          removeEventListener(type: string, listener: (event: StorageEvent) => void) {
            if (type === "storage") {
              const index = storageListeners.indexOf(listener);
              if (index >= 0) storageListeners.splice(index, 1);
            }
          },
        },
        configurable: true,
      });

      const userB = { ...proUser, id: "user-b", username: "bob", email: "bob@example.invalid", plan: "free" as const, effectivePlan: "free" as const, tier: "free" as const };
      let activeCookieUser: typeof proUser | typeof userB | null = proUser;
      let sessionReads = 0;
      const nonAuthLog: Array<{ credentials: RequestCredentials | undefined; cookieUser: string | null; uiUser: string | null }> = [];

      globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
        const path = new URL(url, origin).pathname;
        const seenUser = init.credentials === "include" ? activeCookieUser : null;
        if (path.endsWith("/auth/get-session")) {
          sessionReads += 1;
          return sessionResponse(seenUser);
        }
        nonAuthLog.push({
          credentials: init.credentials,
          cookieUser: seenUser?.id ?? null,
          uiUser: apiClient.getCurrentUser()?.id ?? null,
        });
        return Response.json({ ok: true });
      }) as typeof fetch;

      disposeTransport = installBrowserFetchTransports();
      setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));
      const peerSyncChannel = new FakeBroadcastChannel("gloomberb.web.auth-sync.v1");
      const peerTransitionChannel = new FakeBroadcastChannel("gloomberb.web.auth-transition.v1");

      try {
        // Boot as A at epoch 0.
        await apiClient.getSession();
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);

        // Peer logs out at epoch 2, then signs in as B at epoch 4; Tab 1 reconciles and verifies B at epoch 4.
        activeCookieUser = userB;
        storage.setItem("gloomberb.web.auth-transition.v1", JSON.stringify({ epoch: 4, active: {} }));
        await apiClient.getSession();
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userB.id);
        expect(apiClient.isCookieHandshakeBlocked()).toBe(false);
        expect(readBrowserSessionUser(storage, sessionBinding)?.id).toBe(userB.id);

        // Delayed signed-out from epoch 2 arrives via BroadcastChannel and via storage event,
        // A mismatched epoch can request verification without signing out the verified account.
        const beforeStaleEvents = sessionReads;
        peerSyncChannel.postMessage({ id: "stale-logout-bc", type: "signed-out", outcome: "log-out", epoch: 2 });
        const staleStorageEvent = { id: "stale-logout-storage", type: "signed-out", outcome: "log-out", epoch: 2 };
        const futureStorageEvent = { id: "future-logout-storage", type: "signed-out", outcome: "log-out", epoch: 99 };
        for (const listener of storageListeners) {
          listener({ key: "gloomberb.web.auth-sync.v1", newValue: JSON.stringify(staleStorageEvent) } as StorageEvent);
          listener({ key: "gloomberb.web.auth-sync.v1", newValue: JSON.stringify(futureStorageEvent) } as StorageEvent);
        }

        expect(sessionReads).toBeGreaterThan(beforeStaleEvents);
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userB.id);
        expect(apiClient.getCurrentUser()?.id).toBe(userB.id);
        expect(apiClient.isSignedIn()).toBe(true);
        expect(apiClient.isCookieHandshakeBlocked()).toBe(false);
        expect(readBrowserSessionUser(storage, sessionBinding)?.id).toBe(userB.id);

        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
        expect(nonAuthLog.at(-1)).toEqual({ credentials: "include", cookieUser: userB.id, uiUser: userB.id });

        // During an active peer transition at epoch 5, a delayed epoch 4 signed-out must not drop the peer fence.
        storage.setItem(
          "gloomberb.web.auth-transition.v1",
          JSON.stringify({ epoch: 5, active: { "peer-tab": Date.now() + 30_000 } }),
        );
        peerTransitionChannel.postMessage({ id: "peer-start-5", type: "session-changing", tabId: "peer-tab" });
        expect(apiClient.isCookieHandshakeBlocked()).toBe(true);

        peerSyncChannel.postMessage({ id: "stale-logout-4", type: "signed-out", outcome: "log-out", epoch: 4 });
        expect(apiClient.isCookieHandshakeBlocked()).toBe(true);
        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=AAPL`);
        expect(nonAuthLog.at(-1)).toEqual({ credentials: "omit", cookieUser: null, uiUser: userB.id });
      } finally {
        peerSyncChannel.close();
        peerTransitionChannel.close();
      }
    });
  } finally {
    disposeTransport?.();
    setCloudApiUploadTransport(null);
    setHttpFetchTransport(null);
    FakeBroadcastChannel.peers.clear();
    if (previousBroadcastChannel) Object.defineProperty(globalThis, "BroadcastChannel", previousBroadcastChannel);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("first write of an adopted device token establishes the peer fence before mutating document.cookie and holds it through reconciliation", async () => {
  FakeBroadcastChannel.peers.clear();
  const previousBroadcastChannel = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const previousXhr = (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
  Object.defineProperty(globalThis, "BroadcastChannel", { value: FakeBroadcastChannel, configurable: true });
  let disposeTransport: (() => void) | undefined;

  try {
    await withBrowserSession(async (storage) => {
      const storageListeners: Array<(event: StorageEvent) => void> = [];
      Object.defineProperty(globalThis, "window", {
        value: {
          addEventListener(type: string, listener: (event: StorageEvent) => void) {
            if (type === "storage") storageListeners.push(listener);
          },
          removeEventListener(type: string, listener: (event: StorageEvent) => void) {
            if (type === "storage") {
              const index = storageListeners.indexOf(listener);
              if (index >= 0) storageListeners.splice(index, 1);
            }
          },
        },
        configurable: true,
      });

      Object.defineProperty(globalThis, "location", {
        value: { origin, protocol: "https:" },
        configurable: true,
      });

      const jsCookies = new Map<string, string>();
      const cookieWriteSnapshots: Array<{
        name: string;
        value: string;
        transitionAtWrite: ReturnType<typeof tabLeases>[number] | undefined;
        changingEventsBeforeWrite: number;
      }> = [];
      const readTransition = () => tabLeases(storage)[0];
      const peerSyncEvents: unknown[] = [];
      const peerTransitionEvents: Array<{ type: string; tabId: string }> = [];
      const peerSyncChannel = new FakeBroadcastChannel("gloomberb.web.auth-sync.v1");
      const peerTransitionChannel = new FakeBroadcastChannel("gloomberb.web.auth-transition.v1");
      peerSyncChannel.onmessage = (event) => { peerSyncEvents.push(event.data); };
      peerTransitionChannel.onmessage = (event) => {
        peerTransitionEvents.push(event.data as { type: string; tabId: string });
      };

      const originalDoc = globalThis.document;
      Object.defineProperty(originalDoc, "cookie", {
        configurable: true,
        get() {
          return [...jsCookies.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
        },
        set(raw: string) {
          const parts = raw.split(";").map((part) => part.trim());
          const first = parts[0] ?? "";
          const eq = first.indexOf("=");
          if (eq <= 0) return;
          const name = first.slice(0, eq).trim();
          const value = first.slice(eq + 1).trim();
          const expire = parts.some((part) => /^max-age=0$/i.test(part));
          cookieWriteSnapshots.push({
            name,
            value,
            transitionAtWrite: readTransition(),
            changingEventsBeforeWrite: peerTransitionEvents.filter((event) => event.type === "session-changing").length,
          });
          if (expire) jsCookies.delete(name);
          else jsCookies.set(name, value);
        },
      });

      const userB = {
        ...proUser,
        id: "user-b",
        username: "bob",
        email: "bob@example.invalid",
        plan: "free" as const,
        effectivePlan: "free" as const,
        tier: "free" as const,
      };
      const currentCookieToken = () =>
        jsCookies.get("__Secure-gloomberb.session_token") ?? jsCookies.get("gloomberb.session_token") ?? null;
      const tokenToUser = (token: string | null) =>
        token === "adopted-token-a" ? proUser : token === "adopted-token-b" ? userB : null;

      let xhrOpens = 0;
      class GuardedXmlHttpRequest {
        open(): void { xhrOpens += 1; }
        setRequestHeader(): void {}
        send(): void {}
        abort(): void {}
      }
      (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = GuardedXmlHttpRequest;

      try {
        // --- Part 1: Adopting tab (Tab 2) plants adopted-token-b over script-set adopted-token-a while get-session is held ---
        jsCookies.set("__Secure-gloomberb.session_token", "adopted-token-a");
        jsCookies.set("gloomberb.session_token", "adopted-token-a");
        storage.setItem("gloomberb.web.auth-transition.v1", JSON.stringify({ epoch: 0, active: {} }));

        const adoptionFetchStarted = Promise.withResolvers<void>();
        const adoptionFetchHeld = Promise.withResolvers<Response>();
        globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
          const path = new URL(url, origin).pathname;
          if (path.endsWith("/auth/get-session")) {
            adoptionFetchStarted.resolve();
            return adoptionFetchHeld.promise;
          }
          return Response.json({ ok: true, tokenSeen: init.credentials === "include" ? currentCookieToken() : null });
        }) as typeof fetch;

        disposeTransport = installBrowserFetchTransports();
        setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));

        apiClient.setSessionToken("adopted-token-b");
        const adoptionPromise = apiClient.getSession();
        await withDeadline(adoptionFetchStarted.promise, 2_000, "Adoption get-session did not start");

        // Peer fence and epoch bump MUST exist in localStorage and BroadcastChannel BEFORE document.cookie changed to B.
        expect(currentCookieToken()).toBe("adopted-token-b");
        expect(cookieWriteSnapshots.length).toBeGreaterThan(0);
        for (const snapshot of cookieWriteSnapshots) {
          expect(snapshot.value).toBe("adopted-token-b");
          expect(snapshot.transitionAtWrite?.seq).toBe(1);
          expect(snapshot.transitionAtWrite?.expiresAt).toBeGreaterThan(Date.now());
          expect(snapshot.changingEventsBeforeWrite).toBeGreaterThanOrEqual(1);
        }
        // While adoption get-session is held, lease stays active and signed-in has not been published prematurely.
        const heldTransition = readTransition();
        expect(heldTransition?.seq).toBe(1);
        expect(heldTransition?.expiresAt).toBeGreaterThan(Date.now());
        expect(peerSyncEvents).toEqual([]);

        // The signed-in event includes both the unchanged legacy epoch and the settled tab sequence.
        adoptionFetchHeld.resolve(sessionResponse(userB));
        await adoptionPromise;
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userB.id);
        const settledTransition = readTransition();
        expect(settledTransition?.seq).toBe(2);
        expect(settledTransition?.expiresAt).toBe(0);
        expect(peerSyncEvents).toEqual([
          expect.objectContaining({ type: "signed-in", userId: userB.id, epoch: `legacy=0&${settledTransition?.id}=2` }),
        ]);

        // Clean up Tab 2 before running Tab 1 against the exact same held -> settled adoption transition.
        disposeTransport();
        disposeTransport = undefined;
        apiClient.setSessionToken(null);

        // --- Part 2: Peer tab (Tab 1) confirmed as A on script-set cookie A while Tab 2 plants B and holds adoption check ---
        jsCookies.clear();
        jsCookies.set("__Secure-gloomberb.session_token", "adopted-token-a");
        jsCookies.set("gloomberb.session_token", "adopted-token-a");
        storage.setItem("gloomberb.web.auth-transition.v1", JSON.stringify({ epoch: 0, active: {} }));
        storage.removeItem(transitionPrefix + settledTransition!.id);
        cookieWriteSnapshots.length = 0;

        let holdTab1Reconcile = false;
        const tab1ReconcileStarted = Promise.withResolvers<void>();
        const tab1ReconcileHeld = Promise.withResolvers<Response>();
        const tab1WireLog: Array<{ method: string; path: string; credentials: RequestCredentials | undefined; tokenSeen: string | null }> = [];

        globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
          const path = new URL(url, origin).pathname;
          const method = (init.method ?? "GET").toUpperCase();
          const tokenSeen = init.credentials === "include" ? currentCookieToken() : null;
          tab1WireLog.push({ method, path, credentials: init.credentials, tokenSeen });
          if (path.endsWith("/auth/get-session")) {
            if (holdTab1Reconcile) {
              tab1ReconcileStarted.resolve();
              return tab1ReconcileHeld.promise;
            }
            return sessionResponse(tokenToUser(tokenSeen));
          }
          if (path === "/http-proxy") {
            return Response.json({ status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ ok: true }) });
          }
          return Response.json({ ok: true, userId: tokenToUser(tokenSeen)?.id ?? null });
        }) as typeof fetch;

        disposeTransport = installBrowserFetchTransports();
        setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));

        // Tab 1 confirms as A on script-set cookie A.
        apiClient.setSessionToken("adopted-token-a");
        await apiClient.getSession();
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);
        expect(apiClient.isCookieHandshakeBlocked()).toBe(false);

        // Tab 2 starts adoption: establishes peer fence (epoch + 1, active lease) BEFORE overwriting cookie to B.
        const peerAdoptionEpoch = 1;
        storage.setItem(
          "gloomberb.web.auth-transition.v1",
          JSON.stringify({ epoch: peerAdoptionEpoch, active: { "tab-2-adopter": Date.now() + 30_000 } }),
        );
        jsCookies.set("__Secure-gloomberb.session_token", "adopted-token-b");
        jsCookies.set("gloomberb.session_token", "adopted-token-b");
        tab1WireLog.length = 0;
        cookieWriteSnapshots.length = 0;
        xhrOpens = 0;

        // Even BEFORE any BroadcastChannel/storage event arrives, Tab 1 must fence all credentialed traffic while showing A.
        expect(apiClient.isCookieHandshakeBlocked()).toBe(true);
        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
        expect(tab1WireLog.at(-1)).toEqual({
          method: "GET",
          path: "/api/market/quote",
          credentials: "omit",
          tokenSeen: null,
        });
        await httpFetch("https://api.fda.gov/drug/event.json?from=tab-1");
        expect(tab1WireLog.at(-1)).toEqual({
          method: "POST",
          path: "/http-proxy",
          credentials: "omit",
          tokenSeen: null,
        });
        await expect(
          apiClient.uploadChatAttachment("general", {
            data: new Uint8Array([1, 2, 3]),
            type: "image/png",
            name: "test.png",
          }),
        ).rejects.toBeInstanceOf(ApiRequestError);
        expect(xhrOpens).toBe(0);
        const sockets = installTestWebSocket(0);
        const unsubQuotes = apiClient.subscribeQuotes([{ symbol: "NVDA", exchange: "NASDAQ" }], () => {});
        try {
          expect(sockets).toHaveLength(0);
        } finally {
          unsubQuotes();
        }
        await expect(apiClient.signOut()).rejects.toThrow(/another tab/i);
        expect(tab1WireLog.filter((entry) => entry.path.endsWith("/auth/sign-out"))).toEqual([]);
        expect(cookieWriteSnapshots).toEqual([]);

        // Tab 2's adoption check settles (epoch + 2, lease released) and broadcasts signed-in for B;
        // hold Tab 1's own reconciliation get-session to prove Tab 1 stays fenced through reconciliation.
        holdTab1Reconcile = true;
        const settledEpoch = 2;
        storage.setItem("gloomberb.web.auth-transition.v1", JSON.stringify({ epoch: settledEpoch, active: {} }));
        peerSyncChannel.postMessage({
          id: "tab2-adopted-b",
          type: "signed-in",
          userId: userB.id,
          authKey: `${userB.id}:1:free:free:free:`,
          epoch: settledEpoch,
        });
        await withDeadline(tab1ReconcileStarted.promise, 2_000, "Tab 1 reconciliation get-session did not start");

        // During held reconciliation, Tab 1 stays fenced, omits cookies on API traffic, and never re-plants token A.
        expect(apiClient.isCookieHandshakeBlocked()).toBe(true);
        expect(currentCookieToken()).toBe("adopted-token-b");
        expect(cookieWriteSnapshots).toEqual([]);
        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=AAPL`);
        expect(tab1WireLog.at(-1)).toEqual({
          method: "GET",
          path: "/api/market/quote",
          credentials: "omit",
          tokenSeen: null,
        });

        // Once Tab 1's reconciliation completes with B, Tab 1 confirms B and resumes credentialed traffic as B.
        const tab1ConfirmedB = Promise.withResolvers<void>();
        const stopBWatch = apiClient.subscribeCurrentUser(() => {
          if (apiClient.getConfirmedDisplayUser()?.id === userB.id) tab1ConfirmedB.resolve();
        });
        try {
          tab1ReconcileHeld.resolve(sessionResponse(userB));
          await withDeadline(tab1ConfirmedB.promise, 2_000, "Tab 1 did not confirm B after reconciliation");
        } finally {
          stopBWatch();
        }
        expect(apiClient.isCookieHandshakeBlocked()).toBe(false);
        expect(apiClient.getSessionToken()).toBeNull();
        expect(cookieWriteSnapshots).toEqual([]);
        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=MSFT`);
        expect(tab1WireLog.at(-1)).toEqual({
          method: "GET",
          path: "/api/market/quote",
          credentials: "include",
          tokenSeen: "adopted-token-b",
        });
      } finally {
        peerSyncChannel.close();
        peerTransitionChannel.close();
      }
    });
  } finally {
    disposeTransport?.();
    setCloudApiUploadTransport(null);
    setHttpFetchTransport(null);
    FakeBroadcastChannel.peers.clear();
    if (previousBroadcastChannel) Object.defineProperty(globalThis, "BroadcastChannel", previousBroadcastChannel);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
    if (previousXhr === undefined) Reflect.deleteProperty(globalThis, "XMLHttpRequest");
    else (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = previousXhr;
  }
});

test("epoch-less signed-out from a pre-upgrade tab is treated as a reconciliation hint and never reopens guest traffic while cookie B is active", async () => {
  FakeBroadcastChannel.peers.clear();
  const previousBroadcastChannel = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const previousXhr = (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
  Object.defineProperty(globalThis, "BroadcastChannel", { value: FakeBroadcastChannel, configurable: true });
  let disposeTransport: (() => void) | undefined;

  try {
    await withBrowserSession(async (storage) => {
      const storageListeners: Array<(event: StorageEvent) => void> = [];
      Object.defineProperty(globalThis, "window", {
        value: {
          addEventListener(type: string, listener: (event: StorageEvent) => void) {
            if (type === "storage") storageListeners.push(listener);
          },
          removeEventListener(type: string, listener: (event: StorageEvent) => void) {
            if (type === "storage") {
              const index = storageListeners.indexOf(listener);
              if (index >= 0) storageListeners.splice(index, 1);
            }
          },
        },
        configurable: true,
      });

      const userB = {
        ...proUser,
        id: "user-b",
        username: "bob",
        email: "bob@example.invalid",
        plan: "free" as const,
        effectivePlan: "free" as const,
        tier: "free" as const,
      };
      let activeCookieUser: typeof userB | null = userB;
      let holdReconcile: { started: PromiseWithResolvers<void>; response: PromiseWithResolvers<Response> } | null = null;
      const wireLog: Array<{ method: string; path: string; credentials: RequestCredentials | undefined; cookieUser: string | null }> = [];
      let xhrOpens = 0;

      class GuardedXmlHttpRequest {
        open(): void { xhrOpens += 1; }
        setRequestHeader(): void {}
        send(): void {}
        abort(): void {}
      }
      (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = GuardedXmlHttpRequest;

      globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
        const path = new URL(url, origin).pathname;
        const method = (init.method ?? "GET").toUpperCase();
        const seenUser = init.credentials === "include" ? activeCookieUser : null;
        wireLog.push({ method, path, credentials: init.credentials, cookieUser: seenUser?.id ?? null });
        if (path.endsWith("/auth/get-session")) {
          if (holdReconcile) {
            holdReconcile.started.resolve();
            return holdReconcile.response.promise;
          }
          return sessionResponse(seenUser);
        }
        if (path === "/http-proxy") {
          return Response.json({ status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ ok: true }) });
        }
        return Response.json({ ok: true, userId: seenUser?.id ?? null });
      }) as typeof fetch;

      disposeTransport = installBrowserFetchTransports();
      setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));
      const peerSyncChannel = new FakeBroadcastChannel("gloomberb.web.auth-sync.v1");

      try {
        // Verify tab as user B at epoch 4 (verifiedCrossTabEpoch === state.epoch === 4).
        storage.setItem("gloomberb.web.auth-transition.v1", JSON.stringify({ epoch: 4, active: {} }));
        await apiClient.getSession();
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userB.id);
        expect(apiClient.isCookieHandshakeBlocked()).toBe(false);

        // A delayed epoch-less signed-out from a pre-upgrade tab arrives while cookie B is still active.
        // Hold reconciliation to verify the tab does NOT trust it as proof that the cookie is gone.
        holdReconcile = {
          started: Promise.withResolvers<void>(),
          response: Promise.withResolvers<Response>(),
        };
        wireLog.length = 0;
        xhrOpens = 0;

        peerSyncChannel.postMessage({ id: "pre-upgrade-logout-bc", type: "signed-out", outcome: "log-out" });
        await withDeadline(holdReconcile.started.promise, 2_000, "Epoch-less signed-out did not trigger reconciliation");

        // While reconciliation is held: identity stays pending and ALL credentialed HTTP/proxy/XHR/WS/sign-out traffic stays fenced.
        expect(apiClient.isCookieHandshakeBlocked()).toBe(true);
        expect(apiClient.isDisplayScopePending()).toBe(true);
        expect(apiClient.isCookieIdentityUnresolved()).toBe(true);
        expect(apiClient.getConfirmedDisplayUser()).toBeNull();

        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=NVDA`);
        expect(wireLog.at(-1)).toEqual({
          method: "GET",
          path: "/api/market/quote",
          credentials: "omit",
          cookieUser: null,
        });

        await httpFetch("https://api.fda.gov/drug/event.json?from=epochless");
        expect(wireLog.at(-1)).toEqual({
          method: "POST",
          path: "/http-proxy",
          credentials: "omit",
          cookieUser: null,
        });

        await expect(
          apiClient.uploadChatAttachment("general", {
            data: new Uint8Array([1, 2, 3]),
            type: "image/png",
            name: "test.png",
          }),
        ).rejects.toBeInstanceOf(ApiRequestError);
        expect(xhrOpens).toBe(0);

        const sockets = installTestWebSocket(0);
        const unsubQuotes = apiClient.subscribeQuotes([{ symbol: "NVDA", exchange: "NASDAQ" }], () => {});
        try {
          expect(sockets).toHaveLength(0);
        } finally {
          unsubQuotes();
        }

        await expect(apiClient.signOut()).rejects.toThrow(/cannot sign out|verified/i);
        await expect(
          browserCredentialedFetch(`${origin}/api/auth/sign-out`, { method: "POST" }),
        ).rejects.toThrow(/cannot sign out|verified/i);
        expect(wireLog.filter((entry) => entry.path.endsWith("/auth/sign-out"))).toEqual([]);

        // Reconciliation resolves with cookie B still active: verified B recovers cleanly.
        const recoveredB = Promise.withResolvers<void>();
        const stopBWatch = apiClient.subscribeCurrentUser(() => {
          if (apiClient.getConfirmedDisplayUser()?.id === userB.id) recoveredB.resolve();
        });
        try {
          const pending = holdReconcile;
          holdReconcile = null;
          pending.response.resolve(sessionResponse(userB));
          await withDeadline(recoveredB.promise, 2_000, "Tab did not recover verified B after epoch-less signed-out");
        } finally {
          stopBWatch();
        }
        expect(apiClient.isCookieHandshakeBlocked()).toBe(false);
        expect(apiClient.getSessionOutcome()).toBe("signed-in");
        await browserCredentialedFetch(`${origin}/api/market/quote?symbol=AAPL`);
        expect(wireLog.at(-1)).toEqual({
          method: "GET",
          path: "/api/market/quote",
          credentials: "include",
          cookieUser: userB.id,
        });

        // Also verify storage-event fallback for epoch-less signed-out when cookie really IS gone: stays fenced until confirmed null.
        activeCookieUser = null;
        holdReconcile = {
          started: Promise.withResolvers<void>(),
          response: Promise.withResolvers<Response>(),
        };
        const legacyStorageEvent = { id: "pre-upgrade-logout-storage", type: "signed-out", outcome: "log-out" };
        for (const listener of storageListeners) {
          listener({ key: "gloomberb.web.auth-sync.v1", newValue: JSON.stringify(legacyStorageEvent) } as StorageEvent);
        }
        await withDeadline(holdReconcile.started.promise, 2_000, "Storage-event epoch-less signed-out did not trigger reconciliation");
        expect(apiClient.isCookieHandshakeBlocked()).toBe(true);

        const settledGuest = Promise.withResolvers<void>();
        const stopGuestWatch = apiClient.subscribeCurrentUser(() => {
          if (!apiClient.isCookieHandshakeBlocked() && apiClient.getCurrentUser() === null) settledGuest.resolve();
        });
        try {
          const pending = holdReconcile;
          holdReconcile = null;
          pending.response.resolve(sessionResponse(null));
          await withDeadline(settledGuest.promise, 2_000, "Tab did not settle to guest after confirmed null reconciliation");
        } finally {
          stopGuestWatch();
        }
        expect(apiClient.getCurrentUser()).toBeNull();
        expect(apiClient.isCookieHandshakeBlocked()).toBe(false);
      } finally {
        peerSyncChannel.close();
      }
    });
  } finally {
    disposeTransport?.();
    setCloudApiUploadTransport(null);
    setHttpFetchTransport(null);
    FakeBroadcastChannel.peers.clear();
    if (previousBroadcastChannel) Object.defineProperty(globalThis, "BroadcastChannel", previousBroadcastChannel);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
    if (previousXhr === undefined) Reflect.deleteProperty(globalThis, "XMLHttpRequest");
    else (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = previousXhr;
  }
});

// A separate module instance gives each sender its own tab ID and lease count.
// The observing tab owns the API client and receives storage events explicitly.
async function senderTab(name: string): Promise<typeof import("./cloud-transport")> {
  return import(`./cloud-transport.ts?${name}`);
}

test.each(["overlap", "pagehide"])("peer waits for the last cookie-changing response across %s", async (scenario) => {
  await withBrowserSession(async (storage) => {
    const first = await senderTab("first");
    const second = await senderTab("second");
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const previousChannel = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
    const sender = new EventTarget();
    const observer = new EventTarget();
    Object.defineProperty(globalThis, "BroadcastChannel", { value: undefined, configurable: true });
    Object.defineProperty(globalThis, "window", { value: sender, configurable: true });
    const disposeSender = first.installBrowserFetchTransports();
    Object.defineProperty(globalThis, "window", { value: observer, configurable: true });
    const dispose = installBrowserFetchTransports();
    setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));
    const notify = (key: string | null) => observer.dispatchEvent(Object.assign(new Event("storage"), { key }));
    const firstHeaders = Promise.withResolvers<Response>();
    const secondHeaders = Promise.withResolvers<Response>();
    const userB = { ...proUser, id: "other-account" };
    let cookieUser = proUser;
    const reads: string[] = [];
    const sent: (string | null)[] = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      if (url === sessionUrl) {
        reads.push(cookieUser.id);
        return sessionResponse(cookieUser);
      }
      if (url.endsWith("/sign-in/email")) return firstHeaders.promise;
      if (url.endsWith("/sign-up/email")) return secondHeaders.promise;
      sent.push(init.credentials === "include" ? cookieUser.id : null);
      return Response.json({});
    }) as typeof fetch;
    try {
      await apiClient.getSession();
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);
      // Interleave the second acquisition between the first tab's read and write.
      const write = storage.setItem;
      let firstKey = "";
      let secondRequest: Promise<Response> | undefined;
      storage.setItem = (key, value) => {
        if (!firstKey && key.startsWith(transitionPrefix)) {
          firstKey = key;
          if (scenario === "overlap") {
            secondRequest = second.browserCredentialedFetch(`${origin}/api/auth/sign-up/email`, { method: "POST" });
          }
        }
        write(key, value);
      };
      const firstRequest = first.browserCredentialedFetch(`${origin}/api/auth/sign-in/email`, { method: "POST" });
      storage.setItem = write;
      notify(firstKey);
      let lastKey = firstKey;
      if (scenario === "overlap") {
        const active = tabLeases(storage).filter((lease) => lease.expiresAt > Date.now());
        expect(active).toHaveLength(2);
        lastKey = transitionPrefix + active.find((lease) => transitionPrefix + lease.id !== firstKey)!.id;
        const secondRecord = storage.getItem(lastKey);
        await expect(firstRequest).rejects.toMatchObject({ status: 409, code: "cookie_fence" });
        expect(storage.getItem(lastKey)).toBe(secondRecord);
        expect(JSON.parse(storage.getItem(firstKey)!).expiresAt).toBe(0);
      } else {
        sender.dispatchEvent(new Event("pagehide"));
      }
      notify(firstKey);
      expect(JSON.parse(storage.getItem(lastKey)!).expiresAt).toBeGreaterThan(Date.now());
      expect(apiClient.isCookieHandshakeBlocked()).toBe(true);
      await browserCredentialedFetch(`${origin}/api/market/quote`);
      expect(reads).toEqual([proUser.id]);

      // The browser installs Set-Cookie before resolving fetch to the sender.
      cookieUser = userB;
      await expect(browserCredentialedFetch(sessionUrl)).rejects.toMatchObject({ status: 409, code: "cookie_fence" });
      await browserCredentialedFetch(`${origin}/api/market/quote`);
      expect(sent).toEqual([null, null]);
      expect(reads).toEqual([proUser.id]);
      (scenario === "overlap" ? secondHeaders : firstHeaders).resolve(Response.json({}));
      await (secondRequest ?? firstRequest);
      expect(JSON.parse(storage.getItem(lastKey)!).expiresAt).toBe(0);
      expect(apiClient.isCookieHandshakeBlocked()).toBe(true);
      notify(lastKey);
      await apiClient.getSession();
      expect(reads).toEqual([proUser.id, userB.id]);
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userB.id);
      await browserCredentialedFetch(`${origin}/api/market/quote`);
      expect(sent.at(-1)).toBe(userB.id);

      storage.clear();
      notify(null);
      expect(apiClient.isCookieHandshakeBlocked()).toBe(true);
      await apiClient.getSession();
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userB.id);
    } finally {
      firstHeaders.resolve(Response.json({}));
      secondHeaders.resolve(Response.json({}));
      dispose();
      Object.defineProperty(globalThis, "window", { value: sender, configurable: true });
      disposeSender();
      setCloudApiUploadTransport(null);
      setHttpFetchTransport(null);
      if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
      else Reflect.deleteProperty(globalThis, "window");
      if (previousChannel) Object.defineProperty(globalThis, "BroadcastChannel", previousChannel);
      else Reflect.deleteProperty(globalThis, "BroadcastChannel");
    }
  });
});

test.each(["write", "read-back", "access"])("a failed lease %s blocks cookie changes before dispatch and allows retry", async (failure) => {
  await withBrowserSession(async (storage) => {
    const previousXhr = Object.getOwnPropertyDescriptor(globalThis, "XMLHttpRequest");
    const dispose = installBrowserFetchTransports();
    setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));
    const dispatches: string[] = [];
    globalThis.fetch = (async (url: string) => {
      dispatches.push(url);
      return Response.json({ user: proUser });
    }) as typeof fetch;
    Object.defineProperty(document, "cookie", {
      get: () => "",
      set: () => { dispatches.push("cookie"); },
    });
    Object.defineProperty(globalThis, "XMLHttpRequest", {
      configurable: true,
      value: class { constructor() { dispatches.push("xhr"); } },
    });
    const write = storage.setItem;
    const denied = () => { throw new DOMException("Denied", "SecurityError"); };
    try {
      apiClient.setSessionToken("adopted");
      apiClient.restoreCachedUser(proUser);
      storage.setItem = (key, value) => {
        if (!key.startsWith(transitionPrefix)) return write(key, value);
        if (failure === "write") denied();
        // A silent no-op must also fail the immediate read-back.
      };
      if (failure === "access") Object.defineProperty(globalThis, "localStorage", { get: denied, configurable: true });
      const blocked = { status: 409, code: "cookie_fence" };
      await expect(browserCredentialedFetch(`${origin}/api/auth/sign-in/email`, { method: "POST" })).rejects.toMatchObject(blocked);
      await expect(browserCredentialedFetch(sessionUrl, {
        headers: { Cookie: "gloomberb.session_token=adopted" },
      })).rejects.toMatchObject(blocked);
      await expect(apiClient.uploadChatAttachment("general", {
        data: new Uint8Array([1]), type: "image/png", name: "test.png",
      })).rejects.toMatchObject(blocked);
      await expect(apiClient.getSession()).rejects.toMatchObject(blocked);
      await expect(apiClient.signIn("alice@example.invalid", "password")).rejects.toMatchObject(blocked);
      expect(apiClient.isChangingSession()).toBe(false);
      expect(dispatches).toEqual([]);
      Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
      storage.setItem = write;
      await apiClient.signIn("alice@example.invalid", "password");
      expect(dispatches).toHaveLength(1);
      expect(tabLeases(storage)).toMatchObject([{ expiresAt: 0 }]);
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);
    } finally {
      dispose();
      setCloudApiUploadTransport(null);
      setHttpFetchTransport(null);
      if (previousXhr) Object.defineProperty(globalThis, "XMLHttpRequest", previousXhr);
      else Reflect.deleteProperty(globalThis, "XMLHttpRequest");
    }
  });
});

test("a lost nested lease stops dispatch and a failed release never signals settlement", async () => {
  await withBrowserSession(async (storage) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
    Object.defineProperty(globalThis, "BroadcastChannel", { value: FakeBroadcastChannel, configurable: true });
    const events: string[] = [];
    const transition = new FakeBroadcastChannel("gloomberb.web.auth-transition.v1");
    const sync = new FakeBroadcastChannel("gloomberb.web.auth-sync.v1");
    transition.onmessage = sync.onmessage = (event) => events.push(event.data.type);
    const dispose = installBrowserFetchTransports();
    const headers = Promise.withResolvers<Response>();
    let requests = 0;
    globalThis.fetch = (async () => {
      requests += 1;
      return requests === 1 ? headers.promise : Response.json(null);
    }) as typeof fetch;
    try {
      const signIn = () => browserCredentialedFetch(`${origin}/api/auth/sign-in/email`, { method: "POST" });
      const pending = signIn();
      const key = transitionPrefix + tabLeases(storage)[0]!.id;
      const lease = storage.getItem(key)!;
      storage.removeItem(key);
      await expect(signIn()).rejects.toMatchObject({ status: 409, code: "cookie_fence" });
      expect(requests).toBe(1);

      storage.setItem(key, lease);
      const write = storage.setItem;
      storage.setItem = (name, value) => {
        if (name !== key) write(name, value);
      };
      headers.resolve(Response.json({}));
      await pending;
      expect(storage.getItem(key)).toBe(lease);
      expect(events).toEqual(["session-changing"]);
      expect(apiClient.isCookieHandshakeBlocked()).toBe(true);
      storage.setItem = write;
      await apiClient.getSession();
      await signIn();
      expect(tabLeases(storage)).toMatchObject([{ expiresAt: 0 }]);
      expect(events).toEqual(["session-changing", "session-changing", "session-settled"]);
    } finally {
      headers.resolve(Response.json({}));
      dispose();
      transition.close();
      sync.close();
      setCloudApiUploadTransport(null);
      setHttpFetchTransport(null);
      if (previous) Object.defineProperty(globalThis, "BroadcastChannel", previous);
      else Reflect.deleteProperty(globalThis, "BroadcastChannel");
    }
  });
});

async function withConfirmedBrowserSession(
  run: (
    storage: Storage,
    events: Array<{ type: string; outcome?: string; userId?: string }>,
    locks: TestLockManager,
  ) => Promise<void>,
): Promise<void> {
  await withBrowserSession(async (storage, locks) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
    Object.defineProperty(globalThis, "BroadcastChannel", { value: FakeBroadcastChannel, configurable: true });
    const peer = new FakeBroadcastChannel("gloomberb.web.auth-sync.v1");
    const events: Array<{ type: string; outcome?: string; userId?: string }> = [];
    peer.onmessage = (event) => events.push(event.data);
    const dispose = installBrowserFetchTransports();
    setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));
    try {
      globalThis.fetch = (async () => sessionResponse(proUser)) as typeof fetch;
      await apiClient.getSession();
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);
      events.length = 0;
      await run(storage, events, locks);
    } finally {
      dispose();
      peer.close();
      setCloudApiUploadTransport(null);
      setHttpFetchTransport(null);
      if (previous) Object.defineProperty(globalThis, "BroadcastChannel", previous);
      else Reflect.deleteProperty(globalThis, "BroadcastChannel");
    }
  });
}

for (const peerState of ["active", "settled"] as const) {
  test.each(["signOut", "deleteAccount", "changePassword"] as const)(
    `%s never uses a replacement cookie installed before dispatch by a peer whose lease is ${peerState}`,
    async (operation) => {
      await withConfirmedBrowserSession(async (storage, events, locks) => {
        const userB = { ...proUser, id: "account-b" };
        let cookieUser = proUser;
        const mutations: string[] = [];
        const peerKey = transitionPrefix + "peer";
        const finish = () => storage.setItem(peerKey, JSON.stringify({ seq: 2, expiresAt: 0 }));
        locks.beforeGrant = () => {
          locks.beforeGrant = undefined;
          // A has checked storage. A peer previously in flight installs B
          // before the lock callback, with storage notifications still queued.
          storage.setItem(peerKey, JSON.stringify({ seq: 1, expiresAt: Date.now() + 30_000 }));
          cookieUser = userB;
          if (peerState === "settled") finish();
        };
        globalThis.fetch = (async (url: string, init: RequestInit) => {
          if (url === sessionUrl) return sessionResponse(cookieUser);
          mutations.push(`${init.method} ${url} as ${cookieUser.id}`);
          return Response.json({});
        }) as typeof fetch;
        const mutation = operation === "changePassword"
          ? apiClient.changePassword("current", "new")
          : apiClient[operation]();
        await expect(mutation).rejects.toMatchObject({ status: 409, code: "cookie_fence" });
        expect(cookieUser.id).toBe(userB.id);
        expect(mutations).toEqual([]);
        expect(events.some((event) => event.type === "signed-out")).toBe(false);
        finish();
        await apiClient.getSession();
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userB.id);
      });
    },
  );
}

test("a peer cannot replace the cookie while the browser is selecting it for a sensitive request", async () => {
  await withConfirmedBrowserSession(async (storage) => {
    const peer = await senderTab("replacement");
    const start = Promise.withResolvers<void>();
    const takeCookie = Promise.withResolvers<void>();
    let cookie = "a";
    const executed: string[] = [];
    globalThis.fetch = (async (url: string) => {
      if (url.endsWith("/auth/sign-out")) {
        start.resolve();
        await takeCookie.promise;
        executed.push(cookie);
      } else {
        cookie = "b";
      }
      return Response.json({});
    }) as typeof fetch;
    const signOut = apiClient.signOut();
    try {
      await withDeadline(start.promise, 500, "Sign-out did not reach fetch");
      const replace = (path: string) => peer.browserCredentialedFetch(`${origin}/api/auth/${path}`, { method: "POST" });
      for (const path of ["sign-in/email", "sign-up/email", "one-tap/callback"]) {
        await expect(replace(path)).rejects.toMatchObject({ status: 409, code: "cookie_fence" });
      }
      // Even if the peer misses the lease, the browser still owns the lock.
      storage.clear();
      await expect(replace("sign-in/email")).rejects.toMatchObject({ status: 409, code: "cookie_fence" });
    } finally {
      takeCookie.resolve();
      await signOut;
    }
    expect(executed).toEqual(["a"]);
  });
});

test.each(["transport", "getSession", "upload"] as const)(
  "a peer epoch change before %s prevents adopted cookie planting and dispatch",
  async (kind) => {
    await withConfirmedBrowserSession(async (storage, _events, locks) => {
      const dispatches: string[] = [];
      const previous = Object.getOwnPropertyDescriptor(globalThis, "XMLHttpRequest");
      Object.defineProperty(globalThis, "XMLHttpRequest", {
        value: class { constructor() { dispatches.push("xhr"); } }, configurable: true,
      });
      Object.defineProperty(document, "cookie", {
        get: () => "",
        set: () => { dispatches.push("cookie"); },
      });
      globalThis.fetch = (async () => { dispatches.push("fetch"); return Response.json({}); }) as typeof fetch;
      apiClient.setSessionToken("device-a");
      apiClient.restoreCachedUser(proUser);
      locks.beforeGrant = () => {
        locks.beforeGrant = undefined;
        storage.setItem(transitionPrefix + "peer", JSON.stringify({ seq: 2, expiresAt: 0 }));
      };
      try {
        if (kind === "transport") {
          await expect(browserCredentialedFetch(sessionUrl, {
            headers: { Cookie: "gloomberb.session_token=device-a" },
          })).rejects.toMatchObject({ status: 409, code: "cookie_fence" });
        } else if (kind === "getSession") {
          await expect(apiClient.getSession()).resolves.toMatchObject({ id: proUser.id });
          expect(apiClient.isCookieHandshakeBlocked()).toBe(true);
        } else {
          await expect(apiClient.uploadChatAttachment("general", {
            data: new Uint8Array([1]), type: "image/png", name: "test.png",
          })).rejects.toMatchObject({ status: 409, code: "cookie_fence" });
        }
        expect(dispatches).toEqual([]);
      } finally {
        if (previous) Object.defineProperty(globalThis, "XMLHttpRequest", previous);
        else Reflect.deleteProperty(globalThis, "XMLHttpRequest");
      }
    });
  },
);

test("a writer waits out an in-flight shared request while blocking new shared requests and competing writers", async () => {
  await withConfirmedBrowserSession(async () => {
    const peer = await senderTab("competing-writer");
    const batchStarted = Promise.withResolvers<void>();
    const batchHeaders = Promise.withResolvers<Response>();
    const signOutStarted = Promise.withResolvers<void>();
    const events: string[] = [];
    const profileCredentials: Array<RequestCredentials | undefined> = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.endsWith("/market/quotes/batch")) {
        events.push("batch:start");
        batchStarted.resolve();
        const response = await batchHeaders.promise;
        events.push("batch:headers");
        return response;
      }
      if (url.endsWith("/account/profile")) {
        profileCredentials.push(init?.credentials);
        return Response.json({});
      }
      if (url.endsWith("/auth/sign-out")) {
        events.push("sign-out:start");
        signOutStarted.resolve();
        return Response.json({});
      }
      events.push(`other:${url}`);
      return Response.json({});
    }) as typeof fetch;

    const batch = browserCredentialedFetch(`${origin}/api/market/quotes/batch`, { method: "POST" });
    let signOut: Promise<void> | null = null;
    try {
      await withDeadline(batchStarted.promise, 500, "Batch POST did not start");
      signOut = apiClient.signOut();
      await Promise.resolve();
      await Promise.resolve();
      // Sign-out is queued behind the in-flight batch: new non-auth requests
      // omit credentials and competing writers are rejected immediately.
      await browserCredentialedFetch(`${origin}/api/account/profile`, { method: "GET" });
      expect(profileCredentials).toEqual(["omit"]);
      await expect(
        peer.browserCredentialedFetch(`${origin}/api/auth/sign-in/email`, { method: "POST" }),
      ).rejects.toMatchObject({ status: 409, code: "cookie_fence" });
      expect(events).toEqual(["batch:start"]);

      batchHeaders.resolve(Response.json({ items: [] }));
      await batch;
      await withDeadline(signOutStarted.promise, 500, "Sign-out did not dispatch after batch finished");
      await signOut;
      expect(events).toEqual(["batch:start", "batch:headers", "sign-out:start"]);
    } finally {
      batchHeaders.resolve(Response.json({ items: [] }));
      await batch.catch(() => {});
      await signOut?.catch(() => {});
    }
  });
});

test.each(["ambient", "adopted"])("a failed %s sign-out cannot be retried under a pending replacement login", async (target) => {
  await withConfirmedBrowserSession(async (_storage, events) => {
    const userB = { ...proUser, id: "account-b" };
    const reading = Promise.withResolvers<void>();
    const body = Promise.withResolvers<string>();
    const revoked: string[] = [];
    let originalRequest: RequestInit | undefined;
    setCloudApiFetchTransport((url, init) => {
      if (url.endsWith("/auth/sign-out")) originalRequest ??= init;
      return browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init);
    });
    let cookieUser = proUser;
    if (target === "adopted") {
      apiClient.setSessionToken("device-a");
      apiClient.restoreCachedUser(proUser);
      document.cookie = "gloomberb.session_token=device-a";
    }
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      expect(init.credentials).toBe("include");
      if (url.endsWith("/auth/sign-out")) {
        revoked.push(cookieUser.id);
        if (revoked.length === 1) return Response.json({ message: "Lost sign-out" }, { status: 503 });
        return Response.json({ success: true });
      }
      // Set-Cookie has replaced A before the browser finishes reading B's body.
      cookieUser = userB;
      const response = Response.json({ user: userB });
      response.text = () => { reading.resolve(); return body.promise; };
      return response;
    }) as typeof fetch;
    await expect(apiClient.signOut()).rejects.toThrow("Lost sign-out");
    expect(apiClient.canSendAmbientCookieSignOut()).toBe(target === "ambient");
    expect(apiClient.getPendingCookieSignOutToken()).toBe(target === "ambient" ? null : "device-a");
    const login = target === "ambient"
      ? apiClient.signIn("bob@example.invalid", "password")
      : apiClient.signUp("bob@example.invalid", "bob", "Bob", "password");
    await withDeadline(reading.promise, 500, "Replacement login did not start");
    const blocked = { status: 409, code: "cookie_fence" };
    const replay = () => browserCredentialedFetch(`${origin}/api/auth/sign-out`, originalRequest);
    try {
      expect(apiClient.canSendAmbientCookieSignOut()).toBe(false);
      await expect(withDeadline(apiClient.signOut(), 500, "Retry queued behind the login")).rejects.toMatchObject(blocked);
      await expect(replay()).rejects.toMatchObject(blocked);
    } finally {
      body.resolve(JSON.stringify({ user: userB }));
      await login;
    }
    await expect(replay()).rejects.toMatchObject(blocked);
    expect(revoked).toEqual([proUser.id]);
    expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userB.id);
    expect(apiClient.getSessionOutcome()).toBe("signed-in");
    expect(events.some((event) => event.type === "signed-out")).toBe(false);
  });
});

test.each(["sign-in", "installation"])("a held deletion body cannot clear a replacement %s or tell peers to sign out", async (replacement) => {
  await withConfirmedBrowserSession(async (storage, events) => {
    const userB = { ...proUser, id: "account-b" };
    const reading = Promise.withResolvers<void>();
    const body = Promise.withResolvers<string>();
    const calls: string[] = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path === "/api/account") {
        expect(init.credentials).toBe("include");
        expect(init.method).toBe("DELETE");
        const response = Response.json({ deleted: true });
        response.text = () => { reading.resolve(); return body.promise; };
        return response;
      }
      if (path === "/api/auth/sign-in/email") {
        expect(init.credentials).toBe("include");
        return Response.json({ user: userB });
      }
      expect(init.credentials).toBe("omit");
      return Response.json({});
    }) as typeof fetch;
    const deleting = apiClient.deleteAccount();
    await withDeadline(reading.promise, 500, "Deletion did not reach the response body");
    try {
      expect(apiClient.isChangingSession()).toBe(true);
      expect(tabLeases(storage)[0]!.expiresAt).toBeGreaterThan(Date.now());
      await expect(browserCredentialedFetch(`${origin}/api/account`, { method: "DELETE" }))
        .rejects.toMatchObject({ code: "cookie_fence" });
      await browserCredentialedFetch(`${origin}/api/market/quote`);
      if (replacement === "sign-in") {
        const signingIn = apiClient.signIn("bob@example.invalid", "password");
        expect(calls).toEqual(["/api/account", "/api/market/quote"]);
        body.resolve('{"deleted":true}');
        await deleting;
        await signingIn;
        expect(calls.at(-1)).toBe("/api/auth/sign-in/email");
        expect(events).toMatchObject([{ type: "signed-in", userId: userB.id }]);
      } else {
        apiClient.setSessionToken("new-device-token");
        apiClient.restoreCachedUser(userB);
        body.resolve('{"deleted":true}');
        await expect(deleting).rejects.toThrow("Another sign-in");
        expect(apiClient.getSessionToken()).toBe("new-device-token");
      }
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userB.id);
      expect(apiClient.getSessionOutcome()).toBe("signed-in");
      expect(events.some((event) => event.type === "signed-out")).toBe(false);
      expect(tabLeases(storage)[0]!.expiresAt).toBe(0);
    } finally {
      body.resolve('{"deleted":true}');
    }
  });
});

test.each(["deleted", "refused", "lost body"])("browser deletion with an adopted token handles a %s response", async (result) => {
  await withConfirmedBrowserSession(async (storage, events) => {
    let cookie = "";
    const writes: string[] = [];
    Object.defineProperty(document, "cookie", {
      get: () => cookie,
      set: (value: string) => { writes.push(value); cookie = value.split(";")[0]!; },
    });
    apiClient.setSessionToken("adopted-a");
    apiClient.restoreCachedUser(proUser);
    const userB = { ...proUser, id: "account-b" };
    const calls: string[] = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push(new URL(url).pathname);
      expect(apiClient.isChangingSession()).toBe(true);
      expect(init.credentials).toBe("include");
      if (url === sessionUrl) {
        expect(apiClient.getSessionToken()).toBeNull();
        expect(cookie).toBe("");
        return sessionResponse(userB);
      }
      expect(init.method).toBe("DELETE");
      expect(init.body).toBe(JSON.stringify({ password: "secret" }));
      expect(cookie).toBe("gloomberb.session_token=adopted-a");
      if (result === "refused") return Response.json({ message: "Wrong password" }, { status: 403 });
      cookie = "";
      const response = Response.json({ deleted: true });
      if (result === "lost body") response.text = async () => { throw new Error("Truncated deletion response"); };
      return response;
    }) as typeof fetch;
    await expect(browserCredentialedFetch(`${origin}/api/account`, { method: "DELETE" }))
      .rejects.toMatchObject({ code: "cookie_fence" });
    expect(calls).toEqual([]);
    const deleting = apiClient.deleteAccount("secret");
    if (result === "deleted") {
      await deleting;
      expect(apiClient.getCurrentUser()).toBeNull();
      expect(apiClient.getSessionToken()).toBeNull();
      expect(apiClient.getSessionOutcome()).toBe("account-deleted");
      expect(events).toMatchObject([{ type: "signed-out", outcome: "account-deleted" }]);
    } else {
      await expect(deleting).rejects.toThrow(result === "refused" ? "Wrong password" : "Truncated deletion response");
      expect(apiClient.getSessionOutcome()).toBe("signed-in");
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(result === "refused" ? proUser.id : userB.id);
      expect(apiClient.getSessionToken()).toBe(result === "refused" ? "adopted-a" : null);
      expect(events.some((event) => event.type === "signed-out")).toBe(false);
    }
    expect(writes).toHaveLength(1);
    expect(calls).toEqual(result === "lost body" ? ["/api/account", "/api/auth/get-session"] : ["/api/account"]);
    expect(tabLeases(storage)[0]!.expiresAt).toBe(0);
    expect(apiClient.isCookieHandshakeBlocked()).toBe(false);
  });
});

test("sign-in never authorizes a concurrent account deletion", async () => {
  await withConfirmedBrowserSession(async () => {
    const headers = Promise.withResolvers<Response>();
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      calls.push(url);
      return headers.promise;
    }) as typeof fetch;
    const signingIn = apiClient.signIn("bob@example.invalid", "password");
    try {
      await expect(apiClient.deleteAccount()).rejects.toMatchObject({ code: "cookie_fence" });
      await expect(apiClient.requestJson("/account", { method: "DELETE" })).rejects.toMatchObject({ code: "cookie_fence" });
      expect(calls).toEqual([`${origin}/api/auth/sign-in/email`]);
    } finally {
      headers.resolve(Response.json({ user: proUser }));
      await signingIn;
    }
  });
});

test.each(["stale", "missing"])("a %s adopted credential cannot fall back to ambient account deletion", async (header) => {
  await withConfirmedBrowserSession(async (_storage, events) => {
    apiClient.setSessionToken("token-a");
    apiClient.restoreCachedUser(proUser);
    let writes = 0;
    Object.defineProperty(document, "cookie", { get: () => "", set: () => { writes++; } });
    setCloudApiFetchTransport((url, init) => {
      const headers = new Headers(init?.headers);
      if (init?.method === "DELETE") {
        if (header === "stale") headers.set("Cookie", "gloomberb.session_token=old-token");
        else headers.delete("Cookie");
      }
      return browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, { ...init, headers });
    });
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      calls.push(url);
      return sessionResponse({ ...proUser, id: "ambient-b" });
    }) as typeof fetch;
    await expect(apiClient.deleteAccount()).rejects.toMatchObject({ code: "cookie_fence", status: 409 });
    expect(writes).toBe(0);
    expect(calls).toEqual([sessionUrl]);
    expect(apiClient.getConfirmedDisplayUser()?.id).toBe("ambient-b");
    expect(events.some((event) => event.type === "signed-out")).toBe(false);
  });
});

function workerApiFetch(url: string, init?: RequestInit): Promise<Response> {
  const { pathname, search } = new URL(url);
  return browserCredentialedFetch(origin + BOUND_WEB_API_PATH + pathname + search, init);
}

function createWorkerBrowserHarness(initialCookieToken: string | null, revokedStatus = 200) {
  const upstreamRequests: Request[] = [];
  const userA = { ...proUser, id: "account-a", username: "alice" };
  const userB = { ...proUser, id: "account-b", username: "bob" };
  let browserHttpOnlyCookie = initialCookieToken;
  const upstreamCalls: Array<{
    method: string;
    path: string;
    search: string;
    cookieUser: string | null;
    expectedHeader: string | null;
  }> = [];
  let heldGetSession: ((request: Request) => Promise<string | undefined>) | null = null;
  const env: WorkerEnv = {
    ASSETS: {
      async fetch() {
        return new Response("<!doctype html><html><head></head></html>", { headers: { "content-type": "text/html" } });
      },
    },
  };
  const userForCookie = (cookieHeader: string | null) => {
    if (!cookieHeader) return null;
    if (cookieHeader.includes("httponly-token-b")) return userB;
    if (cookieHeader.includes("httponly-token-a")) return userA;
    if (cookieHeader.includes("httponly-email-c")) return { ...proUser, id: "account-c", username: "carol" };
    return null;
  };
  const applySetCookies = (response: Response) => {
    for (const raw of response.headers.getSetCookie()) {
      const first = raw.split(";")[0]?.trim() ?? "";
      const eq = first.indexOf("=");
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const value = first.slice(eq + 1).trim();
      if (!(SESSION_COOKIE_NAMES as readonly string[]).includes(name)) continue;
      browserHttpOnlyCookie = value || null;
    }
  };
  const upstreamFetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    upstreamRequests.push(request);
    const sessionUpdate = url.pathname === "/auth/get-session" ? await heldGetSession?.(request) : undefined;
    const cookieUser = userForCookie(request.headers.get("cookie"));
    upstreamCalls.push({
      method: request.method,
      path: url.pathname,
      search: url.search,
      cookieUser: cookieUser?.id ?? null,
      expectedHeader: request.headers.get(EXPECTED_SESSION_BINDING_HEADER),
    });
    if (url.pathname === "/auth/get-session") {
      if (request.headers.get("cookie") === `${SESSION_COOKIE_NAMES[0]}=revoked`) {
        return Response.json(null, {
          status: revokedStatus,
          headers: { "set-cookie": `${SESSION_COOKIE_NAMES[0]}=; Path=/; Max-Age=0; HttpOnly; Secure` },
        });
      }
      return Response.json(cookieUser ? { user: cookieUser } : null, {
        headers: sessionUpdate ? { "set-cookie": sessionUpdate } : undefined,
      });
    }
    if (url.pathname === "/auth/callback/google") {
      const headers = new Headers({ location: `${origin}/` });
      headers.append("set-cookie", `${SESSION_COOKIE_NAMES[0]}=httponly-token-b; Path=/; HttpOnly; Secure; SameSite=Lax`);
      return new Response(null, { status: 302, headers });
    }
    if (["/auth/sign-in/email", "/auth/sign-up/email", "/auth/one-tap/callback"].includes(url.pathname)) {
      const headers = new Headers({ "content-type": "application/json" });
      const { email } = await request.json() as { email: string };
      if (email === "bob@example.invalid") {
        headers.append("set-cookie", `${SESSION_COOKIE_NAMES[0]}=httponly-token-b; Path=/; HttpOnly; Secure; SameSite=Lax`);
        return Response.json({ user: userB }, { headers });
      }
      headers.append("set-cookie", `${SESSION_COOKIE_NAMES[0]}=httponly-email-c; Path=/; HttpOnly; Secure; SameSite=Lax`);
      return new Response(JSON.stringify({ user: { ...proUser, id: "account-c", username: "carol" } }), { status: 200, headers });
    }
    if (url.pathname === "/account" && request.method === "DELETE") {
      const headers = new Headers({ "content-type": "application/json" });
      headers.append("set-cookie", `${SESSION_COOKIE_NAMES[0]}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
      return new Response(JSON.stringify({ deleted: true }), { status: 200, headers });
    }
    if (url.pathname === "/auth/sign-out") {
      const headers = new Headers({ "content-type": "application/json" });
      headers.append("set-cookie", `${SESSION_COOKIE_NAMES[0]}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
      return new Response(JSON.stringify({ success: true }), { status: 200, headers });
    }
    if (url.pathname === "/auth/change-password") {
      return Response.json({ user: cookieUser });
    }
    if (url.pathname === "/shares" && request.method === "POST") {
      return Response.json({ id: "0123456789abcdef0123456789abcdef", expiresAt: "2027-09-20T00:00:00Z" });
    }
    if (url.pathname.startsWith("/shares/")) {
      if (request.method === "DELETE") return new Response(null, { status: 204 });
      return Response.json({
        kind: "article", data: { title: "AAPL", text: "Research" },
        createdAt: "2026-09-20T00:00:00Z", expiresAt: "2027-09-20T00:00:00Z",
        ownedByViewer: cookieUser === userA,
      });
    }
    if (url.pathname === "/account/profile" && request.method === "PATCH") {
      return Response.json({ profile: cookieUser });
    }
    if (url.pathname === "/chat/state" && request.method === "GET") {
      return Response.json({
        channels: cookieUser
          ? [{
            id: `dm-${cookieUser.id}`,
            slug: `dm-${cookieUser.id}`,
            name: `Private DM for ${cookieUser.username}`,
            kind: "direct",
            description: null,
            created_at: "2026-12-31T00:00:00.000Z",
            unreadCount: 1,
            notificationsEnabled: true,
          }]
          : [{
            id: "general",
            slug: "general",
            name: "General",
            kind: "public",
            description: null,
            created_at: "2026-12-31T00:00:00.000Z",
            unreadCount: 0,
            notificationsEnabled: false,
          }],
        notifications: cookieUser
          ? [{
            id: `notif-${cookieUser.id}`,
            channelId: `dm-${cookieUser.id}`,
            messageId: `msg-${cookieUser.id}`,
            kind: "dm",
            createdAt: "2026-12-31T00:00:00.000Z",
            message: {
              id: `msg-${cookieUser.id}`,
              channelId: `dm-${cookieUser.id}`,
              user: { id: cookieUser.id, username: cookieUser.username, name: cookieUser.name },
              content: `secret-${cookieUser.id}`,
              createdAt: "2026-12-31T00:00:00.000Z",
              attachments: [],
            },
          }]
          : [],
      });
    }
    return Response.json({ ok: true });
  };
  const browserFetch = (async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("user-agent", "Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36");
    headers.set("sec-fetch-site", "same-origin");
    headers.set("sec-fetch-mode", "cors");
    if (init.credentials !== "omit" && browserHttpOnlyCookie) {
      headers.set("cookie", `${SESSION_COOKIE_NAMES[0]}=${browserHttpOnlyCookie}`);
    }
    const response = await handleRequest(new Request(url, { ...init, headers }), env, upstreamFetch);
    applySetCookies(response);
    // Real browsers strip Set-Cookie from Fetch responses after updating the cookie jar.
    const visibleHeaders = new Headers(response.headers);
    visibleHeaders.delete("set-cookie");
    const visible = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: visibleHeaders,
    });
    Object.defineProperty(visible, "url", { value: url });
    return visible;
  }) as typeof fetch;
  const runTopLevelGoogleCallback = async () => {
    const response = await handleRequest(new Request(`${origin}/api/auth/callback/google?code=oauth-b`, {
      headers: {
        "user-agent": "Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36",
        "sec-fetch-site": "same-site",
        referer: "https://gloom.sh/",
        ...(browserHttpOnlyCookie ? { cookie: `${SESSION_COOKIE_NAMES[0]}=${browserHttpOnlyCookie}` } : {}),
      },
    }), env, upstreamFetch);
    expect(response.status).toBe(302);
    applySetCookies(response);
    return response;
  };
  const installWorkerWebSocket = () => {
    const sockets = installTestWebSocket(0);
    const BaseSocket = globalThis.WebSocket;
    const handshakeStatuses: Array<{ url: string; status: number; cookieUser: string | null }> = [];
    const pendingHandshakes: Promise<void>[] = [];
    class WorkerGuardedWebSocket extends BaseSocket {
      constructor(rawUrl: string | URL) {
        super(rawUrl);
        const wsUrl = String(rawUrl);
        const parsed = new URL(wsUrl);
        const workerPath = parsed.pathname.startsWith("/api/") ? parsed.pathname : BOUND_WEB_API_PATH + parsed.pathname;
        const httpUrl = `${origin}${workerPath}${parsed.search}`;
        const cookieAtHandshake = browserHttpOnlyCookie;
        const handshake = handleRequest(new Request(httpUrl, {
          headers: {
            upgrade: "websocket",
            "sec-fetch-mode": "websocket",
            origin,
            "user-agent": "Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36",
            ...(cookieAtHandshake ? { cookie: `${SESSION_COOKIE_NAMES[0]}=${cookieAtHandshake}` } : {}),
          },
        }), env, upstreamFetch).then((response) => {
          handshakeStatuses.push({
            url: wsUrl,
            status: response.status,
            cookieUser: userForCookie(cookieAtHandshake ? `${SESSION_COOKIE_NAMES[0]}=${cookieAtHandshake}` : null)?.id ?? null,
          });
          if (response.status >= 400) {
            const ws = this as unknown as { onerror: ((event: unknown) => void) | null; closeWith: (event: { code: number; reason: string }) => void };
            ws.onerror?.({});
            ws.closeWith({ code: 1006, reason: `HTTP ${response.status}` });
          } else {
            (this as unknown as { open: () => void }).open();
          }
        });
        pendingHandshakes.push(handshake);
      }
    }
    globalThis.WebSocket = WorkerGuardedWebSocket as unknown as typeof WebSocket;
    return {
      sockets,
      handshakeStatuses,
      flushHandshakes: async () => {
        while (pendingHandshakes.length > 0) {
          const batch = pendingHandshakes.splice(0);
          await Promise.all(batch);
        }
      },
    };
  };
  return {
    userA,
    userB,
    upstreamCalls,
    upstreamRequests,
    browserFetch,
    runTopLevelGoogleCallback,
    installWorkerWebSocket,
    holdGetSession: (onRequest?: (request: Request) => void) => {
      const gate = Promise.withResolvers<string | undefined>();
      const hold = (request: Request) => {
        onRequest?.(request);
        return gate.promise;
      };
      heldGetSession = hold;
      return (setCookie?: string) => {
        if (heldGetSession === hold) heldGetSession = null;
        gate.resolve(setCookie);
      };
    },
    getCookie: () => browserHttpOnlyCookie,
  };
}

test.each(["deleteAccount", "changePassword", "signOut", "updateAccountProfile"] as const)(
  "a top-level provider OAuth handoff cannot let an already-open tab run %s on the replacement account",
  async (action) => {
    const harness = createWorkerBrowserHarness("httponly-token-a");
    await withBrowserSession(async () => {
      globalThis.fetch = harness.browserFetch;
      const wsHarness = action === "signOut" ? harness.installWorkerWebSocket() : null;
      const dispose = installBrowserFetchTransports();
      setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));
      let releaseGetSession: (() => void) | undefined;
      let unsubTeamNotif: (() => void) | undefined;
      try {
        await restoreBrowserCloudSession();
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(harness.userA.id);
        if (wsHarness) {
          unsubTeamNotif = apiClient.subscribeTeamNotifications(() => {});
          await wsHarness.flushHandshakes();
          expect(wsHarness.handshakeStatuses.at(-1)).toMatchObject({ status: 200, cookieUser: harness.userA.id });
        }
        harness.upstreamCalls.length = 0;

        // Top-level OAuth callback replaces the shared browser HttpOnly cookie with account B
        // outside Tab 1's leases, BroadcastChannel, and Web Locks.
        await harness.runTopLevelGoogleCallback();
        expect(harness.getCookie()).toBe("httponly-token-b");
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(harness.userA.id);
        harness.upstreamCalls.length = 0;
        if (action === "signOut") releaseGetSession = harness.holdGetSession();

        const run = action === "deleteAccount"
          ? () => apiClient.deleteAccount()
          : action === "changePassword"
            ? () => apiClient.changePassword("old-pw", "new-pw")
            : action === "signOut"
              ? () => apiClient.signOut()
              : () => apiClient.updateAccountProfile({ bio: "from-account-a" });
        await expect(run()).rejects.toMatchObject({ status: 409, code: "cookie_fence" });

        // The Cloudflare Worker rejected the mismatched binding before upstream api.gloom.sh saw any mutation.
        expect(harness.upstreamCalls.filter((call) => call.method !== "GET")).toEqual([]);
        expect(harness.getCookie()).toBe("httponly-token-b");

        if (action === "signOut") {
          // While reconciliation is in flight, retrying sign-out stays fenced and never hits upstream /auth/sign-out.
          expect(apiClient.isCookieHandshakeBlocked()).toBe(true);
          await expect(apiClient.signOut()).rejects.toMatchObject({ code: "cookie_fence" });
          expect(harness.upstreamCalls.filter((call) => call.path === "/auth/sign-out")).toEqual([]);
          releaseGetSession?.();
          releaseGetSession = undefined;
        }

        // Tab 1 automatically reconciles to account B after the Worker's cookie_fence rejection.
        const reconciled = Promise.withResolvers<void>();
        const stopWatch = apiClient.subscribeCurrentUser(() => {
          if (apiClient.getConfirmedDisplayUser()?.id === harness.userB.id) reconciled.resolve();
        });
        try {
          if (apiClient.getConfirmedDisplayUser()?.id !== harness.userB.id) {
            await withDeadline(reconciled.promise, 1_000, "Tab 1 did not reconcile to account B");
          }
        } finally {
          stopWatch();
        }
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(harness.userB.id);
        expect(apiClient.isCookieHandshakeBlocked()).toBe(false);
        expect(apiClient.getSessionOutcome()).toBe("signed-in");
        expect(harness.upstreamCalls.filter((call) => call.path === "/auth/sign-out")).toEqual([]);
        expect(harness.getCookie()).toBe("httponly-token-b");
        if (wsHarness) {
          await withDeadline(
            (async () => {
              while (wsHarness.sockets.length < 2) await Bun.sleep(10);
              await wsHarness.flushHandshakes();
            })(),
            1_000,
            "Realtime socket did not recover under account B after rejected sign-out",
          );
          expect(wsHarness.handshakeStatuses.at(-1)).toMatchObject({ status: 200, cookieUser: harness.userB.id });
        }
      } finally {
        releaseGetSession?.();
        unsubTeamNotif?.();
        dispose();
      }
    });
  },
);

test("two-tab provider handoff fences Tab 1 on leave, reclaims its lease on return without self-fencing, and broadcasts account B", async () => {
  FakeBroadcastChannel.peers.clear();
  const previousBroadcastChannel = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const previousSessionStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "BroadcastChannel", { value: FakeBroadcastChannel, configurable: true });
  const tab2SessionStorage = memoryStorage();
  Object.defineProperty(globalThis, "sessionStorage", { value: tab2SessionStorage, configurable: true });

  const harness = createWorkerBrowserHarness("httponly-token-a");
  try {
    await withBrowserSession(async (storage) => {
      const storageListeners: Array<(event: StorageEvent) => void> = [];
      Object.defineProperty(globalThis, "window", {
        value: {
          addEventListener: (name: string, fn: (event: StorageEvent) => void) => {
            if (name === "storage") storageListeners.push(fn);
          },
          removeEventListener: (name: string, fn: (event: StorageEvent) => void) => {
            if (name !== "storage") return;
            const index = storageListeners.indexOf(fn);
            if (index >= 0) storageListeners.splice(index, 1);
          },
        },
        configurable: true,
      });
      globalThis.fetch = harness.browserFetch;

      // 1. Tab 1 boots and confirms account A, recording account A's binding in shared localStorage.
      let disposeTab = installBrowserFetchTransports();
      setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));
      try {
        await restoreBrowserCloudSession();
        expect(apiClient.getConfirmedDisplayUser()?.id).toBe(harness.userA.id);
        const tab1SyncChannel = new FakeBroadcastChannel("gloomberb.web.auth-sync.v1");
        const tab1TransitionChannel = new FakeBroadcastChannel("gloomberb.web.auth-transition.v1");
        const receivedSync: unknown[] = [];
        const receivedTransitions: unknown[] = [];
        tab1SyncChannel.onmessage = (event) => receivedSync.push(event.data);
        tab1TransitionChannel.onmessage = (event) => receivedTransitions.push(event.data);
        try {
          // 2. Tab 2 initiates a Google sign-in handoff (as ProviderSignIn does before window.location.assign).
          disposeTab();
          disposeTab = installBrowserFetchTransports();
          setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));
          apiClient.noteExternalAuthNavigation();
          expect(tabLeases(storage).some((lease) => lease.expiresAt > Date.now())).toBe(true);
          expect(receivedTransitions).toContainEqual(expect.objectContaining({ type: "session-changing" }));

          // 3. Top-level OAuth callback replaces the browser HttpOnly cookie with account B.
          await harness.runTopLevelGoogleCallback();
          expect(harness.getCookie()).toBe("httponly-token-b");

          // 4. Tab 2 reloads back onto term.gloom.sh (same tab sessionStorage preserves its lease tab id).
          //    It reclaims its lease without self-fencing, confirms account B, releases its lease, and broadcasts signed-in.
          disposeTab();
          disposeTab = installBrowserFetchTransports();
          setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));
          await withDeadline(
            restoreBrowserCloudSession({ firstVisit: false, providerReturn: true }),
            1_000,
            "Returning provider tab self-fenced on its own lease",
          );
          expect(apiClient.getConfirmedDisplayUser()?.id).toBe(harness.userB.id);
          expect(tabLeases(storage).every((lease) => lease.expiresAt === 0)).toBe(true);
          expect(receivedSync).toContainEqual(expect.objectContaining({
            type: "signed-in",
            userId: harness.userB.id,
          }));

          // 5. Even without providerReturn (e.g. signed into account B on gloom.sh and opened a new tab),
          //    restoreBrowserCloudSession detects that stored session-display belonged to account A and broadcasts account B.
          receivedSync.length = 0;
          rememberBrowserSessionUser(storage, "a".repeat(64), harness.userA);
          disposeTab();
          disposeTab = installBrowserFetchTransports();
          setCloudApiFetchTransport((url, init) => browserCredentialedFetch(`${origin}/api${new URL(url).pathname}`, init));
          await restoreBrowserCloudSession({ firstVisit: false, providerReturn: false });
          expect(apiClient.getConfirmedDisplayUser()?.id).toBe(harness.userB.id);
          expect(receivedSync).toContainEqual(expect.objectContaining({
            type: "signed-in",
            userId: harness.userB.id,
          }));
        } finally {
          tab1SyncChannel.close();
          tab1TransitionChannel.close();
        }
      } finally {
        disposeTab();
      }
    });
  } finally {
    FakeBroadcastChannel.peers.clear();
    if (previousBroadcastChannel) Object.defineProperty(globalThis, "BroadcastChannel", previousBroadcastChannel);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
    if (previousSessionStorage) Object.defineProperty(globalThis, "sessionStorage", previousSessionStorage);
    else Reflect.deleteProperty(globalThis, "sessionStorage");
  }
});

test.each([200, 401])("a revoked HttpOnly cookie (%i) allows guest traffic and fences a later login", async (status) => {
  const harness = createWorkerBrowserHarness("revoked", status);
  const binding = await hashSessionCookiePairs([{ name: SESSION_COOKIE_NAMES[0], value: "revoked" }]);
  await withBrowserSession(async storage => {
    rememberBrowserSessionUser(storage, binding, harness.userA);
    const proxyTarget = "https://api.fda.gov/drug/event.json";
    const proxyCredentials: Array<RequestCredentials | undefined> = [];
    globalThis.fetch = (async (url: string | URL, init: RequestInit = {}) => {
      if (String(url) === proxyTarget) return Response.json({ events: [] });
      if (url === "/http-proxy") {
        proxyCredentials.push(init.credentials);
        const headers = new Headers(init.headers);
        headers.set("origin", origin);
        return harness.browserFetch(origin + url, { ...init, headers });
      }
      return harness.browserFetch(url, init);
    }) as typeof fetch;
    const ws = harness.installWorkerWebSocket();
    const dispose = installBrowserFetchTransports();
    setCloudApiFetchTransport(workerApiFetch);
    let unsubscribe: (() => void) | undefined;
    const reconciled = Promise.withResolvers<void>();
    const stop = apiClient.subscribeCurrentUser(() => {
      if (apiClient.getConfirmedDisplayUser()?.id === harness.userB.id) reconciled.resolve();
    });
    try {
      await restoreBrowserCloudSession();
      await apiClient.getSession();
      expect(apiClient.isSignedIn()).toBe(false);
      expect(apiClient.isCookieHandshakeBlocked()).toBe(false);
      expect(harness.getCookie()).toBe("revoked");
      expect(readBrowserSessionUser(storage, binding)).toBeNull();
      const checks = () => harness.upstreamCalls.filter(call => call.path === "/auth/get-session").length;
      expect(checks()).toBe(1);
      harness.upstreamRequests.length = 0;

      const market = await browserCredentialedFetch(`${origin}${BOUND_WEB_API_PATH}/market/quote`);
      expect(market.status).toBe(200);
      await apiClient.recordResearchActivity({
        event: "workspace_opened",
        eventId: "00000000-0000-4000-8000-000000000001",
        surface: "web",
        anonymousId: "11111111-1111-4000-8000-111111111111",
      });
      const proxy = await httpFetch(proxyTarget);
      expect(proxyCredentials).toEqual(["omit"]);
      expect(await proxy.json()).toEqual({ events: [] });
      await expect(browserCredentialedFetch(`${origin}${BOUND_WEB_API_PATH}/account/profile`, { method: "PATCH" }))
        .rejects.toMatchObject({ status: 409, code: "cookie_fence" });
      unsubscribe = apiClient.subscribeQuotes([{ symbol: "NVDA", exchange: "NASDAQ" }], () => {});
      await ws.flushHandshakes();
      expect(ws.handshakeStatuses.map(entry => entry.status)).toEqual([200]);
      expect(harness.upstreamRequests.map(request => new URL(request.url).pathname))
        .toEqual(["/market/quote", "/activity/research", "/cloud/ws"]);
      for (const request of harness.upstreamRequests) {
        expect(request.headers.has("cookie")).toBe(false);
        expect(request.headers.has("authorization")).toBe(false);
      }
      expect(checks()).toBe(1);

      await harness.runTopLevelGoogleCallback();
      expect(harness.getCookie()).toBe("httponly-token-b");
      // A silent login cannot attach B to a guest read before the next handshake.
      await browserCredentialedFetch(`${origin}${BOUND_WEB_API_PATH}/market/quote`);
      expect(harness.upstreamRequests.at(-1)?.headers.has("cookie")).toBe(false);
      ws.sockets[0]!.closeWith({ code: 1012, reason: "Server restarting" });
      await withDeadline((async () => {
        while (ws.sockets.length < 2) await Bun.sleep(10);
      })(), 1_000, "Guest socket did not reconnect");
      await ws.flushHandshakes();
      expect(ws.handshakeStatuses[1]?.status).toBe(409);
      await withDeadline(reconciled.promise, 1_000, "Guest did not reconcile to B");
      await ws.flushHandshakes();
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(harness.userB.id);
      expect(checks()).toBe(2);
      expect(harness.upstreamCalls.filter(call => call.path === "/cloud/ws").map(call => call.cookieUser))
        .toEqual([null, harness.userB.id]);
      const chat = await apiClient.getChatState();
      expect(chat.channels.map(channel => channel.id)).toEqual([`dm-${harness.userB.id}`]);
    } finally {
      stop();
      unsubscribe?.();
      dispose();
      setCloudApiUploadTransport(null);
      setHttpFetchTransport(null);
    }
  }, binding);
});

for (const route of ["sign-in/email", "sign-up/email", "one-tap/callback"]) {
  test.each([null, "revoked", "httponly-token-a"])(
    `intentional ${route} binds the cookie seen at discovery (%s)`, async token => {
      const harness = createWorkerBrowserHarness(token);
      const binding = token ? await hashSessionCookiePairs([{ name: SESSION_COOKIE_NAMES[0], value: token }]) : NO_SESSION_COOKIE;
      await withBrowserSession(async () => {
        const sent: Array<string | null> = [];
        globalThis.fetch = (async (url: string, init?: RequestInit) => {
          if (url.endsWith("/auth/" + route)) sent.push(new Headers(init?.headers).get(EXPECTED_SESSION_BINDING_HEADER));
          return harness.browserFetch(url, init);
        }) as typeof fetch;
        const dispose = installBrowserFetchTransports();
        setCloudApiFetchTransport(workerApiFetch);
        try {
          await restoreBrowserCloudSession();
          if (route === "sign-in/email") await apiClient.signIn("bob@example.invalid", "password");
          else if (route === "sign-up/email") await apiClient.signUp("bob@example.invalid", "bob", "Bob", "password");
          else {
            const response = await browserCredentialedFetch(origin + BOUND_WEB_API_PATH + "/auth/" + route, {
              method: "POST", body: JSON.stringify({ email: "bob@example.invalid" }),
            });
            expect(response.status).toBe(200);
            await response.text();
          }
          expect(sent).toEqual([binding]);
          expect(harness.getCookie()).toBe("httponly-token-b");
          expect(harness.upstreamCalls.find(call => call.path === "/auth/" + route)?.expectedHeader).toBeNull();
        } finally {
          dispose();
        }
      }, sessionBinding); // Discovery supersedes the navigation's older cookie.
    },
  );
}

test("a login cannot replace a cookie installed silently after discovery", async () => {
  const harness = createWorkerBrowserHarness("httponly-token-a");
  await withBrowserSession(async () => {
    globalThis.fetch = harness.browserFetch;
    const dispose = installBrowserFetchTransports();
    setCloudApiFetchTransport(workerApiFetch);
    try {
      await restoreBrowserCloudSession();
      await harness.runTopLevelGoogleCallback();
      await expect(apiClient.signIn("carol@example.invalid", "password")).rejects.toMatchObject({ status: 409 });
      expect(harness.upstreamCalls.some(call => call.path === "/auth/sign-in/email")).toBe(false);
      expect(harness.getCookie()).toBe("httponly-token-b");
    } finally {
      dispose();
    }
  });
});

test.each(["refresh", "clear"])("a late session %s from A cannot change B's cookie after sign-in", async (action) => {
  const harness = createWorkerBrowserHarness("httponly-token-a");
  const navigation = await hashSessionCookiePairs([{ name: SESSION_COOKIE_NAMES[0], value: "httponly-token-a" }]);
  await withBrowserSession(async () => {
    globalThis.fetch = harness.browserFetch;
    const dispose = installBrowserFetchTransports();
    setCloudApiFetchTransport(workerApiFetch);
    const started = Promise.withResolvers<Request>();
    const release = harness.holdGetSession(started.resolve);
    const boot = restoreBrowserCloudSession();
    try {
      const request = await withDeadline(started.promise, 500, "Session check did not start");
      expect(request.headers.get("cookie")).toBe(`${SESSION_COOKIE_NAMES[0]}=httponly-token-a`);
      await withDeadline(apiClient.signIn("bob@example.invalid", "password"), 1_000, "Sign-in waited for boot");
      expect(harness.getCookie()).toBe("httponly-token-b");
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(harness.userB.id);

      const update = action === "refresh" ? "httponly-token-a-refreshed" : "; Max-Age=0";
      release(`${SESSION_COOKIE_NAMES[0]}=${update}; Path=/; HttpOnly; Secure`);
      await boot;
      expect(harness.getCookie()).toBe("httponly-token-b");
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(harness.userB.id);
      expect(apiClient.getSessionOutcome()).toBe("signed-in");
      const state = await apiClient.getChatState();
      expect(state.channels.map(channel => channel.id)).toEqual([`dm-${harness.userB.id}`]);
      expect(harness.upstreamCalls.at(-1)).toMatchObject({ path: "/chat/state", cookieUser: harness.userB.id });
    } finally {
      release();
      await boot;
      dispose();
    }
  }, navigation);
});

test("share creation and the public page's owner check cannot authorize writes with a replacement cookie", async () => {
  const harness = createWorkerBrowserHarness("httponly-token-a");
  await withBrowserSession(async () => {
    globalThis.fetch = harness.browserFetch;
    const dispose = installBrowserFetchTransports();
    setCloudApiFetchTransport(workerApiFetch);
    // The standalone share page uses fetch directly, outside the app transport.
    const pageFetch = (url: string, init?: RequestInit) => {
      const { pathname, search } = new URL(url);
      return harness.browserFetch(origin + BOUND_WEB_API_PATH + pathname + search, init);
    };
    try {
      await restoreBrowserCloudSession();
      const article = { kind: "article", data: { title: "AAPL", text: "Research" } };
      const { id } = await apiClient.createTerminalShare(article);
      const owner = await getShare(id, pageFetch, { trackView: false });
      expect(owner?.ownedByViewer).toBe(true);
      expect(owner?.ownerSessionBinding).toMatch(/^[a-f0-9]{64}$/);
      await deleteShare(id, owner!.ownerSessionBinding, pageFetch);
      const writes = () => harness.upstreamCalls.filter(call => call.path.startsWith("/shares") && call.method !== "GET");
      expect(writes().map(call => [call.method, call.cookieUser, call.expectedHeader])).toEqual([
        ["POST", harness.userA.id, null], ["DELETE", harness.userA.id, null],
      ]);
      await harness.runTopLevelGoogleCallback();
      expect(harness.getCookie()).toBe("httponly-token-b");
      await expect(deleteShare(id, owner!.ownerSessionBinding, pageFetch)).rejects.toThrow("Your session changed");
      await expect(apiClient.createTerminalShare(article)).rejects.toMatchObject({ status: 409 });
      expect(writes()).toHaveLength(2);
      const other = await getShare(id, pageFetch);
      expect(other?.ownedByViewer).toBe(false);
      expect(other?.ownerSessionBinding).toBeNull();
    } finally {
      dispose();
    }
  });
});

test("email sign-in through the Worker binds the new cookie so deletion succeeds only while that cookie is active", async () => {
  const harness = createWorkerBrowserHarness(null);
  await withBrowserSession(async () => {
    globalThis.fetch = harness.browserFetch;
    const dispose = installBrowserFetchTransports();
    setCloudApiFetchTransport(workerApiFetch);
    try {
      await restoreBrowserCloudSession();
      expect(apiClient.getCurrentUser()).toBeNull();

      await apiClient.signIn("carol@example.invalid", "password");
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe("account-c");
      expect(harness.getCookie()).toBe("httponly-email-c");
      harness.upstreamCalls.length = 0;

      // Deleting the signed-in account passes the Worker precondition with the Set-Cookie binding and strips the header.
      await apiClient.deleteAccount();
      expect(harness.upstreamCalls).toEqual([{
        method: "DELETE",
        path: "/account",
        search: "",
        cookieUser: "account-c",
        expectedHeader: null,
      }]);
      expect(harness.getCookie()).toBeNull();
    } finally {
      dispose();
    }
  });
});

test("a top-level provider OAuth handoff blocks stale private chat reads under B and succeeds after reconciliation", async () => {
  const harness = createWorkerBrowserHarness("httponly-token-a");
  await withBrowserSession(async () => {
    globalThis.fetch = harness.browserFetch;
    const dispose = installBrowserFetchTransports();
    setCloudApiFetchTransport(workerApiFetch);
    let releaseGetSession: (() => void) | undefined;
    try {
      await restoreBrowserCloudSession();
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(harness.userA.id);

      // Baseline: account A reads its own chat state with its confirmed binding.
      const stateA = await apiClient.getChatState();
      expect(stateA.channels.map((channel) => channel.id)).toEqual([`dm-${harness.userA.id}`]);
      expect(stateA.notifications.map((notification) => notification.id)).toEqual([`notif-${harness.userA.id}`]);

      // Top-level OAuth callback replaces the shared browser HttpOnly cookie with account B
      // outside Tab 1's leases, BroadcastChannel, and Web Locks.
      await harness.runTopLevelGoogleCallback();
      expect(harness.getCookie()).toBe("httponly-token-b");
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(harness.userA.id);
      harness.upstreamCalls.length = 0;

      // Hold the reconciliation /auth/get-session triggered by 409 so no post-reconciliation
      // subscriber can race the zero-upstream assertion below.
      releaseGetSession = harness.holdGetSession();

      // Stale chat read while Tab 1 still believes it is account A is rejected by the Worker
      // before upstream api.gloom.sh sees any /chat/state request under account B.
      await expect(apiClient.getChatState()).rejects.toMatchObject({ status: 409, code: "cookie_fence" });
      expect(harness.upstreamCalls.filter((call) => call.path === "/chat/state")).toEqual([]);

      // Release reconciliation and wait for Tab 1 to confirm account B.
      const reconciled = Promise.withResolvers<void>();
      const stopWatch = apiClient.subscribeCurrentUser(() => {
        if (apiClient.getConfirmedDisplayUser()?.id === harness.userB.id) reconciled.resolve();
      });
      releaseGetSession();
      releaseGetSession = undefined;
      try {
        if (apiClient.getConfirmedDisplayUser()?.id !== harness.userB.id) {
          await withDeadline(reconciled.promise, 1_000, "Tab 1 did not reconcile to account B");
        }
      } finally {
        stopWatch();
      }
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(harness.userB.id);
      harness.upstreamCalls.length = 0;

      // After reconciliation, chat state succeeds under account B with the precondition stripped upstream.
      const stateB = await apiClient.getChatState();
      expect(stateB.channels.map((channel) => channel.id)).toEqual([`dm-${harness.userB.id}`]);
      expect(stateB.notifications.map((notification) => notification.id)).toEqual([`notif-${harness.userB.id}`]);
      expect(harness.upstreamCalls.length).toBeGreaterThanOrEqual(1);
      expect(harness.upstreamCalls.every((call) => (
        call.method === "GET"
        && call.path === "/chat/state"
        && call.cookieUser === harness.userB.id
        && call.expectedHeader === null
      ))).toBe(true);
    } finally {
      releaseGetSession?.();
      dispose();
    }
  });
});

test("a confirmed guest tab blocks private chat reads after a top-level provider sign-in and reconciles to B", async () => {
  const harness = createWorkerBrowserHarness(null);
  await withBrowserSession(async () => {
    globalThis.fetch = harness.browserFetch;
    const dispose = installBrowserFetchTransports();
    setCloudApiFetchTransport(workerApiFetch);
    let releaseGetSession: (() => void) | undefined;
    try {
      await restoreBrowserCloudSession();
      expect(apiClient.getCurrentUser()).toBeNull();

      // Baseline guest read succeeds while the browser has no session cookie.
      const guestState = await apiClient.getChatState();
      expect(guestState.channels.map((channel) => channel.id)).toEqual(["general"]);
      expect(guestState.notifications).toEqual([]);

      // Another tab completes OAuth sign-in into account B without notifying this guest tab.
      await harness.runTopLevelGoogleCallback();
      expect(harness.getCookie()).toBe("httponly-token-b");
      harness.upstreamCalls.length = 0;
      releaseGetSession = harness.holdGetSession();

      await expect(apiClient.getChatState()).rejects.toMatchObject({ status: 409, code: "cookie_fence" });
      expect(harness.upstreamCalls.filter((call) => call.path === "/chat/state")).toEqual([]);

      const reconciled = Promise.withResolvers<void>();
      const stopWatch = apiClient.subscribeCurrentUser(() => {
        if (apiClient.getConfirmedDisplayUser()?.id === harness.userB.id) reconciled.resolve();
      });
      releaseGetSession();
      releaseGetSession = undefined;
      try {
        if (apiClient.getConfirmedDisplayUser()?.id !== harness.userB.id) {
          await withDeadline(reconciled.promise, 1_000, "Guest tab did not reconcile to account B");
        }
      } finally {
        stopWatch();
      }
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(harness.userB.id);
      harness.upstreamCalls.length = 0;

      const stateB = await apiClient.getChatState();
      expect(stateB.channels.map((channel) => channel.id)).toEqual([`dm-${harness.userB.id}`]);
      expect(harness.upstreamCalls.length).toBeGreaterThanOrEqual(1);
      expect(harness.upstreamCalls.every((call) => (
        call.method === "GET"
        && call.path === "/chat/state"
        && call.cookieUser === harness.userB.id
        && call.expectedHeader === null
      ))).toBe(true);
    } finally {
      releaseGetSession?.();
      dispose();
    }
  }, NO_SESSION_COOKIE);
});

test("guest funnel activity succeeds during pending boot and confirmed guest, and blocks stale-cookie writes", async () => {
  const harness = createWorkerBrowserHarness(null);
  await withBrowserSession(async () => {
    globalThis.fetch = harness.browserFetch;
    const dispose = installBrowserFetchTransports();
    setCloudApiFetchTransport(workerApiFetch);
    let releaseGetSession: (() => void) | undefined;
    try {
      // 1. Pending first-visit background boot: workspace_opened succeeds cookieless while get-session is in flight.
      releaseGetSession = harness.holdGetSession();
      await restoreBrowserCloudSession({ firstVisit: true });
      expect(apiClient.isCookieIdentityUnresolved()).toBe(true);

      await apiClient.recordResearchActivity({
        event: "workspace_opened",
        eventId: "00000000-0000-4000-8000-000000000001",
        surface: "web",
        anonymousId: "11111111-1111-4000-8000-111111111111",
      });
      expect(harness.upstreamCalls.filter((call) => call.path === "/activity/research")).toEqual([{
        method: "POST",
        path: "/activity/research",
        search: "",
        cookieUser: null,
        expectedHeader: null,
      }]);

      // Finish discovery as a confirmed guest.
      releaseGetSession();
      releaseGetSession = undefined;
      await withDeadline(
        (async () => {
          while (apiClient.isCookieIdentityUnresolved()) await Bun.sleep(5);
        })(),
        1_000,
        "Guest discovery did not settle",
      );
      expect(apiClient.getCurrentUser()).toBeNull();
      harness.upstreamCalls.length = 0;

      // 2. Confirmed guest: onboarding event succeeds with NO_SESSION_COOKIE binding and no cookie.
      await apiClient.recordResearchActivity({
        event: "onboarding_started",
        eventId: "00000000-0000-4000-8000-000000000002",
        surface: "web",
        anonymousId: "11111111-1111-4000-8000-111111111111",
      });
      expect(harness.upstreamCalls.filter((call) => call.path === "/activity/research")).toEqual([{
        method: "POST",
        path: "/activity/research",
        search: "",
        cookieUser: null,
        expectedHeader: null,
      }]);

      // 3. Stale cookie: another tab signs into account B via OAuth without notifying this guest tab.
      await harness.runTopLevelGoogleCallback();
      expect(harness.getCookie()).toBe("httponly-token-b");
      harness.upstreamCalls.length = 0;
      releaseGetSession = harness.holdGetSession();

      await expect(apiClient.recordResearchActivity({
        event: "wall_viewed",
        eventId: "00000000-0000-4000-8000-000000000003",
        surface: "web",
        anonymousId: "11111111-1111-4000-8000-111111111111",
        placement: "des-footer",
      })).rejects.toMatchObject({ status: 409, code: "cookie_fence" });
      expect(harness.upstreamCalls.filter((call) => call.path === "/activity/research")).toEqual([]);

      // Reconcile to B, then signed-in activity succeeds under B.
      const reconciled = Promise.withResolvers<void>();
      const stopWatch = apiClient.subscribeCurrentUser(() => {
        if (apiClient.getConfirmedDisplayUser()?.id === harness.userB.id) reconciled.resolve();
      });
      releaseGetSession();
      releaseGetSession = undefined;
      try {
        if (apiClient.getConfirmedDisplayUser()?.id !== harness.userB.id) {
          await withDeadline(reconciled.promise, 1_000, "Guest tab did not reconcile to B after activity 409");
        }
      } finally {
        stopWatch();
      }
      harness.upstreamCalls.length = 0;

      await apiClient.recordResearchActivity({
        event: "research_viewed",
        eventId: "00000000-0000-4000-8000-000000000004",
        surface: "web",
        anonymousId: "11111111-1111-4000-8000-111111111111",
      });
      expect(harness.upstreamCalls.filter((call) => call.path === "/activity/research")).toEqual([{
        method: "POST",
        path: "/activity/research",
        search: "",
        cookieUser: harness.userB.id,
        expectedHeader: null,
      }]);
    } finally {
      releaseGetSession?.();
      dispose();
    }
  }, NO_SESSION_COOKIE);
});

test("realtime reconnect after a silent top-level OAuth handoff is blocked at the Worker, reconciles to B, and never replays A subscriptions under B", async () => {
  const harness = createWorkerBrowserHarness("httponly-token-a");
  await withBrowserSession(async () => {
    globalThis.fetch = harness.browserFetch;
    const wsHarness = harness.installWorkerWebSocket();
    const dispose = installBrowserFetchTransports();
    setCloudApiFetchTransport(workerApiFetch);
    let channel: { close: () => void } | undefined;
    let channelB: { close: () => void } | undefined;
    let unsubChatNotif: (() => void) | undefined;
    let unsubTeamNotif: (() => void) | undefined;
    let releaseGetSession: (() => void) | undefined;
    const receivedAccountAMessages: string[] = [];
    const receivedChatNotifs: string[] = [];
    const receivedTeamNotifs: string[] = [];
    try {
      await restoreBrowserCloudSession();
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(harness.userA.id);

      unsubChatNotif = apiClient.subscribeChatNotifications((n) => receivedChatNotifs.push(n.id));
      unsubTeamNotif = apiClient.subscribeTeamNotifications((n) => receivedTeamNotifs.push(n.id));
      channel = apiClient.connectChannel("dm-account-a", (msg) => {
        receivedAccountAMessages.push(msg.id);
      }, undefined, async () => {
        throw new Error("unused");
      });

      await wsHarness.flushHandshakes();
      expect(wsHarness.sockets).toHaveLength(1);
      expect(wsHarness.handshakeStatuses[0]).toMatchObject({ status: 200, cookieUser: harness.userA.id });
      expect(new URL(wsHarness.sockets[0]!.url).searchParams.get(EXPECTED_SESSION_BINDING_QUERY)).toMatch(/^[a-f0-9]{64}$/);
      // Upstream saw /cloud/ws under account A with sessionBinding stripped.
      expect(harness.upstreamCalls.filter((call) => call.path === "/cloud/ws")).toEqual([{
        method: "GET",
        path: "/cloud/ws",
        search: "",
        cookieUser: harness.userA.id,
        expectedHeader: null,
      }]);
      // Private chat.subscribe waits for `ready` confirming account A, and pre-ready private frames are dropped.
      expect(wsHarness.sockets[0]!.sent.filter((frame) => frame.type === "chat.subscribe")).toEqual([]);
      wsHarness.sockets[0]!.receive({
        type: "team.notification",
        data: { id: "pre-ready-leak", kind: "invite", teamId: "t1", teamName: "T1", createdAt: "2026-12-31T00:00:00.000Z" },
      });
      expect(receivedTeamNotifs).toEqual([]);

      wsHarness.sockets[0]!.receive({ type: "ready", user: harness.userA, features: [] });
      expect(wsHarness.sockets[0]!.sent.filter((frame) => frame.type === "chat.subscribe")).toEqual([
        { type: "chat.subscribe", channelId: "dm-account-a" },
      ]);

      // Silent top-level OAuth replacement in another tab (no BroadcastChannel, storage event, or lease).
      await harness.runTopLevelGoogleCallback();
      expect(harness.getCookie()).toBe("httponly-token-b");
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(harness.userA.id);
      harness.upstreamCalls.length = 0;
      releaseGetSession = harness.holdGetSession();

      // Account A's socket drops and reconnects: Worker must reject 409 before upstream sees /cloud/ws under B.
      wsHarness.sockets[0]!.closeWith({ code: 1012, reason: "Server restarting" });
      await withDeadline(
        (async () => {
          while (wsHarness.sockets.length < 2) await Bun.sleep(10);
        })(),
        1_000,
        "Socket did not attempt reconnect after 1012 close",
      );
      await wsHarness.flushHandshakes();

      expect(wsHarness.handshakeStatuses[1]).toMatchObject({ status: 409, cookieUser: harness.userB.id });
      expect(harness.upstreamCalls.filter((call) => call.path === "/cloud/ws")).toEqual([]);
      expect(wsHarness.sockets[1]!.sent).toEqual([]);
      expect(receivedChatNotifs).toEqual([]);
      expect(receivedTeamNotifs).toEqual([]);

      // Release reconciliation: Tab 1 confirms account B and opens a fresh socket bound to account B.
      const reconciled = Promise.withResolvers<void>();
      const stopWatch = apiClient.subscribeCurrentUser(() => {
        if (apiClient.getConfirmedDisplayUser()?.id === harness.userB.id) reconciled.resolve();
      });
      releaseGetSession();
      releaseGetSession = undefined;
      try {
        if (apiClient.getConfirmedDisplayUser()?.id !== harness.userB.id) {
          await withDeadline(reconciled.promise, 1_000, "Tab 1 did not reconcile to B after socket 409");
        }
      } finally {
        stopWatch();
      }
      await withDeadline(
        (async () => {
          while (wsHarness.sockets.length < 3) await Bun.sleep(10);
          await wsHarness.flushHandshakes();
        })(),
        1_000,
        "Socket did not reconnect under reconciled account B",
      );

      expect(wsHarness.handshakeStatuses.at(-1)).toMatchObject({ status: 200, cookieUser: harness.userB.id });
      expect(harness.upstreamCalls.filter((call) => call.path === "/cloud/ws")).toEqual([{
        method: "GET",
        path: "/cloud/ws",
        search: "",
        cookieUser: harness.userB.id,
        expectedHeader: null,
      }]);

      // Drive account B's `ready` frame: account A's private channel registration was retired on
      // account replacement and must NEVER replay `chat.subscribe` or receive frames on B's socket.
      const socketB = wsHarness.sockets[2]!;
      socketB.receive({ type: "ready", user: harness.userB, features: [] });
      expect(socketB.sent.filter((frame) => frame.type === "chat.subscribe")).toEqual([]);
      socketB.receive({
        type: "chat.message",
        channelId: "dm-account-a",
        data: {
          id: "msg-should-not-deliver-to-a",
          channelId: "dm-account-a",
          content: "leaked",
          replyToId: null,
          createdAt: "2026-12-31T00:00:00.000Z",
          user: { id: harness.userB.id, username: "userb", displayName: "User B" },
          replyTo: null,
        },
      });
      expect(receivedAccountAMessages).toEqual([]);

      // Closing A's stale channel handle must not emit chat.unsubscribe on B's socket either.
      channel?.close();
      channel = undefined;
      expect(socketB.sent.filter((frame) => frame.type === "chat.unsubscribe")).toEqual([]);

      // Account B can still subscribe to its own channel normally.
      channelB = apiClient.connectChannel("dm-account-b", () => {}, undefined, async () => {
        throw new Error("unused");
      });
      expect(socketB.sent.filter((frame) => frame.type === "chat.subscribe")).toEqual([
        { type: "chat.subscribe", channelId: "dm-account-b" },
      ]);
    } finally {
      releaseGetSession?.();
      channel?.close();
      channelB?.close();
      unsubChatNotif?.();
      unsubTeamNotif?.();
      dispose();
    }
  });
});

test("socket ready identity mismatch tears down the connection without merging users or replaying private subscriptions", async () => {
  const harness = createWorkerBrowserHarness("httponly-token-a");
  await withBrowserSession(async () => {
    globalThis.fetch = harness.browserFetch;
    const sockets = installTestWebSocket(0);
    const dispose = installBrowserFetchTransports();
    setCloudApiFetchTransport(workerApiFetch);
    let channel: { close: () => void } | undefined;
    let releaseGetSession: (() => void) | undefined;
    try {
      await restoreBrowserCloudSession();
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(harness.userA.id);

      channel = apiClient.connectChannel("dm-account-a", () => {}, undefined, async () => {
        throw new Error("unused");
      });
      expect(sockets).toHaveLength(1);
      sockets[0]!.open();
      expect(sockets[0]!.sent.filter((frame) => frame.type === "chat.subscribe")).toEqual([]);

      releaseGetSession = harness.holdGetSession();
      // Even if a proxy bypassed the Worker check and opened a socket as account B,
      // `ready` detects the mismatch, tears down immediately, and refuses to merge B into A.
      sockets[0]!.receive({ type: "ready", user: harness.userB, features: [] });
      expect(sockets[0]!.closeCalls).toBe(1);
      expect(sockets[0]!.sent.filter((frame) => frame.type === "chat.subscribe")).toEqual([]);
      expect(apiClient.getCurrentUser()?.id).toBe(harness.userA.id);
    } finally {
      releaseGetSession?.();
      channel?.close();
      dispose();
    }
  });
});

test("when no session binding is available while signed in, reads omit credentials and account mutations fail closed", async () => {
  await withBrowserSession(async () => {
    const sent: Array<{ path: string; method: string; credentials: RequestCredentials | undefined }> = [];
    globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
      const path = new URL(url).pathname;
      if (path === "/api/bound/auth/get-session") {
        // Response deliberately omits X-Gloom-Session-Binding.
        const response = Response.json({ user: proUser });
        Object.defineProperty(response, "url", { value: url });
        return response;
      }
      sent.push({ path, method: (init.method ?? "GET").toUpperCase(), credentials: init.credentials });
      return Response.json({ channels: [], notifications: [] });
    }) as typeof fetch;

    const dispose = installBrowserFetchTransports();
    setCloudApiFetchTransport(workerApiFetch);
    try {
      await restoreBrowserCloudSession();
      expect(apiClient.getConfirmedDisplayUser()?.id).toBe(proUser.id);
      sent.length = 0;

      await apiClient.getChatState();
      expect(sent.filter((item) => item.path === "/api/bound/chat/state")).toEqual([
        { path: "/api/bound/chat/state", method: "GET", credentials: "omit" },
      ]);
      expect(sent.every((item) => item.credentials === "omit")).toBe(true);

      await expect(apiClient.sendMessage("general", "hello")).rejects.toMatchObject({ status: 409, code: "cookie_fence" });
      expect(sent.filter((item) => item.method === "POST")).toEqual([]);
    } finally {
      dispose();
    }
  });
});
