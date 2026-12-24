import { useCallback } from "react";
import { syncConfigActiveLayoutState, useAppDispatch, useAppStateRef } from "../../../../../state/app/context";
import { scheduleConfigSave } from "../../../../../state/config-save-scheduler";
import type { AppConfig } from "../../../../../types/config";

/** Applies and saves a config with the panes' live state in its layout, so it keeps the cursor where it is now. */
export function useSaveConfig(): (config: AppConfig) => void {
  const dispatch = useAppDispatch();
  const stateRef = useAppStateRef();
  return useCallback((config: AppConfig) => {
    const state = stateRef.current;
    const synced = syncConfigActiveLayoutState(config, state.paneState, state.focusedPaneId);
    dispatch({ type: "SET_CONFIG", config: synced });
    scheduleConfigSave(synced);
  }, [dispatch, stateRef]);
}
