import type { AppConfig } from "../../../types/config";
import { matchSystemThemes, pickTheme } from "../../../theme/themes";
import { systemAppearance } from "../../../theme/system-appearance";
import { includedBrokerAccounts } from "../../../brokers/account-choice";
import { updateKeybindingsConfig } from "../../../app/keybindings/config";
import { recordCommandBarOpen } from "../../../app/command-bar-intro";
import { resolveTickerFinancialsQuoteState } from "../../../market-data/quotes/resolution";
import { withWatchlistOrderFollowing } from "../../../portfolio/watchlist-order";
import {
  bringFloatingToFront,
  clearTickerBindings,
  clonePaneStateMap,
  focusPaneState,
  restoreSavedPaneState,
  getChosenThemeId,
  getEffectiveThemeId,
  getFocusedCollectionId,
  getPaneOrder,
  getPanelFocusTarget,
  getTopFloatingPaneId,
  hydrateDesktopSnapshot,
  linkedSourceIds,
  nextRecentCommands,
  nextRecentTickers,
  reconcilePaneState,
  resolveCollectionForPane,
  resolveTickerForPane,
  syncConfigActiveLayoutState,
  withFocusedPane,
} from "./layout";
import { keepBusyPanes } from "./busy-panes";
import { reduceFullView } from "./full-view";
import { reduceLayoutAction } from "./layout-reducer";
import { paneStateChoiceKeys, pluginChoiceKey, withPaneChoices } from "./pane-choices";
import type { AppAction, AppState, CollectionSortPreference, PaneRuntimeState } from "./types";
import type { AppSessionSnapshot } from "../session-persistence";

export {
  clonePaneStateMap,
  getChosenThemeId,
  getEffectiveThemeId,
  getFocusedCollectionId,
  linkedSourceIds,
  resolveCollectionForPane,
  resolveTickerForPane,
  syncConfigActiveLayoutState,
};
export { getFocusedTickerSymbol } from "./instrument";
export type { AppAction, AppState, CollectionSortPreference, PaneRuntimeState };

const defaultInputCaptureOwner = {};

/** One more open of the empty command bar; past the introduction the count stays put. */
function countEmptyCommandBarOpen(state: AppState): AppState {
  const commandBarOpens = recordCommandBarOpen(state.config.commandBarOpens);
  return commandBarOpens === state.config.commandBarOpens
    ? state
    : { ...state, config: { ...state.config, commandBarOpens } };
}

export function appReducer(state: AppState, action: AppAction): AppState {
  if (action.type === "REPLACE_ACCOUNT_WORKSPACE") {
    return {
      ...createInitialState(action.config),
      tickers: action.tickers,
      initialized: state.initialized,
      statusBarVisible: state.statusBarVisible,
      updateAvailable: state.updateAvailable,
      updateProgress: state.updateProgress,
      updateCheckInProgress: state.updateCheckInProgress,
      updateNotice: state.updateNotice,
    };
  }
  // A pane at work goes along when another layout takes the screen, or the
  // change would release it with its work (busy-panes.ts). A full view gives
  // the window back to a layout that is chosen or shown a pane (full-view.ts).
  return reduceFullView(state, keepBusyPanes(state, reduceAppAction(state, action), action), action);
}

/** The tickers and, for the watchlists the user put in order, the places of those that joined or left. */
function withTickers(state: AppState, tickers: AppState["tickers"]): AppState {
  return { ...state, tickers, config: withWatchlistOrderFollowing(state.config, state.tickers, tickers) };
}

