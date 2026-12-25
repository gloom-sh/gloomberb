import { useCallback, useEffect, type ReactNode } from "react";
import { itemNavigationStep, navigationKeyLabel, useKeybindings } from "../../../../app/keybindings";
import {
  DataTableStackView,
  EmptyState,
  PaneStatusBody,
  QueryBar,
  usePaneMenuItems,
  useQueryBarSearch,
  type DataTableCell,
  type DataTableColumn,
  type DataTableKeyEvent,
  type QueryBarSelectFilter,
} from "../../../../components";
import { usePaneRefreshKey } from "../../../../components/data-table/table-pane";
import { usePaneViewNavigation } from "../../../../components/layout/pane/view-keys";
import { useSearchUpRootKeyDown } from "../../../../components/input-search-bar";
import { useAutoRefresh } from "../../../../react/auto-refresh";
import { Box } from "../../../../ui";
import { isPlainKey } from "../../../../utils/keyboard";
import { stopSearchFocusNavigation } from "../../../../utils/search-focus-navigation";
import { usePluginPaneState } from "../../../runtime";
import type { AuctionHistoryWindow } from "./client";
import { useAppLanguage } from "../../../../i18n/react";
import {
  fixedIncomeAuctionEmpty,
  fixedIncomeText,
} from "../fixed-income/display";
import {
  AUCTION_FILTERS,
  auctionHistoryPhrase,
  nextAuctionHistoryWindow,
  nextFilter,
  type AuctionFilter,
} from "./model";

const FILTER_OPTIONS = AUCTION_FILTERS.map((entry) => ({ label: entry.label, value: entry.value }));

export function useAuctionMarketShell<TRow>({
  focused,
  width,
  height,
  selectedStateKey,
  detailStateKey,
  stale,
  fetchedAt,
  loading,
  totalCount,
  rows,
  getId,
  filter,
  setFilter,
  searchQuery,
  setSearchQuery,
  searchPlaceholder,
  marketFilter,
  viewControl,
  reload,
  autoLoad,
  cycleSort,
}: {
  focused: boolean;
  width: number;
  height: number;
  selectedStateKey: string;
  detailStateKey: string;
  stale: boolean;
  fetchedAt: number | null;
  loading: boolean;
  totalCount: number;
  rows: readonly TRow[];
  getId: (row: TRow) => string;
  filter: AuctionFilter;
  setFilter: (next: AuctionFilter) => void;
  searchQuery: string;
  setSearchQuery: (next: string) => void;
  searchPlaceholder: string | [string, string];
  marketFilter: QueryBarSelectFilter;
  viewControl?: { value: string; options: ReadonlyArray<{ value: string; label: string }>; onChange: (value: string) => void };
  reload: () => void;
  autoLoad: () => void;
  cycleSort: (step: 1 | -1) => void;
}) {
  const language = useAppLanguage();
  const [selectedId, setSelectedId] = usePluginPaneState<string | null>(selectedStateKey, null);
  const [detailOpen, setDetailOpen] = usePluginPaneState<boolean>(detailStateKey, false);
  const { active: searchFocused, focus: focusSearch, blur: blurSearch, searchProps } = useQueryBarSearch();

  useAutoRefresh(stale ? null : fetchedAt, autoLoad);
  usePaneRefreshKey(reload, { focused, enabled: !searchFocused });

  const selected = rows.find((row) => getId(row) === selectedId) ?? null;

  useEffect(() => {
    // Before the first answer there is nothing to match a restored selection
    // against, so leave it alone rather than clear it.
    if (totalCount === 0 && loading) return;
    if (rows.length === 0) {
      if (selectedId !== null) setSelectedId(null);
      setDetailOpen(false);
      return;
    }
    if (!selectedId || !rows.some((row) => getId(row) === selectedId)) {
      setSelectedId(getId(rows[0]!));
    }
  }, [getId, loading, rows, selectedId, setDetailOpen, setSelectedId, totalCount]);

  const selectFilter = useCallback((next: AuctionFilter) => {
    setFilter(next);
    setDetailOpen(false);
  }, [setDetailOpen, setFilter]);
  const cycleFilter = useCallback(() => {
    setFilter(nextFilter(filter));
    setDetailOpen(false);
  }, [filter, setDetailOpen, setFilter]);

  const bindings = useKeybindings();
  const handlePaneKey = useCallback((event: DataTableKeyEvent): boolean => {
    if (isPlainKey(event, "f")) {
      stopSearchFocusNavigation(event);
      cycleFilter();
      return true;
    }
    const step = itemNavigationStep(bindings, event);
    if (step) {
      stopSearchFocusNavigation(event);
      cycleSort(step);
      return true;
    }
    return false;
  }, [bindings, cycleFilter, cycleSort]);
  const handleRootKeyDown = useSearchUpRootKeyDown(focusSearch, handlePaneKey);

  usePaneMenuItems("treasury-auctions:sort-keys", () => detailOpen || totalCount === 0 ? null : [
    { id: "sort-previous", label: fixedIncomeText("Previous Sort Column", language), accelerator: navigationKeyLabel(bindings, "prev-item"), onSelect: () => cycleSort(-1) },
    { id: "sort-next", label: fixedIncomeText("Next Sort Column", language), accelerator: navigationKeyLabel(bindings, "next-item"), onSelect: () => cycleSort(1) },
  ], [bindings, cycleSort, detailOpen, language, totalCount]);

  const filterOptions = FILTER_OPTIONS.map((entry) => ({ ...entry, label: fixedIncomeText(entry.label, language) }));
  usePaneViewNavigation({
    value: filter, options: filterOptions, onChange: (value) => selectFilter(value as AuctionFilter), label: fixedIncomeText("Maturity", language),
  }, "tabs", { focused: focused && !detailOpen && !searchFocused, picker: true });
  const queryBar = (
    <QueryBar
      width={width}
      search={{
        value: searchQuery,
        onChange: setSearchQuery,
        placeholder: searchPlaceholder,
        focused: focused && !detailOpen,
        ...searchProps,
      }}
      filters={[
        { id: "type", label: fixedIncomeText("Type", language), value: filter, defaultValue: "all", options: filterOptions, inline: true,
          onChange: (value) => selectFilter(value as AuctionFilter) },
        marketFilter,
      ]}
      view={viewControl}
    />
  );

  return {
    selectedId,
    setSelectedId,
    selected,
    detailOpen,
    setDetailOpen,
    searchFocused,
    focusSearch,
    blurSearch,
    cycleFilter,
    nextSortKey: navigationKeyLabel(bindings, "next-item"),
    handlePaneKey,
    handleRootKeyDown,
    queryBar,
    rootHeight: Math.max(1, height),
  };
}

