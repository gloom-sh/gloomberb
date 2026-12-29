import { useCallback, useEffect, useMemo, useState } from "react";
import { useAppLanguage } from "../../../../i18n/react";
import { tf, t } from "../../../../i18n";
import { useReaderClockZone } from "../../../../components/use-reader-clock-zone";
import { cryptoCell, cryptoDay, cryptoOptions, cryptoText, venueCell } from "./display";
import { Box, TextAttributes, useUiCapabilities } from "../../../../ui";
import { withCompanyLogo } from "../../../../components/company-logo";
import {
  ChartTableHeader,
  DataTableView,
  delayedFooterSegment,
  PaneStatusBody,
  QueryBar,
  stackedSeries,
  usePaneFooter,
  usePaneNoticeFooter,
  usePaneTabs,
  type DataTableCell,
  type DataTableKeyEvent,
  type PaneFooterSegment,
  type StatItem,
} from "../../../../components";
import { formatCompactAxis } from "../../../../components/chart-table";
import { PriceSparkline } from "../../../../components/price-sparkline/view";
import { handleRefreshKey } from "../../../../components/data-table/table-pane";
import type { CryptoAssetKind, CryptoMarketAsset } from "../../../../api-client/crypto-markets";
import { isAccessDenied } from "../../../../api-client/errors";
import { useAsyncResource } from "../../../../react/async-resource";
import { useAgeClock, useAutoRefresh } from "../../../../react/auto-refresh";
import { useRemoteUiNode } from "../../../../remote/semantic-tree";
import { deriveHeadlessFreshness, paneFooterDelay } from "../../../../cli/pane-functions/freshness";
import { usePaneVisible } from "../../../../state/app/activity";
import { useLiveQuoteEntries } from "../../../../state/hooks/quote-streaming";
import { colors, priceColor } from "../../../../theme/colors";
import { useThemeColors } from "../../../../theme/theme-context";
import { TICKER_RESEARCH_PANE_ID } from "../../../../types/config";
import type { QuoteSubscriptionTarget } from "../../../../types/data-provider";
import type { Quote } from "../../../../types/financials";
import type { QueryEntry } from "../../../../market-data/result-types";
import type { PaneProps } from "../../../../types/plugin";
import { publicTickerKey } from "../../../../utils/exchanges";
import { MISSING_VALUE, formatCompact } from "../../../../utils/format";
import { SERIES_COLORS } from "../../../../theme/series-colors";
import { usePluginPaneState, usePluginTickerActions } from "../../../runtime";
import { useCommandTab } from "../../shared/command-tab";
import { useLiveStreamingSetting } from "../../../../state/hooks/live-streaming";
import { useResearchCloudSession } from "../../shared/research-cloud-session";
import { freshnessFooterSegment } from "../../shared/source-footer";
import { INITIAL_STREAM_RANGE, streamWindowRows } from "../../shared/use-quote-board";
import { cachedCryptoMarkets, cachedDefiTvl, cachedStablecoinSupply, loadCryptoMarkets, loadDefiTvl, loadStablecoinSupply } from "./client";
import { defiFailure } from "./defi";
import { changeFigure, DefiTvlView, signedAmount } from "./defi-view";
import {
  buildCryptoColumns,
  buildCryptoRows,
  CRYPTO_BOARD_FRESHNESS,
  CRYPTO_TABS,
  cryptoRowObservations,
  DEFAULT_CRYPTO_SORT,
  formatCryptoPercent,
  formatDayRangeTime,
  formatOffPeg,
  nextCryptoSort,
  offPegSeverity,
  readCryptoSort,
  sortCryptoRows,
  withCryptoSupply,
  type CryptoColumn,
  type CryptoRow,
  type CryptoSortPreference,
  type CryptoTab,
} from "./model";
import {
  STABLECOIN_SUPPLY_PUBLISHER, stackedSupply, SUPPLY_RANGES, supplyByCode, supplyFailure, supplyHistoryStart, type SupplyRangeId,
} from "./supply";

/**
 * The board is the price for every row without a live stream: coins the live
 * feed does not carry, and every coin on a delayed plan, whose streamed quotes
 * trail it by 15 minutes. It refreshes on this clock, not the app's data one.
 */
