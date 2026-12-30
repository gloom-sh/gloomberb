import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useSyncExternalStore,
  type Dispatch,
  type SetStateAction,
  type ReactNode,
} from "react";
import type { AppSessionStorePort } from "../../../core/app-service-ports";
import { ThemeProvider } from "../../../theme/theme-context";
import { setCsvDecimal } from "../../../utils/csv";
import { syncFontScale } from "../../../theme/font-scale";
import { subscribeSystemAppearance, systemAppearance } from "../../../theme/system-appearance";
import {
  findPaneInstance,
  materializeDetachedPanesAsFloating,
  type AppConfig,
  type PaneInstanceConfig,
} from "../../../types/config";
import type { DesktopSharedStateSnapshot, DesktopThemePreviewState, DesktopWindowBridge } from "../../../types/desktop-window";
import { setPaneSetting, setPaneSettings, updatePaneInstance, updateTickerListPane } from "../../../pane-settings";
import { useTickerFinancials } from "../../../market-data/hooks";
import { hasAmbiguousTickerContracts, resolveInstrumentForPane, resolvePaneTickerReadKey, resolveListingForPane, tickerForInstrument } from "../../../core/state/app/instrument";
import { materializeDetachedLayouts } from "../../../core/state/app/layout";
import { isPaneChoice, withAllPaneChoices } from "../../../core/state/app/pane-choices";
import {
  APP_SESSION_ID,
  APP_SESSION_SCHEMA_VERSION,
  type AppSessionSnapshot,
} from "../../../core/state/session-persistence";
import { usePersistSessionSnapshot } from "../../hooks/session-snapshot";
import {
  appReducer,
  createInitialState,
  getEffectiveThemeId,
  type PaneRuntimeState,
  resolveCollectionForPane,
  syncConfigActiveLayoutState,
} from "../../../core/state/app/state";
import type { AppAction, AppState } from "../../../core/state/app/state";
import { scheduleConfigSave } from "../../config-save-scheduler";
import { LOW_PRIORITY_CONFIG_SAVE_DEBOUNCE_MS } from "../../persist-scheduler";
import { fireAndForget } from "../../../utils/fire-and-forget";

export {
  appReducer,
  createInitialState,
  getChosenThemeId,
  getEffectiveThemeId,
  getFocusedCollectionId,
  getFocusedTickerSymbol,
  linkedSourceIds,
  resolveCollectionForPane,
  syncConfigActiveLayoutState,
  resolveTickerForPane,
} from "../../../core/state/app/state";
export type {
  AppAction,
  AppState,
  CollectionSortPreference,
  PaneRuntimeState,
} from "../../../core/state/app/state";

/** What AppProvider puts in AppContext: the current state and a change feed. */
export interface AppContextStoreValue {
  dispatch: Dispatch<AppAction>;
  getState: () => AppState;
  subscribe: (listener: () => void) => () => void;
  /**
   * The store of a pane drawn inside another (`embedded-pane-store.ts`): what
   * a pane writes of itself through it lasts as long as the pane, so nothing
   * read from it is saved.
   */
  ephemeral?: true;
}

/**
 * @deprecated Provide a store instead: `createStaticAppStore(state, dispatch)`
 * from `gloomberb/test-support`. The hooks still read this shape.
 */
interface AppContextLegacyValue {
  /** @deprecated Wrap the state with `createStaticAppStore(state, dispatch)`. */
  state: AppState;
  dispatch: Dispatch<AppAction>;
}

type AppContextValue = AppContextStoreValue | AppContextLegacyValue;

export const AppContext = createContext<AppContextValue | null>(null);
const PaneContext = createContext<string | null>(null);

/** False only for the deprecated `{ state, dispatch }` value, which the hooks below still read. */
function isAppStoreContextValue(context: AppContextValue): context is AppContextStoreValue {
  return "getState" in context && "subscribe" in context;
}

function useRequiredAppContext(): AppContextValue {
  const context = useContext(AppContext);
  if (!context) throw new Error("useAppState must be used within AppProvider");
  return context;
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((value, index) => value === right[index]);
}

