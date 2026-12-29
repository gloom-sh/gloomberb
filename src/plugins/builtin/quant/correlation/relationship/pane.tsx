import { useCallback, useEffect, useMemo, useState } from "react";
import {
  CompositeChart,
  PaneStatusBody,
  QueryBar,
  StatGrid,
  statGridRows,
  usePaneFooter,
  usePaneNoticeFooter,
  usePaneStatusFooter,
  type CompositeAxisDomain,
} from "../../../../../components";
import { savedCopyFooterInfo } from "../../../../../components/layout/pane/footer";
import { formatCompositeAxisValue, formatCompositeCursorValue, formatCompositeSeriesValue } from "../../../../../components/chart/composite/format";
import { StaticScatterChartSurface } from "../../../../../components/chart/static";
import { scalarPoint, staticSeries } from "../../../../../components/chart/static/series";
import { usePaneRefreshKey } from "../../../../../components/data-table/table-pane";
import { useShortcut, type KeyEventLike } from "../../../../../react/input";
import { usePaneInstance } from "../../../../../state/app/context";
import { formatTickerListInput } from "../../../../../tickers/list";
import { PLAIN_RATIO_UNIT } from "../../../../../time-series/studies/units";
import type { ResolvedSeries } from "../../../../../time-series/types";
import type { PaneProps, PaneTemplateDef } from "../../../../../types/plugin";
import { Box, useUiCapabilities } from "../../../../../ui";
import { formatNumber } from "../../../../../utils/format";
import { resolveCurrencyUnit } from "../../../../../utils/currency-units";
import { isPlainKey } from "../../../../../utils/keyboard";
import { usePluginPaneState } from "../../../../runtime";
import { useBoundTicker } from "../../../shared/ticker-request";
import { useRelationshipHistories } from "./history";
import {
  DEFAULT_RELATIONSHIP_CORRELATION_WINDOW,
  DEFAULT_RELATIONSHIP_RANGE,
  DEFAULT_RELATIONSHIP_SECOND_SYMBOL,
  RELATIONSHIP_CORRELATION_WINDOWS,
  RELATIONSHIP_GRAPH_PANE_ID,
  RELATIONSHIP_RANGES,
  buildRelationshipAnalysis,
  buildRelationshipGraphPaneTitle,
  nextRelationshipRange,
  nextRelationshipWindow,
  relationshipSymbolsFromPaneSettings,
  relationshipTemplateSymbols,
  type RelationshipRange,
} from "./model";
import {
  buildIndexedPriceSeries,
  buildRelationshipCorrelationSeries,
  buildRelationshipRatioSeries,
  buildRelationshipScatterPointsForDate,
  buildRelationshipStatItems,
  type MultiLineChartSeries,
} from "./view-model";

export {
  RELATIONSHIP_GRAPH_PANE_ID,
  buildRelationshipGraphSettingsDef
} from "./model";

/**
 * 1-6 pick a range. [t]ime range cycles, [p]eriod cycles the correlation window, [c]orr and [f]it
 * toggle their panels: footer keys, bound but not drawn, since the query bar shows all four, and a chart's own `p` gives way to them.
 */
function resolveRelationshipRangeKey(
  event: Pick<KeyEventLike, "name" | "key" | "ctrl" | "shift" | "alt" | "meta" | "super">,
): RelationshipRange | null {
  if (event.ctrl || event.shift || event.alt || event.meta || event.super) return null;
  const key = event.name ?? event.key ?? "";
  return (/^[1-9]$/.test(key) ? RELATIONSHIP_RANGES[Number(key) - 1] : undefined) ?? null;
}

const RANGE_OPTIONS = RELATIONSHIP_RANGES.map((range, index) => ({ label: range, value: range, hint: String(index + 1) }));
const WINDOW_OPTIONS = RELATIONSHIP_CORRELATION_WINDOWS.map((window) => ({ label: `${window} obs`, value: String(window) }));
const REGRESSION_COLOR = "#ffd43b";
/** The ratio shares one legend with both price lines, so it takes its own hue. */
const RATIO_COLOR = "#e599f7";
/** Legend and time axis around the stacked panels. */
const CHART_CHROME_ROWS = 2;
/** The scatter's y-axis title row and x-axis row around a readable plot. */
const MIN_SCATTER_ROWS = 8;
const MIN_PANEL_ROWS = 3;

function formatNonRatioAxisValue(value: number, domain: CompositeAxisDomain): string {
  return formatNumber(value, domain.seriesIds.includes("correlation") ? 2 : 0);
}

