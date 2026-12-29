import { useCallback, useMemo, useRef, type RefObject } from "react";
import {
  ChartTableHeader,
  CompositeChart,
  delayedFooterSegment,
  formatBpAxis,
  MarketBoardStack,
  PaneStatusBody,
  statGridRows,
  usePaneFooter,
  usePaneNoticeFooter,
  type MarketBoardRow,
  type PaneFooterSegment,
  type StatItem,
} from "../../../../components";
import { consumeChartMouseEvent, type ChartMouseEvent } from "../../../../components/chart/core/pointer";
import { staticSeries } from "../../../../components/chart/static/series";
import { loadingErrorFooterInfo } from "../../../../components/data-table/table-pane";
import { StatChartDetail } from "../../../../components/market-board";
import { colors } from "../../../../theme/colors";
import type { PaneProps } from "../../../../types/plugin";
import { MISSING_VALUE, displayWidth, formatPercentileRank } from "../../../../utils/format";
import { usePaneSettingValue } from "../../../../state/app/context";
import { usePluginPaneState } from "../../../runtime";
import { Box, ScrollBox, type ScrollBoxRenderable, Text } from "../../../../ui";
import { useAppLanguage } from "../../../../i18n/react";
import type { PluginModule } from "../../plugin-module";
import { fixedIncomeRank, fixedIncomeTemplate, fixedIncomeText, localizeFixedIncomeStats } from "../fixed-income/display";
import { fixedIncomeShortcut } from "../fixed-income/shortcut";
import { usePaneResource } from "../../shared/pane-resource";
import { creditIndexName, creditLoadError } from "./display";
import { CREDIT_SPREAD_SERIES } from "./series";
import { getCachedCreditConditions, loadCreditConditions } from "./client";
import { creditConditionsHeadless } from "./headless";
import { creditRegion, creditSeriesIn, type CreditConditionRow } from "./model";
import { t, tf } from "../../../../i18n";


const EMPTY_ROWS: CreditConditionRow[] = [];
const PANELS = [{ id: "main" }];

function formatBp(value: number | null, signed = false): string {
  if (value == null) return MISSING_VALUE;
  const sign = signed && value > 0 ? "+" : "";
  return `${sign}${value.toFixed(1)}bp`;
}

interface CreditBoardRow extends MarketBoardRow { spread: CreditConditionRow }

function boardRow(row: CreditConditionRow, name?: string): CreditBoardRow {
  return {
    id: row.seriesId, label: row.label, labelDetail: name, value: row.oasBp, valueText: formatBp(row.oasBp),
    change: row.dailyChangeBp, changeText: formatBp(row.dailyChangeBp, true),
    percentile: row.percentile1Y, asOf: row.date, status: row.stale ? "stale" : "available",
    history: row.history.map((point) => ({ date: new Date(point.date), close: point.valueBp })),
    spread: row,
  };
}

function spreadHistorySeries(row: CreditConditionRow, label = row.label) {
  return [staticSeries(row.history.map((point) => ({
    date: new Date(point.date), observedAt: new Date(point.date), value: point.valueBp,
  })), { id: row.seriesId, label: `${label} OAS`, color: colors.positive, calendarSpaced: true })];
}

function spreadChart({ spread: row, labelDetail }: CreditBoardRow, width: number) {
  // Reserve the compact strip's sparkline, marker and spacing before adding the explanation.
  const full = labelDetail ? `${row.label} · ${labelDetail}` : row.label;
  const label = displayWidth(`${full} OAS ${formatBp(row.oasBp)}`) + 13 <= width ? full : row.label;
  return {
    series: spreadHistorySeries(row, label), formatValue: (value: number) => formatBp(value),
    formatAxisValue: formatBpAxis, remoteKind: "credit-spread-history",
    // An index without a history keeps the band, so the board does not jump under the cursor.
    empty: fixedIncomeTemplate("No history for {label}", { label }),
  };
}

function SpreadChart({ row, width, height, focused }: { row: CreditConditionRow; width: number; height: number; focused: boolean }) {
  const series = useMemo(() => spreadHistorySeries(row), [row]);
  return <CompositeChart series={series} panels={PANELS} width={width} height={height} focused={focused} showLegend={false}
    navigable={false} showTimeAxis formatAxisValue={formatBpAxis} remoteKind="credit-spread-history" />;
}

interface PanePropsForSpread {
  row: CreditConditionRow;
  width: number;
  height: number;
  focused: boolean;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
}

