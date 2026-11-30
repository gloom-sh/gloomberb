import { useCallback } from "react";
import { useAppStateRef, usePaneInstanceId } from "../state/app/context";
import { TICKER_RESEARCH_PANE_ID } from "../types/config";
import { resolveTickerActivation } from "../layout/ticker-navigation";
import { usePluginAppActions, usePluginTickerActions } from "../plugins/runtime";

/**
 * Shared Enter routing for panes that publish a cursor symbol: reuse the Ticker Research pane
 * already bound to this one, or a pinned one the layout has, instead of stacking another pane on
 * top of it (`resolveTickerActivation`). A pane of saved rows passes the row's venue as `exchange`,
 * so the row opens the listing it shows (`PinTickerOptions.exchange`).
 */
export function useTickerSourceActivate(): (
  symbol: string,
  options?: { newPane?: boolean; floating?: boolean; exchange?: string },
) => void {
  const paneId = usePaneInstanceId();
  const stateRef = useAppStateRef();
  const { pinTicker } = usePluginTickerActions();
  const { focusPane } = usePluginAppActions();

  return useCallback((symbol: string, options?: { newPane?: boolean; floating?: boolean; exchange?: string }) => {
    const activation = resolveTickerActivation(stateRef.current.config.layout, paneId, options);
    if (activation.kind === "focus") {
      focusPane(activation.paneId);
      return;
    }
    pinTicker(symbol, {
      floating: options?.floating ?? true,
      forceNewPane: options?.newPane,
      paneType: TICKER_RESEARCH_PANE_ID,
      ...(options?.exchange !== undefined ? { exchange: options.exchange } : {}),
      ...(activation.reusePaneId ? { reusePaneId: activation.reusePaneId } : {}),
    });
  }, [focusPane, paneId, pinTicker, stateRef]);
}
