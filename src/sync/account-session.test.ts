import { afterEach, describe, expect, jest, test } from "bun:test";
import { apiClient, setCloudApiFetchTransport, type AuthUser } from "../api-client";
import { CloudAuthApi } from "../api-client/auth";
import { onAccountAction, reportAccountAction, type SessionOutcome } from "../api-client/session-outcome";
import { ApiRequestError } from "../api-client/errors";
import { installTestWebSocket } from "../test-support/cloud-api";
import { ChatController } from "../plugins/builtin/cloud/chat/controller";
import { cloudSyncTransport } from "../plugins/builtin/cloud/sync-transport";
import { performEmailAuth } from "../account/auth-model";
import { accountSession, applyExternalAccountSession, registerAccountSession } from "../account/session";
import { accountActions, isReturningInstall, setHadAccount } from "../account/had-account";
import { followSessionEnd, tellSessionEnded } from "../account/session-ended";
import { requestAuthDialog } from "../account/auth-dialog";
import { appReducer, createInitialState, type AppAction, type AppState } from "../core/state/app/state";
import type { AppTickerRepositoryPort } from "../core/app-service-ports";
import { AppPersistence } from "../data/app-persistence";
import { TickerRepository } from "../data/ticker-repository";
import { captureConfigSaves } from "../test-support/config-store";
import { MemoryPluginPersistence } from "../test-support/plugin-persistence";
import { createTestTicker } from "../test-support/ticker";
import { defaultWatchlistTickers } from "../tickers/starter-symbols";
import { createDefaultConfig, type LayoutConfig } from "../types/config";
import { workspaceConfig } from "./account-workspace";
import { subscribeToCloudVerification } from "./auth-transition";
import { createAccountWorkspaceStore, createSyncBaselineStore } from "./baseline";
import { CloudSyncController } from "./controller";
import { coreCollectionsSyncContributor, coreConfigSyncContributor } from "./core-contributors";
import { getWorkspaceAccountId } from "./react";
import { createSessionEndStore } from "./session-end";
import type { SyncSnapshot, SyncTransport } from "./types";

const accountA: AuthUser = { id: "account-a", username: "account-a", name: "Account A", email: "a@example.invalid", emailVerified: true, image: null, createdAt: "", updatedAt: "" };
const accountB: AuthUser = { ...accountA, id: "account-b" };
const cleanups: Array<() => void> = [];
const originalWebSocket = globalThis.WebSocket;
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  apiClient.dispose();
  apiClient.setSessionToken(null);
  apiClient.setCookieSessionMode(false);
  setCloudApiFetchTransport(null);
  globalThis.WebSocket = originalWebSocket;
  jest.useRealTimers();
});

captureConfigSaves();

async function flushSessionWork() {
  for (let index = 0; index < 40; index += 1) await Promise.resolve();
}

function sessionHarness(browser: boolean) {
  apiClient.setCookieSessionMode(browser);
  if (!browser) apiClient.setSessionToken("token-a");
  apiClient.restoreCachedUser(accountA);
  let local: unknown = { account: "a" };
  let baseline: Record<string, unknown> | null = null;
  let memos: Record<string, unknown> | null = null;
  let collect: (() => Promise<unknown>) | undefined;
  const transport: SyncTransport = {
    id: "gloomberb-cloud",
    isAvailable: () => apiClient.getVerifiedSessionIdentity() !== null,
    pullSnapshot: () => apiClient.getSyncSnapshot(),
    pushSnapshot: (snapshot, options) => apiClient.putSyncSnapshot(snapshot, options),
  };
  const controller = new CloudSyncController();
  controller.setRuntime({
    getState: () => ({} as AppState), dispatch: () => {}, tickerRepository: {} as AppTickerRepositoryPort,
    getSessionIdentity: () => apiClient.getVerifiedSessionIdentity(),
    getAccountId: () => apiClient.getVerifiedSessionIdentity() ? apiClient.getCurrentUser()?.id ?? null : null,
    getTransport: () => ({ pluginId: "test", transport }),
    getContributors: () => [{ pluginId: "test", contributor: {
      id: "test.data", schemaVersion: 1,
      collect: () => collect ? collect() : local,
      apply: (payload, context) => { local = payload; context.memo!.set(payload); },
    } }],
    baselineStore: {
      load: () => baseline, save: (value) => { baseline = value; },
      loadMemos: () => memos, saveMemos: (value) => { memos = value; },
    },
  });
  let ready = Promise.resolve();
  cleanups.push(subscribeToCloudVerification(apiClient,
    () => { ready = controller.requestSync({ reason: "session-verified" }); },
    (accountId) => controller.resetAccount(accountId),
    () => controller.retireSession()));
  cleanups.push(() => controller.clearRuntime());
  return { controller, ready: () => ready, baseline: () => baseline, memos: () => memos,
    holdCollect: (next: () => Promise<unknown>) => { collect = next; },
    releaseCollect: () => { collect = undefined; }, local: () => local };
}

function snapshot(account: string): SyncSnapshot {
  return { appId: "gloomberb", schemaVersion: 1, clientId: `device-${account}`, createdAt: "2026-10-25T00:00:00.000Z",
    contributors: { "test.data": { schemaVersion: 1, updatedAt: "2026-10-25T00:00:00.000Z", payload: { account } } } };
}

test.each([["native", false], ["browser", true]] as const)("a sign-in's new credential cannot receive the old account's pending sync (%s)", async (_surface, browser) => {
  let cloud = "a";
  const readingBody = Promise.withResolvers<void>();
  const authBody = Promise.withResolvers<string>();
  const collecting = Promise.withResolvers<void>();
  const collected = Promise.withResolvers<unknown>();
  const pushes: Array<{ cloud: string; payload: unknown }> = [];
  setCloudApiFetchTransport(async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === "/auth/sign-in/email") {
      cloud = "b";
      return { ok: true, status: 200,
        headers: new Headers(browser ? {} : { "set-cookie": "gloomberb.session_token=token-b; Path=/; HttpOnly" }),
        text: () => { readingBody.resolve(); return authBody.promise; } };
    }
    if (init?.method === "PUT") {
      pushes.push({ cloud, payload: JSON.parse(String(init.body)).snapshot.contributors["test.data"].payload });
      return Response.json({ revision: 11, updatedAt: "2026-10-25T00:00:00.000Z" });
    }
    return Response.json({ snapshot: snapshot(cloud), revision: cloud === "a" ? 10 : 2, updatedAt: null });
  });
  const h = sessionHarness(browser);
  await h.controller.requestSync();
  h.holdCollect(() => { collecting.resolve(); return collected.promise; });
  const oldSync = h.controller.requestSync({ force: true });
  await collecting.promise;
  const signIn = apiClient.signIn("b@example.invalid", "unused");
  await readingBody.promise;
  h.releaseCollect();
  collected.resolve({ account: "a" });
  await oldSync;
  const beforeBody = [...pushes];
  authBody.resolve(JSON.stringify({ user: accountB }));
  await signIn;
  await h.ready();

  expect(beforeBody).toEqual([]);
  expect(h.local()).toEqual({ account: "b" });
  expect(h.controller.getStatus()).toMatchObject({ phase: "synced", revision: 2 });
  expect(pushes).toEqual([]);
});

test.each(["same account", "failed sign-in", "failed validation"])("%s preserves the account's merge state", async (scenario) => {
  if (scenario === "failed validation") jest.useFakeTimers();
  let sessionChecks = 0;
  let validate = scenario !== "failed validation";
  setCloudApiFetchTransport(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/auth/sign-in/email") return scenario === "same account"
      ? Response.json({ user: accountA }) : Response.json({ message: "Sign-in failed" }, { status: 401 });
    if (path === "/auth/get-session") {
      sessionChecks += 1;
      return validate ? Response.json({ user: accountA }) : Response.json({ message: "Unreachable" }, { status: 503 });
    }
    return Response.json({ snapshot: snapshot("a"), revision: 10, updatedAt: null });
  });
  const h = sessionHarness(true);
  await h.controller.requestSync();
  const baseline = h.baseline();
  const memos = h.memos();
  if (scenario === "same account") await apiClient.signIn("a@example.invalid", "unused");
  else await expect(apiClient.signIn("a@example.invalid", "unused")).rejects.toThrow("Sign-in failed");
  await h.ready();
  expect(h.baseline()).toBe(baseline);
  expect(h.memos()).toBe(memos);
  expect(h.controller.getStatus().revision).toBe(10);
  expect(sessionChecks).toBe(scenario === "same account" ? 0 : 1);
  if (scenario === "failed validation") {
    expect(apiClient.getVerifiedSessionIdentity()).toBeNull();
    validate = true;
    jest.advanceTimersByTime(1_000);
    await flushSessionWork();
    await h.ready();
    expect(sessionChecks).toBe(2);
    expect(h.baseline()).toBe(baseline);
    expect(h.memos()).toBe(memos);
  }
  expect(apiClient.getVerifiedSessionIdentity()).not.toBeNull();
});

