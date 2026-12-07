import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { apiClient, type AuthUser } from "../../../../api-client";
import { createAppServices, type AppServices } from "../../../../core/app-services";
import { initDataDir } from "../../../../data/config/store";
import { getDesktopBackendPlugins } from "../../../../plugins/catalog-backend";
import { chatController } from "../../../../plugins/builtin/cloud/chat/controller";
import { registerAccountSession } from "../../../../account/session";
import type { DesktopCloudSession } from "../../shared/protocol";
import { handleDesktopPluginStateRequest, loadDesktopPluginState } from "./plugin-state";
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
  const backend = {
    config,
    services,
    workspace: null,
    windowHost: null,
    windowController: null,
    rpcs,
    stateBroadcaster,
    requireConfig: () => config,
    requireServices: () => services,
    getSessionSnapshot: () => null,
    reconcileWindows: () => {},
    windowInfos: () => [],
    otherWindowTabsForInit: () => [],
    openWindowsAfterMainWindow: () => {},
  } as unknown as DesktopBackend;
  return { backend, rpcs };
}

describe("desktop plugin state cloud auth sync", () => {
  test("preserves cloud sign-in across new windows and popped-out panes and propagates sign-out", async () => {
    const { config, services } = await startDesktopServices();
    const { backend, rpcs } = createStubBackend(config, services);
    const broadcasts: Array<DesktopCloudSession | null> = [];
    const onCloudSessionChange = (session: DesktopCloudSession | null) => broadcasts.push(session);

    const mainRpc = makeFakeRpc();
    rpcs.registerWindowRpc(MAIN_WINDOW_RPC_KEY, mainRpc);
    const initialMain = await initializeDesktopBackend(backend, mainRpc, { kind: "main" });
    expect(initialMain.pluginState["gloomberb-cloud"]?.session).toBeUndefined();

    // Main window signs in and writes both cloud session keys.
    const aliceSession = { sessionToken: "tok-alice", user: alice };
    handleDesktopPluginStateRequest(services.persistence.pluginState, {
      method: "pluginState.setMany",
      payload: {
        entries: [
          { pluginId: "gloomberb-cloud", key: "resume:session", value: aliceSession, schemaVersion: 1 },
          { pluginId: "gloomberb-cloud", key: "session", value: aliceSession, schemaVersion: 1 },
        ],
      },
    }, { onCloudSessionChange });

    // Backend stays signed in AND SQLite retains the session instead of wiping it.
    expect(apiClient.getSessionToken()).toBe("tok-alice");
    expect(apiClient.getCurrentUser()?.id).toBe(alice.id);
    expect(loadDesktopPluginState(services.pluginRegistry)["gloomberb-cloud"]).toMatchObject({
      session: { sessionToken: "tok-alice", user: { id: alice.id } },
      "resume:session": { sessionToken: "tok-alice", user: { id: alice.id } },
    });
    expect(broadcasts).toEqual([{ sessionToken: "tok-alice", user: alice }]);

    // File > New Window opens already signed in.
    const extraRpc = makeFakeRpc();
    rpcs.registerWindowRpc("window-2", extraRpc);
    const extraInit = await initializeDesktopBackend(backend, extraRpc, { kind: "main" });
    expect(extraInit.pluginState["gloomberb-cloud"]).toMatchObject({
      session: { sessionToken: "tok-alice", user: { id: alice.id } },
      "resume:session": { sessionToken: "tok-alice", user: { id: alice.id } },
    });

    // A pane popped out into its own window opens already signed in.
    const detachedRpc = makeFakeRpc();
    rpcs.registerWindowRpc(detachedRpcKey("pane-1"), detachedRpc);
    const detachedInit = await initializeDesktopBackend(backend, detachedRpc, { kind: "detached", paneId: "pane-1" });
    expect(detachedInit.pluginState["gloomberb-cloud"]).toMatchObject({
      session: { sessionToken: "tok-alice", user: { id: alice.id } },
      "resume:session": { sessionToken: "tok-alice", user: { id: alice.id } },
    });

    // An identical re-save (e.g. focus refresh) does not broadcast again.
    handleDesktopPluginStateRequest(services.persistence.pluginState, {
      method: "pluginState.setMany",
      payload: {
        entries: [
          { pluginId: "gloomberb-cloud", key: "resume:session", value: aliceSession, schemaVersion: 1 },
          { pluginId: "gloomberb-cloud", key: "session", value: aliceSession, schemaVersion: 1 },
        ],
      },
    }, { onCloudSessionChange });
    expect(broadcasts).toHaveLength(1);

    // Switching accounts updates SQLite, backend auth, and broadcasts once.
    const bobSession = { sessionToken: "tok-bob", user: bob };
    handleDesktopPluginStateRequest(services.persistence.pluginState, {
      method: "pluginState.setMany",
      payload: {
        entries: [
          { pluginId: "gloomberb-cloud", key: "resume:session", value: bobSession, schemaVersion: 1 },
          { pluginId: "gloomberb-cloud", key: "session", value: bobSession, schemaVersion: 1 },
        ],
      },
    }, { onCloudSessionChange });
    expect(apiClient.getSessionToken()).toBe("tok-bob");
    expect(apiClient.getCurrentUser()?.id).toBe(bob.id);
    expect(broadcasts).toEqual([
      { sessionToken: "tok-alice", user: alice },
      { sessionToken: "tok-bob", user: bob },
    ]);

    // Signing out deletes both session keys on the first delete and broadcasts sign-out once.
    handleDesktopPluginStateRequest(services.persistence.pluginState, {
      method: "pluginState.delete",
      payload: { pluginId: "gloomberb-cloud", key: "session" },
    }, { onCloudSessionChange });
    expect(loadDesktopPluginState(services.pluginRegistry)["gloomberb-cloud"]?.session).toBeUndefined();
    expect(loadDesktopPluginState(services.pluginRegistry)["gloomberb-cloud"]?.["resume:session"]).toBeUndefined();

    handleDesktopPluginStateRequest(services.persistence.pluginState, {
      method: "pluginState.delete",
      payload: { pluginId: "gloomberb-cloud", key: "resume:session" },
    }, { onCloudSessionChange });
    expect(apiClient.isSignedIn()).toBe(false);
    expect(broadcasts).toEqual([
      { sessionToken: "tok-alice", user: alice },
      { sessionToken: "tok-bob", user: bob },
      null,
    ]);

    // A window opened after sign-out opens signed out.
    const postLogoutRpc = makeFakeRpc();
    rpcs.registerWindowRpc("window-3", postLogoutRpc);
    const postLogoutInit = await initializeDesktopBackend(backend, postLogoutRpc, { kind: "main" });
    expect(postLogoutInit.pluginState["gloomberb-cloud"]?.session).toBeUndefined();
    expect(postLogoutInit.pluginState["gloomberb-cloud"]?.["resume:session"]).toBeUndefined();
  });
});
