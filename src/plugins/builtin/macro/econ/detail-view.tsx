import { useEffect, useMemo, useState } from "react";
import { apiClient } from "../../../../api-client";
import {
  ChartTableHeader,
  DataTableView,
  ExternalLinkText,
  formatPercentAxis,
  PaneStatusBody,
  scalarPoint,
  StatGrid,
  staticSeries,
  TickerBadgeList,
  useChartTableSelection,
  useExternalLinkFooter,
  usePaneFooter,
  usePaneNoticeFooter,
  type DataTableColumn,
  type StatItem,
} from "../../../../components";
import { spanDigits } from "../../../../components/chart-table";
import { ClippedText } from "../../../../components/ui/display";
import { savedCopyFooterInfo } from "../../../../components/layout/pane/footer";
import { footerDate } from "../../../../components/layout/pane/footer/freshness";
import { usePaneFooterSubject } from "../../../../components/layout/pane/footer/registration";
import { isPermanentClientError } from "../../../../api-client/errors";
import { getTableWidth, hasMeaningfulTableHorizontalOverflow } from "../../../../components/ui/table-layout";
import type { CompositeAxisDomain } from "../../../../components/chart/composite/types";
import {
  getCachedFredSeries,
  loadCachedFredSeries,
  type FredSeriesData,
  type FredSeriesRequest,
} from "../../../../sources/gloomberb-cloud/fred-series";
import { colors } from "../../../../theme/colors";
import { Box, Text } from "../../../../ui";
import { MISSING_VALUE, displayWidth } from "../../../../utils/format";
import { useOpenTickerChoice } from "../../shared/ticker-choice";
import { cpiCalendarYearGapReason } from "../../shared/cpi-year-gap";
import { resolveFredMapping, projectFredHistory, fredHistoryUnits } from "./fred-series-map";
import { tf } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import { calendarText, releaseGap, releaseName } from "./display";
import { actualColor, CALENDAR_TIME_ZONE_LABEL, econEventName, figureGap, timeLabel } from "./calendar-model";
import { figureWithCurrency, priorWithPeriod } from "./figures";
import { hasNoStatedTime, isAllDayEvent, type EconEvent } from "./types";
import { errorMessage } from "../../../../utils/errors";

interface EconDetailViewProps {
  event: EconEvent;
  /** The calendar the event is listed in: another row of its release with its figure says the source has none for it. */
  calendar?: readonly EconEvent[];
  width: number;
  height: number;
  focused: boolean;
}

interface HistoryRow {
  date: string;
  value: number;
  /** Move from the period before, in the value's units; null on the first period. */
  change: number | null;
}

/**
 * The value column is named like the chart's series, so the legend and the table read the same, but it
 * is never wider than the pane leaves: a long event name truncates in the header rather than pushing the right-aligned values off the edge ("162" read "16").
 */
function historyColumns(label: string, displayLabel: string, width: number): DataTableColumn[] {
  const overflows = (columns: DataTableColumn[]) => hasMeaningfulTableHorizontalOverflow(getTableWidth(columns), width - 1);
  const date: DataTableColumn = { id: "date", label: "Period", displayLabel: calendarText("Period"), width: 12, align: "left" };
  const value: DataTableColumn = { id: "value", label, displayLabel, width: Math.max(10, Math.min(26, displayWidth(displayLabel) + 2)), align: "right" };
  while (value.width > 10 && overflows([date, value])) value.width -= 1;
  const columns: DataTableColumn[] = [date, value, { id: "change", label: "Chg", displayLabel: calendarText("Chg"), width: 10, align: "right" }];
  return overflows(columns) ? columns.slice(0, 2) : columns;
}

function isPercent(units: string): boolean {
  return units.toLowerCase().includes("percent");
}

function formatHistoryValue(value: number, units: string): string {
  return isPercent(units) ? `${value.toFixed(2)}%` : value.toLocaleString("en-US", { maximumFractionDigits: 1 });
}

/** A move in a percentage is in points, so it never reads as a relative change. */
function formatHistoryChange(change: number | null, units: string): string {
  if (change == null) return MISSING_VALUE;
  const text = isPercent(units)
    ? `${Math.abs(change).toFixed(2)}pp`
    : Math.abs(change).toLocaleString("en-US", { maximumFractionDigits: 1 });
  // A move that rounds to zero carries no sign.
  if (!/[1-9]/.test(text)) return text;
  return `${change > 0 ? "+" : "-"}${text}`;
}

