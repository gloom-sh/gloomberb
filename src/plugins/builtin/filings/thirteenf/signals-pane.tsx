import { tf } from "../../../../i18n";
import { tableColumnWidth } from "../../../../components/ui/table-layout";
import { useLocalizedColumns } from "../../shared/column-fit";
import { ownershipCell, ownershipDay, ownershipText, ownershipWarning } from "../ownership-display";
import { MISSING_VALUE, signedFixed } from "../../../../utils/format";
import { useCallback, useEffect, useMemo, useRef, type ReactNode } from "react";
import { DataTableStackView, DataTableView, EmptyState, QueryBar, usePagedRows, usePaneNoticeFooter, useTableLoadMore, type DataTableColumn, type PageRequest, type DataTableKeyEvent, type DataTableRootKeyContext, type PaneHint, StatGrid, type StatItem } from "../../../../components";
import { useShortcut } from "../../../../react/input";
import { colors } from "../../../../theme/colors";
import type { PaneProps } from "../../../../types/plugin";
import { Box, type ScrollBoxRenderable } from "../../../../ui";
import { isPlainKey } from "../../../../utils/keyboard";
import { useAssetData, usePluginPaneState, usePluginTickerActions } from "../../../runtime";
import { useMineTickers } from "../../shared/mine-tickers";
import { usePaneStatusFooter } from "../../../../components/layout/pane/status-footer";
import { usePaneRefreshKey } from "../../../../components/data-table/table-pane";
import { useAsyncResource } from "../../../../react/async-resource";
import { actionLabel, formatMoneyCompact, formatShares, formatWeightMaybe } from "./format";
import { fundPositionType } from "./report-notes";
import { FundDetailView } from "./pane";
import { netFundChange, appendTickerHoldings, holdersTicker, loadCrowding, loadTickerHoldings, quarterFallbackFooter, quarterFallbackText, type Crowding, type CrowdingRow, type TickerHolderRow } from "./signals";
import { useRemoteUiNode } from "../../../../remote/semantic-tree";
import { SEC_FILINGS } from "../../shared/report-freshness";
import { usePaneTickerIdentity } from "../../../../state/hooks/pane-ticker";
import { registeredName } from "../../../../tickers/company-name";

export function ThirteenFTickerPane({ focused, width, height }: Pick<PaneProps, "focused" | "width" | "height">) {
  const { ticker } = usePaneTickerIdentity();
  const symbol = ticker?.metadata.ticker ?? "";
  if (!symbol) return <EmptyState title={ownershipText("Select a ticker.")} />;
  return <ThirteenFTickerHoldingsView symbol={symbol} focused={focused} width={width} height={height} />;
}

/**
 * A ticker's 13F holders with their position in that ticker: value, shares, weight in the fund's book
 * and the quarter's action.
 */