test.each([["native", false], ["browser", true]] as const)("failed authentication retries session validation before resuming sync (%s)", async (_surface, browser) => {
  jest.useFakeTimers();
  let cloud = "a";
  let online = false;
  let sessionChecks = 0;
  let pulls = 0;
  const pushes: unknown[] = [];
  setCloudApiFetchTransport(async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === "/auth/sign-in/email") {
      cloud = "b";
      return { ok: true, status: 200,
        headers: new Headers(browser ? {} : { "set-cookie": "gloomberb.session_token=token-b; Path=/; HttpOnly" }),
        text: () => Promise.reject(new Error("Body interrupted")) };
    }
    if (path === "/auth/get-session") {
      sessionChecks += 1;
      return online ? Response.json({ user: accountB }) : Response.json({ message: "Unavailable" }, { status: 503 });
    }
    if (init?.method === "PUT") {
      pushes.push(JSON.parse(String(init.body)));
      return Response.json({ revision: 3, updatedAt: null });
    }
    pulls += 1;
    return Response.json({ snapshot: snapshot(cloud), revision: cloud === "a" ? 10 : 2, updatedAt: null });
  });
  const h = sessionHarness(browser);
  await h.controller.requestSync();
  await expect(apiClient.signIn("b@example.invalid", "unused")).rejects.toThrow("Body interrupted");
  expect(sessionChecks).toBe(1);
  expect(apiClient.getVerifiedSessionIdentity()).toBeNull();
  jest.advanceTimersByTime(1_000);
  await flushSessionWork();
  expect(sessionChecks).toBe(2);
  await h.controller.requestSync({ force: true });
  expect(pulls).toBe(1);
  expect(pushes).toEqual([]);
  online = true;
  jest.advanceTimersByTime(1_999);
  await flushSessionWork();
  expect(sessionChecks).toBe(2);
  expect(apiClient.getVerifiedSessionIdentity()).toBeNull();
  jest.advanceTimersByTime(1);
  await flushSessionWork();
  await h.ready();

  expect(sessionChecks).toBe(3);
  expect(apiClient.getVerifiedSessionIdentity()).not.toBeNull();
  expect(apiClient.getCurrentUser()?.id).toBe("account-b");
  expect(h.local()).toEqual({ account: "b" });
  expect(h.controller.getStatus()).toMatchObject({ phase: "synced", revision: 2 });
  expect(pushes).toEqual([]);
  jest.advanceTimersByTime(60_000);
  await flushSessionWork();
  expect(sessionChecks).toBe(3);
});

test.each([
  ["sign-out", "scheduled"], ["sign-in", "in flight"],
  ["device adoption", "in flight"], ["dispose", "scheduled"],
] as const)("%s retires session revalidation that is %s", async (replacement, stage) => {
  jest.useFakeTimers();
  const retryBody = Promise.withResolvers<string>();
  let sessionChecks = 0;
  let signingIn = false;
  setCloudApiFetchTransport(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/auth/sign-in/email") return signingIn ? Response.json({ user: accountB })
      : Response.json({ message: "Sign-in failed" }, { status: 401 });
    if (path === "/auth/get-session") {
      sessionChecks += 1;
      return sessionChecks === 1 ? Response.json({ message: "Unavailable" }, { status: 503 })
        : { ok: true, status: 200, headers: new Headers(), text: () => retryBody.promise };
    }
    return Response.json({});
  });
  if (replacement === "sign-out") {
    apiClient.setCookieSessionMode(false);
    apiClient.setSessionToken("token-a");
  } else {
    apiClient.setCookieSessionMode(true);
  }
  apiClient.restoreCachedUser(accountA);
  await expect(apiClient.signIn("b@example.invalid", "unused")).rejects.toThrow("Sign-in failed");
  if (stage === "in flight") {
    jest.advanceTimersByTime(1_000);
    await flushSessionWork();
    expect(sessionChecks).toBe(2);
  }
  if (replacement === "sign-out") await apiClient.signOut();
  else if (replacement === "sign-in") {
    signingIn = true;
    await apiClient.signIn("b@example.invalid", "unused");
  } else if (replacement === "device adoption") {
    apiClient.setSessionToken("device-token-b");
    apiClient.restoreCachedUser(accountB);
  } else apiClient.dispose();
  retryBody.resolve(JSON.stringify({ user: accountA }));
  await flushSessionWork();
  jest.advanceTimersByTime(60_000);
  await flushSessionWork();

  expect(sessionChecks).toBe(stage === "in flight" ? 2 : 1);
  expect(apiClient.getCurrentUser()?.id ?? null).toBe(replacement === "sign-out" ? null
    : replacement === "dispose" ? "account-a" : "account-b");
  if (replacement === "sign-out" || replacement === "dispose") expect(apiClient.getVerifiedSessionIdentity()).toBeNull();
  else expect(apiClient.getVerifiedSessionIdentity()).not.toBeNull();
});

test("a failed auth body revalidates the new cookie instead of reusing a pending old session check", async () => {
  const staleSession = Promise.withResolvers<string>();
  const readingOldSession = Promise.withResolvers<void>();
  let cloud = "a";
  let sessionChecks = 0;
  setCloudApiFetchTransport(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/auth/sign-in/email") {
      cloud = "b";
      return { ok: true, status: 200, headers: new Headers(), text: () => Promise.reject(new Error("Body interrupted")) };
    }
    if (path === "/auth/get-session") {
      sessionChecks += 1;
      if (sessionChecks > 1) return Response.json({ user: accountB });
      return { ok: true, status: 200, headers: new Headers(), text: () => { readingOldSession.resolve(); return staleSession.promise; } };
    }
    return Response.json({ snapshot: snapshot(cloud), revision: cloud === "a" ? 10 : 2, updatedAt: null });
  });
  const h = sessionHarness(true);
  await h.controller.requestSync();
  const previous = apiClient.getSession();
  await readingOldSession.promise;
  await expect(apiClient.signIn("b@example.invalid", "unused")).rejects.toThrow("Body interrupted");
  await h.ready();
  staleSession.resolve(JSON.stringify({ user: accountA }));
  await previous;

  expect(sessionChecks).toBe(2);
  expect(apiClient.getCurrentUser()?.id).toBe("account-b");
  expect(h.local()).toEqual({ account: "b" });
  expect(h.controller.getStatus()).toMatchObject({ phase: "synced", revision: 2 });
});

test("a failed browser sign-out stays signed out without restoring its cookie session", async () => {
  let sessionChecks = 0;
  setCloudApiFetchTransport(async (url) => {
    if (new URL(String(url)).pathname === "/auth/get-session") sessionChecks += 1;
    return Response.json({ message: "Sign-out failed" }, { status: 503 });
  });
  sessionHarness(true);
  await expect(apiClient.signOut()).rejects.toThrow("Sign-out failed");
  expect(apiClient.getCurrentUser()).toBeNull();
  expect(apiClient.getVerifiedSessionIdentity()).toBeNull();
  expect(sessionChecks).toBe(0);
});

test("a same-account credential refresh retires a pending write without resetting its merge state", async () => {
  let pushes = 0;
  setCloudApiFetchTransport(async (_url, init) => {
    if (init?.method === "PUT") pushes += 1;
    return Response.json({ snapshot: snapshot("a"), revision: 10, updatedAt: null });
  });
  const h = sessionHarness(false);
  await h.controller.requestSync();
  const baseline = h.baseline();
  const memos = h.memos();
  const collecting = Promise.withResolvers<void>();
  const collected = Promise.withResolvers<unknown>();
  h.holdCollect(() => { collecting.resolve(); return collected.promise; });
  const previous = h.controller.requestSync({ force: true });
  await collecting.promise;
  apiClient.setSessionToken("token-a-refreshed");
  expect(apiClient.getVerifiedSessionIdentity()).toBeNull();
  apiClient.restoreCachedUser(accountA);
  h.releaseCollect();
  collected.resolve({ account: "a" });
  await previous;
  await h.ready();

  expect(pushes).toBe(0);
  expect(h.baseline()).toBe(baseline);
  expect(h.memos()).toBe(memos);
  expect(h.controller.getStatus().revision).toBe(10);
});

test("a session check that confirms the restored account leaves the sync reading its workspace in flight", async () => {
  let pulls = 0;
  const asked = Promise.withResolvers<void>();
  const pulled = Promise.withResolvers<Response>();
  setCloudApiFetchTransport(async (url, init) => {
    if (new URL(String(url)).pathname === "/auth/get-session") return Response.json({ user: accountA });
    if (init?.method === "PUT") return Response.json({ revision: 11, updatedAt: "2026-10-25T00:00:00.000Z" });
    pulls += 1;
    asked.resolve();
    return pulled.promise;
  });
  const h = sessionHarness(false);
  const session = apiClient.getVerifiedSessionIdentity();
  const sync = h.controller.requestSync({ reason: "startup" });
  await asked.promise;
  // Every launch: the restored session is checked while the first sync reads.
  await apiClient.getSession();
  pulled.resolve(Response.json({ snapshot: snapshot("cloud"), revision: 10, updatedAt: null }));
  await sync;

  expect(apiClient.getVerifiedSessionIdentity()).toBe(session);
  expect(pulls).toBe(1);
  expect(h.local()).toEqual({ account: "cloud" });
});

test("overlapping sign-ins publish readiness only after their credential changes finish in order", async () => {
  const firstBody = Promise.withResolvers<string>();
  const secondBody = Promise.withResolvers<string>();
  const secondStarted = Promise.withResolvers<void>();
  const requested: string[] = [];
  setCloudApiFetchTransport(async (url, init) => {
    if (new URL(String(url)).pathname !== "/auth/sign-in/email") return Response.json({ snapshot: snapshot("a"), revision: 10, updatedAt: null });
    requested.push(JSON.parse(String(init?.body)).email);
    return { ok: true, status: 200, headers: new Headers(), text: () => {
      if (requested.length === 1) return firstBody.promise;
      secondStarted.resolve();
      return secondBody.promise;
    } };
  });
  const h = sessionHarness(true);
  const first = apiClient.signIn("b@example.invalid", "unused");
  const second = apiClient.signIn("a@example.invalid", "unused");
  expect(requested).toEqual(["b@example.invalid"]);
  firstBody.resolve(JSON.stringify({ user: accountB }));
  await first;
  await secondStarted.promise;
  expect(apiClient.getVerifiedSessionIdentity()).toBeNull();
  secondBody.resolve(JSON.stringify({ user: accountA }));
  await second;
  await h.ready();

  expect(requested).toEqual(["b@example.invalid", "a@example.invalid"]);
  expect(apiClient.getCurrentUser()?.id).toBe("account-a");
  expect(apiClient.getVerifiedSessionIdentity()).not.toBeNull();
});

