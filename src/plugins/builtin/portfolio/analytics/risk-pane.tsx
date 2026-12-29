import { MISSING_VALUE, formatCurrency, formatNumber } from "../../../../utils/format";
import {
  staticSeries,
  scalarPoint,
} from "../../../../components/chart/static/series";
import { loadPortfolioOptionBook } from "./risk-options";
import { resolveChartPalette } from "../../../../components/chart/core/palette";
import { translatedHintLabel } from "../../../../components/ui/key-hint-words";
import { t, tc, tf } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Box, ScrollBox, useRendererHost, type ScrollBoxRenderable } from "../../../../ui";
import {
  chartTableChromeRows,
  Button,
  ChartTableHeader,
  DataTableStackView,
  DataTableView,
  EmptyState,
  formatPercentAxis,
  PaneStatusBody,
  spanAxisFormatter,
  StatGrid,
  StaticChartSurface,
  QueryBar,
  statGridRows,
  usePaneFooter,
  usePaneNoticeFooter,
  usePaneTabs,
  type ChartTableChart,
  type DataTableColumn,
  type PaneFooterSegment,
  type StatItem,
} from "../../../../components";
import {
  useAsyncResource,
  useAutoRefresh,
  usePaneSettingValue,
  usePluginAppActions,
  usePluginPaneState,
  useShortcut,
} from "../../../../public/react";
import {
  getFocusedCollectionId,
  useAppSelector,
  usePaneInstance,
} from "../../../../state/app/context";
import { colors } from "../../../../theme/colors";
import { useThemeColors } from "../../../../theme/theme-context";
import type { PaneProps } from "../../../../types/plugin";
import { isAccessDenied } from "../../../../api-client/errors";
import { useResearchCloudSession } from "../../shared/research-cloud-session";
import { loadPortfolioRiskMarket, riskInstrumentOf } from "./risk-client";
import { loadRiskEpisodeHistory, riskEpisodeTargets, type RiskEpisodeState, type RiskEpisodeTarget } from "./risk-episodes";
import { brokerPerformanceEvidence, parsePortfolioRiskEvidence } from "./risk-evidence";
import { useBrokerPortfolioPerformance } from "./broker-performance";
import { parseAssetShifts, parseFxShifts, riskCashLines } from "./risk-book";
import { resolvePortfolioAccountState } from "../portfolio-list/summary";
import {
  BASKET_VIEWS,
  buildPortfolioRisk,
  HOLDINGS_SHARE_UNIT,
  HOLDINGS_SUMMARY_ROW_IDS,
  isShockRow,
  noHoldingsHint,
  RISK_EXAMPLE,
  portfolioRiskRequests,
  portfolioRiskTickers,
  riskCoverageParts,
  riskCoverageShortfall,
  riskPaneWarnings,
  riskPercentile,
  riskEvidence,
  riskRowWarnings,
  riskReturnsCurrency,
  riskValue,
  RISK_VIEWS,
  isWeakFactorFit,
  withoutFactorFit,
  type PortfolioRiskModel,
  type RiskDisplayRow,
  type RiskView,
} from "./risk-model";
import {
  portfolioTabLabel,
  resolvePortfolioId,
  resolveTemplatePortfolioId,
} from "./portfolio-selection";
import { startBrokerAdd } from "../../broker/broker-manager/add-request";
import { CorrelationMatrixGrid, correlationMatrixFits, useCorrelationMatrixNavigation } from "../../quant/correlation/matrix/grid";
import { usePluginTickerActions, useAssetData } from "../../../runtime";
import { TICKER_RESEARCH_PANE_ID } from "../../../../types/config";
import { formatTickerListInput } from "../../../../tickers/list";
import { getTableWidth } from "../../../../components/ui/table-layout";
import { apiClient } from "../../../../api-client";
import { portfolioSectorReport } from "./risk-sectors";
import type { HeadlessPaneRow } from "../../../../types/headless";
import { TableExample } from "../../../../components/ui/table-example";

const titles = {
  risk: "Risk",
  factors: "Factors",
  holdings: "Holdings",
  correlation: "Correlation",
  stress: "Stress",
  performance: "Performance",
  attribution: "Attribution",
  greeks: "Greeks",
};
const tabs = [...RISK_VIEWS.map((value) => ({ value, label: titles[value] })), { value: "sectors", label: "Sectors" }];
const sectorColumns: DataTableColumn[] = [
  { id: "sector", label: "Sector", width: 23, flexGrow: 1, align: "left" },
  { id: "portfolioWeightPercent", label: "Book %", width: 9, align: "right" },
  { id: "benchmarkWeightPercent", label: "SPY %", width: 9, align: "right" },
  { id: "activeWeightPp", label: "Active pp", width: 10, align: "right" },
];
function riskHeader(column: DataTableColumn): DataTableColumn {
  const heading = column.label.startsWith("Value ") ? "VALUE" : column.label.toUpperCase();
  const translated = tc("table-header", heading);
  if (translated === heading) return column;
  return { ...column, displayLabel: translated + column.label.slice(heading.length) };
}

const getKey = (row: RiskDisplayRow) => row.id;
/** The two return rows chart the basket against its benchmark over the window they measure. */
const RETURN_ROW_IDS: ReadonlySet<string> = new Set(["return", "benchmark"]);
const formatPercentValue = (value: number) => `${value.toFixed(2)}%`;
const formatPlainAxis = spanAxisFormatter((value, digits) => value.toFixed(digits), 2);
/** What the first column lists in each view. */
const LABEL_HEADERS: Record<RiskView, string> = {
  risk: "Metric",
  factors: "Factor",
  holdings: "Symbol",
  correlation: "Pair",
  stress: "Scenario",
  performance: "Metric",
  attribution: "Sector",
  greeks: "Metric",
};
const EVIDENCE_VIEWS: ReadonlySet<RiskView> = new Set(["performance", "attribution", "greeks"]);
/**
 * What an empty Performance, Attribution or Greeks view is missing, in plain
 * words, and whether connecting a broker would bring it: a broker that reports
 * account history supplies Performance, and a broker's option positions
 * supply Greeks. No broker reports Attribution's sector book, so that view
 * offers the import alone.
 */
