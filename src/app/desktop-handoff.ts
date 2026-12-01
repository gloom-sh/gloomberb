import { resolveInstrumentForPane, resolveListingForPane } from "../core/state/app/instrument";
import { resolveTickerForPane, type AppState } from "../core/state/app/state";
import { TICKER_RESEARCH_PANE_ID, type PaneInstanceConfig } from "../types/config";
import { tickerDeepLink } from "./runtime/deeplink-action";
import { researchLinkSymbol, researchLinkTab } from "./runtime/research-entry";

/** Where someone without the desktop app gets it. */
export const DESKTOP_APP_DOWNLOAD_URL = "https://gloom.sh/download";

/** What the web app hands to the desktop app: a listing, and the research tab it is read on. */
export interface DesktopHandoff {
  /** The listing as a link names it, venue and all: NVDA:XNAS, 7203:TSE. */
  symbol: string;
  /** The research tab the listing is open on here; null when no research pane shows it. */
  tab: string | null;
  /** The `gloomberb://ticker/` link the desktop app opens. */
  link: string;
}

type HandoffState = Pick<AppState, "config" | "focusedPaneId" | "paneState" | "tickers">;

/** The tab a research pane shows: the one it is pinned to (FA), else the one last picked in it, else its first. */
function researchPaneTab(state: HandoffState, pane: PaneInstanceConfig): string {
  const tab = pane.settings?.hideTabs === true
    ? pane.settings.lockedTabId
    : state.paneState[pane.instanceId]?.activeTabId;
  return researchLinkTab(typeof tab === "string" ? tab : null) ?? "overview";
}

/**
 * The ticker in focus, as the command bar's own rows name it (Add NVDA to
 * Watchlist), and the tab of the research pane that shows it: the focused
 * pane's when that is one, else the first one on the same ticker, which a
 * list or a chart in focus drives. Null with no ticker in focus, and for a
 * broker's contract or a symbol no link carries, as the research pane leaves
 * those out of the page's own address.
 */
export function desktopHandoff(state: HandoffState): DesktopHandoff | null {
  const paneId = state.focusedPaneId;
  const key = paneId ? resolveTickerForPane(state as AppState, paneId) : null;
  if (!paneId || !key) return null;
  const instrument = resolveInstrumentForPane(state, paneId);
  if (!instrument || instrument.instrument) return null;
  const symbol = researchLinkSymbol(
    state.tickers.get(key)?.metadata.ticker ?? key,
    resolveListingForPane(state, paneId)?.exchange ?? instrument.exchange,
  );
  if (!symbol) return null;
  const research = state.config.layout.instances.filter((pane) => (
    pane.paneId === TICKER_RESEARCH_PANE_ID && resolveTickerForPane(state as AppState, pane.instanceId) === key
  ));
  const pane = research.find((candidate) => candidate.instanceId === paneId) ?? research[0];
  const tab = pane ? researchPaneTab(state, pane) : null;
  return { symbol, tab, link: tickerDeepLink(symbol, tab) };
}
