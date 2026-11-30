import { useCallback } from "react";
import { getSharedMarketDataCoordinator, resolveEntryValue } from "../../../market-data/coordinator";
import { instrumentFromTicker } from "../../../market-data/request-types";
import { useRendererHost } from "../../../ui";
import { logFailure } from "../../../utils/log-failure";
import { secFilingLink, secFilingRoute } from "../../../utils/sec";
import { SEC_FILING_FETCH_LIMIT } from "../../../utils/sec-filings";
import { getSharedRegistry } from "../../registry/shared";
import { usePluginAppActions } from "../../runtime";
import { openSecFilingInPane, SEC_PANE_TEMPLATE_ID } from "../sec/command-bar-search";

/** The listing a filing is read under in the SEC pane, and the accession a row carries beside its link, when known. */
export interface FilingLinkTarget {
  symbol?: string | null;
  accession?: string | null;
  /**
   * Listings a filing may be under when no one listing is known to file it,
   * tried in order: the SEC pane of the first whose list holds it shows it.
   * A deal's filings are the target's (its proxy, the tender offer for it) or
   * the acquirer's (its S-4, its own 8-K). Replaces `symbol`.
   */
  listings?: readonly (string | null | undefined)[];
}

/** The first of `symbols` whose SEC list, the one the SEC pane reads, holds the filing. */
async function listingFiling(symbols: readonly string[], accession: string): Promise<string | null> {
  const coordinator = getSharedMarketDataCoordinator();
  for (const symbol of symbols) {
    const instrument = instrumentFromTicker(null, symbol);
    if (!coordinator || !instrument) continue;
    const entry = await coordinator.loadSecFilings({ instrument, count: SEC_FILING_FETCH_LIMIT });
    if (resolveEntryValue(entry)?.some((filing) => filing.accessionNumber === accession)) return symbol;
  }
  return null;
}

/**
 * Opens a source link the way every pane opens one: an SEC filing (an EDGAR
 * Archives link, or a row's accession beside a sec.gov link) in the SEC pane
 * on that filing, under the listing given, as a filing chosen in the command
 * bar opens; any other page, a filing with no listing to show it under, or
 * any link when the SEC pane is turned off, in the browser. A filing the
 * pane's list turns out not to hold goes on to the browser.
 */
export function useOpenFilingLink(): (url: string, target?: FilingLinkTarget) => void {
  const host = useRendererHost();
  const { createPaneFromTemplate } = usePluginAppActions();
  return useCallback((url: string, target: FilingLinkTarget = {}) => {
    const browser = () => void host.openExternal(url).catch(logFailure("open-filing", "Open source link failed"));
    const link = /^https?:\/\//i.test(url.trim()) ? url : undefined;
    const inPane = !!getSharedRegistry()?.paneTemplates.has(SEC_PANE_TEMPLATE_ID);
    const listings = target.listings?.flatMap((symbol) => symbol?.trim() ? [symbol.trim()] : []);
    const linked = secFilingLink(url);
    if (listings) {
      if (!inPane || !linked || !listings.length) return browser();
      void listingFiling(listings, linked.accession)
        .then((symbol) => symbol ? openSecFilingInPane({ createPaneFromTemplate }, symbol, linked.accession, link) : browser())
        .catch((error: unknown) => {
          logFailure("open-filing", "Find the listing a filing is under failed")(error);
          browser();
        });
      return;
    }
    const filing = inPane ? secFilingRoute(url, target) : null;
    if (filing) openSecFilingInPane({ createPaneFromTemplate }, filing.symbol, filing.accession, link);
    else browser();
  }, [createPaneFromTemplate, host]);
}
