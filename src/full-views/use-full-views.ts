import { useMemo, useSyncExternalStore } from "react";
import { useAppSelector, useAppStateRef } from "../state/app/context";
import {
  availableFullViews,
  fullViewsVersion,
  subscribeFullViews,
  type FullView,
} from "./registry";

/** The full views on offer and the one that has the window, kept current. */
export function useFullViews(): { views: FullView[]; active: FullView | null } {
  const version = useSyncExternalStore(subscribeFullViews, fullViewsVersion, fullViewsVersion);
  const stateRef = useAppStateRef();
  // The ids on offer as one string, so a setting that changes none of them redraws nothing.
  const offered = useAppSelector((state) => availableFullViews(state.config).map((view) => view.id).join("\n"));
  const activeId = useAppSelector((state) => state.activeFullViewId ?? null);
  // Read again only when what is on offer, or what a view marks, changed.
  const views = useMemo(() => availableFullViews(stateRef.current.config), [offered, stateRef, version]);
  const active = activeId ? views.find((view) => view.id === activeId) ?? null : null;
  return { views, active };
}
