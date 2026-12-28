import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type Dispatch } from "react";
import type { AppAction, AppState } from "../core/state/app/state";
import type { AppPluginStateStorePort, AppTickerRepositoryPort } from "../core/app-service-ports";
import type { WorkspaceScreen } from "../layout/research-workspace";
import { apiClient } from "../api-client";
import type { PluginRegistry } from "../plugins/registry";
import { t } from "../i18n";
import { createSessionEndStore } from "./session-end";
import { isAccountWorkspaceBlocked } from "./account-workspace";
import { subscribeToCloudVerification } from "./auth-transition";
import { createAccountWorkspaceStore, createSyncBaselineStore } from "./baseline";
import { cloudSyncController } from "./controller";
import type { ManualLotConflict } from "./manual-lot-conflicts";

const CLOUD_SYNC_POLL_MS = 15_000;
/** How long the launch's first draw waits for a synced workspace that has already arrived to be merged in. */
const STARTUP_APPLY_BUDGET_MS = 120;

interface CloudSyncRuntimeOptions {
  state: AppState;
  getState: () => AppState;
  dispatch: Dispatch<AppAction>;
  tickerRepository: AppTickerRepositoryPort;
  pluginRegistry: PluginRegistry;
  initialized: boolean;
  workspaceLoaded?: boolean;
  primary?: boolean;
  /**
   * The app is still loading its state and will sync once it has: the read of
   * the cloud's copy starts now, ahead of the first sync.
   */
  launching?: boolean;
  appActive?: boolean;
  /** The window in cells, for a workspace opened here to fit; the same function across renders. */
  getScreen?: () => WorkspaceScreen;
}

function subscribeSession(onChange: () => void): () => void {
  return apiClient.subscribeCurrentUser(onChange);
}

export function getWorkspaceAccountId(): string | null | undefined {
  if (apiClient.getVerifiedSessionIdentity()) return apiClient.getCurrentUser()?.id;
  if (apiClient.isChangingSession() || apiClient.isDisplayScopePending() || apiClient.isCookieIdentityUnavailable() || apiClient.getCurrentUser()) return undefined;
  return null;
}

