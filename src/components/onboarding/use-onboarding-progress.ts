import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction, type RefObject } from "react";
import { recordResearchActivity } from "../../api-client/research-activity";
import { apiClient } from "../../api-client";
import { automationActive } from "../../telemetry/usage-counts";
import type { SyncBrokerInstanceResult } from "../../brokers/sync-broker-instance";
import { scheduleConfigSave } from "../../state/config-save-scheduler";
import type { AppConfig, OnboardingProgress } from "../../types/config";
import { useAppGetState, useAppSelector, type useAppDispatch, type useAppStateRef } from "../../state/app/context";
import { t } from "../../i18n";
import type { PluginRegistry } from "../../plugins/registry";
import { withOnboardingPluginChoices, withPluginInstallState } from "../../plugins/seed-progress";
import { resolvePlanAccess } from "../../api-client/plan-access";
import type { PortfolioSub } from "./onboarding-steps";
import type { useOnboardingPositions } from "./wizard-positions";
import {
  applyFirstRunLayout,
  buildFirstRunLayout,
  FIRST_RUN_WATCHLIST,
  firstRunWatchlist,
  isCompactHomeViewport,
  onboardingDeskLayoutId,
  planFirstRunWatchlist,
  setupDeskPicks,
} from "./first-run-workspace";
import { buildDesk, getDesk, isDeskKey, isDeskStock, pickDeskCompany, type DeskKey } from "../../layout/desks";
import { debugLog } from "../../utils/debug-log";
import {
  getOnboardingProgress,
  saveOnboardingConfig,
  pickLargestBrokerPosition,
  pickLargestPosition,
  unbuiltDesks,
  withOnboardingProgress,
  type BrokerOption,
  type OnboardingPositionRow,
} from "./wizard-model";
import { logFailure } from "../../utils/log-failure";
import { getSharedMarketDataCoordinator, resolveEntryValue } from "../../market-data/coordinator";
import { resolveCurrencyUnit } from "../../utils/currency-units";
import { useViewport } from "../../react/input";
import { getPluginManager } from "../../plugins/marketplace/store";
import {
  getInstalledOnboardingPluginIds,
  hasInstallableOnboardingPlugins,
  installOnboardingPlugins,
} from "./plugins-step";
import { errorMessage } from "../../utils/errors";

const onboardingLog = debugLog.createLogger("onboarding");

function saveFailureMessage(error: unknown): string {
  const message = errorMessage(error);
  return message || t("Unable to save onboarding progress.");
}

/**
 * The dollar rates the app already holds for the currencies the rows are valued in, read from the
 * market data cache: setup asks for no rate of its own.
 */
function heldUsdRates(rows: readonly OnboardingPositionRow[]): Map<string, number> {
  const currencies = new Set(rows.flatMap((row) => (row.value === null ? [] : [resolveCurrencyUnit(row.currency).currency])));
  const rates = new Map<string, number>();
  if (currencies.size < 2) return rates;
  const coordinator = getSharedMarketDataCoordinator();
  for (const currency of currencies) {
    const entry = currency === "USD" ? null : coordinator?.getFxEntry(currency);
    const rate = entry ? resolveEntryValue(entry) : null;
    if (rate != null && rate > 0) rates.set(currency, rate);
  }
  return rates;
}

/** Read the current config inside each operation. Otherwise a plugin that
 * lands during a step save can write the previous step back to disk. */
export function queueOnboardingSave<T>(queue: RefObject<Promise<void>>, save: () => Promise<T>): Promise<T> {
  const operation = queue.current.then(save);
  queue.current = operation.then(() => {}, () => {
    // Intentional ignore: the caller receives its own rejection. Keep the next save runnable.
  });
  return operation;
}