test("socket metadata cannot restore readiness after an auth body and its session validation fail", async () => {
  const sockets = installTestWebSocket();
  const readingBody = Promise.withResolvers<void>();
  const authBody = Promise.withResolvers<string>();
  setCloudApiFetchTransport(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/auth/sign-in/email") return { ok: true, status: 200,
      headers: new Headers({ "set-cookie": "gloomberb.session_token=token-b; Path=/; HttpOnly" }),
      text: () => { readingBody.resolve(); return authBody.promise; } };
    if (path === "/auth/get-session") return Response.json({ message: "Unreachable" }, { status: 503 });
    return Response.json({ snapshot: snapshot("a"), revision: 10, updatedAt: null });
  });
  const h = sessionHarness(false);
  await h.controller.requestSync();
  const baseline = h.baseline();
  cleanups.push(apiClient.subscribeQuotes([{ symbol: "AAPL", exchange: "NASDAQ" }], () => {}));
  const signIn = apiClient.signIn("b@example.invalid", "unused");
  await readingBody.promise;
  sockets.at(-1)!.receive({ type: "ready", user: { name: "Current profile" } });
  authBody.reject(new Error("Body interrupted"));
  await expect(signIn).rejects.toThrow("Body interrupted");
  sockets.at(-1)!.receive({ type: "ready", user: { name: "Later profile" } });

  expect(apiClient.getCurrentUser()).toMatchObject({ id: "account-a", name: "Later profile" });
  expect(apiClient.getSessionToken()).toBe("token-b");
  expect(apiClient.getVerifiedSessionIdentity()).toBeNull();
  expect(h.baseline()).toBe(baseline);
});

test("socket verification makes an established unverified session ready", () => {
  const sockets = installTestWebSocket();
  apiClient.setSessionToken("token-a");
  apiClient.restoreCachedUser({ ...accountA, emailVerified: false });
  expect(apiClient.getVerifiedSessionIdentity()).toBeNull();
  cleanups.push(apiClient.subscribeQuotes([{ symbol: "AAPL", exchange: "NASDAQ" }], () => {}));
  sockets.at(-1)!.receive({ type: "ready", user: { emailVerified: true } });
  expect(apiClient.getVerifiedSessionIdentity()).not.toBeNull();
});

test("a discarded recovery read cannot revive a session validated before a failed browser sign-in", async () => {
  jest.useFakeTimers();
  const sockets = installTestWebSocket();
  const authResponse = Promise.withResolvers<Response>();
  const recovering = Promise.withResolvers<void>();
  const recoveryBody = Promise.withResolvers<string>();
  let sessionReads = 0;
  setCloudApiFetchTransport(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/auth/sign-in/email") return authResponse.promise;
    if (path === "/auth/get-session") {
      if (++sessionReads === 1) return Response.json({ user: accountA });
      if (sessionReads > 2) return Response.json({ user: accountB });
      return { ok: true, status: 200, headers: new Headers(),
        text: () => { recovering.resolve(); return recoveryBody.promise; } };
    }
    return Response.json({ snapshot: snapshot("a"), revision: 10, updatedAt: null });
  });
  const h = sessionHarness(true);
  await h.controller.requestSync();
  const baseline = h.baseline();
  cleanups.push(apiClient.subscribeQuotes([{ symbol: "AAPL", exchange: "NASDAQ" }], () => {}));
  await apiClient.getSession();
  const signIn = apiClient.signIn("b@example.invalid", "unused");
  await apiClient.getSession();
  authResponse.resolve(Response.json({ message: "Sign-in failed" }, { status: 401 }));
  await recovering.promise;
  sockets.at(-1)!.receive({ type: "ready", user: { name: "Current profile" } });
  recoveryBody.resolve(JSON.stringify({ user: accountB }));
  await expect(signIn).rejects.toThrow("Sign-in failed");

  expect(apiClient.getCurrentUser()?.id).toBe("account-a");
  expect(apiClient.getVerifiedSessionIdentity()).toBeNull();
  expect(h.baseline()).toBe(baseline);
  jest.advanceTimersByTime(1_000);
  await flushSessionWork();
  await h.ready();
  expect(sessionReads).toBe(3);
  expect(apiClient.getCurrentUser()?.id).toBe("account-b");
  expect(apiClient.getVerifiedSessionIdentity()).not.toBeNull();
});

test("a session read started during sign-in cannot restore the previous browser account afterwards", async () => {
  const readingAuth = Promise.withResolvers<void>();
  const authBody = Promise.withResolvers<string>();
  let sessionReads = 0;
  let cloud = "a";
  setCloudApiFetchTransport(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/auth/sign-in/email") return { ok: true, status: 200, headers: new Headers(),
      text: () => { readingAuth.resolve(); return authBody.promise; } };
    if (path === "/auth/get-session") {
      sessionReads += 1;
      return Response.json({ user: accountA });
    }
    return Response.json({ snapshot: snapshot(cloud), revision: cloud === "a" ? 10 : 2, updatedAt: null });
  });
  const h = sessionHarness(true);
  await h.controller.requestSync();
  const signIn = apiClient.signIn("b@example.invalid", "unused");
  await readingAuth.promise;
  await expect(apiClient.getSession()).resolves.toMatchObject({ id: "account-a" });
  expect(sessionReads).toBe(0);
  expect(apiClient.getVerifiedSessionIdentity()).toBeNull();
  cloud = "b";
  authBody.resolve(JSON.stringify({ user: accountB }));
  await signIn;
  await h.ready();

  expect(apiClient.getCurrentUser()?.id).toBe("account-b");
  expect(h.local()).toEqual({ account: "b" });
  expect(h.controller.getStatus().revision).toBe(2);
});

for (const operation of ["sign-in", "sign-up", "sign-out"] as const) {
  test.each(["success", "failure"])(`a late ${operation} %s cannot replace an adopted device session`, async (outcome) => {
    const readingBody = Promise.withResolvers<void>();
    const authBody = Promise.withResolvers<string>();
    let cloud = "a";
    let sessionChecks = 0;
    const pushes: unknown[] = [];
    setCloudApiFetchTransport(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/auth/get-session") { sessionChecks += 1; return Response.json({ user: accountA }); }
      if (path.startsWith("/auth/")) return {
        ok: outcome === "success", status: outcome === "success" ? 200 : 401,
        headers: new Headers({ "set-cookie": "gloomberb.session_token=email-token-a; Path=/; HttpOnly" }),
        text: () => { readingBody.resolve(); return authBody.promise; },
      };
      if (init?.method === "PUT") {
        pushes.push(JSON.parse(String(init.body)));
        return Response.json({ revision: 3, updatedAt: "2026-10-25T00:00:00.000Z" });
      }
      return Response.json({ snapshot: snapshot(cloud), revision: cloud === "a" ? 10 : 2, updatedAt: null });
    });
    const h = sessionHarness(false);
    await h.controller.requestSync();
    const chat = new ChatController();
    cleanups.push(() => chat.dispose());
    const pending = operation === "sign-in" ? apiClient.signIn("a@example.invalid", "unused")
      : operation === "sign-up" ? apiClient.signUp("a@example.invalid", "account-a", "Account A", "unused")
      : apiClient.signOut();
    await readingBody.promise;
    cloud = "b";
    chat.adoptSession("device-token-b", accountB);
    authBody.resolve(JSON.stringify(outcome === "success" ? { user: accountA } : { message: "Rejected" }));
    await expect(pending).rejects.toThrow();
    await h.ready();

    expect(apiClient.getCurrentUser()?.id).toBe("account-b");
    expect(apiClient.getSessionToken()).toBe("device-token-b");
    expect(apiClient.getVerifiedSessionIdentity()).not.toBeNull();
    expect(sessionChecks).toBe(0);
    expect(h.local()).toEqual({ account: "b" });
    expect(h.controller.getStatus().revision).toBe(2);
    expect(pushes).toEqual([]);
  });
}

test("a tolerated native null-session response preserves the same account's sync state", async () => {
  installTestWebSocket();
  setCloudApiFetchTransport(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/auth/get-session") return Response.json({ user: null });
    if (path === "/chat/state") return Response.json({ channels: [], channelStates: [], notifications: [], onlineCount: 0 });
    return Response.json({ snapshot: snapshot("a"), revision: 10, updatedAt: null });
  });
  const h = sessionHarness(false);
  const chat = new ChatController();
  cleanups.push(() => chat.dispose());
  chat.adoptSession("token-a", accountA);
  await h.controller.requestSync();
  const baseline = h.baseline();
  const memos = h.memos();
  await chat.refreshSession();
  await h.ready();

  expect(apiClient.getCurrentUser()?.id).toBe("account-a");
  expect(apiClient.getSessionToken()).toBe("token-a");
  expect(apiClient.getVerifiedSessionIdentity()).not.toBeNull();
  expect(h.baseline()).toBe(baseline);
  expect(h.memos()).toBe(memos);
  expect(h.controller.getStatus().revision).toBe(10);
});

test("a delayed verification email cannot adopt its old user with a device session's token", async () => {
  const sendingVerification = Promise.withResolvers<void>();
  const verificationResponse = Promise.withResolvers<Response>();
  let cloud = "a";
  let sessionChecks = 0;
  setCloudApiFetchTransport(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/auth/sign-in/email") return Response.json({ user: { ...accountA, emailVerified: false } });
    if (path === "/cloud/auth/send-verification") { sendingVerification.resolve(); return verificationResponse.promise; }
    if (path === "/auth/get-session") { sessionChecks += 1; return Response.json({ user: accountB }); }
    return Response.json({ snapshot: snapshot(cloud), revision: cloud === "a" ? 10 : 2, updatedAt: null });
  });
  const h = sessionHarness(false);
  await h.controller.requestSync();
  const chat = new ChatController();
  const previousOwner = accountSession;
  registerAccountSession(chat);
  cleanups.push(() => { registerAccountSession(previousOwner); chat.dispose(); });
  const pending = performEmailAuth("login", "a@example.invalid", "unused");
  await sendingVerification.promise;
  cloud = "b";
  chat.adoptSession("device-token-b", accountB);
  await h.ready();
  const baseline = h.baseline();
  verificationResponse.resolve(Response.json({ sent: true }));
  await expect(pending).rejects.toThrow();

  expect(apiClient.getCurrentUser()?.id).toBe("account-b");
  expect(apiClient.getSessionToken()).toBe("device-token-b");
  expect(h.local()).toEqual({ account: "b" });
  expect(h.baseline()).toBe(baseline);
  expect(sessionChecks).toBe(0);
});