export function ThirteenFTickerHoldingsView({ symbol, focused, width, height, queryBar, hints, onRootKeyDown, onUnavailable, onDetailChange }: Pick<PaneProps, "focused" | "width" | "height"> & {
  symbol: string;
  /** The pane's query bar, given the report period for its meta. */
  queryBar?: (period: string | undefined) => ReactNode;
  hints?: PaneHint[];
  onRootKeyDown?: (event: DataTableKeyEvent, context: DataTableRootKeyContext) => boolean;
  /** The first page failed, e.g. a ticker without a mapped CUSIP. */
  onUnavailable?: () => void;
  onDetailChange?: (open: boolean) => void;
}) {
  const [selectedId, setSelectedId] = usePluginPaneState<string | null>("13f-ticker:selected", null);
  const [fund, setFund] = usePluginPaneState<{ cik: string; name: string } | null>("13f-ticker:fund", null);
  const unavailableRef = useRef(onUnavailable); unavailableRef.current = onUnavailable;
  useEffect(() => {
    onDetailChange?.(!!fund);
    return () => onDetailChange?.(false);
  }, [fund, onDetailChange]);
  const scrollRef = useRef<ScrollBoxRenderable | null>(null);
  // A ticker whose company moved (SQ) is read under its new symbol (XYZ) before any holders request, and says so.
  const marketData = useAssetData();
  const read = useMemo(() => holdersTicker(symbol, marketData), [symbol, marketData]);
  const loadPage = useCallback(async ({ offset, signal }: PageRequest) => {
    const { ticker, note } = await read;
    const page = await loadTickerHoldings(ticker, offset, signal);
    return note ? { ...page, warnings: [note, ...page.warnings] } : page;
  }, [read]);
  const paged = usePagedRows(symbol ? loadPage : null);
  // Later pages merge into the first the same way the headless command merges them.
  const data = useMemo(() => (paged.pages.length > 0 ? paged.pages.reduce(appendTickerHoldings) : null), [paged.pages]);
  const loading = paged.loading || paged.loadingMore;
  // A failed first page means the ticker has no positions view; a caller
  // with a fallback takes over instead of showing the failure.
  const error = (paged.moreError ?? (onUnavailable ? null : paged.error))?.message ?? null;
  useEffect(() => { if (paged.error) unavailableRef.current?.(); }, [paged.error]);
  useEffect(() => { setFund(null); setSelectedId(null); }, [symbol]);
  const more = useTableLoadMore(scrollRef, paged.hasMore && !fund, paged.loadMore);
  usePaneRefreshKey(paged.reload, { focused, enabled: !fund });
  usePaneStatusFooter({ registrationId: "13f-ticker", enabled: !fund, loading, error, hints, info: quarterFallbackFooter(data) });
  usePaneNoticeFooter({ registrationId: "13f-ticker-notice", enabled: !fund, focused, notices: data?.warnings.map(ownershipWarning) ?? [] });
  // A report of the view (DES Ownership, whose footer a capture leaves out) says the quarter shown and why, and dates
  // the holders as fn 13F does: the filings' quarter, from SEC EDGAR, not a feed.
  const fallback = quarterFallbackText(data);
  useRemoteUiNode(!fund && fallback ? { role: "report-notice", label: "13F quarter",
    getMetadata: () => ({ text: fallback, key: "fallbackFromPeriod", value: data?.fallbackFromPeriod }) } : null);
  useRemoteUiNode(!fund && data?.period ? { role: "report-freshness", label: "13F holders",
    getMetadata: () => ({ source: SEC_FILINGS.source, status: SEC_FILINGS.status, basis: "13F filings", asOf: data.period }) } : null);
  const baseColumns: DataTableColumn[] = [
    // A narrow pane lets a figure column go before the fund's name is cut short, as the holders table does.
    { id: "fund", label: "FUND", width: 20, align: "left", flexGrow: 1, fitFloor: 24 },
    // Figures take what they need ($110.52B, 387.21M, 12.34%), so the room goes to the name.
    { id: "value", label: "VALUE", width: 9, align: "right" },
    { id: "shares", label: "SHARES", width: 9, align: "right" },
    { id: "weight", label: "13F %", width: 7, align: "right" },
    { id: "action", label: "ACTION", width: 8, align: "left" },
  ];
  const columns = useLocalizedColumns(baseColumns, "ownership");
  const [sort, setSort] = usePluginPaneState<{ id: string; desc: boolean }>("13f-ticker:sort", { id: "value", desc: true });
  const rows = useMemo(() => [...(data?.rows ?? [])].sort((a, b) => compareCells(a, b, sort.id, sort.desc)), [data?.rows, sort]);
  // The period is the as-of: the query bar's meta where there is one, else a cell.
  const net = data ? netFundChange(data) : null;
  const statItems: StatItem[] = data ? [
    ...(queryBar ? [] : [{ id: "period", label: ownershipText("Period"), value: ownershipDay(data.period).text }]),
    {
      id: "net",
      label: ownershipText("Net funds"),
      value: net == null ? MISSING_VALUE : `${net > 0 ? "+" : ""}${net}`,
      detail: data.newCount == null && data.exitCount == null
        ? ownershipText("Entry and exit counts unavailable")
        : tf("{entries} new, {exits} exited", { entries: data.newCount ?? MISSING_VALUE, exits: data.exitCount ?? MISSING_VALUE }),
      tone: net == null || net === 0 ? undefined : net > 0 ? "marketUp" : "marketDown",
    },
  ] : [];
  const header = queryBar || data ? <>{queryBar?.(data?.period ? ownershipDay(data.period).text : undefined)}<StatGrid items={statItems} width={width} /></> : undefined;
  return <DataTableStackView<TickerHolderRow, DataTableColumn>
    focused={focused} detailOpen={!!fund} onBack={() => setFund(null)} detailTitle={fund?.name}
    detailContent={fund ? <FundDetailView focused={focused} seed={fund} width={width} /> : <Box />}
    rootWidth={width} rootHeight={height} scrollRef={scrollRef} onBodyScrollActivity={more}
    onRootKeyDown={onRootKeyDown}
    rootBefore={header}
    columns={columns} items={rows} getItemKey={row => row.id}
    selection={{ kind: "id", selectedId, getId: row => row.id, onChange: setSelectedId }}
    onActivate={row => setFund({ cik: row.cik, name: registeredName(row.fund) })}
    sortColumnId={sort.id} sortDirection={sort.desc ? "desc" : "asc"}
    onHeaderClick={id => setSort(current => ({ id, desc: current.id === id ? !current.desc : id !== "fund" }))}
    renderCell={(row, column, _index, state) => {
      const color = state.selected ? colors.selectedText : colors.text;
      switch (column.id) {
        case "fund": return { ...fundPositionCell(row.fund, row.type), color };
        case "action": return { ...ownershipCell(actionLabel(row.action)), color };
        case "value": return { text: formatMoneyCompact(row.value), color };
        case "shares": return { text: formatShares(row.shares), color };
        case "weight": return { text: formatWeightMaybe(row.weight), color };
        default: return { text: String(row[column.id as keyof TickerHolderRow] ?? MISSING_VALUE), color };
      }
    }}
    emptyStateTitle={loading ? ownershipText("Loading 13F holders...") : error ? ownershipText("13F holders unavailable.") : ownershipText("No reported holders.")}
  />;
}
/**
 * A fund's row of a ticker's holders: nearly every position is shares, so a
 * TYPE column would read SH down every page. A put, a call or principal says
 * its type after the fund, kept whole when the name is cut.
 */