export function AuctionMarketView<TRow, TCol extends DataTableColumn>({
  width,
  height,
  focused,
  loading,
  error,
  totalCount,
  loadingLabel,
  unavailableTitle,
  shell,
  columns,
  rows,
  getId,
  sortColumnId,
  sortDirection,
  onHeaderClick,
  renderCell,
  detailTitle,
  detailContent,
  searchQuery,
  historyDays,
  itemPlural,
  searchFields,
}: {
  width: number;
  height: number;
  focused: boolean;
  loading: boolean;
  error: string | null;
  totalCount: number;
  loadingLabel: string;
  unavailableTitle: string;
  shell: ReturnType<typeof useAuctionMarketShell<TRow>>;
  columns: TCol[];
  rows: TRow[];
  getId: (row: TRow) => string;
  sortColumnId: string;
  sortDirection: "asc" | "desc";
  onHeaderClick: (columnId: string) => void;
  renderCell: (row: TRow, column: TCol, index: number, rowState: { selected: boolean }) => DataTableCell;
  detailTitle?: string;
  detailContent: ReactNode;
  searchQuery: string;
  historyDays: AuctionHistoryWindow;
  itemPlural: string;
  searchFields: string;
}) {
  const language = useAppLanguage();
  const emptyCopy = fixedIncomeAuctionEmpty(
    itemPlural === "tenders" ? "hk" : "us",
    Boolean(searchQuery.trim()),
    auctionHistoryPhrase(historyDays),
    Boolean(nextAuctionHistoryWindow(historyDays)),
    language,
    itemPlural,
    searchFields,
  );
  if (loading && totalCount === 0) {
    return (
      <Box flexDirection="column" width={width} height={height}>
        {shell.queryBar}
        <PaneStatusBody loading align="center" loadingLabel={loadingLabel} />
      </Box>
    );
  }
  if (error && totalCount === 0) {
    return (
      <Box flexDirection="column" width={width} height={height}>
        {shell.queryBar}
        <Box padding={1}>
          <EmptyState status="error" title={unavailableTitle} message={error} />
        </Box>
      </Box>
    );
  }
  return (
    <Box flexDirection="column" width={width} height={height}>
      <DataTableStackView<TRow, TCol>
        focused={focused && !shell.searchFocused}
        detailOpen={shell.detailOpen && !!shell.selected}
        onBack={() => shell.setDetailOpen(false)}
        detailContent={detailContent}
        detailTitle={detailTitle}
        rootBefore={shell.queryBar}
        onRootKeyDown={shell.handleRootKeyDown}
        onDetailKeyDown={shell.handlePaneKey}
        selection={{
          kind: "id",
          selectedId: shell.selectedId,
          getId,
          onChange: (id) => shell.setSelectedId(id),
        }}
        onActivate={() => {
          shell.blurSearch();
          shell.setDetailOpen(true);
        }}
        rootWidth={width}
        rootHeight={shell.rootHeight}
        columns={columns}
        items={rows}
        sortColumnId={sortColumnId}
        sortDirection={sortDirection}
        onHeaderClick={onHeaderClick}
        getItemKey={getId}
        renderCell={renderCell}
        emptyStateTitle={emptyCopy.title}
        emptyStateHint={emptyCopy.hint}
      />
    </Box>
  );
}
