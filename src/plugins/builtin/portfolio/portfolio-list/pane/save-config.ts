import { useCallback } from "react";
import { applyConfig } from "../../../../../state/app/apply-config";
import { useAppDispatch, useAppStateRef } from "../../../../../state/app/context";
import type { AppConfig } from "../../../../../types/config";

/** Applies and saves a config with the panes' live state in its layout, so it keeps the cursor where it is now. */
export function useSaveConfig(): (config: AppConfig) => void {
  const dispatch = useAppDispatch();
  const stateRef = useAppStateRef();
  return useCallback((config: AppConfig) => applyConfig(stateRef.current, dispatch, config), [dispatch, stateRef]);
}