function fundPositionCell(fund: string, type: string): { text: string; keepEnd?: string } {
  const marked = fundPositionType(type);
  fund = registeredName(fund);
  return marked ? { text: `${fund} ${marked}`, keepEnd: ` ${marked}` } : { text: fund };
}

function compareCells(a: object, b: object, id: string, desc: boolean) {
  const left = (a as Record<string, unknown>)[id], right = (b as Record<string, unknown>)[id];
  if (left == null) return right == null ? 0 : 1;
  if (right == null) return -1;
  const compared = typeof left === "number" && typeof right === "number" ? left - right : String(left).localeCompare(String(right));
  return desc ? -compared : compared;
}

const CROWDING_RANKS = ["newCount", "exitCount", "weightChange", "decreases"] as const;
type CrowdingRank = typeof CROWDING_RANKS[number];
function crowdingRank(value: string): CrowdingRank {
  return (CROWDING_RANKS as readonly string[]).includes(value) ? value as CrowdingRank : "newCount";
}

const loadCrowdingResource = () => loadCrowding();

export function ThirteenFCrowdingPane({ focused, width, height }: Pick<PaneProps, "focused" | "width" | "height">) {
  const { data, loading, error, reload } = useAsyncResource<Crowding>(loadCrowdingResource);
  const [selectedId, setSelectedId] = usePluginPaneState<string | null>("13f-crowding:selected", null);
  const mine = useMineTickers();
  const [mineOnly, setMineOnly] = usePluginPaneState<boolean>("13f-crowding:mine", false);
  const [storedRanking, setRanking] = usePluginPaneState<string>("13f-crowding:ranking", "newCount");
  // Header clicks used to store any column id; only the four views rank.
  const ranking = crowdingRank(storedRanking);
  const { pinTicker } = usePluginTickerActions();
  usePaneRefreshKey(() => reload(), { focused });
  useShortcut(event => { if (!focused) return; if (isPlainKey(event, "m")) { event.preventDefault?.(); setMineOnly(value => !value); } if (isPlainKey(event, "c")) { event.preventDefault?.(); setRanking(value => CROWDING_RANKS[(CROWDING_RANKS.indexOf(crowdingRank(value)) + 1) % CROWDING_RANKS.length]!); } });
  // Mine and the ranking sit in the query bar; m and c stay as their keys.
  usePaneStatusFooter({ registrationId: "13f-crowding", loading, error, info: quarterFallbackFooter(data) });
  usePaneNoticeFooter({ registrationId: "13f-crowding-notice", focused, notices: [
    ...(data && data.loadedFunds < data.sourceFunds ? [tf("The ranking covers {loaded} of {total} funds.", { loaded: data.loadedFunds, total: data.sourceFunds })] : []),
    ...(data?.warnings.map(ownershipWarning) ?? []),
  ] });
  // Only the ranked columns sort, and each maps to its view; DELTA PP flips
  // between increases and decreases.
  const rankByHeader = useCallback((columnId: string) => {
    if (columnId === "newCount" || columnId === "exitCount") setRanking(columnId);
    else if (columnId === "weightChange") setRanking(value => crowdingRank(value) === "weightChange" ? "decreases" : "weightChange");
  }, [setRanking]);
  const rows = useMemo(() => [...(data?.rows ?? [])].filter(row => !mineOnly || mine.has(row.ticker)).sort((a, b) => compareCells(a, b, ranking === "decreases" ? "weightChange" : ranking, ranking !== "decreases")), [data?.rows, ranking, mineOnly, mine]);
  const baseColumns: DataTableColumn[] = [
    { id: "mine", label: "MINE", width: 5, align: "left" }, { id: "ticker", label: "TICKER", width: 10, align: "left" }, { id: "issuer", label: "ISSUER", width: Math.max(18, width - 82), align: "left" }, { id: "type", label: "TYPE", width: 5, align: "left" },
    { id: "holderCount", label: "FUNDS", width: 6, align: "right" }, { id: "newCount", label: "NEW", width: 5, align: "right" }, { id: "exitCount", label: "EXIT", width: 5, align: "right" },
    { id: "weightChange", label: "DELTA PP", width: 11, align: "right" }, { id: "comparedFunds", label: "COMP", width: 5, align: "right" }, { id: "totalValue", label: "VALUE", width: 12, align: "right" },
  ];
  // Reserve room for the translated heading and sort arrow before fitting the table.
  const columns = useLocalizedColumns(baseColumns, "ownership").map((column) => column.displayLabel
    ? { ...column, width: tableColumnWidth({ ...column, label: column.displayLabel }) }
    : column);
  return <Box flexDirection="column" width={width} height={height}>
    <QueryBar width={width} filters={[{ id: "mine", kind: "toggle", label: ownershipText("Mine"), value: mineOnly, onChange: setMineOnly }]}
      view={{ value: ranking, options: [
        { label: ownershipText("New"), value: "newCount" },
        { label: ownershipText("Exits"), value: "exitCount" },
        { label: ownershipText("Increases"), value: "weightChange" },
        { label: ownershipText("Decreases"), value: "decreases" },
      ], onChange: setRanking }}
      meta={data?.period} />
    <DataTableView<CrowdingRow, DataTableColumn> focused={focused} columns={columns} items={rows} getItemKey={row => row.id}
      selection={{ kind: "id", selectedId, getId: row => row.id, onChange: setSelectedId }}
      onActivate={row => { if (row.ticker && row.ticker !== row.cusip) pinTicker(row.ticker, { floating: true }); }}
      onHeaderClick={rankByHeader} isColumnSortable={column => column.id === "newCount" || column.id === "exitCount" || column.id === "weightChange"} sortColumnId={ranking === "decreases" ? "weightChange" : ranking} sortDirection={ranking === "decreases" ? "asc" : "desc"}
      renderCell={(row, column, _index, state) => {
        const color = state.selected ? colors.selectedText : colors.text;
        if (column.id === "mine") return { ...ownershipCell(mine.has(row.ticker) ? "yes" : ""), color };
        if (column.id === "totalValue") return { text: formatMoneyCompact(row.totalValue), color };
        if (column.id === "weightChange") return { text: row.weightChange == null ? MISSING_VALUE : signedFixed(row.weightChange * 100, 2), color };
        return { text: String(row[column.id as keyof CrowdingRow] ?? MISSING_VALUE), color };
      }}
      emptyStateTitle={loading ? ownershipText("Loading 13F crowding...") : error ? ownershipText("13F crowding unavailable.") : ownershipText("No comparable positions.")}
    />
  </Box>;
}
