import { MISSING_VALUE } from "../../../../utils/format";
import { formatShortDate } from "../../../../utils/datetime-format";
import { closeSurfaceTag } from "../vol-surface/stored";
import { formatDay } from "../../../../utils/day-format";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DataTableView, EmptyState, PaneStatusBody, QueryBar, StatGrid, statGridRows, useChartTableSelection, usePaneFooter, usePaneNoticeFooter, usePaneTabs,
  usePaneTicker, type DataTableColumn, type StatItem } from "../../../../components";
import { barsPerYearLabel, currencyPairInstrument } from "../../../../market-data/bars-per-year";
import { instrumentFromTicker, quoteSubscriptionTargetFromTicker } from "../../../../market-data/request-types";
import { useQuoteUpdates } from "../../../../state/hooks/quote-streaming";
import { useAsyncResource } from "../../../../react/async-resource";
import { useCloudDisplayScope } from "../../../../api-client/plan-access";
import { usePaneRefreshKey } from "../../../../components/data-table/table-pane";
import { useSeededPaneState } from "../../shared/pane-resource";
import { useLookbackKey } from "../../shared/lookback-key";
import { usePaneSettingValue, usePluginAppActions, usePluginPaneState } from "../../../../public/react";
import { useThemeColors } from "../../../../theme/theme-context";
import type { PaneProps } from "../../../../types/plugin";
import { Box, useUiCapabilities } from "../../../../ui";
import { compareSortValues, nextHeaderSort, type SortDirection } from "../../../../utils/sort-values";
import { useAutoRefresh } from "../../../../react/auto-refresh";
import { useRemoteUiNode } from "../../../../remote/semantic-tree";
import { useLiveStreamingSetting } from "../../../../state/hooks/live-streaming";
import { useLiveSessionRefresh } from "../../shared/volatility/live-session";
import type { RealizedVolatilityEstimator, VolatilityConeStatistics } from "../../shared/volatility";
import { loadCurrentAtmIv, loadRealizedVolatilityHistory, refreshCurrentAtmIv } from "./client";
import type { CurrentAtmIvSnapshot } from "./model";
import { atmIvObservedLabel, projectRealizedVolatility, realizedVolatilityCloseFooter } from "./model";
import { RealizedVolGraph, VolatilityConeChart } from "./charts";
import { coneWindowDate } from "./chart-model";
import type { RealizedVolEvidenceStatus } from "./evidence";
import { DEFAULT_WINDOWS, ESTIMATOR_OPTIONS, selectedWindows } from "./settings";
import { priceSeriesUnit } from "../../../../market-data/market/index-level";
import { quoteFormatOptions } from "../../../../market-data/market/format";
import { currentIvCoverageNote, fxVolatilityPair } from "../../../../market-data/options-alternatives";
import { fxProxyChain, fxProxyChainLabel, fxProxyIvLessRv, fxProxyLabel, fxProxyNote, fxProxySpreadLabel, loadFxVolProxy } from "./fx-proxy";
import { timestampFooterSegment } from "../../../../components/layout/pane/footer/freshness";
import { dailyBarQuoteKey } from "../../../../time-series/daily-bar-state";

/** In session, while visible, the current ATM IV reference re-reads its expiry this often. */
const ATM_IV_REFRESH_MS = 60_000;
const TABS = [{ value: "graph", label: "History" }, { value: "cone", label: "Cone" }];
const LOOKBACK_OPTIONS = [{ value: "1", label: "1Y" }, { value: "2", label: "2Y" }];
const percent = (value: number | null | undefined) => value == null ? MISSING_VALUE : `${(value * 100).toFixed(2)}%`;
const points = (value: number) => `${value >= 0 ? "+" : ""}${(value * 100).toFixed(2)}`;
const NO_CONE: VolatilityConeStatistics[] = [];
const coneRowId = (row: VolatilityConeStatistics) => String(row.window);
const coneRowDate = (row: VolatilityConeStatistics) => coneWindowDate(row.window);
const CONE_COLUMNS: DataTableColumn[] = [
  { id: "window", label: "Bars", width: 10, align: "left" },
  ...["current", "min", "max", "mean", "median"].map((id) => ({ id, label: id[0]!.toUpperCase() + id.slice(1), width: 11, align: "right" as const })),
  { id: "percentile", label: "Percentile", width: 12, align: "right" },
  { id: "sampleSize", label: "Samples", width: 10, align: "right" },
];

