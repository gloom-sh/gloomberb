import { logFailure } from "../../../../../utils/log-failure";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Box, TextAttributes, useUiCapabilities } from "../../../../../ui";
import {
  DataTableView,
  PaneStatusBody,
  QueryBar,
  StatGrid,
  loadingText,
  statGridRows,
  unavailableText,
  usePaneNoticeFooter,
  usePaneStatusFooter,
  usePaneTabs,
  useQueryBarSearch,
  type DataTableCell,
  type DataTableColumn,
  type PaneFooterSegment,
  type PaneHint,
  type StatItem,
} from "../../../../../components";
import { usePaneRefreshKey } from "../../../../../components/data-table/table-pane";
import { useReaderClockZone } from "../../../../../components/use-reader-clock-zone";
import { readerClockZone } from "../../../../../utils/utc-time";
import { FILL_REST } from "../../../../../components/ui/fill";
import { CHART_MIN_ROWS } from "../../../../../components/chart-table/layout";
import { CHART_RESOLUTIONS } from "../../../../../time-series/range";
import {
  getChartResolutionLabel,
  isIntradayResolution,
  type ChartResolutionSupport,
  type ManualChartResolution,
} from "../../../../../time-series/resolution";
import { historyCoverageNotice } from "../../../../../sources/history-coverage";
import { cleanFloat32Price, historyPriceDecimals } from "../../../../../cli/history-rows";
import { isContinuousFuture } from "../../../../../market-data/futures-roll-returns";
import { formatPriceObservation, quoteFormatOptions } from "../../../../../market-data/market/format";
import { usePaneTicker } from "../../../../../state/app/context";
import type { PaneProps, TickerResearchTabProps } from "../../../../../types/plugin";
import { colors, shownPriceColor } from "../../../../../theme/colors";
import { MISSING_VALUE, formatPercent } from "../../../../../utils/format";
import { publicTickerKey } from "../../../../../utils/exchanges";
import { priceHistoryIntegrityNotice } from "../../../../../utils/price-history-integrity";
import { compareSortValues, nextHeaderSort, type SortDirection } from "../../../../../utils/sort-values";
import { useAssetData, usePluginPaneState } from "../../../../runtime";
import { useBoundTicker, useTickerRequest } from "../../../shared/ticker-request";
import {
  availableReturnResolutions,
  buildReturnRows,
  closedMarketNote,
  lastSessionText,
  effectiveReturnResolution,
  isTodayReturnRow,
  returnRollNotice,
  returnTotalsBasis,
  returnClockZone,
  returnTimeHeader,
  returnTimeLabel,
  returnTimeText,
  defaultReturnInterval,
  RETURN_RANGES,
  type ReturnRange,
  type ReturnRow,
  summarizeReturns,
} from "./returns-model";
import { loadReturnSeries, type ReturnSeries } from "./returns-history";
import { buildReturnBars } from "./returns-chart-model";
import { ReturnsChart } from "./returns-chart";
import { formingHistoryBar, formingHistoryBarText, historyBarDate } from "./history-bars";
import { DAY_SO_FAR_TEXT } from "../../../../../time-series/session-bar";

type ReturnColumnId = "time" | "price" | "intervalChange" | "intervalPercent" | "cumulativeChange" | "cumulativePercent";
type ReturnColumn = DataTableColumn & { id: ReturnColumnId };
/** The window's rows as the table, or as a bar per interval. */
export type ReturnView = "table" | "chart";

const VIEW_TABS: { value: ReturnView; label: string }[] = [
  { value: "table", label: "Table" },
  { value: "chart", label: "Chart" },
];

const INTERVAL_OPTIONS = CHART_RESOLUTIONS.filter((value): value is ManualChartResolution => value !== "auto");
const SEARCH_MIN_ROWS = 8;
const NO_SUPPORT: readonly ChartResolutionSupport[] = [];

