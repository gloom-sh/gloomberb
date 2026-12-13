import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { apiClient, type AuthUser } from "../../../../api-client";
import { createAppServices, type AppServices } from "../../../../core/app-services";
import { initDataDir } from "../../../../data/config/store";
import { BROWSER_STORAGE_KEYS, type StorageLike } from "../../../../data/json-storage";
import { createBrowserConfigStore } from "../../../browser/config-host";
import { getDesktopBackendPlugins } from "../../../../plugins/catalog-backend";
import { chatController } from "../../../../plugins/builtin/cloud/chat/controller";
import { registerAccountSession } from "../../../../account/session";
import type {
  DesktopBackendRequestPayload,
  DesktopCloudSession,
  DesktopPluginStateMutationResult,
} from "../../shared/protocol";
import { RemotePluginStateStore } from "../../view/remote/plugin-state-store";
import { BROKER_CAPABILITY_ID, NOTES_FILES_CAPABILITY_ID } from "../../../../capabilities";
import { registerElectrobunCoreCapabilities } from "../core-capabilities";
import { activateExternalPlugin, bundleExternalPluginDirectory, resolveExternalPluginDirectory } from "../external-plugins";
import { readDesktopBootFrame, removeDesktopBootFrame, saveDesktopBootFrame } from "../window/boot-frame";
import {
  handleDesktopPluginStateRequest,
  loadDesktopPluginState,
  type DesktopCloudSessionState,
} from "./plugin-state";
import { initializeDesktopBackend } from "./initialization";
import { createDesktopRpcRegistry } from "./rpc-registry";
import { DesktopStateBroadcaster } from "./state-broadcaster";
import { MAIN_WINDOW_RPC_KEY, detachedRpcKey } from "../window/focus";
import type { DesktopBackend, DesktopRpc } from "./backend";

const alice: AuthUser = {
  id: "user-alice",
  username: "alice",
  name: "Alice",
  email: "alice@example.invalid",
  emailVerified: true,
  plan: "pro",
  effectivePlan: "pro",
  tier: "pro",
  image: null,
  createdAt: "",
  updatedAt: "",
};

const bob: AuthUser = {
  ...alice,
  id: "user-bob",
  username: "bob",
  name: "Bob",
  email: "bob@example.invalid",
  plan: "free",
  effectivePlan: "free",
  tier: "free",
};

const tempDirs: string[] = [];
const cleanups: Array<() => void> = [];