const CRYPTO_BOARD_REFRESH_MS = 15_000;
/** Once every streamed row is live, the board only carries the rest of the tab. */
const CRYPTO_BOARD_STREAMING_REFRESH_MS = 60_000;

const NO_QUOTES = new Map<string, QueryEntry<Quote>>();
const CRYPTO_TAB_VALUES = CRYPTO_TABS.map((tab) => tab.value);

/** Supply moves once a day; the server reads its source daily, so half-hourly is plenty. */
const SUPPLY_REFRESH_MS = 30 * 60_000;

/** The most of the stablecoin tab the supply chart takes, under the rows. */
const STABLECOIN_SUPPLY_CHART_SHARE = 1 / 3;

const cryptoTickerKey = (row: CryptoRow) => publicTickerKey(row.asset.symbol, "CCC");

function quoteTargets(
  assets: readonly CryptoMarketAsset[],
  selectedId: string | null,
): QuoteSubscriptionTarget[] {
  return assets.map((asset) => ({
    symbol: asset.symbol,
    exchange: "CCC",
    surface: "screener",
    visible: true,
    selected: asset.symbol === selectedId,
    weight: asset.symbol === selectedId ? 100 : 70,
  }));
}

/** `logos`: the desktop and the web lead each name with the coin's logo; the terminal draws none. */
function renderCryptoCell(row: CryptoRow, column: CryptoColumn, logos: boolean): DataTableCell {
  const signed = (value: number | null) => ({
    text: formatCryptoPercent(value),
    color: value == null ? colors.textDim : priceColor(value),
  });
  const widenedTone = (widened: boolean) => (widened ? { color: colors.warning, keepColorWhenSelected: true } : {});
  switch (column.id) {
    case "rank":
      return { text: String(row.rank), color: colors.textDim };
    case "code":
      return { text: row.code, color: colors.textBright, attributes: TextAttributes.BOLD };
    case "name":
      return withCompanyLogo({ text: row.name }, { symbol: row.code, assetCategory: "CRYPTO", name: row.name }, logos);
    case "price":
      return { text: row.priceText };
    case "changePercent":
      return signed(row.changePercent);
    case "return7d":
      return signed(row.return7d);
    case "return30d":
      return signed(row.return30d);
    case "return1y":
      return signed(row.return1y);
    case "trend":
      return {
        text: "",
        content: <PriceSparkline priceHistory={row.history} width={column.width} period="1M" />,
      };
    case "volume24h":
      return { text: row.volume24h == null ? MISSING_VALUE : formatCompact(row.volume24h, { fixedDecimals: true }), color: colors.textDim };
    case "marketCap":
      return { text: row.marketCap == null ? MISSING_VALUE : formatCompact(row.marketCap, { fixedDecimals: true }), color: colors.textDim };
    case "pegText": {
      const original = row.pegText || MISSING_VALUE;
      const text = row.peg?.accrues
        ? tf(row.peg.kind === "bond" ? "{currency} bond" : "{currency} yield", { currency: row.peg.currency })
        : original;
      return { ...cryptoCell(original, text), color: row.peg?.accrues || (row.peg && row.peg.currency !== "USD") ? colors.text : colors.textDim };
    }
    case "offPegBp": {
      const severity = offPegSeverity(row.offPegBp);
      return {
        text: formatOffPeg(row.offPegBp),
        value: row.offPegBp,
        color: severity === "broken" ? colors.negative : severity === "watch" ? colors.warning : colors.text,
        keepColorWhenSelected: severity !== "none",
      };
    }
    // An extreme the row's own exchange price set, outside the composite's range, is flagged in the warning color.
    case "low24h":
      return { text: row.low24hText, value: row.low24h, ...widenedTone(row.low24hWidened) };
    case "high24h":
      return { text: row.high24hText, value: row.high24h, ...widenedTone(row.high24hWidened) };
    case "priceVenueText":
      // A price held back is said on its own row, in the warning color; an exchange's own or the composite is dim.
      return { ...venueCell(row.priceVenueText), color: row.delayed ? colors.warning : colors.textDim };
    case "low24hVenueText":
      return { ...venueCell(row.low24hVenueText), color: row.low24hWidened ? colors.warning : colors.textDim };
    case "high24hVenueText":
      return { ...venueCell(row.high24hVenueText), color: row.high24hWidened ? colors.warning : colors.textDim };
    case "low24hAt":
      return extremeTime(row.low24hAt);
    case "high24hAt":
      return extremeTime(row.high24hAt);
    case "supply":
      return { text: row.supply == null ? MISSING_VALUE : formatCompact(row.supply, { fixedDecimals: true }) };
    case "supply7dPercent":
      return signed(row.supply7dPercent);
    case "supply30dPercent":
      return signed(row.supply30dPercent);
    case "supply7d":
      return signedAmount(row.supply7d);
    case "supply30d":
      return signedAmount(row.supply30d);
    case "supplyShare":
      return { text: row.supplyShare == null ? MISSING_VALUE : `${row.supplyShare.toFixed(2)}%`, color: colors.textDim };
  }
}