export function RealizedVolPane({ width, height, focused }: PaneProps) {
  const colors = useThemeColors();
  const { nativePaneChrome } = useUiCapabilities();
  const { symbol, ticker, financials, error: identityError } = usePaneTicker();
  const { createPaneFromTemplate } = usePluginAppActions();
  const [view, setView] = useSeededPaneState("initialView", "activeTabId", "graph");
  const [estimatorValue, setEstimator] = usePaneSettingValue("estimator", "close-to-close");
  const [windowValue] = usePaneSettingValue<string[] | string>("windows", DEFAULT_WINDOWS);
  const [lookback, setLookback] = usePaneSettingValue("lookbackYears", "1");
  const lookbackKey = useLookbackKey({ value: String(lookback), options: LOOKBACK_OPTIONS, onChange: setLookback });
  const [showIv, setShowIv] = usePaneSettingValue("showIv", true);
  const [selected, setSelected] = usePluginPaneState("selectedWindow", 30);
  const [sort, setSort] = useState<{ columnId: keyof VolatilityConeStatistics; direction: SortDirection }>({ columnId: "window", direction: "asc" });
  const estimator = ESTIMATOR_OPTIONS.find((option) => option.value === estimatorValue)?.value ?? "close-to-close";
  const windows = useMemo(() => selectedWindows(windowValue), [windowValue]);
  const instrument = instrumentFromTicker(ticker, symbol);
  const instrumentKey = JSON.stringify(instrument);
  // An FX pair or currency future has no chain: a currency fund's IV30 stands in for its ATM IV, labelled as a thin proxy.
  const fxPair = !!symbol && fxVolatilityPair(symbol, instrument?.exchange) != null;
  const ivController = useRef<AbortController | null>(null);
  const historyLoader = useCallback(async (force: boolean, signal: AbortSignal) => {
    const snapshot = await loadRealizedVolatilityHistory({ instrument: instrument!, forceRefresh: force, signal });
    if (!snapshot.history.length && snapshot.error) throw new Error(snapshot.error);
    return snapshot;
  }, [instrumentKey]);
  const quote = financials?.quote;
  const ivCoverage = showIv && instrument ? currentIvCoverageNote(instrument.symbol,
    instrument.exchange || quote?.listingExchangeName || quote?.exchangeName) : null;
  const quoteRef = useRef(quote);
  quoteRef.current = quote;
  const spotAvailable = !!quote && Number.isFinite(quote.price) && quote.price > 0 && !quote.stale;
  const ivLoader = useCallback(async (force: boolean, signal: AbortSignal) => {
    ivController.current?.abort();
    const currentQuote = quoteRef.current!;
    return loadCurrentAtmIv({ instrument: instrument!, quote: currentQuote, spot: currentQuote.price, spotAsOf: currentQuote.lastUpdated,
      forceRefresh: force, signal });
  }, [instrumentKey, spotAvailable]);
  const proxyLoader = useCallback(async (_force: boolean, signal: AbortSignal) => (
    loadFxVolProxy({ symbol: instrument!.symbol, exchange: instrument!.exchange, signal })
  ), [instrumentKey]);
  const scope = useCloudDisplayScope();
  const history = useAsyncResource(scope && instrument ? historyLoader : null, {
    savedCopy: scope && !instrument?.instrument ? { key: ["realized-volatility-history", scope, instrumentKey] } : null,
  });
  const loadedIv = useAsyncResource(instrument && showIv && spotAvailable && !fxPair && !ivCoverage ? ivLoader : null);
  const proxy = useAsyncResource(instrument && showIv && fxPair ? proxyLoader : null);
  useEffect(() => () => ivController.current?.abort(), [ivLoader, showIv, ivCoverage]);
  useAutoRefresh(history.updatedAt, history.load);
  useAutoRefresh(loadedIv.updatedAt, loadedIv.load);
  useAutoRefresh(proxy.updatedAt, proxy.load);
  // The pane subscribes its own quote: the IV reference is fitted at the live
  // price even when no other pane streams this ticker. The price is only
  // sampled at each refresh, so the slow off-screen cadence is enough.
  const liveStreaming = useLiveStreamingSetting();
  const quoteTarget = quoteSubscriptionTargetFromTicker(ticker, symbol, "provider");
  useQuoteUpdates(quoteTarget ? [{ ...quoteTarget, surface: "detail", visible: false, weight: 70 }] : [], { liveStreaming });
  // In session the reference's own expiry is re-read every minute; the full
  // load that chose it still runs on the global refresh.
  const [refreshedIv, setRefreshedIv] = useState<{ owner: typeof ivLoader; at: number; data: CurrentAtmIvSnapshot } | null>(null);
  const ivDataRef = useRef<CurrentAtmIvSnapshot | null>(null);
  const refreshIv = useCallback(async () => {
    const previous = ivDataRef.current;
    const currentQuote = quoteRef.current;
    if (!previous?.reference || !instrument || !currentQuote || currentQuote.stale || !(currentQuote.price > 0)) return;
    ivController.current?.abort();
    const controller = new AbortController();
    ivController.current = controller;
    const owner = ivLoader;
    const data = await refreshCurrentAtmIv({ instrument, quote: currentQuote, spot: currentQuote.price, spotAsOf: currentQuote.lastUpdated,
      signal: controller.signal }, previous);
    if (!controller.signal.aborted) setRefreshedIv({ owner, at: Date.now(), data });
  }, [ivLoader]);
  const refreshedCurrent = refreshedIv?.owner === ivLoader && refreshedIv.at > (loadedIv.updatedAt ?? 0) ? refreshedIv.data : null;
  const iv = { ...loadedIv, data: ivCoverage ? null : refreshedCurrent ?? loadedIv.data };
  ivDataRef.current = iv.data;
  const ivRefresh = useLiveSessionRefresh(refreshIv, ATM_IV_REFRESH_MS,
    showIv && spotAvailable && !fxPair && !ivCoverage && !!iv.data?.reference
      && iv.data.reference.basis !== "stored-close" && iv.data.reference.basis !== "close-surface" && !loadedIv.loading,
    loadedIv.updatedAt);
  const proxyData = showIv && fxPair ? proxy.data ?? null : null;
  // The proxy's IV30 is a dated close: drawn on its session, as the ATM IV is on its observation.
  const proxyPoint = proxyData?.iv30
    ? {
      value: proxyData.iv30.value,
      date: new Date(`${proxyData.iv30.date}T00:00:00Z`),
      label: proxyData.iv30.method === "close-surface"
        ? `${fxProxyLabel(proxyData)} (${closeSurfaceTag(proxyData.iv30.date)})`
        : fxProxyLabel(proxyData),
    } : null;
  // The quote places a bar flagged partial on its venue's clock and can verify a US cash close at the bell; only
  // what decides that is a dependency, not every price tick.
  const barQuoteKey = dailyBarQuoteKey(quote);
  const model = useMemo(() => history.data ? projectRealizedVolatility(history.data.history, {
    symbol: history.data.symbol, exchange: instrument?.exchange, estimator, windows, lookbackYears: Number(lookback) === 2 ? 2 : 1,
    quote: quoteRef.current, now: Date.now(),
  }) : null, [history.data, estimator, windows, lookback, barQuoteKey]);
  // Use the same forming-bar-filtered, roll-adjusted daily history as the cone above.
  const proxySpread = useMemo(() => fxProxyIvLessRv(
    proxyData,
    model?.returnHistory ?? [],
    currencyPairInstrument(instrument?.symbol, instrument?.exchange),
    model ? { symbol: model.symbol, adjustedFrom: model.rollAdjustedFrom } : undefined,
  ), [proxyData, model?.returnHistory, model?.symbol, model?.rollAdjustedFrom, instrumentKey]);
  const priceListingTickTable = quoteFormatOptions(quote).listingTickTable;
  const chartInput = useMemo(() => model ? { history: model.history, rolling: model.series, windows: model.windows,
    priceUnit: priceSeriesUnit(quote?.currency ?? "", quote?.instrumentType, quote?.priceBasis), priceListingTickTable,
    iv: showIv ? iv.data?.reference ?? proxyPoint : null } : null,
  [model, quote?.currency, quote?.instrumentType, quote?.priceBasis, priceListingTickTable, showIv, iv.data, proxyPoint?.value, proxyPoint?.label, proxyPoint?.date.getTime()]);
  const notices = [identityError, history.error, history.data?.error, ivCoverage, iv.error, ivRefresh.error, iv.data?.error,
    ...(model?.warnings ?? []), model?.historyNote, model?.formingNote, ...(showIv ? iv.data?.warnings ?? [] : []),
    ...(showIv && symbol && !spotAvailable && !fxPair && !ivCoverage ? ["Current ATM IV unavailable: underlying quote is missing or stale"] : []),
    proxy.error, proxyData?.error, proxySpread.note,
  ].filter((value): value is string => !!value);
  usePaneNoticeFooter({ registrationId: "realized-vol-notices", notices: [...new Set(notices)], focused });
  const cycleView = () => setView(view === "graph" ? "cone" : "graph");
  const openSurface = () => { if (symbol) createPaneFromTemplate("vol-surface-pane", { symbol, ticker, instrument: instrument?.instrument,
    ...(ticker ? { listing: { name: ticker.metadata.name, exchange: ticker.metadata.exchange,
      currency: ticker.metadata.currency, type: ticker.metadata.assetCategory ?? "STK" } } : {}),
    values: iv.data?.reference && iv.data.reference.expiration > 0 ? { expiration: String(iv.data.reference.expiration) } : {} }); };
  // The footer hints bind v, i and s in every view and state; only the reload
  // is the pane's own key.
  usePaneRefreshKey(() => {
    history.reload();
    if (showIv) (fxPair ? proxy : iv).reload();
  }, { focused });
  usePaneFooter("realized-vol", () => ({ info: [
    ...(history.loading ? [{ id: "loading", progress: true, parts: [{ text: "loading history", tone: "muted" as const }] }] : []),
    ...(history.data?.stale ? [{ id: "stale", parts: [{ text: "stale history", tone: "warning" as const }] }] : []),
    ...realizedVolatilityCloseFooter(model),
    ...(history.data ? [{ id: "cadence", parts: [{
      text: model ? `daily closes · ${barsPerYearLabel(model.barsPerYear)}${model.rollNote ? ` · ${model.rollNote}` : ""}` : "daily closes",
      tone: "muted" as const,
    }] }] : []),
    ...[timestampFooterSegment("date", "", model?.asOf?.toISOString().slice(0, 10))].filter((segment) => segment !== null),
    ...(showIv && iv.loading ? [{ id: "iv-loading", progress: true, parts: [{ text: "loading ATM IV", tone: "muted" as const }] }] : []),
    ...(showIv && proxy.loading ? [{ id: "proxy-loading", progress: true, parts: [{ text: "loading FX vol proxy", tone: "muted" as const }] }] : []),
  ], hints: [
    { id: "view", key: "v", label: "iew", onPress: cycleView },
    { id: "iv", key: "i", label: showIv ? "v off" : "v on", onPress: () => setShowIv(!showIv) },
    ...(symbol ? [{ id: "surface", key: "s", label: "urface", onPress: openSurface }] : []),
    lookbackKey.hint,
  ] }), [history.loading, history.data, model?.asOf, model?.barsPerYear, model?.closeNote, iv.loading, proxy.loading, showIv, view, symbol, iv.data, lookbackKey.hint]);
  // The cone's legend reads the selected row, or the last one when that window has none.
  const legendWindow = view === "cone" && model?.cone.length
    ? (model.cone.find((row) => row.window === selected) ?? model.cone.at(-1)!).window : null;
  // A report of the pane says which window its legend figures are for, as the legend does by its cursor.
  useRemoteUiNode(legendWindow != null ? {
    role: "report-notice", label: "Chart window",
    getMetadata: () => ({ text: `Chart legend: ${legendWindow}-bar window`, key: "legendWindow", value: legendWindow }),
  } : null);
  const ivErrors = showIv && !fxPair && !ivCoverage ? [...new Set([iv.error, ivRefresh.error, iv.data?.error, !iv.data?.reference ? "Current ATM IV unavailable" : null]
    .filter((value): value is string => !!value))] : [];
  const evidence: RealizedVolEvidenceStatus = {
    symbol: model?.symbol ?? symbol ?? "", view: view === "cone" ? "cone" : "graph", estimator, legendWindow,
    windows, lookbackYears: Number(lookback) === 2 ? 2 : 1, showIv, shortWindows: model?.shortWindows ?? [],
    loading: history.loading || (showIv && (iv.loading || proxy.loading)),
    stale: history.data?.stale ?? false, source: history.data?.source ?? null,
    asOf: model?.asOf?.toISOString() ?? null,
    errors: [...new Set([history.error, history.data?.error, ...(model?.warnings ?? []), ...ivErrors]
      .filter((value): value is string => !!value))],
    ivErrors,
    ...(ivCoverage ? { ivOutsideCoverage: true } : {}),
    currentIv: showIv && iv.data?.reference ? { value: iv.data.reference.value * 100,
      date: iv.data.reference.date.toISOString(), label: iv.data.reference.label,
      source: iv.data.reference.source, expiration: iv.data.reference.expiration } : null,
    ...(fxPair ? { fxPair, proxyIv: showIv && proxyPoint && proxyData
      ? { fund: proxyData.fund, value: proxyPoint.value * 100, date: proxyPoint.date.toISOString() } : null,
    proxyStale: showIv && proxySpread.stale } : {}),
  };
  const { strip: tabStrip, rows: tabRows } = usePaneTabs({ tabs: TABS, activeValue: view, onSelect: setView, focused, dense: true });
  const reference = showIv ? iv.data?.reference ?? null : null;
  // Outside the options session with none of the fund's expiries priced, its chain says so and when options reopen.
  const proxyChain = proxyData ? fxProxyChain(proxyData, Date.now()) : null;
  // The cone has no IV line of its own, so the dated ATM IV it is read against sits above it; for an FX pair,
  // the proxy fund's IV30 at its close (as OVDV dates it), how many of the fund's expiries price at the money,
  // and IV30 less the pair's HV20.
  const coneStats: StatItem[] = view !== "cone" || !model ? []
    : reference ? [{
      id: "atm-iv",
      label: reference.basis === "stored-close" ? "IV30" : "ATM IV",
      value: percent(reference.value),
      detail: reference.basis === "close-surface" && reference.closeDate
        ? closeSurfaceTag(reference.closeDate)
        : reference.basis === "stored-close" && reference.closeDate
          ? `${formatDay(reference.closeDate, "no-year")} stored close`
          : `${Math.round(reference.daysToExpiry)}d`,
      ...(reference.basis === "close-surface" && reference.closeDate
        ? { detailVariants: [formatShortDate(reference.closeDate, { year: false, utc: true })] }
        : reference.basis === "stored-close" && reference.closeDate
          ? { detailVariants: [`${formatDay(reference.closeDate, "no-year")} close`] } : {}),
    }]
      : proxyData ? [
        // A stale IV30 is marked here and said in the footer ("FXB has no IV30 since 2026-05-18").
        { id: "proxy-iv", label: fxProxyLabel(proxyData), value: percent(proxyData.iv30?.value),
          detail: proxyData.iv30
            ? proxyData.iv30.method === "close-surface"
              ? closeSurfaceTag(proxyData.iv30.date)
              : `${formatDay(proxyData.iv30.date, "no-year")} ${proxyChain?.closed ? "last session" : "close"}`
            : undefined,
          ...(proxyData.iv30 && proxyData.iv30.method === "close-surface"
            ? { detailVariants: [formatShortDate(proxyData.iv30.date, { year: false, utc: true })] }
            : proxyData.iv30 && proxyChain?.closed
              ? { detailVariants: [`${formatDay(proxyData.iv30.date, "no-year")} close`] } : {}),
          tone: proxySpread.stale ? "warning" : undefined },
        { id: "proxy-spread", label: fxProxySpreadLabel(proxyData), value: proxySpread.spread == null ? MISSING_VALUE : points(proxySpread.spread),
          detail: proxySpread.hvBasis === "roll-adjusted" ? `pts (${model.symbol} roll-adj)`
            : proxySpread.hvBasis === "unadjusted" ? "unadjusted"
              : "pts",
          detailVariants: proxySpread.hvBasis === "unadjusted" ? ["unadjusted"] : ["pts"] },
        { id: "proxy-chain", label: fxProxyChainLabel(proxyData), ...(!proxyChain ? { value: MISSING_VALUE }
          : proxyChain.reopen ? { value: "At open", detail: proxyChain.reopen.short ? `fills ${proxyChain.reopen.short}` : "surface fills at open",
            detailVariants: [proxyChain.reopen.short ?? "at open"] }
            : { value: proxyChain.count, detail: "expiries with ATM IV", detailVariants: ["with ATM IV"] }) },
      ] : [];
  const contentHeight = Math.max(4, height - 1 - tabRows - statGridRows(coneStats, width));
  // The table's selected window is the chart's cursor, so its legend reads that row's figures.
  const coneSelection = useChartTableSelection({ rows: model?.cone ?? NO_CONE, getId: coneRowId, getDate: coneRowDate,
    selectedId: String(selected), onSelect: (id) => setSelected(Number(id)), focused, enabled: view === "cone" });
  const sortedCone = [...(model?.cone ?? [])].sort((left, right) => compareSortValues(left[sort.columnId], right[sort.columnId], sort.direction));
  const coneTableHeight = Math.min(Math.max(2, sortedCone.length + 1), 10, Math.max(4, Math.floor(contentHeight * 0.42)));
  return <Box width={width} height={height} flexDirection="column" overflow="hidden">
    {tabStrip}
    <QueryBar width={width} filters={[
      { id: "estimator", label: "Estimator", value: estimator, options: ESTIMATOR_OPTIONS, onChange: (value: string) => setEstimator(value as RealizedVolatilityEstimator) },
      { id: "lookback", label: "Lookback", controlRef: lookbackKey.controlRef, value: String(lookback), options: LOOKBACK_OPTIONS, onChange: setLookback },
    ]} meta={reference
      ? (reference.basis === "close-surface" && reference.closeDate
        ? `ATM IV · ${closeSurfaceTag(reference.closeDate)} (no clean ATM quotes)`
        : reference.basis === "stored-close" && reference.closeDate
          ? `Stored close IV30 · ${formatDay(reference.closeDate)} (no clean ATM quotes)`
          : `ATM IV observed ${atmIvObservedLabel(reference.date)}`)
      : proxyData ? fxProxyNote(proxyData) : "Annualized %"} />
    {!symbol ? <EmptyState title="Select a ticker." /> : <PaneStatusBody subject="realized volatility" loading={history.loading && !model}
      error={!model ? history.error ?? identityError ?? null : null} empty={!!model && !model.history.length}>
      {model && view === "cone" ? <>
        <StatGrid items={coneStats} width={width} />
        <DataTableView<VolatilityConeStatistics> focused={focused} columns={CONE_COLUMNS} items={sortedCone}
          rootWidth={width} rootHeight={coneTableHeight} getItemKey={coneRowId}
          sortColumnId={sort.columnId} sortDirection={sort.direction} emptyStateTitle="Volatility cone unavailable."
          onHeaderClick={(id) => setSort((current) => nextHeaderSort(current, id as keyof VolatilityConeStatistics))}
          selection={{ kind: "id", selectedId: String(selected), getId: coneRowId, onChange: (_id, row) => setSelected(row.window) }}
          onActivate={(row) => setSelected(row.window)}
          getExportMetadata={() => [["symbol", model.symbol], ["estimator", model.estimator], ["lookback years", model.lookbackYears],
            ["as of", model.asOf?.toISOString()], ["source", history.data?.source], ["units", "annualized %"], ["annualization", barsPerYearLabel(model.barsPerYear)], ["warnings", ...notices]]}
          renderCell={(row, column) => ({ text: column.id === "window" ? String(row.window)
            : column.id === "sampleSize" ? String(row.sampleSize)
              : column.id === "percentile" ? row.percentile == null ? MISSING_VALUE : `${row.percentile.toFixed(1)}%`
                : percent(row[column.id as "current" | "min" | "max" | "mean" | "median"]),
            color: column.id === "current" ? colors.warning : colors.text })} />
        {/* Desktop chrome runs a little taller than its rows; the spare row keeps the last window in view. */}
        <VolatilityConeChart evidence={evidence} rows={model.cone} width={width} selection={coneSelection}
          height={Math.max(3, contentHeight - coneTableHeight - (nativePaneChrome ? 1 : 0))} focused={focused} />
      </> : chartInput && windows.length ? <RealizedVolGraph evidence={evidence} input={chartInput} width={width} height={contentHeight} focused={focused} />
        : <EmptyState title="Select graph windows in pane settings." />}
    </PaneStatusBody>}
  </Box>;
}
