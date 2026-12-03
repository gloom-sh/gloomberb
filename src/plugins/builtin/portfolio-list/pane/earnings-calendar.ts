import { usePaneMenuItems } from "../../../../components";
import { t } from "../../../../i18n";
import type { Portfolio, Watchlist } from "../../../../types/ticker";
import { getSharedRegistry } from "../../../registry";
import { usePluginAppActions } from "../../../runtime";
import { ADD_TO_CALENDAR, useAddToCalendar } from "../../account-management/calendar-link-dialog";
import { COLLECTION_SETTING, collectionScope } from "../../earnings/scope";

/** ERN, which opens the earnings board without tickers. */
const EARNINGS_CALENDAR_TEMPLATE = "earnings-calendar-pane";

/**
 * "Earnings Calendar" in the pane menu: the earnings board in a window of its own, its Names filter on the list on
 * screen, by id. Only for a list with tickers, once setup is done, and while Earnings is on; never in the empty
 * state or a row's menu. The board reads the list's names on this device, so no ticker goes into its settings.
 *
 * "Add to Calendar…" beside it: the account's calendar link, which carries the dates of every name the person holds
 * and watches, for the same lists. It needs no Earnings pane, so it stays while that plugin is off.
 */
export function useCollectionEarningsMenu({ portfolio, watchlist, tickerCount, setupDone, disabledPlugins }: {
  portfolio: Portfolio | null;
  watchlist: Watchlist | null;
  tickerCount: number;
  setupDone: boolean;
  disabledPlugins: readonly string[];
}): void {
  const { createPaneFromTemplate } = usePluginAppActions();
  const list = portfolio ? collectionScope("portfolio", portfolio.id)
    : watchlist ? collectionScope("watchlist", watchlist.id) : null;
  const addToCalendar = useAddToCalendar();
  usePaneMenuItems("portfolio-list-earnings", () => {
    if (!list || tickerCount === 0 || !setupDone) return null;
    const registry = getSharedRegistry();
    const board = !!registry?.paneTemplates.has(EARNINGS_CALENDAR_TEMPLATE)
      && !registry.getDisabledPaneTemplateOwner(EARNINGS_CALENDAR_TEMPLATE, disabledPlugins);
    return [
      ...(board ? [{
        id: "earnings-calendar",
        label: t("Earnings Calendar"),
        onSelect: () => createPaneFromTemplate(EARNINGS_CALENDAR_TEMPLATE, { preset: { [COLLECTION_SETTING]: list } }),
      }] : []),
      { id: "add-to-calendar", label: t(ADD_TO_CALENDAR), onSelect: addToCalendar },
    ];
  }, [addToCalendar, createPaneFromTemplate, disabledPlugins, list, setupDone, tickerCount]);
}