test("a queued email sign-in still runs after an intentional sign-out clears the credential", async () => {
  const signOutResponse = Promise.withResolvers<Response>();
  const requested: string[] = [];
  setCloudApiFetchTransport(async (url) => {
    const path = new URL(String(url)).pathname;
    requested.push(path);
    return path === "/auth/sign-out" ? signOutResponse.promise : Response.json({ user: accountB }, {
      headers: { "set-cookie": "gloomberb.session_token=token-b; Path=/; HttpOnly" },
    });
  });
  apiClient.setSessionToken("token-a");
  apiClient.restoreCachedUser(accountA);
  const signOut = apiClient.signOut();
  const signIn = apiClient.signIn("b@example.invalid", "unused");
  expect(requested).toEqual(["/auth/sign-out"]);
  signOutResponse.resolve(Response.json({}));
  await Promise.all([signOut, signIn]);

  expect(requested).toEqual(["/auth/sign-out", "/auth/sign-in/email"]);
  expect(apiClient.getCurrentUser()?.id).toBe("account-b");
  expect(apiClient.getSessionToken()).toBe("token-b");
  expect(apiClient.getVerifiedSessionIdentity()).not.toBeNull();
});

test.each([["native", false], ["browser", true]] as const)("a failed sign-in queued behind sign-out revalidates automatically (%s)", async (_surface, browser) => {
  jest.useFakeTimers();
  const signOutResponse = Promise.withResolvers<Response>();
  let online = false;
  let sessionChecks = 0;
  setCloudApiFetchTransport(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/auth/sign-out") return signOutResponse.promise;
    if (path === "/auth/sign-in/email") return { ok: true, status: 200,
      headers: new Headers(browser ? {} : { "set-cookie": "gloomberb.session_token=token-b; Path=/; HttpOnly" }),
      text: () => Promise.reject(new Error("Body interrupted")) };
    sessionChecks += 1;
    return online ? Response.json({ user: accountB }) : Response.json({ message: "Unavailable" }, { status: 503 });
  });
  apiClient.setCookieSessionMode(browser);
  if (!browser) apiClient.setSessionToken("token-a");
  apiClient.restoreCachedUser(accountA);
  const signOut = apiClient.signOut();
  const signIn = apiClient.signIn("b@example.invalid", "unused");
  signOutResponse.resolve(Response.json({}));
  await expect(signIn).rejects.toThrow("Body interrupted");
  await signOut;
  expect(sessionChecks).toBe(1);
  expect(apiClient.getVerifiedSessionIdentity()).toBeNull();
  online = true;
  jest.advanceTimersByTime(1_000);
  await flushSessionWork();

  expect(sessionChecks).toBe(2);
  expect(apiClient.getCurrentUser()?.id).toBe("account-b");
  expect(apiClient.getVerifiedSessionIdentity()).not.toBeNull();
});

test("failed native sign-in validates its replacement token after a null-session response", async () => {
  installTestWebSocket();
  let cloud = "a";
  let profileChecks = 0;
  setCloudApiFetchTransport(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/auth/sign-in/email") {
      cloud = "b";
      return { ok: true, status: 200,
        headers: new Headers({ "set-cookie": "gloomberb.session_token=token-b; Path=/; HttpOnly" }),
        text: () => Promise.reject(new Error("Body interrupted")) };
    }
    if (path === "/auth/get-session") return Response.json({ user: null });
    if (path === "/account/profile") { profileChecks += 1; return Response.json({ profile: accountB }); }
    if (path === "/chat/state") return Response.json({ channels: [], channelStates: [], notifications: [], onlineCount: 0 });
    return Response.json({ snapshot: snapshot(cloud), revision: cloud === "a" ? 10 : 2, updatedAt: null });
  });
  const h = sessionHarness(false);
  const chat = new ChatController();
  cleanups.push(() => chat.dispose());
  chat.adoptSession("token-a", accountA);
  await h.controller.requestSync();
  await expect(apiClient.signIn("b@example.invalid", "unused")).rejects.toThrow("Body interrupted");
  await h.ready();

  expect(profileChecks).toBe(1);
  expect(apiClient.getCurrentUser()?.id).toBe("account-b");
  expect(apiClient.getSessionToken()).toBe("token-b");
  expect(apiClient.getVerifiedSessionIdentity()).not.toBeNull();
  expect(h.local()).toEqual({ account: "b" });
  expect(h.controller.getStatus().revision).toBe(2);
});

test("restoring the same native credential during a null session check does not cancel a pending login", async () => {
  installTestWebSocket();
  const signInResponse = Promise.withResolvers<Response>();
  let cloud = "a";
  setCloudApiFetchTransport(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/auth/sign-in/email") return signInResponse.promise;
    if (path === "/auth/get-session") return Response.json({ user: null });
    if (path === "/chat/state") return Response.json({ channels: [], channelStates: [], notifications: [], onlineCount: 0 });
    return Response.json({ snapshot: snapshot(cloud), revision: cloud === "a" ? 10 : 2, updatedAt: null });
  });
  const h = sessionHarness(false);
  const chat = new ChatController();
  cleanups.push(() => chat.dispose());
  chat.adoptSession("token-a", accountA);
  await h.controller.requestSync();
  const baseline = h.baseline();
  const memos = h.memos();
  const signIn = apiClient.signIn("b@example.invalid", "unused");
  await chat.refreshSession();
  expect(apiClient.getCurrentUser()?.id).toBe("account-a");
  expect(h.baseline()).toBe(baseline);
  expect(h.memos()).toBe(memos);
  expect(h.controller.getStatus().revision).toBe(10);
  cloud = "b";
  signInResponse.resolve(Response.json({ user: accountB }, {
    headers: { "set-cookie": "gloomberb.session_token=token-b; Path=/; HttpOnly" },
  }));
  await expect(signIn).resolves.toMatchObject({ id: "account-b" });
  await h.ready();

  expect(apiClient.getSessionToken()).toBe("token-b");
  expect(h.local()).toEqual({ account: "b" });
  expect(h.controller.getStatus().revision).toBe(2);
});

test("a failed native session refresh cannot associate its new token with the old cached user", async () => {
  installTestWebSocket();
  let cloud = "a";
  let sessionChecks = 0;
  let profileChecks = 0;
  setCloudApiFetchTransport(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/auth/sign-in/email") {
      cloud = "b";
      return { ok: true, status: 200,
        headers: new Headers({ "set-cookie": "gloomberb.session_token=token-b; Path=/; HttpOnly" }),
        text: () => Promise.reject(new Error("Body interrupted")) };
    }
    if (path === "/auth/get-session") {
      sessionChecks += 1;
      return sessionChecks <= 2 ? Response.json({ message: "Unavailable" }, { status: 503 }) : Response.json({ user: null });
    }
    if (path === "/account/profile") { profileChecks += 1; return Response.json({ profile: accountB }); }
    if (path === "/chat/state") return Response.json({ channels: [], channelStates: [], notifications: [], onlineCount: 0 });
    return Response.json({ snapshot: snapshot(cloud), revision: cloud === "a" ? 10 : 2, updatedAt: null });
  });
  const h = sessionHarness(false);
  const chat = new ChatController();
  cleanups.push(() => chat.dispose());
  chat.adoptSession("token-a", accountA);
  await h.controller.requestSync();
  await expect(apiClient.signIn("b@example.invalid", "unused")).rejects.toThrow("Body interrupted");
  await expect(chat.refreshSession()).rejects.toThrow("Unavailable");
  expect(apiClient.getVerifiedSessionIdentity()).toBeNull();
  await chat.refreshSession();
  await h.ready();

  expect(sessionChecks).toBe(3);
  expect(profileChecks).toBe(1);
  expect(apiClient.getCurrentUser()?.id).toBe("account-b");
  expect(apiClient.getSessionToken()).toBe("token-b");
  expect(apiClient.getVerifiedSessionIdentity()).not.toBeNull();
  expect(h.local()).toEqual({ account: "b" });
  expect(h.controller.getStatus().revision).toBe(2);
});

test("automatic native session recovery validates a replacement token after a null-session response", async () => {
  jest.useFakeTimers();
  installTestWebSocket();
  let cloud = "a";
  let sessionChecks = 0;
  let profileChecks = 0;
  setCloudApiFetchTransport(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/auth/sign-in/email") {
      cloud = "b";
      return { ok: true, status: 200,
        headers: new Headers({ "set-cookie": "gloomberb.session_token=token-b; Path=/; HttpOnly" }),
        text: () => Promise.reject(new Error("Body interrupted")) };
    }
    if (path === "/auth/get-session") {
      sessionChecks += 1;
      return sessionChecks <= 2 ? Response.json({ message: "Unavailable" }, { status: 503 }) : Response.json({ user: null });
    }
    if (path === "/account/profile") { profileChecks += 1; return Response.json({ profile: accountB }); }
    if (path === "/chat/state") return Response.json({ channels: [], channelStates: [], notifications: [], onlineCount: 0 });
    return Response.json({ snapshot: snapshot(cloud), revision: cloud === "a" ? 10 : 2, updatedAt: null });
  });
  const h = sessionHarness(false);
  const chat = new ChatController();
  cleanups.push(() => chat.dispose());
  chat.adoptSession("token-a", accountA);
  await h.controller.requestSync();
  await expect(apiClient.signIn("b@example.invalid", "unused")).rejects.toThrow("Body interrupted");
  jest.advanceTimersByTime(1_000);
  await flushSessionWork();
  expect(apiClient.getVerifiedSessionIdentity()).toBeNull();
  jest.advanceTimersByTime(2_000);
  await flushSessionWork();
  await h.ready();

  expect(sessionChecks).toBe(3);
  expect(profileChecks).toBe(1);
  expect(apiClient.getCurrentUser()?.id).toBe("account-b");
  expect(apiClient.getSessionToken()).toBe("token-b");
  expect(apiClient.getVerifiedSessionIdentity()).not.toBeNull();
  expect(h.local()).toEqual({ account: "b" });
  expect(h.controller.getStatus().revision).toBe(2);
});