const formatAxisValue = Object.assign(
  (value: number, domain: CompositeAxisDomain) => domain.unitGroup === "ratio" ? formatCompositeAxisValue(value, domain) : formatNonRatioAxisValue(value, domain),
  { tag: (value: number, domain: CompositeAxisDomain) => domain.unitGroup === "ratio" ? formatCompositeCursorValue(value, domain) : formatNonRatioAxisValue(value, domain) },
);

function formatLegendValue(value: number, series: ResolvedSeries): string {
  if (series.unitGroup === "ratio") return formatCompositeSeriesValue(value, series);
  if (series.id === "correlation") return formatNumber(value, 2);
  return formatNumber(value, 1);
}

function panelSeries(series: MultiLineChartSeries[], panelId: string): ResolvedSeries[] {
  return series.map((entry) => ({
    ...staticSeries(
      entry.points.map((point) => scalarPoint(point.date, point.value)),
      { id: entry.id, label: entry.label, color: entry.color },
    ),
    ...(panelId === "ratio" ? PLAIN_RATIO_UNIT : {}),
    panelId,
  }));
}

/**
 * Rows for the stacked chart and the scatter under it, in priority order:
 * price, ratio, rolling correlation, then the scatter. A short pane drops the
 * lowest-priority piece instead of squeezing every plot, and anything hidden
 * hands its rows to the chart.
 */
function relationshipLayout(
  rows: number,
  { showCorrelation, showScatter }: { showCorrelation: boolean; showScatter: boolean },
): { chartRows: number; scatterRows: number; ratio: boolean; correlation: boolean } {
  const available = Math.max(0, rows);
  const panelRowsFor = (panels: number) => CHART_CHROME_ROWS + MIN_PANEL_ROWS * panels;
  const ratio = available >= panelRowsFor(2);
  const correlation = showCorrelation && available >= panelRowsFor(3);
  const panelCount = 1 + Number(ratio) + Number(correlation);
  const scatterRows = Math.max(MIN_SCATTER_ROWS, Math.floor(available * 0.3));
  const scatter = showScatter && available - scatterRows >= panelRowsFor(panelCount) + MIN_PANEL_ROWS;
  return {
    chartRows: scatter ? available - scatterRows : available,
    scatterRows: scatter ? scatterRows : 0,
    ratio,
    correlation,
  };
}

