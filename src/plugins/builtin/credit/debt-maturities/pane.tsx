import { formatDay } from "../../../../components/ui/day-cell";
import { useCallback, useMemo, type ReactNode } from "react";
import { listingIdentity, useIssuerListing } from "../../shared/ticker-request";
import { Box, ScrollBox, useUiCapabilities } from "../../../../ui";
import {
  usePaneSettingValue,
  usePluginPaneState,
} from "../../../../public/react";
import {
  chartTableChromeRows,
  ChartTableHeader,
  CompositeChart,
  DataTableStackView,
  EmptyState,
  formatPercentAxis,
  KeyValueRow,
  PaneStatusBody,
  useChartTableSelection,
  usePaneNoticeFooter,
  usePaneStatusLinkFooter,
  usePaneTabs,
  type DataTableCell,
  type StatItem,
} from "../../../../components";
import { colors } from "../../../../theme/colors";
import type {
  DebtBand,
  DebtFact,
  DebtHistoryPoint,
  DebtMetric,
  DebtQuarter,
} from "../../../../api-client/debt-maturities";
import { isAccessDenied } from "../../../../api-client/errors";
import { formatCompactAxis } from "../../../../components/chart-table";
import { staticSeries } from "../../../../components/chart/static/series";
import type { PaneProps, TickerResearchTabProps } from "../../../../types/plugin";
import { useInResearchTab } from "../../equities/ticker-detail/research-tab-keys";
import { MISSING_VALUE } from "../../../../utils/format";
import { useOpenFilingLink } from "../../shared/open-filing";
import { usePaneResource } from "../../shared/pane-resource";
import { SignInWall } from "../../../cloud-ui";
import {
  isCloudSessionRequired,
  useResearchCloudSession,
} from "../../shared/research-cloud-session";
import { cachedDebtMaturities, loadDebtMaturities } from "./client";
import { debtMaturitiesHeadless, debtReportFreshness } from "./headless";
import { reportFooterInfo } from "../../shared/source-footer";
import { useUtcDay } from "../../../../react/auto-refresh";
import { useAppLanguage } from "../../../../i18n/react";
import {
  fixedIncomeDebtBandScale,
  fixedIncomeDebtCostText,
  fixedIncomeDebtFiled,
  fixedIncomeDebtMetricCaption,
  fixedIncomeDebtPercentShare,
  fixedIncomeDebtPeriod,
  fixedIncomeDebtStandard,
  fixedIncomeError,
  fixedIncomeNotice,
  fixedIncomePercentile,
  fixedIncomeTemplate,
  fixedIncomeText,
  localizeFixedIncomeColumns,
} from "../fixed-income/display";
import {
  HISTORY_COLUMNS,
  bandScaleText,
  bandTotal,
  bandsDueWithin,
  bucketBar,
  bucketColumns,
  datedBucketScale,
  debtAmount,
  debtBands,
  debtBasis,
  debtStandard,
  debtCostProxy,
  debtFilingUrl,
  debtMetricCaption,
  debtMetricValue,
  debtMoney,
  debtFreeFiling,
  debtNotices,
  debtPercent,
  historyAxis,
  historyBars,
  historyChartPoints,
  newerQuarter,
  quarterDebtText,
  sortedBuckets,
  sortedDebtHistory,
  type BucketColumn,
  type BucketColumnId,
  type DebtLatest,
  type DebtSort,
  type HistoryColumn,
  type HistoryColumnId,
  type MaturityRow,
} from "./model";
import { usePaneTickerIdentity } from "../../../../state/hooks/pane-ticker";
import { WALL_CAP_RESERVE, WallBar } from "./wall-bar";

const PANELS = [{ id: "main" }];
const TABS = [
  { value: "maturities", label: "Maturities" },
  { value: "history", label: "History" },
  { value: "filing", label: "Filing" },
];
/** A schedule in its filing's own bands has no principal by year to compare across filings. */
const BAND_TABS = TABS.filter((entry) => entry.value !== "history");
/** No schedule to show the filing of: the debt-free 10-K is the figures, the schedules before it the history. */
const DEBT_FREE_TABS = TABS.filter((entry) => entry.value !== "filing");
/** The near-term lines run edge to edge, one filing a slot. */
const LINE_SLOTS = { edges: false };
/** Legend, four plot rows and the year axis. */
const HISTORY_CHART_MIN_ROWS = 6;
const historyDate = (row: DebtHistoryPoint) => new Date(row.asOf);
/** Table header rows, plus the horizontal scrollbar when the columns overflow. */
const tableChrome = (columns: readonly { width: number }[], width: number) =>
  chartTableChromeRows(columns, width);

