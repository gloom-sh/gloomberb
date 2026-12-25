import { useCallback, useMemo } from "react";
import {
  DELAYED_SEGMENT,
  ChartTableHeader,
  CompositeChart,
  formatBpAxis,
  MarketBoardStack,
  PaneStatusBody,
  usePaneFooter,
  usePaneNoticeFooter,
  type MarketBoardRow,
  type PaneFooterSegment,
  type StatItem,
} from "../../../../components";
import { staticSeries } from "../../../../components/chart/static/series";
import { loadingErrorFooterInfo } from "../../../../components/data-table/table-pane";
import { StatChartDetail } from "../../../../components/market-board";
import { colors } from "../../../../theme/colors";
import type { PaneProps } from "../../../../types/plugin";
import { MISSING_VALUE } from "../../../../utils/format";
import { usePaneSettingValue } from "../../../../state/app/context";
import { usePluginPaneState } from "../../../runtime";
import type { PluginModule } from "../../plugin-module";
import { fixedIncomeShortcut } from "../fixed-income/shortcut";
import { usePaneResource } from "../../shared/pane-resource";
import { useAppLanguage } from "../../../../i18n/react";
import {
  fixedIncomeDate,
  fixedIncomeError,
  fixedIncomeHistoryEmpty,
  fixedIncomeNotice,
  fixedIncomePercentile,
  fixedIncomeRange,
  fixedIncomeTemplate,
  fixedIncomeText,
} from "../fixed-income/display";
import { CREDIT_SPREAD_SERIES } from "./series";
import { getCachedCreditConditions, loadCreditConditions } from "./client";
import { creditConditionsHeadless } from "./headless";
import { creditRegion, creditSeriesIn, type CreditConditionRow } from "./model";


const EMPTY_ROWS: CreditConditionRow[] = [];
const PANELS = [{ id: "main" }];

function formatBp(value: number | null, signed = false): string {
  if (value == null) return MISSING_VALUE;
  const sign = signed && value > 0 ? "+" : "";
  return `${sign}${value.toFixed(1)}bp`;
}

interface CreditBoardRow extends MarketBoardRow { spread: CreditConditionRow }

function boardRow(row: CreditConditionRow): CreditBoardRow {
  return {
    id: row.seriesId, label: row.label, value: row.oasBp, valueText: formatBp(row.oasBp),
    change: row.dailyChangeBp, changeText: formatBp(row.dailyChangeBp, true),
    percentile: row.percentile1Y, asOf: row.date, status: row.stale ? "stale" : "available",
    history: row.history.map((point) => ({ date: new Date(point.date), close: point.valueBp })),
    spread: row,
  };
}

function spreadHistorySeries(row: CreditConditionRow) {
  return [staticSeries(row.history.map((point) => ({
    date: new Date(point.date), observedAt: new Date(point.date), value: point.valueBp,
  })), { id: row.seriesId, label: `${row.label} OAS`, color: colors.positive, calendarSpaced: true })];
}

function spreadChart(row: CreditConditionRow, language: ReturnType<typeof useAppLanguage>) {
  return {
    series: spreadHistorySeries(row), formatValue: (value: number) => formatBp(value),
    formatAxisValue: formatBpAxis, remoteKind: "credit-spread-history",
    // An index without a history keeps the band, so the board does not jump under the cursor.
    empty: fixedIncomeHistoryEmpty(row.label, language),
  };
}

function SpreadChart({ row, width, height, focused }: { row: CreditConditionRow; width: number; height: number; focused: boolean }) {
  const series = useMemo(() => spreadHistorySeries(row), [row]);
  return <CompositeChart series={series} panels={PANELS} width={width} height={height} focused={focused} showLegend={false}
    navigable={false} showTimeAxis formatAxisValue={formatBpAxis} remoteKind="credit-spread-history" />;
}

function SpreadDetail({ row, width, height, focused }: { row: CreditConditionRow; width: number; height: number; focused: boolean }) {
  const language = useAppLanguage();
  // The chart shows the year the rank and range come from.
  const items: StatItem[] = [
    { id: "oas", label: fixedIncomeText("OAS", language), value: formatBp(row.oasBp),
      detail: `${fixedIncomePercentile(row.percentile1Y, "1Y", language)} · ${fixedIncomeDate(row.date, language)}` },
    { id: "change", label: fixedIncomeText("1D", language), value: formatBp(row.dailyChangeBp, true) },
    { id: "range", label: fixedIncomeText("1Y range", language), value: fixedIncomeRange(formatBp(row.rangeLowBp), formatBp(row.rangeHighBp), language) },
    { id: "series", label: fixedIncomeText("FRED", language), value: row.seriesId, detail: row.frequency },
  ];
  return (
    <StatChartDetail items={items} width={width} height={height} empty={row.history.length < 2}
      emptySubject={fixedIncomeText("spread history", language)} emptyTitle={fixedIncomeText("No spread history available.", language)}
      renderChart={(chartHeight) => <SpreadChart row={row} width={width} height={chartHeight} focused={focused} />} />
  );
}

