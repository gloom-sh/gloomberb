/** App-state hooks a plugin pane legitimately needs. */
import { useEffect } from "react";

import {
  useAppDispatch,
  useAppSelector,
  usePaneCollection as usePaneCollectionInternal,
  usePaneInstanceId as usePaneInstanceIdInternal,
  usePaneTicker as usePaneTickerInternal,
} from "../state/app/context";
import type { AppConfig } from "../types/config";
import type { AppState } from "../state/app/context";

export function useAppConfig(): AppConfig {
  return useAppSelector((state) => state.config);
}

export function useBrokerAccounts(): AppState["brokerAccounts"] {
  return useAppSelector((state) => state.brokerAccounts);
}

export function useTickers(): AppState["tickers"] {
  return useAppSelector((state) => state.tickers);
}

/** Escape hatches for panes that need state this module has not named yet. */
export { AppContext, PaneInstanceProvider, useAppDispatch, useAppSelector, usePaneSettingValue, usePaneTitle } from "../state/app/context";

/**
 * Pane state at the top level rather than inside the plugin's namespace, for the few values the app
 * itself resolves across panes: the cursor symbol a follower pane reads is the clearest case.
 */
export { usePaneStateValue } from "../state/app/context";

export const usePaneInstanceId = usePaneInstanceIdInternal;
export const usePaneCollection = usePaneCollectionInternal;
export const usePaneTicker = usePaneTickerInternal;

/** The pane's symbol, ticker and bound contract without its financials. */
export { usePaneTickerIdentity } from "../state/hooks/pane-ticker";
export type { PaneTickerIdentity } from "../state/hooks/pane-ticker";

/** Declares that this pane owns keyboard input while `captured` is true, so the app stops routing keys to global shortcuts. */
export function useInputCapture(captured: boolean): void {
  const dispatch = useAppDispatch();
  useEffect(() => {
    if (!captured) return;
    dispatch({ type: "SET_INPUT_CAPTURED", captured: true });
    return () => {
      dispatch({ type: "SET_INPUT_CAPTURED", captured: false });
    };
  }, [captured, dispatch]);
}