test.each(["recover", "expired", "device adoption"] as const)("native recovery profile validation handles %s without reviving stale credentials", async (outcome) => {
  jest.useFakeTimers();
  const readingProfile = Promise.withResolvers<void>();
  const firstProfile = Promise.withResolvers<Response>();
  let sessionChecks = 0;
  let profileChecks = 0;
  setCloudApiFetchTransport(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/auth/sign-in/email") return { ok: true, status: 200,
      headers: new Headers({ "set-cookie": "gloomberb.session_token=token-b; Path=/; HttpOnly" }),
      text: () => Promise.reject(new Error("Body interrupted")) };
    if (path === "/auth/get-session") { sessionChecks += 1; return Response.json({ user: null }); }
    profileChecks += 1;
    if (profileChecks > 1) return Response.json({ profile: accountB });
    readingProfile.resolve();
    return firstProfile.promise;
  });
  apiClient.setSessionToken("token-a");
  apiClient.restoreCachedUser(accountA);
  const signIn = apiClient.signIn("b@example.invalid", "unused");
  await readingProfile.promise;
  expect(apiClient.getVerifiedSessionIdentity()).toBeNull();
  if (outcome === "device adoption") {
    apiClient.setSessionToken("device-token-a");
    apiClient.restoreCachedUser(accountA);
    firstProfile.resolve(Response.json({ profile: accountB }, {
      headers: { "set-cookie": "gloomberb.session_token=retired-token-b; Path=/; HttpOnly" },
    }));
  } else firstProfile.resolve(Response.json({ message: "Unavailable" }, { status: outcome === "expired" ? 401 : 503 }));
  await expect(signIn).rejects.toThrow("Body interrupted");
  if (outcome === "recover") {
    expect(apiClient.getVerifiedSessionIdentity()).toBeNull();
    jest.advanceTimersByTime(1_000);
    await flushSessionWork();
  }
  jest.advanceTimersByTime(60_000);
  await flushSessionWork();

  expect(sessionChecks).toBe(outcome === "recover" ? 2 : 1);
  expect(profileChecks).toBe(outcome === "recover" ? 2 : 1);
  expect(apiClient.getSessionToken()).toBe(outcome === "expired" ? null : outcome === "recover" ? "token-b" : "device-token-a");
  expect(apiClient.getCurrentUser()?.id ?? null).toBe(outcome === "expired" ? null : outcome === "recover" ? "account-b" : "account-a");
  if (outcome === "expired") expect(apiClient.getVerifiedSessionIdentity()).toBeNull();
  else expect(apiClient.getVerifiedSessionIdentity()).not.toBeNull();
});

