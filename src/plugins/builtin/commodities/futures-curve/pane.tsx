import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { splitDelayedStatus, chartTableChromeRows, ChartTableHeader, CurveSurface, curveGhostColors, DataTableView, Notice, PaneStatusBody, QueryBar, useChartTableSelection, usePaneNoticeFooter, usePaneStatusFooter, usePaneTabs, type DataTableColumn, type PaneFooterSegment, type StatItem } from "../../../../components";
import { fitChartTableColumns } from "../../../../components/chart-table";
import { curveStrip, curveSurfaceMinRows } from "../../../../components/chart/curve";
import { isAccessDenied } from "../../../../api-client/errors";
import type { FuturesContract } from "../../../../api-client/futures-curve";
import { futuresTickText } from "../../../../market-data/futures-contract";
import { useAssetData, useAsyncResource, usePaneSettingValue, usePluginPaneState, useShortcut } from "../../../../public/react";
import { usePaneInstance, usePaneTitle } from "../../../../state/app/context";
import { useThemeColors } from "../../../../theme/theme-context";
import type { PaneProps } from "../../../../types/plugin";
import { Box, type InputRenderable } from "../../../../ui";
import { MISSING_VALUE, formatPercentRaw } from "../../../../utils/format";
import { dayCell, formatDay } from "../../../../components/ui/day-cell";
import { formatDaysInText } from "../../../../utils/day-format";
import { useTableSort } from "../../../../components/data-table/table-pane";
import type { SortDirection } from "../../../../utils/sort-values";
import { useAutoRefresh } from "../../../../react/auto-refresh";
import { useQuoteEntries } from "../../../../market-data/hooks";
import { buildQuoteKey, resolveEntryData } from "../../../../market-data/selectors";
import { useLiveStreamingSetting } from "../../../../state/hooks/live-streaming";
import { useQuoteStreaming } from "../../../../state/hooks/quote-streaming";
import type { QuoteSubscriptionTarget } from "../../../../types/data-provider";
import { useTickerColumn } from "../../shared/column-fit";
import { futuresSessionRefreshInterval } from "../../shared/futures-session";
import { useResearchCloudSession } from "../../shared/research-cloud-session";
import { useQuoteBoard } from "../../shared/use-quote-board";
import { useRemoteUiNode } from "../../../../remote/semantic-tree";
import { paneSourceName } from "../../../../cli/pane-functions/freshness";
import { getCachedFuturesCurve, loadCurveSpotBars, loadCurveSpotCloses, loadFuturesCurve, loadFuturesCurveAsOf } from "./client";
import { curveFreshnessObservations, curveReportFreshness, BASIS_CONVENTION, basisSpotSymbol, blankBasisNote, curveAsOfDate, curveAxisGrid, curveAxisPrice, curveBasisPercent, curveBasisRows, curveCache, curveChangeText, curveContractChanges, curveLastTrade, curveContractCode, curvePrice, curveRank, curveSessionNote, curveSettleBehind, curveSettleShown, curveSlopeDate, curveSpot, curveSpotBars, curveSpotLabel, curveSpotPremium, curveSpotSource, curveSpreadBasis, curveSpreadLabel, curveStampText, curveTimestamp, curveStandIn, curveTitle, curveUnitLabel, DEFAULT_CURVE_HORIZON, futuresCurveSeries, isRealtimeCurveRoot, newestQuote, noTradeChangeNote, normalizeCurveRoot, paneCurveRoot, settleBehindNote, shortDatedBasis, shortDatedBasisNote, skippedSpreadNotice, sortCurveContracts, spotIndexSymbol, thinSpreadNotice, unsupportedCurveRootMessage, withLiveCurveQuotes, type CurveContractChanges, type CurveSpot, type LiveCurveQuote } from "./model";
import { errorMessage } from "../../../../utils/errors";
import { formatReaderTime } from "../../../../utils/utc-time";
import { useReaderClockZone } from "../../../../components/use-reader-clock-zone";
import { tf } from "../../../../i18n";

