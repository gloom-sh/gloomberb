import { useCallback, useEffect, useMemo, useState } from "react";
import { DataTableView, type DataTableColumnReorder, type DataTableVisibleRange } from "../../../components";
import type { PaneProps } from "../../../types/plugin";
import type { PluginModule } from "../plugin-module";
import { TICKER_RESEARCH_PANE_ID } from "../../../types/config";
import { usePaneSettingValue } from "../../../state/app/context";
import { useAssetData, usePluginTickerActions } from "../../runtime";
import { useLiveStreamingSetting } from "../../../state/hooks/live-streaming";
import { nextHeaderSort } from "../../../utils/sort-values";
import { useQuoteBoard, useVisibleBoardSymbols, type BoardQuoteMap } from "../shared/use-quote-board";
import { isQuoteStaleForCurrentSession } from "../../../market-data/quotes/freshness";
import { WORLD_INDICES, REGION_LABELS, getIndicesByRegion, resolveIndexEntries } from "./indices";
import { useWorldIndicesFooter } from "./footer";
import { DOLLAR_INDEX_SYMBOL, dollarIndexQuoteStatus } from "./dollar-index";
import { createPublicPaneShare } from "../shared/public-pane";
import { worldIndicesHeadless } from "./headless";
import {
  buildFlatRows,
  DEFAULT_SORT_PREFERENCE,
  type WorldIndexColumnId,
  type WorldIndexSortPreference,
  type WorldIndexTableRow,
} from "./model";
import {
  createWorldIndexColumns,
  renderWorldIndexCell,
  usesSessionText,
  worldIndexRowNote,
  type WorldIndexColumn,
} from "./table";


/** Stable identity: a fresh literal here would remount the board every render. */
const NO_SAVED_SYMBOLS: string[] = [];

// Rows are memoized by the table; hoisted adapters keep their identity.
const worldIndexRowKey = (row: WorldIndexTableRow) => (
  row.type === "header" ? `header-${row.region}` : row.entry.symbol
);
const isIndexRow = (row: WorldIndexTableRow) => row.type === "row";
function renderRegionHeader(row: WorldIndexTableRow) {
  return row.type === "header" ? { text: REGION_LABELS[row.region] } : null;
}

const WORLD_INDEX_COLUMN_REORDER: DataTableColumnReorder = { anchored: 2 };