function MetricRow({ label, metric }: { label: string; metric: DebtMetric }) {
  const language = useAppLanguage();
  return (
    <KeyValueRow
      labelWidth={20}
      label={fixedIncomeText(label, language)}
      value={debtMetricValue(metric)}
      detail={fixedIncomeDebtMetricCaption(debtMetricCaption(metric), language)}
    />
  );
}
/** A detail sheet: the terminal sizes it in rows, the desktop fills to the footer. */
function DetailScroll({ width, height, children }: { width: number; height: number; children: ReactNode }) {
  const { nativePaneChrome } = useUiCapabilities();
  return (
    <ScrollBox
      width={width}
      height={nativePaneChrome ? undefined : height}
      flexGrow={1}
      flexBasis={0}
      minHeight={0}
      scrollY
      contentOptions={{ paddingX: 1 }}
    >
      {children}
    </ScrollBox>
  );
}
function FactDetail({
  fact,
  width,
  height,
}: {
  fact: DebtFact | null;
  width: number;
  height: number;
}) {
  const language = useAppLanguage();
  if (!fact)
    return (
      <EmptyState
        title={fixedIncomeText("Principal not reported.", language)}
        message={fixedIncomeText("No unambiguous matching fact in this filing.", language)}
      />
    );
  return (
    <DetailScroll width={width} height={height}>
      <KeyValueRow
        labelWidth={20}
        label={fixedIncomeText("Principal", language)}
        value={`${fact.value.toLocaleString("en-US")} ${fact.unit}`}
        detail={fact.end}
      />
      <KeyValueRow
        labelWidth={20}
        label={fixedIncomeText("Filed", language)}
        value={formatDay(fact.filed)}
        detail={fact.form}
      />
      <KeyValueRow labelWidth={20} label={fixedIncomeText("Accession", language)} value={fact.accession} />
      <KeyValueRow labelWidth={20} label={fixedIncomeText("SEC concept", language)} value={fact.tag} />
    </DetailScroll>
  );
}
/** A 10-Q amount with the concept it was filed under. */
function QuarterFactRow({ label, fact }: { label: string; fact: DebtFact | null }) {
  const language = useAppLanguage();
  return (
    <KeyValueRow
      labelWidth={20}
      label={fixedIncomeText(label, language)}
      value={fact ? `${fact.value.toLocaleString("en-US")} ${fact.unit}` : fixedIncomeText("Not reported", language)}
      detail={fact?.tag}
    />
  );
}
/** A band as the filing reports it: its amount, the rows or members it was read from, and the filing. */
function BandDetail({
  band,
  latest,
  width,
  height,
}: {
  band: DebtBand;
  latest: DebtLatest;
  width: number;
  height: number;
}) {
  const language = useAppLanguage();
  return (
    <DetailScroll width={width} height={height}>
      <KeyValueRow
        labelWidth={20}
        label={fixedIncomeText(debtBasis(latest).amount, language)}
        value={`${band.value.toLocaleString("en-US")} ${latest.currency}`}
        detail={formatDay(latest.asOf)}
      />
      <KeyValueRow
        labelWidth={20}
        label={fixedIncomeText("Filed", language)}
        value={formatDay(latest.filed)}
        detail={latest.form}
      />
      <KeyValueRow labelWidth={20} label={fixedIncomeText("Accession", language)} value={latest.accession} />
      {band.members.length ? (
        <KeyValueRow labelWidth={20} label={fixedIncomeText("Read from", language)} value={band.members.join(" + ")} />
      ) : null}
      {latest.source ? (
        <KeyValueRow labelWidth={20} label={fixedIncomeText("Table", language)} value={latest.source.concept} />
      ) : null}
    </DetailScroll>
  );
}
/**
 * The filing of a schedule in its own bands: its standard, what the amounts
 * are, how the report states them and what they were checked against.
 */
