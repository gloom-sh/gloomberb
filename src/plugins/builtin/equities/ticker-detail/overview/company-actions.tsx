import { useCallback, useMemo, useRef, useState } from "react";
import { usePaneMenuItems } from "../../../../../components";
import { Button } from "../../../../../components/ui";
import { resolveCollectionTicker } from "../../../../../components/command-bar/workflow/collection-ticker";
import { addTickerToWatchlist, removeTickerFromWatchlist } from "../../../../../portfolio/mutations";
import { watchlistTakesGroups, withoutWatchlistGroupSymbols } from "../../../../../portfolio/watchlist-groups";
import { useAppDispatch, useAppGetState, useAppSelector } from "../../../../../state/app/context";
import { saveConfigImmediately } from "../../../../../state/config-save-scheduler";
import { colors } from "../../../../../theme/colors";
import type { FinancialStatement } from "../../../../../types/financials";
import type { TickerRecord } from "../../../../../types/ticker";
import { Box, Text, TextAttributes } from "../../../../../ui";
import { FOLLOWING } from "../../../../../tickers/starter-symbols";
import { errorMessage } from "../../../../../utils/errors";
import { displayTickerKey } from "../../../../../utils/exchanges";
import { formatCompact } from "../../../../../utils/format";
import { getSharedRegistry } from "../../../../registry";
import { usePluginAppActions } from "../../../../runtime";
import { annualRevenueMove, FINANCIALS } from "./model";
import type { OverviewFunctionLink } from "./types";

const ASK = "askg-pane";
const WATCHLIST = "new-watchlist-pane";

// Keep personal choices separate from the starter symbols. Never add to a
// shared watchlist, or remove a symbol from another list or portfolio.
export function CompanyActions({ ticker, statements, onOpen, width }: {
  ticker: TickerRecord;
  statements?: FinancialStatement[];
  onOpen: (link: OverviewFunctionLink) => void;
  width: number;
}) {
  const { createPaneFromTemplate, notify } = usePluginAppActions();
  const registry = getSharedRegistry();
  const dispatch = useAppDispatch();
  const getState = useAppGetState();
  const disabled = useAppSelector((state) => state.config.disabledPlugins);
  const canAsk = registry?.paneTemplates.has(ASK) && !registry.getDisabledPaneTemplateOwner(ASK, disabled);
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

  const move = useMemo(() => statements && annualRevenueMove(statements), [statements]);
  const ask = useCallback(() => createPaneFromTemplate(ASK, {
    arg: move ? `What drove the change in ${symbol} revenue between the years ending ${move.from} and ${move.to}? Cite the filings.`
      : `What changed for ${symbol} since its last earnings report? Cite the sources.`,
  }), [createPaneFromTemplate, move, symbol]);
  const financials = useCallback(() => onOpen(FINANCIALS), [onOpen]);
  const canWatch = registry && owner && (!list || watchlistTakesGroups(list));
  const watchLabel = watching ? `Stop watching ${symbol}` : `Watch ${symbol}`;
  const askLabel = move ? "Ask what changed" : `Ask about ${symbol}`;
  usePaneMenuItems("overview:company-actions", () => [
    ...(canWatch ? [{ id: "watch-company", label: watchLabel, onSelect: changeWatch }] : []),
    ...(canOpenList && list && canWatch ? [{ id: "view-following", label: `Open ${list.name} watchlist`, onSelect: openList }] : []),
    ...(move ? [{ id: "view-statements", label: "View annual statements", onSelect: financials }] : []),
    ...(canAsk ? [{ id: "ask-company", label: askLabel, onSelect: ask }] : []),
  ], [ask, askLabel, canAsk, canOpenList, canWatch, financials, list, move, openList, changeWatch, watchLabel]);
  return (
    <Box flexDirection="column" gap={0}>
      {move && (
        <Box flexDirection="column">
          <Text attributes={TextAttributes.BOLD} fg={colors.textBright}>
            {`Annual revenue ${move.change < 0 ? "fell" : "rose"} ${Math.abs(move.change).toFixed(1)}%`}
          </Text>
          <Text fg={colors.textMuted}>{`${move.from.slice(0, 7)}  ${formatCompact(move.prior)}  ·  ${move.to.slice(0, 7)}  ${formatCompact(move.current)} ${move.currency}`}</Text>
        </Box>
      )}
      <Box flexDirection="row" alignItems="center" gap={1} flexShrink={0}>
        {canWatch && <Button compact label={watchLabel} title={watchLabel} stopPropagation variant={watching ? "secondary" : "primary"}
          pending={saving} pendingLabel="Saving…" displayLabel={watching ? "Watching" : width >= 51 ? watchLabel : "Watch"} onPress={changeWatch} />}
        {canAsk && <Button compact variant="secondary" label={askLabel} stopPropagation onPress={ask} displayLabel={width >= 45 ? askLabel : "Ask"} />}
        {move && width >= 32 && <Button compact variant="plain" label="View annual statements" stopPropagation onPress={financials} displayLabel="Statements" />}
      </Box>
    </Box>
  );
}
