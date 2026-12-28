import { matchesNavigationKey, useKeybindings } from "../../app/keybindings";
import { useShortcut } from "../../react/input";
import { useCallback, useEffect, useRef, type ReactNode, type RefObject } from "react";
import { scrollByLines } from "../../state/pane-scroll-registry";
import type { ScrollBoxRenderable } from "../../ui";
import {
  DataTableView,
  type DataTableKeyEvent,
  type DataTableViewProps,
} from "./view";
import { PageStackView, type DataTableColumn } from "../ui";

/**
 * Shorter than the pause a person takes before pressing Enter, longer than the gap between two steps
 * of a held key, so scrolling through a list never fires it and settling on a row does.
 */
const DETAIL_PREFETCH_REST_MS = 120;

export interface DataTableStackViewProps<
  T,
  C extends DataTableColumn = DataTableColumn,
> extends Omit<DataTableViewProps<T, C>, "focused"> {
  focused: boolean;
  detailOpen: boolean;
  onBack: () => void;
  detailContent: ReactNode;
  detailTitle?: string;
  /** Localized heading. Shared links retain detailTitle. */
  displayDetailTitle?: string;
  onDetailKeyDown?: (event: DataTableKeyEvent) => boolean | void;
  /**
   * The open detail's scroll body, usually a `DetailScrollBody`. j/k and the up/down arrows step it one
   * line, where the pane scroll keys would move a quarter page.
   */
  detailScrollRef?: RefObject<ScrollBoxRenderable | null>;
  /** Warms whatever the detail of `item` will need, once the cursor has rested on it. */
  prefetchDetail?: (item: T, index: number) => void;
  /** Warms the row the pointer rests on too, before it is pressed. */
  prefetchOnHover?: boolean;
}

/** Calls `prefetch` for the row last given once `DETAIL_PREFETCH_REST_MS` pass with no other; null gives up on it. */
function useRestingPrefetch<T>(prefetch: ((item: T, index: number) => void) | undefined) {
  const prefetchRef = useRef(prefetch);
  prefetchRef.current = prefetch;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clear = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => clear, [clear]);
  return useCallback((item: T | null, index: number) => {
    clear();
    if (item === null || !prefetchRef.current) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      prefetchRef.current?.(item, index);
    }, DETAIL_PREFETCH_REST_MS);
  }, [clear]);
}

export function DataTableStackView<
  T,
  C extends DataTableColumn = DataTableColumn,
>({
  focused,
  detailOpen,
  onBack,
  detailContent,
  detailTitle,
  displayDetailTitle,
  keyboardNavigation = true,
  onDetailKeyDown,
  detailScrollRef,
  prefetchDetail,
  prefetchOnHover = false,
  onCursorChange,
  ...tableProps
}: DataTableStackViewProps<T, C>) {
  const navigation = useKeybindings();
  useShortcut((event) => {
    if (!focused || !detailOpen || !keyboardNavigation) return;
    if (onDetailKeyDown?.(event) === true) {
      event.preventDefault();
      return;
    }
    const scrollBox = detailScrollRef?.current;
    const delta = matchesNavigationKey(navigation, "down", event) ? 1 : matchesNavigationKey(navigation, "up", event) ? -1 : 0;
    if (!scrollBox || !delta) return;
    // Claimed at either end too, so the pane scroll keys never page it on.
    event.stopPropagation();
    event.preventDefault();
    scrollByLines(scrollBox, delta);
  });

  // Each on its own: rows moving under a still pointer as the keys scroll the list never hold back the cursor's.
  const restCursor = useRestingPrefetch(prefetchDetail);
  const restPointer = useRestingPrefetch(prefetchDetail);

  const handleCursorChange = useCallback<NonNullable<DataTableViewProps<T, C>["onCursorChange"]>>((item, index, reason) => {
    onCursorChange?.(item, index, reason);
    restCursor(item, index);
  }, [onCursorChange, restCursor]);

  const rootContent = (
    <DataTableView<T, C>
      {...tableProps}
      focused={focused && !detailOpen}
      keyboardNavigation={keyboardNavigation}
      onCursorChange={handleCursorChange}
      onRowHover={prefetchOnHover ? restPointer : tableProps.onRowHover}
    />
  );

  return (
    <PageStackView
      focused={focused}
      detailOpen={detailOpen}
      onBack={onBack}
      rootContent={rootContent}
      detailContent={detailContent}
      detailTitle={detailTitle}
      displayDetailTitle={displayDetailTitle}
    />
  );
}
