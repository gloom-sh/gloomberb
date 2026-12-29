import { formatPercentTo, MISSING_VALUE } from "../../../../utils/format";
import { useCallback, useMemo } from "react";
import { CompositeChart, DataTableView, EmptyState, PaneStatusBody, QueryBar, StatGrid, statGridRows, usePaneFooter,
  usePaneNoticeFooter, usePaneTabs, usePaneTicker, type DataTableCell, type DataTableColumn, type StatItem } from "../../../../components";
import { resolveChartPalette } from "../../../../components/chart/core/palette";
import { staticSeries } from "../../../../components/chart/static/series";
import { usePaneResource } from "../../shared/pane-resource";
import { useLookbackKey } from "../../shared/lookback-key";
import { instrumentFromTicker } from "../../../../market-data/request-types";
import { usePaneSettingValue, usePluginPaneState } from "../../../../public/react";
import { useCloudDisplayScope } from "../../../../api-client/plan-access";
import { blendHex } from "../../../../theme/color-utils";
import { resolveHeatCellColors } from "../../../../theme/heat-colors";
import { useThemeColors } from "../../../../theme/theme-context";
import type { ResolvedSeries } from "../../../../time-series/types";
import type { PaneProps } from "../../../../types/plugin";
import { Box } from "../../../../ui";
import { formatMonthYear, formatWeekdayDay } from "../../../../utils/datetime-format";
import { cachedSeasonalityHistory, loadSeasonalityHistory } from "./client";
import { averagePathLabel, type DailyReturnStat, MONTH_LABELS, OVERLAY_YEAR, projectSeasonality, projectWeekdays, type SeasonalityModel,
  TURN_OF_MONTH_LABELS, type WeekdayModel } from "./model";

const TABS = [{ value: "returns", label: "Returns" }, { value: "overlay", label: "Overlay" }, { value: "weekdays", label: "Weekdays" }];
export const LOOKBACK_OPTIONS = [{ value: "5", label: "5Y" }, { value: "10", label: "10Y" }, { value: "20", label: "20Y" }];
/** The move that tints a cell at full strength: a month of ±10%, a year of ±30%, an average session of ±0.5%. */
const MONTH_SCALE = 0.1, YEAR_SCALE = 0.3, SESSION_SCALE = 0.005;
/** A return, signed; one that rounds to zero reads 0.0%, never -0.0%. */
const pct = (value: number | null | undefined, digits = 1) => formatPercentTo(value, digits);

interface Row { id: string; label: string; cells: (number | null)[]; total: number | null; kind: "stat" | "hit" | "year"; partial?: boolean }

const COLUMNS: DataTableColumn[] = [
  { id: "label", label: "Year", width: 7, align: "left" },
  ...MONTH_LABELS.map((label, month) => ({ id: `m${month}`, label, width: 7, align: "right" as const })),
  { id: "total", label: "Year %", width: 8, align: "right" },
];

function tableRows(model: SeasonalityModel): Row[] {
  return [
    { id: "mean", label: "Avg", kind: "stat", cells: model.months.map((stat) => stat.mean), total: null },
    { id: "median", label: "Median", kind: "stat", cells: model.months.map((stat) => stat.median), total: null },
    { id: "hit", label: "Up %", kind: "hit", cells: model.months.map((stat) => stat.hitRate), total: null },
    ...model.years.map((year): Row => ({ id: String(year.year), label: `${year.year}${year.partial ? "*" : ""}`, kind: "year",
      cells: year.months, total: year.total, partial: year.partial })),
  ];
}

function hitCell(value: number | null, quiet = false): DataTableCell {
  const heat = resolveHeatCellColors(value == null ? null : (value - 0.5) * 2, { quiet });
  return { text: value == null ? MISSING_VALUE : `${Math.round(value * 100)}%`, value: value == null ? null : value * 100,
    backgroundColor: heat.background, color: heat.foreground };
}

function renderCell(row: Row, column: DataTableColumn, runningMonth: number | null): DataTableCell {
  if (column.id === "label") return { text: row.label };
  const value = column.id === "total" ? row.total : row.cells[Number(column.id.slice(1))] ?? null;
  if (row.kind === "hit") return hitCell(value);
  const scale = column.id === "total" ? YEAR_SCALE : MONTH_SCALE;
  // The month still running is a return to date: shown, marked as the year is (`2026*`), and not tinted as a finished month.
  const running = !!row.partial && column.id === `m${runningMonth}`;
  const quiet = value == null || running;
  const heat = resolveHeatCellColors(value == null ? null : value / scale, { quiet });
  return { text: `${pct(value)}${running && value != null ? "*" : ""}`, value: value == null ? null : value * 100,
    backgroundColor: heat.background, color: heat.foreground };
}