export function useOnboardingProgress({
  stateRef, dispatch, installedPluginIds,
}: {
  installedPluginIds: ReadonlySet<string>;
  stateRef: ReturnType<typeof useAppStateRef>;
  dispatch: ReturnType<typeof useAppDispatch>;
}) {
  const [persistenceError, setPersistenceError] = useState<string | null>(null);
  const [isFinishing, setIsFinishing] = useState(false);
  const progressSaveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const finishingRef = useRef(false);
  /** Whether automation asked for the last step: the step shows once it is saved, when the press that asked is over. */
  const automatedRef = useRef(false);

  const persistProgress = useCallback(async (
    patch: Partial<OnboardingProgress> & Pick<OnboardingProgress, "stage">,
    baseConfig?: AppConfig,
  ): Promise<AppConfig> => {
    if (finishingRef.current) return stateRef.current.config;
    automatedRef.current = automationActive();
    setPersistenceError(null);
    return queueOnboardingSave(progressSaveQueueRef, async () => {
      if (finishingRef.current) return stateRef.current.config;
      const nextConfig = withOnboardingProgress(baseConfig ?? stateRef.current.config, patch);
      const show = () => dispatch({
        type: "SET_ONBOARDING_STATE",
        complete: false,
        progress: nextConfig.onboardingProgress,
      });
      try {
        await saveOnboardingConfig(nextConfig, stateRef.current);
        show();
        return nextConfig;
      } catch (error) {
        // The step moves on all the same, with the reason on the card: a profile that cannot be written must not hold anyone on a step.
        setPersistenceError(saveFailureMessage(error));
        show();
        throw error;
      }
    });
  }, [dispatch, stateRef]);

  const saveProgressInBackground = useCallback((
    patch: Partial<OnboardingProgress> & Pick<OnboardingProgress, "stage">,
    baseConfig?: AppConfig,
  ) => {
    void persistProgress(patch, baseConfig).catch(logFailure("onboarding.progress", "Save onboarding progress failed"));
  }, [persistProgress]);

  const getState = useAppGetState();
  const finishPlugins = useCallback((selectedIds: readonly string[]) => {
    if (finishingRef.current) return;
    void installOnboardingPlugins(selectedIds, {
      lockedIds: installedPluginIds,
      prepare: async (ids, declined) => {
        if (ids.length || declined.length) {
          dispatch({ type: "SET_CONFIG", config: withOnboardingPluginChoices(getState().config, ids, declined) });
        }
        await persistProgress({ stage: "research" }).catch(logFailure("onboarding.plugins", "Saving plugin choices failed"));
      },
      isPending: (id) => !getState().config.seededPlugins?.includes(id),
      record: (id, state) => queueOnboardingSave(progressSaveQueueRef, async () => {
        // The wizard may have closed and other settings changed during the download.
        const config = withPluginInstallState(getState().config, [id], state);
        dispatch({ type: "SET_CONFIG", config });
        await saveOnboardingConfig(config, getState()).catch(logFailure("onboarding.plugins", "Saving plugin progress failed"));
      }),
    }).catch(logFailure("onboarding.plugins", "Background plugin install failed"));
  }, [dispatch, getState, installedPluginIds, persistProgress]);

  return {
    persistenceError, setPersistenceError, isFinishing, setIsFinishing, progressSaveQueueRef, finishingRef,
    automatedRef, persistProgress, saveProgressInBackground, finishPlugins,
  };
}