const COLUMNS: ReturnColumn[] = [
  { id: "time", label: "TIME", width: 17, align: "left" },
  { id: "price", label: "PRICE", width: 10, align: "right", flexGrow: 1 },
  { id: "intervalChange", label: "INT", width: 10, align: "right", flexGrow: 1 },
  { id: "intervalPercent", label: "INT %", width: 9, align: "right", flexGrow: 1 },
  { id: "cumulativeChange", label: "TOTAL", width: 10, align: "right", flexGrow: 1 },
  { id: "cumulativePercent", label: "TOTAL %", width: 9, align: "right", flexGrow: 1 },
];

/** The returns table's columns for `barSize` and `venue`; reader-clock intraday bars carry `clockLabel`. */
export function returnTableColumns(
  barSize: ManualChartResolution,
  venue: string | undefined,
  returnRows: readonly Pick<ReturnRow, "timestamp">[],
  currency?: string,
): ReturnColumn[] {
  const usesReaderClock = isIntradayResolution(barSize) && returnClockZone(venue) === readerClockZone();
  const timeHeader = returnTimeHeader(barSize, venue, returnRows.map((row) => row.timestamp));
  return COLUMNS.map((column) => column.id === "time"
    ? usesReaderClock ? { ...column, label: "TIME UTC", clockLabel: "TIME" } : { ...column, label: timeHeader }
    : currency && (column.id === "intervalChange" || column.id === "cumulativeChange") ? { ...column, label: `${column.label} ${currency}` } : column);
}

/**
 * The returns table's time cell. An intraday bar's value is a Date, so DOM snapshots and reports carry its `instant`
 * and print it on the reader's clock; a daily or longer bar is a date and keeps its ISO text, so a report prints the
 * date the pane draws. The CSV writes ISO UTC either way.
 */
export function returnTimeCell(
  row: Pick<ReturnRow, "key" | "timestamp" | "roll">,
  barSize: ManualChartResolution,
  venue: string | undefined,
  formingKey?: string,
): DataTableCell {
  const shown = returnTimeText(row.timestamp, barSize, venue);
  const label = isIntradayResolution(barSize) ? returnTimeLabel(shown) : historyBarDate(shown, barSize, row.key === formingKey);
  // A daily or longer bar is a date; a month's reads as the month, and one still running says so.
  return {
    text: row.roll ? `↻ ${label}` : label,
    value: isIntradayResolution(barSize) ? new Date(row.timestamp) : new Date(row.timestamp).toISOString(),
    color: colors.textDim,
  };
}

/** Every price and dollar change at one decimal count, so the columns line up. */
function returnPriceDecimals(rows: readonly ReturnRow[], assetCategory?: string): number {
  return historyPriceDecimals(rows.flatMap((row) => row.price === null ? [] : [{
    date: "",
    open: null,
    high: null,
    low: null,
    close: cleanFloat32Price(row.price),
    volume: null,
  }]), assetCategory);
}

function formatMaybePrice(value: number | null, decimals: number, width: number): string {
  if (value === null || !Number.isFinite(value)) return MISSING_VALUE;
  return formatPriceObservation(Number(value.toFixed(Math.min(20, decimals))), { minimumFractionDigits: decimals, maxWidth: width });
}

/** A change in price with its sign, as the percent beside it has. */
function formatMaybeChange(value: number | null, decimals: number, width: number): string {
  const text = formatMaybePrice(value, decimals, width - 1);
  return value !== null && Number(value.toFixed(Math.min(20, decimals))) > 0 ? `+${text}` : text;
}

function exportPrice(value: number | null, decimals: number): number | null {
  return value === null || !Number.isFinite(value) ? null : Number(value.toFixed(Math.min(20, decimals)));
}

function formatMaybePercent(value: number | null): string {
  return value === null ? MISSING_VALUE : formatPercent(value);
}

/** A move's tone as it is printed: one that rounds to 0.00% is neutral, never up or down. */
function moveTone(fraction: number): StatItem["tone"] {
  const shown = Number((fraction * 100).toFixed(2));
  return shown > 0 ? "marketUp" : shown < 0 ? "marketDown" : "neutral";
}