type WeekdayRow = { kind: "section"; id: string; label: string } | { kind: "stat"; id: string; label: string; stat: DailyReturnStat };

const WEEKDAY_COLUMNS: DataTableColumn[] = [
  { id: "label", label: "Day", width: 10, align: "left" },
  { id: "mean", label: "Avg", width: 9, align: "right" },
  { id: "median", label: "Median", width: 9, align: "right" },
  { id: "hitRate", label: "Up %", width: 7, align: "right" },
  { id: "count", label: "Sessions", width: 9, align: "right" },
];

function weekdayRows(model: WeekdayModel): WeekdayRow[] {
  const stat = (label: string, value: DailyReturnStat): WeekdayRow => ({ kind: "stat", id: label, label, stat: value });
  return [
    { kind: "section", id: "weekdays", label: "By weekday" },
    ...model.weekdays.map((value) => stat(value.day, value)),
    { kind: "section", id: "turn", label: "Turn of month" },
    ...model.turnOfMonth.map((value, index) => stat(TURN_OF_MONTH_LABELS[index]!, value)),
  ];
}

/** A row with fewer sessions (an exchange's rare Saturday session) is shown but not tinted. */
const MIN_TINTED_SESSIONS = 20;

function renderWeekdayCell(row: WeekdayRow, column: DataTableColumn): DataTableCell {
  if (row.kind === "section") return { text: "" };
  if (column.id === "label") return { text: row.label };
  if (column.id === "count") return { text: String(row.stat.count), value: row.stat.count };
  const quiet = row.stat.count < MIN_TINTED_SESSIONS;
  if (column.id === "hitRate") return hitCell(row.stat.hitRate, quiet);
  const value = column.id === "mean" ? row.stat.mean : row.stat.median;
  const heat = resolveHeatCellColors(value == null ? null : value / SESSION_SCALE, { quiet });
  return { text: pct(value, 2), value: value == null ? null : value * 100, backgroundColor: heat.background, color: heat.foreground };
}

function overlaySeries(model: SeasonalityModel, colors: ReturnType<typeof useThemeColors>): ResolvedSeries[] {
  const toSeries = (id: string, label: string, color: string, points: { date: Date; value: number }[]): ResolvedSeries => ({
    ...staticSeries(points.map((point) => ({ date: point.date, observedAt: point.date, value: point.value * 100 })),
      { id, label, color, calendarSpaced: true }),
    unit: "%", unitGroup: "return",
  });
  const [latest, ...past] = model.paths;
  return [
    // Older years fade toward the background so the latest and the average stay on top.
    ...past.reverse().map((path, index) => toSeries(`y${path.year}`, String(path.year),
      blendHex(colors.bg, colors.textDim, 0.35 + 0.65 * ((index + 1) / past.length)), path.points)),
    // Named by the years it averages: the running year is drawn but left out of it.
    ...(model.averagePath.length ? [toSeries("average", averagePathLabel(model), colors.borderFocused, model.averagePath)] : []),
    // The newest year stands out in the text colour, not a gain's or a loss's: it can be either.
    ...(latest ? [toSeries(`y${latest.year}`, String(latest.year), colors.textBright, latest.points)] : []),
  ];
}

/** The market's up colour above zero and its down colour below; a figure that rounds to zero is neither. */
const tone = (value: number | null, digits = 1) => value == null || !/[1-9]/.test((value * 100).toFixed(digits)) ? undefined
  : value > 0 ? "marketUp" as const : "marketDown" as const;

function weekdayStats(model: WeekdayModel): StatItem[] {
  const figure = (id: string, label: string, stat: DailyReturnStat): StatItem => ({ id, label, value: pct(stat.mean, 2), tone: tone(stat.mean, 2),
    detail: stat.count ? `${Math.round(stat.hitRate! * 100)}% up` : undefined });
  return [figure("turn", "Turn of month", model.turnWindow), figure("other", "Other days", model.otherDays)];
}