export function useAppStateRef() {
  const context = useRequiredAppContext();
  const stateRef = useRef(isAppStoreContextValue(context) ? context.getState() : context.state);

  useLayoutEffect(() => {
    if (!isAppStoreContextValue(context)) {
      stateRef.current = context.state;
      return;
    }

    stateRef.current = context.getState();
    return context.subscribe(() => {
      stateRef.current = context.getState();
    });
  }, [context]);

  return stateRef;
}

/** Reads the store at the moment of the call. */
export function useAppGetState(): () => AppState {
  const context = useRequiredAppContext();
  return useMemo(
    () => isAppStoreContextValue(context) ? () => context.getState() : () => context.state,
    [context],
  );
}

export function useAppDispatch(): Dispatch<AppAction> {
  return useRequiredAppContext().dispatch;
}

export function useAppSelector<T>(selector: (state: AppState) => T): T {
  const context = useRequiredAppContext();
  const selectorRef = useRef(selector);
  selectorRef.current = selector;
  const lastSnapshotRef = useRef<{ selection: T } | undefined>(undefined);

  if (!isAppStoreContextValue(context)) {
    return selector(context.state);
  }

  const snapshot = useSyncExternalStore(
    context.subscribe,
    () => {
      const state = context.getState();
      const selection = selectorRef.current(state);
      const previous = lastSnapshotRef.current;
      if (previous && Object.is(previous.selection, selection)) {
        return previous;
      }
      const nextSnapshot = { selection };
      lastSnapshotRef.current = nextSnapshot;
      return nextSnapshot;
    },
    () => {
      const state = context.getState();
      return {
        selection: selectorRef.current(state),
      };
    },
  );
  return snapshot.selection;
}

export function useOptionalAppSelector<T>(selector: (state: AppState) => T, fallback: T): T {
  const context = useContext(AppContext);
  const selectorRef = useRef(selector);
  selectorRef.current = selector;
  const lastSnapshotRef = useRef<{ selection: T } | undefined>(undefined);

  const readSelection = useCallback(() => {
    if (!context) return fallback;
    const state = isAppStoreContextValue(context) ? context.getState() : context.state;
    return selectorRef.current(state);
  }, [context, fallback]);

  const snapshot = useSyncExternalStore(
    useCallback((listener) => {
      if (!context || !isAppStoreContextValue(context)) return () => {};
      return context.subscribe(listener);
    }, [context]),
    () => {
      const selection = readSelection();
      const previous = lastSnapshotRef.current;
      if (previous && Object.is(previous.selection, selection)) {
        return previous;
      }
      const nextSnapshot = { selection };
      lastSnapshotRef.current = nextSnapshot;
      return nextSnapshot;
    },
    () => ({ selection: fallback }),
  );

  return snapshot.selection;
}

export function PaneInstanceProvider({ paneId, children }: { paneId: string; children: ReactNode }) {
  return <PaneContext.Provider value={paneId}>{children}</PaneContext.Provider>;
}

export function usePaneInstanceId(): string {
  const paneId = useContext(PaneContext);
  if (!paneId) throw new Error("Pane hooks require a pane instance context");
  return paneId;
}

export function useOptionalPaneInstanceId(): string | null {
  return useContext(PaneContext);
}

/** Focuses the pane that owns the caller (no-op outside a pane or AppProvider, e.g. dialogs or isolated tests). */
export function useFocusOwningPane(): () => void {
  const context = useContext(AppContext);
  const paneId = useContext(PaneContext);
  const dispatch = context?.dispatch ?? null;
  return useCallback(() => {
    if (!dispatch || !paneId) return;
    dispatch({ type: "FOCUS_PANE", paneId });
  }, [dispatch, paneId]);
}

export function usePaneInstance(): PaneInstanceConfig | null {
  const paneId = useContext(PaneContext);
  return useAppSelector((state) => (paneId ? findPaneInstance(state.config.layout, paneId) ?? null : null));
}

function sameConfigOutsideLayoutMirror(previous: AppConfig, next: AppConfig): boolean {
  const previousKeys = Object.keys(previous) as Array<keyof AppConfig>;
  if (previousKeys.length !== Object.keys(next).length) return false;
  for (const key of previousKeys) {
    if (key === "layouts" || key === "activeLayoutIndex") continue;
    if (!Object.is(previous[key], next[key])) return false;
  }
  return true;
}

