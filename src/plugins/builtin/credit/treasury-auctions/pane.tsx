import { usePaneFooter, type DataTableCell, type QueryBarSelectFilter } from "../../../../components";
import { useCallback, useEffect, useMemo, useState } from "react";
import { loadingErrorFooterInfo } from "../../../../components/data-table/table-pane";
import { savedCopyFooterInfo } from "../../../../components/layout/pane/footer";
import { staleFooterSegment } from "../../../../components/layout/pane/status-footer";
import { dropColumnsToFit } from "../../../../components/ui/table-layout";
import { usePaneInstance } from "../../../../state/app/context";
import { colors } from "../../../../theme/colors";
import type { PaneProps } from "../../../../types/plugin";
import { Box, ScrollBox, Text, TextAttributes } from "../../../../ui";
import { MISSING_VALUE, formatCompact } from "../../../../utils/format";
import { formatShortDate } from "../../../../utils/datetime-format";
import { cycleSortPreference, nextHeaderSort } from "../../../../utils/sort-values";
import { useAsyncResource } from "../../../../react/async-resource";
import { useUtcDay } from "../../../../react/auto-refresh";
import { useAppLanguage } from "../../../../i18n/react";
import { reportFooterInfo } from "../../shared/source-footer";
import { treasuryAuctionsHeadless } from "./headless";
import { useCommandValue } from "../../shared/command-tab";
import {
  fixedIncomeCell, fixedIncomeDayWidth, fixedIncomeHint, fixedIncomeTemplate, fixedIncomeText, localizeFixedIncomeColumns, useFixedIncomeOptions,
} from "../fixed-income/display";
import { KeyValueRow } from "../fixed-income/key-value-row";
import { FIXED_INCOME_PANE_ID } from "../fixed-income/model";
import { AuctionMarketView, useAuctionMarketShell } from "./market-shell";
import {
  afterLoadWindow, afterWindowStart, AUCTION_VIEWS, loadAuctionCurves, projectAuctionAfter, widerAfterWindow, type AuctionAfter, type AuctionView,
} from "./after";
import { loadTreasuryAuctions } from "./cache";
import type { AuctionHistoryWindow } from "./client";
import {
  AUCTION_AFTER_SORT_COLUMN_IDS,
  AUCTION_SEARCH_FIELDS,
  AUCTION_SORT_COLUMN_IDS,
  AUCTION_SORT_NAMES,
  AUCTION_FILTERS,
  DEFAULT_AUCTION_SORT,
  auctionDatesShowYear,
  auctionHistoryWindow,
  auctionSize,
  buildAuctionColumns,
  compactTerm,
  dealerPct,
  directPct,
  firstAuctionSortDirection,
  formatAuctionRate,
  indirectPct,
  isAfterColumn,
  isBill,
  isPendingAuction,
  parseAuctionSort,
  rateLabel,
  rateValue,
  middleRateLabel,
  publishesMedian,
  stopOutLabel,
  stopOutVsAvgBp,
  visibleAuctions,
  type AuctionColumn,
  type AuctionColumnId,
  type AuctionFilter,
  type AuctionSortPreference,
} from "./model";
import {
  TREASURY_AUCTIONS_PANE_ID,
  type TreasuryAuction,
} from "./types";
import { AUCTION_MARKETS, isAuctionMarket, type AuctionMarket } from "./hk";
import { HkTendersView } from "./hk-view";
import { auctionViewHints } from "./keys";
import { t } from "../../../../i18n";

function formatRate(value: number | null): string {
  return value == null ? MISSING_VALUE : `${value.toFixed(3)}%`;
}

/**
 * A metric a completed auction does not have is blank: Treasury's data has
 * bid-to-cover regularly from late 1999 and the bidder split only from
 * 2008-04-07. "—" stays for an announced auction whose results are not out yet.
 */
function formatRatio(value: number | null, auction?: TreasuryAuction): string {
  if (value == null) return auction && !isPendingAuction(auction) ? "" : MISSING_VALUE;
  return value.toFixed(2);
}