export function useOnboardingWorkspace({
  stateRef, pluginRegistry, pluginsReady, dispatch, positions, setEditingField, saveProgressInBackground,
  setPersistenceError, finishingRef, brokerOptions, selectedBrokerId, setPortfolioSub,
}: {
  stateRef: ReturnType<typeof useAppStateRef>;
  pluginRegistry: PluginRegistry;
  /** Settles once the plugins have registered their panes. */
  pluginsReady: Promise<unknown> | undefined;
  dispatch: ReturnType<typeof useAppDispatch>;
  positions: ReturnType<typeof useOnboardingPositions>;
  setEditingField: Dispatch<SetStateAction<boolean>>;
  saveProgressInBackground: (patch: Partial<OnboardingProgress> & Pick<OnboardingProgress, "stage">, baseConfig?: AppConfig | undefined) => void;
  setPersistenceError: Dispatch<SetStateAction<string | null>>;
  finishingRef: RefObject<boolean>;
  brokerOptions: BrokerOption[];
  selectedBrokerId: string | null;
  setPortfolioSub: Dispatch<SetStateAction<PortfolioSub>>;
}) {
  // Run again, it starts with the desks it made ticked.
  const [chosenDesks, setChosenDesks] = useState<DeskKey[]>(() => unbuiltDesks(stateRef.current.config) ?? setupDeskPicks(stateRef.current.config));
  const [deskCursor, setDeskCursor] = useState(0);
  const [buildingDesks, setBuildingDesks] = useState(false);
  const buildingDesksRef = useRef(false);
  // The window the workspace is built for: a small terminal gets the compact Home.
  const viewport = useViewport();
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;

  /**
   * Seeds the watchlist and swaps Home for the first-run workspace built around `symbol`, with the
   * picked desks as tabs right after it.
   */
  const buildFirstRunWorkspace = useCallback(async (
    baseConfig: AppConfig,
    symbol: string,
    portfolioId: string,
    desks: readonly DeskKey[],
  ): Promise<AppConfig> => {
    // A run from Settings leaves a watchlist the user has as it is. A first run fills the app's own list, never one
    // holding names the user put there: the starters get a list of their own (`firstRunWatchlist`).
    const rerun = getOnboardingProgress(baseConfig).rerun === true;
    const kept = rerun ? baseConfig.watchlists[0] : undefined;
    const { config, watchlistId } = kept
      ? { config: baseConfig, watchlistId: kept.id }
      : firstRunWatchlist(baseConfig, stateRef.current.tickers);
    const plan = kept
      ? { create: [], update: [] }
      : planFirstRunWatchlist(stateRef.current.tickers, watchlistId, portfolioId);
    for (const metadata of plan.create) {
      try {
        const ticker = await pluginRegistry.tickerRepository.createTicker(metadata);
        dispatch({ type: "UPDATE_TICKER", ticker });
        pluginRegistry.events.emit("ticker:added", { symbol: ticker.metadata.ticker, ticker });
      } catch (error) {
        onboardingLog.error("First-run watchlist seed failed", { symbol: metadata.ticker, error: String(error) });
      }
    }
    for (const ticker of plan.update) {
      try {
        await pluginRegistry.tickerRepository.saveTicker(ticker);
        dispatch({ type: "UPDATE_TICKER", ticker });
      } catch (error) {
        onboardingLog.error("First-run watchlist update failed", { symbol: ticker.metadata.ticker, error: String(error) });
      }
    }
    const { tickers, financials } = stateRef.current;
    const held = [...tickers.values()]
      .filter((ticker) => ticker.metadata.portfolios.includes(portfolioId))
      .map((ticker) => ticker.metadata.ticker);
    const home = buildFirstRunLayout({
      symbol,
      portfolioId,
      watchlistId,
      hasPane: (paneId) => pluginRegistry.panes?.has(paneId) ?? false,
      compact: isCompactHomeViewport(viewportRef.current),
      holdings: held.length > 0,
    });
    const workspace = applyFirstRunLayout(config, home, [], { rerun });
    if (desks.length === 0) return workspace;
    const company = pickDeskCompany([symbol, ...held], (candidate) => (
      isDeskStock(tickers.get(candidate), financials.get(candidate))
    ));
    const pro = resolvePlanAccess(apiClient.getCurrentUser()).hasProAccess;
    // A desk that fails to build is left out; it never holds up the first run.
    const deskTabs = await Promise.all(desks.map((key) => (
      buildDesk(getDesk(key), { catalog: pluginRegistry, config: workspace, company, pro }).then(
        (tab) => (tab ? { ...tab, id: onboardingDeskLayoutId(key) } : null),
        (error) => {
          onboardingLog.error("Desk build failed", { desk: key, error: String(error) });
          return null;
        },
      )
    )));
    return applyFirstRunLayout(config, home, deskTabs.filter((tab) => tab !== null), { rerun });
  }, [dispatch, pluginRegistry, stateRef]);

  const commitWorkspaceProgress = useCallback(async (
    nextConfig: AppConfig,
    patch: Partial<OnboardingProgress> & Pick<OnboardingProgress, "stage">,
  ) => {
    const withProgress = withOnboardingProgress(nextConfig, patch);
    try {
      await saveOnboardingConfig(withProgress, stateRef.current);
    } catch (error) {
      // Built all the same: finishing setup saves the whole config again.
      onboardingLog.error("Saving the first-run workspace failed", { error: String(error) });
      setPersistenceError(saveFailureMessage(error));
    }
    dispatch({ type: "SET_CONFIG", config: withProgress });
    pluginRegistry.events.emit("config:changed", { config: withProgress });
  }, [dispatch, pluginRegistry.events, setPersistenceError]);

  const nextPostWorkspaceStage = useCallback((): "plugins" | "research" => (
    hasInstallableOnboardingPlugins(getInstalledOnboardingPluginIds(pluginRegistry), getPluginManager() !== null)
      ? "plugins"
      : "research"
  ), [pluginRegistry]);

  // Continue with a ticker typed but not added adds it first, then goes on once its row is listed.
  const [continueAfterAdd, setContinueAfterAdd] = useState(false);
  const continueFromPositions = useCallback(() => {
    if (positions.hasDraft) {
      void positions.addPosition().then((added) => { if (added) setContinueAfterAdd(true); })
        .catch(logFailure("onboarding.positions", "Add position on Continue failed"));
      return;
    }
    const largest = pickLargestPosition(positions.positions, heldUsdRates(positions.positions));
    if (!largest) {
      positions.focusField(0);
      return;
    }
    setEditingField(false);
    saveProgressInBackground({
      stage: "desks",
      path: "manual",
      portfolioId: positions.portfolioId,
      tickerSymbol: largest.symbol,
      positionsImported: positions.positions.length,
      brokerName: undefined,
    });
  }, [positions, saveProgressInBackground]);
  useEffect(() => {
    if (!continueAfterAdd) return;
    setContinueAfterAdd(false);
    continueFromPositions();
  }, [continueAfterAdd, continueFromPositions]);

  /**
   * Leaves "What do you hold?" holding nothing, as the Desks step can be left picking nothing: the
   * workspace is built around the first name on the first-run watchlist, and holdings can be added once it is open.
   */
  const skipPositions = useCallback(() => {
    if (positions.positions.length > 0) return;
    setEditingField(false);
    saveProgressInBackground({
      stage: "desks",
      path: "manual",
      portfolioId: positions.portfolioId,
      tickerSymbol: FIRST_RUN_WATCHLIST[0]!.ticker,
      positionsImported: 0,
      brokerName: undefined,
    });
  }, [positions, saveProgressInBackground]);

  /**
   * Leaves "What do you trade most?": builds the workspace with the picked desks as tabs (none when
   * skipped, which is today's workspace) and moves on.
   */
  const finishDesks = useCallback((desks: readonly DeskKey[]) => {
    if (buildingDesksRef.current) return;
    const progress = getOnboardingProgress(stateRef.current.config);
    const { tickerSymbol, portfolioId } = progress;
    if (!tickerSymbol) {
      saveProgressInBackground({ stage: "portfolio" });
      return;
    }
    buildingDesksRef.current = true;
    setBuildingDesks(true);
    setPersistenceError(null);
    void (async () => {
      try {
        const nextConfig = await buildFirstRunWorkspace(
          stateRef.current.config,
          tickerSymbol,
          portfolioId ?? positions.portfolioId,
          desks,
        );
        if (finishingRef.current) return;
        await commitWorkspaceProgress(nextConfig, { stage: nextPostWorkspaceStage(), desks: [...desks] });
      } catch (error) {
        setPersistenceError(errorMessage(error));
      } finally {
        buildingDesksRef.current = false;
        setBuildingDesks(false);
      }
    })();
  }, [buildFirstRunWorkspace, commitWorkspaceProgress, nextPostWorkspaceStage, positions.portfolioId, saveProgressInBackground, stateRef]);

  // A profile saved on the retired step after the desks has picked them and built nothing: it goes
  // on as leaving the desks does, once the saved listings and the plugins' panes are in.
  const initialized = useAppSelector((state) => state.initialized);
  const onRetiredStep = useAppSelector((state) => unbuiltDesks(state.config) !== null);
  useEffect(() => {
    if (!initialized || !onRetiredStep) return;
    let cancelled = false;
    void Promise.resolve(pluginsReady).then(() => {
      const desks = unbuiltDesks(stateRef.current.config);
      if (!cancelled && desks) finishDesks(desks);
    }).catch(logFailure("onboarding.progress", "Resuming setup after the desks failed"));
    return () => { cancelled = true; };
  }, [finishDesks, initialized, onRetiredStep, pluginsReady, stateRef]);

  const handleBrokerSynced = useCallback(async (
    result: SyncBrokerInstanceResult,
    syncedConfig: AppConfig,
  ) => {
    if (finishingRef.current) return;
    const tickerSymbol = pickLargestBrokerPosition(result.positions)?.ticker
      ?? result.addedTickers[0]?.metadata.ticker
      ?? result.updatedTickers[0]?.metadata.ticker;
    const brokerName = brokerOptions.find((option) => option.id === selectedBrokerId)?.name;
    const portfolioId = tickerSymbol ? (result.portfolioIds[0] ?? "main") : "main";
    dispatch({ type: "SET_TICKERS", tickers: result.tickers });
    // The workspace is built once the desks are picked.
    await commitWorkspaceProgress(syncedConfig, {
      stage: tickerSymbol ? "desks" : "portfolio",
      path: "broker",
      portfolioId,
      tickerSymbol,
      brokerName,
      positionsImported: result.positions.length,
    });
    setEditingField(false);
    setPortfolioSub("positions");
  }, [brokerOptions, commitWorkspaceProgress, dispatch, selectedBrokerId]);

  return {
    chosenDesks, setChosenDesks, deskCursor, setDeskCursor, buildingDesks, continueFromPositions,
    skipPositions, finishDesks, handleBrokerSynced,
  };
}

