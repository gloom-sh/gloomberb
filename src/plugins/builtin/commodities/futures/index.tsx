import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { itemNavigationStep, navigationKeyLabel, useKeybindings } from "../../../../app/keybindings";
import {
  Button,
  DataTableView,
  PaneStatusBody,
  QueryBar,
  usePaneFooter,
  usePaneMenuItems,
  useQueryBarSearch,
  type DataTableKeyEvent,
  type DataTableVisibleRange,
  type PaneFooterSegment,
} from "../../../../components";
import { handleRefreshKey, loadFailureNotice } from "../../../../components/data-table/table-pane";
import { useRemoteUiNode } from "../../../../remote/semantic-tree";
import { usePaneVisible } from "../../../../state/app/activity";
import { useOptionalPaneSettingUpdater, usePaneInstance, usePaneSettingValue } from "../../../../state/app/context";
import { TICKER_RESEARCH_PANE_ID } from "../../../../types/config";
import type { PaneProps } from "../../../../types/plugin";
import { stopSearchFocusNavigation } from "../../../../utils/search-focus-navigation";
import { useSearchUpRootKeyDown } from "../../../../components/input-search-bar";
import { cycleSortPreference, nextHeaderSort } from "../../../../utils/sort-values";
import { useAssetData, usePluginTickerActions } from "../../../runtime";
import type { PluginModule } from "../../plugin-module";
import { FUTURES_SERIES } from "./series";
import { useLiveStreamingSetting } from "../../../../state/hooks/live-streaming";
import { quoteObservation } from "../../shared/report-freshness";
import { useQuoteDelayFooter } from "../../../cloud-ui";
import {
  boardErrorMessage,
  boardHeadlineQuote,
  boardQuotes,
  quoteBoardFooterInfo,
  quoteBoardStatus,
  useQuoteBoard,
  useVisibleBoardSymbols,
  type BoardQuoteMap,
} from "../../shared/use-quote-board";
import {
  FUTURES_BOARD_ROWS,
  FUTURES_SECTOR_LABELS,
  futuresBoardCode,
  futuresBoardContract,
  getContractsBySector,
  type FuturesSector,
} from "../../../../market-data/futures-board";
import {
  buildFuturesRows,
  DEFAULT_FUTURES_SORT,
  effectiveCollapsedSectors,
  FUTURES_RETURN_COLUMNS,
  futuresBoardQuotes,
  futuresNoMatchFailure,
  futuresReturnBaseText,
  futuresReturnGapNotes,
  futuresRowId,
  futuresRowReturnGapNotice, futuresRowReturnGapText,
  futuresSessionQuote,
  type FuturesColumnId,
  type FuturesSortPreference,
  type FuturesTableRow,
} from "./model";
import {
  createFuturesColumns,
  DEFAULT_FUTURES_COLUMN_IDS,
  FUTURES_COLUMN_DEFS,
  FUTURES_REPORT_COLUMNS,
  FUTURES_PRICE_KIND_COLUMN,
  futuresClosePriceKind,
  renderFuturesCell,
  resolveFuturesColumnIds,
  usesSessionText,
  type FuturesColumn,
} from "./table";
import { useFuturesBoardTerms } from "./use-board-terms";
import { useFrontContractReturns } from "./use-front-returns";
import { COMMODITIES_ENERGY_PANE_ID } from "../commodities-energy/view-state";
import { t } from "../../../../i18n";

const FUTURES_PANE_ID = "futures";

const FUTURES_SYMBOLS = FUTURES_BOARD_ROWS.map((contract) => contract.symbol);
const FUTURES_CODES = new Map(FUTURES_BOARD_ROWS.map((contract) => [contract.symbol, contract.generic ? contract.symbol : contract.code]));

const alwaysNavigable = () => true;
/** How long the cursor rests on a row before the workspace's Curve tab follows it. */
const CURVE_FOLLOW_MS = 150;
const NO_BOARD_QUOTES: BoardQuoteMap = new Map();
/** Columns whose order moves with every tick; the others keep a fixed order. */
const LIVE_SORT_COLUMNS = new Set<string>([
  "status", "price", "change", "changePercent", "return1w", "return1m", "returnYtd", "volume", "time",
]);

