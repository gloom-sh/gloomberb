import { tf } from "../../../../i18n";
import { useLocalizedColumns } from "../../shared/column-fit";
import { ownershipCell, ownershipDay, ownershipHint, ownershipText } from "../ownership-display";
import { MISSING_VALUE } from "../../../../utils/format";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DataTableStackView, DataTableView, KeyValueRow, QueryBar, usePagedRows, usePaneNoticeFooter, useQueryBarSearch, useTableLoadMore, type DataTableColumn, type PageRequest } from "../../../../components";
import { useShortcut } from "../../../../react/input";
import { colors } from "../../../../theme/colors";
import { Box, type ScrollBoxRenderable } from "../../../../ui";
import { isDetailBackNavigationKey } from "../../../../utils/back-navigation";
import { countEscapeTowardClose } from "../../../../utils/double-escape-close";
import { isPlainKey } from "../../../../utils/keyboard";
import { nextHeaderSort, type SortDirection } from "../../../../utils/sort-values";
import { usePluginPaneState, usePluginTickerActions } from "../../../runtime";
import { useMineTickers } from "../../shared/mine-tickers";
import { usePaneStatusFooter } from "../../../../components/layout/pane/status-footer";
import { handleRefreshKey } from "../../../../components/data-table/table-pane";
import { savedCopyFooterInfo } from "../../../../components/layout/pane/footer";
import { useAsyncResource } from "../../../../react/async-resource";
import { cachedFunds, cachedMembers, loadFunds, loadMembers } from "../../markets/members/client";
import { coveredFund } from "../../markets/members/model";
import { isSignInChange, normalizeCik, searchThirteenFFunds } from "./api";
import { beginScopedRead, useHoldingsScopeKey, useScopedShown } from "./session-scope";
import { loadFundDetail } from "./data";
import { formatWeightMaybe } from "./format";
import { isCikQuery } from "./model";
import { buildFundOverlap, buildManagerEtfOverlap, overlapPeriod, type FundOverlapRow, type ManagerEtfOverlap, type ManagerEtfRow } from "./overlap";
import { cappedReadPrompt } from "./report-notes";
import type { FundDetailData, ThirteenFFund } from "./types";
import { errorMessage } from "../../../../utils/errors";
import { registeredName } from "../../../../tickers/company-name";

/** An ETF whose holdings file MEMB serves, as the second holdings of an overlap: the symbol it was asked as, and its file. */
interface OverlapEtf {
  symbol: string;
  ticker: string;
  name: string;
}

/** A choice in the second-holdings list: a 13F manager, or an ETF MEMB covers. */
type OverlapChoice = ThirteenFFund & { etf?: OverlapEtf };

/** A word that reads as a ticker (SPY, BRK.B), which may name an ETF MEMB covers. */
const TICKER_WORD = /^\$?[A-Za-z]{1,5}(?:[.-][A-Za-z])?$/;

/** An ETF's weight in a manager's name: "not held", or "no ticker" for a 13F line with none to match. */
const etfWeightText = (row: ManagerEtfRow) => row.etfWeight == null ? "no ticker" : row.etfWeight === 0 ? "not held" : formatWeightMaybe(row.etfWeight);

/** The quarter compared, and the fund's newer latest quarter when it has one. */
function periodDetail(data: FundDetailData | null, period: string | null): string | undefined {
  const latest = data?.latestForm?.periodOfReport;
  if (!latest) return latest;
  const date = ownershipDay(latest).text;
  return period && latest !== period ? tf("{period} · latest {latest}", { period: ownershipDay(period).text, latest: date }) : date;
}

