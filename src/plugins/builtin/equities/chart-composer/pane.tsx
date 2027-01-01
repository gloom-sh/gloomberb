import { logFailure } from "../../../../utils/log-failure";
import { isPenceQuotedLine } from "../../../../market-data/market/format";
import { FINANCIAL_VINTAGE_NOTICE, SEC_EPS_BASIS_NOTICE } from "../../../../utils/financial-statements";
import { usePaneSharePreparation } from "../../../../shares/prepare";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useTabCursorLink } from "../../../../state/app/tab-cursor";
import { Box, useUiCapabilities } from "../../../../ui";
import {
  EmptyState,
  QueryBar,
  usePaneFooter,
  usePaneMenuItems,
  usePaneNoticeFooter,
  type PaneFooterPressEvent,
} from "../../../../components";
import {
  choiceDialog,
  MultiSelectDialogButton,
  NumberPromptDialog,
  textPromptDialog,
  type MultiSelectDialogButtonHandle,
  type MultiSelectRowAction,
  type MultiSelectRowChoice,
} from "../../../../components/ui";
import { CompositeChart } from "../../../../components/chart/composite";
import { ChartColorChoice } from "../../../../components/chart/composite/color-choice";
import { nextChartPaletteColor } from "../../../../theme/chart-palette";
import { useCaptureDatesData, usePaneCapture } from "../../../../components/layout/pane/capture-status";
import { savedCopyFooterInfo } from "../../../../components/layout/pane/footer";
import { useChartViewReset, useChartViewResetListener } from "../../../../components/chart/core/view-reset";
import { formatCompositeDatasetDate } from "../../../../components/chart/composite/format";
import type { CompositeChartLevels, CompositeLevelEdit } from "../../../../components/chart/composite/levels";
import type { FxInterventionsPayload } from "../../../../api-client/fx-interventions";
import { loadFxInterventions } from "../../../../market-data/fx-interventions";
import { chartInterventionPair, chartInterventions, rawPriceEntry } from "./intervention-events";
import { formulaRollEvents, isRollEvent } from "./roll-events";
import type { CompositeChartEvent } from "../../../../components/chart/composite/types";
import type { PaneProps, TickerResearchTabProps } from "../../../../types/plugin";
import type { ChartResolution, TimeRange } from "../../../../components/chart/core/types";
import type { ChartSpec, ResolvedSeries } from "../../../../time-series/types";
import {
  adjacentChartBarSize,
  getSupportedChartBarSizesForViewport,
  isIntradayResolution,
  parseChartBarSize,
  type ChartBarSize,
  type ManualChartResolution,
} from "../../../../time-series/resolution";
import { TIME_RANGES } from "../../../../time-series/range";
import { futuresSessionOpenMinute } from "../../../../market-data/market/trading-sessions";
import { useResolvedChartSpec } from "../../../../time-series/hooks";
import { shortCompanyName } from "../../../../tickers/company-name";
import { volumeLegend } from "./volume-legend";
import { useSeriesListings } from "./series-listings";
import { LIVE_CHART_TERMINAL_FRAME_MS } from "../../../../time-series/live-quotes";
import { FORWARD_VALUATION_BASIS_NOTICES } from "../../../../time-series/forward-valuation";
import { useShortcut } from "../../../../react/input";
import { navigationKeyLabel, navigationPairLabel, useKeybindings } from "../../../../app/keybindings";
import { useDialog, useDialogState, type PromptContext } from "../../../../ui/dialog";
import {
  useAppDispatch,
  useAppSelector,
  usePaneInstance,
  usePaneInstanceId,
  usePaneSettingValue,
  usePaneTicker,
  useUpdatePaneSettings,
  type AppState,
} from "../../../../state/app/context";
import { colors } from "../../../../theme/colors";
import { isUsListingExchange, parsePublicTickerKey, publicTickerKey, canonicalExchange, usIndexPublisherMarket } from "../../../../utils/exchanges";
import { barPeriodToDate } from "../../../../market-data/market/bar-period";
import { getTimeSeriesField, isMarketFieldId } from "../../../../time-series/field-catalog";
import { isDatasetChart } from "../../../../time-series/spec";
import { useThemeColors } from "../../../../theme/theme-context";
import { comparisonLegCurrencies, comparisonNoticeWarns, priceComparisonSeriesIds } from "../../../../time-series/price-comparison";
import { mixedDailyReadings } from "../../../../time-series/market";
import { periodDayText } from "../../../../market-data/market/period-return";
import { t, tf } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import { companyLegendLabels } from "./legend-names";
import { chartHint, chartTemplate, chartText } from "../../../../components/chart/chart-text";
import { formatDay } from "../../../../utils/day-format";
import { chartLabel, chartMessage, localizeChartOptions, seriesDisplayName } from "./series-display";
import { seriesMessageName, studyMessageName } from "../../../../time-series/series-name";
import { CHART_COMPOSER_PANE_ID } from "../../../../types/config";
import { useRemoteUiNode } from "../../../../remote/semantic-tree";
import { formatReaderMoment, formatUtcDayTime } from "../../../../utils/utc-time";
import { SeriesEditorDialog } from "./editor";
import { chartComposerSemanticMetadata } from "./semantic";
import { comparedFundTickers, LEVERAGE_FACTS_PANE_TIMEOUT_MS, loadDailyObjectives, withLeverageOverlay } from "./leverage-overlay";
import { loadFundFacts } from "../../filings/sec/fund-facts";
import { canToggleChartSeries, CHART_INTERACTION_VIEWPORT_SETTING_KEY, CHART_LEVERAGE_PENDING_SETTING_KEY, CHART_PINNED_MOMENT_SETTING_KEY, CHART_SPEC_SETTING_KEY, parseChartInteractionViewport, parseSharedPinnedMoment, parseChartSpecOr, projectVisibleChartSeries, toggleChartSeries, comparisonPresetResolution, type ChartInteractionViewport } from "./chart-spec";
import {
  futuresGenericNotice,
  futuresGenericRollFromValue,
  futuresGenericRollLabel,
  futuresGenericRollValue,
  standardFuturesGenericRoll,
  type FuturesGenericAdjust,
} from "../../../../utils/futures-generic";
import { chartSeriesLabel } from "./series-expression";
import {
  bindResearchChartInstrument,
  chartFuturesGeneric,
  setChartFuturesGeneric,
  rebindResearchChartSpec,
} from "./chart-spec-edit";
import {
  builtinStudyColor,
  builtinStudyPeriod,
  builtinStudySetting,
  builtinVwapAnchors,
  getSelectedBuiltinStudies,
  getSelectedPairStudies,
  isNumberSettingStudy,
  isPeriodStudy,
  parseVwapAnchor,
  setBuiltinStudies,
  setBuiltinStudyColor,
  setBuiltinStudyPeriod,
  setBuiltinStudySetting,
  setBuiltinVwapAnchors,
  setPairStudies,
  STUDY_NUMBER_SETTINGS,
  STUDY_PERIOD_MAX,
  STUDY_PERIOD_MIN,
  type BuiltinStudySelection,
  type PairStudySelection,
} from "./studies";
import { buildEmptyChartPreset, buildPriceChartPreset } from "./presets";
import {
  CHART_FORMULA_OPTIONS,
  CHART_BAR_SIZE_PRESETS,
  CHART_RANGES as RANGES,
  CHART_RESOLUTIONS,
  CHART_CANDLE_COLOURS_SETTING_KEY,
  CHART_CANDLE_COUNTDOWN_SETTING_KEY,
  chartCandleColours,
  chartStudyOptionsFor,
  chartStudyPeriodTitle,
  chartStudySettingLabel,
  withChartBarSize,
} from "./settings";
import { chartSeriesColours } from "./series-colours";
import { resolveChartComposerShortcut } from "./shortcuts";
import {
  adjacentChartRange,
  barSizeFitsShortRange,
  chartRangeChoice,
  chartRangeChoices,
  openingSessionViewport,
  readableCandleCount,
  sessionBarTimes,
  withChartRange,
  withoutShortRange,
  type ChartRangeChoice,
} from "./chart-range";
import { describeChartResolution, formatChartDateWindow, formatChartResolution } from "./viewport-labels";
import {
  chartAuthoredViewportKey,
  runtimeViewportFromSetting,
  type RuntimeChartViewport,
  type RuntimeChartViewportState,
} from "./viewport-key";
import { intradaySessionTimeZone } from "./session-history";
import { chartFormulaText } from "../../../../portfolio/formula-rows/spec";
import { ChartSeriesQuickAdd } from "./quick-add";
import { ResearchTradeActions, researchTradeMatches, useResearchTrading } from "../../shared/research-trading";
import { useLiveStreamingSetting } from "../../../../state/hooks/live-streaming";
import { usePluginAppActions, usePluginConfigState } from "../../../runtime";
import { usePluginRenderContext } from "../../../runtime/context";
import { activePriceAlertsFor, addLevelAlert, PRICE_ALERTS_STORE, type AlertTarget } from "../../app/alerts/levels";
import { formatAlertDescription } from "../../app/alerts/alert-engine";
import { alertInstrument, syncAlertQuoteStream } from "../../app/alerts/live";
import { getSharedMarketDataCoordinator } from "../../../../market-data/coordinator";
import { useOptionChartRange } from "./option-range";
import { getActiveQuoteDisplay } from "../../../../market-data/market/status";
import { buildQuoteKey, resolveEntryData } from "../../../../market-data/selectors";
import { coinPriceVenueText } from "../../../../market-data/quotes/export-identity";
import { ChartBarStatusContext, chartBarStatuses, chartCandleCountdown } from "./bar-status";
import { useQuoteEntries } from "../../../../market-data/hooks";
import { usePlanAccess } from "../../../../api-client/plan-access";
import { useQuoteDelayFooter } from "../../../cloud-ui";
import { editPriceLevels, parsePriceLevels, PRICE_LEVELS_KEY, priceLevelTickerKey } from "./price-levels";
import { resolveInstrumentForPane } from "../../../../core/state/app/instrument";
import { CHART_FOLLOW_SERIES_SETTING_KEY, rebindFollowChartSpec, resolveFollowSeriesIds } from "./follow-binding";
import { useListingTitle } from "../../../../tickers/use-header-listing";
import { gpListingKey, retitledChart } from "./chart-title";
import { instrumentFromTicker, type InstrumentRef } from "../../../../market-data/request-types";
import type { TickerRecord } from "../../../../types/ticker";

/** The range bar's choices: 1-8 still pick 1D to ALL, and the hours of a session have no digit. */
function rangeOptions(choices: readonly ChartRangeChoice[]) {
  return choices.map((range) => {
    const digit = TIME_RANGES.indexOf(range as TimeRange);
    return { label: range, value: range, ...(digit >= 0 ? { hint: String(digit + 1) } : {}) };
  });
}

const SOURCE_BAR_SIZES = CHART_RESOLUTIONS.filter((value): value is ManualChartResolution => value !== "auto");
/** The bar size dialog's last choice, which asks for a size to type. */
const CUSTOM_BAR_SIZE_CHOICE = "custom";
/** The Indicators dialog's colour choice for a study with none picked: the theme's own. */
const AUTO_COLOR = "auto";
const AUTO_VIEWPORT_DEBOUNCE_MS = 350;
/** A load for a moving view that has not answered in this long no longer holds the next one back. */
const LOAD_AHEAD_TIMEOUT_MS = 4_000;
/** Drawings persist into pane settings on a short debounce after the pointer settles. */
const SHARE_SETTLE_DELAY_MS = 450;
/** Bar pitch AUTO aims for; the coarser neighbour wins ties so bars stay readable. */
const AUTO_RESOLUTION_BAR_PIXELS = 7;
const MINIMUM_AUTO_RESOLUTION_POINTS = 60;

/** The oldest and newest market bars loaded, and whether every listing has said it keeps nothing older. */
function loadedMarketHistory(series: readonly ResolvedSeries[]): { start: number; end: number; complete: boolean } | null {
  let start = Number.POSITIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;
  let complete = true;
  for (const entry of series) {
    if (entry.observationKind !== "market" || entry.points.length === 0) continue;
    const first = entry.points[0]!.date.getTime();
    const last = entry.points.at(-1)!.date.getTime();
    if (Number.isFinite(first)) start = Math.min(start, first);
    if (Number.isFinite(last)) end = Math.max(end, last);
    if (!entry.historyStart) complete = false;
  }
  return Number.isFinite(start) && Number.isFinite(end) ? { start, end, complete } : null;
}