/** The config for panes that read settings and collections but never the saved layouts. */
export function usePaneAppConfig(): AppConfig {
  const lastRef = useRef<AppConfig | null>(null);
  return useAppSelector((state) => {
    const next = state.config;
    const previous = lastRef.current;
    if (previous && (previous === next || sameConfigOutsideLayoutMirror(previous, next))) return previous;
    lastRef.current = next;
    return next;
  });
}

export function usePaneTicker(paneId?: string) {
  const paneContextId = useContext(PaneContext);
  const needsFocusedPane = paneId == null && paneContextId == null;
  const focusedPaneId = useAppSelector((state) => (needsFocusedPane ? state.focusedPaneId : null));
  const scopedPaneId = paneId ?? paneContextId ?? focusedPaneId;
  return useScopedTicker(scopedPaneId);
}

function useScopedTicker(scopedPaneId: string | null) {
  const symbol = useAppSelector((state) => (
    scopedPaneId ? resolvePaneTickerReadKey(state, scopedPaneId) : null
  ));
  const savedTicker = useAppSelector((state) => (
    symbol ? state.tickers.get(symbol) ?? null : null
  ));
  const contract = useAppSelector((state) => (
    scopedPaneId ? resolveInstrumentForPane(state, scopedPaneId)?.instrument : undefined
  ));
  const listing = useAppSelector((state) => scopedPaneId ? resolveListingForPane(state, scopedPaneId) : undefined);
  const baseTicker = useMemo(() => tickerForInstrument(savedTicker, contract, listing), [savedTicker, contract, listing]);
  const cachedFinancials = useAppSelector((state) => (
    symbol ? state.financials.get(symbol) ?? null : null
  ));
  const marketFinancials = useTickerFinancials(contract === undefined ? null : symbol, contract === undefined ? null : baseTicker);
  const stripCachedQuote = Boolean(contract || contract === undefined || savedTicker?.metadata.broker_contracts?.length);
  const financials = useMemo(() => (
    marketFinancials ?? (cachedFinancials && stripCachedQuote
      ? { ...cachedFinancials, quote: undefined, quoteContributions: undefined, quoteMetadata: undefined, priceHistory: [] }
      : cachedFinancials)
  ), [cachedFinancials, marketFinancials, stripCachedQuote]);
  const quoteIdentity = financials?.quote ?? financials?.quoteMetadata;
  const quoteExchangeName = financials?.quote?.exchangeName;
  const ticker = useMemo(
    () => tickerForInstrument(savedTicker, contract, listing, quoteIdentity),
    [
      savedTicker,
      contract,
      listing,
      quoteIdentity?.instrumentType,
      quoteIdentity?.currency,
      quoteIdentity?.listingExchangeName,
      quoteExchangeName,
    ],
  );

  return useMemo(() => {
    if (!scopedPaneId) return { symbol: null, ticker: null, financials: null, error: undefined };
    return {
      symbol,
      ticker,
      error: contract === undefined && hasAmbiguousTickerContracts(savedTicker) ? "Choose a contract in search." : undefined,
      financials,
    };
  }, [contract, financials, savedTicker, scopedPaneId, symbol, ticker]);
}

export function useFocusedTicker() {
  const paneId = useAppSelector((state) => state.focusedPaneId);
  return useScopedTicker(paneId);
}

export function usePaneCollection(paneId?: string) {
  const paneContextId = useContext(PaneContext);
  const needsFocusedPane = paneId == null && paneContextId == null;
  const focusedPaneId = useAppSelector((state) => (needsFocusedPane ? state.focusedPaneId : null));
  const scopedPaneId = paneId ?? paneContextId ?? focusedPaneId;
  const collectionId = useAppSelector((state) => (
    scopedPaneId ? resolveCollectionForPane(state, scopedPaneId) : null
  ));
  const portfolio = useAppSelector((state) => (
    collectionId ? state.config.portfolios.find((entry) => entry.id === collectionId) ?? null : null
  ));
  const watchlist = useAppSelector((state) => (
    collectionId ? state.config.watchlists.find((entry) => entry.id === collectionId) ?? null : null
  ));
  return useMemo(() => (
    { collectionId, portfolio, watchlist }
  ), [collectionId, portfolio, watchlist]);
}