function evidenceNeed(
  view: RiskView,
  { brokerLinked, unvaluedOptions }: { brokerLinked: boolean; unvaluedOptions: boolean },
): { title: string; message?: string; broker: boolean } {
  if (view === "performance") {
    const title = "Performance needs this account's daily values and the money paid in and out.";
    return brokerLinked
      ? { title, message: "Its broker does not report them; import them as evidence JSON instead.", broker: false }
      : { title, message: "A connected broker that reports account history provides both.", broker: true };
  }
  if (view === "attribution")
    return {
      title: "Attribution needs sector weights and returns for this account and its benchmark.",
      message: "No broker reports them; import them as evidence JSON.",
      broker: false,
    };
  if (unvaluedOptions) return { title: "No option position in this portfolio could be valued.", broker: false };
  return brokerLinked
    ? { title: "No option positions in this portfolio.", broker: false }
    : { title: "No option positions in this portfolio.", message: "A connected broker syncs option positions with the rest of the account.", broker: true };
}
/** The risk view's tail rows, whose method the footer names. */
const TAIL_ROW_IDS: ReadonlySet<string> = new Set(["var", "es"]);
/** The views that read the basket's daily closes, and say to when; Holdings reads current marks. */
const DAILY_CLOSE_VIEWS: ReadonlySet<RiskView> = new Set(["risk", "factors", "correlation", "stress"]);
const ATTRIBUTION_PARTS = [
  { id: "allocation", label: "Allocation" },
  { id: "selection", label: "Selection" },
  { id: "interaction", label: "Interaction" },
] as const;
/** The unit every row shares, when it is a word worth moving into the header ("beta", "% gross"). */
function sharedWordUnit(rows: RiskDisplayRow[]): string | null {
  const unit = rows[0]?.unit;
  if (!unit || unit === "%" || !rows.every((row) => row.unit === unit)) return null;
  return unit;
}
const bareValue = (row: RiskDisplayRow) => row.value == null ? MISSING_VALUE : row.value.toFixed(2);
const HOLDINGS_SUMMARY_LABELS: Record<string, string> = { top: "Largest", "top-five": "Top five" };
const CASH_ASIDE = ", cash aside";
/** The book concentration figures that lead the holdings view, as a summary band. */
function holdingsSummaryItems(rows: RiskDisplayRow[]): StatItem[] {
  // Every figure leaves the cash aside; the first one that says so says it for the band.
  let cashSaid = false;
  return rows.map((row) => {
    // A snapshot saved before the shares named their base reads "% value".
    const share = row.unit === HOLDINGS_SHARE_UNIT || row.unit === "% value";
    // The shares name what they divide.
    let detail = share ? (row.unit === HOLDINGS_SHARE_UNIT ? `of holdings${CASH_ASIDE}` : "of market value") : row.detail;
    if (detail.endsWith(CASH_ASIDE)) {
      if (cashSaid) detail = detail.slice(0, -CASH_ASIDE.length);
      cashSaid = true;
    }
    return {
      id: row.id,
      label: HOLDINGS_SUMMARY_LABELS[row.id] ?? row.label,
      value: row.value == null ? MISSING_VALUE : share ? `${row.value.toFixed(2)}%` : row.value.toFixed(2),
      detail,
    };
  });
}
/**
 * Cumulative return of the basket and of its benchmark across the window of
 * paired sessions the return rows measure (the last 60 at current weights, or
 * those since a 13F filing, bought and held unless current weights are
 * chosen): the path behind the two rows, whose values the legend ends on. The
 * series take the rows' names.
 */
function basketReturnSeries(model: PortfolioRiskModel): ChartTableChart["series"] {
  // A snapshot saved before the window existed covers the trailing 60.
  const sessions = model.window?.sessions ?? 60;
  const sample = sessions > 0 ? model.sample.slice(-sessions) : [];
  if (!sample.length) return [];
  const label = (id: string, fallback: string) => model.rows.risk.find((row) => row.id === id)?.label ?? fallback;
  let wealth = 1,
    benchmark = 1;
  const start = scalarPoint(new Date(sample[0]!.startDateKey), 0);
  return [
    staticSeries(
      [start, ...sample.map((row) => scalarPoint(new Date(row.dateKey), ((wealth *= 1 + row.value) - 1) * 100))],
      { id: "basket", label: label("return", "Basket return"), color: colors.positive },
    ),
    staticSeries(
      [start, ...sample.map((row) => scalarPoint(new Date(row.dateKey), ((benchmark *= 1 + row.benchmark) - 1) * 100))],
      { id: "benchmark", label: label("benchmark", `${model.benchmark ?? "SPY"} return`), color: colors.textMuted },
    ),
  ];
}
/** A row's own dated history, from its first computed value; null when fewer than two points plot. */
function rowHistorySeries(row: RiskDisplayRow): ChartTableChart["series"] | null {
  const history = row.history ?? [];
  const first = history.findIndex((point) => point.value != null && Number.isFinite(point.value));
  if (first < 0 || history.slice(first).filter((point) => point.value != null).length < 2) return null;
  return [staticSeries(
    history.slice(first).map((point) => scalarPoint(new Date(point.date), point.value)),
    { id: row.id, label: row.label, color: colors.positive },
  )];
}
/**
 * The basket's members, largest weight first, and each pair's correlation by
 * symbol, for the heat matrix. Null when two members share a symbol (two
 * listings of one name), which only the list of pairs tells apart.
 */
function basketCorrelationMatrix(model: PortfolioRiskModel): {
  symbols: string[];
  correlation: (row: string, column: string) => number | null;
} | null {
  const members = model.holdings.filter((row) => row.weight != null).sort((left, right) => right.weight! - left.weight!);
  const symbols = members.map((row) => row.symbol);
  if (new Set(symbols).size !== symbols.length) return null;
  const ids = new Map(members.map((row) => [row.symbol, row.id]));
  const pairs = new Map<string, number | null>();
  for (const row of model.correlation) {
    pairs.set(`${row.left}\u0000${row.right}`, row.value);
    pairs.set(`${row.right}\u0000${row.left}`, row.value);
  }
  return {
    symbols,
    correlation: (row, column) => row === column ? 1 : pairs.get(`${ids.get(row)}\u0000${ids.get(column)}`) ?? null,
  };
}
/**
 * An evidence view with nothing in it: what it needs, the broker route where a
 * broker brings it, then the import. A saved snapshot says only what it
 * lacked: nothing can be added to it.
 */