/** Runs Cloud sync for the app. */
export function useCloudSyncRuntime({
  state,
  getState,
  dispatch,
  tickerRepository,
  pluginRegistry,
  initialized,
  workspaceLoaded = initialized,
  primary = true,
  launching = false,
  appActive = true,
  getScreen,
}: CloudSyncRuntimeOptions): { holdingStartup: boolean; workspaceBlocked: boolean } {
  const baselineStore = useMemo(
    () => createSyncBaselineStore(pluginRegistry.persistence.pluginState),
    [pluginRegistry],
  );
  const workspaceStore = useMemo(
    () => createAccountWorkspaceStore(pluginRegistry.persistence.pluginState),
    [pluginRegistry],
  );
  const workspaceAccountId = useSyncExternalStore(subscribeSession, getWorkspaceAccountId);
  const workspaceBlocked = useSyncExternalStore(subscribeWorkspaceOwner, () => {
    try {
      return (primary && cloudSyncController.isChangingWorkspace())
        || isAccountWorkspaceBlocked(workspaceStore, apiClient.getCurrentUser()?.id ?? null);
    } catch {
      return true;
    }
  });

  useEffect(() => {
    if (!primary) return;
    return cloudSyncController.setRuntime({
      getState,
      dispatch,
      tickerRepository,
      baselineStore,
      workspaceStore,
      sessionEnds: createSessionEndStore(pluginRegistry.persistence.pluginState),
      getScreen,
      getSessionIdentity: () => apiClient.getVerifiedSessionIdentity(),
      getAccountId: getWorkspaceAccountId,
      getContributors: () => pluginRegistry.getEnabledSyncContributors(),
      getTransport: () => pluginRegistry.getActiveSyncTransport(),
      isLocalMarketData: (providerId) => {
        const broker = pluginRegistry.brokers.get(providerId);
        if (broker) return broker.localMarketData === true;
        // A broker whose plugin is off may still have its quotes about from before; they stay here too.
        return getState().config.brokerInstances.some((instance) => instance.brokerType === providerId);
      },
      onWorkspaceNotStored: () => pluginRegistry.notify({
        type: "error",
        persistent: true,
        body: t("Browser storage is full. Changes made here are lost when this tab closes or reloads, unless they sync to your account."),
      }),
    });
  }, [baselineStore, dispatch, getScreen, getState, pluginRegistry, primary, tickerRepository, workspaceStore]);

  // After the runtime above is in place. The session is usually restored by
  // now; in the browser it is confirmed a moment later.
  useEffect(() => {
    if (!launching) return;
    cloudSyncController.prefetchPull();
    return apiClient.subscribeCurrentUser(() => cloudSyncController.prefetchPull());
  }, [baselineStore, dispatch, getState, launching, pluginRegistry, tickerRepository]);

  // Decided in the render that first has the app's state, before anything is
  // drawn from it: with the synced workspace already here, the first draw
  // waits the moment it takes to merge it, and shows one layout instead of
  // this device's and then the synced one.
  const launched = useRef(false);
  if (launching) launched.current = true;
  const startupHold = useRef<boolean | null>(null);
  if (initialized && startupHold.current === null) {
    startupHold.current = launched.current && cloudSyncController.hasEarlyPullInHand();
  }
  const [startupApplied, setStartupApplied] = useState(false);
  useEffect(() => {
    if (!initialized || !startupHold.current || startupApplied) return;
    const settle = () => setStartupApplied(true);
    if (!cloudSyncController.hasEarlyPullInHand()) {
      settle();
      return;
    }
    const timer = setTimeout(settle, STARTUP_APPLY_BUDGET_MS);
    const unsubscribe = cloudSyncController.subscribe(() => {
      if (!cloudSyncController.hasEarlyPullInHand()) settle();
    });
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [initialized, startupApplied]);

  const startupSyncStarted = useRef(false);
  useEffect(() => {
    if (!initialized) return;
    startupSyncStarted.current = true;
    cloudSyncController.startSync({ reason: "startup" });
  }, [initialized, pluginRegistry]);

  useEffect(() => {
    if (workspaceLoaded && primary && workspaceBlocked && workspaceAccountId !== undefined) {
      cloudSyncController.startSync({ reason: "workspace" });
    }
  }, [primary, workspaceAccountId, workspaceBlocked, workspaceLoaded]);

  useEffect(() => {
    if (!initialized || !appActive) return;
    // An app that opens in front has just started its sync above; one more
    // here only queued a second read of the same copy behind it.
    if (!startupSyncStarted.current) cloudSyncController.startSync({ reason: "foreground" });
    const timer = setInterval(() => {
      cloudSyncController.startSync({ reason: "poll" });
    }, CLOUD_SYNC_POLL_MS);
    return () => clearInterval(timer);
  }, [appActive, initialized]);

  // After the two above, every commit: coming back to the front later syncs.
  useEffect(() => {
    startupSyncStarted.current = false;
  });

  useEffect(() => subscribeToCloudVerification(apiClient, () => {
    if (!primary || !workspaceLoaded || (!initialized && !workspaceBlocked)) return;
    // Email verification makes the Cloud transport available. Force the first
    // sync so a workspace completed before verification is uploaded promptly.
    cloudSyncController.startSync({ reason: "session-verified", force: true });
  }, (accountId) => cloudSyncController.resetAccount(accountId),
  () => cloudSyncController.retireSession()), [initialized, primary, workspaceBlocked, workspaceLoaded]);

  useEffect(() => {
    if (!initialized) return;
    cloudSyncController.schedulePush("state-change");
  }, [initialized, state.config, state.tickers]);

  const holding = initialized && startupHold.current === true && !startupApplied;
  // Once: a workspace that has been drawn is never taken down to wait again.
  if (startupHold.current !== null && !holding) startupHold.current = false;
  return { holdingStartup: holding, workspaceBlocked };
}

export function useCloudSyncStatus() {
  return useSyncExternalStore(
    (listener) => cloudSyncController.subscribe(listener),
    () => cloudSyncController.getStatus(),
    () => cloudSyncController.getStatus(),
  );
}

export function useManualLotConflict(): ManualLotConflict | null {
  return useSyncExternalStore(
    (listener) => cloudSyncController.subscribe(listener),
    () => cloudSyncController.getManualLotConflict(),
    () => cloudSyncController.getManualLotConflict(),
  );
}

function subscribeWorkspaceOwner(onChange: () => void): () => void {
  const stopSession = apiClient.subscribeCurrentUser(onChange);
  const stopSync = cloudSyncController.subscribe(onChange);
  return () => { stopSession(); stopSync(); };
}

/**
 * The Gloom account this device's workspace belongs to (account-workspace.ts):
 * null when signed out or before an account first took the workspace.
 */
export function useAccountWorkspaceOwner(pluginState: AppPluginStateStorePort | undefined): string | null {
  const read = () => {
    if (!pluginState) return null;
    try {
      return createAccountWorkspaceStore(pluginState).owner() ?? null;
    } catch {
      return null;
    }
  };
  return useSyncExternalStore(subscribeWorkspaceOwner, read, read);
}
