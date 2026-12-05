import { appReducer } from "../../core/state/app/state";
import type { AppAction, AppState, PaneRuntimeState } from "../../core/state/app/state";
import { findPaneInstance, type AppConfig, type PaneInstanceConfig } from "../../types/config";
import type { AppContextStoreValue } from "./context";

/**
 * The app as one embedded pane sees it.
 *
 * A pane reads its instance, its settings and its view state from the app's
 * store by its id, and it is in a layout to be there. A pane drawn inside
 * another (a chart in an Ask Gloom answer) is in no layout, so it reads
 * through this store instead: the app's own state with that one instance and
 * its view state laid over it. What the pane changes of itself (a range, a
 * sort, a tab) stays here and is gone with the pane; everything else it does
 * goes on to the app, with the pane left out of it. Nothing of an embedded
 * pane reaches the saved config.
 */

/** Config keys that say where panes are: the embedded pane changes these only for itself. */
const LAYOUT_KEYS: ReadonlySet<string> = new Set(["layout", "layouts", "activeLayoutIndex"]);

export interface EmbeddedPaneStore extends AppContextStoreValue {
  /** The instance as it is now, with what the pane set of itself. */
  getInstance(): PaneInstanceConfig;
  /** Its view state as it is now. */
  getPaneState(): PaneRuntimeState;
}

export function createEmbeddedPaneStore(
  outer: AppContextStoreValue,
  /** The pane that holds this one: a press in the embedded pane gives it the keyboard. */
  hostPaneId: string | null,
  instance: PaneInstanceConfig,
  paneState: PaneRuntimeState,
): EmbeddedPaneStore {
  const id = instance.instanceId;
  let local: { instance: PaneInstanceConfig; paneState: PaneRuntimeState; choices: Readonly<Record<string, true>> | undefined } = {
    instance,
    paneState,
    choices: undefined,
  };
  let seen: { base: AppState; local: typeof local; state: AppState } | null = null;
  const listeners = new Set<() => void>();

  const getState = (): AppState => {
    const base = outer.getState();
    if (seen && seen.base === base && seen.local === local) return seen.state;
    const layout = {
      ...base.config.layout,
      instances: [...base.config.layout.instances.filter((entry) => entry.instanceId !== id), local.instance],
    };
    const state: AppState = {
      ...base,
      config: { ...base.config, layout },
      paneState: { ...base.paneState, [id]: local.paneState },
      ...(local.choices ? { paneChoices: { ...base.paneChoices, [id]: local.choices } } : {}),
    };
    seen = { base, local, state };
    return state;
  };

  const keep = (next: Partial<typeof local>) => {
    const merged = { ...local, ...next };
    if (merged.instance === local.instance && merged.paneState === local.paneState && merged.choices === local.choices) return;
    local = merged;
    for (const listener of listeners) listener();
  };

  /** A pane-state action on this pane, run on the state it sees: only what it did to this pane is kept. */
  const reduceOwn = (action: AppAction) => {
    const after = appReducer(getState(), action);
    keep({ paneState: after.paneState[id] ?? local.paneState, choices: after.paneChoices?.[id] ?? local.choices });
  };

  const dispatch = (action: AppAction) => {
    switch (action.type) {
      case "SET_CONFIG": {
        const mine = findPaneInstance(action.config.layout, id);
        const before = getState().config;
        if (mine) keep({ instance: mine });
        // A setting of the app the pane changed goes on; where panes are does not.
        const changed = (Object.keys(action.config) as Array<keyof AppConfig>)
          .filter((key) => !LAYOUT_KEYS.has(key) && !Object.is(action.config[key], before[key]));
        if (changed.length > 0) {
          const config = { ...outer.getState().config } as Record<string, unknown>;
          for (const key of changed) config[key] = action.config[key];
          outer.dispatch({ type: "SET_CONFIG", config: config as unknown as AppConfig });
        }
        return;
      }
      case "UPDATE_LAYOUT": {
        const mine = findPaneInstance(action.layout, id);
        if (mine) keep({ instance: mine });
        return;
      }
      case "FOCUS_PANE":
        if (action.paneId !== id) break;
        if (hostPaneId) outer.dispatch({ type: "FOCUS_PANE", paneId: hostPaneId });
        return;
      case "UPDATE_PANE_STATE":
      case "REPLACE_PANE_STATE":
      case "UPDATE_PLUGIN_PANE_STATE":
      case "CHOOSE_PANE_STATE":
        if (action.paneId !== id) break;
        reduceOwn(action);
        return;
      case "SET_PANE_BUSY":
      case "MOVE_PANE_TO_NEW_LAYOUT":
      case "MOVE_PANE_BACK":
        if (action.paneId === id) return;
        break;
      default:
        break;
    }
    outer.dispatch(action);
  };

  return {
    ephemeral: true,
    dispatch,
    getState,
    subscribe: (listener) => {
      const stop = outer.subscribe(listener);
      listeners.add(listener);
      return () => {
        stop();
        listeners.delete(listener);
      };
    },
    getInstance: () => local.instance,
    getPaneState: () => local.paneState,
  };
}
