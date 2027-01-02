import { useMacroTabs } from "../navigation";
import { dayCell, formatDay, formatDayTime } from "../../../../components/ui/day-cell";
import { formatShortDate } from "../../../../utils/datetime-format";
import { MISSING_VALUE } from "../../../../utils/format";
import { useCallback, useMemo, useState } from "react";
import { chartTableChromeRows, ChartTableHeader, CurveSurface, curveGhostColors, DataTableView, formatPercentAxis, PaneStatusBody, useChartTableSelection, usePaneNoticeFooter, usePaneStatusFooter, usePaneTabs, type DataTableCell, type DataTableColumn, type StatItem } from "../../../../components";
import { curveStrip, curveSurfaceMinRows } from "../../../../components/chart/curve";
import { isAccessDenied } from "../../../../api-client/errors";
import type { RateContract, RateMeeting } from "../../../../api-client/rates";
import { usePluginPaneState } from "../../../../public/react";
import { blendHex, colors, shownPriceColor } from "../../../../theme/colors";
import type { PaneProps } from "../../../../types/plugin";
import { Box, useUiHost } from "../../../../ui";
import { useTableSort } from "../../../../components/data-table/table-pane";
import { fitColumnsToWidth, keepUnfittedTableColumns } from "../../../../components/ui/table-layout";
import type { SortDirection } from "../../../../utils/sort-values";
import { usePaneResource } from "../../shared/pane-resource";
import { futuresSessionRefreshInterval } from "../../shared/futures-session";
import { useResearchCloudSession } from "../../shared/research-cloud-session";
import { getCachedRatePath, loadRatePath } from "./client";
import { meetingLabel, meetingMoves, meetingProbability, moveOddsText, movesPriced, movesText, percentileText, probabilityTargets, probabilityText, rateChangeText, ratePathCurves, ratePathDateRange, ratePathMixedDatesNotice, rateText, slopeShown } from "./model";
import { observationFooterSegment } from "../../../../components/layout/pane/footer/freshness";

const TABS = [{ value: "path", label: "Path" }, { value: "probabilities", label: "Probabilities" }, { value: "contracts", label: "Contracts" }, { value: "projections", label: "Projections" }];
// What is priced by and at each meeting leads, as on a rate probability monitor; the implied level follows.
const MEETING_COLUMNS: DataTableColumn[] = [
  { id: "date", label: "MEETING", width: 12, align: "left" },
  { id: "moves", label: "MOVES", width: 7, align: "right" },
  { id: "odds", label: "P(MOVE)", width: 10, align: "right" },
  { id: "change", label: "VS NOW", width: 9, align: "right" },
  { id: "rate", label: "EFFR", width: 9, align: "right" },
  { id: "percentile", label: "PCTL 1Y", width: 10, align: "right" },
  { id: "asOf", label: "AS OF UTC", clockLabel: "AS OF", width: 20, align: "left" },
];
const PROJECTION_COLUMNS: DataTableColumn[] = [
  { id: "year", label: "YEAR END", width: 14, align: "left" },
  { id: "rate", label: "SEP MEDIAN", width: 14, align: "right" },
  { id: "asOf", label: "AS OF", width: 12, align: "left" },
];
const CONTRACT_COLUMNS: DataTableColumn[] = [
  { id: "symbol", label: "CONTRACT", width: 16, align: "left" },
  { id: "price", label: "PRICE", width: 10, align: "right" },
  { id: "rate", label: "IMPLIED", width: 10, align: "right" },
  { id: "percentile", label: "PCTL 1Y", width: 10, align: "right" },
  { id: "asOf", label: "AS OF UTC", clockLabel: "AS OF", width: 20, align: "left" },
];