function reduceAppAction(state: AppState, action: AppAction): AppState {
  const layoutState = reduceLayoutAction(state, action);
  if (layoutState) return layoutState;

  switch (action.type) {
    case "SET_CONFIG": {
      // A config that leaves the layouts alone (a broker sync, a setting) keeps
      // the layout undo history; one that replaces them starts it over.
      const sameLayouts = action.config.layout === state.config.layout
        && action.config.layouts === state.config.layouts
        && action.config.activeLayoutIndex === state.config.activeLayoutIndex;
      return withFocusedPane(
        { ...state, themePreview: null, layoutHistory: sameLayouts ? state.layoutHistory : {} },
        action.config,
        {
          paneState: {
            ...state.paneState,
            ...(restoreSavedPaneState(action.config, state.paneState) ?? {}),
          },
        },
      );
    }

    case "SET_ONBOARDING_STATE":
      return {
        ...state,
        config: {
          ...state.config,
          onboardingComplete: action.complete,
          onboardingProgress: action.progress,
        },
      };

    case "SET_KEYBINDINGS":
      return { ...state, config: updateKeybindingsConfig(state.config, action.keybindings) };

    case "SET_STAR_PROMPT":
      return { ...state, config: { ...state.config, starPrompt: action.starPrompt } };

    case "SET_TICKERS":
      return withTickers(state, action.tickers);

    case "UPDATE_TICKER": {
      const tickers = new Map(state.tickers);
      tickers.set(action.ticker.metadata.ticker, action.ticker);
      return withTickers(state, tickers);
    }

    case "REMOVE_TICKER": {
      const tickers = new Map(state.tickers);
      tickers.delete(action.symbol);
      const financials = new Map(state.financials);
      financials.delete(action.symbol);
      const paneState: Record<string, PaneRuntimeState> = {};
      for (const [paneId, currentState] of Object.entries(state.paneState)) {
        paneState[paneId] = currentState.cursorSymbol === action.symbol
          ? { ...currentState, cursorSymbol: null }
          : currentState;
      }
      const layout = clearTickerBindings(state.config.layout, action.symbol);
      return withFocusedPane({
        ...state,
        tickers,
        financials,
        paneState,
        recentTickers: state.recentTickers.filter((symbol) => symbol !== action.symbol),
      }, { ...withTickers(state, tickers).config, layout }, { paneState });
    }

    case "SET_FINANCIALS": {
      const financials = new Map(state.financials);
      financials.set(action.symbol, resolveTickerFinancialsQuoteState(action.data)!);
      return { ...state, financials };
    }

    case "MERGE_QUOTE": {
      const financials = new Map(state.financials);
      const current = state.financials.get(action.symbol);
      financials.set(action.symbol, resolveTickerFinancialsQuoteState(current, action.quote)!);
      return { ...state, financials };
    }

    case "HYDRATE_FINANCIALS": {
      if (action.financials.size === 0) return state;
      const financials = new Map(state.financials);
      for (const [symbol, data] of action.financials) {
        financials.set(symbol, resolveTickerFinancialsQuoteState(data)!);
      }
      return { ...state, financials };
    }

    case "TRACK_TICKER":
      return { ...state, recentTickers: nextRecentTickers(state.recentTickers, action.symbol) };

    case "RECORD_COMMAND": {
      // Kept in config, not beside it like the recent tickers: a pane run is
      // followed by a layout save, which writes the config as it stands and
      // would drop a list held anywhere else.
      const arg = action.arg?.trim();
      const current = state.config.recentCommands ?? [];
      const recentCommands = nextRecentCommands(current, {
        id: action.id,
        label: action.label,
        ...(arg ? { arg } : {}),
      });
      return recentCommands === current ? state : { ...state, config: { ...state.config, recentCommands } };
    }

    case "SET_ACTIVE_PANEL": {
      if (action.preserveFocus) return state;
      const paneId = getPanelFocusTarget(state.config.layout, action.panel);
      return paneId ? focusPaneState(state, paneId) : state;
    }

    case "TOGGLE_COMMAND_BAR":
      return state.commandBarOpen
        ? { ...state, commandBarOpen: false, commandBarQuery: "", commandBarLaunchRequest: null, themePreview: null }
        : { ...countEmptyCommandBarOpen(state), commandBarOpen: true, commandBarQuery: "", commandBarLaunchRequest: null };

    case "SET_COMMAND_BAR": {
      const launchRequest = action.open && action.launch
        ? {
            ...action.launch,
            sequence: (state.commandBarLaunchRequest?.sequence ?? 0) + 1,
          }
        : null;
      // Only an open onto the empty bar counts: one that runs text or goes
      // straight to a search never shows the bar's own list.
      const opensEmpty = action.open && !state.commandBarOpen && !launchRequest && !action.query;
      return {
        ...(opensEmpty ? countEmptyCommandBarOpen(state) : state),
        commandBarOpen: action.open,
        commandBarQuery: action.open ? (action.query ?? "") : "",
        commandBarLaunchRequest: launchRequest,
        themePreview: action.open ? state.themePreview : null,
      };
    }

    case "SET_COMMAND_BAR_QUERY":
      return { ...state, commandBarQuery: action.query };

    case "SET_REFRESHING": {
      const refreshing = new Set(state.refreshing);
      if (action.refreshing) refreshing.add(action.symbol);
      else refreshing.delete(action.symbol);
      return { ...state, refreshing };
    }

    case "SET_BROKER_ACCOUNTS": {
      // An account the user left out of the profile is shown nowhere, whoever read it.
      const instance = state.config.brokerInstances.find((entry) => entry.id === action.instanceId);
      return {
        ...state,
        brokerAccounts: {
          ...state.brokerAccounts,
          [action.instanceId]: instance ? includedBrokerAccounts(instance, action.accounts) : action.accounts,
        },
      };
    }

    case "SET_BROKER_SYNC_ERROR": {
      if (!state.config.brokerInstances.some((instance) => instance.id === action.instanceId)) return state;
      const brokerSyncErrors = { ...state.brokerSyncErrors };
      if (action.error) brokerSyncErrors[action.instanceId] = action.error;
      else delete brokerSyncErrors[action.instanceId];
      return { ...state, brokerSyncErrors };
    }

    case "SET_INITIALIZED":
      return { ...state, initialized: true };

    case "TOGGLE_STATUS_BAR":
      return { ...state, statusBarVisible: !state.statusBarVisible };

    case "SET_THEME":
      if (state.config.theme === action.theme && getChosenThemeId(state) === action.theme && state.themePreview == null) return state;
      return { ...state, themePreview: null, config: pickTheme(state.config, action.theme, state.systemAppearance) };

    case "MATCH_SYSTEM_THEME":
      return { ...state, themePreview: null, config: matchSystemThemes(state.config, action.on, state.systemAppearance) };

    case "SET_SYSTEM_APPEARANCE":
      return state.systemAppearance === action.appearance ? state : { ...state, systemAppearance: action.appearance };

    case "PREVIEW_THEME":
      if (state.themePreview === action.theme) return state;
      return { ...state, themePreview: action.theme };

    case "SET_UPDATE_AVAILABLE":
      return { ...state, updateAvailable: action.release, updateNotice: action.release ? null : state.updateNotice };

    case "SET_UPDATE_PROGRESS":
      return { ...state, updateProgress: action.progress, updateNotice: action.progress ? null : state.updateNotice };

    case "SET_UPDATE_CHECK_IN_PROGRESS":
      return { ...state, updateCheckInProgress: action.checking };

    case "SET_UPDATE_NOTICE":
      return { ...state, updateNotice: action.notice };

    case "SET_DISABLED_PLUGINS": {
      const config = { ...state.config, disabledPlugins: action.disabledPlugins };
      return Object.prototype.hasOwnProperty.call(action, "focusedPaneId")
        ? withFocusedPane(state, config, { focusedPaneId: action.focusedPaneId ?? null })
        : { ...state, config };
    }

    case "SET_INPUT_CAPTURED": {
      const owner = action.owner ?? defaultInputCaptureOwner;
      const owners = state.inputCaptureOwners ?? (state.inputCaptured ? [defaultInputCaptureOwner] : []);
      const inputCaptureOwners = new Set(owners);
      if (inputCaptureOwners.has(owner) === action.captured) return state;
      if (action.captured) inputCaptureOwners.add(owner);
      else inputCaptureOwners.delete(owner);
      return { ...state, inputCaptureOwners, inputCaptured: inputCaptureOwners.size > 0 };
    }

    case "SET_EXCHANGE_RATE": {
      const exchangeRates = new Map(state.exchangeRates);
      exchangeRates.set(action.currency, action.rate);
      return { ...state, exchangeRates };
    }

    case "HYDRATE_EXCHANGE_RATES": {
      if (action.exchangeRates.size === 0) return state;
      const exchangeRates = new Map(state.exchangeRates);
      for (const [currency, rate] of action.exchangeRates) {
        exchangeRates.set(currency, rate);
      }
      return { ...state, exchangeRates };
    }

    case "FOCUS_PANE": {
      return focusPaneState(state, action.paneId, action.trackTicker ?? true);
    }

    case "FOCUS_NEXT": {
      if (action.paneOrder.length === 0) return state;
      const currentIndex = state.focusedPaneId ? action.paneOrder.indexOf(state.focusedPaneId) : -1;
      const nextPaneId = action.paneOrder[(currentIndex + 1) % action.paneOrder.length]!;
      return focusPaneState(state, nextPaneId);
    }

    case "FOCUS_PREV": {
      if (action.paneOrder.length === 0) return state;
      const focusedIndex = state.focusedPaneId ? action.paneOrder.indexOf(state.focusedPaneId) : -1;
      const currentIndex = focusedIndex >= 0 ? focusedIndex : 0;
      const nextPaneId = action.paneOrder[(currentIndex - 1 + action.paneOrder.length) % action.paneOrder.length]!;
      return focusPaneState(state, nextPaneId);
    }

    case "HYDRATE_DESKTOP_SNAPSHOT":
      return hydrateDesktopSnapshot(state, action.snapshot);

    case "UPDATE_PANE_STATE": {
      // Written in this session, even with the value it holds: see pane-choices.ts.
      const chosen = withPaneChoices(state, action.paneId, Object.keys(action.patch));
      const current = state.paneState[action.paneId] ?? {};
      if (Object.keys(action.patch).every((key) => Object.is(current[key], action.patch[key]))) {
        return chosen;
      }
      const nextState = { ...current, ...action.patch };
      const recentTickers = Object.prototype.hasOwnProperty.call(action.patch, "cursorSymbol")
        ? nextRecentTickers(state.recentTickers, typeof nextState.cursorSymbol === "string" ? nextState.cursorSymbol : null)
        : state.recentTickers;
      const paneState = {
        ...state.paneState,
        [action.paneId]: nextState,
      };
      return {
        ...chosen,
        config: syncConfigActiveLayoutState(state.config, paneState, state.focusedPaneId),
        paneState,
        recentTickers,
      };
    }

    case "REPLACE_PANE_STATE": {
      const chosen = withPaneChoices(state, action.paneId, paneStateChoiceKeys(action.state));
      const current = state.paneState[action.paneId] ?? {};
      const nextState = action.state;
      if (Object.is(current, nextState)) return chosen;
      const paneState = {
        ...state.paneState,
        [action.paneId]: nextState,
      };
      const recentTickers = current.cursorSymbol !== nextState.cursorSymbol
        ? nextRecentTickers(state.recentTickers, typeof nextState.cursorSymbol === "string" ? nextState.cursorSymbol : null)
        : state.recentTickers;
      return {
        ...chosen,
        config: syncConfigActiveLayoutState(state.config, paneState, state.focusedPaneId),
        paneState,
        recentTickers,
      };
    }

    case "UPDATE_PLUGIN_PANE_STATE": {
      const chosen = withPaneChoices(state, action.paneId, [pluginChoiceKey(action.pluginId, action.key)]);
      const current = state.paneState[action.paneId] ?? {};
      const currentPluginState = current.pluginState ?? {};
      const currentPluginValues = currentPluginState[action.pluginId] ?? {};
      if (Object.is(currentPluginValues[action.key], action.value)) {
        return chosen;
      }
      const paneState = {
        ...state.paneState,
        [action.paneId]: {
          ...current,
          pluginState: {
            ...currentPluginState,
            [action.pluginId]: {
              ...currentPluginValues,
              [action.key]: action.value,
            },
          },
        },
      };
      return {
        ...chosen,
        config: syncConfigActiveLayoutState(state.config, paneState, state.focusedPaneId),
        paneState,
      };
    }

    case "CHOOSE_PANE_STATE":
      return withPaneChoices(state, action.paneId, [action.key]);

    case "SET_PANE_BUSY": {
      if ((state.busyPaneIds?.has(action.paneId) ?? false) === action.busy) return state;
      const busyPaneIds = new Set(state.busyPaneIds);
      if (action.busy) busyPaneIds.add(action.paneId);
      else busyPaneIds.delete(action.paneId);
      return { ...state, busyPaneIds: busyPaneIds.size > 0 ? busyPaneIds : undefined };
    }

    default:
      return state;
  }
}