export function useOnboardingCompletion({
  finishingRef, resetBrokerSync, setIsFinishing, setPersistenceError, progressSaveQueueRef, stateRef,
  dispatch, onComplete, onSaveFailure,
}: {
  finishingRef: RefObject<boolean>;
  resetBrokerSync: () => boolean;
  setIsFinishing: Dispatch<SetStateAction<boolean>>;
  setPersistenceError: Dispatch<SetStateAction<string | null>>;
  progressSaveQueueRef: RefObject<Promise<void>>;
  stateRef: ReturnType<typeof useAppStateRef>;
  dispatch: ReturnType<typeof useAppDispatch>;
  onComplete: (config: AppConfig) => void | Promise<void>;
  /** Finishing could not be saved; setup closes all the same, so this says so where the user still looks. */
  onSaveFailure: () => void;
}) {
  const getState = useAppGetState();
  const finish = useCallback(async (skipped = false) => {
    if (finishingRef.current) return;
    if (!resetBrokerSync()) return;
    finishingRef.current = true;
    setIsFinishing(true);
    setPersistenceError(null);
    try {
      await queueOnboardingSave(progressSaveQueueRef, async () => {
        const { desks: picked, rerun } = getOnboardingProgress(stateRef.current.config);
        const desks = picked?.filter(isDeskKey);
        const nextConfig: AppConfig = {
          ...stateRef.current.config,
          onboardingComplete: true,
          onboardingProgress: undefined,
        };
        let saved = true;
        try {
          await saveOnboardingConfig(nextConfig, stateRef.current);
        } catch (error) {
          // Setup closes all the same: a profile that cannot be written must
          // not keep anyone in it. The save below tries again.
          saved = false;
          onboardingLog.error("Saving finished setup failed", { error: String(error) });
        }
        dispatch({
          type: "SET_ONBOARDING_STATE",
          complete: true,
          progress: undefined,
        });
        // Saved once more from the state.
        scheduleConfigSave(() => {
          const current = getState();
          return { ...current.config, recentTickers: current.recentTickers };
        });
        if (!saved) onSaveFailure();
        // The funnel counts first runs; a run from Settings is not one.
        if (!rerun) recordResearchActivity(skipped ? "onboarding_skipped" : "onboarding_completed", undefined, undefined, { desks });
        await Promise.resolve(onComplete(stateRef.current.config));
      });
    } catch (error) {
      setPersistenceError(errorMessage(error));
      finishingRef.current = false;
      setIsFinishing(false);
    }
  }, [dispatch, getState, onComplete, onSaveFailure, progressSaveQueueRef, resetBrokerSync, stateRef]);
  const skipSetup = useCallback(() => { void finish(true); }, [finish]);

  return {
    finish, skipSetup,
  };
}
