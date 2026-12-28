import { useCallback, useMemo, useState, type ReactNode } from "react";
import {
  DataTableView,
  QueryBar,
  useQueryBarSearch,
  type DataTableColumn,
  type DataTableSelectionChangeReason,
  type QueryBarFilter,
  type QueryBarView,
} from "../../../components";
import type { DataTableViewProps } from "../../../components/data-table/view";
import { handleRefreshKey } from "../../../components/data-table/table-pane";
import { useChartViewReset } from "../../../components/chart/core/view-reset";
import { FILL_REST } from "../../../components/ui/fill";
import { useShortcut } from "../../../react/input";
import { Box, ScrollBox, useUiCapabilities } from "../../../ui";
import { isPlainKey } from "../../../utils/keyboard";
import { usePaneShareItem, type PaneShareItemPart } from "../../../shares/pane-item";

/** From this width the detail sits beside the table, and under it in a narrower pane. */
const SPLIT_MIN_WIDTH = 108;
/** From this width it does so too where the pane is too short to hold the table over a chart that reads. */
const SHORT_SPLIT_MIN_WIDTH = 88;
/** Desktop and web: the hairline between the table and the detail beside it, or under it. */
const TABLE_EDGE = {
  beside: { borderRight: "1px solid var(--gloom-hairline)" },
  above: { borderBottom: "1px solid var(--gloom-hairline)" },
};
/** The rows a detail's figures, legend and chart take under the table. */
const STACKED_DETAIL_ROWS = 20;

/**
 * The table commits keyboard moves by index after a short delay. When a filter
 * changes the rows in between, that index lands on a different item, and
 * honouring it would silently rewrite the persisted setting as the user types.
 * Pointer and activation commits are explicit, so they are always honoured.
 */
function shouldPersistSelection({
  id,
  reason,
  selectionOnScreen,
  knownIds,
}: {
  id: string;
  reason: DataTableSelectionChangeReason;
  selectionOnScreen: boolean;
  knownIds: readonly string[];
}): boolean {
  if (!knownIds.includes(id)) return false;
  return reason !== "keyboard" || selectionOnScreen;
}

/**
 * Filter, selection and keys for a series list beside its detail: `/` focuses
 * the filter, `r` reloads, and a range option's `hint` key picks that range. A
 * range marked `chartRange` sends the detail chart back to it when chosen again.
 */
export function useSeriesList<Item, R extends string>({
  focused,
  items,
  getId,
  matchesQuery,
  selectedId,
  onSelect,
  reload,
  range,
  shareItem,
}: {
  focused: boolean;
  /** Every selectable series, in list order. */
  items: readonly Item[];
  getId: (item: Item) => string;
  /** Keep module-level: the filtered list is memoized on it. */
  matchesQuery: (item: Item, query: string) => boolean;
  /** The persisted selection; the first item stands in until it resolves. */
  selectedId: string;
  onSelect: (id: string) => void;
  reload: () => void;
  range: Pick<QueryBarView<R>, "value" | "options" | "onChange" | "chartRange">;
  /** What a link to the pane says it is on: the series its detail shows. */
  shareItem?: (item: Item) => PaneShareItemPart | null;
}) {
  const [query, setQuery] = useState("");
  const { active: searchFocused, searchProps } = useQueryBarSearch();
  const resetChartView = useChartViewReset();

  // The table leaves `r` to this handler, which also answers with no table focused.
  useShortcut((event) => {
    if (!focused || searchFocused || event.targetEditable || event.defaultPrevented) return;
    if (handleRefreshKey(event, reload, { stopPropagation: true })) return;
    const picked = range.options.find((option) => option.hint && isPlainKey(event, option.hint));
    if (!picked) return;
    event.preventDefault?.();
    event.stopPropagation?.();
    if (range.chartRange && picked.value === range.value) resetChartView();
    else range.onChange(picked.value);
  });

  const normalizedQuery = query.trim().toLowerCase();
  const visible = useMemo(
    () => items.filter((item) => matchesQuery(item, normalizedQuery)),
    [items, matchesQuery, normalizedQuery],
  );
  // Filtering narrows the list, but the detail keeps showing the chosen series
  // until the user picks another, so typing never blanks the chart.
  const selected = items.find((item) => getId(item) === selectedId) ?? items[0] ?? null;
  const selectedItemId = selected ? getId(selected) : null;
  const selectionOnScreen = visible.some((item) => getId(item) === selectedItemId);
  usePaneShareItem(selected && shareItem ? () => shareItem(selected) : null);

  const choose = useCallback((id: string, reason: DataTableSelectionChangeReason) => {
    if (!shouldPersistSelection({
      id,
      reason,
      selectionOnScreen,
      knownIds: items.map(getId),
    })) return;
    onSelect(id);
  }, [getId, items, onSelect, selectionOnScreen]);

  return {
    normalizedQuery,
    visible,
    selected,
    selectedId: selectedItemId,
    choose,
    searchFocused,
    range,
    search: {
      value: query,
      onChange: setQuery,
      focused,
      ...searchProps,
      debounceMs: 80,
    },
  };
}