const CAPTION = "Implied EFFR % by FOMC meeting";
/** "28 Oct", the meeting's day without its year, day first as every date is written. */
function formatMeetingDay(date: string): string {
  return formatShortDate(date, { year: false, utc: true, fallback: date });
}
const meetingKey = (row: RateMeeting) => row.date;
// Left and Right step along the meetings, the way the path reads.
const meetingDate = (row: RateMeeting) => new Date(row.date);

const DAY_MS = 86_400_000;

function timestamp(value: string | null): string { return value?.replace("T", " ").slice(0, 16) ?? MISSING_VALUE; }
/** A stamp as the table writes it, day first: `25 Nov 2026 16:16`. */
function stampText(value: string | null): string { return !value ? MISSING_VALUE : value.includes("T") ? formatDayTime(value) : formatDay(value); }
function percentile(value: number | null): string { return value == null ? MISSING_VALUE : value.toFixed(0); }
/** Hikes up, cuts down, by the sign the text shows, so a move that rounds to zero stays neutral. */
function signColor(value: number | null, digits: number): string {
  return value == null || !Number.isFinite(value) ? colors.textDim : shownPriceColor(value, digits);
}
function bpText(value: number | null): string { return value == null ? MISSING_VALUE : rateChangeText(value / 100); }
/** When a meeting is, counted in UTC dates like the schedule: `15 Jan · in 3 days`, or the whole day once it has passed. */
function meetingWhen(date: string, today = new Date().toISOString().slice(0, 10)): string {
  const days = Math.round((Date.parse(date) - Date.parse(today)) / DAY_MS);
  if (days < 0) return formatDay(date);
  return `${formatMeetingDay(date)} · ${days === 0 ? "today" : days === 1 ? "tomorrow" : `in ${days} days`}`;
}
function meetingCell(row: RateMeeting, column: DataTableColumn, moves: ReadonlyMap<string, number | null>): DataTableCell {
  if (column.id === "date") return dayCell(row.date);
  if (column.id === "moves") { const priced = movesPriced(row); return { text: movesText(priced), color: signColor(priced, 2) }; }
  if (column.id === "odds") return { text: moveOddsText(moves.get(row.date) ?? null) };
  if (column.id === "rate") return { text: rateText(row.impliedRate) };
  if (column.id === "change") return { text: bpText(row.changeBps), color: signColor(row.changeBps, 1) };
  if (column.id === "percentile") return { text: percentile(row.percentile) };
  return { text: stampText(row.asOf), ...(row.asOf ? { value: row.asOf } : {}), color: colors.textDim };
}
function contractCell(row: RateContract, column: DataTableColumn): DataTableCell {
  if (column.id === "symbol") return { text: row.symbol };
  if (column.id === "price") return { text: row.price?.toFixed(3) ?? MISSING_VALUE };
  if (column.id === "rate") return { text: rateText(row.impliedRate) };
  if (column.id === "percentile") return { text: percentile(row.percentile) };
  return { text: stampText(row.asOf), ...(row.asOf ? { value: row.asOf } : {}), color: row.stale ? colors.warning : colors.textDim };
}