function extremeTime(time: number | null) {
  const original = formatDayRangeTime(time);
  const text = original.replace(/^[A-Za-z]{3}(?= )/, cryptoText);
  return { text, reportText: original, value: time == null ? null : new Date(time), color: colors.textDim };
}

const formatSupply = (value: number) => formatCompact(value, { fixedDecimals: true });

/** A supply change as a figure: the amount, its percent beside it, coloured by direction. */
export function CryptoBoardPane({ width, height, focused }: PaneProps) {
  const session = useResearchCloudSession();
  const loader = useCallback((force: boolean) => loadCryptoMarkets(force), [session.requestKey]);
  const resource = useAsyncResource(loader, { initialData: cachedCryptoMarkets, clearOnError: isAccessDenied });
  const data = resource.data?.payload;
  const { pinTicker } = usePluginTickerActions();
  const liveStreaming = useLiveStreamingSetting();
  // `CRYP stablecoin` and `CRYP tvl` open on that list, again each time either is typed.
  const [activeTab, setActiveTab] = useCommandTab<CryptoTab>("crypto-board", "activeTab", CRYPTO_TAB_VALUES, "coin");
  const [selectedId, setSelectedId] = usePluginPaneState<string | null>("selected", null);
  // Kept with the pane, so `shot CRYP --sort offpeg` opens on the order it asked for.
  const [savedSort, setSavedSort] = usePluginPaneState<unknown>("sort", DEFAULT_CRYPTO_SORT);
  const sort = useMemo(() => readCryptoSort(savedSort), [savedSort]);
  const setSort = useCallback((update: (current: CryptoSortPreference) => CryptoSortPreference) => (
    setSavedSort((current: unknown) => update(readCryptoSort(current)))
  ), [setSavedSort]);
  const [visibleRange, setVisibleRange] = useState(INITIAL_STREAM_RANGE);
  const paneVisible = usePaneVisible();
  const reloadBoard = resource.load;

  // Supply loads once the Stablecoins tab is first shown, and stays for the pane's life.
  const [supplyShown, setSupplyShown] = useState(activeTab === "stablecoin");
  useEffect(() => {
    if (activeTab === "stablecoin") setSupplyShown(true);
  }, [activeTab]);
  const supplyLoader = useCallback((force: boolean) => loadStablecoinSupply(force), [session.requestKey]);
  const supplyResource = useAsyncResource(supplyShown ? supplyLoader : null, { initialData: cachedStablecoinSupply });
  const supply = supplyResource.data?.payload ?? null;
  useAutoRefresh(supplyResource.updatedAt, supplyResource.load, { intervalMs: SUPPLY_REFRESH_MS });
  const [supplyRange, setSupplyRange] = usePluginPaneState<SupplyRangeId>("supplyRange", "1Y");
  const stablecoins = activeTab === "stablecoin";

  // DeFi TVL likewise loads once its tab is first shown; the server reads it once a UTC day.
  const defi = activeTab === "defi";
  const [defiShown, setDefiShown] = useState(defi);
  useEffect(() => {
    if (defi) setDefiShown(true);
  }, [defi]);
  const defiLoader = useCallback((force: boolean) => loadDefiTvl(force), [session.requestKey]);
  const defiResource = useAsyncResource(defiShown ? defiLoader : null, { initialData: cachedDefiTvl });
  const defiPayload = defiResource.data?.payload ?? null;
  useAutoRefresh(defiResource.updatedAt, defiResource.load, { intervalMs: SUPPLY_REFRESH_MS });

  // The DeFi tab lists no assets; the coin and stablecoin streams stop while it shows.
  const assetKind: CryptoAssetKind = activeTab === "stablecoin" ? "stablecoin" : "coin";
  const tabAssets = useMemo(
    () => (defi ? [] : data?.assets.filter((asset) => asset.kind === activeTab) ?? []),
    [activeTab, data, defi],
  );
  // The stream follows the rows on screen. Ordering by the board snapshot keeps
  // live ticks from reshuffling the subscription; the overscan covers the drift.
  const streamedAssets = useMemo(() => {
    const ordered = sortCryptoRows(buildCryptoRows(tabAssets, assetKind, NO_QUOTES), sort).map((row) => row.asset);
    return streamWindowRows(ordered, visibleRange, ordered.find((asset) => asset.symbol === selectedId));
  }, [assetKind, selectedId, sort, tabAssets, visibleRange]);
  const targets = useMemo(() => quoteTargets(streamedAssets, selectedId), [selectedId, streamedAssets]);
  const { entries, freshnessNow } = useLiveQuoteEntries(targets, {
    freshnessScopeKey: `crypto-board:${activeTab}`,
    liveStreaming,
  });

  const supplyRows = useMemo(() => (stablecoins ? supplyByCode(supply) : null), [stablecoins, supply]);
  const rows = useMemo(
    () => {
      const built = buildCryptoRows(tabAssets, assetKind, entries, freshnessNow);
      return sortCryptoRows(supplyRows ? withCryptoSupply(built, supplyRows) : built, sort);
    },
    [assetKind, entries, freshnessNow, sort, supplyRows, tabAssets],
  );
  const streamedIds = useMemo(() => new Set(streamedAssets.map((asset) => asset.symbol)), [streamedAssets]);
  const allStreamedLive = liveStreaming && streamedIds.size > 0
    && rows.every((row) => !streamedIds.has(row.id) || row.live);
  const boardRefreshMs = allStreamedLive ? CRYPTO_BOARD_STREAMING_REFRESH_MS : CRYPTO_BOARD_REFRESH_MS;
  useEffect(() => {
    if (!paneVisible || defi) return;
    const timer = setInterval(() => reloadBoard(false), boardRefreshMs);
    return () => clearInterval(timer);
  }, [boardRefreshMs, defi, paneVisible, reloadBoard]);
  useEffect(() => {
    if (!rows.length) return;
    if (!selectedId || !rows.some((row) => row.id === selectedId)) setSelectedId(rows[0]!.id);
  }, [rows, selectedId, setSelectedId]);

  // Dated by the rows on screen while they stream, as `fn CRYP` and `shot CRYP` date the board.
  const observations = useMemo(() => cryptoRowObservations(liveStreaming && streamedIds.size > 0
    ? rows.filter((row) => streamedIds.has(row.id)) : rows), [liveStreaming, rows, streamedIds]);
  const now = useAgeClock(resource.updatedAt);
  useRemoteUiNode(observations.length ? {
    role: "report-freshness",
    label: "Price freshness",
    getMetadata: () => ({ ...CRYPTO_BOARD_FRESHNESS, observations }),
  } : null);
  // Supply columns join only once there is supply to show; an outage leaves the price columns as they are.
  const hasSupply = !!supplyRows && supplyRows.size > 0;
  const language = useAppLanguage();
  const clockZone = useReaderClockZone();
  const columns = useMemo(() => buildCryptoColumns(width, assetKind, hasSupply), [assetKind, clockZone, hasSupply, language, width]);
  // A row held back says so in its own VENUE cell, and the footer then dates the board without claiming a delay for
  // all of it. Too narrow for that column, the footer's clock says the delay.
  const venueShown = columns.some((column) => column.id === "priceVenueText");
  const statusInfo = useMemo<PaneFooterSegment[]>(() => {
    if (!observations.length) return [];
    const freshness = deriveHeadlessFreshness({ shape: "rows" }, {
      rows: venueShown ? observations.map((row) => row.dataSource === "delayed" ? { quoteTime: row.quoteTime } : row) : observations,
      freshness: CRYPTO_BOARD_FRESHNESS,
    }, now);
    const dated = freshnessFooterSegment(freshness.asOfLabel ? { ...freshness, asOfLabel: cryptoText(freshness.asOfLabel) } : freshness, { id: "updated" });
    const delay = paneFooterDelay(freshness);
    return [
      ...(dated.parts.length ? [dated] : []),
      ...(delay ? [delayedFooterSegment({ id: "delay", quoteStatus: true, ...delay })] : []),
    ];
  }, [clockZone, language, now, observations, venueShown]);

  // Other is muted against the theme it is drawn on; the coins take the shared series palette, which the chart themes.
  const themeColors = useThemeColors();
  const otherColor = themeColors.textMuted;
  const supplySeries = useMemo(() => {
    const stacked = stablecoins ? stackedSupply(supply, supplyRange) : null;
    if (!stacked) return [];
    return stackedSeries(stacked.dates, stacked.layers.map((layer, index) => ({
      ...layer,
      label: layer.id === "other" ? cryptoText(layer.label) : layer.label,
      color: layer.id === "other" ? otherColor : SERIES_COLORS[index % SERIES_COLORS.length]!,
    })), { calendarSpaced: true });
  }, [language, otherColor, stablecoins, supply, supplyRange]);
  const supplyFigures = useMemo<StatItem[]>(() => {
    const total = supply?.total;
    if (!stablecoins || !total) return [];
    const since = supplyHistoryStart(supply);
    return [
      { id: "total", label: cryptoText("Total supply"), value: formatSupply(total.supply), ...(supply.asOf ? { detail: tf("as of {date} UTC close", { date: cryptoDay(supply.asOf) }) } : {}) },
      changeFigure("change-7d", cryptoText("7D change"), total.change7d, total.change7dPercent),
      changeFigure("change-30d", cryptoText("30D change"), total.change30d, total.change30dPercent),
      // Its publisher and where the count starts, as the DeFi tab's source says them: ALL draws from that day's few coins.
      { id: "source", label: cryptoText("Source"), value: STABLECOIN_SUPPLY_PUBLISHER, ...(since ? { detail: tf("daily since {date}", { date: cryptoDay(since) }) } : {}) },
    ];
  }, [language, stablecoins, supply, themeColors]);
  const supplyError = !supply && supplyResource.error ? supplyResource.error : null;

  // Kept between quotes, so the tab strip skips the renders a board update gives the pane.
  const tabItems = useMemo(() => CRYPTO_TABS.map((tab) => ({
    label: tab.label,
    value: tab.value,
  })), []);
  const selectTab = useCallback((value: string) => {
    setActiveTab(value as CryptoTab);
    setSelectedId(null);
    setVisibleRange(INITIAL_STREAM_RANGE);
  }, [setActiveTab, setSelectedId]);
  const { strip: tabStrip } = usePaneTabs({ tabs: tabItems, activeValue: activeTab, onSelect: selectTab, focused, compact: true, variant: "bare" });

  usePaneNoticeFooter({
    registrationId: "crypto-board:notices",
    focused,
    notices: defi ? [
      ...(defiPayload?.warnings ?? []),
      ...(defiResource.data?.refreshError ? [defiFailure(defiResource.data.refreshError)] : []),
    ] : [
      ...(data?.warnings ?? []),
      ...(resource.data?.refreshError ? [resource.data.refreshError] : []),
      ...(stablecoins ? [
        ...(supply?.warnings ?? []),
        ...(supplyResource.data?.refreshError ? [supplyFailure(supplyResource.data.refreshError)] : []),
        ...(supplyError ? [supplyFailure(supplyError)] : []),
      ] : []),
    ],
  });
  usePaneFooter("crypto-board", () => ({
    info: defi ? [
      ...(defiResource.loading && !defiPayload ? [{ id: "loading", progress: true, parts: [{ text: cryptoText("loading"), tone: "muted" as const }] }] : []),
      ...(defiPayload && defiResource.error ? [{ id: "refresh", notice: t("DeFi TVL could not be refreshed."), parts: [{ text: cryptoText("refresh failed"), tone: "warning" as const }] }] : []),
      ...(defiResource.data?.stale ? [{ id: "cached", notice: t("DeFi TVL is a saved copy."), parts: [{ text: cryptoText("cached"), tone: "warning" as const }] }] : []),
    ] : [
      // Background refreshes run every 15s; only the first load is worth a label.
      ...(resource.loading && !data ? [{ id: "loading", progress: true, parts: [{ text: cryptoText("loading"), tone: "muted" as const }] }] : []),
      ...(data && resource.error ? [{ id: "refresh", notice: t("Crypto prices could not be refreshed."), parts: [{ text: cryptoText("refresh failed"), tone: "warning" as const }] }] : []),
      ...statusInfo,
      ...(resource.data?.stale ? [{ id: "cached", notice: t("Crypto prices are a saved copy."), parts: [{ text: cryptoText("cached"), tone: "warning" as const }] }] : []),
    ],
  }), [language, data, defi, defiPayload, defiResource.data?.stale, defiResource.error, defiResource.loading, statusInfo, resource.data?.stale, resource.error, resource.loading]);

  const reloadSupply = supplyResource.reload;
  const logos = useUiCapabilities().nativePaneChrome === true;
  const renderCell = useCallback((row: CryptoRow, column: CryptoColumn) => renderCryptoCell(row, column, logos), [clockZone, language, logos]);
  const handleKeyDown = useCallback((event: DataTableKeyEvent) => (
    handleRefreshKey(event, () => {
      resource.reload();
      if (stablecoins) reloadSupply();
    }, { stopPropagation: true })
  ), [reloadSupply, resource.reload, stablecoins]);

  const bodyHeight = Math.max(1, height - (tabStrip ? 1 : 0));

  const defiState = useMemo(() => ({
    payload: defiPayload,
    loading: defiResource.loading,
    error: defiResource.error,
    reload: defiResource.reload,
  }), [defiPayload, defiResource.error, defiResource.loading, defiResource.reload]);

  return (
    <Box width={width} height={height} flexDirection="column">
      {tabStrip && <Box height={1} paddingX={1}>{tabStrip}</Box>}
      {defi ? <DefiTvlView width={width} height={bodyHeight} focused={focused} resource={defiState} /> : <PaneStatusBody
        loading={resource.loading && !data}
        error={!data ? resource.error : null}
        subject={cryptoText("crypto prices")}
        empty={!!data && !rows.length}
        emptyTitle={cryptoText("No crypto assets returned.")}
      >
        <DataTableView<CryptoRow, CryptoColumn>
          focused={focused}
          selection={{
            kind: "id",
            selectedId,
            getId: (row) => row.id,
            onChange: (id) => setSelectedId(id),
          }}
          onRootKeyDown={handleKeyDown}
          resetScrollKey={activeTab}
          columns={columns}
          items={rows}
          sortable
          sortColumnId={sort.columnId}
          sortDirection={sort.direction}
          onHeaderClick={(columnId) => setSort((current) => nextCryptoSort(current, columnId))}
          onSortChange={(columnId, direction) => setSort((current) => ({ ...current, columnId: columnId as CryptoSortPreference["columnId"], direction }))}
          isColumnSortable={(column) => column.id !== "trend"}
          getItemKey={(row) => row.id}
          onActivate={(row) => pinTicker(cryptoTickerKey(row), {
            floating: true,
            paneType: TICKER_RESEARCH_PANE_ID,
            instrument: null,
          })}
          visibleRangeKey={`${activeTab}:${sort.columnId}:${sort.direction}`}
          onVisibleRangeChange={setVisibleRange}
          renderCell={renderCell}
          selectedTextOverridesCellColor
          emptyStateTitle={cryptoText("No crypto assets returned.")}
          // The pegs are what the tab is read for: the rows come first, the supply under them in at most a third.
          rootAfter={stablecoins ? (
            <ChartTableHeader
              width={width}
              height={bodyHeight}
              tableRows={rows.length}
              tableColumns={columns}
              query={<QueryBar width={width} view={{ value: supplyRange, options: cryptoOptions(SUPPLY_RANGES), onChange: setSupplyRange, chartRange: true }} />}
              figures={supplyFigures}
              chart={{
                series: supplySeries,
                formatValue: formatSupply,
                formatAxisValue: formatCompactAxis,
                remoteKind: "stablecoin-supply-history",
                loading: supplyResource.loading && !supply,
                empty: supplyError ? cryptoText("Stablecoin supply is unavailable right now.") : cryptoText("No stablecoin supply history yet."),
                maxShare: STABLECOIN_SUPPLY_CHART_SHARE,
              }}
            />
          ) : undefined}
        />
      </PaneStatusBody>}
    </Box>
  );
}