function BandFilingDetail({
  latest,
  bands,
  width,
  height,
}: {
  latest: DebtLatest;
  bands: readonly DebtBand[];
  width: number;
  height: number;
}) {
  const language = useAppLanguage();
  const basis = debtBasis(latest);
  const expense = latest.interestExpenseFact,
    source = latest.source,
    check = source?.reconciledTo;
  return (
    <DetailScroll width={width} height={height}>
      <KeyValueRow
        labelWidth={20}
        label={fixedIncomeText("As of", language)}
        value={formatDay(latest.asOf)}
        detail={latest.currency}
      />
      <KeyValueRow
        labelWidth={20}
        label={fixedIncomeText("Filed", language)}
        value={formatDay(latest.filed)}
        detail={latest.form}
      />
      <KeyValueRow labelWidth={20} label={fixedIncomeText("Accession", language)} value={latest.accession} />
      <KeyValueRow labelWidth={20} label={fixedIncomeText("Standard", language)}
        value={fixedIncomeDebtStandard(debtStandard(latest.taxonomy) ?? "Not stated", language) ?? fixedIncomeText("Not stated", language)} />
      <KeyValueRow labelWidth={20} label={fixedIncomeText("Basis", language)}
        value={fixedIncomeText(basis.words, language)} detail={basis.detail ? fixedIncomeText(basis.detail, language) : undefined} />
      <KeyValueRow
        labelWidth={20}
        label={fixedIncomeText(basis.total, language)}
        value={debtMoney(bandTotal(bands), latest.currency)}
      />
      {source ? (
        <>
          <KeyValueRow
            labelWidth={20}
            label={fixedIncomeText("Reported in", language)}
            value={fixedIncomeDebtBandScale(bandScaleText(latest.currency, source.scale, source.scaleStated), language)}
          />
          <KeyValueRow labelWidth={20} label={fixedIncomeText("Table", language)} value={source.concept} />
        </>
      ) : null}
      {check ? (
        <KeyValueRow
          labelWidth={20}
          label={fixedIncomeText("Checked against", language)}
          value={check.concept}
          detail={`${check.ratio.toFixed(2)}x`}
        />
      ) : null}
      {latest.includesLeases ? (
        <KeyValueRow labelWidth={20} label={fixedIncomeText("Lease liabilities", language)} value={fixedIncomeText("Included", language)} />
      ) : null}
      <KeyValueRow
        labelWidth={20}
        label={fixedIncomeText("Annual interest", language)}
        value={expense ? debtMoney(expense.value, expense.unit) : fixedIncomeText("Not reported", language)}
        detail={expense?.tag}
      />
      {expense?.start ? (
        <KeyValueRow
          labelWidth={20}
          label={fixedIncomeText("Expense period", language)}
          value={fixedIncomeDebtPeriod(formatDay(expense.start), formatDay(expense.end), language)}
        />
      ) : null}
    </DetailScroll>
  );
}
function FilingDetail({
  latest,
  history,
  quarter,
  width,
  height,
}: {
  latest: DebtLatest;
  history: readonly DebtHistoryPoint[];
  quarter: DebtQuarter | null;
  width: number;
  height: number;
}) {
  const language = useAppLanguage();
  const expense = latest.interestExpenseFact,
    evidence = latest.borrowingCostEvidence;
  // No debt-only proxy in the filing: interest over the year's average scheduled principal, or why there is none.
  const point = history.at(-1);
  const cost = latest.borrowingCostPercent.value === null && point ? debtCostProxy(history, point) : null;
  return (
    <DetailScroll width={width} height={height}>
      <KeyValueRow
        labelWidth={20}
        label={fixedIncomeText("As of", language)}
        value={formatDay(latest.asOf)}
        detail={latest.currency}
      />
      <KeyValueRow
        labelWidth={20}
        label={fixedIncomeText("Filed", language)}
        value={formatDay(latest.filed)}
        detail={latest.form}
      />
      <KeyValueRow labelWidth={20} label={fixedIncomeText("Accession", language)} value={latest.accession} />
      <MetricRow label="Principal total" metric={latest.totalPrincipal} />
      <MetricRow label="Annual interest" metric={latest.interestExpense} />
      <KeyValueRow
        labelWidth={20}
        label={fixedIncomeText("Interest concept", language)}
        value={expense?.tag ?? fixedIncomeText("Not reported", language)}
      />
      {expense?.start ? (
        <KeyValueRow
          labelWidth={20}
          label={fixedIncomeText("Expense period", language)}
          value={fixedIncomeDebtPeriod(formatDay(expense.start), formatDay(expense.end), language)}
        />
      ) : null}
      {cost ? (
        <KeyValueRow
          labelWidth={20}
          label={fixedIncomeText("Debt cost proxy", language)}
          value={debtPercent(cost.value)}
          detail={fixedIncomeDebtCostText(cost.basis ?? cost.reason, language)}
        />
      ) : (
        <MetricRow label="Debt cost proxy" metric={latest.borrowingCostPercent} />
      )}
      <KeyValueRow
        labelWidth={20}
        label={fixedIncomeText("Debt concepts", language)}
        value={
          evidence?.closing.map((fact) => fact.tag).join(" + ") ??
          fixedIncomeText("Not established", language)
        }
      />
      {evidence ? (
        <KeyValueRow
          labelWidth={20}
          label={fixedIncomeText("Cost period", language)}
          value={fixedIncomeDebtPeriod(formatDay(evidence.periodStart), formatDay(evidence.periodEnd), language)}
        />
      ) : null}
      <KeyValueRow
        labelWidth={20}
        label={fixedIncomeText("Rank window", language)}
        value={fixedIncomeDebtPeriod(formatDay(latest.totalPrincipal.percentile.windowStart), formatDay(latest.asOf), language)}
      />
      <KeyValueRow
        labelWidth={20}
        label={fixedIncomeText("Comparable filings", language)}
        value={String(latest.totalPrincipal.percentile.sampleCount)}
        detail={fixedIncomeDebtPeriod(
          formatDay(latest.totalPrincipal.percentile.historyStart ?? MISSING_VALUE),
          formatDay(latest.totalPrincipal.percentile.historyEnd ?? MISSING_VALUE),
          language,
        )}
      />
      {quarter ? (
        <>
          <KeyValueRow
            labelWidth={20}
            label={fixedIncomeText("Latest 10-Q", language)}
            value={formatDay(quarter.asOf)}
            detail={fixedIncomeDebtFiled(formatDay(quarter.filed), language)}
          />
          <KeyValueRow labelWidth={20} label={fixedIncomeText("10-Q accession", language)} value={quarter.accession} />
          <QuarterFactRow label="Current debt" fact={quarter.current} />
          <QuarterFactRow label="Non-current debt" fact={quarter.noncurrent} />
        </>
      ) : null}
    </DetailScroll>
  );
}
function HistoryDetail({
  point,
  history,
  width,
  height,
}: {
  point: DebtHistoryPoint;
  history: readonly DebtHistoryPoint[];
  width: number;
  height: number;
}) {
  const language = useAppLanguage();
  const cost = debtCostProxy(history, point);
  return (
    <DetailScroll width={width} height={height}>
      <KeyValueRow
        labelWidth={20}
        label={fixedIncomeText("Currency", language)}
        value={point.currency}
        detail={
          point.complete
            ? fixedIncomeText("Complete principal schedule", language)
            : fixedIncomeText("Partial principal schedule", language)
        }
      />
      <KeyValueRow labelWidth={20} label={fixedIncomeText("Filed", language)} value={formatDay(point.filed)} />
      <KeyValueRow labelWidth={20} label={fixedIncomeText("Accession", language)} value={point.accession} />
      <KeyValueRow
        labelWidth={20}
        label={fixedIncomeText("Principal total", language)}
        value={debtAmount(point.totalPrincipal)}
      />
      <KeyValueRow
        labelWidth={20}
        label={fixedIncomeText("Next 12 months", language)}
        value={debtAmount(point.next12Months)}
        detail={fixedIncomeDebtPercentShare(debtPercent(point.next12MonthsShare), language)}
      />
      <KeyValueRow
        labelWidth={20}
        label={fixedIncomeText("Next 3 years", language)}
        value={debtAmount(point.next3Years)}
        detail={fixedIncomeDebtPercentShare(debtPercent(point.next3YearsShare), language)}
      />
      <KeyValueRow
        labelWidth={20}
        label={fixedIncomeText("Annual interest", language)}
        value={debtAmount(point.interestExpense)}
        detail={point.interestExpenseTag ?? undefined}
      />
      <KeyValueRow
        labelWidth={20}
        label={fixedIncomeText("Debt cost proxy", language)}
        value={debtPercent(cost.value)}
        detail={fixedIncomeDebtCostText(cost.basis ?? cost.reason, language)}
      />
    </DetailScroll>
  );
}