export function usePaneStateValue<T>(key: string, fallback: T, paneId?: string): [T, (value: SetStateAction<T>) => void] {
  const dispatch = useAppDispatch();
  const stateRef = useAppStateRef();
  const fallbackRef = useRef(fallback);
  const scopedPaneId = useScopedPaneId(paneId);
  const value = useAppSelector((state) => (
    (state.paneState[scopedPaneId]?.[key] as T | undefined) ?? fallback
  ));

  useLayoutEffect(() => {
    fallbackRef.current = fallback;
  }, [fallback]);

  const setValue = useCallback((nextValue: SetStateAction<T>) => {
    const currentValue = (stateRef.current.paneState[scopedPaneId]?.[key] as T | undefined) ?? fallbackRef.current;
    const resolved = typeof nextValue === "function"
      ? (nextValue as (previousValue: T) => T)(currentValue)
      : nextValue;
    if (Object.is(currentValue, resolved)) return;
    dispatch({ type: "UPDATE_PANE_STATE", paneId: scopedPaneId, patch: { [key]: resolved } });
  }, [dispatch, key, scopedPaneId, stateRef]);
  return [value, setValue];
}

/**
 * Whether this pane's `key` was chosen in this session rather than restored with the workspace, and
 * the call for a pick that may leave the value as it is (see `pane-choices.ts`).
 */
export function usePaneChoice(key: string, paneId?: string): [chosen: boolean, choose: () => void] {
  const dispatch = useAppDispatch();
  const scopedPaneId = useScopedPaneId(paneId);
  const chosen = useAppSelector((state) => isPaneChoice(state, scopedPaneId, key));
  const choose = useCallback(() => {
    dispatch({ type: "CHOOSE_PANE_STATE", paneId: scopedPaneId, key });
  }, [dispatch, key, scopedPaneId]);
  return [chosen, choose];
}

export function usePaneSettingValue<T>(
  key: string,
  fallback: T,
  paneId?: string,
): [T, (value: SetStateAction<T>) => void] {
  const stateRef = useAppStateRef();
  const scopedPaneId = useScopedPaneId(paneId);
  const updateLayout = useUpdatePaneLayout();
  const instance = useAppSelector((state) => findPaneInstance(state.config.layout, scopedPaneId) ?? null);
  const value = (instance?.settings?.[key] as T | undefined) ?? fallback;

  const setValue = useCallback((nextValue: SetStateAction<T>) => {
    const currentState = stateRef.current;
    const currentValue = (findPaneInstance(currentState.config.layout, scopedPaneId)?.settings?.[key] as T | undefined) ?? fallback;
    const resolved = typeof nextValue === "function"
      ? (nextValue as (previousValue: T) => T)(currentValue)
      : nextValue;
    if (Object.is(currentValue, resolved)) return;
    updateLayout((layout) => setPaneSetting(layout, scopedPaneId, key, resolved));
  }, [fallback, key, scopedPaneId, stateRef, updateLayout]);

  return [value, setValue];
}

/** Keep a list edit, its window title and any primary ticker binding in the same layout update. */
export function useUpdateTickerListPane() {
  const id = usePaneInstanceId();
  const updateLayout = useUpdatePaneLayout();
  return useCallback((options: Parameters<typeof updateTickerListPane>[2]) => {
    updateLayout((layout) => updateTickerListPane(layout, id, options));
  }, [id, updateLayout]);
}

/** Persist related pane settings in one layout update. */
export function useUpdatePaneSettings(paneId?: string) {
  const scopedPaneId = useScopedPaneId(paneId);
  const updateLayout = useUpdatePaneLayout();
  return useCallback((patch: Record<string, unknown>, retitle?: (title: string | undefined) => string | null) => {
    updateLayout((layout) => {
      const pane = findPaneInstance(layout, scopedPaneId);
      if (!pane) return layout;
      const title = retitle?.(pane.title) ?? null;
      const settled = Object.entries(patch).every(([key, value]) => Object.is(pane.settings?.[key], value));
      if (settled && (title === null || title === pane.title)) return layout;
      const next = settled ? layout : setPaneSettings(layout, scopedPaneId, { ...pane.settings, ...patch });
      return title === null || title === pane.title ? next : updatePaneInstance(next, scopedPaneId, (instance) => ({ ...instance, title }));
    });
  }, [scopedPaneId, updateLayout]);
}

