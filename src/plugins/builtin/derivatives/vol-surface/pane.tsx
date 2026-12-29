import { formatDay } from "../../../../utils/day-format";
import { itemNavigationStep, navigationKeyLabel, useKeybindings } from "../../../../app/keybindings";
import { signedFixed, MISSING_VALUE } from "../../../../utils/format";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { splitDelayedStatus, DataTableView, EmptyState, PaneStatusBody, QueryBar, StatGrid, statGridRows, usePaneFooter, usePaneMenuItems,
  usePaneNoticeFooter, usePaneTabs, usePaneTicker, type DataTableColumn, type DataTableKeyEvent, type StatItem } from "../../../../components";
import { useTableLoadMore } from "../../../../components/table-view-shared";
import { useStaticChartBitmapSize } from "../../../../components/chart/composite/bitmap";
import { useAsyncResource } from "../../../../react/async-resource";
import { apiClient } from "../../../../api-client";
import { useTickerFinancials } from "../../../../market-data/hooks";
import { quoteSubscriptionTargetFromTicker } from "../../../../market-data/request-types";
import { useQuoteUpdates } from "../../../../state/hooks/quote-streaming";
import { useShortcut } from "../../../../react/input";
import { usePaneSettingValue, usePluginAppActions, usePluginPaneState } from "../../../../public/react";
import { blendHex } from "../../../../theme/color-utils";
import { useThemeColors } from "../../../../theme/theme-context";
import { useSelectionFill } from "../../../../components/ui/selection-fill";
import type { PaneProps } from "../../../../types/plugin";
import { Box, useUiCapabilities, type ScrollBoxRenderable } from "../../../../ui";
import { FILL_REST } from "../../../../components/ui/fill";
import { chromeBarRows } from "../../../../components/layout/pane/sizing";
import { savedCopyFooterSegment } from "../../../../components/layout/pane/footer";
import type { CloudResource } from "../../shared/cloud-resource";
import { formatStrikeLabel, resolveOptionsTarget } from "../../../../utils/options";
import { nextHeaderSort, type SortDirection } from "../../../../utils/sort-values";
import { buildOptionCalcParams, OPTIONS_CALCULATOR_TEMPLATE_ID } from "../options-calculator/model";
import { formatModelSpotPrice } from "../options/model-spot";
import { useAutoRefresh } from "../../../../react/auto-refresh";
import { useLiveStreamingSetting } from "../../../../state/hooks/live-streaming";
import { CLOUD_QUOTE_DELAY_MINUTES, useCloudDisplayScope } from "../../../../api-client/plan-access";
import { writeSavedCopy } from "../../../../data/pane-saved-copies";
import { useAssetData } from "../../../runtime";
import { optionsClosedText, useLiveSessionRefresh, useOptionsSessionOpen, usOptionsReopen } from "../../shared/volatility/live-session";
import { surfaceQuoteCoverage, uncleanSurfaceDetail, uncleanSurfaceTitle } from "./quote-coverage";
import { getSharedMarketDataCoordinator } from "../../../../market-data/coordinator";
import { hasFreshReadyEntry } from "../../../../market-data/coordinator/entries";
import { createSurfaceDependencies, loadVolatilitySurface, withReusedYieldCurve, type SurfaceLoadRequest } from "./client";
import { stableSurfaceSheet, SURFACE_LIVE_RELOAD_MS, surfaceFeedFreshness, surfaceFreshnessLabel, type SurfaceSheetAxes } from "./live";
import { loadStoredSurface, loadSurfaceDates } from "../iv-history/client";
import { useIvRank } from "../iv-history/rank";
import { formatCaptureTime, storedSurfaceFreshness, storedSurfaceSnapshot, type DatedSurfaceSnapshot } from "./stored";
import { useShownObservationFooter } from "../../shared/source-footer";
import { useRemoteUiNode } from "../../../../remote/semantic-tree";
import { useVolSurfaceEvidence } from "./evidence";
import { buildSurfaceGrid, DEFAULT_SURFACE_SETTINGS, SURFACE_3D_DELTAS, surfaceRowValuationTime, windowSurfaceGrid,
  type SurfaceExpiry, type SurfaceGridRow, type SurfaceSettings, type SurfaceSnapshot } from "./model";
import {
  DEFAULT_SURFACE3D_CAMERA, rotateSurface3DCamera, zoomSurface3DCamera, type Surface3DCamera,
} from "../../../../components/chart/surface3d/model";
import { VolatilitySurface } from "./surface";
import { SmileChart, TermChart } from "./charts";
import { loadSurfaceEvents, releaseSearchDay, surfaceEventReadings } from "./events";
import { surfaceCoordinateLabel } from "./headless";
import { blankGridExpiryNotes, expiryLabel, expiryStamp, formatIv, formatPrice, selectSurfaceExpiry, surfaceExpiryTable, surfaceSpotBasisLabel, surfaceTenorCell, surfaceThirtyDayAtm } from "./tables";
import { findListedExpiry, unlistedExpiryText } from "../../../../utils/option-expiry";
import { dvolCurrency, dvolGap, loadDvol, type DvolPayload } from "../../macro/volatility/dvol";
import {
  COIN_OPTIONS_HINT, fxVolatilityNote, isCoinWithoutOptions, optionsListingCoverageTitle, optionsUnavailableHint, optionsUnavailableTitle,
} from "../../../../market-data/options-alternatives";
import { parsePublicTickerKey } from "../../../../utils/exchanges";
import { footerDate } from "../../../../components/layout/pane/footer/freshness";
import { formatReaderClockLabel, parseInstant, readerDate } from "../../../../utils/utc-time";
import { t } from "../../../../i18n";

const STALE_UNDERLYING = "Underlying price unavailable or stale";
/** DVOL moves with the book; Gloom Cloud reads it once a minute. */
const DVOL_REFRESH_MS = 5 * 60_000;

/**
 * The figures above a coin's surface: Deribit's DVOL now, its change on the
 * day, and the surface's 30-day IV at the forward with its gap to DVOL.
 */
function dvolStats(dvol: DvolPayload | null | undefined, atm: number | null): StatItem[] {
  const latest = dvol?.latest;
  if (!dvol || !latest) return [];
  const previous = dvol.observations.findLast((row) => row.date < latest.at.slice(0, 10))?.value ?? null;
  const change = previous == null ? null : latest.value - previous;
  const atmPoints = atm == null ? null : atm * 100;
  const gap = dvolGap(latest.value, atmPoints);
  const signed = (value: number) => signedFixed(value, 2);
  const dvolAt = parseInstant(latest.at);
  const dvolStamp = readerDate(dvolAt) === readerDate(Date.now())
    ? formatReaderClockLabel(dvolAt)
    : footerDate(dvolAt)?.full ?? formatReaderClockLabel(dvolAt);
  return [
    { id: "dvol", label: "DVOL", value: latest.value.toFixed(2), detail: dvolStamp,
      detailVariants: [dvolStamp, ""] },
    { id: "dvol-change", label: "DVOL 1D", value: change == null ? MISSING_VALUE : signed(change), detail: "vol pts" },
    { id: "atm30", label: "30D ATM", value: atmPoints == null ? MISSING_VALUE : atmPoints.toFixed(2),
      ...(gap == null ? {} : { detail: `${signed(gap)} vs DVOL`, detailVariants: [`${signed(gap)} vs DVOL`, ""] }) },
  ];
}

