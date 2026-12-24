import { useCallback, useMemo } from "react";
import { rowMoveKey, useKeybindings } from "../../../../../app/keybindings";
import { usePaneMenuItems } from "../../../../../components";
import type { TickerRowMove } from "../../../../../components/ticker/list-table-view";
import { t } from "../../../../../i18n";
import { watchlistTakesGroups } from "../../../../../portfolio/watchlist-groups";
import { placeWatchlistRows, setWatchlistOrder } from "../../../../../portfolio/watchlist-order";
import { useAppStateRef } from "../../../../../state/app/context";
import type { ContextMenuItem } from "../../../../../types/context-menu";
import type { TickerRecord, Watchlist } from "../../../../../types/ticker";
import { usePluginAppActions } from "../../../../runtime";
import { useSaveConfig } from "./save-config";

/** One notice at a time about a list's order. */
const NOTICE_KEY = "watchlist-row-order";

/**
 * The reader's own order of a personal watchlist's rows: a drag, the move-row keys and Move Up and Move Down in a row's
 * menu change it, each within the row's group, and Reset to Alphabetical drops it. Sorted by a column the rows stay
 * put, and a move says what allows it.
 */
export function useWatchlistRowOrder({ watchlist, sections, sorted, onClearSort, enabled }: {
  watchlist: Watchlist | null;
  /** The rows as shown, by group; one section for a list without groups. */
  sections: readonly (readonly TickerRecord[])[];
  /** Whether the rows follow a column's sort. */
  sorted: boolean;
  onClearSort: () => void;
  enabled: boolean;
}): { rowMove?: TickerRowMove; rowMenuItems?: (ticker: TickerRecord) => ContextMenuItem[] } {
  const stateRef = useAppStateRef();
  const save = useSaveConfig();
  const { notify } = usePluginAppActions();
  const keybindings = useKeybindings();
  const listId = watchlist && watchlistTakesGroups(watchlist) ? watchlist.id : null;
  const hasOrder = !!watchlist?.order;

  const move = useCallback((symbol: string, anchor: string, side: "before" | "after") => {
    if (!listId) return;
    const { config, tickers } = stateRef.current;
    const next = placeWatchlistRows(config, listId, tickers.values(), [symbol], { anchor, side });
    if (next !== config) save(next);
  }, [listId, save, stateRef]);

  const explainSort = useCallback(() => notify({
    type: "info",
    key: NOTICE_KEY,
    body: t("Clear the sort to move rows."),
    action: { label: t("Clear Sort"), onClick: onClearSort },
  }), [notify, onClearSort]);

  const reset = useCallback(() => {
    const { config } = stateRef.current;
    const order = config.watchlists.find((entry) => entry.id === listId)?.order;
    if (!listId || !order) return;
    save(setWatchlistOrder(config, listId, null));
    notify({
      type: "success",
      key: NOTICE_KEY,
      body: t("Rows are back in alphabetical order."),
      action: { label: t("Undo"), onClick: () => save(setWatchlistOrder(stateRef.current.config, listId, order)) },
    });
  }, [listId, notify, save, stateRef]);

  const rowMove = useMemo(() => listId ? { onMove: move, ...sorted ? { onBlocked: explainSort } : {} } : undefined, [explainSort, listId, move, sorted]);

  const rowMenuItems = useMemo(() => listId ? (ticker: TickerRecord): ContextMenuItem[] => {
    const symbol = ticker.metadata.ticker;
    const section = sections.find((rows) => rows.includes(ticker)) ?? [];
    const at = section.indexOf(ticker);
    const step = (id: string, label: string, direction: "up" | "down"): ContextMenuItem => {
      const beside = section[direction === "up" ? at - 1 : at + 1]?.metadata.ticker;
      return {
        id, label, accelerator: rowMoveKey(keybindings, direction),
        enabled: sorted || beside !== undefined,
        onSelect: () => {
          if (sorted) explainSort();
          else if (beside !== undefined) move(symbol, beside, direction === "up" ? "before" : "after");
        },
      };
    };
    return [
      step("watchlist:move-up", t("Move Up"), "up"),
      step("watchlist:move-down", t("Move Down"), "down"),
      ...hasOrder ? [{ id: "watchlist:reset-order", label: t("Reset to Alphabetical"), onSelect: reset }] : [],
    ];
  } : undefined, [explainSort, hasOrder, keybindings, listId, move, reset, sections, sorted]);

  usePaneMenuItems("portfolio-list-clear-sort", () => enabled && listId && sorted
    ? [{ id: "clear-sort", label: t("Clear Sort"), onSelect: onClearSort }]
    : null, [enabled, listId, onClearSort, sorted]);

  return { rowMove, rowMenuItems };
}