export function FundOverlapView({ data, focused, width }: { data: FundDetailData; focused: boolean; width: number }) {
  const [query, setQuery] = usePluginPaneState<string>("overlap:query", "");
  const [target, setTarget] = usePluginPaneState<ThirteenFFund | null>("overlap:target", null);
  const [etf, setEtf] = usePluginPaneState<OverlapEtf | null>("overlap:etf", null);
  const [selectedId, setSelectedId] = usePluginPaneState<string | null>("overlap:selected", null);
  const [selectedPositionId, setSelectedPositionId] = usePluginPaneState<string | null>("overlap:position", null);
  // The second fund is the sign-in's it was read in, as the first is: after a sign-in change it is not shown while it
  // is read again, nor when that read fails.
  const scopeKey = useHoldingsScopeKey();
  const [peer, showPeer] = useScopedShown<FundDetailData>(scopeKey);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { active: searchFocused, focus: focusSearch, blur: blurSearch, searchProps } = useQueryBarSearch();
  const [fundSort, setFundSort] = useState<{ columnId: "name" | "cik"; direction: SortDirection }>({ columnId: "name", direction: "asc" });
  const scrollRef = useRef<ScrollBoxRenderable | null>(null);
  const [mineOnly, setMineOnly] = usePluginPaneState<boolean>("overlap:mine", false);
  const [sort, setSort] = usePluginPaneState<{ id: "weight" | "comparedWeight"; desc: boolean }>("overlap:sort", { id: "weight", desc: true });
  const mine = useMineTickers();
  const { pinTicker } = usePluginTickerActions();
  const [refresh, setRefresh] = useState(0);
  const lastRefresh = useRef(0);
  const searchPage = useCallback(async ({ offset, signal }: PageRequest) => {
    const result = await searchThirteenFFunds(query, 50, signal, { offset });
    const rows = result.filter(fund => fund.cik !== data.cik);
    return { rows, hasMore: result.length === 50, nextOffset: offset + result.length };
  }, [query, data.cik]);
  const open = !!target || !!etf;
  const paged = usePagedRows(open || !query || isCikQuery(query) ? null : searchPage, { getId: (fund) => fund.cik });
  const cikFunds = useMemo(() => isCikQuery(query) && !open ? [{ cik: normalizeCik(query), name: query }] : [], [query, open]);
  // A ticker MEMB has the holdings file of is offered first, as `fn 13F --compare SPY` reads it.
  const etfSymbol = !open && TICKER_WORD.test(query) ? query.replace(/^\$/, "").toUpperCase() : null;
  const loadEtfList = useCallback((force: boolean) => loadFunds(force), []);
  const etfList = useAsyncResource(etfSymbol ? loadEtfList : null, { initialData: cachedFunds });
  const coveredEtf = etfSymbol && etfList.data ? coveredFund(etfList.data.payload.funds, etfSymbol) : undefined;
  const etfChoice = useMemo<OverlapChoice[]>(() => coveredEtf && etfSymbol
    ? [{ cik: `etf:${coveredEtf.ticker}`, name: `${etfSymbol} · ${tf("{symbol} holdings", { symbol: coveredEtf.name })}`, etf: { symbol: etfSymbol, ticker: coveredEtf.ticker, name: coveredEtf.name } }]
    : [], [coveredEtf, etfSymbol]);
  const funds: OverlapChoice[] = open ? [] : cikFunds.length ? cikFunds : paged.rows;
  const etfTicker = etf?.ticker ?? null;
  const loadEtfFile = useCallback((force: boolean) => loadMembers(etfTicker!, force), [etfTicker]);
  const etfFile = useAsyncResource(etfTicker ? loadEtfFile : null, { initialData: useCallback(() => etfTicker ? cachedMembers(etfTicker) : null, [etfTicker]) });
  const etfPayload = etf ? etfFile.data?.payload ?? null : null;
  const etfOverlap = useMemo(() => etfPayload ? buildManagerEtfOverlap(data, etfPayload.members) : null, [data, etfPayload]);
  // Signing in or out reads the other fund again, as the open one is.
  useEffect(() => {
    const controller = new AbortController();
    const read = beginScopedRead();
    setError(null); showPeer(read.key, () => null);
    if (!target) { setLoading(false); return; }
    setLoading(true);
    const forceRefresh = refresh !== lastRefresh.current;
    lastRefresh.current = refresh;
    void loadFundDetail(target.cik, target.name, controller.signal, { forceRefresh, filingGap: false, session: read.session })
      .then(result => { if (!controller.signal.aborted) showPeer(read.key, () => result); })
      // A sign-in change is no failure: the fund is read again under the new one's key.
      .catch(cause => { if (!controller.signal.aborted && !isSignInChange(cause)) setError(errorMessage(cause)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => { controller.abort(); };
  }, [target, refresh, scopeKey, showPeer]);
  const loadingMore = paged.loadingMore;
  const onScroll = useTableLoadMore(scrollRef, paged.hasMore && !loadingMore && !loading && !open, paged.loadMore);
  const refreshData = useCallback(() => {
    setRefresh(value => value + 1);
    paged.reload();
    if (etf) etfFile.reload();
  }, [paged.reload, etf, etfFile.reload]);
  const closeDetail = useCallback(() => { setTarget(null); setEtf(null); }, [setTarget, setEtf]);
  useShortcut(event => {
    if (!focused || !open || event.targetEditable || !isDetailBackNavigationKey(event)) return;
    // Ahead of the shell's own Esc handler when restored with it, so it counts the Esc itself.
    countEscapeTowardClose(event);
    event.preventDefault?.(); event.stopPropagation?.(); closeDetail();
  }, { phase: "before" });
  useShortcut(event => {
    if (!focused || event.targetEditable) return;
    handleRefreshKey(event, refreshData, { stopPropagation: true });
    if (isPlainKey(event, "m") && open) { event.preventDefault?.(); setMineOnly(value => !value); }
  });
  const period = peer ? overlapPeriod(data, peer) : null;
  const mismatch = peer && !period;
  const listError = etf ? etfFile.error : error ?? paged.error?.message ?? paged.moreError?.message ?? null;
  // Either side answered from a copy a failed refresh left says when it was saved.
  const etfSavedAt = etf ? etfFile.data?.savedAt : null;
  const reading = loading || paged.loading || (!!etf && etfFile.loading);
  const savedInfo = useMemo(() => savedCopyFooterInfo([data.savedAt, peer?.savedAt, etfSavedAt], reading), [data.savedAt, peer?.savedAt, etfSavedAt, reading]);
  usePaneStatusFooter({
    registrationId: "13f-overlap",
    loading: reading || loadingMore,
    error: listError,
    info: savedInfo,
    hints: open
      ? [{ id: "mine", key: "m", ...ownershipHint(mineOnly ? "All Tickers" : "Mine Only", mineOnly ? "all tickers" : "mine"),
        onPress: () => setMineOnly(value => !value) }]
      : [{ id: "search", key: "/", ...ownershipHint("Search", "search"), onPress: focusSearch }],
  });
  usePaneNoticeFooter({ registrationId: "13f-overlap-notice", focused, prompt: cappedReadPrompt(peer), notices: [
    ...(peer?.warnings ?? []),
    ...(mismatch ? [ownershipText("No reporting quarter is loaded for both funds; overlap is unavailable.")] : []),
    ...(etf && etfPayload?.stale ? [tf("The {ticker} holdings file is stale.", { ticker: etf.ticker })] : []),
    ...(etf && etfPayload && !etfOverlap ? [ownershipText("No share positions or ETF weights to compare.")] : []),
  ] });
  const rows = useMemo(() => (peer ? buildFundOverlap(data, peer) : []).filter(row => !mineOnly || mine.has(row.ticker)).sort((a, b) => ((a[sort.id] ?? -1) - (b[sort.id] ?? -1)) * (sort.desc ? -1 : 1)), [peer, data, mineOnly, mine, sort]);
  const positionColumns = useLocalizedColumns<DataTableColumn>([
    { id: "mine", label: "MINE", width: 5, align: "left" },
    { id: "ticker", label: "TICKER", width: 10, align: "left" },
    { id: "type", label: "TYPE", width: 6, align: "left" },
    { id: "issuer", label: "ISSUER", width: Math.max(18, width - 58), align: "left" },
    { id: "weight", label: "FIRST %", width: 12, align: "right" },
    { id: "comparedWeight", label: "SECOND %", width: 12, align: "right" },
  ], "ownership");
  const fundColumns = useLocalizedColumns<DataTableColumn>([
    { id: "name", label: "FUND", width: Math.max(20, width - 17), align: "left" },
    { id: "cik", label: "CIK", width: 12, align: "left" },
  ], "ownership");
  const fundDetail = <Box flexDirection="column" flexGrow={1}>
    <KeyValueRow label={ownershipText("First")} value={data.name} detail={periodDetail(data, period)} />
    <KeyValueRow label={ownershipText("Second")} value={peer?.name ?? target?.name ?? ""} detail={periodDetail(peer, period)} />
    <QueryBar width={width} filters={[{ id: "mine", kind: "toggle", label: ownershipText("Mine"), value: mineOnly, onChange: setMineOnly }]} />
    <DataTableView<FundOverlapRow, DataTableColumn> focused={focused} columns={positionColumns} items={rows} getItemKey={row => row.id}
      selection={{ kind: "id", selectedId: selectedPositionId, getId: row => row.id, onChange: setSelectedPositionId }}
      onActivate={row => { if (row.ticker) pinTicker(row.ticker, { floating: true }); }}
      sortColumnId={sort.id} sortDirection={sort.desc ? "desc" : "asc"}
      onHeaderClick={id => { if (id === "weight" || id === "comparedWeight") setSort(current => ({ id, desc: current.id === id ? !current.desc : true })); }}
      renderCell={(row, column, _index, state) => {
        const color = state.selected ? colors.selectedText : colors.text;
        if (column.id === "mine") return { ...ownershipCell(mine.has(row.ticker) ? "yes" : ""), color };
        if (column.id === "weight" || column.id === "comparedWeight") return { text: formatWeightMaybe(row[column.id]), color };
        return { text: String(row[column.id as keyof FundOverlapRow]), color };
      }}
      emptyStateTitle={loading ? ownershipText("Loading fund positions...") : mismatch ? ownershipText("Matching reporting quarters unavailable.") : ownershipText("No shared positions.")}
    />
  </Box>;
  const choices: OverlapChoice[] = [...etfChoice, ...[...funds].sort((a, b) => a[fundSort.columnId].localeCompare(b[fundSort.columnId]) * (fundSort.direction === "desc" ? -1 : 1))];
  return <DataTableStackView<OverlapChoice, DataTableColumn>
    focused={focused && !searchFocused} detailOpen={open} onBack={closeDetail} detailTitle={etf ? `${etf.symbol} · ${etf.name}` : target?.name}
    detailContent={etf
      ? <EtfOverlapDetail data={data} etf={etf} file={etfPayload} overlap={etfOverlap} loading={etfFile.loading} focused={focused} width={width} mineOnly={mineOnly} onMineOnly={setMineOnly} />
      : fundDetail}
    scrollRef={scrollRef} onBodyScrollActivity={onScroll} resetScrollKey={query}
    sortColumnId={fundSort.columnId} sortDirection={fundSort.direction} onHeaderClick={id => setFundSort(current => nextHeaderSort(current, id === "cik" ? "cik" : "name"))}
    rootWidth={width} columns={fundColumns}
    items={choices} getItemKey={row => row.cik} selection={{ kind: "id", selectedId, getId: row => row.cik, onChange: setSelectedId }}
    onActivate={choice => { blurSearch(); if (choice.etf) { setTarget(null); setEtf(choice.etf); } else { setEtf(null); setTarget({ cik: choice.cik, name: choice.name }); } }}
    rootBefore={<QueryBar width={width} search={{ value: query, onChange: setQuery, placeholder: ownershipText("Second fund name, CIK or ETF ticker"), focused, ...searchProps, debounceMs: 250 }} />}
    renderCell={(row, column, _index, state) => ({ text: column.id === "name" ? registeredName(row.name) : row.etf ? "ETF" : row.cik, color: state.selected ? colors.selectedText : row.etf && column.id === "cik" ? colors.textDim : colors.text })}
    emptyStateTitle={loading || paged.loading ? ownershipText("Searching funds...") : query ? ownershipText("No matching funds.") : ownershipText("Search for a second fund or ETF.")}
  />;
}

/** A manager's latest 13F against an ETF's holdings file, as `fn 13F <fund> --compare SPY` reports it. */
function EtfOverlapDetail({ data, etf, file, overlap, loading, focused, width, mineOnly, onMineOnly }: {
  data: FundDetailData;
  etf: OverlapEtf;
  file: { asOf: string } | null;
  overlap: ManagerEtfOverlap | null;
  loading: boolean;
  focused: boolean;
  width: number;
  mineOnly: boolean;
  onMineOnly: (value: boolean) => void;
}) {
  const mine = useMineTickers();
  const { pinTicker } = usePluginTickerActions();
  const [selectedId, setSelectedId] = usePluginPaneState<string | null>("overlap:etf-position", null);
  const [sort, setSort] = usePluginPaneState<{ id: "weight" | "etfWeight" | "shared"; desc: boolean }>("overlap:etf-sort", { id: "weight", desc: true });
  const rows = useMemo(() => (overlap?.rows ?? [])
    .filter(row => !mineOnly || mine.has(row.ticker))
    .sort((a, b) => ((a[sort.id] ?? -1) - (b[sort.id] ?? -1)) * (sort.desc ? -1 : 1)), [overlap, mineOnly, mine, sort]);
  const columns = useLocalizedColumns<DataTableColumn>([
    { id: "mine", label: "MINE", width: 5, align: "left" },
    { id: "ticker", label: "TICKER", width: 10, align: "left" },
    { id: "issuer", label: "ISSUER", width: Math.max(18, width - 55), align: "left" },
    { id: "weight", label: "13F %", width: 10, align: "right" },
    { id: "etfWeight", label: `${etf.symbol} %`, width: 10, align: "right" },
    { id: "shared", label: "SHARED %", width: 10, align: "right" },
  ], "ownership");
  const period = data.latestForm?.periodOfReport;
  return <Box flexDirection="column" flexGrow={1}>
    <KeyValueRow label="13F" value={data.name} detail={period} />
    <KeyValueRow label={tf("{symbol} holdings", { symbol: etf.symbol })} value={file ? file.asOf.slice(0, 10) : MISSING_VALUE} detail={etf.ticker !== etf.symbol ? tf("{ticker} file", { ticker: etf.ticker }) : undefined} />
    {overlap ? <KeyValueRow label={ownershipText("Overlap")} value={formatWeightMaybe(overlap.overlap)} detail={tf("active share {share}", { share: formatWeightMaybe(overlap.activeShare) })} /> : null}
    <QueryBar width={width} filters={[{ id: "mine", kind: "toggle", label: ownershipText("Mine"), value: mineOnly, onChange: onMineOnly }]} />
    <DataTableView<ManagerEtfRow, DataTableColumn> focused={focused} columns={columns} items={rows} getItemKey={row => row.id}
      selection={{ kind: "id", selectedId, getId: row => row.id, onChange: setSelectedId }}
      onActivate={row => { if (row.ticker) pinTicker(row.ticker, { floating: true }); }}
      sortColumnId={sort.id} sortDirection={sort.desc ? "desc" : "asc"}
      onHeaderClick={id => { if (id === "weight" || id === "etfWeight" || id === "shared") setSort(current => ({ id, desc: current.id === id ? !current.desc : true })); }}
      renderCell={(row, column, _index, state) => {
        const unmatched = column.id === "etfWeight" && !row.etfWeight;
        if (column.id === "mine") return { ...ownershipCell(mine.has(row.ticker) ? "yes" : ""), color: state.selected ? colors.selectedText : colors.text };
        const text = column.id === "weight" ? formatWeightMaybe(row.weight)
            : column.id === "etfWeight" ? etfWeightText(row)
              : column.id === "shared" ? formatWeightMaybe(row.shared)
                : String(row[column.id as "ticker" | "issuer"] || "");
        return { ...(unmatched ? ownershipCell(text) : { text }), color: state.selected ? colors.selectedText : unmatched ? colors.textDim : colors.text };
      }}
      emptyStateTitle={loading ? tf("Loading {symbol} holdings...", { symbol: etf.symbol }) : ownershipText("No share positions to compare.")}
    />
  </Box>;
}
