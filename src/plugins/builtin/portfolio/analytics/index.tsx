import { useAppLanguage } from "../../../../i18n/react";
import { usePaneSettingValue, usePluginAppActions } from "../../../../public/react";
import { PortfolioRiskPane } from "./risk-pane";
import { portfolioRiskHeadless } from "./risk-headless";
import { noHoldingsHint, RISK_EXAMPLE } from "./risk-model";
import { portfolioRiskCache } from "./risk-client";
import { riskEpisodeCache } from "./risk-episodes";
import { Box, Text } from "../../../../ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Button,
  chartTableChromeRows,
  ChartTableHeader,
  EmptyState,
  formatPercentAxis,
  PaneStatusBody,
  scalarPoint,
  staticSeries,
  usePaneNoticeFooter,
  usePaneTabs,
  type ChartTableChart,
} from "../../../../components";
import type { PaneProps } from "../../../../types/plugin";
import type { PluginModule } from "../../plugin-module";
import { colors } from "../../../../theme/colors";
import { useThemeColors } from "../../../../theme/theme-context";
import { convertCurrency, formatCompactAmount, formatPercentRaw } from "../../../../utils/format";
import { getLanguage } from "../../../../i18n";
import { useTableSort } from "../../../../components/data-table/table-pane";
import {
  getFocusedCollectionId,
  useAppSelector,
  usePaneInstance,
  usePaneStateValue,
  usePaneAppConfig,
} from "../../../../state/app/context";
import { usePortfolioAccountState } from "../portfolio-list/summary/live-accounts";
import { calculatePortfolioSummaryTotals, resolvePortfolioTotalsCurrency } from "../portfolio-list/metrics";
import { accountDailyReturns, buildAccountRiskRows } from "./account-returns";
import {
  buildPerformanceChartPoints,
  performanceHistoryNote,
  resolvePerformanceMetric,
  useBrokerPortfolioPerformance,
} from "./broker-performance";
import {
  computeSharpeRatio,
  hasPortfolioPosition,
} from "../../../../portfolio/return-metrics";
import {
  buildAnalyticsRiskRows,
  buildAnalyticsSummaryRows,
  buildHistoryAxisLabel,
  buildPortfolioBetaResult,
  formatHistoryValueAxis,
  resolvePerformancePalette,
} from "./pane-model";
import { usePortfolioReturnInputs } from "./use-portfolio-return-inputs";
import {
  buildSectorColumns,
  buildSectorRowsFromPortfolioColumns,
  DEFAULT_SECTOR_SORT,
  sortSectorRows,
  type SectorSortPreference,
} from "./sector-model";
import { portfolioTabLabel, resolvePortfolioId, resolveTemplatePortfolioId } from "./portfolio-selection";
import { findNamedCollection, unknownCollectionArgError } from "../../../../portfolio/collection-name";
import {
  analyticsFigures,
  riskFigureNotices,
  SectorAllocationTable,
} from "./view";
import { TableExample } from "../../../../components/ui/table-example";

const ANALYTICS_STATS_SAMPLE_MS = 5_000;
const unavailableHistory = "Account history unavailable.";