const TABS = [
  { value: "surface", label: "3D surface" }, { value: "table", label: "Table" },
  { value: "smile", label: "Smile" }, { value: "term", label: "Term" },
  { value: "skew", label: "Skew" }, { value: "forwards", label: "Forwards" },
];
type Axis = "spot" | "forward" | "delta" | "strike";

export function VolSurfacePane({ focused, width, height }: PaneProps) {
  const colors = useThemeColors();
  const scope = useCloudDisplayScope();
  const marketData = useAssetData();
  const providerId = marketData?.id;
  // The chosen cell is the table's cursor: quieter while the pane does not have the keys.
  const selectionFill = useSelectionFill();
  const { symbol, ticker, financials } = usePaneTicker();
  const { createPaneFromTemplate } = usePluginAppActions();
  const target = resolveOptionsTarget(ticker);
  const underlying = (target?.effectiveTicker ?? symbol ?? "").toUpperCase();
  const exchange = target?.effectiveExchange || (!target?.isOptionTicker ? financials?.quote?.listingExchangeName || financials?.quote?.exchangeName : undefined);
  const coverageTitle = !target?.instrument ? optionsListingCoverageTitle(underlying, exchange) : null;
  const underlyingFinancials = useTickerFinancials(target?.isOptionTicker ? target.effectiveTicker : null, null);
  const [activeTab, setActiveTab] = usePluginPaneState("activeTabId", "surface");
  // The 3D surface spends the arrows on the camera and the Table on its cell
  // cursor, so the strip only takes keys on the other views; `v` and h/l
  // (on the Table) still switch.
  // Only while the table is on screen: loading, a failure or an empty chain
  // leave the strip its keys.
  const [tableOnScreen, setTableOnScreen] = useState(false);
  const { nativePaneChrome } = useUiCapabilities();
  const tabKeys = activeTab !== "table" || !tableOnScreen;
  const { strip: tabStrip, rows: tabRows } = usePaneTabs({ tabs: TABS, activeValue: activeTab, onSelect: setActiveTab,
    focused: focused && activeTab !== "surface", keyboardNavigation: tabKeys, dense: true });
  const [axis] = usePaneSettingValue<Axis>("axis", "spot");
  const [tenors] = usePaneSettingValue<"listed" | "fixed">("tenors", "listed");
  const [ivSource] = usePaneSettingValue<SurfaceSettings["ivSource"]>("ivSource", "recomputed");
  const [priceSide] = usePaneSettingValue<SurfaceSettings["priceSide"]>("priceSide", "mid");
  const [spread] = usePaneSettingValue("maxRelativeSpread", "0.5");
  const [age] = usePaneSettingValue("maxStaleSessions", "5");
  const [overlaySmiles] = usePaneSettingValue("overlaySmiles", false);
  const [expiration, setExpiration] = usePaneSettingValue<number | null>("expiration", null);
  const [requestedExpiration, setRequestedExpiration] = useState(expiration);
  const expirationRef = useRef(expiration);
  expirationRef.current = expiration;
  const [surfaceAxis, setSurfaceAxis] = usePaneSettingValue<"delta" | "moneyness">("surfaceAxis", "delta");
  const deltaSurface = surfaceAxis !== "moneyness";
  const [surfaceMoneyness, setSurfaceMoneyness] = usePluginPaneState("surfaceCoordinate", 1);
  const [surfaceDelta, setSurfaceDelta] = usePluginPaneState("surfaceDelta", 0);
  const surfaceCoordinate = deltaSurface ? surfaceDelta : surfaceMoneyness;
  const setSurfaceCoordinate = deltaSurface ? setSurfaceDelta : setSurfaceMoneyness;
  const [coordinate, setCoordinate] = usePluginPaneState("coordinate", 1);
  const [limit, setLimit] = usePluginPaneState("expiryLimit", 18);
  const [camera, setCamera] = usePluginPaneState<Surface3DCamera>("camera", DEFAULT_SURFACE3D_CAMERA);
  const [fixedYears, setFixedYears] = usePluginPaneState<number | null>("fixedYears", null);
  const [historyDate, setHistoryDate] = usePluginPaneState<string | null>("historyDate", null);
  const [sort, setSort] = useState<{ columnId: string; direction: SortDirection }>({ columnId: "tenor", direction: "asc" });
  const [partial, setPartial] = useState<{ key: string; snapshot: SurfaceSnapshot } | null>(null);
  const quote = (target?.isOptionTicker ? underlyingFinancials : financials)?.quote;
  const spotAvailable = !!quote && quote.price > 0 && Number.isFinite(quote.price) && !quote.stale;
  const spotAsOfRef = useRef(quote?.lastUpdated ?? null);
  spotAsOfRef.current = quote?.lastUpdated ?? null;
  const quoteRef = useRef(quote ?? null);
  quoteRef.current = quote ?? null;
  // Once the Term tab opens, the next FOMC and CPI add the expiries either side of each to the surface.
  const [eventsWanted, setEventsWanted] = useState(activeTab === "term");
  useEffect(() => { if (activeTab === "term") setEventsWanted(true); }, [activeTab]);
  const eventSymbol = target?.effectiveTicker ?? symbol ?? null;
  const eventExchange = target?.effectiveExchange ?? "";
  // MDAY's moves read the pane's own market data, as the report's do (`fn OVDV --tab term`).
  const eventsLoader = useCallback(async () => loadSurfaceEvents({ symbol: eventSymbol!, exchange: eventExchange },
    { apiClient, ...(marketData ? { marketData } : {}) }), [eventSymbol, eventExchange, marketData]);
  const surfaceEvents = useAsyncResource(eventsWanted && eventSymbol && !dvolCurrency(eventSymbol.toUpperCase()) ? eventsLoader : null, {
    savedCopy: scope ? { key: ["surface-events", scope, eventSymbol, eventExchange] } : null,
  });
  const eventDates = surfaceEvents.data?.events.map((event) => event.date) ?? [];
  const requestKey = JSON.stringify([target?.cacheKey, symbol, axis, tenors, ivSource, priceSide, spread, age, limit, spotAvailable, requestedExpiration,
    eventDates]);
  // Every load reads the spot at the moment it starts; a reload in session
  // therefore uses the current stream price, not the one from the first load.
  // A chain from a closed session is priced at that session's close, which
  // the quote carries, so a pre-market print does not move it.
  const surfaceRequest = useCallback((force: boolean, signal: AbortSignal): SurfaceLoadRequest => {
    const instrument = target?.instrument;
    return {
      instrument: { symbol: target?.effectiveTicker ?? symbol!, exchange: target?.effectiveExchange ?? "",
        brokerId: instrument?.brokerId, brokerInstanceId: instrument?.brokerInstanceId, instrument },
      spot: quoteRef.current?.price ?? 0, spotAsOf: spotAsOfRef.current, quote: quoteRef.current, limit, forceRefresh: force, signal,
      requiredExpiries: expirationRef.current == null ? [] : [expirationRef.current], eventDates,
      settings: { ...DEFAULT_SURFACE_SETTINGS, ivSource, priceSide, maxRelativeSpread: Number(spread), maxStaleSessions: Number(age) },
    };
  // Stable quote reference prevents every streaming tick from restarting all expiry requests.
  }, [requestKey]);
  const request = useCallback(async (force: boolean, signal: AbortSignal) => (
    loadVolatilitySurface({ ...surfaceRequest(force, signal),
      onSnapshot: (snapshot) => { if (!signal.aborted) setPartial({ key: requestKey, snapshot }); } })
  ), [surfaceRequest]);
  const surfaceKey = scope && providerId && symbol ? { key: ["vol-surface", scope, providerId, target?.cacheKey,
    symbol, limit, ivSource, priceSide, spread, age, requestedExpiration, eventDates] } : null;
  const resource = useAsyncResource(symbol && !historyDate && !coverageTitle ? request : null, {
    savedCopy: surfaceKey,
    deferLoad: !spotAvailable,
  });
  // A live reload replaces the whole surface once it is complete: the sheet
  // never collapses to the first few expiries while the rest reload.
  const [live, setLive] = useState<{ key: string; snapshot: SurfaceSnapshot; at: number } | null>(null);
  const liveController = useRef<AbortController | null>(null);
  const settledRef = useRef<SurfaceSnapshot | null | undefined>(null);
  const liveDependencies = useMemo(() => withReusedYieldCurve(createSurfaceDependencies()), []);
  const reloadLive = useCallback(async () => {
    const coordinator = getSharedMarketDataCoordinator();
    const instrument = target?.instrument;
    const chainInstrument = { symbol: target?.effectiveTicker ?? symbol!, exchange: target?.effectiveExchange ?? "",
      brokerId: instrument?.brokerId, brokerInstanceId: instrument?.brokerInstanceId, instrument };
    const shown = settledRef.current;
    const expiries = shown?.expiries.map((entry) => entry.expiration) ?? [];
    const freshChain = coordinator != null && expiries.length > 0 && expiries.every((expiration) => {
      const entry = coordinator.getOptionsEntry({ instrument: chainInstrument, expirationDate: expiration });
      return hasFreshReadyEntry(entry, SURFACE_LIVE_RELOAD_MS);
    });
    if (freshChain) return;
    liveController.current?.abort();
    const abort = new AbortController();
    liveController.current = abort;
    const snapshot = await loadVolatilitySurface({ ...surfaceRequest(true, abort.signal),
      // Each expiry is fitted as its chain arrives, never all together at the end.
      onSnapshot: () => {} }, liveDependencies);
    if (!abort.signal.aborted) {
      setLive({ key: requestKey, snapshot, at: Date.now() });
      if (surfaceKey && snapshot.loaded > 0 && snapshot.savedAt == null) writeSavedCopy(surfaceKey, snapshot);
    }
  }, [surfaceRequest, liveDependencies, symbol, target, scope, providerId]);
  useEffect(() => () => liveController.current?.abort(), [reloadLive]);
  const liveReload = live?.key === requestKey && (resource.updatedAt == null || live.at > resource.updatedAt) ? live.snapshot : null;
  const settledSnapshot = liveReload ?? resource.data;
  settledRef.current = settledSnapshot;
  // Stored close surfaces and IV rank come from the Cloud IV history of the underlying.
  const datesLoader = useCallback(async () => (await loadSurfaceDates(underlying)).dates, [underlying]);
  const dates = useAsyncResource(underlying && !coverageTitle ? datesLoader : null, {
    savedCopy: scope ? { key: ["surface-dates", scope, underlying, target?.effectiveExchange] } : null,
  });
  // A symbol with no current price, or no option chain at all, says what became of it when something
  // did, as `quote` says it: TWTR stopped trading, FB is a fund now and Meta trades as META.
  const noChain = !historyDate && !!quote && (!spotAvailable
    || (!!resource.data && !resource.loading && resource.data.catalogue.length === 0));
  const fateExchange = target?.effectiveExchange ?? "";
  const fateLoader = useCallback(async () => (await getSharedMarketDataCoordinator()
    ?.loadListingFate({ symbol: underlying, exchange: fateExchange }))?.note ?? null, [underlying, fateExchange]);
  // A coin nothing lists options on (SOL-USD) says which coins have them, an FX pair which funds stand in, and a
  // listing whose venue lists options Gloom does not serve (0700 on HKEX) what Gloom does serve.
  const coinNote = underlying && isCoinWithoutOptions(underlying)
    ? `${optionsUnavailableTitle(parsePublicTickerKey(underlying).symbol)} ${COIN_OPTIONS_HINT}`
    : coverageTitle
      ? `${coverageTitle} ${optionsUnavailableHint(underlying, exchange)}`
      : underlying ? fxVolatilityNote(underlying, target?.effectiveExchange) : null;
  const fateNote = useAsyncResource(underlying && noChain && !coinNote ? fateLoader : null).data ?? coinNote;
  const ivRank = useIvRank(!coverageTitle ? underlying || null : null);
  // A coin's options (BTC-USD, ETH-USD) come with Deribit's volatility index.
  const coin = dvolCurrency(underlying);
  const dvolLoader = useCallback(async () => loadDvol(coin!), [coin]);
  const dvol = useAsyncResource<CloudResource<DvolPayload>>(coin ? dvolLoader : null, {
    savedCopy: scope ? { key: ["dvol", scope, coin] } : null,
  });
  useAutoRefresh(dvol.updatedAt, dvol.load, { intervalMs: coin ? DVOL_REFRESH_MS : null });
  const incremental = partial?.key === requestKey ? partial.snapshot : null;
  const liveSnapshot = liveReload ?? (incremental && (!resource.data || (!resource.refreshing && incremental.loaded > 0)) ? incremental : resource.data);
  // Outside regular hours the delayed chain publishes zero bids, so nothing is two-sided.
  // Judged on the last complete load, so a refresh in progress does not flip the view.
  const liveQuotes = surfaceQuoteCoverage(settledSnapshot);
  const liveEmpty = liveQuotes.empty && surfaceQuoteCoverage(liveSnapshot).points === 0;
  // Outside the US options session a chain with no expiry fitted says what its quotes did (VNDA's, FXE's before
  // the open, did not pass cleaning) and when options reopen, beside IV30 at the last close. A coin's options
  // trade around the clock.
  const sessionInstrument = useMemo(() => ({
    symbol: underlying,
    exchange: target?.effectiveExchange,
    instrumentType: financials?.quote?.instrumentType ?? financials?.quoteMetadata?.instrumentType,
  }), [underlying, target?.effectiveExchange, financials?.quote?.instrumentType, financials?.quoteMetadata?.instrumentType]);
  const optionsOpen = useOptionsSessionOpen(!!symbol && !historyDate && !coin, sessionInstrument);
  const closedUnfitted = !coin && !optionsOpen && liveQuotes.settled && liveQuotes.expiries > 0 && !liveQuotes.fitted;
  const noLiveSurface = liveEmpty || closedUnfitted;
  // With no clean live quote, the latest stored close stands in until the chain reopens.
  const fallbackDate = !historyDate && noLiveSurface ? dates.data?.[0] ?? null : null;
  // The underlying streams even when no other pane watches it, so each
  // reload is fitted at the current price. The spot is only sampled at each
  // reload, so the slow off-screen cadence is enough and spares re-renders.
  const liveStreaming = useLiveStreamingSetting();
  const underlyingQuoteTarget = target?.isOptionTicker
    ? target.effectiveTicker ? { symbol: target.effectiveTicker, exchange: target.effectiveExchange, route: "provider" as const } : null
    : quoteSubscriptionTargetFromTicker(ticker, symbol, "provider");
  useQuoteUpdates(underlyingQuoteTarget && !historyDate ? [{
    ...underlyingQuoteTarget, surface: "options", visible: false, selected: false, weight: 90,
  }] : [], { liveStreaming });
  // A real-time surface reloads every 15 seconds in the regular session while
  // visible; the upstream chain cache dedupes the requests across users. A
  // delayed surface keeps the configured refresh.
  const realtimeSurface = !!settledSnapshot?.expiries.some((entry) => entry.dataSource === "live" || entry.realtimeEligible === true);
  const liveRefresh = useLiveSessionRefresh(reloadLive, SURFACE_LIVE_RELOAD_MS,
    !!symbol && !coverageTitle && spotAvailable && !historyDate && !fallbackDate && liveStreaming && realtimeSurface && !resource.loading,
    resource.updatedAt, sessionInstrument);
  const liveActive = liveRefresh.live;
  useAutoRefresh(resource.updatedAt, liveActive ? noRefresh : resource.load);
  const shownDate = historyDate ?? fallbackDate;
  const storedLoader = useCallback(async () => storedSurfaceSnapshot(await loadStoredSurface(underlying, shownDate!)), [underlying, shownDate]);
  const stored = useAsyncResource(underlying && shownDate && !coverageTitle ? storedLoader : null, {
    savedCopy: scope ? { key: ["stored-surface", scope, underlying, target?.effectiveExchange, shownDate] } : null,
  });
  const active = shownDate ? stored : resource;
  const snapshot: DatedSurfaceSnapshot | null | undefined = coverageTitle ? null : shownDate ? stored.data : liveSnapshot;
  // IV30 and its rank rate the latest stored close, so they sit beside the live surface only.
  const ivStats: StatItem[] = ivRank && snapshot && !snapshot.stored ? [
    { id: "iv30", label: "IV30", value: `${(ivRank.value * 100).toFixed(1)}%`, detail: `${formatDay(ivRank.date, "no-year")} close` },
    { id: "ivr", label: "IV rank", value: wholeNumber(ivRank.rank) },
    { id: "ivp", label: "IV pctl", value: wholeNumber(ivRank.percentile) },
  ] : coin && snapshot && !snapshot.stored ? dvolStats(dvol.data?.payload, surfaceThirtyDayAtm(snapshot)) : [];
  // A stored close is read on its own day, not around the releases still to come.
  // A release that has come out since the dates were read drops at the next surface it is read against.
  const eventReadings = useMemo(() => surfaceEvents.data && snapshot && !snapshot.stored
    ? surfaceEventReadings(snapshot.expiries, snapshot.catalogue,
      surfaceEvents.data.events.filter((event) => event.date >= releaseSearchDay(event.kind, Date.now()))) : [], [surfaceEvents.data, snapshot]);
  const tableHeight = Math.max(3, height - chromeBarRows(nativePaneChrome) - tabRows - statGridRows(ivStats, width));
  const bitmapAvailable = !!useStaticChartBitmapSize(width, tableHeight);
  // A typed date (`--expiration 2027-01-15`) is that day's UTC midnight; the
  // catalogue may stamp the same expiry later in the day.
  const pinned = expiration == null || !snapshot ? expiration : findListedExpiry(expiration, snapshot.catalogue) ?? expiration;
  useEffect(() => {
    // Existing slices only change selection. A new pin causes one load and then
    // remains in the request identity after its partial snapshots arrive.
    if (pinned == null || pinned === requestedExpiration || resource.loading || !snapshot
      || snapshot.expiries.some((entry) => entry.expiration === pinned)
      || !snapshot.catalogue.includes(pinned)) return;
    setRequestedExpiration(pinned);
  }, [pinned, requestedExpiration, resource.loading, snapshot]);
  const grid = useMemo(() => snapshot ? buildSurfaceGrid(snapshot, { axis, tenors }) : null, [axis, snapshot, tenors]);
  // Delta columns give every expiry the same quoted wing span, so the 3D
  // surface is a full sheet; moneyness keeps each row within 2.5 ATM sigmas.
  // A reload over the same expiries keeps the rows it drew, so the sheet morphs.
  const sheetAxes = useRef<SurfaceSheetAxes | null>(null);
  const sheet = useMemo(() => {
    if (!snapshot) return null;
    const next = stableSurfaceSheet(snapshot, sheetAxes.current);
    if (next.axes) sheetAxes.current = next.axes;
    return next;
  }, [snapshot]);
  // Constant maturities, interpolated in total variance, keep a near-dated
  // event from folding the sheet into walls between listed weeklies.
  const sheetTenors = sheet && deltaSurface ? sheet.tenors : null;
  const denseGrid = useMemo(() => !sheet ? null : deltaSurface
    ? { ...buildSurfaceGrid(sheet.snapshot, sheetTenors
      ? { axis: "delta", tenors: "fixed", fixedTenors: sheetTenors, coordinates: SURFACE_3D_DELTAS }
      : { axis: "delta", tenors: "listed", coordinates: SURFACE_3D_DELTAS }), axis: "delta" as const }
    : { ...windowSurfaceGrid(buildSurfaceGrid(sheet.snapshot, { axis: "forward", tenors: "listed",
      coordinates: Array.from({ length: 41 }, (_, i) => 0.8 + i * 0.01) }), sheet.snapshot), axis: "moneyness" as const }, [sheet, deltaSurface, sheetTenors]);
  // Sheet rows may be constant maturities: pair them with the nearest listed expiry.
  const nearestRow = (years: number | undefined) => years == null || !denseGrid?.tenors.length ? -1
    : denseGrid.tenors.reduce((best, value, index) => Math.abs(value - years) < Math.abs(denseGrid.tenors[best]! - years) ? index : best, 0);
  const selectedExpiry = snapshot ? selectSurfaceExpiry(snapshot, expiration) : null;
  // Another date loads under the query bar, which keeps the last surface's expiries until it answers.
  const lastShown = useRef<{ underlying: string; snapshot: DatedSurfaceSnapshot } | null>(null);
  if (snapshot) lastShown.current = { underlying, snapshot };
  const barSnapshot = snapshot ?? (lastShown.current?.underlying === underlying ? lastShown.current.snapshot : null);
  const barExpiry = barSnapshot ? selectSurfaceExpiry(barSnapshot, expiration) : null;
  const openChain = useCallback(() => {
    if (!snapshot) return;
    const selected = pinned ?? selectedExpiry?.expiration;
    createPaneFromTemplate("options-pane", { symbol: symbol ?? snapshot.symbol, ticker, instrument: target?.instrument,
      ...(ticker ? { listing: { name: ticker.metadata.name, exchange: ticker.metadata.exchange,
        currency: ticker.metadata.currency, type: ticker.metadata.assetCategory ?? "STK" } } : {}),
      values: selected == null ? {} : { expiration: String(selected) },
    });
  }, [createPaneFromTemplate, pinned, selectedExpiry?.expiration, snapshot?.symbol, symbol, ticker, target?.instrument]);
  useVolSurfaceEvidence({ snapshot, view: activeTab, grid: activeTab === "surface" && bitmapAvailable ? denseGrid : grid,
    selectedExpiry, loading: active.loading, bitmapAvailable, axis: activeTab === "surface" && bitmapAvailable ? (deltaSurface ? "delta" : "forward") : axis,
    tenors: activeTab === "surface" && bitmapAvailable ? "listed" : tenors, overlaySmiles });
  const tableSelectedRow = grid?.rows.find((row) => tenors === "fixed"
    ? row.years === (fixedYears ?? grid.rows[0]?.years) : row.expiration === selectedExpiry?.expiration) ?? null;
  const nearestIndex = (row: SurfaceGridRow | null, value: number) => row?.cells.reduce((best, cell, index) =>
    Math.abs(cell.coordinate - value) < Math.abs(row.cells[best]!.coordinate - value) ? index : best, 0) ?? 0;
  const denseSelectedRow = denseGrid?.rows[nearestRow(selectedExpiry?.years)] ?? null;
  const selectedRow = activeTab === "surface" && bitmapAvailable ? denseSelectedRow : tableSelectedRow;
  const cellIndex = nearestIndex(selectedRow, activeTab === "surface" && bitmapAvailable ? surfaceCoordinate : coordinate);
  const tableCellIndex = nearestIndex(tableSelectedRow, coordinate);
  const selectedCell = selectedRow?.cells[cellIndex];
  const canLoadMore = !shownDate && !!snapshot && snapshot.requested < snapshot.catalogue.length && !resource.loading;
  const loadMore = useCallback(() => { if (canLoadMore) setLimit((current) => current + 12); }, [canLoadMore, setLimit]);
  const scrollRef = useRef<ScrollBoxRenderable | null>(null);
  const onScroll = useTableLoadMore(scrollRef, canLoadMore, loadMore);
  const onSelectRow = (row: SurfaceGridRow) => {
    if (row.expiration != null) setExpiration(row.expiration);
    else setFixedYears(row.years);
  };
  const openPricer = () => {
    if (!snapshot || !selectedCell?.volatility || !selectedCell.strike || !selectedRow) return;
    // A listed expiry's row counts its years from the quotes' time; the calculator says so, with the spot's stamp.
    const valuedAt = surfaceRowValuationTime(selectedRow);
    const params = buildOptionCalcParams({ symbol: snapshot.symbol, spot: snapshot.spot,
      strike: selectedCell.strike, volatility: selectedCell.volatility, side: selectedCell.point?.side ?? "call",
      expiration: selectedRow.expiration, rate: selectedRow.rate, dividendYield: selectedRow.dividendYield,
      marketPrice: selectedCell.point?.strike === selectedCell.strike ? selectedCell.point.price : undefined,
      ...(valuedAt != null ? { valuation: { at: valuedAt, spot: snapshot.spot, spotLabel: surfaceSpotBasisLabel(snapshot) } } : {}) });
    params.days = String(selectedRow.years * 365);
    if (selectedRow.rate != null) params.rate = String(selectedRow.rate);
    if (selectedRow.dividendYield != null) params.dividendYield = String(selectedRow.dividendYield);
    createPaneFromTemplate(OPTIONS_CALCULATOR_TEMPLATE_ID, { values: params });
  };
  const cycleTab = () => setActiveTab(TABS[(TABS.findIndex((tab) => tab.value === activeTab) + 1) % TABS.length]!.value);
  const nextExpiry = (direction: number) => {
    if (!snapshot?.expiries.length) return;
    const index = snapshot.expiries.findIndex((entry) => entry.expiration === selectedExpiry?.expiration);
    const next = snapshot.expiries[Math.max(0, Math.min(snapshot.expiries.length - 1, index + direction))];
    if (next) setExpiration(next.expiration);
  };
  const storedDates = dates.data ?? [];
  const toggleHistory = () => setHistoryDate(historyDate ? null : storedDates[0] ?? null);
  /** Dates run newest first: a positive step goes back in time; stepping past the newest returns to live. */
  const stepHistory = (step: number) => {
    const index = storedDates.indexOf(historyDate ?? "");
    const next = index + step;
    setHistoryDate(next < 0 ? null : storedDates[Math.min(storedDates.length - 1, next)] ?? historyDate);
  };
  const stepTab = (direction: -1 | 1) => {
    const index = TABS.findIndex((tab) => tab.value === activeTab);
    const next = TABS[Math.max(0, Math.min(TABS.length - 1, index + direction))];
    if (next && next.value !== activeTab) setActiveTab(next.value);
  };
  const surface3d = activeTab === "surface" && bitmapAvailable;
  /** Moves the priced point across the 3D sheet's strikes or deltas, as a click on the sheet does. */
  const stepSurfacePoint = (direction: -1 | 1) => {
    const values = denseGrid?.moneyness ?? [];
    if (!values.length) return;
    const index = values.reduce((best, value, i) =>
      Math.abs(value - surfaceCoordinate) < Math.abs(values[best]! - surfaceCoordinate) ? i : best, 0);
    const next = values[Math.max(0, Math.min(values.length - 1, index + direction))];
    if (next != null) setSurfaceCoordinate(next);
  };
  const zoomCamera = (factor: number) => setCamera((value) => zoomSurface3DCamera(value, factor));
  const bindings = useKeybindings();
  const handleKey = (event: DataTableKeyEvent): boolean => {
    const step = itemNavigationStep(bindings, event);
    if (!step && (event.ctrl || event.meta || event.alt)) return false;
    const key = event.name;
    // History steps with < and > (footer hints); "." stays the pane menu.
    if (step) nextExpiry(step);
    else if (surface3d && event.shift && (key === "left" || key === "right")) stepSurfacePoint(key === "left" ? -1 : 1);
    else if (key === "r") { active.reload(); dates.reload(); }
    else if (key === "v") cycleTab();
    else if (key === "t") toggleHistory();
    else if (key === "p") openPricer();
    else if (key === "m" && canLoadMore) loadMore();
    else if (key === "c" && snapshot) openChain();
    else if (key === "d" && surface3d) setSurfaceAxis(deltaSurface ? "moneyness" : "delta");
    else if (activeTab === "table" && (key === "h" || key === "l")) stepTab(key === "h" ? -1 : 1);
    else if (surface3d && ["left", "right", "up", "down", "h", "j", "k", "l", "+", "=", "-", "0"].includes(key ?? "")) {
      setCamera((value) => key === "0" ? DEFAULT_SURFACE3D_CAMERA : ["+", "=", "-"].includes(key!)
        ? zoomSurface3DCamera(value, key === "-" ? 1 / 1.08 : 1.08)
        : rotateSurface3DCamera(value, ["left", "h"].includes(key!) ? -0.1 : ["right", "l"].includes(key!) ? 0.1 : 0,
          ["up", "k"].includes(key!) ? 0.07 : ["down", "j"].includes(key!) ? -0.07 : 0));
    } else if ((activeTab === "table" || activeTab === "surface" && !bitmapAvailable) && ["left", "right"].includes(key ?? "") && selectedRow) {
      const next = selectedRow.cells[Math.max(0, Math.min(selectedRow.cells.length - 1, cellIndex + (key === "right" ? 1 : -1)))];
      if (next) setCoordinate(next.coordinate);
    } else return false;
    event.preventDefault?.(); event.stopPropagation?.(); return true;
  };
  useShortcut((event) => { if (focused && !["table", "skew", "forwards"].includes(activeTab) && !(activeTab === "surface" && !bitmapAvailable)) handleKey(event); });
  const failures = snapshot?.failures.map((failure) => `${failure.expiration ? expiryLabel(failure.expiration) : "Catalogue"}: ${failure.message}`) ?? [];
  // Each expiry warning is listed once with the expiries carrying it; the snapshot list repeats those, so only
  // its surface-wide lines (calendar arbitrage) are kept.
  const expiryWarnings = new Map<string, number[]>();
  for (const entry of snapshot?.expiries ?? []) {
    for (const warning of entry.warnings) expiryWarnings.set(warning, [...expiryWarnings.get(warning) ?? [], entry.expiration]);
  }
  const blankGridNotices = snapshot && grid && (activeTab === "surface" || activeTab === "table")
    ? blankGridExpiryNotes(snapshot, grid, axis).map(({ expiration, warning }) => `${expiryLabel(expiration)}: ${warning}`)
    : [];
  const notices = fateNote ? [] : [...(snapshot?.warnings ?? []).filter((warning) => !expiryWarnings.has(warning)), ...failures,
    ...blankGridNotices,
    ...(activeTab === "surface" && sheet?.omitted.length ? [`3D sheet omits ${sheet.omitted.map((entry) => expiryLabel(entry.expiration)).join(", ")}: smile fit fell back to interpolation (shown in Table)`] : []),
    ...[...expiryWarnings].map(([warning, expirations]) => `${expirations.length > 1 && expirations.length === snapshot?.expiries.length
      ? "All expiries" : expirations.map(expiryLabel).join(", ")}: ${warning}`),
    ...(!spotAvailable && symbol && !historyDate ? [STALE_UNDERLYING] : []),
    ...(historyDate && !stored.loading && !stored.data && !stored.error ? [`No stored ${underlying} surface for ${formatDay(historyDate)}`] : []),
    // The stored close stands in for quotes that did not pass cleaning; outside the session, so does when options reopen.
    ...(fallbackDate ? [`${uncleanSurfaceTitle(liveQuotes)}; showing the ${formatDay(fallbackDate)} close.${closedUnfitted
      ? ` ${optionsClosedText(usOptionsReopen(Date.now(), sessionInstrument) ?? { at: null })}` : ""}`] : []),
    ...(pinned != null && snapshot && !resource.loading && !snapshot.catalogue.includes(pinned)
      && !snapshot.failures.some((failure) => failure.expiration === pinned)
      ? [`${expiryLabel(pinned)}: ${unlistedExpiryText(pinned, snapshot.catalogue)}`] : []),
    ...(active.error ? [active.error] : []), ...(liveRefresh.error ? [liveRefresh.error] : [])];
  const spotBasis = snapshot && !snapshot.stored ? surfaceSpotBasisLabel(snapshot) : null;
  const surfaceClosed = !coin && !optionsOpen;
  // What the quotes are and when they were observed; a reload moves the time.
  const freshness = !snapshot || snapshot.stored ? null
    : active.savedAt == null ? surfaceFreshnessLabel(snapshot, CLOUD_QUOTE_DELAY_MINUTES, { closed: surfaceClosed }) : null;
  // A stored close, picked or standing in while the chain is closed, is dated by its session wherever the pane is read:
  // its footer, `fn OVDV --date` and a capture's status line all say it, never the live quote of the underlying.
  const storedDate = snapshot?.stored?.sessionDate ?? null;
  const storedSource = useShownObservationFooter(storedDate ? { freshness: storedSurfaceFreshness(storedDate), options: { date: storedDate } } : null);
  // A live chain is dated by the oldest quote the view shows, as its report is: the oldest loaded expiry's, the smile's
  // own expiry's.
  const liveFeed = snapshot && !snapshot.stored
    ? surfaceFeedFreshness(activeTab === "smile" && selectedExpiry ? { expiries: [selectedExpiry] } : snapshot,
      CLOUD_QUOTE_DELAY_MINUTES, coin ? undefined : sessionInstrument) : null;
  useRemoteUiNode(liveFeed ? { role: "report-freshness", label: "Surface freshness", getMetadata: () => ({ ...liveFeed }) } : null);
  // The cell under the cursor on the views that have one: the quoted contract it came from, or the fitted value.
  const selectionStatus = !snapshot?.expiries.length || !["surface", "table", "smile"].includes(activeTab) ? null
    : selectedCell?.point
      ? `nearest ${selectedCell.point.contract.contractSymbol} · mid ${formatPrice(selectedCell.point.mid)} · spread ${formatPrice(selectedCell.point.spread)} · OI ${selectedCell.point.openInterest ?? MISSING_VALUE} · residual ${formatIv(selectedCell.fitResidual)}`
      : selectedCell?.volatility != null
        ? `${formatDay(selectedRow?.label)} · K ${selectedCell.strike == null ? MISSING_VALUE : formatStrikeLabel(selectedCell.strike)} · fitted IV ${formatIv(selectedCell.volatility)}`
        : "no usable quote here";
  usePaneNoticeFooter({ registrationId: "ovdv-notices", notices: [...new Set(notices)], focused,
    states: [STALE_UNDERLYING, active.error, liveRefresh.error] });
  const savedAts = [snapshot && !snapshot.stored ? snapshot.savedAt : undefined, ivStats.length && coin ? dvol.data?.savedAt : undefined]
    .filter((at): at is number => at != null);
  const savedAt = savedAts.length ? Math.min(...savedAts) : null;
  usePaneFooter("ovdv", () => ({
    info: [
      ...(active.loading ? [{ id: "loading", progress: true, parts: [{ text: snapshot && snapshot.loaded < snapshot.requested
        ? `loading ${snapshot.loaded}/${snapshot.requested} expiries` : "loading", tone: "muted" as const }] }] : []),
      ...(storedSource ? [storedSource] : freshness ? splitDelayedStatus({
        id: "source",
        parts: [{ text: freshness, tone: "muted" }],
        ...(surfaceClosed && freshness.includes("markets closed · ") ? {
          variants: [[{ text: freshness.replace(/^[^·]*· /, "").replace(/, /, " ").replace("markets closed · as of ", "closed · "), tone: "muted" as const }]],
        } : {}),
      }) : []),
      // Chains (and a coin's DVOL) kept from an earlier load say when they were saved; anything else old says stale.
      ...(savedAt != null ? [savedCopyFooterSegment("saved-copy", savedAt, Date.now(), active.loading)]
        : snapshot?.expiries.some((entry) => entry.stale) ? [{ id: "stale", notice: t("Some expiries on this surface are out of date."), parts: [{ text: "stale", tone: "warning" as const }] }] : []),
      ...(selectedExpiry?.fit && activeTab === "smile" ? [{ id: "fit", parts: [{ text: `${selectedExpiry.fit.method} · RMSE ${(selectedExpiry.fit.residual * 100).toFixed(3)} vol pts`, tone: "muted" as const }] }] : []),
      ...(selectionStatus ? [{ id: "selection", parts: [{ text: selectionStatus, tone: "muted" as const }] }] : []),
    ],
    hints: [
      { id: "view", key: "v", label: "iew", onPress: cycleTab },
      ...(snapshot ? [{ id: "chain", key: "c", label: "hain", onPress: openChain }] : []),
      ...(selectedCell?.volatility ? [{ id: "pricer", key: "p", label: "rice", onPress: openPricer }] : []),
      ...(canLoadMore ? [{ id: "more", key: "m", label: "ore expiries", onPress: loadMore }] : []),
      ...(activeTab === "surface" && bitmapAvailable && snapshot?.expiries.length ? [
        // The readout beside the selected point follows the pointer; the pane menu lists the Shift+arrow steps.
        { id: "point", key: "Shift+←→", label: " or hover/click: values", title: "Point Values" },
        { id: "axis", key: "d", label: deltaSurface ? "moneyness axis" : "delta axis", title: deltaSurface ? "Moneyness Axis" : "Delta Axis", onPress: () => setSurfaceAxis(deltaSurface ? "moneyness" : "delta") },
        { id: "reset", key: "0", label: "reset view", onPress: () => setCamera(DEFAULT_SURFACE3D_CAMERA) }] : []),
      ...(storedDates.length ? [{ id: "history", key: "t", label: historyDate ? (surfaceClosed ? " last close" : " live") : " stored dates", onPress: toggleHistory }] : []),
      // Dates run newest first, so older is a step forward in the list.
      ...(historyDate ? [
        { id: "older", key: "<", label: "older", title: "Older Stored Date", onPress: () => stepHistory(1) },
        { id: "newer", key: ">", label: "newer", title: "Newer Stored Date", onPress: () => stepHistory(-1) }] : []),
    ],
  }), [snapshot, freshness, storedSource, active.loading, historyDate, storedDates, selectedExpiry, activeTab, selectedCell, canLoadMore, camera, bitmapAvailable, selectionStatus, openChain, deltaSurface, savedAt, surfaceClosed]);
  // Keys that move the selection without a footer hint of their own, listed in
  // the pane menu with their keys.
  const menuActions = useRef({ nextExpiry, stepSurfacePoint, zoomCamera });
  menuActions.current = { nextExpiry, stepSurfacePoint, zoomCamera };
  const expiryCount = snapshot?.expiries.length ?? 0;
  usePaneMenuItems("ovdv-keys", () => [
    ...(expiryCount > 1 ? [
      { id: "expiry-previous", label: "Previous Expiry", accelerator: navigationKeyLabel(bindings, "prev-item"), onSelect: () => menuActions.current.nextExpiry(-1) },
      { id: "expiry-next", label: "Next Expiry", accelerator: navigationKeyLabel(bindings, "next-item"), onSelect: () => menuActions.current.nextExpiry(1) },
    ] : []),
    ...(surface3d && denseGrid?.moneyness.length ? [
      { id: "point-left", label: "Move Selection Left", accelerator: "Shift+Left", onSelect: () => menuActions.current.stepSurfacePoint(-1) },
      { id: "point-right", label: "Move Selection Right", accelerator: "Shift+Right", onSelect: () => menuActions.current.stepSurfacePoint(1) },
      { id: "zoom-in", label: "Zoom In", accelerator: "+", onSelect: () => menuActions.current.zoomCamera(1.08) },
      { id: "zoom-out", label: "Zoom Out", accelerator: "-", onSelect: () => menuActions.current.zoomCamera(1 / 1.08) },
    ] : []),
  ], [bindings, expiryCount, surface3d, !!denseGrid?.moneyness.length]);
  const exportMetadata = () => [["method", ...(snapshot?.stored ? ["recomputed", "mid", `stored close ${snapshot.stored.sessionDate}`, snapshot.stored.capturedAt] : [ivSource, priceSide])], ["filters", JSON.stringify(snapshot?.settings)],
    ["underlying", snapshot?.symbol, snapshot?.spot], ["rate source", "Treasury", snapshot?.rateAsOf],
    ["warnings", ...notices], ...(snapshot?.expiries.map((expiry) => ["expiry", expiryStamp(expiry.expiration), expiry.asOf,
      expiry.fit?.method, expiry.fit?.residual, expiry.rateMethod, JSON.stringify(expiry.filterCounts)]) ?? [])];
  // Sized to the labels and IVs they hold (the table keeps each header whole), so a narrow pane shows more of the smile.
  const cellWidth = Math.max(1, ...(grid?.rows ?? []).flatMap((row) => row.cells.map((cell) => formatIv(cell.volatility).length)));
  const columns: DataTableColumn[] = [{ id: "tenor", label: "Expiry / tenor", align: "left",
    width: Math.max(1, ...(grid?.rows ?? []).map((row) => surfaceTenorCell(row).text.length)) },
    ...(grid?.rows[0]?.cells.map((cell, index) => ({ id: String(index), width: cellWidth, align: "right" as const,
      label: surfaceCoordinateLabel(axis, cell.coordinate, index) })) ?? [])];
  const sortedRows = [...(grid?.rows ?? [])].sort((a, b) => {
    const delta = sort.columnId === "tenor" ? a.years - b.years : (a.cells[Number(sort.columnId)]?.volatility ?? -1) - (b.cells[Number(sort.columnId)]?.volatility ?? -1);
    return sort.direction === "asc" ? delta : -delta;
  });
  const table = <DataTableView<SurfaceGridRow> focused={focused} rootWidth={width} rootHeight={tableHeight}
    // Moneyness or delta in order across the tenors: the surface's axis.
    columns={columns} columnReorder={false} items={sortedRows} getItemKey={(row) => row.label} scrollRef={scrollRef} onBodyScrollActivity={onScroll}
    sortColumnId={sort.columnId} sortDirection={sort.direction} onHeaderClick={(id) => setSort((current) => nextHeaderSort(current, id))}
    selection={{ kind: "id", selectedId: tableSelectedRow?.label ?? null, getId: (row) => row.label, onChange: (_id, row) => onSelectRow(row) }}
    onActivate={onSelectRow} onRootKeyDown={handleKey} getExportMetadata={exportMetadata} freezeFirstColumn
    // The selected strike's column (ATM until one is picked) sits mid-table, where a narrow pane would otherwise show 80% to 95%.
    revealColumnId={String(tableCellIndex)}
    renderCell={(row, column) => {
      if (column.id === "tenor") return { ...surfaceTenorCell(row), color: colors.textDim };
      const index = Number(column.id), cell = row.cells[index]!;
      const chosen = row.label === tableSelectedRow?.label && index === tableCellIndex;
      return { text: formatIv(cell.volatility), color: chosen ? (selectionFill.lit ? colors.selectedText : selectionFill.ink(colors.textBright)) : colors.textBright,
        backgroundColor: chosen ? selectionFill.bg : cell.volatility == null ? colors.bg : blendHex(colors.bg, cell.volatility > 0.5 ? colors.warning : colors.positive, Math.min(0.48, 0.08 + cell.volatility * 0.5)),
        onMouseDown: () => { onSelectRow(row); setCoordinate(cell.coordinate); } };
    }} emptyStateTitle="No volatility observations." />;
  // With no clean quote and no stored close to stand in, the pane leads with the quotes: what failed the cleaning,
  // that this name has no stored close, then when options reopen. It promises no surface at the open.
  const reopen = !shownDate && closedUnfitted ? usOptionsReopen(Date.now(), sessionInstrument) : null;
  const noStoredClose = !dates.loading && !dates.error && dates.data?.length === 0;
  const content = !shownDate && noLiveSurface ? <EmptyState title={`${uncleanSurfaceTitle(liveQuotes)}.`}
    message={[uncleanSurfaceDetail(liveQuotes), noStoredClose ? `No stored close for ${underlying}.` : null,
      reopen ? optionsClosedText(reopen) : null].filter(Boolean).join(" ")} />
    : activeTab === "surface" && denseGrid ? <VolatilitySurface width={width} height={tableHeight}
    grid={denseGrid} camera={camera} onCameraChange={setCamera} selected={{
      tenorIndex: nearestRow(selectedExpiry?.years),
      moneynessIndex: denseGrid.moneyness.reduce((best, value, index) =>
        Math.abs(value - surfaceCoordinate) < Math.abs(denseGrid.moneyness[best]! - surfaceCoordinate) ? index : best, 0),
    }} onSelect={(selection) => {
      const years = denseGrid.tenors[selection.tenorIndex];
      const expiry = years == null ? undefined : snapshot?.expiries.filter((entry) => entry.points.length)
        .reduce<SurfaceExpiry | undefined>((best, entry) => !best || Math.abs(entry.years - years) < Math.abs(best.years - years) ? entry : best, undefined);
      if (expiry) setExpiration(expiry.expiration);
      setSurfaceCoordinate(denseGrid.moneyness[selection.moneynessIndex] ?? (deltaSurface ? 0 : 1));
    }} fallback={table} loading={active.loading} meshAvailable={bitmapAvailable} /> : activeTab === "smile" && snapshot ? <SmileChart snapshot={snapshot} expiry={selectedExpiry}
      overlay={overlaySmiles} axis={axis} width={width} height={tableHeight} focused={focused} />
      : activeTab === "term" && snapshot ? <TermChart snapshot={snapshot} axis={axis} width={width} height={tableHeight} focused={focused} events={eventReadings}
        historyFailed={!!surfaceEvents.data?.historyError} />
      : ["skew", "forwards"].includes(activeTab) && snapshot ? <ExpiryTable snapshot={snapshot} selected={selectedExpiry}
        onSelect={(entry) => setExpiration(entry.expiration)} forwards={activeTab === "forwards"} width={width} height={tableHeight}
        focused={focused} onKey={handleKey} metadata={exportMetadata} /> : table;
  const tableShown = activeTab === "table" && !!symbol && !!snapshot && !(!shownDate && noLiveSurface);
  useEffect(() => setTableOnScreen(tableShown), [tableShown]);
  return <Box flexDirection="column" width={width} overflow="hidden" {...(nativePaneChrome ? FILL_REST : { height })}>
    {tabStrip}
    {!symbol ? <EmptyState title="Choose an underlying ticker." /> : <>
      {barSnapshot ? <QueryBar width={width}
        filters={[
          { id: "expiry", label: "Expiry", value: String(pinned ?? barExpiry?.expiration ?? ""),
            options: barSnapshot.catalogue.map((value) => ({ value: String(value), label: expiryLabel(value) })),
            onChange: (value: string) => setExpiration(Number(value)) },
          ...(storedDates.length ? [{ id: "date", label: "Date", value: shownDate ?? "", defaultValue: "",
            options: [{ value: "", label: surfaceClosed ? "Last close" : "Live" }, ...storedDates.map((date) => ({ value: date, label: formatDay(date) }))],
            onChange: (value: string) => setHistoryDate(value || null) }] : []),
        ]}
        meta={!snapshot ? undefined : snapshot.stored
          ? `Stored close · spot ${formatModelSpotPrice(snapshot.spot)} · captured ${formatCaptureTime(snapshot.stored.capturedAt)} New York`
          : fitMetaParts([`Spot ${formatModelSpotPrice(snapshot.spot)}${snapshot.symbol === "^VIX" ? " pts" : quote?.currency ? ` ${quote.currency}` : ""}`,
            // The close a closed session's chain is priced at dates the chain too.
            spotBasis, snapshot.spotBasis?.basis === "close" || !selectedExpiry?.asOf ? null : formatDay(selectedExpiry.asOf)],
          // A narrow terminal row keeps the spot whole and leaves out what follows it; the desktop clips in CSS.
          nativePaneChrome ? null : width - 2 - QUERY_BAR_GAP
            - ("Expiry ".length + expiryLabel(pinned ?? barExpiry?.expiration ?? 0).length + QUERY_BAR_GAP)
            - (storedDates.length ? "Date ".length + (shownDate ? formatDay(shownDate) : (surfaceClosed ? "Last close" : "Live")).length + QUERY_BAR_GAP : 0))} /> : null}
      <PaneStatusBody loading={active.loading && !snapshot && !fateNote}
      error={!snapshot && !fateNote ? active.error : null} empty={!!fateNote || !snapshot && !active.loading}
      emptyTitle={fateNote ?? undefined} subject="volatility surface">
      <StatGrid items={ivStats} width={width} />
      {/* The terminal sizes the view in the rows under the bar and figures; the desktop fills what is left. */}
      {nativePaneChrome ? <Box flexDirection="column" overflow="hidden" {...FILL_REST}>{content}</Box> : content}
    </PaneStatusBody></>}
  </Box>;
}