const TABS = [{ value: "curve", label: "Curve" }, { value: "contracts", label: "Contracts" }];
// One column order for every root. SETTLE is the exchange settlement for the
// curve's settlement session, LAST the latest trade; the header dates SETTLE.
const COLUMNS: DataTableColumn[] = [
  // The longest symbol is a three-letter root with its month and venue: RTYH27.CME.
  { id: "symbol", label: "CONTRACT", width: 11, align: "left" },
  { id: "expiry", label: "EXPIRY", width: 11, align: "left" },
  { id: "notice", label: "1ST NOTICE", width: 11, align: "left" },
  // A Treasury price keeps its 1/256 tick: 103.50000000.
  { id: "settle", label: "SETTLE", width: 12, align: "right" },
  { id: "price", label: "LAST", width: 12, align: "right" },
  // A Treasury change keeps its 1/256 tick: +0.11718750.
  { id: "change", label: "CHG", width: 11, align: "right" },
  { id: "percentile", label: "PCTL", width: 5, align: "right" },
  { id: "oi", label: "OPEN INT", width: 10, align: "right" },
  // The session the open interest counts, a day or so before the last trade: its day and month say which.
  { id: "oiDate", label: "OI DATE", width: 7, align: "left" },
  { id: "volume", label: "VOLUME", width: 10, align: "right" },
  { id: "asOf", label: "AS OF UTC", clockLabel: "AS OF", width: 17, align: "left" },
];
// Open interest and the session it counts go together.
const INTEREST: readonly string[] = ["oi", "oiDate"];
type DropOrder = readonly (string | readonly string[])[];
// A narrow pane keeps the contract and its last trade longest; the settlement
// goes before the expiry, which names the contract on the curve's time axis.
const CONTRACTS_DROP_ORDER: DropOrder = ["percentile", "volume", INTEREST, "notice", "asOf", "change", "settle", "expiry"];
const column = (id: string) => COLUMNS.find((entry) => entry.id === id)!;
// The curve's rows move with the look-back curves drawn above them; the footer carries the quote time every row would otherwise repeat.
const CURVE_COLUMNS: DataTableColumn[] = [
  column("symbol"), column("expiry"), column("settle"), column("price"),
  { id: "change1w", label: "VS 1W", width: 10, align: "right" },
  { id: "change1m", label: "VS 1M", width: 10, align: "right" },
  column("percentile"), column("oi"), column("oiDate"), column("volume"),
];
const CURVE_DROP_ORDER: DropOrder = ["percentile", "volume", "change1m", INTEREST, "change1w", "settle", "expiry"];
// A crypto curve also reads against spot.
const BASIS_CURVE_COLUMNS: DataTableColumn[] = [
  { ...column("symbol"), width: 10 }, column("expiry"), { ...column("settle"), width: 10 }, { ...column("price"), width: 10 },
  { id: "vsSpot", label: "VS SPOT", width: 9, align: "right" },
  { id: "annBasis", label: "ANN BASIS", width: 11, align: "right" },
  ...CURVE_COLUMNS.slice(4),
];
const BASIS_DROP_ORDER: DropOrder = ["percentile", "volume", "change1m", INTEREST, "settle", "change1w", "vsSpot", "expiry"];
// Inside a week of expiry Vs Spot is the figure to read, so a curve with such a contract keeps it.
const SHORT_DATED_DROP_ORDER = BASIS_DROP_ORDER.filter((id) => id !== "vsSpot");
const NO_SYMBOLS: string[] = [];
/** Maximum listed contracts streamed concurrently on a live futures curve (front months + selection). */
const MAX_STREAMED_CURVE_CONTRACTS = 16;
/** The spot's age is judged against the clock, so a quote that stops moving still goes stale on screen. */
const SPOT_CLOCK_MS = 30_000;
const signedPercent = (value: number | null) => value == null ? MISSING_VALUE : formatPercentRaw(value);
const integer = (value: number | null) => value == null ? MISSING_VALUE : value.toLocaleString("en-US");
const contractKey = (row: FuturesContract) => row.symbol;
// Left and Right step along the expiries, the way the curve reads.
const contractDate = (row: FuturesContract) => new Date(row.expiration);
const sentenceCase = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The footer's spot, naming what the quote is and its feed; a narrow footer gives those up before the price and its time. */
function spotSegment(spot: CurveSpot, root: string, clock: number): PaneFooterSegment {
  if (spot.status !== "ok") return { id: "spot", notice: tf("The {symbol} spot price is unavailable, so the curve has no spot to compare with.", { symbol: spot.symbol }), parts: [{ text: spot.reason ?? `no ${spot.symbol} quote`, tone: "warning" }] };
  const label = curveSpotLabel(spot, root, clock);
  const source = curveSpotSource(spot);
  return { id: "spot", parts: [{ text: source ? `${label} (${source})` : label, tone: "muted" }], ...source ? { variants: [[{ text: label, tone: "muted" }]] } : {} };
}