function formatPct(value: number | null, auction?: TreasuryAuction): string {
  if (value == null) return auction && !isPendingAuction(auction) ? "" : MISSING_VALUE;
  return `${value.toFixed(1)}%`;
}

/** The stop-out against the median reads in basis points, like an FRN margin. */
function formatBp(value: number | null): string {
  return value == null ? MISSING_VALUE : `${value.toFixed(1)}bp`;
}

/** A yield's move after the auction, in whole bp under a header that says bp; blank until the session is in. */
function formatMove(value: number | null): string {
  return value == null ? "" : `${value > 0 ? "+" : ""}${value.toFixed(0)}`;
}

/** The pane's views: the results, the market after them, and what is announced and not sold yet. */
type PaneAuctionView = AuctionView | "upcoming";
const VIEW_OPTIONS: ReadonlyArray<{ value: PaneAuctionView; label: string }> = [
  ...AUCTION_VIEWS.map((value) => ({ value, label: value === "after" ? "After" : "Results" })),
  { value: "upcoming", label: "Upcoming" },
];
/** An announced auction has its terms and no result: the next one is first. */
const UPCOMING_COLUMNS: readonly AuctionColumnId[] = ["date", "type", "term", "size", "cusip"];
const UPCOMING_SORT: AuctionSortPreference = { columnId: "date", direction: "asc" };

function formatMoney(value: number | null): string {
  return value == null ? MISSING_VALUE : `$${formatCompact(value)}`;
}

function secTypeColor(secType: string, selected: boolean): string {
  if (selected) return colors.selectedText;
  switch (secType.toLowerCase()) {
    case "bill":
    case "cmb":
      return colors.textDim;
    case "note":
    case "frn":
      return colors.text;
    case "bond":
    case "tips":
      return colors.textBright;
    default:
      return colors.text;
  }
}

/** An announced auction's Rate in the table, the word other panes use for a figure not out yet (KPI's Later actual). */
const RESULTS_PENDING = "Pending";

const PERCENTILE_KEYS = {
  stopOutPctl: "stopOutPercentile", btcPctl: "btcPercentile", indirectPctl: "indirectPercentile", dealerPctl: "dealerPercentile",
} as const;

// Stable table adapter so memoized rows survive pane re-renders.
const auctionKey = (auction: TreasuryAuction) => auction.id;

function renderAuctionCell(
  auction: TreasuryAuction,
  column: AuctionColumn,
  rowState: { selected: boolean },
  showYear: boolean,
  after: AuctionAfter | undefined,
): DataTableCell {
  const selected = rowState.selected ? colors.selectedText : undefined;
  const dimmed = selected ?? colors.textDim;

  switch (column.id) {
    case "date":
      // Announced auctions have no results yet: Rate reads Pending, the other
      // metric cells "—", and the date is bright.
      return {
        text: formatShortDate(auction.auctionDate, { day: "2-digit", year: showYear ? "numeric" : false, utc: true, fallback: MISSING_VALUE }),
        color: rowState.selected ? colors.selectedText : isPendingAuction(auction) ? colors.textBright : colors.textDim,
      };
    case "type":
      return {
        text: auction.secType,
        color: secTypeColor(auction.secType, rowState.selected),
        attributes: TextAttributes.BOLD,
      };
    case "term":
      return { text: column.compact ? compactTerm(auction.securityTerm) : auction.securityTerm, color: selected ?? colors.text };
    case "rate":
      // An announced auction says its results are pending, as its detail does; other metric cells stay "—".
      return isPendingAuction(auction)
        ? { ...fixedIncomeCell(RESULTS_PENDING), color: dimmed }
        : { text: formatAuctionRate(auction, rateValue(auction), MISSING_VALUE), color: selected ?? colors.textBright };
    case "stopOut":
      return { text: formatBp(stopOutVsAvgBp(auction)), color: selected ?? colors.text };
    case "btc":
      return { text: formatRatio(auction.bidToCoverRatio, auction), color: selected ?? colors.text };
    case "indirect":
      return { text: formatPct(indirectPct(auction), auction), color: selected ?? colors.text };
    case "direct":
      return { text: formatPct(directPct(auction), auction), color: selected ?? colors.text };
    case "dealer":
      return { text: formatPct(dealerPct(auction), auction), color: selected ?? colors.text };
    case "size":
      return { text: formatMoney(auctionSize(auction)), color: dimmed };
    case "cusip":
      return { text: auction.cusip ?? "", color: dimmed };
    case "stopOutPctl":
    case "btcPctl":
    case "indirectPctl":
    case "dealerPctl": {
      const key = PERCENTILE_KEYS[column.id];
      const value = after?.[key] ?? null;
      return { text: value == null ? "" : String(value), value, color: selected ?? colors.text };
    }
    case "after1d":
    case "after5d":
    case "after20d": {
      const value = after?.[column.id] ?? null;
      return { text: formatMove(value), value, color: selected ?? colors.text };
    }
  }
}