function noRefresh(): void {}

/** The terminal query bar's gap between its controls and before its meta. */
const QUERY_BAR_GAP = 2;
/** The meta's parts, most important first, joined with " · " as far as they fit in `room` cells; the first always, whole. */
function fitMetaParts(parts: ReadonlyArray<string | null | undefined>, room: number | null): string {
  const present = parts.filter((part): part is string => !!part);
  let text = present[0] ?? "";
  for (const part of present.slice(1)) {
    const next = `${text} · ${part}`;
    if (room != null && next.length > room) break;
    text = next;
  }
  return text;
}

const wholeNumber = (value: number | null) => value == null ? MISSING_VALUE : String(Math.round(value));

function ExpiryTable({ snapshot, selected, onSelect, forwards, width, height, focused, onKey, metadata }: {
  snapshot: DatedSurfaceSnapshot; selected: SurfaceExpiry | null; onSelect: (expiry: SurfaceExpiry) => void;
  forwards: boolean; width: number; height: number; focused: boolean;
  onKey: (event: DataTableKeyEvent) => boolean; metadata: () => unknown[][];
}) {
  const [sort, setSort] = useState<{ columnId: string; direction: SortDirection }>({ columnId: "expiry", direction: "asc" });
  const { fields, value, cell } = useMemo(() => surfaceExpiryTable(snapshot, forwards), [snapshot, forwards]);
  const rows = [...snapshot.expiries].sort((a, b) => {
    const x = value(a, sort.columnId), y = value(b, sort.columnId);
    const difference = typeof x === "number" && typeof y === "number" ? x - y : String(x ?? "").localeCompare(String(y ?? ""));
    return sort.direction === "asc" ? difference : -difference;
  });
  // Each column as wide as its widest cell (the table keeps its header and sort arrow whole), so a narrow pane
  // shows the 25D put and call IVs and the risk reversal beside them before it scrolls.
  const columns = [{ id: "expiry", label: "Expiry" }, ...fields.map((label, i) => ({ id: String(i), label }))].map((column): DataTableColumn => ({
    ...column, align: column.id === "expiry" ? "left" : "right",
    width: Math.max(1, ...rows.map((entry) => cell(entry, column.id).text.length)),
  }));
  return <DataTableView<SurfaceExpiry> focused={focused} rootWidth={width} rootHeight={height} items={rows}
    columns={columns}
    getItemKey={(entry) => String(entry.expiration)} selection={{ kind: "id", selectedId: String(selected?.expiration), getId: (entry) => String(entry.expiration), onChange: (_id, entry) => onSelect(entry) }}
    onActivate={onSelect} onRootKeyDown={onKey} getExportMetadata={metadata} freezeFirstColumn
    sortColumnId={sort.columnId} sortDirection={sort.direction} onHeaderClick={(id) => setSort((current) => nextHeaderSort(current, id))}
    renderCell={(entry, column) => cell(entry, column.id)} emptyStateTitle="No expiry observations." />;
}
