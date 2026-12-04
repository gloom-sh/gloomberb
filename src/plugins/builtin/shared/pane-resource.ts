import type { SetStateAction } from "react";
import { useHeaderSortHandler, usePaneRefreshKey, type TableSortOptions } from "../../../components/data-table/table-pane";
import { usePluginPaneState } from "../../runtime/state";
import { useAsyncResource } from "../../../react/async-resource";
import { useAutoRefresh, type AutoRefreshOptions } from "../../../react/auto-refresh";
import { usePaneSettingValue } from "../../../state/app/context";
import type { SortPreference } from "../../../utils/sort-values";

type AsyncResourceOptions<T> = NonNullable<Parameters<typeof useAsyncResource<T>>[1]>;

export type UsePaneResourceOptions<T> = AsyncResourceOptions<T> & {
  focused: boolean;
  /** Auto-refresh config. */
  autoRefresh?: boolean | (AutoRefreshOptions & {
    lastUpdated?: number | null;
  });
  /** Manual refresh key (`r`) config. */
  refreshKey?: boolean | {
    enabled?: boolean;
    skipWhileLoading?: boolean;
    onReload?: (reload: () => void) => void;
  };
};

/** Standard async pane data hook combining `useAsyncResource`, `useAutoRefresh`, and `usePaneRefreshKey`. */
export function usePaneResource<T>(
  loader: ((force: boolean, signal: AbortSignal) => Promise<T>) | null,
  { focused, autoRefresh = true, refreshKey = true, ...resourceOptions }: UsePaneResourceOptions<T>,
) {
  const resource = useAsyncResource(loader, resourceOptions);
  const autoOpts = typeof autoRefresh === "object" ? autoRefresh : undefined;
  const autoLastUpdated = autoRefresh === false
    ? null
    : autoOpts && "lastUpdated" in autoOpts
      ? autoOpts.lastUpdated ?? null
      : resource.updatedAt;
  useAutoRefresh(autoLastUpdated, resource.load, {
    ...(autoOpts?.intervalMs !== undefined ? { intervalMs: autoOpts.intervalMs } : {}),
    enabled: autoRefresh !== false && (autoOpts?.enabled ?? true),
  });
  const keyOpts = typeof refreshKey === "object" ? refreshKey : undefined;
  const keyEnabled = refreshKey !== false && (keyOpts?.enabled ?? true) && (!keyOpts?.skipWhileLoading || !resource.loading);
  const onRefreshKey = keyOpts?.onReload ? () => keyOpts.onReload!(resource.reload) : resource.reload;
  usePaneRefreshKey(onRefreshKey, { focused, enabled: keyEnabled });
  return resource;
}

/** Persisted pane state seeded from a pane setting's opening value. */
export function useSeededPaneState<T>(
  settingKey: string,
  stateKey: string,
  defaultValue: T,
  paneId?: string,
): [T, (value: SetStateAction<T>) => void] {
  const [openingValue] = usePaneSettingValue<T>(settingKey, defaultValue);
  return usePluginPaneState<T>(stateKey, openingValue, paneId);
}

/** Persisted table sort state + spreadable `sortProps` (`sortColumnId`, `sortDirection`, `onHeaderClick`). */
export function usePersistedTableSort<S extends SortPreference<string>>(
  stateKey: string,
  initial: S,
  options?: TableSortOptions<NonNullable<S["columnId"]>, S>,
  paneId?: string,
) {
  const [sort, setSort] = usePluginPaneState<S>(stateKey, initial, paneId);
  const onHeaderClick = useHeaderSortHandler(setSort, options);
  return {
    sort,
    setSort,
    onHeaderClick,
    sortProps: { sortColumnId: sort.columnId, sortDirection: sort.direction, onHeaderClick },
  };
}