function LegacyPortfolioAnalyticsPane({ focused, width, height }: PaneProps) {
  const { showPane } = usePluginAppActions();
  const focusedCollectionId = useAppSelector((state) => getFocusedCollectionId(state));
  const portfolios = useAppSelector((state) => state.config.portfolios);
  const baseCurrency = useAppSelector((state) => state.config.baseCurrency);
  const tickersBySymbol = useAppSelector((state) => state.tickers);
  const cachedFinancials = useAppSelector((state) => state.financials);
  const brokerAccounts = useAppSelector((state) => state.brokerAccounts);
  const config = usePaneAppConfig();
  const paneInstance = usePaneInstance();
  const requestedPortfolioId = paneInstance?.params?.portfolioId ?? paneInstance?.params?.collectionId;
  const fallbackPortfolioId = useMemo(
    () => (
      resolvePortfolioId(portfolios, requestedPortfolioId)
      ?? resolveTemplatePortfolioId(portfolios, focusedCollectionId)
      ?? ""
    ),
    [focusedCollectionId, portfolios, requestedPortfolioId],
  );

  const [currentPortfolioId, setCurrentPortfolioId] = usePaneStateValue<string>("portfolioId", fallbackPortfolioId);
  const [selectedSectorId, setSelectedSectorId] = useState<string | null>(null);
  const { sort: sectorSort, onHeaderClick: handleSectorHeaderClick } = useTableSort<SectorSortPreference>(
    DEFAULT_SECTOR_SORT,
    { resetTo: { columnId: null, direction: "asc" } },
  );

  const activePortfolioId = resolvePortfolioId(portfolios, currentPortfolioId) ?? fallbackPortfolioId;
  const activePortfolio = useMemo(
    () => portfolios.find((portfolio) => portfolio.id === activePortfolioId) ?? null,
    [activePortfolioId, portfolios],
  );
  const language = useAppLanguage();
  const themeColors = useThemeColors();
  const portfolioTabs = useMemo(
    () => portfolios.map((portfolio) => ({
      label: portfolioTabLabel(portfolio, config),
      translate: false,
      value: portfolio.id,
    })),
    [config, language, portfolios],
  );

  const handlePortfolioSelect = useCallback((portfolioId: string) => {
    setCurrentPortfolioId(portfolioId);
    setSelectedSectorId(null);
  }, [setCurrentPortfolioId]);
  const { strip: tabStrip, rows: tabRows } = usePaneTabs(portfolioTabs.length > 0 ? {
    tabs: portfolioTabs,
    activeValue: activePortfolioId,
    onSelect: handlePortfolioSelect,
    focused,
    compact: true,
  } : null);
  const bodyHeight = Math.max(3, height - tabRows);

  const portfolioTickers = useMemo(() => {
    if (!activePortfolioId) return [];
    return [...tickersBySymbol.values()]
      .filter((ticker) => ticker.metadata.portfolios.includes(activePortfolioId))
      .filter((ticker) => hasPortfolioPosition(ticker, activePortfolioId));
  }, [activePortfolioId, tickersBySymbol]);
  const brokerPerformance = useBrokerPortfolioPerformance(activePortfolio, config);
  const performanceChartPoints = useMemo(
    () => buildPerformanceChartPoints(brokerPerformance.performance),
    [brokerPerformance.performance],
  );
  // The broker's own daily returns, when it has them, replace the holdings basket for risk.
  const accountReturns = useMemo(
    () => accountDailyReturns(brokerPerformance.performance),
    [brokerPerformance.performance],
  );
  const accountStateInput = useMemo(() => ({ brokerAccounts, config }), [brokerAccounts, config]);
  const { accountState, accountsError } = usePortfolioAccountState(activePortfolio, accountStateInput);
  // The portfolio pane's totals currency, so its header and this overview show one figure.
  const totalsCurrency = useMemo(
    () => resolvePortfolioTotalsCurrency(activePortfolio, baseCurrency),
    [activePortfolio, baseCurrency],
  );
  const extraCurrencies = useMemo(() => [accountState?.account.currency], [accountState?.account.currency]);
  const {
    financials,
    exchangeRates,
    columnContext,
    returnSeriesResult,
    spyReturnSeries,
  } = usePortfolioReturnInputs({
    portfolioTickers,
    portfolioId: activePortfolioId || undefined,
    cachedFinancials,
    baseCurrency: totalsCurrency,
    sampleMs: ANALYTICS_STATS_SAMPLE_MS,
    weight: 20,
    account: accountState?.account,
    extraCurrencies,
  });

  const portfolioStats = useMemo(
    () => calculatePortfolioSummaryTotals(
      portfolioTickers,
      financials,
      totalsCurrency,
      exchangeRates,
      true,
      activePortfolioId || null,
    ),
    [activePortfolioId, exchangeRates, financials, portfolioTickers, totalsCurrency],
  );

  const portfolioReturnSeries = returnSeriesResult.returns;
  const portfolioReturns = useMemo(
    () => portfolioReturnSeries?.map((point) => point.value) ?? null,
    [portfolioReturnSeries],
  );

  const sharpe = useMemo(
    () => (portfolioReturns && returnSeriesResult.sharpeCadence.supported ? computeSharpeRatio(portfolioReturns) : null),
    [portfolioReturns, returnSeriesResult.sharpeCadence],
  );

  const betaResult = useMemo(
    () => buildPortfolioBetaResult(returnSeriesResult, spyReturnSeries),
    [returnSeriesResult, spyReturnSeries],
  );
  const beta = betaResult.value;

  const sectorAllocation = useMemo(
    () => buildSectorRowsFromPortfolioColumns(portfolioTickers, financials, columnContext),
    [columnContext, financials, portfolioTickers],
  );
  const allocationNotices = [
    ...(sectorAllocation.unvaluedSymbols.length > 0 ? [{
      text: `Weights unavailable: missing prices or FX for ${sectorAllocation.unvaluedSymbols.join(", ")}.`, tone: "warning" as const,
    }] : []),
    // Named once in the pane's notices: its totals and its sectors leave the same futures out.
    ...(sectorAllocation.unsizedSymbols.length > 0 ? [{
      text: `No contract size, so not valued: ${sectorAllocation.unsizedSymbols.join(", ")}.`, tone: "warning" as const,
    }] : []),
  ];
  const sectorRows = sectorAllocation.rows;
  const sortedSectorRows = useMemo(
    () => sortSectorRows(sectorRows, sectorSort),
    [sectorRows, sectorSort],
  );
  const effectiveSelectedSectorId = selectedSectorId && sortedSectorRows.some((row) => row.id === selectedSectorId)
    ? selectedSectorId
    : sortedSectorRows[0]?.id ?? null;
  const sectorColumns = useMemo(() => buildSectorColumns(width), [width]);
  const hasPositions = portfolioTickers.length > 0;
  const hasAccountContent = accountState != null || brokerPerformance.performance != null
    || brokerPerformance.loading || brokerPerformance.error != null;

  const summaryRows = useMemo(
    () => buildAnalyticsSummaryRows({
      accountState,
      activePortfolio,
      brokerPerformance: brokerPerformance.performance,
      portfolioStats,
      convertAccountValue: (value) => convertCurrency(
        value,
        accountState?.account.currency ?? "",
        totalsCurrency,
        exchangeRates,
      ),
      currency: totalsCurrency,
      baseCurrency,
    }),
    [accountState, activePortfolio, baseCurrency, brokerPerformance.performance, exchangeRates, portfolioStats, themeColors, totalsCurrency],
  );

  const riskRows = useMemo(
    () => !hasPositions ? [] : accountReturns ? buildAccountRiskRows({
      returns: accountReturns,
      benchmarkReturns: spyReturnSeries.returns,
      benchmarkIntegrity: spyReturnSeries.integrity,
    }) : buildAnalyticsRiskRows({
      sharpe,
      beta,
      coverage: returnSeriesResult.coverage,
      missingCount: returnSeriesResult.missingCount,
      unvaluedCount: returnSeriesResult.unvaluedCount,
      unsupportedReason: returnSeriesResult.unsupportedReason,
      historyIntegrity: returnSeriesResult.historyIntegrity,
      benchmarkIntegrity: spyReturnSeries.integrity,
      sharpeCadence: returnSeriesResult.sharpeCadence,
      returnTimestamps: returnSeriesResult.returnTimestamps,
      betaHoldingTimestamps: betaResult.holdingTimestamps,
      benchmarkTimestamps: betaResult.benchmarkTimestamps,
      returns: portfolioReturnSeries,
      benchmarkReturns: spyReturnSeries.returns,
    }),
    [accountReturns, beta, betaResult, hasPositions, returnSeriesResult, spyReturnSeries, sharpe],
  );
  const figures = useMemo(() => analyticsFigures(summaryRows, riskRows, width), [riskRows, summaryRows, width]);
  const historyNote = performanceHistoryNote(brokerPerformance.performance);
  const performance = brokerPerformance.performance;
  const historyValues = performanceChartPoints.filter((point) => Number.isFinite(point.close)).length;
  // Nothing else to show: the history's own state replaces the body instead of a footer warning.
  const historyOnly = !hasPositions && figures.length === 0 && historyValues < 2;
  usePaneNoticeFooter({
    registrationId: "analytics:data-notices",
    notices: [
      ...allocationNotices.map((notice) => notice.text),
      ...(historyNote ? [historyNote] : []),
      ...riskFigureNotices(riskRows),
      ...(!historyOnly && brokerPerformance.error && !performance
        ? [`${unavailableHistory} ${brokerPerformance.error}`] : []),
      ...(performance && historyValues < 2 && !historyNote ? ["Account history needs at least two observations for a chart."] : []),
    ],
    focused,
    enabled: hasPositions || hasAccountContent,
    title: "Portfolio data",
  });
  const performancePalette = useMemo(
    () => resolvePerformancePalette(performance),
    [performance, themeColors],
  );
  // The account's own history: its value in the account currency, or its
  // cumulative return in percent when the broker reports no value.
  const historyChart = useMemo<ChartTableChart | null>(() => {
    if (historyValues < 2) return brokerPerformance.loading && !performance ? { loading: true } : null;
    const returns = resolvePerformanceMetric(performance) === "cumulativeReturn";
    const series = [staticSeries(
      performanceChartPoints.map((point) => scalarPoint(point.date, Number.isFinite(point.close) ? point.close * (returns ? 100 : 1) : null)),
      {
        id: "account-history",
        label: returns ? "Broker return" : buildHistoryAxisLabel({ performance }),
        color: performancePalette.lineColor,
        calendarSpaced: true,
      },
    )];
    return {
      series,
      formatValue: returns
        ? formatPercentRaw
        : (value: number) => formatCompactAmount(value, { locale: getLanguage() }),
      formatAxisValue: returns ? formatPercentAxis : formatHistoryValueAxis,
      ...(performance?.stale ? { legendAccessory: <Text fg={colors.textDim}>cached</Text>, legendAccessoryWidth: 6 } : {}),
      remoteKind: "portfolio-account-history",
    };
  }, [brokerPerformance.loading, historyValues, performance, performanceChartPoints, performancePalette]);

  useEffect(() => {
    if (activePortfolioId !== currentPortfolioId) {
      setCurrentPortfolioId(activePortfolioId);
    }
  }, [activePortfolioId, currentPortfolioId, setCurrentPortfolioId]);

  return (
    <Box flexDirection="column" width={width} height={height}>
      {portfolioTabs.length === 0 ? (
        <Box paddingX={1} paddingY={1}>
          <EmptyState title="No portfolios found." />
        </Box>
      ) : (
        <>
          {tabStrip && (
            <Box flexDirection="row" height={1}>
              <Box flexShrink={1} overflow="hidden">{tabStrip}</Box>
            </Box>
          )}

          {!hasPositions && !hasAccountContent ? (
            <Box paddingX={1} paddingY={1}>
              <EmptyState
                title="No positions in this portfolio."
                message={accountsError ?? undefined}
                hint={accountsError
                  ? "Reconnect the broker in the Brokers pane (BR), then refresh."
                  : noHoldingsHint()}
                actions={accountsError ? undefined : <Button label="Open Portfolio" compact onPress={() => showPane("portfolio-list")} />}
                example={accountsError ? undefined : <TableExample {...RISK_EXAMPLE} />}
              />
            </Box>
          ) : historyOnly ? (
            <PaneStatusBody
              loading={brokerPerformance.loading}
              error={brokerPerformance.error}
              empty
              subject="account history"
              errorTitle={unavailableHistory}
              emptyTitle="Account history needs at least two observations for a chart."
            />
          ) : hasPositions ? (
            <SectorAllocationTable
              focused={focused}
              resetScrollKey={activePortfolioId}
              columns={sectorColumns}
              rows={sortedSectorRows}
              sort={sectorSort}
              selectedSectorId={effectiveSelectedSectorId}
              onHeaderClick={handleSectorHeaderClick}
              onSelectSector={setSelectedSectorId}
              width={width}
              height={bodyHeight}
              before={(
                <ChartTableHeader width={width} height={bodyHeight} tableRows={sortedSectorRows.length}
                  tableChromeRows={chartTableChromeRows(sectorColumns, width)}
                  figures={figures} chart={historyChart} />
              )}
            />
          ) : (
            // A cash-only account: the figures and its history take the body.
            <Box flexDirection="column" height={bodyHeight}>
              <ChartTableHeader width={width} height={bodyHeight} tableRows={0} tableChromeRows={0}
                figures={figures} chart={historyChart} />
            </Box>
          )}
        </>
      )}
    </Box>
  );
}