function sortValue(row: ReturnRow, id: ReturnColumnId): number | null {
  switch (id) {
    case "time":
      return row.timestamp;
    case "price":
      return row.price;
    case "intervalChange":
      return row.intervalChange;
    case "intervalPercent":
      return row.intervalPercent;
    case "cumulativeChange":
      return row.cumulativeChange;
    case "cumulativePercent":
      return row.cumulativePercent;
  }
}

export function ReturnsPane(props: PaneProps | TickerResearchTabProps) {
  const { focused, width, height } = props;
  const scope = "paneId" in props ? "" : "returns:";
  const dataProvider = useAssetData();
  const { symbol, exchange, ticker } = useBoundTicker();
  const continuous = !!symbol && isContinuousFuture(symbol);
  const [range, setRange] = usePluginPaneState<ReturnRange>(scope + "range", "5D");
  // Unchosen, the interval grows with the range (hourly to 1W, daily to 1Y); a choice stays saved.
  const [chosenResolution, setResolution] = usePluginPaneState<ManualChartResolution | null>(scope + "interval", null);
  const resolution = chosenResolution ?? defaultReturnInterval(range, null, continuous);
  const [view, setView] = usePluginPaneState<ReturnView>(scope + "view", "table");
  const chartView = view === "chart";
  const { nativePaneChrome } = useUiCapabilities();
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<{ columnId: ReturnColumnId; direction: SortDirection }>({ columnId: "time", direction: "desc" });
  const { active: searchActive, focus: focusSearch, blur: blurSearch, searchProps } = useQueryBarSearch();

  // What the source serves, and how far back each interval reaches. The loader
  // waits for it, so a range the chosen interval cannot cover is never requested.
  const supportRequest = useMemo(() => Promise.resolve(
    symbol && dataProvider?.getChartResolutionSupport
      ? dataProvider.getChartResolutionSupport(symbol, exchange)
      : NO_SUPPORT,
  ).catch(logFailure("ticker-detail.data-panes.returns-pane", "Read return interval support failed", NO_SUPPORT)), [dataProvider, exchange, symbol]);
  const [support, setSupport] = useState<readonly ChartResolutionSupport[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    setSupport(null);
    void supportRequest.then((value) => { if (!cancelled) setSupport(value); });
    return () => { cancelled = true; };
  }, [supportRequest]);
  const availableResolutions = useMemo(
    () => new Set(availableReturnResolutions(range, support ?? NO_SUPPORT)),
    [range, support],
  );
  // The chosen interval stays saved; a range it cannot cover shows the nearest
  // coarser one until the range allows it again.
  const shownResolution = support ? effectiveReturnResolution(range, resolution, support) : resolution;

  const loader = useCallback(async (nextSymbol: string, nextExchange: string, forceRefresh: boolean): Promise<ReturnSeries> => {
    if (!dataProvider) throw new Error("Market data unavailable");
    return loadReturnSeries(dataProvider, {
      symbol: nextSymbol,
      exchange: nextExchange,
      range,
      resolution,
      support: await supportRequest,
      now: Date.now(),
      forceRefresh,
    });
  }, [dataProvider, range, resolution, supportRequest]);
  const { data, loading, error, reload } = useTickerRequest(loader, symbol, exchange, ["returns", range, resolution]);
  usePaneRefreshKey(reload, { focused: focused && !searchActive });

  const barSize = data?.resolution ?? shownResolution;
  const venue = data?.venue || undefined;
  const returnListing = useMemo(() => continuous && symbol ? { symbol, venue, resolution: barSize } : undefined,
    [barSize, continuous, symbol, venue]);
  const returnRows = useMemo(
    () => data ? buildReturnRows(data.points, data.visibleFrom, data.visibleTo, returnListing) : [],
    [data, returnListing],
  );
  // The times are dated on the venue's own clock, which the column's header names; reader-clock bars use `clockLabel` so DST seasons stay accurate.
  const clockZone = useReaderClockZone();
  const { financials } = usePaneTicker();
  const currency = financials?.quote?.currency || financials?.quoteMetadata?.currency || ticker?.metadata.currency;
  const columns = useMemo(
    () => returnTableColumns(barSize, venue, returnRows, currency),
    [barSize, clockZone, currency, returnRows, venue],
  );
  const table = useMemo(() => {
    // The chart draws every bar of the window; only the table narrows by a search.
    const searchable = !chartView && returnRows.length >= SEARCH_MIN_ROWS;
    const needle = searchable ? query.trim().toLowerCase() : "";
    const rows = (needle
      ? returnRows.filter((row) => {
        const text = returnTimeText(row.timestamp, barSize, venue);
        const shown = isIntradayResolution(barSize) ? returnTimeLabel(text) : historyBarDate(text, barSize);
        return text.includes(needle) || shown.toLowerCase().includes(needle);
      })
      : returnRows.slice()
    ).sort((left, right) => compareSortValues(sortValue(left, sort.columnId), sortValue(right, sort.columnId), sort.direction));
    return { rows, searchable };
  }, [barSize, chartView, query, returnRows, sort, venue]);
  // The quote knows the instrument type even when the saved ticker does not,
  // so prices take the same decimals as Historical Prices.
  const assetCategory = quoteFormatOptions(
    financials?.quote,
    ticker?.metadata.assetCategory,
    financials?.quoteMetadata?.instrumentType,
  ).assetCategory;
  const priceDecimals = useMemo(() => returnPriceDecimals(returnRows, assetCategory), [assetCategory, returnRows]);

  useEffect(() => {
    if (table.searchable) return;
    if (query) setQuery("");
    if (searchActive) blurSearch();
  }, [blurSearch, query, searchActive, table.searchable]);

  const hints = useMemo<PaneHint[]>(() => (
    table.searchable ? [{ id: "search", key: "/", label: "search", onPress: focusSearch }] : []
  ), [focusSearch, table.searchable]);
  // A weekly or monthly interval's newest bar is its week or month so far when that has not ended.
  const newestDate = returnRows[0] ? new Date(returnRows[0].timestamp).toISOString().slice(0, 10) : undefined;
  const forming = useMemo(
    () => data ? formingHistoryBar(data.resolution, newestDate, data.venue || undefined, Date.now()) : null,
    [data, newestDate],
  );
  // Today's daily bar is the session still trading, marked as Historical Prices marks it.
  const dayToDate = !!data && isTodayReturnRow(returnRows[0], data.resolution, data.venue || undefined, Date.now());
  const formingKey = forming || dayToDate ? returnRows[0]?.key : undefined;
  const bars = useMemo(() => buildReturnBars(returnRows, barSize, venue, formingKey), [barSize, formingKey, returnRows, venue]);
  const rollNotice = useMemo(() => returnListing ? returnRollNotice(returnListing, returnRows) : null, [returnListing, returnRows]);
  // The close every total is measured from: `from Mon 21 Sep close`.
  const baseText = useMemo(() => {
    return data && returnRows.length && !rollNotice ? returnTotalsBasis(data.points, data.visibleFrom, data.resolution, data.venue || undefined, Date.now()) : null;
  }, [data, returnRows.length, rollNotice]);
  // A shut market's window ends at its last session, which the footer names; the header says the market is shut.
  const lastSession = data?.lastSession ? lastSessionText(data.lastSession, data.visibleTo) : null;
  const marketInfo = useMemo<PaneFooterSegment[]>(() => [
    ...baseText ? [{ id: "base", parts: [{ text: baseText, tone: "muted" as const }] }] : [],
    ...lastSession ? [{ id: "market", parts: [{ text: lastSession, tone: "muted" as const }] }] : [],
    ...forming && newestDate ? [{ id: "forming", parts: [{ text: formingHistoryBarText(forming, newestDate), tone: "muted" as const }] }] : [],
    ...dayToDate ? [{ id: "forming", parts: [{ text: DAY_SO_FAR_TEXT, tone: "muted" as const }] }] : [],
  ], [baseText, dayToDate, forming, lastSession, newestDate]);
  usePaneStatusFooter({ registrationId: "returns", loading, error, hints, info: marketInfo });

  const integrityNotice = priceHistoryIntegrityNotice(returnRows.filter((row) => row.inconsistent).length);
  const coverageNotice = data ? historyCoverageNotice(data.coverageStart, data.visibleFrom) : null;
  const selectView = useCallback((value: string) => setView(value as ReturnView), [setView]);
  const { strip: tabStrip, rows: tabRows } = usePaneTabs({
    tabs: VIEW_TABS,
    activeValue: view,
    onSelect: selectView,
    focused: focused && !searchActive,
    dense: true,
  });

  usePaneNoticeFooter({
    registrationId: "returns:notices",
    notices: [coverageNotice, integrityNotice, rollNotice].filter((notice): notice is string => !!notice),
    states: [coverageNotice, integrityNotice],
    focused,
    title: "Price history data",
  });

  // The window's total and its best and worst interval, over every bar it holds, whatever the search narrows the table to.
  const summary = useMemo<StatItem[]>(() => {
    const { total, best, worst } = summarizeReturns(returnRows);
    const moveItem = (id: string, label: string, row: ReturnRow | null): StatItem[] => {
      if (row?.intervalPercent == null) return [];
      const text = returnTimeText(row.timestamp, barSize, venue);
      const intraday = isIntradayResolution(barSize);
      const when = intraday ? returnTimeLabel(text) : historyBarDate(text, barSize, false);
      return [{
        id,
        label,
        value: formatPercent(row.intervalPercent),
        tone: moveTone(row.intervalPercent),
        detail: when,
        // A narrow pane keeps the day without its year, so the three figures stay on one row.
        ...intraday ? { detailVariants: [returnTimeLabel(text, true)] } : {},
      }];
    };
    return [
      ...total === null || rollNotice ? [] : [{ id: "total", label: "Total", value: formatPercent(total), tone: moveTone(total) }],
      ...moveItem("best", "Best", best),
      ...moveItem("worst", "Worst", worst),
    ];
  }, [barSize, returnRows, rollNotice, venue]);

  const chooseSort = useCallback((id: string) => {
    setSort((current) => nextHeaderSort(current, id as ReturnColumnId, { firstDirection: "desc" }));
  }, []);

  const renderCell = useCallback((row: ReturnRow, column: ReturnColumn): DataTableCell => {
    switch (column.id) {
      case "time":
        return returnTimeCell(row, barSize, venue, formingKey);
      case "price":
        return { text: formatMaybePrice(row.price, priceDecimals, column.width), value: exportPrice(row.price, priceDecimals), color: colors.textBright, attributes: TextAttributes.BOLD };
      case "intervalChange":
        return { text: formatMaybeChange(row.intervalChange, priceDecimals, column.width), value: exportPrice(row.intervalChange, priceDecimals), color: shownPriceColor(row.intervalChange ?? 0, priceDecimals) };
      case "intervalPercent":
        return { text: formatMaybePercent(row.intervalPercent), value: row.intervalPercent === null ? null : row.intervalPercent * 100, color: shownPriceColor((row.intervalPercent ?? 0) * 100, 2) };
      case "cumulativeChange":
        return { text: formatMaybeChange(row.cumulativeChange, priceDecimals, column.width), value: exportPrice(row.cumulativeChange, priceDecimals), color: shownPriceColor(row.cumulativeChange ?? 0, priceDecimals) };
      case "cumulativePercent":
        return { text: formatMaybePercent(row.cumulativePercent), value: row.cumulativePercent === null ? null : row.cumulativePercent * 100, color: shownPriceColor((row.cumulativePercent ?? 0) * 100, 2) };
    }
  }, [barSize, formingKey, priceDecimals, venue]);

  if (!symbol) return <PaneStatusBody empty emptyTitle="Select a ticker." />;
  const queryBar = (
    <QueryBar
      width={width}
      search={table.searchable ? {
        value: query,
        onChange: setQuery,
        placeholder: "date or time",
        focused,
        ...searchProps,
      } : undefined}
      filters={[{
        id: "range",
        label: "Range",
        value: range,
        options: RETURN_RANGES.map((value) => ({ value, label: value })),
        onChange: setRange,
      }, {
        id: "interval",
        label: "Interval",
        value: shownResolution,
        options: INTERVAL_OPTIONS.map((value) => ({
          value,
          label: getChartResolutionLabel(value),
          disabled: support !== null && !availableResolutions.has(value),
        })),
        onChange: setResolution,
      }]}
    />
  );
  const figures = <StatGrid items={summary} width={width} />;
  const emptyTitle = error
    ? unavailableText("Returns")
    : loading
      ? loadingText("returns")
      : query.trim()
        ? "No matching times"
        : "No bars in this window";

  if (chartView) {
    // Terminal rows: what the tab row, the query bar and the figures leave.
    // The figures give way before the chart drops under a readable height: the
    // view is the chart, and the table view keeps them.
    const restRows = height - tabRows - 1;
    const figureRows = statGridRows(summary, width);
    const showFigures = restRows - figureRows >= CHART_MIN_ROWS;
    const chartRows = Math.max(1, restRows - (showFigures ? figureRows : 0));
    return (
      <Box flexDirection="column" width={width} {...(nativePaneChrome ? FILL_REST : { height })}>
        {tabStrip}
        {queryBar}
        {showFigures ? figures : null}
        <Box flexDirection="column" width={width} {...(nativePaneChrome ? FILL_REST : { height: chartRows })}>
          <ReturnsChart
            bars={bars}
            resolution={barSize}
            venue={venue}
            width={width}
            height={chartRows}
            focused={focused}
            emptyMessage={emptyTitle}
            emptyDetail={error ?? undefined}
          />
        </Box>
      </Box>
    );
  }

  const tableView = (
    <DataTableView<ReturnRow, ReturnColumn>
      focused={focused && !searchActive}
      selection={{ kind: "none" }}
      rootWidth={width}
      rootHeight={height - tabRows}
      columns={columns}
      items={table.rows}
      sortColumnId={sort.columnId}
      sortDirection={sort.direction}
      onHeaderClick={chooseSort}
      getItemKey={(row) => row.key}
      renderCell={renderCell}
      selectedTextOverridesCellColor
      rootBefore={(
        <>
          {queryBar}
          {figures}
        </>
      )}
      getExportMetadata={() => [
        ["Ticker", symbol ? publicTickerKey(symbol, exchange) : ""],
        ["Range", data?.range ?? range],
        ["Interval", getChartResolutionLabel(data?.resolution ?? shownResolution)],
        ...(forming && newestDate ? [["Partial bar", `${newestDate}, ${formingHistoryBarText(forming, newestDate)}`]] : []),
        ...(dayToDate && newestDate ? [["Partial bar", `${newestDate}, ${DAY_SO_FAR_TEXT}`]] : []),
        ...(baseText ? [["Base", baseText]] : []),
        ["Window", data ? `after ${new Date(data.visibleFrom).toISOString()} through ${new Date(data.visibleTo).toISOString()}` : ""],
        ...(data?.lastSession ? [["Market", closedMarketNote(data.lastSession, data.visibleTo)]] : []),
        ["Time zone", `${isIntradayResolution(barSize) ? returnClockZone(venue) : "UTC"}, bar open`],
        ["Basis", "Price returns of bar closes; dividends are not included"],
        ...(coverageNotice ? [["Coverage", coverageNotice]] : []),
        ...(integrityNotice ? [["Warning", integrityNotice]] : []),
        ...(rollNotice ? [["Rolls", rollNotice]] : []),
        ...(error ? [["Error", error]] : []),
      ]}
      emptyStateTitle={emptyTitle}
      emptyStateHint={error ?? undefined}
    />
  );
  if (!tabStrip) return tableView;
  return (
    <Box flexDirection="column" width={width} height={height}>
      {tabStrip}
      {tableView}
    </Box>
  );
}