function TreasuryAuctionDetail({ auction, width, after }: { auction: TreasuryAuction; width: number; after?: AuctionAfter }) {
  const share = (value: number | null, total: number | null): string => (
    value == null || !total ? formatMoney(value) : `${formatMoney(value)} (${((value / total) * 100).toFixed(1)}%)`
  );

  return (
    <ScrollBox flexGrow={1} scrollY>
      <Box flexDirection="column" paddingX={1} width={width}>
        <Box flexDirection="row" height={1} gap={2}>
          <Text fg={colors.textDim}>{formatShortDate(auction.auctionDate, { utc: true, fallback: MISSING_VALUE })}</Text>
          {isPendingAuction(auction) && <Text fg={colors.textDim}>{fixedIncomeText("results pending")}</Text>}
          {auction.cusip && <Text fg={colors.textDim}>{auction.cusip}</Text>}
        </Box>
        <Box height={1} />
        <KeyValueRow labelWidth={22} width={Math.max(1, width - 2)} emphasis={false} label={rateLabel(auction)} value={formatAuctionRate(auction, rateValue(auction), MISSING_VALUE)} />
        {isBill(auction) && auction.highDiscountRate != null && (
          <KeyValueRow labelWidth={22} width={Math.max(1, width - 2)} emphasis={false} label="High discount rate" value={formatRate(auction.highDiscountRate)} />
        )}
        {isBill(auction) && auction.avgMedDiscountRate != null && (
          <KeyValueRow labelWidth={22} width={Math.max(1, width - 2)} emphasis={false} label={middleRateLabel(auction, "discount rate")} value={formatRate(auction.avgMedDiscountRate)} />
        )}
        {auction.avgMedYield != null && (
          <KeyValueRow labelWidth={22} width={Math.max(1, width - 2)} emphasis={false} label={middleRateLabel(auction, "yield")} value={formatRate(auction.avgMedYield)} />
        )}
        {stopOutVsAvgBp(auction) != null && (
          <KeyValueRow labelWidth={22} width={Math.max(1, width - 2)} emphasis={false} label={stopOutLabel(auction)} value={formatBp(stopOutVsAvgBp(auction))} />
        )}
        <KeyValueRow labelWidth={22} width={Math.max(1, width - 2)} emphasis={false} label="Bid-to-cover" value={formatRatio(auction.bidToCoverRatio)} />
        <Box height={1} />
        <KeyValueRow labelWidth={22} width={Math.max(1, width - 2)} emphasis={false} label="High price" value={auction.highPrice?.toFixed(4) ?? MISSING_VALUE} />
        <KeyValueRow labelWidth={22} width={Math.max(1, width - 2)} emphasis={false} label={publishesMedian(auction) ? "Median price" : "Average price"} value={auction.avgMedPrice?.toFixed(4) ?? MISSING_VALUE} />
        <KeyValueRow labelWidth={22} width={Math.max(1, width - 2)} emphasis={false} label="Low price" value={auction.lowPrice?.toFixed(4) ?? MISSING_VALUE} />
        <Box height={1} />
        <KeyValueRow labelWidth={22} width={Math.max(1, width - 2)} emphasis={false} label="Offering" value={formatMoney(auction.offeringAmount)} />
        <KeyValueRow labelWidth={22} width={Math.max(1, width - 2)} emphasis={false} label="Total accepted" value={formatMoney(auction.totalAccepted)} />
        <KeyValueRow labelWidth={22} width={Math.max(1, width - 2)} emphasis={false} label="Competitive" value={share(auction.competitiveAccepted, auction.totalAccepted)} />
        <KeyValueRow labelWidth={22} width={Math.max(1, width - 2)} emphasis={false} label="Indirect" value={share(auction.indirectAccepted, auction.competitiveAccepted)} />
        <KeyValueRow labelWidth={22} width={Math.max(1, width - 2)} emphasis={false} label="Direct" value={share(auction.directAccepted, auction.competitiveAccepted)} />
        <KeyValueRow labelWidth={22} width={Math.max(1, width - 2)} emphasis={false} label="Primary dealer" value={share(auction.primaryDealerAccepted, auction.competitiveAccepted)} />
        {after && <>
          <Box height={1} />
          {stopOutVsAvgBp(auction) != null && (
            <KeyValueRow labelWidth={22} width={Math.max(1, width - 2)} emphasis={false} label={fixedIncomeTemplate("{label} pctl", { label: fixedIncomeText(stopOutLabel(auction)) })}
              value={after.stopOutPercentile == null ? MISSING_VALUE : String(after.stopOutPercentile)} />
          )}
          <KeyValueRow labelWidth={22} width={Math.max(1, width - 2)} emphasis={false} label="B/C percentile" value={after.btcPercentile == null ? MISSING_VALUE : String(after.btcPercentile)} />
          <KeyValueRow labelWidth={22} width={Math.max(1, width - 2)} emphasis={false} label="Indirect percentile" value={after.indirectPercentile == null ? MISSING_VALUE : String(after.indirectPercentile)} />
          <KeyValueRow labelWidth={22} width={Math.max(1, width - 2)} emphasis={false} label="Dealer percentile" value={after.dealerPercentile == null ? MISSING_VALUE : String(after.dealerPercentile)} />
          {after.cmt && ([[1, after.after1d], [5, after.after5d], [20, after.after20d]] as const).map(([sessions, value]) => (
            <KeyValueRow key={sessions} labelWidth={22} width={Math.max(1, width - 2)} emphasis={false}
              label={fixedIncomeTemplate("{tenor} yield +{sessions}d", { tenor: after.cmt!, sessions })} value={value == null ? MISSING_VALUE : `${formatMove(value)}bp`} />
          ))}
        </>}
      </Box>
    </ScrollBox>
  );
}

