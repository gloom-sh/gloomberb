import { resolveInstrumentForPane, resolveListingForPane } from "../core/state/app/instrument";
import { resolveTickerForPane, type AppState } from "../core/state/app/state";
import { TICKER_RESEARCH_PANE_ID, type PaneInstanceConfig } from "../types/config";
import { tickerDeepLink } from "./runtime/deeplink-action";
import { researchLinkSymbol, researchLinkTab } from "./runtime/research-entry";

/** Where someone without the desktop app gets it. */
export const DESKTOP_APP_DOWNLOAD_URL = "https://gloom.sh/download";

/** What the web app hands to the desktop app: a listing, and the research tab it is read on. */
export interface DesktopHandoff {
  /** The ticker as the app names it here, for the row and the notice that say what opens. */
  ticker: string;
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
 * The listing a pane shows, as a link names it. Null with no ticker, and for
 * a broker's contract or a symbol no link carries, as the research pane
 * leaves those out of the page's own address.
 */
function paneListing(state: HandoffState, paneId: string): { ticker: string; symbol: string } | null {
  const ticker = resolveTickerForPane(state as AppState, paneId);
  const instrument = ticker ? resolveInstrumentForPane(state, paneId) : null;
  if (!ticker || !instrument || instrument.instrument) return null;
  const symbol = researchLinkSymbol(
    state.tickers.get(ticker)?.metadata.ticker ?? ticker,
    resolveListingForPane(state, paneId)?.exchange ?? instrument.exchange,
  );
  return symbol ? { ticker, symbol } : null;
}

/**
 * The ticker in focus, as the command bar's own rows name it (Add NVDA to
 * Watchlist), or with none there the research pane's, which is the company
 * on screen while a calendar or a sector table has the focus. Its tab is the
 * research pane's that shows it: the focused pane's when that is one, else
 * the first on the same ticker, which a list or a chart in focus drives.
 * Null when neither names a listing.
 */
export function desktopHandoff(state: HandoffState): DesktopHandoff | null {
  const research = state.config.layout.instances.filter((pane) => pane.paneId === TICKER_RESEARCH_PANE_ID);
  const sources = [...(state.focusedPaneId ? [state.focusedPaneId] : []), ...research.map((pane) => pane.instanceId)];
  for (const paneId of sources) {
    const listing = paneListing(state, paneId);
    if (!listing) continue;
    const shows = (pane: PaneInstanceConfig) => resolveTickerForPane(state as AppState, pane.instanceId) === listing.ticker;
    const pane = research.find((candidate) => candidate.instanceId === paneId) ?? research.find(shows);
    const tab = pane ? researchPaneTab(state, pane) : null;
    return { ...listing, tab, link: tickerDeepLink(listing.symbol, tab) };
  }
  return null;
}