/**
 * A filter and range strip over a series table, with the selected series'
 * detail beside it on a wide pane and under it on a narrow one.
 */
export function SeriesListDetail<Row, Column extends DataTableColumn, R extends string>({
  list,
  width,
  height,
  focused,
  listWidth: maxListWidth,
  searchPlaceholder,
  filters,
  columns: buildColumns,
  rows,
  getRowId,
  renderCell,
  isNavigable,
  renderSectionHeader,
  emptyStateTitle,
  status,
  extraDetailRows = 0,
  renderDetail,
}: Pick<DataTableViewProps<Row, Column>, "renderCell" | "isNavigable" | "renderSectionHeader" | "emptyStateTitle" | "status"> & {
  list: ReturnType<typeof useSeriesList<unknown, R>>;
  width: number;
  height: number;
  focused: boolean;
  /** The table's width beside the detail. */
  listWidth: number;
  searchPlaceholder: string;
  /** Choices beside the search that pick which series the list holds, such as a model. */
  filters?: QueryBarFilter[];
  columns: (width: number, stacked: boolean) => Column[];
  /** Table rows for the visible items, with any section headers. */
  rows: Row[];
  /** Keep module-level, like the cell and header renderers, so memoized rows survive re-renders. */
  getRowId: (row: Row) => string;
  /** Rows the detail draws besides its figures and chart, which a stacked table leaves to it. */
  extraDetailRows?: number;
  renderDetail: (size: { width: number; height: number; focused: boolean }) => ReactNode;
}) {
  const { nativePaneChrome } = useUiCapabilities();
  const split = width >= SPLIT_MIN_WIDTH
    || (width >= SHORT_SPLIT_MIN_WIDTH && height < rows.length + 3 + STACKED_DETAIL_ROWS);
  const listWidth = split ? Math.min(maxListWidth, Math.floor(width * 0.4)) : width;
  const detailWidth = split ? width - listWidth : width;
  // The terminal scroller draws its bar in the last column; the detail stays clear of it.
  const detailContentWidth = Math.max(1, detailWidth - (nativePaneChrome ? 0 : 1));
  const columns = buildColumns(listWidth, !split);
  // Everything under the query bar. The split table fills it to the footer.
  const bodyHeight = Math.max(1, height - 1);
  // An empty table needs room for the heading, the inset and the message.
  // The web header takes slightly more than one row.
  const emptyRows = nativePaneChrome ? 4 : 3;
  const stackedHeight = rows.length === 0
    ? Math.min(bodyHeight, emptyRows)
    : Math.min(rows.length + 2, Math.max(3, height - 12 - extraDetailRows));
  const tableHeight = split ? Math.max(3, bodyHeight) : stackedHeight;
  // The stacked table consumes real rows. Giving its detail scroller the whole
  // pane height leaves its lower content clipped outside the scroll viewport.
  const detailHeight = split ? bodyHeight : Math.max(1, bodyHeight - tableHeight);
  const bodyFocused = focused && !list.searchFocused;
  // On the desktop and the web the query bar is taller than a row, so the
  // split table and the detail take what is left under it by flex and end at
  // the pane footer; the row counts above stay the terminal's.
  const fill = nativePaneChrome ? FILL_REST : null;

  return (
    <Box flexDirection="column" width={width} {...(fill ?? { height })}>
      <QueryBar width={width} search={{ ...list.search, placeholder: searchPlaceholder }} filters={filters} view={list.range} />
      <Box flexDirection={split ? "row" : "column"} flexGrow={1} overflow="hidden" {...(fill ? { flexBasis: 0, minHeight: 0 } : {})}>
        <Box flexDirection="column" width={listWidth} flexShrink={0}>
          <Box flexDirection="column" width={listWidth} overflow="hidden"
            style={nativePaneChrome ? TABLE_EDGE[split ? "beside" : "above"] : undefined} {...(fill && split ? fill : { height: tableHeight, flexShrink: 0 })}>
            <DataTableView<Row, Column>
              focused={bodyFocused}
              rootWidth={listWidth}
              rootHeight={tableHeight}
              columns={columns}
              items={rows}
              sortColumnId={null}
              sortDirection="asc"
              selection={{
                kind: "id",
                selectedId: list.selectedId,
                getId: getRowId,
                onChange: (id, _item, _index, reason) => list.choose(String(id), reason),
              }}
              isNavigable={isNavigable}
              getItemKey={getRowId}
              renderCell={renderCell}
              renderSectionHeader={renderSectionHeader}
              emptyStateTitle={emptyStateTitle}
              status={status}
            />
          </Box>
        </Box>

        <Box flexDirection="column" width={detailWidth} overflow="hidden" {...(fill ? split ? { flexGrow: 1, minHeight: 0 } : fill : { flexGrow: 1, height: detailHeight })}>
          <ScrollBox scrollY focusable={false} {...(fill ? fill : { height: detailHeight })}>
            {renderDetail({ width: detailContentWidth, height: detailHeight, focused: bodyFocused })}
          </ScrollBox>
        </Box>
      </Box>
    </Box>
  );
}