export function FuturesCurvePane(props: PaneProps) {
  const pane = usePaneInstance();
  const requested = paneCurveRoot(pane);
  // ICE's Brent (B) opens CME's BZ, saying so.
  const standIn = normalizeCurveRoot(requested) ? null : curveStandIn(requested);
  const root = normalizeCurveRoot(requested) ?? standIn?.root ?? null;
  // Inside the Commodities & Energy workspace the workspace titles the window, by the tab it shows.
  const ownsTitle = pane?.paneId === "futures-curve";
  return root ? <FuturesCurveView key={root} {...props} root={root} ownsTitle={ownsTitle} standInNote={standIn?.note ?? null} />
    : <PaneStatusBody error={unsupportedCurveRootMessage(requested)} subject="futures curve" />;
}

function FuturesCurveView({ width, height, focused, root, ownsTitle, standInNote }: PaneProps & { root: string; ownsTitle: boolean; standInNote: string | null }) {
  const colors = useThemeColors();
  useReaderClockZone();
  const session = useResearchCloudSession();
  // A past date shows the curve as the settlement archive held it that day.
  const [requestedDate, setRequestedDate] = usePaneSettingValue<string>("asOfDate", "");
  const [draftDate, setDraftDate] = useState(requestedDate);
  const [dateError, setDateError] = useState<string | null>(null);
  const [dateActive, setDateActive] = useState(false);
  const [dateFocusToken, setDateFocusToken] = useState(0);
  const dateInput = useRef<InputRenderable>(null);
  // Leaving the field without Enter puts back the date the curve shows.
  useEffect(() => { if (!dateActive) setDraftDate(requestedDate); }, [dateActive, requestedDate]);
  const loader = useCallback(async (force: boolean) => ({ date: requestedDate,
    payload: requestedDate ? await loadFuturesCurveAsOf(root, requestedDate) : await loadFuturesCurve(root, force) }),
  [root, requestedDate, session.requestKey]);
  const resource = useAsyncResource(loader, { initialData: () => {
    const cached = requestedDate ? null : getCachedFuturesCurve(root);
    return cached ? { date: "", payload: cached } : null;
  }, clearOnError: isAccessDenied });
  const [tab, setTab] = usePluginPaneState("tab", "curve");
  const [selected, setSelected] = usePluginPaneState<string | null>("contract", null);
  const { sort, sortProps } = useTableSort<{ columnId: string; direction: SortDirection }>({ columnId: "expiry", direction: "asc" });
  const [horizon] = usePaneSettingValue("horizon", DEFAULT_CURVE_HORIZON);
  const liveStreaming = useLiveStreamingSetting();
  // A pending date change must never relabel the previous curve as the new one.
  const loadedData = resource.data?.date === requestedDate ? resource.data.payload : null;
  const streamContracts = !requestedDate && liveStreaming && loadedData != null
    && loadedData.source !== "cboe" && isRealtimeCurveRoot(root);
  const streamedContractSymbols = useMemo(() => {
    if (!streamContracts || !loadedData) return NO_SYMBOLS;
    const front = loadedData.contracts.slice(0, MAX_STREAMED_CURVE_CONTRACTS).map((row) => row.symbol);
    if (selected && !front.includes(selected) && loadedData.contracts.some((row) => row.symbol === selected)) {
      return [...front, selected];
    }
    return front;
  }, [loadedData, selected, streamContracts]);
  const contractTargets = useMemo<QuoteSubscriptionTarget[]>(() => streamedContractSymbols.map((symbol, index) => ({
    symbol,
    exchange: "",
    surface: "screener",
    visible: true,
    selected: symbol === selected,
    weight: symbol === selected ? 100 : Math.max(40, 80 - index * 2),
  })), [selected, streamedContractSymbols]);
  useQuoteStreaming(contractTargets, { enabled: streamContracts && contractTargets.length > 0 });
  const contractInstruments = useMemo(() => streamedContractSymbols.map((symbol) => ({ symbol, exchange: "" })), [streamedContractSymbols]);
  const contractEntries = useQuoteEntries(contractInstruments);
  const { data, liveCount } = useMemo(() => {
    if (!loadedData) return { data: null, liveCount: 0 };
    if (!streamContracts || streamedContractSymbols.length === 0) return { data: loadedData, liveCount: 0 };
    const liveQuotes = new Map<string, LiveCurveQuote>();
    for (const symbol of streamedContractSymbols) {
      const quote = resolveEntryData(contractEntries.get(buildQuoteKey({ symbol, exchange: "" })));
      if (quote) liveQuotes.set(symbol, quote);
    }
    return withLiveCurveQuotes(loadedData, liveQuotes);
  }, [contractEntries, loadedData, streamContracts, streamedContractSymbols]);
  usePaneTitle(ownsTitle ? curveTitle(root) : null);
  const curveTab = tab === "curve";
  // The Curve tab of a crypto root reads against spot; a past date has no spot history.
  const spotSymbol = basisSpotSymbol(root);
  const basisActive = curveTab && !requestedDate && spotSymbol != null;
  const spotSymbols = useMemo(() => basisActive ? [spotSymbol] : NO_SYMBOLS, [basisActive, spotSymbol]);
  const { quotes: spotQuotes } = useQuoteBoard(spotSymbols);
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    if (!basisActive) return;
    setClock(Date.now());
    const timer = setInterval(() => setClock(Date.now()), SPOT_CLOCK_MS);
    return () => clearInterval(timer);
  }, [basisActive]);
  const spotState = spotSymbol ? spotQuotes.get(spotSymbol) : undefined;
  // Each trade is read against the spot's one-minute bar of its own minute, fetched again whenever the curve is.
  const assetData = useAssetData();
  const barsLoader = useMemo(() => basisActive && spotSymbol && assetData
    ? (force: boolean) => loadCurveSpotBars(spotSymbol, assetData, force) : null,
  [assetData, basisActive, spotSymbol, resource.updatedAt]);
  const spotBars = useAsyncResource(barsLoader, { keepPreviousData: true });
  // VX reads its front settlement against spot VIX's close on the same session, re-read whenever the curve is.
  const indexSymbol = requestedDate ? null : spotIndexSymbol(root);
  const closesLoader = useMemo(() => indexSymbol && assetData
    ? (force: boolean) => loadCurveSpotCloses(indexSymbol, assetData, force) : null,
  [assetData, indexSymbol, resource.updatedAt]);
  const spotCloses = useAsyncResource(closesLoader, { keepPreviousData: true });
  // Until the first answer there is nothing to say: no reason, only blank cells.
  const spot = useMemo(() => !basisActive || !spotSymbol || !spotState || spotState.loading && !spotState.quote ? null
    : curveSpot(spotSymbol, spotState.quote, clock), [basisActive, clock, spotState, spotSymbol]);
  const staleCount = data?.contracts.filter((row) => row.stale).length ?? 0;
  const newest = data ? newestQuote(data.contracts) : null;
  // A past curve is named by the session it holds: a weekend or holiday date shows the session before it.
  const curves = useMemo(() => data ? futuresCurveSeries(data, { current: colors.positive, ghosts: curveGhostColors(colors) }, horizon,
    requestedDate ? Date.parse(`${requestedDate}T00:00:00Z`) : Date.now()) : [],
  [data, colors, horizon, requestedDate]);
  const changes = useMemo<CurveContractChanges>(() => data ? curveContractChanges(data) : new Map(), [data]);
  // Until the bars first answer there is nothing to say: no reason, only blank cells.
  // The server's spot in each print's own minute fills what the bars a delayed reader gets do not reach yet.
  const bars = useMemo(() => basisActive ? curveSpotBars(spotBars.data ?? null, data?.contracts ?? []) : null, [basisActive, spotBars.data, data]);
  const basis = useMemo(() => curveBasisRows(basisActive ? data?.contracts ?? [] : [], bars), [basisActive, bars, data]);
  const rows = useMemo(() => sortCurveContracts(data?.contracts ?? [], sort.columnId, sort.direction, changes, basis), [data, sort, changes, basis]);
  // The curve tab lists the contracts the chart plots; Contracts keeps every one.
  const curveRows = useMemo(() => {
    const charted = new Set(curves[0]?.points.map((point) => point.id));
    return rows.filter((row) => charted.has(row.symbol));
  }, [curves, rows]);
  const tableRows = curveTab ? curveRows : rows;
  const selectedId = tableRows.some((row) => row.symbol === selected) ? selected! : tableRows[0]?.symbol ?? null;
  // The footer's spot is the one the selected contract's Vs Spot reads, in its print's own minute, so the two can be
  // checked against each other; the latest quote stands in for a contract no spot minute pairs with.
  const pairedBasis = selectedId ? basis.get(selectedId) : undefined;
  const footerSpot = useMemo<CurveSpot | null>(() => spotSymbol && pairedBasis?.spot != null && pairedBasis.spotTime
    ? { symbol: spotSymbol, price: pairedBasis.spot, asOf: pairedBasis.spotTime, status: "ok", reason: null, ...spot?.venue ? { venue: spot.venue } : {} }
    : spot, [pairedBasis, spot, spotSymbol]);
  useChartTableSelection({ rows: curveRows, getId: contractKey, getDate: contractDate, selectedId, onSelect: setSelected,
    focused, enabled: curveTab });
  // The highlighted row carries the selected contract's price and rank.
  // The spread says which prices it subtracts (settlements or two last trades made together); a server that does not say is dated.
  const spreadBasis = data ? curveSpreadBasis(data.slope, newest) : null;
  const slopeDate = data ? curveSlopeDate(data.slope, newest) : null;
  // A thin spread makes no curve call: it and the roll yield read from it take the warning tone and give no rank.
  const thin = data?.slope.state === "thin";
  const spreadRank = data && !thin ? curveRank(data.slope.percentile, data.slope.samples) : null;
  const thinSpread = data ? thinSpreadNotice(data) : null;
  const skippedSpread = data ? skippedSpreadNotice(data) : null;
  // Until the closes first answer there is nothing to say.
  const spotPremium = useMemo(() => data && indexSymbol && spotCloses.data ? curveSpotPremium(data, spotCloses.data) : null,
    [data, indexSymbol, spotCloses.data]);
  const statItems: StatItem[] = data ? [
    ...data.slope.annualizedRollYield == null && data.slope.value == null && !thin ? [] : [{ id: "roll", label: "Ann. roll yield", value: signedPercent(data.slope.annualizedRollYield),
      ...thin ? { tone: "warning" as const } : { detail: curveRank(data.slope.rollPercentile, data.slope.samples) } },
    // Named by the contracts it subtracts: the front is the first month the market trades, not always the first row.
    { id: "spread", label: curveSpreadLabel(data.slope), value: data.slope.value == null ? MISSING_VALUE : curvePrice(data.slope.value, root),
      ...thin ? { tone: "warning" as const } : {},
      detail: [data.slope.state, spreadBasis, spreadRank, slopeDate].filter(Boolean).join(" · ") }],
    ...spotPremium ? [
      { id: "spot", label: spotPremium.label, value: spotPremium.close == null ? MISSING_VALUE : spotPremium.close.toFixed(2),
        detail: spotPremium.date ? `${formatDay(spotPremium.date)} close` : undefined },
      { id: "premium", label: "Front premium", value: curveChangeText(spotPremium.premium, root),
        ...spotPremium.premium == null ? { tone: "warning" as const, detail: spotPremium.reason ? formatDaysInText(spotPremium.reason) : undefined }
          : { detail: spotPremium.frontSymbol ? `${curveContractCode(spotPremium.frontSymbol)} settle` : undefined } },
    ] : [],
    ...data.spec ? [{ id: "contract", label: "Contract", value: data.spec.size, detail: `tick ${futuresTickText(data.spec)}` }] : [],
  ] : [];
  const { strip: tabStrip, rows: tabRows } = usePaneTabs({ tabs: TABS, activeValue: tab, onSelect: setTab, focused, dense: true, queryBarWidth: width });
  // The query bar takes one row below the tabs, and a refused date one more.
  const bodyHeight = Math.max(1, height - tabRows - 1 - (dateError ? 1 : 0));
  // A Cboe price is the settlement itself, so its curve has no separate last trade.
  const settlesOnly = data?.source === "cboe";
  const settleLabel = data?.settlementDate ? `SETTLE ${formatDay(data.settlementDate, "no-year")}` : "SETTLE";
  // Cash-settled roots (ES, CL's Brent, VX) have no first notice day to show.
  const noNotice = !data?.contracts.some((row) => row.firstNotice);
  const shortDated = curveTab && curveRows.some((row) => shortDatedBasis(basis.get(row.symbol)));
  const fittedColumns = useMemo(() => {
    // Labelled before fitting: a dated header is wider than the column's numbers.
    const shown = (list: DataTableColumn[]) => list.filter((entry) => !(settlesOnly && entry.id === "price") && !(noNotice && entry.id === "notice"))
      .map((entry) => entry.id === "settle" ? { ...entry, label: settleLabel } : entry);
    // A curve that only settles keeps its settlement: it is the price.
    const order = (list: DropOrder) => settlesOnly ? list.filter((id) => id !== "settle") : list;
    return !curveTab ? fitChartTableColumns(shown(COLUMNS), width, order(CONTRACTS_DROP_ORDER))
      : basisActive ? fitChartTableColumns(shown(BASIS_CURVE_COLUMNS), width, order(shortDated ? SHORT_DATED_DROP_ORDER : BASIS_DROP_ORDER))
        : fitChartTableColumns(shown(CURVE_COLUMNS), width, order(CURVE_DROP_ORDER));
  }, [basisActive, curveTab, noNotice, settleLabel, settlesOnly, shortDated, width]);
  // A root whose contract symbols run longer (a four-letter root, a longer venue) shows them whole in the pane's spare cells.
  const columns = useTickerColumn(fittedColumns, tableRows, contractKey, width, "symbol");
  const formatValue = useCallback((value: number) => curvePrice(value, root), [root]);
  const formatChange = useCallback((value: number) => curveChangeText(value, root), [root]);
  const unit = data ? curveUnitLabel(data) : null;
  const primary = curves[0];
  const plotted = curves.filter((series) => series.chartVisible !== false && series.points.some((point) => point.value != null));
  const plotBasis = primary?.label;
  const caption = plotted.length === 1 && plotted[0] === primary && plotBasis
    ? `${plotBasis}${unit ? ` · ${unit}` : ""}` : `${sentenceCase(unit ?? "price")} by contract month`;
  // The strip keeps the settlement curve's shape and the selected contract in one row.
  const strip = curveTab && primary?.style === "line" ? curveStrip(curves, formatValue, {
    caption: plotBasis, selectedPointId: selectedId,
  }) : null;
  // Delayed contract quotes move all session; the curve follows them once a
  // minute while Globex trades and on the research cadence otherwise. A
  // settlement curve changes once a day.
  useAutoRefresh(resource.updatedAt, resource.load, {
    intervalMs: requestedDate || data?.source === "cboe" ? null : futuresSessionRefreshInterval(),
  });
  useShortcut((event) => {
    if (focused && !dateActive && !event.targetEditable && !event.ctrl && !event.meta && event.name === "r") {
      event.preventDefault(); resource.reload();
    }
  });
  const selectDate = (value: string) => {
    try {
      const nextDate = curveAsOfDate(value);
      setRequestedDate(nextDate);
      setDraftDate(nextDate);
      setDateError(null);
      // The field shows the date from its start once it is left (`InputSearchBar`).
      setDateActive(false);
      dateInput.current?.blur?.();
      if (nextDate === requestedDate) resource.reload();
    } catch (error) {
      setDateError(errorMessage(error));
    }
  };
  // A past date with no archived curve says why in the body, not behind the warning.
  const emptyPast = !!requestedDate && !!data && !data.contracts.length;
  // A past date with no settle of its own (a weekend, today before the archive has it) says which session is shown.
  const sessionNote = requestedDate && data ? curveSessionNote(requestedDate, data.asOf, data.root) : null;
  // The basis notes the report prints under its table: the convention, why a cell is blank, and which rates spot noise swamps.
  const basisNotes = basisActive && bars ? [BASIS_CONVENTION, blankBasisNote(tableRows, basis, data ? curveCache(data, clock) : null), shortDatedBasisNote(tableRows, basis)]
    .filter((note): note is string => !!note) : [];
  // A long in these can be assigned delivery: the hedge a trader rolls before first notice.
  const delivering = data?.contracts.filter((row) => row.inDelivery).map((row) => curveContractCode(row.symbol)) ?? [];
  // A blank Change on Contracts says why, as a blank basis does: no trade since the settlement it is measured from.
  const untradedNote = data && !requestedDate && columns.some((entry) => entry.id === "change")
    ? noTradeChangeNote(tableRows, data, { count: true }) : null;
  const untraded = untradedNote ? formatDaysInText(untradedNote) : null;
  // A Settle older than the last session's (settlements missing since) dates the CHG that runs from it.
  const settleBehind = data && !requestedDate ? curveSettleBehind(data) : null;
  usePaneNoticeFooter({ registrationId: "futures-curve:notices", focused,
    notices: emptyPast ? [] : [...standInNote ? [standInNote] : [], ...sessionNote ? [sessionNote] : [], ...data?.gaps ?? [], ...data?.notes ?? [], ...thinSpread ? [thinSpread] : [], ...skippedSpread ? [skippedSpread] : [], ...settleBehind ? [formatDaysInText(settleBehindNote(settleBehind))] : [], ...basisNotes, ...untraded ? [untraded] : [],
      ...delivering.length ? [`${delivering.join(", ")} ${delivering.length === 1 ? "is" : "are"} past first notice.`] : []] });
  const delay = Math.max(0, ...(data?.contracts.map((row) => row.delayMinutes ?? 0) ?? []));
  // A capture dates the curve as `fn CTM` does, from the contracts' quotes and the delay their source states, not the spot beside them.
  useRemoteUiNode(data && !emptyPast ? {
    role: "report-freshness",
    label: "Curve freshness",
    getMetadata: () => ({ ...curveReportFreshness(data, requestedDate), ...requestedDate ? {} : { observations: curveFreshnessObservations(data.contracts) } }),
  } : null);
  const curveSource = data ? paneSourceName(curveReportFreshness(data, requestedDate).source ?? "") : "";
  usePaneStatusFooter({ registrationId: "futures-curve", loading: resource.loading, error: resource.error,
    hints: [
      { id: "date", key: "d", label: "ate", onPress: () => { setDateActive(true); setDateFocusToken((token) => token + 1); } },
      ...requestedDate ? [{ id: "latest", key: "c", label: "urrent", title: "Current Curve", onPress: () => selectDate("") }] : [],
    ],
    info: data ? [
      ...splitDelayedStatus({ id: "source", parts: [{ text: `${curveSource ? `${curveSource} · ` : ""}${requestedDate ? "daily archive" : data.source === "cboe" ? "settlement" : liveCount > 0 ? "real-time" : delay > 0 ? `${delay}m delayed` : "dated quotes"} · ${unit ?? "units unavailable"} · ${newest?.includes("T") ? formatReaderTime(newest) : curveTimestamp(newest)}`, tone: "muted" }] }),
      ...(staleCount ? [{ id: "stale", notice: tf("Contracts with out of date prices: {count} of {total}.", { count: staleCount, total: data.contracts.length }), parts: [{ text: `${staleCount} of ${data.contracts.length} stale`, tone: "warning" as const }] }] : []),
      ...(footerSpot ? [spotSegment(footerSpot, root, clock)] : []),
    ] : [],
  });
  const tableChromeRows = chartTableChromeRows(columns, width);
  const chart = curveTab && plotted.length ? {
    render: (size: { width: number; height: number }) => <CurveSurface series={curves} width={size.width} height={size.height} display="chart"
      caption={caption} xScale="linear" formatValue={formatValue} formatChange={formatChange}
      formatAxisValue={(value, domain) => curveAxisPrice(value, domain, root)} valueGrid={curveAxisGrid(root)}
      // The front month the table falls back to puts no crosshair on the chart until a contract is picked.
      selectedPointId={selectedId} selectionPicked={selectedId === selected} onSelectedPointChange={setSelected} />,
    minRows: curveSurfaceMinRows({ series: curves, width, caption }),
    strip,
  } : null;
  const renderCell = useCallback((row: FuturesContract, column: DataTableColumn) => {
    // A contract past first notice can be assigned delivery.
    if (column.id === "symbol") return { text: row.symbol, color: row.inDelivery ? colors.warning : undefined };
    if (column.id === "expiry") return { ...dayCell(row.lastTrade ?? row.expiration), color: colors.textMuted };
    if (column.id === "notice") return { ...dayCell(row.firstNotice), color: row.inDelivery ? colors.warning : colors.textMuted };
    if (column.id === "settle") return { text: curvePrice(row.settlement ?? null, root) };
    // A past curve's settled row has no separate last trade: its price is the settlement.
    if (column.id === "price") {
      const lastTrade = curveLastTrade(row, !!requestedDate);
      // Beside its settlement the last trade is the secondary price; without one it is the row's price.
      return { text: curvePrice(lastTrade, root), color: curveTab && row.stale ? colors.warning
        : row.settlement != null ? colors.textMuted : undefined };
    }
    if (column.id === "change") {
      const text = curveChangeText(row.change ?? null, root);
      return { text, color: text.startsWith("+") ? colors.marketUp : text.startsWith("-") && /[1-9]/.test(text) ? colors.marketDown : colors.textMuted };
    }
    if (column.id === "change1w" || column.id === "change1m") {
      const label = column.id === "change1w" ? "1W" : "1M";
      const change = changes.get(row.symbol)?.[label] ?? null;
      if (change == null && data?.ghosts.find((ghost) => ghost.label === label)?.points.some((point) => point.symbol === row.symbol && point.reason)) {
        return { text: "No settle", color: colors.textMuted };
      }
      return { text: curveChangeText(change, root), color: colors.textMuted };
    }
    if (column.id === "vsSpot" || column.id === "annBasis") {
      const cell = basis.get(row.symbol);
      const text = column.id === "vsSpot" ? curveBasisPercent(cell?.vsSpotPct ?? null, 2) : curveBasisPercent(cell?.annualisedBasisPct ?? null, 1);
      // The figure to read is in the text colour, the other greyed: the annualised rate, until a week before
      // expiry, where spot noise swings it by whole points and Vs Spot leads.
      const lead = column.id === "vsSpot" ? shortDatedBasis(cell) : !shortDatedBasis(cell);
      return { text, color: lead && text !== MISSING_VALUE ? undefined : colors.textMuted };
    }
    if (column.id === "percentile") return { text: row.samples < 2 || row.percentile == null ? MISSING_VALUE : row.percentile.toFixed(0) };
    if (column.id === "oi") return { text: integer(row.openInterest) };
    if (column.id === "oiDate") return { ...dayCell(row.openInterest == null ? null : row.openInterestAsOf, "no-year"), color: colors.textMuted };
    if (column.id === "volume") return { text: integer(row.volume) };
    const settled = data && !requestedDate ? curveSettleShown(row, data) : null;
    if (settled) return { text: `settle ${settled}`, color: colors.textMuted };
    return { text: curveStampText(row.asOf), ...(row.asOf ? { value: row.asOf } : {}), color: row.stale ? colors.warning : colors.textMuted };
  }, [basis, changes, colors, curveTab, data, requestedDate, root]);
  return <Box width={width} height={height} flexDirection="column">
    {tabStrip}
    <QueryBar width={width} filters={[{
      id: "date", kind: "text", label: "Date", value: draftDate, placeholder: "latest", width: 10, debounceMs: 0,
      focused, active: dateActive, onActiveChange: setDateActive, focusToken: dateFocusToken, inputRef: dateInput,
      // Typing edits the draft; Enter applies it. Clearing the chip goes back to the live curve.
      onChange: (value: string) => {
        setDraftDate(value);
        if (!dateActive && !value.trim() && requestedDate) selectDate("");
      },
      onSubmit: selectDate,
    }]} meta={requestedDate && data?.asOf && data.asOf !== requestedDate ? `as of ${formatDay(data.asOf)}` : undefined} />
    {dateError ? <Notice tone="negative">{dateError}</Notice> : null}
    <PaneStatusBody loading={resource.loading && !data} error={!data ? resource.error : null}
      empty={!!data && !data.contracts.length} subject="futures curve"
      emptyTitle={emptyPast ? "No archived curve on this date." : undefined} emptyMessage={emptyPast ? data!.gaps.join(" ") || undefined : undefined}>
      {data ? <DataTableView columns={columns} items={tableRows} focused={focused}
        rootWidth={width} rootHeight={bodyHeight}
        selection={{ kind: "id", selectedId, getId: contractKey, onChange: setSelected }}
        onActivate={(row) => setSelected(row.symbol)} getItemKey={contractKey} renderCell={renderCell}
        {...sortProps}
        emptyStateTitle="No listed contracts available."
        // The Curve tab leaves the quote time to the footer; the export keeps it.
        getExportMetadata={() => curveTab && newest ? [[`as of${newest.includes("T") ? " UTC" : ""}`, curveTimestamp(newest)]] : []}
        rootBefore={<ChartTableHeader width={width} height={bodyHeight} figures={statItems} tableChromeRows={tableChromeRows}
          tableRows={tableRows.length}
          chart={chart} />} /> : null}
    </PaneStatusBody>
  </Box>;
}
