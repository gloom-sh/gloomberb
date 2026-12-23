import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { DataTableKeyEvent } from "./view";
import type { PaneFooterSegment } from "../layout/pane/footer";
import { useShortcut } from "../../react/input";
import { isPlainKey } from "../../utils/keyboard";
import { readableStatus } from "../../utils/reason-codes";
import { nextHeaderSort, type HeaderSortOptions, type SortPreference } from "../../utils/sort-values";
import { getLanguage, t } from "../../i18n";
import { localizedUiError } from "../../utils/ui-error-text";

/** `loading`, and the failure in words: a bare reason code (UPSTREAM_ERROR) reads as what happened. */
export function loadingErrorFooterInfo(loading: boolean, error: string | null | undefined): PaneFooterSegment[] {
  const message = readableStatus(error?.trim() ?? "");
  const zhCN = getLanguage() === "zh-CN";
  return [
    ...(loading ? [{ id: "loading", progress: true, parts: [{ text: zhCN ? t("loading") : "loading", tone: "muted" as const }] }] : []),
    ...(message ? [{ id: "error", parts: [{ text: zhCN ? localizedUiError(message) : message, tone: "warning" as const }] }] : []),
  ];
}

export function handleRefreshKey(event: DataTableKeyEvent, reload: () => void, options: { stopPropagation?: boolean } = {}): boolean {
  // A modified r (Shift+R refresh all, CmdOrCtrl+Shift+R resize) belongs to the app.
  if (!isPlainKey(event, "r")) return false;
  event.preventDefault?.();
  if (options.stopPropagation) event.stopPropagation?.();
  reload();
  return true;
}

/** Plain `r` reloads the focused pane in every state, including a failed load that mounts no table. */
export function usePaneRefreshKey(
  reload: () => void,
  { focused, enabled = true }: { focused: boolean; enabled?: boolean },
): void {
  useShortcut((event) => {
    if (!event.defaultPrevented) handleRefreshKey(event, reload, { stopPropagation: true });
  }, { enabled: focused && enabled });
}

export function useClampSelectedIndex(
  rowCount: number,
  selectedIdx: number,
  setSelectedIdx: (value: number) => void,
): void {
  useEffect(() => {
    if (rowCount > 0 && selectedIdx >= rowCount) setSelectedIdx(rowCount - 1);
  }, [rowCount, selectedIdx, setSelectedIdx]);
}

export type TableSortOptions<Id extends string, Reset> = HeaderSortOptions<Id, Reset> & {
  /** When set, ignores header clicks on column ids outside this list. */
  columns?: readonly Id[];
};

/** Stable `onHeaderClick` handler backed by `nextHeaderSort` for any sort state setter. */
export function useHeaderSortHandler<S extends SortPreference<string>>(
  setSort: Dispatch<SetStateAction<S>>,
  options?: TableSortOptions<NonNullable<S["columnId"]>, S>,
): (columnId: string) => void {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  return useCallback((columnId: string) => {
    const opts = optionsRef.current;
    type Id = NonNullable<S["columnId"]>;
    if (opts?.columns && !opts.columns.includes(columnId as Id)) return;
    setSort((current) => nextHeaderSort(current as SortPreference<Id>, columnId as Id, opts) as S);
  }, [setSort]);
}

/** Local table sort state + spreadable `sortProps` (`sortColumnId`, `sortDirection`, `onHeaderClick`). */
export function useTableSort<S extends SortPreference<string>>(
  initial: S | (() => S),
  options?: TableSortOptions<NonNullable<S["columnId"]>, S>,
) {
  const [sort, setSort] = useState<S>(initial);
  const onHeaderClick = useHeaderSortHandler(setSort, options);
  return {
    sort,
    setSort,
    onHeaderClick,
    sortProps: { sortColumnId: sort.columnId, sortDirection: sort.direction, onHeaderClick },
  };
}