function WorldIndicesPane({ focused, width, height }: PaneProps) {
  const { pinTicker } = usePluginTickerActions();
  const dataProvider = useAssetData();
  const [savedSymbols] = usePaneSettingValue<string[]>("symbols", NO_SAVED_SYMBOLS);
  const entries = useMemo(() => resolveIndexEntries(savedSymbols), [savedSymbols]);
  const symbols = useMemo(() => entries.map((entry) => entry.symbol), [entries]);
  const liveStreaming = useLiveStreamingSetting();
  const [selectedSymbol, setSelectedSymbol] = useState<string | null>(null);
  const [sortPreference, setSortPreference] = useState<WorldIndexSortPreference>(DEFAULT_SORT_PREFERENCE);
  const [visibleRange, setVisibleRange] = useState<DataTableVisibleRange | null>(null);
  const indicesByRegion = useMemo(() => getIndicesByRegion(entries), [entries]);
  // The stream follows the rows on screen. A sort on a live column reorders
  // rows as quotes tick, so the window is only known in the fixed orders; a
  // board this size simply counts as fully on screen otherwise.
  const liveSort = sortPreference.columnId !== null && sortPreference.columnId !== "symbol" && sortPreference.columnId !== "name";
  const windowSymbols = useMemo(
    () => buildFlatRows(indicesByRegion, sortPreference, new Map()).map((row) => (
      row.type === "row" ? row.entry.symbol : null
    )),
    [indicesByRegion, sortPreference],
  );
  const visibleSymbols = useVisibleBoardSymbols(windowSymbols, liveSort ? null : visibleRange);
  const { quotes: boardQuotes, refresh } = useQuoteBoard(symbols, { liveStreaming, visibleSymbols, selectedSymbol });
  // A row is stale as `fn WEI` counts it: a quote behind its session (the Nikkei's last level from yesterday once
  // JPX is open), or the dollar index's outside its publication hours, as well as one the board kept after a failed read.
  const quotes = useMemo(() => {
    let marked: BoardQuoteMap | null = null;
    for (const [symbol, state] of boardQuotes) {
      if (state.stale || state.loading || !state.quote) continue;
      const stale = symbol === DOLLAR_INDEX_SYMBOL
        ? dollarIndexQuoteStatus(symbol, state.quote)?.stale === true
        : isQuoteStaleForCurrentSession(state.quote);
      if (stale) (marked ??= new Map(boardQuotes)).set(symbol, { ...state, stale: true });
    }
    return marked ?? boardQuotes;
  }, [boardQuotes]);

  const flatRows = useMemo(
    () => buildFlatRows(indicesByRegion, sortPreference, quotes),
    [indicesByRegion, quotes, sortPreference],
  );
  const selectedFlatIdx = selectedSymbol
    ? flatRows.findIndex((row) => row.type === "row" && row.entry.symbol === selectedSymbol)
    : -1;
  useEffect(() => {
    if (selectedSymbol && selectedFlatIdx >= 0) return;
    const firstRow = flatRows.find((row) => row.type === "row");
    if (firstRow?.type === "row") {
      setSelectedSymbol(firstRow.entry.symbol);
    } else if (selectedSymbol !== null) {
      setSelectedSymbol(null);
    }
  }, [flatRows, selectedFlatIdx, selectedSymbol]);

  const openSelected = useCallback((flatIdx: number) => {
    const row = flatRows[flatIdx];
    if (!row || row.type !== "row") return;
    pinTicker(row.entry.symbol, { floating: true, paneType: TICKER_RESEARCH_PANE_ID });
  }, [flatRows, pinTicker]);

  const selectFlatIndex = useCallback((flatIdx: number) => {
    const row = flatRows[flatIdx];
    if (!row || row.type !== "row") return;
    setSelectedSymbol(row.entry.symbol);
  }, [flatRows]);

  const handleHeaderClick = useCallback((columnId: string) => {
    setSortPreference((current) => nextHeaderSort(current, columnId as WorldIndexColumnId, {
      resetTo: DEFAULT_SORT_PREFERENCE,
    }));
  }, []);

  const columns = useMemo<WorldIndexColumn[]>(() => createWorldIndexColumns(width), [width]);

  const sessionText = usesSessionText(width);
  const renderCell = useCallback((
    row: WorldIndexTableRow,
    column: WorldIndexColumn,
  ) => renderWorldIndexCell(row, column, quotes, { sessionText }), [quotes, sessionText]);

  useWorldIndicesFooter(quotes, refresh, focused);

  return (
    <DataTableView<WorldIndexTableRow, WorldIndexColumn>
      focused={focused}
      selection={{
        kind: "id",
        selectedId: selectedSymbol,
        getId: (row) => row.type === "row" ? row.entry.symbol : `header-${row.region}`,
        onChange: (_id, row, index) => {
          if (row.type === "row") selectFlatIndex(index);
        },
      }}
      isNavigable={isIndexRow}
      onActivate={(_row, index) => openSelected(index)}
      rootWidth={width}
      rootHeight={height}
      columns={columns}
      // The session mark and the index name the row, whether or not the mark has a heading at this width.
      columnReorder={WORLD_INDEX_COLUMN_REORDER}
      items={dataProvider ? flatRows : []}
      sortable
      sortColumnId={sortPreference.columnId}
      sortDirection={sortPreference.direction}
      onHeaderClick={handleHeaderClick}
      onSortChange={(columnId, direction) => setSortPreference((current) => ({ ...current, columnId: columnId as WorldIndexSortPreference["columnId"], direction }))}
      getItemKey={worldIndexRowKey}
      visibleRangeKey={`${sortPreference.columnId}:${sortPreference.direction}`}
      onVisibleRangeChange={setVisibleRange}
      renderSectionHeader={renderRegionHeader}
      renderCell={renderCell}
      rowNote={(row) => worldIndexRowNote(row, quotes)}
      selectedTextOverridesCellColor
      emptyStateTitle="No market data provider connected."
    />
  );
}

export const worldIndicesModule: PluginModule = {
  panes: [
    {
      id: "world-indices",
      name: "World Indices",
      icon: "W",
      component: WorldIndicesPane,
      defaultPosition: "right",
      defaultMode: "floating",
      defaultFloatingSize: { width: 96, height: 32 },
      tableExport: true,
      // Resolved per open so the dialog shows the full board until the user
      // saves a narrower selection.
      settings: (context) => ({
        title: "World Indices Settings",
        values: {
          symbols: resolveIndexEntries(context.settings.symbols as string[] | undefined)
            .map((entry) => entry.symbol),
        },
        fields: [{
          key: "symbols",
          label: "Indices",
          type: "ordered-multi-select",
          options: WORLD_INDICES.map((entry) => ({
            value: entry.symbol,
            label: entry.shortName,
            description: entry.name,
          })),
        }],
      }),
    },
  ],

  paneTemplates: [
    {
      id: "world-indices-pane",
      paneId: "world-indices",
      label: "World Equity Indices",
      description: "Monitor global equity indices grouped by region.",
      // The European indices people search the board by: `catalog dax`, `catalog stoxx`, `catalog european indices`;
      // and the dollar index it lists, which a question names as DXY ("How did DXY do?").
      keywords: ["world", "indices", "global", "equity", "markets", "international", "dax", "xetra", "stoxx", "euro stoxx", "ftse", "cac",
        "germany", "european indices", "dxy", "dollar index"],
      shortcut: { prefix: "WEI" },
      headless: worldIndicesHeadless,
      publicShare: createPublicPaneShare("World Equity Indices"),
    },
  ],
};
