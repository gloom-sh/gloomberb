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
import { MISSING_VALUE, formatPercentileRank } from "../../../../utils/format";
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
import { sentenceReader } from "../../../../i18n/sentences";
import {
  fixedIncomeCell,
  fixedIncomeLabel,
  fixedIncomeRank,
  fixedIncomeSentence,
  fixedIncomeTemplate,
  fixedIncomeText,
  localizeFixedIncomeColumns,
  localizeFixedIncomeStats,
  useFixedIncomeOptions,
} from "../fixed-income/display";
import { KeyValueRow } from "../fixed-income/key-value-row";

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

const filedText = (date: string) => fixedIncomeTemplate("filed {date}", { date: formatDay(date) });
const rangeText = (start: string, end: string) => fixedIncomeTemplate("{start} to {end}", { start: formatDay(start), end: formatDay(end) });
/** A notice, its bracketed reasons read as the sentences they are. */
const noticeText = (notice: string) => fixedIncomeSentence(notice.startsWith("Cost proxy %")
  ? notice.replace(/\(([^()]+)\)/g, (_match, reason: string) => `(${fixedIncomeSentence(reason)})`) : notice);

/** The service names each maturity: a year of the schedule, or a band the filing itself reports. */
const readMaturity = sentenceReader([
  "Year {year}", "Within {to} year", "Within {to} years", "Within {to} months",
  "{from} to {to} years", "{from} to {to} months", "After {from} year", "After {from} years", "After {from} months",
]);
const maturityText = (label: string) => fixedIncomeSentence(label, readMaturity);