export function createInitialState(config: AppConfig, sessionSnapshot: AppSessionSnapshot | null = null): AppState {
  const activeSavedLayout = config.layouts[config.activeLayoutIndex];
  const savedPaneState = activeSavedLayout?.paneState ? clonePaneStateMap(activeSavedLayout.paneState) : {};
  const sessionPaneState = sessionSnapshot?.paneState ? clonePaneStateMap(sessionSnapshot.paneState) : {};
  const paneState = reconcilePaneState(config, { ...sessionPaneState, ...savedPaneState });
  const defaultFocusedPaneId = getTopFloatingPaneId(config.layout) ?? getPaneOrder(config.layout)[0] ?? null;
  const requestedFocusedPaneId = activeSavedLayout?.focusedPaneId ?? sessionSnapshot?.focusedPaneId ?? null;
  const focusedPaneId = requestedFocusedPaneId
    && config.layout.instances.some((instance) => instance.instanceId === requestedFocusedPaneId)
    ? requestedFocusedPaneId
    : defaultFocusedPaneId;
  const focusedLayout = focusedPaneId ? bringFloatingToFront(config.layout, focusedPaneId) : config.layout;
  const focusedConfig = syncConfigActiveLayoutState(
    focusedLayout === config.layout ? config : { ...config, layout: focusedLayout },
    paneState,
    focusedPaneId,
  );
  return {
    config: focusedConfig,
    tickers: new Map(),
    financials: new Map(),
    exchangeRates: new Map([["USD", 1]]),
    brokerAccounts: {},
    brokerSyncErrors: {},
    focusedPaneId,
    previousFocusedPaneId: null,
    paneState,
    recentTickers: config.recentTickers,
    commandBarOpen: false,
    commandBarQuery: "",
    commandBarLaunchRequest: null,
    themePreview: null,
    systemAppearance: systemAppearance(),
    refreshing: new Set(),
    initialized: false,
    statusBarVisible: sessionSnapshot?.statusBarVisible !== false,
    inputCaptured: false,
    updateAvailable: null,
    updateProgress: null,
    updateCheckInProgress: false,
    updateNotice: null,
    layoutHistory: {},
    // Where the app was closed; it shows only while that full view is on offer.
    activeFullViewId: sessionSnapshot?.activeFullViewId ?? null,
  };
}