const NO_AUCTIONS: TreasuryAuction[] = [];

/**
 * A sort as kept in pane state and typed after --sort: the column's name, `-`
 * first for the other way round (`-indirect-pctl`, lowest first), and `:asc`
 * or `:desc` once the pane flips it.
 */
function readSort(value: string | null): AuctionSortPreference | null {
  if (!value) return null;
  const [name, direction] = value.split(":");
  const sort = parseAuctionSort(name ?? "");
  if (!sort) return null;
  return direction === "asc" || direction === "desc" ? { columnId: sort.columnId, direction } : sort;
}

function writeSort(sort: AuctionSortPreference): string | null {
  const name = AUCTION_SORT_NAMES.find((entry) => entry.column === sort.columnId)?.value;
  return name ? `${name}:${sort.direction}` : null;
}

/** A command's value for this pane's auctions tab, from `AUCT 7Y --view after` and the like. */
const auctionParam = (key: string) => (params: Readonly<Record<string, string>>) => params.view === "auctions" ? params[key] ?? null : null;

/**
 * AUCT: US Treasury auctions, or Hong Kong's government paper tenders, by the
 * Market choice in the query bar (`AUCT --market hk`, `AUCT HK 10Y`). The
 * group, search, sort and window carry across.
 */
export function TreasuryAuctionsPane({ focused, width, height }: PaneProps) {
  const historyDays = auctionHistoryWindow(usePaneInstance()?.settings);
  const [marketChoice, setMarket] = useCommandValue<string>(FIXED_INCOME_PANE_ID, "market", auctionParam("auctionMarket"), "us");
  const market: AuctionMarket = isAuctionMarket(marketChoice) ? marketChoice : "us";
  const [sortValue, setSortValue] = useCommandValue<string | null>(FIXED_INCOME_PANE_ID, "sortColumn", auctionParam("auctionSort"), null);
  const [filter, setFilter] = useCommandValue<AuctionFilter>(FIXED_INCOME_PANE_ID, "activeTab",
    (params) => AUCTION_FILTERS.find((entry) => entry.value === auctionParam("auctionFilter")(params))?.value ?? null, "all");
  // `AUCT 10Y` opens on that search, as `fn AUCT 10Y` reads it; a later `AUCT 5Y` replaces it.
  const [searchQuery, setSearchQuery] = useCommandValue(
    FIXED_INCOME_PANE_ID,
    "search",
    (params) => params.view === "auctions" ? params.search ?? "" : null,
    "",
  );
  const markets = useFixedIncomeOptions(AUCTION_MARKETS);
  const marketFilter = useMemo<QueryBarSelectFilter<string>>(() => ({
    id: "market", label: "Market", value: market, options: markets, onChange: setMarket, inline: true,
  }), [market, markets, setMarket]);
  const shared = { focused, width, height, historyDays, filter, setFilter, searchQuery, setSearchQuery, sortValue, setSortValue, marketFilter };
  return market === "hk" ? <HkTendersView {...shared} /> : <UsAuctionsView {...shared} />;
}

