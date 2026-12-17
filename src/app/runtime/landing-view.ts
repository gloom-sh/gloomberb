import type { AppAction } from "../../state/app/context";
import type { AppConfig } from "../../types/config";
import { createListenerSet } from "../../utils/listeners";

/**
 * The view a link opened, kept through the sign-in that follows it.
 *
 * A link from an email lands a visitor in the web app on the view it names, most often signed out. Signing in then
 * puts another workspace on screen: the account's own takes it over, and its first sync takes the layout the
 * account's other devices saved. The view the visitor came for is in neither, so they were left on a workspace
 * without it. The link opens its view again once that is done. Opening a view that is still there adds no second one.
 */

/** How long after a link landed its view is still what the visitor is here for. */
export const LANDING_VIEW_KEPT_MS = 30 * 60_000;

const swaps = createListenerSet();

/** Whether an action sync dispatches puts another workspace on screen: an account's own, or another device's layout. */
export function swapsWorkspace(action: AppAction, current: Pick<AppConfig, "layout">): boolean {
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
}

export interface LandingViewKeeper {
  /** A link opened its view; null for a link that opens none to keep. */
  landed(url: string | null): void;
  workspaceSwapped(): void;
  /** Sync moved on, or what was in the way of opening a view is gone. */
  settle(): void;
}

export function createLandingViewKeeper(deps: LandingViewDeps): LandingViewKeeper {
  let landing: { url: string; at: number; mergedPulls: number } | null = null;
  let swapped = false;
  let waiting = false;

  const kept = () => {
    if (landing && deps.now() - landing.at > LANDING_VIEW_KEPT_MS) landing = null;
    return landing;
  };

  const settle = () => {
    const view = kept();
    if (!view || waiting) return;
    if (swapped) {
      if (deps.blocked()) return;
      swapped = false;
      deps.open(view.url);
    }
    // Once the cloud's copy has been merged in, the workspace is the account's as it stands: what changes it from
    // here on is an edit, made here or on another device, and no longer the sign-in.
    if (landing === view && deps.mergedPulls() > view.mergedPulls) landing = null;
  };

  return {
    landed(url) {
      swapped = false;
      landing = url ? { url, at: deps.now(), mergedPulls: deps.mergedPulls() } : null;
    },
    workspaceSwapped() {
      if (!kept()) return;
      swapped = true;
      if (waiting) return;
      // Opened only once the merge is done: a view opened under it would be merged over, or would date this
      // device's whole layout as newer than the one being pulled and push it in its place.
      waiting = true;
      void deps.syncIdle().then(() => {}, () => {}).then(() => {
        waiting = false;
        settle();
      });
    },
    settle,
  };
}