describe("how a session ended", () => {
  const line = { mode: "login", placement: "session-ended", reason: "You were signed out. Your lists and layouts are saved." };
  const visitorSymbols = defaultWatchlistTickers("watchlist").map(({ ticker }) => ticker).sort();
  type Surface = "native" | "browser";
  const surfaces = ["native", "browser"] as const;

  const drawnChat = (layout: LayoutConfig, channelId: string): LayoutConfig => ({ ...layout, instances: layout.instances.map((pane) => (
    pane.paneId === "chat" ? { ...pane, title: `#${channelId}`, settings: { ...pane.settings, channelId } } : pane
  )) });

  /** One install of the app and the server it signs in to. */
  function install(surface: Surface) {
    const persistence = new AppPersistence(":memory:");
    const chatStorage = new MemoryPluginPersistence();
    const tickerRepository = new TickerRepository(persistence.tickers);
    const workspaces = createAccountWorkspaceStore(persistence.pluginState);
    const server = {
      session: accountA as AuthUser | null,
      /** Answers in place of the server, whatever is asked. */
      down: null as ((path: string) => Response | Promise<Response> | null) | null,
      asked: [] as string[],
      cloud: new Map<string, { snapshot: SyncSnapshot | null; revision: number }>([
        ["account-a", { snapshot: null, revision: 0 }],
        ["account-b", { snapshot: null, revision: 0 }],
      ]),
    };
    let state = createInitialState(createDefaultConfig(":memory:"));
    let quit = () => {};
    let work = Promise.resolve();
    installTestWebSocket();
    setCloudApiFetchTransport(async (url, init) => {
      const path = new URL(String(url)).pathname;
      server.asked.push(`${init?.method ?? "GET"} ${path}`);
      // Stops an app that asks in circles, so that its test fails on the count instead of never ending.
      if (server.asked.length > 1_000) return Response.json({ message: "Asked too often" }, { status: 500 });
      const instead = server.down?.(path);
      if (instead) return instead;
      const user = surface === "browser" || new Headers(init?.headers).has("cookie") ? server.session : null;
      const answer = (body: unknown) => user ? Response.json(body) : Response.json({ message: "Unauthorized" }, { status: 401 });
      if (path === "/auth/sign-up/email" || path === "/auth/sign-in/email") {
        server.session = accountB;
        return Response.json({ user: accountB }, { headers: { "set-cookie": "gloomberb.session_token=token-account-b; Path=/" } });
      }
      if (path === "/auth/sign-out") { server.session = null; return Response.json({ success: true }); }
      if (path === "/auth/get-session") return Response.json(user ? { user } : null);
      if (path === "/account/profile") return answer({ profile: user });
      if (path === "/chat/state") return answer({ channels: [], channelStates: [], notifications: [], onlineCount: 0 });
      if (path === "/account" && init?.method === "DELETE") { server.session = null; return answer({ deleted: true }); }
      if (path !== "/sync/snapshot" || !user) return answer({});
      const cloud = server.cloud.get(user.id)!;
      if (init?.method !== "PUT") return Response.json({ ...cloud, updatedAt: null });
      server.cloud.set(user.id, { snapshot: JSON.parse(String(init.body)).snapshot, revision: cloud.revision + 1 });
      return Response.json({ revision: cloud.revision + 1, updatedAt: null });
    });
    const asked: unknown[] = [];
    const app = {
      server, workspaces, asked,
      ends: () => createSessionEndStore(persistence.pluginState),
      config: () => state.config,
      theme: () => state.config.theme,
      dispatch: (action: AppAction) => { state = appReducer(state, action); },
      /** Leaves this install as an earlier release did once the session was gone: empty panes, and no word of it. */
      async leftByEarlierRelease() {
        const history = { baseline: {}, memos: {} };
        const workspace = { config: workspaceConfig(state.config), tickers: [...state.tickers.values()], ...history };
        await workspaces.begin(null, { accountId: "account-a", workspace });
        await workspaces.finish(null, history);
        persistence.pluginState.delete("core.sync", "session-end");
        chatStorage.deleteState("session");
        server.session = null;
        await app.empty();
      },
      forgetOwner: () => persistence.pluginState.delete("core.sync", "account"),
      async empty() {
        for (const symbol of state.tickers.keys()) await tickerRepository.deleteTicker(symbol);
        const blank = createDefaultConfig(":memory:");
        // The chat notes the channel it is on once it is drawn.
        const drawn = drawnChat(blank.layout, "everyone");
        state = createInitialState({
          ...blank, portfolios: [], watchlists: [], onboardingComplete: true, layout: drawn,
          layouts: blank.layouts.map((tab, index) => index === 0 ? { ...tab, layout: drawn } : tab),
          pluginConfig: { "gloomberb-cloud": { lastChatChannelId: "everyone" } },
        });
      },
      setTheme: (theme: string) => { state = appReducer(state, { type: "SET_THEME", theme }); },
      symbols: () => [...state.tickers.keys()].sort(),
      add: async (symbol: string) => {
        const ticker = createTestTicker(symbol, symbol, { watchlists: ["watchlist"] });
        await tickerRepository.saveTicker(ticker);
        state = { ...state, tickers: new Map([...state.tickers, [symbol, ticker]]) };
      },
      /** Closes the app and opens it again. `interrupted` closes it once more in the middle of changing workspaces. */
      async open({ interrupted = false, lostToken = false } = {}) {
        quit();
        apiClient.dispose();
        apiClient.setSessionToken(null);
        apiClient.setCookieSessionMode(surface === "browser");
        const controller = new CloudSyncController();
        const chat = new ChatController({ bindComposerToApiSession: surface === "browser" });
        const previousOwner = accountSession;
        registerAccountSession(chat);
        if (lostToken) chatStorage.deleteState("session");
        chat.attachPersistence(chatStorage);
        if (surface === "browser") apiClient.waitForCookieIdentity();
        const stopFollowing = followSessionEnd(persistence.pluginState, true);
        const run = (force: boolean) => { work = work.then(() => controller.requestSync({ reason: "session-verified", force })); };
        controller.setRuntime({
          getState: () => state, dispatch: (action) => { state = appReducer(state, action); }, tickerRepository,
          baselineStore: createSyncBaselineStore(persistence.pluginState), sessionEnds: app.ends(),
          workspaceStore: interrupted ? { ...workspaces, finish: async () => { throw new Error("Closed"); } } : workspaces,
          getSessionIdentity: () => apiClient.getVerifiedSessionIdentity(), getAccountId: getWorkspaceAccountId,
          getContributors: () => [coreConfigSyncContributor, coreCollectionsSyncContributor].map((contributor) => ({ pluginId: "core", contributor })),
          getTransport: () => ({ pluginId: "core", transport: cloudSyncTransport }),
        });
        const stopVerification = subscribeToCloudVerification(apiClient, () => run(true),
          (accountId) => controller.resetAccount(accountId), () => controller.retireSession());
        const stopUser = apiClient.subscribeCurrentUser(() => { if (apiClient.getCurrentUser() === null) run(false); });
        quit = () => {
          quit = () => {};
          for (const stop of [stopUser, stopVerification, stopFollowing]) stop();
          controller.clearRuntime();
          registerAccountSession(previousOwner);
          chat.dispose();
        };
        app.live = async (seconds) => {
          for (let passed = 0; passed < seconds; passed += 15) {
            jest.advanceTimersByTime(15_000);
            run(false);
            await app.rest();
          }
        };
        app.sync = async () => {
          run(false);
          // A refused sync has the session asked about after it.
          for (let turn = 0; turn < 5; turn += 1) {
            await new Promise((resolve) => setTimeout(resolve, 0));
            await app.settle();
          }
        };
        app.check = async () => {
          const checked = chat.refreshSession().catch(() => {}).then(async () => {
            run(false);
            await app.settle();
          });
          // A server that never answers leaves the check running.
          await Promise.race([checked, new Promise((resolve) => setTimeout(resolve, 100))]);
        };
        await app.check();
      },
      /** Asks the server about the session, as the app does while it is open, and carries out what follows. */
      check: async () => {},
      /** The app's own poll of the cloud. */
      sync: async () => {},
      /** The app left open, on fake timers: it polls every 15 seconds, and what each poll leads to is carried out. */
      live: async (_seconds: number) => {},
      /** Until nothing more is asked. */
      rest: async () => {
        for (let before = -1; before !== server.asked.length;) { before = server.asked.length; await app.settle(); }
      },
      settle: async () => { await flushSessionWork(); await work; },
      /** What the person is shown now. */
      notice: () => {
        const before = asked.length;
        tellSessionEnded(app.ends(), (request) => asked.push(request) > 0, () => false);
        return asked[before] ?? null;
      },
      signIn: async (account: AuthUser) => {
        server.session = account;
        if (surface === "browser") await apiClient.getSession();
        else accountSession.adoptSession(`token-${account.id}`, account);
        await app.settle();
      },
    };
    cleanups.push(() => { quit(); persistence.close(); setHadAccount(false); });
    if (surface === "native") chatStorage.setState("session", { sessionToken: "token-account-a", user: accountA });
    return app;
  }

  /** An install with account A signed in and its own ticker and theme synced. */
  async function signedIn(surface: Surface) {
    const app = install(surface);
    await app.open();
    await app.add("KO");
    app.setTheme("green");
    await app.check();
    expect({ owner: app.workspaces.owner(), notice: app.notice(), actions: walls() }).toEqual({ owner: "account-a", notice: null, actions: ["login", "signup"] });
    return app;
  }
  const walls = () => accountActions(isReturningInstall());
  const pushed = (app: ReturnType<typeof install>, account: string) => {
    const contributors = app.server.cloud.get(account)!.snapshot?.contributors;
    return {
      theme: (contributors?.["core.config"]?.payload as { theme: string }).theme,
      symbols: (contributors?.["core.collections"]?.payload as { tickers: Array<{ ticker: string }> }).tickers.map(({ ticker }) => ticker),
    };
  };
  const unavailable = (status: number) => () => Response.json({ message: "Unavailable" }, { status });

  // Separate session state, sharing only the account action the desktop bridge relays to the main window.
  function deletionWindow(answer?: Promise<void>) {
    const state = { user: accountA, token: "token-account-a", outcome: "signed-in" as SessionOutcome, sent: 0, loseReply: false };
    const popout = new CloudAuthApi({
      getCurrentUser: () => state.user,
      getSessionToken: () => state.token,
      hasSessionCredential: () => true,
      isCookieSessionMode: () => false,
      getSessionOutcome: () => state.outcome,
      noteSessionOutcome: value => { state.outcome = value; },
      setSessionToken: () => {}, setCurrentUser: () => {}, updateCurrentUser: () => {}, requireCapturedSession: () => {},
      request: async (path, init) => {
        state.sent++;
        expect([path, init?.method]).toEqual(["/account", "DELETE"]);
        expect(apiClient.getSessionOutcome()).toBe("account-deleted");
        await answer;
        if (state.loseReply) throw new TypeError("Lost response");
        throw new ApiRequestError("Wrong password", 403);
      },
    });
    return { state, popout, outcomes: () => [state.outcome, apiClient.getSessionOutcome()] };
  }

  test.each(["before recording", "after recording", "credential changed"])(
    "a pop-out that cannot send deletion (%s) restores both windows, including on a refused retry", async failure => {
      const { state, popout, outcomes } = deletionWindow();
      const interrupt = () => onAccountAction(({ kind }) => {
        if (kind !== "deleting") return;
        if (failure === "credential changed") state.token = "replacement";
        else throw new Error("Handoff failed");
      });
      const before = failure === "before recording" && interrupt();
      const app = await signedIn("native");
      const stop = before || interrupt();
      cleanups.push(stop);
      await expect(popout.deleteAccount()).rejects.toThrow(failure === "credential changed" ? "Another sign-in" : "Handoff failed");
      expect(state.sent).toBe(0);
      expect(outcomes()).toEqual(["signed-in", "signed-in"]);
      stop();
      await expect(popout.deleteAccount()).rejects.toThrow("Wrong password");
      expect(state.sent).toBe(1);
      expect(outcomes()).toEqual(["signed-in", "signed-in"]);
      app.server.session = null;
      await app.check();
      expect(app.notice()).toEqual(line);
    },
  );

  test.each(["first", "second"])("overlapping pop-out refusals restore the main window when the %s replies first", async order => {
    const app = await signedIn("native");
    const answers = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const windows = answers.map(answer => deletionWindow(answer.promise));
    const requests = windows.map(({ popout }) => popout.deleteAccount().catch((error: Error) => error.message));
    const early = order === "first" ? 0 : 1;
    const late = 1 - early;
    answers[early]!.resolve();
    expect(await requests[early]).toBe("Wrong password");
    expect(windows[late]!.state.sent).toBe(1);
    expect(windows[early]!.outcomes()).toEqual(["signed-in", "account-deleted"]);
    answers[late]!.resolve();
    expect(await requests[late]).toBe("Wrong password");
    expect(windows[late]!.outcomes()).toEqual(["signed-in", "signed-in"]);
    app.server.session = null;
    await app.check();
    expect(app.notice()).toEqual(line);
  });

  test("a late handoff cannot reinstate an unsent deletion or cancel another account's request", async () => {
    await signedIn("native");
    const action = { accountId: accountA.id, requestId: "late" };
    await reportAccountAction({ ...action, kind: "refused" });
    await reportAccountAction({ ...action, kind: "deleting" });
    expect(apiClient.getSessionOutcome()).toBe("signed-in");
    const pending = { accountId: accountA.id, requestId: "pending" };
    await reportAccountAction({ ...pending, kind: "deleting" });
    await reportAccountAction({ ...pending, kind: "refused", accountId: accountB.id });
    await reportAccountAction({ ...action, kind: "deleting" });
    expect(apiClient.getSessionOutcome()).toBe("account-deleted");
    await reportAccountAction({ ...pending, kind: "refused" });
    expect(apiClient.getSessionOutcome()).toBe("signed-in");
  });

  test("a second pop-out's refusal leaves an earlier unanswered DELETE recorded", async () => {
    await signedIn("native");
    const first = deletionWindow();
    first.state.loseReply = true;
    await expect(first.popout.deleteAccount()).rejects.toThrow("Lost response");
    const second = deletionWindow();
    await expect(second.popout.deleteAccount()).rejects.toThrow("Wrong password");
    expect(second.outcomes()).toEqual(["signed-in", "account-deleted"]);
  });

  test("a failed handoff cannot undo an earlier unanswered DELETE from this or another pop-out", async () => {
    let offline = false;
    cleanups.push(onAccountAction(({ kind }) => {
      if (offline && kind === "deleting") throw new Error("Handoff failed");
    }));
    const app = await signedIn("native");
    const first = deletionWindow();
    first.state.loseReply = true;
    await expect(first.popout.deleteAccount()).rejects.toThrow("Lost response");
    offline = true;
    await expect(first.popout.deleteAccount()).rejects.toThrow("Handoff failed");
    expect(first.state.sent).toBe(1);
    expect(first.outcomes()).toEqual(["account-deleted", "account-deleted"]);
    const second = deletionWindow();
    await expect(second.popout.deleteAccount()).rejects.toThrow("Handoff failed");
    expect(second.state.sent).toBe(0);
    expect(second.outcomes()).toEqual(["signed-in", "account-deleted"]);
    app.server.session = null;
    await app.check();
    expect(app.notice()).toBeNull();
  });

  test("a cancelled deletion cannot change another account's outcome", async () => {
    await signedIn("native");
    const { state, popout, outcomes } = deletionWindow();
    cleanups.push(onAccountAction(({ kind }) => {
      if (kind === "deleting") state.user = accountB;
    }));
    await expect(popout.deleteAccount()).rejects.toThrow("Another sign-in");
    expect(state.sent).toBe(0);
    expect(outcomes()).toEqual(["account-deleted", "signed-in"]);
  });

  test("a pop-out loses the deletion response and closes before the main window finds the session gone", async () => {
    const app = await signedIn("native");
    const { popout, state } = deletionWindow();
    state.loseReply = true;
    await expect(popout.deleteAccount()).rejects.toThrow("Lost response");
    app.server.session = null;
    await app.check();
    expect(app.workspaces.owner()).toBeNull();
    expect(app.notice()).toBeNull();
    await app.open();
    expect(app.notice()).toBeNull();
  });

  describe.each(surfaces)("%s", (surface) => {
    test.each([false, true])("a confirmed signup after sign-out gets fresh lists in Research (interrupted: %s)", async interrupted => {
      const app = await signedIn(surface);
      app.server.session = null;
      await app.open();
      await app.add("TSM");
      app.setTheme("green");
      if (interrupted) await app.open({ interrupted: true });
      await apiClient.signUp("b@example.invalid", "account-b", "Account B", "unused");
      if (surface === "native") accountSession.adoptSession("token-account-b", accountB);
      await app.settle();
      if (interrupted) {
        expect(app.workspaces.pending()).toEqual({ accountId: accountB.id });
        expect(app.server.cloud.get(accountB.id)?.revision).toBe(0);
        await app.open();
      }
      for (const check of [app.check, app.open]) {
        await check();
        expect(app.workspaces.owner()).toBe(accountB.id);
        expect(app.config().layouts[app.config().activeLayoutIndex]?.name).toBe("Research");
        expect(app.config().watchlists.length).toBeGreaterThan(0);
        expect(app.symbols()).toEqual(visitorSymbols);
        expect(pushed(app, accountB.id).symbols.sort()).toEqual(visitorSymbols);
        expect(pushed(app, accountB.id).theme).toBe(createDefaultConfig("").theme);
        expect(pushed(app, accountA.id).symbols).toEqual(["KO"]);
      }
    });

    test("a signup refused as a duplicate, then a login without a local archive, gets no starter", async () => {
      const app = await signedIn(surface);
      app.server.session = null;
      await app.open();
      await app.add("TSM");
      app.server.down = path => path === "/auth/sign-up/email"
        ? Response.json({ message: "User already exists" }, { status: 422 }) : null;
      await expect(apiClient.signUp("b@example.invalid", "account-b", "Account B", "unused")).rejects.toThrow();
      await apiClient.signIn("b@example.invalid", "unused");
      await app.check();
      expect(app.workspaces.owner()).toBe(accountB.id);
      expect(app.config().watchlists).toEqual([]);
      expect(pushed(app, accountB.id).symbols).toEqual([]);
    });

    test.each(["at launch", "found by a session check", "found by a sync"])("by itself, %s: said once, over a visitor's workspace, and everything is back on signing in", async (when) => {
      const app = await signedIn(surface);
      const end = async () => {
        app.server.session = null;
        await (when === "at launch" ? app.open() : when === "found by a sync" ? app.sync() : app.check());
        expect(app.workspaces.owner()).toBeNull();
        expect({ symbols: app.symbols(), theme: app.theme() }).toEqual({ symbols: visitorSymbols, theme: createDefaultConfig("").theme });
      };
      await end();
      expect(app.notice()).toEqual(line);
      expect(app.notice()).toBeNull();
      await app.open();
      expect(app.notice()).toBeNull();
      expect(walls()).toEqual(["login", "signup"]);

      // Nothing done while signed out reaches the account.
      await app.add("TSM");
      await app.signIn(accountA);
      expect({ owner: app.workspaces.owner(), symbols: app.symbols(), theme: app.theme() }).toEqual({ owner: "account-a", symbols: ["KO"], theme: "green" });
      expect(pushed(app, "account-a")).toEqual({ symbols: ["KO"], theme: "green" });

      await end();
      expect(app.notice()).toEqual(line);
    });

    test("by itself, then another account signs in: neither the first account's workspace nor the visitor's follows", async () => {
      const app = await signedIn(surface);
      app.server.session = null;
      await app.open();
      await app.add("TSM");
      await app.signIn(accountB);
      await app.check();
      expect(app.workspaces.owner()).toBe("account-b");
      expect(app.symbols()).toEqual([]);
      expect(pushed(app, "account-b")).toEqual({ symbols: [], theme: createDefaultConfig("").theme });
      expect(app.notice()).toBeNull();
      expect(pushed(app, "account-a")).toEqual({ symbols: ["KO"], theme: "green" });
    });

    test("by itself, with the app closed in the middle of putting the workspace away: said once it is away", async () => {
      const app = await signedIn(surface);
      app.server.session = null;
      await app.open({ interrupted: true });
      expect(app.workspaces.pending()).toEqual({ accountId: null });
      await app.open();
      expect({ owner: app.workspaces.owner(), symbols: app.symbols(), notice: app.notice() }).toEqual({ owner: null, symbols: visitorSymbols, notice: line });
      await app.signIn(accountA);
      expect({ symbols: app.symbols(), theme: app.theme() }).toEqual({ symbols: ["KO"], theme: "green" });
    });

    const logOuts: Record<string, (app: ReturnType<typeof install>) => Promise<unknown>> = {
      "Log out": () => apiClient.signOut(),
      "Log out whose request the server failed": (app) => {
        app.server.down = (path) => path === "/auth/sign-out" ? unavailable(503)() : null;
        return expect(apiClient.signOut()).rejects.toThrow();
      },
      "Log out made offline": (app) => {
        app.server.down = () => Promise.reject(new TypeError("Failed to fetch"));
        return expect(apiClient.signOut()).rejects.toThrow();
      },
      "Log out after a deletion the server failed": async (app) => {
        app.server.down = (path) => path === "/account" ? unavailable(503)() : null;
        await expect(apiClient.deleteAccount()).rejects.toThrow();
        await apiClient.signOut();
      },
      "Log out after a deletion asked for offline": async (app) => {
        app.server.down = (path) => path === "/account" ? Promise.reject(new TypeError("Failed to fetch")) : null;
        await expect(apiClient.deleteAccount()).rejects.toThrow();
        await apiClient.signOut();
      },
      "Log out before the server refused a deletion": async (app) => {
        const answer = Promise.withResolvers<Response>();
        app.server.down = (path) => path === "/account" ? answer.promise : null;
        const refused = apiClient.deleteAccount("wrong").catch((error: Error) => error.message);
        const loggedOut = apiClient.signOut();
        answer.resolve(Response.json({ message: "Wrong password" }, { status: 403 }));
        expect(await refused).toBe("Wrong password");
        await loggedOut;
      },
      "Log out in another window": async () => applyExternalAccountSession(null, null, "log-out"),
      "Log out in another window that does not say so": async () => applyExternalAccountSession(null, null),
    };
    test.each(Object.keys(logOuts))("%s says nothing, and still opens a visitor's workspace with Log in first", async (how) => {
      const app = await signedIn(surface);
      await logOuts[how]!(app);
      await app.settle();
      expect({ owner: app.workspaces.owner(), symbols: app.symbols(), notice: app.notice() }).toEqual({ owner: null, symbols: visitorSymbols, notice: null });
      // The server agrees from the next launch on that there is no session.
      app.server.down = null;
      app.server.session = null;
      await app.open();
      expect({ owner: app.workspaces.owner(), notice: app.notice(), actions: walls() }).toEqual({ owner: null, notice: null, actions: ["login", "signup"] });
    });

    const deletions: Record<string, (app: ReturnType<typeof install>) => Promise<unknown>> = {
      "deleted": () => apiClient.deleteAccount(),
      "deleted in another window": async () => applyExternalAccountSession(null, null, "account-deleted"),
      "deleted by a request that got no answer": async (app) => {
        app.server.down = (path) => {
          if (path === "/account") app.server.session = null;
          return path === "/account" ? Promise.reject(new TypeError("Failed to fetch")) : null;
        };
        await expect(apiClient.deleteAccount()).rejects.toThrow();
        // Asked again, the server only knows that nobody is signed in.
        app.server.down = null;
        await expect(apiClient.deleteAccount()).rejects.toThrow("Unauthorized");
      },
      "deleted, as the server says": async (app) => {
        app.server.down = (path) => path === "/auth/get-session" ? Response.json({ message: "Account deleted" }, { status: 401 }) : null;
        await app.check();
      },
    };
    test.each(Object.keys(deletions))("an account %s never reads as saved", async (how) => {
      const app = await signedIn(surface);
      await deletions[how]!(app);
      app.server.session = null;
      for (const next of [app.check, app.open]) {
        await next();
        expect({ owner: app.workspaces.owner(), notice: app.notice(), actions: walls() }).toEqual({ owner: null, notice: null, actions: ["signup", "login"] });
      }
    });

    test("an account the server would not delete, whose session ends later, is still saved", async () => {
      const app = await signedIn(surface);
      app.server.down = (path) => path === "/account" ? Response.json({ message: "Wrong password" }, { status: 403 }) : null;
      await expect(apiClient.deleteAccount("wrong")).rejects.toThrow("Wrong password");
      app.server.down = null;
      app.server.session = null;
      await app.check();
      expect(app.notice()).toEqual(line);
    });

    const outages: Record<string, () => Response | Promise<Response>> = {
      "500": unavailable(500), "503": unavailable(503), "429": unavailable(429), "403": unavailable(403),
      "offline": () => Promise.reject(new TypeError("Failed to fetch")),
      "timeout": () => Promise.reject(new DOMException("The operation timed out.", "TimeoutError")),
      "no answer yet": () => new Promise<Response>(() => {}),
    };
    test.each(Object.keys(outages))("a server that cannot tell (%s) ends nothing, at launch or later", async (what) => {
      const app = await signedIn(surface);
      app.server.down = outages[what]!;
      for (const next of [app.check, app.open, app.check]) {
        await next();
        expect({ owner: app.workspaces.owner(), symbols: app.symbols(), notice: app.notice() }).toEqual({ owner: "account-a", symbols: ["KO"], notice: null });
      }
      // The answer it gives once it can is taken.
      app.server.down = null;
      app.server.session = null;
      await app.open();
      expect(app.notice()).toEqual(line);
    });

    test("signed out before updating: said once, and the empty panes nobody touched are filled", async () => {
      const app = await signedIn(surface);
      await app.leftByEarlierRelease();
      app.dispatch({ type: "SET_CONFIG", config: { ...app.config(), recentTickers: ["KO"] } });
      await app.open();
      expect({ owner: app.workspaces.owner(), symbols: app.symbols(), notice: app.notice() }).toEqual({ owner: null, symbols: visitorSymbols, notice: line });
      const { layouts, watchlists } = app.config();
      expect({ tabs: layouts.map(({ name }) => name), lists: watchlists.map(({ id }) => id) }).toEqual({ tabs: ["Research", "Monitor", "Macro"], lists: ["watchlist"] });
      expect({ onboardingComplete: app.config().onboardingComplete, recentTickers: app.config().recentTickers }).toEqual({ onboardingComplete: true, recentTickers: ["KO"] });
      // Emptied by the person afterwards, it is theirs.
      await app.empty();
      await app.open();
      expect({ symbols: app.symbols(), notice: app.notice() }).toEqual({ symbols: [], notice: null });
      await app.signIn(accountA);
      expect({ symbols: app.symbols(), theme: app.theme() }).toEqual({ symbols: ["KO"], theme: "green" });
    });

    const touches: Record<string, (app: ReturnType<typeof install>) => unknown> = {
      "a ticker added": (app) => app.add("TSM"),
      "a list made": (app) => app.dispatch({ type: "SET_CONFIG", config: { ...app.config(), watchlists: [{ id: "mine", name: "Mine" }] } }),
      "a tab renamed": (app) => app.dispatch({ type: "RENAME_LAYOUT", index: 0, name: "Mine" }),
      "a tab closed": (app) => app.dispatch({ type: "DELETE_LAYOUT", index: 1 }),
      "a chat opened": (app) => app.dispatch({ type: "UPDATE_LAYOUT", layout: drawnChat(app.config().layout, "macro") }),
      "a theme chosen": (app) => app.setTheme("green"),
      "an alert set": (app) => app.dispatch({ type: "SET_CONFIG", config: { ...app.config(), pluginConfig: { ...app.config().pluginConfig, alerts: { rules: [{ id: "one", symbol: "KO" }] } } } }),
    };
    test.each(Object.keys(touches))("signed out before updating, with %s since: said once, and the workspace left alone", async (what) => {
      const app = await signedIn(surface);
      await app.leftByEarlierRelease();
      await touches[what]!(app);
      const before = { config: app.config(), symbols: app.symbols() };
      await app.open();
      expect({ config: app.config(), symbols: app.symbols() }).toEqual(before);
      expect(app.notice()).toEqual(line);
      await app.open();
      expect(app.notice()).toBeNull();
      expect({ config: app.config(), symbols: app.symbols() }).toEqual(before);
    });

    test("the first signup keeps the visitor's work, with Sign up free first and no session notice", async () => {
      const app = install(surface);
      app.server.session = null;
      await app.open({ lostToken: true });
      await app.check();
      expect({ owner: app.workspaces.owner(), notice: app.notice(), actions: walls() }).toEqual({ owner: undefined, notice: null, actions: ["signup", "login"] });
      await app.add("TSM");
      await apiClient.signUp("b@example.invalid", "account-b", "Account B", "unused");
      await app.check();
      expect(app.workspaces.owner()).toBe(accountB.id);
      expect(pushed(app, accountB.id).symbols).toEqual(["TSM"]);
    });
  });

  test.each(["500", "503", "403", "offline"])("a kept session the server names nobody for is not over while the rest cannot tell (%s)", async (what) => {
    const app = await signedIn("native");
    app.server.down = (path) => path === "/auth/get-session" ? Response.json(null)
      : what === "offline" ? Promise.reject(new TypeError("Failed to fetch")) : unavailable(Number(what))();
    for (const next of [app.check, app.open]) {
      await next();
      expect({ owner: app.workspaces.owner(), symbols: app.symbols(), notice: app.notice() }).toEqual({ owner: "account-a", symbols: ["KO"], notice: null });
    }
  });

  describe("while sync is refused and the rest cannot tell", () => {
    const refusals: Record<string, { surface: Surface; token?: string; session?: () => Response; chat?: () => Response }> = {
      "the session names nobody, chat is down": { surface: "native", session: () => Response.json(null), chat: unavailable(503) },
      // A browser signed in by QR code holds the token itself, as the apps do.
      "the session names nobody, chat is down (browser with a token)": { surface: "browser", token: "token-account-a", session: () => Response.json(null), chat: unavailable(503) },
      // Nothing failed that would be retried, so only the refusals go on asking.
      "the session names nobody, chat works": { surface: "native", session: () => Response.json(null), chat: () => Response.json({ channels: [] }) },
      "the session cannot be checked (native)": { surface: "native", session: unavailable(503), chat: unavailable(503) },
      "the session cannot be checked (browser)": { surface: "browser", session: unavailable(503), chat: unavailable(503) },
      "the session is confirmed (native)": { surface: "native" },
      "the session is confirmed (browser)": { surface: "browser" },
    };
    const begin = async (what: string) => {
      const { surface, token, session, chat } = refusals[what]!;
      const app = await signedIn(surface);
      if (token) accountSession.adoptSession(token, accountA);
      await app.settle();
      jest.useFakeTimers();
      app.server.down = (path) => path === "/sync/snapshot" ? Response.json({ message: "Unauthorized" }, { status: 401 })
        : path === "/auth/get-session" ? session?.() ?? null
        : path === "/chat/state" ? chat?.() ?? null : null;
      return app;
    };
    const kept = (app: ReturnType<typeof install>) => ({ owner: app.workspaces.owner(), symbols: app.symbols(), notice: app.notice() });

    test.each(Object.keys(refusals))("%s: asked at a steady pace, usable throughout, synced once it answers, and over once it says so", async (what) => {
      const app = await begin(what);
      const start = app.server.asked.length;
      const count = (request: string) => app.server.asked.slice(start).filter((asked) => asked === request).length;
      if (refusals[what]!.surface === "native") await app.open();
      await app.live(15);
      await app.add("TSM");
      await app.live(285);
      // A check every half minute, by its own retry or a refusal; a sync at each poll and two around each check.
      expect(count("GET /auth/get-session")).toBeWithin(10, 13);
      expect(count("GET /sync/snapshot")).toBeWithin(20, 46);
      expect(count("PUT /sync/snapshot")).toBe(0);
      expect(kept(app)).toEqual({ owner: "account-a", symbols: ["KO", "TSM"], notice: null });

      app.server.down = null;
      await app.live(15);
      expect(pushed(app, "account-a").symbols.sort()).toEqual(["KO", "TSM"]);
      expect(kept(app)).toEqual({ owner: "account-a", symbols: ["KO", "TSM"], notice: null });

      app.server.session = null;
      await app.live(45);
      expect(kept(app)).toEqual({ owner: null, symbols: visitorSymbols, notice: line });
      const ended = app.server.asked.length;
      await app.live(120);
      expect(app.notice()).toBeNull();
      expect(app.server.asked.slice(ended)).toEqual([]);
    });

    test("another account signing in meanwhile gets nothing of the first one's, and its own refusal is looked into at once", async () => {
      const app = await begin("the session names nobody, chat is down");
      await app.open();
      await app.add("TSM");
      await app.live(15);
      const before = app.server.cloud.get("account-a");
      app.server.down = null;
      await app.signIn(accountB);
      await app.rest();
      expect({ owner: app.workspaces.owner(), symbols: app.symbols() }).toEqual({ owner: "account-b", symbols: [] });
      expect(pushed(app, "account-b").symbols).toEqual([]);
      expect(app.server.cloud.get("account-a")).toBe(before!);

      app.server.session = null;
      await app.live(15);
      expect(app.notice()).toEqual(line);
    });
  });

  test("by itself on an install from before workspaces had an owner: said once, and everything is back on signing in", async () => {
    const app = await signedIn("native");
    app.forgetOwner();
    app.server.session = null;
    await app.open();
    expect({ owner: app.workspaces.owner(), symbols: app.symbols(), notice: app.notice() }).toEqual({ owner: null, symbols: visitorSymbols, notice: line });
    await app.signIn(accountA);
    expect({ owner: app.workspaces.owner(), symbols: app.symbols() }).toEqual({ owner: "account-a", symbols: ["KO"] });
  });

  test.each(surfaces)("with no workspace here known to be an account's, only a kept session was one that ended (%s)", (surface) => {
    apiClient.setCookieSessionMode(surface === "browser");
    const persistence = new AppPersistence(":memory:");
    cleanups.push(() => persistence.close());
    const ends = createSessionEndStore(persistence.pluginState, () => "ended");
    ends.note();
    expect({ due: ends.isDue(), hadAccount: ends.hadAccount() }).toEqual(surface === "native" ? { due: true, hadAccount: true } : { due: false, hadAccount: false });
  });

  test("a saved session that is missing, with no word from the server, is not one that ended", async () => {
    const app = await signedIn("native");
    await app.open({ lostToken: true });
    expect({ owner: app.workspaces.owner(), notice: app.notice(), actions: walls() }).toEqual({ owner: null, notice: null, actions: ["login", "signup"] });
  });

  test("waits for another dialog to close and for a window that can show it, then opens in one tab only", async () => {
    const app = await signedIn("browser");
    app.server.session = null;
    await app.open();
    const [first, second] = [app.ends(), app.ends()];
    const ask = jest.fn(() => true);
    tellSessionEnded(first, ask, () => true);
    expect(ask).not.toHaveBeenCalled();
    // Commands and embedded panes mount nothing that could open it.
    expect(requestAuthDialog(line as Parameters<typeof requestAuthDialog>[0])).toBe(false);
    tellSessionEnded(first);
    expect(second.isDue()).toBe(true);
    tellSessionEnded(second, ask);
    tellSessionEnded(first, ask);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  test("any window hears that a session ended, and the main one alone writes it down", async () => {
    const persistence = new AppPersistence(":memory:");
    cleanups.push(() => persistence.close());
    await createAccountWorkspaceStore(persistence.pluginState).finish("account-a", { baseline: {}, memos: {} });
    const ends = createSessionEndStore(persistence.pluginState);
    const window = (primary: boolean) => cleanups.push(followSessionEnd(persistence.pluginState, primary));
    window(false);
    apiClient.noteSessionOutcome("ended");
    expect(ends.isDue()).toBe(false);
    window(true);
    expect(ends.isDue()).toBe(true);
  });
});
