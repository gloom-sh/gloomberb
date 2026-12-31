import { equityListingKey } from "../../../../tickers/search/mainland-names";
import { useLayoutEffect, useMemo, useRef } from "react";
import type { AppLanguage } from "../../../../i18n";
import type { CommandBarNavigationState } from "../../routing/navigation-state";
import type { ListScreenState } from "../../list/model";
import { focusCommandBarPrompt } from "../../panel/prompt-binding";
import { SearchTarget } from "./target";

export function useTargetNotice(
  list: ListScreenState | null,
  { currentRoute, currentRouteRef, updateTopRoute }: CommandBarNavigationState,
  language: AppLanguage,
): ListScreenState | null {
  const route = currentRoute?.kind === "mode" && currentRoute.screen === "ticker-search" ? currentRoute : null;
  // Editing retires the label and retry. The original key still has an identity constraint
  // if typed again during this visit, even if it comes back under another exchange spelling.
  const target = route?.payload?.searchTarget ?? route?.payload?.listingGuard;
  useLayoutEffect(() => {
    if (route?.payload?.searchTarget && language !== "zh-CN") {
      updateTopRoute(top => top.kind === "mode" && top.payload?.searchTarget === target
        ? { ...top, payload: { ...top.payload, listingGuard: target, searchTarget: undefined } } : top);
    }
  }, [language, route, target, updateTopRoute]);

  const activeRetry = useRef<(() => void) | undefined>(undefined);
  const state = useMemo(() => {
    if (!(target instanceof SearchTarget) || !route || !list?.showStockNames
      || equityListingKey(list.query) !== target.key) return list;

    const results = list.results.map(row => {
      if (row.kind !== "search" && row.kind !== "ticker") return row;
      if (target.matches(row)) return row;
      // Another venue remains a deliberate choice. A contradictory answer for this key cannot run.
      if (target.sameKey(row)) return { ...row, disabled: true, defaultSelectable: false };
      return { ...row, defaultSelectable: false };
    });
    // A partial answer can put a different listing under the same index.
    const selectedIdx = route.navigated
      ? results.findIndex(row => row.id === route.navigatedId)
      : results.findIndex(row => target.matches(row) && row.defaultSelectable !== false);
    if (route.navigated || language !== "zh-CN" || !route.payload?.searchTarget || results.some(row => target.matches(row))) {
      return { ...list, results, selectedIdx };
    }

    // A retry starts only the route's search. It never runs Enter, opens a pane or writes a listing.
    const retry = () => {
      if (activeRetry.current !== retry) return;
      const current = currentRouteRef.current;
      if (current?.kind !== "mode" || current.payload?.searchTarget !== target || current.query !== target.key) return;
      activeRetry.current = undefined;
      focusCommandBarPrompt();
      updateTopRoute(top => top.kind === "mode" && top.payload?.searchTarget === target ? {
        ...top, navigated: false, hoveredIdx: null, selectedIdx: -1,
        payload: { ...top.payload, searchTarget: new SearchTarget(target.key, target.name, target.currency, target.kind) },
      } : top);
    };
    return {
      ...list, results, selectedIdx,
      targetNotice: { label: target.label, retry: list.searching ? undefined : retry },
    };
  }, [currentRouteRef, language, list, route, target, updateTopRoute]);

  const retry = state?.targetNotice?.retry;
  useLayoutEffect(() => {
    activeRetry.current = retry;
    return () => { activeRetry.current = undefined; };
  }, [retry]);
  return state;
}