function PortfolioAnalyticsPane(props: PaneProps) {
  const [view] = usePaneSettingValue("analyticsView", "overview");
  return view === "risk" ? <PortfolioRiskPane {...props} /> : <LegacyPortfolioAnalyticsPane {...props} />;
}

export const portfolioAnalyticsModule: PluginModule = {
  panes: [
    {
      id: "analytics",
      name: "Portfolio Analytics",
      personalData: "holdings",
      icon: "R",
      component: PortfolioAnalyticsPane,
      headless: portfolioRiskHeadless,
      tableExport: true,
      // The risk window reads as trailing until it is set.
      settings: (context) => ({ values: { riskSince: context.settings.riskSince ?? "trailing", riskWeights: context.settings.riskWeights ?? "13f" }, fields: [
        { key: "analyticsView", label: "View", type: "select", options: [{ value: "overview", label: "Overview" }, { value: "risk", label: "Risk depth" }] },
        { key: "riskSince", label: "Risk window", type: "select", options: [{ value: "trailing", label: "Trailing 60 sessions" }, { value: "filed", label: "Since 13F filing" }] },
        { key: "riskWeights", label: "Since-filing weights", type: "select", options: [{ value: "13f", label: "13F weights, bought and held" }, { value: "current", label: "Current weights, held fixed" }] },
        { key: "riskEvidence", label: "Local evidence JSON", type: "text" },
        { key: "equityShift", label: "Index shift (%)", type: "text" },
        { key: "rateShift", label: "10Y shift (bp)", type: "text" },
        { key: "volShift", label: "VIX shift (points)", type: "text" },
        { key: "fxShift", label: "FX shift vs USD (TRY -20)", type: "text" },
        { key: "assetShift", label: "Asset shift (GLD 10)", type: "text" },
      ] }),
      defaultPosition: "right",
      defaultMode: "floating",
      defaultFloatingSize: { width: 80, height: 30 },
      portableShare: {
        private: { params: true, settings: true, state: true },
      },
    },
  ],

  caches: [portfolioRiskCache, riskEpisodeCache],
  paneTemplates: ["PORT", "MARS"].map(prefix => ({
      id: prefix === "PORT" ? "analytics-pane" : "analytics-mars-pane",
      paneId: "analytics",
      label: prefix === "PORT" ? "Portfolio Analytics" : "Portfolio Market Risk",
      description: "Benchmark-relative risk, factor betas, stress shifts and local account evidence.",
      keywords: ["risk", "analytics", "sharpe", "beta", "sector", "allocation", "portfolio", "style", "quality", "factor tilt"],
      shortcut: {
        prefix, argKind: "text", argOnlySelects: true, argOptional: true, argPlaceholder: "portfolio-id",
        // `PORT Nope` names no portfolio: the bar says so, not the first portfolio's risk.
        argError: (arg, context) => unknownCollectionArgError(arg, context.config.portfolios, "portfolio", undefined, { prefix: true }),
      },
      headless: portfolioRiskHeadless,
      canCreate: (context) => context.config.portfolios.length > 0,
      createInstance: (context, options) => {
        // `PORT Family` opens Family by its name or id, in any case, or the start of one name, as `fn PORT` reads it.
        const portfolioId = findNamedCollection(context.config.portfolios, options?.arg, { prefix: true })?.id ?? resolveTemplatePortfolioId(context.config.portfolios, context.activeCollectionId);
        return portfolioId ? { params: { portfolioId }, settings: { analyticsView: "risk" } } : null;
      },
    })),
};