function EvidenceEmptyState({ need, onImport }: { need: ReturnType<typeof evidenceNeed>; onImport: (() => void) | null }) {
  return (
    <PaneStatusBody
      empty
      emptyTitle={need.title}
      emptyMessage={onImport ? need.message : undefined}
      actions={onImport ? <>
        {need.broker ? <Button label="Add Broker Account" compact onPress={startBrokerAdd} /> : null}
        <Button label="Import evidence" variant="secondary" compact onPress={onImport} />
      </> : undefined}
    />
  );
}
// No column: rows keep the model order (return, risk, tail), which reads better than A-Z.
const DEFAULT_SORT = { column: "", direction: "asc" as const };
const EMPTY_MODEL: PortfolioRiskModel | null = null;
function RiskDetail({
  row,
  width,
  height,
  scrollRef,
  focused = false,
}: {
  row: RiskDisplayRow;
  width: number;
  height: number;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  focused?: boolean;
}) {
  // Resolved per render so the chart follows the active theme.
  const themeColors = useThemeColors();
  const chartColors = useMemo(() => resolveChartPalette(themeColors), [themeColors]);
  const items: StatItem[] = [
    {
      id: "value",
      label: "Value",
      value: riskValue(row),
      detail: row.asOf?.slice(0, 10) ?? "Source date unavailable",
    },
    ...(row.percentile != null ? [{ id: "percentile", label: "Pctl 1Y", value: riskPercentile(row) }] : []),
    { id: "evidence", label: "Evidence", value: riskEvidence(row), wide: true },
  ];
  const statRows = statGridRows(items, width);
  const points = (row.history ?? []).map((point, index) => ({
    date: new Date(point.date),
    time: Date.parse(point.date),
    sourceIndex: index,
    close: point.value ?? NaN,
    open: point.value ?? NaN,
    high: point.value ?? NaN,
    low: point.value ?? NaN,
    volume: 0,
  }));
  return (
    <ScrollBox ref={scrollRef} width={width} height={height} scrollY>
      <StatGrid items={items} width={width} />
      {points.filter((row) => Number.isFinite(row.close)).length > 1 && (
        <Box paddingX={1}>
          <StaticChartSurface
            points={points}
            width={Math.max(12, width - 2)}
            height={Math.max(5, height - statRows)}
            mode="line"
            calendarSpaced
            showTimeAxis
            colors={chartColors}
            yAxisLabel={row.unit}
            focused={focused}
          />
        </Box>
      )}
    </ScrollBox>
  );
}