function UsAuctionsView({
  focused, width, height, historyDays, filter, setFilter, searchQuery, setSearchQuery, sortValue, setSortValue, marketFilter,
}: Parameters<typeof HkTendersView>[0]) {
  const [viewChoice, setView] = useCommandValue<string>(FIXED_INCOME_PANE_ID, "view", auctionParam("auctionView"), "results");
  const views = useFixedIncomeOptions(VIEW_OPTIONS);
  const upcoming = viewChoice === "upcoming";
  const [upcomingSort, setUpcomingSort] = useState(UPCOMING_SORT);
  const resultSort = useMemo(() => readSort(sortValue) ?? DEFAULT_AUCTION_SORT, [sortValue]);
  const sortPreference = upcoming ? upcomingSort : resultSort;
  const setSortPreference = useCallback((next: (current: AuctionSortPreference) => AuctionSortPreference) => {
    if (upcoming) setUpcomingSort(next);
    else setSortValue(writeSort(next(readSort(sortValue) ?? DEFAULT_AUCTION_SORT)));
  }, [setSortValue, sortValue, upcoming]);
  // A sort by an after column shows the after view, as `fn AUCT --sort btc-pctl` does.
  const view: AuctionView = !upcoming && (viewChoice === "after" || isAfterColumn(resultSort.columnId)) ? "after" : "results";
  const shownView: PaneAuctionView = upcoming ? "upcoming" : view;
  // The after view reads more than it lists, until each listed tenor has its 24 before the oldest row
  // (widerAfterWindow); the widening holds for one list, and a new search, group or window starts over.
  const listKey = `${historyDays}|${filter}|${searchQuery}`;
  const [widened, setWidened] = useState<{ key: string; window: AuctionHistoryWindow } | null>(null);
  const loadWindow = view === "after"
    ? widened?.key === listKey ? widened.window : afterLoadWindow(historyDays)
    : historyDays;
  const loadAuctions = useCallback(
    (force: boolean) => loadTreasuryAuctions(force, undefined, loadWindow).then((result) => ({ ...result, window: loadWindow })),
    [loadWindow],
  );
  const resource = useAsyncResource(loadAuctions, {
    keepPreviousData: true,
    savedCopy: { key: ["treasury-auctions", "us", view, historyDays] },
  });
  const auctions = resource.data?.auctions ?? NO_AUCTIONS;
  const stale = resource.data?.stale ?? false;
  const fetchedAt = resource.data?.fetchedAt ?? null;
  // A refresh that failed shows the auctions an earlier read saved, and says when that copy is from.
  const savedAt = resource.data?.savedAt ?? null;
  // A cache that could not be refreshed arrives as a result, not a failure.
  const error = resource.error ?? (resource.loading || savedAt != null ? null : resource.data?.refreshError ?? null);
  // Once auctions have loaded, a refresh runs without a loading state.
  const loading = resource.loading && !resource.data;

  const listed = useMemo(
    () => visibleAuctions(auctions, { filter, query: searchQuery, sort: DEFAULT_AUCTION_SORT,
      ...(view === "after" ? { from: afterWindowStart(historyDays) } : {}) }),
    [auctions, filter, historyDays, searchQuery, view],
  );
  const loadedWindow = resource.data?.window ?? null;
  useEffect(() => {
    if (view !== "after" || loadedWindow !== loadWindow) return;
    const wider = widerAfterWindow(listed, auctions, loadWindow);
    if (wider) setWidened({ key: listKey, window: wider });
  }, [auctions, listKey, listed, loadWindow, loadedWindow, view]);
  const curvesFrom = afterWindowStart(historyDays) ?? null;
  const loadCurves = useCallback(() => loadAuctionCurves(listed, curvesFrom), [curvesFrom, listed]);
  const curves = useAsyncResource(view === "after" ? loadCurves : null, { keepPreviousData: true });
  // Percentiles need only the board; the yield moves fill in when the curves arrive.
  const after = useMemo(() => view === "after" ? projectAuctionAfter(listed, auctions, curves.data?.curves ?? new Map()) : null,
    [auctions, curves.data, listed, view]);
  const yieldsError = view === "after" ? curves.error ?? curves.data?.errors[0] ?? null : null;
  // Announced auctions have a view of their own, so the results open on the latest one; a search looks through both.
  const searching = searchQuery.trim() !== "";
  const rows = useMemo(
    () => visibleAuctions(listed.filter((auction) => upcoming ? isPendingAuction(auction) : searching || !isPendingAuction(auction)),
      { filter: "all", query: "", sort: sortPreference, ...(after ? { after } : {}) }),
    [after, listed, searching, sortPreference, upcoming],
  );

  const cycleSort = useCallback((step: 1 | -1) => {
    setSortPreference((current) => {
      const next = cycleSortPreference<AuctionColumnId>(upcoming ? UPCOMING_COLUMNS : view === "after" ? AUCTION_AFTER_SORT_COLUMN_IDS : AUCTION_SORT_COLUMN_IDS, current, step);
      return { columnId: next.columnId ?? DEFAULT_AUCTION_SORT.columnId, direction: next.direction };
    });
  }, [setSortPreference, upcoming, view]);
  const selectView = useCallback((next: PaneAuctionView) => {
    setView(next);
    if (next === "upcoming") return;
    // A sort the next view has no column for goes back to the newest first.
    const columns = next === "after" ? AUCTION_AFTER_SORT_COLUMN_IDS : AUCTION_SORT_COLUMN_IDS;
    if (!columns.includes(resultSort.columnId)) setSortValue(null);
  }, [resultSort.columnId, setSortValue, setView]);
  const toggleView = useCallback(() => selectView(shownView === "results" ? "after" : shownView === "after" ? "upcoming" : "results"), [selectView, shownView]);
  const toggleMarket = useCallback(() => marketFilter.onChange("hk"), [marketFilter]);

  const shell = useAuctionMarketShell({
    focused,
    width,
    height,
    selectedStateKey: "selectedId",
    detailStateKey: "detailOpen",
    stale,
    fetchedAt,
    loading,
    totalCount: auctions.length,
    rows,
    getId: auctionKey,
    filter,
    setFilter,
    searchQuery,
    setSearchQuery,
    searchPlaceholder: fixedIncomeText("type, 10Y, CUSIP, or date"),
    marketFilter,
    viewControl: { value: shownView, options: views, onChange: (value) => selectView(value as PaneAuctionView) },
    reload: () => resource.reload(),
    autoLoad: resource.load,
    cycleSort,
  });

  const showYear = useMemo(() => auctionDatesShowYear(rows.map((auction) => auction.auctionDate)), [rows]);
  // A table that scrolls down keeps a cell for its scrollbar.
  const language = useAppLanguage();
  const dayWidth = fixedIncomeDayWidth(language);
  const columns = useMemo(() => localizeFixedIncomeColumns(upcoming
    ? dropColumnsToFit(buildAuctionColumns({ showYear, rows, dayWidth }).filter((column) => UPCOMING_COLUMNS.includes(column.id)), width - 1, ["cusip"])
    : buildAuctionColumns({ showYear, view, rows, width: width - 1, dayWidth }), language), [dayWidth, language, rows, showYear, upcoming, view, width]);
  const renderAuctionRow = useCallback((
    auction: TreasuryAuction,
    column: AuctionColumn,
    _index: number,
    rowState: { selected: boolean },
  ) => renderAuctionCell(auction, column, rowState, showYear, after?.get(auction.id)), [after, language, showYear]);

  const utcDay = useUtcDay();
  usePaneFooter(TREASURY_AUCTIONS_PANE_ID, () => {
    const info = loadingErrorFooterInfo(loading, error);
    if (yieldsError) info.push({ id: "yields", notice: t("Treasury yields could not be loaded."), parts: [{ text: fixedIncomeText("Treasury yields unavailable"), tone: "warning" as const }] });
    if (savedAt != null) info.push(...savedCopyFooterInfo([savedAt], resource.loading));
    else if (stale) info.push(staleFooterSegment());
    // Its source and the newest auction listed when it is not today's, as `fn AUCT` ends.
    if (fetchedAt && savedAt == null && rows.length) {
      info.push(...reportFooterInfo(treasuryAuctionsHeadless, { rows: rows.map((auction) => ({ auctionDate: auction.auctionDate })) }));
    }
    return {
      info,
      hints: shell.detailOpen || auctions.length === 0
        ? []
        : [
          { id: "search", key: "/", label: fixedIncomeHint("Search", "search"), onPress: shell.focusSearch },
          { id: "filter", key: "f", label: fixedIncomeHint("Filter", "ilter"), onPress: shell.cycleFilter },
          ...auctionViewHints({ view: shownView, toggleView, market: "us", toggleMarket, nextSortKey: shell.nextSortKey, cycleSort }),
        ],
    };
  }, [
    auctions.length,
    shell.cycleFilter,
    shell.nextSortKey,
    cycleSort,
    toggleMarket,
    toggleView,
    shownView,
    shell.detailOpen,
    error,
    yieldsError,
    fetchedAt,
    shell.focusSearch,
    loading,
    resource.loading,
    rows,
    savedAt,
    stale,
    language,
    utcDay,
  ]);

  return (
    <AuctionMarketView
      width={width}
      height={height}
      focused={focused}
      loading={loading}
      error={error}
      totalCount={auctions.length}
      loadingLabel="Loading Treasury auctions..."
      unavailableTitle="Treasury auctions unavailable."
      shell={shell}
      columns={columns}
      rows={rows}
      getId={auctionKey}
      sortColumnId={sortPreference.columnId}
      sortDirection={sortPreference.direction}
      onHeaderClick={(columnId) => setSortPreference((current) => (
        nextHeaderSort(current, columnId as AuctionColumnId, { firstDirection: firstAuctionSortDirection })
      ))}
      renderCell={renderAuctionRow}
      detailTitle={shell.selected ? `${shell.selected.secType} ${shell.selected.securityTerm}` : undefined}
      detailContent={shell.selected ? <TreasuryAuctionDetail auction={shell.selected} width={width} after={after?.get(shell.selected.id)} /> : null}
      searchQuery={searchQuery}
      historyDays={historyDays}
      itemPlural={upcoming ? "announced auctions" : "auctions"}
      searchFields={AUCTION_SEARCH_FIELDS}
    />
  );
}