/**
 * Rewrites one setting of a pane that may be absent (a table drawn outside a pane): `update` gets its
 * value and returns the next one, `undefined` to remove it, or the same value to leave the layout alone.
 */
export function useOptionalPaneSettingUpdater(paneId: string | null, key: string) {
  const updateLayout = useUpdatePaneLayout();
  return useCallback((update: (value: unknown) => unknown) => {
    if (!paneId) return;
    updateLayout((layout) => {
      const pane = findPaneInstance(layout, paneId);
      if (!pane) return layout;
      const current = pane.settings?.[key];
      const next = update(current);
      if (Object.is(next, current)) return layout;
      if (next !== undefined) return setPaneSetting(layout, paneId, key, next);
      const { [key]: _removed, ...rest } = pane.settings ?? {};
      return setPaneSettings(layout, paneId, Object.keys(rest).length > 0 ? rest : undefined);
    });
  }, [key, paneId, updateLayout]);
}

function useScopedPaneId(paneId?: string): string {
  const contextId = useOptionalPaneInstanceId();
  const id = paneId ?? contextId;
  if (!id) throw new Error("A pane ID or PaneInstanceProvider is required.");
  return id;
}

function useUpdatePaneLayout(options: { saveDelayMs?: number } = {}) {
  const context = useRequiredAppContext();
  const dispatch = useAppDispatch();
  const stateRef = useAppStateRef();
  const { saveDelayMs } = options;
  const ephemeral = isAppStoreContextValue(context) && context.ephemeral === true;
  return useCallback((update: (layout: AppConfig["layout"]) => AppConfig["layout"]) => {
    const state = stateRef.current;
    const layout = update(state.config.layout);
    if (layout === state.config.layout) return;
    if (ephemeral) {
      // An embedded pane's settings are its own and last as long as it does.
      dispatch({ type: "UPDATE_LAYOUT", layout });
      return;
    }
    const config = syncConfigActiveLayoutState(
      { ...state.config, layout }, state.paneState, state.focusedPaneId,
    );
    dispatch({ type: "SET_CONFIG", config });
    scheduleConfigSave(config, { delayMs: saveDelayMs });
  }, [dispatch, ephemeral, saveDelayMs, stateRef]);
}

/** Keep a content-derived pane title in its saved layout, without exposing config writes. Null leaves the title alone. */
export function usePaneTitle(title: string | null, paneId?: string): void {
  const id = useScopedPaneId(paneId);
  // A follower's title changes with every cursor move in its source; that is
  // not worth a config write per step.
  const updateLayout = useUpdatePaneLayout({ saveDelayMs: LOW_PRIORITY_CONFIG_SAVE_DEBOUNCE_MS });
  useEffect(() => {
    if (title == null) return;
    updateLayout((layout) => {
      const pane = findPaneInstance(layout, id);
      return !pane || pane.title === title ? layout
        : updatePaneInstance(layout, id, (instance) => ({ ...instance, title }));
    });
  }, [id, title, updateLayout]);
}