interface ChartComposerSurfaceProps {
  spec: ChartSpec;
  setSpec: (next: ChartSpec) => void;
  focused: boolean;
  width: number;
  height: number;
  footerId: string;
  onCapture?: (capturing: boolean) => void;
  /** The legend names each series' company; a ticker's own research tab already does. */
  nameSeries?: boolean;
  /** The footer's delayed clock; a ticker's research tab says it in its quote footer instead. */
  delayFooter?: boolean;
  /**
   * A rendered report says the range and bar size and the newest bar's period (chartBarsNotice): a ticker's research
   * tab, whose report has no series table to say them.
   */
  describeBars?: boolean;
}

const BAR_NAMES: Record<string, string> = { "1d": "daily", "1wk": "weekly", "1mo": "monthly" };

/**
 * What a rendered chart report says of its bars, so a figure in its legend reads for the period it
 * covers: `5Y of weekly bars; the newest is the week of Mon 30 Nov 2026, to date, its volume that week's so far.` Null without loaded market bars.
 */
function chartBarsNotice(
  spec: Pick<ChartSpec, "viewport">,
  series: readonly Pick<ResolvedSeries, "historyResolution" | "barSize" | "points" | "timeBasis">[],
  now = Date.now(),
): string | null {
  const bars = series.find((entry) => entry.historyResolution && entry.points.length > 0);
  const newest = bars?.points.at(-1);
  if (!bars || !newest) return null;
  const size = bars.barSize ?? bars.historyResolution!;
  const range = spec.viewport.dateWindow
    ? `${spec.viewport.dateWindow.start} to ${spec.viewport.dateWindow.end}`
    : chartRangeChoice(spec.viewport);
  const start = (newest.barStart ?? newest.date).getTime();
  const day = (time: number) => formatUtcDayTime({ time, dateOnly: true }, 0);
  const name = BAR_NAMES[size] ?? `${size}`;
  if (size === "1wk" || size === "1mo") {
    const period = size === "1wk" ? "week" : "month";
    const startDate = new Date(start);
    const rawVenue = bars.timeBasis?.exchange;
    const venue = rawVenue && usIndexPublisherMarket(rawVenue) ? "NYSE" : rawVenue;
    // A generic can be stamped with the last settlement in the period.
    // The period label and completion check both need its first day.
    if (size === "1wk") startDate.setUTCDate(startDate.getUTCDate() - (startDate.getUTCDay() + 6) % 7);
    else startDate.setUTCDate(1);
    const startDay = startDate.toISOString().slice(0, 10);
    const forming = venue
      ? barPeriodToDate(startDay, period, venue, now) != null
      : size === "1wk"
        ? now < startDate.getTime() + 5 * 86_400_000
        : startDate.getUTCFullYear() === new Date(now).getUTCFullYear() && startDate.getUTCMonth() === new Date(now).getUTCMonth();
    const volume = forming && newest.volume != null && newest.volume > 0;
    return `${range} of ${name} bars; the newest is the ${period} of ${day(startDate.getTime())}${forming ? ", to date" : ""}${volume ? `, its volume that ${period}'s so far` : ""}.`;
  }
  if (size === "1d") return `${range} of daily bars; the newest is ${day(start)}.`;
  return `${range} of ${name} bars; the newest starts ${formatReaderMoment(start, 0)}.`;
}

const QUICK_ADD_CAPTURE = "quick-add";

const GENERIC_ROLL_OPTIONS = [
  { value: "standard", label: "Standard" },
  { value: "oi", label: "OI switch" },
  { value: "f5", label: "5d before notice" },
  { value: "d15", label: "Day 15" },
];

const GENERIC_ADJUST_OPTIONS = [
  { value: "none", label: "None" },
  { value: "ratio", label: "Ratio" },
  { value: "difference", label: "Difference" },
];

const COMPARISON_GAP = "Daily endpoint incomplete · try 1h";
/** What a compared day is missing, after its ticker and time, and what to do about it (time-series/price-comparison.ts). */
const COMPARISON_GAP_WORDS = /daily (?:close incomplete|close unavailable|comparison unavailable)\.|Try 1h bars \(--chart-resolution 1h\)\./g;

function footerAnchorPoint(event?: PaneFooterPressEvent): { x: number; y: number } | undefined {
  const x = event?.pixelX;
  const y = event?.pixelY;
  return typeof x === "number" && Number.isFinite(x) && typeof y === "number" && Number.isFinite(y)
    ? { x, y }
    : undefined;
}

/** An alert's level, and a drawn level that has one, take this colour. */
const ALERT_LEVEL_COLOR = "#ff6b6b";

/**
 * The listing price levels belong to: the chart's first price series shown
 * in its own values, under the exchange its data resolved to.
 */
function levelListing(spec: ChartSpec, series: readonly ResolvedSeries[]): {
  seriesId: string;
  key: string;
  target: AlertTarget;
  instrument: InstrumentRef;
  lastPrice: number | null;
  unit: string;
  convertedFrom?: string;
} | null {
  const entry = rawPriceEntry(spec);
  const resolved = entry ? series.find((candidate) => candidate.id === entry.id) : undefined;
  if (!entry || !resolved) return null;
  const exchange = resolved.timeBasis?.exchange || canonicalExchange(entry.source.instrument.exchange) || undefined;
  const last = resolved.points.findLast((point) => Number.isFinite(point.close ?? point.value));
  return {
    seriesId: entry.id,
    key: priceLevelTickerKey(entry.source.instrument.symbol, exchange),
    target: { symbol: entry.source.instrument.symbol, exchange },
    instrument: entry.source.instrument,
    lastPrice: last ? last.close ?? last.value : null,
    unit: resolved.unit,
    convertedFrom: resolved.convertedFrom,
  };
}

/**
 * The price an alert at a level is set against: the quote the alert will be
 * judged on, else the chart's. The chart's newest close is the fallback only,
 * since a date window that ends in the past would make an old close current
 * and point the alert the wrong way.
 */
function currentListingPrice(listing: { target: AlertTarget; instrument: InstrumentRef; lastPrice: number | null }): number | null {
  const coordinator = getSharedMarketDataCoordinator();
  for (const instrument of coordinator ? [alertInstrument(listing.target), listing.instrument] : []) {
    const price = getActiveQuoteDisplay(resolveEntryData(coordinator!.getQuoteEntry(instrument)))?.price;
    if (typeof price === "number" && Number.isFinite(price)) return price;
  }
  return listing.lastPrice;
}

function isPriceStudyTarget(spec: ChartSpec): boolean {
  return spec.series.some((series) => (
    series.source.kind === "security"
    && (series.source.fieldId === "market.ohlcv" || series.source.fieldId === "market.close")
  ));
}