function SpreadDetail({ row, width, height, focused, scrollRef }: PanePropsForSpread) {
  const language = useAppLanguage();
  const name = creditIndexName(row.seriesId, language);
  // The chart shows the year the rank and range come from.
  const items: StatItem[] = [
    { id: "oas", label: "OAS", value: formatBp(row.oasBp),
      detail: `${fixedIncomeRank(formatPercentileRank(row.percentile1Y, "1Y"))} · ${row.date}` },
    { id: "change", label: "1D", value: formatBp(row.dailyChangeBp, true) },
    { id: "range", label: "1Y range", value: fixedIncomeTemplate("{low} to {high}", { low: formatBp(row.rangeLowBp), high: formatBp(row.rangeHighBp) }) },
    { id: "series", label: "FRED", value: row.seriesId, detail: fixedIncomeText(row.frequency) },
  ];
  const explanation = fixedIncomeText("OAS: option-adjusted spread · bp: basis points", language);
  const stats = localizeFixedIncomeStats(items);
  // StatChartDetail reserves three rows for the plot. Budget the wrapped
  // observation date before deciding whether the detail can stop scrolling.
  const available = name ? height - 2 : height;
  const minimum = statGridRows(stats, width) + 3;
  const compact = !!name && (available < minimum || width < Math.max(displayWidth(name), displayWidth(explanation)) + 2);
  const contentHeight = compact ? Math.max(minimum, available) : available;
  const content = (
    <StatChartDetail items={stats} width={width} height={contentHeight} empty={row.history.length < 2}
      emptySubject="spread history" emptyTitle="No spread history available."
      renderChart={(chartHeight) => <SpreadChart row={row} width={width} height={chartHeight} focused={focused && !compact} />} />
  );
  if (!name) return content;
  // The plot contains wheel events. Keep vertical motion on the detail even
  // when scrolling brings the plot under a stationary pointer.
  const scrollDetail = (event: ChartMouseEvent) => {
    const box = scrollRef.current;
    const wheel = event.scroll;
    if (!box?.scrollToPixels || box.scrollTopPx == null || !wheel?.deltaY || event.modifiers.ctrl) return;
    if (wheel.direction !== "up" && wheel.direction !== "down") return;
    consumeChartMouseEvent(event);
    box.scrollToPixels(box.scrollTopPx + wheel.deltaY);
  };
  const detail = (
    <Box width={width} flexShrink={0} flexDirection="column" onMouseScroll={compact ? scrollDetail : undefined}>
      <Box paddingX={1} flexShrink={0} flexDirection="column">
        <Text fg={colors.textBright}>{name}</Text>
        <Text fg={colors.textMuted}>{explanation}</Text>
      </Box>
      {content}
    </Box>
  );
  return compact ? (
    <ScrollBox ref={scrollRef} scrollY focusable={false} flexGrow={1} flexBasis={0} minHeight={0}>
      {detail}
    </ScrollBox>
  ) : detail;
}

export function CreditConditionsPane({ paneId, focused, width, height }: PaneProps) {
  const language = useAppLanguage();
  const detailScrollRef = useRef<ScrollBoxRenderable>(null);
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
  const error = creditLoadError(resource.error ?? null, series.length, language) ?? resource.data?.errors[0] ?? null;
  const rows = resource.data?.rows ?? EMPTY_ROWS;
  const boardRows = useMemo(() => rows.map((row) => boardRow(row, creditIndexName(row.seriesId, language))), [rows, language]);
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
      ...mixedDates ? ["The indexes carry different observation dates, so the spreads are not one session."] : [],
      ...historyLimits,
    ],
  });
  const footerInfo = useMemo<PaneFooterSegment[]>(() => [
    ...(rows.length > 0 ? [delayedFooterSegment({ id: "delayed", detail: "Delayed market data" })] : []),
    ...(partial ? [{ id: "partial", notice: tf("Some credit indexes could not be loaded: {shown} of {total} are listed.", { shown: rows.length, total: series.length }), parts: [{ text: fixedIncomeTemplate("PARTIAL {shown}/{total}", { shown: rows.length, total: series.length }), tone: "warning" as const, bold: true }] }] : []),
    ...(stale ? [{ id: "stale", notice: t("Credit spreads are out of date."), parts: [{ text: fixedIncomeText("STALE"), tone: "warning" as const }] }] : []),
    ...loadingErrorFooterInfo(loading, error),
  ], [error, language, loading, partial, rows.length, series.length, stale]);
  usePaneFooter(paneId, () => ({ info: footerInfo }), [footerInfo, paneId]);

  if (rows.length === 0) {
    return (
      <PaneStatusBody loading={loading} error={error} empty={!loading && !error}
        loadingLabel="Loading credit spreads..." subject="Credit spreads" align="center" width={width} height={height} />
    );
  }

  // Like the funding boards, the selected index's year sits above the board;
  // the legend names the index, so the chart reads without the highlighted row.
  const selected = boardRows.find((row) => row.id === selectedId) ?? boardRows[0];
  return (
    <MarketBoardStack rows={boardRows} width={width} height={height} focused={focused}
      rootBefore={({ columns }) => <ChartTableHeader width={width} height={height} tableRows={boardRows.length}
        tableColumns={columns} chart={selected ? spreadChart(selected, width) : null} />}
      selectedId={selectedId} onSelectedIdChange={setSelectedId} openId={openId} onOpenIdChange={setOpenId}
      labelDetailHeader="Credit index" labelDetailWidth={32} labelDetailDisplayOnly
      displayText={fixedIncomeText} labelHeader="INDEX" labelWidth={10} valueLabel="OAS" valueWidth={10}
      detailScrollRef={detailScrollRef}
      renderDetail={(row) => <SpreadDetail scrollRef={detailScrollRef} row={row.spread} width={width} height={Math.max(5, height - 2)} focused={focused} />} />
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