export function RatePathPane({ width, height, focused }: PaneProps) {
  const terminal = useUiHost().kind === "opentui";
  const session = useResearchCloudSession();
  const loader = useCallback((force: boolean) => loadRatePath(force), [session.requestKey]);
  const resource = usePaneResource(loader, {
    focused,
    initialData: getCachedRatePath,
    clearOnError: isAccessDenied,
    autoRefresh: { intervalMs: futuresSessionRefreshInterval() },
  });
  const [tab, setTab] = usePluginPaneState("tab", "path");
  const [selected, setSelected] = usePluginPaneState<string | null>("meeting", null);
  const { sort, sortProps } = useTableSort<{ columnId: string; direction: SortDirection }>({ columnId: "date", direction: "asc" });
  const [contract, setContract] = useState<string | null>(null);
  const tabs = useMacroTabs(TABS);
  const { strip: tabStrip, rows: tabRows } = usePaneTabs({ tabs, activeValue: tab, onSelect: setTab, focused, dense: true });
  const data = resource.data;
  const curves = useMemo(() => data ? ratePathCurves(data, {
    // Ghosts match CTM's look-back colours, so the policy band takes the accent instead of yellow.
    path: colors.positive, ghosts: curveGhostColors(colors), band: colors.borderFocused, projection: colors.negative,
  }) : [], [data]);
  const moves = useMemo(() => meetingMoves(data?.meetings ?? []), [data]);
  const meetings = useMemo(() => [...(data?.meetings ?? [])].sort((a, b) => {
    const value = (row: RateMeeting): string | number | null => {
      switch (sort.columnId) {
        case "date": return row.date;
        case "moves": case "change": return row.changeBps;
        case "odds": return moves.get(row.date) ?? null;
        case "rate": return row.impliedRate;
        case "percentile": return row.percentile;
        case "asOf": return row.asOf;
        default: return null;
      }
    };
    const left = value(a), right = value(b);
    if (left == null) return right == null ? 0 : 1;
    if (right == null) return -1;
    const result = typeof left === "number" && typeof right === "number" ? left - right : String(left).localeCompare(String(right));
    return sort.direction === "asc" ? result : -result;
  }), [data, moves, sort]);
  const targets = useMemo(() => probabilityTargets(data?.meetings ?? []), [data]);
  const contracts = useMemo(() => data ? [...data.fedFunds, ...data.sofr] : [], [data]);
  const selectedId = meetings.some((meeting) => meeting.date === selected) ? selected! : meetings[0]?.date ?? null;
  const selectedMeeting = data?.meetings.find((meeting) => meeting.date === selectedId);
  useChartTableSelection({ rows: meetings, getId: meetingKey, getDate: meetingDate, selectedId, onSelect: setSelected,
    focused, enabled: tab === "path" });
  // Use the newest futures/meeting observation so the header aligns with the
  // footer; any figure from an earlier date (including the next meeting's
  // estimate or EFFR's lag) prints its own date explicitly.
  const dateRange = useMemo(() => data ? ratePathDateRange(data) : { newest: null, oldest: null, mixed: false }, [data]);
  const mixedNotice = useMemo(() => data ? ratePathMixedDatesNotice(data) : null, [data]);
  const viewAsOf = dateRange.newest ?? data?.asOf ?? null;
  const footerDay = viewAsOf?.slice(0, 10) ?? null;
  const ownDate = (value: string | null | undefined) => value && value.slice(0, 10) !== footerDay ? stampText(value) : null;
  // The next meeting's odds lead: what the market prices first.
  const byDate = data?.meetings.toSorted((a, b) => a.date.localeCompare(b.date)) ?? [];
  const next = byDate[0], last = byDate.at(-1);
  const nextMove = next ? moves.get(next.date) ?? null : null;
  const nextEstimateDate = next?.asOf && (next.asOf.slice(0, 10) !== footerDay || dateRange.mixed) ? `as of ${stampText(next.asOf)}` : null;
  const statItems: StatItem[] = data ? [
    ...(next ? [{ id: "next", label: "Next FOMC", value: moveOddsText(nextMove), color: nextMove == null ? undefined : signColor(nextMove, 2),
      detail: [meetingWhen(next.date), nextEstimateDate].filter(Boolean).join(" · ") }] : []),
    { id: "effr", label: "EFFR", value: rateText(data.current.effr.value),
      detail: [percentileText(data.current.effr.percentile), ownDate(data.current.effr.asOf)].filter(Boolean).join(" · ") },
    { id: "target", label: "Target range", value: `${rateText(data.current.targetLower.value)} to ${rateText(data.current.targetUpper.value)}`,
      detail: [percentileText(data.current.targetUpper.percentile), ownDate(data.current.targetUpper.asOf)].filter(Boolean).join(" · ") },
    // How far the path climbs or falls from the next meeting to the last one shown; nothing while there is no figure.
    ...(tab === "path" && next && last && next !== last && slopeShown(data.slope) ? [{ id: "slope", label: `${meetingLabel(next.date)} to ${meetingLabel(last.date)}`,
      value: bpText(data.slope.valueBps),
      detail: [data.slope.percentile == null ? null : percentileText(data.slope.percentile),
        ownDate(data.slope.asOf)].filter(Boolean).join(" · ") }] : []),
  ] : [];
  const bodyHeight = Math.max(1, height - tabRows);
  // A rank or quote time every meeting shares says nothing per row; the
  // columns stay only while the meetings differ.
  const varies = (text: (row: RateMeeting) => string) => new Set(meetings.map(text)).size > 1;
  const meetingColumns = MEETING_COLUMNS.filter((column) => column.id === "percentile" ? varies((row) => percentile(row.percentile))
    : column.id === "asOf" ? varies((row) => timestamp(row.asOf)) : true);
  const strip = tab === "path" ? curveStrip(curves, rateText, { caption: "Implied EFFR", selectedPointId: selectedId }) : null;
  const pathChart = strip ? {
    render: (size: { width: number; height: number }) => <CurveSurface series={curves} width={size.width} height={size.height} display="chart"
      caption={CAPTION} xScale="linear" formatValue={rateText} formatChange={rateChangeText}
      formatAxisValue={formatPercentAxis} selectedPointId={selectedId} selectionPicked={selectedId === selected}
      onSelectedPointChange={setSelected} />,
    minRows: curveSurfaceMinRows({ series: curves, width, caption: CAPTION }),
    strip,
  } : null;
  // Every tab keeps the figures in the table's header zone; only Path draws the chart.
  const header = (columns: DataTableColumn[], rows: number, chart: typeof pathChart = null) => {
    const tableChromeRows = chartTableChromeRows(columns, width);
    return <ChartTableHeader width={width} height={bodyHeight} figures={statItems} tableChromeRows={tableChromeRows}
      tableRows={rows}
      chart={chart} />;
  };
  usePaneNoticeFooter({ registrationId: "rate-path:notices", focused, notices: [
    ...(mixedNotice ? [mixedNotice] : []), ...(data?.gaps ?? []), ...(selectedMeeting?.reason ? [selectedMeeting.reason] : []),
  ] });
  usePaneStatusFooter({ registrationId: "rate-path", loading: resource.loading, error: resource.error,
    info: [observationFooterSegment(viewAsOf)].filter((segment) => segment !== null),
    stale: data?.stale,
  });
  const selection = { kind: "id" as const, selectedId, getId: meetingKey, onChange: setSelected };
  const halfWidth = data?.current.targetLower.value != null && data.current.targetUpper.value != null
    ? (data.current.targetUpper.value - data.current.targetLower.value) / 2 : null;
  const probabilityColumns: DataTableColumn[] = [MEETING_COLUMNS[0]!, ...targets.map((target) => {
    const midpoint = `${target.toFixed(3)}%`;
    const bounds = halfWidth == null ? null : [(target - halfWidth).toFixed(2), (target + halfWidth).toFixed(2)];
    const range = bounds ? `${bounds.join("–")}%` : null;
    const displayLabel = bounds?.join("-") ?? midpoint;
    return { id: String(target), label: range ?? midpoint, displayLabel,
      title: range ? `Target range ${range}` : `Target midpoint ${midpoint}`, width: Math.max(6, displayLabel.length), align: "right" as const };
  })];
  // Keep the most meaningful targets in view on a narrow pane. The shared table can reveal the rest.
  const probabilityDropOrder = targets.map((target) => ({ target, peak: Math.max(0, ...meetings.map((meeting) => meetingProbability(meeting, target) ?? 0)) }))
    .sort((a, b) => a.peak - b.peak).map(({ target }) => String(target));
  let shownProbabilityColumns = probabilityColumns;
  if (terminal) {
    // The terminal scrolls its remaining columns. Fit the opening view using the labels it draws.
    const headers = probabilityColumns.map((column) => ({ ...column, label: column.displayLabel ?? column.label }));
    const fitted = fitColumnsToWidth(headers, width - 1, { dropOrder: probabilityDropOrder, identifier: ["date"] });
    const visible = new Set(fitted.map((column) => column.id));
    shownProbabilityColumns = keepUnfittedTableColumns(probabilityColumns.filter((column) => visible.has(column.id)), probabilityColumns);
  }
  return <Box width={width} height={height} flexDirection="column">
    {tabStrip}
    <PaneStatusBody loading={resource.loading && !data} error={!data ? resource.error : null} empty={!resource.loading && !resource.error && !data} subject="rate path">
      {data ? tab === "path" ? <DataTableView columns={meetingColumns} items={meetings} selection={selection} focused={focused}
          {...sortProps} getItemKey={meetingKey}
          renderCell={(row, column) => meetingCell(row, column, moves)}
          rootWidth={width} rootHeight={bodyHeight} emptyStateTitle="No scheduled FOMC meetings"
          // A column left out because every meeting shares it still belongs in the export.
          getExportMetadata={() => meetings[0] ? [
            ...(meetingColumns.some((column) => column.id === "percentile") ? [] : [["percentile 1Y", percentile(meetings[0].percentile)]]),
            ...(meetingColumns.some((column) => column.id === "asOf") ? [] : [["as of UTC", timestamp(meetings[0].asOf)]]),
          ] : []}
          rootBefore={header(meetingColumns, meetings.length, pathChart)} />
        : tab === "probabilities" ? <DataTableView
          columns={shownProbabilityColumns}
          // Target ranges in rate order.
          columnReorder={false}
          columnDropOrder={probabilityDropOrder}
          items={data.meetings} selection={selection} focused={focused} sortColumnId={null} sortDirection="asc"
          getItemKey={meetingKey} rootWidth={width} rootHeight={bodyHeight} emptyStateTitle="Meeting probabilities unavailable"
          rootBefore={header(shownProbabilityColumns, data.meetings.length)}
          renderCell={(row, column) => {
            if (column.id === "date") return dayCell(row.date);
            const probability = meetingProbability(row, Number(column.id));
            return { text: probability == null ? MISSING_VALUE : probabilityText(probability, 1),
              value: probability == null ? null : probability * 100, valueUnit: "%",
              backgroundColor: probability == null ? undefined : blendHex(colors.bg, colors.positive, probability * 0.7),
              color: probability === 0 ? colors.textDim : probability != null && probability > 0.65 ? colors.bg : colors.text };
          }} /> : tab === "contracts" ? <DataTableView columns={CONTRACT_COLUMNS} items={contracts}
            // A read-only cursor, so j/k and the page keys reach every contract.
            selection={{ kind: "id", selectedId: contract, getId: (row) => row.symbol, onChange: setContract }} focused={focused} sortColumnId={null} sortDirection="asc" getItemKey={(row) => row.symbol} renderCell={contractCell}
            rootWidth={width} rootHeight={bodyHeight} emptyStateTitle="Futures strip unavailable" rootBefore={header(CONTRACT_COLUMNS, contracts.length)} />
          : <DataTableView columns={PROJECTION_COLUMNS} items={data.dotPlot.points} selection={{ kind: "none" }} focused={focused} sortColumnId={null} sortDirection="asc" getItemKey={(row) => String(row.year)}
            rootWidth={width} rootHeight={bodyHeight} emptyStateTitle="Fed projections unavailable" rootBefore={header(PROJECTION_COLUMNS, data.dotPlot.points.length)}
            renderCell={(row, column) => ({ text: column.id === "year" ? String(row.year) : column.id === "rate" ? rateText(row.rate) : data.dotPlot.asOf })} /> : null}
    </PaneStatusBody>
  </Box>;
}