export function FuturesPane({ focused, width, height }: PaneProps) {
  const { pinTicker } = usePluginTickerActions();
  const dataProvider = useAssetData();
  const paneInstance = usePaneInstance();
  const updateColumnIds = useOptionalPaneSettingUpdater(paneInstance?.instanceId ?? null, "columnIds");
  const liveStreaming = useLiveStreamingSetting();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [sortPreference, setSortPreference] = useState<FuturesSortPreference>(DEFAULT_FUTURES_SORT);
  // `FUT TTF` opens the board searched for the contract it names.
  const [searchQuery, setSearchQuery] = useState(() => paneInstance?.params?.query ?? "");
  const { active: searchFocused, focus: focusSearch, searchProps } = useQueryBarSearch();
  const [collapsedSectors, setCollapsedSectors] = useState<ReadonlySet<FuturesSector>>(new Set());
  const [visibleRange, setVisibleRange] = useState<DataTableVisibleRange | null>(null);

  const contractsBySector = useMemo(() => getContractsBySector(), []);
  // The stream follows the rows on screen; collapsed sectors and filtered-out contracts drop to the off-screen cadence.
  const windowSymbols = useMemo(
    () => buildFuturesRows(contractsBySector, sortPreference, NO_BOARD_QUOTES, {
      query: searchQuery,
      collapsed: collapsedSectors,
    }).map((row) => (row.type === "row" ? row.contract.symbol : null)),
    [collapsedSectors, contractsBySector, searchQuery, sortPreference],
  );
  // The rows the board lists: the cached board paints at once and only these
  // are refreshed, so `FUT gold` waits on gold alone.
  const listedSymbols = useMemo(
    () => new Set(windowSymbols.filter((symbol): symbol is string => symbol !== null)),
    [windowSymbols],
  );
  const liveSort = sortPreference.columnId !== null && LIVE_SORT_COLUMNS.has(sortPreference.columnId);
  const visibleSymbols = useVisibleBoardSymbols(
    windowSymbols,
    liveSort || !visibleRange ? { start: 0, end: windowSymbols.length } : visibleRange,
  );
  const { quotes, refresh } = useQuoteBoard(FUTURES_SYMBOLS, {
    liveStreaming,
    visibleSymbols,
    selectedSymbol: selectedId,
    cacheFirst: true,
    listedSymbols,
  });
  // Status, the empty state and the report's date describe the listed rows, not the hidden ones.
  const listedQuotes = useMemo<BoardQuoteMap>(
    () => new Map([...quotes].filter(([symbol]) => listedSymbols.has(symbol))),
    [listedSymbols, quotes],
  );
  const listedContracts = useMemo(
    () => FUTURES_BOARD_ROWS.filter((contract) => listedSymbols.has(contract.symbol)),
    [listedSymbols],
  );
  const visibleColumnIds = useMemo(
    () => resolveFuturesColumnIds(paneInstance?.settings?.columnIds as string[] | undefined),
    [paneInstance?.settings?.columnIds],
  );
  const columns = useMemo<FuturesColumn[]>(
    () => createFuturesColumns(width, visibleColumnIds),
    [visibleColumnIds, width],
  );
  const paneVisible = usePaneVisible();
  const showsReturns = columns.some((column) => FUTURES_RETURN_COLUMNS[column.id]);
  const returns = useFrontContractReturns(listedContracts, quotes, dataProvider, showsReturns && paneVisible);
  // What each drawn return runs from (`1M from Mon 5 Oct close`): the report says it, the desktop header's hover too.
  const returnBases = useMemo(() => new Map(columns.flatMap((column) => {
    const horizon = FUTURES_RETURN_COLUMNS[column.id];
    const text = horizon ? futuresReturnBaseText(horizon, returns) : null;
    return text ? [[column.id, text] as const] : [];
  })), [columns, returns]);
  const titledColumns = useMemo(() => returnBases.size === 0 ? columns
    : columns.map((column) => returnBases.has(column.id) ? { ...column, title: returnBases.get(column.id) } : column), [columns, returnBases]);
  // A header dragged to a new place rewrites the Columns setting; back in the default order, the setting goes, so
  // columns later added to the defaults still show. The session mark and the symbol name the row and stay first.
  const anchoredColumns = columns.findIndex((column) => column.id !== "status" && column.id !== "code");
  const columnReorder = useMemo(() => ({
    anchored: anchoredColumns > 0 ? anchoredColumns : undefined,
    control: {
      order: visibleColumnIds,
      defaultOrder: DEFAULT_FUTURES_COLUMN_IDS,
      onChange: (ids: string[] | undefined) => updateColumnIds(() => ids),
    },
  }), [anchoredColumns, updateColumnIds, visibleColumnIds]);
  useRemoteUiNode(returnBases.size > 0 ? {
    role: "report-notice",
    label: "Return base dates",
    getMetadata: () => ({ text: `Returns: ${[...returnBases.values()].join("; ")}.` }),
  } : null);
  // Why a drawn return is a dash, every row that has one: a contract listed since the base close, or one whose history starts later.
  const drawnHorizons = useMemo(() => columns.flatMap((column) => FUTURES_RETURN_COLUMNS[column.id] ?? []), [columns]);
  const returnGapNotes = useMemo(() => futuresReturnGapNotes(listedContracts, returns, drawnHorizons),
    [drawnHorizons, listedContracts, returns]);
  useRemoteUiNode(returnGapNotes.length > 0 ? {
    role: "report-notice",
    label: "Empty returns",
    getMetadata: () => ({ text: returnGapNotes.join(" ") }),
  } : null);
  // The unit a price counts and the month a symbol rolled past, as `quote` reads them.
  const terms = useFuturesBoardTerms(listedContracts, !!dataProvider && paneVisible);
  // Each move measured as `quote` measures it with the row's terms, so a row never flips between references at the reopen.
  const shownQuotes = useMemo(() => futuresBoardQuotes(quotes, terms), [quotes, terms]);
  const showPriceBasis = listedContracts.some((contract) => futuresClosePriceKind(contract, shownQuotes.get(contract.symbol)?.quote) != null);
  const priceBasisNote = showPriceBasis ? "Price: S = settlement, T = last trade (settlement unconfirmed)" : null;
  useRemoteUiNode(priceBasisNote ? {
    role: "report-notice",
    label: "Price basis",
    getMetadata: () => ({ text: priceBasisNote }),
  } : null);

  const visibleCollapsed = effectiveCollapsedSectors(collapsedSectors, searchQuery);
  const rows = useMemo(
    () => buildFuturesRows(contractsBySector, sortPreference, shownQuotes, {
      query: searchQuery,
      collapsed: collapsedSectors,
      returns,
      terms,
    }),
    [collapsedSectors, contractsBySector, returns, searchQuery, shownQuotes, sortPreference, terms],
  );

  const sessionText = usesSessionText(width);
  const quotesRef = useRef(shownQuotes);
  const returnsRef = useRef(returns);
  const termsRef = useRef(terms);
  quotesRef.current = shownQuotes;
  returnsRef.current = returns;
  termsRef.current = terms;
  const renderCell = useCallback((
    row: FuturesTableRow,
    column: FuturesColumn,
  ) => renderFuturesCell(row, column, quotesRef.current, { sessionText, returns: returnsRef.current, terms: termsRef.current, now: Date.now() }),
  [sessionText]);
  // Everything a cell reads: the headline figures the board shows, the quote's
  // other fields, whether the last good quote is held over, and the returns.
  const getRowVersion = useCallback((row: FuturesTableRow) => {
    if (row.type !== "row") return row.sector;
    const state = shownQuotes.get(row.contract.symbol);
    const quote = state?.quote ? boardHeadlineQuote(state.quote) : null;
    const values = returns.get(row.contract.symbol);
    const contract = terms.get(row.contract.symbol);
    return [
      state?.loading, state?.stale,
      quote?.price, quote?.change, quote?.changePercent, quote?.previousClose, quote?.volume, quote?.lastUpdated, quote?.symbol, quote?.name,
      futuresSessionQuote(row.contract, quote)?.marketState, quote?.futuresPriceKind,
      values?.loading, ...Object.values(values?.values ?? {}),
      contract?.loading, contract?.terms?.spec?.unit, contract?.terms?.deliveryMonth, contract?.terms?.nearest?.contract,
      contract?.terms?.nearest?.lastTrade,
    ].join(":");
  }, [returns, shownQuotes, terms]);

  const toggleSector = useCallback((sector: FuturesSector) => {
    setCollapsedSectors((current) => {
      const next = new Set(current);
      if (next.has(sector)) next.delete(sector);
      else next.add(sector);
      return next;
    });
  }, []);

  // Memoized so the table's row memo holds while the selection moves.
  const renderSectorHeader = useCallback((row: FuturesTableRow) => (
    row.type === "header"
      ? {
        text: FUTURES_SECTOR_LABELS[row.sector],
        expanded: !visibleCollapsed.has(row.sector),
        onMouseDown: () => toggleSector(row.sector),
      }
      : null
  ), [toggleSector, visibleCollapsed]);

  const cycleSort = useCallback((step: 1 | -1) => {
    setSortPreference((current) => cycleSortPreference<FuturesColumnId>(
      visibleColumnIds,
      current,
      step,
      { allowUnsorted: true },
    ));
  }, [visibleColumnIds]);
  const bindings = useKeybindings();
  usePaneMenuItems(`${FUTURES_PANE_ID}:sort-keys`, () => [
    { id: "sort-next", label: "Next Sort", accelerator: navigationKeyLabel(bindings, "next-item"), onSelect: () => cycleSort(1) },
    { id: "sort-previous", label: "Previous Sort", accelerator: navigationKeyLabel(bindings, "prev-item"), onSelect: () => cycleSort(-1) },
  ], [bindings, cycleSort]);

  useEffect(() => {
    if (rows.length === 0) {
      if (selectedId !== null) setSelectedId(null);
      return;
    }
    if (selectedId && rows.some((row) => futuresRowId(row) === selectedId)) return;
    const firstNavigable = rows.find((row) => row.type === "row") ?? rows[0];
    setSelectedId(firstNavigable ? futuresRowId(firstNavigable) : null);
  }, [rows, selectedId]);

  // In the Commodities & Energy workspace the Curve tab shows the market in view here: the row picked, or the one a
  // search left at the top (`FUT cocoa` opened Curve on ES). The first row an unsearched board selects by itself moves
  // nothing, so `CTM CC` keeps CC when Markets is opened beside it.
  const [picked, setPicked] = useState(false);
  const [, setCurveRoot] = usePaneSettingValue<string | undefined>("root", undefined);
  const selectedRow = rows.find((row) => row.type === "row" && futuresRowId(row) === selectedId);
  // The selected row's empty returns, and why, beside the board's status.
  const selectedGapText = selectedRow?.type === "row" ? futuresRowReturnGapText(returns.get(selectedRow.contract.symbol)?.gaps, drawnHorizons) : null;
  const selectedReturnGap = selectedRow?.type === "row" && selectedGapText ? `${futuresBoardCode(selectedRow.contract)} ${selectedGapText}` : null;
  const selectedReturnGapNotice = selectedRow?.type === "row" ? futuresRowReturnGapNotice(returns.get(selectedRow.contract.symbol)?.gaps, drawnHorizons) : undefined;
  const marketInView = paneInstance?.paneId === COMMODITIES_ENERGY_PANE_ID && (picked || searchQuery.trim()) && selectedRow?.type === "row"
    ? selectedRow.contract.code : null;
  useEffect(() => {
    if (!marketInView) return;
    // Arrowing down the board writes the row it stops on, not every row it passes.
    const timer = setTimeout(() => setCurveRoot(marketInView), CURVE_FOLLOW_MS);
    return () => clearTimeout(timer);
  }, [marketInView, setCurveRoot]);

  // The footer binds the `/` search hint.
  const handlePaneKey = useCallback((event: DataTableKeyEvent): boolean => {
    if (handleRefreshKey(event, refresh, { stopPropagation: true })) return true;
    const step = itemNavigationStep(bindings, event);
    if (step) {
      stopSearchFocusNavigation(event);
      cycleSort(step);
      return true;
    }
    return false;
  }, [bindings, cycleSort, refresh]);

  const handleRootKeyDown = useSearchUpRootKeyDown(focusSearch, handlePaneKey);

  // `fn FUT` and `shot FUT` are dated by the quotes the board shows, as `quote` dates them:
  // the newest, its delay, and whether the markets are open.
  useRemoteUiNode(listedQuotes.size > 0 ? {
    role: "report-freshness",
    label: "Quote freshness",
    getMetadata: () => {
      const now = Date.now();
      return { observations: [...listedQuotes.values()].flatMap((state) => (state.quote ? [quoteObservation(state.quote, now)] : [])) };
    },
  } : null);

  // `fn FUT natgas` with no contract to list fails with what to type instead, not the board's empty labels.
  const noMatch = !!dataProvider && !!searchQuery.trim() && !rows.some((row) => row.type === "row");
  useRemoteUiNode(noMatch ? {
    role: "report-failure",
    label: "No matching contracts",
    getMetadata: () => futuresNoMatchFailure(searchQuery),
  } : null);

  const status = quoteBoardStatus(listedQuotes, (symbol) => FUTURES_CODES.get(symbol));
  const errorMessage = boardErrorMessage(listedQuotes);
  // Every load came back empty: a board of dashes reads as broken, so the
  // body says so once and offers a retry. One quote is enough to keep rows.
  const noQuotes = !!dataProvider && listedQuotes.size > 0 && status.unavailable === listedQuotes.size;
  // Signed out or free, the contracts' quotes are delayed ones.
  const quoteDelay = useQuoteDelayFooter(boardQuotes(listedQuotes), "futures-delay");
  usePaneFooter(FUTURES_PANE_ID, () => {
    if (noQuotes) return { info: [], hints: [] };
    const info: PaneFooterSegment[] = quoteBoardFooterInfo(status);
    if (errorMessage) info.push({ id: "reason", notice: loadFailureNotice(errorMessage), parts: [{ text: errorMessage, tone: "warning" }] });
    if (quoteDelay) info.push(quoteDelay);
    if (priceBasisNote) info.push({ id: "price-basis", notice: t("S marks a settlement price. T marks a last trade whose settlement is not confirmed yet."), parts: [{ text: priceBasisNote, tone: "muted" }] });
    if (selectedReturnGap) info.push({ id: "return-gap", notice: selectedReturnGapNotice, parts: [{ text: selectedReturnGap, tone: "muted" }] });
    return {
      info,
      hints: [{ id: "search", key: "/", label: "search", onPress: focusSearch }],
    };
  }, [
    errorMessage,
    focusSearch,
    noQuotes,
    quoteDelay,
    priceBasisNote,
    selectedReturnGap,
    selectedReturnGapNotice,
    status.latestTs,
    status.loading,
    status.savedAt,
    status.stale,
    status.staleSymbol,
    status.unavailable,
  ]);

  if (noQuotes) {
    return (
      <PaneStatusBody
        width={width}
        height={height}
        error={errorMessage ?? "No quotes returned."}
        subject="Futures quotes"
        retry={{ onRetry: refresh }}
      />
    );
  }

  return (
    <DataTableView<FuturesTableRow, FuturesColumn>
      focused={focused && !searchFocused}
      selection={{
        kind: "id",
        selectedId,
        getId: (row) => futuresRowId(row),
        onChange: (id) => {
          setSelectedId(id);
          setPicked(true);
        },
      }}
      isNavigable={alwaysNavigable}
      onActivate={(row) => {
        if (row.type === "header") {
          toggleSector(row.sector);
          return;
        }
        pinTicker(row.contract.symbol, { floating: true, paneType: TICKER_RESEARCH_PANE_ID });
      }}
      rootWidth={width}
      rootHeight={height}
      columns={titledColumns}
      columnReorder={columnReorder}
      items={dataProvider ? rows : []}
      sortable
      sortColumnId={sortPreference.columnId}
      sortDirection={sortPreference.direction}
      onHeaderClick={(columnId) => setSortPreference((current) => nextHeaderSort(current, columnId as FuturesColumnId, {
        resetTo: DEFAULT_FUTURES_SORT,
      }))}
      onSortChange={(columnId, direction) => setSortPreference((current) => ({ ...current, columnId: columnId as FuturesSortPreference["columnId"], direction }))}
      getItemKey={futuresRowId}
      visibleRangeKey={windowSymbols.join(",")}
      onVisibleRangeChange={setVisibleRange}
      renderSectionHeader={renderSectorHeader}
      renderCell={renderCell}
      getRowVersion={getRowVersion}
      selectedTextOverridesCellColor
      reportEveryRow
      reportColumns={showsReturns ? FUTURES_REPORT_COLUMNS : [FUTURES_PRICE_KIND_COLUMN]}
      emptyStateTitle={searchQuery.trim()
        ? "No matching contracts."
        : "No market data provider connected."}
      emptyStateActions={searchQuery.trim() ? <Button label="Clear search" onPress={() => setSearchQuery("")} /> : undefined}
      rootBefore={(
        <QueryBar
          width={width}
          search={{
            value: searchQuery,
            onChange: setSearchQuery,
            placeholder: "ticker or name",
            focused,
            ...searchProps,
            debounceMs: 80,
          }}
        />
      )}
      onRootKeyDown={handleRootKeyDown}
    />
  );
}

