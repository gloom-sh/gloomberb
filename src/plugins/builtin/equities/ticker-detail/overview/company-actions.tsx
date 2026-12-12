import { useCallback, useMemo, useRef, useState } from "react";
import { usePaneMenuItems } from "../../../../../components";
import { Button } from "../../../../../components/ui";
import { resolveCollectionTicker } from "../../../../../components/command-bar/workflow/collection-ticker";
import { addTickerToWatchlist, removeTickerFromWatchlist } from "../../../../../portfolio/mutations";
import { watchlistTakesGroups, withoutWatchlistGroupSymbols } from "../../../../../portfolio/watchlist-groups";
import { useAppDispatch, useAppGetState, useAppSelector } from "../../../../../state/app/context";
import { saveConfigImmediately } from "../../../../../state/config-save-scheduler";
import type { TickerRecord } from "../../../../../types/ticker";
import { FOLLOWING } from "../../../../../tickers/starter-symbols";
import { errorMessage } from "../../../../../utils/errors";
import { displayTickerKey } from "../../../../../utils/exchanges";
import { getSharedRegistry } from "../../../../registry";
import { usePluginAppActions } from "../../../../runtime";

const WATCHLIST = "new-watchlist-pane";

// Keep personal choices separate from the starter symbols. Never add to a
// shared watchlist, or remove a symbol from another list or portfolio.
export function WatchCompany({ ticker, width }: { ticker: TickerRecord; width: number }) {
  const { createPaneFromTemplate, notify } = usePluginAppActions();
  const registry = getSharedRegistry();
  const dispatch = useAppDispatch();
  const getState = useAppGetState();
  const disabled = useAppSelector((state) => state.config.disabledPlugins);
  const canOpenList = registry?.paneTemplates.has(WATCHLIST) && !registry.getDisabledPaneTemplateOwner(WATCHLIST, disabled);
  const openList = useCallback(() => {
    const saved = getState().config.watchlists.find((entry) => entry.id === FOLLOWING.id);
    if (saved && watchlistTakesGroups(saved)) createPaneFromTemplate(WATCHLIST, { values: { watchlistId: saved.id } });
  }, [createPaneFromTemplate, getState]);
  const list = useAppSelector((state) => state.config.watchlists.find((entry) => entry.id === FOLLOWING.id));
  const tickers = useAppSelector((state) => state.tickers);
  const owner = useMemo(() => {
    try { return resolveCollectionTicker(ticker, tickers, "watchlist", FOLLOWING.id); }
    catch { return null; }
  }, [ticker, tickers]);
  const watching = !!list && !!owner?.metadata.watchlists.includes(list.id);
  const symbol = displayTickerKey(ticker.metadata.ticker);
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const toggle = useCallback(async () => {
    if (busy.current || !registry || !owner) return;
    busy.current = true;
    setSaving(true);
    try {
      const current = getState();
      const existing = current.config.watchlists.find((entry) => entry.id === FOLLOWING.id);
      if (existing && !watchlistTakesGroups(existing)) return;
      if (!existing) {
        const config = { ...current.config, watchlists: [...current.config.watchlists, FOLLOWING] };
        dispatch({ type: "SET_CONFIG", config });
        await saveConfigImmediately(config);
      }
      const saved = resolveCollectionTicker(ticker, getState().tickers, "watchlist", FOLLOWING.id);
      const result = (watching ? removeTickerFromWatchlist : addTickerToWatchlist)(saved, FOLLOWING.id);
      if (!result.changed) return;
      await registry.tickerRepository.saveTicker(result.ticker);
      dispatch({ type: "UPDATE_TICKER", ticker: result.ticker });
      if (watching) {
        const { config } = getState();
        const next = withoutWatchlistGroupSymbols(config, FOLLOWING.id, [saved.metadata.ticker]);
        if (next !== config) {
          dispatch({ type: "SET_CONFIG", config: next });
          await saveConfigImmediately(next);
        }
      }
      notify({
        type: "success",
        body: `${symbol} ${watching ? "removed from" : "added to"} ${existing?.name ?? FOLLOWING.name}.`,
        ...(!watching && canOpenList ? { action: { label: "View list", onClick: openList } } : {}),
      });
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }, [canOpenList, dispatch, getState, openList, owner, registry, symbol, ticker, watching, notify]);
  const changeWatch = useCallback(() => {
    toggle().catch((error) => notify({ type: "error", body: errorMessage(error) }));
  }, [notify, toggle]);

  const canWatch = registry && owner && (!list || watchlistTakesGroups(list));
  const label = watching ? `Stop watching ${symbol}` : `Watch ${symbol}`;
  usePaneMenuItems("overview:company-actions", () => [
    ...(canWatch ? [{ id: "watch-company", label, onSelect: changeWatch }] : []),
    ...(canOpenList && list && canWatch ? [{ id: "view-following", label: `Open ${list.name} watchlist`, onSelect: openList }] : []),
  ], [canWatch, canOpenList, changeWatch, label, list, openList]);
  if (!canWatch) return null;
  const full = width >= 51 && symbol.length <= 11;
  return <Button label={label} title={label} stopPropagation variant={watching ? "secondary" : "primary"}
    compact={width < 44} height={width < 44 ? 1 : 2}
    pending={saving} pendingLabel="Saving…" displayLabel={watching ? "Watching" : full ? `+ Watch ${symbol}` : "+ Watch"}
    onPress={changeWatch} />;
}