function ChartComposerSurface({
  spec,
  setSpec,
  focused,
  width,
  height,
  footerId,
  onCapture,
  nameSeries = true,
  delayFooter = true,
  describeBars = false,
}: ChartComposerSurfaceProps) {
  const trade = useResearchTrading();
  const dialog = useDialog();
  const dispatch = useAppDispatch();
  const { cellWidthPx = 8 } = useUiCapabilities();
  const desktopWeb = useUiCapabilities().nativePaneChrome === true;
  const paneId = usePaneInstanceId();
  const liveStreaming = useLiveStreamingSetting();
  const dialogOpen = useDialogState((state) => state.isOpen);
  const authoredViewportKey = useMemo(() => chartAuthoredViewportKey(spec), [spec]);
  const [storedInteractionViewport, setStoredInteractionViewport] = usePaneSettingValue<unknown>(
    CHART_INTERACTION_VIEWPORT_SETTING_KEY,
    null,
  );
  // A link shared while its sender's crosshair was pinned opens on that
  // moment: the chart pins its tab there once, then forgets it, so a restart
  // does not pin it again. The value came from a link: anything but a
  // plausible time is dropped without pinning. This handle only sets the
  // pin; the chart it opens on is what shows and keeps it.
  const [pinnedMoment, setPinnedMoment] = usePaneSettingValue<unknown>(CHART_PINNED_MOMENT_SETTING_KEY, null);
  const [countdownOn] = usePaneSettingValue(CHART_CANDLE_COUNTDOWN_SETTING_KEY, false);
  const [candleColoursSetting] = usePaneSettingValue<unknown>(CHART_CANDLE_COLOURS_SETTING_KEY, null);
  const { marketUp, borderFocused } = useThemeColors();
  const seriesColours = useCallback((list: ResolvedSeries[]) => (
    chartSeriesColours(list, spec, chartCandleColours(candleColoursSetting), { marketUp, borderFocused })
  ), [borderFocused, candleColoursSetting, marketUp, spec]);
  const momentLink = useTabCursorLink(paneId ? `${paneId}:moment` : null, { viewer: false });
  useEffect(() => {
    if (pinnedMoment == null || !momentLink?.pin) return;
    const moment = parseSharedPinnedMoment(pinnedMoment);
    if (moment !== null) momentLink.pin(moment);
    setPinnedMoment(undefined);
  }, [momentLink, pinnedMoment, setPinnedMoment]);
  const persistedInteractionViewport = useMemo(
    () => parseChartInteractionViewport(storedInteractionViewport),
    [storedInteractionViewport],
  );
  const [runtimeViewportState, setRuntimeViewportState] = useState<RuntimeChartViewportState | null>(() => (
    runtimeViewportFromSetting(persistedInteractionViewport, authoredViewportKey)
  ));
  const runtimeViewportTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null);
  const adaptiveViewportRef = useRef<RuntimeChartViewport | null>(null);
  const requestViewportRef = useRef<RuntimeChartViewport | null>(null);
  const requestViewportOwnerRef = useRef(authoredViewportKey);
  const activeRuntimeViewport = runtimeViewportState?.key === authoredViewportKey
    ? runtimeViewportState
    : null;
  const targetPointCount = Math.max(
    MINIMUM_AUTO_RESOLUTION_POINTS,
    Math.round((width * cellWidthPx) / AUTO_RESOLUTION_BAR_PIXELS),
  );
  // The loaded resolution is the tie-breaker for the next AUTO pick, so a
  // small zoom keeps the bars it already has. Read from the previous render:
  // the resolver only consults it when the viewport moves.
  const currentResolutionRef = useRef<ManualChartResolution | null>(null);
  // Bare series are read as `quote` reads them before anything is loaded for them. The hours of a
  // session (1H, 4H) load the session's bars, so a change between them and 1D loads nothing.
  const dataSpec = useMemo(() => withoutShortRange(spec), [spec]);
  const listings = useSeriesListings(dataSpec);
  const resolution = useResolvedChartSpec(listings.spec, {
    autoViewport: spec.viewport.resolution === "auto"
      ? activeRuntimeViewport?.adaptiveViewport
      : null,
    requestViewport: activeRuntimeViewport?.requestViewport,
    targetPointCount,
    currentResolution: currentResolutionRef.current,
    // Streaming follows visibility, not focus: a chart watched beside another
    // pane stays live. Focus only raises its quotes to selected priority.
    liveStreaming,
    selected: focused,
    liveRefreshIntervalMs: desktopWeb ? 0 : LIVE_CHART_TERMINAL_FRAME_MS,
  });
  currentResolutionRef.current = resolution.resolution ?? currentResolutionRef.current;
  // Intervals only resample market series. Quarterly revenue or a P/E line
  // looks the same at every interval, so such a chart offers AUTO alone. A bare
  // symbol read as a FRED series (DFII10) counts as that series once it is read.
  const chartedSeries = listings.pending ? spec.series : listings.spec.series;
  const hasMarketSeries = chartedSeries.some((entry) => (
    entry.source.kind === "security" && isMarketFieldId(entry.source.fieldId)
  ));
  // Bars built from a future's clock-aligned bars must not straddle its session's open.
  const openMinute = useMemo(() => {
    const listing = spec.series.find((entry) => entry.source.kind === "security" && isMarketFieldId(entry.source.fieldId));
    return listing?.source.kind === "security" ? futuresSessionOpenMinute(listing.source.instrument.symbol, listing.source.instrument.exchange) : null;
  }, [spec.series]);
  const isCapture = usePaneCapture();
  const capturedCadence = isCapture && spec.viewport.dateWindow && resolution.series.some((series) =>
    series.points.length > 0 && series.historyResolution === spec.viewport.resolution) ? spec.viewport.resolution : null;
  // The sizes of `sizes` this chart can draw now, after Auto.
  const availableOf = useCallback((sizes: readonly ChartBarSize[]): ChartResolution[] => {
    if (!resolution.resolutionSupport) {
      if (!hasMarketSeries) return ["auto"];
      if (!resolution.loading) return ["auto", ...sizes];
      return spec.viewport.resolution === "auto"
        ? ["auto"]
        : ["auto", spec.viewport.resolution];
    }
    const available = getSupportedChartBarSizesForViewport(
      spec.viewport.range,
      resolution.resolutionSupport,
      sizes,
      spec.viewport.dateWindow,
      openMinute,
    );
    return ["auto", ...sizes.filter((size) => size === capturedCadence
      || (available.includes(size) && barSizeFitsShortRange(size, spec.viewport.shortRange)))];
  }, [
    capturedCadence,
    hasMarketSeries,
    openMinute,
    resolution.loading,
    resolution.resolutionSupport,
    spec.viewport.dateWindow,
    spec.viewport.range,
    spec.viewport.resolution,
    spec.viewport.shortRange,
  ]);
  // The bar lists the sizes sources serve, and a built one (4h) while the chart is set to it;
  // the bar size dialog (b) lists the built ones too, and takes any other typed in.
  const availableResolutions = useMemo(
    () => availableOf(withChartBarSize(SOURCE_BAR_SIZES, spec.viewport.resolution)),
    [availableOf, spec.viewport.resolution],
  );
  const dialogResolutions = useMemo(
    () => availableOf(withChartBarSize(CHART_BAR_SIZE_PRESETS, spec.viewport.resolution)),
    [availableOf, spec.viewport.resolution],
  );
  // Auto names the bars it is on, which change as the view moves: a pan back
  // past where a source keeps 30-minute bars charts days instead.
  const autoBars = spec.viewport.resolution === "auto" ? resolution.resolution ?? null : null;
  const language = useAppLanguage();
  const resolutionOptions = useMemo(
    () => availableResolutions.map((value) => ({
      label: value === "auto" && autoBars
        ? tf("Auto ({interval})", { interval: formatChartResolution(autoBars) })
        : value === "auto" ? t("Auto") : formatChartResolution(value),
      value,
    })),
    [autoBars, availableResolutions, language],
  );
  const selectedStudies = getSelectedBuiltinStudies(spec);
  const selectedPairStudies = getSelectedPairStudies(spec);
  const viewport = resolution.viewport;
  const baseSeriesIds = useMemo(() => new Set(spec.series.map((series) => series.id)), [spec.series]);
  const rangeStatisticsSeriesId = spec.series.length === 1
    && spec.series[0]!.source.kind === "security"
    && spec.series[0]!.source.fieldId.startsWith("valuation.")
    && spec.series[0]!.source.period === "daily"
    && resolution.series.find(series => series.id === spec.series[0]!.id)?.nativeFrequency === "daily"
    && spec.series[0]!.transform === "raw"
    && spec.series[0]!.visible !== false
    ? spec.series[0]!.id : undefined;
  // Hidden series are never loaded, so the resolver has nothing to report for
  // them. Without a placeholder they vanish from the legend entirely and the
  // only way back is the series dialog.
  const tickers = useAppSelector((state) => state.tickers);
  // Leave room for each comparison leg's value and currency before the idle add field.
  // Hiding a leg suspends the calculation, but the remaining legend still needs its unit.
  const singleLegIds = useMemo(() => {
    if (language !== "zh-CN" || resolution.priceComparison || !spec.series.some(series => series.visible === false)) return null;
    return priceComparisonSeriesIds({ ...spec, series: spec.series.map(series => ({ ...series, visible: true })) });
  }, [language, resolution.priceComparison, spec]);
  const compactComparison = language === "zh-CN" && !!(resolution.priceComparison || singleLegIds) && width < 50;
  const compactAdd = compactComparison || (language === "zh-CN" && width < 38
    && spec.series.length === 1 && spec.series[0]?.source.kind === "security");
  const legendSeries = useMemo(() => {
    // Each security series names its company once, beside its label: "AAPL Price · Apple".
    const named = new Set<string>();
    // A company drawn once falls back to its ticker and name ("8058 Mitsubishi") before the legend cuts either.
    const seriesPerSymbol = new Map<string, number>();
    for (const series of spec.series) {
      if (series.source.kind !== "security") continue;
      const symbol = series.source.instrument.symbol;
      seriesPerSymbol.set(symbol, (seriesPerSymbol.get(symbol) ?? 0) + 1);
    }
    const rawLegend = resolution.legendSeries ?? [];
    const resolved = rawLegend.map((entry) => {
      const authored = spec.series.find((series) => series.id === entry.id);
      if (authored?.source.kind === "security" && authored.source.fieldId.startsWith("valuation.")) {
        const field = getTimeSeriesField(authored.source.fieldId);
        return { ...entry, label: authored.label?.trim()
          || `${authored.source.instrument.symbol} ${field?.shortLabel ?? "Multiple"}`,
          legendContext: authored.label?.trim() ? undefined : field?.shortLabel ?? "Multiple" };
      }
      // Only translate generated legend labels. Keep user labels and the saved chart spec intact.
      if (language !== "zh-CN" && !authored && entry.label === "Volume" && spec.studies.some((study) => study.id === entry.id && study.kind === "volume")) {
        return { ...entry, label: t("Volume") };
      }
      const name = nameSeries ? listings.names.get(entry.id) : undefined;
      const company = name ? shortCompanyName(name) : "";
      const symbol = authored?.source.kind === "security" ? authored.source.instrument.symbol : null;
      const label = entry.legendContext === "Price" && entry.label.endsWith(" Price") && !authored?.label?.trim()
        ? tf("{symbol} Price", { symbol: entry.label.slice(0, entry.label.lastIndexOf(" ")) })
        : entry.label;
      if (!company || named.has(company)) return label === entry.label ? entry : { ...entry, label };
      named.add(company);
      return { ...entry, ...companyLegendLabels(label, symbol, company, !!symbol && seriesPerSymbol.get(symbol) === 1) };
    });
    // Returns compared across currencies, or converted into one, say each leg's currency beside its return.
    const legCurrencies = comparisonLegCurrencies(resolved, resolution.priceComparison?.seriesIds ?? singleLegIds,
      spec.viewport.currency, singleLegIds ? "always" : "auto");
    const captioned = legCurrencies.size === 0 ? resolved : resolved.map((entry) => {
      const currency = legCurrencies.get(entry.id);
      if (!currency || entry.statedUnit) return entry;
      if (compactComparison) {
        const authored = spec.series.find((series) => series.id === entry.id);
        if (authored?.source.kind === "security" && !authored.label?.trim()) {
          const { symbol, exchange } = authored.source.instrument;
          const sameListing = spec.series.every(({ source }) => source.kind !== "security"
            || source.instrument.symbol !== symbol || source.instrument.exchange === exchange);
          if (sameListing) {
            return { ...entry, compactLabel: symbol, legendContext: undefined, statedUnit: currency };
          }
        }
        return { ...entry, statedUnit: currency };
      }
      return { ...entry, statedUnit: chartTemplate("in {currency}", { currency }) };
    });
    const localized = captioned.map((entry) => {
      if (language === "zh-CN") {
        const volume = volumeLegend(entry, listings.spec.series, spec.studies, rawLegend, tickers, listings.quoteTypes);
        if (volume) return volume;
        if (spec.series.some((series) => series.id === entry.id && series.label?.trim())) return entry;
      }
      return { ...entry, label: seriesDisplayName(entry.label, language),
        ...(entry.legendContext ? { legendContext: seriesDisplayName(entry.legendContext, language) } : {}) };
    });
    const resolvedIds = new Set(localized.map((entry) => entry.id));
    const missing = spec.series.filter((entry) => !resolvedIds.has(entry.id));
    if (missing.length === 0) return seriesColours(localized);
    const bySpecOrder = new Map(spec.series.map((entry, index) => [entry.id, index] as const));
    return seriesColours([
      ...localized,
      ...missing.map((entry): ResolvedSeries => ({
        id: entry.id,
        label: language === "zh-CN" && entry.label?.trim() ? entry.label.trim() : seriesDisplayName(chartSeriesLabel(entry), language),
        legendContext: entry.label?.trim() || entry.source.kind !== "security" ? undefined
          : getTimeSeriesField(entry.source.fieldId)?.seriesLabel ?? getTimeSeriesField(entry.source.fieldId)?.shortLabel,
        color: entry.color ?? colors.textDim,
        unit: "",
        unitGroup: "unknown",
        nativeFrequency: "daily",
        dataShape: "scalar",
        style: entry.style,
        transform: entry.transform,
        axis: entry.axis === "right" ? "right" : "left",
        panelId: entry.panelId,
        interpolation: entry.interpolation,
        hidden: true,
        points: [],
      })),
    ].sort((a, b) => (bySpecOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (bySpecOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER)));
  }, [compactComparison, singleLegIds, seriesColours, language, listings.names, listings.spec.series, listings.quoteTypes, tickers, nameSeries, resolution.legendSeries, resolution.priceComparison?.seriesIds, spec.series, spec.studies, spec.viewport.currency]);
  const plottedSeries = useMemo(
    () => seriesColours(projectVisibleChartSeries(
      spec,
      resolution.bufferedSeries ?? resolution.series,
      resolution.legendSeries,
    )),
    [seriesColours, resolution.bufferedSeries, resolution.legendSeries, resolution.series, spec],
  );
  // An untouched 1D chart opens on its session's newest hours for 1H and 4H, and on candles wide
  // enough to read: the rest of the session stays loaded for a pan or a zoom out (`0` comes back here).
  const sessionBars = useMemo(() => sessionBarTimes(plottedSeries), [plottedSeries]);
  const candleFit = readableCandleCount(width, cellWidthPx);
  const opensOnSession = !activeRuntimeViewport && spec.viewport.range === "1D"
    && !spec.viewport.dateWindow && spec.viewport.maxPoints === undefined;
  const shortRange = spec.viewport.shortRange;
  const openingStart = useMemo(() => opensOnSession
    ? openingSessionViewport(viewport, sessionBars.times, shortRange, sessionBars.candles ? candleFit : null)?.start.getTime()
    : undefined, [candleFit, opensOnSession, sessionBars, shortRange, viewport]);
  const chartViewport = useMemo(
    () => viewport && openingStart !== undefined && openingStart !== viewport.start.getTime()
      ? { start: new Date(openingStart), end: viewport.end }
      : viewport,
    [openingStart, viewport],
  );
  const { notify, openCommandBar } = usePluginAppActions();
  const formulaText = useMemo(() => chartFormulaText(spec), [spec]);
  usePaneMenuItems("chart-composer:watchlist", () => (
    formulaText ? [{ id: "add-watchlist", label: t("Add to Watchlist..."), onSelect: () => openCommandBar(`AW ${formulaText}`) }] : null
  ), [formulaText, language, openCommandBar]);
  const { runtime } = usePluginRenderContext();
  const [levelStore, setLevelStore] = usePluginConfigState<unknown>(PRICE_LEVELS_KEY, null);
  const alertsJson = useAppSelector((state) => state.config.pluginConfig[PRICE_ALERTS_STORE.pluginId]?.[PRICE_ALERTS_STORE.key]);
  const alertsOn = useAppSelector((state) => !state.config.disabledPlugins.includes(PRICE_ALERTS_STORE.pluginId));
  // The listing only changes with the chart's ticker; the last price moves
  // every tick, so it is read at the moment an alert is made.
  const freshListing = levelListing(spec, resolution.bufferedSeries ?? resolution.series);
  const listingRef = useRef(freshListing);
  listingRef.current = freshListing;
  const listing = useMemo(
    () => listingRef.current,
    [freshListing?.seriesId, freshListing?.key, freshListing?.target.symbol, freshListing?.target.exchange],
  );
  // The ticket's levels (its draft and working orders) move through the ticket, which reviews any change.
  const tradeRef = useRef(trade);
  tradeRef.current = trade;
  const editLevels = useCallback((edit: CompositeLevelEdit) => {
    const ticket = tradeRef.current;
    if (ticket?.levels.some((level) => level.id === edit.id)) {
      if (edit.kind === "move") ticket.moveLevel?.(edit.id, edit.value);
      return;
    }
    const key = listingRef.current?.key;
    if (!key) return;
    setLevelStore((current: unknown) => {
      const stored = parsePriceLevels(current);
      const next = editPriceLevels(stored, key, edit.kind === "remove" ? edit : { kind: edit.kind, id: edit.id, price: edit.value });
      // An edit that changed nothing writes nothing, so it never reaches sync.
      return next === stored ? current : next;
    });
  }, [setLevelStore]);
  const alertAtLevel = useCallback(async (price: number) => {
    const current = listingRef.current;
    if (!current) return;
    if (current.convertedFrom) {
      notify({ body: chartTemplate("Set the alert in {currency}, the listing's quote currency.", { currency: current.convertedFrom }), type: "error" });
      return;
    }
    const quote = resolveEntryData(getSharedMarketDataCoordinator()?.getQuoteEntry(current.instrument));
    const currency = quote?.currency || (/^[A-Z]{3}$/.test(current.unit) ? current.unit : "");
    const result = addLevelAlert(
      runtime.getConfigState<string>(PRICE_ALERTS_STORE.pluginId, PRICE_ALERTS_STORE.key),
      current.target,
      price,
      currentListingPrice(current),
      currency ? { currency, pence: isPenceQuotedLine(quote) } : undefined,
    );
    if ("error" in result) {
      notify({ body: chartTemplate("Saved alerts could not be read: {error}", { error: result.error }), type: "error" });
      return;
    }
    if (result.created) {
      await runtime.setConfigState(PRICE_ALERTS_STORE.pluginId, PRICE_ALERTS_STORE.key, result.json);
      syncAlertQuoteStream();
    }
    notify({
      body: `${chartText(result.created ? "Alert set" : "Alert already set")}: ${formatAlertDescription(result.alert)}`,
      type: "success",
    });
  }, [notify, runtime]);
  const chartLevels = useMemo<CompositeChartLevels | null>(() => {
    if (!listing) return null;
    const stored = parsePriceLevels(levelStore)[listing.key] ?? [];
    const alerts = alertsOn ? activePriceAlertsFor(alertsJson, listing.target) : [];
    const alerted = new Set(alerts.map((alert) => alert.targetPrice));
    const drawn = new Set(stored.map((level) => level.price));
    const alertOnly = [...new Map(alerts.filter((alert) => !drawn.has(alert.targetPrice))
      .map((alert) => [alert.targetPrice, alert] as const)).values()];
    return {
      seriesId: listing.seriesId,
      items: [
        ...(trade && researchTradeMatches(trade, { ...listing.instrument, exchange: listing.target.exchange }) ? trade.levels : []),
        ...stored.map((level) => ({
          id: level.id,
          value: level.price,
          color: alerted.has(level.price) ? ALERT_LEVEL_COLOR : level.color,
          editable: true,
          actionable: alertsOn && !alerted.has(level.price),
        })),
        ...alertOnly.map((alert) => ({
          id: `alert:${alert.id}`,
          value: alert.targetPrice,
          color: ALERT_LEVEL_COLOR,
          editable: false,
          actionable: false,
        })),
      ],
      onEdit: editLevels,
      ...(alertsOn ? { action: { label: "alert", title: "Alert at Level", run: (level) => { void alertAtLevel(level.value); } } } : {}),
    };
  }, [alertAtLevel, alertsJson, alertsOn, editLevels, levelStore, listing, trade?.levels, trade?.contract]);
  // A yen pair's chart marks Japan's interventions in it, from the Ministry of Finance's releases.
  const [interventions, setInterventions] = useState<FxInterventionsPayload | null>(null);
  const wantsInterventions = chartInterventionPair(spec) !== null;
  useEffect(() => {
    if (!wantsInterventions) return;
    let live = true;
    // The loader answers null when the record cannot be read; anything else is logged.
    loadFxInterventions().then((payload) => { if (live) setInterventions(payload); },
      logFailure("chart-composer.pane", "Showing yen interventions failed"));
    return () => { live = false; };
  }, [wantsInterventions]);
  const chartSeries = resolution.bufferedSeries ?? resolution.series;
  const interventionMarks = useMemo(
    () => wantsInterventions ? chartInterventions(spec, chartSeries, interventions) : null,
    [chartSeries, interventions, spec, wantsInterventions],
  );
  // A futures formula marks the days its legs roll, as `history` marks a front month's.
  const chartEvents = useMemo(() => {
    const rolls = formulaRollEvents(chartSeries);
    if (rolls.length === 0) return interventionMarks;
    const merge = (events: readonly CompositeChartEvent[]) => events.every(isRollEvent) ? [chartText("Rolls")]
      : events.some(isRollEvent) ? [] : interventionMarks?.merge(events) ?? [];
    return { events: [...interventionMarks?.events ?? [], ...rolls], merge };
  }, [chartSeries, interventionMarks, language]);
  const [interactionCaptured, setInteractionCapturedState] = useState(false);
  // Typing in quick-add must not freeze the plot: it only takes the keyboard.
  const [modalCaptured, setModalCaptured] = useState(false);
  const [quickAddWidth, setQuickAddWidth] = useState(14);
  const interactionCaptureRef = useRef(false);
  const interactionCaptureSourcesRef = useRef(new Set<string>());
  const indicatorsDialogRef = useRef<MultiSelectDialogButtonHandle | null>(null);
  // The Indicators dialog keeps the callbacks it opened with; reading the spec
  // through this ref keeps a toggle from undoing a period edit made meanwhile.
  const specRef = useRef(spec);
  specRef.current = spec;
  const studyOptions = useMemo(() => localizeChartOptions(chartStudyOptionsFor(spec), language), [language, spec]);
  const formulaOptions = useMemo(() => localizeChartOptions(CHART_FORMULA_OPTIONS, language), [language]);
  const updateSpec = useCallback((nextSpec: ChartSpec) => {
    specRef.current = nextSpec;
    setSpec(nextSpec);
  }, [setSpec]);
  // Picking an anchor on the plot starts once the Indicators dialog is out of the way.
  const [pickingAnchor, setPickingAnchor] = useState(false);
  const pickAnchorAfterDialogRef = useRef(false);
  const anchorInputRef = useRef<ResolvedSeries | undefined>(undefined);
  const avwapInputId = spec.studies.find((study) => study.kind === "anchored-vwap" && study.id.startsWith("builtin:"))?.inputSeriesIds[0];
  anchorInputRef.current = (resolution.bufferedSeries ?? resolution.series).find((entry) => entry.id === avwapInputId);
  const editVwapAnchors = useCallback(async (): Promise<string | { close: true } | void> => {
    const anchors = builtinVwapAnchors(specRef.current);
    const labels = new Map((resolution.legendSeries ?? []).map((entry) => [entry.id, entry.label] as const));
    const choice = await choiceDialog(dialog, {
      title: chartText("VWAP anchors"),
      choices: [
        { id: "pick", label: chartText("Pick a bar on the chart") },
        { id: "date", label: chartText("Enter a date") },
        ...anchors.map((anchor) => {
          const avwap = [...labels].find(([id]) => id.endsWith(`:${anchor}`))?.[1];
          return { id: `remove:${anchor}`, label: chartTemplate("Remove {anchor}", { anchor: avwap ?? new Date(anchor).toISOString().slice(0, 16).replace("T", " ") }) };
        }),
      ],
      logSource: "chart-composer.pane",
      logMessage: "Open VWAP anchor choices failed",
    });
    if (choice === "pick") {
      pickAnchorAfterDialogRef.current = true;
      return { close: true };
    }
    if (choice?.startsWith("remove:")) {
      const anchor = Number(choice.slice("remove:".length));
      const nextSpec = setBuiltinVwapAnchors(specRef.current, anchors.filter((entry) => entry !== anchor));
      updateSpec(nextSpec);
      return chartLabel(chartStudySettingLabel("anchored-vwap", nextSpec));
    }
    if (choice !== "date") return;
    const text = await textPromptDialog(dialog, {
      title: chartText("Anchor VWAP at"),
      placeholder: "2026-09-30 or 2026-09-30 10:00",
      confirmLabel: chartText("Anchor"),
      width: 44,
      logSource: "chart-composer.pane",
      logMessage: "Open VWAP date prompt failed",
    });
    if (!text) return;
    const anchor = parseVwapAnchor(text, anchorInputRef.current);
    if (anchor === null) {
      notify({ body: chartTemplate("No bar at {text}. Use a date like 2026-09-30 or 2026-09-30 10:00.", { text }), type: "error" });
      return;
    }
    const nextSpec = setBuiltinVwapAnchors(specRef.current, [...builtinVwapAnchors(specRef.current), anchor]);
    updateSpec(nextSpec);
    return chartLabel(chartStudySettingLabel("anchored-vwap", nextSpec));
  }, [dialog, language, notify, resolution.legendSeries, updateSpec]);
  const studySettingsAction = useMemo<MultiSelectRowAction>(() => ({
    label: "Period",
    shortcut: "p",
    labelFor: (value) => chartText(value === "anchored-vwap" ? "Anchors" : value === "vwap" ? "Bands" : value === "volume-profile" ? "Rows" : "Period"),
    shortcutFor: (value) => value === "anchored-vwap" ? "a" : value === "vwap" ? "b" : value === "volume-profile" ? "n" : "p",
    appliesTo: (value, selected) => selected && (isPeriodStudy(value) || isNumberSettingStudy(value) || value === "anchored-vwap"),
    run: async (value) => {
      if (value === "anchored-vwap") return editVwapAnchors();
      const promptNumber = (title: string, initialValue: number, min: number, max: number) => (
        dialog.prompt<number>({
          content: (ctx: PromptContext<number>) => (
            <NumberPromptDialog
              {...ctx}
              title={title}
              initialValue={initialValue}
              min={min}
              max={max}
              invalidMessage={chartTemplate("Whole number from {min} to {max}", { min, max })}
            />
          ),
        })
      );
      if (isNumberSettingStudy(value)) {
        const { min, max } = STUDY_NUMBER_SETTINGS[value];
        const current = builtinStudySetting(specRef.current, value);
        const title = chartText(value === "vwap" ? "VWAP bands (standard deviations, 0 for none)" : "Volume profile rows");
        const next = await promptNumber(title, current, min, max);
        if (next === undefined || next === current) return;
        const nextSpec = setBuiltinStudySetting(specRef.current, value, next);
        updateSpec(nextSpec);
        return chartLabel(chartStudySettingLabel(value, nextSpec));
      }
      if (!isPeriodStudy(value)) return;
      const current = builtinStudyPeriod(specRef.current, value) ?? STUDY_PERIOD_MIN;
      const next = await promptNumber(chartLabel(chartStudyPeriodTitle(value)), current, STUDY_PERIOD_MIN, STUDY_PERIOD_MAX);
      if (next === undefined || next === current) return;
      const nextSpec = setBuiltinStudyPeriod(specRef.current, value, next);
      updateSpec(nextSpec);
      return chartLabel(chartStudySettingLabel(value, nextSpec));
    },
  }), [dialog, editVwapAnchors, language, updateSpec]);
  // Each selected study's colour, on a line under the list: Auto is the theme's, which follows the theme.
  const studyColorChoice = useMemo<MultiSelectRowChoice>(() => ({
    label: chartText("Colour"),
    shortcut: "c",
    appliesTo: (_value, selected) => selected,
    valueFor: (value) => builtinStudyColor(specRef.current, value as BuiltinStudySelection) ?? AUTO_COLOR,
    next: (choice) => nextChartPaletteColor(choice === AUTO_COLOR ? undefined : choice, true) ?? AUTO_COLOR,
    onChange: (value, choice) => {
      updateSpec(setBuiltinStudyColor(specRef.current, value as BuiltinStudySelection, choice === AUTO_COLOR ? undefined : choice));
    },
    render: ({ value, choice, disabled, onPick }) => (
      <ChartColorChoice
        label={chartTemplate("{study} colour", { study: chartLabel(chartStudySettingLabel(value as BuiltinStudySelection, specRef.current)) })}
        value={choice === AUTO_COLOR ? undefined : choice}
        disabled={disabled}
        onChange={(color) => onPick(color ?? AUTO_COLOR)}
      />
    ),
  }), [language, updateSpec]);
  const timePick = useMemo(() => pickingAnchor ? {
    label: "anchor here",
    onPick: (date: Date) => {
      setPickingAnchor(false);
      updateSpec(setBuiltinVwapAnchors(specRef.current, [...builtinVwapAnchors(specRef.current), date.getTime()]));
    },
    onCancel: () => setPickingAnchor(false),
  } : null, [pickingAnchor, updateSpec]);
  // The ticket beside the chart asks for a price: a press on the plot, or Enter at the cursor, sets it.
  const tradeOnChart = !!trade && !!listing && researchTradeMatches(trade, { ...listing.instrument, exchange: listing.target.exchange });
  const pricePick = useMemo(() => tradeOnChart && trade?.picking && trade.finishPick && trade.cancelPick ? {
    label: chartTemplate("set {label}", { label: trade.picking.label }), onPick: trade.finishPick, onCancel: trade.cancelPick,
  } : null, [language, tradeOnChart, trade?.picking, trade?.finishPick, trade?.cancelPick]);
  const formulasDialogRef = useRef<MultiSelectDialogButtonHandle | null>(null);
  const indicatorsDisabled = !isPriceStudyTarget(spec);
  const formulasDisabled = spec.series.filter((series) => series.visible !== false).length < 2;
  const setInteractionCaptured = useCallback((source: string, captured: boolean) => {
    const sources = interactionCaptureSourcesRef.current;
    if (captured) sources.add(source);
    else sources.delete(source);
    const next = sources.size > 0;
    setModalCaptured([...sources].some((entry) => entry !== QUICK_ADD_CAPTURE));
    if (interactionCaptureRef.current === next) return;
    interactionCaptureRef.current = next;
    setInteractionCapturedState(next);
    onCapture?.(next);
  }, [onCapture]);
  const setIndicatorsOpen = useCallback((open: boolean) => {
    setInteractionCaptured("indicators", open);
    if (open || !pickAnchorAfterDialogRef.current) return;
    pickAnchorAfterDialogRef.current = false;
    setPickingAnchor(true);
  }, [setInteractionCaptured]);
  const setFormulasOpen = useCallback(
    (open: boolean) => setInteractionCaptured("formulas", open),
    [setInteractionCaptured],
  );
  const surfaceInteractive = !dialogOpen && !interactionCaptured;
  /** The plot keeps its pointer unless something modal is actually covering it. */
  const surfacePointerInteractive = !dialogOpen && !modalCaptured;
  const shortcutActive = focused && surfaceInteractive;
  const activatePane = useCallback(() => {
    if (!focused) dispatch({ type: "FOCUS_PANE", paneId });
  }, [dispatch, focused, paneId]);
  const clearRuntimeViewportTimer = useCallback(() => {
    if (runtimeViewportTimerRef.current === null) return;
    clearTimeout(runtimeViewportTimerRef.current);
    runtimeViewportTimerRef.current = null;
  }, []);
  useEffect(() => clearRuntimeViewportTimer, [clearRuntimeViewportTimer]);
  // The view this pane last saved, so its own write coming back through the
  // settings is not mistaken for another device's view: that would cancel the
  // load a pan still in progress has scheduled and put its window back.
  const savedInteractionViewportRef = useRef<string | null>(null);
  useEffect(() => {
    if (persistedInteractionViewport && requestViewportOwnerRef.current === authoredViewportKey
      && JSON.stringify(persistedInteractionViewport) === savedInteractionViewportRef.current) return;
    clearRuntimeViewportTimer();
    const restored = runtimeViewportFromSetting(
      persistedInteractionViewport,
      authoredViewportKey,
    );
    adaptiveViewportRef.current = restored?.adaptiveViewport ?? null;
    requestViewportRef.current = restored?.requestViewport ?? null;
    requestViewportOwnerRef.current = authoredViewportKey;
    setRuntimeViewportState((current) => current?.key === authoredViewportKey ? current : restored);
    if (persistedInteractionViewport && !restored) setStoredInteractionViewport(null);
  }, [authoredViewportKey, clearRuntimeViewportTimer, persistedInteractionViewport, setStoredInteractionViewport]);
  // The bars loaded so far, and whether the source has said nothing older exists.
  const loadedHistory = useMemo(() => loadedMarketHistory(plottedSeries), [plottedSeries]);
  const loadedHistoryRef = useRef(loadedHistory);
  loadedHistoryRef.current = loadedHistory;
  // The newest bar seen at all: bars loaded for a moved view (finer ones, after
  // a zoom) can end before it, and a pan forward then has more to ask for.
  const newestBarRef = useRef(Number.NEGATIVE_INFINITY);
  if (loadedHistory) newestBarRef.current = Math.max(newestBarRef.current, loadedHistory.end);
  // A window asked for and not answered yet: the result's view ends where the request does once it lands.
  const loadingWindowRef = useRef<{ end: number; at: number } | null>(null);
  const resultViewportEnd = resolution.viewport?.end.getTime() ?? null;
  if (loadingWindowRef.current && resultViewportEnd !== null
    && Math.abs(resultViewportEnd - loadingWindowRef.current.end) < 1_000) loadingWindowRef.current = null;
  const commitRuntimeViewport = useCallback((save = true) => {
    const requestViewport = requestViewportRef.current;
    if (!requestViewport) return;
    const adaptiveViewport = spec.viewport.resolution === "auto"
      ? adaptiveViewportRef.current
      : null;
    loadingWindowRef.current = { end: requestViewport.end.getTime(), at: Date.now() };
    setRuntimeViewportState({
      key: authoredViewportKey,
      adaptiveViewport,
      requestViewport,
    });
    if (!save) return;
    const saved = {
      authoredViewportKey,
      start: requestViewport.start.toISOString(),
      end: requestViewport.end.toISOString(),
      adaptive: adaptiveViewport !== null,
    } satisfies ChartInteractionViewport;
    savedInteractionViewportRef.current = JSON.stringify(parseChartInteractionViewport(saved));
    setStoredInteractionViewport(saved);
  }, [authoredViewportKey, setStoredInteractionViewport, spec.viewport.resolution]);
  const handleChartViewportChange = useCallback((
    next: { start: Date; end: Date } | null,
    _interaction: "pan" | "reset" | "zoom",
  ) => {
    clearRuntimeViewportTimer();
    if (!next) {
      adaptiveViewportRef.current = null;
      requestViewportRef.current = null;
      loadingWindowRef.current = null;
      setRuntimeViewportState(null);
      setStoredInteractionViewport(null);
      return;
    }
    const start = next.start.getTime();
    const end = next.end.getTime();
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return;
    const viewport = { start: new Date(start), end: new Date(end) };
    requestViewportRef.current = viewport;
    requestViewportOwnerRef.current = authoredViewportKey;
    // A pan can leave the window a provider serves at the current resolution
    // just as a zoom can, so both re-pick.
    if (spec.viewport.resolution === "auto") adaptiveViewportRef.current = viewport;
    // Bars are asked for while the view is still moving, once it comes within
    // half a screen of the oldest loaded one (or of the newest, when newer
    // ones exist), so a long pan keeps going instead of running into the end
    // of what is loaded and waiting for the pointer to rest.
    const loaded = loadedHistoryRef.current;
    const loading = loadingWindowRef.current;
    const reach = (end - start) / 2;
    const nearOldest = !!loaded && !loaded.complete && start - loaded.start < reach;
    const nearNewest = !!loaded && loaded.end < newestBarRef.current - reach / 10 && loaded.end - end < reach;
    if ((nearOldest || nearNewest) && (!loading || Date.now() - loading.at > LOAD_AHEAD_TIMEOUT_MS)) {
      commitRuntimeViewport(false);
    }
    runtimeViewportTimerRef.current = globalThis.setTimeout(() => {
      runtimeViewportTimerRef.current = null;
      commitRuntimeViewport();
    }, AUTO_VIEWPORT_DEBOUNCE_MS);
  }, [authoredViewportKey, clearRuntimeViewportTimer, commitRuntimeViewport, setStoredInteractionViewport, spec.viewport.resolution]);
  // The view the pane keeps (the window a pan asked for, the one saved with the
  // pane and restored when it reopens) is the pane's to clear with the chart's
  // own, whether or not the chart holds a moved view of its own.
  useChartViewResetListener(() => {
    if (activeRuntimeViewport || requestViewportRef.current) handleChartViewportChange(null, "reset");
  });
  usePaneSharePreparation(paneId, async () => {
    if (runtimeViewportTimerRef.current !== null) {
      clearRuntimeViewportTimer();
      commitRuntimeViewport();
    }
    await new Promise((resolve) => setTimeout(resolve, SHARE_SETTLE_DELAY_MS));
  });

  const barsNotice = describeBars ? chartBarsNotice(spec, resolution.series) : null;
  useRemoteUiNode(barsNotice ? { role: "report-notice", label: "Chart bars", getMetadata: () => ({ text: barsNotice }) } : null);

  useRemoteUiNode({
    role: "chart-data",
    label: "Rendered chart composer data",
    metadata: chartComposerSemanticMetadata(
      spec,
      resolution,
      activeRuntimeViewport?.requestViewport ?? chartViewport,
    ),
  });

  const withPromptCapture = useCallback(async (action: () => Promise<void>) => {
    setInteractionCaptured("prompt", true);
    try {
      await action();
    } finally {
      setInteractionCaptured("prompt", false);
    }
  }, [setInteractionCaptured]);

  const openSeriesEditor = useCallback(() => withPromptCapture(async () => {
    const next = await dialog.prompt<ChartSpec | null>({
      closeOnClickOutside: true,
      size: "large",
      content: (context: PromptContext<ChartSpec | null>) => (
        <SeriesEditorDialog {...context} initialSpec={spec} />
      ),
    }).catch(logFailure("chart-composer.pane", "Open chart series editor failed", null));
    if (next) setSpec(next);
  }), [dialog, setSpec, spec, withPromptCapture]);

  const resetChartView = useChartViewReset();
  /** The range the bar shows as selected; a fixed window or a period count leaves a range to pick. */
  const rangeReselects = !spec.viewport.dateWindow && spec.viewport.maxPoints === undefined;
  const setRange = useCallback((choice: ChartRangeChoice) => {
    const current = spec.viewport;
    const range = withChartRange(current, choice).range;
    const changesSession = range === "1D" ? current.resolution === "1d"
      : current.range === "1D" && current.resolution === "auto";
    const resolution = changesSession && priceComparisonSeriesIds(spec) ? comparisonPresetResolution(range) : current.resolution;
    // The range already showing: a view moved off it goes back to it, as `0` does.
    if (rangeReselects && choice === chartRangeChoice(current) && resolution === current.resolution) {
      resetChartView();
      return;
    }
    setSpec({ ...spec, viewport: { ...withChartRange(current, choice), resolution } });
  }, [rangeReselects, resetChartView, setSpec, spec]);
  // The newest hours of a session are offered on a chart of a market series' own prices.
  const rangeChoices = chartRangeChoices(hasMarketSeries && !priceComparisonSeriesIds(spec));
  const shownRange = chartRangeChoice(spec.viewport);
  const shorterRange = adjacentChartRange(rangeChoices, shownRange, -1);
  const longerRange = adjacentChartRange(rangeChoices, shownRange, 1);
  const stepRange = useCallback((direction: -1 | 1) => {
    const next = direction < 0 ? shorterRange : longerRange;
    if (next) setRange(next);
  }, [longerRange, setRange, shorterRange]);
  const setResolution = useCallback((next: ChartResolution) => {
    setSpec({ ...spec, viewport: { ...spec.viewport, resolution: next } });
  }, [setSpec, spec]);
  // `{` and `}` step through the sizes `b` lists, from the bars shown (Auto's too), and stop at either end.
  const stepSizes = useMemo(
    () => dialogResolutions.filter((value): value is ChartBarSize => value !== "auto"),
    [dialogResolutions],
  );
  const shownBarSize: ChartBarSize | null = spec.viewport.resolution === "auto"
    ? resolution.barSize ?? resolution.resolution ?? null
    : spec.viewport.resolution;
  const finerBars = shownBarSize ? adjacentChartBarSize(stepSizes, shownBarSize, -1) : null;
  const coarserBars = shownBarSize ? adjacentChartBarSize(stepSizes, shownBarSize, 1) : null;
  const stepBars = useCallback((direction: -1 | 1) => {
    const next = direction < 0 ? finerBars : coarserBars;
    if (next) setResolution(next);
  }, [coarserBars, finerBars, setResolution]);
  useEffect(() => {
    if (
      spec.viewport.resolution === "auto"
      || availableResolutions.includes(spec.viewport.resolution)
    ) {
      return;
    }
    setResolution("auto");
  }, [availableResolutions, setResolution, spec.viewport.resolution]);
  const openResolutionPicker = useCallback(() => withPromptCapture(async () => {
    const next = await choiceDialog(dialog, {
      title: chartText("Bar Size"),
      selectedChoiceId: spec.viewport.resolution,
      choices: [
        ...dialogResolutions.map((value) => ({
          id: value,
          label: chartText(formatChartResolution(value)),
          description: describeChartResolution(value),
        })),
        ...(hasMarketSeries ? [{ id: CUSTOM_BAR_SIZE_CHOICE, label: chartText("Custom…"), description: "Type any number of minutes, hours, days, weeks or months." }] : []),
      ],
      logSource: "chart-composer.pane",
      logMessage: "Open chart bar size choices failed",
    });
    if (next === CUSTOM_BAR_SIZE_CHOICE) {
      // A row picked with the mouse closes on mousedown; the field opens after the
      // click has placed the focus, or the desktop leaves it on the dialog.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const typed = await textPromptDialog(dialog, {
        title: chartText("Custom Bar Size"),
        placeholder: "10m, 90m, 4h, 2D, 3W, 6mo",
        confirmLabel: "Chart",
        width: 44,
        logSource: "chart-composer.pane",
        logMessage: "Open custom chart bar size prompt failed",
      });
      if (!typed) return;
      const size = parseChartBarSize(typed);
      const count = /^\s*(\d+)\s*M\s*$/.exec(typed)?.[1];
      if (!size) {
        notify({
          body: count
            ? chartTemplate("Write {count}m for {count} minutes or {count}mo for {count} months.", { count })
            : chartTemplate("{input} is not a bar size. Use a number and a unit: 10m, 4h, 2D, 3W, 6mo; up to a day of minutes or hours, a year of days or weeks, or 12 months.", { input: typed }),
          type: "error",
        });
        return;
      }
      if (!availableOf(withChartBarSize([], size)).includes(size)) {
        notify({ body: chartTemplate("{size} bars are unavailable for this range.", { size: formatChartResolution(size) }), type: "error" });
        return;
      }
      setResolution(size);
      return;
    }
    if (dialogResolutions.includes(next as ChartResolution)) setResolution(next as ChartResolution);
  }), [
    availableOf,
    dialog,
    dialogResolutions,
    hasMarketSeries,
    notify,
    setResolution,
    spec.viewport.resolution,
    withPromptCapture,
  ]);
  const toggleSeries = useCallback((seriesId: string) => {
    const next = toggleChartSeries(spec, seriesId);
    if (next !== spec) setSpec(next);
  }, [setSpec, spec]);
  const isSeriesToggleable = useCallback(
    (series: { id: string }) => baseSeriesIds.has(series.id) && canToggleChartSeries(spec, series.id),
    [baseSeriesIds, spec],
  );
  const handleQuickAddActiveChange = useCallback(
    (active: boolean) => setInteractionCaptured(QUICK_ADD_CAPTURE, active),
    [setInteractionCaptured],
  );
  const bindings = useKeybindings();
  useShortcut((event) => {
    if (interactionCaptureRef.current || dialogOpen) return;
    const shortcut = resolveChartComposerShortcut(event, RANGES.length, bindings);
    if (!shortcut) return;
    // A chart with no bar sizes to step leaves the view keys to the pane.
    if (typeof shortcut !== "string" && shortcut.type === "step-bars" && stepSizes.length === 0) return;
    event.preventDefault();
    event.stopPropagation();

    if (typeof shortcut !== "string") {
      if (shortcut.type === "range") setRange(RANGES[shortcut.index]!);
      else if (shortcut.type === "step-range") stepRange(shortcut.direction);
      else stepBars(shortcut.direction);
      return;
    }
    switch (shortcut) {
      case "reload":
        resolution.reload();
        return;
      case "series":
        void openSeriesEditor();
        return;
      case "resolution":
        if (dialogResolutions.length > 1) void openResolutionPicker();
    }
  }, { enabled: focused && !dialogOpen });

  const comparisonNotice = resolution.priceComparison?.notice;
  const comparisonHasNoWindow = resolution.priceComparison?.start === null;
  // A partial history seed cannot establish that the requested comparison failed.
  const comparisonUnavailable = comparisonHasNoWindow && !resolution.loading
    ? "Comparison unavailable: need two shared dates and a nonzero baseline."
    : null;
  const loading = resolution.loading || listings.pending;
  // A bare code several companies list asks which, as `quote` does, before anything else is said.
  const statusError = listings.errors[0] ?? resolution.errors[0];
  // A spread or formula error names its legs and their units; the study's name adds nothing to it.
  const formulaStudy = spec.studies.find((study) => (study.kind === "spread" || study.kind === "formula")
    && statusError?.startsWith(`${studyMessageName(study)}: `));
  const statusErrorNotice = formulaStudy ? statusError?.slice(`${studyMessageName(formulaStudy)}: `.length) : statusError;
  // Failed series name what was asked for in errors and their display label in warnings.
  const errorSeries = spec.series.find((entry) => statusError?.startsWith(`${seriesMessageName(entry)}: `));
  const errorMessage = errorSeries ? statusError?.slice(`${seriesMessageName(errorSeries)}: `.length) : undefined;
  // The label the resolver wrote its warnings with, before the legend named the company.
  const errorSeriesLabel = (resolution.legendSeries?.find((entry) => entry.id === errorSeries?.id)
    ?? legendSeries?.find((entry) => entry.id === errorSeries?.id))?.label;
  const duplicateErrorNotices = new Set([statusError, errorMessage,
    errorSeriesLabel && errorMessage ? `${errorSeriesLabel}: ${errorMessage}` : undefined]);
  // A failed shared window empties every compared leg; one comparison message explains it.
  const comparisonEmptyNotices = new Set(comparisonHasNoWindow
    ? resolution.legendSeries?.filter((entry) => resolution.priceComparison?.seriesIds.includes(entry.id))
      .map((entry) => `${entry.label}: no observations in the selected date range.`)
    : []);
  // A charted listing that no longer trades is said in the footer itself: "Delisted Oct 27, 2022" when it
  // is the chart's one listing, which the title names, else "TWTR: Delisted Oct 27, 2022" for each.
  const delistings = resolution.delistings;
  const chartedListings = new Set(spec.series.flatMap((entry) => entry.source.kind === "security" ? [entry.source.instrument.symbol] : []));
  const delistingKey = delistings?.length === 1 && chartedListings.size === 1 ? delistings[0]!.label
    : delistings?.map((delisting) => delisting.notice).join(" · ") ?? "";
  const statusWarnings = resolution.warnings.filter((warning) => (
    warning !== FINANCIAL_VINTAGE_NOTICE && warning !== SEC_EPS_BASIS_NOTICE && warning !== comparisonNotice
    && !delistings?.some((delisting) => delisting.notice === warning)
    && !FORWARD_VALUATION_BASIS_NOTICES.has(warning)
    && !duplicateErrorNotices.has(warning) && !comparisonEmptyNotices.has(warning)
    && !spec.studies.some((study) => (
      (study.kind === "ratio" && warning.startsWith(`${studyMessageName(study)}: ratio inputs use different currencies (`)
        && warning.endsWith("); raw values are not FX-converted."))
      || (study.kind === "correlation" && warning.startsWith(`${studyMessageName(study)}: correlation mixes `)
        && warning.endsWith("; only matching observation times contribute."))
    ))
  ));
  const statusComparisonNotice = comparisonUnavailable ?? comparisonNotice;
  const statusNotices = [...new Set([...(statusErrorNotice ? [statusErrorNotice] : []), ...listings.errors, ...listings.notices,
    ...(statusComparisonNotice ? [statusComparisonNotice] : []), ...statusWarnings])];
  usePaneNoticeFooter({
    registrationId: `${footerId}:notices`,
    notices: statusNotices,
    states: [statusErrorNotice, ...listings.errors],
    focused: shortcutActive,
    title: chartText("Chart data"),
    displayNotice: chartMessage,
    explains: resolution.priceComparison && !comparisonNoticeWarns(resolution.priceComparison) ? [resolution.priceComparison.notice] : undefined,
  });

  // Footer registrations compare presentation, so their callbacks must read current actions.
  const currentActionsRef = useRef({ openSeriesEditor, openResolutionPicker, stepRange, stepBars });
  currentActionsRef.current = { openSeriesEditor, openResolutionPicker, stepRange, stepBars };
  const footerSeries = useCallback(() => { void currentActionsRef.current.openSeriesEditor(); }, []);
  const footerResolution = useCallback(() => { void currentActionsRef.current.openResolutionPicker(); }, []);
  // The step keys as the user has them bound: the footer names each pair once, the menu each key.
  const rangeKeys = navigationPairLabel(bindings, "subview");
  const barKeys = stepSizes.length > 0 ? navigationPairLabel(bindings, "view") : "";
  const openIndicators = useCallback((event?: PaneFooterPressEvent) => {
    indicatorsDialogRef.current?.open(footerAnchorPoint(event));
  }, []);
  const openFormulas = useCallback((event?: PaneFooterPressEvent) => {
    formulasDialogRef.current?.open(footerAnchorPoint(event));
  }, []);

  const anchoredVwapOn = selectedStudies.includes("anchored-vwap");
  useEffect(() => {
    if (!anchoredVwapOn) setPickingAnchor(false);
  }, [anchoredVwapOn]);
  const anchorable = anchoredVwapOn && !pickingAnchor;
  const footerAnchor = useCallback(() => setPickingAnchor(true), []);
  // A dataset (CHOKE's transits) panned or zoomed back from its newest
  // observation says how far its data goes, as its legend dates a value.
  const newestBeyondView = useMemo(() => {
    const end = viewport?.end.getTime();
    if (!activeRuntimeViewport || !isDatasetChart(spec) || end === undefined || !Number.isFinite(end)) return null;
    let newest = Number.NEGATIVE_INFINITY;
    for (const entry of plottedSeries) {
      for (const point of entry.points) {
        const time = point.date.getTime();
        if (point.value != null && Number.isFinite(time) && time > newest) newest = time;
      }
    }
    return newest > end ? formatCompositeDatasetDate(new Date(newest), end) : null;
  }, [activeRuntimeViewport, plottedSeries, spec, viewport]);
  // A series a failed refresh left on a saved copy says when that copy was saved, as every pane does.
  const savedAt = resolution.savedAt;
  // Signed out or free, a market series' latest bars are built from delayed quotes.
  const marketInstruments = useMemo(() => (delayFooter ? spec.series.flatMap((entry) => (
    entry.source.kind === "security" && isMarketFieldId(entry.source.fieldId) ? [entry.source.instrument] : []
  )) : []), [delayFooter, spec.series]);
  const marketQuotes = useQuoteEntries(marketInstruments);
  // Signed out no stream feeds a chart's quotes: without real-time access the chart reads them once to know which are late.
  const { hasLiveAccess } = usePlanAccess();
  const marketQuoteKey = marketInstruments.map(buildQuoteKey).join("\u001f");
  useEffect(() => {
    const coordinator = getSharedMarketDataCoordinator();
    if (hasLiveAccess || !coordinator) return;
    for (const instrument of marketInstruments) {
      void coordinator.loadQuote(instrument).catch(logFailure("chart-composer.pane", "Loading a chart quote failed"));
    }
  }, [hasLiveAccess, marketQuoteKey]);
  const candleCountdown = useMemo(() => countdownOn === true ? chartCandleCountdown(spec, plottedSeries) : undefined,
    [countdownOn, plottedSeries, spec]);
  const barStatuses = useMemo(() => chartBarStatuses(spec, plottedSeries), [spec, plottedSeries]);
  const setResearchBarStatus = useContext(ChartBarStatusContext);
  const showsBarStatus = barStatuses.length > 0;
  useEffect(() => {
    setResearchBarStatus?.(showsBarStatus);
    return () => setResearchBarStatus?.(false);
  }, [setResearchBarStatus, showsBarStatus]);
  const quoteDelay = useQuoteDelayFooter(
    Array.from(marketQuotes, ([key, entry]) => barStatuses.some((status) => status.key === key) ? null : resolveEntryData(entry)),
    "chart-delay",
    Math.max(0, ...barStatuses.map(({ delay }) => delay ?? 0)),
  );
  const venueStatusText = [...new Set(barStatuses.flatMap(({ venue }) => venue
    ? [coinPriceVenueText({ priceVenue: venue.venue, dataSource: "live", lastUpdated: venue.asOf })] : []))].join(" · ");
  // Only cite publishers when they account for every line on the chart.
  const seriesPublishers = plottedSeries.every((entry) => (entry.nativeFrequency === "monthly" || entry.expression?.startsWith("CAP:macro:")) && entry.attribution?.publisher)
    ? [...new Set(plottedSeries.map((entry) => entry.attribution?.publisher))].join(" · ") : "";
  const dailyReadings = resolution.priceComparison ? [] : mixedDailyReadings(plottedSeries);
  const dailyReadingText = dailyReadings.map(({ text }) => text).join(" · ");
  const dailyReadingShort = dailyReadings.map(({ short }) => short).join(" · ");
  const comparisonGap = resolution.priceComparison?.incompleteSessions;
  useRemoteUiNode(dailyReadingText ? { role: "own-status", label: "Separate daily sessions" } : null);
  usePaneFooter(footerId, () => ({
    info: [
      ...(delistingKey ? [{ id: "delisted", notice: delistings?.map(({ notice }) => notice).join(" "), parts: [{ text: delistingKey, tone: "warning" as const }] }] : []),
      ...savedCopyFooterInfo([savedAt], loading),
      ...(seriesPublishers ? [{ id: "publishers", parts: [{ text: seriesPublishers, tone: "muted" as const }] }] : []),
      ...(venueStatusText ? [{ id: "bar-venue", asOf: true, parts: [{ text: venueStatusText, tone: "muted" as const }] }] : []),
      ...(loading
        ? [{ id: "loading", progress: true, parts: [{ text: chartText("loading"), tone: "muted" as const }] }]
        : pickingAnchor
          ? [{ id: "anchor", parts: [{ text: chartText("pick a bar to anchor VWAP"), tone: "muted" as const }] }]
          : newestBeyondView
            ? [{ id: "newest", asOf: true, parts: [{ text: chartTemplate("newest {date}", { date: newestBeyondView }), tone: "muted" as const }] }]
            : []),
      ...(comparisonGap ? [{ id: "daily-comparison-gap", capture: true, holdsPlace: true, notice: comparisonGap.replace(COMPARISON_GAP_WORDS, (words) => chartText(words)),
        parts: [{ text: comparisonGap.replace(COMPARISON_GAP_WORDS, (words) => chartText(words)), tone: "warning" as const }],
        variants: [[{ text: chartText(COMPARISON_GAP), tone: "warning" as const }]],
      }] : []),
      ...(dailyReadingText ? [{ id: "daily-readings", capture: true, holdsPlace: true,
        parts: [{ text: dailyReadingText, tone: "muted" as const }],
        variants: [[{ text: dailyReadingShort, tone: "muted" as const }]],
      }] : quoteDelay ? [quoteDelay] : []),
    ],
    hints: [
      // One key opens the ticket, which chooses Buy or Sell; [s]eries keeps its key with trading on.
      ...(trade?.available ? [{ id: "trade", key: "t", label: chartHint("Trade", "rade"), title: chartText("Open the trade panel"), onPress: () => trade.open(), disabled: trade.busy }] : []),
      { id: "series", key: "s", label: chartHint("Series", "eries"), onPress: footerSeries },
      { id: "indicators", key: "i", label: chartHint("Indicators", "ndicators"), onPress: openIndicators, disabled: indicatorsDisabled },
      { id: "formulas", key: "f", label: chartHint("Formulas", "ormulas"), onPress: openFormulas, disabled: formulasDisabled },
      // The pairs only name their keys: each direction is its own entry in the menu below.
      ...(rangeKeys ? [{ id: "range-step", key: rangeKeys, label: chartHint("range", " range"), title: chartText("Shorter or Longer Range") }] : []),
      { id: "resolution", key: "b", label: chartHint("Bar Size", "ars"), title: chartText("Bar Size"), onPress: footerResolution },
      ...(barKeys ? [{ id: "bar-size-step", key: barKeys, label: chartHint("bar size", " bar size"), title: chartText("Finer or Coarser Bars") }] : []),
      ...(anchorable ? [{ id: "vwap-anchor", key: "v", label: chartHint("Anchor VWAP", "wap anchor"), title: chartText("Anchor VWAP"), onPress: footerAnchor }] : []),
    ],
    menu: [
      { id: "range-shorter", label: chartText("Shorter Range"), accelerator: navigationKeyLabel(bindings, "prev-subview"), enabled: !!shorterRange,
        onSelect: () => currentActionsRef.current.stepRange(-1) },
      { id: "range-longer", label: chartText("Longer Range"), accelerator: navigationKeyLabel(bindings, "next-subview"), enabled: !!longerRange,
        onSelect: () => currentActionsRef.current.stepRange(1) },
      ...(stepSizes.length > 0 ? [
        { id: "bars-finer", label: chartText("Finer Bars"), accelerator: navigationKeyLabel(bindings, "prev-view"), enabled: !!finerBars,
          onSelect: () => currentActionsRef.current.stepBars(-1) },
        { id: "bars-coarser", label: chartText("Coarser Bars"), accelerator: navigationKeyLabel(bindings, "next-view"), enabled: !!coarserBars,
          onSelect: () => currentActionsRef.current.stepBars(1) },
      ] : []),
    ],
  }), [delistingKey, savedAt, seriesPublishers, venueStatusText, language, loading, pickingAnchor, newestBeyondView, quoteDelay, comparisonGap, dailyReadingText, dailyReadingShort, footerSeries, openIndicators, indicatorsDisabled, openFormulas, formulasDisabled, footerResolution, anchorable, footerAnchor, trade,
    bindings, rangeKeys, barKeys, stepSizes.length, shorterRange, longerRange, finerBars, coarserBars]);

  // A fixed window (a GIP session) highlights no range, so the bar names it.
  const dateWindowLabel = useMemo(() => {
    const window = spec.viewport.dateWindow;
    if (!window) return undefined;
    const exchange = spec.series.find((entry) => entry.source.kind === "security")?.source;
    const timeZone = exchange?.kind === "security"
      ? intradaySessionTimeZone(exchange.instrument.symbol, exchange.instrument.exchange)
      : "UTC";
    const end = window.endAtLatestObservation && viewport?.end
      ? /^\d{4}-\d{2}-\d{2}$/.test(window.end) ? viewport.end.toISOString().slice(0, 10) : viewport.end.toISOString()
      : window.end;
    return formatChartDateWindow({ ...window, end }, timeZone);
  }, [language, spec.series, spec.viewport.dateWindow, viewport?.end]);
  const comparisonEnd = resolution.resolution === "1d" ? Object.values(resolution.priceComparison?.legs ?? {})[0] : undefined;
  const comparisonDay = comparisonEnd && (language === "zh-CN" ? formatDay(comparisonEnd.endDay)
    : periodDayText(comparisonEnd.endDay, new Date().getUTCFullYear()));
  const comparisonAsOf = comparisonEnd && `${comparisonDay} ${chartText(comparisonEnd.intraday ? "partial" : "close")}`;
  const captureDatesData = useCaptureDatesData();

  // A generic future (CL1) is a rolling series: its roll rule and adjustment are chart controls.
  const generic = useMemo(() => chartFuturesGeneric(spec), [spec]);
  const genericFilters = useMemo(() => {
    if (!generic) return [];
    const roll = futuresGenericRollValue(generic.roll);
    const notice = futuresGenericNotice(generic.root) === "first notice" ? "notice" : "last trade";
    const standard = standardFuturesGenericRoll(generic.root);
    const rollOptions = GENERIC_ROLL_OPTIONS.map((option) => option.value === "f5" ? { ...option, label: `5d before ${notice}` }
      : option.value === "standard" && standard.rule === "first-notice"
        ? { ...option, label: standard.days === 0 ? `Standard, after ${notice}` : `Standard, ${standard.days}d before ${notice}` }
        : option);
    if (!rollOptions.some((option) => option.value === roll)) rollOptions.push({ value: roll, label: futuresGenericRollLabel(generic) });
    const update = (change: Parameters<typeof setChartFuturesGeneric>[1]) => updateSpec(setChartFuturesGeneric(specRef.current, change));
    return [
      { id: "roll", label: chartText("Roll"), value: roll, options: localizeChartOptions(rollOptions, language), title: chartText("Roll rule"),
        onChange: (value: string) => {
          const next = futuresGenericRollFromValue(value, generic.root);
          if (next) update({ roll: next });
        } },
      { id: "adjust", label: chartText("Adjust"), value: generic.adjust, options: localizeChartOptions(GENERIC_ADJUST_OPTIONS, language), title: chartText("Adjustment"),
        onChange: (value: string) => update({ adjust: value as FuturesGenericAdjust }) },
    ];
  }, [generic, language, updateSpec]);

  const viewportToggleFilter = (
    show: boolean,
    id: string,
    label: string,
    short: string,
    key: "extendedHours" | "totalReturn",
    value: boolean,
  ) => (show ? [{
    id,
    kind: "toggle" as const,
    label,
    short,
    value,
    onChange: (next: boolean) => {
      const { [key]: _previous, ...viewport } = specRef.current.viewport;
      updateSpec({ ...specRef.current, viewport: next ? { ...viewport, [key]: true } : viewport });
    },
  }] : []);

  // Pre-market and after-hours bars exist for US listings' intraday history.
  // The toggle stays while it is on, so it can always be turned off.
  const extendedHoursOn = spec.viewport.extendedHours === true;
  const extendedHoursListing = useMemo(() => {
    const primary = (resolution.bufferedSeries ?? resolution.series).find((entry) => entry.observationKind === "market" && entry.listing);
    if (!primary?.listing || !primary.historyResolution) return null;
    return isUsListingExchange(primary.listing.exchange) && isIntradayResolution(primary.historyResolution);
  }, [resolution.bufferedSeries, resolution.series]);
  const extendedHoursShownRef = useRef(false);
  // Keep the last answer while a reload has none, so the bar does not jump.
  if (extendedHoursListing !== null) extendedHoursShownRef.current = extendedHoursListing;
  const extendedHoursFilters = viewportToggleFilter(
    extendedHoursOn || extendedHoursShownRef.current,
    "extended-hours",
    chartText("Extended hours"),
    chartText("Ext hours"),
    "extendedHours",
    extendedHoursOn,
  );

  // Returns of two or more prices compare as price returns; the toggle reinvests their cash distributions.
  const totalReturnOn = spec.viewport.totalReturn === true;
  const totalReturnFilters = viewportToggleFilter(
    totalReturnOn || priceComparisonSeriesIds(spec) !== null,
    "total-return",
    chartText("Total return"),
    chartText("Total ret"),
    "totalReturn",
    totalReturnOn,
  );

  // A company that reports no quarterly figures says so, and where its annual ones are.
  const unreported = resolution.legendSeries?.find((entry) => entry.unreportedPeriod && entry.points.length === 0);
  const emptyMessage = spec.series.length === 0
    ? t("Add a series to start the chart")
    : loading
      ? t("Loading chart data")
      : statusErrorNotice ?? comparisonUnavailable
        ?? (unreported ? `${unreported.label} has no ${unreported.unreportedPeriod} figures. Set Period to Annual in Series.` : t("No observations in this range"));
  // A chart whose configured series resolved without error but returned no bars in the selected range
  // (e.g. an exchange with only recent daily quotes on a 5Y weekly chart) reports its empty state cleanly.
  const confirmedEmptyChart = !loading && spec.series.length > 0 && !statusError && !comparisonUnavailable
    && plottedSeries.length > 0 && plottedSeries.every((entry) => entry.points.length === 0);
  useRemoteUiNode(confirmedEmptyChart
    ? { role: "report-empty-answer", label: "Chart", getMetadata: () => ({ text: emptyMessage }) }
    : null);
  useRemoteUiNode(confirmedEmptyChart
    ? { role: "pane-empty-result", label: "Chart" }
    : null);
  // Under "Choose an exchange for BDI.", the listings it asks between.
  const emptyDetail = !loading && spec.series.length > 0 && emptyMessage === statusErrorNotice && statusError
    ? listings.choices.get(statusError)
    : undefined;

  return (
    <Box flexDirection="column" width={width} height={height}>
      {/* Renders nothing: b and s open the trade panel. The query bar keeps the full row. */}
      <ResearchTradeActions focused={shortcutActive} />
      <QueryBar
        width={width}
        filters={[
          // The chart's own keys step the range and the bars (CHART_STEP_KEYS), so the bar only names each one's pair.
          { id: "range", label: t("Range"), inline: true, chartRange: rangeReselects, navigation: "subview",
            value: spec.viewport.dateWindow ? "" : shownRange,
            options: rangeOptions(rangeChoices),
            onChange: (value: string) => setRange(value as ChartRangeChoice) },
          ...genericFilters,
          ...extendedHoursFilters,
          ...totalReturnFilters,
        ]}
        view={resolutionOptions.length > 1 ? {
          label: t("Interval"),
          navigation: stepSizes.length > 0 ? "view" : false,
          value: spec.viewport.resolution,
          options: resolutionOptions,
          onChange: (value: string) => setResolution(value as ChartResolution),
        } : undefined}
        asOf={comparisonAsOf}
        meta={[dateWindowLabel, captureDatesData && comparisonAsOf].filter(Boolean).join(" · ") || undefined}
      />
      <MultiSelectDialogButton
        ref={indicatorsDialogRef}
        label={t("Indicators")}
        title={t("Chart Indicators")}
        options={studyOptions}
        selectedValues={selectedStudies}
        onChange={(values) => {
          const previous = getSelectedBuiltinStudies(specRef.current);
          const nextSpec = setBuiltinStudies(specRef.current, values as BuiltinStudySelection[]);
          // A new anchored VWAP has nothing to draw until it has an anchor.
          if (values.includes("anchored-vwap") && !previous.includes("anchored-vwap") && builtinVwapAnchors(nextSpec).length === 0) {
            pickAnchorAfterDialogRef.current = true;
          } else if (!values.includes("anchored-vwap")) {
            pickAnchorAfterDialogRef.current = false;
          }
          updateSpec(nextSpec);
        }}
        rowAction={studySettingsAction}
        rowChoice={studyColorChoice}
        disabled={indicatorsDisabled}
        idPrefix={`${footerId}:indicators`}
        shortcutKey="i"
        shortcutActive={shortcutActive}
        onOpenChange={setIndicatorsOpen}
        renderTrigger={() => null}
      />
      <MultiSelectDialogButton
        ref={formulasDialogRef}
        label={chartText("Formulas")}
        title={chartText("Pair Formulas")}
        options={formulaOptions}
        selectedValues={selectedPairStudies}
        onChange={(values) => setSpec(setPairStudies(spec, values as PairStudySelection[]))}
        disabled={formulasDisabled}
        idPrefix={`${footerId}:formulas`}
        shortcutKey="f"
        shortcutActive={shortcutActive}
        onOpenChange={setFormulasOpen}
        renderTrigger={() => null}
      />
      <Box flexGrow={1} minHeight={4}>
        <CompositeChart
          series={plottedSeries}
          candleCountdown={candleCountdown}
          legendSeries={legendSeries}
          timelineSeries={resolution.timelineSeries}
          panels={spec.panels}
          viewport={chartViewport}
          clipToViewport={!!spec.viewport.dateWindow}
          viewportResetKey={authoredViewportKey}
          width={Math.max(1, width)}
          height={Math.max(4, height - 1)}
          focused={focused}
          interactive={surfacePointerInteractive}
          allowHistoricalBackfill
          showLatestChangePercent={!spec.viewport.dateWindow && spec.viewport.range === "1D"}
          onViewportChange={handleChartViewportChange}
          onActivate={activatePane}
          onPress={trade?.focusChart}
          onToggleSeries={toggleSeries}
          isSeriesToggleable={isSeriesToggleable}
          timePick={timePick}
          pricePick={pricePick}
          levels={chartLevels}
          events={chartEvents?.events}
          mergeEventCaptions={chartEvents?.merge}
          rangeStatisticsSeriesId={rangeStatisticsSeriesId}
          emptyMessage={chartMessage(emptyMessage)}
          emptyDetail={emptyDetail}
          legendAccessory={(
            <ChartSeriesQuickAdd
              compact={compactAdd}
              spec={spec}
              setSpec={setSpec}
              focused={focused}
              width={Math.max(8, width - 1)}
              height={height}
              shortcutEnabled={surfaceInteractive}
              shortcutBlocked={dialogOpen}
              onActivatePane={activatePane}
              onActiveChange={handleQuickAddActiveChange}
              onWidthChange={setQuickAddWidth}
            />
          )}
          legendAccessoryWidth={quickAddWidth}
        />
      </Box>
    </Box>
  );
}