afterEach(() => {
  chatController.applyExternalSession(null, null);
  chatController.dispose();
  for (const cleanup of cleanups.splice(0)) cleanup();
  registerAccountSession(chatController);
  apiClient.dispose();
  apiClient.setSessionToken(null);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function startDesktopServices() {
  const dir = mkdtempSync(join(tmpdir(), "gloom-desktop-auth-"));
  tempDirs.push(dir);
  const config = await initDataDir(dir);
  const services = createAppServices({ config, plugins: getDesktopBackendPlugins(), externalPlugins: [] });
  cleanups.push(() => services.destroy());
  await services.ready;
  return { config, services };
}

function makeFakeRpc(): DesktopRpc {
  return {
    send: {
      "desktop.state": () => {},
      "desktop.dockPreview": () => {},
      "desktop.themePreview": () => {},
      "desktop.cloudSession": () => {},
    },
  } as unknown as DesktopRpc;
}

function createStubBackend(config: Awaited<ReturnType<typeof initDataDir>>, services: AppServices) {
  const rpcs = createDesktopRpcRegistry<DesktopRpc>();
  const stateBroadcaster = new DesktopStateBroadcaster<DesktopRpc>({
    forEachReadyWindowRpc: rpcs.forEachReadyWindowRpc,
  });
  const cloudSessionState: DesktopCloudSessionState = { version: 0 };
  const backend = {
    config,
    services,
    workspace: null,
    windowHost: null,
    windowController: null,
    rpcs,
    stateBroadcaster,
    cloudSessionState,
    requireConfig: () => config,
    requireServices: () => services,
    getSessionSnapshot: () => null,
    reconcileWindows: () => {},
    windowInfos: () => [],
    otherWindowTabsForInit: () => [],
    openWindowsAfterMainWindow: () => {},
  } as unknown as DesktopBackend;
  return { backend, rpcs, cloudSessionState };
}

describe("desktop plugin state cloud auth sync", () => {
  test("preserves cloud sign-in across new windows and popped-out panes and propagates sign-out", async () => {
    const { config, services } = await startDesktopServices();
    const { backend, rpcs, cloudSessionState } = createStubBackend(config, services);
    const broadcasts: Array<{ session: DesktopCloudSession | null; version: number }> = [];
    const onCloudSessionChange = (session: DesktopCloudSession | null, version: number) => {
      broadcasts.push({ session, version });
    };

    const mainRpc = makeFakeRpc();
    rpcs.registerWindowRpc(MAIN_WINDOW_RPC_KEY, mainRpc);
    const initialMain = await initializeDesktopBackend(backend, mainRpc, { kind: "main" });
    expect(initialMain.pluginState["gloomberb-cloud"]?.session).toBeUndefined();
    expect(initialMain.cloudSessionVersion).toBe(0);

    // Main window signs in and writes both cloud session keys.
    const aliceSession = { sessionToken: "tok-alice", user: alice };
    const signInResult = handleDesktopPluginStateRequest(services.persistence.pluginState, {
      method: "pluginState.setMany",
      payload: {
        cloudSessionVersion: 0,
        entries: [
          { pluginId: "gloomberb-cloud", key: "resume:session", value: aliceSession, schemaVersion: 1 },
          { pluginId: "gloomberb-cloud", key: "session", value: aliceSession, schemaVersion: 1 },
        ],
      },
    }, { cloudSessionState, onCloudSessionChange });
    expect(signInResult).toEqual({ cloudSessionVersion: 1 });

    // Backend stays signed in AND SQLite retains the session instead of wiping it.
    expect(apiClient.getSessionToken()).toBe("tok-alice");
    expect(apiClient.getCurrentUser()?.id).toBe(alice.id);
    expect(loadDesktopPluginState(services.pluginRegistry)["gloomberb-cloud"]).toMatchObject({
      session: { sessionToken: "tok-alice", user: { id: alice.id } },
      "resume:session": { sessionToken: "tok-alice", user: { id: alice.id } },
    });
    expect(broadcasts).toEqual([{ session: { sessionToken: "tok-alice", user: alice }, version: 1 }]);

    // File > New Window opens already signed in with the latest cloud session version.
    const extraRpc = makeFakeRpc();
    rpcs.registerWindowRpc("window-2", extraRpc);
    const extraInit = await initializeDesktopBackend(backend, extraRpc, { kind: "main" });
    expect(extraInit.cloudSessionVersion).toBe(1);
    expect(extraInit.pluginState["gloomberb-cloud"]).toMatchObject({
      session: { sessionToken: "tok-alice", user: { id: alice.id } },
      "resume:session": { sessionToken: "tok-alice", user: { id: alice.id } },
    });

    // A pane popped out into its own window opens already signed in.
    const detachedRpc = makeFakeRpc();
    rpcs.registerWindowRpc(detachedRpcKey("pane-1"), detachedRpc);
    const detachedInit = await initializeDesktopBackend(backend, detachedRpc, { kind: "detached", paneId: "pane-1" });
    expect(detachedInit.cloudSessionVersion).toBe(1);
    expect(detachedInit.pluginState["gloomberb-cloud"]).toMatchObject({
      session: { sessionToken: "tok-alice", user: { id: alice.id } },
      "resume:session": { sessionToken: "tok-alice", user: { id: alice.id } },
    });

    // An identical re-save (e.g. focus refresh) does not bump version or broadcast again.
    const sameResult = handleDesktopPluginStateRequest(services.persistence.pluginState, {
      method: "pluginState.setMany",
      payload: {
        cloudSessionVersion: 1,
        entries: [
          { pluginId: "gloomberb-cloud", key: "resume:session", value: aliceSession, schemaVersion: 1 },
          { pluginId: "gloomberb-cloud", key: "session", value: aliceSession, schemaVersion: 1 },
        ],
      },
    }, { cloudSessionState, onCloudSessionChange });
    expect(sameResult).toEqual({ cloudSessionVersion: 1 });
    expect(broadcasts).toHaveLength(1);

    registerElectrobunCoreCapabilities({
      getConfig: () => ({ ...config, brokerInstances: [{ id: "broker", brokerType: "signed-in", label: "Broker", config: {} }] }),
      getServices: () => services,
      getCloudSessionVersion: () => cloudSessionState.version,
    });
    const queued = { instanceId: "broker", operation: "validate", cloudSessionVersion: 1 };
    const invoke = (payload: typeof queued) => services.pluginRegistry.capabilities.invoke(BROKER_CAPABILITY_ID, "invoke", payload, { renderer: true });

    // Switching accounts updates SQLite, backend auth, advances version, and broadcasts once.
    const bobSession = { sessionToken: "tok-bob", user: bob };
    const switchResult = handleDesktopPluginStateRequest(services.persistence.pluginState, {
      method: "pluginState.setMany",
      payload: {
        cloudSessionVersion: 1,
        entries: [
          { pluginId: "gloomberb-cloud", key: "resume:session", value: bobSession, schemaVersion: 1 },
          { pluginId: "gloomberb-cloud", key: "session", value: bobSession, schemaVersion: 1 },
        ],
      },
    }, { cloudSessionState, onCloudSessionChange });
    expect(switchResult).toEqual({ cloudSessionVersion: 2 });
    expect(apiClient.getSessionToken()).toBe("tok-bob");
    expect(apiClient.getCurrentUser()?.id).toBe(bob.id);
    await expect(invoke(queued)).rejects.toThrow("The broker session changed.");
    await expect(invoke({ ...queued, cloudSessionVersion: 2 })).resolves.toBe(true);
    expect(broadcasts).toEqual([
      { session: { sessionToken: "tok-alice", user: alice }, version: 1 },
      { session: { sessionToken: "tok-bob", user: bob }, version: 2 },
    ]);

    // Signing out deletes both session keys on the first delete and broadcasts sign-out once.
    const deleteResult = handleDesktopPluginStateRequest(services.persistence.pluginState, {
      method: "pluginState.delete",
      payload: { pluginId: "gloomberb-cloud", key: "session", cloudSessionVersion: 2 },
    }, { cloudSessionState, onCloudSessionChange });
    expect(deleteResult).toEqual({ cloudSessionVersion: 3 });
    expect(loadDesktopPluginState(services.pluginRegistry)["gloomberb-cloud"]?.session).toBeUndefined();
    expect(loadDesktopPluginState(services.pluginRegistry)["gloomberb-cloud"]?.["resume:session"]).toBeUndefined();

    // A follow-up delete at the current version is a no-op (no duplicate broadcast or version bump).
    const secondDelete = handleDesktopPluginStateRequest(services.persistence.pluginState, {
      method: "pluginState.delete",
      payload: { pluginId: "gloomberb-cloud", key: "resume:session", cloudSessionVersion: 3 },
    }, { cloudSessionState, onCloudSessionChange });
    expect(secondDelete).toEqual({ cloudSessionVersion: 3 });
    expect(apiClient.isSignedIn()).toBe(false);
    expect(broadcasts).toEqual([
      { session: { sessionToken: "tok-alice", user: alice }, version: 1 },
      { session: { sessionToken: "tok-bob", user: bob }, version: 2 },
      { session: null, version: 3 },
    ]);

    // A window opened after sign-out opens signed out at the latest version.
    const postLogoutRpc = makeFakeRpc();
    rpcs.registerWindowRpc("window-3", postLogoutRpc);
    const postLogoutInit = await initializeDesktopBackend(backend, postLogoutRpc, { kind: "main" });
    expect(postLogoutInit.cloudSessionVersion).toBe(3);
    expect(postLogoutInit.pluginState["gloomberb-cloud"]?.session).toBeUndefined();
    expect(postLogoutInit.pluginState["gloomberb-cloud"]?.["resume:session"]).toBeUndefined();
  });

  test("rejects a stale in-flight focus-refresh write arriving after another window signed out", async () => {
    const { config, services } = await startDesktopServices();
    const { backend, rpcs, cloudSessionState } = createStubBackend(config, services);
    const aliceSession: DesktopCloudSession = { sessionToken: "tok-alice", user: alice };

    const mainRpc = makeFakeRpc();
    rpcs.registerWindowRpc(MAIN_WINDOW_RPC_KEY, mainRpc);
    const initA = await initializeDesktopBackend(backend, mainRpc, { kind: "main" });

    const broadcastsToA: Array<{ session: DesktopCloudSession | null; version: number }> = [];
    const broadcastsToB: Array<{ session: DesktopCloudSession | null; version: number }> = [];
    let holdWindowBSetMany: PromiseWithResolvers<void> | null = null;
    const windowBSetManySent = Promise.withResolvers<void>();
    let windowB: RemotePluginStateStore | null = null;

    const windowA = new RemotePluginStateStore(initA.pluginState, {
      initialCloudSessionVersion: initA.cloudSessionVersion,
      transport: {
        setMany: async (payload: DesktopBackendRequestPayload<"pluginState.setMany">) =>
          handleDesktopPluginStateRequest(services.persistence.pluginState, {
            method: "pluginState.setMany",
            payload,
          }, {
            cloudSessionState,
            onCloudSessionChange: (session, version) => {
              if (!windowB) return;
              broadcastsToB.push({ session, version });
              windowB.applyExternalCloudSession(session, version);
            },
          }),
        delete: async (payload: DesktopBackendRequestPayload<"pluginState.delete">) =>
          handleDesktopPluginStateRequest(services.persistence.pluginState, {
            method: "pluginState.delete",
            payload,
          }, {
            cloudSessionState,
            onCloudSessionChange: (session, version) => {
              if (!windowB) return;
              broadcastsToB.push({ session, version });
              windowB.applyExternalCloudSession(session, version);
            },
          }),
      },
    });

    // Window A signs in as Alice (version 0 -> 1).
    windowA.set("gloomberb-cloud", "resume:session", aliceSession, 1);
    windowA.set("gloomberb-cloud", "session", aliceSession, 1);
    await windowA.flush();
    expect(cloudSessionState.version).toBe(1);
    expect(windowA.brokerSessionVersion(aliceSession.sessionToken, alice.id)).toBe(1);
    expect(windowA.brokerSessionVersion(aliceSession.sessionToken, bob.id)).toBeNull();

    // Window B opens already signed in as Alice at version 1.
    const extraRpc = makeFakeRpc();
    rpcs.registerWindowRpc("window-2", extraRpc);
    const initB = await initializeDesktopBackend(backend, extraRpc, { kind: "main" });
    expect(initB.cloudSessionVersion).toBe(1);

    let rejectedInWindowB: DesktopPluginStateMutationResult | null = null;
    windowB = new RemotePluginStateStore(initB.pluginState, {
      initialCloudSessionVersion: initB.cloudSessionVersion,
      transport: {
        setMany: async (payload: DesktopBackendRequestPayload<"pluginState.setMany">) => {
          if (holdWindowBSetMany) {
            windowBSetManySent.resolve();
            await holdWindowBSetMany.promise;
          }
          const result = handleDesktopPluginStateRequest(services.persistence.pluginState, {
            method: "pluginState.setMany",
            payload,
          }, {
            cloudSessionState,
            onCloudSessionChange: (session, version) => {
              broadcastsToA.push({ session, version });
              windowA.applyExternalCloudSession(session, version);
            },
          });
          rejectedInWindowB = result;
          return result;
        },
        delete: async (payload: DesktopBackendRequestPayload<"pluginState.delete">) =>
          handleDesktopPluginStateRequest(services.persistence.pluginState, {
            method: "pluginState.delete",
            payload,
          }, {
            cloudSessionState,
            onCloudSessionChange: (session, version) => {
              broadcastsToA.push({ session, version });
              windowA.applyExternalCloudSession(session, version);
            },
          }),
      },
    });

    // Window B starts a focus-refresh save (plus an unrelated plugin key) whose RPC is already in flight.
    holdWindowBSetMany = Promise.withResolvers<void>();
    windowB.set("other-plugin", "pref", { theme: "amber" }, 1);
    windowB.set("gloomberb-cloud", "resume:session", aliceSession, 1);
    windowB.set("gloomberb-cloud", "session", aliceSession, 1);
    const windowBFlush = windowB.flush();
    await windowBSetManySent.promise;

    // Window A signs out before Window B's already-sent save reaches the backend (version 1 -> 2).
    windowA.delete("gloomberb-cloud", "session");
    windowA.delete("gloomberb-cloud", "resume:session");
    await windowA.flush();
    expect(cloudSessionState.version).toBe(2);
    expect(broadcastsToB).toEqual([{ session: null, version: 2 }]);

    // Now Window B's stale focus-refresh write lands on the backend.
    holdWindowBSetMany.resolve();
    await windowBFlush;

    // Backend rejects the stale cloud write, preserves the non-cloud key, keeps SQLite signed out, and does NOT revive Window A.
    expect(rejectedInWindowB).toEqual({
      cloudSessionVersion: 2,
      rejectedCloudSession: { session: null, version: 2 },
    });
    const stored = loadDesktopPluginState(services.pluginRegistry);
    expect(stored["gloomberb-cloud"]?.session).toBeUndefined();
    expect(stored["gloomberb-cloud"]?.["resume:session"]).toBeUndefined();
    expect(stored["other-plugin"]?.pref).toEqual({ theme: "amber" });
    expect(apiClient.isSignedIn()).toBe(false);
    expect(broadcastsToA).toEqual([]);
    expect(windowA.get("gloomberb-cloud", "session")).toBeNull();
    expect(windowB.get("gloomberb-cloud", "session")).toBeNull();
  });

  test("rejects a stale in-flight delete arriving after another window signed into a newer session", async () => {
    const { config, services } = await startDesktopServices();
    const { backend, rpcs, cloudSessionState } = createStubBackend(config, services);
    const aliceSession: DesktopCloudSession = { sessionToken: "tok-alice", user: alice };
    const bobSession: DesktopCloudSession = { sessionToken: "tok-bob", user: bob };

    const mainRpc = makeFakeRpc();
    rpcs.registerWindowRpc(MAIN_WINDOW_RPC_KEY, mainRpc);
    const initA = await initializeDesktopBackend(backend, mainRpc, { kind: "main" });

    const broadcastsToA: Array<{ session: DesktopCloudSession | null; version: number }> = [];
    let holdWindowBDelete: PromiseWithResolvers<void> | null = null;
    const windowBDeleteSent = Promise.withResolvers<void>();

    const windowA = new RemotePluginStateStore(initA.pluginState, {
      initialCloudSessionVersion: initA.cloudSessionVersion,
      transport: {
        setMany: async (payload: DesktopBackendRequestPayload<"pluginState.setMany">) =>
          handleDesktopPluginStateRequest(services.persistence.pluginState, {
            method: "pluginState.setMany",
            payload,
          }, {
            cloudSessionState,
            onCloudSessionChange: (session, version) => {
              windowB?.applyExternalCloudSession(session, version);
            },
          }),
        delete: async (payload: DesktopBackendRequestPayload<"pluginState.delete">) =>
          handleDesktopPluginStateRequest(services.persistence.pluginState, {
            method: "pluginState.delete",
            payload,
          }, {
            cloudSessionState,
            onCloudSessionChange: (session, version) => {
              windowB?.applyExternalCloudSession(session, version);
            },
          }),
      },
    });

    let windowB: RemotePluginStateStore | null = null;

    // Window A signs in as Alice (version 0 -> 1).
    windowA.set("gloomberb-cloud", "resume:session", aliceSession, 1);
    windowA.set("gloomberb-cloud", "session", aliceSession, 1);
    await windowA.flush();

    // Window B opens at version 1 with Alice.
    const extraRpc = makeFakeRpc();
    rpcs.registerWindowRpc("window-2", extraRpc);
    const initB = await initializeDesktopBackend(backend, extraRpc, { kind: "main" });
    let rejectedDeleteResult: DesktopPluginStateMutationResult | null = null;
    windowB = new RemotePluginStateStore(initB.pluginState, {
      initialCloudSessionVersion: initB.cloudSessionVersion,
      transport: {
        setMany: async (payload: DesktopBackendRequestPayload<"pluginState.setMany">) =>
          handleDesktopPluginStateRequest(services.persistence.pluginState, {
            method: "pluginState.setMany",
            payload,
          }, {
            cloudSessionState,
            onCloudSessionChange: (session, version) => {
              broadcastsToA.push({ session, version });
              windowA.applyExternalCloudSession(session, version);
            },
          }),
        delete: async (payload: DesktopBackendRequestPayload<"pluginState.delete">) => {
          if (holdWindowBDelete) {
            windowBDeleteSent.resolve();
            await holdWindowBDelete.promise;
          }
          const result = handleDesktopPluginStateRequest(services.persistence.pluginState, {
            method: "pluginState.delete",
            payload,
          }, {
            cloudSessionState,
            onCloudSessionChange: (session, version) => {
              broadcastsToA.push({ session, version });
              windowA.applyExternalCloudSession(session, version);
            },
          });
          rejectedDeleteResult = result;
          return result;
        },
      },
    });

    // Window B starts a delete at version 1 whose RPC is held in flight.
    holdWindowBDelete = Promise.withResolvers<void>();
    windowB.delete("gloomberb-cloud", "session");
    windowB.delete("gloomberb-cloud", "resume:session");
    const windowBFlush = windowB.flush();
    await windowBDeleteSent.promise;

    // Window A signs into Bob first (version 1 -> 2).
    windowA.set("gloomberb-cloud", "resume:session", bobSession, 1);
    windowA.set("gloomberb-cloud", "session", bobSession, 1);
    await windowA.flush();
    expect(cloudSessionState.version).toBe(2);

    // Window B's stale delete from version 1 arrives afterwards.
    holdWindowBDelete.resolve();
    await windowBFlush;

    // Backend rejects the stale delete, keeps Bob in SQLite and backend auth, and does not sign out Window A.
    expect(rejectedDeleteResult).toEqual({
      cloudSessionVersion: 2,
      rejectedCloudSession: { session: bobSession, version: 2 },
    });
    expect(loadDesktopPluginState(services.pluginRegistry)["gloomberb-cloud"]).toMatchObject({
      session: { sessionToken: "tok-bob", user: { id: bob.id } },
      "resume:session": { sessionToken: "tok-bob", user: { id: bob.id } },
    });
    expect(apiClient.getSessionToken()).toBe("tok-bob");
    expect(apiClient.getCurrentUser()?.id).toBe(bob.id);
    expect(broadcastsToA).toEqual([]);
    expect(windowB.get<DesktopCloudSession>("gloomberb-cloud", "session")?.value).toMatchObject({
      sessionToken: "tok-bob",
      user: { id: bob.id },
    });
  });
});

describe("desktop capability containment and boot-frame cleanup", () => {
  test("notes.files capability ignores renderer dataDir and rejects paths escaping backend dataDir", async () => {
    const { config, services } = await startDesktopServices();
    const otherDir = mkdtempSync(join(tmpdir(), "gloom-notes-other-"));
    tempDirs.push(otherDir);
    writeFileSync(join(otherDir, "OTHER.md"), "outside data dir", "utf-8");

    registerElectrobunCoreCapabilities({
      getConfig: () => config,
      getServices: () => services,
      getCloudSessionVersion: () => 0,
    });
    const invoke = (operation: string, payload: Record<string, unknown>) =>
      services.pluginRegistry.capabilities.invoke(NOTES_FILES_CAPABILITY_ID, operation, payload, { renderer: true });

    // Renderer-supplied dataDir is ignored; writes always land under backend config.dataDir.
    await invoke("write", { dataDir: otherDir, file: "AAPL.md", text: "inside backend dir" });
    expect(readFileSync(join(config.dataDir, "AAPL.md"), "utf-8")).toBe("inside backend dir");
    expect(existsSync(join(otherDir, "AAPL.md"))).toBe(false);
    expect(await invoke("read", { dataDir: otherDir, file: "OTHER.md" })).toBeNull();

    // Nested symbol paths below dataDir remain supported.
    await invoke("write", { dataDir: otherDir, file: "BTC/USD.md", text: "crypto pair note" });
    expect(await invoke("read", { dataDir: otherDir, file: "BTC/USD.md" })).toBe("crypto pair note");

    // Paths attempting traversal or absolute access are rejected.
    for (const badFile of ["../OTHER.md", "sub/../../OTHER.md", "/tmp/OTHER.md", "sub\\..\\OTHER.md", ".md", "config.json"]) {
      await expect(invoke("read", { file: badFile })).rejects.toThrow("is not a notes file");
      await expect(invoke("write", { file: badFile, text: "nope" })).rejects.toThrow("is not a notes file");
      await expect(invoke("delete", { file: badFile })).rejects.toThrow("is not a notes file");
    }
  });

  test("external plugin bundle and activate reject directory names outside the plugins folder", async () => {
    const pluginsDir = mkdtempSync(join(tmpdir(), "gloom-plugins-root-"));
    tempDirs.push(pluginsDir);
    expect(resolveExternalPluginDirectory("gloom-example", pluginsDir)).toBe(join(pluginsDir, "gloom-example"));

    const { services } = await startDesktopServices();
    for (const badDir of ["", ".", "..", "../outside", "a/b", "a\\b", "/etc", "C:plugin", "foo\0bar"]) {
      expect(() => resolveExternalPluginDirectory(badDir, pluginsDir)).toThrow();
      expect(() => bundleExternalPluginDirectory(badDir)).toThrow();
      const activation = await activateExternalPlugin(services.pluginRegistry, badDir);
      expect(activation.ok).toBe(false);
    }
  });

  test("workspace replacement clears saved browser boot frame and desktop boot frame removal works cleanly", async () => {
    const backing = new Map<string, string>();
    const storage: StorageLike = {
      getItem: (key) => backing.get(key) ?? null,
      setItem: (key, value) => { backing.set(key, value); },
      removeItem: (key) => { backing.delete(key); },
    };
    const store = createBrowserConfigStore(storage);
    const config = await store.initDataDir("browser://local");
    backing.set(BROWSER_STORAGE_KEYS.bootFrame, JSON.stringify({ version: 1 }));

    await store.saveConfig(config);
    expect(backing.has(BROWSER_STORAGE_KEYS.bootFrame)).toBe(true);

    await store.saveConfig(config, { replaceWorkspace: true });
    expect(backing.has(BROWSER_STORAGE_KEYS.bootFrame)).toBe(false);

    const frameDir = mkdtempSync(join(tmpdir(), "gloom-boot-frame-"));
    tempDirs.push(frameDir);
    mkdirSync(frameDir, { recursive: true });
    const framePath = join(frameDir, "desktop-boot-frame.json");
    const validFrame = {
      build: "test-build",
      width: 1280,
      height: 800,
      rootStyle: "--bg:#000",
      bodyStyle: "font-size:13px",
      html: "<div>Account A layout</div>",
    };
    // Saves are rejected while no active session is eligible (e.g. during workspace switching).
    expect(saveDesktopBootFrame(framePath, validFrame, { mainWindow: true, session: false })).toBe(false);
    expect(readDesktopBootFrame(framePath)).toBeNull();
    // Saved frames are removed when the workspace is replaced.
    expect(saveDesktopBootFrame(framePath, validFrame, { mainWindow: true, session: true })).toBe(true);
    expect(readDesktopBootFrame(framePath)).toEqual(validFrame);
    removeDesktopBootFrame(framePath);
    expect(readDesktopBootFrame(framePath)).toBeNull();
  });
});