function changeColor(change: number | null, units: string): string {
  if (!/[1-9]/.test(formatHistoryChange(change, units))) return colors.textDim;
  return change! > 0 ? colors.marketUp : colors.marketDown;
}

const COMPACT_UNITS = [[1e9, "B"], [1e6, "M"], [1e3, "K"]] as const;

/** Levels on the axis, compact, with the decimals the plotted range needs. */
function formatLevelAxis(value: number, domain: CompositeAxisDomain): string {
  const magnitude = Math.max(Math.abs(domain.min), Math.abs(domain.max));
  const [divisor, suffix] = COMPACT_UNITS.find(([unit]) => magnitude >= unit) ?? [1, ""];
  const digits = spanDigits({ min: domain.min / divisor, max: domain.max / divisor });
  return `${(value / divisor).toFixed(digits)}${suffix}`;
}

/** Units that already count in a scale: "Level in Thousands", "Thousands of Units", "Millions of Dollars". */
function countsInScale(units: string): boolean {
  return /\b(?:thousand|million|billion|trillion)s?\b/i.test(units);
}

/**
 * Levels in units that already count in a scale, in full as the legend and the table read them: 7,739
 * job openings in thousands, never 7.7K, which reads as thousands of openings.
 */
function formatScaledLevelAxis(value: number, domain: CompositeAxisDomain): string {
  const digits = spanDigits(domain);
  return value.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/**
 * The publisher's calendar the row was read from, on the detail's last row,
 * named and linked like a statistic's series under its chart (ECST), never as
 * a bare address.
 */
function SourceLine({ source, kind, width }: { source: NonNullable<EconEvent["source"]>; kind: EconEvent["kind"]; width: number }) {
  const detail = ` · ${calendarText(kind === "central-bank-decision" ? "meeting calendar" : "release calendar")}`;
  const room = Math.max(4, width - 2 - displayWidth(detail));
  return (
    <Box flexDirection="row" paddingX={1} height={1} flexShrink={0}>
      {source.url
        ? <ExternalLinkText url={source.url} label={source.name} width={room} color={colors.text} />
        : <ClippedText fg={colors.text} text={source.name} width={room} />}
      <Text fg={colors.textDim}>{detail}</Text>
    </Box>
  );
}

const historyKey = (row: HistoryRow) => row.date;
const historyDate = (row: HistoryRow) => new Date(`${row.date}T00:00:00Z`);

export function EconDetailView({ event, calendar, width, height, focused }: EconDetailViewProps) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [staleDay, setStaleDay] = useState<string | null>(null);
  // The history's refresh failed and the copy saved at this time (ms) answered instead.
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [data, setData] = useState<FredSeriesData | null>(null);
  // Null follows the latest period.
  const [selectedDate, setSelectedDate] = useState<string | null>(null);

  const language = useAppLanguage();
  const mapping = useMemo(() => resolveFredMapping(event.event, event.country, event.indicatorId), [event.event, event.country, event.indicatorId]);
  const request = useMemo<FredSeriesRequest | null>(() => {
    if (!mapping) return null;
    const fiveYearsAgo = new Date();
    fiveYearsAgo.setFullYear(fiveYearsAgo.getFullYear() - 5);
    const startDate = `${fiveYearsAgo.getFullYear()}-${String(fiveYearsAgo.getMonth() + 1).padStart(2, "0")}-${String(fiveYearsAgo.getDate()).padStart(2, "0")}`;
    return {
      seriesId: mapping.seriesId,
      startDate,
      sortOrder: "asc",
    };
  }, [mapping?.seriesId]);

  useEffect(() => {
    if (!request) {
      setData(null);
      setLoading(false);
      setError(null);
      setStaleDay(null);
      setSavedAt(null);
      return;
    }

    const cached = getCachedFredSeries(request);
    if (cached) {
      setData(cached.data);
      if (!cached.stale) {
        setLoading(false);
        setError(null);
        setStaleDay(null);
        setSavedAt(null);
        return;
      }
    } else {
      setData(null);
    }

    setLoading(true);
    setError(null);
    setStaleDay(null);
    setSavedAt(null);

    loadCachedFredSeries(
      request,
      () => apiClient.getCloudFredSeries(request.seriesId, {
        startDate: request.startDate,
        sortOrder: request.sortOrder,
      }),
    )
      .then((entry) => {
        // A refusal or a reply that fails validation is thrown by the load, never covered by a saved copy.
        const saved = entry.source === "stale-fallback";
        setData(entry.data);
        // A copy a failed refresh left says when it was saved, in the footer as every pane does;
        // a series its source has not updated since is a note.
        setSavedAt(saved ? entry.fetchedAt : null);
        setStaleDay(entry.stale && !saved ? footerDate(entry.fetchedAt)?.day ?? MISSING_VALUE : null);
      })
      .catch((err) => {
        if (isPermanentClientError(err)) setData(null);
        setError(errorMessage(err));
      })
      .finally(() => {
        setLoading(false);
      });
  }, [request]);

  const notices = [staleDay && tf("Source not updated since {day}.", { day: staleDay }), data && error ? error : null].filter((notice): notice is string => !!notice);
  // A stale cache and a failed refresh are limitations of data still on
  // screen, so they sit behind the footer's warning indicator.
  usePaneFooterSubject(mapping?.seriesId);
  usePaneNoticeFooter({
    registrationId: "econ-detail",
    notices,
    states: notices,
    focused,
  });

  // The related badges open on click; the keyboard reaches them through `t`,
  // which asks which one when there are several.
  const openTickerChoice = useOpenTickerChoice();
  const relatedTickers = useMemo(() => mapping?.relatedTickers ?? [], [mapping]);
  usePaneFooter("econ-detail:saved", () => ({ info: savedCopyFooterInfo([savedAt], loading) }), [savedAt, loading]);
  usePaneFooter("econ-detail:related", () => relatedTickers.length > 0 ? {
    hints: [{
      id: "related",
      key: "t",
      label: language === "zh-CN" ? " " + calendarText("Related tickers") : relatedTickers.length === 1 ? "icker" : "ickers",
      title: relatedTickers.length === 1
        ? tf(language === "zh-CN" ? "Open related ticker {symbol}" : "Open {symbol}", { symbol: relatedTickers[0]! })
        : calendarText("Open Related Ticker…"),
      onPress: () => openTickerChoice(relatedTickers),
    }],
  } : null, [language, openTickerChoice, relatedTickers]);
  // `o` opens the publisher's calendar, the link on the last row.
  useExternalLinkFooter({ registrationId: "econ-detail:source", focused, url: event.source?.url ?? null });

  // The stack bar names the event; the detail opens on the release figures,
  // the outcome first so a short detail keeps it.
  const gap = event.actual ? null : figureGap(event, Date.now(), calendar);
  // A US CPI y/y BLS could not publish (no index a year before it) says so, and why.
  const unpublished = calendarText(cpiCalendarYearGapReason(event) ?? "");
  const releaseItems: StatItem[] = [
    // An amount with its currency beside it (-556.5B JPY), where the server says it.
    ...(event.actual ? [{ id: "actual", label: calendarText("Actual"), value: figureWithCurrency(event.actual, event.currency)!, color: actualColor(event.actual, event.forecast) }]
      : unpublished ? [{ id: "actual", label: calendarText("Actual"), value: calendarText("Not published"), detail: unpublished, color: colors.textMuted }]
      // Past its time with no figure in yet: when it was due, or that the source has none.
      : gap ? [{ id: "actual", label: calendarText("Actual"), value: releaseGap(event, gap), color: colors.warning }] : []),
    ...(event.forecast ? [{ id: "forecast", label: calendarText("Forecast"), value: figureWithCurrency(event.forecast, event.currency)! }] : []),
    // A prior for a period other than the one before (a month never published between them) names its period.
    ...(event.prior ? [{ id: "prior", label: calendarText("Prior"), value: priorWithPeriod({ ...event, prior: figureWithCurrency(event.prior, event.currency) })! }] : []),
    // The date the prior rate was observed, labelled as Central Bank Rates labels it.
    ...(event.prior && event.priorAsOf ? [{ id: "priorAsOf", label: calendarText("As of"), value: event.priorAsOf }] : []),
    // A bank that states no time has none here, and says so; a publisher's own clock sits under the time.
    hasNoStatedTime(event)
      ? { id: "time", label: calendarText("Release"), value: calendarText("No time stated"), detail: calendarText(event.timeNote!) }
      : isAllDayEvent(event)
      ? { id: "time", label: calendarText("Release"), value: calendarText("All day") }
      : { id: "time", label: calendarText("Release"), value: `${timeLabel(event.date)} ${CALENDAR_TIME_ZONE_LABEL}`,
        ...(event.localTime && event.timeZone ? { detail: `${event.localTime} ${event.timeZone.split("/").at(-1)!.replaceAll("_", " ")}` } : {}) },
  ];
  const sourceLine = event.source ? <SourceLine source={event.source} kind={event.kind} width={width} /> : null;

  const projected = useMemo(
    () => data && mapping ? projectFredHistory(data.observations, mapping) : [],
    [data, mapping],
  );
  const units = mapping ? fredHistoryUnits(mapping, data?.info?.units ?? "") : "";
  // Newest first, each with its move from the period before.
  const rows = useMemo<HistoryRow[]>(() => projected
    .map((obs, index) => ({ date: obs.date, value: obs.value, change: index > 0 ? obs.value - projected[index - 1]!.value : null }))
    .reverse(), [projected]);
  const label = releaseName(event);
  const series = useMemo(() => [staticSeries(
    projected.map((obs) => scalarPoint(new Date(`${obs.date}T00:00:00Z`), obs.value)),
    { id: "fred-history", label, color: colors.positive, calendarSpaced: true },
  )], [label, projected]);
  const selectedId = rows.some((row) => row.date === selectedDate) ? selectedDate : rows[0]?.date ?? null;
  const link = useChartTableSelection({
    rows, getId: historyKey, getDate: historyDate, selectedId, onSelect: setSelectedDate, focused,
  });
  const columns = useMemo(() => historyColumns(econEventName(event), label, width), [event, label, width, language]);

  // A stale cache stays on screen while its refresh runs or fails.
  if (!mapping || ((loading || error) && !data)) {
    return (
      <Box flexDirection="column" width={width} height={height}>
        <StatGrid items={mapping ? [...releaseItems, { id: "series", label: calendarText("Series"), value: mapping.seriesId }] : releaseItems} width={width} />
        <PaneStatusBody
          loading={!!mapping && loading && !data}
          error={mapping && !loading && !data ? error : null}
          empty={!mapping}
          emptyTitle={calendarText("No historical data available for this indicator")}
          align="center"
        />
        {sourceLine}
      </Box>
    );
  }

  if (!data) return null;

  // The series id names the official publisher's series; units, frequency and
  // adjustment say what the chart and the history below are measured in.
  const statItems: StatItem[] = [
    ...releaseItems,
    { id: "series", label: calendarText("Series"), value: mapping.seriesId, wide: true,
      detail: [units, data.info?.frequency, data.info?.seasonalAdjustment].filter((item): item is string => !!item).map(calendarText).join(" · ") || undefined },
  ];
  const relatedRows = mapping.relatedTickers.length > 0 ? 1 : 0;
  const afterRows = relatedRows + (sourceLine ? 1 : 0);
  // The header and the history share every row above the source and the related tickers.
  const bodyHeight = Math.max(1, height - afterRows);

  return (
    <DataTableView<HistoryRow>
      columns={columns}
      items={rows}
      focused={focused}
      selection={{ kind: "id", selectedId, getId: historyKey, onChange: (id) => setSelectedDate(id) }}
      rootWidth={width}
      rootHeight={height}
      rootBefore={<ChartTableHeader width={width} height={bodyHeight} tableRows={rows.length} tableColumns={columns} figures={statItems}
        chart={projected.length >= 2 ? {
          series,
          formatValue: (value) => formatHistoryValue(value, units),
          formatAxisValue: isPercent(units) ? formatPercentAxis : countsInScale(units) ? formatScaledLevelAxis : formatLevelAxis,
          remoteKind: "econ-fred-history",
          ...link,
        } : null} />}
      rootAfter={afterRows ? (
        <>
          {sourceLine}
          {relatedRows ? (
            <Box paddingX={1} height={1} flexDirection="row" flexShrink={0}>
              <Text fg={colors.textDim}>{calendarText("Related: ")}</Text>
              <TickerBadgeList symbols={mapping.relatedTickers} width={Math.max(8, width - 12)} liveQuote={false} />
            </Box>
          ) : null}
        </>
      ) : undefined}
      getItemKey={historyKey}
      // The table draws the selected row in the selection's text colour; a change keeps its up or down tone.
      renderCell={(row, column) => column.id === "date"
        ? { text: row.date, color: colors.textDim }
        : column.id === "value"
          ? { text: formatHistoryValue(row.value, units), color: row.value < 0 ? colors.marketDown : colors.text }
          : { text: formatHistoryChange(row.change, units), color: changeColor(row.change, units) }}
      selectedTextOverridesCellColor
      sortColumnId={null}
      sortDirection="desc"
      emptyStateTitle={calendarText("No observations.")}
    />
  );
}