const sameTicker = (left: string, right: string) => (
  parsePublicTickerKey(left).symbol.toUpperCase() === parsePublicTickerKey(right).symbol.toUpperCase()
);

export function ChartComposerPane({ paneId, focused, width, height }: PaneProps) {
  const { symbol, ticker, error, financials } = usePaneTicker();
  const instance = usePaneInstance();
  const follows = instance?.binding?.kind === "follow";
  const selectTarget = useMemo(() => {
    let current: InstrumentRef | null = null;
    return (state: AppState) => {
      const next = follows ? resolveInstrumentForPane(state, paneId) : null;
      // The resolver creates objects; equivalent snapshots must stay stable
      // while a same-symbol contract selection still triggers a render.
      if (JSON.stringify(next) !== JSON.stringify(current)) current = next;
      return current;
    };
  }, [follows, paneId]);
  const target = useAppSelector(selectTarget);
  const previousTarget = useRef<InstrumentRef | null>(target);
  // A saved key can name its venue with a code several share: 7203:TSE on JPX is Tokyo's.
  const charted = symbol?.includes(":") ? publicTickerKey(symbol, ticker?.metadata.exchange) : symbol;
  const fallback = useMemo(
    () => charted ? buildPriceChartPreset(charted) : buildEmptyChartPreset(),
    [charted],
  );
  const updateSettings = useUpdatePaneSettings();
  const storedSpec = instance?.settings?.[CHART_SPEC_SETTING_KEY] ?? fallback;
  const savedIds = instance?.settings?.[CHART_FOLLOW_SERIES_SETTING_KEY];
  const stored = useMemo(() => parseChartSpecOr(storedSpec, fallback), [fallback, storedSpec]);
  const ownedIds = useMemo(
    () => resolveFollowSeriesIds(stored, previousTarget.current, target, savedIds),
    [savedIds, stored, target],
  );
  // What the chart showed while it followed, and the saved spec it drew that from. Unlinking pins it
  // there, even when that spec was only rebound for display and never saved (see below).
  const shown = useRef<{ spec: ChartSpec; stored: ChartSpec } | null>(null);
  const binding = instance?.binding;
  // Only an unlink or a closed list pins in place: the same saved spec, now fixed on the ticker
  // last followed. An undo, another device's unlink or another layout brings its own saved spec
  // and binding, and is shown as saved.
  const unlinkedFrom = !follows && shown.current && binding?.kind === "fixed" && previousTarget.current
    && sameTicker(binding.symbol, previousTarget.current.symbol)
    && (stored === shown.current.stored || JSON.stringify(stored) === JSON.stringify(shown.current.stored))
    ? shown.current.spec
    : null;
  // Resolve before rendering so the new title never carries the old asset's data.
  const spec = useMemo(
    () => follows ? rebindFollowChartSpec(stored, previousTarget.current, target, ownedIds) : unlinkedFrom ?? stored,
    [follows, ownedIds, stored, target, unlinkedFrom],
  );
  const listing = useMemo(() => instance?.settings?.[CHART_SPEC_SETTING_KEY]
    ? gpListingKey(instance.title, instance.binding, spec) : null, [instance, spec]);
  useListingTitle(error ? null : listing, financials?.quote, "GP ");
  const setSpec = useCallback((next: ChartSpec, retitle?: (title: string | undefined) => string | null) => updateSettings({
    [CHART_SPEC_SETTING_KEY]: next,
    ...(follows ? { [CHART_FOLLOW_SERIES_SETTING_KEY]: resolveFollowSeriesIds(next, target, target, ownedIds) } : {}),
  }, retitle), [follows, ownedIds, target, updateSettings]);
  // A title the chart's series gave it (`CMP SMH · QQQ · RSP`) follows the series the user adds or removes.
  const specRef = useRef(spec);
  specRef.current = spec;
  const editSpec = useCallback(
    (next: ChartSpec) => setSpec(next, (title) => retitledChart(title, specRef.current, next)),
    [setSpec],
  );
  // The rebound spec is saved once per target. A spec synced in from another device, whose list
  // cursor sits elsewhere, is rebound for display only: saving it would push it back, and two
  // devices following the same list would rewrite each other on every sync.
  const savedForTarget = useRef<string | null>(null);
  useEffect(() => {
    const targetKey = target ? JSON.stringify(target) : null;
    if (follows && target && ((spec !== stored && targetKey !== savedForTarget.current) || ownedIds !== savedIds)) {
      setSpec(spec);
    }
    if (unlinkedFrom && JSON.stringify(unlinkedFrom) !== JSON.stringify(stored)) {
      updateSettings({ [CHART_SPEC_SETTING_KEY]: unlinkedFrom });
    }
    shown.current = follows && target ? { spec, stored } : null;
    if (target) {
      previousTarget.current = target;
      savedForTarget.current = targetKey;
    }
  }, [follows, ownedIds, savedIds, setSpec, spec, stored, target, unlinkedFrom, updateSettings]);
  // A comparison CMP opened draws each leveraged or inverse fund's daily objective once its facts are read.
  const leveragePending = instance?.settings?.[CHART_LEVERAGE_PENDING_SETTING_KEY] === true;
  const storedRef = useRef(stored);
  storedRef.current = stored;
  useEffect(() => {
    if (!leveragePending) return;
    const mounted = new AbortController();
    // The chart draws meanwhile, so it can wait longer for them than a report does.
    loadDailyObjectives(comparedFundTickers(storedRef.current),
      async (ticker, signal) => (await loadFundFacts(ticker, false, { signal })).payload,
      { timeoutMs: LEVERAGE_FACTS_PANE_TIMEOUT_MS, signal: mounted.signal })
      .then((objectives) => {
        if (mounted.signal.aborted) return;
        updateSettings({
          [CHART_SPEC_SETTING_KEY]: withLeverageOverlay(storedRef.current, objectives),
          [CHART_LEVERAGE_PENDING_SETTING_KEY]: undefined,
        });
      })
      // The chart stays without the objectives, and asks again when it is next opened.
      .catch(logFailure("chart-composer.pane", "Adding leveraged fund objectives failed"));
    return () => mounted.abort();
  }, [leveragePending, updateSettings]);
  if (follows && !target && ownedIds.length > 0) {
    return <EmptyState title={error ?? "Select a ticker."} />;
  }
  return (
    <ChartComposerSurface
      spec={spec}
      setSpec={editSpec}
      focused={focused}
      width={width}
      height={height}
      footerId={`${CHART_COMPOSER_PANE_ID}:${paneId}`}
    />
  );
}

