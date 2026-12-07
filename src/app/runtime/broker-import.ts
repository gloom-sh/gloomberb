import { useCallback, useEffect, useLayoutEffect, useRef, type Dispatch } from "react";
import { isBrokerRateLimitedError } from "../../brokers/rate-limit";
import {
  rebaseBrokerSyncConfig,
  restoreBrokerPortfoliosFromTickerPositions,
  syncBrokerInstance,
  throwIfBrokerImportCancelled,
} from "../../brokers/sync-broker-instance";
import type { SyncBrokerInstanceResult } from "../../brokers/sync-broker-instance";
import { getVerifiedCloudSession, subscribeVerifiedCloudSession, type VerifiedCloudSession } from "../../api-client/verified-session";
import { isSignedInBrokerProfile, SIGNED_IN_BROKER_TYPE } from "../../brokers/signed-in/profile";
import { loadPersistedBrokerAccountMap } from "../../brokers/account-cache";
import { BrokerSyncCoordinator } from "../../brokers/sync-coordinator";
import type { AppTickerRepositoryPort } from "../../core/app-service-ports";
import type { PluginRegistry } from "../../plugins/registry";
import { adoptHeldPortfolioCurrencies } from "../../portfolio/mutations";
import { saveConfigImmediately } from "../../state/config-save-scheduler";
import type { AppAction, AppState } from "../../state/app/context";
import type { AppConfig } from "../../types/config";
import type { TickerRecord } from "../../types/ticker";
import { getBrokerInstance } from "../../utils/broker-instances";
import { logFailure } from "../../utils/log-failure";

export interface AppBrokerImportRuntime {
  importBrokerPositions: (
    instanceId: string,
    /** What the sync reads. It lands on the app's tickers as they are when it commits, whatever was passed. */
    tickerMap?: Map<string, TickerRecord>,
    options?: BrokerImportOptions,
  ) => Promise<SyncBrokerInstanceResult>;
  autoImportBrokerPositions: (tickerMap: Map<string, TickerRecord>) => Promise<void>;
}

interface BrokerImportOptions {
  refreshImportedTickers?: boolean;
  config?: AppConfig;
  signal?: AbortSignal;
  onCommitStart?: () => void;
  onCommitEnd?: () => void;
}

function rateLimitSyncMessage(error: unknown, retrying: boolean): string {
  const raw = error instanceof Error && error.message.trim()
    ? error.message.trim()
    : "Broker is busy with this account.";
  if (!retrying) return raw;
  const trimmed = raw.replace(/\s*Try again in a minute\.?$/i, "").trim();
  const base = trimmed.endsWith(".") ? trimmed : `${trimmed}.`;
  return `${base} Retrying automatically.`;
}

function brokerSyncInputKey(config: AppConfig, instanceId: string, callerOwnsConfig: boolean): string {
  const instance = getBrokerInstance(config.brokerInstances, instanceId);
  if (!instance) return callerOwnsConfig ? "draft:missing" : "live:missing";
  return JSON.stringify({
    callerOwnsConfig,
    brokerType: instance.brokerType,
    connectionMode: instance.connectionMode,
    enabled: instance.enabled !== false,
    config: instance.config,
    excludedAccounts: (instance.excludedAccounts ?? []).map((entry) => entry.accountId).sort(),
  });
}

