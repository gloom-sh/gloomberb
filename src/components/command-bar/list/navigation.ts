import { useCallback, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { CommandBarRoute } from "../workflow/types";
import type { TakesPress } from "./fresh-press";
import type { ListScreenState, ResultItem } from "./model";
import type { CommandBarListScrollEvent } from "./view";
import { clampIndex } from "../../../utils/math";

interface CommandBarListNavigationOptions {
  activateListSelectionRef: RefObject<(options?: { secondary?: boolean; item?: ResultItem }) => void>;
  currentRouteRef: RefObject<CommandBarRoute | null>;
  markRootSelectionNavigated: () => void;
  setRootHoveredIdx: Dispatch<SetStateAction<number | null>>;
  setRootSelectedIdx: Dispatch<SetStateAction<number>>;
  setRouteStack: Dispatch<SetStateAction<CommandBarRoute[]>>;
  takesPress: TakesPress;
  visibleListStateRef: RefObject<ListScreenState | null>;
}

export function useCommandBarListNavigation({
  activateListSelectionRef,
  currentRouteRef,
  markRootSelectionNavigated,
  setRootHoveredIdx,
  setRootSelectedIdx,
  setRouteStack,
  takesPress,
  visibleListStateRef,
}: CommandBarListNavigationOptions) {
  const moveListSelection = useCallback((delta: number) => {
    const listState = visibleListStateRef.current;
    if (!listState || listState.results.length === 0 || delta === 0) return;
    let nextIndex = clampIndex(listState.selectedIdx + delta, listState.results.length);
    while (listState.results[nextIndex]?.disabled) {
      nextIndex += Math.sign(delta);
      if (nextIndex < 0 || nextIndex >= listState.results.length) return;
    }
    const selectionChanged = nextIndex !== listState.selectedIdx;
    const hoverChanged = listState.hoveredIdx !== null;
    if (!selectionChanged && !hoverChanged) return;
    const nextListState = { ...listState, selectedIdx: nextIndex, hoveredIdx: null };
    visibleListStateRef.current = nextListState;

    if (!currentRouteRef.current) {
      markRootSelectionNavigated();
      setRootSelectedIdx((current) => (current === nextIndex ? current : nextIndex));
      setRootHoveredIdx((current) => (current === null ? current : null));
      return;
    }
    setRouteStack((current) => {
      if (current.length === 0) return current;
      const next = [...current];
      const top = next[next.length - 1];
      if (!top) return current;
      const navigatedId = listState.results[nextIndex]?.id;
      if (top.selectedIdx === nextIndex && top.hoveredIdx === null
        && (top.kind !== "mode" || (top.navigated && top.navigatedId === navigatedId))) return current;
      next[next.length - 1] = top.kind === "mode"
        ? { ...top, selectedIdx: nextIndex, hoveredIdx: null, navigated: true, navigatedId }
        : { ...top, selectedIdx: nextIndex, hoveredIdx: null };
      return next;
    });
  }, [
    currentRouteRef,
    markRootSelectionNavigated,
    setRootHoveredIdx,
    setRootSelectedIdx,
    setRouteStack,
    visibleListStateRef,
  ]);

  const setHoveredIndex = useCallback((index: number | null) => {
    if (!currentRouteRef.current) {
      setRootHoveredIdx((current) => (current === index ? current : index));
      return;
    }
    setRouteStack((current) => {
      if (current.length === 0) return current;
      const next = [...current];
      const route = next[next.length - 1];
      if (!route) return current;
      if (route.hoveredIdx === index) return current;
      next[next.length - 1] = { ...route, hoveredIdx: index };
      return next;
    });
  }, [currentRouteRef, setRootHoveredIdx, setRouteStack]);

  const handleListScroll = useCallback((event: CommandBarListScrollEvent) => {
    event.stopPropagation();
    event.preventDefault();
    const direction = event.scroll?.direction;
    const delta = Math.max(1, Math.round(event.scroll?.delta ?? 1));
    setHoveredIndex(null);
    if (direction === "down" || direction === "right") {
      moveListSelection(delta);
    } else if (direction === "up" || direction === "left") {
      moveListSelection(-delta);
    }
  }, [moveListSelection, setHoveredIndex]);

  const handleListRowMouseDown = useCallback((event: any, item: ResultItem, globalIdx: number) => {
    event.stopPropagation?.();
    event.preventDefault?.();
    if (item.disabled || !takesPress(event, item)) return;
    if (!currentRouteRef.current) {
      markRootSelectionNavigated();
      setRootSelectedIdx((current) => (current === globalIdx ? current : globalIdx));
    } else {
      setRouteStack((current) => {
        if (current.length === 0) return current;
        const next = [...current];
        const route = next[next.length - 1];
        if (!route) return current;
        if (route.selectedIdx === globalIdx && route.hoveredIdx === globalIdx && (route.kind !== "mode" || route.navigated)) return current;
        next[next.length - 1] = route.kind === "mode"
          ? { ...route, selectedIdx: globalIdx, hoveredIdx: globalIdx, navigated: true, navigatedId: item.id }
          : { ...route, selectedIdx: globalIdx, hoveredIdx: globalIdx };
        return next;
      });
    }
    activateListSelectionRef.current?.({ item });
  }, [
    activateListSelectionRef,
    currentRouteRef,
    markRootSelectionNavigated,
    setRootSelectedIdx,
    setRouteStack,
    takesPress,
  ]);

  return {
    handleListRowMouseDown,
    handleListScroll,
    moveListSelection,
    setHoveredIndex,
  };
}