function MetricRow({ label, metric }: { label: string; metric: DebtMetric }) {
  return (
    <KeyValueRow
      labelWidth={20}
      label={label}
      value={debtMetricValue(metric)}
      detail={fixedIncomeRank(debtMetricCaption(metric))}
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
  if (!fact)
    return (
      <EmptyState
        title="Principal not reported."
        message="No unambiguous matching fact in this filing."
      />
    );
  return (
    <DetailScroll width={width} height={height}>
      <KeyValueRow
        labelWidth={20}
        label="Principal"
        value={`${fact.value.toLocaleString("en-US")} ${fact.unit}`}
        detail={fact.end}
      />
      <KeyValueRow
        labelWidth={20}
        label="Filed"
        value={formatDay(fact.filed)}
        detail={fact.form}
      />
      <KeyValueRow labelWidth={20} label="Accession" value={fact.accession} />
      <KeyValueRow labelWidth={20} label="SEC concept" value={fact.tag} />
    </DetailScroll>
  );
}
/** A 10-Q amount with the concept it was filed under. */
function QuarterFactRow({ label, fact }: { label: string; fact: DebtFact | null }) {
  return (
    <KeyValueRow
      labelWidth={20}
      label={label}
      value={fact ? `${fact.value.toLocaleString("en-US")} ${fact.unit}` : fixedIncomeText("Not reported")}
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
  return (
    <DetailScroll width={width} height={height}>
      <KeyValueRow
        labelWidth={20}
        label={debtBasis(latest).amount}
        value={`${band.value.toLocaleString("en-US")} ${latest.currency}`}
        detail={formatDay(latest.asOf)}
      />
      <KeyValueRow
        labelWidth={20}
        label="Filed"
        value={formatDay(latest.filed)}
        detail={latest.form}
      />
      <KeyValueRow labelWidth={20} label="Accession" value={latest.accession} />
      {band.members.length ? (
        <KeyValueRow labelWidth={20} label="Read from" value={band.members.join(" + ")} />
      ) : null}
      {latest.source ? (
        <KeyValueRow labelWidth={20} label="Table" value={latest.source.concept} />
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
  const basis = debtBasis(latest);
  const expense = latest.interestExpenseFact,
    source = latest.source,
    check = source?.reconciledTo;
  return (
    <DetailScroll width={width} height={height}>
      <KeyValueRow
        labelWidth={20}
        label="As of"
        value={formatDay(latest.asOf)}
        detail={latest.currency}
      />
      <KeyValueRow
        labelWidth={20}
        label="Filed"
        value={formatDay(latest.filed)}
        detail={latest.form}
      />
      <KeyValueRow labelWidth={20} label="Accession" value={latest.accession} />
      <KeyValueRow labelWidth={20} label="Standard" value={fixedIncomeText(debtStandard(latest.taxonomy) ?? "Not stated")} />
      <KeyValueRow labelWidth={20} label="Basis" value={fixedIncomeText(basis.words)} detail={basis.detail && fixedIncomeText(basis.detail)} />
      <KeyValueRow
        labelWidth={20}
        label={basis.total}
        value={debtMoney(bandTotal(bands), latest.currency)}
      />
      {source ? (
        <>
          <KeyValueRow
            labelWidth={20}
            label="Reported in"
            value={bandScaleText(latest.currency, source.scale, source.scaleStated)
              .replace(/billions|millions|thousands|, scale not stated/g, (words) => fixedIncomeText(words))}
          />
          <KeyValueRow labelWidth={20} label="Table" value={source.concept} />
        </>
      ) : null}
      {check ? (
        <KeyValueRow
          labelWidth={20}
          label="Checked against"
          value={check.concept}
          detail={`${check.ratio.toFixed(2)}x`}
        />
      ) : null}
      {latest.includesLeases ? (
        <KeyValueRow labelWidth={20} label="Lease liabilities" value={fixedIncomeText("Included")} />
      ) : null}
      <KeyValueRow
        labelWidth={20}
        label="Annual interest"
        value={expense ? debtMoney(expense.value, expense.unit) : fixedIncomeText("Not reported")}
        detail={expense?.tag}
      />
      {expense?.start ? (
        <KeyValueRow
          labelWidth={20}
          label="Expense period"
          value={rangeText(expense.start, expense.end)}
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
  const expense = latest.interestExpenseFact,
    evidence = latest.borrowingCostEvidence;
  // No debt-only proxy in the filing: interest over the year's average scheduled principal, or why there is none.
  const point = history.at(-1);
  const cost = latest.borrowingCostPercent.value === null && point ? debtCostProxy(history, point) : null;
  return (
    <DetailScroll width={width} height={height}>
      <KeyValueRow
        labelWidth={20}
        label="As of"
        value={formatDay(latest.asOf)}
        detail={latest.currency}
      />
      <KeyValueRow
        labelWidth={20}
        label="Filed"
        value={formatDay(latest.filed)}
        detail={latest.form}
      />
      <KeyValueRow labelWidth={20} label="Accession" value={latest.accession} />
      <MetricRow label="Principal total" metric={latest.totalPrincipal} />
      <MetricRow label="Annual interest" metric={latest.interestExpense} />
      <KeyValueRow
        labelWidth={20}
        label="Interest concept"
        value={expense?.tag ?? fixedIncomeText("Not reported")}
      />
      {expense?.start ? (
        <KeyValueRow
          labelWidth={20}
          label="Expense period"
          value={rangeText(expense.start, expense.end)}
        />
      ) : null}
      {cost ? (
        <KeyValueRow
          labelWidth={20}
          label="Debt cost proxy"
          value={debtPercent(cost.value)}
          detail={fixedIncomeSentence(cost.basis ?? cost.reason ?? "") || undefined}
        />
      ) : (
        <MetricRow label="Debt cost proxy" metric={latest.borrowingCostPercent} />
      )}
      <KeyValueRow
        labelWidth={20}
        label="Debt concepts"
        value={
          evidence?.closing.map((fact) => fact.tag).join(" + ") ??
          fixedIncomeText("Not established")
        }
      />
      {evidence ? (
        <KeyValueRow
          labelWidth={20}
          label="Cost period"
          value={rangeText(evidence.periodStart, evidence.periodEnd)}
        />
      ) : null}
      <KeyValueRow
        labelWidth={20}
        label="Rank window"
        value={rangeText(latest.totalPrincipal.percentile.windowStart, latest.asOf)}
      />
      <KeyValueRow
        labelWidth={20}
        label="Comparable filings"
        value={String(latest.totalPrincipal.percentile.sampleCount)}
        detail={rangeText(latest.totalPrincipal.percentile.historyStart ?? MISSING_VALUE, latest.totalPrincipal.percentile.historyEnd ?? MISSING_VALUE)}
      />
      {quarter ? (
        <>
          <KeyValueRow
            labelWidth={20}
            label="Latest 10-Q"
            value={formatDay(quarter.asOf)}
            detail={filedText(quarter.filed)}
          />
          <KeyValueRow labelWidth={20} label="10-Q accession" value={quarter.accession} />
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
  const cost = debtCostProxy(history, point);
  return (
    <DetailScroll width={width} height={height}>
      <KeyValueRow
        labelWidth={20}
        label="Currency"
        value={point.currency}
        detail={
          fixedIncomeText(point.complete
            ? "Complete principal schedule"
            : "Partial principal schedule")
        }
      />
      <KeyValueRow labelWidth={20} label="Filed" value={formatDay(point.filed)} />
      <KeyValueRow labelWidth={20} label="Accession" value={point.accession} />
      <KeyValueRow
        labelWidth={20}
        label="Principal total"
        value={debtAmount(point.totalPrincipal)}
      />
      <KeyValueRow
        labelWidth={20}
        label="Next 12 months"
        value={debtAmount(point.next12Months)}
        detail={fixedIncomeTemplate("{percent} of total", { percent: debtPercent(point.next12MonthsShare) })}
      />
      <KeyValueRow
        labelWidth={20}
        label="Next 3 years"
        value={debtAmount(point.next3Years)}
        detail={fixedIncomeTemplate("{percent} of total", { percent: debtPercent(point.next3YearsShare) })}
      />
      <KeyValueRow
        labelWidth={20}
        label="Annual interest"
        value={debtAmount(point.interestExpense)}
        detail={point.interestExpenseTag ?? undefined}
      />
      <KeyValueRow
        labelWidth={20}
        label="Debt cost proxy"
        value={debtPercent(cost.value)}
        detail={fixedIncomeSentence(cost.basis ?? cost.reason ?? "") || undefined}
      />
    </DetailScroll>
  );
}

export function DebtMaturitiesPane({ width, height, focused }: PaneProps | TickerResearchTabProps) {
  const language = useAppLanguage();
  const { ticker } = usePaneTickerIdentity();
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
  const tabs = useFixedIncomeOptions(bands ? BAND_TABS : free ? DEBT_FREE_TABS : TABS);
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
        label: fixedIncomeLabel(`Principal total (${latest?.currency ?? ""})`),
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
      id: "due-12m", label: fixedIncomeText("Due next 12 months"), color: colors.warning,
    }),
    staticSeries(historyChartPoints(bars, (row) => row.next3YearsShare, LINE_SLOTS), {
      id: "due-3y", label: fixedIncomeText("Due next 3 years"), color: colors.borderFocused,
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
        tabs: [...tabs], activeValue: tab, onSelect: setTab, focused: tabsFocused, dense: true,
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
      { id: "principal", label: "Principal total", value: debtMoney(0, free.currency), detail: fixedIncomeText("No debt reported") },
      { id: "as-of", label: "As of", value: formatDay(free.asOf) },
      { id: "filed", label: free.form, value: filedText(free.filed), wide: true },
    ];
    if (!latest) return [];
    if (bands) {
      // The bands' own total and standard; a share of it only where the bands end exactly at that horizon.
      const shares = ([["next12", "Due next 12 months", 12], ["next3", "Due next 3 years", 36]] as const).flatMap(([id, label, months]) => {
        const share = bandsDueWithin(bands, months);
        return share === null ? [] : [{ id, label, value: debtPercent(share) }];
      });
      return [
        { id: "total", label: debtBasis(latest).total, value: debtMoney(bandTotal(bands), latest.currency),
          detail: fixedIncomeText(debtStandard(latest.taxonomy) ?? "") || undefined },
        ...shares,
        { id: "as-of", label: "As of", value: formatDay(latest.asOf) },
      ];
    }
    const metric = (id: string, label: string, value: DebtMetric): StatItem => ({
      id, label, value: debtMetricValue(value),
      detail: `${fixedIncomeRank(formatPercentileRank(value.percentile.value, "10Y"))}${value.asOf === latest.asOf ? "" : ` · ${formatDay(value.asOf)}`}`,
    });
    return [
      metric("principal", "Principal total", latest.totalPrincipal),
      metric("next12", "Due next 12 months", latest.next12MonthsShare),
      metric("next3", "Due next 3 years", latest.next3YearsShare),
      { id: "as-of", label: "As of", value: formatDay(latest.asOf) },
      // A 10-Q filed since: its own row, named by its period, so it never reads as the schedule's.
      ...(quarter ? [{
        id: "latest-10q", label: `10-Q ${formatDay(quarter.asOf)}`, value: fixedIncomeSentence(quarterDebtText(quarter)),
        detail: filedText(quarter.filed), detailVariants: [""], wide: true,
      }] : []),
    ];
  }, [language, latest, bands, quarter, free]);
  const historyStrip = useMemo(() => {
    const values = bars.flatMap((row) => row.totalPrincipal === null ? [] : [row.totalPrincipal]);
    const last = values.at(-1);
    return last == null || values.length < 2 ? null : {
      label: fixedIncomeText("Principal total"), values, value: debtAmount(last), color: colors.borderFocused,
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
      ...(data ? debtNotices(data) : []),
      ...(resource.data?.refreshError ? [resource.data.refreshError] : []),
    ],
    states: [resource.data?.refreshError],
    displayNotice: noticeText,
  });
  usePaneStatusLinkFooter({
    registrationId: "debt-maturities",
    focused,
    loading: resource.loading,
    error: resource.error,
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
    ...(column.id === "label"
      ? fixedIncomeCell(row.label, maturityText(row.label))
      : { text: column.id === "value" ? debtAmount(row.value) : debtPercent(row.share) }),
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
        title="No ticker selected."
        message="Select a ticker to view debt maturities."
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
      emptyStateTitle="No comparable filing history."
      focused={focused}
      rootWidth={width}
      rootHeight={bodyHeight}
      rootBefore={
        <ChartTableHeader
          width={width}
          height={bodyHeight}
          tableRows={history.length}
          tableChromeRows={tableChrome(HISTORY_COLUMNS, width)}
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
        error={!data ? resource.error : null}
        subject="debt maturities"
        empty={!!data && !latest && !free}
        emptyTitle="No supported principal maturity schedule."
        emptyMessage={data?.warnings[0]}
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
                emptyStateTitle="No maturity buckets available."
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
                    figures={localizeFixedIncomeStats(statItems)}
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
                detailTitle={openBucketRow && maturityText(openBucketRow.label)}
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
            <ChartTableHeader width={width} height={bodyHeight} tableRows={0} tableChromeRows={0} figures={localizeFixedIncomeStats(statItems)} chart={null} />
          )
        ) : null}
      </PaneStatusBody>
    </Box>
  );
}