export const futuresModule: PluginModule = {
  series: FUTURES_SERIES,
  panes: [
    {
      id: FUTURES_PANE_ID,
      name: "Futures",
      icon: "F",
      component: FuturesPane,
      defaultPosition: "right",
      defaultMode: "floating",
      defaultFloatingSize: { width: 76, height: 34 },
      tableExport: true,
      shotFitsRows: true,
      // Resolved per open so the dialog shows the full default set until the
      // user saves a narrower selection.
      settings: (context) => ({
        title: "Futures Settings",
        values: {
          columnIds: resolveFuturesColumnIds(context.settings.columnIds as string[] | undefined),
        },
        fields: [{
          key: "columnIds",
          label: "Columns",
          type: "ordered-multi-select",
          options: FUTURES_COLUMN_DEFS.map((column) => ({
            value: column.id,
            label: column.label,
            description: column.description,
          })),
        }],
      }),
    },
  ],

  paneTemplates: [
    {
      id: "futures-pane",
      paneId: FUTURES_PANE_ID,
      label: "Futures Board",
      description:
        "Each root's front futures contract (until its stated roll date) across equity index, equity sectors, rates, energy, metals, agriculture, livestock, and FX with last price, unit, session change, search, and collapsible sectors.",
      keywords: [
        "futures",
        "commodities",
        "crude",
        "oil",
        "gold",
        "silver",
        "copper",
        "corn",
        "wheat",
        "cattle",
        "hogs",
        "lumber",
        "aluminum",
        "ttf",
        "energy",
        "natural gas",
        "gas",
        "lng",
        "brent",
        "wti",
        "heating oil",
        "gasoline",
        "treasuries",
        "contracts",
        "cme",
      ],
      shortcut: {
        prefix: "FUT",
        aliases: ["GLCO"],
        argKind: "text", argOnlySelects: true,
        argPlaceholder: "code or name",
        argOptional: true,
      },
      // A board code or symbol searches for that contract alone (NG=F: a bare NG also matches Orange Juice); other text searches as typed.
      createInstance: (_context, options) => {
        const input = options?.arg?.trim();
        if (!input) return {};
        const query = futuresBoardContract(input)?.symbol ?? input;
        return { title: `FUT ${input.toUpperCase()}`, params: { query } };
      },
    },
  ],
};