function monthStats(model: SeasonalityModel): StatItem[] {
  if (!model.asOf || !model.years.length) return [];
  const month = model.asOf.getUTCMonth();
  const stat = model.months[month]!;
  const current = model.years[0]!;
  // The close the year to date runs to: a running month's bar holds the latest price or a close days old, and says neither.
  const through = model.closeDay ? `to ${formatWeekdayDay(model.closeDay, { timeZone: "UTC" })} close` : undefined;
  return [
    { id: "month-avg", label: `${MONTH_LABELS[month]} avg`, value: pct(stat.mean), tone: tone(stat.mean) },
    { id: "month-hit", label: `${MONTH_LABELS[month]} up`, value: stat.count ? `${Math.round(stat.hitRate! * 100)}%` : MISSING_VALUE,
      detail: stat.count ? `${Math.round(stat.hitRate! * stat.count)} of ${stat.count} yrs` : undefined },
    ...(current.partial ? [{ id: "ytd", label: `${current.year} YTD`, value: pct(current.total), tone: tone(current.total), detail: through }] : []),
  ];
}

export function SeasonalityPane({ width, height, focused }: PaneProps) {
  const colors = useThemeColors();
  const { symbol, ticker, error: identityError } = usePaneTicker();
  const [view, setView] = usePluginPaneState("activeTabId", "returns");
  const [lookback, setLookback] = usePaneSettingValue("lookbackYears", "10");
  const [selectedRow, setSelectedRow] = usePluginPaneState<string | null>("selectedRow", null);
  const lookbackKey = useLookbackKey({ value: String(lookback), options: LOOKBACK_OPTIONS, onChange: setLookback });
  const instrument = instrumentFromTicker(ticker, symbol);
  const instrumentKey = JSON.stringify(instrument);
  const exchange = instrument?.exchange;
  // Weekdays reads daily closes, the other tabs monthly ones; only the open tab's cadence is fetched.
  const cadence = view === "weekdays" ? "daily" : "monthly";
  const scope = useCloudDisplayScope();
  const loader = useCallback(async (force: boolean, signal: AbortSignal) => {
    const snapshot = await loadSeasonalityHistory({ instrument: instrument!, cadence, forceRefresh: force, signal });
    if (!snapshot.history.length && snapshot.error) throw new Error(snapshot.error);
    return snapshot;
  }, [instrumentKey, cadence, scope]);
  const history = usePaneResource(scope && instrument ? loader : null, {
    focused,
    initialData: () => instrument ? cachedSeasonalityHistory({ instrument, cadence }) : null,
    savedCopy: scope && !instrument?.instrument ? { key: ["seasonality", scope, instrumentKey, cadence] } : null,
  });

  const lookbackYears = Number(lookback) || 10;
  const model = useMemo(() => history.data && cadence === "monthly"
    ? projectSeasonality(history.data.history, { symbol: symbol ?? "", lookbackYears, lastClose: history.data.lastClose }) : null,
  [history.data, cadence, lookbackYears, symbol]);
  // Daily closes are served for five years, so Weekdays counts all of them and has no lookback.
  const weekdayModel = useMemo(() => history.data && cadence === "daily"
    ? projectWeekdays(history.data.history, { symbol: symbol ?? "", exchange, fetchedAt: history.data.fetchedAt }) : null,
  [history.data, cadence, symbol, exchange]);
  const rows = useMemo(() => model ? tableRows(model) : [], [model]);
  const dailyRows = useMemo(() => weekdayModel ? weekdayRows(weekdayModel) : [], [weekdayModel]);
  const series = useMemo(() => model ? overlaySeries(model, colors) : [], [model, colors]);
  const runningMonth = model?.runningMonth ?? null;

  const failures = [identityError, history.error, history.data?.error].filter((value): value is string => !!value);
  usePaneNoticeFooter({ registrationId: "seasonality-notices", focused, notices: failures, states: failures });
  const rolls = history.data?.rollNote ? ` · ${history.data.rollNote}` : "";
  // From the first month on record when the lookback reaches before it, to the session the newest month runs to, as Weekdays names its last.
  const closes = model?.asOf ? `monthly closes ${model.historyStart ? `${formatMonthYear(model.historyStart)} ` : ""}to ${model.closeDay ?? formatMonthYear(model.asOf.toISOString())}${rolls}`
    : weekdayModel?.start ? `daily closes ${weekdayModel.start} to ${weekdayModel.asOf}${rolls}` : null;
  usePaneFooter("seasonality", () => ({ info: [
    ...(history.loading ? [{ id: "loading", progress: true, parts: [{ text: "loading history", tone: "muted" as const }] }] : []),
    ...(history.data?.stale ? [{ id: "stale", parts: [{ text: "stale history", tone: "warning" as const }] }] : []),
    // Kept in captures: the span the figures cover, which the capture's own date does not say.
    ...(closes ? [{ id: "date", capture: true, parts: [{ text: closes, tone: "muted" as const }] }] : []),
  ], hints: cadence === "monthly" ? [lookbackKey.hint] : [] }),
  [history.loading, history.data?.stale, closes, cadence, lookbackKey.hint]);

  const stats = useMemo((): StatItem[] => weekdayModel?.start ? weekdayStats(weekdayModel) : model ? monthStats(model) : [],
    [model, weekdayModel]);

  const { strip, rows: tabRows } = usePaneTabs({ tabs: TABS, activeValue: view, onSelect: setView, focused, dense: true });
  const queryRows = cadence === "monthly" ? 1 : 0;
  const contentHeight = Math.max(4, height - queryRows - tabRows - statGridRows(stats, width));
  const palette = resolveChartPalette(colors);

  return <Box width={width} height={height} flexDirection="column" overflow="hidden">
    {strip}
    {queryRows ? <QueryBar width={width} filters={[{ id: "lookback", label: "Lookback", controlRef: lookbackKey.controlRef, value: String(lookback),
      options: LOOKBACK_OPTIONS, onChange: setLookback }]} /> : null}
    {!symbol ? <EmptyState title="Select a ticker." /> : <PaneStatusBody subject="seasonality" loading={history.loading && !model && !weekdayModel}
      error={!model && !weekdayModel ? history.error ?? identityError ?? null : null}
      empty={model ? !model.years.length : !!weekdayModel && !weekdayModel.start}>
      {weekdayModel ? <>
        <StatGrid items={stats} width={width} />
        <DataTableView<WeekdayRow> focused={focused} columns={WEEKDAY_COLUMNS} items={dailyRows} rootWidth={width} rootHeight={contentHeight}
          getItemKey={(row) => row.id} emptyStateTitle="No daily returns." sortColumnId={null} sortDirection="desc"
          isNavigable={(row) => row.kind === "stat"} renderSectionHeader={(row) => row.kind === "section" ? { text: row.label } : null}
          selection={{ kind: "id", selectedId: selectedRow, getId: (row) => row.id, onChange: (id) => setSelectedRow(id) }}
          getExportMetadata={() => [["symbol", weekdayModel.symbol], ["from", weekdayModel.start], ["as of", weekdayModel.asOf],
            ["units", "percent, local-price session close to close"]]}
          renderCell={renderWeekdayCell} />
      </> : model ? <>
        <StatGrid items={stats} width={width} />
        {view === "overlay"
          ? <CompositeChart series={series} panels={[{ id: "main" }]} width={width} height={contentHeight} focused={focused}
            navigable={false} showLegend showTimeAxis remoteKind="seasonality"
            viewport={{ start: new Date(Date.UTC(OVERLAY_YEAR, 0, 1)), end: new Date(Date.UTC(OVERLAY_YEAR, 11, 31)) }} clipToViewport
            // Each month is labelled at its month-end, where its point is drawn: the January figure sits over "Jan", not over "Feb".
            xAxis={{ ticks: MONTH_LABELS.map((label, month) => ({ ratio: (Date.UTC(OVERLAY_YEAR, month + 1, 0) - Date.UTC(OVERLAY_YEAR, 0, 1)) / (365 * 86_400_000), label })),
              formatCursor: (ratio) => new Date(Date.UTC(OVERLAY_YEAR, 0, 1) + ratio * 365 * 86_400_000).toISOString().slice(5, 10) }}
            colors={{ background: palette.bgColor, grid: palette.gridColor, crosshair: palette.crosshairColor, text: colors.text,
              textDim: palette.axisColor, negative: colors.marketDown }} />
          // January to December: the grid is a calendar.
          : <DataTableView<Row> focused={focused} columns={COLUMNS} columnReorder={false} items={rows} rootWidth={width} rootHeight={contentHeight}
            getItemKey={(row) => row.id} emptyStateTitle="No monthly returns." sortColumnId={null} sortDirection="desc"
            selection={{ kind: "id", selectedId: selectedRow, getId: (row) => row.id, onChange: (id) => setSelectedRow(id) }}
            getExportMetadata={() => [["symbol", model.symbol], ["as of", model.closeDay ?? model.asOf?.toISOString()], ["units", "percent, local-price close to close"]]}
            renderCell={(row, column) => renderCell(row, column, runningMonth)} />}
      </> : null}
    </PaneStatusBody>}
  </Box>;
}