export function RelationshipGraphPane({ focused, width, height }: PaneProps) {
  const pane = usePaneInstance();
  const { symbol, exchange } = useBoundTicker();
  const pair = useMemo(() => relationshipSymbolsFromPaneSettings(pane?.settings, symbol), [pane?.settings, symbol]);
  const [range, setRange] = usePluginPaneState<RelationshipRange>("range", DEFAULT_RELATIONSHIP_RANGE);
  const [correlationWindow, setCorrelationWindow] = usePluginPaneState<number>(
    "correlationWindow",
    DEFAULT_RELATIONSHIP_CORRELATION_WINDOW,
  );
  const [showCorrelation, setShowCorrelation] = usePluginPaneState<boolean>("showCorrelation", true);
  const [showRegression, setShowRegression] = usePluginPaneState<boolean>("showRegression", true);
  const [cursorDateMs, setCursorDateMs] = useState<number | null>(null);
  const { nativePaneChrome } = useUiCapabilities();
  const { data, loading, error, reload, updatedAt } = useRelationshipHistories(pair, range, exchange);
  const left = data?.[0] ?? null;
  const right = data?.[1] ?? null;
  const analysis = useMemo(() => (
    left && right ? buildRelationshipAnalysis(left.points, right.points, correlationWindow, [left.symbol, right.symbol]) : null
  ), [correlationWindow, left, right]);
  const cycleRange = useCallback(() => setRange((current) => nextRelationshipRange(current)), [setRange]);
  const cycleWindow = useCallback(() => setCorrelationWindow((current) => nextRelationshipWindow(current)), [setCorrelationWindow]);
  const toggleCorrelation = useCallback(() => setShowCorrelation((current) => !current), [setShowCorrelation]);
  const toggleRegression = useCallback(() => setShowRegression((current) => !current), [setShowRegression]);
  const leftSymbol = pair?.[0] ?? left?.symbol ?? "";
  const rightSymbol = pair?.[1] ?? right?.symbol ?? "";
  const leftCurrency = resolveCurrencyUnit(left?.currency).currency;
  const rightCurrency = resolveCurrencyUnit(right?.currency).currency;
  const ratioCurrency = leftCurrency && rightCurrency && leftCurrency !== rightCurrency
    ? `${leftCurrency}/${rightCurrency}` : null;
  const mixedCurrencyNotice = ratioCurrency
    ? `${leftSymbol}/${rightSymbol} price ratio mixes ${leftCurrency} and ${rightCurrency} (unconverted local closes); regression returns are in each listing's own currency.`
    : null;
  const stats = analysis?.stats ?? null;
  const statItems = useMemo(() => buildRelationshipStatItems(stats, range, rightSymbol), [stats, range, rightSymbol]);
  const statRows = statItems.length > 0 ? statGridRows(statItems, width) : 0;
  const layout = relationshipLayout(height - 1 - statRows, {
    showCorrelation,
    showScatter: showRegression,
  });
  const alignedDates = useMemo(() => analysis?.aligned.map((entry) => entry.date) ?? [], [analysis]);
  const cursorDate = useMemo(() => {
    if (alignedDates.length === 0) return null;
    if (cursorDateMs !== null && alignedDates.some((date) => date.getTime() === cursorDateMs)) {
      return new Date(cursorDateMs);
    }
    return alignedDates.at(-1) ?? null;
  }, [alignedDates, cursorDateMs]);
  const chartSeries = useMemo(() => {
    if (!analysis) return [];
    return [
      ...panelSeries(buildIndexedPriceSeries(analysis.aligned, leftSymbol, rightSymbol), "price"),
      ...(layout.ratio
        ? panelSeries(buildRelationshipRatioSeries(analysis.aligned, leftSymbol, rightSymbol, RATIO_COLOR, ratioCurrency), "ratio")
        : []),
      ...(layout.correlation
        ? panelSeries(buildRelationshipCorrelationSeries(analysis.aligned, analysis.correlationPoints), "correlation")
        : []),
    ];
  }, [analysis, layout.correlation, layout.ratio, leftSymbol, ratioCurrency, rightSymbol]);
  const panels = useMemo(() => [
    { id: "price", height: 0.4 },
    ...(layout.ratio ? [{ id: "ratio", height: 0.3 }] : []),
    ...(layout.correlation ? [{ id: "correlation", height: 0.3 }] : []),
  ], [layout.correlation, layout.ratio]);
  const scatterPoints = useMemo(
    () => analysis ? buildRelationshipScatterPointsForDate(analysis.returns, cursorDate) : [],
    [analysis, cursorDate],
  );
  const selectCursorDate = useCallback((date: Date | null) => {
    // Leaving the plot keeps the last date, so the scatter highlight stays put.
    if (date) setCursorDateMs(date.getTime());
  }, []);

  useEffect(() => {
    if (!analysis?.aligned.length) return;
    setCursorDateMs((current) => {
      if (current !== null && analysis.aligned.some((entry) => entry.date.getTime() === current)) return current;
      return analysis.aligned.at(-1)?.date.getTime() ?? null;
    });
  }, [analysis]);

  /**
   * Home/End jump the shared crosshair to the ends. Left/Right step it through
   * the chart, which holds the keyboard and moves every panel and the scatter.
   */
  const jumpCursor = useCallback((name: string | undefined): boolean => {
    const next = name === "home" ? alignedDates[0] : name === "end" ? alignedDates.at(-1) : undefined;
    if (!next) return false;
    setCursorDateMs(next.getTime());
    return true;
  }, [alignedDates]);

  usePaneRefreshKey(() => { reload(); }, { focused });
  useShortcut((event) => {
    if (!focused) return;
    if (isPlainKey(event, "home", "end") && jumpCursor(event.name)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const range = resolveRelationshipRangeKey(event);
    if (!range) return;
    event.preventDefault();
    event.stopPropagation();
    setRange(range);
  });
  usePaneFooter("relationship-keys", () => ({ keys: [
    { id: "range", key: "t", label: "ime range", onPress: cycleRange },
    { id: "window", key: "p", label: "eriod", title: "Correlation Window", onPress: cycleWindow },
    { id: "correlation", key: "c", label: "orr", onPress: toggleCorrelation },
    { id: "regression", key: "f", label: "it", onPress: toggleRegression },
  ] }), [cycleRange, cycleWindow, toggleCorrelation, toggleRegression]);

  usePaneNoticeFooter({
    registrationId: "relationship-warnings", focused,
    notices: [
      ...(error ? [error] : []),
      ...(analysis?.correlationUnavailableReason ? [analysis.correlationUnavailableReason] : []),
      ...(mixedCurrencyNotice ? [mixedCurrencyNotice] : []),
    ],
    states: [error, analysis?.correlationUnavailableReason],
  });

  // The legend reads the values at the cursor and the axis carries its date,
  // so the footer only reports loading.
  // History kept from before a failed refresh is a saved copy, dated as every pane dates one.
  const rollInfo = useMemo(() => [
    ...(error && data && updatedAt ? savedCopyFooterInfo([updatedAt], loading) : []),
    ...(analysis?.rollNotes.length ? [{ id: "rolls", parts: [{ text: analysis.rollNotes.join(" · "), tone: "muted" as const }] }] : []),
  ], [analysis, data, error, loading, updatedAt]);
  usePaneStatusFooter({ registrationId: "relationship-graph", loading, ...(rollInfo.length ? { info: rollInfo } : {}) });

  if (!pair) {
    return (
      <PaneStatusBody empty emptyTitle="No relationship tickers configured." />
    );
  }

  const queryBar = (
    <QueryBar
      width={width}
      filters={[
        // Six segments need most of a narrow bar; below that the range is a menu so
        // Corr and Fit stay on screen. Digits and `t` pick a range either way.
        { id: "range", label: "Range", inline: width >= (nativePaneChrome ? 72 : 90), value: range, options: RANGE_OPTIONS,
          onChange: (value: string) => setRange(value as RelationshipRange) },
        { id: "window", label: "Window", title: "Rolling correlation window", value: String(correlationWindow),
          options: WINDOW_OPTIONS, onChange: (value: string) => setCorrelationWindow(Number(value)) },
        { id: "correlation", kind: "toggle", label: "Corr", value: showCorrelation, defaultValue: true, onChange: setShowCorrelation },
        { id: "regression", kind: "toggle", label: "Fit", value: showRegression, defaultValue: true, onChange: setShowRegression },
      ]}
      // The index base is the unit of the price panel; it gives way first when the bar is full.
      meta={width >= 110 ? "Indexed to 100" : undefined}
    />
  );

  if (!analysis || analysis.aligned.length < 2) {
    return (
      <Box flexDirection="column" width={width} height={height}>
        {queryBar}
        <PaneStatusBody loading={loading} error={loading ? null : error} subject="relationship history" empty emptyTitle="No overlapping price history." />
      </Box>
    );
  }

  return (
    <Box flexDirection="column" width={width} height={height} overflow="hidden">
      {queryBar}
      {statItems.length > 0 ? <StatGrid items={statItems} width={width} /> : null}
      {/* The desktop query bar is a few pixels taller than a row; the chart absorbs
          them rather than clipping the scatter's axis label. */}
      <Box height={layout.chartRows} flexShrink={1} minHeight={0} overflow="hidden">
        <CompositeChart
          series={chartSeries}
          panels={panels}
          width={width}
          height={layout.chartRows}
          cursorDate={cursorDate}
          onCursorDateChange={selectCursorDate}
          focused={focused}
          navigable={false}
          showTimeAxis
          formatAxisValue={formatAxisValue}
          formatValue={formatLegendValue}
          emptyMessage="No chart data"
        />
      </Box>
      {layout.scatterRows > 0 ? (
        <Box height={layout.scatterRows} flexShrink={0}>
          <StaticScatterChartSurface
            points={scatterPoints}
            width={width}
            height={layout.scatterRows}
            regression={stats ? { slope: stats.beta, intercept: stats.alpha, color: REGRESSION_COLOR } : null}
            xLabel={`${rightSymbol} returns (%)`}
            yLabel={`${leftSymbol} returns (%)`}
          />
        </Box>
      ) : null}
    </Box>
  );
}

export function createRelationshipPaneTemplate(): PaneTemplateDef {
  return {
    id: "relationship-graph-pane",
    paneId: RELATIONSHIP_GRAPH_PANE_ID,
    label: "Relationship Graph",
    description: "Graph ratio, rolling correlation, and regression between two tickers.",
    keywords: ["relationship", "ratio", "graph", "correlation", "regression", "gr"],
    shortcut: { prefix: "GR", aliases: ["BETA", "HRA"], argPlaceholder: "tickers", argKind: "ticker-list" },
    wizard: [
      {
        key: "tickers",
        label: "Relationship Tickers",
        placeholder: "AMD, NVDA",
        body: [`Enter one or two tickers. One ticker compares against ${DEFAULT_RELATIONSHIP_SECOND_SYMBOL}.`],
        type: "text",
      },
    ],
    canCreate: (context, options) => !!relationshipTemplateSymbols(context.activeTicker, options),
    createInstance: (context, options) => {
      const pair = relationshipTemplateSymbols(context.activeTicker, options);
      return pair
        ? {
          title: buildRelationshipGraphPaneTitle(pair),
          binding: { kind: "fixed" as const, symbol: pair[0] },
          placement: "floating" as const,
          settings: {
            symbols: pair,
            symbolsText: formatTickerListInput(pair),
          },
        }
        : null;
    },
  };
}