export function useBrokerImportRuntime({
  dispatch,
  pluginRegistry,
  refreshQuote,
  stateRef,
  tickerRepository,
}: {
  dispatch: Dispatch<AppAction>;
  pluginRegistry: PluginRegistry;
  refreshQuote: (symbol: string, exchange?: string, tickerOverride?: TickerRecord | null, priority?: number) => void;
  stateRef: { current: AppState };
  tickerRepository: AppTickerRepositoryPort;
}): AppBrokerImportRuntime {
  const coordinatorRef = useRef<BrokerSyncCoordinator | null>(null);
  const signedInSync = useRef<{ session: VerifiedCloudSession; coordinator: BrokerSyncCoordinator } | null>(null);
  const syncRequests = useRef(new Map<string, object>());

  useLayoutEffect(() => {
    const loadAccounts = () => {
      const cloudAccountId = getVerifiedCloudSession()?.accountId;
      let accounts: AppState["brokerAccounts"] = {};
      if (cloudAccountId) {
        try {
          accounts = loadPersistedBrokerAccountMap(
            pluginRegistry.persistence.resources,
            stateRef.current.config.brokerInstances.filter(isSignedInBrokerProfile),
            pluginRegistry.brokers,
            cloudAccountId,
          );
        } catch (error) {
          logFailure("app.runtime.broker-import", "Could not restore signed-in broker accounts")(error);
        }
      }
      dispatch({ type: "SET_SIGNED_IN_BROKER_ACCOUNTS", cloudAccountId, accounts });
    };
    const unsubscribe = subscribeVerifiedCloudSession(loadAccounts);
    loadAccounts();
    return unsubscribe;
  }, [dispatch, pluginRegistry, stateRef]);

  useEffect(() => () => {
    signedInSync.current?.coordinator.dispose();
    signedInSync.current = null;
    coordinatorRef.current?.dispose();
    coordinatorRef.current = null;
  }, []);
  /**
   * Commits a sync: carried onto the app as it is now (a pull or an edit while
   * the broker answered stays) and handed to the app before anything is
   * written. With a wait in between, a pull landing in it would be overwritten
   * by this older copy and pushed from here as an edit. The writes start in
   * the same tick, so the copy of anyone writing after lands on disk after it.
   */
  const applyBrokerImportResult = useCallback(async (
    instanceId: string,
    result: SyncBrokerInstanceResult,
    baseConfig: AppConfig,
    options?: Pick<BrokerImportOptions, "refreshImportedTickers" | "signal"> & {
      /** The caller passed its own draft config, so the result replaces the live one. */
      callerOwnsConfig?: boolean;
      cloudAccountId?: string;
    },
  ) => {
    throwIfBrokerImportCancelled(options?.signal);
    const live = stateRef.current;
    result.rebase(live);
    const nextConfig = options?.callerOwnsConfig
      ? (result.config !== baseConfig ? result.config : live.config)
      : rebaseBrokerSyncConfig(live.config, baseConfig, result.config, instanceId);
    const configChanged = nextConfig !== live.config;

    if (configChanged) dispatch({ type: "SET_CONFIG", config: nextConfig });
    dispatch({ type: "SET_BROKER_ACCOUNTS", instanceId, accounts: result.brokerAccounts, cloudAccountId: options?.cloudAccountId });
    for (const ticker of [...result.addedTickers, ...result.updatedTickers]) {
      dispatch({ type: "UPDATE_TICKER", ticker });
    }
    await Promise.all([result.commit(), configChanged ? saveConfigImmediately(nextConfig) : undefined]);
    throwIfBrokerImportCancelled(options?.signal);

    if (configChanged) pluginRegistry.events.emit("config:changed", { config: nextConfig });
    for (const ticker of result.addedTickers) {
      pluginRegistry.events.emit("ticker:added", { symbol: ticker.metadata.ticker, ticker });
    }

    for (const position of result.positions) {
      if (options?.signal?.aborted) break;
      // Skip market data for broker option symbols; position marks are already available.
      // Position data (markPrice, marketValue, unrealizedPnl) is used directly.
      if (options?.refreshImportedTickers !== false && position.assetCategory !== "OPT") {
        refreshQuote(position.ticker, position.exchange, undefined, 1);
      }
    }
  }, [dispatch, pluginRegistry.events, refreshQuote, stateRef]);

  const executeBrokerImport = useCallback(async (
    instanceId: string,
    session: VerifiedCloudSession | null,
    tickerMap: Map<string, TickerRecord> | undefined,
    options: BrokerImportOptions,
  ): Promise<SyncBrokerInstanceResult> => {
    const request = {};
    syncRequests.current.set(instanceId, request);
    const report = (error: string | null) => {
      // A late read must not replace the outcome of a newer manual retry.
      if (syncRequests.current.get(instanceId) === request && !options.signal?.aborted) {
        dispatch({ type: "SET_BROKER_SYNC_ERROR", instanceId, error });
      }
    };
    try {
      throwIfBrokerImportCancelled(options.signal);
      const baseConfig = options.config ?? stateRef.current.config;
      const instance = getBrokerInstance(baseConfig.brokerInstances, instanceId);
      if ((instance?.brokerType === SIGNED_IN_BROKER_TYPE) !== !!session) {
        throw new Error("This broker profile changed before it could be synced.");
      }
      const startInputKey = brokerSyncInputKey(baseConfig, instanceId, options.config !== undefined);
      const result = await syncBrokerInstance({
        config: baseConfig,
        instanceId,
        brokers: pluginRegistry.brokers,
        tickerRepository,
        existingTickers: tickerMap ?? new Map(stateRef.current.tickers),
        resources: pluginRegistry.persistence.resources,
        signal: options.signal,
        cloudAccountId: session?.accountId,
        deferPersistence: true,
      });
      throwIfBrokerImportCancelled(options.signal);

      // A profile removed or reconfigured (e.g. account exclusions edited) while its broker
      // was answering must not commit stale holdings; any queued sync commits the new state.
      if (!options.config) {
        if (!getBrokerInstance(stateRef.current.config.brokerInstances, instanceId)) return result;
        if (brokerSyncInputKey(stateRef.current.config, instanceId, false) !== startInputKey) return result;
      }
      let commitStarted = false;
      try {
        throwIfBrokerImportCancelled(options.signal);
        options.onCommitStart?.();
        commitStarted = true;
        await applyBrokerImportResult(instanceId, result, baseConfig, {
          ...options,
          callerOwnsConfig: options.config !== undefined,
          cloudAccountId: session?.accountId,
        });
        throwIfBrokerImportCancelled(options.signal);

        report(null);
        return result;
      } finally {
        if (commitStarted) options.onCommitEnd?.();
      }
    } catch (error) {
      report(
        isBrokerRateLimitedError(error)
          ? rateLimitSyncMessage(error, false)
          : "Positions could not be synced. Use Sync to retry.",
      );
      throw error;
    } finally {
      if (syncRequests.current.get(instanceId) === request) syncRequests.current.delete(instanceId);
    }
  }, [applyBrokerImportResult, dispatch, pluginRegistry.brokers, pluginRegistry.persistence.resources, stateRef, tickerRepository]);

  const importBrokerPositions = useCallback((
    instanceId: string,
    tickerMap?: Map<string, TickerRecord>,
    options?: BrokerImportOptions,
  ): Promise<SyncBrokerInstanceResult> => {
    const config = options?.config ?? stateRef.current.config;
    const instance = getBrokerInstance(config.brokerInstances, instanceId);
    const signedIn = instance?.brokerType === SIGNED_IN_BROKER_TYPE;
    const session = signedIn ? getVerifiedCloudSession() : null;
    if (signedIn && !session) return Promise.reject(new Error("Sign in to Gloom Cloud to sync this broker."));
    let coordinator: BrokerSyncCoordinator;
    if (session) {
      if (signedInSync.current?.session !== session) {
        signedInSync.current?.coordinator.dispose();
        signedInSync.current = { session, coordinator: new BrokerSyncCoordinator({ sessionSignal: session.signal }) };
      }
      coordinator = signedInSync.current.coordinator;
    } else {
      coordinator = coordinatorRef.current ??= new BrokerSyncCoordinator();
    }
    const signal = session && options?.signal
      ? AbortSignal.any([session.signal, options.signal])
      : session?.signal ?? options?.signal;
    const liveProfile = options?.config === undefined;
    const canRetry = () => {
      const instance = getBrokerInstance(stateRef.current.config.brokerInstances, instanceId);
      return !session?.signal.aborted && !!instance && instance.enabled !== false
        && (instance.brokerType === SIGNED_IN_BROKER_TYPE) === signedIn;
    };
    return coordinator.run(
      instanceId,
      () => executeBrokerImport(instanceId, session, tickerMap, { ...options, signal }),
      {
        signal,
        ...(liveProfile ? {
          canRetry,
          autoRetry: () => executeBrokerImport(instanceId, session, undefined, {
            refreshImportedTickers: options?.refreshImportedTickers,
            signal: session?.signal,
          }),
          onRateLimitScheduled: (_delayMs, error) => {
            if (canRetry()) {
              dispatch({
                type: "SET_BROKER_SYNC_ERROR",
                instanceId,
                error: rateLimitSyncMessage(error, true),
              });
            }
          },
        } : {}),
      },
    );
  }, [dispatch, executeBrokerImport, stateRef]);

  const autoImportBrokerPositions = useCallback(async (tickerMap: Map<string, TickerRecord>) => {
    const cloudSession = getVerifiedCloudSession();
    // Once per install, manual portfolios held in one other currency take it (see adoptHeldPortfolioCurrencies).
    const restoredConfig = adoptHeldPortfolioCurrencies(restoreBrokerPortfoliosFromTickerPositions(
      stateRef.current.config,
      tickerMap.values(),
      pluginRegistry.brokers,
    ), tickerMap.values());
    if (restoredConfig !== stateRef.current.config) {
      dispatch({ type: "SET_CONFIG", config: restoredConfig });
      await saveConfigImmediately(restoredConfig);
      pluginRegistry.events.emit("config:changed", { config: restoredConfig });
    }

    for (const instance of restoredConfig.brokerInstances) {
      if (instance.enabled === false) continue;
      if (instance.brokerType === SIGNED_IN_BROKER_TYPE && (!cloudSession || cloudSession.signal.aborted)) continue;
      if (!getBrokerInstance(stateRef.current.config.brokerInstances, instance.id)) continue;
      try {
        await importBrokerPositions(instance.id, tickerMap, {
          refreshImportedTickers: false,
        });
      } catch (error) {
        logFailure("app.runtime.broker-import", "Startup broker positions import failed")(error);
      }
    }
  }, [dispatch, importBrokerPositions, pluginRegistry.brokers, pluginRegistry.events, stateRef]);

  return {
    importBrokerPositions,
    autoImportBrokerPositions,
  };
}
