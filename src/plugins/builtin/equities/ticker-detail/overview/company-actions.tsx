import { useCallback, useMemo, useRef, useState } from "react";
import { usePaneMenuItems } from "../../../../../components";
import { t, tf } from "../../../../../i18n";
import { useAppLanguage } from "../../../../../i18n/react";
import { Button } from "../../../../../components/ui";
import { AmbiguousCollectionTickerError, resolveCollectionTicker } from "../../../../../components/command-bar/workflow/collection-ticker";
import { addTickerToWatchlist, removeTickerFromWatchlist } from "../../../../../portfolio/mutations";
import { watchlistTakesGroups, withoutWatchlistGroupSymbols } from "../../../../../portfolio/watchlist-groups";
import { useAppDispatch, useAppGetState, useAppSelector } from "../../../../../state/app/context";
import { saveConfigImmediately } from "../../../../../state/config-save-scheduler";
import type { TickerRecord } from "../../../../../types/ticker";
import { FOLLOWING } from "../../../../../tickers/starter-symbols";
import { useUiCapabilities } from "../../../../../ui";
import { errorMessage } from "../../../../../utils/errors";
import { displayWidth } from "../../../../../utils/format";
import { displayTickerKey } from "../../../../../utils/exchanges";
import { getSharedRegistry } from "../../../../registry";
import { usePluginAppActions } from "../../../../runtime";

const WATCHLIST = "new-watchlist-pane";

/** Whether a watchlist holds this listing, under its own key or a saved record of the same listing. */
function listHolds(ticker: TickerRecord, tickers: ReadonlyMap<string, TickerRecord>, listId: string): boolean {
  try {
    return resolveCollectionTicker(ticker, tickers, "watchlist", listId).metadata.watchlists.includes(listId);
  } catch (error) {
    // More than one saved record of the listing is in the list.
    return error instanceof AmbiguousCollectionTickerError;
  }
}

// A symbol in any of your own watchlists reads as watched. The button adds to Following, and takes a
// symbol out of Following only: never out of another list or a portfolio, and never into a team's list.
export function WatchCompany({ ticker, width }: { ticker: TickerRecord; width: number }) {
  useAppLanguage();
  const { nativePaneChrome } = useUiCapabilities();
  const { createPaneFromTemplate, notify } = usePluginAppActions();
  const registry = getSharedRegistry();
  const dispatch = useAppDispatch();
  const getState = useAppGetState();
  const disabled = useAppSelector((state) => state.config.disabledPlugins);
  const canOpenList = registry?.paneTemplates.has(WATCHLIST) && !registry.getDisabledPaneTemplateOwner(WATCHLIST, disabled);
  const openList = useCallback((id: string) => {
    const saved = getState().config.watchlists.find((entry) => entry.id === id);
    if (saved && watchlistTakesGroups(saved)) createPaneFromTemplate(WATCHLIST, { values: { watchlistId: saved.id } });
  }, [createPaneFromTemplate, getState]);
  const watchlists = useAppSelector((state) => state.config.watchlists);
  const list = watchlists.find((entry) => entry.id === FOLLOWING.id);
  const tickers = useAppSelector((state) => state.tickers);
  const owner = useMemo(() => {
    try { return resolveCollectionTicker(ticker, tickers, "watchlist", FOLLOWING.id); }
    catch { return null; }
  }, [ticker, tickers]);
  const watching = !!list && !!owner?.metadata.watchlists.includes(list.id);
  // The first of your own lists besides Following that holds it.
  const elsewhere = useMemo(() => watchlists.find((entry) =>
    entry.id !== FOLLOWING.id && watchlistTakesGroups(entry) && listHolds(ticker, tickers, entry.id)), [ticker, tickers, watchlists]);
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
      const name = existing?.name ?? FOLLOWING.name;
      notify({
        type: "success",
        body: watching
          ? elsewhere
            ? tf("{symbol} removed from {name}. Still in {other}.", { symbol, name, other: elsewhere.name })
            : tf("{symbol} removed from {name}.", { symbol, name })
          : tf("{symbol} added to {name}.", { symbol, name }),
        ...(!watching && canOpenList ? { action: { label: t("View list"), onClick: () => openList(FOLLOWING.id) } } : {}),
      });
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }, [canOpenList, dispatch, elsewhere, getState, openList, owner, registry, symbol, ticker, watching, notify]);
  const changeWatch = useCallback(() => {
    toggle().catch((error) => notify({ type: "error", body: errorMessage(error) }));
  }, [notify, toggle]);

  const canWatch = !!registry && !!owner && (!list || watchlistTakesGroups(list));
  // Watched only in another of your lists: the button says so and opens that list.
  const shown = !watching && elsewhere ? elsewhere : list;
  const viewLabel = shown ? tf("Open {name} watchlist", { name: shown.name }) : "";
  const label = !watching && elsewhere ? viewLabel
    : watching && elsewhere ? tf("Remove {symbol} from {name}", { symbol, name: list!.name })
    : watching ? tf("Stop watching {symbol}", { symbol })
    : tf("Watch {symbol}", { symbol });
  const viewShown = useCallback(() => { if (shown) openList(shown.id); }, [openList, shown]);
  usePaneMenuItems("overview:company-actions", () => [
    ...(canWatch && (watching || !elsewhere) ? [{ id: "watch-company", label, onSelect: changeWatch }] : []),
    ...(canOpenList && shown && (canWatch || elsewhere) ? [{ id: shown.id === FOLLOWING.id ? "view-following" : "view-watchlist", label: viewLabel, onSelect: viewShown }] : []),
  ], [canWatch, canOpenList, changeWatch, elsewhere, label, shown, viewLabel, viewShown, watching]);
  if (!canWatch && !elsewhere) return null;
  const full = width >= 60 && displayWidth(symbol) <= 11;
  const watched = watching || !!elsewhere;
  // The primary action becomes a quiet confirmation once this listing is in a watchlist.
  return <Button label={label} title={!watching && elsewhere ? tf("{symbol} is in {name}. {action}", { symbol, name: elsewhere.name, action: viewLabel }) : label} stopPropagation
    variant={watched ? "plain" : "primary"} compact={width < 60} height={nativePaneChrome ? width < 60 ? 1.6 : 2 : 1}
    disabled={!watching && !!elsewhere && !canOpenList}
    pending={saving} pendingLabel={t("Saving…")}
    displayLabel={watched ? "✓ " + t("Watching") : full ? tf("+ Watch {symbol}", { symbol }) : t("+ Watch")}
    onPress={!watching && elsewhere ? viewShown : changeWatch} />;
}