export function buildResearchChartTabSpec({
  paneSymbol,
  ticker,
  storedSpec,
  optionRange,
  fallback: providedFallback,
}: {
  paneSymbol: string | null;
  ticker: TickerRecord | null;
  storedSpec?: unknown;
  optionRange?: TimeRange | null;
  fallback?: ChartSpec;
}): {
  symbol: string | null;
  targetInstrument: InstrumentRef | null;
  fallback: ChartSpec;
  parsed: ChartSpec;
  parsedSpec: ChartSpec;
  spec: ChartSpec;
} {
  const symbol = paneSymbol ? publicTickerKey(paneSymbol, ticker?.metadata.exchange) : null;
  const targetInstrument = paneSymbol && ticker ? instrumentFromTicker(ticker, paneSymbol) : null;
  const fallback = providedFallback ?? (() => {
    if (!symbol) return buildEmptyChartPreset();
    const preset = buildPriceChartPreset(symbol, optionRange ?? undefined);
    const base = preset.series.length > 0 || !paneSymbol || symbol === paneSymbol
      ? preset
      : buildPriceChartPreset(paneSymbol, optionRange ?? undefined);
    return bindResearchChartInstrument(base, targetInstrument);
  })();
  const parsed = parseChartSpecOr(storedSpec ?? fallback, fallback);
  const parsedSpec = parsed.series.length === 0 && fallback.series.length > 0
    ? { ...fallback, viewport: parsed.viewport }
    : parsed;
  const spec = bindResearchChartInstrument(parsedSpec, targetInstrument);
  return { symbol, targetInstrument, fallback, parsed, parsedSpec, spec };
}

