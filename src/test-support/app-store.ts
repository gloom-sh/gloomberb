import type { Dispatch } from "react";
import { type AppAction, type AppContextStoreValue, type AppState } from "../state/app/context";

const ignoreAction: Dispatch<AppAction> = () => {};
const noUnsubscribe = () => {};

/** An `AppContext` value holding one fixed state, for rendering app hooks without an `AppProvider`. */
export function createStaticAppStore(
  state: AppState,
  dispatch: Dispatch<AppAction> = ignoreAction,
): AppContextStoreValue {
  return {
    dispatch,
    getState: () => state,
    subscribe: () => noUnsubscribe,
  };
}