export function CreditConditionsPane({ paneId, focused, width, height }: PaneProps) {
  const language = useAppLanguage();
  const [regionSetting] = usePaneSettingValue<unknown>("region", "all");
  const series = useMemo(() => creditSeriesIn(creditRegion(regionSetting)), [regionSetting]);
  const load = useCallback((force: boolean) => loadCreditConditions(force, undefined, series), [series]);
  const resource = usePaneResource(load, {
    focused,
    initialData: () => getCachedCreditConditions(series),
    refreshKey: { skipWhileLoading: true },
  });
  const { loading } = resource;
  const stale = resource.data?.stale ?? false;
  const error = resource.error ?? resource.data?.errors[0] ?? null;
  const displayError = error ? fixedIncomeError(error, language) : null;
  const rows = resource.data?.rows ?? EMPTY_ROWS;
  const boardRows = useMemo(() => rows.map(boardRow), [rows]);
  const mixedDates = new Set(rows.map((row) => row.date)).size > 1;
  const [selectedId, setSelectedId] = usePluginPaneState<string | null>("selected", null);
  const [openId, setOpenId] = usePluginPaneState<string | null>("open", null);
  const partial = rows.length > 0 && rows.length < series.length;
  // Each row carries its own date in the AS OF column; a spread between
  // indexes from different sessions is a limitation behind the warning.
  const historyLimits = useMemo(() => [...new Set(rows.flatMap((row) => row.historyLimit ? [row.historyLimit] : []))], [rows]);
  usePaneNoticeFooter({
    registrationId: "credit-conditions:notices",
    focused,
    notices: [
      ...mixedDates ? [fixedIncomeNotice("The indexes carry different observation dates, so the spreads are not one session.", language)] : [],
      ...historyLimits.map((notice) => fixedIncomeNotice(notice, language)),
    ],
  });
  const footerInfo = useMemo<PaneFooterSegment[]>(() => [
    ...(rows.length > 0 ? [DELAYED_SEGMENT] : []),
    ...(partial ? [{ id: "partial", parts: [{ text: fixedIncomeTemplate("PARTIAL {shown}/{total}", { shown: rows.length, total: series.length }, language), tone: "warning" as const, bold: true }] }] : []),
    ...(stale ? [{ id: "stale", parts: [{ text: fixedIncomeText("STALE", language), tone: "warning" as const }] }] : []),
    ...loadingErrorFooterInfo(loading, displayError),
  ], [displayError, language, loading, partial, rows.length, series.length, stale]);
  usePaneFooter(paneId, () => ({ info: footerInfo }), [footerInfo, paneId]);

  if (rows.length === 0) {
    return (
      <PaneStatusBody loading={loading} error={displayError} empty={!loading && !error}
        loadingLabel={fixedIncomeText("Loading credit spreads...", language)}
        subject={fixedIncomeText("Credit spreads", language)} align="center" width={width} height={height} />
    );
  }

  // Like the funding boards, the selected index's year sits above the board;
  // the legend names the index, so the chart reads without the highlighted row.
  const selected = boardRows.find((row) => row.id === selectedId) ?? boardRows[0];
  return (
    <MarketBoardStack rows={boardRows} width={width} height={height} focused={focused}
      rootBefore={({ columns }) => <ChartTableHeader width={width} height={height} tableRows={boardRows.length}
        tableColumns={columns} chart={selected ? spreadChart(selected.spread, language) : null} />}
      selectedId={selectedId} onSelectedIdChange={setSelectedId} openId={openId} onOpenIdChange={setOpenId}
      labelHeader={fixedIncomeText("INDEX", language)} labelWidth={10}
      valueLabel={fixedIncomeText("OAS", language)} valueWidth={10}
      changeLabel={fixedIncomeText("1D", language)} asOfLabel={fixedIncomeText("AS OF", language)}
      percentileLabel={fixedIncomeText("PCTL 1Y", language)}
      statusWords={{ stale: ` ${fixedIncomeText("stale", language)}`, partial: ` ${fixedIncomeText("so far", language)}` }}
      renderDetail={(row) => <SpreadDetail row={row.spread} width={width} height={Math.max(5, height - 2)} focused={focused} />} />
  );
}

export const creditConditionsModule: PluginModule = {
  series: CREDIT_SPREAD_SERIES,
  paneTemplates: [{
    ...fixedIncomeShortcut({
      id: "credit-conditions-pane",
      paneId: "credit-conditions",
      label: "Credit Spreads",
      description: "ICE BofA option-adjusted spreads from FRED: US investment grade and high yield by rating, euro high yield, and emerging markets and Asia corporates.",
      keywords: ["credit", "spread", "oas", "corporate", "high yield", "investment grade", "macro", "euro", "europe", "bb", "ccc", "rating"],
      shortcut: { prefix: "CRD" },
      headless: creditConditionsHeadless,
    }, "credit", "spreads"),
  }],
};
