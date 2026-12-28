import { resolvePaneTickerReadKey } from "../../core/state/app/instrument";
import { resolveTickerForPane } from "../../core/state/app/layout";
import { isPaneInLayout } from "../../layout/pane-manager";
import type { AppAction, AppState } from "../../state/app/context";
import { TICKER_RESEARCH_PANE_ID, type AppConfig } from "../../types/config";
import type { LandingLinkStore } from "../../types/desktop-deeplink";
import { createListenerSet } from "../../utils/listeners";
import { logFailure } from "../../utils/log-failure";
import { researchLinkSymbol } from "./research-entry";

/**
 * The view a link opened, kept through the sign-in that follows it.
 *
 * A link from an email lands a visitor in the web app on the view it names, most often signed out. Signing in then
 * puts another workspace on screen: the account's own takes it over, and its first sync takes the layout the
 * account's other devices saved. The view the visitor came for is in neither, so they were left on a workspace
 * without it. The link opens its view again once that is done. Opening a view that is still there adds no second one.
 */

/** How long after a link landed its view is still what the visitor is here for. */
const LANDING_VIEW_KEPT_MS = 30 * 60_000;

const swaps = createListenerSet();

/** Whether an action sync dispatches puts another workspace on screen: an account's own, or another device's layout. */
function swapsWorkspace(action: AppAction, current: Pick<AppConfig, "layout">): boolean {
  if (action.type === "REPLACE_ACCOUNT_WORKSPACE") return true;
  // A merge that takes nothing from the pulled layout hands back the one it was given.
  return action.type === "SET_CONFIG" && action.config.layout !== current.layout;
}

/** Called with every action sync dispatches, before it is applied to `current`. */
export function noteSyncDispatch(action: AppAction, current: Pick<AppConfig, "layout">): void {
  if (swapsWorkspace(action, current)) swaps.notify();
}

export const subscribeWorkspaceSwapped = swaps.subscribe;

export interface LandingViewDeps {
  now(): number;
  /** How many times the cloud's copy has been merged into the workspace on screen. */
  mergedPulls(): number;
  /** Resolves once sync has finished what it is doing, the merge that swapped the workspace included. */
  syncIdle(): Promise<void>;
  /** Something is in the way of opening a view now: a dialog. */
  blocked(): boolean;
  open(url: string): void;
  /** Keeps the link through a reload of the page, where there is somewhere to keep it. */
  links?: LandingLinkStore;
}

export interface LandingViewKeeper {
  /** The visitor arrived on a link that opened its view; null for one that opens none to keep. */
  landed(url: string | null): void;
  workspaceSwapped(): void;
  /** Sync moved on, or what was in the way of opening a view is gone. */
  settle(): void;
}

export function createLandingViewKeeper(deps: LandingViewDeps): LandingViewKeeper {
  let landing: { url: string; at: number; mergedPulls: number } | null = null;
  let swapped = false;
  let waiting = false;

  const keep = (url: string | null, at = deps.now()) => {
    landing = url ? { url, at, mergedPulls: deps.mergedPulls() } : null;
    deps.links?.save(url ? { url, at } : null);
  };
  const kept = () => {
    if (landing && Math.abs(deps.now() - landing.at) > LANDING_VIEW_KEPT_MS) keep(null);
    return landing;
  };
  // The page was reloaded since the visitor arrived: its workspace still shows the view, its address may not.
  const saved = deps.links?.load();
  if (saved) landing = { ...saved, mergedPulls: deps.mergedPulls() };

  const reopen = () => {
    const view = kept();
    if (!view) return;
    if (swapped && !deps.blocked()) {
      swapped = false;
      deps.open(view.url);
    }
    // Once the cloud's copy has been merged in and the view is back on it, the workspace is the account's as it
    // stands: what changes it from here on is an edit, made here or on another device, and no longer the sign-in.
    if (!swapped && deps.mergedPulls() > view.mergedPulls) keep(null);
  };

  const settle = () => {
    if (!kept() || waiting) return;
    if (!swapped) return reopen();
    // The view is opened only while nothing is being synced: one opened under a merge would be merged over, and one
    // opened under a browser's first pull would date its whole layout as newer than the account's and push it over.
    waiting = true;
    void deps.syncIdle()
      .finally(() => { waiting = false; })
      .then(reopen)
      .catch(logFailure("app.runtime.landing-view", "Opening a link's view again after the workspace changed failed"));
  };

  return {
    landed(url) {
      swapped = false;
      keep(url);
    },
    workspaceSwapped() {
      if (!kept()) return;
      swapped = true;
      settle();
    },
    settle,
  };
}

/**
 * The research pane a reloaded page's address was written from, when its layout and its saved row name the listing
 * differently: the address carries the row's key (ticker-detail/pane.tsx), and a bare row's with its venue. The
 * focused pane comes first. Null when the pane and its row both have the address's own key, which opening the link
 * finds by itself, or when no pane shows the listing.
 */
export function restoredListingPane(
  state: Pick<AppState, "config" | "focusedPaneId" | "paneState" | "tickers">,
  symbol: string,
): string | null {
  const { layout } = state.config;
  const showing = layout.instances.flatMap(({ paneId, instanceId }) => {
    if (paneId !== TICKER_RESEARCH_PANE_ID || !isPaneInLayout(layout, instanceId)) return [];
    const key = resolvePaneTickerReadKey(state, instanceId);
    const row = key ? state.tickers.get(key)?.metadata : undefined;
    // A row with a broker's contract writes no address.
    if (!row || row.broker_contracts?.length || researchLinkSymbol(row.ticker, row.exchange) !== symbol) return [];
    return [{ instanceId, exact: key === symbol && resolveTickerForPane(state as AppState, instanceId) === symbol }];
  });
  const pane = showing.find(({ instanceId }) => instanceId === state.focusedPaneId)
    ?? showing.find(({ exact }) => exact) ?? showing[0];
  return pane && !pane.exact ? pane.instanceId : null;
}