export function PortfolioRiskPane({ focused, width, height }: PaneProps) {
  const instance = usePaneInstance(),
    renderer = useRendererHost();
  const { showPane, createPaneFromTemplate } = usePluginAppActions();
  const portfolios = useAppSelector((state) => state.config.portfolios),
    tickers = useAppSelector((state) => state.tickers),
    brokerAccounts = useAppSelector((state) => state.brokerAccounts);
  const focusedCollection = useAppSelector((state) =>
    getFocusedCollectionId(state),
  );
  const [frozen] = usePaneSettingValue<PortfolioRiskModel | null>(
    "riskSnapshot",
    EMPTY_MODEL,
  );
  const fallback =
    resolvePortfolioId(portfolios, instance?.params?.portfolioId) ??
    resolveTemplatePortfolioId(portfolios, focusedCollection) ??
    "";
  const [selectedPortfolio, setPortfolio] = usePluginPaneState<string>(
    "risk:portfolio",
    fallback,
  );
  const portfolio =
    frozen?.portfolio ??
    portfolios.find((row) => row.id === selectedPortfolio) ??
    portfolios.find((row) => row.id === fallback);
  const [initialView] = usePaneSettingValue("riskView", "risk");
  const [savedView, setView] = usePluginPaneState<string>(
    "risk:view",
    initialView,
  );
  const sectorsView = savedView === "sectors";
  const view: RiskView = RISK_VIEWS.includes(savedView as RiskView)
    ? (savedView as RiskView)
    : "risk";
  const [evidenceText, setEvidenceText] = usePaneSettingValue(
    "riskEvidence",
    "",
  );
  // Imported evidence wins; otherwise the broker's own history supplies it when it can.
  const config = useAppSelector((state) => state.config);
  const marketData = useAssetData();
  const brokerPerformance = useBrokerPortfolioPerformance(
    evidenceText.trim() ? null : portfolio ?? null,
    config,
  );
  const brokerEvidence = useMemo(
    () => portfolio && !evidenceText.trim()
      ? brokerPerformanceEvidence(portfolio, brokerPerformance.performance)
      : null,
    [brokerPerformance.performance, evidenceText, portfolio],
  );
  const [equity] = usePaneSettingValue("equityShift", -10),
    [rates] = usePaneSettingValue("rateShift", 100),
    [volatility] = usePaneSettingValue("volShift", 10),
    [fxShift] = usePaneSettingValue("fxShift", ""),
    [assetShift] = usePaneSettingValue("assetShift", ""),
    [since] = usePaneSettingValue("riskSince", "trailing"),
    [weights] = usePaneSettingValue("riskWeights", "13f");
  // Currency and price shocks as the settings give them; one that does not read is named in the footer, not applied.
  const shocks = useMemo(() => {
    const errors: string[] = [];
    function read<T>(text: unknown, parse: (text: string, flag: string) => T[], label: string): T[] {
      if (!String(text ?? "").trim()) return [];
      try {
        return parse(String(text), label);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : `${label} unreadable`);
        return [];
      }
    }
    return { fx: read(fxShift, parseFxShifts, "FX shift"), assets: read(assetShift, parseAssetShifts, "Asset shift"), errors };
  }, [fxShift, assetShift]);
  // The cash beside the holdings: the broker account's last saved balances by currency, else the portfolio's own.
  const cash = useMemo(() => {
    if (!portfolio) return [];
    const account = resolvePortfolioAccountState(portfolio, { config, brokerAccounts }, { status: null, accounts: [] })?.account;
    return riskCashLines(portfolio, account);
  }, [brokerAccounts, config, portfolio]);
  // The currencies the load prices, kept by value so a resynced account with the same ones reloads nothing.
  const cashKey = cash.map((line) => line.currency).join(",");
  const cashCurrencies = useMemo(() => (cashKey ? cashKey.split(",") : []), [cashKey]);
  const riskWindow = useMemo(
    () => (since === "filed" ? { since: "filed" as const, weights: weights === "current" ? "current" as const : "13f" as const } : {}),
    [since, weights],
  );
  const [actionStatus, setActionStatus] = useState<string | null>(null);
  const [selected, setSelected] = usePluginPaneState<string | null>(
    "risk:selected",
    null,
  );
  const [open, setOpen] = usePluginPaneState<string | null>("risk:open", null);
  const [sort, setSort] = usePluginPaneState<{
    column: string;
    direction: "asc" | "desc";
  }>("risk:sort", DEFAULT_SORT);
  const localTickers = useMemo(
    () =>
      portfolio
        ? portfolioRiskTickers([...tickers.values()], portfolio.id)
        : [],
    [portfolio?.id, tickers],
  );
  const requests = useMemo(
    () => (portfolio ? portfolioRiskRequests(localTickers, portfolio.id, !(portfolio.brokerId || portfolio.brokerInstanceId || portfolio.brokerAccountId)) : []),
    [localTickers, portfolio],
  );
  const session = useResearchCloudSession();
  const loadSectors = useCallback((refresh: boolean, signal: AbortSignal) => portfolioSectorReport({
    rawArgument: portfolio!.id, argument: portfolio!.id, symbols: [], options: {},
  }, {
    marketData: marketData!, apiClient, config, signal, refresh,
    resolvePortfolio: async () => ({ portfolio: portfolio!, tickers: localTickers }),
  }), [config, localTickers, marketData, portfolio, session.displayScope]);
  const sectors = useAsyncResource(sectorsView && portfolio && marketData ? loadSectors : null, { clearOnError: isAccessDenied });
  const loader = useCallback(
    async (force: boolean) => {
      const [market, brokerOptions] = await Promise.all([
        loadPortfolioRiskMarket(requests, force, portfolio!.currency, cashCurrencies),
        loadPortfolioOptionBook(localTickers, portfolio!),
      ]);
      return { ...market, brokerOptions };
    },
    [requests, localTickers, portfolio, cashCurrencies, session.displayScope],
  );
  const resource = useAsyncResource(!frozen && portfolio ? loader : null, {
    clearOnError: isAccessDenied,
  });
  useAutoRefresh(resource.updatedAt, resource.load);
  // The Stress view's episodes read years-old closes of each holding, so they
  // load only there, once the market load says which holdings the basket takes.
  const episodeTargetsKey = useMemo(() => {
    if (frozen || view !== "stress" || !resource.data) return null;
    const held = localTickers.map(riskInstrumentOf);
    const targets = riskEpisodeTargets(resource.data, held);
    return targets.length ? JSON.stringify(targets) : null;
  }, [frozen, localTickers, resource.data, view]);
  const episodeLoader = useMemo(
    () => (episodeTargetsKey && portfolio
      ? () => loadRiskEpisodeHistory(JSON.parse(episodeTargetsKey) as RiskEpisodeTarget[], portfolio.currency)
      : null),
    [episodeTargetsKey, portfolio?.currency, session.displayScope],
  );
  const episodeResource = useAsyncResource(episodeLoader, { clearOnError: isAccessDenied, keepPreviousData: session.displayScope });
  // A reload reads the kept closes again and asks only for those that failed
  // (a rate limit on a large book), so it follows the market data's cadence.
  useAutoRefresh(episodeResource.updatedAt, episodeResource.load);
  const episodeState = useMemo<RiskEpisodeState | undefined>(
    () => (!episodeLoader ? undefined : episodeResource.data ?? { pending: true, error: episodeResource.error }),
    [episodeLoader, episodeResource.data, episodeResource.error],
  );
  const derived = useMemo(() => {
    if (frozen) return { model: frozen, error: null };
    if (!portfolio || (!resource.data && !evidenceText.trim() && !brokerEvidence))
      return { model: null, error: null };
    const market = resource.data
      ? { ...resource.data, ...(episodeState ? { episodes: episodeState } : {}) }
      : {
          histories: [],
          yields: null,
          volatility: null,
          warnings: [],
          fetchedAt: new Date().toISOString(),
        };
    try {
      return {
        model: buildPortfolioRisk(
          portfolio,
          localTickers,
          market,
          evidenceText.trim() ? parsePortfolioRiskEvidence(evidenceText) : brokerEvidence,
          {
            equity: Number(equity),
            rates: Number(rates),
            volatility: Number(volatility),
            fx: shocks.fx,
            assets: shocks.assets,
          },
          riskWindow,
          cash,
        ),
        error: null,
      };
    } catch (error) {
      return {
        model: buildPortfolioRisk(portfolio, localTickers, market, null, undefined, riskWindow, cash),
        error: error instanceof Error ? error.message : "Evidence invalid",
      };
    }
  }, [
    frozen,
    portfolio,
    localTickers,
    resource.data,
    episodeState,
    evidenceText,
    brokerEvidence,
    equity,
    rates,
    volatility,
    shocks,
    riskWindow,
    cash,
  ]);
  const model = derived.model;
  const marketLoading = resource.loading && !resource.data;
  // A basket view with nothing to estimate says why in the body, not with a table of dashes.
  const basketBody = useMemo<{ loading?: boolean; error?: string; title?: string; message?: string; noHoldings?: boolean } | null>(() => {
    if (!model || !BASKET_VIEWS.has(view)) return null;
    if (!frozen && !resource.data)
      return marketLoading ? { loading: true } : resource.error ? { error: resource.error } : null;
    if (view === "holdings") return null;
    const shortfall = riskCoverageShortfall(model.coverage);
    // The currency and price shocks reprice the book without the basket, so they stay; the footer says why the basket scenarios do not.
    if (shortfall && view === "stress" && model.rows.stress.some(isShockRow)) return null;
    // A portfolio with no holdings says where they come from, as the other panes' empty states do.
    return shortfall && !model.coverage?.holdings ? { ...shortfall, message: noHoldingsHint(), noHoldings: true } : shortfall;
  }, [frozen, marketLoading, model, resource.data, resource.error, view]);
  // Stress with too little covered for the basket scenarios, its shocks shown alone.
  const stressShortfall = useMemo(
    () => (!basketBody && model && view === "stress" ? riskCoverageShortfall(model.coverage) : null),
    [basketBody, model, view],
  );
  const holdingsSummary = useMemo(
    () => view === "holdings" ? holdingsSummaryItems((model?.rows.holdings ?? []).filter((row) => HOLDINGS_SUMMARY_ROW_IDS.has(row.id))) : [],
    [model, view],
  );
  const rows = useMemo(
    () =>
      (basketBody ? [] : model?.rows[view] ?? [])
        .filter((row) => view !== "holdings" || !HOLDINGS_SUMMARY_ROW_IDS.has(row.id))
        .filter((row) => !stressShortfall || isShockRow(row))
        .sort((a, b) => {
        if (!sort.column) return 0;
        const left = a[sort.column as keyof RiskDisplayRow],
          right = b[sort.column as keyof RiskDisplayRow];
        if (left == null) return right == null ? 0 : 1;
        if (right == null) return -1;
        return (
          (typeof left === "number" && typeof right === "number"
            ? left - right
            : String(left).localeCompare(String(right))) *
          (sort.direction === "asc" ? 1 : -1)
        );
      }),
    [basketBody, stressShortfall, model, view, sort],
  );
  const openRow = rows.find((row) => row.id === open);
  const evidenceMissing = EVIDENCE_VIEWS.has(view) && rows.length === 0;
  // A broker linked to the portfolio may still be sending its account history.
  const evidenceLoading = evidenceMissing && view === "performance" && brokerPerformance.loading;
  const detailScrollRef = useRef<ScrollBoxRenderable | null>(null);
  // Evidence that says the same thing on every row belongs in the footer, not repeated per row; a shared date shows
  // where there is room, so every number keeps its date beside it.
  const showPercentile = rows.some((row) => row.percentile != null);
  const sharedDate =
    rows.length > 1 &&
    rows.every((row) => row.asOf?.slice(0, 10) === rows[0]!.asOf?.slice(0, 10));
  const sharedEvidence =
    rows.length > 1 && rows.every((row) => row.detail === rows[0]!.detail)
      ? rows[0]!.detail
      : null;
  // The risk rows read their window in their labels, so the footer names how the tail rows are estimated instead of a column.
  const footerEvidence = (view === "risk" ? rows.find((row) => TAIL_ROW_IDS.has(row.id))?.detail : null) ?? sharedEvidence;
  const importEvidence = useCallback(async () => {
    try {
      const text = await renderer.readText(),
        evidence = parsePortfolioRiskEvidence(text);
      if (
        !evidence ||
        evidence.portfolioId !== portfolio?.id ||
        evidence.currency !== portfolio?.currency
      )
        throw new Error(
          "Clipboard evidence must match the selected portfolio and currency",
        );
      setEvidenceText(JSON.stringify(evidence));
      setActionStatus("Evidence imported");
    } catch (error) {
      setActionStatus(error instanceof Error ? error.message : "Import failed");
    }
  }, [renderer, portfolio?.id, portfolio?.currency, setEvidenceText]);
  const nextPortfolio = useCallback(() => {
    const next =
      portfolios[
        (portfolios.findIndex((row) => row.id === portfolio?.id) + 1) %
          portfolios.length
      ];
    if (next) {
      setPortfolio(next.id);
      setOpen(null);
      setActionStatus(null);
    }
  }, [portfolios, portfolio?.id, setPortfolio, setOpen]);
  const language = useAppLanguage();
  const hints = useMemo(
    () =>
      frozen || sectorsView
        ? []
        : [
            {
              id: "import",
              key: "i",
              label: translatedHintLabel("Import evidence", "mport evidence"),
              onPress: () => void importEvidence(),
            },
          ],
    [frozen, importEvidence, language, sectorsView],
  );
  // Only real data limitations raise the footer warning; the empty evidence
  // views say what they need in the body, with the import action. What
  // concerns one holding is its row's: a left-out holding's reason is its
  // detail, a holding's or an option's failure its note under the table.
  const failures = sectorsView ? sectors.data?.errors ?? [] : [
    ...(model ? riskPaneWarnings(model) : []),
    ...(view === "performance" ? model?.performanceEstimate?.warnings ?? [] : []),
    ...shocks.errors,
    ...(derived.error ? [derived.error] : []),
    ...(resource.error ? [resource.error] : []),
  ];
  const notices = [
    ...(sectorsView ? [] : model?.notes ?? []),
    ...failures,
  ];
  // What the basket views cover of the book and leave out, unless the body already says why they show nothing.
  // Stress showing its shocks alone says instead why the basket scenarios are not there.
  const coverage = useMemo(
    () => (!model || !BASKET_VIEWS.has(view) || basketBody || stressShortfall ? null : riskCoverageParts(model.coverage)),
    [basketBody, model, stressShortfall, view],
  );
  const coverageText = !model || !BASKET_VIEWS.has(view) || basketBody
    ? null
    : stressShortfall
      ? `Index, 10Y, VIX and episode scenarios: ${stressShortfall.title.replace(/\.$/, "").replace(/^[A-Z](?=[a-z])/, (letter) => letter.toLowerCase())}`
      : coverage?.text ?? null;
  // The days the returns are on, for a basket that mixes markets: the views read from its returns say so.
  const calendar = model && DAILY_CLOSE_VIEWS.has(view) && !basketBody && !stressShortfall ? model.calendar ?? null : null;
  const asOfDate = (stressShortfall ? rows : model?.rows[view])?.find((row) => row.asOf)?.asOf?.slice(0, 10) ?? null;
  // The views estimated from returns name the currency a non-USD account's returns were converted into.
  const returnsCurrency = BASKET_VIEWS.has(view) && view !== "holdings" && !stressShortfall ? riskReturnsCurrency(model) : null;
  const fxFigures: StatItem[] = model && BASKET_VIEWS.has(view) && !basketBody ? [
    ...(model.notionalFx?.length ? [{ id: "notional-fx", label: "Notional FX", value: model.notionalFx.join("; "), wide: true }] : []),
    ...(returnsCurrency && model.accountConversion ? [{ id: "returns-fx", label: "Returns FX", value: `daily ${model.accountConversion.pair} closes`, wide: true }] : []),
  ] : [];
  // What the figures are read from and to when: the basket's daily closes, or the marks and evidence of that day.
  // The shocks alone are repriced at the current marks.
  const sourceText = basketBody || !asOfDate
    ? null
    : DAILY_CLOSE_VIEWS.has(view) && !stressShortfall ? `daily closes to ${asOfDate}` : `as of ${asOfDate}`;
  // Each fact its own segment, in the order a narrow footer keeps them: what the numbers cover, how the tail rows are
  // estimated and on which days; the date and the currency give way first. A capture keeps the first three, which say
  // what its rows leave out and how they read. Dated evidence only when a row has a date; a missing date is not a
  // claim about history.
  const tailMethodShort = view === "risk" && footerEvidence ? footerEvidence.replace(/^historical, 1-day, \d+%, /, "historical, ") : null;
  const infoSegments = useMemo((): PaneFooterSegment[] => {
    if (sectorsView) {
      const date = sectors.data?.metadata?.benchmarkAsOf;
      return typeof date === "string" && date !== new Date().toISOString().slice(0, 10)
        ? [{ id: "benchmark-date", parts: [{ text: `SPY holdings ${date}`, tone: "muted" }] }] : [];
    }
    if (!model || basketBody) return [];
    const muted = (text: string) => [{ text, tone: "muted" as const }];
    const text = (id: string, value: string | null | undefined, extra: Partial<PaneFooterSegment> = {}): PaneFooterSegment[] =>
      value ? [{ id, parts: muted(value), ...extra }] : [];
    return [
      ...text("coverage", coverageText, { capture: true,
        ...(coverage?.leftOut && coverageText ? {
          notice: tf("These figures leave out {symbols}.", { symbols: coverage.leftOut }),
          row: { parts: muted(coverage.basket), variants: [muted(coverage.basketShort)] },
        } : stressShortfall && coverageText ? { notice: coverageText } : {}),
        ...(coverage && coverage.short !== coverage.text ? { variants: [muted(coverage.short), muted(coverage.shortest)] } : {}) }),
      // The tail rows' labels say 1D and 95%: a narrow row keeps the rest of the method.
      ...text("method", asOfDate ? footerEvidence : null, { capture: true, ...(tailMethodShort && tailMethodShort !== footerEvidence ? { variants: [muted(tailMethodShort)] } : {}) }),
      ...text("calendar", calendar, { capture: true }),
      ...text("source", sourceText, { asOf: true }),
      // The coverage names the currency of its basket value; a non-USD account's returns say what they converted into.
      // An evidence view with nothing in it has no amounts for a currency to describe.
      ...text("currency", returnsCurrency || coverageText || evidenceMissing ? null : model.portfolio.currency),
      ...text("evidence", EVIDENCE_VIEWS.has(view) && model.evidence ? model.evidence.source : null),
    ];
  }, [asOfDate, basketBody, calendar, coverage, coverageText, evidenceMissing, footerEvidence, model, returnsCurrency, sectors.data, sectorsView, sourceText, tailMethodShort, view]);
  usePaneNoticeFooter({
    registrationId: "portfolio-risk-notices",
    notices,
    focused,
    enabled: !openRow,
    // A capture's footer says what the basket leaves out and how it reads; of the warnings it prints only what failed.
    captureNotes: failures,
  });
  usePaneFooter(
    "portfolio-risk",
    () => ({
      info: [
        ...((sectorsView ? sectors.loading : resource.loading || (view === "stress" && episodeResource.loading))
          ? [
              {
                id: "loading",
                progress: true,
                parts: [
                  { text: t("loading history"), tone: "muted" as const },
                ],
              },
            ]
          : []),
        // Coverage first: a narrow footer cuts the method and the date before what the numbers cover. The source's
        // date gives way to a capture's own dated status line.
        ...infoSegments,
        ...(actionStatus
          ? [
              {
                id: "import",
                parts: [{ text: actionStatus, tone: "muted" as const }],
              },
            ]
          : []),
      ],
      hints,
    }),
    [resource.loading, view, episodeResource.loading, infoSegments, actionStatus, hints, sectors.loading, sectorsView],
  );
  useShortcut(
    (event) => {
      if (
        event.defaultPrevented ||
        event.propagationStopped ||
        event.targetEditable ||
        event.ctrl ||
        event.alt ||
        event.meta
      )
        return;
      const hint = hints.find((row) => row.key === event.name);
      if (hint) {
        event.preventDefault();
        event.stopPropagation();
        hint.onPress();
      } else if (event.name === "p" && !frozen && portfolios.length > 1) {
        event.preventDefault();
        event.stopPropagation();
        nextPortfolio();
      } else if (event.name === "r" && sectorsView) {
        sectors.reload();
      } else if (event.name === "r" && !frozen) {
        resource.reload();
        // The episodes too: a read that failed is asked again.
        if (view === "stress") episodeResource.reload();
      }
    },
    { enabled: focused, scope: "portfolio-risk", phase: "before" },
  );
  // A unit every row shares goes in the value header, so the cells are bare numbers.
  const sharedUnit = sharedWordUnit(rows);
  // The chart follows the selected row: its own history, or for the return
  // rows the basket against SPY. Performance charts the account's TWR.
  const chartRow = rows.find((row) => row.id === selected) ?? rows[0];
  const chart = useMemo<ChartTableChart | null>(() => {
    if (!model) return null;
    if (view === "performance") {
      if (model.performanceEstimate) return {
        series: [staticSeries(
          model.performanceEstimate.points.map((row) => scalarPoint(new Date(row.date), row.value)),
          { id: "estimated-value", label: model.performanceEstimate.label, color: colors.positive, calendarSpaced: true },
        )],
        formatValue: (value: number) => formatCurrency(value, model.portfolio.currency),
        formatAxisValue: formatPlainAxis,
        remoteKind: "portfolio-risk-history",
      };
      if (!model.performance) return null;
      return {
        series: [staticSeries(
          model.performance.points.map((row) => scalarPoint(new Date(row.date), (row.wealth - 1) * 100)),
          { id: "twr", label: "TWR", color: colors.positive, calendarSpaced: true },
        )],
        formatValue: formatPercentValue,
        formatAxisValue: formatPercentAxis,
        remoteKind: "portfolio-risk-history",
      };
    }
    if (!chartRow) return null;
    const series = view === "risk" && RETURN_ROW_IDS.has(chartRow.id) && model.sample.length
      ? basketReturnSeries(model)
      : rowHistorySeries(chartRow);
    // Holdings, pairs and scenarios carry no history; the metrics wait for theirs.
    if (!series?.length) return marketLoading && chartRow.history ? { loading: true } : null;
    const percent = chartRow.unit === "%";
    return {
      series,
      formatValue: percent
        ? formatPercentValue
        : (value: number) => sharedUnit ? value.toFixed(2) : riskValue({ ...chartRow, value }),
      formatAxisValue: percent ? formatPercentAxis : formatPlainAxis,
      remoteKind: "portfolio-risk-history",
    };
  }, [chartRow, marketLoading, model, sharedUnit, view]);
  const attributionParts = view === "attribution" && rows.some((row) => row.allocation != null);
  const factorFits = rows.some((row) => row.rSquared !== undefined);
  const valueHeader = attributionParts
    ? "Total pp"
    : sharedUnit
      ? sharedUnit.length <= 3 ? `Value ${sharedUnit}` : sharedUnit
      : "Value";
  // Dates that differ always show; one every row shares shows where the row has room for it beside the figures.
  const columns = useMemo<DataTableColumn[]>(() => {
    const figureColumns: DataTableColumn[] = [
      {
        id: "value",
        label: valueHeader,
        // A tail loss reads in money beside its percent: 2.60% ($5,735).
        width: sharedUnit || attributionParts ? Math.max(9, valueHeader.length) : rows.some((row) => row.amount != null) ? 18 : 16,
        align: "right",
      },
      ...(attributionParts
        ? ATTRIBUTION_PARTS.map((part) => ({ id: part.id, label: part.label, width: 11, align: "right" as const }))
        : []),
      // A factor's beta reads with how much of the basket it explains; a weak fit says so.
      ...(factorFits ? [{ id: "rSquared", label: "R²", width: 9, align: "right" as const }] : []),
      ...(showPercentile ? [{ id: "percentile", label: "Pctl 1Y", width: 8, align: "right" as const }] : []),
    ];
    const asOfColumn: DataTableColumn = { id: "asOf", label: "As of", width: 11, align: "left" };
    // A cell for the scrollbar a long table draws.
    const includeAsOf = !sharedDate || getTableWidth([{ width: 19, align: "left" }, ...figureColumns, asOfColumn]) + 1 <= width;
    const headers: DataTableColumn[] = [
      { id: "label", label: LABEL_HEADERS[view], width: Math.min(30, Math.max(19, width - 45)), align: "left" },
      ...figureColumns,
      // Every row's date where there is room, the one they share too: each number says when it is from.
      ...(includeAsOf ? [asOfColumn] : []),
      // Attribution's evidence is the three effects, now columns of their own.
      ...(width >= 95 && !footerEvidence && !attributionParts
        ? [{ id: "detail", label: "Evidence", width: 22, flexGrow: 1, align: "left" as const }]
        : []),
    ];
    return headers.map(riskHeader);
  }, [language, width, view, valueHeader, sharedUnit, attributionParts, factorFits, footerEvidence, showPercentile, sharedDate, rows]);
  const selectView = (value: string) => {
    setView(value);
    setOpen(null);
    setSelected(null);
  };
  // The view strip takes a row when it is not in the title bar; the portfolio
  // bar, the holdings summary and the chart sit on the root view only.
  const { strip: tabStrip, rows: tabRows } = usePaneTabs(portfolio ? {
    tabs,
    activeValue: sectorsView ? "sectors" : view,
    onSelect: selectView,
    focused: focused && !openRow,
    compact: true,
  } : null);
  const rootHeight = Math.max(3, height - tabRows);
  // Correlation shows the heat matrix CORR draws while every holding fits the
  // pane under the portfolio bar; a larger basket lists its pairs, strongest first.
  const basketMatrix = useMemo(
    () => (view === "correlation" && model && !basketBody ? basketCorrelationMatrix(model) : null),
    [basketBody, model, view],
  );
  const matrixShown = !!basketMatrix && correlationMatrixFits(basketMatrix.symbols, width, rootHeight - 1);
  // The matrix has no row detail: a pair opened from the list closes once the matrix takes its place.
  useEffect(() => {
    if (matrixShown && open) setOpen(null);
  }, [matrixShown, open, setOpen]);
  const matrixSymbols = matrixShown ? basketMatrix!.symbols : [];
  const { pinTicker, navigateTicker } = usePluginTickerActions();
  const openMatrixSymbol = useCallback((symbol: string) => {
    // A holding opens the listing it is (AAA held on ASX), not the one the bare symbol typed means.
    const saved = tickers.get(symbol);
    if (saved) pinTicker(symbol, { floating: true, paneType: TICKER_RESEARCH_PANE_ID, exchange: saved.metadata.exchange });
    else navigateTicker(symbol);
  }, [navigateTicker, pinTicker, tickers]);
  // CORR's cursor, hover and keys; a pair opens in GR, as it does from CORR.
  const matrixNavigation = useCorrelationMatrixNavigation({
    symbols: matrixSymbols,
    focused: focused && matrixShown,
    scope: "portfolio-risk:matrix",
    onOpenPair: (pair) => createPaneFromTemplate("relationship-graph-pane", { symbols: pair, arg: formatTickerListInput(pair) }),
    onOpenSymbol: openMatrixSymbol,
  });
  if (!portfolio)
    return (
      <EmptyState
        title="No local portfolio."
        hint="Add holdings in PF, then open PORT."
      />
    );
  const portfolioQueryBar = (
    <QueryBar
      width={width}
      filters={[{
        id: "portfolio",
        label: t("Portfolio"),
        value: portfolio.id,
        options: portfolios.length
          ? portfolios.map((row) => ({ value: row.id, label: portfolioTabLabel(row, config), translate: false }))
          : [{ value: portfolio.id, label: portfolioTabLabel(portfolio, config), translate: false }],
        onChange: (id: string) => {
          setPortfolio(id);
          setOpen(null);
        },
      }]}
    />
  );
  if (sectorsView) {
    const sectorRows = sectors.data?.sections[0]?.rows ?? [];
    return (
      <Box width={width} height={height} flexDirection="column">
        {tabStrip}
        {portfolioQueryBar}
        {sectorRows.length ? <DataTableView<HeadlessPaneRow, DataTableColumn>
          columns={sectorColumns.map(riskHeader)}
          items={sectorRows}
          emptyStateTitle="No sector comparison available"
          selection={{ kind: "none" }}
          rootHeight={Math.max(1, rootHeight - 1)}
          getItemKey={(row) => String(row.sector)}
          renderCell={(row, column) => ({ text: column.id === "sector" ? String(row.sector)
            : formatNumber(typeof row[column.id] === "number" ? row[column.id] as number : undefined, 2) })}
          sortColumnId={null}
          sortDirection="asc"
        /> : <PaneStatusBody loading={sectors.loading} error={sectors.error} loadingLabel="Loading sectors" emptyTitle="No sector comparison available" />}
      </Box>
    );
  }
  if (!model)
    return (
      <Box width={width} height={height} flexDirection="column">
        {tabStrip}
        <PaneStatusBody
          loading={resource.loading}
          error={resource.error}
          loadingLabel="Loading portfolio risk"
          emptyTitle="Risk data unavailable"
        />
      </Box>
    );
  if (matrixShown)
    return (
      <Box width={width} height={height} flexDirection="column">
        {tabStrip}
        <Box width={width} height={rootHeight} flexDirection="column" overflow="hidden">
          {portfolioQueryBar}
          <CorrelationMatrixGrid
            symbols={matrixSymbols}
            width={width}
            height={rootHeight - 1}
            correlation={basketMatrix!.correlation}
            {...matrixNavigation.grid}
            onOpenSymbol={openMatrixSymbol}
          />
        </Box>
      </Box>
    );
  return (
    <Box width={width} height={height} flexDirection="column">
      {tabStrip}
      <DataTableStackView<RiskDisplayRow, DataTableColumn>
        focused={focused}
        columns={columns}
        items={rows}
        getItemKey={getKey}
        rootBefore={
          <ChartTableHeader
            width={width}
            height={rootHeight}
            tableRows={rows.length}
            tableChromeRows={chartTableChromeRows(columns, width)}
            // In the root only: a detail changes nothing the portfolio filter picks.
            query={portfolioQueryBar}
            figures={[...holdingsSummary, ...fxFigures]}
            chart={chart}
          />
        }
        rootHeight={rootHeight}
        resetScrollKey={`${portfolio.id}:${view}`}
        selection={{
          kind: "id",
          selectedId: selected,
          getId: getKey,
          onChange: setSelected,
        }}
        sortColumnId={sort.column}
        sortDirection={sort.direction}
        onHeaderClick={(column) =>
          setSort({
            column,
            direction:
              sort.column === column && sort.direction === "asc"
                ? "desc"
                : "asc",
          })
        }
        renderCell={(row, column) => {
          // Without the evidence column an episode says beside its label how much of it is proxied.
          if (column.id === "label")
            return { text: row.marker && !columns.some((entry) => entry.id === "detail") ? `${row.label} (${row.marker})` : row.label };
          const weakFit = isWeakFactorFit(row.rSquared);
          if (column.id === "value")
            return row.leftOut
              ? { text: "left out", value: null, color: colors.textMuted }
              : { text: sharedUnit || attributionParts ? bareValue(row) : riskValue(row), ...(weakFit ? { color: colors.textMuted } : {}) };
          if (column.id === "rSquared")
            return row.rSquared == null
              ? { text: MISSING_VALUE }
              : { text: `${weakFit ? "weak " : ""}${row.rSquared.toFixed(2)}`, value: row.rSquared, ...(weakFit ? { color: colors.textMuted } : {}) };
          if (column.id === "percentile") return { text: riskPercentile(row) };
          if (column.id === "asOf") return { text: row.asOf?.slice(0, 10) ?? MISSING_VALUE };
          if (column.id === "allocation" || column.id === "selection" || column.id === "interaction") {
            const part = row[column.id];
            return { text: part == null ? MISSING_VALUE : part.toFixed(2) };
          }
          return { text: factorFits ? withoutFactorFit(row.detail) : row.detail };
        }}
        selectedTextOverridesCellColor
        rowNote={(row) => {
          const notes = model ? riskRowWarnings(model, row.label) : [];
          return notes.length ? `${row.label}: ${notes.join(" ")}` : null;
        }}
        onActivate={(row) => setOpen(row.id)}
        detailOpen={!!openRow}
        detailTitle={openRow?.label}
        onBack={() => setOpen(null)}
        detailContent={
          openRow ? (
            <RiskDetail
              row={openRow}
              width={width}
              height={Math.max(3, height - tabRows - 1)}
              scrollRef={detailScrollRef}
              focused={focused}
            />
          ) : null
        }
        detailScrollRef={detailScrollRef}
        emptyContent={
          basketBody ? (
            <PaneStatusBody
              loading={basketBody.loading}
              error={basketBody.error ?? null}
              empty={!!basketBody.title}
              loadingLabel="Loading portfolio risk"
              emptyTitle={basketBody.title}
              emptyMessage={basketBody.message || undefined}
              actions={basketBody.noHoldings ? <Button label="Open Portfolio" compact onPress={() => showPane("portfolio-list")} /> : undefined}
              example={basketBody.noHoldings ? <TableExample {...RISK_EXAMPLE} /> : undefined}
            />
          ) : evidenceLoading ? (
            <PaneStatusBody loading loadingLabel="Loading account history" />
          ) : evidenceMissing ? (
            <EvidenceEmptyState
              // Each view's own state, so Enter starts on its first action.
              key={view}
              need={evidenceNeed(view, {
                brokerLinked: !!portfolio.brokerInstanceId,
                unvaluedOptions: (model.greeks?.warnings.length ?? 0) > 0,
              })}
              onImport={frozen ? null : () => void importEvidence()}
            />
          ) : undefined
        }
        emptyStateTitle="No comparable observations."
      />
    </Box>
  );
}