export function DebtMaturitiesPane({ width, height, focused }: PaneProps | TickerResearchTabProps) {
  const { ticker } = usePaneTickerIdentity();
  const language = useAppLanguage();
  const symbol = listingIdentity(ticker?.metadata.ticker)?.symbol ?? null;
  const listing = useIssuerListing(ticker);
  const openFilingLink = useOpenFilingLink();
  const session = useResearchCloudSession();
  const loader = useCallback(
    (force: boolean) => loadDebtMaturities(symbol!, listing, force),
    [symbol, listing, session.requestKey],
  );
  const resource = usePaneResource(symbol ? loader : null, {
    focused,
    initialData: () => (symbol ? cachedDebtMaturities(symbol, listing) : null),
    clearOnError: isAccessDenied,
  });
  const [initialTab] = usePaneSettingValue("tab", "maturities");
  const [savedTab, setTab] = usePluginPaneState<string>("debt:tab", initialTab);
  const [bucketSort, setBucketSort] = usePluginPaneState<
    DebtSort<BucketColumnId>
  >("debt:bucketSort", { column: "label", direction: "asc" });
  const [historySort, setHistorySort] = usePluginPaneState<
    DebtSort<HistoryColumnId>
  >("debt:historySort", { column: "asOf", direction: "desc" });
  const [selectedBucket, setSelectedBucket] = usePluginPaneState<string | null>(
    "debt:selectedBucket",
    null,
  );
  const [openBucket, setOpenBucket] = usePluginPaneState<string | null>(
    "debt:openBucket",
    null,
  );
  const [selectedHistory, setSelectedHistory] = usePluginPaneState<
    string | null
  >("debt:selectedHistory", null);
  const [openHistory, setOpenHistory] = usePluginPaneState<string | null>(
    "debt:openHistory",
    null,
  );
  const data = resource.data?.payload,
    latest = data?.latest;
  // A 10-K reporting no debt after every schedule: zero principal as of it, the schedules before it under History.
  const free = data ? debtFreeFiling(data) : null;
  // A schedule in its filing's own bands: its bands as reported, no history.
  const bands = debtBands(latest);
  const rawTabs = bands ? BAND_TABS : free ? DEBT_FREE_TABS : TABS;
  const tabs = useMemo(() => rawTabs.map((entry) => ({ ...entry, label: fixedIncomeText(entry.label, language) })), [language, rawTabs]);
  const tab = tabs.some((entry) => entry.value === savedTab)
    ? savedTab
    : "maturities";
  const quarter = data ? newerQuarter(data) : null;
  const bucketKey = (bucket: MaturityRow) =>
    `${symbol}:${latest?.accession}:${latest?.asOf}:${bucket.id}`;
  const historyKey = useCallback(
    (point: DebtHistoryPoint) => `${symbol}:${point.accession}:${point.asOf}`,
    [symbol],
  );
  const buckets = useMemo(
    () => (latest ? sortedBuckets(latest, bucketSort) : []),
    [latest, bucketSort],
  );
  const history = useMemo(
    () => (data ? sortedDebtHistory(data, historySort) : []),
    [data, historySort],
  );
  const openBucketRow = buckets.find((row) => bucketKey(row) === openBucket);
  const openHistoryRow = history.find((row) => historyKey(row) === openHistory);
  // The first row stands selected until the user moves, so the chart's cursor shows.
  const selectedHistoryRow =
    openHistoryRow ??
    history.find((row) => historyKey(row) === selectedHistory) ??
    history[0];
  const selectedHistoryId = selectedHistoryRow ? historyKey(selectedHistoryRow) : null;
  const bars = useMemo(() => (data ? historyBars(data) : []), [data]);
  const historySeries = useMemo(
    () => [
      staticSeries(historyChartPoints(bars), {
        id: "debt-history",
        label: language === "zh-CN"
          ? fixedIncomeTemplate("Principal total ({currency})", { currency: latest?.currency ?? "" }, language)
          : `Principal total (${latest?.currency ?? ""})`,
        color: colors.borderFocused,
        style: "columns",
      }),
    ],
    [bars, language, latest?.currency],
  );
  const barAxis = useMemo(() => historyAxis(bars), [bars]);
  // The table shows where the wall stands now; the chart shows how its near
  // end moved across filings, the history behind the figures' percentiles.
  // One slot per filing, labelled by its fiscal year as the history chart is;
  // lines run edge to edge, so the idle legend reads the newest filing.
  const nearTermSeries = useMemo(() => bars.length < 2 ? [] : [
    staticSeries(historyChartPoints(bars, (row) => row.next12MonthsShare, LINE_SLOTS), {
      id: "due-12m", label: fixedIncomeText("Due next 12 months", language), color: colors.warning,
    }),
    staticSeries(historyChartPoints(bars, (row) => row.next3YearsShare, LINE_SLOTS), {
      id: "due-3y", label: fixedIncomeText("Due next 3 years", language), color: colors.borderFocused,
    }),
  ], [bars, language]);
  const nearTermAxis = useMemo(() => historyAxis(bars, LINE_SLOTS), [bars]);
  const historyLink = useChartTableSelection({
    rows: history,
    getId: historyKey,
    getDate: historyDate,
    selectedId: selectedHistoryId,
    onSelect: setSelectedHistory,
    focused: focused && !openHistoryRow,
    enabled: tab === "history",
  });
  const wallScale = latest ? datedBucketScale(latest) : 0;
  // A bucket past the dated scale keeps room at the end for its value.
  const wallReserve = buckets.some((row) => bucketBar(row, wallScale)?.capped) ? WALL_CAP_RESERVE : 0;
  const amountColumn = bands && latest ? debtBasis(latest).column : undefined;
  const bucketColumnList = useMemo(() => localizeFixedIncomeColumns(bucketColumns(width, amountColumn), language), [language, width, amountColumn]);
  const historyColumns = useMemo(() => localizeFixedIncomeColumns(HISTORY_COLUMNS, language), [language]);
  // An open bucket or filing covers its tab; the tab keys wait until it closes.
  const detailOpen =
    tab === "maturities" ? !!openBucketRow : tab === "history" && !!openHistoryRow;
  const tabsFocused = focused && !detailOpen;
  const signInWall = !data && isCloudSessionRequired(resource.error);
  // As a research tab, h/l move between research tabs.
  const inResearchTab = useInResearchTab();
  const { strip: tabStrip, rows: tabRows } = usePaneTabs(
    symbol && !signInWall
      ? {
        tabs, activeValue: tab, onSelect: setTab, focused: tabsFocused, dense: true,
        keyboardNavigation: !inResearchTab, queryBarWidth: inResearchTab ? width : undefined,
      }
      : null,
  );
  // `height` is the pane body: the footer is chrome outside it on both targets.
  const bodyHeight = Math.max(3, height - tabRows);
  // The as-of date is said once; a figure from another date carries its own.
  // Most important first: a short pane keeps the leading figures.
  const statItems = useMemo<StatItem[]>(() => {
    if (!latest && free) return [
      { id: "principal", label: fixedIncomeText("Principal total", language), value: debtMoney(0, free.currency), detail: fixedIncomeText("No debt reported", language) },
      { id: "as-of", label: fixedIncomeText("As of", language), value: formatDay(free.asOf) },
      { id: "filed", label: free.form, value: fixedIncomeDebtFiled(formatDay(free.filed), language), wide: true },
    ];
    if (!latest) return [];
    if (bands) {
      // The bands' own total and standard; a share of it only where the bands end exactly at that horizon.
      const shares = ([["next12", "Due next 12 months", 12], ["next3", "Due next 3 years", 36]] as const).flatMap(([id, label, months]) => {
        const share = bandsDueWithin(bands, months);
        return share === null ? [] : [{ id, label: fixedIncomeText(label, language), value: debtPercent(share) }];
      });
      return [
        { id: "total", label: fixedIncomeText(debtBasis(latest).total, language), value: debtMoney(bandTotal(bands), latest.currency),
          detail: fixedIncomeDebtStandard(debtStandard(latest.taxonomy), language) },
        ...shares,
        { id: "as-of", label: fixedIncomeText("As of", language), value: formatDay(latest.asOf) },
      ];
    }
    const metric = (id: string, label: string, value: DebtMetric): StatItem => ({
      id, label: fixedIncomeText(label, language), value: debtMetricValue(value),
      detail: `${fixedIncomePercentile(value.percentile.value, "10Y", language)}${value.asOf === latest.asOf ? "" : ` · ${formatDay(value.asOf)}`}`,
    });
    return [
      metric("principal", "Principal total", latest.totalPrincipal),
      metric("next12", "Due next 12 months", latest.next12MonthsShare),
      metric("next3", "Due next 3 years", latest.next3YearsShare),
      { id: "as-of", label: fixedIncomeText("As of", language), value: formatDay(latest.asOf) },
      // A 10-Q filed since: its own row, named by its period, so it never reads as the schedule's.
      ...(quarter ? [{
        id: "latest-10q", label: `10-Q ${formatDay(quarter.asOf)}`,
        value: language === "zh-CN" ? quarterDebtText(quarter).replace(/^Current /, "流动债务 ").replace(/ · Non-current /, " · 非流动债务 ") : quarterDebtText(quarter),
        detail: fixedIncomeDebtFiled(formatDay(quarter.filed), language), detailVariants: [""], wide: true,
      }] : []),
    ];
  }, [free, language, latest, bands, quarter]);
  const historyStrip = useMemo(() => {
    const values = bars.flatMap((row) => row.totalPrincipal === null ? [] : [row.totalPrincipal]);
    const last = values.at(-1);
    return last == null || values.length < 2 ? null : {
      label: fixedIncomeText("Principal total", language), values, value: debtAmount(last), color: colors.borderFocused,
    };
  }, [bars, language]);
  const utcDay = useUtcDay();
  // Its source and which filing dates it, as `fn DDIS` ends.
  const filingFooter = useMemo(() => data ? [
    ...reportFooterInfo(debtMaturitiesHeadless, { sections: [], freshness: debtReportFreshness(data) }),
  ] : [], [data, language, utcDay]);
  usePaneNoticeFooter({
    registrationId: "debt-maturities:notices",
    focused,
    notices: [
      ...(data ? debtNotices(data).map((notice) => fixedIncomeNotice(notice, language)) : []),
      ...(resource.data?.refreshError ? [fixedIncomeError(resource.data.refreshError, language)] : []),
    ],
  });
  usePaneStatusLinkFooter({
    registrationId: "debt-maturities",
    focused,
    loading: resource.loading,
    error: resource.error ? fixedIncomeError(resource.error, language) : null,
    url:
      tab === "history" && selectedHistoryRow && data?.cik
        ? debtFilingUrl(data.cik, selectedHistoryRow.accession)
        : (latest?.filingUrl ?? free?.filingUrl ?? data?.source.url ?? null),
    showOpenHint: true,
    info: filingFooter,
    stale: !!data && resource.data?.stale,
    onOpen: (url) => openFilingLink(url, { symbol: ticker?.metadata.ticker }),
  });
  const renderBucket = (
    row: MaturityRow,
    column: BucketColumn,
    _index: number,
    state: { selected: boolean },
  ): DataTableCell => column.id === "wall" ? {
    text: "",
    content: (
      <WallBar
        bar={bucketBar(row, wallScale)}
        width={column.width}
        reserve={wallReserve}
        selected={state.selected}
      />
    ),
  } : ({
    text:
      column.id === "label"
        ? row.label
        : column.id === "value"
          ? debtAmount(row.value)
          : debtPercent(row.share),
    color: state.selected
      ? colors.selectedText
      : row.value === null
        ? colors.textMuted
        : column.id === "value"
          ? colors.textBright
          : colors.text,
  });
  const renderHistory = (
    row: DebtHistoryPoint,
    column: HistoryColumn,
    _index: number,
    state: { selected: boolean },
  ): DataTableCell => ({
    text:
      column.id === "asOf" || column.id === "filed"
        ? formatDay(row[column.id])
        : column.id === "next12MonthsShare" || column.id === "next3YearsShare"
          ? debtPercent(row[column.id])
          : debtAmount(row[column.id]),
    ...(column.id === "asOf" || column.id === "filed" ? { value: row[column.id] } : {}),
    color: state.selected
      ? colors.selectedText
      : row[column.id] === null
        ? colors.textMuted
        : colors.text,
  });
  if (!symbol)
    return (
      <EmptyState
        title={fixedIncomeText("No ticker selected.", language)}
        message={fixedIncomeText("Select a ticker to view debt maturities.", language)}
      />
    );
  if (signInWall)
    return (
      <SignInWall
        placement="debt-maturities-signin"
        action="view debt maturities"
        needsVerification={session.needsVerification}
      />
    );
  // The filings' history: a schedule's, or the schedules a debt-free 10-K superseded.
  const historyTable = (
    <DataTableStackView<DebtHistoryPoint, HistoryColumn>
      emptyStateTitle={fixedIncomeText("No comparable filing history.", language)}
      focused={focused}
      rootWidth={width}
      rootHeight={bodyHeight}
      rootBefore={
        <ChartTableHeader
          width={width}
          height={bodyHeight}
          tableRows={history.length}
          tableChromeRows={tableChrome(historyColumns, width)}
          chart={bars.length ? {
            // A custom chart only so each filing's year sits under its own bar.
            render: (size) => (
              <CompositeChart
                series={historySeries}
                panels={PANELS}
                width={size.width}
                height={size.height}
                focused={false}
                navigable={false}
                showLegend
                showTimeAxis
                xAxis={barAxis}
                formatValue={(value) => debtAmount(value)}
                formatAxisValue={formatCompactAxis}
                remoteKind="debt-filing-history"
                {...historyLink}
              />
            ),
            minRows: HISTORY_CHART_MIN_ROWS,
            strip: historyStrip,
          } : null}
        />
      }
      columns={historyColumns}
      items={history}
      getItemKey={historyKey}
      renderCell={renderHistory}
      freezeFirstColumn
      resetScrollKey={symbol}
      selection={{
        kind: "id",
        selectedId: selectedHistoryId,
        getId: historyKey,
        onChange: setSelectedHistory,
      }}
      onActivate={(row) => setOpenHistory(historyKey(row))}
      detailOpen={!!openHistoryRow}
      onBack={() => setOpenHistory(null)}
      detailTitle={openHistoryRow ? formatDay(openHistoryRow.asOf) : undefined}
      detailContent={
        openHistoryRow ? (
          <HistoryDetail
            point={openHistoryRow}
            history={data?.history ?? []}
            width={width}
            height={bodyHeight - 2}
          />
        ) : null
      }
      sortColumnId={historySort.column}
      sortDirection={historySort.direction}
      onHeaderClick={(column) =>
        setHistorySort((current) => ({
          column: column as HistoryColumnId,
          direction:
            current.column === column &&
            current.direction === "desc"
              ? "asc"
              : "desc",
        }))
      }
    />
  );
  return (
    <Box width={width} height={height} flexDirection="column">
      {tabStrip}
      <PaneStatusBody
        loading={resource.loading && !data}
        error={!data && resource.error ? fixedIncomeError(resource.error, language) : null}
        subject={fixedIncomeText("debt maturities", language)}
        empty={!!data && !latest && !free}
        emptyTitle={fixedIncomeText("No supported principal maturity schedule.", language)}
        emptyMessage={data?.warnings[0] ? fixedIncomeNotice(data.warnings[0], language) : undefined}
      >
        {latest ? (
          <>
            {tab === "filing" ? (
              bands ? (
                <BandFilingDetail latest={latest} bands={bands} width={width} height={bodyHeight} />
              ) : (
                <FilingDetail latest={latest} history={data?.history ?? []} quarter={quarter} width={width} height={bodyHeight} />
              )
            ) : tab === "maturities" ? (
              <DataTableStackView<MaturityRow, BucketColumn>
                emptyStateTitle={fixedIncomeText("No maturity buckets available.", language)}
                focused={focused}
                rootWidth={width}
                rootHeight={bodyHeight}
                rootBefore={
                  // The wall is drawn in the table; the chart is its near end over time.
                  <ChartTableHeader
                    width={width}
                    height={bodyHeight}
                    tableRows={buckets.length}
                    tableChromeRows={tableChrome(bucketColumnList, width)}
                    figures={statItems}
                    chart={nearTermSeries.length ? {
                      series: nearTermSeries,
                      formatValue: debtPercent,
                      formatAxisValue: formatPercentAxis,
                      xAxis: nearTermAxis,
                      remoteKind: "debt-near-term-share",
                    } : null}
                  />
                }
                columns={bucketColumnList}
                items={buckets}
                getItemKey={bucketKey}
                renderCell={renderBucket}
                freezeFirstColumn
                resetScrollKey={symbol}
                selection={{
                  kind: "id",
                  selectedId:
                    selectedBucket ??
                    (buckets[0] ? bucketKey(buckets[0]) : null),
                  getId: bucketKey,
                  onChange: setSelectedBucket,
                }}
                onActivate={(row) => setOpenBucket(bucketKey(row))}
                detailOpen={!!openBucketRow}
                onBack={() => setOpenBucket(null)}
                detailTitle={openBucketRow?.label}
                detailContent={
                  openBucketRow?.band ? (
                    <BandDetail
                      band={openBucketRow.band}
                      latest={latest}
                      width={width}
                      height={bodyHeight - 2}
                    />
                  ) : openBucketRow ? (
                    <FactDetail
                      fact={openBucketRow.bucket?.fact ?? null}
                      width={width}
                      height={bodyHeight - 2}
                    />
                  ) : null
                }
                sortColumnId={bucketSort.column}
                sortDirection={bucketSort.direction}
                onHeaderClick={(column) =>
                  setBucketSort((current) => ({
                    column: column as BucketColumnId,
                    direction:
                      current.column === column &&
                      current.direction === "desc"
                        ? "asc"
                        : "desc",
                  }))
                }
              />
            ) : (
              historyTable
            )}
          </>
        ) : free ? (
          tab === "history" ? historyTable : (
            <ChartTableHeader width={width} height={bodyHeight} tableRows={0} tableChromeRows={0} figures={statItems} chart={null} />
          )
        ) : null}
      </PaneStatusBody>
    </Box>
  );
}
