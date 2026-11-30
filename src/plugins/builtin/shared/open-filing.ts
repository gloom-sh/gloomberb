import { useCallback } from "react";
import { useRendererHost } from "../../../ui";
import { logFailure } from "../../../utils/log-failure";
import { secFilingRoute } from "../../../utils/sec";
import { getSharedRegistry } from "../../registry/shared";
import { usePluginAppActions } from "../../runtime";
import { openSecFilingInPane, SEC_PANE_TEMPLATE_ID } from "../sec/command-bar-search";

/** The listing a filing is read under in the SEC pane, and the accession a row carries beside its link, when known. */
export interface FilingLinkTarget {
  symbol?: string | null;
  accession?: string | null;
}

/**
 * Opens a source link the way every pane opens one: an SEC filing (an EDGAR
 * Archives link, or a row's accession beside a sec.gov link) in the SEC pane
 * on that filing, under the listing given, as a filing chosen in the command
 * bar opens; any other page, a filing with no listing to show it under, or
 * any link when the SEC pane is turned off, in the browser.
 */
export function useOpenFilingLink(): (url: string, target?: FilingLinkTarget) => void {
  const host = useRendererHost();
  const { createPaneFromTemplate } = usePluginAppActions();
  return useCallback((url: string, target: FilingLinkTarget = {}) => {
    const filing = getSharedRegistry()?.paneTemplates.has(SEC_PANE_TEMPLATE_ID) ? secFilingRoute(url, target) : null;
    if (filing) openSecFilingInPane({ createPaneFromTemplate }, filing.symbol, filing.accession);
    else void host.openExternal(url).catch(logFailure("open-filing", "Open source link failed"));
  }, [createPaneFromTemplate, host]);
}