export function AppProvider({
  config,
  children,
  sessionStore,
  sessionSnapshot = null,
  desktopBridge,
  desktopSnapshot = null,
  initialThemePreview = null,
  paneStateChosen = false,
}: {
  config: AppConfig;
  children: ReactNode;
  sessionStore?: AppSessionStorePort;
  sessionSnapshot?: AppSessionSnapshot | null;
  desktopBridge?: DesktopWindowBridge;
  desktopSnapshot?: DesktopSharedStateSnapshot | null;
  initialThemePreview?: DesktopThemePreviewState | null;
  /**
   * The pane state it starts with was asked for now (a pane function's
   * capture), not restored with a workspace: see `pane-choices.ts`.
   */
  paneStateChosen?: boolean;
}) {
  const [state, rawDispatch] = useReducer(
    appReducer,
    { config, sessionSnapshot, desktopSnapshot, initialThemePreview },
    (initialState: {
      config: AppConfig;
      sessionSnapshot?: AppSessionSnapshot | null;
      desktopSnapshot?: DesktopSharedStateSnapshot | null;
      initialThemePreview?: DesktopThemePreviewState | null;
    }) => {
      const {
        config: initialConfig,
        sessionSnapshot: initialSessionSnapshot,
        desktopSnapshot: initialDesktopSnapshot,
        initialThemePreview: initialDesktopThemePreview,
      } = initialState;
      const baseState = createInitialState(initialConfig, initialSessionSnapshot);
      const hydratedState = initialDesktopSnapshot
        ? appReducer(baseState, { type: "HYDRATE_DESKTOP_SNAPSHOT", snapshot: initialDesktopSnapshot })
        : baseState;
      const nextState = paneStateChosen ? withAllPaneChoices(hydratedState) : hydratedState;
      return initialDesktopThemePreview
        ? appReducer(nextState, { type: "PREVIEW_THEME", theme: initialDesktopThemePreview.theme })
        : nextState;
    },
  );
  const effectiveThemeId = getEffectiveThemeId(state);
  const previousRecentTickers = useRef(state.recentTickers);
  const previousRecentCommands = useRef(state.config.recentCommands);
  const previousCommandBarOpens = useRef(state.config.commandBarOpens);
  const stateRef = useRef(state);
  const listenersRef = useRef(new Set<() => void>());
  const storeRef = useRef<AppContextStoreValue | null>(null);
  const lastMainSyncRef = useRef<string | null>(null);
  const latestMainStateRevisionRef = useRef(desktopSnapshot?.mainStateRevision ?? 0);
  // The last state this window took from the desktop process. Its syncs name
  // it, so what another window changed since is not undone by this one.
  const lastTakenStateSeqRef = useRef<number | null>(desktopSnapshot?.stateSeq ?? null);
  const lastDetachedPaneSyncRef = useRef<string | null>(null);
  const lastThemePreviewSyncRef = useRef<string | null | undefined>(undefined);

  stateRef.current = state;

  const dispatch = useCallback((action: AppAction) => {
    const dispatchedAction = desktopBridge
      ? action
      : action.type === "SET_CONFIG"
        ? {
          ...action,
          config: materializeDetachedLayouts(action.config),
        } as AppAction
        : action.type === "UPDATE_LAYOUT"
          ? {
            ...action,
            layout: materializeDetachedPanesAsFloating(action.layout),
          } as AppAction
          : action;
    const { watchlists } = stateRef.current.config;
    stateRef.current = appReducer(stateRef.current, dispatchedAction);
    for (const listener of listenersRef.current) {
      listener();
    }
    rawDispatch(dispatchedAction);
    // A ticker that joined or left a list the user put in order took or gave up its place there; nothing else saves that.
    if ("ticker" in dispatchedAction || dispatchedAction.type === "SET_TICKERS" || dispatchedAction.type === "REMOVE_TICKER") {
      if (stateRef.current.config.watchlists !== watchlists) {
        scheduleConfigSave(() => ({ ...stateRef.current.config, recentTickers: stateRef.current.recentTickers }));
      }
    }
  }, [desktopBridge, rawDispatch]);

  // The linked tickers go back as they came, so the desktop process knows
  // this window holds them; it never reads them from a window.
  const buildDesktopSnapshot = useCallback((currentState: AppState): DesktopSharedStateSnapshot => ({
    config: currentState.config,
    paneState: currentState.paneState,
    focusedPaneId: currentState.focusedPaneId,
    statusBarVisible: currentState.statusBarVisible,
    brokerSyncErrors: currentState.brokerSyncErrors,
    ...(currentState.linkedTickers ? { linkedTickers: currentState.linkedTickers } : {}),
  }), []);

  const serializeDesktopSnapshot = useCallback((snapshot: DesktopSharedStateSnapshot): string => JSON.stringify({
    config: snapshot.config,
    paneState: snapshot.paneState,
    focusedPaneId: snapshot.focusedPaneId,
    statusBarVisible: snapshot.statusBarVisible,
    brokerSyncErrors: snapshot.brokerSyncErrors ?? {},
    linkedTickers: snapshot.linkedTickers ?? {},
  }), []);

  const serializePaneState = useCallback((paneState: PaneRuntimeState | undefined): string => JSON.stringify(paneState ?? {}), []);

  if (!storeRef.current) {
    storeRef.current = {
      dispatch,
      getState: () => stateRef.current,
      subscribe: (listener: () => void) => {
        listenersRef.current.add(listener);
        return () => {
          listenersRef.current.delete(listener);
        };
      },
    };
  } else {
    storeRef.current.dispatch = dispatch;
  }

  useEffect(() => {
    if (sameStringList(previousRecentTickers.current, state.recentTickers)) return;
    previousRecentTickers.current = state.recentTickers;
    // Assembled when the write fires so it carries whatever config and recent
    // tickers are current by then, not the ones from this cursor move.
    scheduleConfigSave(
      () => ({ ...stateRef.current.config, recentTickers: stateRef.current.recentTickers }),
      { delayMs: LOW_PRIORITY_CONFIG_SAVE_DEBOUNCE_MS },
    );
  }, [state.config, state.recentTickers]);

  // A recent pane run changes only config.recentCommands; nothing else saves it.
  useEffect(() => {
    if (previousRecentCommands.current === state.config.recentCommands) return;
    previousRecentCommands.current = state.config.recentCommands;
    scheduleConfigSave(() => ({ ...stateRef.current.config, recentTickers: stateRef.current.recentTickers }));
  }, [state.config.recentCommands]);

  // Opening the empty bar changes only config.commandBarOpens, until it stops
  // counting; nothing else saves it.
  useEffect(() => {
    if (previousCommandBarOpens.current === state.config.commandBarOpens) return;
    previousCommandBarOpens.current = state.config.commandBarOpens;
    scheduleConfigSave(() => ({ ...stateRef.current.config, recentTickers: stateRef.current.recentTickers }));
  }, [state.config.commandBarOpens]);

  useEffect(() => {
    if (!desktopBridge) return;
    return desktopBridge.subscribeState((snapshot) => {
      if (desktopBridge.kind === "main" && typeof snapshot.mainStateRevision === "number") {
        if (snapshot.mainStateRevision < latestMainStateRevisionRef.current) return;
        latestMainStateRevisionRef.current = Math.max(
          latestMainStateRevisionRef.current,
          snapshot.mainStateRevision,
        );
      }
      if (typeof snapshot.stateSeq === "number") lastTakenStateSeqRef.current = snapshot.stateSeq;
      const currentSignature = serializeDesktopSnapshot(buildDesktopSnapshot(stateRef.current));
      const nextSignature = serializeDesktopSnapshot(snapshot);
      if (currentSignature === nextSignature) return;
      if (desktopBridge.kind === "main") {
        lastMainSyncRef.current = nextSignature;
      } else if (desktopBridge.paneId) {
        lastDetachedPaneSyncRef.current = serializePaneState(snapshot.paneState[desktopBridge.paneId] as PaneRuntimeState | undefined);
      }
      dispatch({ type: "HYDRATE_DESKTOP_SNAPSHOT", snapshot });
    });
  }, [buildDesktopSnapshot, desktopBridge, serializeDesktopSnapshot, serializePaneState]);

  useEffect(() => {
    if (desktopBridge?.kind !== "main" || !desktopBridge.syncMainState) return;
    const snapshot = buildDesktopSnapshot(stateRef.current);
    const signature = serializeDesktopSnapshot(snapshot);
    if (signature === lastMainSyncRef.current) return;
    lastMainSyncRef.current = signature;
    latestMainStateRevisionRef.current += 1;
    // A snapshot that did not arrive must not count as sent.
    fireAndForget(
      desktopBridge.syncMainState(
        { ...snapshot, mainStateRevision: latestMainStateRevisionRef.current },
        lastTakenStateSeqRef.current,
      ),
      "desktop.syncMainState",
      () => {
        if (lastMainSyncRef.current === signature) lastMainSyncRef.current = null;
      },
    );
  }, [
    buildDesktopSnapshot,
    desktopBridge,
    serializeDesktopSnapshot,
    state.config,
    state.focusedPaneId,
    state.paneState,
    state.statusBarVisible,
    state.brokerSyncErrors,
  ]);

  useEffect(() => {
    if (desktopBridge?.kind !== "main" || !desktopBridge.syncThemePreview) return;
    const theme = state.themePreview;
    if (lastThemePreviewSyncRef.current === theme) return;
    lastThemePreviewSyncRef.current = theme;
    fireAndForget(desktopBridge.syncThemePreview({ theme }), "desktop.setThemePreview", () => {
      if (lastThemePreviewSyncRef.current === theme) lastThemePreviewSyncRef.current = undefined;
    });
  }, [desktopBridge, state.themePreview]);

  // The system turning dark or light, for a theme that matches it.
  useEffect(() => {
    const sync = () => dispatch({ type: "SET_SYSTEM_APPEARANCE", appearance: systemAppearance() });
    sync();
    return subscribeSystemAppearance(sync);
  }, [dispatch]);

  // Every window previews the theme Settings is trying out in another one.
  useEffect(() => {
    if (!desktopBridge?.subscribeThemePreview) return;
    return desktopBridge.subscribeThemePreview((preview) => {
      lastThemePreviewSyncRef.current = preview.theme;
      dispatch({ type: "PREVIEW_THEME", theme: preview.theme });
    });
  }, [desktopBridge, dispatch]);

  useEffect(() => {
    if (desktopBridge?.kind !== "detached" || !desktopBridge.replaceDetachedPaneState || !desktopBridge.paneId) return;
    const paneSignature = serializePaneState(state.paneState[desktopBridge.paneId]);
    if (paneSignature === lastDetachedPaneSyncRef.current) return;
    lastDetachedPaneSyncRef.current = paneSignature;
    fireAndForget(
      desktopBridge.replaceDetachedPaneState(desktopBridge.paneId, state.paneState[desktopBridge.paneId] ?? {}),
      "desktop.replaceDetachedPaneState",
      () => {
        if (lastDetachedPaneSyncRef.current === paneSignature) lastDetachedPaneSyncRef.current = null;
      },
    );
  }, [desktopBridge, serializePaneState, state.paneState]);

  // A popped-out pane at work keeps its window when the main window shows
  // another tab: its window says so while it is (and that it is not, once
  // loaded, so a reload forgets an answer that went with it).
  const detachedPaneBusy = desktopBridge?.kind === "detached" && !!desktopBridge.paneId
    && !!state.busyPaneIds?.has(desktopBridge.paneId);
  const lastDetachedBusyRef = useRef<boolean | null>(null);
  useEffect(() => {
    if (desktopBridge?.kind !== "detached" || !desktopBridge.setPaneBusy) return;
    if (lastDetachedBusyRef.current === detachedPaneBusy) return;
    lastDetachedBusyRef.current = detachedPaneBusy;
    fireAndForget(desktopBridge.setPaneBusy(detachedPaneBusy), "desktop.setPaneBusy", () => {
      if (lastDetachedBusyRef.current === detachedPaneBusy) lastDetachedBusyRef.current = null;
    });
  }, [desktopBridge, detachedPaneBusy]);

  useLayoutEffect(() => {
    // The DOM renderer measures everything in grid cells, so resizing the cell is what actually scales panes and windows.
    if (syncFontScale(state.config.fontSize, state.config.rowHeight === "roomy") && typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
      window.dispatchEvent(new Event("resize"));
    }
  }, [state.config.fontSize, state.config.rowHeight]);

  // Every CSV the app exports (a table's Export CSV, the quote board's) writes the decimal mark the reader set.
  useLayoutEffect(() => {
    setCsvDecimal(state.config.csvDecimal);
  }, [state.config.csvDecimal]);

  useLayoutEffect(() => {
    stateRef.current = state;
    for (const listener of listenersRef.current) {
      listener();
    }
  }, [state]);

  usePersistSessionSnapshot(sessionStore, state, APP_SESSION_ID, APP_SESSION_SCHEMA_VERSION);

  return (
    <ThemeProvider themeId={effectiveThemeId} marketDirectionColors={state.config.marketDirectionColors} interfaceStyle={state.config.style}>
      <AppContext.Provider value={storeRef.current}>{children}</AppContext.Provider>
    </ThemeProvider>
  );
}
