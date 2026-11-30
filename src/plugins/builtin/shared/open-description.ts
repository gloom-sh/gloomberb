import { useCallback } from "react";
import type { PaneHint } from "../../../components";
import { useAppGetState } from "../../../state/app/context";
import { publicTickerKey } from "../../../utils/exchanges";
import { usePluginAppActions, usePluginTickerActions } from "../../runtime";
import { descriptionPin } from "./description-pin";

/**
 * Opens a listing's DES (`descriptionPin`). Every pane's DES hand-off (`d`, a menu entry, a linked row) goes
 * through here, so none opens `NEE:XNYS` beside the `NEE` already on screen.
 */
export function useOpenDescription(): (ticker: string, exchange?: string) => void {
  const { pinTicker } = usePluginTickerActions();
  const getState = useAppGetState();
  return useCallback((ticker: string, exchange?: string) => {
    const pin = descriptionPin(ticker, exchange, (symbol) => getState().tickers.get(symbol)?.metadata.exchange);
    pinTicker(pin.symbol, pin.options);
  }, [getState, pinTicker]);
}

/** Standard `d` (DES), `f` (FA), `g` (Graph) footer jump hints for a ticker row. */
export function useTickerJumpHints() {
  const openDescription = useOpenDescription();
  const { createPaneFromTemplate } = usePluginAppActions();
  return useCallback((
    symbol: string | null | undefined,
    options: {
      exchange?: string;
      ids?: { des?: string; fa?: string; graph?: string };
    } = {},
  ): PaneHint[] => {
    if (!symbol) return [];
    const target = options.exchange ? publicTickerKey(symbol, options.exchange) : symbol;
    return [
      { id: options.ids?.des ?? "description", key: "d", label: "es", onPress: () => openDescription(symbol, options.exchange) },
      { id: options.ids?.fa ?? "financials", key: "f", label: "a", onPress: () => createPaneFromTemplate("financial-analysis-pane", { symbol: target }) },
      { id: options.ids?.graph ?? "chart", key: "g", label: "raph", onPress: () => createPaneFromTemplate("chart-composer-pane", { arg: target }) },
    ];
  }, [createPaneFromTemplate, openDescription]);
}
