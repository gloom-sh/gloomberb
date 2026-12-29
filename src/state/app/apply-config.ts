import type { Dispatch } from "react";
import { syncConfigActiveLayoutState } from "../../core/state/app/layout";
import type { AppAction, AppState } from "../../core/state/app/types";
import type { AppConfig } from "../../types/config";
import { scheduleConfigSave } from "../config-save-scheduler";

/**
 * Puts an edited config in the app and saves it, with the panes' live state in its layout: it then keeps each cursor
 * where it went. An edit that changed nothing is no save.
 */
export function applyConfig(state: AppState, dispatch: Dispatch<AppAction>, config: AppConfig): void {
  if (config === state.config) return;
  const synced = syncConfigActiveLayoutState(config, state.paneState, state.focusedPaneId);
  dispatch({ type: "SET_CONFIG", config: synced });
  scheduleConfigSave(synced);
}