export function ChartComposerResearchTab({ focused, width, height, onCapture }: TickerResearchTabProps) {
  const { symbol: paneSymbol, ticker } = usePaneTicker();
  // An option contract opens on the range its own history fills; a chart the researcher set keeps its range.
  const optionRange = useOptionChartRange(ticker);
  const initial = useMemo(
    () => buildResearchChartTabSpec({ paneSymbol, ticker, optionRange }),
    [optionRange, paneSymbol, ticker],
  );
  const [storedSpec, setStoredSpec] = usePaneSettingValue<unknown>(CHART_SPEC_SETTING_KEY, initial.fallback);
  const { symbol, targetInstrument, parsed, parsedSpec, spec } = useMemo(
    () => buildResearchChartTabSpec({ paneSymbol, ticker, storedSpec, optionRange, fallback: initial.fallback }),
    [initial.fallback, optionRange, paneSymbol, storedSpec, ticker],
  );
  const previousSymbolRef = useRef(symbol);

  useEffect(() => {
    if (!symbol) return;
    const rebound = bindResearchChartInstrument(
      rebindResearchChartSpec(parsedSpec, previousSymbolRef.current, symbol),
      targetInstrument,
    );
    if (rebound !== parsed) setStoredSpec(rebound);
    previousSymbolRef.current = symbol;
  }, [parsed, parsedSpec, setStoredSpec, symbol, targetInstrument]);

  return (
    <ChartComposerSurface
      spec={spec}
      setSpec={setStoredSpec}
      focused={focused}
      width={width}
      height={height}
      footerId="chart-composer:research"
      onCapture={onCapture}
      nameSeries={false}
      delayFooter={false}
      describeBars
    />
  );
}
