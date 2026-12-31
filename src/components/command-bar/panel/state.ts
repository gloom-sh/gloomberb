import { useCallback, useEffect, useMemo, useRef, type Dispatch, type SetStateAction } from "react";
import {
  buildListRows,
  buildNativeListRows,
  getListRowsHeight,
  resolveSelectedScrollLine,
  type ListScreenState,
} from "../list/model";
import {
  resolveCommandBarPanelLayout,
} from "./layout";
import { useWindowFullscreen } from "../../layout/window-fullscreen";
import { useLaidOutPromptWidth } from "./prompt-width";
import { matchThemeOptions, themeCardsHeightRows } from "../theme-options";
import type { CommandBarRoute } from "../workflow/types";

type RefLike<T> = { current: T };

interface UseCommandBarPanelStateOptions {
  cellHeightPx: number;
  cellWidthPx: number;
  currentRoute: CommandBarRoute | null;
  nativePaneChrome: boolean;
  nativeWindowChrome?: boolean;
  rootShortcutFeedback: string | null;
  routeListState: ListScreenState | null;
  setRootSelectedIdx: Dispatch<SetStateAction<number>>;
  termHeight: number;
  termWidth: number;
  themePickerActive: boolean;
  themePickerFilter: string;
  titleBarOverlay: boolean | undefined;
  updateTopRoute: (updater: (route: CommandBarRoute) => CommandBarRoute) => void;
  visibleListStateRef: RefLike<ListScreenState | null>;
}

export function useCommandBarPanelState({
  cellHeightPx,
  cellWidthPx,
  currentRoute,
  nativePaneChrome,
  nativeWindowChrome,
  rootShortcutFeedback,
  routeListState,
  setRootSelectedIdx,
  termHeight,
  termWidth,
  themePickerActive,
  themePickerFilter,
  titleBarOverlay,
  updateTopRoute,
  visibleListStateRef,
}: UseCommandBarPanelStateOptions) {
  visibleListStateRef.current = routeListState;
  // The sheet drops out of the header prompt, so it has to follow the prompt
  // off the traffic lights when the window goes fullscreen.
  const windowFullscreen = useWindowFullscreen();
  const laidOutPromptWidth = useLaidOutPromptWidth(nativePaneChrome, cellWidthPx);

  useEffect(() => {
    const listState = routeListState;
    if (!listState) return;
    const maxIndex = Math.max(0, listState.results.length - 1);
    if (listState.selectedIdx <= maxIndex) return;

    if (currentRoute) {
      updateTopRoute((route) => ({
        ...route,
        selectedIdx: maxIndex,
        hoveredIdx: route.hoveredIdx != null && route.hoveredIdx > maxIndex ? null : route.hoveredIdx,
      }));
      return;
    }
    // A layout effect may already have cleared the selection for a new screen.
    setRootSelectedIdx(current => Math.min(current, maxIndex));
  }, [currentRoute, routeListState, setRootSelectedIdx, updateTopRoute]);

  const visibleListState = routeListState;
  const hasVisibleListState = visibleListState != null;
  const listRows = useMemo(
    () => (visibleListState ? buildListRows(visibleListState) : []),
    [visibleListState?.results],
  );
  const nativeListRows = useMemo(
    () => (visibleListState ? buildNativeListRows(visibleListState, listRows) : []),
    [listRows, visibleListState?.emptyLabel, visibleListState?.emptyDetail, visibleListState?.query, visibleListState?.searching],
  );
  const listRowIndexByGlobalIndex = useMemo(() => {
    const indexByGlobalIndex = new Map<number, number>();
    nativeListRows.forEach((row, index) => {
      if (row.kind === "item") {
        indexByGlobalIndex.set(row.globalIdx, index);
      }
    });
    return indexByGlobalIndex;
  }, [nativeListRows]);

  const hasInstruments = !themePickerActive && !!visibleListState?.results.some((item) => item.prefetchInstrument);
  const hasRootFeedback = visibleListState?.kind === "root" && rootShortcutFeedback !== null;
  // The desktop's cards, or one row per matching theme; one row for the empty message.
  const themePickerRowsAt = useCallback(
    (width: number) => (nativePaneChrome ? themeCardsHeightRows(themePickerFilter, true, width)
      : Math.max(1, matchThemeOptions(themePickerFilter).length)),
    [nativePaneChrome, themePickerFilter],
  );
  const panelLayout = useMemo(() => resolveCommandBarPanelLayout({
    cellHeightPx,
    cellWidthPx,
    currentRoute,
    hasInstruments,
    hasRootFeedback,
    hasVisibleListState,
    laidOutPromptWidth,
    nativeListRowCount: getListRowsHeight(nativeListRows),
    nativePaneChrome,
    nativeWindowChrome,
    termHeight,
    termWidth,
    themePickerActive,
    themePickerRowsAt,
    titleBarOverlay,
    windowFullscreen,
  }), [
    cellHeightPx,
    cellWidthPx,
    currentRoute,
    hasInstruments,
    hasRootFeedback,
    hasVisibleListState,
    laidOutPromptWidth,
    nativeListRows,
    nativePaneChrome,
    nativeWindowChrome,
    termHeight,
    termWidth,
    themePickerActive,
    themePickerRowsAt,
    titleBarOverlay,
    windowFullscreen,
  ]);
  const selectedListRowIndex = visibleListState
    ? listRowIndexByGlobalIndex.get(visibleListState.selectedIdx) ?? -1
    : -1;
  const selectedIdx = visibleListState?.selectedIdx ?? 0;
  const selectionMoveRef = useRef({ selectedIdx, movedDown: false });
  if (selectionMoveRef.current.selectedIdx !== selectedIdx) {
    selectionMoveRef.current = {
      selectedIdx,
      movedDown: selectedIdx > selectionMoveRef.current.selectedIdx,
    };
  }
  const selectedScrollLineIndex = resolveSelectedScrollLine(
    nativeListRows,
    selectedListRowIndex,
    selectionMoveRef.current.movedDown,
  );
  const bodySlotKey = themePickerActive
    ? "theme-picker"
    : currentRoute?.kind === "picker"
      ? `picker:${currentRoute.pickerId}`
      : currentRoute?.kind ?? "root";

  return {
    bodySlotKey,
    nativeListRows,
    panelLayout,
    selectedScrollRowIndex: selectedScrollLineIndex,
    visibleListState,
  };
}
